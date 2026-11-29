/**
 * 自动重连的节奏表（2026-07-29）——「什么时候重拨、拨到什么时候放弃」的**唯一定义**。
 *
 * 单独成文件、且**零 import**，为的是两件事：
 * ① `ws-client.ts`（真正在排定时器的）与遮罩上的倒计时读**同一份数字**。节奏一旦分成两份，
 *    遮罩显示的秒数就会和真正重拨的时刻对不上 —— 那比压根不显示倒计时更糟；
 * ② 类型擦除后没有 `.js` 路径要解析，Node 原生 strip-types 能直接跑**源码**做冒烟
 *    （同仓 `composer.ts` / `fileNames.ts` 的老规矩：不碰 gitignored 的 `dist/`，
 *    免得改了 src 忘重编、拿旧产物假绿）。
 *
 * 用户定的骨架（Feature 队列 2026-07-29，Ethan）：首发 3s、然后 5s、5s、往后拉到 10s，
 * 断线满 1 分钟就不再自动重试、改等手动点。原话另有一句「自动 retry 的时间间隔我的可能不合理，
 * 反正你来调整吧」—— 我只动了**第一发**，理由见 `FIRST_RETRY_MS`，其余逐条照搬。
 */

/**
 * 断线后的第一发：几乎立刻（**不是**用户说的 3s）。
 *
 * 这是对用户骨架唯一的改动，因为首发 3s 会**踩坏两处刚修好的东西**：
 * ① 遮罩浮出的宽限是 1.2s（T18 用户拍板）。切网 / 锁屏 / 睡眠唤醒这类抖动今天靠 0.5s 的
 *    首发在宽限内就悄悄接上了，用户根本看不见遮罩；首发改 3s 等于**每次无关紧要的抖动
 *    都要糊 2 秒遮罩**，是净退步。
 * ② `dropDead()`（僵尸判定）明写着「僵尸不等于服务器连不上，别拿旧退避惩罚它：归零后下一发
 *    几乎立刻出去」—— 那是 T22「切回页面显示假 live」的收尾动作。首发 3s 会让用户切回标签页
 *    后干等 3 秒才重拨。
 *
 * 所以第一发保持快，**真连不上时**才进用户定的 3s / 5s / 5s / 10s 阶梯。附带的好处是：
 * 倒计时只在「确实断了」的时候出现，恰是它该出现的场合。
 */
export const FIRST_RETRY_MS = 400;

/** 第一发没救回来之后的阶梯（用户定）；走完最后一档就一直用它。 */
export const RETRY_STEPS_MS = [3_000, 5_000, 5_000, 10_000];

/** 自动重连的总预算：从**本轮断线**起算，超了就停手交给用户（用户定的 1 分钟）。 */
export const AUTO_RETRY_BUDGET_MS = 60_000;

/**
 * 单调时钟优先：deadline 比较不该被系统对时 / 夏令时跳变影响；没有 performance 的环境退回 Date。
 * 倒计时和定时器必须用**同一把尺**，所以这把尺也放在这个文件里由两边共用。
 */
export const nowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

/** 第 `attempt` 发（0 基）该等多久。走完阶梯就钉在最后一档。 */
function retryStep(attempt: number): number {
  if (attempt <= 0) return FIRST_RETRY_MS;
  return RETRY_STEPS_MS[Math.min(attempt - 1, RETRY_STEPS_MS.length - 1)]!;
}

/**
 * 第 `attempt` 发该等多久；返回 `null` = 预算用完了，别再自动重拨。
 *
 * `elapsedMs` 是**本轮断线已经过去多久**，不是上一次等了多久 —— 预算判的是「断了多久」，
 * 不是「重试了几次」。判据用 `elapsed + delay > 预算`（**拨出去的那一刻**要落在预算内），
 * 而不是 `elapsed > 预算`：后者会放最后一发排到 1 分钟之外去。
 *
 * 实跑节奏：0.4s → 3.4s → 8.4s → 13.4s → 23.4s → 33.4s → 43.4s → 53.4s，
 * 第 9 发要落在 63.4s（超预算）→ 停手。共 8 发、约 53s 后交给手动。
 */
export function nextRetryDelay(attempt: number, elapsedMs: number): number | null {
  const delay = retryStep(attempt);
  return elapsedMs + delay > AUTO_RETRY_BUDGET_MS ? null : delay;
}

/**
 * 倒计时显示用：距 `at` 还剩几秒（向上取整、不小于 0）。`at` 为空 → `null`（此刻没有在排队的重拨）。
 *
 * 向上取整而不是四舍五入：定时器还有 2.1s 才响时显示「2s」会先到 0 再干等一秒，看着像卡死；
 * 向上取整保证**数字归零时那一发确实已经出去了**。
 */
export function secondsUntil(at: number | null, now: number): number | null {
  if (at == null) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}
