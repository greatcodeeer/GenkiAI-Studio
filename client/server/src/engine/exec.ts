/**
 * 租户工作负载的执行缝（exec seam）—— 1-1 起它只做两件事：**组装 env**，然后**经接入端起进程**。
 *
 * 历史：池机时代（W5–W8）这里按 `STUDIO_EXEC_MODE` 在 `local` 与 `podman` 之间翻译；T148 起只剩 `local`；T157 / 2026-09-24 起
 * 席位身份（sudo / genkiai-seat-run / fd 3 env 块 / sudoers 探测 / 以席位身份发信号与探活）都长在这里。1-1（Studio 拆分）把
 * 「决定以谁的身份、怎么起」整体搬进接入端（`client/agent/src/seat.ts`，PROTOCOL §4.1）：Studio 不再知道 uid、不拼 sudo、
 * 不自己 spawn 租户进程、也不再替接入端预筛平台凭据（env 是增量，增量表达不了「删掉」；席位环境的白名单只在接入端做一次）。
 * 缝本身仍是全部租户负载 spawn / exec 的**唯一入口**（T115 教训：谁在缝外自己起进程，身份 / 治理就会漏；守卫 smoke:exec-seam）。
 *
 * 还留在这里的只有 env 组装：CDP 网关追加项（`augmentSeatEnv`）、模型账号的 `tag.account`（2-8：只说 `{provider, id}`，令牌与目录由接入端
 * 起进程那一刻本地并入 —— E11，`proc.spawn.secrets` 从此只装本 Space 自己绑的凭据）、席位会话临时区根（`ensureSeatTmpRoot`，boot 时算一次交给本机接入端）、只送增量（`tenantEnvDelta`）、
 * 2-1 的席位会话 token（`GENKIAI_SEAT_TOKEN`：每次 spawn 按 (机器, 归属, ch) 铸、会话退出即作废，seat-token.ts）。
 * 身份判据在 units/identity.ts，退役形态的检查在启动时（config.ts `assertExecMode`）。
 */
import type { ExecFileOptions, SpawnOptions, SpawnOptionsWithStdioTuple, StdioPipe } from "node:child_process";
import { isSeatBinary, linkGraceMs, REVIEW_AUTH_TOKEN_ENV, SEAT_BINARIES, type ChannelId, type FdOffsets, type ProcMember, type ProcSession, type ProcSignalScope, type ProcStats } from "@genkiai-studio/shared/agent-protocol";
import { mkdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { CliAccountProvider } from "@genkiai-studio/shared/types";
import { fileURLToPath } from "node:url";
import { agentEnvBaseline, agentLinkFor, agentRelinker } from "../agent-client/boot.js";
import { activeAccountRef } from "../cli-credentials.js";
import { agentAttach, agentExecFile, agentSpawn, type AgentChild, type AgentExecFileOptions, type AgentRelinker } from "../agent-client/child.js";
import type { AgentLinkHost } from "../agent-client/link-host.js";
import { procSessionsOf } from "../agent-client/reconcile.js";
import { confirmKillIntent, noteKillIntent, type KillIntent, type KillSource } from "../kill-intent.js";
import { seatTokens, withSeatToken } from "../seat-token.js";
import { seatUser } from "../units/identity.js";
import { seatMachinePath } from "./seat-files.js";
import type { TenantCtx } from "./tenant-env.js";

export { instanceWorkloadCtx, TENANT_IDENTITY_ENV, tenantEnvDelta, type TenantCtx } from "./tenant-env.js";

// ─── env 组装 ──────────────────────────────────────────────────────────────

/** 以席位身份起的二进制（按 basename 判）：只有 shared 那一份（接入端 seat.ts、root 侧 genkiai-seat-run 同一张表）；只有它们并 CDP 网关追加项、带账号引用。 */
export { isSeatBinary, SEAT_BINARIES };

/**
 * W1（决议 36）：席位 env 的**追加项** —— CDP 网关（CLOAK_HOST / CLOAK_PORT 指网关 + 本单元的 CLOAK_TOKEN）。studio.ts 起了网关才装；
 * 返回 null（负载没有单元 / 没装）⇒ env 不动。只并给席位二进制（claude / codex / 包管理器）：git 与宿主工具用不着浏览器。
 */
export type SeatEnvAugment = (ctx: TenantCtx | undefined) => Record<string, string> | null;
let seatEnvAugment: SeatEnvAugment | null = null;
export function configureSeatEnvAugment(fn: SeatEnvAugment | null): void {
  seatEnvAugment = fn;
}
export function augmentSeatEnv<E extends NodeJS.ProcessEnv>(env: E, ctx: TenantCtx | undefined): E {
  const extra = seatEnvAugment?.(ctx);
  return extra ? { ...env, ...extra } : env;
}

/**
 * 2-8（E11 / C13）：席位二进制用哪个模型账号 —— cli-credentials.ts 的镜像里的活跃账号 id（`activeAccountRef`）。Studio 只把 `{provider, id}` 放进
 * `proc.spawn.tag.account`；令牌、CLAUDE_CONFIG_DIR / CODEX_HOME / `agy` 的账号环境由接入端起进程那一刻按它本地查注册表并入（client/agent/src/account.ts
 * `seatCredentials`）。自建端点（ANTHROPIC_BASE_URL）不给 CLI 读的令牌名（改名给席位里的独立 Claude 跑手）的那条不变量也在接入端守（seat.ts `withSeatCredentials`）。
 * 只有 claude / codex / agy 三个引擎二进制问（包管理器与宿主工具用不着模型账号）。`agy`（Antigravity CLI）跑的是 gemini 账号。
 */
export type SeatAccountRef = { provider: CliAccountProvider; id: string };
function seatAccountFor(command: string): SeatAccountRef | null {
  const bin = basename(command);
  if (bin === "agy") return activeAccountRef("gemini");
  return bin === "claude" || bin === "codex" ? activeAccountRef(bin) : null;
}

/** 只许经 secrets 指名进席位的键：Review 自建端点的 key（project-settings.ts `reviewModelSecrets`，调用方显式交给 spawn 的 seatSecrets）。
 *  env 里的同名值（Studio 自己环境里继承来的、调用方误放的）一律剥掉，不进 env 增量，也不升格成 secrets。 */
const SECRET_ONLY_ENV: readonly string[] = [REVIEW_AUTH_TOKEN_ENV];
function withoutSecretOnlyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!SECRET_ONLY_ENV.some((k) => env[k] !== undefined)) return env;
  const rest = { ...env };
  for (const k of SECRET_ONLY_ENV) delete rest[k];
  return rest;
}

