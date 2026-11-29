/**
 * 4-5 · 保险库（vault）：槽位数据目录里的平台密钥 / 身份文件 —— **唯一清单**。
 *
 * 控制面的存储只有三样要活过控制机的死亡：`studio.db`（数据）、这份清单里的文件（身份：签 token 的 key、机器表、全平台共用的密钥）、
 * 槽位的 `studio.env`（relay 三元组）。清单只在这里写一次，读它的：
 * - seat-token.ts / preview-token.ts / cloak-gateway.ts / agent-client/machine-auth.ts / config.ts（各自的文件名从这里取，不各写一份）；
 * - config.ts `hardenDataDir`（启动期收 0600 的名单）与 studio.ts 启动摘要 `build.vault`（在场 / 缺席，「密钥在不在」的读数）；
 * - 控制机的备份 / 还原脚本 `client/scripts/host/control/{slot-backup,slot-restore}.sh`（经 `backup-lib.sh` 用 node 读这份 dist，脚本里没有第二份名单）：
 *   备份把清单里在场的记进 manifest；还原对清单里的文件「活着就不动」（身份材料最新的永远是对的：库回到某个时刻，签好的 token / 机器 token 照旧验得过）。
 * 新的密钥文件（例如 4-4 的签名钥匙）加进这里就同时进了 0600 名单、启动摘要与备份。
 * 不在清单里的（`model-config.json`、APNs `.p8`、`cloak-state/` …）是数据：备份「默认全带、按名排除噪音」（slot-backup.sh），还原一律回到备份时刻。
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const VAULT_FILES = Object.freeze({
  /** 全平台共用的 Google client secret / 翻译网关 key / relay 三元组等（config.ts loadSecrets） */
  secrets: "studio.secrets.json",
  /** 席位会话 token 的 HMAC key（seat-token.ts） */
  seatTokenKey: "seat-token.key",
  /** CDP 网关单元 token 的 HMAC key（cloak-gateway.ts） */
  cloakGatewayKey: "cloak-gateway.key",
  /** 预览闸 token 的 HMAC key（preview/web/preview-token.ts） */
  previewTokenKey: "preview-token.key",
  /** 机器表：工作机 token 与引导密钥的 sha256（agent-client/machine-auth.ts） */
  machineTable: "agent-machines.json",
  /** 4-4 · 这个槽位签接入端包的 Ed25519 私钥（agent-signing.ts） */
  agentSigningKey: "agent-signing.key",
  /** 5-2 · 平台回环调用方（启动回执 / 备份告警 / 旧形态 cloak 回收器）的凭据（platform-caller.ts） */
  platformCallerKey: "platform-caller.key",
  /** 远程协助 · 租户自己机器的主机 token 与配对码的 sha256（remote-assist/host-table.ts） */
  remoteHosts: "remote-hosts.json",
  /** 2026-10-30 自节点 · 本节点在中心 relay 推送口的身份 `{ nodeId, nodeSecret, registeredAt }`（push-relay-client.ts；首启向 relay 注册拿到） */
  pushNode: "push-node.json",
});

export const VAULT_FILE_NAMES: readonly string[] = Object.freeze(Object.values(VAULT_FILES));

/** 清单里此刻在场 / 缺席的文件名（启动摘要与备份 manifest 的读数；缺席不是错 —— key 首次用到才生成、机器表首次铸密钥才有）。 */
export function vaultStatus(dataDir: string): { present: string[]; missing: string[] } {
  const present: string[] = [];
  const missing: string[] = [];
  for (const name of VAULT_FILE_NAMES) (existsSync(resolve(dataDir, name)) ? present : missing).push(name);
  return { present, missing };
}
