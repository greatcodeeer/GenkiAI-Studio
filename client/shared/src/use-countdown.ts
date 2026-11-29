import { useEffect, useState } from "react";
import { nowMs, secondsUntil } from "./retry-schedule.js";

/**
 * 「距某个时刻还剩几秒」的倒计时（2026-07-29）—— 重连遮罩上那个会跳的数字。
 *
 * **刻意不认识任何 store**：只吃一个时刻、吐一个秒数。除了让它在冒烟里能跑真源码
 * （store 一进来就要拖 zustand，那套 hook 替身喂不动），更重要的是它和排定时器的那份排期
 * 用**同一把尺**（`nowMs`，见 retry-schedule.ts）—— 数字归零那一刻，确实就是重拨那一刻。
 *
 * 返回 `null` = 没有在倒数的东西。调用方据此区分「还剩 3s」和「这一发正在拨」，
 * 后者不该显示 0s（看着像卡死）。
 *
 * 秒数**在 render 里现算**、不进 state —— 理由见下方 return 处（review #1 @ `ea4d79a8`）。
 */

/**
 * 刷新间隔比 1s 密一档。整秒轮询的话，数字的跳变点会固定偏离真实秒边界最多 1s，
 * 看上去就是"卡一下再跳两格"；200ms 足够贴边，而这个 hook 只在断线遮罩挂着时才有活干。
 */
const TICK_MS = 200;

export function useCountdownSeconds(at: number | null): number | null {
  // state 只用来**驱动重渲染**，不存秒数本身 —— 见下方 return 处的说明
  const [, bump] = useState(0);

  useEffect(() => {
    // 没有要倒数的东西就不留一个空转的 interval —— 连着的时候这个 hook 应当零开销
    if (at == null) return;
    let shown = secondsUntil(at, nowMs());
    const id = setInterval(() => {
      const next = secondsUntil(at, nowMs());
      // 200ms 的 tick 是为了贴住秒边界，不是为了每 200ms 重渲染一次；秒数没变就别惊动 React
      if (next === shown) return;
      shown = next;
      bump((n) => n + 1);
    }, TICK_MS);
    return () => clearInterval(id);
  }, [at]);

  /**
   * **秒数在 render 里现算，绝不经过 state**（review #1 @ `ea4d79a8` 的 finding）。
   *
   * 把它存进 state、再在 effect 里同步，`at` 变化的那一次 render 会**先提交上一轮的数字**，
   * 要等 passive effect 跑完才补正 —— 而 passive effect 是在绘制之后跑的，那一帧是真会被画出来的：
   * 新排期落下时先闪一下旧秒数，定时器刚打出去（`at` 转 null）时先闪一下 "还剩 1s"
   * 而不是回落到「正在拨」。实测 3/3 次 `at` 变化都提交了旧值帧。
   *
   * 同仓早有两处在补同一个洞，这里沿用它们的解法：`use-min-loading.ts` 的 `loading || shown`
   * （注释直指 review #2 finding 1）、`use-delayed-flag.ts` 的 `active &&`。凡是「值由入参推得」
   * 的 hook，就该在 render 里推，state 只配拿来敲重渲染的门。
   */
  return secondsUntil(at, nowMs());
}
