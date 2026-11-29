/**
 * 2026-10-30 自节点 · 节点经中心 relay 推 iOS 的客户端（research/self-node-docker-plan-2026-10-30.md §3；relay 侧是 `client/relay/src/push-nodes.ts`）。
 *
 * 身份：`<dataDir>/push-node.json` `{ nodeId, nodeSecret, registeredAt, deadCursor? }`（0600，保险库清单 `VAULT_FILES.pushNode`）。没有 ⇒ `start()` 向 relay
 * `POST /push/v1/nodes` 自动注册（失败指数退避 1 s → 10 min）；有但读不出 / 形状不对 ⇒ **不换新**（同 key-file.ts 原则 8：换新 = relay 上
 * 名下句柄全体作废，又没人知道），`status().lastError` 说清楚，等人删文件。
 * 2026-10-30 自节点 review#2 · 注册回来的身份**落盘成功才算注册**（`registered()` / `nodeId()` / `ticket()` 都看它）：落不了盘 ⇒ 身份留在内存、
 * 每一拍心跳原样重写（同一个身份，不再注册），`status().identitySaved` false + lastError 说清楚。从前没落盘也发票：App 拿票换了句柄，
 * 进程一重启身份没了、再注册成新节点，那批句柄全成孤儿。
 * 鉴权：每请求 `Authorization: GenkiAINode <nodeId>:<ts 秒>:<sig>`，sig = base64url(HMAC-SHA256(nodeSecret, `${ts}\n${METHOD}\n${path}\n${sha256hex(body)}`))，
 * path = 请求行里的路径（含 query），没有 body ⇒ 空串的 sha256。HMAC 的钥匙 = nodeSecret 字符串本身（与 notify token 同口径）。
 * 心跳每 5 min（版本 / 成员数 / 句柄数 / uptime 秒 / 名字；回 `disabled`），顺手拉 `/dead` 交给 `onDead` 清库。
 * 2026-10-30 自节点 review · 死句柄游标 `deadCursor` = 已处理条目里 relay 给的最大 `at`（relay 的钟，不用本机 now —— 两边钟偏也不漏），
 * `onDead` 处理完才前移并落进身份文件；空回 / 拉失败 / 清库抛错 / 2026-10-30 自节点 review#2 · onDead 回「有 n 条没删掉」⇒ 不动（下一拍重拉同一批）。
 * 文件里没有游标 ⇒ 从 0 拉全量（停机期间判死的也补上）。交给 onDead 的每条带 relay 的 `at` 与本机发请求的时刻 `fetchedAt`（push.ts 据此不删续上的登记）。
 * relay `since` 是含边界的（`at >= since`）：游标那一毫秒的条目会再读到，按句柄去重。
 * 票据：`ticket(userRef)` 本地铸 `npt_…`（5 min），App 拿它直连 relay 换句柄（push-node-api.ts）。
 * 发送：`send(handles, item)` 一次 `POST /push/v1/send`、一句柄一条 item；relay 每节点 60 分钟 60 次推送（一条消息发给多台设备算一次），超出直接跳过（`dropped`），不重试。
 * 2026-10-30 自节点 review#2 · 本进程所有 `/send` 过一个闸：同时在飞 ≤ `PUSH_SEND_CONCURRENCY`（3；relay 每节点 4 个，超了 503 relay_busy、
 * 那批全丢），多的排队等、不丢。回执里 `delivered` = relay 确认送达的句柄（PushService 按人归账用）。
 * 没送达的原因（relay 每条 item 的 `error`）去重计数后进 `errors`（最多 5 种 + 一行余数）。
 * 所有出站 15 s 超时，任何失败都不抛给调用方。
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createLogger } from "./log.js";
import { VAULT_FILES } from "./vault.js";

const log = createLogger("push-node");

export const PUSH_NODE_TIMEOUT_MS = 15_000;
export const PUSH_NODE_HEARTBEAT_MS = 5 * 60_000;
export const PUSH_NODE_RETRY_FIRST_MS = 1_000;
export const PUSH_NODE_RETRY_MAX_MS = 10 * 60_000;
export const PUSH_TICKET_TTL_MS = 5 * 60_000;
export const PUSH_TICKET_PREFIX = "npt_";
/** relay 一次 `/send` 收的 item 上限（relay push-nodes.ts `PUSH_SEND_ITEMS_MAX` 同值；超了整笔 400）：多的分批发 */
export const PUSH_SEND_ITEMS_MAX = 200;
/** 2026-10-30 自节点 review#2 · 本进程同时在飞的 `/send` 上限（relay `PUSH_SEND_CONCURRENCY_PER_NODE` = 4，留一格给手抖的重叠）：多的排队，不丢 */
export const PUSH_SEND_CONCURRENCY = 3;
/** 2026-10-30 自节点 review#3 · `/send` 撞 503 relay_busy 的退避表（毫秒）：relay 那头的格要等后台投递收尾才放，排队的那一批再撞一次就丢了。 */
export const SEND_BUSY_RETRY_MS: readonly number[] = [500, 1000, 2000];
const NODE_ID_RE = /^[0-9a-f]{32}$/;
const NODE_SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const HANDLE_RE = /^[0-9a-f]{64,200}$/i;

