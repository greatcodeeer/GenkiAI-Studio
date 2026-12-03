import { DEFAULT_DEV_MODEL, DEFAULT_CHAT_MODEL, DEFAULT_DESIGN_MODEL, DEFAULT_REVIEW_MODEL } from "@genkiai-studio/shared/models";
/**
 * 网关配置 — 全部可用环境变量覆盖；默认值面向"本机即生产服务器"的部署形态。
 * Google OAuth 凭据放 server/data/studio.secrets.json（gitignored）或环境变量。
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClaudeEffort } from "@genkiai-studio/shared/effort";
import { MODEL_CATALOG, followRetiredModelId } from "@genkiai-studio/shared/models";
import { createLogger } from "./log.js";
import { normalizeTeamDomain, type OpsAccessConfig } from "./ops-access.js";
import { shellQuote } from "./shell-quote.js";
import { CHAT_MODEL_WHITELIST, DESIGN_MODEL_WHITELIST, REVIEW_MODEL_WHITELIST, CLAUDE_MODEL_WHITELIST, DEV_MODEL_WHITELIST } from "./models.js";
import { DEFAULT_CLI_MIN_VERSION } from "./engine/cli-version.js";
import { DEFAULT_JEV_BASE_URL, DEFAULT_JEV_MODEL, type JevConfig } from "./jev.js";
import { CB_SOCKET_NAME, isRemoteMachine, SOCKET_PATH_MAX, type MachineId } from "@genkiai-studio/shared/agent-protocol";
import { workMachineFromEnv } from "./agent-client/work-machine.js";
import { VAULT_FILE_NAMES, VAULT_FILES } from "./vault.js";
import { PUBLIC_URL_FILE, readPublicUrlFile } from "./public-url.js";
import { relayBaseOriginFromHost } from "./auth.js";
import { hostTimeZone } from "./requester-time.js";

const log = createLogger("config");

/** env 指定的模型先按出厂换代表（`RETIRED_MODEL_IDS`）跟到后继，再过白名单。没有更新 env 的部署钉着旧 id 时留在原来的档位，不掉回角色默认。
 *  跟随之后仍不在白名单时归一回默认，并留一条可追查的警告：`reason` 说明是出厂目录里没有这个 id（没有后继的已下架档位 / 拼错），
 *  还是它在目录里、只是这个角色不收（`STUDIO_REVIEW_MODEL` 钉了 Gemini：review 跑手只会起 Claude / Codex）。 */
export function normalizeModel(raw: string | undefined, allowed: ReadonlySet<string>, fallback: string, envName: string): string {
  if (raw === undefined || raw === "") return fallback;
  const id = followRetiredModelId(raw);
  if (allowed.has(id)) return id;
  const reason = MODEL_CATALOG.some((m) => m.id === id) ? "not offered for this role" : "not in the shipped catalog";
  log.warn("env model is no longer allowed, falling back to default", { env: envName, value: raw, fallback, reason });
  return fallback;
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** client/server（src 与 dist 各差一级，向上找 package.json 定位） */
function findServerRoot(): string {
  let dir = HERE;
  for (let i = 0; i < 5; i++) {
    if (existsSync(resolve(dir, "package.json"))) return dir;
    dir = resolve(dir, "..");
  }
  return resolve(HERE, "..");
}

/**
 * 装机根（`client/` 的上一级，母舰上即本仓仓根）—— 与 `loadConfig()` 里的 `repoRoot` 同一条
 * 推导规则，给**拿不到 cfg 的模块**（如 cron 内建动作表）当缺省根用。
 * T256：这类模块过去各自写死母舰那条 macOS 绝对路径，母舰上碰巧对、租户 Space 上是一条
 * 既不存在也无权创建的路径 —— 缺省值必须随装机位置走，不能钉某一台机器。
 */
export function installRepoRoot(): string {
  return resolve(findServerRoot(), "../..");
}

/** Studio 数据目录：`STUDIO_DATA_DIR`，缺省 `<serverRoot>/data`。`loadConfig()` 与拿不到 cfg 的模块（cron 内建动作表）同一条推导。 */
export function studioDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env["STUDIO_DATA_DIR"] ?? resolve(findServerRoot(), "data");
}

/**
 * 2026-09-24 洞 3 · 平台**自己执行 / import** 的 skills 代码只从发布树取。租户机上的生效 skills 根（`skillsRoot`）在数据卷上，
 * 是启动时播种的拷贝、不是发布树：从那里 import 进 Studio 主进程、或以平台身份起跑手，谁改得了那里的一个 .mjs
 * 就是以 genkiai-svc 执行任意代码。发布树（`repoRoot`，由运行代码的位置推出）席位写不了。
 * `skillsRoot` 只剩两种用途：模型侧的 SKILL.md 指针与席位自己跑的命令（席位身份，没有可跨的边界），以及跑手的状态根（GENKIAI_ROOT）。
 * 母舰两者是同一个目录，行为不变。
 */
export function platformSkillsDir(cfg: { repoRoot: string }): string {
  return resolve(cfg.repoRoot, "skills");
}

