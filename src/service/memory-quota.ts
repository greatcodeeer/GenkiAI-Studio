/**
 * 席位记忆的按租户配额。
 *
 * 所有租户（Space）与主站共用一个记忆服务进程、花的是平台的模型 key：一个租户不该能把别人的额度、磁盘或进程拖垮。
 * 配额键**只来自已认证的身份**（通道 → 租户；席位令牌 → 命名空间），永远不看请求体。
 *
 * 四类上限：
 *   - 每日计数（按租户、UTC 日）：append / remember / recall / 蒸馏 / summary+stats / profile / forget / clear+revoke 的调用次数，
 *     写入 L0、送进向量化、送进抽取模型的字符数；
 *   - 存量（不随日重置）：一个命名空间的未归档 L1 片段数、L0 活动缓冲字节数，一个租户的命名空间数；
 *   - L0 历史保留（`namespace_l0_total_bytes` / `l0_history_days`）：不拒绝写入，由 TenantStores 定时删最旧的每日历史；
 *   - 单次蒸馏输入上限（`distill_input_max_chars`）：不是「拒绝」而是「分段」，由 Distiller 执行。
 *
 * 超限 ⇒ `MemoryQuotaError`（API 回 429 `memory_quota`，见 memory-api.ts）；写 0 = 关掉这一条。
 * 每日计数落 `data/memory-quota.json`（改动后约 1 秒内写盘、关停时再写一次）：重启不是免费重置；
 * 进程被强杀时最多丢最后约 1 秒的计数。
 * 日志：每个（租户 / 命名空间，上限，UTC 日）到 80% 记一行、第一次拒绝记一行，之后同一天不再逐次记；换日时给有过拒绝的租户记一行汇总。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { MemoryQuotaConfig, MemoryQuotaLimitsConfig } from "../shared/config.js";
import type { DistillBudget } from "../storage/distiller.js";
import { createLayerLogger } from "../shared/logger.js";
import { MAIN_TENANT } from "./seat-registry.js";

const log = createLayerLogger("memory-quota");

/**
 * 缺省值。口径：一轮 Aide 对话 = Studio 一次 append（这一轮主人的话 + 席位的回复，通常 2 行、几百到几千字符）
 * + 模型自己发起的零到几次 recall / remember（各一次向量化，输入 ≤ 4000 字符）。
 * 下面每一条都比一个繁忙 Space 的正常用量高出一个量级（依据写在 DESIGN.md「席位记忆配额」）。
 */
export const MEMORY_QUOTA_DEFAULTS = {
  tenant_namespaces: 1_000,
  namespace_fragments: 50_000,
  namespace_l0_bytes: 4 * 1024 * 1024,
  daily_append_calls: 10_000,
  daily_append_chars: 10_000_000,
  daily_remember_calls: 500,
  daily_recall_calls: 10_000,
  daily_distill_calls: 500,
  daily_embed_chars: 4_000_000,
  daily_distill_chars: 10_000_000,
  daily_summary_calls: 2_000,
  daily_profile_calls: 10_000,
  daily_forget_calls: 500,
  daily_clear_calls: 200,
  namespace_l0_total_bytes: 64 * 1024 * 1024,
  l0_history_days: 180,
  distill_input_max_chars: 100_000,
} as const satisfies Required<MemoryQuotaLimitsConfig>;

/** 主站（本机 MCP 与主人自己的席位）与租户不同的缺省：历史不按天删（主人要能召回很久以前的对话），只按总量滚动删。 */
const MAIN_TENANT_DEFAULTS: Partial<MemoryQuotaLimits> = { l0_history_days: 0 };

/** `distill_input_max_chars` 的下限：这一条关不掉，也不许小到一段装不下几行。 */
const DISTILL_INPUT_MIN_CHARS = 2_000;
const WARN_RATIO = 0.8;
const SAVE_DELAY_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type MemoryQuotaLimits = { -readonly [K in keyof typeof MEMORY_QUOTA_DEFAULTS]: number };
export type MemoryDailyLimit =
  | "daily_append_calls"
  | "daily_append_chars"
  | "daily_remember_calls"
  | "daily_recall_calls"
  | "daily_distill_calls"
  | "daily_embed_chars"
  | "daily_distill_chars"
  | "daily_summary_calls"
  | "daily_profile_calls"
  | "daily_forget_calls"
  | "daily_clear_calls";
export type MemoryStockLimit = "tenant_namespaces" | "namespace_fragments" | "namespace_l0_bytes";
export type MemoryQuotaLimit = MemoryDailyLimit | MemoryStockLimit;

const DAILY_LIMITS: readonly MemoryDailyLimit[] = [
  "daily_append_calls",
  "daily_append_chars",
  "daily_remember_calls",
  "daily_recall_calls",
  "daily_distill_calls",
  "daily_embed_chars",
  "daily_distill_chars",
  "daily_summary_calls",
  "daily_profile_calls",
  "daily_forget_calls",
  "daily_clear_calls",
];

