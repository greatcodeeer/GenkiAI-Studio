/**
 * `--mcp-config` 内容的**唯一**生成处（引擎轮 + 对话席 + cron 席 + staff 席共用一份）。
 *
 * 原本埋在 `ProjectSessionManager` 的私有方法里。对话席也要挂 MCP 之后，最容易犯的错是
 * 在 chat 那边再抄一份内容一样的 JSON —— 两份会各自漂开（matlab 那条尤其：它的 `ssh -T`
 * 拼法是踩坑换来的），而漂开只有在真去调工具时才看得见。所以提到这里，谁都不许自己拼。
 *
 * T165 起**成员资格由 library/policy.ts 的生效集合唯一决定**（目录扫描 ∩ 主管理员档位 ∩
 * 租户勾选）：genkiai-ask-user 是必须档（任何勾选状态都在）；matlab 是允许档（配齐
 * matlabRemote 才进目录，租户取消后下一次 spawn 的 config 里就没有它）；自定义条目的
 * server 定义存 repo 外的自定义根。这里只按成员资格**装配定义**，不自己决定谁在场。
 * MATLAB 那条是 `ssh -T <target> '<bin> --matlab-root=… --matlab-session-mode=…'`：
 * 官方 server 只有 stdio 传输且必须与 MATLAB 同机，而 MATLAB 在 walle、daemon 在本机，
 * 所以让二进制跑在远端、把 stdio 经 ssh 管道接回来。**`-T` 不能省** —— 分配 pty 会插入回显、
 * 把 `\n` 变成 `\r\n`，JSON-RPC 逐行协议当场就坏。
 * 未配置 → 整条不写：没装 MATLAB 不该让 CLI 会话起不来。
 * `elevenlabs`（2026-10-21）是同一条规矩的第二例：Space 级 key（elevenlabs-key.ts）在才写，command 是接入端包里的启动器
 * `bin/genkiai-elevenlabs-mcp.mjs`（它钉 uvx / elevenlabs-mcp 的版本），env 只带 key；没 key 的 Space 目录里有它但不生效。
 *
 * 1-8（Studio 拆分）· 这里**只渲染内容**，不落盘：从前写进 `<dataDir>/engine-config/mcp-config*.json`（再为席位用户放宽数据目录
 * 的模式），拆机之后 CLI 在工作机上读不到 Studio 的数据目录。现在会话在 spawn 之前把内容经接入端写进这只席位自己的临时区
 *（engine/seat-files.ts），`--mcp-config` 给的是工作机上的机器路径。
 *
 * W7（2026-09-25 决议 41 ②）· 单元私有 MCP：席位 spawn 前先 `await primeSeatLibrary(unit)` —— 以单元身份扫它的
 * 私有根进策略层缓存；之后同步的 `mcpConfigJson(cfg, unit, variant)` / `expected*McpServers(cfg, unit)` 按同一份生效集合给内容与
 * 期望集合（二者恒同源）。私有条目可能在 env 里带密钥：单元席位的临时区归该单元 0700、文件 0600，只有它读得到（seat-files.ts）——
 * 从前那份写进单元家目录的私有 config（`<tenantRoot>/units/<unit>/mcp-config*.json`）随之退役。
 */
import { buildMatlabMcpEntry } from "../config.js";
import { buildElevenLabsMcpEntry, loadElevenLabsKey } from "../elevenlabs-key.js";
import type { StudioConfig } from "../config.js";
import { localAgentPackage, seatToolPaths, type SeatToolPaths } from "../agent-client/machine-path.js";
import { libraryPolicy } from "../library/policy.js";
import { resolveMatlabRemote } from "../matlab-remote.js";

/** 这个 helper 真正需要的那几格（测试/冒烟可以只喂这三项）。 */
export type McpConfigInputs = Pick<StudioConfig, "dataDir" | "serverRoot" | "matlabRemote">;

