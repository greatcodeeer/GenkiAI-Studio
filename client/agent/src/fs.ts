/**
 * `fs.*` 通道（协议 §4.2）：Studio 只给 root 名 + 相对路径；这里把 root 名映射到本机路径、选身份，交给那个根的 op 宿主：
 * - 隔离开着 ⇒ 以单元身份起（或复用）`bin/unit-helper.mjs` 常驻助手进程，请求转成助手的一行、回执转回一帧；
 * - 不需要换身份（隔离关着）⇒ 接入端**进程内**直接调同一个模块导出的 op（`openUnitOps`），不起进程。
 * op 实现只有 unit-helper.mjs 那一份，两种宿主的包含校验、errno、watch、search 逐条相同。1-5 起 Studio 不再自己起助手，
 * `unitFsFor` 的每一条单元路径都经这里（AgentFs）。协议要的三处：
 * - 入参是 root **名**（威胁模型 S1）：种类表（FS_ROOT_KINDS + 单例根 FS_SINGLETON_ROOTS）外 ⇒ ENOENT；
 *   **本机没配**的根 ⇒ ENXIO（不是 ENOENT：Studio 的 exists() 把 ENOENT 读成「文件不在」，配错的接入端会让项目看起来是空的）；
 *   `.` 开头的名字（`..`、`.trash`）⇒ EACCES。单元根的身份一律看根目录属主（units.ts `unitNameFromOwner`）；平台自己的树
 *  （FS_AGENT_IDENTITY_KINDS：uploads / lib-public / top / library / skills）隔离开着也以接入端自己的身份在进程内服务。
 * - `top/<projects|staff|shared|uploads>` 是这四个根**本身**：只服务直属条目（建 / 删 / 改名 / 列 / stat …）与 `.trash/<条目>`，更深的路径、
 *   watch / search / hash 一律 EACCES（`fsTopPathAllowed`，Studio 那边同一条判据先拒一次）。
 * - 以接入端身份服务的根本身不存在时，`mkdir .` 由接入端直接建（平台自己的树：uploads 根 / 分区、库根、共享根 …）；单元根照旧由根助手建。
 * - 根名 id 拼出来的目录项（`projects/<id>` 这类）是符号链接 ⇒ ELOOP（lstat，不顺着链接把别处当这个根服务）。
 * - watch id 是接入端全局的（不同宿主各有自己的 wid 空间，Studio 只见一套）；unwatch 反查回 (宿主, wid)。
 * - watch 事件在这里合并（3-3，两种宿主同一处）：每个 watch 一个窗口（`FS_WATCH_COALESCE_MS`），同一个 filename 只发一帧；一窗里不同的
 *   filename 超过 `FS_WATCH_QUEUE_MAX` ⇒ 整窗丢掉、只发一帧溢出标记（`FS_WATCH_OVERFLOW`）。帧形与从前的 `fs.event` 相同。
 * - `realpath` 的回执改成相对 root（协议 §6：控制面不说机器上的绝对路径）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { LineSplitter, type FrameLink } from "@genkiai-studio/shared/agent-link";
import { FS_AGENT_IDENTITY_KINDS, FS_LIB_PUBLIC_IDS, FS_OPS, FS_TOP_IDS, FS_WATCH_COALESCE_MS, FS_WATCH_OVERFLOW, FS_WATCH_QUEUE_MAX, fsTopPathAllowed, parseFsRoot, type FsOp, type FsRootKind } from "@genkiai-studio/shared/agent-protocol";
import { openUnitOps, type UnitOps } from "../bin/unit-helper.mjs";
import type { Channel } from "./agent.js";
import type { FsRoots } from "./config.js";
import { createLogger, type Logger } from "./log.js";
import { seatSignal } from "./seat.js";
import { unitNameFromOwner, type UnitRootKind } from "./units.js";

/** 助手脚本：包内 `bin/unit-helper.mjs`（零依赖、自包含；单元读得到包目录）。进程内宿主 import 的也是它。 */
export const UNIT_HELPER_SCRIPT = fileURLToPath(new URL("../bin/unit-helper.mjs", import.meta.url));

/** 助手起来后第一条 ping 的等待上限；超时视为起不来（sudo 没放行 / node 起失败）。 */
const HELLO_TIMEOUT_MS = 15_000;
/** 收摊：关 stdin 后给助手自退的时间，过了就以单元身份 SIGKILL 助手本尊。 */
const STOP_GRACE_MS = 2_000;
/** 空闲（无在途请求且无 watch）多久收掉助手；由接入端发起，助手自己的 --idle-ms 取两倍只当兜底。 */
const DEFAULT_IDLE_MS = 10 * 60_000;