export interface StudioConfig {
  port: number;
  host: string;
  /** GenkiAI 仓库根（projects/、skills/ 所在） */
  repoRoot: string;
  projectsRoot: string;
  /** staff 常驻席位根（T109 面A，rubric 冻结）：与 projects/ 平级，staff/<id>/ 是该席位唯一全可写域 */
  staffRoot: string;
  /** T166 · 公司知识库根：与 projects 同级（租户机独占 ⇒ 实例级即公司级）。三席只读挂载，
   *  写入只走 Library → Folder 管理面 API。默认 `dirname(projectsRoot)/library`，
   *  `STUDIO_LIBRARY_ROOT` 覆盖（形状照 projectsRoot）。 */
  libraryRoot: string;
  /** 共享域根（2026-09-17 Ethan 拍板）：与 projects 同级的 `shared/`，每个共享域一个子目录
   *  `<sharedRoot>/<domainId>/`（KEYS.md / CONTEXT.md / LOG.md + 任意共有物），成员项目的三席
   *  （引擎 / chat / cron）以 `--add-dir` **读写**挂载；管理面走 `/api/domains/*`。默认
   *  `dirname(projectsRoot)/shared`，`STUDIO_SHARED_ROOT` 覆盖（形状照 libraryRoot）。 */
  sharedRoot: string;
  /** T109 面B：入口云 relay 接入（team 主机出向注册）。null = 直连部署（Ethan 主仓现状）。
   *  配了 relay 的主机：公网流量全经云、OAuth 用共享回调、通用 iOS 推送可经云发送。 */
  relay: { url: string; tenant: string; hostKey: string } | null;
  /** T237 · Aide 席位记忆（平台集中式记忆服务）的**主站回环**通道：url + 本机秘密文件。
   *  租户 Space（cfg.relay 非空）不用它 —— 记忆请求经 relay 隧道，这里的值被忽略；null = 记忆面关闭
   *  （`STUDIO_MEMORY=off`，或 mock 引擎且未显式给 STUDIO_MEMORY_URL 的冒烟实例）。 */
  memory: { url: string; secretFile: string; explicit: boolean } | null;
  /** T109 面D：这台主机是否暴露 Ethan 专属工具链功能（专属 APNs 通道、内部工具页）。
   *  缺省 = 直连自用主机开、relay 外部租户关；STUDIO_INTERNAL_TOOLS=0/1 显式覆盖。
   *  **服务端强制**：内部工具 API 按它 gate，外部租户即使直探 deep-link/API 也 403。 */
  internalTools: boolean;
  skillsRoot: string;
  serverRoot: string;
  dataDir: string;
  /** W3（UPGRADE-POOL.md）：`/internal/*` 专用 unix socket 的监听路径。缺省
   *  `<dataDir>/internal.sock`；`STUDIO_INTERNAL_SOCK` 覆盖（`off`/`0` 关闭 → null）。
   *  这条通道只服务 `/internal/*`（挂进租户容器时不许把整个 API 面带进去）。 */
  internalSock: string | null;
  /** W3：`internalAskUrlFor()` 给引擎/席位子进程下发哪种回连形态。缺省 `tcp`
   *  （`http://127.0.0.1:<port>`，与从前逐字一致）；`STUDIO_INTERNAL_ASK_MODE=unix`
   *  下发 `unix:<internalSock>` —— 容器里 loopback 不通，socket 挂载是唯一回连路。 */
  internalAskMode: "tcp" | "unix";
  uploadsDir: string;
  webDistDir: string;
  /** Studio 主机时区（`STUDIO_TZ`）：CLI 席位的 `TZ`、按天的账本。席位对人报时用请求人自己的时区（`users.tz`，
   *  见 `requester-time.ts`），这里只是还没记到那个时区时的退路。 */
  timezone: string;
  engine: "claude" | "mock";
  /** Claude CLI 版本地板（T53）：低于它 → Status 警告条 + 日志明说 MCP 首轮竞态风险。
   *  来源优先级 `STUDIO_CLAUDE_MIN_VERSION` env → 主仓 config.json 的 `claude_cli.min_version`
   *  → 缺省 2.1.221。**改配置即可，不必改代码**（每次进程重启重读，与 MATLAB 那块同一手法）。 */
  claudeMinVersion: string;
  model: string;
  effort: string;
  /** Review 的实例默认模型（项目可覆盖，宿主与 CLI 均消费） */
  reviewModel: string;
  /** Review 的实例默认 effort（项目可覆盖）。 */
  reviewEffort: string;
  /** Chat 对话助手（需求确认 + 归纳）的模型 / Effort（cron 席也取这一格；缺省 xhigh） */
  chatModel: string;
  chatEffort: string;
  /** 规划模型：DESIGN 阶段 Gate A 批准后 → Gate C 批准前的会话轮（架构+执行计划）专用 */
  planModel: string;
  /** 规划轮 Effort（默认 xhigh：架构/计划质量优先，量小烧得起） */
  planEffort: string;
  devLogin: boolean;
  /** 本 space 的指定管理员邮箱**集合** = 在入口云门户上创建它的那个账号（开通时下传），
   *  外加它的别名邮箱（T203：Meng 的 Google 别名与主邮箱同权）。配了就取代「首登即 owner」：
   *  只有集合内的邮箱能当 owner，其余人凭邀请入场。成员一律 trim + 小写后**全等**比对。
   *  空数组 = 直连自用主机的老形态，语义一字不变。
   *  来源（env 优先于 secrets，两层内部取并集）：`STUDIO_OWNER_EMAILS`（逗号/分号/空白分隔）
   *  ∪ `STUDIO_OWNER_EMAIL`（旧键）；secrets 的 `ownerEmails`（数组或分隔字符串）∪ `ownerEmail`（旧键）。 */
  ownerEmails: string[];
  google: { clientId: string; clientSecret: string } | null;
  /** 翻译用的 Vercel AI Gateway 凭据（T151）。**服务端持有、全部租户共用同一条路** ——
   *  从前翻译 spawn 的是租户机上的 claude CLI，花的是租户自己的额度。
   *  来源：env `STUDIO_TRANSLATE_GATEWAY_KEY` → 主仓 `config.json` 的 `ai.vercel_gateway.api_key`（gitignored）。
   *  null = 本机没有 key：租户 Space 的常态（2026-09-21 起 key 只在 relay，经隧道 `translate.req` 代调、逐次记日志 ——
   *  见 studio.ts 的 `relayCall`）；既无 key 也无 relay ⇒ 翻译如实失败并原文兜底（不静默假装成功）。 */
  translateGatewayKey: string | null;
  /** 2026-09-23 · TypeSafe Jev（类型化判定模型，见 jev.ts）：队列语义查重 + 译文拒答/漏翻复核。
   *  来源：env `STUDIO_TYPESAFE_API_KEY` → 主仓 `config.json` 的 `ai.typesafe.api_key`（gitignored）；
   *  `base_url` / `model` 可在同一块覆盖，模型缺省钉 `jev-1.13.0`。null = 本机没有 key：租户 Space 的常态 —— 有 relay 隧道就经
   *  `jev.req` 代调（key 与版本钉在 relay，见 studio.ts 的 JevClient 接线）；没有 relay 或 relay 没报 `jev` 能力位 ⇒ 两个功能都不启用。 */
  jev: JevConfig | null;
  /** 对外访问地址（OAuth 回调基址、推送链接、门户担保条目都跟它走）。`<dataDir>/public-url.json` 压过 env `STUDIO_PUBLIC_URL`，见 public-url.ts。 */
  publicUrl: string | null;
  /** 同源闸的额外放行名单（origin-gate.ts）：env `STUDIO_ALLOWED_ORIGINS`，逗号分隔的完整 origin，逐项精确匹配、没有通配。
   *  缺省空 —— 判据本身是「Origin 的宿主 == 这一发请求的 Host」，publicUrl 自动在名单里；只有前置代理改写了 Host 的部署才需要填。 */
  allowedOrigins: string[];
  /** APNs 推送（Node 直连 api.push.apple.com，.p8 签 ES256 JWT）；null = 未配置 */
  apns: { key: string; keyId: string; teamId: string; bundleId: string; production: boolean } | null;
  /** 远程 Xcode 主机（模拟器 + xcodebuild 整体外移，如 walle）；null = 本机执行 */
  xcodeRemote: XcodeRemoteConfig | null;
  /** 远程 MATLAB MCP server（stdio 经 ssh 接回）；null = 不注入该 MCP server */
  matlabRemote: MatlabRemoteConfig | null;
  /** CloakBrowser 后端（每用户"自己的云端浏览器"，2026-08-29）的地址 —— 3-5 起**只交给本机接入端**（studio.ts `exportCloakUpstreamEnv`：
   *  它的 `cloak` 隧道目标落在这里），控制面自己从不拨它（Live View / 浏览器态 / 网关上游 / 回收器都经 `agentCloakUpstream`）。
   *  来源：env `CLOAK_HOST` / `CLOAK_PORT`（与 skills/cloak-browser、接入端同一组键）→ 主仓 `config.json` 的 `cloak` 块 → 本机 9222
   *  （`resolveCloakUpstream`）。2026-11-29 起源码里不再写任何一台机器的地址：容器在别的机器上的部署（母舰）把地址写进自己的 config.json。
   *  旧形态租户机由开通模板写 env 指到本机容器；拆分形态的接入端读它自己的环境（缺省工作机布局 127.0.0.1:19222）。 */
  cloak: { host: string; port: number };
  /** 这台主机的 iOS 签名身份（主仓 `config.json` 的 `signing` 块，`resolveIosSigning`）：只进项目席提示词的 Tech Stack 段。null = 没配。 */
  iosSigning: IosSigningIdentity | null;
  /**
   * 会议录音转写用的 OpenAI key（`gpt-4o-transcribe-diarize`）。来源优先 env
   * `STUDIO_OPENAI_KEY`，否则主仓 `config.json` 的 `ai.openai.api_key`（与 daemon 同一份）。
   * null = 开会按钮点下去会明确报"未配置"，而不是静默失败。
   */
  openaiKey: string | null;
  /** T351 · Teams 参会的流式识别与语音合成（火山）的 key：env `STUDIO_VOLC_KEY`，否则主仓 `config.json` 的 `ai.volcengine.asr_api_key`
   *  （与 daemon 的口述转写同一把）。这是本机的那一把，只有母舰有，平台不按场签发时才用它（`meetbot/keys.ts`）。
   *  没有 ⇒ null：这台 Studio 只能经平台按场拿 key（租户机器上不存 key）。 */
  volcKey: string | null;
  /** Teams 参会 ·「我的声音」的音色槽位代号（火山控制台里买的，`S_…`）：env `STUDIO_VOLC_VOICE_SLOTS`（逗号分隔），否则主仓 `config.json` 的
   *  `ai.volcengine.voice_slots`。一个槽位放一个人的音色。空 ⇒ 这台 Studio 没有「我的声音」这一项（`meetbot/my-voice.ts`）。 */
  volcVoiceSlots: string[];
  /**
   * 2026-09-08（Ethan 拍板方案 B 的第二步）· 语音通话的**网关 key 不再进 Studio 配置**：主站与租户 Space
   * 都到平台（根仓记忆/语音服务，`ai.vercel_gateway.voice_api_key`）换短期 secret，预算也由平台一份记。
   * 这台 Studio 只要有平台通道（主站 `memory` 回环 / 租户 relay）就有通话面 —— 见 `voice/platform.ts`。
   * 会议转写仍用上面的 `openaiKey`（`gpt-4o-transcribe-diarize` 不在网关阵容里）。
   */
  /**
   * T157 · 租户机备份 / 自更新布局（开通器写进 studio.env 的 GENKIAI_* 键）。null = 这台机没有
   * 备份层与自更新（母舰 / 开发态）：备份接口回 404、更新器不启动、重启状态机走 full 形态。
   */
  hostLayout: HostLayoutConfig | null;
  /**
   * 3-6 · 这个 Space 的工作机 id（`STUDIO_AGENT_MACHINE`，解析只在 agent-client/work-machine.ts）：`local` = 同机形态（母舰 / 旧形态 Space），
   * 其余 = 拆分形态（租户树在那台机器上，Studio 这边的根只是名字）。5-2：**只有 loadConfig 读一次**（拆分形态的两道守卫也吃这一份），
   * studio.ts 把它交给接入端面（`startAgentPlane({ workMachine: cfg.workMachine })`）—— 接入端面不再自己读环境。
   */
  workMachine: MachineId;
  /**
   * 租户根（`GENKIAI_TENANT_ROOT`：units / library-custom 的私有面从它推，studioUnitFsRoots / libraryCustomRoots）。母舰 / 开发态 null。
   * 3-6 · 拆分形态 = 名字 `<dataDir>/work-machine`（与 projectsRoot 等同一条规则，见 loadConfig）：租户树在工作机上，这里的路径只用来叫出根名。
   */
  tenantRoot: string | null;
  /**
   * T157 · 母舰调 relay 管理端的凭据（看租户版本表 / Push updates）。来源 secrets `relayAdmin`
   * 或 env `STUDIO_RELAY_ADMIN_URL` + `STUDIO_RELAY_ADMIN_KEY`。null = 这台 Studio 不是管理者。
   */
  relayAdmin: { url: string; key: string } | null;
  /**
   * ops.rsi.am（client/ops 独立控制页）打 `/api/ops/*` 的 Bearer 口令：secrets `opsToken`（≥ 32 字符）或 env `STUDIO_OPS_TOKEN`。
   * null = 不开这几条口（404）。母舰之外的 Studio 不配。
   */
  opsToken: string | null;
  /**
   * T299 · ops 口的第二个判据：Cloudflare Access 应用（team 域 + AUD tag）。来源 secrets `opsAccess` `{ teamDomain, aud }`
   * 或 env `STUDIO_OPS_ACCESS_TEAM_DOMAIN` + `STUDIO_OPS_ACCESS_AUD`（每项 env 非空才盖过 secrets；两项都要有）。配了 ⇒ 每一发 `/api/ops/*`
   * 都要带 Access 签的 JWT（ops-access.ts）。null = 没写（secrets 里没有 `opsAccess` 这个键、两个 env 都空）⇒ 只验 bearer（Ethan 2026-10-09 定：
   * 上线安全），开机 WARN，`/api/ops/status.opsAccess` = false，ops 页标出来。"invalid" = 写了但不合格（值不对、形状不是
   * `{ teamDomain: string, aud: string }`、secrets 文件读不出）⇒ ops 口全拒（503 `access_misconfigured`），不退回只验 bearer。
   */
  opsAccess: OpsAccessConfig | "invalid" | null;
  /**
   * Spaces 门户所在基域的 origin（不带路径：push.ts 拿它的 host 拼租户子域）；目录页在它的 `/console`，
   * `/api/meta` 下发 portalUrl 时补上这段路径（设置区「切换 Space」入口的落点）。
   * 优先 env `STUDIO_PORTAL_URL` / secrets.portalUrl；租户机没配就取租户公网地址去掉租户段（`https://mars.rsi.am` → `https://rsi.am`），
   * 再取 relay 接入地址的 http(s) origin（门户就跑在 relay 主机上）；都没有则回落产品缺省（与 iOS
   * `EXPO_PUBLIC_PORTAL_URL` 的缺省同源）。remote-assist 的下载根缺省也从它推（`assistDownloadBase`）。
   * 2026-10-30 自节点 · **null = 没有门户**：`STUDIO_PORTAL_URL=none`，或自节点形态（`node` 非空）没显式给门户地址。
   * 消费方必须判 null：`/api/meta` 不下发 portalUrl（web 不画 Switch 键）、push.ts 不拼租户子域、母舰邮箱基域为空。
   */
  portalUrl: string | null;
  /**
   * 2026-10-23 · relay Notify 通道的公开口 origin（席位 env `GENKIAI_NOTIFY_URL`，genkiai-notify 打 `<origin>/notify/send`）。
   * 优先 env `STUDIO_NOTIFY_URL`；租户 Space 取 portalUrl（门户与 Notify 口同在 relay 基域）；母舰取 relayAdmin.url 的 origin；
   * 两样都没有（直连、无 relay 的独立部署）⇒ null：席位不带 GENKIAI_NOTIFY_URL，genkiai-notify 如实说没接。
   * 自节点形态取 publicUrl 的 origin：节点自己开 `/notify/send`（notify-local.ts），不经 relay。
   */
  notifyUrl: string | null;
  /**
   * 2026-10-30 自节点 · 本地账号密码登录（auth.ts passwordLogin / register / setup）。`STUDIO_PASSWORD_AUTH=1/0` 显式；
   * 缺省 = 没有 Google、没有 relay、dev 登录也关着（公网绑定）—— 正是「容器绑 0.0.0.0 又不配 Google」那个从前没有任何登录方式的形态。
   * 母舰（有 Google）与 Space（有 relay）缺省关；只绑回环的冒烟实例 devLogin 开着 ⇒ 也关。
   */
  passwordAuth: boolean;
  /** 自节点形态 = passwordAuth 为真。`name` = `STUDIO_NODE_NAME`（缺省主机名）：推送标题的 `[name]`、`/api/meta.node.name`。null = 母舰 / Space / 开发态。 */
  /** 自节点形态；`imageRef` = compose 传的 `STUDIO_IMAGE_REF`（GENKIAI_IMAGE:GENKIAI_TAG），管理页版本块拿它问镜像仓库有没有新构建。 */
  node: { name: string; imageRef?: string | null } | null;
  /** 自节点经中心 relay 发 iOS 推送的 HTTPS 口（`STUDIO_PUSH_RELAY_URL`，如 https://rsi.am；push-relay-client.ts）。null = 没有 iOS 推送（Web Push 仍全本地）。 */
  pushRelay: { url: string } | null;
  /** 远程协助二进制目录（`STUDIO_ASSIST_DIR`：genkiai-assist-<os>-<arch>[.exe] + .sha256，Studio 自己在 `/dl/*` 发）。null = 不自托管。 */
  assistDir: string | null;
  /**
   * 远程协助下载根（`STUDIO_ASSIST_DOWNLOAD_BASE`）。缺省：assistDir 在且 publicUrl 是 https ⇒ `<publicUrl>/dl`；否则门户 `<portalUrl>/dl`；
   * 两样都没有 ⇒ null ⇒ Remote Instance 关（remote-assist/manager.ts remoteAssistUrlsOf 只认 https）。
   */
  assistDownloadBase: string | null;
  /** 管理页「更新」键打的更新器（`STUDIO_UPDATER_URL` + `STUDIO_UPDATER_TOKEN`；compose 里是 watchtower 的 HTTP API）。null = 不显示更新键。 */
  /** `timeoutMs` 只给冒烟用（打更新器超时的那条路要在几百毫秒内走到），生产不给 = `UPDATER_TIMEOUT_MS` */
  updater: { url: string; token: string; timeoutMs?: number } | null;
  /** 自节点进程内备份：`GENKIAI_SNAPSHOTS_DIR` + `GENKIAI_BACKUP_DIR` 都设了 ⇒ 每 12 h 调 genkiai-backup.sh（backup.ts nodeBackupLayer）。只在 node 形态生效。 */
  nodeBackup: { snapshotsDir: string; backupDir: string } | null;
  /**
   * 2026-10-30 自节点 review · 认 `x-forwarded-for` 的对端（`STUDIO_TRUSTED_PROXIES`：逗号分隔的 IP / CIDR，如 compose 边缘网段 `172.30.0.0/24`）。
   * 空（缺省）= 一个都不认：密码登录限流键一律取套接字对端（http.ts clientIpOf）。坏条目 WARN 后跳过。可选只为冒烟手写的 cfg。
   */
  trustedProxies?: readonly string[];
}

