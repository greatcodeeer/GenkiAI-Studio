/**
 * T237 · 按租户分栈的记忆引擎（平台集中式记忆服务的"一租户一份"实现）。
 *
 * 主站（tenant=main）：`data/sessions` + `data/lancedb` + `data/graph.db` + 蒸馏 worker。
 * 其它租户各一栈：`<tenants_dir>/<tenant>/{sessions,lancedb,graph.db,data/distill-*.json}`。
 * 图是嵌入式 SQLite（`storage/graph-db.ts`）：一个租户一个文件，隔离 = 文件边界，没有共库形态，也没有要另外开通的实例 ——
 * 栈按需懒建（第一次铸令牌 / 第一次操作时文件自动建出来），启动时把磁盘上已有的租户目录全部复活（蒸馏节奏要继续跑）。
 * 文件打不开（磁盘满 / 文件损坏 / 权限）⇒ 该租户的栈建不起来，铸令牌与席位操作回 503，绝不回落到别的租户的文件。
 *
 * **活探 / 驱逐重建 / 后台巡检**：
 *   · `get(tenant)`：缓存栈每次取用都先比一次图文件身份（`GraphDb.stale`，一次 stat）—— 文件被删 / 被换 ⇒ 记 down；
 *     租户栈当场驱逐并重建到路径上此刻的文件，主站栈回 503 直到原文件回来或服务重启（它不在进程里换文件）。
 *   · `probe(tenant)`：拿栈之后对它的图文件做一次**真实读**（`GraphDb.ping`）；失败 ⇒ 记 down、**驱逐**该租户的缓存栈
 *     （停蒸馏、关 LanceDB / 图文件）、抛 `StackUnreachableError`（API 回 503 `graph_unreachable`）。下一次 `get()` 走重建，
 *     文件恢复了 ⇒ 栈自动重建、回 ok。主站 main 栈只探不驱逐（index.ts 持有它的句柄）。
 *   · `startWatch()`：后台每 `intervalMs` 把已知的栈（含磁盘上有目录但建不起来的租户）逐个探一遍，状态**跨边沿**回调 `onChange`
 *     （ok→down / down→ok；首次观测就是 down 也算边沿），`/health` 的 `stacks` 位随之翻 —— 母舰 Studio 据此推 owner 告警。
 *
 * **L0 历史保留**：`startWatch()` 同时起 `pruneL0History()`（起表先跑一遍，之后每 `L0_PRUNE_INTERVAL_MS`）：每个栈、以及磁盘上有目录
 * 但栈没建起来的租户（图文件坏了 / 被驱逐后还没重建），都按该租户的 `namespace_l0_total_bytes` / `l0_history_days`（memory-quota.ts）
 * 删最旧的每日历史。写入从不因历史满了被拒。
 */
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Config } from "../shared/config.js";
import type { IntelligenceLayer } from "../intelligence/types.js";
import { FileSessionBuffer } from "../storage/session-buffer.js";
import { GraphDb } from "../storage/graph-db.js";
import { EmbeddingService } from "../storage/embeddings.js";
import { SqliteFragmentGraph } from "../storage/fragment-graph.js";
import { SqliteEventGraph } from "../storage/event-graph.js";
import { SqliteConceptGraph } from "../storage/concept-graph.js";
import { Distiller, type DistillExtractor } from "../storage/distiller.js";
import { RecallService } from "../storage/recall.js";
import { AnchorService } from "../storage/anchor.js";
import { ProfileStore, migrateProfilesFromConcepts, type ProfileRethinker } from "../storage/profile-block.js";
import { MAIN_TENANT, sanitizeTenant } from "./seat-registry.js";
import type { MemoryQuota } from "./memory-quota.js";
import { seatFragmentCount } from "./seat-memory.js";
import { extractUserId } from "../shared/utils.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("tenant-stores");

/** 栈建不起来、或栈在但图文件读不出来（活探失败）—— 调用方回 503，不回落。 */
export class StackUnreachableError extends Error {
  constructor(
    readonly tenant: string,
    message: string,
  ) {
    super(message);
    this.name = "StackUnreachableError";
  }
}

