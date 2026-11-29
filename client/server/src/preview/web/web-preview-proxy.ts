/**
 * Web 预览代理 — /preview/web/:projectId/* → 该项目托管 dev server（127.0.0.1:port）。
 *
 * 与 PreviewProxy 的区别同 DevicePreviewProxy：上游是 WebPreviewManager 自己 spawn 的
 * loopback dev server（不做 SSRF 解析，纪律 = 绝不转发请求方提供的主机）。
 * vite 会话以 --base 启动 → 前缀保留转发；generic 会话剥前缀。
 * WS upgrade（vite HMR）直通，连接数记账为 viewers（回收策略的"有人在看"信号）；升级后代理每 30 s 向浏览器写一枚 ping 保活
 * （`ws-keepalive.ts`：后台标签页里 vite 自己的心跳被节流、Cloudflare ~100 s 空闲就断、vite 切回前台 `location.reload()`，Ethan 2026-10-24）。
 * 鉴权在 http.ts / main.ts 上游完成；挂载必须先于 PreviewProxy（模式冲突）。
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createLogger } from "../../log.js";
import { PREVIEW_EXPIRED_PAGE } from "@genkiai-studio/shared/preview-expired-page";
import { scriptLiteral, scriptNonce, selfContainedPageCsp } from "../inline-page.js";
import { triggerFields, type WebPreviewManager } from "./web-preview-manager.js";
import type { DeviceTrigger } from "../device/device-preview-manager.js";
import { normalizeHttpPath, type HttpTiming } from "../../http-slow.js";
import { WS_KEEPALIVE_MS, WsKeepaliveTransform } from "./ws-keepalive.js";

const log = createLogger("web-preview");

const PATH_RE = /^\/preview\/web\/([^/]+)(\/.*)?$/;
/** 转发响应上强制的沙箱策略 —— 与 web 面板里那个 iframe 的 sandbox 属性同一组能力（PreviewPane.tsx），故面板内行为不变。 */
export const WEB_PREVIEW_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals";

/** 能力路径：/preview/web/:pid/:nonce/…（nonce = 项目级 128-bit hex，免 cookie 鉴权；重起 dev server 不换，Reset access 才换）。 */
const NONCE_REST_RE = /^\/([a-f0-9]{32})(\/.*)?$/;

/** 上游（本机 dev server）空闲超时：请求发出后、或响应流中间，这么久没有一个字节 ⇒ 断掉并写一行 WARN（行上的 `timeoutMs` 就是它）。
 *  生产写死 30 s，不读环境；冒烟经构造选项注入短值。 */
export const WEB_PREVIEW_UPSTREAM_TIMEOUT_MS = 30_000;

/** 转发一条请求要的会话事实，由 manager 的 `upstreamOf()` 一次给齐：pid 与起这段会话的触发方进失败 WARN（T324），反代不摸 manager 的私有状态。 */
type ResolvedUpstream = { projectId: string; port: number; outPath: string; nonce: string; pid: number | null; trigger: DeviceTrigger | null };

/** 拿着凭证打开预览、dev server 不在时由这里起：没有登录身份（能力路径不经 cookie 鉴权），只记入口。 */
const LINK_TRIGGER: DeviceTrigger = { source: "internal", user: null, connId: null, via: "preview-link" };

/** 上游请求前剥掉会把 Studio 会话泄露给被预览应用的头（与 PreviewProxy 同款纪律）。
 *  origin 也剥：沙箱 iframe 发 `Origin: null`，vite 6+ 的 CORS/WS origin 校验会拒收；
 *  上游是本机自管 loopback dev server，无跨站攻击面，无 origin = 非浏览器客户端待遇放行。 */
function stripSensitiveRequestHeaders(headers: Record<string, string | string[] | undefined>): void {
  for (const k of Object.keys(headers)) {
    const lk = k.toLowerCase();
    if (lk === "cookie" || lk === "authorization" || lk === "proxy-authorization" || lk === "origin") delete headers[k];
  }
}

