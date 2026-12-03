/**
 * 2026-10-30 自节点 · 节点管理页的服务端口 `/api/node/*`（research/self-node-docker-plan-2026-10-30.md §2.2「管理页」）。
 *
 * 只在自节点形态（`cfg.node`）存在，其余形态一律返回 false（交回 http.ts，按未知路由 404，不回声存在）；只有 owner 能调（403）。数据源全在进程内：
 * 版本 / 主机读数 / 记忆 `/health` / cloak / 接入端机器态 / CLI 登录态 / 备份清单 / 成员与邀请 / AI 计费（自有 Vercel key）。
 * 「更新」= 先一班 `pre-update` 备份（失败就停，`force: true` 才照更），再打 `cfg.updater`（compose 里的 watchtower HTTP API，
 * Bearer token）。watchtower 的 `/v1/update` 同步跑完才回，换的若是本容器，本进程会在回执前被停 ⇒ 超时按「已开始」答。
 * 「自有 Vercel key」= `ModelConfigStore.setOwnKey`（计费段，0600）+ `<dataDir>/gateway.key`（0600，原子写；memory 容器只读挂载它，
 * 向量化 / 语音走同一把 key）。成员面：发一次性密码重置链接（auth.mintPasswordReset，2026-11-04 起 owner 不替人定密码）/ 改角色 / 删人；
 * 最后一个 owner 不能降级、不能删，自己不能删自己；判与改在读完请求体之后同步完成（并发降级不会把 owner 降没），
 * 改角色 / 删人当场作废此人的在线会话（`revokeUserSessions`）；重置链接在被用掉那一刻才收票踢人（http.ts `/api/auth/reset`）。
 * 2026-10-30 自节点 review#2 · 每个写口在最后一个 await 之后、动手之前按库重核发起人（被删 401、被降级 403），review#3 起连这一发凭的会话票一起核
 * （`sessionActorNow`：票已作废 401 —— 偷来的 owner 票扣住请求体、等受害人改密收票再发完，不许落写）；删人连带收声纹（行 + 音频）
 * 与 Assistant 共享、停用他署名的定时任务、释放他的成员邮箱、收回他 iPhone 插件里的主机（同 http.ts 移出成员的 `afterMembershipChange`），降级收掉共享到
 * 「自己已不在的 team」的名单；gateway.key 先落盘再改计费段（改失败就把文件退回原样）。
 * 路由由 http.ts 在登录闸之后挂（`handleAdminApi`），返回 true = 这一发已答。每个写动作记一行 INFO（带操作人 id）。
 */
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { AiBillingMeta, BackupManifest, InviteInfo, User, UserLang, UserRole } from "@genkiai-studio/shared/types";
import type { HostStats } from "@genkiai-studio/shared/host-stats";
import type { BackupRunResult } from "./backup.js";
import { readClaudeAccounts } from "./claude-account.js";
import { readCodexAccounts } from "./codex-account.js";
import { readGeminiAccounts } from "./gemini-account.js";
import { memberLimitMessage, requestOriginOf, type HttpDeps } from "./http.js";
import type { LiveViewManager } from "./live-view.js";
import { NODE_DEFAULT_LANG_KV, nodeDefaultLang } from "./lang-detect.js";
import { createLogger } from "./log.js";
import { removeVoicePrintAudio } from "./meeting/voiceprint.js";
import { ModelConfigError, OWN_KEY_PATTERN } from "./model-config.js";
import { revokeDepartedIphoneRooms } from "./plugins.js";
import { agentLinkInfo } from "./status-agent.js";
import { sameSha } from "./node-auto-update.js";
import type { NodeAutoUpdateView } from "./node-auto-update.js";

const log = createLogger("admin-api");

/** 请求体上限（这里只收几个短字段）。 */
export const ADMIN_BODY_MAX = 16 * 1024;
/** 记忆 `/health` 的探测超时与缓存（管理页 30 s 轮询；探测结果 60 s 内复用，过期先回旧值、后台再探）。 */
export const MEMORY_HEALTH_TIMEOUT_MS = 5_000;
export const MEMORY_HEALTH_CACHE_MS = 60_000;
/** 更新器（watchtower）这一发的等待上限：超时 = 它还在拉镜像 / 换容器（按已开始答）。 */
export const UPDATER_TIMEOUT_MS = 20_000;
/** 自有 Vercel key 的落盘文件名（`<dataDir>/gateway.key`；memory 容器经 GENKIAI_GATEWAY_KEY_FILE 只读挂载）。 */
export const GATEWAY_KEY_FILE = "gateway.key";
const ADMIN_TEAM_ID = "team-admin";
const FORBIDDEN = { code: "forbidden", message: "Only the node owner can use the admin page" } as const;

/** push-relay-client.ts 里这里读到的那几样（PUSH-STUDIO 工作流接进 HttpDeps.pushNode；缺席 ⇒ 没注册）。 */
interface PushNodeLike {
  nodeId(): string | null;
  status?(): unknown;
}
/** AUTH 工作流加的口：这里按可选调用，本文件独立编译（缺 ⇒ 501 / 能力位 false）。 */
interface AuthExtras {
  /** 2026-11-04 · 给某人铸一枚一次性密码重置 token（明文只在这一次回执里，库里只存哈希）；没这个人抛 status 404。 */
  mintPasswordReset?: (userId: string) => { token: string; expiresAt: number };
  /** 2026-11-04 用户名制 · 给一张邀请铸 7 天一次性注册链接的 token（AUTH 工作流的 `mintInviteLink`）。 */
  mintInviteLink?: (inviteId: string) => { token: string; expiresAt: number };
}
interface DbExtras {
  hasCredential?: (userId: string) => boolean;
  /** 2026-11-04 用户名制 · 链接邀请：`createInvite("", ownerId, teamId)`；`getTeam` 核 team 在且不是 admin 组。 */
  createInvite?: (email: string, invitedBy: string, teamId: string) => { id: string };
  getTeam?: (id: string) => { id: string; isAdmin: boolean } | null | undefined;
  /** db.ts 目前没有删用户的口（成员只在 team 层移出）；有了就接上，没有 ⇒ 501。 */
  deleteUser?: (userId: string) => void;
}

export interface NodeMemoryHealth {
  ok: boolean;
  /** 记忆服务答的 HTTP 状态；连不上 / 超时 ⇒ null */
  status: number | null;
  at: number;
  detail: string | null;
}

export interface NodeAdminUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  /** db 的 User 不带建档时刻 ⇒ 目前恒 null（留位给以后） */
  createdAt: number | null;
  /** 有没有本地密码（AUTH 的 `db.hasCredential`；没有这口 ⇒ null = 不知道） */
  hasPassword: boolean | null;
}

