/**
 * Assistant 只读工具（2026-09-25 租户 uid 隔离 W3 · 计划 §9.6 决议 39；上位决议 1 / 1 补充：Assistant 跨项目、跨域**只读**）——
 * genkiai-staff 的 `staff_list_dir` / `staff_read_file` / `staff_search` / `staff_git` 的服务端实现。
 *
 * 为什么要有它：uid 隔离开着时 `projects/<id>` 归 `gk-p-<n>` 0700、`shared/<d>` 归 `gk-d-<n>` 2770，Assistant 席位（`gk-s-<n>`）
 * 的 CLI 直接 Read / Grep 项目路径一律 EACCES —— 那是预期行为，不是 ACL 配错。看别的项目只能经这几只工具：服务端以**目标单元的身份**
 * 去读（`unitFsFor(root)`：原则 5，平台不以自己的身份碰项目树），git 经 `gitExec({ projectId })`（W5 唯一执行口，开着时以 `gk-p-<n>` 跑）。
 *
 * 这里只做四件纯粹的事，不碰可见性（`StaffManager.resolveReadTarget` 判）、不碰卡（studio.ts 弹）：
 *   ① 包含：路径一律相对目标根 —— 先词法拒 `..` / 绝对 / NUL（`containLexical`），再 realpath 落根内（`containReal`；助手那边还会再验一次）；
 *   ② 隐藏：`.env` / 私钥 / `KEYS.md` 这类段名（`SENSITIVE_SEGMENT_RE`）—— 列目录标 `(hidden)`、搜索按同一 regex 源跳、
 *      git show / blame 指名即拒、读文件由调用方先拿 owner 的卡再进来；
 *      另加控制面 deny（`staffControlDenied`，与网页读出口同一进程登记 `setControlPlanePaths`）：主项目的
 *      config.json / config / data / backups / logs / staff / client/server/data 与 `*.db`、任意项目的 `.git` ——
 *      列 / 读 / 搜 / git 全部当它**不存在**（owner 也不给卡），`ResolvedPath.denied` 为真即拒。密钥文件不在此列，仍走上面的揭示卡；
 *   ③ 上限：列 ≤ 500 条、读缺省 64 KiB / 最多 256 KiB 一次并分页、搜缺省 50 / 最多 200 条、log ≤ 100、show ≤ 256 KiB、blame ≤ 500 行 —— 到了就截并**说出来**；
 *   ④ 文本化：工具回给模型的是一段可读文本（页脚带下一页 offset / 截断原因），不是 JSON。
 *
 * 不 import node:fs（check:unit-fs 守卫盯着）：所有文件原语都经传进来的 `UnitFs`。
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { staffControlDenied, staffSearchDenyRelRe } from "../control-paths.js";
import { describeGitFailure, gitExec } from "../git-exec.js";
import { isUnitFsAbsent, type UnitFileIdent, type UnitFs } from "../units/fs.js";

export const READ_TOOL_LIMITS = {
  listEntries: 500,
  listDepthMax: 3,
  readDefaultBytes: 64 * 1024,
  readMaxBytes: 256 * 1024,
  searchDefaultMatches: 50,
  searchMaxMatches: 200,
  searchFileMaxBytes: 2 * 1024 * 1024,
  searchTimeMs: 20_000,
  gitLogDefault: 20,
  gitLogMax: 100,
  gitOutputBytes: 256 * 1024,
  gitBlameLines: 500,
} as const;

/**
 * 默认隐藏的段名（文件或目录，大小写不敏感）：`*.env` / `.env.*`（含 `prod.env` 等后缀式；`*.example|sample|template` 例外）、
 * `.envrc`、`*KEYS.md`（含 `api-keys.md`）、私钥与证书库（pem / key / p8 / p12 / pfx / jks / keystore / ppk / jwk、`id_rsa*` 一族）、
 * 凭据文件（.netrc / .npmrc / .pypirc / .pgpass / .git-credentials / .htpasswd、`credentials*` / `secrets*`（含 `aws-credentials.json`
 * 等分隔前缀）/ `*.secret`、service-account 与 adminsdk 的 `*.json`）、目录段 `.ssh` / `.aws` / `.gnupg` / `.kube` / `.docker`。
 * 一个 regex 源、两处用：这里判路径，助手 `search` op 按同一源跳文件与目录（`UnitSearchOpts.excludeRe`）。
 */
