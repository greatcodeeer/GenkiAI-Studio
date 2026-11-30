/**
 * 会议流水线：录音 → 转写 → dev 模型抽调整方案 → **两轮勾选确认** → 写进 Feature/Bug。
 *
 * 编排在服务端而不是交给模型自觉：需求明确要求"两轮、都用勾选列表、第二轮看得到 title 和
 * 细节"，靠 prompt 请模型自己按顺序开两次 ask 卡是不可控的（少开一轮、把两轮塞进一张卡、
 * 换个模型就变样）。这里把顺序钉死，模型只负责它擅长的那两件事：抽取与归纳。
 *
 * 两轮确认复用**既有 ask 通道**（`AskRegistry.registerLocal`）：卡片渲染、双端广播、
 * 作答落库、项目删除时清扫全部继承，零新 UI。写队列复用 `fileChatItems`：
 * 同名去重、submitter 解析、Clerk 播报也全部继承 —— 不新造第二条写队列的路。
 *
 * 每项目**同时只允许一场**：录音期间整页是 HUD 遮罩，本来就不该有第二场；这里再守一道，
 * 防两台设备同时提交。
 *
 * **staff/aide 房（projectId = `staff:<id>`）是短路径**（Meng 2026-08-26 拍板）：转写（含
 * 声纹认人）之后直接把文本按 chat.send 同一入口物化成提交者本人的消息 —— 对席位说话就是
 * 口述一条消息，不是开会；会议多步一步都不进。失败/重试把手与项目路完全共用
 * （session 行、`offerRetry`、ask 卡都是按房间 key 走的，retry 重进 run() 时按 key 再分流）。
 */
import { basename } from "node:path";
import { parseStaffRoom, type AttachmentRef } from "@genkiai-studio/shared/protocol";
import type { AskOption, MeetingState, QueueItemType, UserLang, VoiceWeekBudget } from "@genkiai-studio/shared/types";
import { canStartMeeting, formatMeetingClock, indexedOptionLabel, renderDialogueByParts, resolveMeetingSelection, type MeetingOpening } from "@genkiai-studio/shared/meeting";
import { VoicePlatformError } from "../voice/platform.js";
import type { StudioConfig } from "../config.js";
import type { AskRegistry } from "../internal-ask.js";
import type { MeetingSessionRow } from "../db.js";
import { attachmentIdOf, attachmentStudioPath, storedAttachmentRef } from "../attachments.js";
import { withControlCopy, type ControlCopyLimit } from "../units/control-copy.js";
import { createLogger } from "../log.js";
import { newId } from "../ids.js";
import type { Translator } from "../chat/translate.js";
import { isHopelessFailure } from "./transient.js";
import { probeSpeaker, transcribeMeeting, type DiarizeTransport } from "./transcribe.js";
import { applyMatches, matchSpeakers, type VoicePrintRef } from "./voiceprint-match.js";
import { consolidateMeetingItems, extractMeetingItems, type MeetingItem } from "./summarize.js";

/**
 * 5-2 · 录音拷到控制面临时区的上限：90 分钟封顶的会议，两端录音器出 ~24 kbps（≈ 16 MB），网页端原始 webm 也在几十 MB；256 MB ≈ 90 分钟 384 kbps。
 * 超了 ⇒ 「too large to process」（isHopelessFailure：重来也一样，不挂「重新处理」）。
 */
const MEETING_AUDIO_COPY: ControlCopyLimit = { maxBytes: 256 * 1024 * 1024, label: "recording" };

const log = createLogger("meeting");

/** 聊天里贴出的会议对话上限：再长就只留尾部（全文另存为附件式提示，见 postDialogue）。 */
const DIALOGUE_CHAT_CAP = 12_000;

/**
 * 罐头播报只写英文一份，出口经 Translator 按**提交者 Output Lang** 翻译
 * （2026-08-20 拍板拆 i18n 双语表；与助手/引擎同一条翻译线，不另立一套）。
 *
 * 纪要与条目正文不走这条路（它们是模型产出、不是罐头），但**语言同样钉在提交者账号语言上**
 * —— 那是由 `summarize.ts` 的 `langNote()` 显式写进 prompt 的。两条路不同、目标语言一致。
 * （早先的设计是"让模型跟着会议本身的语言"，已被实测推翻：同一段纯英文会议一次给英文、
 * 一次整份给成日文且无报错。别把注释退回那个版本。）
 */
/**
 * 2026-10-08 · R8-CQ-3：每个项目同时挂着的「重新处理」卡上限。从前每一次失败（含 busy 拒收、重启补挂）各挂一张、没有上限，
 * 一个成员连交几十段就能把房间铺满卡。超出的会话行照常落库（录音不丢），进候补队列，有卡被答掉时按先来后到补挂。
 */
export const MEETING_RETRY_CARDS_MAX = 5;

const NOTE = {
  busy: "⚠️ This project already has a meeting being processed — this one waits until that finishes.",
  noKey: "⚠️ Transcription did not run: this Studio has no OpenAI key and the platform offers no meeting transcription. On a self-hosted Studio set `ai.openai.api_key` in the main repo's `config.json` (or `STUDIO_OPENAI_KEY`); on a Space, the platform's `ai.openai.api_key` and relay must be up to date.",
  /**
   * 2026-09-20 · **「还没探到」不等于「没配」**：pioneer Space 2026-09-17 02:24:39 撞见 —— 主机自更新重启后 17 秒
   * 按下「重新处理」，平台能力探针那一发还没回来（当时的 `platformMeetingOk` 启动缺省 false），于是照 `noKey` 报「这台
   * Studio 没有 OpenAI key」。事实是平台**配着** key、relay 也放行，一分钟后原样重试当场转写成功。
   * 把配置缺失与「此刻还不知道 / 通道刚断」分成两句话：前者要人去配，后者只要再点一次。
   * audit @ c5e6df71 #1 major：「通道刚断」那半句原先落不到 —— 探针位写成一次性置位，首次成功之后再断照旧说「没配」。
   * 位改成「此刻问得到平台没有」这句才真覆盖两种未知；末尾补一句「几分钟还这样就是真断了」，免得把永久故障说成稍等。
   */
  notReady: "⚠️ Transcription has not run **yet**: this Studio has no local OpenAI key, and right now it cannot reach the platform to ask whether meeting transcription is available — usually because the Studio just restarted (a Space self-update does that) or the link blipped. Nothing is wrong with the recording: use the “Reprocess” card below in a moment. If it still says this several minutes later the link is down for real (relay offline, or older than this Studio) — that needs an operator, not another retry.",
  nothingActionable: "No actionable changes came out of this meeting (discussion only, nothing decided). Nothing was written to the queue.",
  round1Empty: "Nothing was selected in round 1, so filing stopped here and the queue is unchanged.",
  round2Empty: "Nothing was selected in round 2, so the queue is unchanged.",
  handleKept: "\n\nThe recording is kept on the server — use the “Reprocess” card below whenever you are ready. **No need to re-record.**",
  handleLive: "\n\n(That same recording is already being processed — the submission you just saw was a reconnect resend; ignore it.)",
  handlePending: "\n\n(This recording already has a “Reprocess” card waiting — use that one.)",
  /** 2026-10-08 · R8-CQ-3：本项目挂着的「重新处理」卡已到上限 ⇒ 这段录音进候补（会话行照常落库），有卡被答掉就补挂。 */
  handleQueued: `\n\nThe recording is kept on the server. This project already has ${MEETING_RETRY_CARDS_MAX} “Reprocess” cards waiting, so this one's card will appear as soon as one of those is answered. **No need to re-record.**`,
} satisfies Record<string, string>;

export interface MeetingFiledItem {
  type: QueueItemType;
  title: string;
  detail: string;
  submitter?: string;
}

