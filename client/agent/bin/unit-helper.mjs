#!/usr/bin/env node
/**
 * unit-helper —— 碰某个单元目录树的**唯一一份 op 实现**（2026-09-24 租户 uid 隔离 · 计划 §9.6 决议 23 / 31；1-5 起兼作模块）。
 *
 * 两种用法，同一份代码：
 * - **助手进程**（隔离开着）：接入端以单元身份起 `sudo -n -u <单元> -H -- node unit-helper.mjs --root <绝对根> [--umask 022] [--idle-ms 600000]`，
 *   stdin 每行一个请求 `{id, op, …}`，stdout 每行一个回执 `{id, ok:true, …}` / `{id, ok:false, code, message}`，watch 事件是没有 id 的
 *   通知行 `{event:"watch", watch:<wid>, type, filename}` / `{event:"watch-error", watch, code, message}`。只有被当成脚本直接执行时才跑这一支（`main`）。
 * - **模块**（隔离关着）：接入端进程内 `openUnitOps(根, emit)` 拿到同一组 op 直接调 —— 不需要换身份就不起进程（母舰上每个根一只 node 进程
 *   ≈ 48 MB，三十个根就是 1.4 GB，而 1-5 之前平台直碰一只都不要）。
 *
 * op = stat / lstat / readdir / readdirStat / readlink / realpath / read / write / mkdir / rm / rename / chmod / hash / watch / unwatch / search
 *（进程形态另有 ping）。readdirStat = 一层目录连同每项的 lstat 一次回来（树遍历不再逐文件一问一答）；write 带 `exclusive` ⇒ 独占创建（`wx`）。
 * `code` 是 errno 名（ENOENT / EACCES / EISDIR …），调用方原样装回抛出的 Error。search（决议 39）跑在 worker 线程里 —— worker 就是这份模块自己，
 * 正则卡死不堵住 op 宿主（助手进程 / 接入端进程）。
 *
 * 路径一律**相对根**：先词法拒 `..` / 绝对路径，再 realpath 落在根内（第二道门 —— 单元自己的树里有个符号链接指到别的单元 / /etc 时，
 * 不替调用方顺着走；OS 本来也会 EACCES，这里是不靠 OS 的那一道）。
 *
 * **自包含、零依赖**：只用 node 内建模块，不 import 任何仓内文件 —— 它要能以单元身份单独跑（单元读不到接入端的 dist 之外的东西）。
 * 进程形态空闲（无请求且无 watch）超过 idle-ms 自退、stdin 关闭自退；平时的空闲回收由接入端发起（先摘牌再关 stdin），idle-ms 只当兜底。
 */
import { createHash } from "node:crypto";
import { constants as fsConst, promises as fsp, realpathSync, watch as fsWatch } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

/** 单条 read / write 的字节上限（base64 后约 ×1.37）；流式读按 1 MiB 分块由调用方决定。 */
export const MAX_CHUNK = 8 * 1024 * 1024;
/** 搜索 worker 的 workerData 标记：只有带它的 worker 才跑搜索入口（`searchInWorker` 以它载入本模块自己）。 */
const SEARCH_WORKER_KIND = "unit-helper-search";
/** readdirStat 一次最多回的条数（与协议的 FS_READDIR_STAT_MAX 同值；本文件零依赖，不 import 协议 —— fs-smoke 对拍）；超过 ⇒ truncated。 */
export const READDIR_STAT_MAX = 20_000;
/** 一帧的上限（与协议的 FRAME_MAX_BYTES 同值，fs-smoke 对拍）：一个回执经接入端变成一帧，超了过 ws 会连链路一起断（5-2 review）。 */
export const FRAME_MAX_BYTES = 16 * 1024 * 1024;
/** 列表类回执（readdir / readdirStat / hash）正文的字节预算：一帧减去信封（id / ok / re / 其余字段）的余量。 */
const REPLY_BUDGET_BYTES = FRAME_MAX_BYTES - 64 * 1024;
/** 一项进回执要占多少字节（JSON 序列化后的 UTF-8 长度 + 分隔的逗号）。 */
const replyBytes = (item) => Buffer.byteLength(JSON.stringify(item)) + 1;
/** readdirStat 里同时在飞的 lstat 数（本机盘，够把 libuv 线程池喂满即可）。 */
const READDIR_STAT_PARALLEL = 64;

