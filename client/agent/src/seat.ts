/**
 * 席位执行规则（协议 §4.1「决定以谁的身份、怎么起，在接入端」）—— 从 `server/src/engine/exec.ts` 的席位执行半整体搬来：
 * 按 ctx 选单元用户、`SEAT_BINARIES` 白名单、席位环境的白名单（`SEAT_ENV_ALLOW`）、经 `sudo genkiai-seat-run` 且 env 块走 fd 3、git 的两道闸、
 * node 跑手的 `sudo -u`。Studio 从此不知道 uid、不拼 sudo 命令。
 *
 * 形状：纯规则 —— 输入显式给（本机形态 `SeatHost`、单元查询、sudoers 探测），输出一份 `SpawnPlan`；真起进程、发信号在
 * proc.ts。exec.ts「每次调用现读 env」的纪律保留：proc.ts 每次 spawn 前用 `seatHostFromEnv` 现取一份。
 * 单元身份只有一个来源：目录属主（units.ts）；隔离开关只有一个：`config.isolation`（config.ts `isolationFromEnv`）。
 * 与 root 侧契约（genkiai-seat-run / genkiai-unit-admin）逐字相等的常量都标了出处，`scripts/proc-smoke.mjs` 对账。
 */
import { execFile, execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import {
  ACCOUNT_ID_RE, ACCOUNT_PROVIDERS, AGY_HOME_ENV, fixedSeatUser, isSeatBinary, parseUnitName, REVIEW_AUTH_TOKEN_ENV, REVIEW_BASE_URL_ENV, REVIEW_EFFORT_ENV, REVIEW_MAX_CONTEXT_TOKENS_ENV,
  REVIEW_MODEL_ENV, REVIEW_PROVIDER_ENV, SEAT_BINARIES, UNIT_LOCAL_CACHE_BASE, UNIT_LOCAL_TMP_BASE, workloadUnitOf, type AccountProvider,
} from "@genkiai-studio/shared/agent-protocol";
import type { UnitLookup } from "./units.js";

// ─── 与 root 侧逐字相等的常量 ─────────────────────────────────────────────────

/** 以席位身份起的二进制（按 basename 判）：只有 shared 那一份（genkiai-seat-run 逐字对拍）。git / node 不在表里：各有自己的闸（见下）。 */
export { SEAT_BINARIES };
/** W9（决议 43 ②）的资源闸入口：只认「单元名 + 席位二进制」，属性钉死在助手里；sudoers 不给它 SETENV。 */
export const SEAT_RUN_HELPER = "/usr/local/sbin/genkiai-seat-run";
/** 席位 env 块走的子进程 fd（= genkiai-seat-run ENV_FD）；sudo `-C` 的值 = 它 + 1。 */
export const SEAT_ENV_FD = 3;
/** 单元 codex 凭据的 env 键（= genkiai-seat-run CODEX_AUTH_ENV）：refresh_token 占位的 auth.json 副本 base64；空串 = 所选账号没有可用凭据 ⇒ 清掉残留副本。 */
export const CODEX_AUTH_ENV = "GENKIAI_CODEX_AUTH_B64";
/**
 * 单元 node 跑手（review / prefetch）不经 genkiai-seat-run stage2，却同样要落 codex 凭据 —— 以 `node --import <data: URL>` 在主脚本之前、
 * 在跑手自己的进程里（已是单元身份）做，语义与 stage2 `materialise_codex_auth` 逐字相同：blob ⇒ `<CODEX_HOME>/auth.json` 0600（tmp + rename）；
 * 空串 ⇒ 删掉残留副本；解码 / 写不进 ⇒ 抛，跑手不起（fail closed，原则 8）。变量落盘后从 process.env 删掉，跑手再起的 codex 看不到它。
 * 代码在 argv 里（`ps` 看得见的只有这段源码，没有值）；proc-smoke 真跑一遍。
 */
const CODEX_AUTH_PRELOAD_SRC = `import { chmodSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
const b64 = process.env.GENKIAI_CODEX_AUTH_B64;
delete process.env.GENKIAI_CODEX_AUTH_B64;
if (b64 !== undefined) {
  const home = process.env.CODEX_HOME;
  if (!home) throw new Error("GENKIAI_CODEX_AUTH_B64 given but CODEX_HOME is unset");
  const path = home + "/auth.json";
  if (b64 === "") {
    try { unlinkSync(path); } catch (e) { if (e.code !== "ENOENT") throw e; }
  } else {
    const data = Buffer.from(b64, "base64");
    JSON.parse(data.toString("utf8"));
    const tmp = path + ".tmp-" + process.pid;
    try { unlinkSync(tmp); } catch {}
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  }
}
`;
export const CODEX_AUTH_PRELOAD_URL = `data:text/javascript,${encodeURIComponent(CODEX_AUTH_PRELOAD_SRC)}`;
/** 单元 Gemini 凭据的 env 键（= genkiai-seat-run AGY_TOKEN_ENV）：Antigravity 令牌文件的副本 base64（account-agy.ts `agyTokenBlob`）；空串 = 所选账号没有可用令牌 ⇒ 清掉残留副本。 */
export const AGY_TOKEN_ENV = "GENKIAI_AGY_TOKEN_B64";
/**
 * 单元里 Gemini 这几件的契约版本名（= genkiai-seat-run `AGY_UNIT_CONTRACT`）：专用家目录、家目录与工作区的检查、落令牌的次序。
 * 接入端在这台机器上装着的 genkiai-seat-run 里找到这个串，才给单元发令牌副本、才起单元的 `agy` 席位（account.ts `seatRunTakesAgyToken`）。
 * root 助手这几件的做法一变就换一个名字：接入端包先到、root 助手后刷的那一段里，新接入端不配着旧助手发令牌。
 */
export const AGY_UNIT_CONTRACT = "agy-unit-contract-3";
/** 单元专用的 `agy` 家目录在 `<租户根>/units/<单元>/` 下的名字（与 `claude` / `codex` 并排，`unitEnvFor`）。 */
const UNIT_AGY_HOME_DIR = "gemini";
/**
 * 单元 node 跑手落 Gemini 令牌副本的预载（跑手里的 Gemini reviewer 读它）。语义与 genkiai-seat-run 阶段二 `install_agy_credentials`
 * 不 strict 的那一种相同：`GENKIAI_AGY_HOME`（`unitEnvFor` 给的专用家目录，不是单元的通用家目录）与里面两层目录建成 0700（不是真目录 ⇒ 出错）；
 * 它的全局定制目录 `.gemini/config/` 整个删掉（先改名拿走再删；单元里别的代码放进去的 hook / MCP 服务不留给 reviewer）；blob ⇒ `<专用家目录>/.gemini/antigravity-cli/antigravity-oauth-token` 0600
 *（tmp + rename）；空串 ⇒ 只删掉残留副本，不建专用家目录。落了令牌才把 `GENKIAI_AGY_HOME` 留在跑手环境里，并设 `GENKIAI_AGY_HOME_RESET=1`
 *（reviewer 跑手每次起 `agy` 之前自己再清空一次全局定制）；其余情形（含出错：stderr 记一行）两个键都没有，跑手照起：
 * 跑手里起哪家的 reviewer 由 Review 行定，Gemini 的事出问题不该挡住别家。三个变量继承来的值都先从环境里拿掉。
 */
const AGY_TOKEN_PRELOAD_SRC = `import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
const b64 = process.env.GENKIAI_AGY_TOKEN_B64;
const home = process.env.GENKIAI_AGY_HOME;
delete process.env.GENKIAI_AGY_TOKEN_B64;
delete process.env.GENKIAI_AGY_HOME;
delete process.env.GENKIAI_AGY_HOME_RESET;
if (b64 === "") {
  try { if (home && home.startsWith("/")) unlinkSync(home + "/.gemini/antigravity-cli/antigravity-oauth-token"); } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ENOTDIR") process.stderr.write("genkiai: the stale Gemini token copy was not removed (" + e.message + ")\\n");
  }
} else if (b64 !== undefined) {
  try {
    if (!home || !home.startsWith("/")) throw new Error("GENKIAI_AGY_HOME is unset");
    const privateDir = (dir) => {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
      if (!lstatSync(dir).isDirectory()) throw new Error(dir + " is not a directory");
      chmodSync(dir, 0o700);
    };
    const dir = home + "/.gemini/antigravity-cli";
    for (const d of [home, home + "/.gemini", dir]) privateDir(d);
    const doomed = home + "/.gemini/config.rm-" + process.pid + "-" + Math.random().toString(36).slice(2, 10);
    let taken = true;
    try { renameSync(home + "/.gemini/config", doomed); } catch (e) { if (e.code !== "ENOENT") throw e; taken = false; }
    if (taken) rmSync(doomed, { recursive: true, force: true });
    const path = dir + "/antigravity-oauth-token";
    const data = Buffer.from(b64, "base64");
    JSON.parse(data.toString("utf8"));
    const tmp = path + ".tmp-" + process.pid;
    try { unlinkSync(tmp); } catch {}
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    process.env.GENKIAI_AGY_HOME = home;
    process.env.GENKIAI_AGY_HOME_RESET = "1";
  } catch (e) {
    process.stderr.write("genkiai: the Gemini token copy was not installed (" + (e && e.message ? e.message : String(e)) + "); this runner starts without Gemini credentials\\n");
  }
}
`;
export const AGY_TOKEN_PRELOAD_URL = `data:text/javascript,${encodeURIComponent(AGY_TOKEN_PRELOAD_SRC)}`;

/** 设备预览基础设施的负载归属（= Studio `instanceWorkloadCtx("xcode-host")`）。 */
export const XCODE_HOST_CTX = "instance:xcode-host";

/**
 * 宿主工具 → 它**唯一**合法的负载归属（1-1 起 Studio 的 xcode-host / serve-sim 经接入端起它们，C11：Studio 不自己起 ssh）。
 * 这几个名字都能执行任意东西（`osascript -e`、`ssh … <命令>`、`kill` 任意 pid），而且都以接入端自己的身份跑 ——
 * 所以不是「名字在表里就放行」，而是名字 + 归属一起对上才放行，别的归属一律 EACCES：
 * - `ssh` / `rsync`：只给 `instance:xcode-host`（远程 Xcode 主机的命令通道与目录推送；钥匙在跑接入端的这台机器上，S20）；
 * - `xcrun` / `osascript` / `ps` / `kill`：只给 `instance:xcode-host`（母舰没配远程 Xcode 主机时，模拟器、Simulator 窗口兜底隐藏、
 *   serve-sim helper 的扫描与收尾在本机跑）。3-4 设备预览整体搬进接入端后，这几项变成接入端内部的事、退出名字表。
 * `xcodebuild` 不在表里：Studio 没有调用方（项目构建走席位自己的 bin/xcodebuild 垫片）。
 * `python3` 1-10 起**不在**表里（任何归属都 EACCES）：它从前只为 CLI 登录的 pty 中继（`cli-login:*` 经 `python3 -c <脚本>` 起）而在 ——
 * 等于给那个归属开了一张「以接入端身份执行任意 python」的票。pty 现在是接入端自己的能力（`stdio:"pty"`，pty.ts）：中继脚本在包里、
 * 由接入端自己起，Studio 请求的只是真命令，真命令照常过这里的规则。
 */
export const HOST_TOOL_CTX: Readonly<Record<string, string>> = {
  ssh: XCODE_HOST_CTX,
  rsync: XCODE_HOST_CTX,
  xcrun: XCODE_HOST_CTX,
  osascript: XCODE_HOST_CTX,
  ps: XCODE_HOST_CTX,
  kill: XCODE_HOST_CTX,
};
export const HOST_TOOLS: readonly string[] = Object.keys(HOST_TOOL_CTX);

/** 这个归属可以用这个宿主工具吗（名字表见 HOST_TOOL_CTX：名字 + 归属恰好对上）。 */
export function hostToolAllowed(tool: string, projectId: string | null): boolean {
  const want = HOST_TOOL_CTX[tool];
  return !!want && projectId === want;
}

/** 协议 §6：`cmd` 只认这张名字表（席位二进制 + git + node + 宿主工具），判定在接入端。 */
const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([...SEAT_BINARIES, "git", "node", ...HOST_TOOLS]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 席位进程的环境是**白名单**（AI 席位 `env` 一句就读得到整份环境）：只有下面点名的键与 SEAT_ENV_ALLOW_FAMILY 的命名空间进得去，
 * 其余一律不传 —— 平台的 STUDIO_* / AWS_* / GOOGLE_* / APNS_*（`GOOGLE_*` 与 `GEMINI_API_KEY` 不因 Gemini 放开：Gemini 席位只用绑定的 Google 账号登录）、`SUDO_*`（平台若经 sudo 起来，SUDO_COMMAND 是那条命令行原文，
 * mars 实测带着 OAuth 客户端密钥）、不认识的 `*_KEY`、pm2 的杂项。名单只写**不是平台凭据**的名字：平台新加一把密钥不用改这里，
 * 它默认就进不去（第 9 轮 T297：从前是平台凭据的黑名单，没点到名的 STUDIO_OPENAI_KEY / AWS_ACCESS_KEY_ID … 照进席位）。
 * 这是唯一一份：1-5 起单元文件助手由接入端起，1-3 起 Studio 不再以席位身份发信号。包守卫（scripts/lib/package-guard.mjs）
 * 要求本体里不出现 Studio 专用键名 —— 这里点了任何一个，构建就红。
 */
const SEAT_ENV_ALLOW: ReadonlySet<string> = new Set([
  // 宿主基础：身份、语言、终端、临时区、ssh agent（git push）、macOS 的两项
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TERM", "COLORTERM", "COLUMNS", "LINES", "TMPDIR",
  "EDITOR", "VISUAL", "PAGER", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING", "COMMAND_MODE",
  // 出网：代理与 CA
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  // node / 包管理器 / 网页预览（web-preview-manager 给 dev server 的 PORT / HOST / NODE_ENV / FORCE_COLOR / BROWSER）
  "NODE_ENV", "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE", "FORCE_COLOR", "NO_COLOR", "CI",
  "PNPM_HOME", "COREPACK_HOME", "COREPACK_ENABLE_AUTO_PIN", "COREPACK_ENABLE_DOWNLOAD_PROMPT", "COREPACK_ENABLE_STRICT", "BROWSER", "PORT", "HOST",
  // 工具链目录（子项目的构建要）
  "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "DEVELOPER_DIR", "PYENV_ROOT", "NVM_DIR",
  "VOLTA_HOME", "BUN_INSTALL",
  // CLI 原生上限与日志（运维可显式覆盖：cli-session 的 claudeSeatSilenceWatch、账号额度探针的 LOG_FORMAT）
  "API_TIMEOUT_MS", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "BASH_MAX_OUTPUT_LENGTH", "MAX_THINKING_TOKENS", "MAX_MCP_OUTPUT_TOKENS",
  "USE_BUILTIN_RIPGREP", "LOG_FORMAT", "RUST_LOG", "RUST_BACKTRACE",
  // Studio 给席位的约定键（席位工具 bin/genkiai-*、ask-user-server、skill 跑手读）：每席位 / 每轮的令牌由 Studio 签发，本来就是给席位的
  "GENKIAI_SEAT_TOKEN", "GENKIAI_TURN_KEY", "GENKIAI_NOTIFY_URL", "GENKIAI_SESSION_KEY", "GENKIAI_INTERNAL_ASK_URL", "GENKIAI_STUDIO_PORT",
  "GENKIAI_PROJECT_ID", "GENKIAI_PROJECT_IS_MAIN", "GENKIAI_ENGINE_CONTEXT", "GENKIAI_CHAT_SEAT", "GENKIAI_CHAT_CONTEXT",
  "GENKIAI_STAFF_ID", "GENKIAI_STAFF_KEY", "GENKIAI_STAFF_SEAT", "GENKIAI_MODEL_CATALOG_PATH",
  "GENKIAI_REVIEW_EVIDENCE_PARENT", "GENKIAI_ROOT", "GENKIAI_XCODE_HOST", "GENKIAI_XCODE_ROOT", "GENKIAI_XCODE_SSH", "GENKIAI_XCODE_DRYRUN", "GENKIAI_SIM_SSH",
  // Review 行的 model（review / bugfinder 的 cli.mjs 读）：id、档位、provider、自建端点的地址与上下文窗口。端点的 key（`REVIEW_AUTH_TOKEN_ENV`）不在这里：
  // 它是凭据，只经 seatSecrets 指名进来 —— 点了它的名字，接入端自己环境里的同名值就会进每一只席位。
  REVIEW_MODEL_ENV, REVIEW_EFFORT_ENV, REVIEW_PROVIDER_ENV, REVIEW_BASE_URL_ENV, REVIEW_MAX_CONTEXT_TOKENS_ENV,
  // 在用 Gemini 账号的家目录（Gemini reviewer 起 `agy -p` 用）：是路径。装了凭据钩子的席位由钩子定它的值或删掉它（account.ts `agyHomeEnv`）。
  AGY_HOME_ENV,
  // 族里长得像凭据、但确是给席位的：cloak 网关的席位令牌、Studio 按模型配置给的自建端点 key（model-config customTransportEnv）
  "CLOAK_TOKEN", "ANTHROPIC_AUTH_TOKEN",
  // 席位侧工具读的本机路径 / 端口（cloak-browser 的数据目录与 Studio 端口回落、租户机的 skills 根）：路径，不是凭据
  "STUDIO_DATA_DIR", "STUDIO_PORT", "STUDIO_SKILLS_ROOT",
]);
/**
 * 整族放的命名空间：席位 CLI 与席位工具自己的配置（CLAUDE_CODE_TMPDIR、MCP_TOOL_TIMEOUT、git 选项压制的 GIT_CONFIG_*、CLOAK_* …）。
 * `agy` 没有自己的族：它的环境由凭据钩子在筛子之后定（account-agy.ts `agyEnvDelta`），继承来的 `AGY_*` / `GEMINI_*` 不进席位。
 * `MOCK_` / `SMOKE_` 是冒烟里假 claude / codex / agy 的旋钮（client/server/bin/mock-*.mjs、冒烟自写的 shim；生产不设），新旋钮只用这两个前缀。
 */
const SEAT_ENV_ALLOW_FAMILY = /^(?:LC|XDG|CLAUDE|ANTHROPIC|CODEX|MCP|DISABLE|GIT|CLOAK|MOCK|SMOKE)_/;
/**
 * 族里长得像凭据的名字不随族放（CLAUDE_CODE_OAUTH_TOKEN、ANTHROPIC_API_KEY、CODEX_API_KEY …）：账号令牌只经 withSeatCredentials 进。
 * `_HEADER` / `_HEADERS` 结尾的也算（ANTHROPIC_CUSTOM_HEADERS、MCP_AUTH_HEADERS 这类是请求头里的凭据）。
 */
const SEAT_ENV_CREDENTIAL = /_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|HEADERS?)$/;

/** 这个键能不能进席位进程的环境（seatEnv 的唯一判据）。 */
function seatEnvAllowed(key: string): boolean {
  return SEAT_ENV_ALLOW.has(key) || (SEAT_ENV_ALLOW_FAMILY.test(key) && !SEAT_ENV_CREDENTIAL.test(key));
}
/** 接入端自己的配置（引导密钥、状态目录、断线窗口覆盖…）：接入端私有，不进任何子进程。exec.ts 时代没有这一类。 */
const AGENT_PRIVATE_ENV = /^GENKIAI_AGENT_[A-Z0-9_]*$/;
/**
 * 动态链接器的注入口（`LD_PRELOAD` / `LD_LIBRARY_PATH` / `LD_AUDIT` …、macOS 的 `DYLD_*`）：**Studio 给的一切（env 增量与 secrets）里一律剥掉**
 *（1-10 review minor 10；5-2 review：secrets 也是 Studio 给的，从前只剥了增量）。接入端以自己的身份直起的东西（pty 中继 `python3 -I`、没有单元身份的
 * node / git / 席位二进制、宿主工具）都吃它们 —— `-I` 挡得住 PYTHON* 却挡不住链接器：一个 LD_PRELOAD 就是以接入端身份执行任意代码。
 * 接入端**自己**环境里的（运维设的）这一步不动：那不是 Studio 给的（席位进程另过 seatEnv 的白名单，那里本来就不放它们）。判据只有 `fromStudio` 一处。
 */
const DELTA_LOADER_ENV = /^(?:LD_|DYLD_)/;

/** Studio 给的这个键能不能进子进程环境（env 增量与 secrets 同一条：不许是接入端私有的，不许是链接器注入口）。 */
function fromStudio(key: string): boolean {
  return !AGENT_PRIVATE_ENV.test(key) && !DELTA_LOADER_ENV.test(key);
}

// ─── 类型 ──────────────────────────────────────────────────────────────────

/** 负载归属（= exec.ts 的 TenantCtx）：项目 id、`staff:<id>`、`instance:*` / `cli-login:*`（实例级，决议 21）。 */
export interface SeatCtx {
  projectId: string | null;
}

/** 本机的席位形态：一次 spawn 用一份（`seatHostFromEnv` 现读）。 */
export interface SeatHost {
  /** `STUDIO_EXEC_USER`；未设或等于接入端自己的用户（母舰 / 开发态）⇒ null = 同用户直接起。 */
  execUser: string | null;
  /** 隔离开关（= `config.isolation`，唯一一处）。开着时身份只按目录属主取，查不到就抛（原则 8）。 */
  isolation: boolean;
  /** `GENKIAI_TENANT_ROOT`：单元 CLI 家目录与 git 能否换身份的判据。 */
  tenantRoot: string | null;
  /** 接入端自己的 PATH / LANG：sudo 前端靠它找命令（调用方的 PATH 可能前置了垫片目录）。 */
  path: string;
  lang: string;
  /** cb 通道的本地端点（MODULES §5）：钉进每个子进程的 `GENKIAI_INTERNAL_ASK_URL`。 */
  askUrl: string;
  /** `node` 一律解析到接入端自己的 node（sudoers 放行的就是这条绝对路径）。 */
  nodeBin: string;
}

/** sudoers 放行探测（`sudo -n -u <席位> <bin> --version`）；`switchVar` 是该二进制的运维开关（=off 逃生口 / =on 冒烟）。 */
export type SeatProbe = (user: string, bin: string, switchVar: string) => boolean;
/**
 * 这一次 spawn 要用哪个模型账号（2-8）：Studio 在 `proc.spawn.tag.account` 里只说 `{provider, id}`，令牌与目录由接入端本地查注册表（E11）。
 * 缺席 / 形状不对 ⇒ null = 用注册表的活跃账号。
 */
export interface SeatAccountRef {
  provider: AccountProvider;
  id: string;
}
/** `tag.account` → 账号引用（纯函数；形状不对当没给 —— tag 是 Studio 的元数据，接入端只认这一格）。 */
export function seatAccountOf(tag: Readonly<Record<string, unknown>> | null | undefined): SeatAccountRef | null {
  const raw = tag?.["account"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { provider, id } = raw as Record<string, unknown>;
  if (!(ACCOUNT_PROVIDERS as readonly unknown[]).includes(provider) || typeof id !== "string" || !ACCOUNT_ID_RE.test(id)) return null;
  return { provider: provider as AccountProvider, id };
}
/**
 * 凭据钩子给钩子的现场：用哪个账号、席位是单元身份（`unit`：CLI 家目录已由 unitEnvFor 钉在单元自己的目录，钩子只许给令牌）还是宿主身份
 *（`host`：钩子还要定 CLAUDE_CONFIG_DIR / CODEX_HOME）、是不是自建端点（`customEndpoint`：不给直名的令牌，席位 CLI 读不到，见 withSeatCredentials）。
 */
export interface SeatCredentialOpts {
  account: SeatAccountRef | null;
  scope: "host" | "unit";
  customEndpoint: boolean;
  /** 这只负载的环境里 Review 行的 provider 是不是 gemini（`REVIEW_PROVIDER_ENV`）：单元里只有这样的 claude / codex 席位与 node 跑手才拿 Gemini 的令牌副本。 */
  geminiReview: boolean;
}
/**
 * W6 凭据钩子（模型账号，E11 —— 账号通道 2-8 装，account.ts `seatCredentials`）：返回要并进席位环境的键，值 `null` = 删掉这个键（缺省账号目录的
 * 语义是「身份变量不设」，并集表达不了删除）。没装 ⇒ env 不动。`bin` = 席位二进制（claude / codex / agy / 包管理器），或 node 跑手（`node`：
 * 给它里面再起的 CLI 用）。钩子可以抛（带 code）：这一次不起，原因原样回给 Studio（指名的账号已不在、这台机器起不了 agy 席位）。
 */
export type SeatCredentials = (ctx: SeatCtx, bin: string, opts: SeatCredentialOpts) => Record<string, string | null> | null;

export interface SeatDeps {
  unitOf: UnitLookup;
  allowed: SeatProbe;
  credentials?: SeatCredentials;
}

export interface SpawnInput {
  ctx: SeatCtx;
  cmd: string;
  args: readonly string[];
  cwd: string | null;
  /** 底 env：`spawnBaseEnv(接入端环境, Studio 的增量)`。 */
  env: Readonly<Record<string, string>>;
  /** 本 Space 自己绑的凭据（seatSecrets）：指名放行，名字再像平台凭据也照放（见 seatEnv）。 */
  secrets: Readonly<Record<string, string>> | null;
  /** 2-8 · 这一次用哪个模型账号（`tag.account`，见 seatAccountOf）；缺席 ⇒ 注册表的活跃账号。 */
  account?: SeatAccountRef | null;
}

export interface SpawnPlan {
  command: string;
  args: string[];
  /** null ⇒ 不设（单元身份的 cwd 交给 sudo / 助手在换完身份后再进）。 */
  cwd: string | null;
  env: Record<string, string>;
  /** 有 ⇒ spawn 时多开 fd 3，写完这块就关（genkiai-seat-run 读到 EOF 才继续）。 */
  envBlock: Buffer | null;
  /** 进程以谁的身份跑（发信号走 `sudo -u <它> kill`）；null = 接入端自己。 */
  user: string | null;
  /** 单元名（gk-*），回给 Studio 的 `unit`；固定席位 / 平台身份 ⇒ null。 */
  unit: string | null;
}

/** 带 errno 风格 code 的规则错误：proc.ts 原样回给 Studio（`fail(id, code, message)`）。 */
export class SeatError extends Error {
  constructor(
    readonly code: "EACCES" | "EPERM",
    message: string,
  ) {
    super(message);
    this.name = "SeatError";
  }
}

// ─── 形态与身份 ─────────────────────────────────────────────────────────────

/** `isolation` 由调用方给（proc.ts 传 `config.isolation`）：本模块不读隔离开关的环境变量。 */
export function seatHostFromEnv(env: NodeJS.ProcessEnv, askUrl: string, isolation: boolean, nodeBin: string = process.execPath): SeatHost {
  return {
    execUser: execUserFrom(env),
    isolation,
    tenantRoot: (env["GENKIAI_TENANT_ROOT"] ?? "").trim() || null,
    path: env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    lang: env["LANG"] ?? "C.UTF-8",
    askUrl,
    nodeBin,
  };
}

/** 固定席位用户（shared `fixedSeatUser`：与 Studio units/identity.ts 同一条读法）；形状不对 ⇒ EPERM。 */
function execUserFrom(env: NodeJS.ProcessEnv): string | null {
  let me = "";
  try {
    me = userInfo().username;
  } catch {
    /* 容器里可能取不到 */
  }
  try {
    return fixedSeatUser(env["STUDIO_EXEC_USER"], me);
  } catch (err) {
    throw new SeatError("EPERM", (err as Error).message);
  }
}

/**
 * 席位以接入端自己的身份跑吗：隔离关着、也没有（与接入端不同的）固定席位用户。这样的机器上 `agy` 席位直接用账号的家目录（account.ts）：
 * 它由接入端以 0700 建，另一个用户进不去。固定席位用户的名字不合规 ⇒ 假（起席位时同一处判成 EPERM）。
 */
export function seatsRunAsAgent(env: NodeJS.ProcessEnv, isolation: boolean): boolean {
  if (isolation) return false;
  try {
    return execUserFrom(env) === null;
  } catch {
    return false;
  }
}

/**
 * 这台机器管不管 Gemini 账号（account.ts 文件头）：席位以接入端自己的身份跑，或者 UID 隔离开着（单元身份的席位拿令牌副本，`AGY_TOKEN_ENV`）。
 * 剩下的一种不管：隔离关着、席位以另一个固定的 OS 用户跑（它进不了账号的家目录，也没有 fd-3 这条私有通道）。
 */
export function geminiSeatsSupported(env: NodeJS.ProcessEnv, isolation: boolean): boolean {
  return isolation || seatsRunAsAgent(env, isolation);
}

/**
 * 这个负载是不是以单元身份起（隔离开着、归属对得上一个单元）。查不到单元 ⇒ 假：`planSpawn` 随后在同一处抛。
 * proc.ts 据它决定 `agy` 的工作区检查在哪里做：单元的项目目录是 0700，接入端自己读不了，那一道由 genkiai-seat-run 阶段二以单元身份做。
 */
export function seatRunsAsUnit(ctx: SeatCtx, host: SeatHost, unitOf: UnitLookup): boolean {
  if (!host.isolation) return false;
  try {
    const user = seatUserFor(ctx, host, unitOf);
    return user !== null && !!parseUnitName(user);
  } catch {
    return false;
  }
}

/**
 * 某个席位负载该以哪个 OS 用户跑（exec.ts `seatUserFor` + registry.ts `seatUserOf`）。**隔离开关是唯一的判据**（5-2 review，与 Studio 的
 * units/identity.ts 同一条：从前「没设 STUDIO_EXEC_USER ⇒ 一律 null」把它当成了第二个开关 —— 隔离开着、agent.env 漏写固定席位用户 ⇒ 每只席位都以接入端自己跑）：
 * - 开关关着 ⇒ 固定的 `STUDIO_EXEC_USER`；没设（母舰 / 开发态）⇒ null = 与接入端同一用户（切换前的行为逐字节不变）；
 * - 开着 ⇒ 目录属主（units.ts）：项目 `gk-p-<n>`、`staff:<id>` → `gk-s-<n>`；`instance:*` / `cli-login:*` ⇒ null = 平台身份直跑；
 *   没带归属 / 查不到（根没配、目录不在、属主不在号段）⇒ **抛**，绝不退回固定席位或平台身份（原则 8）。`STUDIO_EXEC_USER` 此时不参与。
 */
export function seatUserFor(ctx: SeatCtx, host: SeatHost, unitOf: UnitLookup): string | null {
  if (!host.isolation) return host.execUser;
  const w = workloadUnitOf(ctx.projectId);
  if (w === null) throw new SeatError("EPERM", "uid isolation: a seat workload without a project/staff identity is not allowed on a tenant host");
  if (w === "platform") return null;
  const name = unitOf(w.kind, w.id);
  if (!name) throw new SeatError("EPERM", `uid isolation: no unit identity for ${w.kind === "s" ? "staff" : "project"} ${JSON.stringify(w.id)} (directory missing or not owned by a unit)`);
  return name;
}

// ─── env ──────────────────────────────────────────────────────────────────

/**
 * 起进程的底 env：接入端自己的环境 + Studio 的增量（`tenantEnvDelta` 同义）；接入端私有的 `GENKIAI_AGENT_*` 两边都剥掉，增量里的动态链接器
 * 变量（`LD_*` / `DYLD_*`，见 DELTA_LOADER_ENV）也剥掉。接入端自己环境里的 `REVIEW_AUTH_TOKEN_ENV` 也不带：Review 端点的 key 只认 Studio 这一次
 * 经 secrets 指名给的那一把（宿主身份的 node 跑手不过席位白名单，不在这里剥，别的项目留在平台环境里的 key 就会进它）。
 */
export function spawnBaseEnv(processEnv: NodeJS.ProcessEnv, delta: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(processEnv)) if (typeof v === "string" && !AGENT_PRIVATE_ENV.test(k) && k !== REVIEW_AUTH_TOKEN_ENV) out[k] = v;
  for (const [k, v] of Object.entries(delta)) if (fromStudio(k)) out[k] = v;
  return out;
}

/**
 * 席位进程拿到的环境：先只留白名单里的键（seatEnvAllowed），再**指名**并入 seatSecrets（review#1 F1：名字分不出「这把 token 是谁的」——
 * 平台共用的 CLOUDFLARE_API_TOKEN 必须拦，租户自己绑的那一份又必须到得了席位；指名是唯一的通道）。次序是判据本身。
 */
export function seatEnv(env: Readonly<Record<string, string>>, secrets?: Readonly<Record<string, string>> | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (seatEnvAllowed(k)) out[k] = v;
  for (const [k, v] of Object.entries(secrets ?? {})) if (v) out[k] = v;
  return out;
}

/**
 * 单元用户的环境修正（决议 29 ④ / 40 ②）：平台的 HOME / XDG_CONFIG_HOME / CLI 家目录 / GENKIAI_ROOT / PM2_HOME 不带过去，
 * 缓存与临时区指到单元的本地目录，CLI 家目录钉在租户根 `units/<user>/{claude,codex,gemini}`。`agy` 没有改家目录的变量，它的家目录就是进程的 `HOME`：
 * 平台的 `AGY_HOME_ENV`（指针）换成单元专用的那个目录，落盘的一方（genkiai-seat-run 阶段二 / node 跑手的预载）落了令牌副本才把它留在席位环境里，
 * `agy` 席位的 `HOME` 由阶段二定成它。专用目录不是单元的通用家目录：那里谁都往里写，而 `agy` 不问就执行家目录里的全局定制。非单元用户（固定席位）原样。
 * GENKIAI_TENANT_ROOT 缺席 ⇒ 抛（fail closed：不知道家目录在哪就不起，绝不退回平台目录）。
 */
export function unitEnvFor(user: string, env: Readonly<Record<string, string>>, tenantRoot: string | null): Record<string, string> {
  if (!parseUnitName(user)) return { ...env };
  if (!tenantRoot) throw new SeatError("EPERM", `uid isolation: GENKIAI_TENANT_ROOT is not set — cannot place the CLI homes for ${user}`);
  const { HOME: _home, XDG_CONFIG_HOME: _xdg, CLAUDE_CONFIG_DIR: _claude, CODEX_HOME: _codex, [AGY_HOME_ENV]: _agy, GENKIAI_ROOT: _root, PM2_HOME: _pm2, ...rest } = env;
  const tmp = `${UNIT_LOCAL_TMP_BASE}/${user}`;
  return {
    ...rest,
    XDG_CACHE_HOME: `${UNIT_LOCAL_CACHE_BASE}/${user}`,
    TMPDIR: tmp,
    // cloak-browser 的截图 / 租约目录缺省是全机共用的 /tmp：指到单元自己的临时区（0700），互相读不到
    CLOAK_SHOTS_DIR: `${tmp}/cloak-shots`,
    CLOAK_SESSION_DIR: `${tmp}/cloak-sessions`,
    CLAUDE_CONFIG_DIR: `${tenantRoot}/units/${user}/claude`,
    CODEX_HOME: `${tenantRoot}/units/${user}/codex`,
    [AGY_HOME_ENV]: `${tenantRoot}/units/${user}/${UNIT_AGY_HOME_DIR}`,
    // skill 跑手（review / bugfinder）的状态根：单元自己的家，平台 0770 的 data/ 单元写不进
    GENKIAI_ROOT: `${tenantRoot}/units/${user}`,
  };
}

/** 席位 env 块：`NAME=VALUE\0` 串（UTF-8）。名字不合形状的键（bash 导出函数 `BASH_FUNC_x%%`）跳过 —— 助手会拒整块。 */
export function seatEnvBlock(env: Readonly<Record<string, string>>): Buffer {
  let out = "";
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(k) || v.includes("\0")) continue;
    out += `${k}=${v}\0`;
  }
  return Buffer.from(out, "utf8");
}

