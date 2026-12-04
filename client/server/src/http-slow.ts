/**
 * T194 · HTTP 慢请求耗时线 —— **整个服务端只有这一处**决定"这条请求慢不慢、要不要留一行"。
 *
 * 病灶：24h 窗口内 HTTP 层**零耗时日志**。全仓唯一带 `ms` 的 HTTP 埋点是 `http.ts` 里
 * `git view` 那条 finish 监听器，而它只挂在 `/api/projects/:id/git/*` 一条路由上 ——
 * 观测窗口内一次都没触发。于是"哪个请求慢"这一问从日志**没有数据**可读（不是答错，是没有）。
 *
 * 与 T189–T193 同一条纪律：**约定散落在调用点 = 迟早漏一处**。所以这里不是"再加一个埋点"，
 * 而是把三件事收成一份实现：
 *   1. **阈值**：`HTTP_SLOW_MS` 写死在源码里。**不读环境变量** —— 生产行为不许被部署环境
 *      悄悄改档（照 `verify-scripts` / gate-host 的既有纪律）；测试要跑得快，只能经
 *      `createHttpHandler(deps, { slowMs })` / `emitHttpTiming(..., thresholdMs)` 这个**显式参数**注入。
 *   2. **归一化 path**：抹掉 id 段，否则每个项目一条 series，这一列聚合不出"哪条路由慢"。
 *   3. **出口**：`emitHttpTiming` 是唯一打这行的地方。`git view` 那条既有埋点**并进来**（经
 *      `HttpTiming.detail` 供给它自己的行名/级别/附加字段），所以一条慢的 git 请求
 *      **只出一行**，而不是新旧各一行。
 */
import { createLogger, type Logger } from "./log.js";

/** 慢请求门槛。**写死**，不读环境 —— 测试改档只能走显式参数。 */
export const HTTP_SLOW_MS = 1000;

/**
 * T260(2) · **按路由的慢线倍率**。`/internal/browser-state` 每次 save/restore 都要过一趟 CDP，全局 1000 线对它就是噪音。
 * 倍率不是绝对值：默认线 1000 ⇒ 静态线 2500ms；测试注入 slowMs 时该路由的线随之等比缩放（线仍写死在源码里，环境改不了档）。
 * 静态线只是下限，单行真正的线还跟着实测 p95 走（见下面 `HTTP_PATH_BASELINE_SAMPLES` 一段）。低于线零行；它的常态分布由每小时一行
 * `http path summary {count, under, p50Ms, p95Ms, maxMs, failed, slowMs, by}` 承载（`under` = 低于当时那条线的条数，`slowMs` = 这一窗
 * 最后用的线，`by` = 路由给的标签计数表）—— 列在这张表里的路由都有摘要。
 */
export const HTTP_PATH_SLOW_FACTOR: Readonly<Record<string, number>> = { "/internal/browser-state": 2.5 };
/** 摘要窗口。窗口满了由下一次请求或每分钟一次的定时器（unref）收口；关停时未满的窗口以 `partial: true` 冲出
 *  （T330：studio.ts 的 http-server 关停任务在 server.close 回调里调 `flushHttpPathSummaries(now, true, true)`，与 hub 连接摘要 / cron 窗口摘要同一做法）。 */
export const HTTP_PATH_SUMMARY_MS = 60 * 60_000;
/** 每窗留样上限（有界内存）：超过只计数不留 ms，摘要行带 `overflow`。 */
export const HTTP_PATH_SUMMARY_MAX_SAMPLES = 4096;
/**
 * **离群线跟着实测的 p95 走**（表里的路由）。静态线（全局 × 倍率）只在路由本来就快时管用：`/internal/browser-state` 的一次真存档随存档里
 * 的 origin 数变长（实测常态从 1.0–1.6s 涨到 2.0–3.3s），常态一旦越过静态线，每次存档都出一行 —— 那就不是离群线了。所以单行的线是
 *   max(静态线, `HTTP_PATH_OUTLIER_FACTOR` × 基线 p95)
 * 基线 = 这条路由最近 `HTTP_PATH_BASELINE_SAMPLES` 次**真干了活**的成功请求（路由经 `HttpTiming.pathNote().work` 说；去抖跳过、被拒、
 * 空操作不算，否则它们会把 p95 拉到几十毫秒）。跨小时窗保留、进程内（重启清零）；不足 `HTTP_PATH_BASELINE_MIN` 条时没有可信的 p95，
 * 线就是静态线本身（它当初就按「≥ 常态最大值的 2 倍」定，刚重启那几条不该再被抬到它的 2 倍而漏掉 3–5 秒的真离群）。
 * 离群的那一次也进基线：分布真的整体变慢时线跟着上去，不会从此每次都出行。
 */
