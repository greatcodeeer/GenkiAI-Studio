/**
 * T88 · Auto-Run 运行埋点 —— 让「只读 pm2 日志」的巡检也能回答 run 在干什么。
 *
 * 改动前 Auto-Run 在日志里几乎不存在：8 天全部 `pm2-*.log` 里 `(autorun)` 只有 5 行，且 5 行全是
 * 同一条 boot 兜底。`auto-run.ts` 的 3 个日志点**全在失败/兜底分支**，也就是说——**一切正常时它一声
 * 不吭**。runLog 里那份轨迹只活在 DB/UI 里，进不了日志。
 *
 * 这里补的是日志这一路，六类生命周期事件各一个发射器。两条设计约束写死在结构里：
 *
 * - **每条都能单独定位**：项目 + item（或 group + 成员）+ 本轮身份（phase，闸事件再加 pass）。
 *   只带 `projectId` 的行等于没有——巡检拿到它还是得回去翻上下文。
 * - **输出量由结构封顶**（Ethan 2026-08-13 拍板）：同一 `(itemId, phase, 事件类, 轮次)` 组合最多
 *   一条。发射器都挂在**生命周期节点**上，不挂在 tool-call 或 stdout 分片上——所以模型在同一个
 *   phase 里多说几句、多调几个工具，日志行数**一行都不会多**。
 *
 * 本模块**只产出日志**：没有任何返回值流回编排器的控制流。它自己持有的状态只有两样，编排器都读不到、也不该读：
 *  · **段**（span，见 `runSpans` / `itemSpans`）：run（`run start` → `run end`）> item（`item start` → `item end`）。
 *    相位没有自己的终局行 —— `phase enter` 与 `gate verdict` 是 item 段上的在途行，级别按这一行的角色给（stage = debug、event = info）；
 *    run / item 的起止行恒 info（event / end）。
 *  · **折入寄存器**（T222，见 `pendingOf`）：关闸的 gate verdict 与被跳过相位的名字先寄存，
 *    由同一 item 的下一条默认通道生命周期行带出去。载体是寄存器、不是 `span.fact()`：这些格要**平铺**在下一条默认通道行上
 *    （可能是在途的 `phase enter`，不只终局行），而 fact / fold 只落终局行、且折在 foldKey 之下。
 *
 * ## T222 · 折入（24h 基线 149 行里 77 行是"同秒双行"）—— 判据都写在各自的写点上
 *  · 关闸的 `gate verdict` 是 stage，其 gate/marker/value/effective/pass 平铺到下一条 `phase enter`
 *    或 `item end`（done/failed）上；没关闸的 pass 后面是修复轮、无处可折 ⇒ event（info）；
 *  · 首相位的 `phase enter`（from:null）是 stage，`item start` 带 `phase`；
 *  · 被跳过相位的 `phase enter`（skipped:true）是 stage，下一条默认通道生命周期行带 `skipped:[…]` 与对齐的
 *    `skippedMs:[…]`（grade#2 R1：被跳过相位那 25–99ms 的耗时也是"相位耗时"，只留在 debug 行等于删除）；
 *  · 异常终局四值（stopped/interrupted/shutdown/orphan_requeued）**不收**新字段（T208 R3）——
 *    寄存着的 verdict 改以 info 原行放出（event：不折 = info），跳过名单只留 debug 通道。
 * 降级 ≠ 删除：`STUDIO_LOG_LEVEL=debug` 下原行逐条原样。
 */
import type { RunPhase } from "@genkiai-studio/shared/types";
import { createLogger, type Span } from "../log.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";

const log = createLogger("autorun");

/**
 * 开着的段。run 按 project 登记（同一项目同一时刻只有一个 run），item 按 itemId 登记；item 开工时本项目有开着的 run 段就挂在它下面
 * （run 收尾时还没收尾的 item 记在 `run end` 的 `openChildren` 上 —— 开工行没有配对终局行的那种悬空，T196）。
 * 段都不带身份字段：同一 item 前后几行的 group / members 可能不同（关停补的终局行按内存态取），每行的字段照旧逐格写在写点上。
 * 没有开着的段也照写：boot 孤儿回收补的 item end、不经本进程开工行的 run end ⇒ 当场开一段即收；
 * 本进程没打过开工行就到的 enter / verdict ⇒ 从这一行起开一段并登记，到它的 item end 收（`itemSpanOf`）。
 * 已知不收尾的一条路：项目被删（auto-run.ts `disposed`）时编排器按设计不写任何收尾行 —— 那一段留在 `openSpans()` 里（不写行、不打扰别的段）。
 */
