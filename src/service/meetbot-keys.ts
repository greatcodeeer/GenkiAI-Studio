/**
 * Teams 参会用的火山 key：平台按场建一把，会议结束收回（T351 方案 A，Ethan 2026-11-16）。
 *
 * 为什么：Studio 上的参会要一把火山 API key 直连火山（流式识别 + 语音合成）。平台那把长期 key 不下发。
 * 火山的新版 API Key 没有带过期时间的临时凭据，但有 key 管理接口。所以平台给每一场建一把专用 key，
 * Studio 只在内存里拿着它，会议结束平台把它停用再删除。泄露的 key 最多用到这一场结束后约 5 分钟。
 *
 * 火山 key 管理接口（2026-11-16 用真接口实测过，下面几条与文档不同的都以实测为准）：
 *   - `POST https://open.volcengineapi.com/?Action=<动作>&Version=2025-05-20`，服务 `speech_saas_prod`，地域 `cn-beijing`，
 *     用账号的 AK/SK 做 HMAC-SHA256 签名（签名头：content-type、host、x-content-sha256、x-date）。
 *   - `CreateAPIKey { ProjectName, Name }`：回执的 `Result.APIKey` 就是 key 的值（文档说不带）。不带 ID。名字可以重复。
 *   - `ListAPIKeys { ProjectName, PageNumber, PageSize }`：回明文、ID、`Disable`。缺省每页 10 条，`PageSize: 100` 可用。
 *   - `UpdateAPIKey { ProjectName, ID, Disable: true }`：要布尔值（文档示例里的字符串回 400）。停用后约 90 秒起被拒。
 *   - `DeleteAPIKey { ProjectName, ID }`：删除后约 4 到 5 分钟才被拒。所以收回 = 先停用、再删除。
 *   - 新 key 通常立刻可用（26 把里 24 把）。偶尔有一把建好后被火山拒（HTTP 401），至少持续 30 秒。
 *     所以签发时先用它做一次流式识别的握手（不送音频，不计费）：被拒 ⇒ 这一把收回，换一把，最多 3 把。
 * 平台的 IAM 用户只有这四个动作的权限（自定义策略 `GenkiAIMeetbotApiKeyManage`）。
 *
 * 记账：Studio 每次心跳报「已送去识别的音频秒数」（累计值）。平台把增量记到这个人本周的会议分钟（与会议转写同一格）。
 * 报上来的数不超过这一场已经过去的时间。额度用完 ⇒ 心跳回 `exceeded`，Studio 让机器人离会。
 *
 * 平台重启不结束进行中的会议：表只在内存里，重启后第一次心跳按 key 的名字认回这一场
 * （名字里有租户的指纹，别的租户认不走）。没人认的 `mb-` key 由清理程序删掉。
 * 重启后的一个租约期内表不全：这段时间签发前先到火山的列表里数这个租户还在场的 key，在场上限照样算数。
 *
 * 一次签发有总时限（`MEETBOT_GRANT_DEADLINE_MS`），比 Studio 那一发的等待短：平台先到时限，Studio 不会在平台还在建的时候放弃。
 * 回执没有送到（那一发已经断了）⇒ 这一把当场收回（`undelivered`）。
 *
 * key 的值只出现在两处：火山的回执、交给 Studio 的那一发回执。不进日志，不落盘。
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import https from "node:https";
import { createLayerLogger } from "../shared/logger.js";
import type { VoiceBudgetSnapshot, VoiceUsage, VoiceUsageKind } from "./voice-budget.js";
import type { VoiceIdentity } from "./voice-registry.js";

const log = createLayerLogger("meetbot-keys");

export const MEETBOT_KEY_PREFIX = "mb-";
/** Studio 多久报一次用量。 */
export const MEETBOT_BEAT_SEC = 60;
/** 这么久没有心跳 ⇒ 平台收回这一把（Studio 没了 / 通道断了）。 */
export const MEETBOT_LEASE_SEC = 300;
/** 一场的上限。到了就收回。 */
export const MEETBOT_MAX_SEC = 4 * 3600;
/** 额度用完后给 Studio 的收尾时间。过了还没交回 ⇒ 平台收回。 */
export const MEETBOT_EXCEEDED_GRACE_SEC = 120;
/** 一个租户同时在场的上限（与 Studio 自己的每台上限 `MEETBOT_MAX_SESSIONS` 同值）。 */
export const MEETBOT_MAX_GRANTS_PER_TENANT = 4;
/** 一个租户每小时能建多少把。 */
export const MEETBOT_GRANTS_PER_HOUR_PER_TENANT = 20;
/** 清理程序多久跑一次。 */
export const MEETBOT_SWEEP_MS = 60_000;
/** 没人认的 key 多久扫一次（要列出全部 key，比租约检查贵）。 */
export const MEETBOT_ORPHAN_SCAN_MS = 5 * 60_000;
/** 建好不到这么久的 key 不当作没人认的（建 key 的那一发可能还没回来）。 */
export const MEETBOT_ORPHAN_MIN_AGE_SEC = 120;
/** 一次签发最多建几把（新 key 被火山拒时换一把）。 */
export const MEETBOT_CREATE_ATTEMPTS = 3;
/**
 * 一次签发从头到尾的时限：数在场的、建 key、验 key、被拒时换一把，都算在里面。
 * Studio 那一发等 30 秒（`client/server/src/voice/platform.ts` 的 `MEETBOT_GRANT_TIMEOUT_MS`）。这里必须比它短。
 */
