/**
 * 定时任务每一轮在任务面 Logs 里的那**一条**（2026-10-25 Ethan）。
 *
 * 从前 cron 席只在收尾投最终正文：起跑在 Logs 里没有一行，被 Stop all 停掉的轮什么都不留。现在一轮恒一条、同 id 原地更新
 * （`db.upsertMessage` 对任务房维护 `taskContentUpdatedAt`，客户端 `updateMessages` 按 id 原位替换）：
 *   起跑 ⇒ 「Scheduled task "X" started · HH:MM:SS」（不带 emoji；只读轮加一行原因）
 *   完成 ⇒ 🍺 + 用时 + 最终正文（正文为空也留一句，一轮不许凭空消失）
 *   停止 ⇒ 🛑 + 谁停的 / 被服务重启打断 + 已跑多久
 *   失败 / 顺延 ⇒ ⚠️（失败文案与从前的英文失败回执逐字相同）
 * 小时任务跑 72 小时也只占 72 行。
 *
 * 文案是**英文罐头**（app 内部不写中文），`{占位}` 翻完再填：hub `postCronTaskLog` 按创建者 Output Lang 经 `translator.peek` 出，
 * 整表随 `warmNoticeTranslations` 预热；译文把占位弄丢了就回英文模板填。模型的最终正文是 `{reply}` 的填充值，不翻。
 * 这里只组装 pieces（模板 + 填充值）与英文渲染，零 I/O：cron-seat 组装，hub 渲染，冒烟从 dist 断言。
 */
import type { CronRunState } from "@genkiai-studio/shared/cron";
import type { CancelReason } from "../engine/cli-session.js";
import type { LaneBlock } from "../engine/lane-block.js";
import { hostTimeZone, validTimeZone } from "../requester-time.js";

export const CRON_RUN_LOG = {
  started: 'Scheduled task "{title}" started · {time}',
  readOnlyAutorun: "This run is read-only: Auto-Run is running, so it can read and answer but cannot change files or run commands.",
  readOnlyEngineLocked: "This run is read-only: the engine is locked ({reason}), so it can read and answer but cannot change files or run commands.",
  readOnlyCompact: "This run is read-only: a Free-up-memory compaction is running, so it can read and answer but cannot change files or run commands.",
  readOnlyChat: "This run is read-only: a chat turn is running, so it can read and answer but cannot change files or run commands.",
  readOnlyCron: "This run is read-only: another scheduled task is running, so it can read and answer but cannot change files or run commands.",
  readOnlyEngineTask: "This run is read-only: a Review or phase-check turn is running, so it can read and answer but cannot change files or run commands.",
  readOnlyBusy: "This run is read-only: the engine lane is busy, so it can read and answer but cannot change files or run commands.",
  done: '🍺 Scheduled task "{title}" finished · took {duration}\n\n{reply}',
  doneEmpty: '🍺 Scheduled task "{title}" finished · took {duration}\n\n(this run produced no text output)',
  stoppedBy: '🛑 Scheduled task "{title}" was stopped by {by} · ran {duration}',
  stoppedRestart: '🛑 Scheduled task "{title}" was interrupted by a service restart · ran {duration}',
  stopped: '🛑 Scheduled task "{title}" was stopped · ran {duration}',
  failed: '⚠️ Scheduled task "{title}" failed: {error}',
  deferred: '⚠️ Scheduled task "{title}" was cut off: the work machine is unreachable, deferred to the next scheduled time · ran {duration}',
  // 调度器启动时对上一个进程被重启打断的那一发的处置说明（scheduler.ts `cronInterruptedNotice`；另落一条，不是这一轮那一条）
  interruptedRerun: '⚠️ Scheduled task "{title}" was interrupted by a service restart; it is being re-run once now.',
  interruptedSecond: '⚠️ Scheduled task "{title}" was re-run once after a service restart interrupted it, and the re-run was interrupted by another restart — it will not be re-run again; the next scheduled run is unaffected.',
  interruptedNextDue: '⚠️ Scheduled task "{title}" was interrupted by a service restart; its next scheduled time has already arrived, so the interrupted run is not repeated.',
  interruptedDisabled: '⚠️ Scheduled task "{title}" was interrupted by a service restart; the task has since been disabled, so it was not re-run.',
  interruptedSeatBusy: '⚠️ Scheduled task "{title}" was interrupted by a service restart; another scheduled task of this project is running, so it was not re-run.',
  interruptedRerunFailed: '⚠️ Scheduled task "{title}" was interrupted by a service restart; the re-run could not be started.',
} satisfies Record<string, string>;