// ── 包含校验（每个函数显式收 rootReal：接入端进程内同时服务多个根）────────────────

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function errno(code, message, path) {
  const e = new Error(message);
  e.code = code;
  if (path) e.path = path;
  return e;
}

function lexical(rootReal, rel) {
  if (typeof rel !== "string") throw errno("EINVAL", "path must be a string");
  if (rel.includes("\0")) throw errno("EINVAL", "path contains NUL");
  if (isAbsolute(rel)) throw errno("EACCES", "absolute path refused", rel);
  const abs = resolve(rootReal, rel);
  if (!inside(rootReal, abs)) throw errno("EACCES", "path escapes root (lexical)", rel);
  return abs;
}

/** 跟随到底：目标（含最后一跳符号链接）的真实路径必须在根内。用于 stat / read / readdir / chmod / hash。 */
async function containFollow(rootReal, rel) {
  const abs = lexical(rootReal, rel);
  const real = await fsp.realpath(abs);
  if (!inside(rootReal, real)) throw errno("EACCES", "path escapes root (realpath)", rel);
  return real;
}

/** 不跟随最后一跳：父目录的真实路径必须在根内，最后一段原样保留。用于 lstat / readlink / rm / rename / mkdir / write 落点。 */
async function containNoFollow(rootReal, rel) {
  const abs = lexical(rootReal, rel);
  if (abs === rootReal) return rootReal;
  // 父目录可能还不存在（mkdir -p / 深层落点）：找最深的已存在祖先做 realpath，剩下的词法段原样接回
  let dir = dirname(abs);
  const tail = [basename(abs)];
  for (;;) {
    let real;
    try {
      real = await fsp.realpath(dir);
    } catch (err) {
      if ((err?.code !== "ENOENT" && err?.code !== "ENOTDIR") || dir === rootReal) throw err;
      tail.push(basename(dir));
      dir = dirname(dir);
      continue;
    }
    if (!inside(rootReal, real)) throw errno("EACCES", "parent escapes root (realpath)", rel);
    return join(real, ...[...tail].reverse());
  }
}

/** 写落点：父目录在根内；若目标已是符号链接，它指向的真身也必须在根内（writeFile 会顺着链接写）。 */
async function containForWrite(rootReal, rel) {
  const target = await containNoFollow(rootReal, rel);
  let lst = null;
  try {
    lst = await fsp.lstat(target);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (lst?.isSymbolicLink()) {
    const real = await fsp.realpath(target);
    if (!inside(rootReal, real)) throw errno("EACCES", "symlink target escapes root", rel);
  }
  return target;
}

function statShape(st) {
  return {
    kind: st.isFile() ? "file" : st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "other",
    size: st.size,
    dev: st.dev,
    ino: st.ino,
    mode: st.mode,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    birthtimeMs: st.birthtimeMs,
  };
}

function direntKind(d) {
  return d.isFile() ? "file" : d.isDirectory() ? "dir" : d.isSymbolicLink() ? "link" : "other";
}

/** 一层目录的名字与种类；整份回执超过一帧的预算 ⇒ E2BIG（不截断：readdir 的调用方把结果当成「目录的全部」）。 */
async function readdirNames(dir) {
  const entries = [];
  let bytes = 0;
  for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
    const e = { name: d.name, kind: direntKind(d) };
    bytes += replyBytes(e);
    if (bytes > REPLY_BUDGET_BYTES) throw errno("E2BIG", `directory listing exceeds one frame (${FRAME_MAX_BYTES} bytes) after ${entries.length} entries — list it with readdirStat (bounded, reports truncated)`);
    entries.push(e);
  }
  return { entries };
}

/**
 * 一层目录 + 每项 lstat（不跟随链接：链接就是 link，与 readdir 的 kind 同判）。lstat 失败的项（readdir 与 lstat 之间被删掉）不进结果 ——
 * 与逐项 stat、失败跳过的老遍历同一口径。条目按 readdir 顺序；超过 `max` 条或一帧的字节预算 ⇒ 截断并标 truncated。
 */
