#!/usr/bin/env node
/**
 * genkiai-agent 入口：读环境 →（machine.json 与 GENKIAI_AGENT_MACHINE 核对，不符退 78：先于任何监听）→ 起本地回调端点 → 装通道 → 收掉上一个接入端留下的会话 → 跑主循环。
 * SIGTERM / SIGINT：先向 Studio 自报原因并等回执（`machine.bye`，T347；Studio 不收 / 不在 ⇒ 不等），再关链路、关本地端点、退出；外面托管的接入端退出时**不**收会话（Studio 重启时席位不死的前提；要收会话由 Studio
 * 发 proc.signal）。可接入端一退，它的会话表就没了 —— 谁也够不着那些会话。所以每个会话起的时候在 `<GENKIAI_AGENT_DIR>/sessions/`
 * 落一条 (pid, 启动时刻)，下一个接入端启动时把 (pid, 启动时刻) 还对得上的整棵树收掉（`agent_restart_sweep`，proc.ts）。
 * Studio 自己起的接入端（GENKIAI_AGENT_EPHEMERAL=1）退出那一刻就收（proc.ts reapOnExit），落账是它被 SIGKILL 时的兜底。
 *
 * 4-4 · 换本体（经链路推来的包装好之后，update.ts）**不重启进程**：pm2 / systemd 看到的还是同一个 pid，会话还是同一个进程的子进程（退出码不丢、
 * 不必经任何托管方交接）。旧本体 `swapTo`：先 `import()` 新本体（只加载，`invokedDirectly` 为假不自跑）、跑它的 `selfCheck`（包戳、配置、机器身份 ——
 * 与 `main` 起步同一段）；过不了 ⇒ 抛回 update.ts：旧本体照跑、`current-agent` 拨回装之前的那一份（否则下一次重启就起在坏本体上）。过了才关链路、
 * 关助手 / 网关 / 闸、卸掉信号处理器；最后在**同一拍**里把会话、攒着的回调**连同还在监听的回调端点**交出去（`proc.handOver` / `cb.handOver`）并调新本体的
 * `takeOver` —— 新本体的 `main` 在第一个 await 之前就把它们收下（构造 ProcChannel / CbChannel 时；席位连 GENKIAI_INTERNAL_ASK_URL 一刻都不会
 * ECONNREFUSED）。新本体之后按自己的位置报 agentDir、按自己的版本戳报 hello，起步都过了才刷新 root 助手（update.ts `syncRootHelpers`），刷新返回后更新引擎 CLI（`updateEngineClis`）。交出去之后 `takeOver`
 * 仍失败 ⇒ 拨回链接、以 EX_SOFTWARE 退出，托管方起旧本体（root 助手没动过）。
 *
 * 5-2 · 进程级兜底只有 `runCli` 那一处：任何漏网的异常 / 未接的 reject ⇒ 记一行、以 EX_SOFTWARE（70）退出（与配错的 78 分得开）。**崩溃之后的清扫照旧收会话**
 *（决定，写在这里）：会话的 stdin / stdout / stderr 是接在上一个进程上的管道，进程一死管道就断了 —— 引擎席的输出流就是产品，新接入端认回一个没有输出、
 * 写不进 stdin 的 CLI 毫无用处（它的下一次写就是 EPIPE），而 Studio 那头的这一轮按「接入端已收掉」收尾；只有持久会话（dev server，输出可以丢）按落账认回。
 * 所以崩溃的代价靠「别崩」来降（升级 socket 的 error 监听、回执 / 助手行 / 回调账本都有界），不靠认回。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { hostname, arch } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AccountChannel, type AccountHandover } from "./account.js";
import { Agent, linkEventLevel, type Channel } from "./agent.js";
import { CbChannel, type CbHandover } from "./cb.js";
import { CloakGatewayChannel } from "./cloak-gateway.js";
import { assertExpectedMachine, loadConfig, readMachineFile, unitAdminConfigOf } from "./config.js";
import { DiagChannel } from "./diag.js";
import { FsChannel } from "./fs.js";
import type { InternalChild } from "./internal-spawn.js";
import { publicIpFromImds } from "./imds.js";
import { createLogger } from "./log.js";
import { MachineChannel } from "./machine.js";
import { HostSampler } from "./host-stats.js";
import { embeddedBuild, packageDirOf, PackageMismatchError, resolveBuild } from "./package.js";
import { PreviewChannel } from "./preview/channel.js";
import { loopbackSocketUid } from "./proc-net.js";
import { ProcChannel, type HandedSession } from "./proc.js";
import { RootGrantChannel } from "./root-grant.js";
import { cloakUpstreamOf, TunnelChannel } from "./tunnel.js";
import { UnitChannel } from "./unit.js";
import { UpdateChannel } from "./update.js";
import { unitLookupByOwner } from "./units.js";
import { dialWire } from "./wires.js";

/**
 * 4-4 · 旧本体交给新本体的一切（同一个进程）。永远是新本体收旧本体交的：多的格忽略。
 * `linkDownAt` = 链路断开的时刻（旧本体 stop 那一拍；交接时链路还在 ⇒ null，从收下那一刻算）：新本体按它续上 D16 窗口，新本体一直连不上也照样到点收会话。
 */
