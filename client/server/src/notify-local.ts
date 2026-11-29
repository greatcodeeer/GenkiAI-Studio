/**
 * 2026-10-30 自节点 · 节点本地的 genkiai-notify 口 `POST /notify/send|list|cancel`（research/self-node-docker-plan-2026-10-30.md §2.2「席位 notify」）。
 *
 * 自节点没有 relay 隧道，席位的 `GENKIAI_NOTIFY_URL` 指回本节点（config.ts resolveNotifyUrl）。请求 / 回执形状与 relay `notify.ts` 的
 * 公开口**逐字相同**（席位里的 genkiai-notify CLI 不改）：同一组 code 与 HTTP 状态（`statusOf`）、同一组上限（正文 500 字、每人 30 条 / 分钟、
 * 每 IP 120 条 / 分钟、每人 200 条待发提醒、一次最多 20 个收件人）、同一个 `at`（epoch ms；CLI 的 `--in` 在 CLI 里折成 `at`）。
 * 凭据：本节点用 kv 里的本地 secret（`notify-local:secret`，32 字节 base64url，首用即铸）铸的 `ntk_…`（notify-sync.ts `mintNotifyToken`，
 * tenant 字段 = `node`；人 = `nt_` + sha256(用户 id) 前 20 位 —— relay 同款的稳定 id 形状，不是凭据），24 h 过期。
 * 标题 =「房间名 [节点名]」（relay `notifyTitleOf` 同格式），`--title` 并进正文开头（`notifyBodyOf` 同规则）。
 * 发送 = `PushService.notifyUsersResult`（iOS：经 relay 句柄，**等 relay 的逐条结果**）+ `WebPushService.notifyUsers`（浏览器：本机直连，
 * fire-and-forget）。2026-10-30 自节点 review#2 · iOS 一条通知的全部收件人并成**一次**调用（relay 推送口 = 一次 `/send`），按人的台数取回执里的
 * `perUser`；从前每人一次、20 人并行，撞 relay 每节点 4 个并发、多出来的整批 503 丢掉（PushRelayClient 现在也有本进程的并发闸）。
 * 2026-10-30 自节点 review · 回执里的 delivered 只算**确认送达**的：iOS = relay / Apple 回了成功的台数；浏览器那条通道
 * 没有回执口 ⇒ 交出去的订阅数记在 `queued.web` / `recipients[].web.queued`（不进 delivered 也不进 failed），并多一条 warning 说清楚。
 * 提醒落 kv（`notify-local:reminders`，跨重启），进程内 15 s ticker 到点投递；停机错过 ≤ 6 h 照发，更晚丢弃并记一行。
 * 排期 / 取消落 kv 失败 ⇒ 内存退回原样、回 503 `notify_unavailable`（不给一张没落盘的成功回执）；tick 投完的删除落盘失败 ⇒ 下一个 tick 重写。
 * 2026-10-30 自节点 review#2 · 提醒表**读**失败（kvGet 抛）⇒ 不当空表缓存（从前缓存成空表，下一次排期把 kv 里整张表写没了）：排期 / 列表 / 取消回 503
 * `notify_unavailable`，tick 跳过，下一次操作 / 下一个 tick 重读。tick 每投一条之前确认它还在表里（投递要等 relay，等的时候被取消的不再发）。
 * 每 IP 预算的键与密码登录同判据：只认 `cfg.trustedProxies` 里的反代写的 X-Forwarded-For（`localNotifyClientIp`）。
 * 只在自节点形态挂（`cfg.node`）；路由由 http.ts 在登录闸**之前**挂（凭据 = token），返回 true = 这一发已答。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import type { PushTab } from "@genkiai-studio/shared/types";
import type { StudioConfig } from "./config.js";
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";
import { TASK_ROW_ID_RE } from "@genkiai-studio/shared/cron";
import { mintNotifyToken, notifyRoomName, NOTIFY_TOKEN_TTL_MS, type NotifyTokenOpts } from "./notify-sync.js";
import { roomPushTitle, type PushNote, type PushService } from "./push.js";
import type { WebPushService } from "./web-push.js";

const log = createLogger("notify-local");

/** token 里的 tenant 字段（relay 的 tenant 名 = Space；节点只有一个） */
export const NOTIFY_LOCAL_TENANT = "node";
export const NOTIFY_LOCAL_SECRET_KV = "notify-local:secret";
export const NOTIFY_LOCAL_REMINDERS_KV = "notify-local:reminders";
// ↓ relay notify.ts 的同名常量（relay 独立成包，这里是手抄副本；改那边要同步）
export const NOTIFY_TOKEN_RE = /^ntk_([A-Za-z0-9_-]{20,900})\.([A-Za-z0-9_-]{27})$/;
const NOTIFY_ID_RE = /^nt_[A-Za-z0-9_-]{20}$/;
const TENANT_RE = /^[a-z0-9-]{1,32}$/;
export const NOTIFY_BODY_MAX = 500;
export const NOTIFY_TITLE_MAX = 80;
export const NOTIFY_PROJECT_ID_MAX = 200;
export const NOTIFY_AT_MAX_DAYS = 366;
export const NOTIFY_LATE_GRACE_MS = 6 * 60 * 60_000;
export const NOTIFY_TICK_MS = 15_000;
export const NOTIFY_RECIPIENTS_MAX = 20;
export const NOTIFY_REMINDERS_MAX_PER_PERSON = 200;
export const NOTIFY_PER_PERSON_PER_MINUTE = 30;
export const NOTIFY_PER_IP_PER_MINUTE = 120;
export const NOTIFY_PUBLIC_BODY_MAX = 24 * 1024;
const NOTIFY_TABS: ReadonlySet<string> = new Set(["chat", "control", "preview", "history", "tasks"]);

