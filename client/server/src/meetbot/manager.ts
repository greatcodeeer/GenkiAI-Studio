/**
 * Teams 参会的总调度（T351 B 部分 · research/html-render-and-teams-join-plan-2026-11-16.md §B / §C4）。
 *
 * 一个项目同时只有一场。一场 = 一只专用的浏览器 + 这几条线：
 *
 *   页面脚本 ──audio──▶ 流式识别 ──句子──▶ 实时记录 ──▶ 发言条（页面脚本画在共享画面的左下角）
 *                                              │
 *                                              ├──▶ 会议大脑（心跳 10 秒；有人叫它时立刻）
 *                                              │        ├─ say   ──▶ 语音合成 ──▶ 页面脚本把声音接进麦克风
 *                                              │        ├─ panel ──▶ PanelManager（定宽高的画布）──▶ 页面脚本画进共享画面
 *                                              │        └─ note  ──▶ 画面右上角的一句提示
 *                                              └──▶ 会后：整份记录交给现有的会议流水线（纪要、两轮勾选、进队列）
 *
 * 上面是演讲者的全套。角色（shared `MeetBotRole`，发起时定）决定哪几条线在：
 *   记录员      没有摄像头、共享画面、发言条、面板。会议大脑不起心跳：有人叫了它的名字才思考一次，然后回话。
 *   为我发声    没有摄像头、共享画面、发言条、面板。以操作者的名字入会。会议大脑在别人说完一句之后看，要说的话先交给 `offer`：
 *               等远端安静满 `DELEGATE_QUIET_MS` 才开口，等不到就作废。主动发言有间隔和句数的上限。
 *               合成的时候有人开了口、一点声音都还没出 ⇒ 不出声（`yieldFloor`）。合成完了页面还在放 ⇒ 还算在说话（`playing`）。
 *               页面上有同名的参会者（操作者本人也在）⇒ 不思考、不出声，只记录。
 *
 * 状态只在内存里：Studio 重启时会议结束（专用浏览器由启动时的清理关掉）。
 * 这里不认识 Teams 的页面，也不认识 CDP 的细节：前者在页面脚本里，后者在 `BotBrowser` 里。
 */
import { randomBytes } from "node:crypto";
import {
  MEETBOT_MY_VOICE,
  MEETBOT_ALONE_TIMEOUT_MS,
  MEETBOT_CANVAS,
  MEETBOT_CAPTION,
  MEETBOT_CARD_LINGER_MS,
  MEETBOT_LOBBY_TIMEOUT_MS,
  meetBotBrief,
  meetBotDisplayName,
  meetBotLive,
  meetBotRole,
  meetBotRoleShares,
  meetBotVoice,
  teamsMeetingUrl,
  type MeetBotInfo,
  type MeetBotRole,
} from "@genkiai-studio/shared/meetbot";
import { createLogger } from "../log.js";
import type { TenantCtx } from "../engine/exec.js";
import type { PanelManager } from "../panel/manager.js";
import { BotBrowser, type CdpClient } from "./bot-browser.js";
import { BRAIN_CONTEXT_LINES, BRAIN_LINES_WHEN_CALLED, MeetingBrain, type BrainDecision, type BrainThink, type BrainTurnInput } from "./brain.js";
import { MeetBotKeyError, type MeetBotKeyLease, type MeetBotKeys } from "./keys.js";
import { MeetTranscript, SpeakerTimeline, addressedIn, callNames, quickAck } from "./transcript.js";
import { ASR_BYTES_PER_MS, VolcAsrStream, type AsrSentence, type AsrSocket } from "./volc-asr.js";
import { splitForSpeech, synthesizeSpeech } from "./volc-tts.js";

const log = createLogger("meetbot");

/** 打开链接之后多久还没到入会前的页面就算失败。 */
export const MEETBOT_START_TIMEOUT_MS = 3 * 60 * 1000;
/** 页面溢出多少像素以内不算溢出（滚动条、取整）。 */
const OVERFLOW_SLACK_PX = 8;
/** 记录少于这么多句（别人说的）就不出纪要。 */
const MIN_LINES_FOR_MINUTES = 3;
/** 整台 Studio 同时最多几场（在进行的，加上还在开浏览器 / 还在收尾的）。每一场占一只专用的浏览器。 */
export const MEETBOT_MAX_SESSIONS = 4;
/** 连续这么多次报用量失败 ⇒ 机器人离会（心跳 60 秒时约 4 分钟；平台的租约是 5 分钟，再久 key 也被收回了）。 */
export const MEETBOT_BEAT_FAIL_LIMIT = 4;
/** 「为我发声」：远端安静满这么久才开口。起始值，没有在真会议里调过。 */
export const DELEGATE_QUIET_MS = 1500;
/** 「为我发声」：一句话等不到空档，等这么久就作废。 */
export const DELEGATE_FLOOR_WAIT_MS = 15_000;
/** 「为我发声」：两次主动发言之间至少隔这么久（回答别人的提问不受限）。 */
export const DELEGATE_MIN_GAP_MS = 30_000;
/** 「为我发声」：主动发言最多几句（回答别人的提问不限）。 */
export const DELEGATE_INITIATIVE_SENTENCES = 3;
/** 记录员被叫到时会议大脑那一次失败：过这么久再试一次（它没有心跳来补）。 */
const RECORDER_RETRY_MS = 3_000;
/** 合成完之后，页面超过「估计放完的时刻 + 这么久」还没报放完，host 去问页面是不是还在放（页面的消息丢了时不至于一直算在说话）。 */
const PLAYBACK_SLACK_MS = 3_000;
/** 页面说还在放：过这么久再问。问不到：也过这么久再问，连着这么多次问不到就按放完算。 */
const PLAYBACK_RECHECK_MS = 1_000;
const PLAYBACK_ASK_FAIL_LIMIT = 5;
/** 页面报「放完了」时，后面送进去的声音按估计还要放这么久以上 ⇒ 这一条有疑问，当场问页面。 */
const PLAYBACK_STALE_MARGIN_MS = 250;

/** 一段话的前 `n` 句（中日文的句末标点之后，或英文的句末标点加空白之后断句）。不足 `n` 句 ⇒ 原样。 */
export function firstSentences(text: string, n: number): string {
  const whole = text.replace(/\s+/g, " ").trim();
  const parts = whole.split(/(?<=[。！？])|(?<=[.!?])\s+/).filter((part) => part.trim());
  if (parts.length <= n) return whole;
  let out = "";
  for (const part of parts.slice(0, n)) out += (out && /[\x21-\x7e]$/.test(out) ? " " : "") + part.trim();
  return out;
}

const ASR_RECONNECT_NOTE = "Speech recognition is reconnecting. The record continues when it is back.";

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

export interface MeetBotProject {
  id: string;
  name: string;
  /** 项目根（Studio 视角）。会议大脑的工作目录。 */
  path: string;
}

export interface MeetBotOperator {
  id: string;
  name: string;
  /** `users.lang` */
  lang: string;
}

export interface MeetBotDeps {
  portTag: number;
  panels: PanelManager;
  project(projectId: string): MeetBotProject | null;
  /** 这一场用的火山 key 从哪来（`keys.ts`：平台按场建一把，或者这台 Studio 自己的）。 */
  keys: MeetBotKeys;
  /** 给这只指纹开一只专用的浏览器，交回浏览器级的 CDP 连接。 */
  openBrowser(fingerprint: string): Promise<CdpClient>;
  /** 机器人脚本的全文。 */
  botScript(): Promise<string>;
  connectAsr(url: string, headers: Record<string, string>): AsrSocket;
  brainThink: BrainThink;
  /** Assistant 的标准（每一场开始时现取）。`claude` 以外的 provider ⇒ 这一场不能开（会议大脑要靠 Claude 的权限规则拒读密钥文件）。 */
  brainModel(): { model: string; effort: string; provider: string };
  /** 密钥文件的拒读规则（工作机视角的路径）。 */
  denyRules(project: MeetBotProject): string[];
  /** 状态变了。`null` = 这个项目没有参会了（状态卡撤掉）。 */
  broadcast(projectId: string, info: MeetBotInfo | null): void;
  /** 会后：整份记录交给会议流水线。 */
  finish(project: MeetBotProject, operator: MeetBotOperator, transcript: string, durationMs: number): void;
  /** 切换期准入闸关着（`host-drain.ts`）：本进程马上要被换掉 ⇒ 不发起新的参会。不给 = 无闸。 */
  draining?(): boolean;
  /** 「我的声音」：这个人的音色槽位代号（`meetbot/my-voice.ts`）。没录过或这台 Studio 不提供 ⇒ null。不给 ⇒ 发起帧里的 `mine` 一律被拒。 */
  myVoice?(operatorId: string): string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 几个时限（冒烟里改短；生产不给，用 shared 里的值和上面的常量）。 */
  timing?: Partial<{ startMs: number; lobbyMs: number; aloneMs: number; lingerMs: number; quietMs: number; floorWaitMs: number; minGapMs: number; recorderRetryMs: number; playbackSlackMs: number; playbackRecheckMs: number }>;
}

