import { assistantModelFor } from "@genkiai-studio/shared/models";
/**
 * CliStreamSession — bidirectional stream-json transport over Claude CLI.
 *
 * 移植自 GenkiAI src/intelligence/cli-stream-session.ts（行为逐一保留）：
 *   - 多轮免重启（stdin 连续投递 user turn）
 *   - 取消：stdin EOF → 全后代 PGID SIGTERM → SIGKILL 升级
 *   - ask_user / phase_gate 阻塞期间暂停 stdout 空转看门狗
 *   - bg 任务四事件对账（task_started/progress/updated/notification）
 *   - stderr 滚动尾部随错误上抛（resume 自愈判别依赖）
 * Studio 侧改动：logger/模型/时区走注入；支持 spawnOverride（mock 引擎回放）。
 */
import os from "node:os";
import type { ProcMember, ProcTreeEntry } from "@genkiai-studio/shared/agent-protocol";
import { unitFsFor, uploadsBase } from "../units/fs.js";
import { claudeMdExcludesFor, isolatedSeatSettings, prepareSeatSpawn, seatDataDir, SeatFileSet, seatEnvPaths, seatMachinePaths, seatRulePath, type SeatFile, type SeatSettingsIsolation, type SeatSpawnPaths } from "./seat-files.js";
import { seatDataDirDeny } from "../staff/acl.js";
import { libraryPolicy } from "../library/policy.js";
import { resolveProjectUploadsDir } from "../attachments.js";
import { cutHead, redactSecrets } from "@genkiai-studio/shared/redact";
// 1-3：这个文件不再有任何本机 pid / ps 代码 —— 杀树（proc.signal tree）、进程树读数（proc.stats）、外杀现场（proc.exit.survivors）
// 都在接入端算；Studio 只认会话（ch）。
import { killTenant, makeResumable, tenantSpawn, type TenantChild, type TenantPipedChild } from "./exec.js";
import { agentKilledBy } from "../agent-client/child.js";
import type { SeatJournal } from "./seat-journal.js";
import { AttachedSeat, PausedBudgets, type SeatReplay } from "./attached-seat.js";
import { activeClaudeAccountId, activeClaudeTokenIssuedAt, claudeTokenIssuedAtOf, noteClaudeTokenRejected, registerLiveSeat, unregisterLiveSeat, type SeatAccountPin } from "../cli-credentials.js";
import { resumeAttribution, type ResumeOrigin } from "./resume-origin.js";
import { isFableModel, noteClaudeQuotaObserved, windowsFromUnified } from "../claude-quota-observed.js";
import { noteTokenUsage, type LedgerChannel } from "../token-ledger.js";
import type { RunUsage } from "@genkiai-studio/shared/types";
import { isCliUsageLimitRejection, logCliUsageLimitRejection } from "../cli-usage.js";
import { createLogger, type Span } from "../log.js";
import { isRoutineCronClose, ROUTINE_CANCEL_REASONS } from "./routine.js";
import type { RebuildFacts } from "./rebuild-facts.js";
import type { CodexPluginInstallHost, PluginInstallContext } from "./codex-plugin-install.js";
import { cliExitFacts, cliExitForensics, describeCliExit, HeadTailBuffer, ServedIdentity } from "../cli-exit.js";
import { guardChildStdin } from "../child-stdin.js";
import { ASK_USER_MCP_HINT, BG_TASK_DISCIPLINE } from "./cli-constants.js";
import { diagnoseMcp, recheckMcp, type McpProblem } from "./mcp-health.js";
import { CLAUDE_BIN } from "./cli-version.js";
import { blockingWaitToolAvailable, classifyBlockedWait, cliBinIdentity, inTurnWaitDiscipline, reportToolSurface, type BlockedWaitKind } from "./tool-contract.js";
import { CLAUDE_CONTEXT_ENV, CONTEXT_BUDGET_PROMPT } from "./context-budget.js";
import { customTransportEnv, PLATFORM_CLAUDE_BASE_URL, platformBillingActive, platformSeatSecrets, providerOf } from "../model-config.js";

/** 租户绑的 seatSecrets ⊕ 平台额度的 key（后者只在 owner 选了平台额度时有）；两边都空 ⇒ undefined（与从前逐字相同的 spawn 参数）。 */
export function mergeSeatSecrets(bound: Record<string, string> | undefined, platform: Record<string, string> | null): Record<string, string> | undefined {
  if (!platform) return bound;
  return { ...(bound ?? {}), ...platform };
}
import { DEFAULT_WATCHDOG_EXTEND_MS, WatchdogHold, type WatchdogArbiter, type WatchdogKind } from "./watchdog-hold.js";

const log = createLogger("cli-stream");

// T53：二进制解析挪进 `cli-version.ts` 并从那里 import —— **体检的与 spawn 的必须是同一个**。
// 两边各 `which claude` 一次的话，"体检报的版本"与"实际跑的二进制"迟早会漂开。

/** 空转超时 — 一轮内 stdout 无活动则杀进程组。 */
// 45min：深夜 API 重试风暴期间 CLI 可静默很久（20min 实测误杀过 聊天引擎轮）；
// ask/gate 阻塞另有豁免（isHumanWaitTool），这里只兜"真挂死"
/** init 时还在连的 MCP server，隔多久复核一次（B9）。`genkiai-ask-user` 是现拉的 node 子进程，
 *  握手通常一两秒内完成；给到 8s 是留足慢机器/重负载的余量，再久就不该叫"还在连"了。 */
const MCP_RECHECK_DELAY_MS = 8_000;

/**
 * 一次性 Claude 轮次（anomaly triage / 会议纪要）的「一台 MCP 都不挂」参数。
 *
 * 这两轮是纯文本归纳/分诊，一个工具都不需要；但**不传 `--strict-mcp-config` 就不是"不挂"** ——
 * CLI 会把席位账号在 claude.ai 上连的连接器全部挂进固定前缀（与下面 spawnChild 那面旗同一个
 * 2026-09-19 deepcall 根因）。实测裸 `claude -p`：8 台连接器 / 105 个工具里 69 个 `mcp__*`；
 * 补上这三个参数后同机 0 台。空 config 的写法与 `skills/review/claude-runner.mjs` 同款。
 *
 * 放在**本文件**而不是 `cli-constants.ts`：`--mcp-config` 这个字面量全仓只许出现在这里 ——
 * `scripts/mcp-health-smoke.mjs` 的「阴性对照·真扫全树」钉着「携带者有且仅有 cli-session.ts、
 * 且每个携带者都接了 MCP init 诊断」。一次性轮次从这里 import 常量，不自己抄字面量。
 */
export const NO_MCP_CLI_ARGS: readonly string[] = ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
/**
 * R8-T3-1 · 一次性 Claude 轮次的 settings 隔离：user / project / local 三个 settings 源都不加载（席位写得到的 `.claude/settings*.json`、单元
 * CLAUDE_CONFIG_DIR/settings.json 里的 hooks / env 一律不吃），平台给的这份只有 `disableAllHooks`。常驻席位的同款在 spawnChild
 *（`--setting-sources ""` + 席位临时区里那份 `--settings`，seat-files.ts `isolatedSeatSettings`）。与 NO_MCP_CLI_ARGS 同理放在本文件：
 * `--settings` 字面量全仓只许出现在这里（tenant-fs-static ⑥），一次性轮次 import 常量。
 */
