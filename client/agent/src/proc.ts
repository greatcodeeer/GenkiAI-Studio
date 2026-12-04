/**
 * `proc.*` 通道（协议 §4.1）：替 Studio 起进程，替代 `tenantSpawn` / `tenantExecFile`。
 *
 * 会话归接入端（E3）：进程是接入端的子进程，与连接无关 —— Studio 断线、重启，进程照跑；每个 fd 的输出按字节偏移留着，
 * Studio 落库一段就 `proc.ack` 一段，接入端丢掉 ack 之前的；重连后 `proc.attach { from }` 从 Studio 自己落库的偏移重放。
 * 缓冲永远有界：连着时攒到上限就停读子进程的管道（背压，等 ack）；断着时攒到上限、或断线超过窗口（D16）⇒ TERM → 5 s → KILL
 * 收掉会话，`killedBy = "ECTRLGONE"`，清单里留 exited 记录直到 Studio `release`。
 *
 * 以谁的身份、怎么起全在 seat.ts；这里只管会话、偏移、缓冲与信号。
 *
 * 1-10：`stdio:"pty"`（能力 `proc.pty`，只在包里的中继可用时声明）—— seat.ts 照常产出起法，pty.ts 把它包进接入端自己的中继
 * （`bin/pty-relay.py`）；pty 输出是 `fd:1`，`proc.stdin` / `proc.resize` 编成控制帧写进中继的 stdin，exit / killedBy 与 pipe 会话同形。
 *
 * 1-3：会话的**整棵树**归接入端管 —— Studio 不再跑 `ps`、不再按 pid 发信号。终止 = `proc.signal`（缺省 `scope:"tree"`：会话的组 +
 * 在这台机器的进程表里找到的后代所在的组，TERM → 5 s → 对「TERM 目标 ∪ 重读的树」补 KILL）；资源读数 = `proc.stats`（RSS / CPU /
 * 子进程，在这里算）；领头进程死于一个我方没发的信号时，`proc.exit.survivors` 带上组里还活着的成员（Studio 死者行的现场）。
 * 会话表在内存里：每个会话另在 `<GENKIAI_AGENT_DIR>/sessions/` 落一条 (pid, 启动时刻)，接入端崩了 / 被重启之后，下一个接入端启动时
 * 按它收掉还活着的（`sweepLeftovers`）。
 *
 * 4-4：接入端换本体（经链路推来的包装好之后，update.ts）不重启进程 —— 同一个进程里 `import()` 新本体，旧的 ProcChannel 把会话**原样交出**
 *（`handOver`：子进程句柄、攒着的输出、退出 / 收掉状态；计时器不过去），新的在构造时**同步**收下（`opts.handover`：一个 await 都没有 ——
 * 中间任何一拍都可能丢一个 close 事件或一段输出）。交出去的会话的落账留着、不进清扫名单：进程没换，pid 也没换，Studio 从新链路的 hello 里
 * 看到同一批 ch、attach 从它落库的偏移继续 —— 一个字节不缺、一个会话不死。5-2 review 补的三处交接：断线窗口按交出的 `linkDownAt` 续上（新本体
 * 一直连不上也照样到点收）；收掉途中的补 KILL 不论领头退没退都重布；领头刚退、收尸读进程表还在路上的，交出之前就地收尾（不留给旧实例改旧对象）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, join } from "node:path";
import type { Writable } from "node:stream";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import {
  channelMachine,
  DIAG_TAIL_MAX_BYTES,
  disconnectBufferBytes,
  disconnectWindowMs,
  isProcSession,
  isRoutineKillIntent,
  type Fd,
  PROC_CMD_MAX,
  PROC_OUT_FRAME_MAX_BYTES,
  PROC_OUTPUT_OVERFLOW,
  PROC_REAP_ORPHANS,
  PROC_TREE_MAX,
  procReapCall,
  procReapOrphansCall,
  type ProcAckFrame,
  type ProcAttachFrame,
  type ProcMember,
  type ProcResizeFrame,
  type ProcSession,
  type ProcSignalFrame,
  type ProcSignalScope,
  type ProcSpawnFrame,
  type ProcStatsFrame,
  type ProcStdinFrame,
} from "@genkiai-studio/shared/agent-protocol";
import { redactSecrets, redactTailForLog } from "@genkiai-studio/shared/redact";
import type { Channel } from "./agent.js";
import type { AgentConfig } from "./config.js";
import type { Logger } from "./log.js";
import { findExecutable, PTY_DEFAULT_TERM, PTY_RELAY_SCRIPT, ptyDataFrame, ptyDeliveryTargets, ptyResizeFrame, ptySpec, resolvePtyRelay, wrapInRelay, type PtyRelay } from "./pty.js";
import {
  hostToolKillIntent,
  isEngineBin,
  KILL_ESCALATION_MS,
  planSpawn,
  readProcessTable,
  readProcessTableSync,
  readStartTimes,
  resolveEngineBin,
  seatAccountOf,
  SEAT_ENV_FD,
  seatHostFromEnv,
  seatSignal,
  seatSignalSync,
  sessionTargets,
  sessionTree,
  spawnBaseEnv,
  seatRunsAsUnit,
  sudoersProbe,
  targetAlive,
  type PsRow,
  type SeatCredentials,
  type SeatProbe,
  type SpawnPlan,
} from "./seat.js";
import { unitLookupByOwner, type UnitLookup } from "./units.js";
import { resolveRoot } from "./fs.js";
import { reapLegacyOrphans, reapUnderRoot } from "./reap.js";
import { seedWorkspaceTrust } from "./workspace-trust.js";
import { geminiSeatRefusal } from "./gemini-workspace-check.js";
import { spawnInternal, type InternalChild, type InternalSpawnSpec } from "./internal-spawn.js";
import { escalationTargets, signalTree, signalUserFor, type KillTree } from "./kill-tree.js";

/** 认回的持久会话没有子进程句柄：退出靠这个间隔轮询进程表；我方发过信号之后改成密集探（RECHECK：40 ms × 75 = 3 s）。 */
const ADOPTED_POLL_MS = 1_000;
const ADOPTED_RECHECK_MS = 40;
const ADOPTED_RECHECK_MAX = 75;
/** 日志里的 intent 截断长度（它是枚举名；截断只防日志被灌）。 */
const INTENT_MAX = 200;
/**
 * 信号 ESRCH、会话却还没记成已退：领头刚死的那一拍（exit 事件还在路上；认回的会话要等 RECHECK 探到）。等这么久再定 `kill not delivered` 的级别 ——
 * 够 exit 事件到、够认回的会话探几轮；到点还在跑才是真异常。
 */
const UNDELIVERED_SETTLE_MS = 200;

/**
 * 一问一答的短命令的日志口径。判据 = `proc.spawn.maxBytes` 给了：那是 Studio 的 execFile 那一路（git、宿主工具、`--version` 探测 —— 一次 git 面板就是三对
 * 起 / 退）；引擎席与 dev server 从不带它，它们的 `session spawned` / `session exited` 照旧是 INFO（排查席位生命周期要用；cron 席带 `proc.spawn.routine`，
 * 见 `seatExitLevel`），`kill intent` 的级别见 `killIntentLevel`。
 * - 起、干净的退（code 0、没信号、不是我方收掉的）⇒ debug；留痕改成每 `EXEC_SUMMARY_MS` 一行 `exec summary { byCmd: { <命令>: { n, nonZero, p50Ms, maxMs, slowest } } }`
 *  （开机探针 claude / ssh 与 git 落在同一窗也只写一行；T316 ③ · `slowest` 是最慢那次的现场，干净退 ≥ `EXEC_SLOW_MS` 另有即时一行 `exec slow`）。
 * - 其余的退 ⇒ 仍是一行 INFO，补上归属（ctx）、cwd、argv 开头几项、耗时、stderr 末尾：单行就读得出是哪个项目的哪条子命令、它说了什么。
 * - T314 · `proc.spawn.summarized`（宿主 Verify 的 pnpm 脚本）走同一套起 / 退写法（Studio 的 `host verify` 行是它的汇总），但不进 `exec summary`。
 * argv 进日志之前过 `redactSecrets` 再截断，stderr 末尾过 shared `redactTailForLog`（见 `stderrTailOf`）—— C10「只记名字和数量」的例外只开给这一路（席位的 argv 里有提示词，照旧只记个数）。
 */
const EXEC_SUMMARY_MS = 3_600_000;
/**
 * T316 ③ · 慢的短命令即时一行 INFO `exec slow`（干净退、ms ≥ 此阈值；非干净退本来就有一行）：摘要只到小时末，且只有 maxMs ——
 * 一窗 maxMs 2357 的 git 是哪条子命令哪个目录读不出来。`execSlowMs` 可注入（冒烟）。
 */
const EXEC_SLOW_MS = 1_000;

/**
 * T309 · `kill intent` 的级别：Studio 的常态收掉来源（shared `isRoutineKillIntent`：席位树杀、额度探针的健康收尾）落 debug —— 死者行
 * `session exited` 的 `killedBy` 本来就写得出是谁杀的，杀手侧再占默认通道是同一刀三行。照旧 INFO：SIGKILL（含 5 s 升级那一刀：TERM 没收住才有它）、
 * `relaySkipped`（pty 中继被绕开）、其余来源（外杀、清扫、宿主工具…）。信号没送到见 `deliver`：发完之后补一行 INFO（T191：意图先于信号落下，errno 那时还不知道）。
 */
export function killIntentLevel(intent: string, signal: string, relaySkipped: boolean): "debug" | "info" {
  return isRoutineKillIntent(intent) && signal !== "SIGKILL" && !relaySkipped ? "debug" : "info";
}

/**
 * T309 · 不是短命令的会话的 `session exited` 级别：常规周期席（`proc.spawn.routine`，cron 席）被 Studio 树杀干净收尾（`killedBy` = `seat_tree_kill`、
 * code 0 / 143）⇒ debug —— 每轮的终局行是 Studio 的 `cron task turn end`（failed / stalled 那几行带 pid）。其余（自己退、别的码、别的来源、不是常规席）照旧 INFO。
 */
export function seatExitLevel(routine: boolean, killedBy: string | null, code: number | null): "debug" | "info" {
  return routine && killedBy === "seat_tree_kill" && (code === 0 || code === 143) ? "debug" : "info";
}
const EXEC_ARGS_HEAD = 8;
const EXEC_ARG_MAX = 160;
const EXEC_STDERR_TAIL = 200;
/** stderr 尾巴先取这么多字节的窗口，过 shared `redactTailForLog`（起点退到行首，窗口开头认不全的那一行不进结果），再留最后 `EXEC_STDERR_TAIL` 个字符。 */
const EXEC_STDERR_SCAN_BYTES = 4_096;
/** 一个窗口里每个命令最多留这么多个耗时样本算 p50（n / nonZero / maxMs 照计，不受它限）。 */
const EXEC_SAMPLES_MAX = 2_048;

/** 短命令会话为失败行留的现场（起的时候记下；席位会话 = null）。归属（ctx）不在这里：每个会话都有，见 `Session.ctx`。 */
interface OneShot {
  cwd: string | null;
  /** argv 的开头几项（原样：写进日志那一刻才抹凭据）与总个数。 */
  args: string[];
  argc: number;
}

