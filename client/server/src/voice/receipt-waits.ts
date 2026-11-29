/**
 * T268 · 可靠语音回执（`voice.usage` 带 usageId）的等待账：服务端自己记住每条回执重试到第几发。
 *
 * 客户端 outbox 在瞬时失败时不拿 ack、30 s 一轮一直重发（最长 7 天，shared `VOICE_USAGE_RETRY_MAX_MS`），
 * 而 Hub 从前对每一发失败都打同一行 WARN：2026-09-27 平台还没上 `/voice/usage/reliable`，一通电话 4 条回执
 * 打了 110 行；平台补上之后确认了也不留一行，「最后扣上没有」查不到。现在：
 *   · 同一 (staffId, callId, usageId) 只在**首败**打 WARN，带 status / code / kind（平台版本落后 / 平台 5xx / 通道不通 / 其他异常）；
 *   · 之后的失败只计数，每通电话每 10 分钟最多一行 INFO `still awaiting`（attempts / waitedMs / usageIds）；
 *   · 失败过的回执被平台确认 ⇒ 一行 INFO `receipt settled`（attempts 含确认那一发）。从没失败过的首发成功不打，保持安静。
 *   · 平台确认过的回执记在一张有界的「已确认」表里：ack 在 budget 与 ack 两帧之间丢了，outbox 会重发这条早已扣上的回执；
 *     这时碰上故障不是「还在等回执」，只打 debug，不再 WARN、也不再 settled 第二次。
 * 客户端不再重发（App 被杀、outbox 到 7 天放弃）且再没有别的回执失败时，靠账自己的扫描定时器收尾：最后一发之后 7 天
 * 扫掉并留一行 INFO `receipt wait expired`。定时器只在账里有条目时挂着（unref），账空即停。
 * 账只在内存：Studio 重启即清，重启后的第一次失败会再 WARN 一次，settled 的 attempts / waitedMs 从重启后算起。
 */
import { createLogger } from "../log.js";
import { VoicePlatformError, VoicePlatformUnreachableError } from "./platform.js";

// 与既有的 `(hub) voice usage …` 行同一 scope：巡检按它 grep，挪 scope 会断掉历史对照
const log = createLogger("hub");

/** 客户端最多重试 7 天；超过这么久没再来一发的条目不会再有下文，扫掉并留一行。 */
const WAIT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const WAITS_MAX = 2_048;
/** 与客户端 outbox `SETTLED_IDS_MAX` 同量：丢 ack 后的重发只可能来自它还挂着的条目。 */
const SETTLED_MAX = 2_048;
const SWEEP_EVERY_MS = 60_000;
export const VOICE_RECEIPT_SUMMARY_EVERY_MS = 10 * 60_000;
const SUMMARY_USAGE_IDS_MAX = 10;

export type VoiceReceiptFailureKind = "unsupported" | "platform" | "unreachable" | "exception";

export interface VoiceReceiptFailure {
  status: number | null;
  code: string;
  kind: VoiceReceiptFailureKind;
  err: string;
}

export function classifyVoiceReceiptFailure(err: unknown): VoiceReceiptFailure {
  const text = (err instanceof Error ? err.message : String(err)).slice(0, 160);
  if (err instanceof VoicePlatformUnreachableError) return { status: err.status, code: err.code, kind: "unreachable", err: text };
  if (err instanceof VoicePlatformError) {
    // 老平台 / 老 relay 不认这条路 ⇒ `op` 已按 404 + voice_usage_unsupported 抛出（platform.ts `notFoundCode`）
    return { status: err.status, code: err.code, kind: err.code === "voice_usage_unsupported" ? "unsupported" : "platform", err: text };
  }
  return { status: null, code: err instanceof Error ? err.name : "unknown", kind: "exception", err: text };
}

export interface VoiceReceiptId {
  staffId: string;
  callId: string;
  usageId: string;
}

interface Wait {
  id: VoiceReceiptId;
  firstAt: number;
  lastAt: number;
  attempts: number;
  failure: VoiceReceiptFailure;
}

interface CallWaits {
  keys: Set<string>;
  summaryAt: number;
}

interface VoiceReceiptWaitsOptions {
  now?: () => number;
  maxEntries?: number;
  /** 冒烟注入；缺省真 setInterval（unref，不拖住进程退出）。 */
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

const keyOf = (id: VoiceReceiptId): string => JSON.stringify([id.staffId, id.callId, id.usageId]);
const callKeyOf = (id: VoiceReceiptId): string => JSON.stringify([id.staffId, id.callId]);

export class VoiceReceiptWaits {
  private readonly waits = new Map<string, Wait>();
  private readonly calls = new Map<string, CallWaits>();
  private readonly settled = new Set<string>();
  private sweeper: unknown = null;

