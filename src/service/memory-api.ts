/**
 * T237 · 记忆服务的 JSON 面（与 Memory MCP 同一个 http server，`/mcp` 以外的路径）。
 *
 *   GET  /health                    无鉴权：只给进程存活（{ ok, service, ready:null, voice }）+ 栈健康聚合（`stacks: { down }` 计数），**不列租户/席位数、也不按租户 id 逐格列 stacks**（公网 memory.rsi.am/health 谁都能打，列全表或逐格列 = keys 就是全 Space 列表 = 让外人枚举所有 Space）；
 *                                   `tenants` / `seats`（平台全表）只进**主站通道**，`host`（T285 主机读数）同样只进主站通道 —— 租户通道两样都不给（跨租户信息泄漏，AUDIT 第 7 轮 A6-5）
 *   POST /tenant/seat-token         **已认证通道**才能铸令牌：租户 id 只来自通道，不来自请求体
 *   POST /seat/<op>                 `Authorization: Bearer <seatToken>`：recall | remember | forget | append | summary | clear | distill | stats | profile（op: get | append | replace | rewrite）
 *   POST /tenant/voice-token        **已认证通道**才能铸语音委托凭据（72 h，Studio 每天 0 点轮换）
 *   POST /voice/secret|usage|budget `Authorization: Bearer <voiceToken>`：换短期 client secret / 记账 / 查当日预算
 *   POST /voice/usage/reliable     同一鉴权；原子保存通话用量 + 幂等回执，再确认收到（旧平台 404，不会误扣）
 *   POST /voice/transcribe|meeting  `Authorization: Bearer <voiceToken>`：单人口述转写 / 会议 diarize 转写代理（2026-09-17，音频过路）
 *   POST /voice/speech             `Authorization: Bearer <voiceToken>`：Assistant 回复朗读的一段合成（`{ text ≤ 1000, voice, lang? }` → mp3 base64）
 *   POST /user/autoinput            `Authorization: Bearer <voiceToken>`：每用户 Auto-Input 预设列表 get / set（2026-09-17，跟人走）
 *
 * 通道两种（rubric R4）：
 *   - 主站本机秘密：`Authorization: Bearer <data/memory-service.secret>` ⇒ tenant=main（它就是平台）；
 *   - relay 租户通道：`x-genkiai-relay-secret: <MEMORY_RELAY_SECRET>` + `x-genkiai-tenant: <sub>`（relay 验过主机钥匙后**自己**加的头）⇒ tenant=sub。
 * 席位操作只认令牌 → 命名空间；租户令牌必须经 relay 通道且 tenant 一致，主站令牌不许经 relay 通道。
 * 请求体里的 tenant / seatId / ownerUserId / userId / sessionKey 一律**丢弃**（红线 b：哪怕通道凭据合法也不认）。
 *
 * 配额（memory-quota.ts）：键只取自上面这两样身份（通道 → 租户、席位令牌 → 命名空间）。超限统一回
 *   429 `{ ok:false, code:"memory_quota", error, quota:{ limit, scope, max, used, resetsAt } }`（每日上限带 `Retry-After`）——
 *   与服务故障（5xx）分开，客户端不该把它当成记忆服务不可达。`/seat/*` 每一个口都记一条每日计数。
 * 并发闸（memory-gate.ts）：`/seat/*` 在读请求体之前按租户 / 全服务拿位子，等不到回
 *   429 `{ ok:false, code:"memory_busy", error, busy:{ scope, max } }` + `Retry-After: 1`。
 * 通话签发的频率 / 并发上限（voice-budget.ts）同理回 429 `{ ok:false, code:"voice_rate_limit", error, rate:{ limit, max, used, resetsAt } }`。
 * AI 上游账户没钱（upstream-health.ts 的 `billing`）：`/seat/*` 回 424 `{ ok:false, code:"ai_upstream", category:"billing", error }`。
 *   服务是通的，重试没有用，客户端不该把它当成记忆服务不可达。主站通道的 `/health` 另带 `ai: { issues, ok }`。
 * 「服务是通的，背后的上游失败了」一律回 `UPSTREAM_FAILURE_STATUS`（424），不回 502：见那个常量。
 */
import type http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { MAIN_TENANT, sanitizeId, sanitizeTenant, type SeatNamespace, SeatRegistry } from "./seat-registry.js";
import { StackUnreachableError, TenantStores } from "./tenant-stores.js";
import { GraphUnavailableError } from "../storage/graph-db.js";
import { DistillRefusedError } from "../storage/distiller.js";
import {
  MemoryBusyError,
  SeatInputError,
  clampText,
  kickDistill,
  normalizeSeatMessages,
  seatAppend,
  seatClear,
  seatCounts,
  seatDistill,
  seatForget,
  seatFragmentCount,
  seatRecall,
  seatRemember,
  seatProfileEdit,
  seatProfileGet,
  SeatProfileConflictError,
  seatSummary,
} from "./seat-memory.js";
import { MemoryQuotaError, type MemoryQuota } from "./memory-quota.js";
import { MemoryGateError, type MemoryConcurrencyGate } from "./memory-gate.js";
import { l0LineBytes } from "../storage/session-buffer.js";
import { VoiceBudgetError, VoiceNoKeyError, VoiceUpstreamError, type MeetingKnownSpeaker, type VoicePlatform } from "./voice-api.js";
import { speechVoiceOk, VOLC_TTS_TEXT_MAX } from "./volcengine-tts.js";
import { normalizeAutoInputItems, type UserPrefsStore } from "./user-prefs.js";
import { DictationReplayError } from "./dictation-replay.js";
import { MeetbotKeyError } from "./meetbot-keys.js";
import { voiceUserKey, type VoiceIdentity } from "./voice-registry.js";
import { VOICE_USAGE_KINDS, VoiceRateLimitError, VoiceUsageReplayError, type VoiceUsageKind } from "./voice-budget.js";
import { createLayerLogger } from "../shared/logger.js";
import { aiFailureOf, aiHealth, type AiIssueCategory } from "../intelligence/upstream-health.js";

const log = createLayerLogger("memory-api");

/** 424 `ai_upstream` 回执里给人看的那一句。不带上游原文：租户 Space 的 Aide 会把这句话念给用户，
 *  供应商账户的细节只进本机日志与主站通道的 `/health.ai`。 */
