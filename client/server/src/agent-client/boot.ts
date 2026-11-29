/**
 * Studio 的接入端面（1-1）：启动时建 `AgentServer`、听 `<dataDir>/agent.sock`、（本机形态）起本机接入端当子进程，
 * 并给执行缝一个问「此刻该经哪条链路起进程」的口子。
 *
 * 纪律：
 * - `agentLinkFor(ctx)` 只回**此刻**活着的链路，没有就当场 `EUNREACHABLE`，**不排队**（PROTOCOL §5：排队会把「工作机连不上」
 *   变成静默卡死）。接入端没来 / 掉了 ⇒ 租户侧一切失败，Studio 自己照常服务（1-9）。
 * - 本机接入端是**另一个进程**（MODULES §6 ③）：这里只起它的发布产物（local-agent.ts），只经协议说话。
 *   生产主机设 `STUDIO_AGENT_SPAWN=0`，接入端由 pm2 / systemd 托管，Studio 只听。
 * - 席位侧工具回调 Studio 走接入端的 cb 通道（席位的 GENKIAI_INTERNAL_ASK_URL 被接入端钉成它自己的本地端点）：这里把每个
 *   `cb.request` 原样转给 Studio 自己的 `/internal/*` 面（内部 unix socket，关着就回环 TCP）。转之前先过准入闸（2-1，cb-gate.ts）：
 *   请求头里的席位会话 token 验得过、且铸给的就是这条链路的机器 —— 连接认机器、token 认项目，两层都过才转；http.ts 的
 *   `admitInternal` 再按同一把 authority 核一遍归属。
 * - root 审批放行后的执行凭据（2-2）：`deliverRootGrant` 把 `root.grant {ch, nonce, ttlMs}` 送到会话所在机器的接入端。
 * - 「链路抖动」与「工作机失去控制面」（2-3，D24）：一台机器的链路断了，Studio 这头什么也不撤 —— cb 桥的处理者（询问卡的长轮询）
 *   跨链路活着，接入端把席位的请求攒着、重连后以同一个 key 补发（去重表按机器）。只有同一个 D16 窗口（`disconnectWindowMs`，与接入端
 *   同一份读法）内一直没连回来，才报 `onAgentCtrlGone(机器)`：接入端那头同一刻收掉会话（还攒着的回调回 503 ECTRLGONE），这头据此撤卡。
 *   同一个窗口计时器就是「工作机不可用」状态的事实（3-1，`machineState`）：up → reconnecting（断开起、窗口内）→ lost（窗口到点）；
 *   每次转换报 `onLinkState`（3-2：hub 推 `agentLink` 帧给客户端），`onCtrlGone` 只是它的 lost 一支；
 *   连回来即 up。开机时这个 Space 的工作机还没连上来，按「开机那一刻断开」计窗口，但标 `neverConnected`：那是开机的时刻，不是断开的时刻。
 * - 远程形态（3-1）：两项配置 —— `STUDIO_AGENT_LISTEN=<host>:<port>`（远程入口：控制机的槽位端口，AgentServer.listenRemote，在这里读）
 *   与这个 Space 的工作机（`STUDIO_AGENT_MACHINE`，缺省 `local` = 母舰 / 旧形态；5-2 起只由 config.ts loadConfig 读一次，studio.ts 经
 *   `workMachine` 选项交进来 —— 这里不再读环境，没给 ⇒ `local`：进程内工具 / 冒烟）。执行缝取链路、会话对账、形态判据（控制面自己的
 *   路径能不能交给 / 替工作机碰：`workMachineRemote`）都按这台机器，不按连接是 unix 还是 ws。机器表（机器 id ↔ token、引导密钥）在
 *   `<dataDir>/agent-machines.json`（machine-auth.ts）。
 * - 回环远程模式（冒烟）：`STUDIO_AGENT_LISTEN=127.0.0.1:0` 且工作机是 `local` ⇒ Studio 自己起的接入端不走 unix，而是拿一枚本次铸的引导密钥
 *   经 ws 连回环入口（引导 → 机器 token → 升级 → hello），整条远程传输在一台机器上跑，形态仍是同机（机器 id 还是 `local`）。
 */
import { createHash } from "node:crypto";
import { rmdirSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LinkError } from "@genkiai-studio/shared/agent-link";
import { AGENT_WS_PATH, CB_SOCKET_NAME, disconnectWindowMs, heartbeatMs, isPrivateIpv4, isRemoteMachine, LOCAL_MACHINE_ID, SEAT_TOKEN_ENV, SOCKET_PATH_MAX, type ChannelId, type MachineId } from "@genkiai-studio/shared/agent-protocol";
import { agentSignerFor } from "../agent-signing.js";
import { TENANT_IDENTITY_ENV, type TenantCtx } from "../engine/tenant-env.js";
import { createLogger } from "../log.js";
import { isLoopbackAddress } from "../loopback.js";
import { seatTokens } from "../seat-token.js";
import { cbGateFor, internalCbPath } from "./cb-gate.js";
import { settleHandlesOfExitedAgent, type AgentRelinker, type LostSession } from "./child.js";
import type { AgentLinkHost, CbReply, CbRequest, CloakAdmitHandler } from "./link-host.js";
import { spawnLocalAgent, type LocalAgentHandle, type LocalAgentRoots, type LocalAgentStopFacts } from "./local-agent.js";
import { MachineRegistry } from "./machine-auth.js";
import { AgentServer } from "./server.js";

const log = createLogger("agent-plane");

/** 等这个 Space 的工作机的接入端 hello 的缺省时长（`workAgent`；`STUDIO_AGENT_WAIT_MS` 覆盖：冒烟压短 / 慢机拉长）。 */
const AGENT_WAIT_MS = 10_000;
/** 本机接入端意外退出后的重起退避：1 s 起、翻倍、30 s 封顶；链路起来一次就归位。 */
const RESPAWN_MIN_MS = 1_000;
const RESPAWN_MAX_MS = 30_000;
/** T347 · `machine.bye` 按 pid 留最近几只（先退的那一只 + 途中重起的）。 */
const BYES_KEPT = 8;
/** T347 · `shutdown complete.lostSessions.sessions` 最多列几只（`count` 是全数）：终局行要一行读得完。 */
const LOST_LISTED = 32;

