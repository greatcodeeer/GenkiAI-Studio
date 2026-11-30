/**
 * EngineChatRouter — 非 MAINTAIN 阶段的团队聊天消息：直通引擎会话。
 *
 * 路由设计（2026-07-07 拍板；2026-08-28 全员直达后每条人类消息都走这套，不再看 @）——
 *   DESIGN            → 引擎（Plan 模型，全编辑权限；对话即设计工作）
 *   DEVELOP/VERIFY/DEPLOY → 引擎（Dev 模型；对话驱动 PLAN.md 推进）
 *   MAINTAIN          → ChatAssistant（Dev 模型，2026-10-13 Chat 并入 Dev；引擎空闲时全工具，非 run 引擎占用时只读降级）
 * 本模块只管前两行；maintain 分支仍走 chat/assistant.ts（ws-hub 分流）。
 *
 * 语义：
 *  - 人类消息触发 runExclusive（与 Auto-Run 互斥串行），收尾回聊天；DEVELOP
 *    中获授权的计划执行可经 PLAN_CONTINUE 由服务端接续下一任务轮。
 *  - 未读打包：kv `chat-seen:{id}` 记录引擎已见的最新聊天时间戳；每轮把
 *    水位之后的全部人类发言递进 prompt，最新一条提供请求者归因，整包都需要回应。
 *  - pending/draining 合并重复调度；恢复或阶段交接时 collect 可收进多条未读请求，
 *    以 seen 水位收口，避免重复消费。
 *  - 静默持有（2026-07-18 用户拍板）：收到消息时引擎腾不出手（busy / 排队中）
 *    → 消息**不进时间线**，进 kv 持有队列——队列角标/弹层是唯一回执，绝不发
 *    "mid-turn queued" 系统通告刷屏。投递点在下一轮拿到引擎锁的那一刻。
 *  - 合并投递（2026-11-15 Ethan 拍板）：持有队列 FIFO **一批一轮**——队首起连续的几条人话一起物化进
 *    对话（persist+广播）、合成一轮、一答覆盖 → drain 下一圈再取下一批。一批的边界在
 *    `heldBatchLength`（held-queue.ts）：定时指令、同域建议各自一轮，换页、换人断开，条数与字数有上限
 *    （一批不超过本文件 `collect` 的 `MAX_BUNDLE` 与字符预算，放出来的每一条都完整进提示词）。
 *    解散移交助手（dissolveToAssistant）是整队 flush。
 *  - 轮内并入（2026-09-16 Ethan 拍板「让 DESIGN 阶段也支持并进这一轮」）：**聊天起的前台引擎轮**
 *    在途时新到的人话不再持有 —— 落时间线后由 hub 经 `absorbIntoTurn` 追加进当前轮，本轮唯一
 *    那条回复覆盖它（对话席 2026-08-28 换轨的同一语义）；并入即入水位、作者进收尾推送受众。
 *    DEVELOP 前台 plan 续航链（drain 起的那条，输出落聊天页）的每一轮同样可并入（2026-10-07 Ethan 拍板：
 *    「完成全部 T1-7」之后续跑的那几轮里补充一句，不该进队列等这一轮跑完），链照常按 PLAN_CONTINUE 续；
 *    链里并入的人在那一轮收尾就推，不等整条链（notifyAbsorbed）。
 *    持有仍是这些场景的答案：Auto-Run 运行态（B22，2026-08-08 拍板不动）、FIFO 前面有持有、
 *    cron 指令、review 按钮 / gate 对账起的轮（不是聊天起的）、轮外续跑链（输出落 task 页，人声恒在主对话）、
 *    切换期准入闸、Codex `turn/steer` 回执在途。判据只在 `canAbsorb` 一处，tryHold 的预判与 absorb 的准入同源。
 */
import { askAttributionOf, type AskAttribution, type AskOrigin } from "@genkiai-studio/shared/ask-origin";
import { claudeFailureAccountFields } from "../cli-usage.js";
import { attributeCliFailure } from "../failure-attribution.js";
import { finishPushSuppressed } from "../push-policy.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { isExpiredCronMessage } from "@genkiai-studio/shared/cron";
import { isTeamVoice, peerSuggestionOf, speakerIdOf } from "@genkiai-studio/shared/types";
import type { ChatMessage, ProjectPhase } from "@genkiai-studio/shared/types";
import type { StudioDb } from "../db.js";
import type { ProjectRecord } from "../projects.js";
import { EngineLockedError, InterruptedError, engineLockedUserText, type ProjectSessionManager } from "../engine/project-session.js";
import type { PushNote } from "../push.js";
import { buildEngineChatPrompt, buildPlanContinuePrompt, PLAN_CONTINUE_RE, stripProtocolMarkers } from "../engine/prompts.js";
import { submitterAttribution, submitterDirective } from "../orchestrator/templates.js";
import { type ClockPerson, requesterClockLine } from "../requester-time.js";
import { newId } from "../ids.js";
import { createLogger } from "../log.js";
import { visibleToChatSeat } from "./transcript.js";
import type { HeldQueue } from "./held-queue.js";
import { DEFAULT_CHAT_ROOM } from "@genkiai-studio/shared/types";
import { formatChatTranscriptLine } from "../attachments.js";
import { cloudBrowserPromptSection } from "../live-view.js";
import { notifyIdLine, notifyIdsSection } from "../notify-sync.js";
import { cloudBrowserWithdrawnLine, humanPrincipal, principalOfMessages, type BrowserBound } from "../browser-access.js";
import { mailWithdrawnLine } from "../staff/mail-prompt.js";

const log = createLogger("engine-chat");

/** 单轮最多带入的未读消息数（超出的更早消息丢弃并在 prompt 里注明条数）。 */
const MAX_BUNDLE = 30;
/** 单条消息进 prompt 的截断（触发那条给足空间，旁观消息紧一些）。
 *  2026-07-13 提高一个量级：整段贴需求清单是常态操作，且贴清单和 @ 往往是两条消息
 *  ——清单那条按"旁观"计，旧 800 上限把 PhotoBazinga 的 6.9k 清单剪到只剩开头，
 *  模型只能追问"后面的内容呢"。总量失控由 BUNDLE_CHAR_BUDGET 兜住。 */
const TRIGGER_TEXT_CAP = 24_000;
const AMBIENT_TEXT_CAP = 12_000;
/** 未读包总字符预算：新→旧回填，装不下的更早消息并入 omitted 计数（prompt 可见）。 */
const BUNDLE_CHAR_BUDGET = 60_000;
/** run/ask 旁观打包的总预算（run prompt 本身已重，聊天上下文份额小一些）。 */
const AMBIENT_BLOCK_BUDGET = 24_000;
interface Bundle {
  transcript: string;
  omitted: number;
  upTo: number;
  latestAuthor: string;
  submitter: { name: string; lang?: "zh-CN" | "en"; tz?: string } | null;
  /** 触发本轮的那条消息 = 包里最新一条人话（ask 卡的来源身份据它判定，见 ask-origin.ts）。 */
  trigger: ChatMessage;
  /** T156 · 这一包里发过言的**所有人**（去重；全员直达后每条人话都是提问）。
   *  回答完毕的推送只投给他们。 */
  askerIds: string[];
  /** audit @ bee29386 F3 carry-over · 这一包的人类作者（id + 显示名，去重）：起轮 prompt 前置他们的浏览器指纹映射
   *  （`cloudBrowserPromptSection`）—— 引擎席的名册只在建流时注入系统提示、成员变化不重建活流，建流后加入的成员
   *  起轮 / 并入时模型拿不到其 userId → 指纹；对话席 / staff 席早就按消息作者逐条注入，这里补齐。 */
  authors: Array<{ id: string; name: string }>;
  /** 这一轮替谁跑（云浏览器只开他的，browser-access.ts）：整包未读出自同一位真人才有；几个人拼成的一包、定时带起的没有。 */
  browserFor?: string;
}

export interface EngineChatDeps {
  db: StudioDb;
  sessions: ProjectSessionManager;
  persistMessage: (m: ChatMessage) => void;
  /** 静默持有队列（两条聊天路由共用的同一个实例；见 held-queue.ts 的"为什么是一个共用类"）。 */
  held: HeldQueue;
  /** 当前阶段（DEVELOP 时启用 plan drive 续航链） */
  phaseOf: (record: ProjectRecord) => ProjectPhase;
  /** 待处理态变化（@ 入队 / chat-seen 水位推进 / 队列消化完）→ hub 广播 chatPending */
  onPendingChanged?: (projectId: string) => void;
  /** 项目切进 maintain 时把引擎队列里未投递的 @ 移交对话助手（assistant.onChatMessage）——
   *  UI 承诺过"排队的会运行"，解散队列绝不能让指令静默蒸发 */
  handToAssistant?: (projectId: string) => void;
  /** 对话助手是否仍在处理本轮；运行中的 assistant-read 是可回滚的临时水位。 */
  assistantBusy?: (projectId: string) => boolean;
  /** Auto-Run 运行态（running/stopping，orchestrator.isActive 同一事实源——ChatAssistant 的
   *  engineFree/runActive 用的就是它）。B22 根因：持有释放判据缺了这一项，Auto-Run 相邻
   *  阶段间锁必然释放、已等锁的 drain 结构性先行，held 的 @ 会在阶段间隙被物化插队。 */
  runActive?: (projectId: string) => boolean;
  /** B32：active run 当前是否主动让路；只在此窗口豁免 B22 的 active-run 守卫。 */
  runYielding?: (projectId: string) => boolean;
  /** 直改㉞ · 切换期准入闸（`HostDrainGate.closed`）：自更新已进快照 / 切换 / 重启 ⇒ @ 持有、不挂引擎锁 waiter、
   *  不起轮；开闸由 onHostDrainReopened 再 kick，重启后 rehydrate 接续。缺席（冒烟旧局）= 闸恒开。 */
  hostDraining?: () => boolean;
  /** bugfind #1（audit @ a031ee06）· 进程关停中（studio.ts 收到 SIGTERM / SIGINT 之后）：drain 不再起轮也不再转圈 ——
   *  held / pending 原样保留给下一个进程的 rehydrate。缺省（夹具）= 永不关停。 */
  shuttingDown?: () => boolean;
  /** 离开 MAINTAIN 时撤回尚未开读的助手 debounce 轮，未读消息改由引擎接管。 */
  cancelAssistantPending?: (projectId: string) => boolean;
  cancelUnreadRestarts?: (projectId: string, assistantRead: number) => void;
  /** engine-chat 回合收尾推送（tab:"chat"，APNs+web push 双通道）。服务端无条件 fire；
   *  前台静音是 **iOS** 端行为（GenkiCore `Device/Push/SystemPush.swift` 的 willPresent 经 `PushRules` 按所看项目静默），
   *  web 没有前台静音：`client/web/public/sw.js` 的 push 处理器无条件 showNotification。缺省不推（测试注入 stub）。 */
  /** T156 · `askerIds` = 这一轮被回答到的提问者（合并 drain 里可能是好几个人）。
   *  空数组 = 认不出，由扇出口 fail-open 回全员。 */
  notify?: (projectId: string, note: PushNote, askerIds?: readonly string[]) => void;
  /** engine-chat 回合收尾后刷新项目列表广播（T6 未读标记：让未在看该项目的用户 rail
   *  行随 lastChatReplyAt 更新为未读）。缺省 no-op。 */
  refreshProjects?: () => void;
  /** T92 · 该项目至今叫人来做过几次决定（ws-hub 的单调计数）。**比大小，不看真假**：
   *  这一轮起点取一次、收尾再取一次，涨了就说明期间弹过卡片（作答不会让它缩回去）。 */
  asksRaisedCount?: (projectId: string, seat: "engine" | "chat") => number;
  /** 2026-09-16 · 给一条已在时间线里的人类消息打 engineSkip 标并重播帧（hub.markEngineSkip，与撤单同一实现）：
   *  Codex 并入回执无法确认时用它隔离该消息 —— 留在聊天里、不再进任何一包（防双投）。缺省（夹具）= 只靠 kv 标记过滤。 */
  skipMessage?: (projectId: string, messageId: string) => boolean;
  /** 2026-10-10 · 成员邮箱的本轮段（studio.ts 接线：发起人能用上邮箱 ⇒ `mailTurnSection({ project: true })`，否则 ""）。
   *  只在人起的 聊天引擎轮（非定时）、有单一发起人时问；准入在 http.ts handleInternalMail 现算。缺省（夹具）= 不注入。 */
  mailSectionFor?: (projectId: string, principalId: string) => string;
  /** 2026-10-12 · 远程主机的本轮段（remote-assist/prompt.ts；studio.ts 接 `remoteAssist.promptSection`）：项目配了主机 ⇒ 每轮带现状，没有 ⇒ ""。缺省（夹具）= 不注入。 */
  remoteSectionFor?: (projectId: string) => string;
  /** 2026-10-23 · 并入帧里这位发言人的 notify id（notify-sync.ts）。缺席 / 没回 ⇒ 不写。 */
  notifyIdOf?: (userId: string, projectId: string | null) => string | null;
}