/** 2026-10-30 自节点 review · `STUDIO_TRUSTED_PROXIES` → 校验过形状的 IP / CIDR 条目（IPv4 映射形归 IPv4）；坏条目 WARN 跳过。 */
/**
 * 「我的声音」的音色槽位代号：env 的逗号分隔串优先，否则主仓配置里的数组。只留形状像槽位代号的（`S_…`），去重。
 * 配置写错的那几项被丢掉，不让整台 Studio 起不来。
 */
export function voiceSlotsFrom(envRaw: string | undefined, fileRaw: unknown): string[] {
  const list = envRaw?.trim() ? envRaw.split(",") : Array.isArray(fileRaw) ? fileRaw : [];
  const out: string[] = [];
  for (const raw of list) {
    const slot = typeof raw === "string" ? raw.trim() : "";
    if (/^S_[A-Za-z0-9]{4,40}$/.test(slot) && !out.includes(slot)) out.push(slot);
  }
  return out;
}

export function parseTrustedProxies(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    const [addr, bits, extra] = entry.split("/");
    const ip = /^::ffff:\d+\.\d+\.\d+\.\d+$/.test(addr ?? "") ? addr!.slice(7) : (addr ?? "");
    const family = isIP(ip);
    // 只认纯数字前缀（`Number("")` 是 0：`10.0.0.0/` 照收就成了 /0，信任全网）
    const prefix = bits === undefined ? null : /^\d{1,3}$/.test(bits) ? Number(bits) : -1;
    const okPrefix = prefix === null || (prefix >= 0 && prefix <= (family === 6 ? 128 : 32));
    if (!family || extra !== undefined || !okPrefix) {
      log.warn("STUDIO_TRUSTED_PROXIES entry ignored: not an IP or CIDR", { entry: entry.slice(0, 80) });
      continue;
    }
    out.push(prefix === null ? ip : `${ip}/${prefix}`);
  }
  return out;
}

/** T157 · studio.env 里的租户机布局（全部来自 renderLayoutEnv，这里只读不推）。 */
export interface HostLayoutConfig {
  localRoot: string;
  /** 数据卷挂载点（GENKIAI_TENANT_ROOT）；满盘巡检 statfs 它。null = 没配（老 studio.env） */
  tenantRoot: string | null;
  releasesDir: string;
  currentDir: string;
  snapshotsDir: string;
  backupDir: string;
  /** 2026-09-24 洞 4 · 平台保险库根（在就是快照 / 备份的落点，席位进不去）；null = 老布局（卷内 platform/） */
  platformVault: string | null;
  /** 发布产物 s3://bucket/prefix/current.tar.gz（自更新据此推 bucket/prefix） */
  sourceArtifact: string | null;
  /** 2026-09-26 · 该 Space 的数据卷 id（studio.env GENKIAI_VOLUME_ID，开通时由 relay 写）；备份清单的云侧快照层据此查 */
  volumeId: string | null;
  awsBin: string;
  /** studio.env 的路径（备份脚本据此取 dataDir 等） */
  envFile: string;
}

/**
 * 远程 MATLAB MCP server 的落点（官方 `matlab-mcp-server`，**只有 stdio 传输**且必须与
 * MATLAB 同机）。MATLAB 装在 walle、daemon 在本机，所以二进制跑远端、stdio 经 `ssh -T` 接回。
 * 形状刻意与 `XcodeRemoteConfig` 平行 —— 同一个远程主机、同样的"配齐才启用"口径，不另造机制。
 * 值来自**主仓 `config.json` 的 `matlab` 块**（与 daemon 共用一份，见 `loadMainConfig`），
 * `STUDIO_MATLAB_*` 可逐项覆盖。三项（target/bin/root）缺一 → null → 整条 server 不写进 mcp-config。
 */
export interface MatlabRemoteConfig {
  /** ssh 目标（`user@100.x.y.z` 或 ssh config 别名） */
  target: string;
  /** ssh 命令（冒烟测试可替换为本地伪 ssh） */
  sshCmd: string;
  /** 远端 matlab-mcp-server 二进制的绝对路径 */
  bin: string;
  /** 远端 MATLAB.app 根，如 `/Applications/MATLAB_R2026a.app` */
  root: string;
  /** `auto`/`existing` = 常驻会话（形态 B，变量跨调用保留）；`new` 会退化成每次新开 */
  sessionMode: string;
  /** ssh 起的进程不在 console user 的 aqua session 内，画不了图窗 → 默认 nodesktop */
  displayMode: string;
}

/**
 * 由 `MatlabRemoteConfig` 拼出 MCP stdio 条目。
 *
 * **与主仓 `src/shared/config.ts` 的 `buildMatlabMcpEntry` 必须逐字段一致。** 那边我一度在注释里
 * 写成"拼法只写一遍、两处消费同一形状"，而 Studio 这边其实是手抄的一份 —— 说了代码没做的事
 * （review #1 @ `4f63db17` 的 major）。**跨 workspace 真共享不可行**：`client/server` 的
 * tsconfig 是 `rootDir: "src"` + `include: ["src"]`，编译不到主仓的 TS；反过来主仓也引不到
 * `@genkiai-studio/*`。所以现实是两处各有一份，**一致性改由 `pnpm smoke:matlab` 的契约断言锁住**
 * —— 同样输入下两侧的 `command`/`args` 必须逐字段相等，谁先漂谁的测试先红，而不是靠"记得同步"。
 *
 * 唯一允许的差异：主仓那份多一个 `type: "stdio"`（Claude 的 `--mcp-config` 格式带它），
 * Studio 写的 `mcp-config.json` 不带 —— 与同文件里 `genkiai-ask-user` 的写法保持一致。
 */
export function buildMatlabMcpEntry(m: MatlabRemoteConfig | null | undefined): { command: string; args: string[] } | null {
  if (!m) return null;
  // 每个 token 单独 shellQuote：ssh 把剩余参数拼成一条字符串交给**远端 shell**，带空格的
  // 路径（`/Applications/MATLAB R2026a.app`）会被拆词，引号/`;`/`$` 会被当成 shell 语法。
  // 复用 `shell-quote.ts` 那一份（xcode-host 的远端执行层是它的第一个消费者）。
  const remote = [
    shellQuote(m.bin),
    shellQuote(`--matlab-root=${m.root}`),
    shellQuote(`--matlab-session-mode=${m.sessionMode}`),
    shellQuote(`--matlab-display-mode=${m.displayMode}`),
  ].join(" ");
  return {
    command: m.sshCmd,
    // `-T` 不能省：分配 pty 会插入回显、把 \n 变成 \r\n，JSON-RPC 逐行协议当场就坏。
    // 远端命令整体作为一个 argv，避免被 ssh 二次分词。
    args: ["-T", m.target, remote],
  };
}

export interface XcodeRemoteConfig {
  /** ssh 目标（`user@100.x.y.z` 或 ssh config 别名） */
  target: string;
  /** serve-sim helper 绑定/回连地址（tailnet IP；默认取 target 的主机段） */
  addr: string;
  /** 远端 GenkiAI 仓库镜像根；相对路径 = 相对远端 $HOME */
  root: string;
  /** ssh 命令（冒烟测试可替换为本地伪 ssh） */
  sshCmd: string;
}

/** T299 · `studio.secrets.json` 在、却读不出一个 JSON 对象（loadSecrets 退回空表）。opsAccess 据此判「写了但读不出」，不当成没写。 */
const SECRETS_UNREADABLE: unique symbol = Symbol("studio.secrets.json unreadable");

interface SecretsFile {
  [SECRETS_UNREADABLE]?: true;
  googleClientId?: string;
  googleClientSecret?: string;
  /** APNs 推送凭据：.p8 内容（key）或路径（keyPath，相对 dataDir）+ Key/Team/bundle。缺任一 → 推送禁用 */
  apns?: { key?: string; keyPath?: string; keyId?: string; teamId?: string; bundleId?: string; production?: boolean };
  /** 入口云 space 接入三元组。hostKey 是密钥材料 —— 放这里（gitignored）而不是 pm2
   *  ecosystem（入库）；env 仍可覆盖，口径与 google/apns 一致。 */
  relay?: { url?: string; tenant?: string; hostKey?: string };
  /** 本 space 的指定管理员（门户创建者）；等价于 env STUDIO_OWNER_EMAIL。旧键，继续可用 */
  ownerEmail?: string;
  /** 指定管理员邮箱多值（数组，或逗号/分号/空白分隔的字符串）；等价于 env STUDIO_OWNER_EMAILS */
  ownerEmails?: string[] | string;
  /** T157 · 母舰专用：relay 管理端（基域 origin + adminKey）。租户机的 secrets 里没有这一项。 */
  relayAdmin?: { url?: string; key?: string };
  /** 母舰专用：ops.rsi.am 的 Bearer 口令（与 Worker 的 STUDIO_OPS_TOKEN 同值）。 */
  opsToken?: string;
  /** 母舰专用（T299）：护着 zion.rsi.am `/api/ops/*` 的 Cloudflare Access 应用。 */
  opsAccess?: unknown;
  /** Spaces 门户地址覆盖；等价于 env STUDIO_PORTAL_URL。 */
  portalUrl?: string;
}

/** 主仓 `config.json` 里我们关心的那一块（snake_case，随主仓既有风格）。 */
interface MainConfigFile {
  matlab?: {
    target?: string;
    bin?: string;
    matlab_root?: string;
    ssh_cmd?: string;
    session_mode?: string;
    display_mode?: string;
  };
  /** 会议录音转写用的 OpenAI key（与 daemon 共用主仓那一份，不再复制一遍到 secrets）。 */
  ai?: {
    openai?: { api_key?: string };
    volcengine?: { asr_api_key?: string; voice_slots?: unknown };
    vercel_gateway?: { api_key?: string; voice_api_key?: string; voice_daily_budget_usd?: number };
    typesafe?: { api_key?: string; base_url?: string; model?: string };
  };
  /** Claude CLI 版本地板（T53）。缺省 2.1.221 —— 修掉 MCP 首轮竞态的那一版。 */
  claude_cli?: { min_version?: string };
  /** 云浏览器（cloak）容器的地址：这台主机自己的部署事实，不写在源码里。env `CLOAK_HOST` / `CLOAK_PORT` 压过它。 */
  cloak?: { host?: unknown; port?: unknown };
  /** iOS 签名身份（Apple 账号、Team ID、App Store Connect key 的 id 与 issuer：都不是凭据）。同一块里的 `p12_password` 是凭据，Studio 不读它。 */
  signing?: { apple_account?: unknown; team_id?: unknown; asc_key_id?: unknown; asc_issuer_id?: unknown };
}

