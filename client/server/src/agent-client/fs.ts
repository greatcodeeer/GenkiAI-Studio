/**
 * 经接入端碰单元目录树（PROTOCOL §4.2）：`AgentFs` 实现 `units/fs.ts` 的 `UnitFs`，把每次调用翻成一帧 `fs.<op>`
 *（分块 4 MiB、errno 原样装回 `UnitFsError`、watch 按 id 分发、hash / search 的路径回译）。1-5 起它是 `unitFsFor` 给单元路径的
 * 唯一实现 —— Studio 不再自己起 unit-helper，助手由接入端按根名选身份起。
 *
 * 线上只说**根的名字 + 相对路径**（威胁模型 S1 / B1）：`root` = `projects/<id>` 这类名字，`path` 一律相对。
 * 调用方手里是绝对路径（52 处调用方不动），所以构造时可以给 `base` = 这个根在 Studio 视角下的绝对目录：
 * 绝对路径按它词法换成相对路径（出根即 EACCES，接入端那边还会再拒一次）；工作机回来的路径（realpath）再按它接回去。
 * 绝对路径 → 根名的映射只有一份，在 `units/fs.ts` 的 `routeUnitPath`（与 Studio 配置的根放在一起）。
 * `top/<种类>`（projects / staff / shared / uploads 四个根本身）只许直属条目：构造时给 `topLevel`，更深的路径本端 EACCES、一帧不发（接入端再拒一次）。
 *
 * 2-5（威胁模型 §4 第 4 步、S5）：工作机的每一份回执逐字段验过才用 —— 形状不对 ⇒ `EBADFRAME`（记在链路的 `badReplies` 上），不让一个
 * TypeError 迟一步在调用方手里炸开；`fs.read` 回的字节不许多于这次要的 `length`（E2BIG），`readFile` 整份累计不超过 `READ_FILE_MAX_BYTES`
 *（接入端一直不报 eof 就会让 Studio 无限攒）。
 */
