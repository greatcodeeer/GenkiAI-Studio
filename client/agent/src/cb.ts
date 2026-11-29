/**
 * `cb` 通道（协议 §4.3）：席位侧工具（MCP server、`genkiai-*`）只认 `GENKIAI_INTERNAL_ASK_URL`，它指向这里 ——
 * 接入端在工作机本地的一个 unix socket HTTP 端点。每个 HTTP 请求原样搬成一帧 `cb.request`，Studio 的 `cb.response`
 * 原样变回 HTTP 响应。
 *
 * - 认证不在这里：Studio 只认请求头里的会话 token（S14）。`ch` 只是诊断提示：token 里声明的会话、且本机真有这个在跑的会话才填，
 *   否则 null（接入端没有 key、验不了签 —— 2-1）。
 * - 长轮询（询问卡）就是一个久不回复的 `cb.request`：请求不设超时。
 * - 断线期间攒住（未发的、发了没回的都算），重连后在新链路上当新请求发出去；攒着超过 D16 窗口 ⇒ 503 `ECTRLGONE`。Studio 那头
 *   同一个窗口按机器计时（agent-client/boot.ts），到点把经这台机器挂着的询问卡按「工作机失去控制面」撤回 —— 这里什么也不用告诉它（2-3）。
 *   攒着的有顶（5-2 review，账本只在 `hold` / `unhold` 一处）：条数 ≤ HELD_MAX、正文字节 ≤ D16 字节上限（`disconnectBufferBytes`，与 proc 的会话缓冲
 *   同一个数、同一处读法；回调按机器记）。再攒就超 ⇒ 这一条当场 503 `ECTRLGONE`（发出去过的另记一条 `cb.cancel`，Studio 那头掐掉那次处理）。
 * - 每个 HTTP 请求到达时生成一枚 `key`，重发原样带上（新链路上 `id` 从头编，去重只能靠它）：Studio 据此不把同一个请求跑两遍。
 * - 速率（S15）：每机 CB_RATE_PER_MACHINE/s、每个会话 CB_RATE_PER_SESSION/s ⇒ 429 `ELIMIT`（会话 = `cbSessionOf`：token 声明、且本机真在跑的那个；
 *   其余共用一个桶）；正文上限 8 MiB ⇒ 413。
 * - 席位那头先断了、请求又**发给过** Studio ⇒ 通知一帧 `cb.cancel {key}`（Studio 掐掉还在跑的处理：询问卡据此撤回）；链路断着就攒着，
 *   下一条链路先发它、再补发攒着的请求。只断链路不发（席位的连接还在这里，请求照攒照重发 —— 「链路抖动」不等于「席位退出」）。
 * - 日志只记方法、不带查询串的路径与数量：请求头的值、正文永远不进日志（C10）。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { CbRateLimiter, cbSessionOf, LinkError, type FrameLink } from "@genkiai-studio/shared/agent-link";
import { CB_BODY_MAX_BYTES, CB_HEADERS_MAX, CB_SOCKET_NAME, cbHeaderAllowed, disconnectBufferBytes, disconnectWindowMs, SEAT_TOKEN_HEADER, SOCKET_PATH_MAX, type ChannelId } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import { createLogger, type Logger } from "./log.js";

export { CB_SOCKET_NAME };
/** 链路断着时攒着的 `cb.cancel` 上限（每条对应一个已放弃的请求；超了丢最老的 —— Studio 那头最坏是那张卡等孤儿回收）。 */
const CANCELS_MAX = 1024;
/** 链路断着时攒着的请求条数上限（每条攥着席位的一条 HTTP 连接与它的正文）。 */
const HELD_MAX = 1024;
/** 不跟着响应搬的逐跳头：长度由这里按实际正文重算，连接管理归本地这一跳。 */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "trailer", "proxy-authenticate", "proxy-authorization"]);