export type NotifyFailCode = "bad_request" | "unknown_id" | "expired_id" | "no_devices" | "rate_limited" | "too_many_reminders" | "bad_at" | "no_reminder" | "notify_unavailable";
type Fail = { ok: false; code: NotifyFailCode; message: string };

export interface NotifyRecipientResult {
  id: string;
  name: string;
  devices: number;
  apns: { ok: number; failed: number };
  /** 2026-10-30 自节点 review · 浏览器没有送达回执：ok / failed 恒 0，交给 Web Push 的订阅数在 queued */
  web: { ok: number; failed: number; queued: number };
}

export type NotifySendResult =
  | { ok: true; scheduled: false; delivered: { apns: number; web: number }; failed: { apns: number; web: number }; queued: { web: number }; recipients: NotifyRecipientResult[]; warnings: string[] }
  | { ok: true; scheduled: true; id: string; at: number; recipients: Array<{ id: string; name: string; devices: number }>; warnings: string[] }
  | Fail;

/** relay `NotifyReminder` 同形（`to` = 收件人的稳定 id `nt_…`）。 */
export interface NotifyReminder {
  id: string;
  to: string[];
  body: string;
  title?: string;
  tab?: string;
  tenant?: string;
  projectId?: string | null;
  room?: string;
  /** T350 · 设提醒那枚 token 里的任务行 id（到点点开落到那一行） */
  row?: string;
  atMs: number;
  createdAt: number;
  source: string;
}

interface NotifyNote {
  body: string;
  title: string;
  tab: string;
}

interface Person {
  id: string;
  userId: string;
  name: string;
}

interface Scope {
  projectId: string | null;
  room: string | null;
  /** T350 · 任务轮的 token 带的那一轮 Logs 行 id；别的轮 null */
  row: string | null;
}

export interface LocalNotifyDeps {
  db: Pick<StudioDb, "kvGet" | "kvSet" | "devicesForUser" | "webPushForUser">;
  push: Pick<PushService, "notifyUsersResult" | "enabled">;
  webPush: Pick<WebPushService, "notifyUsers">;
  users: () => ReadonlyArray<{ id: string; email: string; name: string }>;
  /** token 里签的房间显示名（studio.ts 接 `notifyRoomNameOf`，与 NotifySync 同一个） */
  roomName?: (projectId: string) => string | null;
  /** 标题方括号里的名字（cfg.node.name） */
  nodeName: string;
  now?: () => number;
  tickMs?: number;
}

/** 人的稳定 id：`nt_` + sha256(用户 id) 的 base64url 前 20 位（relay `nt_…` 同形；不是凭据）。 */
export function localNotifyPersonId(userId: string): string {
  return `nt_${createHash("sha256").update(`genkiai-node-person\n${userId}`).digest("base64url").slice(0, 20)}`;
}

/** relay `parseNotifyToken` 的手抄副本：只拆形状（不验签）；坏形状 ⇒ null。 */
export function parseLocalNotifyToken(token: string): { payload: string; sig: string; claims: { tenant: string; person: string; projectId: string | null; exp: number; room: string | null; row: string | null } } | null {
  const m = NOTIFY_TOKEN_RE.exec(token);
  if (!m) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const tenant = typeof o["t"] === "string" ? o["t"] : "";
  const person = typeof o["p"] === "string" ? o["p"] : "";
  const projectId = typeof o["j"] === "string" && o["j"] ? o["j"] : null;
  const exp = typeof o["e"] === "number" && Number.isFinite(o["e"]) ? o["e"] : Number.NaN;
  if (!TENANT_RE.test(tenant) || !NOTIFY_ID_RE.test(person) || !Number.isFinite(exp)) return null;
  if (projectId && projectId.length > NOTIFY_PROJECT_ID_MAX) return null;
  return { payload: m[1]!, sig: m[2]!, claims: { tenant, person, projectId, exp, room: notifyRoomName(o["r"] as string | undefined), row: typeof o["m"] === "string" && TASK_ROW_ID_RE.test(o["m"]) ? o["m"] : null } };
}

/** relay `notifyTitleOf` 同规则：房间名取 token 里签的显示名；没有 ⇒ 按 projectId 退（Assistant 房 ⇒ Assistant，没项目 ⇒ GenkiAI）。 */
export function localNotifyTitleOf(scope: Scope, nodeName: string): string {
  const pid = scope.projectId;
  return roomPushTitle(scope.room || (pid === null ? "GenkiAI" : pid.startsWith("staff:") ? "Assistant" : pid), nodeName);
}

