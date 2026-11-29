import { readFileSync } from "node:fs";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CliStreamSession } from "../cli-stream-session.js";
import type { AIProvider } from "../types.js";
import type { ChatParams, ChatResponse, ChatChunk } from "../../shared/types.js";
import { createLayerLogger } from "../../shared/logger.js";
import { getDefaultEffort } from "../../shared/effort.js";
import { CLAUDE_CLI_MODEL } from "../../shared/models.js";

const log = createLayerLogger("provider:claude-cli");
/** Resolved at module load — `DEFAULT_EFFORT_INDEX` (= -2) against the
 *  claude scale defined in shared/effort.ts. Edit that file to change the
 *  daemon-wide default; this constant tracks it automatically. */
const CLAUDE_CLI_DEFAULT_EFFORT = getDefaultEffort("claude");
/** Pool entry idle eviction — long enough to survive a conversation
 *  pause (model-thinking, user typing) but short enough to release child
 *  processes during dead time. */
const POOL_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/** Hard cap on concurrently pooled CLI children — each is a full Claude CLI
 *  process; beyond this we LRU-evict (idle entries first). Evicted
 *  conversations aren't lost: their CLI session id is persisted and the next
 *  turn respawns with --resume. */
const MAX_POOL_SESSIONS = 8;
/** Debounce for persisting the sessionKey→cliSessionId map. */
const SESSION_MAP_SAVE_DEBOUNCE_MS = 1000;
/** Claude CLI's --resume failure marker ("No conversation found with session
 *  ID: …" on stderr). CliStreamSession passes the stderr tail through
 *  verbatim in its rejection messages, so we can self-heal: clear the stale
 *  stored id and retry fresh once with inline history. Exported as the single
 *  source of truth — dev-handler's channel-session self-heal reuses it instead
 *  of a looser regex (a bare `resume` alternative false-matches any error whose
 *  stderr tail merely echoes the `--resume` flag). */
export const RESUME_FAILURE_PATTERN = /no conversation found/i;

/** Ask-user routing config, set once at bootstrap. When unset, the CLI
 *  spawns without ask_user MCP support — provider still works, but the model
 *  has no way to ask follow-up questions. */
let askRoutingConfig: { mcpConfigPath: string; internalAskUrl: string } | null = null;

/** Bootstrap-time hook: register the path to the generated MCP config file
 *  and the internal ask server URL. Both are propagated to every spawned
 *  CliStreamSession so child Claude CLIs load the ask-user MCP and can
 *  call back to the main process. */
export function configureClaudeCliAsk(opts: {
  mcpConfigPath: string;
  internalAskUrl: string;
}): void {
  askRoutingConfig = opts;
  log.info({ mcpConfigPath: opts.mcpConfigPath, internalAskUrl: opts.internalAskUrl }, "Ask routing configured");
}

interface PoolEntry {
  session: CliStreamSession;
  /** System prompt the session was spawned with. CLI freezes
   *  --append-system-prompt at spawn time, so any drift forces an evict-and-respawn. */
  systemPrompt: string;
  /** Wall-clock of last sendMessage; idle sweep compares against this. */
  lastUseAt: number;
  /** Idle eviction timer — only armed when no sendMessage is in-flight. While
   *  a sendMessage is awaiting (including long ask_user waits), this is
   *  cleared so the entry isn't evicted out from under an active turn. */
  idleTimer: NodeJS.Timeout | null;
  /** Per-entry mutex chain: serialize concurrent chat() calls on the same
   *  sessionKey. CliStreamSession.sendMessage rejects re-entry, so we queue
   *  at the pool layer to give callers a clean wait instead of an error. */
  inflight: Promise<unknown>;
  /** CLI session id this entry was spawned to --resume from (undefined for a
   *  fresh spawn). Used to recognize resume failures and self-heal. */
  resumedFrom?: string;
}

