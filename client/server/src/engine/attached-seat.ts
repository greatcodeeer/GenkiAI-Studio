/**
 * 引擎席两种传输（Claude CLI stream-json / Codex app-server JSON-RPC）共用的那一截（1-3，review MINOR 12 收拢）：
 * 子进程四路事件与链路两态的接线、stdout 按字节切行（偏移取自子进程，不靠累加）、进账（seat-journal）、Studio 重启后的接回
 * （分页重放账上的轮内行 + 切段 + 重放期间排队的实时事件）、以及链路断开时几根看门狗「还剩多少」的记账。
 *
 * 各传输只实现 `SeatStreamHooks`：一行怎么解析、字节到了算不算活着、stderr / error / close 怎么收、链路断开 / 接回时表怎么停怎么续。
 *
 * 接回的纪律（E3）：
 * - 先接线、后重放：重放是分页的（每 512 KiB 让一次事件循环，开机不被一轮 16 MiB 的重放堵住，MAJOR 5），期间句柄上到的实时输出 /
 *   退出 / 错误一律排队，重放完按到达顺序补上 —— 重放与实时帧不交错、一个事件都不丢。
 * - 重放期间 `replaying` 为真：持有方据此不往子进程写任何东西（codex 的 JSON-RPC 回执在上一个进程里已经写过）、不起宿主副作用
 *   （插件安装卡、额度拒绝上报…），MAJOR 6。
 * - 切段（MINOR 9）：账上记着「解析器走到 `at` 时回复换成了新消息」，重放走到同一个偏移时照做，同一段正文不会落进两条消息。
 */
import type { SeatOutputRow } from "../db.js";
import { createLogger } from "../log.js";
import type { TenantPipedChild } from "./exec.js";
import { chunkEnd, type SeatJournal } from "./seat-journal.js";

const log = createLogger("attached-seat");

/** 重放一页读多少行、读满多少字节让一次事件循环。 */
const REPLAY_PAGE_ROWS = 256;
const REPLAY_SLICE_BYTES = 512 * 1024;
/** 链路接回时一根表至少续这么久（不超过它的整份预算；一份预算只补一次，见 PausedBudgets）：接入端攒着的断线期间输出紧跟着 attach 回来，给它一个到达的窗口。 */
export const TRANSPORT_RESUME_FLOOR_MS = 10_000;

export interface SeatStreamHooks {
  /** 一整行 stdout（不含换行）。 */
  line(line: string): void;
  /** stdout 到了这么多字节（实时的，或重放的）：活性、字节计数。 */
  outBytes(bytes: number): void;
  stderr(chunk: Buffer): void;
  error(err: Error): void;
  close(code: number | null, signal: NodeJS.Signals | null): void;
  transportDown(): void;
  transportUp(): void;
}

/** 接回时要重放的那一轮：账上的行从 `from`（轮起点）起、到 `to`（落库偏移，句柄从这里起交付）止。 */
export interface SeatReplay {
  from: number;
  to: number;
  readPage(from: number, limit: number): SeatOutputRow[];
  /** 切段：解析器走到 `at`（处理下一行之前）时回调，按 `at` 升序。 */
  splits?: ReadonlyArray<{ at: number; apply: () => void }>;
}

type Queued =
  | { kind: "out"; chunk: Buffer; end: number | null }
  | { kind: "err"; chunk: Buffer; end: number | null }
  | { kind: "error"; err: Error }
  | { kind: "close"; code: number | null; signal: NodeJS.Signals | null };

export class AttachedSeat {
  /** 本会话的落账（引擎席给；别的席为 null）：ack 由它按落库进度发。 */
  journal: SeatJournal | null = null;
  /** 接回时账上的轮内行正在重放：持有方不许往子进程写、不许起宿主副作用（见文件头）。 */
  replaying = false;
  /** 到接入端的链路断着（会话在工作机上照跑、等接回）。 */
  transportDown = false;
  /** 当前这半行（还没见到换行）的字节。 */
  private partial: Buffer[] = [];
  private partialBytes = 0;
  /** 解析器处理完的最后一个整行的末尾偏移；null = 不知道（进程内假句柄不给偏移）。 */
  private position: number | null = 0;
  private splits: Array<{ at: number; apply: () => void }> = [];
  /** 接回重放期间排队的实时事件（null = 没在重放，直接交）。 */
  private queue: Queued[] | null = null;

  constructor(private readonly hooks: SeatStreamHooks) {}

  /** 新 spawn 的子进程：接线，偏移从 0 起。 */
  wire(child: TenantPipedChild, journal: SeatJournal | null, onPid?: (pid: number) => void): void {
    this.journal = journal;
    this.position = 0;
    this.resetPartial();
    this.attach(child, onPid);
  }