export const ISOLATED_SETTINGS_CLI_ARGS: readonly string[] = ["--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true })];
/**
 * T351 · 一次性 Claude 轮次要带权限规则时用（Teams 参会的会议大脑：只读工具 + 密钥文件拒读）：与 `ISOLATED_SETTINGS_CLI_ARGS` 同样三个 settings 源
 * 都不加载、hooks 全关，另把 `permissions`（allow / deny 规则，路径已经是工作机视角的）并进平台给的那一份。`--settings` 的字面量仍然只在本文件。
 */
export function isolatedSettingsCliArgs(permissions: { allow?: readonly string[]; deny?: readonly string[] }): string[] {
  return ["--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true, permissions: { allow: [...(permissions.allow ?? [])], deny: [...(permissions.deny ?? [])] } })];
}

/** R8-T3-3 · 本房的 uploads 分区（Studio 视角，数据目录 deny 的必需根）；没装 uploads 根 / 没有归属 / id 不成形 ⇒ 空。 */
function uploadsRoomOf(projectId: string | null | undefined): string[] {
  const root = uploadsBase();
  if (!root || !projectId) return [];
  try {
    return [resolveProjectUploadsDir(root, projectId)];
  } catch {
    return [];
  }
}
/**
 * 席位结构上用不上的 CLI 内置工具 —— 一律进 `--disallowedTools`，schema 不再占每个请求的固定前缀。
 *
 * 2026-09-20 实测（claude 2.1.274，席位 config dir，strict 空 MCP，`claude -p "ok"` 首请求输入）：
 * 全量 51,053 → 本名单 23,128 token。09-11→09-20 全席位 225 会话 / 14,177 次工具调用里，
 * 席位对它们的调用为 0（唯一例外 ReportFindings ×3，见下）。
 *  - Artifact* / DesignSync / RemoteTrigger：发布/同步到席位账号的 claude.ai，Studio 成员看不到；交付走 genkiai-attach / Preview。
 *  - Cron* / ScheduleWakeup：会话内存活，席位进程回收即丢；持久定时走 genkiai-cron / genkiai-notify。
 *  - PushNotification：终端桌面通知，headless 席位无终端；推送走 genkiai-notify。
 *  - EnterWorktree / ExitWorktree：切会话 cwd —— 席位 cwd 归宿主管（session 按 projectPath 绑定）。
 *  - ReportFindings：结果交给「宿主 UI」渲染且不许再出文本；Studio 不渲染它，发现会对用户不可见 —— 禁掉逼它走文本。
 * **刻意保留**：Workflow + Agent / SendMessage / ListAgents（多代理一族，Ethan 2026-09-20 要研究 Workflow 用法；
 * SendMessage / ListAgents 的**跨会话**一层由 childEnv 的 `CLAUDE_CODE_HARBOR_KITE=0` 关掉，只剩子代理之间，见那里）、
 * NotebookEdit、MCP resource 三件（matlab 的 guidelines:// 资源要用）—— 小、且真可能用到。
 * 只禁点名的：CLI 以后新增的工具默认仍可用。要恢复某个，删一行即可。
 */
export const UNUSED_BUILTIN_TOOLS: readonly string[] = [
  "Artifact", "ArtifactComments", "ArtifactData", "DesignSync", "RemoteTrigger",
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "PushNotification",
  "EnterWorktree", "ExitWorktree", "ReportFindings",
];
/** 复核请求多久没回执就放弃（**放弃 = 什么都不报**，见 scheduleMcpRecheck 的注释）。 */
const MCP_RECHECK_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45 * 60 * 1000;
/**
 * 2026-09-23 · **Claude CLI 自带的流看门狗**（二进制实读 2.1.280）与宿主静默预算的关系。
 *
 * CLI 对一条模型请求有自己的卡死自愈：连续 `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS` 没收到上游一个字节
 * （首字节同窗）→ 中止这条流 → **降级成非流式请求重发**（`streaming_fallback_began`），非流式请求
 * 的墙钟是 `API_TIMEOUT_MS`；再失败走重试层，重试会吐 `system/api_retry` 帧。健康 CLI 的其余时刻
 * 都有帧：思考期 `system/thinking_tokens` ≈1s 一帧、工具期 `tool_progress` 30s 一帧。所以合法的长静默
 * 只有两类：判卡死窗口 + 一次非流式重发（缺省 180s + 300s），与首字节升级重试窗（缺省 599s，前面有 api_retry 帧）。
 *
 * 事故（9-23 18:30–20:52，genkiai-main 对话席连杀 4 轮）：上游偶发「响应头到了、正文一个字节不来」，
 * CLI 的判卡死默认恰是 firstParty 180s（`kW=180000`），而对话席 / cron 席的宿主静默预算也是 180s ——
 * 两根表同一刻到点，宿主在 CLI 正要自愈的那一刻 SIGKILL，用户收「Studio 因 CLI 过长时间无响应而
 * 停止了此回复」，进程内上下文随之作废。短预算席位的宿主预算必须**严格大于**这段包络。
 *
 * 只作用于**短预算席位**（对话席 / cron 席），由 `claudeSeatSilenceWatch` 一处给出「注入的 env + 按同一组数推导的
 * 预算」（缺省 12min）；引擎 / staff 席（45min 默认预算）的 spawn env 一格不碰（review @ 9-23：通用 spawn 路径硬钉会
 * 盖掉部署者设的 `API_TIMEOUT_MS`，慢端点在 5 分钟被中止）。
 */
const CLI_STREAM_STALL_MS = 180_000;
/** `ipr()`：非流式重发的请求超时，`API_TIMEOUT_MS` 读不出真值（缺省 / 0 / 读不成数）时的缺省。 */
const CLI_NONSTREAMING_FALLBACK_MS = 300_000;
/** CLI 把判卡死窗口、首字节窗夹在 [10s, 30min]；`CLAUDE_STREAM_IDLE_TIMEOUT_MS` 路径另有 300s 下限（二进制 `xwt()`）。 */
const CLI_STREAM_STALL_CLAMP = { min: 10_000, max: 1_800_000, legacyFloor: 300_000 } as const;
/** `HVe(API_TIMEOUT_MS, 600000)`：SDK 请求超时与首字节窗封顶共用；首字节窗不封顶时升级重试窗的底数也是它（`vmo`）。 */
const CLI_API_TIMEOUT_DEFAULT_MS = 600_000;
/** 首字节窗随请求体变长：`T = ceil(bytes/32768)*1000`。请求体上限 = API 单请求 32MB（CLI 里 `HIt=33554432`），
 *  再大 API 当场 413，不会有这段等待 —— 所以 T 最多 1024s，这是不依赖请求体实测的硬上界。 */
const CLI_FIRST_BYTE_BODY_MAX_MS = Math.ceil(33_554_432 / 32_768) * 1000;
const SEAT_SILENCE_MARGIN_MS = 120_000;

// CLI 读这几根 env 的两个解析器（2.1.280 原样照搬：部署者写成 "9e5" / "900,000" 时我们得读出同一个数）。
const CLI_SCI_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const CLI_THOUSANDS_RE = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/;
const CLI_THOUSANDS_SEP_RE = /[_,\u00A0\u202F ]/g;
/** `lc()`：API_TIMEOUT_MS / CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS 的读法（科学计数 / 千分位 / parseInt，读不出 = NaN）。 */
function cliParseInt(raw: string): number {
  const t = raw.trim();
  if (t.length <= 32) {
    if (CLI_SCI_RE.test(t)) {
      const n = Number(t);
      return Number.isInteger(n) ? n : NaN;
    }
    if (CLI_THOUSANDS_RE.test(t)) return parseInt(t.replace(CLI_THOUSANDS_SEP_RE, ""), 10);
  }
  return parseInt(t, 10);
}
/** `AH()`：两根流超时的读法（Number()，不行再认千分位）。 */
function cliNumber(raw: string): number {
  const n = Number(raw);
  if (!Number.isNaN(n)) return n;
  const t = raw.trim();
  return t.length <= 32 && CLI_THOUSANDS_RE.test(t) ? parseInt(t.replace(CLI_THOUSANDS_SEP_RE, ""), 10) : NaN;
}
const clampCliWindow = (ms: number): number => Math.min(Math.max(ms, CLI_STREAM_STALL_CLAMP.min), CLI_STREAM_STALL_CLAMP.max);

/**
 * 短预算席位（对话席 / cron 席的 Claude 流）的静默看门狗：`env` 并进该席 extraEnv，`idleTimeoutMs` 交给会话。
 *
 * - **部署者设了的一律原样透传，一个字不改写**（含 `0`、负数、读不出的串 —— review @ 9-23）。
 * - **只注入一根**：两根流超时都没给出有效正值、且字节超时没设时注入 `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=180000`
 *   —— 否则判卡死窗口吃 GrowthBook 远端开关 `tengu_byte_stream_idle_timeout_ms`（非 firstParty 缺省 300s），包络会在
 *   我们一行没改的情况下漂出预算。值即 CLI 当前 firstParty 默认。`API_TIMEOUT_MS` 不注入：它的缺省写死在 CLI 里、
 *   不吃远端开关，注入只会改 CLI 行为（SDK 超时 600s→300s）换两分钟预算，不值。
 * - **预算 = 按 CLI 真实语义算出的最长无帧窗口 + 2min**（`envelopeMs` 一并返回，冒烟按它推时钟）：
 *   ① 流判卡死 S + 一次非流式重发（`ipr()`：`lc(v)` 为正才用它，否则 300s）；
 *   ② 首字节（与①之间隔着 api_retry 帧）：`A=HVe(v,600000)`。A>0 时首窗、升级重试窗都被 `D=A-1s` 封顶（D<10s 时首字节
 *      看门狗不挂，等响应头的是 SDK 超时 A 本身）⇒ ≤ A。A≤0 时 CLI 首字节代码的本意是不封顶：升级重试窗 =
 *      `max(RW, 600s) + T`（RW = `CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS`，缺省同 S；T ≤ 1024s）。**实测 2.1.280**：A≤0 时 SDK
 *      每个请求 `setTimeout(abort, 0)` 当场超时，api_retry 退避 10 次后 "Request timed out"，这段窗口根本打不开 ——
 *      预算仍按本意给上界，CLI 哪天把 0 修成真·不设上限也不抢跑。
 *   部署者的值若让 CLI 落回 GrowthBook（字节超时给了 0 / 读不出），判卡死窗口不可知 → 按夹取上限 30min 算，宁晚判死不误杀。
 *   预算超过 30min 时（只有上面两种部署者配置会），先到点的是 B26 停滞看门狗（各席同值 30min），那是另一道闸。
 */
export function claudeSeatSilenceWatch(env: NodeJS.ProcessEnv = process.env): { idleTimeoutMs: number; envelopeMs: number; env: Record<string, string> } {
  const given = (key: string): string | undefined => {
    const v = env[key];
    return v !== undefined && v.trim() !== "" ? v : undefined;
  };
  const inject: Record<string, string> = {};

  // 判卡死窗口 S（`EW()`）：字节超时正值优先 → 旧流超时正值（300s 下限）→ 都没有 = GrowthBook（我们注入则可知）
  const byteRaw = given("CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS");
  const legacyRaw = given("CLAUDE_STREAM_IDLE_TIMEOUT_MS");
  const byteMs = byteRaw !== undefined ? cliNumber(byteRaw) : NaN;
  const legacyMs = legacyRaw !== undefined ? cliNumber(legacyRaw) : NaN;
  let stallMs: number;
  if (Number.isFinite(byteMs) && byteMs > 0) stallMs = byteMs;
  else if (legacyMs > 0) stallMs = Math.max(legacyMs, CLI_STREAM_STALL_CLAMP.legacyFloor);
  else if (byteRaw === undefined) {
    inject["CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS"] = String(CLI_STREAM_STALL_MS);
    stallMs = CLI_STREAM_STALL_MS;
  } else stallMs = CLI_STREAM_STALL_CLAMP.max; // 部署者给了读不成正值的字节超时 → CLI 落回 GrowthBook，不可知
  stallMs = clampCliWindow(stallMs);

  const apiRaw = given("API_TIMEOUT_MS");
  const apiParsed = apiRaw !== undefined ? cliParseInt(apiRaw) : NaN;
  const nonStreamingMs = apiParsed > 0 ? apiParsed : CLI_NONSTREAMING_FALLBACK_MS; // `ipr()`（负值 SDK 当场超时，按缺省算更稳）
  const apiTimeoutMs = Number.isNaN(apiParsed) ? CLI_API_TIMEOUT_DEFAULT_MS : apiParsed; // `HVe(v, 600000)`
  let firstByteMs = apiTimeoutMs;
  if (apiTimeoutMs <= 0) {
    // `RW()`：CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS 按 `D.int({min:1})` 读（lc、有限、≥1），夹 [10s, 30min]；缺省 = 判卡死窗口
    const fbRaw = env["CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS"];
    const fbParsed = fbRaw !== undefined ? cliParseInt(fbRaw) : NaN;
    const rwMs = Number.isFinite(fbParsed) && fbParsed >= 1 ? clampCliWindow(fbParsed) : stallMs;
    firstByteMs = Math.max(rwMs, CLI_API_TIMEOUT_DEFAULT_MS) + CLI_FIRST_BYTE_BODY_MAX_MS;
  }
  const envelopeMs = Math.max(stallMs + nonStreamingMs, firstByteMs);
  return { idleTimeoutMs: envelopeMs + SEAT_SILENCE_MARGIN_MS, envelopeMs, env: inject };
}
/** B26 · 前台轮停滞看门狗默认阈值：连续这么久没有**实质进展**判停滞杀轮。
 *  实质进展 ≠ raw stdout（Smallville 事故：TaskOutput 阻塞死等循环每 10min 一发超时回执，
 *  把 45min 空转看门狗永续命、run 挂 2h24m）——文本增量/非阻塞工具活动/bg 任务帧/人等窗口
 *  才算。30min 取值：> 单发 TaskOutput 最大阻塞（10min）的两倍，一次真等待不会误杀；
 *  ask/gate 人等另有豁免（人可以想多久答多久）。 */
const DEFAULT_STALL_TIMEOUT_MS = 30 * 60 * 1000;
/** B26 · 阻塞等待类调用：调用、其回执、**以及它自己的任务帧**都只是「还在等」的心跳，不是进展。
 *  判据住在 `tool-contract.ts` 的 `classifyBlockedWait`（2026-09-21：CC 2.1.277 摘除 TaskOutput 后，等待改成
 *  前台 Bash 轮询 / Read 后台任务的 .output —— 2.1.278 隔离实测的形状与分类判据都写在那个文件头）。 */
/** T250 · 后台任务 `.output` 文件的轮询间隔（只在 `bgOutputProgress` 席位上起）：一次 statSync，远低于 30min 阈值。
 *  `STUDIO_BG_OUTPUT_POLL_MS` 只给冒烟缩秒（与 STUDIO_STALL_MS 同一口径）。 */
const BG_OUTPUT_POLL_MS = (() => {
  const v = Number(process.env["STUDIO_BG_OUTPUT_POLL_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 20_000;
})();
/** T250 · `STUDIO_STALL_MS` 全局覆盖口（冒烟缩秒用）：无效/未设 ⇒ undefined（席位沿用 DEFAULT_STALL_TIMEOUT_MS）。
 *  engine 席在 project-session 里另有一份同义读法（那里的 30min 默认与 chat 席一样不动）。 */
export function stallTimeoutOverrideMs(): number | undefined {
  const v = Number(process.env["STUDIO_STALL_MS"]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}
/** T267 · `noteProgress` 里**宿主自己记的**那几种：起轮、轮内并入新消息、人等收线（宿主腿）。它们照旧重置停滞计时，
 *  但不是 CLI 在动 —— 看门狗到点的裁决在场时，不能凭它们判「CLI 恢复了」把卡撤掉。 */
const HOST_ORIGINATED_PROGRESS: ReadonlySet<string> = new Set(["turn-start", "mid-turn-append", "ask-closed"]);
/** cancel() 关 stdin 后给 CLI 的体面退出窗口。 */
const CANCEL_GRACE_MS = 1000;
/** T66 · ready 慢行阈值：超过才随行 breakdown。默认 5s；STUDIO_READY_SLOW_MS 测试可缩。
 *  每次 spawn 时读 env（非模块级快照），冒烟能在进程内翻转快/慢两局。 */
const DEFAULT_READY_SLOW_MS = 5000;
/** Claude/Codex 两席共用同一条慢 ready 阈值合同（T66/T70）。 */
export function readySlowMs(): number {
  const v = Number(process.env["STUDIO_READY_SLOW_MS"]);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_READY_SLOW_MS;
}
/** 轮外（out-of-turn）序列静默超时：自最后一个轮外事件起静默超过此值 = CLI 死在
 *  self-turn 中途（result 永不来）。轮外在途参与引擎串行化（isBusy/等锁），不设
 *  backstop 会让引擎永锁。与前台 idle 看门狗同哲学（45min）：只兜真挂死——轮外
 *  工具一跑几分钟的静默是常态（xcodebuild 等），短阈值必误杀。触发 = 判死 = 杀流
 *  （cancel → close → cleanup 完整收尾链），绝不裸清旗留活流——活流的迟到事件会
 *  混进下一个前台轮（review#2 major①）。 */
const OUT_OF_TURN_STALL_MS = 45 * 60 * 1000;

/** T233 · ready 慢到要**当场**告警的阈值：readyMs 超过就打一条 WARN（不等关闭行）。缺省 10s；STUDIO_READY_WARN_MS 仅供冒烟缩短。 */
function readyWarnMs(): number {
  const v = Number(process.env["STUDIO_READY_WARN_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 10_000;
}

/** T233 · 在跑的 CLI 会话（spawn 起、close 止）—— 慢 ready WARN 里的 `runningCli`：同一时刻起了几个才能解释"机器忙不忙"。 */
const liveSessions = new Set<object>();

/** T233 · WARN 行上进程树最多显示几条（只是显示截断；「最深一条」的选取在截断**之前**，见 treeSnapshot + deepestProcess）。 */
export const PROCESS_TREE_DISPLAY_LIMIT = 12;

/**
 * T233 / T250 · 判死那一刻的进程树（会话领头的全部后代：pid + 命令行摘要 + depth，不截断 —— 最深一条要从全树里选）。
 * 1-3 起由接入端在工作机上算（`proc.stats`），这里只做摘要；拿不到（接入端没声明能力 / 超时 / 已退）⇒ 空树，如实空着不编。
 */
export async function treeSnapshot(child: TenantChild | null | undefined): Promise<Array<{ pid: number; cmd: string; depth: number }>> {
  const stats = child ? await child.stats().catch(() => null) : null;
  return (stats?.children ?? []).map((c: ProcTreeEntry) => ({ pid: c.pid, cmd: summarizeCmdline(c.cmd), depth: c.depth }));
}

/**
 * 2026-09-23 · 死者行的现场：根进程已死、后代已被 init 收养，但同组的后代还在跑 ——「它死时还有谁在跑」。1-3 起这份名单由接入端在
 * 领头进程收尾那一刻拍（`proc.exit.survivors`，只在我方没发信号的死法上拍），这里只做摘要与截断（≤12 条，与 stall WARN 同形）。
 */
export function survivorsOf(members: readonly ProcMember[] | undefined, limit = PROCESS_TREE_DISPLAY_LIMIT): Array<{ pid: number; cmd: string }> {
  return (members ?? []).slice(0, limit).map((m) => ({ pid: m.pid, cmd: summarizeCmdline(m.cmd) }));
}

/** T250 · 进程树快照里**最深**的一条（同深取最后一条 —— 后起的叶子通常是当下在跑的那一步）；空树 ⇒ null。 */
export function deepestProcess(tree: ReadonlyArray<{ pid: number; cmd: string; depth: number }>): { pid: number; cmd: string; depth: number } | null {
  let best: { pid: number; cmd: string; depth: number } | null = null;
  for (const p of tree) if (!best || p.depth >= best.depth) best = p;
  return best;
}

/**
 * T263 · CLI 的 scratchpad 前缀 `<seat tmp 根>/claude-<uid>/<项目路径名>/<sessionId>/scratchpad`（主站一段 ~120 字）。
 * seat 的 Bash 惯例是先 `S=<scratchpad>;` 再跑命令 —— 截断预算按字算，不折叠时 80 字在命令本体之前就用完了
 *（x13be-1/-2 两条外杀行的 lastTool.input 一字不差地停在 `…-Users-genkiai-COD`）。根可能是 `<repo>-seat-tmp`、
 * 租户机显式的 STUDIO_SEAT_TMP_ROOT 或 os.tmpdir()，所以只认 CLI 自己拼的那截尾巴：根是什么都折得掉，换主机也不回退。
 */
const SCRATCH_PATH_RE = /(?:\/[^\s"'/]+)*\/claude-\d+\/[^\s"'/]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/scratchpad/g;
export function foldScratchPaths(text: string): string {
  return text.replace(SCRATCH_PATH_RE, () => "$SCRATCH");
}

/** T233 · stall WARN 上 `lastTool.input` / 进程树 `cmd` 的显示上限。 */
export const TOOL_INPUT_SUMMARY_MAX = 80;
/** T263 · unattributed 死者行的 `lastTool.input` 上限：这一格要答「谁杀的」，看的正是命令本体，80 字不够。 */
export const TOOL_INPUT_FORENSICS_MAX = 300;
/** 只扫前这么多字再折叠/脱敏：Write 的整份文件 JSON 化后没有空白断开，斜杠一多折叠正则就退化成平方级，而结果本来只留 ≤300 字。
 *  切法是 shared `cutHead`，不是 `slice`：切点落在一串中间时那一串不进结果 —— 压空白之后前文可能缩到很短，半截 JWT 会露在摘要开头。 */
const TOOL_INPUT_SCAN_MAX = 4096;

/** T263 · 进程树 `cmd`（死者行 childPids / stall WARN childPids、deepestChild）：同一套先折再截 ——
 *  `node --import <scratchpad>/register-hook.mjs …` 这类子进程的命令行，原来 80 字也全是路径。 */
export function summarizeCmdline(cmd: string): string {
  return redactSecrets(foldScratchPaths(cutHead(cmd, TOOL_INPUT_SCAN_MAX))).slice(0, TOOL_INPUT_SUMMARY_MAX);
}

/** T233 · 工具调用参数摘要（脱敏；T263 起先折 scratchpad 前缀再截）—— stall WARN / 死者行上的 `lastTool.input`。 */
export function summarizeToolInput(input: unknown, max = TOOL_INPUT_SUMMARY_MAX): string {
  let text = "";
  try {
    text = typeof input === "string" ? input : JSON.stringify(input ?? null) ?? "";
  } catch {
    text = String(input);
  }
  return redactSecrets(foldScratchPaths(cutHead(text, TOOL_INPUT_SCAN_MAX))).replace(/\s+/g, " ").slice(0, max);
}

/** T233 · 关停事实（cron 席收尾行的 reason 由它定）：`killedBy` 在判死/取消那一刻就有，exitKind/code 在进程真退出后才有。 */
export interface CloseFacts {
  killedBy: "idle" | "cancel" | "stall" | null;
  exitKind: string | null;
  code: number | null;
  signal: string | null;
  /** T250 · 停滞判死那一刻的现场（只在 killedBy:"stall" 时有）：最后一次工具名 + 进程树最深一条命令。
   *  cron 席把它挂到 `cron task turn end` 的 stalled 行上，值班不必再去 err.log 对同秒的 WARN。 */
  stall?: { lastTool: string | null; deepestChild: string | null };
}

/** 人等类工具：CLI 会阻塞到人回复为止 —— 空转 / 停滞看门狗都要暂停。ask_user / phase_gate 之外，
 *  2026-09-17 review #15 加上 genkiai-staff 的三张主人卡（staff_link_projects / staff_unlink_project /
 *  staff_create_project）：它们同样是阻塞 MCP 调用，主人斟酌 40 分钟不该被 30 分钟停滞判死。 */
export function isHumanWaitTool(name: string): boolean {
  if (!name.startsWith("mcp__")) return false;
  return (
    name.includes("ask_user") ||
    name.includes("phase_gate") ||
    name.includes("staff_link_projects") ||
    name.includes("staff_unlink_project") ||
    name.includes("staff_create_project")
  );
}

// ─── Types ─────────────────────────────────────────────────────────────────

export interface CliStreamCallbacks {
  onAssistantText?: (text: string) => void;
  /** 第三参 outOfTurn：true = 轮外（out-of-turn）序列里的工具活动——消费方不得用它
   *  驱动前台 turn 记账（此时闭包 turnId 是旧前台轮的）。省略/false = 轮内（codex 引擎
   *  单轮模式不传，天然轮内）。第五参 fromSubagent（2026-09-23）：true = Agent 子代理的调用
   *  （帧带 parent_tool_use_id）——消费方照常记账，只在展示上区分（子代理组紫条）。 */
  onToolUse?: (name: string, input: unknown, outOfTurn?: boolean, toolUseId?: string | null, fromSubagent?: boolean) => void;
  /** Raw provider result paired to onToolUse by protocol id; used by T81's host-owned evidence ledger. */
  onToolResult?: (toolUseId: string | null, output: unknown, isError: boolean, outOfTurn?: boolean) => void;
  onSessionId?: (sessionId: string) => void;
  onStderr?: (text: string) => void;
  /** init 帧暴露出来的 MCP 问题（被 config 跳过 / 起不来 / CLI 压根没提它）。
   *  **只在真有问题时回调**，空数组不打扰 —— 正常会话一条噪音都不该产生。 */
  onMcpProblems?: (problems: McpProblem[]) => void;
  /** CLI 进入/退出等待用户工具阻塞（waiting=true 时 UI 应显示"等待用户"）。 */
  onAskUserStateChange?: (waiting: boolean) => void;
  onBackgroundTaskStart?: (taskId: string, description?: string, taskType?: string) => void;
  onBackgroundTaskOutputFile?: (taskId: string, outputFile: string) => void;
  /** `stopped` = 任务被停掉（CLI 2.1.293：TaskStop / 轮末收尾发 `task_updated{patch:{status:"killed"}}`、`task_notification{status:"stopped"}`）。 */
  onBackgroundTaskEnd?: (
    taskId: string,
    status: BgTaskEndStatus,
    description?: string,
    source?: "task_updated" | "task_notification",
  ) => void;
  onBackgroundTaskProgress?: (taskId: string, description?: string, usage?: { totalTokens?: number; toolUses?: number }) => void;
  /** 无 in-flight turn 时 CLI 自发的文本（bg 任务完成播报）。 */
  onPushAssistantText?: (text: string) => void;
  onOutOfTurnStart?: () => void;
  onOutOfTurnEnd?: () => void;
  /** 每条真实 assistant 消息的上下文占用（API usage 原值求和：input+cache_read+cache_creation+output）。 */
  onContextUsage?: (u: { model: string; contextTokens: number }) => void;
  /** result.modelUsage 携带的模型上下文窗口（真实窗口大小，如 200000）。 */
  onModelWindow?: (model: string, contextWindow: number) => void;
  /** CLI system/status 压缩播报（手动 /compact 与自动压缩共用）。 */
  onCompactStatus?: (st: { compacting: boolean; result?: "success" | "failed"; error?: string }) => void;
  /** 压缩落界事件（compact_boundary）：对话段 pre/post token 真实数。 */
  onCompactBoundary?: (b: { trigger?: string; preTokens?: number; postTokens?: number }) => void;
}

type CallbackKey = keyof CliStreamCallbacks;

/** T295 · 带 `--resume` 的会话在生命周期行上的归因格（`resumeAttribution`）：id 是哪个账号记下的、这次按哪个账号起、多久没确认过。不续 ⇒ 不带。 */
export function resumeLogFields(opts: Pick<CliStreamOptions, "resumeSessionId" | "resumeOrigin" | "seatAccount">, spawnedAs: string | null | undefined): Record<string, unknown> {
  if (!opts.resumeSessionId) return {};
  const account = opts.seatAccount ? opts.seatAccount.id : (spawnedAs ?? null);
  return resumeAttribution(opts.resumeOrigin ?? null, { account, unit: false });
}

/** T295 review #1 · 钉了账号的流：`tag.account` 显式给钉的那个（id null 也显式交 null —— 接入端当没给），`tenantSpawn` 不再另读镜像。 */
export function pinnedSpawnTag(tag: Record<string, unknown> | undefined, pin: SeatAccountPin | undefined): Record<string, unknown> | undefined {
  if (!pin) return tag;
  return { ...(tag ?? {}), account: pin.id ? { provider: pin.provider, id: pin.id } : null };
}

export interface CliStreamOptions {
  /** 工作目录（**Studio 视角**的路径）：spawn 时经 `machinePathFor` 换成工作机上的机器路径（1-8），调用方不自己换。 */
  cwd?: string;
  systemPrompt?: string;
  /** Opt in for project Chat/engine streams; does not rewrite stored provider transcripts. */
  boundedContext?: boolean;
  /** `--add-dir`（Studio 视角的路径）：同 cwd，spawn 时逐个换成机器路径。 */
  addDirs?: string[];
  resumeSessionId?: string;
  effort?: string;
  /** `--mcp-config` 的**全文**（engine/mcp-config.ts `mcpConfigJson` 渲染）：spawn 前经接入端写进席位自己的临时区，CLI 拿到的是
   *  工作机上的路径（1-8，engine/seat-files.ts）—— 从前是 Studio 数据目录里一份共享文件的路径。 */
  mcpConfig?: string;
  /** 我们通过 `--mcp-config` 传进去、**期望 CLI 真的挂上**的那几台 server
   *  （事实源是 `mcp-config.ts` 的 `expectedMcpServers`，不在这里另列一份）。
   *  不给 = 不做健康检查：没有期望就无所谓缺席。 */
  expectedMcpServers?: readonly string[];
  model?: string;
  idleTimeoutMs?: number;
  /** B26 · 前台轮停滞阈值（进展语义看门狗）。缺省 = DEFAULT_STALL_TIMEOUT_MS（30min）；
   *  ≤0 = 禁用（冒烟用 STUDIO_STALL_MS 缩到秒级）。 */
  stallTimeoutMs?: number;
  /** T250 · 后台任务的**真实产出**算实质进展（席位 opt-in，默认关）：run_in_background Bash 的
   *  `.output` 文件（回执里抠出的路径）在阻塞等待期间**有新增字节 / mtime 前进**即 noteProgress —— 这正是
   *  席位系统提示里承诺的「宿主按 .output mtime 监控后台任务」（cli-constants），此前只有声明没有消费方。
   *  Smallville 形状（TaskOutput 死等一个**没在吐东西**的任务）照样判死：文件不长就不续命。
   *  只有 cron 席开它（夜巡 sweep 逐条流出结果）；chat 席 / 引擎席保持 B26 原判，30min 默认值不动。 */
  bgOutputProgress?: boolean;
  /** 首进展看门狗（席位 opt-in，缺省关）：turn 投递后这么久内没有任何 init 之外的事件 → reject 本轮并杀树。
   *  没有席位开它 —— 引擎席的 Design 轮与 Dev 轮一样，只有静默 / 停滞看门狗；冒烟拿它让不出事件的轮快速失败。 */
  firstProgressTimeoutMs?: number;
  /** T267 · 静默 / 停滞看门狗**到点时的裁决口**（席位 opt-in，见 `watchdog-hold.ts`）。不给 = 老行为，到点当场判死
   *  （引擎 / staff / 定时任务席）。给了 ⇒ 到点不杀：两根计时器停摆，问席位「再等一个窗口」还是「中止」；等裁决期间
   *  CLI 自己恢复（静默那根看输出字节，停滞那根看 CLI 侧的实质进展）就撤回这一问、按正常预算重新上岗。
   *  只有对话席给（到点弹卡，Ethan 2026-09-28）。 */
  onWatchdogExpiry?: WatchdogArbiter;
  /** T267 · 裁决为「再等」时的延时窗口，缺省 10 分钟。 */
  watchdogExtendMs?: number;
  bypassPermissions?: boolean;
  /** 生成的权限文件的**全文**：spawn 前与 `mcpConfig` 一起写进席位临时区，`--settings <机器路径>` 交给 CLI（bypass 与否都发；1-8 起
   *  不再是 Studio 数据目录里的路径）。2026-09-24 起四类席位同一种用法 —— **bypass + 只有 deny 的 settings**：
   *  - 引擎 / chat / cron 席的共享域 deny 文件（2026-09-17 Ethan 拍板直改，domains/seat.ts `domainSeatSettingsJson`）；
   *  - staff 席位的 deny 清单（staff/acl.ts `buildStaffAcl`：不可见项目 / 不可见域 / 别的席位目录 / 别的 uploads 分区 / dataDir 六工具
   *    deny，skills 与本房 uploads 写 deny）—— 2026-09-24 Ethan「白名单那套整个退役，先拉到和 project 席相同权限」，从前的
   *    `bypassPermissions=false + acceptEdits + allow 白名单（未列 fail-closed）` 退役。
   *  2026-09-17 实测 CLI 2.1.274 —— **deny 规则在一切模式下都生效，含 bypassPermissions**（Read 工具与 Bash cat
   *  都拦，Edit deny 拦 Write）；**allow 规则在 bypass 下无意义**（bypass 本来就全放行）。node/python 子进程
   *  读文件不在覆盖面内 —— 已知边界，写进文档。旧注释"bypass 会绕过 allow/deny 判权"只对 allow 成立。 */
  settings?: string;
  /** 路径型环境变量背后的文件（1-8）：`变量名 → 文件`，spawn 前写进席位临时区，变量值 = 工作机上的机器路径。今天只有 review CLI 的
   *  合并模型目录（`GENKIAI_MODEL_CATALOG_PATH`，project-settings.ts `reviewEnvFiles`）。 */
  envFiles?: Readonly<Record<string, SeatFile>>;
  /** 权限模式（bypassPermissions=false 时用）。2026-09-24 起生产四类席位都走 bypass，没有调用方再传它；保留给非 bypass 的
   *  实验 / 冒烟：headless `-p` 无交互，**不传任何 mode 时连 settings.allow 内的工具也会被拒**（无法弹确认 → 一律拒），
   *  `acceptEdits` 让 allow 真放行、deny 真拒、既不 allow 也不 deny 的路径 fail-closed 拒（真 CLI 三态实测）。 */
  permissionMode?: "acceptEdits" | "auto" | "manual" | "dontAsk" | "plan";
  /** Codex app-server 的显式沙箱覆写；Claude stream 忽略。Chat 只读降级必须用 read-only，
   *  不能退成 Codex 默认 workspace-write。 */
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  /** genkiai-ask-user 对当前座席实际暴露的工具；省略时保持引擎席 ask/gate/file_bug 阵容。 */
  mcpEnabledTools?: readonly string[];
  /** 2026-09-21 · 本席**按名字**依赖的工具，init 工具面对账用（`tool-contract.ts`）。只声明提示词 / 宿主逻辑真点名的：
   *  `promptNamedTools` = 提示词要求模型调用的内置工具；`mcpTools` = 本席 MCP 上的人等工具短名（MCP 的暴露按席位
   *  环境变量条件注册，所以**不声明就不对**，不从别的选项推断）。spawn 参数那部分（白名单 / 禁用名单 / bypass）会话自己知道。 */
  toolContract?: { promptNamedTools?: readonly string[]; mcpServer?: string; mcpTools?: readonly string[] };
  /**
   * **轮内追加门**（对话席换轨，2026-08-28）：允许在本会话自己的轮在途时经
   * `appendToCurrentTurn` 再写入一条 user 帧 —— CLI 2.1.245 实测（宿主真跑探针）：
   * 轮中 user 帧**并入当前轮**，恰一个 result、终稿覆盖追加内容。
   * 缺省关死。三个席位的构造点如今都开门（对话席 2026-08-28、staff 席 2026-08-30、引擎席 2026-09-16 ——
   * Ethan 拍板 DESIGN 等非 MAINTAIN 阶段的聊天轮也要能并入）；「追加永不注入 Auto-Run 轮」的负边界随之从
   * 构造点移到路由判据：`EngineChatRouter.canAbsorb` 只在**聊天起的前台轮**在途时写帧，Auto-Run / review /
   * gate 对账起的轮不登记在途轮，结构上仍收不到追加（`project-session.canAppendToTurn` 再按 lastTurnOrigin 兜一层）。
   */
  allowMidTurnUserInput?: boolean;
  /** `--tools`（内置工具白名单声明）。对话席只读降级轮用；对 MCP 工具是惰性的
   *  （真正的 MCP 闸是 allowedTools —— 见 chat 席 2.1.220 实测注释）。 */
  toolsWhitelist?: readonly string[];
  /** `--allowedTools`（MCP 工具的真正闸 + WebSearch/WebFetch 放行）。 */
  allowedTools?: readonly string[];
  /** 追加进 `--disallowedTools` 的额外条目（基线始终含 AskUserQuestion）。
   *  对话席传 phase_gate —— 阶段闸是引擎席的事，服务端也会 403，这里先断在源头。 */
  extraDisallowedTools?: readonly string[];
  sessionKey?: string;
  internalAskUrl?: string;
  timezone?: string;
  /** 额外注入子进程的环境变量（不进 prompt 文本；席位形态下过接入端的席位环境白名单，见 seatSecrets） */
  extraEnv?: Record<string, string>;
  /** audit @ 2deeb563 F2 · 额度拒绝的**归因 provider**（宿主按逻辑 provider 传）：缺省 `"claude"`（本传输就是 Claude CLI）；
   *  自建端点（custom）传 **`null`** —— 撞限文案只落日志、不进 `logCliUsageLimitRejection` 的 sink（切账号 / 重启自愈闸）。
   *  Codex 传输（CodexAppSession）忽略此项，自己归 codex。 */
  usageProvider?: "claude" | null;
  /**
   * T158 / review#1 F1 · **本 Space 自己绑的凭据**。与 `extraEnv` 的区别是它走的通道不同：
   * `extraEnv` 并进 `childEnv`，而 `childEnv` 在席位形态下要过接入端的席位环境白名单（seat.ts `SEAT_ENV_ALLOW`）
   *（`CLOUDFLARE_API_TOKEN` 这类不在名单里的名字会被原地剥掉）。这里的每一项是**指名放行**到席位的 ——
   * 名字再像平台凭据也不影响，因为提供者已经证明了它属于这个租户。
   */
  seatSecrets?: Record<string, string>;
  /** 2026-09-10 · Codex 插件安装的宿主确认通道（只有 CodexAppSession 消费；claude 席忽略）：
   *  不给 ⇒ 老行为，`tool_suggestion` elicitation 一律 cancel（席位拿到 user_confirmed:false）。 */
  pluginHost?: CodexPluginInstallHost;
  /** 发起插件确认的席位：引擎、主聊天或项目定时席。缺省为引擎。 */
  pluginHostSeat?: PluginInstallContext["seat"];
  /** 2026-09-10 AUDIT c0b3b7df #1 · 确认卡与留痕的**发起页**（elicitation 到达那一刻现取：引擎席 = 当轮 turnRoom、
   *  对话席 = 本轮锚定页、cron 席 = 任务页）。不给 / 回 null ⇒ 卡与留痕各回落缺省归页（可能不同页）。 */
  pluginHostRoom?: () => string | null;
  /** 2026-09-22 review · cron 席（定时任务）置真：插件安装的留痕（postNote）不推进未读对勾，与席位收尾回执同口径。 */
  pluginHostQuietUnread?: boolean;
  /** mock 引擎：用别的命令替换 claude（协议相同的回放脚本）。 */
  spawnOverride?: { command: string; args: string[] };
  /** 子进程 pid 生命周期钩子（spawn → pid，close → null）。只作诊断 / 冒烟取号 —— 1-3 起孤儿清扫不再按 pid（接入端的会话清单 +
   *  seat_sessions 落账，见 `journal`），这个号码是工作机上的，Studio 从不拿它发信号。 */
  onPidChange?: (pid: number | null) => void;
  /** 1-3 · 落账（引擎席给）：spawn 回来就用它开一本账（seat-journal）—— Studio 重启时这一轮不死，重启后按账接回。
   *  不给 = 不落账（对话席 / cron / staff：重启时它们的会话按无主收掉，与从前「重启即杀」同义）。 */
  /** 1-3 · 落账：spawn 回来当场开账。`spawn.billing` = 这只进程**定格**的计费源（2026-10-25：claude 席按 childEnv 里的网关端点判、codex 席按 provider 覆盖判），
   *  由会话在 spawn 那一刻算好交进来 —— 账上写的与进程手里的凭据永远是同一个决定（review#6：在 journal 回调里再读设置会有一拍的缝）。 */
  journal?: (child: TenantPipedChild, spawn: { billing: "platform" | null }) => SeatJournal;
  /** 1-3 · 进 `proc.spawn.tag`（接入端清单里带着）：重附只认 tag 与落账对得上的会话（威胁模型 S16）。引擎席给 `{kind:"engine", projectId}`。 */
  spawnTag?: Record<string, unknown>;
  /** T309 · 常规周期席（只有 cron 席给）⇒ `proc.spawn.routine`：接入端的 `session spawned` 与干净的树杀收尾落 debug，终局行是 `cron task turn end`。 */
  routineSeat?: boolean;
  /** T295 review #1 · 这只流的账号选择（建流时取一次，cli-credentials.ts `pinSeatAccount`）：spawn 的 `tag.account`、401 归属、活席位登记的
   *  凭据版本都用它 —— 与持有方据它定的续接与来处是同一个账号。续接的三席（引擎 / 对话 / staff）给；不给 ⇒ spawn 那一刻读镜像。 */
  seatAccount?: SeatAccountPin;
  /** T295 · `resumeSessionId` 的来处（持有方起流前读到 / 补上的）：生命周期行（起进程、收尾）据它带 `resumeAccountId` / `accountId` / `resumeAgeMs`。
   *  带了 `resumeSessionId` 却没给 ⇒ 这三格显式 null。 */
  resumeOrigin?: ResumeOrigin | null;
  /** 这条会话属于哪个项目（T57）。生命周期日志（spawn/ready/cancel/closed）都带上它 ——
   *  **`sessionId` 顶不了这个位**：它是 CLI 侧的会话号，CLI 还没上报就被杀时是 `null`
   *  （2026-08-06 事故原文：`cancel {pid:19622, sessionId:null}` + `CLI closed
   *  {sessionId:null, hadCurrentTurn:true}` —— 同一秒三个项目一起被杀，没有一列说得出谁是谁）。 */
  projectId?: string;
  /** 此刻在跑的那一轮（T57）。**打日志时才取**，不在构造时固化 —— 会话长活、跨多轮，
   *  构造时那个 turnId 到取消发生时早就过期了。没有在跑的轮时返回 null（日志里显式空值）。
   *
   *  **必填**（T186 review#1 F2，照 T66 `CancelReason` 的先例）：可选的时候，新增一个持有方
   *  忘了给、或某席被顺手删掉这一行，都照样编译照样绿，而代价是它的每一条退出行 `turnId`
   *  恒为 null —— 正是本 item 要根治的那个形状。必填让任何一个漏给的持有方**当场 tsc 红并
   *  指名文件**，这比任何事后扫描都准。构造签名也刻意不留 `= {}` 默认值：留了就等于给
   *  `new CliStreamSession()` 开一道绕过必填的后门。 */
  currentTurnId: () => string | null;
  /** T189 · **退出行的宿主补格**：`CLI closed` 是七模板里唯一留在默认通道的那条，
   *  被降级的六行的每一格都必须由它吃下（rubric R1 的"字段并集"）。传输层手上没有
   *  `fullAccess`/`provider`/`bgTasks`（T288 起连 `bgTaskList`）—— 那是对话席的事实，由宿主在关闭那一刻现取。
   *  引擎席不给（它没有这三格），退出行因此对两席都是"只增不减"。 */
  closeContext?: () => Record<string, unknown>;
  /** T329 · 看门狗到点 / 恢复两行的宿主补格（对话席给后台任务 `bgTasks` / `bgTaskList`）。**无副作用**、可反复调 ——
   *  与 `closeContext` 分开正是因为后者会封答卡账（`askTally.closeFields()`），到点时调它会让这一轮之后答的卡记不进账。 */
  sceneContext?: () => Record<string, unknown>;
  /** T186 · 这条会话此刻服务于编排的哪个相位（引擎席给；chat/staff 席没有编排相位，不给）。
   *  只进**退出行**：事故要能一行答完「哪个项目、哪一轮、哪个相位」。 */
  phaseOf?: () => string | null;
  callbacks?: CliStreamCallbacks;
}

/** 后台任务的终态（宿主口径）。`stopped` 收 CLI 的两种「被停掉」写法：`task_updated` 的 `killed`、`task_notification` 的 `stopped`。 */
export type BgTaskEndStatus = "completed" | "failed" | "stopped";

/** CLI 任务帧的 status → 宿主终态；非终态（running 等）⇒ null。 */
export function bgTaskEndStatus(status: unknown): BgTaskEndStatus | null {
  if (status === "completed" || status === "failed") return status;
  return status === "killed" || status === "stopped" ? "stopped" : null;
}

/** T359 · 一个 result 帧**自己**有没有调过模型：`duration_api_ms` 为 0 或缺席，且 `usage` 的各项 token 都是 0
 *  （`usage` 缺席或是空对象也算没有）。resume 自举的零轮 result 就是这样。不看 `modelUsage`：CLI 2.1.325 起
 *  它是整个会话的累计，带着真实模型名。 */
function resultUsedNoModel(event: Record<string, unknown>): boolean {
  const apiMs = event.duration_api_ms;
  if (typeof apiMs === "number" && apiMs > 0) return false;
  const usage = event.usage;
  if (!usage || typeof usage !== "object") return true;
  const u = usage as Record<string, unknown>;
  return ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].every((k) => typeof u[k] !== "number" || u[k] === 0);
}

/** ProjectSessionManager 只依赖这组会话能力；Claude stream 与 Codex app-server
 * 分别实现它，避免把 OpenAI 模型字符串误传给 Claude CLI。 */
/** T66 · cancel 发起方归因枚举。reason 是**必填参**（grade#2：可选+默认 unspecified 是
 *  fail-open——未被冒烟驱动的调用点退回裸 cancel(0) 照样编译照样绿；必填让任何裸调用
 *  直接 tsc 红，typecheck-gate 即守卫）。四类点名路径：user_stop / restart_shutdown /
 *  watchdog_stall / engine_switch；其余成员覆盖既有全部发起点。 */
export type CancelReason =
  | "user_stop"          // 用户点停（interrupt cause:"user"）
  | "restart_shutdown"   // 服务重启/退出收尾（shutdown）
  | "watchdog_stall"     // 停滞看门狗判死后的重试掐流（runTurn stall 分支）
  | "engine_switch"      // 切引擎/模型设置变更重建（applySettingsChange，含 defer 兑现）
  | "phase_change"       // phase 变更重建（applyPhaseChange，含 defer 兑现）
  | "new_conversation"   // New Chat 弃旧会话
  | "dispose"            // 项目删除/清场（interrupt cause:"dispose" / disposeProject）；Assistant 席收流也用它，四个来源由 `CancelFacts.disposeCause` 分（T357）
  | "resume_heal"        // 失效 resume 自愈：清 id 重开
  | "transient_retry"    // T62 error_during_execution 瞬时错误重试
  | "model_rebuild"      // 存活流模型身份与当前窗口不符 → 强制重建
  | "out_of_turn_stall"  // 轮外 self-turn 静默超时 backstop（armOutOfTurnIdle 杀流）
  | "seat_recycle"       // 对话席长活会话回收的**兜底名**（模型重建时旧流已死等）
  | "turn_end_bg_tasks"  // T197 · 轮末仍有 bg 任务在跑 ⇒ 立即回收（bg 不许跨轮存活）
  | "idle_ttl"           // T197 · 空转 TTL 到点回收 —— 与上一条从前共用 "seat_recycle"，
                         //        于是"这次是收摊还是闲置"在收尾行上逐字同形（本 item 的症状之一）
  | "bindings_rebuild"   // 2026-09-12 · 席位环境变更 → 下一轮前重建（共享域指纹 / 自建端点修订号）；名字来自已删的 Space Config 绑定（2026-09-24）
  | "adopted_retire"     // 1-3 · Studio 重启后接回的流跑完那一轮：spawn 时的指纹在上一个进程里、比不了 ⇒ 下一轮前换新进程
  | "adopted_unreplayable" // 1-3 review · 接回时那一轮已不能重放（落账超上限 / 缺段 / 落库连败）：这一轮按重启中断收尾，CLI 收掉
  | "deferred_reset";    // defer 兑现但原因缺载的兜底

/**
 * T318 · cancel 发起方随 reason 交下来的事实，原样并进这只进程的收尾行（`CLI closed` / `Codex app-server closed`）。
 * `rebuild`：model_rebuild / bindings_rebuild 时席位复用比对里**哪几格**变了（engine/rebuild-facts.ts 算）—— 从前那条比对折成一个布尔值，
 * 收尾行只剩 reason，四次 fresh 重起读不出原因（10-17 genkiai-main）。
 */
export interface CancelFacts {
  rebuild?: RebuildFacts;
  /**
   * T357 · Assistant 席（staff/seat.ts）收流的来源。四个来源的 reason 都是 `dispose`，从前收尾行上分不开：
   * `shutdown` = Studio 关停；`config` = 主人改了职责（applyConfig）；`rebuild` = 起轮时指纹不符或旧流已死；`removed` = 删席位 / 建席回滚。
   */
  disposeCause?: StaffDisposeCause;
  /** `rebuild`：指纹里翻了的格名（旧流已死 ⇒ `["dead"]`）；`config`：`["prompt"]`。 */
  changed?: string[];
  /** `config` / `removed`：操作人的 userId；系统路径（默认名迁移、建席回滚、删的途中）写 `"system"`。
   *  这一行不说在跑那一轮的结果：收流那一刻还不知道（回复要过滤、取消途中还会有输出、委托可能先超时）。
   *  结果由席位写的 `staff turn cut` 那一行给：轮落定、这只进程收尾之后才写（staff/seat.ts `emitTurnCut`）。 */
  by?: string;
}

export type StaffDisposeCause = "shutdown" | "config" | "rebuild" | "removed";

/** T318 · cancel 之后这么久还没有收尾行 ⇒ 恰一次 WARN `cancel not closed`：常规 reason 的 cancel 行是 debug，挂住的掐流从前在默认通道无痕。
 *  `STUDIO_CANCEL_NOT_CLOSED_MS` 是测试缝（冒烟压到几百毫秒），每次武装都读；生产不设。 */
export const CANCEL_NOT_CLOSED_MS = 60_000;
const cancelNotClosedMs = (): number => Number(process.env["STUDIO_CANCEL_NOT_CLOSED_MS"] ?? "") || CANCEL_NOT_CLOSED_MS;

/** T318 · 武装 cancel 的收尾看门狗（两种会话共用）：返回解除函数，收尾那一刻调。`fields` 打行时现取。 */
export function watchCancelClose(fields: () => Record<string, unknown>, ms: number = cancelNotClosedMs()): () => void {
  const at = Date.now();
  const timer = setTimeout(() => log.warn("cancel not closed", { ...fields(), waitedMs: Date.now() - at }), ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export interface EngineSession {
  readonly isAlive: boolean;
  /** 起进程的回执还在路上（见 CliStreamSession.isSpawning）；不实现按 false。 */
  readonly isSpawning?: boolean;
  readonly hasInflightTurn: boolean;
  readonly isWaitingOnAskUser: boolean;
  /** 轮外（out-of-turn）self-turn 在途：参与引擎串行化——新前台轮必须等它终结，
   *  否则旧 self-turn 的剩余事件会被归进新轮（review#1 major @ 124ba65）。
   *  codex app-server 无轮外概念，不实现（undefined 按 false）。 */
  readonly outOfTurnInFlight?: boolean;
  getSessionId(): string | null;
  /** T216 · 就绪读数（readyMs + 三段，ready 时定格）；不实现 = 该席收尾行不带冷启动格。 */
  readyStats?(): { readyMs: number | null; breakdown: Record<string, number> | null };
  /** T233 · 关停事实（killedBy 立即可读；exitKind/code 进程退出后可读）—— cron 席 turn end 的 reason 来源。 */
  closeFacts?(): CloseFacts;
  /** T357 · 收尾行上的四格（killedBy 取归因之后的）；还没收尾 ⇒ null。不实现的会话没有这份事实。 */
  exitFacts?(): { killedBy: string | null; exitKind: string | null; code: number | null; signal: string | null } | null;
  /** B41 · 宿主腿：ask-hub 的人等 open/close（可选——mock 引擎可不实现）。 */
  setExternalAskWaiting?(waiting: boolean): void;
  updateCallbacks(patch: Partial<CliStreamCallbacks>): void;
  sendMessage(prompt: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }>;
  sendCommand(command: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }>;
  /** `facts`（T318）：并进收尾行的事实（rebuild 时哪几格变了）。 */
  cancel(graceMs: number, reason: CancelReason, facts?: CancelFacts): Promise<void>;
  /** 1-3 · 立刻落一次账（优雅收摊、会话要留给下一个 Studio 接回时）；没有账的会话不实现 / 空转。 */
  checkpoint?(): void;
  /** 1-8 · 这只进程写进席位临时区的配置目录（Studio 视角）：引擎席落账的 tag 记它，接回的会话收尾时据此删。没写过 ⇒ null。 */
  readonly seatFilesDir?: string | null;
  /** 轮内追加门（可选能力）：本会话自己的轮在途时把一条 user 帧并入当前轮。
   *  只有构造时开了 `allowMidTurnUserInput` 的 CliStreamSession 真投递；
   *  未开门 / 轮不在途 / 流已死一律 false。 */
  appendToCurrentTurn?(text: string): boolean;
  /** Codex 的同轮追加需等待 turn/steer 回执；true 才表示目标轮确认接收。 */
  appendToCurrentTurnAsync?(text: string): Promise<boolean | "unknown">;
}

/** T261 · 一轮内 CLI 上游重试的**结构化账**：CLI 每次重试吐一帧
 *  `{"type":"system","subtype":"api_retry",attempt,max_retries,retry_delay_ms,error_status}`（生产实录
 *  2026-09-22 的 529 窗 10 帧）。从前这些帧只落 rawOutBuf（HeadTailBuffer 500/300），失败行的 err 尾部
 *  只露最后一帧、attempt 1–9 全在 `…[+N]…` 省略段。attempts 数帧、totalDelayMs 只加数字、statuses 只收
 *  数字 —— 抠不到的字段不计，一帧没见过就是 null（消费方缺列不落格，绝不造数）。 */
interface ApiRetryAccount {
  attempts: number;
  maxRetries: number | null;
  totalDelayMs: number;
  statuses: number[];
}

/** T261 · 顶层 `rate_limit_event` 帧里与失败归因相关的几格（本轮最近一帧；全是枚举/数字，
 *  redactSecrets 口径不变）。生产实录：rateLimitType:"five_hour" / overageStatus:"rejected" /
 *  overageDisabledReason:"out_of_credits" 从前只在 err 正文里，grep 聚不出来。 */
interface RateLimitFacts {
  status: string | null;
  rateLimitType: string | null;
  overageStatus: string | null;
  overageDisabledReason: string | null;
  resetsAt: number | null;
}

interface PendingTurn {
  resolve: (out: { text: string; sessionId?: string; usage?: RunUsage }) => void;
  reject: (err: Error) => void;
  assistantText: string;
  /** T261 · 本轮起点（sendTurn 建轮那一刻，Date.now()，与 spawnedAt 同钟）：result 帧终轮的
   *  reject 也要带 turnMs —— 从前只有 close 路径经 closeContext 现算，result 帧那条一律三格空。 */
  startedAt: number;
  /** T261 · 本轮 `system/api_retry` 帧的账（见 ApiRetryAccount）；本轮 `rate_limit_event` 的最近一帧。 */
  apiRetries: ApiRetryAccount | null;
  rateLimit: RateLimitFacts | null;
  /** 自上一条完整 assistant 事件以来，经 stream_event 部分增量已交付的文本长度
   *  （完整事件到达时只补投 slice(partial) 的余量，防止同一段文本双份进流）。 */
  partialDelivered: number;
  /** T64 · 本轮 token 累计（用量台账）。同一条 assistant 消息事件会重发两次 ——
   *  按 message.id 去重，只计一次；`<synthetic>` 帧（usage 全 0 的补帧）不计。 */
  usageIn: number;
  usageOut: number;
  /** usageIn 里的缓存读 / 缓存写（演示账号估费用，demo-user.ts） */
  usageCacheRead: number;
  usageCacheWrite: number;
  usageModel?: string;
  usageSeen: Set<string>;
  /** 本轮见过 tool_use 块（合成 bootstrap 守卫的负边界一格）：只有工具、零正文、空 result
   *  的**合法收声轮**（[mock:toolonly] / staff 纯工具轮）靠它免于被下面的守卫误扣。 */
  sawToolUse: boolean;
  /** 2026-08-30 Meng 报「staff 发消息 AI 不回」：`--resume` 一个「被杀时还有孤儿后台任务」
   *  的会话时，CLI（实测 2.1.245）开机自跑一个 bootstrap 轮（transcript 里
   *  "Continue from where you left off." → model:"<synthetic>" 的 "No response requested."
   *  ＋孤儿任务 task-notification），并把它的 **result 帧**吐进 stream——恰与我们刚写入的
   *  用户轮撞上：1:1 配对把用户轮当场空收（收声轮不落消息），几秒后的真答案沦为轮外输出
   *  被丢。此格 = 该合成 result 已被忽略过一次（只忽略一次：第二个同形 result 照旧终轮，
   *  防真·收声轮被无限扣押；彻底不来时停滞看门狗兜底 reject）。 */
  syntheticResultIgnored: boolean;
}

// ─── Implementation ────────────────────────────────────────────────────────

export class CliStreamSession implements EngineSession {
  /** B9 延迟复核：init 时还在连的那几台，等一会儿再用 `mcp_status` 查一次 */
  private mcpRecheckTimer?: NodeJS.Timeout;
  private mcpStatusReq?: { id: string; connecting: string[]; askedAt: number };
  private child: TenantPipedChild | null = null;
  /**
   * 1-3 · 与 codex 席共用的那一截（attached-seat.ts）：接线、按字节切行、落账（引擎席；ack 由它按落库进度发，轮起步 / 收尾各落一次）、
   * Studio 重启后的接回重放、链路两态。链路断着（`seat.transportDown`）时看门狗一律停表 —— 传输眨眼不许把席位判死（9/23 双枪事故）。
   */
  private readonly seat: AttachedSeat;
  /** 1-8 · 这只进程写进席位临时区的配置文件（spawn 前写、进程退出后删；接回的会话从落账 tag 里认回来）。 */
  private seatFiles: SeatFileSet | null = null;
  /** R8-T3-1 / R8-T3-3 · 这只进程 `--settings` 里平台并进去的那两样（spawn 前现算；热重载 settings 沿用同一份）。 */
  private isolation: SeatSettingsIsolation | null = null;
  /** 1-8 · 这只进程在工作机上的 cwd（spawn 时换好的机器路径；接回的会话按接入端报的根换）—— 死者行打的是它，不是 Studio 视角的路径。 */
  private machineCwd: string | null = null;
  /** 链路断开时各根表还剩多少（MINOR 8：接回按剩余续上，不是整份预算）。 */
  private readonly budgets = new PausedBudgets();
  /** 断开时首进展看门狗还挂着（接回时照样重新上岗）。 */
  private progressPausedByTransport = false;
  /** spawn 在途（经接入端起进程是一次往返）：并发的 sendTurn / cancel 等同一个结果，不起第二个进程。 */
  private spawning: Promise<void> | null = null;
  /** cancel 一被调就置上（同步，先于等 spawn）：sendTurn 等到 spawn 回来先看它 —— 不把 prompt 写进一个马上就要收掉的进程。
   *  从前 sendTurn 的续延排在 cancel 的前面，prompt 先写出去、CLI 照跑到宽限期满（外审 P2，Stop 落在 proc.spawn 等回执那一段）。 */
  private cancelRequested = false;
  private sessionId: string | null = null;
  private currentTurn: PendingTurn | null = null;
  private outOfTurnActive = false;
  private outOfTurnIdleTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  /** B26 · 停滞看门狗计时器（实质进展重置；阻塞等待心跳不重置；ask 人等期间暂停）。 */
  private stallTimer: NodeJS.Timeout | null = null;
  /** 本 stream 自上一个 result 以来见过 `<synthetic>` 的 "No response requested." 帧
   *  （resume 自举噪音的肯定性证据；见 processLine 里 result 分支的合成 bootstrap 守卫）。 */
  private sawSyntheticBootstrap = false;
  /** 2026-09-21 · 同一守卫的**新形态**证据（pioneer/poly-weather：真聊天轮被空收、整段回复沦为轮外，
   *  ask / sudo 全线 409 no_live_turn）：CLI ≥2.1.274 `--resume` 带孤儿后台任务的会话时不再吐
   *  `<synthetic>` 帧，改成 `system task_notification`（status:"stopped"、task id 不是本进程起的）
   *  ＋一个 `num_turns:0` 的空 result。此格 = 自上一个 result 以来见过这样一条孤儿通知。 */
  private sawOrphanTaskNotice = false;
  /** B26 · 本轮在途的阻塞等待类 tool_use id —— 其 tool_result 回执不算实质进展。 */
  private blockedWaitToolIds = new Set<string>();
  /** 2026-09-21 · 阻塞等待调用**自己的**任务 id（CLI ≥2.1.27x 连前台 Bash 都发 task_started / task_notification，
   *  超时转后台再发 task_updated）。这些帧按 tool_use_id → task_id 对账后同样不算进展 —— 否则每个等待切片
   *  续一次命，Smallville 形状换个工具名复发。 */
  private blockedWaitTaskIds = new Set<string>();
  /** 2026-09-21 · 本会话已知的后台任务落点（.output 路径 / task id / Workflow transcriptDir）：等待形状分类的事实源。
   *  跟会话走、不随轮清 —— 上一轮起的后台任务，这一轮照样可能被等。 */
  private waitTargets = { outputFiles: new Set<string>(), taskIds: new Set<string>(), transcriptDirs: new Set<string>() };
  /** audit @ 3544b4a · 本进程 spawn 那一刻的 CLI 二进制身份：init 工具面记在它名下（`reportToolSurface` 的头注）。 */
  private spawnBinIdentity: string | null = null;
  private killedBy: "idle" | "cancel" | "stall" | null = null;
  /** T150 review#2 F2 · spawn 失败（ENOENT 等）时 Node 先发 `error` 再发 `close(-2, null)`。
   *  那不是"被外部杀了"，是**根本没起来** —— 记成 unattributed 会凭空造一个 `pid:null` 的批次，
   *  还可能把真正的外部事件拽进同一批（滚动窗只看时间）。把 error latch 到 close 单独归一类。 */
  private procError: string | null = null;
  private closing = false;
  private spawned = false;
  /** T57 · spawn 埋点：起进程那一刻的时间戳，与 init 帧的到达时刻相减 = CLI 真正就绪耗时。
   *  从前这个数**在日志里完全读不出来**（Spawning 那行没有任何耗时，也没有配套的 ready 行）。 */
  private spawnedAt = 0;
  private readyLogged = false;
  /** T189 · 本次 spawn 的就绪耗时与实际模型 —— `CLI ready` / `Spawning` 降 debug 后，
   *  这两格由退出行带出默认通道（未就绪就死 = null，如实空值不编）。 */
  private readyMs: number | null = null;
  private spawnModel: string | null = null;
  /** T189 review#1 [minor] · 慢启动的分段（T66 的 procMs/firstFrameMs/initMs）。
   *  `CLI ready` 降 debug 后，只把 `readyMs` 搬到终局行是**丢格**：默认通道从此分不出
   *  「进程起得慢」与「CLI 自身启动 + MCP/config 装载慢」——那正是 T66 加这三段的理由。
   *  必须在 ready 那一刻**定格**：`readyBreakdown()` 的 initMs 用的是当下的 `Date.now()`，
   *  到 close 再算会把整条会话的在位时长算进 init 段。快行仍不带（T66「快行不背噪音」）。 */
  private readySlowBreakdown: Record<string, number> | null = null;
  /** T216 · 三段在 ready 那一刻**总是**定格一份（不论快慢）。cron 席的收尾行常态化带它
   *  （item 实测 24h 32 轮只有 6 行有 breakdown，冷启动构成读不出来）；chat 席仍按 T66
   *  快行不背 —— 两席的差别只在"落不落行"，定格时刻同一个。 */
  private readyBreakdownSnap: Record<string, number> | null = null;
  /** T66 · cancel 发起方（cancel() 记录，closed 行随行）。 */
  private cancelReason: CancelReason | null = null;
  /** T197 · 本次 cancel 给的缓冲期（收尾行要带的那一格；未 cancel 时为 null）。 */
  private cancelGraceMs: number | null = null;
  /** T318 · cancel 发起方交下来的事实（rebuild 时哪几格变了），随收尾行出。 */
  private cancelFacts: CancelFacts | null = null;
  /** T318 · cancel 的收尾看门狗解除函数（onClose 调）。 */
  private disarmCancelWatch: (() => void) | null = null;
  /**
   * 这只进程的生命周期记录：第一条生命周期行（spawn / cancel / 起不来）开，`CLI closed` 收（恰一次；起不来那一支经 spawnFailed 同样落到 onClose）。
   * 一个会话对象只起一只进程（`spawned` 置真后不再 spawn，起不来也置真），所以 span 跟会话走。不带 base 字段：身份列逐行现取
   * （`idFields()` 的 turnId 随轮走，收尾行用服务归属身份 `served.fields()`），定格在 span 上就会报错轮。
   */
  private proc: Span | null = null;
  private procSpan(): Span {
    return (this.proc ??= log.span("cli process"));
  }
  /** T66 · spawn→ready 段界标记：procAt = 子进程真正起来（child "spawn" 事件）；
   *  firstFrameAt = 首条可解析 stream 帧到达。与 spawnedAt/init 相减得三段。 */
  private procAt = 0;
  private firstFrameAt = 0;
  /** stderr 滚动尾部（2KB）— 随 turn 拒绝上抛，供 resume 自愈判别。 */
  private stderrTail = "";
  /** T160 · 非 JSON 的 stdout 杂音**头尾双留**（500+300，与 chat 一次性时代同容量）：
   *  CLI 死前经 stdout 吐的人读文本（auth 提示/崩溃横幅）不走帧解析，从前在这里被整段
   *  丢弃 —— stderr 空时失败原因就只剩一句裸话。只用于失败上抛，正常帧零开销。 */
  private rawOutBuf = new HeadTailBuffer(500, 300);
  /** T186 · 退出行的**服务归属**身份（共用件，见 `cli-exit.ts` 的 `ServedIdentity`）。
   *  构造体里装配：`opts` 是参数属性，字段初始化器跑在它赋值之前（TS2729）。 */
  private readonly served: ServedIdentity;
  private inAskUserCall = false;
  /** B41 · 人等窗口的两条腿（bugfind @ 475330e9）。
   *  传输腿：ask/gate 的 tool_use 帧置真 `inAskUserCall` 并记下 tool_use id —— 收线**只认
   *  这些 id 的 tool_result**。旧实现"人等期间任何新 stdout = 收线"正是事故根因：partial
   *  模式下 tool_use 完整事件后毫秒级必然尾随 message_stop 等帧，第一条尾随帧就把豁免清掉
   *  并重新武装 30min 停滞定时器（事故逐毫秒对账 arm = pending−121ms），此后 30s 一条的
   *  tool_progress 心跳不算进展，定时器走满 30:00 精确判死，24h 零幸存。
   *  宿主腿：ask-hub 的 open/close 经 `setExternalAskWaiting` 接入（镜像 codex-session——
   *  cron ask 能活 71min 靠的就是那条腿）。**两腿任一在场即豁免停滞判死。** */
  private humanWaitToolIds = new Set<string>();
  private externalAskWaiting = false;
  /** T267 · 看门狗到点裁决（席位给了 `onWatchdogExpiry` 才有；没给 = null，到点照旧判死）。
   *  hold 在场期间静默 / 停滞两根计时器都不武装 —— 与人等窗口同一个做法。 */
  private readonly watchdogHold: WatchdogHold | null;
  /** B41 · `turn stalled` WARN 的现场字段：上一次实质进展的 kind 与时刻——本次根因靠离线
   *  join 两个模块的日志才看出来，这两格让值班现场一行看穿。 */
  private lastProgressKind: string | null = null;
  private lastProgressAt = 0;
  /** T233 · 最后一次工具调用（名 + 参数摘要 + 时刻）—— stall WARN 要答得出「是不是一条 Bash 在跑 smoke 没回声」。 */
  private lastTool: { name: string; summary: string; at: number; waitKind: BlockedWaitKind | null } | null = null;
  /** T250 · 判死那一刻定格的现场（closeFacts().stall 读它）；每轮起步清空。 */
  private stallFacts: { lastTool: string | null; deepestChild: string | null } | null = null;
  /** T250 · `bgOutputProgress` 席位跟踪的后台任务 `.output` 文件：taskId → 路径 + 上次看到的大小/mtime。 */
  private bgOutputs = new Map<string, { file: string; size: number; mtimeMs: number; ready: boolean }>();
  private bgOutputTimer: NodeJS.Timeout | null = null;
  /** T233 · stdout/stderr 累计字节与上次实质进展时的快照：stall 时的 bytesSinceProgress = 差值（有没有在吐东西却都不算进展）。 */
  private bytesOut = 0;
  private bytesErr = 0;
  private bytesOutAtProgress = 0;
  private bytesErrAtProgress = 0;
  /** T233 · 进程真退出后的关停事实（exitKind/code/signal）；killedBy 直接读字段。 */
  private lastCloseFacts: { exitKind: string | null; code: number | null; signal: string | null; killedBy: string | null } | null = null;
  private bgTaskInfo = new Map<string, { description?: string }>();
  /** 本进程见过 `task_started` 的任务 id —— 孤儿判据（「不是本进程起的」）看这里而不是 `bgTaskInfo`：
   *  被停掉的任务在 `task_updated killed` 时已出表，紧跟的 `task_notification stopped` 不许被当成孤儿通知。 */
  private seenBgTaskIds = new Set<string>();
  private readonly closePromise: Promise<void>;
  private closeResolve!: () => void;

  /** W6 · 这只席位拿的是谁的凭据：钉了账号（`seatAccount`）⇒ 钉的那个，否则 spawn 那一刻的活跃 Claude 账号 id；自建端点 / 未配置 ⇒ null。 */
  private credAccount: string | null = null;
  /** W6 review#4 #1 · spawn 时 `credAccount` 那个账号令牌的身份戳（重新签入换令牌后，本进程的 401 不再算数）。 */
  private credTokenAt: number | null = null;

  /** 归因 provider：缺省 claude；自建端点传 null。 */
  /** 接回的进程按落账定格的归因（adopt 传了 billing 才有）；spawn 的进程按选项 / 设置走。 */
  private adoptedUsageProvider: "claude" | null | undefined;
  private usageProvider(): "claude" | null {
    if (this.adoptedUsageProvider !== undefined) return this.adoptedUsageProvider;
    // 缺省 claude（老契约）；只多一道：平台额度下 claude / codex 家的流（Assistant 两条流不传这一项）打的是网关，网关的 402 / 429 不是 Claude 账号的额度 ⇒ null
    if (this.opts.usageProvider !== undefined) return this.opts.usageProvider;
    return platformBillingActive() && providerOf(this.opts.model ?? assistantModelFor()) !== "custom" ? null : "claude";
  }

  /** 2026-10-26 · 这只进程的钱从平台额度的网关出：spawn 时按 childEnv 的网关端点定格、接回时从落账 tag 读回（与 codex-session 同名同义）。 */
  private platformBilled = false;
  /** 按项目台账的通道，**整条在 spawn / adopt 那一刻定格**（review#1 @ f7dbb1df minor#1：只定格 platform 那一半时，Assistant 两条流不传
   *  `usageProvider`，订阅那一半在收尾时读此刻的设置 —— 订阅轮跑到一半 owner 切去 API KEY，收尾算出 null，这一轮就从台账消失）。 */
  private frozenChannel: LedgerChannel | null | undefined;
  /** 网关进程 ⇒ platform；Claude 账号进程 ⇒ subscription；自建端点 ⇒ null（不进台账，W6 老契约）。 */
  private ledgerChannel(): LedgerChannel | null {
    if (this.frozenChannel !== undefined) return this.frozenChannel;
    if (this.platformBilled) return "platform";
    return this.usageProvider() === "claude" ? "subscription" : null;
  }
  private freezeLedgerChannel(): void {
    this.frozenChannel = this.platformBilled ? "platform" : this.usageProvider() === "claude" ? "subscription" : null;
  }

  constructor(private opts: CliStreamOptions) {
    this.served = new ServedIdentity(opts);
    this.seat = new AttachedSeat({
      line: (line) => this.processLine(line),
      outBytes: (n) => this.onOutBytes(n),
      stderr: (chunk) => this.onStderr(chunk),
      error: (err) => this.onProcessError(err),
      close: (code, signal) => this.onClose(code, signal),
      transportDown: () => this.onTransportDown(),
      transportUp: () => this.onTransportUp(),
    });
    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });
    this.watchdogHold = opts.onWatchdogExpiry
      ? new WatchdogHold({
          arbiter: opts.onWatchdogExpiry,
          extendMs: opts.watchdogExtendMs ?? DEFAULT_WATCHDOG_EXTEND_MS,
          abort: (kind, budgetMs) => (kind === "idle" ? this.killOnIdle(budgetMs, true) : this.killOnStall(budgetMs, true)),
          budgets: this.budgets,
          turnLive: () => this.currentTurn !== null && this.isAlive,
          fields: () => ({ ...this.idFields(), pid: this.child?.pid }),
          // T329 · 到点那一刻的现场：与判死路径 `turn stalled` 同一个 `stallScene`（进程树经接入端读）+ 席位补的后台任务
          scene: async () => ({ ...this.stallScene(await treeSnapshot(this.child), Date.now()).fields, ...(this.opts.sceneContext?.() ?? {}) }),
        })
      : null;
  }

  /**
   * T329 · 停滞现场（B41 / T233 / T250 那几格）的**唯一**组装处：判死路径 `turn stalled` 与看门狗到点 / 恢复两行共用，字段同源。
   * `fullTree` = 接入端读回的整棵进程树；最深一条从全树里选，`childPids` 才按显示上限截（grade#1 R3）。
   */
  private stallScene(fullTree: Array<{ pid: number; cmd: string; depth: number }>, now: number): { fields: Record<string, unknown>; deepest: { pid: number; cmd: string; depth: number } | null } {
    const deepest = deepestProcess(fullTree);
    return {
      deepest,
      fields: {
        lastProgressKind: this.lastProgressKind,
        lastProgressAgoMs: this.lastProgressAt > 0 ? now - this.lastProgressAt : null,
        // T233 · 现场三格（AUDIT 28bcaf70）：最后一次工具是谁/参数/多久前、进程树里谁还活着、期间吐了多少字节
        lastTool: this.lastTool ? { name: this.lastTool.name, input: this.lastTool.summary.slice(0, TOOL_INPUT_SUMMARY_MAX), agoMs: now - this.lastTool.at, waitKind: this.lastTool.waitKind } : null,
        lastToolAgoMs: this.lastTool ? now - this.lastTool.at : null,
        childPids: fullTree.slice(0, PROCESS_TREE_DISPLAY_LIMIT),
        deepestChild: deepest?.cmd ?? null,
        bytesSinceProgress: { stdout: this.bytesOut - this.bytesOutAtProgress, stderr: this.bytesErr - this.bytesErrAtProgress },
      },
    };
  }

  /** T267 · 此刻是否停在看门狗到点的裁决上（等席位答复，或在延时窗口里）。 */
  get isHeldOnWatchdog(): boolean {
    return this.watchdogHold?.active === true;
  }

  get isAlive(): boolean {
    return this.spawned && !this.closing && this.child !== null && this.child.exitCode === null;
  }

  /** 起进程的那一发还没有结果（接入端已经在起子进程，pid 的回执在路上）。这时 `isAlive` 是 false，而随后的 `cancel()` 会等到回执再收它 ——
   *  关停账本要把这种会话另记（T357 review #88：只数 `isAlive` 会漏掉它）。 */
  get isSpawning(): boolean {
    return !this.spawned && this.spawning !== null;
  }

  checkpoint(): void {
    this.seat.checkpoint();
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  get hasInflightTurn(): boolean {
    return this.currentTurn !== null;
  }

  get isWaitingOnAskUser(): boolean {
    return this.humanWaiting();
  }

  /** B41 · 人等豁免 = 两腿任一在场。 */
  private humanWaiting(): boolean {
    return this.inAskUserCall || this.externalAskWaiting;
  }

  /** B41 · 宿主腿：ask-hub 的 open/close 生命周期（/internal/ask 与 /internal/gate 的长轮询
   *  终结即 close，四条退出路径都会走到）。镜像 codex-session 的同名方法。 */
  setExternalAskWaiting(waiting: boolean): void {
    if (this.externalAskWaiting === waiting) return;
    this.externalAskWaiting = waiting;
    if (waiting) {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      this.clearStallTimer();
    } else if (!this.inAskUserCall) {
      // 收线 = 实质进展：停滞窗口从头计（人可以想多久答多久，答完看门狗照常上岗）
      this.resetIdleTimer();
      this.noteProgress("ask-closed");
    }
  }

  get outOfTurnInFlight(): boolean {
    return this.outOfTurnActive;
  }

  /** 轮外静默 backstop：每个轮外事件续命；静默超时 = CLI 死在 self-turn 中途。
   *  动作是**杀流**而非清旗——清旗放行新轮后活流的迟到事件会混进新轮（归属竞态
   *  重演）；cancel 走 close → cleanup → endOutOfTurn 的既有收尾链，旗、灯、等锁
   *  唤醒一次清干净。 */
  private armOutOfTurnIdle(waitMs?: number): void {
    if (this.outOfTurnIdleTimer) clearTimeout(this.outOfTurnIdleTimer);
    this.outOfTurnIdleTimer = null;
    if (this.seat.transportDown) return; // 1-3：链路断着停表，接回时按剩余续上
    const ms = waitMs ?? this.budgets.arm("outOfTurn", OUT_OF_TURN_STALL_MS); // `waitMs` = 链路接回时的剩余（resume 已记下到点时刻）
    this.outOfTurnIdleTimer = setTimeout(() => {
      log.warn("out-of-turn sequence stalled — killing the stream", { pid: this.child?.pid, stallMs: OUT_OF_TURN_STALL_MS });
      void this.cancel(0, "out_of_turn_stall");
    }, ms);
    this.outOfTurnIdleTimer.unref?.();
  }

  /** 轮外序列终结的唯一出口（正常 result / 静默超时 / 新轮接管 / 流关闭都走这里）：
   *  清 backstop + 收旗 + 通知消费方（activity 复位、续跑判定、唤醒等锁者）。 */
  private endOutOfTurn(): void {
    if (this.outOfTurnIdleTimer) {
      clearTimeout(this.outOfTurnIdleTimer);
      this.outOfTurnIdleTimer = null;
    }
    if (this.outOfTurnActive) {
      this.outOfTurnActive = false;
      this.opts.callbacks?.onOutOfTurnEnd?.();
    }
  }

  updateCallbacks(patch: Partial<CliStreamCallbacks>): void {
    if (!this.opts.callbacks) this.opts.callbacks = {};
    const cbs = this.opts.callbacks as Record<string, unknown>;
    for (const key of Object.keys(patch) as CallbackKey[]) {
      const v = patch[key];
      if (v === undefined) delete cbs[key];
      else cbs[key] = v;
    }
  }

  /** 投递一轮 user turn；resolve 于 `result` 事件。 */
  async sendMessage(prompt: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    return this.sendTurn([{ type: "text", text: prompt }]);
  }

  /** 投递斜杠命令（如 "/compact"）。必须用 string content —— 块数组不会触发 CLI 命令解析。 */
  async sendCommand(command: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    return this.sendTurn(command);
  }

  /**
   * **轮内追加**（对话席换轨，2026-08-28）：轮在途时再写一条 user 帧，并入当前轮。
   * CLI 2.1.245 实测：追加帧在下一个推理步被模型看到，整轮仍恰一个 result、终稿覆盖追加内容。
   * 三道闸全 fail-closed：未开门（构造时没传 `allowMidTurnUserInput`；三席构造点 2026-09-16 起都开门，
   * Auto-Run 负边界在路由层 `EngineChatRouter.canAbsorb`）、
   * 流已死、轮不在途（轮外该走 sendMessage）都拒绝 —— 返回 false 由调用方自行改走排队路。
   * writeJson 失败（stdin 已关等竞态）同样 false，绝不抛：追加是尽力而为，排队路永远兜底。
   */
  appendToCurrentTurn(text: string): boolean {
    if (!this.opts.allowMidTurnUserInput) return false;
    if (!this.isAlive || !this.currentTurn) return false;
    const ok = this.writeJson({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
    if (ok) this.noteProgress("mid-turn-append"); // 追加即进展：别让停滞看门狗把刚被喂了新话的轮判死
    return ok;
  }

  private async sendTurn(content: string | Array<{ type: "text"; text: string }>): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    if (!this.spawned) await (this.spawning ??= this.spawnChild().finally(() => (this.spawning = null)));
    if (this.cancelRequested) throw new Error("CliStreamSession was cancelled before this turn was sent");
    if (!this.isAlive) throw new Error("CliStreamSession is not alive (closed or crashed)");
    if (this.currentTurn) throw new Error("CliStreamSession busy: previous turn not finished");

    this.stderrTail = "";
    this.rawOutBuf = new HeadTailBuffer(500, 300); // 上一轮的杂音不许漂进本轮的失败原因
    this.served.note();
    // 兜底：等锁已保证轮外终结后才起新轮（project-session runExclusive），此处理论
    // 走不到 active=true；万一走到（06-14 防 flag 卡死场景），统一走 endOutOfTurn
    // 完整收尾（清 backstop + 通知消费方；复位有 !busy 守卫不会灭新轮的灯）
    this.endOutOfTurn();

    return new Promise<{ text: string; sessionId?: string; usage?: RunUsage }>((resolve, reject) => {
      this.currentTurn = this.newPendingTurn(resolve, reject);
      const userMsg = {
        type: "user",
        message: { role: "user", content },
      };
      // 1-3：轮起点先落账（user 帧写出之前）—— 之后本轮的每个字节都要能在 Studio 重启后从这里整轮重放
      this.seat.journal?.turnStarted(this.opts.currentTurnId() ?? `turn-${Date.now().toString(36)}`);
      const ok = this.writeJson(userMsg);
      if (!ok) {
        this.currentTurn = null;
        this.seat.journal?.turnEnded();
        reject(new Error(this.withStderrTail("Failed to write user message — stdin closed")));
        return;
      }
      this.watchdogHold?.release("turn_end"); // T267 · 上一轮的裁决不许漂进本轮（正常路径在轮终结时已解除）
      this.resetIdleTimer();
      this.armProgressWatchdog();
      this.blockedWaitToolIds.clear(); // B26：上一轮的阻塞等待 id 不许漂进本轮
      this.blockedWaitTaskIds.clear();
      this.stallFacts = null; // T250 · 上一轮的判死现场不许漂进本轮
      // review A6（2026-09-23）· 上一轮的工具也不许漂进本轮：本轮首个工具之前判死 / 外杀，stall WARN 与 `CLI closed` 的 lastTool 如实 null
      // （不再把上一轮最后一次 Bash 当成「死时在跑的工具」）。轮间空转窗口死掉仍能看到上一轮最后一次工具 —— 那正是「死前最后在干什么」（R1i）。
      this.lastTool = null;
      this.noteProgress("turn-start"); // B26：起轮即武装停滞看门狗（首个实质进展前也有约束）
    });
  }

  /** turn 起步后 timeout 内没有 init 之外的事件 → 模型不可用（reject + 杀树）。`waitMs` = 链路接回时的剩余（MINOR 8）。 */
  private armProgressWatchdog(waitMs?: number): void {
    const timeout = this.opts.firstProgressTimeoutMs;
    if (!timeout || this.seat.transportDown) return;
    if (this.progressTimer) clearTimeout(this.progressTimer);
    const ms = waitMs ?? this.budgets.arm("progress", timeout); // `waitMs` = 链路接回时的剩余（resume 已记下到点时刻）
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      const turn = this.currentTurn;
      if (!turn) return;
      this.currentTurn = null;
      this.seat.journal?.turnEnded();
      this.clearStallTimer(); // B26：轮被首进展看门狗判死，停滞看门狗一并撤下
      this.watchdogHold?.release("turn_end"); // T267
      this.killedBy = "stall";
      log.warn("no progress from CLI; killing (model likely unavailable)", { pid: this.child?.pid, timeout });
      turn.reject(new Error(this.withStderrTail(`CLI produced no output within ${Math.round(timeout / 1000)}s — the model may be unavailable`)));
      this.killTreeEscalating();
    }, ms);
  }

  private clearProgressWatchdog(): void {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
  }

  /** 关闭会话：stdin EOF（体面）→ graceMs 后全树 SIGTERM→SIGKILL。幂等。 */
  async cancel(graceMs: number = CANCEL_GRACE_MS, reason: CancelReason, facts?: CancelFacts): Promise<void> {
    this.cancelRequested = true;
    // T318 · cancel 行降级之后，挂住的掐流（收尾行一直不来）只剩这只看门狗能报；它从 cancel 那一刻起算，收尾行（onClose / 起不来那一支）撤它
    const armWatch = () =>
      (this.disarmCancelWatch ??= watchCancelClose(() => ({ ...this.idFields(), pid: this.child?.pid ?? null, sessionId: this.sessionId, reason, graceMs, ...(this.spawned ? {} : { spawning: true }) })));
    // spawn 还在途：等它有了结果再收（起不来就没什么可收的）—— 否则 cancel 早退，随后起来的进程没人管。
    // 等之前先武装：准备席位文件、起进程的 RPC 那一段也算进 60 s（等 spawn 有了结果再武装，慢起的那一段就没人报）
    if (!this.spawned && this.spawning) {
      armWatch();
      await this.spawning.catch(() => undefined);
    }
    if (!this.spawned) {
      // 没有进程要收（起不来的那两行由 spawnFailed 打）：看门狗撤掉
      this.disarmCancelWatch?.();
      this.disarmCancelWatch = null;
      return;
    }
    if (this.closing) return this.closePromise;
    this.closing = true;
    this.killedBy = "cancel";
    this.cancelReason = reason;
    // T197 · **定格 graceMs**：常规理由的 cancel 行是 debug，而它是全仓唯一带这一格的行 ——
    // 不带到收尾行上，默认通道就再也读不到"这次给了多少缓冲期"。
    this.cancelGraceMs = graceMs;
    this.cancelFacts = facts ?? null;
    // 掐流意图**按理由**定角色：常规回收 / 关停（ROUTINE_CANCEL_REASONS）= 这只进程的阶段行（stage，理由与 graceMs 由 `CLI closed` 带出）；
    // 自愈、判死与未登记的理由 = 在途事件（event，info）——它们本身就是"出了点事"的信号
    const cancelFields = { ...this.idFields(), pid: this.child?.pid, sessionId: this.sessionId, graceMs, reason, ...(facts ?? {}) };
    if (ROUTINE_CANCEL_REASONS.has(reason)) this.procSpan().stage("CliStreamSession.cancel", cancelFields);
    else this.procSpan().event("CliStreamSession.cancel", cancelFields);
    armWatch();
    // T267 · 取消先于裁决：在问的那一问当场撤回（席位据此撤卡），迟到的答复作废
    this.watchdogHold?.release("cancel");

    try {
      this.child?.stdin?.end();
    } catch {
      /* ignore */
    }

    if (graceMs <= 0) {
      this.killTreeEscalating();
    } else {
      setTimeout(() => {
        // 已知缺口：根进程收到 EOF 先体面退出时这里直接 return、整树杀不再发 —— 已被 init 收养的后代（后台 bash、
        // MCP 子进程）就此逃掉；兜法是根退出后仍对根 pgid（detached ⇒ pgid = pid）补发一次组信号。
        if (!this.child || this.child.exitCode !== null) return;
        this.killTreeEscalating();
      }, graceMs).unref();
    }

    return this.closePromise;
  }

  /**
   * 收掉整棵树：一刀 `proc.signal SIGTERM scope:tree`，接入端在工作机上找全树（会话的组 + 另开了组的后代）、5 s 后对还活着的补 KILL。
   * 1-3 之前这里是 Studio 自己 `ps` 收集全部后代的进程组、本机按 pid 补刀 —— 拆机后那些 pid 在别的机器上，也不该由控制面数。
   * T191：Studio 账本先留痕（根 pid 进 `pids`，死者回查只认 pid 在册；`reason` 与死者行 `killedBy` 同源），接入端发之前再留一笔。
   */
  private killTreeEscalating(child: TenantChild | null = this.child): void {
    if (!child) return;
    killTenant(child, "SIGTERM", {
      source: "seat_tree_kill",
      reason: this.cancelReason ?? this.killedBy ?? "tree kill",
      pids: child.pid ? [child.pid] : [],
      projectId: this.opts.projectId ?? null,
    });
  }

  // ─── spawn + stdin/stdout plumbing ───────────────────────────────────────

  /**
   * 起不来（1-1 起 spawn 失败在 await 处抛，从前是子进程的 error + close 两个事件；1-8 起席位配置文件写不进去同此）：两条行照旧各落
   * 一条（`CLI process error` + exitKind process_error 的 `CLI closed` —— 没起来 ≠ 被杀，T150 review#2 F2），会话就此作废，与 node
   * 的 ENOENT 同一个结局。返回要抛的错误（调用方 `throw this.spawnFailed(err)`）。
   */
  private spawnFailed(err: unknown): Error {
    const msg = err instanceof Error ? err.message : String(err);
    this.spawned = true;
    this.onProcessError(err instanceof Error ? err : new Error(msg));
    this.onClose(null, null);
    return new Error(`Failed to spawn claude: ${msg}`, { cause: err }); // cause：定时任务按它认「工作机连不上」（2-5 linkOutcomeOf）
  }

  /**
   * 1-8 · 这只进程要写进席位临时区的文件：`--mcp-config`、`--settings`、路径型环境变量背后的文件。R8-T3-1 起 `--settings` **恒有**
   *（调用方没渲染 deny 也有）：`disableAllHooks` + 席位 settings 文件的 Edit deny + 隔离附加项（`isolatedSeatSettings`）。
   */
  private seatFileList(): SeatFile[] {
    const files: SeatFile[] = [];
    if (this.opts.mcpConfig) files.push({ name: "mcp-config.json", content: this.opts.mcpConfig });
    files.push({ name: "settings.json", content: isolatedSeatSettings(this.opts.settings, this.isolation) });
    files.push(...Object.values(this.opts.envFiles ?? {}));
    return files;
  }

  /**
   * R8-T3-1 / R8-T3-3 · 这只进程 `--settings` 里平台额外并进去的两样（spawn 前现算）：
   *  - 别的 `--add-dir` 的 CLAUDE.md 排除（cwd 自己作为 `--add-dir` 交、CLAUDE.md 由此回来，见 spawnChild；机器路径）；
   *  - 平台数据目录的绕行 deny：席位 cwd 严格包着 dataDir（母舰主项目 cwd = repoRoot ⊃ client/server/data）⇒ 与 staff 席同款「世界减去我的」
   *   （staff/acl.ts `seatDataDirDeny`）：本房 uploads 分区 / 自定义 skills 根 / 显式挂的 --add-dir 不 deny，日志与夜巡账本只拦写，其余六工具 deny；
   *    dataDir 不在 cwd 里 ⇒ 空（不读盘）。
   */
  private async seatSettingsIsolation(): Promise<SeatSettingsIsolation> {
    const ctx = { projectId: this.opts.projectId ?? null };
    const machine = seatMachinePaths(ctx, { cwd: this.opts.cwd, addDirs: this.opts.addDirs });
    const deny = await seatDataDirDeny({
      dataDir: seatDataDir(),
      cwd: this.opts.cwd,
      carve: [...uploadsRoomOf(this.opts.projectId), ...libraryPolicy().customSkillsRoots(), ...(this.opts.addDirs ?? [])],
      machinePath: seatRulePath(ctx),
      onNote: (note) => log.warn("seat data dir deny", { ...this.idFields(), note }),
    });
    return { claudeMdExcludes: claudeMdExcludesFor(machine.cwd, machine.addDirs), deny };
  }

  /** 1-8 · 这只进程的配置目录（Studio 视角）：引擎席落账的 tag 记它，Studio 重启后接回的会话收尾时据此删；没写过 ⇒ null。 */
  get seatFilesDir(): string | null {
    return this.seatFiles?.dir ?? null;
  }

  /**
   * 1-8 · 覆盖写这只进程的 `--settings`（staff 席的 refreshSettings：会热重载 settings 的 CLI 本轮就受益）。没起 / 已收尾 ⇒ false。
   * 写经接入端，与 spawn 前那次同一个目录、同一个身份。R8-T3-1：写的是隔离过的全文（disableAllHooks 等不随热重载丢）。
   */
  async rewriteSettings(content: string): Promise<boolean> {
    return (await this.seatFiles?.rewrite("settings.json", isolatedSeatSettings(content, this.isolation))) ?? false;
  }

  /** 进程没了：席位临时区里这只进程的配置目录删掉（尽力而为，不等）。 */
  private releaseSeatFiles(): void {
    const files = this.seatFiles;
    this.seatFiles = null;
    if (files) void files.remove();
  }

  private async spawnChild(): Promise<void> {
    const model = this.opts.model ?? assistantModelFor();
    // 1-8 · 先把席位要读的文件（--mcp-config / --settings / 路径型环境变量背后的文件）经接入端写进这只席位自己的临时区，
    // cwd / --add-dir 换成工作机上的机器路径 —— 都按接入端在 hello 里报的根拼。任何一步失败 ⇒ 与起进程失败同一个结局
    let paths: SeatSpawnPaths;
    try {
      this.isolation = await this.seatSettingsIsolation();
      paths = await prepareSeatSpawn({ projectId: this.opts.projectId ?? null }, { cwd: this.opts.cwd, addDirs: this.opts.addDirs, files: this.seatFileList() });
    } catch (err) {
      throw this.spawnFailed(err);
    }
    this.seatFiles = paths.files;
    this.machineCwd = paths.cwd ?? null;
    // -p 是 stream-json I/O 的前提；缺了它 --input-format 被静默忽略。
    const args: string[] = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      // token 级流式：没有它 assistant 文本按完整内容块一次性到达，前端毫无流感
      "--include-partial-messages",
      "--verbose",
      "--model", model,
      // R8-T3-1 · user / project / local 三个 settings 源都不加载：席位写得到的 `.claude/settings*.json`、单元 CLAUDE_CONFIG_DIR/settings.json
      // 里的 hooks / env（ANTHROPIC_BASE_URL …）一律不吃；只剩下面那份 `--settings`（恒有，disableAllHooks）与托管策略
      "--setting-sources", "",
      // 内置 AskUserQuestion 在 headless -p 下静默失败 —— 禁用并用系统提示
      // 把模型引到 ask_user MCP 工具上。UNUSED_BUILTIN_TOOLS = 席位用不上的内置工具（省固定前缀）；
      // extraDisallowedTools（对话席的 phase_gate）追加在后。
      "--disallowedTools", ["AskUserQuestion", ...UNUSED_BUILTIN_TOOLS, ...(this.opts.extraDisallowedTools ?? [])].join(","),
    ];

    if (this.opts.bypassPermissions) {
      args.push("--permission-mode", "bypassPermissions");
    } else if (this.opts.permissionMode) {
      // 非 bypass 席位（2026-09-24 起生产无；从前的 staff 白名单态）：显式 mode 是 settings allow 真正生效的前提。
      args.push("--permission-mode", this.opts.permissionMode);
    }
    // 对话席只读降级轮的工具面（一次性 claude -p 时代同款两参，语义见 assistant 侧注释）：
    // `--tools` 裁内置工具（对 MCP 惰性），`--allowedTools` 才是 MCP 与联网工具的真闸。
    if (this.opts.toolsWhitelist?.length) args.push("--tools", this.opts.toolsWhitelist.join(","));
    if (this.opts.allowedTools?.length) args.push("--allowedTools", this.opts.allowedTools.join(","));
    const settingsArg = paths.files?.pathOf("settings.json");
    if (settingsArg) args.push("--settings", settingsArg);
    if (this.opts.effort) args.push("--effort", this.opts.effort);
    if (this.opts.resumeSessionId) args.push("--resume", this.opts.resumeSessionId);

    const systemPromptParts: string[] = [];
    if (this.opts.systemPrompt) systemPromptParts.push(this.opts.systemPrompt);
    if (this.opts.boundedContext) systemPromptParts.push(CONTEXT_BUDGET_PROMPT);
    if (this.opts.mcpConfig) systemPromptParts.push(ASK_USER_MCP_HINT);
    if (this.opts.bypassPermissions) systemPromptParts.push(BG_TASK_DISCIPLINE);
    // 2026-09-21 · CLI ≥2.1.277 没有 TaskOutput：2.1.278 实测只给上面那段纪律时，模型起了后台任务就收轮，
    // 结果落到轮外（ask 卡 / root 请求被拒、对话席进程在轮末回收连任务一起带走）。补一段「轮内等」；旧 CLI 返回空串、不变。
    this.spawnBinIdentity = await cliBinIdentity();
    const waitDiscipline = this.opts.bypassPermissions ? inTurnWaitDiscipline(await blockingWaitToolAvailable()) : "";
    if (waitDiscipline) systemPromptParts.push(waitDiscipline);
    if (systemPromptParts.length > 0) {
      args.push("--append-system-prompt", systemPromptParts.join("\n\n"));
    }
    if (paths.addDirs.length) args.push("--add-dir", ...paths.addDirs);
    // R8-T3-1 · `--setting-sources ""` 下项目 CLAUDE.md 跟着项目源一起不加载：cwd 自己也作为 --add-dir 交 + 下面 env 的
    // CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1，cwd 的 CLAUDE.md 回来（真 CLI 实测；别的 add-dir 的由 --settings 的 claudeMdExcludes 排除）。
    // 第二组 --add-dir：CLI 的可变参数旗重复出现是追加（commander `_concatValue`，2.1.292 二进制实读）
    if (paths.cwd) args.push("--add-dir", paths.cwd);
    // **只挂我们写进 --mcp-config 的那几台**（2026-09-19 deepcall 事故）：不加 --strict-mcp-config 时，
    // CLI 还会把席位账号在 claude.ai 上连的连接器（Vercel/Canva/Supabase/Docs…）全部挂进来，工具
    // schema 直接进固定前缀。当天 Vercel 连接器从 37 个工具涨到 212 个 → 前缀 ≈31 万 token，
    // 撑爆自动压缩窗口（CLAUDE_CODE_AUTO_COMPACT_WINDOW，见 context-budget.ts），每轮压缩后立刻再满
    // → "Autocompact is thrashing" → 用户连收「CLI 无法完成此回复」。strict 后同 cwd 实测前缀 ≈3 万。expectedMcpServers 的
    // 事实源不变，仍是 mcp-config.ts；review 席（skills/review/claude-runner.mjs）早已是 strict。
    const mcpConfigArg = paths.files?.pathOf("mcp-config.json");
    if (mcpConfigArg) args.push("--mcp-config", mcpConfigArg, "--strict-mcp-config");

    const childEnv: NodeJS.ProcessEnv = {
      // Defaults, not hard caps: host operators may tune the provider's native
      // limits through explicit environment overrides (preserve that contract).
      ...(this.opts.boundedContext ? CLAUDE_CONTEXT_ENV : {}),
      ...process.env,
      CLAUDECODE: undefined,
      // R8-T3-1 · 与 argv 里 cwd 那组 --add-dir 配对：add-dir 的 CLAUDE.md 进上下文（cwd 之外的由 --settings 的 claudeMdExcludes 排除）
      CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
      TZ: this.opts.timezone ?? "Asia/Tokyo",
      // 上游 "tool call could not be parsed" 回归的缓解（见原版注释/gh #61133）。
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      // R8-SC-2 · 席位里的 claude 不自己升级：母舰原生安装与 Studio 同 uid，后台升级器会直接换到 latest，绕过 engine-cli-update.ts 的 72 小时冷静期。
      // CLI 只在 Restart services 时按钉死的版本换（租户机由 root 助手换，席位本来就写不了）。
      DISABLE_AUTOUPDATER: "1",
      // T293 · 关掉 CLI 自带的跨会话通讯（同 uid 的会话经共享临时区 `cc-socks` 互相 SendMessage）：Studio 看不见那条线 ——
      // 目标聊天里没有消息、不开轮，对方席位在轮外收到后 ask 卡 409 no_live_turn。项目之间的建议只走 genkiai-suggest
      // （同域、落 GenkiAI 消息、按正常的一轮跑）。只关跨会话这一层：子代理的 SendMessage / ListAgents 不受影响。
      CLAUDE_CODE_HARBOR_KITE: "0",
      // ask_user / phase_gate 会阻塞到人回复为止 —— 把 stdio MCP 工具调用的墙钟上限抬到
      // CLI 允许的天花板（INT32_MAX ms ≈ 24.85 天）。连接超时 MCP_TIMEOUT 保持默认。
      MCP_TOOL_TIMEOUT: "2147483647",
      // **只设上面那一根是不够的**（bugfind #1 @ `1e2a825d`）：claude CLI 除了这根**硬**墙钟，
      // 还有一根**独立的 idle 看门狗** —— 二进制实读（2.1.220）：
      //   `let r = Z.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ?? (type==="stdio" ? 1800000 : 300000);
      //    if (r <= 0) return 0; … return Math.min(Math.max(r,n,1000), <硬超时>)`
      // 它**只在工具返回或收到 MCP progress 通知时归零**，而 `bin/ask-user-server.mjs` 在长轮询
      // 等着人点按钮的整段时间里一个 progress 都不发 ⇒ stdio 默认 1800000ms 生效，
      // **第 30 分钟工具调用被 abort**（二进制里的原话：`sent no response or progress for Ns;
      // aborting … set CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT (ms) globally (0 disables)`）。
      // 后果是隔夜的 phase_gate 从来就活不过 30 分钟 —— T38 里"引擎轮的 ask 合法等到隔天"
      // 那句话对真 CLI 从未成立。`0` 走 `r<=0` 那条早退分支＝彻底禁用（该 env 的 getter 是
      // `Pe.int()` 且无 min 约束，字符串 "0" 会被解析成 0，不会被夹成 1000）。
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
    };
    // 席位会话临时区根（CLAUDE_CODE_TMPDIR，绕开 /tmp 里残留的坏符号链接 —— Bug qmtjxf379…）**不在这里设**（2-7）：那是 claude 子进程所在
    // 那台机器上的目录，由接入端按它自己环境里的 STUDIO_SEAT_TMP_ROOT 给 claude 设（client/agent/src/proc.ts `withSeatTmpRoot`；母舰上
    // boot.ts 把 ensureSeatTmpRoot 的结果交进本机接入端的环境，值与从前逐字相同）。宿主显式设的 CLAUDE_CODE_TMPDIR 仍然压过（接入端不覆盖）。
    if (this.opts.sessionKey) childEnv["GENKIAI_SESSION_KEY"] = this.opts.sessionKey;
    if (this.opts.internalAskUrl) childEnv["GENKIAI_INTERNAL_ASK_URL"] = this.opts.internalAskUrl;
    if (this.opts.extraEnv) Object.assign(childEnv, this.opts.extraEnv);
    // 2026-10-25 · 传输 env 的兜底（自建端点 / 平台额度）：三席的调用方各自把 customTransportEnv 并进 extraEnv，Assistant 的两条流（staff/seat.ts）
    // 没并 —— 在 spawn 这一处按本轮 model 再并一次（调用方已并的值逐字相同，幂等），任何 CliStreamSession 都不会漏掉网关端点（audit 2026-10-25 #2）
    Object.assign(childEnv, customTransportEnv(model));
    // 1-8 · 路径型环境变量：值 = 席位临时区里那份文件在工作机上的路径（写在 extraEnv 之后：调用方不许再塞一份 Studio 路径盖过它）
    Object.assign(childEnv, seatEnvPaths(this.opts.envFiles, paths.files));

    const command = this.opts.spawnOverride?.command ?? CLAUDE_BIN;
    // mock 也要看到真实 CLI 参数（B21）：失效 resume 的复现依赖 mock 从 argv 读到
    // `--resume <id>`。生产路径 spawnOverride 恒为 undefined，此行不改真 CLI 的参数。
    const commandArgs = this.opts.spawnOverride ? [...this.opts.spawnOverride.args, ...args] : args;

    this.spawnedAt = Date.now();
    this.procError = null;
    this.readyLogged = false;
    this.readyMs = null;
    this.readySlowBreakdown = null;
    this.readyBreakdownSnap = null;
    this.spawnModel = model;
    this.procAt = 0;
    this.firstFrameAt = 0;
    // 阶段行（stage）：结果尚不可知；cwd/model/effort/resume/mock 全部由 `CLI closed` 的字段并集吃下
    this.procSpan().stage("Spawning CLI (stream-json bidi)", {
      ...this.idFields(),
      cwd: paths.cwd,
      model,
      effort: this.opts.effort,
      resume: this.opts.resumeSessionId,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
    });

    // spawn 那一刻定格「钱从哪出」：落账 tag 与按项目台账的通道都从这一个判断来。**在 await 之前**算（review#2 @ ecc1fb4d minor#1：
    // 接入端的 spawn 回执在路上时 owner 切了模式，childEnv 里的传输仍是旧的，通道必须跟传输走、不跟此刻的设置走）。
    this.platformBilled = childEnv["ANTHROPIC_BASE_URL"] === PLATFORM_CLAUDE_BASE_URL;
    this.freezeLedgerChannel();
    let child: TenantPipedChild;
    try {
      // W2：走执行缝；1-1 起经接入端起（await = 进程起来了，起不来在这里抛）。mock 的 spawnOverride 已折进 command/commandArgs
      child = await tenantSpawn(
        { projectId: this.opts.projectId ?? null },
        command,
        commandArgs,
        { cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: childEnv, detached: true, ...(this.opts.routineSeat ? { routine: true } : {}) },
        // 指名放行的租户自有凭据（见 seatSecrets 的注释）+ 2026-10-25 平台额度下的网关 key（席位里起的 review / bugfinder 跑手据它认出模式）
        mergeSeatSecrets(this.opts.seatSecrets, platformSeatSecrets(model)),
        pinnedSpawnTag(this.opts.spawnTag, this.opts.seatAccount),
      );
    } catch (err) {
      throw this.spawnFailed(err);
    }
    this.procAt = Date.now(); // T66：await 回来 = 接入端回了 spawn（从前是 child 的 "spawn" 事件）

    this.child = child;
    // 3-2（E3 / D24）· 每一种席位的会话都归接入端：链路断了句柄停在 detached 等接回（窗口 = linkGraceMs），轮不结束、卡不撤、
    // 看门狗停表（onTransportDown）。从前只有引擎席（project-session 开账时）这么做，对话 / Assistant / cron 席一断线轮就死。
    makeResumable(child);
    const journal = this.opts.journal?.(child, { billing: this.platformBilled ? "platform" : null }) ?? null;
    liveSessions.add(this); // T233 · 在跑 CLI 计数（close 时删）
    // W6（决议 40 ④）· 活席位登记（凭据版本）+ 记下这只席位拿的是谁的凭据（401 记到正确的账号）；自建端点不算 Claude 账号席位
    if (this.usageProvider() === "claude") {
      // T295 review #1 · 钉了账号 ⇒ 记钉的那个（进程就是按它起的），不在 spawn 回来之后另读镜像
      const pin = this.opts.seatAccount?.provider === "claude" ? this.opts.seatAccount : null;
      registerLiveSeat(this, "claude", pin?.revision);
      this.credAccount = pin ? pin.id : activeClaudeAccountId();
      this.credTokenAt = pin ? claudeTokenIssuedAtOf(pin.id) : activeClaudeTokenIssuedAt();
    }
    this.spawned = true;
    // **早于第一次 writeJson**：子进程刚死时 stdin 仍 writable，write() 不抛，EPIPE 在下一跳
    // 以事件回来；没有监听者就是 uncaughtException = 整个网关连坐所有项目（2026-08-13 事故）。
    guardChildStdin(child, this.idFields());
    this.seat.wire(child, journal, (pid) => this.opts.onPidChange?.(pid));
  }

  /**
   * 1-3 · 接回上一个 Studio 留下的会话（E3）：CLI 在接入端上一直在跑，这里不 spawn，直接接上 `agentAttach` 给的句柄。
   * 轮在跑（`turn` 非空）⇒ 按正常 sendTurn 的样子建好在途轮，把账上存的**本轮从起点起的每一行**（`replay`，分页）先喂进同一个
   * 解析器，再接着吃句柄从落库偏移起重放 / 实时的输出 —— 回复、工具组、控制块闸都由正常代码路径从头重建，轮收尾照常
   * resolve / reject（持有方据此落库、灭灯）。`base` = 落库偏移（句柄从这里起交付）。账上的行接不上 ⇒ 这一轮按「不能重放」
   * 收尾（reject + CLI 收掉，与持有方处理 replayable:false 同一个结局）。
   */
  adopt(a: {
    child: TenantPipedChild;
    journal: SeatJournal;
    base: number;
    replay: SeatReplay | null;
    turn: { resolve: PendingTurn["resolve"]; reject: PendingTurn["reject"] } | null;
    /** 1-8 · 落账 tag 里记着的上一个进程的配置目录：这只 CLI 退出时一并删掉。 */
    seatFiles?: unknown;
    /** 2026-10-25 · 接回的进程的额度归因，由调用方按**落账**的 provider + billing 算好交来（project-session adoptEngine：平台额度 / 自建端点 ⇒ null，
     *  否则 claude）—— 不按此刻的目录 / 设置猜（review#7 / #8：重启前切了模式或删了自建端点，接回的这只进程手里仍是旧的传输）。缺省 ⇒ 按 `usageProvider` 选项走。 */
    usageProvider?: "claude" | null;
    /** 2026-10-26 · 落账 tag 里的 `billing === "platform"`：这只进程走网关 ⇒ 它的轮记进台账的 platform 通道。缺省 false。 */
    billing?: boolean;
  }): void {
    this.child = a.child;
    makeResumable(a.child); // 3-2 · 接回的句柄同样跨链路（见 spawn）
    if (a.usageProvider !== undefined) this.adoptedUsageProvider = a.usageProvider;
    this.platformBilled = a.billing === true;
    this.freezeLedgerChannel();
    this.seatFiles = SeatFileSet.adopt({ projectId: this.opts.projectId ?? null }, a.seatFiles);
    try {
      this.machineCwd = seatMachinePaths({ projectId: this.opts.projectId ?? null }, { cwd: this.opts.cwd }).cwd ?? null;
    } catch {
      this.machineCwd = null; // 只用于日志：换不出就不打（不退回 Studio 视角的路径冒充机器上的）
    }
    this.spawned = true;
    this.spawnedAt = Date.now();
    this.procAt = this.spawnedAt;
    this.spawnModel = this.opts.model ?? null;
    liveSessions.add(this);
    if (this.usageProvider() === "claude") registerLiveSeat(this, "claude");
    log.info("CLI session adopted from the agent (Studio restarted mid-session)", { ...this.idFields(), pid: a.child.pid, turnInFlight: !!a.turn, replayBytes: a.replay ? a.replay.to - a.replay.from : 0, base: a.base });
    if (a.turn) {
      this.currentTurn = this.newPendingTurn(a.turn.resolve, a.turn.reject);
      this.resetIdleTimer();
      this.noteProgress("turn-start");
    }
    guardChildStdin(a.child, this.idFields());
    void this.seat.adopt(a.child, a.journal, a.base, a.replay, {
      onPid: (pid) => this.opts.onPidChange?.(pid),
      replayed: (ok) => {
        if (ok || !this.currentTurn) return;
        const turn = this.currentTurn;
        this.currentTurn = null;
        this.seat.journal?.turnEnded();
        turn.reject(Object.assign(new Error("reattach journal for this turn is incomplete (not replayable); the turn was interrupted by the Studio restart"), { code: "ERESTART_UNREPLAYABLE" }));
        void this.cancel(0, "adopted_unreplayable");
      },
    });
  }

  private newPendingTurn(resolve: PendingTurn["resolve"], reject: PendingTurn["reject"]): PendingTurn {
    return { resolve, reject, assistantText: "", partialDelivered: 0, usageIn: 0, usageOut: 0, usageCacheRead: 0, usageCacheWrite: 0, usageSeen: new Set(), sawToolUse: false, syntheticResultIgnored: false, startedAt: Date.now(), apiRetries: null, rateLimit: null };
  }

  /** 1-3 · 链路断了（会话在接入端照跑）：静默 / 停滞 / 首进展 / 轮外四根表全部停摆（各记下还剩多少）。不判死、不 reject —— 等接回。 */
  private onTransportDown(): void {
    const hadProgressTimer = this.progressTimer !== null;
    this.budgets.pause({ idle: this.idleTimer !== null, stall: this.stallTimer !== null, progress: hadProgressTimer, outOfTurn: this.outOfTurnIdleTimer !== null, extend: this.watchdogHold?.extending === true });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.clearStallTimer();
    this.clearProgressWatchdog();
    if (this.outOfTurnIdleTimer) clearTimeout(this.outOfTurnIdleTimer);
    this.outOfTurnIdleTimer = null;
    this.watchdogHold?.transportDown(); // T267 的延时窗口同样停表（同一只 PausedBudgets）
    this.progressPausedByTransport = hadProgressTimer;
    log.warn("agent link down: CLI watchdogs paused until the session is reattached", { ...this.idFields(), pid: this.child?.pid, turnInFlight: !!this.currentTurn });
  }

  /**
   * 接回了：几根表按断开时的剩余续上（不超过整份预算，地板一份预算只补一次 —— `PausedBudgets`：从前每次接回都给整份预算，一条反复眨眼的链路
   * 能让一个卡死的 CLI 永远判不死）。断开的那段不算 CLI 的静默；断开期间攒下的输出随 attach 回来，照常重置静默表。
   */
  private onTransportUp(): void {
    log.info("agent link back: CLI watchdogs resumed", { ...this.idFields(), pid: this.child?.pid });
    this.watchdogHold?.transportUp();
    if (this.outOfTurnActive) this.armOutOfTurnIdle(this.budgets.resume("outOfTurn", OUT_OF_TURN_STALL_MS));
    const progressWasArmed = this.progressPausedByTransport;
    this.progressPausedByTransport = false;
    if (!this.currentTurn) return;
    this.resetIdleTimer(this.budgets.resume("idle", this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    this.armStallTimer(this.budgets.resume("stall", this.opts.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS));
    if (progressWasArmed && this.opts.firstProgressTimeoutMs) this.armProgressWatchdog(this.budgets.resume("progress", this.opts.firstProgressTimeoutMs));
  }

  /** T66 · spawn→ready 分段（仅慢行随附）：procMs = spawn 调用→子进程真正起来；
   *  firstFrameMs = 进程起来→首条可解析 stream 帧（CLI 自身启动 + MCP/config 装载都花在
   *  这段）；initMs = 首帧→init 帧（init 即首帧时 ≈0）。段和 ≈ readyMs。缺标记的段记 -1
   *  （spawn 事件未达等异常形态，可见不可猜）。 */
  private readyBreakdown(): Record<string, number> {
    const proc = this.procAt > 0 ? this.procAt - this.spawnedAt : -1;
    const frameBase = this.procAt > 0 ? this.procAt : this.spawnedAt;
    const firstFrame = this.firstFrameAt > 0 ? this.firstFrameAt - frameBase : -1;
    const initBase = this.firstFrameAt > 0 ? this.firstFrameAt : frameBase;
    return { procMs: proc, firstFrameMs: firstFrame, initMs: Date.now() - initBase };
  }

  /** T216 · 本次 spawn 的就绪耗时与三段（ready 时定格；未就绪即死 = null，如实空值不编）。
   *  cron 席在收尾时读走它挂到 `cron task turn end` —— 那一行是 cron 轮唯一的默认通道收尾行，
   *  常规回收的 `CLI closed` 已降 debug，读数不在那里就读不到。 */
  /** T233 · 关停事实：`killedBy` 在判死/取消那一刻即有（stall 先杀后 reject，cron 席 catch 时已可读），其余进程退出后才有。 */
  closeFacts(): CloseFacts {
    return {
      killedBy: this.killedBy,
      exitKind: this.lastCloseFacts?.exitKind ?? null,
      code: this.lastCloseFacts?.code ?? null,
      signal: this.lastCloseFacts?.signal ?? null,
      // T250 · 只有 stall 判死才有现场；别的死法零新增
      ...(this.killedBy === "stall" && this.stallFacts ? { stall: { ...this.stallFacts } } : {}),
    };
  }

  /** T357 · 这只进程收尾时写在 `CLI closed` 上的四格（`killedBy` 是**归因之后**的那个，含接入端账本回查的结果）；还没收尾 ⇒ null。
   *  `closeFacts().killedBy` 只说「这个实例自己有没有动手」，接入端替我们收掉的会话在那里是 null。 */
  exitFacts(): { killedBy: string | null; exitKind: string | null; code: number | null; signal: string | null } | null {
    const f = this.lastCloseFacts;
    return f ? { killedBy: f.killedBy, exitKind: f.exitKind, code: f.code, signal: f.signal } : null;
  }

  readyStats(): { readyMs: number | null; breakdown: Record<string, number> | null } {
    return { readyMs: this.readyMs, breakdown: this.readyBreakdownSnap };
  }

  /** 生命周期日志的身份列（T57）：项目 + 此刻在跑的轮。四个日志点共用同一份 ——
   *  各写各的必然漂开，而这次事故要的就是"任意一条都能单独定位"。 */
  private idFields(): { projectId: string | null; turnId: string | null } {
    return { projectId: this.opts.projectId ?? null, turnId: this.opts.currentTurnId?.() ?? null };
  }

  private writeJson(obj: unknown): boolean {
    if (this.seat.replaying) return false; // 1-3：接回重放期间不往 CLI 写任何东西（那些帧上一个进程写过了）
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch (err) {
      log.warn("writeJson failed", { err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** stdout 到了字节（实时的，或接回时账上重放的；切行、进账在 attached-seat）：活性与字节计数。 */
  private onOutBytes(bytes: number): void {
    this.bytesOut += bytes; // T233
    this.noteOutputBytes(); // T267
    // B41 · 这里**不许**做人等收线。旧实现"任何新 stdout = 工具结果回来了"正是 ask 被
    // 停滞看门狗误杀的根因：partial 模式下 tool_use 后毫秒级必有 message_stop 等尾随帧。
    // 收线只认这只 ask 自己的 tool_result（handleUserEvent 按 humanWaitToolIds 对账）
    // 或宿主腿的 ask-close（setExternalAskWaiting）。
    this.resetIdleTimer();
  }

  /**
   * init 帧里的 MCP 健康检查。这一帧是**第一处**说这件事的地方（B9 之前是唯一一处）——
   * 终局失败当场就报；"还在连"的那几台交给 `scheduleMcpRecheck` 隔几秒用 `mcp_status` 再问一次。
   *
   * 不在这里判"该不该报"以外的任何事：判据全在 `mcp-health.ts` 的纯函数里，
   * 冒烟直接驱动那张真值表，不必起真 CLI。
   */
  private reportMcpHealth(event: Record<string, unknown>): void {
    if (this.seat.replaying) return; // 1-3：接回重放里的 init 帧上一个进程已经报过（不重复上屏、不再发复核请求）
    const expected = this.opts.expectedMcpServers;
    // 没传 `--mcp-config` 就没有期望，自然也谈不上缺席
    if (!expected?.length || !this.opts.callbacks?.onMcpProblems) return;
    const servers = Array.isArray(event["mcp_servers"]) ? (event["mcp_servers"] as { name?: unknown; status?: unknown }[]) : undefined;
    const errors = Array.isArray(event["mcp_server_errors"]) ? (event["mcp_server_errors"] as { name?: unknown; type?: unknown; message?: unknown }[]) : undefined;
    const { problems, connecting } = diagnoseMcp(expected, { servers, errors });
    if (problems.length > 0) {
      // T102：多项目并发时这条 WARN 必须自带"哪个项目哪轮"——身份走 idFields() 实时读数
      // （现成来源，不重新推断）；载荷纪律不变：除身份两键外只有 problems（见下方密钥注释）。
      log.warn("MCP server(s) unavailable for this engine session", { ...this.idFields(), problems });
      this.opts.callbacks.onMcpProblems(problems);
    }
    // **还在连的不上屏**（B9）：init 那一刻握手常常没完成（`genkiai-ask-user` 是现拉的 node
    // 子进程），此时宣判"ask 卡开不出来"是误报 —— 生产里 9 次全是这一种。隔几秒复核。
    if (connecting.length > 0) this.scheduleMcpRecheck(connecting);
  }

  /**
   * **延迟复核**（B9，Ethan 拍板 B 案）：init 时还在连的那几台，`MCP_RECHECK_DELAY_MS`
   * 之后用 CLI 官方的控制请求 `{"subtype":"mcp_status"}` 再查一次 —— 仍不是 connected 才报。
   *
   * 为什么值得多这一趟：只做"pending 不报"会把 T43「不静默」那半个承诺丢掉
   * （真卡死在 pending 就永远没人知道）。这条控制请求是 CLI 自己的接口
   * （SDK 的 `mcpServerStatus()` 走的同一条），不是我们硬塞的私货。
   *
   * **查不到就什么都不说**：请求发不出去、CLI 不认、或超时没回执 —— 一律只落一条本地日志。
   * "我没查到" ≠ "它不可用"，把不确定当告警正是 B9 要治的那个病。
   */
  private scheduleMcpRecheck(connecting: string[]): void {
    if (this.mcpRecheckTimer || this.mcpStatusReq) return; // 一轮只复核一次
    this.mcpRecheckTimer = setTimeout(() => {
      this.mcpRecheckTimer = undefined;
      if (!this.child) return; // 会话已经收了：不再打扰
      const id = `mcp-recheck-${Date.now().toString(36)}`;
      const askedAt = Date.now();
      if (!this.writeJson({ type: "control_request", request_id: id, request: { subtype: "mcp_status" } })) {
        log.debug("mcp recheck: could not write control_request", { connecting });
        return;
      }
      this.mcpStatusReq = { id, connecting, askedAt };
      setTimeout(() => {
        if (this.mcpStatusReq?.id !== id) return;
        this.mcpStatusReq = undefined;
        log.debug("mcp recheck: no control_response before timeout — 不下结论", { connecting });
      }, MCP_RECHECK_TIMEOUT_MS).unref?.();
    }, MCP_RECHECK_DELAY_MS);
    this.mcpRecheckTimer.unref?.();
  }

  /**
   * `mcp_status` 的回执：只判 init 时还在连的那几台，回执里没提到的一律不报（见 recheckMcp）。
   *
   * ⚠️ **回执里带密钥，绝不整段落日志**（2026-08-02 拿真 CLI 实测发现）：每台 server 除
   * `name`/`status` 外还带 `config`，HTTP 型的里面就是
   * `headers.Authorization: "Bearer sk_live_…"`。所以这里**只取 name/status**，
   * 日志只写 `problems`（server + kind + detail）与错误字符串 —— 谁要是顺手加个
   * `{ payload }` / `{ servers }` 进 log，一把线上密钥就进了 pm2 日志。
   * 守卫在 `mcp-health-smoke` 里钉着这条。
   */
  private onMcpStatusResponse(event: Record<string, unknown>): void {
    const req = this.mcpStatusReq;
    const res = event["response"] as Record<string, unknown> | undefined;
    if (!req || !res || res["request_id"] !== req.id) return;
    this.mcpStatusReq = undefined;
    if (res["subtype"] !== "success") {
      log.debug("mcp recheck: CLI 拒绝了 mcp_status —— 不下结论", { error: res["error"] });
      return;
    }
    const payload = res["response"] as Record<string, unknown> | undefined;
    const servers = Array.isArray(payload?.["mcpServers"]) ? (payload["mcpServers"] as { name?: unknown; status?: unknown }[]) : null;
    if (!servers) {
      log.debug("mcp recheck: 回执里没有 mcpServers —— 不下结论");
      return;
    }
    const problems = recheckMcp(req.connecting, servers, Date.now() - req.askedAt);
    if (problems.length === 0) return; // 连上了：一条噪音都不产生（这正是 B9 的常态）
    // T102：复核路是生产常态告警路径，身份同 init 路——idFields() 打日志这一刻现取
    // （复核晚 8s，轮次可能已切换/结束，缓存 spawn 时的值就是错账）。
    log.warn("MCP server(s) still unavailable after recheck", { ...this.idFields(), problems });
    this.opts.callbacks?.onMcpProblems?.(problems);
  }

  private onStderr(chunk: Buffer): void {
    this.bytesErr += chunk.length;
    this.noteOutputBytes(); // T267
    this.resetIdleTimer();
    const text = chunk.toString();
    this.stderrTail = (this.stderrTail + text).slice(-2048);
    this.opts.callbacks?.onStderr?.(text);
  }

  private withStderrTail(msg: string): string {
    // stderr 有料带 stderr；stderr 空带 stdout 杂音（真实撞限/崩溃横幅形态）——头尾双留，
    // 绝不再留空尾巴（T160 ②，chat 一次性时代的同一条纪律搬进共用传输）。
    if (this.stderrTail) return `${msg} | stderr tail: ${this.stderrTail}`;
    if (this.rawOutBuf.hasText) return `${msg} | stdout tail: ${this.rawOutBuf.render()}`;
    return msg;
  }

  /** T261 · `system/api_retry` 帧记进本轮账本：字段抠不到就不计，绝不造数。 */
  private noteApiRetry(event: Record<string, unknown>): void {
    const turn = this.currentTurn;
    if (!turn) return;
    const acc = turn.apiRetries ?? (turn.apiRetries = { attempts: 0, maxRetries: null, totalDelayMs: 0, statuses: [] });
    acc.attempts += 1;
    if (typeof event.max_retries === "number" && Number.isFinite(event.max_retries)) acc.maxRetries = event.max_retries;
    if (typeof event.retry_delay_ms === "number" && Number.isFinite(event.retry_delay_ms)) acc.totalDelayMs += Math.max(0, event.retry_delay_ms);
    if (typeof event.error_status === "number" && Number.isFinite(event.error_status)) acc.statuses.push(event.error_status);
  }

  /** T261 · 顶层 `rate_limit_event` 帧：只提枚举/数字几格，本轮最近一帧覆盖前一帧。
   *  2026-09-28 · 帧里的 `unifiedWindows`（5h / 7d 用量；本席位跑 Fable 时另有 Fable 周窗）记给这只席位拿的账号 —— setup-token 账号的额度读数就靠它。 */
  private noteRateLimit(event: Record<string, unknown>): void {
    const turn = this.currentTurn;
    const info = event.rate_limit_info;
    if (!info || typeof info !== "object") return;
    const r = info as Record<string, unknown>;
    // 接回重放里的帧是旧读数（上一个进程当时已经记过）：不再记，免得盖掉此后更新的读数（1-3 MAJOR 6 同一条纪律）
    if (this.usageProvider() === "claude" && !this.seat.replaying) noteClaudeQuotaObserved(this.credAccount, this.credTokenAt, windowsFromUnified(r.unifiedWindows, isFableModel(this.spawnModel)), "turn");
    if (!turn) return;
    const str = (k: string): string | null => (typeof r[k] === "string" ? (r[k] as string) : null);
    turn.rateLimit = {
      status: str("status"),
      rateLimitType: str("rateLimitType"),
      overageStatus: str("overageStatus"),
      overageDisabledReason: str("overageDisabledReason"),
      resetsAt: typeof r.resetsAt === "number" && Number.isFinite(r.resetsAt) ? (r.resetsAt as number) : null,
    };
  }

  /** T261 · result 帧终轮的失败也要自证进程/轮事实：pid / uptimeMs / turnMs / readyMs 与 close 路径同一
   *  并集，同一个 now 取（turnMs ≤ uptimeMs，T197 口径）。未就绪就死 readyMs=null，如实空值不编。 */
  private turnProcFacts(turn: PendingTurn, now: number): { pid: number | null; uptimeMs: number | null; turnMs: number | null; readyMs: number | null } {
    return {
      pid: this.child?.pid ?? null,
      uptimeMs: this.spawnedAt > 0 ? Math.max(0, now - this.spawnedAt) : null,
      turnMs: turn.startedAt > 0 ? Math.max(0, now - turn.startedAt) : null,
      readyMs: this.readyMs,
    };
  }

  /** 失败 Error 上带的账号归因：这只进程起进程时钉的 Claude 账号（`credAccount`）。对话席与引擎聊天轮的失败行据它写 accountId / configDir，
   *  切号之后还跑在旧账号上的在途轮失败时，行上写的是它自己的账号。不是 Claude 账号进程（自建端点 / 平台额度）⇒ 不带这一格。 */
  private accountFacts(): { accountId?: string | null } {
    return this.usageProvider() === "claude" ? { accountId: this.credAccount } : {};
  }

  /** T261 · 本轮的重试账 / 限额帧：见过才挂，缺列不造数（无重试的失败行就没有这两格）。 */
  private turnRetryFacts(turn: PendingTurn): { apiRetries?: ApiRetryAccount; rateLimit?: RateLimitFacts } {
    return { ...(turn.apiRetries ? { apiRetries: turn.apiRetries } : {}), ...(turn.rateLimit ? { rateLimit: turn.rateLimit } : {}) };
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.rawOutBuf.push(`${line}\n`); // 非 JSON 杂音：头尾双留，失败上抛时是唯一的现场（T160）
      return;
    }
    if (this.firstFrameAt === 0) this.firstFrameAt = Date.now();

    const type = event.type as string | undefined;

    // T261 · 上游重试 / 限额帧**先结构化记账**，再照旧走下面的分发（它们最终落 rawOutBuf 的
    // 漏网口，err 正文形态不变）：失败 reject 随带本轮的账，读日志的人不必再从 300 字节尾窗里
    // 数 attempt。轮外的帧（bootstrap / 轮外序列）不记进任何一轮。
    if (type === "system" && event.subtype === "api_retry") this.noteApiRetry(event);
    else if (type === "rate_limit_event") this.noteRateLimit(event);

    // `mcp_status` 复核的回执（B9）——只有我们发过请求时才会有，别的控制帧一律不管
    if (type === "control_response" && this.mcpStatusReq) {
      this.onMcpStatusResponse(event);
      return;
    }

    // 真进展白名单：turn 实际在推进的证据才解除看门狗。
    // init / rate_limit_event 等 pre-API 事件在模型不可用时照样出现，不算数。
    // stream_event 只在 API 流真正打开后出现 —— 是真进展。
    const isProgress =
      type === "assistant" ||
      type === "user" ||
      type === "result" ||
      type === "stream_event" ||
      (type === "system" && event.subtype !== "init");
    if (isProgress) this.clearProgressWatchdog();

    // B26 · 停滞看门狗的实质进展：system 帧走**白名单**（grade#1 R1 反例修法）——
    // 「非 init 皆进展」会让未来 CLI 的周期性 status/rate_limit 心跳把停滞看门狗永续命，
    // 与事故里 TaskOutput 心跳续命 raw-I/O 看门狗是同一个病在上一层复发。
    // 白名单 = rubric 点名的两类：bg 任务四事件（真实任务状态变化）+ compact 进展帧。
    // assistant / user 帧**不在这里**记 —— 要按块分类（阻塞等待类心跳不算），见各自 handler。
    if (type === "system") this.noteWaitTargetsFromTaskFrame(event);
    if (type === "system" && this.isSubstantiveSystemEvent(event) && !this.isBlockedWaitTaskFrame(event)) {
      this.noteProgress(`system:${String(event.subtype ?? "?")}`);
    }

    // token 级部分增量（--include-partial-messages）：只取主会话、在轮中的 text_delta。
    // thinking/tool 增量不进聊天；子代理（parent_tool_use_id 非空）产出不属于主时间线。
    if (type === "stream_event") {
      if (this.currentTurn && event.parent_tool_use_id == null) {
        const ev = event.event as Record<string, unknown> | undefined;
        if (ev?.type === "content_block_delta") {
          const delta = ev.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
            this.currentTurn.assistantText += delta.text;
            this.currentTurn.partialDelivered += delta.text.length;
            this.opts.callbacks?.onAssistantText?.(delta.text);
            this.noteProgress("text-delta"); // B26：文本增量 = 实质进展
          }
        }
      }
      return;
    }

    if (type === "system" && event.subtype === "init") {
      // T57 · ready 埋点：init 是 CLI「起来了、能收活了」的第一个信号，所以 spawn→init 就是
      // 真正的启动耗时。**每次 spawn 只打一条**（readyLogged 兜住 CLI 重发 init 的情形）。
      if (!this.readyLogged && this.spawnedAt > 0) {
        this.readyLogged = true;
        // T66 · 慢 spawn 归因：readyMs 超阈值（默认 5s，STUDIO_READY_SLOW_MS 可缩）才随行
        // 分段 breakdown —— 快行不背噪音；29417ms 这类事故行从此能指认慢在哪段。
        const readyMs = Date.now() - this.spawnedAt;
        this.readyMs = readyMs;
        // 慢行才有分段，且**就地定格**（见 readySlowBreakdown 的头注：到 close 再算就不是它了）
        this.readyBreakdownSnap = this.readyBreakdown();
        if (readyMs > readySlowMs()) this.readySlowBreakdown = this.readyBreakdownSnap;
        // 阶段行（stage）：readyMs 由 `CLI closed` 吃下（慢行的 breakdown 留在本行，另有 `CLI ready slow` WARN）
        this.procSpan().stage("CLI ready", {
          ...this.idFields(),
          pid: this.child?.pid,
          readyMs,
          ...(this.readySlowBreakdown ? { breakdown: this.readySlowBreakdown } : {}),
        });
        // T233 · 慢到 readyWarnMs（缺省 10s）就**当场**告警：此前 `CLI ready` 整行 debug，36s 的冷启动只能等 1–2h 后的关闭行复述（AUDIT 28bcaf70）。
        // 正常 ready 零新增行。带当时的机器现场：负载 / 空闲内存 / 同时在跑的 CLI 数。
        if (readyMs > readyWarnMs()) {
          log.warn("CLI ready slow", {
            ...this.idFields(),
            pid: this.child?.pid,
            readyMs,
            breakdown: this.readyBreakdownSnap,
            loadavg: os.loadavg().map((v) => Math.round(v * 100) / 100),
            freeMemMb: Math.round(os.freemem() / 1048576),
            runningCli: liveSessions.size,
          });
        }
      }
      const sid = event.session_id as string | undefined;
      if (sid && sid !== this.sessionId) {
        this.sessionId = sid;
        this.opts.callbacks?.onSessionId?.(sid);
      }
      // **这一帧此前只取 session_id、其余整个丢掉** —— 而 MCP 挂没挂上只在这里说一次。
      // 判据与文案都在 `mcp-health.ts`（纯函数，与冒烟共用同一张真值表）。
      this.reportMcpHealth(event);
      // 2026-09-21 · 工具面对账：宿主按名字依赖的工具这一版 CLI 还在不在（只报告、不阻断、零模型调用）。
      reportToolSurface(event, {
        toolsWhitelist: this.opts.toolsWhitelist,
        disallowedTools: ["AskUserQuestion", ...UNUSED_BUILTIN_TOOLS, ...(this.opts.extraDisallowedTools ?? [])],
        fullAccess: this.opts.bypassPermissions === true,
        ...this.opts.toolContract,
      }, this.idFields(), this.spawnBinIdentity);
      return;
    }

    // 压缩进展：start = {status:"compacting"}；end = {status:null, compact_result:"success"|"failed", compact_error?}
    if (type === "system" && event.subtype === "status") {
      const status = event.status as string | null | undefined;
      const compactResult = event.compact_result as string | undefined;
      if (status === "compacting") {
        this.opts.callbacks?.onCompactStatus?.({ compacting: true });
      } else if (compactResult === "success" || compactResult === "failed") {
        this.opts.callbacks?.onCompactStatus?.({
          compacting: false,
          result: compactResult,
          error: typeof event.compact_error === "string" ? event.compact_error : undefined,
        });
      }
      return;
    }

    if (type === "system" && event.subtype === "compact_boundary") {
      const meta = event.compact_metadata as Record<string, unknown> | undefined;
      this.opts.callbacks?.onCompactBoundary?.({
        trigger: typeof meta?.trigger === "string" ? meta.trigger : undefined,
        preTokens: typeof meta?.pre_tokens === "number" ? meta.pre_tokens : undefined,
        postTokens: typeof meta?.post_tokens === "number" ? meta.post_tokens : undefined,
      });
      return;
    }

    if (type === "system" && event.subtype === "task_started") {
      const taskId = event.task_id as string | undefined;
      const description = event.description as string | undefined;
      const taskType = event.task_type as string | undefined;
      if (taskId) {
        this.bgTaskInfo.set(taskId, { description });
        this.seenBgTaskIds.add(taskId);
        this.opts.callbacks?.onBackgroundTaskStart?.(taskId, description, taskType);
      }
      return;
    }

    if (type === "system" && event.subtype === "task_updated") {
      const patch = event.patch as Record<string, unknown> | undefined;
      const status = bgTaskEndStatus(patch?.status);
      if (status) {
        const taskId = event.task_id as string | undefined;
        if (taskId) {
          const info = this.bgTaskInfo.get(taskId);
          this.bgTaskInfo.delete(taskId);
          this.untrackBgOutput(taskId); // T250 · 任务终态帧本身就是实质进展（system 白名单），之后不再看它的文件
          this.opts.callbacks?.onBackgroundTaskEnd?.(taskId, status, info?.description, "task_updated");
        }
      }
      return;
    }

    if (type === "system" && event.subtype === "task_progress") {
      const taskId = event.task_id as string | undefined;
      const description = event.description as string | undefined;
      const rawUsage = event.usage as Record<string, unknown> | undefined;
      const totalTokens = typeof rawUsage?.["total_tokens"] === "number" ? (rawUsage["total_tokens"] as number) : undefined;
      const toolUses = typeof rawUsage?.["tool_uses"] === "number" ? (rawUsage["tool_uses"] as number) : undefined;
      const usage = totalTokens !== undefined || toolUses !== undefined ? { totalTokens, toolUses } : undefined;
      if (taskId) this.opts.callbacks?.onBackgroundTaskProgress?.(taskId, description, usage);
      return;
    }

    // task_notification：同步 Bash 的对账终态（bg 路径已被 task_updated 消掉则跳过）。
    if (type === "system" && event.subtype === "task_notification") {
      const taskId = event.task_id as string | undefined;
      const status = event.status as string | undefined;
      // 孤儿通知：task id 不是本进程起的（没见过它的 task_started）且终态是 stopped —— 上一个进程
      // 被杀时留下的后台任务，CLI 开机替它补的终态。summary 文案随孤儿个数变（实测一个 / 两个各一种），不作判据。
      if (taskId && status === "stopped" && !this.seenBgTaskIds.has(taskId)) this.sawOrphanTaskNotice = true;
      const end = bgTaskEndStatus(status);
      if (taskId && end && this.bgTaskInfo.has(taskId)) {
        const info = this.bgTaskInfo.get(taskId);
        this.bgTaskInfo.delete(taskId);
        this.untrackBgOutput(taskId); // T250
        this.opts.callbacks?.onBackgroundTaskEnd?.(taskId, end, info?.description, "task_notification");
      }
      return;
    }

    if (type === "assistant") {
      this.handleAssistantEvent(event);
      return;
    }

    if (type === "user") {
      this.handleUserEvent(event);
      return;
    }

    // 走到这里 = 前面没有任何分支消费这一帧。非 result 的漏网帧（`{"type":"error",...}`
    // 撞限形态 / 未知帧型）进头尾留存 —— 它们往往就是死因本身（真实撞限形态 stderr 为空、
    // 错误只写在 stdout 的这类行里；旧 chat 席的 outBuf 无差别留存，这里是收窄版等价物）。
    if (type !== "result") {
      this.rawOutBuf.push(`${trimmed}\n`);
      return;
    }
    if (type === "result") {
      const sid = event.session_id as string | undefined;
      if (sid && sid !== this.sessionId) {
        this.sessionId = sid;
        this.opts.callbacks?.onSessionId?.(sid);
      }
      // modelUsage[model].contextWindow = 该模型真实上下文窗口
      const modelUsage = event.modelUsage as Record<string, Record<string, unknown> | undefined> | undefined;
      if (modelUsage && this.opts.callbacks?.onModelWindow) {
        for (const [model, mu] of Object.entries(modelUsage)) {
          const win = mu?.contextWindow;
          if (typeof win === "number" && win > 0) this.opts.callbacks.onModelWindow(model, win);
        }
      }
      const resultText = typeof event.result === "string" ? event.result : "";
      const turn = this.currentTurn;
      if (turn) {
        // ── resume 自举合成轮的 result 不许终结用户轮（PendingTurn.syntheticResultIgnored
        // 头注即事故全貌）。判据以**肯定性证据**为锚（audit#2 finding①·major：`every()` 在空
        // modelUsage 上空真，会把「出厂降级形态 = 空 usage 对象」的合法空成功轮误扣 30 分钟
        // 到停滞 reject）——五条**全中**才算合成 bootstrap：① 本 stream 自上一个 result 以来
        // **真的出现过** `<synthetic>` 的 "No response requested." 帧（sawSyntheticBootstrap，
        // handleAssistantEvent 置位、任一 result 过手即清——bootstrap 噪音窗口只活到它自己的
        // result 为止）；② 成功形（错误 result 是死亡通知，照旧走 reject 路）；③ modelUsage
        // 里没有任何真实模型；④ result 文本为空或恰为那句话；⑤ 本轮零正文零工具。
        // 只忽略一次；彻底没有后续 result 时停滞看门狗（noteProgress 的 stall reject）兜底。
        //
        // **形态二（2026-09-21，CLI ≥2.1.274 本机逐帧实测 + pioneer 2.1.278 生产转写同形）**：开机不再有
        // `<synthetic>` 帧，孤儿任务改走 `system task_notification`(stopped) ＋ 一个**零轮**空 result
        // （两个孤儿也只有这一发）。肯定性证据换成 sawOrphanTaskNotice ＋ `num_turns === 0` ＋ **这一发自己没有
        // 模型用量**（`duration_api_ms` 为 0 或缺席、`usage` 的 token 全 0）—— 真用户轮成功收尾至少调过一次模型
        // （num_turns ≥ 1），G5 那种出厂降级空轮（num_turns:1）照旧立即空收。
        // **不看 `modelUsage`**（T359）：CLI 2.1.325 的同一发带着**整个会话的累计** modelUsage（真实模型名、costUSD 不为 0），
        // 2.1.274 时是 `{}`。按「modelUsage 为空」判漏过它 ⇒ 点 stop（杀掉开着后台任务的 CLI）后再发消息，用户轮被空收、
        // 真答案与工具全成轮外（Saturn deeptrade 2026-11-19）。`noRealModel` 只属于 `<synthetic>` 帧那一形。
        // 其余三条（成功形 / 只忽略一次 / 零正文零工具）两形态共用。
        {
          const errorish = event.is_error === true || typeof event.api_error_status === "number";
          const muKeys = event.modelUsage ? Object.keys(event.modelUsage as Record<string, unknown>) : [];
          const noRealModel = muKeys.every((m) => m === "<synthetic>");
          const body = turn.assistantText.trim();
          const syntheticFrameBoot =
            this.sawSyntheticBootstrap // 肯定性证据：没见过 bootstrap 帧就没有可忽略的噪音
            && noRealModel
            && (resultText === "" || resultText === "No response requested.")
            && (body === "" || body === "No response requested.");
          const orphanNoticeBoot =
            this.sawOrphanTaskNotice
            && event.num_turns === 0
            && resultUsedNoModel(event)
            && resultText === ""
            && body === "";
          if (
            (syntheticFrameBoot || orphanNoticeBoot)
            && !errorish
            && !turn.syntheticResultIgnored
            && !turn.sawToolUse // 纯工具收声轮是合法空收（[mock:toolonly] 同形），不许扣
          ) {
            turn.syntheticResultIgnored = true;
            this.sawSyntheticBootstrap = false; // 噪音已消费——不许再扣下一个空 result
            this.sawOrphanTaskNotice = false;
            log.warn("synthetic bootstrap result ignored; keeping user turn in flight", {
              ...this.idFields(),
              pid: this.child?.pid,
              sessionId: this.sessionId,
              form: syntheticFrameBoot ? "synthetic_frame" : "orphan_task_notice",
              resultText,
              modelUsageKeys: muKeys,
            });
            return;
          }
        }
        this.sawSyntheticBootstrap = false; // 任一 result 过手即出 bootstrap 窗口
        this.sawOrphanTaskNotice = false;
        this.currentTurn = null;
        this.seat.journal?.turnEnded(); // 1-3：轮收尾当场落账（本轮行丢掉，偏移回到这一行之后）
        if (this.idleTimer) {
          clearTimeout(this.idleTimer);
          this.idleTimer = null;
        }
        this.clearStallTimer(); // B26：轮已终结，停滞看门狗随轮撤下
        this.watchdogHold?.release("turn_end"); // T267 · 轮自己收尾了：在问的那一问撤回
        // 错误 result 是一轮的死亡通知，不是产出（B21 bugfind #1 @ 1c1d32e9）：失效 resume
        // 时 CLI 只吐 {subtype:"error_during_execution", is_error:true, errors:[...]} 一个事件
        // （`result` 字符串字段缺失）就退 code=1 —— 按成功 resolve 会把它吞成"空文本成功轮"，
        // 发布层零可见、runTurn 的 catch（resume 自愈 / Turn failed 落行）全部旁路。
        // reject 并把 errors[] 原文带进 message，自愈正则（project-session "No conversation
        // found|..."）才接得住。
        // **数值 `api_error_status` 同判错**（review#1 major @ 9ae7f1fd）：真实撞限形态是
        // `subtype:"success" + api_error_status:429 + spend-limit 文案`后 exit 1（T112 保留
        // 夹具 mock-cli `[mock:fail429]`）。旧一次性 chat 跑法等进程 close 按非零退出 reject，
        // 长活会话在 result 帧就终结一轮 —— 只认 is_error 会把 spend-limit 文案当正常答案
        // resolve，失败连败/归因/用户可见失败处理全旁路。结构化字段（apiErrorStatus/
        // resultText）挂上 Error 带给消费方（chat 失败归因优先读它，T112 口径）。
        const apiErrorStatus = typeof event.api_error_status === "number" ? (event.api_error_status as number) : null;
        if (event.is_error === true || apiErrorStatus !== null) {
          const subtype = typeof event.subtype === "string" ? event.subtype : "error";
          const errors = Array.isArray(event.errors)
            ? (event.errors as unknown[]).filter((e): e is string => typeof e === "string")
            : [];
          const detail = errors.join("; ") || resultText || subtype;
          const usageFields = {
            ...this.idFields(),
            pid: this.child?.pid,
            sessionId: this.sessionId,
            subtype,
            ...(apiErrorStatus !== null ? { api_error_status: apiErrorStatus } : {}),
          };
          // audit @ 2deeb563 F2 · 归因 provider 由宿主传入（缺省 claude）；自建端点传 null ⇒ 撞限文案**只落日志**，
          // 不进 sink —— 否则会被记成 Claude 账号额度拒绝，走切号 + 重启服务，而那治不了自建端点。
          const usageProvider = this.usageProvider();
          // 归因到这只进程起进程时钉的账号：切号之后在途轮还跑在旧账号上，窗口取旧账号的（cli-usage `logCliUsageLimitRejection`）
          if (usageProvider) logCliUsageLimitRejection(usageProvider, detail, usageFields, Date.now(), this.credAccount);
          // 2026-10-25 · 网关的 402 = 这个 Space 的平台额度用完（`quota_for_entity_exceeded`）：不是账号额度，单独一行好 grep；对话席另发罐头通告
          else if (apiErrorStatus === 402) log.warn("platform AI credits exhausted (gateway HTTP 402)", { ...usageFields, provider: "platform" });
          else if (isCliUsageLimitRejection(detail)) log.info("CLI usage limit rejection on custom endpoint (not attributed)", { ...usageFields, provider: "custom" });
          // W6（决议 40 ⑤）· 令牌账号吃到 401 = 这把令牌死了（CLI 不会自己续 env 令牌）⇒ 记号 → 额度行「登录已过期」→ 重签
          if (usageProvider === "claude" && apiErrorStatus === 401) noteClaudeTokenRejected(this.credAccount ?? undefined, this.credTokenAt);
          const label = apiErrorStatus !== null ? `${subtype}, api_error_status=${apiErrorStatus}` : subtype;
          // W6 review#3 #1 · 失败轮烧掉的 token 同样进台账：错误 result 帧照样带 usage（429 / 529 / 401 那一轮的
          // 输入 token 已经花了），只记成功轮会让「谁把额度烧掉的」少算最贵的那些轮。
          const failedUsage = this.turnUsage(turn, event, modelUsage);
          const failedChannel = this.ledgerChannel();
          if (failedUsage && failedChannel) noteTokenUsage(this.opts.projectId ?? null, "claude", failedChannel, failedUsage);
          // T261 · 这条 reject 从前只带 apiErrorStatus/resultText —— 进程/轮事实只在 close 路径装配，
          // 于是一条 result 帧就终结的失败（529 上游过载那一窗）在对话席失败行上三格空。现在与 close
          // 路径同一并集（proc: pid/uptimeMs/turnMs/readyMs），另带本轮 api_retry 账与 rate_limit 帧。
          const failedAt = Date.now();
          turn.reject(
            Object.assign(new Error(this.withStderrTail(`CLI turn errored (${label}): ${detail}`)), {
              ...(apiErrorStatus !== null ? { apiErrorStatus } : {}),
              ...(resultText ? { resultText } : {}),
              proc: this.turnProcFacts(turn, failedAt),
              ...this.turnRetryFacts(turn),
              ...this.accountFacts(),
            }),
          );
        } else {
          const text = resultText || turn.assistantText;
          const usage = this.turnUsage(turn, event, modelUsage);
          // W6（决议 40 ⑦）· 按项目 token 台账：Claude 账号通道记 subscription、网关通道记 platform（2026-10-26）；自建端点不进台账
          const channel = this.ledgerChannel();
          if (usage && channel) noteTokenUsage(this.opts.projectId ?? null, "claude", channel, usage);
          turn.resolve({ text, sessionId: this.sessionId ?? undefined, usage });
        }
      } else {
        this.sawOrphanTaskNotice = false; // 零轮 result 赶在用户轮写入之前到（流先起、轮后到）：窗口就此关闭
        if (this.outOfTurnActive) {
          this.sawSyntheticBootstrap = false; // bootstrap result 在轮外被消费也算出窗
          this.endOutOfTurn();
        }
      }
      return;
    }
  }

  /** T64 · 本轮 usage 台账收口：优先帧累计（handleAssistantEvent 去重后的和）；一帧都没
   *  收到时回落 result 事件自带的 usage 总计（真 CLI 每轮 result 都带，模型名从 modelUsage
   *  的键里取、滤掉 `<synthetic>`）。两边都空 = 本引擎无 usage 帧 → 返回 undefined，
   *  上层降级为仅时长（**缺席而不是伪造 0**）。 */
  private turnUsage(turn: PendingTurn, event: Record<string, unknown>, modelUsage?: Record<string, Record<string, unknown> | undefined>): RunUsage | undefined {
    if (turn.usageIn > 0 || turn.usageOut > 0) {
      return { inputTokens: turn.usageIn, outputTokens: turn.usageOut, ...(turn.usageModel ? { model: turn.usageModel } : {}), cacheReadTokens: turn.usageCacheRead, cacheWriteTokens: turn.usageCacheWrite };
    }
    const ru = event.usage as Record<string, unknown> | undefined;
    if (!ru) return undefined;
    const n = (k: string) => (typeof ru[k] === "number" ? (ru[k] as number) : 0);
    const inputTokens = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
    const outputTokens = n("output_tokens");
    if (inputTokens <= 0 && outputTokens <= 0) return undefined;
    const model = modelUsage ? Object.keys(modelUsage).find((m) => m !== "<synthetic>") : undefined;
    return { inputTokens, outputTokens, ...(model ? { model } : {}), cacheReadTokens: n("cache_read_input_tokens"), cacheWriteTokens: n("cache_creation_input_tokens") };
  }

  private handleAssistantEvent(event: Record<string, unknown>): void {
    const message = event.message as Record<string, unknown> | undefined;
    // 子代理（Agent 工具，parent_tool_use_id 非空）的整帧：正文与上下文占用都不属于主时间线 ——
    // 与 stream_event 分支同一判据。此前只滤了增量、整帧照投：子代理的叙述与数千字终报经下面
    // 「补投余量」整段进了主回复（2026-09-23 Ethan 报的「回复前置一大段英文」）。
    // 工具 chip、用量台账、进展记账照旧 —— 主轮阻塞在 Agent 上时，子代理的活动就是本轮的真进展。
    const fromSubagent = event.parent_tool_use_id != null;

    // 真实上下文占用 = 本次 API 响应 usage 各项之和（synthetic 事件全 0，跳过）
    const model = message?.model as string | undefined;
    const usage = message?.usage as Record<string, unknown> | undefined;
    if (model && model !== "<synthetic>" && usage) {
      const n = (k: string) => (typeof usage[k] === "number" ? (usage[k] as number) : 0);
      if (this.opts.callbacks?.onContextUsage && !fromSubagent) {
        const contextTokens = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens") + n("output_tokens");
        if (contextTokens > 0) this.opts.callbacks.onContextUsage({ model, contextTokens });
      }
      // T64 · 每轮用量台账：同一条消息事件会重发两次 —— 按 message.id 去重只计一次
      //（无 id 的帧按到即计，真 CLI 的 assistant 消息都带 API message id）
      const turn = this.currentTurn;
      const mid = typeof message?.id === "string" ? (message.id as string) : null;
      if (turn && (!mid || !turn.usageSeen.has(mid))) {
        if (mid) turn.usageSeen.add(mid);
        turn.usageIn += n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
        turn.usageOut += n("output_tokens");
        turn.usageCacheRead += n("cache_read_input_tokens");
        turn.usageCacheWrite += n("cache_creation_input_tokens");
        turn.usageModel = model;
      }
    }

    const content = message?.content as unknown;
    if (!Array.isArray(content)) return;

    // resume 自举的合成帧（model:"<synthetic>" 且全文恰为 CLI 的 "No response requested."）
    // 是 CLI 记账不是模型产出——不进 assistantText、不投递、不触发轮外序列（result 侧的
    // 合成 bootstrap 守卫同源）。其余 synthetic 帧（usage 全 0 的补帧）照旧走原路，
    // 只在上面的 usage 台账处被跳过。判据故意收到「恰为这一句」——宁漏勿扩。
    if (model === "<synthetic>") {
      const syntheticText = content
        .filter((b): b is Record<string, unknown> => (b as Record<string, unknown>).type === "text")
        .map((b) => (typeof b.text === "string" ? b.text : ""))
        .join("")
        .trim();
      if (syntheticText === "No response requested.") {
        this.sawSyntheticBootstrap = true; // result 侧守卫的肯定性证据（audit#2 finding①）
        return;
      }
    }

    if (this.currentTurn === null) {
      if (!this.outOfTurnActive) {
        this.outOfTurnActive = true;
        this.opts.callbacks?.onOutOfTurnStart?.();
        // 起序即武装；此后只有**实质进展**续命（noteProgress）。从前这里每个轮外事件都续 ——
        // 阻塞等待类心跳（TaskOutput 调用+超时回执，≤10min 一对）把 45min backstop 永续命，
        // 轮外旗 isBusy 恒真，排队的下一个引擎轮永远等不到锁（2026-08-27 Meng 报的 review
        // 相位挂 52min 直到手动 stop，正是这条：与 B26 停滞看门狗同一事故形状在轮外复发）。
        this.armOutOfTurnIdle();
      }
    }

    // 完整事件与部分增量的对账：本条消息的 text 若已经由 stream_event 交付了前缀，
    // 只补投余量（partial 覆盖不全 / 未开启 partial 的场景照常全量投递，如 mock 引擎）。
    const msgText = content
      .filter((b): b is Record<string, unknown> => (b as Record<string, unknown>).type === "text")
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .join("");
    if (this.currentTurn && msgText && !fromSubagent) {
      const already = Math.min(this.currentTurn.partialDelivered, msgText.length);
      const remainder = msgText.slice(already);
      this.currentTurn.partialDelivered = 0;
      if (remainder) {
        this.currentTurn.assistantText += remainder;
        this.opts.callbacks?.onAssistantText?.(remainder);
      }
    }

    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        if (!this.currentTurn && !fromSubagent) {
          this.opts.callbacks?.onPushAssistantText?.(b.text);
        }
        if (b.text.trim()) this.noteProgress("text"); // B26：正文块 = 实质进展
      } else if (b.type === "tool_use") {
        const name = (b.name as string) ?? "tool";
        const waitKind = classifyBlockedWait(name, b.input, this.waitTargets); // 形状判据见 tool-contract.ts
        this.lastTool = { name, summary: summarizeToolInput(b.input, TOOL_INPUT_FORENSICS_MAX), at: Date.now(), waitKind }; // T233 · stall 现场（T263：存死者行那份长度，WARN 再截）
        // 合成 bootstrap 守卫的负边界：工具活动 = 本轮有真产出（纯工具收声轮合法空收）
        if (this.currentTurn) this.currentTurn.sawToolUse = true;
        // 轮外边界随事件携带：文本块早有 push 通道，工具块此前无标记——消费方误当
        // 轮内驱动前台状态/记账（bugfind #1 @ 0bca22e 根因环①）
        this.opts.callbacks?.onToolUse?.(name, b.input, !this.currentTurn, typeof b.id === "string" ? b.id : null, fromSubagent);
        // ask_user / phase_gate：CLI 即将无限期阻塞在人身上 —— 暂停空转看门狗。
        if (isHumanWaitTool(name)) {
          if (typeof b.id === "string") this.humanWaitToolIds.add(b.id); // B41：收线按这个 id 对账
          if (!this.inAskUserCall) {
            this.inAskUserCall = true;
            this.opts.callbacks?.onAskUserStateChange?.(true);
          }
          if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
          }
          this.clearStallTimer(); // B26：人等窗口停滞看门狗同样暂停（收线在 onStdout 重新武装）
          // T267 · CLI 自己开口问人 = 它活着：还挂着的「还等不等」随之撤回（计时器留给收线路径重新武装）
          this.watchdogHold?.release("recovered");
        } else if (waitKind) {
          // B26 · 阻塞等待类调用不算进展 —— 记下 id，它的回执与它自己的任务帧同样不算（事故形状：
          // 每 ≤10min 一对等待调用+超时回执，若算进展则停滞看门狗被永续命）。形状判据见 tool-contract.ts。
          if (typeof b.id === "string") this.blockedWaitToolIds.add(b.id);
        } else {
          this.noteProgress("tool-use"); // B26：普通工具活动 = 实质进展
        }
      }
    }
  }

  /** 提取 run_in_background Bash 启动响应里的 .output 文件路径（mtime 心跳源）。 */
  private handleUserEvent(event: Record<string, unknown>): void {
    // B26 · 工具回执的进展分类：普通回执 = 实质进展；阻塞等待类（按发起时记的 tool_use id
    // 对账）的回执只是「还在等」的心跳，不重置停滞看门狗。
    {
      const content = (event.message as Record<string, unknown> | undefined)?.content as unknown;
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b.type !== "tool_result") continue;
          this.opts.callbacks?.onToolResult?.(
            typeof b.tool_use_id === "string" ? b.tool_use_id : null,
            b.content,
            b.is_error === true,
            !this.currentTurn,
          );
        }
        const substantive = content.some((block) => {
          const b = block as Record<string, unknown>;
          return b.type === "tool_result" && !(typeof b.tool_use_id === "string" && this.blockedWaitToolIds.has(b.tool_use_id));
        });
        if (substantive) this.noteProgress("tool-result");
        // B41 · 人等收线：**只认**这只 ask/gate 自己的 tool_result（按发起时记的 tool_use id
        // 对账，B26 blockedWaitToolIds 同款手法）。外来帧（rate_limit_event / 别的工具的回执 /
        // 尾随帧）一律不收线。放在通用 tool-result 记账**之后**：收线是这一帧的终笔，
        // `lastProgressKind` 落 "ask-collected"，值班在 WARN 里一眼看到"上次进展就是人答完"。
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
          if (!this.humanWaitToolIds.delete(b.tool_use_id)) continue;
          if (this.humanWaitToolIds.size === 0 && this.inAskUserCall) {
            this.inAskUserCall = false;
            this.opts.callbacks?.onAskUserStateChange?.(false);
            this.noteProgress("ask-collected"); // 收线 = 实质进展，停滞窗口从头计（重新武装）
          }
        }
      }
    }

    const toolUseResult = event.tool_use_result as Record<string, unknown> | undefined;
    // 2026-09-21 · Workflow 启动回执没有 .output 路径，只有 taskId + transcriptDir —— 等它的轮询盯的是后者
    if (typeof toolUseResult?.transcriptDir === "string" && toolUseResult.transcriptDir) this.waitTargets.transcriptDirs.add(toolUseResult.transcriptDir);
    if (typeof toolUseResult?.taskId === "string" && toolUseResult.taskId) this.waitTargets.taskIds.add(toolUseResult.taskId);
    const taskId = toolUseResult?.backgroundTaskId as string | undefined;
    if (!taskId) return;
    // 等待调用自己超时转后台时也走到这里，它的 id / .output 同样记成落点（任务帧那条路径刻意不记）：
    // 之后再盯这份 .output 仍判等待 —— 「等一个等待」还是等待，方向保守，两条路径不必强行对齐。
    this.waitTargets.taskIds.add(taskId);

    const message = event.message as Record<string, unknown> | undefined;
    const content = message?.content as unknown;
    if (!Array.isArray(content)) return;

    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_result") continue;
      const text = typeof b.content === "string" ? b.content : "";
      const match = text.match(/Output is being written to:\s+(\S+?)\.\s+You/);
      if (!match) continue;
      const outputFile = match[1];
      if (!outputFile) continue;
      this.waitTargets.outputFiles.add(outputFile); // 分类用的事实，与 `bgOutputProgress` 无关：哪个席位都得认出「在等它」
      // T250 · 席位 opt-in 才看它的文件。2026-09-21：**等待调用自己**超时转后台得到的 .output 不看 —— 一个每圈 echo
      // "still waiting" 的轮询会让它一直长，把死等永续命；要长的得是被等的那个任务的文件。
      const ownWait = typeof b.tool_use_id === "string" && this.blockedWaitToolIds.has(b.tool_use_id);
      if (this.opts.bgOutputProgress && !ownWait) this.trackBgOutput(taskId, outputFile);
      this.opts.callbacks?.onBackgroundTaskOutputFile?.(taskId, outputFile);
      return;
    }
  }

  private onProcessError(err: Error): void {
    this.procError = err.message;
    log.error("CLI process error", { ...this.served.fields(), err: err.message });
    const turn = this.currentTurn;
    this.currentTurn = null;
    // **没起来 ≠ 被杀**（T160 review#1 F2 同语义）：spawn 失败的结构化事实单独归
    // `process_error`，绝不让它去 close 那边领一个 unattributed 批次。
    if (turn) turn.reject(Object.assign(
      new Error(this.withStderrTail(`CLI process error: ${err.message}`), { cause: err }),
      { proc: { code: null, signal: null, killedBy: null, exitKind: "process_error" as const, pid: this.child?.pid ?? null, uptimeMs: this.spawnedAt > 0 ? Math.max(0, Date.now() - this.spawnedAt) : 0, procError: err.message } },
    ));
    this.cleanup();
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    // T150 · 「这个进程本身」的两项事实：在位时长与 pid。两者一直就在手上——`spawnedAt` 是
    // T57 埋点，`this.child` 要到本方法末尾的 cleanup() 才置空——只是从来没写进这行。
    // T160 · 分类与现场都搬进 `cli-exit.ts` 的共用契约：chat 席按同一份写行，
    // 下次给某一席补字段时另一席不会再默默落后一轮（那正是本次分叉的成因）。
    // T216 · 宿主补格**只取一次**，且取在 `cliExitFacts` 之前：chat 席的 closeContext 在调用那一刻
    // 现算 turnMs，先于 uptimeMs 取时才守得住 T197「turnMs ≤ uptimeMs」（回合起点在 spawn 之后
    // 仅 1–2ms，取时序反过来就会以 1ms 之差翻车 —— turnover-fold 实测 3/4 红）。`seat` 从中读出
    // 交给 isRoutineCronClose —— cron 席常规回收那一种形状折掉，其余形状与其它席恒 info。
    this.disarmCancelWatch?.();
    this.disarmCancelWatch = null;
    const closeCtx = this.opts.closeContext?.() ?? {};
    const closeNow = Date.now(); // T261 · uptimeMs 与下面 reject 里的 turnMs 同一个 now（turnMs ≤ uptimeMs）
    // 3-2 · 接入端替我们收掉的会话（控制面不可达超过 D16 窗口 / 攒满，`proc.exit.killedBy = ECTRLGONE`）：退出归因与轮的拒绝都写它 ——
    // 定时任务据此记顺延、对话席据此选通告、引擎席据此落「Turn ended」而不是「Turn failed」（判据只有 linkOutcomeOf 一份）
    const agentKill = agentKilledBy(this.child);
    const facts = cliExitFacts({ code, signal, killedBy: this.killedBy ?? agentKill, procError: this.procError, pid: this.child?.pid ?? null, spawnedAt: this.spawnedAt }, closeNow);
    const { exitKind, uptimeMs } = facts;
    this.lastCloseFacts = { exitKind, code: typeof code === "number" ? code : null, signal: signal ?? null, killedBy: facts.killedBy }; // T233 · cron 席收尾行读它
    liveSessions.delete(this);
    unregisterLiveSeat(this); // W6
    const forensics = cliExitForensics(facts);
    const closeSeat = typeof closeCtx["seat"] === "string" ? (closeCtx["seat"] as string) : null;
    const closeReason = this.killedBy === "cancel" ? (this.cancelReason ?? "unspecified") : null;
    // T216 · 三段：慢行照 T66 随行；cron 席不论快慢都带（item 1 的常态化），chat 席快行仍不背。
    const closeBreakdown = this.readySlowBreakdown ?? (closeSeat === "cron" ? this.readyBreakdownSnap : null);
    // 终局行（归因载体，T160/T186）：这只进程 span 的 end，恒 info —— 唯一例外是 cron 席常规回收（isRoutineCronClose 四件同时成立，T216）：
    // 那时它折掉（fold，无 parent：cron 轮的 span 在 cron-seat 里、跨对象生命周期够不着；它要的 readyMs/breakdown/seat/jobId/fullAccess
    // 已经由 cron 席的 `coldStart` / `lastClose` 读数带进 `cron task turn end`）。
    this.procSpan().end("CLI closed", {
      // T186 · 退出行走**服务归属**身份：轮间空转时被外杀，活读数为 null 而这一行仍须
      // 指回项目/轮/相位（本 item 的症状原文）。
      ...this.served.fields(),
      code,
      signal,
      // T191 · 打**升格后**的归因：`this.killedBy` 只知道"这个实例有没有自杀"，
      // 而 `facts.killedBy` 还吃到了杀手侧账本的回查结果（命不中时两者相同）。
      killedBy: facts.killedBy,
      exitKind,
      pid: facts.pid,
      uptimeMs,
      ...(this.procError ? { procError: this.procError } : {}),
      ...(this.killedBy === "cancel"
        ? { reason: this.cancelReason ?? "unspecified", ...(this.cancelGraceMs !== null ? { graceMs: this.cancelGraceMs } : {}), ...(this.cancelFacts ?? {}) }
        : {}),
      // T191 · 升格自杀手侧账本时，把那条 kill-intent 的身份带到死者行上 —— 读一条行就够，
      // 不必再拿时间戳去和杀手行人肉对拍（那正是 T160 引入 incident/nth 时要消灭的读法）。
      ...(facts.killIntent ? { killIntent: facts.killIntent } : {}),
      ...(forensics ?? {}),
      // 2026-09-23 · unattributed 才带（与 forensics 同一道闸）：最后一次工具调用（stall WARN 的同一份 lastTool）+ 同组幸存进程 ——
      // 答「resume 后 18–59s 里在做什么才被 SIGTERM」：是 smoke/pkill 杀了自己的进程组，还是外部进程杀的（x1yqt-1..4 四连杀答不出）。
      ...(forensics
        ? {
          lastTool: this.lastTool ? { name: this.lastTool.name, input: this.lastTool.summary, agoMs: Math.max(0, closeNow - this.lastTool.at) } : null,
          childPids: survivorsOf(this.child?.survivors),
        }
        : {}),
      sessionId: this.sessionId,
      hadCurrentTurn: !!this.currentTurn,
      // T189 · **被降级的六行的字段并集**（rubric R1）。只增不减：异常退出行因此比改动前
      // 多几格、一格不少 —— 少一格才是回归，多一格是把 spawn 现场从 debug 捞回默认通道。
      // 1-8 review nit：工作机上的 cwd（机器路径）；与 Studio 视角不同（拆分形态）时另带 studioCwd，读日志的人两边都对得上
      cwd: this.machineCwd,
      ...(this.machineCwd !== (this.opts.cwd ?? null) ? { studioCwd: this.opts.cwd ?? null } : {}),
      model: this.spawnModel,
      effort: this.opts.effort ?? null,
      resume: this.opts.resumeSessionId ?? null,
      ...resumeLogFields(this.opts, this.credAccount),
      mock: !!this.opts.spawnOverride,
      readyMs: this.readyMs,
      ...(closeBreakdown ? { breakdown: closeBreakdown } : {}),
      ...closeCtx,
    }, { fold: isRoutineCronClose({ seat: closeSeat, killedBy: facts.killedBy, reason: closeReason, code }) });

    const tail = this.seat.takePartial();
    if (tail.trim()) this.processLine(tail);

    const turn = this.currentTurn;
    this.currentTurn = null;
    if (turn) {
      // cancel = 用户主动打断，半成品照常交付；干净退出同理。
      // 其余（idle 杀、非零退出、信号杀）reject 并携带 stderr tail。
      if (this.killedBy === "cancel") {
        turn.resolve({ text: turn.assistantText, sessionId: this.sessionId ?? undefined });
      } else if (code === 0 && this.killedBy === null) {
        turn.resolve({ text: turn.assistantText, sessionId: this.sessionId ?? undefined });
      } else {
        // T150 · 这条 message 就是编排器 `item end` 那行的失败原因来源（`auto-run.ts` 的
        // `Execution error: …`）。把 exit/uptime/incident 一并写进来，两条日志线因此对得上：
        // 读到某个 item 的失败原因里带着 `incident=x…`，就能直接找到同一批的那几条 CLI closed。
        // T160（换轨随迁）：**结构化关闭事实随 Error 一并携带**（`proc`）—— 对话席的失败行
        // 要按七项摊开（exitKind/code/signal/killedBy/pid/uptimeMs + 现场），与这条 close
        // 行同一份事实；引擎侧消费方仍读 message 字符串，多出的属性无害。
        // T261 · 与 result 帧终轮的 reject 同一并集：close 路径补 turnMs/readyMs（同一个 closeNow 取），
        // 本轮若见过 api_retry / rate_limit_event 也一并带上。
        turn.reject(Object.assign(
          new Error(this.withStderrTail(`CLI exited mid-turn (${describeCliExit(facts, forensics)})`)),
          {
            ...(agentKill ? { code: agentKill } : {}),
            proc: {
              ...facts,
              turnMs: turn.startedAt > 0 ? Math.max(0, closeNow - turn.startedAt) : null,
              readyMs: this.readyMs,
              ...(this.procError ? { procError: this.procError } : {}),
              ...(forensics ?? {}),
            },
            ...this.turnRetryFacts(turn),
            ...this.accountFacts(),
          },
        ));
      }
    }

    this.cleanup();
  }

  private cleanup(): void {
    this.closing = true;
    this.disarmCancelWatch?.(); // T318 · 进程起不来那一支（process error）也走到这里，不走 onClose
    this.disarmCancelWatch = null;
    this.child = null;
    this.seat.closeJournal(); // 1-3：进程没了，账销掉（Studio 被 SIGKILL 时走不到这里 —— 那正是账要留下的时候）
    // 流关闭 = 轮外序列终结：必须走完整收尾（fire onOutOfTurnEnd）——消费方要复位
    // activity 灯并唤醒可能在等轮外终结的 runExclusive 等锁者，静默清旗会让它们永等
    this.endOutOfTurn();
    this.opts.onPidChange?.(null);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.clearProgressWatchdog();
    this.clearStallTimer(); // B26
    this.watchdogHold?.release("closed"); // T267 · 进程没了，没有什么可裁决的
    this.blockedWaitToolIds.clear();
    this.blockedWaitTaskIds.clear();
    this.clearBgOutputs(); // T250 · 进程没了，它的后台任务文件也不再是进展源
    this.releaseSeatFiles(); // 1-8 · 进程没了，它的 --mcp-config / --settings 也不再有人读
    // B41 · 传输腿防泄漏：流亡/轮亡时人等旗随之复位（宿主腿由 ask-hub 的 close 生命周期收）。
    this.humanWaitToolIds.clear();
    if (this.inAskUserCall) {
      this.inAskUserCall = false;
      this.opts.callbacks?.onAskUserStateChange?.(false);
    }
    this.closeResolve();
  }

  /** `waitMs` = 链路接回时的剩余（MINOR 8）；缺省整份预算。 */
  private resetIdleTimer(waitMs?: number): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.currentTurn || this.seat.transportDown) return;
    if (this.inAskUserCall) return;
    if (this.watchdogHold?.active) return; // T267 · 裁决在场：两根计时器停摆（恢复判据在 noteOutputBytes / noteProgress）
    const timeout = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const ms = waitMs ?? this.budgets.arm("idle", timeout); // `waitMs` = 链路接回时的剩余（resume 已记下到点时刻）
    this.idleTimer = setTimeout(() => {
      if (this.holdOnWatchdog("idle", timeout)) return;
      this.killOnIdle(timeout, false);
    }, ms);
  }

  /** 静默看门狗的判死路径。`verdict`：true = 席位裁决为中止后才走到这里（T267），false = 到点当场判死（老路径，行不变）。 */
  private killOnIdle(timeout: number, verdict: boolean): void {
    log.warn("CLI idle timeout, killing process tree", { pid: this.child?.pid, timeout, ...(verdict ? { verdict: "abort" } : {}) });
    this.killedBy = "idle";
    this.killTreeEscalating();
  }

  /**
   * T267 · 看门狗到点、席位给了裁决口 ⇒ 不杀，停摆两根计时器去问席位。返回 true = 已接管（调用方不许再判死）。
   *
   * 人等窗口在场（只剩宿主腿的那种：卡已经在屏上等人）不再叠一张「还等不等」—— 人答完那张卡，收线路径会把
   * 计时器按整份预算重新武装；这里只把到点的那根续上。
   */
  private holdOnWatchdog(kind: WatchdogKind, budgetMs: number): boolean {
    const hold = this.watchdogHold;
    if (!hold || !this.currentTurn || !this.isAlive) return false;
    if (this.humanWaiting()) {
      if (kind === "idle") this.resetIdleTimer();
      return true;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.clearStallTimer();
    hold.raise(kind, budgetMs);
    return true;
  }

  /** T267 · CLI 在等裁决 / 延时期间自己恢复了：撤回那一问，两根计时器按正常预算重新上岗。
   *  不记成一次实质进展（`lastProgress*` 是 stall WARN 的现场事实，恢复不是 CLI 的进展帧）。 */
  private recoverFromWatchdogHold(): void {
    if (!this.watchdogHold?.release("recovered")) return;
    this.resetIdleTimer();
    this.armStallTimer();
  }

  /** T267 · 静默那根的恢复判据 = CLI 又吐字节了（stdout / stderr 任一）。停滞那根不认字节：阻塞等待的心跳
   *  正是只有字节、没有进展的那种形状，它的恢复判据在 `noteProgress`。 */
  private noteOutputBytes(): void {
    if (this.watchdogHold?.kind === "idle") this.recoverFromWatchdogHold();
  }

  /** B26 · system 帧的实质进展白名单：bg 任务四事件 + compact 进展（status 携带 compact
   *  语义字段 / compact_boundary）。其余（init / rate_limit_event / 未知 status 心跳 /
   *  未来新增帧）一律不算 —— 默认不进展，新帧要算进展必须显式加进来（fail-closed）。 */
  private isSubstantiveSystemEvent(event: Record<string, unknown>): boolean {
    const sub = event.subtype;
    if (sub === "task_started" || sub === "task_updated" || sub === "task_progress" || sub === "task_notification") return true;
    if (sub === "compact_boundary") return true;
    if (sub === "status") return event.status === "compacting" || event.compact_result !== undefined;
    return false;
  }

  /** 2026-09-21 · 任务帧里的落点事实：`task_notification.output_file`（Workflow 的 .output 路径只在这里出现）
   *  与 task_id。只记账、不判进展。阻塞等待调用自己的 task_started 顺手记下 tool_use_id → task_id。 */
  private noteWaitTargetsFromTaskFrame(event: Record<string, unknown>): void {
    const sub = event.subtype;
    if (sub !== "task_started" && sub !== "task_notification" && sub !== "task_updated") return;
    const taskId = typeof event.task_id === "string" ? event.task_id : "";
    const toolUseId = typeof event.tool_use_id === "string" ? event.tool_use_id : "";
    if (taskId && toolUseId && this.blockedWaitToolIds.has(toolUseId)) {
      this.blockedWaitTaskIds.add(taskId);
      return; // 等待调用自己的任务不是「后台任务落点」
    }
    if (taskId && this.blockedWaitTaskIds.has(taskId)) return;
    if (taskId) this.waitTargets.taskIds.add(taskId);
    if (typeof event.output_file === "string" && event.output_file) this.waitTargets.outputFiles.add(event.output_file);
  }

  /** 2026-09-21 · 这帧任务事件是不是某个**阻塞等待调用自己的**（CLI ≥2.1.27x 连前台 Bash 都发任务帧）。
   *  是 ⇒ 不算进展。被等的那个真后台任务的帧不在此列 —— 它的起 / 收 / 进度照旧是实质进展。 */
  private isBlockedWaitTaskFrame(event: Record<string, unknown>): boolean {
    if (typeof event.tool_use_id === "string" && this.blockedWaitToolIds.has(event.tool_use_id)) return true;
    return typeof event.task_id === "string" && this.blockedWaitTaskIds.has(event.task_id);
  }

  /** B26 · 记一次**实质进展**并重置停滞看门狗。与 resetIdleTimer 的分工：那边的活性是
   *  raw stdout 字节（传输层兜底，保留不动），这边的活性是「turn 真在往前走」——
   *  文本增量 / 非阻塞工具活动 / bg 任务帧 / 人等收线。事故形状（TaskOutput 阻塞心跳
   *  每 10min 一发）只会走 raw 那边，永远走不到这里 —— 于是在阈值处被判死。 */
  private noteProgress(kind = "unspecified"): void {
    this.lastProgressKind = kind;
    this.lastProgressAt = Date.now();
    this.bytesOutAtProgress = this.bytesOut;
    this.bytesErrAtProgress = this.bytesErr;
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
    if (!this.currentTurn) {
      // 轮外 self-turn 的 45min backstop **只由实质进展续命**（本方法的调用面就是 B26 的
      // 实质进展分类）——阻塞等待类心跳不走到这里，续不了命，僵尸轮外序列 45min 内必被杀。
      if (this.outOfTurnActive) this.armOutOfTurnIdle();
      return;
    }
    // T267 · 裁决在场：计时器停摆，这里不许重新武装。只有**停滞**那根、且这次进展是 CLI 侧的，才算恢复 ——
    // 宿主自己记的那几种（并入新消息 / 人等收线 / 起轮）不是 CLI 在动，不能把还挂着的卡冲掉。
    if (this.watchdogHold?.active) {
      if (this.watchdogHold.kind !== "stall" || HOST_ORIGINATED_PROGRESS.has(kind)) return;
      this.recoverFromWatchdogHold(); // 重新武装在里面（人等窗口在场时两根都不上，收线路径再上）
      return;
    }
    if (this.humanWaiting()) return; // 人等窗口（两腿任一）：人可以想多久答多久（收线时再重新武装）
    this.armStallTimer();
  }

  /** 停滞看门狗上岗（整份预算从此刻计；`waitMs` = 链路接回时的剩余，MINOR 8）。调用方已确认轮在途、不在人等窗口、没有裁决在场。 */
  private armStallTimer(waitMs?: number): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
    if (!this.currentTurn || this.humanWaiting() || this.seat.transportDown) return;
    const timeout = this.opts.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    if (timeout <= 0) return;
    const ms = waitMs ?? this.budgets.arm("stall", timeout); // `waitMs` = 链路接回时的剩余（resume 已记下到点时刻）
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (!this.currentTurn || this.humanWaiting()) return;
      if (this.holdOnWatchdog("stall", timeout)) return;
      this.killOnStall(timeout, false);
    }, ms);
  }

  /** 停滞看门狗的判死路径。`verdict` 同 {@link killOnIdle}。 */
  private killOnStall(timeout: number, verdict: boolean): void {
    const turn = this.currentTurn;
    if (!turn) return;
    this.currentTurn = null;
    this.seat.journal?.turnEnded();
    this.killedBy = "stall";
    // T250 · 现场（进程树）由接入端在工作机上读（proc.stats，一次往返）；读回来再落 WARN、reject、杀树 —— 顺序与从前的同步 ps 相同
    const child = this.child;
    void treeSnapshot(child).then((fullTree) => this.stallVerdict(turn, child, fullTree, timeout, verdict));
  }

  private stallVerdict(turn: PendingTurn, child: TenantChild | null, fullTree: Array<{ pid: number; cmd: string; depth: number }>, timeout: number, verdict: boolean): void {
    const mins = Math.round((timeout / 60_000) * 10) / 10;
    // B41 · 现场字段：值班一行看穿"判死时人等窗口开没开、上次真进展是什么/多久前"。
    const now = Date.now();
    // T250 · 现场定格一次（同一份快照同时进 WARN 与 closeFacts().stall —— cron 席收尾行不用再对同秒 WARN）。
    // grade#1 R3：最深一条从**全树**里选，WARN 的 childPids 才按显示上限截 —— 顺序反了会把排在十几个 helper 之后的真卡点漏掉。
    // 现场组装与看门狗到点 / 恢复两行同一处（T329 `stallScene`）—— 判死不动，只多看三眼
    const scene = this.stallScene(fullTree, now);
    this.stallFacts = { lastTool: this.lastTool?.name ?? null, deepestChild: scene.deepest?.cmd ?? null };
    log.warn("turn stalled: no substantive progress, killing process tree", {
      ...this.idFields(),
      pid: this.child?.pid,
      timeout,
      ...(verdict ? { verdict: "abort" } : {}),
      askWaiting: this.inAskUserCall,
      externalAskWaiting: this.externalAskWaiting,
      pendingHumanWaitTools: this.humanWaitToolIds.size,
      ...scene.fields,
    });
    turn.reject(new Error(this.withStderrTail(`turn stalled: no substantive progress for ${mins}m (blocked-wait heartbeats do not count)`)));
    this.killTreeEscalating(child);
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  // ─── T250 · 后台任务产出 = 实质进展（席位 opt-in）────────────────────────────
  /** 记下这只后台任务的 `.output` 路径与此刻的大小/mtime，起轮询（已在跑则复用）。 */
  private trackBgOutput(taskId: string, file: string): void {
    // 2026-09-24 uid 隔离（决议 31 ⑦）：席位后台任务的 `.output` 在单元 TMPDIR（0700）下，平台 stat 不到 ⇒ 经 `unitFsFor`（async）。
    // 基线先占位（ready:false，轮询跳过），stat 回来才算起点 —— 免得已有内容的文件在第一次轮询被误判成"长了"。
    const entry = { file, size: 0, mtimeMs: 0, ready: false };
    this.bgOutputs.set(taskId, entry);
    void this.statBgOutput(file).then((st) => {
      if (this.bgOutputs.get(taskId) !== entry) return; // 期间已被 untrack
      entry.size = st?.size ?? 0;
      entry.mtimeMs = st?.mtimeMs ?? 0;
      entry.ready = true;
    });
    if (this.bgOutputTimer) return;
    this.bgOutputTimer = setInterval(() => void this.pollBgOutputs(), BG_OUTPUT_POLL_MS);
    this.bgOutputTimer.unref();
  }

  private untrackBgOutput(taskId: string): void {
    this.bgOutputs.delete(taskId);
    if (this.bgOutputs.size === 0) this.clearBgOutputs();
  }

  private clearBgOutputs(): void {
    this.bgOutputs.clear();
    if (this.bgOutputTimer) {
      clearInterval(this.bgOutputTimer);
      this.bgOutputTimer = null;
    }
  }

  private async statBgOutput(file: string): Promise<{ size: number; mtimeMs: number } | null> {
    try {
      const s = await unitFsFor(file).stat(file);
      return { size: s.size, mtimeMs: s.mtimeMs };
    } catch {
      return null; // 还没创建 / 已被清扫：不算增长
    }
  }

  private bgPollInflight = false;

  /** 一次轮询：任一被跟踪文件长了（字节或 mtime 前进）⇒ 本轮记一次实质进展。没长就什么都不做 —— 死等空任务照样判死。
   *  上一趟还没回来就跳过这一拍（助手往返是异步的，不叠加）。 */
  private async pollBgOutputs(): Promise<void> {
    if (this.bgPollInflight) return;
    this.bgPollInflight = true;
    try {
      let grew = false;
      for (const [, entry] of this.bgOutputs) {
        if (!entry.ready) continue;
        const st = await this.statBgOutput(entry.file);
        if (!st) continue;
        if (st.size > entry.size || st.mtimeMs > entry.mtimeMs) {
          entry.size = Math.max(entry.size, st.size);
          entry.mtimeMs = Math.max(entry.mtimeMs, st.mtimeMs);
          grew = true;
        }
      }
      if (grew && this.currentTurn) this.noteProgress("bg-output");
    } finally {
      this.bgPollInflight = false;
    }
  }
}
