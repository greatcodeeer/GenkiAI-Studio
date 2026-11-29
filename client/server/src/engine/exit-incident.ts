/**
 * T150 · 引擎子进程「非我方杀法」退出的**归因现场**。
 *
 * 事故形态（2026-08-22T02:25:05–07Z）：四个引擎 CLI 在 2 秒内被外部杀死（3×SIGKILL、
 * 1×`code:143`），三个 Auto-Run item 判 failed，约 79 分钟引擎时间作废 —— 而 `CLI closed`
 * 那行打的字段全是「这一轮怎么结束的」（code/signal/killedBy/sessionId），没有一个描述
 * 「这个进程本身」。于是只读日志答不出「在位多久 / 是不是同一批 / 现场如何」。
 *
 * 本模块提供三件事，全部是**进程内**取值 —— 不 spawn `ps`、不问 `pm2 jlist`、不读系统审计日志
 * （那正是本项要消灭的形状：归因的答案必须在日志行里，而不是事后回头去别处查）。
 */
import { constants, freemem, loadavg, totalmem } from "node:os";

/** 同一次外部事件里，多个子进程的死亡时刻会挨得很近（实测那次跨度 1.56s）。
 *  滚动窗：与**上一条**非我方退出相隔在窗内就算同一批。取 5s —— 比实测跨度宽三倍，
 *  又远小于两次独立事故之间的间隔。 */
export const EXIT_INCIDENT_WINDOW_MS = 5_000;

let incidentSeq = 0;
let currentIncident: string | null = null;
let lastExitAt = 0;
let nthInIncident = 0;

/**
 * 领一个**批次标识**。同一批被杀的多条 `CLI closed` 拿到**同一个** `incident` 值，
 * 隔了窗口的下一次事件拿到**不同**值 —— 判定「是不是同一批」因此是读一个字段，
 * 而不是拿两条行的时间戳相减（后者正是本项要消灭的读法）。
 *
 * 带上 `process.pid`：日志跨进程重启拼 24h 时，两个 studio 进程的批次号不会撞在一起。
 */
export function noteUnattributedExit(now = Date.now()): { incident: string; nth: number } {
  if (currentIncident === null || now - lastExitAt > EXIT_INCIDENT_WINDOW_MS) {
    incidentSeq += 1;
    currentIncident = `x${process.pid.toString(36)}-${incidentSeq}`;
    nthInIncident = 0;
  }
  lastExitAt = now;
  nthInIncident += 1;
  return { incident: currentIncident, nth: nthInIncident };
}

/** 冒烟注入缝：批次状态是模块级的，跨场景必须能清干净。 */
export function resetExitIncidentsForTest(): void {
  incidentSeq = 0;
  currentIncident = null;
  lastExitAt = 0;
  nthInIncident = 0;
}

/**
 * 号 → 名的反查表**运行时生成**，不写死（review#1 F3）：信号号是**平台相关**的 ——
 * 本机 Darwin 实测 `SIGSYS=12 / SIGUSR2=31`，而 Linux 上正好相反（`SIGSYS=31 / SIGUSR2=12`）。
 * 写死一张表等于在另一半平台上把名字认错，而 macOS 宿主与 Linux 租户机我们两边都跑。
 * 同号别名（如 `SIGIOT` = `SIGABRT` = 6）取**先出现**的那个，即 Node 列的规范名。
 */
const SIGNAL_BY_NUMBER: Readonly<Record<number, string>> = (() => {
  const rev: Record<number, string> = {};
  for (const [name, num] of Object.entries(constants.signals)) {
    if (typeof num === "number" && !(num in rev)) rev[num] = name;
  }
  return rev;
})();

/**
 * 「是否收到过信号」—— 两种形态都要认得出：
 *  - Node 直接报 `signal`（那次事故里的三条 SIGKILL）；
 *  - 子进程自己把信号翻译成 **128+n 的退出码**再退（那次的 `code:143` = 128+15 = SIGTERM）。
 * 后者以前只是一个裸数字，读日志的人得自带 128+n 这条常识才看得懂；现在行内自解释。
 */
export function signalOfExit(code: number | null, signal: NodeJS.Signals | string | null): { signalled: boolean; signalName: string | null } {
  if (signal) return { signalled: true, signalName: String(signal) };
  // 上界 192 = 128+64，覆盖到 Linux 的 SIGRTMAX（macOS 最大 31）。
  if (typeof code === "number" && code > 128 && code <= 192) {
    const n = code - 128;
    return { signalled: true, signalName: SIGNAL_BY_NUMBER[n] ?? `SIG${n}` };
  }
  return { signalled: false, signalName: null };
}

/**
 * 死亡瞬间的宿主现场。全部是**进程内**读数（`process.memoryUsage.rss()` / `os.*`），
 * 没有子进程、没有系统调用之外的 IO —— 但仍然**只在非我方杀法那条路**上取
 * （正常收尾每轮都多取一次就是白白的稳态噪音，是本项的负边界之一）。
 */
export function hostSnapshot(): { rssMb: number; hostFreeMb: number; hostTotalMb: number; load1: number } {
  return {
    rssMb: Math.round(process.memoryUsage.rss() / 1_048_576),
    hostFreeMb: Math.round(freemem() / 1_048_576),
    hostTotalMb: Math.round(totalmem() / 1_048_576),
    load1: Number((loadavg()[0] ?? 0).toFixed(2)),
  };
}