export interface MeetingSubmitOpts {
  /** 会话 id：新提交时由调用方生成，「重新处理」时沿用原来那个（产物就挂在它下面） */
  sessionId: string;
  projectId: string;
  /** 录音附件：`sanitizeAttachments` 校验过的引用（带 id；绝不信客户端原样给的）。「重新处理」时由会话行重建 ——
   *  2-6 之前落的行可能还是服务端绝对路径（迁移认不出的），按容错读认（`attachmentIdOf`）。音频的路径在 run() 里按 id 现算，不存。 */
  attachment: AttachmentRef;
  durationMs: number;
  /** 提交者名字：入队条目归到他名下（`fileItems` 会据此解析 submitterId） */
  submitterName: string;
  /** 提交者账号语言：罐头播报按它取单份 */
  lang: UserLang | undefined;
  submitterId: string;
  /** 已转写好的会议对话（「重新处理」时带上 → **跳过转写，不再花那笔钱**） */
  dialogue?: string;
  /** 已抽好的纪要与散点（带上 → 跳过轮 1） */
  minutes?: string;
  items?: MeetingItem[];
  /** 录音**开始时**所在的标签页（多标签页 2026-08-30；缺省 = 默认页）——转写/纪要/
   *  过程播报都落回发起页，重试续跑（session 行随存随取）也不换页。 */
  room?: string;
  /** 开场授权（audit @ e55c402a F1 → 第二轮 F1' 改平台签发）：录音器起录那一刻从 `/api/me/meeting-budget` 拿到的**平台签的**不透明串 + 开场时刻。
   *  转写前经 `meetingQuota.week(submitterId, token)` 到平台**准入**（验签 + 单次消费；没带 / 无效但还开得了 ⇒ 平台补签正本），`admitted` 才放行
   *  （哪怕此刻余额已被同一人的另一场推到上限）。验过就把 `verified:true` 落进会话行，「重新处理」不再重验（已消费的授权不会把重试误 hold）。
   *  ws-hub 只带 token + at 进来（`verified` 客户端说了不算）。缺席 = 老客户端 / 开场时没查到 / 用完了。 */
  openedWith?: MeetingOpening;
  /**
   * 2026-10-08 · R8-CQ-3：这一次转写的**付费人**（缺省 = 提交者）。「重新处理」卡房间里谁都能点，由别的成员点的那一次
   * 记在点的人名下（准入 / 记账 / 平台 transport 都按他），不再花提交者的本周分钟；提交者的开场授权也只替提交者本人放行。
   * 不落会话行：每一次点击各自定付费人。
   */
  payerId?: string;
  /**
   * T351 · 没有录音的场次（Teams 旁听：会上已实时转好、按句带说话人）：这一格就是来源说法（如 "Teams meeting"）。
   * 有它 ⇒ 不读、不拷、不转写任何音频，也不过 diarize 闸与周分钟闸（钱在会上已经花过）。
   * 会话行里没有附件：`attachmentId` 存 `transcript:<sessionId>` 占位，`attachmentName` 存来源 —— 「重新处理」据此认回来。
   */
  source?: string;
  /** 首次提交那一轮：贴出来源说明 + 转写正文（「重新处理」不带 ⇒ 不重贴）。不落会话行。 */
  freshTranscript?: boolean;
}

/** 无录音场次在会话行 `attachmentId` 里的占位前缀（真附件 id 以时间戳开头，撞不上）。 */
const TRANSCRIPT_REF_PREFIX = "transcript:";

function isTranscriptRef(ref: string): boolean {
  return ref.startsWith(TRANSCRIPT_REF_PREFIX);
}

/**
 * `meetingQuota.week` 的回执：整份周快照 + 平台的**准入**裁决——`admitted` true = 放行（带来的授权有效，或没带 / 无效但本周还开得了、
 * 平台补签了正本）、false = 不放行、null = 老平台没答（流水线按当前余额判）；`opening` = 放行时的正本授权（随每一段转写带到平台）。
 */
export interface MeetingWeekCheck {
  week: VoiceWeekBudget;
  admitted: boolean | null;
  opening: string | null;
}

export interface MeetingDeps {
  cfg: StudioConfig;
  asks: AskRegistry;
  /** 罐头播报的翻译出口（英文正文 → 提交者 Output Lang；mock 引擎下确定性伪翻译） */
  translator: Translator;
  /** 会话落盘（每一步的产物都存下来 —— 录音无法二次录制，失败必须可重来） */
  saveSession: (row: MeetingSessionRow) => void;
  loadSession: (id: string) => MeetingSessionRow | null;
  listFailedSessions: () => MeetingSessionRow[];
  dropSession: (id: string) => void;
  /** 流水线播报落进 Chat（作者是 Requirement Clerk 那一路，与归档播报同源）。
   *  room = 录音发起页（多标签页）：整场会议的播报/转写/纪要都钉在那一页。 */
  postMessage: (projectId: string, text: string, room?: string) => void;
  /** 状态位广播 → 客户端输入框那颗 icon 的忙态 */
  publishState: (projectId: string, state: MeetingState) => void;
  /** 写队列（既有 fileChatItems：去重 + Clerk 播报；T56 起不再有相位封板守卫），返回实际入队条数。
   *  room = 录音发起页：Clerk 逐条回执也钉回那一页（audit#2 @ 55028634 F2——缺省时回执
   *  跟对话席锚定页走，与会议毫不相干）。 */
  fileItems: (projectId: string, items: MeetingFiledItem[], room?: string) => number | Promise<number>;
  /** 项目目录（dev 模型的 cwd，让它读得到该项目的文档） */
  getProjectPath: (projectId: string) => string | null;
  /**
   * 这场会议的声纹候选池。没有"勾选本场带谁"这一步 —— 匹配是转写之后按标签分批探测的，
   * 库有多少人都行（见 `voiceprint-match.ts`）。
   *
   * **库按 team 存，会议按项目跑**，"该拿谁的库"这条规则刻意留在 `main.ts` 的接线处：
   * pipeline 只认音频与文本，不该知道 team 是什么。`submitterId` 传下去是为了那条兜底
   * （项目一个组都没开放时退到发起人自己的组）。
   * 空数组 = 没有可用的声纹，转写结果保持位置性字母，与改动前逐字节一致。
   */
  listVoicePrints: (projectId: string, submitterId: string) => Promise<VoicePrintRef[]>;
  /** 认领成功的声纹记一笔"用过"（列表里给人看最近一次生效时间）。 */
  markVoicePrintsUsed: (ids: readonly string[]) => void;
  /** 项目展示名（进 prompt） */
  getProjectName: (projectId: string) => string;
  /**
   * staff/aide 房录音的出口（Meng 2026-08-26 拍板：staff 房录音 = 口述一条消息，不是开会）：
   * 转写文本按 chat.send 同一入口物化成**提交者本人**的消息 —— 席位忙则持有，
   * 与打字消息完全同一条持有/FIFO 语义。projectId 形如 `staff:<id>` 时 run() 自动改走这条短路径。
   */
  deliverUserText: (staffRoomId: string, submitter: { id: string; name: string }, text: string, room?: string) => void;
  /**
   * **单人口述**的转写（2026-09-09 Ethan：口述换 Gemini 3.x Flash，经平台网关；会议那条 diarize 链不动）。
   * 只有 staff/aide 房的短路径走它 —— 那条本来就没有"认人"这件事，转写出来的就是一条用户消息的正文。
   * 与会议链的两点差别刻意留着：不切片（模型吃整段）、不认声纹（单人无标签）。
   */
  transcribeSolo: (file: string, submitterId: string) => Promise<string>;
  /**
   * 2026-09-13 · 会议转写的按周分钟额度（每人每周；平台语音服务同一本账）。
   * `week` 回 null = 这台 Studio 不设额度（没有平台通道 / 老平台没有 week 一格）。
   *
   * **2026-09-17（Ethan 拍板）额度只闸开场，不按录音长短拦**：本周分钟已经用完（`meetingSec >= meetingLimitSec`）⇒ 不转写、
   * 不花钱、录音留把手下周再处理；还有剩余 ⇒ 不管这场多长都照常处理到底、按实际时长记账——把本周额度用成负数是**允许的**
   * （剩 25 分钟开了 50 分钟的会 ⇒ 记完 −25 分钟），后果只是下一场开不了。开场闸的正本在两端录音器（`canStartMeeting`），
   * 这里是绕过了客户端时的兜底。`charge` 在转写成功后按录音时长记一笔。缺席 = 不设额度（冒烟的桩 deps）。
   */
  meetingQuota?: {
    /** 第三版：`opening` = 这场带来的开场授权串（可缺席），交平台准入；回 `admitted` + 正本 `opening`。null = 不设额度。 */
    week: (submitterId: string, opening?: string) => Promise<MeetingWeekCheck | null>;
    charge: (submitterId: string, seconds: number) => Promise<void>;
  };
  /**
   * 2026-09-17 · 会议 diarize 的**平台代理**（租户 Space：机器上没有 OpenAI key，音频过路到平台）。只在本机没有 key 时才问它；
   * 回 null = 此刻拿不到代理（没有平台通道 / 平台说没配 key / relay 太老挡了那条路 / **此刻问不到平台**）⇒ 闸门拒收、录音留把手。
   * 2026-09-20 · null **不再**一律说成「未配置」：说哪一句由下面的 `platformMeetingPending()` 定（未知 ⇒「还没就绪」）。缺席 = 老接线（冒烟的桩 deps）。
   */
  platformMeeting?: (submitterId: string, opening?: string) => DiarizeTransport | null;
  /**
   * 2026-09-20 · 「这台 Studio 有平台通道，但此刻问不到平台」（还没问到 / 刚断）＝ 能力**未知**，不是**没有**。
   * 只影响拒收时说哪一句（见 `NOTE.notReady`）；闸门本身不变（未知照旧拒，录音留把手）。缺席 = 老接线 ⇒ 按「没配」说。
   */
  platformMeetingPending?: () => boolean;
}

