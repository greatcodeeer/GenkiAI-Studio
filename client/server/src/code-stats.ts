/**
 * 2026-10-12 · 代码与 token 统计的推送（genkiai-lineflow 并入主仓库）。2026-11-05 起首页不再显示这些数字。
 *
 * 数据由 cron 内建动作 `code-stats` 每天写一次（scripts/code-stats/collect.mjs → `CODE_STATS_FILE`）；这里开机后看一次、
 * 之后每 10 分钟看一次：文件内容（sha256）与上次推成功的那份不同 ⇒ 经 relay 管理口 `POST /admin/code-stats` 推整份
 * （relay 落盘，公开路径 `/welcome/code-stats.json`）。推失败下一轮再推；同一份内容的失败只报一次 INFO（T309），之后降 debug ——
 * relay 还没部署这条路由时（404）不至于每 10 分钟一行。失败之后第一次推成（不论 relay 那份变没变）恰一行 INFO `code stats push recovered`
 *（attempts / downMs / upstreamMs，同 badge sync recovered 的形状，T318）：从前恢复落 debug，失败那一行之后默认通道再也没有下文。
 * T318 · 有 deploy-relay 在跑（`relayAdmin.deployInFlight()`）时不推，每 DEFER_POLL_MS 看一次，跑完再推：开机首推固定在 gateway started 后 30 s，
 * 而 owner 习惯 Restart services 之后几秒就点 Deploy relay，它的 relay 重启段正好落在那一刻（10-16 / 10-17 三次 502 HTML 都是这一撞）。
 * 进门看一次，读完文件、临推之前再看一次（读文件那一段里起的 deploy 也躲得开）；推的那一发途中起了 deploy（`deployEpoch` 前后不等）⇒ 失败那一行标 `duringDeploy:true`。
 * 文件不在 / 读不出 ⇒ 什么都不做（采集还没跑过）。只在母舰起（studio.ts：有 relayAdmin、数据目录是生产那个）。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createLogger } from "./log.js";
import type { RelayAdmin } from "./relay-admin.js";

const log = createLogger("code-stats");

export const CODE_STATS_BOOT_DELAY_MS = 30_000;
export const CODE_STATS_INTERVAL_MS = 10 * 60_000;
/** T318 · deploy-relay 在跑时每这么久看一次它跑完没。 */
export const CODE_STATS_DEFER_POLL_MS = 5_000;

export interface CodeStatsPublisherDeps {
  file: string;
  /** `deployInFlight` / `deployEpoch`（T318）：不给 ⇒ 不等、失败行不标 duringDeploy（替身 / 冒烟）。 */
  relayAdmin: Pick<RelayAdmin, "pushCodeStats"> & Partial<Pick<RelayAdmin, "deployInFlight" | "deployEpoch">>;
  /** 测试注入 */
  bootDelayMs?: number;
  intervalMs?: number;
  deferPollMs?: number;
}

export class CodeStatsPublisher {
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  /** 上一次推成功的那份内容的摘要（相同就不再打网络） */
  private pushed: string | null = null;
  /** 已经报过问题的那份内容的摘要（不是 JSON 的 WARN、推送失败的 INFO：同一份内容只报一次） */
  private warned: string | null = null;
  /** T318 · 这一段失败从什么时候起、推了几次（成功一次就清，打 recovered 用）。 */
  private down: { since: number; attempts: number } | null = null;
  /** T318 · deploy-relay 在跑时的复查定时器（至多一个）。 */
  private deferTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private deps: CodeStatsPublisherDeps) {}

  start(): void {
    const every = this.deps.intervalMs ?? CODE_STATS_INTERVAL_MS;
    this.timer = setTimeout(() => {
      void this.tick();
      this.timer = setInterval(() => void this.tick(), every);
      this.timer.unref();
    }, this.deps.bootDelayMs ?? CODE_STATS_BOOT_DELAY_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.deferTimer) clearTimeout(this.deferTimer);
    this.deferTimer = null;
  }

  /** 看一次文件，变了就推（同一时刻至多一发）。deploy-relay 在跑 ⇒ 这一发挪到它跑完（每 DEFER_POLL_MS 复查）。 */
  tick(): Promise<void> {
    if (this.stopped || this.deferIfDeploying()) return Promise.resolve();
    this.inflight ??= this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** deploy-relay 在跑 ⇒ 挂一个复查（至多一个），回 true。 */
  private deferIfDeploying(): boolean {
    if (!this.deps.relayAdmin.deployInFlight?.()) return false;
    if (!this.deferTimer) {
      log.debug("code stats push deferred: deploy-relay in flight");
      this.deferTimer = setTimeout(() => {
        this.deferTimer = null;
        void this.tick();
      }, this.deps.deferPollMs ?? CODE_STATS_DEFER_POLL_MS);
      this.deferTimer.unref();
    }
    return true;
  }

  private async run(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.deps.file, "utf8");
    } catch {
      return;
    }
    const hash = createHash("sha256").update(text).digest("hex");
    if (hash === this.pushed) return;
    let stats: unknown;
    try {
      stats = JSON.parse(text);
    } catch {
      if (this.warned !== hash) log.warn("code stats file is not JSON — not pushed", { file: this.deps.file });
      this.warned = hash;
      return;
    }
    // 读文件那一段里起了 deploy ⇒ 同样挪到它跑完；从这里到发出请求之间没有 await
    if (this.stopped || this.deferIfDeploying()) return;
    const epoch = this.deps.relayAdmin.deployEpoch?.();
    // pushCodeStats 自己把失败折成 detail；它要是抛了（程序错误）⇒ 只留错误类名，原文不进行
    const r = await this.deps.relayAdmin.pushCodeStats(stats).catch((err: unknown) => ({ ok: false, detail: `code stats push threw ${err instanceof Error ? err.name : typeof err}`, upstream: undefined }));
    if (r.ok) {
      this.pushed = hash;
      this.warned = null;
      // T318 · 这一段失败之后第一次推成：恰一行 INFO（不论 relay 那份变没变）—— 有始有终
      if (this.down) {
        log.info("code stats push recovered", { attempts: this.down.attempts + 1, downMs: Date.now() - this.down.since, ...(r.upstream ? { upstreamMs: r.upstream.ms } : {}), detail: r.detail });
        this.down = null;
        return;
      }
      // T309 · relay 那份没变（`changed:false`：去重哈希只在进程内存，每次重启后的第一推都是这一种）⇒ debug；真换了才 INFO。推送失败见下面（INFO 一次）
      const unchanged = "changed" in r && r.changed === false;
      log[unchanged ? "debug" : "info"]("code stats pushed", { detail: r.detail, ...(r.upstream ? { ms: r.upstream.ms } : {}) });
      return;
    }
    if (this.down) this.down.attempts += 1;
    else this.down = { since: Date.now(), attempts: 1 };
    const duringDeploy = this.deps.relayAdmin.deployInFlight?.() === true || (epoch !== undefined && this.deps.relayAdmin.deployEpoch?.() !== epoch);
    const fields = { detail: r.detail, ...(r.upstream ? { upstream: r.upstream } : {}), ...(duringDeploy ? { duringDeploy: true } : {}) };
    // T309 · 推送失败打 INFO（同一份内容第一次失败；之后每 10 min 的重试落 debug）—— 统计晚几分钟不需要人去 err 里看
    if (this.warned === hash) log.debug("code stats push failed again", fields);
    else log.info("code stats push failed — retrying every 10 min", fields);
    this.warned = hash;
  }
}
