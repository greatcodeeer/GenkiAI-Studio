/**
 * 一台工作机的一条活链路（Studio 侧，PROTOCOL §5 的 `AgentLink`）：把 FrameLink 包成 Studio 要用的样子 ——
 * 请求 / 通知、把接入端送来的通知按通道 id 分给订阅者、`cb.request` 的处理者，以及威胁模型 §4 的第 3 步。
 *
 * 纪律：
 * - 链路一关，请求当场以 `EUNREACHABLE` 拒，**不排队**（PROTOCOL §5：排队会把「工作机连不上」变成静默卡死）。
 * - 接入端送来的帧 FrameLink 已经过了形状校验（第 1、2 步）；这里再查方向（只收接入端 → Studio 的类型）与
 *   `ch` 前缀（只认本连接的机器 id，S4）。对不上的丢弃并计数，不断连接、不回话（不给伪造者探测面）。
 * - 订阅者（AgentChild / AgentFs 的 watch）抛出也不影响链路：记一行，继续分发。
 * - `cb.request` 按 (机器, key) 去重（cb-dedupe.ts）：重发的请求不会让处理者跑第二遍。
 * - `cb.request` 在去重与处理者之前先过准入闸（`CbGate`，2-1：cb-gate.ts 按席位会话 token 判）：token 属于别的机器 ⇒ 丢弃、计数、
 *   回 `EAUTH`（不转、不进处理者 —— S14）；没有 / 验不过 ⇒ 当场回 401 / 403，同样不转。闸是链路的事，处理者只管转。
 * - 2-5（威胁模型 S5 / B5）：工作机送来的正文先按 `BODY_MAX` 量（cb.request 超了 E2BIG、proc.out 超了丢帧），再过**按机器与按会话的限速**
 *  （`CbRateLimiter`，判据在共享包、接入端的本地端点用同一份：接入端归租户，它那一道改得掉，所以这里再守一遍；超了 `ELIMIT`，接入端给席位 429），
 *   都先于准入闸（验签、查路由表也是开销）。**重放**（去重表里认得的 key、内容相同）免于限速：它只回放 / 挂上同一个结果，放大不了负载 ——
 *   断线攒了一批的席位重连时，挂着的询问卡的补发不许被同批别的请求挤成 ELIMIT（席位收 429、卡却还挂着，再问一次就是第二张卡）。
 *   回执的形状 / 大小由各收件方逐字段验（AgentFs、procStatsOf …），验不过记 `noteBadReply`、回带码的错误。
 */
import { randomBytes } from "node:crypto";
import {
  AGENT_TO_STUDIO,
  CB_BODY_MAX_BYTES,
  CB_RATE_PER_MACHINE,
  CB_RATE_PER_SESSION,
  channelMachine,
  HOST_ROOT_NAMES,
  makeChannelId,
  PROC_OUT_FRAME_MAX_BYTES,
  SEAT_TOKEN_HEADER,
  type ChannelId,
  type HelloConn,
  type HelloHost,
  type HostRoots,
  type MachineId,
  type ProcSession,
} from "@genkiai-studio/shared/agent-protocol";
import { LinkError, type CbRateLimiter, type FrameLink } from "@genkiai-studio/shared/agent-link";
import { createLogger } from "../log.js";
import { PLATFORM_TOKEN_HEADER } from "../platform-caller.js";
import { cbFingerprint, type CbDedupe, type CbResult } from "./cb-dedupe.js";

const log = createLogger("agent-link");

export type NotifyHandler = (t: string, frame: Record<string, unknown>) => void;

export interface CbRequest {
  id: string;
  /** 接入端给这个 HTTP 请求的稳定 key（重发不变）；同一个 key 处理者只会被调一次。 */
  key: string;
  /** 发起请求的会话；只作诊断提示，**不据此授权**（授权只认请求头里的会话 token，S14）。 */
  ch: ChannelId | null;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer | null;
  /** 席位那头先断了（接入端的 `cb.cancel`）时触发：处理者该放下这个请求（长轮询据此撤回询问卡，与从前对端断开同一个信号）。 */
  signal: AbortSignal;
}
export interface CbReply {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer | string | null;
}
export type CbHandler = (req: CbRequest) => Promise<CbReply> | CbReply;

