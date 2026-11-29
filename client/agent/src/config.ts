/**
 * 接入端配置：全部来自环境变量（systemd unit / pm2 / 母舰 Studio 起本机接入端时写），没有配置文件。
 *
 *   GENKIAI_AGENT_URL           Studio 的地址：`unix:/abs/agent.sock`（母舰、旧形态）或 `ws://<IPv4>:<端口>/agent`（拆分形态：控制机私网 IP + 槽位端口；v1 不上 TLS，E5 ——
 *                             每轮拨号先核对端证明再送密钥，wave 2，peer.ts；证明签的是 `<IPv4>:<端口>`，主机名 / 缺省端口的写法永远证明不了 ⇒ 开机即退 78，`agentUrlProblem`）
 *   GENKIAI_AGENT_DIR           状态目录：machine.json（机器 id + 机器 token，0600；只在工作机上；每次拨号现读 —— 文件就是事实）
 *   GENKIAI_AGENT_BOOTSTRAP_KEY 首次引导用的一次性密钥（拆分形态的 user-data / agent.env 写）：没有 machine.json、或文件里的 token 被控制面 401 拒了，才拿它
 *                             向控制机换机器 token（规则只在 agent.ts `credential` 一处：token 只被成功的引导替换；密钥换过即在控制面作废，留在
 *                             env 文件里也只是一枚死密钥 —— 下一次 401 时试一下、被拒就忘掉。重新开通 = 控制机 `agent-machine.mjs issue` 一枚新密钥、
 *                             写进 agent.env、重启接入端）
 *   GENKIAI_AGENT_MACHINE       这台机器**应当**是哪个机器 id（可选；agent.env 写）：machine.json 里的、或引导换来的 id 与它不符 ⇒ 拒绝拨号（配置错大声失败，
 *                             不以别的机器的身份登记 —— 贴错密钥时 Studio 那头会把它当另一台机器）。判据只在 `assertExpectedMachine` 一处
 *   STUDIO_CLOAK_GATEWAY_PORT 3-6 · 席位看到的 CDP 网关端口（与 studio.env 同名：租户机 userdata / genkiai-host-migrate 铸 9222）：设了接入端就在
 *                             127.0.0.1:<端口> 起网关（cloak-gateway.ts；判定经 `cloak.admit` 问 Studio）、在 hello.host.cloakGateway 里报给 Studio；
 *                             不设 ⇒ 不起（母舰 / 开发态：席位按自己环境里的 CLOAK_HOST / CLOAK_PORT 直连）。`0` = 系统分配（只给冒烟）
 *   CLOAK_HOST / CLOAK_PORT   cloak 容器的 CDP 上游（tunnel.ts `cloakUpstreamOf`；网关连的也是它）：缺省 127.0.0.1:19222
 *   GENKIAI_AGENT_PROC_NET_TCP  网关读对端 uid 的表：缺省 /proc/net/tcp（只给冒烟指夹具）
 *   GENKIAI_AGENT_HEARTBEAT_MS  心跳间隔（缺省 15 s；冒烟压短，shared `heartbeatMs`）
 *   GENKIAI_TENANT_ROOT         租户根（`/mnt/genkiai-tenant`）：下面标「租户根」的根从它按标准布局派生（与 Studio 的 config / libraryCustomRoots 同一推法）
 *   GENKIAI_AGENT_*_ROOT        逐个覆盖（母舰：本机接入端由 Studio 起，Studio 把自己路由表里的**每一个**根都显式交过来 —— local-agent.ts）。
 *                             名字 / 变量 / 标准布局只有共享的 `HOST_ROOT_SPEC` 一张表（两边各按它读写，1-8 review nit）：
 *     GENKIAI_AGENT_PROJECTS_ROOT / _STAFF_ROOT / _SHARED_ROOT / _UNITS_ROOT      缺省 <租户根>/{projects,staff,shared,units}
 *     GENKIAI_AGENT_TMP_ROOT      单元本地临时区根（fs 根名 `tmp/<单元>`）：缺省 /var/tmp/genkiai-units，与 Studio 的 unitTmpDirFor 同一处
 *     GENKIAI_AGENT_LIB_SKILLS_ROOT / _LIB_MCP_ROOT   library 私有面（`lib-skills/<单元>` / `lib-mcp/<单元>`）：缺省 <租户根>/library-custom/{skills,mcp}/units
 *     GENKIAI_AGENT_UPLOADS_ROOT  附件分区的根（`uploads/<分区>`、`top/uploads`）：在 Studio 的 dataDir 下，不从租户根推 ⇒ 不给就不配
 *     GENKIAI_AGENT_LIBRARY_ROOT  公司知识库根（单例根 `library`）：缺省 <租户根>/library
 *     GENKIAI_AGENT_SKILLS_ROOT   公共内置 skills 根（单例根 `skills`）：缺省 <租户根>/skills
 *     GENKIAI_AGENT_LIB_PUBLIC_SKILLS_ROOT / _LIB_PUBLIC_MCP_ROOT   公共自定义根（`lib-public/skills|mcp`）：缺省 <租户根>/library-custom/{skills,mcp}
 *     GENKIAI_AGENT_LIB_PUBLIC_LEGACY_SKILLS_ROOT / _LIB_PUBLIC_LEGACY_MCP_ROOT   搬家前的旧根（`lib-public/legacy-*`，dataDir 下）：不给就不配
 *   没配的根 ⇒ fs 通道回 ENXIO（不是 ENOENT：见 fs.ts `resolveRoot`）。
 *   GENKIAI_AGENT_LOG_LEVEL     debug | info | warn | error（缺省 info）
 *   GENKIAI_AGENT_UID_ISOLATION on = 租户 uid 隔离：fs 助手与席位进程按目录属主选单元身份（units.ts），查不到就拒；
 *                             缺省关 = 以接入端自己的身份 / 固定席位用户（母舰、开发态）。**唯一**的隔离开关，见 isolationFromEnv；
 *                             hello 里报给 Studio（`host.isolation`，3-6）：与 Studio 的 STUDIO_UID_ISOLATION 不符 ⇒ 链路被拒（ECONFIG）
 *   STUDIO_UID_ISOLATION      同义的旧名：旧形态 Space 从 studio.env 起接入端时只有它；GENKIAI_AGENT_UID_ISOLATION 设了（哪怕为空）就以它为准
 *   GENKIAI_AGENT_UNIT_ADMIN    root 助手的绝对路径（unit 通道，1-9）：缺省 /usr/local/sbin/genkiai-unit-admin；不在 ⇒ unit.admin 回 ENOTSUP
 *   GENKIAI_LOCAL_ROOT          4-4 · 工作机上平台目录的根（与 install-agent.sh / run-agent.sh 同名同缺省 /opt/genkiai-studio）：经链路推来的包交给
 *                             `<根>/install-agent.sh` 装，装好的本体在 `<根>/current-agent/dist/genkiai-agent.js`（update.ts）
 *   GENKIAI_AGENT_ROOT_SYNC     4-4 · 推送装好之后 `sudo -n` 调的 root 助手（刷新 /usr/local/sbin 里的 root 助手，无参数）：缺省
 *                             /usr/local/sbin/genkiai-agent-root-sync；不在（母舰 / 开发态）⇒ 跳过、记一行（update.ts）
 *   GENKIAI_AGENT_ENGINE_CLI_UPDATE  root 助手同步之后 `sudo -n` 调的 root 助手（更新这台机器上的 claude / codex / uv，无参数）：缺省
 *                             /usr/local/sbin/genkiai-engine-cli-update；不在（母舰 / 开发态）⇒ 跳过、记一行（update.ts）
 *   GENKIAI_AGENT_SIGNING_KEY   4-4 / wave 2 · 这个槽位的签名公钥（agent-signing.ts 的线上形状；不是秘密）：**钉只有它一处** —— 首次开机 user-data 写（改装的机器由运维写进
 *                             agent.env）。没有 ⇒ 远程形态不拨号（对端证明要它，agent.ts）、推来的包一律拒（update.ts）
 *   GENKIAI_AGENT_PASSWD_FILE / GENKIAI_AGENT_GROUP_FILE   unit.admin `list` 读的账号表：缺省 /etc/passwd、/etc/group（只给冒烟指夹具）
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, isAbsolute } from "node:path";
import { AGENT_PEER_LISTEN_RE, AGENT_SIGNING_KEY_RE, AGENT_WS_PATH, heartbeatMs, HOST_ROOT_SPEC, LOCAL_MACHINE_ID, MACHINE_ID_RE, MACHINE_SECRET_RE, UNIT_LOCAL_TMP_BASE, type HostRootName, type MachineCredential } from "@genkiai-studio/shared/agent-protocol";
import { EX_CONFIG } from "./package.js";
import type { LogLevel } from "./log.js";

/**
 * fs 根 → 本机目录。四个老根必有键（null = 本机没配）；其余可缺省（缺 = 没配 ⇒ ENXIO），老的调用方 / 冒烟照旧只给四个。
 * 键与根名的对应在 fs.ts `rootPathOf`：带 id 的种类是「下一级 = id」的父目录；`top/<id>` 就是 projects / staff / shared / uploads 这四个根本身；
 * `lib-public/<id>` 查 `libPublic`；单例根 `library` / `skills` 各一个目录。
 */