/**
 * 2-7 · 席位侧工具的路径（ask-user-server 的 node 与脚本）：config 在**工作机**上被 CLI 消费，路径必须是那台机器上接入端包里的
 *（会话装配时按链路拼：engine/seat-files.ts `seatToolPathsFor`）。不给 ⇒ Studio 自己发布树里的包 + 自己的 node —— 只给不起进程的调用方
 *（期望集合只要键、冒烟只看内容）；母舰上与本机接入端报的逐字节相同。
 */
function toolsOr(cfg: McpConfigInputs, tools: SeatToolPaths | undefined): SeatToolPaths {
  return tools ?? seatToolPaths(localAgentPackage(cfg.serverRoot));
}

/**
 * ask-user-server 这一条的 server 定义（genkiai-ask-user / genkiai-staff / genkiai-memory 三台同一个脚本，只差切阵容的 env）。
 *
 * node 带 `--disable-sigusr1`，放在脚本路径之前（node 只认脚本前面的旗标）：这个进程内存里握着席位的担保凭据（vouch-credential.ts），
 * 而 node 默认收到 SIGUSR1 就在 127.0.0.1:9229 开 inspector —— 席位里同 uid 的辅助进程 `kill -USR1` 它、再连上 inspector，就能读出
 * 秘密或替它发 tools/call。关掉这条信号入口之后，要碰这只进程的内存只剩 ptrace 一类。node 下限 24（agent / server 包 engines），这个旗标
 * 22.14 / 23.7 起就有。Codex 席的 `mcp_servers.genkiai-ask-user.args` 从渲染好的 config 原样读（codex-session.ts `readAskUserServer`），
 * 所以 claude / codex 两条起法的参数都只出自这里。
 */
function askUserEntry(tools: SeatToolPaths, env?: Record<string, string>): Record<string, unknown> {
  return { command: tools.node, args: ["--disable-sigusr1", tools.askUserServer], ...(env ? { env } : {}) };
}

/**
 * config 里那几台 server 的**唯一构造处**。
 *
 * 抽出来是为了让「我们期望有哪几台」与「我们写进 config 的是哪几台」**同源**
 * （`expectedMcpServers` 用它）—— 各拼一份的话，健康检查会去找一台其实没写进 config 的
 * server，或者漏掉真写进去了的那台。本文件头那句"谁都不许自己拼"对内也一样成立。
 * 成员资格来自策略层生效集合；这里按 slug 装配各自的 server 定义。
 */
function buildMcpServers(cfg: McpConfigInputs, unit: string | null = null, tools?: SeatToolPaths): Record<string, unknown> {
  const paths = toolsOr(cfg, tools);
  const out: Record<string, unknown> = {};
  // 宿主配置 ?? 这个单元的租户运行时文件（matlab-remote.ts 是唯一读取口）—— 租户机上 MATLAB 主机
  // 是使用时经 `genkiai-matlab` 配进来的，不是进程启动时的静态装配；按单元解析，别的项目写的连接进不来。
  const matlabRemote = resolveMatlabRemote(cfg, unit);
  // Space 级 ElevenLabs key（elevenlabs-key.ts 是唯一读取口）：与策略层的生效判据同一口径 —— 没 key 它就不在生效集合里
  const elevenKey = loadElevenLabsKey(cfg.dataDir);
  for (const entry of libraryPolicy().effectiveMcp({ matlabConfigured: !!matlabRemote, elevenlabsConfigured: elevenKey !== null }, unit)) {
    if (entry.slug === ASK_USER_MCP_SLUG) {
      out[entry.slug] = askUserEntry(paths);
    } else if (entry.slug === "matlab") {
      // 走 config.ts 里那个可导出的 builder，不在这里手抄一遍拼串（review #1 @ `4f63db17`）——
      // 埋在私有方法里的字符串既测不到、也拦不住日后与主仓那份漂开。
      const matlabEntry = buildMatlabMcpEntry(matlabRemote);
      if (matlabEntry) out[entry.slug] = matlabEntry;
    } else if (entry.slug === "elevenlabs") {
      // 双保险：策略层已按 key 在不在判生效；这里仍只在 key 在时写，绝不写一条注定握手失败的进去
      if (elevenKey) out[entry.slug] = buildElevenLabsMcpEntry(elevenKey, paths);
    } else if (entry.custom) {
      out[entry.slug] = { command: entry.custom.command, args: entry.custom.args, ...(entry.custom.env ? { env: entry.custom.env } : {}) };
    }
  }
  return out;
}

