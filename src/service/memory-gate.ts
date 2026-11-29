/**
 * `/seat/*` 与 `/mcp` 工具调用的并发闸：一个租户、全服务同时在处理的请求数都有上限。
 *
 * 配额只管「一天多少次」，不管「同一刻多少个」：没有闸，一个租户同一秒发几十个 stats / recall，
 * 每个都在服务端读文件、查库，进程内存叠加到 systemd `MemoryMax` 被杀，所有租户与主站一起断。
 * 闸在读请求体之前拿：排着队的请求连体都还没读。满了排队（FIFO）至多 `waitMs`，
 * 等不到 ⇒ `MemoryGateError`（API 回 429 `memory_busy` + `Retry-After: 1`）。排队的人数也有上限，满了直接拒。
 * `/mcp`（本机主站）的每个工具调用记在 main 名下过同一道闸（MCP 体已经读完：体上限 4 MiB、只认本机密钥），
 * 等不到 ⇒ 工具错误「Memory is busy…」。
 */
import type { MemoryConcurrencyConfig } from "../shared/config.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("memory-gate");

export const MEMORY_GATE_DEFAULTS = {
  /** 全服务同时处理的请求数 */
  global: 32,
  /** 一个租户同时处理的请求数 */
  perTenant: 8,
  /** 排队最多等多久（毫秒）；Studio 客户端的超时是 15 秒 */
  waitMs: 5_000,
} as const;

/** 一个租户最多排几个（同时处理数的倍数）；全服务排队上限另算。 */
const TENANT_QUEUE_FACTOR = 4;
const GLOBAL_QUEUE_MAX = 256;
const WARN_EVERY_MS = 60_000;

export class MemoryGateError extends Error {
  constructor(
    readonly tenant: string,
    readonly scope: "tenant" | "global",
    readonly max: number,
    message: string,
  ) {
    super(message);
    this.name = "MemoryGateError";
  }
}

interface Waiter {
  tenant: string;
  grant: () => void;
  timer: NodeJS.Timeout;
}

function positive(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
}

export class MemoryConcurrencyGate {
  readonly global: number;
  readonly perTenant: number;
  readonly waitMs: number;
  private active = 0;
  private readonly byTenant = new Map<string, number>();
  private readonly queue: Waiter[] = [];
  private readonly lastWarn = new Map<string, number>();

  constructor(config?: MemoryConcurrencyConfig) {
    this.global = positive(config?.global, MEMORY_GATE_DEFAULTS.global);
    this.perTenant = positive(config?.per_tenant, MEMORY_GATE_DEFAULTS.perTenant);
    this.waitMs = typeof config?.wait_ms === "number" && Number.isFinite(config.wait_ms) && config.wait_ms >= 0 ? Math.floor(config.wait_ms) : MEMORY_GATE_DEFAULTS.waitMs;
  }

  /** 当前在处理的数（全服务 / 某租户）—— 给冒烟与日志看。 */
  inFlight(tenant?: string): number {
    return tenant === undefined ? this.active : (this.byTenant.get(tenant) ?? 0);
  }

  /** 拿一个位子；返回的函数放位子（只放一次）。拿不到 ⇒ `MemoryGateError`。 */
  async acquire(tenant: string): Promise<() => void> {
    if (this.fits(tenant) && !this.queue.some((w) => w.tenant === tenant)) return this.take(tenant);
    const queuedForTenant = this.queue.reduce((n, w) => n + (w.tenant === tenant ? 1 : 0), 0);
    if (queuedForTenant >= this.perTenant * TENANT_QUEUE_FACTOR) throw this.reject(tenant, "tenant");
    if (this.queue.length >= GLOBAL_QUEUE_MAX) throw this.reject(tenant, "global");
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        tenant,
        grant: () => {
          clearTimeout(waiter.timer);
          resolve(this.take(tenant));
        },
        timer: setTimeout(() => {
          const i = this.queue.indexOf(waiter);
          if (i !== -1) this.queue.splice(i, 1);
          reject(this.reject(tenant, (this.byTenant.get(tenant) ?? 0) >= this.perTenant ? "tenant" : "global"));
        }, this.waitMs),
      };
      this.queue.push(waiter);
    });
  }

  private fits(tenant: string): boolean {
    return this.active < this.global && (this.byTenant.get(tenant) ?? 0) < this.perTenant;
  }

  private take(tenant: string): () => void {
    this.active++;
    this.byTenant.set(tenant, (this.byTenant.get(tenant) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const n = (this.byTenant.get(tenant) ?? 1) - 1;
      if (n > 0) this.byTenant.set(tenant, n);
      else this.byTenant.delete(tenant);
      this.drain();
    };
  }

  /** 按排队顺序放进能放的（被租户上限挡住的不挡后面别的租户）。 */
  private drain(): void {
    for (let i = 0; i < this.queue.length && this.active < this.global; ) {
      const w = this.queue[i]!;
      if (this.fits(w.tenant)) {
        this.queue.splice(i, 1);
        w.grant();
      } else {
        i++;
      }
    }
  }

  private reject(tenant: string, scope: "tenant" | "global"): MemoryGateError {
    const max = scope === "tenant" ? this.perTenant : this.global;
    const now = Date.now();
    const k = `${scope}|${tenant}`;
    if (now - (this.lastWarn.get(k) ?? 0) >= WARN_EVERY_MS) {
      this.lastWarn.set(k, now);
      log.warn({ tenant, scope, max, active: this.active, tenantActive: this.byTenant.get(tenant) ?? 0, queued: this.queue.length }, "memory request refused: too many concurrent requests");
    }
    const what = scope === "tenant" ? `this workspace already has ${max} memory requests in progress` : `the memory service is at its limit of ${max} concurrent requests`;
    return new MemoryGateError(tenant, scope, max, `Memory is busy: ${what}. Retry in a moment.`);
  }
}
