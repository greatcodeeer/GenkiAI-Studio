/**
 * 定时任务调度器（Review 段）—— **状态全在 sqlite，内存里只有一个 `setInterval`**。
 *
 * 这是这个 feature 的全部理由：Claude Code 自带的 cron 是 session-only 的，Studio 一重启
 * 就没了。这里的 `next_run_at` 落库，进程起来之后直接读库，不靠任何进程内状态重建。
 *
 * 到点做的事 = **像人一样在 Chat 里 @GenkiAI 一次**（用户 2026-07-30 拍板）；
 * **带 `action` 的任务除外**（T48 起）：那种走 `fireCronJob` 的动作分叉，在服务端直接执行
 * 一条写死的命令、什么都不发进 Chat（见 `cron/actions.ts`）。
 * 忙就进现有的持有队列，交互与手动 @ 完全一致；不为定时任务新造第二条执行通道。
 */
import type { CronJob } from "@genkiai-studio/shared/types";
import { nextCronRun, rollForwardMissed } from "@genkiai-studio/shared/cron";
import type { StudioDb } from "../db.js";
import { newId } from "../ids.js";
import { createLogger } from "../log.js";
import { pollAdoptedCronActions, recoverCronAction } from "./actions.js";
import type { CronFireOutcome } from "./cron-seat.js";
import type { CronRunLedger, CronRunRecord } from "./run-ledger.js";
import { CRON_RUN_LOG, cronRunLogPayload, type CronRunLogPayload } from "./run-log.js";

const log = createLogger("cron");

/**
 * 上一个进程没收口的一发 cron（被重启打断），新进程给它的**处置** —— 每一发恰好一行 `cron run interrupted by restart`：
 *  - `rerun`：重跑一次，绑在被打断那一发的同一次调度上（`scheduledAt` 不变、`attempt` 变 2）；
 *  - `skipped`：不重跑，`reason` 说为什么；
 *  - `adopted`：内建动作的子进程活过了重启、还在跑 —— 接管它，不起第二个。
 */
export type CronInterruptedDisposition = "rerun" | "skipped" | "adopted";

/**
 * 不重跑的理由：
 *  - `job_deleted` / `job_disabled`：任务在这期间被删 / 停用；
 *  - `second_interruption`：被打断的本身就是那一次重跑 —— 不跑第三次，推主人一条；
 *  - `next_occurrence_due`：下一次正常时刻已经到了（由它接着跑，被打断的那一次不补）；
 *  - `child_completed`：动作的子进程在 Studio 不在的那段时间里自己收了口 —— 跑成了，或它自己失败了（收口行已按脚本日志补写；被信号打死的不算，照常重跑）；
 *  - `project_missing` / `seat_busy` / `rerun_failed`：重跑起不来（项目不在 / 本项目另有一轮在跑 / 触发链路抛了）。
 */
export type CronInterruptedSkipReason =
  | "job_deleted"
  | "job_disabled"
  | "second_interruption"
  | "next_occurrence_due"
  | "child_completed"
  | "project_missing"
  | "seat_busy"
  | "rerun_failed";

/**
 * 投进任务面的那一条说明（纯函数，冒烟直验）：英文罐头 `CRON_RUN_LOG.interrupted*`（run-log.ts，app 内部不写中文），
 * `{title}` 是填充值；hub 按创建者 Output Lang 翻后落库（`postCronTaskNotice`）。null = 这种处置不往任务面说话：
 * 任务 / 项目已经不在了没处说，子进程自己跑完 / 被接管则这一发并没有丢。
 */
export function cronInterruptedNotice(
  title: string,
  disposition: CronInterruptedDisposition,
  reason: CronInterruptedSkipReason | null,
): CronRunLogPayload | null {
  const template = interruptedTemplateOf(disposition, reason);
  return template ? cronRunLogPayload([{ template, vars: { title } }]) : null;
}

