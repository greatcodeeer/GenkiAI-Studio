import { randomBytes } from "node:crypto";
import type { VoiceIdentity } from "./voice-registry.js";

export interface DictationTakeReceipt { id: string; expiresAt: number }
export interface DictationReplayOptions {
  now?: () => number;
  ttlMs?: number;
  /** 全平台在场回执的总数（内存上限，缺省 4096 = 16 个租户各签满）。 */
  maxEntries?: number;
  /** 一个租户在场回执的上限（A5b-2，缺省 256 = 4 个人各签满）。租户能为任意多个本租户用户键铸凭据，只按人封顶拦不住它。 */
  maxPerTenant?: number;
  maxPerUser?: number;
  maxResultBytes?: number;
  /** 同一段录音最多让上游跑几次（只数 retrySafe 失败后的再交；2026-09-16，缺省 3）。 */
  maxExecutions?: number;
}

/** 上游"没拿到结果"（超时 / 网络错 / 非 2xx）的失败带这一位 ⇒ 同一段录音允许再交，按 `maxExecutions` 封顶。 */
export function isRetrySafeFailure(err: unknown): boolean {
  return err instanceof Error && (err as { retrySafe?: unknown }).retrySafe === true;
}

export class DictationReplayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "DictationReplayError";
  }
}

const expired = () => new DictationReplayError(409, "dictation_expired",
  "This recording's retry window expired or the transcription service restarted. It will not be submitted again, to avoid duplicate charges. Your recording is still held until you cancel.");
const unconfirmed = () => new DictationReplayError(409, "dictation_unconfirmed",
  "The transcription may already have run, but its result cannot be confirmed. This recording will not be submitted again, to avoid duplicate charges. Your recording is still held until you cancel.");
/**
 * 2026-09-16 · 上游没在时限内给结果（超时 / 网络错 / 非 2xx）——同一段录音**可以再交**：409 但 code 不在客户端的
 * 终态表里，iOS 那边照常 2 s 后自动重试同一张回执；平台按 `maxExecutions` 封顶，到顶才转 unconfirmed。
 */
const retryable = (detail: string) => new DictationReplayError(409, "dictation_retry",
  `The transcription service did not answer in time (${detail}). Your recording is kept and will be retried.`);

interface Entry<T> {
  owner: string;
  tenant: string;
  expiresAt: number;
  fingerprint?: string;
  running?: Promise<T>;
  result?: T;
  uncertain?: boolean;
  /** 已经让上游跑过几次（每次 `run` 真正起 `start()` 记一次）。 */
  executions: number;
}

/**
 * Reserve before the client sends audio. An unknown ID is NEVER admitted by run().
 * This makes expiration, capacity cleanup and process restart fail closed without a
 * durable audio/result archive. The client must retain its receipt across all retries;
 * losing a preparation reply is safe because preparation cannot execute or charge.
 *
 * A5b-2 · 一个实例由全平台所有租户共用（`VoicePlatform` 里只有一个）。从前只有全平台 1024 与每人 64 两格：一个租户铸 16 个用户键各签满，
 * 所有租户的口述都 503 `dictation_busy`。现在按人、按租户、全平台三格。回执不会提前释放（结果要留到到期给重试取），
 * 在场张数就是最近一个 TTL 里签了多少张 —— 按人、按租户这两格同时就是签发限流。
 */
export class DictationReplay<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxPerTenant: number;
  private readonly maxPerUser: number;
  private readonly maxResultBytes: number;
  private readonly maxExecutions: number;

  constructor(opts: DictationReplayOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? 60 * 60_000;
    this.maxEntries = opts.maxEntries ?? 4096;
    this.maxPerTenant = opts.maxPerTenant ?? 256;
    this.maxPerUser = opts.maxPerUser ?? 64;
    this.maxResultBytes = opts.maxResultBytes ?? 64 * 1024;
    this.maxExecutions = Math.max(1, opts.maxExecutions ?? 3);
  }

  private owner(id: VoiceIdentity): string { return JSON.stringify([id.tenant, id.userKey]); }

  prepare(id: VoiceIdentity): DictationTakeReceipt {
    const now = this.now(), owner = this.owner(id);
    let owned = 0, tenantHeld = 0;
    for (const [key, entry] of this.entries) {
      // Keep an executing entry until it settles, even when its receipt expires.
      if (entry.expiresAt <= now && !entry.running) this.entries.delete(key);
      else if (entry.tenant === id.tenant) {
        tenantHeld++;
        if (entry.owner === owner) owned++;
      }
    }
    if (this.entries.size >= this.maxEntries || tenantHeld >= this.maxPerTenant || owned >= this.maxPerUser) {
      throw new DictationReplayError(503, "dictation_busy", "Transcription retry storage is busy. Please retry later; this recording has not been submitted.");
    }
    const receipt = { id: randomBytes(24).toString("hex"), expiresAt: now + this.ttlMs };
    const entry: Entry<T> = { owner, tenant: id.tenant, expiresAt: receipt.expiresAt, executions: 0 };
    this.entries.set(receipt.id, entry);
    // Erase expired transcripts even if there are no subsequent requests.
    setTimeout(() => { if (!entry.running) this.entries.delete(receipt.id); }, this.ttlMs).unref();
    return receipt;
  }

  async run(id: VoiceIdentity, takeId: string, fingerprint: string, start: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(takeId);
    if (!entry || entry.owner !== this.owner(id) || entry.expiresAt <= this.now()) throw expired();
    if (entry.fingerprint !== undefined && entry.fingerprint !== fingerprint) {
      throw new DictationReplayError(409, "dictation_conflict", "This recording ID was already used with different audio. The changed recording was not submitted.");
    }
    entry.fingerprint = fingerprint;
    if (entry.result !== undefined) return entry.result;
    if (entry.running) return entry.running;
    if (entry.uncertain) throw unconfirmed();
    // start() performs known-safe validation synchronously, before any gateway work.
    // A budget/no-key refusal may be retried; once the returned promise exists, a
    // rejection is ambiguous. 2026-09-16: a rejection the upstream layer marks retrySafe
    // (no result was received: timeout / network / non-2xx) may run again with the SAME
    // receipt, bounded by maxExecutions; any other rejection closes the take as before.
    const operation = start();
    entry.executions++;
    entry.running = operation.then(result => {
      if (Buffer.byteLength(JSON.stringify(result), "utf8") > this.maxResultBytes) {
        entry.uncertain = true;
        throw unconfirmed();
      }
      entry.result = result;
      return result;
    }).catch((err: unknown) => {
      if (err instanceof DictationReplayError) throw err;
      if (isRetrySafeFailure(err) && entry.executions < this.maxExecutions) {
        throw retryable(`attempt ${entry.executions} of ${this.maxExecutions}`);
      }
      entry.uncertain = true;
      throw unconfirmed();
    }).finally(() => {
      entry.running = undefined;
      if (entry.expiresAt <= this.now()) this.entries.delete(takeId);
    });
    return entry.running;
  }
}
