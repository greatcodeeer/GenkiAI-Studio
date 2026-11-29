/**
 * CliStreamSession — bidirectional stream-json transport over Claude CLI.
 *
 * Wraps `claude -p --input-format stream-json --output-format stream-json --verbose`
 * as a long-lived subprocess that accepts multiple user turns over stdin and
 * emits structured events (assistant text / tool_use / result) over stdout.
 *
 * Key capabilities the legacy single-shot `-p <prompt>` spawn doesn't have:
 *   - Multi-turn without respawn (saves ~5-7s cold-start per subsequent turn)
 *   - Graceful cancel via stdin EOF, with process-group SIGTERM as fallback
 *   - sdk_control_request handler (kept for future use — see note below)
 *
 * Permission protocol note: As of Claude Code 2.1.138, the legacy
 * `--permission-prompt-tool stdio` flag has been removed (verified empirically:
 * Bash `whoami` runs without ever emitting sdk_control_request). Internal-tool
 * permission gating must therefore go through `--permission-mode` or
 * `--allowedTools/--disallowedTools`. For agent-to-user questions, the canonical
 * path is a stdio MCP server exposing `ask_user` — Claude calls it as a regular
 * tool, the MCP handler routes the question to the main process. The
 * sdk_control_request handler below is preserved in case future CLI versions
 * re-enable it.
 */

import { spawn, execSync, type ChildProcess } from "node:child_process";
import { createLayerLogger } from "../shared/logger.js";
import { getAppTimezone } from "../shared/datetime.js";
import { CLAUDE_CLI_MODEL } from "../shared/models.js";

const log = createLayerLogger("cli-stream");

let CLAUDE_BIN = "claude";
try {
  CLAUDE_BIN = execSync("which claude", { encoding: "utf-8" }).trim();
} catch { /* fallback at spawn time */ }

/** Idle timeout — kill CLI process group if no stdout activity during a turn. */
const DEFAULT_IDLE_TIMEOUT_MS = 20 * 60 * 1000;
/** After cancel() closes stdin, give CLI this long to exit gracefully before SIGTERM. */
const CANCEL_GRACE_MS = 1000;
/** After SIGTERM-ing the whole process tree, anything still alive after this
 *  window gets SIGKILL'd — gives a wedged child (e.g. grep stuck on slow iCloud
 *  readdir) time to honor SIGTERM, then guarantees the turn can't be pinned open. */
const TREE_KILL_ESCALATION_MS = 3000;

/** Appended to the system prompt whenever an ask-user MCP server is wired in
 *  (mcpConfigPath set). Tells the model that the built-in AskUserQuestion is
 *  unavailable in this headless context and to use our MCP tool instead.
 *  Pairs with `--disallowedTools AskUserQuestion` for double protection
 *  (CLI's disallowedTools enforcement is prompt-based — anthropics/
 *  claude-agent-sdk-typescript#162 — so we also need the redirect hint). */
const ASK_USER_MCP_HINT = `## 询问用户（重要）
当前运行环境是 headless 守护进程（无 IDE / 无 GUI / 无 TTY），CLI 内置的 \`AskUserQuestion\` 工具在此环境下**完全无法工作**，已被禁用。

需要向真人用户追问关键信息时，**只能调用** \`mcp__genkiai-ask-user__ask_user\` 工具：
- \`question\` (必填)：要展示给用户的问题，自含完整上下文
- \`options\` (可选)：预设选项数组；提供时会渲染成客户端的选项按钮（最多 25 个）
- 工具结果即用户的回答字符串

仅在**真正需要**澄清才用——不要用它做琐碎的二次确认或者上下文已经隐含答案的事。`;

/** Appended to the inner Claude's system prompt whenever the spawn is
 *  bypassPermissions=true (i.e. trusted dev channels where Bash can run
 *  freely). Teaches the model how to write `run_in_background: true` Bash
 *  commands so the host's `.output` mtime heartbeat (see
 *  `onBackgroundTaskOutputFile` jsdoc above + DESIGN.md "Bash output-file
 *  liveness") actually fires. Without this discipline the model tends to
 *  write `cmd > userlog 2>&1 &` style commands, which leaves `.output`
 *  frozen at the launch banner and trips the 10-min stall watchdog even
 *  while the underlying process is writing output fine to its own log.
 *  Also instructs the model to tear down long-lived servers (dev server /
 *  watch / `tail -f`) it started purely to serve a later test step —
 *  a never-exiting process emits no terminal task event, so it pins the
 *  bg-task list as "running" and is NOT reliably reaped: Phase 3's stall
 *  watchdog is session-wide (any sibling task resets it) and turn-gated, so
 *  in an active channel a leaked server can stay pinned indefinitely unless
 *  the model kills it explicitly. */
const BG_TASK_DISCIPLINE = `## Background Bash Discipline

The host monitors \`run_in_background: true\` Bash tasks via the mtime of the CLI-allocated \`.output\` file. If that file goes 10 minutes without changing, the host's stall watchdog releases the session — the task may continue running silently in the background, but its status will no longer be displayed and you will lose any way to observe its progress.

**These rules apply ONLY to \`run_in_background: true\` invocations.** Synchronous (foreground) Bash calls are unaffected — feel free to use redirects, pipes, etc. normally there.

When using the Bash tool with \`run_in_background: true\`, you MUST follow these rules:

1. DO NOT append a trailing \`&\` to the command. The tool already detaches the process for you.
2. DO NOT redirect stdout or stderr **to a file**. Banned forms: \`> file\`, \`>> file\`, \`&> file\`, \`2> file\`, \`1> file\`, and \`2>&1\` combined with a file redirect (e.g. \`cmd > file 2>&1\`). The CLI's own stdout/stderr capture is what the host monitors; redirecting these streams away to a file leaves the host blind to the task's liveness. (Note: \`2>&1\` *piped* into another command — e.g. \`cmd 2>&1 | tee ...\` in Rule 4 below — is fine; the merged stream still flows through the pipe into the CLI's capture.)
3. DO NOT wrap the command in \`nohup\`, \`setsid\`, \`disown\`, or any double-fork pattern. These escape the tool's process tree and break liveness detection.
4. If you genuinely need to mirror output to a fixed file path (so a later command can \`tail\` / \`grep\` it), use \`tee\` — not a raw redirect:
   - Correct: \`cmd 2>&1 | tee -a path/to/log\`
   - Wrong:   \`cmd > path/to/log 2>&1\`
   \`tee\` writes to BOTH the file AND its own stdout, so the host's heartbeat detection keeps working while you still get the persistent log file.

Violating these rules will not crash anything immediately — the task will run — but the host will declare it stalled after 10 minutes of perceived silence and release the session even though real work is in flight.

## Long-lived servers started for testing

If you launch a long-lived process — a dev server (\`wrangler dev\`, \`vite\`, \`next dev\`, \`npm start\`), a file watcher, or a \`tail -f\` — as a \`run_in_background: true\` task so a LATER step can use it (E2E tests, smoke checks, hitting an endpoint), YOU are responsible for killing it. These processes never exit on their own, and nothing else will reliably clean them up for you:

1. Launch the server in the background, wait until it is ready, run your tests/requests, then STOP it immediately — use whatever tool your CLI exposes for stopping a background task (its id is in the launch response), or fall back to a synchronous \`kill <pid>\` / \`pkill -f <pattern>\`. Confirm it is actually gone.
2. If you moved on to other work after launching it (a review, another command, more edits), it is easy to forget the server is still up. So before you hand your final reply back to the user, do an explicit sweep: for EVERY long-lived bg process you started this turn, verify it has been stopped. Treat a still-running server at end-of-turn as a bug to fix before replying — not something to leave for later.
3. DO NOT rely on the stall watchdog to clean it up. That watchdog measures session-wide silence, not this task's own idle time: any other background or synchronous command in the same channel resets its clock, and it is suspended entirely while a turn is in flight. In an active channel a leaked server can therefore stay pinned as a likely-stuck (🟠) row eating its port and resources effectively forever — not the ~10 minutes you might assume. The only dependable cleanup is the explicit kill in steps 1–2.`;

