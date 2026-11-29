/**
 * **同模板连发的短窗折叠 —— 一份具名判据，所有失败写点共用**（T190，rubric R4）。
 *
 * 病灶（AUDIT `87d2dd73`）：2026-08-29T20:07:36–42 六秒内 26 条**一字不差**的
 * `liveview action failed`，占当日 err 档 45 行的 57.8%。根因不是"那一行太吵"，而是
 * **折叠按调用点手工实现**：同一个 `handleViewerMessage` 里相隔一百行的两个失败出口，
 * `action dropped (no cdp session)` 就地写了个 `if (tally.droppedNoSid === 0)` 的首发闸，
 * 而 `action failed` 与 `target switch failed` 两处什么都没有 —— 那个闸没被抽成任何
 * 可复用的东西，后来的写点自然不会有。
 *
 * 所以这里给的是**判据本身**，不是又一个就地的 `=== 0`：每个失败写点都问同一个
 * `note()`「这一条打不打、算第几条」，谁想再加一个失败出口，必须先从这里取答案。
 *
 * ## 语义（照 `engine/exit-incident.ts` 的滚动窗形状）
 *
 * - **首发即打**：一串的第一条照常是一条完整 WARN（带 `nth:1`）—— 出事的第一时间不许延迟，
 *   这与"折叠"不矛盾：折的是第 2..N 条。
 * - **窗内后续不打，但**记账**：`note()` 返回 `emit:false` 与真实的 `nth`。
 * - **收尾一条汇总**：一串安静 `windowMs` 之后出一条带 `total` 与 `spanMs` 的汇总行。
 *   `total` 是**真实发生的次数**（26 就是 26），不是"打印了几条"—— 折叠不许丢账。
 * - **孤立的一次失败不出汇总**：`total===1` 时窗口到点直接销号 ⇒ 单次失败仍然恰一条 WARN，
 *   与折叠上线前逐字一致（rubric R3 的负边界）。
 * - **滚动窗**：每来一条就重排到点时刻。实测那次连发中间有 3 秒空档
 *   （`:36`×10 → `:40`×8 → `:41`×6 → `:42`×2），固定窗会把它切成两串、出两份汇总；
 *   滚动窗把它如实收成一串。
 *
 * ## 生死规则（这套账本是有生命周期的状态，不是纯函数）
 *
 * 定时器一律 `unref()`（不吊住事件循环），持有方**必须**在自己终结时调 `flush()` ——
 * 否则最后一串的汇总永远不出，而那正是"折叠把账丢了"的形状。
 */

/** 折叠窗。`STUDIO_WARN_FOLD_MS` 是**测试专用**覆写（冒烟把 5s 压到几百毫秒，与
 *  `STUDIO_DIGEST_WINDOW_MS` / `STUDIO_STALL_MS` 同一先例）；生产不设，走 5s ——
 *  与 `EXIT_INCIDENT_WINDOW_MS` 同宽，且比实测那次连发的 3 秒内部空档宽。
 *  **每次调用都读**（不是模块加载时定格）：冒烟要在同一进程里改窗宽。 */
export function warnFoldWindowMs(): number {
  const v = Number(process.env["STUDIO_WARN_FOLD_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 5_000;
}

/** `note()` 的答复：这一条打不打，以及它在这一串里是第几条。 */
export interface FoldDecision {
  /** true = 这是一串的首发，照常打一条完整 WARN。false = 窗内后续，只记账不打。 */
  emit: boolean;
  /** 真实序号（1 起）。首发行带 `nth:1`，汇总行带 `total`，两者对得上。 */
  nth: number;
}

/** 收尾汇总要报的账。 */
export interface FoldSummary {
  /** 这一串**真实发生**的总条数（含首发那条）。 */
  total: number;
  /** 首末跨度（ms）。单条串不出汇总，所以这里恒 > 0。 */
  spanMs: number;
}

interface Entry {
  n: number;
  firstAt: number;
  lastAt: number;
  meta: Record<string, unknown>;
  windowMs: number;
  timer: NodeJS.Timeout;
}

/**
 * 一本折叠账。**按持有方的生命周期实例化**（liveview 一条连接一本）——
 * 键里仍带 fp 是为了让账本自己也能被单独测：换成全局单例时语义不变。
 */
export class WarnFolder {
  private readonly entries = new Map<string, Entry>();

  /** @param onSummary 一串收尾时调用；持有方在这里打那条汇总 WARN。 */
  constructor(private readonly onSummary: (meta: Record<string, unknown>, summary: FoldSummary) => void) {}

  /**
   * 记一次失败，拿回「打不打、第几条」。
   * @param key 折叠键。同键才折叠 —— liveview 用 `(fp, 模板, 动作/标签, errClass)`，
   *            不同类的失败各自成串（rubric R3：两种 action 的失败不许互相折叠）。
   * @param meta 首发时留档的打印载荷，汇总行原样带出（后续调用不覆盖：一串的身份以首发为准）。
   * @param windowMs **这一串**的窗宽（缺省走 `warnFoldWindowMs()`）。按串给而不是全局定死，是因为
   *        持有方比账本更清楚"同一串的两条最近能隔多远" —— liveview 的切换失败被 switchChain
   *        串行化，天然一个 CDP 预算隔一条，窗比预算窄时它们永远各成一串（review#1 实测）。
   */
  note(key: string, meta: Record<string, unknown>, windowMs: number = warnFoldWindowMs(), now: number = Date.now()): FoldDecision {
    const cur = this.entries.get(key);
    if (!cur) {
      this.entries.set(key, { n: 1, firstAt: now, lastAt: now, meta, windowMs, timer: this.arm(key, windowMs) });
      return { emit: true, nth: 1 };
    }
    cur.n += 1;
    cur.lastAt = now;
    clearTimeout(cur.timer);
    cur.timer = this.arm(key, cur.windowMs); // 滚动窗：每来一条重排（窗宽以首发为准）
    return { emit: false, nth: cur.n };
  }

  /** 持有方终结时冲刷：在册的每一串立刻收尾（否则最后一串的账就丢了）。 */
  flush(): void {
    for (const key of [...this.entries.keys()]) this.settle(key);
  }

  /** 只清定时器、不出账（进程收尾等场景）。冒烟用它避免残留 handle。 */
  dispose(): void {
    for (const e of this.entries.values()) clearTimeout(e.timer);
    this.entries.clear();
  }

  private arm(key: string, windowMs: number): NodeJS.Timeout {
    const t = setTimeout(() => this.settle(key), windowMs);
    t.unref?.();
    return t;
  }

  private settle(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.entries.delete(key);
    clearTimeout(e.timer);
    // 孤立一次失败：销号即可，**不出汇总** —— 单次行为与折叠上线前逐字一致。
    if (e.n <= 1) return;
    this.onSummary(e.meta, { total: e.n, spanMs: e.lastAt - e.firstAt });
  }
}