export interface PushNodeIdentity {
  nodeId: string;
  nodeSecret: string;
  registeredAt: number;
}

/** `/send` 的一条（不含 handle）。`alert` 缺席 = 纯角标同步（契约补充：relay 按静默 badge 发）。`data` 进 APNs 载荷的 `body`。 */
export interface PushRelayItem {
  alert?: { title: string; body: string };
  badge?: number;
  sound?: string;
  threadId?: string;
  collapseId?: string;
  data: Record<string, unknown>;
}

export interface PushRelaySendResult {
  ok: number;
  /** 2026-10-30 自节点 review#2 · relay 确认送达的句柄（ok 那几条；PushService 按句柄归到人） */
  delivered: string[];
  /** 没送达的句柄数（含 dead 与被限流丢掉的） */
  failed: number;
  dead: string[];
  /** relay 按每节点限流直接丢掉的条数（不重试） */
  dropped: number;
  /** 2026-10-30 自节点 review · 除 dead / dropped 之外没送达的原因：去重、按条数多到少，`原因 ×n`（n = 1 不写），最多 5 种 + 一行余数 */
  errors: string[];
}

/** errors 里最多几种不同原因 */
export const PUSH_SEND_ERRORS_MAX = 5;
const REASON_MAX = 120;

export interface PushRelayStatus {
  registered: boolean;
  nodeId: string | null;
  /** 2026-10-30 自节点 review#2 · 身份落进 push-node.json 没有（false = 只在内存里、每拍心跳重写；没身份也是 false） */
  identitySaved: boolean;
  lastHeartbeatAt: number | null;
  lastError: string | null;
  disabled: boolean;
}

export interface PushRelayClientOpts {
  /** relay 基域（cfg.pushRelay.url，如 https://rsi.am） */
  url: string;
  dataDir: string;
  /** 节点名（cfg.node.name） */
  name: string;
  version: string;
  publicUrl: string | null;
  /** 心跳里的成员数 / 句柄数（studio.ts 接 db） */
  members?: () => number;
  handles?: () => number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 注册失败的第一次退避（缺省 1 s），每次翻倍，封顶 retryMaxMs（缺省 10 min）；冒烟缝 */
  retryMs?: number;
  retryMaxMs?: number;
  heartbeatMs?: number;
}

type Reply = { status: number; body: Record<string, unknown> | null; error: string | null };

/** 2026-10-30 自节点 review#2 · 交给 onDead 的一条：句柄 + relay 判死的时刻（relay 的钟）+ 本机发这次 `/dead` 请求的时刻（本机的钟） */
export interface PushDeadEntry {
  handle: string;
  at: number;
  fetchedAt: number;
}

