import { useEffect } from "react";
import { isIPadEnvironment, useToastStore } from "@genkiai-studio/shared";

/**
 * 手机浏览器（iPhone / Android 上的 Safari、Chrome）**照常进 Studio**（2026-10-29 Ethan：「web 端不要要求太严格，
 * 当作 Duo 的大小来适配」）。2026-10-29 前这里是 MobileGate：UA 带 iPhone 就整页拦下、让人去装 iOS App。
 * ≤900px 的单工作面布局（左栏抽屉 + 聊天卡 / 右栏二选一，app.css / panels.css）就是折叠 Duo 那一档，
 * 手机宽度直接走它；判定只剩两件事：
 *  ① `html[data-phone="true"]` —— app.css 据此做触屏专属调整（输入 16px 防 iOS 聚焦放大、去点按高亮、不橡皮筋）；
 *  ② 登录后吐一次司「iOS App 有推送 / 听写 / 通话」（localStorage `genkiai.phoneHintShown`，一台浏览器只吐一次）。
 *
 * **iPad 一律不算手机，而且要先于其它判据排除**（T174，Meng 2026-08-25 拍板"把 iPad 通用判定修对"，不是只认 App 的 UA）。
 * 兜底的 `coarse && touch && 短边 < 820` 在 iPad mini 竖屏（744pt）三条全中，所以 iPad 的三种现实形态（旧版 App 的 WebView /
 * iPadOS Safari 的 Macintosh 桌面 UA / UA 里带 iPad）判定统一在 shared 的 `isIPadEnvironment` 里 —— 原生外壳打的 UA 标识也
 * 出自同一个文件，两端分不开写。守卫：`web/scripts/phone-browser-probe.ts`（真调 + 冻结的旧判定基线），由
 * `server/scripts/ipad-shell-smoke.mjs` R3 跑。
 */
/** 判定用到的环境快照（探针与排查用：拦错时一眼看出是哪一格判的）。 */
export function phoneBrowserEnv() {
  const ua = navigator.userAgent || "";
  const touchPoints = navigator.maxTouchPoints ?? 0;
  const shortSide = Math.min(window.innerWidth, window.innerHeight);
  // 屏幕短边不随 Safari 页面缩放 / 分屏 / 侧拉变（2026-09-11：9.7 寸 iPad 2018 缩放到 115% 时视口短边 668 < 700 被当成手机）
  const scr = typeof window.screen === "object" && window.screen ? window.screen : null;
  const screenShortSide = scr && scr.width > 0 && scr.height > 0 ? Math.min(scr.width, scr.height) : undefined;
  return { ua, touchPoints, shortSide, screenShortSide, viewport: `${window.innerWidth}×${window.innerHeight}`, screen: scr ? `${scr.width}×${scr.height}` : "-" };
}

/** 真手机浏览器（UA 带 iPhone / Android 手机等，或粗指针 + 触摸 + 短边 < 820）；iPad 先排除，桌面（细指针）永远不是。 */
export function isPhoneBrowser(): boolean {
  if (typeof navigator === "undefined" || typeof window === "undefined") return false;
  const { ua, touchPoints, shortSide, screenShortSide } = phoneBrowserEnv();
  if (isIPadEnvironment({ userAgent: ua, maxTouchPoints: touchPoints, shortSide, screenShortSide })) return false;
  const uaMobile = /iPhone|iPod|Android.*Mobile|Windows Phone|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const touch = touchPoints > 0;
  const narrow = shortSide < 820;
  return uaMobile || (coarse && touch && narrow);
}

const HINT_KEY = "genkiai.phoneHintShown";
export const PHONE_HINT_TEXT = "On a phone? The GenkiAI iOS app adds push notifications, dictation and voice calls.";

/** App 壳调用：手机上给 html 打 data-phone；登录后吐一次司提示（未登录不吐 —— 登录页上说这个没意义）。 */
export function usePhoneBrowserHint(signedIn: boolean): void {
  useEffect(() => {
    if (!isPhoneBrowser()) return;
    document.documentElement.dataset.phone = "true";
  }, []);
  useEffect(() => {
    if (!signedIn || !isPhoneBrowser()) return;
    try {
      if (localStorage.getItem(HINT_KEY)) return;
      localStorage.setItem(HINT_KEY, "1");
    } catch {
      return;
    }
    useToastStore.getState().push({ tone: "info", text: PHONE_HINT_TEXT });
  }, [signedIn]);
}