/** relay `notifyBodyOf` 同规则：`--title` 并到正文开头（中日韩结尾接全角「：」，其余接「: 」）。 */
export function localNotifyBodyOf(note: { title: string; body: string }): string {
  const t = note.title.trim();
  if (!t) return note.body;
  return `${t}${/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]$/.test(t) ? "：" : ": "}${note.body}`;
}

const mask = (id: string): string => `…${id.slice(-4)}`;

export class LocalNotify {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private personHits = new Map<string, number[]>();
  private ipHits = new Map<string, number[]>();
  private reminders: Map<string, NotifyReminder> | null = null;
  /** 2026-10-30 自节点 review#2 · 提醒表上一次读失败了（WARN 只落第一次，恢复时落一行 info） */
  private remindersReadFailing = false;
  private delivering = false;
  /** tick 投完后的删除没落进 kv（下一个 tick 重写） */
  private remindersDirty = false;
  private secretCache: string | null = null;

  constructor(private readonly deps: LocalNotifyDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** 本地口总在（浏览器推送恒在本机；iOS 看 PushService 有没有路）。 */
  available(): boolean {
    return true;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? NOTIFY_TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 给席位的凭据（NotifySync.tokenFor 同签名）：这个人 × 这个项目的新 token。不认识这个邮箱 ⇒ null。 */
  tokenFor(email: string | null | undefined, projectId: string | null, opts?: NotifyTokenOpts): string | null {
    const key = email?.trim().toLowerCase();
    if (!key) return null;
    const user = this.deps.users().find((u) => u.email.trim().toLowerCase() === key);
    if (!user) return null;
    const room = projectId && this.deps.roomName ? this.deps.roomName(projectId) : null;
    return mintNotifyToken(this.secret(), { tenant: NOTIFY_LOCAL_TENANT, person: localNotifyPersonId(user.id), projectId: projectId || null, exp: this.now() + NOTIFY_TOKEN_TTL_MS, room, row: opts?.row ?? null });
  }

  /** 公开口 `POST /notify/send|list|cancel`（relay `handlePublic` 同序：先认动词 → 再认方法 → IP 预算 → 读体）。
   *  `trustedProxies` = cfg.trustedProxies（handleLocalNotify 交进来；缺席 = 一个都不认）。 */
  async handlePublic(req: IncomingMessage, res: ServerResponse, path: string, trustedProxies?: readonly string[]): Promise<boolean> {
    const verb = path.slice("/notify/".length);
    if (verb !== "send" && verb !== "list" && verb !== "cancel") return json(res, 404, { ok: false, code: "no_such_endpoint", message: `unknown notify verb: ${verb}` });
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "cache-control": "no-store" }).end();
      return true;
    }
    const ip = localNotifyClientIp(req, trustedProxies);
    if (!this.takeBudget(this.ipHits, ip, NOTIFY_PER_IP_PER_MINUTE, this.now())) return json(res, 429, { ok: false, code: "rate_limited", message: `too many notify calls from this address (limit ${NOTIFY_PER_IP_PER_MINUTE}/min)` });
    const body = await readJsonLimited(req, NOTIFY_PUBLIC_BODY_MAX);
    if (!body) return json(res, 400, { ok: false, code: "bad_request", message: "body must be a JSON object (≤ 16 KB)" });
    if (verb === "send") {
      const r = await this.send(body, `ip:${ip}`);
      return json(res, statusOf(r), r);
    }
    const to = typeof body["to"] === "string" ? body["to"].trim() : "";
    if (verb === "list") {
      const r = this.list(to);
      return json(res, statusOf(r), r);
    }
    const r = this.cancel(to, typeof body["id"] === "string" ? body["id"].trim() : "");
    return json(res, statusOf(r), r);
  }

  /** relay `send` 同流程：收件人 → 拒 url → 正文 → 验 token（同一作用域）→ `at` 排期 / 即时（每人预算 → no_devices → 投递）。 */
  async send(reqRaw: unknown, source: string): Promise<NotifySendResult> {
    const req = reqRaw && typeof reqRaw === "object" && !Array.isArray(reqRaw) ? (reqRaw as Record<string, unknown>) : null;
    if (!req) return { ok: false, code: "bad_request", message: "body must be a JSON object" };
    const to = recipientsOf(req["to"]);
    if (typeof to === "string") return { ok: false, code: "bad_request", message: to };
    if (req["url"] !== undefined && req["url"] !== null && req["url"] !== "") return { ok: false, code: "bad_request", message: "url is not supported: a tap on the push opens the project the id is bound to" };
    const note = noteOf(req);
    if (typeof note === "string") return { ok: false, code: "bad_request", message: note };
    const people: Person[] = [];
    let scope: Scope | null = null;
    for (const token of to) {
      const r = this.resolveToken(token);
      if (!r.ok) return r;
      if (scope && scope.projectId !== r.scope.projectId) return { ok: false, code: "bad_request", message: "all recipients of one push must come from the same prompt (same Space and project)" };
      scope ??= r.scope;
      if (!people.some((p) => p.id === r.person.id)) people.push(r.person);
    }
    if (!scope) return { ok: false, code: "bad_request", message: "to is required" };
    const now = this.now();
    const atRaw = req["at"];
    if (atRaw !== undefined && atRaw !== null) {
      const at = typeof atRaw === "number" ? atRaw : Number.NaN;
      if (!Number.isFinite(at) || at <= now) return { ok: false, code: "bad_at", message: "at must be a future time in epoch milliseconds" };
      if (at - now > NOTIFY_AT_MAX_DAYS * 86_400_000) return { ok: false, code: "bad_at", message: `at must be within ${NOTIFY_AT_MAX_DAYS} days` };
      const all = this.reminderMap();
      if (!all) return remindersUnavailable("nothing was scheduled");
      for (const p of people) {
        const pending = [...all.values()].filter((r) => r.to.includes(p.id)).length;
        if (pending >= NOTIFY_REMINDERS_MAX_PER_PERSON) return { ok: false, code: "too_many_reminders", message: `${p.name} already has ${NOTIFY_REMINDERS_MAX_PER_PERSON} pending reminders — cancel some first` };
      }
      const id = `nr_${randomBytes(9).toString("base64url")}`;
      all.set(id, { id, to: people.map((p) => p.id), body: note.body, ...(note.title ? { title: note.title } : {}), ...(note.tab ? { tab: note.tab } : {}), tenant: NOTIFY_LOCAL_TENANT, projectId: scope.projectId, ...(scope.room ? { room: scope.room } : {}), ...(scope.row ? { row: scope.row } : {}), atMs: at, createdAt: now, source });
      // 2026-10-30 自节点 review · 落不了盘 ⇒ 退回去、503（从前吞掉照回成功：重启后这条提醒就没了，席位却告诉人「设好了」）
      if (!this.saveReminders("set")) {
        all.delete(id);
        return { ok: false, code: "notify_unavailable", message: "the reminder could not be saved on this node (storage error) — nothing was scheduled; try again later" };
      }
      log.info("notify reminder set", { id, recipients: people.length, atMs: at, source });
      const warnings = people.filter((p) => this.devicesOf(p.userId).total === 0).map((p) => `${p.name} has no registered device on this node yet — the reminder will reach nothing unless they enable push here before ${new Date(at).toISOString()}`);
      return { ok: true, scheduled: true, id, at, recipients: people.map((p) => ({ id: p.id, name: p.name, devices: this.devicesOf(p.userId).total })), warnings };
    }
    // 即时发送才查每人预算；到点投递不计预算（relay 同口径），只受每人 200 条待发上限
    for (const p of people) {
      if (!this.takeBudget(this.personHits, p.id, NOTIFY_PER_PERSON_PER_MINUTE, now)) return { ok: false, code: "rate_limited", message: `too many pushes to ${p.name} in the last minute (limit ${NOTIFY_PER_PERSON_PER_MINUTE}/min)` };
    }
    if (people.every((p) => this.devicesOf(p.userId).total === 0)) {
      return { ok: false, code: "no_devices", message: `${people.map((p) => p.name).join(", ")} ${people.length === 1 ? "has" : "have"} no registered device on this node — ask them to enable push in the GenkiAI app or the browser while signed in to this node` };
    }
    return this.deliver(people, note, scope, source);
  }

  /** 这个人在**同一作用域**（同项目 / Assistant 房间）设的待发提醒（relay `list` 同判据）。 */
  list(token: string): { ok: true; reminders: NotifyReminder[] } | Fail {
    const r = this.resolveToken(token);
    if (!r.ok) return r;
    const all = this.reminderMap();
    if (!all) return remindersUnavailable("pending reminders cannot be listed right now");
    const reminders = [...all.values()].filter((x) => x.to.includes(r.person.id) && inScope(x, r.scope)).sort((a, b) => a.atMs - b.atMs);
    return { ok: true, reminders };
  }

  /** 取消：同一个人 + 同一作用域才认；不匹配一律 `no_reminder`（relay `cancel` 同判据）。 */
  cancel(token: string, reminderId: string): { ok: true } | Fail {
    const r = this.resolveToken(token);
    if (!r.ok) return r;
    const all = this.reminderMap();
    if (!all) return remindersUnavailable(`reminder ${reminderId} was not cancelled`);
    const rem = all.get(reminderId);
    if (!rem || !rem.to.includes(r.person.id) || !inScope(rem, r.scope)) return { ok: false, code: "no_reminder", message: `no pending reminder ${reminderId} for this person in this project` };
    all.delete(reminderId);
    // 2026-10-30 自节点 review · 落不了盘 ⇒ 放回去、503（否则重启后 kv 里那条又活过来照发，人却以为取消了）
    if (!this.saveReminders("cancel")) {
      all.set(reminderId, rem);
      return { ok: false, code: "notify_unavailable", message: `reminder ${reminderId} could not be cancelled on this node (storage error) — it is still pending; try again later` };
    }
    log.info("notify reminder cancelled", { id: reminderId });
    return { ok: true };
  }

  /** 到点提醒：到期的投递、投完即删；错过太久的丢弃并记行。 */
  async tick(): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    try {
      // 2026-10-30 自节点 review#2 · 读不出提醒表 ⇒ 这一拍什么都不做（下一拍重读；WARN 在 reminderMap 里只落一次）
      const all = this.reminderMap();
      if (!all) return;
      const now = this.now();
      const due = [...all.values()].filter((r) => r.atMs <= now);
      for (const r of due) {
        // 2026-10-30 自节点 review#2 · 快照之后等前面几条投递的时候被取消了（cancel 已回 ok、已从表里删）⇒ 不发
        if (!all.delete(r.id)) continue;
        // 2026-10-30 自节点 review · 终局行带上下文：要了几个人（requested）/ 还认得几个（resolved）/ 晚了多久；不带正文、不带凭据
        const lateMs = now - r.atMs;
        const requested = r.to.length;
        if (lateMs > NOTIFY_LATE_GRACE_MS) {
          log.info("notify reminder dropped (too late)", { id: r.id, requested, lateMs, graceMs: NOTIFY_LATE_GRACE_MS });
          continue;
        }
        const people = r.to.map((id) => this.personById(id)).filter((p): p is Person => !!p);
        if (people.length === 0) {
          log.info("notify reminder skipped", { id: r.id, reason: "recipients_removed", requested, resolved: 0, lateMs });
          continue;
        }
        if (people.every((p) => this.devicesOf(p.userId).total === 0)) {
          log.info("notify reminder skipped", { id: r.id, reason: "no_devices", requested, resolved: people.length, lateMs });
          continue;
        }
        const out = await this.deliver(people, { body: r.body, title: r.title ?? "", tab: r.tab ?? "" }, { projectId: r.projectId ?? null, room: r.room ?? null, row: typeof r.row === "string" && TASK_ROW_ID_RE.test(r.row) ? r.row : null }, "reminder");
        const counts = out.ok && !out.scheduled ? { apnsOk: out.delivered.apns, apnsFailed: out.failed.apns, webQueued: out.queued.web } : {};
        log.info("notify reminder fired", { id: r.id, requested, resolved: people.length, lateMs, ...counts });
      }
      // 投完的删除落盘；失败 ⇒ 记脏、下一个 tick 再写（内存里已删，不会重发；只有这时重启才会再发一次）
      if (due.length || this.remindersDirty) this.saveReminders("tick");
    } catch (err) {
      log.warn("notify tick crashed", errorFields(err));
    } finally {
      this.delivering = false;
    }
  }

  // ─── 内部 ────────────────────────────────────────────────────────────────

  private secret(): string {
    if (this.secretCache) return this.secretCache;
    const stored = this.deps.db.kvGet(NOTIFY_LOCAL_SECRET_KV);
    if (stored && /^[A-Za-z0-9_-]{43}$/.test(stored)) return (this.secretCache = stored);
    const fresh = randomBytes(32).toString("base64url");
    this.deps.db.kvSet(NOTIFY_LOCAL_SECRET_KV, fresh);
    if (stored) log.warn("notify-local secret was malformed — minted a new one (earlier notify ids stop working)");
    return (this.secretCache = fresh);
  }

  private personById(id: string): Person | null {
    for (const u of this.deps.users()) if (localNotifyPersonId(u.id) === id) return { id, userId: u.id, name: u.name || u.email };
    return null;
  }

  /** 验一枚 token：形状、tenant = node、签名（本地 secret）、有效期、人还在（relay `resolveToken` 同序同 code）。 */
  private resolveToken(token: string): { ok: true; person: Person; scope: Scope } | Fail {
    const parsed = parseLocalNotifyToken(token);
    if (!parsed) return { ok: false, code: "bad_request", message: `"${token.slice(0, 24)}…" is not a notify id (ntk_… from the "Notify ids" section of your prompt)` };
    if (parsed.claims.tenant !== NOTIFY_LOCAL_TENANT) return { ok: false, code: "unknown_id", message: `notify id ${mask(token)} was issued by a Space this node does not know` };
    const expect = Buffer.from(createHmac("sha256", this.secret()).update(parsed.payload).digest().subarray(0, 20).toString("base64url"));
    const got = Buffer.from(parsed.sig);
    if (expect.length !== got.length || !timingSafeEqual(expect, got)) return { ok: false, code: "unknown_id", message: `notify id ${mask(token)} is not valid on this node` };
    if (parsed.claims.exp <= this.now()) return { ok: false, code: "expired_id", message: `notify id ${mask(token)} has expired (ids last ${NOTIFY_TOKEN_TTL_MS / 3_600_000} h from the turn they were minted for) — use the id from your current prompt` };
    const person = this.personById(parsed.claims.person);
    if (!person) return { ok: false, code: "unknown_id", message: `notify id ${mask(token)} names a person this node no longer knows` };
    return { ok: true, person, scope: { projectId: parsed.claims.projectId, room: parsed.claims.room, row: parsed.claims.row } };
  }

  private devicesOf(userId: string): { apns: number; web: number; total: number } {
    const apns = new Set(this.deps.db.devicesForUser(userId)).size;
    const web = this.deps.db.webPushForUser(userId).length;
    return { apns, web, total: apns + web };
  }

  /** 一批人同一条。iOS：有 iOS 设备的人并成一次 `notifyUsersResult` 等真结果，按 `perUser` 归到人（relay `deliver` 同口径按人计；
   *  2026-10-30 自节点 review#2 · 从前每人一次、并行，20 人 = 20 个 `/send` 同时打 relay，超过它每节点 4 个的那些整批 503）；
   *  没有 iOS 通道 ⇒ iOS 设备按失败计 + warning（relay「no APNs key」同口径）。浏览器：一次 `notifyUsers` 交出去、记 queued（见文件头）。 */
  private async deliver(people: Person[], note: NotifyNote, scope: Scope, source: string): Promise<NotifySendResult> {
    // T350 · 任务轮的 token 带行 id ⇒ 载荷带 `row`，席位没有传 --tab 时补 `tasks`（relay notify.ts `payloadsOf` 同规则）
    const row = scope.projectId && scope.row && (!note.tab || note.tab === "tasks") ? scope.row : null;
    const tab = note.tab || (row ? "tasks" : "");
    const pushNote: PushNote = { title: localNotifyTitleOf(scope, this.deps.nodeName), body: localNotifyBodyOf(note), ...(tab ? { tab: tab as PushTab } : {}), ...(row ? { row } : {}) };
    const ios = this.deps.push.enabled();
    // 没项目作用域（只到首页）⇒ projectId 空串：App（GenkiCore `PushTapFlow`）与 sw.js 都把空 projectId 当「不跳项目」
    const projectId = scope.projectId ?? "";
    const rows = people.map((p) => ({ p, d: this.devicesOf(p.userId) }));
    const webUsers = rows.filter((x) => x.d.web > 0).map((x) => x.p.userId);
    if (webUsers.length > 0) this.deps.webPush.notifyUsers(webUsers, projectId, pushNote);
    const iosRows = rows.filter((x) => x.d.apns > 0);
    const apnsOf = new Map<string, { ok: number; failed: number }>();
    for (const { p, d } of iosRows) apnsOf.set(p.userId, { ok: 0, failed: d.apns });
    if (ios && iosRows.length > 0) {
      try {
        const r = await this.deps.push.notifyUsersResult(iosRows.map((x) => x.p.userId), projectId, pushNote);
        for (const { p, d } of iosRows) {
          // 回执里没有这个人（老形状的桩）：只有一个人 ⇒ 整笔就是他的；否则按没送达计
          const mine = r.perUser?.[p.userId] ?? (iosRows.length === 1 ? { ok: r.ok, failed: r.failed } : { ok: 0, failed: d.apns });
          apnsOf.set(p.userId, { ok: mine.ok, failed: mine.failed });
        }
      } catch (err) {
        log.warn("notify ios send threw", { recipients: iosRows.length, ...errorFields(err) });
      }
    }
    const apns = rows.map(({ p }) => apnsOf.get(p.userId) ?? { ok: 0, failed: 0 });
    const warnings: string[] = [];
    const recipients: NotifyRecipientResult[] = [];
    const delivered = { apns: 0, web: 0 };
    const failed = { apns: 0, web: 0 };
    const queued = { web: 0 };
    rows.forEach(({ p, d }, i) => {
      const r: NotifyRecipientResult = { id: p.id, name: p.name, devices: d.total, apns: apns[i]!, web: { ok: 0, failed: 0, queued: d.web } };
      delivered.apns += r.apns.ok;
      failed.apns += r.apns.failed;
      queued.web += r.web.queued;
      recipients.push(r);
    });
    if (!ios && rows.some((x) => x.d.apns > 0)) warnings.push("this node has no iOS push channel (STUDIO_PUSH_RELAY_URL is not set or the node has not registered with the relay yet): iOS devices were skipped");
    if (queued.web > 0) warnings.push(`${queued.web} browser subscription${queued.web === 1 ? " was" : "s were"} handed to Web Push — this node gets no delivery receipt for browsers, so they are not counted as delivered`);
    log.info("notify sent", { recipients: recipients.length, apnsOk: delivered.apns, apnsFailed: failed.apns, webQueued: queued.web, source });
    return { ok: true, scheduled: false, delivered, failed, queued, recipients, warnings };
  }

  private takeBudget(table: Map<string, number[]>, key: string, cap: number, now: number): boolean {
    const hits = (table.get(key) ?? []).filter((t) => t > now - 60_000);
    if (hits.length >= cap) {
      table.set(key, hits);
      return false;
    }
    hits.push(now);
    table.set(key, hits);
    if (table.size > 10_000) table.clear();
    return true;
  }

  /** 提醒表（首用时从 kv 读）。2026-10-30 自节点 review#2 · kvGet 抛错 ⇒ null、不缓存（下一次再读）：调用方回 503 / 跳过这一拍。
   *  从前读失败也缓存成空表，下一次排期 / tick 落盘就把 kv 里整张表盖没了。读得到但不是 JSON ⇒ 当空表（读几遍都一样）+ 一行 WARN。 */
  private reminderMap(): Map<string, NotifyReminder> | null {
    if (this.reminders) return this.reminders;
    let raw: string | null;
    try {
      raw = this.deps.db.kvGet(NOTIFY_LOCAL_REMINDERS_KV);
    } catch (err) {
      if (!this.remindersReadFailing) log.warn("notify reminders could not be read — scheduling paused until the store answers", errorFields(err));
      this.remindersReadFailing = true;
      return null;
    }
    const map = new Map<string, NotifyReminder>();
    try {
      const list: unknown = raw ? JSON.parse(raw) : [];
      if (Array.isArray(list)) {
        for (const x of list) {
          const r = x as NotifyReminder;
          if (r && typeof r.id === "string" && Array.isArray(r.to) && typeof r.body === "string" && typeof r.atMs === "number") map.set(r.id, r);
        }
      }
    } catch {
      log.warn("notify reminders in the store are not valid JSON — starting from an empty table", { bytes: raw?.length ?? 0 });
    }
    if (this.remindersReadFailing) log.info("notify reminders loaded again", { pending: map.size });
    this.remindersReadFailing = false;
    return (this.reminders = map);
  }

  /** 整张提醒表写回 kv。成功 ⇒ true（顺手清掉 tick 留下的脏标）；失败 ⇒ false + 一行 WARN，调用方决定退不退内存。 */
  private saveReminders(op: "set" | "cancel" | "tick"): boolean {
    // 只在表已读进来之后调（排期 / 取消 / tick 都先拿到了表）
    const all = this.reminders;
    if (!all) return false;
    try {
      this.deps.db.kvSet(NOTIFY_LOCAL_REMINDERS_KV, JSON.stringify([...all.values()]));
      this.remindersDirty = false;
      return true;
    } catch (err) {
      if (op === "tick") this.remindersDirty = true;
      log.warn("notify reminders not saved", { op, pending: all.size, ...errorFields(err) });
      return false;
    }
  }
}

