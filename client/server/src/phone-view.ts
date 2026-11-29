/**
 * 手机实时画面：成员在自己的 iPhone 插件房间（`iphone:<userId>`）里看他那台 iPhone 的实时画面、直接操作它。
 *
 * 路：iPhone（USB，WDA 的 MJPEG）→ 主机上的 `iphone.py live`（helper）→ genkiai-assist → 控制 WS 的二进制帧 → Studio（remote-assist/manager.ts）
 * → 这里 → 观看端 `/ws/phoneview?room=iphone:<userId>&clientId=..&platform=..`（web / iOS）。输入反方向：观看端的 tap / long / swipe / text / key
 * 经这里钳制、只留白名单字段**重建**（manager `phoneLiveInput`），再作为 `liveIn` 发给主机，helper 从 stdin 读。
 *
 * - **鉴权**：握手与 `/ws/liveview` 同一道闸（studio.ts：`liveViewHandshakeGate` 只认显式 `?token=` + Origin 与 Host 同宿主，再 `auth.userByToken`），
 *   之后只放这间插件房间的主人（`isRoomOwner`：房间 id 里的那个人就是他，他还是这台 Studio 的成员、不是演示账号；Space 管理员没有例外）。
 *   别人 / 别的房 ⇒ `err` + 关 4403。
 *   主人身份不止握手时认：每条输入 / claim / restart 之前再认（房间还活着、还是他的、票还认得出），扫描每 `sweepMs` 再认一次全部连接。
 *   登出 / 删人 / 改密与 `/ws/liveview` 一起踢（`revokeToken` / `revokeUser`：auth.err + 4401，当场清场）。
 * - **会话**：一间房（= 一台主机）至多一个实时画面会话。第一条观看端打开时起（manager `liveStart`），最后一条走了 `stopDelayMs`（15 s）后停；
 *   主机重连且还有人在看 ⇒ 重起；主机离线 ⇒ `offline`；主机被收回 / 删 ⇒ `no_host` 并关掉全部观看端；房间没了 ⇒ 关掉全部观看端。
 *   主机没报 `live` 能力 ⇒ `outdated`（Update genkiai-assist on the host）。helper 带着原因结束 ⇒ `error`（Retry = `restart`）。
 * - **只推一台**（与 Live View「哪台设备活跃就推哪台」同一条）：最近打开的、或明确发了 `{t:"claim"}` 的那条收帧，别的收 `viewing: "elsewhere"`。
 *   只有这两样换得了画面：不是活跃的那条发来的输入（tap / long / swipe / text / key）与 `restart` 一律**丢掉**（不送、不抢画面，计进 closed 行的
 *   `notActive`）—— 画面刚交给另一台、旧的那台还没收到 elsewhere 时它迟到的输入，不能把控制权抢回来、也不能落到手机上（review 第 3 轮）。
 * - **流控**：每条观看端至多 2 帧在途（收到帧回 `{t:"ack"}` 销一帧），被挡住时只留最新的一帧，送出时标上中间丢了几帧（`dropped`）。
 *   Studio 收到主机的每一帧就回 `liveAck`（manager），主机那头至多 2 帧未确认 —— 观看端慢不会憋住主机。
 * - **空闲**：`idleMs`（30 min）没有人的输入 ⇒ 停会话，观看端收 `idle_released`（`restart` 恢复）。
 * - **日志**：open / closed / started / ended 各一行，带计数，不带帧内容与输入内容。
 *
 * 线上的形状（shared `PhoneViewServerMsg` / `PhoneViewClientMsg`）：服务端 → 观看端 `hello` / `state`（state、reason、viewing、host、screen）、`err`、
 * 二进制帧 `[u32 BE 头长][头 JSON {t:"frame",w,h,dropped?}][JPEG]`（与 `/ws/liveview?fmt=bin` 同一个布局；w / h 是 JPEG 的像素，屏幕的点在 `screen`）。
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { PhoneViewState, User } from "@genkiai-studio/shared";
import { createLogger } from "./log.js";
import { phoneLiveInput, type LiveStartResult, type RemoteLiveSink } from "./remote-assist/manager.js";
import { IDENT_UNSPECIFIED, parseClientIdentity } from "./ws-identity.js";

const log = createLogger("phoneview");

const PATH = "/ws/phoneview";
/** 观看端一帧的上限：只有输入（文字 ≤ 1000 字）与 ack / claim / restart。 */
export const PHONEVIEW_WS_MAX_PAYLOAD = 16 * 1024;
/** 每条观看端在途帧数上限。 */
export const PHONEVIEW_WINDOW = 2;
/** 最后一条观看端走后多久停会话。 */
export const PHONEVIEW_STOP_DELAY_MS = 15_000;
/** 多久没有人的输入就停会话（`idle_released`）。 */
export const PHONEVIEW_IDLE_MS = 30 * 60_000;
/** 扫描（空闲、主人身份、房间还在）的间隔。 */
export const PHONEVIEW_SWEEP_MS = 5_000;
/** 一间房同时至多几条观看端（同一个人的 web 几个标签页 + iPhone + iPad）。 */
export const PHONEVIEW_VIEWERS_PER_ROOM = 8;
/** 每条观看端每秒至多处理几条非 ack 的消息（多出来的丢掉、计数）。 */
export const PHONEVIEW_MSGS_PER_SECOND = 40;
/** 观看端的发送缓冲超过这么多字节就不再往里塞帧（只留最新的一帧等它读走）：只回 ack 不读的连接也撑不大内存。 */
export const PHONEVIEW_BUFFERED_MAX = 1024 * 1024;
/** 被踢的观看端等对端回 close 握手的上限（同 Live View）。 */
const REVOKE_GRACE_MS = 2_000;
const ROOM_RE = /^iphone:[A-Za-z0-9_-]{1,80}$/;
const ROOM_CLOSING_MESSAGE = "This iPhone connection is being deleted.";

