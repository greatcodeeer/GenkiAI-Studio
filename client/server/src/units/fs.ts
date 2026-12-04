/**
 * 平台碰租户树的**唯一入口**（2026-09-24 租户 uid 隔离 · 计划 §9.6 决议 23 / 31；studio split 1-5 起经接入端）。
 *
 * 隔离开着时 `projects/<id>` / `staff/<id>` 归各自单元 0700、`shared/<d>` 归域用户 2770，平台进程（genkiai-svc）进不去；拆机之后树更是在
 * 工作机上。平台仍要读 STATUS.md、列目录、写 AUDIT.md、跟 STEP.md 的变化、收附件、管库 —— 一律经接入端的 `fs.*` 通道（PROTOCOL §4.2）：
 * `unitFsFor(absPath)` 把绝对路径路由成**根名 + 相对路径**，交给 `AgentFs`（agent-client/fs.ts）翻成帧。以谁的身份碰（单元 / 域用户 /
 * 接入端自己）由接入端按根名的种类与根目录属主定；Studio 不知道 uid，也不再起 unit-helper。
 *
 * 路由（`routeUnitPath`，纯函数、与开关无关；一张表 `routeTable`，同一路径命中几行取**最深**的那行）：
 *   - 单元根：`<projectsRoot>/<id>/…` ⇒ `projects/<id>`，`<staffRoot>/<id>/…` ⇒ `staff/<id>`，`<sharedRoot>/<d>/…` ⇒ `shared/<d>`；
 *     `<unitsRoot>/<单元>/…` ⇒ `units/<单元>`；单元临时区 `/var/tmp/genkiai-units/<单元>/…` ⇒ `tmp/<单元>`；library 私有面
 *     `library-custom/{skills,mcp}/units/<单元>/…` ⇒ `lib-skills/<单元>` / `lib-mcp/<单元>`；
 *   - 平台自己的租户树（1-5 fix，接入端以自己的身份服务）：附件分区 `<uploadsDir>/<分区>/…` ⇒ `uploads/<分区>`；库根 ⇒ `library`；
 *     公共内置 skills 根 ⇒ `skills`；公共自定义根 / 搬家前的旧根 ⇒ `lib-public/<skills|mcp|legacy-skills|legacy-mcp>`；
 *   - projects / staff / shared / uploads 这四个根**本身**与根下 `.` 开头的条目（`.trash`）⇒ `top/<种类>`：只许直属条目（与 `.trash/<条目>`）的
 *     建 / 删 / 改名 / 列 / stat（`fsTopPathAllowed`，两端同一条判据）—— 目录项本身归根的属主，条目**里面**归各自单元；
 *   - 落在单元根下却叫不出名字（id 不合根名规则、名字即身份的根下不是单元名）⇒ **抛** EACCES（原则 8：切身份失败就直接失败）；
 *   - 其余（Studio 自己的数据目录、主项目、os.tmpdir()、名字即身份的根的根本身）⇒ 不属于任何租户树 ⇒ 本机形态 `platformFs`；远程形态 EXDEV
 *     （2-4，`controlPlaneFs`：控制面的盘不经缝暴露给远程工作机）。`platformFs` 自己再断言一次「这条路径不是租户树」（`assertPlatformPath`）：
 *     租户树误用它当场 EACCES，不静默直碰。
 * 登记表里没有的 id / 属主不在号段：接入端拒（EACCES），不退回平台身份。接入端没连上 ⇒ 当场 EUNREACHABLE，不排队；
 * 链路断了 ⇒ 在途请求 EUNREACHABLE；watch 等同一台机器的下一条链路、重建后补一个溢出标记（3-3，agent-client/fs.ts），真失败才走 onError。
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, watch as fsWatch, promises as fsp, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FS_ROOT_RE, isRemoteMachine, parseFsRoot, parseUnitName, UNIT_LOCAL_TMP_BASE, type FsRootKind, type HostRootName, type HostRoots } from "@genkiai-studio/shared/agent-protocol";
import { agentLinkFor, workMachineRemote } from "../agent-client/boot.js";
import { AgentFs, shapeDirent, shapeStat } from "../agent-client/fs.js";
import { MachinePathError, machinePath, type MachineRootsSource } from "../agent-client/machine-path.js";

import type { StudioConfig } from "../config.js";
import type { TenantCtx } from "../engine/tenant-env.js";
import { UnitFsError, isUnitFsAbsent } from "./fs-error.js";
import { seatUserFor } from "./identity.js";
import { isolationOn } from "./registry.js";

/**
 * 搜索 worker 的驱动在接入端包的零依赖助手里（`client/agent/bin/unit-helper.mjs` `searchInWorker`，MODULES §6 ③ 的例外）。**运行时按路径载入，
 * 不作为 import 编译**：发布产物里接入端只带包本身（bin / dist / 清单，没有 .d.mts、没有 src），租户机上 `tsc` 解析不到它的类型 ——
 * 2026-10-01 pluto02 自更新撞到（TS7016）。路径从本文件的位置推（src/units 与 dist/units 同深度）；签名在这里写一份，形状由 unit-fs 冒烟真跑。
 */
const UNIT_HELPER_URL = new URL("../../../agent/bin/unit-helper.mjs", import.meta.url);
type SearchInWorker = (rootReal: string, dir: string, req: UnitSearchOpts) => Promise<UnitSearchResult>;
type RemoveTree = (target: string, opts: { recursive?: boolean; force?: boolean }) => Promise<void>;

export { UnitFsError, isUnitFsAbsent } from "./fs-error.js";

// ─── 类型 ────────────────────────────────────────────────────────────────

export type UnitFileKind = "file" | "dir" | "link" | "other";

