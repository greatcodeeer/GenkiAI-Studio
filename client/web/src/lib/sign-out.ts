import { logoutAccount, logoutStudio } from "@genkiai-studio/shared";

/**
 * 退出**当前**账号（2026-10-28）。旧版 iPad App（2026-10-28 前的包，RN WebView 里嵌 web studio）里登录在原生：先经桥告诉原生
 * `genkiai-sign-out`（原生整退：门户票、设备上的 Space 身份、Studio 会话，回原生登录页），网页自己的登出照常兜底。现在的 App 走原生壳、
 * 不嵌 web；浏览器里没有桥，只走网页自己的登出。
 * 演示条的 Sign out 与 Settings 里退出当前账号都走这里：只在网页里登出的话，旧版 iPad App 会停在 WebView 里只有 Google 的登录页。
 * 多账号列表里退出**别的**账号不经这里（那不是原生持有的身份）。
 */
export function signOutActiveAccount(token: string | null): Promise<void> {
  const bridge = (window as unknown as { ReactNativeWebView?: { postMessage(s: string): void } }).ReactNativeWebView;
  try {
    bridge?.postMessage(JSON.stringify({ type: "genkiai-sign-out" }));
  } catch {
    /* 桥不在 / 封条失败：下面网页自己登出 */
  }
  return token ? logoutAccount(token) : logoutStudio();
}
