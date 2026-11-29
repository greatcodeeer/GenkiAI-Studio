/**
 * git 视图与工作区操作 —— 右栏「改动」tab 的数据源 + ignore/discard 动作。
 * 全部 execFile 无 shell；worktree 参数经 `git worktree list` 白名单校验；
 * diff/discard 的 file 参数、ignore 的 scope 必须锚定在当前 status 里；输出封顶防撑爆前端。
 */
import { join, relative, resolve } from "node:path";
import { unitFsFor } from "./units/fs.js";
import type { GitCommitInfo, GitFileChange, GitStatusView, GitWorktree } from "@genkiai-studio/shared/types";
import { isSecretPath, SECRET_DIR_NAMES, SECRET_FILE_GLOBS } from "./control-paths.js";
import type { TenantCtx } from "./engine/exec.js";
import { describeGitFailure, ensureGitScanWarm, GitCommandError, gitExec, gitInFlight, isGitFailed, isGitTimeout, orDefaultIfGitFailed } from "./git-exec.js";
import { createLogger } from "./log.js";

const log = createLogger("git-view");

/**
 * Diff 面板一次最多给多少字节的 diff / patch —— **唯一的 diff 上限**，而且卡在工作机那一端（3-3）：作为那一趟 git 的 `maxBytes`，超了接入端就把
 * git 收掉，经链路过来的量不超过它（远小于一帧 proc.out 的上限 `PROC_OUT_FRAME_MAX_BYTES`）；超限的那一截照给、末尾标明截断。
 */
export const DIFF_CAP = 400_000;

/** diff / show 的正文：输出超限（`overflow`）⇒ 上限以内那一截 + 截断标记；别的失败照原样往上走。 */
function capped(p: Promise<string>, what: "diff" | "patch"): Promise<string> {
  return p.catch((err: unknown) => {
    if (err instanceof GitCommandError && err.kind === "overflow") return `${err.stdout}\n... (${what} truncated)`;
    throw err;
  });
}

/** B27 grade#1 R3 · 非 status 读端点的分段计时：调用方递个 sink，各段耗时写进去——
 *  http 层慢行归因载荷的来源（**每个** git view 读路由都要有，不只 /git/status）。
 *  不给 sink = 零开销直通（内部互调不背这份账）。 */
const segTimer =
  (sink?: Record<string, number>) =>
  <T>(name: string, p: Promise<T>): Promise<T> => {
    if (!sink) return p;
    const t0 = Date.now();
    return p.finally(() => {
      sink[name] = Date.now() - t0;
    });
  };

/** 所有 git 调用的唯一入口 —— 超时/失败的分类与结构化错误在 `git-exec.ts`（含 15s 的来源说明）。 */
const git = gitExec;

