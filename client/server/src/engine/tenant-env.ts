/**
 * 租户负载的身份与 env 增量 —— 纯函数，没有任何执行能力。
 *
 * 为什么单独成文件：`agent-client/child.ts`（起进程的客户端）要算 env 增量，而 `engine/exec.ts`（缝）又要 import 客户端 ——
 * 两边都从这里取，就不必互相 import（模块环在装配期只要有一处顶层求值就炸）。exec.ts 原样 re-export，调用方不改 import。
 */

/** 租户工作负载的身份（projectId 归属）。W7 起全部调用点都已穿线 —— 新增调用点必须带真实 projectId。 */
export interface TenantCtx {
  projectId?: string | null;
}

/** 实例级（平台自己的）负载的归属：不属于任何项目 / Assistant，隔离开着时以平台身份直跑（决议 21）。
 *  `domain-init`：共享域目录归 genkiai-svc（决议 29），里面的 `git init` 是平台自己的事。
 *  `xcode-host`（1-1）：模拟器 / serve-sim / 远程 Xcode 主机的 ssh·rsync 是设备预览的基础设施 —— 接入端只对这个归属放行那几个宿主工具
 *  （client/agent/src/seat.ts `HOST_TOOL_CTX`）。
 *  `library-import`：Library 从 GitHub 导入 skill 的下载（library/skill-import.ts）—— 落公共自定义根（Space 级、平台写），git 在工作机上以平台身份跑。 */
export function instanceWorkloadCtx(workload: "cli-version" | "account-usage" | "domain-init" | "xcode-host" | "library-import"): TenantCtx {
  return { projectId: `instance:${workload}` };
}

/** **与宿主等值也必须转发**的键：租户身份（`CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `GEMINI_CLI_HOME`）与浏览器抑制
 *  （`BROWSER`，T135）。调用方惯用 `{...process.env, EXTRA}`，值恰好等于宿主时普通增量规则
 *  会把它整条丢掉 —— 这张白名单是「显式声明」的契约，local 形态下同样由调用方遵守。 */
export const TENANT_IDENTITY_ENV: readonly string[] = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "BROWSER"];

/** 等值也必须转发的全集 = 身份键 + 席位 env 的 CDP 网关追加项（`cloak-gateway.ts` `seatEnvFor`：工作机上的网关地址 + 本单元 token）。
 *  控制面自己的 `process.env` 里也有 `CLOAK_HOST` / `CLOAK_PORT`（studio.ts `exportCloakUpstreamEnv` 写给本机接入端的上游地址；拆分形态的槽位
 *  没设就是 config.ts 的缺省上游，端口 9222），追加项的端口与它恰好相等时普通增量规则会把它整条丢掉，接入端那头的席位就拿到接入端自己的上游端口
 *  （saturn 2026-10-20：`CLOAK_PORT=19222` + 有效 token，席位连 19222 被 nft 拒、改 9222 才通）。三键只进这张表、不进身份键：
 *  身份键另外决定本机接入端启动环境里**不带**什么（boot.ts `AGENT_BASE_ENV_OMIT`），上游地址恰恰要带。 */
/** 云浏览器身份三键（cloak-upstream.ts `cloakIdentitySeatEnv`）同理：值与控制面自己的环境相同也要送到工作机上的席位。 */
export const TENANT_FORWARD_ENV: readonly string[] = [...TENANT_IDENTITY_ENV, "CLOAK_HOST", "CLOAK_PORT", "CLOAK_TOKEN", "CLOAK_TIMEZONE", "CLOAK_LOCALE", "CLOAK_PLATFORM"];

/** 调用方 env 相对 `base` 的**增量**（新增/改写的 string 键，保持插入序）；转发白名单（TENANT_FORWARD_ENV：身份键 + CDP 网关三元组）例外 —— 等值照样算进来。
 *  `base` = 接入端进程的环境：本机接入端是 Studio 起的，就是起它那一刻交给它的那一份（boot.ts `agentEnvBaseline`）—— 这样 Studio
 *  运行期改过的键（PATH 被调、身份切换）照样作为增量送到；不知道接入端环境（外部托管 / 远程）时退回 Studio 自己的环境（协议 §4.1 的定义）。 */
export function tenantEnvDelta(env: NodeJS.ProcessEnv | undefined, base: NodeJS.ProcessEnv = process.env): Array<[string, string]> {
  if (!env) return [];
  const delta: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (base[key] === value && !TENANT_FORWARD_ENV.includes(key)) continue;
    delta.push([key, value]);
  }
  return delta;
}