export interface NodeAdminStatus {
  build: { version: string; sha: string; publishedAt: number | null };
  uptimeMs: number;
  node: { name: string; id: string | null; relayUrl: string | null; pushRegistered: boolean; lastHeartbeatAt: number | null };
  host: HostStats | null;
  memory: { url: string | null; health: NodeMemoryHealth | null };
  cloak: { host: string; port: number };
  agent: { machineId: string; state: string; since: number | null; neverConnected: boolean } | null;
  cli: { claude: CliSummary; codex: CliSummary; gemini?: CliSummary };
  backup: BackupManifest | null;
  users: NodeAdminUser[];
  invites: Array<Pick<InviteInfo, "id" | "email" | "invitedByName" | "createdAt" | "claimedAt" | "teamId"> & { expiresAt?: number | null }>;
  teams: Array<{ id: string; name: string; isAdmin: boolean }>;
  billing: AiBillingMeta | null;
  updater: boolean;
  /** 2026-10-31 · 管理页左栏「版本」块（releaseView）：仓库里 `imageRef` 那一 tag 的构建 sha 与本进程 build.sha 比。 */
  update: ReleaseInfo;
  /** 2026-11-04 · 自动更新（node-auto-update.ts）：开关 + 最近一拍；没接自动更新器（冒烟桩 / 老进程）⇒ null */
  autoUpdate: NodeAutoUpdateView | null;
  /** 2026-11-05 · 新成员默认语言（lang-detect.ts `nodeDefaultLang`） */
  defaultLang: UserLang;
  /** 这台 Studio 此刻接上了哪些可选口（页面据此藏键）。 */
  can: { resetLink: boolean; removeUser: boolean; backup: boolean };
}

interface CliSummary {
  active: string;
  accounts: Array<{ id: string; label: string; email: string | null; exists: boolean; loggedIn: boolean | null }>;
}

function json(res: ServerResponse, status: number, body: unknown): true {
  const raw = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(raw));
  res.setHeader("cache-control", "no-store");
  res.end(raw);
  return true;
}

type BodyRead = { ok: true; body: Record<string, unknown> } | { ok: false; status: number; code: string; message: string };

/** 16 KB 封顶读 JSON 体；空体 = `{}`。有体却不是 application/json ⇒ 415（与 http.ts 同源闸「另一半」同口径：跨站表单发不出 JSON）。 */
function readBody(req: IncomingMessage): Promise<BodyRead> {
  return new Promise((done) => {
    let size = 0;
    let over = false;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > ADMIN_BODY_MAX) over = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      if (over) return done({ ok: false, status: 413, code: "body_too_large", message: "Request body is too large" });
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return done({ ok: true, body: {} });
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? "").trim())) {
        return done({ ok: false, status: 415, code: "unsupported_body", message: "Send JSON bodies as application/json." });
      }
      try {
        const v: unknown = JSON.parse(text);
        if (v && typeof v === "object" && !Array.isArray(v)) return done({ ok: true, body: v as Record<string, unknown> });
      } catch {
        /* 落到下面 */
      }
      done({ ok: false, status: 400, code: "bad_json", message: "Request body must be a JSON object" });
    });
    req.on("error", () => done({ ok: false, status: 400, code: "bad_body", message: "Request body could not be read" }));
  });
}

// ── 记忆 /health（无凭据探针：只证进程活着 + 栈健康聚合；不带 secret，不碰租户栈）──────────────────
let memoryHealthCache: { url: string; value: NodeMemoryHealth } | null = null;
let memoryHealthInflight: Promise<NodeMemoryHealth> | null = null;