/** 录音附件的引用值（id；2-6 之前的行可能是旧绝对路径）：把手去重与会话落库都用它。 */
function audioRefOf(opts: Pick<MeetingSubmitOpts, "attachment">): string {
  return opts.attachment.id ?? opts.attachment.path;
}

/** 把手的身份 = 项目 + 录音附件（不是 sessionId：同一段录音重发会拿到新的 sessionId）。 */
function handleKey(projectId: string, audio: string): string {
  return `${projectId}\u0000${audio}`;
}

/** 平台的周键（周一 00:00 UTC 的日期；与根仓 `voiceBudgetWeekKey` 同一算法）。 */
function meetingWeekKey(now: number): string {
  const d = new Date(now);
  const dow = (d.getUTCDay() + 6) % 7; // 周一 = 0
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

/**
 * 开场授权签在哪一周（`mo1.<base64url(claims)>.<sig>` 的 `claims.w`）；读不出 ⇒ null。这里**不验签**：会话行里的 `verified:true`
 * 只由本进程在平台准入放行后写入（ws-hub 剥掉客户端给的那一位），读它的周只是为了判「重试还在不在授权那一周」。
 */
function openingWeekOf(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as { w?: unknown } | null;
    return typeof claims?.w === "string" ? claims.w : null;
  } catch {
    return null;
  }
}

const minutesOf = (sec: number): number => Math.round(sec / 60);

/**
 * 2026-09-17 · 本周会议分钟用完了（Ethan：「402 文案要友好，不要像错误提示一样」）。
 * 这不是出错，是按规矩停下：什么都没转、什么都没扣，录音留在服务端、周一额度重置后「重新处理」。
 * 措辞里的 "This week's meeting minutes" 是 `offerRetry` 认出这一类的锚（卡头改「Meeting on hold」而不是「failed」）。
 */
export class MeetingAllowanceError extends Error {
  constructor(readonly week: VoiceWeekBudget) {
    super(
      `This week's meeting minutes are all used (${minutesOf(week.meetingSec)} of ${minutesOf(week.meetingLimitSec)} min), so this recording was not transcribed and nothing was charged. It is kept on the server — reprocess it after the allowance resets on Monday 00:00 UTC.`,
    );
    this.name = "MeetingAllowanceError";
  }
}

/** `failed` 状态与「重新处理」卡的口吻判据：这条失败原因是不是「本周分钟用完」那一类（按规矩停下，不是出错）。 */
export function isAllowanceHold(message: string): boolean {
  return /this week's meeting minutes/i.test(message);
}

/**
 * 按**错误对象**认「本周分钟用完」（audit @ e55c402a F2）：流水线自己的 `MeetingAllowanceError`，或经平台转写时平台兜底闸的
 * 402 `voice_budget`（`VoicePlatformError` 经 transport 原样穿出、不被 transcribe.ts 包装）。从前只认前者 ⇒ 平台 402 走红吐司 +
 * 「⚠️ Meeting processing failed」，而「重新处理」卡按措辞却是「Meeting on hold」——同一件事三种脸。两条口径在这里合一。
 */
export function isAllowanceHoldError(err: unknown): boolean {
  return err instanceof MeetingAllowanceError || (err instanceof VoicePlatformError && err.status === 402 && err.code === "voice_budget");
}

export class MeetingPipeline {
  /** 在跑的场次（projectId）——每项目同时只允许一场 */
  private live = new Set<string>();
  /** 在跑那场的录音附件：用来认出"断线重发的同一段录音"（票据是至少一次的） */
  private liveAudio = new Map<string, string>();
  /** 此刻挂着「重新处理」卡的录音（projectId + 录音附件）——同一段录音只挂一张。2026-10-08 起占位是同步的（翻译卡面之前就占上） */
  private offering = new Set<string>();
  /** 2026-10-08 · R8-CQ-3：本项目卡已满时进候补的录音（把手 key → 补挂所需），按插入顺序先来后到 */
  private waiting = new Map<string, { projectId: string; sessionId: string; lang: UserLang | undefined; error: string }>();
  private states = new Map<string, MeetingState>();

  constructor(private deps: MeetingDeps) {}

  /**
   * 正在机器处理的场数（刚收下、转写、归纳、写队列）：自节点自动更新的忙碌判据数它，换容器会砍掉这一段、重启后不续。
   * 等人勾选的 confirming 不算（可能等很久，不该一直挡住更新）；failed 是终态。
   */
  processingCount(): number {
    let n = 0;
    for (const projectId of this.live) {
      const stage = this.states.get(projectId)?.stage;
      if (stage !== "confirming" && stage !== "failed") n++;
    }
    return n;
  }

  stateOf(projectId: string): MeetingState | undefined {
    return this.states.get(projectId);
  }

  isLive(projectId: string): boolean {
    return this.live.has(projectId);
  }

  private setState(projectId: string, state: MeetingState): void {
    this.states.set(projectId, state);
    this.deps.publishState(projectId, state);
  }

  /**
   * 提交前就失败（附件校验没过等）：只广播一条失败态并自动归 idle。
   * 与 `run()` 内部的失败路径分开，是因为那条已经进了 `live`、要走 finish 释放。
   *
   * **有在跑的场次时一律不动状态**（review #3 major）：这个方法是给"这一次提交被拒"用的，
   * 而它此前无条件 `setState(failed)` + 4 秒后 `finish()`。于是一台旧客户端（或一帧手搓的
   * `meeting.submit`）在真会议转写途中丢个坏附件进来，就能把在跑那场的状态顶成 failed、
   * 四秒后把 `live` 清掉 —— **UI 显示空闲而流水线还在跑，且第二场合法提交会被放行、
   * 同项目并发两条流水线**。实测（直接摆出 live 前提）：广播序列 `failed → idle`、
   * `isLive` 由 true 变 false。
   * 提交者那边并不会失去反馈：hub 在调用这里之前已经单发了一条 `err` 给他。
   */
  publishFailure(projectId: string, error: string): void {
    if (this.live.has(projectId)) {
      log.warn("rejected meeting submission while another run is live — leaving that run's state alone", { projectId, error });
      return;
    }
    this.setState(projectId, { stage: "failed", error });
    this.finishLater(projectId);
  }

  /**
   * 拒收后**稍后**归 idle。必须走这里而不是裸 `setTimeout(finish, 4s)`：
   * 这 4 秒里完全可能有新的一场被接手（用户看到说明、配好 key/进了 DEVELOP，马上重新处理），
   * 那时这颗迟到的定时器会把**在跑那场**顶成 idle 并清掉 `live`/`liveAudio` ——
   * UI 显示空闲而流水线还在跑，且第二场提交会被放行、同项目并发两条。
   * 与 `publishFailure` 的 live 守卫同一条道理（那条只守调用时刻，守不到这 4 秒之后）。
   * 实测：这个竞态是被"401 那发的失败会话查不到行"的红断言顶出来的 —— 早先那一发被拒
   * 留下的定时器在 401 跑到一半时开火，提前广播了 idle。
   */
  private finishLater(projectId: string): void {
    setTimeout(() => {
      if (this.live.has(projectId)) return;
      this.finish(projectId);
    }, 4_000);
  }

  private finish(projectId: string): void {
    this.live.delete(projectId);
    this.liveAudio.delete(projectId);
    this.states.delete(projectId);
    this.deps.publishState(projectId, { stage: "idle" });
  }

  /** 这场会议的 diarize 走哪条路：本机 OpenAI key 优先（行为与从前逐字节一致）；没有就问平台代理（2026-09-17）；都没有 ⇒ null（入口报未配置）。 */
  private diarizeTransport(submitterId: string, opening?: string): DiarizeTransport | null {
    const apiKey = this.deps.cfg.openaiKey;
    if (apiKey) return { kind: "openai", apiKey };
    return this.deps.platformMeeting?.(submitterId, opening) ?? null;
  }

  /** 罐头播报出口的唯一翻译路（英文正文按提交者 Output Lang 出）。失败原文兜底，永不 reject。 */
  private tr(projectId: string, lang: UserLang | undefined, text: string): Promise<string> {
    return this.deps.translator.localize({ projectId }, text, lang);
  }