/** engine-chat 回答完毕推送的通知体（纯函数，便于单测）：标题=项目名（通知按
 *  thread-id=projectId 分组，iOS 点击经 GenkiCore `PushTapFlow` 跳该项目 chat tab），正文=回复
 *  摘要（去尾部协议标记与模型补的 [Time] 报时行、折叠空白、截 160 字）。 */
export function buildEngineChatAnsweredNote(record: ProjectRecord, replyText: string): PushNote {
  const body = stripProtocolMarkers(replyText).replace(PLAN_CONTINUE_RE, "").replace(/\s+/g, " ").trim().slice(0, 160) || "Replied in chat";
  return { title: record.name || "GenkiAI", body, tab: "chat" };
}

/** 一次 @ 允许的最大续航轮数（防 PLAN_CONTINUE 死循环；一份计划通常 ≤ 20 任务）。 */
const MAX_DRIVE_ROUNDS = 20;

/** 引擎全局锁哨兵：drain 必须整体退出（不是跳过本条）——逐条投递下若只 continue，
 *  held 非空会无限循环、每圈刷一条锁通告。 */
const ENGINE_LOCKED = Symbol("engine-locked");

/** 2026-09-16 · 正在跑的**聊天起的前台引擎轮**（drain 主线那一轮 + 它的 idle 复活轮；2026-10-07 起前台 plan 续航链的
 *  每一轮也登记；轮外续跑链不登记，它落 task 页）：轮内并入只认它。`turnId` 在 runExclusive 真起轮（onTurnStarted）后才有，
 *  之前的窄窗（含两轮续航之间）一律持有。 */
interface LiveEngineChatTurn {
  turnId: string | null;
  /** 本轮输出页 / 来源身份 —— prompt thunk 收口队列后才知道，所以是读取器不是值。 */
  room: () => string;
  origin: () => AskOrigin;
  /** 这一轮替谁跑（云浏览器只开他的，browser-access.ts）；同 origin，thunk 收口队列后才知道。 */
  principal: () => string | undefined;
  /** 别人的话并进了这一轮：把发起人撤掉（本层的归属 + 引擎席注册的那一份一起）。 */
  dropPrincipal: () => void;
  /** 并入被明确拒绝（没写进子进程、消息排下一轮）⇒ 把刚撤掉的发起人放回去（两份一起）。 */
  restorePrincipal: (who: string) => void;
  /** 轮中并入的消息作者（去重）：收尾推送受众补上他们（对话席 appended.askers 同款）。 */
  absorbedAskers: string[];
  /** Codex `turn/steer` 回执在途：期间后续来话 FIFO 持有（对话席 pendingAppends 同语义），收尾等它结算。 */
  pendingAppend: Promise<void> | null;
}

/** Codex 并入回执的耐久标记（对话席 `assistant-steer:` 的引擎侧同款）：派发前写 pending、确认 / 拒绝后删、
 *  无法确认写 notified。宿主在回执前被杀 ⇒ 重启后 collect 见到 pending 当场隔离，绝不重投。 */
function steerKey(projectId: string, messageId: string): string {
  return `engine-steer:${projectId}:${messageId}`;
}

export class EngineChatRouter {
  private pending = new Set<string>();
  private draining = new Set<string>();
  /** Auto-Run 运行期间落定的 plan-drive 轮外续航尾巴（review#1(B22) major）：生产者在调
   *  onOutOfTurnSettled 前已把 pushTail 清空，直接 return 就是把链静默丢掉——存这儿，
   *  run 收尾由 onRunSettled 重走全套守卫续跑。同一 run 内多次落定取最后一条（链是线性的）。
   *  与 pending/draining 同为内存态：重启即弃，与 pushTail 本身的生命周期一致。
   *  turnId = 起这条轮外序列的那一轮（project-session 的 lastTurnId），dueAt = 轮外序列落定的时刻：续航链撞上限那一行
   *  要报起链轮，chainMs 也从这一刻算起（推迟的等待算在里面）。 */
  private deferredPush = new Map<string, { tail: string; turnId: string | null; dueAt: number }>();
  /** 2026-09-16 · 在途的可并入轮（runLiveTurn 登记 / 收尾注销；聊天起的前台轮 + 前台 plan 续航轮）：`canAbsorb` 与 `absorbIntoTurn` 只认这张表。 */
  private live = new Map<string, LiveEngineChatTurn>();
  /** 2026-10-10 · 本轮起轮帧给过邮箱段的项目（makePrompt 记、runLiveTurn 收尾清）：并入别人的话撤发起人时据此补一句「邮箱收回」。 */
  private mailOffered = new Set<string>();

  constructor(private deps: EngineChatDeps) {}

  /** T210 · 供 hub 的持有回执判断"这次持有是不是 Auto-Run 态"。 */
  runHolding(projectId: string): boolean {
    return this.runBlocksHeld(projectId);
  }

  /** active run 在非让路窗口仍必须挡住 held；这个判据供三个拿轮入口共用，避免只改一层。 */
  private runBlocksHeld(projectId: string): boolean {
    return (this.deps.runActive?.(projectId) ?? false) && !(this.deps.runYielding?.(projectId) ?? false);
  }

  /** 是否有 @ 已排队等下一轮（chatPending 帧的 queued 位）。持有清单非空也算——
   *  极端失败路径（如 boot 引擎锁）下 pending 旗可能被收走，但持有的消息还在，
   *  队列 UI 必须继续点亮，否则清单里的东西"隐身"。 */
  hasQueued(projectId: string): boolean {
    return this.pending.has(projectId) || this.heldOf(projectId).length > 0;
  }

  /** 持有中的消息（chatPending 帧下发；队列弹层的清单数据源）。 */
  heldItems(projectId: string): ChatMessage[] {
    return this.heldOf(projectId);
  }

  /** 静默持有：@ 提交时引擎腾不出手（busy / drain 等锁中 / 已有排队）→
   *  消息不落时间线，进 kv 持有队列；队列 UI 是唯一回执。返回 false = 此刻可以
   *  直接起轮，调用方走常规 persist+onChatMessage。空闲判定与 kick 之间无 await，
   *  不存在"判空闲后引擎又忙起来"的穿插窗口（单线程同步段）。 */
  tryHold(record: ProjectRecord, message: ChatMessage, onStored?: () => void): boolean {
    if (!this.routesToEngine(record)) return false;
    const canStartNow =
      !this.deps.sessions.isBusy(record.id) &&
      // Auto-Run 运行态 = 腾不出手（B22）：阶段间隙引擎瞬时 idle，但作业没完，@ 必须持有
      !this.runBlocksHeld(record.id) &&
      !this.draining.has(record.id) &&
      !this.pending.has(record.id) &&
      this.heldOf(record.id).length === 0 &&
      !(this.deps.hostDraining?.() ?? false); // 直改㉞ · 切换期准入闸：闸关 ⇒ 持有，不起轮
    if (canStartNow) return false;
    // 2026-09-16（Ethan 拍板）：聊天起的前台引擎轮在途 → 不持有，落时间线后由 hub 经 `absorbIntoTurn` 并入当前轮
    // （对话席 2026-08-28 换轨的同一语义搬到引擎席）。这里只做预判、不写帧；预判失误（轮恰好收尾等竞态）时
    // absorb 会失败，hub 回落 onChatMessage 照旧排下一轮，消息零丢失。持有仍是这些场景的答案（判据见 canAbsorb）。
    if (this.canAbsorb(record, message)) return false;
    this.deps.held.push(record.id, message, "engine", onStored);
    this.pending.add(record.id);
    this.deps.onPendingChanged?.(record.id);
    this.kick(record);
    return true;
  }

  /**
   * 轮内并入的预判（tryHold 用）与准入（absorbIntoTurn 用）—— 同一条判据，绝不写两份（对话席 canAbsorb 同款纪律）。
   * 只并**聊天起的前台引擎轮**与它带起的 plan 续航轮（2026-10-07）：Auto-Run 条目、review 按钮、gate 对账起的轮从不登记 `live`，
   * 在这些轮里发的消息照旧持有（Auto-Run 运行态 = 2026-08-08 拍板「run 期间聊天一律排队等」不动）。
   */
  private canAbsorb(record: ProjectRecord, message: ChatMessage): boolean {
    if (!this.routesToEngine(record)) return false;
    if (message.meta?.["cron"]) return false; // 定时指令保持一条一轮 + 过期作废语义
    if (this.runBlocksHeld(record.id)) return false; // Auto-Run 运行态：一律持有（B22）
    if (this.deps.hostDraining?.() ?? false) return false; // 切换期准入闸：持有，重启后接续
    if (this.heldOf(record.id).length > 0 || this.pending.has(record.id)) return false; // FIFO：前面还有排着的，不许插队
    const live = this.live.get(record.id);
    if (!live || !live.turnId || live.pendingAppend) return false; // 无聊天起的前台轮在途 / 起轮前窄窗 / 回执在途
    if (live.origin() === "cron") return false; // 定时消息带起来的轮是任务轮：人话不并进去
    if ((message.room ?? DEFAULT_CHAT_ROOM) !== live.room()) return false; // 一轮之内绝不换页：别页消息排下一轮
    return this.deps.sessions.canAppendToTurn?.(record.id, live.turnId) ?? false;
  }