const AI_UPSTREAM_MESSAGE: Record<AiIssueCategory, string> = {
  billing: "The memory service is up, but its AI provider refuses requests because of a billing problem on the provider account. Retrying does not help; the platform operator must fix the account.",
};

/**
 * 「服务是通的，它背后的上游（火山、AI 供应商）失败了」的 HTTP 状态：`voice_upstream` / `ai_upstream` / `meetbot_upstream`。
 * 不用 502：`memory.rsi.am` 在 Cloudflare 后面，源站回 502 / 504 时边缘换成它自己的 HTML 错误页，
 * 回执里的 `code` 与原话都到不了 Studio（11-26 朗读四次 502，母舰只拿到兜底的 `voice_platform`）。4xx 边缘原样转发。
 * 旧 Studio 把不认识的状态当 502、`code` 照读，所以平台先上也兼容。
 */
export const UPSTREAM_FAILURE_STATUS = 424;

export const RELAY_SECRET_HEADER = "x-genkiai-relay-secret";
export const RELAY_TENANT_HEADER = "x-genkiai-tenant";
/** A5b-1 · relay 核过请求体 `userEmail` 才加的背书头（同 client/relay/src/protocol.ts 的 MEMORY_VERIFIED_EMAIL_HEADER）。 */
export const RELAY_VERIFIED_EMAIL_HEADER = "x-genkiai-verified-email";
/** 请求体里出现也一律不看的身份字段（R1：模型 / 调用方塞了别的身份 ⇒ 结果仍只来自令牌绑定的命名空间）。 */
export const IGNORED_IDENTITY_FIELDS = ["tenant", "tenantId", "seatId", "staffId", "ownerUserId", "userId", "user_id", "user_ids", "sessionKey", "session_key", "namespace"] as const;
export const SEAT_OPS = ["recall", "remember", "forget", "append", "summary", "clear", "distill", "stats", "revoke", "profile"] as const;
export type SeatOp = (typeof SEAT_OPS)[number];

const MAX_BODY = 1024 * 1024;
/** `/voice/transcribe` 的体上限：口述音频是 base64 交上来的（原始上限见 `TRANSCRIBE_MAX_AUDIO_BYTES`），
 *  base64 膨胀 4/3 再留一点 JSON 外壳的余量。别把 `MAX_BODY` 整体放大 —— 记忆那些路没有理由收 MB 级的体。 */
const MAX_AUDIO_BODY = 12 * 1024 * 1024;
/** `/voice/meeting` 的体上限：一段 ≤ 5 分钟的会议切片（~24 kbps ⇒ < 1 MB）或一小片探测音频 + ≤4 个声纹 data URL；20 MB 只是防呆。 */
const MAX_MEETING_BODY = 20 * 1024 * 1024;

export interface MemoryApiDeps {
  stores: TenantStores;
  registry: SeatRegistry;
  localSecret: string;
  relaySecret: string | null;
  l0ThresholdLines: number;
  /** 2026-09-08 · 平台语音签发（`/tenant/voice-token` + `/voice/*`）。null = 本平台不提供语音面。 */
  voice?: VoicePlatform | null;
  /** 2026-09-17 · 每用户偏好（`/user/autoinput`）。null = 本平台不提供（Studio 回落本机 kv）。 */
  userPrefs?: UserPrefsStore | null;
  /** 席位记忆的按租户配额。null = 不设配额（只有进程内直接拼装 API 的冒烟会这样）。 */
  quota?: MemoryQuota | null;
  /** `/seat/*` 的并发闸。null = 不设（同上）。 */
  gate?: MemoryConcurrencyGate | null;
}

/** `/health.stacks` 的两种视图（AUDIT fc8e2da8 #1 / 补漏 #1；无凭据聚合补漏 第 7 轮 A6-5 / review #20 F5）：
 *  · 带凭据：主站通道见全部、租户通道只见自己那一格，带 detail / pingMs；**503 体也带**（否则母舰 watcher 见 status 在场就不算传输失败、
 *    stacks 空又无 down 条目 ⇒ 主站的栈挂了一声不吭）；
 *  · 无凭据（公网 `https://memory.rsi.am/health` 谁都能打）：**只给 down 计数的聚合**，不按租户 id 逐格列 ——
 *    逐格的 keys 就是 sub = 全 Space 列表，公网列出来 = 让外人枚举所有 Space（与 tenants/seats 同一道 A6-5 闸）；detail 带文件路径更不上公网。 */
type StacksView = ReturnType<TenantStores["liveness"]>;
function scopedStacks(all: StacksView, tenant: string): StacksView {
  return tenant === MAIN_TENANT ? all : Object.fromEntries(Object.entries(all).filter(([t]) => t === tenant));
}
/** 无凭据视图的栈健康：只汇总有多少格 down（整体健康位），绝不带租户 id / 总数 / detail（A6-5 · review #20 F5）。 */
function aggregateStacks(all: StacksView): { down: number } {
  return { down: Object.values(all).filter((l) => l.state === "down").length };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function header(req: http.IncomingMessage, name: string): string | null {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0] ?? null;
  return typeof v === "string" ? v : null;
}

function bearer(req: http.IncomingMessage): string | null {
  const m = (header(req, "authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return m ? m[1]! : null;
}

/**
 * 超限之后还肯白读（丢弃、不攒）多少字节。把体读完再回 413，客户端才稳定收得到这条回应 ——
 * 读到一半就回并断开，连接上还在路上的体会让 fetch 类客户端大多只看到断连（EPIPE / ECONNRESET）而不是 413。
 * 比这还大的不奉陪：中途停读（连接随之断开）。
 */
const BODY_DRAIN_MAX = 16 * 1024 * 1024;

async function readJson(req: http.IncomingMessage, maxBytes: number = MAX_BODY): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      if (size > maxBytes + BODY_DRAIN_MAX) throw new HttpError(413, "body too large");
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk as Buffer);
  }
  if (size > maxBytes) throw new HttpError(413, "body too large");
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers }).end(JSON.stringify(body));
}

export class MemoryApi {
  constructor(private readonly deps: MemoryApiDeps) {}

  /** `/mcp` 的准入：本机秘密（主站回环客户端）。控制器时代的敞开口径退役 —— 端口一旦经隧道暴露给 relay，无鉴权的 /mcp 就是洞。 */
  mcpGate(req: http.IncomingMessage): boolean {
    const b = bearer(req);
    return !!b && safeEqual(b, this.deps.localSecret);
  }

