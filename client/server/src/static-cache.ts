import { basename } from "node:path";

/**
 * web dist 静态文件的 Cache-Control（`http.ts` serveStatic）。
 * 带指纹的资源（`assets/*`）与带 `?v=` 引用的文件按一年 immutable 缓存。
 * 地址固定、内容会变的文件发 no-cache：
 *  · `index.html`：每次部署都换资源指纹。
 *  · `sw.js`：浏览器按固定地址比对 SW 有没有更新，CDN（Cloudflare）照搬源站的 max-age。
 *    按一年缓存时浏览器拿不到新 SW，点通知的处理也停在旧版（旧版发 `genki:open`，页面只认 `genkiai:open`）。
 */
export function staticCacheControl(file: string): string {
  const name = basename(file);
  return name === "index.html" || name === "sw.js" ? "no-cache" : "public, max-age=31536000, immutable";
}