  constructor(private readonly opts: VoiceReceiptWaitsOptions = {}) {}

  get size(): number {
    return this.waits.size;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  failed(id: VoiceReceiptId, err: unknown): void {
    const now = this.now();
    const failure = classifyVoiceReceiptFailure(err);
    const key = keyOf(id);
    if (this.settled.has(key)) {
      // 平台早已确认、只是 ack 丢了的重发：扣费已落账，不是在等回执
      log.debug("voice usage resend failed after settlement", { ...id, status: failure.status, code: failure.code, kind: failure.kind });
      return;
    }
    const wait = this.waits.get(key);
    if (!wait) {
      this.waits.set(key, { id: { staffId: id.staffId, callId: id.callId, usageId: id.usageId }, firstAt: now, lastAt: now, attempts: 1, failure });
      const callKey = callKeyOf(id);
      let call = this.calls.get(callKey);
      if (!call) {
        call = { keys: new Set(), summaryAt: now };
        this.calls.set(callKey, call);
      }
      call.keys.add(key);
      log.warn("voice usage awaiting platform receipt", {
        staffId: id.staffId, callId: id.callId, usageId: id.usageId,
        status: failure.status, code: failure.code, kind: failure.kind, err: failure.err,
      });
      this.trim();
      this.armSweeper();
      return;
    }
    wait.attempts++;
    wait.lastAt = now;
    wait.failure = failure;
    const call = this.calls.get(callKeyOf(id));
    if (!call || now - call.summaryAt < VOICE_RECEIPT_SUMMARY_EVERY_MS) return;
    call.summaryAt = now;
    const pending = [...call.keys].map((k) => this.waits.get(k)).filter((w): w is Wait => w !== undefined);
    log.info("voice usage still awaiting platform receipt", {
      staffId: id.staffId, callId: id.callId, pending: pending.length,
      usageIds: pending.slice(0, SUMMARY_USAGE_IDS_MAX).map((w) => w.id.usageId),
      attempts: pending.reduce((sum, w) => sum + w.attempts, 0),
      waitedMs: now - Math.min(...pending.map((w) => w.firstAt)),
      status: failure.status, code: failure.code, kind: failure.kind,
    });
  }

  /** 平台确认了这条回执。之前失败过才留一行（首发即成功的不打）。 */
  confirmed(id: VoiceReceiptId): void {
    const key = keyOf(id);
    this.settled.delete(key);
    this.settled.add(key);
    while (this.settled.size > SETTLED_MAX) this.settled.delete(this.settled.values().next().value!);
    const wait = this.waits.get(key);
    if (!wait) return;
    this.forget(key, wait);
    log.info("voice usage receipt settled", {
      staffId: id.staffId, callId: id.callId, usageId: id.usageId,
      attempts: wait.attempts + 1, waitedMs: this.now() - wait.firstAt, lastCode: wait.failure.code,
    });
  }

  private forget(key: string, wait: Wait): void {
    this.waits.delete(key);
    this.disarmSweeperIfIdle();
    const callKey = callKeyOf(wait.id);
    const call = this.calls.get(callKey);
    if (!call) return;
    call.keys.delete(key);
    if (call.keys.size === 0) this.calls.delete(callKey);
  }

  private armSweeper(): void {
    if (this.sweeper !== null) return;
    const set = this.opts.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms).unref());
    this.sweeper = set(() => this.sweep(this.now()), SWEEP_EVERY_MS);
  }

  private disarmSweeperIfIdle(): void {
    if (this.sweeper === null || this.waits.size > 0) return;
    const clear = this.opts.clearInterval ?? ((handle: unknown) => clearInterval(handle as NodeJS.Timeout));
    clear(this.sweeper);
    this.sweeper = null;
  }

  private sweep(now: number): void {
    for (const [key, wait] of this.waits) {
      if (now - wait.lastAt <= WAIT_TTL_MS) continue;
      this.forget(key, wait);
      log.info("voice usage receipt wait expired", {
        staffId: wait.id.staffId, callId: wait.id.callId, usageId: wait.id.usageId,
        attempts: wait.attempts, waitedMs: wait.lastAt - wait.firstAt, lastCode: wait.failure.code,
      });
    }
  }

  private trim(): void {
    const max = this.opts.maxEntries ?? WAITS_MAX;
    for (const [key, wait] of this.waits) {
      if (this.waits.size <= max) return;
      this.forget(key, wait);
      log.debug("voice usage receipt wait dropped (table full)", { staffId: wait.id.staffId, callId: wait.id.callId, usageId: wait.id.usageId, attempts: wait.attempts });
    }
  }
}