  /**
   * **轮内追加投递**：hub 在消息**已落时间线**（人类 @ 推送已跑）后调用；true = 已并入当前轮（本轮唯一那条
   * 回复会覆盖它，hub 不再另起一轮、随即叫引擎席切段让后续输出排到这条消息下方），false = 并入失败（竞态），
   * hub 回落 onChatMessage 排下一轮。Codex 返回 true 表示本层接管异步回执：确认送达才推水位；明确拒绝补 pending
   * 排下一轮；无法确认则隔离（quarantineUnconfirmed）—— 与对话席同一套三态纪律。
   */
  /**
   * 并入帧的浏览器段：并入的就是这一轮的发起人 ⇒ 他那一行；别人 ⇒ 列为「未开放」（并入不换发起人，否则挂着一轮等主人开口就拿到他的浏览器）。
   * 别人并进来时这一轮若有发起人，**先撤掉**再出帧（browser-access.ts）：他的指示不能借着已经开着的那只浏览器跑。
   * 撤在派发之前是有意的（派发到回执之间模型可能已经动手）；派发被**明确拒绝**时由调用方按 `withdrawn` 放回去 —— 话没进去，这一轮还是发起人一个人的。
   */
  private absorbedBrowserNote(projectId: string, live: LiveEngineChatTurn, message: ChatMessage): { note: string; withdrawn: string | null } {
    const principal = live.principal();
    let withdrawn = "";
    let dropped: string | null = null;
    if (principal && message.authorId !== principal) {
      live.dropPrincipal();
      dropped = principal;
      log.info("cloud browser principal dropped", { project: projectId, turnId: live.turnId, principal, by: message.authorId, messageId: message.id });
      const user = this.deps.db.getUserById(principal);
      if (user) withdrawn = `${cloudBrowserWithdrawnLine(user)}${this.mailOffered.has(projectId) ? mailWithdrawnLine(user.name) : ""}`;
    }
    if (!humanPrincipal(this.deps.db, message.authorId)) return { note: withdrawn, withdrawn: dropped };
    const author = { id: message.authorId, name: message.authorName };
    return { note: `${withdrawn}${live.principal() === author.id ? cloudBrowserPromptSection(author) : cloudBrowserPromptSection(null, { others: [author] })}${this.deps.notifyIdOf ? notifyIdLine(author, this.deps.notifyIdOf, projectId) : ""}`, withdrawn: dropped };
  }

  absorbIntoTurn(record: ProjectRecord, message: ChatMessage): boolean {
    if (!this.canAbsorb(record, message)) return false;
    const live = this.live.get(record.id)!;
    const turnId = live.turnId!;
    // audit @ bee29386 F3 · 并入帧同样带上这位发言人的浏览器指纹映射（对话席 cloudBrowserSection([m]) / staff 席
    // browserContextFor 同款）：建流后加入的成员或同名成员并入时，模型才拿得到 userId → 指纹，接管不会绑回起轮者。
    const browser = this.absorbedBrowserNote(record.id, live, message);
    const text = `[A new chat message arrived mid-turn — it is part of the conversation you are answering. Fold it into your ONE final reply; do not answer it separately.]\n${browser.note}${engineTranscriptLine(message, TRIGGER_TEXT_CAP)}`;
    // 撤掉的发起人只在派发被**明确拒绝**时放回（话没进去）；无法确认的那条路（quarantine）不放 —— 话可能已经在模型手里
    const restoreOnReject = (): void => {
      if (browser.withdrawn) live.restorePrincipal(browser.withdrawn);
    };
    // Codex：回执异步。耐久标记必须落在 `turn/steer` 写进子进程**之前**（audit @ bee29386 F1：appendToCurrentTurnAsync
    // 到第一个 await 前就同步 stdin.write 了）—— 经 appendToTurn 的 beforeAsyncDispatch 钩子只在异步形态派发前写一次；
    // 宿主在回执前被杀时，重启后 collect 见到 pending 就隔离该消息（不重投、不静默丢），与对话席 `assistant-steer:`
    // 同一套纪律。同步形态（claude / mock）不落标记。标记在场期间它不进任何一包。
    const key = steerKey(record.id, message.id);
    const out = this.deps.sessions.appendToTurn(record.id, turnId, text, () => this.deps.db.kvSet(key, "pending"));
    if (out === false) {
      restoreOnReject();
      return false;
    }
    if (out === true) {
      this.onAbsorbed(record.id, message, live, turnId);
      return true;
    }
    const p: Promise<void> = out
      .catch(() => "unknown" as const)
      .then((ok) => {
        if (ok === true) {
          this.deps.db.kvDel(key);
          this.onAbsorbed(record.id, message, live, turnId);
          return;
        }
        if (ok === false) {
          // 明确拒绝 / 未写出：水位没动、消息仍是"未读" —— 补 pending 旗，本轮收尾后 drain 下一圈把它带出来排下一轮
          this.deps.db.kvDel(key);
          restoreOnReject();
          this.pending.add(record.id);
          this.deps.onPendingChanged?.(record.id);
          this.kick(record); // drain 若已退出（轮恰好收尾）由此重起；在跑则 no-op（kick 自查 draining）
          log.info("engine mid-turn append deferred to next turn", { project: record.id, turnId, messageId: message.id });
          return;
        }
        this.quarantineUnconfirmed(record.id, message, turnId);
      })
      .finally(() => {
        if (live.pendingAppend === p) live.pendingAppend = null;
      });
    live.pendingAppend = p;
    return true;
  }

  /** 并入成功的记账：并入即入水位（对话席 2026-08-29 口径 —— 消息已归本轮回答，队列角标 / 等待标当场熄灭，
   *  不等收尾）；作者进收尾推送受众。引擎路由的水位从不因轮失败回滚（触发包在 prompt thunk 里就推到了
   *  bundle.upTo），并入的消息同等待遇。 */
  private onAbsorbed(projectId: string, message: ChatMessage, live: LiveEngineChatTurn, turnId: string): void {
    if (this.advanceChatSeen(projectId, message.createdAt)) this.deps.onPendingChanged?.(projectId);
    const asker = askerIdOf(message);
    if (!live.absorbedAskers.includes(asker)) live.absorbedAskers.push(asker);
    log.info("chat message absorbed into in-flight engine turn", { project: projectId, turnId, messageId: message.id });
  }

  /** Codex 回执无法确认（超时 / 错回执 / 流关闭 / 宿主重启前派发过）：消息留在聊天里、打 engineSkip 标不再
   *  自动重投（防双投），并明说**一次**让人核对结果 —— 与对话席 noteUnknownSteer 同一口径。幂等（notified 标记）。 */
  private quarantineUnconfirmed(projectId: string, message: ChatMessage, turnId: string | null): void {
    const key = steerKey(projectId, message.id);
    if (this.deps.db.kvGet(key) === "notified") return;
    this.deps.db.kvSet(key, "notified");
    this.deps.skipMessage?.(projectId, message.id);
    this.deps.persistMessage({
      id: newId("m"),
      projectId,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: "Delivery of your mid-turn message could not be confirmed. It remains in this chat and will not be resent automatically. Check the result above; if it was not handled, send that request again.",
      meta: { ui: { tone: "warn", icon: "alert" } },
      createdAt: Date.now(),
    });
    log.info("engine mid-turn delivery unconfirmed; automatic replay held", { project: projectId, turnId, messageId: message.id });
  }

  /** collect 用：kv 里带 `engine-steer:` 标记的消息不进任何一包。`pending` 且本项目此刻没有回执在途 = 宿主在
   *  回执前被杀留下的（重启后走到这里）⇒ 当场按无法确认处理；回执在途中的 pending 只排除、不裁定。 */
  private steerQuarantined(projectId: string, m: ChatMessage): boolean {
    const mark = this.deps.db.kvGet(steerKey(projectId, m.id));
    if (!mark) return false;
    if (mark === "pending" && !this.live.get(projectId)?.pendingAppend) this.quarantineUnconfirmed(projectId, m, null);
    return true;
  }

  /** 持有清单（存储与 FIFO 纪律都在共用的 HeldQueue 里，本类只留策略）。 */
  private heldOf(projectId: string): ChatMessage[] {
    return this.deps.held.list(projectId);
  }

  /**
   * 定时任务的**防堆积**（T35）：丢掉持有队列里已过期、或属于指定 job 的条目。
   *
   * 两个用途，缺一不可：
   *  ① 同一个 job 到点前先清掉上一发（它的过期时刻正是"现在"）—— 队列跑得慢时不会
   *     攒出一串同样的指令，这是用户拍板要的语义；
   *  ② 出队时按 `expiresAt` 兜底 —— job 被删掉/改期之后，队列里那条残留不该诈尸执行。
   *
   * 返回丢了几条。非 cron 消息（无 `meta.cron`）**永不受影响**：人手打的指令没有过期一说。
   */
  private dropStaleCronHeld(record: ProjectRecord, opts: { jobId?: string; nowMs: number }): number {
    return this.deps.held.dropStaleCron(record.id, opts);
  }

  /** 投递点（常规路径）：持有队列 FIFO 出队**一批**物化进时间线（persistMessage
   *  落库+广播+单调化时间戳）——这一批合成一轮（随后的 `collect` 把它们收进同一包），回完 drain 下一圈再取下一批。
   *  出队与落库放同一 DB 事务：先删后写的裸序在两步之间崩溃/写库异常会永久丢消息。 */
  private materializeHeldBatch(record: ProjectRecord): void {
    this.deps.held.materializeBatch(record.id);
  }

  /** 整队 flush（解散移交 / New Chat 清算）：全部物化——消费者换成助手或随截点归档。
   *  与常规投递同理走事务原子。归档路（New Chat）抑制@ 成员推送副作用回放：那批消息对用户
   *  宣告「未执行」，不该发推送/起 staff 轮（review#1 major @ 9ae7f1fd）；移交路照常回放。 */
  private materializeHeld(record: ProjectRecord, opts?: { suppressSideEffects?: boolean }): void {
    this.deps.held.materializeAll(record.id, opts);
  }

  /** New Chat 前清算：持有的旧指令物化进**旧对话**（随截点归档，绝不滞留到之后
   *  进入并执行于全新对话——2026-07-18 review）；pending 旗一并收回（新对话
   *  水位=cut，collect 必空，留着旗子只会让 queued 灯空亮）。返回条数供系统通告。 */
  flushHeldForNewChat(record: ProjectRecord): number {
    // 计数在**清理之后**算：过期的定时指令不会被物化，通告里报的条数得与真正落进旧对话的一致。
    // 副作用抑制：这批随截点归档、宣告未执行 —— 推送/@staff 起轮一律不跑（staff 回帖会
    // 落在截点之后、污染全新对话）。
    this.dropStaleCronHeld(record, { nowMs: Date.now() });
    const n = this.heldOf(record.id).length;
    if (n > 0) this.materializeHeld(record, { suppressSideEffects: true });
    if (this.pending.delete(record.id)) this.deps.onPendingChanged?.(record.id);
    return n;
  }

  /** 项目删除：内存旗清干净（kv 由 deleteProjectData 的后缀整类清除负责）——
   *  不清的话重建同名项目会继承 pending/draining，把旧项目的指令跑进新项目。 */
  forget(projectId: string): void {
    this.pending.delete(projectId);
    this.draining.delete(projectId);
    // review#2(B22)：被推迟的续航尾巴同为 per-project 内存态——不清的话，同名重建的项目
    // 会在它第一次 run 收尾时继承前世的幽灵 PLAN_CONTINUE 链。
    this.deferredPush.delete(projectId);
    this.live.delete(projectId);
  }

  /** 撤掉一条仍被持有的消息（还没进过时间线——从持有清单直接移除，无痕）。 */
  dequeueHeld(record: ProjectRecord, itemId: string): boolean {
    if (!this.deps.held.remove(record.id, itemId)) return false;
    this.reconcileAfterDequeue(record);
    return true;
  }

  // 播放/暂停阀门（modeOf/setMode + kv `chat-queue-mode:`）2026-08-27 随功能整体下线
  // （Meng 拍板）：队列只剩「忙时静默持有、一条一轮」，存量 kv 由 db.ts 启动迁移幂等清理。