export const SENSITIVE_SEGMENT_RE =
  /^(?!.*\.(?:example|sample|template)$)(?:.*\.env(?:\..*)?|\.envrc|(?:.*[.-])?keys\.md|.*\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|jwk|secret)|id_(?:rsa|ed25519|ecdsa|dsa).*|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|\.htpasswd|(?:.*[.-])?credentials.*|(?:.*[.-])?secrets.*|.*service-account.*\.json|.*adminsdk.*\.json|\.ssh|\.aws|\.gnupg|\.kube|\.docker)$/i;

export function isSensitiveSegment(name: string): boolean {
  return SENSITIVE_SEGMENT_RE.test(name);
}

/** 路径（相对目标根，`/` 或平台分隔）任一段命中即算敏感。 */
export function isSensitivePath(rel: string): boolean {
  return rel.split(/[\\/]+/).filter(Boolean).some(isSensitiveSegment);
}

export class ReadToolError extends Error {
  constructor(
    message: string,
    readonly code: "bad_path" | "not_dir" | "is_dir" | "hidden" | "bad_arg" | "bad_rev",
  ) {
    super(message);
  }
}

function escapedOutside(r: string): boolean {
  return r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r);
}

/** 词法包含：相对目标根的路径 → 绝对路径 + 规范化的 posix 相对路径（根本身 = ""）。拒 NUL / 绝对 / 跳出根的 `..`。 */
export function containLexical(root: string, rel: string): { abs: string; rel: string } {
  if (rel.includes("\0")) throw new ReadToolError("path contains NUL", "bad_path");
  if (isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel)) throw new ReadToolError(`absolute paths are not accepted (${rel}); pass a path relative to the project root`, "bad_path");
  const abs = resolve(root, rel || ".");
  const r = relative(root, abs);
  if (escapedOutside(r)) throw new ReadToolError(`path escapes the project root: ${rel}`, "bad_path");
  return { abs, rel: r.split(sep).join("/") };
}

export interface ResolvedPath {
  abs: string;
  /** 词法相对路径（posix；根 = ""） */
  rel: string;
  /** realpath（落在根的 realpath 之内） */
  real: string;
  /** realpath 相对根 realpath 的 posix 路径（根 = ""） */
  realRel: string;
  /** 目标根的 realpath（控制面 deny 判定要用）。 */
  rootReal: string;
  /** `rel` **或** `realRel` 任一段命中敏感名单 —— 根内一个无辜名字的符号链接指向 KEYS.md 也按目标算（review #1 [0]） */
  sensitive: boolean;
  /** 控制面硬拒（`staffControlDenied`：主项目的 config.json / data / backups / logs / staff / *.db，任意项目的 .git）。
   *  词法 + real 两头都判（软链也拒），**压过** `sensitive`：命中按「没有这个文件」处理、owner 也不给卡。`staffControlDenied` 本就窄，
   *  禁目录之外的密钥文件不命中，仍走 `sensitive` 揭示卡。 */
  denied: boolean;
}

/** 两道门一次过：词法包含（containLexical）+ realpath 也要落在根的 realpath 之内（符号链接指到别的项目 / /etc ⇒ 拒；开着时助手侧还会拒一次）。
 *  敏感判定看两个相对路径：调用方拿到的 `sensitive` 已含别名情形，不要再单看 `rel`。 */
