/**
 * pty 会话（协议 §4.1 `stdio:"pty"`，工作包 1-10，能力 `proc.pty`）—— 纯规则与编码，真起进程在 proc.ts。
 *
 * 为什么是 python：node 没有内建 pty，零运行时依赖的纪律（PROTOCOL §3）又不许拉 node-pty。所以沿用 CLI 登录此前已在生产跑过的做法 ——
 * python3 标准库 `pty.fork` —— 只是中继从「Studio 经 `python3 -c <脚本>` 请求」变成接入端包里的 `bin/pty-relay.py`、由接入端**自己**起：
 * - Studio 请求的仍是真命令（`claude setup-token`），它照常过 seat.ts 的规则（命令表、席位身份、env 筛子）；中继只包在规则产出的那条
 *   `SpawnPlan` 外面（`wrapInRelay`）—— python3 因此退出了命令表（HOST_TOOL_CTX），任何归属都请求不到它；
 * - 中继以 `python3 -I` 跑：Studio 的 env 增量进得了 plan.env，PYTHONPATH / PYTHONSTARTUP 一类不许改中继自己的行为 —— 否则 env 增量
 *   就等于以接入端身份执行任意代码，把刚删掉的 `python3 -c` 从后门放回来；
 * - 中继找不到（包里没有脚本 / 机器上没有 python3）⇒ 不声明 `proc.pty`，`stdio:"pty"` 一律 ENOTSUP —— Studio 据此报「接入端待更新」，
 *   不退回任何变通。
 *
 * 接入端 → 中继的 stdin 是控制流（帧：1 字节类型 + 4 字节大端长度 + 载荷）：键入字节与改窗口走同一根管道、按到达顺序生效，fd 3 留给
 * genkiai-seat-run 的 env 块（席位身份的 pty 会话里它原样穿过中继）。
 */
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProcPty } from "@genkiai-studio/shared/agent-protocol";
import type { PsRow, SpawnPlan } from "./seat.js";

/** 包内的中继脚本（零依赖；与 `bin/unit-helper.mjs` 同一种相对定位，发布树 / 源码树都成立）。 */
export const PTY_RELAY_SCRIPT = fileURLToPath(new URL("../bin/pty-relay.py", import.meta.url));
/** 系统自带的解释器优先：不受运维 / 用户往 PATH 前面塞的东西影响（此前 cli-login 的中继就是这样挑的）。 */
const SYSTEM_PYTHON3 = "/usr/bin/python3";
/** 请求没给窗口时的缺省（终端的传统尺寸）。 */
export const PTY_DEFAULT_SIZE: Readonly<{ cols: number; rows: number }> = { cols: 80, rows: 24 };
/** winsize 是两个 u16：越界的值夹到 [1, 65535]（0 × 0 的终端让 Ink 一类界面无法排版）。 */
const PTY_DIM_MAX = 0xffff;
/** 接入端环境里没有 TERM 时给 pty 会话的值（此前 cli-login 中继给的同一个；Ink 据它判断能力）。 */
export const PTY_DEFAULT_TERM = "xterm";

/** 控制帧类型（= pty-relay.py 的 T_DATA / T_RESIZE）。 */
const FRAME_DATA = 0;
const FRAME_RESIZE = 1;
const FRAME_HEADER_BYTES = 5;

export interface PtyRelay {
  /** 解释器的绝对路径。 */
  python: string;
  /** 中继脚本的绝对路径。 */
  script: string;
}

/** 规整过的终端参数（proc.ts 起中继用）。 */
export interface PtySpec {
  cols: number;
  rows: number;
  echo: boolean;
}

function executable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readable(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 命令在这台机器上能不能被 exec（绝对路径看它本身，裸名按 `pathEnv` 逐个目录找）。pty 会话用它在起中继**之前**报 ENOENT ——
 * 否则命令不在时中继照样起得来、子进程 exec 失败退 127，调用方看到的是「跑了、失败了」而不是 pipe 会话那样的「起不来」。
 */
export function findExecutable(cmd: string, pathEnv: string | undefined): string | null {
  if (isAbsolute(cmd)) return executable(cmd) ? cmd : null;
  if (cmd.includes("/")) return null;
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, cmd);
    if (executable(full)) return full;
  }
  return null;
}

/**
 * 运维 / 冒烟的关断开关：`GENKIAI_AGENT_PTY_RELAY=off` ⇒ 当作本机没有中继（不声明 `proc.pty`）。接入端私有（GENKIAI_AGENT_* 不进子进程）；
 * 只认 off —— 不许经环境把中继换成别的脚本（那等于经环境变量以接入端身份执行任意 python）。
 */