/** 准入闸看得到的那几样（授权只看请求头里的会话 token；`ch` 只是接入端的提示）。 */
export interface CbGateView {
  path: string;
  ch: ChannelId | null;
  headers: Record<string, string>;
}
/**
 * - `pass`：交给去重与处理者；
 * - `reply`：不转，当场回这个 HTTP 响应（没有 token / 验不过 / 平台路由）；
 * - `drop`：不转，计数，回 `EAUTH` 失败帧（token 属于别的机器：这条链路上本不该出现，S14）。
 */
export type CbGateVerdict = { pass: true } | { pass: false; reply: CbReply } | { pass: false; drop: string };
export type CbGate = (req: CbGateView) => CbGateVerdict;

/** 3-6 · 工作机上 CDP 网关的准入请求（`cloak.admit`，PROTOCOL §4.10）：单元 token + 接入端看到的回环对端 uid（提示，null = 没读到）+
 *  席位随请求出示的轮 nonce（`GENKIAI_TURN_KEY`；没出示 / 老接入端 ⇒ null，lv-* 一只都不放）。 */
export interface CloakAdmitRequest {
  token: string;
  peerUid: number | null;
  turnKey: string | null;
}
/** 判定在 Studio（cloak-gateway.ts `CloakGatewayAuthority.admit`）：放行 ⇒ 单元名 + 此刻看得见的 lv-*；拒 ⇒ null（回 EAUTH，文案不区分原因）。 */
export type CloakAdmitHandler = (req: CloakAdmitRequest) => { unit: string; lv: string[]; lvPending?: true } | null;

export interface AgentLinkInfo {
  machineId: MachineId;
  version: string;
  /** 包的打包戳（hello.agent.sha / dirty，形状已由 parseFrame 验过）：老接入端没报 / 构建机上不知道 ⇒ null。Status 页显示。 */
  sha: string | null;
  dirty: boolean | null;
  capabilities: string[];
  host: HelloHost;
  /** hello 里报上来的会话清单（重附从这里开始，E3）。 */
  sessions: ProcSession[];
  /** 从哪个入口进来的（只作诊断：同机与否看机器 id，shared `isRemoteMachine`，不看这个）。 */
  via: "unix" | "ws";
  /** 这条连接在接入端那一侧的代次（hello.conn）：同一台机器的新连接只有更新才顶掉它（AgentServer）。 */
  conn: HelloConn;
}

export interface AgentLinkStats {
  badFrames: number;
  /** `ch` 不是本机器前缀的帧（S4）。 */
  foreignCh: number;
  /** 没有订阅者的通知（会话已收掉 / watch 已关后的尾帧）。 */
  unrouted: number;
  /** 方向不对的帧类型（接入端发来 Studio → 接入端的类型、握手之后再 hello）。 */
  wrongDirection: number;
  /** 没跑处理者就回了的 cb.request（key 处理过 ⇒ 回放；还在处理 ⇒ 挂上同一个结果）。 */
  cbReplayed: number;
  /** key 撞了、请求内容却不同 ⇒ 拒（EBADFRAME）。 */
  cbKeyMismatch: number;
  /** 接入端报席位先断了（`cb.cancel`）且掐掉了一次还在跑的处理。 */
  cbCanceled: number;
  /** 2-1 · 准入闸当场拒的 cb.request（没有 / 验不过席位会话 token、打平台路由）：不转。 */
  cbUnauthenticated: number;
  /** 2-1 · 会话 token 属于别的机器的 cb.request（S14）：丢弃、回 EAUTH。 */
  cbForeignToken: number;
  /** 2-5 · 正文超过 `BODY_MAX` 的帧（cb.request 回 E2BIG、proc.out 丢掉）。 */
  oversized: number;
  /** 2-5 · 超过按机器 / 按会话速率上限的 cb.request（回 ELIMIT，不转）。 */
  cbRateLimited: number;
  /** 2-5 · 形状 / 大小不对的回执（收件方验出来的，`noteBadReply`）。 */
  badReplies: number;
}