export interface TenantStack {
  tenant: string;
  dataDir: string;
  sessionBuffer: FileSessionBuffer;
  graph: GraphDb;
  embeddings: EmbeddingService;
  fragments: SqliteFragmentGraph;
  events: SqliteEventGraph;
  concepts: SqliteConceptGraph;
  recall: RecallService;
  anchor: AnchorService;
  /** 2026-10-23 · 画像块（Letta 式，每命名空间一块） */
  profiles: ProfileStore;
  distiller: Distiller;
}

export interface TenantStoresOptions {
  config: Config;
  intelligence: IntelligenceLayer;
  /** 主站那一栈（index.ts 已按今天的路径建好） */
  main: TenantStack;
  /** 离线抽取器（隔离实例）；生产 null */
  extractor: DistillExtractor | null;
  /** 离线画像重写器（隔离实例）；生产 null = 模型路径 */
  profileRethinker: ProfileRethinker | null;
  /** 席位记忆配额：每个租户栈的 Distiller 拿到该租户的蒸馏预算。缺省 = 只有单次输入上限的缺省值。 */
  quota?: MemoryQuota | null;
}

/** 一个栈的存活位（`/health.stacks[tenant]`）。`since` = 进入当前状态的时刻；`detail` 只在 down 时有。 */
export interface StackLiveness {
  state: "ok" | "down";
  since: number;
  checkedAt: number;
  detail?: string;
  pingMs?: number;
}

export interface StackLivenessChange {
  tenant: string;
  from: StackLiveness["state"] | null;
  to: StackLiveness["state"];
  detail?: string;
  /** down 持续了多久（只在 down→ok 时有） */
  downMs?: number;
}

export interface WatchOptions {
  intervalMs?: number;
  onChange?: (change: StackLivenessChange) => void;
}

/** 缺省巡检节奏 60s、栈（重）建上限 10s（两个 env 只给冒烟注入）。活探本身是同步的本地文件读，不需要超时；
 *  建栈要开 LanceDB，所以取栈有界 —— 超时按不可达报，驱逐清理在后台。 */
export const LIVENESS_INTERVAL_MS = Math.max(200, Number(process.env["GENKIAI_MEMORY_LIVENESS_MS"] ?? 60_000) || 60_000);
export const STACK_BUILD_TIMEOUT_MS = Math.max(200, Number(process.env["GENKIAI_MEMORY_BUILD_TIMEOUT_MS"] ?? 10_000) || 10_000);
/** L0 历史保留的节奏（缺省 10 分钟；env 只给冒烟注入）。 */
export const L0_PRUNE_INTERVAL_MS = Math.max(200, Number(process.env["GENKIAI_MEMORY_L0_PRUNE_MS"] ?? 600_000) || 600_000);
/** 驱逐时关 LanceDB 的上限；清理在后台跑，只有下一次重建要等它（有界）。 */
const EVICT_CLOSE_TIMEOUT_MS = 3_000;

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        res(v);
      },
      (e) => {
        clearTimeout(t);
        rej(e);
      },
    );
  });

export class TenantStores {
  private stacks = new Map<string, TenantStack>();
  private building = new Map<string, Promise<TenantStack>>();
  private probing = new Map<string, Promise<{ stack: TenantStack; pingMs: number }>>();
  /** 驱逐后仍在后台收尾的清理（LanceDB 关闭，有界）；同租户的下一次 build 先等它，避免 LanceDB 同目录并发开关 */
  private evicting = new Map<string, Promise<void>>();
  /** 没建起栈的租户正在被单独清 L0 历史；同租户的 build 先等它，栈的会话缓冲与这份单独清理不同时碰 `history/` */
  private diskPruning = new Map<string, Promise<unknown>>();
  private live = new Map<string, StackLiveness>();
  private readonly tenantsDir: string;
  private watchTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private watchOpts: WatchOptions = {};
  private sweeping = false;
  private pruning = false;

  constructor(private readonly opts: TenantStoresOptions) {
    this.stacks.set(MAIN_TENANT, opts.main);
    const ms = opts.config.storage.memory_service ?? {};
    this.tenantsDir = resolve(process.cwd(), ms.tenants_dir ?? "./data/tenants");
  }

  list(): string[] {
    return [...this.stacks.keys()];
  }

  has(tenant: string): boolean {
    return this.stacks.has(tenant);
  }