export interface CbChannelOptions {
  /** 缺省 `<config.dir>/internal.sock`。 */
  socketPath?: string;
  /** 4-4 · 上一个本体交出的攒着的请求与待发的 cancel（`CbChannel.handOver()`，同一个进程）：新链路一起来就发它们。 */
  handover?: CbHandover;
  /** 断线攒住的窗口；缺省 `disconnectWindowMs(process.env)`（D16，与 proc 的会话收尾、Studio 的询问卡撤回同一份读法）。 */
  windowMs?: number;
  /** 攒着的正文字节上限；缺省 `disconnectBufferBytes(process.env)`（D16，与 proc 的会话缓冲同一份读法）。 */
  heldMaxBytes?: number;
  bodyMaxBytes?: number;
  log?: Logger;
}

/**
 * 4-4 · 换本体时交接的：攒着的请求（它们的 HTTP 响应对象属于 `server` 上没断的连接）+ 待发的 cancel + **还在监听的端点本身**（同一个进程里的
 * 对象句柄）：新本体接着在它上面收请求，换本体期间席位连 `GENKIAI_INTERNAL_ASK_URL` 一刻都不会 ECONNREFUSED（关掉再重新 bind 之间的空档，unix socket
 * 没有 SO_REUSEADDR 可救）。更老的本体不认 `server` ⇒ 它照旧删掉 socket 文件重新监听（这个 server 留在被 unlink 的 inode 上、随进程走，没人再连得上它）。
 */
export interface CbHandover {
  calls: CbCall[];
  cancels: string[];
  server?: Server;
}

export interface CbCall {
  seq: number;
  /** 整个生命期里只有这一份：重发就是把它原样再发一次，`key` 自然不变。 */
  payload: { key: string; ch: ChannelId | null; method: string; path: string; headers: Record<string, string>; body: string | null };
  res: ServerResponse;
  /** 已写出响应，或席位那头先断了：之后到的回执一律丢弃。 */
  done: boolean;
  /** 在某条链路上发出去过（Studio 那头可能正在处理）：席位先断时要通知 Studio 掐掉（`cb.cancel`）。 */
  sent: boolean;
  /** 攒着时的到期计时器（发出去就清掉）。 */
  timer: NodeJS.Timeout | null;
  /** 席位那头断开时要调的（绑在收下它的那个实例上：换本体时新本体重绑，旧本体的实例不再管它 —— 5-2 review）。 */
  onClose?: () => void;
}

export class CbChannel implements Channel {
  readonly prefix = "cb";
  readonly capabilities = ["cb.request"] as const;
  /** proc 通道把它作为 `GENKIAI_INTERNAL_ASK_URL` 注入席位（`internal-url.mjs` 认 `unix:<绝对路径>`）。 */
  readonly url: string;
  readonly socketPath: string;
  private readonly windowMs: number;
  private readonly heldMax: number;
  private readonly bodyMax: number;
  private readonly log: Logger;
  /** 本机在跑的会话（proc 通道给，`useSessions`）：没接上 ⇒ 一个都不算活（`ch` 提示一律 null、限速全落共用桶）。 */
  private isLiveSession: ((ch: string) => boolean) | null = null;
  private readonly live = (ch: ChannelId): boolean => this.isLiveSession?.(ch) === true;
  /** 两级限速（判据在共享包，Studio 的 cb 桥用同一份再守一遍）：会话按 `cbSessionOf(token, 本机会话表)` 分桶。 */
  private readonly rate = new CbRateLimiter(this.live);
  private server: Server | null = null;
  /** 端点上的请求处理（交接时从旧本体的 server 上卸下、装到新本体的）。 */
  private readonly onRequest = (req: IncomingMessage, res: ServerResponse): void => this.onHttp(req, res);
  private link: FrameLink | null = null;
  /** 攒着的请求（链路不在时到的 + 发了没回链路就断了的）。 */
  private held: CbCall[] = [];
  /** 攒着的请求的正文字节（账本：只在 hold / unhold 里动）。 */
  private heldBytes = 0;
  /** 链路断着时放弃的、发出去过的请求的 key：下一条链路一上来先发 `cb.cancel`。 */
  private cancels = new Set<string>();
  private seq = 0;