  /**
   * 通道鉴权 → 租户。relay 头存在就必须整套合法（秘密对、租户形状对、不是 main）；否则只认本机秘密 ⇒ main。
   * 本机秘密 + `x-genkiai-tenant` 头 ⇒ 头被忽略（tenant 仍是 main）：租户 id 只能由 relay 通道决定。
   */
  private channelTenant(req: http.IncomingMessage): { tenant: string; via: "local" | "relay" } {
    const relayHeader = header(req, RELAY_SECRET_HEADER);
    if (relayHeader !== null) {
      if (!this.deps.relaySecret || !safeEqual(relayHeader, this.deps.relaySecret)) throw new HttpError(403, "relay secret rejected");
      let tenant: string;
      try {
        tenant = sanitizeTenant(header(req, RELAY_TENANT_HEADER) ?? "");
      } catch {
        throw new HttpError(400, "relay channel must name a tenant");
      }
      if (tenant === MAIN_TENANT) throw new HttpError(403, "main is not a relay tenant");
      return { tenant, via: "relay" };
    }
    const b = bearer(req);
    if (b && safeEqual(b, this.deps.localSecret)) return { tenant: MAIN_TENANT, via: "local" };
    throw new HttpError(401, "channel credential required");
  }

  /** 席位令牌 → 命名空间，并核对它到达的通道。 */
  private seatNamespace(req: http.IncomingMessage): SeatNamespace & { key: string } {
    const token = bearer(req);
    if (!token) throw new HttpError(401, "seat token required");
    const ns = this.deps.registry.resolve(token);
    if (!ns) throw new HttpError(401, "seat token unknown or revoked");
    const relayHeader = header(req, RELAY_SECRET_HEADER);
    if (ns.tenant === MAIN_TENANT) {
      if (relayHeader !== null) throw new HttpError(403, "main-site seat token cannot arrive over the relay channel");
      return ns;
    }
    if (relayHeader === null) throw new HttpError(403, "tenant seat token must arrive over the relay channel");
    if (!this.deps.relaySecret || !safeEqual(relayHeader, this.deps.relaySecret)) throw new HttpError(403, "relay secret rejected");
    let headerTenant = "";
    try {
      headerTenant = sanitizeTenant(header(req, RELAY_TENANT_HEADER) ?? "");
    } catch {
      throw new HttpError(400, "relay channel must name a tenant");
    }
    // 措辞是契约：Studio 的 `credentialRejected`（client/server/src/memory/client.ts）认 `belongs to another tenant` 这一句来重铸
    if (headerTenant !== ns.tenant) throw new HttpError(403, "seat token belongs to another tenant");
    return ns;
  }

  /**
   * 2026-09-08 · 语音委托凭据 → 身份，并核对它到达的通道（与 `seatNamespace` 同一条判据：主站凭据不许经 relay 通道、
   * 租户凭据必须经 relay 通道且租户一致）。凭据过期 / 未知 ⇒ 401，租户不符 ⇒ 403 `… belongs to another tenant`，Studio 两种都据此重铸。
   */
  private voiceIdentity(req: http.IncomingMessage): VoiceIdentity {
    const voice = this.deps.voice;
    if (!voice) throw new HttpError(404, "this platform has no voice service");
    const token = bearer(req);
    if (!token) throw new HttpError(401, "voice token required");
    const id = voice.resolveToken(token);
    if (!id) throw new HttpError(401, "voice token unknown or expired");
    const relayHeader = header(req, RELAY_SECRET_HEADER);
    if (id.tenant === MAIN_TENANT) {
      if (relayHeader !== null) throw new HttpError(403, "main-site voice token cannot arrive over the relay channel");
      return { tenant: id.tenant, userKey: id.userKey };
    }
    if (relayHeader === null) throw new HttpError(403, "tenant voice token must arrive over the relay channel");
    if (!this.deps.relaySecret || !safeEqual(relayHeader, this.deps.relaySecret)) throw new HttpError(403, "relay secret rejected");
    let headerTenant = "";
    try {
      headerTenant = sanitizeTenant(header(req, RELAY_TENANT_HEADER) ?? "");
    } catch {
      throw new HttpError(400, "relay channel must name a tenant");
    }
    // 措辞是契约（同 `seatNamespace` 那一句）：Studio 据此重铸
    if (headerTenant !== id.tenant) throw new HttpError(403, "voice token belongs to another tenant");
    return { tenant: id.tenant, userKey: id.userKey };
  }

  private stripIdentity(body: Record<string, unknown>, ns: { key: string }): Record<string, unknown> {
    const out = { ...body };
    const seen: string[] = [];
    for (const f of IGNORED_IDENTITY_FIELDS) {
      if (f in out) {
        seen.push(f);
        delete out[f];
      }
    }
    if (seen.length) log.warn({ key: ns.key, fields: seen }, "identity fields in request body ignored (namespace is bound server-side)");
    return out;
  }

