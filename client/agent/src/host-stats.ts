/**
 * 工作机读数采样器（T285）：CPU / 内存 / 硬盘占用。每 60 秒采一次，采完由 `MachineChannel` 推一帧 `machine.stats`（PROTOCOL §4.8）给槽位，
 * 槽位随 status 帧 `worker` 上 relay（`/admin/tenants` 行的 `workerHost`），ops.rsi.am 的 Space 卡片显示。工作机没有实例角色（THREAT-MODEL S10），读数只走这条链。
 * 下面的采样对拍区与 server / relay 逐字一致（`client/server/scripts/host-stats-smoke.mjs` 对拍）；本包对 shared 只许 import 三个子路径，故手抄。
 */
// ── host-stats 采样对拍区 开始（server / agent / relay 三份逐字一致）──
import { readFileSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";

export interface HostSampleDisk {
  mount: string;
  usedGb: number;
  totalGb: number;
}
/** 与 shared `HostStats` 同形（各包手抄，结构类型相通） */
export interface HostSample {
  at: number;
  cpuPct: number | null;
  cpus: number;
  memUsedMb: number;
  memTotalMb: number;
  disks: HostSampleDisk[];
}

const SAMPLE_DISKS_MAX = 4;
/** 每台主机每 60 秒采一次、采完就上传（`onSample`）：页面只读最近一份，不向主机下发命令去取 */
export const SAMPLE_EVERY_MS = 60_000;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const round1 = (v: number): number => Math.round(v * 10) / 10;

function cpuTicks(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const c of cpus()) {
    const t = c.times;
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    total += all;
    busy += all - t.idle;
  }
  return { busy, total };
}

/** 可用内存。Linux 读 MemAvailable（`process.availableMemory()` 在 Linux 上按 cgroup 上限算，不是整机）；macOS 用 `process.availableMemory()`（`os.freemem()` 不含可回收页） */
function availableBytes(): number {
  if (process.platform === "linux") {
    try {
      const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
      if (m) return Number(m[1]) * 1024;
    } catch {
      /* 读不到 ⇒ 退回 freemem */
    }
    return freemem();
  }
  const a = process.availableMemory();
  return Number.isFinite(a) && a > 0 ? a : freemem();
}

/** df 的口径：已用 = 总块 − 空闲块，百分比的分母 = 已用 + 普通用户可用（root 保留块不算） */
async function diskOf(path: string): Promise<{ dev: number; disk: HostSampleDisk } | null> {
  try {
    const [st, fs] = await Promise.all([stat(path), statfs(path)]);
    const used = (fs.blocks - fs.bfree) * fs.bsize;
    const total = used + fs.bavail * fs.bsize;
    if (!(total > 0)) return null;
    return { dev: st.dev, disk: { mount: path, usedGb: round1(used / GB), totalGb: round1(total / GB) } };
  } catch {
    return null;
  }
}

/**
 * 后台每 everyMs 采一次（定时器 unref，不拖住进程退出）；`latest()` 同步取最近一份（还没采到 ⇒ null）。每采到一份调一次 `onSample`（上传）。
 * paths 依次 statfs，同一设备只报第一个（根盘写在最前面）；读不到的路径跳过。上一轮还没回来（盘挂住）⇒ 这一轮不叠，读数停在旧的时刻上。
 */
export class HostSampler {
  private last: HostSample | null = null;
  private prev: { busy: number; total: number } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;

  constructor(
    private readonly paths: readonly string[],
    private readonly onSample: ((s: HostSample) => void) | null = null,
    private readonly everyMs = SAMPLE_EVERY_MS,
  ) {}

  start(): this {
    if (this.timer) return this;
    this.prev = cpuTicks();
    this.first = setTimeout(() => void this.sample(), 1_000);
    this.first.unref();
    this.timer = setInterval(() => void this.sample(), this.everyMs);
    this.timer.unref();
    return this;
  }

  /** 两个定时器都清掉：接入端同进程换本体时旧本体要调它（新本体起它自己的一份）。 */
  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = null;
    this.timer = null;
  }

  latest(): HostSample | null {
    return this.last;
  }

  async sample(): Promise<HostSample | null> {
    if (this.inFlight) return this.last;
    this.inFlight = true;
    try {
      const now = cpuTicks();
      const prev = this.prev;
      this.prev = now;
      const dt = prev ? now.total - prev.total : 0;
      const cpuPct = prev && dt > 0 ? round1(Math.min(100, Math.max(0, ((now.busy - prev.busy) / dt) * 100))) : null;
      const memTotal = totalmem();
      const memUsed = Math.min(memTotal, Math.max(0, memTotal - availableBytes()));
      const seen = new Set<number>();
      const disks: HostSampleDisk[] = [];
      for (const p of this.paths) {
        if (disks.length >= SAMPLE_DISKS_MAX) break;
        const d = await diskOf(p);
        if (!d || seen.has(d.dev)) continue;
        seen.add(d.dev);
        disks.push(d.disk);
      }
      const s: HostSample = { at: Date.now(), cpuPct, cpus: Math.max(1, cpus().length), memUsedMb: Math.round(memUsed / MB), memTotalMb: Math.round(memTotal / MB), disks };
      this.last = s;
      try {
        this.onSample?.(s);
      } catch {
        /* 上传是尽力而为：这一份没送出去，下一轮照常采、照常送 */
      }
      return s;
    } finally {
      this.inFlight = false;
    }
  }
}
// ── host-stats 采样对拍区 结束 ──
