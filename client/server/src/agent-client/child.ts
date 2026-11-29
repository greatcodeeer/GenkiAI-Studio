/**
 * 经接入端起进程（PROTOCOL §4.1）。`agentSpawn` / `agentExecFile` 给调用方一个 `ChildProcess` 的子集，
 * 让今天经 `tenantSpawn` / `tenantExecFile` 的调用点只换 import（1-1）；`agentAttach` 接回接入端上还活着的会话（E3）。
 *
 * 语义对齐 node：
 * - 起来之后发 `spawn`；起不来（接入端回错、链路不通）发 `error` 再发 `close`，与 node 的 ENOENT 同一条路。
 * - `proc.out` 按偏移喂给 stdout / stderr：重放里已经见过的字节剪掉，永远不倒退；喂完回 `proc.ack`（调用方同步读，推进流即落地）。
 * - `proc.exit` ⇒ `exit`，两条流读完 ⇒ `close`，然后 `proc.release`（接入端的清单里去掉这条已退出的会话）。
 * - 链路断了（进程在接入端照跑，会话归接入端）⇒ 缺省 `error(EUNREACHABLE)` + `close(null, null)`；接回靠 `agentAttach`。
 * - T347 · Studio 关停途中本机接入端自己先退了（`settleHandlesOfExitedAgent`，boot.ts 调）：它的会话接不回，句柄当场收尾，不等接回窗口。
 *
 * 1-3 加的四件：
 * - 终止带范围：`killWithIntent(sig, intent, { scope })`，缺省 `tree`（接入端在工作机上找全树），Studio 不再自己扫 ps 补刀。
 * - `stats()`：会话树的 RSS / CPU / 子进程（`proc.stats`，接入端算）；`survivors`：外杀时组里还活着的成员（`proc.exit` 带来）。
 * - `holdAcks()` / `ackTo()`：ack 改由持有方按**落库进度**发（引擎席的 seat-journal），不再「推进流即 ack」—— ack 之前的输出接入端
 *   会丢，Studio 重启后只能从落了库的偏移接回。
 * - `resumeAcrossLinks()`：链路断了不结束句柄，而是停在 `detached`，同一台机器的新链路一上来就从自己**已 ack** 的偏移
 *   `proc.attach` 接回（`reattached`）—— 不是已交付的偏移：`attach.from` 同时算一次 ack，拿已交付的去接等于替持有方 ack 了还没落库的
 *   字节，Studio 恰在这时崩了那一段就永远补不回（1-3 review MAJOR 3）。重放里已经交付过的字节由 `onOut` 按偏移剪掉，不会重复。
 *   窗口内没接回、或新链路上会话已不在 ⇒ 才按链路断处理。只给引擎席用（它的看门狗据此暂停计时，9/23 双枪事故的教训）；git 一类
 *   短命令照旧立刻失败，不挂着等。
 *
 * 与 node 不同的一处是有意的：没人听 `error` 时只记日志、不抛 —— 链路断开、接入端回错都是工作机那边的事，
 * 不能因此把 Studio 进程带倒（威胁模型 S5：异常只记错不崩；child-stdin.ts 的 EPIPE 事故同理，stdin 也自带吸收器）。
 */
import type { ExecFileOptions, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants as osConstants } from "node:os";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { PROC_OUTPUT_OVERFLOW, procStatsOf, procSurvivorsOf, type ChannelId, type Fd, type FdOffsets, type MachineId, type ProcMember, type ProcPty, type ProcSignalScope, type ProcStats } from "@genkiai-studio/shared/agent-protocol";
import { tenantEnvDelta, type TenantCtx } from "../engine/tenant-env.js";
import type { KillSource } from "../kill-intent.js";
import { createLogger } from "../log.js";
import type { AgentLinkHost } from "./link-host.js";

const log = createLogger("agent-proc");

/** 一条 `proc.stdin` 的原始字节上限（base64 后约 1.4 MiB，离帧上限很远）。 */
const STDIN_CHUNK = 1024 * 1024;
/** `execFile` 的缺省 maxBuffer（与 node 相同）。 */
const EXEC_MAX_BUFFER = 1024 * 1024;
/** `proc.stats` 的等待上限：接入端要跑一次 ps。 */
const STATS_TIMEOUT_MS = 5_000;

type State = "starting" | "running" | "detached" | "exited" | "gone";
type Pipes = [boolean, boolean, boolean];
interface ExitInfo {
  code: number | null;
  signal: string | null;
  killedBy: string | null;
  survivors?: ProcMember[];
}

/**
 * 这个 Studio 进程此刻还攥着句柄的会话（起了 / 接了、还没收到 exit、也没作废；含断线后在等接回的）。会话对账（reconcile.ts）靠它
 * 分辨「自己的」与「无主的」：对账与别的 spawn 是并发的（启动时 git 预热、预览对账都在跑；重连时新的 spawn 可能先于 proc.list 到达
 * 接入端），清单里出现一个自己刚起的会话是常态 —— 它不许被当孤儿收掉。
 */
const liveHandles = new Map<ChannelId, AgentChild>();

export function hasLiveHandle(ch: ChannelId): boolean {
  return liveHandles.has(ch);
}

/** T347 · 接入端先退时没能正常收尾的一只会话（`shutdown complete.lostSessions.sessions` 的一行）。 */
export interface LostSession {
  /** 起它时的 `ctx.projectId`（席位：`staff:<id>` / 项目 id）；接回的句柄（没经 `agentSpawn`）⇒ null。 */
  projectId: string | null;
  ch: ChannelId;
  pid: number | null;
  /** 句柄在 `detached` 里等了多久才被收尾（链路断开 → 看到接入端退出）；链路还没报断 ⇒ 0。 */
  waitedMs: number;
}

