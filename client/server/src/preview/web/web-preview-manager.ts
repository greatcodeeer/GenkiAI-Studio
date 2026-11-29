/**
 * Web 预览管理器 — 每项目一个托管 dev server 会话（与设备预览对称的另一半）。
 *
 * 隔离设计（防项目间互相污染）：
 *  - 端口：接入端在工作机上 listen(0) 拿系统临时端口 + vite --strictPort（禁自增漂移，杜绝
 *    "项目 A 的预览连到项目 B 的 5174" 这类串台）
 *  - 网络：--host 127.0.0.1，只能经网关鉴权代理访问
 *  - 子路径：vite --base /preview/web/<pid>/，资产与 HMR WS 全在前缀下直通代理
 *  - 进程：detached 进程组 + TERM→KILL 树杀 + pidfile 开机 reconcile（防僵尸）
 *  - 浏览器态：母舰仍是前端沙箱 iframe（无 allow-same-origin）→ 每项目 opaque origin；剥前缀模式下应用的
 *    绝对路径请求由 WebPreviewProxy 按 Referer 回路由（顶层导航 307 回能力路径）
 *  - **租户实例的公网模式**（2026-09-11，Ethan；2026-09-24 W1 加闸，决议 35；3-4 闸搬进接入端）：给了 `deps.gateTokens`（Space）且工作机
 *    报了公网地址（`hello.host.publicIp`）时，dev server **仍只绑 127.0.0.1 临时端口**，接入端在安全组放开的那段里开闸：入口链接
 *    `info.publicUrl = https://pv-<space>-<闸端口>.<基域>/__gk/<token>`（2026-10-17 起走预览域名：Cloudflare 边缘 → relay 按 Host 反代到工作机的闸，
 *    `previewDomainUrl`；推不出基域才回落 `http://<公网地址>:<闸端口>/…`；token 由这里签、经 `preview.arm` 交给闸，绑 (机器, 项目, 闸端口)、7 天过期；
 *    `rotateLink` 换一枚 ⇒ 旧链接 403）种一枚按端口命名的 cookie 后透明反代到 dev server；没 cookie 的一律 403。面板只给外部打开（另一个
 *    origin，浏览器经预览域名由 relay 反代到闸、推不出基域才直连 —— HMR 的 WS 也在那个口上，E7）。pidfile 记 `publicPort` / `publicToken`：闸在接入端里比 Studio 活得长，
 *    重启后按 `preview.list` 认领、token 验过签照旧 arm（过期了重签）。
 *  - **凭证是项目级的**（2026-10-23 Ethan「只有重置权限之后才会让权限丢失」）：经典模式的 nonce、公网模式的闸 token 落在
 *    `<dataDir>/web-preview-keys/<项目>.json`，每次起 dev server（Restart Server、Studio 重启后重起）都沿用 —— 旧链接、浏览器里的 cookie 照样进得去；
 *    只有 Reset access（`rotateLink`）换新。公网 token 仍绑闸端口、7 天过期：端口换了 / 快过期才重签。项目删除时凭证一起删。
 *  - **机器那一半都在接入端**（3-4，`preview.*`，PROTOCOL §4.5）：回环端口（`listen(0)` 在工作机上）、环回闸（接入端按单元登记）、公网闸、
 *    就绪探活；dev server 本身仍经 `tenantSpawn`（`proc.spawn`，同一套席位规则）。经典模式（母舰）的 nonce 反代上游是控制面自己的回环，
 *    只对与 Studio 同机的接入端成立（`previewModeOf`）。
 *
 * 回收策略：HMR WS 连接数 = "有人在看"信号（viewers）；无连接且 60 分钟未使用回收（公网会话不闲置回收）；
 * 并发上限 = 公网端口段大小（100），满了按 LRU 停掉最久没打开的无连接会话（公网会话也在候选里）。
 */
import { killTenant, makeResumable, tenantAttach, tenantSessions, tenantSpawn, type TenantChild } from "../../engine/exec.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isPreviewPublicHost,
  isRemoteMachine,
  PREVIEW_PUBLIC_PORT_RANGE,
  previewHeldOf,
  previewListOf,
  previewOpenedOf,
  previewProbeStatusOf,
  previewDomainUrl,
  previewPublicUrl,
  type MachineId,
  type ProcSession,
} from "@genkiai-studio/shared/agent-protocol";
import type { WebSessionInfo } from "@genkiai-studio/shared/types";
import type { S2C } from "@genkiai-studio/shared/protocol";
import { agentLinkFor, agentPlaneStarted, onAgentUp } from "../../agent-client/boot.js";
import type { AgentLinkHost } from "../../agent-client/link-host.js";
import { createLogger } from "../../log.js";
import { DeviceError, toDeviceError, type DeviceErrorCode } from "../device/device-errors.js";
import type { DeviceTrigger } from "../device/device-preview-manager.js";
import { detectWebApp, devCommand, pathMode } from "./web-app-detect.js";
import type { PreviewTokenAuthority } from "./preview-token.js";

const log = createLogger("web-preview");

/** 能当一个路径段的项目 id：非空、不带路径分隔符与 NUL、不是 `.` / `..`。 */
function safePathSegment(id: string): boolean {
  return id !== "" && id !== "." && id !== ".." && !/[/\\\u0000]/.test(id);
}

/** 并发上限 = 工作机公网端口段的大小（Ethan 2026-10-07：最大可能放宽）。真正的硬顶是端口段与内存，Studio 不再另设一道窄的。 */
const MAX_ACTIVE_SESSIONS = PREVIEW_PUBLIC_PORT_RANGE[1] - PREVIEW_PUBLIC_PORT_RANGE[0] + 1;
const IDLE_REAP_MS = 60 * 60_000;
const REAPER_TICK_MS = 60_000;
const READY_TIMEOUT_MS = 45_000;
const KILL_ESCALATION_MS = 3000;
const KILL_VERIFY_MS = 1000;
const LOG_RING_LINES = 400;
/** `preview.*` 一次往返的时限（接入端那头是本机的 listen / nft / HTTP，几秒内必回）。 */
const PREVIEW_REQUEST_MS = 15_000;
/** 闸 token 剩这么多就重签（ensure / 接回时）：不把一条快过期的链接交给人。 */
const GATE_TOKEN_RENEW_MS = 24 * 60 * 60_000;
/** 开机认领等工作机链路的上限：外面托管的接入端在 Studio 重启后按退避重连（封顶 30 s）。 */
const RECONCILE_LINK_WAIT_MS = 35_000;

/** 项目级预览凭证（落盘形状）：`nonce` = 经典模式能力路径里那一段；`token` = 公网模式此刻交给闸的那一枚，缺省 ⇒ 下一次开闸重签；
 *  `mode` = 上一次起会话的实际模式（Space 拿不到公网地址时退回经典），缺省 ⇒ 这一版之前落的、按部署判。 */
interface PreviewKey {
  nonce: string;
  token?: string;
  mode?: PreviewMode["kind"];
}
const KEY_NONCE_RE = /^[a-f0-9]{32}$/;

/** `ensure_dead`（T312 ②）：ensure 发现旧会话已不活、收掉它再起新的 —— 与人 / AI 的显式 `stop` 分开。`rotate`：Reset access 换了 nonce，按新凭证重起。 */
type WebSessionTerminationReason = "stop" | "ensure_dead" | "ready_timeout" | "start_exit" | "process_exit" | "lru_evict" | "idle_reap" | "rotate";

/** T312 ② · 就绪慢过这条线 ⇒ ready 行附 dev 日志末几行（答「这十几秒是 dev server 自己 listen 慢还是别的」）。 */
const SLOW_READY_MS = 10_000;
const SLOW_READY_LOG_LINES = 5;
/** T324 · 一段会话里反代失败按 err 文案分类计数的键数上限（有界内存）；多出来的并进 `other`。 */
const PROXY_FAILURE_KINDS_MAX = 8;
/** T324 · 认领回来、pidfile 里又没记触发方的会话（本版之前起的）：失败 WARN 的归属写成「跨重启认领的」，不留空。 */
const ADOPTED_TRIGGER: DeviceTrigger = { source: "internal", user: null, connId: null, via: "adopted" };

/** pidfile 里记的起会话触发方（T324）：形状不对就当没有。 */
function parseTrigger(v: unknown): DeviceTrigger | null {
  if (!v || typeof v !== "object") return null;
  const t = v as Record<string, unknown>;
  if (typeof t.via !== "string") return null;
  if (t.source === "internal") return { source: "internal", user: null, connId: null, via: t.via };
  if (t.source === "user" && typeof t.user === "string" && typeof t.connId === "string") return { source: "user", user: t.user, connId: t.connId, via: t.via };
  return null;
}

/** pidfile 里记的反代失败计数（T324）：只认正数。 */
function parseFailureCounts(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!v || typeof v !== "object") return out;
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) if (typeof n === "number" && Number.isFinite(n) && n > 0) out[k] = n;
  return out;
}

/** 触发方四格（与失败 WARN 同形；反代的 `web preview proxy failed` 也用它）。 */
export function triggerFields(trigger: DeviceTrigger | null | undefined): Record<string, string | null> {
  return trigger ? { source: trigger.source, user: trigger.user, connId: trigger.connId, via: trigger.via } : {};
}

/** 启动期竞速的三种收场：就绪 / 空等到超时 / dev 命令自己先死了。 */
type StartOutcome = "ready" | "timeout" | "exited";
type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/** 给人看的退出原因（信号优先：被杀与自己退 254 是两回事）。 */
function exitLabel(exit: ChildExit | null): string {
  if (!exit) return "code ?";
  return exit.signal ? `signal ${exit.signal}` : `code ${exit.code ?? "?"}`;
}

/** T295 · 启动期早退的分类：shell 找不到 dev 命令（`sh: vite: command not found`，退出码 127）= 依赖没装 ⇒ `deps_missing`，
 *  调用方与读日志的人都知道重试没用、要先装依赖；其余早退照旧 `device_helper_failed`。 */
