import { requestTaskFocus, requestWorkspaceNavigation, useWorkspaceRequest } from "./workspace-navigation.js";
/**
 * 浏览器通知（Web Push）客户端侧：sw 注册、订阅开关、深链处理。
 * 通知内容与 iOS 完全一致（服务端同一个 PushNote 扇出到 APNs + Web Push）。
 *
 * 开关状态 = Notification.permission × 本地 opt-in 标记 × 实际订阅：
 * 浏览器可能轮换订阅端点，故每次启动（已 opt-in 且已授权时）静默重订阅一次，
 * 服务端 upsert 保证端点最新。
 */
import { api, requestNotificationNav, setChatView, TASK_ROW_ID_RE, useAuthStore } from "@genkiai-studio/shared";
import { create } from "zustand";
import { STUDIO_PATH } from "./node-admin.js";

/** "1" = 本站点开着；"0" = 本站点上关过（2026-10-03 起关闭写 "0"，自动搬迁不碰它）；没有 = 本站点还没表过态 */
const OPTIN_KEY = "genkiai.webpush.on";

export type WebPushState = "unsupported" | "denied" | "on" | "off";

export function webPushSupported(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function optFlag(): string | null {
  try {
    return localStorage.getItem(OPTIN_KEY);
  } catch {
    return null;
  }
}

function optedIn(): boolean {
  return optFlag() === "1";
}

function setOptedIn(on: boolean): void {
  try {
    localStorage.setItem(OPTIN_KEY, on ? "1" : "0");
  } catch {
    /* 私隐模式等：开关退化为会话内有效 */
  }
}

/**
 * 2026-10-03 · 页面上直接看得见的推送异常（此前只写一行控制台，人只知道「浏览器收不到」）：
 * - `failed`：本站点开着，但启动时登记失败（或自动搬迁失败）—— 值是失败原因；
 * - `otherSite`：本站点没表过态、这个人在**别的站点**（Origin）还开着通知，本站还没授权 —— 搬过来得点一下。
 *   迁域时就是这样：旧站的订阅照常投递，可旧站的 sw 只认旧站的标签页，点通知总是新开一页。
 * 由 `WebPushNotice`（components/common）渲染在吐司层。
 */
export const useWebPushNotice = create<{ failed: string | null; otherSite: string | null }>(() => ({ failed: null, otherSite: null }));

const reasonOf = (err: unknown): string => (err instanceof Error && err.message ? err.message : String(err));

export function webPushState(): WebPushState {
  if (!webPushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return Notification.permission === "granted" && optedIn() ? "on" : "off";
}

/** 构建时注入：`public/sw.js` 的内容哈希（vite.config.ts）。不经 Vite 的运行（tsx 探针）没有它。 */
declare const __SW_VERSION__: string | undefined;

/** SW 的注册地址带 sw.js 的内容哈希。浏览器看到注册地址变了就换上新 SW。
 *  不能只靠服务端对 sw.js 发 no-cache（`static-cache.ts`）：Cloudflare 上 `/sw.js` 还缓存着改名前的旧版（源站当时发一年 immutable），
 *  Restart services 先原地重建 web/dist、后重启 Studio，空档里旧进程照样给新地址发一年 immutable。地址跟着内容走，缓存下来的也是这份内容。 */
const SW_URL = `/sw.js?v=${typeof __SW_VERSION__ === "string" ? __SW_VERSION__ : "dev"}`;

async function swRegistration(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register(SW_URL);
  await navigator.serviceWorker.ready;
  return reg;
}

async function subscribeAndRegister(reg: ServiceWorkerRegistration): Promise<void> {
  const { key } = await api.webPushKey();
  const opts = { userVisibleOnly: true, applicationServerKey: b64uToBytes(key) } as const;
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    // applicationServerKey 换过（服务端重建密钥）→ 旧订阅作废重订。
    // 读不到 key 的浏览器（Safari/旧 Firefox 返回 null）不能当"匹配"跳过——直接重
    // subscribe：同 key 幂等返回原订阅，异 key 抛 InvalidStateError → 撤旧重订
    const cur = sub.options.applicationServerKey ? bytesToB64u(sub.options.applicationServerKey) : null;
    if (cur !== null && cur !== key) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    } else if (cur === null) {
      try {
        sub = await reg.pushManager.subscribe(opts);
      } catch {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }
  }
  sub ??= await reg.pushManager.subscribe(opts);
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error("subscription missing keys");
  await api.webPushSubscribe({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
  useWebPushNotice.setState({ failed: null, otherSite: null });
}

/** 开启通知：请求权限 → 订阅 → 服务端登记。返回最终状态（denied = 用户拒绝/浏览器封禁）。 */
export async function enableWebPush(): Promise<WebPushState> {
  if (!webPushSupported()) return "unsupported";
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return perm === "denied" ? "denied" : "off";
  const reg = await swRegistration();
  await subscribeAndRegister(reg);
  setOptedIn(true);
  return "on";
}

/** 关闭通知：撤订阅 + 服务端注销（权限保留，重开不再弹授权框）。 */
export async function disableWebPush(): Promise<void> {
  setOptedIn(false);
  useWebPushNotice.setState({ failed: null, otherSite: null });
  if (!webPushSupported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/sw.js");
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      await api.webPushUnsubscribe(sub.endpoint).catch(() => {});
      await sub.unsubscribe();
    }
  } catch {
    /* 撤订失败不阻塞开关：服务端投递遇 410 会自清 */
  }
}

// T126 的手动 pruneOtherWebPush 已退役（2026-08-25 四调，用户指令）：站点级清理改为全自动——
// 订阅登记（enable / 启动静默重订阅）时服务端按登记站点清掉同人其他站点的订阅，
// 「哪个浏览器在使用就只保留当前激活的站」；同站点多设备互不影响。见 http.ts /api/web-push/subscribe。

/** 启动装配：已开启则静默重订阅（端点保鲜），并挂 sw 消息监听（通知点击深链）。
 *  登录后调用（订阅登记需要 Bearer）。 */
export function initWebPush(): void {
  if (!webPushSupported()) return;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const data = e.data as { type?: string; projectId?: string | null; tab?: string | null; view?: string | null; row?: string | null } | null;
    if (data?.type === "genkiai:open") {
      // 先回 sw 一声「接住了」（sw.js askToOpen）：sw 时限内收不到就把这个标签页导到 `/?p=` 深链，旧页面 / 没挂上监听的页面照样进得了项目
      e.ports?.[0]?.postMessage({ type: "genkiai:opened" });
      openInExistingTab(data.projectId ?? null, data.tab ?? null, data.row ?? null, data.view ?? null);
    }
    // sw 在站点关闭期间自续订（pushsubscriptionchange）→ 有窗口活着时立即补登记
    if (data?.type === "genkiai:resubscribed" && useAuthStore.getState().token) void resubscribeQuietly();
  });
  // 关键：client message queue 默认不启用——只 addEventListener 不会开始派发，
  // 必须 startMessages()（或设 onmessage），否则 sw 的 notificationclick postMessage 永远堵在队列里
  navigator.serviceWorker.startMessages?.();
  if (!useAuthStore.getState().token) return; // 订阅登记需要 Bearer；未登录只挂消息监听
  void (async () => {
    const perm = Notification.permission;
    // 本站点上关过 / 浏览器封了：什么都不做
    if (optFlag() === "0" || perm === "denied") return;
    if (optedIn() && perm === "granted") return void (await registerOnStartup());
    // opt-in 的事实源自愈：localStorage 被禁（私隐模式）时 flag 写不进去，
    // 但活订阅存在 + 已授权 = 用户开过 —— 以订阅为准补 flag，别让 UI 与推送状态劈叉
    if (perm === "granted" && (await hasLiveSubscription())) {
      setOptedIn(true);
      return void (await registerOnStartup());
    }
    // 本站点还没表过态：这个人在别的站点开着通知（迁域）⇒ 本站已授权就直接搬过来（登记即清掉旧站那条），
    // 没授权就提示出来、等人点（授权框要用户手势）
    const otherSite = await otherSiteWithSubscription();
    if (!otherSite) return;
    if (perm !== "granted") return void useWebPushNotice.setState({ otherSite });
    if (await registerOnStartup()) setOptedIn(true);
  })();
}

