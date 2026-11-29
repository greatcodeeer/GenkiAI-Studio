/**
 * `/internal/*` 的 27 个前缀：每个要什么凭据、请求点名的是哪个项目 / Assistant（大纲 2-1，MODULES §5）。
 *
 * 为什么是一张表：准入有两处 —— http.ts 的 `/internal/*` 入口（本机回环 / 内部 socket 上的每个请求）与 Studio 侧的 cb 桥
 *（agent-client/boot.ts，工作机经接入端送来的每个请求）。两处各写一份「哪些路由是平台自己的、哪些路由点名了哪个项目」，
 * 迟早一边加了新路由另一边没加（「同一事实两个判据副本」—— 判据少问一层族的第 7 例）。冒烟 `smoke:internal-auth` 逐行对着
 * http.ts 的路由字面量核这张表：http.ts 多出一条表里没有的 `/internal/…` ⇒ 红。
 *
 * 归属的写法与 `proc.spawn.ctx.projectId`、席位 token 的 `p` 同一个字符串：项目 id，或 `staff:<staffId>`（语音查询席的
 * `staff:<id>:query` 归到同一个 Assistant）。
 */

/**
 * - `seat`：只认席位会话 token；token 的归属必须就是请求点名的那个。
 * - `seat-or-platform`：同上；没有有效 token 时只剩平台自己的回环调用（cloak-reaper 收尾时的浏览器态 `save`，见 http.ts）。
 * - `platform`：没有席位调用方（`owner-notify`：平台脚本 / 启动回执）。cb 桥**一律不转**这一类 —— 席位碰不到。
 */
export type InternalCredential = "seat" | "seat-or-platform" | "platform";

export interface InternalRouteRequest {
  body: Record<string, unknown> | null;
  query: URLSearchParams;
}

export interface InternalRoute {
  /** 精确路径，或以 `/` 结尾的前缀（`/internal/cron/` 覆盖 `add` / `list` / …）。 */
  prefix: string;
  credential: InternalCredential;
  /** 请求点名的归属；没点名 ⇒ null（处理者照旧 400 / 404 —— 那不是「与 token 不符」）。 */
  scopeOf: (req: InternalRouteRequest) => string | null;
  /** 2026-10-13 Ethan · Assistant 也能点名项目（Preview 的 `genkiai-web`、Remote Instance 的 `genkiai-remote`）：token 归属是 `staff:<id>` 时，
   *  点名的项目在这位 Assistant 的可见集合里、且本席有活的 chat 轮，也算对得上（http.ts `admitAssistantProjectCall`，`admitInternal` 第 4 步）。
   *  `any-turn` = 房间里谁发起的轮都行；`owner-turn` = 本轮发起人得是主人、没有别人并入（与邮箱同一条线）。 */
  assistantProject?: "any-turn" | "owner-turn";
}

/** Assistant 的归属：语音查询席（`<id>:query`）与聊天席是同一个 Assistant。 */
export function staffScope(staffId: string): string {
  return `staff:${staffId.replace(/:query$/, "")}`;
}

