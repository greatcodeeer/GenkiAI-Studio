/**
 * 5-2 · 平台自己的回环调用方的凭据（review minor 9：回环不是边界 —— relay 代理进来的流量从 127.0.0.1 到达，共享控制机上别的槽位也是回环对端）。
 *
 * `<dataDir>/platform-caller.key`（64 hex，0600，key-file.ts 同一条落盘纪律）：只有这台机器上以 Studio 的用户跑的平台进程读得到 ——
 * 记忆服务的启动回执（src/service/boot-notice.ts）、备份脚本的告警（scripts/backup-projects.sh / backup-watchdog.sh）、旧形态的 cloak 回收器
 *（skills/cloak-browser/browser-state.mjs）。它们把文件内容原样放进 `x-genkiai-platform-token`。
 * 认它的只有两处（http.ts `admitInternal`）：平台路由 `/internal/owner-notify`，与 `/internal/browser-state` 没有席位 token 时的 save。
 * cb 桥从不转这个头（link-host.ts `stripPlatformToken`）：工作机送来的请求当不了平台。
 */
import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { loadOrCreateKeyFile } from "./key-file.js";
import { VAULT_FILES } from "./vault.js";

export const PLATFORM_TOKEN_HEADER = "x-genkiai-platform-token";

/** 读 / 首次生成这个 Studio 的平台调用方 key（坏了就抛：拒启，与席位 token 的 key 同一纪律）。 */
export function platformCallerKeyFor(dataDir: string): Buffer {
  return loadOrCreateKeyFile(resolve(dataDir, VAULT_FILES.platformCallerKey), "platform caller token");
}

/** 请求头里的那一枚对不对（恒时比较）；没装 key ⇒ 一律 false（不装 ≠ 不验）。 */
export function platformCallerValid(key: Buffer | null | undefined, presented: string | null): boolean {
  if (!key || !presented || !/^[0-9a-f]{64}$/.test(presented)) return false;
  return timingSafeEqual(Buffer.from(presented, "hex"), key);
}