export type MeetBotAck = { ok: true } | { ok: false; code: string; message: string };

/** 发起帧里的三格（原样交进来，这里再认一遍）。 */
export interface MeetBotStartOptions {
  role?: unknown;
  voice?: unknown;
  brief?: unknown;
}

/** 「为我发声」等着开口的那一句。 */
interface PendingSpeech {
  text: string;
  lang: string | null;
  /** 这句是在回答别人对它的提问（不受主动发言的间隔限制，别人接着说话也不作废）。 */
  asked: boolean;
  /** 这一句已经让过一次（合成的时候有人开了口，放回来重新等）。再让一次就作废。 */
  yielded: boolean;
  /** 等不到空档就作废的那只表。 */
  expire: NodeJS.Timeout;
  /** 安静还差一点：到点再看一次的那只表。 */
  retry: NodeJS.Timeout | null;
}

/**
 * 机器人的声音有没有进会议，按页面的说法记的账。页面只在一轮播放结束时报（`speech` 消息，`playing:false`）。
 *   rounds      放了几轮
 *   micOff      其中几轮结束时 Teams 的麦克风是关的（别人听不到）
 *   micUnknown  其中几轮读不出 Teams 麦克风的状态（会中麦克风键的选择器是猜的：没认出按键，或者认不出它的状态）
 *   noTrack     其中几轮会议页面手里没有一条活着、开着的机器人麦克风轨（声音没有路进会议）
 *   ctxBad      其中几轮结束时页面的音频上下文没在跑（一点声音都出不来）
 *   micFound    最近一轮有没有找到 Teams 的麦克风键
 *   stalled     有几轮放不完：页面说还在放，音频上下文却没在跑。这样的一轮页面报不了结束，是看门的那只表问出来的（`checkPlayback`），不算在 rounds 里。
 *               一轮 = 页面的一次播放（从开始放到放完或者被停掉），中间 host 又送进去几段声音都算同一轮。页面给每一次播放编号（`describe().speech.seq`）
 */
interface VoiceTally {
  rounds: number;
  micOff: number;
  micUnknown: number;
  noTrack: number;
  ctxBad: number;
  micFound: boolean | null;
  stalled: number;
  /** 已经记过 `stalled`、也已经唤起过一次的那一次页面播放的编号：一次播放只做一次。认的是页面自己报的编号，不靠 host 收到的「放完了」（它可能丢）。 */
  stalledPageSeq: number | null;
  warned: boolean;
}

interface Session {
  id: string;
  project: MeetBotProject;
  operator: MeetBotOperator;
  info: MeetBotInfo;
  role: MeetBotRole;
  /** 火山语音合成的音色 id。 */
  voice: string;
  /** 「为我发声」的会前交代。它经 stdin 进每一次思考的正文（`brainBriefPreamble`），思考不存会话：不进进程参数、不落盘、不进日志、不进聊天。 */
  brief: string;
  url: string;
  /** 这一场的火山 key（`boot` 里取到之前是空串）。 */
  key: string;
  lease: MeetBotKeyLease | null;
  /** 连续几次报用量失败。 */
  beatFails: number;
  browser: BotBrowser | null;
  asr: VolcAsrStream | null;
  brain: MeetingBrain | null;
  transcript: MeetTranscript;
  speakers: SpeakerTimeline;
  /** 收到的会议音频一共多少毫秒（会议时钟）。 */
  audioMs: number;
  /** 会议大脑看到第几句了。 */
  brainCursor: number;
  /** 上一次交给会议大脑的游标（这一次思考失败时退回去）。 */
  brainCursorBefore: number;
  /** 上次思考之后有没有人叫它。 */
  addressed: "strong" | "weak" | null;
  /** 这一次思考拿走的 `addressed` 和 `floorNote`（思考失败时放回去）。 */
  addressedBefore: "strong" | "weak" | null;
  floorBefore: string | null;
  /** 记录员：被叫到的那一次思考失败后还在等重试。 */
  brainRetry: boolean;
  /** 页面脚本报的：远端此刻有人在说话。 */
  remoteVoice: boolean;
  /** 远端从什么时候起是安静的（host 的钟）。有人在说话 ⇒ null。 */
  quietSince: number | null;
  /** 「为我发声」：有新句子，但是那时还有人在说话。远端一安静就让会议大脑看。 */
  wantThink: boolean;
  /** 「为我发声」：等着开口的那一句。 */
  pending: PendingSpeech | null;
  /** 「为我发声」：上一次主动发言是什么时候开口的（host 的钟）。 */
  lastInitiativeAt: number;
  /** 「为我发声」：下一次思考要告诉会议大脑的一句（上一句没轮到说、被打断）。 */
  floorNote: string | null;
  /** 正在说的那一段话的全文（被打断时写进 `floorNote`）。留到页面把它放完。 */
  saying: string | null;
  /** 「为我发声」正在说的那一句的语种、是不是在回答提问、让过没有（合成的时候有人开口要用）。 */
  sayingLang: string | null;
  sayingAsked: boolean;
  sayingYielded: boolean;
  /** 「为我发声」正在说的那一句有没有声音已经送进页面。送进去之前有人开口 ⇒ 这一句不出声。 */
  sayingStarted: boolean;
  /** 「为我发声」开口之前 `lastInitiativeAt` 的值（这一句没出声就放回去，不占间隔）。 */
  initiativeBefore: number;
  /** 页面里还有这段话的声音在播（页面脚本的 `speech` 消息）。合成比播放快：合成完了它还在播。 */
  playing: boolean;
  /** 第几段播放（兜底的表只认自己那一段）。 */
  playSeq: number;
  /** 播放的代数：每送进页面一段声音、每一次 host 认定放完或者叫停，都加一。问页面的那一问记下当时的代数，回答到的时候代数变了就作废（它说的是之前的事）。 */
  playGen: number;
  /** 页面这一轮播放估计放到什么时候（真的钟）。只用来定什么时候去问页面，不拿它当结论。 */
  playEndsAt: number;
  /** host 已经叫页面停下来，而这一句还没有确认送到。这段时间里页面报「开始播放」不算数（那是叫停之前的事，或者叫停没送到）。 */
  stopWanted: boolean;
  /** 上一次送「停下来」是什么时候（真的钟）。操作者本人还在场、而这一句一直没送到时，隔一会儿再送。 */
  stopTellAt: number;
  /** 页面每放完一轮声音报一次这一路的情况（`notePageVoice`）。会话结束那一行带上它。 */
  voicePath: VoiceTally;
  /** 页面脚本报的：会议里有同名的参会者（操作者本人也在）。「为我发声」这时只记录。 */
  twin: boolean;
  joinedAt: number | null;
  /** 页面脚本报的：会议界面里的共享是不是开着。 */
  sharing: boolean;
  /** 共享画面用的那张面板。 */
  panelId: string | null;
  panelVersion: number;
  panelBusy: boolean;
  /** 给会议大脑的一句：页面此刻的情况。 */
  overflow: string | null;
  /** 共享刚恢复：下一次思考补画这段时间的内容。 */
  catchUp: boolean;
  /** 在说话 / 排着队要说的话。 */
  speechQueue: Array<{ text: string; lang: string | null }>;
  speaking: boolean;
  speechAbort: AbortController | null;
  aloneSince: number | null;
  timers: Set<NodeJS.Timeout>;
  ended: boolean;
  /** 收尾（识别交完最后一句、浏览器关掉）。Studio 关停时等它。 */
  closing: Promise<void> | null;
  /** 识别正在交最后几句：这段时间里的句子照常记进记录（不再画、不再说）。 */
  draining: boolean;
  /** 开浏览器那一段走完了（成了、败了、或者中途发现这一场已经结束）。 */
  bootDone: boolean;
  /** 收尾走完了。`bootDone && closeDone` 之后这个项目才能再发起一场。 */
  closeDone: boolean;
}

const refuse = (code: string, message: string): MeetBotAck => ({ ok: false, code, message });

