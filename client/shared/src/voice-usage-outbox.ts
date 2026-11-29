import type { S2C } from "./protocol.js";
import type { VoiceUsageFrame } from "./voice-call.js";

/** Retry while the app is alive; a lost ack must not require another reconnect. */
export const VOICE_USAGE_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** Well below the platform's receipt retention; expired entries remain inspectable. */
export const VOICE_USAGE_RETRY_MAX_MS = 7 * 24 * 60 * 60 * 1_000;
const SETTLED_IDS_MAX = 2_048;
type UsageAck = Extract<S2C, { t: "voice.usage.ack" }>;
type UsageKey = Pick<UsageAck, "staffId" | "callId" | "usageId">;
const keyOf = (frame: UsageKey): string => JSON.stringify([frame.staffId, frame.callId, frame.usageId]);

interface VoiceUsageOutboxDeps {
  isReady(): boolean;
  send(frame: VoiceUsageFrame): boolean;
  onExpired?: (frame: VoiceUsageFrame) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * App-lifetime usage delivery, independent of any call controller. Entries leave
 * only on an exact persistence/permanent-rejection ack or an identity change.
 * The server remains the durable deduplication authority after our bounded
 * recently-settled cache expires (or the app process restarts).
 */
export class VoiceUsageOutbox {
  private identity: string | null = null;
  private generation = 0;
  private readonly pending = new Map<string, { frame: VoiceUsageFrame; expiresAt: number; expired: boolean }>();
  private readonly settled = new Set<string>();
  private timer: unknown = null;
  private retryStep = 0;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly deps: VoiceUsageOutboxDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.now = deps.now ?? (() => Date.now());
  }

  get size(): number { return this.pending.size; }

  /** Returns whether the identity changed; old reporters stay invalid on A→B→A. */
  setIdentity(identity: string | null): boolean {
    if (identity === this.identity) return false;
    this.identity = identity;
    this.generation++;
    this.pending.clear();
    this.settled.clear();
    this.stopRetry();
    return true;
  }

  createReporter(): (frame: VoiceUsageFrame) => void {
    const generation = this.generation;
    const identity = this.identity;
    return (frame) => {
      if (!identity || identity !== this.identity || generation !== this.generation) return;
      if (!frame.usageId || frame.usageId.length > 200) return;
      const key = keyOf(frame);
      if (this.pending.has(key) || this.settled.has(key)) return;
      // Register before send: even a synchronous fixture/server ack sees it.
      const entry = { frame: { ...frame }, expiresAt: this.now() + VOICE_USAGE_RETRY_MAX_MS, expired: false };
      this.pending.set(key, entry);
      this.trySend(entry.frame);
      this.scheduleRetry();
    };
  }

  /** Called only after Studio authentication, or by the independent retry timer. */
  flush(): void {
    const generation = this.generation;
    this.expirePending();
    for (const [key, entry] of [...this.pending]) {
      if (generation !== this.generation || !this.deps.isReady()) break;
      if (!entry.expired && this.pending.get(key) === entry && !this.trySend(entry.frame)) break;
    }
    this.scheduleRetry();
  }

  acknowledge(frame: UsageAck): void {
    if (typeof frame.ok !== "boolean") return;
    const key = keyOf(frame);
    if (!this.pending.delete(key)) return;
    // ok:false is reserved for permanent rejection. Transient failures have no ack.
    this.settled.add(key);
    while (this.settled.size > SETTLED_IDS_MAX) this.settled.delete(this.settled.values().next().value!);
    this.scheduleRetry();
  }

  private trySend(frame: VoiceUsageFrame): boolean {
    if (!this.deps.isReady()) return false;
    try { return this.deps.send(frame); } catch { return false; }
  }

  private scheduleRetry(): void {
    this.expirePending();
    if (![...this.pending.values()].some(entry => !entry.expired)) { this.stopRetry(); return; }
    if (this.timer !== null) return;
    const generation = this.generation;
    const delay = VOICE_USAGE_RETRY_MS[Math.min(this.retryStep, VOICE_USAGE_RETRY_MS.length - 1)]!;
    this.timer = this.setTimer(() => {
      if (generation !== this.generation) return;
      this.timer = null;
      this.retryStep = Math.min(this.retryStep + 1, VOICE_USAGE_RETRY_MS.length - 1);
      this.flush();
    }, delay);
  }

  private expirePending(): void {
    const now = this.now();
    for (const entry of this.pending.values()) {
      if (entry.expired || now < entry.expiresAt) continue;
      entry.expired = true;
      // Diagnostic failures must never revive delivery or interfere with teardown.
      try { this.deps.onExpired?.(entry.frame); } catch { /* diagnostic only */ }
    }
  }

  private stopRetry(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.retryStep = 0;
  }
}
