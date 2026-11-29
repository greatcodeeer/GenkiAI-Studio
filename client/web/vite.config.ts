import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/** `public/sw.js` 的内容哈希，进 SW 的注册地址（push.ts `SW_URL`）。sw.js 一改地址就变，CDN 上旧地址的缓存挡不住新版。 */
const swVersion = createHash("sha256").update(readFileSync(new URL("./public/sw.js", import.meta.url))).digest("hex").slice(0, 12);

// dev 时前端跑在 5173，API/WS/preview 都代理到网关 9800；
// 生产由网关直接托管 web/dist（单源），此代理仅开发期生效。
export default defineConfig({
  plugins: [react()],
  define: { __SW_VERSION__: JSON.stringify(swVersion) },
  server: {
    port: 5173,
    host: true,
    proxy: {
      "/api": "http://127.0.0.1:9800",
      "/auth": "http://127.0.0.1:9800",
      "/preview": { target: "http://127.0.0.1:9800", ws: true },
      "/ws": { target: "ws://127.0.0.1:9800", ws: true },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
});