/** T347 · 接入端面交给 `shutdown complete` 的事实（见 `AgentPlane.shutdownFacts`）。 */
export interface AgentShutdownFacts {
  agentEarlyExit?: {
    pid: number | null;
    code: number | null;
    signal: NodeJS.Signals | null;
    afterSignalMs: number;
    why: string | null;
    respawnedPid?: number;
    respawnedExit?: { code: number | null; signal: NodeJS.Signals | null; afterSignalMs: number; why: string | null };
  };
  lostSessions?: { count: number; waitedMs: number; sessions: Array<{ projectId: string | null; ch: ChannelId }> };
}
/**
 * 起本机接入端时从 Studio 环境里**拿掉**的键。`proc.spawn` 的 env 是相对接入端环境的**增量**，增量表达不了「删掉」：
 * - `CLAUDECODE`：三处调用方显式去掉它（CLI 见到它会拒绝嵌套启动），接入端环境里留着就会原样回到每个子进程；
 * - `CLAUDE_CODE_OAUTH_TOKEN`：平台环境里残留的那把令牌（运维 export 过 / 上一把）—— CLI 登录显式删它，席位二进制那一支由接入端的席位环境白名单剥掉；
 *   令牌只许经凭据钩子（proc.spawn 的 secrets）进来（W6 review#1 #5），接入端环境里不该有；
 * - 身份键（`TENANT_IDENTITY_ENV`）：切到缺省账号时 Studio 会 `delete process.env.CLAUDE_CONFIG_DIR`，接入端手里那份启动时的快照
 *   却还在。身份键本来就「与宿主等值也照发」，接入端环境里不放，调用方给了就到、没给就没有 —— 与直接 spawn 同义。
 * - `GENKIAI_SEAT_TOKEN`（2-1）：Studio 自己若是在某个席位里起的（开发态），环境里就有一枚别人的会话 token；留在接入端环境里，
 *   每个不铸 token 的子进程都会继承它。token 只许由执行缝按会话铸（seat-token.ts `withSeatToken`）。
 */
const AGENT_BASE_ENV_OMIT: readonly string[] = ["CLAUDECODE", "CLAUDE_CODE_OAUTH_TOKEN", SEAT_TOKEN_ENV, ...TENANT_IDENTITY_ENV];

/**
 * 本机接入端的状态目录：缺省 `<dataDir>/agent`。接入端的回调端点落在 `<目录>/internal.sock`，比 Studio 自己的 internal.sock 深一层 ——
 * dataDir 很深时（冒烟的嵌套临时目录）会超过 sun_path，接入端 bind 不上就起不来、Studio 整个没有租户侧。超长时退到系统临时目录下
 * 一个按 dataDir 取名的短目录（接入端自己建成 0711、socket 0666；别的用户抢先建了同名目录 ⇒ 接入端 chmod 失败起不来，不会被冒领）。
 */
/** @internal smoke seam */
export function localAgentDir(dataDir: string): { dir: string; fallback: boolean } {
  const preferred = join(dataDir, "agent");
  if (join(preferred, CB_SOCKET_NAME).length <= SOCKET_PATH_MAX) return { dir: preferred, fallback: false };
  const tag = createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 12);
  return { dir: join(tmpdir(), `genkiai-agent-${tag}`), fallback: true };
}

export interface AgentPlaneOptions {
  dataDir: string;
  studioVersion: string;
  /** 本机接入端的四个单元根（母舰：与 Studio 的 projectsRoot / staffRoot / sharedRoot / unitsRoot 一致）。 */
  roots: LocalAgentRoots;
  /** 租户 uid 隔离开关（Studio 的 `isolationOn()`）：原样交给本机接入端的 `GENKIAI_AGENT_UID_ISOLATION`，也是 hello 对拍的那一半（3-6：工作机报的
   *  `host.isolation` 必须等于它，AgentServer `isolationMismatch`；同机形态两边本来就是同一个值）。 */
  isolation: boolean;
  /** `ensureSeatTmpRoot` 的结果：从前写在 Studio 自己的 env 上被子进程继承，现在显式交给接入端。 */
  seatTmpRoot?: string;
  /** cb 桥的落点：Studio 自己的 `/internal/*` 面。 */
  internal: { socketPath: string | null; port: number };
  /** 起不起本机接入端；缺省看 `STUDIO_AGENT_SPAWN`（不是 "0" 就起）。工作机不是 `local`（拆分形态）⇒ 一律不起。 */
  spawnLocal?: boolean;
  /** 换接入端入口（冒烟）。 */
  entry?: string;
  /** 远程入口（3-1）；缺省读 `STUDIO_AGENT_LISTEN`。null = 不开。 */
  listen?: AgentListen | null;
  /** 这个 Space 的工作机（3-1）：studio.ts 交 `cfg.workMachine`（config.ts 读一次的那一份）；不给 ⇒ `local`（进程内工具 / 冒烟）。 */
  workMachine?: MachineId;
  /** 3-6 · 工作机上 CDP 网关的准入判定（`cloak.admit`，studio.ts 给 `CloakGatewayAuthority.admit`）：挂在每条链路上；不给 ⇒ 接入端问了回 ENOSYS。 */
  cloakAdmit?: CloakAdmitHandler;
}

/** 远程入口绑在哪（`AgentPlaneOptions.listen` / `AgentPlane.remote` 的形状）。 */
export interface AgentListen {
  host: string;
  port: number;
}

/**
 * `STUDIO_AGENT_LISTEN=<ipv4>:<port>` ⇒ 远程入口；不设 ⇒ null。主机只许控制机的私网 IPv4（RFC1918，shared `isPrivateIpv4` —— 与槽位表同一条判据）
 * 或 127.0.0.1（冒烟 / 回环远程模式）：正向判据，通配（0.0.0.0 / :: / * / `0` / `[::0]`）、公网地址、主机名一律拒 —— 入口绑到别的地址 = 控制机的每个接口都开门
 *（4-1：安全组是第二道，不是唯一一道）。写错 ⇒ 抛（配置错大声失败，不静默不开）。 @internal smoke seam
 */
export function agentListenFromEnv(env: NodeJS.ProcessEnv): AgentListen | null {
  const v = (env["STUDIO_AGENT_LISTEN"] ?? "").trim();
  if (!v) return null;
  const m = /^([^:\s]+):(\d{1,5})$/.exec(v);
  const port = m ? Number(m[2]) : NaN;
  if (!m || !(port >= 0 && port <= 65_535)) throw new Error(`STUDIO_AGENT_LISTEN must be <ipv4>:<port> (e.g. 172.31.86.100:9101 or 127.0.0.1:0), got ${JSON.stringify(v)}`);
  const host = m[1]!;
  if (host !== "127.0.0.1" && !isPrivateIpv4(host)) throw new Error(`STUDIO_AGENT_LISTEN=${v}: the agent listener binds the control machine's private IPv4 (RFC1918) or 127.0.0.1, never ${host}`);
  return { host, port };
}