function isBlockedResponseHeader(lowerKey: string): boolean {
  // 缓存头一并剥掉：经 Referer 回路由的响应以 Studio 自己的源路径返回，若沿用 dev server 的 cache-control / etag，
  // 浏览器会把被预览应用的内容按 Studio 资源缓存。统一下面改回 no-store。
  return (
    lowerKey === "set-cookie" ||
    lowerKey === "x-frame-options" ||
    lowerKey === "content-security-policy" ||
    // R6-C9 · Clear-Site-Data 作用于整个可注册域（rsi.am 不在 PSL 上），浏览器在网络层处理、强制 CSP sandbox 拦不住：
    // 被预览项目的 dev server 回这个头，就能清掉打开预览链接那个人在 *.rsi.am 全站的 cookie 并注销 Studio 的推送 SW。
    // 预览链接（capability 路径）无需登录即可打开，受害者可以是任何人。和 relay 对 Set-Cookie 的域级拦截同口径，补上删除这条路。
    lowerKey === "clear-site-data" ||
    lowerKey === "cache-control" ||
    lowerKey === "etag" ||
    lowerKey === "last-modified" ||
    lowerKey === "expires" ||
    lowerKey === "pragma" ||
    lowerKey === "age"
  );
}

export class WebPreviewProxy {
  private readonly upstreamTimeoutMs: number;
  constructor(private manager: WebPreviewManager, options: { upstreamTimeoutMs?: number } = {}) {
    this.upstreamTimeoutMs = options.upstreamTimeoutMs ?? WEB_PREVIEW_UPSTREAM_TIMEOUT_MS;
  }

  matches(url: string): boolean {
    return PATH_RE.test(url);
  }

  projectIdOf(url: string): string | null {
    const m = url.match(PATH_RE);
    return m ? decodeURIComponent(m[1]!) : null;
  }

  /** 能力路径（带合法格式 nonce）→ 上游 http.ts/main.ts 直接放行，鉴权由 nonce 匹配完成。 */
  isCapabilityPath(url: string): boolean {
    const m = url.split("?")[0]!.match(PATH_RE);
    return !!m && NONCE_REST_RE.test(m[2] ?? "");
  }

  private resolve(url: string): ResolvedUpstream | null {
    const m = url.match(PATH_RE);
    if (!m) return null;
    const projectId = decodeURIComponent(m[1]!);
    const nm = (m[2] ?? "").match(NONCE_REST_RE);
    if (!nm) return null; // 非能力路径不转发（裸路径只有等待页/__status，走上游 cookie 鉴权）
    const upstream = this.manager.upstreamOf(projectId);
    if (!upstream || upstream.nonce !== nm[1]) return null; // nonce 不符 = 无凭证
    // prefixed（vite --base 含 nonce）：dev server 期望完整前缀路径，原样转发；stripped：剥前缀
    const outPath = upstream.pathMode === "prefixed" ? url : nm[2] || "/";
    return { projectId, port: upstream.port, outPath, nonce: nm[1]!, pid: upstream.pid ?? null, trigger: upstream.trigger ?? null };
  }

