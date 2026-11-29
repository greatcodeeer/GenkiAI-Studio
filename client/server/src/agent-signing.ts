/**
 * 4-4 · 这个槽位的签名钥匙（威胁模型 S12 / S13 / S36）：`<dataDir>/agent-signing.key`（Ed25519 私钥，PKCS8 PEM，0600 —— key-file.ts 的同一条落盘纪律）。
 * 私钥从不出控制面；公钥钉到这个槽位的每台工作机（首次开机 user-data 写进 agent.env 与 root 的 `/etc/genkiai-agent/signing-key`）。两种用途、两条消息
 *（都只在共享包 `agent-protocol.ts` 一份）：
 * - `sign(sha256)`：接入端包（`agentPackageSigningInput`）—— 经链路推去的包（agent-update.ts）与取包口的 `x-genkiai-package-signature`；
 * - `signPeer(listen, nonce)`：对端证明（wave 2，`agentPeerProofInput`）—— 远程入口 `GET /agent/peer`：工作机送出任何密钥之前先要这一份。
 * 域行把两种消息分开，一枚签名不会被当成另一种。验在工作机（agent `peer.ts`；user-data 与 root-sync 的内联验证器）。
 * 一个槽位一把：Space 之间互不认（T2 拿自己槽位的钥匙签的东西，别的 Space 的工作机不认）。
 *
 * **只在这个槽位从没发出过机器时生成**（判据只此一处，`agentSignerFor`）：「发出过」= 机器表文件在（`<dataDir>/agent-machines.json` —— 它只由铸引导密钥 /
 * 换 token 写出来，所以在 = 至少铸过一枚）。两个文件在不在都问保险库清单（vault.ts `vaultStatus`，它们都是清单里的文件）。发出过之后每台工作机都钉着这把钥匙的公钥：换一把新的 = 它们全体拒绝链路、而且远程修不了（新公钥送不过去）。
 * 所以发出过之后钥匙文件没了 ⇒ 只读不生：抛（远程入口的证明 / 取包 503、推送 prepare 失败、`agent-machine.mjs signing-key` 退 1），话里点名恢复步骤；
 * 文件坏了 / 权限宽了本来就只抛不换（key-file.ts）。
 */
import { createPublicKey, sign, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { agentPackageSigningInput, agentPeerProofInput } from "@genkiai-studio/shared/agent-protocol";
import { loadOrCreateSigningKeyFile } from "./key-file.js";
import { VAULT_FILES, vaultStatus } from "./vault.js";

/** 文件名在保险库清单 vault.ts（4-5：备份 / 0600 / 启动摘要都从那一份读）。 */
export const AGENT_SIGNING_KEY_FILE = VAULT_FILES.agentSigningKey;
const LABEL = "agent package signing key";

export interface AgentSigner {
  /** 线上形状的公钥（SPKI DER base64；`AGENT_SIGNING_KEY_RE`）—— 钉到工作机的那一枚。 */
  readonly publicKey: string;
  /** 包 tar 的 sha256 → 签名（base64）。 */
  sign(sha256: string): string;
  /** 对端证明：远程入口的地址 + 工作机给的 nonce → 签名（base64）。 */
  signPeer(listen: string, nonce: string): string;
}

const signers = new Map<string, AgentSigner>();

/** 这个数据目录的签名器（一个进程里同一个目录只加载一次：私钥文件坏了 / 权限宽了 / 发出过机器之后丢了，在第一次问时就抛，下一次问再试）。 */
export function agentSignerFor(dataDir: string): AgentSigner {
  let s = signers.get(dataDir);
  if (!s) signers.set(dataDir, (s = signerOf(signingKeyOf(dataDir))));
  return s;
}

/** 生成还是只读（文件头）：机器表在而钥匙文件不在 ⇒ 抛，不生成。 */
function signingKeyOf(dataDir: string): KeyObject {
  const file = join(dataDir, AGENT_SIGNING_KEY_FILE);
  const table = join(dataDir, VAULT_FILES.machineTable);
  const { present } = vaultStatus(dataDir);
  if (present.includes(VAULT_FILES.machineTable) && !present.includes(AGENT_SIGNING_KEY_FILE)) {
    throw new Error(`${LABEL} ${file} is missing, but this slot has already issued machines (${table}) — every work machine pins the public key of the lost file, so a new key would lock them all out. Restore agent-signing.key from the slot's backup (stop the slot, slot-restore.sh <space> <backup.tgz>); only if every work machine will be re-provisioned: remove ${table} so the next start generates a fresh key`);
  }
  return loadOrCreateSigningKeyFile(file, LABEL);
}

function signerOf(privateKey: KeyObject): AgentSigner {
  const publicKey = (createPublicKey(privateKey).export({ type: "spki", format: "der" }) as Buffer).toString("base64");
  const signText = (message: string): string => sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64");
  return { publicKey, sign: (sha256) => signText(agentPackageSigningInput(sha256)), signPeer: (listen, nonce) => signText(agentPeerProofInput(listen, nonce)) };
}