/**
 * 一次 spawn 要交给接入端的三样东西：**env**（`agentSpawn` 按 `tenantEnvDelta` 只送增量）、**指名放行的凭据**（`proc.spawn.secrets`：只有本 Space
 * 自己绑的 seatSecrets）与**账号引用**（`tag.account`，2-8）。席位环境的白名单（SEAT_ENV_ALLOW）只在接入端做：它对「接入端环境 + 增量」过筛子，
 * 再**之后**并入 secrets、再之后按账号引用本地并入模型账号的令牌 —— review#1 F1 那条「先筛、再指名放」的次序由接入端守。
 * - 席位二进制：env + CDP 网关追加；secrets = 租户绑的 seatSecrets；claude / codex / agy 另带 `account`（模型账号令牌**不在** secrets 里，E11）；
 * - 其余（git / node / 宿主工具）：env 原样，seatSecrets 原样随 secrets 走（接入端并进去，与从前 `{...env, ...seatSecrets}` 同义）。
 * - 两种都先从 env 剥掉 `SECRET_ONLY_ENV`：这些键只认调用方显式给的 seatSecrets。
 * 纯函数（除了读账号镜像），冒烟直验。
 */
export function seatSpawnEnv(
  ctx: TenantCtx | undefined,
  command: string,
  env: NodeJS.ProcessEnv | undefined,
  seatSecrets?: Readonly<Record<string, string>> | null,
): { env: NodeJS.ProcessEnv; secrets: Record<string, string> | null; account: SeatAccountRef | null } {
  const base = withoutSecretOnlyEnv(env ?? process.env);
  const tenant = Object.fromEntries(Object.entries(seatSecrets ?? {}).filter(([, v]) => !!v));
  const secrets = Object.keys(tenant).length ? tenant : null;
  if (!isSeatBinary(command)) return { env: base, secrets, account: null };
  return { env: augmentSeatEnv(base, ctx), secrets, account: seatAccountFor(command) };
}

