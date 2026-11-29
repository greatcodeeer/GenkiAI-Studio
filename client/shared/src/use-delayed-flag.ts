import { useEffect, useState } from "react";

/**
 * 「持续满足 delayMs 之后才算数」的延时门控 —— `useMinLoading` 的镜像：那个管
 * **最短停留**（防闪），这个管**最短等待**（防抖）。
 *
 * 典型用途是重连遮罩：WS 退避是 0.5s→8s，切网/锁屏回来的重连常常不到一秒就好了，
 * 一断就弹全屏遮罩会把这些无关紧要的抖动全糊到用户脸上。
 *
 * `active &&` 那一下不能省：`on` 是在 **effect** 里落位的，`active` 由 true 翻 false 的
 * 那一次 render 会先返回上一轮的 true——对遮罩就是"连上了还糊着一帧"。与 `useMinLoading`
 * 里 `loading || shown` 是同一个道理的反向写法（见 use-min-loading.ts 的注释）。
 */
export function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const t = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(t);
  }, [active, delayMs]);
  return active && elapsed;
}
