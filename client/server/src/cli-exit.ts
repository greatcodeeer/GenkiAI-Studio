/**
 * T160 · **两席共用的一份 CLI 关闭契约**。
 *
 * 事故（2026-08-22T11:03:28Z / 12:15:26Z，crypto-market）：chat 席的 CLI 被杀之后只留下
 * `chat respond exit null: <300 字节 stdout 尾巴>` —— 没有 signal、没有杀手、没有 pid、
 * 没有存活时长、没有 turnId，与同秒的 `ask withdrawn` 对不上因果。
 *
 * 根因不是"少打了几个字段"，而是当时 **chat 席有它自己的一份 CLI 运行器**
 * （`chat/assistant.ts` 的 `runClaudeStreaming`，已随 2026-08-28 对话席换轨退役 ——
 * 两席现共用 `engine/cli-session.ts` 的 `CliStreamSession`），与引擎席是两套独立实现。
 * 引擎席在 T140 / T150 两轮被专门补过死亡归因，chat 席那一套从来没跟进过 —— 连
 * `child.on("close", (code) => …)` 少绑第二个形参（被信号杀死时唯一说明"怎么死的"
 * 那个值就在里面）这种最外显的形态都还在。
 *
 * 所以这里放的是**契约**、不是工具函数集：关闭事实（exitKind / 事实字段 / 现场）只有
 * 这一份。换轨后两席共用同一条传输，契约从"两套运行器各自接它"收敛为"传输自带" ——
 * 下一次补字段时，结构上已不存在"另一席默默落后一轮"的形态。
 */
import { hostSnapshot, noteUnattributedExit, signalOfExit } from "./engine/exit-incident.js";
import { lookupKillIntent, type KillSource } from "./kill-intent.js";

/**
 * **我方杀法**的归因枚举。
 *
 * T191 · 这段头注从前写的是「它为 null 只说明『不是我们杀的』」——**那句话在代码里从未被兑现**。
 * 前七个取值的唯一写者是被杀会话**自己那个实例**的 cancel/idle/stall（`cli-session.ts` 内四处），
 * 所以 `null` 真正的语义只是「不是这个实例自己 cancel 的」；而 Studio 还有十几条**不经该实例**
 * 的发信号路径（孤儿清扫 / 协调重启 / 自更新 / 各类超时），它们杀出来的死法与真外杀在死者侧
 * 逐字同形（2026-08-29T22:14 事故即此形：`killedBy:null exitKind:"unattributed"`，而当日日志里
 * kill-intent 零条，杀手只能排除法猜）。
 *
 * 现在补上后一半：`KillSource` 是**杀手侧**登记过的来源（见 `kill-intent.ts`）。
 * `cliExitFacts` 在判到 `unattributed` 时回查那份账本，**窗口内且目标 pid 在册**才升格为具名值；
 * 命不中仍如实 `unattributed` + 现场（`cliExitForensics`）—— 真外杀不许编。
 */
/** `ECTRLGONE`（3-2）：不是 Studio 杀的 —— 接入端因控制面不可达超过 D16 窗口 / 攒满把会话收掉（PROTOCOL §2；判据 `linkOutcomeOf(child)`）。 */
export type CliKilledBy = "cancel" | "idle" | "stall" | "watchdog" | "user_stop" | "dispose" | "restart_shutdown" | KillSource | "ECTRLGONE";

/** 这次退出**归谁**。我方杀法自带归因；`clean` 是干净退出；剩下的就是 `unattributed`。 */
export type CliExitKind = "clean" | "process_error" | "unattributed" | CliKilledBy;

export interface CliExitInput {
  /** Node `close` 事件的第一个形参。被信号杀死时为 `null`。 */
  code: number | null;
  /** Node `close` 事件的**第二个**形参 —— chat 席从前根本没绑它，本 item 的最外显那一处。 */
  signal: NodeJS.Signals | null;
  /**
   * **这个实例自己**的杀法（cancel/idle/stall…）；`null` 只说明"它没自杀"——
   * T191 起**不再等于"不是我们杀的"**：Studio 另有十几条不经该实例的发信号路径，
   * 它们由 `kill-intent.ts` 的账本认领（见 `cliExitFacts`），认不回来才是 `unattributed`。
   */
  killedBy: CliKilledBy | null;
  /** spawn 本身就失败了（没起来 ≠ 被杀，见 review#2 F2 的分辨）。 */
  procError?: string | null;
  pid: number | null;
  /** spawn 时刻（`Date.now()`）；0 = 没记，`uptimeMs` 据此如实留空而不是编 0。 */
  spawnedAt: number;
}