/** Logs 那一条的落库引用：`id` 在 fire 时铸，`createdAt` 首发后由 hub 回填（之后的更新钉这个值，不让这条随自己变长往时间线下方跳）。 */
export interface CronRunLogRef {
  id: string;
  createdAt: number | null;
}

/** 一段文案 = 英文模板 + 占位的填充值（填充值不翻：任务名、时刻、用时、人名、模型正文）。 */
export interface CronRunLogPiece {
  template: string;
  vars: Record<string, string>;
}

/** 席位交给 hub 的一次落库：`pieces` 供按读者语言渲染，`text` 是英文渲染（翻译器不在场 / 冒烟桩直接用）。
 *  T350 · `state` = 这一轮此刻的状态，hub 把它写进那一行的 `meta.cronRun`（两端据此决定回复按钮与输入层的副标题）。
 *  调度器的通告（`cronInterruptedNotice`）不是「这一轮那一条」，没有 `state`。 */
export interface CronRunLogPayload {
  pieces: CronRunLogPiece[];
  text: string;
  state?: CronRunState;
}

const PLACEHOLDER = /\{(\w+)\}/g;

/** 一遍填完所有占位（填充值里再出现 `{x}` 也不会被二次替换）；模板里没有的占位名不动。 */
function fill(template: string, vars: Record<string, string>): string {
  return template.replace(PLACEHOLDER, (whole, key: string) => (key in vars ? vars[key]! : whole));
}

/** 译文里填占位：模板里的每个占位译文都还在 ⇒ 填译文；弄丢了任何一个 ⇒ 回英文模板填（宁可英文，不可少了任务名 / 正文）。 */
export function fillRunLogTemplate(localized: string, template: string, vars: Record<string, string>): string {
  const keys = [...template.matchAll(PLACEHOLDER)].map((m) => m[1]!);
  const intact = keys.every((k) => localized.includes(`{${k}}`));
  return fill(intact ? localized : template, vars);
}

/** 按读者语言渲染整条：每段模板各自过 `localize`（hub 给 `translator.peek`），再填占位，段间换行。 */
export function renderRunLog(pieces: readonly CronRunLogPiece[], localize: (template: string) => string): string {
  return pieces.map((p) => fillRunLogTemplate(localize(p.template), p.template, p.vars)).join("\n");
}

/** pieces → 交 hub 的落库形态（附英文渲染）。 */
export function cronRunLogPayload(pieces: CronRunLogPiece[], state?: CronRunState): CronRunLogPayload {
  return { pieces, text: renderRunLog(pieces, (t) => t), ...(state ? { state } : {}) };
}
const payload = cronRunLogPayload;