async function probeMemoryHealth(url: string): Promise<NodeMemoryHealth> {
  const at = Date.now();
  try {
    const r = await fetch(`${url.replace(/\/+$/, "")}/health`, { method: "GET", signal: AbortSignal.timeout(MEMORY_HEALTH_TIMEOUT_MS) });
    let body: Record<string, unknown> = {};
    try {
      body = (await r.json()) as Record<string, unknown>;
    } catch {
      /* 非 JSON ⇒ 按状态码判 */
    }
    // 2026-10-30 自节点 review#2 · 进程活着但有栈 down（无凭据视图的 `stacks: { down }` 聚合计数）也算降级：页面不许把它画成绿
    const stacks = body["stacks"];
    const downRaw = stacks && typeof stacks === "object" ? (stacks as Record<string, unknown>)["down"] : undefined;
    const down = typeof downRaw === "number" && Number.isFinite(downRaw) ? downRaw : 0;
    const ok = r.ok && body["ok"] === true && down <= 0;
    const detail = ok ? null : r.ok && body["ok"] === true ? `${down} memory stack${down === 1 ? " is" : "s are"} down` : String(body["error"] ?? body["code"] ?? `http ${r.status}`).slice(0, 200);
    return { ok, status: r.status, at, detail };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return { ok: false, status: null, at, detail: timedOut ? `timed out after ${MEMORY_HEALTH_TIMEOUT_MS / 1000}s` : (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
}

/** 最近一次结果：还没探过 ⇒ 等这一发；过了 60 s ⇒ 先回旧值、后台再探。 */
async function memoryHealth(url: string): Promise<NodeMemoryHealth> {
  const cached = memoryHealthCache && memoryHealthCache.url === url ? memoryHealthCache.value : null;
  const refresh = (): Promise<NodeMemoryHealth> => {
    if (!memoryHealthInflight) {
      memoryHealthInflight = probeMemoryHealth(url)
        .then((value) => {
          memoryHealthCache = { url, value };
          return value;
        })
        .finally(() => (memoryHealthInflight = null));
    }
    return memoryHealthInflight;
  };
  if (!cached) return refresh();
  if (Date.now() - cached.at >= MEMORY_HEALTH_CACHE_MS) void refresh();
  return cached;
}

/** 冒烟用：清记忆探针缓存。 */
export function resetAdminApiCaches(): void {
  memoryHealthCache = null;
  memoryHealthInflight = null;
  release = null;
  updateSettlingUntil = 0;
}

// ── 2026-10-31 · 左栏「版本」块：问镜像仓库里 `STUDIO_IMAGE_REF`（compose 传的 GENKIAI_IMAGE:GENKIAI_TAG）那一 tag 的构建 sha ──
// 走 OCI 分发 API：匿名 pull token（公开包；私有包这里 401 / 403 ⇒ 页面写 Unknown，title 带原因）→ 清单（多架构 index 按本机 arch 挑）→ 配置 blob →
// 标签 `org.opencontainers.image.revision`（docker/Dockerfile 用 GIT_SHA 打的；没打标签的老镜像同样 Unknown）。
// 结果缓存 RELEASE_CHECK_MS；status 只读缓存，过期时在后台刷新，不挡接口（页面 30 s 轮询，下一拍就看到）。
export const RELEASE_CHECK_MS = 30 * 60_000;
const RELEASE_FETCH_TIMEOUT_MS = 10_000;
export const REVISION_LABEL = "org.opencontainers.image.revision";
export interface ReleaseInfo {
  imageRef: string | null;
  latestSha: string | null;
  /** latestSha 与本进程 sha 不同 ⇒ true；查不到 ⇒ null */
  available: boolean | null;
  checkedAt: number | null;
  error: string | null;
  checking: boolean;
}
let release: { imageRef: string; latestSha: string | null; checkedAt: number | null; error: string | null; inflight: Promise<void> | null } | null = null;
export function releaseView(imageRef: string | null, currentSha: string, now = Date.now()): ReleaseInfo {
  if (!imageRef) return { imageRef: null, latestSha: null, available: null, checkedAt: null, error: "no image reference (STUDIO_IMAGE_REF)", checking: false };
  if (!release || release.imageRef !== imageRef) release = { imageRef, latestSha: null, checkedAt: null, error: null, inflight: null };
  const r = release;
  if (!r.inflight && (r.checkedAt === null || now - r.checkedAt > RELEASE_CHECK_MS)) {
    r.inflight = fetchLatestRevision(imageRef)
      .then(
        (sha) => {
          r.latestSha = sha;
          r.error = null;
        },
        (err) => {
          r.latestSha = null;
          r.error = err instanceof Error ? err.message : String(err);
          log.warn("release check failed", { imageRef, err: r.error });
        },
      )
      .finally(() => {
        r.checkedAt = Date.now();
        r.inflight = null;
      });
  }
  const available = r.latestSha && currentSha ? !sameSha(r.latestSha, currentSha) : null;
  return { imageRef, latestSha: r.latestSha, available, checkedAt: r.checkedAt, error: r.error, checking: r.inflight !== null };
}
/** 2026-11-04 自动更新 · 版本块的**现值**：触发（或复用）那次查询并等它回来，再按缓存答。管理页的 status 不用它（不挡接口）。 */
export async function releaseNow(imageRef: string | null, currentSha: string): Promise<ReleaseInfo> {
  releaseView(imageRef, currentSha);
  if (release?.inflight) await release.inflight;
  return releaseView(imageRef, currentSha);
}
/** `host/repo[:tag]`（必须带仓库主机名，如 ghcr.io；Docker Hub 短写不支持）。 */
export function parseImageRef(ref: string): { host: string; repo: string; tag: string } | null {
  const m = /^([^/]+)\/([^@]+?)(?::([^:/]+))?$/.exec(ref.trim());
  if (!m) return null;
  const host = m[1]!;
  if (!host.includes(".") && host !== "localhost" && !host.includes(":")) return null;
  return { host, repo: m[2]!, tag: m[3] ?? "latest" };
}
const MANIFEST_ACCEPT = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");
type OciManifest = { manifests?: Array<{ digest: string; platform?: { os?: string; architecture?: string }; annotations?: Record<string, string> }>; config?: { digest?: string } };
export async function fetchLatestRevision(imageRef: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const ref = parseImageRef(imageRef);
  if (!ref) throw new Error(`unsupported image reference: ${imageRef}`);
  const get = async (url: string, headers: Record<string, string>): Promise<Response> => {
    const r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`registry ${r.status} for ${new URL(url).pathname}`);
    return r;
  };
  // 已知限制：只走 ghcr 式的 `/token` 匿名令牌（ghcr.io 与同形的仓库）。别的仓库（Docker Hub 的 auth.docker.io、不发令牌的私服）在这里拿不到 ⇒
  // 版本查不到 ⇒ 版本块显示查不到、自动更新不动（安全的一侧）。要支持就按 401 回应里的 WWW-Authenticate 去取令牌。
  const tok = (await (await get(`https://${ref.host}/token?service=${encodeURIComponent(ref.host)}&scope=${encodeURIComponent(`repository:${ref.repo}:pull`)}`, {})).json()) as { token?: string };
  if (!tok.token) throw new Error("registry token missing");
  const H = { authorization: `Bearer ${tok.token}`, accept: MANIFEST_ACCEPT };
  let manifest = (await (await get(`https://${ref.host}/v2/${ref.repo}/manifests/${ref.tag}`, H)).json()) as OciManifest;
  // 只认这台机器能拉的镜像（linux/<本机架构>）：没有就不报 revision（版本块显示查不到，自动更新不动），不拿别的架构顶替
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  if (Array.isArray(manifest.manifests)) {
    const real = manifest.manifests.filter((m) => m.annotations?.["vnd.docker.reference.type"] !== "attestation-manifest");
    const entry = real.find((m) => m.platform?.os === "linux" && m.platform.architecture === arch);
    if (!entry) throw new Error(`no linux/${arch} image for ${ref.tag}`);
    manifest = (await (await get(`https://${ref.host}/v2/${ref.repo}/manifests/${entry.digest}`, H)).json()) as OciManifest;
  }
  const cfgDigest = manifest.config?.digest;
  if (!cfgDigest) throw new Error("manifest has no config");
  const cfgJson = (await (await get(`https://${ref.host}/v2/${ref.repo}/blobs/${cfgDigest}`, H)).json()) as { os?: string; architecture?: string; config?: { Labels?: Record<string, string> } };
  // 单架构清单（不是索引）走到这里时还没核过架构：以镜像配置里的 os / architecture 为准
  if (cfgJson.os !== "linux" || cfgJson.architecture !== arch) throw new Error(`the image for ${ref.tag} is ${cfgJson.os ?? "?"}/${cfgJson.architecture ?? "?"}, not linux/${arch}`);
  const rev = cfgJson.config?.Labels?.[REVISION_LABEL]?.trim();
  if (!rev) throw new Error(`image has no ${REVISION_LABEL} label`);
  // 不是至少 7 位的十六进制提交号 ⇒ 当查不到：`sameSha` 不足 7 位一律不相等，短标签会让自动更新每一拍都当成新版本、绕过 6 h 回退
  if (!/^[0-9a-f]{7,}$/i.test(rev)) throw new Error(`image ${REVISION_LABEL} label is not a commit sha: ${rev.slice(0, 40)}`);
  return rev;
}

function cliSummary(): NodeAdminStatus["cli"] {
  try {
    const c = readClaudeAccounts();
    const x = readCodexAccounts();
    const g = readGeminiAccounts();
    return {
      claude: { active: c.active, accounts: c.accounts.map((a) => ({ id: a.id, label: a.label, email: a.email, exists: a.exists, loggedIn: a.loggedIn ?? null })) },
      codex: { active: x.active, accounts: x.accounts.map((a) => ({ id: a.id, label: a.label, email: a.email, exists: a.exists, loggedIn: a.loggedIn ?? null })) },
      // Gemini 可缺席：接入端不管它（旧接入端 / UID 隔离的机器）时没有这一格
      ...(g.accounts.length ? { gemini: { active: g.active, accounts: g.accounts.map((a) => ({ id: a.id, label: a.label, email: a.email, exists: a.exists, loggedIn: a.loggedIn })) } } : {}),
    };
  } catch {
    return { claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } };
  }
}

function agentSummary(): NodeAdminStatus["agent"] {
  try {
    const { machineId, link } = agentLinkInfo();
    return { machineId: String(machineId), state: link.state, since: link.since, neverConnected: link.neverConnected };
  } catch {
    return null;
  }
}

function pushNodeOf(deps: HttpDeps): PushNodeLike | null {
  const p = (deps as HttpDeps & { pushNode?: PushNodeLike | null }).pushNode;
  return p && typeof p.nodeId === "function" ? p : null;
}

function nodeSummary(deps: HttpDeps, name: string): NodeAdminStatus["node"] {
  const push = pushNodeOf(deps);
  let id: string | null = null;
  let lastHeartbeatAt: number | null = null;
  try {
    id = push?.nodeId() ?? null;
    const st = push?.status?.();
    if (st && typeof st === "object") {
      const hb = (st as Record<string, unknown>)["lastHeartbeatAt"];
      if (typeof hb === "number" && Number.isFinite(hb)) lastHeartbeatAt = hb;
    }
  } catch {
    /* 推送客户端读不出 ⇒ 按没注册报 */
  }
  return { name, id, relayUrl: deps.cfg.pushRelay?.url ?? null, pushRegistered: !!id, lastHeartbeatAt };
}

function usersOf(deps: HttpDeps): NodeAdminUser[] {
  const db = deps.db as HttpDeps["db"] & DbExtras;
  return deps.db.listUsers().map((u) => {
    let hasPassword: boolean | null = null;
    try {
      hasPassword = typeof db.hasCredential === "function" ? !!db.hasCredential(u.id) : null;
    } catch {
      hasPassword = null;
    }
    const createdAt = (u as User & { createdAt?: unknown }).createdAt;
    return { id: u.id, email: u.email, name: u.name, role: u.role, createdAt: typeof createdAt === "number" ? createdAt : null, hasPassword };
  });
}

export async function nodeStatus(deps: HttpDeps): Promise<NodeAdminStatus> {
  const cfg = deps.cfg;
  const auth = deps.auth as HttpDeps["auth"] & AuthExtras;
  const db = deps.db as HttpDeps["db"] & DbExtras;
  const memoryUrl = cfg.memory?.url ?? null;
  const [health, backup] = await Promise.all([
    memoryUrl ? memoryHealth(memoryUrl) : Promise.resolve(null),
    deps.backup?.enabled() ? deps.backup.manifest().catch(() => null) : Promise.resolve(null),
  ]);
  return {
    build: { version: deps.build.version, sha: deps.build.sha, publishedAt: deps.build.publishedAt },
    uptimeMs: Math.round(process.uptime() * 1000),
    node: nodeSummary(deps, cfg.node?.name ?? ""),
    host: deps.hostReadings?.self() ?? null,
    memory: { url: memoryUrl, health },
    // 2026-10-30 自节点 review#3 · 只是给人看配置的落点：从 env 读，不碰 cfg.cloak ——
    // 控制面里 cfg.cloak 只许交给本机接入端（liveview-path P8a 静态守卫），任何别的读法都算「控制面自己拨容器」。
    // env 里的这对值就是 config.ts 解析出来的那对：studio.ts 开机时 `exportCloakUpstreamEnv(cfg.cloak)` 把它写回环境（来源可以是 env 也可以是主仓 config.json）。
    // 没写过（不经 studio.ts 起的用法）⇒ 与 `resolveCloakUpstream` 的末档同值：本机 9222
    cloak: { host: (process.env["CLOAK_HOST"] ?? "").trim() || "127.0.0.1", port: Number(process.env["CLOAK_PORT"] ?? 9222) },
    agent: agentSummary(),
    cli: cliSummary(),
    backup,
    users: usersOf(deps),
    invites: deps.db.listInvites().map((i) => {
      // 库层视图叫 linkExpiresAt（db.ts listInvites）；review#1 · 从前只读 expiresAt ⇒ 管理页永远拿不到链接过期时刻
      const exp = i.linkExpiresAt ?? (i as InviteInfo & { expiresAt?: unknown }).expiresAt;
      return {
        id: i.id,
        email: i.email,
        invitedByName: i.invitedByName,
        createdAt: i.createdAt,
        ...(i.claimedAt !== undefined ? { claimedAt: i.claimedAt } : {}),
        ...(i.teamId !== undefined ? { teamId: i.teamId } : {}),
        ...(typeof exp === "number" || exp === null ? { expiresAt: exp } : {}),
      };
    }),
    teams: deps.db.listTeams().map((t) => ({ id: t.id, name: t.name, isAdmin: t.isAdmin })),
    billing: deps.aiBilling?.view() ?? null,
    updater: !!cfg.updater,
    update: releaseView(cfg.node?.imageRef ?? null, deps.build.sha),
    autoUpdate: deps.nodeAutoUpdate?.view() ?? null,
    defaultLang: nodeDefaultLang(deps.db),
    can: { resetLink: typeof auth.mintPasswordReset === "function", removeUser: typeof db.deleteUser === "function", backup: !!deps.backup?.enabled() },
  };
}

/** `<dataDir>/gateway.key`：临时文件**创建时**就 0600，rename 覆盖，再 chmod 兜底（同 model-config.json 的写法；dataDir 由 Studio 启动时建好）。
 *  这里的 node:fs 只碰 Studio 数据目录（tenant-fs-static ① 的控制面登记）。 */
function writeGatewayKeyFile(dataDir: string, key: string): void {
  const p = resolve(dataDir, GATEWAY_KEY_FILE);
  const tmp = `${p}.tmp`;
  try {
    writeFileSync(tmp, `${key}\n`, { encoding: "utf-8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* 文件系统不支持就算了 */
    }
    renameSync(tmp, p);
  } catch (err) {
    // 2026-10-30 自节点 review#2 · 写坏的半截不留（清不掉也不盖住原来那个错）
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* tmp 被别的东西占着：留给运维 */
    }
    throw err;
  }
  try {
    chmodSync(p, 0o600);
  } catch {
    /* 文件系统不支持就算了 */
  }
}

function backupView(r: BackupRunResult | null): { ok: boolean; entry: BackupRunResult["entry"]; detail: string } | null {
  return r ? { ok: r.ok, entry: r.entry, detail: r.detail.slice(0, 300) } : null;
}

function ownersOf(users: readonly User[]): User[] {
  return users.filter((u) => u.role === "owner");
}

/** 成员变动之后：在线客户端的 teams / projects 帧重发（冒烟的桩 hub 可以没有这两口）。 */
function broadcastMembership(deps: HttpDeps): void {
  const hub = deps.hub as Partial<Pick<HttpDeps["hub"], "broadcastTeams" | "broadcastProjects">> | undefined;
  try {
    hub?.broadcastTeams?.();
    hub?.broadcastProjects?.();
  } catch (err) {
    log.warn("membership broadcast failed", { err: err instanceof Error ? err.message : String(err) });
  }
}

/** 验票的那几口（AuthService 恒有；冒烟的桩 auth 常只给 tokenFromRequest，或什么都不给）。 */
type SessionAuth = Partial<Pick<HttpDeps["auth"], "tokenFromRequest" | "userByToken" | "relaySignIn">>;

/**
 * 2026-10-30 自节点 review#3 · 发起人此刻还算不算数（http.ts 的 owner 写口 `requireOwnerNow` 与本文件 `actorDenied` 共用）：
 * 库里没了 ⇒ null；这一发凭的会话票（Bearer / cookie）已作废（登出 / 改密 / 重置 / 删人收掉）⇒ null；否则回库里那一行（角色以它为准）。
 * 没带票 = relay 断言每发重认 ⇒ 只按库；票解不回此人、但 relay 断言（本请求算过即 memo）认得他 ⇒ 照认（与 authenticate 的回落同序）。
 * 桩 auth 没有 userByToken ⇒ 只按库。调用方在最后一个 await 之后、动手之前同步调用。
 */
export function sessionActorNow(deps: Pick<HttpDeps, "auth" | "db">, req: IncomingMessage, actorId: string): User | null {
  const now = deps.db.getUserById(actorId);
  if (!now) return null;
  const auth = deps.auth as SessionAuth;
  if (typeof auth.userByToken !== "function") return now;
  const token = auth.tokenFromRequest?.(req) ?? null;
  if (token === null) return now;
  if (auth.userByToken(token)?.id === actorId) return now;
  return auth.relaySignIn?.(req)?.user.id === actorId ? now : null;
}

/**
 * 2026-10-30 自节点 review#2 · 发起人按库重核（读体 / 备份这些 await 的空当里他可能已被删或降级；握手时认的 owner 不再算数）：
 * 库里没了或这一发的票已作废（review#3）⇒ 401，不再是 owner ⇒ 403；还是 owner ⇒ null（调用方接着干）。判与随后的写之间不许再有 await。
 */
/**
 * 2026-11-30 · 一次更新（备份 → 打更新器）在途的计数，与「打更新器超时、它可能还在拉镜像 / 换容器」的时限。Update 键与自动更新两个入口共用：
 * 两个入口都据此不叠第二发（Update 键回 409，自动更新这一拍按忙算；`nodeUpdateBusy`，studio.ts 接进 NodeAutoUpdater 的 `updateWorkRunning`）。
 * 时限只在超时后挂上（`noteUpdaterPoke`），与自动更新自己的开闸时限同长；更新器回了 2xx（已跑完）或明确失败都不挂，可以马上再按。
 */
let updateInFlight = 0;
let updateSettlingUntil = 0;
export const UPDATE_SETTLE_MS = 10 * 60_000;
/** `pokeUpdater` 超时时的 detail：更新器收下了、还在干活 */
export const UPDATER_STILL_WORKING = "the updater is still working";
export function nodeUpdateBusy(now: number = Date.now()): boolean {
  return updateInFlight > 0 || now < updateSettlingUntil;
}
/** 记下一发打更新器的结果：超时 ⇒ 挂上时限；其余不挂。 */
export function noteUpdaterPoke(poke: { ok: boolean; detail: string | null }, now: number = Date.now()): void {
  if (poke.ok && poke.detail === UPDATER_STILL_WORKING) updateSettlingUntil = now + UPDATE_SETTLE_MS;
}

/** 更新的两步，管理页 Update 键与自动更新共用：① `pre-update` 备份（没有备份层 ⇒ null）。 */
async function preUpdateBackup(deps: Pick<HttpDeps, "backup">): Promise<BackupRunResult | null> {
  return deps.backup?.enabled() ? deps.backup.run("pre-update") : null;
}
/** ② 打更新器（compose 里的 watchtower HTTP API，Bearer token）。它同步跑完才回：超时 = 还在拉镜像 / 换容器（换的是本容器时本进程会先被停）⇒ 按已开始答。 */
async function pokeUpdater(updater: { url: string; token: string; timeoutMs?: number }): Promise<{ ok: boolean; status: number | null; detail: string | null }> {
  let status: number | null = null;
  let ok = false;
  let detail: string | null = null;
  try {
    const r = await fetch(updater.url, { method: "POST", headers: { authorization: `Bearer ${updater.token}` }, signal: AbortSignal.timeout(updater.timeoutMs ?? UPDATER_TIMEOUT_MS) });
    status = r.status;
    ok = r.ok;
    if (!ok) detail = (await r.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200) || `http ${r.status}`;
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      ok = true;
      detail = UPDATER_STILL_WORKING;
    } else detail = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  }
  return { ok, status, detail };
}
/** 2026-11-04 · 自动更新那一拍走的路（node-auto-update.ts `deps.update`）：与 Update 键同一对步骤、同一行日志（actor = auto-update）；
 *  没有备份层或备份失败都不更（Update 键在没有备份层时照样更，那是 owner 手动按的）。 */
