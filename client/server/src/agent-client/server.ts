/**
 * Studio 侧的接入端监听（PROTOCOL §1 / §3 / §5）。只有接入端拨出，Studio 只听（C11）：
 *   - 本机：`<dataDir>/agent.sock`（0600）—— 母舰与旧形态 Space；连接靠文件权限证明自己是 `local`。
 *   - 远程（3-1）：一个**专用**的 HTTP 监听（`listenRemote`，控制机的槽位端口；Studio 自己的 HTTP 面只绑回环，E9），只认四条路：
 *     `GET /agent/peer?n=<nonce>`（wave 2）—— 对端证明：这个槽位的签名钥匙对「入口实际绑定的地址 + 工作机的 nonce」的签名（`servePeer`）。
 *     不认证（工作机就是要先核它、再送密钥），按对端地址限速 + 一个宽的全局桶（`PEER_PROOF_RATE`，超了 429）；工作机送任何密钥之前、root 装任何包字节之前都先要它；
 *     `GET /agent` 的 WebSocket 升级 —— **接受升级之前**按 `Authorization: Bearer <机器 token>` 查机器表，查不到 ⇒ 401、连接根本建不起来（S2）；
 *     `POST /agent/bootstrap` —— 一次性引导密钥换机器 token（D23）；
 *     `GET /agent/package`（4-2）—— 首次开机取接入端包（package-tar.ts）：`Authorization: Bearer <还没用掉的引导密钥 | 机器 token>`，**不花密钥**
 *     （判据 `packageMachineOf` 一处）；零角色的工作机就靠它拿到包，取完再引导；头带槽位钥匙对包摘要的签名（`x-genkiai-package-signature`）。其余一律 404。
 * 两个入口进来的连接走同一段握手：连接证明了它是哪台机器（`Conn.machine`），hello 报的 `machine.id` 必须等于它；过了才包成 `AgentLinkHost`
 * 按机器 id 登记。同一台机器已有活链路时，新连接只有 hello 更新（`conn` 代次，`connNewer`）才顶掉旧的（旧的以 "replaced" 关），否则 `EBUSY`。
 *
 * 纪律：
 * - 握手前只收 `hello`；别的帧 ⇒ `reject EBADFRAME` 并关。认证失败一律同一句话（401 / EAUTH，不泄露槽位是否存在，S2）；控制面**自己**的故障
 *  （机器表读不了：权限宽了、形状坏了）不是「token 不对」⇒ 503，接入端拿着 token 退避重试、不去引导。
 * - 协议版本不对的 hello 过不了 parseFrame 的形状校验（`v` 是字面量），所以握手前先偷看一眼 `v`，好回 `EVERSION` 而不是让对方干等超时。
 * - `local` 是「与 Studio 同机」的判据（shared `isRemoteMachine`）：远程入口上只有回环对端认领得了它（升级与引导都查），而且只在这个 Space 的
 *   工作机就是 `local` 时 —— 拆分形态下控制机上没有工作机，回环来的也不许自称 `local`（`mayClaim`，判据一处）。
 * - 一台机器的 token 作废（机器表 `revoke` 收回 / 引导换新）⇒ 它拿旧 token 认的连接当场关（构造函数订阅机器表）。
 * - 隔离开关（3-6）：hello 的 `host.isolation` 必须等于 Studio 的（`deps.isolation`，判据 `isolationMismatch` 一处），不符 ⇒ `ECONFIG` 拒 ——
 *   隔离是工作机的事实，Studio 那一半只是假设；两边各按各的身份算过的从前（unit.admin 答 ENOTSUP ⇒ 静默记成 unmanaged）不许再有。
 * - 远程入口有界（`REMOTE_LIMITS`，S18）：总连接数、每个对端地址的并发数、请求头 / 整个请求的期限 —— 同一子网上别的租户开得再多，
 *   吃不光这个进程的 fd；认证之前的正文也有界（`readBody`，超了停读、回 413）。
 * - 日志只记机器 id 与来路，不记 token / 引导密钥（C10）。
 */
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  AGENT_BOOTSTRAP_PATH,
  AGENT_PACKAGE_PATH,
  AGENT_PEER_NONCE_RE,
  AGENT_PEER_PATH,
  AGENT_PROTOCOL_VERSION,
  AGENT_WS_PATH,
  BOOTSTRAP_BODY_MAX_BYTES,
  bootstrapRequestOf,
  type BootstrapRequest,
  CB_RATE_PER_MACHINE,
  connNewer,
  FRAME_MAX_BYTES,
  isRemoteMachine,
  LOCAL_MACHINE_ID,
  type HelloConn,
  type HelloHost,
  type MachineCredential,
  type MachineId,
  type ProcSession,
  STUDIO_ACCEPTS,
} from "@genkiai-studio/shared/agent-protocol";
import { CbRateLimiter, FrameLink, RateBuckets, type Wire } from "@genkiai-studio/shared/agent-link";
import { WebSocketServer } from "ws";
import { agentSignerFor } from "../agent-signing.js";
import { createLogger, type Span } from "../log.js";
import { isLoopbackAddress } from "../loopback.js";
import { seatTokens } from "../seat-token.js";
import { CbDedupe } from "./cb-dedupe.js";
import { AgentLinkHost, worthLogging, type AgentLinkInfo } from "./link-host.js";
import type { MachineRegistry } from "./machine-auth.js";
import { agentPackageTarFor, type AgentPackageTar } from "./package-tar.js";
import { socketWire, wsServerWire } from "./wires.js";

