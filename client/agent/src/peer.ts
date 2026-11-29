/**
 * wave 2 · 工作机上唯一的验签（PROTOCOL §3「对端证明」、§4.8，威胁模型 S13 / S36）：钉住的槽位公钥（SPKI DER base64，Ed25519）验两种消息 ——
 * 经链路推来的包（`agentPackageSigningInput`，update.ts）与对端证明（`agentPeerProofInput`，这里的 `verifyPeer`）。消息只在 shared `agent-protocol.ts` 一份。
 *
 * `verifyPeer`：远程形态每一轮拨号、在任何带密钥的请求（引导 POST 带引导密钥、WebSocket 升级带机器 token）之前调一次（agent.ts `connectOnce`）。
 * 生成一枚新 nonce → `GET http://<被拨的 host:port>/agent/peer?n=<nonce>`（短期限）→ 回执的 `listen` 必须等于被拨的 `new URL(url).host`
 *（别的槽位入口转来的证明签的是别的地址）→ 签名必须是钉住的公钥对「这个地址 + 这枚 nonce」的（重放的旧证明对不上新 nonce）。
 * 失败 ⇒ 抛一个**不带 HTTP 状态**的错：主循环当「连不上」退避重试，从不当 401（token 不丢、引导密钥不忘 —— agent.ts `refusedStatus` 只认 `status`）。
 * 错误文案里只有地址与原因，没有任何密钥。
 *
 * 对端的回执由谁都可能写（证明还没过）：不跟跳转（`redirect: "error"`）、正文至多 `PEER_REPLY_MAX_BYTES`（`replyJson`，超了就抛、不往下读）。
 * 引导 POST（agent.ts）同一条：跳转会让 fetch 把带着引导密钥的正文原样重发到 Location 指的地方（307 / 308）。
 */
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { AGENT_PEER_PATH, AGENT_SIGNATURE_RE, AGENT_SIGNING_KEY_RE, agentPeerProofInput, agentPeerProofOf } from "@genkiai-studio/shared/agent-protocol";

/** 证明请求的期限：控制机就在同一子网，5 s 还没回 = 此刻连不上，退避重试。 */
const PEER_PROOF_TIMEOUT_MS = 5_000;
/** 证明 / 引导回执正文的上限：`{listen, sig}` / `{machine:{id, token}}` 都是一两百字节。 */
export const PEER_REPLY_MAX_BYTES = 4 * 1024;

/** 回执正文 → JSON（形状不对 ⇒ null）；超过 `PEER_REPLY_MAX_BYTES` ⇒ 抛（停读、流撤掉）。 */
export async function replyJson(res: Response, what: string): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > PEER_REPLY_MAX_BYTES) throw new Error(`${what} is larger than ${PEER_REPLY_MAX_BYTES} bytes`);
      chunks.push(chunk);
    }
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * 这枚签名是不是钉住的公钥（SPKI DER base64，Ed25519）对 `message` 的签名。形状不对（公钥 / 签名）或不是 Ed25519 一律 false —— 不抛：拒的理由由调用方说。
 */
export function signatureValid(publicKeyB64: string, message: string, sig: string): boolean {
  if (!AGENT_SIGNING_KEY_RE.test(publicKeyB64) || !AGENT_SIGNATURE_RE.test(sig)) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" && verify(null, Buffer.from(message, "utf8"), key, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

/** 对端证明（见文件头）。过了 ⇒ 回被证明的地址；不过 ⇒ 抛（不带 `status`）。 */
export async function verifyPeer(url: string, pinnedKey: string): Promise<string> {
  const dialed = new URL(url).host;
  const nonce = randomBytes(32).toString("hex");
  const res = await fetch(`http://${dialed}${AGENT_PEER_PATH}?n=${nonce}`, { redirect: "error", signal: AbortSignal.timeout(PEER_PROOF_TIMEOUT_MS) });
  const body = await replyJson(res, `peer proof from ${dialed}`);
  if (res.status !== 200) throw new Error(`peer proof from ${dialed} refused: HTTP ${res.status}`);
  const proof = agentPeerProofOf(body);
  if (!proof) throw new Error(`peer proof from ${dialed} is malformed`);
  if (proof.listen !== dialed) throw new Error(`peer proof from ${dialed} names ${proof.listen} — a proof relayed from another listener`);
  if (!signatureValid(pinnedKey, agentPeerProofInput(proof.listen, nonce), proof.sig)) throw new Error(`peer proof from ${dialed} does not verify against the pinned signing key`);
  return proof.listen;
}
