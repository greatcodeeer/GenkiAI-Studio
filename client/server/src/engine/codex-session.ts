/**
 * CodexAppSession — Codex app-server JSONL transport exposed through the same
 * EngineSession contract as the long-lived Claude stream.
 *
 * A Codex app-server process owns one persistent thread per Studio project. It
 * streams assistant deltas, tool activity and token usage into the existing UI,
 * while the genkiai-ask-user MCP server keeps ask/gate cards identical across
 * providers.
 */
// 1-3：不再有本机 pid / ps 代码 —— 杀树、进程树读数都经接入端（与 cli 席同一套：killTenant tree / treeSnapshot）。
import { randomUUID } from "node:crypto";
import { ASK_USER_MCP_HINT, BG_TASK_DISCIPLINE } from "./cli-constants.js";
import { CODEX_CONTEXT_ARGS, CONTEXT_BUDGET_PROMPT } from "./context-budget.js";
import { pinnedSpawnTag, readySlowMs, resumeLogFields, treeSnapshot, deepestProcess, PROCESS_TREE_DISPLAY_LIMIT, summarizeToolInput, type CancelFacts, type CancelReason, type CliStreamCallbacks, type CliStreamOptions, type EngineSession, watchCancelClose } from "./cli-session.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { isCliUsageLimitRejection, logCliUsageLimitRejection } from "../cli-usage.js";
import { createLogger, type Span } from "../log.js";
import { ROUTINE_CANCEL_REASONS } from "./routine.js";
import { lookupKillIntent } from "../kill-intent.js";
import { signalOfExit } from "./exit-incident.js";
import { guardChildStdin } from "../child-stdin.js";
import { ReconnectTracker } from "./reconnect-tracker.js";
import { killTenant, makeResumable, tenantSpawn, type TenantChild, type TenantPipedChild } from "./exec.js";
import { agentKilledBy } from "../agent-client/child.js";
import type { SeatJournal } from "./seat-journal.js";
import { AttachedSeat, PausedBudgets, type SeatReplay } from "./attached-seat.js";
import { prepareSeatSpawn, SeatFileSet, seatEnvPaths, seatMachinePaths, type SeatSpawnPaths } from "./seat-files.js";
import { registerLiveSeat, unregisterLiveSeat } from "../cli-credentials.js";
import { noteTokenUsage } from "../token-ledger.js";
import { platformCodexTransport } from "../model-config.js";
import { DEFAULT_REVIEW_MODEL } from "@genkiai-studio/shared/models";
import type { RunUsage } from "@genkiai-studio/shared/types";
import { ELICITATION_CANCEL, parseToolSuggestion, type ElicitationReply } from "./codex-plugin-install.js";
import { DEFAULT_WATCHDOG_EXTEND_MS, WatchdogHold } from "./watchdog-hold.js";

const log = createLogger("codex-app");

// W2：解析收进执行缝（local 语义不变；podman 下由容器内 PATH 解析）
/** 裸名：解析到绝对路径是接入端的事（体检与 spawn 同一处解，1-1）。 */
const CODEX_BIN = "codex";

const DEFAULT_IDLE_TIMEOUT_MS = 45 * 60 * 1000;
const CANCEL_GRACE_MS = 1000;
const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;
/** 接回的 app-server：上一个进程的请求号还可能有回执在路上，新请求号从这里起，撞不上。 */
const ADOPTED_REQUEST_SEQ_BASE = 1_000_000;

type CallbackKey = keyof CliStreamCallbacks;
type JsonObject = Record<string, unknown>;
type CodexKilledBy = "cancel" | "initialization_error" | "process_error" | "watchdog";

type CodexAppOptions = CliStreamOptions & {
  projectId: string;
  currentTurnId: () => string | null;
};

class RequestRejected extends Error {}
class RequestNotSent extends Error {}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface PendingTurn {
  resolve: (out: { text: string; sessionId?: string; usage?: RunUsage }) => void;
  reject: (err: Error) => void;
  text: string;
  deliveredByItem: Map<string, number>;
  /** T261 · 本轮起点（performance.now()，与 spawnedAt 同钟）：turn failed 的 reject 要带 turnMs。 */
  startedAt: number;
  /** W6 · 轮起点的线程累计 token（`thread/tokenUsage/updated` 的 total）；null = 起点未知（resume 后还没收到过 total）⇒ 本轮不记账。 */
  usageAtStart: { input: number; output: number; cached?: number } | null;
}

interface PendingCompact {
  resolve: (out: { text: string; sessionId?: string }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** 人等类工具（cli-session.ts 同款清单）：ask_user / phase_gate + 2026-09-17 review #15 加的 genkiai-staff 三张主人卡
 *  （staff_link_projects / staff_unlink_project / staff_create_project）—— 挂卡期间 idle 看门狗豁免。 */
function isHumanWaitTool(name: string): boolean {
  return (
    name.includes("ask_user") ||
    name.includes("phase_gate") ||
    name.includes("staff_link_projects") ||
    name.includes("staff_unlink_project") ||
    name.includes("staff_create_project")
  );
}

function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export class CodexAppSession implements EngineSession {
  private child: TenantPipedChild | null = null;
  /**
   * 1-3 · 与 cli 席共用的那一截（attached-seat.ts）：接线、按字节切行、落账（引擎席；轮 = 一次 turn/start … turn/completed）、
   * 接回重放（`seat.replaying` 期间不写 JSON-RPC 回执、不弹宿主卡，MAJOR 6）、链路两态（断着 idle / 首进展两根表停摆）。
   */
  private readonly seat: AttachedSeat;
  /** 1-8 · 这只进程写进席位临时区的文件（今天只有路径型环境变量背后的那几份）+ spawn 时换好的机器路径（thread/start 要用）。 */
  private seatFiles: SeatFileSet | null = null;
  private machineCwd: string | undefined = undefined;
  private machineAddDirs: string[] | undefined = undefined;
  private readonly budgets = new PausedBudgets();
  private progressPausedByTransport = false;
  /** 接回时账上记着「还没答」的插件安装卡（请求 id）：重放里遇到同 id 的 elicitation 请求，重放完重新弹一次（只一次）。 */
  private replayOpenElicitations = new Set<number | string>();
  private replayedElicitations: JsonObject[] = [];
  /** spawn 在途（经接入端起进程是一次往返）：并发的 send / cancel 等同一个结果，不起第二个进程。 */
  private spawning: Promise<void> | null = null;
  private spawned = false;
  /** 2026-10-25 · 这只 codex 走的是平台额度的网关（spawn 时按 platformCodexTransport 定格）：额度拒绝不归因到 Codex 账号。 */
  private platformBilled = false;
  private closing = false;
  /** thread 初始化/恢复失败后，该 app-server 实例不再复用；等待进程树退出。 */
  private usable = true;
  private stderrTail = "";
  private requestSeq = 0;
  private steerReceipts = new Map<string, { turnId: string; accepted: boolean }>();
  private requests = new Map<number, PendingRequest>();
  private initializePromise: Promise<void> | null = null;
  private threadPromise: Promise<string> | null = null;
  private threadId: string | null = null;
  private currentTurn: PendingTurn | null = null;
  private currentTurnId: string | null = null;
  private pendingCompact: PendingCompact | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  private idleSince = 0;
  private lastEvent: { method: string; at: number } | null = null;
  private lastTool: { id: string | null; name: string; input: string; at: number; status: string } | null = null;
  private inAskUserCall = false;
  /** queue_items 等宿主确认卡不一定对应名为 ask_user 的 Codex item；宿主人等态必须单独暂停 idle。 */
  private externalAskWaiting = false;
  /** 2026-09-10 · 正在由宿主确认通道处理的 elicitation（插件安装卡）：id → 这条是不是把 waiting_user 翻上去的那条。
   *  cancel/close 时逐条回 `cancel`（进程还在的话）**并当场结清人等态**（AUDIT c0b3b7df #2：从前只摘 id，
   *  宿主还挂在本地 Ask promise 上，孤儿回收器最长 30s 后才结掉它，那时迟到的 finally 会把已 idle / 已在跑新一轮的项目翻成 thinking）；
   *  回执写出后即摘；迟到的宿主结果按"已摘"丢弃、**不碰任何状态**。 */
  private pendingElicitations = new Map<number | string, { flipWaiting: boolean }>();
  /** 挂着的插件安装卡数：> 0 期间 idle 看门狗豁免（人在决定，与 ask_user 同一待遇）。 */
  private hostAsksPending = 0;
  /** T267 · idle 看门狗到点裁决（席位给了 `onWatchdogExpiry` 才有；没给 = null，到点照旧判死）。
   *  `first_progress` 不走它：那根只有引擎席开，而引擎席不给裁决口。 */
  private readonly watchdogHold: WatchdogHold | null;
  /** B35 · 三种身份不能混写：owner 随 pid 在 spawn 时冻结；served 只在该 session 真正接受
   *  Studio 派发时更新；宿主此刻的 ambient turn 仅作为日志 atTurnId 只读采样。 */
  private processIdentity: { projectId: string; ownerTurnId: string } | null = null;
  private servedStudioTurnId: string | null = null;
  private spawnedAt = 0;
  /** T197 grade#2 · ready 那一刻的读数与慢分段 —— ready 行是 debug，收尾行替它答。 */
  private readyMs: number | null = null;
  private readySlowBreakdown: Record<string, number> | null = null;
  private procAt = 0;
  private initializeAt = 0;
  private readyLogged = false;
  private killedBy: CodexKilledBy | null = null;
  private cancelReason: CancelReason | null = null;
  /** T197 grade#1 · 本次 cancel 给的缓冲期 —— 与 cli 席同形，折进收尾行（cancel 行本身降 debug）。 */
  private cancelGraceMs: number | null = null;
  /** T318 · cancel 发起方交下来的事实（rebuild 时哪几格变了），随收尾行出；收尾看门狗的解除函数。 */
  private cancelFacts: CancelFacts | null = null;
  private disarmCancelWatch: (() => void) | null = null;
  /**
   * 这一次起进程的生命周期记录（与 cli 席同形）：第一条生命周期行（spawn / cancel / 起不来）开，终局行 `Codex app-server closed` 收 ——
   * 起来了的进程由 onClose 收，起不来的那一次由 logSpawnFailure 收，两处各管一种结局，每次尝试恰一条终局行。
   * 起不来时 `spawned` 不置真、下一轮会再起一次 ⇒ spawnChild 开头清掉上一次的（它已在 logSpawnFailure 收尾）。
   * 不带 base 字段：身份列逐行现取（`idFields()` 的 servedTurnId / atTurnId 随轮走）。
   */
  private proc: Span | null = null;
  private procSpan(): Span {
    return (this.proc ??= log.span("codex app-server"));
  }
  private closeResolve!: () => void;
  private readonly closePromise: Promise<void>;

  /** W6 · 线程累计 token（最近一条 `thread/tokenUsage/updated` 的 total）；台账按相邻增量记。 */
  private tokenTotal: { input: number; output: number; cached?: number } | null = null;

  constructor(private opts: CodexAppOptions) {
    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });
    this.seat = new AttachedSeat({
      line: (line) => this.processLine(line),
      outBytes: () => this.onOutBytes(),
      stderr: (chunk) => this.onStderr(chunk),
      error: (err) => this.onProcessError(err),
      close: (code, signal) => this.onClose(code, signal),
      transportDown: () => this.onTransportDown(),
      transportUp: () => this.onTransportUp(),
    });
    this.watchdogHold = opts.onWatchdogExpiry
      ? new WatchdogHold({
          arbiter: opts.onWatchdogExpiry,
          extendMs: opts.watchdogExtendMs ?? DEFAULT_WATCHDOG_EXTEND_MS,
          abort: (_kind, budgetMs) => this.expireWatchdog("idle_timeout", budgetMs, "Codex CLI produced no output before the idle timeout", true),
          budgets: this.budgets,
          turnLive: () => this.currentTurn !== null && this.isAlive,
          fields: () => ({ ...this.idFields(), pid: this.child?.pid }),
          // T329 · 到点那一刻的现场：与判死行 `Codex watchdog expired` 同一组事实（上次事件 / 最后工具 / 进程树），键名对齐 CLI 席的 `turn stalled`
          scene: async () => {
            const tree = await treeSnapshot(this.child);
            const now = Date.now();
            return {
              lastProgressAgoMs: this.idleSince > 0 ? Math.max(0, now - this.idleSince) : null,
              lastEvent: this.lastEvent ? { method: this.lastEvent.method, agoMs: now - this.lastEvent.at } : null,
              lastTool: this.lastTool ? { name: this.lastTool.name, input: this.lastTool.input, agoMs: now - this.lastTool.at, status: this.lastTool.status } : null,
              childPids: tree.slice(0, PROCESS_TREE_DISPLAY_LIMIT),
              deepestChild: deepestProcess(tree)?.cmd ?? null,
              ...(this.opts.sceneContext?.() ?? {}),
            };
          },
        })
      : null;
  }

