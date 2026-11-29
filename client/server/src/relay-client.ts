/**
 * RelayHostClient（T109 面B 主机侧）—— team 主机的出向长连注册。
 *
 * 主机拨出、云不入站：一条 WS 到 relay `/register`，hello 验身后服务隧道帧：
 *   req → 回环打到本机 Studio HTTP（headers 原样、Host=租户域，Studio 公网口径据此成立）
 *   ws.open/msg/close → 回环开本机 WS 并双向泵
 *   apns.send / apns.register → 通用 iOS 推送经云（Ethan 专属 APNs 不走这里——push.ts
 *     只在 cfg.relay 存在且未配本地 APNs 凭据时把通知交给本客户端）
 * 断线指数退避重连（云重启/网络抖动自愈——rubric R2④⑥ 的主机半边）；重连后重放
 * apns token 登记（云无状态，登记表随连接生灭）。
 * 2026-10-20 · 读看门狗：relay 每 45 s 发一帧 ping，`silenceMs`（缺省 115 s）里一帧都没听见就 terminate 走重连 ——
 * 半开链路（NAT 表项掉、对端没发 FIN）写不出错，只靠 close 事件 Studio 会一直以为连着。握手限时 20 s。
 */
import { request as httpRequest } from "node:http";
import { WebSocket } from "ws";
import { createLogger } from "./log.js";
import { RELAY_PROOF_HEADER, relayProof } from "./relay-proof.js";
import { PORTAL_USER_HEADER, SPACE_GONE_CLOSE_CODE, type AgentUpdateView } from "@genkiai-studio/shared/types";
import type { HostStats } from "@genkiai-studio/shared/host-stats";

const log = createLogger("relay-client");

/** relay 那一跳替我们等上游的上限。**与 `client/relay/src/protocol.ts` 的 `clampMemoryForwardTimeout` 同值同区间**
 *  （协议在两边各留一份手抄副本，见下方注释）——单人口述转写会显式抬到几十秒，其余记忆操作走缺省 15 s。 */
const MEMORY_FORWARD_TIMEOUT_MS_DEFAULT = 15_000;
const MEMORY_FORWARD_TIMEOUT_MS_MAX = 150_000;
const clampMemoryForwardTimeout = (ms: unknown): number =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(Math.max(Math.round(ms), 1_000), MEMORY_FORWARD_TIMEOUT_MS_MAX) : MEMORY_FORWARD_TIMEOUT_MS_DEFAULT;

/** 2026-09-21 · 翻译代调那一跳的等待上限。**与 `client/relay/src/protocol.ts` 的 `clampTranslateTimeout` 同值同区间**。 */
const TRANSLATE_TIMEOUT_MS_DEFAULT = 20_000;
const TRANSLATE_TIMEOUT_MS_MAX = 120_000;
const clampTranslateTimeout = (ms: unknown): number =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(Math.max(Math.round(ms), 1_000), TRANSLATE_TIMEOUT_MS_MAX) : TRANSLATE_TIMEOUT_MS_DEFAULT;

/** 2026-09-23 · Jev 代调那一跳的等待区间。**与 `client/relay/src/protocol.ts` 的 `clampJevTimeout` 同值同区间**。 */
const JEV_TIMEOUT_MS_DEFAULT = 5_000;
const JEV_TIMEOUT_MS_MIN = 250;
const JEV_TIMEOUT_MS_MAX = 15_000;
const clampJevTimeout = (ms: unknown): number =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(Math.max(Math.round(ms), JEV_TIMEOUT_MS_MIN), JEV_TIMEOUT_MS_MAX) : JEV_TIMEOUT_MS_DEFAULT;

/** 2026-10-20 · 多久听不见 relay 就判这条隧道死了。relay 每 `KEEPALIVE_MS`（45 s）发一帧 ping、112.5 s 不回 pong 判死
 *  （`client/relay/src/server.ts` sweepKeepAlive）；这边取 115 s：掉两帧 ping 仍在窗内，两侧几乎同时放手。 */
export const RELAY_SILENCE_MS = 115_000;
/** 拨号到 upgrade 完成的上限（TCP SYN 没人应时不等系统的连接超时）。genkiai-assist 拨 Studio 同值。 */
const RELAY_HANDSHAKE_TIMEOUT_MS = 20_000;
/** relay 重启（pm2 restart）时以这个码关隧道。**与 `client/relay/src/protocol.ts` 的 `RELAY_RESTART_CLOSE_CODE` 同值**。 */
const RELAY_RESTART_CLOSE_CODE = 1012;

/** 5-2 · 通用 APNs token 内存登记表的防御性封顶：db 侧已按 20/人 收口，这里只防这个重放用的 Set 无界增长 —— 超出就逐出最旧的（Set 保留插入序）。 */
const APNS_TOKEN_SET_CAP = 4000;

/** 2026-09-23 · jev.req 的回执（status 0 = relay 没能到达 Jev / 断连 / 超时 / relay 不支持；2xx 才有 answers）。 */
export interface RelayJevReply {
  status: number;
  answers?: unknown;
  model?: string;
  inputTokens?: number;
  error?: string;
}

/** 2026-09-21 · translate.req 的回执（status 0 = relay 没能到达翻译网关 / 断连 / 超时；2xx 才有 content）。 */
export interface RelayTranslateReply {
  status: number;
  content?: string;
  finishReason?: string;
  error?: string;
}

/** 2026-10-25 · `gateway.key.req` 的回执：成功带明文 key（只此一次，调用方当场落 `model-config.json`）；失败带机器码
 *  （relay gateway.ts `GatewayErrorCode` ∪ 本端三个：`relay_disconnected` / `relay_unsupported` / `relay_timeout`）。 */
export type RelayGatewayKeyReply = { ok: true; key: string; keyId: string; grantedUsd: number } | { ok: false; error: string };
/** 2026-10-25 · `gateway.usage.req` 的回执：`spentUsd` null = Vercel 还没有这把 key 的计量。 */
export type RelayGatewayUsageReply = { ok: true; keyId: string; grantedUsd: number; spentUsd: number | null } | { ok: false; error: string };
/** 开 key：第一把一发 Vercel（relay 侧 15 s 超时）；**重开**路最长 = 收旧 key + 等计量落定 30 s + 问已花 + 开新 key（三发 Vercel 各 15 s）≈ 75 s ——
 *  本端必须等得比它久：明文只回一次，等不到就丢了这把 key（下次只能再重开、占掉每天 3 次里的一次）。 */
export const GATEWAY_KEY_TIMEOUT_MS = 90_000;
export const GATEWAY_USAGE_TIMEOUT_MS = 20_000;

