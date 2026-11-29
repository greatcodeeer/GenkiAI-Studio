/**
 * cb 桥的准入（大纲 2-1，PROTOCOL §4.3「认证两层」，威胁模型 S3 / S14 与 §4 第 3 步）。
 *
 * 连接本身只证明「这是那台机器」（第一层：本机 = socket 文件权限，远程 = 机器 token，3-1）；第二层是请求头里的席位会话 token：
 * Studio 在 `proc.spawn` 时为 (机器, 项目 / Assistant, 会话) 铸的那一枚。这里在**转给** `/internal/*` 之前把两层对上：
 *   - 路径先规范化（`internalCbPath`：`/internal/../api/…` 这种在这里就解开），不在 `/internal/` 下的交给 forwardCb 回 404；
 *   - 平台路由（`owner-notify`）不转：没有席位是它的合法调用方（internal-routes.ts）；
 *   - token 验不过 ⇒ 401 当场回；
 *   - token 的机器 ≠ 这条链路的机器 ⇒ 丢弃并计数（link-host 回 EAUTH）：别的机器的会话 token 出现在这条链路上，本身就是伪造或错接。
 * 过了闸的请求原样转（带着 token），http.ts 的 `admitInternal` 再验一遍并核归属 —— 两处用同一个 authority、同一张路由表，
 * 桥这一道管的是「机器」，http 那一道管的是「项目」。接入端给的 `ch` 只是提示，这里不看。
 */
import { SEAT_TOKEN_HEADER, type MachineId } from "@genkiai-studio/shared/agent-protocol";
import { internalRouteOf } from "../internal-routes.js";
import { SEAT_TOKEN_REFUSAL_TEXT, type SeatTokenAuthority } from "../seat-token.js";
import type { CbGate, CbGateVerdict, CbReply } from "./link-host.js";

/**
 * 工作机送来的路径先按 URL 规则**规范化**（`.` / `..` 段、`%2e` 之类在这里就解开），规范化之后的 pathname 必须落在 `/internal/` 下，
 * 转出去的也是规范化之后的那一份 —— 只看原串的话 `/internal/../api/…` 会过闸，到了 Studio 的路由那边再被解成 `/api/…`，
 * 以「内部连接」的身份打到用户面上。不是合法路径 ⇒ null。
 */
export function internalCbPath(raw: string): string | null {
  if (!raw.startsWith("/")) return null;
  let url: URL;
  try {
    url = new URL(raw, "http://localhost");
  } catch {
    return null;
  }
  if (url.origin !== "http://localhost" || !url.pathname.startsWith("/internal/")) return null;
  return url.pathname + url.search;
}

function refuse(status: 401 | 403, code: string, message: string): CbGateVerdict {
  const reply: CbReply = { status, headers: { "content-type": "application/json" }, body: JSON.stringify({ code, message }) };
  return { pass: false, reply };
}

/** 这台机器的链路的准入闸；`authority` 每次现取（studio.ts 启动时装的那一把；没装 ⇒ 一律 401，不装 ≠ 不验）。 */
export function cbGateFor(machine: MachineId, authority: () => SeatTokenAuthority | null): CbGate {
  return (req) => {
    const path = internalCbPath(req.path);
    if (path === null) return { pass: true }; // forwardCb 回 404，不进 Studio 的 handler
    const route = internalRouteOf(new URL(path, "http://localhost").pathname);
    if (route?.credential === "platform") return refuse(403, "platform_only", "this internal route serves the platform itself, not seat sessions");
    const a = authority();
    const verdict = a ? a.verify(req.headers[SEAT_TOKEN_HEADER]) : null;
    if (!verdict?.ok) {
      if (!verdict) return refuse(401, "seat_tokens_unavailable", "this Studio cannot verify seat session tokens");
      return refuse(401, verdict.code, SEAT_TOKEN_REFUSAL_TEXT[verdict.code]);
    }
    if (verdict.claims.m !== machine) return { pass: false, drop: `the seat session token was issued for machine ${verdict.claims.m}, not this link's machine` };
    return { pass: true };
  };
}
