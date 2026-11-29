/**
 * 记忆服务背后的 AI 供应商「要人处理」的故障（目前只有 `billing`：供应商账户没钱了）→ 给 owner 的推送。
 *
 * 病灶：2026-11-06 到 11-16 记忆服务的 Gemini 预付额度用完。记忆服务自己是通的，`/health` 一直回 200，
 * 所以 `MemoryLivenessWatcher` 的两条告警（栈 down / 服务连不上）都不响。9 天里大多数会话的蒸馏失败，没有一处开口。
 *
 * 现在记忆服务把这类故障记进 `/health.ai`（根仓 `src/intelligence/upstream-health.ts`，只进主站通道）。
 * 这个观察器不自己读 `/health`：`MemoryLivenessWatcher.check()` 每个周期把读到的那一份交给 `observe`。
 * 边沿纪律与栈告警相同：
 *   · 同一个供应商连续 `downAfter` 个周期都在 `issues` 里 ⇒ 推一次。持续故障不重复推。
 *   · 已推过的段，供应商出现在 `ok` 里（记忆服务亲眼看到一次成功）⇒ 推一条恢复，带故障了多久。
 *   · 既不在 `issues` 也不在 `ok`（记忆服务刚重启、还没调用过它）⇒ 不动。没有成功的证据就不报恢复。
 *   · 回执不是 200、或没有 `ai` 这一格（传输失败 / 主站栈 503 / 旧版记忆服务）⇒ 不动。
 *   · 推出去了才吃边沿。已推过的段经 `store` 落盘：Studio 重启后仍故障 ⇒ 不重推，已恢复 ⇒ 补推恢复。
 *   · 关停时对仍开着的段各落一行。
 *
 * 已知限制：记忆服务没有主动探测。充值之后要等它的下一次真实调用成功，恢复那一条才会推出来。
 */
import { createLogger } from "../log.js";
import type { MemoryAiIssue, MemoryHealth } from "./client.js";

const log = createLogger("memory-ai-upstream");

/** 连续几个周期都在 `issues` 里才推（与栈级 down 同宽：3 × 60s）。 */
export const MEMORY_AI_DOWN_AFTER = 3;
export const MEMORY_AI_EPISODES_KV_KEY = "memory-ai-upstream:episodes";
const LEDGER_SCHEMA = "memory-ai-upstream/1";

/** 一段已推过的故障（键 = provider）。 */
export interface AiEpisode {
  /** 故障开始的时刻：记忆服务报的 `since`，报不出来时用本机首见时刻 */
  since: number;
  notifiedAt: number;
  category: string;
}

export interface MemoryAiUpstreamDeps {
  notify: (body: string, kind: "memory_alert") => { ok: boolean; recipients: number };
  downAfter?: number;
  /** 已推过的段跨重启落盘（studio.ts 接 kv）；缺省 = 只在内存 */
  store?: { get: () => string | null; set: (value: string) => void };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** 落盘值 → 账。坏值 / 别的 schema ⇒ 空账，绝不抛（宁可重推一条，也不拿猜的 since 报时长）。 */
export function parseAiEpisodes(raw: string | null): Map<string, AiEpisode> {
  const out = new Map<string, AiEpisode>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    const o = parsed as Record<string, unknown>;
    const open = o["open"];
    if (o["schema"] !== LEDGER_SCHEMA || !open || typeof open !== "object" || Array.isArray(open)) return out;
    for (const [provider, v] of Object.entries(open as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const e = v as Record<string, unknown>;
      const since = num(e["since"]);
      const notifiedAt = num(e["notifiedAt"]);
      if (since === null || notifiedAt === null || typeof e["category"] !== "string") continue;
      out.set(provider, { since, notifiedAt, category: e["category"] });
    }
  } catch {
    /* 坏值 ⇒ 空账 */
  }
  return out;
}

export function serializeAiEpisodes(open: Map<string, AiEpisode>): string {
  return JSON.stringify({ schema: LEDGER_SCHEMA, open: Object.fromEntries(open) });
}

/** 时长：秒 / 分钟 / 小时 / 天（这类故障可以持续几天，只按分钟写读不出来）。 */
export function aiSpan(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 48 * 3_600_000) return `${Math.round(ms / 3_600_000)} h`;
  return `${Math.round(ms / 86_400_000)} d`;
}

export function memoryAiDownBody(issue: MemoryAiIssue, downMs: number): string {
  const why = issue.category === "billing" ? "a billing problem on the provider account" : `a ${issue.category} problem`;
  const said = issue.detail ? ` Provider says: ${issue.detail.slice(0, 160)}` : "";
  return `Memory service: AI provider ${issue.provider} refuses calls because of ${why} (failing for ${aiSpan(downMs)}). Memory search and distillation fail until the account is fixed.${said}`;
}