/** 一次关闭的七项进程事实 —— 两席的关闭行都按这一份写。 */
export interface CliExitFacts {
  code: number | null;
  signal: NodeJS.Signals | null;
  killedBy: CliKilledBy | null;
  exitKind: CliExitKind;
  pid: number | null;
  uptimeMs: number | null;
  /** T191 · 升格自杀手侧账本时带上那条 kill-intent 的身份（未升格时缺席，不是 null）。 */
  killIntent?: { source: KillSource; reason: string; signal: NodeJS.Signals; ageMs: number };
}

/**
 * 三问分开：spawn 就没起来 → `process_error`；我方杀法自带归因 → 那个名字；
 * `code === 0` → `clean`；**剩下的一律 `unattributed`** —— 那是"没人认领"那一档。
 *
 * chat 席的 `exit null` 正落在最后这一路：它的取消/关停都会先登记 `killedBy` 并在
 * close 里短路成 `chat turn cancelled`，所以能走到这里的 `code === null` 按构造
 * 就是**未登记的外部信号**（OOM killer / 运维 / 父进程），不是普通非零退出。
 */
export function classifyCliExit(input: Pick<CliExitInput, "code" | "killedBy" | "procError">): CliExitKind {
  if (input.procError) return "process_error";
  if (input.killedBy) return input.killedBy;
  return input.code === 0 ? "clean" : "unattributed";
}

export function cliExitFacts(input: CliExitInput, now: number = Date.now()): CliExitFacts {
  const base = classifyCliExit(input);
  // T191 · **死者回查杀手**。只在判到 `unattributed` 时查（我方自杀路径已经写得出 killedBy，
  // 不需要也不该被账本覆盖）。命中判据是**窗口内 + 这个 pid 真的在册**两条 —— 只看时间窗
  // 会把真外杀误指成我方杀法，那比不归因更糟：事故当场被引向错误的方向。
  // 带上**观察到的死法**：`signalOfExit` 从 code 143 这类形态也解得出 `SIGTERM`。
  // 只发过 SIGTERM 而它死于 SIGKILL ⇒ 那一刀不是我们的（我方升级杀两段各记一条，不会漏认）。
  const observed = signalOfExit(input.code, input.signal).signalName;
  const intent = base === "unattributed" ? lookupKillIntent(input.pid, now, observed) : null;
  return {
    code: input.code,
    signal: input.signal,
    killedBy: intent ? intent.source : input.killedBy,
    exitKind: intent ? intent.source : base,
    pid: input.pid,
    uptimeMs: input.spawnedAt > 0 ? Math.max(0, now - input.spawnedAt) : null,
    // 升格时把杀手侧那条行的身份带过来：读死者行的人不必再去翻杀手行做对拍
    ...(intent ? { killIntent: { source: intent.source, reason: intent.reason, signal: intent.signal, ageMs: Math.max(0, now - intent.at) } } : {}),
  };
}

/**
 * 现场与批次 id **只在 `unattributed` 这一路取**：我方杀法已归因、干净退出无可归因之事，
 * 在正常路每轮多取一次宿主读数就是白白的稳态噪音（T150 的负边界，两席同守）。
 *
 * 这一路正是本 item 的实质：`SIGKILL` + `hostFreeMb` 接近 0 指向 OOM killer，
 * `SIGTERM` 指向有人/有脚本发了 TERM —— 缺了这些，一整类外部致死原因在生产上不可辨认。
 */
export function cliExitForensics(facts: CliExitFacts): Record<string, unknown> | null {
  // 闸与取值**写成同一个表达式**（T150 K0c 的形状）：早退式的写法把两者拆成两句之后，
  // 「在闸外多取一次现场」就成了一个改一行就能犯、而守卫看不见的错。
  return facts.exitKind === "unattributed"
    ? { ...noteUnattributedExit(), ...signalOfExit(facts.code, facts.signal), ...hostSnapshot() }
    : null;
}

/** 关闭事实的单行人读串（进 Error message，编排器/通告那一层的失败原因来源）。 */
export function describeCliExit(facts: CliExitFacts, forensics: Record<string, unknown> | null = null): string {
  const parts = [
    `code=${facts.code}`,
    `signal=${facts.signal ?? "none"}`,
    `killedBy=${facts.killedBy ?? "none"}`,
    `exit=${facts.exitKind}`,
    `pid=${facts.pid ?? "?"}`,
    `uptimeMs=${facts.uptimeMs ?? "?"}`,
  ];
  if (forensics) parts.push(`signal_seen=${forensics["signalName"] ?? "no"}`, `incident=${forensics["incident"]}#${forensics["nth"]}`);
  return parts.join(", ");
}