/**
 * 模型账号的令牌与身份目录只经钩子进来（2-8：钩子在接入端本地查注册表，令牌从不上线）。值为 null 的键 = 删掉。钩子给的 CLAUDE_CODE_OAUTH_TOKEN 在这里定成两个名字：
 * - `SEAT_RUNNER_CLAUDE_TOKEN_ENV`：每个席位都给。席位里起官方 Claude 的独立跑手（review / bugfinder 的 claude-runner.mjs）读这个名字，再映射回
 *   CLAUDE_CODE_OAUTH_TOKEN。原因：Claude Code 把 CLAUDE_CODE_OAUTH_TOKEN 从它起的每个子进程（Bash 工具、hook、MCP）的环境里去掉，没有开关（2.1.322 实测；
 *   anthropics/claude-code #101890），席位在 shell 里起的跑手拿不到直名，只有令牌、没有账号目录登录的席位就报 "Not logged in"。
 * - 直名 CLAUDE_CODE_OAUTH_TOKEN：只给官方端点的席位（席位 CLI 自己用它登录）。自建端点（env 的 ANTHROPIC_BASE_URL 不是官方源，见 isCustomAnthropicEndpoint）
 *   **不给**：CLI 里账号令牌压过第三方 key，要么把这一轮悄悄改回 Anthropic、要么把账号令牌送到第三方端点（review#5 #0）。这条不变量由这里守（不信钩子自觉）。
 * 身份目录照给（它不是凭据，自建端点的席位照样按账号分目录）。
 * 代价：席位 shell 里的 `env` 输出带令牌值。同一 uid 的 shell 本来就读得到席位 CLI 进程的环境（Linux `/proc/<pid>/environ`），这一份不新增读取途径。
 */