export async function autoNodeUpdate(deps: Pick<HttpDeps, "cfg" | "backup">): Promise<{ ok: boolean; code?: string; detail: string | null }> {
  const updater = deps.cfg.updater;
  if (!updater) return { ok: false, code: "no_updater", detail: "no updater configured" };
  updateInFlight++;
  try {
    const backup = await preUpdateBackup(deps);
    if (!backup) {
      log.info("node update refused: no backup layer", { actor: "auto-update" });
      return { ok: false, code: "no_backup", detail: "this node has no backup layer, so there is no pre-update snapshot" };
    }
    if (!backup.ok) {
      log.info("node update refused: pre-update backup failed", { actor: "auto-update", detail: backup.detail.slice(0, 200) });
      return { ok: false, code: "backup_failed", detail: backup.detail.slice(0, 200) };
    }
    const poke = await pokeUpdater(updater);
    noteUpdaterPoke(poke);
    log.info("node update requested", { actor: "auto-update", ok: poke.ok, status: poke.status, force: false, backup: { ok: backup.ok, id: backup.entry?.id ?? null }, ...(poke.detail ? { detail: poke.detail } : {}) });
    return poke.ok ? { ok: true, detail: poke.detail } : { ok: false, code: "updater_failed", detail: poke.detail ?? (poke.status ? `http ${poke.status}` : null) };
  } finally {
    updateInFlight--;
  }
}

