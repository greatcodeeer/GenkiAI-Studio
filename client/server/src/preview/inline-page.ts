/**
 * 预览的两张自包含页（web 等待页 `startingPage`、设备 shell 页 `deviceShellPage`）共用的两件事：
 * 内联脚本里的字面量怎么写、页面带什么 CSP。两张页都在 Studio 源上，登录 token 在同源 localStorage 里，
 * 页里多跑一行不是我们写的脚本就等于拿到了会话（第二轮安全检测 A2-1）。
 */
import { randomBytes } from "node:crypto";

/**
 * 把值写成内联 `<script>` 里的 JS 字面量。`JSON.stringify` 不转义 `<` `>` `&` 与 U+2028 / U+2029：
 * 值里带 `</script>` 就提前关掉脚本块，后面整段按 HTML 解析。
 */
export function scriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** 每次响应一枚的脚本 nonce。 */
export function scriptNonce(): string {
  return randomBytes(16).toString("base64");
}

/**
 * 自包含页的 CSP：脚本只跑带本次 nonce 的那一段（字面量转义漏了也执行不了注入的脚本）；样式内联；
 * 网络只到本源（设备页另要 MJPEG 图与 ws）；不许被别的站点框起来。
 */
export function selfContainedPageCsp(nonce: string, opts: { img?: boolean; ws?: boolean } = {}): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    `img-src ${opts.img ? "'self' blob:" : "'none'"}`,
    `connect-src 'self'${opts.ws ? " ws: wss:" : ""}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}
