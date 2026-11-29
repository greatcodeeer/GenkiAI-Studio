/**
 * `tunnel` 通道的 Studio 侧（PROTOCOL §4.4）：把一条隧道包成 node 的 `Duplex`，交给任何「要一个 socket」的调用方 ——
 * `http.request({ createConnection })`、`ws` 的 `createConnection`、网关升级后的双向 `pipe`。控制面从此不自己连工作机上的回环端口：
 * 目标只说**名字**（`cloak`，shared `TUNNEL_TARGET_CLOAK`），接入端按自己的配置连（别的名字在帧形状那一关就丢）。
 *
 * 纪律：
 * - 开隧道之前的写先攒着（写回调压着不回 = 天然背压），`tunnel.open` 回了 ok 再按序发；开不成 ⇒ 流以那个错误码销毁。
 * - 链路不在 / 断了 ⇒ 流以 `EUNREACHABLE` 销毁，**不排队**（与 AgentLinkHost 同一条：排队会把「工作机连不上」变成静默卡死）。
 * - 发出去的每帧正文 ≤ `PROC_OUT_FRAME_MAX_BYTES`（2-5 的那一档：一帧 = 一段字节流），大块在这里切。
 * - 收进来的字节在调用方读走之前攒着，攒过 `DISCONNECT_BUFFER_BYTES`（D16 那一档：接入端替一个会话攒输出的上限）⇒ 流以 `ELIMIT` 销毁、
 *   告诉接入端关掉 —— 隧道没有流控帧，接入端归租户（S5），控制面不许被一条读得慢的隧道撑爆。
 * - `tunnel.close` 是**整条关**（接入端收到就摘掉、不再回任何帧，见 agent/src/tunnel.ts）：本地这头关（end / destroy）⇒ 发一次、读端随之 EOF
 *   （不等一个不会来的回帧 —— ws 收尾时 `end()` 了要等 'end'）；对端先关 ⇒ 读端 EOF（有码 ⇒ 带码销毁），不再回发。
 */
import { Duplex } from "node:stream";
import { LinkError } from "@genkiai-studio/shared/agent-link";
import { DISCONNECT_BUFFER_BYTES, PROC_OUT_FRAME_MAX_BYTES, type ChannelId } from "@genkiai-studio/shared/agent-protocol";
import type { AgentLinkHost } from "./link-host.js";

/** 等 `tunnel.open` 回执的上限：接入端那头连回环端口的超时是 10 s（agent/src/tunnel.ts），这里多给一点让它的 ETIMEDOUT 先到。 */
const OPEN_TIMEOUT_MS = 15_000;

type PendingWrite = { chunk: Buffer; cb: (err?: Error | null) => void };

export class TunnelStream extends Duplex {
  /** 本隧道的通道 id；链路一开始就没有 ⇒ null。 */
  readonly ch: ChannelId | null = null;
  private link: AgentLinkHost | null = null;
  private opened = false;
  /** 线上已经关了（哪一头发的 `tunnel.close` 都算）：不再发 tunnel.close，写丢弃，迟到的 data 丢弃。 */
  private wireClosed = false;
  private pending: PendingWrite[] = [];
  private readonly unsubscribe: Array<() => void> = [];

  constructor(linkOf: () => AgentLinkHost, readonly target: string) {
    super({ allowHalfOpen: false });
    let link: AgentLinkHost;
    try {
      link = linkOf();
    } catch (err) {
      process.nextTick(() => this.destroy(err instanceof Error ? err : new LinkError("EUNREACHABLE", String(err))));
      return;
    }
    this.link = link;
    this.ch = link.newChannelId();
    const ch = this.ch;
    this.unsubscribe.push(
      link.onNotify(ch, (t, frame) => this.fromAgent(t, frame)),
      link.onClose((reason) => this.destroy(new LinkError("EUNREACHABLE", `agent link closed under tunnel ${target}: ${reason}`))),
    );
    link.request("tunnel.open", { ch, target }, OPEN_TIMEOUT_MS).then(
      () => {
        if (this.destroyed) {
          // 回执到的时候本地已经放弃了：接入端那头刚连上，关掉它
          link.notify("tunnel.close", { ch, code: null });
          return;
        }
        this.opened = true;
        const queued = this.pending;
        this.pending = [];
        for (const w of queued) this.send(w.chunk, w.cb);
        this.emit("connect");
      },
      (err: unknown) => this.destroy(err instanceof Error ? err : new LinkError("EIO", String(err))),
    );
  }

  // ─── 让 http / ws 当 socket 用的那几个方法（隧道没有这些旋钮：计时与 keepalive 由调用方自己管）─────────
  setTimeout(_ms: number, cb?: () => void): this {
    if (cb) this.once("timeout", cb);
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }

  override _read(): void {
    /* 字节到了就 push（fromAgent）；隧道没有流控帧，攒的上限见 fromAgent */
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (this.wireClosed) return cb();
    if (!this.opened) {
      this.pending.push({ chunk, cb });
      return;
    }
    this.send(chunk, cb);
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.closeRemote(null);
    if (!this.readableEnded) this.push(null);
    cb();
  }

  override _destroy(err: Error | null, cb: (err: Error | null) => void): void {
    for (const off of this.unsubscribe.splice(0)) off();
    const failed = err ?? new LinkError("EPIPE", `tunnel ${this.target} closed before it opened`);
    for (const w of this.pending.splice(0)) w.cb(failed);
    this.closeRemote(err ? ((err as { code?: string }).code ?? "EIO") : null);
    cb(err);
  }

  private send(chunk: Buffer, cb: (err?: Error | null) => void): void {
    const link = this.link!;
    for (let off = 0; off < chunk.length; off += PROC_OUT_FRAME_MAX_BYTES) {
      const data = chunk.subarray(off, off + PROC_OUT_FRAME_MAX_BYTES).toString("base64");
      if (!link.notify("tunnel.data", { ch: this.ch, data })) return cb(new LinkError("EUNREACHABLE", `agent link closed under tunnel ${this.target}`));
    }
    cb();
  }

  /** 只发一次：开过、线上还没关、链路还在。 */
  private closeRemote(code: string | null): void {
    if (!this.opened || this.wireClosed || !this.link) return;
    this.wireClosed = true;
    this.link.notify("tunnel.close", { ch: this.ch, code });
  }

  private fromAgent(t: string, frame: Record<string, unknown>): void {
    if (this.wireClosed) return;
    if (t === "tunnel.data") {
      const buf = Buffer.from(String(frame["data"] ?? ""), "base64");
      if (this.readableLength + buf.length > DISCONNECT_BUFFER_BYTES) {
        this.destroy(new LinkError("ELIMIT", `tunnel ${this.target}: more than ${DISCONNECT_BUFFER_BYTES} unread bytes`));
        return;
      }
      this.push(buf);
      return;
    }
    if (t === "tunnel.close") {
      this.wireClosed = true;
      const code = frame["code"];
      if (typeof code === "string" && code) this.destroy(new LinkError(code, `tunnel ${this.target} closed by the agent (${code})`));
      else this.push(null);
    }
  }
}

/** 开一条到工作机上名为 `target` 的回环端口的隧道。`linkOf` 每次现取（没有活链路 ⇒ 抛 EUNREACHABLE ⇒ 流当场出错）。 */
export function openTunnel(linkOf: () => AgentLinkHost, target: string): TunnelStream {
  return new TunnelStream(linkOf, target);
}