function actorDenied(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, actorId: string): true | null {
  const now = sessionActorNow(deps, req, actorId);
  if (!now) return json(res, 401, { code: "unauthorized", message: "Please sign in first" });
  if (now.role !== "owner") return json(res, 403, FORBIDDEN);
  return null;
}

/** 收掉此人共享到「自己已不在的 team」的 Assistant 名单行（与 http.ts 移出成员同一口），每收一个记一行。 */
function pruneStaffShares(deps: HttpDeps, userId: string, why: string): number {
  const pruned = deps.db.pruneStaffSharesOfUser(userId);
  for (const p of pruned) log.info("assistant sharing pruned", { why, staffId: p.staffId, ownerUserId: userId, removed: p.removed });
  return pruned.length;
}

/**
 * 2026-10-30 自节点 review#2 · 删人之后的收尾，照 http.ts `afterMembershipChange`（私有）做的几件：
 * 作者已无访问权的定时任务停用（`hub.sweepCronAuthors`，否则他建的任务照旧以他的名义、带他的云浏览器每天跑）；
 * 此人此刻已不在任何 team ⇒ 成员邮箱停用 + 本地邮件删掉（`mail.releaseDeparted`，relay 释放失败由它记账、每日重试，不挡这一发）、
 * iPhone 插件房间里的主机收回（`revokeDepartedIphoneRooms`）。
 * 桩 hub 可以没有 sweepCronAuthors。回停用的任务数。
 */
