/**
 * 设备预览代理 — /preview/device/:projectId/* → 该项目 serve-sim helper（127.0.0.1）。
 *
 * 与 PreviewProxy 的本质区别：上游不是用户提交的 URL，而是 DevicePreviewManager
 * 内存里自己登记的 loopback 端点——所以这里没有（也不需要）SSRF 校验；换来的纪律是
 * 本代理绝不解析任何来自请求的主机名。鉴权仍在 http.ts / main.ts 上游完成。
 *
 * 注意：挂载顺序必须在 PreviewProxy 之前 —— /preview/device/:pid/ 同样命中它的
 * /preview/:projectId/:targetId 模式（projectId 会被误读为 "device"）。
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createLogger } from "../../log.js";
import type { DevicePreviewManager } from "./device-preview-manager.js";
import { deviceShellPage } from "./device-shell-page.js";
import { scriptNonce, selfContainedPageCsp } from "../inline-page.js";

const log = createLogger("device-preview");

const PATH_RE = /^\/preview\/device\/([^/]+)(\/.*)?$/;

/** 上游（loopback serve-sim helper）请求前剥掉会泄露 Studio 会话 / relay 证明 / 门户身份的头
 *  （与 web-preview-proxy.ts 的 stripSensitiveRequestHeaders 同口径）：`x-genkiai-*` 全家、cookie / authorization /
 *  proxy-authorization / origin。helper 是本机自管 loopback，不需要这些，带过去只会把身份外泄给被预览应用。 */
function stripSensitiveRequestHeaders(headers: Record<string, string | string[] | undefined>): void {
  for (const k of Object.keys(headers)) {
    const lk = k.toLowerCase();
    if (lk.startsWith("x-genkiai-") || lk === "cookie" || lk === "authorization" || lk === "proxy-authorization" || lk === "origin") delete headers[k];
  }
}

/** MJPEG 静止画面帧距可达数百 ms～数秒；用宽松的不活动超时防僵尸连接而非误杀慢流 */
const STREAM_IDLE_TIMEOUT_MS = 120_000;

export class DevicePreviewProxy {
  constructor(private manager: DevicePreviewManager) {}

  matches(url: string): boolean {
    return PATH_RE.test(url);
  }

  /** 鉴权用：从路径提取 projectId（http.ts / main.ts 做 canAccess 检查） */
  projectIdOf(url: string): string | null {
    const m = url.match(PATH_RE);
    return m ? decodeURIComponent(m[1]!) : null;
  }

  handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const m = (req.url ?? "").match(PATH_RE);
    const projectId = m ? decodeURIComponent(m[1]!) : null;
    const rest = stripQuery(m?.[2] ?? "/");
    if (!projectId) return this.notFound(res, "device preview route not matched");

    // shell 页不依赖会话状态（流断开时页面自己给出提示），先于会话判定返回
    if (rest === "/" || rest === "") {
      const nonce = scriptNonce();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": selfContainedPageCsp(nonce, { img: true, ws: true }) });
      res.end(deviceShellPage(projectId, nonce));
      return;
    }

    const endpoints = this.manager.endpointsOf(projectId);
    if (!endpoints) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "device_not_running", message: "Simulator preview is not running for this project" }));
      return;
    }
    this.manager.touch(projectId);

    if (rest === "/stream.mjpeg") return this.forwardStream(req, res, projectId, endpoints.streamUrl);
    if (rest === "/ax") return this.forward(req, res, `${endpoints.baseUrl}/ax`);
    return this.notFound(res, "unknown device preview resource");
  }

  /** MJPEG 长流：viewers 记账驱动 LRU/闲置策略；客户端断开时确保上游关闭。 */
  private forwardStream(req: IncomingMessage, res: ServerResponse, projectId: string, streamUrl: string): void {
    const upstream = http.get(streamUrl, { headers: { accept: "multipart/x-mixed-replace" } }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, { "content-type": upRes.headers["content-type"] ?? "multipart/x-mixed-replace" });
      this.manager.viewerAttached(projectId);
      const done = (): void => this.manager.viewerDetached(projectId);
      res.once("close", done);
      upRes.pipe(res);
    });
    upstream.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => upstream.destroy(new Error("device stream idle timeout")));
    upstream.on("error", (err) => {
      log.warn("device stream proxy failed", { projectId, err: err.message });
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "device_helper_failed", message: err.message }));
      } else {
        res.destroy();
      }
    });
    req.once("close", () => upstream.destroy());
  }

  /** 一次性请求（/ax 等）：普通转发。 */
  private forward(req: IncomingMessage, res: ServerResponse, targetUrl: string): void {
    const upstream = http.get(targetUrl, { timeout: 15_000 }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, { "content-type": upRes.headers["content-type"] ?? "application/json" });
      upRes.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("device helper timeout")));
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "device_helper_failed", message: err.message }));
      } else {
        res.destroy();
      }
    });
  }

  /** 手势 WS：/preview/device/:pid/ws → helper wsUrl。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const m = (req.url ?? "").match(PATH_RE);
    const projectId = m ? decodeURIComponent(m[1]!) : null;
    if (!projectId || stripQuery(m?.[2] ?? "") !== "/ws") return false;
    const endpoints = this.manager.endpointsOf(projectId);
    if (!endpoints) return false;

    const target = new URL(endpoints.wsUrl);
    const upHeaders: Record<string, string | string[] | undefined> = { ...req.headers, host: target.host };
    stripSensitiveRequestHeaders(upHeaders);

    const upstream = http
      .request({ host: target.hostname, port: Number(target.port) || 80, path: target.pathname + target.search, method: "GET", headers: upHeaders })
      .on("upgrade", (upRes, upSocket, upHead) => {
        const lines = ["HTTP/1.1 101 Switching Protocols"];
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (Array.isArray(v)) for (const vv of v) lines.push(`${k}: ${vv}`);
          else if (v !== undefined) lines.push(`${k}: ${v}`);
        }
        socket.write(lines.join("\r\n") + "\r\n\r\n");
        if (upHead.length) socket.write(upHead);
        if (head.length) upSocket.write(head);
        upSocket.pipe(socket);
        socket.pipe(upSocket);
        this.manager.viewerAttached(projectId);
        let detached = false;
        const kill = (): void => {
          if (!detached) {
            detached = true;
            this.manager.viewerDetached(projectId);
          }
          upSocket.destroy();
          socket.destroy();
        };
        upSocket.on("error", kill);
        socket.on("error", kill);
        upSocket.on("close", kill);
        socket.on("close", kill);
      })
      .on("error", () => socket.destroy())
      .on("response", () => socket.destroy());
    upstream.end();
    return true;
  }

  private notFound(res: ServerResponse, message: string): void {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "device_not_found", message }));
  }
}

function stripQuery(rest: string): string {
  const q = rest.indexOf("?");
  return q >= 0 ? rest.slice(0, q) : rest;
}