/** 席位里账号令牌给独立 Claude 跑手的名字（席位 CLI 不读；两份 claude-runner.mjs 认同一个字面量）。Studio 增量里同名的键不进席位 env
 *  （seatEnvAllowed 不放 GENKIAI_*）。 */
export const SEAT_RUNNER_CLAUDE_TOKEN_ENV = "GENKIAI_CLAUDE_OAUTH_TOKEN";
/** Anthropic 官方 API 的源。从 Claude Desktop 起的 pm2 会把 `ANTHROPIC_BASE_URL=https://api.anthropic.com` 带进 Studio 的进程环境，再经
 *  cli-session.ts 的 `...process.env` 进每个席位。 */
const OFFICIAL_ANTHROPIC_ORIGIN = "https://api.anthropic.com";
/** 席位 env 的 ANTHROPIC_BASE_URL 是不是自建端点：空 ⇒ 否；官方源（可带结尾 `/`）⇒ 否，令牌照原名给；其余（含解析不了的）⇒ 是。
 *  官方源若算自建，席位 CLI 拿不到直名的令牌，setup-token 账号的席位就去用账号目录里的旧登录（过期即 "OAuth session expired"）。 */
export function isCustomAnthropicEndpoint(baseUrl: string | undefined): boolean {
  const raw = (baseUrl ?? "").trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return !(u.origin === OFFICIAL_ANTHROPIC_ORIGIN && u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password);
  } catch {
    return true;
  }
}
function withSeatCredentials(env: Record<string, string>, command: string, ctx: SeatCtx, hook: SeatCredentials | undefined, account: SeatAccountRef | null | undefined, scope: "host" | "unit"): Record<string, string> {
  if (!hook) return env;
  const customEndpoint = isCustomAnthropicEndpoint(env["ANTHROPIC_BASE_URL"]);
  const extra = hook(ctx, basename(command), { account: account ?? null, scope, customEndpoint, geminiReview: env[REVIEW_PROVIDER_ENV] === "gemini" });
  if (!extra) return env;
  const out = { ...env };
  for (const [k, v] of Object.entries(extra)) {
    if (k === "CLAUDE_CODE_OAUTH_TOKEN") {
      if (v === null) delete out[SEAT_RUNNER_CLAUDE_TOKEN_ENV];
      else out[SEAT_RUNNER_CLAUDE_TOKEN_ENV] = v;
      if (customEndpoint) continue;
    }
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** MODULES §5：席位侧工具只认 GENKIAI_INTERNAL_ASK_URL，缺省回落 127.0.0.1:9800 在拆分形态指向空气 —— 接入端给**每个**子进程
 *  钉成自己的本地端点，而且是最后一步：Studio 的增量、租户绑的凭据都盖不掉它。 */
function withAsk(env: Readonly<Record<string, string>>, host: SeatHost): Record<string, string> {
  return { ...env, GENKIAI_INTERNAL_ASK_URL: host.askUrl };
}

// ─── git 的两道闸 ────────────────────────────────────────────────────────────

/**
 * 病灶：席位写得了自己项目的 `.git/`，而 git 会替仓库执行命令（fsmonitor / hooks / diff·textconv / filter 驱动）。平台身份跑 git
 * = 以平台身份执行席位写的脚本。① 选项压制（总在，有席位用户时）；② 以席位身份跑（sudoers 放行了 git、目标在租户根里）。
 * 压不住的是 attributes 驱动的 filter / merge 驱动 —— 那一半只能靠 ②。
 */
export const GIT_HARDEN_CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.sshCommand=ssh",
  "core.askPass=",
  "credential.helper=",
  "commit.gpgSign=false",
  "tag.gpgSign=false",
  "log.showSignature=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "core.editor=:",
  "sequence.editor=:",
];
const GIT_DIFF_FAMILY = new Set(["diff", "log", "show", "whatchanged", "format-patch"]);
/** 带一个独立取值参数的 git 全局选项；`--x=<v>` 形态与无值开关按「以 - 开头」跳过。 */
const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path", "--super-prefix"]);

export function isGitBinary(command: string): boolean {
  return basename(command) === "git";
}

function gitSubcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (GIT_GLOBAL_WITH_VALUE.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return i;
  }
  return -1;
}