/**
 * Claude CLI provider with two paths:
 *
 *   1. Pooled multi-turn (when ChatParams.sessionKey is set) —
 *      sessionKey → CliStreamSession child reused across turns; CLI is the
 *      conversation-context source of truth (decision A: history is NOT
 *      replayed via system prompt). Idle entries are evicted after
 *      POOL_IDLE_TIMEOUT_MS. System-prompt drift between calls forces respawn.
 *
 *   2. Ephemeral single-turn (no sessionKey) — spawn, send, gracefully close.
 *      Used by callers that don't track conversation continuity (distillation,
 *      one-off audits, sub-tasks inside a compound plan that aren't tied to
 *      the user's chat thread). History is inlined into the system prompt so
 *      the CLI sees prior context within the single call.
 *
 * Authentication: uses local `claude` binary's logged-in subscription
 * (Pro/Max) — no API key needed. Other roles (extraction/lightweight/judgment)
 * still go through the Anthropic API providers.
 */
export class ClaudeCliProvider implements AIProvider {
  readonly name = "claude-cli";
  private readonly pool = new Map<string, PoolEntry>();
  /** Persisted sessionKey → CLI session id map. Survives idle eviction, LRU
   *  eviction AND daemon restarts: respawns pass `--resume <id>` so the CLI
   *  restores the full conversation context instead of starting blank. */
  private readonly sessionMapPath = join(process.cwd(), "data", "cli-pool-sessions.json");
  private readonly cliSessionIds: Map<string, string>;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.cliSessionIds = this.loadSessionMap();
  }

  isAvailable(): boolean {
    return true;
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    const sessionKey = params.sessionKey;
    if (sessionKey) {
      return this.pooledChat(sessionKey, params);
    }
    return this.singleTurnChat(params);
  }

  async *chatStream(_params: ChatParams): AsyncIterable<ChatChunk> {
    // Streaming is supported by the CLI's stream-json events, but the chat
    // role currently doesn't ask for it (Controller falls back to chat()
    // when chatStream throws). Wire up later if needed.
    throw new Error("ClaudeCliProvider does not support streaming");
  }

  // ─── Pooled multi-turn ───────────────────────────────────────────────────

  private async pooledChat(
    sessionKey: string,
    params: ChatParams,
    retryOpts?: { forceFreshWithInlineHistory?: boolean },
  ): Promise<ChatResponse> {
    const { systemPrompt, lastUserMsg, historyForSystemPrompt } = this.extractLatestTurn(params);
    if (!lastUserMsg) {
      throw new Error("ClaudeCliProvider.chat: no user message in ChatParams");
    }

    let entry = this.pool.get(sessionKey);

    // Resume-failure retry path: any existing entry is stale — force a fresh
    // spawn (stored id already cleared by the caller below).
    if (entry && retryOpts?.forceFreshWithInlineHistory) {
      await this.evict(sessionKey);
      entry = undefined;
    }

    // System prompt drift → evict and respawn (CLI froze the old prompt).
    if (entry && entry.systemPrompt !== systemPrompt) {
      log.info({ sessionKey }, "System prompt drift, evicting pool entry");
      await this.evict(sessionKey);
      entry = undefined;
    }

    // Crashed / closed entry → evict.
    if (entry && !entry.session.isAlive) {
      log.info({ sessionKey }, "Pool entry not alive (crashed/closed), evicting");
      await this.evict(sessionKey);
      entry = undefined;
    }

    if (!entry) {
      // Respawn with --resume when we have a stored CLI session id (idle/LRU
      // eviction, drift respawn, or daemon restart). The retry path skips
      // resume entirely and falls back to inline history instead.
      const resumeSessionId = retryOpts?.forceFreshWithInlineHistory
        ? undefined
        : this.cliSessionIds.get(sessionKey);
      const inlineHistory = retryOpts?.forceFreshWithInlineHistory
        ? historyForSystemPrompt
        : "";
      entry = this.spawnPoolEntry(sessionKey, systemPrompt, resumeSessionId, inlineHistory);
    }

    // Chain this turn after any in-flight one (per-entry mutex).
    const e = entry;
    const turn = e.inflight.then(async (): Promise<ChatResponse> => {
      // Re-verify liveness after the wait (prior turn may have killed the child).
      const cur = this.pool.get(sessionKey);
      if (!cur || cur !== e || !cur.session.isAlive) {
        // Lost the entry mid-wait — recurse for a fresh spawn.
        return this.pooledChat(sessionKey, params);
      }
      // Pause idle eviction for the duration of the sendMessage — including
      // arbitrarily long ask_user waits. Reschedule once the turn settles.
      if (cur.idleTimer) {
        clearTimeout(cur.idleTimer);
        cur.idleTimer = null;
      }
      try {
        const reply = await cur.session.sendMessage(lastUserMsg);
        cur.lastUseAt = Date.now();
        return {
          content: reply.text,
          usage: { promptTokens: 0, completionTokens: 0 },
        } satisfies ChatResponse;
      } catch (err) {
        // Self-heal a failed --resume: the stored id no longer exists on the
        // CLI side ("No conversation found" in the stderr tail of the
        // rejection). Clear it and retry ONCE with a fresh spawn that inlines
        // the caller-provided history into the system prompt (the CLI-side
        // context is gone, so this is the best continuity available). The
        // retry can't loop: its entry has resumedFrom undefined.
        const msg = err instanceof Error ? err.message : String(err);
        if (
          cur.resumedFrom &&
          !retryOpts?.forceFreshWithInlineHistory &&
          RESUME_FAILURE_PATTERN.test(msg)
        ) {
          log.warn(
            { sessionKey, resumedFrom: cur.resumedFrom },
            "CLI resume failed (stale session id) — clearing stored id, retrying fresh with inline history",
          );
          this.clearStoredCliSession(sessionKey);
          await this.evict(sessionKey);
          return this.pooledChat(sessionKey, params, { forceFreshWithInlineHistory: true });
        }
        throw err;
      } finally {
        // Re-arm idle timer after turn ends (success or failure). Re-fetch
        // cur in case it was evicted while we were awaiting.
        const after = this.pool.get(sessionKey);
        if (after && after === e) {
          after.idleTimer = this.scheduleIdleEvict(sessionKey);
        }
      }
    });
    // Swallow rejection on the chain so future awaiters aren't poisoned by a
    // failed predecessor — but pass it through to THIS caller.
    e.inflight = turn.catch(() => undefined);
    return turn;
  }

  /** Construct + register one pooled session. Enforces the pool cap
   *  (LRU-evicting synchronously from the map so concurrent callers can't
   *  overshoot), wires session-id persistence, optionally passes --resume
   *  and/or an inline-history system prompt suffix. `baseSystemPrompt` (NOT
   *  the suffixed spawn prompt) is stored for drift comparison so subsequent
   *  turns with the same base prompt reuse the entry. */
  private spawnPoolEntry(
    sessionKey: string,
    baseSystemPrompt: string,
    resumeSessionId: string | undefined,
    inlineHistory: string,
  ): PoolEntry {
    if (this.pool.size >= MAX_POOL_SESSIONS) this.evictLru();

    const spawnSystemPrompt = inlineHistory
      ? composeSystemPromptWithHistory(baseSystemPrompt, inlineHistory)
      : baseSystemPrompt;

    const newSession = new CliStreamSession({
      systemPrompt: spawnSystemPrompt || undefined,
      effort: CLAUDE_CLI_DEFAULT_EFFORT,
      model: CLAUDE_CLI_MODEL,
      sessionKey,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(askRoutingConfig ? {
        mcpConfigPath: askRoutingConfig.mcpConfigPath,
        internalAskUrl: askRoutingConfig.internalAskUrl,
      } : {}),
      callbacks: {
        onSessionId: (sid) => this.recordCliSessionId(sessionKey, sid),
      },
    });
    const entry: PoolEntry = {
      session: newSession,
      systemPrompt: baseSystemPrompt,
      lastUseAt: Date.now(),
      idleTimer: this.scheduleIdleEvict(sessionKey),
      inflight: Promise.resolve(),
      ...(resumeSessionId ? { resumedFrom: resumeSessionId } : {}),
    };
    this.pool.set(sessionKey, entry);
    log.info(
      {
        sessionKey,
        poolSize: this.pool.size,
        resume: resumeSessionId,
        inlineHistory: !!inlineHistory,
        askRouting: !!askRoutingConfig,
      },
      "Spawned new pooled CLI session",
    );
    return entry;
  }

  /** Evict the least-recently-used entry to make room under the pool cap.
   *  Prefers idle entries (idleTimer armed ⇔ no turn in flight); falls back
   *  to the globally oldest when everything is busy — the cap is hard.
   *  Deletion from the map is synchronous (inside evict()), so the caller's
   *  subsequent pool.set can't overshoot; child teardown finishes async. */
  private evictLru(): void {
    let oldestAnyKey: string | null = null;
    let oldestAnyAt = Infinity;
    let oldestIdleKey: string | null = null;
    let oldestIdleAt = Infinity;
    for (const [key, entry] of this.pool) {
      if (entry.lastUseAt < oldestAnyAt) {
        oldestAnyAt = entry.lastUseAt;
        oldestAnyKey = key;
      }
      if (entry.idleTimer !== null && entry.lastUseAt < oldestIdleAt) {
        oldestIdleAt = entry.lastUseAt;
        oldestIdleKey = key;
      }
    }
    const victim = oldestIdleKey ?? oldestAnyKey;
    if (!victim) return;
    log.warn(
      { sessionKey: victim, poolSize: this.pool.size, cap: MAX_POOL_SESSIONS, idleVictim: victim === oldestIdleKey },
      "Pool cap reached — LRU-evicting (conversation resumable via stored session id)",
    );
    this.evict(victim).catch((err) => {
      log.warn(
        { err: err instanceof Error ? err.message : String(err), sessionKey: victim },
        "LRU evict failed",
      );
    });
  }

  private scheduleIdleEvict(sessionKey: string): NodeJS.Timeout {
    const t = setTimeout(() => {
      log.info({ sessionKey, idleMs: POOL_IDLE_TIMEOUT_MS }, "Pool entry idle, evicting");
      this.evict(sessionKey).catch((err) => {
        log.warn(
          { err: err instanceof Error ? err.message : String(err), sessionKey },
          "Idle evict failed",
        );
      });
    }, POOL_IDLE_TIMEOUT_MS);
    t.unref();
    return t;
  }

  private async evict(sessionKey: string): Promise<void> {
    const entry = this.pool.get(sessionKey);
    if (!entry) return;
    this.pool.delete(sessionKey);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    await entry.session.cancel(1000);
  }

  /** Cancel and clear all pool entries, then flush the session-id map (for
   *  graceful shutdown — called via IntelligenceManager.shutdownProviders()).
   *  Persisted ids let the next daemon boot --resume every conversation. */
  async shutdown(): Promise<void> {
    const keys = [...this.pool.keys()];
    await Promise.all(keys.map((k) => this.evict(k)));
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.saveSessionMap();
  }

  // ─── Session-id persistence (sessionKey → CLI session id) ────────────────

  private recordCliSessionId(sessionKey: string, cliSessionId: string): void {
    if (this.cliSessionIds.get(sessionKey) === cliSessionId) return;
    this.cliSessionIds.set(sessionKey, cliSessionId);
    this.scheduleSessionMapSave();
  }

  private clearStoredCliSession(sessionKey: string): void {
    if (!this.cliSessionIds.delete(sessionKey)) return;
    this.scheduleSessionMapSave();
  }

  /** Debounced (1s) persist — session ids arrive in bursts (init + result
   *  events of the same turn). */
  private scheduleSessionMapSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveSessionMap();
    }, SESSION_MAP_SAVE_DEBOUNCE_MS);
    this.saveTimer.unref();
  }

  /** Atomic write: tmp file + rename (rename within the same dir is atomic on
   *  POSIX). */
  private async saveSessionMap(): Promise<void> {
    try {
      await mkdir(dirname(this.sessionMapPath), { recursive: true });
      const tmp = `${this.sessionMapPath}.tmp`;
      await writeFile(tmp, JSON.stringify(Object.fromEntries(this.cliSessionIds), null, 2), "utf-8");
      await rename(tmp, this.sessionMapPath);
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err), path: this.sessionMapPath },
        "Failed to persist CLI pool session map",
      );
    }
  }

  /** Hydrate at construction. Missing file (first boot) is normal; any other
   *  failure degrades to an empty map (conversations start fresh, nothing
   *  crashes). */
  private loadSessionMap(): Map<string, string> {
    try {
      const raw = readFileSync(this.sessionMapPath, "utf-8");
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const map = new Map<string, string>();
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && v) map.set(k, v);
      }
      log.info({ count: map.size }, "Loaded CLI pool session map");
      return map;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn(
          { err: err instanceof Error ? err.message : String(err), path: this.sessionMapPath },
          "Failed to load CLI pool session map — starting empty",
        );
      }
      return new Map();
    }
  }

  // ─── Ephemeral single-turn ───────────────────────────────────────────────

  /** No sessionKey path: spawn fresh, inline history into system prompt
   *  (CLI has no prior context), send the latest user msg, close. */
  private async singleTurnChat(params: ChatParams): Promise<ChatResponse> {
    const { systemPrompt, lastUserMsg, historyForSystemPrompt } = this.extractLatestTurn(params);
    if (!lastUserMsg) {
      throw new Error("ClaudeCliProvider.chat: no user message in ChatParams");
    }

    const fullSystemPrompt = historyForSystemPrompt
      ? composeSystemPromptWithHistory(systemPrompt, historyForSystemPrompt)
      : systemPrompt;

    log.info(
      { promptLength: lastUserMsg.length, hasSystemPrompt: !!fullSystemPrompt, mode: "single-turn" },
      "ClaudeCliProvider.chat (no sessionKey)",
    );

    const session = new CliStreamSession({
      systemPrompt: fullSystemPrompt || undefined,
      effort: CLAUDE_CLI_DEFAULT_EFFORT,
      model: CLAUDE_CLI_MODEL,
    });
    try {
      const reply = await session.sendMessage(lastUserMsg);
      return {
        content: reply.text,
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    } finally {
      await session.cancel(1000);
    }
  }

  /**
   * Pull the latest user message + the system prompt out of ChatParams.
   * For single-turn callers we also build a "history for system prompt"
   * since the CLI has no memory; pooled callers ignore that field because
   * the CLI itself remembers prior turns.
   */
  private extractLatestTurn(params: ChatParams): {
    systemPrompt: string;
    lastUserMsg: string;
    historyForSystemPrompt: string;
  } {
    const explicitSystem = params.systemPrompt
      ?? params.messages.find((m) => m.role === "system")?.content
      ?? "";
    const nonSystem = params.messages.filter((m) => m.role !== "system");
    const lastUserMsg = nonSystem.length > 0
      ? nonSystem[nonSystem.length - 1]!.content
      : "";
    const history = nonSystem.slice(0, -1);
    const historyForSystemPrompt = history.length > 0
      ? history
          .map((m) => `[${m.role === "user" ? "User" : "Assistant"}] ${m.content}`)
          .join("\n\n")
      : "";
    return { systemPrompt: explicitSystem, lastUserMsg, historyForSystemPrompt };
  }
}

/** Append an inline conversation-history block to a system prompt. Used by
 *  the no-sessionKey single-turn path AND the pooled resume-failure fallback
 *  (when the CLI-side context is unrecoverable). */
function composeSystemPromptWithHistory(systemPrompt: string, history: string): string {
  return `${systemPrompt}\n\n## 对话历史（仅供上下文参考，请回答最新的用户消息）\n${history}`.trim();
}