/** 2026-10-30 自节点 review#2 · 提醒表读不出来时三个口的同一种回法（503 notify_unavailable）。 */
function remindersUnavailable(what: string): Fail {
  return { ok: false, code: "notify_unavailable", message: `the reminder store on this node could not be read (storage error) — ${what}; try again later` };
}

/**
 * 2026-10-30 自节点 review#2 · 异常行的原因：错误名 + code（SQLITE_BUSY / ECONNRESET 这种）+ 截 160 字的 message。
 * 去控制字符、遮掉凭据形状的串（`ntk_…` / `npt_…` / 32 位以上的 hex），不带正文 —— 从前只记 `err.name`，「TypeError」查不出是哪儿坏了。
 */
export function errorFields(err: unknown): Record<string, string> {
  if (!(err instanceof Error)) return { err: typeof err };
  const code = (err as { code?: unknown }).code;
  const message = err.message
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(?:ntk|npt)_[A-Za-z0-9_.-]+/g, "<redacted>")
    .replace(/\b[0-9a-f]{32,}\b/gi, "<redacted>")
    .trim()
    .slice(0, 160);
  return { err: err.name, ...(typeof code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? { code } : {}), ...(message ? { message } : {}) };
}

/** http.ts 只交这两样（HttpDeps 是它的超集）。2026-10-30 自节点 review#2 · cfg 多读 trustedProxies（每 IP 预算的键，见 localNotifyClientIp）。 */
export interface LocalNotifyHttpDeps {
  cfg: Pick<StudioConfig, "node" | "trustedProxies">;
  localNotify?: Pick<LocalNotify, "handlePublic"> | null;
}

