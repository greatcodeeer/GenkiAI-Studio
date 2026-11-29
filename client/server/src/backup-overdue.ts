/**
 * 备份超时的边沿告警（`BackupOverdueWatcher`）。
 *
 * 2026-09-24 起本文件只剩这一件事：它从前住在 T158 的 Space Config 模块（多平台绑定 + 备份查看），
 * 那一整套 Space 级平台绑定（GitHub / AWS / GCP / Cloudflare / Claude / Codex 的注册表、席位凭据投递、
 * 它的整族路由与两端的 Space configuration 面）已按 Ethan 当日拍板整体删除 —— 机器级凭据改住项目 /
 * 共享域（随后按项目分 uid 隔离）。备份本身**照旧**：备份 cron 继续跑、清单接口继续在（`/api/backup/*`），
 * 只是没有页面了；超时提醒仍经这里推给 Space 管理者。
 *
 * 超时只在**跨越阈值**那一下推一次。持续 overdue 期间不重复刷、恢复之后重置，再次跨越才再推。
 * T138 那次「零接收端每分钟刷 WARN」是同一族的教训 —— 一条按周期重复的告警会被人学会忽略。
 */
import type { BackupManifest } from "@genkiai-studio/shared/types";
import { createLogger } from "./log.js";

const log = createLogger("backup-overdue");

export interface BackupOverdueDeps {
  manifest: () => Promise<BackupManifest | null>;
  /** 既有的「推给 Space 管理者」出口（owner-notify），不新开第二条推送路 */
  notify: (body: string) => { ok: boolean; recipients: number };
  intervalMs?: number;
  now?: () => number;
}

export class BackupOverdueWatcher {
  private wasOverdue = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private deps: BackupOverdueDeps) {}

  start(): void {
    const ms = this.deps.intervalMs ?? 30 * 60_000;
    this.timer = setInterval(() => void this.check(), ms);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一次评估。返回这一次有没有真的推出去（冒烟按它计数）。 */
  async check(): Promise<boolean> {
    let m: BackupManifest | null;
    try {
      m = await this.deps.manifest();
    } catch (err) {
      log.warn("overdue check failed", { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
    if (!m) return false; // 这台机没有备份层（母舰/开发态）
    if (!m.overdue) {
      this.wasOverdue = false; // 恢复 ⇒ 重置，下次再超时会重新推
      return false;
    }
    if (this.wasOverdue) return false; // 持续超时不重复刷
    const last = m.lastSuccessAt ? new Date(m.lastSuccessAt).toISOString() : "never";
    // 2026-09-24 · 从前句尾还有一句「Open Space Config to run one now」—— 那个页面已删，手动触发一班快照是
    // 运维动作（`POST /api/backup/run`，owner-only），推送里不再指向一个不存在的入口。
    const r = this.deps.notify(`Backup is overdue — last successful snapshot: ${last}.`);
    // review#1 F4 · **投出去了才吃掉这条边沿**。owner 出口有合法的失败态（`no_owner`：指定的
    // 创作者还没登录过本 space），先置 `wasOverdue = true` 再推，等于第一次没人收就把整段超时期
    // 的告警永久消音 —— 之后管理者登录了也不会再收到。没投中就留着边沿，下次检测再试。
    if (!r.ok || r.recipients === 0) {
      log.warn("backup overdue alert not delivered; edge kept for the next check", { lastSuccessAt: m.lastSuccessAt, ok: r.ok, recipients: r.recipients });
      return false;
    }
    this.wasOverdue = true;
    log.warn("backup overdue notified", { lastSuccessAt: m.lastSuccessAt, recipients: r.recipients });
    return true;
  }
}
