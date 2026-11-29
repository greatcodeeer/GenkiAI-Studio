/**
 * Studio 侧的两根管子（`Wire`）：接入端拨进来的 unix socket 与 WebSocket。
 * 与接入端 `client/agent/src/wires.ts` 逐条对上 —— 一行一帧（`\n` 结尾）、WebSocket 一条 text message 一帧；
 * 切行器两端同一份（shared `LineSplitter`）：单行超过帧上限 ⇒ 丢掉这一行、交给链路层记 EBADFRAME，连接不断（威胁模型 §4 第 1 步）。
 */
import type { Socket } from "node:net";
import { LineSplitter, type Wire } from "@genkiai-studio/shared/agent-link";
import type { WebSocket, RawData } from "ws";

/** 不是 JSON 的一行：交给 FrameLink，它会记一条 bad frame（与接入端同一个记号）。 */
const NOT_A_FRAME = "\u0000";
/** 本端先关时给对端收尾的时间；过了就硬断（对端不配合 FIN / close 握手也不会把 socket 挂住）。 */
const CLOSE_GRACE_MS = 1_000;

interface Callbacks {
  line: (line: string) => void;
  close: (reason: string) => void;
}

/** 回调由 FrameLink 在构造时装上；装上之前不会有事件（socket 事件最早下一拍才到）。 */
function callbacks(): Callbacks & { finish(reason: string): void } {
  let closed = false;
  const cbs = {
    line: (_line: string) => {},
    close: (_reason: string) => {},
    finish(reason: string) {
      if (closed) return;
      closed = true;
      cbs.close(reason);
    },
  };
  return cbs;
}

/** unix socket（`<dataDir>/agent.sock` 上 accept 到的一条连接）。 */
export function socketWire(sock: Socket): Wire {
  const cbs = callbacks();
  const splitter = new LineSplitter((l) => cbs.line(l), () => cbs.line(NOT_A_FRAME));
  sock.setEncoding("utf8"); // StringDecoder：多字节字符跨块不会被切坏
  sock.on("data", (chunk: string) => splitter.push(chunk));
  sock.on("error", (err) => cbs.finish(`socket error: ${err.message}`));
  sock.on("close", () => cbs.finish("socket closed"));
  return {
    send(line) {
      if (sock.destroyed || !sock.writable) throw new Error("socket closed");
      sock.write(line + "\n");
    },
    close() {
      if (sock.destroyed) return;
      // end 而不是 destroy：reject 这类「说完就关」的帧要先落到对端
      sock.end();
      setTimeout(() => sock.destroy(), CLOSE_GRACE_MS).unref();
    },
    onLine(cb) {
      cbs.line = cb;
    },
    onClose(cb) {
      cbs.close = cb;
    },
  };
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

/** WebSocket（`/agent` 上 upgrade 来的一条连接）：text message = 一帧；二进制消息不是本协议 ⇒ bad frame。 */
export function wsServerWire(ws: WebSocket): Wire {
  const cbs = callbacks();
  ws.on("message", (data, isBinary) => cbs.line(isBinary ? NOT_A_FRAME : rawText(data)));
  ws.on("error", (err) => cbs.finish(`websocket error: ${err.message}`));
  ws.on("close", (code) => cbs.finish(`websocket closed (${code})`));
  return {
    send(line) {
      if (ws.readyState !== ws.OPEN) throw new Error("websocket not open");
      ws.send(line);
    },
    close() {
      if (ws.readyState === ws.OPEN) ws.close(1000); // 正常关握手：排队的帧先发完
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
    },
    onLine(cb) {
      cbs.line = cb;
    },
    onClose(cb) {
      cbs.close = cb;
    },
  };
}