const log = createLogger("agent-server");

const AGENT_SOCKET_NAME = "agent.sock";
/** 握手期限：连上来不说话 / 说一半的连接不许一直占着（S5）。 */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * 远程入口的界（S18：每个 Space 的入口都听在同一台控制机上，一个租户的洪水不许把这个进程的 fd 吃光、让别的 Space 跟着 EMFILE）。
 * 一个 Space 一台工作机：正常时这里只有一条 ws 链路（重连的一瞬两条）+ 偶尔一次引导 POST，数字远大于此就够。
 * - `connections`：总连接数（node `maxConnections`：超了连 `connection` 事件都不发，当场收掉）；
 * - `perPeer`：同一个对端地址的并发数（一台机器扫不满整个入口）；
 * - `headersTimeoutMs` / `requestTimeoutMs`：请求头 / 整个请求的期限（slowloris 到点就断），node 每 `checkIntervalMs` 扫一次；
 *   升级成功的 ws 连接不受这两个期限管（node 只对还在解析 HTTP 的连接计时）。
 */
const REMOTE_LIMITS = { connections: 64, perPeer: 8, headersTimeoutMs: 5_000, requestTimeoutMs: 10_000, checkIntervalMs: 1_000 } as const;
/**
 * wave 2 · `GET /agent/peer` 的令牌桶（证明不认证、每次都要做一次 Ed25519 签名）：**每个对端地址一个**（`perPeer`，判据 `peerOf`）+ 一个宽的全局桶
 *（`global`：只防许多地址一起刷这个进程的 CPU）。安全组让每个租户的工作机都够得着每个槽位端口 —— 从前一个入口只有一个桶，一台机器刷空它，别的
 * 租户的证明全是 429（复审实测：8 个循环约 2 万次/秒，40 个受害者的证明全被拒）。正常用量 = 每轮拨号一次（接入端重连、首次开机与 root-sync 每轮取包前），
 * 远小于每个地址的那一份。两级都放行才一起扣；nonce 形状不对的请求在扣之前就 400（不花任何人的令牌）。
 */
const PEER_PROOF_RATE = { perPeer: { perSecond: 5, burst: 10 }, global: { perSecond: 500, burst: 1000 } } as const;

export interface AgentServerDeps {
  dataDir: string;
  studioVersion: string;

  /** 远程入口的机器表（升级时认 token、引导换身份、token 作废时关它的连接）；没给 ⇒ 远程入口谁都认不过（401）。 */
  machines?: MachineRegistry;
  /** 这个 Space 的工作机（缺省 `local`）：远程入口上 `local` 只在它就是 `local` 时才认领得了（拆分形态下控制机上没有工作机）。 */
  workMachine?: MachineId;
  /** 心跳间隔（ms，缺省 HEARTBEAT_MS；Studio 按 `heartbeatMs(env)` 给）；`false` 只给冒烟。 */
  heartbeat?: number | false;
  /** 3-6 · Studio 的租户 uid 隔离开关（`isolationOn()`）：hello 的 `host.isolation` 必须与它一致（`isolationMismatch`），不符 ⇒ ECONFIG 拒。不给 ⇒ 不核（替身 / 冒烟）。 */
  isolation?: boolean;
  /** 4-2 · `GET /agent/package` 的正文（缺省：本发布树的包，进程内只打一次 —— package-tar.ts `agentPackageTarFor`）；冒烟换一棵别的树。 */
  packageTar?: () => Promise<AgentPackageTar>;
}

export type Via = "unix" | "ws";

interface Conn {
  link: FrameLink;
  via: Via;
  /** 连接本身证明了它是哪台机器：unix = `local`（文件权限），ws = 升级时的机器 token 查出来的；null = 什么都没证明（只会被拒）。 */
  machine: MachineId | null;
  host: AgentLinkHost | null;
  /** T318 · 这条链路的一段（span `agent link`）：握手成功登记时开（`agent link up`），连接关掉时收（`agent link down`）。没握手成功 ⇒ 没有。 */
  linkSpan?: Span;
  deadline: ReturnType<typeof setTimeout>;
}

/**
 * 3-6 · 两端的隔离开关是不是一回事（判据只此一处）。隔离是工作机的事实（接入端 `config.isolation`，hello 报 `host.isolation`），Studio 的
 * `STUDIO_UID_ISOLATION` 只是它对工作机的假设：不符 ⇒ 拒链路 —— 从前 unit.admin 答 ENOTSUP 让 Studio 把单元记成 unmanaged 照常起，两边各按各的
 * 身份算（Studio 按单元预判路径 / 0640 / 审批卡，工作机以接入端自己的身份跑一切）。`host.isolation` 必须报（形状要求，不报的 hello 整帧丢）。回 null = 一致。
 * @internal smoke seam
 */
