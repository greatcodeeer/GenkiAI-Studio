/**
 * 引擎席会话的落账（studio split 1-3，E3）—— Studio 重启时正在跑的轮不死、重启后原样接回的那一半。
 *
 * 为什么要这本账：会话归接入端（PROTOCOL §4.1），Studio 挂了进程照跑、输出攒在接入端；新的 Studio 要接回，得知道
 * ① 哪些会话是自己的（`proc.list` 里 ch 对得上这张表 ⇒ 接回；对不上 ⇒ 无主收掉）、② 从哪个偏移接、③ 接回之后那一轮的状态
 * 怎么恢复。第 ③ 条是难点：流解析器的轮状态（已说的正文、工具组、控制块闸）全在内存里，只从「最后 ack 的偏移」接着喂会丢掉
 * 前半轮。所以轮在跑时，本轮 stdout 从轮起点起的每一行一并落库（`seat_output`），接回时**整轮从起点重放进同一个解析器**，
 * 回复消息按同一个 id 原样重建 —— 走的是正常代码路径，不拼接半截状态。轮间只记偏移，不存字节。
 *
 * 纪律：
 * - ack = 落库进度（协议 §4.1「Studio 已持久化到的偏移」的字面意思）：接管 AgentChild 的 ack（`holdAcks`），先落库、再 ack。
 *   反过来的话，接入端丢掉的字节 Studio 还没存，崩在中间就是一段永远补不回的缺口。
 * - **stdout 只 ack 到整行末尾**：还没成行的半行不存、不 ack —— 接回时接入端从行首把它重放一遍（恰好一次）。于是账上永远是整行，
 *   接回的偏移永远是行首。半行超过 `PARTIAL_LINE_MAX` 才放弃对齐（否则一条巨行会把接入端的缓冲攥满、停读、卡死 CLI）。
 * - **偏移只取子进程的**（`chunkEnd`：已交付偏移减去流里还没读走的），从不靠把 chunk 长度加起来 —— 接入端丢过一段（偏移断档）时
 *   加法会悄悄漂开，账上的偏移从此全错（1-3 review MAJOR 3）。断档 ⇒ 这一轮不再能重放。
 * - **有界**（1-3 review MAJOR 5）：一行超过 `LINE_KEEP_BYTES` 时把工具结果 / 输出体截短再存（重放只要能驱动解析器，偏移另记在
 *   `span` 里）；一轮存满 `TURN_STORE_MAX` ⇒ 这一轮标成不能重放（`replayable:false`、轮内行清掉），接回时按「重启中断」收尾。
 * - **撑破要读得出原因**（T333）：每轮记已存行数、截短过的行数、按帧类型（`frameTypeOf`）的存储字节，开轮与失效时刻随账落库
 *   （tag 的 `turn.startedAt` / `unreplayableAt`，接回后照样算时长）。撑破那条 WARN 带 storedBytes / lines / lineBytes /
 *   lineStoredBytes / lineType / compactedLines / turnAgeMs / byType（前三）；不能重放的轮收尾时恰一行默认通道 info
 *   （reason / turnMs / unreplayableForMs / storedBytes / outputBytes）。接回后的计数从接回那一刻起算，行上标 countsSinceReattach。
 * - 节流：至多每秒一次、或攒够 64 KiB 落一次（一个事务：追加行 + 推进偏移）；轮起步、轮收尾、切段、挂 / 摘确认卡当场落。
 * - **落库失败只退避重试**（250 ms → 5 s），从不在失败路径上再调落库（1-3 review MAJOR 4：从前 schedule → flush → catch → schedule
 *   在 ≥ 64 KiB 待落时无界递归，SQLITE_FULL 就能打出来）；连败 `JOURNAL_MAX_FAILURES` 次 ⇒ 这一轮不再记行（标成不能重放，只留偏移），
 *   只记一条日志。落不了库就不 ack：接入端替我们攒着（有界，攒满它停读）。
 * - 只存 stdout：stderr 只是诊断尾巴，偏移照记（接回时不重放旧的 stderr），字节不存。
 */
