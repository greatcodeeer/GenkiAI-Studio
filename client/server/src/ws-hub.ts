/**
 * Hub — WS 连接/房间/广播中枢 + 全部 C2S 帧的业务处理。
 * 构造后需 init() 注入 sessions/orchestrator/extractor（打破环形依赖）。
 */
import { isChatSeatResume } from "./chat/transcript.js";
import type { IncomingMessage } from "node:http";
import { extname } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { decodeFrame, encodeFrame, parseStaffRoom, staffRoomKey, type AttachmentRef, type C2S, type S2C } from "@genkiai-studio/shared/protocol";
import { isMeetingOpening } from "@genkiai-studio/shared/meeting";
import { NON_HUMAN_CHAT_AUTHORS, isTeamVoice, parseHumanMentions, peerSuggestionOf, taskRunning, type PeerSuggestionMeta } from "@genkiai-studio/shared/types";
import { canAnswerBrowserAsk } from "@genkiai-studio/shared/ask-origin";
import { NOTES_MAX, normalizeNoteText, sortNotes } from "@genkiai-studio/shared/project-notes";
import type { ReplyPart } from "@genkiai-studio/shared/reply-parts";
import type {
  CronJob,
  AskRequest,
  ChatMessage,
  ChatPendingInfo,
  DomainInfo,
  MainServiceRestartInfo,
  PresenceUser,
  ProjectContextView,
  ProjectInfo,
  ProjectPendingItems,
  ProjectSnapshot,
  QueueItem,
  QueueItemClientStatusPatch,
  StepGroup,
  StepsDoc,
  Team,
  TurnState,
  User,
  UserLang,
  HostUpdateInfo,
} from "@genkiai-studio/shared/types";
import type { StudioConfig } from "./config.js";
import type { Translator } from "./chat/translate.js";
import type { StudioDb } from "./db.js";
import type { AuthService } from "./auth.js";
import { MAIN_PROJECT_ID, type ProjectRecord, type ProjectRegistry } from "./projects.js";
import { EngineLockedError, HostDrainingError, engineLockedUserText, type ProjectSessionManager } from "./engine/project-session.js";
import { composeCronInstruction, type CronFireOutcome } from "./cron/cron-seat.js";
import type { StaffManager } from "./staff/manager.js";
import { staffAnswerPushTargets } from "./staff/notify.js";
import { domainVisibleTo } from "./domains/index.js";
import { voiceToolArgs } from "./voice/session.js";
import type { VoicePlatformClient } from "./voice/platform.js";
import { VoiceReceiptWaits } from "./voice/receipt-waits.js";
import { VOICE_DELEGATE_TOOL, voiceUsageCostUsd } from "@genkiai-studio/shared/voice-call";
import type { AutoRunOrchestrator, ProjectListProgress } from "./orchestrator/auto-run.js";
import type { DevicePreviewManager } from "./preview/device/device-preview-manager.js";
import type { WebPreviewManager } from "./preview/web/web-preview-manager.js";
import type { RemoteAssistManager } from "./remote-assist/manager.js";
import type { MeetingFiledItem, MeetingPipeline } from "./meeting/pipeline.js";
import type { CronScheduler } from "./cron/scheduler.js";
import type { CronSeat } from "./cron/cron-seat.js";
import { cronMetaOf, cronRunMetaOf, isExpiredCronMessage, logReplyOf, MAX_CRON_JOBS_PER_PROJECT, nextCronRun, normalizeCronSchedule, TASK_REPLY_MAX_CHARS, TASK_ROW_ID_RE, type CronRunMeta } from "@genkiai-studio/shared/cron";
import { isPanelId, panelMetaOf, panelOrientationFor, type PanelMeta } from "@genkiai-studio/shared/panel";
import type { PanelManager } from "./panel/manager.js";
import type { MeetBotInfo } from "@genkiai-studio/shared/meetbot";
import type { MeetBotManager } from "./meetbot/manager.js";
import type { MyVoices } from "./meetbot/my-voice.js";
// 长度契约的**单一事实源**（bugfind #1）：指令类超限拒收、描述类截断必须标注、
// 列表截断必须回报丢了几个 —— 从前这三件事是散在各写入点的裸 `.slice()`。
import { capList, checkInstruction, checkQueueDetails, checkQueueTitle, checkVerbatimInstruction } from "@genkiai-studio/shared/limits";

/** 一条消息最多带几个附件 —— 从前是写在 `atts.slice(0, 20)` 里的裸字面量。 */
const MAX_ATTACHMENTS_PER_MESSAGE = 20;
import type { ChatAssistant } from "./chat/assistant.js";
import { fillNoticeTitle, laneTaskKey, laneTaskOf, queuedNoticeFor } from "./chat/lane-notice.js";
import type { LaneBlock } from "./engine/lane-block.js";
import { DEFAULT_CHAT_ROOM, TASK_LOG_WINDOW_MS, TASK_ROOM } from "@genkiai-studio/shared/types";
import { renderRunLog, type CronRunLogPayload } from "./cron/run-log.js";
/** 项目快照里 chat 房的尾窗条数（客户端 CHAT_CACHE_TAIL 以它为上界）与 task 房的尾窗条数（= 翻页一页）。 */
const SNAPSHOT_CHAT_TAIL = 120;
const SNAPSHOT_TASK_TAIL = 60;
import type { PluginsInfo, Staff } from "@genkiai-studio/shared/types";
import { parseIphoneRoom } from "@genkiai-studio/shared/staff";
import type { HeldQueue } from "./chat/held-queue.js";
import { collectChatSince, parseRunSeen, type EngineChatRouter } from "./chat/engine-chat.js";
import { GATE_APPROVE_LABEL, GATE_REJECT_LABEL, type AskRegistry, type AskSeat, type GateSettleOutcome, type PendingAsk } from "./internal-ask.js";
import { machineState } from "./agent-client/boot.js";
import { agentLinkInfo } from "./status-agent.js";
import type { PushNote } from "./push.js";
import { GATE_LABEL, type PhaseManager } from "./engine/phase.js";
import { buildPhaseReconcilePrompt } from "./engine/prompts.js";
import { StepsWatcher, parseProjectSteps } from "./steps.js";
import { newId } from "./ids.js";
import { isSpaceAdmin } from "./owner-notify.js";
import { createLogger } from "./log.js";
import { activeDemoBudget, DEMO_BUDGET_MESSAGE, demoFrameRefusal } from "./demo-user.js";
import { updateEngineClis } from "./engine-cli-update.js";
import { headAndTail, MainProjectRestarter, type MainRestartEvent, type MainRestartRunOptions } from "./main-project-restart.js";
import { disconnectLogLevel, WS_TICK_MS, wsCloseCause, wsLivenessAction, type WsCloseCause } from "./ws-liveness.js";
import { ConnDigest, DIGEST_WINDOW_MS } from "./conn-digest.js";

/** T228 · 关停时等 1001 的 close 事件落定的上限（本机客户端毫秒级；不响应的连接不拖关停 deadline）。 */
const SHUTDOWN_CLOSE_SETTLE_MS = 250;
/** 2026-11-14 · run / 队列变化触发的项目名册重发的合并窗（契约：≤ 250 ms 内跟上）。 */
const PROJECTS_REFRESH_MS = 250;

/** 一次名册广播里与读者无关的两格（`newProjectListMemo`）：按项目惰性算一次，各用户共用。 */
interface ProjectListMemo {
  pendingItems(projectId: string): ProjectPendingItems;
  run(projectId: string): ProjectListProgress;
}
/** 2026-10-30 自节点 review · 改角色之后服务端主动关连接的 close 码：客户端按普通断线重连（不是 4401 的登出终态），握手拿新角色。 */
export const ACCOUNT_CHANGED_CLOSE_CODE = 4409;
/** 2026-10-30 自节点 review · 节点形态（docker compose）不走源码 build / pm2 自重启：service.restart 一律回这句。 */
const NODE_RESTART_REFUSAL = { ok: false, code: "restart_unsupported", message: "Use the node admin page's Update button (compose) to restart this node." } as const;
import { freshInboundState, markInbound, parseClientIdentity } from "./ws-identity.js";
import { parseQueueSlim, slimQueue } from "./queue-wire.js";
import { parseFrameZ, WireFrame } from "./ws-frame-z.js";
import { requesterClockLine, timeZoneFromUrl } from "./requester-time.js";
import { drainLogCounts } from "./log.js";
import { attachmentIdOf, attachmentRef, openAttachment, resolveProjectUploadsDir } from "./attachments.js";
import { materializeOutboundAttachments } from "./outbound-attachments.js";
import { prepareAnomalyBug, prepareToolContractGapBug, type AnomalyContext, type AnomalyInput } from "./anomaly-bug.js";
import type { AnomalyEvidenceSnapshot } from "./anomaly-evidence.js";
import { HISTORICAL_TRIAGE_NOTE_PREFIX, hasSettledHistoricalTriage, type AnomalyTriageResult } from "./anomaly-triage.js";
import { SEMANTIC_DEDUPE_BATCH_BUDGET_MS, SEMANTIC_DEDUPE_TIMEOUT_MS, type SemanticDedupe, type SemanticDuplicate } from "./queue-dedupe.js";

const log = createLogger("hub");

/** T350 · 行内回复在聊天不归对话席的阶段被拒时给人看的话（两端按钮置灰时也用这一句）。 */
export const TASK_REPLY_PHASE_MESSAGE = "Replies to task results are available when the project is in the MAINTAIN phase.";

/** T92 · 决策卡计数的分桶键。**只此一处拼**：注册侧与读取侧各拼一份的话，两边稍有出入
 *  就会永远数到不同的桶，而"这一轮没弹过卡"恰好是它的静默失败形态。 */
function askSeatKey(projectId: string, seat: "engine" | "chat"): string {
  return `${projectId}:${seat}`;
}

const TYPING_TTL_MS = 5_000;
/**
 * cron job 更新的同批合并窗口：这么长的静默后把攒下的批冲刷成一条（去抖 —— 每来一次重置计时）。
 *
 * T61 定的是 800ms；T141 改成 **2s**：现场量下来，人在 UI 上逐个拖拽/启停的手速是
 * **0.82s / 1.46s / 0.87s / 1.00s** 一次，正好骑在 800ms 上下 —— 于是同一串操作被切成一行一个
 * jobId。验收原文写「≤1s」，但 800ms 本来就 ≤1s，而 1.46s 那种间隔任何 ≤1s 的窗口都合不上；
 * 就此问过 Ethan，他拍板放到 2s（代价：单次修改那行日志最晚 2 秒才出现）。
 * `STUDIO_CRON_BATCH_MS` 是冒烟注入缝（要秒级以下才好复跑），生产不设。
 */
export const CRON_UPDATE_BATCH_MS = Number(process.env["STUDIO_CRON_BATCH_MS"]) > 0
  ? Number(process.env["STUDIO_CRON_BATCH_MS"])
  : 2_000;

/** 一次 cron 更新里**用户真正能改**的字段。派生字段（`updatedAt` / `nextRunAt` / `createdBy*`）
 *  不在其列 —— 它们每次都变，写进 diff 等于每行都印一遍全字段表，键名就没有信息量了。 */
const CRON_DIFF_KEYS = ["title", "prompt", "schedule", "note", "enabled"] as const;
/**
 * T181 · **一次 cron 变更实质不实质 —— 级别的唯一判据**（`cron jobs updated` 与
 * `withdrew a queued instance` 共用同一份，不许两处各拍各的）。
 *
 * 实质 = 会改变「这条任务下次做什么 / 什么时候做 / 还做不做 / 叫什么」。
 * 纯 `note`（备注）与**空变更**不是：它们改不了那条任务的任何行为，逐条占默认通道只是噪音。
 * 实测依据（24h 窗口，AUDIT `2edbc1b4`）：58 个 job 条目里 `note` 39 / 空 8 / `prompt` 5 /
 * `schedule+title` 4 / `enabled` 2 —— **实质变更只有 11 个**，其余 47 个是纯备注或空。
 * （`title` 在实测数据里从未单独出现，恒与 `schedule` 同行，故收不收它对降噪比例没有影响；
 *   收它是因为改名同样是运维看得见的变更，与"改备注"不是一回事。）
 *
 * 这一段刻意写成**具名判据**而不是在两个调用点各写一个 `includes`：本 item 的元根因就是
 * 「级别是调用点当场拍的字面量、没有一处能回答它为什么是 INFO」（断连族的 `causeLogLevel`
 * 是仓内现成的正确形状）。有了这一份，两处的级别才有同一个可被守卫钉住的来源。
 */
const CRON_SUBSTANTIVE_KEYS: ReadonlySet<string> = new Set(["title", "prompt", "schedule", "enabled"]);
export function cronChangeIsSubstantive(changedKeys: Iterable<string>): boolean {
  for (const k of changedKeys) if (CRON_SUBSTANTIVE_KEYS.has(k)) return true;
  return false;
}
const CLIENT_QUEUE_STATUSES = new Set(["pending", "cancelled", "archived"]);

export interface QueueActor {
  id: string;
  name: string;
  /** Requirement Clerk keeps the synthetic `createdBy=chat` while retaining the real submitter separately. */
  submitterId?: string | null;
  /** 这次写入是这位真人**亲手**做的（本人在 UI 上操作 / 起这一轮的就是他）：内容变了就把它记到 `authored_by` 上（云浏览器准入只认那一格，
   *  db.ts 迁移处）。缺省 = 没人担保（AI 入口替「项目里最后发言的人」写的、外部同步来的）。 */
  authoredBy?: string;
}

export type QueueWriteResult =
  | { ok: true; item?: QueueItem; items?: QueueItem[]; created?: boolean }
  | { ok: false; code: "no_project" | "no_item" | "bad_request" | "too_long" | "bad_status" | "item_running" | "sweep_incomplete"; message: string };
const MAIN_RESTART_FAILURE_STAGES = new Set<MainRestartEvent["stage"]>([
  "engine_build_failed",
  "studio_build_failed",
  "marker_failed",
  "engine_restart_failed",
  "studio_restart_failed",
]);

/**
 * 摘要里指路用的 err.log 路径。
 *
 * **优先取 pm2 注入的真实路径**（grade #1 / R6 反例）：写死一个常量的话，
 * 改了 `ecosystem.config.cjs` 的 `error_file` 之后摘要会**指到一个不存在的文件**，
 * 而任何「seeAlso 字段在不在」的检查都毫无察觉 —— 那正是「判据比它自己那句话少一层」。
 * 兜底值与 ecosystem 里那一行由静态探针对账。
 */
export const ERR_LOG_FALLBACK = "client/server/data/pm2-err.log";
const ERR_LOG_PATH = process.env["pm_err_log_path"] ?? ERR_LOG_FALLBACK;

/**
 * 一条断连记录的**完整**字段集（grade #2 / R1）。
 *
 * 写成接口而不是 `Record<string, unknown>`：判据说的是「**任取一条**断连记录，
 * 都能唯一对回是哪一台客户端的哪一次连接，以及我们最后听到它说的是什么」——
 * 那就不能有哪条路径少带几格。缺一格 = 编译错误，比任何 grep 都硬。
 */
interface DisconnectRecord {
  /** 这一次连接的 id。**握手时就生成**，鉴权拒绝那条路也有。 */
  connId: string;
  clientId: string;
  platform: string;
  /** 鉴权拒绝时没有身份 —— 但字段仍然在，值是 undefined 而不是"这一列不存在"。 */
  user: string | undefined;
  cause: WsCloseCause;
  code: number;
  reason: string | undefined;
  lifetimeMs: number;
  /** 从没有过入站时为 null（不是 0 —— 0 会读成"刚刚还听到过"）。 */
  sinceSeenMs: number | null;
  lastInboundType: string | null;
  /** 客户端应用层 ping 的累计条数（T136）。`0` = 这条连接**从建立起就没在发心跳**。 */
  clientPings: number;
  /** 最后一次客户端 ping 距断开多久；`null` = 一次都没发过（与 `clientPings: 0` 互证）。 */
  lastClientPingAgoMs: number | null;
  /** 从建立到断开客户端总共发来过多少入站帧（grade#1 R2）——与 ping 计数一起，
   *  才分得开「只说过一句 sub」和「说了很多句、最后一句是 sub」。 */
  inboundFrames: number;
  lastInboundAgoMs: number | null;
  background: boolean;
  /** `server_default` 明示这条连接从未报告过 AppState，不能据 false 宣称“已证实前台”。 */
  backgroundSource: "server_default" | "client_report";
  /** 从最后一份客户端 AppState 报告到断连；从未报告必须为 null。 */
  backgroundReportAgeMs: number | null;
  // ── 订阅面归因（T188）——「这是哪个 surface 的连接」 ─────────────────────────
  // 事故原文（2026-08-27，6 条 heartbeat_kill_after_life）：`lastInboundType:"sub"` 答得出
  // "最后一帧是 sub"，答不出 sub 到哪 —— 分不清"某 surface 缺 ping 循环"与"浏览器冻结标签页"。
  // 订阅面在产生点一直在手（`ctx.subs` 在 close 路径刚被用于 leaveRoom 清理），只是从没进过
  // 这张表。写进**类型**而不是打印点拼字段：这张表的设计就是"少一格就编译不过"（T136），
  // 鉴权拒绝那条组装路也被同一约束逼着如实交代（0 / null，而不是这一列不存在）。
  /** 断开时订着几个房间。`0` = 从没 sub 成功过（与 `lastSubTarget:null` 互证）。 */
  subCount: number;
  /** 订阅集摘要（排序、封顶）；空集为 null 而不是空串 —— null 才读得出"什么都没订"。 */
  subs: string | null;
  /** 最后一次 **sub 成功**的目标房间（项目 id / `staff:<id>`）；从没 sub 过为 null。
   *  与 `lastInboundType:"sub"` 配对：那格说"最后一帧是 sub"，这格说"sub 到哪"。 */
  lastSubTarget: string | null;
  left: number;
}

/** 订阅集的单行摘要：排序保证跨晚可 grep 对比，封顶防某端异常订几百个房间把日志行撑爆。 */
export function subsSummary(subs: ReadonlySet<string>, cap = 8): string | null {
  if (subs.size === 0) return null;
  const sorted = [...subs].sort();
  return sorted.length <= cap ? sorted.join(",") : `${sorted.slice(0, cap).join(",")}+${sorted.length - cap}`;
}

interface ClientCtx {
  user: User;
  subs: Set<string>;
  /** 2026-11-14 · 上一次发给这条连接的 `asks` 整表的签名（卡 id 按序拼接）。null = 还没发过。没变就不重发。 */
  asksSig: string | null;
  /** 上一次发给这条连接的插件整份（`auth.ok.plugins` / `plugins` 帧）的 JSON。没变就不重发。 */
  pluginsSig: string;
  /** 2026-09-12 · `subs` 里带 `follow:true` 订上的那些（席位房对上一个项目的**跟随订阅**）：房间帧照常下发（广播只看 subs），
   *  但 **presence 不算它**——人坐在席位房，不该出现在项目房的「谁在线」里。普通 `sub` 同一间房会把跟随位换回普通订阅。 */
  follows: Set<string>;
  connectedAt: number;
  /** 最近一次生命迹象（协议 pong 或**任意入站帧**）——见 ws-liveness.ts */
  lastSeenAt: number;
  lastPingAt: number;
  /** 这条是服务端心跳判死 terminate 的 / 优雅关停主动 close 的 —— 断连日志的归因 */
  killedByHeartbeat: boolean;
  serverInitiated: boolean;
  /** T229 · 这条连接握手用的会话票 —— 登出删票时要能按票找到它把它踢掉（票作废必须传到仍在线的连接）。 */
  token: string | null;
  /** 2026-10-30 自节点 review · 已被踢（登出 / 删人 / 改角色 / 重置密码）：close 握手完成前对端仍能发帧（ws 在 CLOSING 照样 emit message），
   *  这一位一置，入站帧一律丢 —— 否则缓存的 `ctx.user`（旧角色、已删的 id）还能再干 30 s。 */
  revoked: boolean;
  // ── 身份列（rubric R1）——「这是哪一台客户端的哪一次连接」 ──────────────────
  /** 这一次连接的 id。**接入 / 断开两类记录共用它** —— 少了它，一次连接的生与死对不上。 */
  connId: string;
  /** 客户端实例 id，**由客户端给**且跨重连不变（断连时现编一个等于没有）。 */
  clientId: string;
  /** 客户端平台（web / ios / android / unspecified）。 */
  platform: string;
  /** 握手 URL 带了 `queue=slim`：这条连接收队列的瘦形状（见 queue-wire.ts）。没带的是还不认识它的客户端，收旧形状。 */
  queueSlim: boolean;
  /** 握手 URL 带了 `z=deflate`：大帧压成二进制消息发给这条连接（见 ws-frame-z.ts）。没带的只收文本帧。 */
  frameZ: boolean;
  // ── 「最后听到它说的是什么」（rubric R1）───────────────────────────────────
  /** 曾经收到过任何入站生命迹象 —— **三类归因里"从没出过声"那一类靠它**（不是靠时间戳相等）。 */
  everSeen: boolean;
  /** 最后一次入站的是什么（协议 `pong` 或帧的 `t`）；`null` = 一次都没有过。 */
  lastInboundType: string | null;
  /** 最后一次 sub 成功的目标房间（T188）。与 `lastInboundType` 同刻记，但只在 sub **被接受**
   *  时写 —— 订一个不存在的项目被拒，不算订阅面。 */
  lastSubTarget: string | null;
  lastInboundAt: number | null;
  /** 客户端应用层 ping 的累计条数与最后一次时刻（T136；见 ws-identity.ts markInbound）。 */
  clientPings: number;
  lastClientPingAt: number | null;
  /** 入站帧总数（T136 grade#1 R2）。 */
  inboundFrames: number;
  /** 客户端**自己声明**的前后台状态 —— 判死的第二个输入（rubric R3）。 */
  background: boolean;
  backgroundSource: "server_default" | "client_report";
  backgroundReportedAt: number | null;
  backgroundSeq: number | null;
}

interface LateDeps {
  sessions: ProjectSessionManager;
  orchestrator: AutoRunOrchestrator;
  assistant: ChatAssistant;
  engineChat: EngineChatRouter;
  /** 静默持有队列（两条聊天路由共用的同一个实例）—— chatPending 的 held 清单直接读它。 */
  held: HeldQueue;
  devicePreview: DevicePreviewManager;
  webPreview: WebPreviewManager;
  /** 远程协助：进房快照里的主机表、急停。可选 —— 冒烟的 init 桩不给 ⇒ 空表、急停不停远程任务。 */
  remoteAssist?: Pick<RemoteAssistManager, "hostsOf" | "emergencyStop">;
  meeting: MeetingPipeline;
  cron: CronScheduler;
  /** 定时任务独立席位（2026-09-01）：到点即起一次性 CLI 轮，与主 chat 并行、上下文隔离。 */
  cronSeat: CronSeat;
  /** T109 面A：staff 席位编队（双入口路由 + 管理帧 + staff 帧组装）。 */
  staff: StaffManager;
  /** T313 写道判定口子（studio.ts 的 laneBlock）：持有回执据此认占道者（lane-notice.ts）。可选 —— 冒烟的 init 桩不给 ⇒ 只认 Auto-Run。 */
  laneBlockOf?: (projectId: string) => LaneBlock | null;
  /** 一位成员自己的插件整份（Mail、iPhone；plugins.ts `pluginsFor`）。可选 —— 冒烟的 init 桩不给 ⇒ `{}`。 */
  pluginsOf?: (userId: string) => PluginsInfo;
}

/** cron 写入的执行者。`via` 只进日志，用来分辨这条是人在 UI 里点的还是 AI 自助建的。 */
export interface CronActor {
  id: string;
  name: string;
  via?: "ui" | "ai";
  /** 同 `QueueActor.authoredBy`：这次写入是这位真人亲手做的，或是他起的这一轮里 AI 替他写的（`/internal/cron` 经 `vouchedActor`）。
   *  缺省 = 没人担保 ⇒ 这条任务到点起的轮没有发起人（不开任何人的云浏览器）。 */
  authoredBy?: string;
}

export type CronWriteResult = { ok: true; job: CronJob } | { ok: false; code: string; message: string };

/** T246 · 语音 usage 幂等键：每通话记住的 responseId 上限 / 没送 final 的通话多久后扫掉（网关会话硬限 25 分钟）。 */
const VOICE_USAGE_IDS_MAX = 512;
const VOICE_USAGE_CALL_TTL_MS = 60 * 60_000;
/** 2026-09-13 · 回帧多三格（本周通话秒数 / 上限 / 重置时刻）；老平台不给 week 时缺席。 */
type VoiceBudgetWire = { spentUsd: number; limitUsd: number; exceeded: boolean; callSec?: number; callLimitSec?: number; resetsAt?: number };
/** 每通话的幂等状态：已记过的 responseId、还在飞的 charge（重复帧等它落定后原样回）、上一次落定的预算快照；
 *  2026-09-13 · 通话秒数记账的水位：`lastElapsedSec` = 客户端上一帧报的累计秒数（新客户端），`lastTickAt` = 上一帧到达时刻（老客户端按到达间隔估）。 */
interface VoiceUsageSeen {
  ids: Set<string>;
  inflight: Map<string, Promise<VoiceBudgetWire>>;
  budget: VoiceBudgetWire | null;
  at: number;
  lastElapsedSec: number;
  lastTickAt: number;
}

/**
 * A2-2 · hub 收客户端帧的单帧上限（`ws` 缺省 100 MiB）。客户端帧都是文本类（chat.send / queue / note / cron …），附件走 HTTP 上传；
 * 4 MiB 装得下贴进来的几 MB 长日志。超了 `ws` 回 1009、只断这一条。
 */
export const HUB_WS_MAX_PAYLOAD = 4 * 1024 * 1024;

export class Hub {
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: HUB_WS_MAX_PAYLOAD });
  private clients = new Map<WebSocket, ClientCtx>();
  private typing = new Map<string, Map<string, number>>(); // projectId → userId → lastTypingAt
  /** 连接生命周期的聚合账本（每 60 分钟一条摘要，见 `emitDigest`；T101 由 10 分钟加宽）。 */
  private digest = new ConnDigest();
  /** T61 · cron job 更新的同批合并：批量改（拖拽重排、批量启停）逐 job 一条 ⇒ 合成一条 N jobs。
   *  `CRON_UPDATE_BATCH_MS` 内的连发累进同一批，静默期到点冲刷一条。
   *  T141 · 批里同时攒**每个 job 改了哪些字段**（键名，不带值）—— 从前这条日志只有 id，
   *  看见一串 id 也不知道那次到底动了什么。`jobIds` 逐次 push（同一 job 改两次就出现两次，
   *  `count` 因此等于**真实更新次数**）；`changed` 按 job 归并键名。 */
  private cronUpdateBatch: {
    jobIds: string[];
    changed: Map<string, Set<string>>;
    projectId: string | null;
    timer: NodeJS.Timeout | null;
  } = { jobIds: [], changed: new Map(), projectId: null, timer: null };
  /** T55 折叠账：连续静默（零连接事件且零 WARN/ERROR）的窗口数，下一条摘要带出后清零。 */
  private quietWindows = 0;
  /** T228 · 当前摘要窗的起点（计时器每拍重置）：关停冲刷时 `windowMs` 报本窗实际经过时长，不冒充整窗。 */
  private digestWindowStartedAt = Date.now();
  /** 每项目单调消息时钟：同一毫秒内的多条消息按到达顺序 +1ms 递增，
   *  否则 (created_at, 随机id) 排序会让同毫秒消息顺序随机（连发/多人同时发言）。 */
  private lastMsgAt = new Map<string, number>();
  /** T92 · `<projectId>:<seat>` → 那一席至今叫人来做过几次决定（见 `onAsk`）。
   *  **单调**：作答、撤回、回收都不减。回合起点记基线、收尾比大小 = "我这一轮期间出现过卡片吗"。
   *  **按席位分桶而不是按项目**（grade #1 判红的那处）：项目级地数会把同项目里另一条路的卡
   *  算进自己头上 —— 会议归档那两轮是服务端自发的（背后没有 CLI 轮），它一弹卡，正在跑的
   *  cron 例行轮就会误判成"我这一轮弹过卡"，于是本该静默的完成推送照样发出去。 */
  private asksRaised = new Map<string, number>();
  private phaseCache = new Map<string, { phase?: string; at: number }>();
  /** phaseOf 后台重读去重：同一项目同时只挂一个 parseProjectSteps。 */
  private phaseRefreshing = new Set<string>();
  /** 卡发布时记录历史消息的归属页和提问席位。作答时原轮可能已经结束。 */
  private askPlacements = new Map<string, { room: string; seat: AskSeat }>();
  /** 对话席**本轮**的锚定页（cron 任务轮起轮时钉任务页；人声轮不设）。轮收尾/并入人声即清，
   *  清空后输出口回落最近人声页——「cron 轮的产出别混进人正在聊的页」只靠这一格成立。 */
  private chatTurnRoom = new Map<string, string>();
  /** T350 · 对话席此刻这一轮答的是任务 Logs 里哪一行下面的回复（项目 → 行的消息 id）。与 `chatTurnRoom` 同生同灭：
   *  有它时，对话席这一轮落进任务房的每条消息都盖 `meta.logReply`，两端把它们挂在那一行下面。 */
  private chatTurnThread = new Map<string, string>();
  private late!: LateDeps;
  /** null = 节点形态（`cfg.node`）：没有可用的重启流水（容器由 compose / 更新器管），service.restart 回 `restart_unsupported`。 */
  private mainRestarter: MainProjectRestarter | null;
  private mainRestartInfo: MainServiceRestartInfo = { state: "idle", stage: "idle" };
  /** T157 · 自更新状态（实例级；auth.ok 携带 + 变化时全连接广播）。母舰 = idle + dev 版本。 */
  private hostUpdateInfo: HostUpdateInfo | null = null;
  /** 2026-11-14 · 挂起卡集合变了、整表重算已排进微任务（同一轮里的连环增删只算一次）。 */
  private asksFeedQueued = false;
  /** 2026-11-14 · run / 队列变化触发的项目名册重发（≤ PROJECTS_REFRESH_MS 合并）。unref，关停时清掉。 */
  private projectsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** 关停已开始：合并计时器与微任务都不再发帧。 */
  private closing = false;
  readonly steps: StepsWatcher;

  constructor(
    private cfg: StudioConfig,
    private db: StudioDb,
    private registry: ProjectRegistry,
    private asks: AskRegistry,
    private auth: AuthService,
    private phase: PhaseManager,
    private push: {
      notifyProject(projectId: string, note: PushNote): void;
      /** 按人投递（人类 @ 成员）——项目广播之外的第二条扇出面，见 handleChatSend。 */
      notifyUsers(userIds: readonly string[], projectId: string, note: PushNote): void;
      /** T156 · 只推给提问的那几个人（chat 轮引出的 ask 卡）。认不出 ⇒ 回全员，
       *  静音语义不变 —— 三条口径都在 main.ts 那一个漏斗里，这里只管把 id 递进去。 */
      notifyAskers(userIds: readonly string[], projectId: string, note: PushNote): void;
      /** 决议 38 · 显式受众（registerLocal `audience`）：可见 ∩ 非静音，**不回落全员**（一个都不剩 ⇒ 不推）。 */
      notifyAudience(userIds: readonly string[], projectId: string, note: PushNote): void;
      /** 2026-08-26 Meng 拍板 · app 图标 badge = 该用户可见的、还挂着 ask 卡的房间数。
       *  ask 集合每变一次（新卡/作答/撤回/回收/清扫）就喊一次 —— 全员重算、纯 badge
       *  静默推送同步（实现与口径在 main.ts 装配点 + push.ts buildBadgeSyncPayload）。 */
      syncAskBadges(): void;
    },
    /** 系统播报的翻译出口（英文正文 → 操作者 Output Lang；mock 引擎下确定性伪翻译） */
    private translator: Translator,
  ) {
    // **隔离实例的安全闸**（`STUDIO_MAIN_RESTART=dry`；不设 ⇒ 生产行为一字不变）。
    // 冒烟实例的 `repoRoot` 就是**真仓库**，让这条流水跑下去会 `pm2 restart genkiai-memory`
    // ——真把生产重启了。写这条之前实测撞到过：非 owner 那一格因为拿到 200 而真的开了一次 build。
    //
    // 做成 dry-run 而不是"直接拒绝"是刻意的：拒绝只能证明"调用发生过"，
    // dry-run 让**整条状态机真的跑一遍**（同一个类、同一把 busy 锁、同一串 `serviceRestart`
    // 进度帧），只是把三条命令、QA marker、自杀重启换成空操作 —— 于是"切换复用了那条流水"
    // 这句话是被观测出来的，不是被推断出来的。
    // `off` 是**兼容别名**（review #1）：这道闸最初叫 `off`，PLAN/STATUS 与几条提交说明里
    // 都写着那个值。提交说明改不了 —— 而照旧文档设 `off` 的后果不是"闸没开"，是**真的
    // `pm2 restart genkiai-memory`**，正是这道闸存在的理由。所以两个值都收。
    const restartMode = process.env["STUDIO_MAIN_RESTART"];
    const dryRestart = restartMode === "dry" || restartMode === "off";
    // 2026-10-30 自节点 review · 节点形态在 dry 之前判：cfg.hostLayout 为空会落进母舰的 full 形态（源码 build + 引擎 CLI 自更新 +
    // `pm2 restart`），容器里没有 pm2、镜像里的源码也不该现场重 build —— 重启只认管理页的「更新」（compose 更新器）
    this.mainRestarter = cfg.node
      ? null
      : dryRestart
        ? new MainProjectRestarter(
            cfg.repoRoot,
            async () => ({ ok: true, tail: "" }),
            () => {},
            { write: () => {}, clear: () => {} },
          )
        : cfg.hostLayout
          ? // T157 · 租户机（release 形态）：自更新已在并行目录 build 好并切了软链，这里只重启自己
            new MainProjectRestarter(cfg.repoRoot, undefined, undefined, undefined, "release")
          : // 母舰（full 形态）：Restart services 顺带做引擎 CLI 自更新 —— 租户机那份在 root 助手 genkiai-engine-cli-update
            new MainProjectRestarter(cfg.repoRoot, undefined, undefined, undefined, "full", updateEngineClis);
    this.steps = new StepsWatcher((projectId, steps) => {
      this.phaseCache.set(projectId, { phase: steps.phase, at: Date.now() });
      this.sendStepsToRoom(projectId, steps);
      this.broadcastProjects();
    });
    setInterval(() => this.heartbeat(), WS_TICK_MS).unref();
    setInterval(() => this.emitDigest(), DIGEST_WINDOW_MS).unref();
    setInterval(() => this.sweepTyping(), 2_000).unref();
    setInterval(() => this.sweepStaleSubscriptions(), 60_000).unref();
  }

  /**
   * T182 · **连接路径上的 late 依赖必须指名道姓地失败**（AUDIT `d1b216e1`）。
   *
   * `late` 声明是 `private late!: LateDeps` —— 定值断言等于对 TS 说"别管，它一定被赋过"，
   * 于是「忘了 `init()`」在**编译期完全不可见**；而 `c7b260f1` 把 `ensureAide` 放进了 WS 连接
   * 路径之后，任何直构 Hub 却没 init 的调用方（本仓十余条冒烟就是这么写的）都会在握手那一刻
   * 拿到一句**裸的** `TypeError: Cannot read properties of undefined (reading 'staff')` ——
   * 它既不说是哪个依赖、也不说该去调 `init()`，三条守卫因此结构性崩了两天没人看懂。
   *
   * 这里只做一件事：把那句裸 TypeError 换成说得出话的错误。
   * **刻意不写成 `this.late?.staff?.ensureAide?.()`** —— 静默降级会把"生产上真忘了 init"
   * 从当场炸变成静默半残（Aide 没建、staffs 空着，而没有任何人知道），比现在更坏。
   */
  private lateDep<K extends keyof LateDeps>(k: K): LateDeps[K] {
    const dep = (this.late as LateDeps | undefined)?.[k];
    if (dep === undefined || dep === null) {
      throw new Error(
        `Hub late dependency "${String(k)}" is missing — Hub.init() was never called, or was called with a partial LateDeps. `
        + "The WS connect path needs it; smokes should build late deps with scripts/lib/hub-stubs.mjs.",
      );
    }
    return dep;
  }

  init(late: LateDeps): void {
    this.late = late;
    // 2026-11-14 · `asks` 整表的不变量：挂起卡集合的任何增删（新卡 / 作答 / 撤回 / 孤儿回收 / 控制面丢失 / 项目清扫，
    // 以及作答时 claim 摘卡而答案还没投出去的那段）都经 AskRegistry 的账本喊到这里。onAsk / onAskAnswered 里的
    // broadcastProjects 已经同步刷过一遍；这一路是兜底，签名没变就什么都不发。
    this.asks.onPendingChanged(() => this.queueAsksFeed());
    this.asks.bind(
      {
        onAsk: (ask, seat, audience) => this.onAsk(ask, seat, audience),
        onAnswered: (projectId, askId, answer, byName, byId) => this.onAskAnswered(projectId, askId, answer, byName, byId),
        onWithdrawn: (ask, notice) => this.onAskWithdrawn(ask, notice),
      },
      // ask 的聊天下界取**单调化时间轴**高水位（与 chat-cut 同款配方）：密集消息会把
      // 消息时间戳推到墙钟之前，注册时刻的 Date.now() 会把提问前的消息漏成"提问之后"
      (projectId) => Math.max(Date.now(), this.lastMsgAt.get(projectId) ?? 0),
      // 作答时复查"**还是那一轮**在等这个答案吗" —— 绑轮身份而不是"项目有没有轮在跑"
      // （review #1 major：后者会让新起的一轮把旧的孤儿 ask 重新判成可投递）
      (projectId) => this.late.sessions.liveEngineTurnToken(projectId),
      // 3-2（D24）· 卡所经的机器还在 D16 窗口里（reconnecting）⇒ 回收器不判它孤儿：席位在工作机上照跑、卡攒着等重连；
      // 窗口到点转 lost 的那一刻由 controlPlaneLost 按「工作机失去控制面」撤，不是这里按「轮已死」撤
      (machine) => machineState(machine).state === "reconnecting",
    );
  }

  // ── 连接生命周期 ───────────────────────────────────────────────────────

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      // **connId 在鉴权之前就定下来**（grade #2 / R1 反例）：鉴权拒绝同样是一次连接的
      // 生与死，它此前记的是 `connId: null` —— 那条记录对不回任何一次连接。
      const connId = newId("conn");
      const upgradeAt = Date.now();
      const ident = parseClientIdentity(req.url);
      const user = this.auth.authenticate(req);
      if (!user) {
        ws.send(encodeFrame({ t: "auth.err", message: "Session expired. Please sign in again." }));
        // **这一条必须就地记**（review #4）：下面那个 `ws.on("close")` 日志装在 `return` 之后，
        // 所以鉴权拒绝这条路**一个字都不会落**——而 `wsCloseCause` 偏偏为它留了 `auth` 一格，
        // 冒烟也在测那格映射：一个只存在于纯函数里、生产永远走不到的归因。
        // 更要紧的是它正是这套断连日志当初要查的症状之一：**会话过期 → 客户端反复重连**，
        // 在服务端看来此前是完全静默的（连接根本没进 clients，也没有 ctx 可用）。
        // 鉴权拒绝没有 ctx，身份只能取 URL 上那一份；仍然进摘要（否则"会话过期反复重连"
        // 这个症状在摘要里看不见）。
        this.recordDisconnect({
          connId,
          clientId: ident.clientId,
          platform: ident.platform,
          user: undefined,
          cause: "auth",
          code: 4401,
          reason: "unauthorized",
          lifetimeMs: Date.now() - upgradeAt,
          // 握手就被拒，**从来没有过入站** —— 显式 null，与"曾经听到过"分得开
          sinceSeenMs: null,
          lastInboundType: null,
          clientPings: 0,
          lastClientPingAgoMs: null,
          inboundFrames: 0,
          lastInboundAgoMs: null,
          background: false,
          backgroundSource: "server_default",
          backgroundReportAgeMs: null,
          // T188 · 没进过 clients 就没有订阅面 —— 如实 0/null，但**这一列在**（同一类型约束）
          subCount: 0,
          subs: null,
          lastSubTarget: null,
          left: this.clients.size,
        });
        ws.close(4401, "unauthorized");
        return;
      }
      // 席位按请求人自己的时区报时（requester-time.ts）：客户端每次连上都报本机时区，变了才写库，最后连上的设备为准
      const tz = timeZoneFromUrl(req.url);
      if (tz && tz !== user.tz) {
        this.db.setUserTz(user.id, tz);
        user.tz = tz;
      }
      const now = Date.now();
      const ctx: ClientCtx = {
        user,
        subs: new Set(),
        asksSig: null,
        pluginsSig: "",
        follows: new Set(),
        lastSubTarget: null,
        connectedAt: now,
        // `lastSeenAt` 由 freshInboundState 一并给出（review#1 F4：入站账的初值只有一处定义）
        lastPingAt: now,
        killedByHeartbeat: false,
        serverInitiated: false,
        // 桩世界（T182）：冒烟给的 auth 桩常只有 authenticate —— 取不到票就记 null（生产 AuthService 必有）
        token: this.auth.tokenFromRequest?.(req) ?? null,
        revoked: false,
        connId,
        clientId: ident.clientId,
        platform: ident.platform,
        queueSlim: parseQueueSlim(req.url),
        frameZ: parseFrameZ(req.url),
        ...freshInboundState(now),
        background: false,
        backgroundSource: "server_default",
        backgroundReportedAt: null,
        backgroundSeq: null,
      };
      this.clients.set(ws, ctx);
      const teams = this.assembleTeams(user);
      ws.on("pong", () => markInbound(ctx, "pong"));
      ws.on("message", (data) => {
        // 任意入站帧都算生命迹象：客户端每 25s 发一帧应用层 ping，
        // 一条正在说话的连接不该因为"协议 pong 没回来"被判死
        const frame = decodeFrame<C2S>(typeof data === "string" ? data : data.toString());
        // **帧类型要进 lastInboundType**，所以先 decode 再记 —— 但 decode 失败也算生命迹象
        // （对端确实发了字节过来），此时记成 `unparsed`，而不是当作没收到。
        markInbound(ctx, frame ? frame.t : "unparsed");
        if (frame) {
          try {
            this.onFrame(ws, ctx, frame);
          } catch (err) {
            // **带 connId**（grade #4 / R1）：连接路径上的任何一行都要归得到那条连接 ——
            // 一条没有 connId 的异常，事后同样对不回"是哪一台客户端在哪一次连接里出的错"。
            log.error("帧处理异常", { connId: ctx.connId, t: frame.t, err: err instanceof Error ? err.message : String(err) });
            this.sendTo(ws, { t: "err", code: "internal", message: "Server error recorded." });
          }
        }
      });
      ws.on("close", (code, reasonBuf) => {
        // T188 · 先留档再清理：下一行 leaveRoom 会把 `ctx.subs` 逐个删空 —— 从前订阅面
        // 就是在这里被"清完就丢"的，断连记录组装时已无从取。
        const subsAtClose = new Set(ctx.subs);
        for (const projectId of ctx.subs) this.leaveRoom(ws, ctx, projectId);
        this.clients.delete(ws);
        const at = Date.now();
        // 断连一个字都不记 = 事后没法区分"客户端网络抖了自己放弃"和"服务端心跳误杀"
        //
        // **一次 terminate 只留这一条**（rubric R4）：此前心跳分支还会先打一条
        // `log.warn("心跳判死")`，与这一条相隔 1ms、载荷同源，24h 内 110:110 完全配对 ——
        // 纯重复记账。判死这个事实现在活在下面的 `cause` 里（两类误杀各有其值）。
        const cause = wsCloseCause({
          code,
          killedByHeartbeat: ctx.killedByHeartbeat,
          serverInitiated: ctx.serverInitiated,
          everSeen: ctx.everSeen,
        });
        const rec: DisconnectRecord = {
          connId: ctx.connId,
          clientId: ctx.clientId,
          platform: ctx.platform,
          user: ctx.user.name,
          cause,
          code,
          reason: String(reasonBuf ?? "").slice(0, 80) || undefined,
          lifetimeMs: at - ctx.connectedAt,
          sinceSeenMs: at - ctx.lastSeenAt,
          // **最后听到它说的是什么** —— `null` 就是"从建立到死一帧都没有"，
          // 那正是占判死 46.4% 的那一类，此前在日志里完全看不见。
          lastInboundType: ctx.lastInboundType,
          lastInboundAgoMs: ctx.lastInboundAt === null ? null : at - ctx.lastInboundAt,
          // **这条连接到底有没有在发心跳**（T136）——`lastInboundType` 只答得出"最后听到的是
          // 什么"，区分不了「从没发过 ping」与「发过后停了」，而心跳判死那一类的定位全在这一步。
          clientPings: ctx.clientPings,
          lastClientPingAgoMs: ctx.lastClientPingAt === null ? null : at - ctx.lastClientPingAt,
          inboundFrames: ctx.inboundFrames,
          background: ctx.background,
          backgroundSource: ctx.backgroundSource,
          backgroundReportAgeMs: ctx.backgroundReportedAt === null ? null : at - ctx.backgroundReportedAt,
          // T188 · 订阅面：`ctx.subs` 上一行刚被 leaveRoom 逐房间清理过 —— 所以这三格取自
          // close 一进来先留档的 `subsAtClose`，不是清理后的空集。
          subCount: subsAtClose.size,
          subs: subsSummary(subsAtClose),
          lastSubTarget: ctx.lastSubTarget,
          left: this.clients.size,
        };
        this.recordDisconnect(rec);
      });
      ws.on("error", () => ws.close());
      // 化繁为简 P1 · 每个用户自动一个 Aide：首次连线幂等 ensure（存量用户下次连线补齐）。
      // 放在组装 auth.ok 之前，首帧就带上自己的 Aide。
      // 拆分 1-7：ensureAide async —— 库行在它第一个 await 之前同步落，所以不等它、下面的 auth.ok 首帧照样带上自己的 Assistant
      void this.lateDep("staff")
        .ensureAide(user)
        .catch((err: unknown) => log.warn("ensureAide failed", { userId: user.id, err: err instanceof Error ? err.message : String(err) }));
      // 这个人自己的插件（Mail、iPhone）：首帧带上，之后变了发 `plugins` 帧（broadcastPlugins）
      const plugins = this.pluginsOf(user.id);
      ctx.pluginsSig = JSON.stringify(plugins);
      this.sendTo(ws, {
        t: "auth.ok",
        // 第5轮 review F2：看自己的那份 user 带 `spaceAdmin`（seat-root 卡 `spaceAdminOnly` 的客户端置灰依据；闸仍在 ask.answer）
        user: { ...user, spaceAdmin: isSpaceAdmin(user, this.cfg, this.db) },
        projects: this.assembleProjects(user),
        askBadge: this.askBadgeFor(user),
        teams,
        connId,
        staffs: this.lateDep("staff").assembleStaffInfosFor(user.id),
        // T244 · voice = 平台语音面此刻可用（2026-09-08 起签发集中在平台：本机有没有 key 已经不重要）⇒ 席位房通话按钮可用
        capabilities: { internalTools: this.cfg.internalTools, voice: this.voiceCapable, dictation: this.dictationCapable, speech: this.speechCapable, voiceUsageReceipts: true },
        ...(this.hostUpdateInfo ? { hostUpdate: this.hostUpdateInfo } : {}),
        plugins,
      });
      // 2026-09-17 Ethan 拍板直改 · 共享域：auth.ok 紧接一帧 domains（实例级、按人裁剪；旧客户端按未知帧忽略）
      this.sendTo(ws, { t: "domains", domains: this.assembleDomains(user) });
      // 3-2 · 再紧接一帧工作机链路状态（实例级；之后每次转换 broadcastAgentLink 推一帧；旧客户端按未知帧忽略）
      this.sendTo(ws, { t: "agentLink", ...agentLinkInfo() });
      // 2026-11-14 · 再紧接一帧跨房间待答卡整表（空表也发：客户端据此知道「这条连接上的表已就位」；旧客户端按未知帧忽略）
      this.sendAsksFeed(ws, ctx);
      this.recordConnect(ctx, teams.length);
    });
  }

  /** 优雅关停：关全部客户端连接、WS server、Steps watcher。 */
  /**
   * T229 · **会话票作废要传到仍在线的连接**：`/api/auth/logout`（含 HUD 移除账号）删票后，持这张票握手的
   * 每条 WS 立刻收 `auth.err` 并以 4401 关闭 —— 与握手失败同一帧、同一 close 码，客户端走同一条
   * 「Session expired」终态，断连归因同为 `auth`（不置 serverInitiated，否则会记成 server_shutdown）。
   * 病灶（AUDIT `8e06a6eb`）：WS 此前只在握手验票，另一个标签页/窗口带着已删的票能继续经 WS 聊天，
   * 第一次走 HTTP 的动作（点图片附件取回）才撞 401，用户看到的是「只有图片坏」。返回踢掉的连接数。
   */
  revokeToken(token: string): number {
    let n = 0;
    for (const [ws, ctx] of this.clients) {
      if (ctx.token !== token) continue;
      n += 1;
      ctx.revoked = true;
      try {
        ws.send(encodeFrame({ t: "auth.err", message: "Session expired. Please sign in again." }));
      } catch {
        /* already closing */
      }
      try {
        ws.close(4401, "unauthorized");
      } catch {
        /* already closing */
      }
    }
    return n;
  }

  /**
   * T228 · 关停：关连接 → 等 1001 的 close 事件落定（有界）→ **冲刷本窗摘要**。
   * 病灶（AUDIT `516d81c7`）：`emitDigest` 从前只有计时器一个发射点，关停不冲刷 ⇒ SIGINT 前那个不完整窗口
   * （09-04 16:22Z–17:22Z：5 次 network_drop + 1 条 WARN）连同 `quietWindows` 折叠账随进程消失。
   * `ws.close(1001)` 的 close 事件是异步回调（`recordDisconnect` 在那里才入账），所以不能关完就同步 drain ——
   * 等它们落定（不响应的连接以 SHUTDOWN_CLOSE_SETTLE_MS 封顶，不拖关停 deadline）再冲。
   */
  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.projectsRefreshTimer) {
      clearTimeout(this.projectsRefreshTimer);
      this.projectsRefreshTimer = null;
    }
    this.asks.onPendingChanged(null);
    const closing: Promise<void>[] = [];
    for (const [ws, ctx] of this.clients) {
      ctx.serverInitiated = true;
      closing.push(new Promise<void>((resolve) => ws.once("close", () => resolve())));
      try {
        ws.close(1001, "server shutting down");
      } catch {
        /* already closing */
      }
    }
    this.steps.close();
    try {
      this.wss.close();
    } catch {
      /* noop */
    }
    await Promise.race([Promise.all(closing), new Promise<void>((r) => setTimeout(r, SHUTDOWN_CLOSE_SETTLE_MS).unref())]);
    this.emitDigest(true);
  }

  /** 昵称改动后同步在线连接的缓存身份 + 刷新相关房间 presence。 */
  refreshUserName(userId: string, name: string): void {
    const touched = new Set<string>();
    for (const ctx of this.clients.values()) {
      if (ctx.user.id !== userId) continue;
      ctx.user = { ...ctx.user, name };
      for (const p of ctx.subs) touched.add(p);
    }
    for (const projectId of touched) this.broadcastPresence(projectId);
  }

  /**
   * 2026-10-30 自节点 review · 账号变动之后作废**这个人**的在线连接（按人，不按票：relay 签入的连接没有票、同一人多张票）。
   * - `signout`：与 `revokeToken` 同一帧、同一 4401（客户端走「Session expired」终态）—— 删人、owner 重置密码、本人改密（其余设备）。
   * - `reauth`：只以 `ACCOUNT_CHANGED_CLOSE_CODE` 关 —— 客户端照常重连，握手重新认人，新 auth.ok 带新角色 / 新成员资格（改角色）。
   * 两种都当场置 `revoked`：close 握手完成前的入站帧不再按旧 `ctx.user` 处理。`exceptToken` = 持这张票的连接不动（本人改密留住这台）。
   * 回踢掉的条数与这些连接握手用的票（调用方拿去踢 `/ws/liveview` 上同票的 viewer）。
   */
  kickUser(userId: string, mode: "signout" | "reauth", opts: { exceptToken?: string | null } = {}): { closed: number; tokens: string[] } {
    let closed = 0;
    const tokens = new Set<string>();
    for (const [ws, ctx] of this.clients) {
      if (ctx.user.id !== userId || ctx.revoked) continue;
      if (opts.exceptToken && ctx.token === opts.exceptToken) continue;
      closed += 1;
      ctx.revoked = true;
      if (ctx.token) tokens.add(ctx.token);
      if (mode === "signout") {
        try {
          ws.send(encodeFrame({ t: "auth.err", message: "Session expired. Please sign in again." }));
        } catch {
          /* already closing */
        }
      }
      try {
        ws.close(mode === "signout" ? 4401 : ACCOUNT_CHANGED_CLOSE_CODE, mode === "signout" ? "unauthorized" : "account changed");
      } catch {
        /* already closing */
      }
    }
    if (closed) log.info("user connections kicked", { userId, mode, closed });
    return { closed, tokens: [...tokens] };
  }

  /** Output Lang 改动 ⇒ team 的语言构成跟着变了（`ProjectInfo.teamLangs`）：同项目其他人的
   *  「翻译」按钮要随之出现 / 消失。面板帧不再按读者语言本地化（2026-09-21 摘除自动翻译路），无需重发快照。 */
  refreshReaderLang(_userId: string): void {
    this.broadcastProjects();
  }

  /**
   * **接入的唯一出口**（grade #5 / R5 反例）：记账与打印在同一处。
   *
   * 此前 `this.digest.connect()` 与 `log.debug("客户端接入", …)` 是两条并列语句 ——
   * 删掉记账那一行，接入照常发生、连接摘要开始少算，而所有断言仍然全绿。
   * 与断连侧同一个形状、同一个解法。
   */
  private recordConnect(ctx: ClientCtx, teams: number): void {
    this.digest.connect(ctx.user.name, ctx.platform);
    log.debug("客户端接入", {
      connId: ctx.connId,
      clientId: ctx.clientId,
      platform: ctx.platform,
      user: ctx.user.name,
      teams,
      live: this.clients.size,
    });
  }

  /**
   * **断连的唯一出口**（grade #1 / R5 反例）：记账与打印在同一处。
   *
   * 参数是**一个完整的记录**而不是 `fields: Record<string, unknown>`（grade #2 / R1 反例）：
   * 松散的 `fields` 让鉴权拒绝那一条只带了 `connId: null`、没有 `lastInboundType` ——
   * 它同样是一条断连记录，却答不出「哪一次连接」「最后听到它说的是什么」，
   * 而守卫只盯着常规 close 那一块，照样全绿。现在少一格就编译不过。
   *
   * 此前 `this.digest.disconnect(...)` 与 `log.*("客户端断开", ...)` 是两条并列语句 ——
   * 删掉记账那一行，真实断连照常发生、摘要开始少算，而所有断言仍然全绿。
   * 现在两件事绑在一个函数里：想只打印不记账，得先把这个函数拆了。
   */
  private recordDisconnect(rec: DisconnectRecord): void {
    // T89 · background 一并交给摘要：心跳判死那张表要靠它区分「后台 / 已证实前台 / 从未报告」。
    // `backgroundSource` 原样传下去 —— 未报告的 `background: false` 是默认值不是观测值，
    // 由 `backgroundBucket()` 归到 `unreported` 档，绝不冒充前台。
    this.digest.disconnect(
      rec.cause,
      rec.user ?? "(unauthenticated)",
      rec.platform,
      { background: rec.background, source: rec.backgroundSource },
      // T231 · 寿命随账进摘要：下面那条明细可能被降 debug（后台 network_drop 整列），摘要是寿命分布唯一的归宿
      rec.lifetimeMs,
    );
    // 级别由**归因 + 现场**共同决定（`disconnectLogLevel`，T55 引入、T65 反转短命格）：
    // 「后台的 network_drop」**整列**降 debug——不论 lifetime（摘要的 byCause 已聚合其量，
    // 8/9 巡检实证 34/35 条噪音是后台短命 churn）。T72 再增加一个更窄的例外：后台 heartbeat
    // kill 只有 sinceSeenMs 命中 600s 预算后的闭区间 30s 才降 debug（8/10 的 22 条都在
    // 600491–609928ms）；79.615s never_seen 与任何前台收割仍留 warn。摘要在本函数第一行先记账，
    // 所以两类 debug 明细仍逐次进入 byCause。
    const level = disconnectLogLevel(rec);
    if (level === "warn") log.warn("客户端断开", { ...rec });
    else if (level === "info") log.info("客户端断开", { ...rec });
    else log.debug("客户端断开", { ...rec });
  }

  /**
   * 每 60 分钟一条连接摘要（rubric R5/R6；成条策略经 T55 改为**折叠**；窗宽经 T101
   * 由 10 分钟加宽——24h 87 条里 43 条微 churn 各占一行，对排查无信息量）。
   *
   * **静默窗口折叠，不是丢弃**（T55，Ethan 2026-08-07 拍板）：当年实测 222 条摘要里 94 条
   * （42%）是全零窗口。连续全零不逐条打，`quietWindows` 记着攒了几个，**下一条非静默
   * 摘要把它带出来**（`quietWindows: N` = 「前 N 个窗口静默」）。
   *
   * 为什么不是"空窗口一行不打"：B13/B15 那轮的判据要求「窗口内一次断连都没有」与
   * 「服务端挂了、没在记日志」在日志里分得开——摘要是当时唯一的存活心跳。
   * 折叠保住了这一条：`quietWindows: 6` 本身就在说「这 6 小时我一直在数，只是没事发生」。
   *
   * **静默的判据比"没有连接事件"更严**：本窗口的 WARN/ERROR 也必须为 0。否则一个
   * 「零连接事件但出了 5 条 WARN」的窗口会被吞掉，而那条摘要正是只读 out.log 的人
   * 唯一的 err.log 指路牌（R6）。`live` 不必单独判——它只随接入/断开变化，两者皆 0 即不变。
   */
  /** T61 · 把一次 cron job 更新计入当前批；`CRON_UPDATE_BATCH_MS` 静默后冲刷一条 `cron jobs
   *  updated {count, jobIds}`。跨项目的连发也各自累进（projectId 变了先冲上一批再开新批）。 */
  private noteCronJobUpdated(projectId: string, jobId: string, changedKeys: readonly string[]): void {
    // review#1 F1 · **先冲刷、再取 batch**：`flushCronUpdateBatch()` 会把 `this.cronUpdateBatch`
    // 换成一个新对象，而这里若在冲刷**之前**就把引用抓在手上，切项目后这一发会被推进那个
    // **已经脱钩**的旧对象里 —— 它的计时器到点时冲刷的是新对象（空的），于是**这一次更新
    // 从头到尾没进过任何一行日志**。真跑复现：A→B→A 序列里 `b1` 凭空消失。
    // 这个形状自 T61 就在，只是本 item 的判据（R1「合并不得丢事件」）第一次把它照出来。
    if (this.cronUpdateBatch.projectId !== null && this.cronUpdateBatch.projectId !== projectId) {
      this.flushCronUpdateBatch();
    }
    const batch = this.cronUpdateBatch;
    batch.projectId = projectId;
    batch.jobIds.push(jobId);
    const keys = batch.changed.get(jobId) ?? new Set<string>();
    for (const k of changedKeys) keys.add(k);
    batch.changed.set(jobId, keys);
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => this.flushCronUpdateBatch(), CRON_UPDATE_BATCH_MS);
    batch.timer.unref();
  }

  private flushCronUpdateBatch(): void {
    const batch = this.cronUpdateBatch;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (batch.jobIds.length === 0) return;
    const jobIds = batch.jobIds;
    const projectId = batch.projectId;
    const changed = batch.changed;
    this.cronUpdateBatch = { jobIds: [], changed: new Map(), projectId: null, timer: null };
    // T181 · 级别按**本批有没有一个 job 真的被改了行为**定。批里混着实质与非实质时按实质算
    // （宁可多留一行，也不许把一次真变更藏进 debug）——降级只针对"整批都是备注/空改动"那种。
    // 发生量不丢：实质变更那几行仍在默认通道，纯备注的量随时可开 debug 数。
    const level = cronChangeIsSubstantive([...changed.values()].flatMap((keys) => [...keys])) ? log.info : log.debug;
    level("cron jobs updated", {
      projectId,
      count: jobIds.length,
      jobIds: jobIds.slice(0, 20),
      // 只印**键名**，不印值 —— prompt 正文绝不进日志（T141 验收明文）。
      // grade#1 R2 · **不截断**：判据要的是「对**每一个** job 给出本次变更的字段键名」，
      // 我原先照抄了 `jobIds` 那条 20 的打印上限，于是一批 25 个 job 时第 21 个往后的键名直接没了。
      // 两个字段的口径本就不同：`jobIds` 逐次 push（同 job 改两次出现两次，`count` 因此可核），
      // 截它只是少印几个**重复信息**；`changed` 每个 job 只有一条，截它就是**丢内容**。
      changed: Object.fromEntries([...changed].map(([id, keys]) => [id, [...keys].sort()])),
    });
  }

  /**
   * `partial`（T228 · 关停冲刷）：`windowMs` = 本窗实际经过时长 + `partial:true`（Ethan 2026-09-05 拍板两者都带）；
   * quiet 判定与折叠语义不变 —— 关停时本窗全零且无 WARN 不为关停打一条全零行，但攒着的 `quietWindows` 不能随进程消失：
   * 有折叠账就以同一形状（带 partial + quietWindows、计数全零）带出；没有就什么都不打（刚启动即 SIGINT ⇒ 零条）。
   */
  private emitDigest(partial = false): void {
    const now = Date.now();
    const windowMs = partial ? Math.max(1, now - this.digestWindowStartedAt) : DIGEST_WINDOW_MS;
    const counts = this.digest.drain();
    const logs = drainLogCounts();
    const quiet = counts.connects.total === 0 && counts.disconnects.total === 0 && logs.warn === 0 && logs.error === 0;
    const line = (): void => {
      log.info("连接摘要", {
        windowMs,
        ...(partial ? { partial: true } : {}),
        // 折叠账：前面攒了几个静默窗口。平时不刷这一列（0 时不出现）
        ...(this.quietWindows > 0 ? { quietWindows: this.quietWindows } : {}),
        connects: counts.connects,
        disconnects: counts.disconnects,
        live: this.clients.size,
        warn: logs.warn,
        error: logs.error,
        // 有 WARN/ERROR 才指路 —— 平时不刷这一列，出事时它就在同一条摘要上
        ...(logs.warn + logs.error > 0 ? { seeAlso: ERR_LOG_PATH } : {}),
      });
      this.quietWindows = 0;
    };
    if (!quiet) line();
    else if (partial) {
      if (this.quietWindows > 0) line();
    } else {
      this.quietWindows += 1;
    }
    this.digestWindowStartedAt = now;
  }

  /** 2026-10-06（第5轮纵深）· 失权订阅的**兜底周期清扫**。主路径是「可见性一变就裁剪」——
   *  增删成员 / 改 team / 删项目 / 删席都在变更后调 `broadcastProjects` / `broadcastStaffs` 顺手 `leaveRoom`。
   *  这里每 60s 再整扫一遍，堵的是「将来某条变更路径忘了裁剪」这一类潜伏漏裁：`broadcast` 信任订阅集、
   *  **不逐帧复核** `canAccess`（那是 delta 级热路径，逐帧打库会阻塞事件循环）。裁剪沿用 `broadcastProjects`
   *  同一枚手法——在 `[...ctx.subs]` 快照上 `leaveRoom`，避免遍历中改集；`canAccess` 已同时认项目房与席位房。 */
  private sweepStaleSubscriptions(): void {
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      for (const sub of [...ctx.subs]) {
        if (!this.canAccess(ctx.user, sub)) this.leaveRoom(ws, ctx, sub);
      }
    }
  }

  /** 每条连接按自己的时间线判定（不是全局 tick 翻布尔），判据见 ws-liveness.ts。 */
  private heartbeat(): void {
    const now = Date.now();
    for (const [ws, ctx] of this.clients) {
      const action = wsLivenessAction(ctx, now);
      if (action === "terminate") {
        // **这里不再单独记一行**（rubric R4）：判死这个事实由 `killedByHeartbeat`
        // 带到下面 close handler 的那一条记录里，归因成两类误杀之一。
        ctx.killedByHeartbeat = true;
        ws.terminate();
        continue;
      }
      if (action !== "ping") continue;
      ctx.lastPingAt = now;
      try {
        ws.ping();
      } catch {
        /* closing */
      }
    }
  }

  // ── 广播原语 ───────────────────────────────────────────────────────────

  // 每一帧都经 `WireFrame` 出去：连接声明了 `z=deflate` 且帧够大 ⇒ 压缩后的二进制消息，否则文本（ws-frame-z.ts）。
  // 同一帧发给多条连接时压缩结果共用一份。

  sendTo(ws: WebSocket, frame: S2C): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(new WireFrame(encodeFrame(frame)).for(this.clients.get(ws)?.frameZ === true));
  }

  broadcast(projectId: string, frame: S2C): void {
    const wire = new WireFrame(encodeFrame(frame));
    for (const [ws, ctx] of this.clients) {
      if (ctx.subs.has(projectId) && ws.readyState === WebSocket.OPEN) ws.send(wire.for(ctx.frameZ));
    }
  }

  /**
   * 带队列的帧按连接分两种形状发（queue-wire.ts）：`full` 给没声明的连接，`slim` 给声明了 `queue=slim` 的连接。
   * 每种形状至多编码一次，没有那种连接就不编码。
   */
  private broadcastQueueShaped(projectId: string, full: S2C, slim: () => S2C): void {
    let wireFull: WireFrame | null = null;
    let wireSlim: WireFrame | null = null;
    for (const [ws, ctx] of this.clients) {
      if (!ctx.subs.has(projectId) || ws.readyState !== WebSocket.OPEN) continue;
      const wire = ctx.queueSlim ? (wireSlim ??= new WireFrame(encodeFrame(slim()))) : (wireFull ??= new WireFrame(encodeFrame(full)));
      ws.send(wire.for(ctx.frameZ));
    }
  }

  /** 把一份装好的快照换成瘦形状：只留未归档的条目，另带已归档的条数。 */
  private slimSnapshot(snap: ProjectSnapshot): ProjectSnapshot {
    const slim = slimQueue(snap.queue);
    return { ...snap, queue: slim.items, queueArchived: slim.archived };
  }

  broadcastAll(frame: S2C): void {
    const wire = new WireFrame(encodeFrame(frame));
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(wire.for(ctx.frameZ));
    }
  }

  /** steps 帧下发。面板正文一律原文 —— 按读者语言的自动翻译路已于 2026-09-21 整条摘除
   *  （Ethan：混语 team 只给「翻译」按钮，读者要看才翻；自动翻译以后另做）。 */
  private sendStepsToRoom(projectId: string, steps: StepsDoc): void {
    this.broadcast(projectId, { t: "steps", projectId, steps });
  }

  // ── 单份共享文案（Clerk 入队播报 / push 正文）的 team 语言出口（2026-08-20 Ethan：
  // 「是否需要双语要看 team 中成员的语言情况」）────────────────────────────────
  // 全员同语言 ⇒ 只出那一种；中英都有 ⇒ 英文 + 译文两行。语言构成**每次现查 DB**
  // （成员与其 Output Lang 随时会变，绝不缓存）；**未声明语言的成员按英文读者计**
  // （与 `languageName(null)` 同口径，2026-08-23 收口，见 teamLangsOf 内注）。
  // 模板整句（占位符原样）进翻译缓存 —— 同模板只翻一次；译文丢了占位符即回退英文，
  // 翻译绝不能吃掉 title/人名。

  private teamLangsOf(projectId: string): Set<UserLang> {
    const langs = new Set<UserLang>();
    // **未声明语言 = 英文读者**（2026-08-23 Ethan 拍板）。原来这里 `if (u.lang)` 把
    // 「没在设置里选过」当成「不算任何语言的读者」，而全库其它每一处（`languageName(null)`
    // → English）都把未设当英文 —— 同一个人被两个函数判成相反的东西。后果是实测出来的：
    // crypto-market 的 team 里 Lobby 从没设过语言，于是英文读者数 = 0，下面第 819 行
    // 把英文原文整行丢掉，Clerk 播报连着一周只出中文一行，而**聊天消息是写入时定稿的**，
    // 读者事后怎么切语言都救不回来（2026-09-21 起混语 team 另有「翻译」按钮可按需翻，但播报本体仍写入时定稿）。
    for (const u of this.db.usersForProject(projectId)) langs.add(u.lang || "en");
    return langs;
  }

  /**
   * 「翻译」按钮的按需翻译（2026-09-21 Ethan）：chat 消息 / ask 卡 / Issue 卡的原文 → **请求者本人**的 Output Lang。
   * 目标语言现查 DB 按身份定（未设按 en，与 teamLangsOf 同口径），不收客户端报的语言；不判内容 ——
   * 要不要翻由读者点不点决定。可见性由 HTTP 路由的 canAccess 闸保证。永不 reject —— 翻不了的条目原样回去。
   */
  async translateForReader(userId: string, projectId: string, texts: string[]): Promise<{ texts: string[]; lang: UserLang; failed: number }> {
    const lang = this.db.getUserById(userId)?.lang || "en";
    return { ...(await this.translator.translateOnDemandReport({ projectId }, texts, lang)), lang };
  }

  private teamText(projectId: string, template: string, subs: Record<string, string>): string {
    const fill = (t: string): string => Object.entries(subs).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), t);
    const en = fill(template);
    const langs = this.teamLangsOf(projectId);
    const translated = [...langs]
      .filter((lang) => lang !== "en")
      .map((lang) => {
        const t = this.translator.peek({ projectId }, template, lang);
        return Object.keys(subs).every((k) => t.includes(`{${k}}`)) ? fill(t) : en;
      })
      .filter((line) => line !== en); // 缓存未暖时 peek 原样返英文 —— 先英文，暖好后下一条即译文
    if (translated.length === 0) return en;
    return langs.has("en") ? [en, ...translated].join("\n") : translated.join("\n");
  }

  /** T92 · **该席**至今叫人来做过几次决定（单调，见 `asksRaised`）。
   *  用法是**比大小不是看真假**：回合起点取一次、收尾再取一次，涨了就说明这一轮期间弹过卡片。
   *  `seat` 必须是**调用方自己那一席** —— 引擎席的轮问 `"engine"`、对话席的轮问 `"chat"`。 */
  asksRaisedCount = (projectId: string, seat: "engine" | "chat"): number => this.asksRaised.get(askSeatKey(projectId, seat)) ?? 0;

  /** 项目列表按用户可见性个性化 —— 逐连接发送（team 过滤后各人所见不同）。 */
  broadcastProjects = (): void => {
    // 立即重发了：排着的合并重发不必再跑（它要带的新值这一帧已经带上）
    if (this.projectsRefreshTimer) {
      clearTimeout(this.projectsRefreshTimer);
      this.projectsRefreshTimer = null;
    }
    const cache = new Map<string, WireFrame>(); // userId → 序列化帧（同人多连接复用）
    const teamLangs = new Map<string, UserLang[]>(); // projectId → 语言构成（与读者无关，一次广播只查一遍）
    const listMemo = this.newProjectListMemo(); // 队列计数与 run 进度：与读者无关，一次广播每个项目只算一遍
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      // AUDIT 184a50f6 · 项目可见性变了（移出 team / 项目换组 / 删组）就顺手修剪订阅（与 broadcastStaffs 的席位房修剪同型）：
      // 从前项目房全靠客户端收到 proj 帧后自己 unsub；席位房对上一个项目的**跟随订阅**（sub follow:true）走不到那条路，
      // 名单一改服务端只重发列表、订阅原样留着 ⇒ 失权项目的 queue / run / msg 帧继续推到这条连接。这里服务端兜底：
      // 不再 canAccess 的项目订阅一律 leaveRoom（同清 follows）。席位房订阅由 broadcastStaffs 修剪，这里不重复。
      for (const sub of [...ctx.subs]) {
        if (!parseStaffRoom(sub) && !this.canAccess(ctx.user, sub)) this.leaveRoom(ws, ctx, sub);
      }
      let wire = cache.get(ctx.user.id);
      if (!wire) {
        wire = new WireFrame(encodeFrame({ t: "proj", projects: this.assembleProjects(ctx.user, teamLangs, listMemo), askBadge: this.askBadgeFor(ctx.user) }));
        cache.set(ctx.user.id, wire);
      }
      ws.send(wire.for(ctx.frameZ));
    }
    // 2026-11-14 · 项目可见性的变化（team 成员 / 项目增删 / 换组 / 改角色）都以重发名册收尾；挂起卡的增删也经这里（onAsk / onAskAnswered）。
    // 同一轮把 `asks` 整表跟上，签名没变的连接不发。
    this.refreshAsksFeed();
  };

  /**
   * 2026-11-14 · run 状态 / 阶段 / 当前条目、队列增删改 ⇒ 项目名册（`pendingItems` / `autoRun`）要跟上。
   * 这些事件一个 run 里成串地来，逐个重发名册太贵：合并成至多每 PROJECTS_REFRESH_MS 一帧。
   * 计时器 unref（不拖住进程退出）；关停后不再排，也不再发。
   */
  scheduleProjectsRefresh = (): void => {
    if (this.closing || this.projectsRefreshTimer) return;
    this.projectsRefreshTimer = setTimeout(() => {
      this.projectsRefreshTimer = null;
      if (this.closing) return;
      this.broadcastProjects();
    }, PROJECTS_REFRESH_MS);
    this.projectsRefreshTimer.unref();
  };

  /** 一次名册广播里与读者无关的那几格（队列计数、run 进度）：按项目算一次，各用户共用。 */
  private newProjectListMemo(): ProjectListMemo {
    let pending: Map<string, ProjectPendingItems> | null = null;
    const runs = new Map<string, ProjectListProgress>();
    return {
      // 一条分组计数查询覆盖所有项目（不再每项目读整条队列）
      pendingItems: (projectId) => {
        pending ??= this.db.pendingQueueCounts();
        return pending.get(projectId) ?? { feature: 0, bug: 0 };
      },
      run: (projectId) => {
        let got = runs.get(projectId);
        if (!got) {
          got = this.late?.orchestrator.listProgressOf(projectId) ?? { state: "idle" };
          runs.set(projectId, got);
        }
        return got;
      },
    };
  }

  /** 挂起卡集合变了：排一次整表重算（微任务：同一轮里的连环增删合成一次；关停后不排）。 */
  private queueAsksFeed(): void {
    if (this.asksFeedQueued || this.closing) return;
    this.asksFeedQueued = true;
    queueMicrotask(() => {
      this.asksFeedQueued = false;
      if (this.closing) return;
      this.refreshAsksFeed();
    });
  }

  /**
   * 2026-11-14 · 逐连接重算 `asks` 整表，签名变了才发。可见性判据与 `askBadgeFor` 同一枚（canAccess），同一人多条连接共用一份结果。
   * 已被踢（revoked）的连接跳过：它正在关，重连后 auth.ok 之后会拿到新表。
   */
  private refreshAsksFeed(): void {
    if (this.closing || this.clients.size === 0) return;
    const all = this.asks.listAll();
    const byUser = new Map<string, { list: AskRequest[]; sig: string }>();
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN || ctx.revoked) continue;
      let got = byUser.get(ctx.user.id);
      if (!got) {
        got = this.visibleAsksFor(ctx.user, all);
        byUser.set(ctx.user.id, got);
      }
      if (got.sig === ctx.asksSig) continue;
      ctx.asksSig = got.sig;
      this.sendTo(ws, { t: "asks", asks: got.list });
    }
  }

  /** 一条连接的首帧整表（auth.ok 之后）：空表也发，签名照记。 */
  private sendAsksFeed(ws: WebSocket, ctx: ClientCtx): void {
    const got = this.visibleAsksFor(ctx.user, this.asks.listAll());
    ctx.asksSig = got.sig;
    this.sendTo(ws, { t: "asks", asks: got.list });
  }

  /** 这个人看得见的挂起卡（`all` 已按 createdAt 升序）与它的签名。每个房间只问一次 canAccess。 */
  private visibleAsksFor(user: User, all: readonly AskRequest[]): { list: AskRequest[]; sig: string } {
    const roomOk = new Map<string, boolean>();
    const list: AskRequest[] = [];
    for (const ask of all) {
      let ok = roomOk.get(ask.projectId);
      if (ok === undefined) {
        try {
          ok = this.canAccess(user, ask.projectId);
        } catch (err) {
          // 席位房的判据要 late 依赖（直构 Hub 的冒烟可能没有）：判不了就当看不见，不让整表炸掉
          log.warn("asks feed: visibility check failed", { room: ask.projectId, err: err instanceof Error ? err.message : String(err) });
          ok = false;
        }
        roomOk.set(ask.projectId, ok);
      }
      if (ok) list.push(ask);
    }
    // 卡发出后内容不再变（归页在 onAsk 里、广播之前已定稿），id 序列就足以判「表变没变」
    return { list, sig: list.map((a) => a.id).join("\n") };
  }

  /** 2026-09-17 Ethan 拍板直改 · 共享域列表按人裁剪 —— 逐连接发送（与 broadcastProjects 同型：同人多连接复用序列化帧）。
   *  调用点：域增删改 / 成员变动（http 路由、studio 的卡批准）、项目删除、以及 broadcastTeams 末尾（可见性随 team 变）。 */
  broadcastDomains = (): void => {
    const cache = new Map<string, WireFrame>();
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      let wire = cache.get(ctx.user.id);
      if (!wire) {
        wire = new WireFrame(encodeFrame({ t: "domains", domains: this.assembleDomains(ctx.user) }));
        cache.set(ctx.user.id, wire);
      }
      ws.send(wire.for(ctx.frameZ));
    }
  };

  /** T109 面A：staff 管理权 = owner 或 admin 组成员（与 team 管理同一口径）。 */
  private isStaffAdmin(user: User): boolean {
    return user.role === "owner" || this.db.isAdminMember(user.id);
  }

  private canApproveAsk(ask: AskRequest, user: User): boolean {
    return ask.spaceAdminOnly ? isSpaceAdmin(user, this.cfg, this.db) : this.isStaffAdmin(user);
  }

  /** 单只席位的管理权 = 主人本人（admin 也不代管——「仅你可见」是产品承诺，不是权限巧合）。
   *  2026-09-07 共享 Staff 退役后没有 admin 闸这一支。 */
  private canManageStaff(user: User, staffId: string): boolean {
    const s = this.db.getStaff(staffId);
    return !!s && !!s.ownerUserId && s.ownerUserId === user.id;
  }

  /** 只发给某个用户的全部在线连接（2026-09-07 · `staff.handoff` 用：交接建项只把主人带过去）。 */
  sendToUser(userId: string, frame: S2C): void {
    for (const [ws, ctx] of this.clients) {
      if (ctx.user.id !== userId || ws.readyState !== WebSocket.OPEN) continue;
      this.sendTo(ws, frame);
    }
  }

  /**
   * 2026-09-07 · Assistant 交接建项的服务端三步（studio.ts 的 createProjectForAssistant 在建项后调）：
   *  ① brief 以席位身份投进新项目聊天（落库 + 广播，与 staff_post_chat 同一条 postStaffMessage）；
   *  ② 起引擎首轮 —— 新项目在 DESIGN，`collect()` 只滤 assistant/system/orchestrator，席位发言算"发给引擎的话"，
   *     brief 就是触发行，引擎按 DESIGN playbook 从它开工（上下文齐全时跳过 Discovery）；
   *  ③ 只给主人的连接发 `staff.handoff`，客户端切到新项目会话（创建者批的租户申请不发，见下）。
   */
  handoffAssistantProject = (staff: { id: string; name: string; ownerUserId: string }, projectId: string, brief: string, opts: { approvedBy?: string } = {}): void => {
    const record = this.registry.get(projectId);
    if (!record) return;
    const text = [
      `【Handoff from Assistant「${staff.name}」】`,
      opts.approvedBy
        ? `The requester settled the following with me in their assistant chat, and the Space creator ${opts.approvedBy} approved creating this project. Treat it as Discovery input: ask only about the open questions it lists (if any), then drive toward Gate A per the DESIGN playbook.`
        : `The owner settled the following with me in their assistant chat and approved creating this project. Treat it as Discovery input: ask only about the open questions it lists (if any), then drive toward Gate A per the DESIGN playbook.`,
      ``,
      brief,
    ].join("\n");
    // review#1 [2]：brief 署名是席位，但这一轮**替主人跑**——meta.onBehalfOf 让引擎席的 ask 卡收窄 / 收尾推送认主人，
    // 否则 staff:<id> 不是可见成员，notifyAskers 会退回全项目广播。
    this.postStaffMessage(projectId, staff, text, undefined, undefined, { onBehalfOf: staff.ownerUserId });
    this.late.engineChat.onChatMessage(record);
    // 2026-10-12 · 创建者批的租户申请（approvedBy）不把申请人带过去：建好时其可能正在做别的，studio.ts 在其 Assistant 房里说一句并推送
    if (!opts.approvedBy) this.sendToUser(staff.ownerUserId, { t: "staff.handoff", staffId: staff.id, projectId });
  };

  /** staff 帧广播。化繁为简 P1 起**按连接过滤**（proj 帧同款 per-user 缓存）：
   *  席位只发给它的主人——「仅你可见」在帧层落实。 */
  broadcastStaffs = (): void => {
    const cache = new Map<string, WireFrame>();
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      // AUDIT a75dfcfd #1 / da8ed9e4 · 可见性变了（收回私人 / 移出 team / 删席）就顺手修剪订阅：sub 时过了 canAccess，
      // 之后名单一改服务端只重发 staff 帧、订阅原样留着 ⇒ 主人后续每条消息仍推到那条连接（broadcast 只看 ctx.subs）。
      for (const sub of [...ctx.subs]) {
        if (parseStaffRoom(sub) && !this.canAccess(ctx.user, sub)) this.leaveRoom(ws, ctx, sub);
      }
      let wire = cache.get(ctx.user.id);
      if (!wire) {
        wire = new WireFrame(encodeFrame({ t: "staff", staffs: this.late.staff.assembleStaffInfosFor(ctx.user.id) }));
        cache.set(ctx.user.id, wire);
      }
      ws.send(wire.for(ctx.frameZ));
    }
    // 2026-11-14 · 席位可见性变了（共享 / 收回 / 删席）⇒ 席位房里挂着的卡跟着进出 `asks` 整表
    this.refreshAsksFeed();
  };

  /** 一位成员自己的插件整份；没接 `pluginsOf`（冒烟的 init 桩 / 直构的 Hub，桩可能对任何键都回一个不是函数的东西）⇒ `{}`。 */
  private pluginsOf(userId: string): PluginsInfo {
    const of = this.late?.pluginsOf;
    return typeof of === "function" ? of(userId) : {};
  }

  /**
   * 插件帧：一位成员的邮箱（状态、地址、未读数、ready）或 iPhone 主机的状态变了 ⇒ 把他自己的那一份发给他的每条连接。
   * 不给 `userId` ⇒ 在线的每个人各算各的（邮件传输的 ready 翻了）。每个人的值只发给他自己的连接；
   * 与这条连接上一次收到的（`auth.ok` 或上一帧）一样就不发，调用方可以放心多调。
   */
  broadcastPlugins = (userId?: string): void => {
    const cache = new Map<string, { sig: string; plugins: PluginsInfo }>();
    for (const [ws, ctx] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN || ctx.revoked) continue;
      if (userId !== undefined && ctx.user.id !== userId) continue;
      let got = cache.get(ctx.user.id);
      if (!got) {
        const plugins = this.pluginsOf(ctx.user.id);
        got = { sig: JSON.stringify(plugins), plugins };
        cache.set(ctx.user.id, got);
      }
      if (got.sig === ctx.pluginsSig) continue;
      ctx.pluginsSig = got.sig;
      this.sendTo(ws, { t: "plugins", plugins: got.plugins });
    }
  };

  /** staff 发言（席位轮产出 / staff_post_chat 工具）→ 落库 + 广播。
   *  authorId 用 staff:<id> 命名空间（NON_HUMAN 判定按 kind/meta 走，别撞人类 id 空间）。
   *  room = 标签页（staff 房多标签页，2026-08-30）；默认页照 roomField 惯例缺省。 */
  postStaffMessage = (roomId: string, staff: { id: string; name: string }, text: string, room?: string, attachments?: AttachmentRef[], extraMeta?: Record<string, unknown>): void => {
    this.persistMessage({
      id: newId("m"),
      projectId: roomId,
      authorId: `staff:${staff.id}`,
      authorName: staff.name,
      kind: "text",
      text,
      // T230 · 席位出站文件（@ 提及 / 巡视轮）随 post 落 meta.attachments，客户端按相对路径 chip 取回
      // extraMeta：交接 brief 的 onBehalfOf（review#1 [2]）等服务端附加字段，署名仍是席位
      meta: { staffAi: true, ...(attachments && attachments.length > 0 ? { attachments } : {}), ...(extraMeta ?? {}) },
      createdAt: Date.now(),
      ...this.roomField(room),
    });
  };

  // ── 八调五批 · staff 房间的流式一致性（与项目聊天同一批帧、同一条客户端管线）────
  /** 席位 chat 轮起落 → aiTyping 帧（false 边带 endedTurnId：客户端记收尾/清幽灵草稿；
   *  active 边带 room：三点只在本轮的标签页转，broadcastAiTyping 同惯例）。 */
  staffTyping = (roomId: string, active: boolean, endedTurnId?: string, room?: string): void => {
    if (!active) this.toolTurnEnded(roomId, endedTurnId); // 席位轮收尾 ⇒ 工具滚动位熄灭
    this.broadcast(roomId, { t: "aiTyping", projectId: roomId, active, ...(endedTurnId && !active ? { turnId: endedTurnId } : {}), ...(active ? this.roomField(room) : {}) });
  };

  /** 席位 chat 轮的正文段 → delta 帧（客户端流式草稿；room 让草稿落对页）。 */
  staffDelta = (roomId: string, turnId: string, text: string, room?: string): void => {
    this.broadcast(roomId, { t: "delta", projectId: roomId, turnId, text, ...this.roomField(room) });
  };

  /** 席位 chat 轮的 turn 状态（2026-08-30 Meng：staff/aide 与 chat 同一套 UI）——
   *  客户端停止键（turnActiveInRoom）/页忙判据的事实源。从前 staff 快照写死 idle：
   *  停止键永远不亮、发送键状态不变、轮停不下来（本批要治的三件事之一）。
   *  idle 即出账（快照回落稳定空值）；非 idle 进账 + 广播。 */
  private staffTurns = new Map<string, TurnState>();
  setStaffTurn = (roomId: string, turn: TurnState): void => {
    if (turn.activity === "idle") this.staffTurns.delete(roomId);
    else this.staffTurns.set(roomId, turn);
    this.broadcast(roomId, { t: "turn", projectId: roomId, turn });
  };

  /** 席位 chat 轮随轮增长的那条消息（B16 upsertMessage 同款：同 id 原地更新，parts 交织）。 */
  upsertStaffReply = (roomId: string, staff: { id: string; name: string }, id: string, text: string, parts: ReplyPart[], turnId: string, isFirst: boolean, createdAt: number, room?: string, attachments?: AttachmentRef[], extraMeta?: Record<string, unknown>): number => {
    const m: ChatMessage = {
      id,
      projectId: roomId,
      authorId: `staff:${staff.id}`,
      authorName: staff.name,
      kind: "text",
      text,
      // T230 · 席位 chat 轮的出站文件随轮上屏（与 upsertAssistantReply 同一形状）
      // T350 · extraMeta：席位这一轮在任务 Logs 里的标记（`cronRun` = 定时轮那一行，`logReply` = 挂在哪一行下面）
      meta: { staffAi: true, parts, ...(attachments && attachments.length > 0 ? { attachments } : {}), ...extraMeta },
      turnId,
      createdAt,
      ...this.roomField(room),
    };
    this.upsertMessage(m, isFirst);
    return m.createdAt;
  };

  /** staff 房间快照：聊天 + ask 卡 + 经手追踪，其余字段给稳定空值（客户端零特判）。
   *  化繁为简 P1 · queue = 该席位 file 过的条目（跨项目、只读追踪）——Easy 右栏 Issue
   *  页签的席位侧口径；live 更新刻意不做（staff 房间订阅收不到各项目 queue 帧，
   *  重新订阅/进房间即刷新）。 */
  private assembleStaffSnapshot(roomId: string, viewer: User): ProjectSnapshot {
    const staffId = parseStaffRoom(roomId);
    return {
      projectId: roomId,
      // 截点过滤与项目房快照 / staff 房 REST 分页同一把尺（清空对话后旧消息不许漏回快照）；任务房（定时任务到点那发与回复）不受截点约束（2026-10-25）
      messages: this.db.attachAuthorAvatars(this.db.messagesTail(roomId, 120).filter((m) => m.room === TASK_ROOM || m.createdAt >= this.chatCutOf(roomId))),
      // R6-C6 · 可见性收窄：Assistant 可能曾在订阅者看不到的项目里立过 Issue（`queueFiledBy` 只按创建者过滤）。
      // 房间可进（canAccess 'staff:<id>'）不等于能看见它立 Issue 的每个项目，所以逐行按 `canAccess(viewer, 项目)` 再筛一遍
      //（与 `visibleProjectIdsOf` 对 Assistant 自己工具做的交集收窄同口径）。广播路按每个收件人各自成形（见下）。
      queue: staffId ? this.db.queueFiledBy(`staff:${staffId}`).filter((q) => this.canAccess(viewer, q.projectId)) : [],
      run: { state: "idle", totals: { done: 0, failed: 0, pending: 0 } },
      steps: null,
      // 席位 chat 轮的真实 turn 状态（2026-08-30 起不再写死 idle）：停止键/页忙判据
      // 重连/进房也要立得起来，与帧路（setStaffTurn）同一份账。
      turn: this.staffTurns.get(roomId) ?? { activity: "idle" },
      bgTasks: [],
      asks: this.asks.listForProject(roomId),
      deviceSession: null,
      webSession: null,
      remoteHosts: [],
      presence: [],
      session: { hasSession: true },
      ctx: { usedTokens: null, windowTokens: null, percent: null, compacting: false, updatedAt: null, lastCompact: null },
      phase: { phase: "maintain", gates: {}, updatedAt: 0 },
      // 八调五批：进房/重连补打字状态——席位 chat 轮在跑时快照也要说得出（帧只覆盖轮中途）
      aiTyping: staffId ? this.late.staff.chatBusy(staffId) : false,
      // 多标签页：三点落在本轮的标签页（默认页缺省不带，snapshot 惯例与项目房一致）
      ...(() => {
        const room = staffId ? this.late.staff.chatRoomOf(staffId) : null;
        return room && room !== DEFAULT_CHAT_ROOM ? { aiTypingRoom: room } : {};
      })(),
      // 2026-08-26 · staff 房有真队列了：快照走与广播帧同一个口径（chatPendingOf 的
      // staff 分支——水位来自席位开轮时写的 kv，缺 kv 时 fail-closed 取 MAX，
      // 见那里关于 seenTs 0 那颗雷的注释）。
      chatPending: this.chatPendingOf(roomId),
      // 2026-10-11 · Assistant 房也有定时任务（cron_jobs.project_id = 房间 key）：快照从库取，与项目房同口径
      cronJobs: this.db.listCronJobs(roomId),
      // review#2 @ 878ac0d8 #2 · 定时带起的席位轮在途 ⇒ 快照也带 cronRunning（项目房快照同款：空集不带键；来源 StaffManager.cronRunningJobIds）
      ...(() => {
        const running = this.cronRunningOf(roomId);
        return running.length ? { cronRunning: running } : {};
      })(),
      // 2026-08-26 · staff 录音转写忙态要能活过重订阅：项目房快照带 meeting（assembleSnapshot
      // 尾部同款），staff 房漏了这格 ⇒ 切 tab 回来 snap.meeting ?? EMPTY 把还在转写的
      // 菊花抹回 idle（两端共用 shared 归约，一处漏两端都复现）。
      ...(this.late.meeting.stateOf(roomId) ? { meeting: this.late.meeting.stateOf(roomId) } : {}),
      // 工具滚动位同课：席位轮转着工具时切 tab 回来，秒表/单行位不能被快照抹掉
      ...this.liveToolSnapshotOf(roomId),
    };
  }

  /** 可见性：admin 组成员全量；其余取所属 team 开放的项目并集。
   *  化繁为简 P1 决议①（2026-08-25 用户拍板）：staff 房间全员可进——席位列表本就全员扇出，
   *  旧判据（只认 admin / 项目 id）把普通成员挡在 forbidden，Easy 模式的目标用户进不了门。
   *  Aide 房间仅其主人（admin 也不进：「仅你可见」是产品承诺，不是权限巧合）。 */
  /** 2026-08-26 Meng 拍板 · app 图标 badge = 该用户**可见**的、还挂着 ask 卡的房间数
   *  （项目 / `staff:<id>` 都算，可见性就是 canAccess）。**唯一算法位**：APNs 推的 badge
   *  （main.ts askBadgeEntries）与 WS 帧里的 `askBadge`（auth.ok / proj）都从这里取，两条
   *  通道永远同一个数。 */
  askBadgeFor(user: User): number {
    return this.asks.roomsWithPending().filter((r) => this.canAccess(user, r)).length;
  }

  canAccess(user: User, projectId: string): boolean {
    // 成员的 iPhone 插件房间（`iphone:<userId>`）不是聊天房：WS 上谁也进不去（管理员也不行），它只有 http.ts 那几条给本人的 REST 路由
    if (parseIphoneRoom(projectId) !== null) return false;
    const staffRoomId = parseStaffRoom(projectId);
    if (staffRoomId) {
      // 2026-09-11（直改⑳）· 席位房 = 主人，或主人共享到的 team 的成员（manager.isStaffVisibleTo，与帧装配同一枚判据）
      const seat = this.db.getStaff(staffRoomId);
      return !!seat && this.lateDep("staff").isStaffVisibleTo(seat, user.id);
    }
    if (this.db.isAdminMember(user.id)) return true;
    // GenkiAI 主项目仅 admin 组可见——即使被误配进 team_projects 也不放行
    if (this.registry.get(projectId)?.isMain) return false;
    return this.db.visibleProjectIdsFor(user.id).includes(projectId);
  }

  broadcastQueue = (projectId: string): void => {
    const items = this.db.listQueue(projectId);
    this.broadcastQueueShaped(projectId, { t: "queue", projectId, items }, () => {
      const slim = slimQueue(items);
      return { t: "queue", projectId, items: slim.items, archived: slim.archived };
    });
    // 2026-11-14 · 队列增删改 ⇒ 名册上的 pendingItems / autoRun.total 跟着变（合并重发）
    this.scheduleProjectsRefresh();
  };

  /** T258 · Notepad 便签广播。与 `broadcastQueue` 的差别：**不按读者语言分帧** ——
   *  便签是人自己打的字，不是系统文案，译它反而是破坏。一份帧发给所有订阅者。 */
  broadcastNotes = (projectId: string): void => {
    this.broadcast(projectId, { t: "notes", projectId, notes: sortNotes(this.db.listNotes(projectId)) });
  };

  /** Chat 待处理水位（客户端 pending 标记的唯一事实源）：
   *  seenTs = GenkiAI 任一消费路径已读到的最大时间戳 —— mention 路由 chat-seen /
   *  Auto-Run 旁观双轮水位 cur / 对话助手开读时刻 / ask 应答打包，取 max；
   *  queued = @ 已排队等下一轮（引擎忙时提交的提及，engine-chat pending 集合）。 */
  chatPendingOf = (projectId: string): ChatPendingInfo => {
    // staff 房（2026-08-26 起有真队列）：水位 = 席位最近一轮开读时刻（manager 起轮时写）；
    // kv 还没有（从没起过轮/存量房间）时取 MAX —— fail-closed 口径与旧桩一致，
    // 否则 seenTs 0 会把整段历史点成未读（EMPTY_CHAT_PENDING 注释里那颗雷）。
    if (parseStaffRoom(projectId)) {
      const raw = this.db.kvGet(`chat-seen:${projectId}`);
      // iPhone 推送 hook 排着的那一发带着主人的私人通知：队列清单里只给一句占位（房间可能刚被共享，新成员订阅就会收到这份清单）
      const held = (this.late?.held.list(projectId) ?? []).map((m) => (cronMetaOf(m.meta)?.jobId?.startsWith("iphone-hook:") ? { ...m, text: "iPhone notification hook (queued; the notifications are shown only when it runs)" } : m));
      return {
        seenTs: raw ? Number(raw) || Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER,
        queued: held.length > 0,
        held,
      };
    }
    // `|| 0` 一并兜掉 NaN（kv 只由本代码库写 String(有限数)，防御仅此一层）
    const kvNum = (key: string): number => Number(this.db.kvGet(key) ?? 0) || 0;
    const seenTs = Math.max(kvNum(`chat-seen:${projectId}`), parseRunSeen(this.db.kvGet(`chat-run-seen:${projectId}`)).cur, kvNum(`assistant-read:${projectId}`));
    // 时间线侧的待投递清单仍由客户端自导（stores.pendingChatMessages，与计数同谓词）；
    // held 是唯一例外——静默持有的消息不在时间线里，只能由服务端下发（单一事实源
    // 就是这份 kv 清单，不存在"msg 帧到了清单没跟上"的双源漂移）。
    // held 直接读共用队列（B8）：两条路由同一个 kv FIFO，按路由分别问会漏掉助手那侧
    const held = this.late?.held.list(projectId) ?? [];
    return {
      seenTs,
      // 引擎路由的"已接单等锁"由 engineChat 记账；助手路由没有那层，持有非空就是排着队
      queued: (this.late?.engineChat.hasQueued(projectId) ?? false) || held.length > 0,
      held,
    };
  };

  /** 撤下一条还没被消化的消息：打 engineSkip 标（引擎打包/旁观全过滤它），重播该消息
   *  帧（客户端按 id 原位替换）并刷新队列帧。只允许撤"水位之后的人类 text"。 */
  private handleChatDequeue(frame: Extract<C2S, { t: "chat.dequeue" }>): void {
    // staff 房（2026-08-26 起有真队列）：撤的只可能是持有中的消息（没进过时间线），
    // remove 自带 onChanged → chatPending 重播；席位没有 engineChat/assistant 的在途对账。
    if (parseStaffRoom(frame.projectId)) {
      this.late.held.remove(frame.projectId, frame.itemId);
      return;
    }
    const record = this.registry.get(frame.projectId);
    if (!record) return;
    // 静默持有中的消息：从持有清单直接移除（没进过时间线，无 engineSkip 可打）。
    // B8 起两条路由共用这个队列 —— 撤的是哪一条由 id 决定，两侧各自对账各自的在途状态。
    if (this.late.held.remove(record.id, frame.itemId)) {
      this.late.engineChat.reconcileAfterDequeue(record);
      this.late.assistant.reconcileAfterDequeue(record.id);
      return;
    }
    const m = this.db.getChatMessage(frame.itemId);
    if (!m || m.projectId !== record.id || m.kind !== "text" || !isTeamVoice(m)) return;
    if (m.meta?.["engineSkip"] === true) return;
    const kvNum = (key: string): number => Number(this.db.kvGet(key) ?? 0) || 0;
    const seenTs = Math.max(kvNum(`chat-seen:${record.id}`), parseRunSeen(this.db.kvGet(`chat-run-seen:${record.id}`)).cur, kvNum(`assistant-read:${record.id}`));
    if (m.createdAt <= seenTs) return; // 已被消化的历史消息动不得
    if (!this.markEngineSkip(record.id, m.id)) return;
    // 撤掉的可能是最后一条 @：让路由复核 pending（暂停下没有 drain 收口，
    // 不对账 queued 会永久挂真）
    this.late.engineChat.reconcileAfterDequeue(record);
    // 助手路径同款对账（主仓 / MAINTAIN 走它）：撤完水位之上没别的了 → 撤掉已排的那一轮，
    // 否则 AI 会对着"什么都没新增"的转写再答一次，撤回在用户眼里又是白点（bugfind #1 (A)）
    this.late.assistant.reconcileAfterDequeue(record.id);
    this.broadcastChatPending(record.id);
  }

  /** 给一条**已在时间线里**的人类 text 消息打 engineSkip 标并重播帧（客户端按 id 原位替换）：撤单
   *  （handleChatDequeue，水位守卫在调用侧）与引擎席 Codex 并入回执无法确认时的隔离
   *  （EngineChatRouter.quarantineUnconfirmed，2026-09-16）共用 —— 打标之后引擎打包 / 旁观全过滤它。
   *  返回 false = 消息不存在 / 不是本项目的人类 text / 已打过标。 */
  markEngineSkip = (projectId: string, messageId: string): boolean => {
    const m = this.db.getChatMessage(messageId);
    if (!m || m.projectId !== projectId || m.kind !== "text" || !isTeamVoice(m)) return false;
    if (m.meta?.["engineSkip"] === true) return false;
    const meta = { ...(m.meta ?? {}), engineSkip: true };
    this.db.setMessageMeta(m.id, meta);
    // 重播帧与 persistMessage 同一口径补头像：落库行不带 authorAvatar（Google 头像不落库），原样重播会让客户端
    // 原位替换后这条消息的头像消失（web / iOS 同病，2026-10-15 Ethan 报）
    const replay = this.db.attachAuthorAvatars([{ ...m, meta }])[0]!;
    this.broadcast(projectId, { t: "msg", projectId, message: replay });
    return true;
  };

  /** 项目删除路径用：清 mention 路由的内存旗（pending/draining；kv 由
   *  deleteProjectData 的后缀整类清除负责）——防重建同名项目继承旧队列态。 */
  forgetMentionState = (projectId: string): void => {
    this.late.engineChat.forget(projectId);
  };

  broadcastChatPending = (projectId: string): void => {
    // 无人订阅就不必付 3 次 kv 读 + 组帧（水位是 kv 真值，订阅时 snapshot 会重算）
    if (![...this.clients.values()].some((c) => c.subs.has(projectId))) return;
    this.broadcast(projectId, { t: "chatPending", projectId, info: this.chatPendingOf(projectId) });
  };

  /** 单调消息钟前推（不落消息）：助手开读水位写下后调用——同毫秒内随后到达的
   *  消息会被 persistMessage 顶到水位之后，杜绝 createdAt == seenTs 被严格 > 误判为已读。 */
  advanceMsgClock = (projectId: string, ts: number): void => {
    if ((this.lastMsgAt.get(projectId) ?? 0) < ts) this.lastMsgAt.set(projectId, ts);
  };

  broadcastRun = (projectId: string): void => {
    const run = this.late.orchestrator.runStateOf(projectId);
    // T210 · run 落幕即复位持有回执的去抖 —— 下一次 run 里第一条被持有的消息要重新提醒一次（只清 Auto-Run 那把键：
    // 定时任务 / Review 的段按 turnId 分键，自然换段）。
    if ((!run || run.state === "idle") && this.holdNoticed.get(projectId) === "autorun") this.holdNoticed.delete(projectId);
    this.broadcast(projectId, { t: "run", projectId, run });
    // 2026-11-14 · run 的状态 / 阶段 / 当前条目都经这一帧广播 ⇒ 名册上的 autoRun 跟着变（合并重发）
    this.scheduleProjectsRefresh();
  };

  /** 任务占道时持有的**聊天内回执**（T210 2026-09-02 只认 Auto-Run；2026-10-25 Ethan 扩到定时任务 / Review·相位对配，`lane-notice.ts`）。
   *  从前静默持有零通告（当年拍板：队列角标是唯一回执），用户把"消息消失"读成发送失败。
   *  每个占道段每项目至多一条（`holdNoticed`：项目 → 上一次回执的段键），防连发刷屏；对话轮在途 / FIFO / compact / 引擎锁的持有
   *  不提醒 —— 不许变成逐条噪音。文案走罐头表 + 既有 localize 路（mock 引擎下为 `[[lang]] 原文`，预热覆盖非英文），
   *  按**发信人**的 Output Lang 出，任务名翻完再填；持有/物化语义零改动 —— 这里只加一条系统通告。 */
  private holdNoticed = new Map<string, string>();
  private noticeHeldDuringRun(projectId: string, message: ChatMessage, runHolding: boolean): void {
    const block = runHolding ? null : (this.late.laneBlockOf?.(projectId) ?? null);
    const task = laneTaskOf(block, runHolding, (jobId) => this.db.getCronJob(jobId)?.title ?? null);
    if (!task) return;
    const key = laneTaskKey(task, block);
    if (this.holdNoticed.get(projectId) === key) return;
    this.holdNoticed.set(projectId, key);
    const lang = this.db.getUserById(message.authorId)?.lang || "en";
    const { template, title } = queuedNoticeFor(task);
    void this.translator
      .localize({ projectId }, template, lang)
      .catch(() => template)
      .then((localized) => {
        this.persistMessage({
          id: newId("m"),
          projectId,
          authorId: "system",
          authorName: "System",
          kind: "system",
          text: fillNoticeTitle(localized, template, title),
          meta: { ui: { tone: "info", icon: "clock" } },
          createdAt: Date.now(),
        });
      });
  }

  /** run 状态里 `room` 那一格的事实源（orchestrator.runStateOf 经 deps 调回来盖章）：
   *  双房定型后恒为固定 task 房。 */
  peekTaskRoom = (projectId: string): string | null => {
    return TASK_ROOM; // 双房定型（2026-09-01）：任务面就是固定 task 房，不再探页
  };

  /** Store with a monotonic room timestamp. Call publishStoredMessage only after the enclosing transaction commits. */
  storeMessage = (m: ChatMessage): void => {
    const last = this.lastMsgAt.get(m.projectId) ?? 0;
    if (m.createdAt <= last) m.createdAt = last + 1;
    this.canonicalizeRoom(m);
    this.db.insertMessage(m);
    this.lastMsgAt.set(m.projectId, m.createdAt);
  };

  publishStoredMessage = (m: ChatMessage, bestEffort = true): void => {
    try {
      this.db.attachAuthorAvatars([m]);
    } catch (err) {
      if (!bestEffort) throw err;
      log.warn("stored message avatar lookup failed", { projectId: m.projectId, id: m.id, err: err instanceof Error ? err.message : String(err) });
    }
    try {
      this.broadcast(m.projectId, { t: "msg", projectId: m.projectId, message: m });
    } catch (err) {
      if (!bestEffort) throw err;
      log.warn("stored message broadcast failed", { projectId: m.projectId, id: m.id, err: err instanceof Error ? err.message : String(err) });
    }
  };

  persistMessage = (m: ChatMessage, onStored?: () => void): void => {
    this.storeMessage(m);
    onStored?.();
    this.publishStoredMessage(m, m.kind === "ask" || m.kind === "answer" || isChatSeatResume(m));
  };

  /** End unread chat-only continuations when the engine takes over. The skip flag also makes retries idempotent. */
  cancelUnreadRestarts(projectId: string, assistantRead: number, makeNotice: (m: ChatMessage) => ChatMessage): void {
    // Handoff advances chat-seen before the assistant reads the answer.
    const since = Math.max(assistantRead + 1, this.db.chatCutOf(projectId));
    const unread = this.db.restartTextsSince(projectId, since).filter((m) => m.meta?.["engineSkip"] !== true);
    if (!unread.length) return;
    const publish: ChatMessage[] = [];
    this.db.tx(() => {
      for (const m of unread) {
        const meta = { ...m.meta, engineSkip: true };
        const notice = makeNotice(m);
        this.db.setMessageMeta(m.id, meta);
        this.storeMessage(notice);
        publish.push({ ...m, meta }, notice);
      }
    });
    for (const m of publish) this.publishStoredMessage(m);
  }

  /** 双房定型（2026-09-01）的落库单点收口：room 只剩 `task` 一个显式值 —— 主对话缺省
   *  不带 room 字段（老客户端语义不变）；一切遗留 tab id / 显式 "chat" 在这里拍平回缺省
   *  （帧、快照、库读三面同形；存量行由 db.ts 的启动迁移一次性归并）。 */
  private canonicalizeRoom(m: ChatMessage): void {
    if (m.room !== TASK_ROOM) delete m.room;
  }

  /** 人声恒在主对话（双房定型后这是常量；保留方法名以稳住调用面）。 */
  lastHumanRoomOf = (_projectId: string): string => {
    return DEFAULT_CHAT_ROOM;
  };

  /** 对话席此刻的输出页：本轮锚定页（cron 任务轮）优先，否则最近人声页。
   *  四个输出口（回复/增量/工具滚动位/立案播报）与 ask 归页、busy 判据全走这一个口。 */
  chatSeatRoomOf = (projectId: string): string => {
    return this.chatTurnRoom.get(projectId) ?? this.lastHumanRoomOf(projectId);
  };

  /** T350 · 对话席此刻落进任务房的消息要盖的回复串标记：行内回复轮 ⇒ `{ logReply: { row } }`，否则空对象。 */
  private chatThreadMeta(projectId: string): { logReply?: { row: string } } {
    const row = this.chatTurnThread.get(projectId);
    return row && this.chatSeatRoomOf(projectId) === TASK_ROOM ? { logReply: { row } } : {};
  }

  /** 对话席起轮/收尾时钉·清本轮锚定页（assistant 经 deps 调；null = 清）。 */
  setChatTurnRoom = (projectId: string, room: string | null, thread?: { row: string } | null): void => {
    // T350 · 行内回复轮带 `thread`（只在锚定页是任务房时有意义）；清锚定页时一并清
    if (room === TASK_ROOM && thread?.row) this.chatTurnThread.set(projectId, thread.row);
    else this.chatTurnThread.delete(projectId);
    if (room) {
      this.chatTurnRoom.set(projectId, room);
      // 二调：typing 在 @ 到达/debounce 时就点亮了，那一帧的 room 只能按人声页猜；
      // 锚定页此刻才钉下（cron 轮 = 任务页）——补发一帧带正确 room 的 aiTyping，
      // 客户端把三点从人声页挪到任务页。防御式取 late（冒烟夹具可直构 hub 不走 init）。
      if ((this.late as LateDeps | undefined)?.assistant?.isBusy?.(projectId)) this.broadcastAiTyping(projectId, true);
    } else this.chatTurnRoom.delete(projectId);
  };

  /** 任务落页的唯一入口（引擎轮 / cron 指令 / 编排器补发共用）：未接手 **且** 无未作答
   *  ask 卡的打开页，没有就新开 Task 页。谓词在此闭包，调用方不许绕开阻塞跳过。 */
  resolveTaskRoom = (projectId: string): string => {
    return TASK_ROOM; // 双房定型（2026-09-01）：任务产出恒落固定 task 房
  };

  /** 消息构造用：默认页缺省不带（帧体积/老客户端语义都保持原样）。 */
  private roomField(room: string | undefined): { room?: string } {
    return room && room !== DEFAULT_CHAT_ROOM ? { room } : {};
  }

  /** ask/answer 行的归属页：引擎席 = 在途轮的目标页（轮内弹卡必在轮内），
   *  chat 席 = 最近人声页；服务端自发（seat null）落默认页。
   *  防御式取 late：冒烟夹具可直构 hub 不走 init()——归页缺席就回落人声页/默认页，
   *  绝不让归页装饰把 /internal/bug/file 这类主链路炸掉（anomaly-bug 冒烟实测）。 */
  private roomForSeat(projectId: string, seat: AskSeat): string {
    if (seat === "engine") {
      const turnRoom = (this.late as LateDeps | undefined)?.sessions?.currentTurnRoomOf?.(projectId) ?? null;
      return turnRoom ?? this.lastHumanRoomOf(projectId);
    }
    if (seat === "cron") return this.resolveTaskRoom(projectId);
    if (seat === "chat") return this.chatSeatRoomOf(projectId);
    return DEFAULT_CHAT_ROOM;
  }

  /**
   * B16：**同一条**回复随轮增长 —— 首次落库、之后原地更新正文与 parts，广播同 id。
   *
   * 客户端 `updateMessages` 本来就按 id 原位替换（它原是为 `chat.dequeue` 改 meta 写的），
   * 所以重播同 id 天然就是"更新这条消息"。**时间戳只在第一次算**：更新时再走一遍
   * 单调化会把 `createdAt` 越推越后，这条消息就会随着自己变长而不断往时间线下方跳。
   */
  upsertMessage = (m: ChatMessage, isFirst: boolean): void => {
    if (isFirst) {
      const last = this.lastMsgAt.get(m.projectId) ?? 0;
      if (m.createdAt <= last) m.createdAt = last + 1;
      this.lastMsgAt.set(m.projectId, m.createdAt);
    }
    this.canonicalizeRoom(m);
    this.db.upsertMessage(m);
    this.db.attachAuthorAvatars([m]);
    this.broadcast(m.projectId, { t: "msg", projectId: m.projectId, message: m });
  };

  /** 对话助手发言 → Chat（meta.chatAi 供下一轮转写识别自己的话；turnId 让客户端把同 id
   *  的流式草稿无缝替换成段消息 —— 真交替下一轮可多段，工具 chip 前各落一段 + 轮末余段）。
   *  `roomOverride`：会议流水线播报专用（2026-08-30 会议认页批）——整场会议钉在录音
   *  发起页，不跟对话席锚定页走；缺省照旧锚定页/最近人声页。 */
  postAssistantChatMessage = (projectId: string, text: string, turnId?: string, roomOverride?: string, opts?: { quietUnread?: boolean }): void => {
    this.persistMessage({
      id: newId("m"),
      projectId,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "text",
      text,
      // T350 · 行内回复轮的留痕（失败通告、Stop 回执等）同样挂在那一行下面；带 roomOverride 的调用（会议播报）不是对话席的轮内产出，不盖
      meta: { chatAi: true, ...(roomOverride === undefined ? this.chatThreadMeta(projectId) : {}) },
      turnId,
      createdAt: Date.now(),
      // 对话席的产出跟着本轮锚定页走（cron 任务轮 = 任务页，否则最近人声页）
      ...this.roomField(roomOverride ?? this.chatSeatRoomOf(projectId)),
    });
    // T6 未读标记：ChatAssistant（MAINTAIN 阶段）的真回复即"chat 对话回复"——标记时刻 +
    // 广播项目列表，让未在看该项目的用户 rail 行转未读（与 engine-chat drain 收尾同治）。
    // 2026-09-22 Ethan（直改）· `quietUnread`：**定时任务**的通告不打对勾（postCronTaskNotice 传入；每轮那一条走 postCronTaskLog，同口径）——
    // 消息照常落进任务面，只是不推进 lastChatReplyAt；chat（项目 / Assistant）与人手 @ 的引擎轮收尾照旧
    // 打勾（Auto-Run 编排走 persistMessage，从来不经这里盖章）。项目列表仍广播：fireCronJob 那一刻 touchProject 推进的 lastActiveAt 靠这一帧送到端上。
    if (!opts?.quietUnread) this.db.touchChatReply(projectId);
    this.broadcastProjects();
  };

  /** 项目删除路径用：取消该项目在跑的助手轮 + cron 席位轮并**等其退出**
   *  （防死后往已删项目写数据；cron 席 2026-09-01 起与助手同待遇）。 */
  cancelAssistantForProject = (projectId: string): Promise<void> => {
    return Promise.all([
      this.late.assistant.cancelProject(projectId, "delete"),
      this.late.cronSeat.cancelProject(projectId, "dispose"),
    ]).then(() => undefined);
  };

  /**
   * B16：对话助手一轮回复的**唯一那条消息**，随轮增长（首次插入、之后原地更新）。
   *
   * 取代了从前的「每个工具 chip 前落一段 + 轮末落余段 + 每次工具单独落一条 `kind:"tool"`」——
   * 那套写法让 57.3% 的轮在时间线上变成多条独立回复。工具活动现在住在 `meta.parts` 里，
   * 与正文按真实顺序排在同一条消息内部（客户端默认收起）。
   *
   * `chatAi: true` 必须保留：`discussionText` 认"这是我自己说过的话"走 `transcript.ts` 的 isOwnAssistantReply ——
   * 这个标记，或主对话房里带 turnId 的助手正文（引擎路由的回复）。cron 席位轮落在任务房，只靠这个标记进转写。
   */
  upsertAssistantReply = (projectId: string, id: string, text: string, parts: ReplyPart[], attachments: AttachmentRef[], turnId: string, isFirst: boolean, createdAt: number, quietUnread = false): number => {
    // 时间戳**只在第一次发布时定**，之后每次广播都复用它（返回值给调用方存着）。
    // 每次现取 `Date.now()` 的话：db 的 upsert 不动 `created_at`（行还是第一次那个），
    // 而广播帧带的是新值 —— 客户端 `updateMessages` 原位替换会把这个漂移值写进内存与
    // chatCache，于是同一条消息的显示时间随轮往后跳、且与库里的行对不上。
    // 引擎轮那侧本来就是这么钉的（`project-session.ts` 的 `s.reply.createdAt`），
    // 这里补齐成同构（review#2 minor）。
    const m: ChatMessage = {
      id,
      projectId,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "text",
      text,
      meta: { chatAi: true, parts, ...(attachments.length > 0 ? { attachments } : {}), ...this.chatThreadMeta(projectId) },
      turnId,
      createdAt: isFirst ? Date.now() : createdAt,
      // 首发钉页（本轮锚定页：cron 任务轮 = 任务页，否则最近人声页），随轮增长沿用同 id 的
      // 既有 room（db upsert 不动 room 列，但广播帧要自带——absorbIntoTurn 切段后新段
      // 以新锚定页首发，正好换页
      ...this.roomField(this.chatSeatRoomOf(projectId)),
    };
    this.upsertMessage(m, isFirst);
    // T6 未读标记：这条**就是** MAINTAIN 的"chat 对话回复"，它从前走 postAssistantChatMessage
    // 时是顺带 stamp 的；B16 把回复挪到这条路之后，少了这一步 rail 行就再也不会转未读。
    // 只在**第一次发布**时打（一轮一次，与从前每轮一条消息的频次一致）——
    // 随轮增长每次都 stamp 会把 broadcastProjects 打成刷屏。
    // 2026-09-22 Ethan（直改）· `quietUnread`（cron 起的轮）：首发照常广播项目列表，但不推进未读水位。
    if (isFirst) {
      if (!quietUnread) this.db.touchChatReply(projectId);
      this.broadcastProjects();
    }
    return m.createdAt; // 首发时可能被单调化调整过 —— 调用方存这个值，后续复用
  };

  /**
   * 2026-10-17 Ethan（直改）· 轮结束时再盖一次「最近回复时刻」：首发（上面 isFirst）盖的那一下多半落在用户还看着这个房的时刻 ——
   * 正在看的房永不标未读，离开时客户端又把 seen 推到离开那一刻（晚于首发）⇒ 离开后才跑完的轮对勾从来不亮。
   * ChatAssistant 的 finally 在本轮发布过回复段且不是 cron 静默轮时调（先于 typing 清除），离开后完成的轮就能亮；
   * 还看着的人不受影响（当前房不标；离开时 seen 照样盖过去）。
   */
  touchAssistantReplySettled = (projectId: string): void => {
    this.db.touchChatReply(projectId);
    this.broadcastProjects();
  };

  /**
   * 每个项目**最近一轮对话助手轮**的 turnId（B19）。
   *
   * 引擎轮的轮 id 一直随 `turn` 帧播给客户端，**对话助手轮没有** —— 它的 `turn` 恒 idle，
   * 客户端只有 `aiTyping` 这个**项目级布尔**可用。于是「这条 delta 属于哪一轮、那一轮收尾没有」
   * 在 chat 那条路上根本无从判断，客户端只能拿 `aiTyping` 近似，而它一为真就放行任何 turnId
   * 的 delta —— 终稿之后的迟到帧照样能开出一条草稿，那就是 B19 的幽灵气泡。
   *
   * `streamChatDelta` 是对话助手轮流式的**唯一出口**，所以在这里记一笔就够，
   * 不必把 turnId 一路穿进 `ChatAssistant` 的 typing 引用计数。
   */
  private lastChatTurn = new Map<string, string>();
  /** 正在跑的那一条对话助手轮（`undefined` = 此刻没有）。随 snapshot 下发，见 `liveChatTurn`。 */
  private liveChatTurn = new Map<string, string>();

  /** 每个房间此刻正在跑的工具调用（客户端"单行工具滚动位"的事实源；轮收尾即熄）。
   *  三席共用同一张表：chat 轮（broadcastAiTyping 收尾清）、staff 轮（staffTyping 收尾清）、
   *  引擎轮（project-session setTurn(idle) 经 toolTurnEnded 清）。快照带 elapsedMs ——
   *  切 tab/重连重订阅时秒表接着走，不清零（staff meeting 忙态被快照抹掉那课的预防针）。 */
  private liveToolByRoom = new Map<string, { turnId: string; name: string; summary: string; seq: number; at: number; room?: string; sub?: boolean; msgId?: string }>();

  /** 工具调用实时帧：滚动位整行替换；`seq` 同轮递增、新轮回 1（客户端以它驱动换行动画+秒表清零）。
   *  `room` = 该轮输出的标签页（引擎席传轮房、对话席由 main 接线时补最近人声页；staff 缺省）
   *  ——客户端只在活跃标签页匹配时渲染滚动位。`sub` = 子代理的调用（滚动位换紫色；缺省字段不下发）。
   *  `msgId`（2026-09-26 Ethan 报「ask 作答 / 补充之后 tools 刷新不见了」）= 这次调用折进的那条回复消息 id：
   *  切段（rotateReplyMessage）后的新段在首段正文前不发布（B18），客户端按「同轮最新 AI 文本消息」找会摸到旧消息
   *  （工具组已收口）⇒ 滚动位误让位、新段的工具全程不可见。帧与快照都带上它，客户端按 id 找：不在时间线上 = 独立点亮。 */
  broadcastToolUse = (roomId: string, turnId: string, name: string, summary: string, room?: string, sub?: boolean, msgId?: string): void => {
    const prev = this.liveToolByRoom.get(roomId);
    const seq = prev && prev.turnId === turnId ? prev.seq + 1 : 1;
    const subField = sub ? { sub: true } : {};
    const msgField = msgId ? { msgId } : {};
    this.liveToolByRoom.set(roomId, { turnId, name, summary, seq, at: Date.now(), ...this.roomField(room), ...subField, ...msgField });
    this.broadcast(roomId, { t: "tooluse", projectId: roomId, turnId, name, summary, seq, ...this.roomField(room), ...subField, ...msgField });
  };

  /** 2026-09-27（Ethan 报：工具在跑时补充一条消息，滚动位不见了、换下一个工具才回来）。插话并入会把在途回复切段：
   *  旧消息的工具组当场收口、后续输出换一条新消息。那次调用若**还在跑**，滚动位仍指着旧消息 id ⇒ 客户端见它的工具组已
   *  收口就让位给总结行，直到下一次工具调用才重新点亮（92680f31 只治了切段**之后**才开始的调用）。
   *  这里把滚动位跟到新段：同一 seq、同一起点，只换 msgId 再发一帧（`elapsedMs` 让客户端秒表接着走）；快照同源。
   *  只认"同一轮 + 指着旧消息"的那一枚 —— 别席（chat / 引擎并行）的滚动位不连坐。 */
  retargetLiveTool = (roomId: string, turnId: string, fromMsgId: string, toMsgId: string): void => {
    const cur = this.liveToolByRoom.get(roomId);
    if (!cur || cur.turnId !== turnId || cur.msgId !== fromMsgId) return;
    this.liveToolByRoom.set(roomId, { ...cur, msgId: toMsgId });
    this.broadcast(roomId, { t: "tooluse", projectId: roomId, turnId, name: cur.name, summary: cur.summary, seq: cur.seq, ...this.roomField(cur.room), ...(cur.sub ? { sub: true } : {}), msgId: toMsgId, elapsedMs: Math.max(0, Date.now() - cur.at) });
  };

  /** 轮收尾 ⇒ 滚动位熄灭。带 turnId 时熄属于这一轮的（并行的 chat/引擎轮互不连坐）；
   *  不带 turnId（工具-only 的 chat 轮连一条 delta 都没流过，lastChatTurn 是空的）时按
   *  chat- 前缀兜底——staff（stt）/引擎轮的滚动位不被误熄。
   *  2026-08-27 Meng 报「run 结束 TaskOutput 秒表还在走」：引擎轮被看门狗杀掉重试后，
   *  旧轮点亮的滚动位没有任何人来熄（旧轮从未走到 idle，精确匹配永远错过）。引擎轮
   *  是串行的——引擎轮收尾时残留的**另一枚**引擎滚动位只能是被杀旧轮的孤儿，一并熄灭；
   *  chat-/stt 滚动位（可与引擎轮并行）仍不连坐。 */
  toolTurnEnded = (roomId: string, turnId?: string, fallbackPrefix?: string): void => {
    const cur = this.liveToolByRoom.get(roomId);
    if (!cur) return;
    const isChatLike = (id: string) => id.startsWith("chat-") || id.startsWith("stt");
    if (turnId) {
      const orphanEngine = !isChatLike(turnId) && !isChatLike(cur.turnId);
      if (cur.turnId !== turnId && !orphanEngine) return;
    } else if (fallbackPrefix ? !cur.turnId.startsWith(fallbackPrefix) : false) return;
    this.liveToolByRoom.delete(roomId);
  };

  /** 快照里的 liveTool 段（项目房/staff 房共用装配）。 */
  private liveToolSnapshotOf(roomId: string): { liveTool: { turnId: string; name: string; summary: string; seq: number; elapsedMs: number; room?: string; sub?: boolean; msgId?: string } } | Record<string, never> {
    const lt = this.liveToolByRoom.get(roomId);
    return lt ? { liveTool: { turnId: lt.turnId, name: lt.name, summary: lt.summary, seq: lt.seq, elapsedMs: Date.now() - lt.at, ...this.roomField(lt.room), ...(lt.sub ? { sub: true } : {}), ...(lt.msgId ? { msgId: lt.msgId } : {}) } } : {};
  }

  /** 对话助手的流式增量（与引擎轮共用 delta 帧 / 客户端草稿管线）。 */
  streamChatDelta = (projectId: string, turnId: string, text: string): void => {
    this.lastChatTurn.set(projectId, turnId);
    this.liveChatTurn.set(projectId, turnId);
    this.broadcast(projectId, { t: "delta", projectId, turnId, text, ...this.roomField(this.chatSeatRoomOf(projectId)) });
  };

  /**
   * GenkiAI（对话助手）工作中 → 广播 aiTyping（客户端显示加载动画）。
   * **收尾那一发带上刚结束那轮的 turnId**（B19）：客户端据此把该轮记进「已收尾」，
   * 此后它的迟到 delta 一律不许再开草稿。起头那一发没有 turnId，也不需要。
   */
  broadcastAiTyping = (projectId: string, active: boolean): void => {
    const endedTurn = active ? undefined : this.lastChatTurn.get(projectId);
    if (!active) {
      this.lastChatTurn.delete(projectId);
      this.liveChatTurn.delete(projectId); // 收尾了 ⇒ 不再是「正在跑的那一条」
      this.toolTurnEnded(projectId, endedTurn, "chat-"); // 这一轮的工具滚动位一并熄灭
    }
    // 二调：active 那一发带上对话席此刻的输出页——三点/typing 条只在那一页转，
    // 新建的空白页不再跟着转（默认页照 roomField 惯例缺省）。
    this.broadcast(projectId, { t: "aiTyping", projectId, active, ...(endedTurn ? { turnId: endedTurn } : {}), ...(active ? this.roomField(this.chatSeatRoomOf(projectId)) : {}) });
  };

  /** boot 清扫 incomplete（引擎锁真身在 ProjectSessionManager —— runExclusive 瓶颈级拦截；
   *  这里只是消息分支的前置友好回执，真正的安全边界不依赖它）。 */
  private engineLocked(): boolean {
    return this.late.sessions.isEngineLocked();
  }

  private rejectSweepIncomplete(ws: WebSocket): void {
    this.sendTo(ws, {
      t: "err",
      code: "sweep_incomplete",
      message: engineLockedUserText(this.late.sessions.engineLockReason()),
    });
  }

  /**
   * Feature/Bug 队列的权威写入面。UI 的 WS 帧、Chat AI 的 loopback MCP、Requirement
   * Clerk 自动归档都只能调用这一组方法；running 闸、状态白名单、指令长度与广播因此不会漂成
   * 三份。`projectId` 永远由宿主会话解析，调用方不能借 itemId 跨项目。
   */
  queueList(projectId: string): QueueItem[] {
    return this.registry.get(projectId) ? this.db.listQueue(projectId) : [];
  }

  queueAdd(
    projectId: string,
    input: { itemType: unknown; title: unknown; detail: unknown; externalKey?: string; source?: string },
    actor: QueueActor,
    opts: { dedupeLiveTitle?: boolean; broadcast?: boolean; placeFront?: boolean } = {},
  ): QueueWriteResult {
    const record = this.registry.get(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    if (input.itemType !== "feature" && input.itemType !== "bug") {
      return { ok: false, code: "bad_request", message: "Item type must be feature or bug." };
    }
    const titleCheck = checkQueueTitle(input.title);
    if (!titleCheck.ok) return { ok: false, code: "too_long", message: titleCheck.message };
    const title = titleCheck.value;
    if (!title) return { ok: false, code: "bad_request", message: "A title is required." };
    const detailCheck = checkQueueDetails(input.detail);
    if (!detailCheck.ok) return { ok: false, code: "too_long", message: detailCheck.message };
    if (opts.dedupeLiveTitle) {
      const key = title.toLowerCase();
      const existing = this.db
        .listQueue(record.id)
        .find((q) => (q.status === "pending" || q.status === "running") && q.title.trim().toLowerCase() === key);
      if (existing) return { ok: true, item: existing, created: false };
    }
    const now = Date.now();
    const item: QueueItem = {
      id: newId("q"),
      projectId: record.id,
      type: input.itemType,
      title,
      detail: detailCheck.value,
      status: "pending",
      // genkiai-issue `--priority P0` 排队首；其余照旧追加到队尾
      orderIdx: opts.placeFront ? this.db.firstQueueOrder(record.id) : this.db.nextQueueOrder(record.id),
      createdBy: actor.id,
      createdByName: actor.name,
      ...(actor.submitterId === null ? {} : { submitterId: actor.submitterId ?? actor.id }),
      ...(input.externalKey ? { externalKey: input.externalKey } : {}),
      ...(input.source ? { source: input.source } : {}),
      createdAt: now,
      updatedAt: now,
      phase: null,
      runLog: [],
    };
    this.db.insertQueueItem(item);
    if (actor.authoredBy) this.db.setQueueAuthoredBy(item.id, actor.authoredBy);
    if (opts.broadcast !== false) this.broadcastQueue(record.id);
    return { ok: true, item, created: true };
  }

  queueUpdate(
    projectId: string,
    itemId: string,
    patch: { title?: unknown; detail?: unknown; type?: unknown; status?: unknown },
    actor: QueueActor,
  ): QueueWriteResult {
    const record = this.registry.get(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    const item = this.db.getQueueItem(itemId);
    if (!item || item.projectId !== record.id) return { ok: false, code: "no_item", message: "That queue item does not exist in this project." };
    if (item.status === "running") {
      const orphanRequeue =
        !this.late.orchestrator.isActive(record.id) &&
        patch.status === "pending" &&
        patch.title === undefined &&
        patch.detail === undefined &&
        patch.type === undefined;
      if (!orphanRequeue) return { ok: false, code: "item_running", message: "Running tasks cannot be edited or deleted." };
      if (this.engineLocked()) {
        return {
          ok: false,
          code: "sweep_incomplete",
          message: engineLockedUserText(this.late.sessions.engineLockReason()),
        };
      }
    }
    // Validate the complete patch before touching the item.  Falling back to the old
    // title made a whitespace-only edit look successful: updatedAt advanced and a
    // queue broadcast went out even though the requested value was rejected.
    const titleCheck = patch.title === undefined ? undefined : checkQueueTitle(patch.title);
    if (titleCheck && !titleCheck.ok) return { ok: false, code: "too_long", message: titleCheck.message };
    const title = titleCheck?.value;
    if (title !== undefined && !title) return { ok: false, code: "bad_request", message: "A title is required." };
    let detail: string | undefined;
    if (patch.detail !== undefined) {
      const check = checkQueueDetails(patch.detail);
      if (!check.ok) return { ok: false, code: "too_long", message: check.message };
      detail = check.value;
    }
    if (patch.type !== undefined) {
      if (patch.type !== "feature" && patch.type !== "bug") return { ok: false, code: "bad_request", message: "Item type must be feature or bug." };
    }
    if (patch.status !== undefined) {
      if (typeof patch.status !== "string" || !CLIENT_QUEUE_STATUSES.has(patch.status)) {
        return { ok: false, code: "bad_status", message: "That queue status cannot be set by a client." };
      }
    }
    // 内容/类型**实际变化**才作废相位定格（2026-08-18，review#1 major#6）：续跑的前提
    // （同一份判据、同一个范围）不再成立时才清。判"字段在场"不行 —— 两端编辑器保存时
    // 总是带全 title/detail/type，那会让「打开看看又原样保存」也清掉续跑进度。
    // 仅改 status（恢复按钮）不清 —— 那正是续跑的入口。
    const contentChanged =
      (title !== undefined && title !== item.title) ||
      (detail !== undefined && detail !== item.detail) ||
      (patch.type !== undefined && patch.type !== item.type);
    if (title !== undefined) item.title = title;
    if (detail !== undefined) item.detail = detail;
    if (patch.type !== undefined) item.type = patch.type;
    if (contentChanged) item.resumePhase = null;
    // 内容换了 ⇒ 担保跟着换人（或作废），同 cronUpdate
    if (contentChanged) this.db.setQueueAuthoredBy(item.id, actor.authoredBy ?? null);
    if (patch.status !== undefined) {
      if (patch.status === "pending" && item.status !== "pending") {
        item.error = undefined;
        // 出归档 ⇒ 定格作废（review#1）：归档是比"改一个字"更强的放弃信号，且弃置期间
        // 分支可能已 revert 掉上一轮相位的产物 —— 续跑会对着不存在的前相产物打闸。
        if (item.status === "archived") item.resumePhase = null;
        item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `Requeued for retry by ${actor.name}` }];
        // A4-2 · **非作者**把条目恢复到 pending ⇒ 作废担保（authored_by 设 null）：否则 Auto-Run 到点会按原作者开他的
        // 云浏览器而没有本人新同意（auto-run.ts browserPrincipalOf 读 queueAuthoredBy）。本人自己恢复 ⇒ 保留。
        // 内容改动的转移作者已在上面处理（contentChanged ⇒ setQueueAuthoredBy），这里只管「纯状态恢复」这一路。
        if (!contentChanged) {
          const curAuthor = this.db.queueAuthoredBy(item.id);
          if (curAuthor && curAuthor !== actor.authoredBy) this.db.setQueueAuthoredBy(item.id, null);
        }
      }
      item.status = patch.status as QueueItemClientStatusPatch;
    }
    item.updatedAt = Date.now();
    this.db.updateQueueItem(item);
    this.broadcastQueue(record.id);
    return { ok: true, item };
  }

  queueRemove(projectId: string, itemId: string): QueueWriteResult {
    const record = this.registry.get(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    const item = this.db.getQueueItem(itemId);
    if (!item || item.projectId !== record.id) return { ok: false, code: "no_item", message: "That queue item does not exist in this project." };
    if (item.status === "running") return { ok: false, code: "item_running", message: "Running tasks cannot be deleted." };
    this.db.deleteQueueItem(item.id);
    this.broadcastQueue(record.id);
    return { ok: true, item };
  }

  /**
   * genkiai-issue（2026-09-04 Meng）：外部系统按**稳定键**写看板 —— 键不存在就建（可排队首），存在就原地改
   * 标题/正文/类型，永不重复；`created` 让调用方分得清"新增了几条 / 更新了几条"。
   * 存在的条目**不动状态**：running 由 queueUpdate 拒；archived 也不自动复活（要不要捞回来留给人，
   * 外部同步只负责内容）。同一条外部任务在本项目里只有这一行，这是 db 层 partial UNIQUE 钉死的不变量。
   */
  queueUpsertExternal(
    projectId: string,
    input: { externalKey: string; itemType: unknown; title: unknown; detail: unknown; source: string | null; placeFront: boolean },
    actor: QueueActor,
  ): QueueWriteResult {
    const record = this.registry.get(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    const existing = this.db.getQueueItemByExternalKey(record.id, input.externalKey);
    if (!existing) {
      // review#1 minor：正文就是 Auto-Run 派发时的 prompt，新建时必须非空 —— 空正文的条目跑起来等于空指令。
      // 更新分支不强求（只改标题/类型/状态是合法同步）。
      if (typeof input.detail !== "string" || !input.detail.trim()) {
        return { ok: false, code: "bad_request", message: "A body (detail) is required when creating a work item — it is the prompt Auto-Run will execute." };
      }
      return this.queueAdd(
        record.id,
        { itemType: input.itemType, title: input.title, detail: input.detail, externalKey: input.externalKey, ...(input.source ? { source: input.source } : {}) },
        actor,
        { placeFront: input.placeFront },
      );
    }
    const patch: { title?: unknown; detail?: unknown; type?: unknown } = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.detail !== undefined) patch.detail = input.detail;
    if (input.itemType !== undefined) patch.type = input.itemType;
    const out = this.queueUpdate(record.id, existing.id, patch, actor);
    return out.ok ? { ...out, created: false } : out;
  }

  /**
   * genkiai-issue 的 open/done 两态同步。open ⇒ pending（复用 queueUpdate 的 requeue 语义：清 error、记审计行，
   * 出归档也走它）；done ⇒ done，并在 runLog 记一行 note 说明是**外部同步标记**的、不是 Auto-Run 跑完的。
   * running 一律拒 —— 正在跑的作业不能被外部账本改判。已是目标态则原样返回（幂等，同步任务反复跑不刷时间戳）。
   */
  queueSetExternalStatus(projectId: string, itemId: string, status: "open" | "done", actor: QueueActor, source: string | null): QueueWriteResult {
    const record = this.registry.get(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    const item = this.db.getQueueItem(itemId);
    if (!item || item.projectId !== record.id) return { ok: false, code: "no_item", message: "That queue item does not exist in this project." };
    if (item.status === "running") return { ok: false, code: "item_running", message: "Running tasks cannot be re-flagged; wait for the run to finish." };
    if (status === "open") {
      if (item.status === "pending") return { ok: true, item };
      return this.queueUpdate(record.id, item.id, { status: "pending" }, actor);
    }
    if (item.status === "done") return { ok: true, item };
    item.status = "done";
    item.phase = null;
    item.error = undefined;
    item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `Marked done by ${source ?? "external"} sync (via ${actor.name})` }];
    item.updatedAt = Date.now();
    this.db.updateQueueItem(item);
    this.broadcastQueue(record.id);
    return { ok: true, item };
  }

  queueReorder(
    projectId: string,
    orderedIds: readonly string[],
    options: { strictIds?: boolean; rejectRunning?: boolean } = {},
  ): QueueWriteResult {
    const record = this.registry.get(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    const items = this.db.listQueue(record.id);
    const byId = new Map(items.map((item) => [item.id, item]));
    if (options.strictIds) {
      if (new Set(orderedIds).size !== orderedIds.length) {
        return { ok: false, code: "bad_request", message: "Queue item ids must be unique." };
      }
      const missing = orderedIds.find((id) => !byId.has(id));
      if (missing) return { ok: false, code: "no_item", message: `Queue item ${missing} does not exist in this project.` };
      if (orderedIds.length !== items.length) {
        return { ok: false, code: "bad_request", message: "Strict reorder must include every queue item exactly once." };
      }
    }
    if (options.rejectRunning) {
      const running = orderedIds.find((id) => byId.get(id)?.status === "running");
      if (running) return { ok: false, code: "item_running", message: "Running tasks cannot be reordered." };
    }
    // T211 · **先并成全量序，再对全员赋紧凑号** —— 从前只给名单内的 id 赋 1..N，名单外的
    // （客户端还没见到的新条目 / 本地乐观行被过滤掉的）保留旧 orderIdx：旧稀疏号与新紧凑号
    // **碰撞**后按 created_at 破平，被夹进名单序列中间（探针实锤：部分重排 [q2,q3,q4] 时
    // 名单外的 running q1 带着旧 orderIdx=2 落到了第 2 位）。用户看到的正是"我拖的是别的，
    // 运行中的第一条却自己变位"——相位切换只是把这份已被写乱的次序重新画出来。
    // 归并语义与两端客户端的可见序→全量序映射同构：名单内成员按新序依次填回它们
    // 在当前全量序里占的位置，名单外的纹丝不动；随后 1..N 全员紧凑赋号，杜绝一切碰撞。
    // T211 · running 行视同"名单外"（钉住原槽）：UI 的锁只关得住"从锁定行起拖"，关不住
    // "把别的行拖过锁定行"——那种 payload 会把 running 的新位置一并送来；REST 路径有
    // rejectRunning 整单拒绝，WS 路径选择**钉住而非拒绝**：用户对可动行的意图照常生效，
    // 锁定行寸步不动（与 shared 端 pinLockedInOrder 同一契约，这里是防旧客户端的第二道）。
    const listed = orderedIds.filter((id) => byId.has(id) && byId.get(id)!.status !== "running");
    const listedSet = new Set(listed);
    let li = 0;
    const fullOrder = items.map((item) => item.id).map((id) => (listedSet.has(id) ? listed[li++]! : id));
    let idx = 1;
    for (const id of fullOrder) {
      const item = byId.get(id)!;
      if (item.orderIdx !== idx) {
        item.orderIdx = idx;
        // 刻意**不动 updatedAt**（2026-08-26）：`sortQueueForDisplay` 的已了结分区按 updatedAt
        // 排、归档时间戳也读它 —— 重排只是换位置，从前每拖一下就给全队列盖章，拖拽期间
        // done/归档行跟着洗牌，正是 web"拖拽时上下跳动"的一半病根。
        this.db.updateQueueItem(item);
      }
      idx++;
    }
    this.broadcastQueue(record.id);
    return { ok: true, items: this.db.listQueue(record.id) };
  }

  /**
   * 2026-09-23 · 队列语义查重口（Jev，见 queue-dedupe.ts）。studio 接线时注入；null = 没配 key / mock 引擎 ⇒
   * 只剩标题全等查重，行为与接入前一字不差。刻意用 setter 而不是构造参数：十来支冒烟直接 `new Hub(...)`。
   */
  private semanticDedupe: SemanticDedupe | null = null;

  setSemanticDedupe(dedupe: SemanticDedupe | null): void {
    this.semanticDedupe = dedupe;
  }

  /**
   * 立案前的语义查重：新条目和哪条**未完结**项是同一件事。判不了 / 没命中 / 输入本身不合法 ⇒ null，
   * 调用方照常走 `queueAdd`（非法输入由它给出原有的拒绝码）。标题全等的那种也交还 `queueAdd` —— 它自己会命中。
   * 命中后**回读**那一条（audit @ 5b7c587b R0）：候选是 await 之前的快照，Jev 判的这几百毫秒到 4s 里它可能已做完 /
   * 归档 / 删除 / 改了标题 —— 那就不算重复，照常入队，不能拿一条已不在队里的旧项把新活吞掉。
   * 调用方拿到结果后须**同步**落定（入队或写回执），中间不再 await。
   */
  async semanticDuplicateOf(
    projectId: string,
    input: { itemType: unknown; title: unknown; detail: unknown },
    timeoutMs?: number,
    /** T311 ② · 并进查重那几行日志的字段（`/internal/queue/manage` 传本请求的 rid） */
    logFields?: Readonly<Record<string, string>>,
  ): Promise<SemanticDuplicate | null> {
    if (!this.semanticDedupe) return null;
    const record = this.registry.get(projectId);
    if (!record || (input.itemType !== "feature" && input.itemType !== "bug")) return null;
    const titleCheck = checkQueueTitle(input.title);
    if (!titleCheck.ok || !titleCheck.value) return null;
    const detailCheck = checkQueueDetails(input.detail);
    if (!detailCheck.ok) return null;
    const key = titleCheck.value.toLowerCase();
    const live = this.db.listQueue(record.id).filter((q) => q.status === "pending" || q.status === "running");
    if (live.some((q) => q.title.trim().toLowerCase() === key)) return null;
    const hit = await this.semanticDedupe(record.id, { title: titleCheck.value, detail: detailCheck.value }, live, timeoutMs, logFields);
    if (!hit) return null;
    const fresh = this.db.getQueueItem(hit.item.id);
    if (!fresh || fresh.projectId !== record.id || (fresh.status !== "pending" && fresh.status !== "running") || fresh.title !== hit.item.title) {
      log.info("semantic duplicate dropped — the matched item changed while Jev was judging", { project: record.id, item: hit.item.id, status: fresh?.status ?? "gone" });
      return null;
    }
    return { item: fresh, confidence: hit.confidence };
  }

  /**
   * `fileChatItems` 的语义查重版（会议立案走这里）。逐条：先问 Jev，命中就不入队并在
   * 聊天里说明「已有同一件事」（语义合并不像标题全等那样一眼可见，静默吞掉会让人以为立案丢了）；
   * 没命中就单条入队 —— 同一块里后一条也能查到前一条刚建的项。
   * audit @ 5b7c587b R1：助手的回复收尾排在这一步后面，Jev 挂起时逐条各等 4s 会把最后一段压住几十秒 ⇒ 整批一个
   * 总预算（花完后剩下的只走标题全等查重），失败后的熔断在 `jevQueueDedupe` 里；队列广播攒到最后发一次。
   */
  fileChatItemsChecked = async (projectId: string, items: MeetingFiledItem[], roomOverride?: string): Promise<number> => {
    if (!this.semanticDedupe) return this.fileChatItems(projectId, items, roomOverride);
    const deadline = Date.now() + SEMANTIC_DEDUPE_BATCH_BUDGET_MS;
    let filed = 0;
    let unchecked = 0;
    for (const it of items) {
      // 剩不到半秒就不再发请求：冷连接都回不来，只会白等。
      const left = deadline - Date.now();
      let dup: SemanticDuplicate | null = null;
      if (left >= 500) {
        dup = await this.semanticDuplicateOf(projectId, { itemType: it.type, title: it.title, detail: it.detail }, Math.min(left, SEMANTIC_DEDUPE_TIMEOUT_MS));
      } else {
        unchecked += 1;
      }
      if (!dup) {
        filed += this.fileChatItemsQuiet(projectId, [it], roomOverride);
        continue;
      }
      this.persistMessage({
        id: newId("m"),
        projectId,
        authorId: "orchestrator",
        authorName: "Requirement Clerk",
        kind: "run",
        text: this.teamText(projectId, "Not queued: **{title}** is the same work as the open item **{existing}**", { title: it.title, existing: dup.item.title }),
        meta: { ui: { tone: "info", icon: "pin" } },
        createdAt: Date.now(),
        ...this.roomField(roomOverride === TASK_ROOM ? TASK_ROOM : this.chatSeatRoomOf(projectId)),
      });
    }
    if (unchecked > 0) log.warn("semantic dedupe budget spent — rest of the batch filed on title dedupe only", { project: projectId, unchecked, budgetMs: SEMANTIC_DEDUPE_BATCH_BUDGET_MS });
    if (filed > 0) this.broadcastQueue(projectId);
    return filed;
  };

  /** 会议勾选定案的事项 → **直接**写入 Feature/Bug 队列（无草稿、无二次归纳）。
   *  聊天席不走这里：对话里只有用户明确要求时，席位才经 `queue_items` create 立案。
   *  提交者身份走结构（submitterId，由转录名字解析，不进 detail 文本）；
   *  以标题对未完结项去重（重新处理同一场会议可能重复立案）。返回实际入队条数。
   *  roomOverride（audit#2 @ 55028634 F2 · 会议认页）：会议立案的 Clerk 回执钉回录音
   *  发起页；缺省时回执跟对话席当前锚定页走。 */
  fileChatItems = (projectId: string, items: MeetingFiledItem[], roomOverride?: string): number => {
    const filed = this.fileChatItemsQuiet(projectId, items, roomOverride);
    if (filed > 0) this.broadcastQueue(projectId);
    return filed;
  };

  /** `fileChatItems` 去掉末尾的队列广播：批量路（`fileChatItemsChecked`）逐条入队、最后统一广播一次。 */
  private fileChatItemsQuiet(projectId: string, items: MeetingFiledItem[], roomOverride?: string): number {
    let filed = 0;
    for (const it of items) {
      const submitter = it.submitter ? this.db.findProjectUserByName(projectId, it.submitter) : null;
      const out = this.queueAdd(
        projectId,
        { itemType: it.type, title: it.title, detail: it.detail },
        // 会议立案没有「起这一轮的真人」可担保 ⇒ 不带 authoredBy
        { id: "chat", name: it.submitter ?? "GenkiAI", submitterId: submitter?.id ?? null },
        { dedupeLiveTitle: true, broadcast: false },
      );
      if (!out.ok || !out.created) continue;
      filed += 1;
      const kind = it.type === "bug" ? "Bug" : "Feature";
      this.persistMessage({
        id: newId("m"),
        projectId,
        authorId: "orchestrator",
        authorName: "Requirement Clerk",
        kind: "run",
        text: this.teamText(
          projectId,
          it.submitter ? `Queued as ${kind}: **{title}** (raised by {name})` : `Queued as ${kind}: **{title}**`,
          it.submitter ? { title: it.title, name: it.submitter } : { title: it.title },
        ),
        meta: { ui: { tone: "success", icon: "pin" } },
        createdAt: Date.now(),
        // 没带显式页时立案播报跟对话席当前锚定页走（对话正在哪页进行就落哪页）。
        // 会议路带显式页（发起页）——过 knownRoom 校验，页已关回落对话席逻辑。
        ...this.roomField(roomOverride === TASK_ROOM ? TASK_ROOM : this.chatSeatRoomOf(projectId)),
      });
      // T184 · 立案播报属任务自动消息，白名单外不推（push-policy.ts）
      // ——聊天里的定案消息与 broadcastQueue 照旧，队列/时间线上都看得见。
    }
    return filed;
  }

  /**
   * T74 主项目异常归档：格式化、原子去重、持久化、Clerk 消息、push 与 queue broadcast
   * 必须在同一宿主入口收口。MCP 工具只负责传当前轮证据，不能自行声称「已归档」。
   */
  fileAnomalyBug = (
    input: AnomalyInput,
    context: AnomalyContext & { triage: AnomalyTriageResult; turnEvidence: AnomalyEvidenceSnapshot },
  ): { created: boolean; item: QueueItem; stageMs: { dedupe: number; file?: number } } => {
    // T263 · 分段计时交给路由的慢行（`/internal/bug/file` 的 stages）：dedupe = 格式化 + anomalyKey 原子查重写库，file = 立案消息落库 + 广播
    const t0 = Date.now();
    const prepared = prepareAnomalyBug(input, context);
    const outcome = this.db.insertAnomalyQueueItem({
      id: newId("q"),
      projectId: context.projectId,
      title: prepared.title,
      detail: prepared.detail,
      anomalyKey: prepared.anomalyKey,
      createdAt: Date.now(),
    });
    const t1 = Date.now();
    if (!outcome.inserted) return { created: false, item: outcome.item, stageMs: { dedupe: t1 - t0 } };

    this.persistMessage({
      id: newId("m"),
      projectId: context.projectId,
      authorId: "orchestrator",
      authorName: "Requirement Clerk",
      kind: "run",
      text: this.teamText(context.projectId, "Auto-filed as Bug: **{title}**", { title: outcome.item.title }),
      // 异常立案跟着出事那一席的输出页走（引擎席 = 轮房，对话席 = 人声页）
      ...this.roomField(this.roomForSeat(context.projectId, context.seat === "engine" ? "engine" : "chat")),
      meta: {
        ui: { tone: "success", icon: "pin" },
        anomaly: { turnId: context.turnId, seat: context.seat },
        // Server-authored, sanitized evidence lives in the existing transcript so a later
        // reconciliation can use it without trusting the editable Bug title/detail.
        anomalyEvidence: context.turnEvidence,
      },
      turnId: context.turnId,
      createdAt: Date.now(),
    });
    // T184 · 异常立案播报同上：白名单外不推，聊天消息 + broadcastQueue 照旧。
    this.broadcastQueue(context.projectId);
    return { created: true, item: outcome.item, stageMs: { dedupe: t1 - t0, file: Date.now() - t1 } };
  };

  /**
   * 2026-09-21 · 宿主 init 工具面对账的立案口（`engine/tool-contract.ts` 的 gap sink）。与 `fileAnomalyBug` 同一张
   * 原子去重表、同一种播报，但**不过模型闸**：证据是 CLI init 帧。主项目不存在（租户实例）⇒ 只有那条 WARN，不立案
   * —— 与「异常立案只在主项目」同一边界。缺几个名字立几条（身份 = CLI 版本 + 名字）。
   */
  fileToolContractGap = (gap: { cliVersion: string; missing: readonly string[]; projectId: string | null; turnId: string | null }): number => {
    if (!this.registry.get(MAIN_PROJECT_ID)) return 0;
    let filed = 0;
    for (const tool of gap.missing) {
      const prepared = prepareToolContractGapBug({ cliVersion: gap.cliVersion, tool, projectId: gap.projectId, turnId: gap.turnId });
      const outcome = this.db.insertAnomalyQueueItem({
        id: newId("q"),
        projectId: MAIN_PROJECT_ID,
        title: prepared.title,
        detail: prepared.detail,
        anomalyKey: prepared.anomalyKey,
        createdAt: Date.now(),
      });
      if (!outcome.inserted) continue;
      filed++;
      this.persistMessage({
        id: newId("m"),
        projectId: MAIN_PROJECT_ID,
        authorId: "orchestrator",
        authorName: "Requirement Clerk",
        kind: "run",
        text: this.teamText(MAIN_PROJECT_ID, "Auto-filed as Bug: **{title}**", { title: outcome.item.title }),
        ...this.roomField(this.roomForSeat(MAIN_PROJECT_ID, "chat")),
        meta: { ui: { tone: "success", icon: "pin" } },
        createdAt: Date.now(),
      });
    }
    if (filed > 0) this.broadcastQueue(MAIN_PROJECT_ID);
    return filed;
  };

  /**
   * T81 one-time historical reconciliation. This stays beside `fileAnomalyBug` so anomaly identity,
   * running protection, persistence and queue broadcast remain one host-owned boundary. Retained
   * real/uncertain items receive an existing runLog note; archived items remain readable and are
   * never deleted.
   */
  applyHistoricalAnomalyTriage = (
    projectId: string,
    itemId: string,
    triage: AnomalyTriageResult,
  ): QueueWriteResult => {
    if (!this.registry.get(projectId)) return { ok: false, code: "no_project", message: "Project does not exist." };
    const candidate = this.db.listActiveAnomalyQueueItems(projectId).find(({ item }) => item.id === itemId);
    if (!candidate) return { ok: false, code: "no_item", message: "That live auto-discovered Bug no longer exists." };
    const item = candidate.item;
    if (item.status === "running") return { ok: false, code: "item_running", message: "Running auto-discovered Bugs cannot be triaged or archived." };
    // Settled rows are idempotent no-ops. A row carrying only `fallback` notes was never judged by any
    // model, so it stays writable for the bounded T82 metadata-only retry.
    if (hasSettledHistoricalTriage(item)) {
      return { ok: true, item };
    }
    item.runLog = [
      ...item.runLog,
      {
        at: Date.now(),
        phase: "note",
        summary: `${HISTORICAL_TRIAGE_NOTE_PREFIX} ${triage.verdict} via ${triage.model}/${triage.effort} (${triage.status}) — ${triage.reason}`,
      },
    ];
    if (triage.verdict === "exploratory_attempt") item.status = "archived";
    item.updatedAt = Date.now();
    this.db.updateQueueItem(item);
    this.broadcastQueue(projectId);
    return { ok: true, item };
  };

  /** 门禁卡作答：Approve 精确匹配才推进；Reject/自由文本作为修订反馈回给模型。 */
  private async handleGateAnswer(ws: WebSocket, ctx: ClientCtx, ask: AskRequest, rawAnswer: string): Promise<void> {
    const record = this.registry.get(ask.projectId);
    const gate = ask.gate!;
    // A4-1 · gate 卡也**面向模型**（批准切阶段、反馈回灌模型都驱动那一轮）——别人替发起人答时，同样当场撤掉本轮云浏览器发起人（review #21 ②）：
    // 此前 gate 答案在 onFrame 里先 `return` 再到普通卡的撤回块，于是整条 gate 路径绕过了撤回，别人的反馈能借着发起人已登录的浏览器去指挥后续。
    // 放在**任何 await / claim / 切阶段之前**现查现撤（引擎席把手，browser-access.ts）：撤在反馈送回引擎之前，轮已结束 ⇒ 把手回 null、天然无副作用。
    {
      const handle = this.asks.browserPrincipalOf(ask.id);
      const principal = handle?.principal() ?? null;
      if (handle && principal && ctx.user.id !== principal) {
        const dropped = handle.drop();
        if (dropped) log.info("cloud browser principal dropped", { projectId: ask.projectId, askId: ask.id, principal: dropped, by: ctx.user.id, reason: "gate-answered-by-other" });
      }
    }
    // 2026-09-24 uid 隔离：PLAN.md 账本计数要经项目单元的助手读（async）。**在占卡之前**读完 —— 从 claim 到 settle 的那段仍是同步的，
    // 与之前一样没有窗口给第二次点击 / 回拨插队。
    const planTasks = record && rawAnswer === GATE_APPROVE_LABEL && (gate === "C" || gate === "develop") ? await this.phase.planTaskCount(record) : -1;
    // 2026-10-30 自节点 review#3 · 读账本的空当里被踢 ⇒ 不占卡、不切阶段、不回灌模型
    if (this.chatConnGone(ctx, "gate.answer")) return;
    /**
     * 占住这张卡；占不住就**一步副作用都不做**（review #1 major）。
     * 此前 `approveGate`（改项目相位！）跑在投递之前、且投递的返回值被丢掉 ⇒
     * 一次孤儿/过期的 Approve 点击照样能把相位改掉，而答案根本没人收。
     */
    const claim = (): { ok: boolean; claimed?: PendingAsk } => {
      const got = this.asks.claim(ask.id, ctx.user.name);
      if (got.ok) return { ok: true, claimed: got.claimed };
      if (got.outcome === "gone") {
        this.broadcast(ask.projectId, { t: "ask.done", projectId: ask.projectId, askId: ask.id, answer: "", byName: "system" });
        this.sendTo(ws, { t: "err", code: "ask_gone", message: "This question has already been answered or expired.", askId: ask.id });
      } else {
        this.sendTo(ws, {
          t: "err",
          code: "ask_orphaned",
          message: "The engine turn that asked this is no longer running, so the answer had nowhere to go. Send the instruction again in chat.",
          askId: ask.id,
        });
      }
      return { ok: false };
    };
    // T240 grade#1 R1 · 一次 gate 在默认通道恰一条终局行：批准由 phase 的 `gate approved` 承载；**没批**的三条路
    // （项目已不在 / Request changes 或自由文本反馈 / 卡挂起期间相位已变）由这里的 `gate not approved` 承载——
    // 同样携 askId / waitMs / by / gate / project，等待时长照样能从它还原；registry 那条 `ask answered` 对 gate 恒 debug。
    const gateNotApproved = (outcome: Exclude<GateSettleOutcome, "approved">, extra: Record<string, unknown> = {}): void => {
      // 一次门禁的终局行（一次性，恒 info —— 与 phase 的 `gate approved` 同一角色，写点不按 outcome 选级）
      log.info("gate not approved", { project: ask.projectId, gate, by: ctx.user.name, byId: ctx.user.id, askId: ask.id, waitMs: Date.now() - ask.createdAt, outcome, ...extra });
    };
    if (!record) {
      const c = claim();
      if (c.ok) {
        this.asks.settle(c.claimed!, "REJECTED: project no longer exists.", ctx.user.name, ctx.user.id);
        gateNotApproved("project_gone");
      }
      return;
    }
    if (rawAnswer !== GATE_APPROVE_LABEL) {
      const feedback =
        rawAnswer === GATE_REJECT_LABEL
          ? "NOT APPROVED: the user wants changes before approving. If what to change is unclear, ask via ask_user."
          : `NOT APPROVED — user feedback: ${rawAnswer}`;
      const c = claim();
      if (c.ok) {
        this.asks.settle(c.claimed!, feedback, ctx.user.name, ctx.user.id);
        gateNotApproved(rawAnswer === GATE_REJECT_LABEL ? "request_changes" : "feedback", { chars: rawAnswer.length });
      }
      return;
    }
    // 闸卡挂起期间世界可能已被改写（步进器回拨清了闸、另一张卡已切相）——批准时重校验，
    // 过期卡作废回球给模型重新请求，而不是照单执行（创建时校验过 ≠ 现在还合法）
    const still = this.phase.gateAllowed(record, gate);
    if (!still.ok) {
      const c = claim();
      if (c.ok) {
        this.asks.settle(
          c.claimed!,
          `REJECTED: ${still.reason} The phase changed while this gate card was pending — re-check the current phase and request the right gate.`,
          ctx.user.name,
          ctx.user.id,
        );
        gateNotApproved("stale_phase", { phase: this.phase.stateOf(record).phase });
      }
      return;
    }
    // R8-T4-1 · **前进**的门禁任何能看见项目的成员都能批（与 run.start 同一条信任线：能起 Auto-Run 的人就能推它过闸）；
    // 日志同时记 byId —— 显示名不是身份（R8-T4-3）。
    // 回拨批准 = 改写项目生命周期——与人肉步进器回拨同权限（仅 owner），按方向判定而非
    // 闸名（maintain→develop 迷你环、deploy→verify 同样在内）。反馈/驳回不在此限（不改状态）；
    // 卡片保持 pending 等管理员来批
    if (this.phase.isPullback(record, gate) && ctx.user.role !== "owner") {
      return this.sendTo(ws, { t: "err", code: "forbidden", message: "Only admins can approve a phase pullback — the gate card stays open for an admin.", askId: ask.id });
    }

    // 占住之后才允许动相位（顺带天然防连点：第二次点只会拿到 gone）
    const claimed = claim();
    if (!claimed.ok) return;
    const { state, transitioned, pulledBack } = this.phase.approveGate(record, gate, ctx.user.name, { askId: ask.id, waitMs: Date.now() - ask.createdAt, byId: ctx.user.id });
    // 队列语义（2026-07）：PLAN.md 是执行的唯一账本（Steps 面板实时渲染其勾选），
    // Gate C 不再向队列灌任务；队列只承接计划外增量（bug / 后续调整 / 协作确认项）。
    // 账本存在性校验：PLAN.md 缺失/无任务块 → 显式警告用户与模型（不阻断，同旧行为强度）。
    const planWarning =
      planTasks === 0
        ? " Warning: PLAN.md has no parsable tasks (### T1: …) — the execution ledger is empty. Write it before starting DEVELOP."
        : "";
    this.broadcast(record.id, { t: "phase", projectId: record.id, phase: state });
    this.persistMessage({
      id: newId("m"),
      projectId: record.id,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: `${GATE_LABEL[gate]} approved by ${ctx.user.name}.${transitioned ? ` Phase ${pulledBack ? "pulled back" : "advanced"} to ${state.phase.toUpperCase()}.` : ""}${planWarning}`,
      meta: { ui: { tone: "success", icon: gate === "C" || gate === "develop" ? "flag" : "check" } },
      createdAt: Date.now(),
    });
    // Gate C = 计划盖章（不切阶段）：服务端把 PLAN.md 实体发进聊天，
    // 团队审阅实际文件后批 Enter DEVELOP 闸才真正开工（两步确认，机械投递不依赖模型自觉）
    if (gate === "C") void this.postPlanFileCard(record);
    // 回拨闸批准回到 DESIGN：Auto-Run 优雅暂停（T56 起 Issue 板不再随相位封板 ——
    // 暂停的理由是"设计要重新定案了"，不是"板关了"）
    if (gate === "design") this.late.orchestrator.pause(record.id);
    // 先切服务端状态、挂起流重建，再放行模型 —— 它拿到 APPROVED 时世界已就绪
    this.late.sessions.applyPhaseChange(record);
    const answer =
      gate === "C"
        ? `APPROVED — the execution plan is recorded (Gate C).${planWarning} The server has posted PLAN.md into the team Chat as a file for review. Now call phase_gate(gate:"develop", summary:<one-line digest of what the plan builds>) in this same turn — DEVELOP begins only when the team approves that gate.`
        : gate === "design"
          ? `APPROVED. Phase is now DESIGN and gates A/B/C were reset. Do NOT start design work in this turn — the design playbook and the planning model take over on the NEXT turn, which the server has already queued to start right after this one ends. Wrap up now with a brief handoff note of the new scope (that queued turn reads it and walks the chain A → B → C → develop).`
          : transitioned
            ? `APPROVED.${planWarning} Phase is now ${state.phase.toUpperCase()}.`
            : `APPROVED.${planWarning}`;
    this.asks.settle(claimed.claimed!, answer, ctx.user.name, ctx.user.id);
    // 模型请求的 design 回拨获批 → 主动排设计接管轮（runExclusive 排队等当前轮收尾；
    // Plan 模型 + DESIGN playbook 在新轮生效）。不排的话 applyPhaseChange 只是轮末重建流，
    // 项目会停在 DESIGN 等人再开口——人肉回拨路径的文档校正轮是同款机制
    if (gate === "design") {
      void this.late.sessions
        .runExclusive(record, `${buildPhaseReconcilePrompt("design", ctx.user.name, "gate")}\n\n${requesterClockLine(this.db.getUserById(ctx.user.id) ?? ctx.user)}`)
        .catch((err: unknown) => {
          // AUDIT 3de86202 #1 · 切换期准入闸关着：接管轮没起，落一条系统消息（实际上 ask 卡在飞 = 引擎轮在飞 = 闸关不了，这是兜底）
          if (err instanceof HostDrainingError) {
            this.persistMessage({
              id: newId("m"),
              projectId: record.id,
              authorId: "system",
              authorName: "System",
              kind: "system",
              text: "The design takeover turn was not started: this Space is switching to a new release and will restart in a moment. Send a message once it is back to continue in DESIGN.",
              meta: { ui: { tone: "warn", icon: "alert" } },
              createdAt: Date.now(),
            });
            return;
          }
          log.warn("design takeover turn failed", { project: record.id, err: err instanceof Error ? err.message : String(err) });
        });
    }
  }

  /** Gate C 批准后：PLAN.md 作为文件卡投递进聊天（批 Enter DEVELOP 前审阅实际文件）。 */
  private async postPlanFileCard(record: ProjectRecord): Promise<void> {
    try {
      const delivered = await materializeOutboundAttachments({
        rawText: `\`\`\`genkiai-attach\n${JSON.stringify({ paths: ["PLAN.md"] })}\n\`\`\``,
        projectRoot: record.path,
        projectUploadsDir: resolveProjectUploadsDir(this.cfg.uploadsDir, record.id),
      });
      const attachment = delivered.attachments[0];
      if (!attachment) throw new Error(delivered.failures.map((failure) => `${failure.path}: ${failure.reason}`).join("; ") || "PLAN.md was not materialized");
      this.persistMessage({
        id: newId("m"),
        projectId: record.id,
        authorId: "assistant",
        authorName: "GenkiAI",
        kind: "text",
        text: "The approved execution plan, as a file for review — DEVELOP starts once the Enter DEVELOP gate below is approved.",
        meta: { attachments: [attachment] },
        createdAt: Date.now(),
      });
    } catch (err) {
      // PLAN.md 缺失时 planWarning 已经警告过 —— 这里只记日志
      log.warn("PLAN.md file card skipped", { project: record.id, err: String(err) });
    }
  }

  // ── ask 事件 ───────────────────────────────────────────────────────────

  private onAsk(ask: AskRequest, registeredSeat: AskSeat, audience?: readonly string[]): void {
    const askStaffId = parseStaffRoom(ask.projectId);
    // The independent project cron uses the chat admission path for MCP cards.
    const seat = !askStaffId && registeredSeat === "chat" && ask.origin === "cron" ? "cron" : registeredSeat;
    // T92 · 「这一席至今叫人来做过几次决定」**单调计数**。三条注册路（`register` /
    // `registerLocal` / `registerGate`）都以 `events.onAsk` 收尾，所以这里是卡片诞生的唯一出口。
    // 只增不减是判据本身：回合收尾要问的是「这一轮**期间出现过**卡片吗」，而不是「此刻还有没有
    // 未决的」—— 后者会让"用户中途把卡答了"读成"从没弹过卡"，于是他明明被叫来决策过却收不到
    // 这一轮的结束通知。调用方记基线、收尾比大小，天然不受作答影响。
    // `seat === null`（服务端自发的会议归档卡）**谁都不认领**：它背后没有 CLI 轮，
    // 记进任何一席都会让那一席正在跑的轮凭空以为"我这一轮弹过卡"。
    if (seat === "engine" || seat === "chat") this.asksRaised.set(askSeatKey(ask.projectId, seat), (this.asksRaised.get(askSeatKey(ask.projectId, seat)) ?? 0) + 1);
    // ask 行归属提问那一席的输出页并钉住（answer 行必须同页——作答时轮可能已收尾）。
    // staff 房（2026-08-30 多标签页）：卡归席位本轮输出页（无轮在跑回落最近人声页）。
    // 显式页优先（audit#2 @ 55028634 F2 · 会议认页）：registerLocal 已钉了归属页的卡
    // （会议确认/重试）按那页走，过 knownRoom 校验——页已被关 ⇒ 回落席位归页逻辑。
    const explicitRoom = ask.room === TASK_ROOM || ask.room === DEFAULT_CHAT_ROOM ? ask.room : null;
    const askRoom =
      explicitRoom ??
      (askStaffId
        ? (this.late.staff.chatRoomOf(askStaffId) ?? this.lastHumanRoomOf(ask.projectId))
        : this.roomForSeat(ask.projectId, seat));
    {
      // 二调：归页写进 ask **对象本身**（registry 存同一引用 ⇒ 快照天然带出）——
      // 客户端只在活跃页 = 该页时渲染卡片，卡不再无视标签页全局弹出。默认页照 roomField
      // 惯例缺省不写（老客户端/单页世界零差异；显式页没过校验时也在这里被抹掉）。
      if (askRoom !== DEFAULT_CHAT_ROOM) ask.room = askRoom;
      else delete ask.room;
      this.askPlacements.set(ask.id, { room: askRoom, seat });
    }
    this.broadcast(ask.projectId, { t: "ask", projectId: ask.projectId, ask });
    // 多问题卡：历史消息与推送用引言 + 各问正文拼接（可检索；被动渲染只取首行截断）
    const fullText = [ask.question, ...(ask.questions ?? []).map((q, i) => `${q.header ?? `Q${i + 1}`}: ${q.question}`)].filter(Boolean).join("\n");
    this.persistMessage({
      id: newId("m"),
      projectId: ask.projectId,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "ask",
      text: fullText,
      meta: { askId: ask.id, options: ask.options.map((o) => o.label), header: ask.header, questionCount: ask.questions?.length },
      createdAt: Date.now(),
      ...this.roomField(askRoom),
    });
    this.broadcastProjects(); // pendingAsks 徽标
    // 2026-09-27 Ethan（直改）· 席位房的卡数住在 staff 帧里（runtime.pendingAsks）—— proj 帧带不到，得另发一帧
    if (parseStaffRoom(ask.projectId) && this.late?.staff) this.broadcastStaffs();
    // 推送：有人需要你决定 —— 一律落 Chat（2026-09-16 Ethan：门禁卡 / 任务卡与聊天起的卡统一弹在聊天窗口、
    // 一次一张；从前门禁落 Control 是因为卡曾放在 Issue 面）。席位房的 chat 由客户端自己落到 Assistant 席。
    // title 由 notifier 统一盖项目名；状态（门禁名/自定义 header）挪进 body 开头。
    //
    // T156 · **谁问的就推给谁**（Ethan 2026-08-23 拍板）：只有"某个人正在跟 GenkiAI 说话"
    // 那两种来源（`chat` / `mention`）才收窄到那个人 —— Auto-Run 的阶段卡、定时任务、
    // 服务端自发的卡都是**针对整个 project** 的，照旧全员。
    // **门禁卡无论 origin 一律全员**：它拦的是整条流水线，不是某个人的提问。
    const askerScoped = !ask.gate && (ask.origin === "chat" || ask.origin === "engine-chat") && !!ask.askerId;
    const note: PushNote = {
      body: (ask.gate ? `${GATE_LABEL[ask.gate]} needs approval — ${fullText}` : `${ask.header ?? "Needs input"}: ${fullText}`).slice(0, 160),
      tab: "chat",
      // 2026-08-27 · ask 卡的 alert **自己驮角标**（按人注入，见 PushNote.askBadge）：
      // APNs 对离线设备每 app 只存最后一条推送，alert/badge 分两条并发推时休眠手机会
      // 恰好丢掉 badge 那条（卡片通知到了、图标没角标——Meng 实测报障的形态）。
      askBadge: true,
    };
    // 2026-09-25 决议 38 · registerLocal 显式点了受众（root 审批卡 ⇒ owner）就只推他们：卡在房间里成员都看得见，
    // 但只有 owner 点得动，「有人需要你决定」推给点不动的人只是噪声。走 notifyAudience 而不是 notifyAskers：
    // 后者「认不出就回全员」的兜底在这里恰是反的（audit @ 65863bd6 #0）—— 受众空 / 全不在项目里 ⇒ 谁都不推，卡照样在房间里。
    // 2026-11-25 Ethan · Assistant 房的卡：收件人与这只 Assistant 的回复推送同一条判据（`staffAskPushTargets`）。
    // 项目房那几条出口按项目成员算收件人，`staff:` 房算出来是 Admin 组 —— 私有 Assistant 的问题会推给进不了这间房的 Admin，
    // 非 Admin 的主人反而收不到。显式受众（root 审批卡）照旧走 notifyAudience。
    const staffTargets = askStaffId && !audience ? this.staffAskPushTargets(askStaffId, ask) : null;
    if (staffTargets) {
      if (staffTargets.length > 0) this.push.notifyUsers(staffTargets, ask.projectId, note);
    } else if (ask.browserTakeover && ask.browserUserId) this.push.notifyAskers([ask.browserUserId], ask.projectId, note);
    else if (audience) this.push.notifyAudience(audience, ask.projectId, note);
    else if (askerScoped) this.push.notifyAskers([ask.askerId as string], ask.projectId, note);
    else this.push.notifyProject(ask.projectId, note);
    // 静默角标同步仍然在场：它盖 alert 盖不到的人 —— 静音成员、askerScoped 时的其他可见
    // 成员（badge 是每个可见成员都要对的数），以及作答路径的递减。
    this.push.syncAskBadges();
  }

  /**
   * Assistant 房无显式受众的审批卡通知能作答的成员。其他卡取接管人或提问人；不是这间房的人（不是主人、也不在共享 team 里）⇒ 主人。
   * 再过 `staffAnswerPushTargets`（只留主人 ∪ 共享成员、减这只 Assistant 的静音：静音了就谁都不推，不退给别人）。
   * 走 `notifyUsers`（不按项目成员过滤、不看项目静音）：可见性与静音都已按 Assistant 房的规则在这里判过。
   * 没有主人、也认不出提问人 ⇒ null，交回项目房那套出口。席位已不在 ⇒ 空（谁都不推）。
   */
  private staffAskPushTargets(staffId: string, ask: AskRequest): string[] | null {
    const staff = this.db.getStaff(staffId);
    if (!staff) return [];
    const owner = staff.ownerUserId ?? null;
    const members = this.lateDep("staff").sharedMemberIdsOf(staff);
    const inRoom = (id: string): boolean => !owner || id === owner || members.includes(id);
    let targets: string[];
    if (ask.adminOnly) {
      targets = this.db.listUsers()
        .filter((user) => inRoom(user.id) && this.canApproveAsk(ask, user) && canAnswerBrowserAsk(ask, user.id))
        .map((user) => user.id);
    } else {
      const asker = ask.browserTakeover ? ask.browserUserId : ask.askerId;
      const target = asker && inRoom(asker) ? asker : owner;
      if (!target) return null;
      targets = [target];
    }
    return staffAnswerPushTargets({ staff, askerIds: targets, mutedUserIds: this.db.mutedUserIdsForStaff(staffId), memberUserIds: members });
  }

  /** 2-3 · 撤回要告诉人的那一句（「工作机失去控制面」）：系统提示落在卡所在的房间（`ask.room` 由 onAsk 钉过），两端与老客户端都照常渲染。 */
  private onAskWithdrawn(ask: AskRequest, notice: string): void {
    this.persistMessage({
      id: newId("m"),
      projectId: ask.projectId,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: notice,
      meta: { askId: ask.id, ui: { tone: "warn", icon: "alert" } },
      createdAt: Date.now(),
      ...this.roomField(ask.room),
    });
  }

  private onAskAnswered(projectId: string, askId: string, answer: string, byName: string, byId?: string): void {
    this.broadcast(projectId, { t: "ask.done", projectId, askId, answer, byName });
    // ask 行诞生时钉下的页（撤回/过期也要清账，取用与清理都在这一处）
    const placement = this.askPlacements.get(askId);
    this.askPlacements.delete(askId);
    if (answer) {
      const m: ChatMessage = {
        id: newId("m"),
        projectId,
        authorId: byId ?? "user",
        authorName: byName,
        kind: "answer",
        text: answer,
        meta: { askId },
        createdAt: Date.now(),
        ...this.roomField(placement?.room),
      };
      this.persistMessage(m);
      // 恢复卡属于宿主。答卡时房里正在输出的轮可能是另一个定时任务。
      if (placement?.seat === "engine") this.lateDep("sessions").rotateReplyMessage(projectId, m.createdAt);
      if (placement?.seat === "chat") {
        const staffId = parseStaffRoom(projectId);
        if (staffId) this.late.staff.rotateStaffReply(staffId);
        else this.lateDep("assistant").rotateReplyMessage(projectId, m.createdAt);
      }
    }
    this.broadcastProjects();
    // 2026-09-27 Ethan（直改）· 席位房的卡数随 staff 帧下发（runtime.pendingAsks）：卡的每条终态同样补一帧，Assistant 行 / 页签的序号才会落回
    if (parseStaffRoom(projectId) && this.late?.staff) this.broadcastStaffs();
    // 每条终态路径（answered/withdrawn/expired/项目清扫）都从 registry 的 onAnswered 出来，
    // 所以这里是 badge 递减的唯一挂钩点：作答即重算，全部清空时推 badge=0。
    this.push.syncAskBadges();
  }

  // ── C2S 帧处理 ─────────────────────────────────────────────────────────

  private onFrame(ws: WebSocket, ctx: ClientCtx, frame: C2S): void {
    // 2026-10-30 自节点 review · 被踢的连接（登出 / 删人 / 改角色 / 重置密码）在 close 握手完成前发来的帧：照记入站（生命迹象），一律不处理
    if (ctx.revoked) return;
    // 项目作用域帧统一做可见性闸门（team 边界）。
    // ── 信任模型（有意为之）──────────────────────────────────────────────
    // 项目可见 = 可参与开发工作：chat.send / run.* / queue.* 只需可见性。
    // 这是产品核心（团队成员共同指挥 AI 编码代理），team 成员资格本身即信任边界。
    // 「结构性 / 破坏性」动作另加 owner 门（各处显式 requireOwner / role 检查）：
    //   建/删项目、改模型-Effort 设置、git 切分支、phase.set（回拨清闸）。
    // 若要把「执行权」与「可见权」拆开，需引入项目级角色——目前刻意不做。
    // 拒的是一次作答 ⇒ 拒绝帧带上那张卡的 id（protocol.ts `err`）：从 `asks` 整表作答的端据此撤回那一张的「正在交」。
    // 下面三道通用闸与 `ask.answer` 分支、`handleGateAnswer` 里的每一条拒绝都带。
    const askRef = frame.t === "ask.answer" && typeof (frame as { askId?: unknown }).askId === "string" ? { askId: frame.askId } : {};
    if ("projectId" in frame && typeof (frame as { projectId?: unknown }).projectId === "string") {
      const pid = (frame as { projectId: string }).projectId;
      // **`unsub` 是簿记，不是动作**（2026-09-09 Ethan：切 Space 后总能看到一条
      // "This project is not visible to your team"）。退订一间看不见的房间，唯一该做的事就是
      // 把本连接的订阅集擦干净 —— 而客户端清理上一台 Space 的活跃房间时（`clearActiveProjectState`
      // 会发 unsub）必然带着一个这台主机看不见的 id，于是每次切 Space 都被这道闸弹一条吐司。
      // 退订没有任何可泄漏的信息（`leaveRoom` 只删本连接的订阅），闸在这里只制造噪声。
      if (frame.t === "unsub") {
        this.leaveRoom(ws, ctx, pid);
        return;
      }
      if (!this.canAccess(ctx.user, pid)) {
        return this.sendTo(ws, { t: "err", code: "forbidden", message: "This project is not visible to your team.", ...askRef });
      }
      // R8-CQ-2 · owner 的 DELETE 链正在走：这个项目上的一切动作帧（chat.send / run.start / queue.* / meeting.submit …）当场拒，
      // 不让新轮在链的 await 窗口里起跑、在目录挪走与删行之后继续落孤儿行。退订（上面）照常。
      // 可选调用只为冒烟里手写的 registry 桩（只实现 get 等几样）；真 ProjectRegistry 恒有 isDeleting（http.ts 同此）。
      if (this.registry.isDeleting?.(pid)) {
        return this.sendTo(ws, { t: "err", code: "project_deleting", message: "This project is being deleted.", ...askRef });
      }
    } else if ("projectId" in frame && (frame as { projectId?: unknown }).projectId !== undefined) {
      // R6-C7 · `decodeFrame` 只校验 `t`，projectId 的类型由客户端控制。上面的可见性闸只在 projectId 是
      // 字符串时跑；非字符串（数字 / 对象）会绕过 canAccess 落到下面各 handler。typing 等把它当库里的
      // key 用（`this.typing.set(projectId, …)`），认证成员就能无上限撑大进程内的 map。一律按坏请求拒。
      return this.sendTo(ws, { t: "err", code: "bad_request", message: "projectId must be a string." });
    }
    // 2026-10-28 · App Review 演示用户：拒掉会在预算外花钱的帧、Assistant 房的帧，预算用完拒发消息（demo-user.ts）
    {
      const pid = "projectId" in frame && typeof (frame as { projectId?: unknown }).projectId === "string" ? (frame as { projectId: string }).projectId : null;
      const refusal = demoFrameRefusal(ctx.user, frame.t, pid, activeDemoBudget());
      if (refusal) {
        log.info("demo user frame refused", { t: frame.t, code: refusal.code, ...(pid ? { projectId: pid } : {}) });
        return this.sendTo(ws, { t: "err", code: refusal.code, message: refusal.message, ...askRef });
      }
    }
    switch (frame.t) {
      case "appstate":
        // **判死的第二个输入**（rubric R3）：客户端自己说它进了后台。
        // 后台的 JS 定时器被节流甚至停摆，拿前台的 75s 尺子量它就是误杀。
        if (frame.seq !== undefined && (!Number.isSafeInteger(frame.seq) || frame.seq < 0)) {
          return this.sendTo(ws, { t: "err", code: "invalid_appstate", message: "Invalid AppState sequence." });
        }
        // 重送同一 seq 只补确认，不把“报告年龄”伪装得更新；更老的乱序帧也不能回滚状态。
        if (frame.seq === undefined || ctx.backgroundSeq === null || frame.seq > ctx.backgroundSeq) {
          ctx.background = frame.background;
          ctx.backgroundSource = "client_report";
          ctx.backgroundReportedAt = Date.now();
          ctx.backgroundSeq = frame.seq ?? ctx.backgroundSeq;
        }
        if (frame.seq !== undefined) {
          this.sendTo(ws, { t: "appstate.ack", seq: frame.seq, background: frame.background });
        }
        if (ctx.platform === "ios") {
          log.debug("iOS WS 入站", {
            connId: ctx.connId,
            clientId: ctx.clientId,
            type: frame.t,
            background: frame.background,
            seq: frame.seq ?? null,
            at: Date.now(),
          });
        }
        return;
      case "ping":
        if (ctx.platform === "ios") {
          log.debug("iOS WS 入站", { connId: ctx.connId, clientId: ctx.clientId, type: frame.t, at: Date.now() });
        }
        this.sendTo(ws, { t: "pong" });
        return;
      case "auth":
        return; // token 在 upgrade 时已验证
      case "sub": {
        // T109 面A：staff 房间（staff:<id>）——所有 team 成员可订阅；快照只有聊天面
        //（queue/run/steps 等对席位无意义，给稳定空值让客户端零特判复用 ChatPane）。
        const subStaffId = parseStaffRoom(frame.projectId);
        if (subStaffId) {
          if (!this.db.getStaff(subStaffId)) return this.sendTo(ws, { t: "err", code: "no_project", message: "Staff does not exist." });
          // 2026-09-11（直改⑳）· 订阅也过 canAccess（主人 / 共享 team 的成员）：从前只查席位存在——共享 Staff 时代「全 team 可订阅」
          // 的遗留；席位变成私人 / 可共享之后，进不了的房连快照与消息流都不该收到。与不存在同一句话（不泄露 id 存在与否）。
          if (!this.canAccess(ctx.user, frame.projectId)) return this.sendTo(ws, { t: "err", code: "no_project", message: "Staff does not exist." });
          ctx.subs.add(frame.projectId);
          ctx.lastSubTarget = frame.projectId; // T188 · 订阅面归因：sub 被接受才记
          this.sendTo(ws, { t: "snapshot", snap: this.assembleStaffSnapshot(frame.projectId, ctx.user) });
          return;
        }
        const record = this.registry.get(frame.projectId);
        if (!record) return this.sendTo(ws, { t: "err", code: "no_project", message: "Project does not exist." });
        ctx.subs.add(record.id);
        // 2026-09-12 · 跟随订阅（席位房里 Issue/Status 面板跟着上一个项目在线）：帧照常收、presence 不算；普通 sub 把跟随位换回来。
        // lastSubTarget（T188 断连归因「最后订的是哪间房」）只记普通订阅——人真正坐着的房间是席位房，不是被跟随的项目。
        if (frame.follow === true) ctx.follows.add(record.id);
        else {
          ctx.follows.delete(record.id);
          ctx.lastSubTarget = record.id; // T188 · 同上（取归一化后的 record.id，与 subs 集同源）
        }
        this.steps.watchProject(record.id, record.path);
        // 2026-09-24 uid 隔离：快照里的 steps 要经项目单元的助手读文档（async）；presence 照旧紧跟快照之后
        void this.assembleSnapshot(record).then(
          (snap) => {
            this.sendTo(ws, { t: "snapshot", snap: ctx.queueSlim ? this.slimSnapshot(snap) : snap, ...this.liveChatTurnField(record.id) });
            this.broadcastPresence(record.id);
          },
          (err) => log.warn("snapshot assemble failed", { projectId: record.id, err: String(err) }),
        );
        return;
      }
      case "unsub":
        this.leaveRoom(ws, ctx, frame.projectId);
        return;
      // 1-5 review minor 7：同一条连接上的聊天变更帧（发 / 撤 / 新对话 / 停）排进同一条串行链 —— chat.send 的附件校验经接入端（有 await），
      // 紧跟在后的撤回 / 停止不许抢在它前面执行（撤一条还没落库的消息 = 撤空，停一个还没起的轮 = 停空，消息随后照样起轮）
      case "chat.send":
        return this.enqueueChatFrame(ws, ctx, "chat.send", frame.projectId, () => this.handleChatSend(ws, ctx, frame));
      // T244 · 席位语音通话：记忆工具中转（挂钩②）/ 轮末转写落房 + append（挂钩③）
      case "voice.tool":
        return this.handleVoiceTool(ws, ctx, frame);
      case "voice.turn":
        return this.handleVoiceTurn(ws, ctx, frame);
      case "voice.usage":
        return this.handleVoiceUsage(ws, ctx, frame);
      case "service.restart":
        return this.handleMainServiceRestart(ws, ctx, frame.projectId);
      // T350 · 任务 Logs 的行内回复：与 chat.send 排在同一条串行链上（紧跟在后的撤回 / 停止不抢在它前面）。
      // 房间位传 null：这一帧被拒时要回 `task.reply.ack`（客户端靠它留住草稿），所以执行时的可见性复查在 handleTaskReply 自己手里。
      case "task.reply":
        return this.enqueueChatFrame(ws, ctx, "task.reply", null, () => this.handleTaskReply(ws, ctx, frame));
      case "chat.dequeue":
        return this.enqueueChatFrame(ws, ctx, "chat.dequeue", frame.projectId, () => this.handleChatDequeue(frame));
      // T351 · HTML 面板的「按本屏重画」
      case "panel.redraw":
        return this.handlePanelRedraw(ws, ctx, frame);
      // T351 · Teams 参会：发起 / 离开
      case "meetbot.start":
      case "meetbot.stop":
        return this.handleMeetBot(ws, ctx, frame);
      // chat.tab.create / chat.tab.close（多 tab）已随双房定型退役：旧客户端发来按未知帧忽略
      // `chatq.mode`（播放/暂停阀门）2026-08-27 随功能下线：旧客户端发来落进未知帧忽略
      case "chat.new":
        return this.enqueueChatFrame(ws, ctx, "chat.new", frame.projectId, () => this.handleChatNew(ws, ctx, frame.projectId));
      case "chat.interrupt":
        return this.enqueueChatFrame(ws, ctx, "chat.interrupt", frame.projectId, () => this.handleChatInterrupt(frame.projectId, frame.room));
        return;
      case "session.compact": {
        const record = this.registry.get(frame.projectId);
        if (!record) return;
        // 仅前置校验会 reject（engine_locked / busy / no_session）；执行期结果走系统消息 + ctx 帧
        void this.late.sessions.compactContext(record).catch((err: unknown) => {
          if (err instanceof EngineLockedError) return this.rejectSweepIncomplete(ws);
          // AUDIT 3de86202 #1 · 切换期准入闸：compact 也是一次 CLI 轮，闸关就给回执
          if (err instanceof HostDrainingError) {
            return this.sendTo(ws, { t: "err", code: "host_updating", message: "This Space is switching to a new release and will restart in a moment — compact again once it is back." });
          }
          const reason = err instanceof Error ? err.message : String(err);
          const message =
            reason === "busy"
              ? "The session is busy. Compact after the current turn finishes."
              : "No session context to compact yet.";
          this.sendTo(ws, { t: "err", code: "compact_rejected", message });
        });
        return;
      }
      case "ask.answer": {
        // askId 必须属于 frame.projectId（帧级可见性闸只验了 projectId 本身）——否则可
        // 跨项目应答任意 pending ask：gate 会绕过专属处理、聊天打包会注错项目
        const pending = this.asks.get(frame.askId);
        if (!pending) {
          // **死卡要当场回收**（bugfind #2）：此前这里只回一条 toast，而客户端只有收到
          // `ask.done` 才会把卡片从 `asks` 里移掉 ⇒ 那张点不动的卡永远留在屏上，
          // 用户反复点、每次只得到同一句提示（正是"再点就没作用了"的观感）。
          // **广播而不是只发给点的人**（review #1 minor）：别的端上挂着同一张残影。
          this.broadcast(frame.projectId, { t: "ask.done", projectId: frame.projectId, askId: frame.askId, answer: "", byName: "system" });
          return this.sendTo(ws, { t: "err", code: "ask_gone", message: "This question has already been answered or expired.", askId: frame.askId });
        }
        if (pending.projectId !== frame.projectId) {
          // 跨项目应答：那张卡在**它自己的项目里仍然合法**，绝不能顺手把它撤掉 —— 只拒这一次。
          return this.sendTo(ws, { t: "err", code: "ask_gone", message: "This question has already been answered or expired.", askId: frame.askId });
        }
        if (!canAnswerBrowserAsk(pending, ctx.user.id)) {
          return this.sendTo(ws, { t: "err", code: "forbidden", message: "Only the person taking over this browser can answer this card.", askId: frame.askId });
        }
        // T109：staff 建项审批卡只有 owner/admin 能作答 —— 房间对全员可见，闸在这里。
        // 决议 B-F1（第5轮）：seat-root 提权卡（`spaceAdminOnly`）再收窄一档 —— 只有本 Space 指定创作者
        // （`isSpaceAdmin`，与卡的推送受众 `resolveOwnerUserIds` 同一集合）能作答；Admin 组日常管理员不行。
        if (pending.adminOnly && !this.canApproveAsk(pending, ctx.user)) {
          return this.sendTo(ws, { t: "err", code: "forbidden", message: pending.spaceAdminOnly ? "Only the Space owner can answer this approval card." : "Only the owner or admin-team members can answer this approval card.", askId: frame.askId });
        }
        // Ethan 2026-10-13 · 按选项收窄（Remote Instance 重新接入卡的「Permanently deny」）：这几个选项只有本 Space 指定创作者（`isSpaceAdmin`）能选，
        // 其余人人可选。按去掉首尾空白的文字比 —— 程序卡（manager）也按去空白的文字认决定，差一个空格不能绕过这道闸。卡不动，别人照样能答。
        const ownerOnly = pending.ownerOnlyOptions?.find((o) => o === frame.answer.trim());
        if (ownerOnly !== undefined && !isSpaceAdmin(ctx.user, this.cfg, this.db)) {
          return this.sendTo(ws, { t: "err", code: "forbidden", message: `Only the Space owner can choose "${ownerOnly}".`, askId: frame.askId });
        }
        // 阶段门禁卡走专属路径：Approve → 服务端记录并切阶段，其余按反馈回给模型
        if (pending.gate) {
          void this.handleGateAnswer(ws, ctx, pending, frame.answer).catch((err: unknown) => log.warn("gate answer failed", { askId: pending.id, err: String(err) }));
          return;
        }
        // 应答顺带未读聊天：用户常"在聊天里说了背景/补充，然后才点卡片"——不带上的话，
        // 这些话对**当前被阻塞的轮**永远不可见（下一轮的 run 打包已太晚）。下界取注册
        // 时刻的聊天高水位 chatFloor（单调轴；createdAt 是墙钟会漏）与 run 已见边界（cur）
        // 的较大者；投递成功后只推 cur、prev 不动（run 侧双轮滑窗语义不被 ask 打断）。
        // 落库/广播仍是原始答案。
        //
        // **只对送给模型的 ask 做这件事**（review #1 major）：服务端自己发起的 ask
        // （`registerLocal`，目前是会议归档那两轮）的答案要被**程序**解析，附加文本就是注入 ——
        // FYI 块里任何以数字开头的行都会被 `parseIndexedSelection` 当成"又勾了一项"，
        // 凭空归档用户没选的条目（实测：只点第 1 项 → 解析出 [0,1,2]）。
        // 判据放在**收集之前**：这一块的投递同时推进 `chat-run-seen` 水位，不投递却推水位
        // 会让这些聊天对下一个真引擎轮静默消失 —— 所以"收集 + 投递 + 推水位"整套一起跳过。
        const withChat = this.asks.wantsChatContext(frame.askId);
        const key = `chat-run-seen:${frame.projectId}`;
        const seen = parseRunSeen(this.db.kvGet(key));
        // 2026-09-16 · 引擎席聊天轮可轮内并入之后，卡在途时说的话可能**已经**经 appendToCurrentTurn 送进了这一轮
        // （`chat-seen` 推到了它）—— 再缝进 FYI 就是同一句话送两遍。`chat-seen` 是「已送达引擎」的水位，与 run 双轮
        // 水位、注册高水位取最大：只捎**还没送到引擎**的那部分。MAINTAIN 项目该键滞后于 chatFloor，取最大后不生效。
        const chatSeen = Number(this.db.kvGet(`chat-seen:${frame.projectId}`) ?? 0) || 0;
        // FYI 按卡所在页收窄（2026-08-30 Meng 拍板消息隔离）：只捎这张卡归属页的聊天
        // （卡对象自带归属页，B5；默认页缺省）。水位安全线在 collectChatSince 内部——
        // upTo 不会越过未投递的别页消息。
        const c = withChat ? collectChatSince(this.db, frame.projectId, Math.max(seen.cur, pending.chatFloor ?? pending.createdAt, chatSeen), pending.room ?? DEFAULT_CHAT_ROOM) : null;
        const deliverText = c
          ? `${frame.answer}

-- Team chat since this question was asked (FYI) --
${c.block}`
          : undefined;
        // A4-1 · 别人替发起人答这张**面向模型**的卡（modelFacing = register / 对话席，非 registerLocal 程序卡）时，发起人的云浏览器不能继续借着这一轮开着
        // （与并入帧撤发起人、engine-chat 的 dropPrincipal 同口径，browser-access.ts）：答卡人不是本轮云浏览器发起人、
        // 或 FYI 块里掺了发起人以外的人的发言 ⇒ 当场撤掉该项目的云浏览器发起人。要用就走 ask_user { browserTakeover } 的同意卡。
        // 判据用 modelFacing 而**不是** withChat（review #20 F2）：对话席/Assistant 的卡 withChat=false 但照样把答案送进模型，
        // 只看 withChat 会漏掉它们，别人替答就能继续借着云浏览器轮。registerLocal 程序卡 modelFacing=false，不在此列。
        // **撤的是问出这张卡的那条席**（review #21 ①）：发起人把手由起轮方在注册时按自己的注册表绑（引擎席 / 对话席 / Assistant 席各一份，
        // browser-access.ts）——此前这里只问引擎注册表，对话席/Assistant 的卡查出来恒 null、撤不掉，别人替答就能继续借着云浏览器轮。
        if (this.asks.isModelFacing(frame.askId)) {
          const handle = this.asks.browserPrincipalOf(frame.askId);
          // modelFacing 却没把手 = 某条 register/registerGate 调用方漏绑（见 PendingAsk.browserPrincipal）——不静默跳过，留一条 warn
          if (!handle) log.warn("model-facing ask has no browser-principal handle — cloud browser revocation skipped", { projectId: pending.projectId, askId: pending.id });
          const principal = handle?.principal() ?? null;
          const fyiFromOther = !!principal && !!c && c.authors.some((a) => a !== principal);
          if (handle && principal && (ctx.user.id !== principal || fyiFromOther)) {
            const dropped = handle.drop();
            if (dropped) log.info("cloud browser principal dropped", { projectId: pending.projectId, askId: pending.id, principal: dropped, by: ctx.user.id, reason: ctx.user.id !== principal ? "answered-by-other" : "fyi-from-other" });
          }
        }
        const outcome = this.asks.answer(frame.askId, frame.answer, ctx.user.name, ctx.user.id, deliverText);
        if (outcome === "gone") {
          this.sendTo(ws, { t: "ask.done", projectId: frame.projectId, askId: frame.askId, answer: "", byName: "system" });
          return this.sendTo(ws, { t: "err", code: "ask_gone", message: "This question has already been answered or expired.", askId: frame.askId });
        }
        if (outcome === "orphaned") {
          // 卡片的撤回已由 registry 的 onAnswered → ask.done 广播掉了；这里只解释原因。
          // **不能沉默**：此前这条路会"投递成功"，用户点完卡片消失、以为生效，而 AI 永远不动。
          return this.sendTo(ws, {
            t: "err",
            code: "ask_orphaned",
            message: "The engine turn that asked this is no longer running, so the answer had nowhere to go. Send the instruction again in chat.",
            askId: frame.askId,
          });
        }
        if (c) {
          this.db.kvSet(key, `${seen.prev}:${Math.max(seen.cur, c.upTo)}`);
          // 这些消息已随应答送达引擎——第四个水位写点，同样要广播（否则 pending 标挂到轮末）
          this.broadcastChatPending(frame.projectId);
        }
        return;
      }
      case "phase.set": {
        // 阶段回拨会清空已批闸门、改写全项目生命周期 —— 仅终极管理员
        if (ctx.user.role !== "owner") {
          return this.sendTo(ws, { t: "err", code: "forbidden", message: "Only admins can pull the phase back" });
        }
        const record = this.registry.get(frame.projectId);
        if (!record || record.isMain) {
          // 静默吞掉 = 用户以为拨成功了（PhotoBazinga 事故的同类哑失败面）——必须给回执
          return this.sendTo(ws, { t: "err", code: "bad_project", message: "Project not found (the main repo has no phases)." });
        }
        const state = this.phase.regress(record, frame.phase);
        if (!state) {
          return this.sendTo(ws, { t: "err", code: "phase_forward", message: "Phases advance only through gate approvals." });
        }
        this.broadcast(record.id, { t: "phase", projectId: record.id, phase: state });
        this.persistMessage({
          id: newId("m"),
          projectId: record.id,
          authorId: "system",
          authorName: "System",
          kind: "system",
          text: `Phase pulled back to ${state.phase.toUpperCase()} by ${ctx.user.name}.${state.phase === "design" ? " Gates A/B/C reset — re-confirm from Requirement Truth." : ""} GenkiAI will now reconcile the project documents with the new phase.`,
          meta: { ui: { tone: "warn", icon: "refresh" } },
          createdAt: Date.now(),
        });
        // 回拨到 DESIGN：优雅暂停 Auto-Run（当前项收尾即停，不再放行下一项）——
        // T56 起板不再封，暂停是因为设计要重新定案，不是因为队列被锁
        if (state.phase === "design") this.late.orchestrator.pause(record.id);
        // 先切服务端状态并挂起流重建，再放校正轮
        this.late.sessions.applyPhaseChange(record);
        // 文档整体校正（LLM 轮）：机械镜像只改 STATUS.md 头部行，正文与 DESIGN/PLAN
        // 仍描述回拨前的世界 —— 引擎在新阶段的 playbook + 属主模型上整体调平
        // （回拨到 DESIGN 时即规划模型；runExclusive 自然排队等当前轮结束）。
        void this.late.sessions
          .runExclusive(record, `${buildPhaseReconcilePrompt(state.phase, ctx.user.name)}\n\n${requesterClockLine(this.db.getUserById(ctx.user.id) ?? ctx.user)}`)
          .catch((err: unknown) => {
            // AUDIT 3de86202 #1 · 切换期准入闸关着：校正轮没起，得让人知道（阶段已回拨、系统消息已落，只差这一轮）
            if (err instanceof HostDrainingError) {
              this.persistMessage({
                id: newId("m"),
                projectId: record.id,
                authorId: "system",
                authorName: "System",
                kind: "system",
                text: "The document reconciliation turn was not started: this Space is switching to a new release and will restart in a moment. Ask GenkiAI to reconcile the docs once it is back.",
                meta: { ui: { tone: "warn", icon: "alert" } },
                createdAt: Date.now(),
              });
              return;
            }
            // runTurn 失败路径已落系统消息（Turn failed），这里只记日志防未处理拒绝
            log.warn("phase reconcile turn failed", { project: record.id, err: err instanceof Error ? err.message : String(err) });
          });
        return;
      }
      case "queue.add": {
        // 逐条回执（bugfind #2 治本）：客户端插了一条本地乐观行在等这个 ack —— 收下就把那行
        // **原地换成 itemId**（review #10：撤行等 queue 帧会缺一帧），拒收就把那行标红。
        // 所以 ok:true 必须带 itemId。此前 !record / 空 title 两条路是**彻底静默**的，客户端
        // 永远等不到任何东西。clientId 缺省 = 老客户端，一律不发 ack，行为与改动前完全一致。
        const ackAdd = (ok: boolean, extra?: { itemId?: string; code?: string; message?: string }): void => {
          if (!frame.clientId) return;
          this.sendTo(ws, { t: "queue.ack", projectId: frame.projectId, clientId: frame.clientId, ok, ...extra });
        };
        const out = this.queueAdd(
          frame.projectId,
          { itemType: frame.itemType, title: frame.title, detail: frame.detail },
          { id: ctx.user.id, name: ctx.user.name, authoredBy: ctx.user.id },
          { broadcast: false },
        );
        if (!out.ok) return ackAdd(false, { code: out.code, message: out.message });
        const itemId = out.item!.id;
        // ack **先于** queue 广播：客户端先用 itemId 把本地行**原地换成权威 id**，再收列表 ——
        // 反过来的话权威行先到、本地行还在，会重影一帧（客户端有防御分支，但顺序是第一道保证）
        ackAdd(true, { itemId });
        this.broadcastQueue(frame.projectId);
        return;
      }
      // 席位管理帧。2026-09-07 共享 Staff 退役：`staff.add` 一律建**发帧者本人**的 Assistant（`aide` 位不看），
      // 任何成员可建/可管/可删自己的（admin 也不代管别人的——「仅你可见」是产品承诺）。
      case "staff.add": {
        // 拆分 1-7：建席 async（Assistant 目录经 unitFsFor 建）；续延出错与帧处理异常同款收口。
        // 2026-10-19：回执在库行落下、第一帧广播之后就发（`onSaved`），不等工作机那边建目录 / 分号 —— 慢链路上那段要几十秒，客户端 15 s 就当失败
        //（弹窗留着、列表不刷）。校验失败（重名 / 名字非法）没有 onSaved，仍按错误回执；建席失败发生在回执之后 ⇒ 行已撤并广播，再补一条 err 让这端看见原因。
        let acked = false;
        const ack = (ok: boolean, message?: string) => {
          if (acked) return;
          acked = true;
          if (frame.clientId) this.sendTo(ws, { t: "staff.ack", clientId: frame.clientId, ok, ...(message ? { message } : {}) });
          else if (!ok && message) this.sendTo(ws, { t: "err", code: "staff_rejected", message });
        };
        void this.late.staff
          .createStaff({ name: frame.name, prompt: frame.prompt, model: frame.model, createdBy: ctx.user.id, ownerUserId: ctx.user.id, avatar: frame.avatar }, { onSaved: () => ack(true) })
          .then((r) => {
            if (!("error" in r)) return ack(true);
            if (!acked) return ack(false, r.error);
            this.sendTo(ws, { t: "err", code: "staff_rejected", message: r.error });
          })
          .catch((err: unknown) => this.frameFailed(ws, ctx, "staff.add", err));
        return;
      }
      case "staff.pin": {
        // 置顶跟人走：只写本人的覆盖位；目标须是本人可见的席位（自己的 Assistant，或 2026-09-11 起共享给本人所在 team 的）
        const target = this.db.getStaff(frame.staffId);
        if (!target || !this.late.staff.isStaffVisibleTo(target, ctx.user.id)) return this.sendTo(ws, { t: "err", code: "forbidden", message: "Staff not found." });
        this.db.setStaffPin(ctx.user.id, frame.staffId, frame.pinned === true);
        this.broadcastStaffs();
        return;
      }
      case "staff.mute": {
        // 静音跟人走（2026-09-06，与 staff.pin 同闸）：只挡该席位回复收尾的推送发给本人
        const target = this.db.getStaff(frame.staffId);
        if (!target || !this.late.staff.isStaffVisibleTo(target, ctx.user.id)) return this.sendTo(ws, { t: "err", code: "forbidden", message: "Staff not found." });
        this.db.setStaffMuted(ctx.user.id, frame.staffId, frame.muted === true);
        this.broadcastStaffs();
        return;
      }
      case "staff.update": {
        const allowed = this.canManageStaff(ctx.user, frame.staffId);
        const r = allowed
          ? this.late.staff.updateStaff(frame.staffId, frame.patch, ctx.user.id)
          : { error: "Only the owner of this assistant can manage it." };
        const code = "error" in r && "code" in r && r.code ? r.code : undefined;
        if (frame.clientId) this.sendTo(ws, { t: "staff.ack", clientId: frame.clientId, ok: !("error" in r), ...("error" in r ? { message: r.error } : {}), ...(code ? { code } : {}) });
        else if ("error" in r) this.sendTo(ws, { t: "err", code: allowed ? (code ?? "staff_rejected") : "forbidden", message: r.error });
        return;
      }
      case "staff.remove": {
        if (!this.canManageStaff(ctx.user, frame.staffId)) return this.sendTo(ws, { t: "err", code: "forbidden", message: "Only the owner of this assistant can manage it." });
        void this.late.staff.removeStaff(frame.staffId, ctx.user.id).then((r) => {
          if (!r.ok && r.error) this.sendTo(ws, { t: "err", code: r.code ?? "staff_rejected", message: r.error });
        });
        return;
      }
      case "cron.add":
        return this.ackCronWrite(ws, this.cronAdd(frame.projectId, frame, { id: ctx.user.id, name: ctx.user.name, via: "ui", authoredBy: ctx.user.id }));
      case "cron.update":
        return this.ackCronWrite(ws, this.cronUpdate(frame.projectId, frame.jobId, frame.patch, { id: ctx.user.id, name: ctx.user.name, via: "ui", authoredBy: ctx.user.id }));
      case "cron.remove":
        return this.ackCronWrite(ws, this.cronRemove(frame.projectId, frame.jobId, { id: ctx.user.id, name: ctx.user.name, via: "ui" }));
      case "meeting.submit": {
        // 逐条回执（review #4 major）：客户端拿它销掉待发票据 —— **每一条出口都必须发**，
        // 否则那条路上的票据会永远留着、每次重连都重发一遍。不带 clientId = 老客户端，零 ack。
        const ackMeeting = (ok: boolean, extra?: { code?: string; message?: string }): void => {
          if (frame.clientId) this.sendTo(ws, { t: "meeting.ack", projectId: frame.projectId, clientId: frame.clientId, ok, ...extra });
        };
        /**
         * 拒收理由**只弹一次**（review #2 minor）：`err` 帧与 `meeting.ack(ok:false)` 在客户端
         * 各自 push 一条 toast，同一句话弹两遍。带 clientId 的（当前两端）由 ack 负责，
         * 不带的（老客户端，零 ack）才靠 `err` —— 于是两种客户端都恰好收到一条。
         */
        const errIfNoAck = (code: string, message: string): void => {
          if (!frame.clientId) this.sendTo(ws, { t: "err", code, message });
        };
        // staff/aide 房也收录音（Meng 2026-08-26 拍板）：房间 key 就是帧里的 projectId。
        // 权限走 canAccess（aide 房仅其主人），流水线侧由 parseStaffRoom 自动改走
        // 「转写→按 chat.send 同一入口物化成提交者消息」的短路径，不进会议多步。
        const meetingStaffId = parseStaffRoom(frame.projectId);
        if (meetingStaffId && !this.canAccess(ctx.user, frame.projectId)) {
          return ackMeeting(false, { code: "no_project", message: "Project does not exist." });
        }
        const record = meetingStaffId ? null : this.registry.get(frame.projectId);
        if (!meetingStaffId && !record) return ackMeeting(false, { code: "no_project", message: "Project does not exist." });
        const meetingRoomId = record ? record.id : frame.projectId;
        // **时长必须是有限非负数**（review #4 major）：`decodeFrame` 只验 `t`，所以
        // `durationMs: null` → `Math.round` 给 0、缺省 → NaN，两者都**不大于**硬拒线，
        // 而 `planMeetingChunks(0|NaN)` 返回 0 段 ⇒ 走单段路径把整个文件直接上传 ——
        // 服务端那条"90 分钟上限"就这么被绕过去了（实测坐实）。
        const rawDuration = frame.durationMs;
        if (typeof rawDuration !== "number" || !Number.isFinite(rawDuration) || rawDuration < 0) {
          errIfNoAck("bad_request", "The recording duration is missing or invalid.");
          return ackMeeting(false, { code: "bad_duration", message: "The recording duration is missing or invalid." });
        }
        // 走 sanitizeAttachments 同一条校验线（realpath 必须落在该房间 uploads 根内）——
        // 录音就是普通附件，绝不为它开第二条"信客户端给的路径"的口子。拆分 1-6：校验经缝（async），后半段挪进续延；
        // 续延里的异常照帧处理异常同款落日志 + err 帧（从前同步抛进 onFrame 的 try/catch）。
        void this.sanitizeAttachments(meetingRoomId, [frame.attachment]).then(({ items: [audio] }) => {
          // 2026-10-30 自节点 review#3 · 校验录音的空当里被踢 ⇒ 不进会议流水线（不转写、不以此人名义落房）
          if (this.chatConnGone(ctx, "meeting.submit")) return;
          // review#58 · 同一段空当里被移出团队 / 被取消共享（连接还在）⇒ 也不进流水线。回执照发，客户端才销得掉这张待发票据。
          if (!this.canAccess(ctx.user, frame.projectId)) {
            errIfNoAck("forbidden", "This project is not visible to your team.");
            return ackMeeting(false, { code: "forbidden", message: "This project is not visible to your team." });
          }
          if (!audio) {
            errIfNoAck("bad_request", "The recording upload could not be found.");
            this.late.meeting.publishFailure(meetingRoomId, "The recording upload could not be found.");
            return ackMeeting(false, { code: "bad_request", message: "The recording upload could not be found." });
          }
          // 双房定型（2026-09-01）：会议全链路恒落主对话，旧客户端带来的 tab room 忽略
          const meetingRoom = undefined;
          // 开场授权（audit @ e55c402a F1 → 第二轮 F1' 改成平台签发的不透明串）：`decodeFrame` 只验 `t`，形状不对（老客户端不带 / 手搓帧）
          // 就当没带 ⇒ 流水线按当前余额兜底。**只取 token + at**：`verified` 是服务端验签后才落的位，客户端说了不算。
          const openedWith = isMeetingOpening(frame.openedWith) ? { token: frame.openedWith.token, at: frame.openedWith.at } : undefined;
          const outcome = this.late.meeting.submit({
            sessionId: newId("mtg"),
            projectId: meetingRoomId,
            attachment: audio,
            durationMs: Math.round(rawDuration),
            submitterName: ctx.user.name,
            submitterId: ctx.user.id,
            lang: ctx.user.lang,
            ...(meetingRoom ? { room: meetingRoom } : {}),
            ...(openedWith ? { openedWith } : {}),
          });
          ackMeeting(outcome.accepted, outcome.accepted ? undefined : { code: outcome.code, message: outcome.message });
        }).catch((err: unknown) => this.frameFailed(ws, ctx, "meeting.submit", err));
        return;
      }
      case "queue.update": {
        const out = this.queueUpdate(frame.projectId, frame.itemId, frame.patch, { id: ctx.user.id, name: ctx.user.name, authoredBy: ctx.user.id });
        if (!out.ok) this.sendTo(ws, { t: "err", code: out.code, message: out.message });
        return;
      }
      case "queue.remove": {
        const out = this.queueRemove(frame.projectId, frame.itemId);
        if (!out.ok) this.sendTo(ws, { t: "err", code: out.code, message: out.message });
        return;
      }
      case "queue.reorder": {
        const out = this.queueReorder(frame.projectId, frame.orderedIds);
        if (!out.ok) this.sendTo(ws, { t: "err", code: out.code, message: out.message });
        return;
      }
      // ── T258 · Notepad 便签（项目内全员共享一份）─────────────────────────────
      // 可见性闸已在 switch 之前过（frame 带 projectId ⇒ 走 canAccess），这里只管内容。
      // 冲突口径（Ethan 2026-09-20 Q3-A）：**最后保存者胜**，服务端不做合并；
      // 「正在打字的一端不被覆盖」由客户端 `mergeNotes`（本地草稿优先）保证。
      case "note.add": {
        if (!this.registry.get(frame.projectId)) return;
        if (this.db.countNotes(frame.projectId) >= NOTES_MAX) {
          return this.sendTo(ws, { t: "err", code: "notes_full", message: `Notepad holds at most ${NOTES_MAX} notes.` });
        }
        const now = Date.now();
        this.db.insertNote({
          id: newId("note"),
          projectId: frame.projectId,
          text: normalizeNoteText(frame.text),
          createdBy: ctx.user.id,
          createdByName: ctx.user.name,
          createdAt: now,
          updatedBy: ctx.user.id,
          updatedByName: ctx.user.name,
          updatedAt: now,
        });
        this.broadcastNotes(frame.projectId);
        return;
      }
      case "note.update": {
        const note = this.db.getNote(frame.noteId);
        // 跨项目改不了：id 是全局的，但必须属于本帧这个（已过闸的）项目
        if (!note || note.projectId !== frame.projectId) return;
        this.db.updateNoteText(frame.noteId, normalizeNoteText(frame.text), { id: ctx.user.id, name: ctx.user.name });
        this.broadcastNotes(frame.projectId);
        return;
      }
      case "note.remove": {
        const note = this.db.getNote(frame.noteId);
        if (!note || note.projectId !== frame.projectId) return;
        this.db.deleteNote(frame.noteId);
        this.broadcastNotes(frame.projectId);
        return;
      }
      case "run.start": {
        if (this.engineLocked()) return this.rejectSweepIncomplete(ws);
        const record = this.registry.get(frame.projectId);
        if (!record) return;
        // T94 · 传整条身份：卡片语言要跟**点下 run 的这个人**走，下游不许拿名字反查
        const denial = this.late.orchestrator.start(record, { id: ctx.user.id, name: ctx.user.name }, frame.itemType);
        // T266 · 存储超额：聊天里那句播报是留痕，点的人此刻未必看得到 ⇒ 另回一帧给**这条连接**（端上弹对话框；
        // 老客户端走 `err` 的通用路，落成一条 toast）。其余拒绝照旧只有播报（2026-09-27 Ethan 拍板：只做容量这一条）。
        if (denial?.code === "storage_over_quota") this.sendTo(ws, { t: "err", code: denial.code, message: denial.message });
        return;
      }
      case "run.pause":
        this.late.orchestrator.pause(frame.projectId);
        return;
      case "run.stop": {
        const record = this.registry.get(frame.projectId);
        // T339 · 谁停的挂到 run end 上（stop 请求本身不另起一行）
        if (record) this.late.orchestrator.stop(record, { by: ctx.user.id, via: "run.stop" });
        return;
      }
      case "task.stopAll":
        this.handleTaskStopAll(frame.projectId, ctx);
        return;
      case "typing": {
        let m = this.typing.get(frame.projectId);
        if (!m) {
          m = new Map();
          this.typing.set(frame.projectId, m);
        }
        if (frame.active) m.set(ctx.user.id, Date.now());
        else m.delete(ctx.user.id);
        this.broadcastPresence(frame.projectId);
        return;
      }
    }
  }

  /** 客户端传入的附件引用只认 id（2-6）：(房间, id) 经 `openAttachment` 在本房 uploads 分区里 realpath 包含 + 普通文件校验，
   *  认不出 / 不在 / 逃逸的一律丢弃（CLI 是 bypassPermissions，prompt 会让它去 Read）。2-6 之前发布的端交来的 `path`（新回执里就是 id；
   *  旧草稿里是服务端绝对路径）按 `attachmentIdOf` 容错读认。拆分 1-6：校验经**分区**的身份（接入端）—— 身份只按服务端算出的分区路径选，
   *  绝不按客户端给的选。因此 async；调用方按连接串行（enqueueChatFrame）保住落库顺序。 */
  private async sanitizeAttachments(projectId: string, atts: AttachmentRef[] | undefined): Promise<{ items: AttachmentRef[]; dropped: number }> {
    if (!atts?.length) return { items: [], dropped: 0 };
    const out: AttachmentRef[] = [];
    // **前 20 个以外的静默丢弃不再静默**（bugfind #1 同族）：这里**不拒收** ——
    // 消息是用户已经按下发送的，为了第 21 个附件把整条消息打回去，代价比丢掉它更大。
    // 所以照旧只收前 20 个，但**把丢了几个如实回给调用方**（返回值里的 `dropped`），
    // 由它去说 —— 而不是让那几个消失得无影无踪。
    const capped = capList(atts, MAX_ATTACHMENTS_PER_MESSAGE);
    for (const a of capped.items) {
      const id = typeof a?.name === "string" ? attachmentIdOf(this.cfg.uploadsDir, projectId, a) : null;
      if (!id) {
        log.warn("attachment reference rejected (not an attachment id of this room)", { projectId, id: a?.id, path: a?.path });
        continue;
      }
      try {
        const f = await openAttachment(this.cfg.uploadsDir, projectId, id);
        // size/mime 不信客户端上报：size 取真实文件（客户端漏报/伪造小值会让移动端
        // 文本预览把 200MB 整段读进内存），mime 按扩展名重derive（仅作展示提示）
        out.push(attachmentRef({ id, name: a.name.slice(0, 120), mime: mimeOfExt(f.real), size: f.size }));
      } catch {
        log.warn("attachment reference rejected (missing or outside the room partition)", { projectId, id });
      }
    }
    return { items: out, dropped: capped.dropped };
  }

  /** Chat 消息：即发即存即广播。**每条人类消息都发给 AI**（2026-08-28 全员直达拍板，
   *  不再看 @；分流规则沿 2026-07-07 拍板）按阶段走：
   *  MAINTAIN（含 main 项目）→ 对话助手（Dev 模型，2026-10-13 Chat 并入 Dev；引擎空闲时全工具，
   *  非 run 引擎占用/锁冲突时只读降级）；
   *  其余阶段 → 引擎会话（DESIGN=Plan 模型 / DEVELOP..DEPLOY=Dev 模型，全编辑权限，
   *  对话即工作 —— EngineChatRouter 打包未读消息发起 runExclusive 轮）。
   *  两条路由 2026-09-16 起同一条插话规则：**聊天起的轮在途 → 并入当前轮**；Auto-Run / cron / gate / review
   *  起的轮在途、或 FIFO 前面有持有 → 静默持有等收尾。 */
  /** New Chat 截点（键名/解析收敛在 db.chatCutOf，一处定义三面共用）。 */
  private chatCutOf(projectId: string): number {
    return this.db.chatCutOf(projectId);
  }

  /** New Chat（2026-07-09，取代 web 端本地 Clear）：同步的整段对话重开。
   *  引擎会话作废（下一轮全新 CLI 对话）、截点进 kv（旧消息离开所有端的聊天视图，
   *  数据库保留）、旁观打包水位一并推进（旧未读不进新会话的 聊天引擎轮）、留
   *  「xxx 开启了新对话」系统标记（新对话的第一条），最后重发房间快照即刻切视图。 */
  /**
   * staff/aide 房「清空对话」：与项目房 New Chat 同一条截点纪律 —— 席位长活会话作废（kv resume id 删、
   * 流杀）+ 截点落 kv + 系统行 + 快照重发；静默持有的旧指令随旧对话归档**不执行**（项目房
   * flushHeldForNewChat 同语义，suppressSideEffects）。轮在途一律拒（engine_busy，客户端同一提示面）。
   * 截点配方与项目房逐字同款：高水位 + 1（persistMessage 单调化会把密集消息推到 wall-clock 之后）。
   */
  private handleStaffChatNew(ws: WebSocket, ctx: ClientCtx, roomId: string, staffId: string): void {
    const operatorLang = this.db.getUserById(ctx.user.id)?.lang;
    const startedText = this.translator.peek({ projectId: roomId }, `${ctx.user.name} started a new chat`, operatorLang);
    const outcome = this.late.staff.newChat(staffId);
    if (outcome !== "ok") {
      return this.sendTo(ws, {
        t: "err",
        code: "engine_busy",
        message: outcome === "busy" ? "The seat is busy — wait for the current turn to finish, then clear the chat" : "Unknown staff room",
      });
    }
    // iPhone 推送 hook 排着的那一发：不该再出现的（hook 删了 / Assistant 共享过 / 主人不在了）先撤掉，再随旧对话归档
    this.late.staff.dropStaleHookHeld?.(staffId);
    const flushedHeld = this.late.held.materializeAll(roomId, { suppressSideEffects: true });
    const highWater = Math.max(Date.now(), this.lastMsgAt.get(roomId) ?? 0);
    const cut = highWater + 1;
    this.db.kvSet(`chat-cut:${roomId}`, String(cut));
    this.db.kvSet(`chat-seen:${roomId}`, String(cut));
    // 2026-09-20 Ethan（直改，audit 7d513959 #1）· 未读水位也归零：这颗钮**按行发、不要求房活跃**
    // （T220），而客户端的 seen 水位只在进/出房时推 —— 不在这里清，rail 上那枚对勾就挂在一间刚被
    // 截断的空房上，直到用户进去才消。清了还要补一发 staff 帧，否则要等下一次任意 staff 帧才灭。
    this.db.clearChatReply(roomId);
    this.persistMessage({
      id: newId("m"),
      projectId: roomId,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: startedText,
      meta: { ui: { tone: "info", icon: "refresh" } },
      createdAt: cut,
    });
    if (flushedHeld > 0) {
      this.persistMessage({
        id: newId("m"),
        projectId: roomId,
        authorId: "system",
        authorName: "System",
        kind: "system",
        text: this.translator.peek({ projectId: roomId }, `${flushedHeld} queued instruction(s) were archived with the previous conversation without running`, operatorLang),
        meta: { ui: { tone: "warn", icon: "queue" } },
        createdAt: Date.now(),
      });
    }
    this.broadcastChatPending(roomId);
    // 未读对勾住在 staff 帧里（runtime.lastChatReplyAt），不在房快照里 —— 上面清了库还得把新帧发出去
    this.broadcastStaffs();
    // R6-C6 · 队列项按可见性逐收件人收窄，所以快照按每个订阅者各自成形（不能复用同一份编码帧）。
    // 这条广播只在清空/新开 staff 房对话时走一次（handleStaffChatNew），非热路径，每人过 ≤100 行 canAccess 成本可忽略。
    for (const [c, cctx] of this.clients) {
      if (cctx.subs.has(roomId) && c.readyState === WebSocket.OPEN) {
        this.sendTo(c, { t: "snapshot", snap: this.assembleStaffSnapshot(roomId, cctx.user) });
      }
    }
  }

  private handleChatNew(ws: WebSocket, ctx: ClientCtx, projectId: string): void {
    // staff/aide 房「清空对话」（Meng 2026-09-03）：同一帧、同一截点纪律，落点是席位而不是项目引擎
    const staffId = parseStaffRoom(projectId);
    if (staffId) {
      // AUDIT a75dfcfd #5 / da8ed9e4 · 清空是整房的截点 + 席位会话重置，归主人（「成员无配置权」）；成员与外人同一句拒
      if (!this.canManageStaff(ctx.user, staffId)) return this.sendTo(ws, { t: "err", code: "forbidden", message: "Only the owner of this assistant can clear its chat." });
      return this.handleStaffChatNew(ws, ctx, projectId, staffId);
    }
    const record = this.registry.get(projectId);
    if (!record) return;
    // 播报文案走 **peek（同步）**：这个 handler 从截点计算到会话作废是一串不容被 await
    // 撕开的状态变更 —— 实测把它改成 async 后，同一宏任务里紧随的 chat.send 会抢跑进
    // 旧会话（stop-interrupt 冒烟当场变红）。peek 缓存命中即译文，miss 先英文并后台预热。
    // lang 现查 DB —— ctx.user 是连接建立时的快照，/api/me 改语言不会刷新在线连接的缓存。
    const operatorLang = this.db.getUserById(ctx.user.id)?.lang;
    const startedText = this.translator.peek({ projectId }, `${ctx.user.name} started a new chat`, operatorLang);
    // 对话助手也算忙：它的回复基于截点前的转写，落库时间却在截点后——
    // 会成为"全新对话"的第一条旧上下文消息（newConversation 只管引擎流，管不到助手）
    if (this.late.orchestrator.isActive(record.id) || this.late.assistant.isBusy(record.id) || !this.late.sessions.newConversation(record)) {
      return this.sendTo(ws, {
        t: "err",
        code: "engine_busy",
        message: "The engine is busy — wait for the current turn to finish, then start the new chat",
      });
    }
    // 换轨（2026-08-28）：New Chat 同步作废对话席的长活会话 —— 它持有截点前的上下文，
    // 留着会把旧讨论带进"全新对话"的第一轮（isBusy 守卫已保证此刻无在跑聊天轮）。
    this.late.assistant.resetSession(record.id);
    // New Chat 清算：静默持有的旧指令物化进**旧对话**随截点归档——不清的话它们会
    // 滞留 kv，之后播放时进入并执行于全新对话（2026-07-18 review）。物化在截点计算
    // 之前：materialize 推高 lastMsgAt，高水位自然把它们盖进归档区。
    const flushedHeld = this.late.engineChat.flushHeldForNewChat(record);
    // 截点必须严格晚于每条旧消息的**最终** createdAt。persistMessage 会把密集到达的
    // 消息时间戳单调化（bump 到 last+1），可能推到 wall-clock 之前——直接用 Date.now()
    // 当截点，那批被推到未来的旧消息会以 >= cut 漏进新对话视图/助手上下文。
    // 锚到内存高水位 lastMsgAt（= 最后一条旧消息的最终时间戳；重启后为空则 Date.now 兜底），
    // cut = 高水位 + 1：旧消息一律 ≤ 高水位 < cut 被排除，marker 恰落在 cut 上（读取仍 >= cut）。
    const highWater = Math.max(Date.now(), this.lastMsgAt.get(record.id) ?? 0);
    const cut = highWater + 1;
    this.db.kvSet(`chat-cut:${record.id}`, String(cut));
    this.db.kvSet(`chat-seen:${record.id}`, String(cut));
    // 2026-09-20 Ethan（卡片「两边同语义」）· 未读水位一并归零，与席位房 `handleStaffChatNew` 同款：
    // 整段对话已随截点归档，没进过房的其他成员不该继续挂着一枚指向空房的对勾（本地 seen 水位只在
    // 进/出房时推，清不掉别人的）。`lastChatReplyAt` 全仓只喂未读判据，rail 排序走 `lastActiveAt`，
    // 清它不动次序。清完补一发 proj 帧，否则要等下一次任意 proj 广播才灭。
    this.db.clearChatReply(record.id);
    this.db.touchProject(record.id);
    this.broadcastProjects();
    this.persistMessage({
      id: newId("m"),
      projectId: record.id,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: startedText,
      meta: { ui: { tone: "info", icon: "refresh" } },
      createdAt: cut, // = 高水位+1；persistMessage 保持不变（cut > lastMsgAt），是新对话第一条
    });
    if (flushedHeld > 0) {
      // 归档回执：队列里的指令没有静默蒸发——随旧对话进了历史，但未执行。
      // 同样走 peek（这条必须赶在下面的 snapshot 重发**之前**落库，否则新快照里没有它）。
      this.persistMessage({
        id: newId("m"),
        projectId: record.id,
        authorId: "system",
        authorName: "System",
        kind: "system",
        text: this.translator.peek({ projectId }, `${flushedHeld} queued instruction(s) were archived with the previous conversation without running`, operatorLang),
        meta: { ui: { tone: "warn", icon: "queue" } },
        createdAt: Date.now(),
      });
    }
    void this.assembleSnapshot(record).then(
      (snap) => {
        const live = this.liveChatTurnField(record.id);
        this.broadcastQueueShaped(record.id, { t: "snapshot", snap, ...live }, () => ({ t: "snapshot", snap: this.slimSnapshot(snap), ...live }));
      },
      (err) => log.warn("snapshot assemble failed", { projectId: record.id, err: String(err) }),
    );
  }

  /** 该项目的定时任务全量广播（增删改 / 触发后推进时刻都走这里）。 */
  broadcastCron = (projectId: string): void => {
    const jobs = this.db.listCronJobs(projectId);
    // 防御式取 late（冒烟夹具可直构 hub 不走 init()）：席位缺席 ⇒ 空运行集，帧形不变。
    const running = this.cronRunningOf(projectId);
    this.broadcast(projectId, { t: "cron", projectId, jobs, ...(running.length ? { running } : {}) });
  };

  /** 此刻在跑的 cron job id（帧/快照共用；席位缺席 = 空集）：项目房 = 独立 cron 席位；席位房（review#2 @ 878ac0d8 #2）= 到点不起
   *  独立席、`fireStaffCronJob` 经房间投递起的是席位自己的 chat 轮 ⇒ 在跑集由 StaffManager 记（起轮即记、轮结清即清）。 */
  private cronRunningOf(projectId: string): string[] {
    const late = this.late as LateDeps | undefined;
    if (parseStaffRoom(projectId)) return late?.staff?.cronRunningJobIds(projectId) ?? [];
    return late?.cronSeat?.runningJobIds(projectId) ?? [];
  }

  /**
   * cron 的**唯一写入实现**（一套判据、两个入口）：人类 UI 的 WS 帧与 AI 的
   * `/internal/cron/*` 回环端点都走这三个方法。
   *
   * 这是 bugfind #1（AUDIT `15d7a15e`）的治本位：T35 只做了两个**人类** UI，
   * 写入面就只有已鉴权的 WS 帧 ⇒ AI 想把自己会话里的定时任务迁进来时**无路可走**，
   * 只能去猜 REST，撞上 `/api/*` 的登录闸拿到一个**误导性的 401**（那条路由根本不存在）。
   * 各写一份实现是下一个"改一处漏一处"，所以两个入口共用这里：上限、normalize、
   * 改内容转移作者、撤掉排队中那一发、广播，全都只有一份。
   *
   * `actor` 必须是**真实人类**：到点那条消息以 `createdBy` 的名义发出，而引擎读取链会滤掉
   * `NON_HUMAN_CHAT_AUTHORS` —— 写成 system 的定时任务，引擎根本读不到自己那条指令。
   * AI 入口的 actor 由服务端解析（见 `actingHumanOf`），**绝不接受调用方自报**。
   */
  /**
   * cron 三个写入动词**共用的错误出口**（review #1(B5) major）。
   *
   * 从前三处各写各的：`add` 是黑名单（除 `no_project` 外都转发）、`update` 是**白名单**
   * （只转发 `bad_request`）、`remove` **压根不看返回值**。于是 B5 新增 `too_long` 时，
   * **update 那条白名单把它默默吞了** —— 用户在 UI 上改一个超长 prompt，会看到"什么都没发生"：
   * 任务没变、也没有任何提示。**那正是这次 bugfind 要修的那个形状，我在修它的过程中又造了一个。**
   *
   * 所以这里定死用**黑名单**：**新增的 code 默认要让用户看见**，想让哪条闭嘴必须显式写进来。
   * 白名单的默认值是"沉默"，而沉默正是这一族 bug 的载体。
   * `no_project` 是唯一的例外 —— 项目不存在时客户端自己就知道，再弹一条只是噪音。
   */
  private ackCronWrite(ws: WebSocket, out: CronWriteResult): void {
    if (!out.ok && out.code !== "no_project") this.sendTo(ws, { t: "err", code: out.code, message: out.message });
  }

  /**
   * 定时任务的作用域（2026-10-11 Ethan：Assistant 也要定时，沿用项目那一套、不另写）：项目（registry 行）或
   * Assistant 房（`staff:<id>`，席位行在）。五个读写动词同一把闸；`id` 就是 `cron_jobs.project_id`（表无外键，
   * 席位房 key 直接当 project_id 存，与 messages / projects_meta 的寻址同款）。到点那一侧的分叉见 `fireCronJob`。
   */
  private cronScopeOf(projectId: string): { id: string; staffId: string | null } | null {
    const staffId = parseStaffRoom(projectId);
    if (staffId) return this.db.getStaff(staffId) ? { id: projectId, staffId } : null;
    const record = this.registry.get(projectId);
    return record ? { id: record.id, staffId: null } : null;
  }

  /** cron 的说明 / 收尾回执落哪一页：项目房 = 任务页（resolveTaskRoom）；Assistant 房 2026-10-20 起也是任务房（TASK_ROOM，任务面 Logs）。 */
  private cronNoticeRoom(projectId: string): string {
    return parseStaffRoom(projectId) ? TASK_ROOM : this.resolveTaskRoom(projectId);
  }

  /** 2026-10-28 · App Review 演示用户（或它的 Assistant，作者 `staff:<id>` 按主人算）写定时任务一律拒：
   *  任务会在每日 AI 预算检查之外继续花钱（demo-user.ts）。放在 cronAdd / cronUpdate 这一处，UI、`/internal/cron`、Assistant 工具三条路都过。 */
  private demoCronRefusal(actor: CronActor, scopeId: string): CronWriteResult | null {
    const userId = actor.id.startsWith("staff:") ? this.db.getStaff(actor.id.slice("staff:".length))?.ownerUserId : actor.id;
    const byDemo = !!userId && this.db.getUserById(userId)?.demo === true;
    // review 第五轮：演示用户的话可能并进别人起的轮（共享 Assistant / 演示项目里有人同时在聊），那一轮的作者不是演示用户。
    // 所以 AI 发起的写再按范围判一次：这个项目 / Assistant 房对演示用户可见 ⇒ 拒（演示组里只有演示项目，正常用户不受影响）
    const inDemoScope = actor.via === "ai" && activeDemoBudget()?.covers(scopeId) === true;
    if (!byDemo && !inDemoScope) return null;
    log.info("demo user cron write refused", { actor: actor.id, via: actor.via, reason: byDemo ? "demo author" : "demo-visible scope" });
    return { ok: false, code: "demo_refused", message: "Scheduled tasks aren't available in the demo account." };
  }

  cronAdd(projectId: string, input: { title: unknown; prompt: unknown; schedule: unknown; note?: unknown }, actor: CronActor): CronWriteResult {
    const demoRefusal = this.demoCronRefusal(actor, projectId);
    if (demoRefusal) return demoRefusal;
    const record = this.cronScopeOf(projectId);
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    const title = String(input.title ?? "").trim().slice(0, 120);
    // **prompt 是指令类字段：超限拒收，绝不裁短**（bugfind #1 @ `99b07dd2`）。
    // 从前这里是 `.slice(0, 4000)` —— 裁完的值直接当权威值落库，随后的校验只问"还非空吗"，
    // 于是**超长输入被归一化成了一个合法的短输入**，调用方拿到 200 + created，
    // 而到点执行的 `@GenkiAI <prompt>` 已经缺了后半段。
    // 这与下面第 1206 行那句"明确报错而不是静默丢"是同一条原则 —— 它当时只写在注释里。
    const promptCheck = checkInstruction(input.prompt, "The instruction");
    if (!promptCheck.ok) return { ok: false, code: "too_long", message: promptCheck.message };
    const prompt = promptCheck.value;
    // 备注（T124）是**保原文**的指令类字段：只判长度与「全空白 ⇒ 空」，内容零 trim
    // （grade#1 R2：首行缩进等边缘空白也是用户写的，trim 掉就不是「原文下发」了）
    const noteCheck = checkVerbatimInstruction(input.note ?? "", "The note");
    if (!noteCheck.ok) return { ok: false, code: "too_long", message: noteCheck.message };
    const note = noteCheck.value;
    const schedule = normalizeCronSchedule(input.schedule);
    if (!title || !prompt || !schedule) {
      return { ok: false, code: "bad_request", message: "A title, an instruction and a schedule are all required." };
    }
    if (this.db.countCronJobs(record.id) >= MAX_CRON_JOBS_PER_PROJECT) {
      // 明确报错而不是静默丢：定时任务是"你以为它在跑"的东西，静默失败最伤
      return { ok: false, code: "cron_limit", message: `This ${record.staffId ? "assistant" : "project"} already has ${MAX_CRON_JOBS_PER_PROJECT} scheduled tasks.` };
    }
    const now = Date.now();
    const job: CronJob = {
      id: newId("cron"),
      projectId: record.id,
      title,
      prompt,
      schedule,
      ...(note ? { note } : {}),
      enabled: true,
      createdBy: actor.id,
      createdByName: actor.name,
      createdAt: now,
      updatedAt: now,
      nextRunAt: nextCronRun(schedule, now),
    };
    this.db.insertCronJob(job);
    this.db.setCronAuthoredBy(job.id, actor.authoredBy ?? null);
    this.broadcastCron(record.id);
    log.info("cron job created", { projectId: record.id, jobId: job.id, by: actor.name, via: actor.via ?? "ui" });
    return { ok: true, job };
  }

  cronUpdate(
    projectId: string,
    jobId: string,
    patch: { title?: unknown; prompt?: unknown; schedule?: unknown; enabled?: unknown; note?: unknown },
    actor: CronActor,
  ): CronWriteResult {
    const demoRefusal = this.demoCronRefusal(actor, projectId);
    if (demoRefusal) return demoRefusal;
    const record = this.cronScopeOf(projectId);
    const job = record ? this.db.getCronJob(jobId) : null;
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    if (!job || job.projectId !== record.id) return { ok: false, code: "no_job", message: "That scheduled task no longer exists." };
    const schedule = patch.schedule !== undefined ? normalizeCronSchedule(patch.schedule) : job.schedule;
    if (!schedule) return { ok: false, code: "bad_request", message: "That schedule is not valid." };
    const title = patch.title === undefined ? job.title : String(patch.title).trim().slice(0, 120);
    // 与 `cronAdd` **同一条路**（两条路径行为必须一致 —— 从前它们也是一致的：一起静默裁）
    let prompt = job.prompt;
    if (patch.prompt !== undefined) {
      const check = checkInstruction(patch.prompt, "The instruction");
      if (!check.ok) return { ok: false, code: "too_long", message: check.message };
      prompt = check.value;
    }
    // 备注（T124）：undefined = 不动；提供空串 = 清空（备注本来可空，清空是合法编辑）
    let note = job.note;
    if (patch.note !== undefined) {
      const check = checkVerbatimInstruction(patch.note, "The note");
      if (!check.ok) return { ok: false, code: "too_long", message: check.message };
      note = check.value || undefined;
    }
    if (!title || !prompt) return { ok: false, code: "bad_request", message: "Title and instruction cannot be empty." };
    const enabled = patch.enabled === undefined ? job.enabled : patch.enabled === true;
    // **改期 / 重新启用都要重算下次时刻**：沿用旧的 next_run_at 会让"改成每天 9 点"
    // 在今天仍按旧时刻跑一次；停用期间那个时刻还可能早就过去了（一启用就立刻触发）。
    // **改了内容就转移作者**（review #1 major）：到点那条消息是以 `createdBy` 的名义发出去的，
    // 而项目里任何成员都能改别人的任务 —— 不转移的话，B 改了 prompt、将来却以 A 的名义在
    // 聊天里执行，等于替 A 说话。**纯开关不算改内容**（停用/启用不是"写了这条指令"）。
    // 备注也是"写了这条指令"的一部分（到点随 prompt 原文下发）——改它同样转移作者
    const contentChanged = title !== job.title || prompt !== job.prompt || note !== job.note || JSON.stringify(schedule) !== JSON.stringify(job.schedule);
    // R8-CRON-1 · 作者已不能访问项目的任务（移出成员时被停用的那种）不能靠纯开关重新启用 —— 到点会被再次停用；
    // 要接手就改内容（改内容 ⇒ 作者转成改的人）。
    if (enabled && !job.enabled && !contentChanged && !job.action && !this.cronAuthorActive(job)) {
      return { ok: false, code: "author_gone", message: `${job.createdByName} can no longer access this project. Edit the task (you become its author), then enable it.` };
    }
    const rescheduled = patch.schedule !== undefined || (enabled && !job.enabled);
    const next: CronJob = {
      ...job,
      title,
      prompt,
      schedule,
      enabled,
      ...(contentChanged ? { createdBy: actor.id, createdByName: actor.name } : {}),
      updatedAt: Date.now(),
      nextRunAt: rescheduled ? nextCronRun(schedule, Date.now()) : job.nextRunAt,
    };
    // exactOptionalPropertyTypes 下不能靠 spread 带 undefined —— 显式落定 note 的三态
    if (note) next.note = note;
    else delete next.note;
    this.db.updateCronJob(next);
    // 内容换了 ⇒ 担保跟着换人（或作废）：写入方没带担保（AI 入口归属到的人不是起这一轮的人）就没人担保，到点那一轮不开任何人的云浏览器
    if (contentChanged) this.db.setCronAuthoredBy(job.id, actor.authoredBy ?? null);
    // A4-2 · **非作者**把 cron 重新启用（停用→启用）⇒ 作废 cron 担保（authored_by 设 null）：否则到点那一轮会按原作者
    // 开他的云浏览器而没有本人新同意（auto-run.ts browserPrincipalOf）。本人自己启用 ⇒ 保留。纯开关不算 contentChanged，故单列。
    else if (enabled && !job.enabled) {
      const curAuthor = this.db.cronAuthoredBy(job.id);
      if (curAuthor && curAuthor !== actor.authoredBy) this.db.setCronAuthoredBy(job.id, null);
    }
    // **改了就撤掉还在排队的那一发**（review #2 major）：这条任务可能已经触发过、指令正挂在
    // 持有队列里等引擎。此时你改了 prompt / 改了期 / 干脆停用，那条**旧**指令却还会照常执行
    // —— 停用之后又跑一次尤其离谱。`remove` 一开始就撤了，`update` 漏了，两条路必须同规矩。
    // T181 · `changedKeys` 上提到撤单之前（**纯只读比对，不碰 `next` 的构造，也不碰
    // `contentChanged` / `rescheduled` 的取值**——原位置的注释同款纪律），因为下面这条
    // 撤单留痕的级别要跟着**触发它的那次变更**的实质性走。
    const changedKeys = CRON_DIFF_KEYS.filter((k) =>
      k === "schedule" ? JSON.stringify(schedule) !== JSON.stringify(job.schedule)
      : k === "title" ? title !== job.title
      : k === "prompt" ? prompt !== job.prompt
      : k === "note" ? note !== job.note
      : enabled !== job.enabled,
    );
    const substantive = cronChangeIsSubstantive(changedKeys);
    if (contentChanged || enabled !== job.enabled) {
      const dropped = this.late.held.dropStaleCron(record.id, { jobId: job.id, nowMs: Date.now() });
      // 级别跟随实质性，**不是**跟着 ② 无脑降：实质变更 ⇒ 默认通道留痕；纯备注那种 ⇒ debug。
      // 持有队列的 cron 支线已退役（fireCronJob 不再落 `meta.cron` 消息），这里只清退役前留在队里的残余。
      if (dropped > 0) (substantive ? log.info : log.debug)("withdrew a queued instance because its cron job changed", { jobId: job.id, dropped, substantive });
    }
    this.broadcastCron(record.id);
    // T61 · 逐 job 一条 → 同批合并。单发也走这里（批里就 1 个 ⇒ 一条 "1 job"），语义不变。
    // T141 · 那份「这次改了哪些字段」的只读比对（`changedKeys`）**已上提到撤单之前**（T181），
    // 因为撤单留痕的级别也要读它；这里原样消费，口径一个字没变。
    this.noteCronJobUpdated(record.id, job.id, changedKeys);
    return { ok: true, job: next };
  }

  cronRemove(projectId: string, jobId: string, actor: CronActor): CronWriteResult {
    const record = this.cronScopeOf(projectId);
    const job = record ? this.db.getCronJob(jobId) : null;
    if (!record) return { ok: false, code: "no_project", message: "Project does not exist." };
    if (!job || job.projectId !== record.id) return { ok: false, code: "no_job", message: "That scheduled task no longer exists." };
    this.db.deleteCronJob(job.id);
    // 队列里可能还挂着这个 job 发出的、尚未执行的那一条 —— 一并撤掉，
    // 否则删掉任务之后它还会跑一次（用户看来就是"删了还跑"）
    this.late.held.dropStaleCron(record.id, { jobId: job.id, nowMs: Date.now() });
    this.broadcastCron(record.id);
    log.info("cron job removed", { projectId: record.id, jobId: job.id, by: actor.name, via: actor.via ?? "ui" });
    return { ok: true, job };
  }

  cronList(projectId: string): CronJob[] {
    return this.cronScopeOf(projectId) ? this.db.listCronJobs(projectId) : [];
  }

  /**
   * AI 入口的作者归属：**服务端解析出一个真实人类**，绝不信调用方自报。
   *
   * 取"这个项目里最后一个发言的人类"——全员直达后每条人话都是发给 AI 的，与引擎路由
   * 自己算 `submitter` 的规则同源（`engine-chat` 取最新一条人话的 authorId）：
   * AI 此刻正是在替这个人干活。退一步取 owner。两条都落空就**明确失败**，
   * 因为写不出真实作者的定时任务到点会以 system 名义发消息，而引擎读不到它 —— 那种
   * "建好了却永远不执行"的任务比报错坏得多。
   */
  actingHumanOf(projectId: string): CronActor | null {
    const msgs = this.db.chatMessagesSince(projectId, 0);
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i]!;
      if (m.kind !== "text" || NON_HUMAN_CHAT_AUTHORS.has(m.authorId)) continue;
      const user = this.db.getUserById(m.authorId);
      // R8-CRON-1 · 只认此刻还能访问这个项目的人：被移出的人若恰是最后发言者，席位此后建的任务 / 推送不能再记在他名下
      if (user && this.canAccess(user, projectId)) return { id: user.id, name: user.name, via: "ai" };
    }
    const owner = this.db.listUsers().find((u) => u.role === "owner");
    return owner && this.canAccess(owner, projectId) ? { id: owner.id, name: owner.name, via: "ai" } : null;
  }

  /** R8-CRON-1 · 任务作者此刻还能不能访问这个项目（被移出 team / team 不再开放该项目 / 账号没了 ⇒ 不能）。
   *  review #22 #1 · Assistant 写在项目上的任务作者是 `staff:<id>`（users 表里没有这一行）：
   *  按这只席位自己的可见集合判（主人与共享成员可见集合的交集，与席位工具的 `inScope` 同一口径）——主人失去项目 / 席位没了 ⇒ 停用。 */
  private cronAuthorActive(job: CronJob): boolean {
    if (job.createdBy.startsWith("staff:")) {
      const staff = this.db.getStaff(job.createdBy.slice("staff:".length));
      return !!staff && this.lateDep("staff").visibleProjectIdsOf(staff).includes(job.projectId);
    }
    const author = this.db.getUserById(job.createdBy);
    return !!author && this.canAccess(author, job.projectId);
  }

  /**
   * R8-CRON-1 · 停用作者已失去访问权的任务，并在任务面留一句说明。从前移出成员只删成员行，他建的任务照旧每天以他的名义、
   * 全写权限、带项目推送 token 与他的云浏览器跑下去。担保（authored_by）一并作废；留下的成员改内容即可接手。
   */
  private retireOrphanCron(job: CronJob, reason: string): void {
    if (!job.enabled) return;
    this.db.updateCronJob({ ...job, enabled: false, updatedAt: Date.now() });
    this.db.setCronAuthoredBy(job.id, null);
    this.late.held.dropStaleCron(job.projectId, { jobId: job.id, nowMs: Date.now() });
    this.broadcastCron(job.projectId);
    log.info("cron job disabled: its author can no longer access the project", { projectId: job.projectId, jobId: job.id, author: job.createdBy, reason });
    const zh = (this.db.listUsers().find((u) => u.role === "owner")?.lang ?? "").startsWith("zh");
    const title = job.title.replace(/\s+/g, " ").slice(0, 80);
    this.postAssistantChatMessage(
      job.projectId,
      zh
        ? `⚠️ 定时任务「${title}」已停用：创建者 ${job.createdByName} 已不能访问这个项目。要继续使用，请编辑任务内容（编辑后由你署名），再启用。`
        : `⚠️ Scheduled task "${title}" was disabled: its author ${job.createdByName} can no longer access this project. To keep it, edit the task (you become its author) and enable it again.`,
      undefined,
      this.cronNoticeRoom(job.projectId),
    );
  }

  /** R8-CRON-1 · 成员变动（移出 team / team 的项目集合变了 / 删 team）之后扫一遍全部任务，停用作者已失去访问权的那些。返回停用条数。 */
  sweepCronAuthors(reason: string): number {
    let disabled = 0;
    for (const job of this.db.listAllCronJobs()) {
      if (!job.enabled || job.action || this.cronAuthorActive(job)) continue;
      this.retireOrphanCron(job, reason);
      disabled += 1;
    }
    return disabled;
  }

  /**
   * 定时任务到点 —— **起独立 cron 席位的一次性 CLI 轮**（2026-09-01 Meng 拍板，取代
   * 「像人一样在 Chat 里 @ 一次」的旧投递）。
   *
   * 契约：不发消息进聊天、不进持有队列、不看 phase 路由 —— 所有 prompt 型任务统一走
   * `CronSeat.fire`，与主 chat / Auto-Run 并行（单写租约仍共享：道被占则该发降级只读）。
   * 席位忙（本项目已有 cron 轮在途）⇒ **本发直接丢弃**（席位内留痕）——防堆积语义随
   * 持有队列的 cron 支线一并退役，不再有 `meta.cron.expiresAt` 的过期账。
   * 指令文本（prompt + note 原文拼接）与创建者语言由席位自取（`job` 上都有）；
   * 每轮一条 Logs 行经 `postCronTaskLog` 落任务面（起跑 → 🍺 / 🛑 / ⚠️ 原地更新），ask 卡按 origin=cron 归任务房。
   */
  fireCronJob = (job: CronJob): CronFireOutcome | undefined => {
    const staffId = parseStaffRoom(job.projectId);
    if (staffId) return this.fireStaffCronJob(staffId, job);
    const record = this.registry.get(job.projectId);
    if (!record || this.registry.isDeleting?.(record.id)) return undefined; // R8-CQ-2 · 正在删的项目不起 cron 席位轮（调度器那道之外的兜底）
    // R8-CRON-1 · 到点复核作者：成员变动的清扫之外的兜底（门户名单同步、账号删除等不经 team 路由的变动）
    if (!job.action && !this.cronAuthorActive(job)) {
      this.retireOrphanCron(this.db.getCronJob(job.id) ?? job, "fire");
      return "skipped_author_gone";
    }
    this.db.touchProject(record.id);
    return this.late.cronSeat.fire(job); // AUDIT 3de86202 #3 · outcome 交回调度器（dropped_busy / skipped_host_updating 不再记成 fired）
  };

  /**
   * Assistant 房的定时任务到点（2026-10-11 Ethan：Asst 也要定时，沿用项目那一套、不另写）。席位房没有项目目录、
   * 也不起独立 cron 席位：这一发**按「到点像人一样在房里说一次」投递** —— 以创建者名义、经 `deliverStaffRoomText`
   * 这唯一入口落进席位房（`meta.cron` 带 jobId / title / expiresAt，两端气泡挂闹钟角标）。席位闲 ⇒ 当场起轮；
   * 忙 ⇒ 进持有队列按 FIFO 等（**不并入**在途轮，见 deliverStaffRoomText）；到下一次触发时刻还没轮到 ⇒ 作废
   * （held-queue `dropStaleCron` 的过期账 —— 项目房退役前的防堆积语义在这里原样复用，不另造第二套）。
   * 指令文本与项目席同源（`composeCronInstruction`）；到点那条与席位的回复都落席位房的**任务房**（任务面 Logs，2026-10-20 Ethan）：
   * 不推送、不推进未读，与项目 cron 回执同口径（deliverStaffRoomText 钉页，staff/seat.ts chatTurn 的 cron 分支与 manager 的页判据）。
   * 带 `action` 的任务（内建动作，命令在项目目录里跑）席位房不收：UI 入口本就写不出 action，这里只兜底。
   */
  private fireStaffCronJob(staffId: string, job: CronJob): CronFireOutcome | undefined {
    if (!this.db.getStaff(staffId) || !this.late.staff.acceptsRoomMessage(staffId)) return undefined;
    if (job.action) {
      log.warn("cron action job on an assistant room — skipped (actions run in a project directory)", { staffId, jobId: job.id, action: String(job.action) });
      return undefined;
    }
    // R8-CRON-1 · 到点复核作者（项目分支同款）：主人失去这只席位 / 账号没了 ⇒ 停用并留一句
    if (!this.cronAuthorActive(job)) {
      this.retireOrphanCron(this.db.getCronJob(job.id) ?? job, "fire");
      return "skipped_author_gone";
    }
    const nowMs = Date.now();
    // 同一条任务上一发还在队里等 ⇒ 先撤（防堆积①：队列跑得慢时不攒出一串同样的指令）
    const dropped = this.late.held.dropStaleCron(job.projectId, { jobId: job.id, nowMs });
    if (dropped > 0) log.info("withdrew a queued instance because the same cron job fired again", { staffId, jobId: job.id, dropped });
    const author = this.db.getUserById(job.createdBy);
    // expiresAt = 下一次触发时刻（调度器先推进 next_run_at 再触发，job 上已是下一次）
    const meta = { cron: { jobId: job.id, title: job.title, expiresAt: job.nextRunAt } };
    // review#1 @ 4f20fb01 #2 · 投递链落队之前还要 await 快照刷新 / 排在前面的消息；这一小段里任务被删、改、停用，
    // `cronRemove` 的 dropStaleCron 撤不到还没进队的这条 ⇒ 落队前再核一次（与重启续轮代发共用的 `admit` 闸）：
    // 任务还在、enabled、没改过（updatedAt 只在 cronUpdate 变）、作者仍可及、没过期。
    const admit = (): boolean => {
      const live = this.db.getCronJob(job.id);
      const ok = !!live && live.enabled && live.updatedAt === job.updatedAt && this.cronAuthorActive(live) && !isExpiredCronMessage(meta, Date.now());
      if (!ok) log.info("scheduled instruction withdrawn before delivery: the job was removed, changed or disabled while delivery waited", { staffId, jobId: job.id, title: job.title, exists: !!live });
      return ok;
    };
    void this.deliverStaffRoomText(staffId, { id: job.createdBy, name: author?.name ?? job.createdByName }, composeCronInstruction(job), undefined, undefined, undefined, meta, admit);
    return "started";
  }

  /** 调度器的定时任务通告（重启打断后的重跑 / 跳过，`cronInterruptedNotice`）落库口：英文罐头按创建者 Output Lang 翻（peek，整表随
   *  warmNoticeTranslations 预热），以 GenkiAI 身份进任务房（房间归属与 ask 卡同源）。
   *  2026-09-22 Ethan（直改）· 定时任务的产出**不打**未读对勾：`quietUnread` 让这条消息落库、广播、进任务面，但不推进 lastChatReplyAt。 */
  postCronTaskNotice = (projectId: string, log: CronRunLogPayload, turnId: string, createdBy: string): void => {
    const text = renderRunLog(log.pieces, (template) => this.translator.peek({ projectId }, template, this.db.getUserById(createdBy)?.lang));
    this.postAssistantChatMessage(projectId, text, turnId, this.cronNoticeRoom(projectId), { quietUnread: true });
  };

  /** 定时任务每轮在任务面 Logs 里的那一条（`cron/run-log.ts`，2026-10-25 Ethan）：首发落库 + 广播项目列表（与 postCronTaskNotice 同口径，
   *  不推进未读对勾），之后同 id 原地更新正文（`upsertMessage(m, false)`：createdAt 钉首发值，db 维护 `taskContentUpdatedAt`，
   *  客户端 `updateMessages` 按 id 原位替换）。回这条的 createdAt，席位记下来供后续更新。 */
  postCronTaskLog = (projectId: string, ref: { id: string; createdAt: number | null }, log: CronRunLogPayload, turnId: string, createdBy: string, run?: { jobId: string; title: string }): number => {
    const isFirst = ref.createdAt === null;
    // T350 · 行的标记 `meta.cronRun`（任务 id、任务名、状态、结束时刻）：两端按它给这一行画回复按钮；在跑的行没有 endedAt
    const state = log.state ?? "done";
    const cronRun: CronRunMeta | null = run ? { jobId: run.jobId, title: run.title, state, ...(state === "running" ? {} : { endedAt: Date.now() }) } : null;
    // 英文罐头按创建者 Output Lang 翻（peek：缓存命中即译文、miss 先英文并后台预热；整表随 warmNoticeTranslations 预热）；模型正文是占位的填充值，不翻
    const lang = this.db.getUserById(createdBy)?.lang;
    const text = renderRunLog(log.pieces, (template) => this.translator.peek({ projectId }, template, lang));
    const m: ChatMessage = {
      id: ref.id,
      projectId,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "text",
      text,
      meta: { chatAi: true, ...(cronRun ? { cronRun } : {}) },
      turnId,
      createdAt: ref.createdAt ?? Date.now(),
      ...this.roomField(this.cronNoticeRoom(projectId)),
    };
    this.upsertMessage(m, isFirst);
    if (isFirst) this.broadcastProjects();
    return m.createdAt;
  };

  /**
   * T244 · 记忆挂钩②：通话中模型要 recall / remember / forget（或 2026-09-08 起的 `delegate` 委托文字脑查）⇒ 客户端转来的帧在这里落地。
   * 身份**只由服务端定**：`staffId` 的主人必须就是这条连接的用户（非主人 ⇒ `err voice_forbidden`，记忆客户端零请求）；
   * 实参过 `voiceToolArgs` 白名单——客户端 / 模型塞进来的任何身份字段一律剥掉。走既有 `StaffManager.memoryTool`
   * （与 `/internal/staff/memory` 同一条路：不可达 ⇒ ok:false 可读错误 + 席位翻 memoryUnreachable），结果只回给发帧的连接。
   */
  /**
   * 2026-09-08 · 平台语音面此刻可不可用（`auth.ok` 的 `capabilities.voice`）。启动探针与周期探针写它：
   * 平台没配网关 key、或这台 Studio 到平台的通道断了 ⇒ false ⇒ 两端通话按钮置灰（与从前"本机没 key"同一个位）。
   */
  private voiceCapable = false;
  /** 2026-09-09 · 口述转写那条路通不通（`/voice/transcribe`）。与 `voiceCapable` 分开：
   *  老一代 relay 会挡掉转写却放行签发 —— 通话该亮着，只有「按住说话」该消失。 */
  private dictationCapable = false;
  /** Assistant 回复朗读此刻能不能合成（`capabilities.speech`）：探针写，两端按它画朗读键。 */
  private speechCapable = false;
  /** 平台语音客户端（记账用；签发在 StaffManager）。null = 这台 Studio 没有平台通道。 */
  private voicePlatform: VoicePlatformClient | null = null;
  setVoicePlatform(client: VoicePlatformClient | null): void {
    this.voicePlatform = client;
  }
  /** T260(2)§C · 会议转写代理那一位：**只进日志行**，不进 capabilities 帧（MeetingPipeline 读的是 voiceProbe，不是 hub）。
   *  探针每发先记它、再调 setVoiceCapable —— 三位合成**一行** `voice capability changed {voice, dictation, meeting}`，任一位翻了才出
   *  （从前 voice 与 meeting 同一毫秒各占一行，每次重启 +2）。 */
  private meetingCapable = false;
  private meetingDirty = false;
  setMeetingCapable(next: boolean): void {
    if (this.meetingCapable === next) return;
    this.meetingCapable = next;
    this.meetingDirty = true;
  }
  /** T260(3) · 启动收口：boot 窗口内的第一次翻位折进 `boot settled`（回 true ⇒ 本行降 debug）；studio.ts 接线，缺省不折。 */
  foldVoiceLine: ((fields: { voice: boolean; dictation: boolean; meeting: boolean; speech: boolean; detail?: string }) => boolean) | null = null;

  /** 探针结果：变了就把新的能力位广播给所有在线连接（不必等他们重连）。 */
  setVoiceCapable(next: boolean, detail?: string, nextDictation = next, nextSpeech = false): void {
    const flipped = this.voiceCapable !== next || this.dictationCapable !== nextDictation || this.speechCapable !== nextSpeech;
    if (!flipped && !this.meetingDirty) return;
    this.voiceCapable = next;
    this.dictationCapable = nextDictation;
    this.speechCapable = nextSpeech;
    this.meetingDirty = false;
    const fields = { voice: next, dictation: nextDictation, meeting: this.meetingCapable, speech: nextSpeech, ...(detail ? { detail } : {}) };
    log[this.foldVoiceLine?.(fields) ? "debug" : "info"]("voice capability changed", fields);
    // 帧只在通话 / 口述 / 朗读三位变了才广播（meeting 位不在帧里，只翻它不该惊动客户端）
    if (flipped) this.broadcastAll({ t: "capabilities", capabilities: { internalTools: this.cfg.internalTools, voice: next, dictation: nextDictation, speech: nextSpeech, voiceUsageReceipts: true } });
  }

  /**
   * 2026-09-08 · 语音通话 usage 记账（方案 B）：`staffId` 的主人必须就是这条连接的用户（否则 `err voice_forbidden`、不记账）；
   * usage 是客户端上报的 OpenAI `response.done.usage`（通话直连网关，服务端看不到事件流），按 shared `voiceUsageCostUsd` 折美元记到
   * 「用户 + UTC 当日」，回 `voice.budget`；到上限 `exceeded` ⇒ 客户端以 budget 收尾。日志只记金额与 id，不记 usage 原文以外的东西。
   */
  /**
   * T246 · 每通话已记过账的 responseId（幂等键 = (callId, responseId)）。上游网关流不保证 exactly-once（2026-09-09 实录：同一
   * response.done 82ms 内两次 ⇒ `voice.usage` 两帧 ⇒ 扣了两次），这里在**收帧的同步刻**登记（第二帧到时第一笔 charge 还在飞），
   * 重复帧不进 charge、写 debug、原样回上一次的 `voice.budget`。每通话有界（`VOICE_USAGE_IDS_MAX`），通话结束（final 轮）即清；
   * 没送 final 的僵尸通话按 `VOICE_USAGE_CALL_TTL_MS` 扫掉。没带 responseId 的帧（老客户端）没有幂等键，照旧逐帧记账。
   */
  private voiceUsageSeen = new Map<string, VoiceUsageSeen>();
  /** T268 · 可靠回执的等待账：首败 WARN / 每通电话 10 分钟一行摘要 / 确认时 settled（Main 与 Space 同一个 handler）。 */
  private readonly voiceReceiptWaits = new VoiceReceiptWaits();

  private voiceUsageSeenFor(callId: string): VoiceUsageSeen {
    const now = Date.now();
    if (this.voiceUsageSeen.size > 64) {
      for (const [k, v] of this.voiceUsageSeen) if (now - v.at > VOICE_USAGE_CALL_TTL_MS) this.voiceUsageSeen.delete(k);
    }
    let cur = this.voiceUsageSeen.get(callId);
    if (!cur) {
      cur = { ids: new Set(), inflight: new Map(), budget: null, at: now, lastElapsedSec: 0, lastTickAt: now };
      this.voiceUsageSeen.set(callId, cur);
    }
    cur.at = now;
    return cur;
  }

  /** 通话结束（final 轮）⇒ 该通话的幂等键集合整个清掉。 */
  private clearVoiceUsageSeen(callId: string): void {
    this.voiceUsageSeen.delete(callId);
  }

  private handleVoiceUsage(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "voice.usage" }>): void {
    if (frame.usageId !== undefined) return this.handleReliableVoiceUsage(ws, ctx, frame);
    const staff = this.db.getStaff(frame.staffId);
    if (!staff || !staff.ownerUserId || staff.ownerUserId !== ctx.user.id) {
      log.warn("voice usage refused", { staffId: frame.staffId, userId: ctx.user.id, reason: staff ? "not_owner" : "no_staff" });
      return this.sendTo(ws, { t: "err", code: "voice_forbidden", message: "Only the assistant's owner can report a call's usage." });
    }
    const platform = this.voicePlatform;
    if (!platform) return;
    // T246 · 幂等：同 (callId, responseId) 只记一次账。登记在同步刻——第二帧常在第一笔 charge 落定之前到达。
    const seen = this.voiceUsageSeenFor(frame.callId);
    // 平台快照（`week` 嵌套）与已扁平的回帧快照（duplicate 分支回 `seen.budget` / inflight 结果）都走这里：周三格两种形状都不许丢
    const wireOf = (out: { spentUsd: number; limitUsd: number; exceeded: boolean; week?: { callSec: number; callLimitSec: number; resetsAt: number }; callSec?: number; callLimitSec?: number; resetsAt?: number }): VoiceBudgetWire => ({
      spentUsd: out.spentUsd,
      limitUsd: out.limitUsd,
      exceeded: out.exceeded,
      ...(out.week
        ? { callSec: out.week.callSec, callLimitSec: out.week.callLimitSec, resetsAt: out.week.resetsAt }
        : out.callSec !== undefined && out.callLimitSec !== undefined && out.resetsAt !== undefined
          ? { callSec: out.callSec, callLimitSec: out.callLimitSec, resetsAt: out.resetsAt }
          : {}),
    });
    const replyBudget = (out: VoiceBudgetWire): void => this.sendTo(ws, { t: "voice.budget", callId: frame.callId, ...wireOf(out) });
    // 2026-09-13 · 通话按周分钟记账：本帧覆盖的秒数 = 客户端累计秒数的增量（`elapsedSec`，新客户端）；老客户端没有这一格 ⇒ 按两帧到达间隔估。
    // 收尾帧（`final`，usage 为空）只补最后一段秒数；秒数在幂等判定之外——重复的 response.done 帧不再算秒（下面 duplicate 分支直接回）。
    const nowMs = Date.now();
    const elapsed = typeof frame.elapsedSec === "number" && Number.isFinite(frame.elapsedSec) && frame.elapsedSec >= 0 ? frame.elapsedSec : null;
    const takeSeconds = (): number => {
      const seconds = elapsed !== null ? Math.max(0, Math.round(elapsed - seen.lastElapsedSec)) : Math.max(0, Math.round((nowMs - seen.lastTickAt) / 1000));
      if (elapsed !== null) seen.lastElapsedSec = Math.max(seen.lastElapsedSec, elapsed);
      seen.lastTickAt = nowMs;
      return seconds;
    };
    if (frame.responseId) {
      const rid = frame.responseId;
      if (seen.ids.has(rid)) {
        log.debug("voice usage duplicate", { staffId: staff.id, userId: ctx.user.id, callId: frame.callId, responseId: rid });
        const inflight = seen.inflight.get(rid);
        if (inflight) {
          // 第一笔还在飞（实录里两帧相隔 82ms）：等它落定，把同一份结果原样回——两帧收到的 voice.budget 一致
          void inflight.then(replyBudget).catch(() => undefined);
          return;
        }
        if (seen.budget) return replyBudget(seen.budget);
        // 第一笔早已落定但没留下快照（不会发生；兜底）：查一次当前值再回，仍不记账
        void platform.budget({ id: ctx.user.id, email: ctx.user.email }).then(replyBudget).catch(() => undefined);
        return;
      }
      seen.ids.add(rid);
      if (seen.ids.size > VOICE_USAGE_IDS_MAX) seen.ids.delete(seen.ids.values().next().value as string);
    }
    const usd = voiceUsageCostUsd(frame.usage);
    const seconds = takeSeconds();
    // 记账在平台（全平台一份台账）：不可达只记 WARN、不打断通话 —— 这一条的钱漏记，
    // 好过把人正在说的话掐掉；新通话在平台回来之前本来就签不出来。
    const charge = platform.charge({ id: ctx.user.id, email: ctx.user.email }, { usd, kind: "call", seconds }).then(wireOf);
    if (frame.responseId) seen.inflight.set(frame.responseId, charge);
    void charge
      .then((out) => {
        seen.budget = out;
        log.info("voice usage", { staffId: staff.id, userId: ctx.user.id, callId: frame.callId, responseId: frame.responseId ?? null, usd: Number(usd.toFixed(6)), seconds, ...(frame.final ? { final: true } : {}), spentUsd: Number(out.spentUsd.toFixed(4)), limitUsd: out.limitUsd, ...(out.callLimitSec !== undefined ? { callSec: out.callSec, callLimitSec: out.callLimitSec } : {}), exceeded: out.exceeded });
        this.sendTo(ws, { t: "voice.budget", callId: frame.callId, ...out });
      })
      .catch((err: unknown) => {
        if (frame.responseId) seen.ids.delete(frame.responseId); // 没记上的不算记过：同 id 再来照常记
        log.warn("voice usage not charged (platform unreachable)", { staffId: staff.id, userId: ctx.user.id, callId: frame.callId, usd: Number(usd.toFixed(6)), err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      })
      .finally(() => {
        if (frame.responseId) seen.inflight.delete(frame.responseId);
      });
  }

  /** New clients keep these frames until the platform confirms a durable receipt.
   * Deduplication and elapsed-time watermarks live in that ledger, so Studio restarts,
   * final transcript delivery and lost HTTP/WS replies cannot cause a second charge. */
  private handleReliableVoiceUsage(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "voice.usage" }>): void {
    const ack = (ok: boolean, message?: string): void => this.sendTo(ws, {
      t: "voice.usage.ack", staffId: frame.staffId, callId: frame.callId,
      usageId: typeof frame.usageId === "string" ? frame.usageId : "", ok,
      ...(message ? { message } : {}),
    });
    const staff = this.db.getStaff(frame.staffId);
    if (!staff?.ownerUserId || staff.ownerUserId !== ctx.user.id) {
      ack(false, "Only the assistant's owner can report a call's usage.");
      return;
    }
    if (typeof frame.callId !== "string" || !frame.callId || frame.callId.length > 200 ||
        typeof frame.usageId !== "string" || !frame.usageId || frame.usageId.length > 200 ||
        typeof frame.elapsedSec !== "number" || !Number.isFinite(frame.elapsedSec) || frame.elapsedSec < 0 || frame.elapsedSec > 1500 ||
        !frame.usage || typeof frame.usage !== "object" || Array.isArray(frame.usage)) {
      ack(false, "Invalid voice usage receipt.");
      return;
    }
    const platform = this.voicePlatform;
    if (!platform) return; // Temporary lack of a platform must not acknowledge data loss.
    const usd = voiceUsageCostUsd(frame.usage);
    const receipt = { staffId: staff.id, callId: frame.callId, usageId: frame.usageId };
    void platform.charge({ id: ctx.user.id, email: ctx.user.email }, {
      usd, kind: "call", callId: JSON.stringify([staff.id, frame.callId]),
      usageId: frame.usageId, elapsedSec: frame.elapsedSec,
    }).then((out) => {
      this.voiceReceiptWaits.confirmed(receipt);
      // Budget first: if the socket drops between frames, the unacknowledged
      // item retries and delivers an exceeded budget again before being removed.
      this.sendTo(ws, {
        t: "voice.budget", callId: frame.callId, spentUsd: out.spentUsd, limitUsd: out.limitUsd, exceeded: out.exceeded,
        ...(out.week ? { callSec: out.week.callSec, callLimitSec: out.week.callLimitSec, resetsAt: out.week.resetsAt } : {}),
      });
      ack(true);
    }).catch((err: unknown) => {
      // No ACK: the identity-bound outbox retries even after this call has ended.
      // T268 · only the first failure of a receipt WARNs; retries fold into a per-call summary (receipt-waits.ts).
      this.voiceReceiptWaits.failed(receipt, err);
    });
  }

  private handleVoiceTool(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "voice.tool" }>): void {
    const staff = this.db.getStaff(frame.staffId);
    if (!staff || !staff.ownerUserId || staff.ownerUserId !== ctx.user.id) {
      log.warn("voice tool refused", { staffId: frame.staffId, userId: ctx.user.id, tool: frame.tool, reason: staff ? "not_owner" : "no_staff" });
      return this.sendTo(ws, { t: "err", code: "voice_forbidden", message: "Only the assistant's owner can use its memory in a call." });
    }
    const args = voiceToolArgs(frame.tool, frame.args);
    if (!args) return this.sendTo(ws, { t: "voice.tool.result", callId: frame.callId, toolCallId: frame.toolCallId, ok: false, text: `unknown memory tool: ${frame.tool}` });
    if (frame.tool === VOICE_DELEGATE_TOOL) {
      // 2026-09-08 方案 A：委托文字脑查——同一只席位的 CLI 会话跑不落房子轮；结果 / 可读错误只回给发帧的连接，记忆态不动
      const task = typeof args["task"] === "string" ? (args["task"] as string) : "";
      log.info("voice delegate query", { staffId: staff.id, userId: ctx.user.id, chars: task.length });
      void this.late.staff
        .voiceDelegate(staff, task)
        .then((out) => this.sendTo(ws, { t: "voice.tool.result", callId: frame.callId, toolCallId: frame.toolCallId, ok: out.ok, text: out.text }))
        .catch((err: unknown) => this.sendTo(ws, { t: "voice.tool.result", callId: frame.callId, toolCallId: frame.toolCallId, ok: false, text: `delegate failed: ${String(err).slice(0, 300)}` }));
      return;
    }
    void this.late.staff
      .memoryTool(staff, frame.tool, args)
      .then((out) => {
        // unreachable 只在「记忆服务错误」时翻真（memoryTool 的 catch 分支）：缺参 / 未知工具的 ok:false 不算记忆不可用
        const unreachable = !out.ok && /^memory service error/.test(out.text);
        log.info("voice memory tool", { staffId: staff.id, userId: ctx.user.id, tool: frame.tool, ok: out.ok, unreachable });
        this.sendTo(ws, { t: "voice.tool.result", callId: frame.callId, toolCallId: frame.toolCallId, ok: out.ok, text: out.text, ...(unreachable ? { unreachable: true } : {}) });
      })
      .catch((err: unknown) => {
        this.sendTo(ws, { t: "voice.tool.result", callId: frame.callId, toolCallId: frame.toolCallId, ok: false, text: `memory service error: ${String(err).slice(0, 300)}`, unreachable: true });
      });
  }

  /**
   * T244 · 记忆挂钩③：一轮通话的转写——主人说的话落成**本人**消息、助手回答落成**席位**消息（都带 `meta.voice`），
   * 并按 chat 轮末同一形状 append 进席位记忆。**不走 `deliverStaffRoomText`**：那条门会起文字席位的轮（每句转写都被文字脑再答一遍）。
   * 只有主人能落自己席位的房；回执只发给发帧的连接。
   */
  private handleVoiceTurn(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "voice.turn" }>): void {
    const staff = this.db.getStaff(frame.staffId);
    if (!staff || !staff.ownerUserId || staff.ownerUserId !== ctx.user.id) {
      log.warn("voice turn refused", { staffId: frame.staffId, userId: ctx.user.id, reason: staff ? "not_owner" : "no_staff" });
      return this.sendTo(ws, { t: "voice.turn.ack", callId: frame.callId, ok: false, message: "Only the assistant's owner can record a call into its room." });
    }
    const out = this.recordVoiceTurn({ id: ctx.user.id, name: ctx.user.name }, staff, frame);
    if (frame.final) this.clearVoiceUsageSeen(frame.callId); // T246 · 通话结束 ⇒ usage 幂等键集合即清
    this.sendTo(ws, { t: "voice.turn.ack", callId: frame.callId, ok: true, ...(frame.turnId ? { turnId: frame.turnId } : {}), ...(out.duplicate ? { duplicate: true } : {}) });
  }

  /** T244 review#1 · 已落过的语音轮（staffId:turnId → 落地时间），WS / HTTP 兜底 / 重连补送重复到达只落一次；DB 尾巴兜底重启后的重复。 */
  private voiceTurnsSeen = new Map<string, number>();

  private voiceTurnRecorded(staffId: string, turnId: string): boolean {
    const key = `${staffId}:${turnId}`;
    if (this.voiceTurnsSeen.has(key)) return true;
    return this.db.recentChatMessages(staffRoomKey(staffId), 200).some((m) => m.meta?.["voiceTurnId"] === turnId);
  }

  private noteVoiceTurn(staffId: string, turnId: string): void {
    this.voiceTurnsSeen.set(`${staffId}:${turnId}`, Date.now());
    if (this.voiceTurnsSeen.size > 2000) {
      const oldest = [...this.voiceTurnsSeen.entries()].sort((a, b) => a[1] - b[1]).slice(0, 500);
      for (const [k] of oldest) this.voiceTurnsSeen.delete(k);
    }
  }

  /**
   * T244 · 一轮通话转写的**唯一落地口**（WS `voice.turn` 与 HTTP `POST …/voice/turn` 兜底共用；调用方已验主人）：
   * 主人说的话落成本人消息、助手回答落成席位消息（都带 `meta.voice`），并按 chat 轮末同一形状 append 进席位记忆。
   * **不走 `deliverStaffRoomText`**（那条门会起文字席位的轮）。
   */
  recordVoiceTurn(author: { id: string; name: string }, staff: Staff, turn: { callId: string; turnId?: string; user: unknown[]; assistant: string; final?: boolean }): { userLines: number; assistantChars: number; duplicate?: boolean } {
    const user = turn.user
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim().slice(0, 4000))
      .filter(Boolean)
      .slice(0, 20);
    const assistant = (typeof turn.assistant === "string" ? turn.assistant : "").trim().slice(0, 8000);
    if (user.length === 0 && !assistant) return { userLines: 0, assistantChars: 0 };
    // 幂等（review#1 major）：同一轮经 WS + HTTP 兜底 / 重连补送重复到达 ⇒ 只落一次、只 append 一次
    const turnId = typeof turn.turnId === "string" && turn.turnId.trim() ? turn.turnId.trim().slice(0, 120) : null;
    if (turnId && this.voiceTurnRecorded(staff.id, turnId)) {
      log.info("voice turn duplicate ignored", { staffId: staff.id, userId: author.id, turnId });
      return { userLines: 0, assistantChars: 0, duplicate: true };
    }
    if (turnId) this.noteVoiceTurn(staff.id, turnId);
    const roomKey = staffRoomKey(staff.id);
    for (const text of user) {
      this.persistMessage({
        id: newId("m"),
        projectId: roomKey,
        authorId: author.id,
        authorName: author.name,
        kind: "text",
        text,
        meta: { voice: true, callId: turn.callId, ...(turnId ? { voiceTurnId: turnId } : {}) },
        createdAt: Date.now(),
      });
    }
    if (assistant) {
      this.persistMessage({
        id: newId("m"),
        projectId: roomKey,
        authorId: `staff:${staff.id}`,
        authorName: staff.name,
        kind: "text",
        text: assistant,
        meta: { staffAi: true, voice: true, callId: turn.callId, ...(turnId ? { voiceTurnId: turnId } : {}) },
        createdAt: Date.now(),
      });
    }
    this.late.staff.appendVoiceTurn(staff, user, assistant);
    log.info("voice turn recorded", { staffId: staff.id, userId: author.id, userLines: user.length, assistantChars: assistant.length, final: turn.final === true });
    return { userLines: user.length, assistantChars: assistant.length };
  }

  /**
   * staff/aide 房**用户消息的唯一入口**（chat.send 与录音转写共用）：席位腾不出手
   * （轮在途/已有持有）⇒ 静默持有、队列角标是回执；闲 ⇒ 落库起轮。录音转写出的文本
   * 必须走这同一条门，才能与打字消息拿到完全一致的持有/FIFO 语义。
   */
  deliverStaffRoomText = (staffRoomId: string, author: { id: string; name: string }, text: string, clientId?: string, roomRaw?: string, attachments?: AttachmentRef[], extraMeta?: Record<string, unknown>, admit?: () => boolean, onStored?: () => void): Promise<string | null> => {
    const roomKey = staffRoomKey(staffRoomId);
    // 双房定型（2026-09-01）：人说的话恒落主对话——旧客户端带来的 tab room 忽略（与项目房 handleChatSend 同一套规矩）。
    // 2026-10-20 Ethan · 定时任务到点那条（fireStaffCronJob，meta.cron）落**任务房**（TASK_ROOM = 任务面 Logs）：席位轮在哪一页起、
    // 回复就落哪一页（seat.liveRoom），所以这一发的回执进 Logs 而不是主对话 —— 与项目 cron 席回执落任务页同口径；不推送、不推进未读见 staff/manager.ts。
    // T350 · 任务 Logs 的行内回复（meta.logReply）同样落任务房：席位在这一页起轮，回答挂在那一行下面。
    const room = cronMetaOf(extraMeta) || logReplyOf(extraMeta) ? TASK_ROOM : DEFAULT_CHAT_ROOM;
    const message: ChatMessage = {
      id: newId("m"),
      projectId: roomKey,
      authorId: author.id,
      authorName: author.name,
      kind: "text",
      text,
      meta: {
        ...(clientId ? { clientId } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...extraMeta,
      },
      createdAt: Date.now(),
      ...this.roomField(room),
    };
    // 拆分 1-7：并入判据（席位 ACL 指纹）要先 await 一次盘上快照刷新（经 unitFsFor 读），所以判定挪进续延；同一房间的消息
    // 排进一条串行链（chat.send 与录音转写两条来路共用），保住落库 / 持有 / 并入的到达顺序。
    const prev = this.staffDeliverChains.get(staffRoomId) ?? Promise.resolve();
    /** 这条没投的原因（只有一种要回给发消息的人：刚建的 Assistant 没建成 / 等建席超时）；null = 照常投了（或按别的规矩静默不投）。 */
    let setupError: string | null = null;
    const next = prev
      .then(async () => {
        // 2026-10-19 · 刚建的 Assistant 还在工作机上建席（ack 先回了）⇒ 这一条先等建好再落库 / 起轮：身份没建出来就起轮是 EPERM、消息不重放。
        // 建席失败 / 等超时 ⇒ 不落库，原因回给发消息的人（chat.send 发 err）
        setupError = await this.late.staff.awaitProvisioned(staffRoomId);
        if (setupError) return;
        // 快照刷不到（工作机断线）⇒ absorbable false：这一条不并入、照常持有 / 起轮 —— 消息不丢（外审 P1）
        // 定时带起的那一条（fireStaffCronJob）**不并入**在途轮：它不是发起人追加的话，并入会让它借着别人的发起人身份跑；照常持有 / 起轮
        // T350 · 行内回复同样不并入：它的回答要挂在那一行下面，并进主对话的轮就落错了页
        const snapshotReady = await this.late.staff.prepareAbsorb(staffRoomId);
        // A restart continuation belongs in chat. A running task replies in Logs, so let the FIFO deliver it after that task.
        const resumeDuringTask = isChatSeatResume(message) && this.late.staff.chatRoomOf(staffRoomId) === TASK_ROOM;
        const absorbable = snapshotReady && !resumeDuringTask && !cronMetaOf(message.meta) && !logReplyOf(message.meta);
        // 等快照（或排在前面的消息）期间席位被删了 / 正在删 ⇒ 这条不落库、不起轮：删席位清空了这间房，再写就是往已删的房里落孤儿消息（外审 P2）
        if (!this.late.staff.acceptsRoomMessage(staffRoomId)) {
          log.info("staff room message dropped: the assistant was deleted during delivery", { staffRoomId, messageId: message.id });
          return;
        }
        // 重启续轮的代发（`admit`）：排在前面的消息 / 快照刷新期间房里已经有人说了话 ⇒ 这条不投（chat/restart-resume.ts）
        if (admit && !admit()) return;
        if (this.late.staff.tryHoldRoomMessage(staffRoomId, message, absorbable, onStored)) return;
        this.persistMessage(message, onStored);
        // 换轨（2026-08-30 Meng：staff/aide 房对齐 chat 席"动态调整"）：本席 chat 轮在途 →
        // 消息并入当前轮（轮内追加投递，切段由 seat 侧做），不再另起一轮；并入失败
        // （轮恰好收尾等竞态）→ 照旧排下一轮。与项目聊天 absorbIntoTurn 同构。
        if (absorbable && this.late.staff.absorbIntoChatTurn(staffRoomId, message)) return;
        this.late.staff.onStaffRoomMessage(staffRoomId, message.room, message.authorId);
      })
      .catch((err: unknown) => log.error("staff room delivery failed", { staffRoomId, err: err instanceof Error ? err.message : String(err) }));
    this.staffDeliverChains.set(staffRoomId, next);
    void next.finally(() => {
      if (this.staffDeliverChains.get(staffRoomId) === next) this.staffDeliverChains.delete(staffRoomId);
    });
    return next.then(() => setupError); // 不 reject（链上自带 catch）
  };

  /** staff 房消息投递的按房串行链（见 deliverStaffRoomText）。链尾结清即删，不随房间数长。 */
  private staffDeliverChains = new Map<string, Promise<void>>();

  /**
   * 拆分 1-6 · chat.send 的附件校验经缝（async）之后，同一条连接上的消息必须仍按到达顺序落库 / 起轮：每条连接一条串行链
   *（没带附件的消息也排进同一条链 —— 否则无附件的后一条会抢在带附件的前一条之前落库）。
   * 1-5 review minor 7：链上排的是这条连接的**全部**聊天变更帧（chat.send / chat.dequeue / chat.new / chat.interrupt），不只是 chat.send ——
   * 否则停 / 撤 / 新对话会抢在还在校验附件的那条消息前面执行。链空着时帧**当场同步**执行（与从前逐字相同：chat.new 那一串状态变更
   * 不被 await 撕开，stop-interrupt 冒烟守的就是这一点）；链上有在途的才排队。跨连接本来就没有顺序可言（各自一条链）。
   */
  private chatFrameChains = new WeakMap<ClientCtx, Promise<void>>();

  private enqueueChatFrame(ws: WebSocket, ctx: ClientCtx, t: string, room: string | null, run: () => void | Promise<void>): void {
    const prev = this.chatFrameChains.get(ctx);
    const exec = async (): Promise<void> => {
      // 2026-10-30 自节点 review#3 · 排在链上的帧开跑时再核一次：入口闸（onFrame）挡不住被踢之前就已排上队的
      if (this.chatConnGone(ctx, t)) return;
      // review#58 · 可见性也在开跑时再核一次。入口那道闸查的是收帧那一刻，链上前面一条可能还在等（校验附件 / Assistant 投递链）。
      // 这段时间里发的人被移出团队、Assistant 被取消共享 ⇒ 连接还在，但撤回 / 新对话 / 停止 / 发消息都不能再对这间房生效。
      // `room` = 这一帧作用的房间；null 只给执行时自己复查、并用自己的回执帧答复的帧（`task.reply`）。
      if (room !== null && this.chatAccessLost(ws, ctx, room)) return;
      await run();
    };
    const next = (prev ? prev.then(exec) : exec()).catch((err: unknown) => this.frameFailed(ws, ctx, t, err));
    this.chatFrameChains.set(ctx, next);
    // 链尾结清即摘（WeakMap 本就随连接回收；摘掉让下一帧重新走「链空 ⇒ 同步执行」）
    void next.then(() => {
      if (this.chatFrameChains.get(ctx) === next) this.chatFrameChains.delete(ctx);
    });
  }

  /**
   * 一台远程主机的「Emergency stop」（`POST /api/projects/:id/emergency-stop {hostId}`；2026-10-12 Ethan：急停按主机分开，只停这一台，
   * AI 这一轮照跑；项目成员都能按）。manager 停掉这台上没结束的任务，并给这台关一道 10 s 的闸（急停前已在路上的 run 进不来）。
   * 聊天里落一行系统消息：谁按的、哪台、停了几个 —— 别的成员和 AI 都看得到。这台 Studio 没有远程协助 ⇒ null；项目里没有这台 ⇒ manager 抛 404 `no_host`。
   * `projectId` 也可以是成员的 iPhone 插件房间（`iphone:<userId>`，http.ts 只放他本人进来）：那不是聊天房，不落系统消息，只记日志；
   * 被停的任务在席位那头是 `killed`，急停后的 10 s 里新的 run / shot 被拒。
   */
  emergencyStop(projectId: string, by: { id: string; name: string }, hostId: string): { jobs: number; pending: number } | null {
    const remote = this.late.remoteAssist;
    if (!remote) return null;
    const r = remote.emergencyStop(projectId, hostId);
    log.warn("emergency stop", { projectId, hostId, by: by.id, jobs: r.jobs, pending: r.pending });
    if (parseIphoneRoom(projectId) !== null) return { jobs: r.jobs, pending: r.pending };
    const stopped = r.jobs ? `stopped ${r.jobs} remote job${r.jobs === 1 ? "" : "s"}.` : "nothing was running on it.";
    const waiting = r.pending ? ` ${r.pending} of them stop${r.pending === 1 ? "s" : ""} when the host reconnects.` : "";
    this.persistMessage({
      id: newId("m"),
      projectId,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text: `Emergency stop on ${JSON.stringify(r.host)} by ${by.name}: ${stopped}${waiting} Do not rerun them unless a person asks.`,
      meta: { ui: { tone: "danger", icon: "stop" } },
      createdAt: Date.now(),
    });
    return { jobs: r.jobs, pending: r.pending };
  }

  /**
   * Remote Instance 重新接入卡上的决定（Allow / Trust this machine / Deny / Permanently deny，2026-10-13 Ethan）：聊天里落一行系统消息，
   * 谁点的、哪台 —— 别的成员和 AI 都看得到（照急停的做法；manager 经 studio.ts 的 `notice` 调这里，正文由它拼好、主机名已加引号）。
   */
  remoteAssistNotice(projectId: string, text: string, tone: "success" | "warn" | "danger"): void {
    this.persistMessage({
      id: newId("m"),
      projectId,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text,
      meta: { ui: { tone, icon: tone === "success" ? "check" : tone === "danger" ? "stop" : "alert" } },
      createdAt: Date.now(),
    });
  }

  /** task.stopAll（2026-10-25 Ethan · 任务面关闭键左边的停止键，客户端已二次确认）：一帧停掉这个房间此刻在跑的全部任务作业，
   *  范围与任务钮蓝灯的三支判据（shared `taskRunning`）一致 —— ① Auto-Run（同 run.stop：停 run 并打断当前轮）；② 在途的定时任务轮
   *  （cron 席 cancel，reason user_stop，与关停收口同一条路）；③ 任务房里在途的引擎轮（Diff 面板 review / gate 对账，同 chat.interrupt
   *  的引擎半边）。Auto-Run 自己的轮真在飞时由 ① 打断、③ 不重复打；其余情况（Auto-Run 排队等道 / paused / idle）任务房里的轮都是
   *  别人的（Diff 面板的手工 Review），由 ③ 打断。席位房只有一支：席位在跑的 chat 轮（定时带起的那一轮也是它）。排队条目、定时计划都不动。 */
  private handleTaskStopAll(projectId: string, ctx: ClientCtx): void {
    const staffId = parseStaffRoom(projectId);
    if (staffId) {
      const interrupted = this.late.staff.interruptChat(staffId);
      log.info("task stop-all", { projectId, by: ctx.user.id, staffId, interrupted });
      return;
    }
    const record = this.registry.get(projectId);
    if (!record) return;
    const runState = this.late.orchestrator.runStateOf(projectId).state;
    // ③ 只在 Auto-Run **自己的**轮真在飞时让路（① 的 stop 已打断它）。其余任务房里的轮都是别人的 —— Diff 面板的手工 Review：
    // paused 期间可起（paused 不算 isActive；review#1 @ b1e8cf2b major#1），Auto-Run 在它之后点开始则排队等道、state 虽是 running 但
    // 自己的轮没在飞，stop() 对排队态刻意不打断（别误杀别人的轮）—— 两种情形都要 ③ 来打断（review#2 @ cf1985d0 major#0）。
    const autoRunActive = runState === "running" || runState === "stopping";
    const autoRun = autoRunActive || runState === "paused";
    const autoRunOwnsTurn = autoRunActive && this.late.orchestrator.engineTurnInFlight(projectId);
    const cronJobs = this.late.cronSeat.runningJobIds(projectId);
    // compact（Free up memory）不是任务：它没有输出页，currentTurnRoomOf 回的是**上一轮**残留的 turnRoom（上一轮是任务轮就是 task），
    // 与 setTurn 广播时不带房的口径对齐 —— 不打断它（review#3 @ 97b5ab84 minor#0）。
    const compacting = this.late.sessions.laneHolderOf(projectId)?.compact === true;
    const engineInTaskRoom = !autoRunOwnsTurn && !compacting && this.late.sessions.currentTurnRoomOf(projectId) === TASK_ROOM;
    // T339 · run end 的 by / via 与下面这行 task stop-all 同一个 user id
    if (autoRun) this.late.orchestrator.stop(record, { by: ctx.user.id, via: "task.stopAll" });
    if (cronJobs.length > 0) void this.late.cronSeat.cancelProject(projectId, "user_stop", ctx.user.name); // 发帖人进 Logs 那一条 🛑
    if (engineInTaskRoom) this.late.sessions.interrupt(record, "user");
    log.info("task stop-all", { projectId, by: ctx.user.id, autoRun: autoRun ? runState : false, cronJobs, engineInTaskRoom });
  }

  /** chat.interrupt：引擎轮 + 对话助手轮都吃 Stop（staff 房急停席位的 chat 轮）。
   *  2026-10-26（Ethan 报：定时任务占道时只读降级的聊天轮在跑，停止键按下去不该碰定时任务）：帧带 `room` = 按下停止键的那一页，只停这一页上的轮 ——
   *  引擎道上的轮只在它的 turn 帧落在这一页时打断（`laneTurnRoomOf`），对话席的轮只在它此刻的输出页是这一页时取消（`chatSeatRoomOf`）。
   *  老客户端不带 room ⇒ 两边都停（从前的行为）。 */
  private handleChatInterrupt(projectId: string, room?: string): void {
    // staff 房（2026-08-30 Meng：停止键要真能停）：急停席位在跑的 chat 轮——
    // 席位侧发 stopped 回执并把 turn 帧收回 idle，下一轮按 sessionId 续会话。
    const interruptStaffId = parseStaffRoom(projectId);
    if (interruptStaffId) {
      this.late.staff.interruptChat(interruptStaffId);
      return;
    }
    const record = this.registry.get(projectId);
    if (!record) return;
    const here = typeof room === "string" && room.length > 0 ? room : null;
    const laneRoom = here === null ? null : this.late.sessions.laneTurnRoomOf(projectId);
    const stopLane = here === null || laneRoom === here;
    const stopChat = here === null || this.chatSeatRoomOf(projectId) === here;
    if (stopLane) this.late.sessions.interrupt(record, "user");
    // 对话助手轮也要吃到 Stop（全权限轮的 Bash/Edit 不能停不下来）；
    // 树杀 + 等退出在 assistant 内部完成，这里不阻塞帧处理
    if (stopChat) void this.late.assistant.cancelProject(record.id, "stop");
    if (here !== null && (!stopLane || !stopChat)) log.info("chat.interrupt scoped to the page it was pressed on", { projectId, room: here, laneRoom, stopLane, stopChat });
  }

  /** 帧处理的异步续延出错：与 onFrame 同步段的 catch 同一口径（带 connId 落日志 + 回 internal err 帧）。 */
  private frameFailed(ws: WebSocket, ctx: ClientCtx, t: string, err: unknown): void {
    log.error("帧处理异常", { connId: ctx.connId, t, err: err instanceof Error ? err.message : String(err) });
    this.sendTo(ws, { t: "err", code: "internal", message: "Server error recorded." });
  }

  /**
   * 2026-10-30 自节点 review#3 · 已排进本连接串行链（enqueueChatFrame）的聊天帧、附件校验等 await 之后的续延：开跑时与每个 await 之后、
   * 落库 / 投给 AI 之前再核 —— 连接已被踢（kickUser / revokeToken 置的 `revoked`）或此人已不在库里 ⇒ 静默丢（一行 debug）。
   * onFrame 入口那道闸只挡被踢之后才到的帧，挡不住被踢之前已排上队 / 正停在 await 里的。
   * 桩世界：冒烟手搭的 ctx 不带 revoked 位（真连接恒有，握手时置 false）、库里常没有这个人；桩库没有 getUserById ⇒ 都只看 revoked。
   */
  private chatConnGone(ctx: ClientCtx, what: string): boolean {
    if (ctx.revoked !== true) {
      const db = this.db as Partial<Pick<StudioDb, "getUserById">>;
      if (ctx.revoked === undefined || typeof db.getUserById !== "function" || db.getUserById(ctx.user.id)) return false;
    }
    log.debug("queued chat work dropped: connection revoked", { connId: ctx.connId, userId: ctx.user.id, what });
    return true;
  }

  /** 2026-10-28 · App Review 演示用户：每日 AI 预算在入口（onFrame）查过一次，附件整理是 await，这段时间里可能刚好用完
   *  ⇒ 真正投递 / 起轮之前再查一次（review 第四轮）。用完了回 demo_budget、不投递。 */
  private demoBudgetSpentNow(ws: WebSocket, ctx: ClientCtx): boolean {
    if (ctx.user.demo !== true || activeDemoBudget()?.exhausted() !== true) return false;
    log.info("demo user chat refused after async preparation", { reason: "demo daily AI budget used up" });
    this.sendTo(ws, { t: "err", code: "demo_budget", message: DEMO_BUDGET_MESSAGE });
    return true;
  }

  /**
   * T350 · 任务 Logs 的行内回复能不能落到这一行：行要在这间房的任务房里、是「一轮定时任务」那一行（`meta.cronRun`）、
   * 这一轮已经结束、还在 72 小时窗口内。回复串里的消息（`meta.logReply`）不是行，不能再往下挂一层。
   */
  private taskReplyRow(roomKey: string, rowId: string): { ok: true; row: ChatMessage } | { ok: false; code: string; message: string } {
    const gone = { ok: false as const, code: "task_reply_bad_row", message: "This task result is no longer in Logs." };
    if (!TASK_ROW_ID_RE.test(rowId)) return gone;
    const row = this.db.getChatMessage(rowId);
    if (!row || row.projectId !== roomKey || (row.room ?? DEFAULT_CHAT_ROOM) !== TASK_ROOM || logReplyOf(row.meta)) return gone;
    const run = cronRunMetaOf(row.meta);
    if (!run) return { ok: false, code: "task_reply_bad_row", message: "Only scheduled-task results can be replied to." };
    if (run.state === "running") return { ok: false, code: "task_reply_running", message: "This run is still in progress. Reply after it ends." };
    if (row.createdAt < Date.now() - TASK_LOG_WINDOW_MS) return gone;
    return { ok: true, row };
  }

  /**
   * T350 · 任务 Logs 的行内回复（`task.reply`，research/logs-reply-plan-2026-11-16.md §6.4 / §6.5）。
   * 落一条人的消息在任务房，带 `meta.logReply.row`，再交给这间房平时答话的那一席：
   *   - 项目房 ⇒ 对话席（`ChatAssistant`）。它按转写认出这是行内回复，单独起一轮，回答钉在任务房并挂在那一行下面。
   *     只在聊天归对话席的项目里收（主项目，或处于 MAINTAIN 阶段的项目）。别的阶段聊天归引擎会话，是另一条管线，这里拒并说明。
   *   - Assistant 房 ⇒ 那只 Assistant 的席位（`deliverStaffRoomText`，与定时指令同一条投递链，落任务房、不并入在途轮）。
   * 席位腾不出手 ⇒ 与普通聊天一样进持有队列（队列角标是回执），所以 `ok` 的意思是「收下了」，不是「已经在答」。
   * 每一条都回 `task.reply.ack`：客户端收到 `ok:true` 才清草稿、关输入层；`ok:false` 带原因，草稿留着。
   */
  private async handleTaskReply(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "task.reply" }>): Promise<void> {
    const rowId = typeof frame.row === "string" ? frame.row : "";
    const clientId = typeof frame.clientId === "string" && frame.clientId.length > 0 && frame.clientId.length <= 80 ? frame.clientId : undefined;
    const ack = (ok: boolean, code?: string, message?: string): void =>
      this.sendTo(ws, { t: "task.reply.ack", projectId: frame.projectId, row: rowId, ...(clientId ? { clientId } : {}), ok, ...(code ? { code } : {}), ...(message ? { message } : {}) });
    // review#56 [1] · 这一帧排在同一条连接的串行链上（前面一条 chat.send 可能还在校验附件），入口那道可见性闸查的是收帧那一刻。
    // 等的这段时间里这个人被移出团队、Assistant 被取消共享 ⇒ 连接还在，但这条不能再起轮。真正执行时再查一次。
    if (!this.canAccess(ctx.user, frame.projectId)) return ack(false, "forbidden", "This room is no longer visible to you.");
    const text = typeof frame.text === "string" ? frame.text.trim() : "";
    if (!text) return ack(false, "task_reply_empty", "Write a reply first.");
    if (text.length > TASK_REPLY_MAX_CHARS) return ack(false, "task_reply_too_long", `A reply can be at most ${TASK_REPLY_MAX_CHARS} characters.`);
    const target = this.taskReplyRow(frame.projectId, rowId);
    if (!target.ok) return ack(false, target.code, target.message);
    const budgetSpent = (): boolean => ctx.user.demo === true && activeDemoBudget()?.exhausted() === true;
    if (budgetSpent()) return ack(false, "demo_budget", DEMO_BUDGET_MESSAGE);
    const meta = { logReply: { row: rowId } };
    const staffRoomId = parseStaffRoom(frame.projectId);
    if (staffRoomId) {
      if (!this.db.getStaff(staffRoomId)) return ack(false, "task_reply_unavailable", "This Assistant no longer exists.");
      // 投递链里还有 await（建席、快照刷新）：落库 / 起轮前的最后一刻再核连接与演示预算（chat.send 同一道闸）
      // review#55 [1] · 同一刻也复核可见性：等建席 / 等快照的空当里主人取消了共享 ⇒ 这条不投（入口那道闸查的是收帧那一刻）
      let refused: "gone" | "budget" | "forbidden" | null = null;
      const admit = (): boolean => {
        refused = this.chatConnGone(ctx, "task.reply") ? "gone" : !this.canAccess(ctx.user, frame.projectId) ? "forbidden" : budgetSpent() ? "budget" : null;
        return refused === null;
      };
      const setupError = await this.deliverStaffRoomText(staffRoomId, { id: ctx.user.id, name: ctx.user.name }, text, clientId, undefined, undefined, meta, admit);
      if (setupError) return ack(false, "staff_setup_failed", setupError);
      if (refused === "budget") return ack(false, "demo_budget", DEMO_BUDGET_MESSAGE);
      if (refused === "forbidden") return ack(false, "forbidden", "This Assistant is no longer shared with you.");
      if (refused === "gone") return;
      log.info("task-log reply accepted", { room: frame.projectId, row: rowId, by: ctx.user.id, chars: text.length, seat: "assistant-room" });
      return ack(true);
    }
    const record = this.registry.get(frame.projectId);
    if (!record) return ack(false, "no_project", "This project no longer exists.");
    const phase = record.isMain ? "maintain" : this.phase.stateOf(record).phase;
    if (phase !== "maintain") return ack(false, "task_reply_unavailable", TASK_REPLY_PHASE_MESSAGE);
    this.db.touchProject(record.id);
    const message: ChatMessage = {
      id: newId("m"),
      projectId: record.id,
      authorId: ctx.user.id,
      authorName: ctx.user.name,
      kind: "text",
      text,
      meta: { ...(clientId ? { clientId } : {}), ...meta },
      createdAt: Date.now(),
      room: TASK_ROOM,
    };
    // 与 routeTeamMessage 的助手分支同一套准入：对话席腾不出手 ⇒ 静默持有（不落时间线，队列角标是回执），收尾后按批放出。
    // 行内回复自成一批、不并入在途轮（`ChatAssistant.respond` 的行内回复轮不开追加口），所以这里没有 absorbIntoTurn 那一步。
    const held = this.late.assistant.tryHold(record.id, message);
    if (!held) {
      this.persistMessage(message);
      this.late.assistant.onChatMessage(record.id, true);
    }
    log.info("task-log reply accepted", { room: record.id, row: rowId, by: ctx.user.id, chars: text.length, seat: "chat", held });
    ack(true);
  }

  /** T351 · 人的消息记下它来自哪个端（`meta.platform`）：HTML 面板据此给发起人画竖屏还是横屏（panel/routes.ts）。认不出的平台不写。 */
  private platformMeta(ctx: ClientCtx): { platform?: "web" | "ios" | "android" } {
    return ctx.platform === "web" || ctx.platform === "ios" || ctx.platform === "android" ? { platform: ctx.platform } : {};
  }

  // ── T351 · 聊天里的 HTML 面板（research/html-render-and-teams-join-plan-2026-11-16.md §A / §C3）──────────────
  /** studio.ts 装配完 PanelManager 后挂进来（Hub 先建，面板的 deps 又要用 Hub 的两个口，所以不走构造参数）。没挂 ⇒ `panel.redraw` 回 unavailable。 */
  panels: PanelManager | null = null;

  /**
   * 面板的块消息：落在主对话，署这间房的 AI 的名（项目房 = GenkiAI，Assistant 房 = 那只 Assistant）。返回消息 id。
   * 不推送、不推进未读：它是这一轮回复的一部分，推送与未读由回复本身管。
   */
  postPanelBlock = (roomKey: string, text: string, panel: PanelMeta): string => {
    const staffId = parseStaffRoom(roomKey);
    const staff = staffId ? this.db.getStaff(staffId) : null;
    const id = newId("m");
    this.persistMessage({
      id,
      projectId: roomKey,
      authorId: staff ? `staff:${staff.id}` : "assistant",
      authorName: staff ? staff.name : "GenkiAI",
      kind: "text",
      text,
      meta: { ...(staff ? { staffAi: true } : { chatAi: true }), panel },
      createdAt: Date.now(),
    });
    return id;
  };

  /** 面板的块消息原地更新（drawing → ready / failed）：同 id 重播，客户端按 id 原位替换。消息不在了、不是面板块 ⇒ 不动。 */
  updatePanelBlock = (roomKey: string, messageId: string, text: string, panel: PanelMeta): void => {
    const m = this.db.getChatMessage(messageId);
    if (!m || m.projectId !== roomKey || panelMetaOf(m.meta)?.id !== panel.id) return;
    const next: ChatMessage = { ...m, text, meta: { ...(m.meta ?? {}), panel } };
    this.db.upsertMessage(next);
    const replay = this.db.attachAuthorAvatars([next])[0]!;
    this.broadcast(roomKey, { t: "msg", projectId: roomKey, message: replay });
  };

  /**
   * `panel.redraw`：标题栏上的「按本屏重画」。同一张面板、同样的内容，按这条连接的端重排，出一个新版本、一条新消息。不经过主对话。
   * 入口的可见性闸（onFrame）已过；演示账号由 demo-user.ts 拒掉。结果回 `panel.redraw.ack`。
   */
  private handlePanelRedraw(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "panel.redraw" }>): void {
    const id = typeof frame.id === "string" ? frame.id : "";
    const ack = (ok: boolean, code?: string, message?: string): void =>
      this.sendTo(ws, { t: "panel.redraw.ack", projectId: frame.projectId, id, ok, ...(code ? { code } : {}), ...(message ? { message } : {}) });
    const panels = this.panels;
    if (!panels) return ack(false, "panel_unavailable", "HTML panels are not available on this Studio.");
    if (!isPanelId(id)) return ack(false, "panel_bad_id", "This panel id is not valid.");
    const orientation = panelOrientationFor(ctx.platform);
    void panels.redraw(frame.projectId, id, { kind: "chat", orientation }, ctx.user.id).then(
      (out) => {
        if (!out.ok) return ack(false, out.code, out.message);
        log.info("panel redraw accepted", { room: frame.projectId, id, orientation, by: ctx.user.id, same: "same" in out });
        ack(true);
      },
      (err: unknown) => {
        log.warn("panel redraw failed to start", { room: frame.projectId, id, err: err instanceof Error ? err.message : String(err) });
        ack(false, "internal", "The page could not be redrawn.");
      },
    );
  }

  // ── T351 · Teams 参会（meetbot/manager.ts）────────────────────────────────────────────────
  /** studio.ts 装配完 MeetBotManager 后挂进来。没挂 ⇒ 帧回 unavailable，项目列表里没有 `meetbot` 一格。 */
  meetbot: MeetBotManager | null = null;
  /** 「我的声音」（meetbot/my-voice.ts）。studio.ts 装配。没挂或它说不提供 ⇒ 项目列表里没有 `meetbotMyVoice` 一格。 */
  myVoices: Pick<MyVoices, "access"> | null = null;

  /** 一个项目的参会状态变了（`null` = 没有了）：发给订阅这个项目的人。 */
  broadcastMeetBot = (projectId: string, bot: MeetBotInfo | null): void => {
    this.broadcast(projectId, { t: "meetbot", projectId, bot });
  };

  /**
   * `meetbot.start` / `meetbot.stop`。只在项目房（Assistant 房没有这个入口）。入口的可见性闸（onFrame）已过；演示账号的 start 由 demo-user.ts 拒掉。
   * 每一帧都回 `meetbot.ack`（被拒也回）：客户端等着它解开按钮。
   */
  private handleMeetBot(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "meetbot.start" | "meetbot.stop" }>): void {
    const action = frame.t === "meetbot.start" ? "start" : "stop";
    const ack = (ok: boolean, code?: string, message?: string): void =>
      this.sendTo(ws, { t: "meetbot.ack", projectId: frame.projectId, action, ok, ...(code ? { code } : {}), ...(message ? { message } : {}) });
    const manager = this.meetbot;
    if (!manager) return ack(false, "meetbot_unavailable", "Teams join is not available on this Studio.");
    if (parseStaffRoom(frame.projectId) || !this.registry.get(frame.projectId)) return ack(false, "meetbot_project_only", "Teams join starts from a project room.");
    const out =
      frame.t === "meetbot.start"
        ? manager.start(frame.projectId, frame.url, { id: ctx.user.id, name: ctx.user.name, lang: this.db.getUserById(ctx.user.id)?.lang ?? "en" }, { role: frame.role, voice: frame.voice, brief: frame.brief })
        : manager.stop(frame.projectId, ctx.user.id);
    if (!out.ok) {
      log.info("meetbot frame refused", { projectId: frame.projectId, action, code: out.code, by: ctx.user.id });
      return ack(false, out.code, out.message);
    }
    ack(true);
  }

  /** 这个人此刻还进不进得了这间房（项目或 `staff:<id>`）。进不了 ⇒ 回一条 `forbidden`，返回 true，调用方当场收手。
   *  给 `chat.send` 每一段等待之后复查用（review#56 / #57）：成员变动不会断开连接，入口的闸只管收帧那一刻。 */
  private chatAccessLost(ws: WebSocket, ctx: ClientCtx, roomKey: string): boolean {
    if (this.canAccess(ctx.user, roomKey)) return false;
    log.info("chat frame refused: the sender lost access to the room while the frame waited", { room: roomKey, by: ctx.user.id });
    this.sendTo(ws, { t: "err", code: "forbidden", message: "This project is not visible to your team." });
    return true;
  }

  private async handleChatSend(ws: WebSocket, ctx: ClientCtx, frame: Extract<C2S, { t: "chat.send" }>): Promise<void> {
    // review#56 / #57 · 入口那道可见性闸查的是收帧那一刻。这一帧之后还有三段等待：排在连接的串行链上、校验附件、Assistant 房的投递链
    // （建席 / 刷新快照）。等的时候发的人可能已被移出团队 / 被取消共享，连接却还在。所以每一段等待之后、落库与起轮之前都再查一次
    // （`chatAccessLost`；`handleTaskReply` 同一个口径）。
    if (this.chatAccessLost(ws, ctx, frame.projectId)) return;
    // T109 面A：staff 房间的聊天。2026-08-26 起与项目聊天**同一套持有语义**（Meng 拍板）：
    // 席位腾不出手（轮在途/已有持有）⇒ 静默持有，队列角标是唯一回执；轮收尾后 FIFO
    // 一批一轮物化（合并投递）。从前这里落库即起轮、转写在入队时快照 —— 连发消息像被吞掉。
    const staffRoomId = parseStaffRoom(frame.projectId);
    if (staffRoomId) {
      if (!this.db.getStaff(staffRoomId)) {
        // 库行没了也先问一句建席结果：建席失败刚撤掉的 Assistant 把失败留了一段时间（manager `trackProvisioning`），同一连接队列里排在
        // 后面的消息到这里时库行已没，不问就是静默丢（review#5 第 3 轮）；真删掉的房间没有留的结果 ⇒ 仍静默
        const lateError = await this.late.staff.awaitProvisioned(staffRoomId);
        if (lateError) this.sendTo(ws, { t: "err", code: "staff_setup_failed", message: lateError });
        return;
      }
      const staffText = frame.text.trim();
      // 附件与项目房同一条校验线（audit#2 @ 55028634 F1：从前这里只取 text —— 双端附件
      // 按钮照常在、上传成功、发送后本地清空，服务端却静默丢弃：纯附件消息整条消失，
      // 文本+附件只投文本）。uploads 分区 key = 房间 key（staff:<id>，http.ts 同款）。
      const staffAtts = await this.sanitizeAttachments(frame.projectId, frame.attachments);
      if (this.chatConnGone(ctx, "chat.send")) return; // 2026-10-30 自节点 review#3 · 校验附件的空当里被踢 ⇒ 不投
      if (this.chatAccessLost(ws, ctx, frame.projectId)) return; // review#57 · 校验附件的空当里被取消共享 ⇒ 不投
      if (!staffText && staffAtts.items.length === 0) return;
      if (staffAtts.dropped > 0) {
        this.sendTo(ws, {
          t: "err",
          code: "attachments_dropped",
          message: `Only the first ${MAX_ATTACHMENTS_PER_MESSAGE} attachments were sent — ${staffAtts.dropped} more were left out. Send them in a follow-up message.`,
        });
      }
      if (this.demoBudgetSpentNow(ws, ctx)) return;
      // 等投递收口再结束这一帧：同一连接上之后的 Stop / 新对话排在它后面（外审 P2：从前不等，Stop 抢在快照刷新之前执行，旧消息随后照样起新轮）
      // 演示用户：投递链里还有 await（建席、快照刷新），预算在落库 / 起轮前的最后一刻再查（review 第五轮），用完回 demo_budget、不投
      // 2026-10-30 自节点 review#3 · 投递链里的 await（建席、快照刷新）之后、落库 / 起轮前同一刻也核连接：那段空当里被踢 ⇒ 不投
      // review#57 · 同一刻也查可见性：等建席 / 等快照的空当里主人取消了共享 ⇒ 不投
      const admit = (): boolean => !this.chatConnGone(ctx, "chat.send") && !this.chatAccessLost(ws, ctx, frame.projectId) && !(ctx.user.demo === true && this.demoBudgetSpentNow(ws, ctx));
      const setupError = await this.deliverStaffRoomText(staffRoomId, { id: ctx.user.id, name: ctx.user.name }, staffText, frame.clientId, frame.room, staffAtts.items, this.platformMeta(ctx), admit);
      if (setupError) this.sendTo(ws, { t: "err", code: "staff_setup_failed", message: setupError });
      return;
    }
    const record = this.registry.get(frame.projectId);
    if (!record) return;
    const text = frame.text.trim();
    const { items: attachments, dropped: attsDropped } = await this.sanitizeAttachments(record.id, frame.attachments);
    if (this.chatConnGone(ctx, "chat.send")) return; // 2026-10-30 自节点 review#3 · 校验附件的空当里被踢 ⇒ 不落库、不投给 AI
    if (this.chatAccessLost(ws, ctx, record.id)) return; // review#57 · 校验附件的空当里被移出团队 ⇒ 不落库、不投给 AI
    if (!text && attachments.length === 0) return;
    if (this.demoBudgetSpentNow(ws, ctx)) return;
    // **丢了就说**（bugfind #1 同族）：消息照发（已经按下发送了，为第 21 个附件打回整条
    // 代价更大），但**必须让人看见少带了几个** —— 这一路走 toast，不阻断。
    if (attsDropped > 0) {
      this.sendTo(ws, {
        t: "err",
        code: "attachments_dropped",
        message: `Only the first ${MAX_ATTACHMENTS_PER_MESSAGE} attachments were sent — ${attsDropped} more were left out. Send them in a follow-up message.`,
      });
    }
    this.typing.get(record.id)?.delete(ctx.user.id);
    this.db.touchProject(record.id);

    // 双房定型（2026-09-01）：`chat.send` 的人声恒落主对话；旧客户端带来的 tab room 忽略。任务房里人的话只有一条来路：
    // 任务 Logs 的行内回复（`task.reply` → handleTaskReply，T350）
    const room = DEFAULT_CHAT_ROOM;
    const message: ChatMessage = {
      id: newId("m"),
      projectId: record.id,
      authorId: ctx.user.id,
      authorName: ctx.user.name,
      kind: "text",
      text,
      meta: {
        ...(frame.clientId ? { clientId: frame.clientId } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...this.platformMeta(ctx),
      },
      createdAt: Date.now(),
      ...this.roomField(room),
    };
    this.routeTeamMessage(record, message);
  }

  /**
   * 项目房一条队友话的路由（人类 `chat.send` 与 T293 同域建议 `deliverPeerSuggestion` 共用）。返回 true = 进了持有队列。
   */
  private routeTeamMessage(record: ProjectRecord, message: ChatMessage, onStored?: () => void): boolean {
    // 全员直达（2026-08-28 Meng 拍板；T115 的客户端补 @ 随之退役）：project chat 的
    // **每一条人类消息**都发给 AI —— @GenkiAI 不再是路由门，正文里的 @ 只是普通文字。
    // 按阶段分流照旧：MAINTAIN → 对话助手；其余 → 引擎会话。
    const phase = record.isMain ? "maintain" : this.phase.stateOf(record).phase;
    if (phase === "maintain") {
      // 助手腾不出手（本轮在跑 / 轮已排上 / 前面还有持有）→ 静默持有：不落时间线，队列 UI 是回执；
      // 占道的是任务房的轮（Auto-Run / 定时任务 / Review）时另给一条系统回执（noticeHeldDuringRun）；本轮收尾后 FIFO 放一条（B8，Ethan 拍板）
      if (this.late.assistant.tryHold(record.id, message, onStored)) {
        this.noticeHeldDuringRun(record.id, message, this.late.assistant.runHolding(record.id)); // T210
        return true;
      }
      this.persistMessage(message, onStored);
      // 只挂在"已落时间线"的路径上 —— tryHold 静默持有的消息物化时由 replayMentionSideEffects
      // 补跑同一副作用（held-queue.onMaterialized）。（项目聊天里的 @staff 路由随共享 Staff 于 2026-09-07 退役。）
      this.notifyHumanMentions(record, message);
      // 换轨（2026-08-28）：本席聊天轮在途 → 消息并入当前轮（轮内追加投递），本轮唯一那条
      // 回复覆盖它，不再另起一轮；并入失败（轮恰好收尾等竞态）→ 照旧排下一轮。
      // 2026-08-29（Meng 报"调整"消息收尾后吊在时间线末尾）：轮内追加与 ask 作答同病同治
      // —— 消息刚落库（createdAt=此刻），在途回复若继续在旧消息里就地增长（首发时间戳更早）
      // 会永远排在它上方 = 用户的插入消息被顶到末尾。并入成功即切段：已说的话停在插入消息
      // 上方，后续输出换新消息排到下方（B16 就地增长 × 晚时间戳行，onAskAnswered 同注释）。
      // 同一同步 tick 内先 persist 再切，无 flush 竞态；未发布过的轮由 rotate 的 first 守卫跳过。
      if (this.late.assistant.absorbIntoTurn(record.id, message)) {
        this.lateDep("assistant").rotateReplyMessage(record.id, message.createdAt, true);
        return false;
      }
      this.late.assistant.onChatMessage(record.id);
      return false;
    }
    // 引擎腾不出手（Auto-Run 运行态 / 前面有持有 / 非聊天起的轮在跑）→ 静默持有：不落时间线，队列角标是回执，
    // 占道的是任务房的轮时另给一条系统回执（noticeHeldDuringRun）；下一轮拿到引擎锁时才物化进对话（用户拍板的 UX）
    if (this.late.engineChat.tryHold(record, message, onStored)) {
      this.noticeHeldDuringRun(record.id, message, this.late.engineChat.runHolding(record.id)); // T210
      return true;
    }
    this.persistMessage(message, onStored);
    this.notifyHumanMentions(record, message);
    // 2026-09-16（Ethan 拍板「让 DESIGN 阶段也支持并进这一轮」）：聊天起的前台引擎轮在途 → 消息并入当前轮，
    // 本轮唯一那条回复覆盖它，不再另起一轮；并入成功即叫引擎席切段（对话席 absorbIntoTurn 同注释：在途回复若
    // 继续在旧消息里就地增长会永远排在插入消息上方）。并入失败（轮恰好收尾等竞态）→ 照旧排下一轮。
    if (this.late.engineChat.absorbIntoTurn(record, message)) {
      this.lateDep("sessions").rotateReplyMessage(record.id, message.createdAt, true);
      return false;
    }
    this.late.engineChat.onChatMessage(record);
    return false;
  }

  /**
   * 2026-10-10 · 重启续轮的代发（`chat/restart-resume.ts`）：以被打断那一轮的提问人名义在项目房发一条「继续」，`meta.restartResume`
   * 标明是宿主代发；之后与人手发的消息走同一条 `routeTeamMessage`。Assistant 房走 `deliverStaffRoomText`（同一个 meta）。
   */
  deliverRestartResume(record: ProjectRecord, author: { id: string; name: string }, text: string, onStored?: () => void): void {
    this.db.touchProject(record.id);
    this.routeTeamMessage(record, {
      id: newId("m"),
      projectId: record.id,
      authorId: author.id,
      authorName: author.name,
      kind: "text",
      text,
      meta: { restartResume: true },
      createdAt: Date.now(),
      ...this.roomField(DEFAULT_CHAT_ROOM),
    }, onStored);
  }

  /**
   * T293 · 同域建议投递（`/internal/suggest/send` ← genkiai-suggest CLI；同域校验、活轮验身、回环都在 http.ts 那条路由上）。
   * 目标项目聊天里落一条 GenkiAI 消息（authorId `assistant`；两端按 `meta.peer` 画成「对方」气泡，发言人「<来源项目名> Project」+ 时间，T335），`meta.peer` 记来源项目与发起人，
   * 正文首行写明来源；之后与人类发言走同一条 `routeTeamMessage`：对方忙就静默持有，聊天起的轮在途就并入，否则起一轮。
   * 卡片与附件都在那一轮里，和人发的消息一样。返回 held = 进了持有队列。
   */
  deliverPeerSuggestion(target: ProjectRecord, from: { id: string; name: string }, requestedBy: { id: string; name: string } | null, body: string): { messageId: string; held: boolean } {
    this.db.touchProject(target.id);
    const peer: PeerSuggestionMeta = { fromProjectId: from.id, fromProjectName: from.name, ...(requestedBy ? { requestedBy } : {}) };
    const message: ChatMessage = {
      id: newId("m"),
      projectId: target.id,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "text",
      text: `Suggestion from project ${from.name}${requestedBy ? ` (requested by ${requestedBy.name})` : ""}:\n\n${body}`,
      meta: { peer },
      createdAt: Date.now(),
      ...this.roomField(DEFAULT_CHAT_ROOM),
    };
    return { messageId: message.id, held: this.routeTeamMessage(target, message) };
  }

  /**
   * 人类 @ 成员 → 按人推送（APNs + web push 双通道）。
   *
   * 落点在**每一条 persistMessage 之后**而不是 persistMessage 内部：后者是 AI/系统
   * 消息的公共落库口，挂在那里会把引擎复述的人名也当成 @ 推出去。
   *
   * 两条路由分支各自在落库后调一次这里——「@某人」与 AI 路由互不排斥，同一条里
   * 混着时人类通知照发。
   * **tryHold 静默持有的消息在持有期间不触发**：它按设计不进时间线（队列角标是唯一
   * 回执），此刻推送会把人引到一条他看不见的消息上；等它物化进时间线，
   * `replayMentionSideEffects`（held-queue.onMaterialized）会补跑这里 —— 全员直达后
   * tryHold 是常态路径，不补跑等于忙时提交的 @ 永久静默（review#1 major）。
   *
   * 目标解析：成员名单来自 `usersForProject` —— 权威口径是**开放团队成员 ∪ admin 组
   * 成员**（admin 组对所有项目可见，且它永远不写进 `team_projects`，所以别照着
   * `project.teamIds` 复述这个集合；客户端那份 `projectMembers` 就在这上面栽过）。
   * 于是项目外的人天然不会被 @ 到、而 owner/admin 在任何项目里都 @ 得到；
   * 排除发送者本人按 **userId** 而不是名字
   * （显示名可重名、可改名）。同名多人时全部通知——宁可多送不可漏送。
   */
  private notifyHumanMentions(record: ProjectRecord, m: ChatMessage): void {
    // 宿主补发的卡片和同域建议都可能引用别人的文字，其中的 @ 不触发真人点名推送。
    if (peerSuggestionOf(m) || isChatSeatResume(m)) return;
    const text = m.text;
    if (!text.includes("@")) return; // 绝大多数消息不含 @，先挡掉再查库（每条消息一次 usersForProject 不值当）
    const members = this.db.usersForProject(record.id);
    if (members.length === 0) return;
    const hits = parseHumanMentions(
      text,
      members.map((u) => u.name),
    );
    if (hits.length === 0) return;
    const wanted = new Set(hits.map((n) => n.toLowerCase()));
    const targets = members.filter((u) => u.id !== m.authorId && wanted.has(u.name.trim().toLowerCase())).map((u) => u.id);
    if (targets.length === 0) return;
    const summary = text.replace(/\s+/g, " ").slice(0, 140);
    // title 由 notifier 统一盖项目名（与这里原先手填 record.name 同值，改为单点所有）
    this.push.notifyUsers(targets, record.id, {
      body: `${m.authorName}: ${summary}`,
      tab: "chat",
    });
  }

  /**
   * held 物化点的@ 成员推送副作用补跑（held-queue.onMaterialized 接线，main.ts 装配）。
   * 直发路径在 persistMessage 之后跑 notifyHumanMentions；物化就是这条消息的"落时间线时刻"，
   * 同一副作用在这里跑**恰好一次**（@staff 路由随共享 Staff 于 2026-09-07 退役）。
   * 两条豁免与直发路径逐一对口：
   *  - 席位房消息（projectId=`staff:*`）registry 查不到 ⇒ 天然跳过；
   *  - cron 指令不跑@ 成员推送副作用 —— fireCronJob 的直发分支从来不调它，物化保持同口径。
   */
  replayMentionSideEffects = (m: ChatMessage): void => {
    const record = this.registry.get(m.projectId);
    if (!record) return;
    if (cronMetaOf(m.meta)) return;
    this.notifyHumanMentions(record, m);
  };

  /**
   * T54 · Claude 账号切换后启动主服务重启 —— **复用** `handleMainServiceRestart` 那条流水
   * （同一个 `MainProjectRestarter` 实例 ⇒ 同一把 busy 锁、同一串 `serviceRestart` 进度帧）。
   *
   * 权限判定**不在这里**：切换走的是 HTTP POST，owner 闸在那条路由上，且必须在**写盘之前**
   * 就拒掉（rubric R4）。这里只回答"重启起没起得来"。
   */
  /** 3-2 · 工作机链路状态转换了（boot.ts `onAgentLinkState`，studio.ts 接线）：全连接推一帧 `agentLink`（读数与 `/api/status/agent` 的 link 同源，不另存副本）。 */
  broadcastAgentLink(): void {
    this.broadcastAll({ t: "agentLink", ...agentLinkInfo() });
  }

  /** T157 · 自更新器把状态交给 Hub：auth.ok 携带 + 全连接广播（web/iOS 据此盖 Updating 遮罩）。 */
  setHostUpdate(info: HostUpdateInfo): void {
    this.hostUpdateInfo = info;
    this.broadcastAll({ t: "hostUpdate", info });
  }

  hostUpdate(): HostUpdateInfo | null {
    return this.hostUpdateInfo;
  }

  /**
   * T157 · busy 判据（Ethan 拍板，rubric 基线第 8 条）：该机所有 project 都没有活跃 auto-run，且 chat 席
   * 没有正在跑（或已排定起跑）的 CLI 轮。人在打字、遮罩、排队未起跑都不算。引擎席的非 Auto-Run 轮
   *（项目 Chat 里手动对话）也算进 chats —— 更新切换会杀掉在途的 CLI 轮，比口径再保守一档。
   * 2026-09-12 直改㉝ · cron 席在飞的轮也计入 chats（`CronSeat.inFlightCount()`）：cron 席 2026-09-01 才拆成独立席位，
   * T247 把它补进了关停账本（事后记账），这里是事前拦着 —— 否则 waiting 看守把切换提前到席位一空 15s 内之后，
   * 正跑到一半的 cron 轮（poly-weather 那种 20 分钟的）会被自更新重启砍掉。字段名 `chats` 沿用（协议 / 面板不动），
   * 语义 = 席位在途轮（对话 / 引擎 / cron / Staff）。
   * AUDIT 054c9747 [1] · Staff / Aide 席（`StaffManager.inFlightCount()` = 各席 chat 轮 + delegate 查询）也计入：Assistant 在租户 Space
   * 上同样在跑，一条 Aide 对话在飞时切换、`staff.dispose()` 收尾会把它砍掉。
   */
  hostBusy(): { autoRuns: number; chats: number } {
    const autoRuns = this.late.orchestrator.activeRunCount();
    let chats = 0;
    for (const r of this.registry.list()) {
      if (this.late.assistant.hasTurnInFlight(r.id) || this.late.sessions.isBusy(r.id)) chats += 1;
    }
    chats += this.late.cronSeat.inFlightCount();
    chats += this.late.staff.inFlightCount();
    return { autoRuns, chats };
  }

  /** ops.rsi.am 的只读快照（ops-api.ts `/api/ops/status`）：与 Status 面板 / serviceRestart 帧同一个对象。 */
  mainServiceRestartInfo(): MainServiceRestartInfo {
    return this.mainRestartInfo;
  }

  /** T320 · `opts.rollback`（ops `/api/ops/restart-services` 的 `rollback: true`）原样交给 MainProjectRestarter.run：不 build、恢复上一个 build 再重启。 */
  startMainServiceRestart(opts: MainRestartRunOptions = {}): { ok: boolean; code?: string; message?: string } {
    // 租户实例（STUDIO_TENANT_ID）上主项目对 API 面不存在（registry 闸掉了），但账号
    // 切换仍要靠这条流水兑现 —— 重启本身不依赖主项目记录，只有进度帧的广播落点依赖：
    // 没有主项目就只更新 mainRestartInfo（快照面），不广播（本来也只有主项目的观众收得到）。
    const main = this.registry.list().find((r) => r.isMain);
    if (!this.mainRestarter) return { ...NODE_RESTART_REFUSAL };
    if (this.mainRestarter.isRunning()) return { ok: false, code: "restart_running", message: "A GenkiAI service restart is already running." };
    void this.mainRestarter.run((event) => this.reportMainServiceRestart(main?.id ?? null, event), opts);
    return { ok: true };
  }

  private handleMainServiceRestart(ws: WebSocket, ctx: ClientCtx, projectId: string): void {
    // 2026-10-30 自节点 review · 节点形态：不 build、不碰 pm2，当场回明确的拒绝（管理页「更新」才是这里的重启口）
    const restarter = this.mainRestarter;
    if (!restarter) return this.sendTo(ws, { t: "err", code: NODE_RESTART_REFUSAL.code, message: NODE_RESTART_REFUSAL.message });
    const record = this.registry.get(projectId);
    if (!record?.isMain) {
      return this.sendTo(ws, { t: "err", code: "main_service_only", message: "Service restart is available only for the GenkiAI main project." });
    }
    if (ctx.user.role !== "owner") {
      return this.sendTo(ws, { t: "err", code: "forbidden", message: "Only the owner can restart GenkiAI services." });
    }
    // Deliberately no busy gate: restart must stay reachable when a turn hangs.
    // Studio shutdown tree-kills every live CLI stream, so an active turn is
    // interrupted cleanly rather than orphaned.
    if (restarter.isRunning()) {
      return this.sendTo(ws, { t: "err", code: "restart_running", message: "A GenkiAI service restart is already running." });
    }
    void restarter.run((event) => this.reportMainServiceRestart(record.id, event));
  }

  private reportMainServiceRestart(projectId: string | null, event: MainRestartEvent): void {
    const startedAt = event.stage === "building_engine" ? Date.now() : (this.mainRestartInfo.startedAt ?? Date.now());
    this.mainRestartInfo = {
      state: MAIN_RESTART_FAILURE_STAGES.has(event.stage) ? "failed" : "running",
      stage: event.stage,
      startedAt,
      ...(event.detail ? { detail: event.detail } : {}),
    };
    // 失败原因要进日志：从前只进 Status 面板（帧 + 快照），pm2 日志里一个字没有，日志巡检看不见重启失败
    if (MAIN_RESTART_FAILURE_STAGES.has(event.stage)) log.warn("main service restart failed", { stage: event.stage, detail: headAndTail(event.detail ?? "", 1_200) });
    if (projectId) this.broadcast(projectId, { t: "serviceRestart", projectId, info: this.mainRestartInfo });
  }

  private leaveRoom(ws: WebSocket, ctx: ClientCtx, projectId: string): void {
    ctx.subs.delete(projectId);
    ctx.follows.delete(projectId);
    this.broadcastPresence(projectId);
    // 房间空了就撤 steps watcher（省 fd）
    const anyLeft = [...this.clients.values()].some((c) => c.subs.has(projectId));
    if (!anyLeft) this.steps.unwatchProject(projectId);
  }

  // ── presence ───────────────────────────────────────────────────────────

  private sweepTyping(): void {
    const now = Date.now();
    for (const [projectId, m] of this.typing) {
      let changed = false;
      for (const [uid, at] of m) {
        if (now - at > TYPING_TTL_MS) {
          m.delete(uid);
          changed = true;
        }
      }
      // R6-C7 · 外层 key 空了就删，别让打字者走光的房间留下空壳 map 永久堆积（纵深：入口已拒非字符串 projectId）。
      if (m.size === 0) this.typing.delete(projectId);
      if (changed) this.broadcastPresence(projectId);
    }
  }

  private broadcastPresence(projectId: string): void {
    this.broadcast(projectId, { t: "presence", projectId, users: this.presenceOf(projectId) });
  }

  private presenceOf(projectId: string): PresenceUser[] {
    const online = new Map<string, PresenceUser>();
    for (const ctx of this.clients.values()) {
      // 跟随订阅（席位房里跟着看这个项目的 Issue/Status）不算在线：人不在这间房
      if (!ctx.subs.has(projectId) || ctx.follows.has(projectId)) continue;
      online.set(ctx.user.id, {
        id: ctx.user.id,
        name: ctx.user.name,
        avatarUrl: ctx.user.avatarUrl,
        online: true,
        typing: this.typing.get(projectId)?.has(ctx.user.id) ?? false,
      });
    }
    return [...online.values()];
  }

  // ── 装配 ───────────────────────────────────────────────────────────────

  /** 项目栏团队列表：owner 看全部组，成员看所属组；附成员头像信息。 */
  assembleTeams(user: User): Team[] {
    const base = user.role === "owner" ? this.db.listTeams() : this.db.teamsOfUser(user.id);
    return base.map((t) => ({
      ...t,
      members: this.db.teamMembers(t.id).map((m) => ({ id: m.id, name: m.name, avatarUrl: m.avatarUrl ?? undefined })),
    }));
  }

  /** 团队增删/成员变动后按人重发 teams 帧。 */
  /** T226 · Team/邀请/成员每变一次就喊一次（member-sync 接线：把「该被担保的邮箱全集」——T239 起只含属于至少一个 team 的用户与有效邀请——推给门户）。 */
  onTeamsChanged: (() => void) | null = null;

  broadcastTeams(): void {
    for (const [ws, ctx] of this.clients) {
      this.sendTo(ws, { t: "teams", teams: this.assembleTeams(ctx.user) });
    }
    this.onTeamsChanged?.();
    // 2026-09-11（直改⑳）· 席位的可见范围按 team 成员资格算：成员进出 / 删组之后各人的 staff 帧要重发，
    // 不然新成员要等下一次无关的 staff 广播才看到共享席位、被移出的人手里还挂着已经进不去的房。
    if (this.late?.staff) this.broadcastStaffs();
    // 2026-09-17 · 共享域的可见性（并集规则）随 team 走：成员 / 项目归属一变，各人的 domains 帧重发
    this.broadcastDomains();
    // 2026-11-14 · 成员资格变了 ⇒ 看得见的房间跟着变；调用方多半还会补一发 broadcastProjects，这里不赌它
    this.refreshAsksFeed();
    // iPhone 插件只给成员：进了第一个 team / 被移出最后一个 team 的人，插件那一份跟着变（没变的连接不发）
    this.broadcastPlugins();
  }

  /** 2026-09-17 Ethan 拍板直改 · 共享域按人裁剪：admin 组全量；其余 = 至少一个成员 ∈ 可见项目集合（并集规则，与 canAccess 同口径；
   *  主项目也可以是成员，2026-10-03 起）。`canManage` = role owner（结构性操作与建项 / team 同一道闸）。
   *  review 2026-09-17 #22：并集规则的判据只有 `domainVisibleTo`（domains/audience.ts）一枚 —— 这里（人）与
   *  `StaffManager.domainRootsFor`（席位）都问它，不各写一份 `members.some(...)`。admin ⇒ 传 null（零成员域也看得见）。 */
  assembleDomains(user: User): DomainInfo[] {
    const isAdmin = this.db.isAdminMember(user.id);
    const visible = isAdmin ? null : new Set(this.db.visibleProjectIdsFor(user.id));
    const canManage = user.role === "owner";
    const out: DomainInfo[] = [];
    for (const d of this.db.listDomains()) {
      const projectIds = this.db.projectsOfDomain(d.id);
      if (!domainVisibleTo(projectIds, visible)) continue;
      out.push({ id: d.id, name: d.name, crossRead: d.crossRead, projectIds, createdAt: d.createdAt, updatedAt: d.updatedAt, canManage });
    }
    return out;
  }

  assembleProjects(user: User, teamLangsMemo = new Map<string, UserLang[]>(), listMemo: ProjectListMemo = this.newProjectListMemo()): ProjectInfo[] {
    const teamLangs = (projectId: string): UserLang[] => {
      let langs = teamLangsMemo.get(projectId);
      if (!langs) teamLangsMemo.set(projectId, (langs = [...this.teamLangsOf(projectId)]));
      return langs;
    };
    const isAdmin = this.db.isAdminMember(user.id);
    const visible = isAdmin ? null : new Set(this.db.visibleProjectIdsFor(user.id));
    const pinned = new Set(this.db.pinnedProjectsForUser(user.id));
    const muted = new Set(this.db.mutedProjectsForUser(user.id));

    // 主项目只对 Admin team 成员可见；普通 team 即使误写 team_projects 也不展示。
    const records = this.registry.list().filter((r) => (isAdmin ? true : !r.isMain && visible!.has(r.id)));
    // Teams 参会与「我的声音」按 Studio、按人定，与项目无关：每个人的列表只算一次
    const meetbotOn = this.meetbot?.available() ?? false;
    const myVoice = meetbotOn ? (this.myVoices?.access(user.id) ?? null) : null;
    return records.map((r) => {
      const meta = this.db.getProjectMeta(r.id);
      const turn = this.late?.sessions.turnStateOf(r.id) ?? { activity: "idle" as const };
      const assistantBusy = this.late?.assistant.isBusy(r.id) ?? false;
      // 项目列表这一格只回答"这个项目在不在干活"：已接单在等引擎道（turn.queued）与助手
      // 占道一样折成 thinking —— 让 rail/sidebar 的活动点在等锁期间也亮（bugfind #1）。
      // 折进既有枚举而不是外扩，双端 ACTIVITY_META 无需新增条目。
      const activity = turn.activity !== "idle" ? turn.activity : turn.queued === true || assistantBusy ? "thinking" : "idle";
      // 只要 state 与名册那两格：listProgressOf 不读整条队列（runStateOf 会），一次广播每项目只算一次
      const run = listMemo.run(r.id);
      const runState = run.state;
      const cronRunning = this.cronRunningOf(r.id);
      return {
        id: r.id,
        name: r.name,
        path: r.path,
        createdAt: r.createdAt,
        isMain: r.isMain,
        phase: this.phaseOf(r),
        busy: this.late?.sessions.isBusy(r.id) ?? false,
        activity,
        runState,
        // 2026-10-13 Ethan · 项目行「任务在跑」画蓝、聊天轮画绿：判据与任务钮同一条（taskRunning）。cron 起落另补一帧列表（studio.ts onRunningChanged）
        taskLive: taskRunning({ runState, cronRunning: cronRunning.length, turnActivity: turn.activity, turnRoom: turn.room }),
        // 在跑的定时任务的显示名（Work 瓦片写「Task · 名字」、画任务钟）；没有在跑的不带键，旧客户端忽略
        ...(cronRunning.length ? { cronTasks: cronRunning.map((id) => this.db.getCronJob(id)?.title ?? "") } : {}),
        // T350 · 行内回复只在聊天归对话席的项目里收（handleTaskReply 同一个判据）：两端据此给回复按钮置灰
        taskReply: r.isMain || this.phase.stateOf(r).phase === "maintain",
        // T351 · 这个项目能不能发起 Teams 参会（这台 Studio 取得到火山 key：平台按场签发，或本机有）
        // `meetbotRoles`：这台 Studio 的发起帧认角色、音色和会前交代（两端据此画不画那三格）
        // `meetbotMyVoice`：这台 Studio 提供「我的声音」（本机有火山 key、配了音色槽位）时，这个人能用是 allowed，不能用是 locked（灰掉）
        ...(meetbotOn ? { meetbot: true, meetbotRoles: true, ...(myVoice ? { meetbotMyVoice: myVoice } : {}) } : {}),
        pendingAsks: this.asks.countForProject(r.id),
        pendingItems: listMemo.pendingItems(r.id),
        ...(run.autoRun ? { autoRun: run.autoRun } : {}),
        lastActiveAt: meta.lastActiveAt ?? undefined,
        lastChatReplyAt: meta.lastChatReplyAt ?? undefined,
        pinned: pinned.has(r.id),
        muted: muted.has(r.id),
        teamIds: this.db.teamIdsForProject(r.id),
        teamLangs: teamLangs(r.id),
        // 2026-09-17 共享域：所属域 id（rail 标记 + hover 列名）；恒为数组，旧客户端忽略此可选字段
        domainIds: this.db.domainsOfProject(r.id).map((d) => d.id),
      };
    });
  }

  /**
   * 项目列表上的 phase 字段。两个来源，文档优先：
   * - 项目文档里写的 Phase（`parseProjectSteps`：STATUS.md > PLAN.md > STEP.md，可能是整句，客户端 `shortPhase` 截短）；
   * - 文档里没写 ⇒ 生命周期状态机此刻的阶段（`lifecyclePhaseOf`，大写）。STATUS.md 是整份改写的现状快照，不保证留着 Phase 那一行；
   *   没有这一档时这样的项目在列表上没有 step（2026-11-14：母舰 19 个项目里 2 个）。
   * 文档那一档是 stale-while-revalidate：有缓存（不管多旧）就先给；过了 60s 后台重读（不广播 —— 列表下一次广播自然带上新值）；
   * 一次都没读过 ⇒ 先给状态机的阶段、后台读完 `broadcastProjects` 补一帧。
   * 2026-09-24 uid 隔离：文档在单元 0700 的树里，读要经助手（async），列表装配本身仍是同步的。
   */
  private phaseOf(record: ProjectRecord): string | undefined {
    return this.docPhaseOf(record) ?? this.lifecyclePhaseOf(record);
  }

  /** 生命周期状态机此刻的阶段，大写（`DEVELOP`）。可选调用只为冒烟里手写的 phase 桩（`{}`）；真 PhaseManager 恒有 stateOf。 */
  private lifecyclePhaseOf(record: ProjectRecord): string | undefined {
    return this.phase.stateOf?.(record)?.phase.toUpperCase();
  }

  private docPhaseOf(record: ProjectRecord): string | undefined {
    const cached = this.phaseCache.get(record.id);
    if (cached && Date.now() - cached.at < 60_000) return cached.phase;
    if (!this.phaseRefreshing.has(record.id)) {
      this.phaseRefreshing.add(record.id);
      parseProjectSteps(record.path)
        .then((steps) => {
          this.phaseCache.set(record.id, { phase: steps.phase, at: Date.now() });
          if (!cached) this.broadcastProjects();
        })
        .catch((err) => log.debug("phase refresh failed", { projectId: record.id, err: String(err) }))
        .finally(() => this.phaseRefreshing.delete(record.id));
    }
    return cached?.phase;
  }

  /** 2026-09-29 · 项目设置里的会话上下文行（`GET /api/projects/:id/context`）：给**不是活跃房**的项目开设置时按需拉一次 ——
   *  ctx / session / turn 帧只推订阅者。四格与 `assembleSnapshot` 同名字段同源，改一处两处一起改。 */
  projectContextOf(record: ProjectRecord): ProjectContextView {
    return {
      ctx: this.late.sessions.ctxInfoOf(record),
      session: this.late.sessions.sessionInfoOf(record.id, record),
      turn: this.late.sessions.turnStateOf(record.id),
      aiTyping: this.late.assistant.isBusy(record.id),
    };
  }

  /** snapshot 帧上的 `liveChatTurn` 字段（没有对话助手轮在跑时省略）。 */
  private liveChatTurnField(projectId: string): { liveChatTurn?: string } {
    const live = this.liveChatTurn.get(projectId);
    return live ? { liveChatTurn: live } : {};
  }

  /** 快照的消息尾部：chat / task 两房**各取各的尾窗**再按时间合并（2026-10-16 Ethan，saturn poly-weather）。
   *  从前整项目取最近 120 条不分房：Auto-Run 把 task 房刷满后，chat 房在快照里只剩几条（现场 120 条里 task 113 / chat 7），
   *  客户端 applySnapshot 把存档整组换成这几条、再靠 HTTP 翻页补回 —— 切项目先只见自己刚发的两条，约 1 s 后才见更早的文本。
   *  task 房取一页（与 loadOlderMessages 同口径）：任务面只要最新一条判未读 + 补水的翻页起点。
   *  两房之外没有别的房（tab-* 房已由启动迁移归并，见 roomOf）。 */
  private snapshotMessageTail(projectId: string, cut: number): ChatMessage[] {
    const rows = [...this.db.messagesTail(projectId, SNAPSHOT_CHAT_TAIL, DEFAULT_CHAT_ROOM), ...this.db.messagesTail(projectId, SNAPSHOT_TASK_TAIL, TASK_ROOM)];
    // 2026-10-25 Ethan · New Chat 截点只管主对话：任务房是 72 小时的任务 Logs，不随新聊天清空（从前两房同截 ⇒ 新聊天后 Logs 空白、定时任务的结果不见）
    return rows.filter((m) => m.room === TASK_ROOM || m.createdAt >= cut).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private async assembleSnapshot(record: ProjectRecord): Promise<ProjectSnapshot> {
    // 2026-09-24 uid 隔离：STEP.md 经助手异步读 ⇒ 唯一的 await 放最前，**之后**再取截点与 db 各面（全部同步），
    // 这样快照内部自洽：等待期间 New Chat 推进了截点，装出来的就是新对话（旧消息不会借旧截点回到房间）。
    const steps = await parseProjectSteps(record.path);
    const cut = this.chatCutOf(record.id);
    return {
      projectId: record.id,
      at: Date.now(), // T245 · 装配时刻：客户端拒收比本端 run 开跑还早的旧快照（grade#2 R1）
      // 单房间时间线：旧 dev/collab 历史按时间自然合并（一个项目 = 一条长对话）；
      // New Chat 截点之前的消息不进视图（db 保留）
      messages: this.db.attachAuthorAvatars(this.snapshotMessageTail(record.id, cut)),
      queue: this.db.listQueue(record.id),
      // T258 · Notepad：项目内共享的便签，无译制（用户自己打的字，不进 localize 口径）
      notes: sortNotes(this.db.listNotes(record.id)),
      run: this.late.orchestrator.runStateOf(record.id),
      steps,
      turn: this.late.sessions.turnStateOf(record.id),
      bgTasks: this.late.sessions.bgTasksOf(record.id),
      asks: this.asks.listForProject(record.id),
      deviceSession: this.late.devicePreview.sessionInfoOf(record.id),
      webSession: this.late.webPreview.sessionInfoOf(record.id),
      remoteHosts: this.late.remoteAssist?.hostsOf(record.id) ?? [],
      presence: this.presenceOf(record.id),
      session: this.late.sessions.sessionInfoOf(record.id, record),
      ctx: this.late.sessions.ctxInfoOf(record),
      phase: this.phase.stateOf(record),
      aiTyping: this.late.assistant.isBusy(record.id),
      // 二调：订阅进来补显的三点也要落在正确的页上（缺省 = 默认页）
      ...(this.late.assistant.isBusy(record.id) ? { aiTypingRoom: this.chatSeatRoomOf(record.id) } : {}),
      chatPending: this.chatPendingOf(record.id),
      // 订阅时补显会议忙态：流水线跑几分钟量级，中途开的客户端也该看到那颗 icon 在转
      ...(this.late.meeting.stateOf(record.id) ? { meeting: this.late.meeting.stateOf(record.id) } : {}),
      ...(this.meetbot?.infoOf(record.id) ? { meetbot: this.meetbot.infoOf(record.id) } : {}),
      // 工具滚动位补显：长工具（分钟级 bash）转着的时候切 tab/重连回来，单行位与秒表接着走
      ...this.liveToolSnapshotOf(record.id),
      cronJobs: this.db.listCronJobs(record.id),
      // 独立 cron 席位在跑集补显（任务按钮闪烁位）——中途订阅进来的客户端也要看得到
      ...(this.cronRunningOf(record.id).length ? { cronRunning: this.cronRunningOf(record.id) } : {}),
      ...(record.isMain ? { serviceRestart: this.mainRestartInfo } : {}),
      // 截点随快照下发：客户端持久化后，离线缓存也能过滤跨设备的 New Chat 截断
      chatCut: cut,
    };
  }
}

/** 附件 mime 按扩展名 derive（展示提示用，不信客户端上报）。 */
const ATTACHMENT_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".log": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".yml": "text/yaml",
  ".yaml": "text/yaml",
};

function mimeOfExt(path: string): string {
  return ATTACHMENT_EXT_MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}
