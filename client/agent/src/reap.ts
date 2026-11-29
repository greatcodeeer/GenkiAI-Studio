/**
 * `proc.reap`（T269 的机器那一半，PROTOCOL §4.1）：删项目时收掉项目在 Studio 之外留下的运行时挂钩。
 *
 * 删除流水线只回收 Studio 自己持有的东西（对话席 / 预览 / 目录 / 库行）。项目自己在 Studio 之外留下的两样没人收（crypto-market 2026-09-27）：
 *   · **用户域 launchd job**：项目往 `~/Library/LaunchAgents` 装的 plist，程序 / 工作目录 / 日志路径指向项目目录。launchd 每次拉起都先打开
 *     StandardOutPath、缺目录就一路建回来 —— 程序已经不存在也照建（随后 exit 78），所以只杀进程不够：KeepAlive 的下一跳目录就回来了。
 *   · **托孤进程**：父进程是 launchd / init，不在任何会话树里，按绝对路径往回写。
 * 这些都只在文件与进程所在的机器上做得了（拆分后目录、launchd、进程表都在工作机上）：Studio 只说根名（`projects/<id>`），路径在这里按本机根表
 * 解析（`resolveRoot`，与 fs 通道同一份）、realpath 也在这里取（lsof 报的是 realpath，plist / argv 写的是原样：两种写法都认）。回执只有数字、
 * job label、plist **文件名**、pid / cmd —— 没有机器绝对路径（PROTOCOL §6）。
 *
 * 顺序：job 与 pm2 app 并行摘（两样互不相干，各有总预算：一只卡住的 launchctl 不推迟 pm2 那一段，整段在 Studio 的时限里做完），两样都摘完才杀进程
 *（反过来 KeepAlive / pm2 autorestart 当场把刚杀的又拉起来）。plist 就地改名 `.disabled-by-studio`（留着可查、登录时不再加载）。
 * pm2 app（T318，Ethan 2026-10-18 定）：接入端的监管者是 pm2 God（母舰：接入端 → Studio → God，God 的进程标题带它的 PM2_HOME）⇒ 用那个
 * PM2_HOME 读 `pm2 jlist`（连跑着的 God，不另起 daemon），`pm_cwd` / `pm_exec_path` 落在项目目录下的 app 逐个 `pm2 delete <pm_id>`，删过就
 * `pm2 save` 一次（dump 里不再有它，resurrect 不会去已删的目录起它）。pid 是接入端自己或祖先的 app（Studio 自己）一个不碰；pm2 命令失败只进
 * 回执，删除照走。监管者不是 pm2（拆分形态：systemd / launchd 拉起接入端）⇒ 这一段不跑。
 * 挂在监管者之下、又不属于被摘 app 的进程（杀了当场被拉起，杀是白杀）—— 只列出（`supervised`）。往上找：先碰到接入端自己 = 会话没收干净的（收）；
 * 到 launchd / init = 托孤（收）；先碰到接入端之上的祖先 = 同一个监管者拉起的兄弟（不动）。
 * 以谁的身份发信号：隔离开着 ⇒ 项目根的属主单元（`unitUserByOwner`，与 fs / proc 选身份同一条判据）；关着 ⇒ 接入端自己。别人的进程送不到
 * ⇒ 记 alive（回执里说清，不假装收掉）。发信号之前落一行 `kill intent`（与 proc.signal 同一种行）。
 * 永不抛：收不干净不能卡住删除 —— 读不到进程表 / launchctl 失败都只进数字与日志。
 *
 * 5-2 · `proc.reap-orphans`（`reapLegacyOrphans`）：1-3 之前 Studio 直接起的引擎 CLI 的 pid 账（kv `cli-pid:*`，升级后 Studio 读一次交过来）。
 * 裸 pid 不可信 —— 每一条都要过与启动清扫同一类的验身，全过才收那一棵树，任一条不过就一根手指都不碰、在回执里说是哪一条：
 *   ① 不在接入端自己的树里（自己、祖先、后代 —— 后代就是此刻在跑的会话）；② 命令是引擎 CLI（1-3 之前那条判据：claude + stream-json，或 mock-cli.mjs）；
 *   ③ 真实启动时刻与账上的 spawn 时刻相差 ≤ PROC_REAP_ORPHANS_START_SLACK_MS（pid 被复用给别人时这一条挡住）；④ 属主就是那一席该有的身份
 *   （`seatUserFor`，与起进程同一条判据：隔离开着 = 项目根的属主单元，关着 = 固定席位用户或接入端自己）；⑤ 隔离关着时（单元身份绑不住项目）cwd 或 argv
 *   落在给的项目根下。收法：发信号之前落 `kill intent`（intent `legacy_orphan_reap`），逐个 pid（根 + 后代，不打进程组 —— 1-3 之前的组可能是共享的），
 *   TERM → 宽限 → 对还在的 KILL，以那个席位身份发。
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseUnitName, PROC_CMD_MAX, PROC_REAP_LAUNCHD_BUDGET_MS, PROC_REAP_LIST_MAX, PROC_REAP_ORPHANS_START_SLACK_MS, PROC_REAP_PM2_BUDGET_MS, UNIT_UID_BASE, type ProcReapApp, type ProcReapJob, type ProcReapOrphanResult, type ProcReapOrphanTarget, type ProcReapProcess, type ProcReapSummary } from "@genkiai-studio/shared/agent-protocol";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import type { FsRoots } from "./config.js";
import { resolveRoot, unitUserByOwner, type RootTarget } from "./fs.js";
import type { Logger } from "./log.js";
import { readProcessTable, readStartTimes, seatHostFromEnv, seatSignal, seatSignalErrno, seatUserFor, sessionTree, targetAlive, type PsRow } from "./seat.js";
import type { UnitLookup } from "./units.js";

const run = promisify(execFile);

export const PLIST_DISABLED_SUFFIX = ".disabled-by-studio";
/** plist 里会指向文件系统位置的键：命中任一个落在项目目录下 ⇒ 这是项目的 job。 */
const PLIST_PATH_KEYS = ["Program", "ProgramArguments", "WorkingDirectory", "RootDirectory", "StandardInPath", "StandardOutPath", "StandardErrorPath", "WatchPaths", "QueueDirectories"];
const TERM_GRACE_MS = 2_000;
const KILL_SETTLE_MS = 500;
const KILL_INTENT = "project_delete_reap";

