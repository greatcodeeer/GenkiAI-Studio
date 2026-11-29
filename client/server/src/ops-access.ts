/**
 * T299 · ops 口的第二个判据：Cloudflare Zero Trust Access 签的 JWT（`Cf-Access-Jwt-Assertion`）。
 *
 * 为什么要在 Studio 验：Access 只挡经 Cloudflare 的路（zion.rsi.am）。母舰 Studio 绑 0.0.0.0:9800，回环 / 局域网 / Tailscale 直连
 * 不过 Cloudflare —— 只在边缘套 Access，这几条路仍只凭静态 bearer。所以配了 `opsAccess` 之后，每一发 `/api/ops/*` 都必须带
 * Access 给这个应用签的 JWT：RS256、公钥取自 `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`（缓存 1 小时；
 * 遇到没见过的 kid 重取，30 s 内最多一次）、`aud` 含应用的 AUD tag、`iss` = team 域、没过期。
 * Worker 发 service token（`CF-Access-Client-Id` / `CF-Access-Client-Secret`），Access 换成 JWT 再转给源站。
 */
import { createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto";

export interface OpsAccessConfig {
  /** `<team>.cloudflareaccess.com`（不带 scheme） */
  teamDomain: string;
  /** Access 应用的 AUD tag */
  aud: string;
}

export type AccessVerdict = { ok: true; id: string } | { ok: false; status: 401 | 503; reason: string };

const CERTS_TTL_MS = 60 * 60_000;
const REFETCH_GAP_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
const SKEW_S = 60;
const MAX_JWT_CHARS = 8 * 1024;

/** 配置里的 team 域只认 `<名字>.cloudflareaccess.com`（可带 `https://`）：公钥只从 Cloudflare 取。不合格 ⇒ null。 */
export function normalizeTeamDomain(raw: string): string | null {
  const host = raw.trim().replace(/^https:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(host) ? host : null;
}

function b64urlJson(part: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class AccessJwtVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private inflight: Promise<boolean> | null = null;

  constructor(readonly cfg: OpsAccessConfig) {}

  private get issuer(): string {
    return `https://${this.cfg.teamDomain}`;
  }

  /** 取一次公钥表；失败 ⇒ false（旧表留着）。并发的调用共用同一发。 */
  private refresh(): Promise<boolean> {
    if (!this.inflight) {
      this.inflight = (async () => {
        try {
          const res = await fetch(`${this.issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
          if (!res.ok) return false;
          const body = (await res.json()) as { keys?: Array<Record<string, unknown>> };
          const next = new Map<string, KeyObject>();
          for (const jwk of body.keys ?? []) {
            if (typeof jwk["kid"] !== "string" || jwk["kty"] !== "RSA") continue;
            try {
              next.set(jwk["kid"], createPublicKey({ key: jwk as never, format: "jwk" }));
            } catch {
              /* 坏的一把跳过 */
            }
          }
          if (next.size === 0) return false;
          this.keys = next;
          return true;
        } catch {
          return false;
        } finally {
          this.fetchedAt = Date.now();
          this.inflight = null;
        }
      })();
    }
    return this.inflight;
  }

  /** 过期 ⇒ 重取；没见过的 kid ⇒ 距上次取过了 30 s 才重取（乱填 kid 的请求不能让 Studio 一直打 Cloudflare）。一把公钥都没有 ⇒ unavailable。 */
  private async keyFor(kid: string): Promise<KeyObject | "unavailable" | null> {
    const age = Date.now() - this.fetchedAt;
    if (age > CERTS_TTL_MS || (!this.keys.has(kid) && age > REFETCH_GAP_MS)) await this.refresh();
    if (this.keys.size === 0) return "unavailable";
    return this.keys.get(kid) ?? null;
  }

  async verify(header: unknown): Promise<AccessVerdict> {
    const no = (reason: string): AccessVerdict => ({ ok: false, status: 401, reason });
    if (typeof header !== "string" || !header) return no("missing");
    if (header.length > MAX_JWT_CHARS) return no("malformed");
    const parts = header.split(".");
    if (parts.length !== 3) return no("malformed");
    const head = b64urlJson(parts[0]!);
    const claims = b64urlJson(parts[1]!);
    if (!head || !claims) return no("malformed");
    if (head["alg"] !== "RS256") return no("alg");
    if (typeof head["kid"] !== "string") return no("malformed");
    const key = await this.keyFor(head["kid"]);
    if (key === "unavailable") return { ok: false, status: 503, reason: "certs_unavailable" };
    if (!key) return no("kid_unknown");
    let signed = false;
    try {
      signed = verifySignature("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, "base64url"));
    } catch {
      signed = false;
    }
    if (!signed) return no("signature");
    const aud = claims["aud"];
    if (!(Array.isArray(aud) ? aud.includes(this.cfg.aud) : aud === this.cfg.aud)) return no("aud");
    if (claims["iss"] !== this.issuer) return no("iss");
    const now = Date.now() / 1000;
    if (typeof claims["exp"] !== "number" || claims["exp"] + SKEW_S < now) return no("expired");
    if (typeof claims["nbf"] === "number" && claims["nbf"] - SKEW_S > now) return no("not_yet_valid");
    // service token ⇒ common_name = client id；人 ⇒ email
    const id = [claims["common_name"], claims["email"], claims["sub"]].find((v): v is string => typeof v === "string" && v !== "") ?? "";
    return { ok: true, id: id.slice(0, 120) };
  }
}
