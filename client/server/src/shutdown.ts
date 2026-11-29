import type { WriteStream } from "node:tty";

/** Studio 的 supervisor hard-kill 预算由 ecosystem.config.cjs 固定为 5s。 */
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 4_500;

/**
 * 关停时被截断的**一轮**。T160 · 从前这里只有一个计数：`unfinishedTurns: number`。
 * 事故形态是关停后紧接着 `resume failed … No conversation found`，而终局行只答得出
 * "有 N 轮没跑完"，答不出**是哪几轮** —— 两条日志线因此永远对不上。projectId 与 turnId
 * 在两个席位手上都一直是现成的（chat 席的 `running`、引擎席的 `s.turn.turnId`），
 * 只是在到达终局行之前被压成了一个数。
 */
export interface UnfinishedTurn {
  /** 这一轮跑在哪个席位上 —— 同一个项目可以同时有 chat 轮 / 引擎轮 / 独立 cron 轮，只有 projectId 分不开。
   *  T247 · `cron`：2026-09-01 分出去的独立 cron 席（`cron/cron-seat.ts`）持有自己的一次性会话，T160 报清单时它还没分出来，
   *  账本因此漏了它——重启截断 19.6 分钟的 cron 轮，终局行却写 `unfinishedTurns:[]`。
   *  T357 · `staff`：Assistant 席（`staff/seat.ts`）的流由 StaffManager 持有，在 `staff` 关停任务里收，前三席的账本看不见它 ——
   *  11-17 21:10 重启切掉一轮在跑的 Assistant 轮、收了 4 个流，终局行却写 `cancelledSessions:2, unfinishedTurns:[]`。`projectId` 是 `staff:<id>`。 */
  seat: "chat" | "engine" | "cron" | "staff";
  projectId: string;
  /** cron 席专有：被截断的是哪个定时任务（与 `cron task turn start/end` 行同一个 jobId）。 */
  jobId?: string;
  /** 该席位为这一轮发的 Studio turnId；确实取不到时为 null（可见不可猜，不编一个）。 */
  turnId: string | null;
  /**
   * 引擎席专有：这一行是**轮外（out-of-turn）self-turn** 在飞，不是前台轮没跑完
   * （grade#1 R3）。此时 `turnId` 是它归属的那一轮 —— 那一轮**已经收尾**，被关停切断的
   * 是它带出来的自发序列。不加这一位的话，同样一行会被读成"那一轮本身没跑完"。
   */
  outOfTurn?: true;
  /** staff 席专有：被切的是查询流上的一次语音委托（turnId 是 `stq…`），不是 Assistant 房里的一轮。 */
  query?: true;
}

export interface ShutdownWorkload {
  /** 本次关停会实际收到 cancel/termination 的唯一会话数。 */
  cancelledSessions: number;
  /** signal 受理时已经开始、尚未正常 settle 的 Studio turn **清单**（空数组 = 一轮都没有）。 */
  unfinishedTurns: UnfinishedTurn[];
}

export interface ShutdownTask {
  name: string;
  run: () => Promise<unknown> | unknown;
}

export interface ShutdownSettlement {
  timedOut: boolean;
  failedTasks: string[];
  pendingTasks: string[];
  /** 已 settle 的各 task 自己跑了多久（ms，从它的 `run()` 被调用到 settle，扣掉排在它后面的 task 的同步段 —— 见 `startShutdownTasks`）。还挂着的不在这里 —— 它们在 `pendingTasks`。 */
  taskMs: Record<string, number>;
}

/** `shutdown complete` 从这个总耗时起带 `taskMs`；低于它的终局行形态不变。 */
export const SHUTDOWN_TASK_MS_REPORT_AT = 1_000;
/** `taskMs` 只列不小于这个数的 task —— 二十来个 0–3ms 的条目只会把占时间的那一个埋掉。 */
export const SHUTDOWN_TASK_MS_MIN = 100;

/**
 * T259 · 「慢但没超时」那一档的归因。09-20 13:46 一次关停 3700ms（中位 349，5s hard-kill 预算的 74%），
 * 终局行答不出是哪个 task 占了那 3.2s：`hang` 只在 timedOut 时才带，而没超时 ⇒ `pendingTasks` 必为空。
 * 总耗时够慢才带；带了却是 `{}` 也是一句话 —— 时间不在任何 task 里（花在了协调器之外）。
 */
export function shutdownTaskMsField(shutdownMs: number, settlement: Pick<ShutdownSettlement, "taskMs">): { taskMs?: Record<string, number> } {
  if (shutdownMs < SHUTDOWN_TASK_MS_REPORT_AT) return {};
  return { taskMs: Object.fromEntries(Object.entries(settlement.taskMs).filter(([, ms]) => ms >= SHUTDOWN_TASK_MS_MIN)) };
}

/**
 * T347 · 终局行的 `warn` / `error`：末次连接摘要（hub 的关停冲刷取走并清零，`log.ts drainLogCounts`）之后到退出之间写出的条数。
 * 关停冲刷在第二个 task 里就做了，之后各席收尾、停接入端写出的 WARN / ERROR 进不了任何一条摘要 —— 只读 out.log 的人不知道它们存在。
 * 两个都是 0 ⇒ 不带（正常关停终局行形态不变）。
 */
export function shutdownLogTailField(counts: { warn: number; error: number }): { warn?: number; error?: number } {
  return counts.warn + counts.error > 0 ? { warn: counts.warn, error: counts.error } : {};
}