const DAILY_LABEL: Record<MemoryDailyLimit, string> = {
  daily_append_calls: "conversation turns saved to memory",
  daily_append_chars: "characters of conversation saved to memory",
  daily_remember_calls: "memories saved",
  daily_recall_calls: "memory lookups",
  daily_distill_calls: "memory distillation runs",
  daily_embed_chars: "characters indexed for memory search",
  daily_distill_chars: "characters of conversation distilled",
  daily_summary_calls: "memory overview requests",
  daily_profile_calls: "memory profile reads and edits",
  daily_forget_calls: "forget requests",
  daily_clear_calls: "memory clears",
};

/**
 * 超过配额。与服务故障（5xx）分开：API 回 429 + `code: "memory_quota"` + `quota`（哪一条、上限、已用、何时重置）。
 * `resetsAt`：每日上限 = 下一个 UTC 0 点（毫秒时间戳）；存量上限 = null（不会自己重置，要蒸馏 / 遗忘 / 清空 / 删席位才腾得出来）。
 */
export class MemoryQuotaError extends Error {
  constructor(
    readonly tenant: string,
    readonly limit: MemoryQuotaLimit,
    readonly scope: "tenant" | "namespace",
    readonly max: number,
    readonly used: number,
    readonly resetsAt: number | null,
    message: string,
    private readonly at: number,
  ) {
    super(message);
    this.name = "MemoryQuotaError";
  }

  /** `Retry-After` 秒数；存量上限没有确定的重置时刻 ⇒ null（不带这个头）。 */
  get retryAfterSec(): number | null {
    return this.resetsAt === null ? null : Math.max(1, Math.ceil((this.resetsAt - this.at) / 1000));
  }
}

interface QuotaFile {
  version: 1;
  /** UTC 日（YYYY-MM-DD）；换日整份作废 */
  day: string;
  tenants: Record<string, Partial<Record<MemoryDailyLimit, number>>>;
  /** 当天各租户被拒绝的次数（只为换日汇总那一行） */
  rejected?: Record<string, number>;
}

function limitValue(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}

/** 租户覆盖 → （主站）主站缺省 → 全局 → 缺省值，逐键取。 */
export function resolveMemoryQuotaLimits(config: MemoryQuotaConfig | undefined, tenant: string): MemoryQuotaLimits {
  const override = config?.tenants?.[tenant] ?? {};
  const mainDefaults = tenant === MAIN_TENANT ? MAIN_TENANT_DEFAULTS : {};
  const out = {} as MemoryQuotaLimits;
  for (const k of Object.keys(MEMORY_QUOTA_DEFAULTS) as Array<keyof MemoryQuotaLimits>) {
    const main = mainDefaults[k];
    out[k] = limitValue(override[k], main !== undefined ? main : limitValue(config?.[k], MEMORY_QUOTA_DEFAULTS[k]));
  }
  out.distill_input_max_chars = Math.max(DISTILL_INPUT_MIN_CHARS, out.distill_input_max_chars || MEMORY_QUOTA_DEFAULTS.distill_input_max_chars);
  return out;
}

export class MemoryQuota {
  private data: QuotaFile;
  private readonly limitsCache = new Map<string, MemoryQuotaLimits>();
  /** 当天已经记过日志的（上限 + 主体）：`w|…` = 80% 那一行，`r|…` = 第一次拒绝那一行 */
  private readonly logged = new Set<string>();
  /** 命名空间存量的在途预留（`reserveStock`）：租户 + 上限 + 命名空间 → 已接受、还没落盘的量。只在内存里，重启即空。 */
  private readonly pendingStock = new Map<string, number>();
  private saveTimer: NodeJS.Timeout | null = null;

  /** `filePath` null = 不落盘（计数只在内存里）。`now` 可注入（冒烟拨日界）。 */
  constructor(
    private readonly filePath: string | null,
    private readonly config: MemoryQuotaConfig | undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.data = { version: 1, day: this.dayOf(this.now()), tenants: {}, rejected: {} };
  }

  private dayOf(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }

  private nextReset(): number {
    return (Math.floor(this.now() / DAY_MS) + 1) * DAY_MS;
  }

