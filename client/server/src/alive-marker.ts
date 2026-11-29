/**
 * T224 · 进程生死的**落盘**账（Ethan 2026-09-05 拍板：周期心跳文件）。
 *
 * 病灶：Studio 的生命周期事实从前只活在日志行里（`gateway started` / `shutdown complete`），SIGBUS 一类致命信号
 * 不经任何 handler，下一次 boot 手里没有"上一个进程最后活到什么时候、有没有走完关停"这份事实 ⇒ 2h10m 盲区里
 * Studio 自己的日志一行都没有。这里把它落到 `<dataDir>/alive.json`：
 *  - 存活期间每 ALIVE_HEARTBEAT_MS 写一次 `lastAliveAt`（clean:false）；
 *  - 优雅关停在 `shutdown complete` 落行时标 `clean:true`；
 *  - boot 读到 **非 clean** 的上一份 ⇒ WARN `previous process died unclean {lastAliveAt, sinceMs, buildSha, pid,
 *    prevBootAt, prevUptimeMs, hostBootAt, hostRebooted?}`（T270：上一进程跑了多久、这台机器是不是中途重启过 ——
 *    hostBootAt 晚于上一份最后心跳 ⇒ 是整机掉电/重启把它带走的，不是 Studio 自己崩的）；
 *  - 入口 bootstrap 在真应用加载失败时只递增 `bootFailures`（连续启动失败次数；成功启动归零），不动 clean —— 启动失败
 *    不是"运行中的进程死了"，上一份 unclean 账要留给下一次成功 boot 来报。
 * 原子写（tmp + rename），读坏了按没有处理；只在进程内存 + 这一个文件，不跨进程、不落别处。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

/** 心跳粒度（rubric R1：≤30s）。测试可经 env 缩短（生产不设）。 */
export const ALIVE_HEARTBEAT_MS = Number(process.env["STUDIO_ALIVE_HEARTBEAT_MS"] ?? "") || 30_000;

export interface AliveMarker {
  pid: number;
  bootAt: number;
  lastAliveAt: number;
  sha: string | null;
  clean: boolean;
  /** 连续启动失败次数（bootstrap 递增，成功启动归零）。 */
  bootFailures: number;
}

export function aliveMarkerPath(dataDir: string): string {
  return join(dataDir, "alive.json");
}

export function readAliveMarker(dataDir: string): AliveMarker | null {
  try {
    const raw = JSON.parse(readFileSync(aliveMarkerPath(dataDir), "utf8")) as Partial<AliveMarker>;
    if (typeof raw.lastAliveAt !== "number" || typeof raw.pid !== "number") return null;
    return {
      pid: raw.pid,
      bootAt: typeof raw.bootAt === "number" ? raw.bootAt : raw.lastAliveAt,
      lastAliveAt: raw.lastAliveAt,
      sha: typeof raw.sha === "string" ? raw.sha : null,
      clean: raw.clean === true,
      bootFailures: typeof raw.bootFailures === "number" ? raw.bootFailures : 0,
    };
  } catch {
    return null;
  }
}

function writeAliveMarker(dataDir: string, m: AliveMarker): void {
  mkdirSync(dataDir, { recursive: true });
  const path = aliveMarkerPath(dataDir);
  writeFileSync(`${path}.tmp`, JSON.stringify(m));
  renameSync(`${path}.tmp`, path);
}

/** bootstrap 用：真应用加载失败 ⇒ 连续失败计数 +1（返回本次是第几次）；上一份的 clean/lastAliveAt 原样保留。 */
export function noteBootFailure(dataDir: string, now: number = Date.now()): number {
  const prev = readAliveMarker(dataDir);
  const m: AliveMarker = prev ?? { pid: 0, bootAt: now, lastAliveAt: now, sha: null, clean: true, bootFailures: 0 };
  m.bootFailures += 1;
  try {
    writeAliveMarker(dataDir, m);
  } catch {
    /* 写不成也不该挡住 boot failed 行 */
  }
  return m.bootFailures;
}

/** 本机开机时刻（ms epoch）。与 `sysctl kern.boottime` 同值，秒级精度够判"上一份心跳之后整机重启过没有"。 */
export function hostBootAt(): number {
  return Math.round(Date.now() - uptime() * 1000);
}

export interface AliveHandle {
  /** 优雅关停终局：标 clean（`shutdown complete` 落行时调）。 */
  markClean(): void;
  stop(): void;
}

/**
 * 真应用 boot 早期调：先报上一份账（非 clean ⇒ WARN），再接管标记并起心跳。
 * `log` 由调用方传入（main 的 logger ⇒ 行是 `(main)` scope）。
 */
export function startAliveMarker(opts: {
  dataDir: string;
  pid: number;
  sha: string | null;
  log: { warn: (msg: string, fields?: Record<string, unknown>) => void };
  now?: () => number;
  /** 冒烟注入；缺省读 os.uptime()。 */
  hostBootAt?: () => number;
  heartbeatMs?: number;
}): AliveHandle {
  const now = opts.now ?? Date.now;
  const heartbeatMs = opts.heartbeatMs ?? ALIVE_HEARTBEAT_MS;
  const bootAt = now();
  const prev = readAliveMarker(opts.dataDir);
  // grade#1 R1 · 非 clean 就报，**不看 pid**：上一份一定是别的进程写的（本进程还没写过），pid 相同只是 OS 复用了号码，
  // 那正是"死得不干净"最不该被吞掉的一种形态。
  if (prev && !prev.clean) {
    const hostBoot = (opts.hostBootAt ?? hostBootAt)();
    opts.log.warn("previous process died unclean", {
      lastAliveAt: prev.lastAliveAt,
      sinceMs: Math.max(0, bootAt - prev.lastAliveAt),
      buildSha: prev.sha,
      pid: prev.pid,
      prevBootAt: prev.bootAt,
      prevUptimeMs: Math.max(0, prev.lastAliveAt - prev.bootAt),
      hostBootAt: hostBoot,
      ...(hostBoot > prev.lastAliveAt ? { hostRebooted: true } : {}),
      ...(prev.bootFailures > 0 ? { bootFailures: prev.bootFailures } : {}),
    });
  }
  const m: AliveMarker = { pid: opts.pid, bootAt, lastAliveAt: bootAt, sha: opts.sha, clean: false, bootFailures: 0 };
  const write = (): void => {
    try {
      writeAliveMarker(opts.dataDir, m);
    } catch {
      /* 磁盘写不动不该拖垮进程；下一拍再试 */
    }
  };
  write();
  const timer = setInterval(() => {
    m.lastAliveAt = now();
    write();
  }, heartbeatMs);
  timer.unref();
  return {
    markClean() {
      clearInterval(timer);
      m.clean = true;
      m.lastAliveAt = now();
      write();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
