/**
 * T237 · Studio 侧的记忆客户端（Aide 席位 → 平台集中式记忆服务）。
 *
 * 两条通道、一个客户端：
 *   - **loopback**（主站 Studio = 平台）：`http://127.0.0.1:9101` + `data/memory-service.secret`（同机同用户读得到）；
 *   - **relay**（租户 Space）：经已注册的 relay WS 发 `memory.req` 帧，relay 验过主机钥匙后替我们到平台记忆服务
 *     （relay 自己加 x-genkiai-relay-secret + x-genkiai-tenant，租户 id 由通道决定、不由我们说了算）。
 * 任何一台 Studio 都**不会**拿着平台地址无凭据直连（rubric R4 红线 a）：租户形态根本没有 URL 可配。
 *
 * 身份：每个 Aide 席位一枚席位令牌（`/tenant/seat-token`，kv 缓存 `memory.token.<staffId>`），令牌
 * 只在 Studio 进程里 —— 席位的 CLI / MCP 子进程拿不到它，它们经 `/internal/staff/memory` 由本进程代调。
 * 记忆操作的请求体永远只有查询/正文，不带 seatId / ownerUserId（服务端只认令牌）。
 */
import { readFileSync } from "node:fs";
import { createLogger } from "../log.js";
import { nonJsonBody, upstreamLine, type UpstreamError } from "./upstream.js";

const log = createLogger("memory-client");

/** 记忆服务不可达（连接拒绝 / 超时 / relay 未连）。席位据此翻 `runtime.memoryUnreachable`（客户端发送键橙色菊花）而不是静默无记忆。 */
export class MemoryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryUnavailableError";
  }
}

export interface MemoryHttpResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * 服务（或它前面的 relay）答了 429：配额到顶 / 限流。**服务是通的** —— 不是「不可达」：调用方不翻 `memoryUnreachable`、
 * 不推 owner 告警、也不自己重试（这一发就是被拒了，重打只会把上限顶得更死）。`code` = 平台的机器码
 * （`memory_quota` / `memory_busy` / `voice_rate_limit` / `relay_busy` / `relay_rate_limited`），`message` = 给人看的那一句。
 */
export class MemoryThrottledError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MemoryThrottledError";
  }
}

/**
 * 平台（或它前面的 relay）答了 404：这一个席位操作**这台平台还没有**（新口先于记忆主机 / relay 上线的过渡期，2026-10-23 `profile`）。
 * 服务是通的：调用方不翻 `memoryUnreachable`，按「没有这一项」处理、不重试。
 */
export class MemoryUnsupportedError extends Error {
  constructor(
    readonly op: string,
    message: string,
  ) {
    super(message);
    this.name = "MemoryUnsupportedError";
  }
}

/** 平台答了 400：这一发的实参不对（上限 / 缺字段 / replace 的 old 找不到）。服务是通的：原话回给模型，不翻不可达、不重试。 */
export class MemoryBadRequestError extends Error {
  constructor(
    readonly op: string,
    message: string,
  ) {
    super(message);
    this.name = "MemoryBadRequestError";
  }
}

/**
 * 平台答了 `ai_upstream`（新平台 424，老平台 502；只认 code，不认状态：经 Cloudflare 的 502 回执会被换成错误页）：记忆服务是通的，但它背后的 AI 供应商拒绝调用（目前只有 `billing`：供应商账户没钱了）。
 * 重试没有用，平台的人修好账户之后才会恢复。调用方不翻 `memoryUnreachable`、不重试。给 owner 的推送由母舰的
 * `MemoryAiUpstreamWatcher` 按 `/health.ai` 出，不从这里出。
 */
export class MemoryUpstreamError extends Error {
  constructor(
    readonly category: string,
    message: string,
  ) {
    super(message);
    this.name = "MemoryUpstreamError";
  }
}

/** `profile` 编辑撞上乐观并发（409 `profile_conflict`）：带当前块回去，模型重读再改。 */
export class MemoryProfileConflictError extends Error {
  constructor(
    readonly current: MemoryProfile,
    message: string,
  ) {
    super(message);
    this.name = "MemoryProfileConflictError";
  }
}

const RELAY_THROTTLE_MESSAGE = "This Space is sending too many requests to the platform right now. Try again in a moment.";

/**
 * 一发回执是不是 429。平台自己的 429（`memory_quota` / `memory_busy` / `voice_rate_limit`）带着可读的 `error`（哪一条上限、何时重置），原样用；
 * relay 的两种上限（`relay_busy` / `relay_rate_limited`）正文只有机器词，这里补一句人话。
 */