function interruptedTemplateOf(disposition: CronInterruptedDisposition, reason: CronInterruptedSkipReason | null): string | null {
  if (disposition === "rerun") return CRON_RUN_LOG.interruptedRerun;
  if (disposition !== "skipped") return null;
  switch (reason) {
    case "second_interruption":
      return CRON_RUN_LOG.interruptedSecond;
    case "next_occurrence_due":
      return CRON_RUN_LOG.interruptedNextDue;
    case "job_disabled":
      return CRON_RUN_LOG.interruptedDisabled;
    case "seat_busy":
      return CRON_RUN_LOG.interruptedSeatBusy;
    case "rerun_failed":
      return CRON_RUN_LOG.interruptedRerunFailed;
    default:
      return null;
  }
}

/** R8-PUSH-5 · 推送正文里的任务标题：成员可写（120 字、任意字符）⇒ 去控制符与换行、压空白、限 60 个码点，统一由引号包住。 */
export function cronOwnerTitle(title: string): string {
  const flat = title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"]/g, " ").replace(/\s+/g, " ").trim();
  const cps = Array.from(flat);
  return cps.length > 60 ? `${cps.slice(0, 59).join("")}…` : flat;
}

/** 同一发连着两次被重启打断时推给主人的那一条（主人通知一律英文，与别的 watcher 同口径）。 */
export function cronInterruptedOwnerBody(record: Pick<CronRunRecord, "title" | "projectId" | "scheduledAt">): string {
  return `Scheduled task "${cronOwnerTitle(record.title)}" (project ${record.projectId}) was interrupted by a service restart twice in a row — the run scheduled for ${new Date(record.scheduledAt).toISOString()} and its one re-run. It was not re-run again; the next scheduled run is unaffected.`;
}

/** `skipped missed cron runs` 一行最多列多少个 job；多出来的只计数（missedTruncated）。 */
const MISSED_LOG_JOBS_MAX = 20;
/** 数错过的触发点时的上限：每分钟一跑的 job 停机一周也才一万出头。 */
const MISSED_COUNT_MAX = 20_000;

/** 一个被向前滚的 job 在停机期间错过了哪些点：次数 + 第一个 / 最后一个本该触发的时刻。 */
function missedRunsOf(job: CronJob, now: number, next: number): Record<string, unknown> {
  let skipped = 0;
  let last = job.nextRunAt;
  for (let at = job.nextRunAt; at <= now && skipped < MISSED_COUNT_MAX; at = nextCronRun(job.schedule, at)) {
    skipped += 1;
    last = at;
  }
  return {
    id: job.id,
    projectId: job.projectId,
    title: job.title.length > 80 ? `${job.title.slice(0, 79)}…` : job.title,
    skipped,
    ...(skipped >= MISSED_COUNT_MAX ? { skippedCapped: true } : {}),
    firstMissedAt: new Date(job.nextRunAt).toISOString(),
    lastMissedAt: new Date(last).toISOString(),
    nextRunAt: new Date(next).toISOString(),
  };
}

/**
 * 扫描间隔 30 秒。预设最细粒度是"分钟"，30s 保证任何一分钟至少被扫到一次；
 * 再密没有意义（`next_run_at` 是绝对时刻，晚几秒触发不影响下一次的时刻计算）。
 */
// 环境项只供真实链路冒烟缩短扫描等待；生产未设置时仍逐字是 30s，next_run_at/过期语义不变。
const TICK_MS = Number(process.env["STUDIO_CRON_TICK_MS"] ?? "") || 30_000;

/**
 * 一个到点的任务在这一轮里**被怎么处置了**（B14）。
 * 三个值互斥且穷尽 —— `cron finished` 的 `outcome` 就取它，
 * 于是「跑了但没产出」与「压根没轮到 fire」在日志里分得开。
 */
/** AUDIT 3de86202 #3 · `dropped_busy` / `skipped_host_updating` = 席位收下了但本发没跑（席位忙丢弃 / 自更新切换期准入闸）：
 *  从前 fire 是 void，调度器把这两种都记成 `fired`（席位那行 INFO 是唯一真相）；现在 outcome 透传，`ok` 仍 true（不是失败）。
 *  2-5 · `deferred_unreachable` = 工作机连不上：`ok` 仍 true（不是失败），而且**顺延** —— next_run_at 拨到 `CRON_DEFER_RETRY_MS` 之后
 *  （不晚于下一次正常时刻）、last_run_at 不动（这一发没跑）。 */