/**
 * T347 · Studio 关停途中，自己起的本机接入端（`GENKIAI_AGENT_EPHEMERAL=1`）先退了：这台机器上还攥着的非持久会话的句柄当场收尾，返回它们的清单。
 * 持久会话（dev server）的句柄不动、不进清单：会话归机器，接入端退出不收它，它没有丢。给它发 `exit` 会让预览管理器当成 dev server 崩了、
 * 删掉 pidfile（web-preview-manager.ts `watchExit`），下一个 Studio 就认领不回还活着的 dev server。它照旧停在 `detached`，随进程退出。
 * 病灶：链路一断，可接回的句柄停在 `detached` 等新链路（窗口 15 分钟），取消它的信号也推迟到接回之后才发 —— 关停的各席 `cancel()` 等的
 * 就是这只句柄的 `close`。接入端已经没了、关停中的 Studio 也不再起新的，这一等只能等到进程级 deadline。
 * `reaped` = 接入端是自己 `exit` 的（退出码是数字 ⇒ 它的 exit 回调跑了，proc.ts `reapOnExit` 已把非持久会话整树 SIGKILL）：
 *  · reaped、持有方已经在收它（关了 stdin / 发过信号：关停的各席 `cancel()`）⇒ 按事实收尾：`exit(null, "SIGKILL")`、
 *    `killedBy = "agent_exit"`，不发 `error` —— 持有方已经不看结局的类别，一次外部重启不该为每只会话各写一条 ERROR；
 *  · 其余 ⇒ 按链路断收尾（`error(EUNREACHABLE)`，与等不到接回是同一类结局）：接入端被信号杀（exit 回调没跑，会话成了孤儿）—— 结局不知道；
 *    还没人收它的会话（信号之前接入端就退了、不随关停取消的句柄）—— 结局的类别对持有方有意义（`linkOutcomeOf`：定时任务顺延、Verify 不记失败），
 *    不能换成一次 SIGKILL。
 * 真的 exit 已经到了、只是还压着的句柄（排到下一拍交付的，或等接回时收到的）按那个真的 exit 收尾，不进清单。
 */
export function settleHandlesOfExitedAgent(machineId: MachineId, agent: { pid: number | null; reaped: boolean }, now = Date.now()): LostSession[] {
  const lost: LostSession[] = [];
  for (const child of [...liveHandles.values()]) {
    const row = child.settleAfterAgentExit(machineId, agent, now);
    if (row) lost.push(row);
  }
  return lost;
}

/**
 * 2-5 · 链路那一侧的两个结果类别（PROTOCOL §2 的两个协议码）—— 不是负载自己的结局，是「这一趟没能在工作机上跑完」：
 *  - `machine_unreachable`「工作机连不上」：控制面这边没有活链路（起不来、跑到一半链路断了接不回），码 `EUNREACHABLE`；
 *  - `control_plane_unreachable`「控制面不可达」：接入端那边等不到控制面，攒满 / 超窗把会话收掉了（D16），`killedBy` / 码 `ECTRLGONE`。
 * Verify / 宿主闸 / 定时任务的结局都经这里分类（不记成 Verify 失败、不进指纹缓存、定时任务顺延不记失败）—— 判据只有这一份。
 * 入参是错误对象（看 `code`，顺着 `cause` 往上找：引擎会话把起不来 / 进程出错包成自己的错误时带着 `{ cause }`）或句柄（看 `killedBy`：
 * TenantChild / AgentChild）。`EUNREACHABLE` 只由链路本身产生（没有活链路、链路关了 —— Studio 侧 FrameLink 的 closedCode），接入端拒了
 * 一个 op（ENXIO 没配根、EACCES …）照原码走、在这里是 null：那是真失败，不许藏成一次掉线（2-5 review）。
 * `LINK_OUTCOME_TEXT` 进的是英文的运行日志 / Auto-Run 播报 / pm2 行，与左右的句子同一种语言。
 */
export type LinkOutcome = "machine_unreachable" | "control_plane_unreachable";
export const LINK_OUTCOME_TEXT: Readonly<Record<LinkOutcome, string>> = {
  machine_unreachable: "the work machine is unreachable",
  control_plane_unreachable: "the work machine lost the control plane",
};
export function linkOutcomeOf(x: unknown): LinkOutcome | null {
  let o = x as { code?: unknown; killedBy?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; o && typeof o === "object" && depth < 4; depth++, o = o.cause as typeof o) {
    if (o.code === "EUNREACHABLE") return "machine_unreachable";
    if (o.code === "ECTRLGONE" || o.killedBy === "ECTRLGONE") return "control_plane_unreachable";
  }
  return null;
}

/**
 * 会话收尾时的退出归因（3-2）：接入端替我们收掉的会话（控制面不可达超过 D16 窗口 / 攒满，`proc.exit.killedBy = ECTRLGONE`）⇒ `"ECTRLGONE"`，
 * 别的死法 ⇒ null（cli-session / codex-session 的 onClose 同一份；判据仍只有 `linkOutcomeOf`）。
 */
export function agentKilledBy(child: unknown): "ECTRLGONE" | null {
  return linkOutcomeOf(child) === "control_plane_unreachable" ? "ECTRLGONE" : null;
}

/** 跨链路接回用的两样东西（boot.ts `agentRelinker` 给）：某台机器此刻的链路、链路起来的通知。 */
export interface AgentRelinker {
  current(machineId: MachineId): AgentLinkHost | undefined;
  onUp(cb: (host: AgentLinkHost) => void): () => void;
}

