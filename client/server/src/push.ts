/**
 * APNs push — `fan()` picks the exit by deployment form:
 *   • 2026-10-30 自节点 review · node form (`pushRelayNode` attached = `cfg.pushRelay`, push-relay-client.ts): the device table
 *     holds relay-issued **handles** only (same 64-hex shape as a token; the real token lives on the relay), so the central relay
 *     push API is the **only** exit — the local .p8 and the tunnel are never tried (a handle sent to Apple is BadDeviceToken on
 *     both envs and would be purged as dead). Not registered with the relay yet ⇒ no exit (`enabled()` false).
 *   • every other form, first one that is up:
 *       1. local .p8 → Node talks to Apple directly over HTTP/2 (ES256 JWT, refreshed <60min).
 *          Only on this path do device tokens stay on our infra.
 *       2. relay tunnel (`relayApns`, T109 面B): tokens ride the tunnel frame, the relay sends with the shared key.
 * Separately, a Studio on the relay Notify channel (notify-sync.ts) hands its whole registry (tokens + Web Push
 * subscriptions) to the relay so genkiai-notify can deliver without this process (that is where tokens do leave our infra).
 *
 * notifyProject() fans a note out to every device of every
 * visible user **who has not muted the project** — the canonical recipient set
 * is `db.pushTargetsForProject()` (T14). Per-user `notifyUsers()` deliberately
 * bypasses mute: that is the "someone @-mentioned you" channel.
 *
 * Dual environment: a token is either production (App Store / TestFlight / ad-hoc)
 * or sandbox (a dev-signed build installed straight to a device). We can't tell
 * which from the token, so we send to the primary host and, on BadDeviceToken,
 * retry the other host — then cache which env that token belongs to. This makes
 * push work for both a direct dev install and a TestFlight build off one server
 * (direct path only; via the tunnel / the relay push API the relay does the same per token / handle).
 * Truly dead tokens (410 Unregistered) self-purge — on every exit (relay-reported dead lists included).
 * 2026-10-30 自节点 review#2 · relay 句柄跨重新登记不变（同一台手机重装 / 换 token 仍是同一个句柄），所以 relay 回的「死了」只删**那之后没再登记过**的行：
 * `/send` 的 dead 比对发之前与之后的 `device_tokens.last_seen_at`（变了 = 发的时候手机重新登记了，迟到的结果不算它），`/dead` 名单只删
 * last_seen_at 不晚于 relay 判死时刻、也早于本机发出那次 `/dead` 请求的行。直连 / 隧道的 APNs token 是 Apple 的真 token，410 就是死，不比。
 */
import http2 from "node:http2";
import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { PushTab } from "@genkiai-studio/shared/types";
import { TASK_ROW_ID_RE } from "@genkiai-studio/shared/cron";
import type { StudioConfig } from "./config.js";
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";
import type { PushDeadEntry, PushRelayClient, PushRelayItem } from "./push-relay-client.js";

const log = createLogger("push");
const b64url = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

const PROD_HOST = "https://api.push.apple.com";
const SANDBOX_HOST = "https://api.sandbox.push.apple.com";

/**
 * 判死删过的 token 的进程内账。`APNs device token purged` 的 purgedBefore / lastPurgedAgoMs 读它，`noteDeviceRegistered` 的边沿行也读它。
 * 只活一个进程（重启清零）。最多 `PURGE_LEDGER_MAX` 条，满了丢最久没动的那一条。键是完整 token：只在内存里，不进日志。
 * `reRegistered` = 上一次判死之后已经登记回来过（边沿行每次判死之后只打一次，续登不再打）。
 */
const PURGE_LEDGER_MAX = 512;
const purgeLedger = new Map<string, { count: number; at: number; reRegistered: boolean }>();
function notePurged(token: string, now: number): void {
  const prior = purgeLedger.get(token);
  purgeLedger.delete(token); // 重新插到末尾：Map 的迭代序就是「最久没动的在前」
  purgeLedger.set(token, { count: (prior?.count ?? 0) + 1, at: now, reRegistered: false });
  while (purgeLedger.size > PURGE_LEDGER_MAX) {
    const oldest = purgeLedger.keys().next().value;
    if (oldest === undefined) break;
    purgeLedger.delete(oldest);
  }
}

/**
 * `POST /api/devices` 登记成功后调（http.ts）。这枚 token 本进程判死删过、此后第一次登记回来 ⇒ 恰一行 INFO
 * `device token re-registered after purge {user, device, platform, ua, purgedAgoMs, purges}`，回 true。
 * 没被判死删过的 token 与同一行的续登 ⇒ 零行，回 false。device 只留尾 8 位，ua 压成一行、最多 160 字。
 */
export function noteDeviceRegistered(input: { token: string; userId: string; platform: string; ua?: string | null }, now: number = Date.now()): boolean {
  const entry = purgeLedger.get(input.token);
  if (!entry || entry.reRegistered) return false;
  entry.reRegistered = true;
  const ua = typeof input.ua === "string" ? input.ua.replace(/\s+/g, " ").trim().slice(0, 160) : "";
  log.info("device token re-registered after purge", {
    user: input.userId.slice(0, 8),
    device: `…${input.token.slice(-8)}`,
    platform: input.platform,
    ua: ua || null,
    purgedAgoMs: Math.max(0, now - entry.at),
    purges: entry.count,
  });
  return true;
}
/**
 * iOS 推送音效（Ethan 2026-10-29）：`aps.sound` 写 app 主包里的文件名。文件 = `client/mobile/GenkiAI/genkiai-push.caf`，
 * 随 Xcode 工程（`GenkiAI.xcodeproj` 的同步文件夹）进包。
 * 还没装这个文件的老包 ⇒ iOS 放系统默认音。relay `notify.ts` 有同名常量（relay 不依赖 workspace 包），push-payload-smoke 对拍两处与包里的文件。
 */
export const IOS_PUSH_SOUND = "genkiai-push.caf";

/** 母舰（主站）在推送标题里的 Space 名（与 member-sync 的 `MOTHERSHIP_MEMBER_SOURCE` 同一个字：zion）。 */
export const MOTHERSHIP_SPACE_LABEL = "zion";

/** 这台 Studio 的 Space 名：租户 = relay 子域（olaf369 / pioneer …），主站 = zion。 */
export function spaceLabelOf(relayTenant: string | null | undefined): string {
  const t = (relayTenant ?? "").trim();
  return t || MOTHERSHIP_SPACE_LABEL;
}

/** 2026-10-30 自节点 · 按整份配置取标题里的 Space 名：自节点 = `cfg.node.name`，其余同 `spaceLabelOf(cfg.relay?.tenant)`。 */
export function spaceLabelFor(cfg: { relay?: StudioConfig["relay"]; node?: StudioConfig["node"] }): string {
  return cfg.node?.name?.trim() || spaceLabelOf(cfg.relay?.tenant);
}

/** 这条推送所属的 Space（2026-09-22 Ethan：iOS 点开推送先认 Space —— 不是现在这个就先切过去再进项目）。
 *  `sub` 与门户目录里的 Space 名同字（租户 = relay 子域；母舰 = zion）；`url` 是这台 Studio 在目录里的地址。 */
export interface PushSpaceRef {
  sub: string;
  url?: string;
}

