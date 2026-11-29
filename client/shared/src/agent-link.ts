/**
 * 接入端协议的**链路层** —— 两端共用的一份：一行一帧、请求表、心跳、关闭时把在途请求全部拒掉。
 * 对下只认 `Wire`（一根能收发行的管子：unix socket / WebSocket 的适配器各在两端自己的包里），
 * 对上只给三件事：`request` / `notify` / `reply`。机制在这里，语义在通道（proc / fs / …）里。
 *
 * 纪律：
 * - 收到的每一行先过 `parseFrame`（形状不对记数丢弃，不断连接 —— 威胁模型 §4）。
 * - 请求超时与链路关闭都以 `LinkError` 拒掉在途请求；关闭码由构造方给（Studio 侧 `EUNREACHABLE`、接入端侧 `ECTRLGONE`）。
 * - 心跳双向：每个间隔（缺省 `HEARTBEAT_MS`，两端各按 `heartbeatMs(env)` 给）发一次 `ping`，任何来帧都算对方活着；连续 `HEARTBEAT_MISSES`
 *   个间隔没有来帧就关 —— 半开的 TCP 靠它发现（发出去不报错不等于对方收到了）。
 */
import { CB_RATE_PER_MACHINE, CB_RATE_PER_SESSION, FRAME_MAX_BYTES, HEARTBEAT_MISSES, HEARTBEAT_MS, parseFrame, requestIdFactory, seatTokenClaimsUnverified, type ChannelId, type ProtocolErrorCode } from "./agent-protocol.js";

/**
 * 字节流 → 行（两端的管子共用这一份：接入端的 unix / ws 适配器、fs 助手的 stdout，Studio 的 unix socket）。只在新到的那段里找换行 ——
 * 16 MiB 的一帧按 64 KiB 分块到，不重扫已看过的前缀。攒着的半行超过 `max`（缺省帧上限）⇒ 丢掉、交给 `onOverflow`（调用方决定记坏帧还是断开），
 * **这一行剩下的也丢到下一个换行为止**：超长行的尾巴不许被当成一帧的开头（从前清空之后从行中间接着切，尾巴里摆好的一帧就混进来了）。
 */
export class LineSplitter {
  private buf = "";
  /** 正在丢一行超长行的剩余部分（到下一个换行为止）。 */
  private skipping = false;
  constructor(private readonly onLine: (line: string) => void, private readonly onOverflow: () => void, private readonly max: number = FRAME_MAX_BYTES) {}

  push(chunk: string): void {
    if (this.skipping) {
      const nl = chunk.indexOf("\n");
      if (nl < 0) return;
      this.skipping = false;
      chunk = chunk.slice(nl + 1);
    }
    let from = this.buf.length;
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n", from)) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      from = 0;
      if (line.length) this.onLine(line);
    }
    if (this.buf.length > this.max) {
      this.buf = "";
      this.skipping = true;
      this.onOverflow();
    }
  }
}

/** UTF-8 字节数（不分配：本模块不碰 node 的 Buffer，web / iOS 也吃它）。 */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export interface Wire {
  /** 发一帧（不带换行；分帧由适配器做）。管子已断时应静默丢弃或抛 —— 链路层两种都当作「已关」处理。 */
  send(line: string): void;
  close(): void;
  onLine(cb: (line: string) => void): void;
  onClose(cb: (reason: string) => void): void;
}

/**
 * 内存里的一对管子（冒烟用）：a 发的行 b 收，反之亦然；任一端 close 两端都收到 onClose。
 * 投递是异步的（微任务），与真管子一样不会在 send 里同步回调。
 */
export function pairWires(): [Wire, Wire] {
  const make = (peer: () => Side): Wire & Side => {
    const side: Wire & Side = {
      lineCb: () => {},
      closeCb: () => {},
      closed: false,
      send(line) {
        if (side.closed) throw new Error("wire closed");
        const p = peer();
        queueMicrotask(() => {
          if (!p.closed) p.lineCb(line);
        });
      },
      close() {
        if (side.closed) return;
        side.closed = true;
        const p = peer();
        queueMicrotask(() => {
          side.closeCb("closed");
          if (!p.closed) {
            p.closed = true;
            p.closeCb("peer closed");
          }
        });
      },
      onLine(cb) {
        side.lineCb = cb;
      },
      onClose(cb) {
        side.closeCb = cb;
      },
    };
    return side;
  };
  interface Side { lineCb: (l: string) => void; closeCb: (r: string) => void; closed: boolean }
  // eslint-disable-next-line prefer-const
  let a: Wire & Side, b: Wire & Side;
  a = make(() => b);
  b = make(() => a);
  return [a, b];
}

export class LinkError extends Error {
  constructor(public readonly code: ProtocolErrorCode | string, message: string) {
    super(message);
    this.name = "LinkError";
  }
}