export interface ReapOptions {
  /** 租户 uid 隔离（config.isolation）：开着 ⇒ 以项目根的属主单元发信号。 */
  isolation: boolean;
  /** 缺省 process.env（每次请求现读）：`GENKIAI_AGENT_LAUNCH_AGENTS_DIR` 换掉 macOS 的 `~/Library/LaunchAgents`、`GENKIAI_AGENT_PM2_BIN` 换掉 PATH 上的
   *  `pm2`（都只给冒烟）；其他平台没有 launchd。 */
  env?: NodeJS.ProcessEnv;
  log: Logger;
}

/** 项目目录的两种写法（配置给的与 realpath）：lsof 报的是 realpath（macOS tmp 在 /private 下），plist 与 argv 写的是原样。 */
export function rootsOf(projectPath: string): string[] {
  const roots = new Set([resolve(projectPath)]);
  try {
    roots.add(realpathSync(projectPath));
  } catch {
    /* 目录已不在：只按原样匹配 */
  }
  return [...roots];
}

/** 进日志 / 回执的命令行：先抹凭据再截断（`--token=…` 一类参数不进 pm2 日志；先截再抹会把 token 截成认不出的半截）。 */
export const shownCmd = (cmd: string): string => redactSecrets(cmd).slice(0, PROC_CMD_MAX);

/** 路径本身落在某个根下（等于根或在根之下；`<id>-v2` 这种前缀相同的兄弟不算）。 */
export const isUnder = (p: string, roots: readonly string[]): boolean => roots.some((r) => p === r || p.startsWith(`${r}/`));

