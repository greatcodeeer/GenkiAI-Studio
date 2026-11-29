/**
 * T157 (6b) · 文件读出口的 **realpath root 包含校验**，只此一份。
 *
 * Studio 进程（租户机上是 genkiai-svc）对平台源码/dist 有读权限，而它接受 AI 可控路径的每一个
 * 读出口（/file、/attachment、/doc、genkiai-attach、项目文档注入、静态托管）都必须证明：
 * 解析后的真实路径落在该出口的 root（项目根 / uploads 分区 / web dist）**之内**。
 * 判据用 `relative()`（不是 `startsWith(root + "/")`：前缀串比较在 root 本身是 `/`、
 * 大小写不敏感文件系统、以及 `root` 是另一个 `rootX` 的前缀时都会判错）。
 * 三式逃逸（`../`、绝对路径、指向 root 外的 symlink）都在这里被拒；调用方只拿到真实路径。
 *
 * 拆分 2-4（威胁模型 S1）：`resolveInsideRoot` **不收绝对路径**。从前那个「放行绝对路径」的选项会先按那条绝对路径**自己所在的树**
 * realpath / lstat 一趟 —— root 外的路径也碰到了盘（拆机之后就是控制机的盘），最后才被 realpath 那道断掉。出口的请求方一律给相对路径：
 * /file 的两类调用方（Code 浏览、历史 AI 文件卡）从 c3d800c6 起存的、传的都是 `relative(rootReal, real)`（2-5 review 按 git 历史核过）；
 * 旧附件记录的绝对路径由 attachments.ts 认成 id，不到这里。
 *
 * 拆分 1-6 / 1-7：本模块不 import node:fs —— 每一步 realpath / lstat / stat 都经文件缝（缺省 `unitFsFor(root)`），租户树在工作机上也照样判。
 * Studio **自己的** root（web dist）由调用方显式给 `platformFs`（tenant-fs-static ⑤ 登记表）：它不是任何租户树，经缝在远程形态下是 EXDEV。
 * 从前这里还有一个同步的 `projectEntryContained`（`ProjectRegistry.get()` 每次 lstatSync + realpathSync `<projectsRoot>/<id>`，直碰租户树）：
 * 已删 —— 那一道改由项目对账经接入端列 projects 根时按目录项类型认出链接（projects-reconcile.ts → ProjectRegistry 的 escaped 集），
 * 接入端那边对「根名 id 拼出的目录项是链接」一律 ELOOP（PROTOCOL §4.2）。
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { unitFsFor, type UnitFileIdent, type UnitFs } from "./units/fs.js";

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

/** `candidateReal` 是否在 `rootReal` 之内（两者都已 realpath；root 自身不算"之内"）。纯函数。 */
export function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}


export interface ContainedFile {
  real: string;
  size: number;
  /** root 的 realpath（R8-D1：控制面排除按「相对 root 的真实路径」判，`control-paths.ts`）。 */
  rootReal: string;
  /** 请求的写法在 `rootReal` 下的绝对路径（未解 symlink）。T299：读出口的密钥判据连请求的名字一起判（`readPathDenied`）。 */
  lexical: string;
  /** 批准时那份文件的身份（dev/ino，来自下面的 `stat`）。读出口把它交给 `readStream(real, ident)`：读的时候按 fd 核对，不是这一份就不送。 */
  ident: UnitFileIdent;
}

/**
 * 把一个**请求方给的**相对路径解析成 root 内的真实普通文件；任何逃逸 / 不存在 / 不是普通文件都抛
 * `PathEscapeError`（调用方一律回 404，不区分"不存在"与"逃逸"——别给探测者回声）。绝对路径一律拒（2-4，见文件头）。
 *
 * 2026-09-24 uid 隔离（决议 31 ②）：root 在单元树下（项目根）时每一步 realpath / lstat / stat 都经那个单元的助手
 *（平台进不去 0700 的项目目录）；uploads 分区（1-5 fix 起 `uploads/<分区>`，接入端以自己的身份）同样经缝。因此是 async。
 * `opts.fs`：碰 root 用谁的缝，缺省 `unitFsFor(root)`；只有 Studio 自己的 root（web dist）显式给 `platformFs`（见文件头）。
 */
export async function resolveInsideRoot(root: string, requested: string, opts: { fs?: UnitFs } = {}): Promise<ContainedFile> {
  // 不存在 / 权限不足这类 fs 错误也归一成 PathEscapeError：调用方只需 catch 一种，
  // 而"不存在"与"逃逸"对外必须是同一个 404 —— 分开就是给探测者回声
  const guard = async <T>(fn: () => Promise<T>, what: string): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw new PathEscapeError(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (isAbsolute(requested)) throw new PathEscapeError("absolute path refused");
  // 缝本身也会当场拒（root 落在单元根下却叫不出名字 EACCES、远程形态下 root 是控制面路径 EXDEV）：同样归一成一种错误
  const fs = await guard(async () => opts.fs ?? unitFsFor(root), "root unreachable");
  const rootReal = await guard(() => fs.realpath(root), "root unresolvable");
  const lexical = resolve(rootReal, requested);
  // 词法层先拒（`../` 明显出界），再 realpath 拒 symlink 逃逸 —— 两道都要：只做后一道时
  // 「root 外的路径恰好也存在」会被 realpath 正常解析出来
  if (!isInsideRoot(rootReal, lexical)) throw new PathEscapeError("path escapes root (lexical)");
  const real = await guard(() => fs.realpath(lexical), "realpath failed");
  if (!isInsideRoot(rootReal, real)) throw new PathEscapeError("path escapes root (realpath)");
  const st = await guard(() => fs.stat(real), "stat failed");
  if (!st.isFile()) throw new PathEscapeError("not a regular file");
  if (!(await stillResolvesToItself(fs, real))) throw new PathEscapeError("path changed during the check");
  // S1·TOCTOU：调用方随后按名字 `real` 读。读出口一律带 `ident`（`readStream(real, ident)`）：读时末段不跟链接打开、按 fd 核对 dev/ino，
  // 批准之后有人把 `real` 或它的某个目录分量换掉（换成 symlink 指到根外 / 密钥文件），读到的不是这一份 ⇒ ESTALE，一个字节都不送。
  // `stat` 本身按名字解析，所以 stat 之后再 realpath 一次：「realpath 之后、stat 之前」换进来的目录分量还在 ⇒ 当场拒。
  // 已知残余（低危）：攻击者要在 stat 前换进、第二次 realpath 前换回、读时 open 前再换进 —— 两次竞态都要赢。经接入端的读每一块都再
  // realpath 收在根内（unit-helper.mjs `containFollow`），所以只剩根内的密钥名；平台直碰（主项目，只有 admin 可见）连根外也算在内。
  // 生产（isolation-on）由单元 uid 隔离兜住，同机 isolation-off 本来就是单一互信域（docker/README.md）。
  // 彻底修要按 fd 做包含判据（openat2 RESOLVE_BENEATH，或 Linux 上 readlink /proc/self/fd/N），node 没有前者。
  return { real, size: st.size, rootReal, lexical, ident: { dev: st.dev, ino: st.ino } };
}

/**
 * stat 之后的复核（S1·TOCTOU，见上）：`real` 现在仍解析到它自己，这次 stat 的身份才算 `real` 的。库 / 域下载与 genkiai-attach 的拷贝
 * 各自批文件（不经 resolveInsideRoot），同样在 stat 之后调它。解析失败按「变了」算。
 */
export async function stillResolvesToItself(fs: UnitFs, real: string): Promise<boolean> {
  try {
    return (await fs.realpath(real)) === real;
  } catch {
    return false;
  }
}