async function readdirStat(dir, maxRaw) {
  const max = Math.max(1, Math.min(Number(maxRaw) || READDIR_STAT_MAX, READDIR_STAT_MAX));
  const all = await fsp.readdir(dir, { withFileTypes: true });
  const list = all.slice(0, max);
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      const d = list[i];
      try {
        out[i] = { name: d.name, ...statShape(await fsp.lstat(join(dir, d.name))) };
      } catch {
        out[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READDIR_STAT_PARALLEL, list.length) }, worker));
  const entries = [];
  let bytes = 0;
  for (const e of out) {
    if (!e) continue;
    bytes += replyBytes(e);
    if (bytes > REPLY_BUDGET_BYTES) return { entries, truncated: true };
    entries.push(e);
  }
  return { entries, truncated: all.length > list.length };
}

// ── 搜索（决议 39 · staff_search）────────────────────────────────

const SEARCH_LINE_CAP = 400;
const SEARCH_SKIP_DIRS = new Set([".git", "node_modules"]);

/** 首 8 KiB 含 NUL ⇒ 当二进制跳过（与 grep 的判据同类）。 */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function compileRe(source, flags, what) {
  try {
    return new RegExp(String(source), flags);
  } catch (err) {
    throw errno("EINVAL", `bad ${what}: ${err?.message ?? err}`);
  }
}

/**
 * 在 `dir`（已 containFollow）下按行搜。JS 遍历、字典序、深度优先：**不跟随符号链接**（链接条目一律跳过 ——
 * 树里一条指到别处的链接不该把别处的内容搜出来）、跳 `.git` / `node_modules`、段名命中 `excludeRe`（大小写不敏感；调用方传
 * 敏感文件规则）的文件与目录都跳、`includeRe` 只留匹配（相对 `dir` 的路径；glob 由调用方转好）、跳二进制与超过 `maxFileBytes`
 * 的文件；匹配数到 `maxMatches` 或时间到 `timeMs` 就停并回 `truncated: "matches" | "time"`。返回的 `path` 相对 **根**。
 * `onMatch` 每命中一条就回调（worker 里用它边找边往主线程 post，主线程到点 terminate 也不丢已找到的）。
 */
async function searchTree(rootReal, dir, req, onMatch = null) {
  const query = String(req.query ?? "");
  if (!query) throw errno("EINVAL", "query is required");
  const maxMatches = Math.max(1, Math.min(Number(req.maxMatches) || 50, 1000));
  const maxFileBytes = Math.max(1, Number(req.maxFileBytes) || 2 * 1024 * 1024);
  const deadline = Date.now() + Math.max(100, Math.min(Number(req.timeMs) || 20_000, 60_000));
  const flags = req.caseSensitive ? "" : "i";
  const re = req.regex ? compileRe(query, flags, "regex") : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  const includeRe = req.includeRe ? compileRe(req.includeRe, "", "includeRe") : null;
  const excludeRe = req.excludeRe ? compileRe(req.excludeRe, "i", "excludeRe") : null;
  // 根相对 deny（相对项目根 rootReal 的 posix 路径）：命中的目录不下降、文件直接跳过（不读 / 不计数 / 不占 maxMatches，对搜索不可见）——
  // 控制面被禁内容不经扫描数 / 截断形成旁路，也不挤占配额漏掉合法结果（see read-tools searchText / control-paths staffSearchDenyRelRe）。
  const denyRelRe = req.denyRelRe ? compileRe(req.denyRelRe, "i", "denyRelRe") : null;
  const relFromRoot = (full) => relative(rootReal, full).split(sep).join("/");
  if (!(await fsp.stat(dir)).isDirectory()) throw errno("ENOTDIR", "search path is not a directory", dir);
  const matches = [];
  let filesScanned = 0;
  let filesSkipped = 0;
  let truncated = null;
  const stack = [dir];
  outer: while (stack.length) {
    if (Date.now() > deadline) {
      truncated = "time";
      break;
    }
    const cur = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      filesSkipped += 1;
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const dirs = [];
    for (const d of entries) {
      const full = join(cur, d.name);
      if (d.isDirectory()) {
        if (!SEARCH_SKIP_DIRS.has(d.name) && !(excludeRe && excludeRe.test(d.name)) && !(denyRelRe && denyRelRe.test(relFromRoot(full)))) dirs.push(full);
        continue;
      }
      if (!d.isFile()) continue; // 符号链接 / 设备 / 管道一律不跟随
      if (denyRelRe && denyRelRe.test(relFromRoot(full))) continue; // 控制面被禁：不读 / 不计数 / 不占配额，对搜索不可见
      if (excludeRe && excludeRe.test(d.name)) {
        filesSkipped += 1;
        continue;
      }
      if (includeRe && !includeRe.test(relative(dir, full))) continue;
      if (Date.now() > deadline) {
        truncated = "time";
        break outer;
      }
      let buf;
      try {
        const st = await fsp.stat(full);
        if (st.size > maxFileBytes) {
          filesSkipped += 1;
          continue;
        }
        buf = await fsp.readFile(full);
      } catch {
        filesSkipped += 1;
        continue;
      }
      if (looksBinary(buf)) {
        filesSkipped += 1;
        continue;
      }
      filesScanned += 1;
      const lines = buf.toString("utf8").split("\n");
      const relPath = relative(rootReal, full);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!re.test(line)) continue;
        const m = { path: relPath, line: i + 1, text: line.length > SEARCH_LINE_CAP ? `${line.slice(0, SEARCH_LINE_CAP)}…` : line };
        matches.push(m);
        if (onMatch) onMatch(m, filesScanned, filesSkipped);
        if (matches.length >= maxMatches) {
          truncated = "matches";
          break outer;
        }
      }
    }
    for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]); // 倒序压栈 ⇒ 弹出时仍是字典序
  }
  return { matches, filesScanned, filesSkipped, truncated };
}

