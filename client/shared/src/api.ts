import type { ProjectModelSettings, MeetingBudgetWire, AiBillingMeta, AiBillingMode, QueueArchivedPage, QueueItemType } from "./types.js";
import type { CustomEndpointTestInput, CustomEndpointTestResult, SpaceModelConfigInput, SpaceModelConfigView } from "./model-config.js";
/**
 * REST 客户端 — 三端共用（浏览器 fetch / RN fetch）。
 * WS 承载实时流，REST 只做登录、分页拉历史、上传、邀请管理这类一次性请求。
 */
import type {
  AttachmentRef,
} from "./protocol.js";
import { WS_Z_DEFLATE, WS_Z_QUERY } from "./protocol.js";
import { MEETBOT_MY_VOICE_PATH, MEETBOT_MY_VOICE_SAMPLE_PATH, type MeetBotMyVoiceView, type MeetBotVoiceLang } from "./meetbot.js";
import { canInflateFrames } from "./ws-client.js";
import { RELAY_SESSION_HEADER, RELAY_SESSION_QUERY, SPACE_GONE_HEADER, SPACE_GONE_HEADER_VALUE } from "./types.js";
import type {
  ChatMessage,
  DeviceSessionInfo,
  GitBranches,
  GitCommitInfo,
  GitStatusView,
  ProjectContextView,
  ProjectSettings,
  ClaudeAccountId,
  ClaudeAccountsMeta,
  CliAccountMutation,
  CliAccountsMeta, SeatRootOverview, AgentStatusView, AgentLogTail,
  InviteInfo,
  LibraryEntryDetail,
  LibraryEntryView,
  LibraryTreeView,
  LibraryKindParam,
  LibraryTier,
  DomainInfo,
  PreviewCaps,
  ProjectInfo,
  RemoteBlockedMachine,
  RemoteHostInfo,
  RemoteJobInfo,
  RemoteJobLog,
  RemotePairIssue,
  RemotePhoneCheck,
  RemotePhoneOp,

  ServerMeta,
  Team,
  TeamDetail,
  TeamSeats,
  User,
  UserLang,
  VoicePrint,
  WebSessionInfo,
  BackupManifest,
  BackupSnapshotEntry, StaffMemorySummary, StaffMemoryClearResult, VoiceSessionGrant, MailboxInfo, MailListReply, MailMessageFull, IphoneDeleteReply, AssistantSearchHit} from "./types.js";

type SharedVars = Record<string, string | number>;
type SharedTranslator = (key: string, vars?: SharedVars) => string;

const fallbackText: Record<string, string> = {
  "shared.networkFailed": "Network request failed",
  "shared.requestFailed": "Request failed ({status})",
  "shared.speechBadReply": "Read aloud got an incomplete reply from Studio. Try again.",
  "shared.renameDone": "Nickname changed to \"{name}\"",
  "shared.renameFailed": "Rename failed",
  "shared.disconnected": "Connection lost. The action was not sent.",
  "shared.runStartUnacked": "Auto-Run start has not been confirmed by the server yet — check the connection or the Task log.",
  "shared.runNotStarted": "Auto-Run not started",
  "shared.ok": "OK",
  "server.loginRequired": "Please sign in first",
  "server.projectForbidden": "This project is not visible to your team",
  "server.missingCode": "Missing code",
  "server.nameRequired": "Name cannot be empty",
  "server.ownerCreateProject": "Only admins can create projects",
  "server.ownerRevokeInvite": "Only admins can revoke invites",
  "server.teamNameRequired": "Team name cannot be empty",
  "server.teamMissing": "Team does not exist",
  "server.adminTeamNoSettings": "The Admin team is a system team and does not support invites or settings",
  "server.adminTeamCannotDelete": "The Admin team cannot be deleted",
  "server.adminTeamAllProjects": "The Admin team can see all projects and does not need configuration",
  "server.badEmail": "Invalid email format",
  "server.cannotRemoveSelfAdmin": "You cannot remove yourself from the Admin team",
  "server.projectMissing": "Project does not exist",
  "server.mainProjectCannotDelete": "The main project cannot be deleted",
  "server.missingFile": "Missing file parameter",
  "server.missingBranch": "Missing branch",
  "server.missingHash": "Missing hash parameter",
  "server.docsOnly": "Only project status documents are exposed",
  "server.urlMustStart": "URL must start with http(s)://",
  "server.noEndpoint": "No such endpoint: {path}",
  "server.ownerOnly": "Only admins can perform this action",
  "server.tooLarge": "File exceeds the 2GB limit",
  "server.authExpired": "Session expired. Please sign in again.",
  "server.spaceDeleted": "This Space has been deleted.",
  "server.internalRecorded": "Server error recorded",
  "server.askGone": "This question has already been answered or expired",
  "server.itemRunningEdit": "Running tasks cannot be edited",
  "server.itemRunningDelete": "Running tasks cannot be deleted",
  "server.previewTargetMissing": "Preview target does not exist",
  "server.googleNotConfigured": "Google sign-in is not configured. Add credentials in server/data/studio.secrets.json or environment variables.",
  "server.missingAuthCode": "Missing authorization code",
  "server.oauthStateFailed": "Sign-in state validation failed. Please start sign-in again.",
  "server.tokenExchangeFailed": "Token exchange failed",
  "server.idTokenFailed": "ID token validation failed",
  "server.emailUnverified": "Email is not verified",
  "server.notInvited": "This Google account ({email}) is not allowed because it has not been invited. Ask an admin to add you to a team and try again.",
  "server.pairInvalid": "Pairing code is invalid or expired. It is valid for 5 minutes.",
  "server.pairSessionExpired": "The session for this pairing code has expired.",
  "server.branchMissing": "Branch does not exist",
  "server.projectNameInvalid": "Invalid project name",
  "server.projectExists": "Project \"{name}\" already exists",
  "server.bodyTooLarge": "Request body is too large",
  "server.badModel": "Model is not allowed",
  "server.badEffort": "Effort is not allowed",
  "server.badLang": "Output language only supports Chinese / English",
  "server.compactBusy": "The session is busy. Compact after the current turn finishes.",
  "server.compactNoSession": "No session context to compact yet.",
  "server.previewLoopback": "Loopback / link-local preview targets are not allowed",
  "server.phaseOwnerOnly": "Only admins can pull the phase back",
  "server.deviceNotRunning": "Simulator preview is not running for this project",
  "server.deviceLimit": "Simulator limit reached and all sessions are in use",
  "server.deviceBadInput": "Unsupported device input",
  "server.webNotRunning": "Dev server is not running for this project",
  "server.webLimit": "Dev server limit reached and all sessions are in use",
};

/**
 * 2026-09-09 · **中间层的错误页不许原样成为给人看的那句话**（Ethan 在 Space 上实撞）。
 *
 * 现场：Space 里按住说话，屏幕被一整页 Cloudflare 502 的 HTML 源码盖满（`<!DOCTYPE html>…</html>` 全文），
 * 因为这两处（`req` 与 `uploadBody`）从前都是 `json = { message: text }` —— 正文只要不是 JSON，
 * **任何**代理 / 网关 / 隧道的错误页都会被当成"服务端说的话"弹成吐司，长度还没有上限。
 *
 * 判据：只有**短的纯文本**才当消息用 —— relay 自己那句 `tenant host offline` 正是这一类，照说比
 * 「Request failed (502)」有用；一旦带标记（`<`）或超过上限，就退回按状态码说话。
 */
const BODY_MESSAGE_MAX = 200;
export function bodyMessageOf(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > BODY_MESSAGE_MAX || t.includes("<")) return null;
  return t;
}

let translator: SharedTranslator = (key, vars) => {
  const template = fallbackText[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
};

export function setSharedTranslator(fn: SharedTranslator): void {
  translator = fn;
}

export function sharedText(key: string, vars?: SharedVars): string {
  return translator(key, vars);
}

const SERVER_MESSAGE_KEYS: Record<string, string> = {
  "Please sign in first": "server.loginRequired",
  "This project is not visible to your team": "server.projectForbidden",
  "This project is not visible to your team.": "server.projectForbidden",
  "Missing code": "server.missingCode",
  "Name cannot be empty": "server.nameRequired",
  "Only admins can create projects": "server.ownerCreateProject",
  "Only admins can revoke invites": "server.ownerRevokeInvite",
  "Team name cannot be empty": "server.teamNameRequired",
  "Team does not exist": "server.teamMissing",
  "The Admin team is a system team and does not support invites or settings": "server.adminTeamNoSettings",
  "The Admin team cannot be deleted": "server.adminTeamCannotDelete",
  "The Admin team can see all projects and does not need configuration": "server.adminTeamAllProjects",
  "Invalid email format": "server.badEmail",
  "You cannot remove yourself from the Admin team": "server.cannotRemoveSelfAdmin",
  "Project does not exist": "server.projectMissing",
  "Project does not exist.": "server.projectMissing",
  "The main project cannot be deleted": "server.mainProjectCannotDelete",
  "Missing file parameter": "server.missingFile",
  "Missing branch": "server.missingBranch",
  "Missing hash parameter": "server.missingHash",
  "Only project status documents are exposed": "server.docsOnly",
  "URL must start with http(s)://": "server.urlMustStart",
  "Only admins can perform this action": "server.ownerOnly",
  // 服务端文案 = `File exceeds the ${uploadCapLabel(UPLOAD_CAP_BYTES)} limit`（AUDIT 29984262 @ df475783：上限改 2GB 后这里没跟上，413 文案本地化落空）；
  // 老一代还没自更新的 Space 仍会回 200MB 那句，两句都认。
  "File exceeds the 2GB limit": "server.tooLarge",
  "File exceeds the 200MB limit": "server.tooLarge",
  "Session expired. Please sign in again.": "server.authExpired",
  "This Space has been deleted.": "server.spaceDeleted",
  "Server error recorded": "server.internalRecorded",
  "Server error recorded.": "server.internalRecorded",
  "This question has already been answered or expired": "server.askGone",
  "This question has already been answered or expired.": "server.askGone",
  "Running tasks cannot be edited": "server.itemRunningEdit",
  "Running tasks cannot be edited.": "server.itemRunningEdit",
  "Running tasks cannot be deleted": "server.itemRunningDelete",
  "Running tasks cannot be deleted.": "server.itemRunningDelete",
  "Preview target does not exist": "server.previewTargetMissing",
  "Google sign-in is not configured. Add credentials in server/data/studio.secrets.json or environment variables.": "server.googleNotConfigured",
  "Missing authorization code": "server.missingAuthCode",
  "Sign-in state validation failed. Please start sign-in again.": "server.oauthStateFailed",
  "Token exchange failed": "server.tokenExchangeFailed",
  "ID token validation failed": "server.idTokenFailed",
  "Email is not verified": "server.emailUnverified",
  "Pairing code is invalid or expired. It is valid for 5 minutes.": "server.pairInvalid",
  "The session for this pairing code has expired.": "server.pairSessionExpired",
  "Branch does not exist": "server.branchMissing",
  "Invalid project name": "server.projectNameInvalid",
  "Request body is too large": "server.bodyTooLarge",
  "Model is not allowed": "server.badModel",
  "Effort is not allowed": "server.badEffort",
  "Output language only supports Chinese / English": "server.badLang",
  "The session is busy. Compact after the current turn finishes.": "server.compactBusy",
  "No session context to compact yet.": "server.compactNoSession",
  "Loopback / link-local preview targets are not allowed": "server.previewLoopback",
  "Only admins can pull the phase back": "server.phaseOwnerOnly",
  "Simulator preview is not running for this project": "server.deviceNotRunning",
  "Simulator limit reached (2 concurrent) and all sessions are in use": "server.deviceLimit",
  "Unsupported device input": "server.deviceBadInput",
  "Dev server is not running for this project": "server.webNotRunning",
};

/** `req()` / `speech()` 的正文解析：JSON 照收；非 JSON 正文（网关 / 隧道的错误页）只有短纯文本才留作消息，其余退回状态码措辞（bodyMessageOf）。 */
function jsonBodyOf(text: string): Record<string, unknown> {
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      const plain = bodyMessageOf(text);
      json = plain ? { message: plain } : {};
    }
  }
  return json;
}

