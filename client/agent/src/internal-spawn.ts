/**
 * 接入端**自己**要起的 CLI（工作包 2-8：账号通道的登录、codex 额度探针）。
 *
 * 为什么不走 proc.spawn 的会话表：Studio 的对账（1-3）只认自己起、自己落过账的会话 —— 接入端内部的进程出现在 `proc.list` 里会被当无主会话收掉；
 * 它们也不需要偏移、ack、重附（登录会话随起它的链路走，探针 25 s 就收）。
 * 为什么还要过席位规则：起的仍是席位二进制（claude / codex / agy），命令表、身份（固定席位用户的 sudo -u）、env 白名单（seatEnv：继承来的
 * CLAUDE_CODE_OAUTH_TOKEN、平台密钥都进不去）、pty 中继一样不少 —— 与 Studio 请求的 spawn 同一份 `planSpawn`，只是不装账号通道的凭据钩子：账号通道自己定目录，
 * 登录的环境里本来就不许有令牌。调用方要在白名单之后定的键（`accountEnv`：`agy` 登录的账号环境）走钩子的同一个位置并入。
 * 收尾：`terminate` = 先落一行 kill intent（T191），整棵树 TERM → 5 s → 对「TERM 目标 ∪ 重读的树」补 KILL（与 proc.ts 同一份 kill-tree.ts；补刀不因领头先退
 * 而取消 —— setsid 的后代不理 TERM 时正要它，5-2 review）。补了 KILL 的，1 s 后复查一次那批目标，落一行 `kill settled {pid, intent, survivors, ms}`（T306）。
 * 落账（5-2 review）：与会话同一本 `<GENKIAI_AGENT_DIR>/sessions/`（proc 注入 `ledger`，通道 id 记成 `internal/<pid>`）—— 接入端崩了，下一个接入端的启动清扫
 * 照样把登录 / 探针 CLI 收掉；退出即删。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { isRoutineKillIntent, type ProcPty } from "@genkiai-studio/shared/agent-protocol";
import type { Logger } from "./log.js";
// proc 是这里的调用方：从它那里只取账本行的类型（编译后不留 import）；杀树的升级时限在叶子模块 seat.ts
import type { LedgerRecord } from "./proc.js";
import { escalationTargets, signalTree, survivingMembers, type KillTree } from "./kill-tree.js";
import { findExecutable, PTY_DEFAULT_TERM, ptyDataFrame, ptySpec, wrapInRelay, type PtyRelay } from "./pty.js";
import { isEngineBin, KILL_ESCALATION_MS, planSpawn, resolveEngineBin, SEAT_ENV_FD, seatHostFromEnv, spawnBaseEnv, type SeatCtx, type SeatProbe } from "./seat.js";
import type { UnitLookup } from "./units.js";
// 常态收尾的意图（T195：额度探针每轮健康收尾一次 —— 写成 INFO 就是每几分钟一行噪音，真超时与健康收尾在日志里逐字同形）落 debug；
// 其余（超时 / 失败 / 登录被收掉）照旧 INFO。判据是 shared `isRoutineKillIntent`（T309：与 Studio kill-intent.ts、proc.ts 同一份集合）：降噪不降取证 —— 行照写，只是级别。

/** T306 · 补刀之后隔多久复查一次（`kill settled` 行）。 */
const KILL_SETTLE_MS = 1_000;

/**
 * T306 · `kill settled` 的级别：SIGKILL 之后还有活进程 ⇒ WARN（例行 intent 也是：这是异常，不是噪声）；
 * 收干净 ⇒ 例行 intent debug、其余 INFO；ps 读不到（null）⇒ INFO。
 */
export function killSettledLevel(survivors: number | null, intent: string): "warn" | "info" | "debug" {
  if (survivors !== null && survivors > 0) return "warn";
  return survivors === 0 && isRoutineKillIntent(intent) ? "debug" : "info";
}
/**
 * 例行的内部 spawn 的归属（同一条纪律，起的那一行）：额度探针每几分钟起一次 codex，`session spawned` 写成 INFO 就是一天几百行、没有信息量 —— 落 debug；
 * 它失败 / 超时那一支已有带 `error` 的 kill intent 行（INFO，行形不动）。登录会话（`cli-login:*`，人发起的）照旧 INFO。
 */
const ROUTINE_SPAWN_CTX: ReadonlySet<string> = new Set(["instance:account-usage"]);

