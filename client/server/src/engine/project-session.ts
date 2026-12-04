import { visibleToChatSeat } from "../chat/transcript.js";
import { providerForModel, type ModelProvider } from "../models.js";
import { cliUsageProviderOf, currentCatalog, customTransportEnv, modelConfig, platformBillingRevision, transportOf } from "../model-config.js";
import { effortForModel, MODEL_PROVIDERS } from "@genkiai-studio/shared/models";
import { reviewSettings, reviewEnvironment, reviewEnvFiles, reviewSecrets, reviewSeatKey, subagentFloorSection } from "../project-settings.js";
/**
 * ProjectSessionManager — 每项目一条 CLI 会话的编排层。
 * 2026-07 单房间 Chat 起，引擎不再接收用户聊天消息（旧 submitUser/投递队列/门卫已退役）：
 * 一切轮次由编排器 runExclusive（队列 Auto-Run）与 compact 发起，人机交互走 ask/gate 卡。
 *   - 长活 stream 复用 + --resume 自愈（"No conversation found" → 清 id 重试一次）
 *   - 回调 → WS 广播（delta 合并 120ms 冲刷）+ 消息落库
 *   - turn 前 HEAD 快照 → turn 后 doc-sync 看门狗（欠账挂到下一轮 prompt 头部）
 */
// 1-3：启动孤儿清扫的 `ps` 扫描与 kv `cli-pid:*` 账已删 —— 会话归接入端，对账在 agent-client/reconcile.ts（proc.list + seat_sessions）。
import { basename, resolve } from "node:path";
import type { BgTask, ChatMessage, ContextInfo, PhaseState, RunUsage, SessionInfo, TurnState } from "@genkiai-studio/shared/types";
import { DEFAULT_CHAT_ROOM } from "@genkiai-studio/shared/types";
import type { AttachmentRef, S2C } from "@genkiai-studio/shared/protocol";
import { legacyAskOrigin, normalizeAskAttribution, type AskAttribution, type AskOrigin } from "@genkiai-studio/shared/ask-origin";
import type { BrowserBound, BrowserTurn, TurnMailBinding } from "../browser-access.js";
import type { ShutdownWorkload, UnfinishedTurn } from "../shutdown.js";
import { redactForLog, redactSecrets, redactTailForLog } from "@genkiai-studio/shared/redact";
import { splitFailureMessage } from "../orchestrator/run-failure.js";
import { AnomalyTurnEvidence, missingAnomalyEvidence, type AnomalyEvidenceSnapshot } from "../anomaly-evidence.js";
import { resolveClaudeEffort } from "@genkiai-studio/shared/effort";
import { appendTextPart, appendToolPart, closeToolParts, partsText, type ReplyPart } from "@genkiai-studio/shared/reply-parts";
import type { StudioConfig } from "../config.js";
import { internalAskUrlFor } from "../config.js";
import { seatUserFor, skillStateRootFor } from "../units/identity.js";
import { expectedMcpServers, mcpConfigJson, primeSeatLibrary, unitLibraryKey } from "./mcp-config.js";
import { libraryContextSection, libraryFolderRevision } from "../library/folder.js";
import { domainSeatContext, domainSeatPromptSection, domainSeatSettingsJson, type DomainSeatContext } from "../domains/index.js";
import { seatEnforcesSettings } from "../domains/seat.js";
import { entryExists, existingEntries } from "../units/fs.js";
import { cloudBrowserPromptSection } from "../live-view.js";
import { libraryPolicy } from "../library/policy.js";
import { unitScopeOf } from "../units/registry.js";
import { pinSeatAccount, seatCredentialRevision } from "../cli-credentials.js";
import { accountProviderOf, accountSwitched, encodeResumeOrigin, readResumeOrigin, recoverResumeOrigin, resumeAttribution, resumeHomeFromTag, resumeHomeOf, type ResumeHome, type ResumeOrigin } from "./resume-origin.js";
import { describeMcpProblems, type McpProblem } from "./mcp-health.js";
import type { SeatSessionRow, StudioDb } from "../db.js";
import { channelMachine } from "@genkiai-studio/shared/agent-protocol";
import { agentOutlivesStudio, workMachineRemote } from "../agent-client/boot.js";
import type { TenantPipedChild } from "./exec.js";
import { LINK_OUTCOME_TEXT, linkOutcomeOf } from "../agent-client/child.js";
import { journalTurnOf, SeatJournal, seatTag, type SeatJournalInit } from "./seat-journal.js";
import { SeatFileSet, seatRulePath, seatToolPathsFor } from "./seat-files.js";
import type { SeatReplay } from "./attached-seat.js";
import type { ProjectRecord } from "../projects.js";
import { CliStreamSession, type BgTaskEndStatus, type CancelReason, type EngineSession } from "./cli-session.js";
import { rebuildFacts } from "./rebuild-facts.js";
import { AskTally, AskWaitClock, type AskAnswerFacts } from "../ask-wait-clock.js";
import type { AskTurnRef } from "../chat/chat-turns.js";
import { CodexAppSession } from "./codex-session.js";
import { GeminiAcpSession, mcpLauncherOf, staleResumeFailure } from "./gemini-session.js";
import type { CodexPluginInstallHost } from "./codex-plugin-install.js";
import { buildHistoryReplayBlock, buildStudioSystemPrompt, stripProtocolMarkers } from "./prompts.js";
import { buildSkillsContext } from "./skills-context.js";
import { buildChatWorkflows, buildChatWorkflowIndex, type ChatWorkflow } from "../chat/context-workflows.js";
import { queryChatContext } from "../chat/context-query.js";
import { buildSeatRootContext } from "../seat-root.js";
import { auditRecordTurn, buildDocSyncReminder, buildRecordTurnNote, classifyTurnChanges, ensureProjectBootstrap, getTurnChangedFiles, recordTurnBaseline, type RecordTurnBaseline } from "./docsync.js";
import { newId } from "../ids.js";
import { createLogger } from "../log.js";
import type { ExternalLaneHolder, LaneHolder } from "./lane-block.js";
import { resolveProjectUploadsDir } from "../attachments.js";
import {
  discardOutboundCopies,
  formatOutboundAttachmentFailures,
  hasOutboundRequest,
  materializeOutboundAttachments,
  OUTBOUND_ATTACHMENT_MARKER,
  ReplyControlBlockGate,
} from "../outbound-attachments.js";

const log = createLogger("session");

const DELTA_FLUSH_MS = 120;
/** disposeProject 等在途段交付的上限（对话席 cancelProject 同为 5s）。 */
const DISPOSE_DELIVERY_WAIT_MS = 5_000;

/** B26 · 前台轮停滞阈值覆写（**测试专用**，冒烟缩到秒级）。生产不设 → undefined →
 *  cli-session 用默认 30min。走 env 不进 config：这不是给用户调的旋钮。 */