/**
 * 「工作机不可用」状态（3-1，D16 窗口计时器是它的事实）：`up`（sinceMs = 这条链路 hello 的时刻）/ `reconnecting`（sinceMs = 断开的时刻，
 * 还在窗口内：接入端攒着会话与回调，席位照跑）/ `lost`（sinceMs = 断开的时刻，窗口已过：接入端那头已收掉会话）。
 * `neverConnected`：这个进程起来以后它一次都没连上过 —— 窗口从开机那一刻计，sinceMs 是开机的时刻、不是断开的时刻（界面不许把它当断线时间）。
 */
export interface MachineState {
  state: "up" | "reconnecting" | "lost";
  sinceMs: number;
  neverConnected: boolean;
}

/** 本机接入端的环境：Studio 的整份环境去掉 AGENT_BASE_ENV_OMIT，加上隔离开关与席位临时区根（URL / 目录 / 根由 spawnLocalAgent 覆盖）。 @internal smoke seam */
export function localAgentEnv(base: NodeJS.ProcessEnv, isolation: boolean, seatTmpRoot: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of AGENT_BASE_ENV_OMIT) delete env[key];
  env["GENKIAI_AGENT_UID_ISOLATION"] = isolation ? "on" : "off";
  // 1-3：Studio 起的接入端随 Studio 一起走（同生共死的启动器），它的会话以后没人接得回 ⇒ 退出时整棵树收掉（接入端 proc.ts）
  env["GENKIAI_AGENT_EPHEMERAL"] = "1";
  if (seatTmpRoot) env["STUDIO_SEAT_TMP_ROOT"] = seatTmpRoot;
  return env;
}

function unreachable(message: string): LinkError {
  return new LinkError("EUNREACHABLE", message);
}

/** 逐跳头不跟着搬（长度按实际正文重算）；其余原样。 */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "trailer"]);

function replyHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || HOP_BY_HOP.has(k)) continue;
    out[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

/** `/internal/*` 只有 GET / POST 两种（http.ts 的路由）；方法名原样进请求行，白名单外的一律不转。 */
const CB_METHODS: ReadonlySet<string> = new Set(["GET", "POST"]);

/**
 * T292 · Studio 已进入关停（studio.ts 的 `shutdown` 一开始就记）。关停时内部面先关（`http-server` 那一项）、接入端链路最后才停，
 * 这一段里工作机转来的回调打不到内部面是预期内的 —— 那一行落 INFO、带 `stopping:true`，不进 pm2-err。进程一生只记一次，不复位。
 */
let studioStopping = false;
/**
 * T347 · 同一刻也告诉接入端面（`AgentPlane.noteStudioStopping`）：信号常常同时打到 Studio 与它起的本机接入端（pm2 的 treekill 把
 * 信号发给整棵进程树；系统关机同理），接入端自己先退。面不知道 Studio 在关停时，会把那次退出当成崩溃：重起一只、等会话接回、再对账。
 */
export function noteStudioStopping(at = Date.now()): void {
  studioStopping = true;
  current?.noteStudioStopping(at);
}

/** 工作机送来的请求只许打 `/internal/*`（与内部 socket 面同一条纪律）；其余 404，不进 Studio 的 handler。 @internal smoke seam（smoke:internal-auth D4） */
export function forwardCb(req: CbRequest, target: AgentPlaneOptions["internal"]): Promise<CbReply> {
  const path = internalCbPath(req.path);
  if (path === null) {
    return Promise.resolve({ status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "not_found", message: "the agent callback serves /internal/* only" }) });
  }
  if (!CB_METHODS.has(req.method)) {
    return Promise.resolve({ status: 405, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "method_not_allowed", message: "the agent callback forwards GET / POST only" }) });
  }
  // 席位那头先断了（接入端的 `cb.cancel`）：这一跳也断掉 —— `/internal/*` 的处理者看到的就是对端断开（询问卡撤回、门禁卡撤回），
  // 与从前 MCP 子进程直连 Studio 时同一个信号。回什么都没人收（接入端已放下这个请求），只给去重表记一笔。
  const canceled = (): CbReply => ({ status: 499, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "ECANCELED" }) });
  if (req.signal.aborted) return Promise.resolve(canceled());
  const t0 = Date.now();
  return new Promise((resolve) => {
    const where = target.socketPath ? { socketPath: target.socketPath } : { host: "127.0.0.1", port: target.port };
    // 5-2 · 头已在帧形状处过了白名单（shared cbHeaderAllowed：只有 content-type / authorization / x-genkiai-*），平台 key 头在链路入口摘掉（link-host.ts stripPlatformToken）；
    // 长度只按这一跳真正发出去的正文算 —— 接入端给的 content-length 从不转（从前原样搬，`content-length: 0` 能走私第二个请求）
    const body = req.body ?? Buffer.alloc(0);
    // 不设超时：询问卡就是一个久不回复的长轮询（PROTOCOL §4.3）
    const out = httpRequest({ ...where, method: req.method, path, headers: { ...req.headers, host: "localhost", "content-length": String(body.length) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 502, headers: replyHeaders(res.headers), body: Buffer.concat(chunks) }));
      res.on("error", () => resolve(req.signal.aborted ? canceled() : { status: 502, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "EPIPE" }) }));
    });
    const onAbort = (): void => {
      out.destroy();
      resolve(canceled());
    };
    req.signal.addEventListener("abort", onAbort, { once: true });
    out.on("close", () => req.signal.removeEventListener("abort", onAbort));
    out.on("error", (err) => {
      if (req.signal.aborted) return resolve(canceled());
      // T292 · 哪条通道、什么方法、这一跳挂了多久、是不是 Studio 正在关停 —— 不记正文和请求头（authorization 里是席位令牌）
      log[studioStopping ? "info" : "warn"]("agent callback could not reach the internal surface", { ch: req.ch, method: req.method, path: req.path, ms: Date.now() - t0, stopping: studioStopping, err: err.message });
      resolve({ status: 502, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "EUNREACHABLE" }) });
    });
    out.end(body);
  });
}

