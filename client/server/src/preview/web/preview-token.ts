/**
 * 预览闸的 token（3-4，大纲 E13 ③ / D6）—— 控制面签、控制面验，只做这一件事。
 *
 * 闸在工作机的接入端里（`client/agent/src/preview/gate.ts`），起预览时 Studio 经 `preview.arm` 把这一枚交给它：
 *   - 形状 `pv1.<载荷 base64url>.<HMAC-SHA256(key, "pv1.<载荷>") base64url>`，载荷 `{m: 机器, p: 项目, port: 公网（闸）端口, n: 128 bit nonce, iat, exp}`；
 *   - key 落盘（`<dataDir>/preview-token.key`，0600，`key-file.ts` 同一种密钥文件）：Studio 重启后从 pidfile 接回的会话，那一枚照旧验得过；
 *   - 换 token（`WebPreviewManager.rotateLink`）= 重签一枚（新 nonce）再 arm：闸只认此刻交给它的那一枚，旧链接 / 旧 cookie 立刻 403；
 *   - 绑定与期限的判据只有 shared 的 `previewTokenFits` 一份（接入端 arm 时判、这里验签之后判）。
 * 接入端没有 key、验不了签（S12：平台密钥不出控制面）；它只认「控制面此刻交给我的那一枚」。
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { PREVIEW_TOKEN_RE, PREVIEW_TOKEN_TTL_MS, previewTokenClaimsUnverified, previewTokenFits, type PreviewBinding, type PreviewTokenClaims } from "@genkiai-studio/shared/agent-protocol";
import { keyedSignature, keyedSignatureValid, loadOrCreateKeyFile } from "../../key-file.js";
import { VAULT_FILES } from "../../vault.js";

export class PreviewTokenAuthority {
  constructor(
    private readonly key: Buffer,
    private readonly now: () => number = Date.now,
  ) {
    if (key.length < 32) throw new Error("preview token key must be at least 32 bytes");
  }

  /** 签一枚绑 (机器, 项目, 公网端口) 的 token；每次新 nonce —— 同一道闸再签一次就是换 token。形状过不了当场抛（不交出一枚闸不认的）。 */
  mint(binding: PreviewBinding): string {
    const iat = this.now();
    const payload = Buffer.from(JSON.stringify({ m: binding.m, p: binding.p, port: binding.port, n: randomBytes(16).toString("hex"), iat, exp: iat + PREVIEW_TOKEN_TTL_MS }), "utf8").toString("base64url");
    const token = `pv1.${payload}.${keyedSignature(this.key, `pv1.${payload}`)}`;
    if (!previewTokenClaimsUnverified(token)) throw new Error(`refusing to mint a preview token with a malformed claim set (machine ${binding.m}, project ${JSON.stringify(binding.p)}, port ${binding.port})`);
    return token;
  }

  /** 验：形状 → 签名（恒时）→ 绑定与期限（`previewTokenFits`）。任何一步不过 ⇒ null（调用方重签）。 */
  verify(token: unknown, binding: PreviewBinding): PreviewTokenClaims | null {
    const m = typeof token === "string" ? PREVIEW_TOKEN_RE.exec(token) : null;
    if (!m || !keyedSignatureValid(this.key, `pv1.${m[1]!}`, m[2]!)) return null;
    const claims = previewTokenClaimsUnverified(token);
    return claims && previewTokenFits(claims, binding, this.now()) ? claims : null;
  }
}

/** Studio 的那一把：`<dataDir>/preview-token.key`（坏了就抛 —— 不许静默换新让发出去的预览链接全体失效又没人知道）。 */
export function previewTokenAuthorityFor(dataDir: string): PreviewTokenAuthority {
  return new PreviewTokenAuthority(loadOrCreateKeyFile(join(dataDir, VAULT_FILES.previewTokenKey), "preview token key"));
}