  /** T267 · 此刻是否停在看门狗到点的裁决上（等席位答复，或在延时窗口里）。 */
  get isHeldOnWatchdog(): boolean {
    return this.watchdogHold?.active === true;
  }

  get isAlive(): boolean {
    return this.spawned && this.usable && !this.closing && this.child !== null && this.child.exitCode === null;
  }

  /** 1-3 · 立刻落一次账（优雅收摊、会话留给下一个 Studio 接回时）。 */
  checkpoint(): void {
    this.seat.checkpoint();
  }

  get hasInflightTurn(): boolean {
    return this.currentTurn !== null || this.pendingCompact !== null;
  }

  get isWaitingOnAskUser(): boolean {
    return this.inAskUserCall;
  }

  getSessionId(): string | null {
    return this.threadId;
  }

  updateCallbacks(patch: Partial<CliStreamCallbacks>): void {
    if (!this.opts.callbacks) this.opts.callbacks = {};
    const callbacks = this.opts.callbacks as Record<string, unknown>;
    for (const key of Object.keys(patch) as CallbackKey[]) {
      const value = patch[key];
      if (value === undefined) delete callbacks[key];
      else callbacks[key] = value;
    }
  }

  /** ChatTurnRegistry 的宿主 ask 生命周期钩子；引擎座席不调用。 */
  setExternalAskWaiting(waiting: boolean): void {
    this.externalAskWaiting = waiting;
    if (waiting) this.clearIdleTimer();
    else this.resetIdleTimer();
  }