  /** 启动对账：上一进程没消化完的 @（水位之后仍有未读消息）重新入列并直接开消化。
   *  pending 集合是内存态，不补这一手重启就把排队中的 @ 弄丢了
   *  （旧 chatQueue 时代靠 kv hydrate，同一保障）。 */
  rehydrate(records: ProjectRecord[]): void {
    for (const record of records) {
      // main / maintain 的 @ 归对话助手（assistant-read 水位），不归本路由——
      // 这些项目的 chat-seen 天然滞后，按它对账会把助手早已答复的旧消息
      // 重新塞给引擎跑（重启后凭空起引擎轮、甚至改仓库）。与 ws-hub 分流同判。
      // 例外：持有中的消息从未送达过任何人——项目停机期间切进 maintain 也不能
      // 让它们隐身蒸发，物化并移交对话助手（dissolve 内部先 materialize）。
      if (!this.routesToEngine(record)) {
        // **只解散引擎自己那批**（review #1(B8) major）：B8 之后这个队列两条路由共用，
        // 助手在 MAINTAIN 里攒下的持有归它自己 —— 一并整队物化就等于重启后把
        // "还没轮到"的消息全倒进聊天，且发一条"项目切进 MAINTAIN"的假通告。
        // 助手那批由 `ChatAssistant.rehydrateHeld` 续投（仍是一条一轮）。
        if (this.heldOf(record.id).length > 0 && this.deps.held.routeOf(record.id) !== "assistant") this.dissolveToAssistant(record);
        continue;
      }
      // 项目可能在停机期间由 MAINTAIN 回拨到引擎阶段。助手已答过的 @ 由
      // assistant-read 记账；先接过它的水位，不能把旧指令当作引擎未读重放。
      this.adoptAssistantRead(record.id);
      if (this.heldOf(record.id).length === 0 && !this.collect(record.id)) continue;
      this.pending.add(record.id);
      this.deps.onPendingChanged?.(record.id);
      this.kick(record);
    }
  }

  /** 非 maintain 阶段的聊天消息（ws-hub 已按阶段分流；消息已落库）。
   *  忙碌场景走 tryHold（静默持有），到这里的都是"此刻可直接起轮"——不再有
   *  "mid-turn queued" 系统通告（队列 UI 是唯一回执，用户拍板）。 */
  onChatMessage(record: ProjectRecord): void {
    this.pending.add(record.id);
    this.deps.onPendingChanged?.(record.id);
    this.kick(record);
  }

  /** 引擎锁解开那一刻（studio.ts）：锁着时整体退出 drain 的那些项目（pending 旗还在）重新 kick —— 不补这手，被锁住的 @ 要等下一条人话才被带出来。 */
  kickPending(records: ProjectRecord[]): void {
    for (const record of records) if (this.pending.has(record.id)) this.kick(record);
  }

  private kick(record: ProjectRecord): void {
    if (this.draining.has(record.id)) return;
    this.draining.add(record.id);
    void this.drain(record);
  }

  /** Auto-Run 打开让路窗口后主动唤醒消费链。 */
  drainForRunYield(record: ProjectRecord): void {
    if (!this.routesToEngine(record)) return;
    if (this.pending.has(record.id) || this.heldOf(record.id).length > 0) this.kick(record);
  }

  /** 协调器据此等待到整条引擎路由 FIFO（含窗口中新到消息）真正收口。 */
  isRunYieldIdle(record: ProjectRecord): boolean {
    if (!this.routesToEngine(record)) return true;
    return !this.draining.has(record.id) && !this.pending.has(record.id) && this.heldOf(record.id).length === 0;
  }

  /** Auto-Run 收尾（idle/paused 落定）→ 补投运行期间攒下的 @ 与被推迟的续航链
   *  （B22：不插队也不失约）。接线在 main.ts 的 broadcastRun 钩子：run 状态每次广播后
   *  复查非活跃即调本方法；无积压/暂停中是 no-op，run 启动的广播（active）根本走不到这里。 */
  onRunSettled(record: ProjectRecord): void {
    const deferred = this.deferredPush.get(record.id);
    this.deferredPush.delete(record.id);
    // 2026-09-26（chat-queue 冒烟用例 15 改用 Auto-Run 造持有窗口后现形）：main / maintain 项目的 held 批次归对话
    // 助手（`ChatAssistant.onRunSettled` 同一钩子紧随其后、一条一轮投递）。本方法从前不看路由就 kick ⇒ `drain` 第一
    // 圈见 `!routesToEngine` 走 dissolveToAssistant：把助手攒下的那批**整队物化** + 发一条「项目切进 MAINTAIN、排队
    // 指令已移交」的假通告 —— 主项目 run 期间发的每批消息收尾时都这样被倒出来。与 drainForRunYield /
    // onHostDrainReopened / rehydrate 同一把关：不归引擎路由的项目只处理引擎自己遗留的批次（route 非 assistant，
    // 例如 run 期间被回拨进 maintain 而钩子没赶上的那批），助手的批次一律不碰。
    if (!this.routesToEngine(record)) {
      if (this.heldOf(record.id).length > 0 && this.deps.held.routeOf(record.id) !== "assistant") this.dissolveToAssistant(record);
      return;
    }
    if (this.pending.has(record.id) || this.heldOf(record.id).length > 0) {
      // 人话优先：链让位（与 onOutOfTurnSettled 的既有语义一致——那轮自己会再续）
      this.kick(record);
      return;
    }
    if (deferred) {
      // 被推迟的续航链：重走 onOutOfTurnSettled 全套守卫（runActive 此刻已假；phase 切出
      // develop / 助手占道等其余条件照旧把关，不因为推迟过就享受特权）
      this.onOutOfTurnSettled(record, deferred.tail, deferred.turnId, deferred.dueAt);
    }
  }

  /** 直改㉞ · 切换期准入闸开闸（切换失败退回）：闸关期间持有的 @ / 保留的 pending 当场再 kick
   *  （与 onRunSettled 的人话分支同形；成功重启的进程走不到这里，那时靠 rehydrate）。 */
  onHostDrainReopened(record: ProjectRecord): void {
    if (!this.routesToEngine(record)) return;
    if (this.pending.has(record.id) || this.heldOf(record.id).length > 0) this.kick(record);
  }

  /** 撤单后对账：水位之后已无可投递消息 → 收回 pending。没有这手，把最后一条
   *  持有 @ 撤掉后 queued 可能永久挂真（清单空着灯还亮着，只能重启解套）。
   *  **不看 draining 旗**：collect 为 null 时清 pending 对任何 drain 状态都正确，
   *  活跃 drain 下一圈本就会 collect null 退出（本函数无 await，与 drain 的
   *  同步段互不穿插）。 */
  reconcileAfterDequeue(record: ProjectRecord): void {
    if (!this.pending.has(record.id)) return;
    if (this.heldOf(record.id).length > 0 || this.collect(record.id)) return; // 还有可投递的
    this.pending.delete(record.id);
    this.deps.onPendingChanged?.(record.id);
  }

  /** 阶段切换对账：进入 maintain（或 main 项目的恒定路由）后 @ 归对话助手——
   *  引擎侧队列解散并把未投递的消息**移交助手**（见 dissolveToAssistant）。
   *  "等锁中的轮"由 drain 的 maintain 守卫（loop 顶 + thunk）负责拦。 */
  onPhaseChanged(record: ProjectRecord): void {
    if (this.routesToEngine(record)) {
      // MAINTAIN → DESIGN/DEVELOP/...：消费者从对话助手换回引擎，继承助手已读
      // 水位后只等待下一条新聊天消息。debounce 中的助手轮尚未开读，直接撤回后由引擎接管；
      // 已运行的助手水位仍可回滚，引擎先排队等锁，成功回调推进水位、失败则照常消费。
      this.deps.cancelAssistantPending?.(record.id);
      const assistantBusy = this.deps.assistantBusy?.(record.id) ?? false;
      const seenChanged = !assistantBusy && this.adoptAssistantRead(record.id);
      const hasUnread = this.heldOf(record.id).length > 0 || this.collect(record.id) !== null;
      if (hasUnread) {
        this.pending.add(record.id);
        this.deps.onPendingChanged?.(record.id);
        this.kick(record);
      } else if (seenChanged) {
        this.deps.onPendingChanged?.(record.id);
      }
      return;
    }
    this.dissolveToAssistant(record);
  }

  private adoptAssistantRead(projectId: string): boolean {
    const assistantRead = Number(this.deps.db.kvGet(`assistant-read:${projectId}`) ?? 0) || 0;
    this.deps.cancelUnreadRestarts?.(projectId, assistantRead);
    return this.advanceChatSeen(projectId, assistantRead);
  }

  /** 对话助手成功收尾才提交；仅在消费者已切回引擎时接过水位。MAINTAIN
   *  期间 chat-seen 仍只表示引擎实际看过的位置，避免无关的 pending 广播。 */
  commitAssistantRead(record: ProjectRecord, readTs: number): void {
    if (!this.routesToEngine(record)) return;
    if (this.advanceChatSeen(record.id, readTs)) this.deps.onPendingChanged?.(record.id);
  }

  /** 助手完整离开 running 状态后续跑阶段交接时保留的 pending。成功轮已在上方
   * 提交水位，只消费其后的新 @；失败/取消轮已回滚，原 @ 由引擎接手。 */
  onAssistantSettled(record: ProjectRecord): void {
    if (!this.routesToEngine(record)) return;
    this.adoptAssistantRead(record.id);
    if (this.pending.has(record.id)) this.kick(record);
  }

  private advanceChatSeen(projectId: string, upTo: number): boolean {
    const seen = Number(this.deps.db.kvGet(`chat-seen:${projectId}`) ?? 0) || 0;
    if (!Number.isFinite(upTo) || upTo <= seen) return false;
    this.deps.db.kvSet(`chat-seen:${projectId}`, String(upTo));
    return true;
  }

  /** 解散引擎侧队列：未投递的 @ 移交对话助手 + 系统通告，绝不静默蒸发（UI 承诺
   *  过"排队的会运行"——消费者换成助手，但承诺兑现）。chat-seen 推进到移交点：
   *  ① 幂等（钩子与 drain 守卫可能先后触发，第二次 collect 为空即 no-op）；
   *  ② 将来回拨出 maintain 时引擎不会把助手已消化的消息再打包一遍。 */
  private dissolveToAssistant(record: ProjectRecord): void {
    // 移交仍然**整队物化**，B8 的"一条一轮"没有改这里 —— 这是有意的边界，不是漏改：
    // ① 一条一轮管的是**同一条路由内部**的排队节奏；移交是**换消费者**这件一次性的事，
    //    它有自己的系统通告（"排队的 @ 已交给对话助手"），承诺的是"不蒸发"而不是"逐条跑"；
    // ② 这批消息的水位由紧随其后的 collect 一次性推进（chat-seen = bundle.upTo），
    //    若改成逐条放，水位与"已移交"的语义就得重做一遍。
    // 想让移交也逐条，是一次独立的产品决定（要连「已移交」的 chat-seen 水位语义一起重设计），不是 bug。
    this.materializeHeld(record); // 持有的先进时间线，随后按既有 collect 流程移交
    const bundle = this.collect(record.id, "assistant");
    const hadPending = this.pending.delete(record.id);
    if (!bundle) {
      if (hadPending) this.deps.onPendingChanged?.(record.id);
      return;
    }
    this.deps.db.kvSet(`chat-seen:${record.id}`, String(bundle.upTo));
    this.deps.persistMessage({
      id: newId("m"),
      projectId: record.id,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: "The project entered MAINTAIN — queued instructions were handed to the chat assistant, which picks them up now.",
      meta: { ui: { tone: "info", icon: "queue" } },
      createdAt: Date.now(),
    });
    this.deps.onPendingChanged?.(record.id);
    this.deps.handToAssistant?.(record.id);
  }

  /** 该项目的 @ 此刻是否归引擎路由（与 ws-hub 分流同判）。 */
  /** 起轮帧 / 续航帧的「## Notify ids」段：这些人 × 这个项目各一枚本轮新铸的 token（notify-sync.ts）；没接 relay ⇒ 空串。 */
  private notifySectionFor(record: ProjectRecord, people: ReadonlyArray<{ id: string; name: string }>, principalId: string | null): string {
    if (!this.deps.notifyIdOf || people.length === 0) return "";
    return notifyIdsSection(people, this.deps.notifyIdOf, record.id, { principalId });
  }