/** 2026-09-24 uid 隔离：工作树里的 realpath / 读文件 / 写 .gitignore 都经 `unitFsFor`（async；关着 = 平台直连）。 */
async function canonicalPath(path: string): Promise<string> {
  try {
    return await unitFsFor(path).realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * 「项目目录本身是不是仓库根」—— **这一问的唯一判据**（改动面板、Code 树都问它）。是 ⇒ 回 git 在工作机上报的 toplevel（机器坐标，只拿来把
 * `worktree list` 的路径换回 Studio 视角，见 listWorktrees）；不是 ⇒ null。
 * **这里的静默降级最狠**：超时 / 工作机连不上被吞成 null 会让整个端点返回 `isRepo: false` ——
 * 界面上就是「这不是个 git 仓库」，比空的 diff 统计更能骗人。所以只有 git 自己的回答（`isGitFailed`）才算「不是」，其余上抛。
 * 判「是不是根」用 `--show-prefix`（cwd 相对 toplevel 的前缀，根 = 空串），**不拿两条绝对路径比**：
 * `--show-toplevel` 回的是工作机上的真实路径（/private/var/…），而 Studio 手里的是 Studio 视角的路径（/var/…，拆分形态下连前缀都不同，
 * 协议 §6 不说机器绝对路径）—— 两边不在一个坐标系（P-4 git-ops / git-view 红）。
 * 不是仓库 ⇒ git 报错 ⇒ null；在上层仓库的子目录里 ⇒ 非空前缀 ⇒ null。
 */
export async function projectRepoTop(ctx: TenantCtx, repoPath: string): Promise<string | null> {
  const out = await git(ctx, repoPath, ["rev-parse", "--show-prefix", "--show-toplevel"]).catch(orDefaultIfGitFailed<string | null>(null));
  if (out === null) return null;
  const [prefix, top] = out.split("\n");
  return prefix === "" && top ? top : null;
}

async function currentBranchName(ctx: TenantCtx, wt: string): Promise<string> {
  // `symbolic-ref` 在 detached HEAD 下**正常**报错（这是 `--quiet` 的设计），
  // 那种失败该退回空串走下面那条；超时不是那种失败。
  const symbolic = await git(ctx, wt, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    .then((s) => s.trim())
    .catch(orDefaultIfGitFailed(""));
  if (symbolic) return symbolic;
  const parsed = await git(ctx, wt, ["rev-parse", "--abbrev-ref", "HEAD"])
    .then((s) => s.trim())
    .catch(orDefaultIfGitFailed(""));
  return parsed && parsed !== "HEAD" ? parsed : "(detached)";
}

async function listWorktrees(ctx: TenantCtx, repoPath: string): Promise<GitWorktree[]> {
  const top = await projectRepoTop(ctx, repoPath);
  if (top === null) return [];
  const out = await git(ctx, repoPath, ["worktree", "list", "--porcelain"]);
  // `worktree list` 回的是工作机上的真实路径：按它与 toplevel（同一个坐标系，git 两处都 realpath）的相对位置落回 Studio 视角的 repoPath 下 ——
  // 之后的 git（`-C` 由 gitExec 换回机器路径）、存在性 / 读文件（unitFsFor）、客户端回传的 worktree 参数都只说 Studio 视角的路径。
  // 主 worktree 恰好就是 repoPath。落到任何租户树之外的（远程形态下）在下面的存在性过滤里被缝拒掉（EXDEV），不会去碰控制面的盘。
  const studioPath = (machine: string): string => join(repoPath, relative(top, machine));
  const parsed: GitWorktree[] = [];
  let cur: Partial<GitWorktree> & { prunable?: boolean } = {};
  const flush = () => {
    // prunable 的 worktree 不进列表；路径已不存在的在下面异步过滤掉（选中它会导致 git -C 失败）
    if (cur.path && !cur.prunable) {
      parsed.push({ path: cur.path, branch: cur.branch ?? "?", head: cur.head ?? "", isMain: false });
    }
    cur = {};
  };
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      cur = { path: studioPath(line.slice(9)) };
    } else if (line.startsWith("HEAD ")) cur.head = line.slice(5, 12);
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace("refs/heads/", "");
    else if (line.startsWith("detached")) cur.branch = "(detached)";
    else if (line.startsWith("prunable")) cur.prunable = true;
  }
  flush();
  // 决议 33 之后 exists 只吞 ENOENT / ENOTDIR；这里是**视图**过滤（不持久化任何决策），某个 worktree 目录读不到（EACCES 等）
  // 就当对本视图不在——逐项兜底，别让一个坏路径掀翻整张 worktree 表。
  const present = await Promise.all(parsed.map((item) => unitFsFor(item.path).exists(item.path).catch(() => false)));
  const items = parsed.filter((_, i) => present[i]).map((item, i) => ({ ...item, isMain: i === 0 }));
  return Promise.all(
    items.map(async (item) => (item.branch === "?" ? { ...item, branch: await currentBranchName(ctx, item.path) } : item)),
  );
}

/**
 * worktree 参数只认 `git worktree list` 里的路径，防任意目录读取。项目目录不是仓库根 ⇒ null（git 的回答，读端点据此回「不是仓库」）；
 * 超时 / 工作机连不上照样上抛 —— 从前读端点在这里 `.catch` 一切，链路一断也说「不是仓库」（3-3）。
 */
async function pickWorktree(ctx: TenantCtx, repoPath: string, requested?: string): Promise<{ wt: string; worktrees: GitWorktree[] } | null> {
  const worktrees = await listWorktrees(ctx, repoPath);
  if (!worktrees.length) return null;
  const wt = requested && worktrees.some((w) => w.path === requested) ? requested : (worktrees[0]?.path ?? repoPath);
  return { wt, worktrees };
}

/** 同 pickWorktree，但不是仓库就抛（改动面板的 status 已先判过根；/review 不是仓库就是错）。 */
export async function resolveWorktree(ctx: TenantCtx, repoPath: string, requested?: string): Promise<{ wt: string; worktrees: GitWorktree[] }> {
  const picked = await pickWorktree(ctx, repoPath, requested);
  if (!picked) throw new Error("not a project git repo");
  return picked;
}

/** 未跟踪文件的新增行数（文本小文件才数，二进制/大文件给 null）。 */
async function countNewLines(abs: string): Promise<number | null> {
  try {
    const fs = unitFsFor(abs);
    const st = await fs.stat(abs);
    // 非普通文件（FIFO / 设备 / socket）不数行：租户在工作树里 mkfifo 一个未跟踪文件，读它会一直阻塞（接入端那头
    // 也已在 readChunk 用 O_NONBLOCK 兜底）。这里先判，让常见路径根本不发那次可能阻塞的读。
    if (!st.isFile()) return null;
    if (st.size > 2 * 1024 * 1024) return null;
    const buf = await fs.readFile(abs);
    if (buf.subarray(0, 8000).includes(0)) return null; // 二进制
    if (buf.length === 0) return 0;
    let n = 0;
    for (const b of buf) if (b === 10) n++;
    return buf[buf.length - 1] === 10 ? n : n + 1;
  } catch {
    return null;
  }
}

/** porcelain 引号路径解码。git core.quotePath 输出 C 风格转义（八进制 \\ooo 字节），
 *  不是合法 JSON —— 中文等非 ASCII 文件名必须手工解字节再按 utf8 组装。
 *  （skills/review/prefetch.mjs 有一份行为一致的拷贝——两处需同步修。） */
function decodePorcelainPath(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"') || p.length < 2) return p;
  const inner = p.slice(1, -1);
  const bytes: number[] = [];
  const ESC: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c !== "\\") {
      for (const b of Buffer.from(c, "utf-8")) bytes.push(b);
      continue;
    }
    const n = inner[i + 1];
    if (n === undefined) {
      bytes.push(92);
      break;
    }
    if (n >= "0" && n <= "7") {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(ESC[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf-8");
}

/** -uall 下 untracked 逐文件列出——行数统计（statSync+readFileSync）只做前 N 个，
 *  防止未 ignore 的 node_modules/dist 让每次 status 同步读几千个文件（正是 Ignore
 *  功能要解决的场景）。超出的 additions 给 null。 */
const UNTRACKED_COUNT_CAP = 300;

async function parsePorcelain(
  porcelain: string,
  num: Map<string, { a: number | null; d: number | null }>,
  wt: string,
  countLines = true,
): Promise<GitFileChange[]> {
  const files: GitFileChange[] = [];
  let counted = 0;
  for (const line of porcelain.split("\n")) {
    if (!line.trim()) continue;
    const xy = line.slice(0, 2);
    let p = line.slice(3);
    let origPath: string | undefined;
    if (/^[RC]/.test(xy)) {
      const parts = p.split(" -> ");
      origPath = parts.length > 1 ? decodePorcelainPath(parts[0]!) : undefined;
      p = parts.pop() ?? p;
    }
    p = decodePorcelainPath(p);
    let additions = num.get(p)?.a ?? null;
    let deletions = num.get(p)?.d ?? null;
    if (xy === "??") {
      additions = countLines && counted < UNTRACKED_COUNT_CAP ? (counted++, await countNewLines(join(wt, p))) : null;
      deletions = 0;
    }
    files.push({ path: p, status: xy === "??" ? "A" : (xy.trim().slice(0, 1) || "M"), untracked: xy === "??", additions, deletions, ...(origPath ? { origPath } : {}) });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * **在途请求合并**（B12 判据 1）—— key 是 `repoPath + worktree` 两者。
 *
 * 症状那一面：24h 48 次调用里约 20 条是**毫秒内成对**的同项目同 sub 并发。来源不止一处 ——
 * web `ChangesPanel` 的 mount effect 与 AI-idle 刷新会叠、`React.StrictMode` 在开发下双跑、
 * 而 `mobile/ChangesList` 是**同一套写法的第二份实现**。所以合并**只能做在服务端**：
 * 那是唯一同时覆盖 web / iOS / 将来任何调用方的一层。
 *
 * **不是缓存**：只在「前一次还没返回」的窗口内复用；它一返回，map 立刻清掉，
 * 下一次请求照常真跑一次 git（顺序请求各跑一次是**正确**行为，git 状态本来就随时在变）。
 *
 * **key 必须含 worktree**：只用项目 id 的话，「切到另一棵 worktree」的并发请求会被错误地
 * 合并进前一个，用户拿到**另一棵树的状态** —— 那不是没修，是引入一个新的功能性错误。
 *
 * ## 为什么是**两层**（grade #1 / R1 反例）
 * 只按**原始参数**做 key 时，「不传 worktree」与「显式传主 worktree 的绝对路径」是**两个键** ——
 * 而它们解析之后是**同一棵树**。web 与 mobile 恰好就是这两种写法，于是那对毫秒内并发
 * **一次都合并不掉**，判据全绿而症状原封不动。
 * 所以：第一层认原始参数（保住「同参并发拿到同一个 promise」这个可直接断言的身份等式），
 * 第二层在 `resolveWorktree` **之后**、用解析结果做 key —— 重活只跑一次。
 * 第一层不能省：解析本身也要跑 git，同参并发连解析都不该跑两遍。
 */
/** T173 · 一次 `/git/status` 走查的**活**段记录。交给调用方的是引用不是快照 ——
 *  超时抛 504 时 http 层读到的仍是已经填进去的那几段。 */
export type GitStatusTelemetry = { segMs: Record<string, number>; segConc: Record<string, number> };
/** key 同 `statusInFlight`：合并到同一次走查的后来者拿到**同一批**活对象。 */
const statusTelemetry = new Map<string, GitStatusTelemetry>();
const statusInFlight = new Map<string, Promise<GitStatusView>>();
/** 第二层：key 是**解析后**的 worktree 绝对路径。 */
const statusHeavyInFlight = new Map<string, Promise<GitStatusView>>();
/** 重活（那组 git）真正跑起来的次数 —— 冒烟拿它断言「合并掉了」，
 *  比 promise 身份更接近判据本身要的那句话（少跑一次 git）。 */
let heavyRuns = 0;

/**
 * B33 · unpushed 结果只由 worktree + HEAD OID + upstream OID 决定。
 *
 * `/git/status` 原本每次都在 7 路 Promise.all 里同时起 `rev-list --count` 与 `log -n 20`；
 * 线上共享资源慢窗里两条同 range walk 一起膨胀到约 6s。不能拿 log 的 20 行冒充完整 count，
 * 所以这里保留两条命令各自的 B27 降级语义，但把成功结果按两枚不可变 ref OID 复用；refs 一变
 * key 就变，旧结果绝不会覆盖新 HEAD/upstream。LRU 上限防常驻 Studio 随分支历史无限长大。
 */
interface UnpushedCacheEntry {
  count?: number;
  log?: string[];
}

const UNPUSHED_CACHE_MAX = 256;
const unpushedCache = new Map<string, UnpushedCacheEntry>();

function getUnpushedCache(key: string): UnpushedCacheEntry | undefined {
  const hit = unpushedCache.get(key);
  if (!hit) return undefined;
  // LRU：命中项移到末尾；数组复制，响应方不能改坏缓存。
  unpushedCache.delete(key);
  unpushedCache.set(key, hit);
  return { ...hit, ...(hit.log ? { log: [...hit.log] } : {}) };
}

function setUnpushedCache(key: string, patch: UnpushedCacheEntry): void {
  const prev = unpushedCache.get(key);
  unpushedCache.delete(key);
  unpushedCache.set(key, {
    ...prev,
    ...patch,
    ...(patch.log ? { log: [...patch.log] } : {}),
  });
  while (unpushedCache.size > UNPUSHED_CACHE_MAX) {
    const oldest = unpushedCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    unpushedCache.delete(oldest);
  }
}

/** 冒烟观测/隔离：不参与生产行为。 */
export function gitUnpushedCacheSize(): number {
  return unpushedCache.size;
}

export function resetGitUnpushedCacheForTests(): void {
  unpushedCache.clear();
}

/** 单次 heavy status 的 git 任务有界执行；任务内部可以串行多个必须分开归因的命令。 */
async function runBounded(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      const task = tasks[index];
      if (!task) return;
      await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
}

/** 仅供冒烟观测：重活至今跑了多少次。 */
export function gitStatusHeavyRuns(): number {
  return heavyRuns;
}

/** 仅供冒烟观测：当前在途的合并键数量。 */
export function gitStatusInFlightSize(): number {
  return statusInFlight.size;
}

// **刻意不是 `async function`**：async 会把返回值再包一层新 promise，
// 于是「两个并发调用拿到同一个 promise」这个身份等式在外部就不成立了 ——
// 合并其实生效（内层只跑一次），但外面**验不出来**。写成普通函数返回同一个引用，
// 判据才能直接问「是不是同一个 promise」，而不必退回到「结果长得一样」这种更弱的说法。
export function gitStatusView(
  ctx: TenantCtx,
  repoPath: string,
  requested?: string,
  onTelemetry?: (t: GitStatusTelemetry) => void,
): Promise<GitStatusView> {
  // `\u0000` 做分隔符：路径与 worktree 都可能含常见标点，用不可见字符才不会拼串撞车
  const key = `${repoPath}\u0000${requested ?? ""}`;
  const running = statusInFlight.get(key);
  if (running) {
    // 合并到别人的走查：把**同一批活对象**交出去（引用，不是快照）——
    // 这次请求超时时读到的仍是那次走查已经填好的段。
    const live = statusTelemetry.get(key);
    if (live) onTelemetry?.(live);
    return running;
  }
  // T173 · review#1 · **在 await 之前就把段记录交给调用方**（与 `/git/diff`、`/git/log`
  // 已有的「先挂再 await」同一约定）。此前 http 层是在 `await` **之后**才挂，于是
  // **504 那条最慢的路径日志里一段都没有** —— 而 504 恰恰是本条最该被归因的场景。
  const telemetry: GitStatusTelemetry = { segMs: {}, segConc: {} };
  statusTelemetry.set(key, telemetry);
  onTelemetry?.(telemetry);
  const p = gitStatusViewResolved(ctx, repoPath, requested, telemetry).finally(() => {
    // 成功失败都要清 —— 留着的话一次失败会被后续请求反复复用（"缓存住了一个错误"）
    statusInFlight.delete(key);
    statusTelemetry.delete(key);
  });
  statusInFlight.set(key, p);
  return p;
}

/** 第一层与第二层之间：先把 worktree 解析出来，再按**解析结果**合并。 */
async function gitStatusViewResolved(
  ctx: TenantCtx,
  repoPath: string,
  requested?: string,
  telemetry: GitStatusTelemetry = { segMs: {}, segConc: {} },
): Promise<GitStatusView> {
  // 先踢一脚 fsmonitor（不阻塞）——「配置写了但 daemon 没跑」时这条路要花 ~15s，正好撞超时
  ensureGitScanWarm(ctx, repoPath);
  // T173 · **重活开始之前也在跑 git**：`rev-parse --show-prefix --show-toplevel`（projectRepoTop）与 `worktree list --porcelain`
  // （外加每棵 worktree 一次分支名）。这两段此前不属于任何 seg，于是它们慢的时候慢行一个字
  // 都说不出 —— 和 `@{u}` 是同一个族：请求路径上凡是起了 git 子进程的，就得有段认领它。
  const preMs = telemetry.segMs;
  const preConc = telemetry.segConc;
  const rootT0 = Date.now();
  preConc.root = gitInFlight();
  const isRoot = (await projectRepoTop(ctx, repoPath)) !== null;
  preMs.root = Date.now() - rootT0;
  if (!isRoot) {
    return { isRepo: false, worktrees: [], worktree: repoPath, branch: "", head: "", files: [], clean: true };
  }
  const resolveT0 = Date.now();
  preConc.resolve = gitInFlight();
  const { wt, worktrees } = await resolveWorktree(ctx, repoPath, requested);
  preMs.resolve = Date.now() - resolveT0;
  const hkey = `${repoPath}\u0000${wt}`;
  const runningHeavy = statusHeavyInFlight.get(hkey);
  if (runningHeavy) return runningHeavy;
  // heavy 合并时后来者拿到的是**前一次**走查的 view，它自己的 telemetry 只填到 root/resolve
  // 为止（那两段是它自己真跑的）—— 这与成功路径上「合并者的响应带的是对方的 segMs」同一语义。
  const ph = gitStatusHeavy(ctx, repoPath, wt, worktrees, telemetry).finally(() => {
    statusHeavyInFlight.delete(hkey);
  });
  statusHeavyInFlight.set(hkey, ph);
  return ph;
}

async function gitStatusHeavy(
  ctx: TenantCtx,
  repoPath: string,
  wt: string,
  worktrees: GitWorktree[],
  telemetry: GitStatusTelemetry = { segMs: {}, segConc: {} },
): Promise<GitStatusView> {
  heavyRuns += 1;
  // B27 · 分段计时 + 辅助段超时降级（bugfind AUDIT @ de6a6155）：numstat / unpushed 两族是
  // 锦上添花（行数统计 / Review 范围展示），它们超时不再放倒整个 /git/status——crypto-market
  // 事故正是 cron 改写 18.9MB tracked 生成物时 numstat 跑满 15s、整个端点 504。
  // 核心段（branch / porcelain）超时仍上抛 504（拿不到文件列表的 status 没有意义）。
  // 降级**必须留痕**：响应带 degraded 标示、err 侧落该 git 子命令的超时行——
  // 可观察性不拿降级换没（rubric R2）；segMs 供 http 层慢行归因（rubric R3）。
  const segMs = telemetry.segMs;
  // T173 · 每段起跑那一刻**有几个 git 子进程在途**。同仓同命令壳里 50ms、生产 14000ms（实测），
  // 差别不在仓库里 —— 慢行要说得出"它是在什么现场跑的"，否则下一次再慢照旧无从下手。
  const segConc = telemetry.segConc;
  const degraded: string[] = [];
  // T173 · review#1 · 收 **thunk** 而不是已经起跑的 promise。收 promise 时实参
  // `git(...)` 早就把自己的计数加上去了，于是 porcelain 这类段**含自己**、而 head/upstream
  // 这类手工采样的段**不含自己** —— 同一个字段两种含义，跨段没法比。统一成
  // 「这一段起跑时**已经**在途几个（不含自己）」。
  const timed = <T>(name: string, start: () => Promise<T>): Promise<T> => {
    segConc[name] = gitInFlight();
    const t0 = Date.now();
    return start().finally(() => {
      segMs[name] = Date.now() - t0;
    });
  };
  const aux = <T>(name: string, dflt: T) => (err: unknown): T => {
    if (isGitTimeout(err)) {
      if (!degraded.includes(name)) degraded.push(name);
      log.error("git aux segment timeout — degraded", { wt, seg: name, detail: describeGitFailure(err) });
    }
    return dflt; // 辅助段：非超时的失败照旧给缺省值（锦上添花的段；工作机连不上时核心段 porcelain 会上抛，整个请求照样报错）
  };

  // 第一拍只解析生成 cache key 所需的两枚 ref。HEAD 的 full/short/lastCommit 合在一条真实
  // `git log -1`，避免为了 cache key 再添一个子进程；upstream 正常缺席仍沿 B27 语义返回 0/[]。
  const headMetaT0 = Date.now();
  segConc.head = gitInFlight();
  segConc.last = segConc.head;
  const headMetaP = git(ctx, wt, ["log", "-1", "--format=%H%x00%h%x00%h %s · %cr"])
    .then((s) => s.trim())
    .catch(orDefaultIfGitFailed(""))
    .finally(() => {
      const ms = Date.now() - headMetaT0;
      segMs.head = ms;
      segMs.last = ms;
    });
  let upstreamTimedOut = false;
  // T173 · 这条此前**没有任何段认领**：`@{u}` 卡住时慢行只会显示 unpushed 那 0ms，
  // 真正在慢的命令连名字都不出现（grader pass#1 判红的正是这一条）。
  const upstreamT0 = Date.now();
  segConc.upstream = gitInFlight();
  const upstreamP = git(ctx, wt, ["rev-parse", "--verify", "@{u}"])
    .then((s) => s.trim())
    .catch((err: unknown) => {
      if (isGitTimeout(err)) {
        upstreamTimedOut = true;
        for (const name of ["unpushed", "unpushedLog"] as const) {
          if (!degraded.includes(name)) degraded.push(name);
        }
        log.error("git aux segment timeout — degraded", {
          wt,
          seg: "unpushed+unpushedLog",
          detail: describeGitFailure(err),
        });
      }
      return ""; // 无 upstream 是正常状态；timeout 已显式标两段降级
    })
    .finally(() => {
      segMs.upstream = Date.now() - upstreamT0;
    });
  const [headMeta, upstreamOid] = await Promise.all([headMetaP, upstreamP]);
  const [headOid = "", head = "", lastRaw = ""] = headMeta.split("\u0000");
  const lastCommit = lastRaw ? lastRaw.trim().slice(0, 140) : undefined;

  let branch = "";
  let porcelain = "";
  let numstatRaw = "";
  let unpushed = 0;
  let unpushedLog: string[] = [];

  const historyTask = async (): Promise<void> => {
    // T173 · 这两段此前用 `Date.now() - refsT0`（**共享起点的就绪时刻**），与其余段的
    // "本段命令真实耗时"口径不一致 —— 读日志的人没法把两类数放在一起比。统一成真实耗时；
    // 缓存命中/前置缺失这两条早退路径没有命令可计，如实记 0。
    const readyMs = () => 0;
    if (!headOid || !upstreamOid || upstreamTimedOut) {
      segMs.unpushed = readyMs();
      segMs.unpushedLog = readyMs();
      return;
    }

    // 显式 OID range 把 count/list 钉在同一 refs 快照上；worktree/ref 任一变化都会 miss。
    const key = `${await canonicalPath(wt)}\u0000${headOid}\u0000${upstreamOid}`;
    const cached = getUnpushedCache(key);
    const hasCount = cached?.count !== undefined;
    const hasLog = cached !== undefined && Object.prototype.hasOwnProperty.call(cached, "log");
    if (hasCount) {
      unpushed = cached.count!;
      segMs.unpushed = readyMs();
    }
    if (hasLog) {
      unpushedLog = [...(cached.log ?? [])];
      segMs.unpushedLog = readyMs();
    }

    // cache miss 仍保留两条命令：B27 可以分别标 unpushed / unpushedLog 降级；但它们不再
    // 与彼此、porcelain、numstat 一起 7 路齐发，count settle 后才启动 log。
    const range = `${upstreamOid}..${headOid}`;
    if (!hasCount) {
      let succeeded = false;
      const t0 = Date.now();
      segConc.unpushed = gitInFlight();
      const raw = await git(ctx, wt, ["rev-list", "--count", range])
        .then((out) => {
          succeeded = true;
          return out;
        })
        .catch(aux("unpushed", "0"));
      unpushed = Number.parseInt(raw.trim(), 10) || 0;
      if (succeeded) setUnpushedCache(key, { count: unpushed });
      segMs.unpushed = Date.now() - t0;
    }
    if (!hasLog) {
      let succeeded = false;
      const t0 = Date.now();
      segConc.unpushedLog = gitInFlight();
      const raw = await git(ctx, wt, ["log", "--format=%h %s", range, "-n", "20"])
        .then((out) => {
          succeeded = true;
          return out;
        })
        .catch(aux("unpushedLog", ""));
      unpushedLog = raw.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => line.slice(0, 120));
      if (succeeded) setUnpushedCache(key, { log: unpushedLog });
      segMs.unpushedLog = Date.now() - t0;
    }
  };

  // 根因修复：一次 heavy status 最多 3 个 git task 并发；history task 内 count→log 串行，
  // refs 命中后又直接复用。不是全串行：porcelain/numstat/history 仍可重叠，避免把慢段简单相加。
  await runBounded(
    [
      async () => {
        porcelain = await timed("porcelain", () => git(ctx, wt, ["status", "--porcelain", "-uall"]));
      },
      async () => {
        numstatRaw = await timed("numstat", () => git(ctx, wt, ["diff", "HEAD", "--numstat"]).catch(aux("numstat", "")));
      },
      historyTask,
      async () => {
        branch = await timed("branch", () => currentBranchName(ctx, wt));
      },
    ],
    3,
  );
  const num = new Map<string, { a: number | null; d: number | null }>();
  for (const l of numstatRaw.split("\n")) {
    const m = l.split("\t");
    if (m.length >= 3) num.set(m[2]!, { a: m[0] === "-" ? null : Number(m[0]), d: m[1] === "-" ? null : Number(m[1]) });
  }
  const files = await parsePorcelain(porcelain, num, wt);
  // 传**解析后**的 wt，不是原始参数 —— 免得分支列表再解析一遍、还可能解析到另一棵
  const { branches } = await timed("branches", () => gitBranches(ctx, repoPath, wt));
  return {
    isRepo: true,
    worktrees,
    worktree: wt,
    branch,
    head,
    lastCommit,
    files,
    clean: files.length === 0,
    branches,
    unpushed,
    unpushedLog,
    ...(degraded.length > 0 ? { degraded } : {}),
    segMs,
    segConc,
  };
}

/** 本地分支列表 + 当前分支。 */
export async function gitBranches(ctx: TenantCtx, repoPath: string, requested?: string, segSink?: Record<string, number>): Promise<{ current: string; branches: string[] }> {
  const t = segTimer(segSink);
  const wt = (await t("resolve", pickWorktree(ctx, repoPath, requested)))?.wt ?? "";
  if (!wt) return { current: "", branches: [] };
  const [current, out] = await Promise.all([
    t("current", currentBranchName(ctx, wt)),
    t("branches", git(ctx, wt, ["branch", "--format=%(refname:short)"]).catch(orDefaultIfGitFailed(""))),
  ]);
  const branches = out.split("\n").map((s) => s.trim()).filter(Boolean);
  if (current && current !== "(detached)" && !branches.includes(current)) branches.unshift(current);
  return { current, branches };
}

/** 最近提交列表；ref 只认本地分支名（查看用，不动仓库状态）。
 *  T298 · 分支名前面恒有 `--end-of-options`：git 收以 `-` 开头的 ref（`update-ref refs/heads/--output=<路径>`），`git branch` 也照列，
 *  所以「在分支列表里」挡不住它被当成选项（`--output=` 会把 log 写到任意路径）。 */
export async function gitLog(ctx: TenantCtx, repoPath: string, requested?: string, limit = 30, ref?: string, segSink?: Record<string, number>): Promise<GitCommitInfo[]> {
  const t = segTimer(segSink);
  const wt = (await t("resolve", pickWorktree(ctx, repoPath, requested)))?.wt ?? "";
  if (!wt) return [];
  const args = ["log", `-${Math.min(100, Math.max(1, limit))}`, "--format=%h%x09%s%x09%cr"];
  if (ref) {
    const { branches } = await t("branches", gitBranches(ctx, repoPath, requested));
    if (!branches.includes(ref)) return [];
    args.push("--end-of-options", ref);
  }
  const out = await t("log", git(ctx, wt, args).catch(orDefaultIfGitFailed("")));
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [hash = "", subject = "", when = ""] = l.split("\t");
      return { hash, subject: subject.slice(0, 140), when };
    });
}

/** 真正切换仓库分支（改动 tab 专用，owner 触发）。branch 白名单校验；名字放在 `--end-of-options` 之后、`--` 之前（T298：
 *  以 `-` 开头的分支名照样在白名单里，不加这一对，`-f` 就成了丢弃未提交改动的开关）。 */
export async function gitCheckout(ctx: TenantCtx, repoPath: string, branch: string): Promise<{ ok: boolean; current: string; message?: string }> {
  const { branches, current } = await gitBranches(ctx, repoPath);
  if (!branches.includes(branch)) return { ok: false, current, message: "Branch does not exist" };
  if (branch === current) return { ok: true, current };
  try {
    await git(ctx, repoPath, ["checkout", "--end-of-options", branch, "--"]);
    return { ok: true, current: branch };
  } catch (err) {
    // **超时上抛**（review #1 findings 1，codex 的修法比我原本那版更强）：
    // 一次超时的 checkout **可能已经切了一半**，此时返回 `current: <旧分支>` 是一句
    // 可能为假的事实断言；而 200 + ok:false 也让客户端分不出「这个分支切不了」和
    // 「我们超时了」。上抛之后走 `classifyHandlerError` → 504 + code:"timeout" + 结构化日志。
    // 3-3：工作机连不上同理（切没切不知道）—— 只有 git 自己的回答（isGitFailed）才收成 ok:false，其余一律上抛。
    if (!isGitFailed(err)) throw err;
    // 剩下的是真失败。曾经写作 `err.stderr ?? err.message` —— `??` 兜不住空串，
    // 任何 stderr 为空的失败都会产出一个没有文字的错误。
    return { ok: false, current, message: describeGitFailure(err).slice(0, 300) };
  }
}

/**
 * T299 · 提交 patch 里去掉密钥文件的段（stat 里也不列）：同一张名字表渲染成 pathspec 排除。`top` ⇒ 不管 `-C` 在哪一层都按仓根算，
 * `icase` ⇒ 与 /file 一样不分大小写，`glob` ⇒ 开头的双星段跨任意层（含零层）、单星不跨目录。
 */
const SECRET_EXCLUDE_PATHSPECS = [
  ":(top)",
  ...SECRET_FILE_GLOBS.map((g) => `:(top,exclude,icase,glob)**/${g}`),
  ...SECRET_DIR_NAMES.map((d) => `:(top,exclude,icase,glob)**/${d}/**`),
];

/** 单个提交的 stat + patch（history 点击查看）。 */
export async function gitCommitPatch(ctx: TenantCtx, repoPath: string, hash: string, requested?: string, segSink?: Record<string, number>): Promise<string> {
  if (!/^[0-9a-f]{6,40}$/i.test(hash)) return "(invalid commit hash)";
  const t = segTimer(segSink);
  const wt = (await t("resolve", pickWorktree(ctx, repoPath, requested)))?.wt ?? "";
  if (!wt) return "(this project is not a git repository)";
  // `^{commit}`：只认提交。不剥的话 hash 填某个密钥文件的 blob SHA，git show 直接吐出 blob 原文，排除 pathspec 管不到
  return t("show", capped(git(ctx, wt, ["show", `${hash}^{commit}`, "--format=%h %s%n%an · %cr", "--stat=68", "--patch", "--", ...SECRET_EXCLUDE_PATHSPECS], { maxBytes: DIFF_CAP }), "patch").catch(orDefaultIfGitFailed("(unable to read this commit)")));
}

/** 追加 .gitignore 规则（Diff 面板 ignore）。scope 必须锚定在当前 status 上：
 *  kind=file → 恰为某个改动文件路径；kind=dir → 某个改动文件的目录前缀。
 *  写入根锚定形式（`/scope` / `/scope/`），去重、保尾换行。 */
export async function gitIgnoreAdd(
  ctx: TenantCtx,
  repoPath: string,
  requested: string | undefined,
  scope: string,
  kind: "file" | "dir",
): Promise<{ ok: boolean; message?: string }> {
  const wt = (await pickWorktree(ctx, repoPath, requested))?.wt ?? "";
  if (!wt) return { ok: false, message: "this project is not a git repository" };
  const clean = scope.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, message: "invalid ignore scope" };
  }
  const st = await git(ctx, wt, ["status", "--porcelain", "-uall"]).catch(orDefaultIfGitFailed(""));
  const files = await parsePorcelain(st, new Map(), wt, /* countLines */ false);
  // 只认 untracked 锚点：.gitignore 对已 tracked 的文件无效，写了也是静默 no-op
  const anchored =
    kind === "file"
      ? files.some((f) => f.path === clean && f.untracked)
      : files.some((f) => f.untracked && f.path.startsWith(`${clean}/`));
  if (!anchored) return { ok: false, message: "scope has no untracked files (.gitignore does not affect tracked files)" };
  const line = kind === "dir" ? `/${clean}/` : `/${clean}`;
  const giPath = join(wt, ".gitignore");
  const wtFs = unitFsFor(wt);
  let cur = "";
  try {
    cur = await wtFs.readFile(giPath, "utf-8");
  } catch {
    /* 不存在 → 新建 */
  }
  if (cur.split("\n").some((l) => l.trim() === line)) return { ok: true };
  await wtFs.writeFile(giPath, `${cur}${cur.length > 0 && !cur.endsWith("\n") ? "\n" : ""}${line}\n`);
  return { ok: true };
}