  constructor(private readonly config: { dir: string }, opts: CbChannelOptions = {}) {
    this.socketPath = opts.socketPath ?? join(config.dir, CB_SOCKET_NAME);
    if (this.socketPath.length > SOCKET_PATH_MAX) throw new Error(`callback socket path is ${this.socketPath.length} characters (limit ${SOCKET_PATH_MAX}): ${this.socketPath} — use a shorter GENKIAI_AGENT_DIR`);
    this.url = `unix:${this.socketPath}`;
    this.windowMs = opts.windowMs ?? disconnectWindowMs(process.env);
    this.heldMax = opts.heldMaxBytes ?? disconnectBufferBytes(process.env);
    this.bodyMax = opts.bodyMaxBytes ?? CB_BODY_MAX_BYTES;
    this.log = opts.log ?? createLogger("cb");
    // 4-4 · 上一个本体交出的：攒着的请求重新布上到期计时器（它们的窗口从这一刻算：交接不算断线）、席位断开的监听重绑到这个实例；cancel 等新链路
    for (const call of opts.handover?.calls ?? []) {
      this.seq = Math.max(this.seq, call.seq);
      this.watchSeat(call);
      this.hold(call);
    }
    for (const key of opts.handover?.cancels ?? []) this.cancels.add(key);
    // 交接来的端点：接着在它上面收（同一拍：旧本体刚卸下自己的处理）；`start()` 见它已在就不再监听
    if (opts.handover?.server) {
      this.server = opts.handover.server;
      this.server.on("request", this.onRequest);
    }
  }

  /**
   * 4-4 · 交给新本体：端点**不关**（监听照旧、连接照旧 —— 攒着的请求的响应还要从它们写回去），只把自己的请求处理卸下，连同攒着的请求、
   * 待发的 cancel 一起交出去。之后这个实例什么也不再收。链路早已收掉（在途的请求都已回到 `held` 里）。
   */
  handOver(): CbHandover {
    const server = this.server;
    this.server = null;
    server?.off("request", this.onRequest);
    const calls = [...this.held];
    for (const call of calls) this.unhold(call);
    const cancels = [...this.cancels];
    this.cancels.clear();
    this.log.info("cb endpoint handed over to the new agent bundle", { held: calls.length, cancels: cancels.length, listening: !!server });
    return { calls, cancels, ...(server ? { server } : {}) };
  }

  /**
   * 起端点：目录 0711（单元用户能穿过去连 socket，但列不了目录、读不到 machine.json）、socket 0666；
   * 上次没收干净的 socket 文件先删（只删 socket —— 同名的别的东西不替人删，直接报错）。交接来的端点已在监听 ⇒ 什么都不做。
   */
  async start(): Promise<void> {
    if (this.server) return;
    mkdirSync(this.config.dir, { recursive: true, mode: 0o711 });
    chmodSync(this.config.dir, 0o711);
    removeStaleSocket(this.socketPath);
    const server = createServer(this.onRequest);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(this.socketPath, 0o666);
    this.server = server;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const call of [...this.held]) this.finish(call, 503, { error: "ECTRLGONE" });
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** 2-1 · 接上 proc 通道的会话表（main.ts：cb 先起、proc 后起，所以事后接）。 */
  useSessions(isLive: (ch: string) => boolean): void {
    this.isLiveSession = isLive;
  }

  linkUp(link: FrameLink): void {
    this.link = link;
    // 先撤、再补：Studio 那头在跑的处理先掐掉（它们挂在按机器的去重表上，跨链路还活着）
    const cancels = [...this.cancels];
    this.cancels.clear();
    for (const key of cancels) this.cancel(key);
    const queue = [...this.held].sort((a, b) => a.seq - b.seq);
    for (const call of queue) {
      this.unhold(call);
      this.send(call, link);
    }
  }