  private routesToEngine(record: ProjectRecord): boolean {
    return !record.isMain && this.deps.phaseOf(record) !== "maintain";
  }

  /** 串行消化：一轮 runExclusive 消化一份未读包；轮内新到的 @ 由 pending 驱动下一圈。
   *  DEVELOP 附带 plan drive：回复以 PLAN_CONTINUE 收尾 → 服务端立即派发下一任务轮
   *  （机械续航，不指望模型"自己不停"）；续航轮里来的话并进当前轮、链照常续（2026-10-07）；
   *  只能排队的新 @（两轮之间的窄窗等）/ 中断 / 无标记 / round 上限即收链。 */
  private async drain(record: ProjectRecord): Promise<void> {
    for (;;) {
      if (!this.routesToEngine(record)) {
        // 项目已切进 maintain：绝不能在 maintain 起引擎轮——队列解散、未投递
        // 的 @ 移交对话助手（钩子可能已先移交过，dissolve 幂等）
        this.draining.delete(record.id);
        this.dissolveToAssistant(record);
        return;
      }
      if (this.runBlocksHeld(record.id)) {
        // Auto-Run 运行态（B22 根因修复）：held/pending 原样保留、**连引擎锁的 waiter 都不挂**
        // ——挂了就会在阶段 N 收尾的 settleIdle 里先于还没排队的阶段 N+1 被唤醒（结构性插队）。
        // run 收尾（finalizeRun/暂停落定）由 onRunSettled 重新 kick，不插队也不失约。
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        // 「接单即亮」：没有锁 waiter 就没有 enterQueue 的 0→1 重播，灯的那一帧由这里补发
        // （stampQueued 的第二事实源 externalQueued=hasQueued 会盖章）。
        this.deps.sessions.replayQueuedLamp(record.id);
        return;
      }
      if (this.deps.hostDraining?.()) {
        // 直改㉞ · 切换期准入闸：held / pending 原样保留、不挂引擎锁 waiter（挂了就是一条等着被重启砍掉的轮）。
        // 开闸（切换失败退回）由 onHostDrainReopened 再 kick；成功重启后 rehydrate 接续。灯照 B22 分支补发。
        // AUDIT 3de86202 #1 · 自愈：上一圈可能已把 pending 消费掉、又在等锁时被 runExclusive 的闸（HostDrainingError → null）
        // 打回来 —— 水位之后还有没答的就把旗补上，否则开闸后没人 kick、那条 @ 要等下一条人话才被带出来
        if (this.heldOf(record.id).length > 0 || this.collect(record.id)) this.pending.add(record.id);
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        this.deps.sessions.replayQueuedLamp(record.id);
        return;
      }
      if (this.deps.shuttingDown?.()) {
        // bugfind #1（audit @ a031ee06）· 关停闸：进程在退出，runExclusive 会在求值 prompt **之前**就抛 InterruptedError ——
        // 持有项不消费、runEngineChatTurn 把它吞成 null、本循环 continue ⇒ 纯微任务死循环，定时器 / 信号 / 关停死线全部饿死
        //（10-09 那个两天 100% CPU、SIGTERM 失效的孤儿）。与 hostdrain 分支同形：held / pending 原样保留，重启后 rehydrate 接续；
        // 不补灯不广播（连接正被 hub.shutdown 收走）。
        if (this.heldOf(record.id).length > 0 || this.collect(record.id)) this.pending.add(record.id);
        this.draining.delete(record.id);
        return;
      }
      const hadPending = this.pending.delete(record.id);
      if (!hadPending && this.heldOf(record.id).length === 0) {
        // 同步块内检查后立即退出 —— 期间不可能有新 @ 插进来（单线程，无 await）。
        // 持有清单未空时不退：上一圈放出一批之后 pending 旗已被消费，队列里
        // 剩下的条目（下一批）要靠本循环继续一批一轮送完。
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        return;
      }
      // 只探不收：持有清单空 && 水位之后无新消息才略过（持有的要等锁内物化，
      // 这里探不到时间线里的它们——不看 held 会把 pending 白白消费掉）
      if (this.heldOf(record.id).length === 0 && !this.collect(record.id)) continue;
      const planDrive = this.deps.phaseOf(record) === "develop";
      // 消费点后移到「真正拿到引擎锁的那一刻」（runExclusive 内评估 thunk）：
      // busy 等锁期间消息一直留在队列里——可见、可撤（chat.dequeue）。
      // 老实现在等锁前就推水位，busy 时 @ 一提交就"被消费"，队列窗口根本不存在。
      let declined: "empty" | "rerouted" | "assistant" | "autorun" | "hostdrain" | null = null;
      // bugfind #1 · thunk 真的收了口（物化一条持有 + 推水位）才为真：runExclusive 起轮前就拒（关停 / 项目正被删）时它仍是 false
      let consumed = false;
      let directive = "";
      // 报时对象 = 这一包最新那条人话的作者（与语言指令同一个人）；thunk 里赋值，续航轮每轮现算报时行
      let clockPerson: ClockPerson | null = null;
      // ask 卡的来源身份（bugfind #1）：**要等 prompt thunk 收口队列**才知道触发这一轮的
      // 是定时消息还是人手打的 @ —— 所以这里先占位，thunk 里赋值，runExclusive 在 thunk
      // 之后才读它（两句之间无 await）。默认 engine-chat：走到这里必然有人 @ 过。
      let attribution: AskAttribution & BrowserBound = { origin: "engine-chat" };
      // T156 · 与 attribution 同一手法：**thunk 里才知道**这一包收进了谁的 @（收口队列那一刻），
      // 所以先占位、thunk 里赋值，收尾推送时读它。
      let askerIds: readonly string[] = [];
      // 多 Chat 标签页：聊天引擎轮的输出跟着人走——落在触发消息所在的页
      // （同 attribution：thunk 收口队列后才知道触发行在哪页）。
      let turnRoom = "chat";
      // T184 · 决策卡计数基线（asksBefore）已随 sawDecisionCard 例外退役——cron 轮收尾
      // 现在无条件不推（判据见 push-policy.ts），不再需要"期间弹没弹过卡"这个事实。
      const makePrompt = (): string | null => {
        if (!this.routesToEngine(record)) {
          declined = "rerouted"; // 等锁期间项目切进了 maintain——这轮已不归引擎
          return null;
        }
        // ChatAssistant 的全权限轮会先释放共享引擎锁、随后才归档/提交 readTs；
        // 此窄窗里抢跑会把它正在回答的 @ 再答一遍。等 finally 的 onAssistantSettled。
        if (this.deps.assistantBusy?.(record.id)) {
          declined = "assistant";
          return null;
        }
        // 等锁期间 Auto-Run 启动了（B22 的窄窗补漏）：thunk 在拿到锁那一刻求值，
        // 此刻复查一次运行态——active 则不物化、不推水位，held/pending 原样保留。
        // loop 顶那道闸挡的是"run 已在跑时别挂 waiter"，这道挡的是"waiter 挂上后 run 才来"。
        if (this.runBlocksHeld(record.id)) {
          declined = "autorun";
          return null;
        }
        // 直改㉞ · 等锁期间自更新进了切换态：不物化、不推水位，held/pending 原样保留（与 autorun 分支同形）
        if (this.deps.hostDraining?.()) {
          declined = "hostdrain";
          return null;
        }
        // 投递点：拿到引擎锁的这一刻，持有队列 FIFO 出**一批**物化进对话（合并投递：
        // 队首起连续的几条人话合成这一轮；定时指令、同域建议、换页留给 drain 的下一圈）
        this.materializeHeldBatch(record);
        const bundle = this.collect(record.id);
        if (!bundle) {
          declined = "empty"; // 等锁期间被撤空（chat.dequeue 掉了所有消息）
          return null;
        }
        this.deps.db.kvSet(`chat-seen:${record.id}`, String(bundle.upTo));
        consumed = true;
        this.deps.onPendingChanged?.(record.id);
        // T124：cron 触发的回合**零语言设定**（判据与 askAttributionOf 同一条 —— 触发消息的
        // `meta.cron`）。定时产出的语言不该被创建者账号语言先入为主；想定语言写任务备注。
        // 普通聊天消息照旧带语言指令（说话的人就是读答复的人）。
        directive = bundle.trigger.meta?.["cron"] ? submitterAttribution(bundle.submitter) : submitterDirective(bundle.submitter);
        clockPerson = bundle.submitter;
        // 定时消息会覆盖 engine-chat（判据只在 askAttributionOf 里）：对人来说"这是你那个
        // 定时任务带起来的"比"有人 @ 了"更接近他要的答案，而 cron 消息的作者恰恰是人。
        // 云浏览器的发起人另算：整包未读出自**同一位真人**才有（collect 里按整包判；席位署名的 brief、定时消息、几个人拼成的一包都没有）
        // —— `askerIdOf` 的 onBehalfOf 是「卡给谁答」，拿它当发起人等于席位能替主人开浏览器。
        const browserFor = bundle.browserFor;
        attribution = askAttributionOf(bundle.trigger, "engine-chat", bundle.latestAuthor, askerIdOf(bundle.trigger));
        if (browserFor) attribution = { ...attribution, browserFor };
        askerIds = bundle.askerIds;
        turnRoom = bundle.trigger.room ?? "chat";
        // audit @ bee29386 F3 carry-over · 这一包作者的浏览器指纹映射前置（对话席续轮 `cloudBrowserSection(transcript)` 同款）
        const browserSection = cloudBrowserPromptSection(
          browserFor ? { id: browserFor, name: bundle.trigger.authorName } : null,
          { others: bundle.authors.filter((a) => humanPrincipal(this.deps.db, a.id)) },
        );
        // 2026-10-10 · 成员邮箱的本轮段：人起的（非定时）聊天引擎轮、有单一发起人 ⇒ 问 studio.ts 这位能不能用上邮箱
        const mailSection = browserFor && !bundle.trigger.meta?.["cron"] ? (this.deps.mailSectionFor?.(record.id, browserFor) ?? "") : "";
        if (mailSection) this.mailOffered.add(record.id);
        else this.mailOffered.delete(record.id);
        const remoteSection = this.deps.remoteSectionFor?.(record.id) ?? "";
        // 2026-10-23 · 这一轮的 notify id（人 × 项目现铸，review @ 1d10d66d [2]）：按 askerIds 取人（席位署名的 handoff brief 经 meta.onBehalfOf 归到主人，
        // 字面作者 `staff:<id>` 不是人；review @ 717217ba [2]），起轮人标 started this turn
        const notifyPeople = bundle.askerIds.map((id) => this.deps.db.getUserById(id)).filter((u): u is NonNullable<typeof u> => !!u).map((u) => ({ id: u.id, name: u.name }));
        const notifySection = this.notifySectionFor(record, notifyPeople, browserFor ?? null);
        return `${browserSection ? `${browserSection}\n\n` : ""}${mailSection}${remoteSection}${notifySection}${buildEngineChatPrompt({ ...bundle, planDrive })}${directive}\n\n${requesterClockLine(clockPerson)}`;
      };
      // 2026-09-16 · 登记在途的聊天起前台轮：tryHold / absorbIntoTurn 只认这张表（2026-10-07 起续航链的每一轮同样登记，
      // 见 drivePlanChain）。turnId 由 runExclusive 的 onTurnStarted 回填，之前的窄窗一律持有。
      const { text, absorbedAskers, turnId: startTurnId, endedAt: startEndedAt } = await this.runLiveTurn(
        record,
        makePrompt,
        { get: () => attribution, set: (next) => (attribution = next) },
        () => turnRoom,
      );
      // 轮中并入的消息作者同样是"这一轮被回答到的人"——推送受众补上（对话席 appended.askers 同款）
      const absorbedOthers = absorbedAskers.filter((id) => !askerIds.includes(id));
      if (text === ENGINE_LOCKED) {
        // 全局锁下 drain 推进不了任何一条：保留 pending/held 整体退出，
        // 环境修复重启后 rehydrate 接续（继续 continue 会锁通告刷屏死循环）
        this.pending.add(record.id);
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        return;
      }
      if (declined === "assistant") {
        this.pending.add(record.id);
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        return;
      }
      if (declined === "autorun") {
        // 与 assistant 分支同形：没消费任何东西，整体退出等 run 收尾的 onRunSettled 再 kick
        this.pending.add(record.id);
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        return;
      }
      if (declined === "hostdrain") {
        // 直改㉞ · 与 autorun 分支同形：整体退出，开闸由 onHostDrainReopened 再 kick / 重启后 rehydrate 接续
        this.pending.add(record.id);
        this.draining.delete(record.id);
        this.deps.onPendingChanged?.(record.id);
        return;
      }
      if (text === null) {
        if (!consumed && declined === null && !this.deps.hostDraining?.()) {
          // bugfind #1（audit @ a031ee06）· thunk 根本没被求值：runExclusive 起轮之前就拒了（关停 / 项目正被删 —— InterruptedError
          // 被 runEngineChatTurn 吞成 null）。什么都没消费，再 continue 只会原地撞同一道闸：一圈一次 JSON.parse 持有队列、永不让出
          // 宏任务。整体退出、held / pending 原样保留：关停 ⇒ 重启后 rehydrate 接续；项目在删 ⇒ 随项目一起走。这一条不依赖
          // shuttingDown 钩子（10-09 那种 Auto-Run 关停闩没落下的关停同样兜住）。闸关（HostDrainingError → null）的那一种
          // 仍交给 loop 顶的 hostdrain 分支收（它还要补灯）。
          if (this.heldOf(record.id).length > 0 || this.collect(record.id)) this.pending.add(record.id);
          this.draining.delete(record.id);
          this.deps.onPendingChanged?.(record.id);
          return;
        }
        continue;
      }

      // plan drive 续航链（planDrive 时跑到链 settle，返回最后一轮文本）。链里哪一轮并入了别人的话，那一轮收尾就推给他们
      // （推那一轮的回复），不等整条链 —— 链可能跑几个小时（review 第 18 轮）；起链的人照旧等链收尾那一推
      if (planDrive) this.notifyAbsorbed(record, text, attribution.origin, absorbedOthers);
      const finalText = planDrive
        ? await this.drivePlanChain(record, text, directive, attribution, turnRoom, clockPerson, askerIds, { origin: "foreground", turnId: startTurnId, dueAt: startEndedAt })
        : text;
      // engine-chat 回合收尾推送（T5）：每轮收尾一次（非每续跑轮，防 plan-drive
      // 刷屏），tab:"chat" 双通道。结构性只推 engine-chat——orchestrator phase 走独立
      // runExclusive 从不进 drain；前台静音是 iOS 行为（GenkiCore `SystemPush` / `PushRules`；web 没有：client/web/public/sw.js 无条件展示）。
      // T92→T184 · 定时任务起的那一轮**收尾一律不推**（弹过卡也不推——卡片那一推已把人
      // 叫来了，收尾叠推是重复打扰；Meng 2026-08-27 白名单拍板）。判据收敛到
      // `push-policy.ts` 的 `finishPushSuppressed`，与对话席共用同一份。
      this.notifyAnswered(record, finalText, attribution.origin, answerAudience(attribution.origin, planDrive ? askerIds : [...askerIds, ...absorbedOthers]));
    }
  }