/** 这里用 ask-user-server 脚本构造的几台 server 的名字（宿主 server）。 */
const ASK_USER_MCP_SLUG = "genkiai-ask-user";
const STAFF_MCP_SLUG = "genkiai-staff";

/**
 * 一个变体的 config 里**宿主 server** 的名字 = 这个文件用 `askUserEntry` 构造的那几台（engine：genkiai-ask-user；staff 再加
 * genkiai-staff；aide 再加 genkiai-memory）。宿主待遇（Studio 的 env、`trust`、只读席位放行、权限自动答）只按这份名单发，从不按
 * `genkiai-` 前缀：自定义 / 私有条目即使叫 `genkiai-…` 也不在里面（变体之外的同名条目也不算 —— engine 变体里的 `genkiai-memory`
 * 是别人的定义）。与 config 内容同一处出：构造处改了，名单跟着改。
 */
export function hostMcpServerNames(variant: McpConfigVariant = "engine"): ReadonlySet<string> {
  const names = [ASK_USER_MCP_SLUG];
  if (variant === "staff" || variant === "aide") names.push(STAFF_MCP_SLUG);
  if (variant === "aide") names.push(AIDE_MEMORY_MCP_SLUG);
  return new Set(names);
}

/**
 * 我们**期望** CLI 起来之后能用上的那几台 server（= 写进 `--mcp-config` 的那几台）。
 *
 * 健康检查（`mcp-health.ts`）拿它当基准：**只管我们自己传进去的**，不管用户全局
 * `~/.claude.json` 里那一堆（实测那里常年挂着几台 `needs-auth` 的，一并报会天天刷噪音）。
 * 与 config 内容同一个 builder ⇒ 期望自动跟随生效集合，被关掉的服务不再被报"缺席"。
 */
export function expectedMcpServers(cfg: McpConfigInputs, unit: string | null = null): string[] {
  return Object.keys(buildMcpServers(cfg, unit));
}


// ─── 三个变体 ────────────────────────────────────────────────────────────────
export type McpConfigVariant = "engine" | "staff" | "aide";

function buildVariantServers(cfg: McpConfigInputs, variant: McpConfigVariant, unit: string | null, tools?: SeatToolPaths): Record<string, unknown> {
  return variant === "engine" ? buildMcpServers(cfg, unit, tools) : variant === "staff" ? buildStaffMcpServers(cfg, unit, tools) : buildAideMcpServers(cfg, unit, tools);
}

/**
 * 这只席位这一次 spawn 的 `--mcp-config` 全文（`{"mcpServers": …}`）。会话在 spawn 前把它写进席位临时区（seat-files.ts）。
 * `unit`（W7）：带上该单元 prime 过的私有条目 —— 与 `expected*McpServers(cfg, unit)` 同一个 builder。
 * `tools`（2-7）：这只席位所在机器上的工具路径（`seatToolPathsFor(cfg, ctx)`）；席位装配处必须给 —— 缺省是 Studio 自己的发布树。
 */
export function mcpConfigJson(cfg: McpConfigInputs, unit: string | null = null, variant: McpConfigVariant = "engine", tools?: SeatToolPaths): string {
  return JSON.stringify({ mcpServers: buildVariantServers(cfg, variant, unit, tools) }, null, 2);
}