/** 从配置推这台 Studio 的 Space 身份：租户的 url 按门户主机推导（与 relay `spaceUrl(sub, base)` 同形：
 *  `<门户 scheme>//<sub>.<门户 host>`，门户 host 见 config `resolvePortalUrl`）；
 *  母舰取 STUDIO_PUBLIC_URL；两者都推不出就只带 sub，App 侧再拿目录按名字对。
 *  2026-10-30 自节点 · `cfg.node` ⇒ 只有 `{ sub: 节点名 }`（不在门户目录里，没有 url；载荷也不带 space —— relay 盖 `body.node`，见 PushService）。 */
export function spaceRefOf(cfg: Pick<StudioConfig, "relay" | "publicUrl" | "portalUrl"> & { node?: StudioConfig["node"] }): PushSpaceRef {
  if (cfg.node) return { sub: spaceLabelFor(cfg) };
  const tenant = (cfg.relay?.tenant ?? "").trim();
  const sub = spaceLabelOf(tenant);
  let url: string | null = null;
  if (tenant && cfg.portalUrl) {
    try {
      const portal = new URL(cfg.portalUrl);
      url = `${portal.protocol}//${tenant}.${portal.host}`;
    } catch {
      url = null;
    }
  }
  if (!url && cfg.publicUrl) url = cfg.publicUrl.trim().replace(/\/+$/, "") || null;
  return url ? { sub, url } : { sub };
}

/** 2026-09-10 Ethan：推送标题**带 Space 名** —— `Jarvis [olaf369]`、`FreeMusic [zion]`。房间名（项目名 / 席位名）在前、Space 在方括号里；
 *  Studio 的盖章口（项目 notifier / Assistant 房推送 `pushToSeatRoom` / 席位回复完毕）都经这里；relay Notify 通道（genkiai-notify）在 relay
 *  `notify.ts` `notifyTitleOf` 盖同一格式（relay 独立成包、不依赖 shared，是手抄副本；房间名由 Studio 签进 notify token）。 */
export function roomPushTitle(roomName: string, space: string): string {
  return `${roomName} [${space}]`;
}

export interface PushNote {
  /** 项目推送**不要在调用点填**：main.ts 的 notifier 统一盖成「项目名 [Space]」（title 恒=房间名 [Space]、
   *  body 恒=状态一句话，2026-08-14 Ethan 拍板的统一格式；2026-09-10 加 Space 名）。只有无项目上下文的
   *  notifyUsage（账号级额度提醒）仍由调用点自带 title。 */
  title?: string;
  body: string;
  /** deep-link tab a notification tap should open（编译期收在 PushTab 词表内） */
  tab?: PushTab;
  /** T350 · 任务 Logs 那一行的消息 id：点开推送后任务面滚到这一行并高亮。只与 `tab: "tasks"` 一起用（载荷里 `row` 缺 `tab` 时不带）。 */
  row?: string;
  /**
   * ask 卡 alert 专用（2026-08-27）：置 true 时 dispatch/dispatchUsers 逐用户注入
   * `aps.badge = askBadgeProvider(userId)`，让角标**驮在 alert 那一条上**。
   * 为什么要驮：APNs 对离线设备每 app 只暂存**最后一条**推送 —— alert 与 badge 分两条
   * 并发推时，手机休眠离线（夜里 cron/task 弹卡的常态）只有后到的那条活下来：
   * 卡片横幅到了、角标丢了（Meng 2026-08-27 实测报障）。驮在同一条上就没有先后可丢。
   * 静默 syncAskBadges 照旧在场：盖静音成员 / askerScoped 收不到 alert 的人与作答递减。
   */
  askBadge?: boolean;
  /** 内部字段：dispatch 按人注入的 aps.badge 绝对值 —— 调用点不要填。 */
  badge?: number;
}

interface SendResult {
  status: number;
  body: string;
  /** transport 层失败原因（HTTP 有响应时为空）：连接建立失败/请求错误带底层 err.message，
   *  超时 = `timeout after <ms>ms` —— status:0 不再是零信息哑值（T111）。 */
  reason?: string;
}

/** 传输缝：默认实现 = 真 http2 post()。实现必须响应 signal，取消在途请求并在资源回收后
 *  settle Promise；send() 等待这个确认才允许重试，不能只把计时器 race 当作请求已结束。 */
export type PushTransport = (host: string, deviceToken: string, payload: string, signal: AbortSignal) => Promise<SendResult>;

/** 推送来源类别 —— 归因日志用（project 项目推送 / cli-usage 用量告警 / badge 角标同步）。 */
type PushKind = "project" | "cli-usage" | "badge";

const hostLabel = (host: string): string => (host === PROD_HOST ? "prod" : "sandbox");
/** fanCount 这一批走的路：relay 推送口（节点）/ 本地钥匙逐台直连 / 隧道 relay / 没有可用通道。 */
type FanPath = "push-relay" | "direct" | "relay" | "none";
/** gave up 的 failed 台数：直连每台一条，relay 一批一条、台数在 `undelivered`。 */
const failedCount = (failedDevices: ReadonlyArray<Record<string, unknown>>): number =>
  failedDevices.reduce((n, f) => n + (typeof f.undelivered === "number" ? f.undelivered : 1), 0);

/** status:0 是本地传输失败哨兵；兼容保留网络 reason 的传输实现，不把 HTTP 拒绝 body 当网络错。 */
function isTransportError(r: SendResult): boolean {
  return r.status === 0 || /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ERR_HTTP2_(?:STREAM_ERROR|SESSION_ERROR|INVALID_SESSION|GOAWAY_SESSION))\b|^timeout\b|^stream closed without response$/i.test(r.reason ?? "");
}

/**
 * 项目通知的 APNs 载荷。**自定义数据必须放在顶层 `body` 对象里，不能与 `aps` 平级** —
 * expo-notifications 在 iOS 远程通知路径上把 JS 侧的 `content.data` 定义为
 * `userInfo["body"]`（EXNotificationSerializer.m:83
 * `return isRemote ? request.content.userInfo[@"body"] : request.content.userInfo;`），
 * 顶层平级的键它永远读不到。曾因此 `content.data === undefined`，客户端 applyDeepLink
 * 静默 no-op → 点推送只打开 app 不跳转，且前台静音（同读 data.projectId）一并失效
 * （AUDIT bugfind #1 @ c194d01）。改动此函数请同步 push-payload-smoke.mjs。
 * 注意 `aps.alert.body` 是通知正文，与顶层 `body` 是两回事，别合并。
 * `space`（可选）：这台 Studio 的 Space 身份（`spaceRefOf(cfg)`），放进 `body.space`。
 */
/**
 * T350 · 任务面这个去向在载荷里的写法（APNs 的 `body` 与 Web Push 的 JSON 同一份，relay notify.ts `payloadsOf` 同规则）：
 * `PushNote.tab === "tasks"` ⇒ 载荷带 `view: "tasks"`（行 id 形状对时另带 `row`），**不带 `tab`**。
 * 为什么不写 `tab: "tasks"`（review#54 [2]）：老 iOS 把词表外的 tab 当成「不动导航」，点开后选了房却不进对话页；
 * 不带 `tab` 时老客户端照旧落到项目对话，新客户端认 `view`。别的 tab 照旧写进 `tab`。
 */
export function pushDestinationFields(note: Pick<PushNote, "tab" | "row">): { tab?: PushTab; view?: "tasks"; row?: string } {
  if (note.tab !== "tasks") return note.tab ? { tab: note.tab } : {};
  const row = pushRowOf(note);
  return { view: "tasks", ...(row ? { row } : {}) };
}

