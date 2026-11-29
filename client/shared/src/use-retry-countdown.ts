import { useConnectionStore } from "./stores.js";
import { useCountdownSeconds } from "./use-countdown.js";

/**
 * 距下一次**自动重连**还剩几秒 —— 重连遮罩（web `ConnectionOverlay` / iOS `ReconnectOverlay`）
 * 的唯一取数口。放 shared 而不是两端各写一份：倒计时是两端逐字一致的行为。
 *
 * `null` = 此刻没有在排队的自动重连（连着 / 这一发正在拨 / 预算已用完）。
 * 「预算用完」另有 `retryExhausted` 一支，两者一起看才分得清"正在拨"和"已停手"。
 */
export function useRetryCountdown(): number | null {
  return useCountdownSeconds(useConnectionStore((s) => s.retryAt));
}
