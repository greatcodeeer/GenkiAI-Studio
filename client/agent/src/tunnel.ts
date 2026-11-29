/**
 * `tunnel` 通道（协议 §4.4）：到工作机回环端口的字节隧道。目标只认**名字**，从不认 `host:port`：眼下只有 `cloak` —— 连的是**接入端自己配置**
 * 的容器 CDP 上游（`cloakUpstreamOf`：环境里的 `CLOAK_HOST` / `CLOAK_PORT`，缺省 127.0.0.1:CLOAK_UPSTREAM_PORT —— Studio 只说名字，改不了它连哪）。
 * 用在 Live View 帧、浏览器态存取、cloak 回收器、CDP 网关的上游（3-5）：控制面到容器只有这一条路。
 * （`preview:<port>` 3-4 review 删了：公网预览浏览器直连闸、经典模式同机直连回环，Studio 没有调用方经隧道走预览 —— 见 shared `TUNNEL_TARGET_CLOAK`；
 * 别的名字在帧形状那一关就整帧丢，到不了这里。）
 *
 * 链路断了 ⇒ 全部隧道关掉：隧道两端的状态（CDP 会话、HTTP 连接）不跨重连，Studio 重连后自己重开。
 */
import { connect, type Socket } from "node:net";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import { CLOAK_UPSTREAM_PORT, PROC_OUT_FRAME_MAX_BYTES } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import { createLogger, type Logger } from "./log.js";

const CONNECT_TIMEOUT_MS = 10_000;
/** Studio 关隧道后给本地连接把剩下的字节写完的时间，过了就硬关。 */
const END_GRACE_MS = 2_000;

export interface TunnelChannelOptions {
  /** `cloak` 的落点；缺省按 `env`（缺省 process.env）读（`cloakUpstreamOf`）。 */
  cloakHost?: string;
  cloakPort?: number;
  env?: NodeJS.ProcessEnv;
  connectTimeoutMs?: number;
  log?: Logger;
}

/**
 * 3-5 · `cloak` 目标连哪：`CLOAK_HOST` / `CLOAK_PORT`（与 skills/cloak-browser、Studio 的 `cfg.cloak` 同一组键）。缺省 = 工作机的布局
 *（容器绑 127.0.0.1:CLOAK_UPSTREAM_PORT）；母舰的本机接入端继承 Studio 起它那一刻的环境，Studio 在起它之前把自己的 `cfg.cloak` 写进去
 *（studio.ts `exportCloakUpstreamEnv`）。端口不合法 ⇒ 缺省（接入端不因一个坏变量起不来；连不上时 tunnel.open 回 errno）。
 */
export function cloakUpstreamOf(env: NodeJS.ProcessEnv): { host: string; port: number } {
  const host = (env["CLOAK_HOST"] ?? "").trim() || "127.0.0.1";
  const port = Number((env["CLOAK_PORT"] ?? "").trim());
  return { host, port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : CLOAK_UPSTREAM_PORT };
}

interface Tunnel {
  sock: Socket;
  link: FrameLink;
}

export class TunnelChannel implements Channel {
  readonly prefix = "tunnel";
  readonly capabilities = ["tunnel.open"] as const;
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly cloakHost: string;
  private readonly cloakPort: number;
  private readonly connectTimeoutMs: number;
  private readonly log: Logger;

  constructor(opts: TunnelChannelOptions = {}) {
    const cloak = cloakUpstreamOf(opts.env ?? process.env);
    this.cloakHost = opts.cloakHost ?? cloak.host;
    this.cloakPort = opts.cloakPort ?? cloak.port;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.log = opts.log ?? createLogger("tunnel");
  }

  request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): void {
    if (t !== "tunnel.open") {
      link.fail(id, "EBADFRAME", `unknown ${t}`);
      return;
    }
    const ch = frame["ch"] as string; // 形状已验（SHAPES）：ch 是通道 id、target 只可能是 cloak
    if (this.tunnels.has(ch)) {
      link.fail(id, "EEXIST", `tunnel ${ch} is already open`);
      return;
    }
    this.open(id, ch, this.cloakHost, this.cloakPort, link);
  }

  notify(t: string, frame: Record<string, unknown>): void {
    const ch = String(frame["ch"]);
    const tun = this.tunnels.get(ch);
    if (!tun) return; // 已关 / 从没开过：两端关闭交叉时的常态，丢弃
    if (t === "tunnel.data") {
      tun.sock.write(Buffer.from(String(frame["data"] ?? ""), "base64"));
    } else if (t === "tunnel.close") {
      // 先摘掉再关：本地连接随后的 close 事件不再回一帧 tunnel.close 给 Studio
      this.tunnels.delete(ch);
      tun.sock.end();
      setTimeout(() => tun.sock.destroy(), END_GRACE_MS).unref();
    }
  }

  linkDown(): void {
    for (const tun of this.tunnels.values()) tun.sock.destroy();
    this.tunnels.clear();
  }

  /** 诊断 / 冒烟：开着的隧道数。 */
  get openCount(): number {
    return this.tunnels.size;
  }

  private open(id: string, ch: string, host: string, port: number, link: FrameLink): void {
    const sock = connect({ host, port });
    // 隧道是字节中继：两端各自攒过包了，中继这一跳再开 Nagle 只会把接管输入这种小帧压几十毫秒（3-5 实测：CDP 按键 → 帧 p50 多 10 ms）
    sock.setNoDelay(true);
    let connected = false;
    const timer = setTimeout(() => {
      link.fail(id, "ETIMEDOUT", `tunnel ${port} did not connect within ${this.connectTimeoutMs}ms`);
      sock.destroy();
    }, this.connectTimeoutMs);
    timer.unref();
    sock.once("connect", () => {
      clearTimeout(timer);
      connected = true;
      if (link.isClosed) {
        sock.destroy();
        return;
      }
      this.tunnels.set(ch, { sock, link });
      link.reply(id);
    });
    sock.on("data", (chunk: Buffer) => {
      if (this.tunnels.get(ch)?.sock !== sock) return;
      // 一帧一段字节流，正文 ≤ PROC_OUT_FRAME_MAX_BYTES（2-5 那一档，与 proc.out 同）
      for (let off = 0; off < chunk.length; off += PROC_OUT_FRAME_MAX_BYTES) link.notify("tunnel.data", { ch, data: chunk.subarray(off, off + PROC_OUT_FRAME_MAX_BYTES).toString("base64") });
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      if (!connected) {
        clearTimeout(timer);
        link.fail(id, err.code ?? "EIO", `tunnel connect failed: ${err.code ?? err.message}`);
        return;
      }
      this.closed(ch, sock, err.code ?? "EIO");
    });
    sock.on("close", () => this.closed(ch, sock, null));
  }

  /** 本地那头关了：摘掉并告诉 Studio（每条隧道只发一次）。 */
  private closed(ch: string, sock: Socket, code: string | null): void {
    const tun = this.tunnels.get(ch);
    if (tun?.sock !== sock) return;
    this.tunnels.delete(ch);
    this.log.debug("tunnel closed by target", { ch, code });
    tun.link.notify("tunnel.close", { ch, code });
  }
}
