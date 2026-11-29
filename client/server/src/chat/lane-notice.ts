/**
 * 任务占道时给聊天里的人一句话（2026-10-25 Ethan）。两种场合、同一套占道者判读（`engine/lane-block.ts` 的 `LaneBlock`）：
 *  ① **持有回执**：消息被静默持有，而占道的是**任务房里的轮**（Auto-Run / 定时任务 / Review·相位对账）⇒ chat 里当场一条系统行。
 *     T210（2026-09-02）只认 Auto-Run，这里扩到三种。对话轮在途 / FIFO 前有持有 / compact / 轮外 self-turn / 引擎锁的持有照旧静默
 *     （B8：队列角标是回执，不许变成逐条噪音）。同一占道段只回执一次（`laneTaskKey`）。
 *  ② **只读降级**：对话席拿不到写道、本轮只读回答 ⇒ 回复之前一条系统行，说明本轮只读、被谁占道。
 * 文案是英文罐头，按读者 Output Lang 翻译（随 `warmNoticeTranslations` 预热）；`{title}` 占位翻完再填任务名，译文丢了占位就回英文模板填。
 */
import type { LaneBlock } from "../engine/lane-block.js";

/** 占道的任务是哪一种。null = 占道者不是任务（或道根本没被占），不提醒。 */
export type LaneTask = { kind: "autorun" } | { kind: "cron"; title: string | null } | { kind: "engine-task" };

export const LANE_NOTICE = {
  /** T210 · Auto-Run 持有回执（措辞按 Meng 的大意：已进队列、后台任务结束后自动执行）。 */
  queuedDuringRun: "Your message is queued — Auto-Run is working in the background right now. It will be picked up automatically as soon as the background tasks finish.",
  queuedDuringCron: "Your message is queued — the scheduled task “{title}” is running on this project right now. It will be picked up automatically as soon as that task finishes.",
  queuedDuringCronUntitled: "Your message is queued — a scheduled task is running on this project right now. It will be picked up automatically as soon as that task finishes.",
  queuedDuringEngineTask: "Your message is queued — a Review or phase-check turn is running on this project right now. It will be picked up automatically as soon as it finishes.",
  readOnlyDuringRun: "This reply is read-only — Auto-Run is working on this project right now. GenkiAI can read and answer, but it cannot change files or run commands in this turn.",
  readOnlyDuringCron: "This reply is read-only — the scheduled task “{title}” is running on this project right now. GenkiAI can read and answer, but it cannot change files or run commands in this turn.",
  readOnlyDuringCronUntitled: "This reply is read-only — a scheduled task is running on this project right now. GenkiAI can read and answer, but it cannot change files or run commands in this turn.",
  readOnlyDuringEngineTask: "This reply is read-only — a Review or phase-check turn is running on this project right now. GenkiAI can read and answer, but it cannot change files or run commands in this turn.",
  readOnlyBusy: "This reply is read-only — this project's engine lane is busy right now. GenkiAI can read and answer, but it cannot change files or run commands in this turn.",
} satisfies Record<string, string>;

const TITLE_PLACEHOLDER = "{title}";
const TITLE_MAX = 60;

/** 任务名进文案前收一收：空白压成一个空格、去首尾、超长截断（任务名是用户随手起的）。 */
function cleanTitle(title: string | null | undefined): string | null {
  const t = (title ?? "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/**
 * 持有 / 降级那一刻的占道者是不是「任务房里的轮」。
 * `runHolding`（两条路由的 `runHolding`：Auto-Run 运行态且没让路）优先 —— Auto-Run 阶段轮在 LaneBlock 里是 session_busy + origin autorun，
 * 阶段间隙道空着也仍在 run 里。其余按 LaneBlock：定时任务席（seat cron）与来源 engine 的引擎轮（Review 按钮 / gate 相位对账）算任务；
 * 对话轮（seat chat / origin engine-chat）、compact、轮外 self-turn、引擎锁都不算。
 */
export function laneTaskOf(block: LaneBlock | null, runHolding: boolean, cronTitleOf: (jobId: string) => string | null): LaneTask | null {
  if (runHolding) return { kind: "autorun" };
  if (!block) return null;
  if (block.blockedBy === "autorun") return { kind: "autorun" };
  if (block.blockedBy !== "session_busy") return null;
  const h = block.holder;
  if (h.compact || h.outOfTurn) return null;
  if (h.seat === "cron") return { kind: "cron", title: cleanTitle(h.jobId ? cronTitleOf(h.jobId) : null) };
  if (h.seat !== "engine") return null;
  if (h.origin === "autorun") return { kind: "autorun" };
  if (h.origin === "cron") return { kind: "cron", title: null };
  if (h.origin === "engine") return { kind: "engine-task" };
  return null;
}

/** 回执去抖的键：同一占道段一条。Auto-Run 一个 run 一段（run 落幕时 hub 清键）；定时任务 / Review 按那一轮的 turnId 分段。 */
export function laneTaskKey(task: LaneTask, block: LaneBlock | null): string {
  if (task.kind === "autorun") return "autorun";
  return `${task.kind}:${block?.holder.turnId ?? block?.holder.jobId ?? "?"}`;
}

/** 持有回执的英文模板 + 要填的任务名（null = 模板里没有占位）。 */
export function queuedNoticeFor(task: LaneTask): { template: string; title: string | null } {
  if (task.kind === "autorun") return { template: LANE_NOTICE.queuedDuringRun, title: null };
  if (task.kind === "engine-task") return { template: LANE_NOTICE.queuedDuringEngineTask, title: null };
  return task.title ? { template: LANE_NOTICE.queuedDuringCron, title: task.title } : { template: LANE_NOTICE.queuedDuringCronUntitled, title: null };
}

/** 只读降级提示的英文模板 + 要填的任务名。占道者不是任务（引擎锁 / 对话轮 / compact …）⇒ 只说道忙。 */
export function readOnlyNoticeFor(task: LaneTask | null): { template: string; title: string | null } {
  if (!task) return { template: LANE_NOTICE.readOnlyBusy, title: null };
  if (task.kind === "autorun") return { template: LANE_NOTICE.readOnlyDuringRun, title: null };
  if (task.kind === "engine-task") return { template: LANE_NOTICE.readOnlyDuringEngineTask, title: null };
  return task.title ? { template: LANE_NOTICE.readOnlyDuringCron, title: task.title } : { template: LANE_NOTICE.readOnlyDuringCronUntitled, title: null };
}

/** 译文里填任务名：占位还在就填译文；译文把占位弄丢了就回英文模板填（宁可英文，不可少了任务名）。没有任务名的模板原样回。 */
export function fillNoticeTitle(localized: string, template: string, title: string | null): string {
  if (title === null) return localized;
  if (localized.includes(TITLE_PLACEHOLDER)) return localized.replace(TITLE_PLACEHOLDER, title);
  return template.replace(TITLE_PLACEHOLDER, title);
}
