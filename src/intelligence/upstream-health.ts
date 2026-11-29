/**
 * AI 上游的「要人处理」故障台账（进程内，不落盘）。
 *
 * 现在只记一类：`billing`。供应商的账户没钱了（Gemini 预付额度用完回 HTTP 402
 * `Your prepayment credits are depleted`，DeepSeek 回 402 `Insufficient Balance`）。
 * 这类故障重试没有用，也不会自己恢复。平台的人充值之后，下一次调用才会成功。
 *
 * 三个用处：
 *   - `withRetry`（manager.ts）最终失败时记一笔，成功时清掉。键是 provider：账户是按供应商算的，
 *     所以同一个 provider 的任何一次成功都说明账户恢复了。
 *   - `/health`（memory-api.ts，只有主站通道）带出 `ai: { issues, ok }`。母舰 Studio 据此给 owner 推送。
 *   - `/seat/*` 的兜底按 `aiFailureOf(err)` 把这次失败答成 424 `ai_upstream`，不混进「记忆服务故障」的 500。
 *
 * `ok` 只列出「本进程里最近一次调用成功」的 provider。进程刚重启、还没有调用过的 provider 两边都不在。
 * 母舰只在 provider 出现在 `ok` 里时才报恢复，所以记忆服务重启不会被读成「账户恢复了」。
 *
 * 线程：`/health` 读的是**主线程**的台账。定时蒸馏在 worker 线程里跑（`src/workers/distill-worker.ts` 自己建一个
 * `IntelligenceManager`），模块状态每个线程各一份。所以 worker 用 `setAiHealthRelay` 把每一笔记账经现成的消息通道
 * 转发出来，主线程（`Distiller.ensureWorker`）用 `applyAiHealthEvent` 记进自己的台账。装了转发的线程不写开段 / 清账的日志行，
 * 这两行由主线程写（带 `source: "worker"`），同一段故障不会写两遍。
 *
 * 已知限制：没有主动探测。故障期间没有新的调用时，台账保持原样。充值之后要等下一次真实调用成功才清账。
 */
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("intelligence");

export type AiIssueCategory = "billing";

export interface AiIssue {
  provider: string;
  category: AiIssueCategory;
  /** 最近一次失败的角色（embedding / extraction …） */
  role: string;
  /** 这一段里第一次失败的时刻（ISO） */
  since: string;
  /** 最近一次失败的时刻（ISO） */
  lastAt: string;
  failures: number;
  /** 上游说的那一句（已截短、已去掉像凭据的长串）。只进本机日志与主站通道的 /health */
  detail: string;
}

export interface AiHealth {
  issues: AiIssue[];
  ok: string[];
}

export interface AiFailureTag {
  provider: string;
  role: string;
  category: AiIssueCategory;
}

/** 一笔记账，能过 `postMessage`（worker → 主线程）。 */
export type AiHealthEvent =
  | { kind: "failure"; provider: string; role: string; category: AiIssueCategory; detail: string; at: number }
  | { kind: "success"; provider: string; at: number };

const DETAIL_CAP = 240;
const issues = new Map<string, AiIssue>();
const okProviders = new Set<string>();
/** 失败的错误对象 → 它是哪一类上游故障。用 WeakMap，不改 SDK 的错误对象。 */
const tags = new WeakMap<object, AiFailureTag>();
/** 本线程的每一笔记账另外交给谁（只有 worker 线程装）。 */
let relay: ((event: AiHealthEvent) => void) | null = null;

/** worker 线程里调一次：把本线程的每一笔记账转发给主线程。传 null 卸掉。 */
export function setAiHealthRelay(fn: ((event: AiHealthEvent) => void) | null): void {
  relay = fn;
}

/** 上游错误里给人看的那一句：SDK 把整段 JSON 放进 message 时取 `error.message`，否则用 message 原文。 */
export function aiErrorDetail(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  let text = raw;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } } | null;
    if (parsed && typeof parsed === "object" && typeof parsed.error?.message === "string" && parsed.error.message.trim()) text = parsed.error.message;
  } catch {
    /* 不是 JSON：用原文 */
  }
  return text
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DETAIL_CAP);
}