export function startExitCode(exit: ChildExit | null, tail: string): DeviceErrorCode {
  return (exit?.signal == null && exit?.code === 127) || /command not found/i.test(tail) ? "deps_missing" : "device_helper_failed";
}

/**
 * 收摊梯子等待用的睡眠（冒烟换成不睡的）。Studio 不按 pid 摸工作机上的进程（1-3）：本进程起的会话、按 pidfile 里的 `ch` 从接入端接回来的
 * 会话都有句柄（child），信号经接入端对整棵树发、存活看句柄；没有句柄的（老 pidfile 没记 ch、接入端清单里已经没有）就是够不着的 ——
 * 当作不在，接入端的会话对账会把它当无主收掉。
 */
export interface WebPreviewProcessOps {
  sleep(ms: number): Promise<void>;
}

export interface WebPreviewManagerOptions {
  maxActiveSessions?: number;
  idleReapMs?: number;
  reaperTickMs?: number;
  readyTimeoutMs?: number;
  killEscalationMs?: number;
  killVerifyMs?: number;
  /** 开机认领等工作机链路的上限（缺省 RECONCILE_LINK_WAIT_MS）。 */
  reconcileLinkWaitMs?: number;
  now?: () => number;
  processOps?: WebPreviewProcessOps;
}

const DEFAULT_PROCESS_OPS: WebPreviewProcessOps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface WebSessionState {
  info: WebSessionInfo;
  pid: number | null;
  /** 本进程经接入端起的 dev server（认领回来的 / 还没起的为 null）：领头进程还活着时信号经它发给整个进程组。 */
  child: TenantChild | null;
  pathMode: "prefixed" | "stripped";
  lastUsedAt: number;
  /** 活跃 HMR/页面 WS 连接数（>0 = 有打开的预览页，不回收） */
  viewers: number;
  logs: string[];
  starting: Promise<WebSessionInfo> | null;
  /** 启动失败是"dev 命令自己先死了"而不是"空等到超时" —— 收摊事件据此署名，别把 2 秒的崩溃记成 45 秒的超时。 */
  startExit: boolean;
  /** 第一条终止路径抢占后即固定；exit/stop/reaper 竞态共用同一个 Promise，避免重复记账。 */
  termination: Promise<boolean> | null;
  /** dev server 的接入端会话（pidfile 的锚；认领回来的老 pidfile 没记 ⇒ null）。 */
  ch: string | null;
  /** 预览所在的机器（`preview.open` 成功之后才有）：经典模式的 nonce 反代只对与 Studio 同机的接入端成立。 */
  machineId: MachineId | null;
  /** 公网模式：接入端报的公网地址、闸占的公网端口、此刻 arm 着的那一枚 token；经典模式 null。 */
  gate: { host: string; publicPort: number; token: string } | null;
  /** T312 ② · 这一次起会话的计时：ensure 进门时刻（`Date.now()`）、已量出的段、触发方；就绪或失败收场后 `final` 是带 rest 的整张表。
   *  进 `web session ready` 与 `web session failed to start`，也给 ensure / start 的 http 慢行（`startStagesOf`）。认领回来的会话没有 ⇒ null。 */
  timing: SessionTiming | null;
  /** T324 · 这段会话里反代失败的账（按 err 文案计数，键数有界）：进 `web session terminated` 的 proxyFailures；随 pidfile 跨重启。 */
  proxyFailures: Record<string, number>;
  /** T324 · 起这段会话的触发方（反代失败 WARN 的归属）：随 pidfile 跨重启，认领时恢复；本版之前的 pidfile 没有 ⇒ `ADOPTED_TRIGGER`。 */
  startedBy: DeviceTrigger;
}

/** `end`：收场时刻（就绪或失败；还在起 ⇒ null），`startStagesOf` 据此不把早已收场的那一次当成这一条请求的。 */
interface SessionTiming { at: number; stages: Record<string, number>; trigger: DeviceTrigger | null; final: Record<string, number> | null; end: number | null }

/** T312 ② · startSession 依次量的四段（reconcile / evict 在 ensure 里量）。 */
const START_STAGES = ["detect", "open", "spawn", "listen"] as const;

const sumOf = (stages: Record<string, number>): number => Object.values(stages).reduce((a, b) => a + b, 0);

/** 失败收场：失败那一刻正在跑的那一段（START_STAGES 里第一段还没记上的，探活超时就是 listen）拿走进门以来还没计入的时间。 */
function chargeFailedStage(timing: SessionTiming): void {
  const pending = START_STAGES.find((name) => !(name in timing.stages));
  if (pending) timing.stages[pending] = Math.max(0, Date.now() - timing.at - sumOf(timing.stages));
}

/** 就绪与失败两条收场共用：`final` = 各段 + rest，之和 = 进门至今的 ms（返回值）。 */
function finalizeTiming(timing: SessionTiming): number {
  timing.end = Date.now();
  const ms = timing.end - timing.at;
  timing.final = { ...timing.stages, rest: Math.max(0, ms - sumOf(timing.stages)) };
  return ms;
}

/** 主项目点 Open URL / genkiai-web 时的原因（web_no_app ⇒ 两条路由都回 404，客户端照常报错，不转圈）。 */
export const MAIN_PROJECT_NO_WEB_PREVIEW = "The main project has no web preview. Service control lives on the ops page (https://ops.rsi.am).";

export interface WebPreviewDeps {
  dataDir: string;
  broadcast: (projectId: string, frame: S2C) => void;
  getProjectPath: (projectId: string) => string | null;
  /** 主项目（GenkiAI 母舰仓）没有可预览的 web 应用：仓根探测到的是 Studio 本身之外的旧核心进程，起它会碰租户数据、45 s 后超时。 */
  isMainProject?: (projectId: string) => boolean;
  /** 公网模式（Space）：闸 token 的签发者。给了且工作机报了公网地址 ⇒ 接入端开闸 + `publicUrl` 入口链接；不给 ⇒ 经典 loopback + nonce 反代（母舰）。 */
  gateTokens?: PreviewTokenAuthority;
  /** 2026-10-17 · 预览域名：入口链接拼成 `https://pv-<tenant>-<闸端口>.<base>/__gk/<token>`（relay 按 Host 反代到工作机的闸，`previewDomainOf` 推导）；
   *  不给 ⇒ 回落 `http://<公网地址>:<闸端口>/…`（只有拿不出基域的部署）。 */
  publicDomain?: { tenant: string; base: string };
}

/**
 * 预览域名的 `{ tenant, base }`：基域优先取 Space 自己的对外地址（`STUDIO_PUBLIC_URL` = `https://<tenant>.<base>`）去掉 `<tenant>.`；
 * 没有 / 对不上 ⇒ 取 relay 地址的主机（Space 的 relay 就在基域上）；都推不出 ⇒ null（调用方回落 IP 形式）。纯函数，冒烟直验。
 */
export function previewDomainOf(tenant: string, publicUrl: string | null | undefined, relayUrl: string | null | undefined): { tenant: string; base: string } | null {
  const hostOf = (u: string | null | undefined): string | null => {
    if (!u) return null;
    try {
      const h = new URL(u).hostname.toLowerCase();
      return /^[a-z0-9.-]+$/.test(h) && h.includes(".") ? h : null;
    } catch {
      return null;
    }
  };
  const pub = hostOf(publicUrl);
  if (pub && pub.startsWith(`${tenant}.`) && pub.length > tenant.length + 1) return { tenant, base: pub.slice(tenant.length + 1) };
  const relay = hostOf(relayUrl);
  if (relay) return { tenant, base: relay };
  return null;
}

/** 公网还是经典。 */
export type PreviewMode = { kind: "public"; host: string } | { kind: "classic" };

/**
 * 模式的判据只此一处：签发者在（Space）且工作机报了合形状的公网地址 ⇒ 公网（地址是工作机送来的，`isPreviewPublicHost` 验过才拼进链接，C12）；
 * 否则经典 —— 经典的 nonce 反代上游是控制面**自己的**回环，只对与 Studio 同机的接入端成立（`isRemoteMachine`）：远程工作机拿不到公网地址 ⇒
 * 这个预览开不了（device_unsupported），不静默反代到控制面自己的回环上。
 */
export function previewModeOf(publicMode: boolean, publicIp: unknown, machineId: MachineId): PreviewMode {
  if (publicMode && isPreviewPublicHost(publicIp)) return { kind: "public", host: publicIp };
  if (isRemoteMachine(machineId)) throw new DeviceError("device_unsupported", `Work machine ${machineId} reported no public address — a remote preview opens only through its public gate`);
  return { kind: "classic" };
}

/** 公网地址：hello 里报的；hello 那一刻 IMDS 没答上（报了 null）⇒ 问一次 `machine.info`（接入端失败只退避 30 秒，不缓存 null）。 */
async function publicHostOf(link: AgentLinkHost): Promise<unknown> {
  if (link.info.host.publicIp) return link.info.host.publicIp;
  try {
    return ((await link.request("machine.info", {}, PREVIEW_REQUEST_MS))["host"] as { publicIp?: unknown } | undefined)?.publicIp ?? null;
  } catch {
    return null;
  }
}

/**
 * 开机认领先等一会儿工作机的链路（认领 = 从接入端接回 dev server 与闸；这段时间 ensure / stop 排在后面，不与认领赛跑）：没起接入端面
 *（进程内工具 / 冒烟）⇒ 不等；链路已在 ⇒ 不等；否则等第一次连上来，最多 `waitMs` —— 还没来就放行，认领欠着、等链路上来再做（`reconcile`）。
 */
