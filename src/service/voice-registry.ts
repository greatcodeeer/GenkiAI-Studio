/**
 * 2026-09-08 · 平台语音委托凭据（Ethan 拍板：签发与记账集中到主站，租户机不存网关 key）。
 *
 * 一枚凭据 = 「租户 + 用户」二元组的委托证明：`POST /tenant/voice-token`（经**已认证通道**：主站本机秘密 /
 * relay 租户通道）铸出，**72 小时**有效，Studio 每天 0 点轮换一次（三天有效期给足冗余：主站或 relay 短暂
 * 不可达也不会到点断服）。磁盘只存 sha256，明文只回给铸它的那一次请求。
 *
 * 用户键（预算台账的分桶键）跨实例统一：**平台核过**的邮箱按邮箱（同一个人在主站和任意 Space 共用同一份每日预算），
 * 租户自报、平台没核过的邮箱只在本租户内（A5b-1），没有邮箱（dev 登录之类）回落到「租户 + 实例内 userId」。
 * 租户 id **只来自通道**，请求体说了不算。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("voice-registry");

/** 委托凭据有效期（Ethan 2026-09-08 指定 72 小时）。 */
export const VOICE_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;
export const VOICE_TOKEN_PREFIX = "vgt_";

export interface VoiceIdentity {
  tenant: string;
  /** 预算台账的分桶键：`mail:<小写邮箱>`（平台核过）、`tmail:<租户>:<小写邮箱>`（租户自报）或 `inst:<租户>:<userId>`。 */
  userKey: string;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 邮箱形状（只做粗校验：有 @、两侧非空、无空白）。 */
function looksLikeEmail(v: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

/**
 * 用户键：邮箱优先，否则「租户 + 实例内 id」。两条都不成立就抛 —— 宁可不铸凭据，也不铸一个会把所有人算成同一个人的键。
 * `emailVerified` 必填（A5b-1）：只有平台核过的邮箱才得到跨主站 / Space 的 `mail:` 键（同一个人 = 同一份预算与预设）；
 * 没核过的落 `tmail:<租户>:` —— 报别人的邮箱只拿到自己租户里的一个新桶。
 */
export function voiceUserKey(tenant: string, raw: { userEmail?: unknown; userId?: unknown }, emailVerified: boolean): string {
  const email = typeof raw.userEmail === "string" ? raw.userEmail.trim().toLowerCase() : "";
  if (email && looksLikeEmail(email) && email.length <= 160) return emailVerified ? `mail:${email}` : `tmail:${tenant}:${email}`;
  const id = typeof raw.userId === "string" ? raw.userId.trim() : "";
  if (!id) throw new Error("voice token needs userEmail or userId");
  if (id.length > 120) throw new Error("userId too long");
  return `inst:${tenant}:${id.replace(/[^A-Za-z0-9_.@-]/g, (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`)}`;
}

interface RegistryFile {
  version: 1;
  /** sha256(token) → 身份 + 到期 */
  tokens: Record<string, { tenant: string; userKey: string; mintedAt: string; expiresAt: number }>;
}

export class VoiceTokenRegistry {
  private data: RegistryFile = { version: 1, tokens: {} };

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<RegistryFile>;
      if (raw && raw.version === 1 && raw.tokens && typeof raw.tokens === "object") this.data = { version: 1, tokens: raw.tokens };
    } catch {
      this.data = { version: 1, tokens: {} };
    }
    const pruned = this.prune();
    log.info({ path: this.filePath, tokens: Object.keys(this.data.tokens).length, pruned }, "voice token registry loaded");
  }

  /** 过期的直接扔掉（不必等下次 resolve）。返回清掉的条数。 */
  private prune(): number {
    const now = this.now();
    let n = 0;
    for (const [h, rec] of Object.entries(this.data.tokens)) {
      if (rec.expiresAt > now) continue;
      delete this.data.tokens[h];
      n++;
    }
    return n;
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  /** 铸一枚新凭据并作废该「租户 + 用户」的旧凭据（每天 0 点轮换即走这条）。明文只此一次。 */
  mint(id: VoiceIdentity): { token: string; expiresAt: number } {
    this.prune();
    for (const [h, rec] of Object.entries(this.data.tokens)) {
      if (rec.tenant === id.tenant && rec.userKey === id.userKey) delete this.data.tokens[h];
    }
    const token = `${VOICE_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
    const expiresAt = this.now() + VOICE_TOKEN_TTL_MS;
    this.data.tokens[hashToken(token)] = { tenant: id.tenant, userKey: id.userKey, mintedAt: new Date(this.now()).toISOString(), expiresAt };
    this.persist();
    log.info({ tenant: id.tenant, expiresAt: new Date(expiresAt).toISOString() }, "voice delegation token minted");
    return { token, expiresAt };
  }

  /** 凭据 → 身份；未知 / 过期 ⇒ null（过期的顺手清掉）。 */
  resolve(token: string): (VoiceIdentity & { expiresAt: number }) | null {
    if (typeof token !== "string" || !token.startsWith(VOICE_TOKEN_PREFIX)) return null;
    const rec = this.data.tokens[hashToken(token)];
    if (!rec) return null;
    if (rec.expiresAt <= this.now()) {
      this.prune();
      this.persist();
      return null;
    }
    return { tenant: rec.tenant, userKey: rec.userKey, expiresAt: rec.expiresAt };
  }

  size(): number {
    return Object.keys(this.data.tokens).length;
  }
}
