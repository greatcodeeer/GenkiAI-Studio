import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";
import type { RunGateCheckpoint } from "@genkiai-studio/shared/types";
import type { TenantCtx } from "../engine/exec.js";
import { gitExec } from "../git-exec.js";
import { treeFsFor } from "../units/fs.js";
import { verifyScriptDir, type VerifyPlan } from "./verify-scripts.js";

/** 宿主自己会写的那一份记录（review 零 finding 关闸时的机械写入，`gate-host.ts` 的 `allGreenAudit`）。只有 `sansAudit` 跳过它。 */
const HOST_AUDIT = "AUDIT.md";

/** 宿主 Verify 的输入身份。`fingerprint` 是缓存比对的那一份；`tree` / `scriptSet` 是它的两半（各取前 12 位），进 `host verify` 行。 */
export interface VerifyInputs {
  /** 被测内容 + 选定脚本集 + 起脚本的那份 package.json 的身份（"verify-v4"）。 */
  fingerprint: string;
  /** 只有被测内容：与 fingerprint 同一批文件、同一份摘要，不含脚本集。 */
  tree: string;
  /** 只有选定脚本与计划警告（`scriptSetOf`）。 */
  scriptSet: string;
  /** 与 fingerprint 相同，只是不含 AUDIT.md：宿主写完自己那份 AUDIT.md 后，用它判断别的输入没动（`restampAfterHostAudit`）。 */
  sansAudit: string;
  /** AUDIT.md 内容的 sha256（不在 git 清单里 ⇒ null）：与宿主写进去的那一份比，认出「只是宿主自己写的」。 */
  auditSha: string | null;
}

/** 选定脚本集的身份。不依赖被测内容：树取不到快照时，`host verify` 行照样带它。 */
export function scriptSetOf(plan: VerifyPlan): string {
  return createHash("sha256").update(JSON.stringify([plan.scripts, plan.warnings])).digest("hex").slice(0, 12);
}

/**
 * 被测内容 = git 列出的每一个文件（被跟踪的 + 未跟踪且没被忽略的），原样哈希：AUDIT.md、PLAN.md（含勾选记号）也算，
 * 改任何一个文件 tree 都变、Verify 都真跑。只有内容身份：commit 不改指纹。取不到快照（子模块、读不到的输入）⇒ null，永不复用。
 *
 * 起脚本的那份 package.json（`verifyScriptDir`）另外记一次：它在哪、内容的 sha256。它通常被 git 跟踪，已经在清单里。
 * 单独记是为了被忽略的那种：不在 git 清单里的一份 package.json 出现或换了内容，脚本名没变而跑的命令变了，指纹也要变
 * （这时 tree 不变，原因是 `scripts_changed`，整套跑）。读不到 ⇒ null。
 * 计划带着 `manifest`（它解析时读到的那一份的摘要）就用它，不另读：脚本集、要不要先跑 prepare、清单身份出自同一次读。
 * 计划没带（没有可跑的脚本，或者调用方手拼的计划）才自己去读一次。
 * 版本号 v4（2026-11-20）：同一份输入上的结果从这一版起可以是几次真跑拼起来的（`redOnlyRerun`）。
 * 回滚到上一版的进程读到这一版的检查点时指纹对不上，照常整套跑，不会把拼出来的绿当成一次整套跑的绿。
 *
 * 文件清单由 git（席位身份，`gitExec`）给；每个文件的 lstat 分类 / 链接目标 / 内容 sha256 走 `UnitFs.hash`
 * （开着 = 项目单元的助手一趟批量算，关着 = 平台直连）。
 * 缝取 `treeFsFor`（逐路径分派）而不是 `unitFsFor(projectPath)`：母舰主项目是平台自己的树，里面嵌着被 git 跟踪的 `skills/`
 * 租户根；平台直碰的缝对它一律 EACCES，指纹就恒为 null、同一棵树的 Verify 每次都真跑。
 */
