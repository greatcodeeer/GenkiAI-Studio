/**
 * T260(3) · 启动收口行 `boot settled`。
 *
 * 病灶：每次 Restart services 之后新进程在 `gateway started` 之后 2–6 秒里再落 4 行 INFO（memory service reachable /
 * voice capability changed / platform meeting transcription / portal members vouched）—— 每次都一样、每次都各占一行，
 * 24h 8 次重启 = 32 行零信息。它们没法并进 `gateway started`（T240 的 configDiff）：那一行打出时这三件事还没落定，
 * 硬并就得把 started 行往后拖。
 *
 * 做法（owner 拍板 A）：三件事各自落定时把**数字与位**交进来（`note`），原行降 debug；全部到齐（或 deadline 到期）打 **1 行**
 * `boot settled {settledMs, memory:{…}, voice:{…}, members:{…}}`。异常路径（memory unreachable WARN / members push failed WARN）
 * 照旧单独出，这里不吞：`note` 只回「折没折」，级别仍由调用方定。deadline 到期而没齐 ⇒ 行里带 `pending:[…]`（要看的东西不许静默）。
 * 收口之后再来的翻位（探针后续周期）不再折：`note` 回 false，调用方照旧 info。
 */
import { createLogger, type Logger } from "./log.js";

const defaultLog = createLogger("main");

/** 三件事最慢的是 memory（`MEMORY_BOOT_WAIT_MS` 90s）：deadline 取 120s，留出余量但别让「没齐」拖成永远不出。 */
export const BOOT_SETTLE_DEADLINE_MS = 120_000;

export type BootPart = "memory" | "voice" | "members";

export interface BootSettleDeps {
  /** 这台 Studio 启动时**会**发生的那几件事（没配 voice 平台 ⇒ 别等 voice）。空 ⇒ 不出行。 */
  expect: readonly BootPart[];
  deadlineMs?: number;
  now?: () => number;
  log?: Logger;
}

export class BootSettle {
  private readonly parts = new Map<BootPart, Record<string, unknown>>();
  private readonly pending: Set<BootPart>;
  private settled: boolean;
  private timer: NodeJS.Timeout | null = null;
  private readonly t0: number;

  constructor(private readonly deps: BootSettleDeps) {
    this.pending = new Set(deps.expect);
    this.t0 = (deps.now ?? Date.now)();
    this.settled = this.pending.size === 0;
    if (this.settled) return;
    this.timer = setTimeout(() => this.emit("deadline"), deps.deadlineMs ?? BOOT_SETTLE_DEADLINE_MS);
    this.timer.unref();
  }

  /** 启动收口之前 = 折行窗口开着。 */
  get open(): boolean {
    return !this.settled;
  }

  /**
   * 一件事落定。返回 true = 已折进 `boot settled`（调用方把自己那行降 debug）；false = 启动早已收口（照旧 info）。
   * 同一件事第二次交进来（窗口内的第二次翻位）覆盖前值 —— 最终态才是要看的。
   */
  note(part: BootPart, fields: Record<string, unknown>): boolean {
    if (this.settled) return false;
    this.parts.set(part, fields);
    this.pending.delete(part);
    if (this.pending.size === 0) this.emit("all");
    return true;
  }

  /** 冒烟注入缝：让 deadline 立刻到期（与真定时器同一出口）。 */
  expire(): void {
    this.emit("deadline");
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private emit(reason: "all" | "deadline"): void {
    if (this.settled) return;
    this.settled = true;
    this.stop();
    const now = (this.deps.now ?? Date.now)();
    (this.deps.log ?? defaultLog).info("boot settled", {
      settledMs: Math.max(0, now - this.t0),
      ...(reason === "deadline" ? { pending: [...this.pending].sort() } : {}),
      ...Object.fromEntries(this.parts),
    });
  }
}