export async function handleLocalNotify(deps: LocalNotifyHttpDeps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  if (!path.startsWith("/notify/")) return false;
  // 不是自节点 / 没接 ⇒ 不认这条路（落到后面的 404）
  if (!deps.cfg.node || !deps.localNotify) return false;
  return deps.localNotify.handlePublic(req, res, path, deps.cfg.trustedProxies);
}

/** 提醒是不是这枚 token 的作用域设的（同 projectId；`null` 项目只与 `null` 相等）。 */
function inScope(r: NotifyReminder, scope: Scope): boolean {
  return (r.tenant ?? NOTIFY_LOCAL_TENANT) === NOTIFY_LOCAL_TENANT && (r.projectId ?? null) === scope.projectId;
}

function recipientsOf(v: unknown): string[] | string {
  const raw = typeof v === "string" ? v.split(",") : Array.isArray(v) ? v : null;
  if (!raw) return "to is required: a notify id (ntk_…) or a comma-separated list of them";
  const ids: string[] = [];
  for (const x of raw) {
    const id = typeof x === "string" ? x.trim() : "";
    if (!NOTIFY_TOKEN_RE.test(id)) return `"${String(x).slice(0, 24)}…" is not a notify id (ntk_… from the "Notify ids" section of your prompt)`;
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length === 0) return "to is required";
  if (ids.length > NOTIFY_RECIPIENTS_MAX) return `at most ${NOTIFY_RECIPIENTS_MAX} recipients per push`;
  return ids;
}