  linkDown(): void {
    // 在途的由 FrameLink 以 ECTRLGONE 拒掉，回到 send 的失败分支里重新攒住
    this.link = null;
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  private onHttp(req: IncomingMessage, res: ServerResponse): void {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    this.log.debug("cb http", { method, path: path.split("?")[0] });
    if (!path.startsWith("/")) return json(res, 400, { error: "EINVAL" });
    const token = headerValue(req.headers[SEAT_TOKEN_HEADER]);
    const headers = pickHeaders(req);
    if (!headers) return drainThen(req, () => json(res, 400, { error: "EINVAL", message: `more than ${CB_HEADERS_MAX} forwardable headers` }));
    const over = this.rate.admit(token);
    if (over) {
      this.log.warn("cb rate limited", { method, path: path.split("?")[0], scope: over });
      return drainThen(req, () => json(res, 429, { error: "ELIMIT" }));
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > this.bodyMax) return drainThen(req, () => json(res, 413, { error: "ELIMIT" }), true);
    readBody(req, this.bodyMax).then(
      (body) => {
        if (body === null) return json(res, 413, { error: "ELIMIT" }, true);
        const call: CbCall = {
          seq: ++this.seq,
          // ch 提示与限速的会话桶是同一个判据（cbSessionOf）：只按形状读、验签只在 Studio，Studio 不据它授权（S14）
          payload: { key: randomBytes(12).toString("hex"), ch: cbSessionOf(token, this.live), method, path, headers, body: body.length ? body.toString("base64") : null },
          res,
          done: false,
          sent: false,
          timer: null,
        };
        this.watchSeat(call);
        if (this.link && !this.link.isClosed) this.send(call, this.link);
        else this.hold(call);
      },
      () => res.destroy(),
    );
  }

  private send(call: CbCall, link: FrameLink): void {
    if (call.done) return;
    call.sent = true;
    link.request("cb.request", call.payload, 0).then(
      (reply) => this.respond(call, reply),
      (err: unknown) => {
        if (call.done) return;
        // 链路关了（断线 / 发送失败）⇒ 攒着等下一条链路；否则是 Studio 明确回了失败
        if (link.isClosed) return this.hold(call);
        const code = err instanceof LinkError ? err.code : "EIO";
        this.finish(call, code === "ELIMIT" ? 429 : 502, { error: code });
      },
    );
  }

  /** 席位那头断开 ⇒ 这个实例的 `abandon`（先摘掉上一个实例绑的：换本体之后旧实例的链路早已收掉，它发不出 cancel）。 */
  private watchSeat(call: CbCall): void {
    if (call.onClose) call.res.off("close", call.onClose);
    call.onClose = () => this.abandon(call);
    call.res.on("close", call.onClose);
  }

  /** 攒住等下一条链路（账本在这里记）；再攒就超顶 ⇒ 当场 503 ECTRLGONE（发出去过的记一条 cancel）。 */
  private hold(call: CbCall): void {
    if (call.done) return;
    if (this.link && !this.link.isClosed) return this.send(call, this.link);
    const bytes = callBytes(call);
    if (this.held.length >= HELD_MAX || this.heldBytes + bytes > this.heldMax) {
      this.log.warn("cb request refused: the callbacks held while the control plane is unreachable are at their limit", { method: call.payload.method, path: call.payload.path.split("?")[0], held: this.held.length, heldBytes: this.heldBytes, maxBytes: this.heldMax });
      if (call.sent) this.cancel(call.payload.key);
      return this.finish(call, 503, { error: "ECTRLGONE" });
    }
    this.held.push(call);
    this.heldBytes += bytes;
    call.timer = setTimeout(() => {
      this.unhold(call);
      this.log.warn("cb request expired while the control plane was unreachable", { method: call.payload.method, path: call.payload.path.split("?")[0], windowMs: this.windowMs });
      this.finish(call, 503, { error: "ECTRLGONE" });
    }, this.windowMs);
  }

  /** 从攒着的里拿掉（账本同步减、到期计时器停）；不在里面 ⇒ 什么都不做。 */
  private unhold(call: CbCall): void {
    const i = this.held.indexOf(call);
    if (i < 0) return;
    this.held.splice(i, 1);
    this.heldBytes -= callBytes(call);
    if (call.timer) clearTimeout(call.timer);
    call.timer = null;
  }

  /** 诊断 / 冒烟：攒着几条、多少正文字节。 */
  heldStats(): { count: number; bytes: number } {
    return { count: this.held.length, bytes: this.heldBytes };
  }

  /** 席位那头先断了（工具被杀 / 自己超时）：不再等，也不再重发；发出去过的通知 Studio 掐掉那次处理（询问卡撤回靠它）。 */
  private abandon(call: CbCall): void {
    if (call.done) return;
    this.unhold(call);
    call.done = true;
    if (call.sent) this.cancel(call.payload.key);
  }

  /** 发 `cb.cancel`；链路不在（或这一帧没送出去）⇒ 攒着，下一条链路先发。 */
  private cancel(key: string): void {
    const link = this.link;
    if (link && !link.isClosed && link.notify("cb.cancel", { key })) return;
    this.cancels.add(key);
    if (this.cancels.size > CANCELS_MAX) {
      const oldest = this.cancels.values().next().value;
      if (oldest !== undefined) this.cancels.delete(oldest);
    }
  }

  private respond(call: CbCall, reply: Record<string, unknown>): void {
    if (call.done) return;
    const status = reply["status"];
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return this.finish(call, 502, { error: "EBADFRAME" });
    const body = typeof reply["body"] === "string" ? Buffer.from(reply["body"], "base64") : Buffer.alloc(0);
    const headers: Record<string, string> = {};
    const raw = reply["headers"];
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    }
    call.done = true;
    try {
      call.res.writeHead(status, { ...headers, "content-length": String(body.length) });
      call.res.end(body);
    } catch {
      // 头名 / 值不合 HTTP 规矩（node 在 writeHead 里抛）：换成 502，不把坏头写给席位
      if (!call.res.headersSent) json(call.res, 502, { error: "EBADFRAME" });
    }
  }

