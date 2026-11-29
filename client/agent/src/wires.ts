/**
 * 链路层的两根管子：unix socket（母舰、旧形态）与 WebSocket（拆分形态，node:net 上手写的最小客户端，零依赖 —— 见 wsWire）。
 * 都只做一件事：把字节流切成行交给 FrameLink，把 FrameLink 的行原样送出去。
 */
import { createHash, randomBytes } from "node:crypto";
import { connect, createConnection } from "node:net";
import { FRAME_MAX_BYTES } from "@genkiai-studio/shared/agent-protocol";
import { LineSplitter, type Wire } from "@genkiai-studio/shared/agent-link";

export function unixWire(path: string): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(path);
    sock.setEncoding("utf8");
    let lineCb: (line: string) => void = () => {};
    let closeCb: (reason: string) => void = () => {};
    let settled = false;
    const splitter = new LineSplitter((l) => lineCb(l), () => lineCb("\u0000")); // 空字节不是 JSON ⇒ 链路层记 EBADFRAME
    sock.on("connect", () => {
      settled = true;
      resolve({
        send: (line) => {
          sock.write(line + "\n");
        },
        close: () => sock.destroy(),
        onLine: (cb) => {
          lineCb = cb;
        },
        onClose: (cb) => {
          closeCb = cb;
        },
      });
    });
    sock.on("data", (chunk: string) => splitter.push(chunk));
    sock.on("error", (err) => {
      if (!settled) reject(err);
      else closeCb(err.message);
    });
    sock.on("close", () => closeCb("socket closed"));
  });
}