/** 鉴权头（契约 §2.1）。ts 是 epoch 秒。 */
export function pushNodeAuthHeader(id: Pick<PushNodeIdentity, "nodeId" | "nodeSecret">, method: string, path: string, body: string, nowMs: number): string {
  const ts = Math.floor(nowMs / 1000);
  const sig = createHmac("sha256", id.nodeSecret).update(`${ts}\n${method}\n${path}\n${createHash("sha256").update(body).digest("hex")}`).digest("base64url");
  return `GenkiAINode ${id.nodeId}:${ts}:${sig}`;
}

const tail = (s: string): string => `…${s.slice(-8)}`;
const objOf = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const codeOf = (b: Record<string, unknown> | null): string => (typeof b?.["code"] === "string" ? b["code"] : typeof b?.["error"] === "string" ? b["error"] : "");
/** relay item 的 `error` → 一行短原因（去控制字符、截 120 字）；没有 ⇒ "" */
const reasonOf = (v: unknown): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, REASON_MAX) : "");
const addReason = (m: Map<string, number>, reason: string, n = 1): void => {
  if (n > 0) m.set(reason, (m.get(reason) ?? 0) + n);
};
/** 原因计数 → errors：多到少、最多 PUSH_SEND_ERRORS_MAX 种，其余并成一行 */
function errorsOf(m: Map<string, number>): string[] {
  const rows = [...m].sort((a, b) => b[1] - a[1]);
  const out = rows.slice(0, PUSH_SEND_ERRORS_MAX).map(([e, n]) => (n === 1 ? e : `${e} ×${n}`));
  const rest = rows.slice(PUSH_SEND_ERRORS_MAX);
  if (rest.length) out.push(`+${rest.length} other reason${rest.length === 1 ? "" : "s"} (${rest.reduce((s, [, n]) => s + n, 0)} handles)`);
  return out;
}
type BatchResult = Omit<PushRelaySendResult, "errors"> & { reasons: Map<string, number> };

export class PushRelayClient {
  /** relay 判死的句柄（心跳时拉 `/dead`）交给谁清库；studio.ts 接 PushService。null = 不拉。
   *  2026-10-30 自节点 review#2 · 回 n > 0 = 有 n 条没删掉 ⇒ 游标不动、下一拍重拉同一批（抛错同待遇）；不回 / 0 = 全部处理完。 */
  onDead: ((dead: PushDeadEntry[]) => number | void) | null = null;
  private identity: PushNodeIdentity | null = null;
  /** 2026-10-30 自节点 review#2 · identity 落进身份文件没有（读文件得来的恒 true；注册得来的看 persist） */
  private identitySaved = false;
  private saveError: string | null = null;
  /** 2026-10-30 自节点 review#2 · `/send` 闸：在飞几个、排队的（放行 = 把格子直接交给队首） */
  private sendActive = 0;
  private sendWaiters: Array<() => void> = [];
  private identityBroken: string | null = null;
  private lastHeartbeatAt: number | null = null;
  private lastError: string | null = null;
  private disabled = false;
  private attempt = 0;
  private stopped = true;
  private registerTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** 2026-10-30 自节点 review · `/dead` 游标（relay 时间，ms；见文件头）。身份文件里没有 ⇒ 0 = 第一次拉全量 */
  private deadCursor = 0;
  /** 游标那一毫秒已处理过的句柄（relay `since` 含边界，会再读到它们） */
  private deadAtCursor = new Set<string>();
  private polling = false;
  private readonly base: string;
  private readonly file: string;
  private readonly now: () => number;

  constructor(private readonly opts: PushRelayClientOpts) {
    this.base = opts.url.trim().replace(/\/+$/, "");
    this.file = resolve(opts.dataDir, VAULT_FILES.pushNode);
    this.now = opts.now ?? Date.now;
    this.loadIdentity();
  }

  /** 2026-10-30 自节点 review#2 · 三样都只认**已落盘**的身份（见文件头） */
  nodeId(): string | null {
    return this.registered() ? this.identity!.nodeId : null;
  }

  registered(): boolean {
    return !!this.identity && this.identitySaved;
  }