export async function verifyInputs(
  ctx: TenantCtx,
  projectPath: string,
  plan: VerifyPlan,
  /**
   * 起脚本的目录（它的 package.json 的身份进指纹）。**真跑的那一处要把选定的目录传进来**：读计划、算指纹、起脚本用的是同一次选定的结果。
   * 各自去选的话，中间多出一份优先的 package.json，指纹说的是新的那份，脚本却是在旧的那份下跑的。
   * 不传 ⇒ 这里自己选一次（只比对、不起脚本的调用）。null ⇒ 哪里都没有 package.json。
   */
  scriptDir?: string | null,
): Promise<VerifyInputs | null> {
  try {
    // 3-6：只经唯一的 git 执行口（cwd 在那里换成工作机上的项目目录）；15 s 是执行口的缺省
    const files = await gitExec(ctx, projectPath, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBytes: 8 * 1024 * 1024 });
    const fs = treeFsFor(projectPath);
    const manifestDir = scriptDir === undefined ? await verifyScriptDir(projectPath) : scriptDir;
    let manifest: [string, string | null] | null = null;
    if (plan.manifest) {
      // 计划就是从这份 package.json 解析出来的：用解析时读到的那一份的摘要，不另读一次。
      // 另读的话，两次读之间它变了（比如多了一条会红的 verify:prepare），计划是旧的、指纹却是新的，旧计划跑出来的绿就落在新清单的名下
      manifest = [relative(resolve(projectPath), resolve(plan.manifest.dir, "package.json")), plan.manifest.sha256];
    } else if (manifestDir) {
      const manifestPath = resolve(manifestDir, "package.json");
      const [entry] = await fs.hash([manifestPath]);
      if (!entry || entry.path !== manifestPath) return null;
      if ("error" in entry) {
        if (entry.error !== "ENOENT") throw new Error(`${entry.error}: ${entry.message}`);
        manifest = [relative(resolve(projectPath), manifestPath), null];
      } else {
        if (entry.kind === "other") return null;
        manifest = [relative(resolve(projectPath), manifestPath), entry.sha256];
      }
    }
    const head = JSON.stringify(["verify-v4", resolve(projectPath), plan.scripts, plan.warnings, manifest]);
    const hash = createHash("sha256").update(head);
    const sansAudit = createHash("sha256").update(head);
    const tree = createHash("sha256");
    const paths = [...new Set(files.split("\0").filter(Boolean))].sort();
    let auditSha: string | null = null;
    const entries = await fs.hash(paths.map((path) => resolve(projectPath, path)));
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i]!;
      const entry = entries[i];
      if (!entry || entry.path !== resolve(projectPath, path)) return null;
      if ("error" in entry) {
        if (entry.error === "ENOENT") continue;
        throw new Error(`${entry.error}: ${entry.message}`);
      }
      // Submodules and unreadable inputs have no reliable local snapshot: rerun conservatively.
      if (entry.kind === "other") return null;
      const digest = Buffer.from(entry.sha256, "hex");
      if (path === HOST_AUDIT) auditSha = entry.sha256;
      for (const h of path === HOST_AUDIT ? [hash, tree] : [hash, tree, sansAudit]) {
        h.update(JSON.stringify(path));
        h.update(JSON.stringify([entry.execBits, entry.link]));
        h.update(digest);
      }
    }
    return {
      fingerprint: hash.digest("hex"),
      tree: tree.digest("hex").slice(0, 12),
      scriptSet: scriptSetOf(plan),
      sansAudit: sansAudit.digest("hex"),
      auditSha,
    };
  } catch {
    return null;
  }
}

/** 真跑而不复用的原因（进 `host verify` 行的 `reason`）。 */
export type VerifyRunReason = "first" | "no_snapshot" | "tree_changed" | "scripts_changed" | "previous_red";

/**
 * 同一工作组内，这次 Verify 能不能直接用上一次的结果。null = 复用；否则给出真跑的原因。
 * - 输入（被测内容 + 脚本集）与上次相同且上次全绿 ⇒ 复用；上次没有可跑的脚本 ⇒ 复用（本来就不起进程）。
 * - 上次不是全绿（failed / timeout，或红是从更早带下来的）⇒ 永远真跑，输入没变也一样（`previous_red`）。
 *   真跑的是哪几支由 `redOnlyRerun` 定：红的那几支每次都跑，同一份输入上已经绿的不陪跑。
 * - 中断、链路断、输入读不到的结果不带指纹 ⇒ 永远真跑。检查点按工作组新建，不同 item / 组之间不共享。
 */