export function localizeServerMessage(message: string): string {
  const key = SERVER_MESSAGE_KEYS[message];
  if (key) return sharedText(key);
  // 上限数字随配置变（web-preview-manager 的 maxActiveSessions），不按字面对
  if (/^Dev server limit reached \(\d+ concurrent\) and all sessions are in use$/.test(message)) return sharedText("server.webLimit");
  const endpoint = message.match(/^No such endpoint: (.+)$/);
  if (endpoint) return sharedText("server.noEndpoint", { path: endpoint[1] ?? "" });
  const notInvited = message.match(/^This Google account \((.+)\) is not allowed because it has not been invited\. Ask an admin to add you to a team and try again\.$/);
  if (notInvited) return sharedText("server.notInvited", { email: notInvited[1] ?? "" });
  const projectExists = message.match(/^Project "(.+)" already exists$/);
  if (projectExists) return sharedText("server.projectExists", { name: projectExists[1] ?? "" });
  return message;
}

/** 2026-09-08 · 分片上传：Cloudflare 单请求体上限 100MB（Free / Pro 档；主站经 CF 暴露），服务端自己的总上限见 `UPLOAD_MAX_BYTES`。
 *  超过阈值的文件切成 `UPLOAD_PART_BYTES` 一片顺序发（begin / part / finish），进度按总长折算。 */
export const UPLOAD_PART_BYTES = 32 * 1024 * 1024;
export const UPLOAD_CHUNK_THRESHOLD_BYTES = 48 * 1024 * 1024;
/** 单个附件的总上限（2026-09-12 Ethan：200MB → **2GB**，web / iOS 同一条；服务端 `UPLOAD_CAP_BYTES` 与之同值，begin 申报超过即 413）。 */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * 按需读片的上传体（2026-09-12，与 2GB 上限一起来）：iOS 的 `fetch(uri).blob()` 会把**整个文件**读进内存，2GB 直接被系统杀掉；
 * 这里只声明总长，分片路径**每片才 `read`**（32MB 一片，读完即丢），单请求路径（≤ 阈值）读整份再发。web 的 File 本就是磁盘背书的惰性 Blob，用不着它。
 */
export interface UploadSource {
  readonly size: number;
  read(start: number, end: number): Promise<Uint8Array>;
}
export type UploadBody = Blob | ArrayBuffer | Uint8Array | UploadSource;
export type UploadProgress = (frac: number, loaded: number, total: number) => void;

export function isUploadSource(data: UploadBody): data is UploadSource {
  return typeof (data as UploadSource).read === "function" && typeof (data as UploadSource).size === "number";
}

export function byteLengthOf(data: UploadBody): number {
  if (isUploadSource(data)) return data.size;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.size;
  return (data as ArrayBuffer | Uint8Array).byteLength;
}

async function sliceBody(data: UploadBody, start: number, end: number): Promise<Blob | ArrayBuffer | Uint8Array> {
  if (isUploadSource(data)) return data.read(start, end);
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.slice(start, end);
  if (data instanceof Uint8Array) return data.subarray(start, end);
  return (data as ArrayBuffer).slice(start, end);
}

/**
 * 附件取回链接（2-6；相对站点根）：两端拼链接只经这里，不自己解析 `AttachmentRef`。有 `id` ⇒ `?id=`；2-6 之前的记录（端上缓存的旧消息 /
 * 旧草稿）只有 `path` ⇒ 原样交服务端认（`?path=`，服务端容错读）。null = 这条引用什么都没带、无从取回。
 */
export function attachmentHref(projectId: string, ref: Pick<AttachmentRef, "id" | "path">): string | null {
  const q = ref.id ? `id=${encodeURIComponent(ref.id)}` : ref.path ? `path=${encodeURIComponent(ref.path)}` : null;
  return q ? `/api/projects/${encodeURIComponent(projectId)}/attachment?${q}` : null;
}

/** `GET|PUT /api/me/auto-input` 的回执：`ok:false + conflict` = 另一台设备先写了（带服务端当前值）。 */
export interface AutoInputWire {
  ok?: boolean;
  conflict?: boolean;
  items: string[];
  version: number;
  scope?: "platform" | "studio";
}

/** iPhone 插件房间里对「重新接入」请求的四种决定（`api.remoteApproval`）。 */
export type RemoteApprovalDecision = "allow" | "trust" | "deny" | "block";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** fetchText 的响应体积兜底（移动端查看器把正文整段渲染进内存）。 */
const TEXT_FETCH_CAP_BYTES = 2_000_000;

export interface LoginResult {
  token: string;
  user: User;
}

/** Reserved without audio or billing; keep this ID for every attempt of one recording. */
export interface DictationTakeReceipt { id: string; expiresAt: number }

/**
 * 本 JS 运行时实例的稳定标识（rubric R1）。
 *
 * 「同一个客户端实例的多次重连共用同一个 id」是判据要的那一层 —— 所以它在模块加载时
 * 生成一次，之后整个进程/页面生命周期内不再变。刷新页面会换一个，那是**另一个实例**，
 * 语义上正确。**服务端在断连时现编一个是不行的** —— 那样一次连接的生与死照样对不上。
 */