import { randomBytes } from "node:crypto";
import { isAbsolute, join, normalize, posix, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { FS_ROOT_RE, FS_WATCH_OVERFLOW, fsTopPathAllowed, type FsOp } from "@genkiai-studio/shared/agent-protocol";
import { UnitFsError, isUnitFsAbsent } from "../units/fs-error.js";
import type { UnitDirStat, UnitDirent, UnitDirentStat, UnitFileIdent, UnitFileKind, UnitFs, UnitHash, UnitSearchOpts, UnitSearchResult, UnitStat, UnitWatcher, UnitWriteOpts } from "../units/fs.js";
import { agentRelinker } from "./boot.js";
import { watchRoute, type AgentLinkHost } from "./link-host.js";

/** 单次 read / write 的分块（助手单条上限 8 MiB，base64 与 JSON 包装留余量）。 */
const CHUNK = 4 * 1024 * 1024;
/**
 * 2-5 · `readFile`（整份读进内存）经接入端累计的上限：调用方读的都是文档 / 配置 / 清单（大文件走 `readStream`，按消费方的节奏拉）。
 * 超了 ⇒ E2BIG —— 接入端一直不报 eof、每块都回满，从前这里会一直攒下去。
 */
export const READ_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** 流式读的分块。 */
const STREAM_CHUNK = 1024 * 1024;
/** search 在助手里按 `timeMs` 自己收手；帧的等待上限在它之上留余量。 */
const SEARCH_DEFAULT_MS = 10_000;
const SEARCH_MARGIN_MS = 15_000;

/** 链路来源：固定的一条，或每次调用现取（重连后换了新链路，缓存着的 AgentFs 不必重建）。取值函数可以返回空、也可以直接抛
 *（`agentLinkFor` 连不上就当场抛 EUNREACHABLE）—— 两种都收成同一个 `UnitFsError`。 */
export type LinkSource = AgentLinkHost | (() => AgentLinkHost | null | undefined);

function insideLexical(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 与 node 的 errno 错误同形：`code` 原样、message 形如 `ENOENT: …, '<path>'`。 */
function toUnitFsError(err: unknown, path?: string): UnitFsError {
  if (err instanceof UnitFsError) return err;
  const code = typeof (err as { code?: unknown })?.code === "string" ? ((err as { code: string }).code) : "EIO";
  let message = err instanceof Error ? err.message : String(err);
  if (!message.startsWith(`${code}:`)) message = `${code}: ${message}`;
  if (path && !message.includes("'")) message += `, '${path}'`;
  return new UnitFsError(message, code, path);
}

/** stat 的读数 → 缝上的 `UnitStat`（经接入端的回执与平台直碰的 node Stats 共用这一份，units/fs.ts `statOf`）。 */
export function shapeStat(s: { kind: UnitFileKind; size: number; dev: number; ino: number; mode: number; mtimeMs: number; ctimeMs: number; birthtimeMs: number; uid?: number }): UnitStat {
  return { ...s, isFile: () => s.kind === "file", isDirectory: () => s.kind === "dir", isSymbolicLink: () => s.kind === "link" };
}

export function shapeDirent(name: string, kind: UnitFileKind): UnitDirent {
  return { name, kind, isFile: () => kind === "file", isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "link" };
}

// ─── 回执的收件判据（2-5）：工作机送来的字段一律当不可信输入 ───────────────────

const KINDS: ReadonlySet<unknown> = new Set(["file", "dir", "link", "other"]);
const STAT_NUMS = ["size", "dev", "ino", "mode", "mtimeMs", "ctimeMs", "birthtimeMs"] as const;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** 一份 stat（`stat` / `lstat` 的回执，`readdirStat` 的每一项）：kind 在表里、七个数字都是有限数；否则 null。 */
function statFromWire(v: unknown): UnitStat | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!KINDS.has(o["kind"]) || !STAT_NUMS.every((k) => isNum(o[k]))) return null;
  const n = (k: (typeof STAT_NUMS)[number]) => o[k] as number;
  return shapeStat({ kind: o["kind"] as UnitFileKind, size: n("size"), dev: n("dev"), ino: n("ino"), mode: n("mode"), mtimeMs: n("mtimeMs"), ctimeMs: n("ctimeMs"), birthtimeMs: n("birthtimeMs") });
}
/** 目录项名：一段、非空、不是 `.` / `..`、不含分隔符与 NUL。 */
function isEntryName(v: unknown): v is string {
  return typeof v === "string" && v !== "" && v !== "." && v !== ".." && !v.includes("/") && !v.includes("\0");
}
const SHA256_RE = /^[0-9a-f]{64}$/;
/** fs.hash 一次交多少条路径（请求有界：路径到不了 PATH_MAX 4096 字节 ⇒ 一窗至多约 4 MiB，在一帧 16 MiB 之内）。 */
const HASH_WINDOW = 1024;
/** fs.hash 总请求数的顶按每页至少这么多条算：诚实的接入端只在一帧满时才分页（一条结果几百字节 ⇒ 一页上万条），64 是给最长路径留的余量。 */
const HASH_MIN_PAGE = 64;

function randomSuffix(): string {
  return randomBytes(6).toString("base64url").replace(/[^A-Za-z0-9]/g, "x").slice(0, 6);
}

export interface AgentFsOptions {
  /** 这是 `top/<种类>`：只许根本身、直属条目与 `.trash/<条目>`（`fsTopPathAllowed`）。 */
  topLevel?: boolean;
}

export class AgentFs implements UnitFs {
  /** 以谁的身份碰由接入端定（PROTOCOL §4.2）；这里只标出「经接入端」，非 null 即「不是平台直碰」。 */
  readonly user: string;
  private readonly base: string | null;
  private readonly topLevel: boolean;

  constructor(
    private readonly source: LinkSource,
    readonly rootName: string,
    base?: string | null,
    opts: AgentFsOptions = {},
  ) {
    if (!FS_ROOT_RE.test(rootName)) throw new UnitFsError(`bad unit root name ${JSON.stringify(rootName)}`, "EINVAL");
    this.base = base ? resolve(base) : null;
    this.user = `agent:${rootName}`;
    this.topLevel = !!opts.topLevel;
  }

  // ─── 路径 ─────────────────────────────────────────────────────────────