import type { Readable } from "node:stream";
import type { FdOffsets } from "@genkiai-studio/shared/agent-protocol";
import type { SeatCheckpoint, SeatOutputRow, SeatSessionRow } from "../db.js";
import { createLogger } from "../log.js";

const log = createLogger("seat-journal");

/** 落账节奏（1-3 定的）：至多每秒一次，或攒够 64 KiB。 */
export const JOURNAL_FLUSH_MS = 1_000;
export const JOURNAL_FLUSH_BYTES = 64 * 1024;
/** 落库失败的退避：250 ms 起、翻倍、封顶 5 s（1-3 review MAJOR 4）。 */
export const JOURNAL_RETRY_MIN_MS = 250;
export const JOURNAL_RETRY_MAX_MS = 5_000;
/** 连败这么多次 ⇒ 在跑的这一轮不再记行（不能重放），只留偏移。 */
export const JOURNAL_MAX_FAILURES = 5;
/** 一轮最多存这么多字节（截短之后的）；超过 ⇒ 不能重放（1-3 review MAJOR 5）。 */
export const TURN_STORE_MAX = 16 * 1024 * 1024;
/** 一行超过它才截短（正常的流帧远小于它）。 */
export const LINE_KEEP_BYTES = 64 * 1024;
/** 截短时每个被截的字段留多少字符。 */
export const BODY_KEEP_CHARS = 4 * 1024;
/** 半行（还没见到换行）超过它 ⇒ 放弃行对齐，按已到达的 ack（见文件头）。 */
export const PARTIAL_LINE_MAX = 8 * 1024 * 1024;
/** 认帧类型只看行首这么多字节（不为计数整行 JSON.parse）。 */
export const FRAME_HEAD_BYTES = 256;
/** 一轮最多分这么多种帧类型记账，再多的并进 "other"（账有界）。 */
export const FRAME_TYPES_MAX = 32;

/** 账本的存储（`StudioDb` 的三个方法；冒烟可以给内存版）。 */
export interface SeatJournalStore {
  seatSessionInsert(row: SeatSessionRow): void;
  seatSessionCheckpoint(ch: string, cp: SeatCheckpoint, at: number): void;
  seatSessionDelete(ch: string): void;
}

/** 账本要的那一小截子进程能力（AgentChild 实现）。 */
export interface JournalChild {
  readonly ch: string;
  holdAcks(): void;
  ackTo(seen: FdOffsets): void;
}

/**
 * 一段刚从 `stdout` / `stderr` 读到的 chunk 在字节流里的**末尾**偏移：已交付给流的偏移减去流里还没被读走的字节。在 `data` 回调里
 * 当场取才准（chunk 已经出了流的缓冲，后面还排着的都在 `readableLength` 里）。子进程不给偏移（进程内假句柄）⇒ null。
 */
export function chunkEnd(child: { delivered?: () => FdOffsets; stdout: Readable | null; stderr: Readable | null }, fd: 1 | 2): number | null {
  if (typeof child.delivered !== "function") return null;
  const off = child.delivered()[fd === 1 ? "1" : "2"];
  const stream = fd === 1 ? child.stdout : child.stderr;
  return typeof off === "number" ? off - (stream?.readableLength ?? 0) : null;
}

/** 一次切段（ask 卡作答 / 轮内插话把回复换成新消息，MINOR 9）：解析器走到 `at`（整行末尾）时换到 `replyId`。 */
export interface TurnSplit {
  at: number;
  replyId: string;
}