/**
 * 席位 CLI（claude）会话临时区的根目录。claude CLI 默认把 tasks/scratchpad 落在 `/tmp/claude-<uid>/<项目路径转名>/<sessionId>/`，
 * 有人把其中一段手工做成符号链接，CLI 就判 "moved or linked" 并**拒绝所有 shell 执行**
 * （Bug qmtjxf379…）。对策：把根显式指到一个**由我们建、归我们所有**的普通目录（CLI 要求 "a private (0700) directory you own"）。
 *
 * 落点 = 装机根（repoRoot）同级的 `<名>-seat-tmp/`（钉在 repoRoot 同级：放进 projectsRoot 会被当成一个项目）。
 * - `STUDIO_SEAT_TMP_ROOT`（宿主显式设，绝对路径）在任何形态下都优先；
 * - 否则**仅母舰 / 开发态**（`seatUser()` 为空）自动推导；租户 seat 形态不接管（换用户的席位写不进平台建的 0700 根）；
 * - 建不出来 ⇒ undefined、回落 CLI 默认，绝不因此让席位起不来。
 *
 * 幂等：每次启动调用。结果写进 `process.env`（Studio 自己的装配环节读它），并由 boot 显式交给本机接入端（`STUDIO_SEAT_TMP_ROOT`）。
 */
export function ensureSeatTmpRoot(repoRoot: string | undefined): string | undefined {
  const create = (dir: string): string | undefined => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      process.env["STUDIO_SEAT_TMP_ROOT"] = dir;
      return dir;
    } catch {
      return undefined;
    }
  };
  const explicit = (process.env["STUDIO_SEAT_TMP_ROOT"] ?? "").trim();
  if (explicit) return isAbsolute(explicit) ? create(explicit) : undefined;
  if (seatUser()) return undefined;
  if (!repoRoot || !isAbsolute(repoRoot)) return undefined;
  return create(join(dirname(repoRoot), `${basename(repoRoot)}-seat-tmp`));
}

// ─── 起进程：经接入端 ────────────────────────────────────────────────────────


/**
 * 调用方用到的 `ChildProcess` 子集（`AgentChild` 实现它）。信号缺省打整棵树（1-3：接入端在工作机上找全树，Studio 不扫 ps）。
 * `pid` 只是工作机上的号码（日志 / 死者回查用）—— Studio 从不拿它发信号、探活。
 */
export interface TenantChild {
  /** 接入端会话的通道 id（1-3：重附、落库、无主收掉都按它认）。 */
  readonly ch: ChannelId;
  readonly pid: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  /** 接入端替我们收掉会话时的原因（`ECTRLGONE` …）；自然退出 / 我方信号为 null。 */
  readonly killedBy: string | null;
  /** 外杀时会话进程组里还活着的成员（接入端在 proc.exit 里带来）；别的死法为空。 */
  readonly survivors: readonly ProcMember[];
  /** 链路断着、在等接回（resumeAcrossLinks 之后才会有这一态）；领头已退、被 holdRelease 留住的句柄在这台机器没有链路时也读作 detached（够不着 ≠ 不在）。 */
  readonly detached: boolean;
  /** 已经收到 exit，或句柄已作废（链路断了且接不回）：「这个会话还在不在」只认这一格（1-3：不再按 pid 探活）。 */
  readonly settled: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  /** 带意图发信号：接入端在发**之前**落一行（T191）。要在 Studio 自己的账本也留痕，用 `killTenant`。`scope` 缺省 `tree`。 */
  killWithIntent(signal: NodeJS.Signals | number, intent: KillSource, opts?: { scope?: ProcSignalScope }): boolean;
  /** 会话树的 RSS / CPU / 子进程（接入端算）；拿不到 ⇒ null。 */
  stats(): Promise<ProcStats | null>;
  /** 领头已退、被 holdRelease 留住：组里还有没有成员 —— 接入端确定答复才是 true / false，问不到 / 问的途中断了 / 超时 ⇒ null（不知道）。 */
  groupAlive(): Promise<boolean | null>;
  /** 引擎席的落库账接管 ack（seat-journal）：之后只有 `ackTo` 才让接入端丢缓冲。 */
  holdAcks(): void;
  ackTo(seen: FdOffsets): void;
  /** exit 之后先不 release（领头退了、组里还有成员的启动器型命令：留着句柄发整棵树的信号、读数），用完 `release()`。 */
  holdRelease(): void;
  release(): void;
  delivered(): FdOffsets;
  resumeAcrossLinks(relinker: AgentRelinker, windowMs: number): void;
  on(event: "detached" | "reattached", listener: () => void): this;
  on(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  once(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (err: Error) => void): this;
  removeAllListeners(event?: "exit" | "close" | "error"): this;
}

/** 三个标准流都是 pipe 时的形状（与 node 的 `ChildProcessByStdio<Writable, Readable, Readable>` 同义）。 */
export interface TenantPipedChild extends TenantChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
}

