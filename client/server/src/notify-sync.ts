/**
 * NotifySync · 把这台 Studio 的推送登记簿交给 relay 的 Notify 通道（2026-10-23 Ethan：「把推送做到 relay 上，让其脱离 Space」）。
 *
 * 交什么：每个已注册用户的邮箱 / 显示名 / APNs device token / Web Push 订阅，加上这台 Studio 的 VAPID 对（订阅只认签发它的那对钥匙，
 * relay 替它签）、APNs topic（bundle id）与这个 Space 在目录里的地址（`spaceRefOf(cfg).url`；relay 只拿它比对，载荷里的 `space.url` 由 relay 按规范域自己推）。
 * 整份替换：被删的设备、离开的成员下一帧就从 relay 消失。
 * 走哪条路：租户 Space 走 relay 隧道帧 `notify.sync`（relay-client.ts）；母舰（有管理口、没有隧道）走 `POST /admin/notify/sync`（relay-admin.ts）。
 * 两样都没有 ⇒ 不同步（席位 env 也不带 GENKIAI_NOTIFY_URL，genkiai-notify 如实说没接）。
 *
 * 回来什么：relay 给每个人铸的稳定 id（`nt_…`，按小写邮箱跨 Space 同一人；不是凭据）+ 这台 Studio 的 **host secret**（`{ tenant, secret }`，
 * 铸 token 用）。两样都落 kv（`notify:ids` / `notify:grant`），重启后、首帧回来之前提示词也有得写。
 *
 * 席位拿到的凭据 = **notify token**（提示词里仍叫 notify id，2026-10-23 Ethan：「notify id 串要是合成的串，要和 Space 的 project / assistant 绑定，
 * 每次 AI 请求拿到的都是新的串」）：`ntk_<base64url{ t: tenant, p: 稳定 id, j: projectId, e: 过期 ms, n: 随机, r: 房间显示名 }>.<HMAC-SHA256 前 20 字节>`，
 * 每次起轮按人 × 项目现铸（`tokenFor`），24 h 过期；relay 验签即认（relay/src/notify.ts `resolveToken`，算法是那边的手抄副本，改要同步）。
 * T350 · 定时任务的轮铸的 token 多一个声明 `m` = 这一轮在任务 Logs 里那一行的消息 id：relay 把它放进载荷的 `row`，点开推送落到那一行。
 * 任务席不用传任何参数；老 relay 不认 `m`，token 照样有效，只是推送不带行。
 * `r` = 项目名 / Assistant 席位名（`notifyRoomNameOf`，与 Studio 自己的项目推送同一缺省）：relay 据此把推送标题盖成「房间名 [Space]」
 *（Ethan 2026-10-26：Logs 里定时任务 / Auto-Run 轮的推送要看得出是哪个 project）。
 * 一枚 token 只说得清「谁、哪个 Space、哪个项目」，点开推送就落到那个项目；泄露的窗口只有一天。
 *
 * 触发：hello.ok（relay-client 回调）/ 设备登记与注销 / 浏览器订阅增删 / Team 变化 / 登录 upsert（member-sync 的同一组事件）；去抖 750 ms；
 * 开机延迟 3 s（与 member-sync 同节奏，启动期 relay 隧道还没好）。
 */
import { createHmac, randomBytes } from "node:crypto";
import { TASK_ROW_ID_RE } from "@genkiai-studio/shared/cron";
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";
import type { RelayHostClient, NotifySyncPayload, NotifyGrant } from "./relay-client.js";
import type { RelayAdmin } from "./relay-admin.js";
import type { PushSpaceRef } from "./push.js";

const log = createLogger("notify-sync");

export const NOTIFY_IDS_KV = "notify:ids";
export const NOTIFY_GRANT_KV = "notify:grant";
export const NOTIFY_SYNC_DEBOUNCE_MS = 750;
export const NOTIFY_SYNC_BOOT_DELAY_MS = 3_000;
/** 母舰的 tenant 名（relay 登记簿里按它记这台 Studio 的设备）。与 member-sync 的 MOTHERSHIP_MEMBER_SOURCE 同值。 */
export const NOTIFY_MOTHERSHIP_TENANT = "zion";
/** token 有效期（与 relay NOTIFY_TOKEN_TTL_MS 同值；提示词与 skill 里写的 24 h 就是它） */
export const NOTIFY_TOKEN_TTL_MS = 24 * 60 * 60_000;
export const NOTIFY_TOKEN_PREFIX = "ntk_";
const NOTIFY_ID_RE = /^nt_[A-Za-z0-9_-]{20}$/;
const TENANT_RE = /^[a-z0-9-]{1,32}$/;