  /** `trigger`：已过 cookie 鉴权的人（裸根 HTML 请求后台自启的触发方）；能力路径不经登录 ⇒ null（它也走不到自启那一支）。 */
  handleHttp(req: IncomingMessage, res: ServerResponse, trigger: DeviceTrigger | null, timing?: HttpTiming): void {
    const url = req.url ?? "";
    const m = url.match(PATH_RE);
    const projectId = m ? decodeURIComponent(m[1]!) : null;
    const rest = (m?.[2] ?? "/").split("?")[0];

    // 会话状态端点（自启动等待页轮询用；鉴权已在上游完成）
    if (projectId && rest === "/__status") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ session: this.manager.sessionInfoOf(projectId) }));
      return;
    }

    const resolved = this.resolve(url);
    if (!resolved) {
      // 2026-10-23 · nonce 就是这个项目此刻的凭证、只是 dev server 不在 / 在起 / 起失败：页面导航给等待页（不在就顺手起），
      // 别的请求（资产、接口、vite 的重连探测）回 503 让它稍后再试。凭证跨重起保留，开着的标签页等它起来自己回到应用。
      const keyNonce = projectId ? ((m?.[2] ?? "").match(NONCE_REST_RE)?.[1] ?? null) : null;
      if (projectId && keyNonce && this.manager.holdsKey(projectId, keyNonce)) {
        if (req.method === "GET" && (req.headers.accept ?? "").includes("text/html")) {
          const session = this.manager.sessionInfoOf(projectId);
          if (!session) void this.manager.ensure(projectId, LINK_TRIGGER).catch(() => {});
          const nonce = scriptNonce();
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": selfContainedPageCsp(nonce) });
          res.end(linkWaitingPage(session?.status === "error", nonce));
          return;
        }
        res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", "retry-after": "2" });
        res.end(JSON.stringify({ code: "device_not_running", message: "Dev server is not ready" }));
        return;
      }
      // 能力路径但 nonce 不符 → 404（不泄露会话存在性；与 http.ts 项目不存在那一支同一个回应）
      if (this.isCapabilityPath(url)) {
        this.rejectCapabilityPath(req, res);
        return;
      }
      // 裸根路径的 HTML 请求（已过 cookie 鉴权）→ 全自动：后台触发 ensure，返回自轮询
      // 等待页，就绪后跳转到 nonce 能力路径进入应用。新标签打开靠这页零逻辑自启动。
      if (projectId && trigger && (rest === "/" || rest === "") && (req.headers.accept ?? "").includes("text/html")) {
        void this.manager.ensure(projectId, trigger).catch(() => {});
        const nonce = scriptNonce();
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": selfContainedPageCsp(nonce) });
        res.end(startingPage(projectId, nonce));
        return;
      }
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "device_not_running", message: "Dev server is not running for this project" }));
      return;
    }
    this.forward(req, res, resolved, timing);
  }

  /**
   * 能力路径但凭证不对（nonce 不符，或 http.ts 判项目不存在）→ 404。两种情况必须是同一个回应：HTML / JSON 之别
   * 会把「项目存在」泄露给匿名方。
   * 2026-10-23（Ethan：Reset Access 之后刷新旧标签页只看到一坨 JSON）：页面导航（GET + Accept text/html）回与 Space 接入端
   * `PreviewGate` 同一张「This preview needs a fresh link」页（shared `PREVIEW_EXPIRED_PAGE`：地球菜单 → Open URL 的指引动画，
   * 无脚本、不带链接、不认项目）。资产 / 接口 / 非导航请求照旧回 JSON `no_session`。
   */
  rejectCapabilityPath(req: IncomingMessage, res: ServerResponse): void {
    if (req.method === "GET" && (req.headers.accept ?? "").includes("text/html")) {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": selfContainedPageCsp(scriptNonce()) });
      res.end(PREVIEW_EXPIRED_PAGE);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "no_session", message: "Not found" }));
  }

  /**
   * 2026-09-11（Ethan：Space 上预览一律新标签打开，不再依赖 iframe）· **按 Referer 回路由**。
   * 非 vite 框架走「剥前缀」模式（web-app-detect `pathMode`）：应用里的绝对路径资产 / 接口
   * （`/_next/…`、`/static/…`、`/api/…`）从浏览器发出时落在 Studio 根上，而不是能力路径下 —— 从前
   * 这些请求被 Studio 自己的路由 / SPA 兜底吃掉，Next 项目在预览里就是一张白纸。
   * 浏览器在同源请求上会带完整 Referer（默认 strict-origin-when-cross-origin 只对跨源裁到 origin），
   * 预览页的 Referer 正是 `/preview/web/<pid>/<nonce>/…` —— nonce 在里面，它就是凭证，与能力路径同一信任级；
   * 再要求 Referer 的 host 与本请求 Host 一致（relay 把 Host 改写成公网形态、浏览器的 Referer 也是公网形态）。
   * 两种去向：
   *  · 子资源（脚本 / 样式 / 图片 / fetch）→ 原路径直转该会话的 dev server；
   *  · 顶层导航（应用内 `<a href="/about">` / `location.href` / 表单提交）→ **307** 到 `/preview/web/<pid>/<nonce>/about?…`，
   *    让 nonce 留在地址栏，下一跳的资产才继续带得上能捞回来的 Referer（直接转发的话下一跳 Referer 就是 `/about`，链就断了）；
   *    307 而不是 302（AUDIT 40db3e75 #2）：302 会让浏览器把表单 POST 改成 GET、丢掉 body，307 保方法与体。
   * 不做的：WS upgrade 不带 Referer（Origin 与 Studio 自己的 /ws 同源分不开），剥前缀模式下 HMR 不走这条，刷新即可。
   */
  refererSession(req: IncomingMessage): { projectId: string; nonce: string; port: number; pathMode: "prefixed" | "stripped"; pid: number | null; trigger: DeviceTrigger | null } | null {
    const raw = req.headers.referer;
    if (!raw || typeof raw !== "string") return null;
    let ref: URL;
    try { ref = new URL(raw); } catch { return null; }
    if (!req.headers.host || ref.host !== req.headers.host) return null;
    const m = ref.pathname.match(PATH_RE);
    if (!m) return null;
    const nm = (m[2] ?? "").match(NONCE_REST_RE);
    if (!nm) return null;
    const projectId = decodeURIComponent(m[1]!);
    const upstream = this.manager.upstreamOf(projectId);
    if (!upstream || upstream.nonce !== nm[1]) return null;
    return { projectId, nonce: nm[1]!, port: upstream.port, pathMode: upstream.pathMode, pid: upstream.pid ?? null, trigger: upstream.trigger ?? null };
  }

  /** 非 /preview/ 路径 + Referer 指向活会话 ⇒ 接管（true）；否则不碰（false，交给后面的路由）。 */
  handleRefererRouted(req: IncomingMessage, res: ServerResponse, session = this.refererSession(req), timing?: HttpTiming): boolean {
    const url = req.url ?? "";
    if (!session || url.startsWith("/preview/")) return false;
    const dest = String(req.headers["sec-fetch-dest"] ?? "").toLowerCase();
    const mode = String(req.headers["sec-fetch-mode"] ?? "").toLowerCase();
    const navigate = dest === "document" || dest === "iframe" || mode === "navigate" || (!dest && !mode && (req.headers.accept ?? "").includes("text/html"));
    if (navigate) {
      const q = url.indexOf("?");
      const pathOnly = q >= 0 ? url.slice(0, q) : url;
      const search = q >= 0 ? url.slice(q) : "";
      const location = `/preview/web/${encodeURIComponent(session.projectId)}/${session.nonce}${pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`}${search}`;
      this.manager.touch(session.projectId);
      log.debug("web preview referer navigation redirected", { projectId: session.projectId, path: pathOnly, location });
      res.writeHead(307, { location, "cache-control": "no-store" });
      res.end();
      return true;
    }
    log.debug("web preview referer routed", { projectId: session.projectId, path: url.split("?")[0] });
    // 剥前缀会话：dev server 期望的就是根路径原样；带前缀（vite --base）会话：前缀外的绝对路径由 vite 自己决定（通常 404）
    this.forward(req, res, { projectId: session.projectId, port: session.port, outPath: url, nonce: session.nonce, pid: session.pid, trigger: session.trigger }, timing);
    return true;
  }

  /** 真正的转发（能力路径与 Referer 回路由共用；请求头脱敏、响应头反嵌剥除、通配 CORS 同一套纪律）。
   *  活跃记账（`touch`）也收在这里（AUDIT 40db3e75 #3：抽函数时曾把能力路径直达的 touch 丢了 ⇒ 无 viewer 的会话会被当闲置回收）。 */
  private forward(req: IncomingMessage, res: ServerResponse, resolved: ResolvedUpstream, timing?: HttpTiming): void {
    this.manager.touch(resolved.projectId);
    // 沙箱 iframe = opaque origin（Origin: null）：模块脚本一律按 CORS 取——
    // 能力路径本身就是凭证（无 cookie 语义），放开通配 CORS 是安全的
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": (req.headers["access-control-request-headers"] as string) || "*",
        "access-control-max-age": "86400",
      });
      res.end();
      return;
    }

    const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: `127.0.0.1:${resolved.port}` };
    delete headers["accept-encoding"];
    stripSensitiveRequestHeaders(headers);

    // T312 ② · 慢行拆成 dev server 的首字节（upstreamMs：发出请求到收到响应头）与其余（localMs：读体、转写、往回流）
    const tUp = Date.now();
    let upstreamMs: number | null = null;
    let upstreamStatus = 0;
    if (timing) {
      timing.slowFields = () => {
        const up = upstreamMs ?? Date.now() - tUp;
        return { upstreamMs: up, upstreamStatus, localMs: Math.max(0, Date.now() - timing.t0 - up) };
      };
    }
    // 这条请求的终局只定一次（review#1 2026-10-25 #1 / #2）：失败行与记账恰一次；凭证换了的主动切断、客户端先走的取消都不是上游失败，不写行不记账
    let settled = false;
    // 放行即登记：Reset Access 换 nonce 时，正在流的响应（SSE / 长响应）也要当场断，不只是之后的新请求 404
    const release = this.manager.admitNonceLink(resolved.projectId, () => {
      settled = true;
      upstream.destroy();
      res.destroy();
    });
    res.on("close", () => {
      release();
      if (settled) return;
      settled = true;
      // 客户端在收尾之前先走了（关标签 / 取消 fetch）：掐掉还在等的上游 —— 不然之后的超时会被记成「回了 502」，而对面早没人了
      if (!res.writableFinished && !upstream.destroyed) upstream.destroy();
    });
    const upstream = http.request(
      { host: "127.0.0.1", port: resolved.port, path: resolved.outPath, method: req.method, headers },
      (upRes) => {
        upstreamMs = Date.now() - tUp;
        upstreamStatus = upRes.statusCode ?? 0;
        // 上游回了头、半路断了（dev server 重启 / 崩）：这个错落在 upRes 上而不是 upstream 上 —— 同一处收口，不然客户端挂着等、行与账都没有
        upRes.on("error", (e: NodeJS.ErrnoException) => fail(e.code === "ECONNRESET" && e.message === "aborted" ? new Error("web preview upstream closed mid-response") : e));
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lk = k.toLowerCase();
          if (v === undefined || isBlockedResponseHeader(lk) || lk === "access-control-allow-origin") continue;
          outHeaders[k] = v;
        }
        outHeaders["access-control-allow-origin"] = "*";
        // 被预览的应用是项目里的代码（成员 / AI 写的），却以 Studio 自己的源返回 —— 强制沙箱（不含 allow-same-origin）让它无论怎么
        // 被打开（面板里的沙箱 iframe、直接点能力路径链接、系统浏览器）都落在 opaque origin：读不到 Studio 的 localStorage 令牌，
        // 也带不上会话 cookie。只靠嵌它的那个 iframe 的 sandbox 属性不够：能力路径被顶层打开时没有那层 iframe。
        outHeaders["content-security-policy"] = WEB_PREVIEW_SANDBOX_CSP;
        // 预览内容是 dev server 的动态产物，不以 Studio 资源语义缓存。
        outHeaders["cache-control"] = "no-store";
        res.writeHead(upRes.statusCode ?? 502, outHeaders);
        upRes.pipe(res);
      },
    );
    upstream.setTimeout(this.upstreamTimeoutMs, () => upstream.destroy(new Error("web preview upstream timeout")));
    // T324 · 失败行在这一层就写全「哪条 / 等了多久 / 对哪个 dev server / 回了什么 / 谁开的」：上游回头之后再空闲到超时（或半路断）的形状走 `res.destroy()`，
    // 不触发 finish ⇒ http 层的慢行不出，读日志的人只有这一行。path 与 http slow 同一套抹 id 规则（nonce 是凭证，不进日志）。
    // 会话级的账交给 manager（`noteProxyFailure`），进这段会话 `web session terminated` 的 proxyFailures。
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      const responded = res.headersSent ? "destroyed" : "502";
      log.warn("web preview proxy failed", {
        projectId: resolved.projectId,
        err: err.message,
        path: normalizeHttpPath(req.url ?? resolved.outPath),
        method: req.method ?? "GET",
        waitedMs: Date.now() - tUp,
        timeoutMs: this.upstreamTimeoutMs,
        upstreamPort: resolved.port,
        ...(upstreamStatus ? { upstreamStatus } : {}),
        pid: resolved.pid,
        responded,
        ...(timing?.rid ? { rid: timing.rid } : {}),
        ...triggerFields(resolved.trigger),
      });
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "device_helper_failed", message: err.message }));
      } else {
        res.destroy();
      }
      if (!upstream.destroyed) upstream.destroy();
      // 记账放在行与回应之后、并兜住：账（含 pidfile 写穿）出错不许连坐这一行 WARN 与 502（grade#2 A3）
      try {
        this.manager.noteProxyFailure(resolved.projectId, err.message, resolved.pid);
      } catch (e) {
        log.warn("web preview proxy failure not accounted", { projectId: resolved.projectId, pid: resolved.pid, err: e instanceof Error ? e.message : String(e) });
      }
    };
    upstream.on("error", fail);
    req.pipe(upstream);
  }

  /** WS upgrade（vite HMR）：直通 + viewers 记账。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const resolved = this.resolve(req.url ?? "");
    if (!resolved) return false;
    const { projectId, port, outPath, nonce } = resolved;

    const upHeaders: Record<string, string | string[] | undefined> = { ...req.headers, host: `127.0.0.1:${port}` };
    stripSensitiveRequestHeaders(upHeaders);

    // 放行即登记（上游应答之前）：Reset Access 换 nonce 时，还在等上游的升级也当场断；升级回来那一刻再核一次 nonce 还是不是这个项目的
    const release = this.manager.admitNonceLink(projectId, () => {
      upstream.destroy();
      socket.destroy();
    });
    // 访客在握手期就走了：放掉 nonce 登记的同时掐掉还没回包的上游请求；万一上游紧接着升级回来，下面按 socket.destroyed 拒掉 ——
    // 不然迟到的升级会起保活计时器、记一个永远不减的 viewer（idle 回收从此被它卡住；review#6 2026-10-24 #1，与 relay 的同一道闸）
    socket.on("close", () => {
      release();
      if (!upstream.destroyed) upstream.destroy();
    });
    const upstream = http
      .request({ host: "127.0.0.1", port, path: outPath, method: "GET", headers: upHeaders })
      .on("upgrade", (upRes, upSocket, upHead) => {
        if (socket.destroyed || this.manager.upstreamOf(projectId)?.nonce !== nonce) {
          upSocket.destroy();
          socket.destroy();
          return;
        }
        const lines = ["HTTP/1.1 101 Switching Protocols"];
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (k.toLowerCase() === "set-cookie") continue;
          if (Array.isArray(v)) for (const vv of v) lines.push(`${k}: ${vv}`);
          else if (v !== undefined) lines.push(`${k}: ${v}`);
        }
        socket.write(lines.join("\r\n") + "\r\n\r\n");
        // 上游 → 浏览器经保活变换（帧边界上插 ping）；upHead 是 101 之后已到的字节，同样要过它，帧边界才数得对
        const keepalive = new WsKeepaliveTransform();
        keepalive.pipe(socket);
        if (upHead.length) keepalive.write(upHead);
        upSocket.pipe(keepalive);
        if (head.length) upSocket.write(head);
        socket.pipe(upSocket);
        const pinger = setInterval(() => keepalive.ping(), WS_KEEPALIVE_MS);
        this.manager.viewerAttached(projectId);
        let detached = false;
        const kill = (): void => {
          clearInterval(pinger);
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
}

/** 自启动等待页：后台 ensure 已触发，轮询 __status——ready → 原地 reload 进入应用；error → 显示原因 + 重试。 */
function startingPage(projectId: string, nonce: string): string {
  const pid = scriptLiteral(projectId);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Dev server</title>
<style>
  html, body { margin: 0; height: 100%; background: #0b0d10; color: #8a93a0; font: 13px/1.6 system-ui; }
  #box { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; text-align: center; padding: 24px; }
  .spin { width: 22px; height: 22px; border: 2px solid rgba(255,255,255,0.15); border-top-color: #34d3a6; border-radius: 50%; animation: r 0.8s linear infinite; }
  @keyframes r { to { transform: rotate(360deg); } }
  #err { color: #e7eaee; white-space: pre-wrap; word-break: break-word; max-width: 520px; display: none; }
  button { display: none; font: 500 13px system-ui; color: #0b0d10; background: #34d3a6; border: 0; border-radius: 8px; padding: 8px 18px; }
</style>
</head>
<body>
<div id="box">
  <div class="spin" id="spin"></div>
  <div id="text">Starting dev server…</div>
  <div id="err"></div>
  <button id="retry">Retry</button>
</div>
<script nonce="${nonce}">
(function () {
  var pid = ${pid};
  function poll() {
    fetch("__status", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var s = d.session;
        if (s && s.status === "ready" && s.nonce) { location.replace(s.nonce + "/"); return; }
        if (s && s.status === "ready") { location.reload(); return; }
        if (s && s.status === "error") {
          var noApp = s.errorCode === "web_no_app";
          document.getElementById("spin").style.display = "none";
          document.getElementById("text").textContent = noApp ? "No web app in this project yet" : "Dev server failed to start";
          var err = document.getElementById("err");
          err.style.display = "block";
          err.textContent = noApp ? "Once GenkiAI creates a frontend, it will show up here automatically." : (s.error || "");
          document.getElementById("retry").style.display = "block";
          document.getElementById("retry").textContent = noApp ? "Check again" : "Retry";
          return;
        }
        setTimeout(poll, 1500);
      })
      .catch(function () { setTimeout(poll, 2500); });
  }
  document.getElementById("retry").addEventListener("click", function () {
    fetch("/api/projects/" + encodeURIComponent(pid) + "/web-preview/start", { method: "POST", credentials: "same-origin" }).catch(function () {});
    document.getElementById("spin").style.display = "";
    document.getElementById("text").textContent = "Starting dev server…";
    document.getElementById("err").style.display = "none";
    this.style.display = "none";
    setTimeout(poll, 1500);
  });
  setTimeout(poll, 1500);
})();
</script>
</body>
</html>`;
}

