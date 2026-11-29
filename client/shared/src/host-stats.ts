/**
 * 主机读数（T285，2026-10-06）：CPU / 内存 / 硬盘占用。ops.rsi.am 每张主机卡片上的那一行。
 *
 * 读数由各服务自己采（采样器在 server / agent / relay 各一份手抄，`host-stats-smoke` 对拍）：母舰与各 Space 的 Studio、
 * 工作机的接入端（`machine.stats`，PROTOCOL §4.8）、relay。记忆服务与槽位同住控制机，没有自己的采样器。这里只有形状与校验 —— 本包不碰 node:*（web 也用它）。
 * 收到的读数一律先过 `hostStatsOf`：坏形状整份丢弃（null），不显示编出来的数字。relay 与 ops Worker 各有一份同样的校验（同一段对拍）。
 */

// ── host-stats 校验对拍区 开始（shared / relay / ops 三份逐字一致）──
export interface HostDisk {
  /** 挂载点（采样时给的路径；同一设备只报第一个） */
  mount: string;
  /** df 的口径：已用 = 总块 − 空闲块；可用于报告的总量 = 已用 + 普通用户可用（不含 root 保留块） */
  usedGb: number;
  totalGb: number;
}

export interface HostStats {
  /** 采样时刻（epoch ms） */
  at: number;
  /** 两次采样之间的 CPU 忙碌占比 0–100；只采过一次 ⇒ null */
  cpuPct: number | null;
  cpus: number;
  memUsedMb: number;
  memTotalMb: number;
  /** 第一项是根盘；最多 HOST_DISKS_MAX 项 */
  disks: HostDisk[];
}

export const HOST_DISKS_MAX = 4;
const hsNum = (v: unknown, min: number, max: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null);
const hsRound = (v: number, d: number): number => Math.round(v * 10 ** d) / 10 ** d;
/** 读数的形状校验 + 归一（四舍五入）。任何一格不对 ⇒ null（整份丢，不拼半份）。 */
export function hostStatsOf(raw: unknown): HostStats | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const at = hsNum(r["at"], 1, 1e15);
  const cpus = hsNum(r["cpus"], 1, 4096);
  const memTotalMb = hsNum(r["memTotalMb"], 1, 1e9);
  const memUsedMb = memTotalMb === null ? null : hsNum(r["memUsedMb"], 0, memTotalMb);
  const cpuPct = r["cpuPct"] === null ? null : hsNum(r["cpuPct"], 0, 100);
  if (at === null || cpus === null || memTotalMb === null || memUsedMb === null || (cpuPct === null && r["cpuPct"] !== null)) return null;
  const rawDisks = r["disks"];
  if (!Array.isArray(rawDisks) || rawDisks.length > HOST_DISKS_MAX) return null;
  const disks: HostDisk[] = [];
  for (const d of rawDisks) {
    if (!d || typeof d !== "object") return null;
    const x = d as Record<string, unknown>;
    const mount = typeof x["mount"] === "string" && x["mount"].startsWith("/") && x["mount"].length <= 200 ? x["mount"] : null;
    const totalGb = hsNum(x["totalGb"], 0.001, 1e9);
    const usedGb = totalGb === null ? null : hsNum(x["usedGb"], 0, totalGb);
    if (mount === null || totalGb === null || usedGb === null) return null;
    disks.push({ mount, usedGb: hsRound(usedGb, 1), totalGb: hsRound(totalGb, 1) });
  }
  return { at: Math.floor(at), cpuPct: cpuPct === null ? null : hsRound(cpuPct, 1), cpus: Math.floor(cpus), memUsedMb: Math.round(memUsedMb), memTotalMb: Math.round(memTotalMb), disks };
}
// ── host-stats 校验对拍区 结束 ──