  /** 调用方的路径 → 线上的相对路径（posix 分隔）。绝对路径要有 base 且落在它里面；相对路径不许出根。 */
  private rel(p: string): string {
    let r: string;
    if (isAbsolute(p)) {
      const abs = resolve(p);
      if (!this.base || !insideLexical(this.base, abs)) throw new UnitFsError(`path ${abs} is outside unit root ${this.base ?? this.rootName}`, "EACCES", abs);
      r = relative(this.base, abs);
    } else {
      r = normalize(p);
      if (r === ".." || r.startsWith(`..${sep}`)) throw new UnitFsError(`path ${p} escapes unit root ${this.rootName}`, "EACCES", p);
    }
    r = r.split(sep).join("/");
    const out = r === "" || r === "." ? "." : r;
    if (this.topLevel && !fsTopPathAllowed(out)) {
      throw new UnitFsError(`${p}: only the root itself, its direct entries and .trash/<entry> are reachable through ${this.rootName} (inside an entry belongs to that entry's own root)`, "EACCES", p);
    }
    return out;
  }

  /** 线上的相对路径 → 调用方的形态（有 base 接成绝对路径）。 */
  private out(rel: string): string {
    return this.base ? join(this.base, rel) : rel;
  }

  /** 工作机回来的路径（realpath）：相对 ⇒ 接回 base；绝对 ⇒ 只收落在 base 里的（母舰两边路径一致），否则 EACCES（S1）。 */
  private fromAgent(p: string, asked: string): string {
    if (!isAbsolute(p)) {
      const r = posix.normalize(p);
      if (r === ".." || r.startsWith("../")) throw new UnitFsError(`agent returned a path outside unit root: ${p}`, "EACCES", asked);
      return this.out(r);
    }
    if (this.base && insideLexical(this.base, resolve(p))) return resolve(p);
    throw new UnitFsError(`agent returned an absolute path outside unit root ${this.rootName}`, "EACCES", asked);
  }

  // ─── 一帧 ─────────────────────────────────────────────────────────────

  /**
   * 接入端的失败原样装回 UnitFsError（errno 不改）。`EUNREACHABLE` 只来自链路本身（没有活链路 / 链路关了：FrameLink 的 closedCode），
   * 结果类别只由 `linkOutcomeOf` 判（child.ts）—— 接入端拒了一个 op 从不收成「连不上」。例如 ENXIO（那台机器上**没配**这个根）是一条持久的
   * 配置错、链路好好的：照原码抛（exists() 不把它读成「不在」、Verify 记真失败、cron 记失败），不许被当成一次掉线藏起来。
   */
  private async call(op: FsOp, params: Record<string, unknown>, path?: string, timeoutMs?: number): Promise<Record<string, unknown>> {
    try {
      return await this.link(path).request(`fs.${op}`, { root: this.rootName, ...params }, timeoutMs);
    } catch (err) {
      throw toUnitFsError(err, path);
    }
  }

  /** 2-5 · 回执形状 / 大小不对：记在链路上（`noteBadReply`；链路已经不在就只回错误），回一个带码的错误给调用方。 */
  private badReply(op: FsOp, path: string | undefined, why: string, code: "EBADFRAME" | "E2BIG" = "EBADFRAME"): UnitFsError {
    this.noteBad(op, path, why);
    return new UnitFsError(`${code}: agent sent a bad fs.${op} reply for ${this.rootName} (${why})${path ? `, '${path}'` : ""}`, code, path);
  }

  private noteBad(op: FsOp, path: string | undefined, why: string): void {
    let link: AgentLinkHost;
    try {
      link = this.link(path);
    } catch {
      return; // 链路已经不在：没处记
    }
    link.noteBadReply(`fs.${op}`, why);
  }

  /** `fs.read` 回执 → 字节：`data` 是串、解开后不多于这次要的 `length`（2-5）；`eof` 只认 true。 */
  private readReply(r: Record<string, unknown>, length: number, path: string): { data: Buffer; eof: boolean } {
    if (typeof r["data"] !== "string") throw this.badReply("read", path, "data is not a string");
    const data = Buffer.from(r["data"], "base64");
    if (data.length > length) throw this.badReply("read", path, `returned ${data.length} bytes for a ${length}-byte read`, "E2BIG");
    return { data, eof: r["eof"] === true };
  }