/**
 * 5-2 · cb 请求头（PROTOCOL §4.3 `headers:{content-type, x-genkiai-*, authorization}`）：判据只有 shared `cbHeaderAllowed` 一份 —— 帧形状
 *（`cb.request.headers`）按它整帧验过（名字小写且在白名单里、值单行有界、条数有顶；不合 ⇒ parseFrame 丢帧、计 badFrames，与缺 key 的 cb.request 同一待遇），
 * 接入端挑头也按它。白名单外的（`content-length` / `transfer-encoding` / `host` …）因此到不了这里 —— 长度由转发那一跳按正文重算（boot.ts forwardCb），
 * 接入端改得掉的一个 `content-length: 0` 从前能把正文当成第二个请求走私到 `/internal/*` 面。这里只摘平台调用方的 key：它不是席位的东西，工作机送来的
 * 请求带着它也不转（platform-caller.ts）。
 */
export function stripPlatformToken(raw: Readonly<Record<string, string>>): Record<string, string> {
  const { [PLATFORM_TOKEN_HEADER]: _platform, ...rest } = raw;
  return rest;
}

/** fs.event / fs.watch-error 没有 `ch`，按 watch id 分发。 */
export function watchRoute(watch: number): string {
  return `watch:${watch}`;
}

/**
 * 订阅之前先到的 watch 通知留多久 / 多少：接入端自己分配 watch id（回执里给），而回执与首条事件同在助手的一块 stdout 里时，
 * 事件帧先于回执上线 —— Studio 这时还不知道该订哪个 id。短暂留住，订阅时按序补发；有上限（S5）。
 */
const EARLY_TTL_MS = 5_000;
const EARLY_MAX_ROUTES = 64;
const EARLY_MAX_FRAMES = 32;

interface EarlySlot {
  frames: Array<[string, Record<string, unknown>]>;
  timer: ReturnType<typeof setTimeout>;
  draining: boolean;
}

/**
 * 2-5 · 工作机送来的帧里正文（base64 解开后）的上限 —— Studio 侧**只在这里**量（威胁模型 S5；接入端按同一对常量切块 / 截断）：
 * `cb.request` 超了 ⇒ E2BIG 失败帧（席位收 502），不进限速 / 准入 / 处理者；`proc.out` / `tunnel.data`（3-5，S24）超了 ⇒ 丢帧并计数
 *（句柄见到偏移断档 / 隧道流少一段，照常活着 —— 接入端按同一个数切块，超了的只可能是改过的接入端）。
 */
const BODY_MAX: Readonly<Record<string, { field: string; bytes: number }>> = {
  "cb.request": { field: "body", bytes: CB_BODY_MAX_BYTES },
  "proc.out": { field: "data", bytes: PROC_OUT_FRAME_MAX_BYTES },
  "tunnel.data": { field: "data", bytes: PROC_OUT_FRAME_MAX_BYTES },
};

/** base64 串解开后的字节数（不解码；形状已由 parseFrame 验过）。 */
function b64Bytes(s: string): number {
  return Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}

/** 处理者 / 准入闸的回复 → 帧上的形状（正文 base64）。 */
function cbResultOf(reply: CbReply): CbResult {
  const body = reply.body == null ? null : (typeof reply.body === "string" ? Buffer.from(reply.body, "utf8") : reply.body).toString("base64");
  return { status: reply.status, headers: reply.headers ?? {}, body };
}

/** 计数型日志只在 1、2、4、8… 次时各记一行：洪水式的坏帧 / 被拒的连接不把日志也冲垮（S5）。链路与远程入口（server.ts）共用这一份。 */
export function worthLogging(n: number): boolean {
  return (n & (n - 1)) === 0;
}

export class AgentLinkHost {
  readonly stats: AgentLinkStats = { badFrames: 0, foreignCh: 0, unrouted: 0, wrongDirection: 0, cbReplayed: 0, cbKeyMismatch: 0, cbCanceled: 0, cbUnauthenticated: 0, cbForeignToken: 0, oversized: 0, cbRateLimited: 0, badReplies: 0 };
  private readonly routes = new Map<string, Set<NotifyHandler>>();
  private readonly early = new Map<string, EarlySlot>();
  private readonly closeHandlers = new Set<(reason: string) => void>();
  private readonly byeHandlers = new Set<(bye: { why: string; pid: number }) => void>();
  private cbHandler: CbHandler | null = null;
  private cbGate: CbGate | null = null;
  private cloakAdmit: CloakAdmitHandler | null = null;
  private watchSeq = 0;
  private closedWith: string | null = null;
  /** 这条链路 hello 的时刻（`machineState` 的 up.sinceMs）。 */
  readonly since = Date.now();