const STALL_TIMEOUT_OVERRIDE_MS = (() => {
  const v = Number(process.env["STUDIO_STALL_MS"]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
})();

/** 历史回放的取数上限（转写条数与 mention 未读包 MAX_BUNDLE 同档；先多取再过滤，
 *  system/run 播报等非对话行不挤占名额）。 */
const HISTORY_REPLAY_MAX_MESSAGES = 30;
const HISTORY_REPLAY_FETCH = HISTORY_REPLAY_MAX_MESSAGES * 3;

/** 聊天助手轮汇报后台任务的事件形状（chatBgTask 入参；assistant 侧引用同一类型）。 */
export type BgTaskReport =
  | { kind: "start"; taskId: string; description?: string; taskType?: string }
  | { kind: "progress"; taskId: string; description?: string; tokens?: number }
  | { kind: "end"; taskId: string; status: BgTaskEndStatus | "orphaned" };

/** 聊天助手轮汇报上下文占用的事件形状（chatCtx 入参；assistant 侧引用同一类型）。
 *  与引擎席 onContextUsage/onModelWindow 同一语义：usage 来自 assistant 帧、window 来自 result 帧。
 *  `provider` = 发帧的那条 Chat 流的 provider（assistant 按 `want.provider` 带上）——ctx 槽按它归，
 *  不按 Design/Dev 引擎的 provider（audit @ edfc7a7a F2：Dev=claude + Chat=custom 曾把自建模型的用量写进 claude 槽）。 */
export type ChatCtxReport =
  | { kind: "usage"; provider: ModelProvider; model: string; contextTokens: number }
  | { kind: "window"; provider: ModelProvider; model: string; contextWindow: number };
/** 2026-09-22 · `custom` = Space 自建端点：传输仍是 Claude CLI（`transportOf`），只是多一组 env（`customTransportEnv`）。 */
type EngineProvider = ModelProvider;

type NoticeUi = { tone: "info" | "success" | "warn" | "danger" | "paused" | "running"; icon: "refresh" | "stop" | "alert" | "check" | "pause" | "play" };

/**
 * 用户按 STOP 之后，**下一轮 prompt 前置的这段说明** —— 本条需求的落点。
 *
 * 没有它的时候，模型下次 `--resume` 读到的是一段"说到一半没了"的 transcript，与真崩溃
 * 逐字节同形（CLI 是被整组 SIGTERM/SIGKILL 掉的，连终止 `result` 记录都没有），于是它会
 * 按"我上次生成中断了"去善后 —— 而实际上是人主动喊停的，两者该有的后续完全相反。
 *
 * 措辞跟 `engine-chat.ts` 的 `[Turn recovery]` 同形（`[标签] 发生了什么。该怎么办。`）。
 */
const USER_INTERRUPT_NOTE =
  "[User interrupt] Your previous turn in this project did not crash, time out, or run out of context — the user manually pressed STOP and cut it off. If anything above stops mid-sentence, that is the STOP, not a failure. Treat whatever you were doing as unfinished and unverified, and do not assume the interrupted request is still wanted: check with the user before resuming it.";

/**
 * 给人看的那半句 —— **归属只在这里说一次**。
 *
 * 中断有四个出口（pre-stream / catch / 正常 drain / compact），从前每个出口各自持有一整句
 * 文案，于是"是谁打断的"这件事被抄了四份：改坏其中一份，另外三份照旧正确，任何只看得见
 * 一份的守卫都发现不了（grade #1 的 R3 反例就是这么写的）。现在调用点只能提供**后半段**
 * 描述，归属子句它碰不到 —— 那个反例从"能被发现"变成"写不出来"。
 */
const USER_INTERRUPT_BANNER = "Interrupted by the user — ";

export class InterruptedError extends Error {
  constructor() {
    super("turn interrupted");
  }
}

/** AUDIT 3de86202 #1 · 切换期准入闸关着时发起引擎轮 / compact → 此错（直改㉞ 把闸放在 @ 路由与 Run 入口，漏了 review 按钮 /
 *  phase 回拨校正轮 / compact 这些直呼 runExclusive 的路）。子类化 InterruptedError：提及路由等既有 catch 把它当「打断」静默收口
 *  （drain 顶的闸分支会把 pending 补回来），要给人回执的直呼方按类型另判。 */
export class HostDrainingError extends InterruptedError {
  constructor() {
    super();
    this.message = "host is switching releases — engine turns are held until the restart";
  }
}

/**
 * T265 · 三条「重试一次」WARN（resume 自愈 / error_during_execution / 停滞判死）的共同字段。
 * 从前只有 `{ projectId, reason: msg.slice(-300) }`：`msg` 带着 cli-session `withStderrTail` 拼的
 * ` | stdout tail: …`，取尾 300 恰好只剩一段帧碎片、错误头（"turn stalled: …"）被挤掉；又没有 turnId /
 * sessionId，pm2 里对不上是哪一轮、哪个 CLI 会话。现在与 auto-run 重试 WARN 同口径（`splitFailureMessage`）：
 * reason = 错误头前 300、尾巴单放 `tail`（末 300），两段都过 shared `redactForLog` / `redactTailForLog`（裹着原始 CLI 输出；切点上的半截不进结果）。
 */
export function turnRetryFields(projectId: string, turnId: string, sessionId: string | null, msg: string): Record<string, unknown> {
  const { head, tail } = splitFailureMessage(msg);
  return {
    projectId,
    turnId,
    sessionId,
    reason: redactForLog(head, 300),
    ...(tail ? { tail: redactTailForLog(tail, 300) } : {}),
  };
}

/**
 * T265 · 重试之后的收尾行：从前 WARN 说了「重试一次」就再无下文，重试轮成没成只能去翻 item end。
 * 重试轮（`allowRetry:false`）结束时补一行 `turn retry settled`，turnId 是**被重试的那一轮**（与 WARN 同号）；
 * 重试语义（至多一次、stop / 关停不重试）不在这里，这里只观察结果、原样透传返回值与异常。
 * T270 · staff 席的 resume 自愈同走这一行（`subject` 传 `{ staffId }`）：从前它的 WARN 之后同样再无下文。
 */
export async function settleTurnRetry<T>(
  subject: string | { staffId: string },
  turnId: string,
  cause: "stall" | "transient" | "resume",
  startedAt: number,
  retry: Promise<T>,
): Promise<T> {
  const who = typeof subject === "string" ? { projectId: subject } : subject;
  // T295 · resume 自愈的重试轮是**新会话**（id 已清、不带 --resume）：CLI transcript 里的上下文没接上，行上明说
  const fresh = cause === "resume" ? { freshSession: true } : {};
  try {
    const out = await retry;
    log.info("turn retry settled", { ...who, turnId, cause, outcome: "ok", ms: Date.now() - startedAt, ...fresh });
    return out;
  } catch (err) {
    log.info("turn retry settled", { ...who, turnId, cause, outcome: "failed", ms: Date.now() - startedAt, ...fresh, ...(err instanceof InterruptedError ? { interrupted: true } : {}) });
    throw err;
  }
}

/** boot 清扫 incomplete 期间发起引擎轮 → 此错。锁设在 runExclusive/compactContext 这个
 *  唯一瓶颈上：Auto-Run、@提及、phase 校正、手动 review、compact 全走这里 —— 在 Hub 的
 *  个别消息分支拦截会漏入口（review#5 P1）。 */
export class EngineLockedError extends Error {
  /** 锁的原因（`ProjectSessionManager.engineLockReason()` 那一句）；给用户看的整句由 `engineLockedUserText` 拼。 */
  constructor(readonly reason: string = ENGINE_LOCK_UNKNOWN_REASON) {
    super(`engine locked: ${reason}`);
  }
}

export const ENGINE_LOCK_UNKNOWN_REASON = "startup could not verify that engines from the previous run were cleaned up";

/**
 * 引擎锁对用户的那一句（@ 提及的系统消息、hub 的 err 帧、HTTP 409 共用）。锁会自愈：接入端连上来、对账做完（开机或任何一次重连）就解，
 * 所以文案说的是「Studio 会自己解」，不再让人去修 ps / 重启服务（2026-10-04 之前的旧文案误导：saturn 那把锁是代码缺陷，重启也解不开）。
 */
export function engineLockedUserText(reason: string | null | undefined): string {
  return `Engine turns are locked: ${reason || ENGINE_LOCK_UNKNOWN_REASON}. Studio unlocks automatically once the work machine's agent is connected and the previous run's engines are accounted for; if this persists, check the agent on the work machine and restart the service.`;
}

const ASK_ORIGINS: ReadonlySet<string> = new Set<AskOrigin>(["autorun", "cron", "engine-chat", "chat", "engine", "local", "staff"]);

/** 账上记的来源身份（席位账 `turn.attribution`）→ 接回轮的 askAttribution；老账没记 / 形状不对 ⇒ 对账轮的缺省 `{origin:"engine"}`。 */
function adoptedAttributionOf(raw: unknown): AskAttribution & BrowserBound {
  if (!raw || typeof raw !== "object") return { origin: "engine" };
  const r = raw as Record<string, unknown>;
  const origin = legacyAskOrigin(r["origin"]); // 升级前的账记 "mention"
  if (typeof origin !== "string" || !ASK_ORIGINS.has(origin)) return { origin: "engine" };
  const base = normalizeAskAttribution({
    origin: origin as AskOrigin,
    ...(typeof r["label"] === "string" ? { label: r["label"] } : {}),
    ...(typeof r["askerId"] === "string" ? { askerId: r["askerId"] } : {}),
  });
  const browserFor = r["browserFor"];
  return typeof browserFor === "string" && browserFor ? { ...base, browserFor } : base;
}

/** 上下文占用内部态（compacting 之外的字段随 kv 持久化，重启后仍可显示）。 */
interface CtxState {
  usedTokens: number | null;
  windowTokens: number | null;
  model: string | null;
  updatedAt: number | null;
  lastCompact: ContextInfo["lastCompact"];
  /** 最近一次**成功** compact 的时间，只前推、失败不覆盖（`persistCtxValue` 维护）：`lastCompact` 记的是最近一次
   *  尝试，失败也会覆盖它（UI 要显示那次失败），而会话里的摘要仍是上次成功那份。 */
  lastOkCompactAt: number | null;
  compacting: boolean;
}

const EMPTY_CTX_STATE = (): CtxState => ({
  usedTokens: null,
  windowTokens: null,
  model: null,
  updatedAt: null,
  lastCompact: null,
  lastOkCompactAt: null,
  compacting: false,
});

/** 引擎会话 ctx 的 kv 键（provider 拆分后每家一个槽）。读、写、New Chat 清理和助手的 compact 边界都走这一处 ——
 *  从前助手手拼了拆分前的 `ctx:<projectId>`，拆分后读到的恒是 0 或冻结的旧值（T274）。 */
export function ctxKvKey(provider: EngineProvider, projectId: string): string {
  return `ctx:${provider}:${projectId}`;
}

/** 最近一次**成功** compact 的时间，各 provider 槽取最大：切 provider 后新槽是空的，只看当前槽会让边界退回 0。
 *  失败的 compact 没压缩历史，不作边界；拆分前的旧键 `ctx:<projectId>` 只归 `migrateLegacyCtx` 读，这里不看。 */
export function lastSuccessfulCompactAt(db: Pick<StudioDb, "kvGet">, projectId: string): number {
  let at = 0;
  for (const provider of MODEL_PROVIDERS) {
    const raw = db.kvGet(ctxKvKey(provider, projectId));
    if (!raw) continue;
    try {
      at = Math.max(at, okCompactAtOf(JSON.parse(raw) as Partial<CtxState>));
    } catch {
      /* 损坏值不作边界 */
    }
  }
  return at;
}

/** 一个槽里最近一次成功 compact 的时间（0 = 没有）：`lastOkCompactAt` 与成功的 `lastCompact.at` 取大 ——
 *  后者兜住还没有 `lastOkCompactAt` 字段的旧值。 */
function okCompactAtOf(ctx: Partial<CtxState>): number {
  const kept = typeof ctx.lastOkCompactAt === "number" ? ctx.lastOkCompactAt : 0;
  const last = ctx.lastCompact?.ok && typeof ctx.lastCompact.at === "number" ? ctx.lastCompact.at : 0;
  return Math.max(kept, last);
}

interface ProjState {
  record: ProjectRecord;
  stream: EngineSession | null;
  /** B41 · 该项目引擎席上开着的 hub ask/gate 卡计数（宿主腿）。 */
  openEngineAsks: number;
  /** T328 · runExclusive 这一轮的等卡计时与答过的卡（起轮时建、收尾经 `onTurnAsks` 交给调用方后清）；轮外为 null。 */
  turnAskWait?: AskWaitClock | null;
  turnAsks?: AskAnswerFacts[] | null;
  /**
   * 引擎道的锁。**一轮握到它最后一个 await 之后才放**（记录审计、附件交付都在锁内），放锁与灭灯同一拍、之后不再碰会话态：
   * 放早了，新一轮会在那段 await 里起跑，旧轮回来把附件塞进新回复、把新轮灭灯、清掉新轮的来源身份（外审 P2 #1）。
   */
  busy: boolean;
  turn: TurnState;
  /** 2026-09-10 · 当前引擎轮的起点（ms，runTurn 起轮那一刻）；root 通道拿它比调用子树的起始时刻。 */
  turnBeganAt: number;
  turnSeq: number;
  bgTasks: Map<string, BgTask>;
  pendingDocReminder: string | null;
  /**
   * **上一轮是被用户按 STOP 掐掉的** —— 挂在这里，下一轮 prompt 前置一次后清空。
   *
   * 为什么非得走 prompt：引擎轮的历史是 **CLI 自己的 transcript**（`--resume` 重挂），
   * Studio 的 `messages` 表**完全不参与**下一轮输入。而用户 STOP 走的是 `cancel(0)`
   * （stdin EOF + 整个进程组 SIGTERM→SIGKILL、零宽限），transcript 就停在已 flush 的
   * 最后一条上、没有终止 `result` 记录 —— 下次 resume 时模型看到的"说到一半没了"
   * 与真崩溃逐字节同形，于是它会按"生成中断"去善后（重试、以为自己失败了）。
   * 落进聊天的那条 `kind:"system"` 横幅是给人看的，模型一个字都读不到。
   *
   * 与 `pendingDocReminder` 同一手法、同一个消费点（见 `runTurn` 头部）。
   */
  pendingInterruptNote: string | null;
  /**
   * **fresh stream 首条 prompt 待前置聊天历史回放** —— ensureStream 创建无 resume id
   * 的新流时置位，runTurn 首次发送时消费清零。
   *
   * 为什么需要：引擎轮历史 = CLI 自己的 transcript（`--resume` 重挂），messages 表
   * 不参与下一轮输入 —— 账号切换（重启后旧 session id 在新账号目录里 resume 失败 →
   * 自愈清 id 重开）、claude↔codex 引擎切换、New Chat 之外的任何 session 重开，都会
   * 让模型面对空 transcript 把进行中的对话当全新开局。置位条件带 `cli-session-ever`
   * 准入闸：全新项目的首个 session 没丢过任何上下文，回放纯属重复。
   */
  replayHistoryPending: boolean;
  /** 本次中断是谁发起的：`user` = 点了 STOP（要留标记）；`dispose` = 项目删除时的收尾
   *  （`http.ts` 的 DELETE 路径也调 `interrupt()`）—— 那不是"用户打断了对话"，不留标记。 */
  interruptCause: "user" | "dispose";
  /**
   * **本轮是被什么起来的**（bugfind #1 治本位）——`/internal/ask` 注册引擎席的卡时原样取用。
   *
   * 这里曾经是 `autorunTurn: boolean`，在 `runExclusive` 的**每一轮**都置真，于是它实际
   * 表达的是"跑在引擎道上"、却被 UI 当成"Auto-Run 在跑"。现在起轮方各自自报身份，
   * `engine` 只是"确实只知道跑在引擎道上"（gate 相位对账 / review 按钮）的兜底值。
   */
  askAttribution: AskAttribution & BrowserBound;
  /** 2026-10-10 · 本轮选定的邮箱（browser-access.ts `TurnMailBinding`）：带 turnId，只对那一轮有效（换轮自然失效，不另清）。 */
  mailBinding: { turnId: string; binding: TurnMailBinding } | null;
  /** 外部独占段（对话助手/cron 席全权限轮）占用 busy 中 —— 不算真·引擎轮 */
  externalTurn: boolean;
  /** 外部独占段的 turn 帧归属房（占道方自报；cron 席 = task 房）。
   *  null = 回落 chatSeatRoomOf（对话席占道段的锚定页）——修的是「cron 席占道时
   *  chatTurnRoom 从没人钉，回落主对话 ⇒ 主 chat 假 typing 挂满整个任务时长」。 */
  externalRoom: string | null;
  /** T313 · 外部独占段的起点与占道方自报的那几格（`laneHolderOf` 读它）；不在外部独占段 ⇒ 缺省。 */
  externalHold?: { since: number; holder: ExternalLaneHolder | null };
  interruptRequested: boolean;
  resetStreamAfterTurn: boolean;
  /** T66 · defer 兑现时的 cancel 归因（phase_change / engine_switch），settleIdle 消费。 */
  resetStreamCause?: CancelReason;
  /** 手动 /compact 轮进行中（该轮的文本/工具/usage 不进聊天与统计） */
  compactTurn: boolean;
  /** T64 · 最近一次完成轮的 token 台账（runTurn 起步清空、成功路径回填）。
   *  runExclusive 在轮落定后经 onTurnUsage 交给调用方 —— 引擎无 usage 帧时为 undefined（降级仅时长）。 */
  lastTurnUsage?: RunUsage;
  /** 当前存活 stream 的模型身份（plan=规划模型；创建时定格，复用不变） */
  streamKind: "dev" | "plan" | null;
  streamProvider: EngineProvider | null;
  /** 创建这条 stream 时的 Library 策略修订号（T165）：勾选/档位翻了 → 下一次取流重建。 */
  streamPolicyRev?: number;
  /** T166 · 公司知识库修订号（folder 写操作 bump）：清单注入的失效键，与策略修订号同机制。 */
  streamLibraryRev?: number;
  /** W7（决议 41 ②）· 建流时该单元私有 library 的指纹（席位自己装 / 删私有 skill / MCP ⇒ 下一轮换新进程）；没有单元恒 ""。 */
  streamUnitLibKey?: string;
  /** 2026-09-22 · 建流时的 Space model configuration 修订号（只对 custom 流有意义：端点 / key 换了要换新进程） */
  streamModelConfigRev?: number;
  /** 建流时 Review 这格的复用键（model / effort / 自建端点传输的修订号，不含秘密）：管理员换了 Review 端点或 key ⇒ 下一轮换新进程。 */
  streamReviewKey?: string;
  /** W6（决议 40 ④）· 建流时该 provider 的凭据版本（cli-credentials）：切号 / 重签 ⇒ 下一轮换新进程，跑着的这一轮不打断。 */
  streamCredRev?: number;
  /** T295 · 建流时这只席位落进哪个家（账号 / 单元身份）：session id 记下时与它一起存（`cli-session-origin:*`），失败行的 accountId 取它。
   *  接回的流取席位账里记的那一份（`openJournal` 写、`adoptEngine` 读）；账上没有 ⇒ undefined，新 id 不记来处。 */
  streamHome?: ResumeHome;
  /** 建流时定格的 `--model` / `--effort`（按活目录归一后的实参）。取流时与本轮重算的值不符 ⇒ 重建（resume 保上下文）——
   *  audit @ ee8d3214 R0：目录裁掉一个**被继承**的 effort（项目覆写为 NULL、跟随实例默认）不改任何库行、repair 报不出来，
   *  只有这里比实参才兜得住；对 claude / codex / custom 一视同仁。 */
  streamModel?: string;
  streamEffort?: string;
  /** 2026-10-05 · 建流时进系统提示词的子代理下限段（`subagentFloorSection`）。取流时与现算的段不符 ⇒ 重建（resume 保上下文）——
   *  项目设置改了由 applySettingsChange 先废流；目录改了被继承下限模型的名称不改库行、repair 报不出来，只有这里比得到。 */
  streamSubagentFloor?: string;
  /** 2026-09-17 · 建流时的共享域指纹（`domainSeatContext().fingerprint`：**结构**指纹 = addDirs + deny 文件 + 域身份/成员
   *  + 兄弟挂载状态 + enforceable + domainRevision；提示段正文不进指纹 —— 席位自己往域内写文件不触发重建，管理面写入经
   *  domainRevision 触发）；不符 ⇒ 下一轮前重建 —— 活流的 --add-dir / --settings 停在 spawn 那一刻，链/解链/开关变化只有
   *  新进程才拿得到（review #13 改正措辞）。 */
  streamDomainKey?: string;
  /** 1-3 · 这条流是 Studio 重启后从接入端接回的：spawn 时的指纹都在上一个进程里、比不了 ⇒ 接回的那一轮收尾后，下一轮前换新进程（resume 保上下文）。 */
  streamAdopted?: boolean;
  /** T318 B4 · 当前这只进程的答卡账（engineSeatCommon 建流 / 接回时换新；askAttributionOf 的 turnRef 往里记）。 */
  streamAskTally?: AskTally;
  /** 1-3 · 这条流的落账（切段点 / 挂着的卡由持有方记进去，MINOR 9）。流换了它跟着换；流关了它自己作废（close 之后空转）。 */
  journal?: SeatJournal | null;
  /** 1-3 · 本轮服务的队列项（runExclusive 的 `queueItems`，Auto-Run 相位轮给）：进落账的轮事实，重启接回后由那一轮收尾时交还编排器。 */
  turnQueueItems?: string[];
  /** 1-3 · 接回的轮还在跑、还没交还编排器的队列项（MAJOR 7）。 */
  adoptedQueueItems?: string[];
  /** s.ctx 属于哪个 provider；切换模型时从对应持久化槽加载。 */
  ctxProvider: EngineProvider;
  ctx: CtxState;
  /** CLI 原文（含终端机器块）；展示与 delta 只走 controlGate 放行后的 turnText。 */
  turnRawText: string;
  /** T81 raw protocol ledger for the current foreground turn; reset before every turn. */
  anomalyEvidence: AnomalyTurnEvidence;
  turnText: string;
  persistedTextLen: number;
  controlGate: ReplyControlBlockGate | null;
  /** T293 · 本轮切段时起的段交付（段尾交付块的物化 + 补发旧消息）；轮末发布前全部等完（见 deliverSegment）。 */
  segmentDeliveries: Promise<void>[];
  /**
   * B16：本轮那**唯一一条**回复消息 —— id 与它的有序 parts。
   *
   * 从前每个工具边界落一条新消息、轮末再落一条，于是一轮"边说边做"在时间线上散成 N 条回复。
   * 现在同 id 原地更新：`reply.id` 首次落库后不变，`reply.parts` 按真实顺序追加。
   * **随轮更新（而不是攒到轮末一次性落库）是刻意的**：轮中途被 STOP / 崩掉 / 服务重启时，
   * 已经说出来的话已经在库里，不会整轮蒸发 —— 那正是旧写法顺带承担、不能丢的那件事。
   */
  reply: { id: string; parts: ReplyPart[]; attachments: AttachmentRef[]; first: boolean; createdAt: number };
  deltaBuf: string;
  deltaTimer: NodeJS.Timeout | null;
  lastMessageAt: number;
  idleWaiters: Array<() => void>;
  /** 此刻**卡在 runExclusive 等锁**的调用方数量（引擎 @ / Auto-Run 阶段 / review 按钮）。
   *  >0 → 每个广播出去的 TurnState 都盖 `queued: true`，客户端据此点亮三点（bugfind #1
   *  治本：等锁段此前零广播）。用计数而非布尔——多个调用方可以同时挂在 idleWaiters 上，
   *  先离场的那个不能把还在等的人的灯灭掉。 */
  queueWaiters: number;
  /** 轮外（out-of-turn）序列累计的助手原始文本——onOutOfTurnEnd 时上报续跑判定后清空。
   *  turn 交错（sendMessage 归零 outOfTurnActive、end 不触发）的残留由下一次
   *  onOutOfTurnStart 清场，绝不带着旧尾巴跨序列。 */
  pushTail: string;
  /** 本 stream 最近真正起过的引擎轮的协议来源。轮外序列没有自己的 turn——它归属于
   *  前面那个起了后台任务的轮；plan drive 是 chat mention 专属协议（prompts.ts DEVELOP
   *  playbook），Auto-Run/review/phase 校正等 runExclusive 调用方的轮外收尾带
   *  PLAN_CONTINUE 不得触发续跑（review#1 major @ dd97acd）。默认 other = fail-closed。 */
  lastTurnOrigin: "engine-chat" | "other";
  /**
   * **最近真正跑过的那一轮的 turnId**（grade#1 R3）。轮外（out-of-turn）self-turn 在飞时
   * `s.turn.turnId` 已经被收尾清成 idle，而关停清单里那一行仍然要说得出"这是谁的活" ——
   * 归属口径不是新发明的：`onOutOfTurnEnd` 早就写着「轮外序列属于它前面最近真正跑过的那一轮」，
   * 这里只是把那句话需要的事实存下来。缺了它，关停行会写出 `turnId: null` ——
   * 正是本 item 要消灭的那种无归因。
   */
  lastTurnId: string | null;
  /** 本轮输出的 Chat 标签页（多标签页，2026-08-30）。runExclusive 起轮时定
   *  （聊天引擎轮 = 触发消息所在页；其余轮 = resolveTaskRoom 的任务页），轮收尾清 null。
   *  publishReply / persistMessage / delta / tooluse / ask 行全都从这一格取——单点定值，
   *  一轮之内绝不换页。 */
  turnRoom: string | null;
}

export interface SessionDeps {
  cfg: StudioConfig;
  db: StudioDb;
  /** 2026-10-23 · relay Notify 通道：席位 env `GENKIAI_NOTIFY_URL`；null = 没接 relay。 */
  notifyUrl?: string | null;
  broadcast: (projectId: string, frame: S2C) => void;
  /** busy/badge 变化时刷新左侧项目列表 */
  broadcastProjects: () => void;
  /** AUDIT 3de86202 #1 · 切换期准入闸（`HostDrainGate.closed`）：闸关 ⇒ runExclusive / compactContext 抛 HostDrainingError。缺席 = 闸恒开。 */
  hostDraining?: () => boolean;
  /** R8-CQ-2 · 项目此刻还在且没在被删（studio.ts：`registry.get(id) !== null && !registry.isDeleting(id)`）：false ⇒ runExclusive /
   *  compactContext 抛 InterruptedError，不起轮、不懒建状态。缺席（存量夹具）= 恒在。 */
  projectLive?: (projectId: string) => boolean;
  /** 工具调用实时帧（时间线底部单行滚动位；hub.broadcastToolUse——顺带在 hub 记快照态）。
   *  可选：存量夹具直构不带它。 */
  toolUse?: (projectId: string, turnId: string, name: string, summary: string, room?: string, sub?: boolean, msgId?: string) => void;
  /** 插话切段时那次工具调用还在跑 ⇒ 滚动位跟到新段（hub.retargetLiveTool）。可选：存量夹具直构不带它。 */
  toolRetarget?: (projectId: string, turnId: string, fromMsgId: string, toMsgId: string) => void;
  /** 多 Chat 标签页：非 mention 引擎轮（Auto-Run / phase 校正 / review …）的任务页解析
   *  （hub.chatTabs.resolveTaskRoom——找未接手的页，没有就新开）。缺席（冒烟直构）⇒
   *  一切输出落默认页，行为与改动前逐字一致。 */
  resolveTaskRoom?: (projectId: string) => string;
  /** 消息落进某页前的存在性兜底（hub.chatTabs.ensureOpen）：引擎席直写 db 不过 hub 的
   *  persist 口，关闭页自动重开的账要自己记。 */
  ensureRoom?: (projectId: string, room: string) => void;
  /** 此刻打开中的全部 Chat 标签页（hub.chatTabs.listOpen 的 id 投影）。
   *  设置类通告（applySettingsChange）要**每页都发一份**（Meng 2026-09-01）——它说的是
   *  项目级会话状态，与任何一页的对话无关，只落一页会让在别的页上的人看不见。
   *  缺席（冒烟直构）⇒ 回落单条、行为与改动前逐字一致。 */
  openRooms?: (projectId: string) => string[];
  /** 对话席此刻的输出页（hub.chatSeatRoomOf）：externalTurn（对话席占道段）的 turn 帧
   *  归它的页——那不是引擎轮，turnRoom 说不出它在哪（二调）。缺席 ⇒ 不盖 room。 */
  chatSeatRoomOf?: (projectId: string) => string;
  /** 轮收尾 ⇒ hub 清掉属于这一轮的滚动位（快照不再补显）。 */
  toolTurnEnded?: (projectId: string, turnId: string) => void;
  /** 项目阶段状态（PhaseManager.stateOf）——决定 system prompt 注入哪份 playbook */
  phaseStateOf: (record: ProjectRecord) => PhaseState;
  /** 轮外序列终结（后台任务完成后 CLI 自发收尾等）：上报本序列累计的助手可见文本。
   *  plan-drive 据此补做 PLAN_CONTINUE 续跑判定——轮外通道此前只落时间线、不进协议
   *  状态机，任务收尾标记发了没人听，续跑链静默断（2026-07-20 bugfind #1 根因）。 */
  onOutOfTurnSettled?: (record: ProjectRecord, tail: string, turnId: string | null) => void;
  /** init 帧报出 MCP 缺席时（被 config 跳过 / 起不来 / CLI 没提它）。
   *  聊天播报由本模块自己做；这条是给编排器把它记进当前 item 的 runLog。 */
  onMcpProblems?: (record: ProjectRecord, problems: readonly McpProblem[]) => void;
  /** 2026-09-17 · 共享域：全部项目清单（studio.ts 传 `() => registry.list()`）—— `domainSeatContext` 据此定成员 / 兄弟 /
   *  非成员 deny。可选只为存量夹具：缺席 ⇒ 空清单 ⇒ 空上下文（不挂、不注入、不写 settings），warn 一次。 */
  allProjects?: () => Array<{ id: string; path: string; isMain: boolean }>;
  /** T186 · 这个项目此刻跑在编排的哪个相位（`AutoRunOrchestrator.runStateOf().phase`）。
   *  只进**退出行**：外部信号杀掉长活 CLI 时，那一行要能一句话答完「哪个项目、哪一轮、
   *  哪个相位」。可选：存量夹具直构不带它（相位那一格如实缺席，不编）。 */
  autoRunPhaseOf?: (projectId: string) => string | null;
  /** 「已接单」灯的第二事实源（B22）：mention 路由还有排队/持有的 @（hasQueued）。
   *  第一事实源 queueWaiters 只数**引擎锁的等待者**——B22 之后 Auto-Run 运行态期间
   *  drain 不再挂锁 waiter（挂了就是阶段间隙插队的根因），灯改由这里保持亮着。 */
  externalQueued?: (projectId: string) => boolean;
  /** 2026-09-10 · Codex 插件安装的宿主确认通道（studio.ts 装配；缺席 ⇒ codex 席对 tool_suggestion 照旧 cancel）。 */
  codexPluginHost?: CodexPluginInstallHost;
}

export class ProjectSessionManager {
  private states = new Map<string, ProjState>();
  /** 每项目当前引擎 CLI 进程的 nonce（见 rotateEngineKey）——只活在内存里，重启即全部作废。 */
  private engineKeys = new Map<string, string>();
  private engineWorkflows = new Map<string, readonly ChatWorkflow[]>();
  /** 进程关停中：拒绝一切新 turn（防 shutdown 途中重新 spawn detached CLI）。 */
  private shuttingDown = false;
  /** 引擎锁（null = 开着；字符串 = 锁的原因）：拒绝一切新 turn（旧引擎生死未卜 / 链路要被换掉，新轮 = 双引擎写仓库 / 死在换链路上）。
   *  studio.ts 在开机、链路（重）连、接入端推包期间上锁；对账做完就解（不再要求重启）。 */
  private engineLock: string | null = null;
  /** 2026-09-17 · 共享域：`deps.allProjects` 缺席只 warn 一次（存量夹具直构不带它） */
  private warnedNoAllProjects = false;

  constructor(private deps: SessionDeps) {}

  setEngineLocked(locked: boolean, reason?: string): void {
    this.engineLock = locked ? reason || ENGINE_LOCK_UNKNOWN_REASON : null;
  }
  isEngineLocked(): boolean {
    return this.engineLock !== null;
  }
  /** 锁着的原因（给用户看的那一句由 `engineLockedUserText` 拼）；没锁 ⇒ null。 */
  engineLockReason(): string | null {
    return this.engineLock;
  }
  /** AUDIT 3de86202 #1 · 切换期准入闸此刻是否关着（http review 端点等直呼方在起轮前给友好回执用；底层 runExclusive 同判兜底）。 */
  hostDraining(): boolean {
    return this.deps.hostDraining?.() ?? false;
  }

  /**
   * signal 受理时的关机账。会话数按 shutdown() 真正会调用 cancel 的 stream；未完成 turn
   * 按引擎自己的 busy/out-of-turn 事实计，排除由 ChatAssistant 持有的 external lane，
   * 后者由助手自己的运行态记账，避免同一 turn 双算。
   */
  shutdownWorkload(): ShutdownWorkload {
    let cancelledSessions = 0;
    const unfinishedTurns: UnfinishedTurn[] = [];
    const keep = agentOutlivesStudio(); // 1-3：外面托管的接入端上，引擎席的会话收摊时不取消（见 shutdown）
    for (const s of this.states.values()) {
      if (s.stream && !keep) cancelledSessions += 1;
      // T160 · 判据与从前逐字相同，只是记的不再是"又一轮"而是**这一轮是谁**。
      // grade#1 R3 · 两种在飞形态要分开说：
      //  · 前台轮在跑 ⇒ turnId 就是 `s.turn.turnId`；
      //  · **只有轮外 self-turn 在飞**（前台已收尾、`s.turn` 已清成 idle）⇒ 那一行从前会写出
      //    `turnId: null`，正是本 item 要消灭的无归因。归属口径不新发明：`onOutOfTurnEnd`
      //    早就写着「轮外序列属于它前面最近真正跑过的那一轮」，取 `s.lastTurnId` 即可；
      //    同时挂一位 `outOfTurn`，免得这一行被读成"那一轮本身没跑完"（它跑完了，
      //    没跑完的是它带出来的 self-turn）。
      const foreground = s.busy && !s.externalTurn;
      if (foreground || (s.stream?.outOfTurnInFlight ?? false)) {
        const turnId = foreground ? (s.turn.turnId ?? s.lastTurnId) : s.lastTurnId;
        unfinishedTurns.push({ seat: "engine", projectId: s.record.id, turnId: turnId ?? null, ...(foreground ? {} : { outOfTurn: true }) });
      }
    }
    return { cancelledSessions, unfinishedTurns };
  }

  private providerForModel(model: string): EngineProvider {
    return providerForModel(model);
  }

  /** 2026-09-17 · 共享域上下文（domains/seat.ts 一处算，三席同用）。主项目入域只拿域目录，没入域 ⇒ 空上下文；
   *  `allProjects` 缺席（存量夹具）⇒ 空清单 ⇒ helper 找不到自己 ⇒ 空上下文，只 warn 一次不刷屏。 */
  private domainContextFor(record: ProjectRecord, enforceable: boolean): Promise<DomainSeatContext> {
    const allProjects = this.deps.allProjects;
    if (!allProjects && !record.isMain && !this.warnedNoAllProjects) {
      this.warnedNoAllProjects = true;
      log.warn("shared domains: deps.allProjects missing — engine seat runs without domain mounts", { projectId: record.id });
    }
    return domainSeatContext({ cfg: this.deps.cfg, db: this.deps.db, allProjects: allProjects ?? (() => []) }, record.id, { enforceable });
  }

  private selectedEngine(record: ProjectRecord): { model: string; provider: EngineProvider } {
    const meta = this.deps.db.getProjectMeta(record.id);
    const usePlan = this.isPlanWindow(record);
    const model = usePlan ? (meta.designModel ?? this.deps.cfg.planModel) : (meta.model ?? this.deps.cfg.model);
    return { model, provider: this.providerForModel(model) };
  }

  /** 正在跑的旧 provider 仍是当前真实状态；空闲后才展示刚切换的新 provider。 */
  private effectiveProvider(record: ProjectRecord, s?: ProjState): EngineProvider {
    return s?.busy && s.streamProvider ? s.streamProvider : this.selectedEngine(record).provider;
  }

  private stateOf(record: ProjectRecord): ProjState {
    let s = this.states.get(record.id);
    if (!s) {
      const provider = this.selectedEngine(record).provider;
      s = {
        record,
        stream: null,
        openEngineAsks: 0,
        busy: false,
        turn: { activity: "idle" },
        turnBeganAt: 0,
        turnSeq: 0,
        bgTasks: new Map(),
        // 记录审计的点名落 kv（见 noteRecordAudit）：重启不丢；「代码改了没动文档」那条只在内存
        pendingDocReminder: this.deps.db.kvGet(`engine-record-note:${record.id}`) ?? null,
        // 从 kv 复原：重启之后 CLI 会话仍会被 --resume 回那个被截断的 transcript，
        // 标记必须跟着活过来（见 setInterruptNote）
        pendingInterruptNote: this.deps.db.kvGet(`pending-interrupt:${record.id}`) ?? null,
        replayHistoryPending: false,
        interruptCause: "user",
        askAttribution: { origin: "engine" },
        mailBinding: null,
        externalTurn: false,
        externalRoom: null,
        interruptRequested: false,
        resetStreamAfterTurn: false,
        compactTurn: false,
        streamKind: null,
        streamProvider: null,
        ctxProvider: provider,
        ctx: this.hydrateCtx(record.id, provider),
        turnRawText: "",
        anomalyEvidence: new AnomalyTurnEvidence(),
        turnText: "",
        persistedTextLen: 0,
        controlGate: null,
        segmentDeliveries: [],
        reply: { id: newId("m"), parts: [], attachments: [], first: true, createdAt: 0 },
        deltaBuf: "",
        deltaTimer: null,
        lastMessageAt: 0,
        idleWaiters: [],
        queueWaiters: 0,
        pushTail: "",
        lastTurnOrigin: "other",
        lastTurnId: null,
        turnRoom: null,
      };
      this.states.set(record.id, s);
    }
    return s;
  }

  // ── 对外状态（snapshot 用） ─────────────────────────────────────────────

  turnStateOf(projectId: string): TurnState {
    return this.states.get(projectId)?.turn ?? { activity: "idle" };
  }
  bgTasksOf(projectId: string): BgTask[] {
    return [...(this.states.get(projectId)?.bgTasks.values() ?? [])];
  }
  /** 引擎道占用 = 前台轮在跑 或 轮外 self-turn 在途。单一口径供 isBusy / 等锁 /
   *  interrupt / compact / phase·settings·NewChat reset / settleIdle 全站复用——轮外
   *  在途时任何"按空闲处理"的分支都会掐活流或让迟到事件混进新轮（review#1/#2 major）。 */
  private occupied(s: ProjState): boolean {
    return s.busy || (s.stream?.outOfTurnInFlight ?? false);
  }

  /** 多 Chat 标签页：**在途**引擎轮（含轮外 self-turn）正往哪一页输出；空闲 = null。
   *  「AI 正在写的页不能关」与 ask 行归页都问这里。externalTurn（对话席占道段）不算——
   *  那不是引擎轮，它的输出归对话席自己的页。 */
  currentTurnRoomOf = (projectId: string): string | null => {
    const s = this.states.get(projectId);
    if (!s || s.externalTurn) return null;
    return this.occupied(s) ? s.turnRoom : null;
  };

  /** 2026-10-26 · 引擎道此刻那一轮的 turn 帧落在哪一页（`setTurn` 盖的章：引擎轮 = turnRoom、外部占道段 = 占道方自报的页 / 对话席锚定页、
   *  缺省主对话）；道空闲 ⇒ null。ws-hub 的 chat.interrupt 按它判「这一页的停止键停的是不是引擎道上的轮」。 */
  laneTurnRoomOf = (projectId: string): string | null => {
    const s = this.states.get(projectId);
    if (!s || !this.occupied(s)) return null;
    return s.turn.room ?? DEFAULT_CHAT_ROOM;
  };

  /** T313 · 此刻占着本项目引擎道的那一轮（lane-block.ts）：外部独占段 ⇒ 占道方自报的席位 / turnId / 等卡；引擎轮 ⇒ turnId、来源与
   *  `openEngineAsks`；compact ⇒ `compact:true`；只剩轮外 self-turn ⇒ `outOfTurn`。道空闲 ⇒ null。 */
  laneHolderOf(projectId: string): LaneHolder | null {
    const s = this.states.get(projectId);
    if (!s || !this.occupied(s)) return null;
    const now = Date.now();
    if (s.externalTurn) {
      const hold = s.externalHold;
      return { ...(hold?.holder?.() ?? {}), heldMs: hold ? now - hold.since : null };
    }
    // 占了多久按这一段自己的起点（`turn.startedAt`，每次起轮 / 接回 / compact 都重置，轮内的 setTurn 都保留它）：
    // `turnBeganAt` 只在引擎轮起轮时写，compact 不动它，拿它算会报成上一轮引擎轮的时长（review#1）
    const heldMs = s.turn.startedAt ? now - s.turn.startedAt : null;
    // compact（Free up memory）不改 askAttribution：那一格还是上一轮的来源，不报；它也不问卡
    if (s.busy && s.compactTurn) return { seat: "engine", turnId: s.turn.turnId ?? null, compact: true, heldMs, askWaiting: false };
    if (s.busy) return { seat: "engine", turnId: s.turn.turnId ?? null, origin: s.askAttribution.origin, heldMs, askWaiting: s.openEngineAsks > 0 };
    return { seat: "engine", turnId: s.lastTurnId ?? null, outOfTurn: true };
  }

  isBusy(projectId: string): boolean {
    // 轮外（out-of-turn）self-turn 在途也算忙：它参与引擎串行化（新前台轮等它终结，
    // 否则旧 self-turn 剩余事件会归进新轮——review#1 major @ 124ba65）。tryHold 的
    // canStartNow / 助手 engineFree / review·compact 忙碌守卫经此口径自动收口。
    const s = this.states.get(projectId);
    return s ? this.occupied(s) : false;
  }
  /** 此刻引擎席那一轮的来源身份（没有轮 = 兜底 `engine`，注册路径另有活轮门卫）。 */
  askAttributionOf(projectId: string): AskAttribution & { turnRef?: AskTurnRef } {
    // `browserFor` 只进云浏览器准入（engineBrowserTurn），不随卡面归属出去
    const s = this.states.get(projectId);
    const { browserFor: _browserFor, ...attribution } = s?.askAttribution ?? { origin: "engine" as const };
    // T318 B4 · 有轮在跑 ⇒ 卡记在这一轮名下（终态行带 turnId），作答记进这只进程的账（收尾行 `asks`），记下了的短卡 `ask answered` 降 debug
    const turnId = s && s.turn.activity !== "idle" ? (s.turn.turnId ?? null) : null;
    const tally = s?.streamAskTally;
    // T328 · runExclusive 那一轮自己的答卡账（卡登记时捕获，答在轮末之后也记进它登记时那一轮）
    const turnAsks = s?.turnAsks ?? null;
    if (!turnId || (!tally && !turnAsks)) return attribution;
    return {
      ...attribution,
      turnRef: {
        turnId,
        noteAnswered: (facts: AskAnswerFacts) => {
          turnAsks?.push({ ...facts });
          return tally ? tally.note(facts) : false;
        },
      },
    };
  }

  /**
   * 2026-09-16（Ethan 拍板：非 MAINTAIN 阶段的聊天轮也要能「并进这一轮，AI 在同一条回复里一起答」）——
   * **聊天起的前台引擎轮**此刻能否收一条轮内追加。这里只答**传输层三态**：真·引擎轮在跑（外部占道 / compact /
   * 已请求中断不算）、就是调用方手里那一轮（turnId 对得上，防迟到的并入落进下一轮）、最近起的轮来源是聊天
   * （`lastTurnOrigin`，Auto-Run / review / gate 对账起的轮一律 `other`）、流活着且轮在途且有追加门。
   * **什么时候该并**（只并聊天起的前台轮与它带起的前台 plan 续航轮；Auto-Run 运行态 / FIFO 前有持有 / cron / 轮外续跑链一律持有）
   * 是 `EngineChatRouter.canAbsorb` 的事 —— 两层各守一半，别在这里再抄一份路由判据。
   */
  canAppendToTurn(projectId: string, turnId: string): boolean {
    const s = this.states.get(projectId);
    if (!s || !s.busy || s.externalTurn || s.compactTurn || s.interruptRequested) return false;
    if (s.turn.activity === "idle" || s.turn.turnId !== turnId) return false;
    if (s.lastTurnOrigin !== "engine-chat") return false;
    const st = s.stream;
    if (!st?.isAlive || !st.hasInflightTurn) return false;
    return typeof st.appendToCurrentTurnAsync === "function" || typeof st.appendToCurrentTurn === "function";
  }

  /** 轮内追加投递（与 `canAppendToTurn` 同一判据）：claude / mock 形态同步回 true/false（stdin 写帧成败）；
   *  Codex 形态回 `turn/steer` 回执的 Promise —— true 确认送达 / false 明确拒绝（调用方排下一轮）/
   *  "unknown" 无法确认（调用方保留原消息并提示核对，不自动重投）。
   *  `beforeAsyncDispatch`（audit @ bee29386 F1）：**只在异步（Codex）形态、且在 `turn/steer` 写进子进程之前**调一次 ——
   *  `appendToCurrentTurnAsync` 到第一个 await 前就同步 `stdin.write` 了，调用方要落的耐久标记必须赶在这之前，
   *  否则宿主在「写出请求 → 落标记」之间被杀，重启后无标记可认、消息会被重投。同步形态不调（不该留标记）。 */
  appendToTurn(projectId: string, turnId: string, text: string, beforeAsyncDispatch?: () => void): boolean | Promise<boolean | "unknown"> {
    if (!this.canAppendToTurn(projectId, turnId)) return false;
    const st = this.states.get(projectId)!.stream!;
    if (st.appendToCurrentTurnAsync) {
      beforeAsyncDispatch?.();
      return st.appendToCurrentTurnAsync(text);
    }
    return st.appendToCurrentTurn?.(text) ?? false;
  }

  /** B41 · 宿主腿：引擎席的 hub ask/gate 卡 open/close → 引擎流的人等豁免（镜像 codex 的
   *  chatTurns 接线；cron ask 活 71min 靠的就是这条腿，引擎席此前完全没接）。
   *  计数按项目：同轮多卡并存时任一在场即豁免；流不在/不支持时静默无害（mock 引擎）。 */
  engineAskOpened(projectId: string): void {
    const s = this.states.get(projectId);
    if (!s) return;
    s.openEngineAsks += 1;
    s.turnAskWait?.opened(); // T328 · runExclusive 这一轮的等卡计时
    s.stream?.setExternalAskWaiting?.(true);
  }

  engineAskClosed(projectId: string): void {
    const s = this.states.get(projectId);
    if (!s) return;
    s.openEngineAsks = Math.max(0, s.openEngineAsks - 1);
    s.turnAskWait?.closed();
    if (s.openEngineAsks === 0) s.stream?.setExternalAskWaiting?.(false);
  }
  sessionInfoOf(projectId: string, record?: ProjectRecord): SessionInfo {
    const s = this.states.get(projectId);
    const resolvedRecord = record ?? s?.record;
    const meta = this.deps.db.getProjectMeta(projectId);
    const model = meta.model ?? this.deps.cfg.model;
    const provider = resolvedRecord ? this.effectiveProvider(resolvedRecord, s) : this.providerForModel(model);
    const sid = this.sessionIdForProvider(projectId, provider);
    return {
      hasSession: !!sid,
      sessionId: sid ?? undefined,
      model,
      // audit @ 2deeb563 F0 · effort 按**活目录**归一（currentCatalog：出厂 ⊕ Space 覆写 ⊕ 自建端点）—— 省略第三参就退回出厂目录，
      // 自建模型查不到 ⇒ 实例默认原样透传（名单只列 low 也端出 high）；管理员裁掉的档位也照样放行。引擎轮实参同口径。
      effort: effortForModel(model, resolveClaudeEffort(meta.effort ?? this.deps.cfg.effort), currentCatalog()),
      // 2026-09-09 · 规划（DESIGN）模型：项目级覆写 ?? 全局默认 —— 端出的是**生效值**（与 model / effort 同口径）
      planModel: meta.designModel ?? this.deps.cfg.planModel,
      planEffort: effortForModel(meta.designModel ?? this.deps.cfg.planModel, resolveClaudeEffort(meta.designEffort ?? this.deps.cfg.planEffort), currentCatalog()),
      // 休眠字段（2026-10-13 Chat 并入 Dev）：没有席位读它，新面板也不显示；为旧客户端保留
      chatModel: meta.chatModel ?? this.deps.cfg.chatModel,
      chatEffort: effortForModel(meta.chatModel ?? this.deps.cfg.chatModel, resolveClaudeEffort(meta.chatEffort ?? this.deps.cfg.chatEffort), currentCatalog()),
      reviewModel: reviewSettings(meta, this.deps.cfg).model,
      reviewEffort: reviewSettings(meta, this.deps.cfg).effort,
    };
  }

  // ── 规划模型窗口（整个 DESIGN 阶段；Gate C 批准进 DEVELOP 才交还 Dev 模型）──

  /** 2026-07 起：DESIGN 全程（Discovery/Gate A 起，含回拨回来的再设计与文档校正轮）
   *  都由规划模型驱动 —— 设计产物事关全局，统一由最强模型把关。
   *  仍然收紧的外溢面：C 批准后 / MAINTAIN 迷你环（直请 Gate C 不切阶段）不占用 Fable。 */
  private isPlanWindow(record: ProjectRecord): boolean {
    if (record.isMain) return false;
    return this.deps.phaseStateOf(record).phase === "design";
  }

  broadcastSession(projectId: string, record?: ProjectRecord): void {
    this.deps.broadcast(projectId, { t: "session", projectId, session: this.sessionInfoOf(projectId, record) });
  }

  // ── 上下文占用（CLI 真实数字）────────────────────────────────────────────

  /** 键只分引擎不分账号；记下 id 的账号在兄弟键 `cli-session-origin:<provider>:<projectId>` 里（T295，见 resume-origin.ts）——
   *  ensureStream 据它在切号后不传 `--resume`，自愈 WARN 据它报账号与 age。 */
  private sessionIdForProvider(projectId: string, provider: EngineProvider): string | null {
    const activeProvider = this.deps.db.kvGet(`cli-provider:${projectId}`);
    const legacy = this.deps.db.kvGet(`cli-session:${projectId}`);
    if (!activeProvider && legacy && !this.deps.db.kvGet(`cli-session:claude:${projectId}`)) {
      this.deps.db.kvSet(`cli-session:claude:${projectId}`, legacy);
    }
    return this.deps.db.kvGet(`cli-session:${provider}:${projectId}`)
      ?? (provider === "claude" && (!activeProvider || activeProvider === "claude") ? legacy : null);
  }

  /** T295 · `id` 的来处（兄弟键与 id 对不上 / 没有 ⇒ null）。 */
  private resumeOriginOf(projectId: string, provider: EngineProvider, id: string | null | undefined): ResumeOrigin | null {
    return id ? readResumeOrigin(this.deps.db.kvGet(`cli-session-origin:${provider}:${projectId}`), id) : null;
  }

  private saveResumeOrigin(projectId: string, provider: EngineProvider, id: string, home: ResumeHome): void {
    this.deps.db.kvSet(`cli-session-origin:${provider}:${projectId}`, encodeResumeOrigin(id, home));
  }

  /** T295 · 一轮跑完 = 这个 id 在这个家里还活着：刷新来处的时刻（失败行的 resumeAgeMs 量的是「多久没确认过」，不是进程起了多久）。
   *  接回的轮同样算（家取账里记的那一份；账上没有 ⇒ 不刷）。 */
  private confirmResumeOrigin(s: ProjState, projectId: string, stream: EngineSession): void {
    const liveSid = stream.getSessionId();
    if (liveSid && s.streamHome && s.streamProvider && this.deps.db.kvGet(`cli-session:${s.streamProvider}:${projectId}`) === liveSid) {
      this.saveResumeOrigin(projectId, s.streamProvider, liveSid, s.streamHome);
    }
  }

  private migrateLegacyCtx(projectId: string): void {
    const raw = this.deps.db.kvGet(`ctx:${projectId}`);
    if (!raw) return;
    let provider: EngineProvider = "claude";
    try {
      const parsed = JSON.parse(raw) as Partial<CtxState>;
      if (typeof parsed.model === "string") provider = this.providerForModel(parsed.model);
      else provider = this.adoptedProvider(this.deps.db.kvGet(`cli-provider:${projectId}`));
    } catch {
      /* 损坏旧值不迁移，由 hydrate 返回空状态 */
      return;
    }
    const key = ctxKvKey(provider, projectId);
    if (!this.deps.db.kvGet(key)) this.deps.db.kvSet(key, raw);
  }

  private hydrateCtx(projectId: string, provider: EngineProvider): CtxState {
    this.migrateLegacyCtx(projectId);
    const raw = this.deps.db.kvGet(ctxKvKey(provider, projectId));
    if (!raw) return EMPTY_CTX_STATE();
    try {
      const p = JSON.parse(raw) as Partial<CtxState>;
      return {
        usedTokens: typeof p.usedTokens === "number" ? p.usedTokens : null,
        windowTokens: typeof p.windowTokens === "number" ? p.windowTokens : null,
        model: typeof p.model === "string" ? p.model : null,
        updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : null,
        lastCompact: p.lastCompact ?? null,
        lastOkCompactAt: okCompactAtOf(p) || null,
        compacting: false,
      };
    } catch {
      return EMPTY_CTX_STATE();
    }
  }

  private persistCtx(s: ProjState): void {
    this.persistCtxValue(s.record.id, s.ctxProvider, s.ctx);
  }

  private persistCtxValue(projectId: string, provider: EngineProvider, ctx: CtxState): void {
    // 成功 compact 的水位在唯一的落盘出口前推：`lastCompact` 的三处写入（compactContext 的 catch、
    // onCompactStatus、onCompactBoundary）不必各自记得，失败那次覆盖 `lastCompact` 也带不走它。
    ctx.lastOkCompactAt = okCompactAtOf(ctx) || null;
    const { compacting: _drop, ...persistable } = ctx;
    this.deps.db.kvSet(ctxKvKey(provider, projectId), JSON.stringify(persistable));
  }

  private switchCtxProvider(s: ProjState, provider: EngineProvider): boolean {
    if (s.ctxProvider === provider) return false;
    s.ctxProvider = provider;
    s.ctx = this.hydrateCtx(s.record.id, provider);
    return true;
  }

  /** provider 闭包的迟到事件只更新自己的槽；仅当前展示 provider 才刷新 s.ctx/UI。 */
  private updateProviderCtx(s: ProjState, provider: EngineProvider, update: (ctx: CtxState) => void): void {
    const ctx = s.ctxProvider === provider ? s.ctx : this.hydrateCtx(s.record.id, provider);
    update(ctx);
    this.persistCtxValue(s.record.id, provider, ctx);
    if (this.effectiveProvider(s.record, s) !== provider) return;
    s.ctxProvider = provider;
    s.ctx = ctx;
    this.broadcastCtx(s);
  }

  /** snapshot / ctx 帧共用的装配（percent 由两个真实数相除）。 */
  ctxInfoOf(record: ProjectRecord): ContextInfo {
    const s = this.stateOf(record);
    this.switchCtxProvider(s, this.effectiveProvider(record, s));
    const c = s.ctx;
    const percent =
      c.usedTokens !== null && c.windowTokens !== null && c.windowTokens > 0
        ? Math.min(100, Math.round((c.usedTokens / c.windowTokens) * 100))
        : null;
    return {
      usedTokens: c.usedTokens,
      windowTokens: c.windowTokens,
      percent,
      compacting: c.compacting,
      updatedAt: c.updatedAt,
      lastCompact: c.lastCompact,
    };
  }

  private broadcastCtx(s: ProjState): void {
    this.deps.broadcast(s.record.id, { t: "ctx", projectId: s.record.id, ctx: this.ctxInfoOf(s.record) });
  }

  /** 阶段变更后换 prompt/模型：废旧流、下轮以新阶段 playbook 重建（--resume 保上下文）。
   *  轮进行中则挂起到轮末（settleIdle 的 resetStreamAfterTurn 路径）。 */
  applyPhaseChange(record: ProjectRecord): void {
    const s = this.states.get(record.id);
    if (s) {
      // 轮外 self-turn 在途同走 defer：直接 cancel 会掐断活序列（review#2 major②）；
      // resetStreamAfterTurn 由轮外收尾的 settleIdle 兑现，与轮末路径同一机制
      if (this.occupied(s)) {
        s.resetStreamAfterTurn = true;
        s.resetStreamCause = "phase_change";
      } else {
        const stream = s.stream;
        s.stream = null;
        if (stream) void stream.cancel(0, "phase_change");
        s.streamKind = null;
        s.streamProvider = null;
        if (this.switchCtxProvider(s, this.selectedEngine(record).provider)) this.broadcastCtx(s);
      }
    }
    this.broadcastSession(record.id, record); // Design 行即时刷新
  }

  /** 项目模型 / Effort 改动后废弃旧 CLI 进程；Claude/Codex 各自保留可续聊上下文。
   *  `notice` = 聊天里给人看的那一句（http 按差异现拼，`describeSettingsChange`）：只说换了什么，
   *  会话怎么续接是实现细节，不进通告（Ethan 2026-09-20）。 */
  applySettingsChange(record: ProjectRecord, notice = "Model settings updated."): void {
    const s = this.states.get(record.id);
    if (!s) return this.announceSettingsChange(record, notice);
    if (this.occupied(s)) {
      // 含轮外 self-turn 在途（review#2 major②）：defer 到序列终结的 settleIdle 兑现
      s.resetStreamAfterTurn = true;
      s.resetStreamCause = "engine_switch";
      return this.announceSettingsChange(record, `${notice} Takes effect after the current turn.`);
    }
    s.resetStreamAfterTurn = false;
    s.resetStreamCause = undefined;
    const stream = s.stream;
    s.stream = null;
    if (stream) void stream.cancel(0, "engine_switch");
    s.streamKind = null;
    s.streamProvider = null;
    if (this.switchCtxProvider(s, this.selectedEngine(record).provider)) this.broadcastCtx(s);
    this.announceSettingsChange(record, notice);
  }

  /** 设置通告本体（每个打开的页各一份）+ 会话帧刷新。只由 applySettingsChange 调：对话席不靠它换模型，
   *  每轮比对 Dev 模型 / effort 自己续接重建（2026-10-13 Chat 并入 Dev；只动休眠的 Chat 字段时 http 不发通告）。 */
  announceSettingsChange(record: ProjectRecord, notice: string): void {
    this.persistSystemAllTabs(record.id, notice, { tone: "info", icon: "refresh" });
    this.broadcastSession(record.id, record);
  }

  /** New Chat（2026-07-09）：整段对话重开 —— 废活流、清 --resume 会话 id、清上下文
   *  占用/compact 记账（与 applySettingsChange 的"保上下文"相反：这里就是要丢上下文）。
   *  busy 时不动，返回 false（调用方回 engine_busy）。 */
  newConversation(record: ProjectRecord): boolean {
    const s = this.states.get(record.id);
    if (s && this.occupied(s)) return false; // 轮外 self-turn 在途同拒（engine_busy 回执）
    if (s) {
      s.resetStreamAfterTurn = false;
      s.resetStreamCause = undefined;
      s.streamKind = null;
      s.streamProvider = null;
      s.ctxProvider = this.selectedEngine(record).provider;
      const stream = s.stream;
      s.stream = null;
      if (stream) void stream.cancel(0, "new_conversation");
      s.ctx = EMPTY_CTX_STATE();
      // 待发的「用户打断了上一轮」说明**跟着旧会话一起作废**：它解释的是旧 transcript 里
      // 那处截断，而 New Chat 把整个 CLI 会话丢掉了 —— 留着的话，全新对话的第一条 prompt
      // 会对着一段空历史声称"你上一轮被用户打断了"，那是句没有指涉的话。
      // 与 handleChatNew 里"静默持有的旧指令不清就会滞留 kv、之后在全新对话里被播放"
      // （2026-07-18 review）是同一族；kv 那半在下面无条件删（此刻可能还没有内存态）。
      s.pendingInterruptNote = null;
    }
    this.deps.db.kvDel(`pending-interrupt:${record.id}`);
    this.deps.db.kvDel(`cli-session:${record.id}`);
    // audit @ 2deeb563 F1 · provider 复合键按 shared `MODEL_PROVIDERS` 穷举（claude / codex / custom；db.ts 的
    // deleteProjectData 走同一张表）—— 从前手写两家，自建模型的 cli-session / ctx 漏清 ⇒ New Chat 后再开流
    // `--resume` 到已丢弃的会话。
    for (const p of MODEL_PROVIDERS) {
      this.deps.db.kvDel(`cli-session:${p}:${record.id}`);
      this.deps.db.kvDel(`cli-session-origin:${p}:${record.id}`);
    }
    // New Chat = 用户主动要白板：历史回放的准入标记一并清掉（截点之后本来也没有
    // 可回放的对话，这里清是让语义完整 —— "曾有过会话"随整个会话史一起归零）。
    this.deps.db.kvDel(`cli-session-ever:${record.id}`);
    this.deps.db.kvDel(`cli-provider:${record.id}`);
    this.deps.db.kvDel(`ctx:${record.id}`);
    for (const p of MODEL_PROVIDERS) this.deps.db.kvDel(ctxKvKey(p, record.id));
    this.broadcastSession(record.id, record);
    return true;
  }

  /** 编排器放行条件：无在跑轮。 */
  private wakeIdleWaiters(s: ProjState): void {
    if (s.busy) return;
    const waiters = s.idleWaiters.splice(0, s.idleWaiters.length);
    for (const w of waiters) w();
  }

  /** 编排器专用（引擎唯一常规入口）：等会话空闲后独占跑一轮，resolve 终稿文本。
   *  aborted 谓词在获得空闲后、起轮之前复查（stop 竞态窗口不放行新 phase）。
   *  prompt 可以是 thunk：在真正拿到空闲的这一刻才求值（chat 队列的消费点后移——
   *  等锁期间消息保持可见/可撤/可暂停），返回 null = 调用方放弃本轮（InterruptedError）。 */
  async runExclusive(
    record: ProjectRecord,
    prompt: string | (() => string | null),
    opts?: {
      aborted?: () => boolean;
      origin?: "engine-chat";
      /** 本轮的 ask 来源身份（bugfind #1）。可以是 thunk —— 聊天引擎轮要等 prompt thunk 收口
       *  队列、拿到"触发这一轮的那条消息"之后才知道它是不是定时任务带起来的。
       *  省略 = `engine`（"只知道跑在引擎道上"，别再冒充 Auto-Run）。 */
      attribution?: (AskAttribution & BrowserBound) | (() => AskAttribution & BrowserBound);
      /** T64 · 轮落定后回传本轮 token 台账（引擎无 usage 帧时以 undefined 调用 —— 调用方降级仅时长）。 */
      onTurnUsage?: (usage: RunUsage | undefined) => void;
      /** 真正起轮后回传 Studio turnId；重试会再次调用，调用方应保留最后一轮。 */
      onTurnStarted?: (turnId: string) => void;
      /** T328 · 轮落定（成功或抛错）后回传本轮等人答卡的时长（开着卡的区间并集，`AskWaitClock`）与答过的卡（askId / by / chars / waitMs）。
       *  Auto-Run 相位轮据此给闸的放行行与 item end 记等卡时长。没真起轮（等锁中被拒 / 撤单）不调。 */
      onTurnAsks?: (asks: { askWaitMs: number; answered: AskAnswerFacts[] }) => void;
      /** 本轮输出的 Chat 标签页。thunk 在拿到锁、prompt 求值之后才评估（聊天引擎轮要等
       *  队列收口才知道触发消息在哪页）。缺省 = 任务轮：resolveTaskRoom（找未接手的页，
       *  没有就新开——Meng 的任务输出路由规则，单点落在这里，Auto-Run 调用方零改动）。 */
      room?: string | (() => string);
      /** 1-3（MAJOR 7）· 这一轮服务的队列项（Auto-Run 相位轮给）：记进落账的轮事实 —— Studio 重启接回这一轮时，启动对账不重排它们，
       *  由接回的轮收尾时交还编排器。 */
      queueItems?: readonly string[];
    },
  ): Promise<string> {
    if (this.engineLock !== null) throw new EngineLockedError(this.engineLock);
    if (this.shuttingDown) throw new InterruptedError();
    // AUDIT 3de86202 #1 · 切换期准入闸：本方法是引擎 @ / Auto-Run 阶段 / review 按钮 / phase 校正的唯一入口 —— 闸关就在这里拒，
    // 别让直呼方各自记得（直改㉞ 只在 @ 路由 / Run 入口设了闸，review / phase.set / compact 漏了）。
    if (this.deps.hostDraining?.()) throw new HostDrainingError();
    // R8-CQ-2 · 项目正在被删（或已删）：不起轮，也不经 stateOf 懒建一份 disposeProject 刚收掉的状态
    if (this.deps.projectLive && !this.deps.projectLive(record.id)) throw new InterruptedError();
    const s = this.stateOf(record);
    // 「已接单、在等引擎道」的灯挂在这里（bugfind #1 治本）：本方法是引擎 @ / Auto-Run
    // 阶段 / review 按钮的**唯一**入口，而 activity 最早要到 runTurn 才离开 idle —— 等锁
    // 那一段此前零广播，客户端三点亮不起来。上游是同步链（chat.send → tryHold/onChatMessage
    // → kick → drain → 本方法），所以真撞上占道时，用户按下发送的那一拍灯就亮了。
    let inQueue = false;
    const leaveQueue = (settle: boolean): void => {
      if (!inQueue) return;
      inQueue = false;
      this.exitQueue(s, settle);
    };
    try {
      // 只有**真要等**才点灯：引擎道空闲时下一句就进 runTurn 置 thinking，多广播一帧
      // idle+queued 纯属噪声（还白白拖一次 broadcastProjects 全量重算）。此处到 while
      // 之间无 await（单线程），occupied 的判定不会在两句之间变。
      if (this.occupied(s)) {
        this.enterQueue(s);
        inQueue = true;
      }
      // 轮外 self-turn 在途同样占道：新轮起跑会让旧 self-turn 剩余事件归进新轮
      // （错账/提前 resolve）。onOutOfTurnEnd → settleIdle 唤醒；CLI 侧有轮外静默
      // backstop（45min 判死杀流）保证不会永等。
      while (this.occupied(s)) {
        await new Promise<void>((r) => s.idleWaiters.push(r));
      }
      // 关停闩：shutdown 的 cancel(0) 会把在跑 turn resolve 掉，编排器 loop 随即推进
      // 下一 phase —— 不拦在这里，它会在进程退出前重新 spawn 一个 detached CLI（新僵尸）
      if (this.shuttingDown) throw new InterruptedError();
      if (opts?.aborted?.()) throw new InterruptedError();
      // 等锁期间闸关了（AUDIT 3de86202 #1）：拿到锁也不起——提及路由的 thunk 自有同判，这里兜的是直呼方
      if (this.deps.hostDraining?.()) throw new HostDrainingError();
      // R8-CQ-2 · 等锁期间 owner 开始删这个项目（DELETE 链的 interrupt 放掉了锁）：拿到锁也不起
      if (this.deps.projectLive && !this.deps.projectLive(record.id)) throw new InterruptedError();
      // thunk 求值与 runTurn 之间无 await（单线程）——不会有第二个调用方插进空闲窗口
      const resolved = typeof prompt === "function" ? prompt() : prompt;
      if (resolved === null) throw new InterruptedError();
      // 真起轮才记来源（declined/throw 路径不动账）——轮外序列的续跑归属按此判定
      s.lastTurnOrigin = opts?.origin ?? "other";
      // 来源身份在**prompt thunk 求值之后**才定：聊天引擎轮要等队列收口才知道触发它的是不是
      // 定时消息。thunk 与本句之间无 await（单线程），不会有第二个调用方插进来改它。
      s.askAttribution = typeof opts?.attribution === "function" ? opts.attribution() : (opts?.attribution ?? { origin: "engine" });
      s.turnQueueItems = [...(opts?.queueItems ?? [])];
      // 本轮输出页单点定值（与 attribution 同一拍：prompt thunk 之后、起轮之前，无 await）
      s.turnRoom =
        (typeof opts?.room === "function" ? opts.room() : opts?.room) ?? this.deps.resolveTaskRoom?.(record.id) ?? null;
      // 锁到手、下一句就起轮：退计数但不重播（settle=false），别在 thinking 前插一帧灭灯
      leaveQueue(false);
      // T328 · 这一轮的等卡计时与答卡账：起轮前建（engineAskOpened / askAttributionOf 往里记），收尾交给调用方
      const askWait = new AskWaitClock();
      const answered: AskAnswerFacts[] = [];
      s.turnAskWait = askWait;
      s.turnAsks = answered;
      try {
        const text = await this.runTurn(s, resolved, { allowRetry: true, onTurnStarted: opts?.onTurnStarted });
        opts?.onTurnUsage?.(s.lastTurnUsage);
        return text;
      } finally {
        s.askAttribution = { origin: "engine" };
        s.turnAskWait = null;
        s.turnAsks = null;
        opts?.onTurnAsks?.({ askWaitMs: askWait.waitMs(), answered: answered.map((f) => ({ ...f })) });
        s.turnQueueItems = [];
        // turnRoom **刻意不清**：轮外 self-turn / 轮外 push 归属"最近真正跑过的那一轮"
        // （lastTurnOrigin 同款口径），它们的输出要落回那一轮的页。对外的"在途轮的页"
        // 判据（currentTurnRoomOf）自己看 busy/轮外在飞，不靠这里清值。
        this.settleIdle(s);
      }
    } finally {
      // 没走到起轮的所有路径（关停 / stop / 撤单 / 求值放弃 / 等锁中抛错）：熄灯收口
      leaveQueue(true);
    }
  }

  /** 引擎单飞道上的外部独占段（对话助手全权限轮用）：与 runExclusive 同一把 busy 锁 ——
   *  期间 isBusy() 为真（review/compact 的忙碌守卫自动生效），引擎轮排在其后串行。
   *  fn 自管超时（助手侧有静默看门狗），这里不另设死线。 */
  async runExternalExclusive<T>(record: ProjectRecord, detail: string, fn: () => Promise<T>, room?: string, holder?: ExternalLaneHolder): Promise<T> {
    if (this.engineLock !== null) throw new EngineLockedError(this.engineLock);
    if (this.shuttingDown) throw new InterruptedError();
    const s = this.stateOf(record);
    while (this.occupied(s)) {
      await new Promise<void>((r) => s.idleWaiters.push(r));
    }
    if (this.shuttingDown) throw new InterruptedError();
    s.busy = true;
    s.externalTurn = true; // ask/gate 的 no_live_turn 门卫据此区分：外部占道 ≠ 引擎轮在跑
    s.externalRoom = room ?? null; // cron 席传 task 房；对话席不传 ⇒ 回落 chatSeatRoomOf
    s.externalHold = { since: Date.now(), holder: holder ?? null }; // T313 · 降级的那一方据此说得出被谁占着
    this.setTurn(s, { activity: "responding", detail, startedAt: Date.now() });
    try {
      return await fn();
    } finally {
      s.busy = false;
      s.externalTurn = false;
      s.externalRoom = null;
      s.externalHold = undefined;
      this.setTurn(s, { activity: "idle" });
      this.settleIdle(s);
    }
  }

  /**
   * 是否有真·引擎轮在跑（外部占道段不算）——`/internal/ask`、`/internal/gate`、
   * `/internal/cron/*` 的幽灵门卫用：占道期间放行等于给僵尸 CLI 开窗。
   *
   * **注意这句话的边界改过两次**：
   *  - **T38**：这里原本写着"助手全权限轮没有 MCP，不可能合法发 ask"，那是改造前的事实 ——
   *    现在对话席也挂 `--mcp-config`、也能合法弹卡了。
   *  - **T42**：`/internal/cron/*` 也放宽到两席了，所以"gate 与 cron 认的就是这一条、只有 ask
   *    额外认对话席"那句已经**不再成立**，改写成下面这句。
   *
   * 对话席**仍然不走这个谓词**：它的准入判据是另一张表（`ChatTurnRegistry`，见
   * `chat/chat-turns.ts` 的 `admitInternalAsk` / `admitInternalCron`），所以这里保持
   * "外部占道不算引擎轮"的原义不变。
   * 现状是：**`/internal/ask` 与 `/internal/cron/*` 两席都认，只有 `/internal/gate` 仍然只认引擎席**
   * （phase_gate 的批准会切项目阶段，那是引擎轮的东西）。
   */
  hasLiveEngineTurn(projectId: string): boolean {
    const s = this.states.get(projectId);
    return (s?.busy ?? false) && !(s?.externalTurn ?? false);
  }

  /** 2026-09-10 · 席位 root 通道：此刻引擎轮的起点（ms）；没有活的引擎轮 ⇒ null。 */
  engineTurnBeganAt(projectId: string): number | null {
    const s = this.states.get(projectId);
    return s && this.hasLiveEngineTurn(projectId) && s.turnBeganAt > 0 ? s.turnBeganAt : null;
  }

  /**
   * 每起一个引擎 CLI 进程换一枚 nonce，并把它交给该子进程（`GENKIAI_TURN_KEY`）。
   * 换流（模型/阶段切换）= 换进程 = 换 nonce，于是旧进程手里的那把立刻作废。
   */
  private rotateEngineKey(projectId: string): string {
    const key = newId("ek");
    this.engineKeys.set(projectId, key);
    return key;
  }

  /**
   * 云浏览器准入（browser-access.ts）：此刻这一轮真引擎轮替谁跑 —— 起轮方随 `attribution` 报的 `browserFor`（发消息的人 / 队列项的提交人）；
   * 没报（对账轮、编排续航轮、review 按钮）⇒ principal 为 null。没有活的引擎轮、或出示的 nonce 不是当前这枚 ⇒ null。
   */
  engineBrowserTurn(projectId: string, key?: string): BrowserTurn | null {
    if (!this.hasLiveEngineTurn(projectId)) return null;
    if (key !== undefined && !this.isCurrentEngineKey(projectId, key)) return null;
    return { turnId: this.currentEngineTurnId(projectId) ?? "", principal: this.states.get(projectId)?.askAttribution.browserFor ?? null };
  }

  /** 云浏览器准入：别人的话并进了这一轮引擎轮 ⇒ 发起人当场撤掉（browser-access.ts）。撤掉了返回原发起人；没有 ⇒ null。 */
  dropBrowserPrincipal(projectId: string): string | null {
    const s = this.states.get(projectId);
    const dropped = s?.askAttribution.browserFor;
    if (!s || !dropped) return null;
    const { browserFor: _dropped, ...rest } = s.askAttribution;
    s.askAttribution = rest;
    return dropped;
  }

  /** 云浏览器准入：并入被明确拒绝（没写进子进程、消息排下一轮）⇒ 把刚撤掉的发起人放回去 —— 撤是为那条话准备的，话没进去这一轮还是他一个人的。 */
  restoreBrowserPrincipal(projectId: string, who: string): void {
    const s = this.states.get(projectId);
    if (!s || !this.hasLiveEngineTurn(projectId)) return;
    s.askAttribution = { ...s.askAttribution, browserFor: who };
  }

  /** 2026-10-10 · 邮箱：此刻这一轮真引擎轮选定的邮箱（出示的 nonce 不是当前这枚 / 没有活轮 / 绑定属于上一轮 ⇒ null）。 */
  engineMailBinding(projectId: string, key: string | null | undefined): TurnMailBinding | null {
    if (!key || !this.isCurrentEngineKey(projectId, key)) return null;
    const turnId = this.currentEngineTurnId(projectId);
    const mail = this.states.get(projectId)?.mailBinding ?? null;
    return turnId && mail && mail.turnId === turnId ? mail.binding : null;
  }

  /** 2026-10-10 · 邮箱：把选定结果记到 `turnId` 那一轮上；那一轮已不是此刻的真引擎轮 ⇒ 不记，回 false。 */
  setEngineMailBinding(projectId: string, turnId: string, binding: TurnMailBinding): boolean {
    const s = this.states.get(projectId);
    if (!s || !turnId || this.currentEngineTurnId(projectId) !== turnId) return false;
    s.mailBinding = { turnId, binding };
    return true;
  }

  /** 调用方出示的 nonce 是不是**当前**这个引擎会话的（僵尸 CLI 握的是旧的 → false）。 */
  isCurrentEngineKey(projectId: string, key: string | null | undefined): boolean {
    if (!key) return false;
    return this.engineKeys.get(projectId) === key;
  }

  /** Read only this live engine's frozen catalog. Engine seats cannot read Chat history or filing. */
  readEngineContext(projectId: string, key: string | null, query: Record<string, unknown>): { status: number; body: unknown } {
    if (!this.isCurrentEngineKey(projectId, key)) return { status: 403, body: { error: "bad_turn_key" } };
    if (!this.hasLiveEngineTurn(projectId)) return { status: 409, body: { error: "no_live_turn" } };
    if (query.topic !== "workflow") return { status: 400, body: { error: "engine context supports workflow only" } };
    const workflows = this.engineWorkflows.get(projectId) ?? [];
    const result = queryChatContext({ db: this.deps.db, projectId, query, workflows });
    if (result.status === 200) log.debug("engine workflow loaded", { projectId, turnId: this.currentEngineTurnId(projectId), workflow: query.workflow, version: workflows.find((entry) => entry.name === query.workflow)?.version });
    return result;
  }

  /**
   * **当前这一轮引擎轮的身份**（没有在跑的引擎轮 → null）。
   *
   * ask 的活性必须绑到**这一轮**，不是绑到"这个项目有没有轮在跑"（review #1 major）：
   * 一张 ask 的那一轮死掉之后，只要项目上又起了新的一轮，项目级判据就会重新判它"可投递"
   * —— 于是那条"投递进无主管道、AI 永远不继续"的静默分支又活了。
   *
   * `turnSeq` 每起一轮恰好 +1（`runTurn` 与 compact 轮各一处，别处不碰），所以
   * `<projectId>#<turnSeq>` 就是稳定的轮身份；轮内的 activity 变化（thinking → waiting_user）
   * 不会改它 —— 这一点很要紧：ask 挂起期间 token 若变了，合法的卡会被判成孤儿。
   */
  liveEngineTurnToken(projectId: string): string | null {
    const s = this.states.get(projectId);
    if (!s || !s.busy || s.externalTurn) return null;
    return `${projectId}#${s.turnSeq}`;
  }

  /** 当前真引擎轮的 Studio turnId；T74 异常归档在 nonce 验身后从宿主反查，拒绝模型自报。 */
  currentEngineTurnId(projectId: string): string | null {
    const s = this.states.get(projectId);
    if (!s || !s.busy || s.externalTurn) return null;
    return s.turn.turnId ?? null;
  }

  /** `anchor`（T316 ②）：举报自己说的东西（`anomalyAnchorText`），举证窗按它锚定；不给 ⇒ 只留尾。 */
  currentEngineAnomalyEvidence(projectId: string, anchor?: string): AnomalyEvidenceSnapshot {
    const s = this.states.get(projectId);
    if (!s || !s.busy || s.externalTurn) return missingAnomalyEvidence("no live foreground engine turn evidence");
    return s.anomalyEvidence.snapshot(anchor);
  }

  /**
   * `cause` **必填，故意不给缺省值**（grade #1 的 R2 反例）：缺省成 `user` 的话，
   * 这个不变量就是"黑名单已知的非用户路径"—— 将来任何一条新的清理/管理侧取消只要
   * 照着现有调用点抄一行 `sessions.interrupt(record)`，编译照过、冒烟照绿，
   * 而下一轮 prompt 会**冒称是用户按了 STOP**。判据要的是白名单：谁都得自报身份。
   *
   * `user` = chat 的 Interrupt 按钮 / Auto-Run 的 STOP（两处都是人点的）；
   * `dispose` = 项目删除收尾（`http.ts` 的 DELETE）—— 那不是"用户打断了对话"，不留标记。
   */
  interrupt(record: ProjectRecord, cause: "user" | "dispose"): void {
    const s = this.stateOf(record);
    if (this.occupied(s)) {
      // 不依赖 s.stream 是否已建立：pre-stream 窗口（bootstrap/HEAD 快照 await 中）
      // 也要吃到中断 —— runTurn 在 sendMessage 前复查该标记（review#1 minor#4）。
      // 轮外 self-turn 在途同走此分支：cancel 掐掉 CLI → close 收尾清态（灯/等锁）
      s.interruptRequested = true;
      s.interruptCause = cause;
      this.setTurn(s, { ...s.turn, activity: "interrupting" });
      if (s.stream) void s.stream.cancel(0, cause === "user" ? "user_stop" : "dispose");
    } else {
      this.setTurn(s, { activity: "idle" });
      this.settleIdle(s);
    }
  }

  /** 手动压缩上下文：给 CLI 发 /compact，一切进展/结果以 CLI 事件为准。
   *  仅前置校验会 throw（busy / no_session）；执行期失败落系统消息不上抛。 */
  async compactContext(record: ProjectRecord): Promise<void> {
    if (this.engineLock !== null) throw new EngineLockedError(this.engineLock);
    if (this.deps.hostDraining?.()) throw new HostDrainingError(); // AUDIT 3de86202 #1 · compact 也是一次 CLI 轮，闸关不起
    if (this.deps.projectLive && !this.deps.projectLive(record.id)) throw new InterruptedError(); // R8-CQ-2 · 正在删的项目不起 compact 轮
    const s = this.stateOf(record);
    // 轮外 self-turn 在途同拒：CLI 正在吐事件时发 /compact 一样危险
    if (this.occupied(s)) throw new Error("busy");
    const provider = this.selectedEngine(record).provider;
    const hasSession = !!this.sessionIdForProvider(record.id, provider)
      || (!!s.stream?.isAlive && s.streamProvider === provider);
    if (!hasSession) throw new Error("no_session");

    const projectId = record.id;
    s.busy = true;
    s.compactTurn = true;
    s.interruptRequested = false;
    s.ctx.compacting = true; // CLI 的 status 事件稍后会再确认；先给出即时反馈
    this.broadcastCtx(s);
    const turnId = `compact-${Date.now().toString(36)}-${++s.turnSeq}`;
    s.lastTurnId = turnId;
    this.setTurn(s, { activity: "thinking", turnId, startedAt: Date.now() });
    this.deps.broadcastProjects();
    // compact 的四条通告 + 中断通告一律显式钉主对话（audit @ 1f692a0a #1）：turn 帧此刻不带房（setTurn 的 compactTurn 分支），
    // 通告若不给房会被 persistMessage 套上残留的 turnRoom——任务轮之后就是 task 房，三点在主对话、通告却落在任务面 Logs。
    this.persistSystem(projectId, "Compacting context...", { tone: "info", icon: "refresh" }, DEFAULT_CHAT_ROOM);

    const compactBefore = s.ctx.lastCompact;
    let stream: EngineSession | null = null;
    try {
      stream = await this.ensureStream(s, turnId);
      const out = await stream.sendCommand("/compact");
      if (s.interruptRequested) {
        this.markInterrupted(s, { tone: "warn", icon: "stop" }, "the context compaction was stopped", "Compact interrupted", DEFAULT_CHAT_ROOM);
      } else {
        // 结果以 CLI 的 compact_result 事件为准；老版本 CLI 无该事件时回退文本判别
        const oc = s.ctx.lastCompact !== compactBefore ? s.ctx.lastCompact : null;
        const ok = oc ? oc.ok : !/not enough|error|failed/i.test(out.text);
        if (ok) {
          const detail =
            oc?.preTokens !== undefined && oc?.postTokens !== undefined
              ? ` (${fmtK(oc.preTokens)} -> ${fmtK(oc.postTokens)} tokens)`
              : "";
          this.persistSystem(projectId, `Context compacted${detail}. The session continues with a summarized history.`, {
            tone: "success",
            icon: "check",
          }, DEFAULT_CHAT_ROOM);
        } else {
          const reason = oc?.error ?? out.text ?? "";
          this.persistSystem(projectId, `Compact failed: ${truncate(reason || "unknown error", 300)}`, { tone: "warn", icon: "alert" }, DEFAULT_CHAT_ROOM);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (s.interruptRequested) {
        this.markInterrupted(s, { tone: "warn", icon: "stop" }, "the context compaction was stopped", "Compact interrupted", DEFAULT_CHAT_ROOM);
      } else {
        this.persistSystem(projectId, `Compact failed: ${truncate(msg, 300)}`, { tone: "warn", icon: "alert" }, DEFAULT_CHAT_ROOM);
        s.ctx.lastCompact = { at: Date.now(), ok: false, error: truncate(msg, 300) };
      }
    } finally {
      s.compactTurn = false;
      s.busy = false;
      if (stream && s.stream === stream && !stream.isAlive) s.stream = null;
      s.ctx.compacting = false;
      this.persistCtx(s);
      this.broadcastCtx(s);
      this.setTurn(s, { activity: "idle" });
      this.deps.broadcastProjects();
      this.settleIdle(s);
    }
  }

  /** 进程退出前的硬收尾：全部 CLI 立即树杀（无 grace —— 本进程马上就死），
   *  整体限时 3s：必须赶在 pm2 kill_timeout 之前返回，拖过去 = 本进程被 SIGKILL、
   *  detached 的 CLI 存活成僵尸引擎（幽灵 ask / 无主仓库写入）。 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    // 1-3（E3）：接入端由外面托管、活得比 Studio 长 ⇒ 引擎席的会话不取消 —— 会话归接入端，正在跑的轮照跑，落账留着，下一个 Studio
    // 按账接回（Restart services / 部署重启不再杀轮）。接入端是 Studio 自己的子进程时照旧收掉：它随 Studio 一起走，留下的没人接。
    if (agentOutlivesStudio()) {
      const left = [...this.states.values()].filter((s) => s.stream?.isAlive);
      for (const s of left) s.stream?.checkpoint?.();
      if (left.length) log.info("engine sessions left running under the agent for the next Studio to reattach", { sessions: left.length, turnsInFlight: left.filter((s) => s.busy).map((s) => ({ projectId: s.record.id, turnId: s.turn.turnId ?? null })) });
      return;
    }
    const kills = [...this.states.values()].map((s) => s.stream?.cancel(0, "restart_shutdown")).filter((p): p is Promise<void> => !!p);
    await Promise.race([Promise.allSettled(kills), new Promise((r) => setTimeout(r, 3000))]);
  }

  /** 空闲结算的唯一入口：一切"轮结束后的唤醒"都走这里（漏场景会让编排器死等）。 */
  private settleIdle(s: ProjState): void {
    // 轮外 self-turn 在途 = 引擎道仍占用：reset 分支此刻执行会 cancel 活序列
    // （runExclusive finally 与轮外起始的窄窗）——推迟到轮外收尾的 settleIdle 再兑现
    if (this.occupied(s)) return;
    if (s.resetStreamAfterTurn) {
      s.resetStreamAfterTurn = false;
      const cause = s.resetStreamCause ?? "deferred_reset";
      s.resetStreamCause = undefined;
      const stream = s.stream;
      s.stream = null;
      if (stream) void stream.cancel(0, cause);
      s.streamKind = null;
      s.streamProvider = null;
      if (this.switchCtxProvider(s, this.selectedEngine(s.record).provider)) this.broadcastCtx(s);
      this.broadcastSession(s.record.id, s.record);
    }
    this.wakeIdleWaiters(s);
  }

  // ── 内部：单轮执行 ─────────────────────────────────────────────────────

  private async runTurn(
    s: ProjState,
    prompt: string,
    opts: { allowRetry: boolean; onTurnStarted?: (turnId: string) => void; recordBase?: RecordTurnBaseline },
  ): Promise<string> {
    const { record } = s;
    const projectId = record.id;
    s.busy = true;
    s.interruptRequested = false;
    s.turnRawText = "";
    s.anomalyEvidence.reset();
    s.turnText = "";
    s.persistedTextLen = 0;
    s.lastTurnUsage = undefined; // T64：上一轮的台账不许漂进本轮（重试递归各自回填）
    this.resetReply(s); // 新一轮换一条新消息（上一轮那条留在时间线上不动）
    s.deltaBuf = "";
    // doc-sync 欠账挂到本轮 prompt 头部（旧世界挂在下一条用户消息上；现在一切轮次走这里）
    if (s.pendingDocReminder) {
      prompt = `${s.pendingDocReminder}\n\n${prompt}`;
      s.pendingDocReminder = null;
      this.deps.db.kvDel(`engine-record-note:${projectId}`);
    }
    // 上一轮被用户 STOP 掐掉 → 这一轮的 prompt 里明说一次（**只此一次**：清空之后
    // 它就留在 CLI 会话历史里了，再前置一遍等于反复告诉模型"你又被打断了"）。
    // 下面 pre-stream 那支若再次被打断，会重新挂上，不会因为这里清空而丢。
    if (s.pendingInterruptNote) {
      prompt = `${s.pendingInterruptNote}\n\n${prompt}`;
      this.setInterruptNote(s, null); // 内存与 kv 一起清 —— 只此一次
    }
    const turnId = `t${Date.now().toString(36)}-${++s.turnSeq}`;
    s.lastTurnId = turnId;
    this.openControlGate(s, turnId);
    this.setTurn(s, { activity: "thinking", turnId, startedAt: Date.now() });
    s.turnBeganAt = Date.now();
    opts.onTurnStarted?.(turnId);
    this.deps.broadcastProjects();

    // 起流之前的两段（项目引导、建流）经接入端，工作机断线时当场抛 EUNREACHABLE。它们在下面 sendMessage 的 try 之外：
    // 不在这里收口，busy 就一直是 true —— 外层 runExclusive 的 settleIdle 见忙即返回，项目一直「在忙」，按 Stop 只会变成 interrupting，
    // 之后的消息永远排队（saturn deepdata 2026-11-01：项目引导的 mkdir 撞上断线）。收口见 failBeforeStream。
    let recordBase: RecordTurnBaseline;
    try {
      if (!record.isMain) await ensureProjectBootstrap({ projectId: record.id }, record.path);
      // 重试沿用第一次的底：失败那一次删掉的未结项也算进这一轮（recordTurnBaseline 自己接住故障，不抛）
      recordBase = opts.recordBase ?? await recordTurnBaseline({ projectId: record.id }, record.path);
    } catch (err) {
      throw this.failBeforeStream(s, err);
    }
    opts = { ...opts, recordBase };
    const beforeSha = recordBase.head;

    // pre-stream 窗口内收到中断：这轮压根别起（否则老流被杀、新流把整轮跑完
    // 还被错标成"已中断"—— review#1 minor#4）
    if (s.interruptRequested) {
      s.busy = false;
      this.markInterrupted(s, { tone: "danger", icon: "stop" }, "this turn was stopped before it started");
      this.setTurn(s, { activity: "idle" });
      this.deps.broadcastProjects();
      throw new InterruptedError();
    }

    let stream: EngineSession;
    try {
      stream = await this.ensureStream(s, turnId);
    } catch (err) {
      throw this.failBeforeStream(s, err);
    }

    // 切换账号/引擎（或 resume 失效重开）后的第一条消息带上聊天历史，之后照旧只传
    // 单条。取 New Chat 截点之后的对话尾部：只收 kind:"text"（人类发言 + 助手/引擎
    // 落进聊天的回复），撤单、对话席恢复消息与 system/run/tool 播报不进 —— 那些要么
    // 是给人看的横幅，要么已由各自的水位机制单独送达。
    if (s.replayHistoryPending) {
      s.replayHistoryPending = false;
      const chatCut = this.deps.db.chatCutOf(projectId);
      const tail = this.deps.db
        .messagesTail(projectId, HISTORY_REPLAY_FETCH)
        .filter((m) => m.kind === "text" && m.createdAt > chatCut && m.text.trim() !== "" && visibleToChatSeat(m, "engine"))
        .slice(-HISTORY_REPLAY_MAX_MESSAGES);
      const replay = buildHistoryReplayBlock(tail);
      if (replay) prompt = `${replay}\n\n${prompt}`;
    }

    let finalText = "";
    try {
      const out = await stream.sendMessage(prompt);
      finalText = out.text;
      s.lastTurnUsage = out.usage; // T64：成功轮的用量台账（引擎没给 = undefined，降级仅时长）
      this.confirmResumeOrigin(s, projectId, stream);
    } catch (err) {
      this.flushTurnOnError(s, turnId);
      const msg = err instanceof Error ? err.message : String(err);
      // T62 · 关停期分类（重启误报修复，硬边界①）：shutdown 的 cancel(0) 通常把在跑轮 resolve
      // 掉、不进本 catch；但关停竞态里 CLI 也可能先 reject 一个 is_error（[ede_diagnostic] 那类
      // 死亡挣扎）。此时**绝不重试**（会在进程退出前重开 detached 幽灵 CLI），按中断分类交给
      // auto-run（:503 判暂停/停，item 不落 failed）——否则重启把队列项错标 failed。
      // 摆在所有重试分支之前：shutdown 途中 resume/ede/停滞重试一律不再起新轮。
      if (this.shuttingDown) {
        s.busy = false;
        if (s.stream === stream && !stream.isAlive) s.stream = null;
        throw new InterruptedError();
      }
      const provider = s.streamProvider ?? this.selectedEngine(record).provider;
      const hadResume = !!this.sessionIdForProvider(projectId, provider);
      // T265 · 三条「重试一次」WARN 的共同字段与收尾行（见 turnRetryFields / settleTurnRetry）。
      const retryFields = () => turnRetryFields(projectId, turnId, stream.getSessionId() ?? this.sessionIdForProvider(projectId, provider), msg);
      const retryStartedAt = Date.now();
      // resume 自愈：会话在 CLI 侧丢了 → 清 id 开新会话重试一次
      // 判据是 `staleResumeFailure`（gemini-session.ts）：Gemini 席只认 session/load 被拒的显式标记（`resumeRejected`），
      // 不看错误文字（load 成功后的 prompt 报错、配置项被拒都不清 id）；Claude / Codex 席看「会话找不到」那族文字，带 `sessionKept` 的除外
      if (opts.allowRetry && hadResume && staleResumeFailure(provider, err)) {
        // T59 · 带上失败原因（msg 已含 cli-session withStderrTail 的 CLI 侧尾部）——
        // 事故实证 4 条只有 projectId 的裸行，出了事答不出「为什么 resume 失败」。
        // T160 review#1 F1 同族：`msg` 里裹着**原始 CLI stderr**，这行是落盘的 pm2 日志 ——
        // 与 `run-telemetry` 的 `item end` 是同一条沟渠，落盘前一样要过 `redactSecrets`
        // （三条重试 WARN 的 `reason:` / `tail:` 统一经 turnRetryFields 收口）。
        // T295 · 账号归因：id 是哪个账号记下的（resumeAccountId）、这次是哪个账号在续（accountId）、多久没确认过（resumeAgeMs）。
        // 切号造成的那一族 ensureStream 已经跳过（不传 --resume），走到这里的是别的原因（transcript 被清理 / 过期 / 来处没记下）。
        const resumedId = this.sessionIdForProvider(projectId, provider);
        log.warn("resume failed; clearing session id and retrying", { ...retryFields(), ...resumeAttribution(this.resumeOriginOf(projectId, provider, resumedId), s.streamHome ?? null) });
        this.deps.db.kvDel(`cli-session:${provider}:${projectId}`);
        if (this.deps.db.kvGet(`cli-provider:${projectId}`) === provider) {
          this.deps.db.kvDel(`cli-provider:${projectId}`);
          this.deps.db.kvDel(`cli-session:${projectId}`);
        }
        if (s.stream) {
          const st = s.stream;
          s.stream = null;
          await st.cancel(0, "resume_heal");
        }
        s.busy = false;
        this.persistSystem(projectId, "Previous session expired. Retrying with a fresh one...", { tone: "info", icon: "refresh" });
        return settleTurnRetry(projectId, turnId, "resume", retryStartedAt, this.runTurn(s, prompt, { ...opts, allowRetry: false }));
      }
      // 规划（Design）轮失败不换模型：人选的是哪个模型就只跑哪个，失败与 Dev 轮同一套处置（下面的瞬时重试 / 可见失败行）。
      // T62 · error_during_execution 瞬时错误 → **重试一次**（8/8 两例实证：CLI 吐
      // [ede_diagnostic] result_type=user stop_reason=tool_use 就把整个 run 停摆）。
      // **保留会话上下文**：不清 cli-session id，只 cancel 死流 —— 重试轮的 ensureStream 会用
      // 同一个 resumeSessionId 续跑（区别于 resume 自愈的清 id 重开）。
      // 硬边界：上面已拦 shutdown（①）；`!s.interruptRequested` 守 stop/interrupt（②）；
      // 重试轮 `allowRetry:false` 保证至多 1 次（③二连败落到下面的 failItem 原语义）；
      // 摆在 resume 自愈之后、匹配收窄到 error_during_execution，既有分支优先级不变（④）。
      if (opts.allowRetry && !s.interruptRequested && /error_during_execution/.test(msg)) {
        log.warn("transient CLI error — retrying once (session preserved)", retryFields());
        if (s.stream) {
          const st = s.stream;
          s.stream = null;
          await st.cancel(0, "transient_retry");
        }
        s.busy = false;
        this.persistSystem(projectId, "Transient engine error. Retrying with the same session...", { tone: "info", icon: "refresh" });
        return settleTurnRetry(projectId, turnId, "transient", retryStartedAt, this.runTurn(s, prompt, { ...opts, allowRetry: false }));
      }
      // B26 · 停滞判死（进展语义看门狗，cli-session "turn stalled" reject）→ 与 T62 同套待遇
      // 重试一次（保会话）：事故形态是模型对永不产出的后台任务无限阻塞死等（AUDIT @ 3803815b，
      // Smallville 挂 2h24m）——重试轮从会话历史看得见自己上一轮在等什么，通常会换路；
      // 再停滞 = 二连败，落到下面的 failItem 原语义（错误文案自带停滞原因，永不静默）。
      // 硬边界与 T62 完全同套：shutdown 已在上面拦（①）；!interruptRequested 守 stop（②）；
      // allowRetry:false 保至多一次（③）；分支排在 resume/ede 之后，既有优先级不变（④）。
      if (opts.allowRetry && !s.interruptRequested && /turn stalled: no substantive progress/.test(msg)) {
        log.warn("turn stalled — retrying once (session preserved)", retryFields());
        if (s.stream) {
          const st = s.stream;
          s.stream = null;
          await st.cancel(0, "watchdog_stall");
        }
        s.busy = false;
        this.persistSystem(projectId, "Turn stalled (no substantive progress) — retrying with the same session...", { tone: "warn", icon: "refresh" });
        return settleTurnRetry(projectId, turnId, "stall", retryStartedAt, this.runTurn(s, prompt, { ...opts, allowRetry: false }));
      }
      if (s.stream === stream && !stream.isAlive) s.stream = null;
      // 不再重试的失败 / 中断轮同样审计：它删掉的未结项不会自己回来
      await this.noteRecordAudit(s, recordBase);
      s.busy = false; // 放锁在最后一个 await 之后（见 ProjState.busy）
      if (s.interruptRequested) {
        this.markInterrupted(s, { tone: "danger", icon: "stop" }, "this turn was stopped");
        this.setTurn(s, { activity: "idle" });
        this.deps.broadcastProjects();
        throw new InterruptedError();
      }
      // 3-2 · 链路那一侧的结局（工作机连不上 / 控制面不可达）不是引擎轮自己的故障：房间里写明原因，不当一次泛泛的崩溃
      const link = linkOutcomeOf(err);
      this.persistSystem(projectId, link ? `Turn ended: ${LINK_OUTCOME_TEXT[link]} (${truncate(msg, 300)})` : `Turn failed: ${truncate(msg, 500)}`, { tone: "danger", icon: "alert" });
      this.setTurn(s, { activity: "idle" });
      this.deps.broadcastProjects();
      throw err instanceof Error ? err : new Error(msg);
    }

    const completeRaw = this.gateFinalText(s, finalText);

    // 正常收尾（锁一直握着：记录审计与附件交付都是 await，放锁在 publishTurnEnd 里那一拍）
    this.flushDelta(s, turnId);
    if (s.stream === stream && !stream.isAlive) s.stream = null;

    const interrupted = s.interruptRequested;
    const completeText = completeRaw;

    // doc-sync 看门狗。记录审计优先（noteRecordAudit）；「代码改了没动文档」只追完整轮。排在发布（放锁）之前：从前排在之后，
    // 这段 await 里新一轮能起跑，runExclusive 随后的收尾就清掉新轮的来源身份 / 队列项（外审 P2 #1 同形）
    if (!(await this.noteRecordAudit(s, recordBase)) && !interrupted) {
      try {
        const changed = await getTurnChangedFiles({ projectId: record.id }, record.path, beforeSha);
        const { codeFiles, syncDocsFiles } = classifyTurnChanges(changed, record.isMain);
        if (codeFiles.length > 0 && syncDocsFiles.length === 0) s.pendingDocReminder = buildDocSyncReminder(codeFiles);
      } catch (err) {
        log.warn("doc-sync check failed", { projectId, err: String(err) });
      }
    }
    await this.publishTurnEnd(s, turnId, completeRaw, interrupted);

    if (interrupted) throw new InterruptedError();
    return completeText.trim();
  }

  /** 起轮（runTurn 与接回的轮共用）：本轮的可见性闸，清掉上一轮的段交付。 */
  private openControlGate(s: ProjState, turnId: string): void {
    s.segmentDeliveries = [];
    s.controlGate = new ReplyControlBlockGate((text) => {
      // 正文开始流出 = 末尾工具的真实终点（总结行 `N tools · Xs` 的 end 戳在这里收口，
      // 而不是等下一个 part 落库 —— 那会把整段正文的生成时间都算进工具时长）
      // 收口后**当场补发**（closeReplyToolGroup 的说明）；delta 走下面的定时合批，必然晚于这次补发
      this.closeReplyToolGroup(s, turnId);
      s.turnText += text;
      s.deltaBuf += text;
      if (!s.deltaTimer) s.deltaTimer = setTimeout(() => this.flushDelta(s, turnId), DELTA_FLUSH_MS);
    });
  }

  /**
   * T293 · 切段即收段：一段的原文里有出站请求（`hasOutboundRequest`）⇒ 物化后把附件和拒绝原因补进**这一段自己的那条消息**
   * （`reply` 是切段那一刻的消息对象；从没发布过的那一条不换 id，就是接着用的这一条）。物化要经接入端 await，
   * 而切段点是同步的（hub 的 onAskAnswered / 并入），所以登记进 `segmentDeliveries`，轮末发布之前全部等完。
   */
  private deliverSegment(s: ProjState, turnId: string, segmentRaw: string | Promise<string>, reply: ProjState["reply"]): void {
    if (typeof segmentRaw === "string" && !hasOutboundRequest(segmentRaw)) return;
    const projectId = s.record.id;
    // 切在块半中间（并入人话）：块收口（或文本块结束）才交出这一段的原文（ReplyControlBlockGate.cut）
    const delivery = Promise.resolve(segmentRaw).then(async (rawText) => {
      if (!hasOutboundRequest(rawText)) return;
      const outbound = await materializeOutboundAttachments({
        rawText,
        projectRoot: s.record.path,
        projectUploadsDir: resolveProjectUploadsDir(this.deps.cfg.uploadsDir, projectId),
      });
      // review F2 · 物化期间项目被删（disposeProject 收掉了这份状态 / 删除已开始）：别往要删的项目写行 ⇒ 副本没人引用，回收
      //（删除收尾的「整删分区」可能已经跑过、分区被这次物化建回来了 ⇒ 连分区一起删，删除收尾随后自己也删）
      const deleting = this.deps.projectLive ? !this.deps.projectLive(projectId) : false;
      if (deleting || this.states.get(projectId) !== s) {
        await discardOutboundCopies(this.deps.cfg.uploadsDir, projectId, outbound.attachments, deleting);
        return;
      }
      reply.attachments.push(...outbound.attachments);
      const failureText = formatOutboundAttachmentFailures(outbound.failures);
      if (failureText) reply.parts = appendTextPart(reply.parts, failureText);
      this.publishReply(s, turnId, undefined, reply);
    });
    s.segmentDeliveries.push(
      delivery.catch((err: unknown) => {
        log.warn("segment attachment delivery failed", { projectId, turnId, replyId: reply.id, err: err instanceof Error ? err.message : String(err) });
      }),
    );
  }

  /** result 终稿有时补齐最后一个未发 delta 的尾巴；只把缺失部分送进同一可见性闸，收闸。返回本轮完整原文。 */
  private gateFinalText(s: ProjState, finalText: string): string {
    const completeRaw = finalText && finalText.startsWith(s.turnRawText) ? finalText : (s.turnRawText || finalText);
    if (finalText.startsWith(s.turnRawText)) s.controlGate?.push(finalText.slice(s.turnRawText.length));
    else if (!s.turnRawText && finalText) s.controlGate?.push(finalText);
    s.controlGate?.finish();
    return completeRaw;
  }

  /** runTurn 起流之前（项目引导 / 建流）抛错的收尾：与 sendMessage 失败同一套 —— 放锁、中断标或房间行、灭灯。
   *  这一段还没有正文和 CLI 事件，不需要 flushTurnOnError。返回给调用方抛的错误。 */
  private failBeforeStream(s: ProjState, err: unknown): Error {
    s.busy = false;
    if (this.shuttingDown || err instanceof InterruptedError) {
      this.setTurn(s, { activity: "idle" });
      this.deps.broadcastProjects();
      return err instanceof InterruptedError ? err : new InterruptedError();
    }
    if (s.interruptRequested) {
      this.markInterrupted(s, { tone: "danger", icon: "stop" }, "this turn was stopped before it started");
      this.setTurn(s, { activity: "idle" });
      this.deps.broadcastProjects();
      return new InterruptedError();
    }
    const msg = err instanceof Error ? err.message : String(err);
    const link = linkOutcomeOf(err);
    this.persistSystem(s.record.id, link ? `Turn ended: ${LINK_OUTCOME_TEXT[link]} (${truncate(msg, 300)})` : `Turn failed: ${truncate(msg, 500)}`, { tone: "danger", icon: "alert" });
    this.setTurn(s, { activity: "idle" });
    this.deps.broadcastProjects();
    return err instanceof Error ? err : new Error(msg);
  }

  /**
   * B16/R3：崩之前说过的话必须已经落库。老写法只在工具边界与轮末落段，异常路径一个字不写 ——
   * 于是"CLI 中途非零退出"会把这一轮说过的话整段丢掉（合并成一条之后这个洞更致命：
   * 从前至少工具边界那几段还在）。失败 / 中断分支之前补这一次冲刷（runTurn 与接回的轮共用）。
   */
  private flushTurnOnError(s: ProjState, turnId: string): void {
    s.controlGate?.finish();
    this.flushDelta(s, turnId);
    this.closeReplyToolGroup(s, turnId); // 崩在工具上：末尾工具就此收口
    this.persistAssistantTextProgress(s, turnId);
  }

  /** 正常收尾的发布段（runTurn 与接回的轮共用）：交付附件、放锁、收口工具组、落最后一段正文、中断标、灭灯。 */
  private async publishTurnEnd(s: ProjState, turnId: string, completeRaw: string, interrupted: boolean): Promise<void> {
    const projectId = s.record.id;
    try {
      // T293 · 轮内切段起的段交付先落完（它们补发的是切段前的旧消息），再收最后一段
      await Promise.allSettled(s.segmentDeliveries.splice(0));
      if (!interrupted) {
        // 附件经接入端落进 uploads 分区（AgentFs）：这一段是真 await，锁握着（见 ProjState.busy）。
        // 切过段 ⇒ 只解析**最后一段**的原文（`endRaw`）：前面各段的交付块已在各自的切段点交付；没切过 ⇒ 整轮原文，行为不变
        const outbound = await materializeOutboundAttachments({
          rawText: s.controlGate ? s.controlGate.endRaw(completeRaw) : completeRaw,
          projectRoot: s.record.path,
          projectUploadsDir: resolveProjectUploadsDir(this.deps.cfg.uploadsDir, projectId),
        });
        s.reply.attachments.push(...outbound.attachments);
        const failureText = formatOutboundAttachmentFailures(outbound.failures);
        if (failureText) {
          const prefix = s.turnText.trim() ? "\n\n" : "";
          s.turnText += `${prefix}${failureText}`;
          s.deltaBuf += `${prefix}${failureText}`;
          this.flushDelta(s, turnId);
        }
      }
    } finally {
      s.busy = false; // 本轮最后一个 await 已过：放锁，下面同步落完、灭灯
    }
    // 以工具收尾的轮（后面没有正文来收口）：排在下面那次发布**之前** —— 它不带 meta，排后面会把 interrupted 标冲掉
    this.closeReplyToolGroup(s, turnId);
    this.persistAssistantTextProgress(s, turnId, undefined, interrupted ? { interrupted: true } : undefined);
    if (interrupted) {
      this.markInterrupted(
        s,
        { tone: "warn", icon: "stop" },
        "the reply above was cut off part-way, not finished",
        "Interrupted (partial output above)",
      );
    }
    this.setTurn(s, { activity: "idle" });
    this.deps.db.touchProject(projectId);
    this.deps.broadcastProjects();
  }

  // ── 1-3 · 会话归接入端：落账与 Studio 重启后的接回（E3） ─────────────────

  /**
   * 引擎席的落账初始信息：不随轮变的（provider / 模型 / 本进程的 nonce / 工作机上的 pid —— 诊断用，Studio 从不拿它发信号）+ 轮起步时
   * 现取的（回复消息 id、输出页、会话 id、这一轮服务的队列项）。
   */
  private journalInit(s: ProjState, child: TenantPipedChild, fixed: Record<string, unknown>): SeatJournalInit {
    return {
      machineId: channelMachine(child.ch) ?? "local",
      kind: "engine",
      projectId: s.record.id,
      tag: fixed,
      // attribution = 这一轮替谁跑（卡面归属 + 云浏览器准入的 browserFor）：接回的轮按它恢复 —— 不记，重启后这一轮的 lv-* 放行集合为空，网关 2 s 内就把发起人开着的浏览器连接关掉
      turnFacts: () => ({ replyId: s.reply.id, room: s.turnRoom, sessionId: s.stream?.getSessionId() ?? null, origin: s.lastTurnOrigin, compact: s.compactTurn, queueItems: s.turnQueueItems ?? [], attribution: s.askAttribution }),
    };
  }

  /** spawn 回来当场开账（句柄「链路断了等接回」由会话自己做 —— 3-2 起每一种席位都跨链路，cli-session / codex-session 的 spawn）。 */
  private openJournal(s: ProjState, provider: EngineProvider, model: string, effort: string | undefined, child: TenantPipedChild, seatFilesDir: string | null, home: ResumeHome, billing: "platform" | null): SeatJournal {
    // 1-8 · seatFiles = 这只进程写进席位临时区的配置目录：Studio 重启后接回的会话收尾时据此删
    // 2026-10-25 · billing = 这只进程的钱从哪出（会话在 spawn 那一刻定格、随回调交来：平台额度 ⇒ "platform"）：接回的 codex 流据此不把网关的额度拒绝记成 Codex 账号的
    const fixed = { provider, model, effort: effort ?? null, turnKey: this.engineKeys.get(s.record.id) ?? null, pid: child.pid ?? null, seatFiles: seatFilesDir, home, billing };
    const journal = SeatJournal.open(this.deps.db, child, this.journalInit(s, child, fixed));
    s.journal = journal;
    return journal;
  }

  /**
   * Studio 重启后接回上一个进程留下的引擎会话（agent-client/reconcile.ts 在接入端 hello 之后调；`listed` = 接入端清单里此刻有它）。`child` = `agentAttach` 从落账
   * 偏移起接的句柄 —— 接入端上会话还在跑 / 已退出（重放尾巴 + exit）/ 已经没了（attach 失败）三种结局都走同一条路：
   * 账上有在跑的轮 ⇒ 按 runTurn 的样子建好这一轮（同一个 turnId、同一条回复消息、同一个输出页、同一枚席位 nonce），轮内行从起点
   * 分页重放进同一个解析器（切段点照做），之后照常收尾（finishAdoptedTurn / failAdoptedTurn）。返回 false = 这个项目此刻有别的流 / 轮，没接。
   * 账上标着「不能重放」的轮（超上限 / 缺段 / 落库连败）不重放：按重启中断收尾、CLI 收掉（MAJOR 5）。
   *
   * 队列项（MAJOR 7）：这一轮若是 Auto-Run 的相位轮，账上记着它服务的队列项 —— 启动对账不把它们还原成 pending（`adoptedQueueItemIds`），
   * 由接回的这一轮收尾时交给编排器还原（`adoptedTurnSettled`），免得接回的 CLI 还在写仓库时同一项被重排、重跑。编排器等着的那个
   * Promise 在上一个进程里，接不回：还原后的契约照旧是「从头重跑、上下文经 resume 续」。
   */
  adoptEngine(record: ProjectRecord, row: SeatSessionRow, attach: () => TenantPipedChild, listed = true): boolean {
    const s = this.stateOf(record);
    if (s.stream || this.occupied(s)) return false;
    const tag = seatTag(row);
    const provider = this.adoptedProvider(tag["provider"]);
    const turnKey = typeof tag["turnKey"] === "string" ? tag["turnKey"] : null;
    const jt = journalTurnOf(row);
    const facts = jt?.facts ?? {};
    const child = attach();
    // billing、家（home）与 Gemini 报的实际模型（effectiveModel）原样带过去：第二次重启照样读得到（不按此刻的设置重算）
    const fixed = { provider, model: tag["model"] ?? null, effort: tag["effort"] ?? null, turnKey, pid: tag["pid"] ?? child.pid ?? null, seatFiles: tag["seatFiles"] ?? null, billing: tag["billing"] ?? null, home: tag["home"] ?? null, ...(tag["effectiveModel"] !== undefined ? { effectiveModel: tag["effectiveModel"] } : {}) };
    const journal = SeatJournal.resume(this.deps.db, child, row, this.journalInit(s, child, fixed));
    s.journal = journal;
    if (turnKey) this.engineKeys.set(record.id, turnKey); // 接回的 CLI 手里是这一枚：它的 ask / cron 回调照常验得过
    const turnId = jt?.id ?? null;
    const stream = this.adoptedStream(s, provider, typeof tag["model"] === "string" ? tag["model"] : undefined, turnId ?? s.lastTurnId ?? "adopted");
    s.stream = stream;
    s.streamAdopted = true;
    s.streamProvider = provider;
    // T295 grade #2 · 建流时记进账的家：接回的流报的新 id、轮末刷新的来处都按它记（账上没有 ⇒ 不记，下次起流按没有来处补 / 不续）
    s.streamHome = resumeHomeFromTag(tag["home"]) ?? undefined;
    const turn = turnId ? this.beginAdoptedTurn(s, turnId, facts, stream) : null;
    // 清单里已经没有这个会话（`listed:false`）：attach 必然被拒、这一轮马上按接不回收尾 —— 它的队列项不扣下，由启动对账照常重排
    s.adoptedQueueItems = turn && listed ? (Array.isArray(facts["queueItems"]) ? facts["queueItems"].filter((x): x is string => typeof x === "string") : []) : [];
    const replayable = !jt || jt.replayable;
    const replay: SeatReplay | null = jt && replayable
      ? {
          from: jt.off,
          to: row.seen_out,
          readPage: (from, limit) => this.deps.db.seatOutputPage(row.ch, from, row.seen_out, limit),
          splits: jt.splits.map((sp) => ({ at: sp.at, apply: () => this.replaySplit(s, jt.id, sp.replyId) })),
        }
      : null;
    log.warn("engine session reattached after a Studio restart", { projectId: record.id, ch: row.ch, turnId, provider, replayable, ...(jt?.unreplayable ? { unreplayable: jt.unreplayable } : {}), replayBytes: replay ? replay.to - replay.from : 0, splits: jt?.splits.length ?? 0, queueItems: s.adoptedQueueItems, seenOut: row.seen_out });
    // 不能重放的轮：句柄照接（会话认领下来，不当无主收），但这一轮不交给会话 —— 当场按重启中断收尾，CLI 收掉（exit-attribution 同一条路）
    const handed = replayable ? turn : null;
    try {
      if (stream instanceof CodexAppSession) {
        const threadId = typeof facts["sessionId"] === "string" ? facts["sessionId"] : this.sessionIdForProvider(record.id, "codex");
        if (!threadId) {
          // 没有 thread id 就没法认 codex 的通知 —— 收掉，按接不回处理（上一个进程写的席位配置目录一并删，1-8）
          journal.close();
          child.killWithIntent("SIGTERM", "orphan_sweep");
          void SeatFileSet.adopt({ projectId: record.id }, tag["seatFiles"])?.remove();
          if (turn) turn.reject(new Error("adopted codex session has no thread id on record"));
          return true;
        }
        // 空闲的 app-server（两轮之间、账上没有在飞轮）也要接：它的进程身份没有 ambient 轮可取，owner 落成 `adopted:<ch>`
        stream.adopt({ child, journal, base: row.seen_out, replay, threadId, turn: handed, openElicitations: jt?.elicitations ?? [], seatFiles: tag["seatFiles"], ownerTurnId: turnId ?? `adopted:${row.ch}`, billing: tag["billing"] === "platform" });
      } else if (stream instanceof GeminiAcpSession) {
        const sessionId = typeof facts["sessionId"] === "string" ? facts["sessionId"] : this.sessionIdForProvider(record.id, "gemini");
        if (!sessionId) {
          // No ACP session id on record: updates cannot be matched to a session. Swept like a session that cannot be reattached.
          journal.close();
          child.killWithIntent("SIGTERM", "orphan_sweep");
          void SeatFileSet.adopt({ projectId: record.id }, tag["seatFiles"])?.remove();
          if (turn) turn.reject(new Error("adopted gemini session has no session id on record"));
          return true;
        }
        stream.adopt({ child, journal, base: row.seen_out, replay, sessionId, turn: handed, seatFiles: tag["seatFiles"], ownerTurnId: turnId ?? `adopted:${row.ch}`, effectiveModel: tag["effectiveModel"], accountId: resumeHomeFromTag(tag["home"])?.account });
      } else {
        // 归因按落账定：平台额度 / 自建端点的进程 ⇒ null（网关 / 端点的拒绝不是 Claude 账号的额度），否则 claude —— 不看此刻的目录与设置
        (stream as CliStreamSession).adopt({ child, journal, base: row.seen_out, replay, turn: handed, seatFiles: tag["seatFiles"], usageProvider: tag["billing"] === "platform" || provider === "custom" ? null : "claude", billing: tag["billing"] === "platform" });
      }
    } catch (err) {
      // 接回这一个会话时抛了（任何一行）：只收掉**这一个**、按接不回收尾 —— 绝不让异常穿出去把整轮启动对账判失败
      // （那会把这个 Space 全部项目的引擎轮锁到下次干净重启，而下次重启同一行还会再抛：saturn 2026-10-04 就是这样锁死的）。
      const reason = err instanceof Error ? err.message : String(err);
      log.error("engine session reattach threw; this session is swept instead of failing the whole reconcile", { projectId: record.id, ch: row.ch, turnId, provider, err: reason.slice(0, 300) });
      journal.close();
      child.killWithIntent("SIGTERM", "orphan_sweep");
      void SeatFileSet.adopt({ projectId: record.id }, tag["seatFiles"])?.remove();
      s.stream = null;
      s.streamAdopted = false;
      if (turn) turn.reject(Object.assign(new Error(`this turn could not be reattached (${reason}); interrupted by the Studio restart`), { code: "ERESTART_UNREPLAYABLE" }));
      return true;
    }
    if (turn && !replayable) {
      journal.turnEnded();
      turn.reject(Object.assign(new Error(`this turn's output could not be reattached (${jt?.unreplayable ?? "not replayable"}); interrupted by the Studio restart`), { code: "ERESTART_UNREPLAYABLE" }));
      void stream.cancel(0, "adopted_unreplayable");
    }
    return true;
  }

  /** 接回的轮还在跑的那几个队列项（启动对账不还原它们，MAJOR 7）。 */
  adoptedQueueItemIds(): Set<string> {
    const out = new Set<string>();
    for (const s of this.states.values()) for (const id of s.adoptedQueueItems ?? []) out.add(id);
    return out;
  }

  /** 接回的轮收尾：它服务的队列项交给编排器还原（studio.ts 接到 `AutoRunOrchestrator.settleAdoptedItems`）。`interrupted` = 人在这一轮上按了停（重启续跑就不续）。 */
  adoptedTurnSettled: ((projectId: string, queueItemIds: readonly string[], outcome: "finished" | "failed", interrupted: boolean) => void) | null = null;

  private settleAdoptedItems(s: ProjState, outcome: "finished" | "failed"): void {
    const items = s.adoptedQueueItems ?? [];
    s.adoptedQueueItems = [];
    if (!items.length) return;
    try {
      this.adoptedTurnSettled?.(s.record.id, items, outcome, s.interruptRequested);
    } catch (err) {
      log.warn("adopted turn queue settle failed", { projectId: s.record.id, items, err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 重放走到切段点（MINOR 9）：与 rotateReplyMessage 同一套冲刷序列，然后换到账上记着的那条新消息（它可能已经落过库）。 */
  private replaySplit(s: ProjState, turnId: string, replyId: string): void {
    if (s.turn.turnId !== turnId || s.reply.id === replyId) return;
    const segmentRaw = s.controlGate?.cut() ?? "";
    this.flushDelta(s, turnId);
    this.closeReplyToolGroup(s, turnId);
    this.persistAssistantTextProgress(s, turnId);
    this.deliverSegment(s, turnId, segmentRaw, s.reply);
    const existing = this.deps.db.getChatMessage(replyId);
    s.reply = { id: replyId, parts: [], attachments: [], first: !existing, createdAt: existing?.createdAt ?? 0 };
  }

  private adoptedProvider(raw: unknown): EngineProvider {
    return (MODEL_PROVIDERS as readonly string[]).includes(raw as string) ? (raw as EngineProvider) : "claude";
  }

  /**
   * 引擎席构造选项里「spawn 与接回都要」的那一截：身份 / 相位 / 目录 / 模型 / 额度归因 / 停滞看门狗 / **轮内追加门** / 插件确认卡 / 回调。
   * 两个构造点共用这一份（chat-stream U4a：追加门在引擎席恰开一处）。
   * 追加门（2026-09-16，Ethan 拍板：DESIGN 等非 MAINTAIN 阶段的聊天轮也要能「并进这一轮」）：门开在会话上，**什么时候真并入**由
   * `EngineChatRouter.canAbsorb` 把关（只并聊天起的前台轮与它带起的前台 plan 续航轮；Auto-Run 运行态 / FIFO 前有持有 / cron /
   * 轮外续跑链 / review · gate 起的轮一律持有）—— Auto-Run 轮结构上仍收不到追加：唯一会往这扇门写帧的调用方在那些轮里根本不登记在途轮（`live` 表），见
   * `canAppendToTurn`。插件确认卡（claude 席忽略这三位）：发起页 = 当轮输出页（Auto-Run 轮 = 任务页、聊天引擎轮 = 触发消息的页），
   * 卡与授权链接 / 留痕同页（AUDIT c0b3b7df #1）。
   */
  private engineSeatCommon(s: ProjState, provider: EngineProvider, model: string | undefined, turnId: string) {
    const projectId = s.record.id;
    // T318 B4 · 这只进程上答过的卡（每只进程一份，新建 / 接回都换新）：askAttributionOf 的 turnRef 记进来，收尾行带 `asks`
    const askTally = new AskTally();
    s.streamAskTally = askTally;
    return {
      // T318 B4 · 引擎席的收尾行只补这一格（其余宿主格引擎席本来就没有）：记下了的短卡 `ask answered` 由它承载
      closeContext: () => askTally.closeFields(),
      // T57/T70/B35：身份源仍由项目会话单点提供。Codex 在 spawn 时冻结 owner，只在
      // sendMessage/sendCommand 真派发时更新 served；这里的动态 current 仅供 atTurnId 观察。
      // 持久 Codex thread id 不能顶这些字段：同一 thread 会被不同进程/不同 pass 反复 resume。
      projectId,
      currentTurnId: () => (s.turn.activity === "idle" ? null : (s.turn.turnId ?? null)),
      // T186 · 退出行的第三格。**不能把上面那句改成 `?? lastTurnId` 了事** —— `currentTurnId`
      // 的契约就是「没在跑就返回 null」，MCP 告警等调用点要的正是这个活读数（staff 席把它
      // 写成了明文契约）。归属另走 `ServedIdentity`（会话层单点），相位从编排器现取。
      phaseOf: () => this.deps.autoRunPhaseOf?.(projectId) ?? null,
      cwd: s.record.path,
      model,
      // audit @ 2deeb563 F2 · 额度归因：自建端点 ⇒ null（撞限只落日志，不进切号 / 重启的自愈闸）；Codex 传输忽略
      usageProvider: cliUsageProviderOf(provider),
      // B26 · 进展语义停滞看门狗（默认 30min，见 cli-session DEFAULT_STALL_TIMEOUT_MS）
      stallTimeoutMs: STALL_TIMEOUT_OVERRIDE_MS,
      allowMidTurnUserInput: true,
      pluginHost: this.deps.codexPluginHost,
      pluginHostSeat: "engine" as const,
      pluginHostRoom: () => s.turnRoom,
      callbacks: this.buildCallbacks(s, turnId, provider),
    };
  }

  /** 这只席位的传输（三选一）：codex ⇒ app-server；gemini ⇒ ACP；claude 与自建端点 ⇒ Claude CLI。mock 引擎一律是回放脚本（Claude 流协议）。 */
  private sessionClassFor(provider: EngineProvider): typeof CliStreamSession | typeof CodexAppSession | typeof GeminiAcpSession {
    if (this.deps.cfg.engine === "mock") return CliStreamSession;
    return provider === "codex" ? CodexAppSession : provider === "gemini" ? GeminiAcpSession : CliStreamSession;
  }

  /** 接回的流：spawn 用的那些参数已经用过了，这里只给解析、看门狗与回调要的那几项。 */
  private adoptedStream(s: ProjState, provider: EngineProvider, model: string | undefined, turnId: string): EngineSession {
    const common = this.engineSeatCommon(s, provider, model, turnId);
    return new (this.sessionClassFor(provider))(common);
  }

  /** 按 runTurn 起轮的样子摆好接回的那一轮（同一个 turnId / 回复消息 / 输出页），返回交给会话的收尾回调。 */
  private beginAdoptedTurn(s: ProjState, turnId: string, facts: Record<string, unknown>, stream: EngineSession) {
    s.busy = true;
    s.interruptRequested = false;
    s.turnRawText = "";
    s.anomalyEvidence.reset();
    s.turnText = "";
    s.persistedTextLen = 0;
    s.lastTurnUsage = undefined;
    s.deltaBuf = "";
    s.turnRoom = typeof facts["room"] === "string" ? facts["room"] : null;
    s.lastTurnOrigin = legacyAskOrigin(facts["origin"]) === "engine-chat" ? "engine-chat" : "other"; // 升级前的 facts 记 "mention"
    // 接回的是同一轮：替谁跑没变（卡面归属 + browserFor 云浏览器准入都随账回来）
    s.askAttribution = adoptedAttributionOf(facts["attribution"]);
    // 回复消息沿用上一个进程那一条（接回的轮从起点重放，parts 从头重建 ⇒ 同 id 原地覆盖成完整的一条，不重复、不缺）
    const replyId = typeof facts["replyId"] === "string" ? facts["replyId"] : newId("m");
    const existing = this.deps.db.getChatMessage(replyId);
    s.reply = { id: replyId, parts: [], attachments: [], first: !existing, createdAt: existing?.createdAt ?? 0 };
    this.openControlGate(s, turnId);
    s.lastTurnId = turnId;
    s.turnBeganAt = Date.now();
    // 接回的是一次 /compact：它的产出是摘要，不进聊天（与 compactContext 同一个开关）；收尾只复位压缩态
    s.compactTurn = facts["compact"] === true;
    this.setTurn(s, { activity: "thinking", turnId, startedAt: Date.now() });
    this.deps.broadcastProjects();
    return {
      resolve: (out: { text: string }) => void this.finishAdoptedTurn(s, turnId, out.text, stream),
      reject: (err: Error) => this.failAdoptedTurn(s, turnId, err, stream),
    };
  }

  /** 接回的 /compact 收尾：复位压缩态（结果以 CLI 的 compact 事件为准，与 compactContext 同口径）。 */
  private endAdoptedCompact(s: ProjState): boolean {
    if (!s.compactTurn) return false;
    s.compactTurn = false;
    s.ctx.compacting = false;
    this.broadcastCtx(s);
    return true;
  }

  private async finishAdoptedTurn(s: ProjState, turnId: string, finalText: string, stream: EngineSession): Promise<void> {
    if (s.turn.turnId !== turnId) return;
    this.settleAdoptedItems(s, "finished");
    if (this.endAdoptedCompact(s)) {
      s.busy = false;
      if (s.stream === stream && !stream.isAlive) s.stream = null;
      s.askAttribution = { origin: "engine" };
      this.setTurn(s, { activity: "idle" });
      this.settleIdle(s);
      return;
    }
    const completeRaw = this.gateFinalText(s, finalText);
    this.flushDelta(s, turnId);
    if (s.stream === stream) this.confirmResumeOrigin(s, s.record.id, stream);
    if (s.stream === stream && !stream.isAlive) s.stream = null;
    try {
      await this.publishTurnEnd(s, turnId, completeRaw, s.interruptRequested); // 放锁在它里面（交付附件之后）
    } finally {
      log.info("reattached engine turn finished", { projectId: s.record.id, turnId, interrupted: s.interruptRequested });
      s.askAttribution = { origin: "engine" }; // runExclusive 的 finally 同一手：轮外不再替谁跑
      this.settleIdle(s);
    }
  }

  private failAdoptedTurn(s: ProjState, turnId: string, err: Error, stream: EngineSession): void {
    if (s.turn.turnId !== turnId) return;
    this.settleAdoptedItems(s, "failed");
    this.endAdoptedCompact(s);
    this.flushTurnOnError(s, turnId);
    s.busy = false;
    if (s.stream === stream && !stream.isAlive) s.stream = null;
    const msg = err.message;
    // 这一轮随上一个 Studio 一起结束：attach 被拒（会话在接入端上已经没了）/ 链路断了等不回 / 账上这一轮不能重放（MAJOR 5）
    const unreplayable = (err as { code?: unknown }).code === "ERESTART_UNREPLAYABLE";
    const lost = unreplayable || /no session|EUNREACHABLE|could not be reattached|not reattached|agent link lost/i.test(msg);
    if (s.interruptRequested) {
      this.markInterrupted(s, { tone: "danger", icon: "stop" }, "this turn was stopped");
    } else if (unreplayable) {
      this.persistSystem(s.record.id, "This turn was interrupted by a Studio restart — its output was too large (or incomplete) to reattach, so it could not be resumed. Send it again to redo it (the session keeps its context).", { tone: "danger", icon: "alert" });
    } else {
      const text = lost ? `Turn ended after a Studio restart: 工作机连不上/接入端已收掉 (${truncate(msg, 300)})` : `Turn failed: ${truncate(msg, 500)}`;
      this.persistSystem(s.record.id, text, { tone: "danger", icon: "alert" });
    }
    log.warn("reattached engine turn ended abnormally", { projectId: s.record.id, turnId, lost, reason: redactSecrets(msg).slice(0, 300) });
    s.askAttribution = { origin: "engine" };
    this.setTurn(s, { activity: "idle" });
    this.deps.broadcastProjects();
    this.settleIdle(s);
  }

  /**
   * 记录审计（与对话席同一个判据 `auditRecordTurn`）：本轮改过的记录过了清理线、删掉了看起来还没结的条目，在下一轮开头点名
   * （删多了同样是漂移）。完整轮、中断轮、不再重试的失败轮都走这里。点名落 kv `engine-record-note:<id>`，重启不丢。
   * 有点名返回 true。
   */
  private async noteRecordAudit(s: ProjState, base: RecordTurnBaseline): Promise<boolean> {
    const projectId = s.record.id;
    try {
      const note = buildRecordTurnNote(await auditRecordTurn({ projectId }, s.record.path, base), base.head);
      if (!note) return false;
      s.pendingDocReminder = `${note}\n\nThe user's new request for this turn follows:`;
      this.deps.db.kvSet(`engine-record-note:${projectId}`, s.pendingDocReminder);
      return true;
    } catch (err) {
      log.warn("record audit failed", { projectId, err: String(err) });
      return false;
    }
  }

  /** 活的 stream 直接复用（换回调）；死的按 kv 里的 session id resume。 */
  /** 2026-09-24 uid 隔离：共享域上下文经单元助手读目录 ⇒ async（两个调用方 compactContext / runTurn 本就 async）。 */
  private async ensureStream(s: ProjState, turnId: string): Promise<EngineSession> {
    const { record } = s;
    const projectId = record.id;
    // 规划窗口 → planModel；其余一律 Dev 所属模型
    const usePlan = this.isPlanWindow(record);
    const cfg = this.deps.cfg;
    const meta = this.deps.db.getProjectMeta(projectId);
    const model = usePlan ? (meta.designModel ?? cfg.planModel) : (meta.model ?? cfg.model);
    // 规划轮 Effort 独立配置（默认 xhigh）：架构/计划质量优先。audit @ 2deeb563 F0 · 实参按活目录归一（与 sessionInfoOf 端出值同口径）；
    // 在复用守卫之前算好：活流的 --effort 与本轮重算值不符就重建（audit @ ee8d3214 R0）。
    const effort = effortForModel(model, resolveClaudeEffort(usePlan ? (meta.designEffort ?? cfg.planEffort) : (meta.effort ?? cfg.effort)), currentCatalog());
    const subagentFloor = subagentFloorSection(meta, cfg);
    const provider = this.providerForModel(model);
    if (this.switchCtxProvider(s, provider)) this.broadcastCtx(s);
    // 2026-09-22 · 自建端点的 env 同样停在 spawn 那一刻：管理员改了 endpoint / key ⇒ custom 流下一轮前重建；
    // 2026-10-25 · claude / codex 这格放计费段的版本：owner 切了平台额度 / 订阅、或换了 key ⇒ 下一轮前重建（旧进程还按旧的计费源跑）
    const modelConfigRev = provider === "custom" ? modelConfig().revision() : platformBillingRevision();
    // Review 的 env / key 同样停在 spawn 那一刻：同一条自建 Review model 换了端点或 key ⇒ 下一轮前重建（键里只有修订号，没有秘密）
    const reviewKey = reviewSeatKey(meta, cfg);
    // W6 · 凭据版本（`seatCredentialRevision`）：每个席位都带 claude + codex 两家的账号凭据（自建端点流也带改名的 claude 令牌与 CODEX_HOME
    // 给独立跑手，它的 endpoint / key 另走 modelConfigRev）⇒ 切这两家任一家的号都重建；Gemini 席再算上 gemini。别的席位带的 `GENKIAI_AGY_HOME`
    // 是一条路径固定的指针（接入端换它指向的账号），值不随切号变 ⇒ 切 gemini 的号不让它们重建
    const credRev = seatCredentialRevision(provider);
    // 2026-09-17 · 共享域上下文：每次取流**只算一次**（指纹比对 / 提示段 / --add-dir / --settings 四处同一份）。
    // 主项目入域只拿域目录（挂载 + 提示段，不写 settings；没入域 ⇒ 空上下文、指纹 "none"）—— domains/seat.ts 文件头。
    // enforceable：claude CLI / mock 引擎会执行 --settings deny；Codex / Gemini 不读 settings ⇒ 兄弟项目不挂（review #9）。
    const dctx = await this.domainContextFor(record, seatEnforcesSettings(provider, cfg.engine));
    // W7（决议 41 ②）· 单元私有 library：先以单元身份扫私有根进缓存（清单 / --add-dir / --mcp-config 同源）；指纹进复用判据
    const unit = unitScopeOf(projectId);
    await primeSeatLibrary(unit);
    const unitLibKey = unitLibraryKey(unit); // 指纹 + 实际选中的 config（审 #1 [1]）
    if (s.stream?.isAlive && s.streamAdopted) {
      // 1-3 · 接回的流只负责把那一轮跑完：它的 --model / --settings / 共享域 / 凭据是上一个进程定的，这里比不了 ⇒ 换新进程
      const st = s.stream;
      s.stream = null;
      s.streamAdopted = false;
      void st.cancel(0, "adopted_retire");
    }
    if (s.stream?.isAlive) {
      // 精度兜底：存活流的模型身份与当前窗口不符（边界事件竞态）→ 强制重建。
      // T165：Library 策略翻转（勾选/档位）也算 —— 旧流的 skills 注入与 --mcp-config
      // 是按旧生效集合拼的，下一轮必须换新流（resume 保上下文）。
      // 2026-09-17 · 共享域**结构**指纹变化（addDirs / deny 文件 / 域身份与成员 / 兄弟身份与挂载状态 / enforceable / domainRevision —— 链、
      // 解链、crossRead、别人建域或退役域、管理面的域内写入）同理：活流的 --add-dir 与 deny 文件停在 spawn 那一刻。
      // 提示段正文不进指纹：席位自己往域内写文件（LOG.md 追加）不触发重建（review #13 改正措辞）。
      // CancelReason 归 cli-session.ts ⇒ 复用 "bindings_rebuild"（同一语义：席位环境要换新进程才到；2026-09-24 · Space 级绑定已删，名字只剩这层语义）。
      const domainChanged = s.streamDomainKey !== dctx.fingerprint;
      const modelConfigChanged = (s.streamModelConfigRev ?? 0) !== modelConfigRev;
      // Review 的复用键（自建端点传输的修订号在里面）变了：旧流 env / secrets 里的 Review 传输停在 spawn 那一刻 ⇒ 重建
      const reviewKeyChanged = (s.streamReviewKey ?? "") !== reviewKey;
      // W6（决议 40 ④）· 凭据版本变了（切号 / 重签 / 令牌 401）：旧流的 CLAUDE_CONFIG_DIR / 令牌 / CODEX_HOME 停在 spawn 那一刻 ⇒ 重建。
      const credChanged = s.streamCredRev !== credRev;
      // W7 · 席位自己装 / 删了私有 skill / MCP：旧流的清单与 --mcp-config 停在 spawn 那一刻 ⇒ 重建
      const unitLibChanged = s.streamUnitLibKey !== unitLibKey;
      // audit @ ee8d3214 R0 · 实参级比对：项目设置 / 目录（含被继承的 effort 被裁掉）任何一路让本轮 --model/--effort 变了都重建；
      // 系统提示词里的子代理下限段同理（2026-10-05）
      const settingsChanged = s.streamModel !== model || s.streamEffort !== effort || s.streamSubagentFloor !== subagentFloor;
      const policyRev = libraryPolicy().revision();
      const libraryRev = libraryFolderRevision();
      if (settingsChanged || (s.streamKind === "plan") !== usePlan || s.streamProvider !== provider || s.streamPolicyRev !== policyRev || s.streamLibraryRev !== libraryRev || domainChanged || modelConfigChanged || reviewKeyChanged || credChanged || unitLibChanged) {
        const st = s.stream;
        s.stream = null;
        // T318 B1 · 哪几格变了随 cancel 交下去，并进这只进程的 `CLI closed` / `Codex app-server closed`（rebuild.changed）
        const rebuild = rebuildFacts(
          { model: s.streamModel ?? null, effort: s.streamEffort ?? null, subagentFloor: s.streamSubagentFloor ?? null, plan: s.streamKind === "plan", provider: s.streamProvider ?? null, policyRev: s.streamPolicyRev ?? null, libraryRev: s.streamLibraryRev ?? null, domainKey: s.streamDomainKey ?? null, modelConfigRev: s.streamModelConfigRev ?? null, reviewKey: s.streamReviewKey ?? null, credRev: s.streamCredRev ?? null, unitLibKey: s.streamUnitLibKey ?? null },
          { model, effort, subagentFloor, plan: usePlan, provider, policyRev, libraryRev, domainKey: dctx.fingerprint, modelConfigRev, reviewKey, credRev, unitLibKey },
        );
        void st.cancel(0, domainChanged || modelConfigChanged || reviewKeyChanged || credChanged || unitLibChanged ? "bindings_rebuild" : "model_rebuild", { rebuild });
      } else {
        s.stream.updateCallbacks(this.buildCallbacks(s, turnId));
        return s.stream;
      }
    }
    // T295 · 起流前比对来处：id 是另一个账号的家目录里记下的 ⇒ 这次不续（transcript 不在新家里，`--resume` 必败），新会话 + 聊天历史回放。
    // 不清 id：切回原账号时它还续得上；新会话一报 id 就覆盖它。
    // review #1 · 账号只取这一次：下面交给会话的 `seatAccount` 钉住 spawn 的 tag.account，来处 / 失败行 / 凭据版本都用它 ——
    // 切号落在这里到 spawn 之间的 await 缝里，这只流也整只按取到的账号走，下一轮凭据版本对不上再重建。
    // 没有来处的 id（T295 之前存下的 / 旧账接回的流报的）先补一次（接入端找 transcript 在哪个账号目录），补上的落回兄弟键 —— 失败行也读它；
    // 补不上 ⇒ 不续（engine/resume-origin.ts 头注释），新会话一报 id 就覆盖它
    let resumeSessionId = this.sessionIdForProvider(projectId, provider) ?? undefined;
    const known = this.resumeOriginOf(projectId, provider, resumeSessionId);
    // 三家同一条路：gemini 的帧只发给声明了 `account.locate-session` 与 `account.antigravity` 的接入端（recoverResumeOrigin 里把关），否则 `agent_unsupported` ⇒ 不续
    const accountProvider = accountProviderOf(provider);
    const recovered = !resumeSessionId ? null : await recoverResumeOrigin(accountProvider, resumeSessionId, { projectId }, known);
    const origin = recovered?.origin ?? null;
    if (origin && origin !== known) this.deps.db.kvSet(`cli-session-origin:${provider}:${projectId}`, encodeResumeOrigin(origin.id, origin, origin.savedAt));
    const pin = pinSeatAccount(accountProvider);
    const home = resumeHomeOf(pin, { projectId });
    if (recovered?.reason) {
      log.info("resume skipped: origin unknown", { projectId, turnId, provider, sessionId: resumeSessionId, accountId: home.account, reason: recovered.reason });
      resumeSessionId = undefined;
    } else if (accountSwitched(origin, home)) {
      log.info("resume skipped: account switched", { projectId, turnId, provider, sessionId: resumeSessionId, from: origin.account, to: home.account, resumeAgeMs: resumeAttribution(origin, home).resumeAgeMs });
      resumeSessionId = undefined;
    }
    // Keep installed capability discovery and seat-root authority upfront; disclose installation,
    // scheduling and delivery procedures through this stream's authenticated context tool.
    // 1-8 · 提示词里点名的路径也是机器路径（PROTOCOL §3）：与下面 `--settings` 的规则同一个翻译口（seatRulePath = machinePathFor）——
    // 按 Studio 的布局写，拆分形态下 AI 读到的项目根是 `<dataDir>/work-machine/projects/<id>` 这种路由用的名字，而它的 cwd 在工作机的布局下。
    // 下面各段照旧给 Studio 视角的路径，渲染的那一刻经它换；控制面自己的路径（<repoRoot>/config、data）交给远程工作机 ⇒ null ⇒ 那几行不写。
    // 5-2 · 对话 / 定时任务 / Assistant 三席与按需工作流（安装指引）同一个翻译口
    const promptPath = seatRulePath({ projectId });
    const workflows = buildChatWorkflows({ provider: transportOf(provider), fullAccess: true, unit, toMachine: promptPath });
    const skillsCtx = [buildSkillsContext(cfg.skillsRoot, record.isMain ? "main" : "project", unit, promptPath), buildSeatRootContext()]
      .filter(Boolean)
      .join("\n\n");
    // B30：cfg.uploadsDir 是全局上传根；引擎 prompt 只能收到当前项目分区。
    // 在掌握 projectId 的调用侧只解析一次，避免 prompt formatter 再猜边界层级。
    const projectUploadsDir = resolveProjectUploadsDir(cfg.uploadsDir, projectId);
    // 2026-09-24 · 从前这里取一次 Space 级绑定的租户凭据（CF/AWS/GCP/GitHub）交给 seatSecrets 通道；绑定已删，引擎席暂无 seatSecrets 来源。
    // Studio 不读也不交 CF token；环境里就算有 CLOUDFLARE_API_TOKEN，接入端对席位二进制也一律剥掉（席位环境白名单里没有它，任何形态），只有 seatSecrets 指名通道到得了 ——
    // 所以提示词的 Tech Stack 段只说「用 wrangler login」。
    // 1-8（待转 1-8 清零）· 提示词只点名真在的东西：「在不在」经 entryExists（租户树按父目录身份经接入端问，仓根下的平台目录平台直碰），
    // 不再同步 existsSync —— 拆机之后库 / skills 根在工作机上
    const [libraryPresent, configDirPresent, configJsonPresent, grokSearchPresent, aiCommonBugPresent] = await Promise.all([
      entryExists(cfg.libraryRoot),
      entryExists(resolve(cfg.repoRoot, "config")),
      entryExists(resolve(cfg.repoRoot, "config.json")),
      entryExists(resolve(cfg.skillsRoot, "grok-search")),
      entryExists(resolve(cfg.skillsRoot, "ai-common-bug")),
    ]);
    const systemPrompt = buildStudioSystemPrompt({
      projectName: record.name,
      projectPath: record.path,
      isMain: record.isMain,
      skillsContext: skillsCtx,
      workflowIndex: buildChatWorkflowIndex(workflows, "Engine"),
      // T166 · 公司知识库：定位句 + 清单（每次建流现算 —— 上传后 streamLibraryRev 变化
      // 触发重建，下一次 spawn 的清单必然是新的）
      libraryContext: await libraryContextSection(cfg.libraryRoot, promptPath), // 拆分 1-7：库清单经 unitFsFor 读，async
      libraryRoot: libraryPresent ? cfg.libraryRoot : null,
      // 2026-09-17 · 共享域段 + Restrictions 例外行（与下面的 --add-dir / --settings 同一份 dctx）
      domainContext: domainSeatPromptSection(dctx, promptPath),
      domainAllowanceLines: dctx.allowanceLines,
      timezone: cfg.timezone,
      phaseState: record.isMain ? null : this.deps.phaseStateOf(record),
      repoRoot: cfg.repoRoot,
      // T256 review#1 [major]：放行行里的命令与上面 `skillsCtx` 的 SKILL.md 指针同根（都用 cfg.skillsRoot）。
      skillsRoot: cfg.skillsRoot,
      projectUploadsDir,
      remoteXcodeHost: cfg.xcodeRemote?.target ?? null,
      // 2026-09-26 · 提示词只点名这台机器上真有的东西（租户发布树没有 config/ data/ grok-search，gh / aws 不带凭据）
      seatHost: {
        configDir: configDirPresent,
        configJson: configJsonPresent,
        // gh / aws 的登录在平台用户的家目录里：只有席位就在这台（Studio 同机）、以平台身份跑时才用得上 —— 工作机的事实（同机 + 身份按隔离开关与
        // 固定席位用户判），不看控制机自己的环境（拆分形态的控制机上没有 STUDIO_EXEC_USER，从前 `!seatUser()` 在那里恒真）
        // 2026-10-30 自节点 · 用户自己的机器 / 容器：gh / aws 没有平台凭据，提示词不许声称已登录（§5）
        machineCredentials: !workMachineRemote() && !seatUserFor({ projectId }) && !this.deps.cfg.node,
        grokSearch: grokSearchPresent,
        aiCommonBug: aiCommonBugPresent,
        skillStateRoot: skillStateRootFor({ projectId }, cfg.tenantRoot, cfg.skillsRoot),
        iosSigning: cfg.iosSigning,
      },
      // Live View stage 2 · 引擎席按人指纹：名册口径 = usersForProject（开放团队 ∪ admin，
      // @ 解析同源）；"Submitted by:" 行指认替谁干活。名册变化不触发流重建（低频低危），
      // 下一次 spawn 自然拿到新名册。
      cloudBrowserContext: cloudBrowserPromptSection(null, { standing: true }),
      // 2026-10-05 · 项目设置的子代理下限：停在 spawn 那一刻；改设置由 applySettingsChange 废流，目录变化由上面的 streamSubagentFloor 比对兜
      subagentFloor,
      machinePath: promptPath,
    });
    // T157 · 只带真存在的目录：租户机的发布产物里没有 repoRoot/config、repoRoot/data（产物瘦身），
    // claude 对不存在的 --add-dir 直接拒起
    // T166 · 公司知识库根：库在 cwd 之外才需要挂（默认布局下主项目 cwd=repoRoot 已含库位；
    // STUDIO_LIBRARY_ROOT 覆盖后任何项目都可能在外）—— 挂载判据按结果，不按 isMain
    const libraryOutsideCwd = cfg.libraryRoot !== record.path && !cfg.libraryRoot.startsWith(`${record.path}/`) ? [cfg.libraryRoot] : [];
    // 2026-09-17 · 共享域：域目录（读写）+ crossRead 下的兄弟项目目录（只读，靠 --settings deny 钉住）；
    // helper 已按「在不在」过滤，外层这一道照旧兜底（1-8：existingEntries，与 cron / chat 席同一条；从前是同步 existsSync）。
    // 主项目的 dctx.addDirs 只有它入的域目录（不挂兄弟）。这里是 Studio 视角的路径：spawn 时会话按接入端报的根换成机器路径（machinePathFor）。
    const addDirs = await existingEntries(
      (record.isMain
        ? [...libraryOutsideCwd, ...dctx.addDirs]
        : [cfg.skillsRoot, ...libraryPolicy().customSkillsRoots(unit), resolve(cfg.repoRoot, "config"), resolve(cfg.repoRoot, "data"), ...libraryOutsideCwd, ...dctx.addDirs]
      ).filter((d): d is string => !!d),
    );
    // 2026-09-17 · 生成的 deny 规则（兄弟项目只读 + 秘密排除 + 非成员项目整树 Read 拒）：1-8 起只渲染内容，会话 spawn 前经接入端写进
    // 席位临时区、`--settings` 给工作机上的路径。主项目（不发 deny）/ 无规则 ⇒ null ⇒ 不传（bypassPermissions 照旧为 true；deny 在 bypass 下照样生效）。
    // 规则内容里的路径同样换成工作机上的（seatRulePath，1-8 review major 2）：按 Studio 的布局写，拆分形态下 deny 一条都对不上
    const settings = domainSeatSettingsJson(dctx, seatRulePath({ projectId: record.id })) ?? undefined;
    // 2-7 · 席位侧工具（MCP config 里的 ask-user-server、PATH 里的 genkiai-*）按接入端报的包目录拼：与规则路径同一时刻、同一条链路
    const tools = seatToolPathsFor(cfg, { projectId: record.id });

    const Session = this.sessionClassFor(provider);
    const stream: EngineSession = new Session({
      // 身份 / 相位 / 目录 / 模型 / 额度归因 / 停滞看门狗 / 轮内追加门 / 插件确认卡 / 回调：与接回的流同一份（engineSeatCommon）
      ...this.engineSeatCommon(s, provider, model, turnId),
      systemPrompt,
      boundedContext: true,
      addDirs,
      // Gemini seats do not mount the company Library (gemini-session.ts `libraryDir`)
      ...(provider === "gemini" ? { libraryDir: cfg.libraryRoot, mcpLauncher: mcpLauncherOf(tools) } : {}),
      settings,
      resumeSessionId,
      resumeOrigin: resumeSessionId ? origin : null,
      seatAccount: pin,
      effort,
      // 与对话席同一份（engine/mcp-config.ts）—— 两边各拼一份必然漂开；1-8：内容，spawn 前写进席位临时区
      mcpConfig: mcpConfigJson(cfg, unit, "engine", tools),
      // 期望集合与 config 内容同源（`mcp-config.ts` 里同一个 builder）——
      // 各列一份的话，健康检查会去找一台其实没写进 config 的 server
      expectedMcpServers: expectedMcpServers(cfg, unit),
      // 2026-09-21 · init 工具面对账：引擎席的 ask 卡与阶段闸按名字押在这两个 MCP 工具上
      toolContract: { mcpServer: "genkiai-ask-user", mcpTools: ["ask_user", "phase_gate"] },
      bypassPermissions: true,
      sessionKey: `studio:${projectId}`,
      internalAskUrl: internalAskUrlFor(cfg),
      timezone: cfg.timezone,
      // genkiai-sim（模拟器调试环 CLI）：bin/ 进 PATH + 项目/端口标识，AI 直接 `genkiai-sim <verb>`。
      // 1-8 · review CLI 的合并模型目录：GENKIAI_MODEL_CATALOG_PATH 指席位临时区里那份（工作机上的路径）
      envFiles: reviewEnvFiles(),
      // 自建端点 Review model 的 key：只走 secrets（不进 env 增量）
      seatSecrets: reviewSecrets(meta, cfg),
      extraEnv: {
        ...reviewEnvironment(meta, cfg),
        // 2026-09-22 · 自建端点：Claude CLI 改打 ANTHROPIC_BASE_URL（+ token）；按本轮 model id 反查它那条端点（可多条），claude/codex ⇒ 空
        ...customTransportEnv(model),
        GENKIAI_PROJECT_ID: record.id,
        // main 身份由 registry record 下发；MCP 子进程不得复制项目 id 字面量自行猜。
        GENKIAI_PROJECT_IS_MAIN: record.isMain ? "1" : "0",
        GENKIAI_ENGINE_CONTEXT: "1",
        GENKIAI_STUDIO_PORT: String(cfg.port),
        // **这一枚 nonce 才是"你就是当前这个引擎会话"的凭据**（review #1 major）：
        // `/internal/cron/*` 的写入用它验身。只问"这个项目有没有轮在跑"是不够的 ——
        // 上一个进程留下的僵尸 CLI 手里握着**旧** nonce，机械重试时会被当场拒掉，
        // 而它在"项目此刻恰好有另一轮在跑"时本来能蒙混过关（durable cron 是会天天执行的东西）。
        GENKIAI_TURN_KEY: this.rotateEngineKey(projectId),
        ...(this.deps.notifyUrl ? { GENKIAI_NOTIFY_URL: this.deps.notifyUrl } : {}),
        // 2-7：接入端包里的 bin/（genkiai-* 回环 CLI、sudo / xcodebuild 垫片）—— 工作机上的路径；母舰上就是 Studio 发布树旁边那份
        PATH: `${tools.binDir}:${process.env["PATH"] ?? ""}`,
        // 远程 Xcode 主机：bin/xcodebuild 垫片据此把项目 iOS 构建转到远端执行
        ...(cfg.xcodeRemote ? { GENKIAI_XCODE_HOST: cfg.xcodeRemote.target, GENKIAI_XCODE_ROOT: cfg.xcodeRemote.root, GENKIAI_XCODE_SSH: cfg.xcodeRemote.sshCmd } : {}),
      },
      spawnOverride:
        cfg.engine === "mock"
          ? { command: process.execPath, args: [resolve(cfg.serverRoot, "bin/mock-cli.mjs")] }
          : undefined,
      // 1-3 · 落账（取代从前的 kv `cli-pid:*` pid 账）：spawn 回来当场开账，Studio 被杀时这一轮照跑、重启后按账接回
      // 1-8：配置目录取**这只**会话的（spawn 回来时 s.stream 可能已被换掉；闭包在 spawn 时才跑，stream 早已初始化）
      // T295 grade #2 · 账里记这只流的家（账号 + 单元身份）：Studio 重启后接回的流据此给新 id 记来处（adoptEngine）
      journal: (child, spawn) => this.openJournal(s, provider, model, effort, child, stream.seatFilesDir ?? null, home, spawn.billing),
      spawnTag: { kind: "engine", projectId },
    });
    s.stream = stream;
    s.streamAdopted = false;
    this.engineWorkflows.set(projectId, workflows);
    s.streamKind = usePlan ? "plan" : "dev";
    s.streamProvider = provider;
    s.streamPolicyRev = libraryPolicy().revision();
    s.streamLibraryRev = libraryFolderRevision();
    s.streamUnitLibKey = unitLibKey;
    s.streamModelConfigRev = modelConfigRev;
    s.streamReviewKey = reviewKey;
    // review #1 · 记钉的那个版本（这只流的凭据就是它）：上面取 credRev 之后切了号，下一轮照样认得出要重建
    s.streamCredRev = pin.revision;
    s.streamHome = home;
    s.streamModel = model;
    s.streamEffort = effort;
    s.streamSubagentFloor = subagentFloor;
    s.streamDomainKey = dctx.fingerprint;
    // 无 resume 的新流 = 空 transcript。曾有过会话（cli-session-ever）说明上下文是
    // **丢了**而不是本来没有 —— 首条 prompt 前置聊天历史回放（runTurn 消费）。
    s.replayHistoryPending = !resumeSessionId && !!this.deps.db.kvGet(`cli-session-ever:${projectId}`);
    return stream;
  }

  // ── 回调 → 广播/落库 ───────────────────────────────────────────────────

  private buildCallbacks(s: ProjState, turnId: string, provider: EngineProvider = s.streamProvider ?? "claude") {
    const projectId = s.record.id;
    return {
      onAssistantText: (text: string) => {
        if (s.compactTurn) return; // 压缩摘要产出不进聊天
        if (s.turn.activity !== "responding" && s.turn.activity !== "waiting_user") {
          this.setTurn(s, { ...s.turn, activity: "responding", detail: undefined });
        }
        s.turnRawText += text;
        s.controlGate?.push(text);
      },
      onToolUse: (name: string, input: unknown, outOfTurn?: boolean, toolUseId?: string | null, fromSubagent?: boolean) => {
        if (s.compactTurn) return;
        if (outOfTurn) {
          // 轮外工具活动（bugfind #1 @ 0bca22e 根因环②）：亮灯保留——后台在干活，
          // 用户该看见 activity（收尾由 onOutOfTurnEnd 复位）；但绝不碰前台轮记账：
          // 不 flushDelta/persistAssistantTextProgress（属前台轮），chip 落库不带闭包
          // 旧 turnId，按轮外语义记账（无 turnId + push 标记，与轮外 push 文本同口径）
          const summary = summarizeTool(name, input);
          if (name.includes("ask_user") || name.includes("phase_gate")) return; // ask/gate 有独立事件流
          this.setTurn(s, { ...s.turn, activity: "tool", detail: summary });
          this.persistMessage({
            id: newId("m"),
            projectId,
            authorId: "assistant",
            authorName: "GenkiAI",
            kind: "tool",
            text: summary,
            meta: { tool: name, push: true },
            createdAt: this.nextMessageAt(s),
          });
          return;
        }
        s.anomalyEvidence.recordToolUse(name, input, toolUseId);
        s.controlGate?.finish();
        this.flushDelta(s, turnId);
        // 先把"工具之前刚说的话"收成一个 text part —— 它在 parts 里必须排在这次工具之前
        this.persistAssistantTextProgress(s, turnId);
        const summary = summarizeTool(name, input);
        if (name.includes("ask_user") || name.includes("phase_gate")) return; // ask/gate 有独立事件流
        this.setTurn(s, { ...s.turn, activity: "tool", detail: summary });
        // B16：工具不再各自落一条 `kind:"tool"` 消息，而是**折叠进本轮那条回复内部**
        // 子代理的调用（fromSubagent）照常进 parts，只带 sub 标记：总结行按主/子分组、子代理组紫条
        s.reply.parts = appendToolPart(s.reply.parts, name, summary, Date.now(), fromSubagent === true);
        // 单行滚动位（chat/staff 同一条帧）。msgId = 本轮这条回复的 id（2026-09-26）：ask 作答 / 插话切段后的新段在首段正文前
        // 不发布（B18），客户端靠它知道这次调用属于一条还没上屏的消息 ⇒ 滚动位独立点亮，而不是摸到旧消息（已收口）误让位。
        this.deps.toolUse?.(projectId, turnId, name, summary, s.turnRoom ?? undefined, fromSubagent === true, s.reply.id);
        this.publishReply(s, turnId);
      },
      onToolResult: (toolUseId: string | null, output: unknown, isError: boolean, outOfTurn?: boolean) => {
        if (s.compactTurn || outOfTurn) return;
        s.anomalyEvidence.recordToolResult(toolUseId, output, isError);
      },
      onSessionId: (sid: string) => {
        const prevSid = this.deps.db.kvGet(`cli-session:${provider}:${projectId}`);
        this.deps.db.kvSet(`cli-session:${provider}:${projectId}`, sid);
        // T295 · 新 id 才连同来处一起存（建流时钉下的家；接回的流用账里记的家，账上没有 ⇒ 不记、不猜）。续接时 CLI 先回报的就是被续的那个 id
        // （续接失败也先回报它）：那一刻还不能说它活着，来处原样留给失败行归因；续上了由轮末那一处刷新。
        if (sid !== prevSid && s.streamHome) this.saveResumeOrigin(projectId, provider, sid, s.streamHome);
        // 历史回放的准入闸：本项目**曾经**有过引擎会话（任一 provider）。只置不清 ——
        // 唯一的合法清除点是 New Chat（用户主动要白板，见 resetSession 一带的 kvDel 块）。
        this.deps.db.kvSet(`cli-session-ever:${projectId}`, "1");
        // 被切换/取消的旧流可能迟到上报 session id；只保留其 provider 槽，不得抢回
        // 通用 active 指针。当前 provider 的 UI/session 判断本来就读 provider 槽。
        if (this.effectiveProvider(s.record, s) === provider) {
          this.deps.db.kvSet(`cli-provider:${projectId}`, provider);
          this.deps.db.kvSet(`cli-session:${projectId}`, sid);
        }
        this.broadcastSession(projectId, s.record); // hasSession 即时生效（compact 入口可用性）
      },
      onContextUsage: (u: { model: string; contextTokens: number }) => {
        if (s.compactTurn) return; // 摘要调用的 usage 是旧上下文，不作数
        this.updateProviderCtx(s, provider, (ctx) => {
          ctx.usedTokens = u.contextTokens;
          ctx.model = u.model;
          ctx.updatedAt = Date.now();
        });
      },
      onModelWindow: (model: string, contextWindow: number) => {
        this.updateProviderCtx(s, provider, (ctx) => {
          // modelUsage 可能含子代理模型；只认主会话模型（以 assistant usage 见到的为准）
          if (ctx.model && model !== ctx.model) return;
          ctx.windowTokens = contextWindow;
        });
      },
      // **MCP 缺席不再静默**：init 帧是第一处说这件事的地方（B9 起还有一处 —— 8s 后的
      // `mcp_status` 复核，专治"还在连"被误判成"连不上"）。
      // 两条出口都要走 —— 聊天里人看得见、runLog 里事后追得到（`onMcpProblems` 转给编排器）。
      onMcpProblems: (problems: readonly McpProblem[]) => {
        this.persistSystem(projectId, describeMcpProblems(problems), { tone: "danger", icon: "alert" });
        this.deps.onMcpProblems?.(s.record, problems);
      },
      onCompactStatus: (st: { compacting: boolean; result?: "success" | "failed"; error?: string }) => {
        this.updateProviderCtx(s, provider, (ctx) => {
          ctx.compacting = st.compacting;
          if (!st.compacting && st.result) {
            ctx.lastCompact = { at: Date.now(), ok: st.result === "success", error: st.error };
            if (st.result === "success") {
              // 压缩后的真实占用要等下一轮 usage 才知道 —— 不猜
              ctx.usedTokens = null;
              ctx.updatedAt = Date.now();
            }
          }
        });
      },
      onCompactBoundary: (b: { trigger?: string; preTokens?: number; postTokens?: number }) => {
        this.updateProviderCtx(s, provider, (ctx) => {
          const now = Date.now();
          const prev = ctx.lastCompact;
          ctx.lastCompact =
            prev && now - prev.at < 60_000
              ? { ...prev, preTokens: b.preTokens, postTokens: b.postTokens }
              : { at: now, ok: true, preTokens: b.preTokens, postTokens: b.postTokens };
        });
      },
      onAskUserStateChange: (waiting: boolean) => {
        this.setTurn(s, { ...s.turn, activity: waiting ? "waiting_user" : "thinking", detail: undefined });
      },
      onBackgroundTaskStart: (taskId: string, description?: string, taskType?: string) => {
        s.bgTasks.set(taskId, { id: taskId, description, taskType, startedAt: Date.now(), source: "dev" });
        this.broadcastBg(s);
      },
      onBackgroundTaskProgress: (taskId: string, description?: string, usage?: { totalTokens?: number }) => {
        const t = s.bgTasks.get(taskId);
        if (!t) return;
        s.bgTasks.set(taskId, { ...t, description: description ?? t.description, lastProgressAt: Date.now(), tokens: usage?.totalTokens ?? t.tokens });
        this.broadcastBg(s);
      },
      onBackgroundTaskEnd: (
        taskId: string,
        status: BgTaskEndStatus,
        description?: string,
        source?: "task_updated" | "task_notification",
      ) => {
        this.endBgTask(s, taskId);
        // 只有**真的**后台任务失败才进聊天（2026-08-23 Ethan 拍板）。CLI 给**同步** Bash
        // 也注册 task tracker，而同步调用的非零退出是日常（`grep FAIL` 没找到 = exit 1、
        // `git ls-files --error-unmatch` 查不到 = exit 1、glob 没命中的 `cat`），
        // 轮内当场就被处理掉了 —— 把它播成一条 warn 卡是**纯误报**，实测 24h 内 12 条
        // 无一例外全是同步 Bash。判别口径就在线上：`run_in_background:true` 的终态走
        // `task_updated`，同步 Bash **只有** `task_notification`（上游 stream-json bidi
        // 的不对称，见 cli-session 那处注释）。所以按 source 收口，而不是按描述文本猜。
        if (status === "failed" && source === "task_updated") {
          this.persistSystem(projectId, `Background task failed: ${description ?? taskId}`, { tone: "warn", icon: "alert" });
        }
      },
      onPushAssistantText: (text: string) => {
        // 续跑尾判累计 CLI 原始文本（extract 前）——与 turn resolve 文本同口径。
        // pushTail 在剥标记**之前**累计：轮外通道的 PLAN_CONTINUE 判定靠它，剥了就聋了
        s.pushTail += text;
        const t = stripProtocolMarkers(text).trim();
        if (!t) return;
        if (t.includes(OUTBOUND_ATTACHMENT_MARKER)) void this.persistOutboundPush(s, t);
        else this.persistMessage({
          id: newId("m"),
          projectId,
          authorId: "assistant",
          authorName: "GenkiAI",
          kind: "text",
          text: t,
          meta: { push: true },
          createdAt: Date.now(),
        });
      },
      onOutOfTurnStart: () => {
        s.pushTail = "";
      },
      onOutOfTurnEnd: () => {
        // 轮外收尾清场（bugfind #1 @ 0bca22e 根因环③）：把轮外事件（tool 活动 /
        // ask 收线的 thinking）推高的 activity 复位——灯只在干活期间亮。busy = 有真
        // 前台回合或助手占道在场，它们的生命周期自己管，绝不越权灭灯
        if (!s.busy && s.turn.activity !== "idle") {
          this.setTurn(s, { activity: "idle" });
        }
        const tail = s.pushTail.trim();
        s.pushTail = "";
        // 轮外终结 = 引擎道空闲：唤醒在等 outOfTurnInFlight 的 runExclusive 等锁者
        // （tryHold 在轮外期间把 @ 压进了 held 队列，等的就是这一下）
        this.settleIdle(s);
        // 协议归属：轮外序列属于它前面最近真正跑过的那一轮。只有 engine-chat 轮
        // （plan drive 的唯一合法来源）的轮外收尾才进续跑判定——Auto-Run/review/
        // phase 校正轮的轮外 PLAN_CONTINUE 一律不触发（review#1 major @ dd97acd）
        if (s.lastTurnOrigin !== "engine-chat") return;
        // turnId = 起这条轮外序列的那一轮（同一句归属口径）：续航链撞上限那一行报它。
        // 已知局限（T363 review #1 [3]）：后台任务跑着时又起过一轮、也收尾了，这里的 lastTurnId 是后起的那一轮，不是起后台任务的那一轮
        // （lastTurnOrigin 同样如此）。CLI 不报是哪一轮起的后台任务；要准，得把后台任务 id 映射到起它的轮，再从轮外序列认出是哪个任务。
        if (tail) this.deps.onOutOfTurnSettled?.(s.record, tail, s.lastTurnId);
      },
    };
  }

  private broadcastBg(s: ProjState): void {
    this.deps.broadcast(s.record.id, { t: "bg", projectId: s.record.id, tasks: [...s.bgTasks.values()] });
  }

  /** 终态即删（2026-07-19 T2：Status 只显示活跃任务）——表里只留在跑条目，
   *  结束/失败/孤儿一律移除并广播。engine 侧失败仍有 persistSystem 警告留痕。 */
  private endBgTask(s: ProjState, taskId: string): void {
    if (s.bgTasks.delete(taskId)) this.broadcastBg(s);
  }

  /** 聊天助手轮的后台任务汇报（chat 座席 spawn 的 claude -p 同样会挂 bg Bash）：
   *  与引擎轮共用同一张 bgTasks 表 + 同一条 bg 广播 —— 状态卡两路来源一视同仁。 */
  chatBgTask(record: ProjectRecord, ev: BgTaskReport): void {
    const s = this.stateOf(record);
    if (ev.kind === "start") {
      s.bgTasks.set(ev.taskId, { id: ev.taskId, description: ev.description, taskType: ev.taskType, startedAt: Date.now(), source: "chat" });
      this.broadcastBg(s);
      return;
    }
    if (ev.kind === "progress") {
      const t = s.bgTasks.get(ev.taskId);
      if (!t) return;
      s.bgTasks.set(ev.taskId, { ...t, description: ev.description ?? t.description, lastProgressAt: Date.now(), tokens: ev.tokens ?? t.tokens });
      this.broadcastBg(s);
      return;
    }
    // ev.status（completed/failed/stopped/orphaned）只描述来源事件，表层行为统一为移除
    this.endBgTask(s, ev.taskId);
  }

  /**
   * 聊天助手轮的上下文占用并入引擎同一张 ctx 状态（Status 的 ContextRow 靠它）。
   *
   * 为什么必须有这条道（2026-08-18）：主项目聊天恒走 ChatAssistant、MAINTAIN 子项目聊天同理，
   * 那条路径此前从不上报 usage —— 引擎 ctx 槽一旦被 New Chat 清空（`newConversation` 删
   * `ctx:*`/`cli-session:*` 是它的既定契约），只有下一次 Auto-Run 引擎轮才会重新灌数据，
   * 队列空着时 Status 的 ctx 行就永远停在「—」。子项目聊天轮本身就是引擎轮所以没这个洞。
   *
   * 槽按**发帧的 Chat 流**的 provider 归（`ev.provider`，assistant 按 `want.provider` 带上）：custom（自建端点）同样是
   * CLI 流式路径 ⇒ 归 custom 槽；gemini 的对话流（ACP 会话自己报用量）归 gemini 槽；其余归 claude（codex 聊天走 app-server 不经此路径，万一带 codex 也按 CLI 传输归 claude）。
   * 不按 `effectiveProvider`（那是 Design/Dev 引擎席的）——audit @ edfc7a7a F2：Dev=claude + Chat=custom 时自建模型的
   * 用量曾写进 `ctx:claude:<pid>` 并当 Claude 上下文展示，反过来 Claude 聊天用量写进 custom 槽，而且是落盘的。
   * 与引擎轮交错时 last-writer-wins —— 该行语义本就是「最近一轮会话的占用」。
   */
  chatCtx(record: ProjectRecord, ev: ChatCtxReport): void {
    const s = this.stateOf(record);
    const slot: EngineProvider = ev.provider === "custom" || ev.provider === "gemini" ? ev.provider : "claude";
    this.updateProviderCtx(s, slot, (ctx) => {
      if (ev.kind === "usage") {
        ctx.usedTokens = ev.contextTokens;
        ctx.model = ev.model;
        ctx.updatedAt = Date.now();
      } else {
        // 与引擎席 onModelWindow 同一过滤：modelUsage 可能含子代理模型，只认主会话模型
        if (ctx.model && ev.model !== ctx.model) return;
        ctx.windowTokens = ev.contextWindow;
      }
    });
  }

  private flushDelta(s: ProjState, turnId: string): void {
    if (s.deltaTimer) {
      clearTimeout(s.deltaTimer);
      s.deltaTimer = null;
    }
    if (!s.deltaBuf) return;
    const text = s.deltaBuf;
    s.deltaBuf = "";
    this.deps.broadcast(s.record.id, {
      t: "delta",
      projectId: s.record.id,
      turnId,
      text,
      ...(s.turnRoom && s.turnRoom !== "chat" ? { room: s.turnRoom } : {}),
    });
  }

  /** 每次落 turn 都从 `queueWaiters` 重新盖一次 `queued` 章 —— 它是**引擎道的排队事实**，
   *  不属于任何一轮：轮末那次 `setTurn({activity:"idle"})` 传的是全新对象，不在这里补盖
   *  就会把"还有人在等锁"一起抹掉，灯灭一拍再亮（bugfind #1）。反向同理：计数归零后残留的
   *  旧 `queued: true` 必须摘掉，否则灯永远熄不了。 */
  private stampQueued(s: ProjState, turn: TurnState): TurnState {
    // B22：两个事实源取或——锁等待者（常规等锁）+ mention 排队/持有（Auto-Run 运行态期间
    // drain 不挂锁 waiter，灯靠后者维持；hasQueued 为假时照旧摘章，灯能灭）。
    const lit = s.queueWaiters > 0 || (this.deps.externalQueued?.(s.record.id) ?? false);
    if (lit) return turn.queued === true ? turn : { ...turn, queued: true };
    if (turn.queued === undefined) return turn;
    const { queued: _dropped, ...rest } = turn;
    return rest;
  }

  /** B22：mention 路由在 Auto-Run 运行态持有新 @（不挂锁 waiter）时重播一次当前 turn ——
   *  「接单即亮」的那一帧由这里发出（stampQueued 会盖上 externalQueued 的章）。 */
  replayQueuedLamp(projectId: string): void {
    const s = this.states.get(projectId);
    if (s) this.setTurn(s, s.turn);
  }

  private setTurn(s: ProjState, turn: TurnState): void {
    // 收尾唯一咽喉：回 idle 时把刚结束那一轮的工具滚动位从 hub 熄掉（读旧值须在覆盖之前）
    if (turn.activity === "idle" && s.turn.turnId) this.deps.toolTurnEnded?.(s.record.id, s.turn.turnId);
    // 二调：turn 帧带上本轮输出页——客户端把三点与「页正忙」钉在正确的页上。
    // 引擎轮 = turnRoom（起轮时单点定值）；外部占道段（externalTurn）= 占道方自报的
    // externalRoom（cron 席 = task 房），没报才回落对话席锚定页——cron 席从不钉
    // chatTurnRoom，旧写法一律回落主对话，主 chat 假 typing 挂满整个任务时长；
    // idle 不盖（turnRoom 轮末刻意不清，直接盖会让空闲态还挂着上一轮的页）。
    // compact 轮（Free up memory）不带房：它没有输出页，turnRoom 此刻是**上一轮**的页——上一轮是任务轮时会把
    // 压缩那几十秒错标成「任务房在途」（客户端 `taskLive` 会点亮任务钮、任务房转三点）；不盖 = 回落主对话。
    // 它的四条通告（Compacting / compacted / failed / interrupted）在 compactContext 里**显式钉主对话**（audit @ 1f692a0a #1：
    // persistSystem 不给房会被 persistMessage 套上残留的 turnRoom，帧与通告两头岔开）——两头同页，守卫 smoke:compact-room。
    const room = turn.activity === "idle" || s.compactTurn ? null : s.externalTurn ? (s.externalRoom ?? this.deps.chatSeatRoomOf?.(s.record.id) ?? null) : s.turnRoom;
    const stamped = this.stampQueued(s, room && room !== "chat" ? { ...turn, room } : turn);
    s.turn = stamped;
    this.deps.broadcast(s.record.id, { t: "turn", projectId: s.record.id, turn: stamped });
    this.deps.broadcastProjects();
  }

  /** 「已接单、正在等引擎道」进场：只在 0→1 那一下重播当前 turn 点灯（盖章由 setTurn 做）。 */
  private enterQueue(s: ProjState): void {
    s.queueWaiters += 1;
    if (s.queueWaiters === 1) this.setTurn(s, s.turn);
  }

  /** 离场。`settle=true`（抛错/放弃/撤单路径）：最后一个等锁者走掉就熄灯。
   *  `settle=false`（拿到锁马上起轮）：**只退计数不重播** —— runTurn 紧接着的同步语句就把
   *  activity 推到 thinking，中间插一帧"灯灭"会让三点闪一下。 */
  private exitQueue(s: ProjState, settle: boolean): void {
    if (s.queueWaiters === 0) return;
    s.queueWaiters -= 1;
    if (s.queueWaiters === 0 && settle) this.setTurn(s, s.turn);
  }

  private persistMessage(m: ChatMessage): void {
    // 引擎席的一切旁路消息（轮外 push / 系统通告）默认归本席最近一轮的输出页
    if (m.room === undefined) {
      const room = this.states.get(m.projectId)?.turnRoom;
      if (room && room !== "chat") m.room = room;
    }
    if (m.room) this.deps.ensureRoom?.(m.projectId, m.room);
    this.deps.db.insertMessage(m);
    this.deps.broadcast(m.projectId, { t: "msg", projectId: m.projectId, message: m });
  }

  /**
   * B16：把「自上次以来新增的正文」收成一个 text part，然后**原地更新本轮那条消息**。
   * 从前这里是 `insertMessage` 一条新消息 —— 每个工具边界一条，一轮散成 N 条回复。
   */
  private persistAssistantTextProgress(s: ProjState, turnId: string, sourceText = s.turnText, meta?: Record<string, unknown>): void {
    const raw = sourceText.slice(s.persistedTextLen);
    s.persistedTextLen = sourceText.length;
    // 协议标记不落时间线（AUTORUN_DONE 等只是编排器握手词）：判定侧读的是 runTurn 的
    // resolve 原文，这里剥掉只影响用户看到的消息。标记只会出现在轮末最后一个 chunk 的
    // 尾部（协议规定它紧贴收尾），逐 chunk 剥不会误伤中段正文。
    const text = stripProtocolMarkers(raw).trim();
    if (!text) {
      if (meta || s.reply.attachments.length > 0) this.publishReply(s, turnId, meta); // 无正文的附件交付/中断 meta 仍要发布
      return;
    }
    if (text) s.reply.parts = appendTextPart(s.reply.parts, text);
    this.publishReply(s, turnId, meta);
  }

  /** 收口末尾还开着的工具组并**当场补发**（chat 席 `closeToolGroup` 同款，2026-09-20 Ethan：总结行报整组累积时长）。
   *  不补发的话客户端手里最后一个工具一直未收口，`replyGroups` 只能拿它的起点当终点 —— 并行工具那一组在正文
   *  接管时只报得出「N tool calls · 1s」，以工具收尾的轮更是永远不校准。没有可收的原样返回同一引用 ⇒ 每组只发一次。 */
  private closeReplyToolGroup(s: ProjState, turnId: string): void {
    const closed = closeToolParts(s.reply.parts);
    if (closed === s.reply.parts) return;
    s.reply.parts = closed;
    this.publishReply(s, turnId);
  }

  /** 本轮那条回复的落库/广播点 —— 首次插入、之后同 id 原地更新（见 ProjState.reply 注释）。
   *  `reply` 缺省是当前这一条；段交付（deliverSegment）传切段前的那一条。 */
  private publishReply(s: ProjState, turnId: string, meta?: Record<string, unknown>, reply = s.reply): void {
    const text = partsText(reply.parts);
    /**
     * **没有任何默认可见内容就不发**（B18）。旧条件是 `parts.length === 0 && files.length === 0`
     * ——「有 parts **或** 有 files 就发」。而 `partsText()` 只挑 `t === "text"` 的 part，
     * 于是「工具先跑、正文还没来」的中间态算出来的 `text` 是空串却照样发布，
     * 落成 `{ kind:"text", text:"", meta:{parts:[tool]} }` —— 用户看到的就是一个光头气泡，
     * 而客户端 `replyOutputOnScreen` 还把它当"本轮已有产出"灭掉三点。
     *
     * **tool part 不会因此丢**：它们留在 `reply.parts` 里，等第一段正文到达时
     * （`persistAssistantTextProgress` → `publishReply`）连同正文一起发出，真实顺序原样保留。
     * `attachments` 仍然单独放行 —— 交付文件 chip 是**默认可见**的产出，正文为空也该上屏。
     */
    if (!text.trim() && reply.attachments.length === 0) return;
    // 时间戳**只在第一次算**：每次更新都重算会让这条消息随着自己变长而不断往时间线下方跳，
    // 那等于"每次都是新消息"，合并就白做了。db 的 upsert 同样不动 created_at。
    if (reply.first) reply.createdAt = this.nextMessageAt(s);
    const extra = { ...(meta ?? {}), ...(reply.attachments.length > 0 ? { attachments: reply.attachments } : {}) };
    const m: ChatMessage = {
      id: reply.id,
      projectId: s.record.id,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "text",
      text,
      turnId,
      createdAt: reply.createdAt,
      meta: { ...extra, parts: reply.parts },
      ...(s.turnRoom && s.turnRoom !== "chat" ? { room: s.turnRoom } : {}),
    };
    if (s.turnRoom) this.deps.ensureRoom?.(m.projectId, s.turnRoom);
    this.deps.db.upsertMessage(m);
    this.deps.broadcast(m.projectId, { t: "msg", projectId: m.projectId, message: m });
    reply.first = false;
  }

  /** 新一轮开始：换一条新消息，parts / attachments 清零（上一轮那条留在时间线上不动）。 */
  private resetReply(s: ProjState): void {
    s.reply = { id: newId("m"), parts: [], attachments: [], first: true, createdAt: 0 };
  }

  /**
   * 2026-08-29（Meng 拍板）：ask 卡的 **answer 行落进时间线之后**，把在途轮那条随轮增长的
   * 回复就地「切段」—— 已发布的旧消息停在 answer 上方，后续输出换一条**新消息**落到
   * answer 下方。卡片作答结果从此钉在作答那一刻的位置，不再被同一条越长越高的回复
   * 永远顶到可视尾部。挂钩点在 ws-hub `onAskAnswered`（answer 消息的唯一落库口，
   * 两席同一个口子）。无在途轮 / 旧消息从没发布过（first）时是 no-op。
   *
   * `afterAt` = answer 行**落库后的最终时间戳**（audit#1 2026-08-29 must-fix）：answer 走
   * Hub 的 `lastMsgAt` 单调钟，本席首发走自己的 `s.lastMessageAt` 钟（`publishReply` 直写
   * db，不经 Hub）—— 两钟互不知晓，同毫秒/Hub 钟领先时新段会平局随机排序甚至排到
   * answer 上方。把 answer 时间戳灌进本席时钟后，下一段首发 `nextMessageAt` ≥ afterAt+1，
   * "后续输出落在 answer 下方"才从愿望变成不变量。
   */
  rotateReplyMessage(projectId: string, afterAt?: number, carryTool = false): void {
    const s = this.states.get(projectId);
    if (!s || s.turn.activity === "idle" || !s.turn.turnId) return;
    const turnId = s.turn.turnId;
    // 与工具边界同一套冲刷序列：先把"作答之前已经说出的话"完整落进旧消息
    // （若旧消息此刻才首发，用的是灌钟**之前**的时钟 —— 作答前的话不该被推到 answer 之后）
    // T293 · 切段即收段：闸交回这一段的原文并重开（段尾交付块封住的只是这一段），段尾交付落在下面这条旧消息上
    const segmentRaw = s.controlGate?.cut() ?? "";
    this.flushDelta(s, turnId);
    const toolOpen = closeToolParts(s.reply.parts) !== s.reply.parts;
    this.closeReplyToolGroup(s, turnId); // 换消息之后旧消息再没有人来收口
    this.persistAssistantTextProgress(s, turnId);
    this.deliverSegment(s, turnId, segmentRaw, s.reply);
    // `carryTool`（2026-09-27，插话并入才传 true）：那次工具调用还开着、冲刷后也没有正文接管 ⇒ 它多半还在跑，滚动位
    // 跟到新段接着读秒（toolRetarget）。ask 作答不传：卡片挂着的那段时间里末尾工具早已跑完，跟过去只会亮出一枚陈旧的读秒。
    const carry = carryTool && toolOpen && s.reply.parts[s.reply.parts.length - 1]?.t === "tool";
    const from = s.reply.id;
    if (!s.reply.first) {
      this.resetReply(s);
      // 1-3（MINOR 9）：切段点进账 —— Studio 重启后整轮重放时在同一个偏移换到同一条新消息，同一段正文不落进两条
      s.journal?.noteSplit(s.reply.id);
      if (carry) this.deps.toolRetarget?.(projectId, turnId, from, s.reply.id);
    }
    if (afterAt !== undefined && afterAt > s.lastMessageAt) s.lastMessageAt = afterAt;
  }

  /** 轮外完整文本块也复用唯一 materializer，不保留任何第二出站通道。 */
  private async persistOutboundPush(s: ProjState, rawText: string): Promise<void> {
    const outbound = await materializeOutboundAttachments({
      rawText,
      projectRoot: s.record.path,
      projectUploadsDir: resolveProjectUploadsDir(this.deps.cfg.uploadsDir, s.record.id),
    });
    const failureText = formatOutboundAttachmentFailures(outbound.failures);
    const text = [outbound.text, failureText].filter(Boolean).join("\n\n");
    if (!text && outbound.attachments.length === 0) return;
    this.persistMessage({
      id: newId("m"),
      projectId: s.record.id,
      authorId: "assistant",
      authorName: "GenkiAI",
      kind: "text",
      text,
      meta: { push: true, ...(outbound.attachments.length > 0 ? { attachments: outbound.attachments } : {}) },
      createdAt: Date.now(),
    });
  }

  /** 项目删除：终止 CLI 流、清计时器、抛弃全部内存态（kv 由 deleteProjectData 清）。 */
  async disposeProject(projectId: string): Promise<void> {
    this.engineKeys.delete(projectId);
    this.engineWorkflows.delete(projectId);
    const s = this.states.get(projectId);
    if (!s) return;
    this.states.delete(projectId);
    if (s.deltaTimer) {
      clearTimeout(s.deltaTimer);
      s.deltaTimer = null;
    }
    const stream = s.stream;
    s.stream = null;
    if (stream) await stream.cancel(0, "dispose");
    // 在途的段交付落定再返回（它们见状态已收就回收副本、不写行）：删除收尾随后整删 uploads 分区，副本晚于它落地会把分区建回来（review F2）。
    // 有上限：复制大文件卡住也不拖住删除
    if (s.segmentDeliveries.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...s.segmentDeliveries]), new Promise<void>((r) => (timer = setTimeout(r, DISPOSE_DELIVERY_WAIT_MS)))]);
      clearTimeout(timer);
    }
    for (const w of s.idleWaiters.splice(0, s.idleWaiters.length)) w();
  }

  private nextMessageAt(s: ProjState, after?: number): number {
    const next = Math.max(Date.now(), s.lastMessageAt + 1, after !== undefined ? after + 1 : 0);
    s.lastMessageAt = next;
    return next;
  }

  /**
   * 中断收尾的统一落点 —— **两个受众各得一份**：
   * - 人：聊天里的 `kind:"system"` 横幅（`byUserText` 明说是用户打断的，不是"轮挂了"）；
   * - 模型：`pendingInterruptNote`，下一轮 prompt 前置一次（横幅它读不到，见字段注释）。
   *
   * 只有 `cause === "user"` 才两样都给。项目删除路径的中断沿用旧措辞、且不留标记。
   */
  private markInterrupted(s: ProjState, ui: NoticeUi, detail: string, otherText = "This turn was interrupted", room?: string): void {
    const byUser = s.interruptCause === "user";
    if (byUser) this.setInterruptNote(s, USER_INTERRUPT_NOTE);
    this.persistSystem(s.record.id, byUser ? `${USER_INTERRUPT_BANNER}${detail}` : otherText, ui, room);
  }

  /** 待发说明落 kv：**重启不能把它丢了**。CLI 的 session id 本来就落 kv，重启之后
   *  下一轮照样 `--resume` 回那个被截断的 transcript —— 标记要是只活在内存里，
   *  "STOP → 重启 → 接着聊"这条路上模型读到的还是那段与崩溃同形的历史。
   *  （`pendingDocReminder` 只在内存是因为丢了无非少提醒一次；这条丢了就是本 bug 复发。） */
  private setInterruptNote(s: ProjState, note: string | null): void {
    s.pendingInterruptNote = note;
    const key = `pending-interrupt:${s.record.id}`;
    if (note) this.deps.db.kvSet(key, note);
    else this.deps.db.kvDel(key);
  }

  /** `room` 显式给了就钉那一页（含默认页 "chat"）；不给 ⇒ persistMessage 按本席最近一轮的输出页归位。
   *  compact 的通告必须显式钉主对话（audit @ 1f692a0a #1）：它的 turn 帧不带房、回落主对话，通告不能还套着上一轮的 task 房。 */
  private persistSystem(projectId: string, text: string, ui?: NoticeUi, room?: string): void {
    this.persistMessage({
      id: newId("m"),
      projectId,
      authorId: "system",
      authorName: "System",
      kind: "system",
      text,
      meta: ui ? { ui } : undefined,
      createdAt: Date.now(),
      ...(room ? { room } : {}),
    });
  }

  /** 项目级系统通告 → **每个打开中的标签页各一份**（Meng 2026-09-01：设置更新提示只落
   *  一页，在别的页上的人看不见）。room 逐条显式盖章（含默认页 "chat"——留 undefined 会被
   *  persistMessage 的"归最近一轮输出页"兜底改道，默认页那份就丢了；db 读侧会把 "chat"
   *  归一回缺省，历史口径不变）。openRooms 缺席（冒烟直构）⇒ 回落单条，行为与改动前一致。 */
  private persistSystemAllTabs(projectId: string, text: string, ui?: NoticeUi): void {
    const rooms = this.deps.openRooms?.(projectId) ?? [];
    if (rooms.length === 0) return this.persistSystem(projectId, text, ui);
    for (const room of rooms) {
      this.persistMessage({
        id: newId("m"),
        projectId,
        authorId: "system",
        authorName: "System",
        kind: "system",
        text,
        meta: ui ? { ui } : undefined,
        room,
        createdAt: Date.now(),
      });
    }
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** 工具调用 → 聊天 chip 一行摘要（引擎轮与对话助手共用，保证双方 chip 文案一致）。 */
export function summarizeTool(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const short = (v: unknown, n = 90) => truncate(String(v ?? ""), n);
  switch (name) {
    case "Bash":
      return `Bash · ${short(i.description ?? i.command)}`;
    case "Read":
      return `Read · ${short(basename(String(i.file_path ?? "")), 60)}`;
    case "Edit":
      return `Edit · ${short(basename(String(i.file_path ?? "")), 60)}`;
    case "Write":
      return `Write · ${short(basename(String(i.file_path ?? "")), 60)}`;
    case "Grep":
      return `Grep · ${short(i.pattern, 60)}`;
    case "Glob":
      return `Glob · ${short(i.pattern, 60)}`;
    case "Task":
    case "Agent":
      return `Agent · ${short(i.description ?? "", 60)}`;
    case "TodoWrite":
      return "Update task list";
    case "WebFetch":
      return `WebFetch · ${short(i.url, 70)}`;
    case "WebSearch":
      return `WebSearch · ${short(i.query, 60)}`;
    default:
      return name.startsWith("mcp__") ? name.replace(/^mcp__/, "").replace(/__/g, " · ") : name;
  }
}
