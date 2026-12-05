/**
 * 接入端协议 v1 的帧类型与形状校验 —— Studio 侧客户端与工作机接入端的**唯一共同依赖**。
 * 正本见 `client/agent/PROTOCOL.md`。这里只放类型、常量、通道 id 规则与逐种帧的形状校验；
 * 不放任何机制（起进程、文件、连接），那些各在两端自己的包里。
 *
 * 纪律：
 * - 零依赖，纯函数：两端都能 import，agent 包不许 import `server/src`（C14）。只引本包里同样纯的模块（`host-stats.ts` 的读数校验）。
 * - 校验先于业务（威胁模型 §4）：任何一端收到一行，先 `parseFrame`，形状不对整帧丢弃，不断连接。
 * - 新增帧 = 加校验条目（`SHAPES`：运行时的唯一判据；类型只给两端真用到的帧写）+ PROTOCOL.md + 在 `capabilities` 里声明；不改 `AGENT_PROTOCOL_VERSION`。
 */

import { hostStatsOf } from "./host-stats.js";

export const AGENT_PROTOCOL_VERSION = 1 as const;

/** 帧上限（含 base64），超过 ⇒ `E2BIG` 回执，不断连接。 */
export const FRAME_MAX_BYTES = 16 * 1024 * 1024;
/** 心跳间隔与判断线的连续未应答次数（D16：15 s × 3 = 45 s）。 */
export const HEARTBEAT_MS = 15_000;
export const HEARTBEAT_MISSES = 3;
/**
 * 心跳间隔的唯一读法（3-1；冒烟经 `GENKIAI_AGENT_HEARTBEAT_MS` 压短，生产不设 = HEARTBEAT_MS）。两端各读各的环境、各自执行（FrameLink 的 `heartbeat`）：
 * 任何来帧都算对方活着，连续 HEARTBEAT_MISSES 个间隔一帧没来就关 —— 半开的 TCP（对端消失、没有 FIN / RST）就是靠它发现的。
 */
