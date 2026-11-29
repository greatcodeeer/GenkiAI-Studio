/**
 * T90 · Codex 重连序列的**宿主侧结论**。
 *
 * 病灶：`codex-session.ts` 的 `method === "error"` 分支只把 Codex 的错误**原样转打**，宿主自己
 * 不记任何结论。实测那一串是 `Reconnecting... 2/5` / `3/5` / `4/5` —— **没有 1/5、没有 5/5、
 * 没有任何终态**；那个进程实际活到 5.5 小时后才被 restart_shutdown 收掉，而这个结论只能靠
 * 跨 5.5 小时 grep pid 拼出来。也就是说日志答得出"它在重连"，答不出**"最后怎么了"**。
 *
 * 这里补的就是最后那一格：把同一 `pid+threadId` 的连续重连折叠计数，静默 60s 后落**恰好一条**
 * 终态行。逐条 WARN **照旧保留**（Ethan 2026-08-13 拍板：实时仍要看得见进展），所以 N 次尝试是
 * N+1 行 —— "不得更吵"在本项的判据是**每个序列最多一条终态行**，不是总行数不增。
 *
 * `resolved` 判不出来时**显式写未知**，绝不省略该字段：省略与"已解决"在事后翻账时长得一模一样，
 * 而这两件事的处置完全不同。
 *
 * 本模块**只产出结论**：不碰重连策略、不碰次数上限，`emit` 之外没有任何副作用。
 */

/** 单条脚本外部注入点：产品路径用写死的 60s，冒烟按参数收窄。 */
export const RECONNECT_SILENCE_MS = 60_000;

export type ReconnectResolvedBy =
  /** 静默后下一次派发成功 —— 重连确实恢复了 */
  | "next_dispatch_ok"
  /** 进程没了 —— 重连没能救回来 */
  | "process_closed"
  /** 到阈值仍无任何结论 —— **显式的未知**，不是"没事" */
  | "timeout_unknown";

/** 终态行的完整记录。字段**全必填**：漏一格编译不过（同 `ws-hub.ts` 的 `DisconnectRecord` 姿态）。 */
export interface ReconnectTerminal {
  pid: number | null;
  threadId: string | null;
  attempts: number;
  firstAt: number;
  lastAt: number;
  /** 判不出来时是 `null` —— 字段**在场**，值是未知。绝不省略。 */
  resolved: boolean | null;
  resolvedBy: ReconnectResolvedBy;
}

interface Pending {
  pid: number | null;
  threadId: string | null;
  attempts: number;
  firstAt: number;
  lastAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface ReconnectTrackerOptions {
  /** 终态行的唯一出口。调用方负责把它打成一条日志。 */
  emit: (t: ReconnectTerminal) => void;
  /** **测试专用**收窄。产品路径不传 ⇒ 用钉死的 `RECONNECT_SILENCE_MS`。 */
  silenceMs?: number;
  /** **测试专用**时钟。不传 ⇒ `Date.now`。 */
  now?: () => number;
}

/**
 * 同一 `pid+threadId` 一条序列。
 *
 * 键必须**同时**含 pid 与 threadId：只按 pid 分组的话，同一进程换了 thread 的两串重连会被并成一串，
 * `attempts` 就成了两串之和；只按 threadId 分组则进程重启后会串味。
 */
export class ReconnectTracker {
  private pending = new Map<string, Pending>();
  private readonly emit: (t: ReconnectTerminal) => void;
  private readonly silenceMs: number;
  private readonly now: () => number;

  constructor(opts: ReconnectTrackerOptions) {
    this.emit = opts.emit;
    this.silenceMs = opts.silenceMs ?? RECONNECT_SILENCE_MS;
    this.now = opts.now ?? Date.now;
  }

  private static keyOf(pid: number | null, threadId: string | null): string {
    return `${pid ?? "-"}|${threadId ?? "-"}`;
  }

  /** 这条通知是不是 Codex 的重连尝试。判据是**消息本身**，与级别/方法无关。 */
  static isReconnect(message: string): boolean {
    return /\breconnecting\b/i.test(message);
  }

  /** 记一次重连尝试。**每次都重置静默计时** —— 终态行落在整串的末尾，不是第一次尝试之后。 */
  note(pid: number | null, threadId: string | null): void {
    const key = ReconnectTracker.keyOf(pid, threadId);
    const at = this.now();
    const prev = this.pending.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      prev.attempts += 1;
      prev.lastAt = at;
      prev.timer = setTimeout(() => this.flush(key, null, "timeout_unknown"), this.silenceMs);
      prev.timer.unref?.();
      return;
    }
    const entry: Pending = {
      pid,
      threadId,
      attempts: 1,
      firstAt: at,
      lastAt: at,
      timer: setTimeout(() => this.flush(key, null, "timeout_unknown"), this.silenceMs),
    };
    entry.timer.unref?.();
    this.pending.set(key, entry);
  }

  /** 有结论了（下一次派发成功 / 进程没了）—— 立刻收口，不必等静默。 */
  settle(pid: number | null, threadId: string | null, resolved: boolean, by: ReconnectResolvedBy): void {
    this.flush(ReconnectTracker.keyOf(pid, threadId), resolved, by);
  }

  /** 进程没了：该进程名下**所有** thread 的未决序列一起收口（换过 thread 的也不能漏）。 */
  settleProcess(pid: number | null): void {
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(`${pid ?? "-"}|`)) this.flush(key, false, "process_closed");
    }
  }

  /**
   * **一个序列只出一条终态行**：先 `delete` 再 `emit`，所以静默超时与 settle 撞车时后到的那个
   * 找不到条目、直接返回。这也是"不得每次尝试各补一条"的实现保证。
   */
  private flush(key: string, resolved: boolean | null, by: ReconnectResolvedBy): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    this.emit({
      pid: entry.pid,
      threadId: entry.threadId,
      attempts: entry.attempts,
      firstAt: entry.firstAt,
      lastAt: entry.lastAt,
      resolved,
      resolvedBy: by,
    });
  }

  /** 进程退出/测试收尾：清掉未决计时器，不产出终态（避免把关停当成结论）。 */
  dispose(): void {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
  }

  /** 仅供冒烟观察内部状态；生产路径不读它。 */
  pendingCount(): number {
    return this.pending.size;
  }
}