export type RootKind = FsRootKind;

export interface RootTarget {
  /** 协议里的 root 名（`projects/<id>` / `library` …），也是助手池的键。 */
  name: string;
  kind: RootKind;
  /** 单例根为 ""。 */
  id: string;
  /** 本机绝对路径。 */
  path: string;
  /** 共享域 007：域内文件组可写，成员单元经组进；其它 022。 */
  umask: "022" | "007";
  /** `unit` = 隔离开着时按根目录属主换成单元身份；`agent` = 平台自己的树，永远以接入端自己的身份（进程内）服务。 */
  identity: "unit" | "agent";
  /** 根名里的 id 拼成最后一段（`<父根>/<id>`）：这个目录项不许是符号链接。运维配的根本身（top / lib-public / 单例根）可以是链接。 */
  entry: boolean;
}

export class FsError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "FsError";
  }
}

// ─── 身份 ─────────────────────────────────────────────────────────────────

/**
 * 隔离开着时：单元根 → 该以哪个单元跑助手；查不到就抛（FsError）。返回 null = 这个根以接入端自己的身份服务（只有缺省解析的一种情形会这样，
 * 见 `unitUserByOwner`）。
 */
export type UnitUserResolver = (target: RootTarget) => string | null;

/**
 * 缺省解析：lstat 根目录看属主（判法在 units.ts，与 proc 选席位身份同一份；落在号段外 ⇒ 拒，原则 8：切不成身份就失败，不退回接入端自己）。
 * 唯一的例外：`shared/<d>` 属组还不在域号段、**属主就是接入端自己** —— 平台刚建的域目录，根助手的域对账还没把它收编成 `svc:gk-d-<n> 2770`
 *（决议 29：目录归 genkiai-svc 建、种子以属主身份写）。那是接入端自己的目录，以自己服务不多给任何身份；收编之后属组在号段、照常换成域用户。
 */
export function unitUserByOwner(target: RootTarget): string | null {
  const st = statRoot(target);
  const name = unitNameFromOwner(target.kind as UnitRootKind, target.id, st);
  if (name) return name;
  if (target.kind === "shared" && typeof process.geteuid === "function" && st.uid === process.geteuid()) return null;
  throw new FsError("EACCES", `uid isolation: no unit identity for ${target.name}`);
}

/**
 * 根必须是已存在的目录（助手 realpath 根失败只会以 exit 66 表现成 EPIPE，这里先给 Studio 一个能分支的 errno）。根名 id 拼出来的目录项
 * 用 lstat：被换成符号链接 ⇒ ELOOP（1-5 review minor 11：statSync 会顺着链接认出别处目录的属主、再把别处当这个根服务）。
 */
function statRoot(target: RootTarget): { uid: number; gid: number } {
  try {
    const st = target.entry ? lstatSync(target.path) : statSync(target.path);
    if (st.isSymbolicLink()) throw new FsError("ELOOP", `root ${target.name} is a symbolic link`);
    if (!st.isDirectory()) throw new FsError("ENOTDIR", `root ${target.name} is not a directory`);
    return st;
  } catch (err) {
    if (err instanceof FsError) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? "EIO";
    throw new FsError(code, `root ${target.name}: ${code}`);
  }
}

const TOP_IDS: ReadonlySet<string> = new Set(FS_TOP_IDS);
const LIB_PUBLIC_IDS: ReadonlySet<string> = new Set(FS_LIB_PUBLIC_IDS);
const AGENT_KINDS: ReadonlySet<string> = new Set(FS_AGENT_IDENTITY_KINDS);
/** 带 id、目录 = `<父根>/<id>` 的种类（其余：top / lib-public 按 id 查表，library / skills 是单例）。 */
type EntryKind = UnitRootKind | "uploads";
const ENTRY_KINDS: ReadonlySet<string> = new Set<EntryKind>(["projects", "staff", "shared", "units", "tmp", "lib-skills", "lib-mcp", "uploads"]);

/** 根名 → 本机目录：undefined = 名字不在表里（ENOENT），null = 这台机器没配（ENXIO）。 */
function rootPathOf(kind: RootKind, id: string, roots: FsRoots): string | null | undefined {
  if (kind === "top") return TOP_IDS.has(id) ? (roots[id as "projects" | "staff" | "shared" | "uploads"] ?? null) : undefined;
  if (kind === "lib-public") return LIB_PUBLIC_IDS.has(id) ? (roots.libPublic?.[id as keyof NonNullable<FsRoots["libPublic"]>] ?? null) : undefined;
  if (kind === "library" || kind === "skills") return roots[kind] ?? null;
  const base = roots[kind as EntryKind];
  return base ? join(base, id) : null;
}