  /** `/health.stacks`：每个已知栈（含建不起来的租户）的存活位；只探过的才有。 */
  liveness(): Record<string, { state: StackLiveness["state"]; since: string; detail?: string; pingMs?: number }> {
    const out: Record<string, { state: StackLiveness["state"]; since: string; detail?: string; pingMs?: number }> = {};
    for (const [tenant, l] of this.live) {
      out[tenant] = { state: l.state, since: new Date(l.since).toISOString(), ...(l.detail ? { detail: l.detail } : {}), ...(l.pingMs !== undefined ? { pingMs: l.pingMs } : {}) };
    }
    return out;
  }

  /** 启动：把磁盘上已有的租户栈全部复活（蒸馏节奏 / 阈值触发要继续跑）。 */
  async boot(): Promise<void> {
    for (const d of (await this.tenantDirs()) ?? []) {
      try {
        await this.get(d);
      } catch (err) {
        // 有目录却建不起栈（图文件 / LanceDB 打不开）—— 大声记下，该租户的记忆在修好之前不可达
        log.error({ tenant: d, err: err instanceof Error ? err.message : String(err) }, "tenant stack failed to boot — this tenant's memory is unavailable");
      }
    }
  }

  /** 磁盘上的租户目录；租户根目录不存在 ⇒ 空，读不了（不是"没有"）⇒ null。 */
  private async tenantDirs(): Promise<string[] | null> {
    let dirs: string[] = [];
    try {
      dirs = await readdir(this.tenantsDir);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
    }
    const out: string[] = [];
    for (const d of dirs) {
      if (d === MAIN_TENANT || d.startsWith(".")) continue;
      try {
        out.push(sanitizeTenant(d));
      } catch {
        /* 不像租户 id 的目录名：跳过 */
      }
    }
    return out;
  }