let instanceId: string | null = null;
export function clientInstanceId(): string {
  if (instanceId === null) {
    instanceId = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
  return instanceId;
}

/**
 * 客户端平台。shared 包同时被 web 与 RN 引用，这里只能做**粗判**（有没有 `document`），
 * RN 侧由 `client/mobile` 在启动时调 `setClientPlatform(Platform.OS)` 细化成 ios / android。
 * 判不出来时给 `"unspecified"` —— **显式的未知**，不是缺字段：
 * 缺字段会让日志读者以为「这一列还没上线」，而显式未知说明「上报了，但客户端没说」。
 */
let clientPlatform: string | null = null;
export function setClientPlatform(p: string): void {
  clientPlatform = p;
}
export function getClientPlatform(): string {
  if (clientPlatform !== null) return clientPlatform;
  if (typeof document !== "undefined") return "web";
  return "unspecified";
}

/** 本机 IANA 时区（浏览器与 iOS 的 Hermes 都有 Intl）；取不到 ⇒ null，不上报，服务端保留上次记下的。 */
export function localTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** `fetchAuthed` 的结果：`sessionDead` = 这一发被 Studio 判为当前票已死（终态已由 onUnauthorized 接管，调用方不必再报错）。 */
export interface AuthedFetchResult {
  res: Response;
  sessionDead: boolean;
}

/**
 * 「连接你的 iPhone」(4)（2026-11-21）· 手机实时画面的 WS 地址（`/ws/phoneview`），和 `liveViewWsUrl` 同一套鉴权与身份列：
 * `token` 走查询串（WS 握手带不了头），子域会话带 `rs`，`room` = 成员的 iPhone 插件房间 `iphone:<userId>`（`plugins.iphone.room`）。
 * 帧一律二进制（`[u32 BE 头长][头 JSON {w,h,dropped?}][JPEG]`）。`serverUrl` 是 http(s) 基址（空 = 本页 origin）。
 */
export function phoneViewUrl(serverUrl: string, token: string | null, room: string, clientId: string, platform: string, relaySession?: string | null): string {
  const base = serverUrl || (typeof location !== "undefined" ? location.origin : "");
  const ws = base.replace(/^http/, "ws");
  const q = new URLSearchParams();
  if (token) q.set("token", token);
  if (relaySession) q.set(RELAY_SESSION_QUERY, relaySession);
  q.set("room", room);
  q.set("clientId", clientId);
  q.set("platform", platform);
  return `${ws}/ws/phoneview?${q.toString()}`;
}

export class StudioApi {
  private baseUrl: string;
  private token: string | null;
  /** T146(review#1 F2) · 当前 space 的 relay 子域会话（App 专用；网页靠 cookie）。 */
  private relaySession: string | null = null;
  /** T229 · 持 Bearer 的请求被 Studio 判「票已死」（401 `code:"unauthorized"`）时的会话级处置（stores 装上 auth.err 同一条路）。 */
  private onUnauthorized: (() => void) | null = null;

  constructor(baseUrl = "", token: string | null = null) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, "");
  }
  setToken(token: string | null): void {
    this.token = token;
  }
  /** T229 · 装上「票已死」处置；只在**手里有 token** 且 Studio 回 `code:"unauthorized"` 时触发（开机无票的 /api/session 401、relay 闸的 401 都不算）。 */
  setUnauthorizedHandler(fn: (() => void) | null): void {
    this.onUnauthorized = fn;
  }
  /**
   * `sent` = **发这一发时**手里的票（review#1 F1）：迟到的响应对应的是它发出时的身份 —— 用 A 发出、切到 B 之后才回来的 401
   * 说的是 A 死了，不能拿它去杀 B 的新会话。只有 sent 非空且**仍是当前票**才是「我现在的票被判死」。
   */
  private noteUnauthorized(status: number, code: unknown, sent: string | null): void {
    if (status === 401 && code === "unauthorized" && sent && sent === this.token) this.onUnauthorized?.();
  }
  /** 换 space 就换一张 —— 它只对签发它的那个 space 有效。 */
  setRelaySession(s: string | null): void {
    this.relaySession = s;
  }
  getRelaySession(): string | null {
    return this.relaySession;
  }
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * 2026-09-11 · 「这个 Space 还在不在」的冷路径探针。WS 握手被 relay 拒掉时浏览器 / RN 只见 1006，
   * 分不出「租户机暂时掉线（502）」与「Space 已被删（404）」——这里探一发无需鉴权的 `/api/meta`：
   * **只认** 404 且带 `SPACE_GONE_HEADER: gone`（relay 对目录里没有的子域打的头）才算没了；
   * 其余（网络错 / 401 / 502 / 200）一律 false，照常重连。
   */
  async probeSpaceGone(): Promise<boolean> {
    const base = this.baseUrl || (typeof location !== "undefined" ? location.origin : "");
    if (!base) return false;
    try {
      const res = await fetch(`${base}/api/meta`, { method: "GET", cache: "no-store" });
      return res.status === 404 && (res.headers.get(SPACE_GONE_HEADER) ?? "").toLowerCase() === SPACE_GONE_HEADER_VALUE;
    } catch {
      return false;
    }
  }

  /** WS 端点（ws(s)://host/ws?token=…&rs=…&clientId=…&platform=…&queue=slim&z=deflate&tz=…）。iOS 的 `StudioCredentials.webSocketURL` 按同一个次序拼，金样 `rest-session` 逐字比对 */
  wsUrl(): string {
    const base = this.baseUrl || (typeof location !== "undefined" ? location.origin : "");
    const ws = base.replace(/^http/, "ws");
    const q = new URLSearchParams();
    if (this.token) q.set("token", this.token);
    // WS 握手带不了自定义头（浏览器 WS / RN 栈都是），子域会话只能走查询串
    if (this.relaySession) q.set(RELAY_SESSION_QUERY, this.relaySession);
    // **身份列**（rubric R1）：服务端的断连日志此前只有 user，答不出「是哪一台客户端的哪一次连接」。
    // `clientId` 必须由**客户端**给且在重连之间保持不变。
    q.set("clientId", clientInstanceId());
    q.set("platform", getClientPlatform());
    // 队列的瘦形状：快照与 queue 帧只带未归档的条目，已归档的按页取（`queueArchivedPage`）。不认识这一格的服务端照发整份
    q.set("queue", "slim");
    // 大帧压缩：服务端把大帧压成二进制消息，`StudioSocket` 解（protocol.ts `WS_Z_*`）。环境解不了就不声明，照旧只收文本
    if (canInflateFrames()) q.set(WS_Z_QUERY, WS_Z_DEFLATE);
    // 本机 IANA 时区：服务端记成这个人的时区，席位对他报时就用它（server `requester-time.ts`）
    const tz = localTimeZone();
    if (tz) q.set("tz", tz);
    return `${ws}/ws?${q.toString()}`;
  }

  /** Live View 专用 WS（/ws/liveview?token=…）：帧流走独立 socket，不混主 hub 协议。 */
  /** `binary`（web）：帧走二进制（头 JSON + JPEG 字节，省掉 base64 与 JSON 包裹）；iOS 不传，仍收文本 JSON 帧。 */
  liveViewWsUrl(opts?: { binary?: boolean }): string {
    const base = this.baseUrl || (typeof location !== "undefined" ? location.origin : "");
    const ws = base.replace(/^http/, "ws");
    const q = new URLSearchParams();
    if (this.token) q.set("token", this.token);
    if (opts?.binary) q.set("fmt", "bin");
    if (this.relaySession) q.set(RELAY_SESSION_QUERY, this.relaySession);
    // T316 ① · viewer 归属（与 wsUrl 同一套身份列）：服务端的 liveview closed / action failed 行要答得出「是 iOS 还是 web 的哪一台在看」
    q.set("clientId", clientInstanceId());
    q.set("platform", getClientPlatform());
    return `${ws}/ws/liveview?${q.toString()}`;
  }

  /** iPhone 插件房间的手机实时画面 WS（见 `phoneViewUrl`）。 */
  phoneViewWsUrl(room: string): string {
    return phoneViewUrl(this.baseUrl, this.token, room, clientInstanceId(), getClientPlatform(), this.relaySession);
  }

  private async req<T>(method: string, path: string, body?: unknown, rawBody?: { data: Blob | ArrayBuffer | Uint8Array; mime: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<T> {
    const headers: Record<string, string> = {};
    const sent = this.token; // review#1 F1 · 记下这一发用的票，401 判死只认它
    if (sent) headers["authorization"] = `Bearer ${sent}`;
    // B27 grade#2 · HTTP 侧的端别归因（与 wsUrl 的 clientId/platform 同源同义）：
    // 「同一用户 web + iOS 各发一条」在服务端日志里此前只有 user 一列分不出端——
    // 把身份两列也带给 REST，git view 慢行/双发才能归因到具体哪台客户端。
    headers["x-genkiai-client"] = clientInstanceId();
    headers["x-genkiai-platform"] = getClientPlatform();
    if (this.relaySession) headers[RELAY_SESSION_HEADER] = this.relaySession;
    let payload: BodyInit | undefined;
    if (rawBody) {
      Object.assign(headers, rawBody.headers);
      headers["content-type"] = rawBody.mime || "application/octet-stream";
      payload = rawBody.data as BodyInit;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { method, headers, body: payload, ...(rawBody?.signal ? { signal: rawBody.signal } : {}) });
    } catch (err) {
      if (rawBody?.signal?.aborted) throw new ApiError(0, "aborted", "Upload canceled");
      throw new ApiError(0, "network", err instanceof Error ? err.message : sharedText("shared.networkFailed"));
    }
    const json = jsonBodyOf(await res.text());
    if (!res.ok) {
      // T229 · 手里的票被 Studio 判死 ⇒ 会话级处置（与 auth.err 同一终态），不是只把 401 抛给调用方
      this.noteUnauthorized(res.status, json.code, sent);
      const rawMessage = String(json.message ?? sharedText("shared.requestFailed", { status: res.status }));
      throw new ApiError(res.status, String(json.code ?? res.status), localizeServerMessage(rawMessage));
    }
    return json as T;
  }

  /**
   * T229 · 持 Bearer 的裸取回（图片灯箱 / 文件 chip 等不走 req() 的二进制路径）：与 req() 同一份身份头，并且**同一条 401 处置** ——
   * Studio 判这张票已死（`code:"unauthorized"`）就走 auth.err 同一终态，而不是留给调用方一条 `HTTP 401` toast
   * 后页面照常运行（AUDIT `8e06a6eb`：票在别处登出后，旧标签页靠 WS 续命、点图片才 401）。
   *
   * T234 · 浏览器凭据策略与 req() 一致（`same-origin`：同源 cookie 随请求）。从前这里是 `credentials:"omit"`
   * （`94425c00` 口径「身份只由 Authorization 决定」）—— 但 Studio 的 `tokenFromRequest` 本就 Bearer 先于 cookie，
   * cookie 在不在都不改 Studio 身份；而 relay 前置的 Space 主机在**租户闸**上只认子域 cookie `__Host-genkiai_relay`
   * （网页没有 App 的 `x-genkiai-relay-session` 头腿），掐掉 cookie 就在闸上吃一条无 code 的 401、点图片必报
   * `HTTP 401` 而新标签页（导航带 cookie）正常（AUDIT `5749cb12`）。
   */
  async fetchAuthed(url: string, init?: { signal?: AbortSignal }): Promise<AuthedFetchResult> {
    const full = url.startsWith("/") ? `${this.baseUrl}${url}` : url;
    const sent = this.token; // review#1 F1 · 这一发用的票
    const res = await fetch(full, { headers: this.authHeaders(), credentials: "same-origin", signal: init?.signal });
    let sessionDead = false;
    if (res.status === 401 && sent) {
      let code: unknown = null;
      try {
        code = ((await res.clone().json()) as { code?: unknown }).code ?? null;
      } catch {
        /* 非 JSON 正文（如 relay 闸 / 网关页）：不是 Studio 的判死，不处置 */
      }
      // review#1 F2 · 把「这是不是 Studio 判我的票死了」告诉调用方：只有它才该静默（终态遮罩接管），
      // 其它 401（relay 闸 / 网关）仍是普通失败，调用方照常报错
      sessionDead = code === "unauthorized" && sent === this.token;
      this.noteUnauthorized(res.status, code, sent);
    }
    return { res, sessionDead };
  }

  // ── 元信息 / 认证 ──────────────────────────────────────────────

  async meta(): Promise<ServerMeta> {
    const meta = await this.req<ServerMeta>("GET", "/api/meta");
    if (meta.modelCatalog) {
      meta.modelCatalog = meta.modelCatalog.map(({ projectEfforts, ...model }) =>
        projectEfforts ? { ...model, efforts: projectEfforts } : model);
    }
    return meta;
  }

  /** T54 · 切换活跃 Claude 账号。**owner-only**（服务端拒，非 owner 拿到 403）。
   *  W6（决议 40 ④）起切号**即时生效、不重启**：服务端重跑注入 + 凭据版本 +1，活流按版本重建；
   *  `restarting` 恒为 false（字段留着给老客户端读）。 */
  switchClaudeAccount(id: ClaudeAccountId): Promise<ClaudeAccountsMeta & { restarting: boolean }> {
    return this.req<ClaudeAccountsMeta & { restarting: boolean }>("POST", "/api/claude-account", { id });
  }

  /** 多账号注册表（claude / codex / gemini）动作面。**owner-only**（服务端拒）；switch 即时生效（W6：注入重跑 +
   *  凭据版本，`restarting` 恒 false），add/remove/rename 只动注册表文件。
   *  add 的应答带 `added`（新账号 id）——Add 的产品形态是"加号 → 居中登录引导"，
   *  调用方拿它接力起 login 会话（旧服务端没有该字段 ⇒ undefined，调用方按无接力处理）。 */
  mutateCliAccounts(mutation: CliAccountMutation): Promise<CliAccountsMeta & { restarting: boolean; added?: string | null }> {
    return this.req<CliAccountsMeta & { restarting: boolean; added?: string | null }>("POST", "/api/cli-accounts", mutation);
  }

  /** 注册表 + 每账号 quota + 登录会话状态的轻量 GET（登录进行中 UI 用它轮询）。 */
  getCliAccounts(): Promise<CliAccountsMeta> {
    return this.req<CliAccountsMeta>("GET", "/api/cli-accounts");
  }

  // ── 席位 root 通道的放行（2026-09-25 决议 38）：owner / Admin 组可读可撤；projectId 省略 = 全部项目 ──
  getSeatRoot(projectId?: string | null): Promise<SeatRootOverview> {
    return this.req<SeatRootOverview>("GET", projectId ? `/api/seat-root?projectId=${encodeURIComponent(projectId)}` : "/api/seat-root");
  }

  revokeSeatRoot(id: string): Promise<{ ok: true; id: string }> {
    return this.req("POST", "/api/seat-root/revoke", { id });
  }

  // ── 3-7 · 工作机诊断接口（owner-only，服务端 requireOwner；web 页面 2026-10-14 起不再调用）：接入端 / 链路 / 会话清单；拉工作机日志尾巴（只说名字：会话 ch 或日志名）──
  getAgentStatus(): Promise<AgentStatusView> {
    return this.req<AgentStatusView>("GET", "/api/status/agent");
  }

  pullAgentLogTail(what: AgentLogTail["what"], ch: string | null): Promise<AgentLogTail> {
    return this.req<AgentLogTail>("POST", "/api/status/agent/tail", { what, ch });
  }

  // ── Model configuration（2026-09-22；2026-09-24 起独立入口 `/api/space/models*`，web 与 iOS 各一个入口）──────────
  // 闸在服务端（`isSpaceAdmin`）；这里不做任何客户端侧的身份判断 —— 两处各判一套迟早会漂。
  // 从前它是 T158 Space Config 面（多平台绑定 + 备份查看）里的一段；那套 Space 级绑定连同它的路由族已整体删除。
  spaceModelConfig(): Promise<{ models: SpaceModelConfigView }> {
    return this.req("GET", "/api/space/models");
  }

  /** 2026-09-22 · Model configuration：整份提交（claude / codex / customs[] 一起校验、一起落盘）。`customs[].apiKey` 只往上走，回来只有 hasKey；已存端点回传 `id`，key 才对得上。
   *  `gemini` 与 `assistant` 可缺席：缺席 = 服务端原样保留已存的值；`assistant: null` = 跟随出厂默认。 */
  saveSpaceModelConfig(input: SpaceModelConfigInput): Promise<{ models: SpaceModelConfigView }> {
    return this.req("PUT", "/api/space/models", input);
  }

  /** 2026-09-22 pm · 自建端点卡的「Test」：服务端替页面按草稿探一次 `<endpoint>/v1/messages`（没 model 则 `/v1/models`）；key 只往上走，不落盘。`ok:false` 是结果不是异常。 */
  testSpaceModelEndpoint(input: CustomEndpointTestInput): Promise<CustomEndpointTestResult> {
    return this.req("POST", "/api/space/models/test", input);
  }

  // ── 2026-10-25 · AI 计费方式（平台额度 / 订阅账号；`/api/space/ai-billing*`）：读 = 任何登录用户，改 = owner（闸在服务端）──
  aiBilling(): Promise<{ billing: AiBillingMeta }> {
    return this.req("GET", "/api/space/ai-billing");
  }

  /** owner 的选择。`platform` 第一次 ⇒ 服务端经 relay 开 key（relay 不在 ⇒ 503 `gateway_unavailable`；relay 回失败 ⇒ 502 `gateway_<机器码>`）。 */
  setAiBilling(mode: AiBillingMode): Promise<{ billing: AiBillingMeta }> {
    return this.req("POST", "/api/space/ai-billing", { mode });
  }

  /** 问一次用量（服务端缓存 60 s）。 */
  aiBillingUsage(): Promise<{ billing: AiBillingMeta }> {
    return this.req("GET", "/api/space/ai-billing/usage");
  }

  backupManifest(): Promise<BackupManifest> {
    return this.req<BackupManifest>("GET", "/api/backup/manifest");
  }

  runBackup(): Promise<{ ok: boolean; entry: BackupSnapshotEntry | null; detail: string }> {
    return this.req("POST", "/api/backup/run", {});
  }

  devLogin(name?: string): Promise<LoginResult> {
    return this.req<LoginResult>("POST", "/api/auth/dev", { name });
  }

  // 2026-10-30 自节点 · 本地账号密码（`meta.passwordAuth`）：三条登录口都回 devLogin 同形的 `{ token, user }`（web 另种会话 cookie）

  /** 邮箱 + 密码登录。凭据不对一律同一句 401；同一 IP / 同一邮箱一分钟内失败 10 次 ⇒ 429。 */
  passwordLogin(email: string, password: string): Promise<LoginResult> {
    return this.req<LoginResult>("POST", "/api/auth/password", { email, password });
  }

  /** 凭邀请链接（`/register?token=`）注册：邮箱取自邀请本身，这里只给名字与密码。 */
  registerWithInvite(token: string, name: string, password: string): Promise<LoginResult> {
    return this.req<LoginResult>("POST", "/api/auth/register", { token, name, password });
  }

  /** 首启（`meta.setupRequired`）：setup token 在节点数据目录的 `setup-token` 文件里；成功即成 owner，文件作废。 */
  setupNode(setupToken: string, email: string, name: string, password: string): Promise<LoginResult> {
    return this.req<LoginResult>("POST", "/api/auth/setup", { setupToken, email, name, password });
  }

  /** 本人改密：必须给对当前密码。 */
  changePassword(current: string, next: string): Promise<{ ok: true }> {
    return this.req<{ ok: true }>("POST", "/api/me/password", { current, next });
  }

  /** 跳转这个 URL 开始 Google OAuth。web：回调后 server 种 cookie 并 302 回 /。mobile：必带 `mobileAuthBegin()` 的 challenge（A11-2）。 */
  googleStartUrl(platform: "web" | "mobile", challenge?: string): string {
    return `${this.baseUrl}/auth/google/start?platform=${platform}${challenge ? `&challenge=${encodeURIComponent(challenge)}` : ""}`;
  }

  /** A11-2 · mobile Google 登录第一步：领一对 PKCE（verifier 自己留着，challenge 给 `googleStartUrl`）。 */
  mobileAuthBegin(): Promise<{ verifier: string; challenge: string }> {
    return this.req("POST", "/api/auth/mobile/begin", {});
  }

  /** A11-2 · 回跳 `genkiaistudio://auth?code=` 拿到的一次性 code 连 verifier 换会话票。 */
  mobileAuthExchange(code: string, verifier: string): Promise<LoginResult> {
    return this.req<LoginResult>("POST", "/api/auth/mobile/exchange", { code, verifier });
  }

  /** web：开机用回调种下的 cookie 会话换 bearer（同源自动带 cookie；未登录 401） */
  session(): Promise<LoginResult> {
    return this.req<LoginResult>("GET", "/api/session");
  }

  me(): Promise<User> {
    return this.req<User>("GET", "/api/me");
  }

  updateMe(name: string): Promise<User> {
    return this.req<User>("PATCH", "/api/me", { name });
  }

  /** 账号级 GenkiAI 回复语言设定。 */
  updateMyLang(lang: UserLang): Promise<User> {
    return this.req<User>("PATCH", "/api/me", { lang });
  }

  /** 2026-09-17 · Auto-Input 预设列表（跟人走：Studio 转平台、按邮箱跨 Space 同桶）。 */
  getAutoInput(): Promise<AutoInputWire> {
    return this.req<AutoInputWire>("GET", "/api/me/auto-input");
  }

  /** 整份替换；`baseVersion` 与服务端不一致 ⇒ 200 `{ ok:false, conflict:true, items, version }`（带当前值回来，调用方合并后再交）。 */
  putAutoInput(items: readonly string[], baseVersion: number): Promise<AutoInputWire> {
    return this.req<AutoInputWire>("PUT", "/api/me/auto-input", { items: [...items], baseVersion });
  }

  /**
   * 2026-09-17 · 本周会议分钟（每人每周、平台同一本账）：录音**开场前**看一眼——用完了就不开新场；
   * 录制中 HUD 据它算「本周还剩」。`budget` null = 这台 Studio 不设额度。
   */
  getMeetingBudget(): Promise<MeetingBudgetWire> {
    return this.req<MeetingBudgetWire>("GET", "/api/me/meeting-budget");
  }

  logout(): Promise<void> {
    return this.req<void>("POST", "/api/auth/logout");
  }

  /** 注销指定账号的 token（多账号 HUD 用；不影响当前 bearer） */
  /** T237 · Aide 席位的最近记忆摘要（只有主人拿得到；共享 Staff 404）。 */
  staffMemorySummary(staffId: string): Promise<StaffMemorySummary> {
    return this.req<StaffMemorySummary>("GET", `/api/projects/${encodeURIComponent(`staff:${staffId}`)}/memory`);
  }

  /** T244 · 为「当前用户 + 该席位」签发一次实时语音通话（OpenAI Realtime ephemeral secret；主人专用）。
   *  服务端无 OpenAI key ⇒ 503 `no_key`；上游换 secret 失败 ⇒ 502 `voice_upstream`。 */
  voiceSession(staffId: string): Promise<VoiceSessionGrant> {
    return this.req<VoiceSessionGrant>("POST", `/api/projects/${encodeURIComponent(`staff:${staffId}`)}/voice/session`, {});
  }

  /** T244 · 一轮通话转写的 HTTP 兜底入口（WS 断了先走这里，与 `voice.turn` 帧同一条服务端落房 + append 路径；主人专用）。 */
  voiceTurn(staffId: string, body: { callId: string; turnId?: string; user: string[]; assistant: string; final?: boolean }): Promise<{ ok: boolean; turnId?: string; duplicate?: boolean }> {
    return this.req<{ ok: boolean }>("POST", `/api/projects/${encodeURIComponent(`staff:${staffId}`)}/voice/turn`, body);
  }

  /** Mail 插件 · 启用请求者自己的邮箱（research/asst-mailbox-plan-2026-10-10.md §3），`local` = @ 前面的名字。
   *  400 `mailbox_invalid_name`；409 `mailbox_reserved` / `mailbox_taken` / `mailbox_recently_released` / `mailbox_limit` / `mailbox_exists`；
   *  503 `space_mail_not_ready` / `mail_unavailable`；403 `not_member`（不是这个 Space 的成员）。演示账号被拒。
   *  启用之后（pending / active）地址就定下了：同名再提交是幂等的 200，换名 ⇒ 409 `mailbox_exists`；成员这一端没有停用 / 取消。 */
  mailboxActivate(local: string): Promise<MailboxInfo> {
    return this.req<MailboxInfo>("POST", "/api/plugins/mail", { local });
  }

  /** Mail 插件 · 本人邮箱里的信，一页（收的发的都在，按到达时间新的在前）。`limit` 缺省 50、至多 200；`before` = 上一页最后一封的 id。
   *  403 `demo_refused`（演示账号）；503 `mail_unavailable`（这台 Studio 没有邮件服务）；403 `not_member`（已不是这个 Space 的成员）；404 `no_mailbox`（还没开邮箱）；
   *  404 `no_message`（`before` 不是自己邮箱里的信）。邮箱还在开通中（pending）照常回，多半是空的。 */
  mailMessages(opts: { limit?: number; before?: string } = {}): Promise<MailListReply> {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.before) q.set("before", opts.before);
    const qs = q.toString();
    return this.req<MailListReply>("GET", `/api/plugins/mail/messages${qs ? `?${qs}` : ""}`);
  }

  /** Mail 插件 · 本人邮箱里的一封信（正文、补列的链接、去掉脚本的 html、附件清单）。读收到的信会标已读，未读数经 `plugins` 帧更新。
   *  403 `demo_refused`；503 `mail_unavailable`；403 `not_member`；404 `no_mailbox`；404 `no_message`（没有这封，或不是自己的）。 */
  mailMessage(id: string): Promise<MailMessageFull> {
    return this.req<MailMessageFull>("GET", `/api/plugins/mail/messages/${encodeURIComponent(id)}`);
  }

  /** iPhone 插件 · 删掉本人的整条连接。`hostId` = 本人确认删除时看到的那台主机（插件房间主机表里那一行的 `id`）。
   *  先停手机实时画面；主机在线且已接入 ⇒ 手机上还有没做完的检查 / 准备就先等它，再在主机上释放手机（连等带释放至多约 45 秒；
   *  到点还在忙就不释放，`failed`「Your iPhone was busy, so it was not released.」），然后不论释放成没成都删掉主机
   *  （机器上的 genkiai-assist 收到收回、删掉本机配对）和没用掉的配对码。房间里已经没有主机 ⇒ 200 `skipped`（不看 `hostId`，可以重复调）。
   *  400 `bad_host`（没给 `hostId`）；409 `host_changed`（房间里此刻是另一台主机：重读主机表再让本人确认）；这两种什么都不动。
   *  403 `demo_refused`（演示账号）；404 `plugin_unavailable`（这台 Studio 没有远程协助，或不是这个 Space 的成员）。 */
  iphoneDelete(hostId: string): Promise<IphoneDeleteReply> {
    return this.req<IphoneDeleteReply>("DELETE", "/api/plugins/iphone", { hostId });
  }

  /** T237 · 清空 Aide 席位的长期记忆（L0/L1/L2/L3 + 向量；主人专用）。 */
  staffMemoryClear(staffId: string): Promise<StaffMemoryClearResult> {
    return this.req<StaffMemoryClearResult>("POST", `/api/projects/${encodeURIComponent(`staff:${staffId}`)}/memory/clear`, {});
  }

  /**
   * A3a-4 · 经 relay 的 Space：作废这台子域主机的 relay 会话、清掉它的 `genkiai_relay` cookie —— 不清的话，下一次打开页面 relay 照样
   * 凭它递身份，Studio 照样重签登录。只带 cookie（网页）；App 的子域会话走专用头、这里不带：它还要靠它回到这个 Space 的登录页。
   * 直连主机没有这条路（404），忽略。
   */
  async relayLogout(): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/__relay/logout`, { method: "POST" });
    } catch {
      /* 网络失败也照常本地登出 */
    }
  }

  async logoutWith(token: string): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/api/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    } catch {
      /* 网络失败也照常移除本地记录 */
    }
  }

  // ── 项目 / 消息 ────────────────────────────────────────────────

  projects(): Promise<ProjectInfo[]> {
    return this.req<{ projects: ProjectInfo[] }>("GET", "/api/projects").then((r) => r.projects);
  }

  createProject(
    name: string,
    options?: { teamId?: string } & Partial<ProjectModelSettings>,
  ): Promise<ProjectInfo> {
    return this.req<ProjectInfo>("POST", "/api/projects", {
      name,
      ...(options?.teamId ? { teamId: options.teamId } : {}),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.effort ? { effort: options.effort } : {}),
      ...(options?.chatModel ? { chatModel: options.chatModel } : {}),
      ...(options?.designModel ? { designModel: options.designModel } : {}),
      ...Object.fromEntries(["designEffort", "chatEffort", "reviewModel", "reviewEffort", "subagentClaudeModel", "subagentCodexModel"].filter((k) => options?.[k as keyof ProjectModelSettings] !== undefined).map((k) => [k, options![k as keyof ProjectModelSettings]])),
    });
  }

  deleteProject(projectId: string): Promise<void> {
    return this.req<void>("DELETE", `/api/projects/${encodeURIComponent(projectId)}`);
  }

  setProjectPin(projectId: string, pinned: boolean): Promise<{ pinned: boolean }> {
    return this.req("PATCH", `/api/projects/${encodeURIComponent(projectId)}/pin`, { pinned });
  }

  /** 项目静音（per-user）。muted=true 挡掉该项目的项目级广播推送；@ 我不受影响。 */
  setProjectMuted(projectId: string, muted: boolean): Promise<{ muted: boolean }> {
    return this.req("PATCH", `/api/projects/${encodeURIComponent(projectId)}/notify`, { muted });
  }

  /** 2026-09-21 · 「翻译」按钮的按需翻译：把 `texts` 翻成**当前用户**的 Output Lang（目标语言由服务端按身份定，
   *  不由客户端报）。同序同长返回；不判内容（送来什么翻什么），空串 / 翻译失败的条目原样回来（`failed` = 没翻成的条数）。
   *  这一次**一条译文都没拿到**且有块失败 ⇒ 503 `translate_failed`（抛 ApiError，按钮进「失败 · 可重试」态）。 */
  translate(projectId: string, texts: string[]): Promise<{ texts: string[]; lang: UserLang; failed?: number }> {
    return this.req("POST", `/api/projects/${encodeURIComponent(projectId)}/translate`, { texts });
  }

  messages(projectId: string, beforeId?: string, limit = 60, room?: string): Promise<ChatMessage[]> {
    const q = new URLSearchParams({ limit: String(limit) });
    if (beforeId) q.set("before", beforeId);
    // 多标签页（audit#1 major）：翻页按标签页收窄——不传 = 全局时间线（老服务端/兼容语义）
    if (room) q.set("room", room);
    return this.req<{ messages: ChatMessage[] }>("GET", `/api/projects/${encodeURIComponent(projectId)}/messages?${q}`).then(
      (r) => r.messages,
    );
  }

  /** 已归档的队列条目，一页（归档时刻从新到旧）。瘦形状的快照不带它们，只带条数（`queueArchived`）。 */
  queueArchivedPage(projectId: string, type: QueueItemType, offset: number, limit: number): Promise<QueueArchivedPage> {
    const q = new URLSearchParams({ type, offset: String(offset), limit: String(limit) });
    return this.req<QueueArchivedPage>("GET", `/api/projects/${encodeURIComponent(projectId)}/queue/archived?${q}`);
  }

  /** 2026-11-09 Ethan · Assistant 全历史搜索：我看得见的每只 Assistant 的主对话文本消息（含 New Chat 之前的），由新到旧。
   *  `q` 原样送（不 trim —— 可以搜一个空格 / 标点）；空串 ⇒ 空结果；超过 200 字符 ⇒ 400。`cursor` = 上一页的 `nextCursor`
   *  （最后一条命中的 id）；`nextCursor: null` = 到底了。 */
  assistantSearch(q: string, cursor?: string, limit = 10): Promise<{ hits: AssistantSearchHit[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    return this.req("GET", `/api/assistants/search?${params}`);
  }

  /** 2026-11-09 Ethan · 某条消息附近的窗口（Assistant 房专用；只有主对话文本消息，不看 New Chat 截点），`messages` 由旧到新。
   *  `around` = 锚点连同两侧邻居（缺省共 6 条）；`before` / `after` = 紧挨着更早 / 更晚的那一页（缺省 20 条）。
   *  `hasOlder` / `hasNewer` = 窗口之外那一侧还有没有；锚点不在这个房 ⇒ 空窗口、两个都是 false。 */
  messageContext(projectId: string, at: { around: string } | { before: string } | { after: string }, limit?: number): Promise<{ messages: ChatMessage[]; hasOlder: boolean; hasNewer: boolean }> {
    const params = new URLSearchParams("around" in at ? { around: at.around } : "before" in at ? { before: at.before } : { after: at.after });
    if (limit !== undefined) params.set("limit", String(limit));
    return this.req("GET", `/api/projects/${encodeURIComponent(projectId)}/messages/context?${params}`);
  }

  /**
   * 原始字节上传（不走 multipart，双端简单可靠）。2026-09-08 起带进度回调 / 取消（与 Library 上传同一条 XHR 路），
   * 且超过 `UPLOAD_CHUNK_THRESHOLD_BYTES` 的文件自动切片（begin / part / finish）——主站经 Cloudflare 暴露，单个请求体过 100MB 会被 CF 以 413 拦下。
   */
  upload(projectId: string, name: string, data: UploadBody, mime: string, onProgress?: UploadProgress, signal?: AbortSignal): Promise<AttachmentRef> {
    const base = `/api/projects/${encodeURIComponent(projectId)}/uploads`;
    if (byteLengthOf(data) > UPLOAD_CHUNK_THRESHOLD_BYTES) return this.chunkedUpload<AttachmentRef>(base, new URLSearchParams({ name }), data, mime, onProgress, signal);
    const q = new URLSearchParams({ name });
    return this.uploadBody<AttachmentRef>(`${base}?${q}`, data, mime, onProgress, signal);
  }

  /** 分片上传（见 `upload`）：顺序发片、进度按总长折算；任一片失败 / 取消 ⇒ 通知服务端 abort（临时文件清掉）。 */
  private async chunkedUpload<T>(base: string, beginQuery: URLSearchParams, data: UploadBody, mime: string, onProgress?: UploadProgress, signal?: AbortSignal): Promise<T> {
    const total = byteLengthOf(data);
    beginQuery.set("mime", mime || "application/octet-stream");
    beginQuery.set("size", String(total));
    const begin = await this.req<{ uploadId: string; partCap?: number }>("POST", `${base}/begin?${beginQuery}`);
    const id = begin.uploadId;
    const part = Math.min(UPLOAD_PART_BYTES, begin.partCap && begin.partCap > 0 ? begin.partCap : UPLOAD_PART_BYTES);
    try {
      let index = 0;
      for (let off = 0; off < total; off += part) {
        if (signal?.aborted) throw new ApiError(0, "aborted", "Upload canceled");
        const end = Math.min(total, off + part);
        const q = new URLSearchParams({ uploadId: id, index: String(index) });
        // 每片才读（UploadSource）：iOS 大文件不整份进内存
        const piece = await sliceBody(data, off, end);
        await this.uploadBody<{ received: number }>(`${base}/part?${q}`, piece, mime, onProgress ? (_f, loaded) => onProgress(Math.min(1, (off + loaded) / total), off + loaded, total) : undefined, signal);
        index += 1;
      }
      return await this.req<T>("POST", `${base}/finish?${new URLSearchParams({ uploadId: id })}`);
    } catch (err) {
      void this.req("POST", `${base}/abort?${new URLSearchParams({ uploadId: id })}`).catch(() => undefined);
      throw err;
    }
  }

  /** 单个请求体上传：要进度 / 取消就走 XHR（web / RN 都有），否则走 req()（错误本地化等共通路径）。 */
  private uploadBody<T>(path: string, data: UploadBody, mime: string, onProgress?: UploadProgress, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<T> {
    // 按需读片的上传体走到单请求这里（≤ 分片阈值，或就是一片）⇒ 先读成字节再发
    if (isUploadSource(data)) return data.read(0, data.size).then((bytes) => this.uploadBody<T>(path, bytes, mime, onProgress, signal, extraHeaders));
    if ((!onProgress && !signal) || typeof XMLHttpRequest === "undefined") {
      // 没有 XHR 的运行时（node 冒烟）：没有中途进度，完成时补一次 1（分片路径据此把总进度推进到片尾）
      const total = byteLengthOf(data);
      return this.req<T>("POST", path, undefined, { data, mime, headers: extraHeaders, signal }).then((out) => {
        onProgress?.(1, total, total);
        return out;
      });
    }
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.baseUrl}${path}`);
      const sent = this.token;
      const headers: Record<string, string> = {
        ...this.authHeaders(),
        "x-genkiai-client": clientInstanceId(),
        "x-genkiai-platform": getClientPlatform(),
        "content-type": mime || "application/octet-stream",
        ...extraHeaders,
      };
      for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
      let settled = false;
      // Claim completion before notifying stores: session termination can synchronously abort
      // the recorder. Neither that abort nor a queued late XHR event may settle/notify twice.
      const finish = (): boolean => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", abort);
        xhr.onload = xhr.onerror = xhr.onabort = null;
        if (onProgress) xhr.upload.onprogress = null;
        return true;
      };
      const canceled = () => reject(new ApiError(0, "aborted", "Upload canceled"));
      const abort = () => {
        if (!finish()) return;
        // Reject even when abort happens before send and the native onabort never fires.
        try { xhr.abort(); } finally { canceled(); }
      };
      if (onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (!settled && ev.lengthComputable && ev.total > 0) onProgress(Math.min(1, ev.loaded / ev.total), ev.loaded, ev.total);
        };
      }
      xhr.onabort = () => { if (finish()) canceled(); };
      xhr.onload = () => {
        if (!finish()) return;
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(xhr.responseText) as Record<string, unknown>;
        } catch {
          // 与 req() 同一条判据：中间层的错误页不许原样上屏（口述 / 上传走的正是这条路）
          const plain = bodyMessageOf(xhr.responseText);
          json = plain ? { message: plain } : {};
        }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(json as unknown as T);
        const rawMessage = String(json.message ?? sharedText("shared.requestFailed", { status: xhr.status }));
        reject(new ApiError(xhr.status, String(json.code ?? xhr.status), localizeServerMessage(rawMessage)));
        this.noteUnauthorized(xhr.status, json.code, sent);
      };
      xhr.onerror = () => { if (finish()) reject(new ApiError(0, "network", sharedText("shared.networkFailed"))); };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) return abort();
      try { xhr.send(data as XMLHttpRequestBodyInit); }
      catch (err) { if (finish()) reject(err); }
    });
  }

  /**
   * 2026-09-09 · **口述转写**：一段音频 → 一段文本，**不落项目附件区**（服务端临时文件，转写完即删）。
   * 与 `upload` 的差别就在这里 —— 口述的产物是输入框里的一段草稿，不是要留档的录音。
   * 空串 = 这段没录到人说话（由调用方决定怎么提示）。
   */
  async prepareDictation(projectId: string, signal?: AbortSignal): Promise<DictationTakeReceipt> {
    const path = `/api/projects/${encodeURIComponent(projectId)}/voice/dictate/prepare`;
    const out = await this.uploadBody<{ take?: DictationTakeReceipt }>(path, new Uint8Array(0), "application/octet-stream", undefined, signal);
    if (!out.take || !/^[a-f0-9]{48}$/.test(out.take.id) || !Number.isFinite(out.take.expiresAt)) {
      throw new ApiError(409, "dictation_unsupported", "The transcription service did not provide a safe retry receipt. Audio was not submitted.");
    }
    return out.take;
  }

  dictate(projectId: string, data: UploadBody, mime: string, signal?: AbortSignal, take?: DictationTakeReceipt): Promise<string> {
    const path = `/api/projects/${encodeURIComponent(projectId)}/voice/dictate`;
    // A distinct path prevents an older Studio from silently ignoring the receipt.
    return this.uploadBody<{ text?: string }>(take ? `${path}/take` : path, data, mime, undefined, signal,
      take ? { "x-genkiai-dictation-take": take.id } : undefined).then((r) => {
      if (take && typeof r.text !== "string") throw new ApiError(409, "dictation_unconfirmed", "The transcription result could not be confirmed. Your recording is still held until you cancel.");
      return typeof r.text === "string" ? r.text : "";
    });
  }

  /**
   * Assistant 回复朗读的一段（`POST /api/projects/<roomId>/voice/speech`，`roomId` = `staff:<staffId>`）。
   * `text` = 那条回复的复制源，`part` = 第几段（从 0 起）。回这一段的 mp3、总段数与是否命中 Studio 的磁盘缓存。
   * 失败抛 `ApiError`：`status` / `code` / `message` 来自服务端（`speech_*` 码，见 shared `SpeechErrorCode`）；网络错 `code = "network"`，被取消 `code = "aborted"`。
   */
  async speech(roomId: string, text: string, part: number, signal?: AbortSignal): Promise<{ audio: Blob; parts: number; cache: "hit" | "miss" }> {
    const sent = this.token;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-genkiai-client": clientInstanceId(),
      "x-genkiai-platform": getClientPlatform(),
      ...(sent ? { authorization: `Bearer ${sent}` } : {}),
      ...(this.relaySession ? { [RELAY_SESSION_HEADER]: this.relaySession } : {}),
    };
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/projects/${encodeURIComponent(roomId)}/voice/speech`, { method: "POST", headers, body: JSON.stringify({ text, part }), ...(signal ? { signal } : {}) });
    } catch (err) {
      if (signal?.aborted) throw new ApiError(0, "aborted", "Read aloud canceled");
      throw new ApiError(0, "network", err instanceof Error ? err.message : sharedText("shared.networkFailed"));
    }
    if (!res.ok) {
      const json = jsonBodyOf(await res.text().catch(() => ""));
      this.noteUnauthorized(res.status, json["code"], sent);
      const rawMessage = String(json["message"] ?? json["error"] ?? sharedText("shared.requestFailed", { status: res.status }));
      throw new ApiError(res.status, String(json["code"] ?? res.status), localizeServerMessage(rawMessage));
    }
    // 段数头缺失 / 不是正整数、或者没有音频 ⇒ 报错，不当成一段（与 iOS 的 SpeechPart.decode 同一口径）：当成一段会只念第一段就当念完了
    const partsHeader = res.headers.get("x-speech-parts");
    const parts = partsHeader !== null && /^\d+$/.test(partsHeader.trim()) ? Number(partsHeader) : NaN;
    const audio = await res.blob();
    if (!(Number.isInteger(parts) && parts > 0) || audio.size === 0) throw new ApiError(res.status, "speech_bad_reply", sharedText("shared.speechBadReply"));
    return { audio, parts, cache: res.headers.get("x-speech-cache") === "hit" ? "hit" : "miss" };
  }

  doc(projectId: string, docName: string): Promise<{ name: string; content: string }> {
    return this.req("GET", `/api/projects/${encodeURIComponent(projectId)}/doc/${encodeURIComponent(docName)}`);
  }

  // ── 协作 ──────────────────────────────────────────────────────

  members(teamId?: string): Promise<User[]> {
    const q = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
    return this.req<{ members: User[] }>("GET", `/api/members${q}`).then((r) => r.members);
  }

  invites(): Promise<InviteInfo[]> {
    return this.req<{ invites: InviteInfo[] }>("GET", "/api/invites").then((r) => r.invites);
  }

  removeInvite(id: string): Promise<void> {
    return this.req<void>("DELETE", `/api/invites/${encodeURIComponent(id)}`);
  }

  /** 2026-10-30 自节点 · owner 给一张未认领邀请生成注册链接（7 天）。明文链接只在这一次回执里；再调一次换新、旧链接作废。 */
  inviteLink(inviteId: string): Promise<{ url: string; expiresAt: number }> {
    return this.req<{ url: string; expiresAt: number }>("POST", `/api/invites/${encodeURIComponent(inviteId)}/link`, {});
  }

  // ── git 改动视图 ──────────────────────────────────────────────

  /** B27 · git view 读请求的**单飞合并**（key = 完整 URL 路径含查询串 = project+worktree+sub）。
   *  web ChangesPanel 与 iOS ChangesList 各有「挂载/切项目」+「AI busy→idle」两个 effect，
   *  同拍齐发时此前会打出两条相同 HTTP（bugfind AUDIT @ de6a6155 的 17 组同秒成对）——
   *  在飞行中的同 key 请求复用同一个 promise，服务端只见一条。
   *  **单飞不是缓存**：settle 即出表（成功失败都清），顺序二连照发两条。
   *  刻意不是 async 函数：async 会把返回值再包一层，「并发两调用拿到同一 promise」的身份
   *  等式在外部就不成立了（与 git-view.ts 服务端合并同一条理由）。 */
  private gitReadInFlight = new Map<string, Promise<unknown>>();
  private gitRead<T>(path: string): Promise<T> {
    const running = this.gitReadInFlight.get(path);
    if (running) return running as Promise<T>;
    const p = this.req<T>("GET", path).finally(() => {
      this.gitReadInFlight.delete(path);
    });
    this.gitReadInFlight.set(path, p);
    return p;
  }

  gitStatus(projectId: string, worktree?: string): Promise<GitStatusView> {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : "";
    return this.gitRead<GitStatusView>(`/api/projects/${encodeURIComponent(projectId)}/git/status${q}`);
  }

  gitDiff(projectId: string, file: string, worktree?: string): Promise<{ diff: string }> {
    const p = new URLSearchParams({ file });
    if (worktree) p.set("worktree", worktree);
    return this.gitRead<{ diff: string }>(`/api/projects/${encodeURIComponent(projectId)}/git/diff?${p.toString()}`);
  }

  gitLog(projectId: string, worktree?: string, ref?: string): Promise<GitCommitInfo[]> {
    const p = new URLSearchParams();
    if (worktree) p.set("worktree", worktree);
    if (ref) p.set("ref", ref);
    const q = p.toString() ? `?${p.toString()}` : "";
    return this.gitRead<{ commits: GitCommitInfo[] }>(`/api/projects/${encodeURIComponent(projectId)}/git/log${q}`).then((r) => r.commits);
  }

  // ── 项目级会话设置 ────────────────────────────────────────────

  getProjectSettings(projectId: string): Promise<ProjectSettings> {
    return this.req<ProjectSettings>("GET", `/api/projects/${encodeURIComponent(projectId)}/settings`);
  }

  /** 项目设置里的会话上下文行（2026-09-29）：给不是活跃房的项目开设置时按需拉一次，见 `useProjectContext`。 */
  getProjectContext(projectId: string): Promise<ProjectContextView> {
    return this.req<ProjectContextView>("GET", `/api/projects/${encodeURIComponent(projectId)}/context`);
  }

  setProjectSettings(
    projectId: string,
    model: string | null,
    effort: string | null,
    chatModel: string | null,
    designModel: string | null,
    extra: Partial<Omit<ProjectModelSettings, "model" | "effort" | "chatModel" | "designModel">> = {},
  ): Promise<ProjectModelSettings> {
    return this.req("PATCH", `/api/projects/${encodeURIComponent(projectId)}/settings`, { model, effort, chatModel, designModel, ...extra });
  }

  gitBranches(projectId: string, worktree?: string): Promise<GitBranches> {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : "";
    return this.gitRead<GitBranches>(`/api/projects/${encodeURIComponent(projectId)}/git/branches${q}`);
  }

  /** 真正切换仓库分支（owner；影响整个项目工作目录） */
  gitCheckout(projectId: string, branch: string): Promise<{ ok: boolean; current: string; message?: string }> {
    return this.req("POST", `/api/projects/${encodeURIComponent(projectId)}/git/checkout`, { branch });
  }

  gitShow(projectId: string, hash: string, worktree?: string): Promise<{ diff: string }> {
    const p = new URLSearchParams({ hash });
    if (worktree) p.set("worktree", worktree);
    return this.gitRead<{ diff: string }>(`/api/projects/${encodeURIComponent(projectId)}/git/show?${p.toString()}`);
  }

  /** 追加 .gitignore 规则（Diff 面板：单文件或目录整体 ignore） */
  gitIgnore(projectId: string, scope: string, kind: "file" | "dir", worktree?: string): Promise<{ ok: boolean }> {
    return this.req("POST", `/api/projects/${encodeURIComponent(projectId)}/git/ignore`, { scope, kind, worktree });
  }

  /** 放弃单个文件的未提交改动（owner；不可撤销） */
  gitDiscard(projectId: string, file: string, worktree?: string): Promise<{ ok: boolean }> {
    return this.req("POST", `/api/projects/${encodeURIComponent(projectId)}/git/discard`, { file, worktree });
  }

  /** 放弃全部未提交改动（owner；不可撤销） */
  gitDiscardAll(projectId: string, worktree?: string): Promise<{ ok: boolean }> {
    return this.req("POST", `/api/projects/${encodeURIComponent(projectId)}/git/discard-all`, { worktree });
  }

  /** Diff 面板 Review 按钮：派发一轮引擎评审（引擎忙 → 409 engine_busy） */
  startReview(projectId: string, worktree?: string): Promise<{ queued: boolean }> {
    // worktree 透传：按钮按所选 worktree 判定可用，review 必须读同一棵树（读区一致）
    return this.req("POST", `/api/projects/${encodeURIComponent(projectId)}/review`, worktree ? { worktree } : {});
  }

  revokeInvite(id: string): Promise<void> {
    return this.req<void>("DELETE", `/api/invites/${encodeURIComponent(id)}`);
  }

  // ── Teams ─────────────────────────────────────────────────────

  teams(): Promise<TeamDetail[]> {
    return this.req<{ teams: TeamDetail[] }>("GET", "/api/teams").then((r) => r.teams);
  }

  /** 2026-09-13 · 团队详情 + 席位数（管理面板用它画「3/3」并灭邀请钮）；老服务端没有 `seats` ⇒ null（不设上限）。 */
  teamsWithSeats(): Promise<{ teams: TeamDetail[]; seats: TeamSeats | null }> {
    return this.req<{ teams: TeamDetail[]; seats?: TeamSeats }>("GET", "/api/teams").then((r) => ({ teams: r.teams, seats: r.seats && typeof r.seats.used === "number" ? r.seats : null }));
  }

  // ── T165 · Library 三档策略面板 ──────────────────────────────────────────
  /** 租户面列表（不含 hidden）。 */
  libraryEntries(kind: LibraryKindParam): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("GET", `/api/library/${kind}`).then((r) => r.entries);
  }

  /** 租户面列表 + 当前用户能不能改（勾选 / 新建自定义只给 owner 与 Admin 团队）。
   *  老服务端不带 `canManage` ⇒ 按从前的口径当作可改，真正的闸始终在服务端。 */
  libraryView(kind: LibraryKindParam): Promise<{ entries: LibraryEntryView[]; canManage: boolean }> {
    return this.req<{ entries: LibraryEntryView[]; canManage?: boolean }>("GET", `/api/library/${kind}`).then((r) => ({ entries: r.entries, canManage: r.canManage !== false }));
  }

  /** 租户勾选（必须档由服务端拒关闭 —— 这里不做前置判断，错误原样抛给面板提示）。 */
  setLibraryEnabled(kind: LibraryKindParam, slug: string, enabled: boolean): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("PATCH", `/api/library/${kind}/entries/${encodeURIComponent(slug)}`, { enabled }).then((r) => r.entries);
  }

  /** 创建自定义条目（skill: 正文或 GitHub url；mcp: command/args/env）。 */
  createLibraryCustom(
    kind: LibraryKindParam,
    payload: { slug: string; name?: string; description?: string; workflow?: string; url?: string; command?: string; args?: string[]; env?: Record<string, string> },
  ): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("POST", `/api/library/${kind}/custom`, payload).then((r) => r.entries);
  }

  /** 一条条目的详情（点行打开的编辑面预填；owner / Admin 闸）。MCP 的 env 只回键名。 */
  libraryEntryDetail(kind: LibraryKindParam, slug: string): Promise<LibraryEntryDetail> {
    return this.req<{ detail: LibraryEntryDetail }>("GET", `/api/library/${kind}/entries/${encodeURIComponent(slug)}`).then((r) => r.detail);
  }

  /** 改自定义条目（slug 不改；内置条目服务端拒）。MCP：`keepEnv` 里的键沿用原值，`env` 里的键用新值。 */
  updateLibraryCustom(
    kind: LibraryKindParam,
    slug: string,
    payload: { name?: string; description?: string; workflow?: string; command?: string; args?: string[]; env?: Record<string, string>; keepEnv?: string[] },
  ): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("PUT", `/api/library/${kind}/custom/${encodeURIComponent(slug)}`, payload).then((r) => r.entries);
  }

  /** 删自定义条目（内置条目服务端拒）。 */
  deleteLibraryCustom(kind: LibraryKindParam, slug: string): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("DELETE", `/api/library/${kind}/custom/${encodeURIComponent(slug)}`).then((r) => r.entries);
  }

  /** 主管理员全目录（含 hidden）—— 服务端 owner 闸，非 owner 403。 */
  libraryAdminEntries(kind: LibraryKindParam): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("GET", `/api/library/admin/${kind}`).then((r) => r.entries);
  }

  /** 主管理员档位调整（required / allowed / hidden）。 */
  setLibraryTier(kind: LibraryKindParam, slug: string, tier: LibraryTier): Promise<LibraryEntryView[]> {
    return this.req<{ entries: LibraryEntryView[] }>("PATCH", `/api/library/admin/${kind}/${encodeURIComponent(slug)}`, { tier }).then((r) => r.entries);
  }

  // ── T166 · Folder 子 tab（公司知识库）——写路由的响应就是新树，直接回灌 ────────
  libraryFolderTree(): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("GET", "/api/library/folder/tree");
  }

  libraryFolderUpload(dir: string, name: string, data: UploadBody, mime: string, onProgress?: UploadProgress, signal?: AbortSignal): Promise<LibraryTreeView> {
    const base = `/api/library/folder/upload`;
    // 八调 · 进度回调要 upload.onprogress、取消要 xhr.abort() —— fetch 都给不了，走 XHR（uploadBody）；
    // 2026-09-08 · 大文件切片（Cloudflare 100MB 请求体上限），与项目附件同一套 begin / part / finish
    if (byteLengthOf(data) > UPLOAD_CHUNK_THRESHOLD_BYTES) return this.chunkedUpload<LibraryTreeView>(base, new URLSearchParams({ dir, name }), data, mime, onProgress, signal);
    const q = new URLSearchParams({ dir, name }).toString();
    return this.uploadBody<LibraryTreeView>(`${base}?${q}`, data, mime, onProgress, signal);
  }

  /** 化繁为简 七调 · Library 文件预览/编辑的内容取回。服务端恒回 octet-stream（读出口
   *  不做 inline 判定，展示语义全在客户端按扩展名走），text 版沿用 2MB 预览上限。 */
  libraryFolderFileUrl(path: string): string {
    return `${this.baseUrl}/api/library/folder/file?path=${encodeURIComponent(path)}`;
  }

  libraryFolderFileText(path: string): Promise<string> {
    return this.fetchText(this.libraryFolderFileUrl(path));
  }

  /** 二进制取回（图片渲染用 blob URL）。上限 25MB——比文本宽，图片本来就大。 */
  libraryFolderFileBytes(path: string): Promise<ArrayBuffer> {
    return this.filePreviewBytes(this.libraryFolderFileUrl(path));
  }

  private async filePreviewBytes(url: string): Promise<ArrayBuffer> {
    let res: Response;
    try {
      res = await fetch(url, { headers: this.authHeaders() });
    } catch (err) {
      throw new ApiError(0, "network", err instanceof Error ? err.message : sharedText("shared.networkFailed"));
    }
    if (!res.ok) throw new ApiError(res.status, String(res.status), sharedText("shared.requestFailed", { status: res.status }));
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > 25 * 1024 * 1024) throw new ApiError(413, "too_large", "File is too large to preview");
    return res.arrayBuffer();
  }

  libraryFolderMkdir(path: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("POST", "/api/library/folder/mkdir", { path });
  }

  libraryFolderRename(from: string, to: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("POST", "/api/library/folder/rename", { from, to });
  }

  libraryFolderDelete(path: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("POST", "/api/library/folder/delete", { path });
  }

  // ── 2026-09-17 · 共享域（Shared Domains）——列表按读者可见性；建 / 改 / 退役 owner 闸（403）；
  //    业务失败 200 + `{ ok:false, code?, message? }`（businessResult 纪律，不走 5xx）。
  //    folder 子路由与 /api/library/folder/* 同形（写路由响应即新树），看不见的域一律 404 not_found。 ──
  listDomains(): Promise<{ domains: DomainInfo[] }> {
    return this.req<{ domains: DomainInfo[] }>("GET", "/api/domains");
  }

  createDomain(input: { name: string; projectIds: string[]; crossRead?: boolean }): Promise<{ ok: boolean; domain?: DomainInfo; code?: string; message?: string }> {
    return this.req<{ ok: boolean; domain?: DomainInfo; code?: string; message?: string }>("POST", "/api/domains", input);
  }

  updateDomain(id: string, patch: { name?: string; crossRead?: boolean; projectIds?: string[] }): Promise<{ ok: boolean; domain?: DomainInfo; message?: string }> {
    return this.req<{ ok: boolean; domain?: DomainInfo; message?: string }>("PATCH", `/api/domains/${encodeURIComponent(id)}`, patch);
  }

  /** 退役：服务端删记录 + 目录改名 `<id>.retired-<ts>`（永不 rm）。 */
  deleteDomain(id: string): Promise<{ ok: boolean }> {
    return this.req<{ ok: boolean }>("DELETE", `/api/domains/${encodeURIComponent(id)}`);
  }

  domainFolderTree(id: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("GET", `/api/domains/${encodeURIComponent(id)}/folder/tree`);
  }

  domainFolderFileUrl(id: string, path: string): string {
    return `${this.baseUrl}/api/domains/${encodeURIComponent(id)}/folder/file?path=${encodeURIComponent(path)}`;
  }

  domainFolderFileText(id: string, path: string): Promise<string> {
    return this.fetchText(this.domainFolderFileUrl(id, path));
  }

  domainFolderFileBytes(id: string, path: string): Promise<ArrayBuffer> {
    return this.filePreviewBytes(this.domainFolderFileUrl(id, path));
  }

  /** 与 libraryFolderUpload 同一套：超阈值切片（begin / part / finish 挂在 `/api/domains/<id>/folder/upload/*`），否则单发 XHR。 */
  domainFolderUpload(id: string, dir: string, name: string, data: UploadBody, mime: string, onProgress?: UploadProgress, signal?: AbortSignal): Promise<LibraryTreeView> {
    const base = `/api/domains/${encodeURIComponent(id)}/folder/upload`;
    if (byteLengthOf(data) > UPLOAD_CHUNK_THRESHOLD_BYTES) return this.chunkedUpload<LibraryTreeView>(base, new URLSearchParams({ dir, name }), data, mime, onProgress, signal);
    const q = new URLSearchParams({ dir, name }).toString();
    return this.uploadBody<LibraryTreeView>(`${base}?${q}`, data, mime, onProgress, signal);
  }

  domainFolderMkdir(id: string, path: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("POST", `/api/domains/${encodeURIComponent(id)}/folder/mkdir`, { path });
  }

  domainFolderRename(id: string, from: string, to: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("POST", `/api/domains/${encodeURIComponent(id)}/folder/rename`, { from, to });
  }

  domainFolderDelete(id: string, path: string): Promise<LibraryTreeView> {
    return this.req<LibraryTreeView>("POST", `/api/domains/${encodeURIComponent(id)}/folder/delete`, { path });
  }

  createTeam(name: string): Promise<Team> {
    return this.req<Team>("POST", "/api/teams", { name });
  }

  renameTeam(teamId: string, name: string): Promise<Team> {
    return this.req<Team>("PATCH", `/api/teams/${encodeURIComponent(teamId)}`, { name });
  }

  deleteTeam(teamId: string): Promise<void> {
    return this.req<void>("DELETE", `/api/teams/${encodeURIComponent(teamId)}`);
  }

  setTeamProjects(teamId: string, projectIds: string[]): Promise<void> {
    return this.req<void>("PUT", `/api/teams/${encodeURIComponent(teamId)}/projects`, { projectIds });
  }

  inviteToTeam(teamId: string, email: string): Promise<{ joined?: boolean; user?: User } & Partial<InviteInfo>> {
    return this.req("POST", `/api/teams/${encodeURIComponent(teamId)}/invites`, { email });
  }

  removeTeamMember(teamId: string, userId: string): Promise<void> {
    return this.req<void>("DELETE", `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`);
  }

  /**
   * 声纹注册（T39/T40）—— **一次请求把音频交上去就完事**，不走"先 upload 再发一帧"那两步。
   *
   * 项目附件那条链之所以是两步，是因为一条聊天消息可以带多个附件、还要能先传后发。
   * 声纹只有一段几秒的音频、且注册成功与否当场就知道；拆成两步反而多出一个"传上去了
   * 但没建成"的中间态 —— 那正是之前必须专门写代码去收原始上传的原因。
   *
   * **没有昵称参数**：声纹是成员属性，显示名就取那个成员的名字（服务端自己查，
   * 客户端报了也不作数）。`durationMs` 同理由服务端 ffprobe 实测。
   * **同一个成员再录一次 = 替换**（服务端删旧行 + 删盘上音频）。
   */
  enrollVoicePrint(teamId: string, userId: string, data: Blob | ArrayBuffer | Uint8Array, mime: string): Promise<VoicePrint> {
    const q = new URLSearchParams({ userId });
    return this.req<VoicePrint>("POST", `/api/teams/${encodeURIComponent(teamId)}/voiceprints?${q}`, undefined, {
      data,
      mime,
    });
  }

  deleteVoicePrint(teamId: string, id: string): Promise<void> {
    return this.req<void>("DELETE", `/api/teams/${encodeURIComponent(teamId)}/voiceprints/${encodeURIComponent(id)}`);
  }

  // ── Teams 参会 ·「我的声音」（只有登录的本人：录、听、删都是自己的）──
  meetBotMyVoice(): Promise<MeetBotMyVoiceView> {
    return this.req<MeetBotMyVoiceView>("GET", MEETBOT_MY_VOICE_PATH);
  }

  /** 交一段朗读样本并训练。训练要十几秒，这一发等它完。再交一次 = 重录（新的盖掉旧的）。 */
  trainMeetBotMyVoice(lang: MeetBotVoiceLang, data: Blob | ArrayBuffer | Uint8Array, mime: string): Promise<MeetBotMyVoiceView> {
    return this.req<MeetBotMyVoiceView>("POST", `${MEETBOT_MY_VOICE_PATH}?${new URLSearchParams({ lang })}`, undefined, { data, mime });
  }

  deleteMeetBotMyVoice(): Promise<MeetBotMyVoiceView> {
    return this.req<MeetBotMyVoiceView>("DELETE", MEETBOT_MY_VOICE_PATH);
  }

  /** 用我的声音合成的那段试听（wav）。要带登录票，所以不能直接当 <audio> 的地址。 */
  meetBotMyVoiceSample(): Promise<ArrayBuffer> {
    return this.filePreviewBytes(`${this.baseUrl}${MEETBOT_MY_VOICE_SAMPLE_PATH}`);
  }

  projectCodeTree(projectId: string): Promise<LibraryTreeView> {
    return this.req("GET", `/api/projects/${encodeURIComponent(projectId)}/code/tree`);
  }

  projectFileBytes(projectId: string, path: string): Promise<ArrayBuffer> {
    return this.filePreviewBytes(this.projectFileUrl(projectId, path));
  }

  /** Code 浏览、历史工作树文件卡、聊天正文里的项目文件链接共用的项目只读出口（读当前工作树）。 */
  projectFileText(projectId: string, path: string): Promise<string> {
    return this.fetchText(this.projectFileUrl(projectId, path));
  }

  projectFileUrl(projectId: string, path: string): string {
    return `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(path)}`;
  }

  /** 入站与 AI 出站附件（uploads 区）的文本取回 —— 移动端 App 内预览文本附件。 */
  attachmentText(projectId: string, ref: Pick<AttachmentRef, "id" | "path">): Promise<string> {
    return this.fetchText(this.attachmentUrl(projectId, ref));
  }

  /** 聊天附件取回 URL（iOS 带 authHeaders 先取回到本地再显示，见 mobile `authedImage.tsx`）；拼法只在 `attachmentHref`。 */
  attachmentUrl(projectId: string, ref: Pick<AttachmentRef, "id" | "path">): string {
    return `${this.baseUrl}${attachmentHref(projectId, ref) ?? ""}`;
  }

  /** 带登录态的请求头（iOS 的图片 / 文件取回到本地等不走 req() 的取数路径用）。 */
  authHeaders(): Record<string, string> {
    return {
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      // 这条路（iOS 取回附件 / 图片）同样要过子域那道闸 —— 漏了它图片就全 401
      ...(this.relaySession ? { [RELAY_SESSION_HEADER]: this.relaySession } : {}),
    };
  }

  private async fetchText(fullUrl: string): Promise<string> {
    let res: Response;
    try {
      res = await fetch(fullUrl, { headers: this.authHeaders() });
    } catch (err) {
      throw new ApiError(0, "network", err instanceof Error ? err.message : sharedText("shared.networkFailed"));
    }
    if (!res.ok) throw new ApiError(res.status, String(res.status), sharedText("shared.requestFailed", { status: res.status }));
    // 文本预览兜底上限：调用方的 size 门可能被缺失/陈旧的元数据绕过，
    // 正文整段进内存前先看响应大小（两端点都会带 content-length）
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > TEXT_FETCH_CAP_BYTES) {
      throw new ApiError(413, "too_large", "File is too large to preview");
    }
    return res.text();
  }

  // ── 设备预览（iOS 模拟器） ────────────────────────────────────

  startDevicePreview(projectId: string): Promise<DeviceSessionInfo> {
    return this.req<DeviceSessionInfo>("POST", `/api/projects/${encodeURIComponent(projectId)}/device-preview/start`);
  }

  stopDevicePreview(projectId: string): Promise<void> {
    return this.req<void>("POST", `/api/projects/${encodeURIComponent(projectId)}/device-preview/stop`);
  }

  /** 重置模拟器（停会话 + 抹掉克隆，出厂态） */
  resetDevicePreview(projectId: string): Promise<void> {
    return this.req<void>("POST", `/api/projects/${encodeURIComponent(projectId)}/device-preview/reset`);
  }

  /** 项目预览能力（有没有 web / iOS 应用；fs 实时检测） */
  getPreviewCaps(projectId: string): Promise<PreviewCaps> {
    return this.req<PreviewCaps>("GET", `/api/projects/${encodeURIComponent(projectId)}/preview-caps`);
  }

  /** 键入 / 硬件键 / 旋转（触摸手势走 WS 通道，不经 REST） */
  sendDeviceInput(projectId: string, kind: "type" | "button" | "rotate", value: string): Promise<void> {
    return this.req<void>("POST", `/api/projects/${encodeURIComponent(projectId)}/device-preview/input`, { kind, value });
  }

  /** 设备预览资源基址（`stream.mjpeg` / `ws` / `ax` 挂其下；mobile WebView 首帧自行拼 ?token=） */
  devicePreviewUrl(projectId: string): string {
    return `${this.baseUrl}/preview/device/${encodeURIComponent(projectId)}/`;
  }

  // ── 远程协助（research/remote-assist-plan-2026-10-12.md §4.1 / §6）：成员看主机表；配对码 / 撤销 / 日志 / 产物 / 信号 / 截屏只给 owner ──

  /** 这个房间的主机表（在线 / 作业状态）。项目里成员都能看；成员的 iPhone 插件房间（`iphone:<userId>`）只有他本人能看。
   *  `enabled`：这台 Studio 有没有远程协助；`limit`：这个房间最多几台（项目 6，iPhone 插件房间 1）。老服务端不带这两格。 */
  getRemoteHosts(projectId: string): Promise<{ hosts: RemoteHostInfo[]; enabled?: boolean; limit?: number }> {
    return this.req<{ hosts: RemoteHostInfo[]; enabled?: boolean; limit?: number }>("GET", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/hosts`);
  }

  /**
   * 成员与 owner · 「Create」（Ethan 2026-10-13 组员也能创建）：建一台待接入主机（占名额，回 `hostId`）并签一枚绑在它身上的配对码（一次性、1 h），回两步安装命令与下载地址；
   * `label` = 备注名（项目内重名 ⇒ 409 `label_taken`），`os` / `arch` = 选的系统。带 `hostId` ⇒ 给那台待接入主机换一枚新码（旧码作废；已接入 ⇒ 409 `host_paired`）。
   */
  issueRemotePairCode(projectId: string, opts: { label?: string; os?: "windows" | "linux" | "darwin"; arch?: "amd64" | "arm64"; hostId?: string } = {}): Promise<RemotePairIssue> {
    const body: Record<string, string> = {};
    for (const k of ["label", "os", "arch", "hostId"] as const) if (opts[k]) body[k] = opts[k]!;
    return this.req<RemotePairIssue>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/code`, body);
  }

  /** owner · 改一台主机的备注名（空串 = 清掉）；项目内重名 ⇒ 409 `label_taken`。 */
  renameRemoteHost(projectId: string, hostId: string, label: string): Promise<{ ok: true; host: RemoteHostInfo }> {
    return this.req<{ ok: true; host: RemoteHostInfo }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/label`, { hostId, label });
  }

  /** owner · 删除一台主机：已接入的当场断 WS、下一发 401（主机收 bye 删本地 token）；待接入的连同它的配对码一起删。回删除后的主机表。 */
  revokeRemoteHost(projectId: string, hostId: string): Promise<{ ok: true; hosts: RemoteHostInfo[] }> {
    return this.req<{ ok: true; hosts: RemoteHostInfo[] }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/revoke`, { hostId });
  }

  /** owner · 收回一台主机的「Trust this machine」：这台机器下次开机又要项目批准。回改过的那台。 */
  untrustRemoteHost(projectId: string, hostId: string): Promise<{ ok: true; host: RemoteHostInfo }> {
    return this.req<{ ok: true; host: RemoteHostInfo }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/untrust`, { hostId });
  }

  /** owner · 被「Permanently deny」的机器表。 */
  getRemoteBlocked(projectId: string): Promise<{ machines: RemoteBlockedMachine[] }> {
    return this.req<{ machines: RemoteBlockedMachine[] }>("GET", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/blocked`);
  }

  /** owner · 解封一台被永久拒绝的机器（按指纹）：它可以再拿新码配对。回解封后的表。 */
  unblockRemoteMachine(projectId: string, fingerprint: string): Promise<{ ok: true; machines: RemoteBlockedMachine[] }> {
    return this.req<{ ok: true; machines: RemoteBlockedMachine[] }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/unblock`, { fingerprint });
  }

  /**
   * 本人 · iPhone 插件房间里那台重新接入、在等决定的主机：`allow` 放行到它下次重启、`trust` 放行并且以后重启不再问、`deny` 这次拒绝、
   * `block` 删掉这条连接并永久拒绝这台机器。`key` 是主机表那一行 `approval.key`（这次请求的标识）：请求已经换了或已经没有 ⇒ 409 `approval_changed`，
   * 调用方重读主机表。回作答之后的主机表（与 `getRemoteHosts` 同形）。只有 iPhone 插件房间有：项目的房间 404 `no_such_route`，别人的插件房间 404 `no_project`。
   */
  remoteApproval(projectId: string, body: { hostId: string; key: string; decision: RemoteApprovalDecision }): Promise<{ hosts: RemoteHostInfo[]; enabled?: boolean; limit?: number }> {
    return this.req<{ hosts: RemoteHostInfo[]; enabled?: boolean; limit?: number }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/approval`, body);
  }

  /**
   * 本人 · iPhone 插件：在插件房间的主机上检查手机（`check`），或先绑定（`setup`）/ 释放（`release`）再检查。
   * 跑一条作业（check 至多 45 s，setup / release 至多 120 s），回 `iphone.py check --json` 的结果；主机不在线 ⇒ `missing: host_offline`，不跑作业。
   * 只有 iPhone 插件房间有（`iphone:<userId>`）：项目的房间 404 `no_such_route`，别人的插件房间 404 `no_project`。
   */
  remotePhoneOp(projectId: string, body: { hostId: string; op: RemotePhoneOp }): Promise<{ result: RemotePhoneCheck }> {
    return this.req<{ result: RemotePhoneCheck }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/phone`, body);
  }

  /** owner · 一条作业的输出切片（从 `out` / `err` 偏移起，各至多 256 KiB）；跑着的每 2 s 追加拉。 */
  remoteJobLog(projectId: string, jobId: string, from: { out: number; err: number }): Promise<RemoteJobLog> {
    return this.req<RemoteJobLog>("GET", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/jobs/${encodeURIComponent(jobId)}/log?out=${from.out}&err=${from.err}`);
  }

  /** owner · term / kill 一条作业（term 后 5 s 没退由主机程序自己 kill）。`pending` ⇒ 主机这会儿不在线，重连之后补发。 */
  signalRemoteJob(projectId: string, jobId: string, kind: "term" | "kill"): Promise<{ job: RemoteJobInfo; pending: boolean }> {
    return this.req<{ job: RemoteJobInfo; pending: boolean }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/jobs/${encodeURIComponent(jobId)}/signal`, { kind });
  }

  /** 项目成员 · 一台主机的急停（主机页签 / All 卡片）：停这台上没结束的远程任务，AI 这一轮照跑。`jobs` = 停了几个，
   *  `pending` = 其中主机离线、重连后才停的。之后 10 s 内对这台的新任务会被拒（409 `emergency_stop`），过后照常；别的主机不受影响。 */
  emergencyStop(projectId: string, hostId: string): Promise<{ jobs: number; pending: number }> {
    return this.req<{ jobs: number; pending: number }>("POST", `/api/projects/${encodeURIComponent(projectId)}/emergency-stop`, { hostId });
  }

  /** owner · 让一台主机截全屏；结果是作业的 PNG 产物。 */
  remoteScreenshot(projectId: string, hostId: string): Promise<{ job: RemoteJobInfo }> {
    return this.req<{ job: RemoteJobInfo }>("POST", `/api/projects/${encodeURIComponent(projectId)}/remote-assist/shot`, { hostId });
  }

  /** owner · 产物（图像内嵌预览 / 下载）的地址；用 fetchAuthed 取（带 Bearer）。 */
  remoteArtifactUrl(projectId: string, jobId: string, name: string): string {
    return `/api/projects/${encodeURIComponent(projectId)}/remote-assist/jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(name)}`;
  }

  // ── 托管 web 预览（每项目 dev server；端口/生命周期服务端管理） ──

  startWebPreview(projectId: string): Promise<WebSessionInfo> {
    return this.req<WebSessionInfo>("POST", `/api/projects/${encodeURIComponent(projectId)}/web-preview/start`);
  }

  stopWebPreview(projectId: string): Promise<void> {
    return this.req<void>("POST", `/api/projects/${encodeURIComponent(projectId)}/web-preview/stop`);
  }

  /** Reset access：换掉项目的预览凭证（旧链接 / 旧 cookie 当场失效；经典会话在跑就按新凭证重起）。回此刻的会话，没有 ⇒ null。 */
  rotateWebPreview(projectId: string): Promise<{ session: WebSessionInfo | null }> {
    return this.req<{ session: WebSessionInfo | null }>("POST", `/api/projects/${encodeURIComponent(projectId)}/web-preview/rotate`);
  }

  /** 托管 dev server 的代理基址。带 nonce = 能力路径（免 cookie，vite --base 与此一致，
   *  HMR WS 同前缀直通）；不带 = 裸路径等待页（cookie 鉴权，新标签场景）。 */
  webPreviewUrl(projectId: string, nonce?: string): string {
    const base = `${this.baseUrl}/preview/web/${encodeURIComponent(projectId)}/`;
    return nonce ? `${base}${nonce}/` : base;
  }

  // ── 设备推送（APNs；mobile 专用，web 不调用） ─────────────────

  /** 登记本机 APNs device token，供服务端定向推送。 */
  registerDevice(token: string, platform: "ios" = "ios"): Promise<void> {
    return this.req<void>("POST", "/api/devices", { token, platform });
  }

  /** 注销某个设备 token（登出 / 关闭推送时）。 */
  unregisterDevice(token: string): Promise<void> {
    return this.req<void>("DELETE", `/api/devices/${encodeURIComponent(token)}`);
  }

  /** 2026-10-30 自节点 · 推送登记票据：App 拿它直连中心 relay `POST <relayUrl>/push/v1/handles` 换句柄，再 `registerDevice(handle)`。
   *  节点没配推送 / 还没注册成功 ⇒ 503 `push_unavailable`。 */
  pushTicket(): Promise<{ ticket: string; relayUrl: string; nodeId: string }> {
    return this.req<{ ticket: string; relayUrl: string; nodeId: string }>("POST", "/api/push/ticket", {});
  }

  // ── 浏览器推送（Web Push；web 专用，与 APNs 同一路通知内容） ─────

  /** VAPID 公钥（pushManager.subscribe 的 applicationServerKey）。 */
  webPushKey(): Promise<{ key: string }> {
    return this.req<{ key: string }>("GET", "/api/web-push/key");
  }

  /** 登记本浏览器的 PushSubscription。 */
  webPushSubscribe(sub: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<void> {
    return this.req<void>("POST", "/api/web-push/subscribe", sub);
  }

  /** 本浏览器这条订阅登记上没有，以及本人在别的站点（Origin）还有没有订阅（迁域后的自动搬迁 / 提示用）。 */
  webPushStatus(endpoint: string | null): Promise<{ registered: boolean; otherSites: string[] }> {
    return this.req<{ registered: boolean; otherSites: string[] }>("POST", "/api/web-push/status", { endpoint: endpoint ?? "" });
  }

  /** 注销本浏览器订阅（关闭通知开关时）。 */
  webPushUnsubscribe(endpoint: string): Promise<void> {
    return this.req<void>("POST", "/api/web-push/unsubscribe", { endpoint });
  }

  // T126 的 webPushPrune 已退役（2026-08-25 四调）：站点级清理随订阅登记在服务端自动做；
  // /api/web-push/prune 路由本身保留（旧缓存 bundle 兼容）。
}
