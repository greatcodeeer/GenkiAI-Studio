/**
 * GenkiAI Studio service worker — 只做 Web Push（无离线缓存，页面照常直连网络）。
 * 载荷 = 服务端 web-push.ts / relay notify.ts 加密的 JSON {title, body, projectId?, tab?, space?{sub,url}}，
 * 与 iOS APNs 同一份通知内容。space 只给 iOS 切 Space 用：relay Notify 只投 token 所属 Space 的订阅，浏览器收到的必是本源的项目。
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let note = { title: "GenkiAI Studio", body: "" };
  try {
    note = { ...note, ...event.data.json() };
  } catch {
    note.body = event.data ? event.data.text() : "";
  }
  event.waitUntil(
    self.registration.showNotification(note.title, {
      body: note.body,
      icon: "/android-chrome-192x192.png",
      badge: "/favicon-32x32.png",
      // 刻意不设 tag：Web 的同 tag 语义是"静默替换"（会吞掉未读的 ask 通知），
      // 与 APNs thread-id 的"分组保留"不同——每条独立展示才与 iOS 行为对齐
      // T350 · view：任务面这个去向（`tasks`；不占 tab，老客户端照旧落到对话）；row：任务 Logs 那一行的消息 id
      data: { projectId: note.projectId || null, tab: note.tab || null, view: note.view || null, row: note.row || null },
    }),
  );
});

/** Studio 应用壳判定：同源 http(s) 且不是预览代理页（/preview/**）/blob 附件页——
 *  那些同源标签页没有 genkiai:open 监听，postMessage 会被吞、focus 会顶错窗口。 */
function isAppShell(client, origin) {
  try {
    const url = new URL(client.url);
    return url.origin === origin && (url.protocol === "http:" || url.protocol === "https:") && !url.pathname.startsWith("/preview/") && url.pathname !== "/admin" && !url.pathname.startsWith("/admin/") && url.pathname !== "/reset";
  } catch {
    return false;
  }
}

/** 已开着的 Studio 标签页要回一声「接住了」的时限（毫秒）。 */
const OPEN_ACK_MS = 2000;

/** 把 genkiai:open 发给已开着的标签页，并等页面经 MessageChannel 回话（push.ts 收到即回 genkiai:opened）。
 *  时限内没回 ⇒ false：这个页面没接住这次点击（监听没挂上，或是 sw 接管之前加载的旧页面代码不认这条消息）。 */
function askToOpen(client, message) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), OPEN_ACK_MS);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    try {
      client.postMessage(message, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { projectId, tab, view, row } = event.notification.data || {};
  const url = projectId ? `/?p=${encodeURIComponent(projectId)}${tab ? `&tab=${encodeURIComponent(tab)}` : ""}${view ? `&view=${encodeURIComponent(view)}` : ""}${view && row ? `&row=${encodeURIComponent(row)}` : ""}` : "/";
  // relay Notify 只投 token 所属 Space 登记的订阅，而订阅按源注册 ⇒ 到这里的推送必是本源的项目，直接按 projectId 落点（2026-10-23 Ethan）
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = clients.find((c) => isAppShell(c, self.location.origin));
      if (!existing) return self.clients.openWindow(url);
      // 已开着的 Studio：先聚焦（窗口交互许可只在点击后的几秒内有效），再发页内跳转（App 监听 sw message 切项目 / 切 tab）
      const focused = existing.focus().catch(() => null);
      const message = { type: "genkiai:open", projectId: projectId || null, tab: tab || null, view: view || null, row: row || null };
      const acked = await askToOpen(existing, message);
      if (acked || !projectId) return focused;
      // 2026-11-27 Ethan：点通知只切到了 Space 的标签页、没进项目。页面没回话 ⇒ 把这个标签页导到深链（冷启的 `/?p=` 落点，
      // push.ts consumeDeepLink）；它不受本 sw 控制、navigate 不可用或失败时开一个新标签页走同一条深链。
      // 已知限制：Firefox 只在点击后约 1 s 内允许开窗，那里这个 2 s 之后的开新标签页兜底不生效（受控窗口走 navigate，不受影响）
      try {
        if (typeof existing.navigate === "function") {
          const moved = await existing.navigate(url);
          if (moved) return moved.focus().catch(() => moved);
        }
      } catch {
        /* 不受本 sw 控制的窗口 navigate 会抛 TypeError：退到开新标签页 */
      }
      return self.clients.openWindow(url);
    })(),
  );
});

/** 浏览器/推送服务轮换订阅（站点关着也会发生）：先在 sw 里续上新订阅保住通道，
 *  再通知活着的窗口立即向服务端补登记；没有窗口时，下次打开 App 的启动重订阅兜底。 */
self.addEventListener("pushsubscriptionchange", (event) => {
  const key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
  if (!key) return;
  event.waitUntil(
    self.registration.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: key })
      .then(() => self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .then((clients) => clients.forEach((c) => c.postMessage({ type: "genkiai:resubscribed" })))
      .catch(() => {}),
  );
});