export class AgentPlane {
  readonly server: AgentServer;
  private local: LocalAgentHandle | null = null;
  /** 起本机接入端时交给它的那份环境（算 env 增量的基准）；没起 / 外部托管 ⇒ null（退回 Studio 自己的环境）。 */
  private baseEnv: NodeJS.ProcessEnv | null = null;
  /** 状态目录退到了临时目录（见 localAgentDir）：收摊时顺手删掉（空了才删得掉）。 */
  private fallbackDir: string | null = null;
  private stopping = false;
  /** unix 入口 bind 上了（路径超长 / 被占 ⇒ false：接入端连不上来，租户侧一律 EUNREACHABLE，Studio 照常启动）。 */
  private listening = false;
  private respawnMs = RESPAWN_MIN_MS;
  /**
   * 接入端不是这个 Studio 的子进程 —— 外面托管（`STUDIO_AGENT_SPAWN=0`：pm2 / systemd）或干脆在另一台机器上（拆分形态，工作机不是 `local`）：
   * 它活得比 Studio 长，Studio 收摊时不必、也不该收它的会话（`agentOutlivesStudio`）。
   */
  externallyManaged = false;
  private respawnTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 2-3 / 3-1 · 链路断着的机器：断开的时刻 + D16 窗口计时器（连回来就删；到点 ⇒ timer 置 null = `lost`、经 `linkHandlers` 报出去 —— `onCtrlGone` 只听这一支）。
   * 「工作机不可用」状态（`machineState`）只读这一张表 —— 撤卡与界面同一个事实。
   */
  private readonly down = new Map<MachineId, { since: number; timer: ReturnType<typeof setTimeout> | null; neverConnected: boolean }>();
  /** 3-2 · 「工作机不可用」状态每次转换（up / reconnecting / lost）的监听：撤卡（`onCtrlGone` = 只听 lost）与界面提示（hub 的 `agentLink` 帧）同一个事件源。 */
  private readonly linkHandlers = new Set<(machine: MachineId, state: MachineState) => void>();
  /** 这个 Space 的工作机（3-1）：执行缝、会话对账、形态判据都按它。 */
  readonly workMachine: MachineId;
  /** 机器表：远程入口认 token、换引导密钥都问它（machine-auth.ts）。 */
  readonly machines: MachineRegistry;
  /** 远程入口实际绑在哪（port 0 ⇒ 系统分配的）；没开 / 没绑上 ⇒ null。 */
  remote: AgentListen | null = null;
  private readonly startedAt = Date.now();
  /**
   * T318 · 开机那一只本机接入端：spawn 的时刻、它第一条链路的事实（`gateway started.agent` 取走一次）。两行（`local agent spawned` /
   * `agent link up`）因此降 debug —— 只认开机那一只、还没被取走、没被顶替、不带会话的那条链路；取走之后才连上的（gateway started 先打了）照旧 info。
   */
  private bootSpawnedAt: number | null = null;
  private bootLink: { sha: string | null; dirty: boolean | null; linkMs: number } | null = null;
  private bootFactsTaken = false;
  /** T318 · 收摊时本机接入端怎么退的（`shutdown complete.agent`）。 */
  private stopFacts: LocalAgentStopFacts | null = null;
  /** T347 · Studio 收到关停信号的时刻（`noteStudioStopping`）；还没收到 ⇒ null。此后本机接入端自己退出 = 先退，不是崩溃：不重起。 */
  private stoppingAt: number | null = null;
  /**
   * T347 · 本机接入端**自己**退出（不是 `stop()` 发起的）、之后还没有一条本机链路连回来的那一段里，最早退的那一只。关停时它就是
   * 「先退的那一只」（`shutdown complete.agentEarlyExit`）。`respawnedPid` = 信号之前已经排上并起了的那一只重起的 pid（信号之后不再重起）。
   * 重起的那一只没连上来就也退了（pm2 的整树信号同样打到它）⇒ 记在 `respawnedExit`，不顶掉最早的那一只。
   */
  private selfExit: {
    pid: number | null;
    code: number | null;
    signal: NodeJS.Signals | null;
    at: number;
    respawnedPid: number | null;
    respawnedExit: { code: number | null; signal: NodeJS.Signals | null; at: number } | null;
  } | null = null;
  /** T347 · 先退的接入端带走的会话（`shutdown complete.lostSessions`）。 */
  private lostSessions: LostSession[] = [];
  /** T347 · 接入端收摊前自报的原因（`machine.bye`），按它的 pid 记；只留最近几只。 */
  private readonly byes = new Map<number, string>();

  constructor(private readonly opts: AgentPlaneOptions) {
    this.workMachine = opts.workMachine ?? LOCAL_MACHINE_ID;
    this.machines = new MachineRegistry(opts.dataDir);
    this.server = new AgentServer({ dataDir: opts.dataDir, studioVersion: opts.studioVersion, machines: this.machines, workMachine: this.workMachine, heartbeat: heartbeatMs(process.env), isolation: opts.isolation });
    this.server.setOwnLink({
      up: (host, replaced) => !replaced && host.machineId === LOCAL_MACHINE_ID && host.info.sessions.length === 0 && this.bootSpawnedAt !== null && this.bootLink === null && !this.bootFactsTaken,
      down: (host) => this.stopping && host.machineId === LOCAL_MACHINE_ID,
    });
    this.server.onLinkUp((host) => this.onUp(host));
    this.server.onLinkDown((host) => this.onDown(host.machineId));
  }

  /**
   * T318 · `gateway started` 的 `agent` 格：开机那一只的 pid，以及它第一条链路的 sha / dirty / linkMs（spawn 到 link up）。只取一次 ——
   * 取走之后才连上的链路自己出 info 行。没起本机接入端（外部托管 / 拆分形态）⇒ null。
   */
  takeBootFacts(): { pid: number | null; sha: string | null; dirty: boolean | null; linkMs: number | null } | null {
    if (this.bootSpawnedAt === null) return null;
    this.bootFactsTaken = true;
    return { pid: this.local?.pid ?? null, sha: this.bootLink?.sha ?? null, dirty: this.bootLink?.dirty ?? null, linkMs: this.bootLink?.linkMs ?? null };
  }

  /** T318 · `shutdown complete` 的 `agent` 格（stop() 之后才有；本机接入端早已退出 / 没起 ⇒ null）。 */
  lastStopFacts(): LocalAgentStopFacts | null {
    return this.stopFacts;
  }

  /**
   * T347 · Studio 收到关停信号（studio.ts `shutdown` 的第一步，经模块级 `noteStudioStopping`）。从这一刻起：
   *  · 排着的重起撤掉，之后本机接入端自己退出也不再重起；
   *  · 信号之前就自己退了、还没有链路连回来的那一只（重起在排队 / 重起的还没连上）同样算先退：它的会话等不到接回，当场收尾。
   * 与 `stop()` 的 `stopping` 是两件事：`stop()` 排在各席收尾之后（它们要经接入端把取消送到），这一段里接入端仍在服务。
   */
  noteStudioStopping(at: number): void {
    if (this.stoppingAt !== null) return;
    this.stoppingAt = at;
    if (this.respawnTimer) clearTimeout(this.respawnTimer);
    this.respawnTimer = null;
    // 此刻还等着接回的句柄是最早退的那一只留下的（重起的那一只没连上来过，起不了会话）：按它的退法收尾
    if (this.selfExit) this.settleLostSessions(this.selfExit);
  }