/** hello.ok 的 `gateway` 位：`{ giftUsd }`（正数）才算；别的形状 ⇒ null（当没有）。 */
export function gatewayCapOf(raw: unknown): { giftUsd: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const gift = (raw as Record<string, unknown>)["giftUsd"];
  return typeof gift === "number" && Number.isFinite(gift) && gift > 0 ? { giftUsd: gift } : null;
}

/** 2026-10-10 · Assistant 邮箱（research/asst-mailbox-plan-2026-10-10.md §14.1）：`mail.res` 回执。
 *  `uncertain` 只由本端置位：帧已发出、回执没等到（超时 / 半路断连）—— relay 那边可能已经做完，调用方别当「没做」收场。 */
export type RelayMailResult =
  | { ok: true; address?: string; ruleId?: string; messageId?: string; name?: string; previousName?: string | null }
  | { ok: false; code: string; message: string; uncertain?: boolean };

/** 2026-10-10 · relay 投来的一封信（`mail.in`）：raw = base64 原文；没 ack 每 60 s 重发、hello 后先重放积压。 */
export interface RelayMailInbound {
  id: string;
  userId: string;
  to: string;
  from: string;
  receivedAt: number;
  raw: string;
}

/** `mail.register` / `mail.release` / `mail.send` 三种请求帧（不含 id —— id 由本端编）。 */
export type RelayMailRequest =
  | { t: "mail.register"; userId: string; local: string; name?: string }
  | { t: "mail.release"; userId: string }
  | { t: "mail.send"; userId: string; from: string; to: string[]; subject: string; text: string; inReplyTo?: string };

/** 邮箱请求在本端等多久：relay 那一跳打 Cloudflare 15 s 超时、不重试，本端再宽 5 s（同 memoryRequest 的口径：先超时的应是上游）。 */
const MAIL_REQUEST_TIMEOUT_MS = 20_000;

/** 与 relay/src/protocol.ts 同一线协议（手抄最小副本 —— relay 可独立仓，不作包依赖；
 *  两边都以 proto:1 冻结，改协议 = 升 proto 版本双边同改）。 */
interface TunnelReq {
  t: "req";
  id: string;
  method: string;
  path: string;
  headers: Record<string, string | string[]>;
  body?: string;
}
interface TunnelWsOpen {
  t: "ws.open";
  id: string;
  path: string;
  headers: Record<string, string | string[]>;
}

export interface RelayClientConfig {
  /** wss://relay.example[:port]/register */
  url: string;
  tenant: string;
  hostKey: string;
  /** 本机 Studio HTTP 端口（回环打入） */
  localPort: number;
  /** 读看门狗的窗（缺省 `RELAY_SILENCE_MS`；冒烟压到秒级） */
  silenceMs?: number;
}

/** RFC 6455 可主动发送的 close code（ws 库同口径校验）；协议帧透传来的原始 code 可能是
 *  1005/1006/1015 等保留码，直接发送会抛 TypeError —— 非法一律降级 1000。 */
export function sanitizeCloseCode(code: number): number {
  const valid = (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
  return valid ? code : 1000;
}

/** 通用 APNs 经云的发送回执。`dead` = 云侧判定的终态失效 token，主机应 purge 出库。 */
export interface ApnsRelayResult {
  ok: number;
  failed: number;
  errors: string[];
  dead: string[];
}

/** T157 · 主机 → relay 的 status 帧载荷（与 relay/src/protocol.ts 的 `status` 同形；手抄副本纪律同上）。 */
/** 2026-10-23 · Notify 同步载荷（与 relay protocol.ts 的 `notify.sync` 帧同形，手抄副本纪律同 HostPlan）。 */
export interface NotifySyncPayload {
  users: Array<{ email: string; name: string; apns: string[]; web: Array<{ endpoint: string; p256dh: string; auth: string }> }>;
  apnsTopic?: string;
  vapid?: { publicKey: string; privateJwk: { kty: "EC"; crv: "P-256"; d: string; x: string; y: string } };
  /** 这个 Space 在目录里的地址（relay 只拿它与自己按规范域推出的比对；载荷里的 `space.url` 是 relay 推的） */
  spaceUrl?: string;
}

/** 2026-10-23 · `notify.sync.ok` 回执里这台 Studio 铸 notify token 用的钥匙（relay 铸、每 tenant 一枚）；`tenant` = relay 眼里这台的名字。 */
export interface NotifyGrant {
  tenant: string;
  secret: string;
}

export interface HostStatusFrame {
  version: string;
  targetVersion: string | null;
  activeAutoRuns: number;
  activeChats: number;
  updateState: string;
  updateDetail?: string;
  /** 4-6 · 拆分形态（控制机上的槽位）才带：工作机链路在不在 + 接入端在跑的打包 sha（链路不在 ⇒ null）+ AgentUpdater 的状态 —— Push updates 第三步的进度（relay release.ts）。 */
  agent?: { online: boolean; sha: string | null; update: AgentUpdateView["state"] | null };
  /** T285 · 这台机器（槽位所在的控制机 / 经典租户机）的 CPU / 内存 / 硬盘读数；还没采到 ⇒ 缺席。relay 收到先验形状，进 `/admin/tenants` 行的 `studioHost` */
  host?: HostStats;
  /** T285 · 拆分形态：工作机的读数（接入端 `machine.stats`）；没有 ⇒ 缺席。进行的 `workerHost` */
  worker?: HostStats;
}

/**
 * 2026-09-13 · relay `hello.ok` 下发的档位（与 `client/relay/src/plan.ts` 的 `HostPlanWire` 同形；手抄副本纪律同上）。
 * null = 目录里没有这条记录（静态租户）/ 老 relay 没这一位 ⇒ 这台 Studio **不设上限**（母舰同理：根本没有 relay）。
 * 消费者：邀请入口的成员上限（http.ts）、run-gate 的存储含量、`/api/meta` 的展示。语音额度由平台执行，这里只展示。
 */
export interface HostPlan {
  tier: "standard" | "pro";
  name: string;
  members: number;
  storageGb: number;
  callMinutesPerWeek: number;
  meetingMinutesPerWeek: number;
}

/** 帧里的 plan → HostPlan；任何一格不是正整数就整份不认（计费数字不许半截生效）。 */
export function hostPlanOf(raw: unknown): HostPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const tier = p["tier"] === "pro" ? "pro" : p["tier"] === "standard" ? "standard" : null;
  if (!tier) return null;
  const num = (k: string): number | null => (typeof p[k] === "number" && Number.isInteger(p[k]) && (p[k] as number) > 0 ? (p[k] as number) : null);
  const members = num("members");
  const storageGb = num("storageGb");
  const callMinutesPerWeek = num("callMinutesPerWeek");
  const meetingMinutesPerWeek = num("meetingMinutesPerWeek");
  if (members === null || storageGb === null || callMinutesPerWeek === null || meetingMinutesPerWeek === null) return null;
  return { tier, name: typeof p["name"] === "string" && p["name"] ? (p["name"] as string) : tier === "pro" ? "Pro" : "Standard", members, storageGb, callMinutesPerWeek, meetingMinutesPerWeek };
}

