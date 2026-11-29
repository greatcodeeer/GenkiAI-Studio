/**
 * 重连 WS 客户端 — 浏览器与 RN 共用（两端都有全局 WebSocket）。
 * 定长重连阶梯 + 1 分钟总预算（节奏见 `retry-schedule.ts`，含用户拍板的原始要求）；
 * 25s 心跳；断线期间 send 返回 false（调用方负责提示）。
 *
 * **心跳必须收 pong，不能只发 ping（2026-07-28）**：此前心跳是"只发不收"的 ——
 * `send()` 只看 `readyState`，而标签页被系统挂起 / 睡眠唤醒 / 网络切换之后，TCP 早已死掉
 * 但浏览器可能仍报 `OPEN`、`onclose` 迟迟不来。于是 status 停在 open、ready 停在 true，
 * 界面一直显示 "Live"，实际上收不到任何数据 —— 正是用户报的"切回页面显示假 live"。
 * 现在每发一次 ping 就武装一个超时，pong 回来才解除；超时即判定连接是僵尸，主动断开重连。
 *
 * 等 pong 时的两条规则（iOS 的 `StudioConnection.swift` 是同一套）：
 * - 刚打开的连接不探测（`PROBE_FRESH_MS`）。
 * - 收到任何一帧都算活着：pong 的等待从那一帧重新计时（`proofOfLife`）。
 */
import { encodeFrame, decodeFrame, WS_Z_FRAME_DEFLATE, type C2S, type S2C } from "./protocol.js";
import { nextRetryDelay, nowMs } from "./retry-schedule.js";

export type WsStatus = "idle" | "connecting" | "open" | "closed";

export interface StudioSocketOptions {
  /** 完整 ws(s) URL（含 token query） */
  url: () => string;
  onFrame: (frame: S2C) => void;
  onStatus?: (status: WsStatus) => void;
  /**
   * 自动重连的排期变化（2026-07-29）。UI 靠它画倒计时，并知道什么时候该改口说「等你手动点」。
   * - `at` = 下一发的时刻（`nowMs()` 域）；`null` = 此刻没有在排队的自动重连
   * - `exhausted` = 预算用完了，**不会再自动重拨**
   */
  onRetry?: (at: number | null, exhausted: boolean) => void;
  /**
   * 主动探测的在途状态（2026-07-29）。`true` = `probeLiveness()` 的 ping 已发出、还没等到回音；
   * `false` = 收到 pong（连接被证实）或这条连接已经判死。遮罩靠它显示"回前台后正在确认连接"。
   */
  onProbe?: (probing: boolean) => void;
  /** iOS 真机因果时间线：只报告协议事实，不包含 token/消息正文等用户数据。 */
  onDiagnostic?: (event: StudioSocketDiagnostic) => void;
  /**
   * 2026-09-11 · 这条连接**被对端关掉**时的关闭码（closedByUser 的本地关闭不报）。应用层据此分辨
   * relay 的「Space 已删」（`SPACE_GONE_CLOSE_CODE`）与握手被拒（1006）—— 处置里若调了 `close()`，
   * 紧随其后的 closedByUser 分支自然不再重拨。
   */
  onClosed?: (info: { code: number; reason: string }) => void;
}

export interface StudioSocketDiagnostic {
  event: "heartbeat_send" | "appstate_send" | "appstate_ack" | "appstate_unconfirmed";
  at: number;
  connId: string | null;
  sent?: boolean;
  background?: boolean;
  seq?: number;
  attempt?: number;
}

const HEARTBEAT_MS = 25_000;
/** 常规心跳的 pong 等待上限。取得比心跳间隔宽松，避免网络抖动误杀活连接。 */
const PONG_TIMEOUT_MS = 10_000;
/** 页面重新可见时的探测超时：用户正盯着屏幕，宁可早一点转「重连中」也不要挂着假 Live。 */
const PROBE_TIMEOUT_MS = 4_000;
/**
 * 刚打开的连接不探测：打开还不到一个心跳间隔的连接，握手本身就是它活着的证据。
 *
 * 探测的 pong 与服务端正在发的帧排在同一条 socket 上。新连接的第一件事是下发整份快照，
 * 快照 4 秒内传不完时，探测会把这条好连接判死、重拨、再下一遍快照（iOS 现场：打开后 354 ms 探测，4.36 s 断开）。
 * 这段时间里连接真死了也有界：第一次心跳在 25 秒时发出，等 10 秒。
 */
