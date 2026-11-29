/**
 * T174 · iPad 原生外壳 ↔ web studio 的**两端契约**。
 *
 * 2026-10-28 起 iPad App 走原生 tab 壳（Duo 内屏的横竖屏布局，见 mobile `state/layout.ts`），不再嵌 web。
 * 这份契约留着给两方：web 的手机判定 `isPhoneBrowser`（`web/src/PhoneBrowser.tsx`）要认 iPadOS Safari（`isIPadEnvironment`）；2026-10-28 前的旧版 iPad App
 * 仍在 WebView 里装这台 space server 托管的 web/dist，web 侧的接收端（UA 标识、身份键、落点词表）不能先撤。
 * 原生与 web 之间只有三样东西必须两端一致，它们全部落在这一个文件里 —— 各写一份的下场
 * 是"两边代码看起来都对，合起来不工作"：
 *
 * ① **UA 标识** —— 原生给 WebView 打上，web 的 `isPhoneBrowser` 认它（`isIPadEnvironment`）。
 * ② **身份键名** —— 原生在首帧脚本之前写进 localStorage，web 的 hydrate 去读同一把钥匙。
 *    键名不在这里再抄一遍，直接取 `STORAGE_KEYS`（`stores.ts` 里那份唯一声明）。
 * ③ **落点 URL 的词表** —— 推送点开时要落到某个项目/视图，用的是 web 早就认得的
 *    `?p=<projectId>&tab=<tab>`（`web/src/lib/push.ts` 的 `consumeDeepLink`），不新造协议。
 *
 * 这里全是纯函数：两端都能直接调，探针也能直接跑，不需要拉起 RN 或浏览器。
 */
import { STORAGE_KEYS } from "./stores.js";

/**
 * WebView 的 UA 尾标（`applicationNameForUserAgent`）。
 * 只用来自证"我是 GenkiAI 的 iPad 外壳"，不参与任何鉴权 —— 鉴权仍然只认 token。
 */
export const IPAD_APP_UA_MARKER = "GenkiAIStudioiPadShell";

/**
 * 现役最小的 iPad（mini）竖屏是 744pt；最宽的 iPhone（Pro Max）也只有 430pt。
 * 700 这道坎只用在**一处**：iPadOS 13+ 的 Safari 报的是 Macintosh 桌面 UA，
 * 而 iPhone 手动勾了"请求桌面网站"报的是同一串 —— 光看 UA 分不开，短边能分开。
 */
const IPAD_MIN_SHORT_SIDE = 700;

export interface BrowserEnvironment {
  userAgent: string;
  /** `navigator.maxTouchPoints`；真 Mac 恒为 0，iPadOS 是 5 */
  maxTouchPoints: number;
  /** `Math.min(innerWidth, innerHeight)`，CSS px —— **视口**短边，会被 Safari 页面缩放 / 分屏 / 侧拉压小 */
  shortSide: number;
  /** `Math.min(screen.width, screen.height)`，CSS px —— **屏幕**短边，不随缩放 / 分屏变（2026-09-11 起；老调用方可不传） */
  screenShortSide?: number;
}

/**
 * 这套环境是不是 iPad —— iPad 的三种现实形态**一个都不能漏**：
 *
 * ① 我们自己的 App 内 WebView：UA 尾巴上有 `IPAD_APP_UA_MARKER`；
 * ② iPadOS 13+ 的 Safari：默认按"桌面级浏览"跑，UA 里根本没有 iPad 字样，报的是
 *    `Macintosh; Intel Mac OS X`。Apple 自己给的区分法就是看触摸点数（真 Mac 恒为 0）；
 *    再加一道短边闸，把"iPhone 上手动请求桌面网站"（同一串 UA，但短边只有 390）挡在外面；
 * ③ 老形态 / 显式移动版：UA 里直接带 `iPad`。
 *
 * 短边闸看的是**屏幕短边与视口短边里较大的那个**（2026-09-11，Ethan：9.7 寸 iPad 2018 上被拦、iPad mini 却能用）：
 * 视口短边会被 Safari 的页面缩放（Aa 菜单 115% ⇒ 768/1.15 = 668）、Split View / Slide Over（半屏 507）压到 700 以下，
 * 屏幕短边（`screen.width/height`）不会 —— iPad 最小 744、iPhone 最大 430，只用它就分得开；
 * 拿较大者而不是只看屏幕，是给不报 `screen` 的老调用方留原样。
 */
export function isIPadEnvironment(env: BrowserEnvironment): boolean {
  const ua = env.userAgent || "";
  if (ua.includes(IPAD_APP_UA_MARKER)) return true;
  if (/iPad/i.test(ua)) return true;
  const macLike = /Macintosh|Mac OS X/i.test(ua);
  const side = Math.max(env.shortSide, env.screenShortSide ?? 0);
  return macLike && env.maxTouchPoints > 1 && side >= IPAD_MIN_SHORT_SIDE;
}

/**
 * 把任意字符串编成一个**安全的 JS 字符串字面量**（含引号）。
 *
 * 注入脚本是被当作代码执行的：token 里只要有一个引号、反斜杠或换行，拼出来的脚本就断了，
 * 症状是 iPad 上永远登不进去、而原生侧看一切正常。`JSON.stringify` 负责引号/反斜杠/换行/
 * 控制字符；额外再挡两样它不管的：U+2028/U+2029（老引擎里是行终止符）、以及 `<`
 * （万一这段脚本哪天被塞进 `<script>` 标签里，`</script` 会提前闭合）。
 */
export function jsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/</g, "\\u003C");
}

export interface ShellIdentity {
  token: string;
  serverUrl: string;
}

/**
 * `injectedJavaScriptBeforeContentLoaded` 的内容：在页面**首帧脚本跑起来之前**
 * 把当前身份写进 localStorage，于是 web 的 hydrate 一上来读到的就是已登录态，
 * 不会先闪一下登录卡片、更不会拿着上一个账号的 token 建连。
 *
 * 整段包在 try 里：Safari 私隐模式之类会让 localStorage 直接抛，抛出去会打断
 * 页面自己的启动脚本 —— 那是比"没免登"严重得多的故障。
 */
export function buildIdentityInjection(identity: ShellIdentity): string {
  return (
    "(function(){try{var s=window.localStorage;" +
    `s.setItem(${jsStringLiteral(STORAGE_KEYS.token)},${jsStringLiteral(identity.token)});` +
    `s.setItem(${jsStringLiteral(STORAGE_KEYS.serverUrl)},${jsStringLiteral(identity.serverUrl)});` +
    "}catch(e){}})();true;"
  );
}

/** 推送点开时要落到的地方；字段都可缺（缺 = 落首页）。 */
export interface ShellTarget {
  projectId?: string | null;
  tab?: string | null;
}

/**
 * WebView 要加载的地址 = space server 根路径 + web 既有的深链词表。
 * `tab` 原样透传：web 的 `openFromNotification` 自己认得 preview/history，其余落 chat ——
 * 在这里再翻一次就是第二份词表。
 */
export function buildStudioUrl(serverUrl: string, target?: ShellTarget | null): string {
  const base = serverUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (target?.projectId) params.set("p", target.projectId);
  if (target?.tab) params.set("tab", target.tab);
  const qs = params.toString();
  return qs ? `${base}/?${qs}` : `${base}/`;
}