/** root 名 → 本机目录。消息只带 root 名，不带机器路径。 */
export function resolveRoot(name: unknown, roots: FsRoots): RootTarget {
  const parsed = parseFsRoot(name);
  if (!parsed) throw new FsError("ENOENT", `unknown root ${JSON.stringify(name)}`);
  const { kind, id } = parsed;
  // 根下 `.` 开头的条目（`..`、`.trash`）是平台的：FS_ROOT_RE 的 `(?!\.)` 已在 parseFsRoot 里挡掉
  const path = rootPathOf(kind, id, roots);
  if (path === undefined) throw new FsError("ENOENT", `unknown root ${String(name)}`);
  // 没配 ≠ 不存在：ENXIO（Studio 侧收成「连不上」一类，不会被 exists() 当成文件不在）
  if (!path) throw new FsError("ENXIO", `root ${kind === "top" || kind === "lib-public" ? String(name) : kind} is not configured on this machine`);
  return { name: String(name), kind, id, path, umask: kind === "shared" ? "007" : "022", identity: AGENT_KINDS.has(kind) ? "agent" : "unit", entry: ENTRY_KINDS.has(kind) };
}

/** `top/<种类>` 上不服务的 op（根本身只管目录项，不在它下面挂 watch / 搜 / 批量指纹）与只许列根本身 / `.trash` 的 op。 */
const TOP_REFUSED_OPS: ReadonlySet<string> = new Set(["watch", "search", "hash"]);
const TOP_LIST_OPS: ReadonlySet<string> = new Set(["readdir", "readdirStat"]);

/** `top/<种类>` 的请求只许碰直属条目（与 Studio 的 AgentFs 同一条 `fsTopPathAllowed`）；更深 ⇒ EACCES，一个宿主都不起。 */
function checkTopRequest(op: string, frame: Record<string, unknown>, target: RootTarget): void {
  const refuse = (why: string): never => {
    throw new FsError("EACCES", `${target.name}: ${why}`);
  };
  if (TOP_REFUSED_OPS.has(op)) refuse(`fs.${op} is not served on a top root`);
  const paths = op === "rename" ? [frame["path"], frame["from"], frame["to"]] : [frame["path"]];
  for (const p of paths) {
    if (typeof p !== "string" || !fsTopPathAllowed(p)) refuse(`only the root itself, its direct entries and .trash/<entry> are served (got ${JSON.stringify(p)})`);
    if (TOP_LIST_OPS.has(op) && p !== "." && p !== ".trash") refuse("only the root itself and .trash can be listed");
  }
}

/**
 * 以接入端身份服务的根本身还不在、请求是 `mkdir .` 或递归 `mkdir -p <根下某处>`：接入端自己先把根建出来（平台自己的树 —— uploads 根 /
 * 分区、库根、共享根、staff 根、公共自定义根；从前平台直碰时 `mkdir -p` 本来就一路建上去）。单元根不走这里，照旧由根助手建。
 * 返回 true = 请求就是 `mkdir .` 且已建好（调用方直接回 ok）；false = 照常交宿主（根已在：递归 mkdir 成功、非递归 EEXIST；
 * 或根刚建好、宿主接着建根下那一截）。
 */
function createAgentRoot(target: RootTarget, frame: Record<string, unknown>): boolean {
  const self = frame["path"] === ".";
  if (target.identity !== "agent" || (!self && frame["recursive"] !== true)) return false;
  try {
    lstatSync(target.path);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new FsError((err as NodeJS.ErrnoException).code ?? "EIO", `root ${target.name}: ${(err as NodeJS.ErrnoException).code ?? "EIO"}`);
  }
  try {
    // 模式只给「建的就是根本身」那一次；递归建根下某处时根按接入端的 umask 落（与 mkdir -p 的中间目录同）
    mkdirSync(target.path, { recursive: frame["recursive"] === true || !self, ...(self && typeof frame["mode"] === "number" ? { mode: frame["mode"] } : {}) });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "EIO";
    throw new FsError(code, `mkdir root ${target.name}: ${code}`);
  }
  return self;
}

// ─── 起法 ─────────────────────────────────────────────────────────────────

export interface HelperCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** 怎么把 `node <script> …` 包成以 `user` 身份跑（null = 接入端自己）。冒烟注入同用户直起。 */
export type HelperWrap = (user: string | null, node: string, script: string, args: readonly string[]) => HelperCommand;

/**
 * 缺省：`sudo -n -u <单元> -H -- <node> <script> …`（sudoers 放行 node 的那一项在 genkiai-host-migrate）。
 * 环境只给 PATH / LANG：助手只碰文件，不需要接入端的任何变量（引导密钥之类更不该带过去）；不带 --preserve-env 也就不要 SETENV。
 */