/** T350 · 载荷里的 `row`：只在 `tab` 是 `tasks` 且行 id 形状对时带（APNs 与 Web Push 同一个判据）。 */
export function pushRowOf(note: Pick<PushNote, "tab" | "row">): string | null {
  return note.tab === "tasks" && typeof note.row === "string" && TASK_ROW_ID_RE.test(note.row) ? note.row : null;
}

export function buildProjectPushPayload(projectId: string, note: PushNote, space?: PushSpaceRef): Record<string, unknown> {
  return {
    aps: {
      alert: { title: note.title ?? "GenkiAI Studio", body: note.body },
      sound: IOS_PUSH_SOUND,
      "thread-id": projectId,
      // 只有 ask 卡的 alert 驮角标（dispatch 按人注入的绝对值）；普通消息字段缺席 = iOS 保持原值
      ...(typeof note.badge === "number" ? { badge: note.badge } : {}),
    },
    body: {
      projectId,
      ...pushDestinationFields(note),
      // 2026-09-22 · 所属 Space（PushService 从 cfg 注入；App 点开时先认它，不同就先切 Space）。同样必须在 body 里。
      ...(space ? { space: { sub: space.sub, ...(space.url ? { url: space.url } : {}) } } : {}),
    },
  };
}

/**
 * ask 角标同步的 APNs 载荷（2026-08-26 Meng 拍板的 badge 语义）：**纯 badge、无 alert 无
 * sound** —— iOS 收到只改 app 图标角标、不弹横幅不出声。badge 是**绝对值**（不是增量）：
 * 值 = 这个用户可见的、还挂着 ask 卡的房间数，作答/撤回后服务端重算再推，天然自愈。
 * 普通消息推送**不带 badge 字段**（见 buildProjectPushPayload —— 缺席 = iOS 保持原值），
 * 这正是「普通消息不用加 badge」那半句的实现位。
 */
export function buildBadgeSyncPayload(badge: number): Record<string, unknown> {
  return { aps: { badge } };
}

/** relay `/send` 的 threadId / collapseId 上限（relay push-nodes.ts `PUSH_ID_FIELD_MAX`，按 UTF-8 字节；超了那条 item 整条被拒） */
export const PUSH_RELAY_ID_MAX_BYTES = 64;

/**
 * 2026-10-30 自节点 review · 交给 relay 的 id 类字段（threadId；将来转 collapseId 也必须过这里）：≤ 64 字节、无控制字符、无首尾空白 ⇒ 原样；
 * 否则 ⇒ sha256 前 32 位 hex（同一个项目恒得同一个串，iOS 照样按它分组）。中文项目名 22 字就超 64 字节 —— 从前那条推送被 relay 整条拒掉。
 * 跳转不靠它：完整的 projectId 仍在 data（载荷 `body`）里。
 */
export function relayIdField(s: string): string {
  if (Buffer.byteLength(s) <= PUSH_RELAY_ID_MAX_BYTES && !/[\u0000-\u001f\u007f]/.test(s) && s === s.trim()) return s;
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 32);
}

/**
 * 2026-10-30 自节点 · 把上面两种 APNs 载荷翻成 relay `/push/v1/send` 的一条 item（不含 handle）：`aps.alert` → alert、`aps.sound` → sound、
 * `aps.badge` → badge、`aps["thread-id"]` → threadId（过 `relayIdField`）、顶层 `body` → data（原样，relay 再并上 `node{id,name}`）。
 * 纯角标载荷没有 alert ⇒ item 也不带 alert（契约补充：relay 当静默 badge 发）；data 恒在（没有 body ⇒ `{}`）。
 */
export function pushRelayItemOf(payload: Record<string, unknown>): PushRelayItem {
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const aps = obj(payload["aps"]) ?? {};
  const alert = obj(aps["alert"]);
  const thread = aps["thread-id"];
  return {
    ...(alert ? { alert: { title: String(alert["title"] ?? ""), body: String(alert["body"] ?? "") } } : {}),
    ...(typeof aps["badge"] === "number" ? { badge: aps["badge"] } : {}),
    ...(typeof aps["sound"] === "string" ? { sound: aps["sound"] } : {}),
    ...(typeof thread === "string" && thread.trim() ? { threadId: relayIdField(thread) } : {}),
    data: { ...(obj(payload["body"]) ?? {}) },
  };
}

/** APNs 回包里的 reason（`{"reason":"Unregistered"}`）；不是 JSON ⇒ 回包前 60 字。 */
function apnsReasonOf(r: { body: string }): string {
  try {
    const v = (JSON.parse(r.body) as { reason?: unknown }).reason;
    if (typeof v === "string") return v;
  } catch {
    /* 不是 JSON */
  }
  return r.body.slice(0, 60);
}

export class PushService {
  private sessions = new Map<string, http2.ClientHttp2Session>();
  private key: KeyObject | null = null;
  private jwt: { token: string; iat: number } | null = null;
  private readonly primary: string;
  private readonly secondary: string;
  private startupIssue: "not_configured" | "invalid_key" | null = null;
  /** learned environment per device token (avoids double-send after the first hit) */
  private tokenHost = new Map<string, string>();

  /** 传输实现与超时时长（测试缝；默认真 http2 post / 15s）。send 的绝对期限触发取消，
   *  真传输与注入传输都在取消完成后 settle，再交还 deliver 处理重试。 */
  private readonly transport: PushTransport;
  private readonly timeoutMs: number;
  /** 角标同步的重试间隔（测试缝；默认 1s → 4s，两次重试）。为什么要重试见 syncAskBadges。 */
  private readonly badgeRetryDelaysMs: readonly number[];
  /** 按人的角标同步代号：每次 syncAskBadges 对该人 +1；在途重试发现代号变了就放弃 ——
   *  迟到的旧值绝不能盖过更新的值（badge 是绝对值，顺序错了角标就错了）。 */
  private badgeGen = new Map<string, number>();
  /** 这台 Studio 的 Space 身份，盖进每条项目推送的 `body.space`（见 spaceRefOf）。2026-10-30 自节点 · null = 不带（relay 盖 `body.node`）。 */
  private readonly space: PushSpaceRef | null;

  constructor(
    private cfg: StudioConfig,
    private db: StudioDb,
    opts?: { transport?: PushTransport; timeoutMs?: number; badgeRetryDelaysMs?: readonly number[] },
  ) {
    this.transport = opts?.transport ?? ((host, token, payload, signal) => this.post(host, token, payload, signal));
    this.timeoutMs = opts?.timeoutMs ?? 15_000;
    this.badgeRetryDelaysMs = opts?.badgeRetryDelaysMs ?? [1_000, 4_000];
    this.space = cfg.node ? null : spaceRefOf(cfg);
    // primary = the env matching the main distribution channel; secondary is the fallback
    this.primary = cfg.apns?.production === false ? SANDBOX_HOST : PROD_HOST;
    this.secondary = this.primary === PROD_HOST ? SANDBOX_HOST : PROD_HOST;
    if (cfg.apns) {
      try {
        this.key = createPrivateKey(cfg.apns.key);
      } catch (err) {
        this.startupIssue = "invalid_key";
        log.error("APNs key invalid — push disabled", { err: err instanceof Error ? err.message : String(err) });
      }
    } else {
      this.startupIssue = "not_configured";
      // T72 阴性合同：健康成功行可合并，未启用不能只埋进 started 的 enabled:false。
      log.info("APNs push not enabled", { reason: this.startupIssue });
    }
  }

