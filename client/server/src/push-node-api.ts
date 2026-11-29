/**
 * 2026-10-30 自节点 · App 向中心 relay 换推送句柄之前要的**登记票据**（research/self-node-docker-plan-2026-10-30.md §3.1）。
 *
 * `POST /api/push/ticket`（登录用户）⇒ `{ ticket, relayUrl, nodeId }`：ticket 由本节点用 nodeSecret 签（push-relay-client.ts），
 * 5 分钟有效；App 拿它直连 relay `POST /push/v1/handles {ticket, apnsToken, installId}` 换句柄，再把句柄交回 `/api/devices`
 *（句柄与 APNs token 同形 64 hex，登记表零改动）。没有 `cfg.pushRelay` / 节点还没在 relay 注册成功 ⇒ 503 `push_unavailable`。
 * `/api/push/` 下别的路径 404、别的方法 405。路由由 http.ts 在登录闸之后挂（`handlePushNodeApi`），返回 true = 这一发已答。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { User } from "@genkiai-studio/shared/types";
import type { StudioConfig } from "./config.js";
import type { PushRelayClient } from "./push-relay-client.js";

/** 本模块只读的那几样（http.ts 的 HttpDeps 是它的超集；冒烟传最小对象）。`registered` / `ticket` 写成可选：HttpDeps 里 /api/meta 只要
 *  `nodeId()` 的窄类型也能交进来（接线 = PushRelayClient，两样都在）；缺了就当没注册 ⇒ 503。 */
export interface PushNodeHttpDeps {
  cfg: Pick<StudioConfig, "pushRelay">;
  pushNode?: (Pick<PushRelayClient, "nodeId"> & Partial<Pick<PushRelayClient, "registered" | "ticket">>) | null;
}

export async function handlePushNodeApi(deps: PushNodeHttpDeps, req: IncomingMessage, res: ServerResponse, path: string, user: Pick<User, "id">): Promise<boolean> {
  if (!path.startsWith("/api/push/")) return false;
  if (path !== "/api/push/ticket") return json(res, 404, { code: "no_such_route", message: "Unknown push route" });
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST", "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify({ code: "method_not_allowed", message: "Use POST" }));
    return true;
  }
  const relayUrl = deps.cfg.pushRelay?.url.trim().replace(/\/+$/, "") ?? "";
  const node = deps.pushNode;
  const nodeId = relayUrl && node?.registered?.() ? node.nodeId() : null;
  const ticket = nodeId ? (node?.ticket?.(user.id) ?? null) : null;
  if (!relayUrl || !nodeId || !ticket) {
    return json(res, 503, { code: "push_unavailable", message: relayUrl ? "This node has not registered with the push relay yet — try again in a minute" : "iOS push is not set up on this node (STUDIO_PUSH_RELAY_URL is not set)" });
  }
  return json(res, 200, { ticket, relayUrl, nodeId });
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
  return true;
}