/**
 * T347 · 终局行的 `lateReconcile`：收到关停信号时已经在跑、信号之后才收口的那一次接入端会话对账（信号之后不再起新的）。
 * `complete` = 清单对完了（垂死的进程不解锁、不跑开机钩子，下一个进程开机时从头对一遍）；`engineLocked` = 没对完、上了锁 ——
 * 那把锁是进程内状态（`lock: "dies_with_process"`），不带到下一个进程。
 */
export type LateReconcile = { result: "complete" } | { result: "engineLocked"; reason: string; lock: "dies_with_process" };

export interface ShutdownExecution {
  done: Promise<ShutdownSettlement>;
  snapshot: (timedOut: boolean) => ShutdownSettlement;
}

/** 合并的是**清单**，不是把清单又压回一个数 —— 两个席位各自产出的那部分都要进得来。 */
export function mergeShutdownWorkloads(...items: readonly ShutdownWorkload[]): ShutdownWorkload {
  return items.reduce<ShutdownWorkload>(
    (sum, item) => ({
      cancelledSessions: sum.cancelledSessions + item.cancelledSessions,
      unfinishedTurns: [...sum.unfinishedTurns, ...item.unfinishedTurns],
    }),
    { cancelledSessions: 0, unfinishedTurns: [] },
  );
}

/**
 * 生产默认 4.5s，给 ecosystem 的 5s hard kill 留 500ms 写日志/退出。
 * override 只在 NODE_ENV=test 接受，供真实关机冒烟缩短挂起局；生产预算不可被环境变量放宽。
 */
export function shutdownDeadlineMs(): number {
  if (process.env["NODE_ENV"] !== "test") return DEFAULT_SHUTDOWN_DEADLINE_MS;
  const override = Number(process.env["STUDIO_SHUTDOWN_DEADLINE_MS"] ?? "");
  return Number.isFinite(override) && override >= 50 ? Math.floor(override) : DEFAULT_SHUTDOWN_DEADLINE_MS;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

/**
 * 立即启动所有参与方并暴露活的 pending/failed 快照。main 的进程级 deadline 也使用同一快照，
 * 因而不依赖 Promise.all 自己返回后才知道谁还挂着。
 */
export function startShutdownTasks(tasks: readonly ShutdownTask[]): ShutdownExecution {
  const pending = new Set(tasks.map((task) => task.name));
  const failed = new Set<string>();
  const taskMs = new Map<string, number>();
  const snapshot = (timedOut: boolean): ShutdownSettlement => ({
    timedOut,
    failedTasks: [...failed],
    pendingTasks: [...pending],
    taskMs: Object.fromEntries(taskMs),
  });
  // 各 task 的 `run()` 同步段在这个 map 里背靠背跑完，之后才轮得到任何一个 await 的续体。所以一个同步阻塞的 task
  // 会把排在它前面的 task 的「看见它 settle」统统推迟到自己跑完 —— 照墙钟记，它们会各领一份阻塞者的时长（review#1 实测
  // {"already-finished":1100,"blocking-cleanup":1100}），终局行等于没点名。账按**可加**的记：
  //   · `run()` 没返回 thenable ⇒ 它已经完了，当场记（不 await —— await 一个非 thenable 也要让出一拍）；
  //   · 返回 thenable ⇒ 墙钟扣掉**排在它后面**的 task 的同步段（那段时间事件循环不在它手上）。
  let syncTotal = 0;
  const done = Promise.all(
    tasks.map(async (task) => {
      // 计时在协调器里、按 task 自己的起点算：同步 task 会把后面 task 的起点往后推，拿协调器起点减会把别人的时间记到它头上。
      const startedAt = performance.now();
      const settle = (heldByOthersMs: number): void => {
        pending.delete(task.name);
        taskMs.set(task.name, Math.max(0, Math.round(performance.now() - startedAt - heldByOthersMs)));
      };
      let result: unknown;
      let thenable = false;
      try {
        result = task.run();
        thenable = isThenable(result);
      } catch {
        failed.add(task.name);
      }
      syncTotal += performance.now() - startedAt;
      if (!thenable) {
        settle(0);
        return;
      }
      const syncTotalAtMyEnd = syncTotal;
      try {
        await result;
      } catch {
        failed.add(task.name);
      }
      settle(syncTotal - syncTotalAtMyEnd);
    }),
  ).then(() => snapshot(false));
  return { done, snapshot };
}

/** 独立调用方的 deadline 包装；reject 只记账，永不 settle 的 task 到点返回 live snapshot。 */
export async function settleShutdownTasks(tasks: readonly ShutdownTask[], deadlineMs: number): Promise<ShutdownSettlement> {
  const execution = startShutdownTasks(tasks);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const settlement = await Promise.race([
    execution.done,
    new Promise<ShutdownSettlement>((resolve) => {
      timer = setTimeout(() => resolve(execution.snapshot(true)), deadlineMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return settlement;
}

function drainWriteStream(stream: WriteStream): Promise<void> {
  if (!stream.writable || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => stream.write("", () => resolve()));
}

/** `process.exit` 前给 stdout/stderr 一拍，把刚写的 complete 行交给 pm2 管道。 */
export async function flushProcessLogs(maxWaitMs: number = 100): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    Promise.all([drainWriteStream(process.stdout), drainWriteStream(process.stderr)]).then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxWaitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}