/** 一段文本（argv / plist 字符串）里**以绝对路径形式**提到了根下的位置：前后都得是边界，`/x/<root>` 与 `<root>-v2` 都不算。 */
export function mentionsPath(text: string, roots: readonly string[]): boolean {
  for (const r of roots) {
    for (let i = text.indexOf(r); i >= 0; i = text.indexOf(r, i + 1)) {
      const before = i === 0 ? "" : text[i - 1]!;
      const after = text[i + r.length] ?? "";
      if (!/^[\s"'=:(,]?$/.test(before)) continue;
      if (after === "" || after === "/" || /[\s"'=:;,)]/.test(after)) return true;
    }
  }
  return false;
}

export async function reapUnderRoot(target: RootTarget, opts: ReapOptions): Promise<ProcReapSummary> {
  const summary: ProcReapSummary = { launchdJobs: 0, jobsDisabled: 0, processes: 0, terminated: 0, leftAlive: 0, supervised: 0, supervisedDeleted: 0, jobs: [], procs: [], apps: [], pm2: null };
  const roots = rootsOf(target.path);
  try {
    // job 与 pm2 app 并行摘（各有总预算，互不推迟），两样都摘完才杀进程：反过来的话 KeepAlive / pm2 autorestart 当场把刚杀的又拉起来
    const removed = await Promise.allSettled([disableLaunchdJobs(target.name, roots, opts, summary), removePm2Apps(target.name, roots, opts, summary)]);
    const failed = removed.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    await terminateProcesses(target, roots, opts, summary);
  } catch (err) {
    opts.log.warn("proc.reap failed part-way", { root: target.name, err: String(err).slice(0, 300) });
  }
  return summary;
}

// ── launchd ────────────────────────────────────────────────────────────────

function launchAgentsDir(env: NodeJS.ProcessEnv): string | null {
  const v = (env["GENKIAI_AGENT_LAUNCH_AGENTS_DIR"] ?? "").trim();
  if (v.startsWith("/")) return v;
  return process.platform === "darwin" ? join(homedir(), "Library", "LaunchAgents") : null;
}

/** launchd 那一段的总预算；`GENKIAI_AGENT_REAP_LAUNCHD_BUDGET_MS` 是测试缝（冒烟压到一两秒），每次 reap 都读，生产不设。 */
function launchdBudgetMs(env: NodeJS.ProcessEnv): number {
  return Number(env["GENKIAI_AGENT_REAP_LAUNCHD_BUDGET_MS"] ?? "") || PROC_REAP_LAUNCHD_BUDGET_MS;
}

async function disableLaunchdJobs(rootName: string, roots: readonly string[], opts: ReapOptions, summary: ProcReapSummary): Promise<void> {
  const env = opts.env ?? process.env;
  const dir = launchAgentsDir(env);
  if (!dir || process.platform !== "darwin") return;
  const deadline = Date.now() + launchdBudgetMs(env);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".plist"));
  } catch {
    return; // 没有 LaunchAgents 目录 = 没有用户 job
  }
  const jobs: ProcReapJob[] = [];
  for (const name of names) {
    const plist = join(dir, name);
    const job = await readProjectJob(plist, roots);
    if (!job) continue;
    const bootout = await bootoutJob(job.label, deadline);
    let disabledAs: string | null = null;
    try {
      const to = existsSync(`${plist}${PLIST_DISABLED_SUFFIX}`) ? `${name}.${Date.now()}${PLIST_DISABLED_SUFFIX}` : `${name}${PLIST_DISABLED_SUFFIX}`;
      renameSync(plist, join(dir, to));
      disabledAs = to;
    } catch (err) {
      opts.log.debug("proc.reap: plist rename failed", { root: rootName, plist: name, err: String(err) });
    }
    jobs.push({ label: job.label.slice(0, PROC_CMD_MAX), plist: name.slice(0, PROC_CMD_MAX), bootout, disabledAs });
  }
  summary.launchdJobs = jobs.length;
  summary.jobsDisabled = jobs.filter((j) => j.bootout !== "failed" && j.disabledAs).length;
  summary.jobs = jobs.slice(0, PROC_REAP_LIST_MAX);
  if (jobs.length) opts.log.info("proc.reap: launchd jobs disabled", { root: rootName, jobs: summary.jobs });
}

/** 读一个 plist（XML / binary 都经 plutil 转 JSON）；它的路径键落在项目目录下 ⇒ 返回 label。 */
async function readProjectJob(plist: string, roots: readonly string[]): Promise<{ label: string } | null> {
  let raw: Buffer;
  try {
    raw = readFileSync(plist);
  } catch {
    return null;
  }
  // 预筛：XML 与 binary 里的 ASCII 字符串都是原样字节，找不到根就不用起 plutil。两种情况原样字节对不上、只能解析了看：
  // 非 ASCII 路径在 binary 里是 UTF-16；XML 里有实体引用（`&`）时路径可能被转义了（`&amp;` / `&#38;`）
  const binary = raw.subarray(0, 6).toString("latin1") === "bplist";
  const unsure = binary ? roots.some((r) => /[^\x20-\x7e]/.test(r)) : raw.includes("&");
  if (!unsure && !roots.some((r) => raw.includes(r))) return null;
  let doc: Record<string, unknown>;
  try {
    const { stdout } = await run("plutil", ["-convert", "json", "-o", "-", "--", plist], { encoding: "utf8", timeout: 5_000 });
    doc = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  const label = typeof doc["Label"] === "string" ? doc["Label"] : null;
  if (!label) return null;
  const strings = PLIST_PATH_KEYS.flatMap((k) => {
    const v = doc[k];
    return typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  });
  return strings.some((s) => isUnder(s, roots) || mentionsPath(s, roots)) ? { label } : null;
}

/** `launchctl bootout`：gui 域没有再试 user 域；两处都 exit 3（No such process）= 本来就没加载。每次的时限截到这一段剩下的预算，预算用完 ⇒ failed（不再发）。 */
async function bootoutJob(label: string, deadline: number): Promise<ProcReapJob["bootout"]> {
  const uid = process.getuid?.() ?? 0;
  let notLoaded = true;
  for (const domain of [`gui/${uid}`, `user/${uid}`]) {
    const left = deadline - Date.now();
    if (left <= 0) return "failed";
    try {
      await run("launchctl", ["bootout", `${domain}/${label}`], { timeout: Math.min(15_000, left) });
      return "booted-out";
    } catch (err) {
      if ((err as { code?: unknown }).code !== 3) notLoaded = false;
    }
  }
  return notLoaded ? "not-loaded" : "failed";
}

// ── pm2 apps（T318）─────────────────────────────────────────────────────────

/** pm2 God 的进程标题（pm2 自己设的，`PM2 v6.0.14: God Daemon (/Users/x/.pm2)`）：括号里是它的 PM2_HOME。 */
const PM2_GOD_TITLE = /^PM2 v[\w.+-]+: God Daemon \((\/.*)\)\s*$/;
/** 单条 pm2 命令的上限（jlist / delete 要等 app 停下 / save）。 */
const PM2_CMD_TIMEOUT_MS = 10_000;

/**
 * 接入端的监管者是 pm2 God ⇒ 它的 PM2_HOME：沿 `self` 的祖先链往上，第一个进程标题是 God 的那个（母舰：接入端 → Studio → God）。
 * 到 launchd / init 都没碰到 ⇒ null（拆分形态的接入端由 systemd / launchd 拉起，没有 pm2）。纯函数，冒烟直验。
 */
export function pm2HomeOf(rows: readonly PsRow[], self: number = process.pid): string | null {
  const table = new Map(rows.map((r) => [r.pid, r]));
  for (let p = table.get(self)?.ppid, hops = 0; p !== undefined && p > 1 && hops < 64; p = table.get(p)?.ppid, hops++) {
    const m = PM2_GOD_TITLE.exec(table.get(p)?.cmd ?? "");
    if (m) return m[1]!;
  }
  return null;
}

/** pm2 命令的失败原因：stderr 的最后一行非空（pm2 把原因写在那里），没有就 message；先抹凭据再截断。 */
function pm2ErrOf(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
  return shownCmd(stderr || (err instanceof Error ? err.message : String(err)));
}

/**
 * 读 pm2 的 app 表，`pm_cwd` / `pm_exec_path` 落在项目目录下的逐个 `pm2 delete <pm_id>`（按 id，不按名：pm2 允许重名，按名会删到别的项目的 app），
 * 删过就 `pm2 save` 一次。`spared` 里的 pid（接入端自己与祖先 = Studio 自己的 app）永不删。整段受 PROC_REAP_PM2_BUDGET_MS 约束，到点没删的记 failed。
 * 删不掉的每一个各一行 WARN `proc.reap: pm2 delete failed {appName, pmId, err}`；回执明细至多 PROC_REAP_LIST_MAX 条、删不掉的排前面，计数取截断前的。
 * 永不抛：结果只进返回值（回执的 `pm2` / `apps` / `supervisedDeleted`）。导出给冒烟直驱（假 pm2 经 `GENKIAI_AGENT_PM2_BIN`）。
 */
export async function reapPm2Apps(home: string, rootName: string, roots: readonly string[], spared: ReadonlySet<number>, opts: ReapOptions): Promise<{ apps: ProcReapApp[]; deleted: number; pm2: NonNullable<ProcReapSummary["pm2"]> }> {
  const base = opts.env ?? process.env;
  const env = { ...base, PM2_HOME: home };
  const bin = (base["GENKIAI_AGENT_PM2_BIN"] ?? "").trim() || "pm2";
  const deadline = Date.now() + PROC_REAP_PM2_BUDGET_MS;
  const pm2 = (args: string[]) => run(bin, args, { env, encoding: "utf8", timeout: Math.max(1_000, Math.min(PM2_CMD_TIMEOUT_MS, deadline - Date.now())), maxBuffer: 64 * 1024 * 1024 });
  let list: unknown;
  try {
    const { stdout } = await pm2(["jlist"]);
    list = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("["))));
    if (!Array.isArray(list)) throw new Error("pm2 jlist did not return a JSON array");
  } catch (err) {
    const why = pm2ErrOf(err);
    opts.log.warn("proc.reap: pm2 app list unavailable; supervised apps not removed", { root: rootName, err: why });
    return { apps: [], deleted: 0, pm2: { apps: 0, saved: null, err: why } };
  }
  const apps: ProcReapApp[] = [];
  for (const raw of list as Array<Record<string, unknown>>) {
    const penv = (raw?.["pm2_env"] ?? {}) as Record<string, unknown>;
    const cwd = typeof penv["pm_cwd"] === "string" ? penv["pm_cwd"] : "";
    const exec = typeof penv["pm_exec_path"] === "string" ? penv["pm_exec_path"] : "";
    const via = cwd && isUnder(resolve(cwd), roots) ? "cwd" : exec && isUnder(resolve(exec), roots) ? "exec" : null;
    const pmId = raw?.["pm_id"] ?? penv["pm_id"];
    if (!via || typeof pmId !== "number" || !Number.isInteger(pmId) || pmId < 0) continue;
    const pid = typeof raw["pid"] === "number" && raw["pid"] > 0 ? raw["pid"] : null;
    if (pid !== null && spared.has(pid)) continue; // 接入端自己 / 它的祖先（Studio 自己的 app）
    apps.push({ name: String(raw["name"] ?? `pm2#${pmId}`).slice(0, PROC_CMD_MAX), pmId, pid, via, outcome: "failed", err: null });
  }
  for (const app of apps) {
    if (Date.now() >= deadline) {
      app.err = `pm2 budget spent (${PROC_REAP_PM2_BUDGET_MS} ms)`;
      continue;
    }
    try {
      await pm2(["delete", String(app.pmId)]);
      app.outcome = "deleted";
    } catch (err) {
      app.err = pm2ErrOf(err);
    }
  }
  let saved: boolean | null = null;
  let saveErr: string | null = null;
  if (apps.some((a) => a.outcome === "deleted")) {
    try {
      await pm2(["save"]);
      saved = true;
    } catch (err) {
      saved = false;
      saveErr = pm2ErrOf(err);
    }
  }
  // 计数在截断明细之前算（明细至多 PROC_REAP_LIST_MAX 条，删成的个数不受它限，review #1）
  const deleted = apps.filter((a) => a.outcome === "deleted").length;
  // 删不掉的每一个都在这里各一行 WARN（带 appName 与 pm2 的原因，不受明细上限截断）；交回 Studio 的明细也先放删不掉的
  const failed = apps.filter((a) => a.outcome === "failed");
  for (const a of failed) opts.log.warn("proc.reap: pm2 delete failed", { root: rootName, appName: a.name, pmId: a.pmId, err: a.err });
  const shown = [...failed, ...apps.filter((a) => a.outcome !== "failed")].slice(0, PROC_REAP_LIST_MAX);
  if (apps.length) opts.log.info("proc.reap: pm2 apps removed", { root: rootName, apps: shown, deleted, saved, ...(saveErr ? { err: saveErr } : {}) });
  return { apps: shown, deleted, pm2: { apps: apps.length, saved, err: saveErr } };
}