export async function resolvePath(fs: UnitFs, root: string, relPath: string): Promise<ResolvedPath> {
  const { abs, rel } = containLexical(root, relPath);
  const rootReal = await fs.realpath(root);
  const real = await fs.realpath(abs);
  const r = relative(rootReal, real);
  if (escapedOutside(r)) throw new ReadToolError(`path resolves outside the project root (symlink): ${rel || "."}`, "bad_path");
  const realRel = r.split(sep).join("/");
  const sensitive = isSensitivePath(rel) || isSensitivePath(realRel);
  // `denied` = 控制面硬拒（主项目 config.json / data / backups / logs / staff / *.db、任意项目的 `.git`）。**词法 + real 两头都判**：
  // 只判 real 时，主项目 `config.json` 做成指向 `settings/platform.json` 的软链就绕过了（词法名才是被禁的）。denied **压过** `sensitive`：
  // 禁目录里的敏感名文件（`data/studio.secrets.json`、`.git/credentials`）一律硬拒、owner 也不给卡。`staffControlDenied` 本就窄（不含普通密钥文件），
  // 所以禁目录**之外**的密钥文件（.env / KEYS.md / 私钥 / .ssh…）仍 `denied=false`、照走 owner 卡揭示（决议 39 的刻意功能）。
  // 词法候选用 `join(rootReal, rel)`（不是 `abs`）：`abs` 带的是 root 的原始写法，根路径含软链组件时（macOS `/var`→`/private/var`）
  // 与 rootReal 前缀不同，`insideRel` 会误判成「在根外」而放过——必须落在 rootReal 之内才判得到词法名。
  const lexUnderRoot = rel ? join(rootReal, rel.split("/").join(sep)) : rootReal;
  const denied = staffControlDenied(root, rootReal, lexUnderRoot) || staffControlDenied(root, rootReal, real);
  return { abs, rel, real, realRel, rootReal, sensitive, denied };
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

// ─── 列目录 ───────────────────────────────────────────────

const NO_DESCEND = new Set([".git", "node_modules"]);

export async function listDir(fs: UnitFs, root: string, relPath: string, depthArg: unknown): Promise<string> {
  const depth = clampInt(depthArg, 1, 1, READ_TOOL_LIMITS.listDepthMax);
  const { rel, real, rootReal, sensitive, denied } = await resolvePath(fs, root, relPath);
  if (denied) throw new ReadToolError(`No such file or directory: ${rel || "."}`, "bad_path");
  if (sensitive) throw new ReadToolError(`${rel} is hidden by default (sensitive); it cannot be listed`, "hidden");
  if (!(await fs.stat(real)).isDirectory()) throw new ReadToolError(`${rel || "."} is not a directory (use staff_read_file)`, "not_dir");
  const lines: string[] = [];
  let count = 0;
  let truncated = false;
  const walk = async (dirAbs: string, level: number): Promise<void> => {
    const entries = (await fs.readdir(dirAbs)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (count >= READ_TOOL_LIMITS.listEntries) {
        truncated = true;
        return;
      }
      // 控制面硬拒（主项目 config.json / data / backups / logs / staff / *.db、任意项目的 .git）整条不列：当它不存在，压过 `(hidden)`。
      // `staffControlDenied` 本就窄，禁目录之外的密钥文件仍按下面的 `(hidden)` 列出（owner 批卡可读）。
      if (staffControlDenied(root, rootReal, join(dirAbs, e.name))) continue;
      const hidden = isSensitiveSegment(e.name);
      let line = `${"  ".repeat(level)}${e.name}${e.kind === "dir" ? "/" : e.kind === "link" ? "@" : ""}`;
      if (e.kind === "file") {
        try {
          line += `  ${(await fs.stat(join(dirAbs, e.name))).size}`;
        } catch {
          /* 竞态删掉 / 读不到：只列名字 */
        }
      }
      if (hidden) line += "  (hidden)";
      lines.push(line);
      count += 1;
      if (e.kind === "dir" && level + 1 < depth && !hidden && !NO_DESCEND.has(e.name)) await walk(join(dirAbs, e.name), level + 1);
      if (truncated) return;
    }
  };
  await walk(real, 0);
  const head = `${rel || "."}/ (${count} ${count === 1 ? "entry" : "entries"}${depth > 1 ? `, depth ${depth}` : ""}; dirs end with /, symlinks with @, files show bytes; (hidden) = sensitive file, readable only with the owner's approval)`;
  const foot = truncated ? `\n… (listing truncated at ${READ_TOOL_LIMITS.listEntries} entries; list a subdirectory or lower depth)` : "";
  return `${head}\n${lines.join("\n")}${foot}`;
}

// ─── 读文件 ───────────────────────────────────────────────

/** 首 8 KiB 含 NUL ⇒ 二进制，不回内容。 */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** 页尾切点：不把一个多字节 UTF-8 字符切成两半（否则页尾解码成 U+FFFD，下一页也拼不回来 —— review #4 [1]）。返回 ≤ buf.length 的字节数。 */
function utf8CharLen(lead: number): number {
  return lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
}

function utf8CutEnd(buf: Buffer): number {
  let i = buf.length - 1;
  let back = 0;
  while (i >= 0 && back < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) {
    i--;
    back++;
  }
  if (i < 0) return buf.length;
  return buf.length - i >= utf8CharLen(buf[i] ?? 0) ? buf.length : i;
}

/** 页首：调用方给了字符中间的 offset ⇒ 跳过开头的延续字节（最多 3 个），页脚如实写从哪一字节起。 */
function utf8SkipStart(buf: Buffer): number {
  let skip = 0;
  while (skip < 3 && skip < buf.length && ((buf[skip] ?? 0) & 0xc0) === 0x80) skip++;
  return skip;
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** 调用方**先** `resolvePath` 并按 `sensitive` 拿到 owner 的卡再进来（这里不重复判 —— 放行后的那一次读必须读得出；读的是解析好的 `real`，
 *  与判定用的是同一次解析）。二进制探测看**文件头** 8 KiB（不看当前页：头部有 NUL 的文件翻到后面某页也不给 —— review #1 [2]；首页比 8 KiB 短也先看头，
 *  否则 `maxBytes:1` 能把 NUL 前那个可打印字节当文本读出来 —— review #2 [1]）。`expect` = 批卡前 stat 到的文件身份：两次 readRange 都带上，
 *  open 出来的不是那份就 ESTALE（review #5 [0]）。页多读 6 字节：页首跳延续字节、页尾不够一个完整 UTF-8 字符时补成整字符（页可比 maxBytes 多 ≤ 3 字节 —— review #5 [2] / #6 [0]）。 */
export async function readFileText(fs: UnitFs, root: string, target: ResolvedPath, offsetArg: unknown, maxBytesArg: unknown, expect?: UnitFileIdent): Promise<string> {
  const { rel, real } = target;
  if (!rel) throw new ReadToolError("path is required (a file relative to the project root)", "bad_arg");
  const st = await fs.stat(real);
  if (st.isDirectory()) throw new ReadToolError(`${rel} is a directory (use staff_list_dir)`, "is_dir");
  const offset = clampInt(offsetArg, 0, 0, Number.MAX_SAFE_INTEGER);
  const want = clampInt(maxBytesArg, READ_TOOL_LIMITS.readDefaultBytes, 1, READ_TOOL_LIMITS.readMaxBytes);
  if (offset > 0 || want < BINARY_SNIFF_BYTES) {
    const head = await fs.readRange(real, 0, BINARY_SNIFF_BYTES, expect);
    if (looksBinary(head.data)) return `${rel} · binary, ${head.size} bytes; contents not shown.`;
  }
  // 多读 6 字节：页首落在字符中间最多跳 3 个延续字节，页尾补成整字符最多再要 3 个（review #5 [2] / #6 [0]）
  const page = await fs.readRange(real, offset, want + 6, expect);
  const size = page.size;
  if (offset >= size && size > 0) return `${rel} · ${size} bytes; offset ${offset} is past the end.`;
  if (looksBinary(page.data)) return `${rel} · binary, ${size} bytes; contents not shown.`;
  const skip = offset > 0 ? utf8SkipStart(page.data) : 0;
  const start = offset + skip;
  const avail = page.data.subarray(skip);
  let body = avail.subarray(0, want);
  let truncated = start + body.length < size;
  if (truncated) {
    // 截在最后一个换行处，让每一页都是整行（至少留半页，避免一行超长时页面空掉）；否则切在字符边界；页比一个字符还短就补成整字符
    const cut = body.lastIndexOf(0x0a);
    if (cut >= body.length / 2) {
      body = body.subarray(0, cut + 1);
    } else {
      const c = utf8CutEnd(body);
      body = c > 0 ? body.subarray(0, c) : avail.subarray(0, Math.min(avail.length, utf8CharLen(avail[0] ?? 0)));
    }
    truncated = start + body.length < size;
  }
  const next = start + body.length;
  const head = `${rel} · bytes ${start}–${Math.max(start, next - 1)} of ${size}${truncated ? ` (truncated; continue with offset=${next})` : size === 0 ? " (empty file)" : ""}`;
  return `${head}\n${body.toString("utf8")}`;
}

// ─── 搜索 ─────────────────────────────────────────────────

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 极简 glob → 正则：`**` 任意层、`*` 单层、`?` 单字符、`{a,b}` 选一；不含 `/` 的 glob（如 `*.ts`）匹配任意层级的文件名。 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i += 1;
        if (glob[i + 1] === "/") i += 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end > i) {
        re += `(?:${glob
          .slice(i + 1, end)
          .split(",")
          .map(escapeRe)
          .join("|")})`;
        i = end;
      } else re += "\\{";
    } else re += escapeRe(c);
  }
  return new RegExp(glob.includes("/") ? `^${re}$` : `(?:^|/)${re}$`);
}