export const sudoWrap: HelperWrap = (user, node, script, args) => {
  const env = { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", LANG: process.env["LANG"] ?? "C.UTF-8" };
  if (!user) return { command: node, args: [script, ...args], env };
  return { command: "sudo", args: ["-n", "-u", user, "-H", "--", node, script, ...args], env };
};


// ─── op 宿主：进程内 / 助手进程 ─────────────────────────────────────────

type HelperReply = Record<string, unknown>;

interface HelperHooks {
  event(h: OpHost, wid: number, type: string, filename: string | null): void;
  watchError(h: OpHost, wid: number, code: string, message: string): void;
  /** 宿主死了 / 摘牌：从池子里拿掉；`err` 非空 = 死了（在途请求已拒，watch 由通道发 watch-error）。 */
  retired(h: OpHost, err: FsError | null): void;
}

interface HelperSpec {
  script: string;
  node: string;
  wrap: HelperWrap;
  idleMs: number;
  log: Logger;
}

/**
 * 一个根上跑 op 的宿主（每个根名一个，进池子）。两种，op 实现是同一份（bin/unit-helper.mjs）：
 * - `InProcHost`：不需要换身份（隔离关着 —— 母舰、开发态）⇒ 接入端进程内直接调助手模块导出的 op，**不起进程**；
 * - `HelperProc`：要以单元身份碰（隔离开着）⇒ 每个 (单元, 根) 一只常驻助手进程。
 * 通道只认这层外形：请求 / watch 表 / 空闲回收 / 摘牌，两种宿主的 watch 与 search 语义逐条相同。
 */
abstract class OpHost {
  abstract readonly ready: Promise<void>;
  /** 宿主内的 wid → 接入端全局 watch id。 */
  readonly watches = new Map<number, number>();
  nextWatch = 1;
  alive = true;
  /** 助手进程的 pid；进程内宿主没有 ⇒ null。 */
  pid: number | null = null;
  /** realpath 过的根：`realpath` 回执据此改成相对路径。 */
  rootReal: string | null = null;
  /** 隔离开着、单元根却按「属主就是接入端自己」的回落以自己服务（刚建未收编的域目录）：每次取用前重判身份，收编了就换宿主。 */
  ownerFallback = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly target: RootTarget,
    readonly user: string | null,
    protected readonly spec: HelperSpec,
    private readonly hooks: HelperHooks,
  ) {}

  abstract get inProcess(): boolean;
  /** 一个 op：回执形同助手协议（`{ok:true, …}` / `{ok:false, code, message}`）；宿主已没了 ⇒ 拒（EPIPE）。 */
  abstract request(req: Record<string, unknown>): Promise<HelperReply>;
  /** 摘牌并收尾（进程：关 stdin → 宽限 → 以助手身份 SIGKILL；进程内：收掉 watch）。 */
  abstract stop(reason: string): Promise<void>;
  protected abstract get inflight(): number;

  get busy(): boolean {
    return this.inflight > 0 || this.watches.size > 0;
  }

  /**
   * 空闲回收由接入端发起（2026-09-27 的教训）：先摘牌（不再接新请求、移出池子）再收尾，新请求只会去找新宿主，
   * 不会撞上助手自退的那一拍。有在途请求 / watch 时不收，重新计时。进程内宿主同样回收（只是丢掉缓存的根）。
   */
  protected armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.alive) return;
      if (this.busy) return this.armIdle();
      void this.stop("idle");
    }, this.spec.idleMs);
    this.idleTimer.unref();
  }

  protected retire(err: FsError | null): void {
    this.alive = false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.hooks.retired(this, err);
  }

  /** 助手模块的通知（进程形态来自 stdout 的一行，进程内形态来自 emit）→ 通道。 */
  protected onEvent(msg: Record<string, unknown>): void {
    if (msg["event"] === "watch") this.hooks.event(this, Number(msg["watch"]), String(msg["type"] ?? "change"), msg["filename"] == null ? null : String(msg["filename"]));
    else if (msg["event"] === "watch-error") this.hooks.watchError(this, Number(msg["watch"]), String(msg["code"] ?? "EIO"), String(msg["message"] ?? "watch error"));
  }
}

/**
 * 进程内宿主（隔离关着）：`openUnitOps(根)` 拿到助手模块的同一组 op 直接调。包含校验（词法 + realpath 两道门）、errno、
 * watch（fs.watch 挂在接入端进程里）、search（worker 线程：灾难性正则不堵接入端的事件循环）都是那一份代码。
 * umask 沿用接入端进程自己的（隔离关着时没有域组，助手进程形态的 007 无从谈起 —— 与 1-5 之前平台直碰同一口径）。
 */