  private finish(call: CbCall, status: number, body: Record<string, unknown>): void {
    if (call.done) return;
    this.unhold(call);
    call.done = true;
    json(call.res, status, body);
  }
}

/** 一条攒着的请求在账本上记多少：正文（base64 原串，重发就是它）+ 路径 + 头。 */
function callBytes(call: CbCall): number {
  const p = call.payload;
  let n = (p.body?.length ?? 0) + p.path.length + p.method.length;
  for (const [k, v] of Object.entries(p.headers)) n += k.length + v.length;
  return n;
}

/**
 * 转给 Studio 的请求头：只有 shared `cbHeaderAllowed` 认的（content-type / authorization / x-genkiai-*，单行、有界 —— 与帧形状同一条判据，Studio 收帧时就按它验；
 * 其余 —— host、cookie、长度 —— 属于本地这一跳，不合的不转）。可转的超过 CB_HEADERS_MAX 个 ⇒ null（调用方回 400，不发一帧注定被丢的）。
 */
function pickHeaders(req: IncomingMessage): Record<string, string> | null {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(req.headers)) {
    const value = headerValue(v);
    if (value === null || !cbHeaderAllowed(k, value)) continue;
    if (++n > CB_HEADERS_MAX) return null;
    out[k] = value;
  }
  return out;
}

function headerValue(v: string | string[] | undefined): string | null {
  if (typeof v === "string") return v;
  return Array.isArray(v) ? v.join(", ") : null;
}

/** 读完正文；超过上限 ⇒ null（剩下的照读照丢，让 413 能完整回到席位，而不是半截连接被掐断）。 */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) over = true;
      if (!over) chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** 拒绝之前把正文读掉丢弃，免得席位还在写时连接被重置、看不到状态码。 */
function drainThen(req: IncomingMessage, respond: () => void, close = false): void {
  if (close) req.socket.setTimeout(10_000, () => req.socket.destroy());
  req.resume();
  if (req.complete) return respond();
  req.once("end", respond);
  req.once("error", () => req.socket.destroy());
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>, close = false): void {
  if (res.headersSent || res.destroyed) return;
  const raw = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)), ...(close ? { connection: "close" } : {}) });
  res.end(raw);
}

function removeStaleSocket(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (!st.isSocket()) throw new Error(`${path} exists and is not a socket; refusing to replace it`);
  unlinkSync(path);
}