function whenLinked(waitMs: number): Promise<void> {
  if (!agentPlaneStarted()) return Promise.resolve();
  try {
    agentLinkFor({});
    return Promise.resolve();
  } catch {
    /* 还没连上：等 */
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve();
    }, waitMs);
    timer.unref();
    const off = onAgentUp(() => {
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

let warnedNoPublicHost = false;

export class WebPreviewManager {
  private sessions = new Map<string, WebSessionState>();
  private reaper: NodeJS.Timeout;
  private options: Required<Omit<WebPreviewManagerOptions, "processOps">> & { processOps: WebPreviewProcessOps };
  /**
   * 3-4 review · 该关而没关成的机器那一半（`preview.close` 发不出去：链路不在）：记着，工作机的链路一上来就补发 —— 否则
   * Studio 这边记录删了、回了 200，接入端里的闸还 arm 着一枚 7 天的 token、占着公网端口。只有 `closeOnMachine` 一处记、一处补。
   */
  private readonly pendingClose = new Set<string>();
  private readonly offAgentUp: () => void;
  /** 正在收摊的项目：stop 先删会话、再等 dev server 退、最后关机器那一半。ensure 等它收完再起，免得那最后一下 preview.close 关掉新会话（review 2026-10-23 #2）。 */
  private readonly stopping = new Map<string, Promise<void>>();
  /** T324 · 账写不进 pidfile 已经报过一行 WARN 的会话（按 pid）：一段会话只报一次。 */
  private readonly accountWriteWarned = new Set<number>();
  /** 经经典能力路径放进来的每条连接（HTTP 响应流、WS 升级，从放行那一刻起）各自的断开函数：Reset Access 换掉 nonce 时当场全断（review 2026-10-23 #1 / post-ship #2）。 */
  private readonly nonceLinks = new Map<string, Set<() => void>>();
  /** T295 · 每项目连续起失败的次数（失败 WARN 的 attempt；ready 成功清零）—— 与设备预览的 `failStreaks`（T103）同一本账。 */
  private failStreaks = new Map<string, number>();

  constructor(private deps: WebPreviewDeps, options: WebPreviewManagerOptions = {}) {
    // 工作机的链路每次（重）起来：欠着的开机认领先做（开机时链路没来 / 清单没问到），补发没关成的，再把开着的公网闸重新 arm
    //（5-2：接入端换了 / 重启了而 Studio 没重启 ⇒ 它的闸从空表起、一律 403）
    this.offAgentUp = onAgentUp((host) => {
      void this.reconcile();
      for (const projectId of [...this.pendingClose]) void this.closeOnMachine(projectId);
      void this.rearmGates(host.machineId);
    });
    this.options = {
      maxActiveSessions: options.maxActiveSessions ?? MAX_ACTIVE_SESSIONS,
      idleReapMs: options.idleReapMs ?? IDLE_REAP_MS,
      reaperTickMs: options.reaperTickMs ?? REAPER_TICK_MS,
      readyTimeoutMs: options.readyTimeoutMs ?? READY_TIMEOUT_MS,
      killEscalationMs: options.killEscalationMs ?? KILL_ESCALATION_MS,
      killVerifyMs: options.killVerifyMs ?? KILL_VERIFY_MS,
      reconcileLinkWaitMs: options.reconcileLinkWaitMs ?? RECONCILE_LINK_WAIT_MS,
      now: options.now ?? Date.now,
      processOps: options.processOps ?? DEFAULT_PROCESS_OPS,
    };
    this.reaper = setInterval(() => this.reapIdle(), this.options.reaperTickMs);
    this.reaper.unref();
  }

  /** pidfile 目录 0700、文件 0600（review #1 critical）：pidfile 里有公网预览的 token（决议 35），dataDir 本身 0751 可穿越，
   *  隔离开着时席位是别的 uid、umask 022 下 0755 / 0644 就把可用的访问链接摆给了本机每个席位。mkdir 的 mode 被 umask 削，
   *  所以每次都 chmod 一把（老 release 建过的目录也一起收紧）。 */
  private pidDir(): string {
    const dir = join(this.deps.dataDir, "web-preview");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  /**
   * 这个项目的 pidfile 路径；项目 id 当不了一个路径段（带 `/` `\` NUL、或是 `.` / `..`）⇒ null。
   * id 来自 URL（`/preview/web/<pid>`），从前 `..%2F` 拼进路径，清理时 `rmSync` 就删到 dataDir 下任意 `.json`（第二轮安全检测 A2-3）。
   */
  private pidfileOf(projectId: string): string | null {
    if (!safePathSegment(projectId)) return null;
    return join(this.pidDir(), `${projectId}.json`);
  }

  private removePidfile(projectId: string): void {
    const path = this.pidfileOf(projectId);
    if (path) rmSync(path, { force: true });
  }

  private writePidfile(projectId: string, record: Record<string, unknown>): void {
    const path = this.pidfileOf(projectId);
    if (!path) throw new DeviceError("device_helper_failed", `project id ${JSON.stringify(projectId)} cannot name a pidfile`);
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    chmodSync(path, 0o600); // 已存在的文件 writeFileSync 不改 mode
  }

  /** 凭证目录：0700 / 0600 的理由同 pidfile（里面是能直接打开预览的凭证）。不与 pidfile 同目录：认领把 pidfile 目录里的每个文件都当 pidfile。 */
  private keyDir(): string {
    const dir = join(this.deps.dataDir, "web-preview-keys");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  /** 落盘的凭证；没有、坏了、项目 id 当不了路径段 ⇒ null。 */
  private storedKey(projectId: string): PreviewKey | null {
    if (!safePathSegment(projectId)) return null;
    try {
      const rec = JSON.parse(readFileSync(join(this.keyDir(), `${projectId}.json`), "utf-8")) as { nonce?: unknown; token?: unknown; mode?: unknown };
      if (typeof rec.nonce !== "string" || !KEY_NONCE_RE.test(rec.nonce)) return null;
      return {
        nonce: rec.nonce,
        ...(typeof rec.token === "string" ? { token: rec.token } : {}),
        ...(rec.mode === "classic" || rec.mode === "public" ? { mode: rec.mode } : {}),
      };
    } catch {
      return null;
    }
  }

  /** 原子替换（临时文件 + rename）：写到一半断电不留半个 JSON —— 坏文件会被当成「没有」、悄悄换一枚新凭证，旧链接全体失效。 */
  private saveKey(projectId: string, key: PreviewKey): void {
    if (!safePathSegment(projectId)) throw new DeviceError("device_helper_failed", `project id ${JSON.stringify(projectId)} cannot name a preview key file`);
    const path = join(this.keyDir(), `${projectId}.json`);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(key), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  }

  /** 这个项目的凭证：落过就沿用，没落过（第一次起）就生成一枚落盘。 */
  private keyOf(projectId: string): PreviewKey {
    const stored = this.storedKey(projectId);
    if (stored) return stored;
    const fresh = { nonce: randomBytes(16).toString("hex") };
    this.saveKey(projectId, fresh);
    return fresh;
  }

  /**
   * 代理用：能力路径上的 nonce 是不是这个项目此刻的经典凭证。dev server 不在 / 在起 / 起失败时，拿着凭证的人据此看等待页而不是 404。
   * 按上一次起会话的实际模式判：公网会话的凭证是闸 token，经典能力路径不给等待页；Space 退回经典的照常给。模式没落过 ⇒ 按部署判。
   */
  holdsKey(projectId: string, nonce: string): boolean {
    if (!KEY_NONCE_RE.test(nonce)) return false;
    const stored = this.storedKey(projectId);
    if (!stored || (stored.mode ? stored.mode !== "classic" : !!this.deps.gateTokens)) return false;
    return timingSafeEqual(Buffer.from(stored.nonce), Buffer.from(nonce));
  }

  /** 开机认领完成前的门闩：ensure/stop 先等它再动 sessions/pidfile。没有它，启动后
   *  数秒内到达的 ensure 会在收编前另起 dev server（同名 pidfile 互相覆盖），迟到的
   *  收编 sessions.set 再把新会话整个clobber——新进程成孤儿、代理拿错 nonce；
   *  探活撞上未就绪的新 server 还会走击杀分支把它杀掉。也是认领的串行链：每一次认领排在它尾巴上（`reconcile`）。永不 reject。 */
  private reconciled: Promise<void> = Promise.resolve();
  /** 开机认领还欠着：开机时置上，只有连着的接入端给了确定答复（`doReconcile` 走完）才销。 */
  private reconcileOwed = false;

  /**
   * 1-3 · 接入端会话对账问：这个 ch 是某个 pidfile 记着的预览吗 —— 是 ⇒ 那个 pidfile 的项目 id（对账再拿它与会话 tag 的 projectId
   * 比，S16），留给 reconcileOnBoot 接回、不当无主收掉；不是 ⇒ null。
   */
  knowsAgentSession(ch: string): string | null {
    let files: string[] = [];
    try {
      files = readdirSync(this.pidDir());
    } catch {
      return null;
    }
    for (const file of files) {
      try {
        const rec = JSON.parse(readFileSync(join(this.pidDir(), file), "utf-8")) as { ch?: unknown; projectId?: unknown };
        if (rec.ch === ch && typeof rec.projectId === "string") return rec.projectId;
      } catch {
        /* 坏 pidfile：reconcileOnBoot 会删 */
      }
    }
    return null;
  }

  /** 开机对账（2026-07-08 起改为**认领**）：上一进程留下的 dev server 若还活着且健康，
   *  直接收编回会话表 —— 网关重启（部署 pm2 restart 极频繁）不再殉葬用户正开着的预览。
   *  死进程 / 探活失败 / 项目已删 / 旧版 pidfile（缺字段）→ 维持原击杀清理。 */
  reconcileOnBoot(): Promise<void> {
    this.reconcileOwed = true;
    const linked = whenLinked(this.options.reconcileLinkWaitMs);
    this.reconciled = this.reconciled.then(() => linked);
    return this.reconcile();
  }

  /**
   * 欠着认领就认领一次（排在上一次之后）。**「不知道」不是「死了」**（外审 P2 #2）：工作机的链路不在、两张清单（`preview.list` /
   * `proc.list`）任一问不到、半路链路断了 —— 这一次作罢，pidfile 一条不动、不记待关，认领接着欠着，等工作机的链路（再）上来
   *（构造函数里那一个 onAgentUp）或下一次 `ensure` 再来；只有连着的接入端给了确定答复，才收陈旧的、销账。
   */
  private reconcile(): Promise<void> {
    this.reconciled = this.reconciled.then(async () => {
      if (!this.reconcileOwed) return;
      try {
        await this.doReconcile();
        this.reconcileOwed = false;
      } catch (err) {
        log.warn("web preview reconcile deferred until the work machine's agent is reachable", { err: err instanceof Error ? err.message : String(err) });
      }
    });
    return this.reconciled;
  }

  /** 认领本体：问不到 / 链路断了 ⇒ 抛（由 `reconcile` 接住、接着欠着）。可重入：本进程已有会话的项目跳过（pidfile 与机器那一半都不碰）。 */
  private async doReconcile(): Promise<void> {
    let files: string[] = [];
    try {
      files = readdirSync(this.pidDir());
    } catch {
      files = [];
    }
    // 接入端里开着的预览（闸比 Studio 活得长）与会话清单：认领要对得上它们 —— 问不到就抛。这一次的答复都要出自同一条链路（`answering`）
    const answering = agentLinkFor({ projectId: "" });
    const listed = previewListOf(await answering.request("preview.list", {}, PREVIEW_REQUEST_MS));
    if (!listed) throw new Error("preview.list: malformed reply");
    const procs = await tenantSessions({});
    for (const file of files) {
      const path = join(this.pidDir(), file);
      try {
        chmodSync(path, 0o600); // 老 release 留下的 0644 pidfile 先收紧再读
      } catch {
        /* 下面 readFileSync 会给出真正的结论 */
      }
      let rec: {
        pid?: number;
        port?: number;
        projectId?: string;
        appDir?: string;
        framework?: string;
        pathMode?: "prefixed" | "stripped";
        nonce?: string;
        startedAt?: number;
        publicUrl?: string;
        publicPort?: number;
        publicToken?: string;
        ch?: string;
        trigger?: unknown;
        proxyFailures?: unknown;
      } = {};
      try {
        rec = JSON.parse(readFileSync(path, "utf-8"));
      } catch {
        rmSync(path, { force: true });
        continue;
      }
      const { pid, port, projectId, appDir, framework, pathMode: mode, nonce, startedAt, publicPort, publicToken, ch } = rec;
      // 本进程这个项目已有会话（上一次半路作罢前接回的 / 之后新起的）：pidfile 是它的锚，不再认领一遍
      if (typeof projectId === "string" && this.holdsProject(projectId)) continue;
      // 1-3：dev server 是接入端的会话 —— 存活看接入端清单，认领 = 从当前长度起 attach（旧日志不重放）
      const child = typeof ch === "string" && typeof projectId === "string" ? await this.attachListed(projectId, ch, procs) : null;
      // 公网会话必须带闸的端口与 token（旧版 pidfile 只有 publicUrl ⇒ 那是 W1 之前没门、直绑公网的 dev server，按陈旧收掉）
      const isPublic = typeof rec.publicUrl === "string";
      const liveNow = typeof pid === "number" && (await targetAlive(child));
      // 3-4：机器那一半（回环端口 / 闸）也要还在接入端里、对得上 —— 接入端重启过（会话与闸一起没了）或端口对不上 ⇒ 陈旧
      const machineHalf = listed.find((r) => r.projectId === projectId) ?? null;
      // 落盘的凭证是准绳：Reset access 先落新凭证、再停旧会话，半路断了 ⇒ 按旧 nonce 起的 dev server 不认领、按陈旧收掉。
      // 没落过（这一版之前起的会话）⇒ 下面按 pidfile 补落，开着的链接从此跨重启保留。
      const stored = typeof projectId === "string" ? this.storedKey(projectId) : null;
      const adoptable =
        typeof pid === "number" &&
        typeof port === "number" &&
        typeof projectId === "string" &&
        typeof framework === "string" &&
        typeof nonce === "string" &&
        (!stored || stored.nonce === nonce) &&
        (mode === "prefixed" || mode === "stripped") &&
        (!isPublic || (typeof publicPort === "number" && typeof publicToken === "string" && !!this.deps.gateTokens)) &&
        machineHalf !== null &&
        machineHalf.port === port &&
        machineHalf.publicPort === (isPublic ? publicPort : null) &&
        liveNow &&
        this.deps.getProjectPath(projectId) !== null;
      if (adoptable) {
        const probePath = mode === "prefixed" ? `/preview/web/${encodeURIComponent(projectId!)}/${nonce}/` : "/";
        if (await waitForHttpReady(this.prober(projectId!), probePath, 4000)) {
          const link = agentLinkFor({ projectId: projectId! });
          const host = isPublic ? await publicHostOf(link) : null;
          if (!isPublic || isPreviewPublicHost(host)) {
            const adoptedState: WebSessionState = {
              info: { projectId: projectId!, status: "ready", appDir: appDir ?? ".", framework: framework!, port: port!, nonce, startedAt: startedAt ?? this.options.now() },
              startedBy: parseTrigger(rec.trigger) ?? ADOPTED_TRIGGER,
              proxyFailures: parseFailureCounts(rec.proxyFailures),
              pid: pid!,
              child,
              ch: typeof ch === "string" ? ch : null,
              pathMode: mode!,
              lastUsedAt: this.options.now(),
              viewers: 0,
              logs: ["[adopted] dev server survived a gateway restart — logs resume from here"],
              starting: null,
              startExit: false,
              termination: null,
              machineId: link.machineId,
              gate: isPublic ? { host: host as string, publicPort: publicPort!, token: publicToken! } : null,
              timing: null,
            };
            try {
              if (!stored) this.saveKey(projectId!, isPublic ? { nonce, token: publicToken!, mode: "public" } : { nonce, mode: "classic" });
              // 公网会话：pidfile 里那一枚验过签、绑定对、没快过期、也还是落盘的那一枚 ⇒ 原样再 arm（闸多半本来就 arm 着它，幂等；链接不失效）；否则重签（= 换 token）
              const reuse = this.stillGood(projectId!, adoptedState) && (!stored || stored.token === publicToken);
              if (adoptedState.gate) await this.applyToken(projectId!, adoptedState, reuse ? publicToken! : null);
              this.sessions.set(projectId!, adoptedState);
              if (child) this.watchExit(projectId!, adoptedState, child, () => {});
              log.info("adopted live dev server from previous run", { projectId, pid, port, ...(adoptedState.gate ? { publicPort: adoptedState.gate.publicPort } : {}) });
              continue; // pidfile 保留（仍是这个会话的锚）
            } catch (err) {
              log.warn("cannot re-arm the public preview gate; treating session as stale", { projectId, publicPort, err: err instanceof Error ? err.message : String(err) });
            }
          }
        }
      }
      // 收陈旧的（杀、删 pidfile）只凭确定答复：答复这一次的链路半路断过 ⇒ 上面的「没活着 / 探活失败」可能只是够不着 —— 作罢，接着欠着
      if (answering.isClosed) throw new Error("agent link lost during reconcile");
      if (typeof pid === "number") {
        log.info("reconciling stale dev server from previous run", { file, pid });
        const gone = await killGroupEscalating(
          pid,
          { projectId: projectId ?? null, port: port ?? null, reason: "reconcile_stale" },
          this.options.processOps,
          this.options.killEscalationMs,
          this.options.killVerifyMs,
          child,
        );
        if (!gone) log.warn("stale dev server survived kill; keeping its loopback fence", { file, pid, port });
      }
      rmSync(path, { force: true });
    }
    // 接入端里开着、本进程没有会话持着的预览（陈旧的、pidfile 丢了的 —— 上一个 Studio 在收摊半路没了）：机器那一半放掉，闸不许一直 arm 着
    // 一枚没人管的 token、占着公网端口；环回闸由接入端按「口还有没有人听」撤（上面杀不死的那个 ⇒ 闸留着）
    for (const r of listed) if (!this.holdsProject(r.projectId)) await this.closeOnMachine(r.projectId);
  }

  /** 本进程这个项目有在起 / 在跑的会话（起失败的 error 态不算：它没有 dev server，认领可以顶掉它）。 */
  private holdsProject(projectId: string): boolean {
    const own = this.sessions.get(projectId);
    return !!own && own.info.status !== "error";
  }

  /** 句柄的 exit：就绪后的意外退出（崩溃 / 被杀）→ 会话转 error，客户端可一键重启。链路断了不走这里（句柄是可接回的，断着只是 detached）。 */
  private watchExit(projectId: string, state: WebSessionState, child: TenantChild, onExit: (exit: ChildExit) => void): void {
    child.on("exit", (code, signal) => {
      onExit({ code, signal });
      const current = this.sessions.get(projectId);
      if (current === state && state.info.status === "ready") {
        state.info = { ...state.info, status: "error", error: `dev server exited (code ${code ?? "?"})` };
        this.removePidfile(projectId);
        this.broadcastSession(projectId);
        void this.terminateState(projectId, state, "process_exit");
      }
    });
  }

  /** pidfile 记着的会话在接入端清单（`procs`，这一次认领开头问到的）里吗：在 ⇒ 从当前长度起 attach（可接回的句柄）；不在 ⇒ null。链路不在 ⇒ 抛。 */
  private async attachListed(projectId: string, ch: string, procs: readonly ProcSession[]): Promise<TenantChild | null> {
    const listed = procs.find((x) => x.ch === ch);
    // S16：kind 与项目都要对得上 —— 别的项目的会话（或 tag 被改过的）不认领
    if (!listed || listed.tag["kind"] !== "preview" || listed.tag["projectId"] !== projectId) return null;
    // 领头已退的（启动器型）也接：组里还有成员在服务就照样认领，没有就按陈旧收掉 —— 两样都要经这个会话
    const child = tenantAttach({ projectId }, ch, listed.out, { kind: "preview", projectId }, true);
    child.holdRelease();
    // 等它补来的 exit；attach 被拒（会话刚好没了）只有 error + close、没有 exit —— 等 close（两条路都有）
    if (listed.status === "exited") await new Promise<void>((r) => (child.settled ? r() : child.once("close", () => r())));
    return child;
  }

  sessionInfoOf(projectId: string): WebSessionInfo | null {
    return this.sessions.get(projectId)?.info ?? null;
  }

  logsOf(projectId: string): string[] {
    return this.sessions.get(projectId)?.logs ?? [];
  }

  private broadcastSession(projectId: string): void {
    this.deps.broadcast(projectId, { t: "webPreview", projectId, session: this.sessionInfoOf(projectId) });
  }

  /** 代理用：ready 会话的转发信息（nonce = 免 cookie 能力凭证，代理据此放行）。上游是控制面自己的回环 ⇒ 只给与 Studio 同机的接入端上的会话。
   *  T324 · 也交出 pid 与起这段会话的触发方：反代失败 WARN 要写「哪个 dev server、谁开的」；认领回来的会话用 pidfile 里记的触发方（没有 ⇒ `adopted`）。 */
  upstreamOf(projectId: string): { port: number; pathMode: "prefixed" | "stripped"; nonce: string; pid: number | null; trigger: DeviceTrigger | null } | null {
    const state = this.sessions.get(projectId);
    return state?.info.status === "ready" && state.pid && state.info.nonce && state.machineId !== null && !isRemoteMachine(state.machineId)
      ? { port: state.info.port, pathMode: state.pathMode, nonce: state.info.nonce, pid: state.pid, trigger: state.startedBy }
      : null;
  }

  /** T324 · 反代失败记一笔（按 err 文案计数，键数有界）：进这段会话 `web session terminated` 的 proxyFailures。
   *  只记给 pid 对得上的当前会话：收摊（`terminateState`）第一步就切断这段会话的在途请求，之后不会再有它的失败来记。
   *  账随 pidfile 跨重启（认领时恢复）：只对 ready 会话写穿；写不进去（盘满 / 权限）不许连坐反代的 WARN 与 502 —— 账留在内存里，一段会话只报一行 WARN。 */
  noteProxyFailure(projectId: string, err: string, pid: number | null = null): void {
    const state = this.sessions.get(projectId);
    if (!state || (pid !== null && state.pid !== pid)) return;
    const key = err in state.proxyFailures || Object.keys(state.proxyFailures).length < PROXY_FAILURE_KINDS_MAX ? err : "other";
    state.proxyFailures[key] = (state.proxyFailures[key] ?? 0) + 1;
    if (state.info.status !== "ready") return;
    try {
      this.savePidfile(projectId, state);
    } catch (e) {
      if (!state.pid || this.accountWriteWarned.has(state.pid)) return;
      this.accountWriteWarned.add(state.pid);
      log.warn("web preview failure account not persisted", { projectId, pid: state.pid, err: e instanceof Error ? e.message : String(e) });
    }
  }

  /** T295 · `trigger` 与设备预览同形（`DeviceTrigger`）：谁、哪条连接、从哪个入口触发的 —— 只进失败 WARN。 */
  async ensure(projectId: string, trigger: DeviceTrigger): Promise<WebSessionInfo> {
    // 入口（http.ts）已经要求项目存在；这里再挡一次当不了路径段的 id，免得哪天别的调用方漏了那一道
    if (!safePathSegment(projectId)) throw new DeviceError("device_helper_failed", `bad project id ${JSON.stringify(projectId)}`);
    // 主项目在认领 / 腾位之前就拒：不能为了一个起不来的「dev server」挤掉别的项目正在跑的预览
    if (this.deps.isMainProject?.(projectId)) throw new DeviceError("web_no_app", MAIN_PROJECT_NO_WEB_PREVIEW);
    // 等开机认领收口，避免与上一进程的存活会话赛跑。认领还欠着（上一次工作机没给确定答复、链路之后一直在 ⇒ 没有下一次 onAgentUp）就当场再认领一次；
    // 仍欠着 ⇒ 不起：没认领回来的 dev server 还在机器上、pidfile 还是它的锚，这时新起会覆盖 pidfile，旧进程从此没人管（复审 P2 #2）
    // T312 ② · 分段计时从进门算起（reconcile / evict 在这里量，其余在 startSession）
    const t0 = Date.now();
    await this.reconcile();
    const reconcileMs = Date.now() - t0;
    if (this.reconcileOwed) throw new DeviceError("device_helper_failed", "The work machine has not confirmed which previews it is still running — try again in a moment");
    const tEvict = Date.now();
    await this.stopping.get(projectId);
    const existing = this.sessions.get(projectId);
    if (existing) {
      if (existing.starting) return existing.starting;
      // 存活判据必须**组感知**（audit @ 800a9559 #1）：启动器型 dev 命令自己退出后，真正在服务的是
      // 进程组里的后代 —— 只认那个已经退出的正 PID，会把还在服务的会话当成死的，stop 掉重起。
      if (existing.info.status === "ready" && existing.pid && (await targetAlive(existing.child))) {
        this.touch(projectId);
        // 闸 token 过期 / 快过期 ⇒ 重签（= 换 token）再交出链接：不把一条快死的链接给人
        if (existing.gate && !this.stillGood(projectId, existing)) {
          await this.applyToken(projectId, existing, null).catch((err: unknown) => log.warn("cannot renew the public preview token", { projectId, err: err instanceof Error ? err.message : String(err) }));
        }
        return existing.info;
      }
      // T312 ② · 判死重起不是谁按了 Stop：独立的 reason，触发方是这一次 ensure 的
      await this.stopWithReason(projectId, "ensure_dead", trigger);
    }

    await this.evictForSlot(projectId);
    const evictMs = Date.now() - tEvict;

    const state: WebSessionState = {
      info: { projectId, status: "starting", appDir: "", framework: "", port: 0, detail: "Starting dev server…", startedAt: this.options.now() },
      pid: null,
      child: null,
      pathMode: "stripped",
      lastUsedAt: this.options.now(),
      viewers: 0,
      logs: [],
      starting: null,
      startExit: false,
      termination: null,
      ch: null,
      machineId: null,
      gate: null,
      timing: { at: t0, stages: { reconcile: reconcileMs, evict: evictMs }, trigger, final: null, end: null },
      proxyFailures: {},
      startedBy: trigger,
    };
    this.sessions.set(projectId, state);
    this.broadcastSession(projectId);

    state.starting = this.startSession(projectId, state)
      .then((info) => {
        state.starting = null;
        this.failStreaks.delete(projectId); // T295 · 成功 ready 清零连败账（无日志）
        return info;
      })
      .catch(async (err) => {
        state.starting = null;
        if (state.timing) chargeFailedStage(state.timing); // 先记上失败那一段，下面收摊的耗时进 rest
        const derr = toDeviceError(err, "device_helper_failed");
        const attempt = (this.failStreaks.get(projectId) ?? 0) + 1;
        this.failStreaks.set(projectId, attempt);
        state.info = { ...state.info, status: "error", error: derr.message, errorCode: derr.code, detail: undefined };
        if (state.pid) {
          await this.terminateState(projectId, state, state.startExit ? "start_exit" : "ready_timeout");
          this.removePidfile(projectId);
        } else if (state.machineId) {
          await this.closeOnMachine(projectId); // 机器那一半开了、dev server 没起来（spawn 失败 / arm 失败）：闸、端口、环回闸放掉
        }
        this.broadcastSession(projectId);
        // T295 · 字段集对齐设备预览的失败 WARN（device-preview-manager.ts）：code（127 / command not found ⇒ deps_missing）、
        // exitCode（不是进程早退 ⇒ null）、durationMs（本次启动尝试耗时）、attempt（连败序号）、触发方四格。
        // err 里 npm 回显的命令行带 `--base /preview/web/<id>/<nonce>/`：nonce 是这个项目的能力凭证（会话死了它照样有效），不进日志。
        const nonce = state.info.nonce;
        const failMs = state.timing ? finalizeTiming(state.timing) : null;
        log.warn("web session failed to start", {
          projectId,
          code: derr.code,
          err: nonce ? derr.message.split(nonce).join("<nonce>") : derr.message,
          exitCode: derr.exitCode,
          durationMs: this.options.now() - state.info.startedAt,
          attempt,
          source: trigger.source,
          user: trigger.user,
          connId: trigger.connId,
          via: trigger.via,
          ...(state.timing && failMs !== null ? { ms: failMs, stages: state.timing.final } : {}), // T312 ② · 同 ready 行那张表
        });
        throw derr;
      });
    return state.starting;
  }

  private async startSession(projectId: string, state: WebSessionState): Promise<WebSessionInfo> {
    const projectPath = this.deps.getProjectPath(projectId);
    if (!projectPath) throw new DeviceError("device_not_running", "Project does not exist");
    // T312 ② · 各段耗时记进 state.timing（START_STAGES），就绪那一行一起带出；中途失败时由 ensure 的收场补上正在跑的那一段（chargeFailedStage）
    let lapAt = Date.now();
    const lap = (name: (typeof START_STAGES)[number]): void => {
      const t = Date.now();
      if (state.timing) state.timing.stages[name] = t - lapAt;
      lapAt = t;
    };
    const app = await detectWebApp(projectPath);
    if (!app) {
      throw new DeviceError("web_no_app", "No web app in this project yet");
    }
    lap("detect");

    // 两态 dev server 都只绑 loopback 临时端口（决议 35），端口在**工作机**上分（接入端 `preview.open`）。
    // 公网模式（Space）：根路径起（不带 nonce 前缀 —— 链接是给人开的），接入端在安全组放开的那一段里开闸、验 cookie 后反代过来；
    // 经典模式：nonce 进 base 路径 → vite 的一切资产 URL 天然携带能力凭证（免 cookie 鉴权）
    const link = agentLinkFor({ projectId });
    const mode = previewModeOf(!!this.deps.gateTokens, this.deps.gateTokens ? await publicHostOf(link) : null, link.machineId);
    if (this.deps.gateTokens && mode.kind === "classic" && !warnedNoPublicHost) {
      warnedNoPublicHost = true;
      log.warn("public preview host unknown; falling back to loopback + gateway proxy", { hint: "the agent reports its public address from EC2 IMDSv2 (or GENKIAI_AGENT_PUBLIC_IP)" });
    }
    // 机器那一半：回环端口 + 环回闸（先登记再交端口：绑口时闸已在）+ 公网闸（未 arm 前一律 403；段用尽 ⇒ device_limit，还没起任何进程）
    let opened: ReturnType<typeof previewOpenedOf>;
    try {
      opened = previewOpenedOf(await link.request("preview.open", { projectId, public: mode.kind === "public" }, PREVIEW_REQUEST_MS));
    } catch (err) {
      const code = (err as { code?: string }).code;
      throw new DeviceError(code === "EADDRINUSE" ? "device_limit" : "device_helper_failed", err instanceof Error ? err.message : String(err));
    }
    state.machineId = link.machineId;
    if (!opened || (mode.kind === "public") !== (opened.publicPort !== null)) {
      link.noteBadReply("preview.open", "malformed ports");
      throw new DeviceError("device_helper_failed", "The agent answered preview.open with a malformed reply");
    }
    const port = opened.port;
    // 凭证沿用落盘的那一份（第一次起才生成）：重起之后旧链接照样进得去
    const key = this.keyOf(projectId);
    if (key.mode !== mode.kind) this.saveKey(projectId, { ...key, mode: mode.kind });
    const nonce = key.nonce;
    const basePath = mode.kind === "public" ? "/" : `/preview/web/${encodeURIComponent(projectId)}/${nonce}/`;
    const { command, args, env } = devCommand(app, port, basePath);
    state.pathMode = mode.kind === "public" ? "stripped" : pathMode(app.framework);
    state.info = { ...state.info, appDir: app.appDir, framework: app.framework, port, nonce };
    if (mode.kind === "public") {
      state.gate = { host: mode.host, publicPort: opened.publicPort!, token: key.token ?? "" };
      // 落盘那一枚验过签、绑的就是这台机器 / 这个项目 / 这道闸、离过期还有一天以上 ⇒ 原样 arm（浏览器里的 cookie 照样有效）；
      // 否则签一枚绑 (机器, 项目, 闸端口) 的新 token ⇒ info.publicUrl
      await this.applyToken(projectId, state, this.stillGood(projectId, state) ? key.token! : null);
    } else {
      this.broadcastSession(projectId);
    }
    lap("open");

    // W2：走执行缝（dev server 也是租户工作负载 —— 跑的是租户仓里的任意 dev 脚本）；1-1 起经接入端起，await 即「起来了」
    let child: TenantChild;
    try {
      child = await tenantSpawn({ projectId }, command, args, {
        cwd: app.absDir,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        // NODE_ENV 必须强制 development：pm2 的 production 会泄漏进来，让 vite 的
        // plugin-react 禁用 Fast Refresh（无 $RefreshReg$ preamble）→ 与浏览器缓存的
        // dev 模块互撞白屏
        env: { ...process.env, ...env, NODE_ENV: "development", FORCE_COLOR: "0", BROWSER: "none" },
        // 3-4 review · 会话归机器：接入端退出（含 Studio 自己起的那种）/ 控制面失联都不收它，接入端重启后按落账认回 —— 母舰「Restart services」
        // 之后预览照旧在（从前 dev server 是 Studio 的 detached 子进程、按 pidfile 认领；1-3 起它是接入端的会话，没有这一条就随接入端一起死）
        persistent: true,
      }, undefined, { kind: "preview", projectId, port });
      // 1-3：dev server 是接入端的会话，链路断了不等于它退出 —— 断着就等接回，不当崩溃收摊（E3）；
      // 领头退了也先不 release：启动器型命令把服务留在进程组里，存活与收摊都还要经这个会话够到组里的成员
      makeResumable(child);
      child.holdRelease();
    } catch (err) {
      // 没起来：机器那一半（闸、端口、环回闸 —— 口没人听 ⇒ 接入端当场撤闸）由 ensure 的收场放掉（没有 pid 的那一支）
      throw new DeviceError("device_helper_failed", `Failed to start dev server command ${command}: ${err instanceof Error ? err.message : String(err)}`);
    }
    state.child = child;
    state.ch = child.ch; // 1-3：下一个 Studio 按它从接入端接回（pid 只是工作机上的号码，不再拿来探活）
    state.pid = child.pid ?? null;
    // pidfile 带全量会话元数据 —— 网关重启后 reconcileOnBoot 据此认领存活会话
    this.savePidfile(projectId, state);
    lap("spawn");

    const pushLog = (chunk: Buffer): void => {
      for (const line of chunk.toString().split("\n")) {
        if (!line.trim()) continue;
        state.logs.push(line);
        if (state.logs.length > LOG_RING_LINES) state.logs.splice(0, state.logs.length - LOG_RING_LINES);
      }
    };
    child.stdout?.on("data", pushLog);
    child.stderr?.on("data", pushLog);
    // **启动期的早退要当场认**（2026-09-18，Ethan 在 olaf369 /「方舟」撞到）：dev 命令自己死了之后
    // （那台是 `npm run dev` → `.tools/webnovel-preview.py` → `alembic upgrade head` 退 255），
    // 端口再也不会有人听 —— 从前照样空等满 `readyTimeoutMs`，面板那 45 秒里只有一个预留的空标签页
    // 在转圈，最后吐的还是一条「did not become ready within 45s」，把真正的报错埋在日志尾巴里。
    // 退出码记在这儿，下面与就绪探活竞速：谁先到算谁的。
    let exitRecord: ChildExit | null = null;
    const exitSoFar = (): ChildExit | null => exitRecord;
    let onEarlyExit: (() => void) | null = null;
    this.watchExit(projectId, state, child, (exit) => {
      exitRecord = exit;
      onEarlyExit?.();
    });

    const probePath = state.pathMode === "prefixed" ? basePath : "/";
    const startDeadline = Date.now() + this.options.readyTimeoutMs;
    const outcome = await Promise.race<StartOutcome>([
      waitForHttpReady(this.prober(projectId), probePath, this.options.readyTimeoutMs, () => exitSoFar() !== null).then(
        (ok): StartOutcome => (ok ? "ready" : "timeout"),
      ),
      new Promise<StartOutcome>((resolve) => {
        if (exitSoFar()) resolve("exited");
        else onEarlyExit = () => resolve("exited");
      }),
    ]);
    if (outcome !== "ready") {
      // 早退分两种，**按退出码分叉**（audit @ 800a9559 #1）：
      //  · 非零退出 / 被信号杀 ⇒ 明确的失败（方舟那条 `alembic upgrade head` 退 255），当场判死；
      //  · 正常退出 0 ⇒ 可能是「启动器型」命令（自己退、真 server 留在进程组里继续听），
      //    继续用**剩下的** readyTimeout 等它 listen。此前这里是一个 2 秒的短宽限，
      //    等于把「server 还要几秒才起来」的启动器一并判死 —— 旧码在这种形状上本来是成功的。
      const exit = exitSoFar();
      const launcherLike = outcome === "exited" && exit?.signal == null && exit?.code === 0;
      const remainingMs = Math.max(0, startDeadline - Date.now());
      const servingAnyway = launcherLike && remainingMs > 0 && (await waitForHttpReady(this.prober(projectId), probePath, remainingMs));
      if (!servingAnyway) {
        state.startExit = outcome === "exited";
        const tail = state.logs.slice(-12).join("\n");
        throw outcome === "exited"
          ? new DeviceError(startExitCode(exit, tail), `dev server exited during startup (${exitLabel(exit)}) without ever serving port ${port}\n${tail}`, { exitCode: exit?.code ?? null })
          : new DeviceError("device_helper_failed", `dev server did not become ready on port ${port} within ${this.options.readyTimeoutMs / 1000}s\n${tail}`);
      }
    }

    lap("listen");
    state.info = { ...state.info, status: "ready", error: undefined, errorCode: undefined, detail: undefined };
    state.lastUsedAt = this.options.now();
    this.broadcastSession(projectId);
    // T312 ② · 就绪行带 ms（ensure 进门起）、stages（各段之和 + rest = ms）与触发方；慢过 SLOW_READY_MS 附 dev 日志末几行（nonce 抹掉，同失败 WARN）
    const timing = state.timing;
    const readyMs = timing ? finalizeTiming(timing) : null;
    const slowTail = readyMs !== null && readyMs > SLOW_READY_MS ? state.logs.slice(-SLOW_READY_LOG_LINES).map((l) => l.split(nonce).join("<nonce>").slice(0, 200)) : null;
    // 日志只记门端口，不记带 token 的入口链接（token 只在 pidfile 与会话帧里）
    log.info("web session ready", {
      projectId, dir: app.appDir, framework: app.framework, port, pid: state.pid, ...(state.gate ? { publicPort: state.gate.publicPort } : {}),
      ...(timing && readyMs !== null ? { ms: readyMs, stages: timing.final, ...triggerFields(timing.trigger) } : {}),
      ...(slowTail ? { devLogTail: slowTail } : {}),
    });
    return state.info;
  }

  private async evictForSlot(projectId: string): Promise<void> {
    const active = [...this.sessions.entries()].filter(([pid]) => pid !== projectId);
    if (active.length < this.options.maxActiveSessions) return;
    // 公网会话也进 LRU 候选（Ethan 2026-10-07 拍板，取代 AUDIT 9939cf59 #1 的「只认显式 stop」）：浏览器经 relay（或直连）到工作机的闸，
    // Studio 看不到它的 viewer（恒 0），lastUsedAt 只在面板打开 / 起服务时刷新 —— 就按「最久没打开」让位。被停的那个
    // 公网链接随之失效，点 Start 再起；不让位的话 Space 里开过上限个预览、没人手动 Stop，之后每个项目都起不来。
    const victim = active
      .filter(([, s]) => s.viewers === 0 && !s.starting)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
    if (!victim) {
      throw new DeviceError("device_limit", `Dev server limit reached (${this.options.maxActiveSessions} concurrent) and all sessions are in use`);
    }
    log.info("evicting idle web session (LRU)", { projectId: victim[0] });
    await this.stopWithReason(victim[0], "lru_evict");
  }

  /** `pending`：工作机那一半（闸 / 端口）这一趟没关成（链路不在），记着、链路一上来就补关 —— 调用方据此说「预览已停、公网口稍后关」而不是「已关」。 */
  /** T312 ② · 显式停止带触发方（AI 的 `/internal/web-preview/stop`、用户的 `/web-preview/stop`、删项目），进 `web session terminated`。 */
  async stop(projectId: string, trigger: DeviceTrigger | null = null): Promise<{ pending: boolean }> {
    await this.stopWithReason(projectId, "stop", trigger);
    return { pending: this.pendingClose.has(projectId) };
  }

  /** T312 ② · 这一条请求经历的那一次起会话的分段（ensure / start 的 http 慢行挂它）；就绪或失败收场后带 rest。
   *  `since` = 请求进门时刻：那一次在它之前就已收场（ensure 直接交出早就 ready 的会话、或在认领未结处就拒了）⇒ null，
   *  不把几小时前那次起会话的分段挂到这一条慢行上。没起过 / 认领来的 ⇒ null。 */
  startStagesOf(projectId: string, since: number): Record<string, number> | null {
    const timing = this.sessions.get(projectId)?.timing;
    if (!timing || (timing.end !== null && timing.end < since)) return null;
    return { ...(timing.final ?? timing.stages) };
  }

  private async stopWithReason(projectId: string, reason: WebSessionTerminationReason, trigger: DeviceTrigger | null = null): Promise<void> {
    await this.reconciled; // 认领前 stop 会漏掉待收编的存活 server（no-op 后又被收编复活）
    const state = this.sessions.get(projectId);
    if (!state) return;
    // 没进程（机器那一半开了、dev server 没起来）：机器那一半照样放掉；有进程由 terminateState 先关闸再收
    const termination = state.pid ? this.terminateState(projectId, state, reason, trigger) : state.machineId ? this.closeOnMachine(projectId) : null;
    this.sessions.delete(projectId);
    this.broadcastSession(projectId);
    this.removePidfile(projectId);
    if (!termination) return;
    const done = termination.then(() => undefined, () => undefined);
    this.stopping.set(projectId, done);
    try {
      await termination;
    } finally {
      if (this.stopping.get(projectId) === done) this.stopping.delete(projectId);
    }
  }

  /**
   * Reset access（2026-10-23 Ethan：凭证只有这一下才换）：换掉这个项目的预览凭证，旧链接、旧 cookie 当场失效。
   *  - 公网会话在跑 ⇒ 重签一枚闸 token 再 arm（E13 ③）：旧链接 / 旧 cookie 立刻 403，已升级的 HMR 连接当场断，新链接进 `info.publicUrl` 并广播；
   *  - 经典会话在起 / 在跑 ⇒ 换 nonce、按新凭证重起 dev server（vite 的 base 路径里带 nonce）；
   *  - 没有会话（或起失败）⇒ 只换落盘的凭证，下一次起就用新的。
   * 新凭证先落盘、再动会话：半路断了，下一个 Studio 也不会按旧凭证认领（`doReconcile`）。回此刻的会话（没有 ⇒ null）。
   */
  async rotateLink(projectId: string, trigger: DeviceTrigger): Promise<WebSessionInfo | null> {
    if (!safePathSegment(projectId)) throw new DeviceError("device_helper_failed", `bad project id ${JSON.stringify(projectId)}`);
    if (this.deps.isMainProject?.(projectId)) throw new DeviceError("web_no_app", MAIN_PROJECT_NO_WEB_PREVIEW);
    // 认领还欠着 ⇒ 工作机上可能还有没认回的会话、它的闸还 arm 着旧 token：这时只换落盘的凭证就报成功是假的（review 2026-10-23 #4）
    await this.reconcile();
    if (this.reconcileOwed) throw new DeviceError("device_helper_failed", "The work machine has not confirmed which previews it is still running — try again in a moment");
    // 等这个项目静下来再判（post-ship review #1 / #3）：stop 在收摊（会话已删、preview.close 还没回）、会话在起（≤ readyTimeoutMs，不拦腰停）、
    // dev server 自己死了之后的收摊（会话留着 error 态、termination 在跑）都等完 —— 关闸失败只在收完之后才记进 pendingClose。
    // 每等完一样就从头再看，直到没有任何在途的事；取会话那一步与最后一次检查之间不再有 await，免得 stop 从缝里插进来。
    // termination 收完后仍挂在 state 上（error 态会话留着它），等过的那一个不再等第二次。
    let awaitedTermination: Promise<boolean> | null = null;
    for (;;) {
      const stopping = this.stopping.get(projectId);
      if (stopping) {
        await stopping;
        continue;
      }
      const inFlight = this.sessions.get(projectId);
      if (inFlight?.starting) {
        await inFlight.starting.catch(() => undefined);
        continue;
      }
      if (inFlight?.termination && inFlight.termination !== awaitedTermination) {
        awaitedTermination = inFlight.termination;
        await awaitedTermination.catch(() => undefined);
        continue;
      }
      break;
    }
    const state = this.sessions.get(projectId);
    const mode = this.storedKey(projectId)?.mode;
    const nonce = randomBytes(16).toString("hex");
    if (state?.gate && state.info.status === "ready") {
      // 先落新凭证（作废旧 token 与旧 nonce）：arm 半路断了，认领也不会再 arm 旧的。公网会话剥前缀起、dev server 不带 nonce，换 nonce 不用重起；
      // 同机接入端上它也能经经典能力路径打开：先换会话里的 nonce（新请求按旧 nonce 404），再把经那条路放进来的连接（响应流、已升级与还在等上游的 WS）全断
      this.saveKey(projectId, { nonce, ...(mode ? { mode } : {}) });
      state.info = { ...state.info, nonce };
      for (const cut of [...(this.nonceLinks.get(projectId) ?? [])]) cut();
      await this.applyToken(projectId, state, null);
      log.info("web preview access reset", { projectId, publicPort: state.gate.publicPort });
      return state.info;
    }
    this.saveKey(projectId, { nonce, ...(mode ? { mode } : {}) });
    const live = !!state && state.info.status !== "error";
    log.info("web preview access reset", { projectId, restart: live });
    if (!live) {
      // 闸该关没关成（链路不在）：它还 arm 着旧 token，旧链接照样进得去 —— 补关一次，还关不成就报错，不报成功
      if (this.pendingClose.has(projectId)) await this.closeOnMachine(projectId);
      if (this.pendingClose.has(projectId)) throw new DeviceError("device_helper_failed", "The work machine still holds this preview's gate and cannot be reached — try again in a moment");
      return state?.info ?? null;
    }
    await this.stopWithReason(projectId, "rotate", trigger);
    return this.ensure(projectId, trigger);
  }

  /** 把一枚 token 交给闸（`null` ⇒ 签一枚新的：首次、换 token、过期重签同一条路）：arm 成功才换 `info.publicUrl`、落凭证与 pidfile、广播。 */
  private async applyToken(projectId: string, state: WebSessionState, token: string | null): Promise<void> {
    const gate = state.gate!;
    const link = agentLinkFor({ projectId });
    const next = token ?? this.deps.gateTokens!.mint({ m: link.machineId, p: projectId, port: gate.publicPort });
    await link.request("preview.arm", { projectId, token: next }, PREVIEW_REQUEST_MS);
    gate.token = next;
    this.saveKey(projectId, { ...this.keyOf(projectId), token: next });
    const dom = this.deps.publicDomain;
    const publicUrl = dom ? previewDomainUrl(dom.tenant, dom.base, gate.publicPort, next) : previewPublicUrl(gate.host, gate.publicPort, next);
    state.info = { ...state.info, publicUrl, publicPort: gate.publicPort };
    this.savePidfile(projectId, state);
    this.broadcastSession(projectId);
  }

  /**
   * 5-2（R1-5 的 Studio 一侧）· 这台机器上开着的公网预览：链路（重）起来时按原 token 再 arm 一次（还好用 ⇒ 链接不变；闸本来就 arm 着 ⇒ 幂等），
   * 快过期 / 验不过 ⇒ 重签。从前只在开机认领时 arm，接入端换了 / 重启了之后闸是空的、每条公网链接都 403，直到有人重开预览。唯一一处。
   */
  private async rearmGates(machineId: string): Promise<void> {
    for (const [projectId, state] of this.sessions) {
      if (!state.gate || state.info.status !== "ready" || state.machineId !== machineId) continue;
      await this.applyToken(projectId, state, this.stillGood(projectId, state) ? state.gate.token : null).catch((err: unknown) =>
        log.warn("cannot re-arm the public preview gate after the agent came back", { projectId, publicPort: state.gate?.publicPort, err: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  /** 此刻 arm 着的那一枚还能接着用吗：验得过签、绑的就是这台机器 / 这个项目 / 这道闸、离过期还有一天以上。 */
  private stillGood(projectId: string, state: WebSessionState): boolean {
    const gate = state.gate;
    const claims = gate && state.machineId ? this.deps.gateTokens?.verify(gate.token, { m: state.machineId, p: projectId, port: gate.publicPort }) : null;
    return !!claims && claims.exp - Date.now() > GATE_TOKEN_RENEW_MS;
  }

  /** pidfile = 这个会话的锚（下一个 Studio 据此认领）；还没 pid 的会话不落。 */
  private savePidfile(projectId: string, state: WebSessionState): void {
    if (!state.pid) return;
    this.writePidfile(projectId, {
      pid: state.pid,
      port: state.info.port,
      projectId,
      appDir: state.info.appDir,
      framework: state.info.framework,
      pathMode: state.pathMode,
      nonce: state.info.nonce,
      startedAt: state.info.startedAt,
      ch: state.ch,
      trigger: state.startedBy, // T324 · 认领后失败 WARN 仍写得出谁开的
      ...(Object.keys(state.proxyFailures).length ? { proxyFailures: state.proxyFailures } : {}), // T324 · 账跨重启
      ...(state.gate ? { publicUrl: state.info.publicUrl, publicPort: state.gate.publicPort, publicToken: state.gate.token } : {}),
    });
  }

  /**
   * 放掉这个项目在工作机上的那一半（闸、回环端口；环回闸由接入端按「口还有没有人听」撤 —— 杀不死的 dev server 闸留着）；回还攥着闸的口。
   * 幂等。发不出去（链路不在 / 接入端太老）⇒ 记进 `pendingClose`、回 []，工作机的链路一上来就补发（构造函数里挂的 `onAgentUp`）——
   * 从前是「等下一个 Studio 按 preview.list 收掉」：这个 Studio 活着、链路眨一下眼，闸就一直 arm 着一枚 7 天的 token。
   */
  private async closeOnMachine(projectId: string): Promise<number[]> {
    try {
      const held = previewHeldOf(await agentLinkFor({ projectId }).request("preview.close", { projectId }, PREVIEW_REQUEST_MS)) ?? [];
      this.pendingClose.delete(projectId);
      return held;
    } catch (err) {
      this.pendingClose.add(projectId);
      log.warn("cannot close the preview on its work machine; will retry when its agent reconnects", { projectId, err: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }

  /** 就绪探活只能在 dev server 所在的机器上做：经接入端 GET 一次，< 500 算起来了（判据同从前）；连不上 / 坏回执 ⇒ 没起来。 */
  private prober(projectId: string): (path: string) => Promise<boolean> {
    return async (path) => {
      try {
        const status = previewProbeStatusOf(await agentLinkFor({ projectId }).request("preview.probe", { projectId, path }, PREVIEW_REQUEST_MS));
        return typeof status === "number" && status < 500;
      } catch {
        return false;
      }
    };
  }

  async disposeProject(projectId: string): Promise<void> {
    await this.stop(projectId, { source: "internal", user: null, connId: null, via: "project-dispose" });
    // 项目删了凭证跟着删：同名项目再建时不沿用旧链接
    if (safePathSegment(projectId)) rmSync(join(this.keyDir(), `${projectId}.json`), { force: true });
  }

  /** 优雅关停：**不杀 dev server、不关闸**（dev server 是接入端的会话、闸在接入端里，都比 Studio 活得长：控制面重启期间公网预览照常；
   *  pidfile 在，重启后 reconcileOnBoot 按 `preview.list` 认领）。真要清场走 stop()/disposeProject()。 */
  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    this.offAgentUp();
    // 1-3：句柄的 exit 监听先摘掉 —— 接下来接入端面收摊、链路关掉，那不是 dev server 退出，不许当崩溃收摊（下一个 Studio 按 pidfile 接回）
    for (const s of this.sessions.values()) s.child?.removeAllListeners("exit");
  }

  touch(projectId: string): void {
    const state = this.sessions.get(projectId);
    if (state) state.lastUsedAt = this.options.now();
  }

  /**
   * 代理用：一条经经典能力路径放行的连接从此刻起归这个项目（Reset Access 换 nonce 时 `cut` 被调用）。回注销函数，连接结束时调；
   * 注销后再 cut 不到它。登记要在放行那一刻、不是上游应答之后：还在等上游的 WS 升级、正在流的响应也要断得到（post-ship review #2）。
   */
  admitNonceLink(projectId: string, cut: () => void): () => void {
    const links = this.nonceLinks.get(projectId) ?? new Set<() => void>();
    links.add(cut);
    this.nonceLinks.set(projectId, links);
    return () => {
      const current = this.nonceLinks.get(projectId);
      if (!current) return;
      current.delete(cut);
      if (current.size === 0) this.nonceLinks.delete(projectId);
    };
  }

  viewerAttached(projectId: string): void {
    const state = this.sessions.get(projectId);
    if (state) {
      state.viewers += 1;
      state.lastUsedAt = this.options.now();
    }
  }

  viewerDetached(projectId: string): void {
    const state = this.sessions.get(projectId);
    if (state) {
      state.viewers = Math.max(0, state.viewers - 1);
      state.lastUsedAt = this.options.now();
    }
  }

  private reaping = false;

  private reapIdle(): void {
    if (this.reaping) return; // 上一拍还在等接入端读数：不叠加
    this.reaping = true;
    void this.reapTick().finally(() => (this.reaping = false));
  }

  private async reapTick(): Promise<void> {
    const now = this.options.now();
    for (const [projectId, state] of [...this.sessions]) {
      if (this.sessions.get(projectId) !== state) continue;
      // 死亡巡检：被收编的会话没有 child exit 监听 —— 靠这里发现进程没了（自杀/崩溃）。
      // 判据与 ensure()/adopt 同口径：组里还有人在服务就不算死（启动器型命令的后代）。
      if (state.info.status === "ready" && state.pid && !(await targetAlive(state.child))) {
        log.info("web session process gone; marking error", { projectId, pid: state.pid });
        state.info = { ...state.info, status: "error", error: "dev server exited" };
        this.removePidfile(projectId);
        this.broadcastSession(projectId);
        void this.terminateState(projectId, state, "process_exit");
        continue;
      }
      if (state.viewers > 0 || state.starting) continue;
      if (state.info.publicUrl) continue; // 公网会话不闲置回收（Studio 看不到它的 viewer；链接是发给别人的，闲置不等于不再需要）；只在满槽时按 LRU 让位（evictForSlot）
      if (now - state.lastUsedAt < this.options.idleReapMs) continue;
      log.info("reaping idle web session", { projectId, idleMinutes: Math.round((now - state.lastUsedAt) / 60_000) });
      void this.stopWithReason(projectId, "idle_reap");
    }
  }

  private terminateState(
    projectId: string,
    state: WebSessionState,
    reason: WebSessionTerminationReason,
    trigger: DeviceTrigger | null = null,
  ): Promise<boolean> {
    if (state.termination) return state.termination;
    const pid = state.pid;
    const port = state.info.port;
    const startedAt = state.info.startedAt;
    const proxyFailures = state.proxyFailures;
    // T324 · 收摊即切断这段会话的在途请求（与 Reset Access 同一条切断登记）：它们随 dev server 一起走，不算上游失败。
    // 不切的话，被客户端背压停住的响应会在终局行写完之后才空闲超时，那一笔就没地方记了（grade#2 A2）
    for (const cut of [...(this.nonceLinks.get(projectId) ?? [])]) cut();
    state.termination = (async () => {
      const held = await this.closeOnMachine(projectId); // 先关闸：收摊期间不再放新请求进来，公网端口立刻可复用（环回闸等口放了才撤）
      if (!pid) return false;
      const ended = await killGroupEscalating(
        pid,
        { projectId, port, reason },
        this.options.processOps,
        this.options.killEscalationMs,
        this.options.killVerifyMs,
        state.child,
      );
      if (!ended) {
        // W9（决议 43 ③，review #1 [4]）：杀不死 ⇒ 口还被占着，环回闸**留着**（接入端按「口还有没有人听」判，撤了就是把活 dev server 亮给同机别的单元）
        log.warn("dev server survived kill; keeping its loopback fence", { projectId, port, pid, reason, held });
        return false;
      }
      state.child?.release(); // 1-3：组里没人了，接入端可以忘掉这个会话
      await this.closeOnMachine(projectId); // 进程确认死了、口放了 ⇒ 接入端这一下就撤环回闸
      log.info("web session terminated", {
        projectId,
        port,
        pid,
        reason,
        lifetimeMs: Math.max(0, this.options.now() - startedAt),
        ...(Object.keys(proxyFailures).length ? { proxyFailures } : {}), // T324 · 这段会话里反代失败了几次（按 err 文案）；0 不带
        ...triggerFields(trigger), // T312 ② · 谁停的（显式 stop / ensure 判死带；回收、超时这类自发的不带）
      });
      return true;
    })();
    return state.termination;
  }
}

/** 进程组 TERM → 3s → KILL（dev server 会带 esbuild 等子进程，detached 后同组）。 */
async function killGroupEscalating(
  pid: number,
  context: { projectId: string | null; port: number | null; reason: string },
  ops: WebPreviewProcessOps,
  escalationMs: number,
  verifyMs: number,
  child: TenantChild | null = null,
): Promise<boolean> {
  const projectId = context.projectId;
  if (!(await targetAlive(child))) {
    child?.release();
    return true;
  }
  signalTarget(pid, "SIGTERM", projectId, child, context.reason);
  if (await waitForTargetGone(escalationMs, ops, child)) return true;
  signalTarget(pid, "SIGKILL", projectId, child, context.reason);
  if (await waitForTargetGone(verifyMs, ops, child)) return true;
  log.warn("web session process survived SIGKILL", {
    ...context,
    pid,
    stage: "SIGKILL",
  });
  return false;
}

/** 有句柄（本进程起的 / 按 ch 接回的，含领头已退、还留着的）⇒ 经接入端对整棵树发（接入端在发之前留痕，Studio 账本也记一笔）；没有句柄 ⇒ 够不着，不发。 */
function signalTarget(pid: number, signal: NodeJS.Signals, projectId: string | null, child: TenantChild | null = null, why = "stop"): void {
  if (child) killTenant(child, signal, { source: "web_preview_stop", reason: `web preview session stop: ${why}`, pids: [pid], pgids: [pid], projectId });
}

/**
 * 存活：有句柄 ⇒ 领头还在就活着；领头已退（启动器型命令）⇒ 问接入端组里还有没有成员（`groupAlive`，接入端在工作机上读进程表）。
 * 没有确定答复 —— 链路断着、问的途中断了、超时 ⇒ 够不着是「不知道」不是「没了」，当活着（外审 P2 #3 与复审 P2 #1，与开机认领同一条规矩）。
 * 没有句柄 ⇒ 够不着，当作不在（1-3 起 Studio 不按 pid 探活）。
 */
async function targetAlive(child: TenantChild | null): Promise<boolean> {
  if (!child) return false;
  if (!child.settled) return true;
  return (await child.groupAlive()) ?? true;
}

async function waitForTargetGone(timeoutMs: number, ops: WebPreviewProcessOps, child: TenantChild | null): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while ((await targetAlive(child)) && Date.now() < deadline) {
    await ops.sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  }
  return !(await targetAlive(child));
}

/** `stop()` 为真就提前收工（进程已经死了就别再空转探活到期限）。探活本身经接入端（`prober`：dev server 所在的机器上 GET 一次）。 */
function waitForHttpReady(probe: (path: string) => Promise<boolean>, path: string, timeoutMs: number, stop?: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      if (stop?.()) return false;
      if (await probe(path)) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  })();
}