export function heartbeatMs(env: Readonly<Record<string, string | undefined>>): number {
  const n = Number((env["GENKIAI_AGENT_HEARTBEAT_MS"] ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : HEARTBEAT_MS;
}
/**
 * 控制面不可达时接入端替会话攒输出与回调的上限（D16）：先到者为准。输出按会话量（一个会话攒满 ⇒ 收掉它记 `ECTRLGONE`，持久会话只丢超出的输出）；
 * 攒着的回调按机器量（接入端里一只账本：条数与正文字节都有顶，满了新回调当场 503 `ECTRLGONE`）。
 */
export const DISCONNECT_WINDOW_MS = 10 * 60_000;
export const DISCONNECT_BUFFER_BYTES = 64 * 1024 * 1024;
/** D16 字节上限的唯一读法（冒烟经 `GENKIAI_AGENT_DISCONNECT_BYTES` 压小；生产不设 = DISCONNECT_BUFFER_BYTES）：proc 的会话缓冲与 cb 的回调账本都经这里。 */
export function disconnectBufferBytes(env: Readonly<Record<string, string | undefined>>): number {
  const n = Number((env["GENKIAI_AGENT_DISCONNECT_BYTES"] ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DISCONNECT_BUFFER_BYTES;
}
/**
 * D16 窗口的唯一读法（冒烟经 `GENKIAI_AGENT_DISCONNECT_WINDOW_MS` 压短；生产不设 = DISCONNECT_WINDOW_MS）。接入端的会话收尾（proc）、
 * 攒着的回调（cb）与 Studio 的「工作机失去控制面」计时（2-3，agent-client/boot.ts）都经这里。
 * - 两端**各读各的环境**：Studio 自己起的本机接入端继承 Studio 的环境；外面托管的（`STUDIO_AGENT_SPAWN=0`：pm2 / systemd）与远程工作机上的
 *   接入端读它自己的 —— 要压短窗口，两边的环境都得设。
 * - 两端**各按自己的时钟**：谁发现断线（连接关闭，或心跳判断线）谁开表，两端的起点可以差出一个判断线的时长。跟着窗口走的 Studio 侧时限
 *   因此一律是「窗口 + 余量」（`linkGraceMs`），不拿窗口本身去赌两端同时到点。
 */
export function disconnectWindowMs(env: Readonly<Record<string, string | undefined>>): number {
  const n = Number((env["GENKIAI_AGENT_DISCONNECT_WINDOW_MS"] ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DISCONNECT_WINDOW_MS;
}
/**
 * Studio 侧跟着 D16 窗口走的时限的余量 —— 只在这里（2-5 review）。用它的两处：可接回句柄等链路回来的上限（engine/exec.ts `makeResumable`：
 * 让接入端先按自己的时钟收掉会话、Studio 接回时看到 `ECTRLGONE`，而不是自己先放弃）；cb 去重表记着处理过的 key 的时长（agent-client/cb-dedupe.ts，
 * 从处理完算：接入端在它的窗口内补发的同一个 key 必须还认得）。盖的是两端发现断线的时刻差（心跳判断线：最后一帧之后至多
 * (HEARTBEAT_MISSES + 1) × HEARTBEAT_MS = 60 s）、处理完到接入端开始攒的那一段、以及重连后补发送达的路上时间。
 */
export const LINK_WINDOW_MARGIN_MS = 5 * 60_000;
export function linkGraceMs(env: Readonly<Record<string, string | undefined>>): number {
  return disconnectWindowMs(env) + LINK_WINDOW_MARGIN_MS;
}
/** 回调速率上限（威胁模型 S5 / S15）。 */
export const CB_RATE_PER_MACHINE = 50;
export const CB_RATE_PER_SESSION = 20;
/**
 * 2-5 · 一帧里正文（base64 解开后）的上限，按帧种类（威胁模型 S5）：发的一端按它切块 / 截断，Studio 收到在分发之前按它量（`AgentLinkHost`
 * 一处；fs.read 回执另按「不超过这次请求的 length」量，在 AgentFs）。cb.request = 席位的一个 HTTP 请求正文（接入端本地端点超了回 413）；
 * proc.out = 一段输出（接入端按它切块）。
 */
export const CB_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const PROC_OUT_FRAME_MAX_BYTES = 1024 * 1024;

/** 机器 id：小写字母数字与连字符；母舰固定 `local`。 */
export const MACHINE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * 单元名 `gk-<p|s|d>-<n>`（项目 / Assistant / 域；n ∈ [1, 9999]）—— 这个形状只此一份：下面的 `parseUnitName`（两端都用它）按它切，3-6 起 CDP 网关
 * token 的 ns、`cloak.admit` 回执里的 `unit` 也按它验。单元的号段、本地目录根、负载归属的切法也只在这里（从前 Studio registry.ts 与接入端 units.ts 各一份）。
 */
export const UNIT_NAME_RE = /^gk-([psd])-([1-9]\d{0,3})$/;
/** 单元的三种：项目 `p`、Assistant（员工）`s`、共享域 `d`。 */
export type UnitKind = "p" | "s" | "d";
/** uid / gid 段：uid = gid = UNIT_UID_BASE + n，n ∈ [1, UNIT_NUM_MAX] —— 与 root 助手 genkiai-unit-admin / genkiai-seat-run / genkiai-preview-fw 逐字相等（守卫对账）。 */
export const UNIT_UID_BASE = 30000;
export const UNIT_NUM_MAX = 9999;
/** 单元的本地缓存 / 临时区根（决议 29 ④；每个单元 `<根>/<用户名>` 0700）：与 genkiai-unit-admin 的 LOCAL_CACHE / LOCAL_TMP 逐字相等（守卫对账）。 */
export const UNIT_LOCAL_CACHE_BASE = "/var/cache/genkiai-units";
export const UNIT_LOCAL_TMP_BASE = "/var/tmp/genkiai-units";
/** `gk-<kind>-<n>` → { kind, num }；不是这个形状 ⇒ null。 */
export function parseUnitName(name: string): { kind: UnitKind; num: number } | null {
  const m = UNIT_NAME_RE.exec(name);
  return m ? { kind: m[1] as UnitKind, num: Number(m[2]) } : null;
}
/**
 * 负载归属（`proc.spawn.ctx.projectId` = Studio 的 TenantCtx.projectId）→ 单元的那一半：项目 id ⇒ `p`、`staff:<id>` ⇒ `s`；实例级负载 `instance:*` /
 * `cli-login:*`（决议 21：以平台身份直跑，没有单元）⇒ "platform"；空 ⇒ null。Studio 的登记表、席位 token、接入端选席位身份都按这一份切。
 */
export function workloadUnitOf(projectId: string | null | undefined): { kind: "p" | "s"; id: string } | "platform" | null {
  if (!projectId) return null;
  if (projectId.startsWith("instance:") || projectId.startsWith("cli-login:")) return "platform";
  return projectId.startsWith("staff:") ? { kind: "s", id: projectId.slice("staff:".length) } : { kind: "p", id: projectId };
}
/**
 * 固定席位用户（`STUDIO_EXEC_USER`，工作机的事实）：没设 / 等于跑这段代码的用户 `me`（母舰 / 开发态）⇒ null；不是用户名的形状 ⇒ 抛。
 * Studio（units/identity.ts `seatUser`）与接入端（seat.ts `seatHostFromEnv`）都按这一份读，各自给 `me`（本模块不碰 node 内建）。
 */
export function fixedSeatUser(raw: string | undefined, me: string): string | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(v)) throw new Error(`STUDIO_EXEC_USER="${v}" is not a valid user name`);
  return v === me ? null : v;
}
/**
 * 保留给「与 Studio 同一台机器上的接入端」的机器 id（母舰、旧形态 Space、冒烟的回环远程模式）。3-1 起它是一条判据，不只是一个名字：
 * **机器 id 是 `local` ⟺ 接入端与 Studio 同机**（`isRemoteMachine`）—— 控制面自己的路径能不能交给 / 替这台机器碰（威胁模型 S1）只看它，
 * 不看连接是 unix 还是 ws。所以远程入口上只有回环对端认领得了它（agent-client/server.ts）。
 */
export const LOCAL_MACHINE_ID = "local";
export function isRemoteMachine(id: MachineId): boolean {
  return id !== LOCAL_MACHINE_ID;
}
/**
 * 4-1 · RFC1918 私网 IPv4（10/8、172.16/12、192.168/16，每段 0–255）：控制机的接入端入口只许绑它（或 127.0.0.1 —— 冒烟 / 回环远程模式）。
 * 判据只此一处：Studio 的 `agent-client/boot.ts` `agentListenFromEnv`（写别的 ⇒ 拒启）与控制机槽位表 `client/scripts/host/control/slot-registry.mjs`
 *（表里记的私网 IP、adopt 时 env 里的入口主机）都 import 它 —— 正向判据，不是「0.0.0.0 / :: / *」的拼写黑名单（`0:9101`、`[::0]`、主机名都过不了）。
 * 4-2 · relay 不能 import 本包（standalone）：`relay/src/tenant-host-userdata.ts` 有一份**逐字相同**的副本（下面三条语句），`smoke:provision-split` 对拍两份文本。
 */
const RFC1918_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const RFC1918_RE = new RegExp(`^(?:10(?:\\.${RFC1918_OCTET}){3}|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.${RFC1918_OCTET}){2}|192\\.168(?:\\.${RFC1918_OCTET}){2})$`);
export function isPrivateIpv4(host: string): boolean {
  return RFC1918_RE.test(host);
}
/** 通道 id = `<机器 id>/<24 位十六进制>`：会话、watch、隧道共用一套；前缀让多机形态无需改协议。 */
export const CHANNEL_ID_RE = /^([a-z][a-z0-9-]{0,31})\/([0-9a-f]{24})$/;

export type MachineId = string;
export type ChannelId = string;
export type Fd = 1 | 2;
/** JSON 对象键只能是字符串：两个 fd 的偏移表。 */
export type FdOffsets = { "1": number; "2": number };

/** 协议错误码；errno 名（ENOENT / EACCES …）原样透传，不在这里枚举。 */
export type ProtocolErrorCode = "EUNREACHABLE" | "ECTRLGONE" | "EVERSION" | "EAUTH" | "ECONFIG" | "ELIMIT" | "E2BIG" | "EBADFRAME";

// ─── 握手 ─────────────────────────────────────────────────────────────────

/** 机器的基本面（`machine.info` 回的就是这些）。 */
export interface HostInfo { hostname: string; arch: string; publicIp: string | null }
/** hello 里的机器：基本面 + 只在 hello 里报的事实（1-8 / 2-7 / 3-6）。除了 `cloakGateway`（没起网关就不报）全都必须在 —— 形状要求，缺一个整帧丢。 */
export interface HelloHost extends HostInfo { roots: HostRoots; agentDir: string; node: string; isolation: boolean; cloakGateway?: CloakGatewayAddress }
/**
 * `hello.host.isolation`（3-6）：这台机器的租户 uid 隔离开关（接入端 `config.isolation`：fs 助手与席位进程按目录属主换单元身份）。隔离是**工作机的
 * 事实**（租户机布局、席位用户、保险库都在那里），Studio 的 `STUDIO_UID_ISOLATION` 只是它对工作机的假设：两边必须一致 —— Studio 在 hello 时对拍
 *（`AgentServer` 的 `isolationMismatch`，判据一处），不符 ⇒ `ECONFIG` 拒链路，不静默按自己那一半走。
 */
/**
 * `hello.host.cloakGateway`（3-6）：这台机器上接入端起的 CDP 网关听在哪（回环地址 + 端口）—— 席位 env 里的 `CLOAK_HOST` / `CLOAK_PORT` 按它填
 *（Studio 侧 `cloak-gateway.ts` `seatEnvFor`），token 仍由控制面签。没报 = 这台机器没起网关（接入端环境里没有 `STUDIO_CLOAK_GATEWAY_PORT`：母舰 / 开发态），
 * Studio 就不追加 CLOAK_* —— 席位按自己环境里的地址直连（与 3-5 之前逐字相同）。
 */
export interface CloakGatewayAddress { host: string; port: number }

/**
 * `hello.host.agentDir` / `hello.host.node`（2-7）：接入端包在这台机器上的根目录（`genkiai-agent.js` 往上两级）与接入端自己跑在哪个 node 上。
 * 为什么要报：席位侧工具（MCP config 里的 ask-user-server、PATH 里的 `genkiai-*` 命令行）跟接入端包走，不跟 Studio 的发布树走 —— 拆分形态下
 * Studio 的 `serverRoot` 在控制机上，工作机上根本没有这棵树；node 也只能用工作机自己的。Studio 按 `AGENT_PACKAGE_LAYOUT` 拼
 *（`agent-client/machine-path.ts` 的 `seatToolPaths`），不按自己的布局猜。
 */
export const AGENT_PACKAGE_LAYOUT = {
  /** 接入端本体（单文件 esbuild 产物）。 */
  entry: "dist/genkiai-agent.js",
  /** ask-user MCP server（连同 MCP sdk / zod / shared 捆成一个文件）。 */
  askUserServer: "dist/ask-user-server.mjs",
  /** 席位 PATH 最前面那一格：`genkiai-*` 命令行、`sudo` / `xcodebuild` 垫片。 */
  bin: "bin",
  /** 包的版本戳（`{package, version, sha, dirty}`）与文件清单（每个文件的 sha256，4-4 的签名对象）。 */
  version: "dist/version.json",
  manifest: "dist/manifest.json",
} as const;

/**
 * `hello.host.roots`（1-8）：接入端配置里**每一种**根在这台机器上的绝对目录。键 = 根的种类（不带 id；`lib-public` 的四个固定 id 各算一种），
 * 值 = 机器上的绝对路径（规整过：见 isMachineAbsPath）；没配的根不报。
 * 为什么要报：Studio 交给 CLI 的机器路径（cwd、`--add-dir`、`--mcp-config`、`--settings`、路径型环境变量）要按**这台机器**的布局拼
 *（Studio 侧 `agent-client/machine-path.ts` 的 `machinePath`），不能按 Studio 自己的布局推 —— 拆分形态下两边的布局可以不同。
 * 方向只有一个：接入端报根，Studio 拿它拼给这台机器上的进程用；Studio 碰文件照旧只说根名 + 相对路径（§4.2 / §6 不变）。
 */
export const HOST_ROOT_NAMES = [
  "projects", "staff", "shared", "units", "tmp", "lib-skills", "lib-mcp", "uploads", "library", "skills",
  "lib-public/skills", "lib-public/mcp", "lib-public/legacy-skills", "lib-public/legacy-mcp",
] as const;
export type HostRootName = (typeof HOST_ROOT_NAMES)[number];
export type HostRoots = Partial<Record<HostRootName, string>>;
/**
 * 每一种根在接入端这一侧的配置（1-8 review nit：从前接入端 config.ts、hostRootsOf、Studio 的 local-agent.ts 各列一遍）：覆盖它的环境变量、
 * 从 `GENKIAI_TENANT_ROOT` 推的标准布局（null = 不从租户根推：uploads / 旧根在 Studio 的 dataDir 下，tmp 缺省是 `/var/tmp/genkiai-units`）。
 * 接入端 loadConfig 按它读、Studio 起本机接入端时按它写 —— 两边一张表（Studio 侧「Studio 的配置 → 哪个目录」那一半在 units/fs.ts 的 ROOT_SOURCES）。
 */
export const HOST_ROOT_SPEC: Readonly<Record<HostRootName, { env: string; layout: readonly string[] | null }>> = {
  projects: { env: "GENKIAI_AGENT_PROJECTS_ROOT", layout: ["projects"] },
  staff: { env: "GENKIAI_AGENT_STAFF_ROOT", layout: ["staff"] },
  shared: { env: "GENKIAI_AGENT_SHARED_ROOT", layout: ["shared"] },
  units: { env: "GENKIAI_AGENT_UNITS_ROOT", layout: ["units"] },
  tmp: { env: "GENKIAI_AGENT_TMP_ROOT", layout: null },
  "lib-skills": { env: "GENKIAI_AGENT_LIB_SKILLS_ROOT", layout: ["library-custom", "skills", "units"] },
  "lib-mcp": { env: "GENKIAI_AGENT_LIB_MCP_ROOT", layout: ["library-custom", "mcp", "units"] },
  uploads: { env: "GENKIAI_AGENT_UPLOADS_ROOT", layout: null },
  library: { env: "GENKIAI_AGENT_LIBRARY_ROOT", layout: ["library"] },
  skills: { env: "GENKIAI_AGENT_SKILLS_ROOT", layout: ["skills"] },
  "lib-public/skills": { env: "GENKIAI_AGENT_LIB_PUBLIC_SKILLS_ROOT", layout: ["library-custom", "skills"] },
  "lib-public/mcp": { env: "GENKIAI_AGENT_LIB_PUBLIC_MCP_ROOT", layout: ["library-custom", "mcp"] },
  "lib-public/legacy-skills": { env: "GENKIAI_AGENT_LIB_PUBLIC_LEGACY_SKILLS_ROOT", layout: null },
  "lib-public/legacy-mcp": { env: "GENKIAI_AGENT_LIB_PUBLIC_LEGACY_MCP_ROOT", layout: null },
};
/** hello 里 roots 的条数上限（S5：回复有界）；比已知种类多留余量，新接入端多报的种类老 Studio 忽略、不拒整帧。 */
export const HOST_ROOTS_MAX = 32;
/** 机器上的绝对路径的形状：`/` 开头、≤ 4096、无 NUL、无空段 / `.` / `..` 段、不以 `/` 结尾（根 `/` 本身除外）—— 两端拼路径不再各自规整。 */
export function isMachineAbsPath(v: unknown): v is string {
  if (typeof v !== "string" || !v.startsWith("/") || v.length > 4096 || v.includes("\0")) return false;
  if (v === "/") return true;
  return v.slice(1).split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * `hello.conn`（3-1）：这条连接在接入端那一侧的代次 —— `boot` = 接入端进程起来的时刻（ms），`seq` = 这个进程第几次拨号（从 1 起）。
 * 同一台机器已有一条活链路时，新连接只有**更新**（`connNewer`）才顶掉它：同一个接入端重连（旧的 TCP 半开、Studio 还没发现）seq 更大 ⇒ 顶替；
 * 接入端重启 boot 更大 ⇒ 顶替；两个进程拿着同一枚 token（克隆的机器、托管配置起了两份）⇒ 后起的那个赢，先起的那个每次重拨都被 `EBUSY`
 * 拒掉、按退避重试，不再两边互相顶替没完没了。hello 必须带它（形状要求，缺了整帧丢）。
 */
export interface HelloConn { boot: number; seq: number }
/** hello.agent.sha 的形状：打包那一刻的 git 短 sha（空串 = 构建机上不知道）。 */
const AGENT_BUILD_SHA_RE = /^[0-9a-f]{0,40}$/;
export function connNewer(a: HelloConn, b: HelloConn): boolean {
  return a.boot !== b.boot ? a.boot > b.boot : a.seq > b.seq;
}

/**
 * 机器身份（3-1，D23 / E17）。连接证明它是哪台机器，hello 只报名字、不再带 token：
 * - unix：socket 文件的权限（0600、属主同一用户）⇒ 只可能是 `local`；
 * - ws：WebSocket 升级请求的 `Authorization: Bearer <机器 token>`，Studio 在**接受升级之前**按控制面数据目录里的机器表查出机器 id
 *   （查不到 ⇒ 401，连接根本建不起来）；hello 里的 `machine.id` 必须等于它。
 * 机器 token 与引导密钥同形：32 字节随机、base64url（43 字符）。首次安装：`POST AGENT_BOOTSTRAP_PATH { bootstrapKey, host, machine? }` ⇒
 * `{ machine:{id, token} }`，引导密钥一次性（换过即废）、有期限；token 只落工作机（`<GENKIAI_AGENT_DIR>/machine.json` 0600），控制面只存它的 sha256。
 */
export const AGENT_WS_PATH = "/agent";
export const AGENT_BOOTSTRAP_PATH = "/agent/bootstrap";
/**
 * 4-2 · 接入端包的取包口（同一个远程入口）：`GET AGENT_PACKAGE_PATH`，`Authorization: Bearer <这台机器还没用掉的引导密钥 | 机器 token>` ⇒
 * `200 application/gzip`（发布树里接入端包 + 工作机装 / 跑脚本 + root 助手打成的 tar，见 server `agent-client/package-tar.ts`）；别的一律 401。
 * 工作机零角色（E17 / D23）：首次开机 user-data 只带控制机地址 + 一枚引导密钥，先取包（不花密钥）、装好、再 `POST AGENT_BOOTSTRAP_PATH` 换 token。
 * relay 的 user-data 渲染器写的是同一个字面量（relay 独立于 workspace，不能 import 这里）。
 */
export const AGENT_PACKAGE_PATH = "/agent/package";
export const MACHINE_SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
/** 引导请求正文的上限（S5：认证之前的输入）。 */
export const BOOTSTRAP_BODY_MAX_BYTES = 16 * 1024;
export interface BootstrapRequest {
  bootstrapKey: string;
  host: { hostname: string; arch: string };
  /**
   * 接入端写明了它该是谁（`GENKIAI_AGENT_MACHINE`，可缺）：密钥属于别的机器 ⇒ 控制面回 409、**不花密钥、不换谁的 token**（3-6 review：从前贴错密钥先把
   * 别的机器的 token 换掉、关掉它的活链路，接入端事后才发现不符）。
   */
  machine?: MachineId;
}
export interface MachineCredential { id: MachineId; token: string }

/** 引导请求正文 → 请求；形状不对 ⇒ null（Studio 回 400，不碰机器表）。 */
export function bootstrapRequestOf(body: unknown): BootstrapRequest | null {
  const b = body as { bootstrapKey?: unknown; host?: { hostname?: unknown; arch?: unknown }; machine?: unknown } | null;
  if (!b || typeof b !== "object" || typeof b.bootstrapKey !== "string" || !MACHINE_SECRET_RE.test(b.bootstrapKey)) return null;
  const host = b.host;
  if (!host || typeof host !== "object" || typeof host.hostname !== "string" || typeof host.arch !== "string" || host.hostname.length > 255 || host.arch.length > 32) return null;
  if (b.machine !== undefined && (typeof b.machine !== "string" || !MACHINE_ID_RE.test(b.machine))) return null;
  return { bootstrapKey: b.bootstrapKey, host: { hostname: host.hostname, arch: host.arch }, ...(b.machine !== undefined ? { machine: b.machine } : {}) };
}

/** 引导回执 → 机器身份 `{id, token}`；形状不对 ⇒ null（接入端当引导失败，退避重试）。 */
export function bootstrapReplyOf(body: unknown): MachineCredential | null {
  const m = (body as { machine?: { id?: unknown; token?: unknown } } | null)?.machine;
  if (!m || typeof m.id !== "string" || !MACHINE_ID_RE.test(m.id) || typeof m.token !== "string" || !MACHINE_SECRET_RE.test(m.token)) return null;
  return { id: m.id, token: m.token };
}


// ─── proc ────────────────────────────────────────────────────────────────

export type ProcStdio = "pipe" | "pty";

/**
 * `stdio:"pty"` 的终端参数（1-10，能力 `proc.pty`）。`cols` / `rows` = 初始窗口（接入端夹到 1…65535；pty 从非 TTY 的父进程抄不到
 * winsize，不给就是 0×0 —— Ink 一类界面按 80 列折行会把长链接折断，所以由请求方明说）。`echo` 缺省 true（终端的缺省）；false ⇒
 * 子进程 exec 之前关掉回显：贴进去的一次性授权码不回流进输出 / 日志（CLI 登录用）。
 */
export interface ProcPty { cols: number; rows: number; echo?: boolean }

export interface ProcSpawnFrame {
  t: "proc.spawn";
  id: string;
  ch: ChannelId;
  ctx: { projectId: string | null };
  cmd: string;
  args: string[];
  cwd: string | null;
  /** 相对接入端进程环境的增量（`tenantEnvDelta` 同义）。 */
  env: Record<string, string>;
  /** 本 Space 自己绑的凭据（`seatSecrets`），接入端按 `withSeatCredentials` 的规则并入；模型账号令牌**不在此**（E11）。 */
  secrets: Record<string, string> | null;
  stdio: ProcStdio;
  /** 只在 `stdio:"pty"` 时有意义；pipe 会话给 null。 */
  pty: ProcPty | null;
  /** Studio 自己的元数据（projectId、用途、账号 id…），重附时用来认领；接入端原样保存、不解释。 */
  tag: Record<string, unknown>;
  /**
   * 3-3 review · 这一趟输出（stdout + stderr 合计）的上限，**卡在工作机那一端**：超过 ⇒ 接入端停读、收掉进程（TERM → KILL），
   * `proc.exit.killedBy = PROC_OUTPUT_OVERFLOW`，经链路过来的字节不超过它；Studio 的 `agentExecFile` 把它读成 node 的
   * `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`（上限只此一道：Studio 不再自己量）。不给 ⇒ 不设顶（引擎席 / dev server）。
   */
  maxBytes?: number;
  /**
   * 3-4 review · **持久会话**：会话归这台机器，不归接入端进程、也不归控制面的在场 —— ① 接入端退出不收它（含 Studio 自己起的、`GENKIAI_AGENT_EPHEMERAL` 的那种）；
   * ② 控制面失联不收它（D16 只丢超出缓冲的输出，不 ECTRLGONE）；③ 接入端重启后按自己的落账认回（同一个 `ch`、`tag`，验 (pid, 启动时刻)；之后没有输出、
   * 退出靠轮询进程表）。只给 dev server 这类「比 Studio 活得长」的负载（`WebPreviewManager`）；引擎席不给（它的输出流就是产品，接不回就该收掉）。
   */
  persistent?: boolean;
  /**
   * T309 · **常规周期席**（cron 席）：每轮都是同一件事，终局行是 Studio 的 `cron task turn end` / 窗口摘要。接入端据此把这只会话的 `session spawned`、
   * 以及 Studio 树杀收尾（`killedBy` = `seat_tree_kill` 且 code 0 / 143）的 `session exited` 落 debug；其余退出（自己退、异常码、外杀）照旧 INFO。
   * 不给 = 照旧 INFO（对话 / 引擎 / Auto-Run 席、dev server、老 Studio）。
   */
  routine?: boolean;
  /**
   * T314 · **有汇总行的会话**（宿主 Verify 经 `pnpm run` 起的每支脚本）：Studio 的 `host verify` 行早已带 scripts / passed / failed / ms /
   * slowest / bad，接入端的起 / 退行对它零增量（10-14 一窗 170 支 = 340 行 = out 的 34.9%）。带它 ⇒ `session spawned` 与干净的退
   * （code 0、没信号、不是我方收掉的）落 debug；其余退出（非 0 / 超时被收 / 外杀）仍是一行 INFO、带短命令同款的现场
   * （cmd / cwd / args 开头 / argc / ms / stderrTail），对得上 verify 行的 `bad[]`。**不计入** `exec summary`（一支脚本跑几十秒，不是短命令，
   * 进了摘要会把慢命令的即时行也打满）。不给 = 照旧（老 Studio）。
   */
  summarized?: boolean;
}
/** `proc.exit.killedBy`：接入端因输出超过 `proc.spawn.maxBytes` 把会话收掉（与 `ECTRLGONE` 同一格、同一种读法）。 */
export const PROC_OUTPUT_OVERFLOW = "EOVERFLOW";
export interface ProcStdinFrame { t: "proc.stdin"; ch: ChannelId; data: string }
export interface ProcResizeFrame { t: "proc.resize"; ch: ChannelId; cols: number; rows: number }
/**
 * 信号打到哪（1-3）：`tree`（缺省）= 会话自己的进程组 + 在工作机进程表里顺父子链找到的全部后代所在的组（引擎把工具子进程放进
 * 独立进程组，只打会话的组会漏）；`leader` = 只打领头进程本身。TERM / KILL 两种都走 TERM → 5 s → KILL 的升级。
 */
export type ProcSignalScope = "leader" | "tree";
export interface ProcSignalFrame { t: "proc.signal"; ch: ChannelId; signal: string; intent: string; scope?: ProcSignalScope }
/**
 * T309 · 常态的收掉来源（`proc.signal.intent` / Studio `KillSource` 的名字）：逐条 INFO 只会刷屏，**两端共用这一份**——Studio `kill-intent.ts`
 * 定自己那行 `kill intent` 的级别，接入端定 `agent.proc` 的 `kill intent`（`proc.ts`）与内部 spawn 的收尾行（`internal-spawn.ts`）。别处不许另抄一份。
 *  · 席位树杀 `seat_tree_kill` / `codex_tree_kill` / `gemini_tree_kill`：死者行（`session exited` 的 `killedBy`）本来就写得出是谁杀的；
 *  · 额度探针的健康收尾 `usage_probe_settle`（T195）：每几分钟一次的周期动作。`usage_probe_timeout` / `usage_probe_failed` 是异常，不在这里。
 * 接入端的例外（照旧 INFO）：SIGKILL（含 5 s 升级那一刀）、`relaySkipped`、信号没送到（发完补一行带 errno）。
 */
export const ROUTINE_KILL_INTENTS = ["seat_tree_kill", "codex_tree_kill", "gemini_tree_kill", "usage_probe_settle"] as const;
export function isRoutineKillIntent(intent: string | null | undefined): boolean {
  return typeof intent === "string" && (ROUTINE_KILL_INTENTS as readonly string[]).includes(intent);
}
/** 进程表里的一个进程（接入端在工作机上读 `ps`；`cmd` 截到 PROC_CMD_MAX）。 */
export interface ProcMember { pid: number; pgid: number; cmd: string }
/** 会话树里的一个后代：`depth` = 离领头进程几层（直接子进程 = 1）。 */
export interface ProcTreeEntry extends ProcMember { depth: number }
/**
 * `proc.out` 恰好一次（3-1 写定，偏移就是 1-3 的那一套，没有第二套）：每个 fd 一条字节流，`off` = 这一段在流里的起始偏移。
 * - 接入端保留 [已 ack, 已产生) 这一段，只按 `proc.ack.seen` / `proc.attach.from` 丢（「发出去了」不算数 —— 发进一条半开的 TCP 的帧
 *   就是丢了）；新链路上的会话在 attach 之前一帧实时输出都不推。
 * - Studio 的 ack = 落库进度（不超过已交付、不倒退）；attach 只从**已 ack** 的偏移接（不是已交付的：那等于替持有方 ack 了没落库的字节）。
 * - Studio 交付前按偏移剪：`off + len ≤ 已交付` 整段丢、跨过的剪掉前缀、`off > 已交付` 记一次断档（只可能是接入端攒满收掉之后）。
 * 于是链路在任何一拍断掉：[已 ack, 已交付) 会被重放、被剪掉；[已交付, …) 会被重放、被交付 —— 不重、不丢。
 */
export interface ProcAckFrame { t: "proc.ack"; ch: ChannelId; seen: FdOffsets }
export interface ProcAttachFrame { t: "proc.attach"; id: string; ch: ChannelId; from: FdOffsets }
export interface ProcSession {
  ch: ChannelId;
  pid: number;
  unit: string | null;
  cmd: string;
  startedAt: number;
  status: "running" | "exited";
  exit: { code: number | null; signal: string | null; killedBy: string | null } | null;
  tag: Record<string, unknown>;
  out: FdOffsets;
}
/** 会话树的资源读数（1-3，替代 Studio 自己跑 `ps` 读进程树 / RSS）：`rss` 字节、`cpuMs` 累计 CPU，都是领头进程 + 全部后代之和。 */
export interface ProcStatsFrame { t: "proc.stats"; id: string; ch: ChannelId }
export interface ProcStats { rss: number; cpuMs: number; children: ProcTreeEntry[] }
/** `cmd` 的截断长度与 children / survivors 的条数上限：只是现场，不是全量进程表（S5：回复有界）。 */
export const PROC_CMD_MAX = 256;
export const PROC_TREE_MAX = 64;

// ─── 两端（与 root 侧助手）共用的几个机器事实（5-2：从前 Studio / 接入端 / genkiai-seat-run 各抄一份）─────────────────────
/**
 * 以席位身份起的二进制（按 basename 判）：接入端的起法（seat.ts）、Studio 的预判（engine/exec.ts）、root 侧 genkiai-seat-run 的白名单都是这一份。
 * 三只引擎 CLI：`claude`、`codex`、`agy`（Antigravity CLI，provider `gemini` 的席位跑的就是它）。
 * genkiai-seat-run 是 python、import 不了 —— proc-smoke「对账·SEAT_BINARIES = genkiai-seat-run」与 relay host-hardening-static ② 逐字对拍。
 */
export const SEAT_BINARIES: readonly string[] = ["claude", "codex", "agy", "npm", "npx", "pnpm", "yarn", "bun"];
export function isSeatBinary(command: string): boolean {
  return SEAT_BINARIES.includes(command.slice(command.lastIndexOf("/") + 1));
}
/** `GENKIAI_INTERNAL_ASK_URL` 那个 unix socket 的文件名：接入端的回调端点 `<GENKIAI_AGENT_DIR>/internal.sock`、Studio 自己的 `<dataDir>/internal.sock`。 */
export const CB_SOCKET_NAME = "internal.sock";
/** unix socket 路径的上限：macOS 104 / Linux 108，取 100 留余量（Studio 的 internal.sock、本机接入端的回调端点、接入端自己起端点时都按它判）。 */
export const SOCKET_PATH_MAX = 100;

// ─── fs（unit-helper 的 op 原样）───────────────────────────────────────────

export const FS_OPS = [
  "stat", "lstat", "readdir", "readlink", "realpath", "read", "write", "mkdir", "rm", "rename", "chmod", "hash", "watch", "unwatch", "search",
  // 1-5 fix · 一层目录连同每项的 lstat 一帧回来（树遍历不再逐文件一问一答）
  "readdirStat",
] as const;
export type FsOp = (typeof FS_OPS)[number];
/** `fs.readdirStat` 一帧最多回的条数（S5：回复有界 —— 每条约 150 字节，2 万条 ≈ 3 MiB，远在帧上限之下）；超过 ⇒ `truncated: true`。 */
export const FS_READDIR_STAT_MAX = 20_000;
/**
 * 根的**种类**（根名的第一段）。Studio 路由得到的每一种租户树路径都要有名字（线上不说机器路径，威胁模型 B1）：
 * - 单元根（以根目录属主那个单元的身份碰）：`projects/<id>` / `staff/<id>` / `shared/<d>` / `units/<单元>`，1-5 起 `tmp/<单元>`
 *  （单元本地临时区 `/var/tmp/genkiai-units/<单元>`，负载的 TMPDIR）与 library 私有面 `lib-skills/<单元>` / `lib-mcp/<单元>`
 *  （`library-custom/{skills,mcp}/units/<单元>`，决议 41 ②）；
 * - 平台自己的租户树（以接入端**自己**的身份碰，见 FS_AGENT_IDENTITY_KINDS）：`uploads/<分区>`（附件分区，分区名如 `staff:<id>` 带冒号）、
 *   `lib-public/<skills|mcp|legacy-skills|legacy-mcp>`（公共自定义 skills / MCP 根与搬家前的旧根）、`top/<projects|staff|shared|uploads>`
 *  （这四个根**本身**：只许直属条目的建 / 删 / 改名 / 列 / stat，外加根下 `.trash/<条目>`），以及没有 id 的单例根 `library` / `skills`。
 */
export const FS_ROOT_KINDS = ["projects", "staff", "shared", "units", "tmp", "lib-skills", "lib-mcp", "uploads", "lib-public", "top"] as const;
/** 没有 id 的单例根：根名就是种类本身（公司知识库根、公共内置 skills 根）。 */
export const FS_SINGLETON_ROOTS = ["library", "skills"] as const;
export type FsRootKind = (typeof FS_ROOT_KINDS)[number] | (typeof FS_SINGLETON_ROOTS)[number];
/** `top/<id>` 的 id 表：这些根的目录项本身。 */
export const FS_TOP_IDS = ["projects", "staff", "shared", "uploads"] as const;
/** `lib-public/<id>` 的 id 表。 */
export const FS_LIB_PUBLIC_IDS = ["skills", "mcp", "legacy-skills", "legacy-mcp"] as const;
/**
 * 以接入端**自己的身份**服务的种类 —— 隔离开着也不换单元：uploads 分区归 genkiai-svc:<单元私有组> 2750（平台写、单元经组读），
 * 库 / 公共 skills / 公共自定义根归 genkiai-svc，`top/<种类>` 是根的目录项本身（归根的属主）。
 */
export const FS_AGENT_IDENTITY_KINDS: readonly FsRootKind[] = ["uploads", "lib-public", "top", "library", "skills"];
/**
 * 根的**名字**（不是机器路径）：`<种类>/<id>` 或单例根名，种类表只有 FS_ROOT_KINDS / FS_SINGLETON_ROOTS 一份（正则由它们拼出，不另抄一遍）。
 * id 收 Unicode 字母 / 数字与 `._:-`（1-5；冒号给 uploads 分区 `staff:<id>`）：建项目的 `sanitizeProjectName` 放行汉字等 `\p{L}`，只收 ASCII
 * 就会让这类项目在线上叫不出名字、文件一概碰不了；分隔符（`/` `\\`）、NUL、空白都不在字符集里，`(?!\.)` 挡 `..` 与根下的 `.trash`。
 */
export const FS_ROOT_RE = new RegExp(`^(?:(?:${FS_ROOT_KINDS.join("|")})/(?!\\.)[\\p{L}\\p{N}._:-]{1,128}|(?:${FS_SINGLETON_ROOTS.join("|")}))$`, "u");
/** 根名 → 种类 + id（单例根 id 为 ""）；不合 FS_ROOT_RE ⇒ null。两端拆根名只用这一处。 */
export function parseFsRoot(name: unknown): { kind: FsRootKind; id: string } | null {
  if (typeof name !== "string" || !FS_ROOT_RE.test(name)) return null;
  const slash = name.indexOf("/");
  return slash < 0 ? { kind: name as FsRootKind, id: "" } : { kind: name.slice(0, slash) as FsRootKind, id: name.slice(slash + 1) };
}
/**
 * `top/<种类>` 上允许的相对路径（两端同一条判据：Studio 的 AgentFs 本端先拒、接入端再拒）：根本身 `.`、一个直属条目名、`.trash`、`.trash/<条目>`
 *（删项目的 O(1) 中转站在同一根下）。更深的一律不许 —— 条目**里面**归各自单元，走那个单元的根。
 */
export function fsTopPathAllowed(rel: string): boolean {
  if (rel === ".") return true;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  return parts.length === 1 || (parts.length === 2 && parts[0] === ".trash");
}

// ─── cb（席位回调 Studio）────────────────────────────────────────────────

/** cb 请求的稳定 key：接入端每个 HTTP 请求生成一枚（`randomBytes(12)`），断线后在新链路上重发时不变（`id` 按链路编号，不能用来去重）。 */
export const CB_KEY_RE = /^[0-9a-f]{24}$/;
/**
 * 5-2 · cb 请求头的**唯一**判据（PROTOCOL §4.3 `headers:{content-type, x-genkiai-*, authorization}`）：名字小写且在白名单里、值是单行串、有界。
 * 两处用它：接入端的本地端点挑头（cb.ts，不合的不转）、帧形状（`cb.request.headers`，不合整帧丢 —— Studio 收帧时就按它验）。Studio 那头不另设白名单，
 * 只在链路入口摘掉平台 key 头（link-host `stripPlatformToken`）。
 * 席位会话 token ≤ SEAT_TOKEN_MAX_BYTES（1071），值上限给到 8 KiB。
 */
export const CB_HEADER_NAME_RE = /^(?:content-type|authorization|x-genkiai-[a-z0-9-]{1,64})$/;
export const CB_HEADERS_MAX = 32;
export const CB_HEADER_VALUE_MAX = 8 * 1024;
export function cbHeaderAllowed(name: string, value: unknown): boolean {
  return CB_HEADER_NAME_RE.test(name) && typeof value === "string" && value.length <= CB_HEADER_VALUE_MAX && !/[\r\n\0]/.test(value);
}

/**
 * 席位会话 token（2-1，PROTOCOL §4.3「认证两层」的第二层）：Studio 在 `proc.spawn` 时铸、随 env 增量下发（`GENKIAI_SEAT_TOKEN`），
 * 席位侧工具放在请求头 `x-genkiai-seat-token` 里，接入端的本地端点原样转。形状 `v1.<载荷 base64url>.<HMAC-SHA256 base64url>`，
 * 载荷 `{m: 机器 id, p: 项目 id | staff:<id>, ch: 会话通道 id, iat, exp}`。**只有 Studio 能验签**（密钥不出控制面）；
 * 这里只放形状与「不验真地读载荷」——接入端拿它给 `cb.request` 填 `ch` 提示（S14：Studio 不据提示授权）。
 */
export const SEAT_TOKEN_ENV = "GENKIAI_SEAT_TOKEN";
export const SEAT_TOKEN_HEADER = "x-genkiai-seat-token";
/**
 * Review 模型的环境变量名（Studio → 席位 → review / bugfinder CLI）。全部可缺，只在用得上时才设。CLI 是纯 `.mjs`、不 import 这里，
 * 它们读的是同名的字面量（`skills/review/cli.mjs`、`skills/bugfinder/cli.mjs`）。
 * - `REVIEW_MODEL_ENV` / `REVIEW_EFFORT_ENV`：Review 的 model id 与档位。档位可以是空串（这条 model 没有档位）。
 * - `REVIEW_PROVIDER_ENV`：这条 model 在目录里的 provider（`claude | codex | gemini | custom`）。CLI 仍按目录文件定 provider，这一格只在它的报错里对账。
 * - `REVIEW_BASE_URL_ENV` / `REVIEW_AUTH_TOKEN_ENV` / `REVIEW_MAX_CONTEXT_TOKENS_ENV`：Review 是自建端点的 model 时的传输。
 *   端点不要 key 时这一格是占位值（`genkiai-custom-endpoint`），窗口可缺。key 走席位的 secrets，不进记日志的 env 增量。
 * - `AGY_HOME_ENV`：接入端账号目录下一条路径固定的软链（`accounts/gemini-active-home`），指向在用且已登录的 Gemini 账号家目录。没有这样的账号时链接不在。
 *   Gemini reviewer 解析它，以账号家目录为 `HOME` 起 `agy -p`。接入端的凭据钩子在宿主身份下给每只席位二进制与宿主 node 跑手设，值不随切号变。单元身份下不设。
 */
export const REVIEW_MODEL_ENV = "GENKIAI_REVIEW_MODEL";
export const REVIEW_EFFORT_ENV = "GENKIAI_REVIEW_EFFORT";
export const REVIEW_PROVIDER_ENV = "GENKIAI_REVIEW_PROVIDER";
export const REVIEW_BASE_URL_ENV = "GENKIAI_REVIEW_BASE_URL";
export const REVIEW_AUTH_TOKEN_ENV = "GENKIAI_REVIEW_AUTH_TOKEN";
export const REVIEW_MAX_CONTEXT_TOKENS_ENV = "GENKIAI_REVIEW_MAX_CONTEXT_TOKENS";
export const AGY_HOME_ENV = "GENKIAI_AGY_HOME";
/** token 载荷（base64url）的最长字符数：归属 ≤ 120 个字符（UTF-8 至多 480 字节）+ 机器 / 通道 id + 两个时刻，放得下且有余。 */
const SEAT_TOKEN_PAYLOAD_MAX = 1024;
/**
 * token 整串的上限（只有 ASCII：字节 = 字符）= `v1.` + 载荷 + `.` + 43 位签名，正是 `SEAT_TOKEN_RE` 能匹配的最长串（两者从同一个常量推）。
 * 读 token 之前先按它量：超了不解析、更不当任何表的键（2-5 review：cb 限速从前拿整串当键，一枚 16 MiB 的 token 就在表里留 16 MiB —— C12 / S5）。
 */
export const SEAT_TOKEN_MAX_BYTES = "v1.".length + SEAT_TOKEN_PAYLOAD_MAX + 1 + 43;
export const SEAT_TOKEN_RE = new RegExp(`^v1\\.([A-Za-z0-9_-]{16,${SEAT_TOKEN_PAYLOAD_MAX}})\\.([A-Za-z0-9_-]{43})$`);
/** token 载荷里的归属（`p`）：项目 id 或 `staff:<id>`，与 `proc.spawn.ctx.projectId` 同一字符串。 */
const SEAT_SCOPE_RE = /^[\p{L}\p{N}._:-]{1,120}$/u;

export interface SeatTokenClaims {
  m: MachineId;
  p: string;
  ch: ChannelId;
  iat: number;
  exp: number;
}

/** base64url → UTF-8 串；不合法 ⇒ null（两端都跑在 node ≥ 24 上，`atob` 是全局的）。 */
function b64urlText(s: string): string | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/**
 * **只解形状、不验真**：token 的载荷 → claims；任何一处不合形状（含超过 `SEAT_TOKEN_MAX_BYTES`）⇒ null。`ch` 的机器前缀必须就是 `m`
 *（一枚 token 只属于一台机器的一个会话）。Studio 授权只在验签通过之后才用它的结果；两端的 cb 限速拿它的 `ch` 分桶（`cbSessionOf`）。
 */
export function seatTokenClaimsUnverified(token: string | null | undefined): SeatTokenClaims | null {
  const m = typeof token === "string" && token.length <= SEAT_TOKEN_MAX_BYTES ? SEAT_TOKEN_RE.exec(token) : null;
  const text = m ? b64urlText(m[1]!) : null;
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const ok =
    typeof c["m"] === "string" && MACHINE_ID_RE.test(c["m"]) &&
    typeof c["p"] === "string" && SEAT_SCOPE_RE.test(c["p"]) &&
    typeof c["ch"] === "string" && CHANNEL_ID_RE.test(c["ch"]) && channelMachine(c["ch"]) === c["m"] &&
    Number.isInteger(c["iat"]) && Number.isInteger(c["exp"]) && (c["exp"] as number) > (c["iat"] as number);
  return ok ? { m: c["m"] as string, p: c["p"] as string, ch: c["ch"] as string, iat: c["iat"] as number, exp: c["exp"] as number } : null;
}

// ─── root.grant（2-2，PROTOCOL §4.8）─────────────────────────────────────

/**
 * 审批卡放行之后 Studio → 接入端：「会话 `ch` 的这一次 root 请求放行，凭 `nonce`，`ttlMs` 内有效、只用一次」。接入端把它落成
 * `<GENKIAI_AGENT_DIR>/root-grants/<nonce>`（0600，属主 = 接入端自己），本机的 genkiai-seat-sudo 认的是这个文件（属主 + ch + 未过期，读完即删）——
 * 不是 Studio 的 HTTP 回包：回包走席位能摸到的本地 socket，文件只有接入端的用户写得出来。
 */
export const ROOT_GRANT_NONCE_RE = /^[0-9a-f]{32}$/;
export const ROOT_GRANT_TTL_MAX_MS = 5 * 60_000;

// ─── tunnel ──────────────────────────────────────────────────────────────

/**
 * 隧道的目标只认**名字**，只有一个：`cloak` = 容器 CDP 上游（接入端自己的配置，§4.4.1）。3-4 review：`preview:<port>` 删了 —— 公网预览由 relay 按预览域名反代到工作机上的闸（推不出基域才直连）、
 * 经典模式只在同机形态（Studio 直连自己的回环）、HMR 走闸那个口，Studio 侧没有任何调用方经隧道走预览；名字表里留一个没人叫的名字就是一条没人守的路。
 * 这个名字只此一份：帧形状（SHAPES：别的名字整帧丢）、Studio 开隧道（cloak-upstream.ts）都用它；接入端收到的帧已过形状，只连自己配置的上游。
 */
export const TUNNEL_TARGET_CLOAK = "cloak";
/**
 * 3-5 · `cloak` 目标在工作机上的缺省落点：cloak 容器的 CDP 上游 `127.0.0.1:CLOAK_UPSTREAM_PORT`（接入端按自己环境里的 `CLOAK_HOST` / `CLOAK_PORT`
 * 覆盖 —— 母舰的本机接入端由 Studio 交过去它的那一份）。控制面从不连它：Live View、浏览器态存取、回收器、CDP 网关的上游都经隧道（PROTOCOL §4.4）。
 * relay `tenant-host-userdata.ts`、root 助手 `genkiai-host-migrate` / `genkiai-preview-fw` 各有一份同值字面量（跨包不能 import，cloak-gateway 冒烟 G10 对账）。
 */
export const CLOAK_UPSTREAM_PORT = 19222;

// ─── cloak（CDP 网关在工作机上，3-6）────────────────────────────────────

/**
 * 席位看到的 cloak 端口（与从前直连容器时逐字相同）：租户机 userdata / genkiai-host-migrate 铸进 studio.env 的 `STUDIO_CLOAK_GATEWAY_PORT`（各有一份同值
 * 字面量，cloak-gateway 冒烟 G10 对账）。3-6 起听这个口的是**接入端**（`agent/src/cloak-gateway.ts`），不是 Studio：拆分形态下席位与网关同在工作机，
 * 判定（HMAC 单元 token、`lv-*` 策略）留在控制面 —— 每条新连接接入端问一次 `cloak.admit`，正文本身不过链路。
 */
export const CLOAK_GATEWAY_PORT_DEFAULT = 9222;
/** 网关只听回环（对端 uid 提示只对回环成立；席位 env 里的 CLOAK_HOST 也只许指本机）。 */
export const CLOAK_GATEWAY_HOST_RE = /^(?:127\.0\.0\.1|::1|localhost)$/;
/** 单元 token `<ns>.<HMAC 前 32 hex>`（W1 起的形状，已发出去的照旧有效）：接入端只按它取形状，验真在控制面。 */
export const CLOAK_TOKEN_RE = /^([A-Za-z0-9-]{1,64})\.([0-9a-f]{32})$/;
/** 轮 nonce（席位 env 里的 `GENKIAI_TURN_KEY`：对话 / 定时 / 引擎席的轮 key、Assistant 的 seatKey）的形状。网关只按形状取，是哪一轮由控制面判。 */
export const CLOAK_TURN_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
/** 按人的浏览器（Live View）的指纹：`lv-<清洗过的用户 id>-<4 hex>`（live-view.ts `liveViewFingerprint`）。 */
export const CLOAK_LV_SEED_RE = /^lv-[a-z0-9-]{1,64}$/;
/** 一条 `cloak.admit` 回执里放行的 lv-* 条数上限（= 一个单元看得见的成员数封顶）。 */
export const CLOAK_LV_MAX = 256;
/** 上游 seed（`<ns>__<id>` / lv-*）的形状；在线表 / 保留表的条数上限（S5：回执有界）。 */
export const CLOAK_SEED_RE = /^[A-Za-z0-9_-]{1,160}$/;
export const CLOAK_ONLINE_MAX = 4096;


/**
 * `cloak.admit` 回执 → 放行的单元与 lv-* 清单；形状不对 ⇒ null（接入端当拒：控制面的回执也按不可信输入验一遍）。
 * `lvPending` = 控制面此刻**答不出** lv-* 清单（Studio 刚起、上一个进程的轮还没对账接回，活轮表不全）：不是「没有」—— 接入端对握着的 lv-*
 * 连接按「这一拍没确认」处理（与链路断 / 超时同款，`LV_UNCONFIRMED_MAX_MS` 内不关），新的 lv-* 请求回 503 让席位稍后再来。老 Studio 不发这一位 ⇒ false。
 */
export function cloakAdmitReplyOf(body: Record<string, unknown>): { unit: string; lv: string[]; lvPending: boolean } | null {
  const unit = body["unit"];
  const lv = body["lv"];
  if (typeof unit !== "string" || !UNIT_NAME_RE.test(unit) || !Array.isArray(lv) || lv.length > CLOAK_LV_MAX || !lv.every((s) => typeof s === "string" && CLOAK_LV_SEED_RE.test(s))) return null;
  return { unit, lv: lv as string[], lvPending: body["lvPending"] === true };
}

/** `cloak.online` 回执 → 在线表与保留表；形状 / 条数不对 ⇒ null（Studio 记坏回执，这一拍不收）。 */
export function cloakOnlineReplyOf(body: Record<string, unknown>): { seeds: string[]; keeps: Record<string, number> } | null {
  const seeds = body["seeds"];
  const keeps = body["keeps"];
  if (!Array.isArray(seeds) || seeds.length > CLOAK_ONLINE_MAX || !seeds.every((s) => typeof s === "string" && CLOAK_SEED_RE.test(s))) return null;
  if (!keeps || typeof keeps !== "object" || Array.isArray(keeps)) return null;
  const entries = Object.entries(keeps as Record<string, unknown>);
  if (entries.length > CLOAK_ONLINE_MAX || !entries.every(([k, v]) => CLOAK_SEED_RE.test(k) && typeof v === "number" && Number.isFinite(v) && v >= 0)) return null;
  return { seeds: seeds as string[], keeps: Object.fromEntries(entries) as Record<string, number> };
}


// ─── unit（root 助手 genkiai-unit-admin，1-9）──────────────────────────────

/**
 * `unit.admin` 的 op 表 —— genkiai-unit-admin 里 **Studio 用得到的**子命令逐条一项（op = 助手 argv 前两个词用点连起来），外加一项
 * 接入端自己答的只读 `list`（本机 /etc/passwd、/etc/group 里的单元账号：从前 Studio 自己读，拆机后那两个文件在工作机上，MODULES §4 (C)）。
 * 助手的 `layout ensure|sweep|verify|rollback` 故意不在表里：那是运维切换时以 root 直跑的，Studio 从不调 —— 不在表里 ⇒ 接入端 `EACCES`，
 * 被攻破的控制面也借不到「整棵租户树 chown 给任意 uid」这种能力。
 */
export const UNIT_ADMIN_OPS = ["unit.create", "unit.delete", "domain.create", "domain.delete", "member.add", "member.remove", "reader.sync", "trash.purge", "list"] as const;
export type UnitAdminOp = (typeof UNIT_ADMIN_OPS)[number];
/** 有 OS 用户的两种单元（域只有组）：助手 argv 里的 `<p|s>`。 */
export type UnitAdminKind = "p" | "s";
/** 单元号区间：与助手的 NUM_MIN / NUM_MAX（`check_num`）逐字相等。 */
export const UNIT_ADMIN_NUM_MIN = 1;
export const UNIT_ADMIN_NUM_MAX = 9999;
/** id 长度上限：与助手 ID_RE 的 `{1,80}` 相等（按码点计，两边一致）。 */
export const UNIT_ADMIN_ID_MAX = 80;
/** 助手一次调用的时限：建 / 删 / 对账 30 s（EFS 卡死的保险，与 1-9 之前 Studio 同步调时相同）；`trash purge` 递归删整棵树，10 分钟。 */
export const UNIT_ADMIN_TIMEOUT_MS = 30_000;
export const UNIT_ADMIN_PURGE_TIMEOUT_MS = 10 * 60_000;
/** 回执里 `out`（助手 stdout）与失败消息里 stderr 的截断长度：助手只打一两行人读的句子，截断只防洪（S5）。 */
export const UNIT_ADMIN_OUT_MAX = 64 * 1024;
/** `list` 只回这种名字的账号：单元用户 / 组 `gk-<p|s|d>-<n>` 与读者组 `gk-r-<n>`（决议 48）。其余账号不出工作机。 */
export const UNIT_ACCOUNT_RE = /^gk-[psdr]-[1-9]\d{0,3}$/;
/** `list` 两张表各自的条数上限（四种前缀 × 号段），回复有界（S5）。 */
export const UNIT_ACCOUNTS_MAX = 4 * UNIT_ADMIN_NUM_MAX;

/** 每个 op 的参数：只有种类、号与 id（名字）—— 没有路径、uid、组名、自由字符串；助手 argv 由 `unitAdminCall` 按助手的语法拼。 */
export interface UnitAdminArgs {
  "unit.create": { kind: UnitAdminKind; num: number; id: string };
  /** 带 `id` ⇒ 助手先把 `<根>/<id>` 停进 `.trash` 再删用户（决议 31 ④）；null ⇒ 只删用户。 */
  "unit.delete": { kind: UnitAdminKind; num: number; id: string | null };
  "domain.create": { num: number; id: string };
  "domain.delete": { num: number };
  "member.add": { domain: number; project: number };
  "member.remove": { domain: number; project: number };
  /** 决议 48：目标项目 `num`/`id` 的读者组成员 = `readers`（项目号，按给定顺序）；空 ⇒ 删组、顶层回 0700。 */
  "reader.sync": { num: number; id: string; readers: number[] };
  "trash.purge": { kind: UnitAdminKind };
  list: Record<string, never>;
}
export interface UnitAccountUser { name: string; uid: number }
export interface UnitAccountGroup { name: string; gid: number; members: string[] }
/** `list` 的回执：本机账号表里名字合 UNIT_ACCOUNT_RE 的用户与组（组的附加成员原样，只留合账号名形状的）。 */
export interface UnitAccounts { users: UnitAccountUser[]; groups: UnitAccountGroup[] }

// ─── account（模型账号，E11 / C13，工作包 2-8）─────────────────────────────

/**
 * 模型账号通道（PROTOCOL §4.6）：注册表、令牌、`auth.json` 全在工作机、归接入端。这里只放**过得了连接**的那一半 ——
 * 账号 id、标签、目录（机器路径：只作显示与额度归属的定位，不是凭据）、邮箱、登没登录、令牌的元数据（有无 / 到期 / 401 记号 / 身份戳）、
 * 额度数字。令牌原文、`auth.json` 内容、贴进去的一次性授权码一概不在任何帧里。
 * 为什么元数据可以过：Studio 要用它们画 Status 面板、判「这把令牌是不是换过了」（401 归属），这些都不能拿来调用模型。
 */
export const ACCOUNT_PROVIDERS = ["claude", "codex", "gemini"] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];
/** 账号通道的能力名（进 hello.agent.capabilities；每个接入端都声明，Studio 不按它设闸）。 */
export const ACCOUNT_CAPABILITIES = ["account.list", "account.switch", "account.manage", "account.login", "account.usage", "account.probe", "account.locate-session"] as const;
/**
 * Gemini 账号的能力名（进 hello.agent.capabilities）：以 Antigravity CLI（`agy`）跑 Gemini 账号的接入端才声明（UID 隔离的机器上不声明）。
 * Studio 按它设闸：provider `gemini` 只在声明了它的接入端上可用，带 `provider:"gemini"` 的帧只发给这样的接入端 ——
 * 不认识的接入端过不了帧校验、整帧丢掉，请求只会干等到超时。接入端只声明 `account.gemini`、没有这一条 ⇒ Studio 不读那个名字，
 * gemini 在它上面就是 `unavailable`。
 */
export const ACCOUNT_ANTIGRAVITY_CAPABILITY = "account.antigravity";
/** 账号 id 的形状（= 注册表的 id 判据；多账号化后是自由短串）。 */
export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
/** 回执有界（S5）：每家账号数、标签、邮箱、目录、事件文本的上限。 */
export const ACCOUNT_LIST_MAX = 64;
export const ACCOUNT_LABEL_MAX = 80;
export const ACCOUNT_EMAIL_MAX = 320;
export const ACCOUNT_DIR_MAX = 4096;
/** 登录事件的文本（授权链接 400+ 字符、失败尾巴 ≤ 2000）。 */
export const ACCOUNT_TEXT_MAX = 8192;
/** 贴回来的授权码上限（真码 100+ 字符；再长就不是码了）。 */
export const ACCOUNT_LOGIN_INPUT_MAX = 4096;
/**
 * gemini 登录（`agy acp --login`）一次输入的上限，按 UTF-8 字节数。输入是当一行写进 pty 的：macOS 的终端规范模式一行最多 1024 字节（含行尾），
 * 实测 1000 个字符的一行送得到、1024 个字符的送不到（CLI 一个字节都读不出，登录就停在那里）。落地页的整条 URL 在真流程的形状下约 670 个字符。
 */
export const ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES = 1000;
/** `account.login-input` 的 `attempt`（一次提交的 id，接入端在 `input` 回执里原样带回）。 */
export const ACCOUNT_LOGIN_ATTEMPT_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** 探测用的模型 id（Studio 按自己的模型目录挑、接入端只拿来发那 1 个 token）。 */
export const ACCOUNT_PROBE_MODEL_RE = /^[a-z0-9][a-z0-9._[\]-]{0,99}$/i;
/** `account.probe` 可带的 effort：Claude API `output_config.effort` 的档（GA，无 beta 头）。Studio 给的是 Assistant 席的档
 *  （`assistantEffortFor()`，Ethan 2026-10-15）；不在这四档里（CLI 的 xhigh 之类）⇒ Studio 送 null，探针不带 effort。缺省 / null 都合法（旧 Studio 不送）。 */
export const ACCOUNT_PROBE_EFFORTS = ["low", "medium", "high", "max"] as const;
/** 探测回执只带这六个响应头（三个额度窗各自的分数与重置时刻）；别的头一律不回。 */
export const ACCOUNT_PROBE_HEADERS: readonly string[] = ["5h", "7d", "7d_oi"].flatMap((k) => [`anthropic-ratelimit-unified-${k}-utilization`, `anthropic-ratelimit-unified-${k}-reset`]);

/** 一个账号过得了连接的那一面。`loggedIn` 是接入端在工作机上看得见的线索（令牌在且没过期 / 凭据文件在 / 邮箱在），只作提示；额度行才是权威。 */
export interface AccountView {
  id: string;
  label: string;
  /** claude = CLAUDE_CONFIG_DIR，codex = CODEX_HOME，gemini = `<账号家目录>/.gemini`（工作机上的绝对路径）。 */
  dir: string;
  /**
   * `dir` 就是这台机器上的缺省目录（接入端家目录下的 `~/.claude` / `~/.codex`：席位不设 CLAUDE_CONFIG_DIR / CODEX_HOME，`.claude.json` 在家目录里）。
   * 只有接入端知道工作机的家目录 —— Studio 不按目录名、也不按自己的家目录猜。
   */
  isDefault: boolean;
  exists: boolean;
  email: string | null;
  loggedIn: boolean;
  /** claude 专属：持有 setup-token（原文不出工作机）；codex 恒 false。 */
  hasToken: boolean;
  tokenExpiresAt: number | null;
  tokenRejectedAt: number | null;
  /** 令牌的身份戳（写入时刻）：席位 spawn 时记下，401 回来时只有戳对得上才记拒绝。 */
  tokenIssuedAt: number | null;
}
/** 一家的注册表视图；`revision` = 接入端的凭据版本（切号 / 活跃账号换令牌 / 401 记号时 +1），Studio 镜像它判活席位是否在旧账号上。 */
export interface AccountProviderView {
  active: string;
  revision: number;
  accounts: AccountView[];
}
/** `gemini` 只有声明了 `ACCOUNT_ANTIGRAVITY_CAPABILITY` 的接入端才带。 */
export interface AccountsView {
  claude: AccountProviderView;
  codex: AccountProviderView;
  gemini?: AccountProviderView;
}
export interface AccountQuotaWindow {
  percent: number | null;
  resetAt: number | null;
}
/**
 * T355 · Claude 账号这次 OAuth 刷新为什么发起：`expiring` = access token 到期前的例行刷新；`forced` = usage 端点刚回 401，
 * 不管 expiresAt 强制刷新；`no_access_token` = 凭据里没有 access token。只在刷新失败的那一行额度上带。
 */
export const REFRESH_TRIGGERS = ["expiring", "forced", "no_access_token"] as const;
export type RefreshTrigger = (typeof REFRESH_TRIGGERS)[number];
/** 单账号额度（= shared/types 的 CliAccountQuota 的数字那一半）：只有数字与失败码。 */
export interface AccountQuota {
  ok: boolean;
  error: string | null;
  errorDetail?: string;
  refreshTrigger?: RefreshTrigger;
  fiveHour: AccountQuotaWindow | null;
  sevenDay: AccountQuotaWindow | null;
  fable: AccountQuotaWindow | null;
}
/** `account.usage` 的回执：文件凭据的 claude 账号与全部 codex 账号（令牌账号的行由 Studio 按席位读数 + 探测自己折）。
 *  `gemini` 可缺席（接入端不管 Gemini）。带了 ⇒ 每个 Gemini 账号一行（`agy usage --json` 的 Gemini 组：`fiveHour` / `sevenDay`），
 *  接入端用户自己家目录里的账号不出行。老接入端带的是空表：Studio 对没有行的账号照旧只画登录状态。 */
export interface AccountUsage {
  fetchedAt: number;
  claude: Record<string, AccountQuota>;
  codex: Record<string, AccountQuota>;
  gemini?: Record<string, AccountQuota>;
}
export type AccountLoginMode = "token" | "file";
/**
 * `input`：接入端对 Studio 交来的那一串的回执。
 * - 提交带了 `attempt`（claude 与 gemini 的登录都一样）⇒ 每一次都回，`attempt` 原样带回：`taken: true` = 写的回调报成功，
 *   那一串交进了 CLI 的 stdin 管道（pty 登录是中继的控制管道；中继写不进终端就挂断 CLI，登录以失败的终局结束）。gemini 的会话此后不再收输入。
 *   `taken: false` = 没写，`text` 是给用户看的原因（会话不在等码、超过一行的上限、CLI 已经退了 / stdin 已经关了、写报错）。
 * - 提交没带 `attempt`（上一版 Studio）⇒ 只有 gemini 写进去了才回一条 `{ text: null }`，不带 `attempt` / `taken`。
 */
export type AccountLoginEventKind = "url" | "code" | "prompt" | "input" | "error" | "done";
/** 登录终局（`kind:"done"`）带的现场：退出码、令牌落没落（`gotToken`，只是布尔）、凭据落盘核验、凭据版本变没变、打过码的屏幕诊断。 */
export interface AccountLoginDone {
  ok: boolean;
  exit: { code: number | null; signal: string | null } | null;
  gotToken: boolean;
  verified: "landed" | "missing" | "unverifiable" | null;
  revision: "bumped" | "unchanged" | null;
  tokenExpiresAt: number | null;
  screen: string | null;
  /** 这一次是接入端按 Studio 的 `account.login-cancel` 收掉的。 */
  cancelled: boolean;
}

export interface AccountLoginEventFrame extends Partial<AccountLoginDone> {
  t: "account.login-event";
  ch: ChannelId;
  kind: AccountLoginEventKind;
  text: string | null;
  reset?: boolean;
  /** `kind:"input"`：回执对应的那一次提交（`account.login-input` 的 `attempt`）。 */
  attempt?: string;
  /** `kind:"input"` 且带 `attempt`：写的回调报成功了吗（含义见 AccountLoginEventKind）。 */
  taken?: boolean;
}
/** `account.login` 的回执：CLI 起来了（`pty` = 向中继要的窗口；管道 ⇒ null）。 */
export interface AccountLoginStarted { pid: number; mode: AccountLoginMode; dir: string; bin: string; pty: { cols: number; rows: number } | null }
/** `account.probe` 的回执：上游的 HTTP 状态 + ACCOUNT_PROBE_HEADERS 里带到的那几个头（数字串）。 */
export interface AccountProbeResult { status: number; headers: Record<string, string> }
/** `account.token-rejected` 的回执：记上没有（戳对不上 / 账号没令牌 / 已记过 ⇒ false）+ 最新视图（与别的写操作回执同名 `providers`）。 */
export interface AccountTokenRejectedResult { marked: boolean; providers: AccountsView }
/** `account.locate-session` 的回执：这个会话 id 的 transcript 落在哪个账号的家目录、最后写入时刻（epoch ms）；哪儿都没有 ⇒ `found: null`。 */
export interface AccountSessionLocation { accountId: string; savedAt: number }
/** 会话 id 的形状（`account.locate-session`）：接入端拿它拼文件名，只许字母数字与连字符，没有 `/` `.`。 */
export const ACCOUNT_SESSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/i;

// ─── 方向 ─────────────────────────────────────────────────────────────────

/**
 * 方向表（唯一一份）：接入端 → Studio 的帧类型（请求 + 通知）。其余合形状的类型都是 Studio → 接入端的 —— 收的一端据此丢越界的帧
 *（Studio 的 `AgentLinkHost`）。`tunnel.data` / `tunnel.close` 两个方向都有；`ping` / `pong` 由链路层自己消化，不在表里。新增通道时在这里登记。
 */
export const AGENT_TO_STUDIO: ReadonlySet<string> = new Set([
  "hello", "cb.request", "cloak.admit",
  "proc.out", "proc.exit", "fs.event", "fs.watch-error", "tunnel.data", "tunnel.close", "cb.cancel", "account.login-event", "machine.stats", "machine.bye",
]);

/**
 * T285 · welcome 的 `accepts`：这个 Studio 收的、接入端主动推的通知（不是回应 Studio 请求的那些）。接入端只在 welcome 列出时才推 ——
 * 老 Studio 的 welcome 没有这个键，它的 `parseFrame` 也不认这些帧，推过去只会记坏帧。
 */
export const STUDIO_ACCEPTS = ["machine.stats", "machine.bye"] as const;
/** T347 · `machine.bye.why` 的长度上限：信号名（`SIGINT` / `SIGTERM`）或一个短词（`stdin_eof`），不是自由文本。 */
export const AGENT_BYE_WHY_MAX = 64;
/**
 * T347 · 接入端发出 `machine.bye` 之后等回执的上限。为什么要等：信号常常同时打到 Studio 与接入端，Studio 那一刻正往这条链路上写
 *（取消各席会话）。接入端发完就关，Studio 的写撞上 EPIPE、socket 当场销毁，还在读缓冲里的这一帧就丢了。等到回执 = Studio 已经读到。
 * Studio 不在了（链路已断）⇒ 请求当场被拒，不等；Studio 卡住 ⇒ 最多多等这一段。
 */
export const AGENT_BYE_ACK_MS = 250;
export type StudioAccepted = (typeof STUDIO_ACCEPTS)[number];
/** welcome 里列了这种通知 ⇒ true（`accepts` 缺席 = 老 Studio ⇒ false）。 */
export function studioAccepts(welcome: Record<string, unknown>, t: StudioAccepted): boolean {
  const a = welcome["accepts"];
  return Array.isArray(a) && a.includes(t);
}

// ─── 通道 id ──────────────────────────────────────────────────────────────

export function channelMachine(ch: string): MachineId | null {
  const m = CHANNEL_ID_RE.exec(ch);
  return m ? m[1]! : null;
}

/** `hex24` 由调用方给（两端各自用 `crypto.randomBytes(12)`），这里只负责拼形状 —— 本模块不碰 node 内建模块。 */
export function makeChannelId(machineId: MachineId, hex24: string): ChannelId {
  if (!MACHINE_ID_RE.test(machineId)) throw new Error(`bad machine id: ${machineId}`);
  if (!/^[0-9a-f]{24}$/.test(hex24)) throw new Error("channel suffix must be 24 hex chars");
  return `${machineId}/${hex24}`;
}

// ─── 形状校验 ─────────────────────────────────────────────────────────────

type Check = (v: unknown) => boolean;
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull: Check = (v) => v === null || typeof v === "string";
const isNum: Check = (v) => typeof v === "number" && Number.isFinite(v);
const isNumOrNull: Check = (v) => v === null || isNum(v);
const isNonNeg: Check = (v) => isNum(v) && (v as number) >= 0 && Number.isInteger(v);
const isPort: Check = (v) => isNonNeg(v) && (v as number) >= 1 && (v as number) <= 65_535;
const isBool: Check = (v) => typeof v === "boolean";
const isObj: Check = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isStrArray: Check = (v) => Array.isArray(v) && v.every(isStr);
const isStrMap: Check = (v) => isObj(v) && Object.values(v as object).every(isStr);
const isStrMapOrNull: Check = (v) => v === null || isStrMap(v);
const isCbHeaders: Check = (v) => isObj(v) && Object.keys(v as object).length <= CB_HEADERS_MAX && Object.entries(v as object).every(([k, x]) => cbHeaderAllowed(k, x));
const isCh: Check = (v) => isStr(v) && CHANNEL_ID_RE.test(v as string);
const isChOrNull: Check = (v) => v === null || isCh(v);
const isFd: Check = (v) => v === 1 || v === 2;
const isOffsets: Check = (v) => isObj(v) && isNonNeg((v as FdOffsets)["1"]) && isNonNeg((v as FdOffsets)["2"]);
const isB64: Check = (v) => isStr(v) && /^[A-Za-z0-9+/]*={0,2}$/.test(v as string);
const isB64OrNull: Check = (v) => v === null || isB64(v);
const isHost: Check = (v) => isObj(v) && isStr((v as HostInfo).hostname) && isStr((v as HostInfo).arch) && isStrOrNull((v as HostInfo).publicIp);
/** 根的种类名的形状（`projects` / `lib-public/skills` …）：不认识的种类老 Studio 忽略，但形状不对、值不是规整的绝对路径 ⇒ 整帧丢（1-8）。 */
const HOST_ROOT_NAME_RE = /^[a-z][a-z-]{0,31}(?:\/[a-z][a-z-]{0,31})?$/;
const isHostRoots: Check = (v) => isObj(v) && Object.keys(v as object).length <= HOST_ROOTS_MAX && Object.entries(v as object).every(([k, p]) => HOST_ROOT_NAME_RE.test(k) && isMachineAbsPath(p));
/** 3-6：网关地址可缺（没起网关）；给了就得是回环主机 + 合法端口，否则整帧丢（席位 env 里的 CLOAK_HOST 只许指本机）。 */
const isOptCloakGateway: Check = (v) => v === undefined || (isObj(v) && CLOAK_GATEWAY_HOST_RE.test(String((v as CloakGatewayAddress).host)) && isPort((v as CloakGatewayAddress).port));
/** hello.host：roots / agentDir / node / isolation 必须在（5-2：接入端随发布一起走，没有不报的老接入端），包目录与 node 是规整的机器绝对路径。 */
const isHelloHost: Check = (v) => isHost(v) && isHostRoots((v as HelloHost).roots) && isMachineAbsPath((v as HelloHost).agentDir) && isMachineAbsPath((v as HelloHost).node) && isBool((v as HelloHost).isolation) && isOptCloakGateway((v as HelloHost).cloakGateway);
const oneOf =(...xs: unknown[]): Check => (v) => xs.includes(v);
const shape = (fields: Record<string, Check>): Check => (v) => isObj(v) && Object.entries(fields).every(([k, c]) => c((v as Record<string, unknown>)[k]));
const isMember: Check = shape({ pid: isNonNeg, pgid: isNonNeg, cmd: isStr });
const isMembers: Check = (v) => Array.isArray(v) && v.length <= PROC_TREE_MAX && v.every(isMember);
const isTreeEntries: Check = (v) => Array.isArray(v) && v.length <= PROC_TREE_MAX && v.every((e) => isMember(e) && isNonNeg((e as ProcTreeEntry).depth));
const isSession = shape({
  ch: isCh, pid: isNonNeg, unit: isStrOrNull, cmd: isStr, startedAt: isNonNeg, status: oneOf("running", "exited"),
  exit: (v) => v === null || shape({ code: isNumOrNull, signal: isStrOrNull, killedBy: isStrOrNull })(v),
  tag: isObj, out: isOffsets,
});
/** hello.sessions 里一条会话的形状（Studio 收 hello 按它验；接入端从盘上认回的会话报之前也按它验 —— 一条坏记录不许让整帧 hello 被丢）。 */
export function isProcSession(v: unknown): v is ProcSession {
  return isSession(v);
}

/** 每种 `t` 的必填字段；`id` / `re` 由信封规则统一查。 */
const SHAPES: Record<string, Record<string, Check>> = {
  hello: {
    v: oneOf(AGENT_PROTOCOL_VERSION),
    machine: shape({ id: (v) => isStr(v) && MACHINE_ID_RE.test(v as string) }),
    conn: shape({ boot: isNonNeg, seq: isNonNeg }),
    agent: shape({ version: isStr, capabilities: isStrArray, sha: (v) => v === undefined || (isStr(v) && AGENT_BUILD_SHA_RE.test(v as string)), dirty: (v) => v === undefined || isBool(v) }),
    host: isHelloHost,
    sessions: (v) => Array.isArray(v) && v.every(isSession),
  },
  welcome: {
    v: oneOf(AGENT_PROTOCOL_VERSION),
    studio: shape({ version: isStr }),
    machine: shape({ id: (v) => isStr(v) && MACHINE_ID_RE.test(v as string) }),
    limits: shape({ frameBytes: isNonNeg, cbPerSecond: isNonNeg }),
    accepts: (v) => v === undefined || isStrArray(v),
  },
  reject: { code: isStr, message: isStr },
  ping: {},
  pong: {},
  "proc.spawn": {
    ch: isCh, ctx: shape({ projectId: isStrOrNull }), cmd: isStr, args: isStrArray, cwd: isStrOrNull, env: isStrMap, secrets: isStrMapOrNull,
    stdio: oneOf("pipe", "pty"), pty: (v) => v === null || shape({ cols: isNonNeg, rows: isNonNeg, echo: (e) => e === undefined || isBool(e) })(v), tag: isObj,
    maxBytes: (v) => v === undefined || (isNonNeg(v) && (v as number) > 0),
    persistent: (v) => v === undefined || isBool(v),
    routine: (v) => v === undefined || isBool(v),
    summarized: (v) => v === undefined || isBool(v),
  },
  "proc.stdin": { ch: isCh, data: isB64 },
  "proc.stdin-end": { ch: isCh },
  "proc.resize": { ch: isCh, cols: isNonNeg, rows: isNonNeg },
  "proc.signal": { ch: isCh, signal: isStr, intent: isStr, scope: (v) => v === undefined || v === "leader" || v === "tree" },
  "proc.out": { ch: isCh, fd: isFd, off: isNonNeg, data: isB64 },
  "proc.exit": { ch: isCh, code: isNumOrNull, signal: isStrOrNull, at: isNonNeg, killedBy: isStrOrNull, survivors: (v) => v === undefined || isMembers(v) },
  "proc.ack": { ch: isCh, seen: isOffsets },
  "proc.attach": { ch: isCh, from: isOffsets },
  "proc.list": {},
  "proc.release": { ch: isCh },
  "proc.stats": { ch: isCh },
  "fs.event": { watch: isNonNeg, event: isStr, filename: isStrOrNull },
  "fs.watch-error": { watch: isNonNeg, code: isStr, message: isStr },
  "cb.request": { key: (v) => isStr(v) && CB_KEY_RE.test(v as string), ch: isChOrNull, method: isStr, path: isStr, headers: isCbHeaders, body: isB64OrNull },
  "cb.response": { status: isNonNeg, headers: isStrMap, body: isB64OrNull },
  "cb.cancel": { key: (v) => isStr(v) && CB_KEY_RE.test(v as string) },
  "root.grant": { ch: isCh, nonce: (v) => isStr(v) && ROOT_GRANT_NONCE_RE.test(v as string), ttlMs: (v) => isNonNeg(v) && (v as number) > 0 && (v as number) <= ROOT_GRANT_TTL_MAX_MS },
  "tunnel.open": { ch: isCh, target: oneOf(TUNNEL_TARGET_CLOAK) },
  // 3-6 · CDP 网关：接入端 → Studio 的准入（token 只验形状，验真在 Studio）；Studio → 接入端的在线表
  // `turnKey`（可缺 / null）= 席位随请求出示的轮 nonce：lv-* 按那一轮放行，没有 ⇒ 一只 lv-* 都不放
  "cloak.admit": { token: (v) => isStr(v) && CLOAK_TOKEN_RE.test(v as string), peerUid: isNumOrNull, turnKey: (v) => v === undefined || v === null || (isStr(v) && CLOAK_TURN_KEY_RE.test(v as string)) },
  "cloak.online": {},
  "tunnel.data": { ch: isCh, data: isB64 },
  "tunnel.close": { ch: isCh, code: isStrOrNull },
  "machine.info": {},
  // T285 · 工作机的 CPU / 内存 / 硬盘读数：接入端每 60 秒推一帧（Studio 的 welcome.accepts 列了才推）；读数逐字段按 `hostStatsOf` 验，坏形状整帧丢
  "machine.stats": { stats: (v) => hostStatsOf(v) !== null },
  // T347 · 接入端收摊前自报的原因（welcome.accepts 列了才发）：`why` 是信号名或一个短词，`pid` 是发这一帧的接入端进程 ——
  // Studio 按 pid 对上先退的那一只（`shutdown complete.agentEarlyExit.why`）。是**请求**：接入端等到回执（或 AGENT_BYE_ACK_MS）才关链路
  "machine.bye": { why: (v) => isStr(v) && (v as string).length > 0 && (v as string).length <= AGENT_BYE_WHY_MAX, pid: isNonNeg },
};
for (const op of FS_OPS) SHAPES[`fs.${op}`] = { root: (v) => isStr(v) && FS_ROOT_RE.test(v as string), path: isStr };
// 1-9：信封只验 op / args 两个键在场 —— 逐 op 的严格判据（op 是表里的串、args 是恰好那几个键的对象）在接入端的通道里（`unitAdminCall`）。
// 放在这里判会让坏帧被整帧丢掉、Studio 干等到超时；到了通道里才能回一个说得清的 EACCES / EINVAL，且一样到不了助手
SHAPES["unit.admin"] = { op: (v) => v !== undefined, args: (v) => v !== undefined };
// 2-8 · account 通道：Studio → 接入端的请求 / 通知逐字段验（接入端收到先过这里）；接入端 → Studio 只有 login-event 一种通知
const isProvider: Check = (v) => (ACCOUNT_PROVIDERS as readonly unknown[]).includes(v);
const isAccountId: Check = (v) => isStr(v) && ACCOUNT_ID_RE.test(v as string);
const isAccountIdOrNull: Check = (v) => v === null || isAccountId(v);
const strMax = (max: number): Check => (v) => isStr(v) && (v as string).length <= max;
const strMaxOrNull = (max: number): Check => (v) => v === null || strMax(max)(v);
SHAPES["account.list"] = {};
SHAPES["account.switch"] = { provider: isProvider, accountId: isAccountId };
SHAPES["account.manage"] = { provider: isProvider, op: oneOf("add", "remove", "rename"), accountId: isAccountIdOrNull, label: strMaxOrNull(ACCOUNT_LABEL_MAX), dir: strMaxOrNull(ACCOUNT_DIR_MAX) };
SHAPES["account.login"] = { ch: isCh, provider: isProvider, accountId: isAccountId };
const isOptAttempt: Check = (v) => v === undefined || (isStr(v) && ACCOUNT_LOGIN_ATTEMPT_RE.test(v as string));
SHAPES["account.login-event"] = { ch: isCh, kind: oneOf("url", "code", "prompt", "input", "error", "done"), text: strMaxOrNull(ACCOUNT_TEXT_MAX), attempt: isOptAttempt, taken: (v) => v === undefined || isBool(v) };
SHAPES["account.login-input"] = { ch: isCh, text: strMax(ACCOUNT_LOGIN_INPUT_MAX), attempt: isOptAttempt };
SHAPES["account.login-cancel"] = { ch: isCh };
SHAPES["account.usage"] = { provider: (v) => v === null || isProvider(v) };
SHAPES["account.probe"] = { accountId: isAccountId, tokenIssuedAt: isNumOrNull, model: (v) => isStr(v) && ACCOUNT_PROBE_MODEL_RE.test(v as string), effort: (v) => v === undefined || v === null || (isStr(v) && (ACCOUNT_PROBE_EFFORTS as readonly string[]).includes(v)) };
SHAPES["account.token-rejected"] = { accountId: isAccountIdOrNull, tokenIssuedAt: isNumOrNull };
SHAPES["account.locate-session"] = { provider: isProvider, sessionId: (v) => isStr(v) && ACCOUNT_SESSION_ID_RE.test(v as string) };

/** 请求帧（带 `id`）的种类；其余带 `t` 的是通知，带 `re` 的是回复。 */
const REQUEST_TYPES = new Set(["hello", "proc.spawn", "proc.attach", "proc.list", "proc.stats", "cb.request", "root.grant", "tunnel.open", "cloak.admit", "cloak.online", "machine.info", "machine.bye", "unit.admin", "account.list", "account.switch", "account.manage", "account.login", "account.usage", "account.probe", "account.token-rejected", "account.locate-session", ...FS_OPS.map((op) => `fs.${op}`)]);
const REPLY_TYPES = new Set(["welcome", "reject", "cb.response"]);

export type ParsedFrame =
  | { kind: "request"; t: string; id: string; frame: Record<string, unknown> }
  | { kind: "notify"; t: string; frame: Record<string, unknown> }
  | { kind: "reply"; t: string | null; re: string; ok: boolean; frame: Record<string, unknown> };

/**
 * 一行 → 帧。任何不合形状的输入返回 `{ error }`，调用方记数后丢弃（不断连接、不抛）。
 * 回复帧（`re`）不要求 `t`：普通 `{re, ok}` 回执没有 `t`；带 `t` 的回复（welcome / cb.response）按 SHAPES 再查一遍。
 */
export function parseFrame(line: string): { frame: ParsedFrame } | { error: string } {
  if (line.length > FRAME_MAX_BYTES) return { error: "E2BIG" };
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { error: "EBADFRAME: not json" };
  }
  if (!isObj(raw)) return { error: "EBADFRAME: not an object" };
  const f = raw as Record<string, unknown>;
  if (isStr(f["re"])) {
    if (!isBool(f["ok"])) return { error: "EBADFRAME: reply without ok" };
    if (f["ok"] === false && !(isStr(f["code"]) && isStr(f["message"]))) return { error: "EBADFRAME: error reply without code/message" };
    const t = isStr(f["t"]) ? (f["t"] as string) : null;
    if (t !== null) {
      if (!REPLY_TYPES.has(t)) return { error: `EBADFRAME: ${t} is not a reply type` };
      if (f["ok"] === true && !shape(SHAPES[t]!)(f)) return { error: `EBADFRAME: bad ${t} shape` };
    }
    return { frame: { kind: "reply", t, re: f["re"] as string, ok: f["ok"] as boolean, frame: f } };
  }
  const t = f["t"];
  if (!isStr(t) || !Object.hasOwn(SHAPES, t)) return { error: `EBADFRAME: unknown type ${String(t)}` };
  if (!shape(SHAPES[t]!)(f)) return { error: `EBADFRAME: bad ${t} shape` };
  if (REQUEST_TYPES.has(t)) {
    if (!isStr(f["id"])) return { error: `EBADFRAME: ${t} without id` };
    return { frame: { kind: "request", t, id: f["id"] as string, frame: f } };
  }
  return { frame: { kind: "notify", t, frame: f } };
}

/**
 * `proc.stats` 回执 → 读数；形状不对 ⇒ null。普通 `{re, ok}` 回执不过 SHAPES（没有 `t`），接入端送来的字段在这里逐个验过才用
 * （威胁模型 §4 第 4 步）。
 */
export function procStatsOf(reply: Record<string, unknown>): ProcStats | null {
  if (!isNonNeg(reply["rss"]) || !isNonNeg(reply["cpuMs"]) || !isTreeEntries(reply["children"])) return null;
  return { rss: reply["rss"] as number, cpuMs: reply["cpuMs"] as number, children: reply["children"] as ProcTreeEntry[] };
}

/** `proc.exit.survivors` → 成员表；缺席 / 形状不对 ⇒ 空表（只是现场，读不出就当没有）。 */
export function procSurvivorsOf(frame: Record<string, unknown>): ProcMember[] {
  return isMembers(frame["survivors"]) ? (frame["survivors"] as ProcMember[]) : [];
}

// ─── unit.admin 的判据（1-9：Studio 发之前先判、接入端收到再判 —— 判据只有这一份）────────────────

/** 助手 `check_num` 的同一条：整数 1..9999（助手的 `^[1-9][0-9]{0,3}$` 落在 JSON 数上就是这个区间）。 */
function isUnitNum(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= UNIT_ADMIN_NUM_MIN && v <= UNIT_ADMIN_NUM_MAX;
}
/**
 * id（项目 / Assistant / 域的名字）：助手 `check_id`（不含 `/` 与控制字符、不是 `.` / `..`、不以 `.` 开头、≤ 80 码点）与协议根名 id 的
 * 字符集（FS_ROOT_RE 的 id 段：Unicode 字母 / 数字与 `._:-`）取交 —— 叫不出根名的 id 在线上本来就碰不了它的目录，放给助手只是多开一种
 * 自由字符串。比助手严的另一处：Python 的 `$` 容忍结尾一个换行，这里不容忍。
 */
const UNIT_ADMIN_ID_RE = new RegExp(`^(?!\\.)[\\p{L}\\p{N}._:-]{1,${UNIT_ADMIN_ID_MAX}}$`, "u");
function isUnitId(v: unknown): v is string {
  return typeof v === "string" && UNIT_ADMIN_ID_RE.test(v);
}
function isUnitKind(v: unknown): v is UnitAdminKind {
  return v === "p" || v === "s";
}
/** 参数对象恰好是这几个键（多一个也拒：没有「顺便捎点别的」的口子）；可选键缺席算合法。 */
function exactKeys(args: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((k) => Object.hasOwn(args, k)) && Object.keys(args).every((k) => required.includes(k) || optional.includes(k));
}

type UnitArgvBuilder = (a: Record<string, unknown>) => string[] | undefined;
/** 每个助手 op → argv（与助手 main() 的分派逐条对应：`unit create <p|s> <n> <id>` …）；参数不合 ⇒ undefined。 */
const UNIT_ADMIN_ARGV: Record<Exclude<UnitAdminOp, "list">, UnitArgvBuilder> = {
  "unit.create": (a) => {
    const { kind, num, id } = a;
    return exactKeys(a, ["kind", "num", "id"]) && isUnitKind(kind) && isUnitNum(num) && isUnitId(id) ? ["unit", "create", kind, String(num), id] : undefined;
  },
  "unit.delete": (a) => {
    const { kind, num, id } = a;
    if (!exactKeys(a, ["kind", "num"], ["id"]) || !isUnitKind(kind) || !isUnitNum(num)) return undefined;
    if (id === undefined || id === null) return ["unit", "delete", kind, String(num)];
    return isUnitId(id) ? ["unit", "delete", kind, String(num), id] : undefined;
  },
  "domain.create": (a) => {
    const { num, id } = a;
    return exactKeys(a, ["num", "id"]) && isUnitNum(num) && isUnitId(id) ? ["domain", "create", String(num), id] : undefined;
  },
  "domain.delete": (a) => (exactKeys(a, ["num"]) && isUnitNum(a["num"]) ? ["domain", "delete", String(a["num"])] : undefined),
  "member.add": (a) => memberArgv("add", a),
  "member.remove": (a) => memberArgv("remove", a),
  "reader.sync": (a) => {
    const { num, id, readers } = a;
    if (!exactKeys(a, ["num", "id", "readers"]) || !isUnitNum(num) || !isUnitId(id)) return undefined;
    if (!Array.isArray(readers) || readers.length > UNIT_ADMIN_NUM_MAX || !readers.every(isUnitNum)) return undefined;
    return ["reader", "sync", String(num), id, ...readers.map(String)];
  },
  "trash.purge": (a) => (exactKeys(a, ["kind"]) && isUnitKind(a["kind"]) ? ["trash", "purge", a["kind"]] : undefined),
};
function memberArgv(verb: "add" | "remove", a: Record<string, unknown>): string[] | undefined {
  const { domain, project } = a;
  return exactKeys(a, ["domain", "project"]) && isUnitNum(domain) && isUnitNum(project) ? ["member", verb, String(domain), String(project)] : undefined;
}

/** 一次合法的 `unit.admin`：op + 交给助手的 argv（`list` 不是助手调用 ⇒ argv 为 null）。 */
export interface UnitAdminCall { op: UnitAdminOp; argv: string[] | null }
export type UnitAdminCheck = { call: UnitAdminCall } | { code: "EACCES" | "EINVAL"; message: string };

/**
 * `unit.admin` 的 (op, args) → 助手 argv。op 表是白名单：不在表里（含助手有、Studio 不该用的 `layout *`）⇒ `EACCES`；
 * 在表里但参数不是「种类 / 号 / id」这几样、多了键、越了区间 ⇒ `EINVAL`。两种都到不了助手。
 */
export function unitAdminCall(op: unknown, args: unknown): UnitAdminCheck {
  if (typeof op !== "string" || !(UNIT_ADMIN_OPS as readonly string[]).includes(op)) {
    return { code: "EACCES", message: `unit.admin: op ${String(op).slice(0, 64)} is not in the op table` };
  }
  const known = op as UnitAdminOp;
  const bad = { code: "EINVAL" as const, message: `unit.admin ${known}: args do not match the helper contract (kind p|s, numbers ${UNIT_ADMIN_NUM_MIN}..${UNIT_ADMIN_NUM_MAX}, ids of ≤ ${UNIT_ADMIN_ID_MAX} letters/digits/._:- not starting with ".", no extra keys)` };
  if (!isObj(args)) return bad;
  const a = args as Record<string, unknown>;
  if (known === "list") return exactKeys(a, []) ? { call: { op: known, argv: null } } : bad;
  const argv = UNIT_ADMIN_ARGV[known](a);
  return argv ? { call: { op: known, argv } } : bad;
}

/** 这个 op 在接入端给助手的时限（Studio 自己的请求时限要比它长一点，让接入端的 ETIMEDOUT 先到）。 */
export function unitAdminTimeoutMs(op: UnitAdminOp): number {
  return op === "trash.purge" ? UNIT_ADMIN_PURGE_TIMEOUT_MS : UNIT_ADMIN_TIMEOUT_MS;
}

/** 截到 UNIT_ADMIN_OUT_MAX（超出补一个省略号）：接入端回 `out` 与失败消息前都过它，Studio 的收件判据按同一个上限。 */
export function unitAdminClip(s: string): string {
  return s.length > UNIT_ADMIN_OUT_MAX ? `${s.slice(0, UNIT_ADMIN_OUT_MAX)}…` : s;
}
/** 助手非零退出时失败回执的 message：`exit <n>: <stderr>`。Studio 从这里读回退出码（只作诊断）；格式两端只写这一处。 */
export function unitAdminExitMessage(status: number, stderr: string): string {
  return `exit ${status}: ${unitAdminClip(stderr.trim() || "(no stderr)")}`;
}
/** unitAdminExitMessage 的反函数；不是这个格式（接入端自己的拒绝：ENOTSUP / EINVAL / ETIMEDOUT …）⇒ null。 */
export function unitAdminExitOf(message: string): { status: number; stderr: string } | null {
  const m = /^exit (\d{1,3}): ([\s\S]*)$/.exec(message);
  return m ? { status: Number(m[1]), stderr: m[2]! } : null;
}
/** 助手子命令回执的 `out`；形状不对 ⇒ null（接入端的字节验过才用，威胁模型 §4 第 4 步）。 */
export function unitAdminOutOf(reply: Record<string, unknown>): string | null {
  const out = reply["out"];
  return typeof out === "string" && out.length <= UNIT_ADMIN_OUT_MAX + 1 ? out : null;
}

/** 组附加成员名的形状（本机账号名：字母数字开头、`._-`、≤ 32）：不合的成员接入端不回、Studio 不收。 */
export const UNIT_ACCOUNT_MEMBER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,31}$/;
const isAccountUser: Check = shape({ name: (v) => isStr(v) && UNIT_ACCOUNT_RE.test(v as string), uid: isNonNeg });
const isAccountGroup: Check = shape({
  name: (v) => isStr(v) && UNIT_ACCOUNT_RE.test(v as string),
  gid: isNonNeg,
  members: (v) => Array.isArray(v) && v.length <= UNIT_ADMIN_NUM_MAX && v.every((m) => isStr(m) && UNIT_ACCOUNT_MEMBER_RE.test(m as string)),
});
/** `list` 回执 → 账号表（只取已知字段、逐条验过）；形状不对 ⇒ null。 */
export function unitAccountsOf(reply: Record<string, unknown>): UnitAccounts | null {
  const users = reply["users"];
  const groups = reply["groups"];
  if (!Array.isArray(users) || users.length > UNIT_ACCOUNTS_MAX || !users.every(isAccountUser)) return null;
  if (!Array.isArray(groups) || groups.length > UNIT_ACCOUNTS_MAX || !groups.every(isAccountGroup)) return null;
  return {
    users: (users as UnitAccountUser[]).map((u) => ({ name: u.name, uid: u.uid })),
    groups: (groups as UnitAccountGroup[]).map((g) => ({ name: g.name, gid: g.gid, members: [...g.members] })),
  };
}

// ─── account 回执的收件判据（2-8：接入端的回复一律当不可信输入，逐字段验过、只取已知字段才用 —— 威胁模型 §4 第 4 步）────────

const isTsOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
/** 一个账号的视图；形状不对 ⇒ null（整份回执作废，不挑着用）。 */
function accountViewOf(v: unknown): AccountView | null {
  if (!isObj(v)) return null;
  const a = v as Record<string, unknown>;
  if (!isAccountId(a["id"]) || !strMax(ACCOUNT_LABEL_MAX)(a["label"]) || !strMax(ACCOUNT_DIR_MAX)(a["dir"])) return null;
  if (!isBool(a["isDefault"]) || !isBool(a["exists"]) || !isBool(a["loggedIn"]) || !isBool(a["hasToken"]) || !strMaxOrNull(ACCOUNT_EMAIL_MAX)(a["email"])) return null;
  if (!isTsOrNull(a["tokenExpiresAt"]) || !isTsOrNull(a["tokenRejectedAt"]) || !isTsOrNull(a["tokenIssuedAt"])) return null;
  return {
    id: a["id"] as string, label: a["label"] as string, dir: a["dir"] as string, isDefault: a["isDefault"] as boolean, exists: a["exists"] as boolean, email: a["email"] as string | null,
    loggedIn: a["loggedIn"] as boolean, hasToken: a["hasToken"] as boolean, tokenExpiresAt: a["tokenExpiresAt"] as number | null,
    tokenRejectedAt: a["tokenRejectedAt"] as number | null, tokenIssuedAt: a["tokenIssuedAt"] as number | null,
  };
}
function accountProviderViewOf(v: unknown): AccountProviderView | null {
  if (!isObj(v)) return null;
  const p = v as Record<string, unknown>;
  if (!isAccountId(p["active"]) || !isNonNeg(p["revision"]) || !Array.isArray(p["accounts"]) || p["accounts"].length > ACCOUNT_LIST_MAX) return null;
  const accounts = (p["accounts"] as unknown[]).map(accountViewOf);
  if (accounts.some((a) => a === null)) return null;
  return { active: p["active"] as string, revision: p["revision"] as number, accounts: accounts as AccountView[] };
}
/** `account.list` / 各种写操作回执里的 `providers`；形状不对 ⇒ null。claude 与 codex 必须在；`gemini` 缺席合法，带了就得形状对。 */
export function accountsViewOf(reply: Record<string, unknown>): AccountsView | null {
  const providers = reply["providers"];
  if (!isObj(providers)) return null;
  const claude = accountProviderViewOf((providers as Record<string, unknown>)["claude"]);
  const codex = accountProviderViewOf((providers as Record<string, unknown>)["codex"]);
  const rawGemini = (providers as Record<string, unknown>)["gemini"];
  const gemini = rawGemini === undefined ? undefined : accountProviderViewOf(rawGemini);
  return claude && codex && gemini !== null ? { claude, codex, ...(gemini ? { gemini } : {}) } : null;
}
function quotaWindowOf(v: unknown): AccountQuotaWindow | null | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const w = v as Record<string, unknown>;
  const percent = w["percent"];
  if (!(percent === null || (typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100))) return undefined;
  if (!isTsOrNull(w["resetAt"])) return undefined;
  return { percent: percent as number | null, resetAt: w["resetAt"] as number | null };
}
/** 一行额度；形状不对 ⇒ null。失败码 / 归因都是短串（≤ 200 / 500），多出来的字段不收。
 *  `refreshTrigger` 只收三个已知值；别的值只丢这一格，不丢整行（它只进日志，不该让一行额度作废）。 */
export function accountQuotaOf(v: unknown): AccountQuota | null {
  if (!isObj(v)) return null;
  const q = v as Record<string, unknown>;
  if (!isBool(q["ok"]) || !strMaxOrNull(200)(q["error"])) return null;
  const fiveHour = quotaWindowOf(q["fiveHour"]);
  const sevenDay = quotaWindowOf(q["sevenDay"]);
  const fable = quotaWindowOf(q["fable"]);
  if (fiveHour === undefined || sevenDay === undefined || fable === undefined) return null;
  const detail = q["errorDetail"];
  if (detail !== undefined && !strMax(500)(detail)) return null;
  const trigger = q["refreshTrigger"];
  const refreshTrigger = (REFRESH_TRIGGERS as readonly unknown[]).includes(trigger) ? (trigger as RefreshTrigger) : null;
  return {
    ok: q["ok"] as boolean,
    error: q["error"] as string | null,
    ...(typeof detail === "string" && detail ? { errorDetail: detail } : {}),
    ...(refreshTrigger ? { refreshTrigger } : {}),
    fiveHour,
    sevenDay,
    fable,
  };
}
function quotaMapOf(v: unknown): Record<string, AccountQuota> | null {
  if (!isObj(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > ACCOUNT_LIST_MAX) return null;
  const out: Record<string, AccountQuota> = {};
  for (const [id, raw] of entries) {
    const q = isAccountId(id) ? accountQuotaOf(raw) : null;
    if (!q) return null;
    out[id] = q;
  }
  return out;
}
/** `account.usage` 回执 → 额度表；形状不对 ⇒ null。claude 与 codex 必须在；`gemini` 缺席合法，带了就得形状对。 */
export function accountUsageOf(reply: Record<string, unknown>): AccountUsage | null {
  const claude = quotaMapOf(reply["claude"]);
  const codex = quotaMapOf(reply["codex"]);
  const gemini = reply["gemini"] === undefined ? undefined : quotaMapOf(reply["gemini"]);
  if (!claude || !codex || gemini === null || !isNonNeg(reply["fetchedAt"])) return null;
  return { fetchedAt: reply["fetchedAt"] as number, claude, codex, ...(gemini ? { gemini } : {}) };
}
/** `account.login` 回执；形状不对 ⇒ null。 */
export function accountLoginStartedOf(reply: Record<string, unknown>): AccountLoginStarted | null {
  const pty = reply["pty"];
  const ptyOk = pty === null || (isObj(pty) && isNonNeg((pty as Record<string, unknown>)["cols"]) && isNonNeg((pty as Record<string, unknown>)["rows"]));
  if (!isNonNeg(reply["pid"]) || !(reply["mode"] === "token" || reply["mode"] === "file") || !strMax(ACCOUNT_DIR_MAX)(reply["dir"]) || !strMax(64)(reply["bin"]) || !ptyOk) return null;
  return {
    pid: reply["pid"] as number, mode: reply["mode"] as AccountLoginMode, dir: reply["dir"] as string, bin: reply["bin"] as string,
    pty: pty === null ? null : { cols: (pty as { cols: number }).cols, rows: (pty as { rows: number }).rows },
  };
}
/** `account.token-rejected` 回执；形状不对 ⇒ null。 */
export function accountTokenRejectedOf(reply: Record<string, unknown>): AccountTokenRejectedResult | null {
  const providers = accountsViewOf(reply);
  return providers && isBool(reply["marked"]) ? { marked: reply["marked"] as boolean, providers } : null;
}
/** `account.locate-session` 回执：`found` 是 `{accountId, savedAt}` 或 null；形状不对 ⇒ null（当没找到）。 */
export function accountSessionLocationOf(reply: Record<string, unknown>): AccountSessionLocation | null {
  const f = reply["found"];
  return isObj(f) && isAccountId((f as Record<string, unknown>)["accountId"]) && isNonNeg((f as Record<string, unknown>)["savedAt"])
    ? { accountId: (f as Record<string, unknown>)["accountId"] as string, savedAt: (f as Record<string, unknown>)["savedAt"] as number }
    : null;
}
/** `account.probe` 回执：只收 ACCOUNT_PROBE_HEADERS 里的键、值是 ≤ 32 字符的串；形状不对 ⇒ null。 */
export function accountProbeOf(reply: Record<string, unknown>): AccountProbeResult | null {
  const headers = reply["headers"];
  if (!isNonNeg(reply["status"]) || !isObj(headers)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (!ACCOUNT_PROBE_HEADERS.includes(k) || !strMax(32)(v)) return null;
    out[k] = v as string;
  }
  return { status: reply["status"] as number, headers: out };
}
/** `account.login-event` 的终局字段（`kind:"done"`）；缺 / 形状不对的格按保守值（失败、没令牌、没核验）读。 */
export function accountLoginDoneOf(frame: Record<string, unknown>): AccountLoginDone {
  const exit = frame["exit"];
  const exitOk = isObj(exit) && isNumOrNull((exit as Record<string, unknown>)["code"]) && isStrOrNull((exit as Record<string, unknown>)["signal"]);
  const verified = frame["verified"];
  const revision = frame["revision"];
  return {
    ok: frame["ok"] === true,
    exit: exitOk ? { code: (exit as { code: number | null }).code, signal: (exit as { signal: string | null }).signal } : null,
    gotToken: frame["gotToken"] === true,
    verified: verified === "landed" || verified === "missing" || verified === "unverifiable" ? verified : null,
    revision: revision === "bumped" || revision === "unchanged" ? revision : null,
    tokenExpiresAt: isTsOrNull(frame["tokenExpiresAt"]) ? (frame["tokenExpiresAt"] as number | null) : null,
    screen: strMaxOrNull(2000)(frame["screen"]) ? (frame["screen"] as string | null) : null,
    cancelled: frame["cancelled"] === true,
  };
}

/** 同一连接内的请求 id：方向前缀 + 递增序号（Studio 用 `s`、接入端用 `a`）。 */
export function requestIdFactory(prefix: "s" | "a"): () => string {
  let n = 0;
  return () => `${prefix}${++n}`;
}

// ─── diag（诊断拉取，3-7，PROTOCOL §4.9）────────────────────────────────────

/**
 * 能拉的日志 —— **名字**，不是路径：`seat-stderr` = 这台机器会话表里那个 `ch` 的 stderr 尾巴，`usage-log` = 这台机器配置的用量日志
 *（夜间 df 采样）。路径全在接入端按本机的事实解析，协议里没有路径（威胁模型 S1 / S23）。
 */
const DIAG_LOGS = ["seat-stderr", "usage-log"] as const;
export type DiagLog = (typeof DIAG_LOGS)[number];
/**
 * 一次拉取的上限（解码后的字节）：沿用 2-5 的 `PROC_OUT_FRAME_MAX_BYTES` —— 同一种东西（一段子进程输出）、同一个数，不另立一个。
 * 用它的三处：请求的 `bytes` 超过它按它截（`diagTailCall`，两端同一条）；接入端每个会话留的 stderr 尾巴就这么长；回执超过它 Studio 当坏回执拒（`diagTailOf`）。
 */
export const DIAG_TAIL_MAX_BYTES = PROC_OUT_FRAME_MAX_BYTES;
/** Status 页不说要多少时拉多少（一屏看得完的量）。 */
export const DIAG_TAIL_DEFAULT_BYTES = 64 * 1024;
/** 回执：`data` = 尾巴的原字节（base64 —— 截断处可能落在一个 UTF-8 字符中间，解码归看的一端）；`size` = 那份日志此刻的总长；`truncated` = 前面还有没给的。 */
export interface DiagTail { data: string; size: number; truncated: boolean }
export interface DiagTailCall { what: DiagLog; ch: ChannelId | null; bytes: number }

/**
 * `diag.tail` 的判据 —— Studio 发之前（Status API 收到浏览器的请求）先判、接入端收到再判，只有这一份（与 `unitAdminCall` 同一纪律）：
 * `what` 只认 `DIAG_LOGS`；`seat-stderr` 要一个合形状的通道 id，`usage-log` 的 `ch` 必须是 null；`bytes` 是正整数，超过上限按上限截。
 * 不合 ⇒ `EINVAL`，message 不回显输入（坏输入可能就是一条想探路的路径）。
 */
export function diagTailCall(what: unknown, ch: unknown, bytes: unknown): { call: DiagTailCall } | { code: "EINVAL"; message: string } {
  if (!(DIAG_LOGS as readonly unknown[]).includes(what)) return { code: "EINVAL", message: `what must be one of ${DIAG_LOGS.join(", ")} (a log name, not a path)` };
  if (!(typeof bytes === "number" && Number.isInteger(bytes) && bytes > 0)) return { code: "EINVAL", message: "bytes must be a positive integer" };
  if (what === "seat-stderr" ? !isCh(ch) : ch !== null) return { code: "EINVAL", message: what === "seat-stderr" ? "seat-stderr needs a session channel id" : "usage-log takes no session" };
  return { call: { what: what as DiagLog, ch: ch as ChannelId | null, bytes: Math.min(bytes, DIAG_TAIL_MAX_BYTES) } };
}

/** base64 串解开后的字节数（不解码；形状由 isB64 先验过）。 */
function b64DecodedBytes(s: string): number {
  return Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}

/** `diag.tail` 回执 → 尾巴；形状不对、解码后超过 `DIAG_TAIL_MAX_BYTES` ⇒ null（Studio 记坏回执、回 E2BIG / EBADFRAME，威胁模型 §4 第 4 步）。 */
export function diagTailOf(reply: Record<string, unknown>): DiagTail | null {
  const data = reply["data"];
  if (!isB64(data) || b64DecodedBytes(data as string) > DIAG_TAIL_MAX_BYTES || !isNonNeg(reply["size"]) || !isBool(reply["truncated"])) return null;
  return { data: data as string, size: reply["size"] as number, truncated: reply["truncated"] as boolean };
}

// 信封只验三个键在场（同 unit.admin）：逐字段的判据在通道里（`diagTailCall`）—— 坏帧才拿得到一个说得清的 EINVAL，而不是整帧被丢、Studio 干等到超时
SHAPES["diag.tail"] = { what: (v) => v !== undefined, ch: (v) => v !== undefined, bytes: (v) => v !== undefined };
REQUEST_TYPES.add("diag.tail");

// ─── T269 · proc.reap（删项目时收掉项目在 Studio 之外的运行时挂钩；机器那一半在接入端）───────────────
/**
 * 删项目的 `processes` 阶段：指向项目目录的用户域 launchd job（bootout + plist 就地改名）、路径落在项目目录下的 pm2 app（接入端的监管者是
 * pm2 时 `pm2 delete` + 一次 `pm2 save`，T318）与 cwd / argv 落在项目目录下的存活进程（TERM，宽限后 KILL）都只在文件与进程所在的机器上收得了 ——
 * Studio 只说根名（`projects/<id>`），路径在接入端按本机根表解析、realpath 也在那边取。
 * 回执只有数字、job label、plist **文件名**、pm2 app 名、pid / cmd：没有机器绝对路径（§6）。
 */
export const PROC_REAP_ROOT_KINDS: readonly FsRootKind[] = ["projects"];
/** Studio 等回执的时限：launchd 与 pm2 两段并行（launchd 整段 ≤ PROC_REAP_LAUNCHD_BUDGET_MS；pm2 = ps 5 s + 整段 ≤ PROC_REAP_PM2_BUDGET_MS），
 *  之后杀进程（ps 5 s + lsof 10 s + ps 5 s + TERM 宽限 2 s + KILL 0.5 s）—— 最坏约 57.5 s，在 Studio 拿到回执、把目录挪进 .trash 之前做完；超时 Studio 记失败、删除照走。 */
export const PROC_REAP_TIMEOUT_MS = 60_000;
/** T318 · launchd 那一段（逐个 job 的 bootout）的总预算：每次 launchctl 的时限截到剩下的预算，到点还没 bootout 的 job 记 failed（plist 照样改名），不拖过 Studio 的时限。 */
export const PROC_REAP_LAUNCHD_BUDGET_MS = 25_000;
/** T318 · pm2 那一段（jlist + 逐个 delete + save）的总预算：到点还没删的 app 记 failed（`budget spent`），不拖过 Studio 的时限。 */
export const PROC_REAP_PM2_BUDGET_MS = 25_000;
/** 回执里逐条列出的上限（WARN 本来就只打前 20 条；S5）。 */
export const PROC_REAP_LIST_MAX = 20;
/** 一个被摘掉的 launchd job：`plist` / `disabledAs` 是 LaunchAgents 目录里的文件名（不是路径）。 */
export interface ProcReapJob { label: string; plist: string; bootout: "booted-out" | "not-loaded" | "failed"; disabledAs: string | null }
/** 一个命中的进程：`via` 按什么认出（cwd 在目录下 / argv 提到目录），`supervisor` = 它挂在接入端自己的监管者之下时那个监管者的 pid（不动它）。 */
export interface ProcReapProcess { pid: number; ppid: number; via: "cwd" | "argv"; cmd: string; supervisor: number | null; outcome: "terminated" | "killed" | "alive" | "supervised" }
/** T318 · 一个路径落在项目目录下的 pm2 app：`via` 按什么认出（`pm_cwd` / `pm_exec_path`），`pid` 是 pm2 记的（没有活进程 ⇒ null），
 *  `outcome` 是 `pm2 delete <pmId>` 的结果，失败时 `err` 是原因（先抹凭据再截断）。`name` 是 pm2 的 app 名，不是路径。 */
export interface ProcReapApp { name: string; pmId: number; pid: number | null; via: "cwd" | "exec"; outcome: "deleted" | "failed"; err: string | null }
/** T318 · pm2 那一段的整体结果：`apps` = 命中的 app 数（含删不掉的），`saved` = 删过之后那一次 `pm2 save` 成没成（一个都没删 ⇒ null），
 *  `err` = 读不到 app 表（`pm2 jlist` 失败 / 回的不是 JSON）或 save 失败的原因。 */
export interface ProcReapPm2 { apps: number; saved: boolean | null; err: string | null }
export interface ProcReapSummary {
  /** 指向项目目录的 launchd job 数 / 其中 bootout 且 plist 停用都做成的。 */
  launchdJobs: number;
  jobsDisabled: number;
  /** cwd / argv 落在项目目录下的存活进程数 / 收掉的 / 宽限 + SIGKILL 之后仍在的 / 归接入端的监管者管、没动的。 */
  processes: number;
  terminated: number;
  leftAlive: number;
  supervised: number;
  /** T318 · `pm2 delete` 成了的 app 数（它们的进程由 pm2 停掉，不进 `processes`）。监管者不是 pm2（拆分形态）/ 旧接入端 ⇒ 0。 */
  supervisedDeleted: number;
  jobs: ProcReapJob[];
  procs: ProcReapProcess[];
  /** T318 · 命中的 pm2 app（≤ PROC_REAP_LIST_MAX）；监管者不是 pm2 / 旧接入端 ⇒ 空。 */
  apps: ProcReapApp[];
  /** T318 · 监管者是 pm2 时这一段的结果；不是 pm2 / 旧接入端 ⇒ null。 */
  pm2: ProcReapPm2 | null;
}

/** `proc.reap` 的判据 —— Studio 发之前、接入端收到后各判一遍，只有这一份：`root` 只认 `PROC_REAP_ROOT_KINDS` 里那几种根名。不合 ⇒ `EINVAL`。 */
export function procReapCall(root: unknown): { call: { root: string } } | { code: "EINVAL"; message: string } {
  const parsed = parseFsRoot(root);
  if (!parsed || !PROC_REAP_ROOT_KINDS.includes(parsed.kind)) return { code: "EINVAL", message: `root must name a ${PROC_REAP_ROOT_KINDS.join(" / ")} tree (a root name, not a path)` };
  return { call: { root: root as string } };
}

const isReapJob: Check = shape({ label: strMax(PROC_CMD_MAX), plist: strMax(PROC_CMD_MAX), bootout: oneOf("booted-out", "not-loaded", "failed"), disabledAs: strMaxOrNull(PROC_CMD_MAX) });
const isReapProcess: Check = shape({ pid: isNonNeg, ppid: isNonNeg, via: oneOf("cwd", "argv"), cmd: strMax(PROC_CMD_MAX), supervisor: (v) => v === null || isNonNeg(v), outcome: oneOf("terminated", "killed", "alive", "supervised") });
const isReapApp: Check = shape({ name: strMax(PROC_CMD_MAX), pmId: isNonNeg, pid: (v) => v === null || isNonNeg(v), via: oneOf("cwd", "exec"), outcome: oneOf("deleted", "failed"), err: strMaxOrNull(PROC_CMD_MAX) });
const isReapPm2: Check = shape({ apps: isNonNeg, saved: (v) => v === null || isBool(v), err: strMaxOrNull(PROC_CMD_MAX) });
const isReapSummary: Check = shape({
  launchdJobs: isNonNeg, jobsDisabled: isNonNeg, processes: isNonNeg, terminated: isNonNeg, leftAlive: isNonNeg, supervised: isNonNeg,
  jobs: (v) => Array.isArray(v) && v.length <= PROC_REAP_LIST_MAX && v.every(isReapJob),
  procs: (v) => Array.isArray(v) && v.length <= PROC_REAP_LIST_MAX && v.every(isReapProcess),
  // T318 · pm2 三格：T318 之前的接入端不回 ⇒ 缺省（下面补 0 / [] / null）；回了就逐格验
  supervisedDeleted: (v) => v === undefined || isNonNeg(v),
  apps: (v) => v === undefined || (Array.isArray(v) && v.length <= PROC_REAP_LIST_MAX && v.every(isReapApp)),
  pm2: (v) => v === undefined || v === null || isReapPm2(v),
});
/** `proc.reap` 回执 → 汇总；形状不对（缺字段 / 负数 / 列表超上限 / 串超长）⇒ null（Studio 记坏回执，威胁模型 §4 第 4 步）。 */
export function procReapOf(reply: Record<string, unknown>): ProcReapSummary | null {
  if (!isReapSummary(reply)) return null;
  const r = reply as unknown as Partial<Pick<ProcReapSummary, "supervisedDeleted" | "apps" | "pm2">> & Omit<ProcReapSummary, "supervisedDeleted" | "apps" | "pm2">;
  return {
    launchdJobs: r.launchdJobs, jobsDisabled: r.jobsDisabled, processes: r.processes, terminated: r.terminated, leftAlive: r.leftAlive, supervised: r.supervised,
    supervisedDeleted: r.supervisedDeleted ?? 0,
    jobs: r.jobs.map((j) => ({ label: j.label, plist: j.plist, bootout: j.bootout, disabledAs: j.disabledAs })),
    procs: r.procs.map((x) => ({ pid: x.pid, ppid: x.ppid, via: x.via, cmd: x.cmd, supervisor: x.supervisor, outcome: x.outcome })),
    apps: (r.apps ?? []).map((a) => ({ name: a.name, pmId: a.pmId, pid: a.pid, via: a.via, outcome: a.outcome, err: a.err })),
    pm2: r.pm2 ? { apps: r.pm2.apps, saved: r.pm2.saved, err: r.pm2.err } : null,
  };
}
// 信封只验 root 在场（同 unit.admin / diag.tail）：逐字段的判据在通道里（`procReapCall`），坏值拿得到一个说得清的 EINVAL
SHAPES["proc.reap"] = { root: (v) => v !== undefined };
REQUEST_TYPES.add("proc.reap");

// ─── 5-2 · proc.reap-orphans：1-3 之前 Studio 直接起的引擎 CLI 的 pid 账（kv `cli-pid:<项目>`，升级后 Studio 读一次交过来）───────────────
/**
 * 帧类型与能力同名（接入端声明了 Studio 才发，PROTOCOL §7）。请求 `{ targets:[{pid, startedAt, root}] }`：`startedAt` = 上一个 Studio spawn 那一刻的墙钟（ms），
 * `root` = 项目根名（`projects/<id>`；主项目 / 不在租户树 ⇒ null）。回执 `{ results:[{pid, outcome, why?}] }`，outcome 只有四种：
 * `reaped` 验明正身、整棵树收掉了；`gone` 没有这个进程；`mismatch` 身份对不上（pid 被复用给了别人 / 不是引擎 CLI / 不是那个席位身份 / 在接入端自己的树里 ——
 * 一根手指都不碰，`why` 说是哪一条）；`alive` 验过身却没收掉、或此刻验不了（进程表读不到）—— Studio 留账下次再试。
 */
export const PROC_REAP_ORPHANS = "proc.reap-orphans";
export const PROC_REAP_ORPHANS_MAX = 256;
/** 账上的 spawn 时刻与进程真实启动时刻的容差（与 1-3 之前 Studio 的 reapOrphanEngines 同一个数）。 */
export const PROC_REAP_ORPHANS_START_SLACK_MS = 120_000;
export const PROC_REAP_ORPHAN_OUTCOMES = ["reaped", "gone", "mismatch", "alive"] as const;
export type ProcReapOrphanOutcome = (typeof PROC_REAP_ORPHAN_OUTCOMES)[number];
export interface ProcReapOrphanTarget { pid: number; startedAt: number; root: string | null }
export interface ProcReapOrphanResult { pid: number; outcome: ProcReapOrphanOutcome; why?: string }

/** 请求的判据（接入端收到后判；Studio 拼的就是这个形）：每条 pid > 1 的整数、startedAt 有限、root 是 `projects/<id>` 根名或 null；条数有顶。不合 ⇒ EINVAL。 */
export function procReapOrphansCall(targets: unknown): { call: { targets: ProcReapOrphanTarget[] } } | { code: "EINVAL"; message: string } {
  if (!Array.isArray(targets) || targets.length > PROC_REAP_ORPHANS_MAX) return { code: "EINVAL", message: `targets must be an array of at most ${PROC_REAP_ORPHANS_MAX}` };
  const out: ProcReapOrphanTarget[] = [];
  for (const t of targets) {
    const { pid, startedAt, root } = (t ?? {}) as Record<string, unknown>;
    if (!Number.isInteger(pid) || (pid as number) <= 1 || typeof startedAt !== "number" || !Number.isFinite(startedAt)) return { code: "EINVAL", message: "each target needs an integer pid > 1 and a finite startedAt" };
    if (root !== null && ("code" in procReapCall(root))) return { code: "EINVAL", message: "root must be a projects/<id> root name or null" };
    out.push({ pid: pid as number, startedAt, root: root as string | null });
  }
  return { call: { targets: out } };
}
SHAPES[PROC_REAP_ORPHANS] = { targets: (v) => v !== undefined };
REQUEST_TYPES.add(PROC_REAP_ORPHANS);

// ─── 3-3 · fs.watch 的合并与上限（接入端一处合并，Studio 只认一个溢出标记）──────────────────
/**
 * 接入端按 watch 合并事件的窗口（`fs.event` 的帧形不变）：一个窗口里同一个 `filename` 只发一帧 —— `rename`（出现 / 消失）压过 `change`，
 * 其余取最后一次；窗口从这一窗的第一条事件起算，到点一次发完。一次保存常见 2–3 条原始事件，合成一帧。
 */
export const FS_WATCH_COALESCE_MS = 50;
/**
 * 一个窗口里最多攒多少个不同的 `filename`（S5：有界）。超过 ⇒ 这一窗攒下的全部丢掉，只发**一帧**溢出标记
 * `fs.event { watch, event: FS_WATCH_OVERFLOW, filename: null }`：「这里有变化没送到，按整目录重扫」。持续的洪水每窗至多一帧。
 * Studio 侧 watch 跨链路重建之后同样给订阅者补一个溢出标记（断线期间的变化没人看见）—— 订阅者对它只有一种读法。
 */
export const FS_WATCH_QUEUE_MAX = 256;
export const FS_WATCH_OVERFLOW = "overflow";

// ─── 3-4 · preview（预览闸与反代在接入端，PROTOCOL §4.5）─────────────────────────────────────
/**
 * 预览在工作机上的那一半（3-4）。dev server 仍由 Studio 经 `proc.spawn` 起（同一套席位规则，没有第二条起进程的路）；接入端只做**这台机器上**
 * 才做得了的四件事：在回环上分端口（`listen(0)`）、按单元登记环回闸（`genkiai-preview-fw`）、在公网段里开闸反代（`/__gk/<token>` 换 cookie，
 * HMR 的 WebSocket 同一个口直通 —— 浏览器经预览域名由 relay 反代到这道闸，推不出基域才直连，E7）、探 dev server 起没起来。
 * 闸的 token 由控制面签（HMAC，key 不出控制面：`server/src/preview/web/preview-token.ts`），经 `preview.arm` 交给闸。接入端验不了签，它守两件事：
 * ① 这枚是控制面**此刻**交给这道闸的那一枚（换 token = 重签一枚新 nonce 的、再 arm ⇒ 旧链接与旧 cookie 立刻 403，已升级的 WS 当场断）；
 * ② 载荷绑的 (机器, 项目, 公网端口) 与期限 —— `previewTokenFits`，arm 时判一次，期限每个请求再看。
 */
export const PREVIEW_CAPABILITIES = ["preview.open", "preview.arm", "preview.probe", "preview.close", "preview.list"] as const;
/** 公网预览端口段（含两端）= 安全组放开的那一段（relay `tenant-host.ts` 的入站契约，改段两边一起改）；接入端 `GENKIAI_AGENT_PREVIEW_PORTS` 可覆盖（冒烟）。 */
export const PREVIEW_PUBLIC_PORT_RANGE: readonly [number, number] = [3000, 3099];
/** 闸的入口路径前缀：`http://<公网地址>:<闸端口>/__gk/<token>`（`previewPublicUrl`）。 */
export const PREVIEW_ENTRY_PREFIX = "/__gk/";
/** 闸 token 的寿命：过期的一律 403；Studio 在 ensure / 接回时见到过期（或快过期）就重签 —— 与换 token 同一件事。 */
export const PREVIEW_TOKEN_TTL_MS = 7 * 24 * 60 * 60_000;
/** `preview.list` 回执的条数上限（S5；一台机器同时开着的预览远少于它）。 */
const PREVIEW_LIST_MAX = 256;
const PREVIEW_TOKEN_PAYLOAD_MAX = 512;
/** token 整串的上限（只有 ASCII）= `pv1.` + 载荷 + `.` + 43 位签名，正是 `PREVIEW_TOKEN_RE` 能匹配的最长串。 */
const PREVIEW_TOKEN_MAX_BYTES = "pv1.".length + PREVIEW_TOKEN_PAYLOAD_MAX + 1 + 43;
/** `pv1.<载荷 base64url>.<HMAC-SHA256(key, "pv1.<载荷>") base64url>`：前缀与席位会话 token（`v1.`）不同，两种 token 不可互换（key 也不同）。 */
export const PREVIEW_TOKEN_RE = new RegExp(`^pv1\\.([A-Za-z0-9_-]{16,${PREVIEW_TOKEN_PAYLOAD_MAX}})\\.([A-Za-z0-9_-]{43})$`);
/** 载荷：机器、项目、公网（闸）端口、128 bit nonce（换 token 的那一下只换它与时刻）、签发 / 过期时刻（ms）。 */
export interface PreviewTokenClaims { m: MachineId; p: string; port: number; n: string; iat: number; exp: number }
/** 一枚 token 该绑的三样：哪台机器、哪个项目、哪道闸（公网端口）。 */
export interface PreviewBinding { m: MachineId; p: string; port: number }

/** 预览的项目 id：与 fs 通道的根名 `projects/<id>` 同一条判据（接入端按这个根的属主认单元、登记环回闸）。 */
function isPreviewProjectId(v: unknown): v is string {
  return typeof v === "string" && FS_ROOT_RE.test(`projects/${v}`);
}

function isPreviewPort(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1024 && v <= 65535;
}

/** **只解形状、不验真**：token → 载荷；任何一处不合形状（含超长）⇒ null。接入端（闸）只能用到这一步；验签只在 Studio。 */
export function previewTokenClaimsUnverified(token: unknown): PreviewTokenClaims | null {
  const m = typeof token === "string" && token.length <= PREVIEW_TOKEN_MAX_BYTES ? PREVIEW_TOKEN_RE.exec(token) : null;
  const text = m ? b64urlText(m[1]!) : null;
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const ok =
    typeof c["m"] === "string" && MACHINE_ID_RE.test(c["m"]) && isPreviewProjectId(c["p"]) && isPreviewPort(c["port"]) &&
    typeof c["n"] === "string" && /^[0-9a-f]{32}$/.test(c["n"]) &&
    Number.isInteger(c["iat"]) && Number.isInteger(c["exp"]) && (c["exp"] as number) > (c["iat"] as number);
  return ok ? { m: c["m"] as string, p: c["p"] as string, port: c["port"] as number, n: c["n"] as string, iat: c["iat"] as number, exp: c["exp"] as number } : null;
}

/** 绑定与期限的**唯一**判据（E13 ③）：机器、项目、公网端口三样都对得上，且没过期。接入端 arm 时判、Studio 验签后判，同这一份。 */
export function previewTokenFits(claims: PreviewTokenClaims, binding: PreviewBinding, now: number): boolean {
  return claims.m === binding.m && claims.p === binding.p && claims.port === binding.port && claims.exp > now;
}

/**
 * 预览链接里的主机 = 接入端报的公网地址（IMDSv2 public-ipv4，或运维覆盖 `GENKIAI_AGENT_PUBLIC_IP`）。只认点分 IPv4 与 DNS 名：它要拼进给人点的链接，
 * 工作机送来的串不许带路径 / 端口 / 凭据段（C12）。接入端报之前、Studio 拼之前各判一遍，判据只此一份。
 */
const PREVIEW_PUBLIC_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|(?=[a-z0-9.-]{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i;
export function isPreviewPublicHost(v: unknown): v is string {
  return typeof v === "string" && PREVIEW_PUBLIC_HOST_RE.test(v);
}

/** 入口链接的回落拼法：`http://<公网地址>:<闸端口>/__gk/<token>`（纯 http；只在 Studio 不知道自己的基域时用 —— Space 一律 `previewDomainUrl`）。 */
export function previewPublicUrl(host: string, publicPort: number, token: string): string {
  return `http://${host}:${publicPort}${PREVIEW_ENTRY_PREFIX}${token}`;
}

/**
 * 预览域名（2026-10-17，Ethan：预览走域名、流量经 relay）：`pv-<space>-<闸端口>.<基域>`，一级子域 —— `*.<基域>` 的泛解析与
 * Universal SSL 已经覆盖它，relay 按 Host 认出 `pv-` 前缀后反代到该 Space 工作机的 `<公网IP>:<闸端口>`（relay `preview-proxy.ts`）。
 * Space 名只有小写字母与数字（门户 `spaceNameShapeProblem`，不许连字符），所以末尾的 `-<端口>` 永远切得开、`pv-` 也永远撞不上
 * 任何 Space。relay 侧的解析（`parsePreviewHost`）与这里是同一个形状，relay 不 import shared，两边各自的冒烟都钉这一条。
 */
export const PREVIEW_DOMAIN_PREFIX = "pv-";
const PREVIEW_DOMAIN_LABEL_RE = /^pv-([a-z][a-z0-9]{0,29})-(\d{4,5})$/;

/** `pv-<space>-<闸端口>`（不带基域）。 */
export function previewDomainLabel(tenant: string, publicPort: number): string {
  return `${PREVIEW_DOMAIN_PREFIX}${tenant}-${publicPort}`;
}

/** 预览域名的入口链接：`https://pv-<space>-<闸端口>.<基域>/__gk/<token>`（TLS 在 Cloudflare 边缘终结）。 */
export function previewDomainUrl(tenant: string, base: string, publicPort: number, token: string): string {
  return `https://${previewDomainLabel(tenant, publicPort)}.${base}${PREVIEW_ENTRY_PREFIX}${token}`;
}

/** 一级子域标签 → `{ tenant, port }`；形状不对或端口不在公网段里 ⇒ null。 */
export function parsePreviewDomainLabel(label: string): { tenant: string; port: number } | null {
  const m = PREVIEW_DOMAIN_LABEL_RE.exec(label.toLowerCase());
  if (!m) return null;
  const port = Number(m[2]);
  if (port < PREVIEW_PUBLIC_PORT_RANGE[0] || port > PREVIEW_PUBLIC_PORT_RANGE[1]) return null;
  return { tenant: m[1]!, port };
}

/** 探活的路径：`/` 起、可打印 ASCII（Studio 拼的是 `/` 或 `/preview/web/<编码过的项目>/<nonce>/`）。 */
const PREVIEW_PROBE_PATH_RE = /^\/[\x21-\x7e]{0,2047}$/;

export interface PreviewOpenFrame { t: "preview.open"; id: string; projectId: string; public: boolean }
export interface PreviewArmFrame { t: "preview.arm"; id: string; projectId: string; token: string }
export interface PreviewProbeFrame { t: "preview.probe"; id: string; projectId: string; path: string }
export interface PreviewCloseFrame { t: "preview.close"; id: string; projectId: string }
/** `preview.open` 的回执：dev server 该绑的回环端口；公网模式另有闸占住的公网端口（经典模式 null）。 */
export interface PreviewOpened { port: number; publicPort: number | null }
export interface PreviewRecord extends PreviewOpened { projectId: string }

SHAPES["preview.open"] = { projectId: isPreviewProjectId, public: isBool };
SHAPES["preview.arm"] = { projectId: isPreviewProjectId, token: (v) => isStr(v) && (v as string).length <= PREVIEW_TOKEN_MAX_BYTES };
SHAPES["preview.probe"] = { projectId: isPreviewProjectId, path: (v) => isStr(v) && PREVIEW_PROBE_PATH_RE.test(v as string) };
SHAPES["preview.close"] = { projectId: isPreviewProjectId };
SHAPES["preview.list"] = {};
for (const t of PREVIEW_CAPABILITIES) REQUEST_TYPES.add(t);

// 回执的收件判据（接入端的回复一律当不可信输入，逐字段验过才用 —— 威胁模型 §4 第 4 步）
const isPreviewOpened: Check = (v) => isObj(v) && isPreviewPort((v as PreviewOpened).port) && ((v as PreviewOpened).publicPort === null || isPreviewPort((v as PreviewOpened).publicPort));

/** `preview.open` 回执 → 端口；形状不对 ⇒ null。 */
export function previewOpenedOf(reply: Record<string, unknown>): PreviewOpened | null {
  return isPreviewOpened(reply) ? { port: reply["port"] as number, publicPort: reply["publicPort"] as number | null } : null;
}

/** `preview.list` 回执 → 这台机器上开着的预览；形状不对 / 超过上限 ⇒ null。 */
export function previewListOf(reply: Record<string, unknown>): PreviewRecord[] | null {
  const list = reply["previews"];
  if (!Array.isArray(list) || list.length > PREVIEW_LIST_MAX || !list.every((r) => isPreviewOpened(r) && isPreviewProjectId((r as PreviewRecord).projectId))) return null;
  return list.map((r: PreviewRecord) => ({ projectId: r.projectId, port: r.port, publicPort: r.publicPort }));
}

/** `preview.probe` 回执 → dev server 回的 HTTP 状态（没连上 / 超时 ⇒ null）；形状不对 ⇒ undefined（Studio 记坏回执、按没起来算）。 */
export function previewProbeStatusOf(reply: Record<string, unknown>): number | null | undefined {
  const s = reply["status"];
  return s === null ? null : typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 999 ? s : undefined;
}

/** `preview.close` 回执 → 这个项目还攥着环回闸的端口（进程还在听那个口 ⇒ 闸留着，口放了才撤）；形状不对 ⇒ null。 */
export function previewHeldOf(reply: Record<string, unknown>): number[] | null {
  const held = reply["held"];
  return Array.isArray(held) && held.length <= PREVIEW_LIST_MAX && held.every(isPreviewPort) ? (held as number[]) : null;
}

// ─── agent.update —— 接入端包经链路推送（4-4，E17 / D21，威胁模型 S13）────────────────────────────────────────
//
// studio → agent.update.offer  { version, sha, sha256, bytes, sig } → { re, ok:true } | EAUTH（签名不对 / 没钉公钥）| EEXIST（已是这一版）| E2BIG | EBUSY
// studio → agent.update.chunk  { off, data }                          通知：tar 的字节按 PROC_OUT_FRAME_MAX_BYTES 切块、顺序发
// studio → agent.update.commit {}                                     → { re, ok:true, version } | EAUTH（字节的 sha256 ≠ 签过的）| EIO（installer 拒）
//
// 签名对象 = 整个包 tar 的 sha256（`agent-signing.ts`）；接入端**先**验签（offer），收完再核摘要（commit），才把 tar 交给本机的 install-agent.sh，
// 装好切 current-agent 之后在同一个进程里换成新本体（sessions 交接，agent/src/update.ts）。签名 / 公钥 / 摘要的线上形状在这里（帧形状归本文件）。

/** Ed25519 公钥的 SPKI DER（44 字节）base64（agent.env `GENKIAI_AGENT_SIGNING_KEY`、槽位通道 `slot.bootstrapKey` 回执的 `signingKey`）。 */
export const AGENT_SIGNING_KEY_RE = /^[A-Za-z0-9+/]{59}=$/;
/** Ed25519 签名（64 字节）base64。 */
export const AGENT_SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;
/** 包 tar 的 sha256（hex）。 */
export const AGENT_PACKAGE_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * 接入端包签名的**消息**（4-4，威胁模型 S13）：域前缀 + 整个包 tar 的 sha256（hex）。两端唯一要对上的就是这一条 —— 控制面用它签
 * （server `agent-signing.ts`），工作机用它验（agent `update.ts`），各用自己那一侧的 node:crypto：shared 是平台中立的包（web / iOS 也吃它），
 * 这里不碰 crypto。域前缀保证这把钥匙签出来的东西不会被当成别的结构。摘要不合形状 ⇒ 抛（进不了签名 / 验签）。
 */
export const AGENT_SIGNING_DOMAIN = "genkiai-agent-package-v1\n";
export function agentPackageSigningInput(sha256: string): string {
  if (!AGENT_PACKAGE_SHA256_RE.test(sha256)) throw new Error("agent package digest must be a sha256 hex");
  return `${AGENT_SIGNING_DOMAIN}${sha256}`;
}

// ─── 对端证明（wave 2，PROTOCOL §3「对端证明」，威胁模型 S36）─────────────────────────────────────────────
//
// 工作机上**任何**密钥离机之前、任何包字节被执行之前，对端先证明它持有**这个槽位**的签名私钥、而且就在被拨的那个地址上：
//   GET AGENT_PEER_PATH?n=<nonce> ⇒ 200 { listen, sig }；sig = 槽位签名钥匙（与包签名同一把，`<dataDir>/agent-signing.key`）对
//   `agentPeerProofInput(listen, nonce)` 的 Ed25519 签名。工作机核三样：listen 等于它拨的 `<IP>:<端口>`（别的槽位入口转来的证明签的是别的地址）、
//   签名对得上钉住的公钥、签的是它自己刚生成的 nonce（重放的旧证明对不上）。域行把这把钥匙的两种用途分开（包签名的消息以 AGENT_SIGNING_DOMAIN 开头）。
// 用的地方：接入端每轮拨号（引导 POST 与 WebSocket 升级之前，agent `peer.ts` `verifyPeer`）；首次开机 user-data 与 root 助手 genkiai-agent-root-sync
// 取包之前（relay `tenant-host-userdata.ts` 的内联验证器，逐字副本在 root-sync 里 —— 它们不能 import 本包）。

export const AGENT_PEER_PATH = "/agent/peer";
export const AGENT_PEER_DOMAIN = "genkiai-agent-peer-v1";
/** 32 字节随机数的小写 hex：每次证明一枚新的，由证明的**索要方**生成。 */
export const AGENT_PEER_NONCE_RE = /^[0-9a-f]{64}$/;
/** 被拨的入口地址 `<IPv4>:<端口>`（= `new URL(GENKIAI_AGENT_URL).host`；控制面这一侧 = 远程入口实际绑定的地址）。 */
export const AGENT_PEER_LISTEN_RE = /^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/;
/** 证明的**消息**（纯字符串，两端唯一要对上的一条）：域 + 地址 + nonce，换行分隔。形状不对 ⇒ 抛（进不了签名 / 验签）。 */
export function agentPeerProofInput(listen: string, nonce: string): string {
  if (!AGENT_PEER_LISTEN_RE.test(listen) || !AGENT_PEER_NONCE_RE.test(nonce)) throw new Error("peer proof needs <ipv4>:<port> and a 64-hex nonce");
  return `${AGENT_PEER_DOMAIN}\n${listen}\n${nonce}`;
}
export interface AgentPeerProof { listen: string; sig: string }
/** `GET AGENT_PEER_PATH` 的回执 → 证明；形状不对 ⇒ null（工作机当证明失败：退避重试，不是 401）。 */
export function agentPeerProofOf(body: unknown): AgentPeerProof | null {
  const b = body as { listen?: unknown; sig?: unknown } | null;
  if (!b || typeof b.listen !== "string" || !AGENT_PEER_LISTEN_RE.test(b.listen) || typeof b.sig !== "string" || !AGENT_SIGNATURE_RE.test(b.sig)) return null;
  return { listen: b.listen, sig: b.sig };
}
/** 接入端的能力名（推送更新的通道；每个接入端都声明）。 */
export const AGENT_UPDATE_CAPABILITY = "agent.update";
/** 一个包最多多少字节：沿用接入端替控制面攒着的那个上限（D16，64 MiB）—— 同一个「接入端为控制面留住的一段字节」的数，不另立。 */
export const AGENT_PACKAGE_MAX_BYTES = DISCONNECT_BUFFER_BYTES;
/**
 * 发布版本号的形状（release 目录名、tar 根 version.json 的 version、`agent.update.offer.version`）：首字符字母数字，其余只许字母数字 . _ -，
 * 没有分隔符、没有点段 —— 它会被直接拼成 `releases/<version>`（host-update-wiring review#1 F2）。判据只此一处；release-switch.sh 里的 bash 正则与它对拍。
 */
export const RELEASE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export function isReleaseVersion(v: unknown): v is string {
  return typeof v === "string" && RELEASE_VERSION_RE.test(v) && v !== "." && v !== ".." && !v.includes("..");
}

export interface AgentUpdateOfferFrame {
  t: "agent.update.offer";
  id: string;
  /** 发布版本（tar 根 version.json 的 version = 工作机上 `releases/<version>` 的名字）。 */
  version: string;
  /** 包里接入端本体的打包 sha（`dist/version.json`）：接入端拿它比自己在跑的那一份。 */
  sha: string;
  sha256: string;
  bytes: number;
  sig: string;
}
export interface AgentUpdateChunkFrame { t: "agent.update.chunk"; off: number; data: string }

SHAPES["agent.update.offer"] = {
  version: isReleaseVersion,
  sha: (v) => isStr(v) && (v as string).length > 0 && AGENT_BUILD_SHA_RE.test(v as string),
  sha256: (v) => isStr(v) && AGENT_PACKAGE_SHA256_RE.test(v as string),
  bytes: (v) => isNonNeg(v) && (v as number) > 0 && (v as number) <= AGENT_PACKAGE_MAX_BYTES,
  sig: (v) => isStr(v) && AGENT_SIGNATURE_RE.test(v as string),
};
SHAPES["agent.update.chunk"] = { off: isNonNeg, data: isB64 };
SHAPES["agent.update.commit"] = {};
REQUEST_TYPES.add("agent.update.offer");
REQUEST_TYPES.add("agent.update.commit");

/** `agent.update.commit` 回执 → 装好的版本；形状不对 ⇒ null（Studio 记坏回执）。 */
export function agentUpdateCommitOf(reply: Record<string, unknown>): { version: string } | null {
  return isReleaseVersion(reply["version"]) ? { version: reply["version"] } : null;
}