  load(): void {
    if (!this.filePath) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<QuotaFile>;
      if (raw && raw.version === 1 && typeof raw.day === "string" && raw.tenants && typeof raw.tenants === "object") {
        if (raw.day === this.dayOf(this.now())) {
          const tenants: QuotaFile["tenants"] = {};
          for (const [tenant, rec] of Object.entries(raw.tenants)) {
            if (!rec || typeof rec !== "object") continue;
            const clean: Partial<Record<MemoryDailyLimit, number>> = {};
            for (const k of DAILY_LIMITS) clean[k] = limitValue((rec as Record<string, unknown>)[k], 0);
            tenants[tenant] = clean;
          }
          this.data = { version: 1, day: raw.day, tenants, rejected: raw.rejected && typeof raw.rejected === "object" ? { ...raw.rejected } : {} };
        }
      }
    } catch (err) {
      // 没有文件 = 第一次启动；读坏了就从零记（配额是护栏不是账本，不该因此拒启）
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log.warn({ path: this.filePath, err }, "memory quota counters unreadable — starting today's counters from zero");
    }
    log.info({ path: this.filePath, day: this.data.day, tenants: Object.keys(this.data.tenants).length }, "memory quota loaded");
  }

  /** 换日：给当天有过拒绝的租户记一行汇总，然后清零。 */
  private roll(): void {
    const today = this.dayOf(this.now());
    if (today === this.data.day) return;
    for (const [tenant, rejected] of Object.entries(this.data.rejected ?? {})) {
      if (rejected > 0) log.warn({ tenant, day: this.data.day, rejected, counters: this.data.tenants[tenant] ?? {} }, "memory quota day closed with rejected requests");
    }
    this.data = { version: 1, day: today, tenants: {}, rejected: {} };
    this.logged.clear();
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (!this.filePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DELAY_MS);
    this.saveTimer.unref();
  }

  /** 立刻写盘（关停时调）。写不进去只记日志：配额继续在内存里生效。 */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch (err) {
      log.warn({ path: this.filePath, err }, "memory quota counters not saved");
    }
  }

  limitsOf(tenant: string): MemoryQuotaLimits {
    let l = this.limitsCache.get(tenant);
    if (!l) {
      l = resolveMemoryQuotaLimits(this.config, tenant);
      this.limitsCache.set(tenant, l);
    }
    return l;
  }

  /** 该租户今天的计数（没用过的键 = 0）。 */
  counters(tenant: string): Record<MemoryDailyLimit, number> {
    this.roll();
    const rec = this.data.tenants[tenant] ?? {};
    const out = {} as Record<MemoryDailyLimit, number>;
    for (const k of DAILY_LIMITS) out[k] = rec[k] ?? 0;
    return out;
  }

  used(tenant: string, limit: MemoryDailyLimit): number {
    this.roll();
    return this.data.tenants[tenant]?.[limit] ?? 0;
  }

  /** 这一条每日上限今天是否已经用完（关掉的上限永远没用完）。 */
  exhausted(tenant: string, limit: MemoryDailyLimit): boolean {
    const max = this.limitsOf(tenant)[limit];
    return max > 0 && this.used(tenant, limit) >= max;
  }

  private reject(tenant: string, limit: MemoryQuotaLimit, scope: "tenant" | "namespace", max: number, used: number, subject: string, message: string): never {
    const rejected = (this.data.rejected ??= {});
    rejected[tenant] = (rejected[tenant] ?? 0) + 1;
    this.scheduleSave();
    const mark = `r|${limit}|${subject}`;
    if (!this.logged.has(mark)) {
      this.logged.add(mark);
      log.warn(
        { tenant, limit, scope, max, used, ...(scope === "namespace" ? { namespace: subject } : {}), counters: this.counters(tenant) },
        "memory quota exceeded — request rejected (further rejections of this limit today are not logged one by one)",
      );
    }
    const daily = (DAILY_LIMITS as readonly string[]).includes(limit);
    throw new MemoryQuotaError(tenant, limit, scope, max, used, daily ? this.nextReset() : null, message, this.now());
  }

  private noteApproach(tenant: string, limit: MemoryQuotaLimit, scope: "tenant" | "namespace", max: number, used: number, subject: string): void {
    if (!(max > 0) || used < max * WARN_RATIO) return;
    const mark = `w|${limit}|${subject}`;
    if (this.logged.has(mark)) return;
    this.logged.add(mark);
    log.warn({ tenant, limit, scope, max, used, ...(scope === "namespace" ? { namespace: subject } : {}), counters: this.counters(tenant) }, "memory quota at 80% of its limit");
  }

  /** 只查不记：今天再加 `amount` 会不会超过这一条每日上限（会 ⇒ 抛 MemoryQuotaError）。 */
  check(tenant: string, limit: MemoryDailyLimit, amount = 1): void {
    const max = this.limitsOf(tenant)[limit];
    if (!(max > 0)) return;
    const used = this.used(tenant, limit);
    if (used + amount <= max) return;
    this.reject(tenant, limit, "tenant", max, used, tenant, `This Space has reached today's limit for ${DAILY_LABEL[limit]} (${used} of ${max}). It resets at 00:00 UTC.`);
  }

  /** 只记不查（调用方已经 check 过，或这是已放行的工作产生的用量）。 */
  add(tenant: string, limit: MemoryDailyLimit, amount = 1): void {
    if (!(amount > 0)) return;
    this.roll();
    const rec = (this.data.tenants[tenant] ??= {});
    const used = (rec[limit] ?? 0) + Math.ceil(amount);
    rec[limit] = used;
    this.scheduleSave();
    this.noteApproach(tenant, limit, "tenant", this.limitsOf(tenant)[limit], used, tenant);
  }

  /** 先查后记，同步完成（并发请求之间不会一起挤过上限）。 */
  charge(tenant: string, limit: MemoryDailyLimit, amount = 1): void {
    this.check(tenant, limit, amount);
    this.add(tenant, limit, amount);
  }

  /**
   * 存量上限：`used` 由调用方现量（片段数 / 活动缓冲字节 / 命名空间数），`adding` = 这一次要加多少。
   * `namespace` = 命名空间键（租户级的 `tenant_namespaces` 不传）。
   */
  checkStock(tenant: string, limit: MemoryStockLimit, used: number, adding: number, namespace?: string): void {
    const max = this.limitsOf(tenant)[limit];
    if (!(max > 0)) return;
    const scope = limit === "tenant_namespaces" ? "tenant" : "namespace";
    const subject = namespace ?? tenant;
    if (used + adding > max) {
      const message =
        limit === "namespace_fragments"
          ? `This seat's memory is full (${used} of ${max} memories). Forget or clear some memories to make room.`
          : limit === "namespace_l0_bytes"
            ? `This seat has too much conversation waiting to be distilled (${used} of ${max} bytes). New turns are not saved to memory until the next distillation finishes.`
            : `This Space has reached its limit of seats with memory (${used} of ${max}). Delete a seat to free one.`;
      this.reject(tenant, limit, scope, max, used, subject, message);
    }
    this.noteApproach(tenant, limit, scope, max, used + adding, subject);
  }

  /**
   * 命名空间存量的「查 + 预留」，同步完成：`used`（已落盘的现量）之外再算上这个命名空间**已接受、还没落盘**的量。
   * 接受之后要等向量化 / 写盘才入账，只对着落盘量查的话，贴着上限的并发请求会一起挤过去。
   * 返回的 `release` 幂等：调用方在这一笔**落盘的那一刻**调（`seatRemember` / `seatAppend` 的 `onStored`），失败 / 被拒再在 finally 兜一次。
   * 不能等到整个请求结束才放 —— 落盘之后还有向量入库等 await，那段时间落盘量和预留量会把同一笔数两遍，贴着上限的并发会多拒。
   */
  reserveStock(tenant: string, limit: Exclude<MemoryStockLimit, "tenant_namespaces">, used: number, adding: number, namespace: string): () => void {
    const key = `${tenant}\u0000${limit}\u0000${namespace}`;
    const held = this.pendingStock.get(key) ?? 0;
    this.checkStock(tenant, limit, used + held, adding, namespace);
    this.pendingStock.set(key, held + adding);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.pendingStock.get(key) ?? 0) - adding;
      if (left > 0) this.pendingStock.set(key, left);
      else this.pendingStock.delete(key);
    };
  }

  /**
   * 该租户的蒸馏预算（交给它那个 Distiller）。`fragmentCount` = 现量该会话键名下未归档的 L1 片段数。
   * 每次调抽取模型之前：命名空间没满、当天的蒸馏次数 / 蒸馏字符 / 向量化字符都还有 ⇒ 放行并记一次调用 + 字符；否则抛。
   * 向量化字符在这里只问「今天用完没有」：这一段会抽出多少摘要要等模型答完才知道，而那时抽取已经花掉了 —— 为了不超出一批摘要去拒它，
   * 等于丢掉一次更贵的抽取。所以放行的这一段抽出的摘要只记不查（`noteEmbed`），最多让 `daily_embed_chars` 超出这一批；记完就是用完，下一段在这里被拒。
   */
  distillBudget(tenant: string, fragmentCount: (sessionKey: string) => number): DistillBudget {
    return {
      maxInputChars: this.limitsOf(tenant).distill_input_max_chars,
      exhausted: () => this.exhausted(tenant, "daily_distill_calls") || this.exhausted(tenant, "daily_distill_chars") || this.exhausted(tenant, "daily_embed_chars"),
      admit: (sessionKey, chars) => {
        this.checkStock(tenant, "namespace_fragments", fragmentCount(sessionKey), 1, sessionKey);
        this.check(tenant, "daily_distill_calls", 1);
        this.check(tenant, "daily_distill_chars", chars);
        this.check(tenant, "daily_embed_chars", 1);
        this.add(tenant, "daily_distill_calls", 1);
        this.add(tenant, "daily_distill_chars", chars);
      },
      noteEmbed: (_sessionKey, chars) => this.add(tenant, "daily_embed_chars", chars),
    };
  }
}