/** 回执的 pm2 三格：监管者不是 pm2 ⇒ 不碰（`pm2` 保持 null）。读不到进程表 ⇒ 认不出监管者，也不碰（下面杀进程那一段另有 WARN）。 */
async function removePm2Apps(rootName: string, roots: readonly string[], opts: ReapOptions, summary: ProcReapSummary): Promise<void> {
  const rows = await readProcessTable();
  if (!rows) return;
  const home = pm2HomeOf(rows);
  if (!home) return;
  const table = new Map(rows.map((r) => [r.pid, r]));
  const spared = new Set<number>([0, 1]);
  for (let p: number | undefined = process.pid; p !== undefined && !spared.has(p); p = table.get(p)?.ppid) spared.add(p);
  const got = await reapPm2Apps(home, rootName, roots, spared, opts);
  summary.apps = got.apps;
  summary.pm2 = got.pm2;
  summary.supervisedDeleted = got.deleted;
}

// ── processes ──────────────────────────────────────────────────────────────

async function terminateProcesses(target: RootTarget, roots: readonly string[], opts: ReapOptions, summary: ProcReapSummary): Promise<void> {
  const rows = await readProcessTable();
  if (!rows) {
    opts.log.warn("proc.reap: process table unavailable; leftover processes not collected", { root: target.name });
    return;
  }
  const table = new Map<number, PsRow>();
  for (const r of rows) if (!r.stat.startsWith("Z")) table.set(r.pid, r); // 僵尸已经死了，只等父进程收
  // 接入端自己和它的祖先（Studio / pm2 God / launchd）永不在目标里
  const spared = new Set<number>([0, 1]);
  for (let p: number | undefined = process.pid; p !== undefined && !spared.has(p); p = table.get(p)?.ppid) spared.add(p);
  /** 往上找：先碰到接入端 = 会话没收干净的（收）；先碰到接入端之上的祖先 = 同一个监管者拉起的兄弟（不动）；到 init = 托孤（收）。 */
  const supervisedBy = (pid: number): number | null => {
    for (let p = table.get(pid)?.ppid, hops = 0; p !== undefined && hops < 64; p = table.get(p)?.ppid, hops++) {
      if (p === process.pid || p === 0 || p === 1) return null;
      if (spared.has(p)) return p;
    }
    return null;
  };
  const cwds = await processCwds();
  const hits: ProcReapProcess[] = [];
  for (const row of table.values()) {
    if (spared.has(row.pid)) continue;
    const cwd = cwds.get(row.pid);
    const via = cwd !== undefined && isUnder(cwd, roots) ? "cwd" : mentionsPath(row.cmd, roots) ? "argv" : null;
    if (!via) continue;
    const supervisor = supervisedBy(row.pid);
    hits.push({ pid: row.pid, ppid: row.ppid, via, cmd: shownCmd(row.cmd), supervisor, outcome: supervisor === null ? "alive" : "supervised" });
  }
  summary.processes = hits.length;
  summary.supervised = hits.filter((h) => h.outcome === "supervised").length;
  const targets = hits.filter((h) => h.outcome !== "supervised");
  if (targets.length) await terminate(target, targets, opts);
  summary.terminated = targets.filter((h) => h.outcome !== "alive").length;
  summary.leftAlive = targets.length - summary.terminated;
  summary.procs = hits.slice(0, PROC_REAP_LIST_MAX);
  if (hits.length) opts.log.info("proc.reap: leftover processes", { root: target.name, terminated: summary.terminated, leftAlive: summary.leftAlive, supervised: summary.supervised, processes: summary.procs });
}

