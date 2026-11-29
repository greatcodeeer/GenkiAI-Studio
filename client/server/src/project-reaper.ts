/**
 * T269 · 删掉的项目不许回来（crypto-market 2026-09-27：删完 3 分钟目录被建回来，下次启动静默分了 gk-p-44）。
 *
 * 删除流水线只回收 Studio 自己持有的东西（对话席 / 预览 / 目录 / 库行）。项目自己在 Studio 之外留下的运行时挂钩没人收：
 *   · **用户域 launchd job**：项目往 `~/Library/LaunchAgents` 装的 plist，程序 / 工作目录 / 日志路径指向项目目录。
 *     launchd 每次拉起都先打开 StandardOutPath、缺目录就一路建回来 —— 程序已经不存在也照建（随后 exit 78），
 *     所以只杀进程不够：KeepAlive 10 s、StartInterval 5 min 的下一跳目录就回来了（AUDIT T269 探针）。
 *   · **托孤进程**：父进程是 launchd，不在 Studio 的进程树里，删除和重启都碰不到，按绝对路径往回写。
 * `reapProjectRuntime` 是删除的 `processes` 阶段（目录 rename 进 .trash 之前）。**拆分形态**：launchd、进程表、目录都在工作机上 ——
 * 机器那一半整个在接入端（`client/agent/src/reap.ts`，`proc.reap`，PROTOCOL §4.1）：Studio 只说根名（`projects/<id>`，路由表 `routeOf` 给），
 * 接入端按本机根表解析路径、取 realpath、bootout job、plist 就地改名 `.disabled-by-studio`；监管者是 pm2 God（母舰）时把 `pm_cwd` /
 * `pm_exec_path` 落在目录下的 pm2 app 逐个 `pm2 delete`、删过就 `pm2 save` 一次（T318，Ethan 2026-10-18 定）；再收 cwd / argv 落在目录下的进程
 *（SIGTERM，宽限后 SIGKILL）。挂在监管者下、又不属于被摘 app 的进程杀了会被当场拉起、杀是白杀 —— 只列出（supervised）。拆分形态的监管者不是 pm2：
 * 那一段不跑，照旧只列出。
 * 回执按不可信输入收（`procReapOf`：数字 / 列表上限 / 串长，C12），Studio 据此打一行 WARN 列出 job、进程与 pm2 app（`terminated` 与
 * `supervisedDeleted` 分开计，app 带 `appName`，删不掉的带 `err`）；永不抛：挂钩收不干净不能卡住删除，数字进 `project delete finished`。
 *
 * `warnReappearedProjects` 是启动守卫：单元已退役、没有活行、目录却又在 ⇒ WARN（文件数、最新 mtime、原单元号；目录内容经文件缝读）。
 * 之后照常认作项目、照常分号 —— 删除失败时目录留在原处、下次启动重新分身份让 owner 再删，是 `registry.remove` 设计的恢复路径，
 * 「有退役行 + 有目录」本身不等于复活；这里只保证它不再无声。
 */
import { join, relative } from "node:path";
import { LinkError } from "@genkiai-studio/shared/agent-link";
import { PROC_REAP_TIMEOUT_MS, procReapCall, procReapOf, type ProcReapSummary } from "@genkiai-studio/shared/agent-protocol";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { agentLinkFor } from "./agent-client/boot.js";
import { createLogger } from "./log.js";
import { routeOf, unitFsFor, type UnitFs } from "./units/fs.js";
import type { UnitRecord } from "./units/registry.js";

const log = createLogger("projects");

/** Studio 的请求时限 = 接入端的预算 + 这点余量（同 units/admin.ts 的纪律：让接入端带原因的失败先到）。 */
const REPLY_GRACE_MS = 5_000;
const REAPPEARED_WALK_MAX = 10_000;

export interface ProjectReapSummary extends ProcReapSummary {
  error?: string;
}

const EMPTY: ProjectReapSummary = { launchdJobs: 0, jobsDisabled: 0, processes: 0, terminated: 0, leftAlive: 0, supervised: 0, supervisedDeleted: 0, jobs: [], procs: [], apps: [], pm2: null };

