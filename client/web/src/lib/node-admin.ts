/**
 * 2026-10-30 自节点 · web 侧的节点口：密码登录 / 首启 / 凭邀请注册（AUTH 工作流的 `/api/auth/*`）与管理页 `/api/node/*`（server admin-api.ts）。
 *
 * shared `StudioApi.req` 是私有的，这里用同一份登录头（`api.authHeaders()`）自己发；错误照 shared 的口径抛 `ApiError`（code + 本地化 message）。
 * `/api/meta` 的自节点几位（passwordAuth / setupRequired / node）经 `nodeMetaOf` 读 —— shared 类型补上之前也能编译。
 */
import { api, ApiError, localizeServerMessage, type AiBillingMeta, type BackupManifest, type LoginResult, type ServerMeta, type UserLang, type UserRole } from "@genkiai-studio/shared";

/** `/api/meta` 里自节点那几位（AUTH 工作流加进 shared `ServerMeta`）。 */
export interface NodeMetaBits {
  passwordAuth?: boolean;
  setupRequired?: boolean;
  node?: { name: string; id: string | null; auth: "password" };
}

export function nodeMetaOf(meta: ServerMeta | null | undefined): NodeMetaBits {
  return (meta ?? {}) as NodeMetaBits;
}

/**
 * 2026-11-05 Ethan「管理员直接进入 admin」· 节点上 `/` 是入口：owner 由此进 `/admin`；Studio 本身住在 `/studio`
 * （管理页的 Enter Studio 去这里，刷新不弹回管理页）。其余路径 App.tsx 照旧都画 Studio，服务端的 SPA 兜底都交 index.html。
 */
export const STUDIO_PATH = "/studio";

/**
 * 当前地址是不是要换到管理页：`"/admin"` = 换；`"wait"` = 身份还不知道，先别挂 Studio；null = 就地画。
 * 只认裸的 `/`：带参数的是别的落点（推送深链 `/?p=` 要的是那个项目，见 push.ts `consumeDeepLink`）。
 * 成员不等 meta（他们的入口就是 Studio）；meta 取失败 ⇒ 就地画，不把人卡在空白页。
 */
export function nodeRootLanding(
  url: { pathname: string; search: string; hash: string },
  who: { isNode: boolean | null; role: UserRole | null; metaFailed: boolean },
): "/admin" | "wait" | null {
  if (url.pathname !== "/" || url.search || url.hash) return null;
  if (who.role && who.role !== "owner") return null;
  if (who.isNode === null) return who.metaFailed ? null : "wait";
  if (!who.isNode) return null;
  return who.role ? "/admin" : "wait";
}

export async function nodeReq<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...api.authHeaders() };
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(`${api.getBaseUrl()}${path}`, { method, headers, credentials: "same-origin", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  } catch (err) {
    throw new ApiError(0, "network", err instanceof Error ? err.message : "Network request failed");
  }
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      const v: unknown = JSON.parse(text);
      if (v && typeof v === "object") parsed = v as Record<string, unknown>;
    } catch {
      parsed = text.length <= 200 ? { message: text } : {};
    }
  }
  if (!res.ok) throw new ApiError(res.status, String(parsed["code"] ?? res.status), localizeServerMessage(String(parsed["message"] ?? `Request failed (HTTP ${res.status})`)));
  return parsed as T;
}

// ── 登录三张表（LoginView）──────────────────────────────────────────

export function passwordLogin(email: string, password: string): Promise<LoginResult> {
  return nodeReq<LoginResult>("POST", "/api/auth/password", { email, password });
}

export function setupNode(setupToken: string, email: string, name: string, password: string): Promise<LoginResult> {
  return nodeReq<LoginResult>("POST", "/api/auth/setup", { setupToken, email, name, password });
}

/** 凭邀请链接注册。2026-11-04 用户名制：`login` = 受邀人自己起的用户名（或邮箱）；管理页发的链接邀请没有邮箱，服务端不收空的。 */
export function registerWithInvite(token: string, login: string, name: string, password: string): Promise<LoginResult> {
  return nodeReq<LoginResult>("POST", "/api/auth/register", { token, login, name, password });
}

/** 2026-11-04 · 凭一次性重置链接（/reset?token=）设新密码：成功即登录态（与注册同形），这个账号别处的会话全部登出。 */
export function resetWithLink(token: string, password: string): Promise<LoginResult> {
  return nodeReq<LoginResult>("POST", "/api/auth/reset", { token, password });
}

// ── 管理页（AdminView）──────────────────────────────────────────────

export interface NodeHostStats {
  at: number;
  cpuPct: number | null;
  cpus: number;
  memUsedMb: number;
  memTotalMb: number;
  disks: Array<{ mount: string; usedGb: number; totalGb: number }>;
}

export interface NodeAdminUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: number | null;
  hasPassword: boolean | null;
}

export interface NodeAdminInvite {
  id: string;
  email: string;
  invitedByName: string;
  createdAt: number;
  claimedAt?: number;
  teamId?: string;
  expiresAt?: number | null;
}