export const PTY_RELAY_SWITCH = "GENKIAI_AGENT_PTY_RELAY";

/** 中继在这台机器上可用吗（脚本在包里、有 python3、没被关掉）；不可用 ⇒ null（不声明 `proc.pty`）。 */
export function resolvePtyRelay(env: NodeJS.ProcessEnv, script: string = PTY_RELAY_SCRIPT): PtyRelay | null {
  if ((env[PTY_RELAY_SWITCH] ?? "").trim().toLowerCase() === "off") return null;
  if (!readable(script)) return null;
  const python = executable(SYSTEM_PYTHON3) ? SYSTEM_PYTHON3 : findExecutable("python3", env["PATH"]);
  return python ? { python, script } : null;
}

function clampDim(n: number, fallback: number): number {
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(PTY_DIM_MAX, Math.floor(n));
}

/** 帧里的 `pty`（可能缺席 / 越界）→ 起中继用的参数。 */
export function ptySpec(p: ProcPty | null): PtySpec {
  return { cols: clampDim(p?.cols ?? 0, PTY_DEFAULT_SIZE.cols), rows: clampDim(p?.rows ?? 0, PTY_DEFAULT_SIZE.rows), echo: p?.echo !== false };
}

/**
 * 把 seat.ts 产出的起法包进中继（纯函数，proc-smoke 直验）：中继以接入端自己的身份起，exec 的是原 plan 的 command + args ——
 * 身份（sudo / genkiai-seat-run）、env、cwd、fd 3 块一样不动，`user` / `unit` 照抄（它们说的是真命令以谁跑）。
 */
export function wrapInRelay(plan: SpawnPlan, relay: PtyRelay, spec: PtySpec): SpawnPlan {
  return {
    ...plan,
    command: relay.python,
    args: ["-I", relay.script, String(spec.rows), String(spec.cols), spec.echo ? "1" : "0", "--", plan.command, ...plan.args],
  };
}

/** 中继自己转发给 pty 子进程的信号（= pty-relay.py 的 FORWARDED）。 */
export const PTY_RELAY_FORWARDED: ReadonlySet<string> = new Set(["SIGTERM", "SIGINT", "SIGHUP"]);

/**
 * pty 会话里「中继会转发的」信号实际打谁（1-10 review nit：pty 子进程不许收两次 TERM）。整棵树的目标里本来就有 pty 子进程自己的组
 *（`pty.fork` 的子进程 setsid 自成一组），中继再收到同一个信号又会转发给它 ⇒ 子进程收两次（Ink / node 一类 CLI 把第二个 TERM / INT 当
 *「立即退出、跳过收尾」）。选的是「中继这一次不转发」—— 做法是**不打中继本身**：进程表里看得见 pty 子进程的组（中继的直接子进程、组 id =
 * 它自己的 pid）且它在目标里 ⇒ 去掉中继的组 / pid（中继的组里只有它自己），子进程的组（连同组里的其它成员、树里别的组）由接入端直接
 * 打一次。看不见（ps 读不到 ⇒ 目标只有中继的组、`leader` 范围、子进程已经退了）⇒ 原样，由中继转发兜底 —— 恰好也只到一次。
 * KILL 与其它信号不经这里（中继不转发它们；升级的 KILL 照旧打「TERM 目标 ∪ 重读的树」，中继在内）。纯函数，proc-smoke 直验。
 */
export function ptyDeliveryTargets(relayPid: number, targets: readonly number[], rows: readonly PsRow[] | null, signal: string): number[] {
  if (!PTY_RELAY_FORWARDED.has(signal) || !rows) return [...targets];
  const child = rows.find((r) => r.ppid === relayPid && r.pgid === r.pid && !r.stat.startsWith("Z"));
  if (!child || !targets.includes(-child.pgid)) return [...targets];
  return targets.filter((t) => Math.abs(t) !== relayPid);
}

function frame(kind: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(FRAME_HEADER_BYTES);
  head.writeUInt8(kind, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/** 键入字节 → 一条控制帧（中继原样写进 pty）。 */
export function ptyDataFrame(data: Buffer): Buffer {
  return frame(FRAME_DATA, data);
}

/** 改窗口 → 一条控制帧（中继改主端 winsize，内核给前台进程组发 SIGWINCH）。 */
export function ptyResizeFrame(cols: number, rows: number): Buffer {
  const payload = Buffer.alloc(4);
  payload.writeUInt16BE(clampDim(rows, PTY_DEFAULT_SIZE.rows), 0);
  payload.writeUInt16BE(clampDim(cols, PTY_DEFAULT_SIZE.cols), 2);
  return frame(FRAME_RESIZE, payload);
}