  /** 返回 true = 路径已认领（含错误响应）；false = 不是本 API 的路径。 */
  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const path = (req.url ?? "").split("?")[0] ?? "";
    let seatTenant: string | null = null;
    try {
      if (path === "/health" && req.method === "GET") {
        // 无凭据 = 进程存活（relay/运维探针）；带通道凭据 = **该租户的就绪**：栈立得起来**且图文件此刻读得出来**
        // （`stores.probe`：真实读；不通 ⇒ 503 `graph_unreachable` 并驱逐缓存栈，文件恢复后下一次探测自动重建）。
        // Studio 启动探针据此在 Aide 房里可见告警，而不是等第一次记忆操作才发现（review#1 F6）。
        // `stacks` = 各栈的存活位（后台巡检维护）：无凭据 / 主站通道给全部（母舰 Studio 据此推 owner 告警），租户通道只给自己那一格。
        const hasChannel = header(req, RELAY_SECRET_HEADER) !== null || bearer(req) !== null;
        if (!hasChannel) {
          // 无凭据 = 公网探针：只证进程活着 + 栈健康聚合（down 计数）。**不列 tenants / seats，也不按租户 id 逐格列 stacks** ——
          // 那些 keys 就是 sub = 全 Space 列表，逐格列出来和列 tenants/seats 一样让外人枚举所有 Space（A6-5 · review #20 F5）。
          send(res, 200, { ok: true, service: "genkiai-memory", ready: null, voice: !!this.deps.voice?.configured, stacks: aggregateStacks(this.deps.stores.liveness()) });
          return true;
        }
        const ch = this.channelTenant(req);
        const { pingMs } = await this.deps.stores.probe(ch.tenant);
        const stacks = scopedStacks(this.deps.stores.liveness(), ch.tenant);
        send(res, 200, {
          ok: true,
          service: "genkiai-memory",
          ready: true,
          tenant: ch.tenant,
          isolation: "file",
          graph: { ok: true, pingMs },
          via: ch.via,
          voice: !!this.deps.voice?.configured,
          // 平台全表（所有租户 id + 总席位数）只给主站通道；租户通道给了 = 跨租户枚举泄漏（A6-5）。
          // `ai`（上游故障台账）同样只给主站通道：供应商账户的状态是平台的事，租户不该看到。
          ...(ch.tenant === MAIN_TENANT ? { tenants: this.deps.stores.list(), seats: this.deps.registry.size(), ai: aiHealth() } : {}),
          stacks,
        });
        return true;
      }
      if (path === "/tenant/seat-token" && req.method === "POST") {
        const ch = this.channelTenant(req);
        const body = await readJson(req);
        let ns: SeatNamespace;
        try {
          ns = { tenant: ch.tenant, seatId: sanitizeId(body["seatId"], "seatId"), ownerUserId: sanitizeId(body["ownerUserId"], "ownerUserId") };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        // 栈先立（分库/目录）再铸令牌：铸完的令牌立刻可用
        await this.deps.stores.get(ns.tenant);
        // 新命名空间才占名额；已有的重铸不受限（否则到顶之后连坏掉的令牌都换不了）。查与铸之间不许有 await：
        // 查在立栈之前的话，同一租户几个并发的新命名空间会对着同一个计数一起通过
        if (this.deps.quota && !this.deps.registry.has(ns)) this.deps.quota.checkStock(ns.tenant, "tenant_namespaces", this.deps.registry.countByTenant(ns.tenant), 1);
        const minted = this.deps.registry.mint(ns);
        send(res, 200, { ok: true, token: minted.token, namespace: minted.key, tenant: ns.tenant, via: ch.via });
        return true;
      }
      // 2026-09-08 · 平台语音面：铸委托凭据（已认证通道）+ 签发短期 secret / 记账 / 查预算（凭据）。
      if (path === "/tenant/voice-token" && req.method === "POST") {
        const voice = this.deps.voice;
        if (!voice) throw new HttpError(404, "this platform has no voice service");
        const ch = this.channelTenant(req);
        const body = await readJson(req);
        // A5b-1 · 跨 Space 共用的 `mail:` 键只给**平台核过**的邮箱：本机秘密通道就是主站自己；relay 通道只认 relay 加的背书头
        // （只有 Space 主人）。租户主机自报、relay 没背书的邮箱（含该 Space 的非主人成员）只得到本租户内的键 ——
        // 否则拿到任一租户通道的人报 owner 的邮箱，就能耗光 owner 的语音预算、读写 owner 的 Auto-Input 预设。
        const claimed = typeof body["userEmail"] === "string" ? body["userEmail"].trim().toLowerCase() : "";
        const emailVerified = ch.via === "local" || (claimed !== "" && header(req, RELAY_VERIFIED_EMAIL_HEADER) === claimed);
        let userKey: string;
        try {
          userKey = voiceUserKey(ch.tenant, { userEmail: body["userEmail"], userId: body["userId"] }, emailVerified);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        const minted = voice.mintToken({ tenant: ch.tenant, userKey });
        // 不回预算快照（A5b-1）：铸凭据的通道不必知道这个人花了多少；要看预算拿凭据问 `/voice/budget`。
        send(res, 200, { ok: true, token: minted.token, expiresAt: minted.expiresAt, tenant: ch.tenant, via: ch.via });
        return true;
      }
      if (path.startsWith("/voice/") && req.method === "POST") {
        const voice = this.deps.voice!; // voiceIdentity 里已对 null 抛 404
        // review#1 (major)：**能力探针不许挂在租户记忆栈上**。Studio 拿「打一发 /voice/* 得 401」当作
        // 「这条路真通」的判据（relay 白名单太老会把它挡成 404），所以每一发 401 都带上 `voice`
        // （平台配没配网关 key）—— 与无鉴权 /health 端出的是同一位，不多泄漏任何东西。
        // 这一枝**不碰 `stores`**：否则租户的记忆栈不可达（/health 503）就会把与它无关的语音面一并判死。
        // 401 而不是「无 bearer」判定：主站那条回环通道会自动带上本机秘密当 bearer（`LoopbackMemoryChannel`），
        // 探针发不出「真空手」的请求，能落到的形状就是「bearer 不是有效的语音凭据」。
        let id: VoiceIdentity;
        try {
          id = this.voiceIdentity(req);
        } catch (err) {
          if (err instanceof HttpError && err.status === 401) {
            // 能力位两枚：`voice` = 签发面（网关 key）；`dictation`（2026-09-16，audit @ a6b6d150 #2）= 口述面有没有引擎
            // （火山 key 或网关 key 任一）。只配火山的平台通话关、口述开——Studio 探针按第二位决定探不探 /voice/transcribe。
            // 第三位 `meeting`（2026-09-17）= 会议 diarize 转写代理有没有 OpenAI key（租户机自己没有 key，靠这一位决定会议入口开不开）。
            // 第四位 `meetbot`（T351）= Teams 参会按场签发火山 key 的那一面有没有配（火山账号密钥）。
            // 第五位 `speech` = Assistant 回复朗读的合成有没有火山 key。
            send(res, 401, { ok: false, error: err.message, voice: voice.configured, dictation: voice.dictationConfigured, meeting: voice.meetingConfigured, meetbot: voice.meetbotConfigured, speech: voice.speechConfigured });
            return true;
          }
          throw err;
        }
        const body = this.stripIdentity(await readJson(req, path === "/voice/transcribe" ? MAX_AUDIO_BODY : path === "/voice/meeting" ? MAX_MEETING_BODY : MAX_BODY), { key: `voice:${id.tenant}` });
        // 2026-09-17 · 会议 diarize 转写代理（Studio 切好的一段 / 声纹探测片 → OpenAI）。音频只是过路：不落盘、不进日志。
        if (path === "/voice/meeting") {
          const rawSpeakers = Array.isArray(body["knownSpeakers"]) ? (body["knownSpeakers"] as unknown[]) : [];
          const knownSpeakers: MeetingKnownSpeaker[] = [];
          for (const s of rawSpeakers) {
            const o = s && typeof s === "object" ? (s as Record<string, unknown>) : null;
            if (!o || typeof o["name"] !== "string" || typeof o["dataUrl"] !== "string") throw new HttpError(400, "knownSpeakers must be [{ name, dataUrl }]");
            const name = (o["name"] as string).trim().slice(0, 80);
            const dataUrl = o["dataUrl"] as string;
            if (!name || !/^data:audio\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) throw new HttpError(400, "knownSpeakers entries need a name and an audio data URL");
            knownSpeakers.push({ name, dataUrl });
          }
          const out = await voice.transcribeMeeting(
            id,
            { base64: typeof body["audio"] === "string" ? (body["audio"] as string) : "", mime: typeof body["mime"] === "string" ? (body["mime"] as string) : "audio/mp4" },
            // 第三版：带开场授权的段在本周超过宽限时也照常转（平台验签、不消费）
            { knownSpeakers, probe: body["probe"] === true, ...(typeof body["opening"] === "string" ? { opening: body["opening"] as string } : {}) },
          );
          send(res, 200, { ok: true, ...out });
          return true;
        }
        // T351 · Teams 参会按场的火山 key（`meetbot-keys.ts`）：`grant` 建一把、`beat` 续租约并记用量、`release` 收回。
        // 回执里的 `apiKey` 只在 `grant` 那一发出现，不进日志。
        if (path === "/voice/meetbot") {
          const meetbot = voice.meetbot;
          if (!meetbot) throw new MeetbotKeyError(503, "meetbot_unconfigured", "Teams join is not configured on this platform.");
          const action = body["action"];
          const grantId = typeof body["grantId"] === "string" ? (body["grantId"] as string).slice(0, 120) : "";
          const seconds = typeof body["seconds"] === "number" && Number.isFinite(body["seconds"]) ? Math.max(0, body["seconds"] as number) : 0;
          if (action === "grant") {
            const wire = await meetbot.grant(id);
            // 这一发在平台建 key 的时候已经断了（Studio / relay 等到了它的时限）：这一把没有人拿到，当场收回，不让它占着在场名额
            if (res.destroyed || !res.socket || res.socket.destroyed) {
              await meetbot.undelivered(wire.grantId);
              return true;
            }
            send(res, 200, { ok: true, ...wire });
            return true;
          }
          if (action !== "beat" && action !== "release") throw new HttpError(400, "action must be grant, beat or release");
          if (!grantId) throw new HttpError(400, "grantId is required");
          send(res, 200, { ok: true, ...(action === "beat" ? await meetbot.beat(id, grantId, seconds) : await meetbot.release(id, grantId, seconds)) });
          return true;
        }
        // Assistant 回复朗读：Studio 切好的一段 → 火山语音合成 2.0 → mp3（base64 回去）。正文不进日志，只记字数。
        if (path === "/voice/speech") {
          const text = typeof body["text"] === "string" ? (body["text"] as string).trim() : "";
          if (!text) throw new HttpError(400, "text is required");
          if (text.length > VOLC_TTS_TEXT_MAX) throw new HttpError(400, `text is longer than ${VOLC_TTS_TEXT_MAX} characters`);
          if (!speechVoiceOk(body["voice"])) throw new HttpError(400, "voice must be a preset Volcengine voice id");
          const lang = typeof body["lang"] === "string" && body["lang"].toLowerCase().startsWith("ja") ? "ja" : null;
          const out = await voice.speech(id, { text, voice: body["voice"], lang });
          send(res, 200, { ok: true, ...out });
          return true;
        }
        if (path === "/voice/secret") {
          const grant = await voice.issueSecret(id);
          send(res, 200, { ok: true, ...grant });
          return true;
        }
        if (path === "/voice/usage/reliable") {
          // A separate route makes rollout safe: old platforms return 404 without charging.
          // All receipt scope comes from the authenticated delegation, never request identity.
          if (body["kind"] !== undefined && body["kind"] !== "call") throw new VoiceUsageReplayError(400, "voice_usage_invalid", "Reliable voice usage supports calls only.");
          const usage = { callId: body["callId"] as string, usageId: body["usageId"] as string, elapsedSec: body["elapsedSec"] as number, usd: body["usd"] as number | undefined };
          const budget = voice.chargeCallUsage(id, usage);
          log.info({ tenant: id.tenant, callId: usage.callId, usageId: usage.usageId, callSec: budget.week.callSec }, "voice usage receipt committed");
          send(res, 200, { ok: true, budget, usageReceipt: { callId: usage.callId, usageId: usage.usageId } });
          return true;
        }
        if (path === "/voice/usage") {
          // 2026-09-13 · 三条链一本账：`kind`（缺省 call = 老 Studio）+ `usd`（通话 / 口述）+ `seconds`（通话 / 会议按周分钟）
          const usd = typeof body["usd"] === "number" ? (body["usd"] as number) : NaN;
          // 朗读由平台在合成时自己按字数记账：Studio 报的 `speech` 不收
          if (body["kind"] === "speech") throw new HttpError(400, "speech usage is charged by the platform");
          const kind: VoiceUsageKind = VOICE_USAGE_KINDS.includes(body["kind"] as VoiceUsageKind) ? (body["kind"] as VoiceUsageKind) : "call";
          const seconds = typeof body["seconds"] === "number" && Number.isFinite(body["seconds"]) ? (body["seconds"] as number) : 0;
          const budget = voice.charge(id.userKey, { ...(Number.isFinite(usd) ? { usd } : {}), kind, seconds });
          const w = budget.week;
          log.info(
            {
              tenant: id.tenant,
              kind,
              usd: Number.isFinite(usd) ? Number(usd.toFixed(6)) : 0,
              seconds: Math.max(0, Math.round(seconds)),
              spentUsd: Number(budget.spentUsd.toFixed(4)),
              limitUsd: budget.limitUsd,
              ...(kind === "meeting" ? { meetingSec: w.meetingSec, meetingLimitSec: w.meetingLimitSec } : kind === "call" ? { callSec: w.callSec, callLimitSec: w.callLimitSec } : { dictationUsd: Number(budget.dictationUsd.toFixed(4)) }),
              exceeded: budget.exceeded,
            },
            "voice usage charged",
          );
          send(res, 200, { ok: true, budget });
          return true;
        }
        if (path === "/voice/budget") {
          const kind: VoiceUsageKind = VOICE_USAGE_KINDS.includes(body["kind"] as VoiceUsageKind) ? (body["kind"] as VoiceUsageKind) : "call";
          const budget = voice.snapshot(id.userKey, kind);
          // 2026-09-17 第三版 · 会议开场授权：`open:true`（客户端开场）⇒ 本周还开得了就随快照签一枚 `opening`（用完 ⇒ null）；
          // `admit:true`（Studio 转写前）⇒ 准入：带来的 `opening` 有效就消费放行、无效 / 没带但还开得了就补签正本放行，回 `admitted` + `opening`；
          // 只带 `opening` 不带 `admit` ⇒ 纯验签（不消费）回 `openingValid`（排查 / 冒烟用）。
          const opening = body["open"] === true ? voice.openMeeting(id) : undefined;
          let admission: Record<string, unknown> = {};
          if (body["admit"] === true) {
            const a = voice.admitMeeting(id, body["opening"]);
            if (a) {
              if (!a.admitted || a.reason) log.info({ tenant: id.tenant, admitted: a.admitted, reason: a.reason, hadToken: typeof body["opening"] === "string" }, "meeting admission");
              admission = { admitted: a.admitted, opening: a.opening, ...(a.reason ? { openingReason: a.reason } : {}) };
            }
          } else if ("opening" in body) {
            const verdict = voice.verifyMeetingOpening(id, body["opening"]);
            if (!verdict.ok) log.info({ tenant: id.tenant, reason: verdict.reason }, "meeting opening rejected");
            admission = { openingValid: verdict.ok, ...(verdict.ok ? {} : { openingReason: verdict.reason }) };
          }
          send(res, 200, { ok: true, budget, ...(opening !== undefined ? { opening } : {}), ...admission });
          return true;
        }
        // 2026-09-09 · 单人口述转写（Gemini 3.x Flash，与签发同一把网关 key、同一份每日预算台账）。
        // 音频只是过路：不落盘、不进日志，回执里只有文本与金额。
        if (path === "/voice/transcribe") {
          if (body["action"] === "prepare") {
            send(res, 200, { ok: true, take: voice.prepareDictation(id) });
            return true;
          }
          // Audio lives inside the new envelope: an older platform sees no legacy
          // `audio` field and rejects before making a paid call, even after downgrade.
          if ("take" in body) {
            const take = body["take"] as Record<string, unknown> | null;
            if (!take || typeof take !== "object" || typeof take["id"] !== "string" || typeof take["digest"] !== "string" || typeof take["audio"] !== "string" || typeof take["mime"] !== "string") {
              throw new DictationReplayError(400, "dictation_invalid", "Invalid recording retry request.");
            }
            const out = await voice.transcribe(id, { base64: take["audio"], mime: take["mime"] }, { id: take["id"], digest: take["digest"] });
            send(res, 200, { ok: true, ...out });
            return true;
          }
          const out = await voice.transcribe(id, {
            base64: typeof body["audio"] === "string" ? (body["audio"] as string) : "",
            mime: typeof body["mime"] === "string" ? (body["mime"] as string) : "audio/mp4",
          });
          send(res, 200, { ok: true, ...out });
          return true;
        }
        throw new HttpError(404, `unknown voice op: ${path}`);
      }
      // 2026-09-17 · 每用户偏好：Auto-Input 预设列表（跟人走）。凭据 = 语音委托凭据（它本来就是「租户 + 用户键（平台核过的邮箱优先）」的身份），
      // 所以同一个人在主站与任意 Space 落到同一个桶；租户自报的邮箱只落本租户的桶（A5b-1）。同 `/voice/*`：不碰 `stores`（记忆栈的故障不该把它判死）。
      if (path === "/user/autoinput" && req.method === "POST") {
        const prefs = this.deps.userPrefs;
        if (!prefs) throw new HttpError(404, "this platform has no user preference store");
        let id: VoiceIdentity;
        try {
          id = this.voiceIdentity(req);
        } catch (err) {
          if (err instanceof HttpError && err.status === 401) {
            send(res, 401, { ok: false, error: err.message, autoInput: true });
            return true;
          }
          throw err;
        }
        const body = this.stripIdentity(await readJson(req), { key: `user:${id.tenant}` });
        const action = body["action"];
        if (action === "get") {
          const doc = prefs.getAutoInput(id.userKey);
          send(res, 200, { ok: true, items: doc.items, version: doc.version });
          return true;
        }
        if (action === "set") {
          const items = normalizeAutoInputItems(body["items"]);
          if (!items) throw new HttpError(400, "items must be an array of strings");
          const baseVersion = typeof body["baseVersion"] === "number" && Number.isInteger(body["baseVersion"]) && body["baseVersion"] >= 0 ? (body["baseVersion"] as number) : undefined;
          const out = prefs.setAutoInput(id.userKey, items, baseVersion);
          if (!out.ok) {
            send(res, 409, { ok: false, code: "autoinput_conflict", error: "The preset list changed on another device; merge and retry.", items: out.doc.items, version: out.doc.version });
            return true;
          }
          log.info({ tenant: id.tenant, items: out.doc.items.length, version: out.doc.version }, "auto-input presets saved");
          send(res, 200, { ok: true, items: out.doc.items, version: out.doc.version });
          return true;
        }
        throw new HttpError(400, "action must be get or set");
      }
      const m = path.match(/^\/seat\/([a-z]+)$/);
      if (m && req.method === "POST") {
        const op = m[1] as SeatOp;
        if (!SEAT_OPS.includes(op)) throw new HttpError(404, `unknown seat op: ${op}`);
        const ns = this.seatNamespace(req);
        seatTenant = ns.tenant;
        // 并发闸在读体之前拿：排队 / 被拒的请求连体都没读进内存。位子在 finally 放（任何出口都放）
        const releaseSlot = this.deps.gate ? await this.deps.gate.acquire(ns.tenant) : null;
        try {
          const body = this.stripIdentity(await readJson(req), ns);
          const stack = await this.deps.stores.get(ns.tenant);
          const key = ns.key;
          // 配额键 = 令牌绑定的租户 / 命名空间。先查后记都在动手之前：超限的请求不碰模型、不落盘、不读文件。
          const quota = this.deps.quota ?? null;
          const tenant = ns.tenant;
          switch (op) {
            case "recall": {
              const query = clampText(body["query"], "query");
              if (quota) {
                quota.check(tenant, "daily_recall_calls", 1);
                quota.check(tenant, "daily_embed_chars", query.length);
                quota.add(tenant, "daily_recall_calls", 1);
                quota.add(tenant, "daily_embed_chars", query.length);
              }
              send(res, 200, { ok: true, ...(await seatRecall(stack, key, query, body["limit"])) });
              return true;
            }
            case "remember": {
              const text = clampText(body["text"], "text");
              // 片段名额先预留（向量化要等，期间并发的 remember 得看得见这一条）；片段行落库那一刻放掉（`onStored`），被拒 / 失败走 finally 放回
              const release = quota ? quota.reserveStock(tenant, "namespace_fragments", seatFragmentCount(stack, key), 1, key) : null;
              try {
                if (quota) {
                  quota.check(tenant, "daily_remember_calls", 1);
                  quota.check(tenant, "daily_embed_chars", text.length);
                  quota.add(tenant, "daily_remember_calls", 1);
                  quota.add(tenant, "daily_embed_chars", text.length);
                }
                send(res, 200, { ok: true, ...(await seatRemember(stack, key, text, release ?? undefined)) });
              } finally {
                release?.();
              }
              return true;
            }
            case "forget":
              quota?.charge(tenant, "daily_forget_calls", 1);
              send(res, 200, { ok: true, ...(await seatForget(stack, key, { memoryId: body["memoryId"], query: body["query"] })) });
              return true;
            case "append": {
              let softBytes = 0;
              let release: (() => void) | null = null;
              const messages = normalizeSeatMessages(body["messages"]);
              const chars = messages.reduce((n, m) => n + m.content.length, 0);
              if (quota) {
                const maxBytes = quota.limitsOf(tenant).namespace_l0_bytes;
                if (maxBytes > 0) {
                  softBytes = Math.floor(maxBytes / 2);
                  const active = await stack.sessionBuffer.activeBytes(key);
                  try {
                    // 查完当场预留（与下面写缓冲之间还有 await，并发的 append 得看得见这一笔）
                    release = quota.reserveStock(tenant, "namespace_l0_bytes", active, messages.reduce((n, m) => n + l0LineBytes(m.role, m.content), 0), key);
                  } catch (err) {
                    // 缓冲满了：顺手催一次蒸馏（已有一发在途就不叠），腾出来之后席位的下一轮就写得进去
                    kickDistill(stack, key, "l0-full");
                    throw err;
                  }
                }
              }
              try {
                if (quota) {
                  quota.check(tenant, "daily_append_calls", 1);
                  quota.check(tenant, "daily_append_chars", chars);
                  quota.add(tenant, "daily_append_calls", 1);
                  quota.add(tenant, "daily_append_chars", chars);
                }
                send(res, 200, { ok: true, ...(await seatAppend(stack, key, body["messages"], this.deps.l0ThresholdLines, softBytes, release ?? undefined)) });
              } finally {
                release?.();
              }
              return true;
            }
            case "summary":
              quota?.charge(tenant, "daily_summary_calls", 1);
              send(res, 200, { ok: true, ...(await seatSummary(stack, key)) });
              return true;
            case "stats":
              quota?.charge(tenant, "daily_summary_calls", 1);
              send(res, 200, { ok: true, namespace: key, counts: await seatCounts(stack, key) });
              return true;
            case "profile": {
              // 2026-10-23 · 画像块：op 缺省 get（Studio 每轮起轮前取一次注入提示词；不读 L0、不调模型）；append / replace / rewrite = 模型轮中编辑。
              // 读与改同一条每日计数（与 summary 的面板额度分开）；409 profile_conflict 带当前块回去让模型重读再改
              const op = typeof body["op"] === "string" && body["op"].trim() ? (body["op"] as string).trim() : "get";
              quota?.charge(tenant, "daily_profile_calls", 1);
              if (op === "get") {
                send(res, 200, { ok: true, namespace: key, ...seatProfileGet(stack, key) });
                return true;
              }
              try {
                send(res, 200, { ok: true, namespace: key, ...(await seatProfileEdit(stack, key, { op, text: body["text"], old: body["old"], baseVersion: body["baseVersion"] })) });
              } catch (err) {
                if (err instanceof SeatProfileConflictError) {
                  send(res, 409, { ok: false, code: "profile_conflict", error: err.message, namespace: key, ...err.current });
                  return true;
                }
                throw err;
              }
              return true;
            }
            case "clear":
              quota?.charge(tenant, "daily_clear_calls", 1);
              send(res, 200, { ok: true, namespace: key, ...(await seatClear(stack, key)) });
              return true;
            case "distill": {
              // 快速失败：额度已经用完就不排队。真正的记账在 Distiller 每次调抽取模型之前（任何触发方式同一处）
              if (quota) {
                quota.check(tenant, "daily_distill_calls", 1);
                quota.check(tenant, "daily_distill_chars", 1);
              }
              const callsBefore = quota ? quota.used(tenant, "daily_distill_calls") : 0;
              const out = await seatDistill(stack, key);
              // 一次模型都没调（缓冲是空的 / 会话被跳过）也算一次：这条路不该能无限空打
              if (quota && quota.used(tenant, "daily_distill_calls") === callsBefore) quota.add(tenant, "daily_distill_calls", 1);
              send(res, 200, { ok: true, namespace: key, ...out });
              return true;
            }
            case "revoke": {
              // 删席位：清光命名空间 + 作废令牌（review#1 F3）。清空失败就不作废令牌（下次还能重试）。与 clear 同一条每日计数
              quota?.charge(tenant, "daily_clear_calls", 1);
              const out = await seatClear(stack, key);
              const revoked = this.deps.registry.revoke(ns);
              send(res, 200, { ok: true, namespace: key, ...out, revoked });
              return true;
            }
          }
        } finally {
          releaseSlot?.();
        }
      }
      return false;
    } catch (err) {
      if (err instanceof VoiceUsageReplayError) {
        log.warn({ path, code: err.code, status: err.status }, "voice usage not committed");
        send(res, err.status, { ok: false, code: err.code, error: err.message });
        return true;
      }
      if (err instanceof DictationReplayError) {
        // 2026-09-16 · 从前这一支静默：生产里一段录音等满 120 s 后判 unconfirmed，云端一行日志都没有，
        // 只能从 Studio 那头的 409/120269ms 反推。收口的每一种都记一行（不含音频 / 正文 / 凭据）。
        log.warn({ path, code: err.code, status: err.status }, "dictation take refused");
        send(res, err.status, { ok: false, code: err.code, error: err.message });
        return true;
      }
      if (err instanceof HttpError) {
        // 413 通常是把体读完（丢弃）之后才抛的，连接照常复用；大到中途停读的那种，体没读完，这条连接不能再用
        send(res, err.status, { ok: false, error: err.message }, err.status === 413 && !req.complete ? { connection: "close" } : {});
        return true;
      }
      if (err instanceof SeatInputError) {
        send(res, 400, { ok: false, error: err.message });
        return true;
      }
      // 配额：429 + 机器码 + 哪一条 + 何时重置（存量上限 resetsAt = null、不带 Retry-After）。蒸馏被额度拒掉走同一个形状
      const quotaErr = err instanceof MemoryQuotaError ? err : err instanceof DistillRefusedError && err.reason instanceof MemoryQuotaError ? err.reason : null;
      if (quotaErr) {
        const retry = quotaErr.retryAfterSec;
        send(
          res,
          429,
          { ok: false, code: "memory_quota", error: quotaErr.message, quota: { limit: quotaErr.limit, scope: quotaErr.scope, max: quotaErr.max, used: quotaErr.used, resetsAt: quotaErr.resetsAt } },
          retry === null ? {} : { "retry-after": String(retry) },
        );
        return true;
      }
      // 并发闸满：429 + `memory_busy`，过一秒再来。体没读（闸在读体之前）⇒ 这条连接不复用
      if (err instanceof MemoryGateError) {
        send(res, 429, { ok: false, code: "memory_busy", error: err.message, busy: { scope: err.scope, max: err.max } }, { "retry-after": "1", ...(req.complete ? {} : { connection: "close" }) });
        return true;
      }
      // 通话签发的频率 / 并发上限：429（与 402「本周额度用完」分开 —— 这个过一会儿自己就好）
      if (err instanceof VoiceRateLimitError) {
        send(
          res,
          429,
          { ok: false, code: "voice_rate_limit", error: err.message, rate: { limit: err.limit, max: err.max, used: err.used, resetsAt: err.resetsAt } },
          { "retry-after": String(err.retryAfterSec) },
        );
        return true;
      }
      // 2026-09-08 语音面的三种可读拒绝（Studio 原样端给用户）：预算到顶 402 / 平台没配 key 503 / 上游网关 424（UPSTREAM_FAILURE_STATUS）
      if (err instanceof VoiceBudgetError) {
        send(res, 402, { ok: false, code: "voice_budget", error: err.message, budget: err.budget });
        return true;
      }
      if (err instanceof MeetbotKeyError) {
        if (err.status >= 500) log.warn({ path, code: err.code, err: err.message }, "meetbot key request failed");
        send(res, err.status === 502 ? UPSTREAM_FAILURE_STATUS : err.status, { ok: false, code: err.code, error: err.message, ...(err.budget ? { budget: err.budget } : {}) });
        return true;
      }
      if (err instanceof VoiceNoKeyError) {
        send(res, 503, { ok: false, code: "no_key", error: err.message });
        return true;
      }
      if (err instanceof VoiceUpstreamError) {
        log.warn({ path, err: err.message }, "voice gateway refused");
        send(res, UPSTREAM_FAILURE_STATUS, { ok: false, code: "voice_upstream", error: err.message });
        return true;
      }
      // 栈建不起来 / 图文件读不出来（活探失败）⇒ 503 `graph_unreachable`，不回落到别的栈
      if (err instanceof StackUnreachableError) {
        log.error({ path, tenant: err.tenant, err: err.message }, "memory graph store not readable — stack evicted, will rebuild when the file is back");
        send(res, 503, { ok: false, ready: false, tenant: err.tenant, error: err.message, code: "graph_unreachable", stacks: scopedStacks(this.deps.stores.liveness(), err.tenant) });
        return true;
      }
      // 取到栈之后图才出事（文件被删 / 被换，或栈在请求中途被驱逐、句柄已关）⇒ 同样 503，不漏成 500
      if (err instanceof GraphUnavailableError && seatTenant) {
        log.error({ path, tenant: seatTenant, err: err.message }, "memory graph store became unusable mid-request");
        send(res, 503, { ok: false, ready: false, tenant: seatTenant, error: err.message, code: "graph_unreachable", stacks: scopedStacks(this.deps.stores.liveness(), seatTenant) });
        return true;
      }
      // 清空/遗忘撞上在途蒸馏且等不到 ⇒ 503 busy（客户端稍后重试；服务端没动任何数据）
      if (err instanceof MemoryBusyError) {
        send(res, 503, { ok: false, error: err.message, code: "busy" });
        return true;
      }
      // AI 上游账户没钱：服务是通的，重试没有用 ⇒ 424 `ai_upstream`，不混进下面的 500。
      // 上游原文已经由 intelligence 层记过一行 ERROR，这里只留一行 WARN，回执用固定的句子。
      const aiFailure = aiFailureOf(err);
      if (aiFailure) {
        log.warn({ path, provider: aiFailure.provider, role: aiFailure.role, category: aiFailure.category }, "memory API op refused by the AI provider");
        send(res, UPSTREAM_FAILURE_STATUS, { ok: false, code: "ai_upstream", category: aiFailure.category, error: AI_UPSTREAM_MESSAGE[aiFailure.category] });
        return true;
      }
      const message = err instanceof Error ? err.message : String(err);
      log.error({ path, err }, "memory API op failed");
      send(res, 500, { ok: false, error: message.slice(0, 300) });
      return true;
    }
  }
}
