/**
 * T222 · cron 席**每 job 每窗口一条摘要**的聚合器（纯计数，不碰引擎）。
 *
 * 病灶：`告警扫描` 一个 job 24h 20 轮 = 40 行 start/end，19 轮 done、ms 11.7–50.3s —— 全是
 * "又跑了一遍、又成了"的同一事实，唯一那条失败被淹在里面。仿 hub 的 `连接摘要`：常规轮（`isRoutineCronTurnEnd`）的逐轮行
 * 折掉（cron-seat 的 turn span），这里按 `(projectId, jobId)` 攒一个窗口，到点（或关停前）冲出
 * 一条 `{runs, done, failed, cancelled, deferred, byLane, p50Ms, maxMs, p50WallMs, maxWallMs, readyMsMax}`（`deferred` = 2-5 轮到一半工作机连不上 / 控制面不可达，不算失败）。
 * 每个窗口是一段 span（第一轮入账开、冲刷收）：`cron job window summary` 是它的终局行，常规窗口（`judgeWindow`）折掉。
 *
 * T288 · `byLane{write, readOnly}`：道被占时 cron 降级只读跑，需要写的任务这一发什么都做不成，却同样记 done —— 只看 done 分不出这一窗真跑了几轮。
 * T313 · 窗里有只读轮时另带 `readOnlyBlockedBy{engine_locked, session_busy, autorun}`（各轮 turn end 的 `laneBlockedBy` 计数；没取到原因的轮不计）。
 *
 * T279 · `p50Ms` / `maxMs` 与免打基线按各轮 **activeMs**（墙钟扣掉等人答卡）算 —— 一轮问了人、人 4 小时后才点，
 * 不该把这一窗和此后 24h 的基线一起拉成 4 小时；原墙钟口径留在 `p50WallMs` / `maxWallMs`。
 *
 * 纪律：
 *  - **每一轮恰计入一个窗口一次**（record 即入账，与该轮的逐轮行降不降无关）；
 *  - 窗口以**第一轮的时刻**起算、宽 `windowMs`；到点由计时器冲刷（unref，不拖进程），
 *    迟到的 record（计时器已冲）开新窗；`runs = 0` 的窗口不存在（没有第一轮就没有窗口）；
 *  - 窗口宽 = job 周期时（IMD 的半点 job 都是 60 min），下一轮只要比上一轮早几秒收尾就落进同一窗 ⇒ runs:2 是常态，不是异常（T309：免打不看 runs）；
 *  - `flushAll()` 给关停：未满的窗口也冲出去，不丢账；关停冲的窗口一律 `windowMs` 写**实际**开了多久、带 `partial: true`（T309；计时器还没来得及冲的超宽窗口也一样）。
 */

import { LANE_BLOCKED_BY, type LaneBlockedBy } from "../engine/lane-block.js";
import { createLogger, type Span } from "../log.js";

/** 摘要行一向是 cron 席的行（`(cron-seat) cron job window summary`）：窗口 span 用同一个 scope。 */
const log = createLogger("cron-seat");

/** 席位轮"慢"的尺子（T222，Ethan 2026-09-05 拍板 2 分钟）。**不是** scheduler 的 `SLOW_CRON_MS=1000`
 *  —— 那把尺子量的是 fire 路径；席位轮实测 11.7–50.3s 全大于 1s，照抄等于一条不降。
 *  测试可经 `STUDIO_SLOW_CRON_TURN_MS` 注入缩短（生产不设）。 */
export const SLOW_CRON_TURN_MS = Number(process.env["STUDIO_SLOW_CRON_TURN_MS"] ?? "") || 120_000;

/** T288 · 只读轮「空跑」的尺子：道被占时 cron 降级只读跑，需要写的任务这一发什么都做不成，几秒就以 done 收尾。
 *  这样的轮（fullAccess:false ∧ done ∧ activeMs < 30 s）不折进摘要，turn end 留 info —— 否则默认通道把它和真跑完的一轮记成同一个 done。 */
export const READONLY_IDLE_CRON_TURN_MS = 30_000;

/**
 * **`cron task turn end` 折不折**（cron-seat 的 turn span 收尾时问它）：常规轮（done ∧ activeMs ≤ SLOW_CRON_TURN_MS）的 turn end
 * 由本窗摘要承载 ⇒ 折（debug）；failed / cancelled / deferred / 慢轮仍是默认通道的一行（要盯的那几类，字段不变）。
 *  - T279 · 慢只看 `activeMs`（墙钟扣掉等人答卡）：人隔几小时才点卡不是这一轮慢；墙钟 `ms` 不参与判定。
 *  - T288 · 只读快轮（fullAccess:false ∧ activeMs < READONLY_IDLE_CRON_TURN_MS）的 done 不折：它多半是写不了的空跑。
 *  - T316 ③ · 比该 job 近 24h 基线慢 5 倍（`slowVsBaseline`）不折：即时一行（带 breakdown）。
 *  - T318 · 这一轮答过卡（`asksAnswered` > 0）不折：这一行承载它们的 `ask answered`（`asks`）。
 * `fullAccess`：这一轮有没有写权（cron 席 `entry.fullAccess`；mock 席 null）。
 */