/** ①：前置 `-c` 覆写，diff 系子命令后补关外部 diff / textconv 的开关。 */
export function hardenGitArgs(args: readonly string[]): string[] {
  const out = [...args];
  const i = gitSubcommandIndex(out);
  if (i >= 0) {
    const sub = out[i]!;
    const extra = GIT_DIFF_FAMILY.has(sub) ? ["--no-ext-diff", "--no-textconv"] : sub === "blame" || sub === "annotate" ? ["--no-textconv"] : [];
    out.splice(i + 1, 0, ...extra);
  }
  return [...GIT_HARDEN_CONFIG.flatMap((kv) => ["-c", kv]), ...out];
}

/** ① 的环境变量形态（GIT_CONFIG_COUNT / KEY_n / VALUE_n），给 `-c` 插不进去的脚本子树（宿主跑的 review 跑手）。
 *  `seatIdentity` 为假（席位与平台同一用户：母舰 / 开发态）⇒ 原样返回。 */
export function platformGitEnv(env: Readonly<Record<string, string>>, seatIdentity: boolean): Record<string, string> {
  if (!seatIdentity) return { ...env };
  const out: Record<string, string> = { ...env };
  const base = Math.max(0, Number.parseInt(env["GIT_CONFIG_COUNT"] ?? "0", 10) || 0);
  GIT_HARDEN_CONFIG.forEach((kv, n) => {
    const eq = kv.indexOf("=");
    out[`GIT_CONFIG_KEY_${base + n}`] = kv.slice(0, eq);
    out[`GIT_CONFIG_VALUE_${base + n}`] = kv.slice(eq + 1);
  });
  out["GIT_CONFIG_COUNT"] = String(base + GIT_HARDEN_CONFIG.length);
  return out;
}