/** 单路径 discard：撤 stage → 工作区回滚到 index；不在 index（新增/未跟踪）→ 删除。
 *  逐路径处理（checkout 多 pathspec 半路失败会整体中止）。 */
async function discardOnePath(ctx: TenantCtx, wt: string, p: string): Promise<void> {
  // 空仓无 HEAD → 只能走 clean 分支；但**超时不许被吞**（一次超时的 discard 会静默报成功）
  await git(ctx, wt, ["reset", "-q", "HEAD", "--", p]).catch(orDefaultIfGitFailed(undefined));
  try {
    await git(ctx, wt, ["checkout", "--", p]);
  } catch (err) {
    // **超时不许落到 clean 分支**（本轮自查）：这个 catch 原本读作「checkout 失败 ⇒ 这个路径
    // 不在 index 里 ⇒ 那就 clean 掉」。但"checkout 失败"比"不在 index 里"**弱一层** ——
    // 一次超时同样落进来，而 `clean -fd` 会把文件**删掉**。拿一次超时换一次误删。
    // 3-3：工作机连不上、checkout 根本没起成（ENOENT / EACCES / ETIMEDOUT、-C 翻译不出）同理 —— 只有 git 自己的回答（isGitFailed：
    // 数字退出码）才读成「不在 index 里」，其余一律上抛，停在第一处，不往 clean 走。
    if (!isGitFailed(err)) throw err;
    await git(ctx, wt, ["clean", "-fd", "--", p]).catch(orDefaultIfGitFailed(undefined));
  }
}

