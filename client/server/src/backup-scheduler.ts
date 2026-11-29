/**
 * 2026-10-30 自节点（Docker）· 进程内的备份班次：每 12 h 调一班 `backup.run("cron")`。
 *
 * 为什么在进程里：租户机 / 控制机的班次是主机 cron（genkiai-backup.sh / slot-backup.sh），容器里没有 cron；没有班次，
 * `BackupOverdueWatcher` 会一直推「备份逾期」（research/self-node-docker-plan-2026-10-30.md §1 备份行）。
 * 只在自节点形态构造（studio.ts：`cfg.nodeBackup`）。开机后先等 `bootDelayMs`（缺省 5 min：开机那一拍磁盘 / 席位都忙），
 * 之后按 `intervalMs`；一班在跑时到点不叠（`BackupService.run` 自己也只允许一班在途）。失败只记日志（run 里已经记），下一拍再来。
 */
import type { BackupService } from "./backup.js";
import { BACKUP_INTERVAL_MS } from "./backup.js";
import { createLogger } from "./log.js";

const log = createLogger("backup-scheduler");

export interface BackupSchedulerDeps {
  backup: Pick<BackupService, "run">;
  intervalMs?: number;
  bootDelayMs?: number;
}

export class BackupScheduler {
  private timer: NodeJS.Timeout | null = null;
  private boot: NodeJS.Timeout | null = null;
  private running = false;
  /** 最近一班的结果（管理页读数）。 */
  last: { at: number; ok: boolean; detail: string } | null = null;

  constructor(private readonly deps: BackupSchedulerDeps) {}

  start(): void {
    if (this.timer || this.boot) return;
    const interval = this.deps.intervalMs ?? BACKUP_INTERVAL_MS;
    const delay = this.deps.bootDelayMs ?? 5 * 60_000;
    this.boot = setTimeout(() => {
      this.boot = null;
      void this.tick();
      this.timer = setInterval(() => void this.tick(), interval);
      this.timer.unref();
    }, delay);
    this.boot.unref();
    log.info("backup scheduler armed", { intervalMs: interval, firstInMs: delay });
  }

  stop(): void {
    if (this.boot) clearTimeout(this.boot);
    if (this.timer) clearInterval(this.timer);
    this.boot = null;
    this.timer = null;
  }

  /** 一拍：在跑就跳过（不叠）。返回这一拍有没有真的起一班（冒烟按它计数）。 */
  async tick(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const r = await this.deps.backup.run("cron");
      this.last = { at: Date.now(), ok: r.ok, detail: r.detail };
      return true;
    } finally {
      this.running = false;
    }
  }
}
