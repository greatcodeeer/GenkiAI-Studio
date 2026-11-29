import { useEffect, useRef, useState } from "react";

/**
 * 「本地立刻生效、服务端说了算」的布尔开关。为受控开关控件（RN `Switch`、web checkbox）
 * 而生：它们的 value 若只跟服务端广播走，用户拨动会先被按回旧值、等广播到了才跳过来。
 *
 * 三件事都在这里：
 * 1. **乐观值**：`apply` 一调用就立刻生效，不等网络。
 * 2. **写请求串行化**：连点会发出多发请求，并发时落库顺序取决于**到达顺序**而不是用户最后
 *    那一下。全部挂在同一条 promise 链上，服务端看到的顺序 = 点击顺序，终态必然是最后一次。
 * 3. **交还时机**：只有在**没有更新的写在途**时，权威值的变化才会撤掉 override。否则连点
 *    `false→true→false` 时，第一发的广播会先把 remote 拉成 true，此刻交还就会闪一下"开"
 *    再回到"关" —— 正是乐观值本来要消灭的那种跳变。
 *
 * 失败回滚只认最后一发（`seq`），免得中途某发失败去覆盖已经更新过的乐观值。
 *
 * 注：若最后一发的广播比它自己的 HTTP 响应**先**到（`inflight` 还没归零），这一轮就不交还，
 * override 会停在与 remote 相同的值上 —— 视觉无差别，且下一次 remote 变化（含其他端改动）
 * 会把它清掉。宁可多留一会儿 override，也不要在还有写在途时把控制权交回去。
 */
export function useOptimisticFlag(remote: boolean) {
  const [opt, setOpt] = useState<boolean | null>(null);
  const prevRemote = useRef(remote);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const seq = useRef(0);
  const inflight = useRef(0);

  useEffect(() => {
    if (prevRemote.current === remote) return;
    prevRemote.current = remote;
    if (inflight.current === 0) setOpt(null);
  }, [remote]);

  const apply = (
    next: boolean,
    write: (v: boolean) => Promise<unknown>,
    opts?: { onSuccess?: () => void; onError?: (err: unknown) => void },
  ): void => {
    const mine = ++seq.current;
    inflight.current += 1;
    setOpt(next);
    chain.current = chain.current
      .catch(() => {}) // 上一发的失败已在它自己那轮处理过，不能阻断队列
      .then(() => write(next))
      .then(
        () => {
          if (mine === seq.current) opts?.onSuccess?.();
        },
        (err: unknown) => {
          if (mine !== seq.current) return; // 已被更新的拨动取代，别覆盖它的乐观值
          setOpt(null); // 回滚到权威值
          opts?.onError?.(err);
        },
      )
      .then(
        () => {
          inflight.current -= 1;
        },
        () => {
          inflight.current -= 1;
        },
      );
  };

  return [opt ?? remote, apply] as const;
}