export const HTTP_PATH_BASELINE_SAMPLES = 200;
export const HTTP_PATH_BASELINE_MIN = 5;
export const HTTP_PATH_OUTLIER_FACTOR = 2;
/** 摘要里每个标签键至多留这么多个不同的值（有界），多出来的并进 `other`。 */
export const HTTP_PATH_SUMMARY_TAG_VALUES = 12;

interface PathWindow {
  start: number;
  ms: number[];
  /** 低于该路由当时那条离群线的条数：摘要里「count − under」就是这一小时慢行的条数（慢行本身已各自出行）。 */
  under: number;
  failed: number;
  overflow: number;
  /** 这一窗最后一条请求用的离群线（给读摘要的人对照 `under`）。 */
  slowMs: number;
  /** 路由给的封闭枚举标签，按键、按值计数（`by`）。 */
  tags: Map<string, Map<string, number>>;
}

const summaryLog = createLogger("http");
const pathWindows = new Map<string, PathWindow>();
const pathBaselines = new Map<string, number[]>();
let summaryTimer: NodeJS.Timeout | null = null;

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
}

/**
 * 表里的路由此刻的离群线（ms）；不在表里 ⇒ null（按全局线）。`thresholdMs` = 全局线（测试经显式参数注入时静态线随之等比缩放）。
 */
export function httpPathSlowLine(path: string, thresholdMs: number = HTTP_SLOW_MS): number | null {
  const factor = HTTP_PATH_SLOW_FACTOR[path];
  if (factor === undefined) return null;
  const floor = thresholdMs * factor;
  const base = pathBaselines.get(path);
  if (!base || base.length < HTTP_PATH_BASELINE_MIN) return floor;
  return Math.max(floor, HTTP_PATH_OUTLIER_FACTOR * quantile([...base].sort((a, b) => a - b), 0.95));
}

function emitPathSummary(path: string, w: PathWindow, now: number, partial = false): void {
  const sorted = [...w.ms].sort((a, b) => a - b);
  summaryLog.info("http path summary", {
    path,
    windowMs: Math.max(0, now - w.start),
    count: sorted.length + w.overflow,
    under: w.under,
    p50Ms: quantile(sorted, 0.5),
    p95Ms: quantile(sorted, 0.95),
    maxMs: sorted[sorted.length - 1] ?? 0,
    failed: w.failed,
    slowMs: w.slowMs,
    ...(w.overflow > 0 ? { overflow: w.overflow } : {}),
    ...(w.tags.size > 0 ? { by: Object.fromEntries([...w.tags].map(([key, values]) => [key, Object.fromEntries(values)])) } : {}),
    // T330 · 关停冲出的未满窗口（windowMs 是它实际开了多久）
    ...(partial ? { partial: true as const } : {}),
  });
}

/**
 * 把窗口已满（或 `force`）的路由摘要写出去。定时器与 `emitHttpTiming` 都走这一处；冒烟带假 `now` 直接调它。
 * `partial`（T330 · 关停）：未满的窗口也冲，行上带 `partial: true` —— 窗口只在记过样本 / 事件时才建，所以冲出的都有数。
 * @returns 写了几行
 */
export function flushHttpPathSummaries(now: number = Date.now(), force = false, partial = false): number {
  let wrote = 0;
  for (const [path, w] of [...pathWindows]) {
    if (!force && now - w.start < HTTP_PATH_SUMMARY_MS) continue;
    pathWindows.delete(path);
    emitPathSummary(path, w, now, partial && now - w.start < HTTP_PATH_SUMMARY_MS);
    wrote++;
  }
  return wrote;
}

/** 冒烟注入缝：清掉留样、基线与定时器（跨场景必须能清干净）。 */
export function resetHttpPathSummariesForTest(): void {
  pathWindows.clear();
  pathBaselines.clear();
  if (summaryTimer) clearInterval(summaryTimer);
  summaryTimer = null;
}

function pathWindowFor(path: string, now: number): PathWindow {
  if (!summaryTimer) {
    summaryTimer = setInterval(() => flushHttpPathSummaries(), 60_000);
    summaryTimer.unref();
  }
  let w = pathWindows.get(path);
  if (w && now - w.start >= HTTP_PATH_SUMMARY_MS) {
    pathWindows.delete(path);
    emitPathSummary(path, w, now);
    w = undefined;
  }
  if (!w) {
    w = { start: now, ms: [], under: 0, failed: 0, overflow: 0, slowMs: 0, tags: new Map() };
    pathWindows.set(path, w);
  }
  return w;
}

