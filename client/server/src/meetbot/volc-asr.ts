/**
 * Teams 参会（T351 B 部分 §B4 / §B10）：火山流式识别 2.0 的客户端。
 *
 * 用的是「一句话识别」接口 `bigmodel_nostream`：自动语种（`enable_auto_lang`）只在它上面。2026-11-16 实测过：
 * 一条连接、一条连续的音频、英中日三句话，服务自己断句，每句单独返回，语种在 `utterances[].additions.language`。
 *
 * 线上的格式（二进制帧）：
 *   4 字节头：`0x11`、`(消息类型 << 4) | 标志`、`(序列化 << 4) | 压缩`、`0x00`；然后 4 字节大端的长度；然后正文（gzip）。
 *   客户端：类型 0x1 = 完整请求（JSON 参数，只发一次），类型 0x2 = 音频（标志 0x2 = 最后一包）。
 *   服务端：类型 0x9 = 结果（标志位 0x1 ⇒ 正文前有 4 字节序号），类型 0xF = 错误（4 字节码 + 4 字节长度 + 文字）。
 *
 * 这个类做的事：
 *   - 收 16 kHz 单声道 16 位 PCM，攒成 200 毫秒一包发出去。
 *   - 把 `definite` 的句子一句一句交给 `onSentence`，带语种和它在会议里的起止时刻。
 *   - 连接断了自动重连。重连后把「最后一句定稿之后」发过的音频补发一遍（最多 15 秒），正在识别的那句话不丢。
 *   - 连接的最长时长文档没有写。所以每 `rotateMs`（缺省 10 分钟）在两句话之间主动换一条连接。
 *
 * 静音时也照常发音频：接口靠句尾的静音来断句（`end_window_size`），掐掉静音会让最后一句出不来。
 * 费用按音频时长算，记到会议额度。
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { createLogger } from "../log.js";

const log = createLogger("meetbot-asr");

export const VOLC_ASR_URL = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";
export const VOLC_ASR_RESOURCE = "volc.seedasr.sauc.duration";
/** 16 kHz、16 位、单声道：每毫秒 32 字节。 */
export const ASR_BYTES_PER_MS = 32;
const PACKET_MS = 200;
const PACKET_BYTES = PACKET_MS * ASR_BYTES_PER_MS;
/** 重连后最多补发多久的音频。 */
const RESEND_MAX_MS = 15_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 8_000;

export interface AsrSentence {
  text: string;
  /** `en-US` / `zh-CN` / `ja-JP` …；接口没给 ⇒ null。 */
  lang: string | null;
  /** 这句话在会议音频里的起止（毫秒，从第一包音频算起）。 */
  startMs: number;
  endMs: number;
}

export type AsrState = "connecting" | "open" | "reconnecting" | "closed";