  /** plan drive 链里某一轮并入了别人的话 ⇒ 那一轮收尾就推给这几个人。没人就不推：空受众到 notifyAskers 那头是全员广播。 */
  private notifyAbsorbed(record: ProjectRecord, roundText: string, origin: AskOrigin, askerIds: readonly string[]): void {
    if (askerIds.length) this.notifyAnswered(record, roundText, origin, answerAudience(origin, askerIds));
  }

  /** engine-chat 回合收尾 → 推送 + 标记未读（T6）。deps.notify 双通道扇出；touchChatReply
   *  记「最近 chat 回复」时刻（结构性排除 Auto-Run——orchestrator 从不进 drain），再刷新
   *  项目列表让未在看该项目的用户 rail 行转未读。无 notify/无设备时推送静默 no-op。 */
  private notifyAnswered(record: ProjectRecord, replyText: string, origin: AskOrigin = "chat", askerIds: readonly string[] = []): void {
    // T92 静默的推送判据收敛在 push-policy（`finishPushSuppressed`）。
    // T156 · 收件人 = 这一轮被回答到的提问者（合并 drain 是**一个集合**，不是一个人）。
    if (!finishPushSuppressed(origin)) this.deps.notify?.(record.id, buildEngineChatAnsweredNote(record, replyText), askerIds);
    // 2026-09-22 Ethan（直改）· 定时任务起的那一轮收尾**不打**未读对勾（从前是「静默的只有推送、未读照打」，
    // 拍板反过来）：cron 的产出照常落时间线，只是不推进 lastChatReplyAt；人手 @ 的轮照旧。
    // 项目列表照常刷新（lastActiveAt 那一帧不受影响）。
    if (origin !== "cron") this.deps.db.touchChatReply(record.id);
    this.deps.refreshProjects?.();
  }

  /** plan drive 续航链主体：tail 以 PLAN_CONTINUE 收尾且无人话排队/未过闸时持续派发
   *  下一任务轮。drain 的前台链与轮外收尾链（onOutOfTurnSettled）共用同一套停链条件
   *  与 round cap——两条入口绝不各养一份判定。 */
  private async drivePlanChain(
    record: ProjectRecord,
    initialTail: string,
    directive: string,
    attribution: AskAttribution & BrowserBound,
    room?: string,
    clockPerson: ClockPerson | null = null,
    /** 起链那一轮的提问人：等整条链收尾那一推。续航轮里并入的其他人在那一轮收尾就推（notifyAbsorbed）。 */
    starters: readonly string[] = [],
    /** 起链的入口（drain 的前台链 / 轮外收尾续跑链）、起链那一轮的 turnId 与链该开始的时刻（前台：起链轮收尾；
     *  轮外：轮外序列落定，Auto-Run 期间推迟的等待算在里面）：撞上限那一行报它们。 */
    start: { origin: "foreground" | "out-of-turn"; turnId: string | null; dueAt: number } = { origin: "foreground", turnId: null, dueAt: Date.now() },
  ): Promise<string> {
    let round = 0;
    let tail = initialTail;
    let lastTurnId = start.turnId; // 最后真起过的那一轮
    let stopped = false; // 某一轮没回成（失败 / 打断 / 引擎锁）：链停在那里，不是撞上限
    // 2026-10-07 Ethan 拍板：前台链（带页）的续航轮同样登记在途轮（判据仍只在 canAbsorb）—— 期间补充的话当场并进这一轮、
    // 本轮回复一起答，链照常按 PLAN_CONTINUE 续。归属整条链共用一份：别人的话并进来撤掉的云浏览器发起人，后面几轮也不再带。
    // 轮外续跑链不带页，runLiveTurn 不登记：话照旧持有，链在这一轮收尾后让位。
    let attr = attribution;
    while (
      PLAN_CONTINUE_RE.test(tail.trimEnd()) &&
      round < MAX_DRIVE_ROUNDS &&
      !this.pending.has(record.id) && // 有人的话没能并入（两轮之间的窄窗 / 回执被拒 / 轮外链不并入）→ 人优先，链让位（那轮自己会再续）
      this.heldOf(record.id).length === 0 && // 队列里还压着指令同理——先送人话，链让位
      this.deps.phaseOf(record) === "develop" // 中途过闸出 DEVELOP → 停链
    ) {
      round += 1;
      // 续航轮的卡沿用起链那一轮的来源身份（是同一件事的后续，不是新来源）；
      // 输出页同理沿用起链轮的页——续航是同一件事，不换页
      // 续航轮同样带起链那些人的 notify id（每轮现铸；起链轮给的那枚到这里可能已换轮，不能靠它）
      const notifySection = this.notifySectionFor(
        record,
        starters.map((id) => this.deps.db.getUserById(id)).filter((u): u is NonNullable<typeof u> => !!u).map((u) => ({ id: u.id, name: u.name })),
        attr.browserFor ?? null,
      );
      const next = await this.runLiveTurn(
        record,
        `${this.deps.remoteSectionFor?.(record.id) ?? ""}${notifySection}${buildPlanContinuePrompt(round)}${directive}\n\n${requesterClockLine(clockPerson)}`,
        { get: () => attr, set: (a) => (attr = a) },
        room ? () => room : undefined,
      );
      if (next.turnId) lastTurnId = next.turnId;
      if (typeof next.text !== "string") {
        stopped = true;
        break; // null=收链；ENGINE_LOCKED 同样到此为止（这一轮并入的人不推：没答成）
      }
      this.notifyAbsorbed(record, next.text, attr.origin, next.absorbedAskers.filter((id) => !starters.includes(id)));
      tail = next.text;
    }
    if (round >= MAX_DRIVE_ROUNDS && !stopped) {
      // 2026-11-30 日志巡检 Bug：这一行是续航链在默认通道里唯一的一行，要读得出是哪条链（起链轮 / 末轮）、跑了多久、
      // 从哪个入口起的，以及计划是被截断了（末轮仍以 PLAN_CONTINUE 收尾 ⇒ WARN）还是恰好在第 20 轮收住（INFO）。
      // 第 20 轮没回成（stopped）不算撞上限：那一轮自己有 `engine-chat turn failed` 行。
      // `origin` = 入口（foreground / out-of-turn，Bug 判据的原词）；起链轮的提问来源另叫 `askOrigin`（聊天起的是 engine-chat，
      // 定时任务起的是 cron），它在 `engine-chat turn failed` 行上叫 origin。
      const unfinished = PLAN_CONTINUE_RE.test(tail.trimEnd());
      const fields = {
        project: record.id,
        cap: MAX_DRIVE_ROUNDS,
        turnId: start.turnId,
        lastTurnId,
        rounds: round,
        chainMs: Date.now() - start.dueAt,
        unfinished,
        origin: start.origin,
        askOrigin: attr.origin,
      };
      if (unfinished) log.warn("plan drive hit round cap", fields);
      else log.info("plan drive hit round cap", fields);
    }
    return tail; // 最后一轮文本 → 收尾推送摘要用
  }

  /** 轮外收尾的续跑判定（2026-07-20 bugfind #1 根因修复，AUDIT @ 868fc7c）：后台任务把
   *  一个逻辑任务切成两个回合时，前台回合 resolve 文本无标记 → drain 按"链收束"退场；
   *  任务真正收尾的 PLAN_CONTINUE 落在轮外 push 通道，此前只进时间线、不进协议状态机
   *  ——标记发了没人听。这里把轮外通道纳入同一协议：轮外序列终结时对累计文本做同一
   *  尾判，全部守卫通过才补 kick 续航链（条件/round cap 与前台链同源 drivePlanChain）。 */
  onOutOfTurnSettled(record: ProjectRecord, tail: string, turnId: string | null = null, dueAt: number = Date.now()): void {
    if (!PLAN_CONTINUE_RE.test(tail.trimEnd())) return; // 无标记：轮外推送照旧只是时间线消息
    if (!this.routesToEngine(record) || this.deps.phaseOf(record) !== "develop") return; // plan drive 只属 DEVELOP
    if (this.deps.runActive?.(record.id)) {
      // Auto-Run 运行态：续航链不插队，但也**不丢**（review#1(B22) major：pushTail 已被生产者
      // 清空，直接 return = 链静默蒸发）。存 tail，run 收尾 onRunSettled 重走本方法全套守卫。
      this.deferredPush.set(record.id, { tail, turnId, dueAt });
      return;
    }
    if (this.deps.assistantBusy?.(record.id)) return; // 助手全权限轮在场：不抢引擎道
    if (this.deps.sessions.isBusy(record.id)) return; // 引擎已有轮在跑：那条链自会消化后续
    if (this.draining.has(record.id)) return; // drain 在场（防双链）：前台链活着就归它续
    if (this.pending.has(record.id) || this.heldOf(record.id).length > 0) return; // 人话排队：人优先
    // 同步段占旗后才起异步链——与 tryHold/kick 的空闲判定原子互斥（单线程，无 await 间隙）
    this.draining.add(record.id);
    void this.driveFromPush(record, tail, turnId, dueAt);
  }