export const MEETBOT_GRANT_DEADLINE_MS = 20_000;
/** 剩下的时间不到这么多 ⇒ 不再换一把。 */
export const MEETBOT_GRANT_MIN_ATTEMPT_MS = 3_000;
/** 验一把新 key 最多等多久。 */
export const MEETBOT_PROBE_MS = 5_000;

/** 带 HTTP 语义的失败（memory-api 照 `status` / `code` 回）。 */
export class MeetbotKeyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly budget?: VoiceBudgetSnapshot,
  ) {
    super(message);
    this.name = "MeetbotKeyError";
  }
}

export interface VolcKeyRow {
  id: number;
  name: string;
  apiKey: string;
  disabled: boolean;
}

/** 火山的 key 管理接口（冒烟里换成假的）。 */
export interface VolcKeyAdmin {
  /** 建一把，交回 key 的值。`timeoutMs` = 这一发最多等多久（不给 ⇒ 接口自己的时限）。 */
  create(name: string, timeoutMs?: number): Promise<string>;
  /** 列出这个项目下全部的 key（翻完所有页）。 */
  list(): Promise<VolcKeyRow[]>;
  disable(id: number): Promise<void>;
  remove(id: number): Promise<void>;
}

export interface VolcKeyAdminConfig {
  accessKeyId: string;
  secretAccessKey: string;
  /** 火山的项目名。缺省 `default`。 */
  project?: string;
  region?: string;
  host?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const VOLC_OPENAPI_HOST = "open.volcengineapi.com";
const VOLC_KEY_SERVICE = "speech_saas_prod";
const VOLC_KEY_VERSION = "2025-05-20";
const VOLC_KEY_REGION = "cn-beijing";
const VOLC_CONTENT_TYPE = "application/json; charset=utf-8";
const VOLC_LIST_PAGE_SIZE = 100;
const VOLC_LIST_MAX_PAGES = 50;

const hmac = (key: Buffer | string, msg: string): Buffer => createHmac("sha256", key).update(msg, "utf8").digest();
const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** 一发签好名的请求头（导出给冒烟对着固定的时间验签名）。 */
export function volcSignedHeaders(cfg: { accessKeyId: string; secretAccessKey: string; region: string; host: string }, query: string, payload: string, at: Date): Record<string, string> {
  const xDate = at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const day = xDate.slice(0, 8);
  const payloadHash = sha256Hex(payload);
  const signedHeaders = "content-type;host;x-content-sha256;x-date";
  const canonicalHeaders = `content-type:${VOLC_CONTENT_TYPE}\nhost:${cfg.host}\nx-content-sha256:${payloadHash}\nx-date:${xDate}\n`;
  const canonicalRequest = ["POST", "/", query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${cfg.region}/${VOLC_KEY_SERVICE}/request`;
  const stringToSign = ["HMAC-SHA256", xDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(cfg.secretAccessKey, day), cfg.region), VOLC_KEY_SERVICE), "request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  return {
    "Content-Type": VOLC_CONTENT_TYPE,
    Host: cfg.host,
    "X-Date": xDate,
    "X-Content-Sha256": payloadHash,
    Authorization: `HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** 火山 key 管理接口的客户端。失败一律抛 `MeetbotKeyError(502, "meetbot_upstream")`，错误信息里没有 key 的值。 */
export function volcKeyAdmin(cfg: VolcKeyAdminConfig): VolcKeyAdmin {
  const host = cfg.host ?? VOLC_OPENAPI_HOST;
  const region = cfg.region ?? VOLC_KEY_REGION;
  const project = cfg.project ?? "default";
  const doFetch = cfg.fetchImpl ?? fetch;
  const call = async (action: string, body: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> => {
    const query = `Action=${encodeURIComponent(action)}&Version=${encodeURIComponent(VOLC_KEY_VERSION)}`;
    const payload = JSON.stringify({ ProjectName: project, ...body });
    const headers = volcSignedHeaders({ accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, region, host }, query, payload, new Date(cfg.now?.() ?? Date.now()));
    let status = 0;
    let parsed: Record<string, unknown> = {};
    try {
      const res = await doFetch(`https://${host}/?${query}`, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(Math.max(1, Math.min(cfg.timeoutMs ?? 15_000, timeoutMs ?? Infinity))) });
      status = res.status;
      parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    } catch (err) {
      throw new MeetbotKeyError(502, "meetbot_upstream", `Volcengine ${action} did not answer: ${err instanceof Error ? err.name : "error"}`);
    }
    if (status !== 200) {
      const meta = parsed["ResponseMetadata"] as Record<string, unknown> | undefined;
      const error = meta?.["Error"] as Record<string, unknown> | undefined;
      throw new MeetbotKeyError(502, "meetbot_upstream", `Volcengine ${action} failed: http ${status}${typeof error?.["Code"] === "string" ? ` ${error["Code"] as string}` : ""}`);
    }
    return (parsed["Result"] && typeof parsed["Result"] === "object" ? parsed["Result"] : {}) as Record<string, unknown>;
  };
  return {
    async create(name, timeoutMs) {
      const result = await call("CreateAPIKey", { Name: name }, timeoutMs);
      const value = typeof result["APIKey"] === "string" ? (result["APIKey"] as string) : "";
      if (!value) throw new MeetbotKeyError(502, "meetbot_upstream", "Volcengine CreateAPIKey returned no key value.");
      return value;
    },
    async list() {
      const rows: VolcKeyRow[] = [];
      for (let page = 1; page <= VOLC_LIST_MAX_PAGES; page++) {
        const result = await call("ListAPIKeys", { PageNumber: page, PageSize: VOLC_LIST_PAGE_SIZE });
        const items = Array.isArray(result["APIKeys"]) ? (result["APIKeys"] as unknown[]) : [];
        for (const item of items) {
          const o = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
          if (!o || typeof o["ID"] !== "number" || typeof o["Name"] !== "string") continue;
          rows.push({ id: o["ID"] as number, name: o["Name"] as string, apiKey: typeof o["APIKey"] === "string" ? (o["APIKey"] as string) : "", disabled: o["Disable"] === true });
        }
        const total = typeof result["TotalCount"] === "number" ? (result["TotalCount"] as number) : rows.length;
        if (items.length === 0 || rows.length >= total) break;
      }
      return rows;
    },
    async disable(id) {
      await call("UpdateAPIKey", { ID: id, Disable: true });
    },
    async remove(id) {
      await call("DeleteAPIKey", { ID: id });
    },
  };
}

/** 新 key 的验证结论。`unknown` = 没问到火山（网络、超时）：不拦签发。 */
export type VolcKeyVerdict = "ok" | "refused" | "unknown";

const VOLC_SPEECH_HOST = "openspeech.bytedance.com";
const VOLC_PROBE_PATH = "/api/v3/sauc/bigmodel_nostream";
const VOLC_PROBE_RESOURCE = "volc.seedasr.sauc.duration";

/**
 * 用这把 key 做一次流式识别的 WebSocket 握手，然后立刻断开。不送音频，不计费。
 * 101 ⇒ `ok`；401 / 403 ⇒ `refused`；别的状态、连不上、超时 ⇒ `unknown`。
 * 时限缺省 `MEETBOT_PROBE_MS`。签发时给的是它与这一次签发剩下的时间里较短的那个。
 */
export function probeVolcKey(apiKey: string, timeoutMs = MEETBOT_PROBE_MS): Promise<VolcKeyVerdict> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: VolcKeyVerdict): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const req = https.request({
      host: VOLC_SPEECH_HOST,
      port: 443,
      path: VOLC_PROBE_PATH,
      method: "GET",
      timeout: timeoutMs,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "X-Api-Key": apiKey,
        "X-Api-Resource-Id": VOLC_PROBE_RESOURCE,
        "X-Api-Connect-Id": randomUUID(),
        "X-Api-Request-Id": randomUUID(),
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      done("ok");
    });
    req.on("response", (res) => {
      res.resume();
      done(res.statusCode === 401 || res.statusCode === 403 ? "refused" : "unknown");
    });
    req.on("timeout", () => {
      req.destroy();
      done("unknown");
    });
    req.on("error", () => done("unknown"));
    req.end();
  });
}