export interface InternalSpawnSpec {
  ctx: SeatCtx;
  /** 裸名 `claude` / `codex` / `agy`（按本机 PATH 解析）或绝对路径（codex 探针的兜底安装位）。 */
  cmd: string;
  args: string[];
  /** 工作目录（工作机上的绝对路径）；不给 ⇒ 接入端自己的。gemini 登录给账号的家目录。 */
  cwd?: string;
  /** 相对接入端进程环境的增量（与 proc.spawn 的 env 同义）。 */
  env: Record<string, string>;
  /** 要从底 env 里删掉的键（缺省账号目录 = 「身份变量不设」；继承来的令牌）。 */
  unset?: string[];
  /**
   * 席位白名单**之后**并进去的键（值 null = 删掉）：调用方自己定的账号环境，白名单不放的名字也进得去（`agy` 登录的 `SSH_CONNECTION` / `BASH_ENV`，
   * account-agy.ts `agyEnvDelta`）。与席位凭据钩子同一个位置（seat.ts `withSeatCredentials`），所以只对以接入端自己身份起的席位二进制生效。
   */
  accountEnv?: Record<string, string | null>;
  pty: ProcPty | null;
}

export interface InternalChild {
  readonly proc: ChildProcess;
  readonly pid: number | undefined;
  /** 进程以谁的身份跑（发信号走 `sudo -u <它> kill`）；null = 接入端自己。 */
  readonly user: string | null;
  readonly pty: boolean;
  /**
   * 往 stdin 写（pty 会话编成中继的控制帧）。等写的回调：true = 字节交进了子进程的 stdin 管道（pty 会话里是中继的控制管道，
   * 中继再写进终端；写不进终端时中继挂断真命令，见 pty-relay.py `hang_up`）。false = 没写成：进程已经退了、stdin 已经关了，或写报错。
   */
  write(data: string): Promise<boolean>;
  /** 收掉整棵树（先落 kill intent）；已经退了 / 根本没起来 ⇒ 落完那一行就返回。 */
  terminate(intent: string, detail?: Record<string, unknown>): Promise<void>;
}

export interface InternalSpawnDeps {
  env: NodeJS.ProcessEnv;
  askUrl: string;
  isolation: boolean;
  unitOf: UnitLookup;
  probe: SeatProbe;
  ptyRelay: PtyRelay | null;
  log: Logger;
  /** 会话落账（proc 的那一本）：起即记、退出即删；不给 ⇒ 不落账（进程内冒烟）。 */
  ledger?: { add(rec: LedgerRecord): void; drop(ch: string): void };
}

