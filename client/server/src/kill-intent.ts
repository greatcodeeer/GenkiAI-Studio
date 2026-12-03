/**
 * **杀手侧留痕 —— 所有主动发信号路径共用的一份记录点**（T191）。
 *
 * 病灶（AUDIT `010c7861`）：2026-08-29T22:14:45 两席同窗被 SIGTERM，死者行字段全
 * （`incident:x1t0l-1 nth:1/2`、`signalled/signalName`、rss/load 现场），却 **±30 分钟内
 * Studio 侧零重启痕迹** —— 当日 out 档 140 处 kill 字样 **100% 在死者侧**，kill-intent 0 条。
 *
 * 根因不是"某条路径忘了打日志"，而是**退出归因是单侧的：只有死者，没有杀手**。
 * `killedBy` 的唯一写者是被杀会话**自己那个实例**的 cancel/idle/stall（`cli-session.ts` 内四处），
 * 而 Studio 所有主动发信号的路径都**绕过那个实例**、直接对 pid/pgid 发信号，且发信号前一个字
 * 不写。于是 `cli-exit.ts` 里那句「`killedBy` 为 null 只说明『不是我们杀的』」**从未被兑现**：
 * 它真正的语义是"不是这个实例自己 cancel 的"，而"我方另一条路径杀的"与真外杀在死者侧**逐字同形**。
 *
 * ## 两件事，缺一不可
 *
 * 1. **发信号之前**留痕（`noteKillIntent`）。"之前"是硬要求：顺序反了的话，
 *    信号把自己（或把记录点所在进程）打死的那一类场景就正好没有留痕 —— 而那正是最需要它的场景。
 * 2. **死者回查杀手**（`lookupKillIntent`，由 `cli-exit.ts` 在 `unattributed` 时调用）：
 *    **窗口内 + 目标 pid 真的在册**才升格为具名 `killedBy`；两者缺一即如实 `unattributed`。
 *    只看时间窗会把真外杀误指成我方杀法 —— 那比不归因更糟（事故当场被引向错误的方向）。
 */
import { isRoutineKillIntent, ROUTINE_KILL_INTENTS } from "@genkiai-studio/shared/agent-protocol";
import { createLogger } from "./log.js";

const log = createLogger("kill");

/**
 * **谁发的**。枚举而不是自由字符串：读日志的人要能穷举"Studio 会在什么情况下杀东西"，
 * 而新增一条杀树路径时，作者必须先在这里给自己起个名字 —— 那一步就是本 item 要建立的纪律。
 */
export type KillSource =
  | "seat_tree_kill"            // 会话自己的升级杀（cancel/idle/stall 的落地手段，CliStreamSession）
  | "codex_tree_kill"           // 同上，codex app-server 席
  | "gemini_tree_kill"          // 同上，Gemini ACP 席
  | "orphan_sweep"              // 1-3 · 接入端会话对账：清单里 Studio 不认识的会话（没有落账 / 不是认得的预览）⇒ 整棵树收掉 + release
  | "restart_studio"            // 协调重启：给 Studio 自己发 SIGINT
  | "host_update"               // 自更新流程的子进程超时
  | "web_preview_stop"          // web 预览会话收摊
  | "anomaly_triage_timeout"    // 自动发现 Bug 的 triage 子进程超时
  | "meeting_summarize_timeout" // 会议纪要子进程超时
  | "panel_draw_timeout" // T351 · HTML 面板的绘制会话超时
  | "meetbot_brain_timeout" // T351 · Teams 参会的会议大脑一次思考超时 / 会议结束时中止
  | "verify_script_timeout"     // 宿主 verify 脚本超时
  | "gate_host_timeout"         // 闸宿主子进程超时
  | "backup_timeout"            // 备份子进程超时
  | "usage_probe_settle"        // 用量探针**健康收尾**：问到 rateLimits 之后亲手收掉 app-server（常态）
  | "usage_probe_timeout"       // 用量探针子进程超时（timer 那一支）
  | "usage_probe_failed"
  | "gate_host_abort"           // gate-host 子进程被 caller 中止（stop/pause）—— 与真超时分家（T208）        // 用量探针非超时失败：子进程早退 / JSON-RPC 报错
  | "cli_login_stop"            // 交互式 CLI 登录会话收摊
  | "unit_helper_stop"          // 单元常驻文件助手（units/fs.ts）收摊：stdin 关了还不退的兜底 SIGKILL
  | "project_delete_reap"      // 删项目时收掉 cwd / argv 还在项目目录下的存活进程（T269）：信号由接入端发（`proc.reap`，agent/src/reap.ts 的 kill intent 行写同一个名字）
  // ── 1-1 · 经接入端发的信号（`proc.signal.intent`；接入端在发之前也落一行）──
  | "exec_file_timeout"         // tenantExecFile（agentExecFile）超过 options.timeout
  | "local_agent_stop"          // Studio 收摊时停本机接入端子进程（SIGTERM → 宽限 → SIGKILL）
  | "unspecified";              // AgentChild.kill() 的缺省（调用方没给意图）—— 本仓代码一律走 killWithIntent / killTenant，不该用到它