export function throttleOf(r: MemoryHttpResult): { code: string; message: string } | null {
  if (r.status !== 429) return null;
  const code = typeof r.body["code"] === "string" && r.body["code"] ? (r.body["code"] as string) : "rate_limited";
  const said = typeof r.body["error"] === "string" ? (r.body["error"] as string).trim() : "";
  return { code, message: code.startsWith("relay_") || !said ? RELAY_THROTTLE_MESSAGE : said.slice(0, 300) };
}

/** 通道：把一发 JSON 请求送到平台记忆服务。`auth` = 席位令牌（席位操作）或 undefined（铸令牌走通道凭据）。
 *  `timeoutMs` = 这一发的等待上限（缺省 15 s）；只有单人口述转写那条会显式抬高 —— 几分钟的音频进 Gemini
 *  要几十秒，按记忆操作的 15 s 收会把成功的转写切成"不可达"。 */
export interface MemoryChannel {
  readonly kind: "loopback" | "relay";
  request(method: "GET" | "POST", path: string, body: unknown, auth?: string, timeoutMs?: number): Promise<MemoryHttpResult>;
}

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * 平台拒了缓存里的那枚凭据、**换一枚就能好**的两种形（席位令牌与语音委托凭据共用这一条判据）：
 *  · 401 —— 过期 / 未知 / 已作废；
 *  · 403 `… belongs to another tenant` —— 这台 Studio 的 kv 是从别的租户整库带过来的（2026-09-26 pioneer 拆成
 *    saturn / mars：库是拷的，缓存里还是 pioneer 名下的凭据），那一枚在本租户的通道上永远过不了闸。
 *    从前只认 401 ⇒ 语音面一路 502 直到 0 点轮换，席位令牌则一直 403。
 * 重铸走的是本机自己的通道，租户由通道决定 —— 换来的只会是本租户名下的凭据。
 * 403 认的是平台错误体的**措辞**（根仓 `src/service/memory-api.ts` 的 `seatNamespace` / `voiceIdentity`）；两端各写各的，
 * 由 assistant-voice 冒烟 C3d 钉在一起 —— 改那句话必须同改这条正则。
 * 不认的：主站凭据经 relay 通道来的那两句 403（`main-site … token cannot arrive over the relay channel`）——
 * 只有把主站 kv 整库带上 Space 才会碰到；真要这么搬，先把这两句也加进来。
 */
export function credentialRejected(r: MemoryHttpResult): boolean {
  return r.status === 401 || (r.status === 403 && /belongs to another tenant/.test(String(r.body["error"] ?? "")));
}

/** 主站：本机回环 + 本机秘密文件。 */
export class LoopbackMemoryChannel implements MemoryChannel {
  readonly kind = "loopback" as const;
  constructor(
    private readonly baseUrl: string,
    private readonly secretFile: string,
  ) {}