/**
 * cloak 容器的上游地址：env → 主仓 config.json 的 `cloak` 块 → 本机 9222。端口要是 1–65535 的整数，不是就落到下一档
 * （从前 `Number(env)` 把写坏的端口变成 NaN 一路交给接入端）。导出给冒烟直测。
 */
export function resolveCloakUpstream(block: MainConfigFile["cloak"], env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const port = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  };
  return {
    host: env["CLOAK_HOST"]?.trim() || (typeof block?.host === "string" ? block.host.trim() : "") || "127.0.0.1",
    port: port(env["CLOAK_PORT"]) ?? port(block?.port) ?? 9222,
  };
}

/** 这台主机的 iOS 签名身份：进提示词的四项标识（都不是凭据，但属于主机的主人，不写在源码里）。 */
export interface IosSigningIdentity {
  appleAccount: string;
  teamId: string;
  ascKeyId: string;
  ascIssuerId: string;
}

/** 四项的形状：邮箱 / 字母数字 id / UUID。值会进提示词的行内代码，反引号、空白、换行一律不收。 */
const SIGNING_VALUE_RE = /^[A-Za-z0-9._@+-]{1,128}$/;

/**
 * `signing` 块 → 签名身份。四项缺一项或形状不对 ⇒ null：半套标识比没有更糟（席位会拿着缺的那项去猜）。导出给冒烟直测。
 */
export function resolveIosSigning(block: MainConfigFile["signing"]): IosSigningIdentity | null {
  const s = (v: unknown): string => (typeof v === "string" && SIGNING_VALUE_RE.test(v.trim()) ? v.trim() : "");
  const id = { appleAccount: s(block?.apple_account), teamId: s(block?.team_id), ascKeyId: s(block?.asc_key_id), ascIssuerId: s(block?.asc_issuer_id) };
  return Object.values(id).every((v) => v !== "") ? id : null;
}

/** `ai.typesafe` 块 → Jev 配置（env 优先）；没有 key ⇒ null。导出给冒烟直测解析口径。 */
export function resolveJevConfig(block: { api_key?: string; base_url?: string; model?: string } | undefined): JevConfig | null {
  const apiKey = process.env["STUDIO_TYPESAFE_API_KEY"]?.trim() || block?.api_key?.trim() || "";
  if (!apiKey) return null;
  // `jev-latest` 会在服务端静默换代 ⇒ 判定口径跟着漂；配成 latest 也按钉死的版本走。
  const model = block?.model?.trim();
  return {
    apiKey,
    baseUrl: process.env["STUDIO_TYPESAFE_BASE_URL"]?.trim() || block?.base_url?.trim() || DEFAULT_JEV_BASE_URL,
    model: model && model !== "jev-latest" ? model : DEFAULT_JEV_MODEL,
  };
}

/**
 * 读主仓 `config.json`（gitignored）—— MATLAB 三项的**权威来源**，Studio 与 daemon 共用同一份。
 *
 * 起因是一次真实的踩坑：这三项原本只走 `ecosystem.config.cjs` 的 env，而 **pm2 不会重读
 * ecosystem 文件** —— env 是 `pm2 start` 那一刻烤进进程的，Studio 的自重启（SIGINT → pm2
 * autorestart）拿不到新值，得人肉 `pm2 restart ecosystem.config.cjs --update-env`。改成读
 * config.json 后，同一份配置两边共用、且**每次进程重启都从磁盘重读**，ops.rsi.am 控制页的 Restart services
 * （它 restart genkiai-memory 之后也会把 Studio 自身重启一遍）就足以生效。
 *
 * `STUDIO_MAIN_CONFIG` 只为冒烟测试提供一个可指向临时文件的出口 —— 否则 smoke 会读到真实
 * config.json，"未配置 → null"这类用例在装了 MATLAB 的机器上必然假红。
 * 文件缺失或 JSON 坏掉都**只告警不抛**：网关不该因为主仓配置格式问题起不来。
 */
function loadMainConfig(repoRoot: string): MainConfigFile {
  const p = process.env["STUDIO_MAIN_CONFIG"]?.trim() || resolve(repoRoot, "config.json");
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as MainConfigFile;
  } catch (err) {
    // 只记错误名与位置数字：新版 V8 的 JSON 解析报错会把出错处约 30 字原文嵌进 message，而 config.json 可含聚合密钥。
    log.warn("failed to parse main config.json; matlab wiring disabled", { path: p, ...parseErrFields(err) });
    return {};
  }
}

/** 解析失败只上报错误名与 `position N` 的数字（若有），绝不上报 message / String(err) —— 两者都可能带原文片段。 */
function parseErrFields(err: unknown): { error: string; position?: number } {
  const name = err instanceof Error ? err.name : "error";
  const m = err instanceof Error ? /position (\d+)/.exec(err.message) : null;
  return m ? { error: name, position: Number(m[1]) } : { error: name };
}

function loadSecrets(dataDir: string): SecretsFile {
  const p = resolve(dataDir, VAULT_FILES.secrets);
  if (!existsSync(p)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(p, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as SecretsFile;
    log.warn("studio.secrets.json is not a JSON object; ignoring it");
  } catch (err) {
    log.warn("failed to parse studio.secrets.json; ignoring it", parseErrFields(err));
  }
  return { [SECRETS_UNREADABLE]: true };
}

function envRootOverride(name: string): string | null {
  const v = process.env[name]?.trim();
  return v ? resolve(v) : null;
}

/** 引擎侧（MCP 孙进程 / PATH 垫片）回连宿主 `/internal/*` 的基址 —— 全仓唯一拼装点，
 *  三个席位不许各自拼串（先例照 engine/mcp-config.ts 的「谁都不许自己拼」）。
 *  W3 起两种形态（客户端唯一解析器 = `bin/internal-url.mjs`）：
 *    tcp  → `http://127.0.0.1:<port>`（缺省，与从前逐字一致）
 *    unix → `unix:<internalSock>`（pool 形态；socket 未开时**当场抛** —— 「下发了一个
 *           连不上的回连地址」比启动失败难查得多，照 W2 拼错模式即抛的纪律）。 */
export function internalAskUrlFor(cfg: Pick<StudioConfig, "port" | "internalSock" | "internalAskMode">): string {
  if (cfg.internalAskMode === "unix") {
    if (!cfg.internalSock) throw new Error("STUDIO_INTERNAL_ASK_MODE=unix but the internal socket is disabled (STUDIO_INTERNAL_SOCK=off)");
    return `unix:${cfg.internalSock}`;
  }
  return `http://127.0.0.1:${cfg.port}`;
}

/** W3：内部 socket 路径 + 回连形态（loadConfig 单点解析；两个值互相校验后一起返回）。
 *  macOS/Linux 的 `sun_path` 上限 ~104 字节：超长路径 tcp 缺省下**只告警并关闭**（附加
 *  通道，不许拖垮 TCP 主面），unix 形态下**抛**（那是唯一回连路，起来了也全线失联）。 */
/** unix socket 路径上限（shared 一份：Studio 自己的 internal.sock、本机接入端的回调端点、接入端自己起端点都按它判）。 */
export { SOCKET_PATH_MAX };

function resolveInternalSock(dataDir: string): { internalSock: string | null; internalAskMode: "tcp" | "unix" } {
  const raw = process.env["STUDIO_INTERNAL_SOCK"]?.trim();
  let internalSock = raw === "off" || raw === "0" ? null : raw ? resolve(raw) : resolve(dataDir, CB_SOCKET_NAME);
  const modeRaw = process.env["STUDIO_INTERNAL_ASK_MODE"]?.trim() || "tcp";
  if (modeRaw !== "tcp" && modeRaw !== "unix") {
    // W2 同款纪律：拼错的模式值当场抛，不静默回落——「以为走了 socket、实际在发 loopback」难查。
    throw new Error(`unknown STUDIO_INTERNAL_ASK_MODE "${modeRaw}" (expected "tcp" or "unix")`);
  }
  if (internalSock && internalSock.length > SOCKET_PATH_MAX) {
    if (modeRaw === "unix") throw new Error(`internal socket path exceeds sun_path limit (${internalSock.length} chars): ${internalSock}`);
    log.warn("internal socket path exceeds sun_path limit; unix channel disabled", { path: internalSock });
    internalSock = null;
  }
  if (modeRaw === "unix" && !internalSock) throw new Error("STUDIO_INTERNAL_ASK_MODE=unix requires the internal socket (do not set STUDIO_INTERNAL_SOCK=off)");
  return { internalSock, internalAskMode: modeRaw };
}

/** T203 · 指定管理员邮箱集合的装配：env 层（新旧两个键取并集）**优先于** secrets 层；
 *  每个成员 trim + 小写，去重，空串丢弃。两层都空 ⇒ 空数组（老形态）。
 *  review#1 [major] · 选层看**键在不在**，不看解析出几个成员：单值时代
 *  `env ?? secrets` 里显式置空的 `STUDIO_OWNER_EMAIL=""` 会**压住** secrets（结果无指定管理员）——
 *  按解析长度选层会让空 env 悄悄放行 secrets 里陈旧身份的 owner/admin 提权。语义必须逐字保持。 */
function parseEmailList(v: unknown): string[] {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,;\s]+/) : [];
  return items.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
}
function resolveOwnerEmails(secrets: { ownerEmail?: string; ownerEmails?: string[] | string }): string[] {
  const envPresent = process.env["STUDIO_OWNER_EMAILS"] !== undefined || process.env["STUDIO_OWNER_EMAIL"] !== undefined;
  const env = [...parseEmailList(process.env["STUDIO_OWNER_EMAILS"]), ...parseEmailList(process.env["STUDIO_OWNER_EMAIL"])];
  const sec = [...parseEmailList(secrets.ownerEmails), ...parseEmailList(secrets.ownerEmail)];
  return [...new Set(envPresent ? env : sec)];
}