/** 以谁的身份发信号：隔离开着 ⇒ 根的属主单元（同 fs / proc）；解析不了（属主不在号段）⇒ 接入端自己 —— 只能碰自己的进程，其余在回执里记 alive。 */
function signalUserFor(target: RootTarget, opts: ReapOptions): string | null {
  if (!opts.isolation) return null;
  try {
    return unitUserByOwner(target);
  } catch (err) {
    opts.log.warn("proc.reap: no unit identity for the root; signalling as the agent only", { root: target.name, err: String(err).slice(0, 200) });
    return null;
  }
}

/** SIGTERM，宽限后 SIGKILL；结果按 pid 写回 `hits[].outcome`。 */
async function terminate(target: RootTarget, hits: ProcReapProcess[], opts: ReapOptions): Promise<void> {
  const user = signalUserFor(target, opts);
  const byPid = new Map(hits.map((h) => [h.pid, h]));
  const send = async (pids: readonly number[], signal: NodeJS.Signals, reason: string): Promise<void> => {
    opts.log.info("kill intent", { root: target.name, signal, intent: KILL_INTENT, reason, targets: pids, ...(user ? { user } : {}) });
    for (const pid of pids) {
      // 没送达的带 errno：ESRCH = 读表 / 宽限之后它自己先退了（要的就是它不在）⇒ debug；EPERM 等 = 这个身份发不过去（按单元 uid 的形态下是真问题）⇒ WARN
      const errno = await seatSignalErrno(user, pid, signal);
      if (errno !== null) opts.log[errno === "ESRCH" ? "debug" : "warn"]("kill not delivered", { root: target.name, target: pid, signal, intent: KILL_INTENT, errno });
    }
  };
  const settle = async (pids: readonly number[], ms: number, as: "terminated" | "killed"): Promise<number[]> => {
    const until = Date.now() + ms;
    let left = [...pids];
    for (;;) {
      left = left.filter((p) => {
        if (targetAlive(p)) return true;
        byPid.get(p)!.outcome = as;
        return false;
      });
      if (!left.length || Date.now() >= until) return left;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const pids = hits.map((h) => h.pid);
  await send(pids, "SIGTERM", "project deleted");
  const stubborn = await settle(pids, TERM_GRACE_MS, "terminated");
  if (stubborn.length) {
    await send(stubborn, "SIGKILL", `project deleted; SIGTERM ignored for ${TERM_GRACE_MS}ms`);
    await settle(stubborn, KILL_SETTLE_MS, "killed"); // 还在的保持 alive
  }
}

/** pid → cwd。macOS 走 lsof（看得见的进程都报；别的用户的进程无权看就不报）；Linux 读 /proc。拿不到 = 只能按 argv 认。 */
async function processCwds(): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        out.set(Number(entry), realpathSync(`/proc/${entry}/cwd`));
      } catch {
        /* 已退出 / 无权 */
      }
    }
    return out;
  }
  let stdout = "";
  try {
    ({ stdout } = await run("lsof", ["-a", "-d", "cwd", "-Fpn", "-w"], { encoding: "utf8", timeout: 10_000, maxBuffer: 32 * 1024 * 1024 }));
  } catch (err) {
    // lsof 对看不到的进程会以非零退出，但已列出的照样在 stdout 里
    stdout = String((err as { stdout?: unknown }).stdout ?? "");
  }
  let pid = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) out.set(pid, line.slice(1));
  }
  return out;
}