/** git 实际落在哪个目录：cwd，再依次叠上子命令之前的每个 `-C`。 */
function gitTargetDir(args: readonly string[], cwd: string | null): string {
  let dir = cwd ? resolve(cwd) : process.cwd();
  const end = gitSubcommandIndex(args);
  for (let i = 0; i < (end < 0 ? args.length : end); i++) {
    if (args[i] === "-C" && args[i + 1] !== undefined) dir = resolve(dir, args[i + 1]!);
    if (GIT_GLOBAL_WITH_VALUE.has(args[i]!)) i++;
  }
  return dir;
}

function underTenantRoot(dir: string, tenantRoot: string | null): boolean {
  const root = (tenantRoot ?? "").replace(/\/+$/, "");
  if (!root || !isAbsolute(root)) return false;
  return dir === root || dir.startsWith(`${root}/`);
}

// ─── 起法 ──────────────────────────────────────────────────────────────────

function assertCommandAllowed(cmd: string): void {
  const name = basename(cmd);
  if (!ALLOWED_COMMANDS.has(name) || (cmd !== name && !isAbsolute(cmd))) {
    throw new SeatError("EACCES", `command ${JSON.stringify(cmd)} is not allowed (only ${[...ALLOWED_COMMANDS].join(" / ")}, bare or absolute)`);
  }
}