  async get(tenantRaw: string): Promise<TenantStack> {
    const tenant = tenantRaw === MAIN_TENANT ? MAIN_TENANT : sanitizeTenant(tenantRaw);
    const existing = this.stacks.get(tenant);
    if (existing) {
      // 缓存栈手里的图文件还是不是路径上那个（一次 stat）：被删 / 被换之后常驻句柄照样读写得动，不在这里拦，
      // 请求会照常成功、写入落进一个重启即丢的文件。
      const stale = existing.graph.stale();
      if (!stale) return existing;
      if (tenant !== MAIN_TENANT && !existsSync(existing.dataDir)) {
        // 租户目录被整个删掉（Space 下线）：与巡检同口径，安静释放；这次访问按新租户懒建
        this.evict(tenant, existing, null);
      } else {
        const who = tenant === MAIN_TENANT ? "main" : `tenant '${tenant}'`;
        const detail = `${who} memory graph store is not usable (${existing.graph.file}): ${stale}`;
        this.setLiveness(tenant, "down", detail);
        // 主站栈不在进程里换文件：蒸馏 worker 线程在同一个文件上另有一个连接，两个连接一前一后换到新文件会共用旧库的 WAL。
        // 一直回 503，直到原来那个文件回到路径上（自动恢复），或重启服务去读路径上的新文件。
        if (tenant === MAIN_TENANT) throw new StackUnreachableError(tenant, `${detail} — put the original file back, or restart the memory service to load the file now at that path`);
        // 租户栈只有这一个连接：驱逐（关句柄时把旧库的边车从路径上摘掉），下面照常重建到路径上此刻的文件
        this.evict(tenant, existing, stale);
      }
    }
    const inflight = this.building.get(tenant);
    if (inflight) return inflight;
    const p = this.build(tenant)
      .then((stack) => {
        this.setLiveness(tenant, "ok");
        return stack;
      })
      .catch((err: unknown) => {
        // 建不起来一律按不可达报（API 回 503 `graph_unreachable`），不把裸错误漏成 500
        const detail = `tenant '${tenant}' memory stack cannot be built: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
        this.setLiveness(tenant, "down", detail);
        throw new StackUnreachableError(tenant, detail);
      })
      .finally(() => this.building.delete(tenant));
    this.building.set(tenant, p);
    return p;
  }

  /**
   * 活探：栈要真立得起来**且**它的图文件此刻读得出来。同租户并发探测单飞。
   * 不通 ⇒ 记 down、驱逐缓存栈（main 除外）、抛 `StackUnreachableError`。
   */
  probe(tenantRaw: string, opts: { buildTimeoutMs?: number } = {}): Promise<{ stack: TenantStack; pingMs: number }> {
    const tenant = tenantRaw === MAIN_TENANT ? MAIN_TENANT : sanitizeTenant(tenantRaw);
    const inflight = this.probing.get(tenant);
    if (inflight) return inflight;
    const p = (async () => {
      const buildTimeoutMs = opts.buildTimeoutMs ?? STACK_BUILD_TIMEOUT_MS;
      const who = tenant === MAIN_TENANT ? "main" : `tenant '${tenant}'`;
      // 取栈有界：缓存命中立即返回；在（重）建则最多等 buildTimeoutMs——超时按不可达报，但**不取消**在飞的 build
      //（它建成后照常入 stacks，下一次探测就命中）。
      let stack: TenantStack;
      try {
        stack = await withTimeout(this.get(tenant), buildTimeoutMs, `memory stack (re)build for '${tenant}'`);
      } catch (err) {
        if (err instanceof StackUnreachableError) throw err; // get() 已记 down
        const detail = `${who} memory stack is not ready: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
        this.setLiveness(tenant, "down", detail);
        throw new StackUnreachableError(tenant, detail);
      }
      try {
        const pingMs = stack.graph.ping();
        this.setLiveness(tenant, "ok", undefined, pingMs);
        return { stack, pingMs };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const detail = `${who} memory graph store is not readable (live probe, ${stack.graph.file}): ${reason.slice(0, 200)}`;
        this.setLiveness(tenant, "down", detail);
        // 主站栈由 index.ts 持有图句柄 / 蒸馏 worker，不在这里拆；租户栈驱逐后下一次 get() 重建（文件恢复即自愈）。
        // 驱逐是同步摘表 + 后台清理，不占探测的响应路径。
        if (tenant !== MAIN_TENANT && this.stacks.get(tenant) === stack) this.evict(tenant, stack, reason);
        throw new StackUnreachableError(tenant, detail);
      }
    })().finally(() => this.probing.delete(tenant));
    this.probing.set(tenant, p);
    return p;
  }

  /**
   * 驱逐一个租户的缓存栈：同步摘表 + 停蒸馏 + 关图文件；LanceDB 的关闭在后台有界收尾（`evicting`），下一次 build 先等它。
   * `reason` = 活探失败的原因；null = 租户目录被整个删掉（Space 下线），只释放、不当故障。
   */
  private evict(tenant: string, stack: TenantStack, reason: string | null): void {
    this.stacks.delete(tenant);
    if (reason === null) log.info({ tenant, dataDir: stack.dataDir }, "tenant memory stack released — its directory was removed");
    else log.warn({ tenant, file: stack.graph.file, reason: reason.slice(0, 200) }, "tenant memory stack evicted — graph store not readable; will rebuild on next access");
    try {
      stack.distiller.stop();
    } catch {
      /* 已停 */
    }
    try {
      stack.graph.close();
    } catch {
      /* 句柄已坏 */
    }
    const prior = this.evicting.get(tenant) ?? Promise.resolve();
    const cleanup = prior
      .then(async () => {
        await withTimeout(stack.embeddings.disconnect(), EVICT_CLOSE_TIMEOUT_MS, "lancedb disconnect").catch(() => {});
      })
      .finally(() => {
        if (this.evicting.get(tenant) === cleanup) this.evicting.delete(tenant);
      });
    this.evicting.set(tenant, cleanup);
  }

  private setLiveness(tenant: string, state: StackLiveness["state"], detail?: string, pingMs?: number): void {
    const now = Date.now();
    const prev = this.live.get(tenant) ?? null;
    if (prev && prev.state === state) {
      this.live.set(tenant, { ...prev, checkedAt: now, ...(state === "down" && detail ? { detail } : {}), ...(pingMs !== undefined ? { pingMs } : {}) });
      return;
    }
    this.live.set(tenant, { state, since: now, checkedAt: now, ...(state === "down" && detail ? { detail } : {}), ...(pingMs !== undefined ? { pingMs } : {}) });
    // 首次观测就是 ok 不算边沿（正常启动）；首次就是 down、或 ok↔down 翻转才回调
    if (!prev && state === "ok") return;
    const change: StackLivenessChange = { tenant, from: prev?.state ?? null, to: state, ...(detail ? { detail } : {}), ...(prev && state === "ok" ? { downMs: now - prev.since } : {}) };
    if (state === "down") log.error({ tenant, from: change.from, detail }, "memory stack down");
    else log.info({ tenant, downMs: change.downMs }, "memory stack recovered");
    try {
      this.watchOpts.onChange?.(change);
    } catch (err) {
      log.warn({ tenant, err: err instanceof Error ? err.message : String(err) }, "liveness onChange threw");
    }
  }

  /** 后台巡检：每 `intervalMs` 把已知的栈逐个活探（顺序、各自有界）；起表即先扫一遍。 */
  startWatch(opts: WatchOptions = {}): void {
    this.watchOpts = opts;
    const intervalMs = opts.intervalMs ?? LIVENESS_INTERVAL_MS;
    void this.sweep();
    this.watchTimer = setInterval(() => void this.sweep(), intervalMs);
    this.watchTimer.unref();
    void this.pruneL0History();
    this.pruneTimer = setInterval(() => void this.pruneL0History(), L0_PRUNE_INTERVAL_MS);
    this.pruneTimer.unref();
  }

  stopWatch(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.watchTimer = null;
    this.pruneTimer = null;
  }

  /**
   * 一轮 L0 历史保留：在册的栈（含主站），再加磁盘上有目录、此刻既不在册也不在建的租户（栈建不起来 / 被驱逐了，历史照样要删）。
   * 没有配额 = 不删。并发的一轮还没走完就跳过。
   */
  async pruneL0History(now: Date = new Date()): Promise<{ files: number; bytes: number }> {
    const quota = this.opts.quota;
    if (!quota || this.pruning) return { files: 0, bytes: 0 };
    this.pruning = true;
    let files = 0;
    let bytes = 0;
    try {
      for (const [tenant, stack] of [...this.stacks]) {
        const limits = quota.limitsOf(tenant);
        try {
          const out = await stack.sessionBuffer.pruneHistory({ maxBytes: limits.namespace_l0_total_bytes, maxDays: limits.l0_history_days }, now);
          files += out.files;
          bytes += out.bytes;
        } catch (err) {
          log.warn({ tenant, err: err instanceof Error ? err.message : String(err) }, "L0 history prune failed for this stack");
        }
      }
      for (const tenant of (await this.tenantDirs()) ?? []) {
        if (this.stacks.has(tenant) || this.building.has(tenant)) continue;
        const sessionsDir = resolve(this.tenantsDir, tenant, "sessions");
        if (!existsSync(sessionsDir)) continue;
        const limits = quota.limitsOf(tenant);
        // 不建栈、不建目录：只开一个会话缓冲读 `history/`，删完就丢
        const run = new FileSessionBuffer(sessionsDir).pruneHistory({ maxBytes: limits.namespace_l0_total_bytes, maxDays: limits.l0_history_days }, now);
        this.diskPruning.set(tenant, run);
        try {
          const out = await run;
          files += out.files;
          bytes += out.bytes;
        } catch (err) {
          log.warn({ tenant, err: err instanceof Error ? err.message : String(err) }, "L0 history prune failed for this unloaded tenant");
        } finally {
          this.diskPruning.delete(tenant);
        }
      }
    } finally {
      this.pruning = false;
    }
    return { files, bytes };
  }

  /** 一轮巡检；返回本轮探过的租户。并发的一轮还没走完就跳过。 */
  async sweep(): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    try {
      // 目标 = 在册的栈 ∪ 磁盘上有目录的租户。**不**拿 `live` 的历史键当目标（AUDIT fc8e2da8 补漏 #2）：下线一个 Space 把目录删了之后，
      // 历史键会让巡检去 get() → build() 把目录重建回来、/health.stacks 里也一直挂着；不在目标里的 live 条目这里一并清掉。
      const dirs = await this.tenantDirs();
      // 目录被整个删掉的租户：缓存栈手里还攥着已删文件的句柄，探它只会报一次假故障 —— 直接释放，不进目标。
      // 租户根目录读不了（dirs = null）时不做这个判断：那是磁盘出事，照常探、照常报 down。
      if (dirs) {
        for (const [tenant, stack] of [...this.stacks]) {
          if (tenant !== MAIN_TENANT && !dirs.includes(tenant)) this.evict(tenant, stack, null);
        }
      }
      const targets = new Set<string>([...this.stacks.keys(), ...(dirs ?? [])]);
      for (const tenant of [...this.live.keys()]) if (!targets.has(tenant)) this.live.delete(tenant);
      for (const tenant of targets) {
        await this.probe(tenant).catch(() => {
          /* 状态已由 probe 记入 liveness；这里不再重复落日志 */
        });
      }
      return [...targets];
    } finally {
      this.sweeping = false;
    }
  }

  private async build(tenant: string): Promise<TenantStack> {
    const { config, intelligence, extractor, profileRethinker, quota } = this.opts;
    // 上一份被驱逐的栈还在后台关 LanceDB ⇒ 先等它（本身有界），别在同一目录上并发开关
    const pendingCleanup = this.evicting.get(tenant);
    if (pendingCleanup) await pendingCleanup;
    // 该租户没建栈时起的单独 L0 历史清理还没走完 ⇒ 先等它（pruneHistory 自己不抛，有界）
    const pendingPrune = this.diskPruning.get(tenant);
    if (pendingPrune) await pendingPrune.catch(() => {});
    const dataDir = resolve(this.tenantsDir, tenant);
    await mkdir(resolve(dataDir, "sessions"), { recursive: true });
    await mkdir(resolve(dataDir, "lancedb"), { recursive: true });
    await mkdir(resolve(dataDir, "data"), { recursive: true });

    // 租户自己的图文件；打不开就抛（该租户 503），永远不借别的栈的文件。先开它：最便宜、也最可能失败，失败时还没有别的句柄要收
    const graph = new GraphDb(resolve(dataDir, "graph.db"));
    graph.open();

    const sessionBuffer = new FileSessionBuffer(resolve(dataDir, "sessions"));
    const embeddings = new EmbeddingService();
    try {
      await sessionBuffer.initialize();
      await embeddings.connect({ dir: resolve(dataDir, "lancedb"), table: config.storage.vector.table }, config.embedding);
    } catch (err) {
      // 巡检每一轮都会重试建栈 —— 半途失败不能把图句柄留在那里
      graph.close();
      throw err;
    }
    embeddings.setIntelligence(intelligence);
    const fragments = new SqliteFragmentGraph(graph);
    const events = new SqliteEventGraph(graph);
    const concepts = new SqliteConceptGraph(graph);
    const recall = new RecallService(embeddings, fragments, events, concepts, config.storage.recall);
    const anchor = new AnchorService(concepts);
    // 2026-10-23 · 画像块；旧库（有 L3 概念、没画像）在这里一次性转成首版，不丢
    const profiles = new ProfileStore(graph);
    migrateProfilesFromConcepts(graph, profiles);
    const distiller = new Distiller(
      intelligence,
      sessionBuffer,
      fragments,
      events,
      concepts,
      embeddings,
      {
        idleMinutes: config.storage.distill.idle_minutes,
        afterMidnight: config.storage.distill.after_midnight,
        timezone: config.cron?.timezone,
        l0ThresholdLines: config.storage.memory_service?.l0_threshold_lines ?? 0,
      },
      dataDir,
    );
    // 租户栈不起 worker 线程（worker 只会按根配置的路径连库）——在进程内蒸馏，模型调用本就是 I/O 等待
    if (extractor) distiller.setExtractor(extractor);
    distiller.setProfileStore(profiles);
    if (profileRethinker) distiller.setProfileRethinker(profileRethinker);
    distiller.setStoreCheck(() => graph.stale());
    if (quota) distiller.setBudget(quota.distillBudget(tenant, (key) => seatFragmentCount({ graph }, extractUserId(key))));
    distiller.setOnDistilled((ids) => {
      for (const id of ids) anchor.invalidate(id);
    });
    distiller.start();

    const stack: TenantStack = { tenant, dataDir, sessionBuffer, graph, embeddings, fragments, events, concepts, recall, anchor, profiles, distiller };
    this.stacks.set(tenant, stack);
    log.info({ tenant, dataDir, graph: graph.file }, "tenant memory stack ready");
    return stack;
  }

  /** 关停全部租户栈（主站那一栈由 index.ts 自己收）。 */
  async shutdown(): Promise<void> {
    this.stopWatch();
    await Promise.all([...this.evicting.values()].map((p) => p.catch(() => {})));
    for (const [tenant, stack] of this.stacks) {
      if (tenant === MAIN_TENANT) continue;
      stack.distiller.stop();
      await stack.embeddings.disconnect().catch(() => {});
      stack.graph.close();
    }
  }
}
