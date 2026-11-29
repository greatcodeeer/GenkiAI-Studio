/**
 * T237 · 席位记忆命名空间与席位令牌（服务端绑定身份的唯一实现）。
 *
 * 命名空间 = 「租户 + Aide 席位 + 主人」三元组 → 引擎里的 userId / sessionKey 都是同一串
 * `aide:<tenant>:<seatId>:<ownerUserId>`（utils.extractUserId 对它整键原样返回）。
 *
 * 令牌：`POST /tenant/seat-token`（经已认证通道：主站本机秘密 / relay 租户通道）铸出，
 * 每个命名空间同时只有一枚有效令牌（再铸即作废旧的）；磁盘只存 sha256，明文只回给铸它的人。
 * 之后 recall / remember / forget / append / summary / clear 一律只认 `Authorization: Bearer <token>`，
 * **请求体 / MCP 实参里的任何身份字段都不参与**（rubric R1 / R4 红线 b）。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { AIDE_KEY_PREFIX } from "../shared/utils.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("seat-registry");

export const MAIN_TENANT = "main";

export interface SeatNamespace {
  tenant: string;
  seatId: string;
  ownerUserId: string;
}

/** id 允许的字符：字母数字 `_ . @ -`；其余字符按 `%HH` 转义（冒号是三元组分隔符，绝不能原样出现）。 */
export function sanitizeId(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new Error(`${label} must be a string`);
  const v = raw.trim();
  if (!v) throw new Error(`${label} must not be empty`);
  if (v.length > 120) throw new Error(`${label} too long`);
  return v.replace(/[^A-Za-z0-9_.@-]/g, (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** 租户 id 形状（relay 子域同款：小写字母数字与连字符，首字符字母数字）。 */
export function sanitizeTenant(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("tenant must be a string");
  const v = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(v)) throw new Error("tenant has an invalid shape");
  return v;
}

export function namespaceKey(ns: SeatNamespace): string {
  return `${AIDE_KEY_PREFIX}${ns.tenant}:${ns.seatId}:${ns.ownerUserId}`;
}

export function parseNamespaceKey(key: string): SeatNamespace | null {
  if (!key.startsWith(AIDE_KEY_PREFIX)) return null;
  const parts = key.slice(AIDE_KEY_PREFIX.length).split(":");
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  return { tenant: parts[0]!, seatId: parts[1]!, ownerUserId: parts[2]! };
}

interface RegistryFile {
  version: 1;
  /** sha256(token) → 命名空间键 */
  tokens: Record<string, { key: string; mintedAt: string }>;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class SeatRegistry {
  private data: RegistryFile = { version: 1, tokens: {} };

  constructor(private readonly filePath: string) {}

  load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<RegistryFile>;
      if (raw && raw.version === 1 && raw.tokens && typeof raw.tokens === "object") this.data = { version: 1, tokens: raw.tokens };
    } catch {
      this.data = { version: 1, tokens: {} };
    }
    log.info({ path: this.filePath, tokens: Object.keys(this.data.tokens).length }, "seat registry loaded");
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  /** 铸一枚新令牌并作废该命名空间的旧令牌。返回明文（只此一次）。 */
  mint(ns: SeatNamespace): { token: string; key: string } {
    const key = namespaceKey(ns);
    for (const [h, rec] of Object.entries(this.data.tokens)) if (rec.key === key) delete this.data.tokens[h];
    const token = `gmt_${randomBytes(24).toString("hex")}`;
    this.data.tokens[hashToken(token)] = { key, mintedAt: new Date().toISOString() };
    this.persist();
    log.info({ tenant: ns.tenant, seatId: ns.seatId }, "seat token minted");
    return { token, key };
  }

  /** 令牌 → 命名空间；未知/已作废 → null。 */
  resolve(token: string): (SeatNamespace & { key: string }) | null {
    if (typeof token !== "string" || !token.startsWith("gmt_")) return null;
    const rec = this.data.tokens[hashToken(token)];
    if (!rec) return null;
    const ns = parseNamespaceKey(rec.key);
    return ns ? { ...ns, key: rec.key } : null;
  }

  /** 该命名空间的令牌全部作废（清空记忆时不作废——清空后席位还要继续记；删席位时调）。 */
  revoke(ns: SeatNamespace): number {
    const key = namespaceKey(ns);
    let n = 0;
    for (const [h, rec] of Object.entries(this.data.tokens)) {
      if (rec.key !== key) continue;
      delete this.data.tokens[h];
      n++;
    }
    if (n) this.persist();
    return n;
  }

  size(): number {
    return Object.keys(this.data.tokens).length;
  }

  /** 该命名空间此刻有没有有效令牌（= 已经算在租户的命名空间数里）。 */
  has(ns: SeatNamespace): boolean {
    const key = namespaceKey(ns);
    for (const rec of Object.values(this.data.tokens)) if (rec.key === key) return true;
    return false;
  }

  /** 该租户有多少个命名空间（每个命名空间同时只有一枚有效令牌，所以就是它名下的令牌数）。 */
  countByTenant(tenant: string): number {
    const prefix = `${AIDE_KEY_PREFIX}${tenant}:`;
    let n = 0;
    for (const rec of Object.values(this.data.tokens)) if (rec.key.startsWith(prefix)) n++;
    return n;
  }
}