/** T316 ③ · 一个窗口里一个命令最慢那一次的现场（摘要行带 `slowest`）：cwd / argv 开头 / 归属 / 耗时 / 退出码。 */
interface ExecSlowest {
  cwd: string | null;
  args: string[];
  argc: number;
  ctx: string | null;
  ms: number;
  code: number | null;
}

/** 一个窗口里一个命令的计数。 */
interface ExecStat {
  n: number;
  nonZero: number;
  maxMs: number;
  ms: number[];
  slowest: ExecSlowest | null;
}

/**
 * 2-7（1-8 遗留）· claude CLI 的会话临时区根：接入端按**自己**环境里的 `STUDIO_SEAT_TMP_ROOT` 给 claude 子进程设 `CLAUDE_CODE_TMPDIR`
 *（母舰上 boot.ts 把 Studio 算好的根交进本机接入端的环境；拆分形态下这是工作机自己的配置）—— 从前由 Studio 在 cli-session 里按它自己
 * 那台机器的根设，拆机之后那是控制机上的路径。只管 claude（别的二进制不认这个变量）；增量里已经有（宿主 / 调用方显式给的）⇒ 不动。
 * 根指到我们自建的 0700 目录，是为了绕开 /tmp 里残留的坏符号链接（Bug qmtjxf379…：CLI 判 "moved or linked" 拒绝一切 shell 执行）。
 */
export function withSeatTmpRoot(cmd: string, base: Record<string, string>, agentEnv: NodeJS.ProcessEnv): Record<string, string> {
  if (cmd !== "claude") return base;
  const root = (agentEnv["STUDIO_SEAT_TMP_ROOT"] ?? "").trim();
  if (!root || !root.startsWith("/") || base["CLAUDE_CODE_TMPDIR"]) return base;
  return { ...base, CLAUDE_CODE_TMPDIR: root };
}

export interface ProcChannelOptions {
  /** 引用而非拷贝：远程形态首次引导之后 machineId 才定（agent.ts 原地改 config）。单元身份按 `roots` 下的目录属主取（units.ts）；
   *  `isolation` 是唯一的隔离开关。`dir`（GENKIAI_AGENT_DIR）= 会话落账的位置（见 SessionLedger）；不给 ⇒ 不落账（进程内冒烟）。 */
  config: Pick<AgentConfig, "machineId" | "roots" | "isolation"> & { dir?: string };
  /** cb 通道的本地端点（`unix:<dir>/internal.sock`），钉进每个子进程的 `GENKIAI_INTERNAL_ASK_URL`（MODULES §5）。 */
  askUrl: string;
  log: Logger;
  /** 接入端的进程环境（缺省 process.env，每次 spawn 现读）；断线窗口 / 缓冲上限的覆盖也从这里读（构造时）。 */
  env?: NodeJS.ProcessEnv;
  /** sudoers 探测（缺省真跑 `sudo -n`）；冒烟换掉。 */
  probe?: SeatProbe;
  /** pty 中继（1-10）：缺省按本机现找（包内脚本 + python3，见 pty.ts）；null = 本机没有 ⇒ 不声明 `proc.pty`、pty 请求 ENOTSUP（冒烟用）。 */
  ptyRelay?: PtyRelay | null;
  /** 2-8 · 模型账号的凭据钩子（account.ts `seatCredentials`，main.ts 装）：席位二进制起进程时按 `tag.account` 本地并入令牌 / 目录。不装 ⇒ env 不动。 */
  credentials?: SeatCredentials;
  /** 4-4 · 上一个本体交出的会话（`ProcChannel.handOver().sessions`，同一个进程）：构造时同步收下，它们的落账不进清扫名单。 */
  handover?: readonly HandedSession[];
  /** 与 `handover` 一起给：旧本体那条链路断开的时刻（`handOver().linkDownAt`；null = 交接时链路还在，从收下那一刻起算 D16 窗口）。 */
  handoverLinkDownAt?: number | null;
  /** 短命令摘要（`exec summary`）的间隔；缺省一小时（`EXEC_SUMMARY_MS`）。冒烟注入一个短的，不等一小时。 */
  execSummaryMs?: number;
  /** T316 ③ · 短命令干净退也即时落 INFO `exec slow` 的耗时阈值；缺省 `EXEC_SLOW_MS`。冒烟注入一个短的。 */
  execSlowMs?: number;
}

/** 4-4 · 换本体时 proc 交出的：会话 + 链路断开的时刻（新本体按它续上 D16 窗口；交接时链路还在 ⇒ null = 从收下那一刻起算）。 */
export interface ProcHandover {
  sessions: readonly HandedSession[];
  linkDownAt: number | null;
}

/**
 * 4-4 · 换本体时交接的一个会话：只放**跨版本稳定**的几格（永远是新本体收旧本体交的：缺的格按缺省补、多的格忽略）。
 * `escalateAt` = 旧本体 TERM 之后排着的补 KILL 时刻（绝对 ms）；null = 没在收。`ledger` = 盘上那条落账（新本体 `keep` 它，不重写）。
 */
export interface HandedSession {
  ch: string;
  pid: number;
  unit: string | null;
  user: string | null;
  cmd: string;
  startedAt: number;
  tag: Record<string, unknown>;
  child: ChildProcess | null;
  persistent: boolean;
  pty: boolean;
  status: "running" | "exited";
  exit: { code: number | null; signal: string | null; killedBy: string | null } | null;
  exitAt: number;
  survivors: ProcMember[] | null;
  out: Record<Fd, FdBuf>;
  errTail: Tail;
  maxBytes: number | null;
  discard: boolean;
  killReason: string | null;
  killScope: ProcSignalScope;
  sent: Map<string, string>;
  termTargets: Set<number>;
  escalateAt: number | null;
  releaseOnExit: boolean;
  stdinEnded: boolean;
  ledger: LedgerRecord | null;
  /** 短命令的失败行现场（见 `EXEC_SUMMARY_MS` 那段）。老本体交来的没有这一格 ⇒ 按席位会话记（两行都是 INFO）。 */
  oneShot?: OneShot | null;
  /** T292 · 会话归属（`Session.ctx`）。老本体交来的没有这一格 ⇒ 短命令取它 oneShot 里的 ctx，席位会话记 null。 */
  ctx?: string | null;
  /** T309 · `Session.routine`。老本体交来的没有这一格 ⇒ false（起 / 退照旧 INFO）。 */
  routine?: boolean;
  /** T314 · `Session.summarized`。老本体交来的没有这一格 ⇒ false。 */
  summarized?: boolean;
}

/** 一个 fd 的字节流：`total` = 流长度；留着的是 `[base, base + len)`（正常 = `[base, total)`，收掉途中丢了尾巴才会短）。 */
export interface FdBuf {
  total: number;
  base: number;
  len: number;
  chunks: Buffer[];
}

/** 3-7 · 一段字节流的尾巴（诊断拉取用，与 ack 无关）：只留最后 `DIAG_TAIL_MAX_BYTES` 字节（外加至多一块读入）。 */
export interface Tail {
  chunks: Buffer[];
  len: number;
  /** 前面已经有块被挤出去了：`stderrTailOf` 据此把窗口开头的那一行按认不全处理。 */
  cut: boolean;
}

function pushTail(t: Tail, chunk: Buffer): void {
  t.chunks.push(chunk);
  t.len += chunk.length;
  while (t.chunks.length > 1 && t.len - t.chunks[0]!.length >= DIAG_TAIL_MAX_BYTES) {
    t.len -= t.chunks.shift()!.length;
    t.cut = true;
  }
}

/** 短命令失败行里的 stderr 末尾：最后 `EXEC_STDERR_SCAN_BYTES` 字节的窗口过 `redactTailForLog`，留最后 `EXEC_STDERR_TAIL` 个字符。
 *  窗口前面还有内容（缓冲挤出过块，或缓冲比窗口长）时，窗口开头那一行不进结果：它的键名可能在窗口之前，后半行的值认不出来。 */
function stderrTailOf(t: Tail): string {
  const all = Buffer.concat(t.chunks);
  const raw = all.subarray(-EXEC_STDERR_SCAN_BYTES).toString("utf8").trimEnd();
  return redactTailForLog(raw, EXEC_STDERR_TAIL, t.cut || all.length > EXEC_STDERR_SCAN_BYTES);
}

interface Session {
  ch: string;
  pid: number;
  unit: string | null;
  /** 发信号的身份（seat.ts 的 plan.user）；null = 接入端自己。 */
  user: string | null;
  cmd: string;
  startedAt: number;
  tag: Record<string, unknown>;
  /** 本进程起的子进程；接入端重启后按落账认回的（持久会话）没有 —— 没有输出、stdin 写不进，退出靠 `poll` 轮询进程表。 */
  child: ChildProcess | null;
  /** `proc.spawn.persistent`：会话归机器 —— 接入端退出不收、控制面失联不收（只丢超出缓冲的输出）、接入端重启后认回。 */
  persistent: boolean;
  /** 认回的会话的退出轮询（领头还在时才有）。 */
  poll: ReturnType<typeof setInterval> | null;
  status: "running" | "exited";
  exit: { code: number | null; signal: string | null; killedBy: string | null } | null;
  /** 领头进程死于我方没发的信号时，组里还活着的成员（只进 proc.exit，不进清单）。 */
  survivors: ProcMember[] | null;
  exitAt: number;
  out: Record<Fd, FdBuf>;
  /** 3-7 · stderr 的尾巴（`diag.tail` 的 `seat-stderr`）：ack 丢的是缓冲，这里留的是现场。 */
  errTail: Tail;
  /** 本条链路上 Studio 已接住（本链路 spawn 的，或 attach 过）：新输出直接发；否则只留着等 attach。 */
  attached: boolean;
  /** 连着时攒满、停读管道等 ack。 */
  paused: boolean;
  /** 断线攒满后收掉途中的尾巴不再留（偏移照记，Studio 从 out 长度看得出缺口）。 */
  discard: boolean;
  /** `proc.spawn.maxBytes`：stdout + stderr 合计的上限，超过 ⇒ 停读、收掉（`killedBy` = PROC_OUTPUT_OVERFLOW）；null = 不设顶。 */
  maxBytes: number | null;
  /** 我方发起的收掉（Studio 的 SIGTERM / SIGKILL intent，或 ECTRLGONE）：exit.killedBy 取它。 */
  killReason: string | null;
  /** Studio 发的其它信号：进程恰好死于其中之一时，killedBy 取对应的 intent。 */
  sent: Map<string, string>;
  killTimer: ReturnType<typeof setTimeout> | null;
  /** 最近一次 TERM / KILL 的范围：升级那一刀沿用它（Studio 要的是整棵树，KILL 也得是整棵树）。 */
  killScope: ProcSignalScope;
  /** 这一轮收掉里 TERM 打过的全部目标：升级的 KILL 打它 ∪ 重读的树 —— 领头一死，另开了组（setsid）的后代 ppid 变成 1、
   *  重读的树再也连不上它们（MCP 幸存者 / 幽灵 ask 那一类），只有 TERM 那一刻记下的目标还够得着。 */
  termTargets: Set<number>;
  /** Studio 对还在跑的会话发过 release（「无主收掉」是 signal + release 连发）：退出即删，不留 exited 记录。 */
  releaseOnExit: boolean;
  /** 1-10：pty 会话 —— 领头是接入端自己的中继，child.stdin 是它的控制流（键入 / 改窗口都编成帧）。 */
  pty: boolean;
  /** pty 会话收过 stdin-end：此后的键入丢掉（控制流不关，改窗口照常）。 */
  stdinEnded: boolean;
  /** 领头已退、收尸还在读进程表（外杀那一支，见 onClose）：退出结论先记在这里，`finishExit` 落定后清掉。 */
  exiting: { code: number | null; signal: NodeJS.Signals | null; killedBy: string | null; exitAt: number } | null;
  /** 一问一答的短命令（`proc.spawn.maxBytes` 给了）：起 / 干净的退落 debug、失败行带这份现场；null = 席位 / dev server（见 `EXEC_SUMMARY_MS` 那段）。 */
  oneShot: OneShot | null;
  /**
   * T292 · 会话归属 = `proc.spawn.ctx.projectId`：`session spawned` / `session exited` / `kill intent` 都带它（与短命令失败行同名同值）。
   * 从前只有短命令在 oneShot 里留了一份，席位会话的三行按 pid 串得起来、却答不出是哪个项目。
   */
  ctx: string | null;
  /** T309 · `proc.spawn.routine`（cron 席）：起那一行与干净的树杀收尾落 debug（`seatExitLevel`）。清扫认回的持久会话没有这一格 ⇒ false。 */
  routine: boolean;
  /**
   * T314 · `proc.spawn.summarized`（宿主 Verify 的 pnpm 脚本）：Studio 的 `host verify` 行就是这支脚本的汇总 ⇒ 起 / 干净退落 debug、异常退仍一行 INFO
   * 带现场 —— 与短命令同一套写法（`oneShot` 同样记现场），但**不进** `exec summary`（计数只认 `maxBytes` 那一路：一支脚本几十秒，进了摘要会把
   * 慢命令的即时行打满）。
   */
  summarized: boolean;
}