class InProcHost extends OpHost {
  readonly ready: Promise<void>;
  private ops: UnitOps | null = null;
  private pending = 0;

  constructor(target: RootTarget, spec: HelperSpec, hooks: HelperHooks) {
    super(target, null, spec, hooks);
    this.armIdle();
    this.ready = this.open();
  }

  get inProcess(): boolean {
    return true;
  }

  protected get inflight(): number {
    return this.pending;
  }

  private async open(): Promise<void> {
    const ops = await openUnitOps(this.target.path, (msg) => this.onEvent(msg), { refuseSymlink: this.target.entry });
    this.ops = ops;
    this.rootReal = ops.rootReal;
  }

  async request(req: Record<string, unknown>): Promise<HelperReply> {
    const ops = this.ops;
    if (!this.alive || !ops) throw new FsError("EPIPE", `op host for ${this.target.name} is gone`);
    this.armIdle();
    this.pending += 1;
    try {
      return { ok: true, ...(await ops.handle(req)) };
    } catch (err) {
      return { ok: false, code: errCode(err), message: err instanceof Error ? err.message : String(err) };
    } finally {
      this.pending -= 1;
    }
  }

  async stop(_reason: string): Promise<void> {
    if (this.alive) this.retire(null);
    this.ops?.closeAll();
  }
}

/** 以单元身份起的常驻助手进程（隔离开着）：一行请求一行回执，watch 事件是通知行。 */
class HelperProc extends OpHost {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  private readonly pending = new Map<number, { resolve: (r: HelperReply) => void; reject: (e: FsError) => void }>();
  private nextId = 1;
  private exited = false;