// ─── Types ─────────────────────────────────────────────────────────────────

export type CanUseToolDecision =
  | { behavior: "allow" }
  | { behavior: "deny"; message: string };

export interface CanUseToolRequest {
  toolName: string;
  toolInput: Record<string, unknown>;
}

export interface CliStreamCallbacks {
  /** Streamed assistant text block emitted while a user-initiated turn is in
   *  flight (i.e. inside sendMessage). */
  onAssistantText?: (text: string) => void;
  /** Assistant invoked a tool — for status display, NOT for permission gating
   *  (gating goes through onCanUseTool when --permission-prompt-tool stdio). */
  onToolUse?: (name: string, input: unknown) => void;
  /** CLI session_id observed (init event or result event) — persist for resume. */
  onSessionId?: (sessionId: string) => void;
  /** CLI is asking the main process whether a tool may be used.
   *  Return decision; reject = treated as deny (with reason). */
  onCanUseTool?: (req: CanUseToolRequest) => Promise<CanUseToolDecision>;
  /** stderr text (rolled up for diagnostics). */
  onStderr?: (text: string) => void;
  /** Fires when the CLI enters or leaves an ask_user blocking call. While
   *  waiting=true the CLI is parked on a user reply (no thinking happening),
   *  so upstream status UI should reflect "waiting for user" instead of
   *  the usual "thinking…". */
  onAskUserStateChange?: (waiting: boolean) => void;
  /** Claude CLI started a Bash task tracker. Fires on
   *  `{"type":"system","subtype":"task_started"}`. The taskId is the
   *  CLI-assigned identifier; raw event also carries `tool_use_id` and
   *  `task_type`. Note: this fires for BOTH `run_in_background:
   *  true` AND synchronous Bash calls — the CLI registers a task tracker
   *  even when the Bash call is awaited synchronously. The two only diverge
   *  at terminal time (see onBackgroundTaskEnd).
   *  `taskType` is forwarded verbatim from the event ("local_bash" for Bash
   *  tasks, other values for subagent etc.) so consumers can choose per-type
   *  liveness policies (bash tasks use output-file mtime via
   *  onBackgroundTaskOutputFile; subagents use task_progress heartbeats). */
  onBackgroundTaskStart?: (taskId: string, description?: string, taskType?: string) => void;
  /** Bash tool result for a `run_in_background:true` invocation carried the
   *  output file path. Fires when we parse a user/tool_result event that has
   *  `tool_use_result.backgroundTaskId` set — that field uniquely identifies
   *  the launch-response for one background task, and the same event's
   *  content text contains "Output is being written to: <path>" which we
   *  extract. Subscribers can fs.stat that file's mtime as a real heartbeat
   *  (run_in_background Bash tasks emit no task_progress events, so without
   *  this signal there's nothing to distinguish a running task from a dead
   *  one until the canonical task_updated terminal event arrives). */
  onBackgroundTaskOutputFile?: (taskId: string, outputFile: string) => void;
  /** Claude CLI's tracked Bash task reached a terminal state. Fired from one
   *  of two source events, whichever resolves the task first:
   *    1. `task_updated` with `patch.status: completed|failed` — the canonical
   *       path for `run_in_background: true` tasks.
   *    2. `task_notification` with `status: completed|failed` — fallback for
   *       synchronous Bash, which never gets a task_updated in stream-json
   *       bidi mode (upstream asymmetry, gh anthropics/claude-code #59962
   *       and family).
   *  Internally we dedup via bgTaskInfo: whichever event arrives first deletes
   *  the entry, so the second is a no-op. `description` is the cached
   *  human-readable command description from the original task_started.
   *  `source` is exposed for diagnostics / log fields so consumers can tell
   *  which terminal event resolved the task; it carries no behavioral contract
   *  (the current dev-handler treats both paths identically — internal map
   *  cleanup only, no user-facing push notification on either source). */
  onBackgroundTaskEnd?: (
    taskId: string,
    status: "completed" | "failed",
    description?: string,
    source?: "task_updated" | "task_notification",
  ) => void;
  /** Claude CLI emitted a liveness heartbeat for an in-flight background task.
   *  Fires on `{"type":"system","subtype":"task_progress"}` — the CLI sends
   *  these periodically while a task runs (notably subagents, which emit no
   *  other main-stream output between task_started and task_updated; bash bg
   *  tasks of type `local_bash` do NOT emit heartbeats — confirmed via spike).
   *  Used for two things upstream: (a) liveness signal so the stall watchdog
   *  doesn't kill a long-running subagent, and (b) per-task "last activity"
   *  timestamp + "currently-doing" description text driving the list-view
   *  progress UI's health-light icon and live-updating row text. The
   *  `description` field — when present — is the subagent's currently active
   *  sub-tool description (changes as the subagent progresses); always absent
   *  for the heartbeat-less bash case. `usage` forwards the heartbeat's
   *  `usage.{total_tokens,tool_uses}` verbatim — the same per-task counters
   *  claude's own task registry shows — so the progress UI can render live
   *  token spend on agent rows. */
  onBackgroundTaskProgress?: (
    taskId: string,
    description?: string,
    usage?: { totalTokens?: number; toolUses?: number },
  ) => void;
  /** Claude pushed assistant text while NO sendMessage turn was in flight —
   *  i.e. the CLI fired a turn on its own (the `task-notification` self-turn
   *  that announces a background task finished). Upstream should treat this
   *  as a proactive notification and route it to the appropriate channel. */
  onPushAssistantText?: (text: string) => void;
  /** Lifecycle brackets of a self-fired (out-of-turn) turn. `onOutOfTurnStart`
   *  fires on the first assistant event seen with no sendMessage turn in
   *  flight; `onOutOfTurnEnd` on that turn's terminal `result`. They carry no
   *  text (that's onPushAssistantText's job) — their sole purpose is to let the
   *  bg tracker keep the kept-alive stream and the typing indicator alive
   *  ACROSS the whole self-turn, so the post-completion summary isn't cut off
   *  by the settle/release grace mid-generation. Exactly one start/end pair per
   *  self-turn. */
  onOutOfTurnStart?: () => void;
  onOutOfTurnEnd?: () => void;
}