/** 账上一轮的状态（接回时读）：轮起步时的宿主事实 + 轮内攒下的切段 / 挂着的确认卡 + 能不能重放。 */
export interface JournalTurn {
  id: string;
  off: number;
  facts: Record<string, unknown>;
  splits: TurnSplit[];
  /** 还没答的宿主确认卡（codex 插件安装 elicitation 的请求 id）：接回后重新弹一次（MAJOR 6）。 */
  elicitations: Array<number | string>;
  replayable: boolean;
  /** 不能重放的原因（日志用）。 */
  unreplayable: string | null;
  /** 开轮时刻（epoch ms，随账落库；更早的账上没有 ⇒ null）。 */
  startedAt: number | null;
  /** 变成不能重放的时刻（epoch ms，随账落库）。 */
  unreplayableAt: number | null;
}

export interface SeatJournalInit {
  machineId: string;
  kind: SeatSessionRow["kind"];
  projectId: string | null;
  /** 接回要用的宿主事实里不随轮变的那部分（provider、席位 nonce…）。 */
  tag: Record<string, unknown>;
  /** 轮起步那一刻的宿主事实（回复消息 id、输出页、队列项…）：接回那一轮要写回同一条消息。持有方给。 */
  turnFacts?: () => Record<string, unknown>;
  /** 时钟（缺省 `Date.now`；冒烟注入）。 */
  now?: () => number;
}

/**
 * 截短时认的：直接挂在这几个键上的**字符串**（工具结果 / 命令输出的体：claude `tool_result.content` 为字符串时、codex 的
 * aggregatedOutput 等）；`tool_result` 块与 claude 顶层 `tool_use_result` 对象里的一切字符串。正文不动 —— assistant 的
 * `message.content` 是块数组（`{type:"text", text}`），数组元素不继承键名，text / delta / result 一个字不截。
 */
const BODY_STRING_KEYS = new Set(["content", "aggregatedOutput", "formattedOutput", "output", "stdout", "stderr"]);

/** `cut.n` 数这一行真的截了几个字段（0 ⇒ 一个字没截，`compactLine` 原样返回原 buffer）。 */
function truncateBodies(v: unknown, key: string | null, inToolResult: boolean, cut: { n: number }): unknown {
  if (typeof v === "string") {
    if (!((inToolResult || (key !== null && BODY_STRING_KEYS.has(key))) && v.length > BODY_KEEP_CHARS)) return v;
    cut.n += 1;
    return `${v.slice(0, BODY_KEEP_CHARS)}…[seat journal: ${v.length - BODY_KEEP_CHARS} chars truncated]`;
  }
  if (Array.isArray(v)) return v.map((x) => truncateBodies(x, null, inToolResult, cut));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const inside = inToolResult || o["type"] === "tool_result" || key === "tool_use_result";
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = truncateBodies(x, k, inside, cut);
    return out;
  }
  return v;
}

/**
 * 一整行（含换行）→ 存进账的那一行：不超过 `LINE_KEEP_BYTES` 原样；超过的把工具结果 / 输出体截短后重新序列化（重放只要能驱动解析器：
 * 工具的起止、状态、正文都在，巨大的结果体不影响回复）。不是 JSON 的巨行（解析器只当噪音）截到上限。纯函数，冒烟直验。
 * **一个字都没截 ⇒ 原样返回同一个 buffer**（超过上限的 assistant 正文也是：不重新序列化）—— 调用方按身份判「截短过」（`addLine` 的 compactedLines）。
 */
export function compactLine(line: Buffer): Buffer {
  if (line.length <= LINE_KEEP_BYTES) return line;
  const body = line[line.length - 1] === 10 ? line.subarray(0, line.length - 1) : line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return Buffer.concat([body.subarray(0, LINE_KEEP_BYTES - 1), Buffer.from("\n")]);
  }
  const cut = { n: 0 };
  const out = truncateBodies(parsed, null, false, cut);
  return cut.n === 0 ? line : Buffer.from(`${JSON.stringify(out)}\n`, "utf8");
}

