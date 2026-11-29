/**
 * ffmpeg / ffprobe 的**唯一**解析处与**唯一**执行口（转写切片、声纹归一、口述转码共用）。
 *
 * 为什么要解析绝对路径：pm2 下的 PATH 未必含 `/opt/homebrew/bin`，裸名字会在真正用到时
 * 才炸，而那时已经在一场跑了几分钟的会议中间。启动时解析一次，调用点拿 `found` 给
 * 明确的错误，而不是在模块加载时把网关拖挂。
 * 5-2：从前导出一个通用的 `execFileAsync`（谁 import 谁就能在控制面起任意命令，exec-seam G1 只白名单了这个文件）；现在只导出 `runFfmpeg`
 * —— 命令钉死是 ffmpeg，输入是控制面的临时文件（录音经 units/control-copy.ts 拷来）。
 * 2026-10-08 · R8-CQ-1：ffmpeg / ffprobe 进程**全局限并发**（口述转码、会议切片、声纹归一共用一个闸）。从前每一段并发口述各起一个
 * ffmpeg，一个人连按几十段就能在控制面同时铺开几十个解码进程。上限缺省 `clamp(cpu/2, 2, 4)`，`GENKIAI_FFMPEG_MAX_CONCURRENT`（1..32）可覆盖；
 * 排队 FIFO，调用方可给 `queueTimeoutMs`：排不到 ⇒ 抛 `code: "FFMPEG_BUSY"`（口述那条用它当场回「稍后再试」，不无限等）。
 */
import { execFileSync, execFile } from "node:child_process";
import { cpus } from "node:os";
import { basename } from "node:path";
import { promisify } from "node:util";
import { createLogger } from "../log.js";

const log = createLogger("ffmpeg");
const execFileAsync = promisify(execFile);

function resolveBin(name: string): { path: string; found: boolean } {
  try {
    const p = execFileSync("which", [name], { encoding: "utf-8" }).trim();
    if (p) return { path: p, found: true };
  } catch {
    /* 没装 → 落到下面的裸名字，调用点给明确错误 */
  }
  return { path: name, found: false };
}

const ffmpeg = resolveBin("ffmpeg");
const ffprobe = resolveBin("ffprobe");

export const FFMPEG_FOUND = ffmpeg.found;

/** 5-2 · ffmpeg 单次调用的默认进程超时（墙钟）：最大合法单次调用都远在其下 —— 会议按 `-t` 切 ≤300s 的分片、
 *  声纹 ≤10s、口述解码上限 10 分钟，音频转码都远快于实时。恶意的多小时输入靠调用侧的 `-t` + 这里的超时双保险。 */
const FFMPEG_DEFAULT_TIMEOUT_MS = 300_000;

/** ffprobe 单次调用的进程超时：只读容器头，正常几十毫秒；从前不设，一个卡住的探测会永远占着一格。 */
const FFPROBE_TIMEOUT_MS = 60_000;

/** 同时在跑的 ffmpeg / ffprobe 进程上限（见头注 2026-10-08）。 */
const FFMPEG_MAX_CONCURRENT = (() => {
  const env = Number(process.env["GENKIAI_FFMPEG_MAX_CONCURRENT"]);
  if (Number.isInteger(env) && env >= 1 && env <= 32) return env;
  return Math.max(2, Math.min(4, Math.floor(cpus().length / 2)));
})();

let running = 0;
/** 排队等格子的调用（FIFO）。`grant` 把格子直接交给它（running 不减不增），超时的从队里摘掉。 */
const waiters: Array<{ grant: () => void }> = [];

/** 拿一格；`queueTimeoutMs` 内排不到 ⇒ 抛 `FFMPEG_BUSY`。拿到的格子必须在 finally 里 `releaseSlot()`。 */
function acquireSlot(queueTimeoutMs?: number): Promise<void> {
  if (running < FFMPEG_MAX_CONCURRENT) {
    running++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiter = {
      grant: () => {
        if (timer) clearTimeout(timer);
        resolve();
      },
    };
    waiters.push(waiter);
    if (queueTimeoutMs !== undefined) {
      timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at < 0) return; // 已经拿到格子（grant 先清了计时器，这里只是保险）
        waiters.splice(at, 1);
        reject(Object.assign(new Error(`ffmpeg busy: ${running} conversions running (limit ${FFMPEG_MAX_CONCURRENT}), waited ${queueTimeoutMs} ms`), { code: "FFMPEG_BUSY" }));
      }, queueTimeoutMs);
      timer.unref?.();
    }
  });
}

/** 还一格：有人排队 ⇒ 格子直接交给队首（running 不变），否则空出来。 */
function releaseSlot(): void {
  const next = waiters.shift();
  if (next) next.grant();
  else running = Math.max(0, running - 1);
}

/** 跑一次 ffmpeg（参数不经 shell）。`opts.timeoutMs` 封顶墙钟时长（超时 ⇒ execFile 杀进程并抛，调用方自行兜底）；
 *  `opts.queueTimeoutMs` 封顶排队时长（排不到 ⇒ 抛 `code: "FFMPEG_BUSY"`；不给 = 一直排，前面每一格都有进程超时兜底，队伍总会动）。 */
export async function runFfmpeg(args: readonly string[], opts?: { timeoutMs?: number; queueTimeoutMs?: number }): Promise<void> {
  await acquireSlot(opts?.queueTimeoutMs);
  try {
    await execFileAsync(ffmpeg.path, [...args], { timeout: opts?.timeoutMs ?? FFMPEG_DEFAULT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  } finally {
    releaseSlot();
  }
}

/** ffprobe 实测时长（秒）。拿不到 → null，调用方自行决定回退。与 ffmpeg 同一个并发闸。 */
export async function probeDurationSec(file: string, opts?: { timeoutMs?: number; queueTimeoutMs?: number }): Promise<number | null> {
  // `opts`（「我的声音」的样本用）：排队和执行各给一个时限。排不到 ⇒ 抛 `FFMPEG_BUSY`（这一次从队里摘掉，不会晚些时候才跑起来）；
  // 执行超时 ⇒ execFile 杀进程、回 null。不给 = 一直排、执行用缺省的时限（会议转写的那几处照旧）
  await acquireSlot(opts?.queueTimeoutMs);
  try {
    const { stdout } = await execFileAsync(ffprobe.path, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { timeout: opts?.timeoutMs ?? FFPROBE_TIMEOUT_MS });
    const n = Number(stdout.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (err) {
    log.warn("ffprobe failed", { file: basename(file), err: String(err) });
    // 给了时限的调用要分得清「超时被杀」和「读不出来」：前者是服务器忙，不该让人重录。不给时限的调用照旧回 null
    if (opts?.timeoutMs !== undefined && (err as { killed?: unknown } | null)?.killed === true) throw Object.assign(new Error("ffprobe timed out"), { code: "FFMPEG_TIMEOUT" });
    return null;
  } finally {
    releaseSlot();
  }
}
