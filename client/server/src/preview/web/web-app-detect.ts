/**
 * Web app 检测 — 在项目里找可跑的 dev server（house 惯例优先：frontend/ → web/ → 根目录）。
 * 识别框架（决定端口/子路径参数注入方式）与包管理器（决定启动命令）。
 */
import { join } from "node:path";
import { unitFsFor, type UnitFs } from "../../units/fs.js";

export type WebFramework = "vite" | "next" | "generic";
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface WebAppInfo {
  /** 相对项目根（"frontend" | "web" | "."） */
  appDir: string;
  absDir: string;
  framework: WebFramework;
  pm: PackageManager;
}

const CANDIDATE_DIRS = ["frontend", "web", "app", "client", "site", "pwa", "."];

/** 浅层扫描时的前端信号：有 dev 脚本但缺这些依赖的目录（后端 server、爬虫、worker）不误抓。 */
const FRONTEND_DEPS = ["vite", "next", "react", "react-dom", "vue", "astro", "@sveltejs/kit", "preact", "solid-js"];

interface PkgJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** 2026-09-24 uid 隔离：项目树经 `unitFsFor(projectPath)` 读（async；关着 = 平台直连）。 */
async function readPkg(fs: UnitFs, absDir: string): Promise<PkgJson | null> {
  const pkgPath = join(absDir, "package.json");
  try {
    return JSON.parse(await fs.readFile(pkgPath, "utf-8")) as PkgJson;
  } catch {
    return null;
  }
}

async function toApp(fs: UnitFs, projectPath: string, dir: string, pkg: PkgJson): Promise<WebAppInfo> {
  const absDir = join(projectPath, dir);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const framework: WebFramework = deps["vite"] ? "vite" : deps["next"] ? "next" : "generic";
  return { appDir: dir, absDir, framework, pm: await detectPm(fs, absDir) };
}

export async function detectWebApp(projectPath: string): Promise<WebAppInfo | null> {
  const fs = unitFsFor(projectPath);
  // 1) house 惯例目录名（有 dev 脚本即认）
  for (const dir of CANDIDATE_DIRS) {
    const pkg = await readPkg(fs, join(projectPath, dir));
    if (pkg?.scripts?.["dev"]) return toApp(fs, projectPath, dir, pkg);
  }
  // 2) 浅层扫描一级子目录（自定义命名如 xxx-web/）：dev 脚本 + 前端框架依赖双条件
  let entries: string[] = [];
  try {
    const names = (await fs.readdir(projectPath)).map((d) => d.name).filter((name) => !(name.startsWith(".") || name === "node_modules" || name === "ios" || CANDIDATE_DIRS.includes(name)));
    const isDir = await Promise.all(names.map((name) => fs.stat(join(projectPath, name)).then((st) => st.isDirectory(), () => false)));
    entries = names.filter((_, i) => isDir[i]);
  } catch {
    return null;
  }
  const scanned = (await Promise.all(entries.map(async (dir) => ({ dir, pkg: await readPkg(fs, join(projectPath, dir)) }))))
    .filter((e): e is { dir: string; pkg: PkgJson } => {
      if (!e.pkg?.scripts?.["dev"]) return false;
      const deps = { ...e.pkg.dependencies, ...e.pkg.devDependencies };
      return FRONTEND_DEPS.some((d) => d in deps);
    })
    // vite 优先（house stack），其余按目录名稳定排序
    .sort((a, b) => Number("vite" in { ...b.pkg.dependencies, ...b.pkg.devDependencies }) - Number("vite" in { ...a.pkg.dependencies, ...a.pkg.devDependencies }) || a.dir.localeCompare(b.dir));
  const hit = scanned[0];
  return hit ? toApp(fs, projectPath, hit.dir, hit.pkg) : null;
}

async function detectPm(fs: UnitFs, dir: string): Promise<PackageManager> {
  if (await fs.exists(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (await fs.exists(join(dir, "yarn.lock"))) return "yarn";
  if ((await fs.exists(join(dir, "bun.lockb"))) || (await fs.exists(join(dir, "bun.lock")))) return "bun";
  return "npm";
}

/** dev server 启动命令：端口/host/子路径按框架注入（strictPort 禁自增漂移——跨项目互串的元凶）。
 *  `host` 缺省 loopback —— 两态都是（2026-09-24 W1 起公网模式也只绑回环，由工作机上接入端的闸（agent `preview/gate.ts`）反代；从前传 0.0.0.0 的那一格已删）。 */
export function devCommand(app: WebAppInfo, port: number, basePath: string, host = "127.0.0.1"): { command: string; args: string[]; env: Record<string, string> } {
  const extra =
    app.framework === "vite"
      ? ["--host", host, "--port", String(port), "--strictPort", "--base", basePath]
      : app.framework === "next"
        ? ["-H", host, "-p", String(port)]
        : [];
  const args = app.pm === "yarn" ? ["dev", ...extra] : ["run", "dev", ...(extra.length ? ["--", ...extra] : [])];
  // generic 框架走环境变量约定（PORT/HOST），能配合的自然生效
  const env: Record<string, string> = app.framework === "generic" ? { PORT: String(port), HOST: host } : {};
  return { command: app.pm, args, env };
}

/** vite 支持 --base 子路径 → 代理转发保留前缀；其余框架剥前缀转发（绝对路径资产可能受限）。 */
export function pathMode(framework: WebFramework): "prefixed" | "stripped" {
  return framework === "vite" ? "prefixed" : "stripped";
}