  /**
   * 接回上一个 Studio 留下的会话：先接线（事件排队），再分页重放账上的轮内行（`replay` 为 null = 轮间接回，不重放），然后
   * `replayed(ok)`（ok = 账上的行接得上），最后按到达顺序补上排队的实时事件。`base` = 句柄交付的起点（落库偏移）。
   */
  async adopt(child: TenantPipedChild, journal: SeatJournal, base: number, replay: SeatReplay | null, opts: { onPid?: (pid: number) => void; replayed?: (ok: boolean) => void } = {}): Promise<void> {
    this.journal = journal;
    this.position = replay ? replay.from : base;
    this.resetPartial();
    this.splits = [...(replay?.splits ?? [])].sort((a, b) => a.at - b.at);
    this.queue = [];
    this.replaying = replay !== null;
    this.attach(child, opts.onPid);
    let ok = true;
    if (replay) {
      try {
        ok = await this.replayRows(replay);
      } catch (err) {
        log.error("seat replay failed", { ch: child.ch, err: err instanceof Error ? err.message : String(err) });
        ok = false;
      }
    }
    this.replaying = false;
    this.position = base;
    this.resetPartial();
    this.drainSplits();
    this.splits = [];
    opts.replayed?.(ok);
    const queued = this.queue ?? [];
    this.queue = null;
    for (const q of queued) this.dispatch(q);
  }

  /** 进程退出时还没成行的尾巴（持有方在收尾前当最后一行处理）。 */
  takePartial(): string {
    const text = this.partialBytes ? Buffer.concat(this.partial).toString("utf8") : "";
    this.resetPartial();
    return text;
  }

  /** 立刻落一次账（优雅收摊、会话要留给下一个 Studio 接回时）。 */
  checkpoint(): void {
    this.journal?.flushNow();
  }