  private async driveFromPush(record: ProjectRecord, tail: string, turnId: string | null, dueAt: number): Promise<void> {
    try {
      // directive 置空：原 @ 的语言指示已随前台轮消化，续跑轮语言由 PLAN/项目上下文决定。
      // attribution 同理只剩 `engine-chat`：起链那一轮已经结束，它的 label（谁发的 / 哪个定时
      // 任务）随轮消失了 —— 宁可少说一句，也不要在这里瞎猜一个来源。
      // 不带页 ⇒ 续航轮落 task 页、不可并入（见 runLiveTurn），链本身也就没有要推的人。
      await this.drivePlanChain(record, tail, "", { origin: "engine-chat" }, undefined, null, [], { origin: "out-of-turn", turnId, dueAt });
    } finally {
      this.draining.delete(record.id);
    }
    // 链让位期间攒下的 @（pending/held）交还常规 drain 消化（kick 自查 draining，刚收旗不误拒）
    if (this.pending.has(record.id) || this.heldOf(record.id).length > 0) {
      this.kick(record);
    }
  }

  /** 单轮执行 + 失败治理：idle 看门狗误杀自动补跑一次（--resume 上下文还在，续着做）；
   *  其余失败/中断收链（runTurn 已落 "Turn failed" 系统消息）。返回 null = 本链到此为止；
   *  返回 ENGINE_LOCKED = 全局锁，调用方必须整体退出 drain。
   *  prompt 可以是 thunk（拿到锁那一刻才收口队列；返回 null = 放弃本轮，见 drain）。 */
  /** T171 · 聊天引擎轮失败行的归因字段。字段名与 chat-ai 那行（`chat discussion response failed`）
   *  逐字同名，grep 才聚得起来；`uptimeMs` 是为对齐留的同名键，`durationMs` 说准语义
   *  （这条路没有独立的「进程存活时长」事实——引擎不产出 proc，两键载同一个实测值）。
   *  `err` 走 `redactSecrets`：它裹着子进程原始输出，落盘前抹凭据是 T160 定下的既有口径。
   *  账号归因：失败的 Claude 进程把起进程时钉的账号挂在 Error 上（cli-session `accountFacts`）；带了就写 accountId / activeAccountId /
   *  configDir（与 chat-ai 那行同名同义），切号之后还跑在旧账号上的在途轮失败时读得出是哪个账号。Error 上没有这一格（codex、自建端点）⇒ 不写。 */
  private failureFields(
    turnId: string | null,
    startedAt: number,
    msg: string,
    attribution?: () => AskAttribution,
    cause?: unknown,
  ): Record<string, unknown> {
    const elapsed = Date.now() - startedAt;
    const { apiErrorStatus, category } = attributeCliFailure(msg);
    const attr = attribution?.();
    const cred = cause && typeof cause === "object" && "accountId" in cause ? (cause as { accountId?: unknown }).accountId : undefined;
    return {
      turnId,
      uptimeMs: elapsed,
      durationMs: elapsed,
      category,
      api_error_status: apiErrorStatus,
      origin: attr?.origin ?? null,
      askerId: attr?.askerId ?? null,
      ...(cred === undefined ? {} : claudeFailureAccountFields(typeof cred === "string" && cred ? cred : null)),
      err: redactSecrets(msg),
    };
  }

  /**
   * 跑一轮**可并入**的引擎轮（drain 主线那一轮与 plan 续航链的每一轮共用）：登记 `live` → 起轮 → Codex 回执在途时等它结算
   * （传输层自带 10s+5s 死线；受众与水位以真实送达为准，不留假已读）→ 注销。归属读写成对传入：别人的话并进来撤掉云浏览器
   * 发起人时改的是调用方手里那一份，续航链的下一轮也就不再带它。
   * `room` 缺省（轮外续跑链）⇒ 输出落 resolveTaskRoom 的 task 页，人声恒在主对话、并入不到 —— 不登记，照普通轮跑。
   */
  private async runLiveTurn(
    record: ProjectRecord,
    prompt: string | (() => string | null),
    attr: { get: () => AskAttribution & BrowserBound; set: (next: AskAttribution & BrowserBound) => void },
    room?: () => string,
  ): Promise<{ text: string | null | typeof ENGINE_LOCKED; absorbedAskers: string[]; turnId: string | null; endedAt: number }> {
    // turnId = 这一轮（复活过则是复活轮）真起过的 id；没起成为 null。endedAt = 这一轮收尾的时刻（在等 Codex 回执结算之前）
    const seen = { turnId: null as string | null };
    if (!room) {
      const text = await this.runEngineChatTurn(record, prompt, attr.get, undefined, undefined, seen);
      return { text, absorbedAskers: [], turnId: seen.turnId, endedAt: Date.now() };
    }
    const live: LiveEngineChatTurn = {
      turnId: null,
      room,
      origin: () => attr.get().origin,
      principal: () => attr.get().browserFor,
      dropPrincipal: () => {
        const { browserFor: _dropped, ...rest } = attr.get();
        attr.set(rest);
        this.deps.sessions.dropBrowserPrincipal(record.id);
      },
      restorePrincipal: (who) => {
        attr.set({ ...attr.get(), browserFor: who });
        this.deps.sessions.restoreBrowserPrincipal(record.id, who);
      },
      absorbedAskers: [],
      pendingAppend: null,
    };
    this.live.set(record.id, live);
    try {
      const text = await this.runEngineChatTurn(record, prompt, attr.get, room, live, seen);
      const endedAt = Date.now();
      if (live.pendingAppend) await live.pendingAppend;
      return { text, absorbedAskers: live.absorbedAskers, turnId: seen.turnId, endedAt };
    } finally {
      this.live.delete(record.id);
      this.mailOffered.delete(record.id);
    }
  }

  private async runEngineChatTurn(
    record: ProjectRecord,
    prompt: string | (() => string | null),
    attribution?: () => AskAttribution,
    room?: () => string,
    /** 2026-09-16 · 在途轮登记（drain 主线那一轮与前台 plan 续航轮都经 runLiveTurn 传；不传 = 不可并入）：起轮回填 turnId。 */
    live?: LiveEngineChatTurn,
    /** 起轮回填的 turnId 交给调用方（plan drive 续航链撞上限那一行要报起链轮与末轮）。 */
    seen?: { turnId: string | null },
  ): Promise<string | null | typeof ENGINE_LOCKED> {
    // T171 · 失败行要说得出「是谁的哪一轮、跑了多久」。三样都是**现成的**，此前一样没取：
    //  · turnId —— `runExclusive` 自带 `onTurnStarted` 回调（纯观测，不改控制流）；
    //  · 耗时 —— 轮前后各打一个时间戳；
    //  · 触发者 —— `attribution` 就是本方法的形参。
    let turnId: string | null = null;
    let startedAt = Date.now();
    try {
      // origin 标注：聊天引擎轮（含 plan drive 续跑轮）是轮外续跑协议的唯一合法归属
      return await this.deps.sessions.runExclusive(record, prompt, {
        origin: "engine-chat",
        attribution,
        room,
        onTurnStarted: (id) => {
          turnId = id;
          if (live) live.turnId = id;
          if (seen) seen.turnId = id;
        },
      });
    } catch (err) {
      if (live) live.turnId = null; // 这一轮已死：复活轮起来之前的窄窗不并入（canAppendToTurn 按 turnId 也会拒）
      if (err instanceof EngineLockedError) {
        // 引擎全局锁（开机 / 重连对账没做完、接入端推包期间）：@的人在等回复，必须给可见回执而非静默吞链；文案带锁的原因，
        // 锁解开（studio.ts unlockEngine → kickPending）这条 @ 自动重放
        this.deps.persistMessage({
          id: newId("m"),
          projectId: record.id,
          authorId: "system",
          authorName: "System",
          kind: "system",
          text: engineLockedUserText(err.reason),
          meta: { ui: { tone: "warn", icon: "alert" } },
          createdAt: Date.now(),
        });
        return ENGINE_LOCKED;
      }
      if (err instanceof InterruptedError) return null; // 用户主动打断
      const msg = err instanceof Error ? err.message : String(err);
      if (!/killedBy=idle/.test(msg)) {
        log.warn("engine-chat turn failed", { project: record.id, ...this.failureFields(turnId, startedAt, msg, attribution, err) });
        return null;
      }
      // idle 击杀 = 长静默（API 重试风暴等），不是模型出错 —— 通告 + 复活一次
      log.warn("engine-chat turn idle-killed; retrying once", { project: record.id });
      this.deps.persistMessage({
        id: newId("m"),
        projectId: record.id,
        authorId: "system",
        authorName: "System",
        kind: "system",
        text: "GenkiAI's turn went silent for too long and was recycled — resuming it automatically.",
        meta: { ui: { tone: "info", icon: "refresh" } },
        createdAt: Date.now(),
      });
      // review#1 · 复活轮是**另一轮**：它自己起新 turnId、自己的耗时从这一刻算。
      // 不重置就等于用被回收那一轮的 id 和跨两轮的耗时去报复活轮的死因 —— 那正是本条
      // item 要终结的形态（"说得出是谁的哪一轮"），只是把它换了个地方复发。
      turnId = null;
      startedAt = Date.now();
      // 复活轮也是新一轮：给被回收那一轮替谁跑的人（attribution.askerId）一枚现铸的 notify id —— 上一轮那枚可能已过期（review @ d10daf7b [2]）
      const recoverAttr = attribution?.() as (AskAttribution & BrowserBound) | undefined;
      const recoverPerson = recoverAttr?.askerId ? this.deps.db.getUserById(recoverAttr.askerId) : null;
      const recoverNotify = this.notifySectionFor(record, recoverPerson ? [{ id: recoverPerson.id, name: recoverPerson.name }] : [], recoverAttr?.browserFor ?? null);
      try {
        return await this.deps.sessions.runExclusive(
          record,
          `${recoverNotify}[Turn recovery] Your previous chat turn was recycled after prolonged silence. Work may be partially done: re-read STATUS.md / PLAN.md and \`git log --oneline -5\` to see what already landed, then continue from exactly where it left off and report back into the chat.`,
          // 复活轮仍是 聊天引擎轮：轮外续跑归属跟随；ask 来源身份也沿用被回收那一轮的；
          // 输出页同理沿用（复活的是同一件事）
          {
            origin: "engine-chat",
            attribution,
            room,
            onTurnStarted: (id) => {
              turnId = id;
              if (live) live.turnId = id; // 复活轮同样是聊天起的前台轮：照样可并入
              if (seen) seen.turnId = id;
            },
          },
        );
      } catch (retryErr) {
        if (!(retryErr instanceof InterruptedError)) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          log.warn("engine-chat turn retry failed", { project: record.id, ...this.failureFields(turnId, startedAt, retryMsg, attribution, retryErr) });
        }
        return null;
      }
    }
  }

  /** 未读包：`chat-seen` 水位之后的全部队友话（人类发言 + 同域建议，`isTeamVoice`）；一条没有 → null（不起轮）。 */
  private collect(projectId: string, seat: "assistant" | "engine" = "engine"): Bundle | null {
    const seen = Number(this.deps.db.kvGet(`chat-seen:${projectId}`) ?? 0);
    // msgSince 是 >= 语义 —— 用 > seen 过滤掉水位那条本身
    const all = this.deps.db
      .chatMessagesSince(projectId, seen)
      .filter((m) => m.kind === "text" && m.createdAt > seen && isTeamVoice(m));
    // 撤单的（chat.dequeue 打了 engineSkip 标）不进包；upTo 用未过滤的最后一条——
    // 让水位把撤单消息一并翻过，否则它们永远悬在 pending 区。
    // 2026-09-16 · Codex 并入回执在途 / 无法确认的消息同样不进包（steerQuarantined：防双投）。
    const fresh = all.filter((m) => visibleToChatSeat(m, seat) && !this.steerQuarantined(projectId, m));
    if (fresh.length === 0) return null;
    // 全员直达（2026-08-28）：每条人话都是发给 AI 的 —— 触发行 = 最新一条（旧世界的
    // latestMsg），不再按 @ 判定。它天然在 slice(-MAX_BUNDLE) 里，无需钉回包首。
    const latestMsg = fresh[fresh.length - 1]!;
    const bundle = fresh.slice(-MAX_BUNDLE);
    // T293 · 同域建议的作者是 GenkiAI：署名照旧是它，语言 / 时区取来源项目里发起建议的那个人
    const peer = peerSuggestionOf(latestMsg);
    const submitterUser = this.deps.db.getUserById(speakerIdOf(latestMsg));
    const askerIds = askerIdsOf(fresh);
    const authors: Array<{ id: string; name: string }> = [];
    for (const m of fresh) if (!authors.some((a) => a.id === m.authorId)) authors.push({ id: m.authorId, name: m.authorName });
    // 触发行给足空间（清单/长贴常态），其余上下文行压一档；总量由 BUNDLE_CHAR_BUDGET 兜住。
    const { lines, dropped } = budgetedLines(bundle, (m) => (m === latestMsg ? TRIGGER_TEXT_CAP : AMBIENT_TEXT_CAP), BUNDLE_CHAR_BUDGET, bundle.indexOf(latestMsg));
    return {
      transcript: lines.join("\n"),
      omitted: fresh.length - bundle.length + dropped,
      upTo: all[all.length - 1]!.createdAt,
      latestAuthor: latestMsg.authorName,
      submitter: submitterUser ? { name: peer ? latestMsg.authorName : submitterUser.name, lang: submitterUser.lang, tz: submitterUser.tz } : { name: latestMsg.authorName },
      trigger: latestMsg,
      askerIds,
      authors,
      browserFor: principalOfMessages(this.deps.db, fresh),
    };
  }

}