export interface Handover {
  sessions: readonly HandedSession[];
  linkDownAt: number | null;
  cb: CbHandover;
  /** 账号通道的 codex 凭据版本与 master 基线（account.ts `AccountHandover`）。老本体不给 ⇒ 新本体从零起。 */
  account?: AccountHandover;
}

/** 进程级兜底（`runCli`）的退出码：sysexits EX_SOFTWARE —— 代码崩了，与配错了的 EX_CONFIG（78）分得开。 */
export const EX_SOFTWARE = 70;

/** 新本体的入口（旧本体 `swapTo` 经 `import()` 调）：与 `main` 是同一段启动，只是先收下交接来的会话。 */
export function takeOver(handover: Handover): Promise<void> {
  return main(handover);
}

/**
 * 起步的那一段（`main` 与换本体前的自检共用）：包戳与旁边的 dist/version.json 对拍（2-7；不是同一次打包 ⇒ PackageMismatchError，退 78）、环境读成配置、
 * machine.json 里的身份与 GENKIAI_AGENT_MACHINE 核一遍（3-6 review：不符 ⇒ 抛 EX_CONFIG，先于任何监听）。只读，不监听、不起进程。
 */
function startup() {
  const pkgDir = packageDirOf(import.meta.url);
  const { build, versionFile } = resolveBuild(pkgDir);
  const config = loadConfig(process.env, build.version, { dir: pkgDir, node: process.execPath }, { sha: build.sha, dirty: build.dirty });
  const onFile = readMachineFile(config.dir);
  if (onFile) assertExpectedMachine(config, onFile.id);
  return { pkgDir, build, versionFile, config };
}

/** 4-4 / 5-2 · 换本体之前旧本体调的自检（新本体里的这一份）：`startup` 过得去 ⇒ 回版本号；过不去 ⇒ 抛（旧本体照跑、链接拨回）。 */
export function selfCheck(): { version: string } {
  return { version: startup().build.version };
}