  /** T109 面B：通用 APNs 的云通道（team 主机形态）。本地没配 .p8 而 relay 在线时，
   *  推送经入口云代发（云持通用 app 的钥）。**Ethan 专属通道优先**：本地 key 存在则
   *  一切照旧直连 Apple，relay 只是无本地凭据主机的兜底——专属 APNs 不经云是判据。 */
  relayApns: {
    connected: () => boolean;
    send: (tokens: string[], payload: Record<string, unknown>) => Promise<{ ok: number; failed: number; errors: string[]; dead?: string[] }>;
  } | null = null;

  /** 2026-10-30 自节点 · 中心 relay 推送口（push-relay-client.ts；studio.ts 在 `cfg.pushRelay` 时接）。登记表里存的是 relay 发的句柄。
   *  2026-10-30 自节点 review · 接了它 ⇒ 它是**唯一**出口（本地 .p8 / 隧道一概不试，见文件头）；注册成功（有 nodeId）才算有路。 */
  pushRelayNode: PushRelayClient | null = null;

  /** ask 角标提供者（main.ts 启动时接入；badge = 该用户可见的挂卡房间数）。
   *  只被 `note.askBadge` 的 ask 卡 alert 路径读取 —— 未接入时该路径退回无角标扇出。 */
  askBadgeProvider: ((userId: string) => number) | null = null;

  enabled(): boolean {
    // 节点形态：登记表里全是 relay 句柄，只有 relay 推送口认得 —— 本地钥匙在不在都不算
    if (this.pushRelayNode) return this.pushRelayNode.registered();
    return (!!this.cfg.apns && !!this.key) || !!this.relayApns?.connected();
  }

  /** 三个 dispatch 的共同扇出口。返回"至少一台**确认送达**"。
   *  2026-10-30 自节点 review#2 · 从前 relay 推送口那批只剩限流丢弃的也回 true（为了 badge 不重试）：notifyUsage 一整批被丢也当送达、
   *  额度提醒的水位照样越档，那一档就再也不推了。badge 的「已了结不重试」改由 syncOneBadge 直接读 fanCount 的 `settled`。 */
  private async fan(tokens: Set<string>, payloadObj: Record<string, unknown>, kind: PushKind, transportLog?: Array<Record<string, unknown>>): Promise<boolean> {
    const r = await this.fanCount(tokens, payloadObj, kind, transportLog);
    return r.ok > 0;
  }

  /** 扇出口本体，回送达台数：节点形态（`pushRelayNode` 接了）⇒ 只走 relay 推送口（句柄）；否则本地钥匙 → 逐设备直连 Apple（原路径零改动）
   *  → 隧道 relay，整批交出。`settled` = 没送达的只剩 relay 限流丢掉的（dropped 不重试）。
   *  2026-10-30 自节点 review#2 · `delivered` = 确认送达的是哪几台（relay 推送口 / 直连逐台都知道；隧道只回台数 ⇒ 缺席）。
   *  T265 · `transportLog` 只由 badge 同步传入：那一路的传输失败**不在这里定级**，收进来交给 syncOneBadge ——
   *  只有它知道还重不重试（从前首发 ECONNRESET 就落 WARN，1s 后重试成功也不再有下文）。
   *  `path` = 这批走的是哪一路（badge 的 gave up 据此点名没送达的设备：只有直连逐台知道正式拒收的是哪几台）。 */
  private async fanCount(tokens: Set<string>, payloadObj: Record<string, unknown>, kind: PushKind, transportLog?: Array<Record<string, unknown>>): Promise<{ ok: number; settled: boolean; delivered?: ReadonlySet<string>; path: FanPath }> {
    if (tokens.size === 0) return { ok: 0, settled: false, path: "none" };
    if (this.pushRelayNode) {
      // 2026-10-30 自节点 review · 从前本地 .p8 排第一：节点上配了钥匙 ⇒ 句柄交给 Apple、两环境都 BadDeviceToken、被当死 token 删光
      if (!this.pushRelayNode.registered()) return { ok: 0, settled: false, path: "push-relay" };
      // 2026-10-30 自节点 review#2 · 发之前记下每台的登记时刻：等 relay 的这段时间手机可能重新登记了同一个句柄（见文件头）
      const seenBefore = new Map([...tokens].map((t) => [t, this.deviceSeenAt(t)] as const));
      const r = await this.pushRelayNode.send([...tokens], pushRelayItemOf(payloadObj));
      // relay 判死的句柄（410 / 两环境都拒 / 不属于本节点）与直连 410 同待遇：当场 purge —— 只删发的时候没被重新登记过的那一行
      for (const t of r.dead) {
        const before = seenBefore.get(t);
        const after = this.deviceSeenAt(t);
        if (before !== undefined && after !== undefined && (after === null || after !== before)) {
          if (after !== null) log.info("push relay dead result skipped (device re-registered during the send)", { device: `…${t.slice(-8)}`, kind });
          continue;
        }
        this.purge(t, { device: `…${t.slice(-8)}`, host: "push-relay", kind, status: null, reason: "push relay reported the handle dead" });
      }
      // 每节点限流丢掉的（relay 契约：超出直接丢，不排队不重试）：一批一行 info，只有计数
      if (r.dropped > 0) log.info("push relay dropped (node rate limit)", { kind, dropped: r.dropped, ok: r.ok, failed: r.failed, devices: tokens.size });
      const undelivered = r.failed - r.dead.length - r.dropped;
      if (undelivered > 0) {
        // errors = relay 每条 item 的原因（去重计数，≤ 5 种 + 余数，见 push-relay-client）
        const fields = { ok: r.ok, failed: r.failed, kind, errors: r.errors, via: "push-relay" };
        if (transportLog) transportLog.push({ relay: true, ...fields, undelivered });
        else log.warn("push relay partial failure", fields);
      }
      // 没送达的只剩 dead / dropped ⇒ 当已了结（dropped 不重试：badge 同步的重试层不再追发）
      return { ok: r.ok, settled: r.dropped > 0 && undelivered <= 0, delivered: new Set(r.delivered.filter((t) => tokens.has(t))), path: "push-relay" };
    }
    if (this.cfg.apns && this.key) {
      const payload = JSON.stringify(payloadObj);
      const list = [...tokens];
      const results = await Promise.all(list.map((t) => this.deliver(t, payload, kind, transportLog)));
      return { ok: results.filter(Boolean).length, settled: false, delivered: new Set(list.filter((_, i) => results[i])), path: "direct" };
    }
    if (this.relayApns?.connected()) {
      const r = await this.relayApns.send([...tokens], payloadObj);
      if (r.failed > 0) {
        const fields = { ok: r.ok, failed: r.failed, kind, first: r.errors[0] };
        // badge：云侧判死的 token 下面就 purge（与直连 410 同待遇，不算丢），只把其余失败交给重试层定级；
        // relay 一批只收一条，`undelivered` 记这批里真没送达的台数（review#1：gave up 的 failed 按台数加总，不按条数）
        const undelivered = r.failed - (r.dead?.length ?? 0);
        if (transportLog) {
          if (undelivered > 0) transportLog.push({ relay: true, ...fields, undelivered });
        } else log.warn("relay APNs partial failure", fields);
      }
      // 云侧判定的终态失效 token 也要 purge —— 否则 relay 部署下死 token 永远留库无限重试
      // （直连路径在 deliver() 里自净，relay 路径靠这条回传补上）
      for (const t of r.dead ?? []) this.purge(t, { device: `…${t.slice(-8)}`, host: "relay", kind, status: null, reason: "relay reported the token dead" });
      return { ok: Math.max(0, Math.min(r.ok, tokens.size)), settled: false, path: "relay" };
    }
    return { ok: 0, settled: false, path: "none" };
  }

