/**
 * Teams 参会（T351 B 部分 §B2 / §C4）：专用浏览器的 CDP 一侧。
 *
 * 每场会议经 `cloak-upstream.ts` 给一个专用的指纹（`mb-<会话 id>`）开一只 Chrome，这里拿整条 CDP：
 *   - 开一个标签页，在**文档起始**把机器人脚本注进每一个帧（`Page.addScriptToEvaluateOnNewDocument`；跨站的 iframe 是另一个目标，
 *     用 `Target.setAutoAttach` 接上、同样注入）。
 *   - 脚本往外发的消息走一个绑定 `__meetBotEmit`（`Runtime.addBinding`）：一条消息一个 JSON 字符串。
 *     每出现一个新的执行上下文（页面跳转）就补加一次：云浏览器的 Chrome 不会把绑定自动带到跳转后的页面。
 *   - host 给脚本下指令 = 在脚本所在的那个执行上下文里求值 `window.__meetBot.<方法>(…)`。
 *   - 麦克风 / 摄像头 / 共享屏幕的权限用 `Browser.grantPermissions` 给（云浏览器的启动参数只有指纹和代理，传不了 Chrome 的开关）。
 *     脚本本身不用真设备：它把 `getUserMedia` / `getDisplayMedia` 换成画布和静音轨。
 *   - `Page.setBypassCSP`：脚本要在会议页面里画面板（SVG 图片）和建隐藏的 iframe 量溢出，会议页面的 CSP 不该拦它。
 *
 * 「脚本在哪」：会议界面可能在主帧，也可能在某个 iframe。脚本只在它认出会议界面的那个帧里报状态，
 * host 记下最近一次报状态的（CDP 会话，执行上下文），之后的指令都发到那里。上下文没了（页面跳转）就清掉，等下一次报状态。
 *
 * 这里不认识 Teams：页面里的事都在机器人脚本里。这个类只管连接、注入、收发。
 */
import { createLogger } from "../log.js";

const log = createLogger("meetbot-browser");

export const MEETBOT_BINDING = "__meetBotEmit";
/** 一次求值的超时。 */
const CALL_TIMEOUT_MS = 15_000;

/** `ws` 包里用到的那几个口（冒烟里换成假的 CDP 端）。 */
export interface CdpSocket {
  send(data: string): void;
  close(): void;
  on(event: "message", cb: (data: unknown) => void): void;
  on(event: "close", cb: () => void): void;
  on(event: "error", cb: (err: Error) => void): void;
}

type CdpEvent = (method: string, params: Record<string, unknown>, sessionId: string | null) => void;

/** 一条 CDP 连接上的请求 / 回应 / 事件（flatten 模式：会话 id 写在消息的顶层）。 */
export class CdpClient {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly listeners = new Set<CdpEvent>();
  private closed = false;
  private readonly closeListeners = new Set<(why: string) => void>();