/** manager 那一侧（`RemoteAssistManager` 的这几样；冒烟可以给假的）。 */
export interface PhoneViewRemote {
  roomHost(room: string): { id: string; label: string; online: boolean; caps: string[]; pending: boolean } | null;
  liveStart(room: string, hostId: string, opts?: { fps?: number; scale?: number; quality?: number }): LiveStartResult;
  liveStop(room: string, hostId: string, liveId: string, why?: string): void;
  liveInput(room: string, hostId: string, liveId: string, input: unknown): boolean;
}

export interface PhoneViewDeps {
  remote: PhoneViewRemote;
  /** `room` 是一间活着的 iPhone 插件房间（`iphone:<userId>`）、`userId` 就是房间 id 里的那个人。 */
  isRoomOwner: (room: string, userId: string) => boolean;
  /** 这张票此刻认出的人（被删的票 ⇒ null）；输入前核一次。 */
  tokenUser: (token: string) => string | null;
  now?: () => number;
  stopDelayMs?: number;
  idleMs?: number;
  /** 0 ⇒ 不起扫描定时器（冒烟直接调 `sweep`）。 */
  sweepMs?: number;
}

interface Viewer {
  ws: WebSocket;
  room: PhoneRoom;
  userId: string;
  token: string;
  connId: string;
  platform: string;
  clientId: string;
  openedAt: number;
  lastActiveAt: number;
  inFlight: number;
  /** 被窗口挡住时留下的最新一帧（再来一帧就顶掉它、计一帧丢）。 */
  pending: { jpeg: Buffer; w: number; h: number } | null;
  /** 自上一帧送出以来丢了几帧（下一帧的 `dropped`）。 */
  pendingDrops: number;
  sent: number;
  bytes: number;
  dropped: number;
  inputs: number;
  refused: number;
  /** 不是活跃的那条时发来、被丢掉的输入与 restart。 */
  notActive: number;
  rate: { at: number; n: number };
  /** 被踢 / 关掉了：之后到的消息一律不处理。 */
  gone: boolean;
  /** hello 发出去了：之前的 state 与帧一律不发（hello 永远是第一帧）。 */
  ready: boolean;
}