  /** T72：并入唯一 gateway started 的 APNs 事实；不含 key/keyId/teamId。
   *  2026-10-30 自节点 review · 节点形态（接了 pushRelayNode）⇒ 本地钥匙不参与：bundle / primary / issue 都是 null，`via: "push-relay"`；
   *  enabled = 注册成功没有（启动摘要早于首次注册时是 false）。 */
  startupState(): {
    enabled: boolean;
    bundle: string | null;
    primary: string | null;
    issue: "not_configured" | "invalid_key" | null;
    via?: "push-relay";
  } {
    if (this.pushRelayNode) return { enabled: this.enabled(), bundle: null, primary: null, issue: null, via: "push-relay" };
    return {
      enabled: this.enabled(),
      bundle: this.cfg.apns?.bundleId ?? null,
      primary: this.cfg.apns ? this.primary : null,
      issue: this.startupIssue,
    };
  }

  /** Fire-and-forget: never blocks or throws into the trigger site. */
  notifyProject(projectId: string, note: PushNote): void {
    if (!this.enabled()) return;
    void this.dispatch(projectId, note).catch((err) => log.warn("push dispatch failed", { err: err instanceof Error ? err.message : String(err) }));
  }

  /** 按人投递（人类 @ 提及）——只发被点名那几个人的设备，不做项目广播。
   *  **刻意不过滤项目静音**：静音挡的是项目级广播噪音，「有人 @ 你」是点名通道，
   *  用户拍板保留（静音 = 降噪，不是失联）。若将来给 notifyUsers 加了别的用途，
   *  那个调用方需要自己决定要不要按静音过滤。
   *  可见性由调用方保证（ws-hub 从 usersForProject 里映射目标）；这里只认 userIds。
   *  载荷仍走 buildProjectPushPayload：自定义数据必须在顶层 `body`，
   *  否则 iOS 上 content.data 恒 undefined、点推送不跳转（bugfind #1 @ c194d01）。 */
  notifyUsers(userIds: readonly string[], projectId: string, note: PushNote): void {
    if (!this.enabled() || userIds.length === 0) return;
    void this.dispatchUsers(userIds, projectId, note).catch((err) => log.warn("push dispatchUsers failed", { err: err instanceof Error ? err.message : String(err) }));
  }

  /** 2026-10-30 自节点 review · notifyUsers 的「等真结果」版（notify-local 的回执用：从前把交给通道的设备数当送达）。
   *  同扇出面、同载荷、同自净（不做 askBadge）；返回这几个人的设备里**确认送达**几台、没送达几台（限流丢弃 / 判死 / 拒绝 / 没通道都算没送达）。
   *  2026-10-30 自节点 review#2 · 所有人的设备并成**一次**扇出（relay 推送口 = 一次 `/send`；从前 notify-local 每人调一次、20 人并行，撞 relay 每节点 4 个并发、
   *  整批 503）；`perUser` = 按人归账（句柄 → 登记它的人）。隧道只回台数：多于一个人时才按人各发一次。永不抛。 */
  async notifyUsersResult(userIds: readonly string[], projectId: string, note: PushNote): Promise<{ ok: number; failed: number; perUser: Record<string, { ok: number; failed: number }> }> {
    const uids = [...new Set(userIds)];
    const owner = new Map<string, string>(); // token → 登记它的人（token 是主键，一台只属于一个人）
    const perUser: Record<string, { ok: number; failed: number }> = {};
    for (const uid of uids) {
      perUser[uid] = { ok: 0, failed: 0 };
      for (const t of this.db.devicesForUser(uid)) {
        if (owner.has(t)) continue;
        owner.set(t, uid);
        perUser[uid]!.failed++;
      }
    }
    const done = (): { ok: number; failed: number; perUser: Record<string, { ok: number; failed: number }> } => {
      let ok = 0;
      for (const v of Object.values(perUser)) ok += v.ok;
      return { ok, failed: owner.size - ok, perUser };
    };
    if (owner.size === 0 || !this.enabled()) return done();
    const payload = buildProjectPushPayload(projectId, note, this.space ?? undefined);
    const perDevice = !!this.pushRelayNode || (!!this.cfg.apns && !!this.key);
    const groups: Array<Set<string>> = perDevice || uids.length === 1 ? [new Set(owner.keys())] : uids.map((uid) => new Set([...owner].filter(([, u]) => u === uid).map(([t]) => t))).filter((g) => g.size > 0);
    try {
      const results = await Promise.all(groups.map((g) => this.fanCount(g, payload, "project")));
      groups.forEach((g, i) => {
        const r = results[i]!;
        if (r.delivered) {
          for (const t of r.delivered) {
            const uid = owner.get(t);
            if (uid && g.has(t)) {
              perUser[uid]!.ok++;
              perUser[uid]!.failed--;
            }
          }
          return;
        }
        // 只回台数（隧道 / 没注册的 0）：这一组只属于一个人
        const uid = owner.get(g.values().next().value as string);
        const ok = Math.max(0, Math.min(r.ok, g.size));
        if (uid && ok > 0) {
          perUser[uid]!.ok += ok;
          perUser[uid]!.failed -= ok;
        }
      });
    } catch (err) {
      log.warn("push notifyUsersResult failed", { err: err instanceof Error ? err.message : String(err) });
      for (const uid of uids) {
        perUser[uid]!.failed += perUser[uid]!.ok;
        perUser[uid]!.ok = 0;
      }
    }
    return done();
  }