const PROBE_FRESH_MS = HEARTBEAT_MS;
/**
 * T180 · 一次连接尝试允许挂在链路上的上限。
 *
 * **不是心跳预算**（与 `HEARTBEAT_MS` / `PONG_TIMEOUT_MS` 无关，本项负边界明确不动心跳）：
 * 它只回答"这一发握手还算不算在途"。有了它，「同时至多一条在途尝试」才不会在握手永远不回
 * 的链路上把自己锁死 —— 那种链路上 `onclose` 可能几十秒都不来（iOS 的 URLSession 超时），
 * 期间 Retry 若无条件不动作，用户就会对着一个"按了没反应"的按钮。
 * 到点即**真正放弃这一发**（摘回调 + close + 走失败路径排下一发），在途位随之让开。
 */
const CONNECT_TIMEOUT_MS = 15_000;
/** AppState 不是提示语义：没收到 Hub 确认就重送，避免连接/挂起竞态把唯一一帧吃掉。 */
const APPSTATE_ACK_MS = 3_000;
const APPSTATE_MAX_ATTEMPTS = 3;

/** 这个运行环境解不解得了压缩帧（`DecompressionStream` 的 raw DEFLATE）。解得了，WS 地址上才带 `z=deflate`（api.ts `wsUrl`）。 */
export function canInflateFrames(): boolean {
  return typeof DecompressionStream !== "undefined" && typeof Blob !== "undefined" && typeof Response !== "undefined";
}

/**
 * 解一条压缩帧（protocol.ts `WS_Z_*`）：第 0 字节是格式，后面是 JSON 文本的 raw DEFLATE。
 * 格式不认识、解不出来、环境不支持 ⇒ null（调用方按坏帧丢掉）。
 */