export interface UnitStat {
  kind: UnitFileKind;
  size: number;
  /** 文件身份（设备号 + inode）：`readRange(…, expect)` / `readStream(…, expect)` 用它校验 open 出来的是不是同一份文件。 */
  dev: number;
  ino: number;
  mode: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  /** 属主 uid：只有平台直碰（`platformFs`，Studio 自己的盘）给得出；经接入端的 stat 不带（Studio 不认工作机上的 uid）。
   *  seat-files.ts 据此核「这个目录是我建的、不是别人抢先放的」。 */
  uid?: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface UnitDirent {
  name: string;
  kind: UnitFileKind;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** `readdirStat` 的一项：目录项 + 它的 lstat（不跟随链接，`kind` 与 `stat.kind` 同判）。 */
export interface UnitDirentStat extends UnitDirent {
  stat: UnitStat;
}

/** `readdirStat` 的结果：条目（lstat 失败的竞态项不在其中）+ 是否被单帧上限截断（FS_READDIR_STAT_MAX）。 */
export interface UnitDirStat {
  entries: UnitDirentStat[];
  truncated: boolean;
}

export interface UnitWatcher {
  close(): void;
}

export type UnitHash =
  | { path: string; kind: "file" | "link"; execBits: number; link: string | null; sha256: string }
  | { path: string; kind: "other" }
  | { path: string; error: string; message: string };

/** 一份具体文件的身份（来自某次 `stat`）；`readRange` / `readStream` 带上它 ⇒ open 后按 fd 的 dev/ino 校验，不是同一份就 ESTALE。 */
export interface UnitFileIdent {
  dev: number;
  ino: number;
}
/** 决议 39 · 项目内搜索（Assistant 只读工具 staff_search）的入参 —— 与助手 `search` op 同形。 */
export interface UnitSearchOpts {
  query: string;
  /** true = `query` 是正则源；false（缺省）= 字面量。 */
  regex?: boolean;
  caseSensitive?: boolean;
  /** 只留相对 `dir` 的路径匹配它的文件（正则源；glob 由调用方转好）。 */
  includeRe?: string;
  /** 段名（文件 / 目录）命中即跳过（正则源，大小写不敏感）—— 调用方传敏感文件规则。 */
  excludeRe?: string;
  /** **根相对**路径（相对项目根的 posix 路径）命中即跳过 —— 文件不读 / 不计数 / 不占 maxMatches，目录不下降（控制面 deny 用，见 control-paths `staffSearchDenyRelRe`）。 */
  denyRelRe?: string;
  maxMatches?: number;
  maxFileBytes?: number;
  timeMs?: number;
}
export interface UnitSearchMatch {
  /** 相对搜索目录 `dir` 的路径。 */
  path: string;
  line: number;
  text: string;
}
export interface UnitSearchResult {
  matches: UnitSearchMatch[];
  filesScanned: number;
  filesSkipped: number;
  truncated: "matches" | "time" | null;
}

/** 写入选项：`exclusive` = 独占创建（落点已有任何条目、含悬空链接 ⇒ EEXIST；从前 `createWriteStream(…, { flags: "wx" })` 的语义）。 */
export interface UnitWriteOpts {
  mode?: number;
  exclusive?: boolean;
}

export interface UnitFs {
  /** 经谁碰：null = 平台直碰（或按路径分派的 `treeFsFor`）；`agent:<根名>` = 经接入端（以谁的身份由接入端按根定）。 */
  readonly user: string | null;
  stat(p: string): Promise<UnitStat>;
  lstat(p: string): Promise<UnitStat>;
  readdir(p: string): Promise<UnitDirent[]>;
  /** 一层目录连同每项的 lstat（1-5 fix：树遍历一帧一层，不再逐文件一问一答）。 */
  readdirStat(p: string): Promise<UnitDirStat>;
  readlink(p: string): Promise<string>;
  realpath(p: string): Promise<string>;
  readFile(p: string): Promise<Buffer>;
  readFile(p: string, encoding: BufferEncoding): Promise<string>;
  /** 决议 39：只读 `[offset, offset + length)` 这一段（读工具的分页；助手单次上限 8 MiB，这里的 `length` 应远小于它）。
   *  返回实际读到的字节与文件总长；`offset` 越界 ⇒ 空 Buffer。
   *  `expect` = 调用方批过的那份文件的身份：open 后按 fd 的 dev/ino 校验、末段不跟链接（O_NOFOLLOW），不是同一份 ⇒ ESTALE / ELOOP。 */
  readRange(p: string, offset: number, length: number, expect?: UnitFileIdent): Promise<{ data: Buffer; size: number }>;
  writeFile(p: string, data: string | Uint8Array, opts?: UnitWriteOpts): Promise<void>;
  appendFile(p: string, data: string | Uint8Array, opts?: { mode?: number }): Promise<void>;
  mkdir(p: string, opts?: { recursive?: boolean; mode?: number }): Promise<void>;
  /** `prefix` 为绝对路径前缀（与 `fs.mkdtemp` 同语义），返回建好的目录（0700）。 */
  mkdtemp(prefix: string): Promise<string>;
  rm(p: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
  /** 决议 33：只有 ENOENT / ENOTDIR 算不存在（`isUnitFsAbsent`）；其它错误抛出——与 `existsSync`「任何错误都算不存在」**不同**，
   *  因为接入端不通 / 权限不对都不是"文件不在"（那会把故障持久化成错的阶段、跳过 Verify、重写 KEYS.md）。 */
  exists(p: string): Promise<boolean>;
  /** 批量指纹（verify-evidence）：按 lstat 分类、符号链接记 target、内容跟随链接读后 sha256。 */
  hash(paths: readonly string[]): Promise<UnitHash[]>;
  /** `expect` 与 `readRange` 同义：末段不跟链接打开、按 fd 核对是普通文件且 dev/ino 对得上，不是同一份 ⇒ 流以 ESTALE / ELOOP / EINVAL 出错，
   *  一个字节都不送。把文件内容交给 Web 的读出口都带它（fs-contain.ts `ContainedFile.ident`：批准与读之间不再按名重开另一份文件）。 */
  readStream(p: string, expect?: UnitFileIdent): Readable;
  writeStream(p: string, opts?: { append?: boolean; mode?: number; exclusive?: boolean }): Writable;
  /**
   * 目录级 `fs.watch`；助手退出 / 底层出错走 `onError`（调用方收掉这个 watch）。经接入端的：事件已按窗口合并，`event === FS_WATCH_OVERFLOW`
   *（filename 为 null）= 有变化没送到、按整目录重扫；链路断了不报错，下一条链路上重建后补一个溢出标记（3-3）。
   */
  watch(dir: string, cb: (event: string, filename: string | null) => void, onError?: (err: Error) => void): Promise<UnitWatcher>;
  /** 决议 39：在 `dir`（绝对路径）下按行搜索。规则（遍历 / 不跟随链接 / 跳二进制与超大文件 / 上限）只有 unit-helper 里那一份：
   *  单元路径在接入端的助手里跑，平台路径调同一份脚本导出的 searchInWorker（DirectFs.search）。 */
  search(dir: string, opts: UnitSearchOpts): Promise<UnitSearchResult>;
}

function kindOf(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): UnitFileKind {
  return st.isFile() ? "file" : st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "other";
}

function statOf(st: import("node:fs").Stats): UnitStat {
  return shapeStat({ kind: kindOf(st), size: st.size, dev: st.dev, ino: st.ino, mode: st.mode, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, birthtimeMs: st.birthtimeMs, uid: st.uid });
}

// ─── 有界并发 ──────────────────────────────────────────────────────────────

/** 独立的 fs 往返同时在飞的上限（1-5 fix · 性能）：链路上一帧一次往返，逐个 await 就是逐个等；并发太多又会把接入端的线程池挤满。 */
export const FS_PARALLEL = 32;

/** 按原序映射，最多 `limit` 个同时在飞（结果按入参顺序；任一抛错 ⇒ 整体 reject，与 Promise.all 同）。 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/**
 * 一只共享的闸：经它跑的任务最多 `limit` 个同时在飞，其余排队（先来先跑）。树遍历用它给「同层子目录的清单」做有界预取 —— 消费仍按
 * 深度优先的原序 await，每个任务只是一次独立的往返、彼此不等，所以排着的总会轮到（不会死锁）。
 */
export function fsLimiter(limit = FS_PARALLEL): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const release = (): void => {
    active -= 1;
    queue.shift()?.();
  };
  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolveTask, rejectTask) => {
      const start = (): void => {
        active += 1;
        task().then(resolveTask, rejectTask).finally(release);
      };
      if (active < limit) start();
      else queue.push(start);
    });
}

