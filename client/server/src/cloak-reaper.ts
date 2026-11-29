/**
 * 控制面的 cloak 回收器（3-5，拆分形态）：工作机上不再有 `genkiai-cloak-reaper` 单元（那是旧形态 / 母舰主机上的平台进程，随 6 阶段迁移退役），
 * 孤儿 Chrome 由 Studio 收 —— 存档目录在控制面；网关的权威在线表与保留声明 3-6 起在工作机上的接入端（网关听在那里），经 `cloak.online` 帧取；
 * 容器只经接入端的 `cloak` 隧道（PROTOCOL §4.4 早就把回收器列为隧道的用户）。
 *
 * - **判据只有一份**：每个 seed 收不收问 skills/cloak-browser/cloak-reaper.mjs 的 `seedDecision`、收之前存不存档问它的 `reapSavePlan`、保留问 keep-store.mjs 的 `isKept`、
 *   轮询间隔与宽限读同一对 `CLOAK_REAP_INTERVAL_MS` / `CLOAK_REAP_GRACE_MS`（那边导出的 `INTERVAL_MS` / `GRACE_MS`）；从**发布树**取（洞 3）。
 *   「在用」= 网关在线表（与主机上的回收器开着隔离时同一个信号），不读可伪造的 /tmp 租约。
 * - **收之前存一次登录态是平台调用**：进程内调 `reapBrowser`（cloak-browser-state.ts），不经 `/internal/browser-state`、不带席位 token、
 *   不经 cb 桥 —— 2-1 的规矩「没有席位 token 的 save 只给平台」在这里由构造保证，不加例外。
 * - 只在工作机是另一台机器时跑（`active`，studio.ts 给 `workMachineRemote()`）：同机形态主机上有回收器单元，两个一起收会互相抢。
 * - tick 串行（上一拍没完就跳过这一拍）；容器状态页取不到 ⇒ 这一拍不收（与主机回收器同一条保守规矩）。
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cloakStatus } from "./cloak-upstream.js";
import { lastAgentBrowserActivity, reapBrowser, type CloakStateEnv } from "./cloak-browser-state.js";
import { createLogger } from "./log.js";

const log = createLogger("cloak-reaper");

type SeedVerdict = "base" | "active" | "kept" | "leased" | "idle" | "start-clock" | "waiting" | "reap";
interface ReaperModule {
  seedDecision(i: { seed: string; connections: number; kept: boolean; hasLease: boolean; idleSinceMs: number | null; now: number; graceMs: number; lastActivityMs: number | null }): SeedVerdict;
  createActivityTracker(): ActivityTracker;
  idleReleaseFields(i: { seed: string; lastActivityMs: number; now: number; saveState: boolean }): { kind: "lv" | "other"; idleMs: number; saved: boolean };
  INTERVAL_MS: number;
  GRACE_MS: number;
  reapSavePlan(i: { seed: string; failed: number }): { saveState: boolean; skipsSave: boolean };
}
/** skills/cloak-browser/cloak-reaper.mjs `createActivityTracker`：两个回收器同一份「最后活动」。 */
interface ActivityTracker {
  observe(seed: string, i: { inUse: boolean; now: number }): void;
  lastActivity(seed: string, facts?: { leaseMtimeMs?: number | null; agentActivityMs?: number | null }): number | null;
  forget(seed: string): void;
  retain(present: ReadonlySet<string>): void;
  readonly size: number;
}
interface KeepStoreModule {
  isKept(map: Record<string, number>, seed: string, now?: number): boolean;
}

export interface OnlineTable {
  seeds: ReadonlySet<string>;
  keeps: Record<string, number>;
}

export interface CloakReaperDeps {
  env: CloakStateEnv;
  /** 此刻该不该由控制面收（拆分形态）。 */
  active: () => boolean;
  /** 网关的权威在线表与保留声明（3-6：网关在工作机上，经 `cloak.online` 取 —— cloak-gateway.ts `cloakOnline`）；没有 ⇒ 空（只剩容器报的连接数）。 */
  online: () => OnlineTable | Promise<OnlineTable>;
  /** 冒烟注入：替换收一只浏览器的动作 / 时钟 / 宽限。 */
  reap?: (seed: string, opts: { saveState: boolean }) => Promise<void>;
  now?: () => number;
  graceMs?: number;
  /** 冒烟注入：这只浏览器最近一次 agent 活动（缺省 cloak-browser-state.ts `lastAgentBrowserActivity`）。 */
  agentActivity?: (seed: string) => number | null;
}

export class CloakReaper {
  /** seed → 第一次见它空闲且不受保护的时刻（见 cloak-reaper.mjs 的 idleSince：只在连续空闲时走表）。 */
  private readonly idleSince = new Map<string, number>();
  /** seed → 带存档收失败了几次（cloak-reaper.mjs 的 saveFailures 同一条：到 SAVE_ATTEMPTS 就不存档直接关，孤儿不因存档一直失败而永远占池）。 */
  private readonly saveFailures = new Map<string, number>();
  /** 2 小时规则的活动事实（第一次见到 / 最后一次见它在用；cloak-reaper.mjs `createActivityTracker`，只装状态页上在的 seed）。 */
  private activity: ActivityTracker | null = null;
  private ticking = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private modules: Promise<{ reaper: ReaperModule; keep: KeepStoreModule }> | null = null;

  constructor(private readonly deps: CloakReaperDeps) {}

