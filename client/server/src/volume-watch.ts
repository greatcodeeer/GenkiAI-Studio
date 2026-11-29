/**
 * 2026-09-26 · 数据卷满盘的边沿告警（`VolumeFullWatcher`）。
 *
 * 每个 Space 一块独占数据卷（research/ebs-per-space-volume-onepass-2026-09-26.md）：卷大小就是硬上限 —— 写满了 Studio 自己的库
 * （本地盘）还活着，但项目 / Assistant 文件 / 备份保险库全部写不进去。run-gate 的配额判据读的是夜间 cron 的采样、只拦新 run；
 * 这里每 10 分钟 statfs 一次挂载点，用量 ≥ 95% 跨边沿推一次给 Space 管理者（Status → control 那一侧），回落到 90% 以下重置。
 * 与 BackupOverdueWatcher 同款纪律：投出去了才吃掉边沿；持续满盘不重复刷（T138 那次每分钟刷 WARN 是同一族教训）。
 */
import { stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { createLogger } from "./log.js";

const log = createLogger("volume-full");

export const VOLUME_FULL_PCT = 95;
export const VOLUME_CLEAR_PCT = 90;

export interface VolumeUsage {
  /** df 的 Use% 口径：used / (used + avail)，一位小数 */
  usedPct: number;
  totalGb: number;
  freeGb: number;
}

/** statfs 一次；路径不在 / 不是文件系统 ⇒ null（不编数字）。 */
export async function volumeUsage(path: string): Promise<VolumeUsage | null> {
  try {
    const st = await statfs(path);
    const bsize = Number(st.bsize);
    const total = Number(st.blocks) * bsize;
    const avail = Number(st.bavail) * bsize;
    const used = total - Number(st.bfree) * bsize;
    if (!(total > 0) || !(used + avail > 0)) return null;
    return { usedPct: Math.round((used / (used + avail)) * 1000) / 10, totalGb: Math.round(total / 1e8) / 10, freeGb: Math.round(avail / 1e8) / 10 };
  } catch {
    return null;
  }
}

/**
 * audit @ 0bb0b4c6 · 只对**真是挂载点**的路径给数字：目录在、卷没 attach 上时 statfs 给的是根盘的数字（会把"根盘满"当"数据卷满"
 * 推给管理者，或反过来把空根盘当数据卷没事）。判据 = 路径与父目录 st_dev 不同（根目录 "/" 恒为挂载点）。不是挂载点 ⇒ null，与
 * "路径不在"同一口径：这里不猜。
 */
const warnedNotMounted = new Set<string>();

export async function mountedVolumeUsage(path: string): Promise<VolumeUsage | null> {
  try {
    const parent = dirname(path);
    if (parent !== path) {
      const [self, up] = await Promise.all([stat(path), stat(parent)]);
      if (self.dev === up.dev) {
        // audit @ a21b35b5 · 静默的 null 等于"满盘告警整条失效"没人知道 ⇒ 每个路径说一次（watcher 10 分钟一查，持续没挂上不刷）
        if (!warnedNotMounted.has(path)) {
          warnedNotMounted.add(path);
          log.warn("path exists but is not a mount point — volume usage not reported (data volume not attached?)", { path });
        }
        return null;
      }
    }
  } catch {
    return null;
  }
  warnedNotMounted.delete(path); // 挂上了 ⇒ 重置，之后再掉会重新说一次
  return volumeUsage(path);
}

export interface VolumeFullDeps {
  /** 数据卷挂载点（studio.env GENKIAI_TENANT_ROOT）；母舰 / 开发态没有 ⇒ 不建 watcher */
  path: string;
  /** 既有的「推给 Space 管理者」出口（owner-notify），不新开第二条推送路 */
  notify: (body: string) => { ok: boolean; recipients: number };
  /** 注入缝：冒烟给假 statfs */
  usage?: (path: string) => Promise<VolumeUsage | null>;
  intervalMs?: number;
  fullPct?: number;
  clearPct?: number;
}

export class VolumeFullWatcher {
  private wasFull = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private deps: VolumeFullDeps) {}

  start(): void {
    const ms = this.deps.intervalMs ?? 10 * 60_000;
    this.timer = setInterval(() => void this.check(), ms);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一次评估。返回这一次有没有真的推出去（冒烟按它计数）。 */
  async check(): Promise<boolean> {
    const u = await (this.deps.usage ?? mountedVolumeUsage)(this.deps.path);
    if (!u) return false; // 挂载点不在 / 目录在但没挂上（卷没 attach / 母舰）：run-gate 与备份各自会说，这里不猜
    const full = this.deps.fullPct ?? VOLUME_FULL_PCT;
    const clear = this.deps.clearPct ?? VOLUME_CLEAR_PCT;
    if (u.usedPct < clear) {
      this.wasFull = false; // 回落到清除线以下 ⇒ 重置，下次再满会重新推
      return false;
    }
    if (u.usedPct < full || this.wasFull) return false; // 迟滞带内 / 持续满盘不重复刷
    const r = this.deps.notify(
      `Data volume is ${u.usedPct}% full (${u.freeGb} GB free of ${u.totalGb} GB). Projects, Assistant files and backups stop writing when it fills — free space or upgrade the plan for a larger volume.`,
    );
    // 投出去了才吃掉这条边沿（owner 出口有合法的失败态 no_owner：管理者还没登录过本 space）
    if (!r.ok || r.recipients === 0) {
      log.warn("volume full alert not delivered; edge kept for the next check", { ...u, ok: r.ok, recipients: r.recipients });
      return false;
    }
    this.wasFull = true;
    log.warn("volume full notified", { ...u, recipients: r.recipients });
    return true;
  }
}