export function verifyRerunReason(previous: RunGateCheckpoint["verify"] | undefined, now: VerifyInputs | null): VerifyRunReason | null {
  if (!previous) return "first";
  if (!now || !previous.fingerprint) return "no_snapshot";
  if (previous.fingerprint !== now.fingerprint) return previous.tree === now.tree ? "scripts_changed" : "tree_changed";
  if (previous.planned === 0 || previous.allGreen) return null;
  return "previous_red";
}

/**
 * 上次是红、输入没变（`previous_red`）时，这一次真跑哪几支脚本。回 null = 整套跑。
 *
 * 规则（Ethan 2026-11-20）：**红的结果不复用**这一条不变，上次红的每一支都真跑。变的只是同一份输入上已经绿的那些不再陪跑：
 * 它们的绿和「全绿复用」认的是同一件事（输入一个字节都没变）。11-18 的一次 Auto-Run 里，1 支红带着 10 支绿整套重跑了两次，每次 12 分钟。
 * 重跑的都绿了 ⇒ 这份输入算全绿（不稳的冒烟自己好了），之后照常复用。还红 ⇒ 下一次取证再跑这几支。
 *
 * 整套跑的情形：
 *   - 上次没记下红的是哪几支（这条规则之前的检查点）。
 *   - 红的是 `verify:prepare`：计划脚本一支都没跑过，没有绿可留。
 *   - 账对不上：绿的支数加红的支数不等于计划的支数，或者记下的名字不在这次的计划里。输入相同时不该发生，对不上就不省。
 *   - 红的就是全部。
 */
export function redOnlyRerun(previous: RunGateCheckpoint["verify"] | undefined, planScripts: readonly string[], prepareScript: string): string[] | null {
  const red = previous?.red;
  if (!previous || !red || red.length === 0) return null;
  if (red.includes(prepareScript)) return null;
  if (new Set(red).size !== red.length || !red.every((s) => planScripts.includes(s))) return null;
  if (previous.planned !== planScripts.length || previous.ran + red.length !== previous.planned) return null;
  const subset = planScripts.filter((s) => red.includes(s));
  return subset.length < planScripts.length ? subset : null;
}

/** 宿主那次 AUDIT.md 写入的前后身份（`allGreenAudit` 给）：`read` = 写之前读到的那份的 sha256（没有 AUDIT.md 为 null），
 *  `written` = 写进去的那份的 sha256。 */
export interface HostAuditShas { read: string | null; written: string }

/**
 * 宿主写完自己那份 AUDIT.md（review 零 finding 关闸）之后，把检查点的指纹换成写后的那一份。三个条件都满足才换：
 * 除 AUDIT.md 外的输入都没动（`sansAudit` 相同）；宿主写之前读到的正是验过的那份（`read` 等于检查点的 `auditSha`，
 * 都没有也算相等）；现在的 AUDIT.md 正是宿主写进去的那一份（`written`）。
 * 有人在宿主读之前或写之后改了 AUDIT.md、或别的文件也变了 ⇒ null（不动检查点，下一次照常按指纹比、真跑）。复用照旧只认全绿，见 `verifyRerunReason`。
 */
export function restampAfterHostAudit(previous: RunGateCheckpoint["verify"] | undefined, now: VerifyInputs | null, shas: HostAuditShas): NonNullable<RunGateCheckpoint["verify"]> | null {
  if (!previous?.fingerprint || !previous.sansAudit || !now || now.sansAudit !== previous.sansAudit) return null;
  if ((previous.auditSha ?? null) !== shas.read || now.auditSha !== shas.written) return null;
  if (now.fingerprint === previous.fingerprint) return null;
  return { ...previous, fingerprint: now.fingerprint, tree: now.tree, auditSha: shas.written };
}
