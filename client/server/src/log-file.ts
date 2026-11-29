/**
 * 3-7 · 一个槽位（一个 Space 的 Studio 进程）自己的日志目录与轮转 —— Studio 自己转，不依赖 logrotate / pm2-logrotate / journald。
 *
 * - 目录是配置：`STUDIO_LOG_DIR`，缺省 `<dataDir>/logs`。4-1 的槽位布局只改这一个配置，代码不动。
 * - 槽位之间互不可见：目录 0700、文件 0600；目录必须归本进程的用户、不是链接 —— 别人的 / 共享的目录拒用（4-1 每个槽位一个系统用户，
 *   两个槽位认领不了同一个目录）。拒用只在 stderr 记一行，日志照旧走 stdout / stderr，Studio 照常启动（日志不是启动的前提）。
 * - 轮转：当前文件 `studio.log` 再写一行就超过 `STUDIO_LOG_MAX_BYTES`（缺省 10 MiB），或它已写满 24 小时 ⇒ 转成 `studio.log.1`
 *  （旧的顺次后挪），只留 `STUDIO_LOG_KEEP` 份（缺省 5），更老的那份被挪动覆盖掉。
 * - 写是同步的（一行一次 write）：没有要冲刷的缓冲，崩溃前最后一行也在盘上。写失败（盘满）不抛 —— 日志永远不许把调用方带崩；只报一次。
 *
 * 入口在 main.ts（薄 bootstrap，早于加载整个应用）：boot failed 那一行也进文件。进程内冒烟不装它，只走 console。
 */
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { setLogFileSink } from "./log.js";

/** @internal smoke seam（生产只经 installLogFile） */
export const LOG_FILE_NAME = "studio.log";
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP = 5;
const DEFAULT_MAX_AGE_MS = 24 * 3600_000;

export interface LogFileOptions {
  dir: string;
  maxBytes: number;
  keep: number;
  maxAgeMs: number;
  /** 冒烟换时钟（年龄轮转）。 */
  now?: () => number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** 这个槽位的日志目录 —— 唯一的读法：`STUDIO_LOG_DIR`（绝对或相对 cwd）> `<dataDir>/logs`。 @internal smoke seam（生产只经 installLogFile） */
export function logDirFor(env: NodeJS.ProcessEnv, dataDir: string): string {
  const raw = (env["STUDIO_LOG_DIR"] ?? "").trim();
  return raw ? resolve(raw) : join(dataDir, "logs");
}

function logFileOptionsFrom(env: NodeJS.ProcessEnv, dataDir: string): LogFileOptions {
  return {
    dir: logDirFor(env, dataDir),
    maxBytes: positiveInt(env["STUDIO_LOG_MAX_BYTES"], DEFAULT_MAX_BYTES),
    keep: positiveInt(env["STUDIO_LOG_KEEP"], DEFAULT_KEEP),
    maxAgeMs: DEFAULT_MAX_AGE_MS,
  };
}

/** 目录建成 / 收紧成 0700；是链接、不是目录、属主不是本进程 ⇒ 抛（槽位之间不共享日志目录）。 */
function claimDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`log dir ${dir} is not a plain directory`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`log dir ${dir} belongs to uid ${st.uid}, not this process`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

export class RotatingLogFile {
  readonly path: string;
  /** 当前文件的 fd；-1 = 手里没有（转 / 开失败之后），下一次 write 重开。 */
  private fd = -1;
  private size = 0;
  private openedAt = 0;
  private failed = false;
  private readonly now: () => number;

  constructor(private readonly opts: LogFileOptions) {
    this.now = opts.now ?? Date.now;
    claimDir(opts.dir);
    this.path = join(opts.dir, LOG_FILE_NAME);
    this.fd = this.openCurrent();
  }

  write(line: string): void {
    const buf = Buffer.from(line.endsWith("\n") ? line : `${line}\n`, "utf8");
    try {
      // 上一次转 / 开失败后手里没有 fd：每次写先试着重开（目录回来了就恢复），开不了就还是这一条报错
      if (this.fd < 0) this.fd = this.openCurrent();
      else if (this.size > 0 && (this.size + buf.length > this.opts.maxBytes || this.now() - this.openedAt >= this.opts.maxAgeMs)) this.rotate();
      writeSync(this.fd, buf);
      this.size += buf.length;
      this.failed = false;
    } catch (err) {
      if (this.failed) return;
      this.failed = true;
      process.stderr.write(`${new Date().toISOString()} [ERROR] (log-file) cannot write ${this.path}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  close(): void {
    const fd = this.fd;
    this.fd = -1;
    if (fd < 0) return;
    try {
      closeSync(fd);
    } catch {
      /* 日志永远不许把调用方带崩 */
    }
  }

  /** O_APPEND | O_NOFOLLOW（落点被换成链接 ⇒ 打不开，不顺着写到别处），0600（已有的也收紧）。 */
  private openCurrent(): number {
    const fd = openSync(this.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    const st = fstatSync(fd);
    this.size = st.size;
    // 年龄从文件诞生算（重启不重置）；文件系统报不出诞生时刻 ⇒ 从现在算
    this.openedAt = st.birthtimeMs > 0 ? st.birthtimeMs : this.now();
    return fd;
  }

  /**
   * studio.log → .1 → .2 … → .keep（rename 覆盖：最老的那份就此没了）。**一个 fd 号码只 close 一次**：旧号码先从本对象摘下（-1），
   * 之后无论哪一步抛（当前文件被人删了 ⇒ rename ENOENT；重开不了）都不会再碰它 —— close 过的号码马上会被别的文件复用
   *（SQLite、socket），第二次 close 关的就是别人的。转不成就不转：照样重开一个空的 studio.log 从零计，旧 fd 指着的 inode 随 close 消失。
   */
  private rotate(): void {
    const old = this.fd;
    this.fd = -1;
    try {
      for (let i = this.opts.keep - 1; i >= 1; i--) {
        try {
          renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`);
        } catch {
          /* 这一份还没有 */
        }
      }
      renameSync(this.path, `${this.path}.1`);
    } catch {
      /* 当前文件不在了（被人删了）：没什么可转的 */
    }
    closeSync(old);
    this.fd = this.openCurrent();
    this.openedAt = this.now();
  }
}

/** 装上这个进程的文件副本（main.ts 启动时调一次）。目录不合规 ⇒ stderr 一行、返回 null，只走 console。 */
export function installLogFile(env: NodeJS.ProcessEnv, dataDir: string): RotatingLogFile | null {
  const opts = logFileOptionsFrom(env, dataDir);
  try {
    const file = new RotatingLogFile(opts);
    setLogFileSink((line) => file.write(line));
    return file;
  } catch (err) {
    process.stderr.write(`${new Date().toISOString()} [ERROR] (log-file) log dir refused, logging to stdout/stderr only: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}
