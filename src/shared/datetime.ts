/**
 * Current date / time helpers shared across every AI entry point.
 *
 * Previously only the controller pipeline (context-builder) injected the
 * date into the system prompt — every dev-handler channel (housekeeper /
 * qa-route / project / etc.) called the LLM directly with no date context,
 * so the model would guess the weekday from training data and answer
 * trash-day questions wrong. This module fixes that by exposing one
 * formatter that every handler can prepend to its system prompt.
 */

let appTimezone = "Asia/Tokyo";

/** Set the process-wide timezone used by all currentDateTimeBlock() calls.
 *  Call once during bootstrap from config.cron.timezone (or wherever the
 *  operator declared the wall-clock timezone for the deployment). */
export function setAppTimezone(tz: string | undefined | null): void {
  if (tz && tz.length > 0) appTimezone = tz;
}

export function getAppTimezone(): string {
  return appTimezone;
}

/** Render the "今天" block injected into every LLM system prompt:
 *
 *     ## 当前日期
 *     2026年5月15日 星期五
 *     时区：Asia/Tokyo
 *
 *  Day-granularity only — no HH:MM. Including minutes would mint a fresh
 *  system-prompt prefix every minute, invalidating Anthropic's prompt cache
 *  on every Claude CLI turn (resumed sessions then re-bill the entire
 *  transcript as cache-miss tokens, blowing through Pro/Max quota fast).
 *  The weekday is the actual signal — housekeeper trash-day questions,
 *  schedule reasoning, and "today / yesterday / tomorrow" interpretation
 *  all only need the date. */
export function currentDateTimeBlock(timezone?: string): string {
  const tz = timezone ?? appTimezone;
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone: tz,
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
  }).format(new Date());
  return `## 当前日期\n${formatted}\n时区：${tz}`;
}