  /** T347 · 退掉的这一只带走的会话：句柄当场收尾（child.ts `settleHandlesOfExitedAgent`），清单记下给终局行。 */
  private settleLostSessions(exit: { pid: number | null; code: number | null }): void {
    // 退出码是数字 ⇔ 接入端是自己 exit 的，它的 exit 回调（proc.ts reapOnExit）已把非持久会话整树 SIGKILL；被信号杀的没跑那一步
    this.lostSessions.push(...settleHandlesOfExitedAgent(LOCAL_MACHINE_ID, { pid: exit.pid, reaped: exit.code !== null }));
  }

  /**
   * T347 · `shutdown complete` 的两格（都只在发生时才有）：
   *  · `agentEarlyExit`：本机接入端先于 `stop()` 自己退出 —— pid / code / signal、距关停信号多少 ms（负数 = 信号之前就退了、还没连回来）、
   *    它自报的原因（`machine.bye`；没报 ⇒ null：被 SIGKILL、崩了，或是不发这一帧的老接入端）、信号之前已起的那一只重起的 pid（没有 ⇒ 不带）、
   *    重起的那一只也自己退了时它的 `respawnedExit {code, signal, afterSignalMs, why}`（没有 ⇒ 不带；它被 `stop()` 收掉时在 `agent` 格里）；
   *  · `lostSessions`：因此没能正常收尾的会话 —— 数目、等接回等得最久的一只等了多久、每只的 projectId / ch（最多列 LOST_LISTED 只）。
   */
  shutdownFacts(): AgentShutdownFacts {
    const exit = this.stoppingAt === null ? null : this.selfExit;
    if (!exit) return {};
    const lost = this.lostSessions;
    const stoppingAt = this.stoppingAt!;
    const whyOf = (pid: number | null): string | null => (pid === null ? null : (this.byes.get(pid) ?? null));
    const again = exit.respawnedExit;
    return {
      agentEarlyExit: {
        pid: exit.pid,
        code: exit.code,
        signal: exit.signal,
        afterSignalMs: exit.at - stoppingAt,
        why: whyOf(exit.pid),
        ...(exit.respawnedPid === null ? {} : { respawnedPid: exit.respawnedPid }),
        ...(again ? { respawnedExit: { code: again.code, signal: again.signal, afterSignalMs: again.at - stoppingAt, why: whyOf(exit.respawnedPid) } } : {}),
      },
      ...(lost.length
        ? {
            lostSessions: {
              count: lost.length,
              waitedMs: Math.max(...lost.map((l) => l.waitedMs)),
              sessions: lost.slice(0, LOST_LISTED).map((l) => ({ projectId: l.projectId, ch: l.ch })),
            },
          }
        : {}),
    };
  }

  /** 3-2 · 某台机器的链路状态转换了（`machineState` 的三态；见 MachineState）。返回退订。 */
  onLinkState(cb: (machine: MachineId, state: MachineState) => void): () => void {
    this.linkHandlers.add(cb);
    return () => this.linkHandlers.delete(cb);
  }

  /** 2-3 · 某台机器 D16 窗口内没连回来时回调（见文件头）= 转成 `lost` 那一次。返回退订。 */
  onCtrlGone(cb: (machine: MachineId) => void): () => void {
    return this.onLinkState((machine, state) => {
      if (state.state === "lost") cb(machine);
    });
  }