export interface NodeAdminCliProvider {
  active: string;
  accounts: Array<{ id: string; label: string; email: string | null; exists: boolean; loggedIn: boolean | null }>;
}

export interface NodeAdminStatus {
  build: { version: string; sha: string; publishedAt: number | null };
  uptimeMs: number;
  node: { name: string; id: string | null; relayUrl: string | null; pushRegistered: boolean; lastHeartbeatAt: number | null };
  host: NodeHostStats | null;
  memory: { url: string | null; health: { ok: boolean; status: number | null; at: number; detail: string | null } | null };
  cloak: { host: string; port: number };
  agent: { machineId: string; state: string; since: number | null; neverConnected: boolean } | null;
  /** `gemini` 只有认得 Gemini 的服务端才带。 */
  cli: Record<"claude" | "codex", NodeAdminCliProvider> & { gemini?: NodeAdminCliProvider };
  backup: BackupManifest | null;
  users: NodeAdminUser[];
  invites: NodeAdminInvite[];
  teams: Array<{ id: string; name: string; isAdmin: boolean }>;
  billing: AiBillingMeta | null;
  updater: boolean;
  /** 2026-10-31 · 左栏「版本」块：镜像仓库里 `STUDIO_IMAGE_REF`（.env 的 GENKIAI_IMAGE:GENKIAI_TAG）那一 tag 的构建 sha（OCI revision 标签），与 build.sha 比；查不到 ⇒ latestSha null + error */
  update: { imageRef: string | null; latestSha: string | null; available: boolean | null; checkedAt: number | null; error: string | null; checking: boolean };
  /** 2026-11-04 · 自动更新（node-auto-update.ts）：开关与最近一拍；老服务端缺席、没接自动更新器 ⇒ null */
  autoUpdate?: NodeAutoUpdate | null;
  /** 2026-11-05 · 新成员默认语言（owner 选的值；没选过 ⇒ 跟 owner 自己的 Output Lang）。老服务端缺席 ⇒ 不画这个控件 */
  defaultLang?: UserLang;
  can: { resetLink: boolean; removeUser: boolean; backup: boolean };
}

export interface NodeAutoUpdate {
  enabled: boolean;
  tickMs: number;
  lastTickAt: number | null;
  lastOutcome: "off" | "stopped" | "no-updater" | "no-backup" | "unknown" | "up-to-date" | "backoff" | "busy" | "running" | "started" | "failed" | null;
  busy: { autoRuns: number; chats: number } | null;
  lastAttempt: { at: number; sha: string; result: "started" | "backup_failed" | "updater_failed"; detail: string | null } | null;
  /** 准入闸此刻由自动更新关着（备份 / 更新器在跑，或已开始、等换容器） */
  draining?: boolean;
}

export interface NodeUpdateResult {
  ok: boolean;
  code?: string;
  message?: string;
  backup: { ok: boolean; detail: string } | null;
  updater: { status: number | null; detail: string | null } | null;
}

export const nodeAdmin = {
  status: () => nodeReq<NodeAdminStatus>("GET", "/api/node/status"),
  update: (force = false) => nodeReq<NodeUpdateResult>("POST", "/api/node/update", force ? { force: true } : {}),
  setAutoUpdate: (enabled: boolean) => nodeReq<{ ok: boolean; autoUpdate: NodeAutoUpdate }>("POST", "/api/node/auto-update", { enabled }),
  setDefaultLang: (lang: UserLang) => nodeReq<{ ok: boolean; defaultLang: UserLang }>("POST", "/api/node/default-lang", { lang }),
  saveVercelKey: (key: string) => nodeReq<{ billing: AiBillingMeta | null }>("POST", "/api/node/vercel-key", { key }),
  clearVercelKey: () => nodeReq<{ billing: AiBillingMeta | null }>("DELETE", "/api/node/vercel-key"),
  /** 2026-11-04 · owner 给成员发一次性密码重置链接（24 h；再调换新 token，旧链接作废）。owner 不再替人定密码。 */
  resetLink: (userId: string) => nodeReq<{ url: string; expiresAt: number }>("POST", `/api/node/users/${encodeURIComponent(userId)}/reset-link`, {}),
  setRole: (userId: string, role: UserRole) => nodeReq<{ ok: boolean }>("POST", `/api/node/users/${encodeURIComponent(userId)}/role`, { role }),
  removeUser: (userId: string) => nodeReq<{ ok: boolean }>("DELETE", `/api/node/users/${encodeURIComponent(userId)}`),
  /** AUTH 工作流的 `POST /api/invites/:id/link`（owner）：一次性注册链接，7 天；再调换新 token。 */
  inviteLink: (inviteId: string) => nodeReq<{ url: string; expiresAt: number }>("POST", `/api/invites/${encodeURIComponent(inviteId)}/link`, {}),
  /** 2026-11-04 用户名制 · 不填邮箱：建一张链接邀请 + 7 天一次性注册链接，受邀人打开后自己起用户名 + 密码。 */
  createInviteLink: (teamId: string) => nodeReq<{ id: string; url: string; expiresAt: number }>("POST", "/api/node/invite-link", { teamId }),
};