function afterUserRemoved(deps: HttpDeps, userId: string): number {
  const reason = "node_user_removed";
  const hub = deps.hub as Partial<Pick<HttpDeps["hub"], "sweepCronAuthors">> | undefined;
  let cronDisabled = 0;
  try {
    cronDisabled = hub?.sweepCronAuthors?.(reason) ?? 0;
  } catch (err) {
    log.warn("cron author sweep after user removal failed", { userId, err: err instanceof Error ? err.message : String(err) });
  }
  if (deps.mail) {
    void deps.mail.releaseDeparted([userId], reason).catch((err: unknown) => log.warn("mailbox release on user removal failed", { userId, err: String(err).slice(0, 200) }));
  }
  // iPhone 插件房间里的主机跟着人走：一起收回（plugins.ts）
  revokeDepartedIphoneRooms({ db: deps.db, remote: deps.remoteAssist }, [userId], reason);
  // Teams 参会 ·「我的声音」：人没了 ⇒ 他的音色记录和试听一起收掉，槽位放回去（`forget` 不抛）
  deps.myVoices?.forget(userId);
  return cronDisabled;
}

/**
 * 2026-10-30 自节点 review · 账号变动之后作废此人的在线会话：Hub 按人踢（`signout` = auth.err + 4401；`reauth` = 关掉让它重连认新角色）。
 * `signout` 时 `/ws/liveview` 也按人踢（review#2：单开 viewer、没有 `/ws` 的那条从前漏了 —— 只踢 Hub 被踢连接的同票 viewer），
 * `exceptToken` 两边同样留着。`reauth` 不碰 viewer：Live View 不读角色 / 成员资格（指纹只从 user id 推），关掉只会让 web 卡片停在断连态。
 * 冒烟的桩 hub 可以没有 kickUser；桩 liveView 只有 revokeToken ⇒ 退回按 Hub 被踢连接的票踢。
 * 会话票本身归 auth / db 收（resetPassword / changePassword / deleteUser）；改角色不删票（人还是那个人，重连就拿新角色）。
 */
export function revokeUserSessions(deps: Pick<HttpDeps, "hub" | "liveView" | "phoneView">, userId: string, mode: "signout" | "reauth", exceptToken?: string | null): number {
  const hub = deps.hub as Partial<Pick<HttpDeps["hub"], "kickUser">> | undefined;
  // HttpDeps.liveView 的类型只要 revokeToken（http.ts 那一格）；studio.ts 给的是整只 LiveViewManager
  const lv = deps.liveView as (NonNullable<HttpDeps["liveView"]> & Partial<Pick<LiveViewManager, "revokeUser">>) | undefined;
  const except = exceptToken ?? null;
  let closed = 0;
  let tokens: string[] = [];
  try {
    const out = hub?.kickUser?.(userId, mode, { exceptToken: except });
    closed += out?.closed ?? 0;
    tokens = out?.tokens ?? [];
  } catch (err) {
    log.warn("user session revoke failed", { userId, mode, err: err instanceof Error ? err.message : String(err) });
  }
  if (mode !== "signout") return closed;
  // 2026-11-21 · /ws/phoneview 同样按人踢（与 viewer 同帧同码）；它不读角色，`reauth` 不碰
  try {
    closed += deps.phoneView?.revokeUser(userId, { exceptToken: except }) ?? 0;
  } catch (err) {
    log.warn("phoneview revoke failed", { userId, err: err instanceof Error ? err.message : String(err) });
  }
  if (!lv) return closed;
  // 两头各自兜：Hub 那头抛了，viewer 照样踢
  try {
    if (typeof lv.revokeUser === "function") closed += lv.revokeUser(userId, { exceptToken: except });
    else for (const t of tokens) lv.revokeToken(t);
  } catch (err) {
    log.warn("liveview revoke failed", { userId, err: err instanceof Error ? err.message : String(err) });
  }
  return closed;
}