/** 引擎席只负责自己的文本裁剪；附件行由两席共用的 formatChatTranscriptLine 生成。 */
export function engineTranscriptLine(m: ChatMessage, cap: number): string {
  return formatChatTranscriptLine(m, clipMiddle(m.text, cap));
}

/** 超限保头尾、中间打明确省略标——长贴的结尾常是真正的诉求；旧版尾部裸 "…" 让模型
 *  看不出缺没缺、缺多少（PhotoBazinga 清单事故：只见开头，反复追问"后面呢"）。 */
function clipMiddle(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.7);
  const tail = cap - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…[${omitted} chars omitted from the middle of this long message — ask the sender if the missing part matters]…\n${text.slice(-tail)}`;
}

/** 新→旧回填的预算转写：最新内容优先保全，超预算的更早消息整条让位（dropped 条数
 *  由调用方并入 omitted 播报；一旦触界即封口，不为后续小条目开洞——转写始终是
 *  「可选的 pin 行 + 连续的最新块」）。最新一条无条件在场。
 *  pinIdx = 触发本轮的 @ 指令行，无条件保留：触发消息存在性判定先于预算成立，若被
 *  预算挤掉，会起一个不含任何指令的轮，且 chat-seen 已推进、该 @ 永久失联（2026-07-13
 *  review）——预算只淘汰其余上下文。 */
function budgetedLines(bundle: ChatMessage[], capOf: (m: ChatMessage) => number, budget: number, pinIdx = -1): { lines: string[]; dropped: number } {
  const lines: string[] = [];
  let used = 0;
  let dropped = 0;
  let exhausted = false;
  for (let i = bundle.length - 1; i >= 0; i--) {
    const line = engineTranscriptLine(bundle[i]!, capOf(bundle[i]!));
    if (i !== pinIdx) {
      if (exhausted || (lines.length > 0 && used + line.length > budget)) {
        exhausted = true;
        dropped += 1;
        continue;
      }
    }
    lines.unshift(line);
    used += line.length;
  }
  return { lines, dropped };
}

/** 旁观聊天打包（Auto-Run 轮 / ask 应答共用）：floorTs 之后的人类 text 消息。
 *  水位的读取/推进语义归调用方（run 侧是 prev:cur 双边界滑窗、ask 侧下界取提问时刻）——
 *  这里只叠加 New Chat 截点下界并做容量截断（沿用聊天引擎轮打包上限）。
 *  独立于聊天引擎轮路由的 chat-seen：绝不动它，否则 run 轮会把待答的 @ 消费掉。 */
/**
 * T156 · 这一包里**每一个 @ 过 GenkiAI 的人**（去重，按出现顺序）——回答完毕的推送投给他们。
 *
 * 为什么是集合不是一个人：drain 会把"忙时攒下的多次 @"合成**一轮**回答，只推最后一个
 * 等于把前面几个人的问题答了却不告诉他们。导出供契约冒烟直驱；纯函数，不碰 db/状态。
 */
/**
 * T156 · 回答完毕推送的**最终收件人**（两席共用，review#1 major）。
 *
 * `cron` 轮一律回空集 ⇒ 扇出口 fail-open **回全项目广播**。理由是需求原文那半句：
 * 「task 可以视为自动执行，所以 task 中创建者的角色并不重要，因为 task 是针对的整个 project」
 * —— 而定时消息的作者恰恰是**建这个 job 的人**且正文是一条给 AI 的指令，不挡这一下，
 * 「定时任务跑完、期间弹过决策卡」那一轮的完成推送就只发给创建者一个人，team 全看不到。
 * ask 卡那一侧早就是这么办的（`askAttributionOf` 在 cron 覆盖时连 askerId 一起丢弃），
 * 这里补齐的是完成推送这一侧 —— 两侧同一条口径。
 *
 * **不按"进没进 prompt"筛**（review#1 第二条 finding，我方保留原行为并写明理由）：
 * 预算/条数截断掉的那条 @ 仍然被这一轮**消费掉了**（`chat-seen` 已推过它），
 * 排除它等于让那个人的提问静默蒸发、连一条"答完了"都收不到 —— 与本 item 的 fail-open
 * 取向相反。收件人的口径是**这一轮消费掉的那些 @ 的作者**，不是"最终进了 prompt 的"。
 */
export function answerAudience(origin: AskOrigin, askerIds: readonly string[]): string[] {
  return origin === "cron" ? [] : [...askerIds];
}

/** 席位署名的消息（Assistant 交接 brief）按 `meta.onBehalfOf` 归到它的主人（review#1 [2]）：推送收件人 / ask 卡收窄都认主人，
 *  不认 `staff:<id>`——那不是可见成员，notifyAskers 会把它当"认不出提问者"退回全项目广播。普通人话原样返回作者。 */
export function askerIdOf(m: Pick<ChatMessage, "authorId" | "meta">): string {
  const behalf = m.meta?.["onBehalfOf"];
  return m.authorId.startsWith("staff:") && typeof behalf === "string" && behalf.trim() ? behalf.trim() : m.authorId;
}

export function askerIdsOf(messages: readonly ChatMessage[]): string[] {
  const ids: string[] = [];
  for (const m of messages) {
    const id = askerIdOf(m);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function collectChatSince(db: StudioDb, projectId: string, floorTs: number, room?: string): { block: string; upTo: number; authors: string[] } | null {
  const seen = Math.max(floorTs, db.chatCutOf(projectId));
  const eligible = db
    .chatMessagesSince(projectId, seen)
    // 过期的定时指令连"背景聊天"都不进：那一块是给引擎读的，里头一行「做 X」的旧指令
    // 完全可能被当成还要做的事 —— 同一条判据、同一个理由（shared/cron 唯一事实源）。
    .filter(
      (m) =>
        m.kind === "text" &&
        m.createdAt > seen &&
        isTeamVoice(m) &&
        visibleToChatSeat(m, "engine") &&
        !isExpiredCronMessage(m.meta, Date.now()) &&
        // audit @ bee29386 F2 · 带 `engine-steer:` 标记的消息（Codex 并入回执在途 = 已经送进这一轮；notified = 已隔离）
        // 不进任何 FYI 块 —— 回执在途时作答 ask 卡，chat-seen 还没推到它，光靠水位下界挡不住"同一句话经 steer 与 FYI 两次送达"
        !db.kvGet(steerKey(projectId, m.id)),
    );
  // FYI 按页收窄（2026-08-30 Meng 拍板**消息隔离**）：传了 room 只收该标签页的消息
  // （缺省 room = 默认页，与落库缺省语义同源）；不传 = 项目全局（run 打包的老口径不变）。
  const fresh = room === undefined ? eligible : eligible.filter((m) => (m.room ?? DEFAULT_CHAT_ROOM) === room);
  if (fresh.length === 0) return null;
  // **水位安全线**：upTo 会被调用方推进项目级 chat-run-seen 水位（"已送达引擎"）。收窄
  // 投递时绝不许把**没投递的别页消息**静默推过水位（否则它们对下一个真引擎轮永久消失）
  // —— 只允许推进到第一条被 room 排除的消息之前。之后的本页消息会在下一轮 run 打包里
  // 重复送达：run 侧 prev:cur 读两轮语义容得住重复，容不得丢失。
  const firstExcluded = room === undefined ? undefined : eligible.find((m) => (m.room ?? DEFAULT_CHAT_ROOM) !== room);
  const lastTs = fresh[fresh.length - 1]!.createdAt;
  const bundle = fresh.slice(-MAX_BUNDLE);
  const { lines, dropped } = budgetedLines(bundle, () => AMBIENT_TEXT_CAP, AMBIENT_BLOCK_BUDGET);
  const omitted = fresh.length - bundle.length + dropped;
  return {
    block: (omitted > 0 ? `[${omitted} earlier chat messages omitted]\n` : "") + lines.join("\n"),
    upTo: firstExcluded ? Math.min(lastTs, firstExcluded.createdAt - 1) : lastTs,
    // A4-1 · 这一组被捎进 FYI 的发言各出自谁（去重）：hub 的 ask.answer 用它判「块里掺了发起人以外的人」⇒ 当场撤云浏览器发起人。
    authors: [...new Set(fresh.map((m) => m.authorId))],
  };
}

/** run 侧滑动双轮水位 `chat-run-seen:{pid}` = "prev:cur"：每条聊天对**连续两个** run 轮
 *  可见（2026-07-10 用户拍板"读两轮"）——边界竞态、或上一轮场景不对没消化的决定，都有
 *  第二次送达机会。旧格式（裸数字 n）按 {prev:n, cur:n} 解析（升级不重读历史）。 */
export function parseRunSeen(raw: string | null): { prev: number; cur: number } {
  if (!raw) return { prev: 0, cur: 0 };
  const [a, b] = raw.split(":");
  const prev = Number(a);
  const cur = b === undefined ? prev : Number(b);
  return { prev: Number.isFinite(prev) ? prev : 0, cur: Number.isFinite(cur) ? cur : 0 };
}