/**
 * 一行的帧类型（只读行首 `FRAME_HEAD_BYTES`）：只认**顶层**信封字段 —— codex JSON-RPC 的 `method`，claude stream-json 的 `type`；
 * 嵌套对象里的同名字段（工具入参的 `method`、`event.type`、正文字符串里的字样）一律不算。行首里找不到顶层的这两个字段 ⇒ "json"，
 * 不是 JSON 记 "text"。只用于落账的诊断计数。
 */
export function frameTypeOf(line: Buffer): string {
  const head = line.subarray(0, FRAME_HEAD_BYTES).toString("utf8");
  let i = 0;
  while (i < head.length && (head[i] === " " || head[i] === "\t" || head[i] === "\r")) i++;
  if (head[i] !== "{") return "text";
  const top: Record<string, string> = {};
  let depth = 0;
  let expectKey = false;
  const skipWs = (j: number) => {
    while (j < head.length && (head[j] === " " || head[j] === "\t" || head[j] === "\n" || head[j] === "\r")) j++;
    return j;
  };
  // 字符串从 head[start] 的引号起，返回收尾引号的下标；行首里没收尾 ⇒ -1
  const stringEnd = (start: number) => {
    for (let j = start + 1; j < head.length; j++) {
      if (head[j] === "\\") j++;
      else if (head[j] === '"') return j;
    }
    return -1;
  };
  for (; i < head.length; i++) {
    const c = head[i];
    if (c === '"') {
      const end = stringEnd(i);
      if (end < 0) break;
      if (depth === 1 && expectKey) {
        expectKey = false;
        const key = head.slice(i + 1, end);
        let j = skipWs(end + 1);
        if (head[j] !== ":") break;
        j = skipWs(j + 1);
        if ((key === "method" || key === "type") && head[j] === '"') {
          const vEnd = stringEnd(j);
          if (vEnd < 0) break;
          const v = head.slice(j + 1, vEnd);
          if (v.length >= 1 && v.length <= 64 && !v.includes("\\")) top[key] ??= v;
          i = vEnd;
        } else {
          i = j - 1; // 值从 j 起（对象 / 数组 / 数字 …）交给下一拍
        }
        continue;
      }
      i = end;
      continue;
    }
    if (c === "{" || c === "[") {
      depth++;
      if (depth === 1) expectKey = true;
    } else if (c === "}" || c === "]") {
      depth--;
    } else if (c === "," && depth === 1) {
      expectKey = true;
    }
  }
  return top["method"] ?? top["type"] ?? "json";
}

export class SeatJournal {
  /** stdout 里已到达的末尾偏移（取自子进程，见 chunkEnd）。 */
  private receivedOut: number;
  private receivedErr: number;
  /** 当前这半行的起点 = 最后一个整行的末尾（ack 点）。 */
  private lineStart: number;
  /** 这半行已到达的字节（还没见到换行）；`midLine` = 对齐丢了（断档 / 巨行），下一个换行之前的字节不记。 */
  private partial: Buffer[] = [];
  private midLine = false;
  /** 已落库的偏移（= 发给接入端的 ack）。 */
  private persistedOut: number;
  private persistedErr: number;
  private pending: SeatOutputRow[] = [];
  private pendingBytes = 0;
  /** 这一轮已经存了（或上一个进程存了）多少字节。 */
  private storedBytes = 0;
  /** 这一轮的诊断计数（T333）：已存行数、截短过的行数、按帧类型的存储字节；接回的轮从接回起算（countsSinceReattach）。 */
  private lines = 0;
  private compactedLines = 0;
  private byType = new Map<string, number>();
  private countsSinceReattach = false;
  /** 这一轮变成不能重放那一刻已存的字节（本进程里失效的才有）。 */
  private lostStoredBytes: number | null = null;
  private readonly now: () => number;
  /** 下一次落库要先清掉旧的轮内行（轮边界 / 这一轮刚变成不能重放）。 */
  private clearPending = false;
  private turn: JournalTurn | null;
  /** 建账之后记下的宿主事实（`noteSessionFact`），落账时盖在 `init.tag` 之上。 */
  private readonly sessionFacts: Record<string, unknown> = {};
  private timer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private failures = 0;
  private closed = false;