/**
 * 一次 proc.spawn → 怎么起（exec.ts `seatWrap` 的 fdEnv 形态：接入端只有 spawn 一个入口，fd 3 总带得了）：
 * - 席位二进制 + 身份：单元 + 开关开着 ⇒ `sudo -n -C 4 -- genkiai-seat-run --user U [--cwd C] -- cmd`，整份 env 走 fd 3；
 *   否则（固定席位）⇒ `sudo -n -u U -H --preserve-env=名… -- cmd`，值放 sudo 自身环境、不上 argv；
 * - 席位二进制、没有身份 ⇒ 直接起，env 过同一份白名单（seatEnv），凭据只从钩子进；
 * - git ⇒ 有身份时先压选项，再尽量 `sudo -u` 换成席位身份（开关开着换不成 ⇒ 抛）；没有身份原样直起；
 * - node ⇒ 宿主闸跑手的规则（`seatNodeWrap`）；
 * - 宿主工具（HOST_TOOL_CTX）⇒ 只给名字表里写明的那一个归属，接入端自己直起；归属不对 ⇒ EACCES。
 */
export function planSpawn(studioInput: SpawnInput, host: SeatHost, deps: SeatDeps): SpawnPlan {
  assertCommandAllowed(studioInput.cmd);
  // secrets 同是 Studio 给的：链接器注入口 / 接入端私有键一样剥（fromStudio）
  const input: SpawnInput = studioInput.secrets ? { ...studioInput, secrets: Object.fromEntries(Object.entries(studioInput.secrets).filter(([k]) => fromStudio(k))) } : studioInput;
  if (basename(input.cmd) === "node") return planNode(input, host, deps);
  if (HOST_TOOLS.includes(basename(input.cmd))) return planHostTool(input, host);
  const { ctx, cmd, args, cwd, secrets } = input;
  const user = seatUserFor(ctx, host, deps.unitOf);
  if (user && isGitBinary(cmd)) {
    const hardened = hardenGitArgs(args);
    const inTenant = underTenantRoot(gitTargetDir(args, cwd), host.tenantRoot);
    if (!inTenant || !deps.allowed(user, "git", "STUDIO_SEAT_GIT")) {
      // 开关开着、身份是单元 ⇒ 切不成就失败，不退回平台身份（原则 8）；关着时留在选项压制那一支
      if (host.isolation) {
        throw new SeatError("EPERM", `uid isolation: git for ${user} cannot run as that unit (${inTenant ? "sudoers has not allowed git for seats, or STUDIO_SEAT_GIT=off" : "target is outside the tenant root"})`);
      }
      return direct(cmd, hardened, cwd, withAsk(input.env, host));
    }
    // git 用不着租户凭据；去掉平台的 HOME，让 `-H` 生效（读席位自己的 ~/.gitconfig）
    const { HOME: _home, XDG_CONFIG_HOME: _xdg, ...env } = seatEnv(input.env);
    return sudoAsSeat(user, cmd, hardened, cwd, withAsk(unitEnvFor(user, env, host.tenantRoot), host), host, false);
  }
  if (!user) {
    const env = isSeatBinary(cmd) ? withSeatCredentials(seatEnv(input.env, secrets), cmd, ctx, deps.credentials, input.account, "host") : { ...input.env, ...(secrets ?? {}) };
    return direct(cmd, [...args], cwd, withAsk(env, host));
  }
  // 单元身份：CLI 家目录已钉在单元自己的目录（unitEnvFor）⇒ 钩子只许给令牌（scope "unit"）；固定席位用户（非单元）照宿主身份定目录
  const scope = parseUnitName(user) ? "unit" : "host";
  const env = withSeatCredentials(unitEnvFor(user, seatEnv(input.env, secrets), host.tenantRoot), cmd, ctx, deps.credentials, input.account, scope);
  return sudoAsSeat(user, cmd, args, cwd, withAsk(env, host), host, true);
}

/**
 * node = 宿主闸的跑手（review / prefetch）与单元文件助手：代码从发布树取，读的却是席位控制的内容 —— sudoers 放行了
 * node 就以席位身份跑（`seatNodeUser` + `seatNodeWrap`）；开关开着却没放行 ⇒ 抛。env 带上 git 选项压制（跑手自己会起 git）。
 * secrets（Studio 指名放行的那几项）与席位同一条通道并进去（2026-10-25：平台额度的网关 key `AI_GATEWAY_API_KEY` —— review 跑手据它走网关；
 * 席位环境白名单剥 `*_KEY`，不经这条通道到不了）；跑手用不着别的租户凭据，Studio 不给就什么都不并。
 * 单元身份的跑手里再起的 codex 读单元自己的 CODEX_HOME（unitEnvFor 钉）：凭据与席位一样经钩子按账号现取（scope "unit" ⇒ 只给 blob），
 * 落盘由 `--import` 预载（CODEX_AUTH_PRELOAD_URL）在跑手进程里做（第4轮 review #0：从前靠已删的活跃链接软链）。固定席位用户（非单元）不经钩子。
 * 钩子另给了 Gemini 令牌副本（`AGY_TOKEN_ENV`）⇒ 再加一份预载（AGY_TOKEN_PRELOAD_URL）：跑手里的 Gemini reviewer 读单元专用的 `agy` 家目录里的那一份。
 */
function planNode(input: SpawnInput, host: SeatHost, deps: SeatDeps): SpawnPlan {
  const env = platformGitEnv(input.env, host.isolation || host.execUser !== null);
  const user = seatUserFor(input.ctx, host, deps.unitOf);
  let seat: string | null = null;
  if (user) {
    if (deps.allowed(user, host.nodeBin, "STUDIO_SEAT_NODE")) seat = user;
    else if (host.isolation) throw new SeatError("EPERM", `uid isolation: node cannot run as ${user} (sudoers has not allowed node for seats, or STUDIO_SEAT_NODE=off)`);
  }
  // 宿主身份的跑手：review CLI 自己会起 codex，CODEX_HOME 跟活跃账号走（单元身份由下面的 unitEnvFor 钉在单元目录）；secrets 原样并（与 planSeat 的宿主非席位路同义）
  if (!seat) return direct(host.nodeBin, [...input.args], input.cwd, withAsk(withSeatCredentials({ ...env, ...(input.secrets ?? {}) }, "node", input.ctx, deps.credentials, input.account, "host"), host));
  const { HOME: _home, XDG_CONFIG_HOME: _xdg, ...childEnv } = seatEnv(env, input.secrets);
  const unitEnv = unitEnvFor(seat, childEnv, host.tenantRoot);
  const seatEnvOut = parseUnitName(seat) ? withSeatCredentials(unitEnv, "node", input.ctx, deps.credentials, input.account, "unit") : unitEnv;
  const args = [...(CODEX_AUTH_ENV in seatEnvOut ? ["--import", CODEX_AUTH_PRELOAD_URL] : []), ...(AGY_TOKEN_ENV in seatEnvOut ? ["--import", AGY_TOKEN_PRELOAD_URL] : []), ...input.args];
  return sudoAsSeat(seat, host.nodeBin, args, input.cwd, withAsk(seatEnvOut, host), host, false);
}