  /** 会话没了（进程退出且句柄收尾）：账销掉。 */
  closeJournal(): void {
    this.journal?.close();
    this.journal = null;
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  private attach(child: TenantPipedChild, onPid?: (pid: number) => void): void {
    if (typeof child.pid === "number") onPid?.(child.pid);
    // 偏移在 data 回调里当场取（chunk 已出流的缓冲，后面还排着的都在 readableLength 里）
    child.stdout.on("data", (chunk: Buffer) => this.onOut(chunk, chunkEnd(child, 1)));
    child.stderr.on("data", (chunk: Buffer) => this.onErr(chunk, chunkEnd(child, 2)));
    child.on("error", (err) => (this.queue ? this.queue.push({ kind: "error", err }) : this.hooks.error(err)));
    child.on("close", (code, signal) => (this.queue ? this.queue.push({ kind: "close", code, signal }) : this.hooks.close(code, signal)));
    child.on("detached", () => {
      if (this.transportDown) return;
      this.transportDown = true;
      this.hooks.transportDown();
    });
    child.on("reattached", () => {
      if (!this.transportDown) return;
      this.transportDown = false;
      this.hooks.transportUp();
    });
  }

  private dispatch(q: Queued): void {
    if (q.kind === "out") this.onOut(q.chunk, q.end);
    else if (q.kind === "err") this.onErr(q.chunk, q.end);
    else if (q.kind === "error") this.hooks.error(q.err);
    else this.hooks.close(q.code, q.signal);
  }

  private onOut(chunk: Buffer, end: number | null): void {
    if (this.queue) {
      this.queue.push({ kind: "out", chunk, end });
      return;
    }
    this.journal?.stdout(chunk, end); // 原始字节先进账（轮在跑时要能整轮重放）
    this.hooks.outBytes(chunk.length);
    const start = end === null ? null : end - chunk.length;
    if (start !== null && this.position !== null && start !== this.position + this.partialBytes) {
      // 偏移断档（接入端丢过一段）：手里这半行接不上了，作废；从这一段起重新对齐
      log.warn("seat stdout offset gap; dropping the partial line", { expected: this.position + this.partialBytes, got: start });
      this.resetPartial();
      this.position = start;
    }
    this.feed(chunk, start);
  }

  private onErr(chunk: Buffer, end: number | null): void {
    if (this.queue) {
      this.queue.push({ kind: "err", chunk, end });
      return;
    }
    this.journal?.stderr(chunk.length, end);
    this.hooks.stderr(chunk);
  }

  /** 按字节切行（换行字节从不出现在 UTF-8 多字节序列里，整行按 UTF-8 解码即可）；每行之前先兑现走到这里的切段。 */
  private feed(chunk: Buffer, start: number | null): void {
    let pos = 0;
    for (;;) {
      const nl = chunk.indexOf(10, pos);
      if (nl < 0) break;
      const piece = chunk.subarray(pos, nl);
      const line = this.partialBytes ? Buffer.concat([...this.partial, piece]) : piece;
      this.resetPartial();
      this.drainSplits();
      this.hooks.line(line.toString("utf8"));
      this.position = start === null ? null : start + nl + 1;
      pos = nl + 1;
    }
    if (pos < chunk.length) {
      const rest = Buffer.from(chunk.subarray(pos));
      this.partial.push(rest);
      this.partialBytes += rest.length;
    }
  }

  private drainSplits(): void {
    if (this.position === null) return;
    while (this.splits.length && this.splits[0]!.at <= this.position) this.splits.shift()!.apply();
  }

  private resetPartial(): void {
    this.partial = [];
    this.partialBytes = 0;
  }

  /** 分页重放；缺段 / 越过落库偏移 ⇒ false（持有方按「不能重放」收尾）。 */
  private async replayRows(r: SeatReplay): Promise<boolean> {
    let at = r.from;
    let slice = 0;
    while (at < r.to) {
      const rows = r.readPage(at, REPLAY_PAGE_ROWS);
      if (!rows.length) {
        log.warn("seat replay stops short of the recorded offset", { expected: at, to: r.to });
        return false;
      }
      for (const row of rows) {
        if (row.off !== at || row.off + row.span > r.to) {
          log.warn("seat replay has a gap", { expected: at, got: row.off, span: row.span, to: r.to });
          return false;
        }
        this.hooks.outBytes(row.span);
        this.feed(row.data, row.off);
        // 截短过的行：解析器看到的字节比原始跨度少，位置按原始跨度走（整行存的，结尾就是换行）
        if (row.data.length !== row.span) {
          this.resetPartial();
          this.position = row.off + row.span;
        }
        at = row.off + row.span;
        slice += row.span;
        if (slice >= REPLAY_SLICE_BYTES) {
          slice = 0;
          await new Promise((res) => setImmediate(res));
        }
      }
    }
    return true;
  }
}

/**
 * 链路断开时各根看门狗还剩多少（MINOR 8）：`arm` 按整份预算上岗（记到点时刻）；`pause` 记下此刻挂着的那几根还剩多少；`resume` 按剩余续上、
 * 不超过整份预算 —— 不是每次接回都给整份预算。地板 `TRANSPORT_RESUME_FLOOR_MS`（接入端攒着的断线期间输出紧跟着 attach 回来，给它一个到达的
 * 窗口）**一份预算只补一次**（3-6 review）：第一次接回把剩余抬到地板，之后每次接回只给剩余 —— 链路每眨一次眼、这份预算就少掉链路在线的那一截，
 * 一条反复眨眼的链路不再让卡死的 CLI 永远判不死（从前每次接回都重新抬到 10 s，眨眼快于 10 s 就永远到不了点）；真进展重新 `arm` 才又有一次地板。
 * 断开时没挂着的表 ⇒ `resume` 给 undefined，调用方按整份预算上（那根表断开前本就不该计时，接回后才开始计）。
 */
export class PausedBudgets {
  private readonly deadlines = new Map<string, number>();
  private readonly remaining = new Map<string, number>();
  /** 这份预算已经补过一次地板的表。 */
  private readonly floored = new Set<string>();

  /** 一根表按整份预算上岗（真进展 / 起轮时调）：记到点时刻，这份预算的地板重新可用。返回 `ms` 原样（调用方直接拿去 setTimeout）。 */
  arm(name: string, ms: number): number {
    this.floored.delete(name);
    this.deadlines.set(name, Date.now() + ms);
    return ms;
  }

  /** 链路断开：此刻挂着的那几根（`live[name]` 为真）各还剩多少。 */
  pause(live: Record<string, boolean>): void {
    this.remaining.clear();
    const now = Date.now();
    for (const [name, on] of Object.entries(live)) if (on) this.remaining.set(name, Math.max(0, (this.deadlines.get(name) ?? now) - now));
  }

  /** 接回：这根表续多久（到点时刻已按它记下）；断开时没挂着 ⇒ undefined（调用方按整份预算 `arm`）。 */
  resume(name: string, budget: number): number | undefined {
    const left = this.remaining.get(name);
    this.remaining.delete(name);
    if (left === undefined) return undefined;
    const floor = this.floored.has(name) ? 0 : TRANSPORT_RESUME_FLOOR_MS;
    this.floored.add(name);
    const ms = Math.min(budget, Math.max(left, floor));
    this.deadlines.set(name, Date.now() + ms);
    return ms;
  }
}