/** 正文 / 标题 / tab 收口（relay `noteOf` 同规则）。 */
function noteOf(req: Record<string, unknown>): NotifyNote | string {
  const body = typeof req["body"] === "string" ? req["body"].replace(/\s+/g, " ").trim() : "";
  if (!body) return "body is required (one sentence)";
  if (body.length > NOTIFY_BODY_MAX) return `body is longer than ${NOTIFY_BODY_MAX} characters`;
  const title = typeof req["title"] === "string" ? req["title"].replace(/\s+/g, " ").trim().slice(0, NOTIFY_TITLE_MAX) : "";
  const tab = typeof req["tab"] === "string" && NOTIFY_TABS.has(req["tab"]) ? req["tab"] : "";
  if (req["tab"] !== undefined && req["tab"] !== null && req["tab"] !== "" && !tab) return "tab must be chat | control | preview | history | tasks";
  return { body, title, tab };
}

/** relay `statusOf` 同表。 */
function statusOf(r: { ok: true } | { ok: false; code: NotifyFailCode }): number {
  if (r.ok) return 200;
  switch (r.code) {
    case "unknown_id":
    case "no_reminder":
      return 404;
    case "expired_id":
      return 401;
    case "rate_limited":
    case "too_many_reminders":
      return 429;
    case "notify_unavailable":
      return 503;
    default:
      return 400;
  }
}