  private constructor(
    private readonly store: SeatJournalStore,
    private readonly child: JournalChild,
    private readonly init: SeatJournalInit,
    from: { out: number; err: number },
    turn: JournalTurn | null,
    storedBytes: number,
  ) {
    this.receivedOut = this.persistedOut = this.lineStart = from.out;
    this.receivedErr = this.persistedErr = from.err;
    this.turn = turn;
    this.storedBytes = storedBytes;
    this.countsSinceReattach = turn !== null;
    this.now = init.now ?? Date.now;
    child.holdAcks();
  }

  /** 新起的会话：开一行账（偏移从 0 起）。 */
  static open(store: SeatJournalStore, child: JournalChild, init: SeatJournalInit): SeatJournal {
    const j = new SeatJournal(store, child, init, { out: 0, err: 0 }, null, 0);
    const now = Date.now();
    store.seatSessionInsert({
      ch: child.ch, machine_id: init.machineId, kind: init.kind, project_id: init.projectId, turn_id: null, turn_off: null,
      started_at: now, seen_out: 0, seen_err: 0, tag: j.tagJson(), updated_at: now,
    });
    return j;
  }

  /** 接回上一个 Studio 的会话：从账上的偏移续记（attach 的 child 从 `seen_*` 起交付；轮内旧行已在 `seat_output` 里）。 */
  static resume(store: SeatJournalStore, child: JournalChild, row: SeatSessionRow, init: SeatJournalInit): SeatJournal {
    const turn = row.turn_id !== null && row.turn_off !== null ? journalTurnOf(row) : null;
    // 存了多少只用于上限：截短过的只会更小，按原始跨度算是保守的
    return new SeatJournal(store, child, init, { out: row.seen_out, err: row.seen_err }, turn, turn ? Math.max(0, row.seen_out - turn.off) : 0);
  }

  /** 在跑的轮（接回时用：轮 id、起点、事实、切段、挂着的卡、能不能重放）。 */
  get currentTurn(): Readonly<JournalTurn> | null {
    return this.turn;
  }

  /**
   * stdout 的一段原始字节（按到达顺序）；`end` = 它在流里的末尾偏移（`chunkEnd` 当场取）。整行进待落队列（轮在跑、还能重放时），
   * 半行留着等换行；偏移断档 ⇒ 这一轮不能重放、对齐重来。
   */
  stdout(chunk: Buffer, end: number | null): void {
    if (this.closed || !chunk.length) return;
    let start = end === null ? this.receivedOut : end - chunk.length;
    if (start > this.receivedOut) {
      log.warn("seat journal: stdout offset gap (the agent lost output); this turn is no longer replayable", { ch: this.child.ch, expected: this.receivedOut, got: start });
      this.unreplayable("offset gap");
      this.midLine = true;
      this.partial = [];
    } else if (start < this.receivedOut) {
      if (start + chunk.length <= this.receivedOut) return; // 已经记过（子进程按偏移剪过，理论上到不了）
      chunk = chunk.subarray(this.receivedOut - start);
      start = this.receivedOut;
    }
    this.receivedOut = start + chunk.length;
    let pos = 0;
    for (;;) {
      const nl = chunk.indexOf(10, pos);
      if (nl < 0) break;
      const lineEnd = start + nl + 1;
      if (this.midLine) {
        this.midLine = false; // 丢了对齐的那一行到此为止：它的尾巴不记
      } else {
        const piece = chunk.subarray(pos, nl + 1);
        if (this.turn?.replayable) this.addLine(this.lineStart, lineEnd - this.lineStart, this.partial.length ? Buffer.concat([...this.partial, piece]) : piece);
      }
      this.partial = [];
      this.lineStart = lineEnd;
      pos = nl + 1;
    }
    if (pos < chunk.length && !this.midLine) this.partial.push(Buffer.from(chunk.subarray(pos)));
    if (this.receivedOut - this.lineStart > PARTIAL_LINE_MAX) {
      // 一条巨行还没完：不能再攥着接入端的缓冲等它（连着时攒满会停读、卡死 CLI）—— 放弃对齐，ack 到已到达的
      log.warn("seat journal: a single stdout line exceeds the partial-line bound; giving up line alignment", { ch: this.child.ch, bytes: this.receivedOut - this.lineStart });
      this.unreplayable("oversized line");
      this.midLine = true;
      this.partial = [];
      this.lineStart = this.receivedOut;
    }
    this.schedule();
  }