  /** 账号级额度提醒：只发这几个人的设备（调用方传 Space 管理员），不做项目可见性过滤。
   *  返回是否**至少送达一台设备**：调用方据此决定水位是否越档——APNs 未配置、
   *  无注册设备、全部投递失败都算 false（fire-and-forget 会把失败当已通知永久跳过）。 */
  async notifyUsage(userIds: readonly string[], note: PushNote): Promise<boolean> {
    if (!this.enabled()) return false;
    try {
      return await this.dispatchUsage(userIds, note);
    } catch (err) {
      log.warn("push dispatchUsage failed", { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** ask 角标同步（fire-and-forget，与 notifyProject 同规矩不阻塞触发点）。
   *  badge 是**按人**的数（各人可见的房间集合不同），所以逐用户建载荷、只发他自己的设备 ——
   *  不能像项目推送那样一份载荷扇全员。 */
  syncAskBadges(entries: ReadonlyArray<{ userId: string; badge: number }>): void {
    if (!this.enabled()) return;
    // 每人一个代号，先于任何 await 定格：同一轮里后到的 sync 立刻让在途重试失效。
    const jobs = entries.map((e) => {
      const gen = (this.badgeGen.get(e.userId) ?? 0) + 1;
      this.badgeGen.set(e.userId, gen);
      return { entry: e, gen };
    });
    void (async () => {
      for (const job of jobs) await this.syncOneBadge(job.entry, job.gen);
    })().catch((err) => log.warn("badge sync dispatch failed", { err: err instanceof Error ? err.message : String(err) }));
  }

  /**
   * 单人角标同步 + **瞬时失败重试**（2026-09-03 Meng 报「iOS 角标 1 下不去」的病根）：
   * 作答后的 badge=0 是这台手机唯一的清零信号 —— 它撞上一次 APNs 连接重置（ECONNRESET）
   * 就永远丢了，角标从此挂住。这里对「有设备却一台都没送达」重试（默认 1s / 4s 两次），
   * 每次重取设备表（终态坏 token 已被 deliver 自净、不再算进"没送达"），并以代号守序：
   * 期间又来一次 sync 就把这轮让掉，由新值接手。三次仍失败落 WARN，交给 WS 帧的
   * `askBadge`（auth.ok / proj）在 App 下次打开时兜底校正。
   *
   * T265 · 日志级别跟着「还重不重试」走：传输失败由 fan/deliver 收进 `transportLog`；还会重试的在这里逐条落 **info**
   * （`user` + `attempt` + `willRetry:true`），重试送达补一行 info `badge sync recovered`；WARN 只留给真丢了的 ——
   * `badge sync gave up`（用尽重试；或部分设备没送达而本轮已算送达、那几台不会再重试，`partial:true`）。
   * qmvyodom3 · `gave up` 一行答全：`failedDevices`（直连每台 `{device, host, reason, status}`；relay 一批 `{relay, via, undelivered, errors | first}`；
   * 直连被正式拒收、没被 purge 的那几台 `reason:"rejected"`，细节在 deliver 那条 WARN 上）、`failed` 台数、`ms`（从这轮起算）。
   * 不再重试的那几条传输失败（`willRetry:false`）因此落 debug：它们的事实都在 `gave up` 上。
   * 从前首发 ECONNRESET 就落 WARN、重试成功无出口：一条自愈的抖动在 err.log 里与真丢角标长得一样。
   */
  private async syncOneBadge(e: { userId: string; badge: number }, gen: number): Promise<void> {
    const payload = buildBadgeSyncPayload(e.badge);
    const startedAt = Date.now();
    const user = e.userId.slice(0, 8);
    for (let attempt = 0; ; attempt++) {
      if (this.badgeGen.get(e.userId) !== gen) return; // 被更新的 sync 取代
      const tokens = new Set(this.db.devicesForUser(e.userId));
      if (tokens.size === 0) return;
      const transportLog: Array<Record<string, unknown>> = [];
      // 2026-10-30 自节点 review#2 · 直接读 fanCount：`settled`（relay 限流丢了，契约不重试）只管这里的重试，不再冒充「送达」
      const fanned = await this.fanCount(tokens, payload, "badge", transportLog);
      const delivered = fanned.ok > 0;
      const delay = this.badgeRetryDelaysMs[attempt];
      const willRetry = !delivered && !fanned.settled && delay !== undefined;
      for (const f of transportLog) log[willRetry ? "info" : "debug"](f.relay ? "relay APNs partial failure" : "APNs transport error", { user, ...f, attempt: attempt + 1, willRetry });
      if (delivered) {
        if (attempt > 0) log.info("badge sync recovered", { user, badge: e.badge, attempts: attempt + 1, ms: Date.now() - startedAt });
        if (transportLog.length > 0) {
          const failedDevices = this.badgeFailedDevices(e.userId, tokens, fanned, transportLog);
          log.warn("badge sync gave up", { user, badge: e.badge, attempts: attempt + 1, devices: tokens.size, partial: true, failed: failedCount(failedDevices), failedDevices, ms: Date.now() - startedAt });
        }
        return;
      }
      // relay 每节点限流丢掉的：不重试（drop 行 fanCount 已落 info），也不算 gave up
      if (fanned.settled) return;
      if (!willRetry) {
        const failedDevices = this.badgeFailedDevices(e.userId, tokens, fanned, transportLog);
        log.warn("badge sync gave up", { user, badge: e.badge, attempts: attempt + 1, devices: tokens.size, failed: failedCount(failedDevices), failedDevices, ms: Date.now() - startedAt });
        return;
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  /** qmvyodom3 · `badge sync gave up` 的 failedDevices：本轮 transportLog 的每一条（直连每台、relay 一批），再补直连路径上
   *  没送达、没被 purge、也不在 transportLog 里的设备（正式拒收不进 transportLog，由 deliver 自己 WARN）。 */
  private badgeFailedDevices(userId: string, tokens: ReadonlySet<string>, fanned: { delivered?: ReadonlySet<string>; path: FanPath }, transportLog: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    const named = new Set<unknown>();
    for (const f of transportLog) {
      if (f.relay) {
        out.push({ relay: true, via: f.via ?? "relay", undelivered: f.undelivered, ...(f.errors !== undefined ? { errors: f.errors } : {}), ...(f.first !== undefined ? { first: f.first } : {}) });
      } else {
        named.add(f.device);
        out.push({ device: f.device, host: f.host, reason: f.reason ?? null, status: f.status ?? null });
      }
    }
    if (fanned.path === "direct") {
      const still = new Set(this.db.devicesForUser(userId));
      for (const t of tokens) {
        if (fanned.delivered?.has(t) || !still.has(t)) continue;
        const { device, host } = this.attribution(t, this.tokenHost.get(t) ?? this.primary, "badge");
        if (!named.has(device)) out.push({ device, host, reason: "rejected", status: null });
      }
    }
    return out;
  }

  private async dispatchUsage(userIds: readonly string[], note: PushNote): Promise<boolean> {
    const tokens = new Set<string>();
    for (const uid of userIds) for (const t of this.db.devicesForUser(uid)) tokens.add(t);
    return this.fan(tokens, {
      aps: { alert: { title: note.title ?? "GenkiAI Studio", body: note.body }, sound: IOS_PUSH_SOUND, "thread-id": "cli-usage" },
    }, "cli-usage");
  }

  private async dispatch(projectId: string, note: PushNote): Promise<void> {
    // 收件人经 pushTargetsForProject（已剔除把本项目静音的用户）
    const users = this.db.pushTargetsForProject(projectId);
    // ask 卡 alert 驮角标：badge 是按人的绝对值 —— 逐用户建载荷、各发各的设备
    // （与 syncAskBadges 同理由；为什么驮见 PushNote.askBadge 注释）
    if (note.askBadge && this.askBadgeProvider) {
      for (const u of users) {
        const tokens = new Set(this.db.devicesForUser(u.id));
        if (tokens.size === 0) continue;
        await this.fan(tokens, buildProjectPushPayload(projectId, { ...note, badge: this.askBadgeProvider(u.id) }, this.space ?? undefined), "project");
      }
      return;
    }
    const tokens = new Set<string>();
    for (const u of users) for (const t of this.db.devicesForUser(u.id)) tokens.add(t);
    await this.fan(tokens, buildProjectPushPayload(projectId, note, this.space ?? undefined), "project");
  }

  /** dispatch 的按人版：扇出面从 usersForProject 换成传入的 userIds，其余一致
   *  （同一 buildProjectPushPayload、同一 token 去重、同一 deliver 自净）。 */
  private async dispatchUsers(userIds: readonly string[], projectId: string, note: PushNote): Promise<void> {
    const uids = [...new Set(userIds)];
    // ask 卡 alert 驮角标（askerScoped 那条路）：同 dispatch，逐用户注入他自己的绝对值
    if (note.askBadge && this.askBadgeProvider) {
      for (const uid of uids) {
        const tokens = new Set(this.db.devicesForUser(uid));
        if (tokens.size === 0) continue;
        await this.fan(tokens, buildProjectPushPayload(projectId, { ...note, badge: this.askBadgeProvider(uid) }, this.space ?? undefined), "project");
      }
      return;
    }
    const tokens = new Set<string>();
    for (const uid of uids) for (const t of this.db.devicesForUser(uid)) tokens.add(t);
    await this.fan(tokens, buildProjectPushPayload(projectId, note, this.space ?? undefined), "project");
  }

  /** Try the token's known/primary env; on wrong-env, retry the other; purge if dead.
   *  返回该设备是否送达（notifyUsage 据此聚合"至少一台成功"；网络异常吞掉返回 false）。 */
  /** 统一绝对期限：超时先 abort，再等 transport settle。否则原请求仍在飞，重试会重叠。
   *  reason 保持 timeout after，区别于网络错和直接调用 post 时的 stream timeout。 */
  private async send(host: string, token: string, payload: string): Promise<SendResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutResult = (): SendResult => ({ status: 0, body: "", reason: `timeout after ${this.timeoutMs}ms` });
    // 不 unref：无响应时仍须保留计时器，才能触发取消及收尾。
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const r = await this.transport(host, token, payload, controller.signal);
      return timedOut ? timeoutResult() : r;
    } catch (err) {
      return timedOut ? timeoutResult() : { status: 0, body: "", reason: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 失败 warn 的统一归因字段（T111）：token 尾 8 位（**禁全 token**）、目标 host
   *  （prod/sandbox）、payload 类别 —— 让一条 warn 独立回答「哪台设备/哪个环境/什么
   *  推送/为何失败」。 */
  private attribution(token: string, host: string, kind: PushKind): Record<string, unknown> {
    return { device: `…${token.slice(-8)}`, host: hostLabel(host), kind };
  }

  private async deliver(token: string, payload: string, kind: PushKind, transportLog?: Array<Record<string, unknown>>): Promise<boolean> {
    const first = this.tokenHost.get(token) ?? this.primary;
    // 一次 deliver 共用一次传输重试预算，换环境不重置；badge 已由 syncOneBadge 重试，
    // 不在这里叠加第二层（否则次数翻倍，且绕过新 badge 代号的顺序检查）。
    let retried = false;
    const resultFields = (r: SendResult, bodyLimit = 140): Record<string, unknown> => ({
      status: r.status, body: r.body.slice(0, bodyLimit), ...(r.reason ? { reason: r.reason } : {}),
    });
    const send = async (host: string): Promise<SendResult> => {
      const r = await this.send(host, token, payload);
      if (kind === "badge" || retried || !isTransportError(r)) return r;
      retried = true;
      const retry = await this.send(host, token, payload);
      // 收到 HTTP 响应后记录真实重试结果；正式拒绝继续走原来的 WARN / token 处理。
      // 仍是传输失败时由下方统一落一条 WARN，不在首错和重试两处重复告警。
      if (!isTransportError(retry)) {
        log.info("APNs transport error", { ...this.attribution(token, host, kind), ...resultFields(r), retried: true, result: resultFields(retry) });
      }
      return retry;
    };
    const warnFailure = (r: SendResult, host: string, message: string, statuses?: { s1: number; s2: number }): void => {
      const transportError = isTransportError(r);
      const fields = {
        ...this.attribution(token, host, kind), ...statuses, ...resultFields(r, statuses ? 120 : 140),
        ...(transportError || retried ? { retried, result: resultFields(r) } : {}),
      };
      // T265 · badge 的传输失败交给 syncOneBadge 定级（重试在它那一层）；正式拒绝仍在这里 WARN。
      if (transportError && transportLog) {
        transportLog.push(fields);
        return;
      }
      log.warn(transportError ? "APNs transport error" : message, fields);
    };
    try {
      const other = first === PROD_HOST ? SANDBOX_HOST : PROD_HOST;

      const r1 = await send(first);
      if (r1.status >= 200 && r1.status < 300) {
        this.tokenHost.set(token, first);
        return true;
      }
      if (r1.status === 410 || (r1.status === 400 && /Unregistered/i.test(r1.body))) {
        this.purge(token, { ...this.attribution(token, first, kind), status: r1.status, reason: apnsReasonOf(r1) });
        return false;
      }
      if (r1.status === 400 && /BadDeviceToken|BadEnvironmentKeyInToken/i.test(r1.body)) {
        const r2 = await send(other);
        if (r2.status >= 200 && r2.status < 300) {
          this.tokenHost.set(token, other);
          return true;
        }
        if (r2.status === 410 || (r2.status === 400 && /BadDeviceToken|Unregistered/i.test(r2.body))) {
          this.purge(token, { ...this.attribution(token, other, kind), status: r2.status, reason: apnsReasonOf(r2), firstStatus: r1.status });
          return false;
        }
        warnFailure(r2, other, "APNs rejected on both envs", { s1: r1.status, s2: r2.status });
        return false;
      }
      warnFailure(r1, first, "APNs rejected a push");
      return false;
    } catch (err) {
      log.warn("APNs delivery threw", { ...this.attribution(token, first, kind), err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** 2026-10-30 自节点 · relay 推送口心跳拉回的死句柄（`PushRelayClient.onDead`，studio.ts 接）：逐个 purge。
   *  2026-10-30 自节点 review#2 · 回**没删掉的条数**（库锁 / 盘满）：> 0 ⇒ PushRelayClient 不推游标、下一拍重拉同一批（从前吞错、游标照走）。
   *  只删判死之后没再登记过的行：last_seen_at 晚于 relay 的 `at`、或不早于本机发出那次 `/dead` 的时刻（拉的时候手机重新登记了）⇒ 留着
   *  （真死的话下一次 `/send` relay 照样回 dead，那条路再删）。本地已没有这一行 ⇒ 跳过。 */
  purgeRelayDead(dead: readonly PushDeadEntry[]): number {
    let failed = 0;
    const seen = new Set<string>();
    for (const d of dead) {
      if (seen.has(d.handle)) continue;
      seen.add(d.handle);
      const seenAt = this.deviceSeenAt(d.handle);
      if (seenAt === null) continue;
      if (seenAt !== undefined && (seenAt > d.at || seenAt >= d.fetchedAt)) {
        log.info("push relay dead entry skipped (device re-registered after it died)", { device: `…${d.handle.slice(-8)}`, deadAt: d.at, seenAt });
        continue;
      }
      if (!this.purge(d.handle, { device: `…${d.handle.slice(-8)}`, host: "push-relay", kind: "dead-list", status: null, reason: "push relay dead list" })) failed++;
    }
    return failed;
  }

  /**
   * 死 token 自净（直连 410 / 两边环境都拒、relay 回的 dead 名单）。T318 · 恰一行 INFO `APNs device token purged`（device 只留尾 8 位）：
   * 从前零行，只有先撞了 ECONNRESET 的那一次才因 transport error 行被看见；删不掉库行 ⇒ WARN（下一次推送还会再撞它）。
   * 2026-10-30 自节点 review#2 · 回删成没有（删掉 / 本来就没有 = true；库抛错 = false），purgeRelayDead 据此不推游标。
   * 那一行还答「它为什么又在表里」：删之前读这一行，带 user（人的 id 前 8 位，与 badge 行同一种）、registeredAgoMs（判死之后重新登记是新行，
   * created_at 就是登记回来的时刻）、seenAgoMs；purgedBefore = 本进程里这一枚此前被判死删过几次（> 0 时另带 lastPurgedAgoMs）。
   * 那一行读不出来（冒烟的假库没有 raw / 库抛错 / 本来就没有）⇒ user 那三格缺席，purgedBefore 照带。「谁登记回来的」在 `noteDeviceRegistered` 的边沿行上。
   */
  private purge(token: string, why: Record<string, unknown>): boolean {
    this.tokenHost.delete(token);
    const now = Date.now();
    const row = this.deviceRow(token);
    const prior = purgeLedger.get(token);
    const who: Record<string, unknown> = {
      ...(row?.userId ? { user: row.userId.slice(0, 8) } : {}),
      ...(typeof row?.createdAt === "number" ? { registeredAgoMs: Math.max(0, now - row.createdAt) } : {}),
      ...(typeof row?.lastSeenAt === "number" ? { seenAgoMs: Math.max(0, now - row.lastSeenAt) } : {}),
      purgedBefore: prior?.count ?? 0,
      ...(prior ? { lastPurgedAgoMs: Math.max(0, now - prior.at) } : {}),
    };
    try {
      this.db.deleteDevice(token);
      notePurged(token, now);
      log.info("APNs device token purged", { ...why, ...who });
      return true;
    } catch (err) {
      log.warn("APNs device token purge failed", { ...why, err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** purge 行的归属三格用的登记行（只给日志读，不参与删不删的判断；同 deviceSeenAt 走 `db.raw` 的只读查询）。
   *  null = 没这一行；undefined = 读不出（冒烟的假库没有 raw / 库抛错）。读得出的行里，某一列不是有限数字（或 user_id 不是字符串）⇒ 那一格是 undefined。 */
  private deviceRowStmt: { get: (token: string) => unknown } | null | undefined = undefined;
  private deviceRow(token: string): { userId: string | undefined; createdAt: number | undefined; lastSeenAt: number | undefined } | null | undefined {
    try {
      if (this.deviceRowStmt === undefined) {
        const raw = (this.db as { raw?: { prepare?: (sql: string) => { get: (token: string) => unknown } } }).raw;
        this.deviceRowStmt = typeof raw?.prepare === "function" ? raw.prepare("SELECT user_id, created_at, last_seen_at FROM device_tokens WHERE token = ?") : null;
      }
      if (!this.deviceRowStmt) return undefined;
      const row = this.deviceRowStmt.get(token) as { user_id?: unknown; created_at?: unknown; last_seen_at?: unknown } | undefined;
      if (!row) return null;
      const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      return { userId: typeof row.user_id === "string" && row.user_id ? row.user_id : undefined, createdAt: num(row.created_at), lastSeenAt: num(row.last_seen_at) };
    } catch {
      return undefined;
    }
  }

  /** 2026-10-30 自节点 review#2 · 这台设备行的 last_seen_at（每次登记 / 续登 = 本机 now；db.ts 没有单读的口，走 `db.raw` 的只读查询）。
   *  null = 没这一行；undefined = 读不出（冒烟的假库没有 raw / 库抛错）⇒ 调用方按老规矩直接删。 */
  private seenStmt: { get: (token: string) => unknown } | null | undefined = undefined;
  private deviceSeenAt(token: string): number | null | undefined {
    try {
      if (this.seenStmt === undefined) {
        const raw = (this.db as { raw?: { prepare?: (sql: string) => { get: (token: string) => unknown } } }).raw;
        this.seenStmt = typeof raw?.prepare === "function" ? raw.prepare("SELECT last_seen_at FROM device_tokens WHERE token = ?") : null;
      }
      if (!this.seenStmt) return undefined;
      const row = this.seenStmt.get(token) as { last_seen_at?: unknown } | undefined;
      if (!row) return null;
      return typeof row.last_seen_at === "number" && Number.isFinite(row.last_seen_at) ? row.last_seen_at : undefined;
    } catch {
      return undefined;
    }
  }

  private authToken(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && now - this.jwt.iat < 3000) return this.jwt.token; // refresh well under APNs' 60-min cap
    const header = b64url(JSON.stringify({ alg: "ES256", kid: this.cfg.apns!.keyId }));
    const payload = b64url(JSON.stringify({ iss: this.cfg.apns!.teamId, iat: now }));
    const signingInput = `${header}.${payload}`;
    const sig = sign("sha256", Buffer.from(signingInput), { key: this.key!, dsaEncoding: "ieee-p1363" });
    const token = `${signingInput}.${b64url(sig)}`;
    this.jwt = { token, iat: now };
    return token;
  }

  private ensureSession(host: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = http2.connect(host);
    s.on("error", () => {
      s.destroy();
      if (this.sessions.get(host) === s) this.sessions.delete(host);
    });
    s.on("close", () => {
      if (this.sessions.get(host) === s) this.sessions.delete(host);
    });
    s.unref(); // an idle APNs connection must not keep the process alive
    this.sessions.set(host, s);
    return s;
  }

  private post(host: string, deviceToken: string, payload: string, signal?: AbortSignal): Promise<SendResult> {
    return new Promise((resolve) => {
      let timedOut = false;
      const timeoutResult = (): SendResult => ({ status: 0, body: "", reason: `timeout(stream) after ${this.timeoutMs}ms` });
      if (signal?.aborted) return resolve(timeoutResult());
      let session: http2.ClientHttp2Session;
      try {
        session = this.ensureSession(host);
      } catch (err) {
        // 连接建立失败：带原因，不再折叠成零信息哑值（T111）
        return resolve({ status: 0, body: "", reason: `connect: ${err instanceof Error ? err.message : String(err)}` });
      }
      const req = session.request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${this.authToken()}`,
        "apns-topic": this.cfg.apns!.bundleId,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      });
      let status = 0;
      let body = "";
      req.on("response", (h) => {
        status = Number(h[":status"]) || 0;
      });
      req.setEncoding("utf8");
      req.on("data", (c: string) => {
        body += c;
      });
      const abort = (): void => {
        timedOut = true;
        req.destroy();
      };
      const finish = (r: SendResult): void => {
        signal?.removeEventListener("abort", abort);
        resolve(r);
      };
      // 取消可能先触发 end/error：此时只等 close，确保原流已关闭才允许下一次发送。
      req.on("end", () => { if (!timedOut) finish({ status, body }); });
      req.on("error", (err) => { if (!timedOut) finish({ status: 0, body: "", reason: err.message }); });
      req.on("close", () => finish(timedOut ? timeoutResult() : status ? { status, body } : { status: 0, body: "", reason: "stream closed without response" }));
      if (signal) {
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      } else {
        // 直接 post 的测试/调用者没有 send 的 deadline 时，仍销毁无响应流并等 close。
        req.setTimeout(this.timeoutMs, abort);
      }
      if (!timedOut) req.end(payload);
    });
  }

  shutdown(): void {
    for (const s of this.sessions.values()) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
  }
}