  /**
   * 入口。`attachment` 必须是 `sanitizeAttachments` 校验过的引用（调用方负责），
   * `submitterName` 用于把入队条目归到提出者名下。
   *
   * 不 await：整条链数分钟量级，WS 帧处理不能被它挂住。所有失败都在内部落成
   * `failed` 状态 + 一条聊天消息 —— 调用方不需要 catch。
   */
  submit(opts: MeetingSubmitOpts): { accepted: boolean; code?: string; message?: string } {
    const { projectId, lang } = opts;
    if (this.live.has(projectId)) {
      // **明确拒收而不是"稍后重试"**：客户端据此销掉待发票据。让它无限重试需要一套退避
      // 与去重，而这一条的正确行为本来就是"人看到说明、跑完再交下一场"。
      // 但录音已经在服务端了 ⇒ 同样留把手（见 keepHandle），否则"跑完再交下一场"这句话
      // 落不了地：两端都没有"把已有录音再交一次"的入口。
      const message = this.rejectWithHandle(opts, NOTE.busy, NOTE.busy);
      // 这里**不动状态**：有一场在跑，那份状态归它（同 publishFailure 的 live 守卫）
      return { accepted: false, code: "busy", message };
    }
    // 会议链（多说话人 diarize）的前提是有一条 diarize 的路：本机 OpenAI key 直打，或（2026-09-17）经平台代理——租户 Space 的机器
    // 按方案 B 不存 key，从前这里恒拒 ⇒ Ethan 在 Space 里点会议录音撞见「Speech-to-text is not configured (no OpenAI key)」。
    // staff/aide 房的单人口述 2026-09-09 起走平台网关的 Gemini，跟这条路无关 —— 拿它当闸会把口述在没配 OpenAI 的实例上一并锁死。
    // 无录音场次（T351）不转写 ⇒ 不过这道闸
    if (!opts.source && !parseStaffRoom(projectId) && !this.diarizeTransport(opts.submitterId)) {
      // 未知（此刻问不到平台）与没配分开说：前者等通道回来原样重试就能成，后者要人去配 key（2026-09-20）。
      const pending = this.deps.platformMeetingPending?.() ?? false;
      const reason = pending
        ? "Speech-to-text is not ready yet (this Studio has no local OpenAI key, and right now it cannot reach the platform — it was just restarted, or the link is down)."
        : "Speech-to-text is not configured (no OpenAI key on this Studio, and the platform offers no meeting transcription).";
      this.setState(projectId, { stage: "failed", error: reason });
      const message = this.rejectWithHandle(opts, reason, pending ? NOTE.notReady : NOTE.noKey);
      // 失败态是终态，但入口不能永远转圈 —— 稍后归 idle（客户端已 toast 过原因）
      this.finishLater(projectId);
      return { accepted: false, code: "no_stt", message };
    }
    this.live.add(projectId);
    // 在跑那场的录音附件：断线重发同一段录音时据此认出来（见 keepHandle）
    this.liveAudio.set(projectId, audioRefOf(opts));
    void this.run(opts).catch(async (err) => {
      const message = err instanceof Error ? err.message : String(err);
      // 2026-09-17 · 「本周分钟用完」不是出错：状态帧带 `tone:"info"`（客户端不用红），播报不写 "failed"。
      // 平台兜底闸的 402 也算（audit @ e55c402a F2）——那条路上措辞是平台给的，同样友好。
      const onHold = isAllowanceHoldError(err);
      if (onHold) log.info("meeting on hold — this week's meeting minutes are used up", { projectId, sessionId: opts.sessionId, ...(err instanceof MeetingAllowanceError ? { week: err.week } : { platform: message.slice(0, 160) }) });
      else log.warn("meeting pipeline failed", { projectId, err: message, sessionId: opts.sessionId });
      this.setState(projectId, { stage: "failed", error: message, ...(onHold ? { tone: "info" as const } : {}) });
      this.deps.postMessage(projectId, await this.tr(projectId, opts.lang, onHold ? `⏸ ${message}` : `⚠️ Meeting processing failed: ${message}`), opts.room);
      // **失败不等于这场会议没了**（2026-07-30 事故的根因③）：把已完成的产物连同失败原因落库，
      // 然后就地挂一张「重新处理」卡。录音在物理上无法二次录制，所以这条链**必须**留把手 ——
      // 此前失败就是彻底作废，用户手上那段音频再也接不回来。
      //
      // 唯一不留把手的情形：**重来一次也注定同样失败**（超时长上限、文件没了、转写出来是空的），
      // 且没有已转写好的对话可救。那时给一颗「重新处理」是骗用户多点一次 —— 失败消息本身
      // 已经说清了原因（而录音文件仍在附件里）。
      //
      // 这里的 `opts` 带着 `run()` 已写回的产物（见 run() 开头），无望判断与失败落库看到的是同一份进度。
      if (isHopelessFailure(message) && !opts.dialogue?.trim()) {
        this.deps.dropSession(opts.sessionId);
        this.finish(projectId);
        return;
      }
      this.persist(opts, "failed", message);
      this.finish(projectId);
      // 2026-10-08 · R8-CQ-3：本项目卡已满 ⇒ 进候补并说一句（行已落库、录音不丢），否则就地挂卡
      const key = handleKey(projectId, audioRefOf(opts));
      const slot = this.claimRetrySlot(projectId, key, opts.sessionId, lang, message);
      if (slot === "card") void this.showRetryCard(opts.sessionId, key, lang, message);
      else if (slot === "queued") this.deps.postMessage(projectId, await this.tr(projectId, lang, NOTE.handleQueued.trim()), opts.room);
    });
    // 已接手（流水线起了）。**此后的失败不再回到 ack**：那时票据早已销掉，失败经由
    // `meeting` 状态帧 + 一条聊天消息告知 —— 重发一段已经被处理过的录音不是我们要的行为。
    return { accepted: true };
  }

  /**
   * T351 · Teams 旁听模式的入口：会开完时把会上实时转好的文本（每句一行 `[mm:ss] Name: text`）交进来，
   * 从「抽散点」那一步起走同一条链（纪要 → 两轮勾选 → 写队列）。
   * 没有录音：不读音频、不过 diarize 闸、不碰周分钟（识别在会上已经做过）。
   * 失败照常落会话行、挂「重新处理」卡，重试从存下的对话续跑。
   */
  submitTranscript(opts: {
    projectId: string;
    dialogue: string;
    durationMs: number;
    submitterName: string;
    submitterId: string;
    lang: UserLang | undefined;
    /** 引出结果的那句聊天里说的来源，如 "Teams meeting" */
    source: string;
  }): { accepted: boolean; code?: string; message?: string } {
    const { projectId } = opts;
    if (!opts.dialogue.trim()) return { accepted: false, code: "empty", message: "Nothing was recorded in this meeting." };
    // 只收项目房：staff 房的短路径要的是录音口述，不是会议文本
    if (parseStaffRoom(projectId)) return { accepted: false, code: "bad_room", message: "A meeting transcript can only be filed into a project room." };
    const sessionId = newId("mtg");
    const source = opts.source.trim() || "live meeting";
    const submission: MeetingSubmitOpts = {
      sessionId,
      projectId,
      // 占位引用：只当把手身份与会话行的键用，从不按它找文件
      attachment: { path: `${TRANSCRIPT_REF_PREFIX}${sessionId}`, name: source },
      durationMs: opts.durationMs,
      submitterName: opts.submitterName,
      submitterId: opts.submitterId,
      lang: opts.lang,
      dialogue: opts.dialogue,
      source,
      freshTranscript: true,
    };
    if (this.live.has(projectId)) {
      // 同一条单飞规矩：有一场在跑，这一场不抢。但这份记录**只在调用方的内存里**（Teams 参会结束后那一场就撤了），
      // 所以与录音被拒时一样：先把会话落库（带着整份对话），再挂「重新处理」的把手 —— 在跑那场结束后点一下就接着出纪要（review#61：
      // 从前这里直接回 busy，调用方只记一行日志，整场会议的记录就没了）。不动状态：那份状态归在跑那场。
      const message = this.rejectWithHandle(submission, NOTE.busy, NOTE.busy);
      return { accepted: false, code: "busy", message };
    }
    return this.submit(submission);
  }

