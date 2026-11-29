import React from "react";
import { createRoot } from "react-dom/client";
import { initStudio, setSharedTranslator, type KVStorage } from "@genkiai-studio/shared";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/common/ErrorBoundary.js";
import { installGlobalErrorReporting } from "./lib/client-error.js";
import { consumeDeepLink, initWebPush } from "./lib/push.js";
import { initI18nUiState, t } from "./i18n.js";
import "./theme.css";
import "./app.css";

const storage: KVStorage = {
  get: async (k) => localStorage.getItem(k),
  set: async (k, v) => localStorage.setItem(k, v),
  del: async (k) => localStorage.removeItem(k),
};

// 2026-09-12 · 最先挂：React 树外（WS 归约 / 定时器 / Promise）炸掉也要进服务端日志（见 lib/client-error.ts）
installGlobalErrorReporting();
// web 与网关同源部署（vite dev 由 proxy 转发），baseUrl 留空
initI18nUiState();
setSharedTranslator((key, vars) => t(key as Parameters<typeof t>[0], vars));
// 深链/推送装配必须排在 hydrate 之后 —— activeId 恢复会覆盖先写的值。
// catch 在前：initStudio 可能因存储配额/被禁而 reject（如 Safari 私隐模式），
// 深链与 sw 监听不能陪葬，且不留 unhandled rejection
void initStudio({ storage })
  .catch((err) => console.warn("[studio] init failed", err))
  .then(() => {
    consumeDeepLink();
    initWebPush();
  });

// 2026-09-12 · 根级 ErrorBoundary：此前树里任何 render / effect 抛出 ⇒ React 卸整棵树 ⇒ 黑屏（iPad Safari 进 Space 实测）。
// 现在接住画错误面板（Reload / Copy details）+ 上报 `/api/client-error`。
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