/**
 * 宿主工具（HOST_TOOL_CTX）：归属对不上 ⇒ EACCES。对上的归属都是平台自己的负载（实例级，决议 21：隔离开着时也以平台身份直跑），
 * 所以一律接入端自己直起，从不换席位身份。
 */
function planHostTool(input: SpawnInput, host: SeatHost): SpawnPlan {
  const tool = basename(input.cmd);
  if (!hostToolAllowed(tool, input.ctx.projectId)) {
    throw new SeatError("EACCES", `${tool} is only allowed for the ${HOST_TOOL_CTX[tool]} workload (got ${JSON.stringify(input.ctx.projectId)})`);
  }
  return direct(input.cmd, [...input.args], input.cwd, withAsk({ ...input.env, ...(input.secrets ?? {}) }, host));
}

/**
 * `kill` 宿主工具（serve-sim helper 收尾）也是「我方发信号」：接入端在起它**之前**要能写一行 kill intent（T191，proc.ts 负责落行）。
 * 这里只把参数读成日志字段：`kill -TERM 123 456` / `kill -s KILL -- -789`。不是 kill ⇒ null。
 */
export function hostToolKillIntent(cmd: string, args: readonly string[]): { signal: string | null; targets: number[] } | null {
  if (basename(cmd) !== "kill") return null;
  let signal: string | null = null;
  const targets: number[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-s" && args[i + 1] !== undefined) signal = args[++i]!;
    else if (i === 0 && /^-([A-Z]+|\d+)$/.test(a)) signal = a.slice(1); // 第一个参数是 `-TERM` / `-9` 这种信号写法
    else if (/^-?\d+$/.test(a)) targets.push(Number(a));
  }
  return { signal, targets };
}

function direct(command: string, args: string[], cwd: string | null, env: Record<string, string>): SpawnPlan {
  return { command, args, cwd, env, envBlock: null, user: null, unit: null };
}

/**
 * env 的值不上 sudo 的命令行：sudo 进程与席位同寿命、argv 谁都能 `ps` 读到。值放 sudo 自身环境，命令行只留名字
 * （`--preserve-env=K1,K2`）；PATH 与带逗号的名字例外走命令行赋值。单元用户的 cwd 交给 sudo（`-D`）/ 助手（`--cwd`）：
 * 单元目录 0700，node 在 fork 后以平台身份 chdir 会 EACCES。
 * `scoped`（席位二进制）+ 单元 + 开关开着 ⇒ 经 genkiai-seat-run 套 systemd `--scope` 资源闸：整份 env 走 fd 3，sudo 自身环境
 * 只剩 PATH / LANG（sudoers 不给这个入口 SETENV，review #1 [1]）。
 */
function sudoAsSeat(user: string, command: string, args: readonly string[], cwd: string | null, childEnv: Record<string, string>, host: SeatHost, scoped: boolean): SpawnPlan {
  const unit = parseUnitName(user) ? user : null;
  const unitCwd = unit && cwd ? cwd : null;
  const spawnCwd = unitCwd ? null : cwd;
  if (scoped && unit && host.isolation) {
    return {
      command: "sudo",
      args: ["-n", "-C", String(SEAT_ENV_FD + 1), "--", SEAT_RUN_HELPER, "--user", user, ...(unitCwd ? ["--cwd", unitCwd] : []), "--", command, ...args],
      cwd: spawnCwd,
      env: { PATH: host.path, LANG: host.lang },
      envBlock: seatEnvBlock(childEnv),
      user,
      unit,
    };
  }
  const sudoEnv: Record<string, string> = { PATH: host.path, LANG: host.lang };
  const names: string[] = [];
  const inline: string[] = [];
  for (const [k, v] of Object.entries(childEnv)) {
    if (k === "PATH" || k.includes(",")) {
      inline.push(`${k}=${v}`);
    } else {
      names.push(k);
      sudoEnv[k] = v;
    }
  }
  return {
    command: "sudo",
    args: ["-n", "-u", user, "-H", ...(unitCwd ? ["-D", unitCwd] : []), ...(names.length ? [`--preserve-env=${names.join(",")}`] : []), ...inline, "--", command, ...args],
    cwd: spawnCwd,
    env: sudoEnv,
    envBlock: null,
    user,
    unit,
  };
}

// ─── 有副作用的那几件（探测、解析、发信号） ─────────────────────────────────────

/** 没放行的二进制 10 分钟后再探（refresh-host-root 刷完不必重启接入端）；放行了终身缓存。 */
export const SEAT_BIN_REPROBE_MS = 10 * 60_000;

/** sudoers 放行探测：真跑一次 `sudo -n -u <席位> <bin> --version`（exec.ts `seatBinaryAllowed`，按二进制缓存）。 */
export function sudoersProbe(env: NodeJS.ProcessEnv = process.env): SeatProbe {
  const cache = new Map<string, { ok: boolean; at: number }>();
  return (user, bin, switchVar) => {
    const forced = (env[switchVar] ?? "").trim();
    if (forced === "off") return false;
    if (forced === "on") return true;
    const now = Date.now();
    const hit = cache.get(bin);
    if (hit && (hit.ok || now - hit.at < SEAT_BIN_REPROBE_MS)) return hit.ok;
    let ok = false;
    try {
      execFileSync("sudo", ["-n", "-u", user, "--", bin, "--version"], { stdio: "ignore", timeout: 5_000 });
      ok = true;
    } catch {
      /* sudoers 还没放行：留在平台身份那一支（开关开着时由调用方抛） */
    }
    cache.set(bin, { ok, at: now });
    return ok;
  };
}

const binCache = new Map<string, string>();

/** 引擎二进制的裸名：Studio 与接入端自己都只说名字，路径按本机 PATH 解析。`agy` = Antigravity CLI（provider `gemini` 的席位与登录）。 */
const ENGINE_BINS = ["claude", "codex", "agy"] as const;
export type EngineBin = (typeof ENGINE_BINS)[number];
export function isEngineBin(cmd: string): cmd is EngineBin {
  return (ENGINE_BINS as readonly string[]).includes(cmd);
}

/** 引擎二进制在**这台机器**上的路径（`which`，找不到回落裸名 —— PATH 可能在子进程里才对）。体检与 spawn 必须同解。 */
export function resolveEngineBin(name: EngineBin): string {
  const cached = binCache.get(name);
  if (cached) return cached;
  let bin: string = name;
  try {
    bin = execFileSync("which", [name], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() || name;
  } catch {
    /* spawn 时兜底 */
  }
  binCache.set(name, bin);
  return bin;
}

// ─── 进程表（1-3：杀树与读数都在工作机上算，Studio 不再跑 ps） ─────────────────────

/** 一行进程表。`rssKb` 与 ps 同单位（KiB）；`cpuMs` 由 `time` 列折算。 */
export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  rssKb: number;
  cpuMs: number;
  cmd: string;
}

/** 会话树里的一个后代（`depth` 1 = 领头进程的直接子进程）。 */
export type TreeRow = PsRow & { depth: number };

/**
 * `ps` 的 `time` 列 → 毫秒。两种写法都认：procps `[DD-]HH:MM:SS`、BSD `M:SS.ss` / `H:MM:SS.ss`。读不出 ⇒ 0（只是读数，不是判据）。
 */
export function parseCpuTime(raw: string): number {
  const m = /^(?:(\d+)-)?([\d:.]+)$/.exec(raw.trim());
  if (!m) return 0;
  const parts = m[2]!.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  let secs = 0;
  for (const n of parts) secs = secs * 60 + n;
  return Math.round((Number(m[1] ?? 0) * 86_400 + secs) * 1000);
}

/** `ps -A -o pid=,ppid=,pgid=,stat=,rss=,time=,command=` 的输出 → 行（纯函数，proc-smoke 直验）。解析不了的行跳过。 */
export function parsePsTable(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s?(.*)$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), stat: m[4]!, rssKb: Number(m[5]), cpuMs: parseCpuTime(m[6]!), cmd: m[7] ?? "" });
  }
  return rows;
}

/**
 * 一个会话的进程树（纯函数）：领头进程 + 顺 ppid 链找到的全部后代 + 仍在会话进程组里的成员（领头已退、后代被 init 收养时，
 * ppid 链断了，只有 pgid 还连着）。僵尸（stat Z）不算。后代按深度优先排（最深一条的选取要全树，见 Studio 的 deepestProcess）。
 * 残余盲区（接受，与 Studio 从前的 ps 扫描同一个）：领头已退之后、自己另开了进程组的孙辈，两条线都连不上 —— 杀树那一侧由 proc.ts
 * 的「KILL 打 TERM 目标集 ∪ 重读的树」补上（TERM 那一刻它们还连得上）。
 *
 * `leaderGone`（领头已经退出、句柄还留着的会话）：进程表里此刻叫 `rootPid` 的那个进程可能是 pid 复用来的外人 —— 不顺它的 ppid 链走，
 * 只认会话进程组的成员（及它们的后代），root 恒为 null；那个外人自己当组长（`pgid === rootPid`）⇒ 组 <rootPid> 是它的，整棵不认。进程组 id 在组还有
 * 成员时不会被复用，所以组成员这条线不会串到别人身上。
 */