export function memoryAiBackBody(provider: string, downMs: number): string {
  return `Memory service: AI provider ${provider} accepts calls again (was failing ${aiSpan(downMs)}).`;
}

/** 故障开始的时刻：记忆服务报的 `since` 合理（能解析、不在未来）就用它，否则用本机首见时刻。 */
function sinceOf(issue: MemoryAiIssue, firstSeen: number, now: number): number {
  const reported = issue.since ? Date.parse(issue.since) : NaN;
  return Number.isFinite(reported) && reported <= now ? Math.min(reported, firstSeen) : firstSeen;
}

export class MemoryAiUpstreamWatcher {
  /** 已推过、还开着的段（推了恢复后移除）；经 `deps.store` 跨重启。 */
  private open: Map<string, AiEpisode>;
  /** 各供应商连续在 `issues` 里的周期数与本机首见时刻（进程内）。 */
  private streak = new Map<string, number>();
  private firstSeen = new Map<string, number>();

  constructor(private deps: MemoryAiUpstreamDeps) {
    this.open = parseAiEpisodes(deps.store?.get() ?? null);
  }

  private persist(): void {
    if (!this.deps.store) return;
    try {
      this.deps.store.set(serializeAiEpisodes(this.open));
    } catch (err) {
      log.warn("memory ai upstream episodes not persisted; a restart will forget them", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 一次评估：`h` = 这个周期读到的 `/health`。返回这一次推出去的条数。 */
  observe(h: MemoryHealth, now: number): number {
    if (h.status !== 200 || !h.ai) return 0; // 看不见 ⇒ 不动
    const downAfter = this.deps.downAfter ?? MEMORY_AI_DOWN_AFTER;
    let sent = 0;
    let dirty = false;
    const failing = new Set<string>();
    for (const issue of h.ai.issues) {
      const provider = issue.provider;
      if (failing.has(provider)) continue;
      failing.add(provider);
      const streak = (this.streak.get(provider) ?? 0) + 1;
      this.streak.set(provider, streak);
      if (!this.firstSeen.has(provider)) this.firstSeen.set(provider, now);
      const open = this.open.get(provider);
      if (open) {
        // 同一段仍故障：不重复推。类别变了才改账，免得每分钟写一次 kv。
        if (open.category !== issue.category) {
          open.category = issue.category;
          dirty = true;
        }
        continue;
      }
      if (streak < downAfter) continue;
      const since = sinceOf(issue, this.firstSeen.get(provider) ?? now, now);
      const r = this.deps.notify(memoryAiDownBody(issue, Math.max(0, now - since)), "memory_alert");
      if (r.ok && r.recipients > 0) {
        this.open.set(provider, { since, notifiedAt: now, category: issue.category });
        dirty = true;
        sent++;
        log.warn("memory ai upstream issue notified", {
          provider,
          category: issue.category,
          ...(issue.role ? { role: issue.role } : {}),
          ...(issue.failures !== undefined ? { failures: issue.failures } : {}),
          downMs: Math.max(0, now - since),
          detail: (issue.detail ?? "").slice(0, 200),
          recipients: r.recipients,
        });
      } else {
        log.warn("memory ai upstream alert not delivered; edge kept for the next check", { provider, category: issue.category, ok: r.ok, recipients: r.recipients });
      }
    }
    // 这一眼不在 `issues` 里的供应商：没推过的那几个周期清零（没到阈值就好了 ⇒ 零推送）
    for (const provider of [...this.streak.keys()]) {
      if (failing.has(provider)) continue;
      const periods = this.streak.get(provider) ?? 0;
      if (!this.open.has(provider) && periods > 0) log.debug("memory ai upstream blip cleared without a push", { provider, periods });
      this.streak.delete(provider);
      this.firstSeen.delete(provider);
    }
    // 已推过的段：只有 `ok` 里有它（记忆服务看到过一次成功）才报恢复
    const ok = new Set(h.ai.ok);
    for (const [provider, ep] of [...this.open]) {
      if (failing.has(provider) || !ok.has(provider)) continue;
      const downMs = Math.max(0, now - ep.since);
      const r = this.deps.notify(memoryAiBackBody(provider, downMs), "memory_alert");
      if (r.ok && r.recipients > 0) {
        this.open.delete(provider);
        dirty = true;
        sent++;
        log.info("memory ai upstream recovery notified", { provider, category: ep.category, downMs, recipients: r.recipients });
      } else {
        log.warn("memory ai upstream recovery not delivered; edge kept for the next check", { provider, ok: r.ok, recipients: r.recipients });
      }
    }
    if (dirty) this.persist();
    return sent;
  }

  /** 关停：对仍开着的段各落一行（账已落盘，下一个进程接着算）。 */
  shutdown(now: number): void {
    for (const [provider, ep] of this.open) {
      log.info("memory ai upstream episode open at shutdown", { provider, category: ep.category, downMs: Math.max(0, now - ep.since) });
    }
  }
}