/** 租户在 key 名字里的指纹：定长的十六进制，租户名里有什么字符都不会和别的租户混。 */
export function meetbotTenantTag(tenant: string): string {
  return sha256Hex(`meetbot-tenant:${tenant}`).slice(0, 12);
}

/** `mb-<租户指纹>-<建的时刻（秒）>-<随机>`。这个名字同时是这一场的 `grantId`。 */
export function meetbotKeyName(tenant: string, atMs: number, rand: string): string {
  return `${MEETBOT_KEY_PREFIX}${meetbotTenantTag(tenant)}-${Math.floor(atMs / 1000)}-${rand}`;
}

const KEY_NAME_RE = /^mb-([0-9a-f]{12})-(\d{9,11})-([0-9a-f]{12})$/;

/** 拆名字。不是本模块建的 ⇒ null。 */
export function parseMeetbotKeyName(name: string): { tenantTag: string; createdAtMs: number } | null {
  const m = KEY_NAME_RE.exec(name);
  return m ? { tenantTag: m[1]!, createdAtMs: Number(m[2]) * 1000 } : null;
}

/** `p` 在 `ms` 毫秒内没有结果 ⇒ 交回 `late()` 的结果（`late` 可以抛）。`p` 之后才到的结果没有人要，它的失败也不冒出来。 */
function within<T>(p: Promise<T>, ms: number, late: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(late());
      } catch (err) {
        reject(err);
      }
    }, Math.max(0, ms));
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface Grant {
  /** = key 的名字 */
  id: string;
  tenant: string;
  userKey: string;
  createdAt: number;
  lastBeatAt: number;
  /** 已经记到会议分钟的秒数。 */
  chargedSec: number;
  /** 额度用完的时刻（等 Studio 收尾）。 */
  exceededAt: number | null;
  /** 该收回了（原因）。收回失败时留在表里，下一轮清理再收。 */
  revoke: string | null;
}