/** 「会话结束」那一行里声音这一路的几格（不带只给 host 自己用的 `warned` 和 `stalledPageSeq`）。 */
function voicePathFields(v: VoiceTally): Omit<VoiceTally, "warned" | "stalledPageSeq"> {
  return { rounds: v.rounds, micOff: v.micOff, micUnknown: v.micUnknown, noTrack: v.noTrack, ctxBad: v.ctxBad, micFound: v.micFound, stalled: v.stalled };
}

export class MeetBotManager {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: MeetBotDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** 这台 Studio 能不能发起参会（取得到 key）。项目列表里的 `meetbot` 一格。 */
  available(): boolean {
    return this.deps.keys.available();
  }

  /**
   * 这个音色此刻有没有被一场还没走完的参会用着（在进行中，或还在开浏览器 / 收尾）。
   * 「我的声音」靠它守一条线：用着的槽位不能删、不能分给别人（`meetbot/my-voice.ts`）。
   */
  voiceInUse(speaker: string): boolean {
    for (const s of this.sessions.values()) if (s.voice === speaker && (meetBotLive(s.info) || !(s.bootDone && s.closeDone))) return true;
    return false;
  }

  /** 还没走完的参会场数（在进行中，或还在开浏览器 / 收尾）：整台的上限与自节点自动更新的忙碌判据都数它。 */
  activeCount(): number {
    let active = 0;
    for (const s of this.sessions.values()) if (meetBotLive(s.info) || !(s.bootDone && s.closeDone)) active++;
    return active;
  }

  infoOf(projectId: string): MeetBotInfo | null {
    return this.sessions.get(projectId)?.info ?? null;
  }

  private publish(s: Session): void {
    this.deps.broadcast(s.project.id, { ...s.info });
  }

  private setState(s: Session, patch: Partial<MeetBotInfo>): void {
    const before = JSON.stringify(s.info);
    Object.assign(s.info, patch);
    if (patch.note === undefined && "note" in patch) delete s.info.note;
    if (JSON.stringify(s.info) !== before) this.publish(s);
  }

  private later(s: Session, ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(() => {
      s.timers.delete(t);
      if (!s.ended) fn();
    }, ms);
    t.unref?.();
    s.timers.add(t);
    return t;
  }

  /**
   * 定时向平台报用量（平台按场建的 key 才有；本机的 key `beatMs` 是 0，不报）。
   * 额度用完、平台收回了这一把、连续报不上去 ⇒ 机器人离会，照常出纪要。
   */
  private armBeat(s: Session): void {
    const lease = s.lease;
    if (!lease || lease.beatMs <= 0 || s.ended) return;
    this.later(s, lease.beatMs, () => {
      void lease
        .beat(s.audioMs / 1000)
        .then(
          (r) => {
            s.beatFails = 0;
            if (r.exceeded) this.leaveBecause(s, "This week's meeting minutes are used up.");
          },
          (err: unknown) => {
            s.beatFails++;
            const gone = err instanceof MeetBotKeyError && err.gone;
            log.warn("meetbot usage report failed", { projectId: s.project.id, sessionId: s.id, fails: s.beatFails, gone, err: err instanceof Error ? err.message : String(err) });
            if (gone) this.leaveBecause(s, "The speech service key for this meeting was withdrawn.");
            else if (s.beatFails >= MEETBOT_BEAT_FAIL_LIMIT) this.leaveBecause(s, "The platform could not be reached for too long.");
          },
        )
        .finally(() => this.armBeat(s));
    });
  }

  private leaveBecause(s: Session, note: string): void {
    if (s.ended) return;
    log.info("meetbot leaves the meeting", { projectId: s.project.id, sessionId: s.id, note });
    void s.browser?.call("leave").catch(() => undefined);
    this.end(s, "ended", note);
  }

