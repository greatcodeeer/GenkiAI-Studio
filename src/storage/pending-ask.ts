/**
 * PendingAskRegistry — singleton in-memory store of "the CLI is waiting for
 * the user to answer this question on sessionKey X" promises.
 *
 * Wired into the inbound message flow:
 *
 *   1. Claude CLI invokes `mcp__local__ask_user` (the stdio MCP server)
 *   2. MCP server HTTP-POSTs the question to the main process's internal
 *      ask server, which calls `register(sessionKey, resolve)`
 *      and forwards the question to the user via the right InteractionLayer.
 *   3. The HTTP request hangs while the registry holds the resolve callback.
 *   4. When the user's next inbound message arrives, `enqueueMessage` checks
 *      `tryResolve(sessionKey, content)` BEFORE writing to the SQLite inbox
 *      queue. If a pending ask is matched, the answer is delivered straight
 *      to the resolve callback (and the HTTP response unblocks → CLI gets
 *      the tool_result → CLI resumes generating). The message is NOT enqueued.
 *
 * Edge cases:
 *   - At most ONE pending ask per sessionKey. If a new ask arrives while
 *     one is already pending (shouldn't happen — CLI is single-turn-per-call),
 *     the old one is rejected with a "superseded" error and the new one wins.
 *   - NO timeout by default: the registry waits FOREVER for the human's reply
 *     (a question may sit unanswered across a weekend — that's fine, the user
 *     answers when they answer). The only things that end a wait are: the user
 *     replying (tryResolve), a newer ask superseding it, an explicit cancel
 *     (!stop / session shutdown), or the MCP HTTP client disconnecting. The
 *     CLI-side idle timers are paused while an ask is in-flight, and the CLI's
 *     own MCP tool-call timeout is lifted to 7 days at spawn, so nothing kills
 *     the child during the wait. An optional `timeoutMs` is still accepted for
 *     callers that genuinely want a bounded wait, but is off by default.
 */

import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("pending-ask");

interface PendingEntry {
  sessionKey: string;
  question: string;
  options: string[] | undefined;
  registeredAt: number;
  resolve: (answer: string) => void;
  reject: (err: Error) => void;
  /** Optional — only set when a caller passes an explicit timeoutMs. Absent =
   *  wait forever (the default). */
  timer: NodeJS.Timeout | null;
}

export class PendingAskRegistry {
  private entries = new Map<string, PendingEntry>();

  /** Register that the CLI for `sessionKey` is awaiting an answer.
   *  Returns a Promise that resolves with the user's reply text. */
  register(opts: {
    sessionKey: string;
    question: string;
    options?: string[];
    timeoutMs?: number;
  }): Promise<string> {
    const existing = this.entries.get(opts.sessionKey);
    if (existing) {
      log.warn(
        { sessionKey: opts.sessionKey, oldQuestion: existing.question.slice(0, 80) },
        "Superseding existing pending ask",
      );
      if (existing.timer) clearTimeout(existing.timer);
      existing.reject(new Error("superseded by a newer ask"));
      this.entries.delete(opts.sessionKey);
    }

    return new Promise<string>((resolve, reject) => {
      // Default: NO timer → wait forever. A timer is armed only when a caller
      // explicitly passes timeoutMs (no current caller does — ask_user waits
      // indefinitely by design).
      let timer: NodeJS.Timeout | null = null;
      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const cur = this.entries.get(opts.sessionKey);
          if (cur && cur.resolve === resolve) {
            this.entries.delete(opts.sessionKey);
            log.warn({ sessionKey: opts.sessionKey, timeoutMs: opts.timeoutMs }, "Pending ask timed out (explicit timeoutMs)");
            resolve("(用户在限定时间内未回复)");
          }
        }, opts.timeoutMs);
        timer.unref();
      }

      this.entries.set(opts.sessionKey, {
        sessionKey: opts.sessionKey,
        question: opts.question,
        options: opts.options,
        registeredAt: Date.now(),
        resolve,
        reject,
        timer,
      });

      log.info(
        { sessionKey: opts.sessionKey, qLen: opts.question.length, optionsCount: opts.options?.length ?? 0, waitsForever: opts.timeoutMs === undefined },
        "Registered pending ask",
      );
    });
  }

  /** If a pending ask exists for `sessionKey`, resolve it with `answer` and
   *  return true (caller should NOT enqueue this message). Else return false. */
  tryResolve(sessionKey: string, answer: string): boolean {
    const entry = this.entries.get(sessionKey);
    if (!entry) return false;
    this.entries.delete(sessionKey);
    if (entry.timer) clearTimeout(entry.timer);
    log.info(
      { sessionKey, answerLen: answer.length, waitMs: Date.now() - entry.registeredAt },
      "Resolved pending ask",
    );
    entry.resolve(answer);
    return true;
  }

  /** Whether a pending ask is currently registered for `sessionKey`. */
  has(sessionKey: string): boolean {
    return this.entries.has(sessionKey);
  }

  /** Cancel any pending ask for `sessionKey` (e.g. session shutdown / !stop). */
  cancel(sessionKey: string, reason: string): void {
    const entry = this.entries.get(sessionKey);
    if (!entry) return;
    this.entries.delete(sessionKey);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }

  /** Snapshot for the dashboard / diagnostics. */
  list(): Array<{ sessionKey: string; question: string; ageMs: number }> {
    const now = Date.now();
    return [...this.entries.values()].map((e) => ({
      sessionKey: e.sessionKey,
      question: e.question,
      ageMs: now - e.registeredAt,
    }));
  }
}