/** node 的 stdio 写法 → 三个标准流各自是不是 pipe（数组里 null / undefined 与 node 一样按 pipe 算）。 */
function pipesOf(stdio: SpawnOptions["stdio"]): Pipes {
  const isPipe = (s: unknown) => s === undefined || s === null || s === "pipe" || s === "overlapped";
  if (!Array.isArray(stdio)) return isPipe(stdio) ? [true, true, true] : [false, false, false];
  return [isPipe(stdio[0]), isPipe(stdio[1]), isPipe(stdio[2])];
}

/** 信号名校验与 node 同口径（未知信号抛）；0 = 只探活，返回 null。 */
function signalName(signal: NodeJS.Signals | number): NodeJS.Signals | null {
  const table = osConstants.signals as Record<string, number>;
  if (signal === 0) return null;
  if (typeof signal === "number") {
    const name = Object.keys(table).find((k) => table[k] === signal);
    if (name) return name as NodeJS.Signals;
  } else if (signal in table) {
    return signal;
  }
  throw Object.assign(new TypeError(`Unknown signal: ${String(signal)}`), { code: "ERR_UNKNOWN_SIGNAL" });
}

function epipe(): NodeJS.ErrnoException {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
}

export class AgentChild extends EventEmitter {
  pid: number | undefined = undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdio: [Writable | null, Readable | null, Readable | null];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** 接入端替我们收掉会话时的原因（`ECTRLGONE` …）；自然退出 / 我方信号为 null。 */
  killedBy: string | null = null;
  /** 外杀时会话进程组里还活着的成员（`proc.exit.survivors`）；别的死法为空。 */
  survivors: ProcMember[] = [];
  killed = false;
  /** 偏移断档（接入端丢了一段输出）的次数；正常为 0。 */
  gaps = 0;
  /** 重放里被按偏移剪掉的字节数（接入端重连后从已 ack 的偏移起重放，[已 ack, 已交付) 这一段必然重复；`trimReplay`）。诊断 / 冒烟读。 */
  replayed = 0;
  tag: Record<string, unknown> = {};
  /** 起它时的 `ctx.projectId`（`agentSpawn` 填；接回的句柄没有 ⇒ null）。只用于归因（T347 `lostSessions`）。 */
  projectId: string | null = null;
  /** 持久会话（dev server）：接入端退出时不收它，下一个接入端按落账认回，所以接入端先退时的收尾也不碰它（`settleAfterAgentExit`）。`agentSpawn` 按选项填；接回的句柄一律按持久算（接入端重启后还在的只有它们）。 */
  persistent = false;
  /** 停在 `detached` 的起点（T347 `lostSessions.waitedMs`）；不在 detached ⇒ null。 */
  private detachedAt: number | null = null;

  private link: AgentLinkHost;
  private state: State = "starting";
  private readonly next: Record<Fd, number>;
  private readonly acked: Record<Fd, number>;
  private ackTimer: NodeJS.Immediate | null = null;
  /** ack 由持有方按落库进度发（holdAcks）：推进流不再自动 ack。 */
  private manualAck = false;
  /** 收到 exit 之后先不 release（holdRelease）：领头退了、组里还有成员的会话（启动器型 dev 命令）要留着句柄发整棵树的信号、读数。 */
  private releaseHeld = false;
  private released = false;
  private pendingExit: ExitInfo | null = null;
  /** 回执前到的 exit 已排到下一拍交付（见 begin）：此刻起它就算「已经收到 exit」。 */
  private exitScheduled = false;
  /** 「会话此刻接得上」：起来 / 接回 ⇒ true，结束 ⇒ false。起来之前与断开期间的 stdin / 信号挂在它上面。 */
  private live!: Promise<boolean>;
  private settleLive!: (ok: boolean) => void;
  private routes: Array<() => void> = [];
  private resume: { relinker: AgentRelinker; windowMs: number } | null = null;
  private resumeOff: (() => void) | null = null;
  private resumeTimer: NodeJS.Timeout | null = null;

  constructor(
    link: AgentLinkHost,
    readonly ch: ChannelId,
    readonly spawnfile: string,
    readonly spawnargs: readonly string[],
    pipes: Pipes,
    from: FdOffsets,
  ) {
    super();
    this.link = link;
    liveHandles.set(ch, this);
    this.next = { 1: from["1"], 2: from["2"] };
    this.acked = { ...this.next };
    this.armLive();
    this.stdin = pipes[0] ? this.makeStdin() : null;
    this.stdout = pipes[1] ? new Readable({ read() {} }) : null;
    this.stderr = pipes[2] ? new Readable({ read() {} }) : null;
    this.stdio = [this.stdin, this.stdout, this.stderr];
    this.bind(link);
  }