/**
 * 席位流复用判据里的「单元私有面」键 = 私有 library 指纹 + 这轮 config 里有没有私有条目。
 * 引擎席 / 对话席 / staff 两处 / 五处指纹都调这一个函数，不各自拼。（1-8 起私有 config 不再单独落在单元家里：内容与共享那份同一个
 * builder 现算，所以没有「写失败退回共享」这一态，`private` / `shared` 只随私有条目在不在变。）
 */
export function unitLibraryKey(unit: string | null): string {
  const policy = libraryPolicy();
  return `${policy.unitLibraryFingerprint(unit)}|${unit && policy.hasPrivateMcp(unit) ? "private" : "shared"}`;
}

/**
 * 席位 spawn 前的一步（await）：公共面每次现扫；带单元 ⇒ 再以单元身份扫它的私有根进缓存（之后同步的 `mcpConfigJson` /
 * `expected*McpServers` 就含私有条目）。`unit` 为 null（开关关 / 主项目）⇒ 只扫公共面。扫描失败由策略层兜（warn、沿用上一次）。
 */
export async function primeSeatLibrary(unit: string | null): Promise<void> {
  // 拆分 1-7：公共面（内置 / 自定义 skills、自定义 MCP）的扫描经缝进缓存 —— 每次 spawn 前现扫自定义 MCP（从前不缓存），skills 过 TTL 重扫；
  // 不带单元（母舰 / 开关关）也要这一步，所以放在 unit 判断之前
  await libraryPolicy().primePublic();
  if (!unit) return;
  await libraryPolicy().primeUnit(unit);
}

// ─── staff 席位变体（T109 面A）────────────────────────────────────────────────
// staff = **生效集合 + 追加一台 `genkiai-staff`**（团队层写操作：发言/file 工作项/建 cron/
// 申请建项），同一个 ask-user-server 脚本、以 env GENKIAI_STAFF_TOOLS=1 切到 staff 工具阵容。
// 单独一个变体：引擎席/对话席的那份不因 staff 的存在长出 genkiai-staff。

function buildStaffMcpServers(cfg: McpConfigInputs, unit: string | null = null, tools?: SeatToolPaths): Record<string, unknown> {
  return {
    ...buildMcpServers(cfg, unit, tools),
    [STAFF_MCP_SLUG]: askUserEntry(toolsOr(cfg, tools), { GENKIAI_STAFF_TOOLS: "1" }),
  };
}

export function expectedStaffMcpServers(cfg: McpConfigInputs, unit: string | null = null): string[] {
  return Object.keys(buildStaffMcpServers(cfg, unit));
}

// ─── Aide 席位变体（T237）────────────────────────────────────────────────────
// Aide = staff 阵容 + 追加一台 `genkiai-memory`（recall / remember / forget / update_profile 四工具；同一个 ask-user-server 脚本、
// env GENKIAI_MEMORY_TOOLS=1 切阵容）。工具后端是 Studio 的 `/internal/staff/memory`（seatKey 验身 → 席位令牌 →
// 平台记忆服务），所以这个条目**不带任何地址或秘密**。
// 共享 Staff 与项目聊天**不用**这个变体（rubric R3 负边界：它们仍无记忆工具）。
export const AIDE_MEMORY_MCP_SLUG = "genkiai-memory";

function buildAideMcpServers(cfg: McpConfigInputs, unit: string | null = null, tools?: SeatToolPaths): Record<string, unknown> {
  return {
    ...buildStaffMcpServers(cfg, unit, tools),
    [AIDE_MEMORY_MCP_SLUG]: askUserEntry(toolsOr(cfg, tools), { GENKIAI_MEMORY_TOOLS: "1" }),
  };
}

export function expectedAideMcpServers(cfg: McpConfigInputs, unit: string | null = null): string[] {
  return Object.keys(buildAideMcpServers(cfg, unit));
}