export class RelayHostClient {
  private ws: WebSocket | null = null;
  /** T157 · 状态上报的取数口（main.ts 接线）；未接 = 不发 status 帧（老形态） */
  private statusProvider: (() => HostStatusFrame) | null = null;
  /** T157 · relay 推动「立刻检测一次」的处理器（自更新器接线） */
  private updateCheckHandler: ((opts: { force: boolean; reason: string | null }) => void) | null = null;
  /** T226 · 成员担保的取数口（member-sync 接线）：该被门户担保的邮箱全集（T239：属于至少一个 team 的已注册用户 ∪ 有效未认领邀请）。未接 = 不发 members 帧。 */
  private membersProvider: (() => string[]) | null = null;
  /** 2026-10-23 · Notify 登记簿的取数口（notify-sync 接线）；未接 = 不发 notify.sync。 */
  private notifyProvider: (() => NotifySyncPayload) | null = null;
  private notifyIdsHandler: ((ids: Record<string, string>, grant: NotifyGrant | null) => void) | null = null;
  /** 最近一次 hello.ok 的 notify 能力位（缺席 = 老 relay ⇒ null：不发 notify.sync）。 */
  relayNotify: boolean | null = null;
  private closed = false;
  private backoffMs = 1_000;
  private localWs = new Map<string, WebSocket>();
  /** 本机 WS 尚未 open 期间到达的浏览器帧（open 即冲刷；见 ws.msg 分支的竞态注释） */
  private pendingWsMsgs = new Map<string, Array<string | Buffer>>();
  private apnsTokens = new Set<string>();
  private apnsWaiters = new Map<string, (r: ApnsRelayResult) => void>();
  private seq = 0;
  /** 最近一次 hello.ok 下发的共享 OAuth 回调地址（auth.ts 构造 redirect_uri 用） */
  oauthCallback: string | null = null;
  /** 2026-09-13 · 最近一次 hello.ok 下发的档位（见 HostPlan）。连上之前 / 老 relay ⇒ null（不设上限）。 */
  plan: HostPlan | null = null;
  connected = false;
  /** 2026-10-10 · 最近一次 hello.ok 下发的基域（邮箱地址 = `<local>@<tenant>.<baseDomain>`）。连上之前 ⇒ null。 */
  baseDomain: string | null = null;

  constructor(private cfg: RelayClientConfig) {}

  start(): void {
    this.closed = false;
    this.dial();
  }

  stop(): void {
    this.closed = true;
    this.ws?.terminate();
    for (const ws of this.localWs.values()) ws.terminate();
    this.localWs.clear();
  }

  /** 通用 APNs：token 登记（断线重连后自动重放）。 */
  registerApnsToken(token: string): void {
    this.apnsTokens.add(token);
    // 5-2 · 防御性封顶：超出就从最旧的开始逐出（Set 按插入序迭代）。db 层已是主收口，这里只防内存无界。
    while (this.apnsTokens.size > APNS_TOKEN_SET_CAP) {
      const oldest = this.apnsTokens.values().next().value;
      if (oldest === undefined) break;
      this.apnsTokens.delete(oldest);
    }
    this.send({ t: "apns.register", token });
  }

  unregisterApnsToken(token: string): void {
    this.apnsTokens.delete(token);
    this.send({ t: "apns.unregister", token });
  }

