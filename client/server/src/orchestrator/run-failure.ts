/**
 * Auto-Run 引擎轮失败的**自动重试判据**（2026-09-03，Meng：「列表经常跑到结尾失败，彻底杜绝」）。
 *
 * 两周 pm2-out 对账（08-19 → 09-02）：159 次 `item end` 里 17 次 failed，**没有一次是代码写错**：
 *  · 上游 `API Error: 529 Overloaded` ×6 —— 一次瞬时过载把跑了 40 分钟的 item 打成 failed，
 *    人按「恢复」重来（qmt6k2yygTQluoiA3pgi24CK2 一条按了四次）；
 *  · CLI 进程被外部 SIGTERM/SIGKILL 带走 ×9（`CLI exited mid-turn (code=143 … signal_seen=SIGTERM)`，
 *    08-22 02:25 三个项目同一秒齐失败 = 一次重启）—— 会话 resume id 还在，重开一轮就能续；
 *  · 组 rubric 契约误红 ×2（校验器切分过严；组 rubric 契约与其自修复轮已随 2026-09-13 精简管线退役）。
 * 前两类在 `phaseTurn` 的异常路径上统统落 `failGroup`：item 变 failed、两连败整个 run 暂停、
 * 人回来点恢复。这里给出的判据让编排层把它们改判成**退避后从同一相位自动续跑**（有上限）。
 *
 * 判据刻意按「上游 / 进程自己说是临时的」来认（与 `meeting/transient.ts` 同一哲学）：
 * 凡失败都重试会把 401、BLOCKED、契约失败这类**注定再败**的也拖进退避循环，白等几分钟。
 * `error_during_execution` 与 `turn stalled` **不在此列**：project-session 已各自重试一次
 * （T62 / B26），二连败按既有 failItem 语义收——编排层不给它们叠第二套退避。
 * 额度耗尽（spend / usage limit）也不在此列：那是 T127 的自愈路（切账号 / park 到重置时刻），
 * 排在本判据之前；这里再把它认成瞬时只会在没额度的账号上空转三次。
 */

export type RunFailureKind = "transient_upstream" | "engine_died" | "permanent";

export interface RunFailureVerdict {
  kind: RunFailureKind;
  /** 给 runLog / 聊天播报用的短标签（英文，与编排器其余播报同语）。 */
  label: string;
}

/** 退避序列（毫秒）：首次 30s、再 2min、再 5min；用完即落 failed。总计 ≈7.5min，
 *  比 529 过载窗口（status.claude.com 惯例几分钟）长，比人回来点恢复短得多。 */
export const AUTO_RETRY_BACKOFF_MS: readonly number[] = [30_000, 120_000, 300_000];
/** 每个成员在同一相位上连续瞬时失败的自动重试上限；相位轮一旦成功即清零。 */
export const AUTO_RETRY_MAX = AUTO_RETRY_BACKOFF_MS.length;

/**
 * 冒烟缝：真起的隔离实例（`dist/main.js`）缩短退避 —— 只改每次等多久，不改重试次数与判型。
 * 只在 NODE_ENV=test 接受（与 `shutdown.ts` 的 `shutdownDeadlineMs` 同一条纪律）：生产误带也忽略，
 * 返回 undefined ⇒ 编排器用 `AUTO_RETRY_BACKOFF_MS`。格式：逗号分隔的毫秒数，条数须与生产序列相同。
 * 用户：`autorun-telemetry-smoke` K 段（外杀引擎后整条重试路要在等待窗内走完）。
 */
export function testAutoRetryBackoffMs(): readonly number[] | undefined {
  if (process.env["NODE_ENV"] !== "test") return undefined;
  const raw = process.env["STUDIO_TEST_AUTO_RETRY_BACKOFF_MS"]?.trim();
  if (!raw) return undefined;
  const steps = raw.split(",").map((step) => Number(step.trim()));
  return steps.length === AUTO_RETRY_BACKOFF_MS.length && steps.every((ms) => Number.isInteger(ms) && ms >= 0) ? steps : undefined;
}

/** 注定再败、绝不进退避的形态 —— 排在瞬时判据之前（`429 … spend limit` 同时命中两边时以这边为准）。 */
const PERMANENT_PATTERNS: readonly RegExp[] = [
  /spend limit/i,
  /hit your .*limit/i,
  /usage limit/i,
  /\bAPI\s+Error:\s*(?:400|401|403|404|422)\b/i,
  /unauthori[sz]ed|forbidden|invalid api key|authentication/i,
  /error_during_execution/, // T62：会话层已重试一次，二连败按原语义收
  /turn stalled/, // B26：同上
];

