import { createHash, randomBytes, randomUUID } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 短随机 id（21 字符，nanoid 同强度）。带时间前缀便于按 id 粗排。 */
export function newId(prefix = ""): string {
  const bytes = randomBytes(16);
  let s = "";
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `${prefix}${Date.now().toString(36)}${s}`;
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * R8-D2 · 会话票在库里（auth_tokens.token）只存这个：`sha256:` + hex。明文只在签发那一刻交给客户端，
 * 库文件 / 备份 / 一次越权读库都不再等于拿到能直接登录的票。
 */
export function sessionTokenKey(token: string): string {
  return `sha256:${createHash("sha256").update(token).digest("hex")}`;
}

export function newUuid(): string {
  return randomUUID();
}

