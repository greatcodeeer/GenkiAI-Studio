/**
 * 共享域目录（2026-09-17 Ethan 拍板直改）：`<sharedRoot>/<domainId>/` 的本体。
 *
 * 一个域一个目录，由成员项目共有：`KEYS.md`（共用凭据，与项目 KEYS.md 同一套约定）、
 * `CONTEXT.md`（共同上下文）、`LOG.md`（只追加的变更日志）+ 任意共有物。成员项目的三席
 * （引擎 / chat / cron）以 `--add-dir` **读写**挂载；管理面（Library → Shared / `/api/domains/*`）
 * 的文件操作全部从本模块走 —— 与 library/folder.ts 同一套逃逸防护（守卫按根参数化后直接复用），
 * 只把错误类换成 `DomainFolderError`（码同：bad_path / not_found / exists / bad_name，HTTP 层同款映射）。
 *
 * 修订号 `domainRevision()`：成员/开关/目录内容任一变化 bump —— 三席 fingerprint 与 staff 席指纹
 * 拿它当失效键（domains/seat.ts 把它拼进 fingerprint 尾巴）。
 *
 * 目录不是 git 远端仓：`ensureDomainDir` 尽力 `git init`（本地追踪、永不 push），失败只警告。
 * 退役不删盘（`retireDomainDir` 改名 `<id>.retired-<ts>`）—— 共用凭据误删不可逆。
 *
 * 拆分 1-7：本模块不再 import node:fs。域目录**本身**（sharedRoot 下的直属条目）的建 / 定模式 / 封存 / 在不在 / sharedRoot 顶层清单是平台的事
 *（决议 29：目录归 genkiai-svc 建）⇒ 经 `platformTopFs(cfg.sharedRoot)`（`top/shared`：只许直属条目，接入端以自己的身份碰）；域**里面**的
 * 一切 —— 种子文件、树 / 读 / 建 / 改名 / 删 / 上传 —— 经 `unitFsFor(root)`（`shared/<d>`：接入端按目录属组换成域用户 gk-d-<n>；刚建、根助手
 * 还没收编的域目录属组不在号段而属主是接入端自己 ⇒ 接入端以自己的身份服务，种子照「以属主身份写」落）。不能拿域用户身份去问域目录本身
 * 在不在：刚建的域在根助手对账之前还没有域用户（那会把「在」说成「不在」，建域后的复核就回滚了）。全部 async。
 */
import { randomBytes } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { instanceWorkloadCtx } from "../engine/exec.js";
import { gitExec } from "../git-exec.js";
import { LIBRARY_NAME_BAD_RE, LibraryFolderError, containedExistingWith, containedForCreateWith, libraryTreeWith, rootRealOfWith, type LibraryTree } from "../library/folder.js";
import { entryIsDirectoryStrict, isUnitFsAbsent, platformTopFs, unitFsFor, type UnitFileIdent, type UnitFs } from "../units/fs.js";
import { readPathDenied } from "../control-paths.js";
import { stillResolvesToItself } from "../fs-contain.js";
import { isolationOn } from "../units/registry.js";
import { createLogger } from "../log.js";
import type { DomainRecord } from "../db.js";
import type { StudioConfig } from "../config.js";

const log = createLogger("domains");

export class DomainFolderError extends Error {
  constructor(
    public code: "bad_path" | "not_found" | "exists" | "bad_name",
    message: string,
  ) {
    super(message);
    this.name = "DomainFolderError";
  }
}

/** 库守卫抛的 LibraryFolderError 在域这侧换皮：码不变，措辞把 library 换成 domain。 */
async function rethrowAsDomain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LibraryFolderError) throw new DomainFolderError(err.code, err.message.replace(/library/g, "domain"));
    throw err;
  }
}

let revision = 1;
type DomainRevisionListener = () => void;
const revisionListeners = new Set<DomainRevisionListener>();
/** 2026-09-24 uid 隔离 · 修订号变化的旁听者（studio.ts 挂域组对账 units.reconcileDomains）：同步跑、单个旁听者抛错只记日志，
 *  不影响 bump 本身与其它旁听者。返回退订函数。 */
