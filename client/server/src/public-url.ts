/**
 * 母舰的公网地址从数据文件读（`<dataDir>/public-url.json`，形如 `{"url":"https://zion.rsi.am"}`）。
 *
 * 为什么不是 ecosystem 的 `STUDIO_PUBLIC_URL`：pm2 只在 `pm2 start` 时把 env 烤进进程表，Restart services 走的是 SIGINT 自重启，
 * 改了 ecosystem 也拿不到新值（与 `data/memory-service.url` 同一个理由）。所以文件**压过** env —— 这是这份配置唯一的例外，
 * 写在这里而不是散在调用点。缺席 / 坏形 ⇒ 回落 env。
 */
import { existsSync, readFileSync } from "node:fs";

export const PUBLIC_URL_FILE = "public-url.json";

export interface PublicUrlFile {
  url: string;
}

/** `<dataDir>/public-url.json` → 规范 origin。缺席 ⇒ null；坏形 ⇒ "invalid"。只读 `url`，别的键不看。 */
export function readPublicUrlFile(path: string): PublicUrlFile | "invalid" | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as { url?: unknown };
    const u = new URL(String(raw.url ?? ""));
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.pathname !== "/" || u.search || u.hash) return "invalid";
    return { url: u.origin };
  } catch {
    return "invalid";
  }
}