export interface SearchArgs {
  query: string;
  path?: string;
  regex?: unknown;
  caseSensitive?: unknown;
  glob?: string;
  maxMatches?: unknown;
}

export async function searchText(fs: UnitFs, root: string, a: SearchArgs): Promise<string> {
  const query = (a.query ?? "").trim();
  if (!query) throw new ReadToolError("query is required", "bad_arg");
  const { rel, real, rootReal, sensitive, denied } = await resolvePath(fs, root, a.path ?? "");
  if (denied) throw new ReadToolError(`No such file or directory: ${rel || "."}`, "bad_path");
  if (sensitive) throw new ReadToolError(`${rel} is hidden by default (sensitive); it cannot be searched`, "hidden");
  if (!(await fs.stat(real)).isDirectory()) throw new ReadToolError(`${rel || "."} is not a directory; staff_search takes a directory path (use staff_read_file for one file)`, "not_dir");
  const maxMatches = clampInt(a.maxMatches, READ_TOOL_LIMITS.searchDefaultMatches, 1, READ_TOOL_LIMITS.searchMaxMatches);
  const glob = (a.glob ?? "").trim();
  // 控制面 deny 交给 worker 在**扫描前**按根相对路径跳过（`denyRelRe`，相对搜索目录 `real`）：被禁文件不读 / 不计数 / 不占 maxMatches 配额 ——
  // 这才断得干净。段名 excludeRe 做不到根相对（漏自定义目录名、误伤任意层同名源码）；只在引擎事后过滤又会让 denied 命中经扫描数 / 截断形成旁路、还挤占配额漏掉合法结果。
  const denyRelRe = staffSearchDenyRelRe(root, rootReal, real) ?? undefined;
  const r = await fs.search(real, {
    query,
    regex: a.regex === true || a.regex === "true",
    caseSensitive: a.caseSensitive === true || a.caseSensitive === "true",
    ...(glob ? { includeRe: globToRegExp(glob).source } : {}),
    excludeRe: SENSITIVE_SEGMENT_RE.source,
    ...(denyRelRe ? { denyRelRe } : {}),
    maxMatches,
    maxFileBytes: READ_TOOL_LIMITS.searchFileMaxBytes,
    timeMs: READ_TOOL_LIMITS.searchTimeMs,
  });
  // 兜底：worker 已按根相对 deny 跳过被禁文件；这里再按同一权威滤一道（防软链解析后的目标等极端情形）。到这里被禁命中已不在 r.matches 里，`r.truncated` / filesScanned 只反映放行内容。
  const matches = r.matches.filter((m) => !staffControlDenied(root, rootReal, join(real, m.path)));
  const prefix = rel ? `${rel}/` : "";
  const lines = matches.map((m) => `${prefix}${m.path}:${m.line}: ${m.text}`);
  const head = `${matches.length} match${matches.length === 1 ? "" : "es"} for ${a.regex === true || a.regex === "true" ? `/${query}/` : JSON.stringify(query)} in ${rel || "."}/${glob ? ` (glob ${glob})` : ""} · ${r.filesScanned} files scanned, ${r.filesSkipped} skipped (binary / >2 MiB / hidden)`;
  const foot =
    r.truncated === "matches"
      ? `\n… (stopped at ${maxMatches} matches${maxMatches < READ_TOOL_LIMITS.searchMaxMatches ? `; raise maxMatches up to ${READ_TOOL_LIMITS.searchMaxMatches}` : ""} or narrow the query / path / glob)`
      : r.truncated === "time"
        ? `\n… (stopped after ${READ_TOOL_LIMITS.searchTimeMs / 1000}s; narrow the path or glob)`
        : "";
  return `${head}${lines.length ? `\n${lines.join("\n")}` : "\n(no matches)"}${foot}`;
}