/** Snapshot of in-flight callbacks. Exposed so callers reusing a long-lived
 *  session across turns can swap in turn-specific routing (e.g. wire a new
 *  statusMsg) without destroying the alive child. */
type CallbackKey = keyof CliStreamCallbacks;

export interface CliStreamOptions {
  cwd?: string;
  /** Appended to default Claude system prompt (passed via --append-system-prompt). */
  systemPrompt?: string;
  /** Extra dirs CLI is allowed to read (passed via --add-dir). */
  addDirs?: string[];
  /** Resume an existing CLI session by id (--resume <id>). */
  resumeSessionId?: string;
  /** Effort level: low / medium / high / xhigh. */
  effort?: string;
  /** Path to MCP config file (--mcp-config <path>). */
  mcpConfigPath?: string;
  /** Override model — defaults to `CLAUDE_CLI_MODEL`. */
  model?: string;
  /** Override idle-timeout (default 20 min). */
  idleTimeoutMs?: number;
  /** Run the CLI in `--permission-mode bypassPermissions`, skipping ALL tool
   *  approval prompts. Set ONLY by trusted dev-handler spawns (project /
   *  GenkiAI-main / deepcall / QA-config / housekeeper channels). The headless
   *  daemon has no TTY and no approval button, so default mode silently
   *  auto-denies any non-allowlisted tool (pm2, Edit, Write, …) — a dead end.
   *  MUST stay unset for the customer-facing chat-reply provider
   *  (providers/claude-cli.ts) so untrusted input can't trigger tool use. */
  bypassPermissions?: boolean;
  /** Conversation key — propagated to the CLI subprocess (and any MCP servers
   *  it spawns) via the GENKIAI_SESSION_KEY env var. The ask-user MCP server
   *  reads it to tag its HTTP callback to the right session. */
  sessionKey?: string;
  /** Internal ask server URL (e.g. http://127.0.0.1:38291) — propagated as
   *  GENKIAI_INTERNAL_ASK_URL so the ask-user MCP server knows where to call back. */
  internalAskUrl?: string;
  callbacks?: CliStreamCallbacks;
}

interface PendingTurn {
  resolve: (out: { text: string; sessionId?: string }) => void;
  reject: (err: Error) => void;
  /** Concatenated assistant `text` blocks for this turn. result.result wins
   *  if present; this is the fallback. */
  assistantText: string;
}

// ─── Implementation ────────────────────────────────────────────────────────

export class CliStreamSession {
  private child: ChildProcess | null = null;
  private sessionId: string | null = null;
  private lineBuffer = "";
  private currentTurn: PendingTurn | null = null;
  /** True between a self-fired (out-of-turn) turn's first assistant event and
   *  its terminal `result`. The CLI fires such a turn to announce a background
   *  task finished; this flag makes onOutOfTurnStart/End fire exactly once per
   *  self-turn so the bg tracker can hold the kept-alive stream + typing open
   *  until the summary has fully streamed (releasing mid-stream truncates it). */
  private outOfTurnActive = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private killedBy: "idle" | "cancel" | null = null;
  private closing = false;
  private spawned = false;
  /** Rolling tail (last 2KB) of the CLI's stderr. Included VERBATIM in every
   *  turn rejection so callers see the real failure ("No conversation found",
   *  auth errors, crash traces) instead of a bare exit code — claude-cli's
   *  resume self-healing pattern-matches this text. */
  private stderrTail = "";
  /** True while we're waiting for an ask_user MCP tool to return. During this
   *  window the idle timer is paused — the CLI is legitimately idle on stdout
   *  because it's blocked on a user reply, not because the child crashed. */
  private inAskUserCall = false;
  /** Snapshot of each tracked Bash task. Populated on `task_started` (the CLI
   *  registers a task for BOTH `run_in_background: true` AND synchronous Bash
   *  — see the onBackgroundTaskStart jsdoc). Consumed by whichever terminal
   *  event arrives first: `task_updated:{completed|failed}` (real background
   *  path) OR `task_notification` (synchronous-Bash reconciliation fallback);
   *  `bgTaskInfo.delete(taskId)` is the dedup key so the second event is a
   *  no-op. Lets us hand the original command description back to the caller
   *  when the task ends without making them track it themselves. */
  private bgTaskInfo = new Map<string, { description?: string }>();
  /** Resolves when the child process has fully exited. Used by cancel() to let
   *  callers await full teardown instead of returning eagerly. */
  private readonly closePromise: Promise<void>;
  private closeResolve!: () => void;