  /** stderr 到达到了哪（`end` = 末尾偏移；null ⇒ 按长度推）：只记偏移，不存字节。 */
  stderr(bytes: number, end: number | null = null): void {
    if (this.closed) return;
    this.receivedErr = end ?? this.receivedErr + bytes;
    this.schedule();
  }

  /**
   * 轮起步（user 帧写出之前）：之前的输出按轮间处理落账（偏移 = 最后一个整行末尾），本轮从那里起存行；还没成行的那一截（已到达、
   * 属于本轮第一行）留在半行里，成行时一并存。
   */
  turnStarted(turnId: string): void {
    if (this.closed) return;
    const at = this.now();
    this.turn = {
      id: turnId, off: this.lineStart, facts: this.init.turnFacts?.() ?? {}, splits: [], elicitations: [],
      replayable: !this.midLine, unreplayable: this.midLine ? "offset gap" : null, startedAt: at, unreplayableAt: this.midLine ? at : null,
    };
    this.pending = [];
    this.pendingBytes = 0;
    this.resetCounts();
    this.clearPending = true;
    this.flush();
  }

  /** 轮收尾（result 帧处理完 / 轮被判死）：轮内行丢掉，偏移回到最后一个整行末尾。 */
  turnEnded(): void {
    if (this.closed || !this.turn) return;
    const t = this.turn;
    if (!t.replayable) {
      // T333 ③：这一轮从失效到收尾都没有重启保护 —— 没出事时也要在默认通道留一行「失去保护多久、这一轮出了多少」
      const at = this.now();
      log.info("seat journal: turn ended without restart protection", {
        ch: this.child.ch, turnId: t.id, reason: t.unreplayable,
        ...(t.startedAt !== null ? { turnMs: at - t.startedAt } : {}),
        ...(t.unreplayableAt !== null ? { unreplayableForMs: at - t.unreplayableAt } : {}),
        ...(this.lostStoredBytes !== null ? { storedBytes: this.lostStoredBytes } : {}),
        outputBytes: this.lineStart - t.off,
        ...(this.countsSinceReattach ? { countsSinceReattach: true } : {}),
      });
    }
    this.turn = null;
    this.pending = [];
    this.pendingBytes = 0;
    this.resetCounts();
    this.clearPending = true;
    this.flush();
  }

  /** 回复切段（MINOR 9）：记下解析器此刻的位置（最后一个整行末尾）与新消息 id，当场落账。 */
  noteSplit(replyId: string): void {
    if (this.closed || !this.turn) return;
    this.turn.splits.push({ at: this.lineStart, replyId });
    this.flush();
  }

  /** 宿主确认卡挂上 / 摘下（codex 插件安装 elicitation，MAJOR 6）：当场落账，接回后只重弹还没答的。 */
  noteElicitation(id: number | string, open: boolean): void {
    if (this.closed || !this.turn) return;
    const at = this.turn.elicitations.indexOf(id);
    if (open && at < 0) this.turn.elicitations.push(id);
    else if (!open && at >= 0) this.turn.elicitations.splice(at, 1);
    else return;
    this.flush();
  }