/** 一次发信号的意图。`pids` 是**具体目标**（死者回查靠它），`pgids` 是组信号的目标。 */
export interface KillIntent {
  source: KillSource;
  /** 人读的原因（"idle ttl" / "restart services" / "run timeout 600s"…）。 */
  reason: string;
  /** 具体目标 pid —— **死者只认这一格**（组信号也要把已知的根 pid 填进来，否则查不着）。 */
  pids?: readonly number[];
  /** 组信号的目标 pgid（只进日志，不参与命中判定：pgid 与死者 pid 不同名）。 */
  pgids?: readonly number[];
  /** 有项目归属时带上（引擎/对话席）。 */
  projectId?: string | null;
  /** T206 · 可选的结构化上下文（探针行带 key/elapsedMs 这类）。**只在给了的行**摊开 ——
   *  其他 source 的行字段集合必须逐字节不变（rubric R3 红线②：谁把它无条件摊进公共拼装，
   *  非探针行就会多出字段，当场红）。 */
  detail?: Readonly<Record<string, KillIntentDetailValue>>;
  /** T318 · 这一刀本身是常态（source 不在 ROUTINE_KILL_INTENTS 也算）：我方关停本机接入端的那一下 SIGTERM —— 它的结果并进
   *  `shutdown complete.agent`。同一个 source 宽限后补的 SIGKILL 不带它，仍 info。 */
  routine?: boolean;
}

/** detail 的值：标量，或一层只含数字 / 布尔 / null 的分段表（T311 ① 自重启的 `prep`；release 模式 `prep: null`）。 */
export type KillIntentDetailValue = string | number | null | Readonly<Record<string, number | boolean | null>>;

/**
 * 回查窗。与 `EXIT_INCIDENT_WINDOW_MS` 同宽（5s）：信号发出到子进程 `close` 事件之间只隔
 * 一次进程收尾，5s 足够宽；再宽就开始有"上一次杀的账被这一次的死者认领"的风险。
 * `STUDIO_KILL_INTENT_MS` 是测试缝（冒烟压到几百毫秒）；生产不设。每次调用都读。
 */