  private emitLinkState(machine: MachineId): void {
    const state = this.machineState(machine);
    for (const cb of [...this.linkHandlers]) {
      try {
        cb(machine, state);
      } catch (err) {
        log.error("link-state handler threw", { machineId: machine, state: state.state, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** 本机接入端（子进程）的 pid；没起 / 外部托管 ⇒ undefined。只给诊断与冒烟（「这个进程是接入端起的」）。 */
  get localAgentPid(): number | undefined {
    return this.local?.pid;
  }

  /**
   * 听入口（unix 一直开；远程入口按配置）、从这一刻起按「工作机断开」计 D16 窗口（它连上来即撤）；需要时起本机接入端（不等它连上 ——
   * 那是 `workAgent()` 的事）。入口 bind 不上只记 ERROR（1-9 的纪律：接入端面起不来不拖垮 Studio，租户侧一切 EUNREACHABLE）。
   */
  async start(): Promise<void> {
    const listen = this.opts.listen === undefined ? agentListenFromEnv(process.env) : this.opts.listen;
    try {
      await this.server.listen();
      this.listening = true;
    } catch (err) {
      log.error("agent socket could not be bound — tenant processes will fail with EUNREACHABLE", { path: this.server.socketPath, err: err instanceof Error ? err.message : String(err) });
    }
    if (listen) {
      try {
        this.remote = await this.server.listenRemote(listen.host, listen.port);
      } catch (err) {
        log.error("agent listener could not be bound — remote agents cannot connect", { host: listen.host, port: listen.port, err: err instanceof Error ? err.message : String(err) });
      }
    }
    this.markDown(this.workMachine, this.startedAt, true);
    const spawnLocal = !isRemoteMachine(this.workMachine) && (this.opts.spawnLocal ?? (process.env["STUDIO_AGENT_SPAWN"] ?? "").trim() !== "0");
    this.externallyManaged = !spawnLocal;
    if (!spawnLocal) {
      log.info("local agent not spawned: waiting for the work machine's agent to dial in", { workMachine: this.workMachine, socket: this.server.socketPath, listener: this.remote });
      return;
    }
    const url = this.localAgentUrl();
    if (url) this.spawnLocal(url);
  }

  /**
   * Studio 自己起的接入端拨哪：远程入口绑在回环上 ⇒ 回环远程模式（ws + 机器 token，冒烟跑远程传输用）；否则 unix。那个入口没起来 ⇒ null（不起）。
   */
  private localAgentUrl(): string | null {
    if (this.remote && isLoopbackAddress(this.remote.host)) return `ws://${this.remote.host}:${this.remote.port}${AGENT_WS_PATH}`;
    return this.listening ? `unix:${this.server.socketPath}` : null;
  }

  /** 这个 Space 的工作机的链路：已连着就立刻给；否则等它 hello，过了 `timeoutMs` 就 EUNREACHABLE。 */
  workAgent(timeoutMs: number = waitMsFromEnv()): Promise<AgentLinkHost> {
    const now = this.server.get(this.workMachine);
    if (now && !now.isClosed) return Promise.resolve(now);
    if (!this.listening && !this.remote) return Promise.reject(unreachable("no agent entry is bound"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(unreachable(`the agent of work machine ${this.workMachine} did not connect within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      const off = this.server.onLinkUp((host) => {
        if (host.machineId !== this.workMachine) return;
        clearTimeout(timer);
        off();
        resolve(host);
      });
    });
  }

  /** 「工作机不可用」状态（见 MachineState）。没见过、也不是这个 Space 的工作机 ⇒ lost、neverConnected（sinceMs = 这个面起来的时刻）。 */
  machineState(machine: MachineId = this.workMachine): MachineState {
    const host = this.server.get(machine);
    if (host && !host.isClosed) return { state: "up", sinceMs: host.since, neverConnected: false };
    const d = this.down.get(machine);
    if (!d) return { state: "lost", sinceMs: this.startedAt, neverConnected: true };
    return { state: d.timer ? "reconnecting" : "lost", sinceMs: d.since, neverConnected: d.neverConnected };
  }

  /** 算 env 增量的基准：本机接入端起的时候拿到的那份环境（见 tenantEnvDelta）。 */
  envBaseline(): NodeJS.ProcessEnv {
    return this.baseEnv ?? process.env;
  }

  /** 此刻该经哪条链路起这个负载的进程。一个 Space 一台工作机（多机按 ctx 选机器是 §12 的后续）；没有活链路 ⇒ 抛。 */
  linkFor(_ctx: TenantCtx): AgentLinkHost {
    const host = this.server.get(this.workMachine);
    if (!host || host.isClosed) throw unreachable("the agent is not connected");
    return host;
  }

  /** 跨链路接回（AgentChild.resumeAcrossLinks）用：某台机器此刻的链路 + 链路起来的通知，都取自这个面的监听端。 */
  relinker(): AgentRelinker {
    return { current: (machineId) => this.server.get(machineId), onUp: (cb) => this.server.onLinkUp(cb) };
  }

  /**
   * 收摊：先停重起，再停本机接入端（SIGTERM → 宽限 → SIGKILL），最后关入口与链路。
   * T286 · 次序是判据：unix 线路断开不带原因（接入端只看到 `socket closed`），接入端对活过 1 s 的链路断开是立刻重拨的 ——
   * 先关入口、删掉 `agent.sock`，它在 SIGTERM 到达之前就重拨撞上 ENOENT，每次计划重启都在 pm2-err 留一行 `agent link retry` WARN。
   * 先发 SIGTERM，接入端自己 `stop()`（不再重拨）再关链路；这条链路掉线不开 D16 窗口（`onDown` 认 `stopping`）。
   * 已知限制：远程工作机的接入端不收这个 SIGTERM，Studio 重启时它的首次重拨照旧失败、照旧一行 WARN（client/agent/src/agent.ts `run`）。
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.respawnTimer) clearTimeout(this.respawnTimer);
    for (const d of this.down.values()) if (d.timer) clearTimeout(d.timer);
    this.down.clear();
    this.stopFacts = (await this.local?.stop()) ?? null;
    await this.server.close();
    if (this.fallbackDir) {
      try {
        rmdirSync(this.fallbackDir);
      } catch {
        /* 不空 / 已经没了：留给系统临时目录的清理 */
      }
    }
  }

  private onUp(host: AgentLinkHost): void {
    const gone = this.down.get(host.machineId);
    if (gone?.timer) clearTimeout(gone.timer);
    this.down.delete(host.machineId);
    this.emitLinkState(host.machineId);
    // 2-1 · 上一个 Studio 进程铸的会话 token 只认这台机器此刻还在跑的会话（hello 报的；链路每次起来整份换掉）：
    // Studio 重启后接回的引擎席手里那枚照旧有效，已经退出 / 被收掉的会话留下的那枚验不过
    seatTokens()?.carry(host.machineId, host.info.sessions.filter((s) => s.status === "running").map((s) => s.ch));
    // cb 桥：连接认机器、token 认项目，两层都过才转（cb-gate.ts）—— 有了 token 这一层，远程机器（3-1）的链路也挂同一座桥
    host.onRequest("cb", (req) => forwardCb(req, this.opts.internal), cbGateFor(host.machineId, seatTokens));
    // 3-6 · 网关的准入：token 的 HMAC key 与 lv-* 策略只在控制面，接入端每个请求问一次（数据不过链路）
    if (this.opts.cloakAdmit) host.onRequest("cloak", this.opts.cloakAdmit);
    if (host.machineId !== LOCAL_MACHINE_ID) return;
    this.respawnMs = RESPAWN_MIN_MS;
    // T347 · 这只接入端收摊前自报的原因：按 pid 记下，先退时对到 `agentEarlyExit.why`
    host.onBye(({ why, pid }) => {
      this.byes.delete(pid);
      this.byes.set(pid, why);
      for (const old of this.byes.keys()) {
        if (this.byes.size <= BYES_KEPT) break;
        this.byes.delete(old);
      }
    });
    // 上一只自己退了、现在连回来了一只，而 Studio 没在关停：那次退出已经过去，不算之后某次关停的「先退」
    if (this.stoppingAt === null) this.selfExit = null;
    if (this.bootSpawnedAt !== null && this.bootLink === null && !this.bootFactsTaken) {
      this.bootLink = { sha: typeof host.info.sha === "string" ? host.info.sha : null, dirty: typeof host.info.dirty === "boolean" ? host.info.dirty : null, linkMs: Date.now() - this.bootSpawnedAt };
    }
  }

  /**
   * 2-3 · 链路断了：从这一刻起计 D16 窗口（被新链路顶替的不算断；已在计时的不重计 —— 与接入端「从第一次断开算起」同口径）。
   * 到点还没连回来 ⇒ 这台机器的席位失去了控制面：接入端那头同一刻收掉会话（还攒着的回调回 503 ECTRLGONE）。
   */
  private onDown(machine: MachineId): void {
    if (this.stopping || this.server.get(machine) || this.down.has(machine)) return;
    this.markDown(machine, Date.now(), false);
  }

  /** 从 `since` 起计这台机器的 D16 窗口（onDown 与开机共用；开机那一次 `neverConnected`）。到点 ⇒ lost（`onCtrlGone` 听的就是这一次转换）。 */
  private markDown(machine: MachineId, since: number, neverConnected: boolean): void {
    if (this.down.has(machine)) return;
    const windowMs = disconnectWindowMs(process.env);
    const entry: { since: number; timer: ReturnType<typeof setTimeout> | null; neverConnected: boolean } = { since, timer: null, neverConnected };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      log.warn("agent did not reconnect within the disconnect window: its seats lost the control plane", { machineId: machine, windowMs });
      this.emitLinkState(machine);
    }, Math.max(0, since + windowMs - Date.now()));
    entry.timer.unref();
    this.down.set(machine, entry);
    this.emitLinkState(machine);
  }

  private spawnLocal(url: string): void {
    const env = localAgentEnv(process.env, this.opts.isolation, this.opts.seatTmpRoot);
    this.baseEnv = env;
    const agentDir = localAgentDir(this.opts.dataDir);
    if (agentDir.fallback) log.warn("dataDir too deep for the agent's callback socket; its state dir moves to a short temp dir", { dataDir: this.opts.dataDir, agentDir: agentDir.dir });
    this.fallbackDir = agentDir.fallback ? agentDir.dir : null;
    // 回环远程模式：每次起都给一枚本次铸的引导密钥（接入端已有 machine.json 就不用它；token 被收回 / 机器表被重建时拿它重新引导）
    // 与这个槽位的签名公钥（wave 2：接入端送任何密钥之前先核对端证明 —— 与 user-data 钉给工作机的是同一枚）。
    // 次序是判据：先取签名钥匙（第一次会生成并落盘），再铸引导密钥 —— 生成失败就抛在机器表被写之前，不会留下「有机器表、没钥匙」锁住数据目录
    const remote = url.startsWith("ws:") ? { signingKey: agentSignerFor(this.opts.dataDir).publicKey, bootstrapKey: this.machines.issueBootstrapKey(LOCAL_MACHINE_ID) } : {};
    const bootSpawn = this.bootSpawnedAt === null; // T318 · 开机那一只（崩溃后重起的不是）
    if (bootSpawn) this.bootSpawnedAt = Date.now();
    const handle = spawnLocalAgent({
      url,
      agentDir: agentDir.dir,
      dataDir: this.opts.dataDir,
      env,
      roots: this.opts.roots,
      ...remote,
      ...(this.opts.entry ? { entry: this.opts.entry } : {}),
      bootSpawn,
    });
    this.local = handle;
    void handle.exited.then(({ code, signal }) => {
      if (this.stopping || this.local !== handle) return;
      const pid = handle.pid ?? null;
      const at = Date.now();
      // 这一只是上一只先退之后重起的、还没连上来就也退了 ⇒ 记在那一次名下（`respawnedExit`），不顶掉它：pm2 的整树信号同样打到重起的这一只，
      // 顶掉的话终局行上先退的那一只（它的 pid 与死法）就没了。两个退出与关停信号谁先被处理都是这一条
      const root = this.selfExit;
      const chained = root !== null && root.respawnedPid !== null && root.respawnedPid === pid;
      if (chained) root.respawnedExit = { code, signal, at };
      const exit = chained ? root : (this.selfExit = { pid, code, signal, at, respawnedPid: null, respawnedExit: null });
      // T347 · Studio 已在关停：这是「接入端先退」（信号同时打到了它），不是崩溃 —— 不重起（垂死的进程起一只新的只会再对一次账、再停一次），
      // 它的会话当场收尾。事实由 `shutdown complete` 的 agentEarlyExit / lostSessions 带出，这里不另写 WARN（`local agent exited` 那一行照旧 INFO）
      if (this.stoppingAt !== null) return this.settleLostSessions({ pid, code });
      // 接入端崩了 / 被外人杀了：租户侧此刻起全部 EUNREACHABLE；退避后再起一个（旧的已经退出，不会两个同时自称 local）
      log.warn("local agent exited unexpectedly; respawning", { code, signal, inMs: this.respawnMs });
      this.respawnTimer = setTimeout(() => {
        this.respawnTimer = null;
        if (this.stopping || this.stoppingAt !== null) return;
        this.spawnLocal(url);
        if (this.selfExit === exit) {
          exit.respawnedPid = this.local?.pid ?? null;
          exit.respawnedExit = null;
        }
      }, this.respawnMs);
      this.respawnTimer.unref();
      this.respawnMs = Math.min(this.respawnMs * 2, RESPAWN_MAX_MS);
    });
  }
}

function waitMsFromEnv(): number {
  const v = Number(process.env["STUDIO_AGENT_WAIT_MS"]);
  return Number.isFinite(v) && v > 0 ? v : AGENT_WAIT_MS;
}

// ─── 进程级的那一个（执行缝经这里取链路） ─────────────────────────────────────

let current: AgentPlane | null = null;
/** 刚停下的那一个面（`stopAgentPlane` 留着，`agentShutdownFacts` 读）；起了新的面就放掉。 */
let retired: AgentPlane | null = null;

/** 建面、听入口、（按需）起本机接入端。一个进程一个；Studio 启动时调，进程内冒烟 / 工具也用它。 */
export async function startAgentPlane(opts: AgentPlaneOptions): Promise<AgentPlane> {
  if (current) throw new Error("agent plane already started in this process");
  const plane = new AgentPlane(opts);
  current = plane;
  retired = null;
  try {
    await plane.start();
  } catch (err) {
    current = null;
    throw err;
  }
  return plane;
}

/**
 * 这个进程起没起接入端面（2-7）：没起 = 进程内工具 / 只渲染不起进程的冒烟 —— 席位侧工具的路径只能按 Studio 自己的布局给
 *（engine/seat-files.ts `seatToolPathsFor`，与 units/fs.ts 没装根时 machinePathFor 原样交同一口径）；起了就必须按链路报的拼。
 */
export function agentPlaneStarted(): boolean {
  return current !== null;
}

/** 这个 Space 的工作机的链路（见 AgentPlane.workAgent：等它 hello）；这个进程没起接入端面 ⇒ EUNREACHABLE。 */
export function workAgent(timeoutMs?: number): Promise<AgentLinkHost> {
  if (!current) return Promise.reject(unreachable("no agent plane in this process"));
  return current.workAgent(timeoutMs);
}

/** 3-1 · 这个 Space 的工作机（config.ts 读一次、经 startAgentPlane 交进来的那一份）；没起接入端面（进程内工具）⇒ `local`。 */
export function workMachine(): MachineId {
  return current?.workMachine ?? LOCAL_MACHINE_ID;
}

/**
 * 3-1 · 这个 Space 的工作机是不是另一台机器（拆分形态）—— 「控制面自己的路径能不能交给 / 替工作机碰」（威胁模型 S1：units/fs.ts 的
 * controlPlaneFs / machinePathFor、library/seed.ts 的同机判断）按**配置**判，不按此刻有没有链路、也不按链路是 unix 还是 ws：机器 id 是
 * `local` ⟺ 同机（shared `isRemoteMachine`）。没起接入端面（进程内工具）⇒ 同机。
 */
export function workMachineRemote(): boolean {
  return isRemoteMachine(workMachine());
}

/** 3-1 · 「工作机不可用」状态（见 MachineState）；缺省问这个 Space 的工作机。没起接入端面 ⇒ lost（sinceMs 0）。 */
export function machineState(machine?: MachineId): MachineState {
  return current?.machineState(machine) ?? { state: "lost", sinceMs: 0, neverConnected: true };
}

/** 执行缝的唯一取链路口：此刻的链路，或当场 EUNREACHABLE（不排队）。 */
export function agentLinkFor(ctx: TenantCtx): AgentLinkHost {
  if (!current) throw unreachable("no agent plane in this process (Studio starts one at boot; in-process tools call startAgentPlane)");
  return current.linkFor(ctx);
}

/**
 * 2-5 · 「工作机连不上」：这个进程起了接入端面，而这个负载的机器此刻没有活链路（就是 agentLinkFor 会抛 EUNREACHABLE 的那一刻）。
 * 定时任务到点先问它（连不上 ⇒ 顺延，不起轮、不记失败）。没起接入端面（进程内工具 / 只渲染的冒烟）⇒ false：那里本来就不经接入端。
 */
export function workMachineDown(ctx: TenantCtx): boolean {
  if (!current) return false;
  try {
    current.linkFor(ctx);
    return false;
  } catch {
    return true;
  }
}

/**
 * 接入端活得比这个 Studio 进程长吗（外面托管）。是 ⇒ 优雅收摊时引擎席的会话留在接入端上跑，下一个 Studio 按账接回（E3）；
 * 否（接入端是 Studio 自己的子进程，随 Studio 一起走）⇒ 照旧收掉，留着也没人接。
 */
export function agentOutlivesStudio(): boolean {
  return current?.externallyManaged ?? false;
}

/** 这个 Space 的工作机此刻的链路（没连着 ⇒ null；不等）。 */
export function currentWorkAgent(): AgentLinkHost | null {
  const host = current?.server.get(current.workMachine);
  return host && !host.isClosed ? host : null;
}

/** 跨链路接回的口子；这个进程没起接入端面 ⇒ null（句柄照旧链路一断就结束）。 */
export function agentRelinker(): AgentRelinker | null {
  return current?.relinker() ?? null;
}

/**
 * **任何一台机器**的接入端每次连上来（含重连）都回调（1-9 review minor 5）：单元的开机对账 / 复核（UnitProvisioner.relink）挂在这里 ——
 * 工作机「单元可用」的状态与哪条链路起来无关，远程的工作机重连同样要复核。返回退订。
 */
export function onAgentUp(cb: (host: AgentLinkHost) => void): () => void {
  if (!current) return () => {};
  return current.server.onLinkUp(cb);
}

/**
 * 2-3 · 某台机器的链路断了、D16 窗口内没连回来（接入端同一刻收掉会话、还攒着的回调回 503 ECTRLGONE）：询问卡按「工作机失去控制面」
 * 撤回挂在这里（studio.ts → `AskRegistry.controlPlaneLost`）。窗口内连回来 = 链路抖动，不报。返回退订。
 */
export function onAgentCtrlGone(cb: (machine: MachineId) => void): () => void {
  if (!current) return () => {};
  return current.onCtrlGone(cb);
}

/** 3-2 · 某台机器的链路状态每次转换（up / reconnecting / lost）都回调：hub 据此向客户端推 `agentLink` 帧。返回退订。 */
export function onAgentLinkState(cb: (machine: MachineId, state: MachineState) => void): () => void {
  if (!current) return () => {};
  return current.onLinkState(cb);
}

/** 这个 Space 的工作机的接入端每次连上来（含重连，unix 与 ws 同一条路）都回调：1-3 的会话对账（接回 / 无主收掉）挂在这里。返回退订。 */
export function onWorkAgentUp(cb: (host: AgentLinkHost) => void): () => void {
  const plane = current;
  if (!plane) return () => {};
  return plane.server.onLinkUp((host) => {
    if (host.machineId === plane.workMachine) cb(host);
  });
}

/** 2-2 · 一次 root 放行的执行凭据：送给会话 `ch` 所在机器 `machine` 的接入端。 */
export interface RootGrantDelivery {
  machine: MachineId;
  ch: ChannelId;
  nonce: string;
  ttlMs: number;
}

/** 接入端落文件是本机的一次写；10 s 还没回执 = 那台机器此刻不可用。 */
const ROOT_GRANT_TIMEOUT_MS = 10_000;

/**
 * 2-2 · `root.grant {ch, nonce, ttlMs}`（PROTOCOL §4.8）：审批卡放行之后告诉会话所在的接入端「这一次放行」，接入端把它落成只有自己的用户
 * 写得出来的文件，本机的 genkiai-seat-sudo 认那个文件（属主 + ch + 未过期，读完即删）。回执到了才 resolve —— http.ts 在这之后才回 200，
 * 保证 helper 去读的时候文件已经在了。链路不在 ⇒ EUNREACHABLE。
 */
export async function deliverRootGrant(grant: RootGrantDelivery): Promise<void> {
  const host = current?.server.get(grant.machine);
  if (!host || host.isClosed) throw unreachable(`machine ${grant.machine} is not connected`);
  await host.request("root.grant", { ch: grant.ch, nonce: grant.nonce, ttlMs: grant.ttlMs }, ROOT_GRANT_TIMEOUT_MS);
}

/** 算 env 增量的基准（没有接入端面 ⇒ Studio 自己的环境）。 */
export function agentEnvBaseline(): NodeJS.ProcessEnv {
  return current?.envBaseline() ?? process.env;
}

/** 收摊；返回本机接入端怎么退的（T318 `shutdown complete.agent`；没起 / 早已退出 ⇒ null）。 */
export async function stopAgentPlane(): Promise<LocalAgentStopFacts | null> {
  const plane = current;
  current = null;
  if (plane) retired = plane;
  await plane?.stop();
  return plane?.lastStopFacts() ?? null;
}

/**
 * T347 · `shutdown complete` 的 agentEarlyExit / lostSessions（见 `AgentPlane.shutdownFacts`）。面正在停 / 已经停了也读得到（`stopAgentPlane`
 * 一开始就把 `current` 置空，进程级 deadline 先到时终局行在它返回之前就写）。没起接入端面、或接入端没有先退 ⇒ `{}`。
 */
export function agentShutdownFacts(): AgentShutdownFacts {
  return (current ?? retired)?.shutdownFacts() ?? {};
}

/** T318 · `gateway started.agent`（见 AgentPlane.takeBootFacts）；面没起 ⇒ null。 */
export function agentBootFacts(): ReturnType<AgentPlane["takeBootFacts"]> {
  return current?.takeBootFacts() ?? null;
}
