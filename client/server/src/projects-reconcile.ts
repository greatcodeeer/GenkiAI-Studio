/**
 * 项目清单对账（studio split 1-4）：控制面存的清单（studio.db `projects`）⇄ 工作机上的 projects 根。
 *
 * 清单是 Studio 眼里的真相，目录树是对账对象。每一轮经文件缝列一次 projects 根：
 * - 目录在、清单里没有 ⇒ 补行（present）并记一行日志 —— 老主机升级后第一次开机就是这样把现有项目迁进表的；
 * - 清单里有、目录不在 ⇒ 标 missing，**行不删**（数据卷没挂上 / 有人在背后挪走，目录回来就回到 present；UI 能说「目录不见了」）；
 * - 列根失败且是「工作机连不上」（链路类别，判据只有 agent-client/child.ts `linkOutcomeOf` 一份）⇒ 所有行标 unreachable，别的什么都不动，只在转折时记一次日志；
 * - 其它失败 ⇒ 这一轮作废、什么都不改（不知道就不下结论）。
 * 写清单、跳过正在建 / 删的 id、扫描与写入交错时不拿旧快照覆盖新写入 —— 这些都在 `ProjectRegistry.applyReconcile` 里。
 */
import { join, resolve } from "node:path";
import { linkOutcomeOf } from "./agent-client/child.js";
import { createLogger } from "./log.js";
import { isProjectDirName, type ProjectRegistry } from "./projects.js";
import { isUnitFsAbsent, platformTopFs, type UnitFs } from "./units/fs.js";

const log = createLogger("projects-reconcile");

export interface ProjectReconcileDeps {
  registry: ProjectRegistry;
  projectsRoot: string;
  /** projects 根的缝（缺省 `platformTopFs` = `top/projects`：列根、lstat 直属条目）；冒烟注入会抛 EUNREACHABLE 的假缝。 */
  unitFs?: (absPath: string) => UnitFs;
}

export type ProjectReconcileResult =
  | { outcome: "ok"; imported: string[]; missing: string[]; restored: string[] }
  | { outcome: "unreachable"; code: string }
  | { outcome: "failed"; error: string };

/** 跑一轮对账。**从不抛**：定时器里的一轮失败不许变成未处理的 rejection，结果里说清楚这一轮怎么了。 */
export async function reconcileProjects(deps: ProjectReconcileDeps): Promise<ProjectReconcileResult> {
  const root = resolve(deps.projectsRoot);
  const mark = deps.registry.mutationMark();
  let present: Set<string>;
  let escaped: Set<string>;
  let createdAt: Map<string, number>;
  try {
    const fs = (deps.unitFs ?? platformTopFs)(root);
    ({ present, escaped } = await listProjectDirs(fs, root));
    createdAt = await createdAtOfNew(fs, root, present, deps.registry);
  } catch (err) {
    const code = String((err as { code?: unknown } | null)?.code ?? "");
    if (linkOutcomeOf(err)) {
      if (deps.registry.markUnreachable(mark)) log.warn("work machine unreachable; project list kept as-is and flagged unreachable", { code, err: String(err) });
      return { outcome: "unreachable", code };
    }
    log.warn("project reconcile pass failed; nothing changed", { err: String(err) });
    return { outcome: "failed", error: String(err) };
  }
  try {
    const out = deps.registry.applyReconcile(present, createdAt, mark, Date.now(), escaped);
    for (const id of out.imported) log.info("project imported from the work machine", { id });
    if (out.newlyMissing.length) log.warn("project directories missing on the work machine; rows kept", { ids: out.newlyMissing });
    if (out.restored.length) log.info("project directories back on the work machine", { ids: out.restored });
    if (out.reachableAgain) log.info("work machine reachable again; project list reconciled");
    return { outcome: "ok", imported: out.imported, missing: out.newlyMissing, restored: out.restored };
  } catch (err) {
    // 写表失败（盘满 / 库坏）：镜像只在写表成功后才改，这一轮停在哪就是哪，下一轮再来
    log.error("project reconcile could not be recorded", { err: String(err) });
    return { outcome: "failed", error: String(err) };
  }
}

/**
 * projects 根下能当项目的目录名。根不在 = 一个项目目录也没有（清单全部 missing），不是故障。
 * 只认真目录：readdir 的类型不跟随链接，symlink 条目不算项目（真实根可能在 projects 外 —— 逃逸风险，与旧 list() 同一道防护）。
 * `escaped` = 名字像项目、目录项却是符号链接的那些：`ProjectRegistry.get()` 据此不端出去（从前 get() 自己同步 lstat 的那一道，现在由这一轮经接入端供数）。
 */
async function listProjectDirs(fs: UnitFs, root: string): Promise<{ present: Set<string>; escaped: Set<string> }> {
  try {
    const entries = await fs.readdir(root);
    return {
      present: new Set(entries.filter((d) => d.isDirectory() && isProjectDirName(d.name)).map((d) => d.name)),
      escaped: new Set(entries.filter((d) => d.isSymbolicLink() && isProjectDirName(d.name)).map((d) => d.name)),
    };
  } catch (err) {
    if (isUnitFsAbsent(err)) return { present: new Set(), escaped: new Set() };
    throw err;
  }
}

/**
 * 清单里还没有的目录的创建时刻（与旧 list() 的 birthtime 同口径；取不到就用此刻）。只 stat 新目录，不是每轮每个都 stat。
 * 经**根的**文件缝 lstat：目录项本身归 projects 根，按 `projects/<id>` 路由会为每个项目起一个单元助手，而背后新加的目录还没有单元身份。
 */
async function createdAtOfNew(fs: UnitFs, root: string, present: ReadonlySet<string>, registry: ProjectRegistry): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const id of present) {
    if (registry.get(id)) continue;
    try {
      const st = await fs.lstat(join(root, id));
      out.set(id, Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs);
    } catch (err) {
      if (linkOutcomeOf(err)) throw err;
      out.set(id, Date.now());
    }
  }
  return out;
}

export interface ProjectReconcileHandle {
  /** 立刻跑一轮。正在跑就排在它后面（最多排一轮：排着的那轮开跑时读的是最新状态，多排无益）。 */
  runNow(): Promise<ProjectReconcileResult>;
  stop(): void;
}

/**
 * 启动时跑一轮、之后每 `intervalMs` 一轮。返回的 Promise 在**启动那一轮落账之后**才 resolve：老主机升级后第一次开机表是空的，
 * 紧跟着的 allocateAll / 读者组对账 / 网关开门都要看到补齐的清单。定时器 unref，不拖住进程退出。
 */
export async function startProjectReconcile(deps: ProjectReconcileDeps, opts: { intervalMs: number }): Promise<ProjectReconcileHandle> {
  let running: Promise<ProjectReconcileResult> | null = null;
  let queued: Promise<ProjectReconcileResult> | null = null;
  const runNow = (): Promise<ProjectReconcileResult> => {
    if (!running) {
      running = reconcileProjects(deps).finally(() => (running = null));
      return running;
    }
    queued ??= running.then(() => {
      queued = null;
      return runNow();
    });
    return queued;
  };
  await runNow();
  const timer = setInterval(() => void runNow(), opts.intervalMs);
  timer.unref();
  return { runNow, stop: () => clearInterval(timer) };
}