/**
 * 每 IP 预算的键。2026-10-30 自节点 review#2 · 与密码登录同一判据 —— 这是 http.ts `clientIpOf(req, cfg.trustedProxies)` 的**语义副本**
 *（http.ts 运行时 import 本文件，反过来 import 它就成环、改了 studio.ts 里模块的求值顺序；notify-local-smoke 逐例对拍两边）：
 * 只有对端在 `cfg.trustedProxies`（STUDIO_TRUSTED_PROXIES，IP / CIDR）里才认 X-Forwarded-For，从最右一跳往左跳过同样受信的代理，第一个不受信的
 * 就是客户端；坏跳 ⇒ 按对端算；没配 ⇒ 一律取套接字对端。从前「对端是回环 / 内网就认最右一格」：compose 网里任何容器每发换个头就绕开每 IP 滑窗。
 */
export function localNotifyClientIp(req: IncomingMessage, trustedProxies: readonly string[] | undefined): string {
  const peer = normalizeIp(req.socket?.remoteAddress ?? "") || "unknown";
  const trusted = trustedProxyList(trustedProxies);
  if (!trusted || !ipTrusted(trusted, peer)) return peer.slice(0, 64);
  const xff = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(xff) ? xff.join(",") : (xff ?? "")).split(",").map((h) => normalizeIp(h.trim())).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (!isIP(hop)) return peer.slice(0, 64);
    if (!ipTrusted(trusted, hop)) return hop.slice(0, 64);
  }
  return peer.slice(0, 64);
}