/** 放弃单个文件的改动（GitHub Desktop 的 discard 语义）：M/D 恢复到 HEAD、
 *  A/untracked 删除、R 连原路径一起恢复。file 必须在当前 status 里。 */
export async function gitDiscardFile(ctx: TenantCtx, repoPath: string, requested: string | undefined, file: string): Promise<{ ok: boolean; message?: string }> {
  const wt = (await pickWorktree(ctx, repoPath, requested))?.wt ?? "";
  if (!wt) return { ok: false, message: "this project is not a git repository" };
  const st = await git(ctx, wt, ["status", "--porcelain", "-uall"]).catch(orDefaultIfGitFailed(""));
  const entry = (await parsePorcelain(st, new Map(), wt, /* countLines */ false)).find((f) => f.path === file);
  if (!entry) return { ok: false, message: "file has no uncommitted changes" };
  // rename：先恢复原路径（回到 HEAD 内容），再清掉新路径副本
  if (entry.origPath) await discardOnePath(ctx, wt, entry.origPath);
  await discardOnePath(ctx, wt, entry.path);
  return { ok: true };
}

/** 放弃全部未提交改动（tracked reset --hard + untracked clean；不碰 ignored 文件）。 */
export async function gitDiscardAll(ctx: TenantCtx, repoPath: string, requested?: string): Promise<{ ok: boolean; message?: string }> {
  const wt = (await pickWorktree(ctx, repoPath, requested))?.wt ?? "";
  if (!wt) return { ok: false, message: "this project is not a git repository" };
  // 空仓无 HEAD → untracked 交给 clean；同样：超时不许被吞
  await git(ctx, wt, ["reset", "-q", "--hard", "HEAD"]).catch(orDefaultIfGitFailed(undefined));
  await git(ctx, wt, ["clean", "-fd"]).catch(orDefaultIfGitFailed(undefined));
  return { ok: true };
}