/** 起一个内部 CLI；规则拒 / pty 不可用 / 命令不在 ⇒ 抛（带 errno 风格 code，账号通道原样回给 Studio）。 */
export function spawnInternal(spec: InternalSpawnSpec, deps: InternalSpawnDeps): InternalChild {
  if (spec.pty && !deps.ptyRelay) throw Object.assign(new Error("stdio \"pty\" is not available on this machine (capability proc.pty not declared: the pty relay needs python3)"), { code: "EVERSION" });
  const cmd = isEngineBin(spec.cmd) ? resolveEngineBin(spec.cmd) : spec.cmd;
  const base = spawnBaseEnv(deps.env, spec.env);
  for (const k of spec.unset ?? []) delete base[k];
  if (spec.pty && !base["TERM"]) base["TERM"] = PTY_DEFAULT_TERM;
  const accountEnv = spec.accountEnv;
  let plan = planSpawn(
    { ctx: spec.ctx, cmd, args: spec.args, cwd: spec.cwd ?? null, env: base, secrets: null },
    seatHostFromEnv(deps.env, deps.askUrl, deps.isolation),
    { unitOf: deps.unitOf, allowed: deps.probe, ...(accountEnv ? { credentials: () => accountEnv } : {}) },
  );
  if (spec.pty) {
    if (!findExecutable(plan.command, plan.env["PATH"] ?? "/usr/bin:/bin")) throw Object.assign(new Error(`spawn ${plan.command} ENOENT`), { code: "ENOENT" });
    plan = wrapInRelay(plan, deps.ptyRelay!, ptySpec(spec.pty));
  }
  const proc = spawn(plan.command, plan.args, { cwd: plan.cwd ?? undefined, env: plan.env, stdio: plan.envBlock ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"], detached: true });
  proc.stdin?.on("error", () => {});
  if (plan.envBlock) {
    const envPipe = proc.stdio[SEAT_ENV_FD] as NodeJS.WritableStream | null | undefined;
    (envPipe as { on?: (e: string, f: () => void) => void } | null)?.on?.("error", () => {});
    envPipe?.end(plan.envBlock);
  }
  const pty = !!spec.pty;
  // 与 proc.ts 的会话同一个行名（运维 / 冒烟按它找「接入端起了什么」），`internal:true` 标出它不在会话表里；例行的归属（额度探针）落 debug
  deps.log[ROUTINE_SPAWN_CTX.has(spec.ctx.projectId ?? "") ? "debug" : "info"]("session spawned", { internal: true, ctx: spec.ctx.projectId, cmd: spec.cmd.split("/").pop(), argc: spec.args.length, pid: proc.pid ?? null, unit: plan.unit, ...(pty ? { pty: true } : {}) });
  const pid = proc.pid;
  if (pid !== undefined && deps.ledger) {
    // detached 起的 ⇒ 自成进程组（pgid = pid）；接入端崩了之后的清扫按它收（与会话的落账同一本、同一套验身）
    const ch = `internal/${pid}`;
    deps.ledger.add({ ch, pid, pgid: pid, user: plan.user, spawnedAt: Date.now(), startedAt: null, ctx: spec.ctx.projectId, ...(pty ? { pty: true } : {}) });
    proc.once("exit", () => deps.ledger!.drop(ch));
  }
  return new InternalHandle(proc, plan.user, pty, deps.log, spec.ctx.projectId);
}

class InternalHandle implements InternalChild {
  private exited = false;
  private termTargets = new Set<number>();

  constructor(
    readonly proc: ChildProcess,
    readonly user: string | null,
    readonly pty: boolean,
    private readonly log: Logger,
    private readonly ctx: string | null,
  ) {
    proc.once("exit", () => {
      this.exited = true;
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  write(data: string): Promise<boolean> {
    const stdin = this.proc.stdin;
    if (this.exited || !stdin || stdin.destroyed || !stdin.writable) return Promise.resolve(false);
    return new Promise((resolve) => {
      try {
        stdin.write(this.pty ? ptyDataFrame(Buffer.from(data, "utf8")) : data, (err) => resolve(!err));
      } catch {
        resolve(false);
      }
    });
  }

  async terminate(intent: string, detail: Record<string, unknown> = {}): Promise<void> {
    const pid = this.proc.pid;
    const t0 = Date.now();
    // T191：意图先落（同步，早于任何往返）—— 进程可能已经自己退了（探针的早退支），行照写：失败 / 超时的现场要带着 key 与耗时（T206）。
    // 根本没起来（spawn 失败，没有 pid）也写一行、`pid: null`：探针 spawn 失败的归因（T275 `error`）只在这一行里
    const level = isRoutineKillIntent(intent) ? "debug" : "info";
    this.log[level]("kill intent", { pid: pid ?? null, ctx: this.ctx, signal: "SIGTERM", intent, signalScope: "tree", ...detail, ...(this.exited ? { alreadyExited: true } : {}) });
    if (pid === undefined || this.exited) return;
    const tree = this.tree(pid);
    await signalTree(tree, "SIGTERM", "tree", (send, targets) => this.log.debug("kill targets", { pid, intent, targets: send, ...(send.length !== targets.length ? { relaySkipped: true } : {}) }));
    // 补刀照排、领头退了也不撤：setsid 的后代不理 TERM 时正要这一刀（TERM 目标 ∪ 重读的树里还有活的才真打）
    setTimeout(() => void this.escalate(tree, intent, t0), KILL_ESCALATION_MS).unref();
  }

  private async escalate(tree: KillTree, intent: string, t0: number): Promise<void> {
    const targets = await escalationTargets(tree, "tree");
    if (!targets) return;
    await signalTree(tree, "SIGKILL", "tree", (send) => this.log.info("kill intent", { pid: tree.pid, ctx: this.ctx, signal: "SIGKILL", intent, signalScope: "tree", targets: send, escalation: true }), targets);
    // T306 · 补刀之后复查一次，落收尾行：从前发完就算，日志分不出「已经收掉」和「还留着孤儿」
    setTimeout(() => void this.settle(tree.pid, intent, targets, t0), KILL_SETTLE_MS).unref();
  }

  /** `ms` 从发 SIGTERM 那一刻算起；有幸存时带前 8 个 pid（与 ps 对得上）。 */
  private async settle(pid: number, intent: string, targets: number[], t0: number): Promise<void> {
    const alive = await survivingMembers(targets);
    const survivors = alive ? alive.length : null;
    this.log[killSettledLevel(survivors, intent)]("kill settled", { pid, ctx: this.ctx, intent, survivors, ...(alive && alive.length > 0 ? { survivorPids: alive.slice(0, 8) } : {}), ms: Date.now() - t0 });
  }

  /** 这棵树在 kill-tree.ts 眼里的样子（领头已退 = 收到过 exit）。 */
  private tree(pid: number): KillTree {
    return { pid, user: this.user, pty: this.pty, termTargets: this.termTargets, leaderGone: () => this.exited };
  }
}