/** `GENKIAI_SESSION_KEY` → 归属：`studio:<项目>` ⇒ 项目 id；`staff:<id>[:query]` ⇒ `staff:<id>`；其它 ⇒ null。 */
export function scopeFromSessionKey(sessionKey: unknown): string | null {
  if (typeof sessionKey !== "string") return null;
  if (sessionKey.startsWith("studio:") && sessionKey.length > 7) return sessionKey.slice(7);
  if (sessionKey.startsWith("staff:") && sessionKey.length > 6) return staffScope(sessionKey.slice(6));
  return null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const bySessionKey = (r: InternalRouteRequest): string | null => scopeFromSessionKey(r.body?.["sessionKey"]);
const byBodyProject = (r: InternalRouteRequest): string | null => str(r.body?.["projectId"]);
const byQueryProject = (r: InternalRouteRequest): string | null => str(r.query.get("projectId"));
const none = (): null => null;

/** 与 http.ts 的路由逐条对应（顺序同 MODULES §5）。改路由先改这里，冒烟对账。 */
export const INTERNAL_ROUTES: readonly InternalRoute[] = [
  { prefix: "/internal/browser-state", credential: "seat-or-platform", scopeOf: bySessionKey },
  { prefix: "/internal/ask", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/gate", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/staff/tool", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/staff/memory", credential: "seat", scopeOf: bySessionKey },
  // 2026-10-10 · 成员邮箱（`genkiai-mail`）：Assistant 席 `staff:<id>` 与项目席 `studio:<pid>` 同一条路，归属 = 会话键
  { prefix: "/internal/mail/", credential: "seat", scopeOf: bySessionKey },
  // T351 · 聊天里的 HTML 面板（`genkiai-panel`）：两种席位同一条路，归属 = 会话键；落在哪间房、替谁画由 panel/routes.ts 按本轮定
  { prefix: "/internal/panel/", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/queue/confirm", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/queue/manage", credential: "seat", scopeOf: bySessionKey },
  // 担保凭据（vouch-credential.ts）：席位的 ask-user MCP 服务进程起来时领一次；归属 = 会话键（项目席 `studio:<p>`、Assistant `staff:<id>`）
  { prefix: "/internal/vouch/claim", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/chat/context", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/engine/context", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/owner-notify", credential: "platform", scopeOf: none },
  { prefix: "/internal/bug/file", credential: "seat", scopeOf: bySessionKey },
  { prefix: "/internal/cron/", credential: "seat", scopeOf: byBodyProject },
  { prefix: "/internal/seat/root", credential: "seat", scopeOf: byBodyProject },
  { prefix: "/internal/issue/", credential: "seat", scopeOf: byBodyProject },
  // T293 同域建议：归属 = 发送方项目（body.projectId）；目标项目由处理者按共享域另判
  { prefix: "/internal/suggest/", credential: "seat", scopeOf: byBodyProject },
  // `matlab/status` 不点名项目（只读宿主配置）⇒ null：任何活会话的 token 都过；set / clear 点名项目
  { prefix: "/internal/matlab/", credential: "seat", scopeOf: byBodyProject },
  // 2026-10-21 · 内置 ElevenLabs MCP 的 Space 级 key（genkiai-elevenlabs）：`status` 不点名项目（只报有没有 key）⇒ null；set / clear 点名项目。
  // Assistant 也能配（key 是整个 Space 的）：点名可见项目、且是主人起的轮（与 Remote Instance 同一条线 —— 写的是 Space 的凭据）
  { prefix: "/internal/elevenlabs/", credential: "seat", scopeOf: byBodyProject, assistantProject: "owner-turn" },
  { prefix: "/internal/device-preview/ensure", credential: "seat", scopeOf: byBodyProject },
  { prefix: "/internal/device-preview/status", credential: "seat", scopeOf: byQueryProject },
  { prefix: "/internal/web-preview/ensure", credential: "seat", scopeOf: byBodyProject, assistantProject: "any-turn" },
  { prefix: "/internal/web-preview/status", credential: "seat", scopeOf: byQueryProject, assistantProject: "any-turn" },
  { prefix: "/internal/web-preview/logs", credential: "seat", scopeOf: byQueryProject, assistantProject: "any-turn" },
  { prefix: "/internal/web-preview/stop", credential: "seat", scopeOf: byBodyProject, assistantProject: "any-turn" },
  // 远程协助（genkiai-remote）：每个动词都是 POST JSON、点名 body.projectId（file / get 分片也一样 —— 回调桥只转 GET / POST）
  { prefix: "/internal/remote/", credential: "seat", scopeOf: byBodyProject, assistantProject: "owner-turn" },
];

/** 路径（已规范化、不带查询串）→ 表里那一条；不认识的 `/internal/…` ⇒ null（准入按 `seat` 处理：没有 token 进不来）。 */
export function internalRouteOf(pathname: string): InternalRoute | null {
  for (const r of INTERNAL_ROUTES) {
    if (r.prefix.endsWith("/") ? pathname.startsWith(r.prefix) && pathname.length > r.prefix.length : pathname === r.prefix) return r;
  }
  return null;
}