const runSpans = new Map<string, Span>();
const itemSpans = new Map<string, Span>();

/** 新开一段 item：本项目有开着的 run 段就挂在它下面，否则顶层。 */
function openItemSpan(project: string): Span {
  return runSpans.get(project)?.child("autorun item") ?? log.span("autorun item");
}

/** 这条 item 开着的段；本进程还没打过它的开工行 ⇒ 从这一行起开一段并登记（到它的 item end 收）。 */
function itemSpanOf(project: string, item: string): Span {
  let span = itemSpans.get(item);
  if (!span) {
    span = openItemSpan(project);
    itemSpans.set(item, span);
  }
  return span;
}

/** 事件类常量表 —— 也是 R3 分桶键里「事件类」那一维的唯一口径。 */
export const RUN_EVENT = {
  runStart: "run start",
  itemStart: "item start",
  phaseEnter: "phase enter",
  gateVerdict: "gate verdict",
  /** T328 · 闸没收敛、人在升级轮按「验收通过」关闸：谁放行、第几 pass、剩几条、等卡多久（info，逐成员一行）。 */
  gateClosedByDecision: "gate closed by decision",
  itemEnd: "item end",
  runEnd: "run end",
} as const;

export type RunEventName = (typeof RUN_EVENT)[keyof typeof RUN_EVENT];

/** 作业身份：单 item 时只有 `item`；工作组时 `group` + `members` 一起带（缺一不可 ——
 *  只有 groupId 的行答不出"组里有谁"，只有成员列表的行答不出"这是哪一组"）。 */
export interface WorkIdentity {
  item: string;
  group?: string;
  members?: readonly string[];
}

function identity(id: WorkIdentity): Record<string, unknown> {
  return {
    item: id.item,
    ...(id.group ? { group: id.group } : {}),
    ...(id.members && id.members.length > 1 ? { members: [...id.members] } : {}),
  };
}

/** 折入的 gate 结论（键名与 `gate verdict` 原行相同，平铺）。 */
interface FoldedVerdict {
  gate: RunPhase;
  marker: string;
  value: number | null;
  effective?: number;
  pass: number;
}

/** T222 · 折入寄存器：按 item 记着"还没被下一条默认通道行带出去"的事实。`skipped[i]` 与 `skippedMs[i]` 对齐
 *  （被跳过相位名 / 它那条 enter 的 ms；末相位跳过时 ms 来自 item end 的 last.ms，不可比时 null）。 */
interface Pending {
  verdict: FoldedVerdict | null;
  skipped: RunPhase[];
  skippedMs: Array<number | null>;
}

const pending = new Map<string, Pending>();

function pendingOf(item: string): Pending {
  let p = pending.get(item);
  if (!p) {
    p = { verdict: null, skipped: [], skippedMs: [] };
    pending.set(item, p);
  }
  return p;
}

/** 取走并清空该 item 寄存的折入字段（默认通道生命周期行调用）。 */
function takeFolded(item: string): Record<string, unknown> {
  const p = pending.get(item);
  if (!p) return {};
  pending.delete(item);
  return { ...(p.verdict ?? {}), ...(p.skipped.length > 0 ? { skipped: [...p.skipped], skippedMs: [...p.skippedMs] } : {}) };
}

/** ① run 开始 —— 项目、type、item 数、itemIds。 */
export function logRunStart(project: string, itemType: string, itemIds: readonly string[]): void {
  const run = log.span("autorun run");
  runSpans.set(project, run); // 同一项目上一段没收（编排器漏了 run end）⇒ 那一段留在 openSpans() 里，不被这一段盖掉成"收了"
  run.event(RUN_EVENT.runStart, { project, itemType, items: itemIds.length, itemIds: [...itemIds] });
}

/** ② item 开始（组作业时每个成员各一条，都带 group + members）。
 *  T222 · `phase` = 本次开跑的**首个执行相位**（续跑时是续跑相位，不是管线首相）——首相位的
 *  `phase enter`（from:null）与这一行同秒同 item，它降 debug，"从哪一相开跑"由这里答。 */