/** 上游自己说「等一下就好」的形态：过载 / 模型容量不足（Codex：`Selected model is at capacity`）/ 限流 / 网络抖动 / 网关 5xx。 */
const TRANSIENT_UPSTREAM_PATTERNS: readonly RegExp[] = [
  /\bAPI\s+Error:\s*(?:408|409|425|429|5\d\d)\b/i,
  /overloaded/i,
  /\bat capacity\b/i,
  /rate[_ -]?limit/i,
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|network error/i,
  /temporarily unavailable|try again (?:later|in a moment)/i,
  /\b50[234]\b.*(?:gateway|unavailable|timeout)/i,
];

/** 引擎进程死了但不是我们叫停的：`cli-session.ts` 的 `CLI exited mid-turn (code=…, signal=…, killedBy=…)`。
 *  killedBy 有值的（cancel/stop/dispose）在 project-session 里就转成 InterruptedError，到不了这里；
 *  能到这里的只有外杀（SIGTERM/SIGKILL）与非零自死——会话 resume id 仍在 kv，重开一轮即续。 */
const ENGINE_DIED_PATTERNS: readonly RegExp[] = [
  /CLI exited mid-turn/i,
  // review A2（2026-09-23）· `Failed to write user message — stdin closed`：往子进程 stdin 写失败 = 子进程已经没了（cli-session 随即把
  // currentTurn 置空，之后的 close 不再二次 reject），是换了说法的引擎死亡。改成只看错误头之前它靠尾巴里的 rate_limit_event
  // 「误打误撞」被当瞬时重试；头判之后若不点名会掉进 permanent 直接判失败。空转超时 / spawn 失败仍 permanent（重试 spawn 失败会打转）。
  /stdin closed/i,
];

/**
 * 2026-09-23（直改，日志巡检）· **判型只看错误头**。`cli-session.withStderrTail` 把子进程的 stdout/stderr
 * 尾巴拼在 ` | stdout tail: ` / ` | stderr tail: ` 之后 —— 那一段是 agent 当时在读、在吐的**任意**文本：
 *  · `rate_limit_event`（`status:"allowed"`，每一轮都有的常规帧）落在尾里，就把一次外杀（SIGTERM）判成
 *    transient_upstream —— 09-22 14:08–14:17 `x1yqt-1..4` 四次同形退出（code 143 / SIGTERM / unattributed）
 *    被判成两种 kind、播报成「上游抖动」，就是它；
 *  · 正文里出现 "401" / "unauthorized" / "usage limit" 字样，则会把本该重试的外杀直接判成 permanent。
 * 三张模式表一个字不动，只收窄它们匹配的输入：分隔符之前的头。尾巴仍随 Error 走到 runLog / item end，
 * 只是不再参与判型；重试 WARN 单独把它放进 `tail` 字段（`auto-run.ts scheduleAutoRetry`）。
 */
const OUTPUT_TAIL_SEPARATOR = /\s\|\s(?:stdout|stderr) tail:\s/;

export function splitFailureMessage(message: string): { head: string; tail: string | null } {
  const text = String(message ?? "");
  const m = OUTPUT_TAIL_SEPARATOR.exec(text);
  if (!m) return { head: text, tail: null };
  return { head: text.slice(0, m.index), tail: text.slice(m.index + m[0].length) };
}

export function classifyRunFailure(message: string): RunFailureVerdict {
  const { head: text } = splitFailureMessage(message);
  if (PERMANENT_PATTERNS.some((re) => re.test(text))) return { kind: "permanent", label: "non-retryable failure" };
  if (TRANSIENT_UPSTREAM_PATTERNS.some((re) => re.test(text))) return { kind: "transient_upstream", label: "transient upstream error" };
  if (ENGINE_DIED_PATTERNS.some((re) => re.test(text))) return { kind: "engine_died", label: "engine process exit" };
  return { kind: "permanent", label: "non-retryable failure" };
}

/** 第 `attempt`（从 1 起）次自动重试要等多久；序列用完取末项（调用方已按 AUTO_RETRY_MAX 封顶）。 */
export function autoRetryDelayMs(attempt: number, schedule: readonly number[] = AUTO_RETRY_BACKOFF_MS): number {
  if (schedule.length === 0) return 0;
  const idx = Math.min(Math.max(attempt, 1), schedule.length) - 1;
  return Math.max(0, schedule[idx] ?? 0);
}

export function formatWait(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1_000);
  return sec ? `${min}m${sec}s` : `${min}m`;
}