export async function reapProjectRuntime(projectId: string, projectPath: string): Promise<ProjectReapSummary> {
  const route = routeOf(projectPath);
  if (!route || route.rel !== ".") {
    // 没装根（进程内工具 / 冒烟）或不是租户树的根：没有工作机可收
    log.debug("project delete: runtime reap skipped (path is not a work-machine root)", { projectId });
    return { ...EMPTY, error: "not a work-machine root" };
  }
  const check = procReapCall(route.root);
  if ("code" in check) return { ...EMPTY, error: check.message };
  try {
    const link = agentLinkFor({ projectId });
    const reply = await link.request("proc.reap", { root: check.call.root }, PROC_REAP_TIMEOUT_MS + REPLY_GRACE_MS);
    const got = procReapOf(reply);
    if (!got) {
      link.noteBadReply("proc.reap", "malformed summary");
      throw new LinkError("EBADFRAME", "the agent's reap summary did not match the expected shape");
    }
    if (got.jobs.length) log.warn("project delete: launchd jobs disabled", { projectId, jobs: got.jobs });
    if (got.processes || got.apps.length || got.pm2?.err) {
      log.warn("project delete: leftover processes", {
        projectId,
        terminated: got.terminated,
        leftAlive: got.leftAlive,
        supervised: got.supervised,
        supervisedDeleted: got.supervisedDeleted,
        // 接入端已先抹再截（reap.ts `shownCmd`）；这里再抹一道：还没更新的旧接入端回的 cmd 是原样截断的
        processes: got.procs.map((p) => ({ ...p, cmd: redactSecrets(p.cmd) })),
        ...(got.apps.length ? { apps: got.apps.map((a) => ({ appName: a.name, pmId: a.pmId, pid: a.pid, via: a.via, outcome: a.outcome, ...(a.err ? { err: redactSecrets(a.err) } : {}) })) } : {}),
        ...(got.pm2 && (got.pm2.saved !== null || got.pm2.err) ? { pm2: { saved: got.pm2.saved, ...(got.pm2.err ? { err: redactSecrets(got.pm2.err) } : {}) } } : {}),
        ...(got.supervised ? { hint: "supervised processes belong to an app registered with Studio's own supervisor; killing them only respawns them — remove the app there" } : {}),
      });
    }
    return got;
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    log.warn("project delete: runtime reap failed", { projectId, err: error });
    return { ...EMPTY, error };
  }
}

// ── boot guard ─────────────────────────────────────────────────────────────

/** 启动时、分号之前：单元已退役（删过）、没有活行、目录却又在的项目 ⇒ 逐个 WARN。之后照常分号（见文件头）。 */
export async function warnReappearedProjects(
  projects: readonly { id: string; path: string }[],
  units: { list(includeRetired?: boolean): UnitRecord[] },
): Promise<string[]> {
  const rows = units.list(true).filter((u) => u.kind === "p");
  const reappeared: string[] = [];
  for (const p of projects) {
    const mine = rows.filter((u) => u.id === p.id);
    if (!mine.length || mine.some((u) => u.deletedAt === null)) continue;
    const last = mine.reduce((a, b) => (b.num > a.num ? b : a));
    const scan = await scanDir(unitFsFor(p.path), p.path);
    reappeared.push(p.id);
    log.warn("deleted project directory reappeared", {
      id: p.id,
      retiredNum: last.num,
      retiredUnit: last.name,
      retiredAt: last.deletedAt === null ? null : new Date(last.deletedAt).toISOString(),
      files: scan.files,
      ...(scan.capped ? { filesCapped: true } : {}),
      newestMtime: scan.newest ? new Date(scan.newest.mtimeMs).toISOString() : null,
      newestFile: scan.newest?.rel ?? null,
      hint: "recreated by something outside Studio (launchd job / leftover process), or its delete failed; it gets a new unit — delete it from Studio again if unwanted",
    });
  }
  return reappeared;
}

/** 有界遍历（经文件缝，一层目录一帧 `readdirStat`）：文件数（不含目录、不跟 symlink）与最新 mtime 的那个文件。读不了的目录跳过。 */
async function scanDir(fs: UnitFs, root: string): Promise<{ files: number; capped: boolean; newest: { rel: string; mtimeMs: number } | null }> {
  let files = 0;
  let seen = 0;
  let newest: { rel: string; mtimeMs: number } | null = null;
  let capped = false;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      let truncated: boolean;
      ({ entries, truncated } = await fs.readdirStat(dir));
      if (truncated) capped = true; // 5-2 · 接入端按帧预算截断了这一层：计数是下界，如实标 capped
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > REAPPEARED_WALK_MAX) return { files, capped: true, newest };
      const p = join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        files++;
        if (!newest || e.stat.mtimeMs > newest.mtimeMs) newest = { rel: relative(root, p), mtimeMs: e.stat.mtimeMs };
      }
    }
  }
  return { files, capped, newest };
}