  /**
   * 不随轮变、但建账之后才知道的宿主事实（例：Gemini CLI 在 `session/new` 的回答里报的实际模型）：并进 tag 顶层，当场落账。
   * 值没变 ⇒ 不落。接回时持有方从 `seatTag` 读回、再放进接回那本账的 `tag`。
   */
  noteSessionFact(key: string, value: string | number | boolean | null): void {
    if (this.closed || (this.sessionFacts[key] ?? this.init.tag[key]) === value) return;
    this.sessionFacts[key] = value;
    this.flush();
  }

  /** 立刻落一次账（优雅收摊前：轮间已处理的行别等下一拍，免得下一个 Studio 接回时重放它们）。 */
  flushNow(): void {
    this.flush();
  }

  /** 会话结束（进程退出且句柄收尾）：账销掉。之后的调用全部空转。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    try {
      this.store.seatSessionDelete(this.child.ch);
    } catch (err) {
      log.warn("seat journal delete failed", { ch: this.child.ch, err: err instanceof Error ? err.message : String(err) });
    }
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  private addLine(off: number, span: number, line: Buffer): void {
    const data = compactLine(line);
    const type = frameTypeOf(line);
    if (this.storedBytes + data.length > TURN_STORE_MAX) {
      // T333 ①②：一行读得出是什么撑满的（行数 / 截短行 / 按类型字节前三 / 撑破的这一行）、开轮多久撑满。只有计数与类型名，不带正文。
      const startedAt = this.turn?.startedAt ?? null;
      log.warn("seat journal: turn output exceeds the store cap; this turn is no longer replayable", {
        ch: this.child.ch, turnId: this.turn?.id, capBytes: TURN_STORE_MAX,
        storedBytes: this.storedBytes, lines: this.lines, compactedLines: this.compactedLines,
        lineBytes: line.length, lineStoredBytes: data.length, lineType: type,
        ...(startedAt !== null ? { turnAgeMs: this.now() - startedAt } : {}),
        byType: this.topTypes(3),
        ...(this.countsSinceReattach ? { countsSinceReattach: true } : {}),
      });
      this.unreplayable("store cap");
      return;
    }
    this.storedBytes += data.length;
    this.lines += 1;
    if (data !== line) this.compactedLines += 1;
    const key = this.byType.has(type) || this.byType.size < FRAME_TYPES_MAX ? type : "other";
    this.byType.set(key, (this.byType.get(key) ?? 0) + data.length);
    this.pending.push({ off, span, data: data === line ? Buffer.from(line) : data });
    this.pendingBytes += data.length;
  }

  /** 按存储字节排的前 n 种帧类型（大的在前）。 */
  private topTypes(n: number): Record<string, number> {
    return Object.fromEntries([...this.byType].sort((a, b) => b[1] - a[1]).slice(0, n));
  }

  /** 轮边界：诊断计数清零（新轮在本进程里起，不再是接回的）。 */
  private resetCounts(): void {
    this.storedBytes = 0;
    this.lines = 0;
    this.compactedLines = 0;
    this.byType.clear();
    this.countsSinceReattach = false;
    this.lostStoredBytes = null;
  }

  /** 这一轮不再记行：待落的丢掉，下一次落库清掉已存的（tag 里记 replayable:false，接回时按重启中断收尾）。 */
  private unreplayable(why: string): void {
    if (!this.turn?.replayable) return;
    this.turn.replayable = false;
    this.turn.unreplayable = why;
    this.turn.unreplayableAt = this.now();
    this.lostStoredBytes = this.storedBytes;
    this.pending = [];
    this.pendingBytes = 0;
    this.clearPending = true;
  }