/**
 * 拿着凭证的等待页（2026-10-23）：dev server 在起 ⇒ 每 1.5 s 原地 reload，起来了那一下就进了应用；起失败 ⇒ 说一句、每 5 s 看一次，
 * 不替人重起（原因要在 Studio 里看，拿链接的人一遍遍重起只会一遍遍失败）。不带会话详情与日志：拿链接的人不一定是项目成员。
 */
function linkWaitingPage(failed: boolean, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Dev server</title>
<style>
  html, body { margin: 0; height: 100%; background: #0b0d10; color: #8a93a0; font: 13px/1.6 system-ui; }
  #box { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; text-align: center; padding: 24px; }
  .spin { width: 22px; height: 22px; border: 2px solid rgba(255,255,255,0.15); border-top-color: #34d3a6; border-radius: 50%; animation: r 0.8s linear infinite; }
  @keyframes r { to { transform: rotate(360deg); } }
</style>
</head>
<body>
<div id="box">
  ${failed ? "" : `<div class="spin"></div>`}
  <div>${failed ? "The dev server stopped with an error. Restart it from Studio." : "Starting dev server…"}</div>
</div>
<script nonce="${nonce}">setTimeout(function () { location.reload(); }, ${failed ? 5000 : 1500});</script>
</body>
</html>`;
}