/** 启动时登记一次（端点保鲜 / 自动搬迁）；失败不再只写控制台，交给 `useWebPushNotice` 显示出来。 */
async function registerOnStartup(): Promise<boolean> {
  try {
    await subscribeAndRegister(await swRegistration());
    return true;
  } catch (err) {
    console.warn("[webpush] register failed", err);
    useWebPushNotice.setState({ failed: reasonOf(err) });
    return false;
  }
}

/** 本人在别的站点（Origin）还有订阅时返回其中一个；查不到 / 出错一律 null（这只是个提示，不拦启动）。 */
async function otherSiteWithSubscription(): Promise<string | null> {
  try {
    const { otherSites } = await api.webPushStatus(null);
    return otherSites[0] ?? null;
  } catch {
    return null;
  }
}

async function hasLiveSubscription(): Promise<boolean> {
  try {
    const reg = await navigator.serviceWorker.getRegistration("/sw.js");
    return !!(await reg?.pushManager.getSubscription());
  } catch {
    return false;
  }
}

/** sw 自续订后的补登记：此时页面开着、开关本就是开的，失败只记控制台（下次启动的登记会把它显示出来）。 */
async function resubscribeQuietly(): Promise<void> {
  try {
    const reg = await swRegistration();
    await subscribeAndRegister(reg);
  } catch (err) {
    console.warn("[webpush] resubscribe failed", err);
  }
}