export interface MeetbotLedger {
  snapshot(userKey: string, kind?: VoiceUsageKind): VoiceBudgetSnapshot;
  charge(userKey: string, usage: number | VoiceUsage): VoiceBudgetSnapshot;
}

export interface MeetbotGrantsDeps {
  admin: VolcKeyAdmin;
  ledger: MeetbotLedger;
  /** 验证新 key（`probeVolcKey`）。不给 ⇒ 不验证。`timeoutMs` = 这一次最多等多久。 */
  probe?: (apiKey: string, timeoutMs: number) => Promise<VolcKeyVerdict>;
  now?: () => number;
  /** 12 位十六进制（冒烟里给定值）。 */
  rand?: () => string;
  limits?: Partial<{ leaseSec: number; maxSec: number; exceededGraceSec: number; maxPerTenant: number; perHourPerTenant: number; orphanMinAgeSec: number; orphanScanMs: number; createAttempts: number; grantDeadlineMs: number; grantMinAttemptMs: number }>;
}

export interface MeetbotGrantWire {
  grantId: string;
  apiKey: string;
  beatSec: number;
  leaseSec: number;
  maxSec: number;
  budget: VoiceBudgetSnapshot;
}

export class MeetbotGrants {
  private readonly grants = new Map<string, Grant>();
  private readonly issued = new Map<string, number[]>();
  private readonly startedAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping: Promise<void> | null = null;
  private lastOrphanScan = 0;