  async sendMessage(prompt: string): Promise<{ text: string; sessionId?: string }> {
    if (!this.spawned) await this.ensureSpawned();
    if (!this.isAlive) throw new Error("CodexAppSession is not alive (closed or crashed)");
    if (this.currentTurn || this.pendingCompact) throw new Error("CodexAppSession busy: previous operation not finished");
    this.markStudioTurnServed();
    const threadId = await this.ensureThread();
    this.stderrTail = "";
    this.lastEvent = null;
    this.lastTool = null;

    return new Promise<{ text: string; sessionId?: string }>((resolve, reject) => {
      this.currentTurn = { resolve, reject, text: "", deliveredByItem: new Map(), startedAt: performance.now(), usageAtStart: this.tokenTotal ?? (this.opts.resumeSessionId ? null : { input: 0, output: 0 }) };
      // 1-3：轮起点先落账（turn/start 写出之前）—— Studio 重启后从这里整轮重放进同一个 JSON-RPC 解析器
      this.seat.journal?.turnStarted(this.opts.currentTurnId() ?? `turn-${Date.now().toString(36)}`);
      this.resetIdleTimer();
      this.armProgressWatchdog();
      void this.sendRequest("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt }],
        model: this.opts.model ?? DEFAULT_REVIEW_MODEL,
        effort: this.opts.effort ?? null,
        approvalPolicy: this.opts.bypassPermissions ? "never" : "on-request",
        sandboxPolicy:
          this.opts.sandboxMode === "read-only"
            ? { type: "readOnly" }
            : this.opts.bypassPermissions || this.opts.sandboxMode === "danger-full-access"
              ? { type: "dangerFullAccess" }
              : undefined,
      })
        .then((result) => {
          const turn = (result as JsonObject | undefined)?.turn as JsonObject | undefined;
          if (typeof turn?.id === "string") this.currentTurnId = turn.id;
        })
        .catch((err) => this.failCurrentTurn(err));
    });
  }

  async sendCommand(command: string): Promise<{ text: string; sessionId?: string }> {
    if (command !== "/compact") return this.sendMessage(command);
    if (!this.spawned) await this.ensureSpawned();
    if (!this.isAlive) throw new Error("CodexAppSession is not alive (closed or crashed)");
    if (this.currentTurn || this.pendingCompact) throw new Error("CodexAppSession busy: previous operation not finished");
    this.markStudioTurnServed();
    const threadId = await this.ensureThread();
    this.opts.callbacks?.onCompactStatus?.({ compacting: true });
    return new Promise<{ text: string; sessionId?: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingCompact) return;
        this.pendingCompact = null;
        const err = new Error("Codex context compact timed out");
        this.opts.callbacks?.onCompactStatus?.({ compacting: false, result: "failed", error: err.message });
        reject(err);
      }, COMPACT_TIMEOUT_MS);
      this.pendingCompact = { resolve, reject, timer };
      void this.sendRequest("thread/compact/start", { threadId }).catch((err) => this.failCompact(err));
    });
  }

  /** A missing ACK is uncertain delivery. Only a matching user item can substitute for it. */
  async appendToCurrentTurnAsync(text: string): Promise<boolean | "unknown"> {
    if (!this.opts.allowMidTurnUserInput || !this.isAlive || !this.currentTurn || !this.threadId || !this.currentTurnId) return false;
    const expectedTurnId = this.currentTurnId;
    const threadId = this.threadId;
    const inputText = `[Studio message ${randomUUID()}]\n${text}`;
    const receipt = { turnId: expectedTurnId, accepted: false };
    this.steerReceipts.set(inputText, receipt);
    try {
      try {
        const result = await this.sendRequest("turn/steer", {
          threadId, expectedTurnId, input: [{ type: "text", text: inputText }],
        }, 10_000) as JsonObject | undefined;
        if (result?.turnId === expectedTurnId) return true;
      } catch (err) {
        if (receipt.accepted) return true;
        if (err instanceof RequestRejected || err instanceof RequestNotSent) return false;
      }
      if (receipt.accepted) return true;
      // History is positive evidence only: an absent item may still be queued or not yet persisted.
      if (this.isAlive) {
        try {
          const result = await this.sendRequest("thread/read", { threadId, includeTurns: true }, 5_000) as JsonObject;
          const thread = result?.thread as JsonObject | undefined;
          if (thread?.id === threadId && Array.isArray(thread.turns)) {
            const turn = thread.turns.find((v) => v?.id === expectedTurnId);
            if (Array.isArray(turn?.items) && turn.items.some((item: JsonObject) => this.isSteerInput(item, inputText))) return true;
          }
        } catch { /* Unknown stays unknown; never infer rejection from transport failure. */ }
      }
      return receipt.accepted ? true : "unknown";
    } finally {
      this.steerReceipts.delete(inputText);
    }
  }

  private isSteerInput(item: JsonObject, text: string): boolean {
    return item.type === "userMessage" && Array.isArray(item.content)
      && item.content.some((part) => part?.type === "text" && part.text === text);
  }

  async cancel(graceMs: number = CANCEL_GRACE_MS, reason: CancelReason, facts?: CancelFacts): Promise<void> {
    // T318 · cancel 行降级之后，挂住的掐流（收尾行一直不来）只剩这只看门狗能报；它从 cancel 那一刻起算（与 cli 席同一判据），收尾行撤它
    const armWatch = () =>
      (this.disarmCancelWatch ??= watchCancelClose(() => ({ ...this.idFields(), pid: this.child?.pid ?? null, threadId: this.threadId, reason, graceMs, ...(this.spawned ? {} : { spawning: true }) })));
    // spawn 还在途：等它有了结果再收（起不来就没什么可收的）—— 否则 cancel 早退，随后起来的进程没人管。等之前先武装：起进程那一段也算进 60 s
    if (!this.spawned && this.spawning) {
      if (reason) armWatch();
      await this.spawning.catch(() => undefined);
    }
    if (!this.spawned) {
      this.disarmCancelWatch?.();
      this.disarmCancelWatch = null;
      return;
    }
    if (this.closing) return this.closePromise;
    if (!reason) throw new TypeError("CodexAppSession.cancel requires a CancelReason");
    this.closing = true;
    this.killedBy = "cancel";
    this.cancelReason = reason;
    this.cancelGraceMs = graceMs;
    this.cancelFacts = facts ?? null;
    armWatch();
    // T197 grade#1 · codex 席与 cli 席同一套生命周期角色（形状逐字同源）：常规理由（ROUTINE_CANCEL_REASONS）的掐流是
    // 这只进程的阶段行（stage），理由与 graceMs 由收尾行带出；自愈 / 判死 / 未登记的理由是在途事件（event，info）
    const cancelFields = {
      ...this.idFields(),
      pid: this.child?.pid,
      threadId: this.threadId,
      graceMs,
      reason,
      ...(facts ?? {}),
    };
    if (ROUTINE_CANCEL_REASONS.has(reason)) this.procSpan().stage("CodexAppSession.cancel", cancelFields);
    else this.procSpan().event("CodexAppSession.cancel", cancelFields);
    // T267 · 取消先于裁决：在问的那一问当场撤回（席位据此撤卡），迟到的答复作废
    this.watchdogHold?.release("cancel");
    if (this.threadId && this.currentTurnId) {
      void this.sendRequest("turn/interrupt", { threadId: this.threadId, turnId: this.currentTurnId }).catch(() => undefined);
    }
    // 2026-09-10 · 挂着的插件安装 elicitation 先回 cancel 再收管道 —— 不留一条永远没回执的服务端请求；
    // 人等态在这里就结清（不等迟到的宿主结果）；卡本身由 AskRegistry 的孤儿回收器按 liveConsumer（isAlive）撤。
    for (const id of [...this.pendingElicitations.keys()]) {
      this.releaseElicitation(id);
      this.write({ id, result: ELICITATION_CANCEL });
    }
    try {
      this.child?.stdin?.end();
    } catch {
      /* ignore */
    }
    if (graceMs <= 0) this.killTreeEscalating();
    else {
      setTimeout(() => {
        if (this.child?.exitCode === null) this.killTreeEscalating();
      }, graceMs).unref();
    }
    return this.closePromise;
  }

  private ensureSpawned(): Promise<void> {
    return (this.spawning ??= this.spawnChild().finally(() => (this.spawning = null)));
  }

  private async spawnChild(): Promise<void> {
    this.proc = null; // 每次尝试一只进程（上一次起不来的那只已在 logSpawnFailure 收尾）
    const args = ["app-server", "--stdio"];
    if (this.opts.boundedContext) args.push(...CODEX_CONTEXT_ARGS);
    // 2026-10-25 · 平台额度（owner 选了、本机持有这个 Space 的 key）：codex 改走 Vercel AI Gateway 的 Codex 兼容端点 ——
    // provider 覆盖走 `-c`（`-c` 压过 CODEX_HOME/config.toml），key 经 seatSecrets 指名放行（席位环境白名单剥 `*_KEY`，secrets 不剥）
    const platform = platformCodexTransport(this.opts.model ?? DEFAULT_REVIEW_MODEL);
    args.push(...platform.args);
    // spawn 那一刻定格：这只进程的钱从哪出（之后 owner 切模式 ⇒ 复用判据让下一轮换新进程，不改这只）
    this.platformBilled = platform.args.length > 0;
    // Codex uses config.toml-shaped overrides rather than Claude's --mcp-config JSON: the ask-user
    // server's node and argv are read out of the same rendered config (mcp-config.ts), not written to a file.
    // 2-7：node 也取 config 里那一条（= 接入端报的、工作机上的 node），不再是 Studio 自己的 process.execPath；
    // argv 原样照搬（`--disable-sigusr1` + 脚本，mcp-config.ts `askUserEntry`）—— 两条起法的参数只有那一处来源
    const askUser = this.readAskUserServer();
    if (this.opts.mcpConfig && !askUser) {
      throw new Error("Invalid GenkiAI ask-user MCP config: no genkiai-ask-user server script in the rendered config");
    }
    if (askUser) {
      const studioMcpTools = this.opts.mcpEnabledTools ?? [
        "ask_user",
        "phase_gate",
        ...(this.opts.extraEnv?.["GENKIAI_ENGINE_CONTEXT"] === "1" ? ["context"] : []),
        ...(this.opts.extraEnv?.["GENKIAI_PROJECT_IS_MAIN"] === "1" ? ["file_bug"] : []),
      ];
      const studioMcpEnvVars = [
        "GENKIAI_SESSION_KEY",
        "GENKIAI_INTERNAL_ASK_URL",
        "GENKIAI_TURN_KEY",
        // 2-1 · 席位会话 token：ask-user MCP 的每个回调都带它（`x-genkiai-seat-token`），漏在白名单外 = codex 席的 ask / gate 全线 401
        "GENKIAI_SEAT_TOKEN",
        "GENKIAI_PROJECT_ID",
        "GENKIAI_PROJECT_IS_MAIN",
        ...(this.opts.extraEnv?.["GENKIAI_ENGINE_CONTEXT"] === "1" ? ["GENKIAI_ENGINE_CONTEXT"] : []),
        ...(this.opts.extraEnv?.["GENKIAI_CHAT_SEAT"] === "1" ? ["GENKIAI_CHAT_SEAT"] : []),
        ...(this.opts.extraEnv?.["GENKIAI_CHAT_CONTEXT"] === "1" ? ["GENKIAI_CHAT_CONTEXT"] : []),
      ];
      // Structured host replies include human answers and pagination cursors. Do not apply
      // the small generic history cap to them; context/queue readers do their own paging.
      if (this.opts.boundedContext) {
        for (const tool of studioMcpTools) args.push("-c", `mcp_servers.genkiai-ask-user.tools.${tool}.output_token_limit=32000`);
      }
      args.push(
        "-c", `mcp_servers.genkiai-ask-user.command=${JSON.stringify(askUser.command)}`,
        "-c", `mcp_servers.genkiai-ask-user.args=${JSON.stringify(askUser.args)}`,
        // Codex MCP 子进程默认不继承任意环境变量，必须显式 allow-list 网关身份/地址。
        // **GENKIAI_TURN_KEY 必须在这份白名单里**（review #3 major）：服务端现在要验"这张 ask
        // 来自当前这个引擎会话"，而 Codex 的 MCP 子进程**默认不继承任何环境变量** ——
        // 漏掉它，codex 引擎下的 ask/gate 会全线 403（claude 那条路是整份 env 继承，看不出来）。
        "-c", `mcp_servers.genkiai-ask-user.env_vars=${JSON.stringify(studioMcpEnvVars)}`,
        "-c", "mcp_servers.genkiai-ask-user.required=true",
        "-c", `mcp_servers.genkiai-ask-user.enabled_tools=${JSON.stringify(studioMcpTools)}`,
        // 这两个工具自身就是 Studio 人工审批回路，不再叠一层 Codex host approval。
        "-c", "mcp_servers.genkiai-ask-user.default_tools_approval_mode=\"approve\"",
        "-c", "mcp_servers.genkiai-ask-user.tool_timeout_sec=2147483",
      );
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TZ: this.opts.timezone ?? "Asia/Tokyo",
    };
    if (this.opts.sessionKey) env["GENKIAI_SESSION_KEY"] = this.opts.sessionKey;
    if (this.opts.internalAskUrl) env["GENKIAI_INTERNAL_ASK_URL"] = this.opts.internalAskUrl;
    if (this.opts.extraEnv) Object.assign(env, this.opts.extraEnv);
    // 1-8 · codex 不读 --mcp-config / --settings（MCP 走上面的 -c 覆盖、settings 它不执行）：只有路径型环境变量背后的文件要写进
    // 席位临时区；cwd 与 runtimeWorkspaceRoots 换成工作机上的机器路径（按接入端报的根拼）。失败 ⇒ 与起进程失败同一个结局
    let paths: SeatSpawnPaths;
    try {
      paths = await prepareSeatSpawn({ projectId: this.opts.projectId }, { cwd: this.opts.cwd, addDirs: this.opts.addDirs, files: Object.values(this.opts.envFiles ?? {}) });
    } catch (err) {
      this.logSpawnFailure(err);
      throw new Error(`Failed to spawn codex app-server: ${messageOf(err)}`, { cause: err });
    }
    this.seatFiles = paths.files;
    this.machineCwd = paths.cwd;
    this.machineAddDirs = paths.addDirs;
    Object.assign(env, seatEnvPaths(this.opts.envFiles, paths.files));

    this.captureProcessIdentity();
    this.spawnedAt = performance.now();
    this.procAt = 0;
    this.initializeAt = 0;
    this.readyLogged = false;
    this.killedBy = null;
    this.cancelReason = null;
    // B28 · spawnOverride 测试缝（与 cli-session 同款）：mock codex app-server 回放脚本化
    // JSON-RPC 通知，让子代理 turn 穿插的碎裂能在冒烟里确定性复现。生产不设，走真 codex。
    const spawnCmd = this.opts.spawnOverride?.command ?? CODEX_BIN;
    const spawnArgs = this.opts.spawnOverride ? [...this.opts.spawnOverride.args, ...args] : args;
    let child: TenantPipedChild;
    try {
      // W2：走执行缝；1-1 起经接入端起（await = 进程起来了，起不来在这里抛）
      child = await tenantSpawn(
        { projectId: this.opts.projectId },
        spawnCmd,
        spawnArgs,
        {
          cwd: this.opts.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env,
          detached: true,
          ...(this.opts.routineSeat ? { routine: true } : {}), // T309 · cron 席（与 cli 席同一个口子）
        },
        // 2026-09-12 · 指名放行的租户自有凭据（Space Config 绑定）：席位形态下 env 里的同名项会被
        // 接入端的席位环境白名单剥掉，只有这条通道到得了 codex —— 此前这里漏传，Codex 席永远收不到绑定。
        platform.secrets ? { ...(this.opts.seatSecrets ?? {}), ...platform.secrets } : this.opts.seatSecrets,
        pinnedSpawnTag(this.opts.spawnTag, this.opts.seatAccount), // 1-3 · 重附认领用（与 cli 席同）；T295 review #1 · 钉了账号就带钉的那个
      );
    } catch (err) {
      this.releaseSeatFiles();
      this.logSpawnFailure(err);
      throw new Error(`Failed to spawn codex app-server: ${messageOf(err)}`, { cause: err });
    }
    this.procAt = performance.now(); // await 回来 = 接入端回了 spawn（从前是 child 的 "spawn" 事件）
    this.child = child;
    makeResumable(child); // 3-2 · 每一种席位的会话都跨链路等接回（与 cli-session 同一条）
    const journal = this.opts.journal?.(child, { billing: this.platformBilled ? "platform" : null }) ?? null;
    this.spawned = true;
    registerLiveSeat(this, "codex", this.opts.seatAccount?.provider === "codex" ? this.opts.seatAccount.revision : undefined); // W6 · 活席位登记（凭据版本），close 时注销
    // 与 cli-session 同款、同理由：JSON-RPC 全走 stdin，对端一死就得有人接住 EPIPE。
    guardChildStdin(child, this.idFields());
    // 阶段行（stage）：cwd/model/effort/resume/mock 全部由 `Codex app-server closed` 的字段并集吃下
    this.procSpan().stage("Spawning Codex app-server", {
      ...this.idFields(),
      pid: child.pid,
      cwd: paths.cwd,
      model: this.opts.model,
      effort: this.opts.effort,
      resume: this.opts.resumeSessionId,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
    });
    this.seat.wire(child, journal, (pid) => this.opts.onPidChange?.(pid));
    this.initializePromise = this.initialize();
  }

  /**
   * 1-1 起 spawn 失败在 await 处抛（从前是子进程的 error + close 两个事件）：两条行照旧各落一条 —— `process error` 带明细，
   * `closed` 是这次 spawn 的唯一终局（killedBy process_error，没有 pid、没有退出码），值班的读法与冒烟判据都不变。
   */
  private logSpawnFailure(err: unknown): void {
    this.killedBy = "process_error";
    log.error("Codex app-server process error", { ...this.idFields(), pid: null, threadId: this.threadId, err: messageOf(err) });
    // 起不来那一次的终局行（span end，恒 info）
    this.procSpan().end("Codex app-server closed", {
      ...this.idFields(),
      ...(this.opts.phaseOf?.() ? { phase: this.opts.phaseOf() } : {}),
      pid: null,
      threadId: this.threadId,
      code: null,
      signal: null,
      killedBy: "process_error",
      hadCurrentTurn: !!this.currentTurn,
      cwd: this.opts.cwd ?? null,
      model: this.opts.model ?? null,
      effort: this.opts.effort ?? null,
      resume: this.opts.resumeSessionId ?? null,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
      readyMs: null,
      ...(this.opts.closeContext?.() ?? {}),
    });
  }

  /**
   * 1-3 · 接回上一个 Studio 留下的 app-server（E3，与 cli 席 `adopt` 同一个做法，共用 attached-seat）：握手与 thread 已在上一个进程里
   * 做完（thread id 在账上），这里直接认下；轮在跑 ⇒ 建好在途轮，把本轮从起点起的每一行（分页）先喂进同一个解析器（turn/started 会把
   * codex 的轮 id 重新告诉我们），再接着吃句柄的输出。上一个进程发出去、还没回执的请求号不认（新请求号从高位起，免得撞号）。
   * 重放里的服务端请求一律不答（上一个进程答过了，MAJOR 6）；只有账上记着「还没答」的插件安装卡（`openElicitations`）重放完再弹一次。
   */
  adopt(a: {
    child: TenantPipedChild;
    journal: SeatJournal;
    base: number;
    replay: SeatReplay | null;
    threadId: string;
    turn: { resolve: PendingTurn["resolve"]; reject: PendingTurn["reject"] } | null;
    openElicitations?: ReadonlyArray<number | string>;
    /** 1-8 · 落账 tag 里记着的上一个进程的配置目录：这只 app-server 退出时一并删掉。 */
    seatFiles?: unknown;
    /** 接回时没有在飞的 Studio 轮（上一个进程留下的**空闲** app-server）⇒ 进程身份的 owner 用这个（账上那一轮 /
     *  `adopted:<ch>`）。有在飞轮时照旧取 ambient；spawn 路径不收这个兜底、仍 fail-fast。 */
    ownerTurnId?: string;
    /** 2026-10-25 · 引擎流落账里的 `billing: "platform"`（project-session openJournal）：这只进程的钱从平台额度的网关出（额度拒绝不归 Codex 账号）。 */
    billing?: boolean;
  }): void {
    this.child = a.child;
    makeResumable(a.child); // 3-2 · 接回的句柄同样跨链路
    this.seatFiles = SeatFileSet.adopt({ projectId: this.opts.projectId }, a.seatFiles);
    // 2026-10-25 · 接回的进程没经 spawnChild ⇒ 「走网关」从引擎流的落账（project-session openJournal 的 fixed.billing）读回
    // （review#4：按此刻的设置猜会在「重启前切了模式」时记错），这一轮里网关的额度拒绝同样不该进 Codex 账号的 sink
    this.platformBilled = a.billing === true;
    // 1-8 review minor 6：接回的 app-server 没有 spawn，但同一个进程上再开 thread（thread/start 失败重建 / 新会话）照样要把 cwd /
    // workspace roots 交给工作机上的它 —— 按接入端报的根换好，不回落 Studio 视角的路径。换不出（老接入端没报根 …）⇒ 留空，
    // ensureThread 那一刻再换一次（再失败 = 那一次 thread 请求失败，不把 Studio 的路径交出去）
    try {
      const m = seatMachinePaths({ projectId: this.opts.projectId }, { cwd: this.opts.cwd, addDirs: this.opts.addDirs });
      this.machineCwd = m.cwd;
      this.machineAddDirs = m.addDirs;
    } catch (err) {
      log.warn("adopted Codex app-server: machine paths not resolvable yet (resolved again before the next thread request)", { ...this.idFields(), err: messageOf(err) });
    }
    this.spawned = true;
    this.spawnedAt = performance.now();
    this.procAt = this.spawnedAt;
    this.threadId = a.threadId;
    this.threadPromise = Promise.resolve(a.threadId);
    this.initializePromise = Promise.resolve();
    this.requestSeq = ADOPTED_REQUEST_SEQ_BASE;
    this.replayOpenElicitations = new Set(a.openElicitations ?? []);
    this.replayedElicitations = [];
    this.captureProcessIdentity(a.ownerTurnId);
    registerLiveSeat(this, "codex");
    guardChildStdin(a.child, this.idFields());
    log.info("Codex app-server adopted from the agent (Studio restarted mid-session)", { ...this.idFields(), pid: a.child.pid, threadId: a.threadId, turnInFlight: !!a.turn, replayBytes: a.replay ? a.replay.to - a.replay.from : 0, openElicitations: this.replayOpenElicitations.size });
    if (a.turn) {
      this.markStudioTurnServed();
      this.currentTurn = { resolve: a.turn.resolve, reject: a.turn.reject, text: "", deliveredByItem: new Map(), startedAt: performance.now(), usageAtStart: null };
      this.resetIdleTimer();
    }
    void this.seat.adopt(a.child, a.journal, a.base, a.replay, {
      onPid: (pid) => this.opts.onPidChange?.(pid),
      replayed: (ok) => {
        if (!ok && this.currentTurn) {
          this.failCurrentTurn(Object.assign(new Error("reattach journal for this turn is incomplete (not replayable); the turn was interrupted by the Studio restart"), { code: "ERESTART_UNREPLAYABLE" }));
          void this.cancel(0, "adopted_unreplayable");
          return;
        }
        // 账上还挂着的插件安装卡：重放里见到了原请求 ⇒ 现在按实时路径重弹一次（宿主卡、人等态、回执都走正常代码）
        const again = this.replayedElicitations;
        this.replayedElicitations = [];
        this.replayOpenElicitations.clear();
        for (const msg of again) this.handleServerRequest(msg);
      },
    });
  }

  /** 1-3 · 链路断了：idle / 首进展停表（各记下还剩多少），不判死。 */
  private onTransportDown(): void {
    this.progressPausedByTransport = this.progressTimer !== null;
    this.budgets.pause({ idle: this.idleTimer !== null, progress: this.progressTimer !== null, extend: this.watchdogHold?.extending === true });
    this.clearIdleTimer();
    this.clearProgressWatchdog();
    this.watchdogHold?.transportDown(); // T267 的延时窗口同样停表（同一只 PausedBudgets）
    log.warn("agent link down: Codex watchdogs paused until the session is reattached", { ...this.idFields(), pid: this.child?.pid, turnInFlight: !!this.currentTurn });
  }

  /** 接回：按断开时的剩余续上（不超过整份预算，地板一份预算只补一次 —— `PausedBudgets`）。 */
  private onTransportUp(): void {
    log.info("agent link back: Codex watchdogs resumed", { ...this.idFields(), pid: this.child?.pid });
    this.watchdogHold?.transportUp();
    this.resetIdleTimer(this.budgets.resume("idle", this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    if (this.progressPausedByTransport && this.opts.firstProgressTimeoutMs) this.armProgressWatchdog(this.budgets.resume("progress", this.opts.firstProgressTimeoutMs));
    this.progressPausedByTransport = false;
  }

  /**
   * Claude mcp-config JSON is already generated centrally. Reuse it as the single
   * source of truth and take the ask-user server's node and full argv (node flags + script) for Codex config.
   *
   * **刻意只取 `genkiai-ask-user`，不透传其余 server（2026-07-28 拍板）。** mcp-config 里现在
   * 还有一条 `matlab`（配置齐全时），codex 会话拿不到它 —— MATLAB 工具**只在 Claude 引擎可用**。
   * 理由不是"懒得做"，是这里根本没有可泛化的容器：
   *  1. codex 走的是 `-c mcp_servers.<name>.<key>=…` 的逐项覆盖，而 ask-user 那五条附加设置
   *     （`enabled_tools` / `default_tools_approval_mode="approve"` / `tool_timeout_sec` /
   *     `required` / `env_vars` 白名单）是**为它量身定的**，没有一条适用于别的 server。
   *  2. 安全姿态：`approve` 之所以对 ask-user 成立，是因为它自己就是人工审批回路；
   *     matlab 的 `evaluate_matlab_code` / `run_matlab_file` 是**任意代码执行**，沿用同一套
   *     默认值等于给 codex 开一条免审批的执行通道。
   * 将来若要透传，前置条件是先设计 per-server 的配置映射（工具白名单 + 审批模式 + 超时），
   * 那是独立的一件事，不该顺手塞进这个只认一个脚本路径的函数里。
   */
  private readAskUserServer(): { command: string; args: string[] } | null {
    if (!this.opts.mcpConfig) return null;
    try {
      const parsed = JSON.parse(this.opts.mcpConfig) as {
        mcpServers?: Record<string, { command?: unknown; args?: unknown }>;
      };
      const entry = parsed.mcpServers?.["genkiai-ask-user"];
      // argv 原样照搬（node 旗标在前、脚本在后：mcp-config.ts `askUserEntry`）；空 / 有一格不是非空串 ⇒ 当没有
      const raw = entry?.args;
      const args = Array.isArray(raw) && raw.length > 0 && raw.every((a): a is string => typeof a === "string" && a.length > 0) ? [...raw] : null;
      if (!args) return null;
      // 2-7：config 里的 command 是工作机上接入端的 node（seatToolPathsFor）；老形态的 config 没有 ⇒ Studio 自己的（同机）
      const command = typeof entry?.command === "string" && entry.command ? entry.command : process.execPath;
      return { command, args };
    } catch {
      return null;
    }
  }

  private async initialize(): Promise<void> {
    await this.sendRequest("initialize", {
      clientInfo: { name: "genkiai-studio", title: "GenkiAI Studio", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.initializeAt = performance.now();
    this.write({ method: "initialized", params: {} });
  }

  private async ensureThread(): Promise<string> {
    if (this.threadId) return this.threadId;
    if (this.threadPromise) return this.threadPromise;
    const attempt = (async () => {
      await this.initializePromise;
      const systemPromptParts: string[] = [];
      if (this.opts.systemPrompt) systemPromptParts.push(this.opts.systemPrompt);
      if (this.opts.boundedContext) systemPromptParts.push(CONTEXT_BUDGET_PROMPT);
      if (this.opts.mcpConfig) systemPromptParts.push(ASK_USER_MCP_HINT);
      if (this.opts.bypassPermissions) systemPromptParts.push(BG_TASK_DISCIPLINE);
      // 1-8 · app-server 在工作机上解释这两格：只交机器路径（spawn / adopt 时换好的；都没换成 ⇒ 这里再换一次，换不出就让这次请求失败）
      if (this.machineAddDirs === undefined) {
        const m = seatMachinePaths({ projectId: this.opts.projectId }, { cwd: this.opts.cwd, addDirs: this.opts.addDirs });
        this.machineCwd = m.cwd;
        this.machineAddDirs = m.addDirs;
      }
      const common = {
        model: this.opts.model ?? DEFAULT_REVIEW_MODEL,
        cwd: this.machineCwd ?? null,
        runtimeWorkspaceRoots: this.machineAddDirs,
        approvalPolicy: this.opts.bypassPermissions ? "never" : "on-request",
        sandbox: this.opts.sandboxMode ?? (this.opts.bypassPermissions ? "danger-full-access" : "workspace-write"),
        developerInstructions: systemPromptParts.join("\n\n") || null,
      };
      const result = this.opts.resumeSessionId
        ? await this.sendRequest("thread/resume", { threadId: this.opts.resumeSessionId, ...common })
        : await this.sendRequest("thread/start", common);
      const thread = (result as JsonObject | undefined)?.thread as JsonObject | undefined;
      if (typeof thread?.id !== "string" || !thread.id) throw new Error("Codex app-server returned no thread id");
      this.threadId = thread.id;
      this.opts.callbacks?.onSessionId?.(thread.id);
      this.logReady();
      return thread.id;
    })();
    this.threadPromise = attempt;
    try {
      return await attempt;
    } catch (err) {
      // 不能把 rejected promise 永久留在活流上；initialize 失败本身也不可在同一
      // app-server 连接上重做握手，因此整实例标记不可用并拉掉进程树，下轮重建。
      if (this.threadPromise === attempt) this.threadPromise = null;
      this.usable = false;
      if (this.killedBy === null) this.killedBy = "initialization_error";
      this.killTreeEscalating();
      throw err;
    }
  }

  private sendRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const id = ++this.requestSeq;
    let timer: NodeJS.Timeout | undefined;
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      if (timeoutMs !== undefined) timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      if (!this.write({ method, id, params })) {
        this.requests.delete(id);
        reject(new RequestNotSent(this.withStderrTail(`Failed to send Codex app-server request: ${method}`)));
      }
    }).finally(() => { if (timer) clearTimeout(timer); });
  }

  private write(value: unknown): boolean {
    if (this.seat.replaying) return false; // 1-3（MAJOR 6）：接回重放期间一个字节都不往 app-server 写 —— 那些回执上一个进程写过了
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(value)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** stdout 到了字节（实时的，或接回时账上重放的；切行、进账在 attached-seat）。 */
  private onOutBytes(): void {
    this.watchdogHold?.release("recovered"); // T267 · 又吐字节了：撤回在问的那一问，下一行按正常预算重新上岗
    this.resetIdleTimer();
  }

  private onStderr(chunk: Buffer): void {
    this.watchdogHold?.release("recovered"); // T267
    this.resetIdleTimer();
    const text = chunk.toString();
    this.stderrTail = (this.stderrTail + text).slice(-2048);
    this.opts.callbacks?.onStderr?.(text);
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonObject;
    try {
      msg = JSON.parse(trimmed) as JsonObject;
    } catch {
      return;
    }
    if (typeof msg.id === "number" && !msg.method && ("result" in msg || "error" in msg)) {
      const pending = this.requests.get(msg.id);
      if (!pending) return;
      this.requests.delete(msg.id);
      if (msg.error) pending.reject(new RequestRejected(this.withStderrTail(messageOf(msg.error))));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id !== undefined) {
      this.handleServerRequest(msg);
      return;
    }
    if (typeof msg.method !== "string") return;
    this.clearProgressWatchdog();
    const params = (msg.params ?? {}) as JsonObject;
    this.handleNotification(msg.method, params);
  }

  private handleNotification(method: string, params: JsonObject): void {
    // 只留事件名/时间与工具摘要，不记录推理文本、工具结果或完整协议载荷。
    const foreground = !!this.currentTurn && (params.threadId === undefined || params.threadId === this.threadId)
      && (params.turnId === undefined || this.currentTurnId === null || params.turnId === this.currentTurnId);
    if (foreground) {
      this.lastEvent = { method: method.slice(0, 160), at: Date.now() };
    }
    if (method === "turn/started") {
      const turn = params.turn as JsonObject | undefined;
      // B28 · 前台 turn id 只认**第一个**（= sendMessage 起的那个前台 turn）。codex "sol"
      // 用子代理（inter_agent_communication），子代理是**独立 app-server turn**、复用同一条流；
      // 盲设成任意 started turn 的 id 会让子代理覆盖前台 id，其 turn/completed 随后误清前台
      // currentTurn（bugfind AUDIT @ 0489978a）。只在前台 id 尚未定时采纳，之后不被子代理覆盖。
      if (typeof turn?.id === "string" && this.currentTurnId === null) this.currentTurnId = turn.id;
      return;
    }
    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "agent";
      if (!delta) return;
      if (this.currentTurn) {
        this.currentTurn.text += delta;
        this.currentTurn.deliveredByItem.set(itemId, (this.currentTurn.deliveredByItem.get(itemId) ?? 0) + delta.length);
        this.opts.callbacks?.onAssistantText?.(delta);
      } else {
        this.opts.callbacks?.onPushAssistantText?.(delta);
      }
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = params.item as JsonObject | undefined;
      if (!item) return;
      if (params.threadId === this.threadId) {
        for (const [text, receipt] of this.steerReceipts) {
          if (params.turnId === receipt.turnId && this.isSteerInput(item, text)) receipt.accepted = true;
        }
      }
      if (method === "item/started") this.handleItemStarted(item, foreground);
      else this.handleItemCompleted(item, foreground);
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const tokenUsage = params.tokenUsage as JsonObject | undefined;
      const last = tokenUsage?.last as JsonObject | undefined;
      const used = typeof last?.totalTokens === "number" ? last.totalTokens : null;
      const window = typeof tokenUsage?.modelContextWindow === "number" ? tokenUsage.modelContextWindow : null;
      // W6（决议 40 ⑦）· 台账用 total 的相邻增量（research/token-audit-2026-09-18：与 last 一致、无回退）；inputTokens 已含缓存读
      const total = tokenUsage?.total as JsonObject | undefined;
      if (total) {
        const n = (k: string): number => (typeof total[k] === "number" ? (total[k] as number) : 0);
        this.tokenTotal = { input: n("inputTokens"), output: n("outputTokens"), cached: n("cachedInputTokens") };
      }
      const model = this.opts.model ?? DEFAULT_REVIEW_MODEL;
      if (used && used > 0) this.opts.callbacks?.onContextUsage?.({ model, contextTokens: used });
      if (window && window > 0) this.opts.callbacks?.onModelWindow?.(model, window);
      return;
    }
    if (method === "thread/compacted") {
      const compact = this.pendingCompact;
      // 自动压缩没有 pendingCompact，但同样必须刷新 lastCompact 并清旧 usage。
      this.opts.callbacks?.onCompactStatus?.({ compacting: false, result: "success" });
      this.opts.callbacks?.onCompactBoundary?.({ trigger: compact ? "manual" : "auto" });
      if (compact) {
        clearTimeout(compact.timer);
        this.pendingCompact = null;
        compact.resolve({ text: "Context compacted", sessionId: this.threadId ?? undefined });
      }
      return;
    }
    if (method === "turn/completed") {
      const turn = params.turn as JsonObject | undefined;
      const status = turn?.status;
      const error = turn?.error as JsonObject | undefined;
      // B28 · 只有**前台 turn 自己的** completed 才终结前台轮。子代理/无关 turn 的 completed
      // （turn.id 已知且 ≠ 前台 currentTurnId）一律忽略——否则误清前台 currentTurn，前台剩余
      // delta 跌进 onPushAssistantText 每条一消息、碎成数百气泡（AUDIT @ 0489978a）。缺 id 的
      // completed 放行（单轮引擎/老协议兜底，与旧行为一致，不引入永挂）。
      const turnId = typeof turn?.id === "string" ? turn.id : null;
      if (turnId !== null && this.currentTurnId !== null && turnId !== this.currentTurnId) {
        return;
      }
      const pending = this.currentTurn;
      this.currentTurn = null;
      this.currentTurnId = null;
      if (pending) this.seat.journal?.turnEnded();
      this.clearTimers();
      if (this.pendingCompact && status !== "completed") {
        this.failCompact(
          new Error(
            this.withStderrTail(
              typeof error?.message === "string" ? error.message : `Codex context compact ${String(status ?? "failed")}`,
            ),
          ),
        );
      }
      if (!pending) return;
      if (status === "completed") {
        // T90 · 下一次派发成功 = 重连确实恢复了，立刻给未决序列收口（不必等静默）。
        this.reconnects.settle(this.child?.pid ?? null, this.threadId, true, "next_dispatch_ok");
        const usage = this.turnUsageDelta(pending);
        // 2026-10-26 · 台账通道按 spawn / 接回时定格的「钱从哪出」：走网关 ⇒ platform，否则 subscription
        if (usage) noteTokenUsage(this.opts.projectId, "codex", this.platformBilled ? "platform" : "subscription", usage);
        pending.resolve({ text: pending.text, sessionId: this.threadId ?? undefined, ...(usage ? { usage } : {}) });
      }
      else {
        // W6 review#3 #1 · 失败 / 被打断的轮烧掉的 token 同样进台账（total 相邻增量照算；起点未知的 resume 首轮仍不记）
        const failedUsage = this.turnUsageDelta(pending);
        if (failedUsage) noteTokenUsage(this.opts.projectId, "codex", this.platformBilled ? "platform" : "subscription", failedUsage);
        const message = typeof error?.message === "string" ? error.message : `Codex turn ${String(status ?? "failed")}`;
        // T261 · 与 cli 席 result 帧终轮的 reject 同一并集：pid / uptimeMs / turnMs / readyMs（同一个 now 取，
        // turnMs ≤ uptimeMs）—— 对话席失败行由此自证"进程活了多久、这轮跑了多久"，不再只剩错误码。
        const now = performance.now();
        pending.reject(Object.assign(new Error(this.withStderrTail(message)), {
          failureSource: "cli", provider: "codex", resultText: message,
          proc: {
            pid: this.child?.pid ?? null,
            uptimeMs: this.spawnedAt > 0 ? Math.max(0, Math.round(now - this.spawnedAt)) : null,
            turnMs: pending.startedAt > 0 ? Math.max(0, Math.round(now - pending.startedAt)) : null,
            readyMs: this.readyMs,
            // 协议错误码单独留证；只抹凭据，不把 HTTP 错误猜成宿主 bug。
            codexErrorInfo: error?.codexErrorInfo === undefined ? null : redactSecrets(messageOf(error.codexErrorInfo)).slice(0, 512),
          },
        }));
      }
      return;
    }
    if (method === "error") {
      // 1-3（MAJOR 6）：接回重放里的 error 通知上一个进程已经记过、上报过（重连序列、额度拒绝的自愈闸）—— 不重复
      if (this.seat.replaying) return;
      const err = params.error as JsonObject | undefined;
      const message = typeof err?.message === "string" ? err.message : messageOf(params);
      log.warn("Codex app-server notification", {
        ...this.idFields(),
        pid: this.child?.pid,
        threadId: this.threadId,
        method,
        message: redactSecrets(message),
      });
      // T90 · 逐条照旧（Ethan 拍板：实时仍要看得见进展），另把这一次尝试记进序列 ——
      // 静默 60s 后由 tracker 落**恰好一条**终态行，补上日志一直缺的"最后怎么了"。
      if (ReconnectTracker.isReconnect(message)) this.reconnects.note(this.child?.pid ?? null, this.threadId);
      // 2026-10-25 · 平台额度下这只 codex 打的是网关：网关的「Quota limit exceeded」（402，这个 Space 的额度用完）不是 Codex 账号的额度 ——
      // 不进 sink（切号 / 按重置时间停摆治不了它），只落一行好 grep 的（audit 2026-10-25 review#2 #1）
      if (this.platformBilled) {
        if (isCliUsageLimitRejection(message)) log.warn("platform AI credits exhausted (gateway) on codex seat", { ...this.idFields(), pid: this.child?.pid, threadId: this.threadId, method, provider: "platform" });
      } else {
        logCliUsageLimitRejection("codex", message, {
          ...this.idFields(),
          pid: this.child?.pid,
          threadId: this.threadId,
          method,
        });
      }
    }
  }

  private handleItemStarted(item: JsonObject, foreground: boolean): void {
    const type = item.type;
    let name = "";
    let input: unknown = {};
    if (type === "commandExecution") {
      name = "Bash";
      input = { command: item.command, description: item.command };
    } else if (type === "fileChange") {
      name = "Edit";
      input = { file_path: "files" };
    } else if (type === "mcpToolCall") {
      name = `mcp__${String(item.server ?? "mcp")}__${String(item.tool ?? "tool")}`;
      input = item.arguments;
    } else if (type === "webSearch") {
      name = "WebSearch";
    } else if (type === "imageView") {
      name = "Read";
      input = { file_path: item.path };
    }
    if (!name) return;
    if (foreground) this.lastTool = { id: typeof item.id === "string" ? item.id : null, name, input: summarizeToolInput(input), at: Date.now(), status: "inProgress" };
    this.opts.callbacks?.onToolUse?.(name, input, false, typeof item.id === "string" ? item.id : null);
    if (isHumanWaitTool(name) && !this.inAskUserCall) {
      this.inAskUserCall = true;
      this.clearIdleTimer();
      this.opts.callbacks?.onAskUserStateChange?.(true);
    }
  }

  private handleItemCompleted(item: JsonObject, foreground: boolean): void {
    if (foreground && typeof item.id === "string" && item.id === this.lastTool?.id) this.lastTool.status = String(item.status ?? "completed").slice(0, 40);
    if (item.type === "agentMessage" && typeof item.text === "string") {
      const itemId = typeof item.id === "string" ? item.id : "agent";
      const delivered = this.currentTurn?.deliveredByItem.get(itemId) ?? 0;
      const remainder = item.text.slice(Math.min(delivered, item.text.length));
      if (remainder && this.currentTurn) {
        this.currentTurn.text += remainder;
        this.opts.callbacks?.onAssistantText?.(remainder);
      } else if (remainder && !this.currentTurn) {
        this.opts.callbacks?.onPushAssistantText?.(remainder);
      }
    }
    if (item.type === "mcpToolCall") {
      const name = `mcp__${String(item.server ?? "mcp")}__${String(item.tool ?? "tool")}`;
      if (isHumanWaitTool(name) && this.inAskUserCall) {
        this.inAskUserCall = false;
        this.opts.callbacks?.onAskUserStateChange?.(false);
        this.resetIdleTimer();
      }
    }
    if (["commandExecution", "fileChange", "mcpToolCall", "webSearch", "imageView"].includes(String(item.type))) {
      const output = item.aggregatedOutput ?? item.output ?? item.result ?? item.error ?? { status: item.status ?? "completed" };
      this.opts.callbacks?.onToolResult?.(
        typeof item.id === "string" ? item.id : null,
        output,
        item.status === "failed" || item.error !== undefined,
        false,
      );
    }
  }

  private handleServerRequest(msg: JsonObject): void {
    const method = String(msg.method);
    if (this.seat.replaying) {
      // 1-3（MAJOR 6）：接回重放里的服务端请求上一个进程都已处理过 —— 同步回执（审批 / 提问 / 非插件 elicitation / 不支持）
      // 在它处理那一行时就写了；插件安装卡若还没答，账上记着它的 id，重放完按实时路径重弹一次。这里一概不写、不弹。
      const id = msg.id as number | string;
      if (method === "mcpServer/elicitation/request" && this.replayOpenElicitations.has(id)) this.replayedElicitations.push(msg);
      return;
    }
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      this.write({ id: msg.id, result: { decision: this.opts.bypassPermissions ? "accept" : "decline" } });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const params = (msg.params ?? {}) as JsonObject;
      const questions = Array.isArray(params.questions) ? params.questions : [];
      const answers = Object.fromEntries(
        questions
          .map((q) => q as JsonObject)
          .filter((q) => typeof q.id === "string")
          .map((q) => [q.id as string, { answers: [] }]),
      );
      this.write({ id: msg.id, result: { answers } });
      return;
    }
    if (method === "mcpServer/elicitation/request") {
      // 2026-09-10 · 插件安装建议（`_meta.codex_approval_kind === "tool_suggestion"`）交给宿主确认通道
      // 弹卡；其余 elicitation（MCP form 表单等）照旧 cancel。没接 pluginHost 的实例（老接线 / 冒烟直构）
      // 也照旧 cancel —— 席位拿到 user_confirmed:false，而不是一张永远没人答的卡。
      const suggestion = this.opts.pluginHost ? parseToolSuggestion(msg.params) : null;
      const id = msg.id as number | string;
      if (suggestion && (typeof id === "number" || typeof id === "string")) {
        void this.serveToolSuggestion(id, suggestion);
        return;
      }
      this.write({ id: msg.id, result: ELICITATION_CANCEL });
      return;
    }
    this.write({ id: msg.id, error: { code: -32601, message: `Unsupported app-server request: ${method}` } });
  }

  /**
   * 2026-09-10 · 插件安装建议 → 宿主确认卡 → plugin/install → 回执。
   * 卡挂着的期间：idle 看门狗豁免（人在决定）、turn 活动显示 waiting_user（与 ask_user 同一待遇）。
   * 回执只在**进程还在且这条 elicitation 还没被 cancel 收掉**时写 —— cancel/close 会先把它摘掉。
   */
  private async serveToolSuggestion(id: number | string, suggestion: ReturnType<typeof parseToolSuggestion> & object): Promise<void> {
    const host = this.opts.pluginHost;
    if (!host) return;
    const flipWaiting = !this.inAskUserCall;
    this.pendingElicitations.set(id, { flipWaiting });
    this.seat.journal?.noteElicitation(id, true); // 1-3：挂着的卡进账 —— Studio 重启后接回时重弹这一张（只一次）
    this.hostAsksPending += 1;
    this.clearIdleTimer();
    if (flipWaiting) this.opts.callbacks?.onAskUserStateChange?.(true);
    // 发起页在 elicitation 到达这一刻现取（轮内弹卡必在轮内，turnRoom 此刻就是这一轮的页）
    const room = this.opts.pluginHostRoom?.() ?? null;
    let reply: ElicitationReply = ELICITATION_CANCEL;
    try {
      const outcome = await host.run({
        projectId: this.opts.projectId,
        seat: this.opts.pluginHostSeat ?? "engine",
        room,
        quietUnread: this.opts.pluginHostQuietUnread === true,
        threadId: this.threadId,
        suggestion,
        rpc: { request: (method, params) => this.sendRequest(method, params) },
        alive: () => this.isAlive && this.pendingElicitations.has(id),
      });
      reply = outcome.reply;
    } catch (err) {
      log.warn("codex plugin install host failed", { ...this.idFields(), toolId: suggestion.toolId, err: messageOf(err).slice(0, 300) });
    } finally {
      // **归属先判**（AUDIT c0b3b7df #2）：cancel/close 已把这条摘掉并结清了人等态 ⇒ 迟到的结果一律丢弃，
      // 不写回执、不翻状态、不动看门狗 —— 这条流所属的进程早没了，项目可能已 idle 或在跑新一轮。
      if (this.releaseElicitation(id)) {
        this.write({ id, result: reply });
        log.info("codex plugin elicitation answered", { ...this.idFields(), toolId: suggestion.toolId, action: reply.action, persist: reply._meta?.["persist"] ?? null });
        this.resetIdleTimer();
      } else {
        log.info("codex plugin elicitation result discarded (session gone)", { ...this.idFields(), toolId: suggestion.toolId, action: reply.action });
      }
    }
  }

  /** 摘掉一条宿主通道 elicitation 并结清它带来的人等态（计数 −1；它翻上去的 waiting_user 由它翻回）。
   *  cancel / close / 正常回执三条路都走这里 —— 谁先到谁结清，后来的拿到 false 就什么都不做。 */
  private releaseElicitation(id: number | string): boolean {
    const entry = this.pendingElicitations.get(id);
    if (!entry) return false;
    this.pendingElicitations.delete(id);
    this.seat.journal?.noteElicitation(id, false);
    this.hostAsksPending = Math.max(0, this.hostAsksPending - 1);
    if (entry.flipWaiting && this.hostAsksPending === 0 && !this.inAskUserCall) this.opts.callbacks?.onAskUserStateChange?.(false);
    return true;
  }

  private failCurrentTurn(err: unknown): void {
    const pending = this.currentTurn;
    if (!pending) return;
    this.currentTurn = null;
    this.currentTurnId = null;
    this.seat.journal?.turnEnded();
    this.clearTimers();
    pending.reject(err instanceof Error ? err : new Error(messageOf(err)));
  }

  private failCompact(err: unknown): void {
    const pending = this.pendingCompact;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingCompact = null;
    const error = err instanceof Error ? err : new Error(messageOf(err));
    this.opts.callbacks?.onCompactStatus?.({ compacting: false, result: "failed", error: error.message });
    pending.reject(error);
  }

  private onProcessError(err: Error): void {
    if (this.killedBy === null) this.killedBy = "process_error";
    log.error("Codex app-server process error", {
      ...this.idFields(),
      pid: this.child?.pid,
      threadId: this.threadId,
      err: err.message,
    });
    this.failAll(new Error(this.withStderrTail(`Codex app-server error: ${err.message}`), { cause: err })); // cause：2-5 linkOutcomeOf
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.disarmCancelWatch?.();
    this.disarmCancelWatch = null;
    // T90 · 进程没了 ⇒ 重连没救回来。**在打 closed 那条之前**收口，终态行紧挨着它，
    // 事后翻账不必再跨 5.5 小时 grep pid（实测那次就是这么拼出来的）。
    this.reconnects.settleProcess(this.child?.pid ?? null);
    const wasClosing = this.closing;
    // T191 · **codex 席同样回查杀手侧账本**（对两个 provider 一视同仁 —— T189 review#1 抓过
    // "只给 cli 席补格"那一发）。只在自己写不出归因时查，且命中判据同为「窗口内 + pid 在册」；
    // 命不中原样退回 signal/natural_exit/nonzero_exit 三分类，真外杀不许编。
    // 3-2 · 接入端替我们收掉的会话（控制面不可达，`proc.exit.killedBy = ECTRLGONE`）：归因与轮的拒绝都写它（与 cli-session 同一判据 linkOutcomeOf）
    const agentKill = agentKilledBy(this.child);
    const intent = this.killedBy || agentKill ? null : lookupKillIntent(this.child?.pid ?? null, Date.now(), signalOfExit(code, signal).signalName);
    const killedBy = this.killedBy
      ?? agentKill
      ?? intent?.source
      ?? (signal !== null ? "signal" : code === 0 ? "natural_exit" : "nonzero_exit");
    // 终局行（归因载体）：这只进程 span 的 end，恒 info（codex 席没有 cron 常规回收的折叠形状）
    this.procSpan().end("Codex app-server closed", {
      // T186 · codex 席的 turnId 早在 B35 就是「该 pid 最近实际服务的那一轮」（见 idFields），
      // 本 item 只给它补上编排相位这一格——cli-stream 那边这次才补齐归属。
      ...this.idFields(),
      ...(this.opts.phaseOf?.() ? { phase: this.opts.phaseOf() } : {}),
      pid: this.child?.pid,
      threadId: this.threadId,
      code,
      signal,
      killedBy,
      ...(killedBy === "cancel"
        ? { reason: this.cancelReason, ...(this.cancelGraceMs !== null ? { graceMs: this.cancelGraceMs } : {}), ...(this.cancelFacts ?? {}) }
        : {}),
      ...(intent ? { killIntent: { source: intent.source, reason: intent.reason, signal: intent.signal, ageMs: Math.max(0, Date.now() - intent.at) } } : {}),
      hadCurrentTurn: !!this.currentTurn,
      // T189 review#1 [major] · **宿主补格对两个 provider 一视同仁**。对话席把
      // `chat stream spawned/closed/recycled` 三行降到 debug 后，`fullAccess`/`provider`/
      // `bgTasks`（T288 起连 `bgTaskList`）这几格只剩宿主知道 —— cli 席由 `CLI closed` 吃下，codex 席从前没人吃，
      // 于是「这条 codex 会话有没有全权限」在默认通道整格消失。终局行按同一契约现取。
      // 引擎席的 closeContext 只补这只进程答过的卡 `asks`（T318；它没有这三格）。
      // T197 grade#2 · **被降级的两行的字段并集**（与 cli 席 `CLI closed` 逐字同源）：
      // `Spawning Codex app-server`（cwd/model/effort/resume/mock）与 `Codex app-server ready`
      // （readyMs/慢分段）降 debug 之后，默认通道只剩这一行 —— 不吃下这几格就是"折叠丢信息"。
      cwd: this.opts.cwd ?? null,
      model: this.opts.model ?? null,
      effort: this.opts.effort ?? null,
      resume: this.opts.resumeSessionId ?? null,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
      readyMs: this.readyMs,
      ...(this.readySlowBreakdown ? { breakdown: this.readySlowBreakdown } : {}),
      ...(this.opts.closeContext?.() ?? {}),
    });
    this.usable = false;
    this.closing = true;
    this.clearTimers();
    this.opts.onPidChange?.(null);
    if (this.inAskUserCall) {
      this.inAskUserCall = false;
      this.opts.callbacks?.onAskUserStateChange?.(false);
    }
    this.externalAskWaiting = false;
    // 进程没了 ⇒ 没有回执可写；摘掉挂着的 elicitation 并结清人等态，让迟到的宿主结果按"已摘"丢弃、卡按 liveConsumer 撤
    for (const id of [...this.pendingElicitations.keys()]) this.releaseElicitation(id);
    const closeError = Object.assign(new Error(this.withStderrTail(`Codex app-server exited (code=${String(code)}, signal=${String(signal)}, killedBy=${killedBy})`)), agentKill ? { code: agentKill } : {});
    if (wasClosing) {
      for (const pending of this.requests.values()) pending.reject(closeError);
      this.requests.clear();
      const turn = this.currentTurn;
      this.currentTurn = null;
      this.currentTurnId = null;
      if (turn) turn.resolve({ text: turn.text, sessionId: this.threadId ?? undefined });
      this.failCompact(closeError);
    } else {
      this.failAll(closeError);
    }
    this.child = null;
    this.seat.closeJournal(); // 1-3：进程没了，账销掉
    this.releaseSeatFiles(); // 1-8 · 进程没了，席位临时区里它的配置目录删掉
    unregisterLiveSeat(this); // W6
    this.closeResolve();
  }

  /** W6 · 本轮 token 增量（线程累计 total 的相邻差）；起点未知 / 没收到过 total / 无增量 ⇒ undefined（缺席而不是伪造 0）。 */
  private turnUsageDelta(turn: PendingTurn): RunUsage | undefined {
    if (!turn.usageAtStart || !this.tokenTotal) return undefined;
    const inputTokens = Math.max(0, this.tokenTotal.input - turn.usageAtStart.input);
    const outputTokens = Math.max(0, this.tokenTotal.output - turn.usageAtStart.output);
    if (inputTokens <= 0 && outputTokens <= 0) return undefined;
    // 缓存读（inputTokens 已含它）：起点没记过 cached ⇒ 按 0 起算
    const cacheReadTokens = Math.min(inputTokens, Math.max(0, (this.tokenTotal.cached ?? 0) - (turn.usageAtStart.cached ?? 0)));
    return { inputTokens, outputTokens, ...(this.opts.model ? { model: this.opts.model } : {}), cacheReadTokens };
  }

  /** 1-8 · 这只进程的配置目录（Studio 视角；引擎席落账的 tag 记它）；没写过 ⇒ null。 */
  get seatFilesDir(): string | null {
    return this.seatFiles?.dir ?? null;
  }

  /** 进程没了 / 没起来：席位临时区里这只进程的配置目录删掉（尽力而为，不等）。 */
  private releaseSeatFiles(): void {
    const files = this.seatFiles;
    this.seatFiles = null;
    if (files) void files.remove();
  }

  private failAll(err: Error): void {
    for (const pending of this.requests.values()) pending.reject(err);
    this.requests.clear();
    this.failCurrentTurn(err);
    this.failCompact(err);
  }

  /** `waitMs` = 链路接回时的剩余（MINOR 8）；缺省整份预算。 */
  private armProgressWatchdog(waitMs?: number): void {
    const timeout = this.opts.firstProgressTimeoutMs;
    if (!timeout || this.seat.transportDown) return;
    const ms = waitMs ?? this.budgets.arm("progress", timeout); // `waitMs` = 链路接回时的剩余（resume 已记下到点时刻）
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      this.expireWatchdog("first_progress", timeout, `Codex produced no output within ${Math.round(timeout / 1000)}s — the model may be unavailable`);
    }, ms);
  }

  private clearProgressWatchdog(): void {
    if (!this.progressTimer) return;
    clearTimeout(this.progressTimer);
    this.progressTimer = null;
  }

  /** `waitMs` = 链路接回时的剩余（MINOR 8）；缺省整份预算。 */
  private resetIdleTimer(waitMs?: number): void {
    if (!this.currentTurn || this.inAskUserCall || this.externalAskWaiting || this.hostAsksPending > 0) return;
    if (this.seat.transportDown) return; // 1-3：链路断着停表
    if (this.watchdogHold?.active) return; // T267 · 裁决在场：计时器停摆（恢复判据 = 输出字节，见 onOutBytes / onStderr）
    this.clearIdleTimer();
    this.idleSince = Date.now();
    const timeout = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const ms = waitMs ?? this.budgets.arm("idle", timeout); // `waitMs` = 链路接回时的剩余（resume 已记下到点时刻）
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // T267 · 席位给了裁决口 ⇒ 到点不杀，先问席位（人等窗口此刻不可能在场：那时这根计时器根本不武装）
      if (this.watchdogHold && this.currentTurn && !this.closing) {
        this.watchdogHold.raise("idle", timeout);
        return;
      }
      this.expireWatchdog("idle_timeout", timeout, "Codex CLI produced no output before the idle timeout");
    }, ms);
  }

  /** `verdict`：true = 席位裁决为中止后才走到这里（T267）；缺省 = 到点当场判死（老路径，行不变）。 */
  private expireWatchdog(kind: "idle_timeout" | "first_progress", timeoutMs: number, message: string, verdict = false): void {
    const turn = this.currentTurn;
    if (!turn || this.closing) return;
    // 判死即失效、这一轮当场摘下（同步）：读进程树要一次往返，这期间迟到的 turn/completed 不许再把它收成成功轮，
    // catch / 下一条消息也不许复用这一条流
    this.usable = false;
    const codexTurnId = this.currentTurnId;
    this.currentTurn = null;
    this.currentTurnId = null;
    this.seat.journal?.turnEnded();
    this.clearTimers();
    if (this.killedBy === null) this.killedBy = "watchdog";
    const child = this.child;
    const facts = { idleMs: Math.max(0, Date.now() - this.idleSince), codexTurnId, lastEvent: this.lastEvent, lastTool: this.lastTool };
    // 进程树由接入端在工作机上读（proc.stats）；读回来再落 WARN、reject、杀树 —— 顺序与从前的同步 ps 相同
    void treeSnapshot(child).then((tree) => this.watchdogVerdict(turn, kind, timeoutMs, message, verdict, child, tree, facts));
  }

  private watchdogVerdict(
    turn: PendingTurn,
    kind: "idle_timeout" | "first_progress",
    timeoutMs: number,
    message: string,
    verdict: boolean,
    child: TenantChild | null,
    tree: Array<{ pid: number; cmd: string; depth: number }>,
    facts: { idleMs: number; codexTurnId: string | null; lastEvent: { method: string; at: number } | null; lastTool: { id: string | null; name: string; input: string; at: number; status: string } | null },
  ): void {
    const now = Date.now();
    const proc = {
      provider: "codex", failureSource: "host_watchdog", watchdog: kind, timeoutMs,
      idleMs: facts.idleMs, pid: child?.pid ?? null,
      threadId: this.threadId, codexTurnId: facts.codexTurnId, killedBy: "watchdog",
      model: this.opts.model ?? null, effort: this.opts.effort ?? null,
      lastEvent: facts.lastEvent ? { method: facts.lastEvent.method, agoMs: now - facts.lastEvent.at } : null,
      lastTool: facts.lastTool ? { ...facts.lastTool, agoMs: now - facts.lastTool.at } : null,
      processTree: tree.slice(0, PROCESS_TREE_DISPLAY_LIMIT), deepestChild: deepestProcess(tree),
      ...(verdict ? { verdict: "abort" } : {}),
    };
    log.warn("Codex watchdog expired", { ...this.idFields(), ...proc });
    turn.reject(Object.assign(new Error(this.withStderrTail(message)), { failureSource: "host_watchdog", provider: "codex", proc }));
    this.killTreeEscalating(child);
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearTimers(): void {
    this.clearIdleTimer();
    this.clearProgressWatchdog();
    // T267 · 本方法的调用点就是「轮终结 / 进程关闭」：还在问的那一问随之撤回
    this.watchdogHold?.release(this.child && !this.closing ? "turn_end" : "closed");
  }

  private withStderrTail(message: string): string {
    return this.stderrTail ? `${message} | stderr tail: ${this.stderrTail}` : message;
  }

  /** 没有非空 Studio owner 就不允许产生 `(codex-app)` 生命周期；fail-fast 比写 null 后
   *  再靠相邻日志猜项目安全。owner 与 pid 同寿命，served 初值为触发 spawn 的同一轮。
   *  `adoptedOwner` 只有 adopt 传：接回一只两轮之间空闲的 app-server 时没有 ambient 轮，owner 取账上的那一轮 /
   *  `adopted:<ch>`（没有它，启动对账在这里抛、整个 Space 的引擎轮被锁到下次干净重启 —— saturn 2026-10-04）。 */
  private captureProcessIdentity(adoptedOwner?: string): void {
    const projectId = this.opts.projectId.trim();
    const ownerTurnId = this.currentStudioTurnId() ?? (adoptedOwner?.trim() || null);
    if (!projectId || !ownerTurnId) {
      throw new Error("Codex app-server spawn requires non-empty projectId and Studio turnId");
    }
    this.processIdentity = { projectId, ownerTurnId };
    this.servedStudioTurnId = ownerTurnId;
  }

  /** T90 · 重连序列的宿主侧结论。终态行**只从这里出**，逐条 WARN 照旧保留。 */
  private readonly reconnects = new ReconnectTracker({
    emit: (t) => log.warn("Codex reconnect sequence ended", { ...this.idFields(), ...t }),
  });

  private idFields(): {
    projectId: string;
    turnId: string;
    ownerTurnId: string;
    servedTurnId: string;
    atTurnId: string | null;
  } {
    if (!this.processIdentity) throw new Error("Codex app-server process identity is not initialized");
    const servedTurnId = this.servedStudioTurnId ?? this.processIdentity.ownerTurnId;
    return {
      projectId: this.processIdentity.projectId,
      // turnId 是既有检索兼容列；B35 后它明确等于该 pid 最近实际服务的 Studio turn。
      turnId: servedTurnId,
      ownerTurnId: this.processIdentity.ownerTurnId,
      servedTurnId,
      atTurnId: this.currentStudioTurnId(),
    };
  }

  /** 只有被生产 sendMessage/sendCommand 接受的派发才算“该 pid 服务过此轮”。 */
  private markStudioTurnServed(): void {
    const turnId = this.currentStudioTurnId();
    if (turnId) this.servedStudioTurnId = turnId;
  }

  /** 宿主 ambient turn 的纯读取；日志可展示，绝不能反向污染 owner/served。 */
  private currentStudioTurnId(): string | null {
    const turnId = this.opts.currentTurnId()?.trim() ?? "";
    return turnId || null;
  }

  /** spawn→可起 turn 的三段同一把单调时钟：进程起步 / initialize RPC / thread start|resume。 */
  private readyBreakdown(now: number): Record<string, number> {
    const procMs = this.procAt > 0 ? Math.max(0, Math.round(this.procAt - this.spawnedAt)) : -1;
    const initializeBase = this.procAt > 0 ? this.procAt : this.spawnedAt;
    const initializeMs = this.initializeAt > 0 ? Math.max(0, Math.round(this.initializeAt - initializeBase)) : -1;
    const threadBase = this.initializeAt > 0 ? this.initializeAt : initializeBase;
    const threadMs = Math.max(0, Math.round(now - threadBase));
    return { procMs, initializeMs, threadMs };
  }

  private logReady(): void {
    if (this.readyLogged || this.spawnedAt === 0) return;
    this.readyLogged = true;
    const now = performance.now();
    const readyRawMs = Math.max(0, now - this.spawnedAt);
    const readyMs = Math.round(readyRawMs);
    // T197 grade#2 · **就地定格**：ready 行降 debug 之后，这两格只剩收尾行能替它们说话
    // （慢分段同 cli 席：到 close 再算就不是它了）。
    this.readyMs = readyMs;
    this.readySlowBreakdown = readyRawMs > readySlowMs() ? this.readyBreakdown(now) : null;
    // 阶段行（stage）：readyMs / 慢分段由收尾行吃下
    this.procSpan().stage("Codex app-server ready", {
      ...this.idFields(),
      pid: this.child?.pid,
      threadId: this.threadId,
      readyMs,
      ...(readyRawMs > readySlowMs() ? { breakdown: this.readyBreakdown(now) } : {}),
    });
  }

  /** 收掉整棵树：一刀 `proc.signal SIGTERM scope:tree`，接入端在工作机上找全树、5 s 后补 KILL（与 cli 席同一个做法）。
   *  T191：根 pid 进 `pids`，死者回查只认它。 */
  private killTreeEscalating(child: TenantChild | null = this.child): void {
    if (!child) return;
    killTenant(child, "SIGTERM", {
      source: "codex_tree_kill",
      reason: this.cancelReason ?? this.killedBy ?? "tree kill",
      pids: child.pid ? [child.pid] : [],
      projectId: this.opts.projectId ?? null,
    });
  }
}