export function killIntentWindowMs(): number {
  const v = Number(process.env["STUDIO_KILL_INTENT_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 5_000;
}

/**
 * 哪些来源属于"常态"—— 逐条 INFO 只会复现 T189 的刷屏。集合与理由在 shared `ROUTINE_KILL_INTENTS`（T309：接入端 `agent.proc` 的
 * `kill intent` 用同一份，两端不各抄一份）。实测用量探针曾以 `usage_probe_timeout` 之名占掉 24h 窗口 928 条 INFO 里的 119 条
 * （≈244 条/天，AUDIT `43e996f9`）—— 那是名字错、级别跟着错；`usage_probe_timeout` / `usage_probe_failed` 是异常，仍走 info。
 * 下面这一行只做编译期核对：集合里每个名字都得是一个 `KillSource`（改名 / 删来源时这里先红）。
 */
void (ROUTINE_KILL_INTENTS satisfies readonly KillSource[]);

interface Entry extends KillIntent {
  at: number;
  signal: NodeJS.Signals;
  /**
   * review#1 [major] · **送达了才算数**。记账发生在发信号**之前**（顺序是判据的一部分），
   * 但"打算杀"不等于"杀成了"：sudo 无权、目标早没了、pgid 写错 —— 这些路径把异常吞掉之后，
   * 一条**从未送达**的意图会留在账本里，去认领同一个 pid 之后**真正的外杀**，
   * 顺带把 `unattributed` 那一路的 incident 与死亡现场一起吞掉。那比不归因更糟。
   *
   * audit#1 [major]（2026-08-31）· 回执**按 pid 记，不按批记**：一批多目标时任一成功就把
   * 整批标成已送达，杀失败却仍活着的那个 pid 之后被真外杀，会被这条意图误认领 ——
   * 与上一段是同一病灶的另一半。条目落账即空集，发送方逐 pid 回填；回查只认**该 pid** 在册。
   */
  deliveredPids: number[];
}

/** `noteKillIntent` 的回执：发完信号拿它回填送达结果。 */
export interface KillIntentHandle {
  readonly seq: number;
}

/** 滚动窗账本（模块级，照 `engine/exit-incident.ts` 的形状）。只留窗内的，不无限长。 */
let ledger: Entry[] = [];
let entrySeq = 0;
/** 回执 → 条目。用 WeakMap 而不是把 seq 塞进 Entry：seq 是回执的事，不该出现在日志载荷里。 */
const seqOf = new WeakMap<Entry, number>();

/**
 * **发信号之前**调用：写一条 kill-intent 行并记进账本。
 *
 * 一次性的一行，级别由这里的 `routine` 判（写点就地，见下）：常态的席位树杀（shared `ROUTINE_KILL_INTENTS`）降 debug —— 它们的死者行
 * 自带 `killedBy`，不需要杀手侧再占默认通道；调用方自报 `routine` 的那一刀（T318：我方关停本机接入端的 SIGTERM，
 * 结果在 `shutdown complete.agent`）同样 debug；其余来源（孤儿清扫、自更新、协调重启、各类超时、宽限后补的 SIGKILL）
 * 一律 info：它们正是从前只能靠排除法猜的那一类。
 */
export function noteKillIntent(intent: KillIntent, signal: NodeJS.Signals, now: number = Date.now()): KillIntentHandle {
  const entry: Entry = { ...intent, at: now, signal, deliveredPids: [] };
  ledger.push(entry);
  const seq = ++entrySeq;
  seqOf.set(entry, seq);
  // 顺手回收过期条目：账本只服务"最近一次杀"的回查，留着旧的既没用又会让回查变慢。
  const cutoff = now - killIntentWindowMs();
  if (ledger.length > 32) ledger = ledger.filter((e) => e.at >= cutoff);
  // T191 · `routine` = 这次杀的死者行本来就写得出 `killedBy`（或调用方自报、结果另有终局行承载）⇒ debug；其余来源留 info
  const routine = intent.routine === true || isRoutineKillIntent(intent.source);
  log[routine ? "debug" : "info"]("kill intent", {
    source: intent.source,
    reason: intent.reason,
    signal,
    ...(intent.projectId ? { projectId: intent.projectId } : {}),
    ...(intent.pids?.length ? { pids: [...intent.pids] } : {}),
    ...(intent.pgids?.length ? { pgids: [...intent.pgids] } : {}),
    ...(intent.detail ?? {}),
  });
  return { seq };
}

/**
 * 发完信号回填**送达结果**（未回填成功的 pid 永不参与回查）。
 * 与 `noteKillIntent` 分成两步、而不是"发成功了再记"，是因为**先留痕**是判据的一部分：
 * 信号把本进程打死的那一类场景，只有"发之前就写下来"才有痕迹。
 *
 * @param pids 这次回执覆盖的目标；缺省 = 条目在册的全部 pids（单目标调用方的既有形状不变）。
 *   多目标的发送方**逐 pid 回填**（audit#1 [major]：任一成功盖全批 = 误归因 + 吞取证）。
 */
export function confirmKillIntent(handle: KillIntentHandle, ok: boolean, pids?: readonly number[]): void {
  if (!ok) return; // 没送达就不进册（多次回填是并集，false 不需要撤销什么）
  for (const e of ledger) {
    if (seqOf.get(e) !== handle.seq) continue;
    for (const p of pids ?? e.pids ?? []) if (!e.deliveredPids.includes(p)) e.deliveredPids.push(p);
    return;
  }
}

/**
 * 死者回查：这个 pid 在窗口内**被我们点过名**吗？
 *
 * 命中判据是**窗口 + pid 在册**两条，不是"最近有过一次杀"。只看时间窗的实现会把真外杀
 * 误指成我方杀法 —— rubric R2 的第二局就是钉这一发的。
 */
export function lookupKillIntent(
  pid: number | null,
  now: number = Date.now(),
  observedSignal: string | null = null,
): (KillIntent & { at: number; signal: NodeJS.Signals }) | null {
  if (pid === null) return null;
  const cutoff = now - killIntentWindowMs();
  // 由新到旧：同一 pid 在窗内被点过两次时，认最近那一次。
  for (let i = ledger.length - 1; i >= 0; i--) {
    const e = ledger[i]!;
    if (e.at < cutoff) continue;
    if (!e.pids?.includes(pid)) continue;             // 目标不在册 ⇒ 不是它
    if (!e.deliveredPids.includes(pid)) continue;     // **这个 pid** 没送达 ⇒ 不许认领它（按批记会误认领）
    // 死法要对得上：我们只发过 SIGTERM，而它是被 SIGKILL 打死的 ⇒ 那一刀不是我们的。
    // （我方的升级杀两段各记一条意图，SIGTERM/SIGKILL 都能各自对上，不会因此漏认。）
    if (observedSignal && observedSignal !== e.signal) continue;
    return e;
  }
  return null;
}

/** 冒烟注入缝：账本是模块级的，跨场景必须能清干净（与 `resetExitIncidentsForTest` 同理）。 */
/**
 * T224 · 关停归因：这次送到**本进程**的信号是不是 owner 的 Restart services（`main-project-restart.ts` 以
 * `restart_studio` + `pids:[process.pid]` 入账并 confirm）。账本里没有已送达的意图 ⇒ 外部（pm2 CLI / 人手 kill）。
 * 关停两行（`received …` / `shutdown complete`）都带它，pm2.log 里那些无归因的 Stopping 从此在 Studio 侧分得开。
 */
export function shutdownOrigin(
  pid: number,
  signal: NodeJS.Signals,
  now: number = Date.now(),
): { origin: "owner_restart" | "external"; intentSource?: KillSource; restartMode?: string } {
  const hit = lookupKillIntent(pid, now, signal);
  if (!hit) return { origin: "external" };
  // T260(3) · 重启行带路径：build（母舰整轮 build）/ release（租户机自更新只重启）—— 意图入账时由 main-project-restart 放进 detail
  const mode = hit.source === "restart_studio" ? hit.detail?.["restartMode"] : undefined;
  return { origin: hit.source === "restart_studio" ? "owner_restart" : "external", intentSource: hit.source, ...(typeof mode === "string" ? { restartMode: mode } : {}) };
}

export function resetKillIntentsForTest(): void {
  ledger = [];
  entrySeq = 0;
}