export function isolationMismatch(reported: boolean, expected: boolean, machine: MachineId): string | null {
  const sw = (b: boolean): string => (b ? "on" : "off");
  if (reported === expected) return null;
  return `uid isolation mismatch: Studio runs with STUDIO_UID_ISOLATION=${sw(expected)} but the agent on ${machine} runs with isolation ${sw(reported)} — set the same switch on both sides (studio.env / agent.env)`;
}

/** 升级请求的 `Authorization: Bearer <token>`；没有 / 不是这个形状 ⇒ null。 */
function bearerOf(req: IncomingMessage): string | null {
  const m = /^Bearer ([^\s]+)$/.exec(req.headers["authorization"] ?? "");
  return m ? m[1]! : null;
}

export class AgentServer {
  readonly links = new Map<MachineId, AgentLinkHost>();
  private readonly conns = new Set<Conn>();
  /**
   * cb 去重表与限速（2-5）按机器留着、跨链路存活（重发落在新链路上；重连不重置限速）；机器数就是已认证的机器数，有界。
   * 限速的会话桶认的活会话 = 会话 token 的活表（本进程铸的 + hello 报着在跑的，seat-token.ts）：与准入闸验 token 时的「还活着」同一份事实。
   */
  private readonly cbDedupes = new Map<MachineId, CbDedupe>();
  private readonly cbRates = new Map<MachineId, CbRateLimiter>();
  private readonly upHandlers = new Set<(host: AgentLinkHost) => void>();
  private readonly downHandlers = new Set<(host: AgentLinkHost, reason: string) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_MAX_BYTES + 64 * 1024 });
  private unixServer: NetServer | null = null;
  private remoteServer: HttpServer | null = null;
  /** 远程入口上拒掉的次数（升级 / 引导 / 取包 401、对端超额、对端证明 429 / 503）：只为日志按 1、2、4… 记。 */
  private readonly refused = { upgrade: 0, bootstrap: 0, package: 0, peer: 0, proof: 0 };
  /** wave 2 · 对端证明的两级桶（`PEER_PROOF_RATE`）：按 `peerOf` 分的与全局的（键 ""）。 */
  private readonly proofPerPeer = new RateBuckets(PEER_PROOF_RATE.perPeer.perSecond, PEER_PROOF_RATE.perPeer.burst);
  private readonly proofGlobal = new RateBuckets(PEER_PROOF_RATE.global.perSecond, PEER_PROOF_RATE.global.burst);
  /** wave 2 · 远程入口**实际**绑定的地址 `<IPv4>:<端口>`（listenRemote 定一次；port 0 ⇒ 系统分配的那个）：对端证明签的就是它。没开远程入口 ⇒ null。 */
  private proofListen: string | null = null;
  /** 远程入口上每个对端地址的并发连接数（`REMOTE_LIMITS.perPeer`）。 */
  private readonly peers = new Map<string, number>();
  readonly socketPath: string;
  /**
   * T318 · 哪条链路的起落是 Studio 自己开机 / 关停的那一下：`agent link up` 是 stage、`agent link down` 是 fold:true 的终局行（都落 debug），
   * 事实在 gateway started / shutdown complete（经 boot.ts 的 AgentPlane 带过去 —— 开机段 / 关停段在 studio.ts，够不着这条链路的段，所以 fold 不带 parent）。
   * 判据在 boot.ts（它知道「这是开机那只」「我在收摊」）；不设 ⇒ 全 info。负边界写在判据里：被顶替的、带着会话回来的、远程机器的不算。
   */
  private ownLink: { up?: (host: AgentLinkHost, replaced: boolean) => boolean; down?: (host: AgentLinkHost, reason: string) => boolean } = {};

  /** T318 · 见 `ownLink`。 */
  setOwnLink(judge: { up?: (host: AgentLinkHost, replaced: boolean) => boolean; down?: (host: AgentLinkHost, reason: string) => boolean }): void {
    this.ownLink = judge;
  }

  constructor(private readonly deps: AgentServerDeps) {
    this.socketPath = join(deps.dataDir, AGENT_SOCKET_NAME);
    // 一台机器的 token 作废了（收回 / 引导换新）⇒ 它拿旧 token 认的连接（含握手中的）当场关：下次连上来得拿新的
    deps.machines?.onTokenInvalidated((machine, why) => {
      for (const conn of [...this.conns]) if (conn.machine === machine) conn.link.close(why);
    });
  }

  // ─── 入口 ─────────────────────────────────────────────────────────────

  /** 起 unix 入口：清掉上次残留的 socket 文件（只清 socket，别的东西占着就抛），以 0600 建。 */
  listen(): Promise<string> {
    return new Promise((resolve, reject) => {
      removeStaleSocket(this.socketPath); // 抛 ⇒ 这个 Promise 拒（执行器里同步抛即 reject）
      const server = createServer((sock) => this.accept(socketWire(sock), "unix", LOCAL_MACHINE_ID));
      this.unixServer = server;
      server.once("error", reject);
      // pipe 的 bind 在 listen() 里同步完成：umask 只在这一拍收紧，建出来就是 0600，没有先宽后紧的窗口
      const prev = process.umask(0o177);
      try {
        server.listen(this.socketPath, () => {
          server.off("error", reject);
          server.on("error", (err) => log.error("agent socket error", { path: this.socketPath, err: err.message }));
          chmodSync(this.socketPath, 0o600);
          log.debug("agent socket listening", { path: this.socketPath }); // T290 · 开机的阶段行（一次性、恒 debug）：路径恒定；bind 失败另有 ERROR
          resolve(this.socketPath);
        });
      } finally {
        process.umask(prev);
      }
    });
  }

  /**
   * 起远程入口（3-1）：`host:port` 上的专用 HTTP 监听（port 0 ⇒ 系统分配，回执里是实际的）。只认文件头那四条路。
   * 远程入口只有这一个：Studio 自己的 HTTP 面不再挂 `/agent`（拆分形态下它只绑回环，工作机够不着）。
   */
  listenRemote(host: string, port: number): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const server = createHttpServer(
        { headersTimeout: REMOTE_LIMITS.headersTimeoutMs, requestTimeout: REMOTE_LIMITS.requestTimeoutMs, connectionsCheckingInterval: REMOTE_LIMITS.checkIntervalMs },
        (req, res) => void this.onHttp(req, res),
      );
      server.maxConnections = REMOTE_LIMITS.connections;
      server.on("connection", (sock: Socket) => this.admitPeer(sock));
      server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => this.onUpgrade(req, socket, head));
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        server.on("error", (err) => log.error("agent listener error", { err: err.message }));
        this.remoteServer = server;
        const addr = server.address() as { address: string; port: number };
        this.proofListen = `${addr.address}:${addr.port}`;
        log.info("agent listener up", { host: addr.address, port: addr.port });
        // 入口一起来就定下签名钥匙（生成与否只由 agent-signing.ts 判）：赶在任何引导密钥被铸出去之前（boot.ts 给自己起的接入端铸的那枚也在这之后）
        try {
          agentSignerFor(this.deps.dataDir);
        } catch (err) {
          log.error("agent signing key unavailable — peer proofs and package fetches answer 503 until it is restored", { err: err instanceof Error ? err.message : String(err) });
        }
        resolve({ host: addr.address, port: addr.port });
      });
    });
  }

  /** 一根管子进来：建链路、进握手。两个入口与冒烟（内存管子）共用。`machine` = 连接本身证明的机器（unix 缺省 `local`）。 */
  accept(wire: Wire, via: Via, machine: MachineId | null = via === "unix" ? LOCAL_MACHINE_ID : null): void {
    const conn = { via, machine, host: null } as Conn;
    const gated: Wire = {
      send: (line) => wire.send(line),
      close: () => wire.close(),
      onClose: (cb) => wire.onClose(cb),
      onLine: (cb) =>
        wire.onLine((line) => {
          if (!conn.host && this.versionMismatch(conn, line)) return;
          cb(line);
        }),
    };
    conn.link = new FrameLink(
      gated,
      {
        request: (t, id, frame) => (conn.host ? conn.host.handleRequest(t, id, frame) : this.onHandshake(conn, t, id, frame)),
        notify: (t, frame) => (conn.host ? conn.host.handleNotify(t, frame) : this.refuse(conn, "", "EBADFRAME", `expected hello, got ${t}`)),
        close: (reason) => this.onConnClosed(conn, reason),
        badFrame: (error) => (conn.host ? conn.host.handleBadFrame(error) : log.warn("agent.bad-frame before hello", { via, error })),
      },
      { side: "s", closedCode: "EUNREACHABLE", heartbeat: this.deps.heartbeat },
    );
    conn.deadline = setTimeout(() => conn.link.close("handshake timeout"), HANDSHAKE_TIMEOUT_MS);
    conn.deadline.unref();
    this.conns.add(conn);
  }

  // ─── 查询与事件 ───────────────────────────────────────────────────────

  get(machineId: MachineId): AgentLinkHost | undefined {
    return this.links.get(machineId);
  }

  /** 这台机器当前连接在 hello 里报的会话清单；没有连接 ⇒ null。 */
  sessionsAnnounced(machineId: MachineId): ProcSession[] | null {
    return this.links.get(machineId)?.info.sessions ?? null;
  }

  onLinkUp(cb: (host: AgentLinkHost) => void): () => void {
    this.upHandlers.add(cb);
    return () => this.upHandlers.delete(cb);
  }

  onLinkDown(cb: (host: AgentLinkHost, reason: string) => void): () => void {
    this.downHandlers.add(cb);
    return () => this.downHandlers.delete(cb);
  }

  /** 收摊：停两个入口、删 socket 文件、关掉所有连接（在途请求以 EUNREACHABLE 拒）。 */
  async close(reason = "studio stopping"): Promise<void> {
    for (const conn of [...this.conns]) conn.link.close(reason);
    this.wss.close();
    const remote = this.remoteServer;
    this.remoteServer = null;
    if (remote) {
      remote.closeAllConnections();
      await new Promise<void>((r) => remote.close(() => r()));
    }
    const server = this.unixServer;
    this.unixServer = null;
    if (server) {
      await new Promise<void>((r) => server.close(() => r()));
      try {
        unlinkSync(this.socketPath);
      } catch {
        /* 已经没了 */
      }
    }
  }

  // ─── 远程入口 ─────────────────────────────────────────────────────────

  /** 远程入口上「同一个对端」的判据（只此一处）：对端地址。并发连接数（`admitPeer`）与对端证明的桶（`servePeer`）都按它分。 */
  private peerOf(sock: Socket): string {
    return sock.remoteAddress ?? "?";
  }

  /** 每个对端地址各计并发连接数：超过 `REMOTE_LIMITS.perPeer` 当场断（总数由 node 的 `maxConnections` 管，在这之前）。 */
  private admitPeer(sock: Socket): void {
    const peer = this.peerOf(sock);
    const open = this.peers.get(peer) ?? 0;
    if (open >= REMOTE_LIMITS.perPeer) {
      const n = ++this.refused.peer;
      if (worthLogging(n)) log.warn("agent listener: too many connections from one peer — dropping", { from: peer, open, count: n });
      sock.destroy();
      return;
    }
    this.peers.set(peer, open + 1);
    sock.once("close", () => {
      const left = (this.peers.get(peer) ?? 1) - 1;
      if (left > 0) this.peers.set(peer, left);
      else this.peers.delete(peer);
    });
  }

  /**
   * `local` 只许回环对端认领（它是「与 Studio 同机」的判据），而且只在这个 Space 的工作机就是 `local` 时 —— 拆分形态下控制机上没有工作机，
   * 回环来的也不许自称 `local`。别的机器 id 不看来路。
   */
  private mayClaim(machine: MachineId, remoteAddress: string | undefined): boolean {
    return isRemoteMachine(machine) || (!isRemoteMachine(this.deps.workMachine ?? LOCAL_MACHINE_ID) && isLoopbackAddress(remoteAddress));
  }

  /** 3-6 review · 引导请求写明了它该是谁（`machine` = 接入端的 GENKIAI_AGENT_MACHINE）而密钥铸给的是别的机器：判据只此一处（`smoke:agent-remote` K7 / M6）。 */
  private keyForOtherMachine(ask: BootstrapRequest, keyMachine: MachineId): boolean {
    return !!ask.machine && ask.machine !== keyMachine;
  }

  /**
   * WebSocket 升级：先认机器 token，认不过 ⇒ 401 + 断（`ws` 一个字节都不碰；文案不区分原因）；机器表读不了 ⇒ 503（控制面自己的故障，
   * 不是 token 不对）；认过 ⇒ 升级、进握手，连接绑定这台机器。
   */
  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      setTimeout(() => socket.destroy(), 1_000).unref();
    };
    if ((req.url ?? "").split("?")[0] !== AGENT_WS_PATH) return refuse(404, "Not Found");
    const token = bearerOf(req);
    let machine: MachineId | null = null;
    if (token) {
      try {
        machine = this.deps.machines?.machineOf(token) ?? null;
      } catch (err) {
        log.error("agent machine table unreadable — refusing the upgrade (503)", { err: err instanceof Error ? err.message : String(err) });
        return refuse(503, "Service Unavailable");
      }
    }
    if (!machine || !this.mayClaim(machine, req.socket.remoteAddress)) {
      const n = ++this.refused.upgrade;
      if (worthLogging(n)) log.warn("agent upgrade refused (401)", { from: req.socket.remoteAddress ?? null, hadToken: !!token, count: n });
      return refuse(401, "Unauthorized");
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(wsServerWire(ws), "ws", machine));
  }

  /**
   * `POST /agent/bootstrap { bootstrapKey, host, machine? }` ⇒ 200 `{ machine:{id, token} }`；密钥不认（错 / 用过 / 过期 / 来路不对）⇒ 401，同一句话；
   * 密钥认得、却属于别的机器（接入端带了它该是谁 `machine`）⇒ 409 `EMACHINE`，密钥不花、谁的 token 都不换、谁的链路都不关（3-6 review：贴错密钥）；
   * 机器表读不了 ⇒ 503；形状不对 ⇒ 400；正文超限 ⇒ 413；`GET /agent/package` ⇒ servePackage；`GET /agent/peer` ⇒ servePeer；别的路 ⇒ 404。
   */
  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? "").split("?")[0];
    if (path === AGENT_PEER_PATH) return this.servePeer(req, reply);
    if (path === AGENT_PACKAGE_PATH) return this.servePackage(req, res, reply);
    if (path !== AGENT_BOOTSTRAP_PATH) return reply(404, { error: "not_found" });
    if (req.method !== "POST") return reply(405, { error: "method_not_allowed" });
    const body = await readBody(req, BOOTSTRAP_BODY_MAX_BYTES);
    if (!body) return reply(413, { error: "too_large" });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      /* 下面按形状不对回 400 */
    }
    const ask = bootstrapRequestOf(parsed);
    if (!ask) return reply(400, { error: "bad_request" });
    let cred: MachineCredential | null = null;
    let otherMachine = false;
    try {
      cred = this.deps.machines?.exchange(ask.bootstrapKey, ask.host, (m) => {
        // `allow` 拒 ⇒ exchange 不花密钥、不换 token：接入端写明了它该是谁而密钥是别的机器的，在这里就停（回执不说密钥是谁的）
        if (this.keyForOtherMachine(ask, m)) {
          otherMachine = true;
          return false;
        }
        return this.mayClaim(m, req.socket.remoteAddress);
      }) ?? null;
    } catch (err) {
      log.error("agent machine table unreadable — refusing the bootstrap (503)", { err: err instanceof Error ? err.message : String(err) });
      return reply(503, { error: "unavailable" });
    }
    if (otherMachine) {
      log.warn("agent bootstrap refused (409): the key belongs to another machine than the agent expects", { from: req.socket.remoteAddress ?? null, expected: ask.machine });
      return reply(409, { error: "EMACHINE" });
    }
    if (!cred) {
      const n = ++this.refused.bootstrap;
      if (worthLogging(n)) log.warn("agent bootstrap refused (401)", { from: req.socket.remoteAddress ?? null, count: n });
      return reply(401, { error: "EAUTH" });
    }
    log.info("agent bootstrapped", { machineId: cred.id, from: req.socket.remoteAddress ?? null, hostname: ask.host.hostname });
    reply(200, { machine: cred });
  }

  /**
   * wave 2 · `GET /agent/peer?n=<nonce>` ⇒ 200 `{ listen, sig }`（PROTOCOL §3「对端证明」）：`listen` = 远程入口实际绑定的地址，`sig` = 这个槽位的签名钥匙
   * 对 shared `agentPeerProofInput(listen, nonce)` 的签名。不认证（证明本身就是给还没把密钥交出来的一方看的）；nonce 不是 64 位小写 hex ⇒ 400（先于限速：
   * 不花令牌）；两级桶（`PEER_PROOF_RATE`）任一级空了 ⇒ 429；钥匙文件读不了 ⇒ 503（两种拒绝同一个计数、按 1、2、4… 记日志）。成功不记日志（每轮拨号一次）；nonce 与签名都不进日志。
   */
  private servePeer(req: IncomingMessage, reply: (status: number, body: Record<string, unknown>) => void): void {
    if (req.method !== "GET") return reply(405, { error: "method_not_allowed" });
    const nonce = new URL(req.url ?? "/", "http://x").searchParams.get("n") ?? "";
    if (!AGENT_PEER_NONCE_RE.test(nonce) || !this.proofListen) return reply(400, { error: "bad_request" });
    const peer = this.peerOf(req.socket);
    const now = Date.now();
    if (!this.proofPerPeer.peek(peer, now) || !this.proofGlobal.peek("", now)) {
      const n = ++this.refused.proof;
      if (worthLogging(n)) log.warn("agent peer proof refused (429): rate limit", { from: peer, count: n });
      return reply(429, { error: "rate_limited" });
    }
    this.proofPerPeer.take(peer, now);
    this.proofGlobal.take("", now);
    let sig: string;
    try {
      sig = agentSignerFor(this.deps.dataDir).signPeer(this.proofListen, nonce);
    } catch (err) {
      // 每轮拨号都会撞到这里（工作机按退避一直试）：与 429 同一个计数、按 1、2、4… 记
      const n = ++this.refused.proof;
      if (worthLogging(n)) log.error("agent signing key unavailable — refusing the peer proof (503)", { err: err instanceof Error ? err.message : String(err), count: n });
      return reply(503, { error: "unavailable" });
    }
    reply(200, { listen: this.proofListen, sig });
  }

  /**
   * `GET /agent/package`（4-2，零角色工作机的首次开机）：`Authorization: Bearer <凭据>` ⇒ 200 `application/gzip`（发布树里的接入端包 + 装 / 跑脚本 +
   * root 助手，package-tar.ts），头带 `x-genkiai-package-sha256` / `x-genkiai-package-version` 与槽位钥匙对那个摘要的签名 `x-genkiai-package-signature`
   *（wave 2：root 解包之前核摘要与签名）。凭据 = 这个槽位的机器表认得的：还没用掉的引导密钥
   *（**不花**：先取包、装好、再 `POST /agent/bootstrap` 换 token —— 这是首次开机的固定顺序）或已登记机器的 token（重装）；来路照 `mayClaim`。
   * 没有 / 不认得 / 用过 / 过期的凭据 ⇒ 401，与升级 / 引导同一句话（S2：不泄露槽位里有没有这台机器）；机器表读不了 ⇒ 503；发布树缺件打不出包 ⇒ 503；
   * GET 之外 ⇒ 405。同一个监听 ⇒ 同一套界（REMOTE_LIMITS）。日志只记机器 id 与来路，不记凭据（C10）。
   */
  private async servePackage(req: IncomingMessage, res: ServerResponse, reply: (status: number, body: Record<string, unknown>) => void): Promise<void> {
    if (req.method !== "GET") return reply(405, { error: "method_not_allowed" });
    const bearer = bearerOf(req);
    let machine: MachineId | null = null;
    if (bearer) {
      try {
        machine = this.packageMachineOf(bearer);
      } catch (err) {
        log.error("agent machine table unreadable — refusing the package fetch (503)", { err: err instanceof Error ? err.message : String(err) });
        return reply(503, { error: "unavailable" });
      }
    }
    if (!machine || !this.mayClaim(machine, req.socket.remoteAddress)) {
      const n = ++this.refused.package;
      if (worthLogging(n)) log.warn("agent package fetch refused (401)", { from: req.socket.remoteAddress ?? null, hadCredential: !!bearer, count: n });
      return reply(401, { error: "EAUTH" });
    }
    let pkg: AgentPackageTar;
    let sig: string;
    try {
      pkg = await (this.deps.packageTar ?? agentPackageTarFor)();
      sig = agentSignerFor(this.deps.dataDir).sign(pkg.sha256);
    } catch (err) {
      log.error("agent package unavailable — refusing the package fetch (503)", { machineId: machine, err: err instanceof Error ? err.message : String(err) });
      return reply(503, { error: "unavailable" });
    }
    log.info("agent package served", { machineId: machine, from: req.socket.remoteAddress ?? null, bytes: pkg.bytes.length, sha256: pkg.sha256.slice(0, 12), version: pkg.version });
    res.writeHead(200, {
      "content-type": "application/gzip",
      "content-length": String(pkg.bytes.length),
      "cache-control": "no-store",
      connection: "close",
      "x-genkiai-package-sha256": pkg.sha256,
      "x-genkiai-package-signature": sig,
      ...(pkg.version ? { "x-genkiai-package-version": pkg.version } : {}),
    });
    res.end(pkg.bytes);
  }

  /** 取包的凭据判据（只此一处）：这个槽位机器表里**还没用掉**的引导密钥（不花），或已登记机器的 token；别的一律不认。 */
  private packageMachineOf(bearer: string): MachineId | null {
    const machines = this.deps.machines;
    return machines ? (machines.bootstrapMachineOf(bearer) ?? machines.machineOf(bearer)) : null;
  }

  // ─── 握手 ─────────────────────────────────────────────────────────────

  private onHandshake(conn: Conn, t: string, id: string, frame: Record<string, unknown>): void {
    if (t === "hello") return this.hello(conn, id, frame);
    this.refuse(conn, id, "EBADFRAME", `expected hello, got ${t}`);
  }

  /**
   * 同步走完（没有 await）：认身份、比代次、登记在同一拍里 —— 同一台机器的两个 hello 不会都以为自己是新的。
   * hello 的机器 id ≠ 连接证明的机器 ⇒ EAUTH（与 token 不对同一句话）；已有活链路且这一条不更新 ⇒ EBUSY。
   */
  private hello(conn: Conn, id: string, frame: Record<string, unknown>): void {
    const machine = frame["machine"] as { id: MachineId };
    const agent = frame["agent"] as { version: string; capabilities: string[]; sha?: string; dirty?: boolean };
    const connGen = frame["conn"] as HelloConn;
    if (conn.machine === null || machine.id !== conn.machine) {
      log.warn("agent hello rejected", { machineId: machine.id, proven: conn.machine, via: conn.via });
      return this.refuse(conn, id, "EAUTH", "authentication failed");
    }
    // conn / host.isolation / roots / agentDir / node 都是形状要求（SHAPES）：缺了的 hello 根本到不了这里
    const host = frame["host"] as HelloHost;
    const misconfigured = this.deps.isolation === undefined ? null : isolationMismatch(host.isolation, this.deps.isolation, machine.id);
    if (misconfigured) {
      log.error("agent hello refused: uid isolation switch mismatch", { machineId: machine.id, via: conn.via, studio: this.deps.isolation, agent: host.isolation, message: misconfigured });
      return this.refuse(conn, id, "ECONFIG", misconfigured);
    }
    const old = this.links.get(machine.id);
    if (old && !old.isClosed && !connNewer(connGen, old.info.conn)) {
      log.warn("agent hello refused: this machine already has a link from a newer connection", { machineId: machine.id, via: conn.via, conn: connGen, current: old.info.conn });
      return this.refuse(conn, id, "EBUSY", `machine ${machine.id} already has a newer link`);
    }
    const info: AgentLinkInfo = {
      machineId: machine.id,
      version: agent.version,
      sha: agent.sha || null,
      dirty: agent.dirty ?? null,
      capabilities: agent.capabilities,
      host,
      sessions: frame["sessions"] as ProcSession[],
      via: conn.via,
      conn: { boot: connGen.boot, seq: connGen.seq },
    };
    const sent = conn.link.reply(id, {
      t: "welcome",
      v: AGENT_PROTOCOL_VERSION,
      studio: { version: this.deps.studioVersion },
      machine: { id: machine.id },
      limits: { frameBytes: FRAME_MAX_BYTES, cbPerSecond: CB_RATE_PER_MACHINE },
      // T285 · 接入端主动推的通知里这个 Studio 收哪些（`machine.stats`）：接入端见到才推，老接入端不读这个键
      accepts: [...STUDIO_ACCEPTS],
    });
    if (!sent) return;
    clearTimeout(conn.deadline);
    let dedupe = this.cbDedupes.get(machine.id);
    if (!dedupe) this.cbDedupes.set(machine.id, (dedupe = new CbDedupe()));
    let rate = this.cbRates.get(machine.id);
    if (!rate) this.cbRates.set(machine.id, (rate = new CbRateLimiter((ch) => seatTokens()?.isLive(machine.id, ch) === true)));
    conn.host = new AgentLinkHost(conn.link, info, dedupe, rate);
    this.register(conn, conn.host);
  }

  /** 握手前偷看 hello 的 `v`：不是本协议版本 ⇒ 回 EVERSION 并关（parseFrame 会把它当坏帧丢掉，对方就只能干等）。 */
  private versionMismatch(conn: Conn, line: string): boolean {
    if (line.length > FRAME_MAX_BYTES || !line.startsWith("{")) return false;
    let f: Record<string, unknown>;
    try {
      f = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!f || f["t"] !== "hello" || typeof f["id"] !== "string" || f["v"] === AGENT_PROTOCOL_VERSION) return false;
    this.refuse(conn, f["id"], "EVERSION", `studio speaks protocol v${AGENT_PROTOCOL_VERSION}, agent sent v${String(f["v"])}`);
    return true;
  }

  /** `reject` 是一条带 `t` 的失败回复；说完就关（unix 管子 end 而不是 destroy，帧先落到对端）。 */
  private refuse(conn: Conn, re: string, code: string, message: string): void {
    conn.link.notify("reject", { re, ok: false, code, message });
    conn.link.close(`rejected: ${code}`);
  }

  // ─── 登记 ─────────────────────────────────────────────────────────────

  /** 登记一条握手成功的链路，开它的段（挂在 conn 上，连接关掉时收）并写 `agent link up`（我方开机那一条 ⇒ stage，其余 ⇒ event）。 */
  private register(conn: Conn, host: AgentLinkHost): void {
    const old = this.links.get(host.machineId);
    this.links.set(host.machineId, host);
    old?.close("replaced");
    // 身份格（machineId / via）是这一段每一行的头两格：up / down 两行的字段与次序不变
    const span = log.span("agent link", { fields: { machineId: host.machineId, via: host.info.via } });
    conn.linkSpan = span;
    span[this.ownLink.up?.(host, !!old) === true ? "stage" : "event"]("agent link up", {
      version: host.version,
      sha: host.info.sha,
      // T309 · 本机接入端的 `starting` 落 debug 之后，dirty（包是不是带着未提交改动打的）只在这一行
      dirty: host.info.dirty,
      sessions: host.info.sessions.length,
      replaced: !!old,
    });
    this.emit(this.upHandlers, host);
  }

  private onConnClosed(conn: Conn, reason: string): void {
    clearTimeout(conn.deadline);
    this.conns.delete(conn);
    const host = conn.host;
    if (!host) return;
    host.handleClose(reason);
    if (this.links.get(host.machineId) === host) this.links.delete(host.machineId);
    // 链路段的终局行：我方收摊那一条 ⇒ fold（落 debug，事实在 shutdown complete.agent）；其余 ⇒ info。
    // 有 host 就有段：握手成功时 register() 同步挂上（在 up 行与任何回调之前）
    conn.linkSpan?.end("agent link down", { reason }, { fold: this.ownLink.down?.(host, reason) === true });
    this.emit(this.downHandlers, host, reason);
  }

  private emit<A extends unknown[]>(handlers: Set<(...args: A) => void>, ...args: A): void {
    for (const h of [...handlers]) {
      try {
        h(...args);
      } catch (err) {
        log.error("agent link listener threw", { err: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}

/**
 * 收请求正文到 `max`：超了就停读（`pause`）、回 null —— 调用方回 413。停读之后不再消费，回执带 `connection: close`，node 把回执写完
 * 才收连接（`for await` 里 `return` 会让迭代器 destroy 掉请求连同 socket，413 根本发不出去）。请求半路断了也回 null（回什么都没人收）。
 */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        req.pause();
        return resolve(null);
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

function removeStaleSocket(path: string): void {
  try {
    if (!lstatSync(path).isSocket()) throw new Error(`${path} exists and is not a socket; refusing to replace it`);
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}