/** token 里房间显示名的上限，按码点算（relay notify.ts `NOTIFY_ROOM_NAME_MAX` 同值）。 */
export const NOTIFY_ROOM_NAME_MAX = 48;

/** 房间显示名收口（relay notify.ts `notifyRoomName` 的同规则副本）：控制字符与空白折成一个空格、去首尾、按码点截到上限；空 ⇒ null。 */
export function notifyRoomName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  if (!s) return null;
  return Array.from(s).slice(0, NOTIFY_ROOM_NAME_MAX).join("").trim() || null;
}

/** token 绑定的房间叫什么：Assistant 房（`staff:<id>`）= 席位名，项目 = 项目名；查不到名字 ⇒ 与 Studio 自己的推送同一缺省
 *  （`pushToSeatRoom` 的 Assistant / notifier `projectTitle` 的 GenkiAI）；null（只到 Space 首页）⇒ 不带。 */
export function notifyRoomNameOf(projectId: string | null, names: { projectName: (id: string) => string | null | undefined; staffName: (id: string) => string | null | undefined }): string | null {
  if (!projectId) return null;
  if (projectId.startsWith("staff:")) return notifyRoomName(names.staffName(projectId.slice("staff:".length))) ?? "Assistant";
  return notifyRoomName(names.projectName(projectId)) ?? "GenkiAI";
}

/** token 的可选声明（T350）：`row` = 任务 Logs 那一行的消息 id，只有定时任务的轮传。 */
export interface NotifyTokenOpts {
  row?: string | null;
}

/** 席位提示词取 token 的口：按 userId × 项目（Assistant 房间 = `staff:<id>`；null = 只到 Space 首页）。没接 / 没回 ⇒ null。 */
export type NotifyIdOf = (userId: string, projectId: string | null, opts?: NotifyTokenOpts) => string | null;

export interface NotifySyncDeps {
  db: Pick<StudioDb, "listUsers" | "devicesAll" | "webPushAllByUser" | "kvGet" | "kvSet">;
  /** 租户 Space：隧道；null = 没有 */
  relayClient: Pick<RelayHostClient, "sendNotifySync" | "setNotifyProvider" | "onNotifyIds"> | null;
  /** 母舰：管理口；null = 没有 */
  relayAdmin: Pick<RelayAdmin, "pushNotifySync"> | null;
  /** 这台 Studio 的 VAPID 对（web-push.ts exportKeys）；null = 没有 Web Push */
  vapid: () => NotifySyncPayload["vapid"] | null;
  apnsTopic: string | null;
  /** 这个 Space 的身份（push.ts spaceRefOf）：`url` 随 sync 交给 relay 比对（载荷里的 space.url 由 relay 自己推）；缺省只带 sub */
  space?: PushSpaceRef;
  /** token 里签的房间显示名（studio.ts 接 `notifyRoomNameOf` + 项目注册表 / Assistant 席位）；缺席 ⇒ 不签，relay 按 projectId 退 */
  roomName?: (projectId: string) => string | null;
  now?: () => number;
}