export interface FsRoots {
  projects: string | null;
  staff: string | null;
  shared: string | null;
  units: string | null;
  /** 单元本地临时区根：下一级 = 单元名（genkiai-unit-admin 建成 0700 归该单元）。 */
  tmp?: string | null;
  /** library 私有面（决议 41 ②）：下一级 = 单元名，各 0700 归单元。 */
  "lib-skills"?: string | null;
  "lib-mcp"?: string | null;
  /** 附件分区的根：下一级 = 分区名（项目 id / `staff:<id>`），以接入端自己的身份碰。 */
  uploads?: string | null;
  /** 公司知识库根（单例根 `library`）。 */
  library?: string | null;
  /** 公共内置 skills 根（单例根 `skills`）。 */
  skills?: string | null;
  /** 公共自定义 skills / MCP 根与搬家前的旧根（`lib-public/<id>`）。 */
  libPublic?: { skills?: string | null; mcp?: string | null; "legacy-skills"?: string | null; "legacy-mcp"?: string | null };
}

export interface AgentConfig {
  url: string;
  dir: string;
  /** unix ⇒ `local`；ws ⇒ machine.json 里的（还没引导 ⇒ ""；agent.ts 每次拨号按文件原地改）。机器 token 不进内存配置：拨号时现读文件（agent.ts `credential`）。 */
  machineId: string;
  /** 一次性引导密钥（换成 token 或被 401 拒后 agent.ts 置 null）。 */
  bootstrapKey: string | null;
  /** `GENKIAI_AGENT_MACHINE`：这台机器应当是哪个机器 id；null = 不核。可选：手拼的配置 / 冒烟不带。 */
  expectedMachineId?: string | null;
  /** `STUDIO_CLOAK_GATEWAY_PORT`（3-6）：接入端起 CDP 网关的端口；null / 不带 = 不起。 */
  cloakGatewayPort?: number | null;
  /** `GENKIAI_AGENT_PROC_NET_TCP`：网关读对端 uid 的表（缺省 /proc/net/tcp；冒烟夹具）。 */
  procNetTcpFile?: string;
  version: string;
  /** 心跳间隔（FrameLink 执行；可选：手拼的配置 / 冒烟不带 ⇒ 缺省 HEARTBEAT_MS）。 */
  heartbeatMs?: number;
  roots: FsRoots;
  /** 租户 uid 隔离（`isolationFromEnv`）：开着时 fs 与 proc 都按根目录的属主选单元身份，查不到就拒。 */
  isolation: boolean;
  logLevel: LogLevel;
  /** 1-9 · root 助手与账号表（unit 通道）；缺省见 `unitAdminConfigOf`。可选：老的调用方 / 冒烟手拼的配置不带它。 */
  unitAdmin?: UnitAdminConfig;
  /**
   * 2-7 · 接入端包在这台机器上的位置与接入端自己的 node（进 `hello.host.agentDir` / `host.node`，Studio 据此拼席位侧工具的路径）。
   * 由入口按自己的位置给（main.ts），不来自环境变量；手拼的配置 / 冒烟不带 ⇒ hello 里不报（Studio 按老接入端处理）。
   */
  pkg?: AgentPackageLocation;
  /** 包的打包戳（hello.agent.sha / dirty，Status 页显示）：由入口按钉进本体的版本戳给（main.ts）；手拼的配置 / 冒烟不带 ⇒ hello 不报。 */
  build?: { sha: string; dirty: boolean };
  /** 4-4 · `GENKIAI_LOCAL_ROOT`：装包脚本与 current-agent 所在的根（缺省 LOCAL_ROOT_DEFAULT）。 */
  localRoot: string;
  /** 4-4 · `GENKIAI_AGENT_ROOT_SYNC`：装好推来的包之后 `sudo -n` 调的 root 助手（缺省 ROOT_SYNC_HELPER_DEFAULT；不在 ⇒ 跳过）。可选：手拼的配置 / 冒烟不带。 */
  rootSyncHelper?: string;
  /** `GENKIAI_AGENT_ENGINE_CLI_UPDATE`：root 助手同步之后 `sudo -n` 调的 root 助手（缺省 ENGINE_CLI_HELPER_DEFAULT；不在 ⇒ 跳过）。可选：手拼的配置 / 冒烟不带。 */
  engineCliHelper?: string;
  /** 4-4 / wave 2 · agent.env 钉的签名公钥（`GENKIAI_AGENT_SIGNING_KEY`）：对端证明（agent.ts）与包签名（update.ts）都只认它。 */
  signingKey?: string | null;
}

