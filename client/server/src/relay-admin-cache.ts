/**
 * T223 · `/admin/tenants` 的进程内 **stale-while-revalidate**（Ethan 2026-09-05 拍板）。
 *
 * 病灶（当时的 web Services 页，2026-10-06 已删；路由与缓存留给脚本 / 冒烟）：每次打开都要等 Studio→Cloudflare→relay 一跳（实测 1.0–1.6s，relay 侧处理器
 * 本身是纯内存拼行 0ms），24h 里 12 条 `http slow` 全是它；而面板的打开是零散的（约 40 分钟一次），
 * 单纯 30s 新鲜期缓存一次都命中不了 —— 只有「先回旧值、后台刷新」能让面板秒出。
 *
 * 三态（`read()`）：
 *  · 缓存年龄 ≤ FRESH_MS（30s）  ⇒ `fresh`：直接回，不打 relay；
 *  · 30s < 年龄 ≤ MAX_STALE_MS（24h）⇒ `stale`：**立即**回旧值（stale:true + cachedAt），同时**单飞**后台刷新
 *    （同一时刻只有一个在途刷新，并发请求共享它、不排队等它）；刷新失败 ⇒ 旧值保留、`error` 记着上一次失败原因；
 *  · 无缓存 / 年龄 > 24h ⇒ `miss`：等 relay（今天的行为）；失败照旧抛给路由（businessResult 形状不变）。
 * 缓存只在进程内存（重启即空），不落盘、不跨进程。时钟可注入（冒烟推进）。
 */
import type { RelayBuildInfo, TenantHostRow } from "@genkiai-studio/shared/types";
import type { UpstreamTiming } from "./relay-admin.js";

export const TENANTS_FRESH_MS = 30_000;
export const TENANTS_MAX_STALE_MS = 24 * 3_600_000;

export interface TenantsSnapshot {
  tenants: TenantHostRow[];
  targetVersion: { version: string; at: number; force: boolean } | null;
  /** 2026-09-09 · relay 自身的产物两位（老一代 relay 不报 ⇒ null）。 */
  relay?: RelayBuildInfo | null;
}

export type TenantsSource = "miss" | "fresh" | "stale";

export interface TenantsRead {
  data: TenantsSnapshot;
  source: TenantsSource;
  /** 旧值（> 30s）：面板先出它、后台在刷新，客户端见此再拉一次。 */
  stale: boolean;
  /** 这份数据从 relay 拿到的时刻（epoch ms）。 */
  cachedAt: number;
  /** 上一次后台刷新失败的原因（成功刷新后清空）；只在 stale 时有意义。 */
  error: string | null;
  /** 本次请求自己打 relay 的账：fresh / stale 不打 ⇒ ms 0；miss 是真往返。 */
  upstream: { ms: number; status?: UpstreamTiming["status"] };
}

export class TenantsCache {
  private entry: { data: TenantsSnapshot; cachedAt: number } | null = null;
  private lastError: string | null = null;
  private inflight: Promise<void> | null = null;
  /** invalidate() 递增：作废前发出的刷新落定时不许把旧世界的快照写回来。 */
  private generation = 0;

  constructor(
    private readonly fetchFresh: () => Promise<TenantsSnapshot & { upstream: UpstreamTiming }>,
    private readonly now: () => number = Date.now,
    private readonly opts: { freshMs: number; maxStaleMs: number } = { freshMs: TENANTS_FRESH_MS, maxStaleMs: TENANTS_MAX_STALE_MS },
  ) {}

  async read(): Promise<TenantsRead> {
    const at = this.now();
    const entry = this.entry;
    const age = entry ? at - entry.cachedAt : Number.POSITIVE_INFINITY;
    if (entry && age <= this.opts.freshMs) {
      return { data: entry.data, source: "fresh", stale: false, cachedAt: entry.cachedAt, error: null, upstream: { ms: 0 } };
    }
    if (entry && age <= this.opts.maxStaleMs) {
      this.kick();
      return { data: entry.data, source: "stale", stale: true, cachedAt: entry.cachedAt, error: this.lastError, upstream: { ms: 0 } };
    }
    // miss：等 relay。失败原样抛（路由答 200 businessResult，形状不变）；过期的旧值不再冒充。
    const fresh = await this.fetchFresh();
    const { upstream, ...data } = fresh;
    const cachedAt = this.now();
    this.entry = { data, cachedAt };
    this.lastError = null;
    return { data, source: "miss", stale: false, cachedAt, error: null, upstream };
  }

  /** 单飞后台刷新：在途就不再起第二个。 */
  private kick(): void {
    if (this.inflight) return;
    const gen = this.generation;
    this.inflight = this.fetchFresh()
      .then((fresh) => {
        if (gen !== this.generation) return; // 作废之后才落定的旧刷新：丢掉
        const { upstream: _u, ...data } = fresh;
        this.entry = { data, cachedAt: this.now() };
        this.lastError = null;
      })
      .catch((err: unknown) => {
        if (gen !== this.generation) return;
        this.lastError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        this.inflight = null;
      });
  }

  /** 作废：下一次 read() 一定等 relay（push-updates 成功后目标版本已变，旧快照不再可信）。在途刷新照常落定但不再被采用。 */
  invalidate(): void {
    this.entry = null;
    this.lastError = null;
    this.generation += 1;
  }

  /** 冒烟用：等在途刷新落定（没有就立刻返回）。 */
  async settle(): Promise<void> {
    if (this.inflight) await this.inflight;
  }
}