  /** `dedupe` / `rate` 按机器共享（AgentServer 给同一台机器的每条链路同一份）：重发落在新链路上也认得出，重连也不重置限速。 */
  constructor(
    private readonly link: FrameLink,
    readonly info: AgentLinkInfo,
    private readonly dedupe: CbDedupe,
    private readonly rate: CbRateLimiter,
  ) {}

  get machineId(): MachineId {
    return this.info.machineId;
  }
  get version(): string {
    return this.info.version;
  }
  get isClosed(): boolean {
    return this.closedWith !== null || this.link.isClosed;
  }
  /**
   * 1-8 · 这台机器在 hello 里报的根（种类 → 机器上的绝对目录）：只留认得的种类（新接入端多报的忽略），形状已由 parseFrame 验过。
   * 没报的根 ⇒ `machinePath` 拼不出就当场报错（ENXIO，远程绝不猜）。
   */
  get roots(): HostRoots {
    const raw = this.info.host.roots;
    const out: HostRoots = {};
    for (const name of HOST_ROOT_NAMES) if (Object.hasOwn(raw, name)) out[name] = raw[name];
    return out;
  }
  /**
   * 2-7 · 这台机器上接入端包的根目录与接入端自己的 node（hello.host.agentDir / host.node，形状已由 parseFrame 验过）：席位侧工具的路径
   * 按它拼（machine-path.ts `seatToolPaths`）。
   */
  get agentDir(): string {
    return this.info.host.agentDir;
  }
  get node(): string {
    return this.info.host.node;
  }
  // ─── Studio → 接入端 ──────────────────────────────────────────────────