  /** 通用 APNs：经云发送。断连时立即失败（云宕机不该无限攒通知——本地降级由调用方决定）。 */
  sendApns(tokens: string[], payload: Record<string, unknown>, pushType?: string): Promise<ApnsRelayResult> {
    if (!this.connected) return Promise.resolve({ ok: 0, failed: tokens.length, errors: ["relay disconnected"], dead: [] });
    const id = `a${++this.seq}`;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.apnsWaiters.delete(id)) resolvePromise({ ok: 0, failed: tokens.length, errors: ["relay apns timeout"], dead: [] });
      }, 20_000);
      this.apnsWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ t: "apns.send", id, tokens, payload, ...(pushType ? { pushType } : {}) });
    });
  }

  private send(frame: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  /** T237 · 记忆请求的等待表（id → 回执）。 */
  private memoryWaiters = new Map<string, (r: { status: number; body: unknown }) => void>();

  /**
   * T237 · 经 relay 到平台记忆服务的一发请求（租户 Space 的记忆通道）。
   * 这条连接本身就是已验钥的租户身份：relay 收到帧后自己给平台加 relay 秘密 + 租户名，我们不持有、也不能指定任何一样。
   * 断连 ⇒ status 0（调用方判为「记忆服务不可达」）；超时 15s。
   */
  memoryRequest(req: { method: "GET" | "POST"; path: string; body?: unknown; auth?: string; timeoutMs?: number }): Promise<{ status: number; body: unknown }> {
    if (!this.connected) return Promise.resolve({ status: 0, body: { ok: false, error: "relay disconnected" } });
    const id = `m${++this.seq}`;
    // 本端等待要比 relay 那一跳更宽松一点（relay 自己也 clamp 同一个值）：先超时的应该是上游那一端，
    // 否则我们已经放弃、relay 还在等，回执回来无人认领。
    const upstreamMs = clampMemoryForwardTimeout(req.timeoutMs);
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.memoryWaiters.delete(id)) resolvePromise({ status: 0, body: { ok: false, error: "relay memory timeout" } });
      }, upstreamMs + 5_000);
      this.memoryWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ t: "memory.req", id, method: req.method, path: req.path, ...(req.body !== undefined ? { body: req.body } : {}), ...(req.auth ? { auth: req.auth } : {}), ...(req.timeoutMs ? { timeoutMs: upstreamMs } : {}) });
    });
  }

  /** 2026-09-21 · 「首次注册成功后跑一次」的回调（hello.ok 时清空）。 */
  private registeredOnce: Array<() => void> = [];

  /** 2026-09-21 · 首次 hello.ok 之后跑一次（已注册则立刻跑）。给「要经隧道才做得成」的启动期工作用 ——
   *  翻译的罐头通告预热在租户 Space 上要经 relay，抢在注册之前跑只会整批失败。 */
  onceRegistered(fn: () => void): void {
    if (this.connected) this.runRegistered(fn);
    else this.registeredOnce.push(fn);
  }

  /** 回调在 ws 的 message 处理器里跑 —— 它抛出去就是一个未捕获异常，整个进程跟着倒。 */
  private runRegistered(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log.warn("onceRegistered callback threw", { error: String(err) });
    }
  }

  /** 2026-09-21 · 翻译请求的等待表（id → 回执）。隧道一断就整表按 `relay_disconnected` 收场（回执不会再来）。 */
  private translateWaiters = new Map<string, (r: RelayTranslateReply) => void>();
  /** 2026-09-21 · 最近一次 hello.ok 报的翻译能力位（缺席 = 老 relay 或 relay 没配 key）。 */
  private relayTranslates = false;

  /**
   * 2026-09-21 · 经 relay 到平台翻译服务的一发调用（租户 Space 的「翻译」按钮 / 通告出口）。
   * 网关 key 与模型都在 relay：我们只交提示词与输出预算；relay 逐次落日志（租户 = 本连接验过钥的那个）。
   * 断连 ⇒ status 0。relay 没在 hello.ok 里报 `translate` 能力位（老 relay / 没配 key）⇒ **当场** status 0：
   * 老 relay 对未知帧一声不吭，发出去只能干等到超时 —— 一条通告 25s、一次点击能拖到隧道的 60s 上限。
   * `error` 是机器码（本端三个：`relay_disconnected` / `relay_unsupported` / `relay_timeout`，其余见协议注释）。
   */
  translateRequest(req: { prompt: string; maxTokens?: number; timeoutMs?: number }): Promise<RelayTranslateReply> {
    if (!this.connected) return Promise.resolve({ status: 0, error: "relay_disconnected" });
    if (!this.relayTranslates) return Promise.resolve({ status: 0, error: "relay_unsupported" });
    const id = `t${++this.seq}`;
    // 本端等待比 relay 那一跳宽松一点（同 memoryRequest）：先超时的应该是上游那一端。
    const upstreamMs = clampTranslateTimeout(req.timeoutMs);
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.translateWaiters.delete(id)) resolvePromise({ status: 0, error: "relay_timeout" });
      }, upstreamMs + 5_000);
      this.translateWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ t: "translate.req", id, prompt: req.prompt, ...(req.maxTokens === undefined ? {} : { maxTokens: req.maxTokens }), timeoutMs: upstreamMs });
    });
  }

  /** 2026-09-23 · Jev 判定的等待表（id → 回执）。隧道一断就整表按 `relay_disconnected` 收场。 */
  private jevWaiters = new Map<string, (r: RelayJevReply) => void>();
  /** 2026-09-23 · 最近一次 hello.ok 报的 Jev 能力位（缺席 = 老 relay 或 relay 没配 key）。 */
  private relayJev = false;

  /** relay 报了 Jev 能力位且隧道在线。false ⇒ 调用方当「没接 Jev」处理（不外呼、不告警）。 */
  get jevAvailable(): boolean {
    return this.connected && this.relayJev;
  }

  /**
   * 2026-09-23 · 经 relay 到 TypeSafe Jev 的一发 System One 判定（租户 Space 的队列语义查重 / 译文复核）。
   * key 与模型版本都在 relay：我们只交 state + 具名问题；relay 逐次落日志（租户 = 本连接验过钥的那个）。
   * 本端等待 = 调用方给的预算（两个调用方都挡在立案 / 翻译路径上，批量立案还有总预算）—— 与翻译那条不同，这里**不**多等
   * 一截让上游先超时；relay 那一跳按同一个数中止上游，晚到的回执落空即丢。断连 / 无能力位 ⇒ 当场 status 0。
   */
  jevRequest(req: { state: unknown; questions: Record<string, unknown>; timeoutMs?: number }): Promise<RelayJevReply> {
    if (!this.connected) return Promise.resolve({ status: 0, error: "relay_disconnected" });
    if (!this.relayJev) return Promise.resolve({ status: 0, error: "relay_unsupported" });
    const id = `j${++this.seq}`;
    const timeoutMs = clampJevTimeout(req.timeoutMs);
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.jevWaiters.delete(id)) resolvePromise({ status: 0, error: "relay_timeout" });
      }, timeoutMs);
      this.jevWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ t: "jev.req", id, state: req.state, questions: req.questions, timeoutMs });
    });
  }

  // ─── 2026-10-25 · 平台 AI 额度（relay gateway.ts；帧 gateway.key.req / gateway.usage.req）──────────────────────────────
  /** 最近一次 hello.ok 的 `gateway` 位：relay 配了平台额度**且**本租户在门户目录里 ⇒ `{ giftUsd }`；缺席 ⇒ null（老 relay / 没配 / 静态租户）。 */
  relayGateway: { giftUsd: number } | null = null;
  private gatewayKeyWaiters = new Map<string, (r: RelayGatewayKeyReply) => void>();
  private gatewayUsageWaiters = new Map<string, (r: RelayGatewayUsageReply) => void>();

  /** relay 报了 gateway 位且隧道在线 —— owner 此刻能选「平台额度」（选了之后 key 在本机，relay 掉线不影响已持有的 key）。 */
  get gatewayAvailable(): boolean {
    return this.connected && this.relayGateway !== null;
  }

  /** 要这个 Space 的 AI Gateway key（owner 选「平台额度」那一刻；本机丢了 key 再要 ⇒ relay 收旧的按余额重开）。
   *  断连 / 老 relay ⇒ 当场失败（老 relay 对未知帧一声不吭，发出去只能干等）。 */
  gatewayKeyRequest(timeoutMs = GATEWAY_KEY_TIMEOUT_MS): Promise<RelayGatewayKeyReply> {
    if (!this.connected) return Promise.resolve({ ok: false, error: "relay_disconnected" });
    if (this.relayGateway === null) return Promise.resolve({ ok: false, error: "relay_unsupported" });
    const id = `g${++this.seq}`;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.gatewayKeyWaiters.delete(id)) resolvePromise({ ok: false, error: "relay_timeout" });
      }, timeoutMs);
      this.gatewayKeyWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ t: "gateway.key.req", id });
    });
  }

  /** 这个 Space 的 key 花了多少（Status 面板「剩余额度」）。 */
  gatewayUsageRequest(timeoutMs = GATEWAY_USAGE_TIMEOUT_MS): Promise<RelayGatewayUsageReply> {
    if (!this.connected) return Promise.resolve({ ok: false, error: "relay_disconnected" });
    if (this.relayGateway === null) return Promise.resolve({ ok: false, error: "relay_unsupported" });
    const id = `u${++this.seq}`;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.gatewayUsageWaiters.delete(id)) resolvePromise({ ok: false, error: "relay_timeout" });
      }, timeoutMs);
      this.gatewayUsageWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ t: "gateway.usage.req", id });
    });
  }

  /** 2026-10-10 · 邮箱请求的等待表（id → 回执）。隧道一断就整表按 `mail_unavailable`（uncertain）收场。 */
  private mailWaiters = new Map<string, (r: RelayMailResult) => void>();
  /** 2026-10-10 · hello.ok 的 `mail` 能力位：true = relay 配了 mail 块且本 tenant 已 mail-ready；false = relay 认识邮箱但这里还不能用；
   *  null = 字段缺席（老 relay，不认识 mail.* 帧 —— 发出去只能干等到超时）。 */
  private relayMail: boolean | null = null;
  private mailInboundHandler: ((item: RelayMailInbound) => void) | null = null;
  private mailStateListeners: Array<() => void> = [];

  /** relay 报了邮箱能力位（且已 mail-ready）且隧道在线 —— MailboxInfo.ready 的 Space 侧判据。 */
  get mailAvailable(): boolean {
    return this.connected && this.relayMail === true;
  }

  /** 隧道在线且 relay 认识 `mail.*` 帧（hello.ok 带了 `mail` 位，不论真假）—— 发信 / 释放送得到。ready 位只管激活：
   *  撤 ready 只挡新激活，已有邮箱照常收发（relay README；AUDIT 498e1d75 #3）。 */
  get mailOnline(): boolean {
    return this.connected && this.relayMail !== null;
  }

  /** 收件处理器（staff/mail.ts 装）：每封 `mail.in` 调一次；处理完由处理器自己 `sendMailAck`（不 ack ⇒ relay 60 s 后重发）。 */
  onMailInbound(fn: (item: RelayMailInbound) => void): void {
    this.mailInboundHandler = fn;
  }

  /** 邮箱可用性可能变了（hello.ok / 断连）⇒ 回调（staff 帧的 MailboxInfo.ready 要重发）。 */
  onMailState(fn: () => void): void {
    this.mailStateListeners.push(fn);
  }

  private emitMailState(): void {
    for (const fn of this.mailStateListeners) {
      try {
        fn();
      } catch (err) {
        log.warn("mail state listener threw", { err: String(err).slice(0, 200) });
      }
    }
  }

  /** 对一封 `mail.in` 的回执（入库成功或判定丢弃之后）。断连时静默 —— relay 会重放，入库按 id 去重。 */
  sendMailAck(id: string): void {
    if (this.connected) this.send({ t: "mail.ack", id });
  }

  /**
   * 2026-10-10 · 邮箱登记 / 释放 / 发信的一发请求（§14.1）。断连 ⇒ 当场 `mail_unavailable`（没发出去，确定没做）。
   * 老 relay（hello.ok 没有 `mail` 字段）⇒ register / send 当场 `mail_unavailable`（不认识的帧发过去只能干等）；release 照发 ——
   * 释放是幂等清理，宁可多等一次超时也不在本端假装成功。帧已发出却没等到回执 ⇒ `uncertain: true`。
   */
  mailRequest(req: RelayMailRequest): Promise<RelayMailResult> {
    if (!this.connected) return Promise.resolve({ ok: false, code: "mail_unavailable", message: "relay disconnected" });
    if (this.relayMail === null && req.t !== "mail.release") return Promise.resolve({ ok: false, code: "mail_unavailable", message: "relay does not support mail" });
    const id = `e${++this.seq}`;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.mailWaiters.delete(id)) resolvePromise({ ok: false, code: "mail_unavailable", message: "relay mail timeout", uncertain: true });
      }, MAIL_REQUEST_TIMEOUT_MS);
      this.mailWaiters.set(id, (r) => {
        clearTimeout(timer);
        resolvePromise(r);
      });
      this.send({ id, ...req });
    });
  }

  setStatusProvider(fn: () => HostStatusFrame): void {
    this.statusProvider = fn;
  }

  onUpdateCheck(fn: (opts: { force: boolean; reason: string | null }) => void): void {
    this.updateCheckHandler = fn;
  }

  /**
   * T226 review#1（AUDIT @38046cea major#1）：提供者晚于 hello.ok 装上时，那一帧因 provider 为 null 被跳过、且租户模式没有别的首推 ⇒
   * 这里装上就补发一帧（未连接时 sendMembers 静默返回 false，hello.ok 仍是兜底）。studio.ts 今天先装提供者、listen 之后才 `start()`，这一手是兜底。
   */
  setMembersProvider(fn: () => string[]): void {
    this.membersProvider = fn;
    this.sendMembers();
  }

  /** 2026-10-23 · Notify 登记簿的取数口与回执处理器（notify-sync 接线）。 */
  setNotifyProvider(fn: () => NotifySyncPayload): void {
    this.notifyProvider = fn;
  }

  onNotifyIds(fn: (ids: Record<string, string>, grant: NotifyGrant | null) => void): void {
    this.notifyIdsHandler = fn;
  }

  /** 发一帧 notify.sync（hello.ok 后立即、登记簿变化时由 notify-sync 主动调）。断连 / 老 relay（没报 notify 位）⇒ false，静默。 */
  sendNotifySync(): boolean {
    if (!this.notifyProvider || !this.connected || this.relayNotify !== true) return false;
    let payload: NotifySyncPayload;
    try {
      payload = this.notifyProvider();
    } catch (err) {
      log.warn("notify provider threw", { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
    this.send({ t: "notify.sync", id: `n${++this.seq}`, ...payload });
    return true;
  }

  /** T226 · 发一帧 members（hello.ok 后立即、Team/邀请变化时由 member-sync 主动调）。断连时静默 —— 重连的 hello.ok 会重放。 */
  sendMembers(): boolean {
    if (!this.membersProvider || !this.connected) return false;
    let emails: string[];
    try {
      emails = this.membersProvider();
    } catch (err) {
      log.warn("members provider threw", { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
    this.send({ t: "members", emails });
    return true;
  }

  /** T157 · 发一帧 status（hello.ok 后立即、每次 ping 顺带、状态变化时由调用方主动调）。断连时静默。 */
  sendStatus(): void {
    if (!this.statusProvider || !this.connected) return;
    let st: HostStatusFrame;
    try {
      st = this.statusProvider();
    } catch (err) {
      log.warn("status provider threw", { err: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.send({ t: "status", ...st });
  }

  /** 当前这条连接的"听见了"回调（每次 dial 重新绑）。T140 归因用。 */
  private markHeard: () => void = () => undefined;

  private dial(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.cfg.url, { handshakeTimeout: RELAY_HANDSHAKE_TIMEOUT_MS });
    this.ws = ws;
    // T140 · 断开行要说得出为什么：本次在位多久、上一次听见 relay 是什么时候
    //（relay 每 45s 发一个协议 ping，所以稳态下 sinceHeardMs 应当远小于保活周期）
    const openedAt = Date.now();
    let lastHeardAt = openedAt;
    this.markHeard = () => (lastHeardAt = Date.now());
    ws.on("open", () => {
      ws.send(JSON.stringify({ t: "hello", tenant: this.cfg.tenant, hostKey: this.cfg.hostKey, proto: 1 }));
    });
    ws.on("message", (raw) => {
      lastHeardAt = Date.now();
      this.onFrame(String(raw));
    });
    ws.on("ping", () => (lastHeardAt = Date.now()));
    ws.on("pong", () => (lastHeardAt = Date.now()));
    // 2026-10-20 · 读看门狗：silenceMs 里一帧都没听见（含握手阶段）⇒ terminate，close 回调照常重连并归因 `silent`
    const silenceMs = this.cfg.silenceMs ?? RELAY_SILENCE_MS;
    let silent = false;
    const watchdog = setInterval(() => {
      if (Date.now() - lastHeardAt <= silenceMs) return;
      silent = true;
      clearInterval(watchdog);
      ws.terminate();
    }, Math.max(50, Math.min(5_000, Math.round(silenceMs / 4))));
    watchdog.unref();
    // T140 · `ws` 会传 `(code, reason)`，从前这里写的是 `() => {}` —— 那两个值从来没被接收过。
    ws.on("close", (code: number, reason: Buffer) => {
      clearInterval(watchdog);
      this.connected = false;
      if (this.ws === ws) this.ws = null;
      for (const [, w] of this.localWs) w.terminate();
      this.localWs.clear();
      // 2026-09-21 · 在途的翻译调用当场收场：回执只会从这条已经断了的连接上来，干等就是等满超时（批量那条 95s）。
      for (const [id, waiter] of [...this.translateWaiters]) {
        this.translateWaiters.delete(id);
        waiter({ status: 0, error: "relay_disconnected" });
      }
      for (const [id, waiter] of [...this.jevWaiters]) {
        this.jevWaiters.delete(id);
        waiter({ status: 0, error: "relay_disconnected" });
      }
      // 2026-10-25 · 在途的平台额度请求同样当场收场（开 key 那一发 relay 可能已做完：下次再要会按余额重开，不丢钱）
      for (const [id, waiter] of [...this.gatewayKeyWaiters]) {
        this.gatewayKeyWaiters.delete(id);
        waiter({ ok: false, error: "relay_disconnected" });
      }
      for (const [id, waiter] of [...this.gatewayUsageWaiters]) {
        this.gatewayUsageWaiters.delete(id);
        waiter({ ok: false, error: "relay_disconnected" });
      }
      // 2026-10-10 · 在途的邮箱请求同样当场收场：帧已发出、回执不会再来 ⇒ uncertain（relay 可能已做完）
      for (const [id, waiter] of [...this.mailWaiters]) {
        this.mailWaiters.delete(id);
        waiter({ ok: false, code: "mail_unavailable", message: "relay disconnected", uncertain: true });
      }
      this.emitMailState();
      // 2026-09-11 · 关闭码兜底：新 relay 在关隧道前会先发 `evict` 帧；帧没送到（竞态 / 半路断）时关闭码同样说明
      // 「Space 已删」—— 一样不再重拨。
      if (code === SPACE_GONE_CLOSE_CODE && !this.closed) {
        this.closed = true;
        log.warn("relay closed the tunnel: the Space was deleted; not reconnecting", { code, reason: reason?.toString() || null });
      }
      if (!this.closed) {
        const wait = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
        log.info("relay disconnected — retrying", {
          inMs: wait,
          code,
          reason: reason?.toString() || null,
          // 2026-10-20 · silent = 读看门狗收的（半开链路）；relay_restart = relay 关停时发的 1012；其余照旧看 code
          cause: silent ? "silent" : code === RELAY_RESTART_CLOSE_CODE ? "relay_restart" : "closed",
          uptimeMs: Date.now() - openedAt,
          sinceHeardMs: Date.now() - lastHeardAt,
        });
        setTimeout(() => this.dial(), wait).unref();
      }
    });
    ws.on("error", (err) => {
      log.warn("relay socket error", { err: String(err).slice(0, 200) });
      ws.terminate();
    });
  }

  private onFrame(raw: string): void {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (frame["t"]) {
      case "hello.ok": {
        this.connected = true;
        this.backoffMs = 1_000;
        this.oauthCallback = typeof frame["oauthCallback"] === "string" ? (frame["oauthCallback"] as string) : null;
        // 2026-09-13 · 档位随注册下发；缺席 / 坏形状 ⇒ null（不设上限），不猜
        this.plan = hostPlanOf(frame["plan"]);
        this.relayTranslates = frame["translate"] === true;
        this.relayJev = frame["jev"] === true;
        // 2026-10-10 · 邮箱能力位（缺席 = 老 relay ⇒ null）与基域（邮箱地址的后缀）
        this.relayMail = typeof frame["mail"] === "boolean" ? (frame["mail"] as boolean) : null;
        this.baseDomain = typeof frame["baseDomain"] === "string" && frame["baseDomain"] ? (frame["baseDomain"] as string).toLowerCase() : null;
        // 2026-10-25 · 平台 AI 额度能力位（缺席 / 坏形状 ⇒ null：不弹前置选择、不发 gateway.* 帧）
        this.relayGateway = gatewayCapOf(frame["gateway"]);
        log.info("registered with relay", { tenant: this.cfg.tenant, oauthCallback: this.oauthCallback, translate: this.relayTranslates, jev: this.relayJev, mail: this.relayMail, gateway: this.relayGateway?.giftUsd ?? null, plan: this.plan ? `${this.plan.tier} (members ${this.plan.members}, ${this.plan.storageGb} GB)` : null });
        // 云无状态：token 登记随连接生灭，重连即重放
        for (const token of this.apnsTokens) this.send({ t: "apns.register", token });
        this.relayNotify = typeof frame["notify"] === "boolean" ? (frame["notify"] as boolean) : null;
        this.sendStatus();
        this.sendMembers();
        this.sendNotifySync();
        for (const fn of this.registeredOnce.splice(0)) this.runRegistered(fn);
        this.emitMailState();
        return;
      }
      case "update.check":
        // T157 · Push updates 的即时推动：目标版本的事实源仍是 S3 target.json，这里只是"现在就去看"
        this.updateCheckHandler?.({ force: frame["force"] === true, reason: typeof frame["reason"] === "string" ? (frame["reason"] as string) : null });
        return;
      case "hello.err":
        log.error("relay rejected registration — check tenant/hostKey", { message: frame["message"] });
        return;
      case "evict":
        // 2026-09-11 · owner 删了这个 Space：relay 先发这一帧、再关隧道。目录记录已没了，再拨只会一路
        // hello.err（机器本身随 remove 钩子终止；零足迹 / 未接 remove 的形态进程还活着，别刷屏）—— 停止重拨。
        this.closed = true;
        log.warn("relay evicted this host — the Space was deleted; not reconnecting", { reason: typeof frame["reason"] === "string" ? frame["reason"] : null });
        return;
      case "req":
        this.serveReq(frame as unknown as TunnelReq);
        return;
      case "ws.open":
        this.serveWsOpen(frame as unknown as TunnelWsOpen);
        return;
      case "ws.msg": {
        const id = String(frame["id"]);
        const ws = this.localWs.get(id);
        const buf = Buffer.from(String(frame["data"]), "base64");
        const payload = frame["bin"] ? buf : buf.toString("utf-8");
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(payload);
        } else if (ws) {
          // 竞态：浏览器帧可先于本机 WS 完成握手到达（relay 侧握手先完成）——
          // 丢帧 = Studio 首帧 auth 丢失、整条连接假死。缓冲到 open 一并放行。
          const q = this.pendingWsMsgs.get(id) ?? [];
          q.push(payload);
          this.pendingWsMsgs.set(id, q);
        }
        return;
      }
      case "ws.close": {
        const id = String(frame["id"]);
        const ws = this.localWs.get(id);
        this.localWs.delete(id);
        this.pendingWsMsgs.delete(id);
        // 浏览器异常断开的 code（1005/1006/1015 等）是 RFC 6455 保留码——可收不可发。
        // relay 透传原样 code，这里若直接 close(1006) 会被 ws 库抛 TypeError 崩掉主机进程；
        // 非法码一律降级 1000。
        const rawCode = typeof frame["code"] === "number" ? (frame["code"] as number) : 1000;
        ws?.close(sanitizeCloseCode(rawCode));
        return;
      }
      case "apns.result": {
        const waiter = this.apnsWaiters.get(String(frame["id"]));
        if (waiter) {
          this.apnsWaiters.delete(String(frame["id"]));
          waiter({
            ok: Number(frame["ok"] ?? 0),
            failed: Number(frame["failed"] ?? 0),
            errors: Array.isArray(frame["errors"]) ? (frame["errors"] as string[]) : [],
            dead: Array.isArray(frame["dead"]) ? (frame["dead"] as string[]) : [],
          });
        }
        return;
      }
      case "memory.res": {
        const waiter = this.memoryWaiters.get(String(frame["id"]));
        if (waiter) {
          this.memoryWaiters.delete(String(frame["id"]));
          waiter({ status: Number(frame["status"] ?? 0), body: frame["body"] });
        }
        return;
      }
      case "translate.res": {
        const waiter = this.translateWaiters.get(String(frame["id"]));
        if (waiter) {
          this.translateWaiters.delete(String(frame["id"]));
          const status = Number(frame["status"]);
          waiter({
            status: Number.isFinite(status) ? status : 0,
            ...(typeof frame["content"] === "string" ? { content: frame["content"] } : {}),
            ...(typeof frame["finishReason"] === "string" ? { finishReason: frame["finishReason"] } : {}),
            ...(typeof frame["error"] === "string" ? { error: frame["error"] } : {}),
          });
        }
        return;
      }
      case "jev.res": {
        const waiter = this.jevWaiters.get(String(frame["id"]));
        if (waiter) {
          this.jevWaiters.delete(String(frame["id"]));
          const status = Number(frame["status"]);
          const tokens = frame["inputTokens"];
          waiter({
            status: Number.isFinite(status) ? status : 0,
            ...(frame["answers"] !== undefined ? { answers: frame["answers"] } : {}),
            ...(typeof frame["model"] === "string" ? { model: frame["model"] } : {}),
            ...(typeof tokens === "number" && Number.isFinite(tokens) ? { inputTokens: tokens } : {}),
            ...(typeof frame["error"] === "string" ? { error: frame["error"] } : {}),
          });
        }
        return;
      }
      case "gateway.key.res": {
        const waiter = this.gatewayKeyWaiters.get(String(frame["id"]));
        if (!waiter) return;
        this.gatewayKeyWaiters.delete(String(frame["id"]));
        const granted = frame["grantedUsd"];
        if (frame["ok"] === true && typeof frame["key"] === "string" && frame["key"] && typeof frame["keyId"] === "string" && typeof granted === "number" && Number.isFinite(granted)) {
          waiter({ ok: true, key: frame["key"] as string, keyId: frame["keyId"] as string, grantedUsd: granted });
        } else {
          waiter({ ok: false, error: typeof frame["error"] === "string" ? (frame["error"] as string) : "bad_reply" });
        }
        return;
      }
      case "gateway.usage.res": {
        const waiter = this.gatewayUsageWaiters.get(String(frame["id"]));
        if (!waiter) return;
        this.gatewayUsageWaiters.delete(String(frame["id"]));
        const granted = frame["grantedUsd"];
        const spent = frame["spentUsd"];
        if (frame["ok"] === true && typeof frame["keyId"] === "string" && typeof granted === "number" && Number.isFinite(granted)) {
          waiter({ ok: true, keyId: frame["keyId"] as string, grantedUsd: granted, spentUsd: typeof spent === "number" && Number.isFinite(spent) ? spent : null });
        } else {
          waiter({ ok: false, error: typeof frame["error"] === "string" ? (frame["error"] as string) : "bad_reply" });
        }
        return;
      }
      case "notify.sync.ok": {
        if (frame["ok"] === true) {
          const raw = frame["ids"];
          const ids: Record<string, string> = {};
          if (raw && typeof raw === "object" && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") ids[k] = v;
          const tenant = typeof frame["tenant"] === "string" ? frame["tenant"] : "";
          const secret = typeof frame["secret"] === "string" ? frame["secret"] : "";
          log.info("notify registry synced", { via: "tunnel", people: Number(frame["people"] ?? 0), devices: Number(frame["devices"] ?? 0), grant: !!(tenant && secret) });
          this.notifyIdsHandler?.(ids, tenant && secret ? { tenant, secret } : null);
        } else log.warn("notify registry sync rejected by relay", { code: String(frame["code"] ?? ""), message: String(frame["message"] ?? "").slice(0, 200) });
        return;
      }
      case "mail.res": {
        const waiter = this.mailWaiters.get(String(frame["id"]));
        if (waiter) {
          this.mailWaiters.delete(String(frame["id"]));
          const str = (k: string): string | undefined => (typeof frame[k] === "string" ? (frame[k] as string) : undefined);
          if (frame["ok"] === true) {
            const address = str("address");
            const ruleId = str("ruleId");
            const messageId = str("messageId");
            const name = str("name"); // audit @ 82b2d710 #3 · relay 回显的成员显示名（老 relay 没有 ⇒ Studio 不记已同步）
            // T309 · register 的 previousName（这次登记之前 relay 记着的名字；null = 之前没有）：老 relay 不带这一格 ⇒ 不出现
            const previousName = "previousName" in frame ? (typeof frame["previousName"] === "string" ? (frame["previousName"] as string) : null) : undefined;
            waiter({ ok: true, ...(address ? { address } : {}), ...(ruleId ? { ruleId } : {}), ...(messageId ? { messageId } : {}), ...(name ? { name } : {}), ...(previousName !== undefined ? { previousName } : {}) });
          } else {
            waiter({ ok: false, code: str("code") || "mail_unavailable", message: (str("message") ?? "").slice(0, 300) });
          }
        }
        return;
      }
      case "mail.in": {
        // 2026-10-10 · 收件：形状不对的帧不 ack（多半是协议漂了，让 relay 留着积压、日志里看得见）；正文不进日志
        const item = frame as Record<string, unknown>;
        const ok =
          typeof item["id"] === "string" && typeof item["userId"] === "string" && typeof item["to"] === "string" && typeof item["raw"] === "string";
        if (!ok) {
          log.warn("mail.in frame malformed — ignored", { id: typeof item["id"] === "string" ? (item["id"] as string).slice(0, 80) : null });
          return;
        }
        if (!this.mailInboundHandler) return; // 没装处理器（不该发生）：不 ack，relay 60 s 后重发
        const receivedAt = Number(item["receivedAt"]);
        try {
          this.mailInboundHandler({
            id: item["id"] as string,
            userId: item["userId"] as string,
            to: item["to"] as string,
            from: typeof item["from"] === "string" ? (item["from"] as string) : "",
            receivedAt: Number.isFinite(receivedAt) && receivedAt > 0 ? receivedAt : Date.now(),
            raw: item["raw"] as string,
          });
        } catch (err) {
          log.warn("mail inbound handler threw", { err: String(err).slice(0, 200) });
        }
        return;
      }
      case "ping":
        this.send({ t: "pong" });
        this.sendStatus(); // 每 45s 一帧：活跃计数的心跳（relay 只在 version/updateState 变化时落盘）
        return;
      default:
        return;
    }
  }

  private serveReq(req: TunnelReq): void {
    const headers: Record<string, string | string[]> = { ...req.headers };
    // T146(grade#1 R3/R4) · 盖上本进程的隧道证据。**先删再设** —— 外面可以把同名头
    // 经 relay 捎进来，留着就等于把信任锚交给了客户端。
    delete headers[RELAY_PROOF_HEADER];
    headers[RELAY_PROOF_HEADER] = relayProof();
    // 帧里的正文是 relay 收齐之后的字节（分块的也拼好了）：原来的 transfer-encoding / content-length 不再对得上，按解出来的长度重写。
    // 不重写的话，分块来的请求到这里既没有 transfer-encoding 也没有 content-length，Node 默认不给 DELETE 分块，正文就丢了。没有正文 ⇒ 头照旧
    const body = req.body ? Buffer.from(req.body, "base64") : null;
    if (body) {
      for (const k of Object.keys(headers)) if (k.toLowerCase() === "transfer-encoding" || k.toLowerCase() === "content-length") delete headers[k];
      headers["content-length"] = String(body.length);
    }
    const r = httpRequest(
      { host: "127.0.0.1", port: this.cfg.localPort, method: req.method, path: req.path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          this.send({
            t: "res",
            id: req.id,
            status: res.statusCode ?? 502,
            headers: res.headers as Record<string, string | string[]>,
            ...(body.length ? { body: body.toString("base64") } : {}),
          });
        });
      },
    );
    r.on("error", (err) => {
      this.send({ t: "res", id: req.id, status: 502, headers: { "content-type": "text/plain" }, body: Buffer.from(`local studio error: ${String(err)}`).toString("base64") });
    });
    if (body) r.write(body);
    r.end();
  }

  private serveWsOpen(open: TunnelWsOpen): void {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(open.headers)) {
      // T146 · 门户身份断言也要过得来 —— 这是白名单，忘了加它 WS 上就永远收不到断言。
      if (["host", "origin", "cookie", "authorization", "user-agent", "x-forwarded-proto", "sec-websocket-protocol", PORTAL_USER_HEADER].includes(k)) {
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
      }
    }
    // 与 HTTP 那条同规矩：证据由本进程盖，入站同名头一律不认（白名单本就不含它，这里再明说一次）。
    delete headers[RELAY_PROOF_HEADER];
    headers[RELAY_PROOF_HEADER] = relayProof();
    const local = new WebSocket(`ws://127.0.0.1:${this.cfg.localPort}${open.path}`, { headers });
    this.localWs.set(open.id, local);
    local.on("open", () => {
      this.send({ t: "ws.ok", id: open.id });
      const queued = this.pendingWsMsgs.get(open.id);
      this.pendingWsMsgs.delete(open.id);
      for (const m of queued ?? []) local.send(m);
    });
    local.on("message", (raw, isBinary) => {
      const data = isBinary ? (raw as Buffer).toString("base64") : Buffer.from(String(raw), "utf-8").toString("base64");
      this.send({ t: "ws.msg", id: open.id, data, bin: isBinary });
    });
    local.on("close", (code) => {
      if (this.localWs.delete(open.id)) this.send({ t: "ws.close", id: open.id, code });
    });
    local.on("error", () => {
      this.pendingWsMsgs.delete(open.id);
      if (this.localWs.delete(open.id)) this.send({ t: "ws.err", id: open.id, message: "local ws error" });
      local.terminate();
    });
  }
}