// ─── git ──────────────────────────────────────────────────

const REV_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}-]*$/;

export interface GitArgs {
  op: string;
  rev?: string;
  path?: string;
  limit?: unknown;
  startLine?: unknown;
  endLine?: unknown;
}

function capOutput(out: string): string {
  if (Buffer.byteLength(out) <= READ_TOOL_LIMITS.gitOutputBytes) return out;
  return `${Buffer.from(out).subarray(0, READ_TOOL_LIMITS.gitOutputBytes).toString("utf8")}\n… (output truncated at ${READ_TOOL_LIMITS.gitOutputBytes / 1024} KiB; pass a path or a narrower range)`;
}

/** 没有通配符 / `:(magic)` 前缀的 pathspec 才收；再加 `--literal-pathspecs` 让 git 把它当字面路径（`*` / `:(glob)**` 这类会展开到整仓含隐藏文件 —— review #1 [1]）。 */
const PATHSPEC_BAD_RE = /[*?[\]]|^:/;

/** log / show / blame，只读、限量。`rev` 白名单字符且不以 `-` 开头（不能变成开关），log 放进 argv 时前面再加 `--end-of-options`（T298：不只靠这一条正则；show 已先 `rev-parse --verify --end-of-options` 钉成 sha。
 *  blame 只靠正则：git 2.54 的 blame 把 `--end-of-options <rev> -- <path>` 里的路径当成第二个 rev，报 bad revision）；`path` 走同一套词法包含、字面 pathspec、放在 `--` 之后；隐藏路径直接拒；
 *  show 带 path 时先 `--name-only` 预检那个 pathspec 在该提交里盖到的文件 —— 目录 path 会展开到底下的隐藏文件，盖到就拒；预检与出 patch 是两次 git 调用，
 *  所以先 `rev-parse --verify` 把 rev 钉成提交 sha、两次都用它（`HEAD` / 分支名这类活引用在两次之间前进不会让预检失效 —— review #2 [0]）；预检用 `-z` 拿原始路径，
 *  不吃 core.quotePath 的 C 风格引号（review #3 [0]）。 */
