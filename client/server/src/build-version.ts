/**
 * T157 · 本机正在跑的 Studio 版本。
 *
 * 租户机：发布产物根目录的 `version.json`（publish-tenant-source.mjs 以 git 虚拟文件塞进 tar：
 * `<短 sha>-<YYYYMMDDHHmm>` + sha + 发布时间 + reason）。母舰 / 开发态没有这份文件 ⇒ 先看激活戳，再 `dev-<HEAD 短 sha>`
 *（git 不可用时 `dev`）。**只在启动时读一次**：版本是进程属性，自更新切换软链之后新版本只会出现在重启后的新进程里 —— 这正是
 * 「完成后客户端自动重连并显示新版本」的判据基础。
 *
 * T320 · 激活戳 `<dataDir>/builds/active.json`（main-project-restart.ts 在 Restart services 发出 Studio 自重启意图之前写：build 模式 = 两次 build 都过时的 HEAD，
 * 回滚 = 恢复的那一代的 sha）。为什么不只认 HEAD：回滚把旧产物换回装机根、HEAD 不动 —— 只认 HEAD 会把旧产物报成最新（ops 弹窗
 * 「Pending since live build: none」）。戳只在**装机根上的 Studio 产物还是激活时那一份**时算数：`dist` = 激活那一刻 `client/server/dist` 与
 * `client/shared/dist` 每个文件「相对路径 · 大小 · mtime」的哈希，启动时重算对得上才用；席位的 `pnpm build` 改写了产物、pm2 又因崩溃把 Studio
 * 拉起来 ⇒ 对不上 ⇒ 照旧 HEAD，不拿上一次激活的 sha 冒充。
 * 这个模块在 bootstrap（main.ts）的静态闭包里：只许 node 内建（boot-trace R4f），所以数据目录的缺省口径在这里照 config.ts 再写一遍。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface BuildVersion {
  version: string;
  sha: string;
  publishedAt: number | null;
  /** version.json 真存在（= 发布产物形态） */
  fromArtifact: boolean;
  /** T320 · sha 来自激活戳（不是 HEAD）⇒ 来路与时刻；HEAD 推出来的 / 发布产物 ⇒ null（老调用方构造的对象可以不带） */
  activated?: { source: ActiveBuild["source"]; activatedAt: number } | null;
}

/** T320 · Restart services 激活的那一代 build（`<dataDir>/builds/active.json`）。 */
export interface ActiveBuild {
  readonly sha: string;
  readonly activatedAt: number;
  readonly source: "build" | "rollback";
  /** 激活那一刻装机根上 Studio 产物的指纹（`distFingerprint`） */
  readonly dist: string;
}

export const ACTIVE_BUILD_FILE = "active.json";
/** Studio 进程起来时加载的产物：server 自己 + shared 包（agent / web / 根 dist 不在 Studio 进程里，不进指纹）。 */
export const ACTIVE_BUILD_DIST_DIRS: readonly string[] = ["client/server/dist", "client/shared/dist"];
/** 指纹最多看这么多项：再多 ⇒ null（装机根不对劲，不为它在启动时扫一棵大树）。 */
const FINGERPRINT_MAX_ENTRIES = 20_000;
const SHA_RE = /^[0-9a-f]{7,64}$/;

/** 与 config.ts `studioDataDir()` 同口径：env `STUDIO_DATA_DIR`，缺省 `<装机根>/client/server/data`。 */
export function defaultDataDir(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return env["STUDIO_DATA_DIR"] ?? resolve(repoRoot, "client", "server", "data");
}

export function activeBuildPath(dataDir: string): string {
  return resolve(dataDir, "builds", ACTIVE_BUILD_FILE);
}

/**
 * 装机根上 Studio 产物的指纹：`dirs` 下每个文件 / 软链（不跟软链）的「相对路径 · 大小 · mtime」排序后取 sha256 前 32 位。
 * 任一目录缺 / 空 / 读不了 / 项数超上限 ⇒ null（null 永远对不上任何戳）。同步：启动时读一次（几百次 lstat，毫秒级）。
 */