function recordFailure(ev: Extract<AiHealthEvent, { kind: "failure" }>, source: "local" | "worker"): void {
  okProviders.delete(ev.provider);
  const at = new Date(ev.at).toISOString();
  const open = issues.get(ev.provider);
  if (open) {
    open.lastAt = at;
    open.failures++;
    open.role = ev.role;
    open.category = ev.category;
    open.detail = ev.detail;
    return;
  }
  issues.set(ev.provider, { provider: ev.provider, category: ev.category, role: ev.role, since: at, lastAt: at, failures: 1, detail: ev.detail });
  if (relay) return; // 开段那一行由主线程写
  log.error(
    { provider: ev.provider, role: ev.role, category: ev.category, detail: ev.detail, ...(source === "worker" ? { source } : {}) },
    `AI provider needs operator action (${ev.category}) — calls fail until the provider account is fixed`,
  );
}

function recordSuccess(ev: Extract<AiHealthEvent, { kind: "success" }>, source: "local" | "worker"): void {
  okProviders.add(ev.provider);
  const open = issues.get(ev.provider);
  if (!open) return;
  issues.delete(ev.provider);
  if (relay) return; // 清账那一行由主线程写
  log.info(
    { provider: ev.provider, category: open.category, failures: open.failures, since: open.since, downMs: Math.max(0, ev.at - Date.parse(open.since)), ...(source === "worker" ? { source } : {}) },
    `AI provider ${open.category} issue cleared — calls succeed again`,
  );
}

/** 一次调用最终按 `category` 失败。同一个 provider 的一段故障只记一行 ERROR，之后只加计数。 */
export function noteAiFailure(context: { provider: string; role: string }, category: AiIssueCategory, err: unknown, now = Date.now()): void {
  if (err && typeof err === "object") tags.set(err, { provider: context.provider, role: context.role, category });
  const ev: AiHealthEvent = { kind: "failure", provider: context.provider, role: context.role, category, detail: aiErrorDetail(err), at: now };
  recordFailure(ev, "local");
  relay?.(ev);
}

/** 一次调用成功。没有开着的故障、也没有装转发时只是一次 Set 查询。 */
export function noteAiSuccess(provider: string, now = Date.now()): void {
  const ev: AiHealthEvent = { kind: "success", provider, at: now };
  recordSuccess(ev, "local");
  relay?.(ev);
}

const text = (v: unknown, cap: number): string | null => (typeof v === "string" && v ? v.slice(0, cap) : null);

/**
 * 主线程收到 worker 转发来的一笔：核对形状后记进本线程的台账。形状不对 ⇒ 丢掉并返回 false。
 * 时刻用主线程收到的时刻，不用 worker 报的（两条线程同一个时钟，但不认外来的时间戳）。
 */
export function applyAiHealthEvent(raw: unknown, now = Date.now()): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  const provider = text(o["provider"], 60);
  if (!provider) return false;
  if (o["kind"] === "success") {
    recordSuccess({ kind: "success", provider, at: now }, "worker");
    return true;
  }
  if (o["kind"] !== "failure" || o["category"] !== "billing") return false;
  recordFailure({ kind: "failure", provider, role: text(o["role"], 60) ?? "unknown", category: "billing", detail: (text(o["detail"], DETAIL_CAP) ?? ""), at: now }, "worker");
  return true;
}

export function aiHealth(): AiHealth {
  return { issues: [...issues.values()].map((i) => ({ ...i })), ok: [...okProviders] };
}

/** 这个错误（或它的 cause 链，最多三层）是不是 `noteAiFailure` 记过的上游故障。 */
export function aiFailureOf(err: unknown): AiFailureTag | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur && typeof cur === "object"; depth++) {
    const tag = tags.get(cur);
    if (tag) return tag;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}