/**
 * 删一个条目（`rm` op 的本体）。递归强删（`recursive` + `force`，调用方要的是「这棵树没了」）第一轮以 EACCES / EPERM 失败 ⇒ 先把树里
 * **属主是本进程用户**的目录补回 `u+rwx`（`grantOwnerDirAccess`）再删一次；还删不掉就把第二次的错抛给调用方（T276：项目里整棵去掉写位的
 * 目录 —— uv / venv、Go module cache、部分 npm 包 —— 停进 `.trash` 后每次清扫都 EACCES、永久滞留）。别的形态（非递归 / 不带 force）一次就是结果。
 * 导出：Studio 平台直碰的路径也调这一份（server units/fs.ts `DirectFs.rm`，规则不另写）。
 */
export async function removeTree(target, opts = {}) {
  const rmOpts = { recursive: !!opts.recursive, force: !!opts.force };
  try {
    await fsp.rm(target, rmOpts);
  } catch (err) {
    if (!rmOpts.recursive || !rmOpts.force || (err?.code !== "EACCES" && err?.code !== "EPERM")) throw err;
    await grantOwnerDirAccess(target);
    await fsp.rm(target, rmOpts);
  }
}

/**
 * 把 `root` 这棵树里属主是本进程用户的目录补成 `u+rwx`：删子项要父目录可写，进得去要 r + x。只动目录 —— unlink 一个只读文件不需要它自己的写位。
 * `lstat` 与 `withFileTypes` 都不跟随符号链接：指向树外的链接只是一个条目，树外的东西一个权限位都不动。属主不是自己的目录不碰（chmod 本来也
 * 改不动），读不进的枝跳过 —— 尽力而为，删不掉的第二次删除照样失败。
 */
async function grantOwnerDirAccess(root) {
  const uid = process.getuid?.();
  const walk = async (dir) => {
    try {
      const st = await fsp.lstat(dir);
      if (!st.isDirectory()) return;
      if ((uid === undefined || st.uid === uid) && (st.mode & 0o700) !== 0o700) await fsp.chmod(dir, (st.mode & 0o7777) | 0o700);
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) await walk(join(dir, entry.name));
      }
    } catch {
      /* 这一枝补不了：交给第二次删除去报 */
    }
  };
  await walk(root);
}

/**
 * 搜索在 **worker 线程**里跑（review #5 [1]）：模型给的正则可能灾难性回溯，`re.test` 是同步的 —— 卡在一行上就把 op 宿主
 * （同一根的 stat / read / watch 全共用；进程内形态下更是整个接入端）整个堵死，`timeMs` 只在文件之间看得到。主线程按 `timeMs` + 余量
 * 到点 `terminate()`，已经 post 回来的匹配照回、标 `truncated: "time"`；worker 正常结束则原样回。worker 就是这份模块自己（带标记的 workerData）。
 * 导出：Studio 搜平台自己的路径也调这一份（server units/fs.ts `DirectFs.search`，规则不另写）。
 */