export async function gitHistory(projectId: string, root: string, a: GitArgs): Promise<string> {
  const op = (a.op ?? "").trim();
  const rev = (a.rev ?? "").trim();
  if (rev && !REV_RE.test(rev)) throw new ReadToolError(`rev "${rev}" is not accepted (letters, digits, . _ / ~ ^ @ { } - only; must not start with -)`, "bad_rev");
  let rel = "";
  if ((a.path ?? "").trim()) {
    const raw = a.path!.trim();
    if (PATHSPEC_BAD_RE.test(raw)) throw new ReadToolError(`path "${raw}" is not accepted: pass one exact file or directory path (no wildcards, no ":(magic)" pathspecs)`, "bad_path");
    rel = containLexical(root, raw).rel;
    if (!rel) throw new ReadToolError("path must name a file or directory inside the project, not the root", "bad_arg");
    if (isSensitivePath(rel)) throw new ReadToolError(`${rel} is hidden by default (sensitive); its history cannot be shown`, "hidden");
    // 控制面 deny：git pathspec 无 realpath，用自洽的 resolve(root) 既作 root 又作 rootReal（主项目仓根非软链），覆盖 config.json / data / backups / logs / staff / *.db / .git。
    if (staffControlDenied(root, resolve(root), resolve(root, rel))) throw new ReadToolError(`No such file or directory: ${rel}`, "bad_path");
  }
  const ctx = { projectId };
  let out: string;
  try {
    switch (op) {
      case "log": {
        const n = clampInt(a.limit, READ_TOOL_LIMITS.gitLogDefault, 1, READ_TOOL_LIMITS.gitLogMax);
        out = await gitExec(ctx, root, ["--literal-pathspecs", "log", "--no-color", "--date=short", `-n${n}`, "--format=%h %ad %an %s", ...(rev ? ["--end-of-options", rev] : []), "--", ...(rel ? [rel] : [])]);
        if (!out.trim()) out = "(no commits)";
        break;
      }
      case "show": {
        // 带 path ⇒ 那个路径在该提交里的 patch；不带 ⇒ 只给 --stat（整提交的 patch 可能巨大，也可能带进未被隐藏规则盖住的东西）
        const target = rev || "HEAD";
        const pinned = (await gitExec(ctx, root, ["rev-parse", "--verify", "--end-of-options", `${target}^{commit}`])).trim();
        if (!/^[0-9a-f]{40,64}$/.test(pinned)) throw new ReadToolError(`rev "${target}" does not name a commit`, "bad_rev");
        if (rel) {
          // -z ⇒ NUL 分隔的原始路径：缺省 core.quotePath 会把非 ASCII 路径写成 C 风格带引号（"src/\351\205\215/KEYS.md"），按行切出来的末段是 `KEYS.md"`，敏感规则认不出（review #3 [0]）
          const touched = (await gitExec(ctx, root, ["--literal-pathspecs", "show", "--no-color", "--format=", "--name-only", "-z", pinned, "--", rel]))
            .split("\0")
            .map((s) => s.replace(/^\n+/, ""))
            .filter(Boolean);
          const hiddenTouched = touched.filter((f) => isSensitivePath(f) || staffControlDenied(root, resolve(root), resolve(root, f)));
          if (hiddenTouched.length) {
            throw new ReadToolError(
              `${rel} covers ${hiddenTouched.length} hidden (sensitive) file${hiddenTouched.length === 1 ? "" : "s"} in ${target} @ ${pinned.slice(0, 12)} (e.g. ${hiddenTouched[0]}); pass a specific non-sensitive file path`,
              "hidden",
            );
          }
        }
        const args = ["--literal-pathspecs", "show", "--no-color", "--no-ext-diff", "--no-textconv", "--date=short", "--format=%H%n%an <%ae> · %ad%n%n%s%n%n%b", "--stat=80"];
        if (rel) args.push("--patch");
        args.push(pinned, "--");
        if (rel) args.push(rel);
        out = await gitExec(ctx, root, args);
        break;
      }
      case "blame": {
        if (!rel) throw new ReadToolError("blame needs a file path", "bad_arg");
        const start = clampInt(a.startLine, 0, 0, Number.MAX_SAFE_INTEGER);
        let end = clampInt(a.endLine, 0, 0, Number.MAX_SAFE_INTEGER);
        const args = ["--literal-pathspecs", "blame", "--date=short"];
        if (start > 0) {
          if (end < start) end = start + READ_TOOL_LIMITS.gitBlameLines - 1;
          end = Math.min(end, start + READ_TOOL_LIMITS.gitBlameLines - 1);
          args.push(`-L${start},${end}`);
        }
        if (rev) args.push(rev);
        args.push("--", rel);
        out = (await gitExec(ctx, root, args)).trimEnd();
        if (start === 0) {
          const lines = out.split("\n");
          if (lines.length > READ_TOOL_LIMITS.gitBlameLines + 1) {
            out = `${lines.slice(0, READ_TOOL_LIMITS.gitBlameLines).join("\n")}\n… (blame truncated at ${READ_TOOL_LIMITS.gitBlameLines} lines; pass startLine/endLine)`;
          }
        }
        break;
      }
      default:
        throw new ReadToolError(`op must be log, show or blame (got ${JSON.stringify(op)})`, "bad_arg");
    }
  } catch (err) {
    if (err instanceof ReadToolError) throw err;
    return `git ${op} failed: ${describeGitFailure(err).slice(0, 600)}`;
  }
  return capOutput(out.trimEnd());
}

