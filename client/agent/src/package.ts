/**
 * 接入端包的自我认知（2-7）：我是哪个版本、包在这台机器的哪里、跑在哪个 node 上。
 *
 * 为什么单独一个模块：
 * - 发布单位是一个包（`dist/genkiai-agent.js` + `bin/` 席位侧工具 + `dist/version.json` + `dist/manifest.json`），不是一棵源码树。
 *   版本号与 git sha 在打包那一刻由 esbuild 的 `define` 钉进本体（`__GENKIAI_AGENT_BUILD__`），同一份写进 `dist/version.json`；
 *   启动时两者对不上 = 本体与 version.json 不是同一次打包（换了本体没换 version.json、或反过来）⇒ 明确报错、不起（版本不一致时有明确报错，大纲 2-7）。
 *   `bin/*` / ask-user-server 换没换这里不查：整包按 manifest 逐个重算在发布与安装时做（PROTOCOL §3「版本」一条写了为什么不放在启动时）。
 * - Studio 拼席位侧工具的路径（MCP config 里的 ask-user-server、PATH 里的 `bin/`）要用**这台机器**上包的位置，所以 hello 里报
 *   `host.agentDir` / `host.node`（PROTOCOL §3）。包目录 = 入口文件往上两级（`<包>/dist/genkiai-agent.js`），不读任何配置 ——
 *   包搬到哪、报的就是哪（4-2 引导时从控制机取来放在哪里都成立）。
 * - 只用 node 内建：本体捆成单文件后不许再有运行时依赖。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PACKAGE_LAYOUT, isMachineAbsPath } from "@genkiai-studio/shared/agent-protocol";

/** 打包时钉进本体的版本戳（与 `dist/version.json` 同形）。 */
export interface AgentBuild {
  package: string;
  version: string;
  /** 打包那一刻的 HEAD 短 sha（12 位；构建机上没有 git 时取产物根 version.json 的 sha，都没有 ⇒ ""）。 */
  sha: string;
  /** 打包时工作树有没有未提交改动（发布前 publish 要求干净 ⇒ 产物里恒为 false）。 */
  dirty: boolean;
}

/** esbuild `define` 注入；tsc 直出的 dist/*.js 里它不存在（开发态跑未捆的 main.js）。 */
declare const __GENKIAI_AGENT_BUILD__: AgentBuild | undefined;

/** sysexits EX_CONFIG：装坏了 / 配错了（包版本不一致、GENKIAI_AGENT_MACHINE 与身份不符）—— 托管方（Studio / pm2 / systemd）日志里一眼看得出不是崩溃。 */
export const EX_CONFIG = 78;
/** 包版本对不上：退出码 EX_CONFIG。 */
export class PackageMismatchError extends Error {
  readonly exitCode = EX_CONFIG;
  constructor(message: string) {
    super(message);
    this.name = "PackageMismatchError";
  }
}

/** 本体里钉着的版本戳；未捆的开发态 ⇒ null。 */
export function embeddedBuild(): AgentBuild | null {
  return typeof __GENKIAI_AGENT_BUILD__ === "undefined" ? null : __GENKIAI_AGENT_BUILD__;
}

/** 包目录：入口模块（`<包>/dist/*.js`）往上两级。捆过的本体与 tsc 直出的 main.js 都在 dist/ 下，同一条推法。 */
export function packageDirOf(moduleUrl: string): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), "..");
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `dist/version.json`（打包脚本写）；没有 / 坏了 ⇒ null。 */
export function readVersionFile(pkgDir: string): AgentBuild | null {
  const v = readJson(resolve(pkgDir, AGENT_PACKAGE_LAYOUT.version));
  if (!v || typeof v["version"] !== "string" || typeof v["sha"] !== "string") return null;
  return { package: String(v["package"] ?? ""), version: v["version"], sha: v["sha"], dirty: v["dirty"] === true };
}

/** 两份版本戳一致吗（package / version / sha / dirty 逐项）；不一致 ⇒ 给人读的一句话，一致 ⇒ null。 */
export function buildMismatch(embedded: AgentBuild, file: AgentBuild): string | null {
  const keys = ["package", "version", "sha", "dirty"] as const;
  const diff = keys.filter((k) => embedded[k] !== file[k]);
  if (diff.length === 0) return null;
  const show = (b: AgentBuild) => `${b.package}@${b.version} sha=${b.sha || "?"}${b.dirty ? "+dirty" : ""}`;
  return `genkiai-agent.js is ${show(embedded)} but ${AGENT_PACKAGE_LAYOUT.version} says ${show(file)} (${diff.join(", ")} differ) — the package on this machine is mixed; reinstall the whole package`;
}

/**
 * 本进程的版本戳（启动时调一次）：
 * - 捆过的本体 ⇒ 钉着的那份；旁边的 version.json 必须一致，不一致抛 PackageMismatchError（没有 version.json ⇒ 照起，调用方记 WARN）；
 * - 未捆（开发态直跑 tsc 的 main.js）⇒ package.json 的版本，sha 未知。
 */
export function resolveBuild(pkgDir: string): { build: AgentBuild; versionFile: boolean } {
  const embedded = embeddedBuild();
  if (!embedded) {
    const pkg = readJson(resolve(pkgDir, "package.json"));
    return { build: { package: String(pkg?.["name"] ?? "@genkiai-studio/agent"), version: typeof pkg?.["version"] === "string" ? pkg["version"] : "0.0.0", sha: "", dirty: false }, versionFile: false };
  }
  const file = readVersionFile(pkgDir);
  if (!file) return { build: embedded, versionFile: false };
  const mismatch = buildMismatch(embedded, file);
  if (mismatch) throw new PackageMismatchError(mismatch);
  return { build: embedded, versionFile: true };
}

/** hello 里的 `host.agentDir` / `host.node`：只报合形状的（resolve 过的绝对路径），不合的不报 —— 报坏了 Studio 会整帧丢 hello。 */
export function packageHostOf(pkg: { dir?: string | null; node?: string | null } | undefined): { agentDir?: string; node?: string } {
  const out: { agentDir?: string; node?: string } = {};
  const dir = pkg?.dir ? resolve(pkg.dir) : null;
  if (dir && isMachineAbsPath(dir)) out.agentDir = dir;
  const node = pkg?.node ? resolve(pkg.node) : null;
  if (node && isMachineAbsPath(node)) out.node = node;
  return out;
}