  /** 以 intent 为 `unspecified` 发信号；要留痕的调用方用 `killWithIntent`（kill-intent.ts 的纪律由接入端在发信号前落行）。 */
  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    return this.killWithIntent(signal, "unspecified");
  }

  /** `scope` 缺省 `tree`：接入端对会话的组 + 进程表里找到的后代的组发（1-3），Studio 不再自己扫 ps。 */
  killWithIntent(signal: NodeJS.Signals | number, intent: KillSource, opts: { scope?: ProcSignalScope } = {}): boolean {
    const scope = opts.scope ?? "tree";
    // 领头已退、句柄被留着（holdRelease）：组里剩下的成员还够得着 —— 只许整棵树的信号
    if (this.heldAfterExit && scope === "tree") {
      const name = signalName(signal);
      return name === null ? true : this.sendSignal(name, intent, scope);
    }
    if (this.state === "exited" || this.state === "gone") return false;
    const name = signalName(signal);
    if (name === null) return this.state === "running" || this.state === "detached";
    if (this.state !== "running") {
      // 接入端还没回 spawn / 链路断着：会话此刻够不着，信号会落空 —— 等接得上再发
      void this.live.then((ok) => ok && this.sendSignal(name, intent, scope));
      this.killed = true;
      return true;
    }
    return this.sendSignal(name, intent, scope);
  }

  /** 会话树的读数（接入端在工作机上算）；没在跑 / 超时 ⇒ null（只是现场，拿不到就不写）。 */
  async stats(): Promise<ProcStats | null> {
    const link = this.state === "running" || this.heldAfterExit ? this.wire() : null;
    if (!link) return null;
    try {
      return procStatsOf(await link.request("proc.stats", { ch: this.ch }, STATS_TIMEOUT_MS));
    } catch {
      return null;
    }
  }

  /**
   * 领头已退、被留住的句柄：组里还有没有成员。只有接入端的确定答复算数 —— 读数 ⇒ 有没有成员；`ENOENT`（接入端没有这个会话）⇒ false；
   * 那台机器此刻没有链路、问的途中链路断了、超时、读不出进程表 ⇒ null（不知道）。没留住 / 已 release / 已作废的句柄没有组可问 ⇒ false。
   */
  async groupAlive(): Promise<boolean | null> {
    if (!this.heldAfterExit) return false;
    const link = this.wire();
    if (!link) return null;
    try {
      const stats = procStatsOf(await link.request("proc.stats", { ch: this.ch }, STATS_TIMEOUT_MS));
      return stats ? stats.children.length > 0 : null;
    } catch (err) {
      return (err as { code?: unknown })?.code === "ENOENT" ? false : null;
    }
  }

  /** ChildProcess 兼容：进程不在本机，没有事件循环引用可言。 */
  ref(): void {}
  unref(): void {}

  // ─── ack 与跨链路接回（引擎席用） ─────────────────────────────────────

  /** 从此 ack 由持有方按落库进度发（`ackTo`）；已排队的自动 ack 撤掉。 */
  holdAcks(): void {
    this.manualAck = true;
    if (this.ackTimer) clearImmediate(this.ackTimer);
    this.ackTimer = null;
  }

  /** exit 之后先不 release：持有方用完（信号、读数）再 `release()`。 */
  holdRelease(): void {
    this.releaseHeld = true;
  }

  /** 让接入端从清单里去掉这条会话（已退出的立刻删；还在跑的退出即删）。只发一次。 */
  release(): void {
    if (this.released || this.state === "gone") return;
    const link = this.wire(); // 先取：置了 released 就不再按「领头已退、句柄留着」现取链路
    this.released = true;
    link?.notify("proc.release", { ch: this.ch });
  }

  /** 已交付给 stdout / stderr 的字节偏移（下一个字节的偏移）。 */
  delivered(): FdOffsets {
    return { "1": this.next[1], "2": this.next[2] };
  }

  /** 告诉接入端：这两个偏移之前 Studio 已落库，可以丢（不超过已交付的、不倒退）。 */
  ackTo(seen: FdOffsets): void {
    if (this.state !== "running") return;
    const want = { 1: Math.min(seen["1"], this.next[1]), 2: Math.min(seen["2"], this.next[2]) };
    if (want[1] <= this.acked[1] && want[2] <= this.acked[2]) return;
    const out = { 1: Math.max(want[1], this.acked[1]), 2: Math.max(want[2], this.acked[2]) };
    if (this.link.notify("proc.ack", { ch: this.ch, seen: { "1": out[1], "2": out[2] } })) Object.assign(this.acked, out);
  }

  /**
   * 链路断了不结束句柄：停在 `detached`（发 `detached`），同一台机器的新链路一上来就从已交付的偏移接回（发 `reattached`）。
   * `windowMs` 内没接回 ⇒ 按链路断收尾（与接入端的 D16 窗口对齐，它那边过了窗口也会收掉会话）。
   */
  resumeAcrossLinks(relinker: AgentRelinker, windowMs: number): void {
    this.resume = { relinker, windowMs };
  }

  // ─── 生命周期（agentSpawn / agentAttach 调） ─────────────────────────

  /**
   * 等 spawn / attach 的回执。回执之前到的 exit（attach 重放里补的那一帧）先压着，`spawn` 之后再处理；
   * `afterReply` 最后跑（agentAttach 用它补一条接入端没带的 exit）。
   */
  begin(reply: Promise<Record<string, unknown>>, afterReply?: (r: Record<string, unknown>) => Promise<void>): void {
    reply.then(
      async (r) => {
        if (this.state !== "starting") return;
        if (typeof r["pid"] === "number" && Number.isInteger(r["pid"]) && r["pid"] > 0) this.pid = r["pid"];
        this.state = "running";
        this.settleLive(true);
        this.emit("spawn");
        if (!this.stdin) this.link.notify("proc.stdin-end", { ch: this.ch });
        this.deliverEarlyExit();
        if (!afterReply) return;
        try {
          await afterReply(r);
        } catch (err) {
          log.warn("agent child post-reply step failed", { ch: this.ch, err: err instanceof Error ? err.message : String(err) });
        }
      },
      (err: unknown) => this.fail(err),
    );
  }

  /** 已经收到 exit（或句柄已作废）。 */
  get settled(): boolean {
    return this.state === "exited" || this.state === "gone" || this.exitScheduled;
  }

  /** 此刻链路断着、在等接回。领头已退、句柄留着的可接回句柄同样：那台机器此刻没有链路 ⇒ 够不着组里的成员，是「不知道」不是「没了」。 */
  get detached(): boolean {
    return this.state === "detached" || (this.heldAfterExit && !!this.resume && !this.wire());
  }

  /** 领头已退、句柄还留着（holdRelease）：没有输出可收、不接回，只剩读数 / 整棵树的信号 / release 要发。 */
  private get heldAfterExit(): boolean {
    return this.state === "exited" && this.releaseHeld && !this.released;
  }

  /**
   * 发帧的链路；没有活链路 ⇒ null。在跑的会话绑在自己那条上（断了经 detach / reattach 换绑）；领头已退、句柄留着的不再收帧、也不接回 ——
   * 可接回的（resumeAcrossLinks）按机器**现取**那台机器此刻的链路，与断线接回同一个口子（`relinker.current`）：从前抓着退出那一刻的链路，
   * 断线重连之后读数 null（巡检判死）、stop 的信号发不出去（外审 P2 #3）。
   */
  private wire(): AgentLinkHost | null {
    const link = this.heldAfterExit && this.resume ? this.resume.relinker.current(this.link.machineId) : this.link;
    return link && !link.isClosed ? link : null;
  }

  /** 接入端报会话已退出、但没带 exit 帧：由调用方补一条（agentAttach）。已经收到过就不动。 */
  noteExit(exit: ExitInfo): void {
    if (this.exitScheduled) return;
    if (this.state === "starting" || this.state === "detached") this.pendingExit ??= exit;
    else this.onExit(exit);
  }

  // ─── 接入端 → Studio ─────────────────────────────────────────────────

  private bind(link: AgentLinkHost): void {
    for (const off of this.routes.splice(0)) off();
    this.routes.push(
      link.onNotify(this.ch, (t, frame) => (t === "proc.out" ? this.onOut(frame) : t === "proc.exit" ? this.onExit(this.exitOf(frame)) : undefined)),
      link.onClose((reason) => this.lost(`agent link lost: ${reason}`)),
    );
  }

  private exitOf(frame: Record<string, unknown>): ExitInfo {
    return { code: frame["code"] as number | null, signal: frame["signal"] as string | null, killedBy: frame["killedBy"] as string | null, survivors: procSurvivorsOf(frame) };
  }

  private onOut(frame: Record<string, unknown>): void {
    if (this.state === "exited" || this.state === "gone") return;
    const fd = frame["fd"] as Fd;
    const cut = this.trimReplay(fd, frame["off"] as number, Buffer.from(frame["data"] as string, "base64"));
    if (!cut) return; // 重放里已经交付过
    const { off, data } = cut;
    if (off > this.next[fd]) {
      this.gaps++;
      log.warn("agent output gap", { ch: this.ch, fd, expected: this.next[fd], got: off });
    }
    this.next[fd] = off + data.length;
    const stream = fd === 1 ? this.stdout : this.stderr;
    if (stream && !stream.destroyed) stream.push(data);
    this.scheduleAck();
  }

  /** 重放的帧按已交付的偏移剪：整段都交付过 ⇒ null；前半交付过 ⇒ 剪掉那半；其余原样。剪掉的字节计 `replayed`。 */
  private trimReplay(fd: Fd, off: number, data: Buffer): { off: number; data: Buffer } | null {
    const next = this.next[fd];
    if (off + data.length <= next) {
      this.replayed += data.length;
      return null;
    }
    if (off < next) {
      this.replayed += next - off;
      return { off: next, data: data.subarray(next - off) };
    }
    return { off, data };
  }

  private onExit(exit: ExitInfo): void {
    if (this.state === "starting" || this.state === "detached") {
      this.pendingExit = exit;
      return;
    }
    if (this.state !== "running") return;
    this.state = "exited";
    liveHandles.delete(this.ch);
    this.exitCode = exit.code;
    this.signalCode = (exit.signal as NodeJS.Signals | null) ?? null;
    this.killedBy = exit.killedBy ?? null;
    this.survivors = exit.survivors ?? [];
    this.clearResume();
    if (!this.manualAck) this.flushAck();
    this.stdin?.destroy();
    this.emit("exit", this.exitCode, this.signalCode);
    this.endStreams(() => {
      this.emit("close", this.exitCode, this.signalCode);
      if (!this.releaseHeld) this.release();
      this.detachRoutes();
    });
  }

  /** 回执之前就到的 exit 放到下一拍再交：`tenantSpawn` 的调用方在 await 回执之后才挂 exit / close 监听，
   *  同一拍里同步发出去的 exit 会落在没人听的空档里（node 的 ChildProcess 也从不在 spawn 的同一拍里发 exit）。 */
  private deliverEarlyExit(): void {
    const early = this.pendingExit;
    this.pendingExit = null;
    if (!early) return;
    this.exitScheduled = true;
    setImmediate(() => this.onExit(early));
  }

  // ─── 失败路径 ─────────────────────────────────────────────────────────

  /** spawn / attach 被拒（errno 或 EUNREACHABLE）。 */
  private fail(err: unknown): void {
    if (this.state !== "starting") return;
    const code = (err as { code?: unknown })?.code;
    const message = err instanceof Error ? err.message : String(err);
    this.giveUp(Object.assign(new Error(message), { code: typeof code === "string" ? code : "EIO", syscall: `spawn ${this.spawnfile}`, path: this.spawnfile, spawnargs: [...this.spawnargs] }));
  }

  /** 链路断了：会话在接入端照跑。能跨链路接回的停在 detached 等；否则这个句柄到此为止。 */
  private lost(message: string): void {
    if (this.state === "running" && this.resume) return this.detach(message);
    if (this.state !== "starting" && this.state !== "running") return;
    this.giveUp(Object.assign(new Error(message), { code: "EUNREACHABLE" }));
  }

  private detach(message: string): void {
    const resume = this.resume!;
    this.state = "detached";
    this.detachedAt = Date.now();
    this.armLive();
    if (this.ackTimer) clearImmediate(this.ackTimer);
    this.ackTimer = null;
    log.info("agent session detached; waiting for the link to come back", { ch: this.ch, why: message, windowMs: resume.windowMs });
    this.emit("detached");
    this.resumeOff = resume.relinker.onUp((host) => {
      if (host.machineId === this.link.machineId && !host.isClosed) void this.reattach(host);
    });
    this.resumeTimer = setTimeout(() => {
      this.clearResume();
      if (this.state === "detached") this.giveUp(Object.assign(new Error(`${message}; not reattached within ${resume.windowMs}ms`), { code: "EUNREACHABLE" }));
    }, resume.windowMs);
    this.resumeTimer.unref();
    // 断开的那一拍新链路可能已经在了（顶替）：直接接
    const now = resume.relinker.current(this.link.machineId);
    if (now && now !== this.link && !now.isClosed) void this.reattach(now);
  }

  /**
   * 新链路上从**已 ack** 的偏移接回（attach.from 同时算一次 ack —— 只许 ack 持有方确认落了库的，见文件头）；[acked, 已交付) 这一段
   * 接入端会重放，`onOut` 按偏移剪掉。会话已不在（接入端重启过）⇒ 按链路断收尾。
   */
  private async reattach(host: AgentLinkHost): Promise<void> {
    if (this.state !== "detached" || this.link === host) return;
    this.link = host;
    this.bind(host);
    let status: unknown;
    try {
      status = (await host.request("proc.attach", { ch: this.ch, from: { "1": this.acked[1], "2": this.acked[2] } }))["status"];
    } catch (err) {
      if (this.state !== "detached" || this.link !== host) return;
      if ((err as { code?: unknown })?.code === "EUNREACHABLE") return; // 这条也断了：接着等下一条
      this.clearResume();
      this.giveUp(Object.assign(new Error(`agent session ${this.ch} could not be reattached: ${err instanceof Error ? err.message : String(err)}`), { code: "EUNREACHABLE" }));
      return;
    }
    if (this.state !== "detached" || this.link !== host) return;
    this.clearResume();
    this.state = "running";
    this.detachedAt = null;
    this.settleLive(true);
    this.scheduleAck(); // 自动 ack 的句柄：断开前还没来得及 ack 的那一截（已交付）现在补上；持有方接管 ack 的不动
    log.info("agent session reattached", { ch: this.ch, status, from: { "1": this.acked[1], "2": this.acked[2] }, delivered: this.delivered() });
    this.emit("reattached");
    this.deliverEarlyExit();
  }

  private clearResume(): void {
    this.resumeOff?.();
    this.resumeOff = null;
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

  /**
   * T347 · 见 `settleHandlesOfExitedAgent`。null = 不进清单：不是这台机器的、持久会话（不动）、已经有结局的（不动）、真的 exit 已经到了的
   *（按它收尾）。「真的 exit 已经到了」有两种：排到下一拍交付的（`exitScheduled`，见 `deliverEarlyExit`）不动，它自己会到；等接回时收到、还压在
   * `pendingExit` 里的（接回途中重放来的 `proc.exit`、`noteExit` 补的）当场交付 —— 都是接入端报来的事实，不拿一个编的结局顶掉。
   * 还在 `starting` 的不归这里：它的 spawn 请求随链路关闭被拒，走 `fail`。
   */
  settleAfterAgentExit(machineId: MachineId, agent: { pid: number | null; reaped: boolean }, now: number): LostSession | null {
    if (this.link.machineId !== machineId || this.persistent || this.exitScheduled || (this.state !== "running" && this.state !== "detached")) return null;
    const real = this.pendingExit;
    if (real) {
      if (this.state === "detached") this.settleLive(false);
      this.pendingExit = null;
      this.state = "running";
      this.onExit(real);
      return null;
    }
    const row: LostSession = { projectId: this.projectId, ch: this.ch, pid: this.pid ?? null, waitedMs: this.detachedAt === null ? 0 : Math.max(0, now - this.detachedAt) };
    if (agent.reaped && (this.killed || this.stdin?.writableEnded === true)) {
      // 接入端退出时已把这只会话整树 SIGKILL，持有方也已经在收它：按事实收尾。先放掉等接回的那一套（`live` 落 false ⇒ 压着的信号 / stdin 不再发）
      if (this.state === "detached") this.settleLive(false);
      this.pendingExit = null;
      this.state = "running";
      this.onExit({ code: null, signal: "SIGKILL", killedBy: "agent_exit" });
    } else {
      this.giveUp(Object.assign(new Error(`agent session ${this.ch} lost: the local agent${agent.pid === null ? "" : ` (pid ${agent.pid})`} exited while Studio was shutting down`), { code: "EUNREACHABLE" }));
    }
    return row;
  }

  private giveUp(err: Error): void {
    // 已经起来了的会话（链路断了）：这个句柄就此结束，与 node 的 ChildProcess 一样先 `exit` 再 `close` —— 只听 exit 的调用方
    //（web 预览的收摊、会话表清理）不能因为链路断了就永远等不到结局。起都没起来的（spawn 被拒）只有 error + close，同 node。
    const wasRunning = this.state === "running" || this.state === "detached";
    this.state = "gone";
    liveHandles.delete(this.ch);
    this.settleLive(false);
    this.clearResume();
    if (this.ackTimer) clearImmediate(this.ackTimer);
    this.ackTimer = null;
    this.stdin?.destroy();
    if (this.listenerCount("error") > 0) this.emit("error", err);
    else log.warn("agent child error with no listener", { ch: this.ch, cmd: this.spawnfile, code: (err as NodeJS.ErrnoException).code, err: err.message });
    if (wasRunning) this.emit("exit", null, null);
    this.detachRoutes();
    this.endStreams(() => this.emit("close", null, null));
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  private armLive(): void {
    this.live = new Promise((r) => (this.settleLive = r));
  }

  private makeStdin(): Writable {
    const w = new Writable({
      write: (chunk: Buffer, _enc, cb) => this.whenLive(cb, () => this.sendStdin(chunk)),
      final: (cb) => this.whenLive(cb, () => this.link.notify("proc.stdin-end", { ch: this.ch })),
    });
    // 自带吸收器：往一个链路已断 / 已退出的会话写字节必然会发生，不能升级成进程级异常（child-stdin.ts 的事故）
    w.on("error", (err: NodeJS.ErrnoException) => log.debug("agent child stdin error", { ch: this.ch, code: err.code ?? null }));
    return w;
  }

  /** 接入端回 spawn 之前 / 链路断着时写的 stdin 先压着（会话此刻够不着，发过去会落空）。 */
  private whenLive(cb: (err?: Error | null) => void, send: () => boolean): void {
    const run = (ok: boolean) => cb(ok && this.state === "running" && send() ? null : epipe());
    if (this.state === "starting" || this.state === "detached") void this.live.then(run);
    else run(this.state === "running");
  }

  private sendStdin(chunk: Buffer): boolean {
    for (let off = 0; off < chunk.length; off += STDIN_CHUNK) {
      if (!this.link.notify("proc.stdin", { ch: this.ch, data: chunk.subarray(off, off + STDIN_CHUNK).toString("base64") })) return false;
    }
    return true;
  }

  private sendSignal(signal: NodeJS.Signals, intent: string, scope: ProcSignalScope): boolean {
    const ok = this.wire()?.notify("proc.signal", { ch: this.ch, signal, intent, scope }) ?? false;
    if (ok) this.killed = true;
    return ok;
  }

  /** 同一拍里到的多段输出合成一条 ack（持有方接管 ack 之后不再自动发）。 */
  private scheduleAck(): void {
    if (this.ackTimer || this.manualAck) return;
    this.ackTimer = setImmediate(() => {
      this.ackTimer = null;
      this.flushAck();
    });
  }

  private flushAck(): void {
    if (this.ackTimer) clearImmediate(this.ackTimer);
    this.ackTimer = null;
    if (this.acked[1] === this.next[1] && this.acked[2] === this.next[2]) return;
    if (this.link.notify("proc.ack", { ch: this.ch, seen: { "1": this.next[1], "2": this.next[2] } })) Object.assign(this.acked, this.next);
  }

  /** 两条输出流收尾后回调（node 的 flushStdio：没人读的流也放水，免得 close 永远不来）。 */
  private endStreams(done: () => void): void {
    const streams = [this.stdout, this.stderr].filter((s): s is Readable => !!s);
    let left = streams.length;
    const one = () => {
      if (--left === 0) done();
    };
    if (!left) return void setImmediate(done);
    for (const s of streams) {
      if (s.closed || s.destroyed) {
        setImmediate(one);
        continue;
      }
      s.once("close", one);
      s.push(null);
      if (s.readableFlowing === null) s.resume();
    }
  }

  private detachRoutes(): void {
    for (const off of this.routes.splice(0)) off();
  }
}

function cwdOf(cwd: SpawnOptions["cwd"]): string | null {
  if (cwd instanceof URL) return fileURLToPath(cwd);
  return typeof cwd === "string" && cwd ? cwd : null;
}

/** node 的 spawn 选项 + 算增量用的基准环境（缺省 Studio 自己的，见 tenantEnvDelta）+ 1-10 的 `pty`（给了 ⇒ `stdio:"pty"`，stdout 是 pty 输出、stdin 是 pty 输入）
 *  + 2-1 的 `ch`：调用方预先分好的通道 id（执行缝要先知道 ch 才能铸绑定它的会话 token；必须是 `link.newChannelId()` 给的）
 *  + 3-3 review 的 `maxBytes`：输出（两个 fd 合计）的上限，接入端那头超了就收掉（`proc.spawn.maxBytes`；`agentExecFile` 把 `maxBuffer` 交到这里）。 */
export type AgentSpawnOptions = SpawnOptions & { envBase?: NodeJS.ProcessEnv; pty?: ProcPty | null; ch?: ChannelId; maxBytes?: number; persistent?: boolean; routine?: boolean; summarized?: boolean };

/** 1-10 · 接入端没声明 `proc.pty`：不发帧（PROTOCOL §7），当场以 EVERSION 失败 —— 调用方据此报「接入端待更新」，不退回任何变通。 */
function ptyUnsupported(link: AgentLinkHost): Error {
  return Object.assign(new Error(`the agent on machine ${link.machineId} cannot open pty sessions (capability proc.pty not declared) — the agent needs an update`), { code: "EVERSION" });
}

/**
 * `tenantSpawn` 的接入端版。`env` 按 `tenantEnvDelta` 只送增量（身份白名单等值也送）；
 * `detached` 等 node 选项不送 —— 怎么起、以谁起由接入端定（PROTOCOL §4.1），它对每个会话都自成进程组。
 */
export function agentSpawn(
  link: AgentLinkHost,
  ctx: TenantCtx,
  cmd: string,
  args: readonly string[],
  options: AgentSpawnOptions = {},
  secrets?: Readonly<Record<string, string>> | null,
  tag: Record<string, unknown> = {},
): AgentChild {
  const ch = options.ch ?? link.newChannelId();
  const child = new AgentChild(link, ch, cmd, args, pipesOf(options.stdio), { "1": 0, "2": 0 });
  child.tag = tag;
  child.projectId = ctx.projectId ?? null;
  child.persistent = options.persistent === true;
  const pty = options.pty ?? null;
  child.begin(
    pty && !link.info.capabilities.includes("proc.pty")
      ? Promise.reject(ptyUnsupported(link))
      : link.request("proc.spawn", {
          ch,
          ctx: { projectId: ctx.projectId ?? null },
          cmd,
          args: [...args],
          cwd: cwdOf(options.cwd),
          env: Object.fromEntries(tenantEnvDelta(options.env, options.envBase)),
          secrets: secrets ? { ...secrets } : null,
          stdio: pty ? "pty" : "pipe",
          pty,
          tag,
          ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}),
          ...(options.persistent ? { persistent: true } : {}),
          ...(options.routine ? { routine: true } : {}),
          ...(options.summarized ? { summarized: true } : {}),
        }),
  );
  return child;
}