  constructor(target: RootTarget, user: string, spec: HelperSpec, hooks: HelperHooks) {
    super(target, user, spec, hooks);
    const argv = ["--root", target.path, "--umask", target.umask, "--idle-ms", String(spec.idleMs * 2)];
    const cmd = spec.wrap(user, spec.node, spec.script, argv);
    // cwd 不传：接入端的 cwd 单元未必进得去，而助手只按绝对路径干活；sudo 不带 -D 就不 chdir
    this.child = spawn(cmd.command, cmd.args, { env: cmd.env, stdio: ["pipe", "pipe", "pipe"] });
    // 助手刚退出时 write() 不抛，EPIPE 下一跳以 error 事件回到 stdin —— 必须紧跟 spawn 挂上，否则是进程级异常
    this.child.stdin!.on("error", (err) => this.die(new FsError("EPIPE", `unit helper stdin failed: ${err.message}`)));
    // 一行 ≤ 一帧（5-2 review）：助手的 stdout 同一个单元的进程写得进去（/proc/<助手>/fd/1），没有行长上限的切行器会被一条不换行的流撑爆接入端 ——
    // 超了就当助手坏了：在途请求 E2BIG、收掉助手（下一个请求起新的）
    const lines = new LineSplitter((line) => this.onLine(line), () => this.overflowed());
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => lines.push(chunk));
    let stderrTail = "";
    this.child.stderr!.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    this.child.on("error", (err) => this.die(new FsError("EPIPE", `unit helper spawn failed: ${err.message}`)));
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      const tail = stderrTail.trim().split("\n").pop()?.slice(0, 300) ?? "";
      const why = `unit helper for ${target.name} exited (code=${code} signal=${signal})${tail ? `: ${tail}` : ""}`;
      if (this.pending.size || this.watches.size) spec.log.warn("unit helper exited with work in flight", { root: target.name, code, signal, pending: this.pending.size, watches: this.watches.size });
      this.die(new FsError("EPIPE", why));
    });
    this.armIdle();
    this.ready = this.hello();
  }

  get inProcess(): boolean {
    return false;
  }

  protected get inflight(): number {
    return this.pending.size;
  }

  request(req: Record<string, unknown>): Promise<HelperReply> {
    if (!this.alive) return Promise.reject(new FsError("EPIPE", `unit helper for ${this.target.name} is gone`));
    this.armIdle();
    const id = this.nextId++;
    return new Promise<HelperReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin!.write(`${JSON.stringify({ ...req, id })}\n`, (err) => {
        if (!err || !this.pending.delete(id)) return;
        reject(new FsError("EPIPE", `unit helper write failed: ${err.message}`));
      });
    });
  }

  /** 摘牌并关 stdin 让助手自退；宽限过了还在就以助手身份 SIGKILL。 */
  stop(reason: string): Promise<void> {
    if (this.alive) this.retire(null);
    if (this.exited) return Promise.resolve();
    return new Promise<void>((done) => {
      const t = setTimeout(() => {
        if (!this.exited) this.kill(reason);
        done();
      }, STOP_GRACE_MS);
      t.unref();
      this.child.once("exit", () => {
        clearTimeout(t);
        done();
      });
      try {
        this.child.stdin!.end();
      } catch {
        /* 已经关了 */
      }
    });
  }

  /**
   * 以助手的身份 SIGKILL 助手本尊（sudo 包装进程是 root 的，接入端杀不动它）：发之前落一行 kill intent（T191 的纪律），发信号经 seat.ts 的 `seatSignal`
   *（杀进程只有那一处）。ping 还没回（不知道助手本尊的 pid）⇒ 打起它的那个子进程（同用户直起时就是它本身；经 sudo 的杀不动，等它自己收）。
   */
  private kill(reason: string): void {
    const pid = this.pid ?? this.child.pid;
    if (!pid) return;
    const user = this.pid ? this.user : null;
    this.spec.log.info("kill intent", { root: this.target.name, pid, signal: "SIGKILL", intent: `unit_helper_${reason.replace(/\W+/g, "_")}`, ...(user ? { user } : {}) });
    void seatSignal(user, pid, "SIGKILL");
  }

  /** 助手的一行超过帧上限：不再读它，在途请求一律 E2BIG，助手收掉（摘牌 → 关 stdin → 宽限 → SIGKILL；下一个请求起新的）。 */
  private overflowed(): void {
    this.spec.log.warn("unit helper emitted a line over the frame limit — stopping it", { root: this.target.name, pending: this.pending.size });
    this.child.stdout?.destroy();
    this.die(new FsError("E2BIG", `unit helper for ${this.target.name} emitted a line over the frame limit`));
    void this.stop("line_overflow");
  }

  private async hello(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new FsError("ETIMEDOUT", `unit helper for ${this.target.name} did not answer within ${HELLO_TIMEOUT_MS}ms`)), HELLO_TIMEOUT_MS);
      timer.unref();
    });
    try {
      const r = await Promise.race([this.request({ op: "ping" }), timeout]);
      if (r["ok"] !== true) throw new FsError(typeof r["code"] === "string" ? r["code"] : "EIO", `unit helper ping failed: ${String(r["message"] ?? "")}`);
      this.pid = typeof r["pid"] === "number" ? r["pid"] : null;
      this.rootReal = typeof r["root"] === "string" ? r["root"] : null;
    } finally {
      clearTimeout(timer);
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.spec.log.warn("unit helper emitted a non-JSON line", { root: this.target.name, bytes: line.length });
      return;
    }
    if (typeof msg["event"] === "string") return this.onEvent(msg);
    const id = Number(msg["id"]);
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.resolve(msg);
  }

  /** 助手没了：在途请求一律 EPIPE（已被 stop 摘过牌的也要拒 —— 收摊那一拍还在路上的请求不能悬着）。 */
  private die(err: FsError): void {
    if (this.alive) this.retire(err);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

// ─── 通道 ─────────────────────────────────────────────────────────────────

export interface FsChannelOptions {
  /** 助手脚本路径；缺省包内 `bin/unit-helper.mjs`。 */
  helperScript?: string;
  /** 起法；缺省 `sudoWrap`（user 为 null 时同用户直起）。 */
  wrap?: HelperWrap;
  /** 跑助手的 node；缺省接入端自己的 `process.execPath`（sudoers 按绝对路径放行它）。 */
  nodePath?: string;
  /** 隔离开着时根 → 单元；缺省 `unitUserByOwner`。 */
  unitUser?: UnitUserResolver;
  idleMs?: number;
  log?: Logger;
}

interface WatchRec {
  helper: OpHost;
  wid: number;
  /** 建 watch 的那条链路：事件只往它发；链路断了 watch 一并收掉（Studio 重连后自己重建）。 */
  link: FrameLink;
  /** 这一窗攒下的事件：filename → 事件种类（插入序即发送序）；溢出之后清空、只记 `overflowed`。 */
  pending: Map<string | null, string>;
  overflowed: boolean;
  /** 这一窗的发送定时器（窗口从第一条事件起算）；没有在攒的 ⇒ null。 */
  flush: NodeJS.Timeout | null;
}

const OPS: ReadonlySet<string> = new Set(FS_OPS);

export class FsChannel implements Channel {
  readonly prefix = "fs";
  readonly capabilities = FS_OPS.map((op) => `fs.${op}`);
  private readonly helpers = new Map<string, OpHost>();
  private readonly watches = new Map<number, WatchRec>();
  private nextWatch = 1;
  private readonly spec: HelperSpec;
  private readonly unitUser: UnitUserResolver;
  private readonly hooks: HelperHooks = {
    event: (h, wid, type, filename) => {
      const gid = h.watches.get(wid);
      const rec = gid === undefined ? undefined : this.watches.get(gid);
      if (rec) this.queueEvent(gid!, rec, type, filename);
    },
    watchError: (h, wid, code, message) => {
      const gid = h.watches.get(wid);
      if (gid !== undefined) this.watchFailed(gid, code, message);
    },
    retired: (h, err) => {
      if (this.helpers.get(h.target.name) === h) this.helpers.delete(h.target.name);
      if (err) for (const gid of [...h.watches.values()]) this.watchFailed(gid, err.code, err.message);
    },
  };

  constructor(
    private readonly config: { roots: FsRoots; isolation: boolean },
    opts: FsChannelOptions = {},
  ) {
    this.spec = {
      script: opts.helperScript ?? UNIT_HELPER_SCRIPT,
      node: opts.nodePath ?? process.execPath,
      wrap: opts.wrap ?? sudoWrap,
      idleMs: opts.idleMs ?? DEFAULT_IDLE_MS,
      log: opts.log ?? createLogger("fs"),
    };
    this.unitUser = opts.unitUser ?? unitUserByOwner;
  }

  async request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    const op = t.slice("fs.".length);
    if (!OPS.has(op)) {
      link.fail(id, "EBADFRAME", `unknown ${t}`);
      return;
    }
    if (op === "unwatch") return this.unwatch(id, frame, link);
    let helper: OpHost;
    try {
      const target = resolveRoot(frame["root"], this.config.roots);
      if (target.kind === "top") checkTopRequest(op, frame, target);
      if (op === "mkdir" && createAgentRoot(target, frame)) {
        link.reply(id, {});
        return;
      }
      helper = this.hostFor(target);
      await helper.ready;
    } catch (err) {
      failWith(link, id, err);
      return;
    }
    if (op === "watch") return this.watch(id, frame, link, helper);
    try {
      answer(link, id, op as FsOp, helper, await helper.request(forward(op, frame)));
    } catch (err) {
      failWith(link, id, err);
    }
  }

  /** 链路断了：watch 全部收掉（事件没人收，留着只会让助手永远回收不掉）；在途请求的回执落到已关的链路上，自然丢弃。 */
  linkDown(): void {
    for (const [gid, rec] of [...this.watches]) {
      this.dropWatch(gid);
      if (rec.helper.alive) rec.helper.request({ op: "unwatch", watch: rec.wid }).catch(() => undefined);
    }
  }

  /** 收掉全部宿主（接入端退出 / 冒烟收尾）。 */
  async close(): Promise<void> {
    await Promise.all([...this.helpers.values()].map((h) => h.stop("close")));
    this.watches.clear();
  }

  /** 诊断 / 冒烟：当前活着的宿主（`inProcess` = 进程内、没有 pid；否则是助手进程）。 */
  liveHelpers(): Array<{ root: string; user: string | null; pid: number | null; inProcess: boolean }> {
    return [...this.helpers.values()].filter((h) => h.alive).map((h) => ({ root: h.target.name, user: h.user, pid: h.pid, inProcess: h.inProcess }));
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  /**
   * 这个根的 op 宿主：不需要换身份（user 为 null）⇒ 进程内；要以单元身份碰 ⇒ 助手进程（每个根名一只，池子复用）。平台自己的树
   *（identity = agent）隔离开着也不换身份。
   */
  private hostFor(target: RootTarget): OpHost {
    const hit = this.helpers.get(target.name);
    if (hit?.alive && !hit.ownerFallback) return hit;
    const unitScoped = this.config.isolation && target.identity === "unit";
    let user: string | null = null;
    if (hit?.alive) {
      // 回落宿主（见 ownerFallback）：身份还是「接入端自己」就照用；根助手已把目录收编成域组（或目录换了人）⇒ 收掉它、按新身份起
      try {
        user = this.unitUser(target);
      } catch (err) {
        void hit.stop("unit identity changed");
        throw err;
      }
      if (user === null) return hit;
      void hit.stop("unit identity adopted");
    } else if (unitScoped) user = this.unitUser(target);
    else statRoot(target);
    const host = user === null ? new InProcHost(target, this.spec, this.hooks) : new HelperProc(target, user, this.spec, this.hooks);
    host.ownerFallback = unitScoped && user === null;
    this.helpers.set(target.name, host);
    host.ready.catch((err: Error) => {
      this.spec.log.error("fs op host failed to start", { root: target.name, user, inProcess: host.inProcess, error: err.message });
      void host.stop("start failed");
    });
    return host;
  }

  private async watch(id: string, frame: Record<string, unknown>, link: FrameLink, helper: OpHost): Promise<void> {
    // 发请求之前就登记：回执与第一条事件可能在同一块 stdout 里被 readline 同步连发，晚登记会丢事件
    const wid = helper.nextWatch++;
    const gid = this.nextWatch++;
    helper.watches.set(wid, gid);
    this.watches.set(gid, { helper, wid, link, pending: new Map(), overflowed: false, flush: null });
    try {
      const r = await helper.request({ ...forward("watch", frame), watch: wid });
      if (r["ok"] !== true) {
        this.dropWatch(gid);
        failReply(link, id, r);
        return;
      }
      // 在路上时链路断了（linkDown 已摘掉登记）：助手那边刚建好的 watch 没人要，当场撤
      if (!this.watches.has(gid)) {
        helper.request({ op: "unwatch", watch: wid }).catch(() => undefined);
        return;
      }
      link.reply(id, { watch: gid });
    } catch (err) {
      this.dropWatch(gid);
      failWith(link, id, err);
    }
  }

  private async unwatch(id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    const gid = Number(frame["watch"]);
    const rec = this.watches.get(gid);
    if (!rec) {
      link.reply(id, { closed: false });
      return;
    }
    this.dropWatch(gid);
    if (!rec.helper.alive) {
      link.reply(id, { closed: false });
      return;
    }
    try {
      answer(link, id, "unwatch", rec.helper, await rec.helper.request({ op: "unwatch", watch: rec.wid }));
    } catch (err) {
      failWith(link, id, err);
    }
  }

  private watchFailed(gid: number, code: string, message: string): void {
    const rec = this.watches.get(gid);
    if (!rec) return;
    if (rec.flush) this.flushWatch(gid); // 这一窗已经攒下的先送到，再报错（顺序与事件发生的顺序一致）
    this.dropWatch(gid);
    rec.link.notify("fs.watch-error", { watch: gid, code, message });
  }

  private dropWatch(gid: number): void {
    const rec = this.watches.get(gid);
    if (!rec) return;
    if (rec.flush) clearTimeout(rec.flush);
    this.watches.delete(gid);
    rec.helper.watches.delete(rec.wid);
  }

  /**
   * 合并（3-3）：攒进这一窗；同一个 filename 只留一条（`rename` 压过 `change`，其余取最后一次）；不同的 filename 超过上限 ⇒ 这一窗作废、
   * 只记溢出（之后到窗口结束的事件不再攒）。窗口从第一条事件起算，到点一次发完。
   */
  private queueEvent(gid: number, rec: WatchRec, event: string, filename: string | null): void {
    if (!rec.overflowed) {
      const prev = rec.pending.get(filename);
      rec.pending.set(filename, prev === "rename" ? prev : event);
      if (rec.pending.size > FS_WATCH_QUEUE_MAX) {
        rec.pending.clear();
        rec.overflowed = true;
      }
    }
    rec.flush ??= setTimeout(() => this.flushWatch(gid), FS_WATCH_COALESCE_MS);
  }

  private flushWatch(gid: number): void {
    const rec = this.watches.get(gid);
    if (!rec) return;
    if (rec.flush) clearTimeout(rec.flush);
    rec.flush = null;
    if (rec.overflowed) rec.link.notify("fs.event", { watch: gid, event: FS_WATCH_OVERFLOW, filename: null });
    else for (const [filename, event] of rec.pending) rec.link.notify("fs.event", { watch: gid, event, filename });
    rec.pending.clear();
    rec.overflowed = false;
  }
}

/** 帧 → 助手的一行：去掉信封（t / id / root），op 由帧类型定；其余参数逐字带过去。 */
function forward(op: string, frame: Record<string, unknown>): Record<string, unknown> {
  const { t: _t, id: _id, root: _root, ...rest } = frame;
  return { ...rest, op };
}

function answer(link: FrameLink, id: string, op: FsOp, helper: OpHost, r: HelperReply): void {
  if (r["ok"] !== true) {
    failReply(link, id, r);
    return;
  }
  const { id: _id, ok: _ok, ...out } = r;
  if (op === "realpath" && typeof out["real"] === "string" && helper.rootReal) out["real"] = relative(helper.rootReal, out["real"]) || ".";
  link.reply(id, out);
}

function failReply(link: FrameLink, id: string, r: HelperReply): void {
  link.fail(id, typeof r["code"] === "string" ? r["code"] : "EIO", typeof r["message"] === "string" ? r["message"] : "unit helper error");
}

function errCode(err: unknown): string {
  return typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "EIO";
}

function failWith(link: FrameLink, id: string, err: unknown): void {
  link.fail(id, errCode(err), err instanceof Error ? err.message : String(err));
}