function countPathTags(w: PathWindow, tags: Readonly<Record<string, string>> | undefined): void {
  if (!tags) return;
  for (const [key, raw] of Object.entries(tags)) {
    let values = w.tags.get(key);
    if (!values) {
      values = new Map();
      w.tags.set(key, values);
    }
    const value = values.has(raw) || values.size < HTTP_PATH_SUMMARY_TAG_VALUES ? raw : "other";
    values.set(value, (values.get(value) ?? 0) + 1);
  }
}

function recordPathSample(path: string, at: { ms: number; status: number }, slow: boolean, line: number, note: HttpPathNote | undefined, now: number): void {
  const w = pathWindowFor(path, now);
  if (w.ms.length < HTTP_PATH_SUMMARY_MAX_SAMPLES) w.ms.push(at.ms);
  else w.overflow++;
  if (!slow) w.under++;
  if (at.status >= 400) w.failed++;
  w.slowMs = Math.round(line);
  countPathTags(w, note?.tags);
  // 基线只收真干了活的成功请求；先判（上面的 slow 用的是这一条进来之前的基线）后收
  if (note?.work && at.status < 400) {
    let base = pathBaselines.get(path);
    if (!base) {
      base = [];
      pathBaselines.set(path, base);
    }
    base.push(at.ms);
    if (base.length > HTTP_PATH_BASELINE_SAMPLES) base.shift();
  }
}

/**
 * 不走 HTTP 的同类事件（`/internal/browser-state` 的补存是服务端自己起的定时器）也要在同一行摘要里看得见：只记标签，不计入
 * count / 分位数（它不是一次请求）。路由不在倍率表里 ⇒ 忽略。
 */
export function noteHttpPathEvent(path: string, tags: Readonly<Record<string, string>>, now: number = Date.now()): void {
  if (HTTP_PATH_SLOW_FACTOR[path] === undefined) return;
  countPathTags(pathWindowFor(path, now), tags);
}

/** 路由自己更懂这条请求：给出行名、级别与附加字段（在 finish 时按真实 ms/status 求值）。 */
export type HttpTimingDetail = { name: string; level: "info" | "debug"; fields: Record<string, unknown> };

/**
 * 表里的路由给小时摘要的话（finish 时求值）：`tags` = 封闭枚举标签（进摘要的 `by` 计数表；值的个数有界，见
 * `HTTP_PATH_SUMMARY_TAG_VALUES`）；`work` = 这一次真干了活（进离群线的基线）。
 */
export type HttpPathNote = { tags?: Readonly<Record<string, string>>; work?: boolean };

/** 一次请求的计时上下文。路由沿途往上挂 `projectId` / `detail`，finish 时一次性出行。 */
export type HttpTiming = {
  readonly t0: number;
  /** T324 · 这条请求的 rid（http.ts 进门时挂上）：沿途写失败行的那一层（web 预览反代）带上它，才对得回 http 层同一条请求的慢行。 */
  rid?: string;
  projectId?: string;
  detail?: (at: { ms: number; status: number }) => HttpTimingDetail;
  /** T207 · 长等候端点的**显式**声明位（由 `/internal/ask`、`/internal/gate` 两个长轮询路由
   *  自己置位）：这条请求的时长是**产品语义（等人答复）**不是延迟，不许判 slow。
   *  等待时长的权威载体是 `ask answered.waitMs` —— 这里只留一行 debug 供排障。
   *  只认显式置位，不做任何 path 模式猜测（`/internal/owner-notify` 这类即答端点真慢要照报）。 */
  longWait?: true;
  /** T217 · 只在**超阈值那一行**上附加的定位字段（路由在响应写出后挂上、finish 时求值 ——
   *  这样 `write` 段能量到 finish）。与 `detail` 是两件事：`detail` 让路由接管行名/级别、
   *  快请求也会出它要的行（git view 的 debug 快行）；这里**快请求零行不变**，只给慢行补
   *  「多少数据、耗在哪一段」。值只许数字或封闭枚举 —— before 游标、消息/作者/席位 id 一个
   *  都不许进（高基数会让这一列失去聚合价值，也是 T194 抹 id 的同一条纪律）。 */
  /** 路由给了它 ⇒ 响应没写完就断开（没有 finish）时也过一次慢行，先调它让 slowFields 记上结果。附件下载与 `/internal/browser-state` 用：别的路由仍是「只报写完的请求」。
   *  回一个 Promise ⇒ 那一行等它落定再出（browser-state：客户端走了、那一趟还在跑，行在那一趟结束时出，ms 量到那一刻） */
  onAborted?: () => void | Promise<void>;
  slowFields?: () => Record<string, number | string | Record<string, number>>; // T232 · 允许一层嵌套（push-updates 的 stages 分段表）
  /** 只对倍率表里的路由有意义：给小时摘要的标签与「这一次算不算基线样本」（见 `HttpPathNote`）。快慢都求值，不出行。 */
  pathNote?: () => HttpPathNote;
};

