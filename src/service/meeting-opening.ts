/**
 * 2026-09-17 第三版 · 会议**开场授权**（audit @ bafd9cd1 第二轮 F1' / F2'，Ethan 拍板「平台签发」）。
 *
 * 「本周会议分钟只闸开场、开了场照常处理」这句承诺认的是**开场那一刻**。谁来证明「这场是有余额时开的」？
 * 第一轮修法让客户端交一份数字快照，服务端信它——主站本机有 OpenAI key 时直打、平台闸不在路上，登录成员手搓一帧就能无限转写；
 * 平台侧的兜底闸也认不出合法开场（三场并发、前两场记完超过宽限，第三场被 402）。所以改成：**平台**（本周分钟台账的唯一持有者）
 * 在 `/voice/budget { open:true }` 上按余额签一枚 HMAC 授权，Studio 与客户端只搬运；Studio 转写前经 `/voice/budget { admit:true, opening? }`
 * **准入**（`voice-api.ts admitMeeting`：授权有效 ⇒ 验签 + 单次消费放行；没带 / 无效但本周还开得了 ⇒ 补签正本放行；都不行 ⇒ 不放行），
 * 经平台转写的每一段 `/voice/meeting { opening }` 验签（不消费）就跳过兜底闸。
 *
 * 形状 `mo1.<base64url(claims)>.<base64url(hmac-sha256)>`；claims = { v:1, u:userKey, w:本周键, id, iat, exp }。
 * 到期 = 一场上限 90 min + 60 min 松弛（上传 / 断线补发）；过期或跨周 ⇒ 无效 ⇒ 按当前余额兜底（录音不丢，只可能 hold 到周一）。
 * 单次消费在进程内存（重启清空 = 可忽略的重放窗口，且仍受到期约束）。密钥：`data/meeting-opening.secret`（首启生成、0600）或 env。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 一枚授权的有效期：一场上限（90 min）+ 60 min 松弛。 */
export const MEETING_OPENING_TTL_MS = (90 + 60) * 60_000;
/** 线上 / 落库的 token 长度上限（Studio shared `isMeetingOpening` 同值）。 */
export const MEETING_OPENING_TOKEN_MAX = 512;
const PREFIX = "mo1";

export interface MeetingOpeningClaims {
  v: 1;
  /** 台账用户键（`voiceUserKey`：邮箱优先 ⇒ 主站 / 任意 Space 同一个人同一把） */
  u: string;
  /** 签发时所在的周（`voiceBudgetWeekKey`）——跨周即无效（周一重置后余额本来就有） */
  w: string;
  id: string;
  iat: number;
  exp: number;
}
export type MeetingOpeningReason = "malformed" | "signature" | "user" | "week" | "expired" | "consumed";
export type MeetingOpeningVerdict = { ok: true; claims: MeetingOpeningClaims } | { ok: false; reason: MeetingOpeningReason };

export class MeetingOpeningSigner {
  /** 已消费的授权 id → 到期（到期后剪掉；重启清空） */
  private readonly used = new Map<string, number>();

  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {
    if (typeof secret !== "string" || secret.length < 16) throw new Error("meeting opening secret must be at least 16 characters");
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("base64url");
  }

  /** 签一枚：调用方已判过「本周还开得了」。 */
  issue(userKey: string, weekKey: string): string {
    const iat = this.now();
    const claims: MeetingOpeningClaims = { v: 1, u: userKey, w: weekKey, id: randomBytes(9).toString("base64url"), iat, exp: iat + MEETING_OPENING_TTL_MS };
    const payload = Buffer.from(JSON.stringify(claims), "utf-8").toString("base64url");
    this.prune(iat);
    return `${PREFIX}.${payload}.${this.sign(payload)}`;
  }

  /**
   * 验签。`consume:true` = 准入（`admitMeeting`）里那一次核对（同一枚只放行一场）；不带 = 经平台转写的每一段（不消费，已消费的也认——
   * 那是同一场的后续切片）。
   */
  verify(token: unknown, userKey: string, weekKey: string, opts: { consume?: boolean } = {}): MeetingOpeningVerdict {
    if (typeof token !== "string" || !token || token.length > MEETING_OPENING_TOKEN_MAX) return { ok: false, reason: "malformed" };
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) return { ok: false, reason: "malformed" };
    const payload = parts[1];
    const given = Buffer.from(parts[2], "utf-8");
    const expected = Buffer.from(this.sign(payload), "utf-8");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "signature" };
    let claims: Partial<MeetingOpeningClaims> | null = null;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as Partial<MeetingOpeningClaims>;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (!claims || typeof claims !== "object" || claims.v !== 1 || typeof claims.u !== "string" || typeof claims.w !== "string" || typeof claims.id !== "string" || !claims.id || typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
      return { ok: false, reason: "malformed" };
    }
    if (claims.u !== userKey) return { ok: false, reason: "user" };
    if (claims.w !== weekKey) return { ok: false, reason: "week" };
    const now = this.now();
    if (now >= claims.exp || claims.iat > now + 60_000) return { ok: false, reason: "expired" };
    if (opts.consume) {
      this.prune(now);
      if (this.used.has(claims.id)) return { ok: false, reason: "consumed" };
      this.used.set(claims.id, claims.exp);
    }
    return { ok: true, claims: claims as MeetingOpeningClaims };
  }

  /** 已消费且未到期的授权数（冒烟 / 排查用）。 */
  get consumedCount(): number {
    this.prune(this.now());
    return this.used.size;
  }

  private prune(now: number): void {
    for (const [id, exp] of this.used) if (exp <= now) this.used.delete(id);
  }
}

/** 读密钥文件；没有就生成 32 字节随机 hex 写回（0600）。 */
export function loadOrCreateOpeningSecret(file: string): string {
  try {
    const s = readFileSync(file, "utf-8").trim();
    if (s.length >= 32) return s;
  } catch {
    /* 首次启动：还没有 */
  }
  const secret = randomBytes(32).toString("hex");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${secret}\n`, { encoding: "utf-8", mode: 0o600 });
  return secret;
}