  /** 此刻的链路；没有 / 取值函数抛（没起接入端面、本机接入端没连上）⇒ `UnitFsError`，errno 照取值函数给的（缺省 EUNREACHABLE）。不排队（PROTOCOL §5）。 */
  private link(path?: string): AgentLinkHost {
    let link: AgentLinkHost | null | undefined;
    try {
      link = typeof this.source === "function" ? this.source() : this.source;
    } catch (err) {
      // agentLinkFor 抛的是带 code 的 LinkError；没有 code 的抛法一律按「连不上」算
      const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "EUNREACHABLE";
      throw toUnitFsError(Object.assign(new Error(err instanceof Error ? err.message : String(err)), { code }), path);
    }
    if (!link) throw new UnitFsError(`EUNREACHABLE: agent for ${this.rootName} is not connected${path ? `, '${path}'` : ""}`, "EUNREACHABLE", path);
    return link;
  }

  // ─── UnitFs ───────────────────────────────────────────────────────────

  async stat(p: string): Promise<UnitStat> {
    const st = statFromWire((await this.call("stat", { path: this.rel(p) }, p))["stat"]);
    if (!st) throw this.badReply("stat", p, "stat shape");
    return st;
  }
  async lstat(p: string): Promise<UnitStat> {
    const st = statFromWire((await this.call("lstat", { path: this.rel(p) }, p))["stat"]);
    if (!st) throw this.badReply("lstat", p, "stat shape");
    return st;
  }
  async readdir(p: string): Promise<UnitDirent[]> {
    const r = await this.call("readdir", { path: this.rel(p) }, p);
    if (!Array.isArray(r["entries"])) throw this.badReply("readdir", p, "entries is not an array");
    // 条目逐个验：名字是一段、kind 在表里；不合的那一条不进结果、记在链路上（与 readdirStat 同口径）
    const out = (r["entries"] as unknown[]).flatMap((d) => {
      const e = d as Record<string, unknown> | null;
      return e && isEntryName(e["name"]) && KINDS.has(e["kind"]) ? [shapeDirent(e["name"], e["kind"] as UnitFileKind)] : [];
    });
    const dropped = (r["entries"] as unknown[]).length - out.length;
    if (dropped > 0) this.noteBad("readdir", p, `${dropped} malformed entr${dropped === 1 ? "y" : "ies"} dropped`);
    return out;
  }
  /** 一层目录 + 每项 lstat，一帧（5-2：接入端总是随发布一起走，没有「老接入端逐项 lstat」那条退路了）。 */
  async readdirStat(p: string): Promise<UnitDirStat> {
    const rel = this.rel(p);
    const r = await this.call("readdirStat", { path: rel }, p);
    if (!Array.isArray(r["entries"])) throw this.badReply("readdirStat", p, "entries is not an array");
    const entries: UnitDirentStat[] = [];
    for (const e of r["entries"] as unknown[]) {
      // 工作机送来的每一条都当不可信输入（威胁模型 §4 第 4 步）：名字必须是一段、kind 在表里、数字字段是有限数；不合的那一条不进结果、记在链路上
      const name = (e as Record<string, unknown> | null)?.["name"];
      const st = statFromWire(e);
      if (!isEntryName(name) || !st) continue;
      entries.push({ ...shapeDirent(name, st.kind), stat: st });
    }
    const dropped = (r["entries"] as unknown[]).length - entries.length;
    if (dropped > 0) this.noteBad("readdirStat", p, `${dropped} malformed entr${dropped === 1 ? "y" : "ies"} dropped`);
    return { entries, truncated: r["truncated"] === true };
  }
  async readlink(p: string): Promise<string> {
    const r = await this.call("readlink", { path: this.rel(p) }, p);
    if (typeof r["target"] !== "string") throw this.badReply("readlink", p, "target is not a string");
    return r["target"];
  }
  async realpath(p: string): Promise<string> {
    const r = await this.call("realpath", { path: this.rel(p) }, p);
    if (typeof r["real"] !== "string") throw this.badReply("realpath", p, "real is not a string");
    return this.fromAgent(r["real"], p);
  }
  readFile(p: string): Promise<Buffer>;
  readFile(p: string, encoding: BufferEncoding): Promise<string>;
  async readFile(p: string, encoding?: BufferEncoding): Promise<Buffer | string> {
    const rel = this.rel(p);
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const { data: buf, eof } = this.readReply(await this.call("read", { path: rel, offset, length: CHUNK }, p), CHUNK, p);
      chunks.push(buf);
      offset += buf.length;
      if (eof || buf.length === 0) break;
      if (offset >= READ_FILE_MAX_BYTES) throw new UnitFsError(`E2BIG: ${p} is larger than ${READ_FILE_MAX_BYTES} bytes — readFile holds the whole file in memory; use readStream`, "E2BIG", p);
    }
    const body = Buffer.concat(chunks);
    return encoding ? body.toString(encoding) : body;
  }
  async readRange(p: string, offset: number, length: number, expect?: UnitFileIdent): Promise<{ data: Buffer; size: number }> {
    const want = Math.max(1, Math.min(length, CHUNK));
    const r = await this.call("read", { path: this.rel(p), offset: Math.max(0, offset), length: want, ...(expect ? { expectDev: expect.dev, expectIno: expect.ino } : {}) }, p);
    const { data } = this.readReply(r, want, p);
    if (!isNum(r["size"]) || r["size"] < 0) throw this.badReply("read", p, "size is not a non-negative number");
    return { data, size: r["size"] };
  }
  async search(dir: string, opts: UnitSearchOpts): Promise<UnitSearchResult> {
    const rel = this.rel(dir);
    const r = await this.call("search", { path: rel, ...opts }, dir, (opts.timeMs ?? SEARCH_DEFAULT_MS) + SEARCH_MARGIN_MS);
    if (!Array.isArray(r["matches"])) throw this.badReply("search", dir, "matches is not an array");
    // 条目逐个验（path / text 是串、line 是有限数），不合的不进结果；助手回的 path 相对单元根，对外统一成相对搜索目录
    const raw = (r["matches"] as unknown[]).filter((m): m is { path: string; line: number; text: string } => {
      const o = m as Record<string, unknown> | null;
      return !!o && typeof o["path"] === "string" && typeof o["text"] === "string" && isNum(o["line"]);
    });
    const base = rel === "." ? "" : rel;
    return {
      matches: raw.map((m) => ({ path: base ? posix.relative(base, m.path) : m.path, line: m.line, text: m.text })),
      filesScanned: Number(r["filesScanned"]) || 0,
      filesSkipped: Number(r["filesSkipped"]) || 0,
      truncated: r["truncated"] === "matches" || r["truncated"] === "time" ? r["truncated"] : null,
    };
  }
  private async put(p: string, data: string | Uint8Array, append: boolean, mode?: number, exclusive = false): Promise<void> {
    const rel = this.rel(p);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const m = mode !== undefined ? { mode } : {};
    // 独占只挂在首块上（`wx` 建出文件），续块照常追加
    const x = exclusive ? { exclusive: true } : {};
    if (buf.length === 0) {
      await this.call("write", { path: rel, data: "", append, ...m, ...x }, p);
      return;
    }
    for (let off = 0; off < buf.length; off += CHUNK) {
      const slice = buf.subarray(off, Math.min(off + CHUNK, buf.length));
      await this.call("write", { path: rel, data: slice.toString("base64"), append: append || off > 0, ...m, ...(off === 0 ? x : {}) }, p);
    }
  }
  writeFile(p: string, data: string | Uint8Array, opts?: UnitWriteOpts): Promise<void> {
    return this.put(p, data, false, opts?.mode, !!opts?.exclusive);
  }
  appendFile(p: string, data: string | Uint8Array, opts?: { mode?: number }): Promise<void> {
    return this.put(p, data, true, opts?.mode);
  }
  async mkdir(p: string, opts?: { recursive?: boolean; mode?: number }): Promise<void> {
    await this.call("mkdir", { path: this.rel(p), recursive: !!opts?.recursive, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) }, p);
  }
  async mkdtemp(prefix: string): Promise<string> {
    for (let i = 0; i < 16; i++) {
      const candidate = `${prefix}${randomSuffix()}`;
      try {
        await this.mkdir(candidate, { mode: 0o700 });
        return candidate;
      } catch (err) {
        if ((err as UnitFsError).code !== "EEXIST") throw err;
      }
    }
    throw new UnitFsError(`mkdtemp: could not find a free name for ${prefix}`, "EEXIST", prefix);
  }
  async rm(p: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> {
    await this.call("rm", { path: this.rel(p), recursive: !!opts?.recursive, force: !!opts?.force }, p);
  }
  async rename(from: string, to: string): Promise<void> {
    // 帧的形状要求每个 fs 帧都有 `path`：rename 放源路径；助手认的是 from / to
    const relFrom = this.rel(from);
    await this.call("rename", { path: relFrom, from: relFrom, to: this.rel(to) }, from);
  }
  async chmod(p: string, mode: number): Promise<void> {
    await this.call("chmod", { path: this.rel(p), mode }, p);
  }
  async exists(p: string): Promise<boolean> {
    try {
      await this.stat(p);
      return true;
    } catch (err) {
      if (isUnitFsAbsent(err)) return false;
      throw err;
    }
  }
  async hash(paths: readonly string[]): Promise<UnitHash[]> {
    // 结果按入参顺序、一一对应（本端就拒的出根路径占位 error；其余交接入端批量算）
    const out: UnitHash[] = new Array(paths.length);
    const rels: string[] = [];
    const slots: number[] = [];
    paths.forEach((p, i) => {
      try {
        rels.push(this.rel(p));
        slots.push(i);
      } catch (err) {
        out[i] = { path: p, error: (err as UnitFsError).code ?? "EACCES", message: (err as Error).message };
      }
    });
    if (rels.length) {
      // 5-2 · 回复有界（接入端按帧预算分页：`{results, next}` = 前 next 条的结果，剩下的从 paths[next] 起再问）—— 分页在这里一处，调用方
      // （Verify 指纹 …）照旧一次交全部路径。每次只交一窗（HASH_WINDOW 条）：请求有界，坏接入端每次只认 1 条也只是线性的字节量。
      // 游标当不可信输入：必须前进（≥ 1）、不越界、条数对得上；总请求数有顶 ceil(n / HASH_MIN_PAGE) —— 诚实的接入端一窗一页（它的页只在一帧
      // 16 MiB 满时才断，远大于一窗），过了顶 = 它在一条一条地拖，整次作废
      const results: unknown[] = [];
      let requests = Math.ceil(rels.length / HASH_MIN_PAGE);
      for (let from = 0; from < rels.length; ) {
        if (requests-- === 0) throw this.badReply("hash", undefined, `more than ${Math.ceil(rels.length / HASH_MIN_PAGE)} pages for ${rels.length} paths`);
        const window = rels.slice(from, from + HASH_WINDOW);
        const r = await this.call("hash", { path: ".", paths: window });
        if (!Array.isArray(r["results"])) throw this.badReply("hash", undefined, "results is not an array");
        const got = r["results"] as unknown[];
        const next = r["next"] ?? window.length;
        if (!Number.isInteger(next) || (next as number) < 1 || (next as number) > window.length || got.length !== next) throw this.badReply("hash", undefined, "next cursor out of range");
        results.push(...got);
        from += next as number;
      }
      slots.forEach((slot, j) => {
        // 逐项验：error 是串，或 kind 在表里（file / link 还要 execBits 是数、link 是串或 null、sha256 是 64 位十六进制）；不合 ⇒ 这一项记 EBADFRAME
        const item = results[j] as Record<string, unknown>;
        const abs = paths[slot]!;
        const link = item?.["link"];
        if (typeof item?.["error"] === "string" && item["error"]) out[slot] = { path: abs, error: item["error"], message: String(item["message"] ?? "") };
        else if (item?.["kind"] === "other") out[slot] = { path: abs, kind: "other" };
        else if ((item?.["kind"] === "file" || item?.["kind"] === "link") && isNum(item["execBits"]) && (link === null || typeof link === "string") && SHA256_RE.test(String(item["sha256"]))) {
          out[slot] = { path: abs, kind: item["kind"], execBits: item["execBits"], link, sha256: String(item["sha256"]) };
        } else out[slot] = { path: abs, error: "EBADFRAME", message: this.badReply("hash", abs, "hash result shape").message };
      });
    }
    return out;
  }
  /** 分块拉 `read`；带 `expect` ⇒ 每一块都让接入端末段不跟链接打开、按 fd 核对身份（与 readRange 同一组字段）—— 流到一半同名换成别的文件也断在 ESTALE。 */
  readStream(p: string, expect?: UnitFileIdent): Readable {
    let rel: string;
    try {
      rel = this.rel(p);
    } catch (err) {
      const r = new Readable({ read() {} });
      process.nextTick(() => r.destroy(err as Error));
      return r;
    }
    const ident = expect ? { expectDev: expect.dev, expectIno: expect.ino } : {};
    let offset = 0;
    let done = false;
    let inflight = false;
    const stream: Readable = new Readable({
      read: () => {
        if (done || inflight) return;
        inflight = true;
        this.call("read", { path: rel, offset, length: STREAM_CHUNK, ...ident }, p).then(
          (r) => {
            inflight = false;
            if (done) return;
            let buf: Buffer;
            let eof: boolean;
            try {
              ({ data: buf, eof } = this.readReply(r, STREAM_CHUNK, p));
            } catch (err) {
              done = true;
              return void stream.destroy(err as Error);
            }
            offset += buf.length;
            if (eof || buf.length === 0) {
              done = true;
              if (buf.length) stream.push(buf);
              stream.push(null);
            } else {
              stream.push(buf);
            }
          },
          (err: Error) => {
            inflight = false;
            stream.destroy(err);
          },
        );
      },
    });
    return stream;
  }
  writeStream(p: string, opts?: { append?: boolean; mode?: number; exclusive?: boolean }): Writable {
    let rel: string;
    try {
      rel = this.rel(p);
    } catch (err) {
      const w = new Writable({ write(_c, _e, cb) { cb(err as Error); } });
      process.nextTick(() => w.destroy(err as Error));
      return w;
    }
    let first = true;
    const append0 = !!opts?.append;
    const exclusive = !!opts?.exclusive && !append0;
    const m = opts?.mode !== undefined ? { mode: opts.mode } : {};
    const send = (data: Buffer, cb: (err?: Error | null) => void) => {
      const append = append0 || !first;
      // 独占只挂在首块上：`wx` 建出文件（已有 ⇒ EEXIST，流以这个错误结束），之后的块追加
      const x = exclusive && first ? { exclusive: true } : {};
      first = false;
      this.call("write", { path: rel, data: data.toString("base64"), append, ...m, ...x }, p).then(() => cb(), (err: Error) => cb(err));
    };
    return new Writable({
      write: (chunk: Buffer | string, _enc, cb) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (buf.length <= CHUNK) return send(buf, cb);
        const parts: Buffer[] = [];
        for (let off = 0; off < buf.length; off += CHUNK) parts.push(buf.subarray(off, Math.min(off + CHUNK, buf.length)));
        const next = (i: number) => (i >= parts.length ? cb() : send(parts[i]!, (err) => (err ? cb(err) : next(i + 1))));
        next(0);
      },
      final: (cb) => {
        // 一个字节都没写过的空流：仍按 truncate 语义建（或清空）文件
        if (first && !append0) return send(Buffer.alloc(0), cb);
        cb();
      },
    });
  }
  /**
   * 目录级 watch。watch id 以回执为准：接入端可能自己分配（跨助手全局唯一），也可能照用我们送去的那个 ——
   * 所以回执之前不按任何 id 订阅（两套 id 空间会撞），回执前先到的事件由链路层留住、订阅时补发。
   * 事件在接入端已按窗口合并（3-3）；`event === FS_WATCH_OVERFLOW`（filename 为 null）= 这里有变化没送到，按整目录重扫。
   * **跨链路（3-3）**：链路来源是「此刻的链路」（取值函数 —— `unitFsFor` 给的都是）且这个进程起了接入端面（`agentRelinker`，与句柄跨链路接回
   * 同一个口子）⇒ 链路断了 watch 不结束：同一台机器的新链路一上来就重发 `fs.watch`，建好后给订阅者补一个溢出标记（断线期间的变化没人看见）。
   * 重建撞上真失败（目录没了、没权限 …）才走 `onError`；新链路又断了（EUNREACHABLE）接着等下一条。起 watch 那一刻就没有链路（工作机恰好断着）
   * 同一条路：不抛、等链路来（建好同样补一个溢出标记）。
   * 固定一条链路（冒烟 / 没起接入端面）⇒ 链路断了与助手退出同一个待遇：走 `onError`（接入端那边助手死了会发 fs.watch-error，这里链路断了
   * 自己合成一个 EUNREACHABLE），调用方收掉这个 watch；起时没有链路 ⇒ 抛 EUNREACHABLE。
   */
  async watch(dir: string, cb: (event: string, filename: string | null) => void, onError?: (err: Error) => void): Promise<UnitWatcher> {
    const rel = this.rel(dir);
    const relinker = typeof this.source === "function" ? agentRelinker() : null;
    let open = true;
    let live: { link: AgentLinkHost; wid: number; off: () => void } | null = null;
    let offUp: (() => void) | null = null;
    let rearming = false;
    const lostOn = (reason: string) => new UnitFsError(`EUNREACHABLE: agent link lost: ${reason}, '${dir}'`, "EUNREACHABLE", dir);
    const stop = (): void => {
      live?.off();
      live = null;
      offUp?.();
      offUp = null;
    };
    const fail = (err: UnitFsError): void => {
      if (!open) return;
      open = false;
      stop();
      onError?.(err);
    };
    /** 在一条链路上建 watch；建不成抛 UnitFsError（链路不在 / 在路上断了 ⇒ EUNREACHABLE）。 */
    const arm = async (link: AgentLinkHost): Promise<void> => {
      if (link.isClosed) throw lostOn("not connected");
      const requested = link.newWatchId();
      let wid = requested;
      try {
        const r = await link.request("fs.watch", { root: this.rootName, path: rel, watch: requested });
        if (typeof r["watch"] === "number" && Number.isInteger(r["watch"]) && r["watch"] > 0) wid = r["watch"];
      } catch (err) {
        throw toUnitFsError(err, dir);
      }
      if (!open) {
        // 建的路上调用方已经 close：接入端那边刚建好的没人要，撤掉
        if (!link.isClosed) void link.request("fs.unwatch", { root: this.rootName, path: ".", watch: wid }).catch(() => undefined);
        return;
      }
      if (link.isClosed) throw lostOn("closed right after the watch was set up");
      const offEvents = link.onNotify(watchRoute(wid), (t, frame) => {
        if (!open) return;
        if (t === "fs.event") return cb(String(frame["event"] ?? "change"), frame["filename"] == null ? null : String(frame["filename"]));
        fail(new UnitFsError(String(frame["message"] ?? "watch error"), String(frame["code"] ?? "EIO"), dir));
      });
      const offClose = link.onClose((reason) => detach(link, reason));
      live = { link, wid, off: () => (offEvents(), offClose()) };
    };
    /**
     * 没有活链路（起 watch 时就断着）/ 链路断了：能跨链路 ⇒ 等这个根的下一条链路（`this.link(dir)` 取得到、不是刚断的那条 `gone`），建好后补一个
     * 溢出标记（断着的这段时间的变化没人看见）；不能 ⇒ 收掉（onError）。链路怎么取只有 `this.link` 一处（unitFsFor 给的取值函数）。
     */
    const awaitLink = (gone: AgentLinkHost | null, reason: string): void => {
      if (!open) return;
      if (!relinker) return fail(lostOn(reason));
      const rearm = (): void => {
        if (!open || live || rearming) return;
        let next: AgentLinkHost;
        try {
          next = this.link(dir);
        } catch {
          return; // 还没来
        }
        if (next === gone || next.isClosed) return;
        rearming = true;
        arm(next).then(
          () => {
            rearming = false;
            if (!live) return;
            offUp?.();
            offUp = null;
            cb(FS_WATCH_OVERFLOW, null);
          },
          (err: UnitFsError) => {
            rearming = false;
            if (err.code !== "EUNREACHABLE") fail(err);
          },
        );
      };
      offUp = relinker.onUp(() => rearm());
      rearm();
    };
    /** 链路断了：摘掉这条上的订阅，等下一条。 */
    const detach = (link: AgentLinkHost, reason: string): void => {
      if (!open || live?.link !== link) return;
      live.off();
      live = null;
      awaitLink(link, reason);
    };
    // 首次：此刻的链路；此刻没有（工作机恰好断着）⇒ 能跨链路的不抛、等它来（3-3 review：项目打开撞上链路眨眼，watch 不该就此没有）
    let first: AgentLinkHost | null = null;
    try {
      first = this.link(dir);
    } catch (err) {
      if (!relinker || (err as UnitFsError).code !== "EUNREACHABLE") throw err;
    }
    if (first) {
      try {
        await arm(first);
      } catch (err) {
        if (!relinker || (err as UnitFsError).code !== "EUNREACHABLE") {
          open = false;
          stop();
          throw err;
        }
        awaitLink(first, "lost while the watch was being set up");
      }
    } else {
      awaitLink(null, "not connected");
    }
    return {
      close: () => {
        if (!open) return;
        open = false;
        const was = live;
        stop();
        if (was && !was.link.isClosed) void was.link.request("fs.unwatch", { root: this.rootName, path: ".", watch: was.wid }).catch(() => undefined);
      },
    };
  }
}