/** 会话 → signalUserFor 要的四格（中继活着 = 会话还在跑：领头就是中继）。 */
const sessionSigner = (s: Session): { pty: boolean; pid: number; user: string | null; relayAlive: boolean } => ({ pty: s.pty, pid: s.pid, user: s.user, relayAlive: s.status === "running" });
/** 会话 → kill-tree.ts 的一棵树（领头已退 = 会话已记退出）。 */
const killTreeOf = (s: Session): KillTree => ({ pid: s.pid, user: s.user, pty: s.pty, termTargets: s.termTargets, leaderGone: () => s.status === "exited" });

function errCode(err: unknown, fallback: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : fallback;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 进程表的一行 → 协议里的成员（cmd 截断：只是现场）。 */
function member(r: PsRow): ProcMember {
  return { pid: r.pid, pgid: r.pgid, cmd: r.cmd.slice(0, PROC_CMD_MAX) };
}

function retainedBytes(s: Session): number {
  return s.out[1].len + s.out[2].len;
}

/** 丢掉 `seen` 之前的字节（Studio 已落库）。越过留存尾部的部分无事可做。 */
function dropBefore(b: FdBuf, seen: number): void {
  let cut = Math.min(seen, b.base + b.len) - b.base;
  while (cut > 0) {
    const c = b.chunks[0]!;
    const n = Math.min(c.length, cut);
    if (n === c.length) b.chunks.shift();
    else b.chunks[0] = c.subarray(n);
    b.base += n;
    b.len -= n;
    cut -= n;
  }
}

// ─── 1-3 · 接入端自己的会话落账（接入端崩了 / 被重启之后谁来收会话） ─────────────────

/** 落账目录：`<GENKIAI_AGENT_DIR>/sessions/`，一个会话一个文件（起即写、离开会话表即删，不 fsync）。 */
export const LEDGER_DIR = "sessions";

/**
 * 一条会话落账：接入端的会话表在内存里，接入端一崩（或被 pm2 / systemd 重启），它起的会话就没人管了 —— Studio 够不着（通道 id 只在
 * 那张表里），新的接入端也不认识。下一个接入端启动时按这些记录把还活着的收掉（`agent_restart_sweep`）。验身靠 (pid, 启动时刻)：
 * `startedAt` 是 OS 给的启动时刻（spawn 之后批量读一次 ps lstart）；读到之前崩了就只有 `spawnedAt`（接入端墙钟，spawn 那一刻），
 * 按宽一点的窗口比。
 */
export interface LedgerRecord {
  ch: string;
  pid: number;
  pgid: number;
  /** 发信号的身份（seat.ts 的 plan.user）；null = 接入端自己。 */
  user: string | null;
  spawnedAt: number;
  startedAt: number | null;
  /** 1-10：领头是 pty 中继（接入端身份）—— 清扫时打它自己的 pid / 组不用席位身份（见 signalUserFor）。老记录没有这一格 = pipe。 */
  pty?: boolean;
  /** 3-4 review：持久会话（`proc.spawn.persistent`）—— 下一个接入端启动时不收、按 (pid, 启动时刻) 验过身就认回；认回要的 Studio 元数据一并落着。 */
  persistent?: boolean;
  tag?: Record<string, unknown>;
  cmd?: string;
  unit?: string | null;
  /** T292 · 会话归属（`Session.ctx`）：清扫 / 认回时的 kill intent 照样带它。老记录没有这一格 = null。 */
  ctx?: string | null;
}

function isLedgerRecord(v: unknown): v is LedgerRecord {
  const r = v as LedgerRecord;
  return !!r && typeof r === "object" && typeof r.ch === "string" && Number.isInteger(r.pid) && r.pid > 1 && Number.isInteger(r.pgid) && r.pgid > 1 &&
    (r.user === null || typeof r.user === "string") && typeof r.spawnedAt === "number" && (r.startedAt === null || typeof r.startedAt === "number") &&
    (r.pty === undefined || typeof r.pty === "boolean") && (r.ctx === undefined || r.ctx === null || typeof r.ctx === "string") &&
    (r.persistent === undefined || (r.persistent === true && !!r.tag && typeof r.tag === "object" && typeof r.cmd === "string" && (r.unit === null || typeof r.unit === "string")));
}

/** 落账记录 → signalUserFor 要的四格（`relayAlive`：领头按 (pid, 启动时刻) 验过身还在）。 */
const ledgerSigner = (rec: LedgerRecord, relayAlive: boolean): { pty: boolean; pid: number; user: string | null; relayAlive: boolean } => ({ pty: rec.pty === true, pid: rec.pid, user: rec.user, relayAlive });

/** 这条遗留记录现在该打谁（纯函数，proc-smoke 直验）：`targets` 空 = 不动（`why` 说为什么）。 */
export function leftoverTargets(rec: LedgerRecord, rows: readonly PsRow[], starts: ReadonlyMap<number, number>): { targets: number[]; why: "leader" | "group" | "reused" | "unverified" | "gone" } {
  const leader = rows.find((r) => r.pid === rec.pid && !r.stat.startsWith("Z"));
  if (leader) {
    const start = starts.get(rec.pid);
    if (start === undefined) return { targets: [], why: "unverified" };
    // lstart 是秒精度（截断）：同一个进程两次读数相等；只有 spawnedAt 时，真实启动时刻在它之前几毫秒到它之后不到 1 s
    const same = rec.startedAt !== null ? Math.abs(start - rec.startedAt) <= 1_000 : start >= rec.spawnedAt - 2_000 && start <= rec.spawnedAt + 1_000;
    if (!same) return { targets: [], why: "reused" };
    return { targets: leftoverTree(rec, rows), why: "leader" };
  }
  // 领头不在了：组里还有成员 ⇒ 仍是这个会话的组（组还有成员时组 id 不会被复用，pid 也就不会被发给别的进程）
  if (!rows.some((r) => r.pgid === rec.pgid && !r.stat.startsWith("Z"))) return { targets: [], why: "gone" };
  return { targets: leftoverTree(rec, rows), why: "group" };
}

/** 已验过身的遗留会话此刻的树（升级那一刀重读用）：领头还在 ⇒ 顺 ppid 链 + 组成员；不在 ⇒ 只认组成员。什么都没了 ⇒ 空。 */
function leftoverTree(rec: LedgerRecord, rows: readonly PsRow[]): number[] {
  return sessionTargets(rows, rec.pid, { leaderGone: !rows.some((r) => r.pid === rec.pid && !r.stat.startsWith("Z")) });
}

/** 落账的读写（同步小文件；目录建不出来 ⇒ 不落账、只记一条警告，不挡起进程）。 */
class SessionLedger {
  private readonly dir: string | null;
  private readonly recorded = new Map<string, LedgerRecord>();
  private readonly pendingStart = new Set<string>();
  private startTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(base: string | undefined, private readonly log: Logger) {
    let dir: string | null = base ? join(base, LEDGER_DIR) : null;
    if (dir) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch (err) {
        log.warn("session ledger unavailable: sessions of this agent cannot be swept after a crash", { dir, error: errMessage(err) });
        dir = null;
      }
    }
    this.dir = dir;
  }

  /** 盘上已有的记录（启动那一刻读 = 上一个接入端没收掉的会话）。坏文件删掉。 */
  load(): LedgerRecord[] {
    if (!this.dir) return [];
    const out: LedgerRecord[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(this.dir).filter((n) => n.endsWith(".json"));
    } catch {
      return [];
    }
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        const rec: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (isLedgerRecord(rec)) out.push(rec);
        else unlinkSync(path);
      } catch {
        try {
          unlinkSync(path);
        } catch {
          /* 已经没了 */
        }
      }
    }
    return out;
  }

  add(rec: LedgerRecord): void {
    if (!this.dir) return;
    this.recorded.set(rec.ch, rec);
    this.write(rec);
    this.pendingStart.add(rec.ch);
    if (!this.startTimer) {
      // 批量读启动时刻：一拍里起的所有会话一次 ps；这一拍里就退了的（git 一类）不读
      this.startTimer = setTimeout(() => void this.resolveStarts(), 200);
      this.startTimer.unref();
    }
  }

  /** 认回的持久会话 / 交接来的会话：盘上那条记录照旧算数（release / 退出时 drop 得掉），不重写、不再读启动时刻。 */
  keep(rec: LedgerRecord): void {
    if (this.dir) this.recorded.set(rec.ch, rec);
  }

  /** 4-4 · 这个会话此刻的落账（交接用）；没落账 ⇒ null。 */
  recordOf(ch: string): LedgerRecord | null {
    return this.recorded.get(ch) ?? null;
  }

  drop(ch: string): void {
    if (!this.dir) return;
    this.recorded.delete(ch);
    this.pendingStart.delete(ch);
    try {
      unlinkSync(this.pathOf(ch));
    } catch {
      /* 没写成过 / 已删 */
    }
  }

  private async resolveStarts(): Promise<void> {
    this.startTimer = null;
    const recs = [...this.pendingStart].map((ch) => this.recorded.get(ch)).filter((r): r is LedgerRecord => !!r);
    this.pendingStart.clear();
    if (!recs.length) return;
    const starts = await readStartTimes(recs.map((r) => r.pid));
    for (const r of recs) {
      const at = starts.get(r.pid);
      if (at === undefined || this.recorded.get(r.ch) !== r) continue;
      r.startedAt = at;
      this.write(r);
    }
  }

  private write(rec: LedgerRecord): void {
    try {
      writeFileSync(this.pathOf(rec.ch), JSON.stringify(rec) + "\n", { mode: 0o600 });
    } catch (err) {
      this.log.warn("session ledger write failed", { ch: rec.ch, error: errMessage(err) });
    }
  }

  private pathOf(ch: string): string {
    return join(this.dir!, `${ch.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  }
}

export class ProcChannel implements Channel {
  readonly prefix = "proc";
  /** `proc.pty` 只在本机的 pty 中继可用时声明（1-10）：Studio 对没声明的能力不发帧，界面明说「接入端待更新」。 */
  readonly capabilities: readonly string[];

  private readonly table = new Map<string, Session>();
  private readonly ptyRelay: PtyRelay | null;
  private readonly unitOf: UnitLookup;
  private readonly probe: SeatProbe;
  private readonly windowMs: number;
  private readonly bufferBytes: number;
  private link: FrameLink | null = null;
  private downSince: number | null = null;
  private windowTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly ledger: SessionLedger;
  /** 启动那一刻盘上的遗留记录（上一个接入端的会话）：`sweepLeftovers` 收它们，本进程自己起的会话不在里面。 */
  private leftovers: LedgerRecord[];
  /** 启动清扫在途：`proc.list` / `proc.attach` 等它跑完再答（认回的持久会话要在清单里，Studio 开机认领才接得回）。 */
  private sweeping: Promise<void> = Promise.resolve();
  /** 短命令这个窗口的计数（命令名 → 计数）与写摘要的计时器（见 `EXEC_SUMMARY_MS` 那段）。 */
  private readonly execStats = new Map<string, ExecStat>();
  private execTimer: ReturnType<typeof setInterval> | null = null;
  private readonly execSlowMs: number;

  constructor(private readonly opts: ProcChannelOptions) {
    if (!opts.askUrl) throw new Error("proc channel needs the cb endpoint URL (GENKIAI_INTERNAL_ASK_URL for seats)");
    const env = opts.env ?? process.env;
    this.unitOf = unitLookupByOwner(opts.config.roots);
    this.probe = opts.probe ?? sudoersProbe(env);
    // D16 的两个上限；覆盖只给冒烟（生产不设）
    this.windowMs = disconnectWindowMs(env);
    this.bufferBytes = disconnectBufferBytes(env);
    this.ledger = new SessionLedger(opts.config.dir, opts.log);
    // 4-4 · 交接来的会话（同一个进程、上一个本体的）：先收下，它们的落账不是「上一个接入端留下的」—— 不进清扫名单
    for (const h of opts.handover ?? []) this.adoptHandedOver(h);
    this.leftovers = this.ledger.load().filter((r) => !this.table.has(r.ch));
    // 链路此刻不在（旧本体刚关了它）：D16 窗口从它断开的那一刻续上 —— 新本体一直连不上也照样到点收会话
    if (opts.handover) this.startWindow(opts.handoverLinkDownAt ?? Date.now());
    this.ptyRelay = opts.ptyRelay === undefined ? resolvePtyRelay(env) : opts.ptyRelay;
    this.capabilities = ["proc.pipe", "proc.tree", "proc.stats", "proc.reap", PROC_REAP_ORPHANS, ...(this.ptyRelay ? ["proc.pty"] : [])];
    if (!this.ptyRelay) opts.log.info("pty relay unavailable: stdio \"pty\" will be refused (capability proc.pty not declared)", { script: PTY_RELAY_SCRIPT });
    // 短命令的摘要：每个窗口每个命令一行；unref —— 不拖住进程退出。换本体时 `handOver` 停表并把手里的写掉
    this.execTimer = setInterval(() => this.flushExecSummary(), opts.execSummaryMs ?? EXEC_SUMMARY_MS);
    this.execSlowMs = opts.execSlowMs ?? EXEC_SLOW_MS;
    this.execTimer.unref();
    // 接入端是 Studio 自己起的子进程（本机形态、开发态、冒烟）：它退出 = 起它的 Studio 没了，下一个 Studio 会起一个新的接入端，
    // 谁也接不回这些会话 —— 走之前整棵树收掉，不留没人管的 CLI（2026-07-10 僵尸引擎事故那一类：它与重排的队列项并发写仓库）。
    // 外面托管的接入端（pm2 / systemd）不设这个开关：会话归接入端，Studio 重启后照样接回（E3）。
    if ((env["GENKIAI_AGENT_EPHEMERAL"] ?? "").trim() === "1") process.once("exit", () => this.reapOnExit());
  }

  /** 接入端退出那一刻（只在 GENKIAI_AGENT_EPHEMERAL）：还在跑的会话整棵树 KILL。exit 回调里只能同步 —— 同步读表、同步发。 */
  private reapOnExit(): void {
    // 持久会话（dev server）不收：它归机器，下一个接入端按落账认回（落账留着）
    const running = [...this.table.values()].filter((s) => s.status === "running" && !s.persistent);
    if (!running.length) return;
    const rows = readProcessTableSync();
    for (const s of running) {
      const targets = [...new Set([...(rows ? sessionTargets(rows, s.pid) : [-s.pid]), ...s.termTargets])];
      this.opts.log.info("kill intent", { ch: s.ch, pid: s.pid, ctx: s.ctx, signal: "SIGKILL", intent: "agent_exit", signalScope: "tree", targets });
      for (const t of targets) seatSignalSync(signalUserFor(sessionSigner(s), t), t, "SIGKILL");
      this.ledger.drop(s.ch);
    }
  }

  /**
   * 启动时收掉上一个接入端留下的会话（main.ts 在连 Studio 之前发起，不等它收完）：落账里的每一条按 (pid, 启动时刻) 验身，还活着的
   * 整棵树 TERM → 等到都没了或 5 s → 对「TERM 目标 ∪ 重读的树」补 KILL，发信号之前记一行 `kill intent`（intent `agent_restart_sweep`）。
   * pid 已经被别的进程复用的（启动时刻对不上）一根手指都不碰。外面托管的接入端崩了 / 被重启，这是那些会话唯一的收尸人；
   * Studio 侧的落账接回时 attach 被拒（ENOENT），那一轮按「接入端已收掉」收尾。进程表读不到 ⇒ 记录留给下一次启动。
   */
  sweepLeftovers(): Promise<{ swept: number; skipped: number; adopted: number }> {
    const run = this.doSweep();
    this.sweeping = run.then(() => undefined, () => undefined);
    return run;
  }

  private async doSweep(): Promise<{ swept: number; skipped: number; adopted: number }> {
    const recs = this.leftovers;
    this.leftovers = [];
    if (!recs.length) return { swept: 0, skipped: 0, adopted: 0 };
    const [rows, starts] = await Promise.all([readProcessTable(), readStartTimes()]);
    if (!rows) {
      this.opts.log.warn("agent restart sweep: process table unavailable; leftover session records kept for the next start", { records: recs.length });
      return { swept: 0, skipped: recs.length, adopted: 0 };
    }
    const doomed: Array<{ rec: LedgerRecord; term: Set<number> }> = [];
    let skipped = 0;
    let adopted = 0;
    for (const rec of recs) {
      const { targets, why } = leftoverTargets(rec, rows, starts);
      if (rec.persistent) {
        // 持久会话：验过身（领头还在 = 同一个进程；领头退了、组里还有成员 = 启动器型 dev server）就认回，不收；验不过 / 早没了 ⇒ 记录作废
        if ((why === "leader" || why === "group") && this.adoptLeftover(rec, why === "leader")) {
          adopted++;
        } else {
          skipped++;
          if (why !== "gone") this.opts.log.warn("agent restart sweep: persistent session record not adopted", { ch: rec.ch, pid: rec.pid, why });
          this.ledger.drop(rec.ch);
        }
        continue;
      }
      if (!targets.length) {
        skipped++;
        if (why !== "gone") this.opts.log.warn("agent restart sweep: leftover record not touched", { ch: rec.ch, pid: rec.pid, why });
        this.ledger.drop(rec.ch);
        continue;
      }
      // pty 会话：TERM 不打中继本身（它会再转发给已经直接收到的子进程，见 ptyDeliveryTargets）；KILL 那一刀照旧含它（term 记全部目标）
      const send = rec.pty ? ptyDeliveryTargets(rec.pid, targets, rows, "SIGTERM") : targets;
      this.opts.log.info("kill intent", { ch: rec.ch, pid: rec.pid, pgid: rec.pgid, ctx: rec.ctx ?? null, signal: "SIGTERM", intent: "agent_restart_sweep", signalScope: "tree", targets: send, via: why, ...(send.length !== targets.length ? { relaySkipped: true } : {}), ...(rec.user ? { user: rec.user } : {}) });
      await Promise.all(send.map((t) => seatSignal(signalUserFor(ledgerSigner(rec, why === "leader"), t), t, "SIGTERM")));
      doomed.push({ rec, term: new Set(targets) });
    }
    if (doomed.length) {
      const deadline = Date.now() + KILL_ESCALATION_MS;
      while (Date.now() < deadline && doomed.some((d) => d.rec.user || [...d.term].some(targetAlive))) await new Promise((r) => setTimeout(r, 100));
      const again = await readProcessTable();
      for (const d of doomed) {
        const reread = again ? leftoverTree(d.rec, again) : [];
        const kill = [...new Set([...d.term, ...reread])];
        if (!d.rec.user && !kill.some(targetAlive)) continue;
        this.opts.log.info("kill intent", { ch: d.rec.ch, pid: d.rec.pid, pgid: d.rec.pgid, ctx: d.rec.ctx ?? null, signal: "SIGKILL", intent: "agent_restart_sweep", signalScope: "tree", targets: kill });
        const relayAlive = !!again?.some((r) => r.pid === d.rec.pid && !r.stat.startsWith("Z"));
        await Promise.all(kill.map((t) => seatSignal(signalUserFor(ledgerSigner(d.rec, relayAlive), t), t, "SIGKILL")));
      }
      for (const d of doomed) this.ledger.drop(d.rec.ch);
    }
    this.opts.log.info("agent restart sweep done", { swept: doomed.length, skipped, adopted });
    return { swept: doomed.length, skipped, adopted };
  }

  /**
   * 3-4 review · 认回上一个接入端的持久会话（dev server）：进程还是那一个（(pid, 启动时刻) 验过），会话表里给它一行 —— 同一个 `ch` / `tag`，Studio 按 pidfile
   * 接得回（attach / signal / stats / release 都照常）；没有子进程句柄：输出从此没有（管道随上一个接入端没了）、stdin 写不进，退出靠轮询进程表。
   * 领头已退（启动器型：真 server 留在组里）⇒ 认回成 exited（退出码不可知），组里的成员照旧经 `proc.stats` / `tree` 信号够得着。
   */
  private adoptLeftover(rec: LedgerRecord, leaderAlive: boolean): boolean {
    const buf = (): FdBuf => ({ total: 0, base: 0, len: 0, chunks: [] });
    const s: Session = {
      ch: rec.ch, pid: rec.pid, unit: rec.unit ?? null, user: rec.user, cmd: rec.cmd ?? "", startedAt: rec.startedAt ?? rec.spawnedAt, tag: rec.tag ?? {}, child: null, persistent: true, poll: null,
      status: leaderAlive ? "running" : "exited", exit: leaderAlive ? null : { code: null, signal: null, killedBy: null }, survivors: null, exitAt: leaderAlive ? 0 : Date.now(),
      out: { 1: buf(), 2: buf() }, errTail: { chunks: [], len: 0, cut: false }, attached: false, paused: false, discard: true, maxBytes: null,
      killReason: null, sent: new Map(), killTimer: null, killScope: "tree", termTargets: new Set(), releaseOnExit: false, pty: rec.pty === true, stdinEnded: true, exiting: null, oneShot: null, ctx: rec.ctx ?? null,
      routine: false,
      summarized: false,
    };
    // 认回的会话要进每一次 hello 的 sessions：按 Studio 收 hello 的同一个形状验过（shared isProcSession）—— 一条坏记录不许让每一次 hello 都被整帧丢掉
    if (channelMachine(s.ch) !== this.opts.config.machineId || !isProcSession(this.view(s))) {
      this.opts.log.warn("agent restart sweep: persistent session record skipped (does not fit a hello session)", { ch: rec.ch, pid: rec.pid });
      return false;
    }
    this.table.set(s.ch, s);
    this.ledger.keep(rec);
    if (leaderAlive) {
      s.poll = setInterval(() => {
        if (!targetAlive(s.pid)) this.adoptedGone(s);
      }, ADOPTED_POLL_MS);
      s.poll.unref();
    }
    this.opts.log.info("persistent session adopted from the ledger", { ch: s.ch, pid: s.pid, status: s.status, cmd: basename(s.cmd), ...(s.unit ? { unit: s.unit } : {}) });
    return true;
  }

  /** 认回的会话的领头没了：与子进程句柄的 close 同一条收尾（退出码 / 信号不可知）。 */
  private adoptedGone(s: Session): void {
    if (s.status !== "running") return;
    if (s.poll) clearInterval(s.poll);
    s.poll = null;
    this.onClose(s, null, null);
  }

  /** 认回的会话：我方刚发过信号 ⇒ 密集探一阵（ADOPTED_RECHECK_MS 一次、共 ADOPTED_RECHECK_MAX 次），别让退出等到下一拍轮询才被看见（Studio 那头按自己的窗口等它死）。 */
  private recheckAdopted(s: Session): void {
    if (s.child || s.status !== "running") return;
    let left = ADOPTED_RECHECK_MAX;
    const tick = (): void => {
      if (s.status !== "running") return;
      if (!targetAlive(s.pid)) return this.adoptedGone(s);
      if (--left > 0) setTimeout(tick, ADOPTED_RECHECK_MS).unref();
    };
    setTimeout(tick, ADOPTED_RECHECK_MS).unref();
  }

  // ─── Channel ────────────────────────────────────────────────────────────

  async request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    switch (t) {
      case "proc.spawn":
        this.adopt(link);
        this.spawnSession(id, frame as unknown as ProcSpawnFrame, link);
        return;
      case "proc.attach":
        await this.sweeping;
        this.adopt(link);
        this.attach(id, frame as unknown as ProcAttachFrame, link);
        return;
      case "proc.list":
        await this.sweeping;
        this.adopt(link);
        link.reply(id, { sessions: this.sessions() });
        return;
      case "proc.stats":
        this.adopt(link);
        void this.stats(id, frame as unknown as ProcStatsFrame, link);
        return;
      case "proc.reap":
        this.adopt(link);
        await this.reap(id, frame, link);
        return;
      case PROC_REAP_ORPHANS: {
        this.adopt(link);
        const check = procReapOrphansCall(frame["targets"]);
        if ("code" in check) return void link.fail(id, check.code, check.message);
        const env = this.opts.env ?? process.env;
        link.reply(id, { results: await reapLegacyOrphans(check.call.targets, { roots: this.opts.config.roots, isolation: this.opts.config.isolation, unitOf: this.unitOf, env, askUrl: this.opts.askUrl, log: this.opts.log }) });
        return;
      }
      default:
        link.fail(id, "EBADFRAME", `proc channel does not handle ${t}`);
    }
  }

  /**
   * T269 · 删项目时收掉项目在 Studio 之外的运行时挂钩（reap.ts）：判据先过（`procReapCall`：root 只认项目根名，Studio 发之前也判过同一份），
   * 路径按本机根表解析（`resolveRoot`，与 fs 通道同一份 —— 帧里没有机器路径）。永不抛：收不干净只进回执的数字。
   */
  private async reap(id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    const check = procReapCall(frame["root"]);
    if ("code" in check) {
      link.fail(id, check.code, check.message);
      return;
    }
    try {
      const target = resolveRoot(check.call.root, this.opts.config.roots);
      link.reply(id, { ...(await reapUnderRoot(target, { isolation: this.opts.config.isolation, env: this.opts.env ?? process.env, log: this.opts.log })) });
    } catch (err) {
      link.fail(id, errCode(err, "EIO"), errMessage(err));
    }
  }

  notify(t: string, frame: Record<string, unknown>): void {
    const s = this.table.get(String(frame["ch"]));
    if (!s) {
      this.opts.log.warn("proc frame for unknown session", { t, ch: frame["ch"] });
      return;
    }
    switch (t) {
      case "proc.stdin":
        return this.stdin(s, frame as unknown as ProcStdinFrame);
      case "proc.stdin-end":
        return this.stdinEnd(s);
      case "proc.resize":
        return this.resize(s, frame as unknown as ProcResizeFrame);
      case "proc.signal":
        return this.signal(s, frame as unknown as ProcSignalFrame);
      case "proc.ack":
        return this.ack(s, frame as unknown as ProcAckFrame);
      case "proc.release":
        return this.release(s);
      default:
        this.opts.log.warn("unhandled proc notify", { t });
    }
  }

  linkUp(link: FrameLink): void {
    this.adopt(link);
  }

  /** 断线：会话照跑，输出照攒；窗口从**第一次**断开算起（重连失败不重置 —— 那时 link 已是 null）。`routine` = 本机计划停机（T290：留痕落 debug）。 */
  linkDown(reason: string, routine = false): void {
    if (!this.link) return;
    this.link = null;
    for (const s of this.table.values()) {
      s.attached = false;
      this.pressure(s);
    }
    this.startWindow(Date.now());
    this.opts.log[routine ? "debug" : "info"]("disconnect window started", { reason, windowMs: this.windowMs, bufferBytes: this.bufferBytes, running: [...this.table.values()].filter((s) => s.status === "running").length });
  }

  /** D16 窗口从 `since`（链路断开的那一刻）算起；到点收掉非持久会话（`windowExpired`）。 */
  private startWindow(since: number): void {
    this.downSince = since;
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = setTimeout(() => this.windowExpired(), Math.max(0, since + this.windowMs - Date.now()));
    this.windowTimer.unref();
  }

  /** 3-7 · 诊断拉取（diag.ts）：这个会话 stderr 的尾巴（与 ack 无关）与它写过的 stderr 总长；不在会话表里 ⇒ null。 */
  stderrTail(ch: string): { tail: Buffer; total: number } | null {
    const s = this.table.get(ch);
    return s ? { tail: Buffer.concat(s.errTail.chunks), total: s.out[2].total } : null;
  }

  /** 2-1 / 2-2 · 这个通道 id 的会话此刻在这台机器上跑着吗（cb 的 `ch` 提示、`root.grant` 的目标核对都问它）。 */
  isRunning(ch: string): boolean {
    return this.table.get(ch)?.status === "running";
  }

  sessions(): ProcSession[] {
    return [...this.table.values()].map((s) => this.view(s));
  }

  /** 会话 → 清单里的一条（hello.sessions / proc.list 同形）。 */
  private view(s: Session): ProcSession {
    return { ch: s.ch, pid: s.pid, unit: s.unit, cmd: s.cmd, startedAt: s.startedAt, status: s.status, exit: s.exit, tag: s.tag, out: { "1": s.out[1].total, "2": s.out[2].total } };
  }

  // ─── 链路 ────────────────────────────────────────────────────────────────

  /**
   * 认下一条新链路。除了 linkUp，proc 请求本身也会触发：Studio 收到 welcome 就可能紧跟着发 `proc.list` / `attach`，
   * 这几帧先于 agent.ts 的 linkUp 分发（welcome 的 await 续体排在它们后面）。同一条链路再来一次是空操作 —— 否则迟到的
   * linkUp 会把刚 attach 上的会话又标成未接住。
   */
  private adopt(link: FrameLink): void {
    if (this.link === link || link.isClosed) return;
    this.link = link;
    this.downSince = null;
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    for (const s of this.table.values()) {
      s.attached = false; // 新链路上的 Studio 要先 attach（从它落库的偏移起），才开始收实时输出
      this.pressure(s);
    }
  }

  private windowExpired(): void {
    this.windowTimer = null;
    for (const s of this.table.values()) this.ctrlGone(s, "window");
  }

  private ctrlGone(s: Session, why: "window" | "buffer"): void {
    if (s.status !== "running" || s.killReason) return;
    if (s.persistent) {
      // 会话归机器：控制面失联不收它，只是攒满之后的输出丢掉（onData 已置 discard；窗口到期什么都不做）
      if (why === "buffer") this.opts.log.info("control plane unreachable: persistent session keeps running, output beyond the buffer is dropped", { ch: s.ch, pid: s.pid });
      return;
    }
    this.opts.log.warn("control plane unreachable: terminating session", { ch: s.ch, pid: s.pid, why, retained: retainedBytes(s), downForMs: this.downSince === null ? null : Date.now() - this.downSince });
    this.terminate(s, "ECTRLGONE", "SIGTERM", "tree");
  }

  // ─── spawn ───────────────────────────────────────────────────────────────

  /**
   * 2-8 · 接入端自己要起的 CLI（账号通道的登录 / codex 额度探针）：同一套席位规则与 pty 中继，但不进会话表、不落账、不经连接
   *（Studio 的对账只认自己起的会话 —— 见 internal-spawn.ts）。
   */
  spawnInternal(spec: InternalSpawnSpec): InternalChild {
    return spawnInternal(spec, { env: this.opts.env ?? process.env, askUrl: this.opts.askUrl, isolation: this.opts.config.isolation, unitOf: this.unitOf, probe: this.probe, ptyRelay: this.ptyRelay, log: this.opts.log, ledger: this.ledger });
  }

  /** 起之前就能拒的：stdio 这台机器给不了、通道不属本机、通道已占。 */
  private refuseSpawn(f: ProcSpawnFrame): { code: string; message: string } | null {
    if (f.stdio === "pty" && !this.ptyRelay) {
      return { code: "ENOTSUP", message: `stdio "pty" is not available on this machine (capability proc.pty not declared: the pty relay needs ${PTY_RELAY_SCRIPT} and python3)` };
    }
    if (f.stdio !== "pipe" && f.stdio !== "pty") return { code: "ENOTSUP", message: `stdio "${String(f.stdio)}" is not supported` };
    if (channelMachine(f.ch) !== this.opts.config.machineId) return { code: "EBADFRAME", message: `channel ${f.ch} does not belong to machine ${this.opts.config.machineId}` };
    if (this.table.has(f.ch)) return { code: "EEXIST", message: `session ${f.ch} already exists` };
    return null;
  }

  /**
   * 怎么起：seat.ts 的规则（命令表、席位身份、env 筛子）对 pty 会话一视同仁 —— 规则产出的起法再整条包进中继（pty.ts `wrapInRelay`）。
   * pty 会话另外两件：环境里没有 TERM 就给一个（界面库据它判断能力，托管的接入端进程多半没有）；真命令先在它自己的 PATH 上找得到，
   * 找不到与 pipe 会话一样当场 ENOENT —— 否则中继照样起得来、子进程 exec 失败退 127，调用方看到的是「跑了、失败了」。
   */
  private planFor(f: ProcSpawnFrame): SpawnPlan {
    const env = this.opts.env ?? process.env;
    const cmd = isEngineBin(f.cmd) ? resolveEngineBin(f.cmd) : f.cmd;
    const host = seatHostFromEnv(env, this.opts.askUrl, this.opts.config.isolation);
    // Gemini 席位（`agy`）：工作目录或参数里 `--add-dir` 的目录（各自往上到仓库根）有 CLI 不问就执行的定制就不起（gemini-workspace-check.ts）。
    // 单元身份的席位不在这里查：单元的项目目录是 0700，接入端读不了（查不了就是拒）。那一道由 genkiai-seat-run 阶段二以单元身份做：定制那一半
    // 查法相同，另多一条「上级目录是别的用户写得了的就拒」。凭据钩子只在装着的助手是带这一道的那一版时才放行单元的 agy 席位
    //（account.ts `seatRunTakesAgyToken`）
    if (basename(f.cmd) === "agy" && !seatRunsAsUnit({ projectId: f.ctx.projectId }, host, this.unitOf)) {
      const refusal = geminiSeatRefusal(f.cwd ?? process.cwd(), f.args);
      if (refusal) throw Object.assign(new Error(refusal), { code: "EPERM" });
    }
    const base = withSeatTmpRoot(f.cmd, spawnBaseEnv(env, f.env), env);
    if (f.stdio === "pty" && !base["TERM"]) base["TERM"] = PTY_DEFAULT_TERM;
    const plan = planSpawn(
      { ctx: { projectId: f.ctx.projectId }, cmd, args: f.args, cwd: f.cwd, env: base, secrets: f.secrets, account: seatAccountOf(f.tag) },
      host,
      { unitOf: this.unitOf, allowed: this.probe, ...(this.opts.credentials ? { credentials: this.opts.credentials } : {}) },
    );
    if (f.stdio !== "pty") return plan;
    if (!findExecutable(plan.command, plan.env["PATH"] ?? "/usr/bin:/bin")) throw Object.assign(new Error(`spawn ${plan.command} ENOENT`), { code: "ENOENT" });
    return wrapInRelay(plan, this.ptyRelay!, ptySpec(f.pty));
  }

  private spawnSession(id: string, f: ProcSpawnFrame, link: FrameLink): void {
    const refused = this.refuseSpawn(f);
    if (refused) {
      link.fail(id, refused.code, refused.message);
      return;
    }
    let plan: SpawnPlan;
    try {
      plan = this.planFor(f);
    } catch (err) {
      link.fail(id, errCode(err, "EPERM"), errMessage(err));
      return;
    }
    // 5-2 · 引擎席在这台机器上的工作区信任（CLI 真会读的那份配置；幂等、永不抛）—— 拆分形态下 Studio 不再替它写
    seedWorkspaceTrust(f.cmd, plan, this.opts.log);
    // T191：`kill` 宿主工具（serve-sim helper 收尾）也是我方发信号 —— 起它**之前**落一行，与 deliver 同一个名字
    const killing = hostToolKillIntent(f.cmd, f.args);
    if (killing) this.opts.log.info("kill intent", { ch: f.ch, via: "host-tool", ctx: f.ctx.projectId, signal: killing.signal, targets: killing.targets });
    let child: ChildProcess;
    try {
      // detached：自成进程组，TERM / KILL 对组发，够得着它起的整棵树
      child = spawn(plan.command, plan.args, { cwd: plan.cwd ?? undefined, env: plan.env, stdio: plan.envBlock ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"], detached: true });
    } catch (err) {
      link.fail(id, errCode(err, "EINVAL"), errMessage(err));
      return;
    }
    const pid = child.pid;
    if (pid === undefined) {
      // 起不来（ENOENT / EACCES / cwd 不在）：node 下一拍才发 error
      child.once("error", (err) => link.fail(id, errCode(err, "ENOENT"), err.message));
      return;
    }
    const buf = (): FdBuf => ({ total: 0, base: 0, len: 0, chunks: [] });
    const s: Session = {
      ch: f.ch, pid, unit: plan.unit, user: plan.user, cmd: f.cmd, startedAt: Date.now(), tag: f.tag, child, persistent: f.persistent === true, poll: null,
      status: "running", exit: null, survivors: null, exitAt: 0, out: { 1: buf(), 2: buf() }, errTail: { chunks: [], len: 0, cut: false },
      attached: true, paused: false, discard: false, maxBytes: typeof f.maxBytes === "number" ? f.maxBytes : null,
      killReason: null, sent: new Map(), killTimer: null, killScope: "tree", termTargets: new Set(), releaseOnExit: false,
      pty: f.stdio === "pty", stdinEnded: false, exiting: null,
      // 短命令（execFile 那一路）才带 maxBytes：失败行要的现场在这里记下（argv 只留开头几项）；T314 · 有汇总行的会话同样记现场（异常退那一行要它）
      oneShot: typeof f.maxBytes === "number" || f.summarized === true ? { cwd: f.cwd, args: f.args.slice(0, EXEC_ARGS_HEAD), argc: f.args.length } : null,
      ctx: f.ctx.projectId,
      routine: f.routine === true,
      summarized: f.summarized === true,
    };
    this.table.set(f.ch, s);
    // 落账（接入端崩了之后的收尸名单；持久会话则是认回的名单）：detached 起的 ⇒ 自成进程组，pgid = pid
    this.ledger.add({
      ch: s.ch, pid, pgid: pid, user: plan.user, spawnedAt: s.startedAt, startedAt: null, ctx: s.ctx, ...(s.pty ? { pty: true } : {}),
      ...(s.persistent ? { persistent: true, tag: f.tag, cmd: f.cmd, unit: plan.unit } : {}),
    });
    this.watchChild(s);
    if (plan.envBlock) {
      // genkiai-seat-run 从 fd 3 读席位 env 块到 EOF；子进程先死（sudo 拒、助手校验不过）⇒ EPIPE，吞掉
      const envPipe = child.stdio[SEAT_ENV_FD] as Writable | null | undefined;
      envPipe?.on("error", () => {});
      envPipe?.end(plan.envBlock);
    }
    // 只记名字和数量（C10）：argv 里可能有提示词。短命令与常规周期席（T309 `routine`，cron 席）的这一行落 debug（见 `EXEC_SUMMARY_MS` 那段），别的席位 / dev server 照旧 INFO
    this.opts.log[s.oneShot || s.routine ? "debug" : "info"]("session spawned", { ch: s.ch, pid, ctx: s.ctx, cmd: basename(f.cmd), argc: f.args.length, unit: plan.unit, via: plan.envBlock ? "genkiai-seat-run" : plan.user ? "sudo" : "direct", ...(s.pty ? { pty: true } : {}) });
    link.reply(id, { pid, unit: plan.unit });
  }

  /** 子进程的四个监听（起的时候、交接收下的时候各装一次；`handOver` 卸掉）。 */
  private watchChild(s: Session): void {
    const child = s.child;
    if (!child) return;
    child.stdout?.on("data", (chunk: Buffer) => this.onData(s, 1, chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onData(s, 2, chunk));
    child.stdin?.on("error", () => {}); // 子进程先死 ⇒ EPIPE；退出码才是要看的信号
    child.on("error", (err) => this.opts.log.warn("session process error", { ch: s.ch, error: err.message }));
    child.on("close", (code, signal) => this.onClose(s, code, signal));
  }

  // ─── 4-4 · 换本体时的交接（同一个进程；见文件头） ────────────────────────────────

  /**
   * 交出全部会话给新本体：卸掉监听、停掉计时器、清空会话表（之后这个实例什么也不再管：链路早已收掉，落账留在盘上归新本体）。
   * 管道先 pause 再卸 data 监听 —— flowing 模式下没有监听的 'data' 直接丢；新本体收下时 resume。必须与新本体的构造在同一拍里完成（不许 await）。
   */
  handOver(): ProcHandover {
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    const out: HandedSession[] = [];
    for (const s of [...this.table.values()]) {
      // 领头刚退、收尸还在读进程表：就地收尾（幸存者名单不等了）—— 否则那个 await 回来改的是这个旧对象，新本体手里的会话永远「在跑」
      if (s.exiting) this.finishExit(s, s.exiting.code, s.exiting.signal, s.exiting.killedBy, s.exiting.exitAt, null);
      if (!this.table.has(s.ch)) continue; // 退出即 release 的，上一句已经把它从表里拿掉了
      if (s.poll) clearInterval(s.poll);
      const escalateAt = s.killTimer ? Date.now() + KILL_ESCALATION_MS : null;
      if (s.killTimer) clearTimeout(s.killTimer);
      s.poll = null;
      s.killTimer = null;
      for (const stream of [s.child?.stdout, s.child?.stderr]) {
        stream?.pause();
        stream?.removeAllListeners("data");
      }
      s.child?.stdin?.removeAllListeners("error");
      s.child?.removeAllListeners("close");
      s.child?.removeAllListeners("error");
      out.push({
        ch: s.ch, pid: s.pid, unit: s.unit, user: s.user, cmd: s.cmd, startedAt: s.startedAt, tag: s.tag, child: s.child, persistent: s.persistent, pty: s.pty,
        status: s.status, exit: s.exit, exitAt: s.exitAt, survivors: s.survivors, out: s.out, errTail: s.errTail, maxBytes: s.maxBytes, discard: s.discard,
        killReason: s.killReason, killScope: s.killScope, sent: s.sent, termTargets: s.termTargets, escalateAt, releaseOnExit: s.releaseOnExit, stdinEnded: s.stdinEnded,
        ledger: this.ledger.recordOf(s.ch), oneShot: s.oneShot, ctx: s.ctx, routine: s.routine, summarized: s.summarized,
      });
    }
    this.table.clear();
    // 短命令的摘要不跨本体：停表，这个窗口已经记下的当场写掉（新本体从零计）
    if (this.execTimer) clearInterval(this.execTimer);
    this.execTimer = null;
    this.flushExecSummary();
    this.opts.log.info("sessions handed over to the new agent bundle", { sessions: out.length, running: out.filter((h) => h.status === "running").length });
    return { sessions: out, linkDownAt: this.link ? null : this.downSince };
  }

  /** 收下上一个本体交出的一个会话：同一个 ch / pid / 子进程句柄；未接住（新链路上 Studio 要先 attach）；收掉中的补上补 KILL 的计时器。 */
  private adoptHandedOver(h: HandedSession): void {
    const s: Session = {
      ch: h.ch, pid: h.pid, unit: h.unit, user: h.user, cmd: h.cmd, startedAt: h.startedAt, tag: h.tag, child: h.child, persistent: h.persistent, poll: null,
      status: h.status, exit: h.exit, survivors: h.survivors, exitAt: h.exitAt, out: h.out, errTail: h.errTail, attached: false, paused: false, discard: h.discard, maxBytes: h.maxBytes,
      killReason: h.killReason, sent: h.sent, killTimer: null, killScope: h.killScope, termTargets: h.termTargets, releaseOnExit: h.releaseOnExit, pty: h.pty, stdinEnded: h.stdinEnded, exiting: null, oneShot: h.oneShot ?? null,
      ctx: h.ctx !== undefined ? h.ctx : ((h.oneShot as { ctx?: string | null } | null | undefined)?.ctx ?? null),
      routine: h.routine === true,
      summarized: h.summarized === true,
    };
    this.table.set(s.ch, s);
    if (h.ledger) this.ledger.keep(h.ledger);
    this.watchChild(s);
    for (const stream of [s.child?.stdout, s.child?.stderr]) stream?.resume();
    if (s.status === "running" && !s.child) {
      // 上一个本体从落账认回的持久会话：仍靠轮询进程表看退出
      s.poll = setInterval(() => {
        if (!targetAlive(s.pid)) this.adoptedGone(s);
      }, ADOPTED_POLL_MS);
      s.poll.unref();
    }
    // 收掉途中的补 KILL 不看领头退没退：领头死于 TERM、setsid 的后代还在 —— 正是那一刀要打的（MAJOR 1）
    if (s.killReason && h.escalateAt !== null) {
      const reason = s.killReason;
      s.killTimer = setTimeout(() => void this.escalate(s, reason), Math.max(0, h.escalateAt - Date.now()));
      s.killTimer.unref();
    }
    this.opts.log.info("session taken over from the previous agent bundle", { ch: s.ch, pid: s.pid, status: s.status, cmd: basename(s.cmd), ...(s.child ? {} : { adopted: true }) });
  }

  // ─── 输出与退出 ──────────────────────────────────────────────────────────

  private onData(s: Session, fd: Fd, chunk: Buffer): void {
    // 3-3 review · `maxBytes` 卡在这一端：两个 fd 合计超过 ⇒ 只留到正好上限，停读两个管道、收掉进程 —— 经链路过来的量不超过它
    const produced = s.out[1].total + s.out[2].total;
    const overflow = s.maxBytes !== null && produced + chunk.length > s.maxBytes;
    if (overflow) chunk = chunk.subarray(0, Math.max(0, s.maxBytes! - produced));
    const b = s.out[fd];
    const off = b.total;
    b.total += chunk.length;
    if (fd === 2) pushTail(s.errTail, chunk);
    if (overflow) this.overflowed(s);
    if (s.discard) return;
    let keep = chunk;
    if (!this.link && retainedBytes(s) + chunk.length > this.bufferBytes) {
      // 断线攒满：留到正好上限、其余丢掉，收掉会话
      keep = chunk.subarray(0, Math.max(0, this.bufferBytes - retainedBytes(s)));
      s.discard = true;
      this.ctrlGone(s, "buffer");
    }
    if (keep.length) {
      b.chunks.push(keep);
      b.len += keep.length;
    }
    if (this.link && s.attached) this.sendOut(this.link, s.ch, fd, off, keep);
    if (this.link) this.pressure(s);
  }

  /** 输出超过 `proc.spawn.maxBytes`：两个管道都不再读（子进程再写就是 EPIPE），TERM → KILL 收掉，`killedBy` = PROC_OUTPUT_OVERFLOW。 */
  private overflowed(s: Session): void {
    if (s.killReason) return;
    for (const stream of [s.child?.stdout, s.child?.stderr]) stream?.destroy();
    this.opts.log.info("output over maxBytes: terminating session", { ch: s.ch, pid: s.pid, maxBytes: s.maxBytes, produced: s.out[1].total + s.out[2].total });
    this.terminate(s, PROC_OUTPUT_OVERFLOW, "SIGTERM", "tree");
  }

  /** 连着时攒满 ⇒ 停读管道（子进程写满管道就阻塞），ack 降下来再读；断着时不压 —— 攒到上限就收掉（D16）。 */
  private pressure(s: Session): void {
    if (s.status !== "running") return;
    const full = !!this.link && !s.discard && retainedBytes(s) >= this.bufferBytes;
    if (full === s.paused) return;
    s.paused = full;
    for (const stream of [s.child?.stdout, s.child?.stderr]) {
      if (full) stream?.pause();
      else stream?.resume();
    }
    this.opts.log.debug(full ? "output paused: waiting for Studio to ack" : "output resumed", { ch: s.ch, retained: retainedBytes(s) });
  }

  private sendOut(link: FrameLink, ch: string, fd: Fd, off: number, data: Buffer): void {
    // 按共享的上限切块（Studio 收到超过它的 proc.out 按坏帧丢，S5）
    for (let i = 0; i < data.length; i += PROC_OUT_FRAME_MAX_BYTES) {
      link.notify("proc.out", { ch, fd, off: off + i, data: data.subarray(i, i + PROC_OUT_FRAME_MAX_BYTES).toString("base64") });
    }
  }

  /**
   * 领头进程收尾。死于一个我方没发的信号（外杀）⇒ 先拍一张组里还活着的成员（ps 一次，只在这种少见的死法上），再交 exit ——
   * Studio 的死者行要答「它死时还有谁在跑」，从前那是 Studio 自己按 pgid 扫 ps，拆机后只有这里扫得到。
   */
  private onClose(s: Session, code: number | null, signal: NodeJS.Signals | null): void {
    const killedBy = s.killReason ?? (signal ? (s.sent.get(signal) ?? null) : null);
    const exitAt = Date.now();
    if (signal === null || killedBy !== null) return this.finishExit(s, code, signal, killedBy, exitAt, null);
    s.exiting = { code, signal, killedBy, exitAt };
    void readProcessTable().then((rows) => {
      if (!s.exiting) return; // 交接时已就地收尾（handOver）
      const survivors = rows ? rows.filter((r) => r.pgid === s.pid && r.pid !== s.pid && !r.stat.startsWith("Z")).slice(0, PROC_TREE_MAX).map(member) : null;
      this.finishExit(s, code, signal, killedBy, exitAt, survivors);
    });
  }

  private finishExit(s: Session, code: number | null, signal: NodeJS.Signals | null, killedBy: string | null, exitAt: number, survivors: ProcMember[] | null): void {
    s.exiting = null;
    s.status = "exited";
    s.exitAt = exitAt;
    s.exit = { code, signal, killedBy };
    s.survivors = survivors;
    // T292 · 每条退出行都带归属与这一生的耗时（席位会话从前两格都没有：几十秒的一轮与秒退分不出）
    const ms = Math.max(0, exitAt - s.startedAt);
    const line = { ch: s.ch, pid: s.pid, ctx: s.ctx, code, signal, killedBy, ms, ...(survivors ? { survivors: survivors.length } : {}) };
    if (!s.oneShot) this.opts.log[seatExitLevel(s.routine, killedBy, code)]("session exited", line);
    else {
      // 短命令：干净的退只进摘要（debug 行照写）；其余仍是一行 INFO，带上读得出「哪个项目、哪条子命令、它说了什么」的现场
      // T314 · 有汇总行的会话（summarized）走同一套行，但不进摘要（汇总在 Studio 的 verify 行）
      const clean = code === 0 && signal === null && killedBy === null;
      if (s.maxBytes !== null) this.countExec(s, ms, clean, code);
      if (clean) {
        this.opts.log.debug("session exited", line);
        // T316 ③ · 慢的短命令即时一行（摘要只到小时末、只有 maxMs）；有汇总行的会话（summarized）不在此列
        if (s.maxBytes !== null && ms >= this.execSlowMs) this.opts.log.info("exec slow", { ...line, cmd: basename(s.cmd), cwd: s.oneShot.cwd, args: s.oneShot.args.map((a) => redactSecrets(a).slice(0, EXEC_ARG_MAX)), argc: s.oneShot.argc });
      } else this.opts.log.info("session exited", { ...line, cmd: basename(s.cmd), cwd: s.oneShot.cwd, args: s.oneShot.args.map((a) => redactSecrets(a).slice(0, EXEC_ARG_MAX)), argc: s.oneShot.argc, stderrTail: stderrTailOf(s.errTail) });
    }
    if (s.releaseOnExit) {
      this.forget(s);
      return;
    }
    if (this.link && s.attached) this.sendExit(this.link, s);
  }

  /** 短命令的一次退出记进这个窗口的摘要（键 = 命令名：过了命令表才起得来，个数有界）。 */
  private countExec(s: Session, ms: number, clean: boolean, code: number | null): void {
    const cmd = basename(s.cmd);
    let st = this.execStats.get(cmd);
    if (!st) this.execStats.set(cmd, (st = { n: 0, nonZero: 0, maxMs: 0, ms: [], slowest: null }));
    st.n += 1;
    if (!clean) st.nonZero += 1;
    if (ms > st.maxMs) st.maxMs = ms;
    if (st.ms.length < EXEC_SAMPLES_MAX) st.ms.push(ms);
    // T316 ③ · 最慢那一次的现场（写进日志那一刻才抹凭据）
    if (!st.slowest || ms > st.slowest.ms) st.slowest = { cwd: s.oneShot?.cwd ?? null, args: s.oneShot?.args ?? [], argc: s.oneShot?.argc ?? 0, ctx: s.ctx, ms, code };
  }

  /**
   * 每个窗口一行 `exec summary { byCmd }`（这个窗口里没跑过短命令 ⇒ 不写；跑过的命令各一格），写完清零。
   * 已知缺口（没修）：只有计时器与换本体 `handOver` 调它，SIGTERM 停机不调 ⇒ 每次停机丢掉最后不满一窗的计数。
   */
  private flushExecSummary(): void {
    if (!this.execStats.size) return;
    const byCmd: Record<string, { n: number; nonZero: number; p50Ms: number; maxMs: number; slowest?: ExecSlowest }> = {};
    for (const [cmd, st] of this.execStats) {
      const sorted = st.ms.sort((a, b) => a - b);
      // T316 ③ · `slowest` = 这一窗最慢那一次（ms = maxMs）的 cwd / argv 开头 / 归属 / 退出码
      byCmd[cmd] = { n: st.n, nonZero: st.nonZero, p50Ms: sorted[Math.floor((sorted.length - 1) / 2)] ?? 0, maxMs: st.maxMs, ...(st.slowest ? { slowest: { ...st.slowest, args: st.slowest.args.map((a) => redactSecrets(a).slice(0, EXEC_ARG_MAX)) } } : {}) };
    }
    this.opts.log.info("exec summary", { byCmd });
    this.execStats.clear();
  }

  private sendExit(link: FrameLink, s: Session): void {
    const e = s.exit!;
    link.notify("proc.exit", { ch: s.ch, code: e.code, signal: e.signal, at: s.exitAt, killedBy: e.killedBy, ...(s.survivors ? { survivors: s.survivors } : {}) });
  }

  // ─── Studio 的请求 / 通知 ─────────────────────────────────────────────────

  /** 重附：`from` = Studio 自己落库的偏移，先当 ack 用（之前的丢掉），再从它起重放，退出了的补一帧 exit，最后回 status。 */
  private attach(id: string, f: ProcAttachFrame, link: FrameLink): void {
    const s = this.table.get(f.ch);
    if (!s) {
      link.fail(id, "ENOENT", `no session ${f.ch}`);
      return;
    }
    for (const fd of [1, 2] as const) {
      const from = f.from[fd === 1 ? "1" : "2"];
      const b = s.out[fd];
      dropBefore(b, from);
      let off = b.base;
      for (const c of b.chunks) {
        const end = off + c.length;
        if (end > from) {
          const skip = Math.max(from, off) - off;
          this.sendOut(link, s.ch, fd, off + skip, c.subarray(skip));
        }
        off = end;
      }
    }
    s.attached = true;
    if (s.status === "exited") this.sendExit(link, s);
    this.resumeIfDrained(s);
    this.pressure(s);
    link.reply(id, { status: s.status });
  }

  private ack(s: Session, f: ProcAckFrame): void {
    dropBefore(s.out[1], f.seen["1"]);
    dropBefore(s.out[2], f.seen["2"]);
    this.resumeIfDrained(s);
    this.pressure(s);
  }

  /**
   * 持久会话断线攒满后只丢输出、不收（`discard`）；链路回来、攒着的那一截 Studio 都 ack 掉了 ⇒ 接着留输出（5-2 review：从前 discard 一旦置上就再也
   * 不复位，dev server 的日志从那以后一个字节都到不了 Studio）。留存从流的当前长度重新起算：丢掉的那一段在偏移上是断档，Studio 按偏移看得见。
   * 认回的会话没有管道（child 为 null），没有可接着留的输出。
   */
  private resumeIfDrained(s: Session): void {
    if (!s.discard || !s.persistent || !s.child || s.status !== "running" || s.out[1].len || s.out[2].len) return;
    for (const fd of [1, 2] as const) s.out[fd].base = s.out[fd].total;
    s.discard = false;
    this.opts.log.info("persistent session output retained again (the buffer drained after the control plane came back)", { ch: s.ch, pid: s.pid });
  }

  /** 子进程的 stdin 此刻还写得进去吗（领头还在跑、管道没关）。 */
  private writableStdin(s: Session): Writable | null {
    const w = s.child?.stdin;
    return s.status === "running" && w && !w.writableEnded && !w.destroyed ? w : null;
  }

  /** pipe 会话原样写；pty 会话编成键入帧（中继的 stdin 是控制流），stdin-end 之后的丢掉。 */
  private stdin(s: Session, f: ProcStdinFrame): void {
    const w = this.writableStdin(s);
    if (!w) return;
    const data = Buffer.from(f.data, "base64");
    if (!s.pty) w.write(data);
    else if (!s.stdinEnded) w.write(ptyDataFrame(data));
  }

  /**
   * pipe 会话关 stdin。pty 会话的 stdin 同时是中继的控制流 —— 关了它就再也改不了窗口，所以只记「Studio 不再写」；也不替它给终端发 EOF
   * （终端没有「输入结束」这回事，要 EOF 就写 ^D 字节）。
   */
  private stdinEnd(s: Session): void {
    if (s.pty) s.stdinEnded = true;
    else this.writableStdin(s)?.end();
  }

  /** 改窗口：pty 会话编成改窗口帧（中继改主端 winsize，内核给前台进程组发 SIGWINCH）；pipe 会话没有终端，忽略。 */
  private resize(s: Session, f: ProcResizeFrame): void {
    if (!s.pty) return;
    this.writableStdin(s)?.write(ptyResizeFrame(f.cols, f.rows));
  }

  private release(s: Session): void {
    if (s.status === "exited") this.forget(s);
    else s.releaseOnExit = true;
  }

  /** 会话离开会话表：落账一并删掉（组里剩下的成员从此只有 Studio 的对账 / 下一次启动的清扫管 —— 与退出前 release 同义）。 */
  private forget(s: Session): void {
    if (s.poll) clearInterval(s.poll);
    s.poll = null;
    this.table.delete(s.ch);
    this.ledger.drop(s.ch);
  }

  private signal(s: Session, f: ProcSignalFrame): void {
    // 领头已退、还没 release 的会话：组里可能还有成员在跑（启动器型命令把服务留在组里自己退 0）—— 整棵树的信号照样够得着它们
    if (s.status !== "running" && f.scope === "leader") return;
    const sig = f.signal.toUpperCase();
    if (!sig.startsWith("SIG") || !(sig in osConstants.signals)) {
      this.opts.log.warn("proc.signal with unknown signal", { ch: s.ch, signal: f.signal });
      return;
    }
    const intent = f.intent.slice(0, INTENT_MAX) || "(none)";
    // 缺省整棵树：老 Studio 不带 scope，从前的「只打会话的组」是它的子集
    const scope: ProcSignalScope = f.scope === "leader" ? "leader" : "tree";
    if (sig === "SIGTERM" || sig === "SIGKILL") {
      this.terminate(s, intent, sig, scope);
      return;
    }
    s.sent.set(sig, intent);
    void this.deliver(s, sig as NodeJS.Signals, intent, scope);
  }

  /** 会话树的读数：RSS 与 CPU 是领头进程 + 全部后代之和，children 是后代（深度优先、带深度）。已经收尾的会话读的是组里剩下的。 */
  private async stats(id: string, f: ProcStatsFrame, link: FrameLink): Promise<void> {
    const s = this.table.get(f.ch);
    if (!s) {
      link.fail(id, "ENOENT", `no session ${f.ch}`);
      return;
    }
    const rows = await readProcessTable();
    if (!rows) {
      link.fail(id, "EIO", "process table unavailable (ps failed)");
      return;
    }
    // 领头已退的会话：只认组成员（pid 可能已被复用给外人，MINOR 10）
    const { root, members } = sessionTree(rows, s.pid, { leaderGone: s.status === "exited" });
    const all = root ? [root, ...members] : members;
    link.reply(id, {
      rss: all.reduce((n, r) => n + r.rssKb * 1024, 0),
      cpuMs: all.reduce((n, r) => n + r.cpuMs, 0),
      children: members.slice(0, PROC_TREE_MAX).map((r) => ({ ...member(r), depth: r.depth })),
    });
  }

  // ─── 杀树 ────────────────────────────────────────────────────────────────

  /**
   * TERM → 5 s → KILL（`first` 是 SIGKILL 时直接一刀）；KILL 沿用本次的范围，打「TERM 打过的目标 ∪ 重读的树」。第一个理由为准：
   * Studio 已在收的会话不改记 ECTRLGONE。
   */
  private terminate(s: Session, reason: string, first: "SIGTERM" | "SIGKILL", scope: ProcSignalScope): void {
    s.killReason ??= reason;
    s.killScope = scope;
    void this.deliver(s, first, reason, scope);
    if (first === "SIGTERM" && !s.killTimer) {
      s.killTimer = setTimeout(() => void this.escalate(s, reason), KILL_ESCALATION_MS);
      s.killTimer.unref();
    }
  }

  /** 升级那一刀（目标的算法在 kill-tree.ts `escalationTargets`：TERM 打过的 ∪ 重读的树、没有活的就不发）。 */
  private async escalate(s: Session, reason: string): Promise<void> {
    const targets = await escalationTargets(killTreeOf(s), s.killScope);
    if (targets) await this.deliver(s, "SIGKILL", reason, s.killScope, targets);
  }

  /**
   * T191：发信号**之前**留痕 —— 顺序是判据的一部分（信号把接入端自己带走的那类场景，只有先写下的才留得住）。一刀怎么打在 kill-tree.ts `signalTree`。
   * T309：级别看 `killIntentLevel`（常态来源落 debug）；那一行落了 debug、这一刀却有目标没送到（任何 errno，含无害的 ESRCH 竞态）⇒ 发完补一行同字段 + errno 的 INFO。
   * 每个目标各看一次（review #1）；`kill not delivered` 每个没送到的目标一行，级别照旧分「无害竞态」debug 与「要人看」WARN（会话自己的组 / 领头之外，
   * 后代的组在读表与发信号之间自己退了的 ESRCH 是无害竞态）。
   */
  private async deliver(s: Session, signal: NodeJS.Signals, intent: string, scope: ProcSignalScope, known?: number[]): Promise<void> {
    const noted: { level?: "debug" | "info"; fields?: Record<string, unknown> } = {};
    const note = (send: number[], targets: number[]): void => {
      const relaySkipped = send.length !== targets.length;
      noted.fields = { ch: s.ch, pid: s.pid, pgid: s.pid, ctx: s.ctx, signal, intent, signalScope: scope, targets: send, ...(relaySkipped ? { relaySkipped: true } : {}), ...(s.unit ? { unit: s.unit } : {}) };
      noted.level = killIntentLevel(intent, signal, relaySkipped);
      this.opts.log[noted.level]("kill intent", noted.fields);
    };
    const { send, errnos } = await signalTree(killTreeOf(s), signal, scope, note, known);
    this.recheckAdopted(s);
    const failed = send.map((target, i) => ({ target, errno: errnos[i] ?? null, own: target === -s.pid || target === s.pid })).filter((f): f is { target: number; errno: string; own: boolean } => f.errno !== null);
    if (!failed.length) return;
    // 会话自己那一刀 ESRCH 且这个会话已经退了（已有 / 即将有 `session exited` 行）= 目标先一步自己走了，无害的竞态 ⇒ debug；后代的组 ESRCH 同理（它在读表之后自己退了）。
    // EPERM 等（按单元 uid 的形态下信号发不过去）、或会话确实还在跑却对它自己的组 ESRCH ⇒ WARN。都带 errno 与目标
    const exited = (): boolean => s.status === "exited" || s.exiting !== null;
    if (failed.some((f) => f.own && f.errno === "ESRCH") && !exited()) await new Promise<void>((done) => setTimeout(done, UNDELIVERED_SETTLE_MS).unref());
    const harmless = (f: { errno: string; own: boolean }): boolean => f.errno === "ESRCH" && (!f.own || exited());
    // 验收 (1)「errno 非空仍 info」：意图行落了 debug 的那一刀，只要有目标没送到就补一行 INFO（先报要人看的那个 errno）
    if (noted.level === "debug" && noted.fields) {
      const first = failed.find((f) => !harmless(f)) ?? failed[0]!;
      this.opts.log.info("kill intent", { ...noted.fields, errno: first.errno, ...(failed.length > 1 ? { undelivered: failed.map((f) => ({ target: f.target, errno: f.errno })) } : {}) });
    }
    for (const f of failed) this.opts.log[harmless(f) ? "debug" : "warn"]("kill not delivered", { ch: s.ch, target: f.target, signal, intent, errno: f.errno });
  }
}
