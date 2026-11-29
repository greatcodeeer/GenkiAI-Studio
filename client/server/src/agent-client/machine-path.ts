/**
 * 1-8 · 交给工作机上进程的**机器路径**的唯一拼法：`<这台机器在 hello 里报的根>/<相对路径>`（PROTOCOL §3 `hello.host.roots`）。
 *
 * 为什么不能按 Studio 自己的布局拼：拆分形态下 Studio 与工作机是两台机器，Studio 的 `cfg.projectsRoot` 只是它路由用的名字，
 * CLI 在工作机上看到的目录由接入端的配置决定（`GENKIAI_TENANT_ROOT` / `GENKIAI_AGENT_*_ROOT`）。cwd、`--add-dir`、`--mcp-config`、
 * `--settings`、路径型环境变量都是 CLI 在**那台机器**上打开的路径，只能由那台机器报的根拼。母舰上本机接入端的根就是 Studio 交过去的
 * 那一份（local-agent.ts），两边 resolve 过的字符串相同 ⇒ 拼出来与从前逐字节相同。
 *
 * 规则与 `routeUnitPath` 同一口径：相对路径一律 posix、不许绝对、不许 `..` / `.` / 空段、不许 NUL；根本身 = "" 或 "."。
 * 这里只拼、不碰盘；Studio 碰文件照旧只说根名 + 相对路径（AgentFs）。
 */
import { resolve } from "node:path";
import { AGENT_PACKAGE_LAYOUT, isMachineAbsPath, type HostRootName, type HostRoots } from "@genkiai-studio/shared/agent-protocol";

/** 拼不出机器路径：`ENXIO` = 这台机器没报这个根（老接入端 / 没配）；`EINVAL` = 相对路径不合规则；`EXDEV` = 给的是控制面自己的路径、目标却是远程工作机。 */
export class MachinePathError extends Error {
  constructor(
    readonly code: "ENXIO" | "EINVAL" | "EXDEV",
    message: string,
  ) {
    super(message);
    this.name = "MachinePathError";
  }
}

/** `machinePath` 只要链路的这两格（冒烟可以喂一个假链路：模拟拆分形态下根与 Studio 布局不同）。 */
export interface MachineRootsSource {
  readonly machineId: string;
  readonly roots: HostRoots;
}

/** 相对路径 → 规整后的段串（根本身 ⇒ ""）；不合规则 ⇒ 抛 EINVAL。 */
export function machineRel(rel: string): string {
  if (rel === "" || rel === ".") return "";
  const bad = rel.startsWith("/") || rel.includes("\0") || rel.includes("\\") || rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
  if (bad) throw new MachinePathError("EINVAL", `machine path: relative part ${JSON.stringify(rel)} must be a clean relative posix path (no absolute, "..", "." or empty segments)`);
  return rel;
}

/**
 * `<根>/<rel>`：根取自这台机器报的 `hello.host.roots[rootName]`。没报 ⇒ ENXIO（不按 Studio 自己的布局猜：猜错的 cwd 会让 CLI
 * 在别人的目录里起、猜错的 `--settings` 会让 deny 规则静默缺席）。
 */
export function machinePath(link: MachineRootsSource, rootName: HostRootName, rel: string): string {
  const root = link.roots[rootName];
  if (!root || !isMachineAbsPath(root)) {
    throw new MachinePathError("ENXIO", `agent ${link.machineId} did not report a "${rootName}" root (older agent, or that root is not configured on the machine)`);
  }
  const r = machineRel(rel);
  if (!r) return root;
  return root === "/" ? `/${r}` : `${root}/${r}`;
}

// ─── 2-7 · 席位侧工具的机器路径 ─────────────────────────────────────────────────

/**
 * 席位侧工具在**这台机器**上的路径：MCP config 里起 ask-user-server 的 node 与脚本、席位 PATH 最前面那一格（`genkiai-*` 命令行、sudo /
 * xcodebuild 垫片）。从前是 Studio 自己的 `process.execPath` 与 `<serverRoot>/bin` —— 母舰上两边同机碰巧对；拆分形态下那是控制机上的路径，
 * CLI 在工作机上起 MCP server 时根本找不到。工具跟接入端包走：接入端在 hello 里报包目录与自己的 node（PROTOCOL §3），这里按共享的包布局拼。
 */
export interface SeatToolPaths {
  /** 起 MCP server 的 node：接入端自己跑在上面的那一个（工作机上确实有、版本与接入端同）。 */
  node: string;
  /** ask-user MCP server：包里捆好的单文件（`<包>/dist/ask-user-server.mjs`）。 */
  askUserServer: string;
  /** 席位 PATH 前置的目录（`<包>/bin`）。 */
  binDir: string;
}

/** `seatToolPaths` 只要链路的这几格（冒烟可以喂假链路：模拟包放在别处的工作机）。 */
export interface AgentPackageSource {
  readonly machineId: string;
  readonly agentDir: string | null;
  readonly node: string | null;
}

/** `<包目录>/<布局里的相对路径>`（布局是常量、不含 `..`，按 posix 拼即可）。 */
function packagePath(agentDir: string, rel: string): string {
  return agentDir === "/" ? `/${rel}` : `${agentDir}/${rel}`;
}

/** 按接入端报的包目录 / node 拼。没报（老接入端）或形状不对 ⇒ ENXIO —— 不猜：猜错的 MCP 路径让 ask 卡整条静默消失（mcp-health 那一族）。 */
export function seatToolPaths(src: AgentPackageSource): SeatToolPaths {
  const { agentDir, node } = src;
  if (!agentDir || !isMachineAbsPath(agentDir)) throw new MachinePathError("ENXIO", `agent ${src.machineId} did not report its package directory (hello.host.agentDir)`);
  if (!node || !isMachineAbsPath(node)) throw new MachinePathError("ENXIO", `agent ${src.machineId} did not report its node binary (hello.host.node)`);
  return { node, askUserServer: packagePath(agentDir, AGENT_PACKAGE_LAYOUT.askUserServer), binDir: packagePath(agentDir, AGENT_PACKAGE_LAYOUT.bin) };
}

/**
 * Studio 自己这棵发布树里的接入端包（`<serverRoot>/../agent`）+ Studio 自己的 node：本机形态下与本机接入端报的逐字节相同（local-agent.ts 用
 * `process.execPath` 起它、LOCAL_AGENT_ENTRY 就在这棵树里，两边都是解开链接后的真实路径）。只给没有接入端面的进程内工具用（seat-files.ts `seatToolPathsFor`）。
 */
export function localAgentPackage(serverRoot: string, node: string = process.execPath): AgentPackageSource {
  return { machineId: "local", agentDir: resolve(serverRoot, "..", "agent"), node };
}