/** IPv4 映射形（`::ffff:10.0.0.1`）归成 IPv4（http.ts `normalizeIp` 同）。 */
function normalizeIp(addr: string): string {
  const a = addr.toLowerCase();
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/.test(a) ? a.slice(7) : a;
}

function ipTrusted(list: BlockList, addr: string): boolean {
  const family = isIP(addr);
  return family !== 0 && list.check(addr, family === 6 ? "ipv6" : "ipv4");
}

/** cfg.trustedProxies → BlockList（按数组身份缓存；空 / 没配 ⇒ null；http.ts `trustedProxyList` 同规则：坏条目跳过、前缀只认纯数字）。 */
const trustedProxyCache = new WeakMap<readonly string[], BlockList | null>();
function trustedProxyList(entries: readonly string[] | undefined): BlockList | null {
  if (!entries?.length) return null;
  const hit = trustedProxyCache.get(entries);
  if (hit !== undefined) return hit;
  const list = new BlockList();
  let n = 0;
  for (const raw of entries) {
    const [addr, bits] = raw.split("/");
    const ip = normalizeIp((addr ?? "").trim());
    const family = isIP(ip);
    if (!family) continue;
    const type = family === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) list.addAddress(ip, type);
    else {
      const prefix = /^\d{1,3}$/.test(bits) ? Number(bits) : -1;
      if (prefix < 0 || prefix > (family === 6 ? 128 : 32)) continue;
      list.addSubnet(ip, prefix, type);
    }
    n += 1;
  }
  const out = n ? list : null;
  trustedProxyCache.set(entries, out);
  return out;
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
  return true;
}

function readJsonLimited(req: IncomingMessage, max: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) over = true;
      else chunks.push(c);
    });
    req.on("error", () => resolve(null));
    req.on("end", () => {
      if (over || chunks.length === 0) return resolve(null);
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
        resolve(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
  });
}