/** R8-CRON-1 · `skipped_author_gone` = 作者已不能访问这个项目（被移出 team / 账号没了）：hub 当场停用任务并在任务面说明，本发不跑。 */
export type CronOutcome = "fired" | "failed" | "skipped_missing_project" | "dropped_busy" | "skipped_host_updating" | "deferred_unreachable" | "skipped_author_gone";

/** 2-5 · 工作机连不上时的顺延间隔：一分钟后再问一次（扫描本身 30 s 一轮）；断线期间错过的正常时刻不补跑成多发，回来只跑一发。 */
export const CRON_DEFER_RETRY_MS = 60_000;

export interface CronDeps {
  db: StudioDb;
  /** 项目还在不在（项目被删但任务残留时不该触发） */
  projectExists: (projectId: string) => boolean;
  /** 到点：以 `job.createdBy` 的名义在该项目 Chat 里 @GenkiAI 发一条 `job.prompt`。 */
  fire: (job: CronJob) => CronFireOutcome | void;
  /** 该项目的任务列表变了 → 广播 `cron` 帧 */
  onChanged: (projectId: string) => void;
  /** 在途账本（`run-ledger.ts`）：触发时告诉它这一发绑定哪一次调度，启动时读上一个进程留下的记录。缺席 = 不做重启后的处置（存量夹具）。 */
  ledger?: CronRunLedger;
  /** 处置被重启打断的那一发时往外说话的出口；缺席 = 只落日志行。 */
  recovery?: CronRecoveryDeps;
}

export interface CronRecoveryDeps {
  /** 往项目的任务面投一条说明（英文罐头 + 占位；hub 按创建者 `createdBy` 的 Output Lang 翻后以 GenkiAI 身份落任务房，不推进未读对勾）。 */
  postNotice: (projectId: string, log: CronRunLogPayload, turnId: string, createdBy: string) => void;
  /** 推给主人一条（只在同一发连着两次被重启打断时用）。 */
  notifyOwner: (body: string) => void;
}

/** 慢 cron 阈值（T57）：超过它，`cron finished` 才带分段耗时。
 *  生产实测 9 次落在 1.3–8.1s，1s 是把"偶发的慢"与"正常的快"分开的那条线。 */
const SLOW_CRON_MS = 1000;

/** T61 · cron finished 记什么级别：**成功且快（ms ≤ SLOW_CRON_MS）** → debug（out 里每天几十
 *  条同一事实）；失败（ok:false）或慢班仍 info（要盯的两类，慢班带 stages 的 T57 R3 语义不动）。
 *  判据是两条同时成立才降——只看 ms 会藏掉失败的快班。 */
export function cronFinishedLogLevel(ok: boolean, ms: number): "debug" | "info" {
  return ok && ms <= SLOW_CRON_MS ? "debug" : "info";
}