  /**
   * `opts` 就是这一场的在途状态：每完成一步就把产物写回它（dialogue / minutes / items，与 `openedWith` 同一写法），
   * 再 `persist(opts, …)`。`submit()` 的 catch 拿同一个对象落 `failed`、判无望 —— 产物若只进落盘副本，失败那次
   * `meetingUpsert` 整行覆盖会把已存的正文写成 NULL，「重新处理」就要再转写、再扣一次分钟（T273）。
   */
  private async run(opts: MeetingSubmitOpts): Promise<void> {
    const { projectId, durationMs, submitterName, lang } = opts;
    const startedAt = Date.now();
    // 2-6：音频路径按 (房间, id) 现算（Studio 视角 —— 文件在工作机的附件分区里；转写前经 withControlCopy 拷到控制面），只在真要转写时算 ——
    // 会话行里只有 id，已有对话的「重新处理」用不着音频
    const audioFile = (): string => {
      // 无录音场次（T351）绝不按占位引用找文件
      if (opts.source) throw new Error("this meeting has no recording to read");
      const id = attachmentIdOf(this.deps.cfg.uploadsDir, projectId, opts.attachment);
      // 措辞落在 isHopelessFailure 的「recording not found」上：找不到的录音重来也找不到，不挂「重新处理」
      if (!id) throw new Error("recording not found among this room's attachments");
      return attachmentStudioPath(this.deps.cfg.uploadsDir, projectId, id);
    };
    // staff/aide 房（`staff:<id>`）走**短路径**：转写（含声纹认人）→ 文本按 chat.send 同一
    // 入口物化成提交者本人的消息，席位照常起轮 —— 对席位说话就是口述一条消息，不是开会。
    // 会议多步（抽调整方案/两轮确认/写队列）全是 project 形状，staff 房一步都不进。
    // 过程不落 Clerk 播报（转写忙态由 meeting 状态帧驱动输入框 HUD）；失败播报照旧。
    const staffRoomId = parseStaffRoom(projectId);
    // 2026-10-08 · R8-CQ-3：这一次转写记在谁名下（别的成员点的「重新处理」⇒ 点的人；见 MeetingSubmitOpts.payerId）
    const payerId = opts.payerId ?? opts.submitterId;
    const own = payerId === opts.submitterId;
    if (!own) log.info("meeting reprocess pressed by another member — this run is billed to them, not the submitter", { projectId, sessionId: opts.sessionId });
    const projectName = this.deps.getProjectName(projectId);
    const cwd = this.deps.getProjectPath(projectId);
    const { model, effort, port } = this.deps.cfg;

    // ── 转写（**已有对话就跳过**：重新处理时绝不再花一次转写的钱）────────────────
    this.setState(projectId, { stage: "transcribing", startedAt });
    const clock = formatMeetingClock(durationMs);
    const audioName = basename(opts.attachment.name);
    if (!staffRoomId && !opts.source) this.deps.postMessage(projectId, await this.tr(projectId, lang, `🎙 Got the meeting recording (${clock}, ${audioName}). Transcribing…`), opts.room);
    let dialogue = opts.dialogue ?? "";

    // ── staff/aide 短路径：单人口述 → 一条用户消息，到此收工 ────────────────────
    // 2026-09-09 起这一枝**不进会议转写**：没有说话人要认、没有段要拼，模型吃整段直接出正文
    // （Gemini 3.x Flash，经平台网关签发同一把 key、记同一份每日预算）。
    // 「重新处理」时 opts.dialogue 里已经是上一次的正文，照旧不再花第二次转写的钱。
    if (staffRoomId) {
      const text = (dialogue.trim() ? dialogue : await withControlCopy(audioFile(), MEETING_AUDIO_COPY, (file) => this.deps.transcribeSolo(file, payerId))).trim();
      if (!text) throw new Error("the recording transcribed to nothing — was the microphone actually picking up audio?");
      // 转写成功那一刻就落盘：它是这条链里唯一花钱且不可重来的一步（与会议链同一条纪律）
      opts.dialogue = text;
      this.persist(opts, "summarizing");
      this.deps.deliverUserText(staffRoomId, { id: opts.submitterId, name: submitterName }, `🎙 ${text}`, opts.room);
      this.deps.dropSession(opts.sessionId);
      this.finish(projectId);
      return;
    }

    /** 后置匹配认领到的真名字（进轮 1 的 prompt；「重新处理」跳过转写时为空，
     *  但那份 dialogue 里本来就已经写着真名字了）。 */
    let matchedNames: string[] = [];
    if (opts.source && opts.freshTranscript) {
      // T351 · 会上实时转好的文本：先落盘（失败可「重新处理」），再照 postDialogue 贴出来给人看
      this.persist(opts, "summarizing");
      this.deps.postMessage(projectId, await this.tr(projectId, lang, `📝 Got the transcript from the ${opts.source} (${clock}). No recording to transcribe — going straight to the minutes.`), opts.room);
      await this.postDialogue(projectId, dialogue, 1, lang, opts.room);
    } else if (dialogue.trim()) {
      this.deps.postMessage(projectId, await this.tr(projectId, lang, "↩︎ Reusing the transcript from the earlier attempt (not transcribing again)."), opts.room);
    } else {
      // 无录音场次没有正文就无从续跑（措辞落在 isHopelessFailure 上：不挂卡）；也绝不走到下面的额度闸与转写
      if (opts.source) throw new Error("recording not found: this meeting had no recording and its saved transcript is gone");
      // 2026-09-13 · 按周分钟额度：转写前核对（这一步花钱且录音不可重录 —— 用完了就在花钱之前停下，会话仍落库可「重新处理」）。
      // 2026-09-17（Ethan 拍板）**只问「本周还有没有剩」，不比录音长短**：有剩就整场处理到底、按实际时长记账（本周额度可以记成负数），
      // 用完了才停（`MeetingAllowanceError`，口吻是「暂停」不是「失败」）。从前按「录音时长 > 剩余」拦，会把一场剩 25 分钟时开的
      // 50 分钟会议整场拒掉——那正是他点名不许的「会议丢掉」。记账按转写实际处理的时长（stt.durationSec），不信客户端计时（AUDIT bdfcb7e8 #2）。
      /** 这一次随 transport 带到平台的开场授权：本人 = 会话行里那枚（准入换了正本就换成正本）；代点 = 点的人这次准入拿到的正本（不落会话行）。 */
      let openingToken = own ? opts.openedWith?.token : undefined;
      if (this.deps.meetingQuota) {
        // 提交者的开场授权只替提交者本人准入：代点的人按他自己的余额过闸（R8-CQ-3）
        const opening = own ? opts.openedWith : undefined;
        if (opening?.verified && openingWeekOf(opening.token) === meetingWeekKey(Date.now())) {
          // 「重新处理」：这场的开场授权上一次已经在平台验过签、消费过了（会话行 verified:true）⇒ 不再重验、不按彼时余额重判。
          // 2026-10-08 · R8-CQ-3：只在**授权签发的那一周**内认它 —— 跨了周的重试（上周开的场、这周才点）照常问平台准入，不白用上周的授权
          log.info("meeting opening already verified — skipping the allowance gate", { projectId, sessionId: opts.sessionId, openedAt: opening.at });
        } else {
          let q: MeetingWeekCheck | null = null;
          try {
            q = await this.deps.meetingQuota.week(payerId, opening?.token);
          } catch (err) {
            // 额度服务不可达不拦会议（录音不可重录、一场会议的成本只有几美分）：放行并记 WARN，记账那一步再试一次
            log.warn("meeting quota check skipped (platform unreachable)", { projectId, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
          }
          if (q) {
            // 准入（audit @ e55c402a F1 → 第二轮 F1' 平台签发 → 第三轮 F2'' 准入）：平台说了算——带来的授权有效 = 这场是有余额时开的 ⇒ 放行
            // （哪怕此刻余额已被同一人的另一场推到上限，「开了场照常处理」认的是**开场那一刻**）；没带（开场查询超时照常开场 / 老客户端）或无效
            // 但本周还开得了 ⇒ 平台补签一枚正本放行——随后每一段转写都带着它，中途并发记账超过宽限也不会被兜底闸拒段；都不行 ⇒ 按「暂停」停下。
            // 老平台不答准入（null）⇒ 按当前余额判。签发与验签都在平台（台账持有者），Studio 本机 key 直打那条路同样受它约束。
            const admitted = q.admitted ?? canStartMeeting(q.week);
            if (!admitted) throw new MeetingAllowanceError(q.week);
            if (!canStartMeeting(q.week)) log.info("meeting opened with allowance — processing although this week's minutes are used up now", { projectId, sessionId: opts.sessionId, week: q.week, openedAt: opening?.at });
            // 正本授权钉进这场的选项（后续每一步 persist 都带；失败落库也带）：重试不再重验、每一段转写带到平台。
            // 代点的那一次只随 transport 带（那是点的人的授权，落进会话行就会替提交者下一次重试跳闸）
            if (q.opening) {
              if (own) opts.openedWith = { token: q.opening, at: opening?.at ?? Date.now(), verified: true };
              openingToken = q.opening;
            }
          }
        }
      }
      const transport = this.diarizeTransport(payerId, openingToken);
      if (!transport) throw new Error("meeting transcription is not configured on this Studio (no OpenAI key, and the platform offers no meeting transcription)");
      // 5-2 · 录音在工作机上（附件分区经文件缝）：拷一份到控制面临时区再转写 / 切片 / 认人 —— ffmpeg 与上传都只能在控制面跑（withControlCopy：
      // 有界、用完即删；同机形态同一条路）
      const stt = await withControlCopy(audioFile(), MEETING_AUDIO_COPY, async (file) => {
        const stt = await transcribeMeeting({
          file,
          transport,
          fallbackDurationSec: Math.round(durationMs / 1000),
          onProgress: (detail) => this.setState(projectId, { stage: "transcribing", startedAt, detail }),
          onRetry: (attempt, waitMs) => this.noteRetry(projectId, startedAt, "transcribing", attempt, waitMs, lang, opts.room),
        });
        if (!stt.dialogue.trim()) throw new Error("the recording transcribed to nothing — was the microphone actually picking up audio?");
        dialogue = stt.dialogue;
        // 记账在成功之后（失败的转写不扣额度）；平台不可达只记 WARN，不让一场已转好的会议白转。
        // 秒数取转写实际处理的时长（服务端 ffprobe / 回退值经 transcribeMeeting 同一判定），不是客户端报的（AUDIT bdfcb7e8 #2）
        if (this.deps.meetingQuota) {
          const chargedSec = Math.max(1, Math.round(stt.durationSec));
          try {
            await this.deps.meetingQuota.charge(payerId, chargedSec);
          } catch (err) {
            log.warn("meeting transcription not charged (platform unreachable)", { projectId, seconds: chargedSec, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
          }
        }
        // ── 后置说话人匹配（2026-07-31 解耦）─────────────────────────────────
        // 转写只给位置性字母，**认人是这一步**：给每个标签切一小段，拿声纹库分批去问"这是谁"。
        // 库有多少人都行 —— API 那条 4 人上限只约束"一发带几个候选"，探测可以多跑几轮。
        // **整段包在 try 里**：匹配失败的后果只是"名字还是 A/B"，而抛出去的后果是一段
        // 无法二次录制的录音白录了。
        try {
          const prints = await this.deps.listVoicePrints(projectId, opts.submitterId);
          if (prints.length > 0 && stt.turns.length > 0) {
            this.setState(projectId, { stage: "transcribing", startedAt, detail: "matching speakers" });
            const matches = await matchSpeakers({
              file,
              turns: stt.turns,
              prints,
              probe: (sliceFile, candidates) => probeSpeaker(sliceFile, transport, candidates),
              onProgress: (detail) => this.setState(projectId, { stage: "transcribing", startedAt, detail }),
            });
            if (matches.size > 0) {
              matchedNames = [...new Set([...matches.values()].map((p) => p.name))];
              // **按段重渲染**（review #5 major）：拍平成一条流水会把段边界那一行丢掉，
              // 而未认领的字母仍然每段重来 —— 少了边界，读的人与抽要点的模型都会把
              // 后面几段的 A 误读成前面那个 A。
              // 段起点按这次实际用的切片长度算（经平台 5 分钟一段，直打 20 分钟）——缺省值会把段边界的时间标错
              dialogue = renderDialogueByParts(applyMatches(stt.turns, matches), stt.chunkCount, stt.fallbackByChunk, stt.chunkSec);
              this.deps.markVoicePrintsUsed([...matches.values()].map((p) => p.id));
            }
          }
        } catch (err) {
          log.warn("speaker matching failed — keeping positional labels", { projectId, err: String(err) });
        }
        return stt;
      });
      // **转写成功那一刻就落盘**：它是整条链里唯一花钱且不可重来的一步
      opts.dialogue = dialogue;
      this.persist(opts, "summarizing");
      // **贴匹配后的那份**（review #4 major）：此前这里贴的是 stt.dialogue（匹配前），
      // 于是纪要里是真名字、而人看到的转写还是 A/B —— 正好把这个功能的承诺打脸
      // （staff 短路径不到这里：它在上面就带着自己的正文收工了）
      await this.postDialogue(projectId, dialogue, stt.chunkCount, lang, opts.room);
    }

    // ── 轮 1：抽散点（**已有产物就跳过**）──────────────────────────────────
    // 说话人名字要跟进 prompt：带了声纹时那几个是**真身份**，模型不该再把它们当占位处理。
    // 「重新处理」走的是"已有 dialogue 就跳过转写"那条路，此时 knownSpeakers 是空的 ——
    // 但那份 dialogue 里本来就已经写着真名字了，模型照着读即可，不必为它再读一次盘。
    this.setState(projectId, { stage: "summarizing", startedAt });
    const summary =
      opts.items && opts.items.length > 0
        ? { minutes: opts.minutes ?? "", items: opts.items }
        : await extractMeetingItems({
            dialogue,
            projectId,
            projectName,
            model,
            effort,
            cwd,
            portTag: port,
            lang,
            knownSpeakerNames: matchedNames,
            onRetry: (attempt, waitMs) => this.noteRetry(projectId, startedAt, "summarizing", attempt, waitMs, lang, opts.room),
          });
    // 正文语言由 summarize 的 `langNote()` 钉在提交者账号语言上（不经翻译出口）；这里只有标题是罐头
    opts.minutes = summary.minutes;
    opts.items = summary.items;
    this.persist(opts, "confirming");
    if (summary.minutes) this.deps.postMessage(projectId, `## ${await this.tr(projectId, lang, "Meeting minutes")}\n\n${summary.minutes}`, opts.room);
    if (summary.items.length === 0) {
      this.deps.postMessage(projectId, await this.tr(projectId, lang, NOTE.nothingActionable), opts.room);
      this.deps.dropSession(opts.sessionId);
      this.finish(projectId);
      return;
    }

    // ── 确认 1：散点勾选 ──────────────────────────────────────────────────
    this.setState(projectId, { stage: "confirming", startedAt, detail: "1/2" });
    const firstPicked = await this.askPick({
      projectId,
      header: await this.tr(projectId, lang, "Meeting changes · round 1 of 2"),
      question: await this.tr(projectId, lang, `${summary.items.length} changes came out of this meeting. Select the ones to keep — the next step groups them by feature:`),
      items: summary.items,
      lang,
      room: opts.room,
    });
    if (firstPicked.length === 0) {
      this.deps.postMessage(projectId, await this.tr(projectId, lang, NOTE.round1Empty), opts.room);
      this.deps.dropSession(opts.sessionId);
      this.finish(projectId);
      return;
    }

    // ── 轮 2：按功能归并 ──────────────────────────────────────────────────
    this.setState(projectId, { stage: "summarizing", startedAt, detail: "2/2" });
    const merged = await consolidateMeetingItems({
      picked: firstPicked,
      minutes: summary.minutes,
      projectId,
      projectName,
      model,
      effort,
      cwd,
      portTag: port,
      lang,
      onRetry: (attempt, waitMs) => this.noteRetry(projectId, startedAt, "summarizing", attempt, waitMs, lang, opts.room),
    });
    if (merged.length === 0) throw new Error("the consolidation round returned no items");

    // ── 确认 2：带 title + 细节 ───────────────────────────────────────────
    this.setState(projectId, { stage: "confirming", startedAt, detail: "2/2" });
    const finalPicked = await this.askPick({
      projectId,
      header: await this.tr(projectId, lang, "Meeting changes · round 2 of 2"),
      question: await this.tr(projectId, lang, `${firstPicked.length} selected changes were consolidated into ${merged.length} items. Select the ones to file into Feature/Bug:`),
      items: merged,
      lang,
      room: opts.room,
    });
    if (finalPicked.length === 0) {
      this.deps.postMessage(projectId, await this.tr(projectId, lang, NOTE.round2Empty), opts.room);
      this.deps.dropSession(opts.sessionId);
      this.finish(projectId);
      return;
    }

    // ── 落队列 ────────────────────────────────────────────────────────────
    this.setState(projectId, { stage: "filing", startedAt });
    const filed = await this.deps.fileItems(
      projectId,
      finalPicked.map((it) => ({ ...it, submitter: submitterName })),
      opts.room,
    );
    // 逐条 Clerk 播报由 fileItems 负责；这里只给一句总账，并**如实说明差额**
    const skipped = finalPicked.length - filed;
    this.deps.postMessage(
      projectId,
      await this.tr(
        projectId,
        lang,
        skipped > 0
          ? // T56 起 Issue 板不再有相位封板 ⇒ 跳过的原因只剩「队列里已有同一件事」（2026-09-23 起含语义查重，
            // 不止同名；逐条的「已有哪一条」由 fileItems 的 Clerk 回执交代）。
            `Meeting filed: ${filed} written to the queue, ${skipped} not written (the same work is already queued).`
          : `Meeting filed: ${filed} written to the queue.`,
      ),
      opts.room,
    );
    log.info("meeting filed", { projectId, picked: finalPicked.length, filed });
    this.deps.dropSession(opts.sessionId); // 跑完了，把手不必留
    this.finish(projectId);
  }

  /**
   * **上传成功之后的每一种拒收都要留把手**（review #1 major，reviewer 只点了 no-key 这一处，
   * 但 busy 是同一族；DESIGN 封板那一条已随 T56 撤除）。它们都发生在录音**已经传到服务端之后**，而客户端收到
   * `ok:false` 就销票、两端又都没有"把已有录音再交一次"的入口 ⇒ 不留把手就等于把一段
   * 无法二次录制的音频彻底孤儿化。三条恰好都是**运维/时机性**的、过一会儿就能成：
   * 配上 key、进 DEVELOP、等前一场跑完。
   *
   * 两道去重（票据是"至少一次、可能重复"的，见 stores 里那段注释）：
   * ① 同一段录音正在跑 ⇒ 这只是断线重发，别给"正在处理中的东西"挂重新处理卡；
   * ② 这段录音已经挂着一张卡 ⇒ 不再挂第二张、也不再写第二行（否则同一场会议两个把手，
   *    答两次就归档两遍；靠删旧行去重会把那张还挂着的卡变成死按钮）。
   */
  private rejectWithHandle(opts: MeetingSubmitOpts, reason: string, note: string): string {
    const key = handleKey(opts.projectId, audioRefOf(opts));
    const live = this.liveAudio.get(opts.projectId) === audioRefOf(opts);
    const pending = this.offering.has(key);
    const queued = this.waiting.has(key);
    // 卡位同步占（2026-10-08）：本项目卡已满 ⇒ 进候补（"queued"），播报说的与之后真挂不挂卡一致
    let slot: "card" | "queued" | "dup" = "dup";
    if (!live && !pending && !queued) {
      this.persist(opts, "failed", reason);
      slot = this.claimRetrySlot(opts.projectId, key, opts.sessionId, opts.lang, reason);
    }
    // 播报里那句"有把手"必须与实际一致 —— 说了有卡就得真挂出卡来
    const audioTail = live ? NOTE.handleLive : pending ? NOTE.handlePending : queued || slot === "queued" ? NOTE.handleQueued : NOTE.handleKept;
    // 没有录音的那种会话（Teams 参会的实时记录）：留着的是记录，不是录音
    const tail = opts.source ? audioTail.replace(/ \*\*No need to re-record\.\*\*/g, "").replace(/recording/g, "transcript") : audioTail;
    const message = `${note}${tail}`;
    // 调用方（WS 帧分发）是同步的 ⇒ ack 用英文原文即时返回，聊天播报走翻译后落。
    // **先说明失败、再挂卡**的顺序约束搬进同一条链里：`onAsk` 会把提问也落成一条聊天消息，
    // 反过来的话卡片的镜像会排在失败说明之前 —— 而这颗按钮的说法本来就是"就在失败这里"。
    void this.tr(opts.projectId, opts.lang, message).then((localized) => {
      this.deps.postMessage(opts.projectId, localized, opts.room);
      if (slot === "card") void this.showRetryCard(opts.sessionId, key, opts.lang, reason);
    });
    return message;
  }

  /** 会话落盘：每一步的产物都存下来（录音无法二次录制，失败必须可重来）。 */
  private persist(opts: MeetingSubmitOpts, stage: string, error?: string): void {
    this.deps.saveSession({
      id: opts.sessionId,
      projectId: opts.projectId,
      attachmentId: audioRefOf(opts),
      attachmentName: opts.attachment.name,
      durationMs: opts.durationMs,
      submitterId: opts.submitterId,
      submitterName: opts.submitterName,
      ...(opts.lang ? { lang: opts.lang } : {}),
      stage,
      ...(opts.dialogue ? { dialogue: opts.dialogue } : {}),
      ...(opts.minutes ? { minutes: opts.minutes } : {}),
      ...(opts.items ? { items: opts.items } : {}),
      ...(error ? { error } : {}),
      ...(opts.room ? { room: opts.room } : {}),
      ...(opts.openedWith ? { openedWith: opts.openedWith } : {}),
      createdAt: Date.now(),
    });
  }

  /**
   * 瞬时故障退避期间给个可见的说明——否则用户看着 icon 转好几十秒，以为卡死了。
   * `stage` 由调用方给：**转写段也要能通报**（review #1 minor —— 此前这里硬编码 summarizing，
   * 于是 onRetry 只接在两轮总结上，而切片会议最坏是 5 段 × 3 次退避的纯静默）。
   */
  private noteRetry(projectId: string, startedAt: number, stage: "transcribing" | "summarizing", attempt: number, waitMs: number, lang: UserLang | undefined, room?: string): void {
    this.setState(projectId, { stage, startedAt, detail: `retry ${attempt}` });
    // onRetry 回调是同步口 ⇒ 翻译完再落（这条只是过程通报，顺序上没有别的消息与之竞争）
    void this.tr(projectId, lang, `⏳ Upstream is temporarily overloaded (retry ${attempt} in ${Math.round(waitMs / 1000)}s). The recording and everything done so far are kept — no need to re-record.`).then(
      (localized) => this.deps.postMessage(projectId, localized, room),
    );
  }

  /**
   * 失败之后**就地挂一张「重新处理」卡**（用户 2026-07-30 点名要的按钮）。
   *
   * 复用既有 ask 通道 = 双端零新 UI，而且卡片就出现在聊天里失败消息的下方 —— 正是"失败这里"。
   * 「重新处理」会从**最远已完成的步骤**续跑：有 dialogue 就不再转写（那是唯一花钱且不可
   * 重来的一步），有 items 就不再跑轮 1。
   */
  async offerRetry(sessionId: string, lang: UserLang | undefined, error: string): Promise<void> {
    const row = this.deps.loadSession(sessionId);
    if (!row) return;
    // 同一段录音只挂一张卡（重启补挂时库里可能有同一段音频的多行 —— 见 keepHandle 的 ②）
    const key = handleKey(row.projectId, row.attachmentId);
    if (this.claimRetrySlot(row.projectId, key, sessionId, lang, error) !== "card") return;
    await this.showRetryCard(sessionId, key, lang, error);
  }

  /**
   * 2026-10-08 · R8-CQ-3 · 卡位**同步**占：这段录音已有卡 / 已在候补 ⇒ "dup"；本项目挂着的卡已到 `MEETING_RETRY_CARDS_MAX` ⇒ 进候补
   * （"queued"，会话行调用方已落库，有卡收口时 `promoteWaiting` 补挂）；否则占一格（"card"，调用方随后 `showRetryCard`）。
   * 从前占位在几次翻译 await 之后，同一段录音并发两次失败能挂出两张卡。
   */
  private claimRetrySlot(projectId: string, key: string, sessionId: string, lang: UserLang | undefined, error: string): "card" | "queued" | "dup" {
    if (this.offering.has(key) || this.waiting.has(key)) return "dup";
    const prefix = `${projectId}\u0000`;
    let open = 0;
    for (const k of this.offering) if (k.startsWith(prefix)) open++;
    if (open >= MEETING_RETRY_CARDS_MAX) {
      this.waiting.set(key, { projectId, sessionId, lang, error });
      log.info("reprocess card queued — this project already has the maximum number of cards waiting", { projectId, sessionId, open, max: MEETING_RETRY_CARDS_MAX });
      return "queued";
    }
    this.offering.add(key);
    return "card";
  }

  /** 有卡收口（答了 / 撤了 / 行没了）⇒ 按先来后到给本项目候补里的下一段补挂（行已不在册的跳过）。 */
  private promoteWaiting(projectId: string): void {
    for (const [key, w] of this.waiting) {
      if (w.projectId !== projectId) continue;
      this.waiting.delete(key);
      if (!this.deps.loadSession(w.sessionId)) continue;
      if (this.claimRetrySlot(projectId, key, w.sessionId, w.lang, w.error) === "card") void this.showRetryCard(w.sessionId, key, w.lang, w.error);
      return;
    }
  }

  /**
   * 挂卡本体（调用方已经 `claimRetrySlot` 占好 "card" 那一格）。卡收口时放格并补挂候补。
   * 2026-10-08 · R8-CQ-3：记下**是谁点的**（`onAnswered`，真人作答先于 answer 报）—— 别的成员点的「重新处理」记在点的人名下（`payerId`），
   * 不再花提交者的本周分钟。没选「收窄到提交者 + 管理员作答」：registerLocal 只有 adminOnly / spaceAdminOnly 两种锁，
   * 「提交者或管理员」要动共享的 AskRequest、internal-ask 与 ws-hub 的作答闸（不在本模块）；按点的人记账同样堵住「花别人的分钟」。
   */
  private async showRetryCard(sessionId: string, key: string, lang: UserLang | undefined, error: string): Promise<void> {
    const row = this.deps.loadSession(sessionId);
    if (!row) {
      this.offering.delete(key);
      this.promoteWaiting(key.slice(0, key.indexOf("\u0000")));
      return;
    }
    let picked: string;
    let clicker: string | null = null;
    try {
      // kept 是英文半句，拼进整句后**一次**送翻（分开翻会得到两种语言拼一句）
      const kept = row.dialogue ? "(the finished transcript is reused — no re-transcription cost)" : "";
      // 要重新转写的那一次花的是**点的人**的本周会议分钟（卡里说清，别人点之前知道）
      const billed = row.dialogue ? "" : " Transcribing it again counts against the weekly meeting minutes of whoever presses Reprocess.";
      // T351 · 无录音场次：没有录音可说，存着的是会上转好的文本
      const textOnly = isTranscriptRef(row.attachmentId);
      const { answer } = this.deps.asks.registerLocal({
        projectId: row.projectId,
        // 2026-09-17 · 「本周分钟用完」不是失败：卡头改「暂停」（重启补挂时只有落库的原因文本可看，所以按措辞认）
        header: await this.tr(row.projectId, lang, isAllowanceHold(error) ? "Meeting on hold" : "Meeting processing failed"),
        question: await this.tr(
          row.projectId,
          lang,
          textOnly ? `${error}\n\nThe meeting transcript is kept on the server; you can reprocess it.` : `${error}\n\nThe recording is still on the server; you can reprocess it${kept}.${billed}`,
        ),
        options: [
          { label: await this.tr(row.projectId, lang, "Reprocess"), description: await this.tr(row.projectId, lang, "Resume from where it stopped") },
          { label: await this.tr(row.projectId, lang, "Discard"), description: await this.tr(row.projectId, lang, textOnly ? "Drop this meeting" : "Drop this meeting (the audio stays in attachments)") },
        ],
        multiSelect: false,
        // 重试卡也钉回发起页（audit#2 @ 55028634 F2）：session 行随存随取，重启续跑不换页。
        ...(row.room ? { room: row.room } : {}),
        onAnswered: (by) => {
          clicker = by.id;
        },
      });
      picked = (await answer).trim();
    } finally {
      // **在续跑之前放锁**：重新处理可能立刻又撞上同一条拒收（key 还没配好、还在忙），
      // 那时它得挂得出新的一张卡 —— 锁没放就会被自己的去重吞掉，按钮按一次就没了。
      this.offering.delete(key);
      // 空出来的这一格先给候补里等得最久的那段（先来后到；这一张若续跑又失败，排到它后面）
      this.promoteWaiting(row.projectId);
    }
    // 判据取"是不是那颗放弃"：ask 卡也允许自由输入，任何别的回答都按"重新处理"处理 ——
    // 在"多跑一次"和"把一段不可重录的音频丢掉"之间，前者的代价小得多。
    // 「放弃」的判据要同时接住英文原文与翻译后的常见译法（丢弃/放弃）——认不出时按
    // "重新处理"处理：多跑一次的代价远小于把一段不可重录的音频丢掉
    const discard = /放弃|丢弃|discard|drop/i.test(picked);
    if (discard) {
      this.deps.dropSession(sessionId);
      this.deps.postMessage(row.projectId, await this.tr(row.projectId, lang, isTranscriptRef(row.attachmentId) ? "OK — dropped." : "OK — dropped. The audio is still in attachments if you want to submit it again."), row.room);
      return;
    }
    this.retry(sessionId, clicker ?? undefined);
  }

  /** 「重新处理」：带着已完成的产物重新起一轮。`payerId` = 点卡的人（与提交者不同 ⇒ 这一次记在他名下，见 MeetingSubmitOpts.payerId）。 */
  retry(sessionId: string, payerId?: string): { accepted: boolean; message?: string } {
    const row = this.deps.loadSession(sessionId);
    if (!row) return { accepted: false, message: "That meeting is no longer on record." };
    const out = this.submit({
      sessionId: row.id,
      projectId: row.projectId,
      attachment: storedAttachmentRef(row.attachmentId, row.attachmentName),
      durationMs: row.durationMs,
      submitterName: row.submitterName,
      submitterId: row.submitterId,
      lang: row.lang,
      ...(row.dialogue ? { dialogue: row.dialogue } : {}),
      ...(row.minutes ? { minutes: row.minutes } : {}),
      ...(row.items ? { items: row.items } : {}),
      ...(row.room ? { room: row.room } : {}),
      ...(row.openedWith ? { openedWith: row.openedWith } : {}),
      ...(payerId && payerId !== row.submitterId ? { payerId } : {}),
      // T351 · 无录音场次：占位引用认回来源，续跑不碰音频
      ...(isTranscriptRef(row.attachmentId) ? { source: row.attachmentName } : {}),
    });
    return { accepted: out.accepted, ...(out.message ? { message: out.message } : {}) };
  }

  /**
   * 启动时把**上次进程留下的 failed 会话**重新挂出「重新处理」卡。
   * ask 是内存态的，重启就没了 —— 不补这一步，一场撞上服务重启的失败会议就永久失去把手。
   */
  reofferFailedOnBoot(): void {
    for (const row of this.deps.listFailedSessions()) {
      log.info("re-offering retry for a meeting that failed before the restart", { sessionId: row.id, projectId: row.projectId });
      void this.offerRetry(row.id, row.lang, row.error ?? "The previous attempt failed.");
    }
  }

  /** 会议对话贴进聊天（超长只留尾部并说明，绝不假装贴全了）。 */
  private async postDialogue(projectId: string, dialogue: string, chunkCount: number, lang: UserLang | undefined, room?: string): Promise<void> {
    const note =
      chunkCount > 1
        ? `\n\n> ${await this.tr(projectId, lang, `The recording is longer than one transcription request allows, so it was split into ${chunkCount} parts. **Speaker letters are per-part** — A in part 2 is not necessarily A in part 1.`)}`
        : "";
    const body =
      dialogue.length > DIALOGUE_CHAT_CAP
        ? `${await this.tr(projectId, lang, `…(truncated — showing only the last ${DIALOGUE_CHAT_CAP} characters)`)}\n${dialogue.slice(-DIALOGUE_CHAT_CAP)}`
        : dialogue;
    this.deps.postMessage(projectId, `## ${await this.tr(projectId, lang, "Meeting transcript")}${note}\n\n\`\`\`\n${body}\n\`\`\``, room);
  }

  /**
   * 弹一张多选 ask 卡并把答案解析成条目。
   *
   * 选中项判据走 `resolveMeetingSelection`：**先拿我们自己发出去的 label 原文精确匹配**，
   * 匹配不到才退回序号解析（人在自由输入框手打 `1,3`）。早先直接切分隔符认行首序号
   * 是错的 —— 标题里含 `, ` 紧跟数字（`Fix login, 2FA fallback`）会凭空多选一项
   * （review #2 major）。
   */
  private async askPick(opts: {
    projectId: string;
    header: string;
    question: string;
    items: readonly MeetingItem[];
    lang: UserLang | undefined;
    /** 会议认页（audit#2 @ 55028634 F2）：确认卡钉回录音发起页——漏掉它，非默认页
     *  发起的会议两轮确认落在默认页，人守在发起页看流程像卡死。 */
    room?: string;
  }): Promise<MeetingItem[]> {
    const noDetail = await this.tr(opts.projectId, opts.lang, "(no further detail in the meeting)");
    const options: AskOption[] = opts.items.map((it, i) => ({
      label: indexedOptionLabel(i, it.title),
      description: `[${it.type === "bug" ? "Bug" : "Feature"}] ${it.detail || noDetail}`,
    }));
    const { answer } = this.deps.asks.registerLocal({
      projectId: opts.projectId,
      header: opts.header,
      question: opts.question,
      options,
      multiSelect: true,
      ...(opts.room ? { room: opts.room } : {}),
    });
    const picked = resolveMeetingSelection(await answer, options.map((o) => o.label));
    return picked.map((i) => opts.items[i]!).filter(Boolean);
  }
}