/** 起来了（resolve）或起不来（reject，错误与 node 的 `error` 事件同形：errno / EUNREACHABLE / 接入端规则拒的 EACCES·EPERM）。 */
function spawned(child: AgentChild): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      child.off("spawn", onSpawn);
      reject(err);
    };
    const onSpawn = () => {
      child.off("error", onError);
      resolve();
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

/**
 * 租户工作负载 spawn 的唯一入口。**异步**：接入端回了 spawn 才 resolve（此刻 `child.pid` 已在，与从前同步 spawn 之后同样可读）；
 * 起不来 ⇒ reject —— 从前经 `error` 事件报的 ENOENT 一类，现在在 await 处抛（调用方把原来的 error 支挪到 catch）。
 * 之后的 `exit` / `close` 在下一拍之后才会发：await 回来立刻挂监听，一个都不会漏。
 * `tag` 进 `proc.spawn.tag`（接入端清单里带着，1-3 的重附据此认领）。
 */
/**
 * 执行缝在 node 的 spawn 选项之外多认的两样：`persistent`（3-4 review：会话归机器，接入端退出 / 控制面失联不收、接入端重启后认回 —— 只给 dev server）；
 * `routine`（T309 · `proc.spawn.routine`：常规周期席，接入端把起那一行与干净的树杀收尾落 debug —— 只给 cron 席）；
 * `summarized`（T314 · `proc.spawn.summarized`：Studio 自己有汇总行的会话，接入端把起那一行与干净的退落 debug、异常退仍 1 行 INFO 带现场 —— 只给宿主 Verify 的 pnpm 脚本）。
 */
export type TenantSpawnExtras = { persistent?: boolean; routine?: boolean; summarized?: boolean };

/**
 * 5-2 · spawn 的 cwd 是 **Studio 视角**的路径，在这里（且只在这里）换成工作机上的机器路径（`seatMachinePath`，与 git 执行口 / 席位文件同一个翻译口）。
 * 调用方不许先换（拆分形态下换两次 = EXDEV）；argv 里的路径实参由调用方经 `seatMachinePath` 换（tenant-fs-static ⑥）。换不出 ⇒ 抛，不起进程。
 */
function machineCwd(ctx: TenantCtx, cwd: SpawnOptions["cwd"]): string | undefined {
  if (cwd === undefined) return undefined;
  return seatMachinePath(ctx, typeof cwd === "string" ? cwd : fileURLToPath(cwd));
}
export function tenantSpawn(
  ctx: TenantCtx,
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe> & TenantSpawnExtras,
  seatSecrets?: Readonly<Record<string, string>>,
  tag?: Record<string, unknown>,
): Promise<TenantPipedChild>;
export function tenantSpawn(ctx: TenantCtx, command: string, args: readonly string[], options: SpawnOptions & TenantSpawnExtras, seatSecrets?: Readonly<Record<string, string>>, tag?: Record<string, unknown>): Promise<TenantChild>;
export function tenantSpawn(
  ctx: TenantCtx,
  command: string,
  args: readonly string[],
  options: SpawnOptions & TenantSpawnExtras,
  seatSecrets?: Readonly<Record<string, string>>,
  tag: Record<string, unknown> = {},
): Promise<TenantChild> {
  try {
    const link = agentLinkFor(ctx);
    // T158 · `seatSecrets` = 本 Space 自己绑的凭据，**指名**放行到席位；身份与怎么起由接入端按 ctx 判
    const { env, secrets, account } = seatSpawnEnv(ctx, command, options.env, seatSecrets);
    // 2-8 · 账号引用进 tag（调用方显式给了就用它的）：接入端按它本地并入令牌 / 目录，令牌不过连接
    if (account && tag["account"] === undefined) tag = { ...tag, account };
    // 2-1 · 通道 id 先分好：会话 token 绑定 (机器, 归属, ch)，ch 由这里定、随 proc.spawn 下发
    const ch = link.newChannelId();
    const seat = withSeatToken(env ?? process.env, ctx, link.machineId, ch);
    const child = agentSpawn(link, ctx, command, args, { ...options, cwd: machineCwd(ctx, options.cwd), env: seat.env, envBase: agentEnvBaseline(), ch }, secrets, tag);
    if (seat.minted) retireSeatTokenOnClose(child);
    return spawned(child).then(() => child);
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * 2-1 · 会话 token 的作废点：句柄 close（进程退出、起不来、链路断了接不回 —— 三条路都以 close 收尾，child.ts）。之后这个会话留下的
 * 后台进程拿着那枚 token 回调，一律 401 `seat_token_revoked`。
 */
function retireSeatTokenOnClose(child: TenantChild): void {
  child.once("close", () => seatTokens()?.retire(child.ch));
}

/**
 * 接回接入端上已有的会话（1-3，E3）：从 `from`（自己落库的偏移；不关心旧输出就给清单里的当前长度）起重放、之后照常流。
 * 链路此刻不通 ⇒ 抛 EUNREACHABLE（不排队）。`resumable` ⇒ 之后链路断了不结束句柄、同机新链路一来就接回（预览 / 引擎席用）。
 */
export function tenantAttach(ctx: TenantCtx, ch: ChannelId, from: FdOffsets, tag: Record<string, unknown> = {}, resumable = false): TenantPipedChild {
  return tenantAttachOn(agentLinkFor(ctx), ch, from, tag, resumable);
}

/**
 * 接回的**唯一**口子（5-2）：`tenantAttach` 按 ctx 取链路后走这里；会话对账（reconcile.ts）手里本来就是那条刚起来的链路，也走这里 ——
 * 从前对账直接调 `agentAttach`，接回的引擎会话退出时 token 不作废（review minor 6）。
 */
export function tenantAttachOn(link: AgentLinkHost, ch: ChannelId, from: FdOffsets, tag: Record<string, unknown> = {}, resumable = false): TenantPipedChild {
  const child = agentAttach(link, ch, from, tag) as unknown as TenantPipedChild;
  if (resumable) makeResumable(child);
  // 2-1 · 接回的会话手里是上一个 Studio 铸的 token（有效靠 hello 里「还在跑」，boot.ts carry）：它退出时同样作废
  retireSeatTokenOnClose(child);
  return child;
}

/**
 * 句柄改成「链路断了等接回」：等的上限 = `linkGraceMs`（D16 窗口 + 余量，shared/agent-protocol.ts 一处）—— 过了窗口接入端按自己的时钟收掉会话，
 * 这边留足余量等它报 ECTRLGONE（接回时看到），或确认连不回来。
 */
export function makeResumable(child: TenantChild): void {
  const relinker = agentRelinker();
  if (relinker) child.resumeAcrossLinks(relinker, linkGraceMs(process.env));
}

/** 接入端此刻的会话清单（形状逐条验过；链路不通 ⇒ 抛 EUNREACHABLE）。 */
export async function tenantSessions(ctx: TenantCtx): Promise<ProcSession[]> {
  const link = agentLinkFor(ctx);
  return procSessionsOf(await link.request("proc.list"), link.machineId);
}

/** promise 形态（git 唯一执行口用它）：错误对象与 `promisify(execFile)` 同形（code / killed / signal / stdout / stderr）。 */
export function tenantExecFile(
  ctx: TenantCtx,
  file: string,
  args: readonly string[],
  options?: ExecFileOptions & { encoding?: BufferEncoding },
): Promise<{ stdout: string; stderr: string }> {
  try {
    const link = agentLinkFor(ctx);
    // 席位二进制（`claude --version` 体检）照样拿 CDP 追加项（与 tenantSpawn 同一份组装）；账号引用不带：一次性命令接入端按活跃账号定
    const { env } = seatSpawnEnv(ctx, file, options?.env);
    const opts: AgentExecFileOptions = { ...(options ?? {}), cwd: machineCwd(ctx, options?.cwd), env, envBase: agentEnvBaseline() };
    return agentExecFile(link, ctx, file, args, opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * 带留痕给租户会话发信号（整棵树）：T191 的纪律两边都守 —— Studio 自己的账本先记（死者回查 `lookupKillIntent` 读它），
 * 再经接入端发（接入端在发之前也记一行），按「这一帧送没送出去」回填送达。`intent.pids` 缺省 = 会话的 pid。
 */
export function killTenant(child: TenantChild, signal: NodeJS.Signals, intent: KillIntent): boolean {
  const pids = intent.pids ?? (child.pid ? [child.pid] : []);
  const handle = noteKillIntent({ ...intent, pids }, signal);
  const ok = child.killWithIntent(signal, intent.source);
  confirmKillIntent(handle, ok);
  return ok;
}
