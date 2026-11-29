/**
 * 会议流水线的**瞬时故障识别与重试** —— 转写（OpenAI HTTP）与总结（CLI）共用一份判据。
 *
 * 起因是一次真实事故（`pm2-err.log`，2026-07-30 09:25:28）：
 *   `meeting pipeline failed {"err":"could not parse JSON out of the model output:
 *    API Error: 529 Overloaded. This is a server-side issue, usually temporary…"}`
 * 一次上游过载把**整场会议**打掉了 —— 而那时转写已经跑完、钱已经花了。两个毛病叠在一起：
 *  ① `runOneShot` 只要 stdout 非空就当模型终稿返回，于是这句 API 错误被 `extractJson` 当成
 *     "模型输出格式不对"，报错把人引向完全错误的方向；
 *  ② 全链一次瞬时故障都不重试 —— 而 529/429 恰恰是"等一下就好"的那一类。
 *
 * 这里只解决"认出来 + 重试"。"失败之后还能重来"是另一件事（会话落库 + 重新处理），见 `pipeline.ts`。
 */
import { createLogger } from "../log.js";

const log = createLogger("meeting-retry");

/**
 * 瞬时故障的判据。**刻意按"上游明说自己是临时的"来认**，而不是"凡是失败都重试"——
 * 后者会把 401（key 错）、400（音频不合规）这类**永久性**失败也拖进退避循环，
 * 白等几十秒才告诉用户一个一开始就注定的结果。
 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\b5\d\d\b/, // 500/502/503/529 —— 上游侧
  /overloaded/i,
  /rate[_ -]?limit/i,
  /\btimed? ?out\b/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i,
  /temporarily unavailable|try again/i,
];

export function isTransientFailure(message: string): boolean {
  return TRANSIENT_PATTERNS.some((re) => re.test(message));
}

/**
 * CLI 输出里"这其实是一条 API 错误、不是模型答案"的判据。
 *
 * `claude` / `codex` 把上游错误**打到 stdout**，所以不能靠退出码或 stderr 分辨。
 * 判据取"整段输出短且以 API 错误开头"——模型的真答案里也可能引用到 `API Error` 这几个字
 * （比如让它解释一个报错），拿子串一刀切会把正常答案误判成失败。
 */
export function apiErrorInOutput(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return null;
  const m = /^(?:API Error|Error):?\s*(.+)$/is.exec(trimmed);
  return m ? trimmed : null;
}

/**
 * **重来一次也注定同样失败**的那一类（判据刻意窄）。
 *
 * 用来决定失败之后要不要留「重新处理」把手：录音超时长上限、文件不在了、时长根本测不出来、
 * 转写出来是空的 —— 这几条重试一万次也是同一个结果，给一颗按钮等于骗用户多点一次。
 * 401（key 配错）、ffmpeg 没装这些**不算**：它们重试确实能成（运维改完就好），把手必须留。
 *
 * 宁窄勿宽：错判成"没救"会把把手收掉，而那正是 2026-07-30 事故里最疼的一条。
 */
const HOPELESS_PATTERNS: readonly RegExp[] = [
  /per-meeting cap/i,
  /recording not found/i,
  /could not determine the recording length/i,
  /transcribed to nothing/i,
  // 5-2 · 录音超过拷到控制面的上限（units/control-copy.ts）：同一个文件重来还是超
  /too large to process/i,
];

export function isHopelessFailure(message: string): boolean {
  return HOPELESS_PATTERNS.some((re) => re.test(message));
}

export interface RetryOpts {
  /** 这一步叫什么（日志用） */
  label: string;
  /** 总尝试次数（含第一次）。缺省 4 = 首发 + 3 次退避（5s/20s/45s），与 DEFAULT_BACKOFF 等长。 */
  attempts?: number;
  /** 每次重试前等多久（毫秒）；用完最后一项就一直用它。 */
  backoffMs?: readonly number[];
  onRetry?: (attempt: number, waitMs: number, message: string) => void;
}

const DEFAULT_BACKOFF = [5_000, 20_000, 45_000] as const;

/**
 * 瞬时故障自动重试。**只重试瞬时故障**：永久性失败立刻原样抛出（见 TRANSIENT_PATTERNS 注释）。
 *
 * 退避是刻意"慢"的（5s / 20s / 45s）：529 是上游整体过载，1 秒后再打一次只是加剧拥堵；
 * 而这条链本来就是分钟量级的后台流程，多等一分钟换一次成功远比让用户重录一场会议划算。
 */
export async function withTransientRetry<T>(fn: () => Promise<T>, opts: RetryOpts): Promise<T> {
  // 缺省 = 1 次首发 + DEFAULT_BACKOFF 三档，**与注释/文档里写的 5s/20s/45s 一致**。
  // 早先写死 3 ⇒ 只用得到 5s/20s，第三档 45s 永远到不了，而三处注释都在说"70 秒"
  // （review #2 minor：说了做不到的事，和没做一样糟）。
  const attempts = Math.max(1, opts.attempts ?? DEFAULT_BACKOFF.length + 1);
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      if (attempt >= attempts || !isTransientFailure(message)) throw err;
      const waitMs = backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 45_000;
      log.warn("transient failure — backing off and retrying", { step: opts.label, attempt, attempts, waitMs, err: message.slice(0, 200) });
      opts.onRetry?.(attempt, waitMs, message);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