/** 工作机上平台目录的根（install-agent.sh / run-agent.sh 的 `GENKIAI_LOCAL_ROOT` 同一个缺省）。 */
export const LOCAL_ROOT_DEFAULT = "/opt/genkiai-studio";
/** 推送后刷新 root 助手的 root 助手（sudoers 放行 `<路径> ""` 这一条：无参数）。 */
export const ROOT_SYNC_HELPER_DEFAULT = "/usr/local/sbin/genkiai-agent-root-sync";
/** 推送后更新引擎 CLI 的 root 助手（sudoers 放行 `<路径> ""` 这一条：无参数）。 */
export const ENGINE_CLI_HELPER_DEFAULT = "/usr/local/sbin/genkiai-engine-cli-update";

/** 接入端包的机器位置：`dir` = 包根（`dist/genkiai-agent.js` 往上两级），`node` = 跑接入端的那个 node 的绝对路径。 */
export interface AgentPackageLocation {
  dir: string | null;
  node: string | null;
}

/** unit 通道的本机事实：助手在哪、账号表在哪（都是本机绝对路径，只在接入端这一侧，不上线 —— 协议 §6）。 */
export interface UnitAdminConfig {
  /** `GENKIAI_AGENT_UNIT_ADMIN`：缺省 /usr/local/sbin/genkiai-unit-admin（sudoers 放行的那条绝对路径；冒烟指到假助手）。 */
  helper: string;
  /** `GENKIAI_AGENT_PASSWD_FILE` / `GENKIAI_AGENT_GROUP_FILE`：缺省 /etc/passwd、/etc/group（冒烟指到夹具；生产从不设）。 */
  passwdFile: string;
  groupFile: string;
}