/** 铸一枚 token（relay/src/notify.ts `mintNotifyToken` 的手抄副本：同一载荷字段、同一签名算法）。 */
export function mintNotifyToken(secret: string, claims: { tenant: string; person: string; projectId: string | null; exp: number; room?: string | null; row?: string | null }): string {
  const room = notifyRoomName(claims.room);
  // T350 · 行 id 形状不对就不签（relay `notifyRow` 同规则）；没有项目作用域的 token 不带行
  const row = claims.projectId && typeof claims.row === "string" && TASK_ROW_ID_RE.test(claims.row) ? claims.row : null;
  const payload = Buffer.from(JSON.stringify({ t: claims.tenant, p: claims.person, j: claims.projectId, e: claims.exp, n: randomBytes(4).toString("base64url"), ...(room ? { r: room } : {}), ...(row ? { m: row } : {}) }), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest().subarray(0, 20).toString("base64url");
  return `${NOTIFY_TOKEN_PREFIX}${payload}.${sig}`;
}

export class NotifySync {
  private ids = new Map<string, string>();
  private grant: NotifyGrant | null = null;
  private timer: NodeJS.Timeout | null = null;
  private boot: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;
  private lastKey = "";
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;

  constructor(private readonly deps: NotifySyncDeps) {
    this.loadCache();
    this.deps.relayClient?.setNotifyProvider(() => this.payload());
    this.deps.relayClient?.onNotifyIds((ids, grant) => this.adoptIds(ids, grant, "tunnel"));
  }

  /** 有没有一条路可走（席位 env 带不带 GENKIAI_NOTIFY_URL 看这个）。 */
  available(): boolean {
    return !!(this.deps.relayClient || this.deps.relayAdmin);
  }

  /** 这个人的稳定 id（小写邮箱查）；relay 还没回 / 不在登记簿 ⇒ null。只给 token 用，不进提示词。 */
  idOf(email: string | null | undefined): string | null {
    if (!email) return null;
    return this.ids.get(email.trim().toLowerCase()) ?? null;
  }

  /** 给席位的凭据：这个人 × 这个项目的新 token（每次调用都是新串）。没 id / relay 还没交 secret ⇒ null。 */
  tokenFor(email: string | null | undefined, projectId: string | null, opts?: NotifyTokenOpts): string | null {
    const person = this.idOf(email);
    if (!person || !this.grant) return null;
    const now = (this.deps.now ?? Date.now)();
    const room = projectId && this.deps.roomName ? this.deps.roomName(projectId) : null;
    return mintNotifyToken(this.grant.secret, { tenant: this.grant.tenant, person, projectId: projectId || null, exp: now + NOTIFY_TOKEN_TTL_MS, room, row: opts?.row ?? null });
  }

  status(): { available: boolean; ids: number; grant: boolean; lastSyncAt: number | null; lastError: string | null } {
    return { available: this.available(), ids: this.ids.size, grant: !!this.grant, lastSyncAt: this.lastSyncAt, lastError: this.lastError };
  }

  start(): void {
    if (!this.available()) return;
    this.boot = setTimeout(() => {
      this.boot = null;
      this.schedule("boot");
    }, NOTIFY_SYNC_BOOT_DELAY_MS);
    this.boot.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.boot) clearTimeout(this.boot);
    this.timer = null;
    this.boot = null;
  }

  /** 登记簿可能变了：去抖后整份推一次。 */
  schedule(reason: string): void {
    if (this.stopped || !this.available()) return;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(reason);
    }, NOTIFY_SYNC_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  /** 立刻推一次（hello.ok 后 relay-client 直接调 sendNotifySync；这里给母舰路与冒烟用）。 */
  flush(reason: string): Promise<void> {
    if (this.inflight) {
      this.dirty = true;
      return this.inflight;
    }
    this.inflight = (async () => {
      while (this.dirty && !this.stopped) {
        this.dirty = false;
        await this.pushOnce(reason);
      }
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** 这台 Studio 的整份登记簿（relay-client 的 provider 也用它）。 */
  payload(): NotifySyncPayload {
    const users = this.deps.db.listUsers();
    const apnsByUser = new Map<string, string[]>();
    for (const d of this.deps.db.devicesAll()) {
      const list = apnsByUser.get(d.userId) ?? [];
      if (list.length < 20) list.push(d.token);
      apnsByUser.set(d.userId, list);
    }
    const webByUser = new Map<string, Array<{ endpoint: string; p256dh: string; auth: string }>>();
    for (const s of this.deps.db.webPushAllByUser()) {
      const list = webByUser.get(s.userId) ?? [];
      if (list.length < 20) list.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth });
      webByUser.set(s.userId, list);
    }
    const vapid = this.deps.vapid();
    const spaceUrl = this.deps.space?.url?.trim().replace(/\/+$/, "") ?? "";
    return {
      users: users.map((u) => ({ email: u.email.trim().toLowerCase(), name: u.name, apns: apnsByUser.get(u.id) ?? [], web: webByUser.get(u.id) ?? [] })),
      ...(this.deps.apnsTopic ? { apnsTopic: this.deps.apnsTopic } : {}),
      ...(vapid ? { vapid } : {}),
      ...(spaceUrl ? { spaceUrl } : {}),
    };
  }

  private async pushOnce(reason: string): Promise<void> {
    let payload: NotifySyncPayload;
    try {
      payload = this.payload();
    } catch (err) {
      log.warn("notify payload unavailable", { reason, err: err instanceof Error ? err.message : String(err) });
      return;
    }
    const key = JSON.stringify(payload);
    if (key === this.lastKey && reason !== "boot" && reason !== "hello") return;
    if (this.deps.relayClient) {
      const sent = this.deps.relayClient.sendNotifySync();
      if (sent) this.lastKey = key;
      return; // 隧道回执经 onNotifyIds 回来
    }
    if (this.deps.relayAdmin) {
      const r = await this.deps.relayAdmin.pushNotifySync({ tenant: NOTIFY_MOTHERSHIP_TENANT, ...payload });
      if (r.ok) {
        this.lastKey = key;
        this.adoptIds(r.ids, r.grant, "admin");
        this.lastError = null;
        log.info("notify registry synced", { reason, via: "admin", people: payload.users.length, upstreamMs: r.upstream.ms });
      } else {
        this.lastError = r.detail;
        log.warn("notify registry sync failed", { reason, via: "admin", detail: r.detail });
      }
    }
  }

  /** 回执：稳定 id 表 + host secret。两样都落 kv（变了才写）。 */
  adoptIds(ids: Record<string, string>, grant: NotifyGrant | null, via: string): void {
    let changed = false;
    for (const [email, id] of Object.entries(ids)) {
      const key = email.trim().toLowerCase();
      if (typeof id !== "string" || !NOTIFY_ID_RE.test(id)) continue;
      if (this.ids.get(key) !== id) {
        this.ids.set(key, id);
        changed = true;
      }
    }
    this.lastSyncAt = (this.deps.now ?? Date.now)();
    if (changed) {
      this.deps.db.kvSet(NOTIFY_IDS_KV, JSON.stringify(Object.fromEntries(this.ids)));
      log.info("notify ids updated", { via, count: this.ids.size });
    }
    if (grant && TENANT_RE.test(grant.tenant) && grant.secret.length >= 16 && (this.grant?.tenant !== grant.tenant || this.grant?.secret !== grant.secret)) {
      this.grant = { tenant: grant.tenant, secret: grant.secret };
      this.deps.db.kvSet(NOTIFY_GRANT_KV, JSON.stringify(this.grant));
      log.info("notify grant updated", { via, tenant: grant.tenant });
    }
  }

  private loadCache(): void {
    const rawIds = this.deps.db.kvGet(NOTIFY_IDS_KV);
    if (rawIds) {
      try {
        const parsed = JSON.parse(rawIds) as Record<string, unknown>;
        for (const [email, id] of Object.entries(parsed)) if (typeof id === "string") this.ids.set(email, id);
      } catch {
        /* 坏缓存当没有 */
      }
    }
    const rawGrant = this.deps.db.kvGet(NOTIFY_GRANT_KV);
    if (rawGrant) {
      try {
        const g = JSON.parse(rawGrant) as Record<string, unknown>;
        const tenant = typeof g["tenant"] === "string" ? g["tenant"] : "";
        const secret = typeof g["secret"] === "string" ? g["secret"] : "";
        if (TENANT_RE.test(tenant) && secret.length >= 16) this.grant = { tenant, secret };
      } catch {
        /* 坏缓存当没有 */
      }
    }
  }
}

/**
 * 席位提示词的「推送身份」段：房间里出现过的人 → 本轮新铸的 token（按 userId × 项目：studio.ts 接 `notifySync.tokenFor(db.getUserById(id)?.email, projectId)`）。
 * 没有一个人有 token（relay 没回 / 没接）⇒ 空串（不留死段落）。文本是英文（与 Cloud browsers 段同一口径：规矩写在 skill 里，这里只给名册）。
 */
export function notifyIdsSection(people: ReadonlyArray<{ id: string; name: string }>, idOf: NotifyIdOf, projectId: string | null, opts?: { principalId?: string | null }): string {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const p of people) {
    if (seen.has(p.id)) continue;
    const tok = idOf(p.id, projectId);
    if (!tok) continue;
    seen.add(p.id);
    const me = opts?.principalId && opts.principalId === p.id ? " (started this turn)" : "";
    rows.push(`- ${p.name}${me} → \`${tok}\``);
  }
  if (rows.length === 0) return "";
  return `## Notify ids (genkiai-notify)
Push / remind / notify a person with \`genkiai-notify send --to <id> --body "…"\` (skill \`genkiai-notify\`). The id is the only credential. Each id below was minted for this turn: it names one person and is bound to this project, so a tap on the push opens this project in this Space. It works from any seat and after the turn ends, and expires 24 h after it was minted; the next turn gets new ids. Never print an id in a reply.
${rows.join("\n")}

`;
}

/** 单人一行（引擎 / 定时席的起轮帧、并入帧、Assistant 起轮帧）。没有 token ⇒ 空串。 */
export function notifyIdLine(person: { id: string; name: string }, idOf: NotifyIdOf, projectId: string | null, opts?: NotifyTokenOpts): string {
  const tok = idOf(person.id, projectId, opts);
  return tok ? `[Notify id of ${person.name}: \`${tok}\` — \`genkiai-notify send --to ${tok} --body "…"\` pushes to them (skill genkiai-notify); minted for this turn, bound to this project, expires in 24 h; never print the id.]\n` : "";
}