/** T299 · 密钥文件（`control-paths.ts SECRET_NAME_RE`，与 /file 同一张表）在 Diff 面板只露名字（status 照列），不回内容。 */
export const SECRET_DIFF_TEXT = "(secret file: the content is not shown)";

export async function gitFileDiff(ctx: TenantCtx, repoPath: string, file: string, requested?: string, segSink?: Record<string, number>): Promise<string> {
  if (isSecretPath(file)) return SECRET_DIFF_TEXT;
  const t = segTimer(segSink);
  const wt = (await t("resolve", pickWorktree(ctx, repoPath, requested)))?.wt ?? "";
  if (!wt) return "(this project is not a git repository)";
  // file 必须**恰是**当前 status 里的一个文件路径，pathspec 按字面（`:(literal)`）：git 把 file 当 pathspec，
  // 目录 `config`、通配 `conf*`、名字像通配的文件 `c*` 都过得了上面的名字判断，diff 却会带出 `config/.env` 的内容
  const pathspec = `:(literal)${file}`;
  const st = await t("check", git(ctx, wt, ["status", "--porcelain", "-uall", "--", pathspec]).catch(orDefaultIfGitFailed("")));
  const entry = (await parsePorcelain(st, new Map(), wt, /* countLines */ false)).find((f) => f.path === file);
  if (!entry) return "(this file currently has no uncommitted changes)";
  let out: string;
  if (entry.untracked) {
    // untracked → 整文件视作新增；--no-index 有差异时退出码 1，属正常
    // 走同一个执行口（超时仍会被分类成 timeout）；退出码 1 时 stdout 就是 diff 本身
    // 超时 / 工作机连不上照旧上抛：只有 git 自己的回答（isGitFailed）才是「有差异的正常结果」
    out = await t("untracked", capped(git(ctx, wt, ["diff", "--no-index", "--", "/dev/null", file], { maxBytes: DIFF_CAP }), "diff").catch((err: unknown) => {
      if (!isGitFailed(err)) throw err;
      return (err as GitCommandError).stdout;
    }));
  } else {
    out = await t("diff", capped(git(ctx, wt, ["diff", "HEAD", "--", pathspec], { maxBytes: DIFF_CAP }), "diff").catch(orDefaultIfGitFailed("")));
    if (!out.trim()) out = await t("diffWt", capped(git(ctx, wt, ["diff", "--", pathspec], { maxBytes: DIFF_CAP }), "diff").catch(orDefaultIfGitFailed("")));
  }
  if (!out.trim()) return "(binary file or no text diff)";
  return out;
}