export function isRoutineCronTurnEnd(t: { outcome: string; activeMs: number; fullAccess?: boolean | null; slowVsBaseline?: boolean; asksAnswered?: number }): boolean {
  if (t.slowVsBaseline) return false;
  if ((t.asksAnswered ?? 0) > 0) return false;
  if (t.outcome === "done" && t.fullAccess === false && t.activeMs < READONLY_IDLE_CRON_TURN_MS) return false;
  return t.outcome === "done" && t.activeMs <= SLOW_CRON_TURN_MS;
}

export interface TurnSample {
  /** `deferred`（2-5）：轮跑到一半链路那一侧断了（工作机连不上 / 控制面不可达）—— 不是任务失败，顺延到下一次正常时刻。 */
  outcome: "done" | "failed" | "cancelled" | "deferred";
  /** 起轮到收尾的墙钟。 */
  ms: number;
  /** T279 · `ms` 扣掉等人答卡（`cron task turn end` 同名字段）；缺省 = `ms`（没问过卡）。 */
  activeMs?: number;
  readyMs: number | null;
  /** T288 · 这一轮有没有写权（`cron task turn end` 同名字段）；mock 席 null（两道都不计）。 */
  fullAccess?: boolean | null;
  /** T313 · 只读轮的降级原因（`cron task turn end` 的 `laneBlockedBy`）；写道轮 / 没取到 ⇒ null。 */
  blockedBy?: LaneBlockedBy | null;
}

export interface TurnWindowSummary {
  projectId: string;
  jobId: string;
  title: string;
  /** 窗口宽：到点 / 迟到 record 冲的 = 配置的宽；关停冲刷（`partial`）= 第一轮到冲刷那一刻实际开了多久。 */
  windowMs: number;
  /** T309 · 关停（`flushAll`）冲的窗口才有，恒 true；到点 / 迟到 record 冲的不带这一格。 */
  partial?: true;
  runs: number;
  done: number;
  failed: number;
  cancelled: number;
  deferred: number;
  /** T288 · 按写权分道的轮数（fullAccess true / false）；mock 席（null）两道都不计，故两数之和可小于 runs。 */
  byLane: { write: number; readOnly: number };
  /** T313 · 只在 `byLane.readOnly > 0` 时出现：只读轮按降级原因计数（三个键恒在）。 */
  readOnlyBlockedBy?: Record<LaneBlockedBy, number>;
  /** 各轮 activeMs 的中位数（偶数个取下中位，不插值——读日志的人要的是"典型一轮自己干了多久"）。 */
  p50Ms: number;
  maxMs: number;
  /** T279 · 同口径的墙钟（含等人答卡）：与 p50Ms / maxMs 对比即见这一窗被人等拖了多久。 */
  p50WallMs: number;
  maxWallMs: number;
  /** 各轮 readyMs 的最大值；全 null 时为 null（mock/未就绪的轮不伪造 0）。 */
  readyMsMax: number | null;
}

interface Window {
  projectId: string;
  jobId: string;
  title: string;
  startedAt: number;
  samples: TurnSample[];
  timer: ReturnType<typeof setTimeout> | null;
  /** 这一窗的生命周期记录：第一轮入账开，`flush` 收（摘要行 = 它的终局行）。 */
  span: Span;
}

function readOnlyBlockedByOf(samples: readonly TurnSample[]): { readOnlyBlockedBy: Record<LaneBlockedBy, number> } | Record<string, never> {
  const readOnly = samples.filter((s) => s.fullAccess === false);
  if (readOnly.length === 0) return {};
  const counts = Object.fromEntries(LANE_BLOCKED_BY.map((k) => [k, readOnly.filter((s) => s.blockedBy === k).length])) as Record<LaneBlockedBy, number>;
  return { readOnlyBlockedBy: counts };
}

function lowerMedian(sorted: readonly number[]): number {
  return sorted.length > 0 ? sorted[Math.floor((sorted.length - 1) / 2)]! : 0;
}