/** 失败即拒的同步入口包成一个立刻出错的流（readStream / writeStream 不抛、走 error 事件 —— 与 node 的流同一习惯）。 */
function failedReadable(err: unknown): Readable {
  const r = new Readable({ read() {} });
  process.nextTick(() => r.destroy(err as Error));
  return r;
}
/**
 * 平台直碰的「批过身份的打开」（`readStream(p, expect)`）：末段不跟链接（O_NOFOLLOW）、不阻塞（FIFO / 设备文件的 open 不占住线程池），
 * 按 fd 判普通文件与 dev/ino —— 与接入端 `read` op 带 expectDev/expectIno 时同一条判据（unit-helper.mjs `readChunk`）。不合 ⇒ 关掉 fd 再抛。
 */
async function openApproved(p: string, expect: UnitFileIdent): Promise<fsp.FileHandle> {
  const fh = await fsp.open(p, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new UnitFsError(`EINVAL: not a regular file, read '${p}'`, "EINVAL", p);
    if (st.dev !== expect.dev || st.ino !== expect.ino) throw new UnitFsError(`ESTALE: file identity changed since it was approved, read '${p}'`, "ESTALE", p);
    return fh;
  } catch (err) {
    await fh.close();
    throw err;
  }
}
function failedWritable(err: unknown): Writable {
  const w = new Writable({
    write(_c, _e, cb) {
      cb(err as Error);
    },
  });
  process.nextTick(() => w.destroy(err as Error));
  return w;
}

// ─── DirectFs：平台直碰（不属于任何租户树的路径；本机形态） ─────────────────────

/**
 * `platformFs` 的每条路径先过这一道：装了根（studio.ts 启动时）而这条路径落在任何租户树下（`routeUnitPath` 叫得出根名，或落在单元根下叫不出
 * 名字而抛 EACCES）⇒ EACCES。1-5 fix：从前没有路由的租户树会静默回落到平台直碰；现在每一种租户树都有根名，回落只剩 Studio 自己的数据，
 * 误把租户路径交给 platformFs 的调用方当场红，而不是在拆机之后读到控制机的盘（威胁模型 S1）。
 */
function assertPlatformPath(p: string): void {
  if (!roots || typeof p !== "string") return;
  const route = routeUnitPath(p, roots);
  if (route) throw new UnitFsError(`EACCES: ${resolve(p)} is a tenant tree (agent root ${route.root}); reach it through unitFsFor, not platformFs`, "EACCES", p);
}