export async function main(handover?: Handover): Promise<void> {
  (globalThis as Record<symbol, unknown>)[RUNTIME_FLAG] = true;
  const { pkgDir, build, versionFile, config } = startup();
  const version = build.version;
  const log = createLogger("agent", config.logLevel);
  if (!versionFile && build.sha) log.warn("package version file missing next to the bundle — cannot confirm the toolkit matches this build", { pkgDir });
  const host = async () => ({ hostname: hostname(), arch: arch(), publicIp: await publicIpFromImds() });

  // 4-4 · 交接来的会话与回调在这里**同步**收下（三个构造函数之间没有 await：旧本体卸掉监听到这里装上之间不能有任何一拍）
  const cb = new CbChannel(config, { log: log.child("cb"), ...(handover ? { handover: handover.cb } : {}) });
  // 2-8 · 模型账号：注册表 / 令牌 / auth.json 只在这台机器上（E11）。先建它（proc 要装它的凭据钩子：席位按 tag.account 本地拿令牌 / 目录），
  // 它自己要起的 CLI（登录、codex 额度探针）经 proc 的内部 spawn —— 同一套席位规则
  const account: AccountChannel = new AccountChannel({ agentDir: config.dir, env: process.env, isolation: config.isolation, spawn: (spec): InternalChild => proc.spawnInternal(spec), log: log.child("account"), handover: handover?.account });
  const proc: ProcChannel = new ProcChannel({ config, askUrl: cb.url, log: log.child("proc"), credentials: account.seatCredentials, ...(handover ? { handover: handover.sessions, handoverLinkDownAt: handover.linkDownAt } : {}) });
  if (handover) log.info("took over from the previous agent bundle", { sessions: handover.sessions.length, heldCallbacks: handover.cb.calls.length, version, sha: build.sha || null });
  // 回调端点先起：席位的 GENKIAI_INTERNAL_ASK_URL 指它，任何 spawn 之前它必须已在监听
  await cb.start();
  account.start();
  account.startCodexTend();
  // 2-1 · cb 的 `ch` 提示只填本机真在跑的会话（token 里声明的那个）；2-2 · root 放行文件落在回调 socket 所在目录，目标会话同样要在跑
  cb.useSessions((ch) => proc.isRunning(ch));
  // 交接来的（同一个进程）：上一个本体刚落的放行文件还要被 genkiai-seat-sudo 读，不清（只重布到期删）
  const rootGrant = new RootGrantChannel({ dir: dirname(cb.socketPath), isLiveSession: (ch) => proc.isRunning(ch), keepUnexpired: !!handover, log: log.child("root-grant") });
  // 上一个接入端的会话：不等收完就连 Studio（TERM → KILL 要几秒；那些会话 Studio 反正接不回，它们的 pid 在死透之前也不会被新会话复用）
  void proc.sweepLeftovers().catch((err: unknown) => log.error("agent restart sweep failed", { err: err instanceof Error ? err.message : String(err) }));
  const fs = new FsChannel(config, { log: log.child("fs") });
  // 3-4 · 预览的机器那一半（回环端口、环回闸、公网闸、探活）；dev server 本身仍经 proc.spawn 起。tunnel 的 `preview:<port>` 只通到它开着的预览
  const procNetTcp = config.procNetTcpFile ?? "/proc/net/tcp";
  const preview = new PreviewChannel({ machineId: () => config.machineId, isolation: config.isolation, unitOf: unitLookupByOwner(config.roots), env: process.env, log: log.child("preview"), dir: config.dir, acceptedBy: (port, clientPort) => loopbackSocketUid(procNetTcp, port, clientPort) });
  const tunnel = new TunnelChannel({ log: log.child("tunnel") });
  // 3-6 · CDP 网关听在这台机器上（席位与容器都在这里）：判定经 `cloak.admit` 问 Studio，字节本地进容器（与 tunnel 的 `cloak` 目标同一个落点）。
  // 绑不上（老 Studio 还占着 9222）⇒ 重试约 10 秒后拒启（决议 37：席位照 env 直连的会是没鉴权的口，"连不上 = fail closed" 不成立）
  const keepFile = join(config.dir, "cloak-keep.json");
  if (config.cloakGatewayPort != null) migrateKeepFile(keepFile, process.env["STUDIO_DATA_DIR"], log);
  const gateway = config.cloakGatewayPort == null ? null : new CloakGatewayChannel({ listenPort: config.cloakGatewayPort, upstream: cloakUpstreamOf(process.env), keepFile, peerUid: config.isolation, procNetTcpFile: procNetTcp, log: log.child("cloak") });
  if (gateway) await gateway.start({ retries: 20, delayMs: 500 });
  // 1-9 · root 助手只经这里（Studio 不再自己 sudo）：隔离关着 / 助手没装 ⇒ 一律 ENOTSUP，Studio 按「不管单元」走
  const unit = new UnitChannel({ isolation: config.isolation, ...unitAdminConfigOf(config), log: log.child("unit") });
  // 3-7 · 诊断拉取：会话 stderr 的尾巴由 proc 留着，用量日志的位置是这台机器的配置 —— 请求里只有名字
  const diag = new DiagChannel({ stderrTail: (ch) => proc.stderrTail(ch), log: log.child("diag") });
  // 4-4 · 经链路推来的包：验签 → 装 → 换本体（swapTo）
  const update = new UpdateChannel({ config, build: embeddedBuild() ? { sha: build.sha, dirty: build.dirty } : null, log: log.child("update"), swap: (entry, ver, revert) => swapTo(entry, ver, revert) });
  // T285 · 这台机器的 CPU / 内存 / 硬盘读数：每 60 秒采一次，采完推给 Studio（`machine.stats`）。根盘在前，再是接入端目录与各根（同一设备只报一次）
  const machine = new MachineChannel(version, host);
  const r = config.roots;
  const stats = new HostSampler(["/", config.dir, ...[r.projects, r.staff, r.shared, r.units].filter((d): d is string => !!d)], (s) => machine.push(s)).start();
  const channels: Channel[] = [proc, fs, cb, tunnel, machine, unit, account, rootGrant, diag, preview, update, ...(gateway ? [gateway] : [])];

  const agent = new Agent(config, channels, { dial: dialWire, publicIp: publicIpFromImds, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), cloakGateway: () => gateway?.address() ?? null }, log);
  let stopping = false;
  const stop = (sig: string, why: string = sig) => {
    if (stopping) return; // 已经在收摊（宽限里又来一个信号）
    stopping = true;
    log[linkEventLevel(config.url, true)]("signal", { sig, ...(why !== sig ? { why } : {}) }); // T290 · 本机：Studio 侧的 kill intent local_agent_stop 是同一件事
    // T347 · 关链路之前自报原因（`machine.bye`）并等 Studio 的回执（最多 AGENT_BYE_ACK_MS）：unix 线路断开不带原因，Studio 关停时要在
    // `shutdown complete.agentEarlyExit.why` 上说清这只接入端为什么先退。等的这一段不重拨（quiesce）；Studio 不在了 ⇒ 请求当场被拒，不等
    agent.quiesce();
    void machine.bye(why).then(() => {
      agent.stop(sig);
      void Promise.allSettled([cb.close(), fs.close(), gateway?.close()]).then(() => process.exit(0));
      setTimeout(() => process.exit(0), 2_000).unref();
    });
  };
  // 真信号的第二个参数是信号的编号；Studio 的启动器（local-agent.ts LAUNCHER）在 stdin EOF 时自己 emit SIGTERM、第二个参数给 `stdin_eof` ——
  // 起它的 Studio 没了，不是谁发了 SIGTERM
  const onTerm = (_sig?: unknown, origin?: unknown) => stop("SIGTERM", origin === "stdin_eof" ? "stdin_eof" : "SIGTERM");
  const onInt = () => stop("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  /**
   * 4-4 · 换成装好的新本体（见文件头）。import 失败 / 不是能交接的本体（没有 `takeOver` / `selfCheck`）/ 自检不过 ⇒ 抛回 update.ts：旧本体照跑、
   * current-agent 拨回（`revert`）。交出去之后 `takeOver` 失败 ⇒ 旧本体已经拆了，只能拨回链接、以 EX_SOFTWARE 退出让托管方起旧本体。
   */
  const swapTo = async (entry: string, ver: string, revert: () => void): Promise<void> => {
    // import 的是解开链接后的真实路径：node 的 ESM 加载器按 specifier 缓存解析结果，`current-agent/…` 这个串第二次 import 会拿到上一次解出的本体（旧的）
    const real = realpathSync(entry);
    const mod = (await import(pathToFileURL(real).href)) as { takeOver?: (h: Handover) => Promise<void>; selfCheck?: () => { version: string } };
    if (typeof mod.takeOver !== "function" || typeof mod.selfCheck !== "function") throw new Error(`${real} cannot take over live sessions (no takeOver / selfCheck export)`);
    mod.selfCheck();
    log.info("swapping to the new agent bundle", { entry: real, version: ver, sessions: proc.sessions().length });
    agent.stop(`update: swapping to ${ver}`);
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
    rootGrant.close();
    // T285 · 新本体起它自己的采样器（同一个进程）：旧的不停，每换一次包多一份 60 秒一轮的读盘与上传
    stats.stop();
    // codex master 的照看同理，而且更要紧：旧通道的节拍不停，就会和新通道拿同一把 refresh token 并发刷新（等在跑的那一次做完再交）
    await Promise.allSettled([fs.close(), gateway?.close(), preview.stop(), account.stopCodexTend()]);
    // 从这里到新本体收下之间不能有 await：会话的 close 事件 / 输出、回调端点上到的请求 在无人监听的那一拍会丢
    const h: Handover = { ...proc.handOver(), cb: cb.handOver(), account: account.handOver() };
    void mod.takeOver(h).catch((err: unknown) => {
      revert();
      process.stderr.write(`genkiai-agent: the new bundle failed to take over (current-agent switched back; exiting for the supervisor to start the previous bundle): ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exit(EX_SOFTWARE);
    });
  };
  // T309 · 本机接入端（unix:）每次 Studio 重启都起一次：与 Studio 侧 `local agent spawned` + `agent link up`（带 version / sha / dirty）同一件事 ⇒ debug（T290 `linkEventLevel` 同判据）；远程工作机照旧 INFO
  log[linkEventLevel(config.url, true)]("starting", { url: config.url, machineId: config.machineId || "(not bootstrapped)", expectedMachineId: config.expectedMachineId ?? null, version, sha: build.sha || null, dirty: build.dirty, pkgDir, isolation: config.isolation, askUrl: cb.url, cloakGateway: gateway?.address() ?? null, ...(handover ? { tookOver: handover.sessions.length } : {}) });
  // 4-4 · 换本体到这一拍才算成了（交接来的新本体，起步的每一步都过了）：这时才刷新 root 助手 —— 换不成的包，root 助手不许先换上（update.ts 文件头）。
  // 同步返回之后再更新引擎 CLI：那个 root 助手与它的 sudoers 条目可能就是这一次同步装上的。两步都不抛、不挡链路
  if (handover) void update.syncRootHelpers().then(() => update.updateEngineClis());
  await agent.run();
}

/**
 * 3-6 · 保留表（席位 `open --ttl` 的声明）从 Studio 的 `<dataDir>/cloak-keep.json` 搬到了 `<GENKIAI_AGENT_DIR>/cloak-keep.json`：同机形态的老租户第一次起
 * 新接入端时，旧文件在、新文件不在 ⇒ 拷一次（0600），保留声明不丢；之后只认新文件。拆分形态的工作机上数据目录里从没有过 Studio ⇒ 没有旧文件可搬。
 */
function migrateKeepFile(keepFile: string, studioDataDir: string | undefined, log: ReturnType<typeof createLogger>): void {
  const legacy = studioDataDir ? join(studioDataDir, "cloak-keep.json") : null;
  if (!legacy || existsSync(keepFile) || !existsSync(legacy)) return;
  try {
    mkdirSync(dirname(keepFile), { recursive: true, mode: 0o700 });
    copyFileSync(legacy, keepFile);
    chmodSync(keepFile, 0o600);
    log.info("cloak keep file migrated from the Studio data dir", { from: legacy, to: keepFile });
  } catch (err) {
    log.warn("cloak keep file not migrated", { from: legacy, to: keepFile, err: String(err) });
  }
}

/**
 * 命令行入口：跑 main，失败打一行到 stderr 退出。包版本对不上（PackageMismatchError）退 78 且不打栈 —— 那是装坏了，不是代码崩了，
 * 人要看到的是那句话本身。
 */
function runCli(): void {
  // 5-2 · 进程级兜底（只在这里装：被 import 的新本体不再装第二份）—— 见文件头
  const fatal = (kind: string) => (err: unknown): void => {
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "error", scope: "agent", msg: `fatal: ${kind}`, err: err instanceof Error ? err.stack ?? err.message : String(err) })}\n`);
    process.exit(EX_SOFTWARE);
  };
  process.on("uncaughtException", fatal("uncaughtException"));
  process.on("unhandledRejection", fatal("unhandledRejection"));
  main().catch((err: unknown) => {
    const exitCode = (err as { exitCode?: unknown } | null)?.exitCode;
    if (err instanceof PackageMismatchError || typeof exitCode === "number") {
      // 装坏了 / 配错了（版本不一致、GENKIAI_AGENT_MACHINE 与身份不符）：不打栈，人要看到的是那句话本身
      process.stderr.write(`genkiai-agent: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(err instanceof PackageMismatchError ? err.exitCode : (exitCode as number));
    }
    process.stderr.write(`genkiai-agent: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}

/** 4-4 · 这个进程里已经有一个接入端运行时（旧本体 `main` 起的）：新本体被 `import()` 进来时不许再自跑一遍（见 invokedDirectly）。 */
const RUNTIME_FLAG = Symbol.for("genkiai-agent.runtime");

/**
 * 我是不是被直接执行的（而不是被冒烟 / 换本体 import）：比**解开链接后**的真实路径 —— ESM 加载器把入口的符号链接解开了
 *（发布树经 `current` 链接、macOS 的 /var → /private/var），直接比 argv[1] 的原串会判成「不是」，接入端一声不吭地退 0。
 * 4-4：换本体时 argv[1] 是 `current-agent/dist/genkiai-agent.js`（run-agent.sh 就是这么起的），链接切过之后它解开就是**新本体自己** ——
 * 按路径判会让新本体在被 `import()` 的那一刻又跑一个没有交接的 main（第二条链路、把交接来的会话当遗留清扫）。所以先看进程里有没有运行时。
 */
function invokedDirectly(): boolean {
  if ((globalThis as Record<symbol, unknown>)[RUNTIME_FLAG]) return false;
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) runCli();