// ── 5-2 · proc.reap-orphans（见文件头）────────────────────────────────────────

const ORPHAN_INTENT = "legacy_orphan_reap";

export interface OrphanReapOptions {
  roots: FsRoots;
  isolation: boolean;
  unitOf: UnitLookup;
  /** 接入端的进程环境（STUDIO_EXEC_USER / GENKIAI_TENANT_ROOT 按起进程同一份读法）。 */
  env: NodeJS.ProcessEnv;
  askUrl: string;
  log: Logger;
}

/** 1-3 之前 Studio 认引擎 CLI 的那一条（它的 reapOrphanEngines 原样）：命令行里 claude + stream-json，或 mock 引擎。 */
export function isLegacyEngineCommand(cmd: string): boolean {
  return (cmd.includes("claude") && cmd.includes("stream-json")) || cmd.includes("mock-cli.mjs");
}

/** pid → 属主 uid（`ps -o pid=,uid=`；读不到的 pid 不在表里）。 */
async function readOwnerUids(pids: readonly number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!pids.length) return out;
  let stdout = "";
  try {
    ({ stdout } = await run("ps", ["-o", "pid=,uid=", "-p", pids.join(",")], { encoding: "utf8", timeout: 5_000 }));
  } catch (err) {
    stdout = String((err as { stdout?: unknown }).stdout ?? ""); // 有 pid 已不在时 ps 非零退出，其余照样打出来
  }
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), Number(m[2]));
  }
  return out;
}