export interface LinkHandlers {
  /** 请求帧：处理方**必须**用 `link.reply(id, …)` 或 `link.fail(id, …)` 回一次。 */
  request(t: string, id: string, frame: Record<string, unknown>): void;
  notify(t: string, frame: Record<string, unknown>): void;
  close(reason: string): void;
  /** 形状不对的行：只记数 / 打日志，链路不动。 */
  badFrame(error: string): void;
}

export interface LinkOptions {
  /** 请求 id 前缀：Studio `s`、接入端 `a`。 */
  side: "s" | "a";
  /** 链路关闭时在途请求的拒绝码。 */
  closedCode: ProtocolErrorCode;
  requestTimeoutMs?: number;
  /** 心跳间隔（ms，缺省 HEARTBEAT_MS）；`false` = 关掉心跳（只给冒烟用）。 */
  heartbeat?: number | false;
}

interface Pending {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: LinkError) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/** 一帧 → 一行；序列化不了（串长超过引擎上限）或超过帧上限（UTF-8 字节）⇒ null。短串不逐字量：每个 UTF-16 单元至多 3 字节。 */
function encodeFrame(frame: Record<string, unknown>): string | null {
  let line: string;
  try {
    line = JSON.stringify(frame);
  } catch {
    return null;
  }
  if (line.length * 3 <= FRAME_MAX_BYTES) return line;
  return line.length <= FRAME_MAX_BYTES && utf8Length(line) <= FRAME_MAX_BYTES ? line : null;
}

export class FrameLink {
  private readonly pending = new Map<string, Pending>();
  private readonly nextId: () => string;
  private hb: ReturnType<typeof setInterval> | null = null;
  private quietIntervals = 0;
  private closed = false;
  private closeReason = "";

