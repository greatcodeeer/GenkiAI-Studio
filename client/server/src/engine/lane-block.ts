/**
 * T313 · 引擎单飞道（写道）为什么不空、被谁占着。
 *
 * 从前席位（cron 席 / 对话席）只拿到 `engineFree` 一个布尔值：引擎锁、本项目占道、Auto-Run 在途三个条件在主 wiring 里
 * 折成一个 bit，降级只读的那一轮说不出原因，占道的那一轮（turnId、占了多久、是不是在等人答卡）只能靠时间戳去对。
 * 这里是唯一的判定口子：`engineFree` 由它派生（= null），降级时把同一份结果并进席位已有的收尾行。
 */

/** 降级原因，按判定次序：整个 Studio 的引擎锁 → 本项目的道被一轮占着 → Auto-Run 在途且没有让路。 */
export type LaneBlockedBy = "engine_locked" | "session_busy" | "autorun";

export const LANE_BLOCKED_BY: readonly LaneBlockedBy[] = ["engine_locked", "session_busy", "autorun"];

/** 占道者（进日志的一层表：id、数字、布尔与封闭枚举）。没有的格不出现。 */
export interface LaneHolder {
  /** chat = 对话席全权限轮；cron = 定时任务席；engine = 引擎轮（@ / Auto-Run 阶段 / review …，来源看 `origin`）。 */
  seat?: "chat" | "cron" | "engine";
  turnId?: string | null;
  /** 引擎轮的来源（AskAttribution.origin）。 */
  origin?: string;
  jobId?: string;
  /** Auto-Run 此刻在跑的 item（组跑是组 leader）。 */
  itemId?: string | null;
  /** 从占道起到此刻。 */
  heldMs?: number | null;
  /** 此刻至少有一张卡开着、这一轮在等人答。 */
  askWaiting?: boolean;
  /** 这一轮到此刻等卡的总长（ask-wait-clock 口径）。 */
  askWaitMs?: number;
  /** 引擎道被轮外 self-turn 占着（没有前台轮）。 */
  outOfTurn?: true;
  /** 占道的是一次 compact（Free up memory），不是对话轮。 */
  compact?: true;
  /** engine_locked：锁的原因（`engineLockReason()`）。 */
  reason?: string;
}

export interface LaneBlock {
  blockedBy: LaneBlockedBy;
  holder: LaneHolder;
}

/** 外部占道方（对话席 / cron 席）自报的那几格：打日志时现取（turnId、等卡状态是这一刻的）。 */
export type ExternalLaneHolder = () => Pick<LaneHolder, "seat" | "turnId" | "jobId" | "askWaiting" | "askWaitMs">;

export interface LaneSessionFacts {
  engineLockReason(): string | null;
  isBusy(projectId: string): boolean;
  laneHolderOf(projectId: string): LaneHolder | null;
}

export interface LaneRunFacts {
  isActive(projectId: string): boolean;
  isYielding(projectId: string): boolean;
  currentItemOf(projectId: string): string | null;
}

/** Auto-Run 在途且没有让路 ⇒ autorun 那一格；否则 null。占道后的写权复查（`runBlocksWrite`）问的也是这一条。 */
export function autorunBlockOf(run: LaneRunFacts, projectId: string): LaneBlock | null {
  return run.isActive(projectId) && !run.isYielding(projectId) ? { blockedBy: "autorun", holder: { itemId: run.currentItemOf(projectId) } } : null;
}

/** null = 写道空闲（`engineFree` 为真）。三个条件与从前的 `engineFree` 逐条相同，只是不再折成一个 bit。 */
export function laneBlockOf(sessions: LaneSessionFacts, run: LaneRunFacts, projectId: string): LaneBlock | null {
  const lock = sessions.engineLockReason();
  if (lock !== null) return { blockedBy: "engine_locked", holder: { reason: lock } };
  if (sessions.isBusy(projectId)) return { blockedBy: "session_busy", holder: sessions.laneHolderOf(projectId) ?? {} };
  return autorunBlockOf(run, projectId);
}

/** 席位收尾行上的两格（只在降级的那一轮出现）。 */
export function laneBlockFields(block: LaneBlock | null | undefined): { laneBlockedBy: LaneBlockedBy; laneHolder: LaneHolder } | Record<string, never> {
  return block ? { laneBlockedBy: block.blockedBy, laneHolder: block.holder } : {};
}