export function summarizeWindow(w: Pick<Window, "projectId" | "jobId" | "title" | "samples">, windowMs: number, partial = false): TurnWindowSummary {
  const active = w.samples.map((s) => s.activeMs ?? s.ms).sort((a, b) => a - b);
  const wall = w.samples.map((s) => s.ms).sort((a, b) => a - b);
  const ready = w.samples.map((s) => s.readyMs).filter((v): v is number => typeof v === "number");
  return {
    projectId: w.projectId,
    jobId: w.jobId,
    title: w.title,
    windowMs,
    ...(partial ? { partial: true as const } : {}),
    runs: w.samples.length,
    done: w.samples.filter((s) => s.outcome === "done").length,
    failed: w.samples.filter((s) => s.outcome === "failed").length,
    cancelled: w.samples.filter((s) => s.outcome === "cancelled").length,
    deferred: w.samples.filter((s) => s.outcome === "deferred").length,
    byLane: { write: w.samples.filter((s) => s.fullAccess === true).length, readOnly: w.samples.filter((s) => s.fullAccess === false).length },
    ...readOnlyBlockedByOf(w.samples),
    p50Ms: lowerMedian(active),
    maxMs: active.length > 0 ? active[active.length - 1]! : 0,
    p50WallMs: lowerMedian(wall),
    maxWallMs: wall.length > 0 ? wall[wall.length - 1]! : 0,
    readyMsMax: ready.length > 0 ? Math.max(...ready) : null,
  };
}

/**
 * T240 · 免打判据：这一窗是不是「常规」—— 无 failed/cancelled/deferred，且 p50 与 max 都落在该 job 近期基线（已冲窗口 p50 的中位数）的 ×0.5～×2 内。
 * T309 · 按**结果**判，不再要求 runs 1：窗口宽 = job 周期时一窗两轮是常态（实测 IMD 24 h 里 10 个 runs:2 的窗口一个都没免掉）；基线经 `BaselineStore` 跨重启保留。
 */
export interface WindowVerdict {
  routine: boolean;
  /** 基线：该 (project, job) 近 `baselineMs` 内已冲窗口的 p50 中位数；窗口数不足 `minBaselineWindows` 时为 null（不免打） */
  baselineP50Ms: number | null;
  baselineWindows: number;
}

/**
 * T309 · 免打基线的落盘口（cron 席给 Studio 的 kv）：基线从前只在内存，重启即丢 —— 一天 12 次重启时每次都要重攒 3 窗，
 * 一窗都免不掉（10-13 → 10-14 IMD 回放 35 → 33 行；跨重启保留后 7 行）。键 = `projectId\u0000jobId`，值 = 该 job 已冲窗口的 (时刻, p50)。
 * 读不出 / 形状不对 ⇒ 当没有（基线为空，照打 INFO —— 与从前同一个保守方向）。
 */
export interface BaselineStore {
  load(): unknown;
  save(history: Record<string, Array<{ at: number; p50Ms: number }>>): void;
}

/** T240 · 免打要有多少个历史窗口垫底（历史不足按今天照打）。 */
export const MIN_BASELINE_WINDOWS = 3;
/** T240 · 基线回看宽度（缺省 24h；测试注入缩短）。 */
export const DEFAULT_BASELINE_MS = 24 * 60 * 60_000;

/** 纯函数（守卫直验）：给定摘要与该 job 的历史 p50 序列，判「常规」窗口。 */
export function judgeWindow(summary: Pick<TurnWindowSummary, "failed" | "cancelled" | "deferred" | "p50Ms" | "maxMs">, historyP50: readonly number[], minBaselineWindows = MIN_BASELINE_WINDOWS): WindowVerdict {
  const sorted = [...historyP50].sort((a, b) => a - b);
  const baselineP50Ms = sorted.length >= minBaselineWindows ? sorted[Math.floor((sorted.length - 1) / 2)]! : null;
  const inBand = (ms: number): boolean => baselineP50Ms !== null && ms >= baselineP50Ms * 0.5 && ms <= baselineP50Ms * 2;
  const routine = summary.failed === 0 && summary.cancelled === 0 && !summary.deferred && inBand(summary.p50Ms) && inBand(summary.maxMs);
  return { routine, baselineP50Ms, baselineWindows: sorted.length };
}

export class CronTurnWindows {
  private windows = new Map<string, Window>();
  /** T240 · 每 (project, job) 已冲窗口的 (时刻, p50) 历史 —— 免打判据的基线；只留 baselineMs 内的 */
  private history = new Map<string, Array<{ at: number; p50Ms: number }>>();

  constructor(
    private readonly windowMs: number,
    /** 冲刷之后的观察口（冒烟收摘要 / 判定）；摘要行本身是窗口 span 的终局行，在 `flush` 里写。 */
    private readonly emit: (summary: TurnWindowSummary, verdict: WindowVerdict) => void,
    private readonly now: () => number = Date.now,
    private readonly baselineMs: number = DEFAULT_BASELINE_MS,
    private readonly minBaselineWindows: number = MIN_BASELINE_WINDOWS,
    private readonly store?: BaselineStore,
  ) {
    this.loadBaseline();
  }