export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 被重启打断、判定要重跑、还没起跑的那几发（启动时收集，第一轮扫描起跑；工作机连不上 / 切换期闸关着时留到下一轮）。 */
  private pendingReruns: CronRunRecord[] = [];

  constructor(private deps: CronDeps) {}

  /** 处置行：每一发被打断的 cron 恰好一行。丢了一发的（skipped，子进程自己跑完的除外）记 warn，其余 info。 */
  private dispose(
    record: CronRunRecord,
    disposition: CronInterruptedDisposition,
    reason: CronInterruptedSkipReason | null,
    extra: Record<string, unknown> = {},
  ): void {
    const lost = disposition === "skipped" && reason !== "child_completed";
    log[lost ? "warn" : "info"]("cron run interrupted by restart", {
      jobId: record.jobId,
      title: record.title.length > 80 ? `${record.title.slice(0, 79)}…` : record.title,
      projectId: record.projectId,
      kind: record.kind,
      disposition,
      ...(reason ? { reason } : {}),
      scheduledAt: new Date(record.scheduledAt).toISOString(),
      attempt: record.attempt,
      // 上一个进程关停时这一发已经跑了多久；它没来得及标记（被强杀 / 崩溃）就是 null + unclean
      interruptedAfterMs: record.interrupted?.ms ?? null,
      ...(record.interrupted ? {} : { unclean: true }),
      ...(record.turnId ? { turnId: record.turnId } : {}),
      ...(record.childPid !== undefined ? { childPid: record.childPid } : {}),
      ...extra,
    });
    const recovery = this.deps.recovery;
    if (!recovery) return;
    const notice = cronInterruptedNotice(record.title, disposition, reason);
    if (!notice || !this.deps.projectExists(record.projectId)) return;
    try {
      recovery.postNotice(record.projectId, notice, record.turnId ?? newId("t"), record.createdBy);
    } catch (err) {
      log.warn("cron interruption notice failed", { channel: "task_panel", jobId: record.jobId, projectId: record.projectId, err: String(err) });
    }
  }

  /** 不重跑：写处置行、摘掉上一个进程留下的记录；连着第二次被打断的再推主人一条（先摘记录再推 —— 推完没摘成会在下次启动再推一遍）。 */
  private skip(record: CronRunRecord, reason: CronInterruptedSkipReason, extra: Record<string, unknown> = {}): void {
    this.dispose(record, "skipped", reason, extra);
    this.deps.ledger?.dropLeftover(record.jobId);
    if (reason !== "second_interruption") return;
    try {
      this.deps.recovery?.notifyOwner(cronInterruptedOwnerBody(record));
    } catch (err) {
      log.warn("cron interruption notice failed", { channel: "owner", jobId: record.jobId, err: String(err) });
    }
  }

  /** 不必起跑就能定的跳过理由（任务没了 / 停用了 / 已经是重跑 / 下一次正常时刻到了）；都不是 ⇒ 把任务行交回去。 */
  private rerunCandidate(record: CronRunRecord, now: number): { job: CronJob } | { reason: CronInterruptedSkipReason } {
    const job = this.deps.db.getCronJob(record.jobId);
    if (!job) return { reason: "job_deleted" };
    if (!job.enabled) return { reason: "job_disabled" };
    if (record.attempt >= 2) return { reason: "second_interruption" };
    if (job.nextRunAt <= now) return { reason: "next_occurrence_due" };
    return { job };
  }

  /**
   * 启动时读上一个进程留下的在途记录。当场定得了的当场写处置行（接管 / 子进程已跑完 / 各种跳过），
   * 要重跑的先记着、第一轮扫描再起跑 —— 启动这一拍别的部件还在装配，起一轮不合适。
   * **必须在滚动错过的点之前调**：「下一次正常时刻已经到了」要拿滚动之前的 next_run_at 判。
   */
  private collectInterrupted(now: number): void {
    const ledger = this.deps.ledger;
    if (!ledger) return;
    for (const record of ledger.leftovers()) {
      if (record.kind === "action") {
        const left = recoverCronAction(record);
        if (left.state === "adopted") {
          this.dispose({ ...record, childPid: left.childPid }, "adopted", null);
          continue;
        }
        // 子进程自己收了口（跑成了，或它自己失败了）⇒ 这一发不算丢，不重跑；被信号打死的往下走、按「丢了」处置
        if (left.state === "completed" && !left.killed) {
          this.skip(record, "child_completed", { ok: left.ok, exitCode: left.exitCode });
          continue;
        }
      }
      const candidate = this.rerunCandidate(record, now);
      if ("reason" in candidate) this.skip(record, candidate.reason);
      else this.pendingReruns.push(record);
    }
  }

  /** 每轮扫描开头：把还记着的重跑起掉。先于到点的任务 —— 下一次正常时刻此刻到了的，这里先按 `next_occurrence_due` 收掉，再由下面正常触发。 */
  private settleInterrupted(now: number): void {
    const ledger = this.deps.ledger;
    if (!ledger || this.pendingReruns.length === 0) return;
    const waiting: CronRunRecord[] = [];
    for (const record of this.pendingReruns) {
      const candidate = this.rerunCandidate(record, now);
      if ("reason" in candidate) {
        this.skip(record, candidate.reason);
        continue;
      }
      const job = candidate.job;
      if (!this.deps.projectExists(job.projectId)) {
        this.skip(record, "project_missing");
        continue;
      }
      let fired: CronFireOutcome | void;
      try {
        fired = ledger.withOccurrence(job.id, { scheduledAt: record.scheduledAt, attempt: record.attempt + 1 }, () => this.deps.fire(job));
      } catch (err) {
        this.skip(record, "rerun_failed", { err: String(err) });
        continue;
      }
      // 工作机连不上 / 切换期准入闸关着：这一发没起 —— 留到下一轮再试。不会无限挂：下一次正常时刻一到就按 next_occurrence_due 收掉。
      if (fired === "deferred_unreachable" || fired === "skipped_host_updating") {
        waiting.push(record);
        continue;
      }
      if (fired === "dropped_busy") {
        this.skip(record, "seat_busy");
        continue;
      }
      // R8-CRON-1 · 作者已不在项目：hub 已把任务停用 ⇒ 按「任务此后已被停用」收口
      if (fired === "skipped_author_gone") {
        this.skip(record, "job_disabled");
        continue;
      }
      // prompt 型任务只有席位答 started 才算起来了（项目登记 / 目录不在时席位不收）；动作型的成败由它自己的 fired / finished / failed 行说
      if (!job.action && fired !== "started") {
        this.skip(record, "project_missing");
        continue;
      }
      this.dispose(record, "rerun", null);
      ledger.dropLeftover(job.id);
    }
    this.pendingReruns = waiting;
  }

  /**
   * 启动：先处置**被上一个进程的重启打断**的那几发（见 `collectInterrupted`），再把**停机期间错过的点**向前滚
   * （用户拍板：跳过、不补跑），再开始扫。
   *
   * 滚动只发生在这里，**不在 tick 里**：运行期 tick 迟到（GC 停顿、机器忙）仍然应该照常
   * 触发，把两者混成一条判据会让"卡了 40 秒"变成静默漏跑 —— 那是最难查的一类漏执行。
   */
  start(): void {
    const now = Date.now();
    this.collectInterrupted(now);
    let rolled = 0;
    const touched = new Set<string>();
    // T270 · 从前只有 `{jobs: N}`：跳过的是哪个 job、跳了几次、本该哪一刻跑，一样都答不上
    const missed: Record<string, unknown>[] = [];
    for (const job of this.deps.db.listAllCronJobs()) {
      if (!job.enabled) continue;
      const next = rollForwardMissed(job.schedule, job.nextRunAt, now);
      if (next === job.nextRunAt) continue;
      this.deps.db.updateCronJob({ ...job, nextRunAt: next });
      touched.add(job.projectId);
      rolled += 1;
      if (missed.length < MISSED_LOG_JOBS_MAX) missed.push(missedRunsOf(job, now, next));
    }
    if (rolled > 0) {
      log.info("skipped missed cron runs from downtime", {
        jobs: rolled,
        missed,
        ...(rolled > missed.length ? { missedTruncated: rolled - missed.length } : {}),
      });
    }
    for (const projectId of touched) this.deps.onChanged(projectId);

    // 已知缺口：调度器自己没有心跳 —— 没有到点的 job 时 tick 一行不记，日志上「本来就不该跑」与「该跑却没跑
    // （timer 没了 / tick 卡住）」分不开；要分开得有一条低频的「tick 还活着 + 最近到点时刻」心跳。
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 立即扫一遍（新建/改期后调用，让"下一分钟就该跑"的任务不必等下一个 tick）。 */
  tick(): void {
    const now = Date.now();
    // 接管来的动作子进程退出了没有（退出了就补收口行）；被重启打断、等着重跑的那几发在这里起跑
    pollAdoptedCronActions();
    this.settleInterrupted(now);
    for (const job of this.deps.db.listDueCronJobs(now)) {
      // **先推进 next_run_at，再触发**：触发链路是同步入队/起轮，万一它抛了，
      // 时刻已经推过去，不会在下一个 tick 里对同一时刻反复重试（那会连着刷屏）。
      const nextRunAt = nextCronRun(job.schedule, now);
      const updated: CronJob = { ...job, lastRunAt: now, nextRunAt };
      this.deps.db.updateCronJob(updated);
      this.deps.onChanged(job.projectId);

      // **到点就记一条 `cron fired`，在任何分支之前**（B14）。
      // 病灶原样：这里此前只在**异常与跳过**路径上有日志，成功那条一个字不记 ——
      // 于是「跑了」「跑了但没产出」「根本没触发」在日志里完全不可区分
      // （实测 pm2-out.log 连续 4h02m 零行，横跨 06:00 的 daily job）。
      // `scheduledAt` 取的是**这一次本该跑的时刻**（`job.nextRunAt` 推进之前的那个），
      // 不是刚算出来的下一次 —— 后者回答不了"这条记录对应哪一个点"。
      // **降 debug（T55）**：`fired` 与 `finished` 在实测里严格 164:164 配对、间隔 <1s，
      // 而 `finished` 是**无条件写**的收口行（下面那句）——留 debug 供细查，默认级别只看收口。
      // 归属字段（title/projectId/scheduledAt）**随之搬到 `finished` 上**：纯降级会把
      // 「哪个项目、哪一次调度」从默认级别整类抹掉，那是拿降噪换可查性，不是降噪。
      const scheduledAt = new Date(job.nextRunAt).toISOString();
      log.debug("cron fired", { jobId: job.id, title: job.title, projectId: job.projectId, scheduledAt });
      const startedAt = Date.now();
      let ok = false;
      let outcome: CronOutcome = "fired";
      // T57 ③ · 分段耗时：`ms` 只说"一共多久"，2026-08-06 那次 8108ms 花在哪一个字都没有。
      // 这里把 `ms` **拆开**成它真正由哪几段构成 —— 判据要的是"各段之和能解释总时长"，
      // 不是"有个 stages 字段"（`stages:{fire:0}` 那种字段齐全、却依旧答不出 8 秒去哪了）。
      const stages: Record<string, number> = {};
      const stage = <T>(name: string, fn: () => T): T => {
        const t0 = Date.now();
        try {
          return fn();
        } finally {
          stages[name] = Date.now() - t0;
        }
      };
      if (!stage("exists", () => this.deps.projectExists(job.projectId))) {
        log.warn("cron job points at a project that no longer exists — skipping", { jobId: job.id, projectId: job.projectId });
        outcome = "skipped_missing_project";
      } else {
        try {
          // 这一发绑定的是 `job.nextRunAt` 那一次调度的第一次尝试（账本据此在重启后认出「同一次调度」）
          const ledger = this.deps.ledger;
          const fired = stage("fire", () =>
            ledger ? ledger.withOccurrence(job.id, { scheduledAt: job.nextRunAt, attempt: 1 }, () => this.deps.fire(updated)) : this.deps.fire(updated),
          );
          ok = true;
          // AUDIT 3de86202 #3 · 席位收下但本发没跑（忙丢弃 / 切换期准入闸）⇒ outcome 如实记，不再一律 fired
          if (fired === "dropped_busy" || fired === "skipped_host_updating" || fired === "skipped_author_gone") outcome = fired;
          if (fired === "deferred_unreachable") {
            // 2-5 · 顺延：这一发没跑 —— 时刻拨回到一分钟后（不晚于下一次正常时刻），last_run_at 仍是上一次真跑的那一刻
            outcome = fired;
            this.deps.db.updateCronJob({ ...job, nextRunAt: Math.min(nextRunAt, now + CRON_DEFER_RETRY_MS) });
            this.deps.onChanged(job.projectId);
          }
        } catch (err) {
          log.warn("cron fire failed", { jobId: job.id, err: String(err) });
          outcome = "failed";
        }
      }
      // **收口这条无条件写**（原来的 `continue` 换成 if/else 就是为了它）：
      // 少了它，「起来了但卡在 fire 里」与「跑完了」又变成同一个样子。
      const ms = Date.now() - startedAt;
      // **慢于 1s 才带 stages**：快路径不加噪音（T55 刚把这条通道砍瘦，别原地欠回来）。
      // T61 · 成功且快的班降 debug（out 里每天几十条同一事实）——**失败（ok:false）或慢班
      // （ms > SLOW_CRON_MS）仍 info**：那两类是要盯的，且慢班带 stages 的 T57 R3 语义不动。
      // 判据是「ok:true **且** 快」两条同时成立才降；只看 ms 的弱版本会把失败的快班也藏掉。
      log[cronFinishedLogLevel(ok, ms)]("cron finished", {
        jobId: job.id,
        title: job.title,
        projectId: job.projectId,
        scheduledAt,
        ok,
        ms,
        outcome,
        ...(ms > SLOW_CRON_MS ? { stages } : {}),
      });
    }
  }
}