export function sessionTree(rows: readonly PsRow[], rootPid: number, opts: { leaderGone?: boolean } = {}): { root: PsRow | null; members: TreeRow[] } {
  const live = rows.filter((r) => !r.stat.startsWith("Z"));
  const kids = new Map<number, PsRow[]>();
  for (const r of live) {
    const list = kids.get(r.ppid);
    if (list) list.push(r);
    else kids.set(r.ppid, [r]);
  }
  const members: TreeRow[] = [];
  const seen = new Set<number>([rootPid]);
  const walk = (pid: number, depth: number): void => {
    for (const c of kids.get(pid) ?? []) {
      if (seen.has(c.pid)) continue; // ps 表理论上无环；防坏表递归到栈溢出
      seen.add(c.pid);
      members.push({ ...c, depth });
      walk(c.pid, depth + 1);
    }
  };
  const rootRow = live.find((r) => r.pid === rootPid) ?? null;
  // 领头已退（进程已被收）、表里却有一个活的 rootPid ⇒ 那是 pid 复用来的外人；它还自己当组长 ⇒ 组 <rootPid> 也是它的（内核在组 id 还有成员时
  // 不会复用这个 pid：我们的组此刻必然已空）—— 整棵都不认（5-2 review：从前「仍是本组组长」就当领头认，打到了外人的组）
  if (opts.leaderGone && rootRow?.pgid === rootPid) return { root: null, members: [] };
  const root = opts.leaderGone ? null : rootRow;
  if (!opts.leaderGone) walk(rootPid, 1);
  for (const r of live) {
    if (r.pgid !== rootPid || seen.has(r.pid)) continue;
    seen.add(r.pid);
    members.push({ ...r, depth: 1 });
    walk(r.pid, 2);
  }
  return { root, members };
}

/**
 * 杀树的目标（负数 = 进程组）：会话自己的组，加上树里每个另开了组的后代的那一组。只打这些组、不打别的 —— 会话是 detached 起的
 * （自成会话首领），后代的组要么是会话组本身、要么是后代自己 setsid / setpgid 建的，打不到会话之外的人。
 */
export function treeTargets(sessionPgid: number, members: readonly PsRow[]): number[] {
  const pgids = new Set<number>([sessionPgid]);
  for (const m of members) pgids.add(m.pgid);
  return [...pgids].map((g) => -g);
}

/**
 * 会话此刻该打的目标（按进程表的唯一拼法：proc 的信号与退出收尸、落账清扫、内部 CLI 的收尾都经这里）= `sessionTree` + `treeTargets`，
 * 只是树空了（领头不在、组里也没人）⇒ 空 —— 空组的 id 可能已被复用，不许盲打 `-pid`（5-2 review）。
 */
export function sessionTargets(rows: readonly PsRow[], pid: number, opts: { leaderGone?: boolean } = {}): number[] {
  const { root, members } = sessionTree(rows, pid, opts);
  return root || members.length ? treeTargets(pid, members) : [];
}

/** 读一次整张进程表；ps 起不来 / 超时 ⇒ null（调用方退回只打会话自己的组）。异步：接入端一个事件循环扛着所有会话。 */
export function readProcessTable(): Promise<PsRow[] | null> {
  return new Promise((done) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,rss=,time=,command="], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => done(err ? null : parsePsTable(String(stdout))));
  });
}

const MONTHS: Readonly<Record<string, number>> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/**
 * `ps -o pid=,lstart=`（`LC_ALL=C TZ=UTC` 下跑）的输出 → pid → 进程启动时刻（epoch ms，秒精度）。纯函数，proc-smoke 直验。
 * lstart 两家 ps 同形：`Tue Sep 29 10:00:00 2026`。解析不了的行跳过。
 */
export function parseStartTimes(text: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/.exec(line);
    const month = m ? MONTHS[m[2]!] : undefined;
    if (!m || month === undefined) continue;
    out.set(Number(m[1]), Date.UTC(Number(m[7]), month, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
  }
  return out;
}

/**
 * 进程启动时刻（OS 给的，1-3 会话落账验身用：pid 可以复用，pid + 启动时刻不会）。`pids` 空 ⇒ 全表。ps 起不来 ⇒ 空表。
 * `-p` 里有已经没了的 pid 时 ps 以非零退出、但照样把其余的打出来 —— 以输出为准。
 */
export function readStartTimes(pids: readonly number[] = []): Promise<Map<number, number>> {
  const args = pids.length ? ["-o", "pid=,lstart=", "-p", pids.join(",")] : ["-A", "-o", "pid=,lstart="];
  return new Promise((done) => {
    execFile("ps", args, { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }, (_err, stdout) => done(parseStartTimes(String(stdout ?? ""))));
  });
}

/** 同步读进程表：只给接入端退出那一刻用（exit 回调里不能 await）。读不到 ⇒ null。 */
export function readProcessTableSync(): PsRow[] | null {
  try {
    return parsePsTable(execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,rss=,time=,command="], { encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

/** TERM 之后等多久补 KILL（协议 §4.1：杀树模型不变）：会话（proc.ts）与内部子进程（internal-spawn.ts）同一个数，住在这个叶子模块里（两边都 import 它，彼此不 import）。 */
export const KILL_ESCALATION_MS = 5_000;

/** seatSignal 的同步版（接入端退出那一刻用）：以席位身份起的走 `sudo -n -u … kill`，否则本进程发。送达 ⇒ true。 */
export function seatSignalSync(user: string | null, target: number, signal: NodeJS.Signals): boolean {
  try {
    if (!user) process.kill(target, signal);
    else execFileSync("sudo", ["-n", "-u", user, "--", "kill", "-s", signal.replace(/^SIG/, ""), "--", String(target)], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/** 进程（正数）/ 进程组（负数）还在吗：本进程问得到（EPERM 也算在）。以别的身份起的问不到时由调用方按「在」处理。 */
export function targetAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 给会话发信号（从前 exec.ts 的 `seatKillAs`）：以席位身份起的 ⇒ `sudo -n -u <user> kill -s SIG -- <target>`；否则本进程 kill。
 * `target` 负数 = 进程组。返回是否送达（ESRCH / EPERM / sudo 非零都收成 false）。异步：接入端一个事件循环扛着所有会话的流，
 * 不能像 Studio 那样 execFileSync 堵 5 秒。「发之前留痕」由调用方负责（proc.ts）。
 */
export function seatSignal(user: string | null, target: number, signal: NodeJS.Signals): Promise<boolean> {
  return seatSignalErrno(user, target, signal).then((errno) => errno === null);
}

/**
 * seatSignal 带死因的那一版：送达 ⇒ null，否则 errno 名。「目标已经不在」（`ESRCH`，无害）与「没权限发」（`EPERM`，按单元 uid 的形态下是真问题）
 * 在 `kill not delivered` 那一行里要分得开。本进程发的取 `process.kill` 抛的 code；经 sudo 发的读 stderr：kill 自己的报错按 strerror 文案认，
 * sudo 拒了（`sudo:` 开头，不随 locale 变）⇒ `ESUDO`，sudo 起不来 ⇒ 它的 code，超时 ⇒ `ETIMEDOUT`；文案认不出时本进程问一次目标还在不在
 *（不在就是 ESRCH，这一问不看身份），仍认不出 ⇒ `EUNKNOWN`。
 */
export function seatSignalErrno(user: string | null, target: number, signal: NodeJS.Signals): Promise<string | null> {
  if (!user) {
    try {
      process.kill(target, signal);
      return Promise.resolve(null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return Promise.resolve(typeof code === "string" && code ? code : "EUNKNOWN");
    }
  }
  return new Promise((done) => {
    execFile("sudo", ["-n", "-u", user, "--", "kill", "-s", signal.replace(/^SIG/, ""), "--", String(target)], { timeout: 5_000 }, (err, _stdout, stderr) => {
      if (!err) return done(null);
      const text = String(stderr ?? "");
      if (/no such process/i.test(text)) return done("ESRCH");
      if (/not permitted/i.test(text)) return done("EPERM");
      if (/^sudo:/m.test(text)) return done("ESUDO");
      if (typeof err.code === "string" && err.code) return done(err.code);
      if (err.killed) return done("ETIMEDOUT");
      done(targetAlive(target) ? "EUNKNOWN" : "ESRCH");
    });
  });
}
