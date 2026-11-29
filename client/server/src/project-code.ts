/** Library → Code: the current working tree, in the same shape as Folder. */
import { join } from "node:path";
import { isSecretPath, SECRET_NAME_RE } from "./control-paths.js";
import type { TenantCtx } from "./engine/exec.js";
import { isInsideRoot } from "./fs-contain.js";
import { gitExec } from "./git-exec.js";
import { projectRepoTop } from "./git-view.js";
import type { LibraryTree, LibraryTreeNode } from "./library/folder.js";
import { FS_PARALLEL, fsLimiter, treeFsFor, type UnitDirentStat, type UnitFs } from "./units/fs.js";

const CAP = 4000;
/** 不进清单的目录名。另外，T299 · 密钥文件 / 密钥目录（`control-paths.ts SECRET_NAME_RE`，与 /file 同一张表）也不进：/file 不给读它们。 */
const OMIT = new Set([".git", "node_modules", ".pnpm", ".expo", "Pods", "DerivedData", "dist", "build", ".next", "coverage"]);
/** git 清单按批处理：每批先把这批要用到的目录清单并发取齐（有界），再按序建树 —— 到 CAP 就停，后面的批次一帧都不发。 */
const GIT_BATCH = 512;

type Listing = Map<string, UnitDirentStat> | null;

/**
 * 1-5 review major 2（性能）：从前每个文件一次 realpath + 一次 stat、逐个 await —— 4000 个文件就是 8000 次串行往返（经接入端每次一帧）。
 * 现在按**目录**取：`readdirStat` 一帧回一层（条目 + lstat），同批要用到的目录有界并发（FS_PARALLEL）地取齐。判据不变、只是换了数据来源：
 * 路径上每一段都是真目录（lstat 类型 dir，不是链接）且末段是普通文件 ⇒ 它的真实路径就是 `<realRoot>/<path>`，必在根内 —— 不必再 realpath；
 * 任何一段是符号链接 ⇒ 走老路（realpath 落在根内 + stat 是文件），只有这些条目逐个问。
 */