export async function inflateFrame(data: unknown): Promise<string | null> {
  try {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || bytes.length < 2 || bytes[0] !== WS_Z_FRAME_DEFLATE || !canInflateFrames()) return null;
    const stream = new Blob([bytes.subarray(1)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(stream).text();
  } catch {
    return null;
  }
}

export class StudioSocket {
  private ws: WebSocket | null = null;
  private status: WsStatus = "idle";
  private attempts = 0;
  private closedByUser = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** T180 · 本发握手的在途看门狗。非 null = 有一发正挂在链路上。 */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  /** 当前 pong 等待的绝对到期时刻（ms）。0 = 没在等。用于「取更早者」的比较，见 armPongWatch。 */
  private pongDeadline = 0;
  /** 当前 pong 等待用的时长（心跳 10 秒或探测 4 秒）：收到别的帧时按它重新计时，见 proofOfLife。 */
  private pongWatchMs = 0;
  /** 当前连接握手完成的时刻（墙上时钟 `Date.now()`，机器睡眠期间也走）。只在 status 是 open 时有意义：每次 onopen 都重写。 */
  private openedAt = 0;
  /** 本轮断线的起点（`nowMs()` 域）。0 = 没在断线。自动重连的 1 分钟预算从这里起算。 */
  private outageAt = 0;
  /** 上一次报给 UI 的排期，仅用于去重（同样的值不重复回调，免得每次排期都惊动 store）。 */
  private retryAt: number | null = null;
  private retryExhausted = false;
  /** `probeLiveness()` 的 ping 已发出、pong 未回。仅主动探测置位，心跳的 ping 不算。 */
  private probing = false;
  /**
   * 客户端**当前**认为自己在前台还是后台（rubric R3）。
   * 记成字段而不是"发一次就完"：重连之后必须**补发**，否则新连接在服务端眼里是前台的，
   * 于是它照样拿 75s 的尺子来量一个正在后台的客户端 —— 误杀原样复发。
   */
  private background = false;
  /** false 也是一份必须发送的事实，不能再与“尚未报告”共用同一个默认值。 */
  private backgroundKnown = false;
  private backgroundSeq = 0;
  private backgroundAttempts = 0;
  private backgroundAckTimer: ReturnType<typeof setTimeout> | null = null;
  private connId: string | null = null;
  /**
   * 压缩帧要异步解。这是「正在解的帧」那条队的队尾：非 null 时后来的帧（文本帧也算）都排在它后面，帧的次序不变。
   * null = 没有帧在解，文本帧当场处理。
   */
  private inbound: Promise<void> | null = null;

  constructor(private opts: StudioSocketOptions) {}

  getStatus(): WsStatus {
    return this.status;
  }

  /**
   * T180 · **此刻真的有一条 upgrade 挂在链路上吗**（bugfind AUDIT `1705c6b7` 的治本位）。
   *
   * 刻意**不用 `status === "connecting"`**：退避定时器等待期间 status 同样是 `"connecting"`，
   * 而那时链路上一条 socket 都没有 —— 拿 status 当判据会把「手动 Retry 跳过退避等待」
   * 一起挡掉，那正是 Retry 按钮存在的理由。判据只认 `readyState === CONNECTING` 这个事实。
   */
  hasInFlightAttempt(): boolean {
    return this.ws !== null && this.ws.readyState === 0 /* CONNECTING */;
  }

  /**
   * 主动探测连接是否还活着（页面重新可见时调用）。
   * `readyState` 说 OPEN 也不算数 —— 僵尸连接的 readyState 就是 OPEN，所以必须发一发真帧
   * 并等 pong。发不出去说明底层已经不 OPEN 了，交给 onclose/重连路径处理。
   */
  /**
   * 声明前台/后台（web 的 visibilitychange、RN 的 AppState 调它）。
   *
   * 服务端拿它当判死的**第二个输入**：声明在后台时沉默预算放宽（仍然有界）。
   * 发不出去也要**记住**状态 —— 连接建立时会补发。
   */
  setBackground(background: boolean): void {
    this.background = background;
    this.backgroundKnown = true;
    this.backgroundSeq += 1;
    this.backgroundAttempts = 0;
    this.clearBackgroundAck();
    this.sendBackground();
  }

  /**
   * 返回这一次做了什么：
   * - `"sent"`：ping 已发出，正在等 pong。
   * - `"fresh"`：连接刚打开，不探测（见 PROBE_FRESH_MS）。没有回音可等，调用方不要盖「正在同步」的遮罩。
   * - `"unsent"`：连接不是 open，或 ping 发不出去。
   */
  probeLiveness(): "sent" | "fresh" | "unsent" {
    if (this.status !== "open") return "unsent";
    // 时钟被往回拨时 age 是负数，照常探测
    const age = Date.now() - this.openedAt;
    if (age >= 0 && age < PROBE_FRESH_MS) return "fresh";
    if (!this.send({ t: "ping" })) return "unsent";
    this.armPongWatch(PROBE_TIMEOUT_MS);
    // 探测在途 → 遮罩进"Syncing"。没发出去的那几个 return 分支不置位，
    // 否则调用方会等一个永远不会来的回音（那正是「漏一帧就锁死界面」的形状）
    this.setProbing(true);
    return "sent";
  }

  /**
   * 显式发起连接 = **新的一轮尝试**，所以阶梯与 1 分钟预算都在这里归零。
   *
   * 手动 Retry 走的是 `connectStudio()`（新建一条 socket，本来就带着崭新的计数），但预算
   * 不该依赖"调用方记得换一条 socket"这种外部约定 —— 谁哪天在既有 socket 上直接 `connect()`，
   * 若预算还留着旧账，就会一进来就判"已停手"，界面卡在死态。
   */
  connect(): void {
    this.closedByUser = false;
    this.attempts = 0;
    this.outageAt = 0;
    this.emitRetry(null, false);
    this.open();
  }

  /**
   * 会话真正可用了（`auth.ok` 到达时由 stores 调用）—— **这才是重连成功的信号**，
   * 而不是 `onopen`。阶梯与 1 分钟预算在这里归零：下次断线又从「几乎立刻」的第一发开始。
   */
  markSessionReady(): void {
    this.attempts = 0;
    this.outageAt = 0;
    this.emitRetry(null, false);
  }

  close(): void {
    this.closedByUser = true;
    this.clearTimers();
    // 排期与探测态随之作废：这条 socket 再也不会重拨、也不会有 pong 回来了
    this.emitRetry(null, false);
    this.setProbing(false);
    this.connId = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* noop */
      }
      this.ws = null;
    }
    this.setStatus("closed");
  }

  send(frame: C2S): boolean {
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return false;
    try {
      this.ws.send(encodeFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 摘掉一条 socket 的全部回调（T136）。**换 socket 与判死都必须走它**：
   * 浏览器会在 `close()` 之后继续投递已排队的事件，而 `open()` 是「关旧的 → 立刻装新的」——
   * 旧 socket 那一发迟到的 `onclose` 曾经把**新连接刚装好的心跳**一并清掉（AUDIT `106cc098`：
   * 守卫只护住 `this.ws = null` 一行、`clearTimers()` 无条件执行），于是新连接一个 ping 都不发、
   * 75s 后被服务端 `heartbeat_kill_after_life` 收割，重连再撞 ⇒ 连环杀。
   * 回调体里的身份守卫是第二道闸；这里是第一道：从源头少产生迟到回调。
   */
  private detach(ws: WebSocket | null): void {
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  }

  /** 摘掉回调 + 尽力关闭：换掉一条 socket 时用它，别把还活着的连接遗弃成孤儿。 */
  private dropSocket(ws: WebSocket | null): void {
    if (!ws) return;
    this.detach(ws);
    try {
      ws.close();
    } catch {
      /* 已经关了/正在关：忽略 */
    }
  }

  private open(): void {
    this.clearTimers();
    // T136 · 旧 socket 从这一刻起与本对象无关：先摘回调、再关掉它，然后才建新的
    //（它的 close 事件即便晚到也不会再打进来）。
    // review#1 F2：只摘回调不关，`connect()` 撞在一条**还活着**的 socket 上时会把它遗弃成
    // 孤儿——两端都以为自己还连着，直到服务端 75s 判死才收走一条本可以立刻还回去的连接。
    // 常规重连路径上 `this.ws` 已被 `onclose` 置 null，这里是空转；活连接上换线才走到实处。
    this.dropSocket(this.ws);
    let url: string;
    try {
      url = this.opts.url();
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.setStatus("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    // 压缩帧是二进制消息：要 ArrayBuffer（缺省是 Blob，读它又多一次异步）
    ws.binaryType = "arraybuffer";
    // 旧连接上还在解的帧与新连接无关（它们解完时身份守卫会丢掉它们）
    this.inbound = null;
    // T180 · 在途看门狗：这一发要么在 CONNECT_TIMEOUT_MS 内落定（**onopen 与 onclose 各自
    // 显式解除**，见下面的 `clearConnectWatch()` 与 `clearTimers()`），要么就地被判为放弃
    // —— 不留"永远在途"的状态，否则在途串行化会把 Retry 锁死。
    // **它只管"握手落没落定"，与心跳无关**：review #1 的 critical 正是栽在这上面 ——
    // 第一版只在注释里写了"onopen 会清"，代码里没有那一句，于是每条**成功**打开的连接
    // 都在 15s 后被这个看门狗杀掉（早于 25s 心跳，web/iOS 全体中招）。
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== ws) return; // 已经不是当前这一发：陈旧定时器不得动当前状态
      this.abandonAttempt(ws);
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      // T136 · 陈旧连接的回调不得动当前状态（与 onmessage:225 同一条纪律）——迟到的 open
      // 会给一条已经不是「当前」的 socket 装上心跳与 appstate，污染现役连接的计时器。
      if (this.ws !== ws) return;
      // **握手落定 = 在途看门狗的使命完成**（review #1 critical）。刻意只解这一个定时器、
      // 不调 `clearTimers()`：那会把 pong 看门狗与 appstate 重送一并清掉，而这条连接
      // 紧接着就要装心跳、补发 appstate —— 清错范围等于给现役连接埋另一个坑。
      this.clearConnectWatch();
      /**
       * **这里刻意不重置阶梯与 1 分钟预算**（review #3 @ `16e590b8` 的 open question 实测坐实）。
       *
       * `onopen` 只说明 TCP + WS 握手过了，**不代表会话可用** —— 服务端完全可能接了就踹
       * （鉴权前关闭、LB 抽风、容量拒绝）。旧实现在这里归零，于是「接受→立刻关闭」的服务端
       * 会让预算每一轮重新开始：实测假时钟跑 5 分钟建立了 **751 条连接**，而
       * 「超过 1 分钟就不再自动重试」**一次都没触发** —— 直接违背需求。
       * 真正的成功信号是 `auth.ok`，由 `markSessionReady()` 归零（stores 那边接线）。
       */
      this.openedAt = Date.now();
      this.setStatus("open");
      // **补发当前前后台状态**：这条是新连接，服务端对它一无所知。不补发的话，
      // 「后台中断线重连」的连接在服务端眼里是前台的，75s 后照样被误杀。
      this.backgroundAttempts = 0;
      if (this.backgroundKnown) this.sendBackground();
      this.heartbeatTimer = setInterval(() => {
        // 发不出去 = 底层已不 OPEN，onclose 会接手；发得出去就必须等到 pong
        const sent = this.send({ t: "ping" });
        this.emitDiagnostic({ event: "heartbeat_send", sent });
        if (sent) this.armPongWatch(PONG_TIMEOUT_MS);
      }, HEARTBEAT_MS);
    };
    ws.onmessage = (ev: MessageEvent) => {
      /**
       * **只认「还是当前这条连接」发来的帧**（review #2 @ `0ef2021d`）。
       * `close()` 不摘 onmessage、浏览器也可能在 close 之后再投递已排队的帧，而
       * `connectStudio()` 是「关旧的 → 立刻装新的」：于是旧 socket 的 late 帧会打在新连接的
       * 状态上。两条都直接制造这次要消灭的「假 Live」：
       *   · late `pong`   → 清掉**新** socket 刚武装的看门狗，僵尸检测窗口重新打开
       *   · late `auth.ok`→ 把 `ready` 打回 true（reviewer 只点了 pong，这条是同族）
       * 一条身份守卫把整族关掉：陈旧连接的任何帧都不该影响当前状态。
       */
      if (this.ws !== ws) return;
      const data: unknown = ev.data;
      // 文本帧，前面也没有帧在解：当场处理（绝大多数帧走这里）
      if (typeof data === "string" && this.inbound === null) {
        this.receive(data);
        return;
      }
      // 压缩帧（二进制消息）到了就证明连接活着，不等它解完
      if (typeof data !== "string") this.proofOfLife();
      const step = async (): Promise<void> => {
        const text = typeof data === "string" ? data : await inflateFrame(data);
        // 解压期间换了连接：这一帧属于旧连接，丢掉
        if (this.ws !== ws) return;
        if (text !== null) this.receive(text);
      };
      const tail = (this.inbound ?? Promise.resolve()).then(step).catch(() => undefined);
      this.inbound = tail;
      void tail.then(() => {
        if (this.inbound === tail) this.inbound = null;
      });
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      /* onclose 会跟着触发，统一走那里 */
    };
    ws.onclose = (ev: { code?: unknown; reason?: unknown } | null | undefined) => {
      /**
       * T136 · **整个回调体**都归当前连接所有 —— 此前守卫只护住下一行的 `this.ws = null`，
       * 而 `clearTimers()` / `scheduleReconnect()` 无条件执行：旧 socket 迟到的 close 于是
       * 掐掉新连接刚装的心跳（连 backgroundAckTimer 一起）并多排一次重连，正是连环杀的成因
       * （AUDIT `106cc098`，真跑 A/B：触发迟到 close ⇒ 新连接 0 ping、多建 2 条连接）。
       * 提前返回让陈旧 close 变成彻底的 no-op；当前连接的清理与重连排期逐字不变。
       */
      if (this.ws !== ws) return;
      // 这条 socket 已经终结：就地摘掉它的回调。**必须在这里摘**——`open()` 那一处只够
      // 覆盖「换掉一条还活着的连接」，而正常重连路径走到 open() 时 `this.ws` 早已被下一行
      // 置 null，那时再 detach 就是空操作（浏览器排队里的重复 close 照样能打进来）。
      this.detach(ws);
      this.ws = null;
      this.clearTimers();
      this.setProbing(false);
      // 2026-09-11 · 对端关闭码上抛（本地 close() 的不报）：relay 以 SPACE_GONE_CLOSE_CODE 收掉被删 Space
      // 的浏览器桥、握手被拒是 1006 —— 应用层据此当场退场或探一发；处置里调了 close() 就走下面的 closed 分支。
      if (!this.closedByUser) {
        this.opts.onClosed?.({ code: typeof ev?.code === "number" ? ev.code : 0, reason: typeof ev?.reason === "string" ? ev.reason : "" });
      }
      if (this.closedByUser) {
        this.setStatus("closed");
      } else {
        this.setStatus("connecting");
        this.scheduleReconnect();
      }
    };
  }

  /** 当前连接的一帧文本（文本消息，或解压后的压缩帧）。调用方已经核对过它属于当前连接。 */
  private receive(raw: string): void {
    const frame = decodeFrame<S2C>(raw);
    // 不是 pong 的任何一帧（解不出来的也算）同样证明连接活着
    if (frame?.t !== "pong") this.proofOfLife();
    if (!frame) return;
    // pong 是**传输层自己的**存活信号，就地消费、不上抛 —— 绕到应用层再回调回来，
    // 就会丢掉「这一发是哪条连接的」这个关键信息（见 onmessage 的身份守卫）。
    if (frame.t === "pong") {
      this.clearPongWatch();
      // 连接被证实 —— 心跳的 pong 同样算数（它一样证明这条连接活着）
      this.setProbing(false);
      return;
    }
    if (frame.t === "auth.ok" && frame.connId) this.connId = frame.connId;
    if (frame.t === "appstate.ack") {
      if (frame.seq === this.backgroundSeq && frame.background === this.background) {
        this.clearBackgroundAck();
        this.emitDiagnostic({ event: "appstate_ack", background: frame.background, seq: frame.seq });
      }
      return;
    }
    this.opts.onFrame(frame);
  }

  /**
   * 武装一次 pong 等待，**按绝对 deadline 取更早者**。
   *
   * 早先这里是 `if (this.pongTimer) return;`（已在等就整个不动），对同为心跳的重复 ping 是对的
   * ——不该被后续 ping 顺延冲淡。但它把可见性探测也一起挡掉了：心跳刚武装 10s、用户下一秒切回
   * 页面，探测的 4s deadline 明明更早却被丢弃，实际仍要等满心跳那 10s ——「可见时用 4s 快判」
   * 就成了空话（review #2 @ `115055c`）。**只比 deadline、不比谁先来**：更早才重排，更晚就留着，
   * 于是既不会被顺延、也不会挡住更严格的探测。
   */
  private armPongWatch(timeoutMs: number): void {
    const deadline = nowMs() + timeoutMs;
    if (this.pongTimer && this.pongDeadline <= deadline) return;
    this.clearPongWatch();
    this.pongDeadline = deadline;
    this.pongWatchMs = timeoutMs;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.pongDeadline = 0;
      this.dropDead();
    }, timeoutMs);
  }

  private clearPongWatch(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    this.pongDeadline = 0;
  }

  /**
   * 等 pong 的时候收到了别的帧：这条连接此刻在收数据，所以它活着。
   * 探测位清掉（遮罩不用再等），pong 的等待从现在按原来的时长重新计时。
   *
   * 重新计时而不是取消：页面被挂起期间到达的帧会在恢复后才交到这里，它们证明不了连接现在还活着。
   * 取消的话，一条死掉的连接要等到下一次心跳（最长 35 秒）才被发现。重新计时的话，最后一帧之后一个时长内仍会判死。
   * 一帧很大、传的时间超过这个时长时，这条规则帮不上：传完之前没有任何事件。靠的是快照变小和「刚打开的连接不探测」。
   */
  private proofOfLife(): void {
    if (!this.pongTimer) return;
    this.setProbing(false);
    const ms = this.pongWatchMs;
    this.clearPongWatch();
    this.armPongWatch(ms);
  }

  /**
   * 判定当前连接是僵尸：readyState 还说 OPEN，但 pong 没回来。
   * **不能只调 ws.close() 了事** —— 僵尸 socket 的 onclose 可能同样迟迟不来（正是它成为僵尸的
   * 原因）。所以这里摘掉 onclose、自己走完状态迁移，close() 只当尽力而为的清理。
   */
  private dropDead(): void {
    const ws = this.ws;
    this.ws = null;
    this.clearTimers();
    // 判死 = 这一发探测的回音永远不会来了，必须清位让遮罩从 Syncing 翻到 Reconnecting
    this.setProbing(false);
    this.dropSocket(ws);
    if (this.closedByUser) {
      this.setStatus("closed");
      return;
    }
    /**
     * **这里同样不归零**。「僵尸不等于服务器连不上，下一发几乎立刻出去」这个意图仍然成立，
     * 但兑现它的是 `markSessionReady()`：真有过可用会话的话，`auth.ok` 那一刻就已经归零，
     * 此处 `attempts`/`outageAt` 本就是 0，僵尸判定后下一发照样是 400ms。
     * 而**没走到 auth.ok 就变僵尸**的连接（接了不应答）不该获得免费的预算重置 ——
     * 否则又是一条绕开「1 分钟停手」的无限重试路径。
     */
    this.setStatus("connecting");
    this.scheduleReconnect();
  }

  /**
   * T180 · **放弃这一发在途握手**（看门狗到点时唯一的出口）——**放弃之后停手，不自动再拨**。
   *
   * 为什么不像 `dropDead()` 那样接着排下一发（review #1 的 major，实测坐实）：
   * `dropSocket()` 能做的只有 `ws.close()`，而**在 CONNECTING 上 close() 根本不拆传输层** ——
   * 本轮真跑实测：连开 3 条被扣住握手的连接、逐条在 CONNECTING 期间 close()，服务端侧
   * `{"total":3,"stillHeld":3,"closedServerSide":0}` —— 一条都没关掉。JS 的 WebSocket 也
   * **拿不到**"传输真的取消了"这个信号（close() 之后没有任何回调告诉你），所以"等取消被观察到
   * 再拨下一发"在这一层不可实现。
   * 于是若在这里自动排下一发，一条卡死的链路上就变成**每 15 秒放出一条服务端仍挂着的幽灵**，
   * 一轮 60s 预算下来 4–5 条 —— 那正是本 item 要消灭的形状，只是慢了一个量级。
   *
   * 停手是这一层能给出的诚实答案，也与既有设计同一条纪律（`scheduleReconnect` 预算耗尽时
   * 同样是 `emitRetry(null, true)` 交给手动）：握手 15 秒都不落定，再自动拨一发大概率还是卡住，
   * 白造幽灵。UI 就此显示「已停止自动重试」，用户点 Retry 才起新的一发 —— 人手节奏，
   * 且那一发同样受在途守卫保护。
   */
  private abandonAttempt(ws: WebSocket): void {
    this.ws = null;
    this.clearTimers();
    this.setProbing(false);
    this.dropSocket(ws);
    if (this.closedByUser) {
      this.setStatus("closed");
      return;
    }
    this.setStatus("connecting");
    // **不 scheduleReconnect()**：见上。停手并如实告诉 UI，等用户手动那一下。
    this.emitRetry(null, true);
  }

  /**
   * 排下一发自动重连（2026-07-29 改：定长阶梯 + 1 分钟总预算，取代原来的指数退避 0.5s→8s∞）。
   *
   * 两处与旧实现的实质差别：
   * ① **抖动去掉了**。退避抖动是防惊群的，而现在倒计时是画在用户脸上的数字 —— 显示 3s
   *    却在 2.1s 重拨，是在拿一个看得见的数字撒谎。私有部署、客户端数量以个位数计，没有惊群可防。
   * ② **不再无限重试**。超过预算就停手并如实告知（`exhausted`），由用户手动点 Retry ——
   *    手动那一下走 `connectStudio()` 新建 socket，预算与阶梯自然从头开始。
   */
  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer) return;
    const now = nowMs();
    if (!this.outageAt) this.outageAt = now;
    const delay = nextRetryDelay(this.attempts, now - this.outageAt);
    if (delay == null) {
      // 预算用完：停手。**必须让 UI 知道**，否则遮罩会挂着"正在自动重试…"永远转圈，
      // 而底下其实什么都没在跑 —— 那才是真正的假死。
      this.emitRetry(null, true);
      return;
    }
    this.attempts += 1;
    this.emitRetry(now + delay, false);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // 倒计时归零 = 这一发已经出去了；先撤排期再 open()，免得 UI 卡在"还剩 0s"
      this.emitRetry(null, false);
      this.open();
    }, delay);
  }

  /**
   * 探测在途状态；同值不重复回调。
   * **判死路径必须清位**：`dropDead()` / `onclose` 之后不会再有 pong，探测态若留着，
   * 遮罩会一直挂在"Syncing"而不是翻成"Reconnecting"——同一个「等一个不会来的回音」的坑。
   */
  private setProbing(v: boolean): void {
    if (this.probing === v) return;
    this.probing = v;
    this.opts.onProbe?.(v);
  }

  /** 排期变化通知 UI；同值不重复回调（`open()`/`clearTimers()` 会反复经过这里）。 */
  private emitRetry(at: number | null, exhausted: boolean): void {
    if (this.retryAt === at && this.retryExhausted === exhausted) return;
    this.retryAt = at;
    this.retryExhausted = exhausted;
    this.opts.onRetry?.(at, exhausted);
  }

  /** T180 · 只解在途看门狗（握手落定时用）。`clearTimers()` 是全清，两者用途不同。 */
  private clearConnectWatch(): void {
    if (!this.connectTimer) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private clearTimers(): void {
    this.clearConnectWatch();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongWatch();
    this.clearBackgroundAck();
  }

  private sendBackground(): void {
    if (!this.backgroundKnown) return;
    this.backgroundAttempts += 1;
    const seq = this.backgroundSeq;
    const sent = this.send({ t: "appstate", background: this.background, seq });
    this.emitDiagnostic({
      event: "appstate_send",
      sent,
      background: this.background,
      seq,
      attempt: this.backgroundAttempts,
    });
    if (!sent) return;
    this.clearBackgroundAck();
    if (this.backgroundAttempts >= APPSTATE_MAX_ATTEMPTS) {
      this.emitDiagnostic({
        event: "appstate_unconfirmed",
        background: this.background,
        seq,
        attempt: this.backgroundAttempts,
      });
      return;
    }
    this.backgroundAckTimer = setTimeout(() => {
      this.backgroundAckTimer = null;
      // 期间若有新状态，旧 seq 的定时器不得重发新/旧混合帧。
      if (seq !== this.backgroundSeq) return;
      this.sendBackground();
    }, APPSTATE_ACK_MS);
  }

  private clearBackgroundAck(): void {
    if (!this.backgroundAckTimer) return;
    clearTimeout(this.backgroundAckTimer);
    this.backgroundAckTimer = null;
  }

  private emitDiagnostic(event: Omit<StudioSocketDiagnostic, "at" | "connId">): void {
    this.opts.onDiagnostic?.({ ...event, at: Date.now(), connId: this.connId });
  }

  private setStatus(s: WsStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }
}
