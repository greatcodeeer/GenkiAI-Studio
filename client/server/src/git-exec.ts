/**
 * git 子进程的**唯一执行口**（B12）—— 带显式超时、结构化错误、按调用计时。
 *
 * ## 那个「16–17 秒的整齐上限」是谁定的（判据 3 明确要求查清的一半）
 * **是我们自己**：下面 `GIT_TIMEOUT_MS = 15_000`。bugfind #1 逐条排除过另外两个候选：
 * - **不是 Node 默认**：`child_process.execFile` 的默认 `timeout` 是 `0`（不超时）。
 * - **不是 index.lock 争用**：引擎确实与 git 同 cwd（`project-session.ts:924`），
 *   但 `git status` 撞锁是**快速失败**，不会整齐地停在 15s；而观测到的 20 次失败
 *   **全部 ≥15045ms**（p50 16748、max 22519），形状是超时不是争锁。
 *
 * 之所以看起来像「16–17s 的固定上限」而不是 15s：`gitStatusView` 是**三段串行**
 * （`isProjectRepoRoot`〔今 `projectRepoTop`〕→ `resolveWorktree` → `Promise.all` 的 7 条），**每段各自 15s**，
 * 所以端点总耗时**没有 15s 上限**，理论最坏 45s，实测最大 22519ms。
 *
 * ## Node 超时错误长什么样（决定了下面为什么这样判）
 * 实测：`{ message: "Command failed: <cmd>\n", code: null, killed: true, signal: "SIGTERM", stderr: "" }`
 * —— **`code` 恒为 `null`、`stderr` 恒为空**（git 被 SIGTERM 杀掉，还没来得及写任何东西），
 * 而 `message` 里**根本没有 `timeout` 这个词**。
 * 所以「是不是超时」**只能看 `killed`**：靠 `message.includes("timeout")` 判会永远为假，
 * 靠 `code` 判则对超时那一半完全无效 —— 而线上 24h 的 20 次失败**全部是超时**。
 */
import { LINK_OUTCOME_TEXT, linkOutcomeOf } from "./agent-client/child.js";
import { tenantExecFile, type TenantCtx } from "./engine/exec.js";
import { seatMachinePath } from "./engine/seat-files.js";

// W2：唯一执行口改走执行缝。local = 原 `promisify(execFile)` 同一实现（错误对象的
// code/killed/signal/stdout/stderr 形状不变 —— 上面的超时判据靠它）；podman 形态下
// git 动的是租户工作树，必须进租户容器跑。W7：ctx **必传** —— 编译期逼每个 git 出口
// 带上租户身份，缺省 `{}` 那种「先欠着」的形态不再存在。
/** T173 · **此刻有几个 git 子进程在途**。慢行归因要的第三样：同一个仓同一条命令，
 *  壳里 50ms、生产里 14000ms（实测），差别不在仓库里，只可能在现场。 */
let gitLive = 0;
export function gitInFlight(): number {
  return gitLive;
}

// T173 · review#1 · 计数挂在**唯一低层执行口**上，不挂在 `gitExec` 里 —— 预热
// (`ensureGitScanWarm`) 的几条命令走的正是这条路而**不经过 `gitExec`**，其中一条是 60s 的
// 全量 `status --porcelain -uall`。挂在 gitExec 上时它对在途计数完全隐形：预热正吃着同一个
// 仓，慢行却报 `gitInFlight: 0`，把「机器忙」写成「机器闲」—— 那恰恰是这一格要回答的问题。
// 3-3 · git 在**项目所在的那台机器**上跑（经接入端起进程），`-C` 交的是那台机器上的路径：调用方给 Studio 视角的仓库路径，这里经席位同一个
// 翻译口（`seatMachinePath` → machinePathFor，按接入端报的根拼）换一次 —— 拆分形态下 Studio 的 projectsRoot 只是路由用的名字，
// 原样交过去 git 在工作机上找不到目录。翻译不出（远程链路给控制面路径 EXDEV / 没报根 ENXIO / 链路不在）⇒ 这一趟 reject，不起进程。
const run = (ctx: TenantCtx, cwd: string, args: string[], opts?: Parameters<typeof tenantExecFile>[3]) => {
  let dir: string;
  try {
    dir = seatMachinePath(ctx, cwd);
  } catch (err) {
    return Promise.reject(err);
  }
  gitLive += 1;
  return tenantExecFile(ctx, "git", ["-C", dir, ...args], opts).finally(() => {
    gitLive -= 1;
  });
};