  constructor(private readonly socket: CdpSocket) {
    socket.on("message", (data) => this.onMessage(data));
    socket.on("close", () => this.shutdown("connection closed"));
    socket.on("error", (err) => this.shutdown(`connection error: ${err.message}`));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onEvent(cb: CdpEvent): void {
    this.listeners.add(cb);
  }

  onClose(cb: (why: string) => void): void {
    this.closeListeners.add(cb);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string | null, timeoutMs = CALL_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("the browser connection is closed"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} did not answer within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onMessage(data: unknown): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf-8") : String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg["id"] === "number") {
      const p = this.pending.get(msg["id"]);
      if (!p) return;
      this.pending.delete(msg["id"]);
      clearTimeout(p.timer);
      const error = msg["error"] as { message?: unknown } | undefined;
      if (error) p.reject(new Error(typeof error.message === "string" ? error.message : "CDP error"));
      else p.resolve((msg["result"] as Record<string, unknown>) ?? {});
      return;
    }
    if (typeof msg["method"] !== "string") return;
    const sessionId = typeof msg["sessionId"] === "string" ? msg["sessionId"] : null;
    for (const cb of this.listeners) {
      try {
        cb(msg["method"], (msg["params"] as Record<string, unknown>) ?? {}, sessionId);
      } catch (err) {
        log.warn("CDP event handler threw", { method: msg["method"], err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private shutdown(why: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    this.pending.clear();
    for (const cb of this.closeListeners) cb(why);
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      /* 已经关了 */
    }
    this.shutdown("closed by the host");
  }
}

export interface BotBrowserOptions {
  /** 已经开好的 CDP 连接（浏览器级）。 */
  cdp: CdpClient;
  /** 机器人脚本的全文。 */
  script: string;
  /** 脚本发来的一条消息（已经 `JSON.parse`）。 */
  onEmit: (msg: Record<string, unknown>) => void;
  /** 浏览器没了（连接断了、标签页崩了、被人关了）。只调一次。 */
  onGone: (why: string) => void;
}

interface Where {
  sessionId: string;
  contextId: number;
}

export class BotBrowser {
  private readonly cdp: CdpClient;
  private readonly sessions = new Set<string>();
  private pageTargetId: string | null = null;
  private where: Where | null = null;
  private gone = false;

  constructor(private readonly opts: BotBrowserOptions) {
    this.cdp = opts.cdp;
    this.cdp.onEvent((method, params, sessionId) => this.onEvent(method, params, sessionId));
    this.cdp.onClose((why) => this.fail(why));
  }

  /** 脚本此刻有没有认出会议界面（有没有地方可以发指令）。 */
  get ready(): boolean {
    return this.where !== null && !this.gone;
  }

  private fail(why: string): void {
    if (this.gone) return;
    this.gone = true;
    this.where = null;
    this.opts.onGone(why);
  }

  /** 一个页面类的目标接上之后的那一套：收绑定、文档起始注入、不受后台节流、接它的子帧。 */
  private async prepare(sessionId: string, waiting: boolean): Promise<void> {
    this.sessions.add(sessionId);
    const send = (method: string, params: Record<string, unknown> = {}) => this.cdp.send(method, params, sessionId);
    // 先接子帧：之后才出现的跨站 iframe 会停在起始处等我们注入完
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => undefined);
    await send("Runtime.enable");
    await send("Runtime.addBinding", { name: MEETBOT_BINDING });
    await send("Page.enable").catch(() => undefined);
    await send("Page.setBypassCSP", { enabled: true }).catch(() => undefined);
    await send("Page.addScriptToEvaluateOnNewDocument", { source: this.opts.script }).catch(() => undefined);
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
    if (waiting) await send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
  }

  /** 开标签页、给权限、注入脚本、打开会议链接。 */
  async start(url: string): Promise<void> {
    // 权限给这只专用浏览器的所有来源：它只用来开这一场会议
    await this.cdp.send("Browser.grantPermissions", { permissions: ["audioCapture", "videoCapture", "displayCapture"] }).catch((err: unknown) => {
      log.warn("could not grant media permissions; the page falls back to its own stand-in devices", { err: err instanceof Error ? err.message : String(err) });
    });
    await this.cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
    const created = await this.cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = typeof created["targetId"] === "string" ? created["targetId"] : "";
    if (!targetId) throw new Error("the browser did not open a tab");
    this.pageTargetId = targetId;
    const attached = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = typeof attached["sessionId"] === "string" ? attached["sessionId"] : "";
    if (!sessionId) throw new Error("the browser did not attach to the tab");
    await this.prepare(sessionId, false);
    await this.cdp.send("Page.navigate", { url }, sessionId, 30_000);
  }

  private onEvent(method: string, params: Record<string, unknown>, sessionId: string | null): void {
    if (method === "Runtime.bindingCalled") {
      if (params["name"] !== MEETBOT_BINDING || typeof params["payload"] !== "string" || !sessionId) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(params["payload"]) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      // 报状态的那个帧 = 会议界面所在的帧：之后的指令发到这里
      if (msg["t"] === "state" && typeof params["executionContextId"] === "number") this.where = { sessionId, contextId: params["executionContextId"] };
      this.opts.onEmit(msg);
      return;
    }
    if (method === "Target.attachedToTarget") {
      // 自动接上的子目标（跨站 iframe）或弹出的新标签页：同样注入
      const child = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      const info = params["targetInfo"] as { type?: unknown } | undefined;
      if (!child || this.sessions.has(child)) return;
      if (info?.type !== "iframe" && info?.type !== "page") {
        if (params["waitingForDebugger"] === true) void this.cdp.send("Runtime.runIfWaitingForDebugger", {}, child).catch(() => undefined);
        return;
      }
      void this.prepare(child, params["waitingForDebugger"] === true).catch((err: unknown) => {
        log.warn("could not prepare a child frame", { err: err instanceof Error ? err.message : String(err) });
      });
      return;
    }
    if (method === "Target.targetCreated") {
      // 会议页面自己弹出的新标签页（「在浏览器里继续」有时开新页）：接上，脚本在那里继续入会
      const info = params["targetInfo"] as { type?: unknown; targetId?: unknown; openerId?: unknown } | undefined;
      if (info?.type === "page" && typeof info.targetId === "string" && info.targetId !== this.pageTargetId && info.openerId === this.pageTargetId) {
        void this.cdp.send("Target.attachToTarget", { targetId: info.targetId, flatten: true }).catch(() => undefined);
      }
      return;
    }
    if (method === "Runtime.executionContextCreated") {
      // 页面跳转后出现了新的执行上下文：绑定再加一次。标准的 Chrome 会把绑定自动带到新页面，云浏览器的那一版不带
      // （2026-11-16 在真的云浏览器里实测：跳转之后 `typeof __meetBotEmit` 是 undefined，补加一次就恢复）。重复加没有副作用。
      // 脚本在绑定出现之前把状态类的消息排着队，所以这中间不丢。
      if (sessionId && this.sessions.has(sessionId)) void this.cdp.send("Runtime.addBinding", { name: MEETBOT_BINDING }, sessionId).catch(() => undefined);
      return;
    }
    if (method === "Runtime.executionContextDestroyed" || method === "Runtime.executionContextsCleared") {
      const w = this.where;
      if (!w || w.sessionId !== sessionId) return;
      if (method === "Runtime.executionContextsCleared" || params["executionContextId"] === w.contextId) this.where = null;
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const child = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      this.sessions.delete(child);
      if (this.where?.sessionId === child) this.where = null;
      return;
    }
    if (method === "Target.targetDestroyed" && params["targetId"] === this.pageTargetId) {
      this.fail("the meeting tab was closed");
      return;
    }
    if (method === "Inspector.targetCrashed" || method === "Target.targetCrashed") this.fail("the meeting tab crashed");
  }

  /**
   * 给脚本下一条指令：在会议界面所在的帧里求值 `window.__meetBot.<method>(…args)`。
   * 脚本还没认出会议界面 ⇒ 返回 `undefined`（调用方当作这条没送到）。`userGesture` = 这次求值算一次用户手势（恢复音频上下文、点按钮要它）。
   */
  async call(method: string, args: readonly unknown[] = [], opts: { userGesture?: boolean; awaitPromise?: boolean; timeoutMs?: number } = {}): Promise<unknown> {
    const w = this.where;
    if (!w || this.gone) return undefined;
    if (!/^[a-zA-Z]+$/.test(method)) throw new Error("bad bot method name");
    const expression = `(() => { const b = window.__meetBot; if (!b || typeof b.${method} !== "function") return { __missing: true }; return b.${method}(...${JSON.stringify(args)}); })()`;
    let res: Record<string, unknown>;
    try {
      res = await this.cdp.send(
        "Runtime.evaluate",
        { expression, contextId: w.contextId, returnByValue: true, awaitPromise: opts.awaitPromise === true, userGesture: opts.userGesture === true },
        w.sessionId,
        opts.timeoutMs ?? CALL_TIMEOUT_MS,
      );
    } catch (err) {
      // 上下文刚好没了（页面在跳转）：这条没送到
      if (this.where === w && /context|target|session/i.test(err instanceof Error ? err.message : "")) this.where = null;
      throw err;
    }
    if (res["exceptionDetails"]) {
      const d = res["exceptionDetails"] as { text?: unknown; exception?: { description?: unknown } };
      throw new Error(`the bot script threw in ${method}: ${String(d.exception?.description ?? d.text ?? "unknown").slice(0, 300)}`);
    }
    const value = (res["result"] as { value?: unknown } | undefined)?.value;
    if (value && typeof value === "object" && (value as { __missing?: unknown }).__missing === true) return undefined;
    return value;
  }

  /** 关掉这只专用的浏览器。 */
  async close(): Promise<void> {
    this.gone = true;
    this.where = null;
    if (!this.cdp.isClosed) await this.cdp.send("Browser.close", {}, null, 5_000).catch(() => undefined);
    this.cdp.close();
  }
}