export async function projectCodeTree(root: string, ctx: TenantCtx = { projectId: null }): Promise<LibraryTree> {
  // 2026-09-24 uid 隔离：项目树的 realpath / 清单 / stat 经该项目单元的缝；母舰主项目（仓根，里面嵌着 projects/ skills/ library/）逐路径分派（treeFsFor）
  const fs = treeFsFor(root);
  const realRoot = await fs.realpath(root);
  const gate = fsLimiter(FS_PARALLEL);
  const listings = new Map<string, Promise<Listing>>();
  /** 5-2 · 接入端按帧预算截断了某一层（`readdirStat.truncated`）：树照旧给、如实标 truncated（不当成这一层就这么多）。 */
  let listingTruncated = false;
  /** 一层目录（相对 realRoot，"" = 根）的清单，按名索引；读不了 ⇒ null。同一目录只取一次。 */
  const listingOf = (relDir: string): Promise<Listing> => {
    let got = listings.get(relDir);
    if (!got) {
      got = gate(() =>
        fs.readdirStat(relDir ? join(realRoot, relDir) : realRoot).then(
          (r) => {
            if (r.truncated) listingTruncated = true;
            return new Map(r.entries.map((e) => [e.name, e]));
          },
          () => null,
        ),
      );
      listings.set(relDir, got);
    }
    return got;
  };
  let truncated = false;
  let files: Array<{ path: string; size: number; mtime: number }>;
  // A project need not be a Git repository —— 「项目目录本身是不是仓库根」与改动面板同一条判据（projectRepoTop）；git 经唯一执行口在项目所在的
  // 机器上跑（3-3：`-C` 换成那台机器的路径）。超时 / 工作机连不上 / 清单出错一律上抛（路由回 503，可重试），不当成「不是仓库」去整棵走。
  // -z preserves spaces/newlines; Git excludes ignored dependencies and local runtime data.
  const gitPaths = (await projectRepoTop(ctx, root)) === null ? null : [...new Set((await gitExec(ctx, root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."])).split("\0").filter(Boolean))];
  if (gitPaths) {
    const candidates = gitPaths.sort().filter((path) => !path.startsWith("/") && !isSecretPath(path) && !path.split("/").some((part) => OMIT.has(part) || part === ".." || part === "." || part === ""));
    files = await gitFiles(fs, realRoot, candidates, listingOf);
  } else {
    const walked = await walkFiles(fs, realRoot, listingOf);
    files = walked.files;
    truncated = walked.truncated;
  }
  const nodes: LibraryTreeNode[] = [];
  const dirs = new Map<string, LibraryTreeNode>();
  let totalFiles = 0;
  let count = 0;
  for (const f of files) {
    const parts = f.path.split("/");
    const missing = parts.slice(0, -1).filter((_, i) => !dirs.has(parts.slice(0, i + 1).join("/"))).length;
    if (count + missing + 1 > CAP) { truncated = true; break; }
    let siblings = nodes;
    for (let i = 0; i < parts.length - 1; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      let dir = dirs.get(prefix);
      if (!dir) {
        dir = { name: parts[i]!, path: prefix, type: "dir", fileCount: 0, children: [] };
        dirs.set(prefix, dir);
        siblings.push(dir);
        count++;
      }
      dir.fileCount!++;
      siblings = dir.children!;
    }
    siblings.push({ name: parts.at(-1)!, path: f.path, type: "file", size: f.size, mtime: f.mtime });
    count++;
    totalFiles++;
  }
  const sort = (list: LibraryTreeNode[]): void => {
    list.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    for (const node of list) if (node.children) sort(node.children);
  };
  sort(nodes);
  return { nodes, totalFiles, truncated: truncated || listingTruncated };
}

/** 慢路：路径上有链接 ⇒ 真实路径必须落在根内、跟随后是普通文件（与从前逐个 realpath + stat 同判）。 */
async function viaRealpath(fs: UnitFs, realRoot: string, rel: string): Promise<{ size: number; mtime: number } | null> {
  const real = await fs.realpath(join(realRoot, rel)).catch(() => "");
  if (!real || !isInsideRoot(realRoot, real)) return null;
  const st = await fs.stat(real).catch(() => null);
  return st?.isFile() ? { size: st.size, mtime: st.mtimeMs } : null;
}

/**
 * git 清单里的路径 → 真实存在、落在根内的普通文件（保序）。按批：先把这一批用到的每一层目录的清单并发取齐，再逐条判。
 * 一条路径最多占 1 + 缺的目录层数个节点，所以「累计节点」只可能多估 —— 批次在估计到 CAP 时停，建树那一步再精确截断。
 */
async function gitFiles(fs: UnitFs, realRoot: string, paths: readonly string[], listingOf: (relDir: string) => Promise<Listing>): Promise<Array<{ path: string; size: number; mtime: number }>> {
  const out: Array<{ path: string; size: number; mtime: number }> = [];
  // 收到 CAP + 1 条就够：多出的那一条让建树那一步看得见「还有」、如实标 truncated
  for (let at = 0; at < paths.length && out.length <= CAP; at += GIT_BATCH) {
    const batch = paths.slice(at, at + GIT_BATCH);
    const needed = new Set<string>();
    for (const path of batch) {
      const parts = path.split("/");
      for (let i = 0; i < parts.length; i++) needed.add(parts.slice(0, i).join("/"));
    }
    await Promise.all([...needed].map((d) => listingOf(d)));
    for (const path of batch) {
      const parts = path.split("/");
      let linked = false;
      let entry: UnitDirentStat | undefined;
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const listing = await listingOf(parts.slice(0, i).join("/"));
        entry = listing?.get(parts[i]!);
        if (!entry) {
          ok = false;
          break;
        }
        if (entry.isSymbolicLink()) {
          linked = true;
          break;
        }
        if (i < parts.length - 1 && !entry.isDirectory()) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      if (linked) {
        const hit = await viaRealpath(fs, realRoot, path);
        if (hit) out.push({ path, ...hit });
        continue;
      }
      if (entry?.isFile()) out.push({ path, size: entry.stat.size, mtime: entry.stat.mtimeMs });
    }
  }
  return out;
}

/**
 * 不是 git 仓库：深度优先走目录（名字序），跳 OMIT、访问数过 CAP 截断。真目录往下走（本层的子目录清单先有界并发地发出去，消费仍按序）；
 * 普通文件收下；链接走慢路（真实路径在根内且是文件才收 —— 目录链接一律不跟，含环）。
 */
async function walkFiles(fs: UnitFs, realRoot: string, listingOf: (relDir: string) => Promise<Listing>): Promise<{ files: Array<{ path: string; size: number; mtime: number }>; truncated: boolean }> {
  const files: Array<{ path: string; size: number; mtime: number }> = [];
  let visited = 0;
  let truncated = false;
  const walk = async (relDir: string): Promise<void> => {
    const listing = await listingOf(relDir);
    if (!listing) return;
    const entries = [...listing.values()].filter((e) => !OMIT.has(e.name) && !SECRET_NAME_RE.test(e.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) if (e.isDirectory()) void listingOf(relDir ? `${relDir}/${e.name}` : e.name);
    for (const e of entries) {
      if (++visited > CAP) {
        truncated = true;
        return;
      }
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(rel);
      else if (e.isFile()) files.push({ path: rel, size: e.stat.size, mtime: e.stat.mtimeMs });
      else if (e.isSymbolicLink()) {
        const hit = await viaRealpath(fs, realRoot, rel);
        if (hit) files.push({ path: rel, ...hit });
      }
      if (truncated) return;
    }
  };
  await walk("");
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, truncated };
}