export function searchInWorker(rootReal, dir, req) {
  const timeMs = Math.max(100, Math.min(Number(req.timeMs) || 20_000, 60_000));
  return new Promise((resolveP, rejectP) => {
    const matches = [];
    let filesScanned = 0;
    let filesSkipped = 0;
    let settled = false;
    // execArgv 清空：worker 缺省继承宿主的 CLI 选项，而本机接入端是 `node --input-type=module -e <launcher>` 起的 ——
    // 带着 --input-type 起文件 worker 当场 ERR_INPUT_TYPE_NOT_ALLOWED。搜索只用 fs + 正则，不需要宿主的任何选项。
    const worker = new Worker(new URL(import.meta.url), { workerData: { kind: SEARCH_WORKER_KIND, rootReal, dir, req }, execArgv: [], stdout: false, stderr: false });
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => resolveP({ matches, filesScanned, filesSkipped, truncated: "time" }));
      worker.terminate().catch(() => {});
    }, timeMs + 500);
    worker.on("message", (m) => {
      if (m?.match) {
        matches.push(m.match);
        filesScanned = m.filesScanned ?? filesScanned;
        filesSkipped = m.filesSkipped ?? filesSkipped;
      } else if (m?.done) {
        finish(() => resolveP({ ...m.done, matches }));
      } else if (m?.error) {
        finish(() => rejectP(errno(m.error.code || "EIO", m.error.message || "search failed", m.error.path)));
      }
    });
    worker.on("error", (err) => finish(() => rejectP(errno(typeof err?.code === "string" ? err.code : "EIO", `search worker failed: ${err?.message ?? err}`))));
    worker.on("exit", (code) => finish(() => rejectP(errno("EIO", `search worker exited early (${code})`))));
  });
}

// ── 一个根上的全部 op ────────────────────────────────────────────────────────

async function readChunk(rootReal, req) {
  const file = await containFollow(rootReal, req.path);
  const offset = Number(req.offset) || 0;
  const length = Math.min(Number(req.length) || MAX_CHUNK, MAX_CHUNK);
  // 带 expectDev/expectIno ⇒ 调用方批过的是某一份具体文件（Assistant 敏感文件放行卡）：末段不跟链接、open 后按 fd 校验身份，
  // 不是同一份就 ESTALE —— 卡挂着时同名换成别的文件 / 链接，读到的不会是别的那份（review #5 [0]）
  const expectIno = req.expectIno === undefined || req.expectIno === null ? null : Number(req.expectIno);
  const expectDev = req.expectDev === undefined || req.expectDev === null ? null : Number(req.expectDev);
  // O_NONBLOCK：命名管道（FIFO）/ 设备文件的阻塞式 open 会一直卡到有写端出现，占住一个 libuv 线程池线程不放
  // （租户在工作树里 mkfifo 一个未跟踪文件，git status 的行数统计就会读它 ⇒ 卡死）。加 O_NONBLOCK 让 open 立即返回，
  // 再 fstat 拒非普通文件。普通文件对 O_NONBLOCK 无感，读照常。fd 上判身份也顺手堵了 stat 与 open 之间的 TOCTOU。
  const fh = await fsp.open(file, fsConst.O_RDONLY | fsConst.O_NONBLOCK | (expectIno === null ? 0 : fsConst.O_NOFOLLOW));
  try {
    const st = await fh.stat();
    if (st.isDirectory()) throw errno("EISDIR", "illegal operation on a directory", req.path);
    if (!st.isFile()) throw errno("EINVAL", "not a regular file", req.path);
    if (expectIno !== null && (st.ino !== expectIno || st.dev !== expectDev)) throw errno("ESTALE", "file identity changed since it was approved", req.path);
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return { data: buf.subarray(0, bytesRead).toString("base64"), eof: offset + bytesRead >= st.size, size: st.size };
  } finally {
    await fh.close();
  }
}

/**
 * 批量指纹：`paths` 按序逐个算。回执有界（5-2 review）：再加一项就超一帧的预算 ⇒ 停在这里，回执带 `next` = 第一个没算的下标 ——
 * 调用方拿 `paths.slice(next)` 再问一次；全算完的回执没有 `next`。第一项自己就超预算 ⇒ E2BIG。
 */