  private schedule(): void {
    if (this.closed || this.retryTimer) return; // 退避中：只等重试那一拍，不在这里再撞一次库
    if (this.pendingBytes >= JOURNAL_FLUSH_BYTES) return this.flush();
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, JOURNAL_FLUSH_MS);
    this.timer.unref();
  }

  /** 落一次账，然后 ack 落了库的那部分。失败 ⇒ 只排退避重试，绝不在这里重入（MAJOR 4）。 */
  private flush(): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const append = this.pending;
    const cp: SeatCheckpoint = {
      seenOut: this.lineStart,
      seenErr: this.receivedErr,
      turnId: this.turn?.id ?? null,
      turnOff: this.turn?.off ?? null,
      tag: this.tagJson(),
      append,
      clearOutput: this.clearPending,
    };
    try {
      this.store.seatSessionCheckpoint(this.child.ch, cp, Date.now());
    } catch (err) {
      this.failed(err);
      return;
    }
    if (this.failures > 0) log.info("seat journal checkpoint recovered", { ch: this.child.ch, failures: this.failures });
    this.failures = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pending = [];
    this.pendingBytes = 0;
    if (cp.clearOutput) this.clearPending = false;
    this.persistedOut = cp.seenOut;
    this.persistedErr = cp.seenErr;
    this.child.ackTo({ "1": this.persistedOut, "2": this.persistedErr });
  }

  private failed(err: unknown): void {
    this.failures++;
    const message = err instanceof Error ? err.message : String(err);
    // 落不了库就不 ack：接入端替我们多攒着（有界，攒满它会停读），退避后再试
    if (this.failures === 1) log.warn("seat journal checkpoint failed; holding acks and retrying with backoff", { ch: this.child.ch, err: message });
    if (this.failures === JOURNAL_MAX_FAILURES && this.turn?.replayable) {
      log.error("seat journal keeps failing; this turn is no longer journaled (a Studio restart will end it instead of replaying it)", { ch: this.child.ch, turnId: this.turn.id, failures: this.failures, err: message });
      this.unreplayable("checkpoint failures");
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush();
    }, Math.min(JOURNAL_RETRY_MAX_MS, JOURNAL_RETRY_MIN_MS * 2 ** Math.min(this.failures - 1, 10)));
    this.retryTimer.unref();
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
  }

  private tagJson(): string {
    const t = this.turn;
    return JSON.stringify({
      ...this.init.tag,
      ...this.sessionFacts,
      ...(t
        ? {
            turn: {
              ...t.facts, splits: t.splits, elicitations: t.elicitations, replayable: t.replayable,
              ...(t.unreplayable ? { unreplayable: t.unreplayable } : {}),
              ...(t.startedAt !== null ? { startedAt: t.startedAt } : {}),
              ...(t.unreplayableAt !== null ? { unreplayableAt: t.unreplayableAt } : {}),
            },
          }
        : {}),
    });
  }
}

function parseTag(raw: string): Record<string, unknown> {
  try {
    return objectOr(JSON.parse(raw));
  } catch {
    return {};
  }
}

function objectOr(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** 账上的宿主事实（接回时读）。 */
export function seatTag(row: SeatSessionRow): Record<string, unknown> {
  return parseTag(row.tag);
}

/** 账上在跑的那一轮（没有 ⇒ null）：事实原样，切段 / 挂着的卡逐条验过（账是自己写的，但坏行不许把接回带歪）。 */
export function journalTurnOf(row: SeatSessionRow): JournalTurn | null {
  if (row.turn_id === null || row.turn_off === null) return null;
  const raw = objectOr(seatTag(row)["turn"]);
  const { splits, elicitations, replayable, unreplayable, startedAt, unreplayableAt, ...facts } = raw;
  return {
    id: row.turn_id,
    off: row.turn_off,
    facts,
    splits: (Array.isArray(splits) ? splits : []).filter((x): x is TurnSplit => !!x && typeof (x as TurnSplit).at === "number" && typeof (x as TurnSplit).replyId === "string").sort((a, b) => a.at - b.at),
    elicitations: (Array.isArray(elicitations) ? elicitations : []).filter((x): x is number | string => typeof x === "number" || typeof x === "string"),
    replayable: replayable !== false,
    unreplayable: typeof unreplayable === "string" ? unreplayable : null,
    startedAt: typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : null,
    unreplayableAt: typeof unreplayableAt === "number" && Number.isFinite(unreplayableAt) ? unreplayableAt : null,
  };
}