interface PhoneRoom {
  room: string;
  viewers: Set<Viewer>;
  active: Viewer | null;
  host: { id: string; label: string } | null;
  /** 此刻的会话 id（manager `liveStart` 给的）；没有会话 ⇒ null。 */
  liveId: string | null;
  liveHostId: string | null;
  state: PhoneViewState;
  reason: string | null;
  screen: { w: number; h: number } | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
  lastInputAt: number;
  startedAt: number;
  frames: number;
  bytes: number;
  inputs: number;
}

export class PhoneViewManager implements RemoteLiveSink {
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: PHONEVIEW_WS_MAX_PAYLOAD });
  private readonly rooms = new Map<string, PhoneRoom>();
  private readonly viewers = new Map<WebSocket, Viewer>();
  /** 正在删连接的房间 → 几个删除在途（`closeRoom`）：在途期间这间房不收新的观看端。 */
  private readonly closing = new Map<string, number>();
  private readonly now: () => number;
  private readonly stopDelayMs: number;
  private readonly idleMs: number;
  private readonly sweeper: ReturnType<typeof setInterval> | null;
  private closed = false;

  constructor(private readonly deps: PhoneViewDeps) {
    this.now = deps.now ?? Date.now;
    this.stopDelayMs = deps.stopDelayMs ?? PHONEVIEW_STOP_DELAY_MS;
    this.idleMs = deps.idleMs ?? PHONEVIEW_IDLE_MS;
    const sweepMs = deps.sweepMs ?? PHONEVIEW_SWEEP_MS;
    this.sweeper = sweepMs > 0 ? setInterval(() => this.sweep(), sweepMs) : null;
    this.sweeper?.unref();
  }

  matches(url: string): boolean {
    return url === PATH || url.startsWith(PATH + "?");
  }

  /** 冒烟 / 诊断：一间房此刻的样子。 */
  roomState(room: string): { state: PhoneViewState; viewers: number; liveId: string | null; active: string | null } | null {
    const r = this.rooms.get(room);
    return r ? { state: r.state, viewers: r.viewers.size, liveId: r.liveId, active: r.active?.connId ?? null } : null;
  }

  // ─── 握手 ─────────────────────────────────────────────────────────────

  /** studio.ts 在 upgrade 路由里先过握手闸、认出人再调这里；房间与主人在升级之后判（先升级再回 `err`，客户端看得到为什么）。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, user: User, token: string): void {
    let room = "";
    try {
      room = new URL(req.url ?? "/", "http://x").searchParams.get("room") ?? "";
    } catch {
      room = "";
    }
    const client = parseClientIdentity(req.url);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const connId = randomBytes(4).toString("hex");
      if (this.closed) {
        this.refuse(ws, "unavailable", "The phone view is restarting. Try again in a moment.", 1001);
        return;
      }
      let owner = false;
      try {
        owner = ROOM_RE.test(room) && this.deps.isRoomOwner(room, user.id);
      } catch (err) {
        log.warn("phoneview owner check failed", { err: err instanceof Error ? err.message : String(err) });
      }
      if (!owner) {
        log.warn("phoneview refused", { user: user.id, room: ROOM_RE.test(room) ? room : "(bad)", connId, platform: client.platform });
        this.refuse(ws, "no_room", "This phone view is not available.", 4403);
        return;
      }
      if (this.closing.has(room)) {
        log.info("phoneview refused: connection is being deleted", { user: user.id, room, connId, platform: client.platform });
        this.refuse(ws, "no_host", ROOM_CLOSING_MESSAGE, 4404);
        return;
      }
      const r = this.roomOf(room);
      if (r.viewers.size >= PHONEVIEW_VIEWERS_PER_ROOM) {
        log.warn("phoneview refused: too many viewers", { user: user.id, room, connId, viewers: r.viewers.size });
        this.refuse(ws, "too_many_viewers", "Too many open phone views. Close one and try again.", 4429);
        this.dropRoomIfIdle(r);
        return;
      }
      const at = this.now();
      const v: Viewer = {
        ws,
        room: r,
        userId: user.id,
        token,
        connId,
        platform: client.platform || IDENT_UNSPECIFIED,
        clientId: client.clientId || IDENT_UNSPECIFIED,
        openedAt: at,
        lastActiveAt: at,
        inFlight: 0,
        pending: null,
        pendingDrops: 0,
        sent: 0,
        bytes: 0,
        dropped: 0,
        inputs: 0,
        refused: 0,
        notActive: 0,
        rate: { at: 0, n: 0 },
        gone: false,
        ready: false,
      };
      this.viewers.set(ws, v);
      r.viewers.add(v);
      if (r.stopTimer) {
        clearTimeout(r.stopTimer);
        r.stopTimer = null;
      }
      // 新开的就是人正在看的那台：它收画面，别的连接让位（先让位、再发 hello，hello 里写 here）
      this.activate(r, v, false);
      log.info("phoneview open", { room, user: user.id, connId, platform: v.platform, clientId: v.clientId, viewers: r.viewers.size });
      ws.on("message", (raw, isBinary) => this.onMessage(v, raw, isBinary));
      ws.on("close", () => this.cleanup(v, "closed"));
      ws.on("error", () => this.cleanup(v, "error"));
      // 打开就是人的动作：没在跑（第一次开 / 上一次出错 / 空闲停了 / 离线）⇒ 重新起；在跑 ⇒ 接着看。起的途中的 state 不发给它（还没 hello）
      if (!r.liveId) this.startSession(r, "viewer opened");
      else r.lastInputAt = at;
      v.ready = true;
      this.send(v, { t: "hello", ...this.stateFields(r, v) });
    });
  }

  private refuse(ws: WebSocket, code: string, message: string, closeCode: number): void {
    try {
      ws.send(JSON.stringify({ t: "err", code, message }));
      ws.close(closeCode, code);
    } catch {
      /* already closing */
    }
    setTimeout(() => {
      if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    }, REVOKE_GRACE_MS).unref();
  }

  /**
   * 成员在删这间房的连接（`DELETE /api/plugins/iphone`，在主机上释放手机之前）：停会话（主机收 `live off`），每条观看端收 state no_host、
   * err no_host 并关 4404（与主机被删同帧同码），房间清掉。回的函数调用之前，这间房的新观看端一律 err no_host + 4404。
   */
  closeRoom(room: string, why: string): () => void {
    this.closing.set(room, (this.closing.get(room) ?? 0) + 1);
    const r = this.rooms.get(room);
    if (r) {
      this.stopSession(r, why);
      r.host = null;
      this.setState(r, "no_host", null);
      for (const v of [...r.viewers]) this.evict(v, "no_host", ROOM_CLOSING_MESSAGE, 4404);
      if (r.stopTimer) clearTimeout(r.stopTimer);
      r.stopTimer = null;
      this.rooms.delete(room);
    }
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      const n = (this.closing.get(room) ?? 1) - 1;
      if (n > 0) this.closing.set(room, n);
      else this.closing.delete(room);
    };
  }

  // ─── 踢人（与 /ws/liveview 同帧同码）──────────────────────────────────

  /** 登出删票：持这张票的观看端全部 auth.err + 4401。回踢掉的条数。 */
  revokeToken(token: string): number {
    let n = 0;
    for (const v of [...this.viewers.values()]) {
      if (v.token !== token) continue;
      n += 1;
      this.signOut(v);
    }
    return n;
  }

  /** 删人 / 重置密码 / 本人改密：此人的观看端全部踢掉（`exceptToken` 那张票的留着）。 */
  revokeUser(userId: string, opts: { exceptToken?: string | null } = {}): number {
    let n = 0;
    for (const v of [...this.viewers.values()]) {
      if (v.userId !== userId) continue;
      if (opts.exceptToken && v.token === opts.exceptToken) continue;
      n += 1;
      this.signOut(v);
    }
    if (n) log.info("phoneview viewers revoked", { user: userId, closed: n });
    return n;
  }

  private signOut(v: Viewer): void {
    v.gone = true;
    try {
      v.ws.send(JSON.stringify({ t: "auth.err", message: "Session expired. Please sign in again." }));
      v.ws.close(4401, "unauthorized");
    } catch {
      /* already closing */
    }
    this.cleanup(v, "revoked");
    const t = setTimeout(() => {
      if (v.ws.readyState !== WebSocket.CLOSED) v.ws.terminate();
    }, REVOKE_GRACE_MS);
    t.unref?.();
  }

  /** 主人身份没了 / 房间没了：`err` + 关 4403，当场清场。 */
  private evict(v: Viewer, code: string, message: string, closeCode = 4403): void {
    if (v.gone) return;
    v.gone = true;
    log.info("phoneview viewer evicted", { room: v.room.room, user: v.userId, connId: v.connId, code });
    this.refuse(v.ws, code, message, closeCode);
    this.cleanup(v, code);
  }

  // ─── 观看端消息 ───────────────────────────────────────────────────────

  private onMessage(v: Viewer, raw: RawData, isBinary: boolean): void {
    if (v.gone || isBinary) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(String(raw)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const t = msg["t"];
    if (t === "ack") return this.onAck(v);
    const now = this.now();
    if (now - v.rate.at >= 1000) v.rate = { at: now, n: 0 };
    if (++v.rate.n > PHONEVIEW_MSGS_PER_SECOND) {
      v.refused += 1;
      return;
    }
    // 能动手机的消息之前再认一次人：票还认得出就是这个人、还是这间房的主人
    if (!this.stillOwner(v)) return;
    const r = v.room;
    // 换画面只认明确的 claim（与新开）
    if (t === "claim") {
      this.activate(r, v, true);
      return;
    }
    // 不是活跃的那条：restart 与输入都丢掉，不抢画面（活跃的那条不在 ⇒ 不会发生：走了就接上最近活跃的另一条；兜底让它接上）
    if (r.active !== v) {
      if (r.active) {
        if (t === "restart" || phoneLiveInput(msg)) v.notActive += 1;
        else v.refused += 1;
        return;
      }
      this.activate(r, v, true);
    }
    if (t === "restart") {
      r.lastInputAt = now;
      this.stopSession(r, "restart");
      this.startSession(r, "restart");
      return;
    }
    const input = phoneLiveInput(msg);
    if (!input) {
      v.refused += 1;
      return;
    }
    r.lastInputAt = now;
    v.lastActiveAt = now;
    if (!r.liveId || !r.liveHostId || r.state !== "live") {
      v.refused += 1;
      return;
    }
    if (this.deps.remote.liveInput(r.room, r.liveHostId, r.liveId, input)) {
      v.inputs += 1;
      r.inputs += 1;
    } else v.refused += 1;
  }

  private stillOwner(v: Viewer): boolean {
    let ok = false;
    try {
      ok = this.deps.tokenUser(v.token) === v.userId && this.deps.isRoomOwner(v.room.room, v.userId);
    } catch (err) {
      log.warn("phoneview owner recheck failed", { room: v.room.room, err: err instanceof Error ? err.message : String(err) });
      return false;
    }
    if (!ok) this.evict(v, "no_room", "This phone view is not available.");
    return ok;
  }

  private onAck(v: Viewer): void {
    if (v.inFlight > 0) v.inFlight -= 1;
    if (v.pending && v.inFlight < PHONEVIEW_WINDOW && v.room.active === v && v.ws.bufferedAmount <= PHONEVIEW_BUFFERED_MAX) {
      const f = v.pending;
      v.pending = null;
      this.sendFrame(v, f);
    }
  }

  /** 让 `v` 成为这间房收画面的那条（幂等）。`notify` = 给它补一帧 `state`（hello 之前不发）。 */
  private activate(r: PhoneRoom, v: Viewer, notify: boolean): void {
    v.lastActiveAt = this.now();
    const prev = r.active;
    if (prev === v) return;
    r.active = v;
    if (prev && !prev.gone) {
      // 让位：排着的帧不再送（在途的照旧等 ack 销账）
      if (prev.pending) {
        prev.dropped += 1;
        prev.pending = null;
      }
      this.send(prev, { t: "state", ...this.stateFields(r, prev) });
      log.debug("phoneview active viewer switched", { room: r.room, from: prev.platform, to: v.platform, viewers: r.viewers.size });
    }
    if (notify) this.send(v, { t: "state", ...this.stateFields(r, v) });
  }

  private cleanup(v: Viewer, why: string): void {
    if (!this.viewers.has(v.ws)) return;
    v.gone = true;
    this.viewers.delete(v.ws);
    const r = v.room;
    r.viewers.delete(v);
    log.info("phoneview closed", { room: r.room, user: v.userId, connId: v.connId, platform: v.platform, why, ms: this.now() - v.openedAt, sent: v.sent, bytes: v.bytes, dropped: v.dropped, inputs: v.inputs, refused: v.refused, notActive: v.notActive, viewers: r.viewers.size });
    if (r.active === v) {
      r.active = null;
      // 最近活跃过的另一条接上
      let next: Viewer | null = null;
      for (const c of r.viewers) if (!next || c.lastActiveAt > next.lastActiveAt) next = c;
      if (next) this.activate(r, next, true);
    }
    if (r.viewers.size === 0) {
      if (!r.liveId) {
        this.rooms.delete(r.room);
        return;
      }
      if (r.stopTimer) clearTimeout(r.stopTimer);
      r.stopTimer = setTimeout(() => {
        r.stopTimer = null;
        if (r.viewers.size > 0) return;
        this.stopSession(r, "no viewers");
        this.rooms.delete(r.room);
      }, this.stopDelayMs);
      r.stopTimer.unref?.();
    }
  }

  private dropRoomIfIdle(r: PhoneRoom): void {
    if (r.viewers.size === 0 && !r.liveId && !r.stopTimer) this.rooms.delete(r.room);
  }

  // ─── 会话 ─────────────────────────────────────────────────────────────

  private roomOf(room: string): PhoneRoom {
    let r = this.rooms.get(room);
    if (!r) {
      r = {
        room,
        viewers: new Set(),
        active: null,
        host: null,
        liveId: null,
        liveHostId: null,
        state: "connecting",
        reason: null,
        screen: null,
        stopTimer: null,
        lastInputAt: this.now(),
        startedAt: 0,
        frames: 0,
        bytes: 0,
        inputs: 0,
      };
      this.rooms.set(room, r);
    }
    return r;
  }

  /** 起一个会话（没有主机 / 离线 / 老程序 ⇒ 只改状态）。状态变了都推给这间房的每条观看端。 */
  private startSession(r: PhoneRoom, why: string): void {
    if (r.liveId || this.closed) return;
    r.screen = null;
    r.lastInputAt = this.now();
    let h: ReturnType<PhoneViewRemote["roomHost"]> = null;
    try {
      h = this.deps.remote.roomHost(r.room);
    } catch (err) {
      log.warn("phoneview host lookup failed", { room: r.room, err: err instanceof Error ? err.message : String(err) });
      this.setState(r, "error", "The connection could not be read. Try again.");
      return;
    }
    r.host = h && !h.pending ? { id: h.id, label: h.label } : null;
    if (!h || h.pending) return this.setState(r, "no_host", null);
    if (!h.online) return this.setState(r, "offline", null);
    if (!h.caps.includes("live")) return this.setState(r, "outdated", "Update genkiai-assist on the host.");
    let res: LiveStartResult;
    try {
      res = this.deps.remote.liveStart(r.room, h.id, {});
    } catch (err) {
      log.warn("phoneview start failed", { room: r.room, err: err instanceof Error ? err.message : String(err) });
      return this.setState(r, "error", "The phone view could not start. Try again.");
    }
    if (!res.ok) {
      if (res.code === "offline") return this.setState(r, "offline", null);
      if (res.code === "outdated") return this.setState(r, "outdated", res.message);
      if (res.code === "no_host") return this.setState(r, "no_host", null);
      return this.setState(r, "error", res.message);
    }
    r.liveId = res.id;
    r.liveHostId = h.id;
    r.startedAt = this.now();
    r.frames = 0;
    r.bytes = 0;
    r.inputs = 0;
    log.info("phoneview started", { room: r.room, hostId: h.id, liveId: res.id, why, viewers: r.viewers.size });
    this.setState(r, "connecting", null);
  }

  /** 停这间房的会话（发 `live off`）；之后主机回来的 `ended` 对不上会话 id、不再转。 */
  private stopSession(r: PhoneRoom, why: string): void {
    const id = r.liveId;
    const hostId = r.liveHostId;
    if (!id || !hostId) return;
    r.liveId = null;
    r.liveHostId = null;
    for (const v of r.viewers) v.pending = null;
    try {
      this.deps.remote.liveStop(r.room, hostId, id, why);
    } catch (err) {
      log.warn("phoneview stop failed", { room: r.room, err: err instanceof Error ? err.message : String(err) });
    }
    this.logEnded(r, id, hostId, why);
  }

  private logEnded(r: PhoneRoom, liveId: string, hostId: string, why: string): void {
    log.info("phoneview ended", { room: r.room, hostId, liveId, why, ms: this.now() - r.startedAt, frames: r.frames, bytes: r.bytes, inputs: r.inputs, viewers: r.viewers.size });
  }

  private setState(r: PhoneRoom, state: PhoneViewState, reason: string | null): void {
    r.state = state;
    r.reason = reason;
    for (const v of r.viewers) this.send(v, { t: "state", ...this.stateFields(r, v) });
  }

  private stateFields(r: PhoneRoom, v: Viewer): Record<string, unknown> {
    const here = r.active === v;
    return {
      state: r.state,
      ...(r.reason ? { reason: r.reason } : {}),
      viewing: here ? "here" : "elsewhere",
      ...(!here && r.active ? { elsewherePlatform: r.active.platform } : {}),
      ...(r.host ? { host: { id: r.host.id, label: r.host.label } } : {}),
      ...(r.screen ? { screen: { w: r.screen.w, h: r.screen.h } } : {}),
    };
  }

  // ─── manager → 这里（RemoteLiveSink）──────────────────────────────────

  frame(projectId: string, hostId: string, liveId: string, f: { seq: number; w: number; h: number; jpeg: Buffer }): void {
    const r = this.rooms.get(projectId);
    if (!r || r.liveId !== liveId || r.liveHostId !== hostId) return;
    r.frames += 1;
    r.bytes += f.jpeg.length;
    if (r.state !== "live") this.setState(r, "live", null);
    const v = r.active;
    if (!v || v.gone) return;
    if (v.inFlight < PHONEVIEW_WINDOW && v.ws.bufferedAmount <= PHONEVIEW_BUFFERED_MAX) {
      this.sendFrame(v, { jpeg: f.jpeg, w: f.w, h: f.h });
      return;
    }
    if (v.pending) {
      v.pendingDrops += 1;
      v.dropped += 1;
    }
    v.pending = { jpeg: f.jpeg, w: f.w, h: f.h };
  }

  state(projectId: string, hostId: string, liveId: string, s: { state: "starting" | "live" | "ended"; reason: string | null; w: number | null; h: number | null }): void {
    const r = this.rooms.get(projectId);
    if (!r || r.liveId !== liveId || r.liveHostId !== hostId) return;
    if (s.state === "starting") return this.setState(r, "connecting", null);
    if (s.state === "live") {
      if (s.w && s.h) r.screen = { w: s.w, h: s.h };
      return this.setState(r, "live", null);
    }
    // ended：不是这里要停的（这里停的会先清掉 liveId，到不了这里）⇒ helper 自己结束了
    r.liveId = null;
    r.liveHostId = null;
    for (const v of r.viewers) v.pending = null;
    this.logEnded(r, liveId, hostId, s.reason ?? "ended");
    if (!s.reason || s.reason === "stopped") this.setState(r, "ended", null);
    else this.setState(r, "error", s.reason);
    if (r.viewers.size === 0 && !r.stopTimer) this.rooms.delete(r.room);
  }

  hostChanged(projectId: string, hostId: string, why: "online" | "offline" | "dropped"): void {
    const r = this.rooms.get(projectId);
    if (!r) return;
    if (why === "dropped") {
      // 主机被收回 / 删掉：会话没了，告诉观看端没有主机，再全部关掉
      if (r.liveId) this.logEnded(r, r.liveId, r.liveHostId ?? hostId, "host removed");
      r.liveId = null;
      r.liveHostId = null;
      r.host = null;
      this.setState(r, "no_host", null);
      for (const v of [...r.viewers]) this.evict(v, "no_host", "This assistant's connection was removed.", 4404);
      if (r.stopTimer) clearTimeout(r.stopTimer);
      r.stopTimer = null;
      this.rooms.delete(r.room);
      return;
    }
    if (why === "offline") {
      if (r.liveHostId && r.liveHostId !== hostId) return;
      if (r.liveId) this.logEnded(r, r.liveId, hostId, "host offline");
      r.liveId = null;
      r.liveHostId = null;
      for (const v of r.viewers) v.pending = null;
      if (r.state !== "idle_released") this.setState(r, "offline", null);
      return;
    }
    // online：还有人在看、不是空闲停的 ⇒ 重起（旧连接上的会话随旧连接没了）
    if (r.liveId && r.liveHostId === hostId) {
      this.logEnded(r, r.liveId, hostId, "host reconnected");
      r.liveId = null;
      r.liveHostId = null;
      for (const v of r.viewers) v.pending = null;
    }
    if (r.viewers.size > 0 && r.state !== "idle_released") this.startSession(r, "host online");
  }

  // ─── 扫描 ─────────────────────────────────────────────────────────────

  /** 空闲停会话；每条观看端再认一次主人（他离开了 Space / 账号被删 / 票没了 ⇒ 关）。 */
  sweep(): void {
    const now = this.now();
    for (const v of [...this.viewers.values()]) this.stillOwner(v);
    for (const r of [...this.rooms.values()]) {
      if (r.liveId && now - r.lastInputAt >= this.idleMs) {
        this.stopSession(r, "idle");
        this.setState(r, "idle_released", "Stopped after 30 minutes without input.");
      }
    }
  }

  // ─── 发送 ─────────────────────────────────────────────────────────────

  private send(v: Viewer, frame: Record<string, unknown>): void {
    if (v.gone || !v.ready || v.ws.readyState !== WebSocket.OPEN) return;
    try {
      v.ws.send(JSON.stringify(frame));
    } catch {
      /* closing */
    }
  }

  /** 一帧出门：`[u32 BE 头长][头 JSON {t:"frame",w,h,dropped?}][JPEG]`。 */
  private sendFrame(v: Viewer, f: { jpeg: Buffer; w: number; h: number }): void {
    if (v.gone || !v.ready || v.ws.readyState !== WebSocket.OPEN) return;
    const header = Buffer.from(JSON.stringify({ t: "frame", w: f.w, h: f.h, ...(v.pendingDrops > 0 ? { dropped: v.pendingDrops } : {}) }), "utf8");
    v.pendingDrops = 0;
    const len = Buffer.alloc(4);
    len.writeUInt32BE(header.length, 0);
    const out = Buffer.concat([len, header, f.jpeg]);
    v.inFlight += 1;
    v.sent += 1;
    v.bytes += out.length;
    try {
      v.ws.send(out, { binary: true });
    } catch {
      /* closing */
    }
  }

  /** 关停：停全部会话、关全部观看端。 */
  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    for (const r of [...this.rooms.values()]) {
      if (r.stopTimer) clearTimeout(r.stopTimer);
      r.stopTimer = null;
      this.stopSession(r, "shutdown");
    }
    for (const v of [...this.viewers.values()]) {
      try {
        v.ws.close(1001, "shutdown");
      } catch {
        /* closing */
      }
      this.cleanup(v, "shutdown");
    }
    this.rooms.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