/** 这一席该以谁的身份跑（seatUserFor，与起进程同一条判据）→ { user（发信号用；null = 接入端自己）, uid }；判不出 ⇒ 抛（带说明）。 */
async function expectedOwner(target: ProcReapOrphanTarget, opts: OrphanReapOptions): Promise<{ user: string | null; uid: number }> {
  const projectId = target.root ? target.root.slice("projects/".length) : null;
  const user = seatUserFor({ projectId }, seatHostFromEnv(opts.env, opts.askUrl, opts.isolation), opts.unitOf);
  if (user === null) return { user, uid: process.getuid?.() ?? -1 };
  const unit = parseUnitName(user);
  if (unit) return { user, uid: UNIT_UID_BASE + unit.num };
  const { stdout } = await run("id", ["-u", user], { encoding: "utf8", timeout: 5_000 });
  return { user, uid: Number(stdout.trim()) };
}

/** 按账收 1-3 之前留下的引擎 CLI（见文件头）。永不抛：每个 pid 一条回执。 */
export async function reapLegacyOrphans(targets: readonly ProcReapOrphanTarget[], opts: OrphanReapOptions): Promise<ProcReapOrphanResult[]> {
  const rows = await readProcessTable();
  if (!rows) return targets.map((t) => ({ pid: t.pid, outcome: "alive", why: "process table unavailable" }));
  const table = new Map<number, PsRow>();
  for (const r of rows) if (!r.stat.startsWith("Z")) table.set(r.pid, r);
  const pids = targets.map((t) => t.pid).filter((p) => table.has(p));
  const [starts, owners] = await Promise.all([readStartTimes(pids), readOwnerUids(pids)]);
  // ① 接入端自己的树：自己与祖先（到 init），以及顺 ppid 链能走到接入端的一切（此刻在跑的会话）
  const ancestors = new Set<number>([0, 1]);
  for (let p: number | undefined = process.pid; p !== undefined && !ancestors.has(p); p = table.get(p)?.ppid) ancestors.add(p);
  const underAgent = (pid: number): boolean => {
    for (let p = table.get(pid)?.ppid, hops = 0; p !== undefined && hops < 128; p = table.get(p)?.ppid, hops++) {
      if (p === process.pid) return true;
      if (p === 0 || p === 1) return false;
    }
    return false;
  };
  let cwds: Map<number, string> | null = null;
  const results: ProcReapOrphanResult[] = [];
  const doomed: Array<{ target: ProcReapOrphanTarget; user: string | null }> = [];
  for (const t of targets) {
    const row = table.get(t.pid);
    if (!row) {
      results.push({ pid: t.pid, outcome: "gone" });
      continue;
    }
    const refuse = (why: string, outcome: "mismatch" | "alive" = "mismatch"): void => {
      results.push({ pid: t.pid, outcome, why });
      opts.log.warn("legacy orphan not reaped", { pid: t.pid, root: t.root, why, cmd: shownCmd(row.cmd) });
    };
    if (ancestors.has(t.pid) || underAgent(t.pid)) {
      refuse("in the agent's own process tree");
      continue;
    }
    if (!isLegacyEngineCommand(row.cmd)) {
      refuse("not an engine CLI");
      continue;
    }
    const started = starts.get(t.pid);
    if (started === undefined) {
      refuse("start time unreadable", "alive");
      continue;
    }
    if (Math.abs(started - t.startedAt) > PROC_REAP_ORPHANS_START_SLACK_MS) {
      refuse("start time does not match the ledger (pid reused)");
      continue;
    }
    let owner: { user: string | null; uid: number };
    try {
      owner = await expectedOwner(t, opts);
    } catch (err) {
      refuse(`no seat identity to check against (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (owners.get(t.pid) !== owner.uid) {
      refuse(`owner uid ${owners.get(t.pid) ?? "?"} is not the seat's (${owner.uid})`);
      continue;
    }
    if (!opts.isolation && t.root) {
      let roots: string[];
      try {
        roots = rootsOf(resolveRoot(t.root, opts.roots).path);
      } catch (err) {
        refuse(`root ${t.root} is not on this machine (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      cwds ??= await processCwds();
      const cwd = cwds.get(t.pid);
      if (!(cwd !== undefined && isUnder(cwd, roots)) && !mentionsPath(row.cmd, roots)) {
        refuse(`neither the cwd nor the command line is under ${t.root}`);
        continue;
      }
    }
    doomed.push({ target: t, user: owner.user });
  }
  for (const d of doomed) results.push({ pid: d.target.pid, outcome: (await reapTree(d.target, d.user, opts)) ? "reaped" : "alive" });
  return results;
}

/** 收一棵验过身的树：逐个 pid（根 + 后代），TERM → 宽限 → 对还在的 KILL（重读的树）；全没了 ⇒ true。 */
async function reapTree(target: ProcReapOrphanTarget, user: string | null, opts: OrphanReapOptions): Promise<boolean> {
  const treeOf = (rows: readonly PsRow[] | null): number[] => {
    if (!rows || !rows.some((r) => r.pid === target.pid && !r.stat.startsWith("Z"))) return [];
    return [target.pid, ...sessionTree(rows, target.pid).members.map((m) => m.pid)];
  };
  const alive = async (pids: readonly number[]): Promise<number[]> => {
    const rows = await readProcessTable();
    if (!rows) return [...pids];
    const live = new Set(rows.filter((r) => !r.stat.startsWith("Z")).map((r) => r.pid));
    return pids.filter((p) => live.has(p));
  };
  const send = async (pids: readonly number[], signal: NodeJS.Signals): Promise<void> => {
    opts.log.info("kill intent", { pid: target.pid, root: target.root, signal, intent: ORPHAN_INTENT, targets: pids, ...(user ? { user } : {}) });
    for (const pid of pids) await seatSignal(user, pid, signal);
  };
  const term = treeOf(await readProcessTable());
  if (!term.length) return true;
  await send(term, "SIGTERM");
  let left = term;
  for (const until = Date.now() + TERM_GRACE_MS; left.length && Date.now() < until; ) {
    await new Promise((r) => setTimeout(r, 100));
    left = await alive(left);
  }
  if (!left.length) return true;
  const kill = [...new Set([...left, ...treeOf(await readProcessTable())])];
  await send(kill, "SIGKILL");
  await new Promise((r) => setTimeout(r, KILL_SETTLE_MS));
  return (await alive(kill)).length === 0;
}