  constructor(private readonly wire: Wire, private readonly handlers: LinkHandlers, private readonly opts: LinkOptions) {
    this.nextId = requestIdFactory(opts.side);
    wire.onLine((line) => this.onLine(line));
    wire.onClose((reason) => this.finish(reason));
    if (opts.heartbeat !== false) {
      this.hb = setInterval(() => this.tick(), opts.heartbeat ?? HEARTBEAT_MS);
      // 不让心跳定时器单独把进程拖住（node）；浏览器 / 无 unref 的环境忽略
      (this.hb as { unref?: () => void }).unref?.();
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request(t: string, payload: Record<string, unknown> = {}, timeoutMs = this.opts.requestTimeoutMs ?? 30_000): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new LinkError(this.opts.closedCode, `link closed: ${this.closeReason}`));
    const id = this.nextId();
    const line = encodeFrame({ ...payload, t, id });
    if (line === null) return Promise.reject(new LinkError("E2BIG", `${t} exceeds the ${FRAME_MAX_BYTES}-byte frame limit`));
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new LinkError("ETIMEDOUT", `${t} (${id}) got no reply within ${timeoutMs}ms`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      if (!this.send(line)) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new LinkError(this.opts.closedCode, `link closed: ${this.closeReason}`));
      }
    });
  }

  /** 超过帧上限的通知不发（返回 false，与「链路已关」同一个结果）：发的一端本该按种类切块（proc.out / tunnel.data），这里只是最后一道。 */
  notify(t: string, payload: Record<string, unknown> = {}): boolean {
    const line = encodeFrame({ ...payload, t });
    return line !== null && this.send(line);
  }

  /**
   * 回执超过帧上限 ⇒ 换成一帧 `E2BIG` 失败回执（两个方向同一处）：过 ws 的超大帧会被对端的 maxPayload 连同整条链路一起关掉，
   * 而 PROTOCOL §2 的纪律是「丢这一帧、不断链路」—— 请求方拿到的是一个说得清的错误，不是整台机器掉线。
   */
  reply(id: string, payload: Record<string, unknown> = {}): boolean {
    const line = encodeFrame({ ...payload, re: id, ok: true });
    return line === null ? this.fail(id, "E2BIG", `reply to ${id} exceeds the ${FRAME_MAX_BYTES}-byte frame limit`) : this.send(line);
  }

  fail(id: string, code: string, message: string): boolean {
    const line = encodeFrame({ re: id, ok: false, code, message });
    return this.send(line ?? JSON.stringify({ re: id, ok: false, code, message: message.slice(0, 4096) }));
  }

  close(reason: string): void {
    if (this.closed) return;
    this.finish(reason);
    try {
      this.wire.close();
    } catch {
      /* 管子已断 */
    }
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  private send(line: string): boolean {
    if (this.closed) return false;
    try {
      this.wire.send(line);
      return true;
    } catch (err) {
      this.finish(`send failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private onLine(line: string): void {
    if (this.closed) return;
    this.quietIntervals = 0;
    const parsed = parseFrame(line);
    if ("error" in parsed) {
      this.handlers.badFrame(parsed.error);
      return;
    }
    const f = parsed.frame;
    if (f.kind === "reply") {
      const p = this.pending.get(f.re);
      if (!p) {
        this.handlers.badFrame(`reply to unknown request ${f.re}`);
        return;
      }
      this.pending.delete(f.re);
      if (p.timer) clearTimeout(p.timer);
      if (f.ok) p.resolve(f.frame);
      else p.reject(new LinkError(String(f.frame["code"]), String(f.frame["message"])));
      return;
    }
    if (f.t === "ping") {
      this.notify("pong");
      return;
    }
    if (f.t === "pong") return;
    if (f.kind === "request") this.handlers.request(f.t, f.id, f.frame);
    else this.handlers.notify(f.t, f.frame);
  }

  private tick(): void {
    if (this.closed) return;
    if (this.quietIntervals >= HEARTBEAT_MISSES) {
      this.close(`heartbeat: no frame for ${HEARTBEAT_MISSES} intervals`);
      return;
    }
    this.quietIntervals++;
    this.notify("ping");
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    const err = new LinkError(this.opts.closedCode, `link closed: ${reason}`);
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.handlers.close(reason);
  }
}

// ─── cb 回调的限速（2-5）──────────────────────────────────────────────────

/**
 * 令牌桶：按键分桶，容量 `burst`（缺省 = 每秒速率），按时间连续回填。回满了的桶与不存在的桶等价：表大了就扫掉。键由调用方保证有界（见 `cbSessionOf`）。
 * 用处两个：cb 回调的两级限速（下面）与远程入口上对端证明的两级桶（server `agent-client/server.ts`：每个对端地址一个 + 全局一个）。
 */
export class RateBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly rate: number,
    private readonly burst: number = rate,
  ) {}

  /** 只看不扣：两级限速都放行才一起扣，免得一级拒了另一级白扣一个。 */
  peek(key: string, now: number): boolean {
    return this.level(key, now) >= 1;
  }

  take(key: string, now: number): void {
    this.buckets.set(key, { tokens: this.level(key, now) - 1, at: now });
    if (this.buckets.size > 1024) this.prune(now);
  }

  private level(key: string, now: number): number {
    const b = this.buckets.get(key);
    if (!b) return this.burst;
    return Math.min(this.burst, b.tokens + ((now - b.at) * this.rate) / 1000);
  }

  private prune(now: number): void {
    for (const [k] of this.buckets) if (this.level(k, now) >= this.burst) this.buckets.delete(k);
  }
}

/**
 * 一个 cb 请求算哪个会话（2-5 review，两端同一条判据）：请求头里那枚席位会话 token 合形状（≤ `SEAT_TOKEN_MAX_BYTES`、`seatTokenClaimsUnverified`
 * 读得出）**且**它声明的会话在这一端是活的（`live`：接入端 = 本机会话表，Studio = 会话 token 的活表）⇒ 那个 `ch`；其余（没带、超长、畸形、
 * 声明的会话不在跑）⇒ null。用处两个：cb 限速的会话桶（null = 共用一个桶），接入端给 `cb.request.ch` 填的提示（S14：Studio 不据它授权）。
 * 键因此只可能是一个活会话的通道 id —— 个数有活会话数封顶、每个有界长；token 原串从不当键（从前按整串分桶：一枚 16 MiB 的 token 在表里留
 * 16 MiB，换一枚垃圾 token 就是一个新桶 —— C12 / S5 / S15）。
 */
export function cbSessionOf(token: string | null, live: (ch: ChannelId) => boolean): ChannelId | null {
  const ch = seatTokenClaimsUnverified(token)?.ch ?? null;
  return ch !== null && live(ch) ? ch : null;
}

/**
 * cb 回调的两级限速（PROTOCOL §4.3：每台机器每秒 CB_RATE_PER_MACHINE 个、每个会话每秒 CB_RATE_PER_SESSION 个，超了 `ELIMIT`）。两端各守一遍、
 * 判据只有这一份：接入端的本地端点（席位 → 接入端，S15）与 Studio 的 cb 桥（接入端 → Studio：接入端归租户、改得掉自己那一道，S5）。
 * 会话按 `cbSessionOf` 分桶，`live` 是这一端认的活会话（构造方给）。一个实例管一台机器（Studio 侧按机器留一个、跨链路存活：重连不重置）。
 */
export class CbRateLimiter {
  private readonly machine = new RateBuckets(CB_RATE_PER_MACHINE);
  private readonly session = new RateBuckets(CB_RATE_PER_SESSION);

  constructor(private readonly live: (ch: ChannelId) => boolean) {}

  /** 放行 ⇒ null（两级各扣一个）；超了 ⇒ 超的是哪一级（都不扣）。 */
  admit(token: string | null, now: number = Date.now()): "machine" | "session" | null {
    const key = cbSessionOf(token, this.live) ?? "";
    if (!this.machine.peek("", now)) return "machine";
    if (!this.session.peek(key, now)) return "session";
    this.machine.take("", now);
    this.session.take(key, now);
    return null;
  }
}