  request(t: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<Record<string, unknown>> {
    if (this.isClosed) return Promise.reject(this.unreachable());
    return this.link.request(t, payload, timeoutMs);
  }

  notify(t: string, payload: Record<string, unknown> = {}): boolean {
    return !this.isClosed && this.link.notify(t, payload);
  }

  close(reason: string): void {
    this.link.close(reason);
  }

  /** 本连接的新通道 id（`<机器 id>/<96 bit 随机>`）。 */
  newChannelId(): ChannelId {
    return makeChannelId(this.machineId, randomBytes(12).toString("hex"));
  }

  /** 本连接内唯一的 watch id：随 `fs.watch` 送去当建议值；接入端可以自己另分配，以回执里的为准（见 AgentFs.watch）。 */
  newWatchId(): number {
    return ++this.watchSeq;
  }

  // ─── 订阅 ─────────────────────────────────────────────────────────────

  /**
   * 订阅一条路由上的通知：`route` = 通道 id（proc / tunnel）、`watchRoute(n)`（fs）、或没有两者的通知的类型前缀（如 `preview`）。
   * 返回退订函数。
   */
  onNotify(route: string, handler: NotifyHandler): () => void {
    let set = this.routes.get(route);
    if (!set) this.routes.set(route, (set = new Set()));
    set.add(handler);
    const held = this.early.get(route);
    if (held && !held.draining) {
      // 下一个微任务里补发（订阅方此刻多半还在装配自己的状态）；补发完之前新到的同路由帧继续排在后面，顺序不乱
      held.draining = true;
      clearTimeout(held.timer);
      queueMicrotask(() => {
        this.early.delete(route);
        for (const [t, frame] of held.frames) this.dispatch(route, t, frame);
      });
    }
    return () => {
      set.delete(handler);
      if (!set.size && this.routes.get(route) === set) this.routes.delete(route);
    };
  }

  /**
   * 接入端 → Studio 的两种请求各一个处理者（一条链路一个）：`cb.request`（返回值原样变成 `cb.response`；`gate` = 准入闸，先于去重与处理者，见 CbGate）
   * 与 `cloak.admit`（3-6：网关的准入判定，返回值变成 `{unit, lv}` 回执 / EAUTH）。
   */
  onRequest(kind: "cb", handler: CbHandler, gate?: CbGate): void;
  onRequest(kind: "cloak", handler: CloakAdmitHandler): void;
  onRequest(kind: "cb" | "cloak", handler: CbHandler | CloakAdmitHandler, gate?: CbGate): void {
    if (kind === "cloak") {
      this.cloakAdmit = handler as CloakAdmitHandler;
      return;
    }
    this.cbHandler = handler as CbHandler;
    this.cbGate = gate ?? null;
  }

  /**
   * T347 · 接入端收摊前自报的原因（`machine.bye`，形状已由 parseFrame 验过）：记下、告诉订阅者（boot.ts 的接入端面），回一个空回执 ——
   * 接入端等到它才关链路（它等的就是「Studio 已经读到」）。一条链路上多发几次只是覆盖。
   */
  private serveBye(id: string, frame: Record<string, unknown>): void {
    const bye = { why: frame["why"] as string, pid: frame["pid"] as number };
    for (const cb of [...this.byeHandlers]) {
      try {
        cb(bye);
      } catch (err) {
        log.error("agent bye handler threw", { machineId: this.machineId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    this.link.reply(id, {});
  }

  /** T347 · 订阅这条链路上的 `machine.bye`（见 serveBye）；返回退订。 */
  onBye(cb: (bye: { why: string; pid: number }) => void): () => void {
    this.byeHandlers.add(cb);
    return () => this.byeHandlers.delete(cb);
  }

  /** 链路关闭时回调；已经关了 ⇒ 下一个微任务里回调一次。 */
  onClose(cb: (reason: string) => void): () => void {
    if (this.closedWith !== null) {
      const reason = this.closedWith;
      queueMicrotask(() => cb(reason));
      return () => {};
    }
    this.closeHandlers.add(cb);
    return () => this.closeHandlers.delete(cb);
  }

  // ─── 由 AgentServer 从 FrameLink 回调转进来 ───────────────────────────

  handleNotify(t: string, frame: Record<string, unknown>): void {
    // 方向表只有 shared 一份（`AGENT_TO_STUDIO`）：不在表里的是 Studio → 接入端方向的类型，接入端发来就是越界
    if (!AGENT_TO_STUDIO.has(t)) return this.drop("wrongDirection", t);
    if (this.oversized(t, frame)) return;
    // 席位先断了：掐掉按机器去重表里那次还在跑的处理（它可能是在上一条链路上起的）。不认识的 key（已处理完 / 别的机器的）什么也不做
    if (t === "cb.cancel") {
      if (this.dedupe.cancel(frame["key"] as string)) this.stats.cbCanceled++;
      return;
    }
    const route = this.routeOf(t, frame);
    if (route === null) return this.drop("foreignCh", t);
    if (this.early.has(route) || (!this.routes.get(route)?.size && route.startsWith("watch:"))) {
      if (this.hold(route, t, frame)) return;
    }
    if (!this.dispatch(route, t, frame)) {
      this.stats.unrouted++;
      log.debug("agent notify without subscriber", { machineId: this.machineId, t, route });
    }
  }

  handleRequest(t: string, id: string, raw: Record<string, unknown>): void {
    if (t === "cloak.admit") return this.serveCloakAdmit(id, raw);
    if (t === "machine.bye") return this.serveBye(id, raw);
    if (t !== "cb.request") {
      this.drop("wrongDirection", t);
      this.link.fail(id, "EBADFRAME", `studio does not serve ${t}`);
      return;
    }
    // 5-2 · 头的判据在帧形状里已整帧验过（shared cbHeaderAllowed：白名单外的名字、CR / LF / NUL、超长、超条数 ⇒ parseFrame 丢帧计 badFrames）；
    // 这里只摘平台调用方的 key。之后的限速 / 闸 / 去重 / 转发只见这一份
    const frame: Record<string, unknown> = { ...raw, headers: stripPlatformToken(raw["headers"] as Record<string, string>) };
    const ch = frame["ch"];
    if (typeof ch === "string" && channelMachine(ch) !== this.machineId) return this.drop("foreignCh", t);
    if (this.oversized(t, frame)) return void this.link.fail(id, "E2BIG", `cb.request body exceeds ${CB_BODY_MAX_BYTES} bytes`);
    if (!this.dedupe.isReplay(frame["key"] as string, frame) && !this.admitRate(id, t, (frame["headers"] as Record<string, string>)[SEAT_TOKEN_HEADER] ?? null)) return;
    if (!this.admitCb(id, frame)) return;
    void this.serveCb(id, frame);
  }

  /**
   * 3-6 · 网关的准入（`cloak.admit`）：先过与 cb 同一只限速器（没有席位 token ⇒ 按机器桶 + 共用的无会话桶；不另起一只），再交给处理者；
   * 拒 ⇒ `EAUTH`（接入端回席位 401）；没装处理者（Studio 还在启动）⇒ `ENOSYS`（接入端回 503）。形状已由 parseFrame 验过（token 合 CLOAK_TOKEN_RE、peerUid 数字或 null、turnKey 合 CLOAK_TURN_KEY_RE 或缺）。
   */
  private serveCloakAdmit(id: string, frame: Record<string, unknown>): void {
    if (!this.admitRate(id, "cloak.admit", null)) return;
    const handler = this.cloakAdmit;
    if (!handler) return void this.link.fail(id, "ENOSYS", "studio is not admitting cloak connections yet");
    const verdict = handler({ token: frame["token"] as string, peerUid: (frame["peerUid"] as number | null) ?? null, turnKey: typeof frame["turnKey"] === "string" ? frame["turnKey"] : null });
    if (!verdict) return void this.link.fail(id, "EAUTH", "cloak token not accepted");
    this.link.reply(id, verdict);
  }

  /** 2-5 · 回执形状 / 大小不对（收件方逐字段验出来的）：计数、按 1/2/4/8… 记一行。收件方自己回一个带码的错误（EBADFRAME / E2BIG），不让 TypeError 落到调用方手里。 */
  noteBadReply(t: string, why: string): void {
    const n = ++this.stats.badReplies;
    if (worthLogging(n)) log.warn("agent.bad-reply", { machineId: this.machineId, t, why, count: n });
  }

  handleBadFrame(error: string): void {
    const n = ++this.stats.badFrames;
    if (worthLogging(n)) log.warn("agent.bad-frame", { machineId: this.machineId, error, count: n });
  }

  handleClose(reason: string): void {
    if (this.closedWith !== null) return;
    this.closedWith = reason;
    const handlers = [...this.closeHandlers];
    this.closeHandlers.clear();
    for (const h of handlers) {
      try {
        h(reason);
      } catch (err) {
        log.error("agent close handler threw", { machineId: this.machineId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    this.routes.clear();
    for (const slot of this.early.values()) clearTimeout(slot.timer);
    this.early.clear();
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  /** 帧的路由键；`ch` 属于别的机器 ⇒ null。 */
  private routeOf(t: string, frame: Record<string, unknown>): string | null {
    const ch = frame["ch"];
    if (typeof ch === "string") return channelMachine(ch) === this.machineId ? ch : null;
    if (typeof frame["watch"] === "number") return watchRoute(frame["watch"]);
    return t.slice(0, t.indexOf("."));
  }

  /** 交给这条路由上的订阅者；没有订阅者 ⇒ false。 */
  private dispatch(route: string, t: string, frame: Record<string, unknown>): boolean {
    const handlers = this.routes.get(route);
    if (!handlers?.size) return false;
    for (const h of [...handlers]) {
      try {
        h(t, frame);
      } catch (err) {
        log.error("agent notify handler threw", { machineId: this.machineId, t, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return true;
  }

  /** 留住一帧等订阅；满了 ⇒ false（按没人收处理）。 */
  private hold(route: string, t: string, frame: Record<string, unknown>): boolean {
    let slot = this.early.get(route);
    if (!slot) {
      if (this.early.size >= EARLY_MAX_ROUTES) return false;
      const timer = setTimeout(() => this.early.delete(route), EARLY_TTL_MS);
      timer.unref();
      this.early.set(route, (slot = { frames: [], timer, draining: false }));
    }
    if (slot.frames.length >= EARLY_MAX_FRAMES) return false;
    slot.frames.push([t, frame]);
    return true;
  }

  private drop(kind: "foreignCh" | "wrongDirection", t: string): void {
    const n = ++this.stats[kind];
    if (worthLogging(n)) log.warn(`agent frame dropped (${kind})`, { machineId: this.machineId, t, count: n });
  }

  /** 正文超过 BODY_MAX（2-5）⇒ 计数、true（调用方决定回 E2BIG 还是丢）。 */
  private oversized(t: string, frame: Record<string, unknown>): boolean {
    const rule = BODY_MAX[t];
    const v = rule ? frame[rule.field] : null;
    if (!rule || typeof v !== "string" || b64Bytes(v) <= rule.bytes) return false;
    const n = ++this.stats.oversized;
    if (worthLogging(n)) log.warn("agent frame body over its ceiling", { machineId: this.machineId, t, bytes: b64Bytes(v), max: rule.bytes, count: n });
    return true;
  }

  /**
   * 按机器 / 按会话限速（2-5；会话 = `cbSessionOf`，token 原串不当键；`cloak.admit` 没有席位 token ⇒ 共用的无会话桶）：过了 ⇒ true；
   * 超了 ⇒ 已回 ELIMIT 失败帧（接入端给席位 429）并计数，false。
   */
  private admitRate(id: string, t: string, seatToken: string | null): boolean {
    const over = this.rate.admit(seatToken);
    if (over === null) return true;
    const n = ++this.stats.cbRateLimited;
    if (worthLogging(n)) log.warn("agent request refused: rate limit", { machineId: this.machineId, t, scope: over, count: n });
    this.link.fail(id, "ELIMIT", `rate limit exceeded (${over}: ${over === "machine" ? CB_RATE_PER_MACHINE : CB_RATE_PER_SESSION} per second)`);
    return false;
  }

  /** 准入闸（2-1）：过了 ⇒ true；拒了 ⇒ 已经回过话（401/403 响应或 EAUTH 失败帧）并计数，false。 */
  private admitCb(id: string, frame: Record<string, unknown>): boolean {
    const verdict = this.cbGate?.({ path: frame["path"] as string, ch: (frame["ch"] as string | null) ?? null, headers: frame["headers"] as Record<string, string> }) ?? { pass: true as const };
    if (verdict.pass) return true;
    if ("drop" in verdict) {
      const n = ++this.stats.cbForeignToken;
      if (worthLogging(n)) log.warn("cb request dropped: seat token belongs to another machine", { machineId: this.machineId, path: String(frame["path"]).split("?")[0], count: n });
      this.link.fail(id, "EAUTH", verdict.drop);
      return false;
    }
    const n = ++this.stats.cbUnauthenticated;
    if (worthLogging(n)) log.warn("cb request refused at the bridge", { machineId: this.machineId, path: String(frame["path"]).split("?")[0], status: verdict.reply.status, count: n });
    this.sendCb(id, cbResultOf(verdict.reply));
    return false;
  }

  private async serveCb(id: string, frame: Record<string, unknown>): Promise<void> {
    const handler = this.cbHandler;
    if (!handler) {
      // 没接上处理者不算「处理过」：不进去重表，重发时照常处理
      return void this.sendCb(id, { status: 503, headers: { "content-type": "text/plain" }, body: Buffer.from("studio callback handler not ready").toString("base64") });
    }
    const key = frame["key"] as string;
    const out = await this.dedupe.run(key, cbFingerprint(frame), (signal) => this.callCb(handler, id, key, frame, signal));
    if (!out) {
      const n = ++this.stats.cbKeyMismatch;
      if (worthLogging(n)) log.warn("cb key reused for a different request", { machineId: this.machineId, path: frame["path"], count: n });
      this.link.fail(id, "EBADFRAME", "cb key already used for a different request");
      return;
    }
    if (out.replayed) this.stats.cbReplayed++;
    this.sendCb(id, out.result);
  }

  /** 跑处理者；异常收成 500（去重表里记的就是这个结果：处理者可能已经做了一半，重发不再跑第二遍）。 */
  private async callCb(handler: CbHandler, id: string, key: string, frame: Record<string, unknown>, signal: AbortSignal): Promise<CbResult> {
    let reply: CbReply;
    try {
      reply = await handler({
        id,
        key,
        ch: (frame["ch"] as string | null) ?? null,
        method: frame["method"] as string,
        path: frame["path"] as string,
        headers: frame["headers"] as Record<string, string>,
        body: typeof frame["body"] === "string" ? Buffer.from(frame["body"], "base64") : null,
        signal,
      });
    } catch (err) {
      log.error("cb handler threw", { machineId: this.machineId, path: frame["path"], err: err instanceof Error ? err.message : String(err) });
      reply = { status: 500, headers: { "content-type": "text/plain" }, body: "studio callback failed" };
    }
    return cbResultOf(reply);
  }

  private sendCb(id: string, r: CbResult): void {
    this.link.reply(id, { t: "cb.response", status: r.status, headers: r.headers, body: r.body });
  }

  private unreachable(): LinkError {
    return new LinkError("EUNREACHABLE", `agent ${this.machineId} is not connected (${this.closedWith ?? "link closed"})`);
  }
}