  /** 发起一场。立刻回执；之后的进展走状态帧。 */
  start(projectId: string, rawUrl: unknown, operator: MeetBotOperator, options: MeetBotStartOptions = {}): MeetBotAck {
    const project = this.deps.project(projectId);
    if (!project) return refuse("no_project", "This project does not exist.");
    const url = teamsMeetingUrl(rawUrl);
    if (!url) return refuse("meetbot_bad_url", "This is not a Teams meeting link.");
    if (this.deps.draining?.()) return refuse("meetbot_draining", "This Studio is updating and restarts in a moment. Start the meeting again when it is back.");
    // 角色和音色：没给 ⇒ 演讲者和默认音色（旧客户端）。给了但不认识 ⇒ 拒绝，不替人换成别的
    const role = meetBotRole(options.role);
    if (!role) return refuse("meetbot_bad_role", "This Studio does not know this bot role. Update the app, or pick another role.");
    // 「我的声音」：帧里只有 `mine` 这个词，槽位代号由这里按发起人查出来。客户端给的任何别的值都只在预置音色里认
    let voice: string | null;
    if (options.voice === MEETBOT_MY_VOICE) {
      voice = this.deps.myVoice?.(operator.id) ?? null;
      if (!voice) return refuse("meetbot_no_my_voice", "Your own voice is not ready. Record it first, or pick another voice.");
    } else {
      voice = meetBotVoice(options.voice);
      if (!voice) return refuse("meetbot_bad_voice", "This voice is not available. Pick another voice.");
    }
    const brief = role === "delegate" ? meetBotBrief(options.brief) : "";
    const existing = this.sessions.get(projectId);
    if (existing && meetBotLive(existing.info)) return refuse("meetbot_busy", "The bot is already in a meeting for this project.");
    // 上一场还在开浏览器或还在收尾：这个项目先占着，等它走完才能再发起（review#61：反复点开始 / 离开，每一下都会多开一只浏览器）
    if (existing && !(existing.bootDone && existing.closeDone)) return refuse("meetbot_busy", "The previous session is still closing. Try again in a few seconds.");
    // 整台 Studio 的上限：每一场占一只专用的浏览器
    if (this.activeCount() >= MEETBOT_MAX_SESSIONS) return refuse("meetbot_capacity", `This Studio already runs ${MEETBOT_MAX_SESSIONS} meeting bots. Try again when one of them has left.`);
    if (!this.deps.keys.available()) return refuse("meetbot_unavailable", "Teams join is not available on this Studio.");
    const brain = this.deps.brainModel();
    if (brain.provider !== "claude" || !brain.model) return refuse("meetbot_brain_model", "Teams join needs a Claude model as the Assistant standard.");
    if (existing) this.drop(existing);
    const id = `mb_${randomBytes(6).toString("hex")}`;
    const s: Session = {
      id,
      project,
      operator,
      info: { id, state: "starting", sharing: false, startedAt: this.now(), startedBy: { id: operator.id, name: operator.name }, displayName: meetBotDisplayName(operator.name, role), role },
      role,
      voice,
      brief,
      url,
      key: "",
      lease: null,
      beatFails: 0,
      browser: null,
      asr: null,
      brain: null,
      transcript: new MeetTranscript(),
      speakers: new SpeakerTimeline(),
      audioMs: 0,
      brainCursor: 0,
      brainCursorBefore: 0,
      addressed: null,
      addressedBefore: null,
      floorBefore: null,
      brainRetry: false,
      remoteVoice: false,
      quietSince: null,
      wantThink: false,
      pending: null,
      lastInitiativeAt: 0,
      floorNote: null,
      saying: null,
      sayingLang: null,
      sayingAsked: false,
      sayingYielded: false,
      sayingStarted: false,
      initiativeBefore: 0,
      playing: false,
      playSeq: 0,
      playGen: 0,
      playEndsAt: 0,
      stopWanted: false,
      stopTellAt: 0,
      voicePath: { rounds: 0, micOff: 0, micUnknown: 0, noTrack: 0, ctxBad: 0, micFound: null, stalled: 0, stalledPageSeq: -1, warned: false },
      twin: false,
      joinedAt: null,
      sharing: false,
      panelId: null,
      panelVersion: 0,
      panelBusy: false,
      overflow: null,
      catchUp: false,
      speechQueue: [],
      speaking: false,
      speechAbort: null,
      aloneSince: null,
      timers: new Set(),
      ended: false,
      closing: null,
      draining: false,
      bootDone: false,
      closeDone: false,
    };
    this.sessions.set(projectId, s);
    this.publish(s);
    // 「我的声音」的槽位代号不进日志（配上这个火山账号的任何一把 key 就能用这个音色合成）：只写 mine
    log.info("meetbot session started", { projectId, sessionId: id, by: operator.id, role, voice: options.voice === MEETBOT_MY_VOICE ? MEETBOT_MY_VOICE : voice, myVoice: options.voice === MEETBOT_MY_VOICE, briefChars: brief.length, brainModel: brain.model, brainEffort: brain.effort });
    void this.boot(s, brain)
      .catch((err: unknown) => this.end(s, "failed", `The bot could not start: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        s.bootDone = true;
      });
    return { ok: true };
  }

  /** 操作者点了离开。 */
  stop(projectId: string, by: string): MeetBotAck {
    const s = this.sessions.get(projectId);
    if (!s || !meetBotLive(s.info)) return refuse("meetbot_none", "The bot is not in a meeting.");
    log.info("meetbot leave requested", { projectId, sessionId: s.id, by });
    void s.browser?.call("leave").catch(() => undefined);
    this.end(s, "ended", "Left the meeting.");
    return { ok: true };
  }

  private async boot(s: Session, brain: { model: string; effort: string }): Promise<void> {
    // 时限从这里起算：读脚本、开浏览器、打开链接、过入会前的页面，哪一步卡住都在时限内判失败（不会一直停在 starting）
    this.later(s, this.deps.timing?.startMs ?? MEETBOT_START_TIMEOUT_MS, () => {
      if (s.info.state === "starting") {
        this.end(s, "failed", s.browser ? "The meeting page did not get to the join screen." : s.lease ? "The bot's browser did not open in time." : "The speech service key did not arrive in time.");
      }
    });
    // 这一场的火山 key（`keys.ts`）。取不到（额度用完、平台不通）⇒ 这一场不开，不开浏览器
    let lease: MeetBotKeyLease;
    try {
      lease = await this.deps.keys.acquire(s.operator, s.id);
    } catch (err) {
      this.end(s, "failed", err instanceof MeetBotKeyError ? err.message : "The speech service key could not be obtained.");
      return;
    }
    if (s.ended) {
      // key 到手之前这一场已经结束了：当场交回
      void lease.release(0).catch(() => undefined);
      return;
    }
    s.lease = lease;
    s.key = lease.apiKey;
    this.armBeat(s);
    const script = await this.deps.botScript();
    // 开浏览器之前再看一眼：这一场已经结束（操作者马上点了离开）就不开了
    if (s.ended) return;
    const cdp = await this.deps.openBrowser(`mb-${s.id}`);
    if (s.ended) {
      // 浏览器开好之前这一场已经结束了（操作者点了离开 / 时限到了）：这只刚开的浏览器当场关掉，不留给回收器
      await cdp.send("Browser.close", {}, null, 5_000).catch(() => undefined);
      cdp.close();
      return;
    }
    const browser = new BotBrowser({
      cdp,
      script,
      onEmit: (msg) => this.onEmit(s, msg),
      onGone: (why) => this.end(s, s.joinedAt ? "ended" : "failed", s.joinedAt ? `The bot's browser closed (${why}).` : `The bot's browser could not stay open (${why}).`),
    });
    s.browser = browser;
    const ctx: TenantCtx = { projectId: s.project.id };
    s.brain = new MeetingBrain({
      think: this.deps.brainThink,
      ctx,
      cwd: s.project.path,
      model: brain.model,
      effort: brain.effort,
      context: { projectName: s.project.name, displayName: s.info.displayName, operatorName: s.operator.name, operatorLang: s.operator.lang, role: s.role, brief: s.brief },
      denyRules: this.deps.denyRules(s.project),
      portTag: this.deps.portTag,
      // 「为我发声」不续接会话（会前交代和记录都不进 CLI 的会话文件）：每一次思考带上之前的记录
      replay: s.role === "delegate",
      gather: () => this.gather(s),
      onDecision: (d, input) => this.onDecision(s, d, input),
      onError: () => {
        // 这一批句子没被看到：游标退回去，下一次连同新句子一起看。这一次拿走的「有人叫它」和发言的下落也放回去
        s.brainCursor = s.brainCursorBefore;
        s.addressed ??= s.addressedBefore;
        s.floorNote ??= s.floorBefore;
        // 记录员没有心跳：被叫到的那一次失败了就没有下一次。过一会儿再试一次（只一次）
        if (s.role === "recorder" && s.addressed === "strong" && !s.brainRetry) {
          s.brainRetry = true;
          this.later(s, this.deps.timing?.recorderRetryMs ?? RECORDER_RETRY_MS, () => s.brain?.nudge());
        }
      },
    });
    await browser.start(s.url);
  }

  // ── 页面脚本发来的消息 ─────────────────────────────────────────────────

  private onEmit(s: Session, msg: Record<string, unknown>): void {
    if (s.ended) return;
    const t = msg["t"];
    if (t === "audio") {
      if (typeof msg["pcm"] !== "string" || !s.asr) return;
      const pcm = Buffer.from(msg["pcm"], "base64");
      if (pcm.length === 0 || pcm.length > 64_000) return;
      s.audioMs += pcm.length / ASR_BYTES_PER_MS;
      s.asr.push(pcm);
      return;
    }
    if (t === "state") return this.onPageState(s, msg);
    if (t === "speech") {
      if (msg["playing"] !== true) this.notePageVoice(s, msg);
      return this.onPagePlayback(s, msg["playing"] === true);
    }
    if (t === "voice") return this.onRemoteVoice(s, msg["on"] === true, typeof msg["heldMs"] === "number" && msg["heldMs"] > 0 ? msg["heldMs"] : 0);
    if (t === "bargeIn") {
      // 机器人说话时有人开口：立刻停（页面脚本已经自己停了播放），排着的话也不说了
      if (s.speaking || s.playing || s.speechQueue.length > 0) {
        log.info("meetbot speech interrupted by a participant", { sessionId: s.id });
        // 「为我发声」：被打断的话不自动重说。告诉会议大脑，由它按后面的内容决定要不要接着说
        if (s.role === "delegate" && s.saying) {
          s.floorNote = `Someone started to talk while you were saying: "${clip(s.saying, 240)}". You stopped, and part of it was not heard. Do not start it again from the beginning.`;
        }
      }
      s.speechQueue.length = 0;
      s.speechAbort?.abort();
      // 页面已经自己停了播放：这段话到此为止
      s.playing = false;
      s.saying = null;
      s.playGen++;
      return;
    }
    if (t === "log") log.debug("meetbot page", { sessionId: s.id, event: String(msg["event"] ?? "").slice(0, 80) });
  }

  private onPageState(s: Session, msg: Record<string, unknown>): void {
    const stage = msg["stage"];
    const browser = s.browser;
    if (!browser) return;
    // 名字随时给：入会前的页面什么时候出现都填得上。摄像头和共享画面只有演讲者开
    const shares = meetBotRoleShares(s.role);
    void browser.call("config", [{ name: s.info.displayName, camera: shares, share: shares }]).catch(() => undefined);
    if (typeof msg["speaker"] === "string" || msg["speaker"] === null) s.speakers.note(s.audioMs, typeof msg["speaker"] === "string" ? msg["speaker"].slice(0, 80) : null);
    if (stage === "failed") return this.end(s, "failed", "The meeting could not be joined (the page reported a failure).");
    if (stage === "ended") return this.end(s, s.joinedAt ? "ended" : "failed", s.joinedAt ? "The meeting ended, or the bot was removed." : "The bot was not let into the meeting.");
    if (stage === "lobby") {
      if (s.info.state !== "lobby") {
        this.setState(s, { state: "lobby" });
        this.later(s, this.deps.timing?.lobbyMs ?? MEETBOT_LOBBY_TIMEOUT_MS, () => {
          if (s.info.state === "lobby") {
            void s.browser?.call("leave").catch(() => undefined);
            this.end(s, "failed", "Nobody let the bot in within 10 minutes.");
          }
        });
      }
      return;
    }
    if (stage !== "inMeeting") return;
    if (!s.joinedAt) this.onJoined(s);
    this.onTwin(s, msg["twin"] === true);
    const sharing = msg["sharing"] === true;
    if (sharing !== s.sharing) {
      s.sharing = sharing;
      this.setState(s, { sharing });
      if (sharing) {
        // 共享恢复：把手里的页面再送一次，并让会议大脑补画这段时间的内容（§B3）
        s.catchUp = true;
        void this.pushPage(s);
      }
    }
    // 会议里只剩机器人：满 2 分钟就离会
    const others = typeof msg["others"] === "number" ? msg["others"] : null;
    if (others === 0) {
      if (s.aloneSince === null) s.aloneSince = this.now();
      else if (this.now() - s.aloneSince >= (this.deps.timing?.aloneMs ?? MEETBOT_ALONE_TIMEOUT_MS)) {
        void browser.call("leave").catch(() => undefined);
        this.end(s, "ended", "Everyone else left the meeting.");
      }
    } else if (others !== null) s.aloneSince = null;
  }

  private onJoined(s: Session): void {
    s.joinedAt = this.now();
    this.setState(s, { state: "joined" });
    log.info("meetbot joined the meeting", { sessionId: s.id, projectId: s.project.id });
    const browser = s.browser!;
    // 一次带用户手势的求值：恢复音频上下文（不然采不到声音、也放不出声音）
    void browser.call("kick", [], { userGesture: true }).catch(() => undefined);
    if (meetBotRoleShares(s.role)) void browser.call("setFrame", [{ html: null, captions: [], note: null }]).catch(() => undefined);
    // 页面脚本报「有人在说话」之前按安静算
    s.quietSince = this.now();
    s.asr = new VolcAsrStream({
      apiKey: s.key,
      connect: this.deps.connectAsr,
      onSentence: (sentence) => this.onSentence(s, sentence),
      onState: (state) => {
        if (s.ended) return;
        // 识别在重连时在状态卡上说一声；恢复了就撤掉（只撤这一句：状态卡上别的说明不归它管）
        if (state === "reconnecting") this.setState(s, { note: ASR_RECONNECT_NOTE });
        else if (state === "open" && s.info.note === ASR_RECONNECT_NOTE) this.setState(s, { note: s.twin ? this.twinNote(s) : undefined });
      },
    });
    s.asr.start();
    // 记录员不起心跳：有人叫了它的名字才思考
    s.brain?.start({ heartbeat: s.role !== "recorder" });
  }

  /**
   * 一轮播放结束时页面报的：这一轮的声音有没有路进会议。host 这边合成和送进页面都成功，也不等于会议里听得到：
   * 声音是放进一条假的麦克风轨的，Teams 的麦克风关着、或者会议页面没拿这条轨，别人就听不到。
   * 页面的说法是听不到的第一轮打一条 WARN，之后只记数。全场的数在「会话结束」那一行。
   */
  private notePageVoice(s: Session, msg: Record<string, unknown>): void {
    // 不带这几格的 `speech` 消息不是一轮播放的结束报告
    if (!("mic" in msg)) return;
    const mic = msg["mic"] === true ? true : msg["mic"] === false ? false : null;
    const tracks = (msg["tracks"] ?? null) as { live?: unknown; enabled?: unknown } | null;
    const enabled = typeof tracks?.enabled === "number" ? tracks.enabled : null;
    const ctx = typeof msg["ctx"] === "string" ? msg["ctx"].slice(0, 20) : null;
    const v = s.voicePath;
    v.rounds++;
    v.micFound = msg["micFound"] === true;
    if (mic === false) v.micOff++;
    else if (mic === null) v.micUnknown++;
    if (enabled === 0) v.noTrack++;
    if (ctx !== "running") v.ctxBad++;
    if (mic === false || enabled === 0 || ctx !== "running") {
      this.warnVoice(s, { mic, micFound: v.micFound, tracksLive: typeof tracks?.live === "number" ? tracks.live : null, tracksEnabled: enabled, ctx });
    }
  }

  /**
   * 看门的那只表问到的：页面说还在放，音频上下文却没在跑。排着的声音放不出来，页面也就永远报不了这一轮的结束
   * （`notePageVoice` 那几格是它放完时才报的）。页面的一次播放只记一次、只带用户手势唤起一次音频上下文：
   * 这只表每送进去一批声音就重新上一次，同一次播放会被问到很多回。是不是同一次播放，认页面报的编号（`pageSeq`）。唤起来了页面自己放完、照常报。
   * 唤不起来时 host 照旧算它在放，后面的话排不上（上下文起不来，放开也出不了声）。页面每收到一段声音自己也会再试着唤起。
   */
  private noteStalledVoice(s: Session, ctx: string, pageSeq: number | null): void {
    const v = s.voicePath;
    if (v.stalledPageSeq === pageSeq) return;
    v.stalledPageSeq = pageSeq;
    v.stalled++;
    this.warnVoice(s, { stalled: true, ctx: ctx.slice(0, 20) });
    void s.browser?.call("kick", [], { userGesture: true }).catch(() => undefined);
  }

  /** 页面的说法是这一场的声音可能进不了会议：一场只打一条 WARN（第一次），之后的都在「会话结束」那一行的数里。 */
  private warnVoice(s: Session, fields: Record<string, unknown>): void {
    if (s.voicePath.warned) return;
    s.voicePath.warned = true;
    log.warn("meetbot speech may not have reached the meeting", { sessionId: s.id, ...fields });
  }

  /** 页面脚本报的：它在放机器人的声音 / 放完了（或者被停掉了）。 */
  private onPagePlayback(s: Session, playing: boolean): void {
    if (playing) {
      // host 已经叫它停了：这条「开始播放」到得晚，或者叫停还没送到。不把状态改回去（改回去的话，重发叫停的那只表就不发了）
      if (!s.stopWanted) s.playing = true;
      return;
    }
    // 按估计后面又送进去的声音还没放完：这条「放完了」可能说的是上一轮，也可能是真的（有一段声音没送到，估计偏长）。
    // 分不清，所以当场问页面，以它的回答为准。问不到 ⇒ 不下结论，留给到点的那一问（`checkPlayback`）
    if (s.playing && !s.stopWanted && Date.now() < s.playEndsAt - PLAYBACK_STALE_MARGIN_MS) {
      const browser = s.browser;
      if (!browser) return;
      const gen = s.playGen;
      void browser.call("describe", [], { timeoutMs: 5_000 }).then(
        (d) => {
          // 问了之后又送进去过声音、或者这一轮已经停了：这个回答说的是之前的事
          if (s.ended || !s.playing || s.playGen !== gen) return;
          if ((d as { speech?: { playing?: unknown } } | null)?.speech?.playing !== true) this.finishPlayback(s);
        },
        () => undefined,
      );
      return;
    }
    this.finishPlayback(s);
  }

  /** 页面这一轮播放完了。 */
  private finishPlayback(s: Session): void {
    s.playing = false;
    s.playGen++;
    // host 还在合成后面的段，或者还排着话：这段话没完
    if (s.speaking || s.speechQueue.length > 0) return;
    s.saying = null;
    this.tryFloor(s);
  }

  /** 页面脚本报的远端音量：有人开口 / 安静下来（`heldMs` = 报「安静」之前页面已经等了多久）。 */
  private onRemoteVoice(s: Session, on: boolean, heldMs: number): void {
    s.remoteVoice = on;
    s.quietSince = on ? null : this.now() - heldMs;
    if (on) {
      // 「为我发声」：这一句还在合成、一点声音都没出，就有人开了口 ⇒ 不出声
      if (s.role === "delegate" && s.speaking && s.saying && !s.sayingStarted) this.yieldFloor(s);
      return;
    }
    if (s.wantThink) {
      s.wantThink = false;
      s.brain?.nudge();
    }
    this.tryFloor(s);
  }

  private twinNote(s: Session): string {
    return `${s.operator.name} is in the meeting. The bot only records.`;
  }

  /** 页面脚本报的：会议里有没有同名的参会者。只有「为我发声」在意：操作者本人在场时它只记录。 */
  private onTwin(s: Session, twin: boolean): void {
    if (s.role !== "delegate") return;
    if (twin === s.twin) {
      // 操作者本人还在场，而「停下来」一直没送到：隔一会儿再送
      const every = 3 * (this.deps.timing?.playbackRecheckMs ?? PLAYBACK_RECHECK_MS);
      if (twin && s.stopWanted && Date.now() - s.stopTellAt >= every) this.tellStop(s);
      return;
    }
    s.twin = twin;
    log.info("meetbot delegate: a participant with the same name", { sessionId: s.id, present: twin });
    const note = this.twinNote(s);
    if (twin) {
      this.dropPending(s, null);
      s.speechQueue.length = 0;
      s.speechAbort?.abort();
      // 合成可能已经完了，页面里排好的声音还在播：明确让页面停
      const wasSpeaking = s.playing || s.speaking;
      s.playing = false;
      s.saying = null;
      s.playGen++;
      if (wasSpeaking) this.tellStop(s);
      this.setState(s, { note });
    } else if (s.info.note === note) this.setState(s, { note: undefined });
  }

  // ── 记录 ───────────────────────────────────────────────────────────────

  private onSentence(s: Session, sentence: AsrSentence): void {
    // 结束之后识别还在交最后几句（`end` 里等它交完）：照常记进记录，纪要要用；不再更新画面、不再叫会议大脑、不再说话
    if (s.ended && !s.draining) return;
    const name = s.speakers.nameFor(sentence.startMs, sentence.endMs);
    s.transcript.add({ atMs: sentence.endMs, name, text: sentence.text, lang: sentence.lang });
    if (s.ended) return;
    if (s.role === "delegate") return this.onSentenceForDelegate(s, sentence);
    if (meetBotRoleShares(s.role)) this.pushCaptions(s);
    const hit = addressedIn(sentence.text, s.info.displayName);
    // 记录员只认叫名字：「机器人 / 助手」这类泛称不理会
    if (!hit || (s.role === "recorder" && hit !== "strong")) return;
    if (hit === "strong" || s.addressed === null) s.addressed = hit;
    if (hit === "strong" && !s.speaking && s.speechQueue.length === 0) {
      // 被叫到名字：先说一句固定的应答（不经过模型），会议大脑同时开始
      const ack = quickAck(sentence.lang);
      this.speak(s, ack.text, ack.lang, false);
    }
    s.brainRetry = false;
    s.brain?.nudge();
  }

  /**
   * 「为我发声」：别人每说完一句，会议大脑看一次。没有固定的应答（那是机器人的口气）。
   * 远端已经安静 ⇒ 马上看。还有人在说 ⇒ 等他停下来（`onRemoteVoice`），心跳兜底。叫到操作者的名字 ⇒ 不等。
   */
  private onSentenceForDelegate(s: Session, sentence: AsrSentence): void {
    // 别人接着说了话：等着的那一句如果是它自己要说的，话题已经过去，作废。回答别人提问的那一句留着，等空档
    if (s.pending && !s.pending.asked) this.dropPending(s, "The conversation moved on before there was a pause, so your comment was not said.");
    if (s.twin) return;
    const hit = addressedIn(sentence.text, s.info.displayName, callNames(s.operator.name));
    if (hit === "strong" || (hit && s.addressed === null)) s.addressed = hit;
    if (hit === "strong" || !s.remoteVoice) s.brain?.nudge();
    else s.wantThink = true;
  }

  private pushCaptions(s: Session): void {
    void s.browser?.call("setFrame", [{ captions: s.transcript.captions(MEETBOT_CAPTION.maxLines) }]).catch(() => undefined);
  }

  // ── 会议大脑 ───────────────────────────────────────────────────────────

  private gather(s: Session): BrainTurnInput | null {
    if (s.ended || !s.joinedAt) return null;
    // 记录员：没有人叫它的名字就不调模型。「为我发声」：操作者本人在场时不调模型
    if (s.role === "recorder" && s.addressed !== "strong") return null;
    if (s.role === "delegate" && s.twin) return null;
    const fresh = s.transcript.since(s.brainCursor);
    // 不调模型的门：上次之后没有别人说的完整句子，也没有要补画的 ⇒ 这一拍跳过
    if (!fresh.some((l) => !l.bot) && !s.catchUp) return null;
    s.brainCursorBefore = s.brainCursor;
    s.brainCursor = s.transcript.count;
    const addressed = s.addressed;
    s.addressedBefore = addressed;
    s.addressed = null;
    const floor = s.floorNote;
    s.floorBefore = floor;
    s.floorNote = null;
    if (!meetBotRoleShares(s.role)) {
      // 没有共享画面的角色：正文里不写画面那一行。记录员这一次带够之前的上下文。「为我发声」每一次都带上新句子之前的记录
      const all = s.role === "delegate" ? s.transcript.since(0) : [];
      const earlier = all.slice(Math.max(0, all.length - fresh.length - BRAIN_CONTEXT_LINES), Math.max(0, all.length - fresh.length));
      return {
        clockMs: s.audioMs,
        lines: fresh,
        addressed,
        sharing: false,
        screen: null,
        ...(floor ? { floor } : {}),
        ...(s.role === "recorder" ? { maxLines: BRAIN_LINES_WHEN_CALLED } : {}),
        ...(earlier.length > 0 ? { earlier } : {}),
      };
    }
    const screen = !s.sharing
      ? "The screen is not shared now: do not send a panel instruction."
      : s.panelBusy
        ? "The page is being drawn now."
        : s.panelId === null
          ? "No page is on the screen yet."
          : s.overflow
            ? `The page is on the screen, but ${s.overflow}`
            : s.catchUp
              ? "Sharing was just restored: bring the page up to date with what was said while it was not shared."
              : "The page is on the screen.";
    s.catchUp = false;
    return { clockMs: s.audioMs, lines: fresh, addressed, sharing: s.sharing, screen };
  }

  private onDecision(s: Session, d: BrainDecision, input: BrainTurnInput): void {
    if (s.ended) return;
    s.brainRetry = false;
    if (d.say) {
      const lang = d.sayLang ?? input.lines.findLast((l) => !l.bot)?.lang ?? null;
      if (s.role === "delegate") this.offer(s, d.say, lang, d.asked);
      // 记录员只在被叫到名字的那一次回话（`gather` 已经拦过一道，这里再守一道）
      else if (s.role !== "recorder" || input.addressed === "strong") this.speak(s, d.say, lang, true);
    }
    // 没有共享画面的角色：提示和面板都不画
    if (!meetBotRoleShares(s.role)) return;
    if (d.note !== null || d.panel) void s.browser?.call("setFrame", [{ note: d.note }]).catch(() => undefined);
    if (d.panel && s.sharing) this.draw(s, d.panel, d.panelTitle);
  }

  // ── 「为我发声」：等安静再开口 ─────────────────────────────────────────

  /**
   * 会议大脑要说一句话。不马上说：先过几道门，再等远端安静（`tryFloor`）。
   * 没说成的原因写进 `floorNote`，下一次思考时告诉会议大脑。
   */
  private offer(s: Session, text: string, lang: string | null, asked: boolean): void {
    if (s.twin) return;
    // 这一次思考开始之后它自己说过话，或者有一句正在合成、还没记进记录：这一句是照着旧的记录想的，不说。下一次思考会看到它自己那一句。
    // 它上一句还在放（那一句这次思考已经看到了）⇒ 照常排着，放完再看空档（`tryFloor`）
    if (s.transcript.since(s.brainCursor).some((l) => l.bot) || (s.saying !== null && !s.sayingStarted)) return;
    let say = text;
    if (!asked) {
      // 主动发言：思考的这段时间里别人又说了话 ⇒ 话题可能已经过去
      if (s.transcript.since(s.brainCursor).some((l) => !l.bot)) {
        s.floorNote = "People went on talking while you were thinking, so your comment was not said.";
        return;
      }
      const gap = this.deps.timing?.minGapMs ?? DELEGATE_MIN_GAP_MS;
      if (s.lastInitiativeAt > 0 && this.now() - s.lastInitiativeAt < gap) {
        s.floorNote = `You spoke on your own initiative less than ${Math.round(gap / 1000)} seconds ago, so this comment was not said. Wait for a better moment.`;
        return;
      }
      say = firstSentences(text, DELEGATE_INITIATIVE_SENTENCES);
    }
    // 新的一句顶掉还在等的那一句（它是照着更新的记录想的）
    this.dropPending(s, null);
    const expire = this.later(s, this.deps.timing?.floorWaitMs ?? DELEGATE_FLOOR_WAIT_MS, () => {
      this.dropPending(s, "Nobody stopped talking long enough, so what you wanted to say was not said.");
    });
    s.pending = { text: say, lang, asked, yielded: false, expire, retry: null };
    this.tryFloor(s);
  }

  /** 等着的那一句不说了。`why` = 告诉会议大脑的原因（null = 不用告诉）。 */
  private dropPending(s: Session, why: string | null): void {
    const p = s.pending;
    if (!p) return;
    s.pending = null;
    for (const t of [p.expire, p.retry]) {
      if (!t) continue;
      clearTimeout(t);
      s.timers.delete(t);
    }
    if (why) {
      s.floorNote = why;
      log.info("meetbot delegate speech dropped", { sessionId: s.id, asked: p.asked, why });
    }
  }

  /** 等着的那一句现在能不能说：自己没有在说话，远端安静满了时限。还差一点 ⇒ 到点再看一次。 */
  private tryFloor(s: Session): void {
    const p = s.pending;
    if (!p || s.ended || s.twin) return;
    if (s.speaking || s.playing || s.speechQueue.length > 0) return; // 自己上一句还没说完：页面放完时再来（`onPagePlayback`）
    if (s.remoteVoice || s.quietSince === null) return; // 有人在说：等页面脚本报安静（`onRemoteVoice`）
    const since = s.quietSince;
    const wait = (this.deps.timing?.quietMs ?? DELEGATE_QUIET_MS) - (this.now() - since);
    if (wait <= 0) return this.takeFloor(s, p);
    if (p.retry) return;
    p.retry = this.later(s, wait, () => {
      if (s.pending !== p) return;
      p.retry = null;
      // 这只表走完，而且这段时间里没有人开过口（安静的起点没变）⇒ 安静够久了，说。别的情况重新看一遍
      if (!s.remoteVoice && s.quietSince === since && !s.speaking && !s.playing && s.speechQueue.length === 0 && !s.twin) this.takeFloor(s, p);
      else this.tryFloor(s);
    });
  }

  /** 轮到它了：把等着的那一句说出去。记录在第一段声音真的送进页面时才写（`drainSpeech`）。 */
  private takeFloor(s: Session, p: PendingSpeech): void {
    this.dropPending(s, null);
    s.initiativeBefore = s.lastInitiativeAt;
    if (!p.asked) s.lastInitiativeAt = this.now();
    s.sayingAsked = p.asked;
    s.sayingYielded = p.yielded;
    this.speak(s, p.text, p.lang, true);
  }

  /**
   * 合成的这段时间里有人开了口，而这一句一点声音都还没出：不出声（页面的抢话判断要等开始播放之后才数，那时已经压着别人说了一小段）。
   * 回答别人提问的那一句放回去重新等空档，只放回一次。它自己要说的那一句作废，并告诉会议大脑。
   */
  private yieldFloor(s: Session): void {
    const text = s.saying;
    const lang = s.sayingLang;
    s.saying = null;
    s.speechQueue.length = 0;
    s.speechAbort?.abort();
    s.lastInitiativeAt = s.initiativeBefore;
    if (!text) return;
    log.info("meetbot delegate yielded the floor before speaking", { sessionId: s.id, asked: s.sayingAsked, again: s.sayingYielded });
    if (s.sayingAsked && !s.sayingYielded) {
      const expire = this.later(s, this.deps.timing?.floorWaitMs ?? DELEGATE_FLOOR_WAIT_MS, () => {
        this.dropPending(s, "Nobody stopped talking long enough, so what you wanted to say was not said.");
      });
      s.pending = { text, lang, asked: true, yielded: true, expire, retry: null };
      return;
    }
    s.floorNote = "Someone started to talk just before you spoke, so what you wanted to say was not said.";
  }

  // ── 共享画面 ───────────────────────────────────────────────────────────

  private draw(s: Session, brief: string, title: string | null): void {
    s.panelBusy = true;
    s.overflow = null;
    void this.deps.panels
      .draw({
        room: s.project.id,
        id: s.panelId,
        brief,
        title: title ?? (s.panelId ? null : "Meeting"),
        surface: { kind: "canvas", width: MEETBOT_CANVAS.width, height: MEETBOT_CANVAS.height, reserve: { width: MEETBOT_CAPTION.width, height: MEETBOT_CAPTION.height } },
        lang: s.operator.lang,
        by: s.operator.id,
        chatBlock: false,
        onSettled: (r) => {
          if (s.ended) return;
          // 画的时候排着别的指令 ⇒ PanelManager 会接着画下一版，那一版的回调再来
          if (r.ok) {
            s.panelVersion = r.version;
            void this.pushPage(s);
          } else log.warn("meetbot page draw failed", { sessionId: s.id, err: (r.error ?? "").slice(0, 200) });
          s.panelBusy = false;
        },
      })
      .then((ack) => {
        if (!ack.ok) {
          s.panelBusy = false;
          log.warn("meetbot page draw refused", { sessionId: s.id, code: ack.code });
          return;
        }
        s.panelId = ack.id;
      })
      .catch((err: unknown) => {
        s.panelBusy = false;
        log.warn("meetbot page draw threw", { sessionId: s.id, err: err instanceof Error ? err.message : String(err) });
      });
  }

  /** 把手里最新的页面送进共享画面，并量一下有没有溢出（结果下一次思考时告诉会议大脑）。 */
  private async pushPage(s: Session): Promise<void> {
    if (s.ended || !s.browser || !s.panelId || s.panelVersion === 0) return;
    const html = await this.deps.panels.readPage(s.project.id, s.panelId, s.panelVersion);
    if (!html || s.ended) return;
    try {
      await s.browser.call("setFrame", [{ html }]);
      const size = (await s.browser.call("measure", [html], { awaitPromise: true, timeoutMs: 8_000 })) as { scrollWidth?: unknown; scrollHeight?: unknown } | undefined;
      const overW = typeof size?.scrollWidth === "number" ? size.scrollWidth - MEETBOT_CANVAS.width : 0;
      const overH = typeof size?.scrollHeight === "number" ? size.scrollHeight - MEETBOT_CANVAS.height : 0;
      s.overflow =
        overH > OVERFLOW_SLACK_PX || overW > OVERFLOW_SLACK_PX
          ? `its content overflows the canvas${overH > OVERFLOW_SLACK_PX ? ` by ${Math.round(overH)}px at the bottom` : ""}${overW > OVERFLOW_SLACK_PX ? ` by ${Math.round(overW)}px at the right` : ""}. Ask for a denser layout or less content.`
          : null;
      if (s.overflow) {
        s.catchUp = true; // 没有新句子也要让会议大脑走一次，去把页面改小
        s.brain?.nudge();
      }
    } catch (err) {
      log.debug("meetbot page push failed", { sessionId: s.id, err: err instanceof Error ? err.message : String(err) });
    }
  }

  // ── 说话 ───────────────────────────────────────────────────────────────

  /** 排一段要说的话。`record` = 记进实时记录与发言条（固定的应答不记）。 */
  private speak(s: Session, text: string, lang: string | null, record: boolean): void {
    if (s.ended) return;
    if (record) {
      s.saying = text;
      s.sayingLang = lang;
      s.sayingStarted = false;
      // 「为我发声」：这一句可能还没出声就让给别人，所以记录等第一段声音送进页面时才写（`drainSpeech`）
      if (s.role !== "delegate") {
        s.transcript.add({ atMs: s.audioMs, name: s.info.displayName, text, lang, bot: true });
        if (meetBotRoleShares(s.role)) this.pushCaptions(s);
      }
    }
    for (const piece of splitForSpeech(text)) s.speechQueue.push({ text: piece, lang });
    if (!s.speaking) void this.drainSpeech(s);
  }

  private async drainSpeech(s: Session): Promise<void> {
    if (s.speaking) return;
    s.speaking = true;
    const abort = new AbortController();
    s.speechAbort = abort;
    let sent = false;
    try {
      while (!s.ended && !abort.signal.aborted && s.speechQueue.length > 0) {
        const next = s.speechQueue.shift()!;
        const browser = s.browser;
        if (!browser) break;
        await synthesizeSpeech({
          apiKey: s.key,
          text: next.text,
          lang: next.lang,
          speaker: s.voice,
          signal: abort.signal,
          ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
          onAudio: (pcm) => {
            if (abort.signal.aborted || s.ended) return;
            if (s.role === "delegate" && s.saying && !s.sayingStarted) {
              // 合成的这段时间里有人开了口：一点声音都不出
              if (s.remoteVoice) return this.yieldFloor(s);
              s.sayingStarted = true;
              // 用的是操作者的名字：记录里标明这一句是 AI 说的（纪要要分得清，会议大脑也靠它认出自己说过的话）
              s.transcript.add({ atMs: s.audioMs, name: `${s.info.displayName} (AI)`, text: s.saying, lang: s.sayingLang, bot: true });
            }
            sent = true;
            const at = Date.now();
            // host 又要它出声了：之前那一句「停下来」不再作数，之前问页面的回答也不再作数
            s.stopWanted = false;
            s.playGen++;
            if (!s.playing) {
              // 页面这一轮播放从这一段声音开始
              s.playing = true;
              s.playEndsAt = at;
            }
            // 估计放到什么时候：页面把每一段接在上一段后面放，上一段已经放完了就从到的这一刻起（24 kHz、16 位、单声道：每毫秒 48 字节）
            s.playEndsAt = Math.max(s.playEndsAt, at) + pcm.length / 48;
            void browser.call("speak", [pcm.toString("base64")], { userGesture: true }).catch(() => undefined);
          },
        });
      }
    } catch (err) {
      if (!abort.signal.aborted) log.warn("meetbot speech synthesis failed", { sessionId: s.id, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    } finally {
      s.speaking = false;
      if (s.speechAbort === abort) s.speechAbort = null;
      if (!s.ended) {
        // 被打断 ⇒ 页面里已经排好的声音也停掉；说完了 ⇒ 告诉页面这段话到头了（它放完后报「放完了」，Teams 的麦克风留着不关）
        if (abort.signal.aborted) {
          s.playing = false;
          s.saying = null;
          s.playGen++;
          this.tellStop(s);
        } else {
          if (sent) this.tell(s, "endSpeech", () => s.playing && !s.speaking);
          if (s.playing) {
            // 合成完了，页面还在放（这一次送进去的，或者之前送进去的）：`saying` 和 `playing` 留到页面报放完（`onPagePlayback`）。
            // 页面的消息可能丢：过了估计放完的时刻再加一点余量，去问页面（`checkPlayback`）。结论以页面的回答为准，不以估计为准
            const seq = ++s.playSeq;
            const wait = Math.max(0, Math.ceil(s.playEndsAt) - Date.now()) + (this.deps.timing?.playbackSlackMs ?? PLAYBACK_SLACK_MS);
            this.later(s, wait, () => this.checkPlayback(s, seq, 0));
          } else s.saying = null; // 一点声音都没送出去，页面里也没有在放的
        }
        // 说的时候又排进来的话（会议大脑的回答排在固定应答后面）接着说
        if (!abort.signal.aborted && s.speechQueue.length > 0) void this.drainSpeech(s);
        // 「为我发声」：等着一句 ⇒ 现在看能不能说（页面还在放时它自己会等）
        else this.tryFloor(s);
      }
    }
  }

  /**
   * 给页面的一句必须送到的指令：「这段话到头了」（`endSpeech`）或者「停下来」（`stopSpeaking`）。
   * 送不到 ⇒ 过一会儿再送，最多再送两次。`still` = 再送之前还该不该送（这时已经在说下一句的话，再送会打断它）。
   * `endSpeech` 一直没送到时，页面会空等着算在放：`checkPlayback` 问到这种情况会再补送。
   */
  private tell(s: Session, method: "endSpeech" | "stopSpeaking", still: () => boolean, attempt = 0): void {
    const browser = s.browser;
    if (!browser) return;
    void browser.call(method).then(
      () => {
        // 「停下来」送到了：页面已经停了
        if (method === "stopSpeaking") s.stopWanted = false;
      },
      () => {
        if (s.ended || attempt >= 2) return;
        this.later(s, this.deps.timing?.playbackRecheckMs ?? PLAYBACK_RECHECK_MS, () => {
          if (still()) this.tell(s, method, still, attempt + 1);
        });
      },
    );
  }

  /** 叫页面停下来。到确认送到、或者 host 又要它出声为止，页面报「开始播放」都不算数，重发也不停。 */
  private tellStop(s: Session): void {
    s.stopWanted = true;
    s.stopTellAt = Date.now();
    this.tell(s, "stopSpeaking", () => s.stopWanted);
  }

  /**
   * 页面一直没有报放完：问它是不是还在放。还在放 ⇒ 过一会儿再问。不在放了（那条消息丢了）⇒ 按放完处理。
   * 问不到 ⇒ 过一会儿再问，连着问不到几次才按放完算（页面真的没了时会话会由 `onGone` 结束）。
   */
  private checkPlayback(s: Session, seq: number, fails: number): void {
    if (s.ended || s.playSeq !== seq || !s.playing || s.speaking) return;
    const again = (n: number): void => {
      this.later(s, this.deps.timing?.playbackRecheckMs ?? PLAYBACK_RECHECK_MS, () => this.checkPlayback(s, seq, n));
    };
    const browser = s.browser;
    if (!browser) return;
    const gen = s.playGen;
    void browser.call("describe", [], { timeoutMs: 5_000 }).then(
      (d) => {
        if (s.ended || s.playSeq !== seq || s.playGen !== gen || !s.playing || s.speaking) return;
        const speech = (d as { speech?: { playing?: unknown; ending?: unknown; queue?: unknown; context?: unknown; seq?: unknown } } | null)?.speech;
        if (speech?.playing !== true) return this.onPagePlayback(s, false);
        if (typeof speech.context === "string" && speech.context !== "running") this.noteStalledVoice(s, speech.context, typeof speech.seq === "number" ? speech.seq : null);
        // 页面的队列空了，却没有在收尾：它在等「这段话到头了」那一句，那一句没送到。补送，它收到后自己报放完
        if (speech.queue === 0 && speech.ending !== true) this.tell(s, "endSpeech", () => s.playing && !s.speaking);
        again(0);
      },
      () => {
        if (s.ended || s.playSeq !== seq || s.playGen !== gen || !s.playing || s.speaking) return;
        if (fails + 1 >= PLAYBACK_ASK_FAIL_LIMIT) this.onPagePlayback(s, false);
        else again(fails + 1);
      },
    );
  }

  // ── 结束 ───────────────────────────────────────────────────────────────

  private end(s: Session, state: "ended" | "failed", note: string): void {
    if (s.ended) return;
    s.ended = true;
    for (const t of s.timers) clearTimeout(t);
    s.timers.clear();
    s.brain?.stop();
    s.pending = null;
    s.playing = false;
    s.stopWanted = false;
    s.speechQueue.length = 0;
    s.speechAbort?.abort();
    const durationMs = s.audioMs;
    log.info("meetbot session ended", { projectId: s.project.id, sessionId: s.id, role: s.role, state, note, joined: !!s.joinedAt, lines: s.transcript.count, audioMs: Math.round(durationMs), ...(s.voicePath.rounds > 0 || s.voicePath.stalled > 0 ? { voicePath: voicePathFields(s.voicePath) } : {}) });
    Object.assign(s.info, { state, note, sharing: false, endedAt: this.now() });
    this.publish(s);
    const asr = s.asr;
    const browser = s.browser;
    const lease = s.lease;
    s.asr = null;
    s.browser = null;
    s.lease = null;
    // 收尾不挡状态帧：识别把最后一句交完、浏览器关掉，然后才出纪要
    s.closing = (async () => {
      // 识别把最后一句交完：这段时间里到的句子照常进记录（review#61：从前结束的那一刻就不收了，最后一句会丢，
      // 记录刚好差这一句时整份纪要都不出）
      s.draining = true;
      try {
        await asr?.stop();
      } catch {
        /* 识别连接已经没了 */
      }
      s.draining = false;
      try {
        await browser?.close();
      } catch {
        /* 浏览器已经没了 */
      }
      // 识别和浏览器都停了才交回 key：最后一段音频也算进用量。交不回去 ⇒ 平台的租约到期后自己收回
      try {
        await lease?.release(s.audioMs / 1000);
      } catch (err) {
        log.warn("meetbot key was not handed back", { sessionId: s.id, err: err instanceof Error ? err.message : String(err) });
      }
      // 够不够出纪要，等最后几句都到了再数
      const total = s.transcript.since(0).filter((l) => !l.bot).length;
      if (s.joinedAt && total >= MIN_LINES_FOR_MINUTES) {
        try {
          // 「为我发声」：告诉出纪要的那一步哪些话是 AI 替操作者说的，它说「会后确认」的事要列给操作者
          const preface =
            s.role === "delegate"
              ? `(In this meeting GenkiAI spoke for ${s.operator.name}. Its lines are marked "${s.info.displayName} (AI)". Where it said that it will confirm something after the meeting, list that as an item for ${s.operator.name} to confirm.)`
              : undefined;
          this.deps.finish(s.project, s.operator, s.transcript.text(preface), durationMs);
        } catch (err) {
          log.warn("meetbot could not hand the record to the meeting pipeline", { sessionId: s.id, err: err instanceof Error ? err.message : String(err) });
        }
      }
    })().finally(() => {
      s.closeDone = true;
    });
    // 状态卡留一会儿再撤
    const linger = setTimeout(() => {
      if (this.sessions.get(s.project.id) === s) this.drop(s);
    }, this.deps.timing?.lingerMs ?? MEETBOT_CARD_LINGER_MS);
    linger.unref?.();
  }

  private drop(s: Session): void {
    if (this.sessions.get(s.project.id) !== s) return;
    this.sessions.delete(s.project.id);
    this.deps.broadcast(s.project.id, null);
  }

  /** 项目删了 / Studio 在关：这个项目的参会当场结束，不出纪要。 */
  dispose(projectId: string, why: string): void {
    const s = this.sessions.get(projectId);
    if (!s) return;
    if (!s.ended) {
      s.joinedAt = null; // 不出纪要
      void s.browser?.call("leave").catch(() => undefined);
      this.end(s, "ended", why);
    }
    this.drop(s);
  }

  /** Studio 在关：每一场当场结束，并等专用浏览器关掉（最多等 `waitMs`；等不到的由下一次启动时的清理收掉）。 */
  async disposeAll(why: string, waitMs = 5_000): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [projectId, s] of [...this.sessions]) {
      this.dispose(projectId, why);
      if (s.closing) closing.push(s.closing);
    }
    if (closing.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(closing), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    if (timer) clearTimeout(timer);
  }
}