  /** T309 · 上一个进程留下的基线：只收形状对、还在回看宽度里的条目。 */
  private loadBaseline(): void {
    let raw: unknown = null;
    try {
      raw = this.store?.load() ?? null;
    } catch {
      raw = null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const at = this.now();
    for (const [key, arr] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(arr)) continue;
      const kept = arr.filter((h): h is { at: number; p50Ms: number } => !!h && typeof h === "object" && Number.isFinite((h as { at?: unknown }).at) && Number.isFinite((h as { p50Ms?: unknown }).p50Ms) && at - (h as { at: number }).at <= this.baselineMs)
        .map((h) => ({ at: h.at, p50Ms: h.p50Ms }));
      if (kept.length > 0) this.history.set(key, kept);
    }
  }

  record(projectId: string, jobId: string, title: string, sample: TurnSample): void {
    const key = `${projectId}\u0000${jobId}`;
    const at = this.now();
    let w = this.windows.get(key);
    // 计时器已冲过的窗口不会留在表里；这里只防"计时器晚点"的边缘：已过宽度就先冲再开新窗。
    if (w && at - w.startedAt >= this.windowMs) {
      this.flush(key, false);
      w = undefined;
    }
    if (!w) {
      w = { projectId, jobId, title, startedAt: at, samples: [], timer: null, span: log.span("cron job window", { fields: { projectId, jobId, title } }) };
      w.timer = setTimeout(() => this.flush(key, false), this.windowMs);
      w.timer.unref();
      this.windows.set(key, w);
    }
    w.samples.push(sample);
  }

  /** `early` = 关停冲（`flushAll`）：windowMs 写实际开了多久、带 partial（不论有没有到宽）；到点 / 迟到 record 的冲刷写配置的宽。 */
  private flush(key: string, early: boolean): void {
    const w = this.windows.get(key);
    if (!w) return;
    if (w.timer) clearTimeout(w.timer);
    this.windows.delete(key);
    if (w.samples.length === 0) return;
    const at = this.now();
    const openMs = Math.max(0, at - w.startedAt);
    const summary = summarizeWindow(w, early ? openMs : this.windowMs, early);
    // 基线 = 这一窗之前已冲的窗口（本窗不算自己）；判完再把本窗入账，账目与是否打印无关
    const hist = (this.history.get(key) ?? []).filter((h) => at - h.at <= this.baselineMs);
    const verdict = judgeWindow(summary, hist.map((h) => h.p50Ms), this.minBaselineWindows);
    hist.push({ at, p50Ms: summary.p50Ms });
    this.history.set(key, hist);
    // 顺手扫掉别的 (project, job) 已整段过期的基线（删掉 / 一次性的 job 不再冲窗，靠自己那条路永远清不掉——review #1 minor）
    for (const [k, arr] of this.history) if (k !== key && (arr.length === 0 || at - arr[arr.length - 1]!.at > this.baselineMs)) this.history.delete(k);
    // T309 · 每冲一窗落一次盘（每 job 每小时一次量级）；写不进去不影响本进程的账
    try {
      this.store?.save(Object.fromEntries(this.history));
    } catch {
      /* 落盘失败：下一个进程从空基线起步，与从前一样 */
    }
    // T240 / T309 · 这一窗的终局行；**按结果**折：常规窗口（judgeWindow 的 routine）折掉 —— 没有更上一层的行承载它
    // （无 parent，降级 ≠ 删除：STUDIO_LOG_LEVEL=debug 下原样在），其余摘要照打 info。字段集 = summarizeWindow 的结果，不变。
    w.span.end("cron job window summary", { ...summary }, { fold: verdict.routine });
    this.emit(summary, verdict);
  }

  /** T316 ③ · 该 (project, job) 此刻的基线 p50（近 `baselineMs` 内已冲窗口 p50 的中位数，与免打判据同一个数）；窗口数不足 ⇒ null。cron 席拿它判「这一轮比平时慢」。 */
  baselineP50Of(projectId: string, jobId: string): number | null {
    const at = this.now();
    const hist = (this.history.get(`${projectId}\u0000${jobId}`) ?? []).filter((h) => at - h.at <= this.baselineMs);
    return judgeWindow({ failed: 0, cancelled: 0, deferred: 0, p50Ms: 0, maxMs: 0 }, hist.map((h) => h.p50Ms), this.minBaselineWindows).baselineP50Ms;
  }

  /** 冒烟用：还留着基线历史的 (project, job) 数。 */
  baselineKeys(): number {
    return this.history.size;
  }

  /** 关停：未满的窗口全部冲出（每窗一条，runs ≥ 1 才有窗；windowMs = 实际开了多久、带 partial）。 */
  flushAll(): void {
    for (const key of [...this.windows.keys()]) this.flush(key, true);
  }

  /** 冒烟用：还在攒的窗口数。 */
  openWindows(): number {
    return this.windows.size;
  }
}