/**
 * **头尾双留**的输出缓冲（本 item 要求②）。
 *
 * 从前 chat 席的失败原因是 `slice(-300)` —— 只有尾巴。而子进程输出里最有诊断力的一段
 * 恰恰在**头部**：首条错误行、栈顶、CLI 自己吐的那句 usage/auth 提示。只留尾又会丢掉
 * 真正的失败尾音，所以两头都留，中间省了多少字符如实标出，不假装是连续文本。
 */
export class HeadTailBuffer {
  private head = "";
  private tail = "";
  private total = 0;
  private nonBlank = false;

  constructor(private readonly headCap = 500, private readonly tailCap = 300) {}

  push(text: string): void {
    if (!text) return;
    this.total += text.length;
    if (!this.nonBlank && text.trim()) this.nonBlank = true;
    if (this.head.length < this.headCap) this.head = (this.head + text).slice(0, this.headCap);
    this.tail = (this.tail + text).slice(-this.tailCap);
  }

  /** 有没有非空白内容 —— 「stderr 空时拿 stdout 兜底」那条老判据问的就是它（T59）。 */
  get hasText(): boolean {
    return this.nonBlank;
  }

  get length(): number {
    return this.total;
  }

  /** 头 + 尾；全文放得下时原样返回，头尾相接（无省略）时也不插省略标记。 */
  render(): string {
    if (this.total <= this.head.length) return this.head;
    const rest = this.total - this.head.length; // 头部之后还有多少字符
    if (rest <= this.tail.length) return this.head + this.tail.slice(this.tail.length - rest);
    return `${this.head}…[+${this.total - this.head.length - this.tail.length}]…${this.tail}`;
  }
}

/**
 * T186 · **服务归属身份**——退出行专用，答的是「这个进程在为谁服务」，而不是
 * 「此刻有没有轮在途」。
 *
 * 为什么必须分成两问：引擎席/staff 席的 CLI 进程**跨轮复用、轮间空转**
 * （`ProjectSessionManager.ensureStream` 命中存活流就不重建），活读数
 * （`opts.currentTurnId()`）在空转窗口如实返回 null —— 而**恰恰是**被外部信号杀死的那一行
 * 最需要指回归属。2026-08-27 事故原文：`CLI closed {projectId:"genkiai-main",turnId:null,
 * …,exitKind:"unattributed",uptimeMs:2391417}` —— 进程整整 40min 都在为 grade 相位的
 * `tmtar3pnf-3` 服务，日志却一个字都答不上来。
 *
 * **归属记在这一个共用件里，不摊派给各持有方各写一份** —— 摊派过一次的代价就摆在眼前：
 * T160 把现场补给了 chat 席，引擎席默默落后一轮，于是有了本 item。放在这里意味着任何
 * 持有方（`CliStreamSession` / `CodexAppSession` / 将来新增的席）自动都对：它们只需
 * 在起轮时 `note()`、在退出行摊开 `fields()`。
 */
export interface ServedIdentityOpts {
  projectId?: string;
  /** 活读数：此刻在途的那一轮（没有则 null）。语义**不变** —— MCP 告警等调用点要的正是它。
   *  与 `CliStreamOptions` 同步为**必填**（T186 review#1 F2）：漏给的持有方要当场 tsc 红。 */
  currentTurnId: () => string | null;
  /** 编排相位（引擎席给；chat/staff 席没有这回事，不给）。 */
  phaseOf?: () => string | null;
}

export class ServedIdentity {
  private servedTurnId: string | null = null;

  constructor(private readonly opts: ServedIdentityOpts) {}

  /** 起轮的那一刻活读数一定准，记下来——空转窗口里的退出行靠它答归属。 */
  note(): void {
    // 运行期仍用 `?.()`：类型上它是必填（漏给的持有方 tsc 当场红），但**打日志的路径绝不
    // 该因为一个夹具没给回调就把会话打崩** —— 闸归 tsc，运行期只求如实。
    const live = this.opts.currentTurnId?.() ?? null;
    if (live) this.servedTurnId = live;
  }

  /** 退出行的身份三件套：项目 / 轮 / 相位。 */
  fields(): Record<string, unknown> {
    const live = this.opts.currentTurnId?.() ?? null;
    const phase = this.opts.phaseOf?.() ?? null;
    return {
      projectId: this.opts.projectId ?? null,
      // 活轮优先（在途被杀时它最准）；空转窗口回落到「最近服务过的那一轮」。
      turnId: live ?? this.servedTurnId,
      // 这一格让读日志的人分得清「当时真在跑」与「空转时被杀，这是它上一轮」——
      // 不标的话两种形态长得一模一样，归因会被读成事实错误。
      ...(live === null && this.servedTurnId !== null ? { turnIdFrom: "served" as const } : {}),
      ...(phase ? { phase } : {}),
    };
  }
}