/** 用时：秒以下四舍五入到秒；「35 s」「3 min 16 s」，满一小时「1 h 2 min」。 */
export function formatRunDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${s} s`;
  return `${s} s`;
}

/** 起跑时刻 HH:MM:SS，按创建者时区（没记到 / 认不出 ⇒ 主机时区）。 */
export function formatRunClock(at: number, tz: string | null | undefined, hostTz: string = hostTimeZone()): string {
  const zone = validTimeZone(tz) ?? validTimeZone(hostTz) ?? "UTC";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(at))
      .map((part) => [part.type, part.value]),
  );
  return `${parts["hour"]}:${parts["minute"]}:${parts["second"]}`;
}

/** 只读轮的那一行：按占道者（LaneBlock，engine/lane-block.ts）选模板，整句翻；引擎锁的原因是填充值。 */
export function readOnlyPiece(block: LaneBlock | null | undefined): CronRunLogPiece {
  if (!block) return { template: CRON_RUN_LOG.readOnlyBusy, vars: {} };
  if (block.blockedBy === "autorun") return { template: CRON_RUN_LOG.readOnlyAutorun, vars: {} };
  if (block.blockedBy === "engine_locked") return { template: CRON_RUN_LOG.readOnlyEngineLocked, vars: { reason: block.holder.reason ?? "locked" } };
  const h = block.holder;
  if (h.compact) return { template: CRON_RUN_LOG.readOnlyCompact, vars: {} };
  if (h.seat === "chat") return { template: CRON_RUN_LOG.readOnlyChat, vars: {} };
  if (h.seat === "cron") return { template: CRON_RUN_LOG.readOnlyCron, vars: {} };
  if (h.origin === "autorun") return { template: CRON_RUN_LOG.readOnlyAutorun, vars: {} };
  if (h.origin === "engine") return { template: CRON_RUN_LOG.readOnlyEngineTask, vars: {} };
  return { template: CRON_RUN_LOG.readOnlyBusy, vars: {} };
}

export interface CronRunStartFacts {
  title: string;
  startedAt: number;
  /** 创建者时区（db users.tz），没记到 ⇒ null。 */
  tz: string | null;
  /** 只读轮带占道者；全权限轮 null。 */
  readOnly: LaneBlock | null | undefined;
  /** 只读轮且 `readOnly` 为 null 时仍要标只读（占道者没探到） ⇒ 传 true。 */
  readOnlyUnknown?: boolean;
  /** 主机时区（测试注入；缺省现取）。 */
  hostTz?: string;
}

/** 起跑：不带 emoji（Ethan 2026-10-25）。只读轮第二段说明本轮只读、被谁占道。 */
export function cronRunStarted(facts: CronRunStartFacts): CronRunLogPayload {
  const pieces: CronRunLogPiece[] = [{ template: CRON_RUN_LOG.started, vars: { title: facts.title, time: formatRunClock(facts.startedAt, facts.tz, facts.hostTz) } }];
  if (facts.readOnly || facts.readOnlyUnknown) pieces.push(readOnlyPiece(facts.readOnly ?? null));
  return payload(pieces, "running");
}

/** 完成：🍺 + 用时，模型正文另起一段（`{reply}` 填充值，不翻）；空正文留一句。 */
export function cronRunDone(title: string, ms: number, reply: string): CronRunLogPayload {
  const body = reply.trim();
  const duration = formatRunDuration(ms);
  return payload([body ? { template: CRON_RUN_LOG.done, vars: { title, duration, reply: body } } : { template: CRON_RUN_LOG.doneEmpty, vars: { title, duration } }], "done");
}

export interface CronRunStopFacts {
  reason: CancelReason | null;
  /** 按 Stop all 的人（task.stopAll 的发帖人）；别的取消路径 null。 */
  by: string | null;
}

/** 停止：🛑。user_stop 点名按键的人；restart_shutdown 说被服务重启打断；其余只说已停止。 */
export function cronRunStopped(title: string, ms: number, how: CronRunStopFacts): CronRunLogPayload {
  const duration = formatRunDuration(ms);
  if (how.reason === "restart_shutdown") return payload([{ template: CRON_RUN_LOG.stoppedRestart, vars: { title, duration } }], "stopped");
  if (how.by) return payload([{ template: CRON_RUN_LOG.stoppedBy, vars: { title, duration, by: how.by } }], "stopped");
  return payload([{ template: CRON_RUN_LOG.stopped, vars: { title, duration } }], "stopped");
}

/** 失败：英文与从前收尾投的失败回执逐字相同（cron-flow / agent-reply-guard 等冒烟按它断言）。 */
export function cronRunFailed(title: string, failure: string): CronRunLogPayload {
  return payload([{ template: CRON_RUN_LOG.failed, vars: { title, error: failure || "unknown error" } }], "failed");
}

/** 顺延（2-5：轮跑到一半链路断了，不算失败，调度器拨到下一次正常时刻）。 */
export function cronRunDeferred(title: string, ms: number): CronRunLogPayload {
  return payload([{ template: CRON_RUN_LOG.deferred, vars: { title, duration: formatRunDuration(ms) } }], "deferred");
}