  private secret(): string {
    try {
      return readFileSync(this.secretFile, "utf-8").trim();
    } catch (err) {
      throw new MemoryUnavailableError(`memory service secret unreadable at ${this.secretFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async request(method: "GET" | "POST", path: string, body: unknown, auth?: string, timeoutMs?: number): Promise<MemoryHttpResult> {
    const token = auth ?? this.secret();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs && timeoutMs > 0 ? timeoutMs : REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/+$/, "")}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        // 非 JSON（多半是 Cloudflare 边缘错误页）：取 <title> / 错误码 / cf-ray / server，正文头不进 error（qmw040bdp）
        parsed = nonJsonBody(res.status, text, (name) => res.headers.get(name));
      }
      return { status: res.status, body: parsed };
    } catch (err) {
      throw new MemoryUnavailableError(`memory service unreachable (${this.baseUrl}): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 租户 Space：经 relay 隧道（RelayHostClient.memoryRequest）。没有平台地址、没有平台秘密 —— 只有主机自己的注册连接。 */
export class RelayMemoryChannel implements MemoryChannel {
  readonly kind = "relay" as const;
  constructor(private readonly relay: { memoryRequest: (req: { method: "GET" | "POST"; path: string; body?: unknown; auth?: string; timeoutMs?: number }) => Promise<{ status: number; body: unknown }> }) {}

  async request(method: "GET" | "POST", path: string, body: unknown, auth?: string, timeoutMs?: number): Promise<MemoryHttpResult> {
    let out: { status: number; body: unknown };
    try {
      out = await this.relay.memoryRequest({ method, path, ...(method === "POST" ? { body: body ?? {} } : {}), ...(auth ? { auth } : {}), ...(timeoutMs && timeoutMs > 0 ? { timeoutMs } : {}) });
    } catch (err) {
      throw new MemoryUnavailableError(`memory service unreachable via relay: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (out.status === 0) throw new MemoryUnavailableError(`memory service unreachable via relay: ${String((out.body as { error?: unknown })?.error ?? "no response").slice(0, 200)}`);
    // 非对象正文、或旧版 relay 截下来的那 200 字 HTML（新版 relay 在截断之前就解析好了，body 带 `upstream`）**必须与 loopback 同形**：
    // 2026-09-09 Ethan 在 Space 上按住说话，屏幕被一整页 Cloudflare 502 的 HTML 盖满 —— 那页 HTML 正是
    // 从这里原样进 `VoicePlatformError.message`、再原样进 HTTP 响应的 `message`、最后原样成为客户端的吐司。
    // 所以 `error` 只放一行人话（upstreamLine，≤ 200）；Cloudflare 页的 <title> / 错误码在前 200 字之后，靠 relay 那一跳先解析（qmw040bdp）。
    if (!out.body || typeof out.body !== "object") return { status: out.status, body: nonJsonBody(out.status, String(out.body ?? "")) };
    const parsed = out.body as Record<string, unknown>;
    if (!parsed["upstream"] && typeof parsed["error"] === "string" && /^\s*</.test(parsed["error"])) return { status: out.status, body: { ...parsed, ...nonJsonBody(out.status, parsed["error"]) } };
    return { status: out.status, body: parsed };
  }
}

/** 2026-09-11 · `/health.stacks` 的一格：记忆服务后台巡检维护的存活位（since = 进入当前状态的时刻）。 */
export interface MemoryStackLiveness {
  state: "ok" | "down";
  since?: string;
  detail?: string;
  pingMs?: number;
}

export interface MemoryHealth {
  ok: boolean;
  /** 服务端明确答了的 HTTP 状态；传输失败时缺席 */
  status?: number;
  detail: string;
  stacks?: Record<string, MemoryStackLiveness>;
  /** 非 JSON 回执（Cloudflare 边缘错误页）解析出的那几格：`memory liveness probe failed` 据此答「边缘哪种故障」 */
  upstream?: UpstreamError;
  /** AI 上游故障台账（只有主站通道、只有 200 回执才带；旧版记忆服务没有这一格）。见根仓 `src/intelligence/upstream-health.ts` */
  ai?: MemoryAiState;
}

/** 记忆服务背后的一个 AI 供应商正在拒绝调用（`category` 目前只有 `billing`）。 */
export interface MemoryAiIssue {
  provider: string;
  category: string;
  role?: string;
  /** 这一段第一次失败的时刻（ISO） */
  since?: string;
  lastAt?: string;
  failures?: number;
  /** 上游说的那一句（记忆服务已截短、已去掉像凭据的长串） */
  detail?: string;
}

/** `issues` = 开着的故障；`ok` = 最近一次调用成功的供应商。记忆服务刚重启、还没调用过的供应商两边都不在。 */
export interface MemoryAiState {
  issues: MemoryAiIssue[];
  ok: string[];
}

/** `/health.ai` 收成 MemoryAiState；形状不对 ⇒ null（按「没有这一格」处理）。 */
export function parseAiState(raw: unknown): MemoryAiState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o["issues"]) || !Array.isArray(o["ok"])) return null;
  const issues: MemoryAiIssue[] = [];
  for (const v of o["issues"]) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const i = v as Record<string, unknown>;
    if (typeof i["provider"] !== "string" || !i["provider"] || typeof i["category"] !== "string" || !i["category"]) continue;
    issues.push({
      provider: i["provider"].slice(0, 60),
      category: i["category"].slice(0, 40),
      ...(typeof i["role"] === "string" ? { role: i["role"].slice(0, 60) } : {}),
      ...(typeof i["since"] === "string" ? { since: i["since"] } : {}),
      ...(typeof i["lastAt"] === "string" ? { lastAt: i["lastAt"] } : {}),
      ...(typeof i["failures"] === "number" && Number.isFinite(i["failures"]) ? { failures: i["failures"] } : {}),
      ...(typeof i["detail"] === "string" ? { detail: i["detail"].slice(0, 300) } : {}),
    });
  }
  return { issues, ok: o["ok"].filter((p): p is string => typeof p === "string" && !!p).map((p) => p.slice(0, 60)) };
}

/** body 里的 `upstream`（通道自己造的、或新版 relay 带回的）收成 UpstreamError；形状不对 ⇒ null。 */
export function upstreamFieldOf(raw: unknown): UpstreamError | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: UpstreamError = {};
  for (const k of ["title", "cfCode", "cfRay", "server", "excerpt"] as const) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === "string" && v) out[k] = v.slice(0, 120);
  }
  return out;
}

export function parseStacks(raw: unknown): Record<string, MemoryStackLiveness> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, MemoryStackLiveness> = {};
  for (const [tenant, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    if (o["state"] !== "ok" && o["state"] !== "down") continue;
    out[tenant] = {
      state: o["state"],
      ...(typeof o["since"] === "string" ? { since: o["since"] } : {}),
      ...(typeof o["detail"] === "string" ? { detail: o["detail"].slice(0, 300) } : {}),
      ...(typeof o["pingMs"] === "number" ? { pingMs: o["pingMs"] } : {}),
    };
  }
  return out;
}

export interface MemorySeatRef {
  id: string;
  ownerUserId: string;
}

export interface MemoryRecallResult {
  query: string;
  fragments: Array<{ memoryId: string; text: string; score: number; timestamp: string; via: string }>;
  events: Array<{ eventId: string; eventType: string; outcome: string; dateRange: [string, string]; score: number }>;
  concepts: Array<{ nodeType: string; name: string; properties: Record<string, unknown>; score: number }>;
  recent: Array<{ role: string; text: string; timestamp?: string }>;
}

export interface MemorySummary {
  namespace: string;
  counts: { l0Lines: number; l1: number; l2: number; l3: number; vectors: number };
  recent: Array<{ role: string; content: string; timestamp?: string }>;
  fragments: Array<{ memoryId: string; text: string; timestamp: string; decayScore: number }>;
}

/** 2026-10-23 · `/seat/profile`：画像块（Letta 式 human block）—— 一行一条关于主人的事实，`## ` 分组，带最后确认日期；上限 maxChars。 */
export interface MemoryProfile {
  text: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
  maxChars: number;
}

export type MemoryProfileOp = "append" | "replace" | "rewrite";

export interface MemoryClientDeps {
  channel: MemoryChannel;
  kvGet: (key: string) => string | null | undefined;
  kvSet: (key: string, value: string) => void;
  kvDel: (key: string) => void;
  /** 待清理台账枚举（删席时记忆服务不可达 ⇒ 落 kv，之后重试）；缺省 = 没有台账 */
  kvByPrefix?: (prefix: string) => Array<{ key: string; value: string }>;
}

export const memoryTokenKvKey = (staffId: string): string => `memory.token.${staffId}`;
/** 删席时没能清掉命名空间 ⇒ 记一条待清理（值 = JSON {id, ownerUserId, at}），成功后删。 */
export const memoryCleanupKvKey = (staffId: string): string => `memory.cleanup.${staffId}`;
const MEMORY_CLEANUP_PREFIX = "memory.cleanup.";

/**
 * 席位记忆客户端。令牌懒铸 + kv 缓存；铸令牌**单飞**（同一席位并发只铸一次，review#1 F4：服务端一命名空间只留一枚有效令牌，
 * 并发各铸会互相作废）；服务端拒了令牌（`credentialRejected`）时只在「缓存里还是那枚失败的令牌」时才重铸——别的并发已换了新令牌就直接用新的。
 */
export class MemoryClient {
  /** 单飞：staffId → 在途的铸令牌 */
  private minting = new Map<string, Promise<string>>();

  constructor(private readonly deps: MemoryClientDeps) {}

  get channelKind(): "loopback" | "relay" {
    return this.deps.channel.kind;
  }

  /**
   * 通道就绪：主站 = 本机秘密 + main 栈；租户 = relay 通道 + **该租户**的栈（拿不到租户库 ⇒ 503 ⇒ 不可达，review#1 F6）。
   * 2026-09-11 起服务端这一发是**活探**（对该栈的图文件真实读一次；读不了 ⇒ 503 `graph_unreachable`），
   * 并带 `stacks`（各栈存活位；租户通道只见自己那一格）—— 母舰的 MemoryLivenessWatcher 据此推 owner 告警。
   * `status`：服务端明确答了的 HTTP 状态；传输失败（连不上 / 超时）时缺席 —— 调用方据此分「服务说不行」与「我看不见」。
   */
  async health(): Promise<MemoryHealth> {
    try {
      const r = await this.deps.channel.request("GET", "/health", undefined);
      const stacks = parseStacks(r.body["stacks"]);
      const extra = stacks ? { stacks } : {};
      if (r.status === 200 && r.body["ok"] === true && r.body["ready"] !== false) {
        const ai = parseAiState(r.body["ai"]);
        return { ok: true, status: r.status, detail: `tenant=${String(r.body["tenant"] ?? "?")} isolation=${String(r.body["isolation"] ?? "?")}`, ...extra, ...(ai ? { ai } : {}) };
      }
      const upstream = upstreamFieldOf(r.body["upstream"]);
      if (upstream) return { ok: false, status: r.status, detail: `http ${r.status} ${upstreamLine(r.status, upstream)}`, upstream, ...extra };
      return { ok: false, status: r.status, detail: `http ${r.status} ${String(r.body["code"] ?? "")} ${String(r.body["error"] ?? "")}`.trim(), ...extra };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private mint(seat: MemorySeatRef): Promise<string> {
    const inflight = this.minting.get(seat.id);
    if (inflight) return inflight;
    const p = (async () => {
      const r = await this.deps.channel.request("POST", "/tenant/seat-token", { seatId: seat.id, ownerUserId: seat.ownerUserId });
      if (r.status !== 200 || typeof r.body["token"] !== "string") {
        const throttled = throttleOf(r);
        if (throttled) throw new MemoryThrottledError(throttled.code, throttled.message);
        throw new Error(`seat token mint failed: http ${r.status} ${String(r.body["error"] ?? "")}`.trim());
      }
      const token = r.body["token"] as string;
      this.deps.kvSet(memoryTokenKvKey(seat.id), token);
      log.info("memory seat token minted", { staffId: seat.id, channel: this.deps.channel.kind });
      return token;
    })().finally(() => this.minting.delete(seat.id));
    this.minting.set(seat.id, p);
    return p;
  }

  /** 席位令牌：缓存优先；`failed` = 刚被服务端拒掉的那枚（`credentialRejected`）——缓存已经换成别的（并发重铸过）就用缓存，否则单飞重铸。 */
  private async token(seat: MemorySeatRef, failed?: string): Promise<string> {
    const cached = this.deps.kvGet(memoryTokenKvKey(seat.id));
    if (cached && cached !== failed) return cached;
    return this.mint(seat);
  }

  /** 席位操作；令牌被拒（`credentialRejected`：401 / 别的租户名下）⇒ 按上面的规则换令牌重试一次；429 ⇒ `MemoryThrottledError`（不重试）；
   *  code `ai_upstream`（平台回 424）⇒ `MemoryUpstreamError`（服务是通的，不重试）；其余非 200 ⇒ 抛（带服务端 error）。 */
  private async op<T extends Record<string, unknown>>(seat: MemorySeatRef, name: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    let token = await this.token(seat);
    let r = await this.deps.channel.request("POST", `/seat/${name}`, body, token, timeoutMs);
    if (credentialRejected(r)) {
      token = await this.token(seat, token);
      r = await this.deps.channel.request("POST", `/seat/${name}`, body, token, timeoutMs);
    }
    const throttled = throttleOf(r);
    if (throttled) throw new MemoryThrottledError(throttled.code, throttled.message);
    if (r.status === 404) throw new MemoryUnsupportedError(name, `memory ${name} is not available on this platform yet (http 404 ${String(r.body["error"] ?? "")})`.replace(/\s+/g, " ").trim());
    if (r.status === 409 && r.body["code"] === "profile_conflict") throw new MemoryProfileConflictError(profileOf(r.body), String(r.body["error"] ?? "profile changed; re-read and retry"));
    if (r.status === 400) throw new MemoryBadRequestError(name, `memory ${name} rejected: ${String(r.body["error"] ?? "bad request")}`.replace(/\s+/g, " ").trim());
    if (r.body["code"] === "ai_upstream") {
      const category = typeof r.body["category"] === "string" && r.body["category"] ? r.body["category"].slice(0, 40) : "unknown";
      throw new MemoryUpstreamError(category, String(r.body["error"] ?? "the memory service's AI provider refuses requests").replace(/\s+/g, " ").trim().slice(0, 300));
    }
    if (r.status !== 200 || r.body["ok"] !== true) throw new Error(`memory ${name} failed: http ${r.status} ${String(r.body["code"] ?? "")} ${String(r.body["error"] ?? "")}`.replace(/\s+/g, " ").trim());
    return r.body as T;
  }

  recall(seat: MemorySeatRef, query: string, limit?: number): Promise<MemoryRecallResult> {
    return this.op<MemoryRecallResult & Record<string, unknown>>(seat, "recall", { query, ...(limit ? { limit } : {}) });
  }

  remember(seat: MemorySeatRef, text: string): Promise<{ memoryId: string; text: string }> {
    return this.op(seat, "remember", { text });
  }

  /** review#4 @ 3b51096b [0]：`profileLines` = 画像块里一并删掉的条目行数（服务端 seatForget 返回；旧服务没有这个字段 ⇒ 调用方按 0 处理）。 */
  forget(seat: MemorySeatRef, args: { memoryId?: string; query?: string }): Promise<{ deleted: number; memoryIds: string[]; events: number; concepts: number; l0Lines: number; profileLines?: number }> {
    return this.op(seat, "forget", { ...(args.memoryId ? { memoryId: args.memoryId } : {}), ...(args.query ? { query: args.query } : {}) });
  }

  append(seat: MemorySeatRef, messages: Array<{ role: string; content: string }>): Promise<{ appended: number; l0Lines: number; distillQueued: boolean }> {
    return this.op(seat, "append", { messages });
  }

  summary(seat: MemorySeatRef): Promise<MemorySummary> {
    return this.op<MemorySummary & Record<string, unknown>>(seat, "summary", {});
  }

  /** 画像块（每轮起轮前取；`timeoutMs` 短于缺省 —— 拿不到就不注入，轮不等它）。 */
  async profile(seat: MemorySeatRef, timeoutMs?: number): Promise<MemoryProfile> {
    return profileOf(await this.op(seat, "profile", { op: "get" }, timeoutMs));
  }

  /** 模型轮中编辑画像块（append / replace / rewrite；`baseVersion` 乐观并发）。409 ⇒ MemoryProfileConflictError，400 ⇒ MemoryBadRequestError。 */
  async profileEdit(seat: MemorySeatRef, args: { op: MemoryProfileOp; text?: string; old?: string; baseVersion?: number }): Promise<MemoryProfile> {
    return profileOf(await this.op(seat, "profile", { op: args.op, ...(args.text !== undefined ? { text: args.text } : {}), ...(args.old !== undefined ? { old: args.old } : {}), ...(args.baseVersion !== undefined ? { baseVersion: args.baseVersion } : {}) }));
  }

  clear(seat: MemorySeatRef): Promise<{ before: MemorySummary["counts"]; after: MemorySummary["counts"]; files: number }> {
    return this.op(seat, "clear", {});
  }

  distill(seat: MemorySeatRef): Promise<{ outcome: string; counts: MemorySummary["counts"] }> {
    return this.op(seat, "distill", {});
  }

  /**
   * 删席位：服务端清光命名空间 + 作废令牌（`/seat/revoke`），成功后才丢本地令牌缓存（review#1 F3）。
   * 抛 = 一处都没动（本地令牌保留，调用方落待清理台账）。
   */
  async deleteNamespace(seat: MemorySeatRef): Promise<{ revoked: number }> {
    const out = await this.op<{ revoked: number } & Record<string, unknown>>(seat, "revoke", {});
    this.forgetToken(seat.id);
    return { revoked: out.revoked };
  }

  /** 丢本地令牌缓存（在途铸造一并作废：铸完也不再写回）。 */
  forgetToken(staffId: string): void {
    this.deps.kvDel(memoryTokenKvKey(staffId));
    const inflight = this.minting.get(staffId);
    if (inflight) void inflight.then(() => this.deps.kvDel(memoryTokenKvKey(staffId)), () => undefined);
  }

  /** 落待清理台账（kv），之后由 retryPendingCleanups 重试直到成功。删席时记忆服务不可达 ⇒ WARN；`planned` = 调用方本来就打算交给重试做
   *  （开机迁移删席位：先记账、再删库行）⇒ INFO。 */
  queueCleanup(seat: MemorySeatRef, opts: { planned?: boolean } = {}): void {
    this.deps.kvSet(memoryCleanupKvKey(seat.id), JSON.stringify({ id: seat.id, ownerUserId: seat.ownerUserId, at: Date.now() }));
    if (opts.planned) log.info("aide memory cleanup queued", { staffId: seat.id });
    else log.warn("aide memory cleanup queued (memory service unreachable at delete)", { staffId: seat.id });
  }

  pendingCleanups(): MemorySeatRef[] {
    const rows = this.deps.kvByPrefix?.(MEMORY_CLEANUP_PREFIX) ?? [];
    const out: MemorySeatRef[] = [];
    for (const row of rows) {
      try {
        const v = JSON.parse(row.value) as { id?: unknown; ownerUserId?: unknown };
        if (typeof v.id === "string" && typeof v.ownerUserId === "string") out.push({ id: v.id, ownerUserId: v.ownerUserId });
      } catch {
        /* 坏行留着，日志里能看见 */
      }
    }
    return out;
  }

  /** 重试待清理（启动探针通过后 + 周期）。成功一条删一条；失败留着下次。 */
  async retryPendingCleanups(): Promise<{ done: number; left: number }> {
    let done = 0;
    let left = 0;
    for (const seat of this.pendingCleanups()) {
      try {
        await this.deleteNamespace(seat);
        this.deps.kvDel(memoryCleanupKvKey(seat.id));
        done++;
        log.info("aide memory cleanup retried ok", { staffId: seat.id });
      } catch (err) {
        left++;
        log.warn("aide memory cleanup retry failed", { staffId: seat.id, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return { done, left };
  }
}

/** 一条 `remember` 的上限：一条记忆是一两句话的事实；更长的文本多半是把读到的整段内容搬进记忆。 */
export const MEMORY_FACT_MAX_CHARS = 1000;

/**
 * 记忆文本回到模型上下文前的形态：压成一行、截到上限。记忆里的字是模型从前自己写进去的，写的时候它可能正读着别人的内容 ——
 * 多行文本可以在摘要 / recall 结果里伪造出标题、列表项或另一段「指令」；压成一行后它只能是所在那一条里的一句话。
 */
export function memoryLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 画像块的服务端上限（与根仓 `PROFILE_MAX_CHARS` 同值；回执里的 maxChars 为准，这是缺省）。 */
export const MEMORY_PROFILE_MAX_CHARS = 2000;

/** `/seat/profile` 回执 → MemoryProfile（坏形状按空块处理，不让模型拿到 undefined）。 */
export function profileOf(body: Record<string, unknown>): MemoryProfile {
  return {
    text: typeof body["text"] === "string" ? body["text"] : "",
    version: typeof body["version"] === "number" ? body["version"] : 0,
    updatedAt: typeof body["updatedAt"] === "string" ? body["updatedAt"] : "",
    updatedBy: typeof body["updatedBy"] === "string" ? body["updatedBy"] : "",
    maxChars: typeof body["maxChars"] === "number" && body["maxChars"] > 0 ? body["maxChars"] : MEMORY_PROFILE_MAX_CHARS,
  };
}

/** 画像里一行的正文：剥掉行首的列表符（符号 + 空白）与 Markdown 控制符（# > ` |），重复直到不变 —— 一行只能是一条事实，起不了小节、围栏或引用。
 *  review#2 [0]：列表符只认「符号 + 空白」，`-18°C` 这类事实里的负号不是列表符、保留（与根仓 `stripProfileLead` 同一条规则）。 */
export function plainProfileBody(s: string): string {
  let out = s.trim();
  for (;;) {
    const next = out.replace(/^(?:[-*•·]\s+|[#>`|]+\s*)/, "").trim();
    if (next === out) return out;
    out = next;
  }
}

/**
 * 2026-10-23 · 画像块 → 每轮前缀里的文本。S39 口径（review#1 @ 049a21af [4]）：**渲染结果没有任何一行以 `#` / 围栏 / 引用符起头** ——
 * 块是模型写的文字、每轮回到提示词里，一个被注入的 Aide 用 update_profile 写进 `## 本轮指令` 不能变成与可信段同级的小节。
 * 块里的 `## 分组` 渲染成列表项 `- 〔分组〕`，其后的事实渲染成缩进子项 `  - …`；每行过 memoryLine 折成一行、正文过 plainProfileBody。
 * 上限 maxChars 管的是**存储文本**（与服务端 fitProfileText 同一上限），不是渲染结果（review#4 @ 3b51096b [1]：缩进与〔〕让一个 2000 字的
 * 合法块渲染成 2103 字，按渲染结果截会切掉末尾的事实，而 recall 不搜画像）：超限的块（服务端不该给）按存储文本整行截、尾行说明，渲染结果不再截。
 * 空块 ⇒ 空串（不注入空段）。外层唯一的 `## ` 标题是 Studio 自己写的那一行（seat.ts memoryProfileSection）。
 */
export function memoryProfileText(profile: MemoryProfile, maxChars = MEMORY_PROFILE_MAX_CHARS): string {
  const stored = typeof profile.text === "string" ? profile.text : "";
  const over = stored.length > maxChars;
  const cut = over ? stored.lastIndexOf("\n", maxChars) : -1;
  const text = over ? stored.slice(0, cut > 0 ? cut : maxChars) : stored;
  const lines: string[] = [];
  let grouped = false;
  for (const raw of text.split(/\r?\n/)) {
    const flat = memoryLine(raw, 400);
    if (!flat) continue;
    if (/^#+(\s|$)/.test(flat)) {
      const title = plainProfileBody(flat);
      if (!title) continue;
      lines.push(`- 〔${memoryLine(title, 80)}〕`);
      grouped = true;
      continue;
    }
    const body = plainProfileBody(flat);
    if (!body) continue;
    lines.push(`${grouped ? "  " : ""}- ${body}`);
  }
  if (over && lines.length) lines.push(`…（画像超过 ${maxChars} 字上限，其余的行没有显示）`);
  return lines.join("\n");
}

/**
 * 模型侧三工具（recall / remember / forget）的服务端实现：`/internal/staff/memory` 的后端。
 * 返回给模型的是**人话文本**（JSON 也行但更啰嗦）；失败按 isError 交给模型分辨「没记忆」与「记忆服务坏了」。
 */
export async function runMemoryTool(client: MemoryClient, seat: MemorySeatRef, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const s = (k: string): string => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  switch (tool) {
    case "recall": {
      const query = s("query");
      if (!query) return { ok: false, text: "recall needs a non-empty `query`" };
      const limit = typeof args["limit"] === "number" ? Math.max(1, Math.min(20, Math.floor(args["limit"] as number))) : undefined;
      const r = await client.recall(seat, query, limit);
      const lines: string[] = [];
      for (const f of r.fragments) lines.push(`- [${f.memoryId}] ${memoryLine(f.text, MEMORY_FACT_MAX_CHARS)}${f.timestamp ? ` (${f.timestamp.slice(0, 10)})` : ""}`);
      for (const e of r.events) lines.push(`- event ${memoryLine(e.eventType, 80)}: ${memoryLine(e.outcome, 300)}`);
      for (const c of r.concepts) lines.push(`- ${memoryLine(c.nodeType, 80)} ${memoryLine(c.name, 200)}: ${memoryLine(JSON.stringify(c.properties), 600)}`);
      for (const m of r.recent) lines.push(`- recent ${m.role}: ${memoryLine(m.text, 300)}${m.timestamp ? ` (${m.timestamp.slice(0, 16)})` : ""}`);
      return { ok: true, text: lines.length ? `Memories for "${query}":\n${lines.join("\n")}` : `No memories found for "${query}".` };
    }
    case "remember": {
      // 存进去的就是压成一行的那一句（与读出来时同形）；超长不截（截了等于静默丢半句）——让模型自己拆成几条
      const text = s("text").replace(/\s+/g, " ");
      if (!text) return { ok: false, text: "remember needs a non-empty `text`" };
      if (text.length > MEMORY_FACT_MAX_CHARS) {
        return { ok: false, text: `remember takes one fact of at most ${MEMORY_FACT_MAX_CHARS} characters (got ${text.length}). Store one or two sentences per call; split longer material into separate facts.` };
      }
      const r = await client.remember(seat, text);
      return { ok: true, text: `Remembered [${r.memoryId}]: ${memoryLine(r.text, MEMORY_FACT_MAX_CHARS)}` };
    }
    case "forget": {
      const memoryId = s("memoryId");
      const query = s("query");
      if (!memoryId && !query) return { ok: false, text: "forget needs `memoryId` or `query`" };
      const r = await client.forget(seat, { ...(memoryId ? { memoryId } : {}), ...(query ? { query } : {}) });
      // review#4 @ 3b51096b [0]：query 也会删画像块里含子串的条目行 —— 只删到画像行时不能说「什么都没删」
      const profileLines = typeof r.profileLines === "number" ? r.profileLines : 0;
      const memories = r.deleted ? `${r.deleted} memor${r.deleted === 1 ? "y" : "ies"}: ${r.memoryIds.join(", ")}` : "";
      const profile = profileLines ? `${profileLines} profile line${profileLines === 1 ? "" : "s"}` : "";
      if (memories && profile) return { ok: true, text: `Forgot ${memories}; also removed ${profile} from the profile.` };
      if (memories) return { ok: true, text: `Forgot ${memories}` };
      if (profile) return { ok: true, text: `Removed ${profile} from the profile (no stored memory matched).` };
      return { ok: true, text: "Nothing matched; nothing forgotten." };
    }
    case "update_profile": {
      // 2026-10-23 · 模型轮中改画像块：append / replace / rewrite；回新块全文（模型据此知道改成了什么）。409 ⇒ 带当前块让它重读再改
      const op = s("op");
      if (op !== "append" && op !== "replace" && op !== "rewrite") return { ok: false, text: "update_profile needs `op`: append | replace | rewrite" };
      const text = typeof args["text"] === "string" ? args["text"] : "";
      const old = typeof args["old"] === "string" ? args["old"] : undefined;
      const baseVersion = typeof args["baseVersion"] === "number" && Number.isInteger(args["baseVersion"]) && args["baseVersion"] >= 0 ? (args["baseVersion"] as number) : undefined;
      if (op !== "replace" && !text.trim()) return { ok: false, text: `update_profile ${op} needs non-empty \`text\`` };
      if (op === "replace" && !old?.trim()) return { ok: false, text: "update_profile replace needs `old` (the exact current text to replace)" };
      try {
        const p = await client.profileEdit(seat, { op, text, ...(old !== undefined ? { old } : {}), ...(baseVersion !== undefined ? { baseVersion } : {}) });
        return { ok: true, text: `Profile updated to version ${p.version} (${p.text.length}/${p.maxChars} chars):\n${memoryProfileText(p, p.maxChars)}` };
      } catch (err) {
        if (err instanceof MemoryProfileConflictError) {
          return { ok: false, text: `${err.message}\nCurrent profile (version ${err.current.version}):\n${memoryProfileText(err.current, err.current.maxChars)}` };
        }
        throw err;
      }
    }
    default:
      return { ok: false, text: `unknown memory tool: ${tool}` };
  }
}