  constructor(private readonly deps: MeetbotGrantsDeps) {
    this.startedAt = this.now();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private limit<K extends keyof NonNullable<MeetbotGrantsDeps["limits"]>>(k: K, fallback: number): number {
    return this.deps.limits?.[k] ?? fallback;
  }

  private get leaseMs(): number {
    return this.limit("leaseSec", MEETBOT_LEASE_SEC) * 1000;
  }

  /** 在场的数量（日志与冒烟用）。 */
  get size(): number {
    return this.grants.size;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), MEETBOT_SWEEP_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 重启前建的、还在场的 key 的名字。进程刚起来的一个租约期内表不全：那些场要等各自的下一次心跳才认回来（`owned`）。
   * 这段时间到火山的列表里找：名字带这个租户的指纹、没停用的。过了这一段，没认回来的都是孤儿，清理程序会删，表就是全部。
   */
  private async survivorNames(tenant: string): Promise<string[]> {
    if (this.now() - this.startedAt > this.leaseMs) return [];
    const tag = meetbotTenantTag(tenant);
    return (await this.deps.admin.list()).filter((r) => !r.disabled && parseMeetbotKeyName(r.name)?.tenantTag === tag).map((r) => r.name);
  }

  /**
   * 给这一场建一把 key。额度用完 ⇒ 402；这个租户在场的太多 / 建得太频繁 ⇒ 429；火山不通、超过总时限 ⇒ 502。
   * 总时限按真实时间算（等的是真的网络），不按可拨的时钟。
   */
  async grant(id: VoiceIdentity): Promise<MeetbotGrantWire> {
    const budget = this.deps.ledger.snapshot(id.userKey, "meeting");
    if (budget.exceeded) throw new MeetbotKeyError(402, "voice_budget", "This week's meeting minutes are used up.", budget);
    const deadlineMs = this.limit("grantDeadlineMs", MEETBOT_GRANT_DEADLINE_MS);
    const startedReal = Date.now();
    const left = (): number => deadlineMs - (Date.now() - startedReal);
    const tooSlow = (what: string) => (): never => {
      throw new MeetbotKeyError(502, "meetbot_upstream", `Volcengine ${what} did not answer in time.`);
    };
    const survivors = await within(this.survivorNames(id.tenant), left(), tooSlow("ListAPIKeys"));
    // 从这里到登记进表之间没有 await：同时到的几发各自数到前一发登记的那一场，在场上限不会被并发挤过去
    const now = this.now();
    let active = 0;
    for (const g of this.grants.values()) if (g.tenant === id.tenant && !g.revoke) active++;
    for (const name of survivors) if (!this.grants.has(name)) active++;
    const maxPerTenant = this.limit("maxPerTenant", MEETBOT_MAX_GRANTS_PER_TENANT);
    if (active >= maxPerTenant) throw new MeetbotKeyError(429, "meetbot_capacity", `This Space already has ${maxPerTenant} meeting bots running.`);
    const recent = (this.issued.get(id.tenant) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= this.limit("perHourPerTenant", MEETBOT_GRANTS_PER_HOUR_PER_TENANT)) {
      this.issued.set(id.tenant, recent);
      throw new MeetbotKeyError(429, "meetbot_rate_limit", "Too many meeting bots were started in the last hour. Try again later.");
    }
    recent.push(now);
    this.issued.set(id.tenant, recent);
    const attempts = this.limit("createAttempts", MEETBOT_CREATE_ATTEMPTS);
    const minAttemptMs = this.limit("grantMinAttemptMs", MEETBOT_GRANT_MIN_ATTEMPT_MS);
    for (let attempt = 1; ; attempt++) {
      const name = meetbotKeyName(id.tenant, now, this.deps.rand?.() ?? randomBytes(6).toString("hex"));
      // 先登记再建：建 key 的这一发在途时清理程序不会把它当成没人认的
      const grant: Grant = { id: name, tenant: id.tenant, userKey: id.userKey, createdAt: now, lastBeatAt: now, chargedSec: 0, exceededAt: null, revoke: null };
      this.grants.set(name, grant);
      let apiKey: string;
      try {
        const ms = left();
        apiKey = await within(this.deps.admin.create(name, ms), ms, tooSlow("CreateAPIKey"));
      } catch (err) {
        // 建没建成不知道（超过时限的那一发之后可能建成）：留给清理程序按名字收（表里标成该收回）
        grant.revoke = "create failed";
        log.warn({ tenant: id.tenant, grantId: name, err: err instanceof Error ? err.message : String(err) }, "meetbot key was not created");
        throw err;
      }
      // 验 key 不超过剩下的时间。没时间了 ⇒ 不验，照常签发（与问不到火山同一个结论）
      const probeMs = Math.min(MEETBOT_PROBE_MS, left());
      const unknown = (): VolcKeyVerdict => "unknown";
      const verdict: VolcKeyVerdict = this.deps.probe && probeMs > 0 ? await within(this.deps.probe(apiKey, probeMs).catch(unknown), probeMs, unknown) : "unknown";
      if (verdict !== "refused") {
        log.info({ tenant: id.tenant, grantId: name, active: active + 1, attempt, verified: verdict === "ok", ms: Date.now() - startedReal }, "meetbot key issued");
        return { grantId: name, apiKey, beatSec: MEETBOT_BEAT_SEC, leaseSec: this.limit("leaseSec", MEETBOT_LEASE_SEC), maxSec: this.limit("maxSec", MEETBOT_MAX_SEC), budget };
      }
      // 火山不认这把新 key：收回它，换一把（剩下的时间够才换）
      grant.revoke = "refused by the speech service";
      log.warn({ tenant: id.tenant, grantId: name, attempt, attempts, leftMs: Math.round(left()) }, "new meetbot key was refused by the speech service");
      if (attempt >= attempts || left() < minAttemptMs) {
        void this.sweep();
        throw new MeetbotKeyError(502, "meetbot_upstream", "The speech service did not accept a new key. Try again in a moment.");
      }
    }
  }

  /** 签发的回执没有送到（Studio 那一发已经断了）：这一把没有人拿到，当场收回。收回失败不抛（清理程序接着收）。 */
  async undelivered(grantId: string): Promise<void> {
    const g = this.grants.get(grantId);
    if (!g || g.revoke) return;
    g.revoke = "not delivered";
    log.warn({ tenant: g.tenant, grantId, ageMs: this.now() - g.createdAt }, "meetbot key was issued but the reply could not be delivered; withdrawing it");
    await this.sweep();
    if (this.grants.has(grantId)) await this.sweep();
  }

  /** 这一场是不是这个租户的。表里没有（平台重启过）⇒ 按名字到火山认回来。认不回 ⇒ 404。 */
  private async owned(id: VoiceIdentity, grantId: string, seconds: number): Promise<Grant> {
    const known = this.grants.get(grantId);
    if (known) {
      if (known.tenant !== id.tenant) throw new MeetbotKeyError(404, "meetbot_grant_gone", "This meeting key is not known.");
      return known;
    }
    const parsed = parseMeetbotKeyName(grantId);
    if (!parsed || parsed.tenantTag !== meetbotTenantTag(id.tenant)) throw new MeetbotKeyError(404, "meetbot_grant_gone", "This meeting key is not known.");
    const rows = await this.deps.admin.list();
    if (!rows.some((r) => r.name === grantId && !r.disabled)) throw new MeetbotKeyError(404, "meetbot_grant_gone", "This meeting key was withdrawn.");
    const again = this.grants.get(grantId);
    if (again) return again;
    const now = this.now();
    // 重启前已经记过的数不知道：从这一次报的数起算，不重复记（最多少记一个心跳间隔）。
    // 起点和 `settle` 一样不超过这一场已经过去的时间：否则认回时报一个很大的数，这一场之后的用量就都记不上了。
    // 建的时刻取自名字，名字要在火山的列表里对得上，Studio 改不了
    const baseline = Math.min(Math.max(0, Number.isFinite(seconds) ? seconds : 0), (now - parsed.createdAtMs) / 1000 + 30);
    const adopted: Grant = { id: grantId, tenant: id.tenant, userKey: id.userKey, createdAt: parsed.createdAtMs, lastBeatAt: now, chargedSec: baseline, exceededAt: null, revoke: null };
    this.grants.set(grantId, adopted);
    log.info({ tenant: id.tenant, grantId, baselineSec: Math.round(adopted.chargedSec) }, "meetbot key adopted after a platform restart");
    return adopted;
  }

  /** 把增量记到会议分钟。报的数不超过这一场已经过去的时间（多给 30 秒的余量）。 */
  private settle(g: Grant, seconds: number): VoiceBudgetSnapshot {
    const elapsed = (this.now() - g.createdAt) / 1000 + 30;
    const total = Math.min(Math.max(0, Number.isFinite(seconds) ? seconds : 0), elapsed);
    const delta = total - g.chargedSec;
    if (delta <= 0) return this.deps.ledger.snapshot(g.userKey, "meeting");
    g.chargedSec = total;
    return this.deps.ledger.charge(g.userKey, { kind: "meeting", seconds: delta });
  }

  /** 心跳：续租约、记用量。`exceeded` ⇒ Studio 该让机器人离会并交回。 */
  async beat(id: VoiceIdentity, grantId: string, seconds: number): Promise<{ exceeded: boolean; budget: VoiceBudgetSnapshot }> {
    const g = await this.owned(id, grantId, seconds);
    if (g.revoke) throw new MeetbotKeyError(404, "meetbot_grant_gone", "This meeting key was withdrawn.");
    g.lastBeatAt = this.now();
    const budget = this.settle(g, seconds);
    if (budget.exceeded && g.exceededAt === null) {
      g.exceededAt = this.now();
      log.info({ tenant: g.tenant, grantId, chargedSec: Math.round(g.chargedSec) }, "meetbot meeting minutes used up");
    }
    return { exceeded: budget.exceeded, budget };
  }

  /** 这一场结束：记最后一段用量，收回 key。收回失败不抛（清理程序接着收）。 */
  async release(id: VoiceIdentity, grantId: string, seconds: number): Promise<{ budget: VoiceBudgetSnapshot }> {
    const g = await this.owned(id, grantId, seconds);
    const budget = this.settle(g, seconds);
    g.revoke ??= "released";
    log.info({ tenant: g.tenant, grantId, chargedSec: Math.round(g.chargedSec), ms: this.now() - g.createdAt }, "meetbot key released");
    await this.sweep();
    // 进来时已经有一轮清理在跑（它没看到这一场）：再跑一轮
    if (this.grants.has(grantId)) await this.sweep();
    return { budget };
  }

  /** 清理：租约过期、超过单场上限、额度用完没交回的标成该收回；该收回的和没人认的 `mb-` key 停用再删除。 */
  sweep(): Promise<void> {
    this.sweeping ??= this.sweepNow().finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private async sweepNow(): Promise<void> {
    const now = this.now();
    const maxMs = this.limit("maxSec", MEETBOT_MAX_SEC) * 1000;
    const graceMs = this.limit("exceededGraceSec", MEETBOT_EXCEEDED_GRACE_SEC) * 1000;
    for (const g of this.grants.values()) {
      if (g.revoke) continue;
      if (now - g.lastBeatAt > this.leaseMs) g.revoke = "lease expired";
      else if (now - g.createdAt > maxMs) g.revoke = "session limit";
      else if (g.exceededAt !== null && now - g.exceededAt > graceMs) g.revoke = "minutes used up";
      if (g.revoke && g.revoke !== "released") log.warn({ tenant: g.tenant, grantId: g.id, why: g.revoke, chargedSec: Math.round(g.chargedSec) }, "meetbot key withdrawn by the platform");
    }
    const toRevoke = new Set<string>();
    for (const g of this.grants.values()) if (g.revoke) toRevoke.add(g.id);
    // 进程刚起来的一个租约期内不扫没人认的：在场的 Studio 要先有机会用心跳把它们认回去
    const orphanScan = now - this.startedAt > this.leaseMs && now - this.lastOrphanScan >= this.limit("orphanScanMs", MEETBOT_ORPHAN_SCAN_MS);
    if (toRevoke.size === 0 && !orphanScan) return;
    let rows: VolcKeyRow[];
    try {
      rows = await this.deps.admin.list();
    } catch (err) {
      log.warn({ pending: toRevoke.size, err: err instanceof Error ? err.message : String(err) }, "meetbot key sweep could not list keys");
      return;
    }
    if (orphanScan) this.lastOrphanScan = now;
    const minAgeMs = this.limit("orphanMinAgeSec", MEETBOT_ORPHAN_MIN_AGE_SEC) * 1000;
    const failed = new Set<string>();
    let orphans = 0;
    for (const row of rows) {
      if (!row.name.startsWith(MEETBOT_KEY_PREFIX)) continue;
      const mine = toRevoke.has(row.name);
      if (!mine) {
        if (!orphanScan || this.grants.has(row.name)) continue;
        const parsed = parseMeetbotKeyName(row.name);
        if (parsed && now - parsed.createdAtMs < minAgeMs) continue;
        orphans++;
      }
      try {
        // 停用约 90 秒生效，删除约 5 分钟：两步都做
        if (!row.disabled) await this.deps.admin.disable(row.id);
        await this.deps.admin.remove(row.id);
      } catch (err) {
        failed.add(row.name);
        log.warn({ grantId: row.name, orphan: !mine, err: err instanceof Error ? err.message : String(err) }, "meetbot key was not withdrawn; the next sweep retries");
      }
    }
    for (const name of toRevoke) if (!failed.has(name)) this.grants.delete(name);
    if (orphans > 0) log.info({ orphans, failed: failed.size }, "meetbot keys without a session were deleted");
  }
}