export async function handleAdminApi(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, path: string, user: User): Promise<boolean> {
  if (!path.startsWith("/api/node/")) return false;
  // node 形态之外交回 http.ts（按未知路由答 404，不回声这组口存在）
  if (!deps.cfg.node) return false;
  if (user.role !== "owner") return json(res, 403, FORBIDDEN);
  const method = req.method ?? "GET";
  try {
    if (path === "/api/node/status" && method === "GET") return json(res, 200, await nodeStatus(deps));

    if (path === "/api/node/update" && method === "POST") {
      const updater = deps.cfg.updater;
      if (!updater) return json(res, 404, { code: "no_updater", message: "This node has no updater configured" });
      const read = await readBody(req);
      if (!read.ok) return json(res, read.status, { code: read.code, message: read.message });
      const force = read.body["force"] === true;
      // 2026-10-30 自节点 review#2 · 体读完重核一次（备份前），备份跑完再核一次（打更新器前）：两段 await 里都可能被删 / 降级
      const deniedBefore = actorDenied(deps, req, res, user.id);
      if (deniedBefore) return deniedBefore;
      // 另一次更新（自动更新那一发，或另一个标签页按的 Update）正在备份 / 打更新器，或上一发打更新器超时、它可能还在干活 ⇒ 不叠第二发
      if (nodeUpdateBusy()) return json(res, 409, { ok: false, code: "update_running", message: "An update is already running on this node. Try again in a few minutes." });
      updateInFlight++;
      try {
        const backup = await preUpdateBackup(deps);
        const deniedAfter = actorDenied(deps, req, res, user.id);
        if (deniedAfter) {
          log.info("node update refused: actor no longer an owner", { actor: user.id, status: res.statusCode, backup: backup ? { ok: backup.ok, id: backup.entry?.id ?? null } : null });
          return deniedAfter;
        }
        if (backup && !backup.ok && !force) {
          log.info("node update refused: pre-update backup failed", { actor: user.id, detail: backup.detail.slice(0, 200) });
          return json(res, 200, { ok: false, code: "backup_failed", message: "The pre-update backup failed; the update did not start.", backup: backupView(backup), updater: null });
        }
        const poke = await pokeUpdater(updater);
        noteUpdaterPoke(poke);
        log.info("node update requested", { actor: user.id, ok: poke.ok, status: poke.status, force, backup: backup ? { ok: backup.ok, id: backup.entry?.id ?? null } : null, ...(poke.detail ? { detail: poke.detail } : {}) });
        return json(res, poke.ok ? 200 : 502, { ok: poke.ok, ...(poke.ok ? {} : { code: "updater_failed", message: `The updater did not accept the request (${poke.detail ?? poke.status})` }), backup: backupView(backup), updater: { status: poke.status, detail: poke.detail } });
      } finally {
        updateInFlight--;
      }
    }

    // 2026-11-04 · 自动更新开关（node-auto-update.ts）：缺省开着，owner 在这里关掉或再打开；开着时 Studio 自己在节点空闲时走 Update 键那条路
    if (path === "/api/node/auto-update" && method === "POST") {
      const auto = deps.nodeAutoUpdate;
      if (!auto) return json(res, 404, { code: "no_auto_update", message: "Automatic updates are not available on this Studio" });
      const read = await readBody(req);
      if (!read.ok) return json(res, read.status, { code: read.code, message: read.message });
      const enabled = read.body["enabled"];
      if (typeof enabled !== "boolean") return json(res, 400, { code: "bad_enabled", message: "enabled must be true or false" });
      const denied = actorDenied(deps, req, res, user.id); // 读体的空当里被删 / 降级 ⇒ 不写
      if (denied) return denied;
      auto.setEnabled(enabled, user.id);
      return json(res, 200, { ok: true, autoUpdate: auto.view() });
    }

    // 2026-11-05 Ethan · 新成员默认语言：只影响之后第一次登录的人，已有成员各用各的 Output Lang
    if (path === "/api/node/default-lang" && method === "POST") {
      const read = await readBody(req);
      if (!read.ok) return json(res, read.status, { code: read.code, message: read.message });
      const lang = read.body["lang"];
      if (lang !== "zh-CN" && lang !== "en") return json(res, 400, { code: "bad_lang", message: "Output language only supports Chinese / English" });
      const denied = actorDenied(deps, req, res, user.id); // 读体的空当里被删 / 降级 ⇒ 不写
      if (denied) return denied;
      deps.db.kvSet(NODE_DEFAULT_LANG_KV, lang);
      log.info("node default language set", { actor: user.id, lang });
      return json(res, 200, { ok: true, defaultLang: lang });
    }

    // 2026-11-04 用户名制（Ethan：自节点不需要邮箱邀请）· 建一张**链接邀请**（email 空串）并立刻铸 7 天一次性注册链接；受邀人打开后自己起用户名 + 密码。
    // 明文 token 只在这一次回执里；撤销走既有的 DELETE /api/invites/:id。
    if (path === "/api/node/invite-link" && method === "POST") {
      const auth = deps.auth as HttpDeps["auth"] & AuthExtras;
      const db = deps.db as HttpDeps["db"] & DbExtras;
      if (typeof auth.mintInviteLink !== "function" || typeof db.createInvite !== "function" || typeof db.getTeam !== "function") {
        return json(res, 501, { code: "not_supported", message: "Invite links are not available on this Studio build" });
      }
      const read = await readBody(req);
      if (!read.ok) return json(res, read.status, { code: read.code, message: read.message });
      const teamId = typeof read.body["teamId"] === "string" ? read.body["teamId"].trim() : "";
      const denied = actorDenied(deps, req, res, user.id); // 读体的空当里被删 / 降级 ⇒ 不写
      if (denied) return denied;
      const team = teamId ? db.getTeam(teamId) : null;
      if (!team) return json(res, 404, { code: "no_team", message: "Team does not exist" });
      if (team.isAdmin) return json(res, 400, { code: "admin_team", message: "The Admin team does not take invites; make the member an owner instead." });
      // review#5（security）· 档位成员上限与团队面板那条路同一道闸：链接邀请没有邮箱、不进 seatUsage 的邮箱账本，这里把**待认领的链接邀请**也算进占用
      // （每条链接都会变成一个新账号）。自节点没有档位 ⇒ limit null ⇒ 不限。
      const seats = deps.seatUsage?.();
      if (seats && seats.limit !== null) {
        const pendingLinks = deps.db.listInvites().filter((i) => i.claimedAt === undefined && i.email.trim() === "").length;
        if (seats.used + pendingLinks >= seats.limit) {
          log.info("node invite link refused: member limit", { actor: user.id, teamId: team.id, used: seats.used, pendingLinks, limit: seats.limit });
          return json(res, 400, { code: "member_limit", message: memberLimitMessage(seats), used: seats.used + pendingLinks, limit: seats.limit });
        }
      }
      const invite = db.createInvite("", user.id, team.id);
      const minted = auth.mintInviteLink(invite.id);
      const base = (deps.cfg.publicUrl ?? requestOriginOf(req)).replace(/\/+$/, "");
      deps.hub.broadcastTeams();
      log.info("node invite link created", { actor: user.id, inviteId: invite.id, teamId: team.id, expiresAt: minted.expiresAt });
      return json(res, 200, { id: invite.id, url: `${base}/register?token=${encodeURIComponent(minted.token)}`, expiresAt: minted.expiresAt });
    }

    if (path === "/api/node/vercel-key") {
      const store = deps.modelConfig;
      if (!store) return json(res, 503, { code: "no_model_config", message: "Model configuration is not available on this Studio" });
      if (method === "POST") {
        const read = await readBody(req);
        if (!read.ok) return json(res, read.status, { code: read.code, message: read.message });
        const key = typeof read.body["key"] === "string" ? read.body["key"].trim() : "";
        if (!OWN_KEY_PATTERN.test(key)) return json(res, 400, { code: "bad_key", message: "The Vercel AI Gateway key must be 20-200 letters, digits, \"_\" or \"-\"." });
        const denied = actorDenied(deps, req, res, user.id); // 2026-10-30 自节点 review#2 · 读体的空当里被删 / 降级 ⇒ 不写
        if (denied) return denied;
        // 2026-10-30 自节点 review#2 · 先落 gateway.key（memory 读它）、再改计费段（Studio 读它）：文件写不了 ⇒ 500、计费段原样；
        // 计费段改失败 ⇒ 文件退回原样（之前是自有 key ⇒ 写回那把；没有 ⇒ 删掉），两边不分叉
        const prev = store.billing();
        const prevOwnKey = prev.kind === "own" ? store.gatewayKey() : null;
        try {
          writeGatewayKeyFile(deps.cfg.dataDir, key);
        } catch (err) {
          log.warn("node vercel key file write failed", { actor: user.id, file: GATEWAY_KEY_FILE, err: err instanceof Error ? err.message : String(err) });
          return json(res, 500, { code: "key_file_failed", message: "The key could not be saved for the memory service; nothing was changed." });
        }
        try {
          store.setOwnKey(key);
        } catch (err) {
          try {
            if (prevOwnKey) writeGatewayKeyFile(deps.cfg.dataDir, prevOwnKey);
            else rmSync(resolve(deps.cfg.dataDir, GATEWAY_KEY_FILE), { force: true });
          } catch (restoreErr) {
            log.warn("node vercel key file restore failed", { actor: user.id, file: GATEWAY_KEY_FILE, err: restoreErr instanceof Error ? restoreErr.message : String(restoreErr) });
          }
          if (err instanceof ModelConfigError) return json(res, 400, { code: err.code, message: err.message });
          throw err;
        }
        log.info("node vercel key saved", { actor: user.id, file: GATEWAY_KEY_FILE });
        return json(res, 200, { billing: deps.aiBilling?.view() ?? null });
      }
      if (method === "DELETE") {
        const denied = actorDenied(deps, req, res, user.id);
        if (denied) return denied;
        const before = store.billing();
        store.clearOwnKey();
        rmSync(resolve(deps.cfg.dataDir, GATEWAY_KEY_FILE), { force: true });
        log.info("node vercel key cleared", { actor: user.id, hadOwnKey: before.kind === "own" });
        return json(res, 200, { billing: deps.aiBilling?.view() ?? null });
      }
    }

    const m = /^\/api\/node\/users\/([^/]+)(\/reset-link|\/role)?$/.exec(path);
    if (m) {
      const targetId = decodeURIComponent(m[1]!);
      const sub = m[2] ?? "";
      // 2026-10-30 自节点 review · 先把体读完，再**同步**地重读成员表、判、改：better-sqlite3 是同步的，判与写之间没有 await ⇒
      // 两个 owner 同时互相降级 / 一边删一边降级，后到的那一发看到的已是改过的表（不会两个都降成 manager、节点没了 owner）。
      // 发起人自己的角色也在这一刻重核：读体的空当里他可能已被别人降级 / 删掉。
      const read = method === "POST" ? await readBody(req) : null;
      if (read && !read.ok) return json(res, read.status, { code: read.code, message: read.message });
      const body = read?.ok ? read.body : {};
      const denied = actorDenied(deps, req, res, user.id); // review#2 · 被删 401 / 被降级 403（同 vercel-key / update）
      if (denied) return denied;
      const users = deps.db.listUsers();
      const target = users.find((u) => u.id === targetId);
      if (!target) return json(res, 404, { code: "no_user", message: "User does not exist" });

      // 2026-11-04 Ethan · owner 不替人定密码：发一条一次性重置链接（24 h），本人打开自己设（auth.ts resetPassword 那一刻才收票、踢连接）。
      // 这里不改密码、不踢人；再发一次就换新、旧链接作废。明文 token 只在这一次回执里，日志不记。
      if (sub === "/reset-link" && method === "POST") {
        const auth = deps.auth as HttpDeps["auth"] & AuthExtras;
        if (typeof auth.mintPasswordReset !== "function") return json(res, 501, { code: "not_supported", message: "Password sign-in is not available on this Studio build" });
        let minted: { token: string; expiresAt: number };
        try {
          minted = auth.mintPasswordReset(targetId);
        } catch (err) {
          const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
          if (status >= 500) throw err;
          return json(res, status, { code: "reset_link_rejected", message: err instanceof Error ? err.message : String(err) });
        }
        // 链接落在 publicUrl（compose 必设）；没配才按这一发的来源拼 —— 与邀请链接同一口径（http.ts）
        const base = (deps.cfg.publicUrl ?? requestOriginOf(req)).replace(/\/+$/, "");
        log.info("node user reset link issued", { actor: user.id, target: targetId, self: targetId === user.id, expiresAt: minted.expiresAt });
        return json(res, 200, { url: `${base}/reset?token=${encodeURIComponent(minted.token)}`, expiresAt: minted.expiresAt });
      }

      if (sub === "/role" && method === "POST") {
        const role = body["role"];
        if (role !== "owner" && role !== "manager") return json(res, 400, { code: "bad_role", message: "role must be \"owner\" or \"manager\"" });
        if (target.role === role) return json(res, 200, { ok: true, user: { id: target.id, role } });
        if (target.role === "owner" && role === "manager" && ownersOf(users).length <= 1) {
          return json(res, 409, { code: "last_owner", message: "This is the only owner; make someone else an owner first." });
        }
        deps.db.setUserRole(targetId, role);
        // owner = admin 组成员（看全部项目，auth.ts 首登 / 指定管理员同一口径）；降级 ⇒ 退出 admin 组
        if (role === "owner") deps.auth.ensureAdminMembership(targetId);
        else deps.db.removeTeamMember(ADMIN_TEAM_ID, targetId);
        // 2026-10-30 自节点 review#2 · 出了 admin 组 ⇒ 他共享到「自己已不在的 team」的 Assistant 名单收掉（admin 组成员才能共享到任意 team）
        const sharesPruned = role === "manager" ? pruneStaffShares(deps, targetId, "owner demoted") : 0;
        // 在线连接握手时缓存的是旧角色（phase.set / service.restart 等 owner 闸读 ctx.user.role）⇒ 关掉让它重连、重新认人
        const kicked = revokeUserSessions(deps, targetId, "reauth");
        broadcastMembership(deps);
        log.info("node user role changed", { actor: user.id, target: targetId, from: target.role, to: role, kicked, sharesPruned });
        return json(res, 200, { ok: true, user: { id: target.id, role } });
      }

      if (sub === "" && method === "DELETE") {
        if (targetId === user.id) return json(res, 400, { code: "self", message: "You cannot remove yourself" });
        if (target.role === "owner" && ownersOf(users).length <= 1) return json(res, 409, { code: "last_owner", message: "The only owner cannot be removed" });
        const db = deps.db as HttpDeps["db"] & DbExtras;
        if (typeof db.deleteUser !== "function") return json(res, 501, { code: "not_supported", message: "Removing accounts is not available on this Studio build" });
        // 2026-10-30 自节点 review#2 · 声纹跟着人走（同 http.ts 移出成员）：deleteUser 不碰声纹，不收就是一条看不见、删不掉、
        // 却仍在参与会议匹配的记录。每个 team 都扫（不只他此刻在的，残行也收）；行在这里同步删，音频在改完库之后再删
        const audio: string[] = [];
        for (const t of deps.db.listTeams()) audio.push(...deps.db.deleteMemberVoicePrints(t.id, targetId));
        db.deleteUser(targetId);
        // 成员资格随 deleteUser 没了 ⇒ 他的 Assistant 共享到的每个 team 都收掉（不再有人能在设置页收回它们）
        const sharesPruned = pruneStaffShares(deps, targetId, "user removed");
        // 票随 deleteUser 删了；在线连接当场登出并停收入站帧（否则缓存的 id 还能以此人名义发帧、碰他留下的 Assistant）
        const kicked = revokeUserSessions(deps, targetId, "signout");
        // 人没了 ⇒ 他署名的定时任务停用、成员邮箱释放（与 team 路由移出成员同一套收尾）
        const cronDisabled = afterUserRemoved(deps, targetId);
        broadcastMembership(deps);
        log.info("node user removed", { actor: user.id, target: targetId, role: target.role, kicked, voicePrints: audio.length, sharesPruned, cronDisabled });
        for (const p of audio) await removeVoicePrintAudio(p);
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { code: "no_such_route", message: "Unknown node admin route" });
  } catch (err) {
    log.warn("node admin request failed", { actor: user.id, method, path, err: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent) return json(res, 500, { code: "internal", message: "The node admin request failed" });
    return true;
  }
}
