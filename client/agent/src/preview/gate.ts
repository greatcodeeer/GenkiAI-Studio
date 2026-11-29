/**
 * 公网预览闸（3-4：从 Studio 的 `preview/web/public-gate.ts` 搬进接入端 —— 闸与它反代的 dev server 在同一台工作机上，浏览器直连这里，E7）。
 *
 * dev server 两态都只绑 127.0.0.1 临时端口；闸在安全组放开的那一段里占一个端口（2026-09-24 W1 决议 35 的形状不变）：
 *  · 入口路径 `/__gk/<token>`：token 恰是控制面此刻 arm 给这道闸的那一枚 ⇒ 种一枚只对**这个端口**有效的 cookie（名字带端口 —— 浏览器
 *    cookie 不按端口隔离，A 的 cookie 到了 B 的端口名字就不对）并 302 到 `/`，token 离开地址栏、Referer 不再带它；
 *  · 其它请求：cookie 恰是那一枚 ⇒ 透明转发（HTTP 与 WS upgrade，HMR 照常）；不对 / 没有 / 没 arm / 过期 ⇒ 403 小页，不透露会话是否存在；
 *  · 换 token（arm 一枚不同的）⇒ 旧链接、旧 cookie 从下一个请求起 403，已经升级的 WS（HMR）当场断开 —— 它们是裸管道，不会再过判据；
 *  · 转发**透明**：只剥门的 cookie —— 是**所有** `gk_preview_*`，不只本端口那枚（同一台机上 A、B 两个预览的 cookie 会一起送到 B 的端口，
 *    B 若只剥自己的就把 A 的 token 转给了 B 的应用，review #1 critical）；应用自己的 Cookie / Set-Cookie / CSP / X-Frame-Options 一律透传 ——
 *    这是租户自己的站点、另一个 origin，与 Studio 什么都不共享；
 *  · 占端口 = listen 成功（`openGate` 顺序试段内每个端口），不「探一下空闲再让别人去绑」（TOCTOU）。
 * 闸验不了签（key 不出控制面，S12）：它认的是「控制面经链路交给我的那一枚」，绑定与期限在 arm 时由通道按 `previewTokenFits` 判过（channel.ts），
 * 期限每个请求再看一次。纯判据（`decideGateRequest` / `stripGateCookies` / `parseCookies`）单独导出，冒烟直验。
 *  · 5-2 review：放行之后先连上游、**连上之后、发任何字节之前**问一句「接受这条连接的是不是这个预览的单元」（`upstreamOwned(本端口)`，通道注入：
 *    /proc/net/tcp 里这条连接对面那一行的属主，每条连接现查）—— 同机别的单元的席位抢先 / 事后绑了那个口，访客的请求（连同应用自己的 cookie）不许被转给它；
 *    不是 ⇒ 断开这条上游连接、回 502，一个字节都没过去（`connectUpstream`）。
 * 这个模块不读任何文件、不读环境变量：闸只有端口、上游端口、arm 给它的 token 与注入的属主判据（冒烟 smoke:preview-gate 静态守）。
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { PREVIEW_ENTRY_PREFIX, PREVIEW_TOKEN_RE } from "@genkiai-studio/shared/agent-protocol";
import { PREVIEW_EXPIRED_PAGE } from "@genkiai-studio/shared/preview-expired-page";
import type { Logger } from "../log.js";

export const PREVIEW_COOKIE_PREFIX = "gk_preview_";

/** arm 给闸的那一枚：token 原串 + 它载荷里的过期时刻。 */
export interface ArmedToken {
  token: string;
  exp: number;
}

export function publicCookieName(publicPort: number): string {
  return `${PREVIEW_COOKIE_PREFIX}${publicPort}`;
}