/** 2026-09-11 · `data/memory-service.url`：记忆服务在云上专用机时的地址（一行 http(s) URL）。缺席 / 空 / 不像 URL ⇒ null（回落回环）。 */
export function readMemoryUrlFile(path: string): string | null {
  try {
    const raw = readFileSync(path, "utf-8").trim().split(/\r?\n/)[0]?.trim() ?? "";
    return /^https?:\/\/\S+$/.test(raw) ? raw.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

/** 2026-09-11 · 记忆服务地址的**唯一**解析口径（AUDIT fc8e2da8 #2：config 与 Restart services 从前各判各的——config 解析 URL 内容，
 *  restarter 只看文件在不在，env-only 远程 / 空文件 / 回环文件三种合法形态会走错分支）。
 *  取值序：env `STUDIO_MEMORY_URL` → `<repoRoot>/data/memory-service.url`（形状校验）→ 回环缺省；`remote` = 主机不是回环 ⇒ 本机没有要重启的记忆进程。 */
export interface MemoryTarget {
  url: string;
  source: "env" | "file" | "loopback";
  remote: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

export function isLoopbackUrl(url: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return true; // 解析不了的当回环：宁可多走一次本机协调重启，也不能把该重启的本机进程漏掉
  }
}

export function resolveMemoryTarget(repoRoot: string, env: NodeJS.ProcessEnv = process.env): MemoryTarget {
  const fromEnv = env["STUDIO_MEMORY_URL"]?.trim();
  if (fromEnv) return { url: fromEnv.replace(/\/+$/, ""), source: "env", remote: !isLoopbackUrl(fromEnv) };
  const fromFile = readMemoryUrlFile(resolve(repoRoot, "data", "memory-service.url"));
  if (fromFile) return { url: fromFile, source: "file", remote: !isLoopbackUrl(fromFile) };
  return { url: "http://127.0.0.1:9101", source: "loopback", remote: false };
}

/**
 * 3-6 · 拆分形态（`STUDIO_AGENT_MACHINE` 不是 `local`）下**不许**在控制机上设的根变量：租户树在工作机上，Studio 交给 CLI / fs 缝的一切路径都按接入端
 * hello 报的根拼（PROTOCOL §3 `host.roots`），这里的 projectsRoot 等只是路由用的名字。在控制机上设它们 = 一个隐藏的形态开关（看起来像同机形态、
 * 碰得到本地盘、备份层以为有数据卷）—— 拒启，文案指向 CONTROL-MACHINE.md。判据只此一处；`smoke:control-machine` 守。
 */
export const MACHINE_LOCAL_ROOT_ENV = ["GENKIAI_TENANT_ROOT", "STUDIO_PROJECTS_ROOT", "STUDIO_STAFF_ROOT", "STUDIO_SHARED_ROOT", "STUDIO_LIBRARY_ROOT", "STUDIO_SKILLS_ROOT"] as const;
export function refuseMachineLocalRoots(env: NodeJS.ProcessEnv, machine: MachineId = workMachineFromEnv(env)): void {
  if (!isRemoteMachine(machine)) return;
  const set = MACHINE_LOCAL_ROOT_ENV.filter((k) => (env[k] ?? "").trim());
  if (set.length === 0) return;
  throw new Error(`split form (STUDIO_AGENT_MACHINE=${machine}): ${set.join(", ")} must not be set on the control machine — tenant roots come from the work machine's hello (host.roots), not from studio.env; see client/scripts/host/CONTROL-MACHINE.md`);
}

/**
 * 4-1 · Studio 的 HTTP 面绑在哪（`STUDIO_HOST`）：同机形态缺省 0.0.0.0；拆分形态缺省 127.0.0.1 且**只许回环**（E9：控制机内部端口只绑回环 ——
 * 工作机上租户有 root、能扫 VPC；控制机对外只有接入端入口 `STUDIO_AGENT_LISTEN`，浏览器经 relay 隧道打回环）。「绑定地址是回环」的判据只此一处
 * （dev 登录的 loopbackBind 也用它；上面 isLoopbackUrl 的 LOOPBACK_HOSTS 是另一个问题 —— 「这个 URL 打的是本机吗」，0.0.0.0 算）；`smoke:control-slot` 守。
 */
export const LOOPBACK_BIND_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);
export function studioHostFromEnv(env: NodeJS.ProcessEnv, machine: MachineId = workMachineFromEnv(env)): string {
  const split = isRemoteMachine(machine);
  const host = (env["STUDIO_HOST"] ?? "").trim() || (split ? "127.0.0.1" : "0.0.0.0");
  if (split && !LOOPBACK_BIND_HOSTS.has(host)) {
    throw new Error(`split form (STUDIO_AGENT_MACHINE=${machine}): STUDIO_HOST=${host} must be loopback (127.0.0.1 / ::1 / localhost) — a control-machine slot's HTTP face is reached only through the relay tunnel; the work machine reaches only STUDIO_AGENT_LISTEN; see client/scripts/host/CONTROL-MACHINE.md`);
  }
  return host;
}

export function loadConfig(): StudioConfig {
  // 5-2 · 工作机这个事实只在这里读一次：两道拆分形态守卫、根的推导、cfg.workMachine（→ 接入端面）都吃这一份
  const workMachine = workMachineFromEnv(process.env);
  refuseMachineLocalRoots(process.env, workMachine);
  const serverRoot = findServerRoot();
  // 隔离真进程冒烟专用：项目创建/引擎 cwd 必须留在临时根，绝不能碰生产 projects/。
  // 只在 NODE_ENV=test 生效；生产即使误带 STUDIO_TEST_REPO_ROOT 也会忽略。
  const testRepoRoot = process.env["NODE_ENV"] === "test" ? process.env["STUDIO_TEST_REPO_ROOT"]?.trim() : undefined;
  const repoRoot = testRepoRoot ? resolve(testRepoRoot) : resolve(serverRoot, "../..");
  const dataDir = studioDataDir();
  mkdirSync(dataDir, { recursive: true });
  // 拆分 1-6：uploads 根是席位读的租户树 —— 不在这里（同步 node:fs）建，改由启动的 async 段经 unitFsFor 建 / 定模式
  //（attachments.ts `ensureUploadsRoot`，studio.ts 启动时在重复实例闸之后、一切读 uploads 根的东西之前调）
  const uploadsDir = resolve(dataDir, "uploads");

  const secrets = loadSecrets(dataDir);
  const mainConfig = loadMainConfig(repoRoot);
  const googleClientId = process.env["GOOGLE_CLIENT_ID"] ?? secrets.googleClientId ?? "";
  const googleClientSecret = process.env["GOOGLE_CLIENT_SECRET"] ?? secrets.googleClientSecret ?? "";
  const google = googleClientId && googleClientSecret ? { clientId: googleClientId, clientSecret: googleClientSecret } : null;

  // dev 登录：显式 env 优先；未配置时仅在「无 Google 且只绑回环」才自动开。
  // 生产（0.0.0.0）丢失 secrets 时 fail-closed，不再退化成公开 dev 登录。
  const host = studioHostFromEnv(process.env, workMachine);
  const loopbackBind = LOOPBACK_BIND_HOSTS.has(host);
  // 2026-09-30 · 文件压过 env：pm2 的 env 在 `pm2 start` 时烤死，Restart services 拿不到 ecosystem 的新值（见 public-url.ts）
  const publicUrlFile = readPublicUrlFile(resolve(dataDir, PUBLIC_URL_FILE));
  if (publicUrlFile === "invalid") log.warn(`ignoring malformed ${PUBLIC_URL_FILE}; falling back to STUDIO_PUBLIC_URL`);
  const publicUrlFromFile = publicUrlFile && publicUrlFile !== "invalid" ? publicUrlFile : null;
  const publicUrl = publicUrlFromFile?.url ?? process.env["STUDIO_PUBLIC_URL"] ?? null;
  // 公网部署（有 publicUrl 或非回环绑定）额外要 STUDIO_ALLOW_PUBLIC_DEV_LOGIN=1 才允许 dev login，
  // 防生产误设 STUDIO_DEV_LOGIN=1 就把公网 token 白送（tunnel 走 loopback，无法靠 remoteAddress 区分）。
  // T109 面C：**relay 接入也是公网部署** —— relay 形态下主机常回环绑定（流量经出向隧道
  // 回环打入），loopbackBind 判不出对外可达性；不计入 relay 就是那句注释里的 tunnel fail-open。
  // 三元组 all-or-none：env 逐项覆盖 secrets.relay（hostKey 是密钥材料，默认落 gitignored
  // 的 studio.secrets.json，不进入库的 pm2 ecosystem）。**这里算出来的这一份是唯一真相**
  // —— 下面 cfg.relay 与 publicDeploy 都用它；两处各读一次 env 就会在 secrets 形态下漂开
  // （relay 接上了却不算公网部署 = dev login fail-open）。
  const relayUrl = process.env["STUDIO_RELAY_URL"] ?? secrets.relay?.url ?? "";
  const relayTenant = process.env["STUDIO_RELAY_TENANT"] ?? secrets.relay?.tenant ?? "";
  const relayKey = process.env["STUDIO_RELAY_KEY"] ?? secrets.relay?.hostKey ?? "";
  const relay = relayUrl && relayTenant && relayKey ? { url: relayUrl, tenant: relayTenant, hostKey: relayKey } : null;
  const relayConfigured = !!relay;
  const publicDeploy = !loopbackBind || !!publicUrl || relayConfigured;
  // T237 · 主站回环记忆通道：缺省 127.0.0.1:9101 + <repoRoot>/data/memory-service.secret（记忆服务 cwd=仓库根）。
  // **只有生产形态的实例缺省开**（dataDir 是缺省的 <serverRoot>/data，即 pm2 起的那台）；任何 STUDIO_DATA_DIR 指到别处的实例
  // （全部冒烟 / 隔离实例）缺省关 —— 否则每支起 Studio 的冒烟都会把假席位的 L0 写进**生产**记忆服务。要开就显式给 STUDIO_MEMORY_URL。
  const memoryEnv = process.env["STUDIO_MEMORY"]?.trim();
  const memoryUrlEnv = process.env["STUDIO_MEMORY_URL"]?.trim();
  const productionDataDir = dataDir === resolve(serverRoot, "data");
  const memory =
    memoryEnv === "off" || memoryEnv === "0" || (!memoryUrlEnv && !productionDataDir)
      ? null
      : {
          // 2026-09-11 · 记忆服务搬到云上专用机（Ethan 拍板）：URL 从 `data/memory-service.url` 读（一行，如 https://memory.rsi.am），
          // env 仍可覆盖；文件缺席才回落本机回环。为什么是文件不是 ecosystem env：pm2 只在 `pm2 start` 时读一次 env，
          // Restart services 走的是 SIGINT 自重启，改 env 拿不到新值；文件每次开机都读，Restart services 一次生效。
          url: resolveMemoryTarget(repoRoot).url,
          secretFile: process.env["STUDIO_MEMORY_SECRET_FILE"]?.trim() || resolve(repoRoot, "data", "memory-service.secret"),
          // 2026-10-30 自节点 · 显式给了 STUDIO_MEMORY_URL ⇒ 即使有 relay 隧道也走本地记忆容器（studio.ts platformChannel）
          explicit: !!memoryUrlEnv,
        };
  const allowPublicDev = process.env["STUDIO_ALLOW_PUBLIC_DEV_LOGIN"] === "1";
  const devLoginEnv = process.env["STUDIO_DEV_LOGIN"];
  const wantDevLogin = devLoginEnv === "1" ? true : devLoginEnv === "0" ? false : !google && loopbackBind;
  const devLogin = wantDevLogin && (!publicDeploy || allowPublicDev);
  if (wantDevLogin && !devLogin) {
    log.warn("dev login requested but blocked on a public deployment; set STUDIO_ALLOW_PUBLIC_DEV_LOGIN=1 to override");
  }
  // 2026-10-30 自节点（research/self-node-docker-plan-2026-10-30.md §2.2）· 本地账号密码：显式 env 优先；缺省 = 三条登录路都没有
  //（没 Google、没 relay 门户断言、dev 登录关着）—— 从前这个形态「没有任何登录方式」（容器绑 0.0.0.0 又不配 Google 时 dev 登录 fail-closed）。
  const passwordAuthEnv = process.env["STUDIO_PASSWORD_AUTH"];
  const passwordAuth = passwordAuthEnv === "1" ? true : passwordAuthEnv === "0" ? false : !google && !relayConfigured && !devLogin;
  // 形态只由运行时 env 决定（总原则）：自节点 = passwordAuth 开着；名字缺省主机名
  const node: StudioConfig["node"] = passwordAuth ? { name: (process.env["STUDIO_NODE_NAME"] ?? "").trim() || hostname(), imageRef: (process.env["STUDIO_IMAGE_REF"] ?? "").trim() || null } : null;
  const pushRelayRaw = (process.env["STUDIO_PUSH_RELAY_URL"] ?? "").trim();
  let pushRelay: StudioConfig["pushRelay"] = null;
  if (pushRelayRaw) {
    try {
      const u = new URL(pushRelayRaw);
      if (u.protocol === "https:" || u.protocol === "http:") pushRelay = { url: u.origin };
      else log.warn("STUDIO_PUSH_RELAY_URL ignored: not an http(s) origin");
    } catch {
      log.warn("STUDIO_PUSH_RELAY_URL ignored: not a URL");
    }
  }
  const portalUrl = resolvePortalUrl(secrets, relay, publicUrl, node);
  const assistDirRaw = (process.env["STUDIO_ASSIST_DIR"] ?? "").trim();
  const assistDir = assistDirRaw ? resolve(assistDirRaw) : null;
  const assistDownloadBase = resolveAssistDownloadBase(assistDir, publicUrl, portalUrl);
  const updaterUrl = (process.env["STUDIO_UPDATER_URL"] ?? "").trim();
  const updaterToken = (process.env["STUDIO_UPDATER_TOKEN"] ?? "").trim();
  const updater = updaterUrl && updaterToken ? { url: updaterUrl, token: updaterToken } : null;
  if (updaterUrl && !updaterToken) log.warn("STUDIO_UPDATER_URL set without STUDIO_UPDATER_TOKEN; the update button stays off");
  const nodeSnapshots = (process.env["GENKIAI_SNAPSHOTS_DIR"] ?? "").trim();
  const nodeBackupDir = (process.env["GENKIAI_BACKUP_DIR"] ?? "").trim();
  const nodeBackup = node && nodeSnapshots && nodeBackupDir ? { snapshotsDir: resolve(nodeSnapshots), backupDir: resolve(nodeBackupDir) } : null;
  const trustedProxies = parseTrustedProxies(process.env["STUDIO_TRUSTED_PROXIES"]);

  // APNs 推送凭据（env 覆盖 secrets）。.p8 可内联 apns.key 或给 apns.keyPath（相对 dataDir）。
  const apnsSecrets = secrets.apns ?? {};
  const apnsKeyId = process.env["APNS_KEY_ID"] ?? apnsSecrets.keyId ?? "";
  const apnsTeamId = process.env["APNS_TEAM_ID"] ?? apnsSecrets.teamId ?? "";
  const apnsBundleId = process.env["APNS_BUNDLE_ID"] ?? apnsSecrets.bundleId ?? "sb.ok.ai";
  const apnsKeyPath = process.env["APNS_KEY_PATH"] ?? apnsSecrets.keyPath;
  let apnsKey = process.env["APNS_KEY"] ?? apnsSecrets.key ?? "";
  if (!apnsKey && apnsKeyPath) {
    try {
      apnsKey = readFileSync(resolve(dataDir, apnsKeyPath), "utf-8");
    } catch (err) {
      log.warn("failed to read APNs key file; push disabled", { path: apnsKeyPath, err: String(err) });
    }
  }
  const apnsProduction = process.env["APNS_PRODUCTION"] ? process.env["APNS_PRODUCTION"] !== "0" : (apnsSecrets.production ?? true);
  const apns = apnsKey && apnsKeyId && apnsTeamId ? { key: apnsKey, keyId: apnsKeyId, teamId: apnsTeamId, bundleId: apnsBundleId, production: apnsProduction } : null;

  // 远程 Xcode 主机（STUDIO_XCODE_HOST 非空即启用）：模拟器 + serve-sim + xcodebuild
  // 全部经 ssh 在远端执行，helper 端点绑 tailnet 地址供本机代理/CLI 直连。
  const xcodeHostEnv = process.env["STUDIO_XCODE_HOST"]?.trim() ?? "";
  const xcodeRemote: XcodeRemoteConfig | null = xcodeHostEnv
    ? {
        target: xcodeHostEnv,
        addr: process.env["STUDIO_XCODE_ADDR"]?.trim() || (xcodeHostEnv.includes("@") ? xcodeHostEnv.slice(xcodeHostEnv.indexOf("@") + 1) : xcodeHostEnv),
        root: process.env["STUDIO_XCODE_ROOT"]?.trim() || "CODE/GenkiAI",
        sshCmd: process.env["STUDIO_XCODE_SSH"]?.trim() || "ssh",
      }
    : null;

  // 远程 MATLAB MCP server。**默认来源是主仓 config.json 的 `matlab` 块**（与 daemon 同一份，
  // 改一处两边生效）；`STUDIO_MATLAB_*` 保留为逐项覆盖，只给本机调试/冒烟用。
  // 三项缺一不可 —— 少了 bin 或 root 就拼不出可用的远端命令，与其注入一条注定握手失败的
  // server，不如整条不写（没装 MATLAB 不该让 CLI 会话起不来）。
  const matlabFile = mainConfig.matlab ?? {};
  const matlabField = (envName: string, fromFile: string | undefined): string =>
    process.env[envName]?.trim() || fromFile?.trim() || "";
  const matlabTarget = matlabField("STUDIO_MATLAB_HOST", matlabFile.target);
  const matlabBin = matlabField("STUDIO_MATLAB_BIN", matlabFile.bin);
  const matlabRoot = matlabField("STUDIO_MATLAB_ROOT", matlabFile.matlab_root);
  const matlabRemote: MatlabRemoteConfig | null =
    matlabTarget && matlabBin && matlabRoot
      ? {
          target: matlabTarget,
          sshCmd: matlabField("STUDIO_MATLAB_SSH", matlabFile.ssh_cmd) || "ssh",
          bin: matlabBin,
          root: matlabRoot,
          sessionMode: matlabField("STUDIO_MATLAB_SESSION_MODE", matlabFile.session_mode) || "auto",
          displayMode: matlabField("STUDIO_MATLAB_DISPLAY_MODE", matlabFile.display_mode) || "nodesktop",
        }
      : null;

  // 根注入缝：租户主机上代码在本地盘的发布树、工作树 / 席位 / skills 在该 Space 的数据卷上（relay 渲染的 layout.env
  // 钉 STUDIO_PROJECTS_ROOT 等），三根必须能脱离 repoRoot 独立指向；未设 env 时仍从 repoRoot 推导。
  // 3-6 · 拆分形态（工作机不是 `local`）：租户树在工作机上，这里的根只是**路由用的名字**（units/fs.ts 按它叫出根名交给接入端，接入端按自己
  // hello 报的根落盘），统一落在 `<dataDir>/work-machine/` 之下、不与发布树重名 —— `<repoRoot>/skills` 同时是播种源与平台自己读的目录
  //（platformSkillsDir），同名会让播种把源与落点当成同一目录跳过、platformFs 把它当租户树拒；日志 / 提示词里也一眼看得出那是名字不是控制机的盘。
  // 同机形态（母舰 / 旧形态 Space：根真在这台机器上）照旧从 repoRoot 推。机器本地根变量在拆分形态下已被 refuseMachineLocalRoots 拒掉。
  const workMachineRoot = isRemoteMachine(workMachine) ? resolve(dataDir, "work-machine") : null;
  const projectsRoot = envRootOverride("STUDIO_PROJECTS_ROOT") ?? resolve(workMachineRoot ?? repoRoot, "projects");
  const cfg: StudioConfig = {
    port: Number(process.env["STUDIO_PORT"] ?? 9800),
    host,
    repoRoot,
    projectsRoot,
    // 2026-09-12（Ethan「把冒烟留下的垃圾都清理了」）· 席位根缺省**随 dataDir 走**：生产母舰（缺省 data dir）仍是 `<repoRoot>/staff`；
    // STUDIO_DATA_DIR 指到别处**且没钉 STUDIO_STAFF_ROOT** 的实例落 `<dataDir>/staff`——`manager.ensureAide` 给每个连上来的用户
    // `mkdirSync(<staffRoot>/<id>)`，98 支设了临时 data dir 的冒烟从前每跑一次就在真仓 `staff/` 下留一个空目录（今天清掉 1576 个）。
    // 与 smoke-projects-root（2026-09-11）同一口径：冒烟的一切落在自己的临时 dataDir 下，收尾 rmSync 一并带走。
    // AUDIT 5e8c7ab6 #2 · 这条缺省不只冒烟会走到：team 主机开通脚本（provision-team-host.sh）也无条件写 STUDIO_DATA_DIR ——
    // 所以两条开通路径都**显式钉根**（relay 租户经 layout.env、LAN-only 经脚本自己的 `STUDIO_STAFF_ROOT=$DATA_DIR/staff`），
    // 这里的缺省只服务没人钉根的实例；release 形态主机的 `<current>/staff` 每次自更新就换树，席位目录落 data/ 才活得过升级。
    staffRoot: envRootOverride("STUDIO_STAFF_ROOT") ?? (workMachineRoot ? resolve(workMachineRoot, "staff") : productionDataDir ? resolve(repoRoot, "staff") : resolve(dataDir, "staff")),
    // T166 · 库与 projects 同级：默认从**已解析的** projectsRoot 推导 —— env 覆盖了
    // projectsRoot（租户数据卷）时，库自动跟到同一块卷上
    libraryRoot: envRootOverride("STUDIO_LIBRARY_ROOT") ?? resolve(dirname(projectsRoot), "library"),
    // 2026-09-17 · 共享域根与库同一推导口径：从已解析的 projectsRoot 起算 ⇒ 租户数据卷上自动同卷；
    // genkiai-backup/restore.sh 用**完全同一条**两步规则再推一次（STUDIO_SHARED_ROOT 显式 > dirname(projects)/shared）。
    sharedRoot: envRootOverride("STUDIO_SHARED_ROOT") ?? resolve(dirname(projectsRoot), "shared"),
    relay,
    memory,
    // 缺省判据 = `!relayConfigured`（上面算出的唯一真相，env 与 secrets.relay 两个来源
    // 都在内）。audit#1 [0]：这里曾只看 env 三元组 —— secrets-only relay 配置下租户会
    // 重获 internal tools（/api/internal-tools 门对 space owner 敞开），publicDeploy 已改
    // 问 relayConfigured 而这里还问旧的那层，又一例「判据少问一层」。
    // 2026-10-30 自节点 · 自节点缺省也关（§5：`!relay` 会把内部工具面在用户自己的机器上误开）
    internalTools:
      process.env["STUDIO_INTERNAL_TOOLS"] === "1"
        ? true
        : process.env["STUDIO_INTERNAL_TOOLS"] === "0"
          ? false
          : !relayConfigured && !node,
    skillsRoot: envRootOverride("STUDIO_SKILLS_ROOT") ?? resolve(workMachineRoot ?? repoRoot, "skills"),
    serverRoot,
    dataDir,
    uploadsDir,
    ...resolveInternalSock(dataDir),
    webDistDir: resolve(serverRoot, "../web/dist"),
    timezone: hostTimeZone(),
    engine: process.env["STUDIO_ENGINE"] === "mock" ? "mock" : "claude",
    claudeMinVersion:
      process.env["STUDIO_CLAUDE_MIN_VERSION"]?.trim() || mainConfig.claude_cli?.min_version?.trim() || DEFAULT_CLI_MIN_VERSION,
    // 与根仓 src/shared/models.ts 的 CLAUDE_CLI_MODEL 保持一致。
    // 旧部署的 env 可能还钉在已下架档位（sonnet/haiku）——不在白名单就归一回默认
    // env 默认按角色收：STUDIO_MODEL / STUDIO_PLAN_MODEL / STUDIO_CHAT_MODEL 收出厂目录的任何一家（Claude / Codex / Gemini；
    // Gemini 没有 effort 档，那个角色的生效 effort 是空串）；STUDIO_REVIEW_MODEL 只收 Claude / Codex。Assistant 没有 env 这一格。
    model: normalizeModel(process.env["STUDIO_MODEL"], DEV_MODEL_WHITELIST, DEFAULT_DEV_MODEL, "STUDIO_MODEL"),
    // Dev 缺省 high（Ethan 2026-10-26：新建项目 Dev = Opus 5.5 high、Design = Opus 5.5 xhigh；2026-07-25 由 max 调到 xhigh，10-26 再调到 high；max 留给显式覆写）
    effort: resolveClaudeEffort(process.env["STUDIO_EFFORT"], "high"),
    reviewModel: normalizeModel(process.env["STUDIO_REVIEW_MODEL"], REVIEW_MODEL_WHITELIST, DEFAULT_REVIEW_MODEL, "STUDIO_REVIEW_MODEL"),
    // 缺省 high；宿主与项目席的 GENKIAI_REVIEW_EFFORT 下发解析后的生效值。
    reviewEffort: process.env["STUDIO_REVIEW_EFFORT"] ?? "high",
    // 休眠（2026-10-13 Chat 并入 Dev）：对话席与 cron 席读 model / effort；chatModel / chatEffort 只为旧客户端与模型目录钉住默认值而保留
    // STUDIO_CHAT_* 为现名；STUDIO_COLLAB_* / STUDIO_EXTRACTOR_* 是旧部署的历史别名，保读不保写
    chatModel: normalizeModel(
      process.env["STUDIO_CHAT_MODEL"] ?? process.env["STUDIO_COLLAB_MODEL"] ?? process.env["STUDIO_EXTRACTOR_MODEL"],
      CHAT_MODEL_WHITELIST,
      DEFAULT_CHAT_MODEL,
      "STUDIO_CHAT_MODEL",
    ),
    // 2026-09-09 Ethan：全仓 Claude 侧 effort 统一到 xhigh（Dev / 规划 / 席位早就是 xhigh，
    // 只有 Chat 席与 cron 席跟着这一格停在 high）。codex 那档（reviewEffort）不在此列。
    chatEffort: resolveClaudeEffort(process.env["STUDIO_CHAT_EFFORT"] ?? process.env["STUDIO_COLLAB_EFFORT"], "xhigh"),
    planModel: normalizeModel(process.env["STUDIO_PLAN_MODEL"], DESIGN_MODEL_WHITELIST, DEFAULT_DESIGN_MODEL, "STUDIO_PLAN_MODEL"),
    planEffort: resolveClaudeEffort(process.env["STUDIO_PLAN_EFFORT"], "xhigh"), // Design 缺省 xhigh（Ethan 2026-10-26 维持）
    devLogin,
    ownerEmails: resolveOwnerEmails(secrets),
    google,
    publicUrl,
    allowedOrigins: (process.env["STUDIO_ALLOWED_ORIGINS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    apns,
    xcodeRemote,
    matlabRemote,
    cloak: resolveCloakUpstream(mainConfig.cloak),
    iosSigning: resolveIosSigning(mainConfig.signing),
    openaiKey: process.env["STUDIO_OPENAI_KEY"]?.trim() || mainConfig.ai?.openai?.api_key?.trim() || null,
    volcKey: process.env["STUDIO_VOLC_KEY"]?.trim() || mainConfig.ai?.volcengine?.asr_api_key?.trim() || null,
    volcVoiceSlots: voiceSlotsFrom(process.env["STUDIO_VOLC_VOICE_SLOTS"], mainConfig.ai?.volcengine?.voice_slots),
    translateGatewayKey:
      process.env["STUDIO_TRANSLATE_GATEWAY_KEY"]?.trim() || mainConfig.ai?.vercel_gateway?.api_key?.trim() || null,
    jev: resolveJevConfig(mainConfig.ai?.typesafe),
    hostLayout: resolveHostLayout(),
    workMachine,
    tenantRoot: envRootOverride("GENKIAI_TENANT_ROOT") ?? workMachineRoot,
    relayAdmin: resolveRelayAdmin(secrets),
    opsToken: resolveOpsToken(secrets),
    opsAccess: resolveOpsAccess(secrets),
    portalUrl,
    notifyUrl: resolveNotifyUrl(relay, resolveRelayAdmin(secrets), portalUrl, node ? publicUrl : null),
    passwordAuth,
    node,
    pushRelay,
    assistDir,
    assistDownloadBase,
    updater,
    nodeBackup,
    trustedProxies,
  };
  // 4-5 · 拆分形态的控制机槽位也是生产：数据目录里只有 Studio 自己的东西（租户树在工作机上），整目录 0700；同机形态的 0751 是给
  // 席位穿到 uploads / staff 用的（下方注释）。母舰 / 开发态（两者都不是）不动。
  const slot = isRemoteMachine(workMachine);
  if (cfg.hostLayout || slot) hardenDataDir(dataDir, slot ? 0o700 : 0o751);
  // 控制机槽位（拆分形态）不走自愈：那里没有席位 uid 要防，发布树归 root、由 release-switch.sh 建成**全员可读**（build-release.sh
  // GENKIAI_RELEASE_READABLE=all）—— 在这里再收 o-rwx 会让别的槽位用户读不到 dist、逐个崩掉；槽位本来也不该带 GENKIAI_RELEASES_DIR（slot-create 拒）
  if (cfg.hostLayout && !slot) healReleaseModes(repoRoot);
  return cfg;
}

/**
 * 租户机 release 树的模式自愈（与 `client/scripts/host/build-release.sh` 收尾同一口径：整树 a+rX，
 * 再把 server/web dist 收回 o-rwx）。**只在同机形态**（租户机）跑：控制机槽位的发布树是全员可读的（上面 loadConfig 处的说明）。
 *
 * 为什么启动期还要做一遍：2026-09-29（RealTenant）之前自更新用的是**当前运行 release 自带的** build-release.sh 去构建新版本
 * （host-update-wiring.ts 从前认为「脚本接口稳定所以从旧那份跑」），于是构建脚本本身的修复天然晚一代生效 —— 现已改为用
 * 新产物自带的脚本构建，但存量主机第一次更新到新代码时仍是旧更新器在跑，这层自愈仍要留着兜那一代 ——
 * 2026-09-03 olaf369：修好脚本的 db41933b 由 cbf9b194 的旧脚本在 daemon umask 077 下构建，node_modules
 * 整树 700、tar 解出的 shared/package.json 600，ubuntu 起的 ask-user MCP server 解析不到依赖，Space 对话
 * 「genkiai-ask-user not connected」再次复现。新版本一旦跑起来就把自己所在的树修好，不必等下一代。
 * 母舰/开发态（无 hostLayout）不走这里；失败只记日志（不能因为 chmod 让 Studio 起不来）。
 */
function healReleaseModes(repoRoot: string): void {
  const closed = [resolve(repoRoot, "client/server/dist"), resolve(repoRoot, "client/web/dist")].filter((p) => existsSync(p));
  try {
    execFileSync("chmod", ["-R", "a+rX", repoRoot], { stdio: "ignore" });
    if (closed.length > 0) execFileSync("chmod", ["-R", "o-rwx", ...closed], { stdio: "ignore" });
  } catch (err) {
    log.warn("release tree mode heal incomplete", { repoRoot, err: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * 2026-09-24 洞 4 · 平台保险库：数据卷内的 `<租户根>/.platform`（genkiai-svc 0700）bind 挂在 `<base>/vault`（base 缺省
 * /var/lib/genkiai-platform，root:genkiai-svc 0710 —— 席位连目录都进不去）。挂载与启用标记
 * `<base>/vault.enabled` 都由 root 侧 genkiai-host-migrate 落，平台进程只读这个判据（内容只是给人看的来源说明，不解析）。
 * 与 genkiai-backup.sh / genkiai-restore.sh 的 `vault_root` 同一条规则（`GENKIAI_VAULT_BASE` 只给本机冒烟换根）。
 * 标记在 ⇒ 保险库就是**唯一**落点：挂载掉了也不退回卷内 platform/（那等于把快照又放回席位手边）—— 备份脚本见不到挂载内的
 * `.genkiai-platform-vault` 就拒绝写。
 */
export const PLATFORM_VAULT_BASE_DEFAULT = "/var/lib/genkiai-platform";
export function platformVaultRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = env["GENKIAI_VAULT_BASE"]?.trim() || PLATFORM_VAULT_BASE_DEFAULT;
  return existsSync(resolve(base, "vault.enabled")) ? resolve(base, "vault") : null;
}

/** T157 · 租户机布局：`GENKIAI_RELEASES_DIR` 在就是 release 形态（其余键缺省按 localRoot 推）。 */
function resolveHostLayout(): HostLayoutConfig | null {
  const releasesDir = process.env["GENKIAI_RELEASES_DIR"]?.trim();
  if (!releasesDir) return null;
  const localRoot = process.env["GENKIAI_LOCAL_ROOT"]?.trim() || resolve(releasesDir, "..");
  const tenantRoot = process.env["GENKIAI_TENANT_ROOT"]?.trim() || "";
  const legacySnapshots = process.env["GENKIAI_SNAPSHOTS_DIR"]?.trim() || (tenantRoot ? resolve(tenantRoot, "platform/snapshots") : "");
  const legacyBackup = process.env["GENKIAI_BACKUP_DIR"]?.trim() || (tenantRoot ? resolve(tenantRoot, "platform/backup") : "");
  // 保险库在 ⇒ 它压过一切（含 studio.env 里开通时写死的 GENKIAI_SNAPSHOTS_DIR —— 那一行指的正是卷内 platform/ 的老落点）
  const vault = platformVaultRoot();
  const snapshotsDir = vault ? resolve(vault, "snapshots") : legacySnapshots;
  const backupDir = vault ? resolve(vault, "backup") : legacyBackup;
  if (!snapshotsDir) throw new Error("GENKIAI_RELEASES_DIR set but no GENKIAI_SNAPSHOTS_DIR / GENKIAI_TENANT_ROOT — backup layer has nowhere to write");
  return {
    localRoot,
    tenantRoot: tenantRoot ? resolve(tenantRoot) : null,
    releasesDir: resolve(releasesDir),
    currentDir: process.env["GENKIAI_CURRENT_DIR"]?.trim() || resolve(localRoot, "current"),
    snapshotsDir: resolve(snapshotsDir),
    backupDir: resolve(backupDir),
    platformVault: vault,
    sourceArtifact: process.env["GENKIAI_SOURCE_ARTIFACT"]?.trim() || null,
    volumeId: process.env["GENKIAI_VOLUME_ID"]?.trim() || null,
    awsBin: process.env["GENKIAI_AWS_BIN"]?.trim() || "aws",
    envFile: process.env["GENKIAI_STUDIO_ENV"]?.trim() || resolve(localRoot, "studio.env"),
  };
}

function resolveOpsToken(secrets: SecretsFile): string | null {
  const v = (process.env["STUDIO_OPS_TOKEN"] ?? secrets.opsToken ?? "").trim();
  if (!v) return null;
  if (v.length < 32) {
    log.warn("opsToken shorter than 32 chars; ignoring (ops API stays closed)");
    return null;
  }
  return v;
}

function resolveOpsAccess(secrets: SecretsFile): OpsAccessConfig | "invalid" | null {
  // 空的 env 不算写了：`STUDIO_OPS_ACCESS_AUD=""` 不能盖掉 secrets 里合格的值
  const envTeam = (process.env["STUDIO_OPS_ACCESS_TEAM_DOMAIN"] ?? "").trim();
  const envAud = (process.env["STUDIO_OPS_ACCESS_AUD"] ?? "").trim();
  // secrets 里有 opsAccess 这个键就算写了：字符串化的对象、null、数组、非字符串字段、空对象都不能当成「没写」；secrets 文件读不出同样不能
  const raw: unknown = secrets.opsAccess;
  const unreadable = secrets[SECRETS_UNREADABLE] === true;
  if (raw === undefined && !envTeam && !envAud && !unreadable) return null; // 没配：只验 bearer，studio.ts 开机 WARN 一行
  const box = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const shapeOk = !unreadable && (raw === undefined || (box !== null && [box["teamDomain"], box["aud"]].every((v) => v === undefined || typeof v === "string")));
  const fromBox = (k: string): string => (typeof box?.[k] === "string" ? (box[k] as string).trim() : "");
  const teamDomain = normalizeTeamDomain(envTeam || fromBox("teamDomain"));
  const aud = envAud || fromBox("aud");
  const audOk = /^[A-Za-z0-9]{16,128}$/.test(aud);
  if (!shapeOk || !teamDomain || !audOk) {
    // 写了却不合格 ⇒ ops 口全拒（ops-api.ts），不悄悄退回只验 bearer
    log.error("opsAccess is invalid: it must be { teamDomain: \"<team>.cloudflareaccess.com\", aud: \"<Access application AUD tag>\" }; the ops API refuses every request until it is fixed", { shapeOk, secretsReadable: !unreadable, teamDomainOk: !!teamDomain, audOk });
    return "invalid";
  }
  return { teamDomain, aud };
}

function resolveRelayAdmin(secrets: SecretsFile): { url: string; key: string } | null {
  const url = (process.env["STUDIO_RELAY_ADMIN_URL"] ?? secrets.relayAdmin?.url ?? "").trim();
  const key = (process.env["STUDIO_RELAY_ADMIN_KEY"] ?? secrets.relayAdmin?.key ?? "").trim();
  if (!url || !key) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("bad protocol");
    return { url: u.origin, key };
  } catch {
    throw new Error(`relayAdmin.url is not a valid http(s) origin: ${JSON.stringify(url)}`);
  }
}

/**
 * Spaces 门户地址：env / secrets 覆盖 → 租户公网地址去掉租户段（relay split.ts `slotEnv` 拼
 * `https://<space>.<基域>` 的逆，与 /api/meta 按入站 Host 推门户同一个 relayBaseOriginFromHost）→ relay 接入地址的
 * http(s) origin（门户就跑在 relay 主机上，ws(s) 归一成 http(s)）→ 产品缺省（与 iOS `EXPO_PUBLIC_PORTAL_URL` 的
 * 缺省保持同一个值 —— 两端不一致就是两个"官方门户"）。公网地址排在接入地址前面：拆分形态的槽位接入地址是控制机
 * 到 relay 的 VPC 内网 `ws://172.31.x.x:8443`，当门户用会让 remote-assist 关掉、推送的 Space 地址指进内网（Ethan 2026-10-13
 * mars / saturn 看不到 Remote Instance）。解析不动的覆盖值不抛：门户入口是便利面不是安全面，坏配置退回缺省并继续起服务。
 */
function resolvePortalUrl(secrets: SecretsFile, relay: { url: string; tenant: string } | null, publicUrl: string | null, node: { name: string } | null = null): string | null {
  const DEFAULT = "https://rsi.am";
  const explicit = (process.env["STUDIO_PORTAL_URL"] ?? secrets.portalUrl ?? "").trim();
  // 2026-10-30 自节点 · `none` = 明确没有门户；自节点没显式给门户地址也没有（缺省 rsi.am 会让 web 出现跳 rsi.am 的 Switch 键，§5）
  if (explicit.toLowerCase() === "none") return null;
  if (node && !explicit) return null;
  let fromPublic = "";
  if (relay && publicUrl) {
    try {
      const u = new URL(publicUrl);
      fromPublic = relayBaseOriginFromHost(u.host, relay.tenant, u.protocol.slice(0, -1)) ?? "";
    } catch {
      /* 落到下一候选 */
    }
  }
  for (const candidate of [explicit, fromPublic, relay?.url ?? ""]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate.replace(/^ws(s?):/, "http$1:"));
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
    } catch {
      /* 落到下一候选 */
    }
  }
  return DEFAULT;
}

/**
 * T157 (6) · 席位形态的 data 目录收权：**敏感文件逐个 600**：studio.db（及 -wal/-shm，SQLite 新建时
 * 沿用主库模式）、secrets、账号注册表、model-config（自建端点的 key）、.p8；voiceprints 目录 750。
 *
 * 平台进程的 umask **不可依赖**（这里曾写着"是 022"）：租户机 provision 脚本为护 studio.env 把
 * umask 收到 077 后直接 `pm2 start`，God daemon 与每次重启的 Studio 都继承 077。
 *
 * 1-8（Studio 拆分）· 从前这里还把席位要读的 `engine-config/`（`--mcp-config`）、`staff-settings/` / `engine-settings/`
 *（`--settings`）与 `model-catalog.json` 的存量模式治愈成 0755 / 0644 —— 那几份文件现在由会话在 spawn 前经接入端写进席位自己的
 * 临时区（engine/seat-files.ts），数据目录里不再有席位要读的配置，那一段随之删除（老主机上残留的旧文件无人再读、不必再放宽）。
 * 剩下的放宽只有 dataDir 本身的 0751：uploads 附件分区（`<dataDir>/uploads`）与旧形态的席位目录（`STUDIO_STAFF_ROOT=$DATA_DIR/staff`）
 * 住在它下面，席位用户要穿得过去（o+x，列不出目录）；拆分形态下这两棵树在工作机上，由接入端的根配置，与这里无关。
 * 幂等、失败只记日志（开发态没有这些文件）。
 */
function hardenDataDir(dataDir: string, dirMode: number): void {
  // 保险库清单（vault.ts）+ 库三件套 + 旧形态留在原地的账号注册表；model-config.json 装着自建端点的 API key（audit @ ee8d3214 R2），
  // gateway.key 装着自有 Vercel key（admin-api.ts GATEWAY_KEY_FILE；与 model-config.json 一样是数据，不进保险库清单，见 vault.ts 文件头）：本体 + 崩在 rename 前可能残留的 .tmp 一起收 0600
  const files600 = ["studio.db", "studio.db-wal", "studio.db-shm", ...VAULT_FILE_NAMES, "claude-account.json", "codex-account.json", "gateway.key", "gateway.key.tmp", "model-config.json", "model-config.json.tmp"];
  const dirs750 = ["voiceprints"];
  // W7（决议 41 ①）· uploads 根的 0711 / 755 不在这里定了：拆分 1-6 起随根的创建一起挪到 attachments.ts `ensureUploadsRoot`
  //（经 unitFsFor、async，失败只记日志 —— 与从前独立 try 同口径，不连累下面 dataDir 那些 0600 的收口）。
  try {
    chmodSync(dataDir, dirMode);
    for (const f of files600) {
      const p = resolve(dataDir, f);
      if (existsSync(p)) chmodSync(p, 0o600);
    }
    for (const d of dirs750) {
      const p = resolve(dataDir, d);
      if (existsSync(p)) chmodSync(p, 0o750);
    }
    for (const f of readdirSync(dataDir)) if (f.endsWith(".p8")) chmodSync(resolve(dataDir, f), 0o600);
  } catch (err) {
    log.warn("data dir hardening incomplete", { err: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * T72：健康启动摘要里的 config 载荷。只返回原 `configuration loaded` 那组诊断事实；
 * `openai` 继续只记是否配置，绝不把 key 原值放进日志。
 */
export function startupConfigFields(cfg: StudioConfig): {
  port: number;
  engine: StudioConfig["engine"];
  devLogin: boolean;
  google: boolean;
  repoRoot: string;
  xcodeRemote: string;
  matlabRemote: string;
  openai: boolean;
} {
  return {
    port: cfg.port,
    engine: cfg.engine,
    devLogin: cfg.devLogin,
    google: !!cfg.google,
    repoRoot: cfg.repoRoot,
    xcodeRemote: cfg.xcodeRemote ? cfg.xcodeRemote.target : "local",
    matlabRemote: cfg.matlabRemote ? cfg.matlabRemote.target : "off",
    // 只记有没有，**绝不记值**（日志会进 pm2 文件）
    openai: !!cfg.openaiKey,
  };
}


/**
 * 退役形态响亮（T148）：`STUDIO_EXEC_MODE` 只认 `local`（缺省）；`podman`（池机时代每租户一个容器）或任何拼错的值**当场抛** ——
 * 回落意味着「以为进了容器、实际跑在宿主」这种最难发现的形态。1-1 起在启动时查一次（studio.ts），不再每次 spawn 都查：
 * 执行缝只剩 env 组装 + 接入端调用，配置本身不会在运行期变。
 */
export function assertExecMode(env: NodeJS.ProcessEnv = process.env): void {
  const raw = (env["STUDIO_EXEC_MODE"] ?? "").trim();
  if (raw === "" || raw === "local") return;
  throw new Error(`STUDIO_EXEC_MODE="${raw}" is not a supported exec mode — the pooled container form was retired (T148); only "local" exists`);
}

/** 2026-10-23 · Notify 公开口的 origin（见 StudioConfig.notifyUrl）。 */
export function resolveNotifyUrl(relay: { url: string } | null, relayAdmin: { url: string } | null, portalUrl: string | null, nodePublicUrl: string | null = null): string | null {
  const explicit = (process.env["STUDIO_NOTIFY_URL"] ?? "").trim();
  const originOf = (u: string | null): string | null => {
    if (!u) return null;
    try {
      const p = new URL(u);
      return p.protocol === "https:" || p.protocol === "http:" ? p.origin : null;
    } catch {
      return null;
    }
  };
  if (explicit) return originOf(explicit);
  if (relay) return originOf(portalUrl);
  if (relayAdmin) return originOf(relayAdmin.url);
  // 2026-10-30 自节点 · 节点自己开 `/notify/send`（notify-local.ts）：席位的 GENKIAI_NOTIFY_URL 指回本节点的公网地址
  if (nodePublicUrl) return originOf(nodePublicUrl);
  return null;
}

/** 2026-10-30 自节点 · 远程协助下载根（见 StudioConfig.assistDownloadBase）。只认 https：genkiai-assist 的静态二进制只带 Mozilla 根证书。 */
function resolveAssistDownloadBase(assistDir: string | null, publicUrl: string | null, portalUrl: string | null): string | null {
  const explicit = (process.env["STUDIO_ASSIST_DOWNLOAD_BASE"] ?? "").trim().replace(/\/+$/, "");
  const httpsOrigin = (u: string | null): string | null => {
    if (!u) return null;
    try {
      const p = new URL(u);
      return p.protocol === "https:" ? p.origin : null;
    } catch {
      return null;
    }
  };
  if (explicit) {
    if (httpsOrigin(explicit)) return explicit;
    log.warn("STUDIO_ASSIST_DOWNLOAD_BASE ignored: not an https URL");
  }
  if (assistDir && httpsOrigin(publicUrl)) return `${httpsOrigin(publicUrl)}/dl`;
  const portal = httpsOrigin(portalUrl);
  return portal ? `${portal}/dl` : null;
}