/** `ws` 包的那几个口（冒烟里换成假的）。 */
export interface AsrSocket {
  send(data: Buffer): void;
  close(): void;
  on(event: "open", cb: () => void): void;
  on(event: "message", cb: (data: Buffer) => void): void;
  on(event: "close", cb: (code: number, reason: Buffer) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  on(event: "unexpected-response", cb: (req: unknown, res: { statusCode?: number }) => void): void;
}

export interface VolcAsrOptions {
  apiKey: string;
  onSentence: (s: AsrSentence) => void;
  onState?: (s: AsrState, detail?: string) => void;
  /** 开一条连接。缺省用 `ws`。 */
  connect: (url: string, headers: Record<string, string>) => AsrSocket;
  rotateMs?: number;
  url?: string;
  now?: () => number;
}

/** 组一帧。`type` = 消息类型，`flags` = 标志，`json` = 正文是不是 JSON。正文一律 gzip。 */
export function asrFrame(type: number, flags: number, json: boolean, payload: Buffer): Buffer {
  const body = gzipSync(payload);
  const head = Buffer.from([0x11, (type << 4) | flags, ((json ? 1 : 0) << 4) | 1, 0]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([head, size, body]);
}

export type AsrServerFrame =
  | { kind: "result"; last: boolean; body: unknown }
  | { kind: "error"; code: number; message: string }
  | { kind: "other" };

/** 解服务端的一帧。解不了的归 `other`（不抛：一帧坏了不该断掉整场记录）。 */
export function parseAsrFrame(data: Buffer): AsrServerFrame {
  try {
    if (data.length < 4) return { kind: "other" };
    const headerBytes = (data[0]! & 0x0f) * 4;
    const type = data[1]! >> 4;
    const flags = data[1]! & 0x0f;
    const gz = (data[2]! & 0x0f) === 1;
    let p = data.subarray(headerBytes);
    if (type === 0x0f) {
      const code = p.readUInt32BE(0);
      const n = p.readUInt32BE(4);
      let m = p.subarray(8, 8 + n);
      if (gz) {
        try {
          m = gunzipSync(m);
        } catch {
          /* 错误正文没压缩：按原文 */
        }
      }
      return { kind: "error", code, message: m.toString("utf-8").slice(0, 400) };
    }
    if (type !== 0x09) return { kind: "other" };
    if (flags & 0x01) p = p.subarray(4);
    const n = p.readUInt32BE(0);
    let body = p.subarray(4, 4 + n);
    if (gz) body = gunzipSync(body);
    return { kind: "result", last: (flags & 0x02) !== 0, body: JSON.parse(body.toString("utf-8")) };
  } catch {
    return { kind: "other" };
  }
}

interface RawUtterance {
  text: string;
  startMs: number;
  endMs: number;
  lang: string | null;
}

/** 从一条结果里取出定稿的句子（`definite`）。字段不对的跳过。 */
export function definiteUtterances(body: unknown): RawUtterance[] {
  const result = (body as { result?: { utterances?: unknown } } | null)?.result;
  const list = Array.isArray(result?.utterances) ? result.utterances : [];
  const out: RawUtterance[] = [];
  for (const u of list as Array<Record<string, unknown>>) {
    if (!u || u["definite"] !== true) continue;
    const text = typeof u["text"] === "string" ? u["text"].trim() : "";
    const start = Number(u["start_time"]);
    const end = Number(u["end_time"]);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    const add = u["additions"] as Record<string, unknown> | undefined;
    const lang = typeof add?.["language"] === "string" && add["language"] ? (add["language"] as string) : null;
    out.push({ text, startMs: start, endMs: end, lang });
  }
  return out;
}

interface Conn {
  socket: AsrSocket;
  open: boolean;
  /** 这条连接的第 0 毫秒对应会议音频的第几毫秒。 */
  baseMs: number;
  /** 这条连接上已经发了多少毫秒。 */
  sentMs: number;
  /** 这条连接上已经交出去的最后一句的结束时刻（连接内的毫秒）。 */
  emittedEndMs: number;
  openedAt: number;
  dead: boolean;
}

export class VolcAsrStream {
  private conn: Conn | null = null;
  private stopped = false;
  /** 还没凑满一包的音频。 */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** 已经切好、等着发的包（连接没开时积在这里）。每包记下它在会议音频里的起点。 */
  private queue: Array<{ atMs: number; data: Buffer }> = [];
  /** 发过、但还没有被一句定稿盖住的包（重连时补发）。 */
  private unconfirmed: Array<{ atMs: number; data: Buffer }> = [];
  /** 已经切出去的音频总长（会议音频的毫秒）。 */
  private cutMs = 0;
  /** 会议音频里，最后一句定稿结束在哪里。 */
  private confirmedMs = 0;
  private retryMs = RECONNECT_MIN_MS;
  private retryTimer: NodeJS.Timeout | null = null;
  private state: AsrState = "closed";

  constructor(private readonly opts: VolcAsrOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private setState(s: AsrState, detail?: string): void {
    if (this.state === s) return;
    this.state = s;
    this.opts.onState?.(s, detail);
  }

  start(): void {
    if (this.stopped || this.conn) return;
    this.setState("connecting");
    this.open();
  }

  /** 收一段 16 kHz 单声道 16 位 PCM。 */
  push(pcm: Buffer): void {
    if (this.stopped || pcm.length === 0) return;
    this.pending.push(pcm);
    this.pendingBytes += pcm.length;
    while (this.pendingBytes >= PACKET_BYTES) {
      const all = Buffer.concat(this.pending);
      const packet = all.subarray(0, PACKET_BYTES);
      const rest = all.subarray(PACKET_BYTES);
      this.pending = rest.length ? [rest] : [];
      this.pendingBytes = rest.length;
      this.queue.push({ atMs: this.cutMs, data: Buffer.from(packet) });
      this.cutMs += PACKET_MS;
    }
    // 连接起不来时不无限积：只留最近 60 秒
    while (this.queue.length > 300) this.queue.shift();
    this.flush();
  }

  /** 结束：把剩下的音频发完，告诉服务端这是最后一包，等它把最后一句交回来（最多等 `waitMs`）。 */
  async stop(waitMs = 3000): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const conn = this.conn;
    if (conn?.open && !conn.dead) {
      this.flush();
      const tail = this.pendingBytes > 0 ? Buffer.concat(this.pending) : Buffer.alloc(0);
      try {
        conn.socket.send(asrFrame(0x2, 0x2, false, tail));
      } catch {
        /* 连接刚好断了：下面照常收尾 */
      }
      const end = this.now() + waitMs;
      while (!conn.dead && this.now() < end) await new Promise((r) => setTimeout(r, 50));
    }
    this.closeConn("stopped");
    this.setState("closed");
  }

  private open(): void {
    if (this.stopped) return;
    // 这条连接从「最后一句定稿之后」的音频发起：没确认的先补发，再发新的
    const backlog = this.unconfirmed.filter((p) => p.atMs >= this.cutMs - RESEND_MAX_MS);
    this.queue = [...backlog, ...this.queue];
    this.unconfirmed = [];
    const baseMs = this.queue[0]?.atMs ?? this.cutMs;
    let socket: AsrSocket;
    try {
      socket = this.opts.connect(this.opts.url ?? VOLC_ASR_URL, {
        "X-Api-Key": this.opts.apiKey,
        "X-Api-Resource-Id": VOLC_ASR_RESOURCE,
        "X-Api-Connect-Id": randomUUID(),
        "X-Api-Request-Id": randomUUID(),
      });
    } catch (err) {
      this.scheduleReconnect(`connect threw: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const conn: Conn = { socket, open: false, baseMs, sentMs: 0, emittedEndMs: 0, openedAt: this.now(), dead: false };
    this.conn = conn;
    socket.on("open", () => {
      if (conn.dead) return;
      conn.open = true;
      conn.openedAt = this.now();
      this.retryMs = RECONNECT_MIN_MS;
      const request = {
        user: { uid: "genkiai-meetbot" },
        audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
        request: { model_name: "bigmodel", enable_itn: true, enable_punc: true, show_utterances: true, enable_auto_lang: true, end_window_size: 800 },
      };
      socket.send(asrFrame(0x1, 0x0, true, Buffer.from(JSON.stringify(request))));
      this.setState("open");
      this.flush();
    });
    socket.on("message", (data) => {
      if (conn.dead) return;
      const frame = parseAsrFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
      if (frame.kind === "error") {
        log.warn("asr service error", { code: frame.code, message: frame.message });
        this.dropConn(conn, `service error ${frame.code}`);
        return;
      }
      if (frame.kind !== "result") return;
      let emitted = false;
      for (const u of definiteUtterances(frame.body)) {
        // 一条结果里可能带着之前的句子：只交这条连接上还没交过的
        if (u.endMs <= conn.emittedEndMs) continue;
        conn.emittedEndMs = u.endMs;
        emitted = true;
        const endMs = conn.baseMs + u.endMs;
        this.confirmedMs = Math.max(this.confirmedMs, endMs);
        this.unconfirmed = this.unconfirmed.filter((p) => p.atMs + PACKET_MS > this.confirmedMs);
        try {
          this.opts.onSentence({ text: u.text, lang: u.lang, startMs: conn.baseMs + u.startMs, endMs });
        } catch (err) {
          log.warn("asr sentence handler threw", { err: err instanceof Error ? err.message : String(err) });
        }
      }
      // 刚定稿一句（正在两句话之间）、这条连接用够久了 ⇒ 换一条（连接的最长时长文档没写，不等它自己断）。
      // 这句之后发过的音频（句尾的静音、也许还有下一句的开头）在新连接上补发，所以不丢
      const rotateMs = this.opts.rotateMs ?? 10 * 60_000;
      if (emitted && !this.stopped && this.now() - conn.openedAt >= rotateMs) {
        log.info("asr connection rotated", { ms: this.now() - conn.openedAt });
        this.dropConn(conn, "rotate", true);
      }
    });
    socket.on("unexpected-response", (_req, res) => this.dropConn(conn, `http ${res.statusCode ?? "?"}`));
    socket.on("error", (err) => this.dropConn(conn, `socket error: ${err.message.slice(0, 200)}`));
    socket.on("close", (code) => this.dropConn(conn, `closed ${code}`));
  }

  private flush(): void {
    const conn = this.conn;
    if (!conn || !conn.open || conn.dead) return;
    while (this.queue.length > 0) {
      const p = this.queue.shift()!;
      try {
        conn.socket.send(asrFrame(0x2, 0x0, false, p.data));
      } catch (err) {
        this.queue.unshift(p);
        this.dropConn(conn, `send failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      // 这条连接的时间零点 = 它发出去的第一包（连接没开时队列可能丢过最老的包，不能按开连接那一刻的队首算）
      if (conn.sentMs === 0) conn.baseMs = p.atMs;
      conn.sentMs += PACKET_MS;
      this.unconfirmed.push(p);
    }
    // 没确认的最多留 RESEND_MAX_MS：长时间没有人说话时不无限攒
    const floor = this.cutMs - RESEND_MAX_MS;
    if (this.unconfirmed.length > 0 && this.unconfirmed[0]!.atMs < floor) this.unconfirmed = this.unconfirmed.filter((p) => p.atMs >= floor);
  }

  private closeConn(why: string): void {
    const conn = this.conn;
    if (!conn) return;
    conn.dead = true;
    this.conn = null;
    try {
      conn.socket.close();
    } catch {
      /* 已经关了 */
    }
    log.debug("asr connection closed", { why });
  }

  private dropConn(conn: Conn, why: string, immediate = false): void {
    if (conn.dead) return;
    conn.dead = true;
    if (this.conn === conn) this.conn = null;
    try {
      conn.socket.close();
    } catch {
      /* 已经关了 */
    }
    if (this.stopped) return;
    if (immediate) {
      this.open();
      return;
    }
    this.scheduleReconnect(why);
  }

  private scheduleReconnect(why: string): void {
    if (this.stopped || this.retryTimer) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(RECONNECT_MAX_MS, this.retryMs * 2);
    log.warn("asr connection lost; reconnecting", { why, inMs: wait });
    this.setState("reconnecting", why);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, wait);
    this.retryTimer.unref?.();
  }
}