export function newHttpTiming(now: number = Date.now()): HttpTiming {
  return { t0: now };
}

/** 路由里带捕获段的那几条：id 在**固定位置**，直接按位置抹，不靠"长得像 id"猜。
 *  preview 是**三族**（audit#1 [2]）：device/web 两族的第一段是路由字面量不是 id
 *  （实际路由 `/preview/device/:pid/…`、`/preview/web/:pid/…`），拿通用规则抹会把路由族
 *  抹掉、却把真正的项目 id（常无数字，`idLike` 兜不住）留在原地 —— 顺序放在通用条之前。 */
const CAPTURED_ID_ROUTES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/api\/projects\/[^/]+/, "/api/projects/:id"],
  [/^\/api\/teams\/[^/]+/, "/api/teams/:id"],
  [/^\/api\/devices\/[^/]+/, "/api/devices/:id"],
  [/^\/api\/invites\/[^/]+/, "/api/invites/:id"],
  [/^\/preview\/device\/[^/]+/, "/preview/device/:id"],
  [/^\/preview\/web\/[^/]+/, "/preview/web/:id"],
  [/^\/preview\/[^/]+/, "/preview/:id"],
];

/** 剩下的段像不像 id。路由字面量里**没有任何一段带数字**（全仓核对过），所以"带数字的长串"
 *  这条足够稳；纯数字与长十六进制、`前缀_随机` 三形另判。 */
function idLike(seg: string): boolean {
  if (/^\d+$/.test(seg)) return true;
  if (/^[0-9a-f]{8,}$/i.test(seg)) return true;
  if (/^[a-z]+_[A-Za-z0-9]{6,}$/.test(seg)) return true;
  return seg.length >= 8 && /\d/.test(seg);
}

/**
 * 把 path 归一化成**路由**：同一条路由、不同 id 的两次请求必须得到逐字相同的值，
 * 且值里不许残留原始 id（高基数会让这一列失去聚合价值 —— 那正是"哪条路由慢"答不出的原因）。
 */
export function normalizeHttpPath(path: string): string {
  let out = path.split("?")[0] ?? path;
  for (const [re, to] of CAPTURED_ID_ROUTES) {
    if (re.test(out)) { out = out.replace(re, to); break; }
  }
  const segs = out.split("/").map((s) => (idLike(s) ? ":id" : s));
  out = segs.join("/");
  return out.length > 120 ? `${out.slice(0, 120)}…` : out;
}

/**
 * **唯一出口**。超阈值 ⇒ 出一行（`info`）；未超阈值 ⇒ 只有路由自己经 `detail` 要求时才出
 * （今天只有 `git view`：它此前就有一条 debug 快行，那条是别的 item 的归因判据在用的），
 * 其余一律**零行** —— 这不是全量访问日志。
 *
 * @returns 是否真打了一行（调用点据此判断"这条请求已经报过了"）。
 */
export function emitHttpTiming(
  log: Logger,
  timing: HttpTiming,
  at: { method: string; path: string; status: number; ms: number },
  thresholdMs: number = HTTP_SLOW_MS,
  now: number = Date.now(),
): boolean {
  // T207 · 长等候请求：整条 slow 分类跳过（时长=等人，不是延迟），debug 留痕后即返回。
  // 放在 detail 之前 —— 不许经"detail 降级"实现豁免（那条路会连坐 git view 的慢行级别）。
  if (timing.longWait) {
    log.debug("http waiting", {
      path: normalizeHttpPath(at.path),
      method: at.method,
      status: at.status,
      ms: at.ms,
      ...(timing.projectId ? { projectId: timing.projectId } : {}),
    });
    return false;
  }
  const path = normalizeHttpPath(at.path);
  // T260(2) · 按路由的线：表里的路由单行只留离群（max(静态线, 2 × 实测 p95)，见 `httpPathSlowLine`），并把每一次（快慢都算）计入该路由的小时摘要
  const line = httpPathSlowLine(path, thresholdMs);
  const slow = at.ms >= (line ?? thresholdMs);
  if (line !== null) recordPathSample(path, at, slow, line, timing.pathNote?.(), now);
  const detail = timing.detail?.({ ms: at.ms, status: at.status });
  if (!slow && !detail) return false;
  const level: "info" | "debug" = slow ? "info" : detail!.level;
  log[level](detail?.name ?? "http slow", {
    path,
    method: at.method,
    status: at.status,
    ms: at.ms,
    ...(timing.projectId ? { projectId: timing.projectId } : {}),
    ...(detail?.fields ?? {}),
    // T217 · 定位字段只跟着**慢**走：detail 求值出的快行（git view debug）不带它们
    ...(slow && timing.slowFields ? timing.slowFields() : {}),
  });
  return true;
}