/** 2026-09-23 · run 开跑前的两段等待（只挂在本 run **首条** item start 上）：等聊天轮收尾 + 分组引擎轮。
 *  09-22 13:05:58 run start → 13:17:48 首条 item start 之间 11m50s 只有一条 ask answered —— 两段都没计时，
 *  分不清时间花在等聊天、分组轮还是等人答卡。 */
export interface RunLeadTiming {
  idleWaitMs: number;
  groupingMs: number;
}

export function logItemStart(project: string, id: WorkIdentity, phases: readonly RunPhase[], attempt?: number, phase?: RunPhase, lead?: RunLeadTiming): void {
  // T208 · attempt = 本进程内该 item 第几次开跑（重派/续跑会再打 start —— 没有它，
  // 三次 start 两条终局在日志里配不上对，正是 24h 账面 11:9 读不出去向的原因）。
  pending.delete(id.item); // 新一次开跑：上一轮若有没带走的寄存（异常终局已放出），不许串到这一轮
  const item = openItemSpan(project);
  itemSpans.set(id.item, item);
  item.event(RUN_EVENT.itemStart, {
    project,
    ...identity(id),
    pipeline: phases.join(">"),
    ...(phase !== undefined ? { phase } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(lead ? { idleWaitMs: lead.idleWaitMs, groupingMs: lead.groupingMs } : {}),
  });
}

/**
 * 刚退出相位的耗时（T99）。`ms` 是**同一进程生命周期内** enter→enter 的墙钟——调用方
 * 不得从持久化时间戳（DB/runLog）跨进程相减凑数（rubric R2：重启续跑的读数里绝不混入
 * 宕机窗口）；`skipped` 仅在该相位被 light 快车道跳过时为 true——它的 ms 是该相位槽的
 * 真实墙钟（闸相位含宿主 Verify 脚本），标记负责把它与「真跑」区分开。
 */
export interface ExitedPhase {
  ms: number;
  skipped?: boolean;
}

/** ③ phase 迁移 —— `from` 为 null 表示这是该 item 的第一个 phase；`exited` 为 null 表示
 *  没有可比的刚退出相位（首相位），此时 `ms` 字段**在场且显式为 null**（不省略）。 */
export function logPhaseEnter(project: string, id: WorkIdentity, from: RunPhase | null, to: RunPhase, exited: ExitedPhase | null): void {
  const first = from === null;
  const skipped = exited?.skipped === true;
  // T222 · 局部判据：首相位（item start 带 phase）与被跳过相位（下一条默认通道行带 skipped:[…]）的 enter 由邻行承载 ⇒ stage；其余 ⇒ event
  const carriedByNeighbour = first || skipped;
  // T222 · 被跳过相位的名字 + 这条 enter 的 ms（= 该相位槽的真实墙钟）寄存，由下一条默认通道行带出
  //（这一行自己在 debug 通道原样保留 skipped:true）。
  if (skipped && from && exited) {
    const p = pendingOf(id.item);
    p.skipped.push(from);
    p.skippedMs.push(exited.ms);
  }
  // 只有占默认通道的行（event）才"带走"寄存的事实 —— stage 行带走等于把它藏进 debug（降级变成了删除）。
  const folded = carriedByNeighbour ? {} : takeFolded(id.item);
  itemSpanOf(project, id.item)[carriedByNeighbour ? "stage" : "event"](RUN_EVENT.phaseEnter, {
    project,
    ...identity(id),
    from,
    to,
    ms: exited ? exited.ms : null,
    ...(skipped ? { skipped: true } : {}),
    ...folded,
  });
}

/**
 * ④ 闸结论 —— gate 名、**模型自报的解析值**、pass 序号。
 *
 * `value` 是 `cfg.parse(text)` 的结果，也就是**模型自己报的那个数**；`null` 就是"这一轮没报数"
 * （现行语义按收敛放行），照实打出来。**刻意不做 `?? 0` 归一化** —— 那会把"没报数"和"报了 0"
 * 混成一回事，而这两件事的处置完全不同。
 *
 * `effective` 只在**与自报值不同**时出现：T87 的客观 verify 闸会把红掉的脚本顶成下限，此时
 * 模型报 0 而实际按 1 判。只打生效值的话，读日志的人看不出"模型说 0、宿主顶上去的"——
 * 那正好是这条闸最该被看见的一刻。两个都打，谁说了什么一目了然。
 */
export function logGateVerdict(
  project: string,
  id: WorkIdentity,
  gate: RunPhase,
  marker: string,
  value: number | null,
  effective: number | null,
  pass: number,
  /** T222 · 局部判据：这一 pass **关闸**（下一条就是同 item 的 phase enter / item end）⇒ 结论折入那一条、本行是 stage（debug）；
   *  没关闸（还要再跑一 pass）⇒ 后面跟的是修复轮，无处可折，本行是 event（info）。省略 = 未折（info）：漏传的代价是多一行，不是少一行。 */
  closes = false,
): void {
  const effectiveField = effective !== value ? { effective: effective as number } : {};
  if (closes) {
    const p = pendingOf(id.item);
    // 同一 item 连着两次"关闸"而中间没有生命周期行（理论上不发生）：前一枚不许被覆盖丢掉，原行放出（event / info）。
    if (p.verdict) itemSpanOf(project, id.item).event(RUN_EVENT.gateVerdict, { project, ...identity(id), ...p.verdict });
    p.verdict = { gate, marker, value, ...effectiveField, pass };
  }
  itemSpanOf(project, id.item)[closes ? "stage" : "event"](RUN_EVENT.gateVerdict, {
    project,
    ...identity(id),
    gate,
    marker,
    value,
    ...effectiveField,
    pass,
  });
}

/** ⑤ item 结束 —— 结果与耗时（`ms` 语义不变：整条 item 全程墙钟，不是末相位）。
 *  `last`（T99）補上**末相位**的退出信息——末相位后面没有下一条 phase enter 来携带它，
 *  light 跳过 review（管线最后一相）时若不在这里落标记，「review 被跳过」就没有任何
 *  结构化落点。
 *
 *  **T150 · `phase` 与 `ms` 在这里是两件事，不再连坐。** 原先 `last` 整体为 null 才输出
 *  `lastPhase:null`，而失败收尾正是唯一传 null 的地方 —— 于是「死在哪个相位」这个
 *  **完全已知的事实**（`failGroup` 的入参里就有）跟着「末相位耗时不可比」这个真结论
 *  一起消失了，`result:"failed"` 的行永远没有相位，恰好在最需要它的时刻缺席。
 *  现在：`last.phase` 是**身份**，失败时照样如实打；`last.ms` 是**可比的耗时**，
 *  不可比就单独传 null。T99 对耗时的判断原样保留，只是不再拖着身份陪葬。
 *
 *  `reason` = 失败原因字符串（`item.error` 同源，不新造）——只在有值时出现在行里。
 *  **落盘前过 `redactSecrets`**（review#1 F1）：执行错误那条经 `withStderrTail()` 带着最多
 *  2048 字节的**原始 CLI stderr**，里面可能有授权链接/设备码；DB 与 owner-only 视图留原文，
 *  pm2 日志这一份不留凭据。收口在这一处 ⇒ 所有失败路（含将来新增的）自动受保护。 */
/**
 * **item 的收场**（T196）。原来只有 `done | failed` 两值 —— 于是 stop 打断、关停、boot 孤儿回收
 * 这三条离开 `running` 的路**连想写都写不出**：把"用户主动停止"记成 `failed` 会污染失败率与告警，
 * 比不写更糟，于是当年就没写，`item start` 从此可以永远悬着（24h 窗口实测 3 条，AUDIT `1ab8a5c0`）。
 * 三个新取值各自对应一条真实路径，读日志的人一眼分得清"谁把它带走了"：
 *  · `stopped`          —— 本进程内被 stop / loop 崩溃收尾带走（随后 requeue 成 pending 可重跑）；
 *  · `shutdown`         —— SIGINT/SIGTERM 关停时它正在跑（DB 里仍是 running，留给下次 boot 对账）；
 *  · `orphan_requeued`  —— 上一个进程没来得及说话就死了，本次 boot 的孤儿回收替它收的尾。
 *  · `interrupted`      —— 本轮被打断/让位（人手动 interrupt 转暂停、额度耗尽自愈），成员回 pending
 *                          并**定格相位**待续跑 —— 与 `stopped`（放弃这一轮、从头重跑）不是一回事。
 */
export type ItemEndResult = "done" | "failed" | "stopped" | "interrupted" | "shutdown" | "orphan_requeued";

/** T328 · 闸是从哪个出口关的（done 的 item end 带它）：
 *  `converged` = 报数 0 / 标记缺失 / 宿主机械关闸（零 finding、只有 minor）；`owner_accepted` = 不收敛、人在升级轮按「验收通过」；
 *  `budget` = 总 pass 预算用完、报数仍 > 0（处置记进 carry-over）。管线里没有闸（或闸被跳过）⇒ 不带。 */
export type GateExit = "converged" | "owner_accepted" | "budget";

/** T328 · 人按「验收通过」关闸那一行（2026-10-25 巡检：从前这条出口只写 runLog + 聊天，默认通道零行，item end 看不出闸是怎么关的）。
 *  `unresolved` = 最后一 pass 的报数（含宿主 Verify 下限）；`askId` / `by` / `waitMs` = 升级轮里人答的那张卡（没答到卡 ⇒ null，waitMs 是这一轮开着卡的总长）。 */
export function logGateClosedByDecision(
  project: string,
  id: WorkIdentity,
  f: { gate: RunPhase; pass: number; unresolved: number; askId: string | null; by: string | null; waitMs: number },
): void {
  itemSpanOf(project, id.item).event(RUN_EVENT.gateClosedByDecision, { project, ...identity(id), ...f });
}

export function logItemEnd(
  project: string,
  id: WorkIdentity,
  result: ItemEndResult,
  /** 整条 item 的墙钟。**跨进程不可得时显式 null**（boot 补的那条：起点在上一个进程里，
   *  照 `lastPhaseMs` 的同一条纪律——不可比就传 null，不拿 0 冒充"很快"）。 */
  ms: number | null,
  last: { phase: RunPhase; ms: number | null; skipped?: boolean } | null,
  reason?: string,
  /** T208 · 只给**异常**终局（stopped/shutdown/interrupted/orphan_requeued）：attempt 与
   *  start 行配对、cause 是可枚举的中止归因（restart/run_stop/loop_error/interrupt/engine_dead/auto_retry ——
   *  末项 2026-09-03 加：瞬时失败退避重试，成员回 pending + 相位定格，随后同一组再起一条 start 行）。
   *  `done`/`failed` 的行**不收**这组字段 —— 负边界：正常完成行的字段集合逐字不变（rubric R3）。 */
  abnormal?: { attempt?: number; cause?: string },
  /** T328 · 只给 `done`：闸的出口（`GateExit`；没有闸 ⇒ 省略）与这一组各相位轮等人答卡的总长（`askWaitMs`，没等过 = 0）。 */
  doneFacts?: { gateExit?: GateExit | null; askWaitMs: number },
): void {
  // item 段的终局行（info）；这条 item 没有开着的段（boot 孤儿回收补的、同一次开工的第二条收尾）⇒ 当场开一段即收
  const item = itemSpans.get(id.item) ?? openItemSpan(project);
  itemSpans.delete(id.item);
  // T222 · 末相位被跳过也进跳过名单（末相位后面没有 phase enter 来带它；`lastPhaseSkipped` 照旧），ms 与 lastPhaseMs 同源。
  if (last?.skipped) {
    const p = pendingOf(id.item);
    p.skipped.push(last.phase);
    p.skippedMs.push(last.ms);
  }
  let folded: Record<string, unknown> = {};
  if (result === "done" || result === "failed") {
    folded = takeFolded(id.item);
  } else {
    // 异常终局四值不收新字段（T208 R3 负边界）：寄存着的关闸 verdict 以原行 info 放出（不折 = info），
    // 跳过名单只留 debug 通道（那几条 skipped:true 的 enter 原样在）。
    const p = pending.get(id.item);
    pending.delete(id.item);
    if (p?.verdict) item.event(RUN_EVENT.gateVerdict, { project, ...identity(id), ...p.verdict });
  }
  item.end(RUN_EVENT.itemEnd, {
    project,
    ...identity(id),
    result,
    ms,
    lastPhase: last ? last.phase : null,
    lastPhaseMs: last ? last.ms : null,
    ...(last?.skipped ? { lastPhaseSkipped: true } : {}),
    ...(reason ? { reason: redactSecrets(reason) } : {}),
    ...(abnormal?.attempt !== undefined ? { attempt: abnormal.attempt } : {}),
    ...(abnormal?.cause ? { cause: abnormal.cause } : {}),
    ...(result === "done" && doneFacts ? { ...(doneFacts.gateExit ? { gateExit: doneFacts.gateExit } : {}), askWaitMs: doneFacts.askWaitMs } : {}),
    ...folded,
  });
}

/**
 * **run 的出口**（T196）。loop 有五个出口，从前它们全部汇进同一个 `finalizeRun(projectId, ctl)` ——
 * 身份在那个调用形状里就已经不可见了，于是 `done + failed < itemIds.length` 的行答不出"剩下的去哪了"
 * （实测：`itemIds:6 done:5 failed:0` 与一个"整个 run 只有两行"的 run，都读不出原因）。
 * 现在出口自己报名：
 *  · `completed`           —— **全部处理完**（本 run 推进过组，且没有一个成员留在未处理里）；
 *  · `stopped`             —— 用户 stop（可发生在分组窗、组中途、组边界）或删项目；带 `RunStopInfo`（谁 / 哪条路 / 停在哪一步，T339）；
 *  · `no_runnable_items`   —— 循环退出时**还有成员没被处理**，而它们此刻都不可跑（不是 pending：
 *                             被删 / 被归档 / 被别处处理）。含两个极端：一个组都没排上（09:23 那种
 *                             "只有两行"的 run），以及跑完几组后剩下的那个消失了 —— 后者从前会被
 *                             报成 `completed`（grade#2）：行里点着名，reason 却说这趟做完了；
 *  · `loop_error`          —— loop 抛异常，走 catch 收尾。
 *  · `paused_by_request`     —— 用户 pause（或手动 interrupt 转的暂停）落定，本 ctl 到此为止；
 *  · `paused_after_failures`  —— 连续两次工作组失败自动转暂停；
 *  · `grouping_refused`       —— 分组这一步就没过（前置不满足 / 分组轮被拒），一个相位都没跑。
 *
 * 后三条是 **paused 出口**：run 不再继续（Continue 会开一个新 ctl），但**只补日志**——
 * 不走 finalizeRun，不 requeue、不改状态，负边界要求的"调度与重入行为不变"由此保证。
 */
export type RunExitReason =
  | "completed"
  | "stopped"
  | "no_runnable_items"
  | "loop_error"
  | "paused_by_request"
  | "paused_after_failures"
  | "grouping_refused";

/** run 收尾时的出口说明：原因 + **点名**未处理的 itemIds（没有未处理项时不带这一格）。 */
/**
 * T339 · `reason:"stopped"` 的停止现场（10-29 15:14:37 那条 run end 只有 reason / 计数，读不出谁停的、停在哪、时间花在哪）。
 * `by` / `via` 由入口传进 `stop()`（`run.stop` / `task.stopAll` 帧的 `ctx.user.id`，删项目路由的操作者）；`at` 与 item / phase / group / members
 * 是 stop **请求那一刻**的现场（`stop()` / `dispose()` 当场拍下，不是收尾时的残留）；`idleWaitMs` / `groupingMs` 只在首条 item start
 * 之前被停时有（就是本该挂到首条 item start 上的 `ctl.preRun`，原样挂上、不重算；分组之前停只有前一格）。
 */
export interface RunStopInfo {
  by: string | null;
  via: "run.stop" | "task.stopAll" | "dispose";
  at: "assistant_idle_wait" | "grouping" | "idle_hold" | "yielding" | "mid_item";
  item?: string;
  phase?: RunPhase | null;
  group?: string;
  members?: readonly string[];
  idleWaitMs?: number;
  groupingMs?: number;
}

export interface RunExit {
  reason: RunExitReason;
  unprocessed?: readonly string[];
  /** 只认 `reason:"stopped"`：别的形态即使误带也不展开，既有字段逐字不变（T339 负边界）。 */
  stop?: RunStopInfo;
}

/** 取走本项目开着的 run 段去写它的终局行；没有（不经本进程开工行的出口）⇒ 当场开一段即收。 */
function takeRunSpan(project: string): Span {
  const run = runSpans.get(project) ?? log.span("autorun run");
  runSpans.delete(project);
  return run;
}

/** ⑥ run 结束 —— 出口原因、完成/失败计数与总耗时；带上 itemIds 好让这一行也能单独定位到具体作业。 */
export function logRunEnd(project: string, itemIds: readonly string[], done: number, failed: number, ms: number, exit: RunExit): void {
  takeRunSpan(project).end(RUN_EVENT.runEnd, {
    project,
    itemIds: [...itemIds],
    reason: exit.reason,
    done,
    failed,
    ms,
    ...(exit.unprocessed && exit.unprocessed.length > 0 ? { unprocessed: [...exit.unprocessed] } : {}),
    ...(exit.reason === "stopped" && exit.stop ? stopFieldsOf(exit.stop) : {}),
  });
}

function stopFieldsOf(stop: RunStopInfo): Record<string, unknown> {
  return {
    by: stop.by,
    via: stop.via,
    at: stop.at,
    ...(stop.item !== undefined ? { item: stop.item } : {}),
    ...(stop.phase !== undefined ? { phase: stop.phase } : {}),
    ...(stop.group ? { group: stop.group } : {}),
    ...(stop.members && stop.members.length > 1 ? { members: [...stop.members] } : {}),
    ...(stop.idleWaitMs !== undefined ? { idleWaitMs: stop.idleWaitMs } : {}),
    ...(stop.groupingMs !== undefined ? { groupingMs: stop.groupingMs } : {}),
  };
}

/** T104 · SIGINT/SIGTERM 被杀那一刻的 run 状态快照——只喂 ⑥b，一次成型不可再拼装。 */
export interface ShutdownKilledState {
  /** mid-item 形态 = 被杀时的当前 item；idle-hold（无 running item 的等待窗）显式 null。 */
  item: string | null;
  /** 同上：idle-hold 显式 null——两形态在这两个键上**不可混淆**。 */
  phase: RunPhase | null;
  /** idle-hold 标记：DB 里本 run 无 running item（与 boot 对账的判别谓词同一口径）。 */
  idle: boolean;
  group?: string;
  members?: readonly string[];
  /** 被杀时还在分组窗（run 已 start、首个 item 未开）——idle 的一种，读日志的人关心。 */
  grouping?: boolean;
  /** 被杀时正让路 held FIFO（B32）——生产 3 例蒸发 run 的那种等待窗。 */
  yielding?: boolean;
  /** 关停瞬间 DB 读挂了：身份是内存态回退、计数 null——**不伪造** idle/零计数快照。 */
  dbUnavailable?: boolean;
}

/**
 * ⑥b（T104）· **关停终局** —— 进程收到 SIGINT/SIGTERM 时给每个在跑 run 的配对终局行。
 *
 * 与 ⑥ 同事件名（`run end`）同定位维度，多出被杀时状态（item/phase/idle/…）。
 * **T196 起 ⑥ 也带 `reason`**（正常出口同样要交代为什么），于是两条路径的判别边界从"键集"
 * 变成 **reason 的取值**：`"shutdown"` 只由这里产出，`RunExitReason` 的四个值只由 ⑥ 产出。
 * 两个实现仍然分开：这里带的是**只有死前拿得到**的内存态快照，合并只会让那半边被"顺手统一"掉。
 * `ms` 与 ⑥ 同口径：同进程墙钟
 * `Date.now() - ctl.startedAt`（关停发射在同一进程内，天然不跨进程相减）。
 *
 * 为什么在 shutdown 侧而不是 boot 侧：RunCtl 纯内存，被杀时状态（哪个 item/phase、
 * 还是 idle 等待窗）**只有死前拿得到**——重启后的进程只看得到 DB 的 item 层。
 */
export function logRunEndShutdown(project: string, itemIds: readonly string[], done: number | null, failed: number | null, ms: number, killed: ShutdownKilledState): void {
  takeRunSpan(project).end(RUN_EVENT.runEnd, {
    project,
    itemIds: [...itemIds],
    reason: "shutdown",
    done,
    failed,
    ms,
    item: killed.item,
    phase: killed.phase,
    ...(killed.idle ? { idle: true } : {}),
    ...(killed.group ? { group: killed.group } : {}),
    ...(killed.members && killed.members.length > 1 ? { members: [...killed.members] } : {}),
    ...(killed.grouping ? { grouping: true } : {}),
    ...(killed.yielding ? { yielding: true } : {}),
    ...(killed.dbUnavailable ? { dbUnavailable: true } : {}),
  });
}
