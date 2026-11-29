/**
 * T146(grade#1 R3/R4) · 「这一发**真的**是从我自己的隧道进来的」——进程内证据。
 *
 * 先说清楚被推翻的那版：我原来让租户信 `x-forwarded-by: genkiai-relay`。
 * 那个头在**经 relay** 的路径上确实不可伪造（relay 的 `sanitizeHeaders` 无条件覆写它），
 * 但租户**同时还directly 可达**（母舰 `zion.rsi.am` 就在公网上，本地开发也是）——
 * 直连时那就是一个普通的、谁都能写的请求头。于是「伪造 `x-forwarded-by` + 伪造身份断言」
 * 就能铸出任意身份的会话：**我自己写的 R4 说"回落不许变成后门"，而我恰好造了那个后门**。
 *
 * 修法不靠更多的头，靠**位置**：隧道来的请求是由 `relay-client.ts` 在**本进程内**重新发往
 * `127.0.0.1:<localPort>` 的 —— 它与 `AuthService` 同处一个进程。于是进程启动时摇一个
 * 256 位随机数，只有 relay-client 会把它盖在它转发的那些请求上；网络上的任何人都猜不到，
 * 也没有任何一条路径会把它回显出去。
 *
 * 三条纪律：
 *  - relay-client 盖章前**先删掉**入站的同名头（否则外面可以经 relay 把它捎进来）；
 *  - relay 侧的 `sanitizeHeaders` 也把它删掉（纵深，同上）；
 *  - 值只留在内存、永不落盘、永不进日志。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

export const RELAY_PROOF_HEADER = "x-genkiai-relay-proof";

let proof: string | null = null;

/** 本进程的隧道证据（首次取用时生成）。 */
export function relayProof(): string {
  proof ??= randomBytes(32).toString("base64url");
  return proof;
}

/** 这一发是不是本进程的 relay-client 转进来的。 */
export function isFromOwnRelayTunnel(headers: Record<string, unknown>): boolean {
  const got = headers[RELAY_PROOF_HEADER];
  if (typeof got !== "string" || got.length === 0) return false;
  // 常量时间比较（第5轮纵深）：别让逐字符短路把这枚进程内证据一字节一字节试出来。
  // 这是环回头、侧信道极弱，但秘密比较本就该等长 + timingSafeEqual；长度不等直接 false（长度是定值，不算泄漏）。
  const a = Buffer.from(got);
  const b = Buffer.from(relayProof());
  return a.length === b.length && timingSafeEqual(a, b);
}