async function hashAll(rootReal, req) {
  const paths = Array.isArray(req.paths) ? req.paths : [];
  const results = [];
  let bytes = 0;
  const push = (r) => {
    bytes += replyBytes(r);
    if (bytes > REPLY_BUDGET_BYTES) return false;
    results.push(r);
    return true;
  };
  for (const [i, p] of paths.entries()) {
    let r;
    try {
      const target = await containNoFollow(rootReal, p);
      const lst = await fsp.lstat(target);
      if (!lst.isFile() && !lst.isSymbolicLink()) r = { path: p, kind: "other" };
      else {
        const link = lst.isSymbolicLink() ? await fsp.readlink(target) : null;
        // 内容跟随链接读（与 readFileSync 同语义），但真身必须仍在根内
        const body = await fsp.readFile(await containFollow(rootReal, p));
        r = { path: p, kind: lst.isSymbolicLink() ? "link" : "file", execBits: lst.mode & 0o111, link, sha256: createHash("sha256").update(body).digest("hex") };
      }
    } catch (err) {
      r = { path: p, error: err?.code ?? "EIO", message: err?.message ?? String(err) };
    }
    if (push(r)) continue;
    if (i === 0) throw errno("E2BIG", `hash result for the first path exceeds one frame (${FRAME_MAX_BYTES} bytes)`);
    return { results, next: i };
  }
  return { results };
}

/**
 * 一个根（已 realpath）上的全部 op。助手进程与接入端进程内共用这一份：`handle(req)` 成功回结果对象、失败抛带 errno `code` 的 Error；
 * `emit(msg)` 是 watch 通知的出口（进程形态写 stdout，进程内形态交给接入端的通道）。watch 由这个实例持有，`closeAll()` 一并收掉。
 */
export function createUnitOps(rootReal, emit) {
  const watches = new Map();
  const cf = (p) => containFollow(rootReal, p);
  const cn = (p) => containNoFollow(rootReal, p);
  const optMode = (req) => (typeof req.mode === "number" ? { mode: req.mode } : {});

  function watch(dir, wid) {
    if (!Number.isInteger(wid) || wid <= 0) throw errno("EINVAL", "watch id must be a positive integer");
    if (watches.has(wid)) throw errno("EEXIST", "watch id already in use");
    const w = fsWatch(dir, { persistent: false }, (event, filename) => {
      emit({ event: "watch", watch: wid, type: String(event), filename: filename == null ? null : String(filename) });
    });
    w.on("error", (err) => {
      emit({ event: "watch-error", watch: wid, code: err?.code ?? "EIO", message: err?.message ?? String(err) });
      w.close();
      watches.delete(wid);
    });
    watches.set(wid, w);
    return { watch: wid };
  }

  async function handle(req) {
    switch (req.op) {
      case "stat":
        return { stat: statShape(await fsp.stat(await cf(req.path))) };
      case "lstat":
        return { stat: statShape(await fsp.lstat(await cn(req.path))) };
      case "readdir":
        return readdirNames(await cf(req.path));
      case "readdirStat":
        return readdirStat(await cf(req.path), req.max);
      case "readlink":
        return { target: await fsp.readlink(await cn(req.path)) };
      case "realpath":
        return { real: await cf(req.path) };
      case "search":
        return searchInWorker(rootReal, await cf(req.path), req);
      case "read":
        return readChunk(rootReal, req);
      case "write": {
        // 独占创建不跟随落点（O_EXCL：已有条目、含指向任何地方的链接一律 EEXIST）⇒ 只要父目录在根内；普通写可能顺着已有链接写，真身也得在根内
        const file = req.exclusive ? await cn(req.path) : await containForWrite(rootReal, req.path);
        const data = Buffer.from(String(req.data ?? ""), "base64");
        if (data.length > MAX_CHUNK) throw errno("EMSGSIZE", "write chunk too large", req.path);
        // exclusive ⇒ 独占创建（O_EXCL：落点已有任何条目、含悬空链接 ⇒ EEXIST，不跟随、不截断）；只对首块有意义，调用方续块用 append
        await fsp.writeFile(file, data, { flag: req.exclusive ? "wx" : req.append ? "a" : "w", ...optMode(req) });
        return { written: data.length };
      }
      case "mkdir":
        await fsp.mkdir(await cn(req.path), { recursive: !!req.recursive, ...optMode(req) });
        return {};
      case "rm": {
        const target = await cn(req.path);
        if (target === rootReal) throw errno("EACCES", "refusing to remove the root itself");
        await removeTree(target, { recursive: !!req.recursive, force: !!req.force });
        return {};
      }
      case "rename": {
        const from = await cn(req.from);
        const to = await cn(req.to);
        if (from === rootReal || to === rootReal) throw errno("EACCES", "refusing to rename the root itself");
        await fsp.rename(from, to);
        return {};
      }
      case "chmod":
        await fsp.chmod(await cf(req.path), Number(req.mode));
        return {};
      case "hash":
        return hashAll(rootReal, req);
      case "watch":
        return watch(await cf(req.path), Number(req.watch));
      case "unwatch": {
        const wid = Number(req.watch);
        const w = watches.get(wid);
        if (w) {
          w.close();
          watches.delete(wid);
        }
        return { closed: !!w };
      }
      default:
        throw errno("ENOSYS", `unknown op ${JSON.stringify(req.op)}`);
    }
  }

  return {
    rootReal,
    handle,
    get watchCount() {
      return watches.size;
    },
    closeAll() {
      for (const w of watches.values()) w.close();
      watches.clear();
    },
  };
}

