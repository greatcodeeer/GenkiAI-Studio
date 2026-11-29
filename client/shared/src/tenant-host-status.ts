import type { RelayBuildInfo, RelayBuildState } from "./types.js";

/**
 * relay 自己那一行的判定（2026-09-09）—— 母舰 `relay-admin.ts relayBuildRow` 与 `relay-drift.ts` 的唯一来源。
 *
 * 2026-10-06 起租户机状态行（tenantHostStatusLine / tenantHostTag / splitAgentCell …）不再住这里：母舰 web 的 Services 页随独立控制页
 * ops.rsi.am 上线而删除，那套判定（顺序、key、params 一字不改，模板换成 ASD-STE100 英文）只剩 `client/ops/src/status-line.ts` 一份。
 *
 * 判定顺序不是随便排的，它对应「该按哪个钮」：
 *  · 仓 ≠ 磁盘 ⇒ `needs_deploy`：整轮 deploy（rsync + 重启），它顺带覆盖了下一条；
 *  · 磁盘 ≠ 在跑 ⇒ `needs_restart`：**已部署未重启**，restart-only 就够 —— 2026-09-09 那天的形态；
 *  · 三者相同 ⇒ `current`；任一位缺席（老 relay 不报 / 指纹算不出来）⇒ `unknown`，不猜。
 */
export function relayBuildState(info: RelayBuildInfo | null, repo: string | null): RelayBuildState {
  if (!info || !info.onDisk || !repo) return "unknown";
  if (info.onDisk !== repo) return "needs_deploy";
  if (info.artifact !== info.onDisk) return "needs_restart";
  return "current";
}