export function onDomainRevision(listener: DomainRevisionListener): () => void {
  revisionListeners.add(listener);
  return () => revisionListeners.delete(listener);
}
/** 成员 / 开关 / 目录内容变化之后 bump：三席 fingerprint 与 staff 指纹的失效键。 */
export function bumpDomainRevision(): void {
  revision += 1;
  for (const listener of revisionListeners) {
    try {
      listener();
    } catch (err) {
      log.warn("domain revision listener failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }
}
export function domainRevision(): number {
  return revision;
}

// ── id ────────────────────────────────────────────────────────────────────────────

/** 域 id 形状：小写 `[a-z0-9-]`，2..40 字符，首尾不得是 `-`。 */
export const DOMAIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const DOMAIN_ID_MIN = 2;
export const DOMAIN_ID_MAX = 40;
export const DOMAIN_NAME_MAX = 60;

export function isValidDomainId(id: string): boolean {
  return id.length >= DOMAIN_ID_MIN && id.length <= DOMAIN_ID_MAX && DOMAIN_ID_RE.test(id);
}

/** 名字 → id：小写、非 `[a-z0-9]` 折成 `-`、去首尾 `-`、截 40；折完不足 2 字符（含纯非 ASCII 名）
 *  ⇒ 回落 `d-<8 hex>`（不做音译）。唯一性由调用方查库保证。 */
export function slugifyDomainName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, DOMAIN_ID_MAX)
    .replace(/-+$/g, "");
  if (isValidDomainId(slug)) return slug;
  return `d-${randomBytes(4).toString("hex")}`;
}

// ── 目录 ─────────────────────────────────────────────────────────────────────────

/** 域目录绝对路径。id 不合形状当场拒（它可能来自 URL）。 */
export function domainDir(cfg: Pick<StudioConfig, "sharedRoot">, id: string): string {
  if (!isValidDomainId(id)) throw new DomainFolderError("bad_path", "invalid domain id");
  return resolve(cfg.sharedRoot, id);
}

const SHARED_ROOT_README = `# Shared Domains

This folder holds the shared domains of this Studio instance. Each sub-directory is one domain:
a set of files jointly owned by several projects (the domain's *members*).

- \`<domain>/KEYS.md\` — credentials shared by the member projects (git-ignored, never pushed).
- \`<domain>/CONTEXT.md\` — what the members jointly rely on (conventions, endpoints, decisions).
- \`<domain>/LOG.md\` — append-only change log: one line per change other members depend on.

Every member project's AI seats mount the domain directory read/write. Manage membership from
Studio → Library → Shared (owner only). Retired domains are kept as \`<domain>.retired-<timestamp>\`.
`;

/** 启动时保证共享根存在并内置自述 README。失败只警告 —— 与 ensureLibraryRoot 同纪律。根本身归平台 ⇒ `unitFsFor(root)`（= `top/shared`，
 *  README 是根下的直属条目；根不在时接入端自己建）。 */
export async function ensureSharedRoot(root: string): Promise<void> {
  try {
    const fs = unitFsFor(root);
    await fs.mkdir(root, { recursive: true });
    const readme = join(root, "README.md");
    if (!(await fs.exists(readme))) await fs.writeFile(readme, SHARED_ROOT_README);
  } catch (err) {
    log.warn("shared root init failed", { root, err: String(err) });
  }
}

/** sharedRoot 顶层（域目录本身的建 / 定模式 / 封存 / 在不在）用的缝：`top/shared`，只许直属条目（见文件头）。 */
function sharedTopFs(cfg: Pick<StudioConfig, "sharedRoot">): UnitFs {
  return platformTopFs(cfg.sharedRoot);
}

export function domainKeysSeed(name: string): string {
  return `# KEYS.md - Shared Sensitive Data (domain "${name}")\n\n> Credentials shared by the projects in this domain. One \`## <service>\` section per credential; note which project created it and when. Never commit or paste values into tracked files or chat.\n\n(none)\n`;
}
export function domainContextSeed(name: string): string {
  return `# ${name} — shared context\n\nWhat the member projects jointly rely on. Keep it short and current.\n\n## Members\n\n## Conventions\n\n## Endpoints & hosts\n\n## Decisions\n`;
}
export function domainLogSeed(name: string): string {
  return `# ${name} — change log (append-only)\n\nFormat: \`YYYY-MM-DD · <project> · <what changed that other members depend on>\`\n\n`;
}

export interface EnsureDomainDirResult {
  dir: string;
  /** mkdir + .gitignore + 三份种子全部就位才 true；git init 是尽力项，不计入。false ⇒ 调用方回滚（见下）。 */
  complete: boolean;
}

/** 建域 / 幂等补齐：mkdir + 尽力 git init + 缺什么补什么（.gitignore 含 KEYS.md、KEYS/CONTEXT/LOG 三份种子）。
 *  返回 { dir, complete }。失败只 warn、不抛 —— 但**没有自愈**：席位侧（domains/seat.ts）只按 `domainDirExists` 过滤挂载，
 *  不会在 spawn 前补目录。所以每条建域 / 入域路径（POST /api/domains、link-create、create-with-domain）调用
 *  之后必须按 `complete`（而不只是目录在不在 —— mkdir 成功、种子写失败的半截域也算失败，codex review #3）复核：
 *  false ⇒ 回滚库行（新域 deleteDomain / 入域 removeDomainProject）并回 `ok:false, code:"dir_failed"`
 *  （2026-09-17 review #5；回滚在 http.ts / studio.ts 实现）。 */
export async function ensureDomainDir(cfg: Pick<StudioConfig, "sharedRoot">, domain: Pick<DomainRecord, "id" | "name">): Promise<EnsureDomainDirResult> {
  const dir = domainDir(cfg, domain.id);
  const top = sharedTopFs(cfg);
  let complete = false;
  try {
    // W7（决议 41 ③）· 隔离开着时显式定模式（平台进程 umask 077 不可依赖）：自己刚建出来的目录 770、种子 660。组 + setgid
    // 由根助手 `domain create` 在下一次域对账时补（整树 svc:gk-d-<n>、目录 2770）—— Studio 是属主却不在域组里，自己 chmod
    // 带不上 setgid；也**不能碰助手已经定好的目录**：属主不在组里的 chmod 会把 setgid 剥掉，之后域用户新建的文件落回各自
    // 私有组、成员互相读不到。所以目录只在自己新建的那一次定，种子写完就定（写在 2770 目录里的文件继承域组，660 正好）。
    // 「在不在」用 exists().catch(false)：与从前 existsSync 同语义（读不了 ⇒ 当不在 ⇒ 补写；写失败由下面的 complete 兜）。
    // 唯一的例外是 `.git`（R6-C3，见下）：git 在文件缝外跑、会跟随软链，只有 ENOENT / ENOTDIR 才算不在，别改回宽松判断。
    // 目录项本身经 top/shared；目录**里面**（.git / .gitignore / 三份种子 / 复核）经 shared/<d>（1-5 fix：top 只许直属条目）
    const fresh = !(await top.exists(dir).catch(() => false));
    await top.mkdir(dir, { recursive: true });
    const explicitModes = isolationOn();
    if (fresh && explicitModes) await top.chmod(dir, 0o770);
    const fs = unitFsFor(dir);
    const present = (p: string): Promise<boolean> => fs.exists(p).catch(() => false);
    const seed = async (p: string, text: string): Promise<void> => {
      await fs.writeFile(p, text);
      if (explicitModes) await fs.chmod(p, 0o660);
    };
    // R6-C3 · `.git` 只在**确证不存在**（ENOENT / ENOTDIR，`isUnitFsAbsent`）时才 git init。
    // 从前 `exists().catch(false)` 把包含性拒绝（EACCES：`.git` 软链逃出域根）也当成「不存在」，
    // 于是平台身份在租户可写目录里跑 git，git 跟随软链把仓库骨架写进链接目标（决议 33「fault != absent」）。
    // 用 lstat 严格探一次：软链 / 任何非 ENOENT 错误一律当成「有东西占着、别碰」，跳过 init 只记一笔。
    let gitInitOk = false;
    try {
      const st = await fs.lstat(join(dir, ".git"));
      if (st.isSymbolicLink()) log.warn("domain .git is a symlink — skipping git init", { dir });
    } catch (err) {
      if (isUnitFsAbsent(err)) gitInitOk = true;
      else log.warn("domain .git probe failed (not treated as absent) — skipping git init", { dir, err: String(err) });
    }
    if (gitInitOk) {
      try {
        // 走执行缝；域不属于任何 project —— 目录归 genkiai-svc（决议 29），这是平台自己的实例级负载：隔离开着时直跑不 sudo（决议 21），
        // 关着时与今天一样（席位身份）。`projectId: null` 在隔离开着的租户机上会抛（决议 28）。1-2 起经接入端、异步；3-6 起只经唯一的 git 执行口
        //（`-C` 在那里换成工作机上的域目录）。
        await gitExec(instanceWorkloadCtx("domain-init"), dir, ["init"]);
      } catch (err) {
        log.warn("domain git init failed", { dir, err: String(err) });
      }
    }
    const gitignore = join(dir, ".gitignore");
    if (!(await present(gitignore))) await seed(gitignore, "# Shared sensitive data\nKEYS.md\n");
    const seeds: Array<[string, string]> = [
      ["KEYS.md", domainKeysSeed(domain.name)],
      ["CONTEXT.md", domainContextSeed(domain.name)],
      ["LOG.md", domainLogSeed(domain.name)],
    ];
    for (const [file, text] of seeds) {
      const p = join(dir, file);
      if (!(await present(p))) await seed(p, text);
    }
    // codex review #3：「在」不等于「是文件」—— 被同名目录占位的种子（EISDIR 那类半截域）也算没写全
    const isFile = (p: string): Promise<boolean> => fs.stat(p).then((st) => st.isFile(), () => false);
    complete = (await isFile(gitignore)) && (await Promise.all(seeds.map(([file]) => isFile(join(dir, file))))).every(Boolean);
  } catch (err) {
    log.warn("domain dir init failed", { dir, err: String(err) });
  }
  return { dir, complete };
}

/** 退役：改名 `<id>.retired-<Date.now()>`，绝不 rm（共用凭据误删不可逆）。返回新路径；目录不存在 ⇒ null。
 *  同父改名只要 sharedRoot 的写权 ⇒ 平台身份（`sharedTopFs`）。1-5 review minor 9：「在不在」按 UnitFs.exists 语义 —— 只有 ENOENT / ENOTDIR
 *  算不在，接入端不通等故障**照抛**（不把故障说成「没有目录」：调用方据此删库行 / 放行同名新域）。 */
export async function retireDomainDir(cfg: Pick<StudioConfig, "sharedRoot">, id: string): Promise<string | null> {
  const dir = domainDir(cfg, id);
  const fs = sharedTopFs(cfg);
  if (!(await fs.exists(dir))) return null;
  const parked = `${dir}.retired-${Date.now()}`;
  try {
    await fs.rename(dir, parked);
    return parked;
  } catch (err) {
    log.warn("domain dir retire failed", { dir, err: String(err) });
    return null;
  }
}

// ── 管理面文件操作（root = 域目录绝对路径；HTTP 层只做参数解析 + 可见性）────────────────

export type DomainTree = LibraryTree;

// 2026-09-24 uid 隔离（决议 31 ③⑤）：域目录 2770 归域用户 gk-d-<n>，平台进不去 ⇒ 域内的树 / 读 / 建 / 改名 / 删 / 上传
// 一律经 `unitFsFor(root)`（开关关着 = node:fs/promises 直碰，判据不变）。域目录**本身**的建 / 封存 / 存在性
// （ensureDomainDir / retireDomainDir / domainDirExists / listSharedRootDirs）仍是平台的：sharedRoot 归 genkiai-svc ⇒ 经
// `unitFsFor(sharedRoot)`（拆分 1-7）。

export function domainTree(root: string): Promise<DomainTree> {
  return libraryTreeWith(unitFsFor(root), root);
}

/** 下载/读取：返回域内真实文件路径、批准时的文件身份与读它的 fs（HTTP 层 `fs.readStream(real, ident)`，S1·TOCTOU 见 fs-contain.ts）。 */
export async function resolveDomainFile(root: string, rel: string): Promise<{ real: string; size: number; ident: UnitFileIdent; fs: UnitFs }> {
  const fs = unitFsFor(root);
  const { rootReal, lexical, real, st } = await rethrowAsDomain(() => containedExistingWith(fs, root, rel));
  if (!st.isFile()) throw new DomainFolderError("bad_path", "not a regular file");
  // S1·TOCTOU：stat 之后 real 仍解析到它自己，这次 stat 的身份才算数（fs-contain.ts stillResolvesToItself）
  if (!(await stillResolvesToItself(fs, real))) throw new DomainFolderError("not_found", "path changed during the check");
  // T299 · 密钥文件（KEYS.md / .env* / 私钥 …）绝不经 Web 下发，连 owner 也不行 —— 与项目 /file 同一条判据（readPathDenied）。
  // 域 KEYS.md 是种进去的共享凭据：清单里照列（成员看得见它在），内容不从这个下载口出。请求名与真实路径都判（挡 symlink 伪装）。
  if (readPathDenied(root, rootReal, lexical, real)) throw new DomainFolderError("not_found", "control-plane path");
  return { real, size: st.size, ident: { dev: st.dev, ino: st.ino }, fs };
}

export async function domainMkdir(root: string, rel: string): Promise<void> {
  const fs = unitFsFor(root);
  const { abs } = await rethrowAsDomain(() => containedForCreateWith(fs, root, rel));
  await fs.mkdir(abs);
  bumpDomainRevision();
}

export async function domainRename(root: string, from: string, to: string): Promise<void> {
  const fs = unitFsFor(root);
  const src = await rethrowAsDomain(() => containedExistingWith(fs, root, from));
  const dst = await rethrowAsDomain(() => containedForCreateWith(fs, root, to));
  try {
    await fs.rename(src.lst.isSymbolicLink() ? src.lexical : src.real, dst.abs);
  } catch (err) {
    throw new DomainFolderError("bad_path", `rename failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  bumpDomainRevision();
}

export async function domainDelete(root: string, rel: string): Promise<void> {
  const fs = unitFsFor(root);
  const t = await rethrowAsDomain(() => containedExistingWith(fs, root, rel));
  // symlink 只删链接本身（realpath 已证明指向域内）；指向域外的在 containedExisting 就被拒了
  if (t.lst.isSymbolicLink()) await fs.rm(t.lexical);
  else await fs.rm(t.real, { recursive: true });
  bumpDomainRevision();
}

/** 上传句柄（library 同形）：HTTP 层经 `fs.writeStream(tmpPath)` 流式写，成功后 `commit()` 原子 rename 顶上目标；
 *  调用方 commit 后自己 bumpDomainRevision。 */
export interface DomainUploadHandle {
  tmpPath: string;
  /** 写 tmpPath / 收尾用的 fs（域用户身份；关着 = 平台直碰） */
  fs: UnitFs;
  commit(): Promise<{ path: string }>;
  abort(): Promise<void>;
}

/** 上传落点。与 libraryUploadTarget 同一套判据（同名只许普通文件顶普通文件；先落同目录临时文件），
 *  但**不**碰库根（library 那版每次上传会重播 ensureLibraryRoot 的 README 种子）。 */
export async function domainUploadTarget(root: string, dirRel: string, rawName: string): Promise<DomainUploadHandle> {
  const name = rawName.replace(/[/\\]/g, "_").trim().slice(0, 160);
  if (!name || name === "." || name === ".." || name.startsWith(".")) throw new DomainFolderError("bad_name", "invalid file name");
  if (LIBRARY_NAME_BAD_RE.test(name)) throw new DomainFolderError("bad_name", "file name must not contain control characters");
  const fs = unitFsFor(root);
  let base: string;
  if (dirRel.trim()) {
    const d = await rethrowAsDomain(() => containedExistingWith(fs, root, dirRel));
    if (!d.st.isDirectory()) throw new DomainFolderError("bad_path", "upload target is not a directory");
    base = d.real;
  } else {
    base = await rethrowAsDomain(() => rootRealOfWith(fs, root));
  }
  const target = join(base, name);
  const guardTarget = async (): Promise<void> => {
    let lst;
    try {
      lst = await fs.lstat(target);
    } catch {
      return; /* 不存在：正常新建 */
    }
    if (!lst.isFile() || lst.isSymbolicLink()) throw new DomainFolderError("bad_path", "target name is taken by a non-file entry");
  };
  await guardTarget();
  const tmpPath = join(base, `.upload-${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`);
  return {
    tmpPath,
    fs,
    async commit() {
      try {
        await guardTarget();
        await fs.rename(tmpPath, target);
      } catch (err) {
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        throw err;
      }
      return { path: target };
    },
    async abort() {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    },
  };
}

// ── 顶层清单（席位提示的 "Files:" / "top level:"）─────────────────────────────────

export interface DomainDirEntry {
  name: string;
  kind: "dir" | "file";
  size: number;
  mtime: number;
}

const LISTING_SKIP = new Set(["node_modules", ".git"]);

/** 目录顶层条目（跳过 dot 条目、node_modules、.git、symlink；按名排序）。读不了 ⇒ 空数组。
 *  2026-09-24 uid 隔离：`dir` 是域目录或兄弟项目根 ⇒ 经那个单元的助手读（`unitFsFor(dir)`）。 */
export async function listTopLevelEntries(dir: string): Promise<DomainDirEntry[]> {
  const fs = unitFsFor(dir);
  let names: string[];
  try {
    names = (await fs.readdir(dir)).map((e) => e.name);
  } catch {
    return [];
  }
  const out: DomainDirEntry[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith(".") || LISTING_SKIP.has(name)) continue;
    try {
      const lst = await fs.lstat(join(dir, name));
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) out.push({ name, kind: "dir", size: 0, mtime: lst.mtimeMs });
      else if (lst.isFile()) out.push({ name, kind: "file", size: lst.size, mtime: lst.mtimeMs });
    } catch {
      /* 竞态消失的条目不进清单 */
    }
  }
  return out;
}

/** 判据留给调用方：这里只是 basename 便利（改名封存目录的 `.retired-` 后缀在 sharedRoot 扫描时可辨）。 */
export function isRetiredDomainDirName(name: string): boolean {
  return /\.retired-\d+$/.test(basename(name));
}

/** sharedRoot 直属的**目录**条目（绝对路径 = `resolve(sharedRoot, name)`，与 domainDir 同构可直接比等；跳过 dot 条目
 *  与 symlink；按名排序）。一次 readdir 同时覆盖活域、`.retired-*` 封存目录与杂散目录 ——
 *  三席 deny（domains/seat.ts：非成员域整树 Read+Edit 拒）与 staff 席 invisible 集（staff/manager.ts domainRootsFor）
 *  都从这里取"不是我的"的全集，不再各自只看库里的活域（2026-09-17 review #3/#8/#30/#31）。
 *  5-2 · 只有根不在（ENOENT / ENOTDIR：没有可拒的）⇒ []；别的错误（接入端掉线 / 读不了）**照抛** —— 回 [] 就是把别的域的 deny 规则
 *  整段丢掉、席位照起（fail-open）；抛出去与同一段里的 `domainDirExists` 同一待遇：这一席起不来。 */
export async function listSharedRootDirs(cfg: Pick<StudioConfig, "sharedRoot">): Promise<string[]> {
  let entries;
  try {
    entries = await sharedTopFs(cfg).readdir(cfg.sharedRoot);
  } catch (err) {
    if (isUnitFsAbsent(err)) return [];
    throw err;
  }
  // 目录项类型取自 readdir 本身（lstat 语义：链接就是 link、不跟随）—— 与从前逐项 lstatSync 同判，少一趟往返
  return entries
    .filter((e) => !e.name.startsWith(".") && e.isDirectory() && !e.isSymbolicLink())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => resolve(cfg.sharedRoot, name));
}

/** 域目录是否真在盘上（`--add-dir` 只挂存在的目录：claude 对不存在的 --add-dir 直接拒起）。
 *  拆分 1-7：按父目录（sharedRoot）的身份 stat（`top/shared`）。1-5 review minor 9：只有 ENOENT / ENOTDIR 算不在，其它错误**照抛**
 *（`entryIsDirectoryStrict`）—— 接入端掉线时不许让新域认领一个盘上还在的旧目录（那里的 KEYS.md 会被新成员当成自己的），也不许把非成员域
 *  当成「不在」而漏掉它的 deny。 */
export function domainDirExists(dir: string): Promise<boolean> {
  return entryIsDirectoryStrict(dir);
}