/** 把缝 / 助手抛的 errno 与这里的 ReadToolError 翻成一句给模型的话（不泄内部绝对路径以外的东西 —— 路径本来就是它传的）。 */
export function describeReadToolError(err: unknown, rel: string): string {
  if (err instanceof ReadToolError) return err.message;
  if (isUnitFsAbsent(err)) return `No such file or directory: ${rel || "."}`;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return `Not readable (${code}): ${rel || "."} — it resolves outside the project, or the unit identity cannot read it.`;
  if (code === "ESTALE" || code === "ELOOP") return `${rel} changed while the approval card was open (it is no longer the file the owner approved); ask again if they still want it read.`;
  if (code === "EISDIR") return `${rel} is a directory (use staff_list_dir)`;
  if (code === "ENOTDIR") return `${rel} is not a directory`;
  if (code === "EINVAL") return `Invalid argument: ${(err as Error).message}`;
  // 5-2 · 一层目录的清单超过一帧（接入端回 E2BIG）：原文点名的是接入端内部的 op，席位手里没有 —— 这里说它真能做的
  if (code === "E2BIG") return `${rel || "."} (or a directory under it) has too many entries to list in one reply — list a subdirectory or lower the depth, or search it with staff_search (a glob narrows the files).`;
  return `Read failed: ${err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300)}`;
}