  status(): PushRelayStatus {
    const lastError = this.saveError && this.lastError ? `${this.saveError}; ${this.lastError}` : (this.saveError ?? this.lastError);
    return { registered: this.registered(), nodeId: this.nodeId(), identitySaved: !!this.identity && this.identitySaved, lastHeartbeatAt: this.lastHeartbeatAt, lastError, disabled: this.disabled };
  }

  /** 有身份 ⇒ 立刻心跳一次再每 5 min；没有 ⇒ 去注册（退避重试）；身份文件坏了 ⇒ 什么都不做（见文件头）。 */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.identityBroken) {
      log.warn("push node identity unusable — iOS push via the relay is off", { file: VAULT_FILES.pushNode, reason: this.identityBroken });
      return;
    }
    if (this.identity) this.startHeartbeat();
    else void this.registerOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.registerTimer) clearTimeout(this.registerTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.registerTimer = null;
    this.heartbeatTimer = null;
  }

  /** App 换句柄用的登记票据：`npt_<b64url {n,u,e,r}>.<HMAC 前 20 字节 b64url>`，5 min 过期。没身份 ⇒ null。 */
  ticket(userRef: string): string | null {
    if (!this.registered() || !this.identity || !userRef) return null;
    const payload = Buffer.from(JSON.stringify({ n: this.identity.nodeId, u: userRef, e: this.now() + PUSH_TICKET_TTL_MS, r: randomBytes(8).toString("base64url") }), "utf8").toString("base64url");
    const sig = createHmac("sha256", this.identity.nodeSecret).update(payload).digest().subarray(0, 20).toString("base64url");
    return `${PUSH_TICKET_PREFIX}${payload}.${sig}`;
  }

  /** 一批句柄发同一条内容（每 200 条一次 `/send`，结果加总）。永不抛：连不上 / 拒绝 ⇒ 那一批全部算 failed，原因进 errors。
   *  每一次 `/send` 都过本进程的闸（≤ PUSH_SEND_CONCURRENCY 个同时在飞，多的排队等）。 */
  async send(handles: readonly string[], item: PushRelayItem): Promise<PushRelaySendResult> {
    const list = [...new Set(handles)];
    const out = { ok: 0, delivered: [] as string[], failed: 0, dead: [] as string[], dropped: 0 };
    const reasons = new Map<string, number>();
    for (let i = 0; i < list.length; i += PUSH_SEND_ITEMS_MAX) {
      const r = await this.sendBatch(list.slice(i, i + PUSH_SEND_ITEMS_MAX), item);
      out.ok += r.ok;
      out.delivered.push(...r.delivered);
      out.failed += r.failed;
      out.dead.push(...r.dead);
      out.dropped += r.dropped;
      for (const [e, n] of r.reasons) addReason(reasons, e, n);
    }
    return { ...out, errors: errorsOf(reasons) };
  }

  private async sendBatch(list: string[], item: PushRelayItem): Promise<BatchResult> {
    const fail = (error: string): BatchResult => ({ ok: 0, delivered: [], failed: list.length, dead: [], dropped: 0, reasons: new Map([[error, list.length]]) });
    if (!this.identity) return fail("push node is not registered with the relay");
    if (!this.identitySaved) return fail("push node identity is not saved yet");
    if (this.disabled) return fail("node_disabled");
    const body = JSON.stringify({ items: list.map((handle) => ({ handle, ...item })) });
    // 2026-10-30 自节点 review#2 · 过闸：relay 每节点同时 4 个 /send，超了整批 503 relay_busy（notify-local 20 人并行时整批整批地丢）
    await this.takeSendSlot();
    let r: Reply;
    try {
      r = await this.request("POST", "/push/v1/send", body);
      // 2026-10-30 自节点 review#3 · relay 的每节点 4 个在飞是按**后台投递收尾**算的（pending 的那批回包之后仍占着格），本进程的 3 个闸挡不住它 ⇒
      // 显式 503 relay_busy 退避重试（0.5 / 1 / 2 s，共 3 次），别的失败不重试；pending / dropped 是已收下的条目，更不重发
      for (let i = 0; i < SEND_BUSY_RETRY_MS.length && r.status === 503 && codeOf(r.body) === "relay_busy"; i++) {
        await new Promise((resolve) => setTimeout(resolve, SEND_BUSY_RETRY_MS[i]));
        r = await this.request("POST", "/push/v1/send", body);
      }
    } finally {
      this.releaseSendSlot();
    }
    if (r.status === 403 && codeOf(r.body) === "node_disabled") {
      if (!this.disabled) log.warn("push node disabled by the relay", { nodeId: tail(this.identity.nodeId) });
      this.disabled = true;
      return fail("node_disabled");
    }
    const results = r.body?.["results"];
    if (r.status !== 200 || !Array.isArray(results)) return fail(r.error ?? `relay /push/v1/send → ${r.status}${codeOf(r.body) ? ` ${codeOf(r.body)}` : ""}`);
    const pending = new Set(list);
    let ok = 0;
    const delivered: string[] = [];
    let flaggedDrops = 0;
    const dead: string[] = [];
    // 2026-10-30 自节点 review · 每条 item 的 `error` 留下来（从前只剩一句「n of m not delivered」，查不出是 APNs 拒了还是 relay 收口拒了）
    const itemReasons = new Map<string, number>();
    for (const raw of results) {
      const x = objOf(raw);
      const h = typeof x?.["handle"] === "string" ? x["handle"] : "";
      if (!x || !pending.delete(h)) continue; // 不是这批的 / 重复的不算
      if (x["ok"] === true) {
        ok++;
        delivered.push(h);
      } else if (x["dead"] === true) dead.push(h);
      else if (x["dropped"] === true) flaggedDrops++;
      else {
        const reason = reasonOf(x["error"]);
        if (reason) addReason(itemReasons, reason);
      }
    }
    const failed = list.length - ok;
    // relay 每条带 `dropped:true`（契约实现）⇒ 按条数；老形状只有顶层计数 ⇒ 按顶层、封顶在没解释的条数
    const droppedRaw = typeof r.body?.["dropped"] === "number" && Number.isFinite(r.body["dropped"]) ? Math.floor(r.body["dropped"]) : 0;
    const dropped = flaggedDrops > 0 ? flaggedDrops : Math.max(0, Math.min(droppedRaw, failed - dead.length));
    const other = failed - dead.length - dropped;
    const reasons = new Map<string, number>();
    if (other > 0) {
      let left = other;
      for (const [e, n] of itemReasons) {
        const take = Math.min(n, left);
        addReason(reasons, e, take);
        left -= take;
        if (left <= 0) break;
      }
      const missing = Math.min(pending.size, left); // relay 回的 results 里没有这几个句柄
      addReason(reasons, "no result from the relay", missing);
      addReason(reasons, "not delivered by the relay (no reason given)", left - missing);
    }
    return { ok, delivered, failed, dead, dropped, reasons };
  }

  /** 2026-10-30 自节点 review#2 · `/send` 闸：有空格 ⇒ 占上；没有 ⇒ 排队，等放行的人把格子交过来（不丢、不超时 —— 每发自带 15 s 超时，队伍总会走） */
  private takeSendSlot(): Promise<void> {
    if (this.sendActive < PUSH_SEND_CONCURRENCY) {
      this.sendActive++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.sendWaiters.push(resolve));
  }

  private releaseSendSlot(): void {
    const next = this.sendWaiters.shift();
    if (next) next(); // 格子原样交给队首（sendActive 不变）
    else this.sendActive = Math.max(0, this.sendActive - 1);
  }

  /** relay 记下的死句柄（`since` 之后判死的）。连不上 / 拒绝 ⇒ null。 */
  async dead(sinceMs: number): Promise<Array<{ handle: string; at: number }> | null> {
    if (!this.registered()) return null;
    const r = await this.request("GET", `/push/v1/dead?since=${Math.max(0, Math.floor(sinceMs))}`);
    const handles = r.body?.["handles"];
    if (r.status !== 200 || !Array.isArray(handles)) return null;
    const out: Array<{ handle: string; at: number }> = [];
    for (const raw of handles) {
      const x = objOf(raw);
      // at 取整、坏值记 0（游标比较按整毫秒；0 永远推不动游标）
      if (x && typeof x["handle"] === "string" && HANDLE_RE.test(x["handle"])) out.push({ handle: x["handle"], at: typeof x["at"] === "number" && Number.isFinite(x["at"]) && x["at"] > 0 ? Math.floor(x["at"]) : 0 });
    }
    return out;
  }

  /** 让 relay 忘掉一枚句柄（设备注销时）。成功 ⇒ true。
   *  2026-10-30 自节点 review#4 · 撤不掉就留一行 WARN（尽力而为不变：调用方照样删本地行）：relay 那边的句柄还活着、它的推送还会来，排障要能看见。 */
  async deleteHandle(handle: string): Promise<boolean> {
    if (!this.registered() || !HANDLE_RE.test(handle)) return false;
    const r = await this.request("DELETE", `/push/v1/handles/${handle.toLowerCase()}`);
    const ok = r.status === 200 && r.body?.["ok"] === true;
    if (!ok) log.warn("push relay handle revoke failed — the relay may keep delivering to it", { handle: tail(handle), status: r.status, error: r.error ?? (typeof r.body?.["code"] === "string" ? r.body["code"] : null) });
    return ok;
  }

  // ─── 内部 ────────────────────────────────────────────────────────────────

  private loadIdentity(): void {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return;
      this.identityBroken = `unreadable: ${(err as { code?: string }).code ?? "error"}`;
      this.lastError = `${VAULT_FILES.pushNode} is ${this.identityBroken}`;
      return;
    }
    let o: Record<string, unknown> | null = null;
    try {
      o = objOf(JSON.parse(text));
    } catch {
      o = null;
    }
    const nodeId = typeof o?.["nodeId"] === "string" ? o["nodeId"] : "";
    const nodeSecret = typeof o?.["nodeSecret"] === "string" ? o["nodeSecret"] : "";
    if (!NODE_ID_RE.test(nodeId) || !NODE_SECRET_RE.test(nodeSecret)) {
      this.identityBroken = "malformed";
      this.lastError = `${VAULT_FILES.pushNode} is malformed — delete it to register this node with the relay again (existing push handles stop working)`;
      return;
    }
    this.identity = { nodeId, nodeSecret, registeredAt: typeof o?.["registeredAt"] === "number" ? o["registeredAt"] : 0 };
    this.identitySaved = true;
    const cursor = o?.["deadCursor"];
    if (typeof cursor === "number" && Number.isFinite(cursor) && cursor >= 0) this.deadCursor = Math.floor(cursor);
  }

  /** 身份 + 死句柄游标一起落盘（临时文件 + rename，0600）。成功 ⇒ true。`what` 只定失败那行的说法。
   *  2026-10-30 自节点 review#2 · identity 落不了盘 ⇒ 调用方不认注册（见文件头），每拍心跳重试；同一原因只落一次 WARN、之后 info。 */
  private persist(id: PushNodeIdentity, what: "identity" | "dead cursor"): boolean {
    const tmp = `${this.file}.tmp-${process.pid}`;
    try {
      rmSync(tmp, { force: true });
      writeFileSync(tmp, `${JSON.stringify({ ...id, deadCursor: this.deadCursor })}\n`, { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file);
      return true;
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* 目录都写不了：临时文件本来就没建出来 */
      }
      const reason = (err as { code?: string }).code ?? (err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120));
      if (what === "identity") {
        const msg = `${VAULT_FILES.pushNode} could not be saved (${reason}) — push stays off until it is; retrying on every heartbeat`;
        log[msg === this.saveError ? "info" : "warn"]("push node identity not saved", { file: VAULT_FILES.pushNode, err: reason });
        this.saveError = msg;
      } else {
        // dead cursor：身份文件原样；重启后从旧游标重拉，多清一遍已删的句柄（无害）
        log.warn("push node dead cursor not saved", { file: VAULT_FILES.pushNode, err: reason });
      }
      return false;
    }
  }

  /** 2026-10-30 自节点 review#2 · 内存里有、还没落盘的身份：原样重写一次。成功 ⇒ 从此算注册（票据 / nodeId / 发送都放开）。 */
  private saveIdentity(): boolean {
    if (!this.identity) return false;
    if (this.identitySaved) return true;
    if (!this.persist(this.identity, "identity")) return false;
    this.identitySaved = true;
    this.saveError = null;
    log.info("push node identity saved", { nodeId: tail(this.identity.nodeId) });
    return true;
  }

  private async registerOnce(): Promise<void> {
    this.registerTimer = null;
    if (this.stopped || this.identity) return;
    const r = await this.request("POST", "/push/v1/nodes", JSON.stringify({ name: this.opts.name, ...(this.opts.publicUrl ? { publicUrl: this.opts.publicUrl } : {}), version: this.opts.version }), false);
    if (this.stopped) return;
    const nodeId = typeof r.body?.["nodeId"] === "string" ? r.body["nodeId"] : "";
    const nodeSecret = typeof r.body?.["nodeSecret"] === "string" ? r.body["nodeSecret"] : "";
    if ((r.status === 201 || r.status === 200) && NODE_ID_RE.test(nodeId) && NODE_SECRET_RE.test(nodeSecret)) {
      this.identity = { nodeId, nodeSecret, registeredAt: this.now() };
      this.identitySaved = false;
      this.attempt = 0;
      this.lastError = null;
      // 2026-10-30 自节点 review#2 · 落盘成功才算注册；落不了 ⇒ 身份留在内存、心跳每拍重写（不再注册：relay 上已经有这个节点了）
      const saved = this.persist(this.identity, "identity");
      if (saved) this.identitySaved = true;
      log.info("push node registered", { nodeId: tail(nodeId), relay: this.base, saved });
      this.startHeartbeat();
      return;
    }
    this.lastError = r.error ?? `relay /push/v1/nodes → ${r.status}${codeOf(r.body) ? ` ${codeOf(r.body)}` : r.status === 201 || r.status === 200 ? " (bad identity shape)" : ""}`;
    const delay = Math.min((this.opts.retryMs ?? PUSH_NODE_RETRY_FIRST_MS) * 2 ** this.attempt, this.opts.retryMaxMs ?? PUSH_NODE_RETRY_MAX_MS);
    this.attempt++;
    // 第一次失败要人看；之后的退避重试只落 info（离线节点每 10 min 一行）
    log[this.attempt === 1 ? "warn" : "info"]("push node registration failed", { attempt: this.attempt, status: r.status, err: this.lastError, retryInMs: delay });
    this.registerTimer = setTimeout(() => void this.registerOnce(), delay);
    this.registerTimer.unref?.();
  }

  private startHeartbeat(): void {
    if (this.stopped || this.heartbeatTimer) return;
    void this.beat();
    this.heartbeatTimer = setInterval(() => void this.beat(), this.opts.heartbeatMs ?? PUSH_NODE_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  private async beat(): Promise<void> {
    if (!this.identity || this.stopped) return;
    // 2026-10-30 自节点 review#2 · 注册回来还没落盘的身份：先重写一次（同一个身份）；还不行就照常心跳（relay 看得到节点在线），但不拉 /dead
    const saved = this.identitySaved || this.saveIdentity();
    const count = (f: (() => number) | undefined): number => {
      try {
        const n = f?.() ?? 0;
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      } catch {
        return 0;
      }
    };
    const body = { version: this.opts.version, members: count(this.opts.members), handles: { apns: count(this.opts.handles) }, uptime: Math.round(process.uptime()), name: this.opts.name };
    const r = await this.request("POST", "/push/v1/nodes/heartbeat", JSON.stringify(body));
    if (r.status === 200 && r.body?.["ok"] === true) {
      const disabled = r.body["disabled"] === true;
      if (disabled !== this.disabled) log[disabled ? "warn" : "info"](disabled ? "push node disabled by the relay" : "push node enabled by the relay", { nodeId: tail(this.identity.nodeId) });
      this.disabled = disabled;
      this.lastHeartbeatAt = this.now();
      this.lastError = null;
    } else {
      const err = r.error ?? `relay /push/v1/nodes/heartbeat → ${r.status}${codeOf(r.body) ? ` ${codeOf(r.body)}` : ""}`;
      // 同一原因只落一次 WARN（离线节点不刷屏）；401 = relay 不认这对身份（状态丢了 / 时钟偏 > 300 s），不自动重注册（会作废全部句柄）
      if (err !== this.lastError) log.warn("push node heartbeat failed", { nodeId: tail(this.identity.nodeId), status: r.status, err });
      this.lastError = err;
    }
    if (!this.onDead || !saved) return;
    await this.pollDead();
  }

  /** 2026-10-30 自节点 review · 拉 `/dead?since=<游标>` → 交 onDead → 成功才前移游标（取这批里 relay 的最大 `at`）并落盘。见文件头。 */
  private async pollDead(): Promise<void> {
    if (this.polling) return; // 上一次还在飞（短心跳周期的冒烟 / 慢 relay）：不并发拉同一段
    this.polling = true;
    try {
      const since = this.deadCursor;
      const fetchedAt = this.now();
      const dead = await this.dead(since);
      if (!dead || dead.length === 0 || !this.onDead || this.stopped) return;
      // 游标那一毫秒已处理过的再读到 ⇒ 跳过（含边界的重读）
      const fresh = dead.filter((d) => !(d.at === since && this.deadAtCursor.has(d.handle)));
      if (fresh.length === 0) return;
      // 同一句柄只交一条（取最晚的 at）
      const byHandle = new Map<string, PushDeadEntry>();
      for (const d of fresh) if ((byHandle.get(d.handle)?.at ?? -1) < d.at) byHandle.set(d.handle, { handle: d.handle, at: d.at, fetchedAt });
      let failed = 0;
      try {
        const n = this.onDead([...byHandle.values()]);
        failed = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      } catch (err) {
        // 游标不动：下一次心跳再拉同一批
        log.warn("push node dead-handle purge failed", { count: fresh.length, err: err instanceof Error ? err.message : String(err) });
        return;
      }
      // 2026-10-30 自节点 review#2 · 有没删掉的（库锁 / 盘满）⇒ 游标同样不动、整批下一拍重拉（删过的再删一遍无害）。从前清库吞错、游标照走，那几条再也拉不回来
      if (failed > 0) {
        log.warn("push node dead-handle purge incomplete — cursor kept", { count: byHandle.size, failed });
        return;
      }
      const maxAt = fresh.reduce((m, d) => (d.at > m ? d.at : m), since);
      if (maxAt > since) {
        this.deadCursor = maxAt;
        this.deadAtCursor = new Set();
      }
      for (const d of fresh) if (d.at === this.deadCursor) this.deadAtCursor.add(d.handle);
      if (maxAt > since && this.identity) this.persist(this.identity, "dead cursor");
    } finally {
      this.polling = false;
    }
  }

  private async request(method: "GET" | "POST" | "DELETE", path: string, body = "", signed = true): Promise<Reply> {
    const headers: Record<string, string> = { accept: "application/json", "user-agent": `genkiai-studio-node/${this.opts.version}` };
    if (body) headers["content-type"] = "application/json";
    if (signed) {
      if (!this.identity) return { status: 0, body: null, error: "push node is not registered with the relay" };
      headers["authorization"] = pushNodeAuthHeader(this.identity, method, path, body, this.now());
    }
    const f = this.opts.fetchImpl ?? fetch;
    try {
      const res = await f(`${this.base}${path}`, { method, headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(PUSH_NODE_TIMEOUT_MS) });
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = objOf(await res.json());
      } catch {
        parsed = null;
      }
      return { status: res.status, body: parsed, error: null };
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      return { status: 0, body: null, error: name === "TimeoutError" || name === "AbortError" ? `timeout after ${PUSH_NODE_TIMEOUT_MS}ms` : (err instanceof Error ? err.message : String(err)).slice(0, 200) };
    }
  }
}