/** 入口换到的 cookie：值就是 token（换 token 后它自然失效），寿命不长过 token 本身。 */
export function gateCookieHeader(publicPort: number, armed: ArmedToken, now: number): string {
  const maxAge = Math.max(0, Math.floor((armed.exp - now) / 1000));
  return `${publicCookieName(publicPort)}=${armed.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

/** Cookie 头 → 名→值（重复名取第一个；不解码 —— token 只有 base64url 与点）。 */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !out.has(name)) out.set(name, value);
  }
  return out;
}

/** 是不是恰好那一枚：形状（有界长）先过，再恒时比较。 */
function tokenEquals(candidate: string, token: string): boolean {
  if (!PREVIEW_TOKEN_RE.test(candidate)) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type GateDecision = "enter" | "allow" | "deny";

/**
 * 纯判据：没 arm / 已过期 ⇒ deny；入口路径且 token 恰是 arm 的那一枚 ⇒ enter；cookie `gk_preview_<port>` 恰是它 ⇒ allow；其余 deny
 *（入口路径带错 token、带换下来的旧 token 也是 deny）。
 */
export function decideGateRequest(url: string | undefined, cookieHeader: string | undefined, publicPort: number, armed: ArmedToken | null, now: number): GateDecision {
  if (!armed || armed.exp <= now) return "deny";
  const path = (url ?? "/").split("?")[0] ?? "/";
  if (path.startsWith(PREVIEW_ENTRY_PREFIX)) {
    const candidate = path.slice(PREVIEW_ENTRY_PREFIX.length).replace(/\/+$/, "");
    return tokenEquals(candidate, armed.token) ? "enter" : "deny";
  }
  const cookie = parseCookies(cookieHeader).get(publicCookieName(publicPort));
  return cookie !== undefined && tokenEquals(cookie, armed.token) ? "allow" : "deny";
}

/** 把**所有**门 cookie（`gk_preview_*`，不只本端口的）从 Cookie 头里剥掉 —— 应用不该看到任何预览 token；剩下为空 ⇒ undefined（整条头不发）。 */
export function stripGateCookies(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith(PREVIEW_COOKIE_PREFIX));
  return kept.length ? kept.join("; ") : undefined;
}


export class PreviewGate {
  private readonly server: http.Server;
  /**
   * 在此刻这枚 token 下放行、还没结束的连接：已升级的（HMR WS）与正在反代的 HTTP 请求的 socket（SSE / 长响应）。换 token、到期、关闸
   * 时当场断开 —— 它们是裸管道，不会再过判据（3-4 review：从前只断已升级的，开着的流式响应照流、WS 活过 token 的期限）。
   */
  private readonly admitted = new Set<Duplex>();
  private armed: ArmedToken | null = null;
  /** 到期那一刻断开放行中的连接（新请求由 decideGateRequest 按期限拒）。 */
  private expiry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly publicPort: number,
    /** dev server 的回环端口 */
    readonly upstreamPort: number,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
    /** 接受了「闸本端口 → 上游回环口」这条连接的是不是这个预览的单元（通道注入；缺省 = 不核：母舰 / 开发态没有单元）。 */
    private readonly upstreamOwned: (clientPort: number) => boolean | Promise<boolean> = () => true,
  ) {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      // 第一句就挂 error：node 交出升级的 socket 时已摘掉自己的 error 监听，等上游回话期间访客一个 RST 就是进程级异常（接入端整个退出，公网上谁都能打）
      socket.on("error", () => socket.destroy());
      void this.handleUpgrade(req, socket, head);
    });
    this.server.keepAliveTimeout = 5_000;
  }

  /** 交给闸一枚 token（绑定与期限已由通道判过）。换了一枚 ⇒ 旧 token 下放行的连接当场断开（旧 HTTP 请求从下一个起就 403）。返回是不是换了。 */
  arm(token: string, exp: number): boolean {
    const rotated = this.armed !== null && this.armed.token !== token;
    this.armed = { token, exp };
    if (rotated) this.dropAdmitted();
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.dropAdmitted(), Math.max(0, exp - this.now()));
    this.expiry.unref();
    return rotated;
  }

  /** 这条连接在此刻的 token 下放行了：换 token / 到期 / 关闸时断它；自己结束了就忘掉。 */
  private admit(socket: Duplex): void {
    this.admitted.add(socket);
    socket.once("close", () => this.admitted.delete(socket));
  }

  /** 绑 0.0.0.0:<publicPort>（安全组放开的段；cloak 容器的 `--lan` 也从这里进）；EADDRINUSE 等原样抛，`openGate` 据此换下一个。 */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error): void => {
        this.server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.server.removeListener("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.publicPort, "0.0.0.0");
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.expiry) clearTimeout(this.expiry);
      this.expiry = null;
      this.dropAdmitted();
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }

  private dropAdmitted(): void {
    for (const s of this.admitted) s.destroy();
    this.admitted.clear();
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const armed = this.armed;
    const now = this.now();
    const decision = decideGateRequest(req.url, req.headers.cookie, this.publicPort, armed, now);
    if (decision === "enter" && armed) {
      res.writeHead(302, { "set-cookie": gateCookieHeader(this.publicPort, armed, now), location: "/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (decision !== "allow") {
      res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(PREVIEW_EXPIRED_PAGE);
      return;
    }
    void this.forward(req, res);
  }

  /**
   * 连上游并核属主（见文件头）：连上 127.0.0.1:<上游口> 之后按**这条连接**的本端口问 `upstreamOwned` —— 不是这个预览的单元 ⇒ 断开、回 `not-owned`，
   * 一个字节都没发过去；连不上 ⇒ 回那个错误。成了 ⇒ 这条已连上、验过的 socket（交给 http.request 的 createConnection）。
   */
  private connectUpstream(): Promise<Socket | "not-owned" | Error> {
    return new Promise((resolve) => {
      const sock = connect({ host: "127.0.0.1", port: this.upstreamPort });
      let failed = false;
      const onError = (err: Error): void => {
        failed = true;
        resolve(err);
      };
      sock.once("error", onError);
      sock.once("connect", () => {
        void Promise.resolve()
          .then(() => this.upstreamOwned(sock.localPort ?? 0))
          .catch(() => false) // 判不了 ⇒ 不转
          .then((owned) => {
            sock.off("error", onError);
            if (failed) return; // 核属主的那一会儿上游先出了错：已按那个错误了结（调用方记 upstream failed），不再报「不是这个单元」
            if (owned && !sock.destroyed) return resolve(sock);
            sock.destroy();
            this.log.warn("preview gate: the loopback connection was accepted by a socket that is not this preview's unit — not forwarding", { publicPort: this.publicPort, upstreamPort: this.upstreamPort });
            resolve("not-owned");
          });
      });
    });
  }

  /** 转给 dev server 的头：**Host 原样**（访客敲的 `<公网 IP>:<闸端口>` —— 按 Host 拼绝对跳转的框架才不会把访客送去 `127.0.0.1:<dev 端口>`，
   *  review #4 major），只加 `x-forwarded-for` / `x-forwarded-proto`，只剥门的 cookie。 */
  private upstreamHeaders(req: IncomingMessage): Record<string, string | string[] | undefined> {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    const peer = req.socket.remoteAddress;
    if (peer) headers["x-forwarded-for"] = req.headers["x-forwarded-for"] ? `${String(req.headers["x-forwarded-for"])}, ${peer}` : peer;
    headers["x-forwarded-proto"] = "http";
    const cookie = stripGateCookies(req.headers.cookie);
    if (cookie === undefined) delete headers["cookie"];
    else headers["cookie"] = cookie;
    return headers;
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.admit(req.socket); // 流式响应（SSE / 长下载）也在这枚 token 下：换 token / 到期就断
    const fail = (body: Record<string, string>): void => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      } else {
        res.destroy();
      }
    };
    const up = await this.connectUpstream();
    if (up === "not-owned") return fail({ code: "preview_upstream_not_owned" });
    if (up instanceof Error) {
      this.log.warn("preview gate: upstream failed", { publicPort: this.publicPort, err: up.message });
      return fail({ code: "device_helper_failed", message: up.message });
    }
    if (req.socket.destroyed) return void up.destroy(); // 访客在连上游的那一会儿走了（或 token 换了、闸关了）
    const upstream = http.request(
      { createConnection: () => up, path: req.url ?? "/", method: req.method, headers: this.upstreamHeaders(req) },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      this.log.warn("preview gate: upstream failed", { publicPort: this.publicPort, err: err.message });
      fail({ code: "device_helper_failed", message: err.message });
    });
    // 这条上游连接只属于这一个请求（下一个请求连新的、再核一次属主）：回完就收
    res.on("close", () => up.destroy());
    req.pipe(upstream);
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (decideGateRequest(req.url, req.headers.cookie, this.publicPort, this.armed, this.now()) !== "allow") {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    this.admit(socket);
    const up = await this.connectUpstream();
    if (up === "not-owned" || up instanceof Error || socket.destroyed) {
      if (up instanceof Error) this.log.warn("preview gate: upstream upgrade failed", { publicPort: this.publicPort, err: up.message });
      else if (up !== "not-owned") up.destroy(); // 访客在连上游的那一会儿走了（或 token 换了、闸关了）
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    const upstream = http
      .request({ createConnection: () => up, path: req.url ?? "/", method: "GET", headers: this.upstreamHeaders(req) })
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
        const done = (): void => {
          upSocket.destroy();
          socket.destroy();
        };
        socket.on("close", done);
        socket.on("error", done);
        upSocket.on("close", done);
        upSocket.on("error", done);
      })
      .on("response", (upRes) => {
        // dev server 不肯升级（404 / 400）：把它的状态原样回给浏览器再关
        socket.write(`HTTP/1.1 ${upRes.statusCode ?? 502} ${upRes.statusMessage ?? "Upgrade refused"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
      })
      .on("error", (err) => {
        this.log.warn("preview gate: upstream upgrade failed", { publicPort: this.publicPort, err: err.message });
        socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
      });
    upstream.end();
  }
}

/** 段内顺序试开闸：listen 成功即占住；EADDRINUSE / EACCES 换下一个；段用尽 ⇒ `EADDRINUSE`（Studio 记 device_limit：可读、可重试）。 */
export async function openGate(range: readonly [number, number], used: ReadonlySet<number>, make: (publicPort: number) => PreviewGate): Promise<PreviewGate> {
  for (let port = range[0]; port <= range[1]; port++) {
    if (used.has(port)) continue;
    const gate = make(port);
    try {
      await gate.listen();
      return gate;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EADDRINUSE" || code === "EACCES") continue;
      throw err;
    }
  }
  throw Object.assign(new Error(`No free preview port in ${range[0]}-${range[1]} — stop another project's dev server first`), { code: "EADDRINUSE" });
}
