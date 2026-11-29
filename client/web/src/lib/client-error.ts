/**
 * 浏览器端「页面炸了」的上报口（2026-09-12 Ethan：iPad Safari 进 Space 加载一会就整页黑屏）。
 *
 * 黑屏的机制：web 此前**没有任何 ErrorBoundary**，React 树里任何一处 render / effect 抛出 ⇒ React 卸掉整棵树
 * ⇒ `#root` 空、只剩 body 底色（暗色主题就是一块黑）。人看到的是"黑屏"，日志里什么都没有 —— 服务端只知道
 * 这条连接后来断了。这里做两件事：
 *   1. `reportClientError` 把错误（消息 / 栈 / 组件栈 / UA / 版本 / 当前房间）POST 到 `/api/client-error`，
 *      服务端打一行 WARN（`client error`）—— 下次再黑，pioneer 的 pm2 日志里直接有栈；
 *   2. `installGlobalErrorReporting` 挂 window `error` / `unhandledrejection`：ErrorBoundary 只接得住 React 树里的，
 *      WS 帧归约、定时器、Promise 里的错要靠这两只。
 * 上报本身绝不能再炸：全部 try/catch、每页最多 8 条、同一条 3 秒内不重复；fetch 走 keepalive，页面正在卸载也发得出。
 */
import { useAuthStore, useProjectsStore } from "@genkiai-studio/shared";

export type ClientErrorKind = "render" | "error" | "unhandledrejection";

export interface ClientErrorReport {
  kind: ClientErrorKind;
  message: string;
  stack?: string;
  componentStack?: string;
}

const MAX_REPORTS_PER_PAGE = 8;
const DEDUPE_WINDOW_MS = 3000;
let sent = 0;
const recent = new Map<string, number>();

function describe(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) return { message: `${err.name}: ${err.message}`, stack: err.stack };
  if (typeof err === "string") return { message: err };
  try {
    return { message: JSON.stringify(err).slice(0, 500) };
  } catch {
    return { message: String(err) };
  }
}

/** 面板 / 剪贴板用的同一份「出事现场」摘要（不含票据）。 */
export function crashContext(): { version: string | null; room: string | null; ua: string; at: string } {
  let version: string | null = null;
  let room: string | null = null;
  try {
    version = useAuthStore.getState().meta?.version ?? null;
    room = useProjectsStore.getState().activeId ?? null;
  } catch {
    /* store 本身不可用时也要能上报 */
  }
  return { version, room, ua: typeof navigator === "undefined" ? "" : navigator.userAgent, at: new Date().toISOString() };
}

export function reportClientError(report: ClientErrorReport): void {
  try {
    if (sent >= MAX_REPORTS_PER_PAGE) return;
    const key = `${report.kind}|${report.message}`;
    const now = Date.now();
    const last = recent.get(key);
    if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return;
    recent.set(key, now);
    sent += 1;
    const ctx = crashContext();
    let token: string | null = null;
    try {
      token = useAuthStore.getState().token;
    } catch {
      /* ignore */
    }
    const body = JSON.stringify({
      kind: report.kind,
      message: report.message.slice(0, 600),
      stack: report.stack?.slice(0, 3000),
      componentStack: report.componentStack?.slice(0, 1500),
      url: typeof location === "undefined" ? "" : `${location.pathname}${location.search}`,
      ua: ctx.ua,
      version: ctx.version,
      room: ctx.room,
      at: ctx.at,
    });
    void fetch("/api/client-error", {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
    }).catch(() => {
      /* 上报失败不再上报 */
    });
  } catch {
    /* 绝不因上报本身再抛 */
  }
}

let installed = false;
/** 挂一次即可（main.tsx）。React 树外的错：WS onmessage 归约、setTimeout、Promise。 */
export function installGlobalErrorReporting(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (e: ErrorEvent) => {
    // 资源加载失败（img / script 404）也走 window error，但没有 message/error 字段 —— 不是代码炸
    if (!e.message && !e.error) return;
    const d = describe(e.error ?? e.message);
    reportClientError({ kind: "error", message: d.message || e.message, stack: d.stack ?? (e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined) });
  });
  window.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    const reason: unknown = e.reason;
    // 主动中止的请求（切房 / 取消上传）不是错
    if (reason instanceof Error && reason.name === "AbortError") return;
    const d = describe(reason);
    reportClientError({ kind: "unhandledrejection", message: d.message, stack: d.stack });
  });
}