class DirectFs implements UnitFs {
  readonly user = null;
  async stat(p: string): Promise<UnitStat> {
    assertPlatformPath(p);
    return statOf(await fsp.stat(p));
  }
  async lstat(p: string): Promise<UnitStat> {
    assertPlatformPath(p);
    return statOf(await fsp.lstat(p));
  }
  async readdir(p: string): Promise<UnitDirent[]> {
    assertPlatformPath(p);
    const entries = await fsp.readdir(p, { withFileTypes: true });
    return entries.map((d) => shapeDirent(d.name, kindOf(d)));
  }
  async readdirStat(p: string): Promise<UnitDirStat> {
    assertPlatformPath(p);
    const entries = await fsp.readdir(p, { withFileTypes: true });
    const rows = await mapLimit(entries, 64, async (d) => {
      try {
        const st = statOf(await fsp.lstat(join(p, d.name)));
        return { ...shapeDirent(d.name, st.kind), stat: st };
      } catch {
        return null; // 读目录与 lstat 之间没了：不进结果（与接入端同口径）
      }
    });
    return { entries: rows.filter((r): r is UnitDirentStat => r !== null), truncated: false };
  }
  async readlink(p: string): Promise<string> {
    assertPlatformPath(p);
    return fsp.readlink(p);
  }
  async realpath(p: string): Promise<string> {
    assertPlatformPath(p);
    return fsp.realpath(p);
  }
  readFile(p: string): Promise<Buffer>;
  readFile(p: string, encoding: BufferEncoding): Promise<string>;
  async readFile(p: string, encoding?: BufferEncoding): Promise<Buffer | string> {
    assertPlatformPath(p);
    return encoding ? fsp.readFile(p, encoding) : fsp.readFile(p);
  }
  async readRange(p: string, offset: number, length: number, expect?: UnitFileIdent): Promise<{ data: Buffer; size: number }> {
    assertPlatformPath(p);
    const fh = await fsp.open(p, expect ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW : "r");
    try {
      const st = await fh.stat();
      if (st.isDirectory()) {
        const e = new Error(`EISDIR: illegal operation on a directory, read '${p}'`) as NodeJS.ErrnoException;
        e.code = "EISDIR";
        throw e;
      }
      if (expect && (st.dev !== expect.dev || st.ino !== expect.ino)) {
        const e = new Error(`ESTALE: file identity changed since it was approved, read '${p}'`) as NodeJS.ErrnoException;
        e.code = "ESTALE";
        throw e;
      }
      const want = Math.max(0, Math.min(length, Math.max(0, st.size - offset)));
      if (want === 0) return { data: Buffer.alloc(0), size: st.size };
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, offset);
      return { data: buf.subarray(0, bytesRead), size: st.size };
    } finally {
      await fh.close();
    }
  }
  /**
   * 决议 39 · 平台自己的路径（本机形态下单元根之外的树，主项目即是）也要能搜：调 unit-helper.mjs 导出的 `searchInWorker`（发布树带 client/agent/bin，0-5）——
   * worker 线程里的遍历 / 不跟链接 / 跳 .git 与 node_modules / 二进制与超大 / 上限 / 到点 terminate 只有助手里那一份，这里不另写（MODULES §6 ③ 的例外：
   * 只引这个零依赖的助手）。不起进程、不切身份（与 DirectFs 其余原语同一身份）。远程形态走不到这里：控制面路径在缝上就 EXDEV（controlPlaneFs）。
   */
  async search(dir: string, opts: UnitSearchOpts): Promise<UnitSearchResult> {
    assertPlatformPath(dir);
    const real = await fsp.realpath(dir);
    const { searchInWorker } = (await import(UNIT_HELPER_URL.href)) as { searchInWorker: SearchInWorker };
    return searchInWorker(real, real, { ...opts }).catch((err: { code?: string; message?: string }) => {
      throw searchError(err.code, err.message, dir);
    });
  }
  async writeFile(p: string, data: string | Uint8Array, opts?: UnitWriteOpts): Promise<void> {
    assertPlatformPath(p);
    await fsp.writeFile(p, data, { ...(opts?.mode !== undefined ? { mode: opts.mode } : {}), ...(opts?.exclusive ? { flag: "wx" } : {}) });
  }
  async appendFile(p: string, data: string | Uint8Array, opts?: { mode?: number }): Promise<void> {
    assertPlatformPath(p);
    await fsp.appendFile(p, data, opts?.mode !== undefined ? { mode: opts.mode } : undefined);
  }
  async mkdir(p: string, opts?: { recursive?: boolean; mode?: number }): Promise<void> {
    assertPlatformPath(p);
    await fsp.mkdir(p, { recursive: !!opts?.recursive, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
  }
  async mkdtemp(prefix: string): Promise<string> {
    assertPlatformPath(prefix);
    return fsp.mkdtemp(prefix);
  }
  /** 递归强删走 unit-helper.mjs 导出的 `removeTree`（T276：只读树第一轮 EACCES / EPERM ⇒ 补回属主目录的写位再删一次；规则只有助手里那一份，
   *  经接入端的 `rm` 跑的也是它）。其余形态一次 `fs.rm` 就是结果，不为它载入助手。 */
  async rm(p: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> {
    assertPlatformPath(p);
    if (!opts?.recursive || !opts.force) return fsp.rm(p, { recursive: !!opts?.recursive, force: !!opts?.force });
    const { removeTree } = (await import(UNIT_HELPER_URL.href)) as { removeTree: RemoveTree };
    await removeTree(p, { recursive: true, force: true });
  }
  async rename(from: string, to: string): Promise<void> {
    assertPlatformPath(from);
    assertPlatformPath(to);
    await fsp.rename(from, to);
  }
  async chmod(p: string, mode: number): Promise<void> {
    assertPlatformPath(p);
    await fsp.chmod(p, mode);
  }
  async exists(p: string): Promise<boolean> {
    assertPlatformPath(p);
    try {
      await fsp.stat(p);
      return true;
    } catch (err) {
      if (isUnitFsAbsent(err)) return false;
      throw err;
    }
  }
  async hash(paths: readonly string[]): Promise<UnitHash[]> {
    const out: UnitHash[] = [];
    for (const p of paths) {
      try {
        assertPlatformPath(p);
        const lst = await fsp.lstat(p);
        if (!lst.isFile() && !lst.isSymbolicLink()) {
          out.push({ path: p, kind: "other" });
          continue;
        }
        const link = lst.isSymbolicLink() ? await fsp.readlink(p) : null;
        const body = await fsp.readFile(p);
        out.push({ path: p, kind: lst.isSymbolicLink() ? "link" : "file", execBits: lst.mode & 0o111, link, sha256: createHash("sha256").update(body).digest("hex") });
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        out.push({ path: p, error: e?.code ?? "EIO", message: e?.message ?? String(err) });
      }
    }
    return out;
  }
  readStream(p: string, expect?: UnitFileIdent): Readable {
    try {
      assertPlatformPath(p);
    } catch (err) {
      return failedReadable(err);
    }
    if (!expect) return createReadStream(p);
    // 先按 fd 核对是批过的那一份，再从**同一个 fd** 流出：核对与读之间不再按名字重开
    const out = new PassThrough();
    // 出错时 pipeline 已用同一个错误销毁 out（消费方在 out 上收）；out 在接上之前就被销毁（消费方先走了）⇒ pipeline 拒、源流没人关 ⇒ 这里关
    openApproved(p, expect)
      .then(
        (fh) => {
          const src = fh.createReadStream();
          pipeline(src, out).catch(() => src.destroy());
        },
        (err: Error) => out.destroy(err),
      )
      .catch((err: Error) => out.destroy(err));
    return out;
  }
  writeStream(p: string, opts?: { append?: boolean; mode?: number; exclusive?: boolean }): Writable {
    try {
      assertPlatformPath(p);
    } catch (err) {
      return failedWritable(err);
    }
    return createWriteStream(p, { flags: opts?.exclusive ? "wx" : opts?.append ? "a" : "w", ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
  }
  async watch(dir: string, cb: (event: string, filename: string | null) => void, onError?: (err: Error) => void): Promise<UnitWatcher> {
    assertPlatformPath(dir);
    const w = fsWatch(dir, (event, filename) => cb(String(event), filename == null ? null : String(filename)));
    w.on("error", (err) => onError?.(err));
    return { close: () => w.close() };
  }
}

/** Studio 自己的数据（数据目录里的声纹 / 口述临时文件、发布树、os.tmpdir()）。租户树一律经 `unitFsFor` —— 交给它就 EACCES（见 assertPlatformPath）。 */
export const platformFs: UnitFs = new DirectFs();

// ─── 平台路径的搜索 ────────────────────────────────────────────────────────

/** worker 的失败 → 与 node 同形的错误（`code` 原样：EINVAL 坏正则 / ENOTDIR 不是目录 …）。 */
function searchError(code: string | undefined, message: string | undefined, dir: string): UnitFsError {
  const c = code || "EIO";
  const m = message ?? "search failed";
  return new UnitFsError(`${m.startsWith(`${c}:`) ? m : `${c}: ${m}`}, '${dir}'`, c, dir);
}

// ─── 路由：绝对路径 → 根名 + 相对路径 ──────────────────────────────────────

export interface UnitFsRoots {
  projectsRoot: string;
  staffRoot: string;
  sharedRoot: string;
  /** `<tenantRoot>/units`（单元 CLI 家目录，决议 22）；母舰 / 开发态没有 ⇒ null。 */
  unitsRoot: string | null;
  /** W7（决议 41 ②）· library 私有面的父目录（下一级 = 单元名，各 0700 归单元）：`library-custom/skills/units` ⇒ 根名 `lib-skills/<单元>`，
   *  `library-custom/mcp/units` ⇒ `lib-mcp/<单元>`。母舰 / 开发态没有租户根 ⇒ null。 */
  privateSkillsUnitsRoot?: string | null;
  privateMcpUnitsRoot?: string | null;
  /** 单元本地临时区根（下一级 = 单元名，根名 `tmp/<单元>`）：缺省 `UNIT_LOCAL_TMP_BASE`；只给冒烟换到临时目录（接入端那边是 GENKIAI_AGENT_TMP_ROOT）。 */
  tmpRoot?: string;
  // ── 1-5 fix · 平台自己的租户树（接入端以自己的身份服务）；缺 = 不路由（存量夹具 / 冒烟）──
  /** `cfg.uploadsDir`：附件分区的根（下一级 = 分区，根名 `uploads/<分区>`；根本身 `top/uploads`）。 */
  uploadsRoot?: string | null;
  /** `cfg.libraryRoot`：公司知识库根（单例根 `library`）。 */
  libraryRoot?: string | null;
  /** `cfg.skillsRoot`：公共内置 skills 根（单例根 `skills`）。 */
  skillsRoot?: string | null;
  /** library 公共自定义根与搬家前的旧根（`libraryCustomRoots`）：`lib-public/skills|mcp|legacy-skills|legacy-mcp`。 */
  customSkillsRoot?: string | null;
  customMcpRoot?: string | null;
  legacySkillsRoot?: string | null;
  legacyMcpRoot?: string | null;
}

export interface UnitFsRoute {
  /** 线上的根名（`projects/<id>` / `library` …，PROTOCOL §4.2）。 */
  root: string;
  /** 这个根在 Studio 视角下的绝对目录：AgentFs 按它把调用方的绝对路径换成相对路径、把 realpath 接回来。 */
  base: string;
  /** 相对根的路径（posix 分隔；根本身 = "."）。 */
  rel: string;
}

let roots: UnitFsRoots | null = null;
/** 每个根名一个 AgentFs：链路每次现取（`agentLinkFor`），接入端重连后缓存着的这个照用、不必重建。换根时清空。 */
const agentFsByRoot = new Map<string, AgentFs>();

/** studio.ts 启动时装；冒烟可传 null 复位。没装 ⇒ 一律平台直碰（进程内工具 / 冒烟的缺省）。 */
export function configureUnitFs(next: UnitFsRoots | null): void {
  roots = next;
  agentFsByRoot.clear();
}

/**
 * 路由表的一行。`children` = 下一级是 id 的父根（`named` = 名字即身份：不是单元名就抛；`top` = 根本身与根下 `.` 开头的条目叫 `top/<种类>`）；
 * `whole` = 整个目录就是一个根（名字固定）。
 */
type RouteRow = { dir: string; kind: FsRootKind; named: boolean; top: string | null; whole: null } | { dir: string; whole: string };
type RouteSpec = { kind: FsRootKind; named: boolean; top: string | null } | { whole: string };

/**
 * **根的唯一一张表**（1-8 review nit：从前 routeTable / agentRootsOf / studioHostRoots 各列一遍）：每一种根（键 = `hello.host.roots` 的名字，
 * `Record` ⇒ 少一种编译不过）在 Studio 配置里对应哪个目录、线上怎么路由。路由表与交给本机接入端的根（`agentRootsOf`）都从它推。
 * 接入端那一侧不能 import 本文件（MODULES §6 ①）：名字 / 环境变量 / 标准布局在共享的 `HOST_ROOT_SPEC` 一份，两边各按它走。
 * 键的顺序就是路由表的同深表序：带 id 的父根在前、单例根在后。
 */
const ROOT_SOURCES: Readonly<Record<HostRootName, { dir: (r: UnitFsRoots) => string | null | undefined; route: RouteSpec }>> = {
  projects: { dir: (r) => r.projectsRoot, route: { kind: "projects", named: false, top: "projects" } },
  staff: { dir: (r) => r.staffRoot, route: { kind: "staff", named: false, top: "staff" } },
  shared: { dir: (r) => r.sharedRoot, route: { kind: "shared", named: false, top: "shared" } },
  uploads: { dir: (r) => r.uploadsRoot, route: { kind: "uploads", named: false, top: "uploads" } },
  units: { dir: (r) => r.unitsRoot, route: { kind: "units", named: true, top: null } },
  "lib-skills": { dir: (r) => r.privateSkillsUnitsRoot, route: { kind: "lib-skills", named: true, top: null } },
  "lib-mcp": { dir: (r) => r.privateMcpUnitsRoot, route: { kind: "lib-mcp", named: true, top: null } },
  tmp: { dir: (r) => r.tmpRoot ?? UNIT_LOCAL_TMP_BASE, route: { kind: "tmp", named: true, top: null } },
  library: { dir: (r) => r.libraryRoot, route: { whole: "library" } },
  skills: { dir: (r) => r.skillsRoot, route: { whole: "skills" } },
  "lib-public/skills": { dir: (r) => r.customSkillsRoot, route: { whole: "lib-public/skills" } },
  "lib-public/mcp": { dir: (r) => r.customMcpRoot, route: { whole: "lib-public/mcp" } },
  "lib-public/legacy-skills": { dir: (r) => r.legacySkillsRoot, route: { whole: "lib-public/legacy-skills" } },
  "lib-public/legacy-mcp": { dir: (r) => r.legacyMcpRoot, route: { whole: "lib-public/legacy-mcp" } },
};

/** Studio 视角的根目录 → 根名（由 ROOT_SOURCES 推）。同一路径命中几行时取最深的那行（私有面 `library-custom/skills/units` 住在公共自定义根里）；同深按表序。 */
function routeTable(r: UnitFsRoots): RouteRow[] {
  return Object.values(ROOT_SOURCES).flatMap(({ dir, route }): RouteRow[] => {
    const d = dir(r);
    if (!d) return [];
    return "whole" in route ? [{ dir: resolve(d), whole: route.whole }] : [{ dir: resolve(d), ...route, whole: null }];
  });
}

function relUnder(dir: string, p: string): string | null {
  const rel = relative(dir, p);
  if (rel === "") return "";
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

const posixRel = (rel: string): string => (rel === "" ? "." : rel.split(sep).join("/"));

/**
 * 绝对路径落在哪棵租户树下、线上叫什么。null = 不属于任何租户树（Studio 自己的数据、名字即身份的根的根本身、根外）。**不看开关**
 *（纯路由，冒烟直验）；落在单元根下却叫不出名字 ⇒ 抛 EACCES。以谁的身份碰不在这里判 —— 接入端按根名种类与根目录属主定（查不到就拒）。
 */
export function routeUnitPath(abs: string, r: UnitFsRoots): UnitFsRoute | null {
  const p = resolve(abs);
  const hits = routeTable(r)
    .map((row) => ({ row, rel: relUnder(row.dir, p) }))
    .filter((h): h is { row: RouteRow; rel: string } => h.rel !== null)
    .sort((a, b) => b.row.dir.length - a.row.dir.length);
  for (const { row, rel } of hits) {
    if (row.whole !== null) return { root: row.whole, base: row.dir, rel: posixRel(rel) };
    const [id = "", ...rest] = rel === "" ? [] : rel.split(sep);
    // 根本身 / 根下 `.` 开头的条目（`.trash`、平台自己的记号文件）：有 top 的根叫 `top/<种类>`（目录项归根的属主）；名字即身份的根没有 ⇒
    // 看外面还有没有更浅的一行（私有面的父目录住在公共自定义根里），都没有 ⇒ 不属于任何租户树
    if (!id || id.startsWith(".")) {
      if (row.top) return { root: `top/${row.top}`, base: row.dir, rel: posixRel(rel) };
      continue;
    }
    if (row.named && !parseUnitName(id)) throw new UnitFsError(`uid isolation: ${p} is under a unit root but ${JSON.stringify(id)} is not a unit name`, "EACCES", p);
    const root = `${row.kind}/${id}`;
    if (!FS_ROOT_RE.test(root)) throw new UnitFsError(`${p} is under the ${row.kind} root but ${JSON.stringify(id)} cannot be named on the agent link (PROTOCOL §4.2)`, "EACCES", p);
    return { root, base: join(row.dir, id), rel: rest.length ? rest.join("/") : "." };
  }
  return null;
}

/** 装好的路由表上这条路径叫什么（根名 + 相对路径）：不属于任何租户树 / 没装根 ⇒ null。给不发 fs 帧、却要按根名说话的口子用（`proc.reap`）。 */
export function routeOf(absPath: string): UnitFsRoute | null {
  return roots ? routeUnitPath(absPath, roots) : null;
}

/**
 * **平台碰租户树的唯一入口**：给一个绝对路径，返回碰它的 UnitFs —— 租户树下的一律 `AgentFs`（经接入端），与隔离开关无关。
 * 没装根（进程内工具 / 冒烟）⇒ 平台直碰。
 */
export function unitFsFor(absPath: string): UnitFs {
  if (!roots) return platformFs;
  const route = routeUnitPath(absPath, roots);
  if (!route) return controlPlaneFs(absPath);
  return agentFsFor(route);
}

/**
 * 2-4 · 不属于任何租户树的路径（Studio 自己的数据目录、主项目、os.tmpdir()）走到缝上：**同机形态**（工作机就是控制机：母舰、旧形态 Space、
 * 冒烟的回环远程模式）⇒ 平台直碰，照旧；**拆分形态** ⇒ EXDEV（威胁模型 S1：工作机送来一条指向控制机磁盘的绝对路径，从前在这里静默落到
 * platformFs 照读）—— 与 machinePathFor 把控制面路径交给远程工作机时同一个码。形态按**配置**判（3-1，boot.ts `workMachineRemote`：这个 Space
 * 的工作机不是 `local`），不按此刻有没有链路、也不按链路是 unix 还是 ws —— 从前「没有活链路 ⇒ 按本机形态」那一支连同读数删了。
 * Studio 碰自己的数据显式用 `platformFs`（登记表见 tenant-fs-static ⑤），不经这里。
 * **平台直碰的回落只有这一处**（tenant-fs-static ⑤ 守：units/fs.ts 里别的 `return platformFs` 只许是「没装根」）。
 */
function controlPlaneFs(absPath: string): UnitFs {
  if (workMachineRemote()) {
    throw new UnitFsError(`EXDEV: ${resolve(absPath)} is a control-plane path (not under any tenant root); the work machine is a remote machine, so it is not served`, "EXDEV", absPath);
  }
  return platformFs;
}

function agentFsFor(route: UnitFsRoute): AgentFs {
  let fs = agentFsByRoot.get(route.root);
  if (!fs) {
    const ctx = ctxOfRoot(route.root);
    fs = new AgentFs(() => agentLinkFor(ctx), route.root, route.base, { topLevel: route.root.startsWith("top/") });
    agentFsByRoot.set(route.root, fs);
  }
  return fs;
}

/** 选机器用的归属（一个 Space 一台工作机时不看；多机按 ctx 选是 §12 的后续）：项目 / Assistant 的根给得出就给，其余不带。 */
function ctxOfRoot(root: string): TenantCtx {
  const parsed = parseFsRoot(root);
  if (parsed?.kind === "projects") return { projectId: parsed.id };
  if (parsed?.kind === "staff") return { projectId: `staff:${parsed.id}` };
  return {};
}

/**
 * projects / staff / shared / uploads 这四个根**本身**的缝（`top/<种类>`）：只许直属条目（与 `.trash/<条目>`）的建 / 删 / 改名 / 列 / stat ——
 * 目录项本身归根的属主（建目录时单元还没有、同父改名要的是父目录写权、删项目停进 `.trash`）；更深的路径本端就 EACCES（接入端再拒一次）。
 * 没装根 ⇒ 平台直碰（进程内工具 / 冒烟）；给的不是配置里的这四个根之一 ⇒ 平台直碰那条路（`assertPlatformPath` 兜：租户树照样拒）。
 */
export function platformTopFs(root: string): UnitFs {
  if (!roots) return platformFs;
  const route = routeUnitPath(root, roots);
  if (!route) return controlPlaneFs(root);
  if (!route.root.startsWith("top/") || route.rel !== ".") throw new UnitFsError(`${resolve(root)} is not one of the top roots (projects / staff / shared / uploads)`, "EINVAL", root);
  return agentFsFor(route);
}

/**
 * 问「这一项在不在」用谁的缝：p 本身是一个有 top 的根下的直属条目（`<projects>/<id>`、`<uploads>/<分区>`、`<shared>/<d>` …）⇒ 父根的 `top/<种类>` ——
 * 问的是父目录里有没有这一项，不是以这一项所属单元的身份进不进得去（单元还没登记时后者抛 EACCES，从前的 true 会悄悄变成 false）；
 * 其余 ⇒ `unitFsFor(p)`（平台树的根本身 —— library / skills / lib-public —— 接入端对不存在的根回 ENOENT）。
 */
function entryFsFor(p: string): UnitFs {
  if (!roots) return platformFs;
  const route = routeUnitPath(p, roots);
  if (route && route.rel === "." && !route.root.startsWith("top/")) {
    const parent = routeUnitPath(dirname(resolve(p)), roots);
    if (parent?.root.startsWith("top/") && parent.rel === ".") return agentFsFor(parent);
  }
  return unitFsFor(p);
}

/**
 * 租户树里「这个目录项在不在」（Studio 拆分 1-6 / 1-7；从前的 tenant-entry.ts 并进缝里）。调用方只拿它决定「挂不挂 `--add-dir` / 跳不跳过这一发」，
 * 不把结论落盘：**任何错误 ⇒ false**（与 existsSync 同语义；入参不是路径 —— 存量夹具的 cfg 缺某个根 ⇒ undefined —— 也回 false 不抛）。
 * 决议 33「故障 ≠ 不在」管的是会持久化 / 会认领的判断（那些调用方直接用 `UnitFs.exists`：它对非 ENOENT 的错误照抛）。
 */
export async function entryExists(p: string): Promise<boolean> {
  try {
    return await entryFsFor(p).exists(p);
  } catch {
    return false;
  }
}

/** 是不是一个真实存在的目录（stat 跟随链接）；故障照抛（决议 33）：只有 ENOENT / ENOTDIR 算不在。会认领 / 会据此放行的判断用它（新域认不认领盘上的目录、非成员域要不要 deny）。 */
export async function entryIsDirectoryStrict(p: string): Promise<boolean> {
  try {
    return (await entryFsFor(p).stat(p)).isDirectory();
  } catch (err) {
    if (isUnitFsAbsent(err)) return false;
    throw err;
  }
}

/** 保序过滤出存在的那些（`--add-dir` 清单的收口；并发 stat，结果按原序）。 */
export async function existingEntries(paths: readonly string[]): Promise<string[]> {
  const present = await Promise.all(paths.map((p) => entryExists(p)));
  return paths.filter((_, i) => present[i]);
}

/**
 * 按路径逐次分派的缝（`treeFsFor`）：一棵平台自己的树里嵌着租户树时（母舰的主项目 = 仓根，里面住着 projects/ skills/ library/），逐个路径
 * 走 `unitFsFor` —— 租户树下的经接入端、其余平台直碰。跨根的 rename ⇒ EXDEV（两边不是同一个根，本来就不是一次改名）。
 * 搜索按 `dir` 分派：平台路径的搜索 worker 不逐文件路由（与 2-4 之前同；远程形态没有主项目）。
 */
class PathRoutedFs implements UnitFs {
  readonly user = null;
  stat(p: string): Promise<UnitStat> {
    return unitFsFor(p).stat(p);
  }
  lstat(p: string): Promise<UnitStat> {
    return unitFsFor(p).lstat(p);
  }
  readdir(p: string): Promise<UnitDirent[]> {
    return unitFsFor(p).readdir(p);
  }
  readdirStat(p: string): Promise<UnitDirStat> {
    return unitFsFor(p).readdirStat(p);
  }
  readlink(p: string): Promise<string> {
    return unitFsFor(p).readlink(p);
  }
  realpath(p: string): Promise<string> {
    return unitFsFor(p).realpath(p);
  }
  readFile(p: string): Promise<Buffer>;
  readFile(p: string, encoding: BufferEncoding): Promise<string>;
  readFile(p: string, encoding?: BufferEncoding): Promise<Buffer | string> {
    return encoding ? unitFsFor(p).readFile(p, encoding) : unitFsFor(p).readFile(p);
  }
  readRange(p: string, offset: number, length: number, expect?: UnitFileIdent): Promise<{ data: Buffer; size: number }> {
    return unitFsFor(p).readRange(p, offset, length, expect);
  }
  writeFile(p: string, data: string | Uint8Array, opts?: UnitWriteOpts): Promise<void> {
    return unitFsFor(p).writeFile(p, data, opts);
  }
  appendFile(p: string, data: string | Uint8Array, opts?: { mode?: number }): Promise<void> {
    return unitFsFor(p).appendFile(p, data, opts);
  }
  mkdir(p: string, opts?: { recursive?: boolean; mode?: number }): Promise<void> {
    return unitFsFor(p).mkdir(p, opts);
  }
  mkdtemp(prefix: string): Promise<string> {
    return unitFsFor(prefix).mkdtemp(prefix);
  }
  rm(p: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> {
    return unitFsFor(p).rm(p, opts);
  }
  async rename(from: string, to: string): Promise<void> {
    const a = unitFsFor(from);
    if (unitFsFor(to) !== a) throw new UnitFsError(`EXDEV: ${from} and ${to} are on different roots`, "EXDEV", from);
    await a.rename(from, to);
  }
  chmod(p: string, mode: number): Promise<void> {
    return unitFsFor(p).chmod(p, mode);
  }
  exists(p: string): Promise<boolean> {
    return unitFsFor(p).exists(p);
  }
  async hash(paths: readonly string[]): Promise<UnitHash[]> {
    const out: UnitHash[] = new Array(paths.length);
    const groups = new Map<UnitFs, number[]>();
    paths.forEach((p, i) => {
      try {
        const fs = unitFsFor(p);
        groups.set(fs, [...(groups.get(fs) ?? []), i]);
      } catch (err) {
        out[i] = { path: p, error: (err as UnitFsError).code ?? "EACCES", message: (err as Error).message };
      }
    });
    for (const [fs, idx] of groups) {
      const got = await fs.hash(idx.map((i) => paths[i]!));
      idx.forEach((i, j) => (out[i] = got[j] ?? { path: paths[i]!, error: "EIO", message: "missing hash result" }));
    }
    return out;
  }
  readStream(p: string, expect?: UnitFileIdent): Readable {
    try {
      return unitFsFor(p).readStream(p, expect);
    } catch (err) {
      return failedReadable(err);
    }
  }
  writeStream(p: string, opts?: { append?: boolean; mode?: number; exclusive?: boolean }): Writable {
    try {
      return unitFsFor(p).writeStream(p, opts);
    } catch (err) {
      return failedWritable(err);
    }
  }
  watch(dir: string, cb: (event: string, filename: string | null) => void, onError?: (err: Error) => void): Promise<UnitWatcher> {
    return unitFsFor(dir).watch(dir, cb, onError);
  }
  search(dir: string, opts: UnitSearchOpts): Promise<UnitSearchResult> {
    return unitFsFor(dir).search(dir, opts);
  }
}

const pathRoutedFs: UnitFs = new PathRoutedFs();

/**
 * 遍历一棵树用的缝：树根本身在某个租户树下 ⇒ 那个根的 AgentFs（整棵树都在它里面）；树根是平台自己的（母舰主项目）⇒ 逐路径分派，
 * 走到嵌在里面的租户树时经接入端，而不是拿 platformFs 一路直碰下去（那会在 assertPlatformPath 上 EACCES）。
 */
export function treeFsFor(root: string): UnitFs {
  const fs = unitFsFor(root);
  return fs === platformFs && roots ? pathRoutedFs : fs;
}

/**
 * Studio 的配置 → 路由表的根（studio.ts 启动时装一次；本机接入端的根也从这一份推 —— `agentRootsOf`，两边一张表，不各推一遍）。
 * `lib` = `libraryCustomRoots(dataDir, tenantRoot)` 的结果（传进来而不是这里 import：library/policy.ts 反过来 import 本模块）。
 */
export function studioUnitFsRoots(
  cfg: Pick<StudioConfig, "projectsRoot" | "staffRoot" | "sharedRoot" | "uploadsDir" | "libraryRoot" | "skillsRoot">,
  lib: { customSkillsRoot: string | null; customMcpRoot: string | null; legacySkillsRoot?: string | null; legacyMcpRoot?: string | null; privateSkillsUnitsRoot?: string | null; privateMcpUnitsRoot?: string | null },
  tenantRoot: string | null | undefined,
): UnitFsRoots {
  const t = tenantRoot?.trim() || "";
  return {
    projectsRoot: cfg.projectsRoot,
    staffRoot: cfg.staffRoot,
    sharedRoot: cfg.sharedRoot,
    unitsRoot: t ? resolve(t, "units") : null,
    privateSkillsUnitsRoot: lib.privateSkillsUnitsRoot ?? null,
    privateMcpUnitsRoot: lib.privateMcpUnitsRoot ?? null,
    uploadsRoot: cfg.uploadsDir,
    libraryRoot: cfg.libraryRoot,
    skillsRoot: cfg.skillsRoot,
    customSkillsRoot: lib.customSkillsRoot,
    customMcpRoot: lib.customMcpRoot,
    legacySkillsRoot: lib.legacySkillsRoot ?? null,
    legacyMcpRoot: lib.legacyMcpRoot ?? null,
  };
}

/**
 * 路由表的根 → 本机接入端的根（local-agent.ts 按 `HOST_ROOT_SPEC` 逐个写成 GENKIAI_AGENT_*_ROOT）：Studio 叫得出名字的每一种根，接入端都映射到
 * 同一个目录（1-5 review minor 13）。形状就是 `hello.host.roots`（resolve 过；没配的不给）。
 */
export function agentRootsOf(r: UnitFsRoots): HostRoots {
  const out: HostRoots = {};
  for (const [name, { dir }] of Object.entries(ROOT_SOURCES) as Array<[HostRootName, (typeof ROOT_SOURCES)[HostRootName]]>) {
    const d = dir(r);
    if (d) out[name] = resolve(d);
  }
  return out;
}

/**
 * 某个负载的临时区（决议 31 ⑦）：开着且归属到单元 ⇒ `/var/tmp/genkiai-units/<单元>`（与接入端给子进程的 TMPDIR 同一处，平台写进去 /
 * 读出来都经 `tmp/<单元>` 这个根）；否则 `os.tmpdir()`（今天的行为）。
 */
export function unitTmpDirFor(ctx: TenantCtx | undefined): string {
  if (!isolationOn()) return tmpdir();
  const user = seatUserFor(ctx);
  if (!user || !parseUnitName(user)) return tmpdir();
  return `${unitTmpBase()}/${user}`; // 与路由表 `tmp/<单元>` 那一行同一个父目录（5-2：从前写死 UNIT_LOCAL_TMP_BASE，冒烟换了 tmpRoot 就路由不到）
}

/**
 * 1-8 · 单元临时区的父目录 = 路由表里 `tmp/<单元>` 那一行（缺省 UNIT_LOCAL_TMP_BASE；冒烟经 configureUnitFs 的 tmpRoot 换）。
 * 席位配置文件（engine/seat-files.ts）按它落，Studio 视角的路径才一定路由得成 `tmp/<单元>`。
 */
export function unitTmpBase(): string {
  return roots?.tmpRoot ?? UNIT_LOCAL_TMP_BASE;
}

/**
 * 单元在数据卷上的家的父目录（`<租户根>/units`，路由表 `units/<单元>` 那一行；没有租户根 ⇒ null）。`<它>/<单元>` 归单元 0700，
 * 往上每一层都归 root、别的用户写不了（genkiai-unit-admin）。要挂进 Gemini 工作区的目录落在这里，不落单元临时区：
 * 单元临时区在 `/var/tmp` 下面，那一层谁都能写，而 Antigravity CLI 从工作区文件夹一路往上找它不问就执行的定制。
 */
export function unitHomeBase(): string | null {
  return roots?.unitsRoot ?? null;
}

/**
 * 别的单元写得了的那几棵树的根（Studio 视角；没配的不列）：共享域的根（它下面的目录是同域的单元都能写的，02770），项目根与员工根
 *（每个项目 / 员工目录归它自己的单元，只读挂给兄弟项目的那一种也一样）。UID 隔离的机器上，单元身份的 Gemini 席位不把这几棵树里
 * 别人的目录挂进工作区（engine/gemini-session.ts `mountedAddDirs`）。
 */
export function unitForeignRoots(): string[] {
  return [roots?.sharedRoot, roots?.projectsRoot, roots?.staffRoot].filter((r): r is string => typeof r === "string" && r.length > 0);
}

/**
 * 2-6 · 附件分区的父目录 = 路由表里 `uploads/<分区>` 那一行（`cfg.uploadsDir`）：附件 id 拼提示词时经它落回 Studio 视角的路径、再经
 * machinePathFor 换成机器路径（attachments.ts）。没装根（进程内工具 / 冒烟）⇒ null。
 */
export function uploadsBase(): string | null {
  return roots?.uploadsRoot ?? null;
}

/**
 * 1-8 · Studio 视角的绝对路径 → CLI 在工作机上该用的**机器路径**（PROTOCOL §3 `hello.host.roots`）。交给租户进程的每一个路径
 *（cwd、`--add-dir`、`--mcp-config`、`--settings`、路径型环境变量）都经这里，不按 Studio 自己的布局直接交出去：
 *   - 落在租户树下（`routeUnitPath` 叫得出根名）⇒ 按根的种类 + 相对路径，用**这台机器报的根**拼（`machinePath`）；
 *   - 不属于任何租户树（Studio 自己的数据目录、主项目 = 仓根、os.tmpdir()）⇒ 同机（机器 id `local`）原样交；远程机器（shared
 *     `isRemoteMachine`，3-1 起不看连接是 unix 还是 ws）⇒ 抛 EXDEV（控制面自己的路径在工作机上没有意义 —— 与 2-4 去掉 platformFs 回落同一条线）；
 *   - 没装根（进程内工具 / 冒烟）⇒ 原样（与 unitFsFor 退回平台直碰同一口径）。
 * 母舰上本机接入端的根就是 Studio 交过去的那一份 ⇒ 结果与从前逐字节相同（smoke:seat-config 对拍）。`link` 缺省按 ctx 现取。
 */
export function machinePathFor(studioAbs: string, ctx: TenantCtx, link?: MachineRootsSource): string {
  if (!roots) return studioAbs;
  const route = routeUnitPath(studioAbs, roots);
  const via = link ?? agentLinkFor(ctx);
  if (!route) {
    if (isRemoteMachine(via.machineId)) throw new MachinePathError("EXDEV", `${studioAbs} is a control-plane path (not under any tenant root) and cannot be handed to a process on remote machine ${via.machineId}`);
    return studioAbs;
  }
  const parsed = parseFsRoot(route.root);
  if (!parsed) throw new MachinePathError("EINVAL", `route ${route.root} is not a root name`);
  const rel = route.rel === "." ? "" : route.rel;
  if (parsed.kind === "top") return machinePath(via, parsed.id as HostRootName, rel);
  if (parsed.kind === "lib-public") return machinePath(via, `lib-public/${parsed.id}` as HostRootName, rel);
  if (parsed.kind === "library" || parsed.kind === "skills") return machinePath(via, parsed.kind, rel);
  return machinePath(via, parsed.kind, rel ? `${parsed.id}/${rel}` : parsed.id);
}