/** UI 状态自愈（AccountHud 挂载时调）：flag 丢了但活订阅在 → 视为 on 并补 flag。 */
export async function syncWebPushState(): Promise<WebPushState> {
  const state = webPushState();
  if (state !== "off" || optFlag() === "0") return state;
  if (Notification.permission === "granted" && (await hasLiveSubscription())) {
    setOptedIn(true);
    return "on";
  }
  return state;
}

/** 通知深链（sw 点击 postMessage / 冷启 ?p= 参数共用）：切项目 + 映射 tab。
 *  项目走 requestNotificationNav 一等意图：冷启未连线时保持 pending，projects 到达
 *  （auth.ok / proj 帧）最高优先级兑现（必要时切 team），不被 team 过滤清除或水合恢复覆盖。
 *  iOS 的 tab ∈ chat|control|preview|history；web 的 control 映射到 Issue。
 *  T350 · 任务面这个去向是载荷里的 `view: "tasks"`（不占 tab：老客户端不认词表外的 tab）。打开任务面；带 `row`（任务 Logs 那一行的消息 id）时，
 *  任务面滚到那一行并高亮。`tab === "tasks"` 也认（手拼的深链）。 */
export function openFromNotification(projectId: string | null, tab: string | null, row: string | null = null, view: string | null = null): void {
  setChatView("chat");
  const tasks = view === "tasks" || tab === "tasks";
  requestWorkspaceNavigation(tasks ? "tasks" : tab === "preview" || tab === "history" ? tab : tab === "control" ? "issue" : "chat", projectId);
  if (tasks && projectId && row && TASK_ROW_ID_RE.test(row)) requestTaskFocus(projectId, row);
  const request = useWorkspaceRequest.getState().request;
  if (projectId) requestNotificationNav(projectId, accepted => {
    if (!accepted && useWorkspaceRequest.getState().request === request) useWorkspaceRequest.setState({ request: null });
  });
}

/** sw 点击复用已开的标签页（`genkiai:open`）。这个标签页可能停在裸的 `/`（已登出的登录页）：不换路径的话，owner 登录后按入口去管理页（nodeRootLanding），这次点击要开的项目就丢了。 */
export function openInExistingTab(projectId: string | null, tab: string | null, row: string | null = null, view: string | null = null): void {
  if (location.pathname === "/") history.replaceState(null, "", `${STUDIO_PATH}${location.search}${location.hash}`);
  openFromNotification(projectId, tab, row, view);
}

/** 冷启深链：?p=<projectId>[&tab=<tab>][&view=tasks[&row=<任务 Logs 行 id>]]（sw openWindow 落进来）。读完即清参。 */
export function consumeDeepLink(): void {
  const params = new URLSearchParams(location.search);
  const projectId = params.get("p");
  if (!projectId) return;
  openFromNotification(projectId, params.get("tab"), params.get("row"), params.get("view"));
  params.delete("p");
  params.delete("tab");
  params.delete("view");
  params.delete("row");
  const rest = params.toString();
  // 清参后不能落回裸的 `/`：那是节点 owner 的入口（nodeRootLanding），一刷新就离开了这个项目
  const path = location.pathname === "/" ? STUDIO_PATH : location.pathname;
  history.replaceState(null, "", rest ? `${path}?${rest}` : path);
}

// ── 编码小工具 ───────────────────────────────────────────────────────────────

// 返回类型写死 `Uint8Array<ArrayBuffer>`：TS 5.7 起 TypedArray 带上了 buffer 类型参数，
// 裸写 `Uint8Array` 在 5.9 的 lib.dom 下会推成 `Uint8Array<ArrayBufferLike>`，
// 而 `PushSubscriptionOptionsInit.applicationServerKey` 要的是 `ArrayBufferView<ArrayBuffer>`
// —— 同一份源码在 5.7 绿、5.9 红（本仓两个版本同时存在）。
function b64uToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64u(key: ArrayBuffer): string {
  const bytes = new Uint8Array(key);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