/** 单条 git 子进程的墙钟上限。改它要连同上面那段来源说明一起改。
 *  `STUDIO_GIT_TIMEOUT_MS` 为**测试专用**覆写（B27 冒烟把 15s 缩到秒级造确定性超时，
 *  沿 STUDIO_STALL_MS 先例）——生产不设，走 15s。 */
export const GIT_TIMEOUT_MS = (() => {
  const v = Number(process.env["STUDIO_GIT_TIMEOUT_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 15_000;
})();
/** stderr 只留前这么多字符进日志 —— 够读死因，又不会把一行日志撑爆。 */
export const GIT_STDERR_CAP = 512;
/** 一条 git 的 stdout 缺省上限（调用方可按自己的展示上限收得更紧：`maxBytes`，diff / show 用它把量卡在工作机那一端）。 */
const GIT_OUTPUT_MAX = 16 * 1024 * 1024;

/**
 * - `failed`：git 真的跑了、以**数字退出码**非零退出 —— **git 自己的回答**（没有 upstream、detached HEAD、不是仓库 …），只有这一种可以退回缺省值；
 * - `timeout`：我们超时把它杀了（判据只能是 `killed`，见文件头）；
 * - `overflow`：输出超过这一趟的上限（`maxBytes`），我们把它杀了；`stdout` 是上限以内的那一截；
 * - `unreachable`（3-3）：这一趟没能在工作机上跑完 —— 链路不在 / 跑到一半断了（`linkOutcomeOf`，结果类别只有那一份判据）；
 * - `error`：其余一切 —— git 根本没跑成（`-C` 翻译不出 EXDEV / ENXIO / EINVAL、接入端拒起或找不到 git ENOENT / EACCES、`proc.spawn` 等不到回执
 *   ETIMEDOUT），或死于一个我们没发的信号。没有退出码就不是 git 的回答：照样上抛（5xx），从不退回缺省值。
 */
export type GitFailureKind = "timeout" | "failed" | "overflow" | "unreachable" | "error";

/**
 * git 调用失败时抛的东西 —— **把 Node 那个 Error 上会被 `err.message` 丢掉的信息全带上**。
 *
 * 现状的病灶正是这里：`http.ts` 只取 `err.message`，于是 `code / killed / signal / stderr`
 * 全丢，一条日志读不出死因。注意**不能靠 `JSON.stringify(err)` 补救** ——
 * `Error.prototype.message` 是不可枚举属性，那样反而会把唯一有用的那句也丢掉。
 */
export class GitCommandError extends Error {
  readonly kind: GitFailureKind;
  /** 进程退出码；**被信号杀掉时为 null**（超时就是这种） */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** 已截断到 `GIT_STDERR_CAP`；超时场景下正常为空串 */
  readonly stderr: string;
  /** 失败时子进程已经写出的 stdout —— `git diff --no-index` 有差异时退出码为 1 但 stdout 有内容，
   *  那是**正常**结果不是故障。带上它，调用方才不必绕开这个唯一执行口去直接 exec。 */
  readonly stdout: string;
  /** **这一次 git 调用自身**的耗时，不是整个 HTTP 请求的耗时 */
  readonly ms: number;
  readonly args: string[];
  readonly cwd: string;

  constructor(init: {
    kind: GitFailureKind;
    message: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    stdout: string;
    ms: number;
    args: string[];
    cwd: string;
  }) {
    super(init.message);
    this.name = "GitCommandError";
    this.kind = init.kind;
    this.exitCode = init.exitCode;
    this.signal = init.signal;
    this.stderr = init.stderr;
    this.stdout = init.stdout;
    this.ms = init.ms;
    this.args = init.args;
    this.cwd = init.cwd;
  }

  /** 一条日志读得出死因所需要的全部字段（`http.ts` 直接摊进 log fields）。 */
  toLogFields(): Record<string, unknown> {
    return {
      gitKind: this.kind,
      gitArgs: this.args.join(" "),
      gitExitCode: this.exitCode,
      gitSignal: this.signal,
      gitStderr: this.stderr,
      gitMs: this.ms,
    };
  }
}

/** 这个错误是不是「我们自己超时把它杀了」。**判据只能是 `killed`**（见文件头）。 */
export function isGitTimeout(err: unknown): boolean {
  return err instanceof GitCommandError && err.kind === "timeout";
}

/**
 * 这是不是 **git 自己的回答**（跑完、非零退出码）。「git 没成功」比「git 说不」弱一层：超时、输出超限、工作机连不上、路径翻译不出、起不来都不是
 * git 的回答 —— 把它们读成「没有 upstream / 不是仓库」就会让界面报一句假话（链路眨一下眼，改动面板说「这不是 git 仓库」；
 * discard 的 checkout 起不来被读成「不在 index 里」就会接着 `clean -fd` 删文件）。
 */
export function isGitFailed(err: unknown): boolean {
  return err instanceof GitCommandError && err.kind === "failed";
}

interface ExecFailure {
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stderr?: string | Buffer;
  stdout?: string | Buffer;
  message?: string;
}

/**
 * 跑一条 git（在项目所在的机器上，`-C` 由 `run` 换成那台机器的路径），成功返回 stdout；失败抛 `GitCommandError`。
 *
 * **超时与真失败在这里就分开**（判据 3）：`killed === true` ⇒ `kind: "timeout"`。
 * 上层不需要再猜，也不该再靠字符串匹配去猜。输出超限、工作机连不上同样在这里分开（见 `GitFailureKind`）。
 * `maxBytes`：这一趟 stdout 的上限（缺省 16 MiB）—— 超了接入端那头的进程就被收掉，经链路过来的量不超过它（diff / show 按展示上限给）。
 */
export async function gitExec(ctx: TenantCtx, cwd: string, args: string[], opts?: { timeoutMs?: number; maxBytes?: number; env?: NodeJS.ProcessEnv }): Promise<string> {
  // `timeoutMs`：调用方按语境收紧 —— auto-run 组起步的 `rev-parse HEAD` 给 5 s（毫秒级的读，等满 15 s 会拖住整组）、auto-push 给推送自己的期限；冒烟也靠它造一次真超时。不给 ⇒ GIT_TIMEOUT_MS。
  // `env`：`{...process.env, X}` 惯用法，执行缝只把增量交给接入端（Library 导入用它关掉终端询问与机器上的 git 全局配置）。不给 ⇒ 接入端环境原样。
  const t0 = Date.now();
  try {
    const { stdout } = await run(ctx, cwd, args, {
      maxBuffer: opts?.maxBytes ?? GIT_OUTPUT_MAX,
      timeout: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(opts?.env ? { env: opts.env } : {}),
    });
    return stdout;
  } catch (raw) {
    const e = raw as ExecFailure;
    const killed = e.killed === true;
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr ? e.stderr.toString("utf-8") : "";
    const stdout = typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf-8") : "";
    const link = linkOutcomeOf(raw);
    const overflow = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    // `failed` 只认数字退出码（git 跑完了）；errno 串（翻译不出 / 起不来 / 等不到回执）与外来信号都落 `error`
    throw new GitCommandError({
      kind: link ? "unreachable" : overflow ? "overflow" : killed ? "timeout" : typeof e.code === "number" ? "failed" : "error",
      // 保留 Node 那句原文（`Command failed: git -C … `）——它仍是最快认出命令的一行；链路那一侧的先说结论
      message: link ? `${LINK_OUTCOME_TEXT[link]}: ${e.message ?? String(raw)}` : (e.message ?? String(raw)),
      exitCode: typeof e.code === "number" ? e.code : null,
      signal: e.signal ?? null,
      stderr: stderr.slice(0, GIT_STDERR_CAP),
      stdout,
      ms: Date.now() - t0,
      args,
      cwd,
    });
  }
}

/**
 * **确保这个仓库的 fsmonitor daemon 真的在跑**（B12 判据 6）。
 *
 * 光把 `core.fsmonitor=true` 写进 `.git/config` 是不够的 —— 实测：daemon 一停，
 * 主仓下一次 `status --porcelain -uall` 立刻回到 **14898ms**，距 15s 超时只差 100ms
 * （daemon 在跑时同一条命令是 29–35ms，缓存被冲掉后也只有 4837ms）。
 * git 确实会在下一条命令时自动把 daemon 拉起来，但**那一条命令自己要付全价** ——
 * 而它十有八九就是用户点开「改动」面板那一下。
 *
 * 所以在真正干活之前先踢一脚：**不 await、不阻塞**。
 * 这一次请求可能仍然慢（daemon 才刚起来），但**下一次不会**；
 * 而这一次的慢已经由超时归因（判据 3）和在途合并（判据 1）兜住了。
 *
 * ## 记忆**会过期**（review #2）
 * 原本写作「本进程内每个仓库只踢一次」，记一辈子。但 Studio 服务端是常驻进程（pm2），
 * 而 fsmonitor daemon 会因为休眠唤醒、崩溃、或有人手敲 `--daemon stop` 而消失。
 * 实测：预热成功 → 停掉 daemon → 再调 `ensureGitScanWarm` 等 3s，**daemon 不会回来**
 * （`warmed.has` 直接短路了）。此后每一次 `/git/status` 都重新付 ~15s 的全量 walk ——
 * 正是 B12 要治的那个症状，而且距 15s 超时只差 100ms：修好的东西会**悄悄失效**。
 * 「踢过一次」比「现在还热着」**弱一层**。
 * **过期重确认不是重新付全价**：daemon 健在时只跑 `config` + `--daemon status` 两条，合计 ~30ms，两条都退 0。
 */
export const GIT_WARM_TTL_MS = 5 * 60_000;

/** repoPath → 上一次「确认完成」的时刻。用 Map 不用 Set：判据问的是「多久没确认过」。 */
const warmed = new Map<string, number>();

export function ensureGitScanWarm(ctx: TenantCtx, repoPath: string, now: number = Date.now()): void {
  const at = warmed.get(repoPath);
  if (at !== undefined && now - at < GIT_WARM_TTL_MS) return;
  // 先占位 —— 否则 TTL 刚过的那一瞬间，一串并发请求会各自踢一脚
  warmed.set(repoPath, now);
  // 只对**自己配了** fsmonitor 的仓库踢 —— 不替别人做主开这个东西。
  // T286 · 探针只用「常态退 0」的命令：接入端只按退出码判干净（client/agent/src/proc.ts finishExit），非 0 一律一行 INFO
  // 带全参、还记进 `exec summary` 的 nonZero —— 那一格是给 git 真失败看的。所以：
  //   - `--default=false`：键没设置时 `config --get` 退 1（未配置正是绝大多数子项目的常态，每次开机 25 行），带缺省值则输出 `false`、退 0；
  //   - daemon 已在看时 `--daemon start` 退 128（`fatal: … already running`，git 2.54 实测，不是 no-op）⇒ 先 `--daemon status`，
  //     退 0 = 在看，不再 start。只有 daemon 真没在看时 `status` 退 1 留一行 —— 那正是要重新拉起它的那一次。
  // 主仓从前每次都退 128、落进下面的总 catch 删掉 `warmed`，于是每次读改动面板都重踢一遍；在看 = 热，这条路现在走 `.then` 记下时刻。
  run(ctx, repoPath, ["config", "--get", "--default=false", "core.fsmonitor"], { timeout: 5_000 })
    .then(({ stdout }) => {
      if (stdout.trim() !== "true") return;
      return run(ctx, repoPath, ["fsmonitor--daemon", "status"], { timeout: 5_000 }).then(
        () => undefined,
        () =>
          run(ctx, repoPath, ["fsmonitor--daemon", "start"], { timeout: 10_000 })
            .then(() =>
              // **还要真跑一次 status 才算热**：daemon 刚起来时它还没有基线 token，
              // 下一条命令仍要全量 walk 一次（实测 10893ms）。把这一次留在这里付掉 ——
              // 它是 fire-and-forget 的，不在任何用户请求的关键路径上。
              // 超时给 60s：这一次本来就慢，用 15s 掐掉等于白付。
              run(ctx, repoPath, ["status", "--porcelain", "-uall"], {
                maxBuffer: GIT_OUTPUT_MAX,
                timeout: 60_000,
              }),
            )
            // status 与 start 之间被别人拉起来了（git 自己的自动拉起、另一个进程）：在看就是热，不算失败
            .catch((err: unknown) => {
              if (!/already running/.test(String((err as { stderr?: unknown } | null)?.stderr ?? ""))) throw err;
            })
            .then(() => undefined),
      );
    })
    // TTL 从**确认完成**起算，不是从发起起算 —— 否则一次慢预热会让下一轮提前到期
    .then(() => {
      warmed.set(repoPath, Date.now());
    })
    .catch(() => {
      // 预热失败不该影响任何请求 —— 它只是让下一次更快，不是正确性的一环
      warmed.delete(repoPath);
    });
}

/** 仅供冒烟：记忆表里现在有几个仓库。判据「每个仓库只踢一次」要的就是它**不掉**。 */
export function gitScanWarmedCount(): number {
  return warmed.size;
}

/** 仅供冒烟：清掉「已踢过」记忆。 */
export function resetGitScanWarmForTests(): void {
  warmed.clear();
}

/**
 * 把一个 git 失败翻译成**给人看的一句话**（review #1 findings 1）。
 *
 * **不能写 `err.stderr ?? err.message`**：超时时 `stderr` 恒为**空字符串**（git 被 SIGTERM 杀掉，
 * 一个字都没来得及写），而 `??` 只对 `null` / `undefined` 兜底 —— 空串会原样通过。
 * 实测后果：切分支超时时 `gitCheckout` 返回 `message: ""`，界面上是一个**没有任何文字**的错误。
 * 「stderr 非 undefined」比「有话可说」**弱一层**，这是本仓最高频的那个缺陷族。
 */
export function describeGitFailure(err: unknown): string {
  const gitErr = err instanceof GitCommandError ? err : null;
  // 超时自己说清楚 —— 它没有 stderr 可引，只能由我们给出这句
  if (gitErr?.kind === "timeout") return `git ${gitErr.args[0] ?? "?"} timed out after ${gitErr.ms}ms`;
  if (gitErr?.kind === "overflow") return `git ${gitErr.args[0] ?? "?"} printed more than this request accepts`;
  const stderr = gitErr?.stderr.trim();
  if (stderr) return stderr;
  return (err instanceof Error ? err.message : String(err)).trim();
}

/** 请求处理器把一个异常翻译成「对外状态码 + code + 日志字段」的结果。 */
export interface HandlerErrorClass {
  status: number;
  code: "timeout" | "machine_unreachable" | "git_failed" | "internal";
  fields: Record<string, unknown>;
}

/**
 * 把处理器抓到的异常分成**四态**（B12 判据 3/7；3-3 加「工作机连不上」）。
 *
 * 抽成独立函数而不是留在 `http.ts` 的 catch 里，是因为判据要的是**行为**结论：
 * 「拿一个真的超时错误进来，出去的 code 是不是 timeout、状态码是不是 504、
 * 日志字段里 `gitExitCode` 是不是还在」——这些只有能直接调它才验得了。
 * 留在 catch 里的话，守卫就只能退回去 grep 源码（grade #1 / R7 点的正是这个）。
 *
 * 四态两两不同：`internal` 是网关自己崩了，`git_failed` 是这趟 git 没成（非 0 退出、输出超限被收掉、根本没起成 —— 细分看日志里的 `gitKind`），
 * `timeout` 是我们把它杀了，`machine_unreachable` 是这一趟没能在工作机上跑完（503：稍后重试就好，不是 git 的错）。
 * 此前后两者共用 `500 + internal`，对着日志分不出该查哪边。
 */
export function classifyHandlerError(err: unknown, path: string): HandlerErrorClass {
  const msg = err instanceof Error ? err.message : String(err);
  const gitErr = err instanceof GitCommandError ? err : null;
  const timedOut = gitErr?.kind === "timeout";
  const unreachable = gitErr?.kind === "unreachable";
  const code = timedOut ? "timeout" : unreachable ? "machine_unreachable" : gitErr ? "git_failed" : "internal";
  return {
    status: timedOut ? 504 : unreachable ? 503 : 500,
    code,
    // 结构化摊平：**不能用 `JSON.stringify(err)`** —— `Error.prototype.message` 不可枚举，
    // 那样会把唯一有用的那句丢掉。
    fields: { path, err: msg, errKind: code, ...(gitErr ? gitErr.toLogFields() : {}) },
  };
}

/**
 * 「这条命令**正常失败**时可以退回一个缺省值」——**但不是 git 自己回答的必须上抛**（B12 判据 5；3-3 收紧）。
 *
 * 病灶原样：`gitStatusView` 的 7 条命令里 6 条写着 `.catch(() => "")`，
 * 于是**任何一条超时都会被吞成空值**，请求照样返回 **200 + 空的 diff 统计**，
 * 界面上看不出异常 —— 日志里那 9 条 `status=200` 且 `ms ≥ 15000` 就是这么来的。
 * 而**一刀切把 catch 删掉同样错**：没有 upstream 的项目 `@{u}..HEAD` 必然报错，
 * 那是完全正常的状态，删了会让整个端点 500。
 *
 * 所以分流：**git 的回答（`isGitFailed`）退回缺省值，其余一律上抛** —— 从前只挑出超时，工作机连不上（3-3：git 经接入端在工作机上跑）
 * 照样被读成「不是仓库 / 没有 upstream」。放在这里而不是 `git-view` 里，是因为它属于错误语义的一部分，且冒烟要能直接拿它验行为。
 */
export function orDefaultIfGitFailed<T>(fallback: T): (err: unknown) => T {
  return (err: unknown): T => {
    if (!isGitFailed(err)) throw err;
    return fallback;
  };
}