/** 接入端回的会话退出记录：工作机送来的结构，逐字段验过才用（威胁模型 §4 第 4 步）。 */
function exitFromList(reply: Record<string, unknown>, ch: ChannelId): ExitInfo {
  const sessions = Array.isArray(reply["sessions"]) ? (reply["sessions"] as unknown[]) : [];
  const s = sessions.find((x) => !!x && typeof x === "object" && (x as { ch?: unknown }).ch === ch) as { exit?: unknown } | undefined;
  const e = (s?.exit && typeof s.exit === "object" ? s.exit : {}) as Record<string, unknown>;
  const strOrNull = (v: unknown) => (typeof v === "string" ? v : null);
  return { code: typeof e["code"] === "number" && Number.isFinite(e["code"]) ? e["code"] : null, signal: strOrNull(e["signal"]), killedBy: strOrNull(e["killedBy"]) };
}

/**
 * 接回接入端上已有的会话：从 `from`（Studio 自己落库的偏移）起重放，之后照常流。
 * 接入端报 `exited` 却没补 `proc.exit`（协议没写死要补）⇒ 查一次 `proc.list` 补上退出记录，免得句柄永远等不到 exit。
 */
export function agentAttach(link: AgentLinkHost, ch: ChannelId, from: FdOffsets, tag: Record<string, unknown> = {}): AgentChild {
  const announced = link.info.sessions.find((s) => s.ch === ch);
  const child = new AgentChild(link, ch, announced?.cmd ?? ch, [], [true, true, true], from);
  child.tag = tag;
  child.persistent = true;
  if (announced && announced.pid > 0) child.pid = announced.pid;
  child.begin(link.request("proc.attach", { ch, from: { "1": from["1"], "2": from["2"] } }), async (r) => {
    if (r["status"] !== "exited" || child.settled) return;
    const list = await link.request("proc.list").catch(() => ({}) as Record<string, unknown>);
    child.noteExit(exitFromList(list, ch));
  });
  return child;
}