  private load(): Promise<{ reaper: ReaperModule; keep: KeepStoreModule }> {
    const dir = resolve(this.deps.env.skillsDir, "cloak-browser");
    this.modules ??= Promise.all([
      import(pathToFileURL(resolve(dir, "cloak-reaper.mjs")).href) as Promise<ReaperModule>,
      import(pathToFileURL(resolve(dir, "keep-store.mjs")).href) as Promise<KeepStoreModule>,
    ]).then(([reaper, keep]) => ({ reaper, keep }));
    return this.modules;
  }

  async start(): Promise<void> {
    const { reaper } = await this.load();
    this.timer = setInterval(() => void this.tick(), reaper.INTERVAL_MS);
    this.timer.unref();
    // debug：每个 Studio 都挂一只（同机形态下它每拍都不跑），不往启动期的默认通道添一行
    log.debug("control-plane cloak reaper armed (runs only while the work machine is remote)", { intervalMs: reaper.INTERVAL_MS, graceMs: this.deps.graceMs ?? reaper.GRACE_MS });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一拍：返回这一拍收掉的 seed（冒烟看它）；不该跑 / 上一拍没完 / 状态页取不到 ⇒ 空。 */
  async tick(): Promise<string[]> {
    if (this.ticking || !this.deps.active()) return [];
    this.ticking = true;
    try {
      return await this.tickOnce();
    } catch (err) {
      log.warn("cloak reaper tick failed", { err: err instanceof Error ? err.message : String(err) });
      return [];
    } finally {
      this.ticking = false;
    }
  }

  private async tickOnce(): Promise<string[]> {
    const { reaper, keep } = await this.load();
    let processes: Record<string, { connections?: number } | undefined>;
    try {
      processes = (await cloakStatus(this.deps.env.upstream)).processes ?? {};
    } catch (err) {
      log.warn("cloak reaper: backend status unreachable — skipping this tick (conservative)", { err: err instanceof Error ? err.message : String(err) });
      return [];
    }
    const now = (this.deps.now ?? Date.now)();
    const activity = (this.activity ??= reaper.createActivityTracker());
    const graceMs = this.deps.graceMs ?? reaper.GRACE_MS;
    const { seeds: online, keeps } = await this.deps.online();
    const seen = new Set<string>();
    const reaped: string[] = [];
    for (const [seed, p] of Object.entries(processes)) {
      if (seed === "__default__") continue;
      seen.add(seed);
      const connections = p?.connections || 0;
      activity.observe(seed, { inUse: connections > 0 || online.has(seed), now });
      // 这里没有租约文件；同进程里 Studio 记着 agent 最近一次成功存取这只浏览器的时刻（cloak-browser-state.ts），也算活动
      const lastActivityMs = activity.lastActivity(seed, { agentActivityMs: (this.deps.agentActivity ?? lastAgentBrowserActivity)(seed) });
      const verdict = reaper.seedDecision({
        seed,
        connections,
        kept: keep.isKept(keeps, seed, now),
        hasLease: online.has(seed),
        idleSinceMs: this.idleSince.get(seed) ?? null,
        now,
        graceMs,
        lastActivityMs,
      });
      if (verdict === "idle") {
        // 2 小时规则（cloak-reaper.mjs IDLE_RELEASE_MS）：保留声明 / 在线表撑着、却已经 2 小时没有活动 ⇒ 不等宽限，按同一条存档规矩收。
        // 保留声明在工作机上的网关那张表里，这里够不着；lv-* 的保留本来就不再保护它，别的 id 的保留不会走到这里。
        const failed = this.saveFailures.get(seed) ?? 0;
        const { saveState } = reaper.reapSavePlan({ seed, failed });
        try {
          await (this.deps.reap ?? ((s, o) => reapBrowser(this.deps.env, s, o)))(seed, { saveState });
          log.info("released a cloud browser after 2 hours without activity", { seed, ...reaper.idleReleaseFields({ seed, lastActivityMs: lastActivityMs ?? now, now, saveState }) });
          this.idleSince.delete(seed);
          this.saveFailures.delete(seed);
          activity.forget(seed);
          reaped.push(seed);
        } catch (err) {
          this.saveFailures.set(seed, failed + 1);
          log.warn("cloak reaper: reap failed", { seed, attempt: failed + 1, withSave: saveState, err: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      if (verdict === "active" || verdict === "kept" || verdict === "leased" || verdict === "base") {
        this.idleSince.delete(seed);
        this.saveFailures.delete(seed);
      } else if (verdict === "start-clock") this.idleSince.set(seed, now);
      else if (verdict === "reap") {
        const failed = this.saveFailures.get(seed) ?? 0;
        const { saveState, skipsSave } = reaper.reapSavePlan({ seed, failed });
        try {
          await (this.deps.reap ?? ((s, o) => reapBrowser(this.deps.env, s, o)))(seed, { saveState });
          if (skipsSave) log.warn("reaped an orphaned cloak browser WITHOUT saving its state (every save attempt failed)", { seed, attempts: failed });
          else log.info("reaped an orphaned cloak browser", { seed, idleMs: now - (this.idleSince.get(seed) ?? now) });
          this.idleSince.delete(seed);
          this.saveFailures.delete(seed);
          reaped.push(seed);
        } catch (err) {
          this.saveFailures.set(seed, failed + 1);
          log.warn("cloak reaper: reap failed", { seed, attempt: failed + 1, withSave: saveState, err: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    for (const seed of [...this.idleSince.keys()]) if (!seen.has(seed)) this.idleSince.delete(seed);
    for (const seed of [...this.saveFailures.keys()]) if (!seen.has(seed)) this.saveFailures.delete(seed);
    activity.retain(seen);
    return reaped;
  }
}