export function distFingerprint(repoRoot: string, dirs: readonly string[] = ACTIVE_BUILD_DIST_DIRS): string | null {
  const rows: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const sub = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        walk(path, sub);
        continue;
      }
      const st = lstatSync(path);
      rows.push(`${sub}\t${st.size}\t${st.mtimeMs}`);
      if (rows.length > FINGERPRINT_MAX_ENTRIES) throw new Error("too many entries");
    }
  };
  try {
    for (const rel of dirs) {
      const before = rows.length;
      walk(resolve(repoRoot, rel), rel);
      if (rows.length === before) return null;
    }
  } catch {
    return null;
  }
  rows.sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 32);
}

/** 戳的形状：sha 是十六进制、时刻是有限数、来路是两种之一、指纹非空。不对 ⇒ null。 */
export function parseActiveBuild(raw: unknown): ActiveBuild | null {
  const v = raw as Partial<Record<keyof ActiveBuild, unknown>> | null;
  if (!v || typeof v !== "object") return null;
  if (typeof v.sha !== "string" || !SHA_RE.test(v.sha)) return null;
  if (typeof v.activatedAt !== "number" || !Number.isFinite(v.activatedAt)) return null;
  if (v.source !== "build" && v.source !== "rollback") return null;
  if (typeof v.dist !== "string" || !v.dist) return null;
  return { sha: v.sha, activatedAt: v.activatedAt, source: v.source, dist: v.dist };
}

/** 激活戳：在、形状对、且装机根上的 Studio 产物指纹与激活时相同 ⇒ 它；否则 null（调用方退回 HEAD）。 */
export function readActiveBuild(
  dataDir: string,
  repoRoot: string,
  io: { readFile?: (p: string) => string; fingerprint?: () => string | null } = {},
): ActiveBuild | null {
  const readFile = io.readFile ?? defaultReadFile;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(activeBuildPath(dataDir)) || "null");
  } catch {
    return null;
  }
  const active = parseActiveBuild(parsed);
  if (!active) return null;
  const now = (io.fingerprint ?? (() => distFingerprint(repoRoot)))();
  return now !== null && now === active.dist ? active : null;
}

/** 缺 ⇒ ""；读不了照抛（version.json 那一支与从前一样；戳那一支在 readActiveBuild 的 try 里，读不了 = 没有戳）。 */
function defaultReadFile(p: string): string {
  return existsSync(p) ? readFileSync(p, "utf-8") : "";
}

export function readBuildVersion(
  repoRoot: string,
  io: { readFile?: (p: string) => string; gitSha?: () => string; dataDir?: string; fingerprint?: () => string | null } = {},
): BuildVersion {
  const readFile = io.readFile ?? defaultReadFile;
  const raw = readFile(resolve(repoRoot, "version.json"));
  if (raw) {
    try {
      const v = JSON.parse(raw) as { version?: unknown; sha?: unknown; publishedAt?: unknown };
      if (typeof v.version === "string" && v.version) {
        const at = typeof v.publishedAt === "string" ? Date.parse(v.publishedAt) : NaN;
        return { version: v.version, sha: typeof v.sha === "string" ? v.sha : "", publishedAt: Number.isFinite(at) ? at : null, fromArtifact: true, activated: null };
      }
    } catch {
      /* 坏文件按无版本处理 */
    }
  }
  // T320 · 激活戳（读同一个 readFile 缝：冒烟注入的空读取不会撞上真数据目录里的戳）；短 sha 与 HEAD 那一支同长
  const active = readActiveBuild(io.dataDir ?? defaultDataDir(repoRoot), repoRoot, { readFile, ...(io.fingerprint ? { fingerprint: io.fingerprint } : {}) });
  if (active) {
    const sha = active.sha.slice(0, 12);
    return { version: `dev-${sha}`, sha, publishedAt: null, fromArtifact: false, activated: { source: active.source, activatedAt: active.activatedAt } };
  }
  const gitSha =
    io.gitSha ??
    (() => {
      try {
        return execFileSync("git", ["-C", repoRoot, "rev-parse", "--short=12", "HEAD"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        return "";
      }
    });
  const sha = gitSha();
  return { version: sha ? `dev-${sha}` : "dev", sha, publishedAt: null, fromArtifact: false, activated: null };
}