export type AgentExecFileOptions = ExecFileOptions & { encoding?: BufferEncoding | "buffer" | null; envBase?: NodeJS.ProcessEnv };

/**
 * `tenantExecFile` 的接入端版：错误对象与 `promisify(execFile)` 同形 ——
 * 非零退出 `code` = 退出码、被信号杀 `signal` / `killed`、起不来 `code` = errno / `EUNREACHABLE`，都带 `cmd` / `stdout` / `stderr`。
 * 与 node 的一处差别：stdin 起来就关（node 的 execFile 把 stdin 留着，远端命令读 stdin 会永远挂住）。
 * `maxBuffer`（3-3 review）交给接入端当 `proc.spawn.maxBytes` —— 上限只卡在工作机那一端（stdout + stderr 合计；超了接入端停读、收掉，`killedBy` = EOVERFLOW），
 * 经链路过来的字节不超过它；这里把那个结局读成 node 的 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`。
 */
export function agentExecFile(link: AgentLinkHost, ctx: TenantCtx, file: string, args: readonly string[], options: AgentExecFileOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const maxBuffer = options.maxBuffer ?? EXEC_MAX_BUFFER;
    const child = agentSpawn(link, ctx, file, args, { cwd: options.cwd, env: options.env, envBase: options.envBase, stdio: ["ignore", "pipe", "pipe"], maxBytes: maxBuffer });
    const enc: BufferEncoding = typeof options.encoding === "string" && Buffer.isEncoding(options.encoding) ? options.encoding : "utf8";
    const killSignal = options.killSignal ?? "SIGTERM";
    const bufs = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let ex: Error | null = null;
    let killed = false;
    const kill = (intent: KillSource) => {
      killed = true;
      child.killWithIntent(killSignal, intent);
    };
    child.stdout!.on("data", (chunk: Buffer) => bufs.stdout.push(chunk));
    child.stderr!.on("data", (chunk: Buffer) => bufs.stderr.push(chunk));
    const timer = options.timeout && options.timeout > 0 ? setTimeout(() => kill("exec_file_timeout"), options.timeout) : null;
    child.on("error", (err: Error) => {
      ex ??= err;
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(bufs.stdout).toString(enc);
      const stderr = Buffer.concat(bufs.stderr).toString(enc);
      // 接入端那头按 maxBytes 收掉的（stdout / stderr 是上限以内的那一截）
      if (child.killedBy === PROC_OUTPUT_OVERFLOW) ex ??= Object.assign(new RangeError("stdout+stderr maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      if (!ex && code === 0 && signal === null) return resolve({ stdout, stderr });
      const cmd = [file, ...args].join(" ");
      const err = ex ?? Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { code, killed: child.killed || killed, signal });
      reject(Object.assign(err, { cmd, stdout, stderr }));
    });
  });
}