/** 升级被拒（HTTP 状态不是 101）：带上状态码 —— 401 = 机器 token 不认（agent.ts 据此下一轮先引导），503 = 控制面此刻读不了机器表，其余当连不上。 */
class UpgradeRefused extends Error {
  constructor(readonly status: number) {
    super(`websocket upgrade refused: HTTP ${status}`);
    this.name = "UpgradeRefused";
  }
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** 连上 + 升级的期限：黑洞地址上的 TCP 连接要等系统超时（分钟级），重连节奏不许被它拖住。 */
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;
/** 升级回执头的上限、单条消息的上限（与 Studio 侧 `ws` 的 maxPayload 同值：超了就断，协议里 Studio 从不发这么大的帧）。 */
const WS_HEAD_MAX = 16 * 1024;
const WS_MESSAGE_MAX = FRAME_MAX_BYTES + 64 * 1024;
/** 本端先关时给对端收尾的时间；过了就硬断（与 Studio 侧 wires.ts 的 CLOSE_GRACE_MS 同义）。 */
const WS_CLOSE_GRACE_MS = 1_000;

/** 客户端发的帧必须加掩码（RFC 6455 §5.3）：FIN + opcode、MASK 位 + 长度、4 字节掩码、掩过的正文。 */
function wsFrame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const lenBytes = n < 126 ? 0 : n < 65_536 ? 2 : 8;
  const head = Buffer.alloc(2 + lenBytes + 4);
  head[0] = 0x80 | opcode;
  head[1] = 0x80 | (lenBytes === 0 ? n : lenBytes === 2 ? 126 : 127);
  if (lenBytes === 2) head.writeUInt16BE(n, 2);
  else if (lenBytes === 8) head.writeBigUInt64BE(BigInt(n), 2);
  const mask = randomBytes(4);
  mask.copy(head, 2 + lenBytes);
  const body = Buffer.allocUnsafe(n);
  for (let i = 0; i < n; i++) body[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([head, body]);
}

/**
 * WebSocket 客户端（拆分形态 / 冒烟的回环远程模式）：RFC 6455 的最小子集，node:net 手写 —— 接入端零依赖。不用 node 内建的全局 `WebSocket`
 *（undici）有两个原因，都是 3-1 实测的：① 它关不掉半开的 TCP —— 心跳判了断线、`close()` 之后停在 CLOSING，socket 与已写进去的帧一直占着，
 * 直到内核重传放弃（分钟级；流式输出的会话能攒到上限 64 MiB）；这里 `close()` 发一帧 close 就 `end`，宽限后 `destroy`。② 升级被拒时拿不到
 * HTTP 状态（401 与连不上分不开）；这里抛 `UpgradeRefused(status)`。
 * 只做本协议要的：机器 token 放在升级请求的 `Authorization` 头里（Studio 在接受升级之前验，PROTOCOL §3）；一条 text message = 一帧，
 * 发的时候不分片、收的时候认分片；二进制消息 ⇒ 坏帧；ping 回 pong；对端 close ⇒ 断。
 */
export function wsWire(url: string, token: string | null): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const key = randomBytes(16).toString("base64");
    const sock = connect({ host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port || 80) });
    sock.setNoDelay(true);
    let lineCb: (line: string) => void = () => {};
    let closeCb: (reason: string) => void = () => {};
    let upgraded = false;
    let closed = false;
    const finish = (reason: string) => {
      if (closed) return;
      closed = true;
      sock.destroy();
      if (upgraded) closeCb(reason);
      else reject(new Error(reason));
    };
    const timer = setTimeout(() => finish(`websocket handshake timed out after ${WS_HANDSHAKE_TIMEOUT_MS}ms: ${url}`), WS_HANDSHAKE_TIMEOUT_MS);
    timer.unref();

    // 收：chunks 攒到够一整帧才拼一次（16 MiB 的帧按 64 KiB 分块到，不许每块都整段重拼）
    const chunks: Buffer[] = [];
    let have = 0;
    let message: Buffer[] = [];
    let messageLen = 0;
    let messageOp = 0;
    /** 拼成一块（只在头跨块、或一整帧到齐时才拼：大帧到齐之前不重拼）。 */
    const coalesce = (): Buffer => {
      if (chunks.length > 1) chunks.splice(0, chunks.length, Buffer.concat(chunks, have));
      return chunks[0]!;
    };
    const take = (n: number): Buffer => {
      const all = coalesce();
      chunks.length = 0;
      if (all.length > n) chunks.push(all.subarray(n));
      have -= n;
      return all.subarray(0, n);
    };
    const send = (opcode: number, payload: Buffer): void => {
      if (closed || sock.destroyed || !sock.writable) throw new Error("websocket closed");
      sock.write(wsFrame(opcode, payload));
    };
    const onFrames = (): void => {
      while (!closed && have >= 2) {
        const h = (chunks[0]!.length >= Math.min(have, 14) ? chunks[0]! : coalesce()).subarray(0, 14);
        const fin = (h[0]! & 0x80) !== 0;
        const op = h[0]! & 0x0f;
        if (h[1]! & 0x80) return finish("websocket protocol error: masked frame from server");
        let len = h[1]! & 0x7f;
        let at = 2;
        if (len === 126) {
          if (h.length < 4) return;
          len = h.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (h.length < 10) return;
          const big = h.readBigUInt64BE(2);
          if (big > BigInt(WS_MESSAGE_MAX)) return finish(`websocket message over ${WS_MESSAGE_MAX} bytes`);
          len = Number(big);
          at = 10;
        }
        if (have < at + len) return;
        const payload = take(at + len).subarray(at);
        if (op === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          try {
            send(0x8, payload.subarray(0, 2));
          } catch {
            /* 已断 */
          }
          return finish(`websocket closed (${code})`);
        }
        if (op === 0x9) {
          try {
            send(0xa, payload);
          } catch {
            /* 已断 */
          }
          continue;
        }
        if (op === 0xa) continue;
        if (op !== 0x0) {
          messageOp = op;
          message = [];
          messageLen = 0;
        }
        messageLen += payload.length;
        if (messageLen > WS_MESSAGE_MAX) return finish(`websocket message over ${WS_MESSAGE_MAX} bytes`);
        message.push(payload);
        if (!fin) continue;
        const whole = message.length === 1 ? message[0]! : Buffer.concat(message, messageLen);
        message = [];
        messageLen = 0;
        lineCb(messageOp === 0x1 ? whole.toString("utf8") : "\u0000"); // 二进制消息不是本协议 ⇒ EBADFRAME
      }
    };

    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > WS_HEAD_MAX) finish("websocket upgrade response head too large");
        return;
      }
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(lines[0] ?? "")?.[1] ?? 0);
      if (status !== 101) {
        closed = true;
        clearTimeout(timer);
        sock.destroy();
        return reject(new UpgradeRefused(status));
      }
      const accept = lines.map((l) => /^sec-websocket-accept:\s*(.+)$/i.exec(l)?.[1]?.trim()).find(Boolean);
      if (accept !== createHash("sha1").update(key + WS_GUID).digest("base64")) return finish("websocket upgrade: bad Sec-WebSocket-Accept");
      clearTimeout(timer);
      upgraded = true;
      const rest = head.subarray(end + 4);
      head = Buffer.alloc(0);
      resolve({
        send: (line) => send(0x1, Buffer.from(line, "utf8")),
        close: () => {
          if (closed) return;
          try {
            const code = Buffer.alloc(2);
            code.writeUInt16BE(1000);
            send(0x8, code);
            sock.end();
          } catch {
            /* 已断 */
          }
          setTimeout(() => finish("websocket closed by us"), WS_CLOSE_GRACE_MS).unref();
        },
        onLine: (cb) => {
          lineCb = cb;
        },
        onClose: (cb) => {
          closeCb = cb;
        },
      });
      if (rest.length) {
        // 跟着 101 一块到的帧：等 FrameLink 装上 onLine 再分（resolve 的续体在它前面跑）
        chunks.push(rest);
        have += rest.length;
        setImmediate(onFrames);
      }
    };

    sock.on("connect", () => {
      const lines = [
        `GET ${u.pathname}${u.search} HTTP/1.1`,
        `Host: ${u.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...(token ? [`Authorization: Bearer ${token}`] : []),
      ];
      sock.write(lines.join("\r\n") + "\r\n\r\n");
    });
    sock.on("data", (chunk: Buffer) => {
      if (closed) return;
      if (!upgraded) return onHead(chunk);
      chunks.push(chunk);
      have += chunk.length;
      onFrames();
    });
    sock.on("error", (err) => finish(`websocket socket error: ${err.message}`));
    sock.on("close", () => finish("websocket socket closed"));
  });
}

/** `token` 只给 ws：unix 靠 socket 文件的权限认机器（PROTOCOL §3），不带 token。 */
export function dialWire(url: string, token: string | null): Promise<Wire> {
  if (url.startsWith("unix:")) return unixWire(url.slice("unix:".length));
  if (url.startsWith("ws://")) return wsWire(url, token);
  return Promise.reject(new Error(`unsupported agent url: ${url}`));
}