export const UNIT_ADMIN_DEFAULTS: UnitAdminConfig = { helper: "/usr/local/sbin/genkiai-unit-admin", passwdFile: "/etc/passwd", groupFile: "/etc/group" };

/** 配置里的 unit 通道事实；手拼的配置没带 ⇒ 缺省。 */
export function unitAdminConfigOf(config: Pick<AgentConfig, "unitAdmin">): UnitAdminConfig {
  return config.unitAdmin ?? UNIT_ADMIN_DEFAULTS;
}

function need(env: NodeJS.ProcessEnv, key: string): string {
  const v = (env[key] ?? "").trim();
  if (!v) throw new Error(`${key} is required`);
  return v;
}

function absOrNull(v: string | undefined): string | null {
  const s = (v ?? "").trim();
  if (!s) return null;
  if (!isAbsolute(s)) throw new Error(`root must be absolute: ${s}`);
  return s;
}

/** `<dir>/machine.json`：机器身份 `{id, token}`。坏了 / 没有 ⇒ null（= 未引导）。 */
export function readMachineFile(dir: string): MachineCredential | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "machine.json"), "utf8")) as { id?: unknown; token?: unknown };
    if (typeof parsed.id === "string" && MACHINE_ID_RE.test(parsed.id) && typeof parsed.token === "string" && MACHINE_SECRET_RE.test(parsed.token)) return { id: parsed.id, token: parsed.token };
  } catch {
    /* 没有 = 未引导 */
  }
  return null;
}

/**
 * 原子落盘（接入端写自己 / CLI 的小文件只有这一种写法）：同目录独占建的临时名（`wx`：不跟随预先摆好的链接、不截断别处的文件）→ 写完整个正文 → fsync →
 * rename(2) → fsync 目录。从不原地截断 —— 写到一半断电 / 盘满，盘上要么是旧的、要么是新的，不会是半个文件。失败 ⇒ 抛（临时文件已清）。
 * 正文用 `writeFileSync(fd, …)`（写到全部字节落下为止、写不下就抛）：从前一次 `writeSync` 不看返回的字节数，快满的盘上短写会把半个文件 rename 到位。
 */