  constructor(private opts: CliStreamOptions = {}) {
    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });
  }

  /** True iff the underlying CLI process is alive and not closing. */
  get isAlive(): boolean {
    return this.spawned && !this.closing && this.child !== null && this.child.exitCode === null;
  }

  /** Current CLI session_id (set after the first `system/init` event). Use this
   *  to persist for cross-process resume via `resumeSessionId` on next ctor. */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /** True iff a sendMessage turn is currently in flight (between writeJson and
   *  the matching `result` event). Useful for callers that need to decide
   *  whether the next CLI assistant text is "turn output" vs "push notification". */
  get hasInflightTurn(): boolean {
    return this.currentTurn !== null;
  }

  /** Swap individual callback handlers without recreating the session. Pass
   *  `undefined` for a key to clear that handler. Other keys are untouched.
   *  Intended for dev-handler reuse across turns when each turn needs to wire
   *  a fresh statusMsg / onAssistantText sink. */
  updateCallbacks(patch: Partial<CliStreamCallbacks>): void {
    if (!this.opts.callbacks) this.opts.callbacks = {};
    const cbs = this.opts.callbacks as Record<string, unknown>;
    for (const key of Object.keys(patch) as CallbackKey[]) {
      const v = patch[key];
      if (v === undefined) {
        delete cbs[key];
      } else {
        cbs[key] = v;
      }
    }
  }

  /** Send one user turn; resolves with full assistant text after `result`. */
  async sendMessage(prompt: string): Promise<{ text: string; sessionId?: string }> {
    if (!this.spawned) this.spawnChild();
    if (!this.isAlive) {
      throw new Error("CliStreamSession is not alive (closed or crashed)");
    }
    if (this.currentTurn) {
      throw new Error("CliStreamSession busy: previous turn not finished");
    }

    // Reset the rolling stderr tail at turn start: it's a per-turn diagnostic
    // appended to THIS turn's rejection. Carrying a previous turn's stderr
    // (e.g. a spawn-time line echoing `--resume`) across turns would poison
    // later error classification (dev-handler's resume self-heal regex).
    this.stderrTail = "";

    // A new user turn supersedes any self-fired (out-of-turn) turn still in
    // flight — pin the flag to false at the turn boundary so its lifecycle
    // never desyncs from an interleaving self-turn/user-turn result ordering.
    // Left stuck true, the next self-turn's onOutOfTurnStart would never fire
    // and the bg tracker would lose the summary hold for the rest of the session.
    this.outOfTurnActive = false;

    return new Promise<{ text: string; sessionId?: string }>((resolve, reject) => {
      this.currentTurn = { resolve, reject, assistantText: "" };
      const userMsg = {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: prompt }] },
      };
      const ok = this.writeJson(userMsg);
      if (!ok) {
        this.currentTurn = null;
        reject(new Error(this.withStderrTail("Failed to write user message — stdin closed")));
        return;
      }
      this.resetIdleTimer();
    });
  }

  /** Close the session: stdin EOF first (graceful), SIGTERM process group after
   *  graceMs. Resolves only when the child fully exits. Idempotent.
   *
   *  Pick `graceMs` based on use case:
   *    - chat provider multi-turn pool eviction: small (1000ms) — caller
   *      doesn't care about background-tool cleanup, wants the slot freed fast
   *    - dev-handler single-turn: large (30000ms) — Claude may have launched
   *      `pm2 logs` / tail / Monitor that needs time to drain
   *    - !stop user interruption: 0 — kill immediately */
  async cancel(graceMs: number = CANCEL_GRACE_MS): Promise<void> {
    if (!this.spawned) return; // never spawned, nothing to do
    if (this.closing) return this.closePromise;
    this.closing = true;
    this.killedBy = "cancel";
    log.info({ pid: this.child?.pid, sessionId: this.sessionId, graceMs }, "CliStreamSession.cancel");

    try { this.child?.stdin?.end(); } catch { /* ignore */ }

    if (graceMs <= 0) {
      this.killTreeEscalating();
    } else {
      setTimeout(() => {
        if (!this.child || this.child.exitCode !== null) return;
        this.killTreeEscalating();
      }, graceMs).unref();
    }

    return this.closePromise;
  }

  /** Collect the set of process-group IDs spanning the entire descendant tree
   *  rooted at `rootPid` (inclusive). Claude spawns its Bash / tool children
   *  into their OWN process groups (each `pgid == its own pid`), so killing
   *  only the root's PGID — what the old `sigtermProcessGroup` did — misses
   *  them entirely (the !stop / idle-timeout bug). We walk `ps` once, follow
   *  the ppid links down from rootPid, and collect every descendant's PGID.
   *  PGIDs survive re-parenting (a child whose parent dies first reparents to
   *  launchd but keeps its PGID), so they're a stabler kill handle than chasing
   *  live PIDs across a racing tree. */
  private async collectTreePgids(rootPid: number): Promise<Set<number>> {
    const out = await new Promise<string>((res) => {
      const c = spawn("ps", ["-A", "-o", "pid=,ppid=,pgid="], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      let buf = "";
      c.stdout?.on("data", (d) => (buf += d.toString()));
      c.on("close", () => res(buf));
      c.on("error", () => res(""));
    });
    const pgidOf = new Map<number, number>();
    const childrenOf = new Map<number, number[]>();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const pgid = Number(m[3]);
      pgidOf.set(pid, pgid);
      const sibs = childrenOf.get(ppid);
      if (sibs) sibs.push(pid);
      else childrenOf.set(ppid, [pid]);
    }
    const pgids = new Set<number>();
    const seen = new Set<number>();
    const queue = [rootPid];
    while (queue.length) {
      const pid = queue.shift()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const pgid = pgidOf.get(pid);
      if (pgid !== undefined) pgids.add(pgid);
      for (const child of childrenOf.get(pid) ?? []) queue.push(child);
    }
    return pgids;
  }

  /** Signal every process group in `pgids`. Groups that already exited yield
   *  ESRCH and are ignored. Both the SIGTERM and the SIGKILL phase signal the
   *  SAME snapshot, so escalation never depends on this.child still being set. */
  private signalPgids(pgids: Set<number>, signal: NodeJS.Signals): void {
    for (const pgid of pgids) {
      try {
        process.kill(-pgid, signal);
      } catch { /* group already gone */ }
    }
  }

  /** SIGTERM the whole tree now, then SIGKILL anything still alive after the
   *  escalation window. Snapshots the descendant PGID set up front — while the
   *  root child is alive and its ppid links are intact — and signals that SAME
   *  snapshot for both phases. The SIGKILL is deliberately NOT gated on
   *  this.child: cleanup() nulls it the instant the root closes, so a root that
   *  honors SIGTERM first would otherwise short-circuit the SIGKILL and leave an
   *  independent descendant PGID (a wedged grep) alive — the original !stop bug.
   *  PGIDs survive the owning leader's exit/reparent, so the snapshot stays a
   *  valid kill handle for the whole escalation window. Shared by cancel() and
   *  the idle-timeout path so both have the same teeth. */
  private killTreeEscalating(): void {
    const pid = this.child?.pid;
    if (!pid) return;
    void (async () => {
      let pgids: Set<number>;
      try {
        pgids = await this.collectTreePgids(pid);
      } catch {
        pgids = new Set([pid]); // fallback: at least the root's own group
      }
      if (pgids.size === 0) pgids.add(pid);
      this.signalPgids(pgids, "SIGTERM");
      setTimeout(() => this.signalPgids(pgids, "SIGKILL"), TREE_KILL_ESCALATION_MS).unref();
    })();
  }

  // ─── spawn + stdin/stdout plumbing ───────────────────────────────────────

  private spawnChild(): void {
    const model = this.opts.model ?? CLAUDE_CLI_MODEL;
    // -p (--print) is required for stream-json I/O. Without it, --input-format
    // stream-json is silently ignored and the CLI starts an interactive session.
    const args: string[] = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--model", model,
      // Built-in AskUserQuestion silently fails in headless -p mode (no TTY,
      // no GUI). Banning it forces the model to fall back on our ask_user
      // MCP tool when an MCP route is wired (see system-prompt redirect below).
      "--disallowedTools", "AskUserQuestion",
    ];

    // Trusted dev-handler channels opt into bypassPermissions so the model can
    // edit files / run commands without the headless approval dead-end. The
    // customer-facing chat-reply provider never sets this → stays default-deny.
    if (this.opts.bypassPermissions) {
      args.push("--permission-mode", "bypassPermissions");
    }

    if (this.opts.effort) args.push("--effort", this.opts.effort);
    if (this.opts.resumeSessionId) {
      args.push("--resume", this.opts.resumeSessionId);
    }
    // Compose system prompt: caller's prompt + (when ask-user MCP is wired)
    // a redirect hint pointing to the MCP tool. Without this hint the model
    // sees "AskUserQuestion is disabled" but doesn't know what to use
    // instead, and fabricates "user cancelled" / "user did not respond"
    // text instead of asking via the available channel.
    const systemPromptParts: string[] = [];
    if (this.opts.systemPrompt) systemPromptParts.push(this.opts.systemPrompt);
    if (this.opts.mcpConfigPath) systemPromptParts.push(ASK_USER_MCP_HINT);
    // Only inject when bypassPermissions=true — i.e. trusted dev channels
    // where the model can actually issue `run_in_background: true` Bash.
    // Customer-facing chat replies stay default-deny on Bash; the discipline
    // block would be dead text there.
    if (this.opts.bypassPermissions) systemPromptParts.push(BG_TASK_DISCIPLINE);
    if (systemPromptParts.length > 0) {
      args.push("--append-system-prompt", systemPromptParts.join("\n\n"));
    }
    if (this.opts.addDirs?.length) {
      args.push("--add-dir", ...this.opts.addDirs);
    }
    if (this.opts.mcpConfigPath) {
      args.push("--mcp-config", this.opts.mcpConfigPath);
    }

    log.info(
      {
        cwd: this.opts.cwd,
        model,
        effort: this.opts.effort,
        resume: this.opts.resumeSessionId,
        mcp: this.opts.mcpConfigPath,
        hasSystemPrompt: !!this.opts.systemPrompt,
        addDirs: this.opts.addDirs?.length ?? 0,
      },
      "Spawning Claude CLI (stream-json bidi)",
    );

    // Force the child's IANA timezone to match the app's configured one
    // (config.cron.timezone, default Asia/Tokyo). Without this Claude CLI's
    // built-in "Today's date is ..." system message uses the server's local
    // TZ — which on a UTC-clocked VM is wrong: at 22:30 UTC on a Friday the
    // CLI already thinks it's Saturday in JST, so "明天" becomes Sunday.
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAUDECODE: undefined,
      TZ: getAppTimezone(),
      // Mitigate the upstream "tool call could not be parsed (retry also
      // failed)" regression in Claude Code 2.1.x + Opus 4.7/4.8 (gh
      // claude-code #61133 / #63875): the failure is tied to the CLI routing
      // turns through an experimental model variant that sometimes returns
      // stop_reason:tool_use with no tool_use block. Opting out of experimental
      // betas keeps the dev CLI on the stable path — a production daemon wants
      // stability over beta features regardless. Confirmed present in the
      // 2.1.158 binary; does NOT change the model or thinking budget. This is a
      // frequency-reducing mitigation for an upstream bug, not a root-cause fix
      // (GenkiAI can't patch the CLI binary) — observe error rate after deploy.
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      // ask_user blocks on a human reply that can take minutes, hours, or span
      // overnight. Verified against the 2.1.170 binary: stdio MCP tool calls
      // (ask-user is stdio) get their per-call wall-clock limit from gWO(),
      // whose DEFAULT is FWO = 1e8 ms ≈ 27.78h, clamped to [1000, Ug7] where
      // Ug7 = 2147483647 (INT32_MAX) ≈ 24.85 days. (The ~60s default is gg7(),
      // the HTTP-transport path — not us.) Left at default, the ask would be
      // capped at ~27.78h (and our old 24h PendingAsk timer was the binding
      // limit); on expiry the CLI aborts the tool fetch → the MCP child's
      // socket resets → internal-ask-server's res.on("close") cancels the
      // pending entry, so a later reply finds nothing to resolve. We set the
      // tool timeout to claude's exact ceiling — the longest wait the CLI
      // permits. This is NOT literally infinite: the CLI hard-clamps at ~24.85
      // days and we cannot patch the binary; for a human reply that's
      // effectively forever. Other (fast) MCP tools are unaffected; a genuinely
      // hung non-ask MCP tool is still caught by the stdout-idle watchdog
      // (which only pauses DURING an ask_user call). NOTE: MCP_TIMEOUT is the
      // server CONNECTION timeout (default 30s), not the tool-call limit — we
      // deliberately leave it at default so a broken MCP server still fails
      // fast at startup.
      MCP_TOOL_TIMEOUT: "2147483647",
      // 上面那笔硬超时**不够**（2026-07-31 的课，DESIGN「Stdio MCP servers」第 5 条）：CLI 另有
      // 一根独立的 idle 看门狗 `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ?? (stdio?1800000:300000)`——
      // stdio MCP 工具 30 分钟无进展即 abort，ask 挂过夜必死。0 = 禁用（读取器无 {min:1}）。
      // Studio 两席（cli-session/assistant）当时就补了，daemon 这席漏到 review#1 才回填。
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
    };
    if (this.opts.sessionKey) childEnv["GENKIAI_SESSION_KEY"] = this.opts.sessionKey;
    if (this.opts.internalAskUrl) childEnv["GENKIAI_INTERNAL_ASK_URL"] = this.opts.internalAskUrl;

    // 已知缺口：这里没带 Studio 席位的设置隔离参数（`--setting-sources ""`、`--settings` 里的 `disableAllHooks:true`
    // 与两个 settings 文件名的 Edit deny，见 client/server/src/engine/cli-session.ts 的 `ISOLATED_SETTINGS_CLI_ARGS`）。cwd 下的
    // `.claude/settings*.json` 与 hooks 对这只 claude 仍然生效。
    let child: ChildProcess;
    try {
      child = spawn(CLAUDE_BIN, args, {
        cwd: this.opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv,
        detached: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to spawn claude: ${msg}`);
    }

    this.child = child;
    this.spawned = true;

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));
    child.on("error", (err) => this.onProcessError(err));
    child.on("close", (code, signal) => this.onClose(code, signal));
  }

  private writeJson(obj: unknown): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "writeJson failed");
      return false;
    }
  }

  private onStdout(chunk: Buffer): void {
    // Any new stdout activity means: if we WERE waiting for ask_user, the
    // tool result has come back and the CLI is generating again — exit the
    // pause. processLine below will set it back to true if the very next
    // event is another tool_use(ask_user).
    if (this.inAskUserCall) {
      this.inAskUserCall = false;
      this.opts.callbacks?.onAskUserStateChange?.(false);
    }
    this.resetIdleTimer();
    this.lineBuffer += chunk.toString();
    const lines = this.lineBuffer.split("\n");
    this.lineBuffer = lines.pop() ?? "";
    for (const line of lines) this.processLine(line);
  }

  private onStderr(chunk: Buffer): void {
    this.resetIdleTimer();
    const text = chunk.toString();
    // Rolling 2KB tail for error reporting (FIX: rejections used to carry a
    // bare "CLI exited with code 1" with the actual cause discarded).
    this.stderrTail = (this.stderrTail + text).slice(-2048);
    log.debug({ text: text.slice(0, 500) }, "CLI stderr");
    this.opts.callbacks?.onStderr?.(text);
  }

  /** Append the rolling stderr tail to an error message. The tail passes
   *  through verbatim (no sanitizing/escaping) — downstream self-healing
   *  pattern-matches strings like "No conversation found" out of it. */
  private withStderrTail(msg: string): string {
    return this.stderrTail ? `${msg} | stderr tail: ${this.stderrTail}` : msg;
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return; // non-JSON garbage — ignore
    }

    const type = event.type as string | undefined;

    // system/init — capture session_id
    if (type === "system" && event.subtype === "init") {
      const sid = event.session_id as string | undefined;
      if (sid && sid !== this.sessionId) {
        this.sessionId = sid;
        this.opts.callbacks?.onSessionId?.(sid);
      }
      return;
    }

    // system/task_started — claude CLI started a backgrounded Bash task
    // (run_in_background:true). The task lives in the CLI's session even
    // after the user-initiated turn returns its `result` event.
    if (type === "system" && event.subtype === "task_started") {
      const taskId = event.task_id as string | undefined;
      const description = event.description as string | undefined;
      const taskType = event.task_type as string | undefined;
      if (taskId) {
        this.bgTaskInfo.set(taskId, { description });
        this.opts.callbacks?.onBackgroundTaskStart?.(taskId, description, taskType);
      }
      return;
    }

    // system/task_updated — background task entered a terminal state. The
    // patch payload tells us which one (completed / failed) and the end_time.
    if (type === "system" && event.subtype === "task_updated") {
      const patch = event.patch as Record<string, unknown> | undefined;
      const status = patch?.status as string | undefined;
      if (status === "completed" || status === "failed") {
        const taskId = event.task_id as string | undefined;
        if (taskId) {
          const info = this.bgTaskInfo.get(taskId);
          this.bgTaskInfo.delete(taskId);
          this.opts.callbacks?.onBackgroundTaskEnd?.(taskId, status, info?.description, "task_updated");
        }
      }
      return;
    }

    // system/task_progress — periodic liveness heartbeat the CLI emits while a
    // subagent task runs. Per-spike: payload carries `description` (current
    // sub-tool the subagent is running, e.g. "Running Pause 3 seconds"),
    // `last_tool_name`, `subagent_type`, `usage.{total_tokens,tool_uses,
    // duration_ms}`. We forward description + usage — usage is the same
    // first-party per-task counter claude's own task registry tracks, and the
    // BgTaskTracker UI renders it as live token spend on agent rows (the old
    // single-line-row constraint that justified dropping it is gone since the
    // ⎿-detail-line grammar landed). `last_tool_name`/`duration_ms` stay
    // unforwarded: the description already names the active tool, and elapsed
    // is computed daemon-side from startedAt.
    // `local_bash` bg tasks do NOT emit task_progress — they're silent between
    // task_started and task_updated. dev-handler treats this as a fact and
    // lets the health-light tier decay purely on elapsed-since-start for bash.
    if (type === "system" && event.subtype === "task_progress") {
      const taskId = event.task_id as string | undefined;
      const description = event.description as string | undefined;
      const rawUsage = event.usage as Record<string, unknown> | undefined;
      const totalTokens = typeof rawUsage?.["total_tokens"] === "number" ? rawUsage["total_tokens"] : undefined;
      const toolUses = typeof rawUsage?.["tool_uses"] === "number" ? rawUsage["tool_uses"] : undefined;
      const usage = totalTokens !== undefined || toolUses !== undefined ? { totalTokens, toolUses } : undefined;
      if (taskId) this.opts.callbacks?.onBackgroundTaskProgress?.(taskId, description, usage);
      return;
    }

    // system/task_notification — the canonical terminal event for ALL Bash
    // tasks the CLI tracks (both run_in_background:true AND synchronous
    // tool_use Bash calls). For background tasks it arrives AFTER task_updated
    // (which we've already handled above, dropping the bgTaskInfo entry); for
    // synchronous Bash calls the CLI emits task_started + task_notification
    // but does NOT emit task_updated — a known upstream asymmetry in
    // stream-json bidi mode (see gh anthropics/claude-code #59962 and the
    // related family #44783/#48312/#55893/#58637/#59900: "completed
    // subprocess/subagent work can leave visible task state stuck
    // in_progress"). Without reconciling here, a synchronous long Bash (e.g.
    // the review skill's `prefetch | cli.mjs` pipeline running for minutes)
    // would leave activeBgTasks pinned at 1 until the 10min stall watchdog
    // fired, even though tool_result already returned and the work is done.
    //
    // Reconciliation: if bgTaskInfo still holds this taskId, task_updated
    // never ran — use task_notification as the implicit terminal signal.
    // Otherwise (normal background path) it was already handled; skip to
    // avoid double-firing.
    //
    // (Self-fired turns DO happen in long-lived bidi mode with current CLI
    //  versions: after task_notification the CLI fires a "Background X
    //  completed" turn whose result.origin.kind === "task-notification". Its
    //  text reaches us via onPushAssistantText, and onOutOfTurnStart/End
    //  bracket it so the bg tracker holds the stream + typing alive until it
    //  finishes. An earlier note here claimed bidi mode stays silent — that is
    //  no longer true; the 🐒 summaries the user sees are exactly these turns.)
    if (type === "system" && event.subtype === "task_notification") {
      const taskId = event.task_id as string | undefined;
      const status = event.status as string | undefined;
      // Mirror the sibling task_updated guard: only act on the documented
      // terminal statuses. Unknown / cancelled / future-additions values
      // are skipped — bgTaskInfo entry stays put so the stall watchdog can
      // still finalize it later if no other resolution arrives.
      if (
        taskId &&
        this.bgTaskInfo.has(taskId) &&
        (status === "completed" || status === "failed")
      ) {
        const info = this.bgTaskInfo.get(taskId);
        this.bgTaskInfo.delete(taskId);
        this.opts.callbacks?.onBackgroundTaskEnd?.(
          taskId,
          status,
          info?.description,
          "task_notification",
        );
      }
      return;
    }

    if (type === "assistant") {
      this.handleAssistantEvent(event);
      return;
    }

    // system/user — carries tool_result content blocks. For `run_in_background:
    // true` Bash launches the CLI tags the user event with
    // `tool_use_result.backgroundTaskId` (set ONLY for the launch-response of a
    // background task — synchronous Bash, MCP calls, and every other tool_result
    // leave the field unset). When present, the content text contains
    // "Output is being written to: <path>. You will be notified..." — we
    // extract the path and surface it so subscribers can fs.stat that file's
    // mtime as a real heartbeat (bash bg tasks emit no task_progress events,
    // see onBackgroundTaskOutputFile jsdoc for the full rationale).
    if (type === "user") {
      this.handleUserEvent(event);
      return;
    }

    if (type === "result") {
      const sid = event.session_id as string | undefined;
      if (sid && sid !== this.sessionId) {
        this.sessionId = sid;
        this.opts.callbacks?.onSessionId?.(sid);
      }
      const resultText = typeof event.result === "string" ? event.result : "";
      const turn = this.currentTurn;
      if (turn) {
        this.currentTurn = null;
        if (this.idleTimer) {
          clearTimeout(this.idleTimer);
          this.idleTimer = null;
        }
        // 错误 result 是一轮的死亡通知，不是产出（Studio 席 B21 bugfind#1 同病，这里是 daemon
        // 席的回填）：失效 resume 时 CLI 只吐 {subtype:"error_during_execution", is_error:true,
        // errors:[...]} 一个事件（result 字符串缺失）就退 code=1 —— 按成功 resolve 会吞成
        // "空文本成功轮"，providers/claude-cli 里按 reject 文案匹配 "No conversation found"
        // 的 resume 自愈整条旁路。reject 并把 errors[] 原文带进 message，自愈才接得住。
        if (event.is_error === true) {
          const subtype = typeof event.subtype === "string" ? event.subtype : "error";
          const errors = Array.isArray(event.errors) ? (event.errors as unknown[]).filter((e): e is string => typeof e === "string") : [];
          const detail = errors.join("; ") || resultText || subtype;
          turn.reject(new Error(this.withStderrTail(`CLI turn errored (${subtype}): ${detail}`)));
        } else {
          const text = resultText || turn.assistantText;
          turn.resolve({ text, sessionId: this.sessionId ?? undefined });
        }
      } else if (this.outOfTurnActive) {
        // Terminal event of a self-fired turn (no sendMessage turn was ever in
        // flight). The summary has fully streamed — let the bg tracker arm its
        // deferred stream release now.
        this.outOfTurnActive = false;
        this.opts.callbacks?.onOutOfTurnEnd?.();
      }
      return;
    }

    // sdk_control_request — CLI is asking for permission to use a tool
    if (type === "sdk_control_request") {
      this.handleControlRequest(event).catch((err) => {
        log.error({ err: err instanceof Error ? err.message : String(err) }, "control_request handling threw");
      });
      return;
    }

    // Other event types (user echo, stream deltas, etc.) — ignored for now
  }

  private handleAssistantEvent(event: Record<string, unknown>): void {
    const message = event.message as Record<string, unknown> | undefined;
    const content = message?.content as unknown;
    if (!Array.isArray(content)) return;

    // First assistant event with no sendMessage turn in flight = the CLI
    // started a self-fired turn (the task-notification summary after a bg task
    // finished). Mark its start once so the bg tracker holds the stream +
    // typing open until the matching `result` (see onOutOfTurnStart jsdoc).
    if (this.currentTurn === null && !this.outOfTurnActive) {
      this.outOfTurnActive = true;
      this.opts.callbacks?.onOutOfTurnStart?.();
    }

    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        if (this.currentTurn) {
          // Normal flow: assistant text emitted as part of an in-flight user
          // turn (between sendMessage's writeJson and the `result` event).
          this.currentTurn.assistantText += b.text;
          this.opts.callbacks?.onAssistantText?.(b.text);
        } else {
          // No turn in flight → the CLI started a self-initiated turn. This
          // happens after a background task finishes: CLI auto-fires a new
          // `assistant` turn whose `result.origin.kind === "task-notification"`,
          // typically saying "Background command X completed (exit 0)". Surface
          // it as a proactive push so the caller can notify the user channel.
          this.opts.callbacks?.onPushAssistantText?.(b.text);
        }
      } else if (b.type === "tool_use") {
        const name = (b.name as string) ?? "tool";
        this.opts.callbacks?.onToolUse?.(name, b.input);
        // ask_user MCP tool: CLI is about to block on the user's reply
        // indefinitely (no timeout — see MCP_TOOL_TIMEOUT lift at spawn and the
        // PendingAskRegistry no-timer default). Pause the stdout-idle watchdog
        // so it doesn't SIGTERM the child during a legitimate long wait.
        // Resumed on next stdout activity (i.e. when the tool_result comes back).
        if (name.startsWith("mcp__") && name.includes("ask_user")) {
          if (!this.inAskUserCall) {
            this.inAskUserCall = true;
            this.opts.callbacks?.onAskUserStateChange?.(true);
          }
          if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
          }
        }
      }
    }
  }

  /** Extract the output file path from a Bash `run_in_background:true`
   *  launch response. The CLI tags such user events with
   *  `tool_use_result.backgroundTaskId` (absent for any other tool_result), so
   *  we filter on that and parse the path out of the content text. The text
   *  format is hardcoded in Claude Code's Bash tool: "Output is being written
   *  to: <path>. You will be notified..." — we anchor on ". You" rather than
   *  the next whitespace because the path is whitespace-free but ends in
   *  ".output" (a literal dot in the path before the format trailer's dot). */
  private handleUserEvent(event: Record<string, unknown>): void {
    const toolUseResult = event.tool_use_result as Record<string, unknown> | undefined;
    const taskId = toolUseResult?.backgroundTaskId as string | undefined;
    if (!taskId) return;

    const message = event.message as Record<string, unknown> | undefined;
    const content = message?.content as unknown;
    if (!Array.isArray(content)) return;

    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_result") continue;
      const text = typeof b.content === "string" ? b.content : "";
      const match = text.match(/Output is being written to:\s+(\S+?)\.\s+You/);
      if (!match) continue;
      const outputFile = match[1];
      if (!outputFile) continue;
      this.opts.callbacks?.onBackgroundTaskOutputFile?.(taskId, outputFile);
      return;
    }
  }

  /**
   * sdk_control_request shape (verified against Roasbeef/claude-agent-sdk-go cli-protocol.md):
   *   {
   *     type: "sdk_control_request",
   *     request: {
   *       subtype: "permission",
   *       request_id: "perm_1",
   *       tool_name: "Bash",
   *       tool_input: { ... }
   *     }
   *   }
   *
   * control_response shape:
   *   { type: "control_response",
   *     response: {
   *       subtype: "success",
   *       request_id: "perm_1",
   *       response: { behavior: "allow" } | { behavior: "deny", message: "..." }
   *     }
   *   }
   */
  private async handleControlRequest(event: Record<string, unknown>): Promise<void> {
    const request = event.request as Record<string, unknown> | undefined;
    if (!request) return;

    const requestId = request.request_id as string | undefined;
    const subtype = request.subtype as string | undefined;
    if (!requestId) {
      log.warn({ event }, "sdk_control_request missing request_id");
      return;
    }

    if (subtype !== "permission") {
      log.warn({ subtype, requestId }, "Unsupported sdk_control_request subtype, denying");
      this.writeControlResponse(requestId, { behavior: "deny", message: `unsupported subtype: ${subtype}` });
      return;
    }

    const toolName = (request.tool_name as string) ?? "unknown";
    const toolInput = (request.tool_input ?? {}) as Record<string, unknown>;

    const handler = this.opts.callbacks?.onCanUseTool;
    let decision: CanUseToolDecision;
    if (!handler) {
      // No handler registered → default allow (matches CLI's normal interactive
      // permission default; if caller wants stricter, they should register one).
      decision = { behavior: "allow" };
    } else {
      try {
        decision = await handler({ toolName, toolInput });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ err: msg, toolName }, "onCanUseTool threw, denying");
        decision = { behavior: "deny", message: `handler error: ${msg}` };
      }
    }

    this.writeControlResponse(requestId, decision);
  }

  private writeControlResponse(requestId: string, decision: CanUseToolDecision): void {
    const responseBody = decision.behavior === "allow"
      ? { behavior: "allow" as const }
      : { behavior: "deny" as const, message: decision.message };

    this.writeJson({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: responseBody,
      },
    });
  }

  private onProcessError(err: Error): void {
    log.error({ err: err.message }, "CLI process error");
    const turn = this.currentTurn;
    this.currentTurn = null;
    if (turn) turn.reject(new Error(this.withStderrTail(`CLI process error: ${err.message}`)));
    this.cleanup();
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    log.info(
      {
        code,
        signal,
        killedBy: this.killedBy,
        sessionId: this.sessionId,
        hadCurrentTurn: !!this.currentTurn,
        stderrTail: this.stderrTail.slice(-300),
      },
      "CLI closed",
    );

    // Drain any partial buffered line
    if (this.lineBuffer.trim()) {
      this.processLine(this.lineBuffer);
      this.lineBuffer = "";
    }

    const turn = this.currentTurn;
    this.currentTurn = null;
    if (turn) {
      // Resolve ONLY when the turn ended in a state the caller can trust:
      //   - killedBy "cancel": user-initiated stop — partial output returned
      //     by design (dev-handler banners it and offers continuation).
      //   - clean exit (code 0) before the `result` event: rare but benign.
      // Everything else — idle-timeout kill, non-zero exit, signal kill
      // (code===null && signal) — used to RESOLVE with whatever truncated
      // assistantText had accumulated, so SIGTERM'd turns were delivered to
      // users as normal (empty/truncated) replies. Reject instead, carrying
      // killedBy/signal/code plus the stderr tail for diagnosis.
      if (this.killedBy === "cancel") {
        turn.resolve({ text: turn.assistantText, sessionId: this.sessionId ?? undefined });
      } else if (code === 0 && this.killedBy === null) {
        turn.resolve({ text: turn.assistantText, sessionId: this.sessionId ?? undefined });
      } else {
        turn.reject(
          new Error(
            this.withStderrTail(
              `CLI exited mid-turn (code=${code}, signal=${signal ?? "none"}, killedBy=${this.killedBy ?? "none"})`,
            ),
          ),
        );
      }
    }

    this.cleanup();
  }

  private cleanup(): void {
    this.closing = true;
    this.child = null;
    this.outOfTurnActive = false;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    // Wake any pending cancel() awaiter
    this.closeResolve();
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.currentTurn) return;       // only arm timer while a turn is in flight
    if (this.inAskUserCall) return;      // ask_user is a legitimate long wait
    const timeout = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.idleTimer = setTimeout(() => {
      log.warn({ pid: this.child?.pid, timeout }, "CLI idle timeout, killing process tree");
      this.killedBy = "idle";
      this.killTreeEscalating();
    }, timeout);
  }
}