/**
 * 按绝对根打开：realpath 一次（根不可解析 ⇒ 抛，errno 原样）。`refuseSymlink`：根的**最后一段**是符号链接 ⇒ ELOOP —— 根名里的 id
 * 拼出来的目录项（`projects/<id>` 这类）被换成指到别处的链接时，不顺着 realpath 把别处当成这个根服务（上一级是运维配的根，链接照常）。
 */
export async function openUnitOps(root, emit, opts = {}) {
  if (typeof root !== "string" || !isAbsolute(root)) throw errno("EINVAL", "root must be an absolute path");
  if (opts.refuseSymlink && (await fsp.lstat(root)).isSymbolicLink()) throw errno("ELOOP", "root entry is a symbolic link", root);
  return createUnitOps(await fsp.realpath(root), emit);
}

// ── 搜索 worker 入口（带标记的 worker 才跑）─────────────────────────────────

if (!isMainThread && workerData?.kind === SEARCH_WORKER_KIND) {
  try {
    const { rootReal, dir, req } = workerData;
    const out = await searchTree(String(rootReal), String(dir), req ?? {}, (m, scanned, skipped) => parentPort.postMessage({ match: m, filesScanned: scanned, filesSkipped: skipped }));
    parentPort.postMessage({ done: { filesScanned: out.filesScanned, filesSkipped: out.filesSkipped, truncated: out.truncated } });
  } catch (err) {
    parentPort.postMessage({ error: { code: typeof err?.code === "string" ? err.code : "EIO", message: err?.message ?? String(err), path: err?.path } });
  }
}

// ── 助手进程入口：只有被当成脚本直接执行时才跑（被 import 时什么都不做）─────────────

function argOf(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

function isEntryScript() {
  if (!isMainThread || !process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
  const rootArg = argOf("--root", "");
  if (!rootArg || !isAbsolute(rootArg)) {
    process.stderr.write("unit-helper: --root <absolute path> is required\n");
    process.exit(64);
  }
  const umaskArg = argOf("--umask", "022");
  const idleMs = Number(argOf("--idle-ms", String(10 * 60_000))) || 10 * 60_000;
  // umask 只在进程形态设：进程内形态沿用接入端自己的（隔离关着时没有域组，007 无从谈起）
  process.umask(parseInt(umaskArg, 8));
  let ops;
  try {
    // 助手进程只服务单元根（根名 id 拼出来的目录项）：最后一段是链接一律不认
    ops = await openUnitOps(rootArg, send, { refuseSymlink: true });
  } catch (err) {
    process.stderr.write(`unit-helper: root unresolvable: ${err?.message ?? err}\n`);
    process.exit(66);
  }
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (ops.watchCount === 0 ? process.exit(0) : armIdle()), idleMs);
    idleTimer.unref();
  };
  armIdle();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    armIdle();
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      send({ id: null, ok: false, code: "EINVAL", message: "request is not JSON" });
      return;
    }
    const id = req?.id ?? null;
    const run = req?.op === "ping" ? Promise.resolve({ pid: process.pid, uid: process.getuid?.() ?? null, root: ops.rootReal, umask: umaskArg }) : ops.handle(req ?? {});
    run.then(
      (out) => send({ id, ok: true, ...out }),
      (err) => send({ id, ok: false, code: typeof err?.code === "string" ? err.code : "EIO", message: err?.message ?? String(err) }),
    );
  });
  rl.on("close", () => {
    ops.closeAll();
    process.exit(0);
  });
  process.stdout.on("error", () => process.exit(0));
}

if (isEntryScript()) await main();