export function writeFileAtomic(file: string, body: string, mode: number): void {
  const dir = dirname(file);
  const tmp = join(dir, `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", mode);
  try {
    writeFileSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, file);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      /* 已关 */
    }
    rmSync(tmp, { force: true });
    throw err;
  }
  const dirFd = openSync(dir, "r");
  try {
    fsyncSync(dirFd);
  } catch {
    /* 有的文件系统不许 fsync 目录：rename 已经落下，只是少一道持久化 */
  } finally {
    closeSync(dirFd);
  }
}

/** 落 machine.json（0600，原子）：`{id, token}`。半个文件 = 读不出 = 「未引导」，而密钥已经花掉了。失败 ⇒ 抛（调用方不拿没落盘的 token 拨号）。 */
export function writeMachineFile(dir: string, machine: MachineCredential): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dir, "machine.json"), JSON.stringify({ id: machine.id, token: machine.token }) + "\n", 0o600);
}

/** 根名 → FsRoots 里那一格（FsRoots 的键除 `lib-public/*` 外就是根名本身；`lib-public/<id>` 在 `libPublic` 里）。 */
export function fsRootDir(roots: FsRoots, name: HostRootName): string | null | undefined {
  if (name.startsWith("lib-public/")) return roots.libPublic?.[name.slice("lib-public/".length) as keyof NonNullable<FsRoots["libPublic"]>];
  return roots[name as Exclude<HostRootName, `lib-public/${string}`>];
}

/** 环境 → 每一种根的目录（按 HOST_ROOT_SPEC：`GENKIAI_AGENT_<…>_ROOT` 覆盖，否则 <租户根>/<标准布局>；tmp 缺省 UNIT_LOCAL_TMP_BASE）。 */
function rootsFromEnv(env: NodeJS.ProcessEnv): FsRoots {
  const tenantRoot = absOrNull(env["GENKIAI_TENANT_ROOT"]);
  const roots: FsRoots = { projects: null, staff: null, shared: null, units: null, libPublic: {} };
  for (const [name, spec] of Object.entries(HOST_ROOT_SPEC) as Array<[HostRootName, (typeof HOST_ROOT_SPEC)[HostRootName]]>) {
    const dir = absOrNull(env[spec.env]) ?? (tenantRoot && spec.layout ? join(tenantRoot, ...spec.layout) : null) ?? (name === "tmp" ? UNIT_LOCAL_TMP_BASE : null);
    if (name.startsWith("lib-public/")) roots.libPublic![name.slice("lib-public/".length) as keyof NonNullable<FsRoots["libPublic"]>] = dir;
    else roots[name as Exclude<HostRootName, `lib-public/${string}`>] = dir;
  }
  return roots;
}

/** 隔离开关的唯一判据（fs 与 proc 都只看 `config.isolation`，别处不读这两个环境变量）。 */
export function isolationFromEnv(env: NodeJS.ProcessEnv): boolean {
  return (env["GENKIAI_AGENT_UID_ISOLATION"] ?? env["STUDIO_UID_ISOLATION"] ?? "").trim() === "on";
}

/** `STUDIO_CLOAK_GATEWAY_PORT`：不设 ⇒ null（不起网关）；`0` ⇒ 系统分配（冒烟）；其余只认 1024–65535，写错 ⇒ 抛（与从前 Studio 的 parseCloakGatewayPort 同一条）。 */
export function cloakGatewayPortOf(env: NodeJS.ProcessEnv): number | null {
  const raw = (env["STUDIO_CLOAK_GATEWAY_PORT"] ?? "").trim();
  if (!raw) return null;
  const port = Number(raw);
  if (port === 0 && raw === "0") return 0;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`STUDIO_CLOAK_GATEWAY_PORT must be an integer port in 1024-65535 (got ${JSON.stringify(raw)})`);
  return port;
}

/**
 * `GENKIAI_AGENT_MACHINE` 的唯一判据：这枚身份（machine.json 里的、或刚引导换来的）是不是这台机器该有的。不符 ⇒ 抛（退出码 EX_CONFIG：配置错，
 * 不是代码崩）—— 贴错了引导密钥时接入端会以**别的机器**的身份登记到控制面，Studio 那头看到的是一台不认识的机器、这台真正的工作机一直「没连上」。
 */
export function assertExpectedMachine(config: Pick<AgentConfig, "expectedMachineId">, id: string): void {
  const expected = config.expectedMachineId ?? null;
  if (expected && id !== expected) throw Object.assign(new Error(`machine identity mismatch: GENKIAI_AGENT_MACHINE expects ${expected} but the credential names ${id} — wrong bootstrap key or stale machine.json`), { exitCode: EX_CONFIG });
}

/**
 * `GENKIAI_AGENT_URL` 的形状（判据只此一处）：`unix:/<绝对路径>`，或逐字就是 `ws://<IPv4>:<端口>/agent` —— 对端证明签的是被拨的 `new URL(url).host`，它必须合
 * shared `AGENT_PEER_LISTEN_RE`；主机名、缺省端口（80 被 URL 吃掉，host 里就没有端口）、`010.` 这类被 URL 改写过的写法都永远证明不了，只会每轮退避。干净 ⇒ null。
 */
export function agentUrlProblem(url: string): string | null {
  if (/^unix:\//.test(url)) return null;
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    /* 下面按形状不对报 */
  }
  if (AGENT_PEER_LISTEN_RE.test(host) && url === `ws://${host}${AGENT_WS_PATH}`) return null;
  return `GENKIAI_AGENT_URL must be unix:/abs/path or literally ws://<IPv4>:<port>${AGENT_WS_PATH} (the peer proof signs <IPv4>:<port>; a host name, a default port or a rewritten address can never pass it), got ${url}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, version = "0.0.0", pkg?: AgentPackageLocation, build?: AgentConfig["build"]): AgentConfig {
  const url = need(env, "GENKIAI_AGENT_URL");
  const urlProblem = agentUrlProblem(url);
  if (urlProblem) throw Object.assign(new Error(urlProblem), { exitCode: EX_CONFIG });
  const dir = need(env, "GENKIAI_AGENT_DIR");
  const level = (env["GENKIAI_AGENT_LOG_LEVEL"] ?? "info").trim() as LogLevel;
  const expectedMachineId = (env["GENKIAI_AGENT_MACHINE"] ?? "").trim() || null;
  if (expectedMachineId && !MACHINE_ID_RE.test(expectedMachineId)) throw new Error(`GENKIAI_AGENT_MACHINE must match ${MACHINE_ID_RE}, got ${JSON.stringify(expectedMachineId)}`);
  const signingKey = (env["GENKIAI_AGENT_SIGNING_KEY"] ?? "").trim() || null;
  if (signingKey && !AGENT_SIGNING_KEY_RE.test(signingKey)) throw new Error("GENKIAI_AGENT_SIGNING_KEY must be the base64 SPKI of an Ed25519 public key (60 chars)");
  return {
    url,
    dir,
    machineId: url.startsWith("unix:") ? LOCAL_MACHINE_ID : (readMachineFile(dir)?.id ?? ""),
    bootstrapKey: (env["GENKIAI_AGENT_BOOTSTRAP_KEY"] ?? "").trim() || null,
    expectedMachineId,
    cloakGatewayPort: cloakGatewayPortOf(env),
    procNetTcpFile: absOrNull(env["GENKIAI_AGENT_PROC_NET_TCP"]) ?? "/proc/net/tcp",
    version,
    heartbeatMs: heartbeatMs(env),
    roots: rootsFromEnv(env),
    isolation: isolationFromEnv(env),
    logLevel: ["debug", "info", "warn", "error"].includes(level) ? level : "info",
    unitAdmin: {
      helper: absOrNull(env["GENKIAI_AGENT_UNIT_ADMIN"]) ?? UNIT_ADMIN_DEFAULTS.helper,
      passwdFile: absOrNull(env["GENKIAI_AGENT_PASSWD_FILE"]) ?? UNIT_ADMIN_DEFAULTS.passwdFile,
      groupFile: absOrNull(env["GENKIAI_AGENT_GROUP_FILE"]) ?? UNIT_ADMIN_DEFAULTS.groupFile,
    },
    ...(pkg ? { pkg } : {}),
    ...(build ? { build } : {}),
    localRoot: absOrNull(env["GENKIAI_LOCAL_ROOT"]) ?? LOCAL_ROOT_DEFAULT,
    rootSyncHelper: absOrNull(env["GENKIAI_AGENT_ROOT_SYNC"]) ?? ROOT_SYNC_HELPER_DEFAULT,
    engineCliHelper: absOrNull(env["GENKIAI_AGENT_ENGINE_CLI_UPDATE"]) ?? ENGINE_CLI_HELPER_DEFAULT,
    signingKey,
  };
}
