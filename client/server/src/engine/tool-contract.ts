/**
 * **CLI 工具面契约**（纯函数 + 一张进程内的「见过什么」小账，体例照 `mcp-health.ts`）。
 *
 * ## 为什么需要它
 * Claude Code 2.1.277（2026-09-18）changelog："Removed the deprecated TaskOutput tool; Claude reads a
 * background task's output file with Read instead"。宿主有三处**按名字**押在这个工具上（对话席扇出提示、
 * 停滞看门狗的阻塞等待分类、cron 席的注释前提），Space 主机不钉 CLI 版本 ⇒ 9/18 之后升过级的 Space 已经
 * 没有它，而 mock 冒烟照样绿（mock 漂移）。这里收口两件事：
 *  1. **等待形状分类**（`classifyBlockedWait`）：哪些工具调用只是「还在等」的心跳、不算实质进展；
 *  2. **init 工具面对账**（`expectedTools` / `missingTools` / `reportToolSurface`）：宿主代码或提示里
 *     按名字依赖的工具，CLI 这一版还在不在 —— 下一次上游摘/改名当场 WARN + 立案，而不是等事故。
 *
 * ## 2026-09-21 隔离实测（claude 2.1.278 官方二进制 sha256 校验后放 scratch、不动本机软链；无头 stream-json、
 *    席位同款参数、模型 claude-fable-5-1；对照 2.1.274）
 * - 工具面：2.1.278 的 init.tools 恰比 2.1.274 少一个 `TaskOutput`，别无增减（18 对 19）。
 * - (a) 等一个 run_in_background Bash：模型改用**前台 Bash 轮询循环**等 —— 实测原形
 *   `f=<…>/tasks/<id>.output; until grep -q <标记> "$f"; do sleep 2; done; tail …`，单发阻塞到任务结束
 *   （CLI 每 30s 发一帧顶层 `tool_progress` 心跳），轮不收，结果在同一轮带回。
 * - (b) 等一个 `Workflow`：同形，轮询的是启动回执里 `Transcript dir` 下的 `journal.jsonl`；结果同轮带回。
 *   journal **没有终局标记**（只有逐 agent 的 started/result 行）⇒ 等「某个 agent 会说的字符串」会死等：
 *   实测 workflow +11s 已 completed，模型那发 `until grep` 一直挂到 300s 超时。完成通知只在两次工具调用
 *   之间送达模型 ⇒ 提示词要求**有界切片**地等（见 `blockingWaitSentence`）。
 * - 前台 Bash 超时**不杀命令**：回执 "did not complete within its 300s timeout and was moved to the
 *   background (ID: …). Output is being written to: <path>. You will be notified…"（`tool_use_result`
 *   带 `backgroundTaskId` + `timedOutAfterMs`）—— 与 run_in_background 启动回执同一条宿主正则可抠路径。
 * - **前台 Bash 自己也发 bg 任务帧**：`task_started{tool_use_id,is_backgrounded:false}` 起、
 *   `task_notification{tool_use_id,status}` 收、超时转后台时 `task_updated{task_id,patch:{is_backgrounded:true}}`。
 *   这三帧都在停滞看门狗的 system 白名单里 ⇒ 只把等待调用的 tool_use / tool_result 判成心跳**不够**，
 *   它自己的任务帧照样每个切片续一次命（Smallville 形状换个工具名复发）。`cli-session` 因此按
 *   tool_use_id → task_id 把等待调用的任务帧一并排除。
 * - B3 · init.tools 的可见性：strict MCP 下 `mcp__<server>__<tool>` **在列**（server 4s 才握手完成时 CLI 会
 *   等它、init 推迟到 +4.3s，status=connected）；无头形态没有 tool search 延迟加载（Workflow / Monitor 都在列）。
 *   `--tools Read,Glob,Grep,…` 白名单席位的 init.tools **恰是白名单本身**（Glob/Grep 只在被点名时出现，
 *   全量面里没有它们）。对账因此：白名单席位只对白名单内的名字；MCP 名只在该 server 在 init 里
 *   `connected` 时才对（还在连/连不上归 `mcp-health` 管，这里不重复报）。
 */
import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { createLogger } from "../log.js";
import { CLAUDE_BIN, compareVersions } from "./cli-version.js";

const log = createLogger("tool-contract");

/** 旧版 CLI 的阻塞等待工具。< 2.1.277 仍在；调用与其超时回执都只是「还在等」的心跳。 */
export const LEGACY_BLOCKING_WAIT_TOOL = "TaskOutput";
/** 上游摘除 `TaskOutput` 的版本（changelog 原文见文件头）。 */
export const BLOCKING_WAIT_REMOVED_IN = "2.1.277";

// ─── 1. 等待形状分类 ──────────────────────────────────────────────────────────

/** 本会话已知的「后台任务落点」：等待调用盯的就是它们。全部来自 CLI 自己的回执 / 任务帧，不猜路径。 */
export interface WaitTargets {
  /** 后台任务 `.output` 文件的绝对路径（run_in_background 启动回执、超时转后台回执、task_notification.output_file） */
  outputFiles: ReadonlySet<string>;
  /** 后台任务 id（`<id>.output` 的文件名形态也认 —— 模型常把目录存进变量再拼） */
  taskIds: ReadonlySet<string>;
  /** Workflow 启动回执的 `transcriptDir`（journal.jsonl 与各 agent 转写都在它下面） */
  transcriptDirs: ReadonlySet<string>;
}

export type BlockedWaitKind = "legacy-wait-tool" | "read-bg-output" | "bash-bg-output" | "bash-poll-loop";

/**
 * 循环体**只有 sleep** 的循环（until / while / for 同判）：按构造不做任何事，纯等待。
 * 换行先归一成 `;`，所以多行写法同判。循环体里有别的命令（`do make; sleep 1; done`）不算。
 * 线性正则（无嵌套量词）：只看 `do … done` 这一段。
 */
const PURE_POLL_LOOP = /(?:^|[;\s])do\s*;?\s*sleep\s+[\d.]+[smhd]?\s*;?\s*done\b/;

function referencesTarget(text: string, targets: WaitTargets): boolean {
  for (const f of targets.outputFiles) if (f && text.includes(f)) return true;
  for (const d of targets.transcriptDirs) if (d && text.includes(d)) return true;
  for (const id of targets.taskIds) if (id && text.includes(`${id}.output`)) return true;
  return false;
}

/**
 * 这次工具调用是不是「阻塞等待」—— 是则返回形状名（WARN / 冒烟用），不是返回 null（= 普通工具活动，算实质进展）。
 *
 * 判据（**不**把整个 Read / Bash 一刀切进来；除 ① 外都要么点名已知后台任务落点、要么按构造纯等待）：
 *  ① `TaskOutput`（< 2.1.277）；
 *  ② `Read` 读已知后台任务的 `.output` 文件 / Workflow transcriptDir 下的文件 —— changelog 点名的 TaskOutput 替代品；
 *  ③ 前台 `Bash`，命令文本引用已知 `.output` 路径、`<taskId>.output`、或已知 transcriptDir（实测的等待原形）；
 *  ④ 前台 `Bash`，命令含循环体只有 sleep 的循环（不引用已知落点的通用轮询：等 pid、等哨兵文件）。
 * `run_in_background: true` 的 Bash 永远不是等待（它是起任务）。
 *
 * 误判的代价有上界：单发前台 Bash 最长 10min（CLI 上限）< 停滞阈值 30min，所以把一条真在干活的命令误判成
 * 等待，最多是「这一发不续命」；轮里任何文本 / 别的工具 / 真实 bg 任务帧照样续命。反过来漏判才是事故形状。
 */
export function classifyBlockedWait(name: string, input: unknown, targets: WaitTargets): BlockedWaitKind | null {
  if (name === LEGACY_BLOCKING_WAIT_TOOL) return "legacy-wait-tool";
  const inp = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (name === "Read") {
    const path = typeof inp["file_path"] === "string" ? inp["file_path"] : "";
    return path && referencesTarget(path, targets) ? "read-bg-output" : null;
  }
  if (name === "Bash") {
    if (inp["run_in_background"] === true) return null;
    const command = typeof inp["command"] === "string" ? inp["command"] : "";
    if (!command) return null;
    if (referencesTarget(command, targets)) return "bash-bg-output";
    return PURE_POLL_LOOP.test(command.replace(/\s*\n\s*/g, "; ")) ? "bash-poll-loop" : null;
  }
  return null;
}

// ─── 2. 「这台 CLI 还有没有阻塞等待工具」—— 提示词门控的事实源 ─────────────────

let observedFullSurface: { cliVersion: string | null; tools: ReadonlySet<string>; binIdentity: string | null } | null = null;
let bootCli: { version: string; binIdentity: string | null } | null = null;

/**
 * 「现在 spawn 会起哪个二进制」的身份：软链解析后的真实路径 + mtime + size。原生安装器翻软链 ⇒ realpath 变；
 * npm 式原地覆盖 ⇒ mtime / size 变。解析不了（podman 形态的裸名、文件不在）→ null = **不知道**，不据此推翻任何结论。
 * 两次 fs 调用、零子进程 —— 只在拼系统提示（每次 spawn / 每个对话轮一次）时走。拆分 2-9：异步（每轮路径上不做同步 I/O），结果与从前逐字相同。
 */
export async function cliBinIdentity(): Promise<string | null> {
  try {
    const real = await realpath(await onPath(CLAUDE_BIN));
    const st = await stat(real);
    return `${real}\n${st.mtimeMs}\n${st.size}`;
  } catch {
    return null;
  }
}

/**
 * 1-1 起 `CLAUDE_BIN` 是裸名（解析到绝对路径是接入端的事）：本机形态接入端继承 Studio 的 PATH，按同一个 PATH 找到的就是它会起的
 * 那一个 —— 纯 fs 查找、不起子进程。拆分形态控制面上找不到 ⇒ 抛 ⇒ 身份 null（「不知道」，见上）。
 */
async function onPath(bin: string): Promise<string> {
  if (isAbsolute(bin)) return bin;
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      await access(candidate, fsConstants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      /* 下一个目录 */
    }
  }
  throw new Error(`${bin} not found on PATH`);
}

/** 版本体检（`cli-version.ts`）顺手记一笔：第一帧 init 到来之前的门控依据。 */
export async function noteBootCliVersion(version: string | null): Promise<void> {
  if (version) bootCli = { version, binIdentity: await cliBinIdentity() };
}

/**
 * 提示词该不该点名 `TaskOutput`。事实源优先级：本进程最近一帧**全量面** init（本机 CLI 软链每周翻版、
 * 不随 Studio 重启 ⇒ 启动时的版本体检会过期，init 不会）→ 启动体检的版本 → 都没有按「没有」处理
 * （轮询等待的措辞在新旧 CLI 上都成立，反过来点名一个不存在的工具才是事故）。
 *
 * **「有」是会过期的答案**（audit @ 3544b4a）：系统提示在 spawn **之前**拼好并冻进 `--append-system-prompt`，而纠正缓存的
 * init 帧要到 spawn 之后才来 ⇒ 记下「有」之后 CLI 二进制换了，翻版后的第一个会话会整段寿命带着点名 `TaskOutput` 的旧措辞。
 * 所以只在答案是「有」时复核一次二进制身份（`cliBinIdentity`），对不上就按「不知道」处理。「没有」不复核：那套措辞两边都成立。
 */
export async function blockingWaitToolAvailable(): Promise<boolean> {
  const known = observedFullSurface
    ? { has: observedFullSurface.tools.has(LEGACY_BLOCKING_WAIT_TOOL), binIdentity: observedFullSurface.binIdentity }
    : bootCli
      ? { has: compareVersions(bootCli.version, BLOCKING_WAIT_REMOVED_IN) < 0, binIdentity: bootCli.binIdentity }
      : null;
  if (!known?.has) return false;
  const now = await cliBinIdentity();
  return !(known.binIdentity && now && known.binIdentity !== now);
}

/**
 * 「启动后台任务后怎么在本轮内等完」那一句。`hasWaitTool` = 旧 CLI：逐字保留 2.1.274 上实测立的原句
 * （< 2.1.277 行为不变）；否则给有界切片的前台轮询（2.1.278 实测可把结果同轮带回），不点名 TaskOutput。
 */
export function blockingWaitSentence(hasWaitTool: boolean): string {
  if (hasWaitTool) {
    return "call `TaskOutput` with `block: true, timeout: 600000` on that id, repeating until it reports completed, then answer from its result in the same reply.";
  }
  return (
    "this CLI has no blocking task-wait tool, and a completion notification only reaches you between tool calls — so wait in bounded foreground slices. " +
    "Run a FOREGROUND Bash poll (`timeout: 300000`) on the run's `journal.jsonl` under the `Transcript dir` from the launch response, exiting once every started agent has a result line: " +
    '`J="<Transcript dir>/journal.jsonl"; until [ -f "$J" ] && [ "$(grep -c \'"type":"started"\' "$J")" -gt 0 ] && [ "$(grep -c \'"type":"started"\' "$J")" -eq "$(grep -c \'"type":"result"\' "$J")" ]; do sleep 5; done`. ' +
    "When a slice returns, check whether the completion notification arrived; a multi-phase script starts more agents, so poll again until it has. Never wait on a string you hope an agent will say. Then answer from the result in the same reply."
  );
}

/**
 * bypass 席位系统提示的「轮内等待」一段 —— 接在逐字保留的 `BG_TASK_DISCIPLINE` 后面、不改它。
 * 旧 CLI（有 `TaskOutput`）返回空串：< 2.1.277 行为不变（那边模型实测本来就会用 TaskOutput 阻塞等）。
 *
 * 2026-09-21 · 2.1.278 对照实测（同一条「预计 10–15 分钟」的流水线任务，模型 claude-fable-5-1）：
 *  - 对照（只有 BG_TASK_DISCIPLINE）：run_in_background 起任务 → +4s 即收轮（"I'll report once it completes"），
 *    结果靠轮外唤醒在 +157s 另起一个 result —— 正是 Space 上「review 一定进后台、卡弹不出、sudo 被拒」的形状；
 *  - 加本段：起任务（自己加了 `__DONE` 标记）→ 前台 `until grep -q "__DONE" <.output>; do sleep 5; done` 等到完 →
 *    Read 输出 → **同一轮**一个 result 带回结果（+163s）。
 */
export function inTurnWaitDiscipline(hasWaitTool: boolean): string {
  if (hasWaitTool) return "";
  return [
    "## Waiting for a background task in the same turn",
    "",
    'A task still running when your turn ends finishes OUT of turn: the completion wake-up runs with no live turn, where ask cards and root/sudo requests are refused ("no engine turn is running"), and a chat seat\'s process is recycled at turn end, which kills the task. So when this reply depends on the result — a review, a long test run, a build you must report on — do not end the turn; wait for it in-turn. The same holds when a foreground Bash call reports that it "was moved to the background" after hitting its timeout: the command is still running.',
    "",
    "How to wait: this CLI has no blocking task-wait tool, and a completion notification only reaches you between tool calls. Run a FOREGROUND Bash poll with `timeout: 600000` that exits when the task is done, and repeat it until it is:",
    '`until grep -q "__DONE" "<the task\'s .output file>"; do sleep 5; done`',
    'Make completion detectable before launching: append `; echo "__DONE exit=$?"` to the long command. Never wait on text you merely hope to see. Then read the output file and carry on in this same turn.',
  ].join("\n");
}

// ─── 3. init 工具面对账 ───────────────────────────────────────────────────────

export interface ToolSurfaceFacts {
  cliVersion: string | null;
  tools: readonly string[];
  /** init.mcp_servers 里 status === "connected" 的 server 名 */
  connectedMcpServers: readonly string[];
}

/** init 帧 → 工具面事实。没有 `tools` 数组（mock 引擎 / 未来形态变化）→ null：**不知道 ≠ 缺了**，整段对账跳过。 */
export function readToolSurface(initEvent: Record<string, unknown>): ToolSurfaceFacts | null {
  const raw = initEvent["tools"];
  if (!Array.isArray(raw)) return null;
  const tools = raw.filter((t): t is string => typeof t === "string" && t.length > 0);
  if (tools.length === 0) return null;
  const v = initEvent["claude_code_version"];
  const servers = Array.isArray(initEvent["mcp_servers"]) ? (initEvent["mcp_servers"] as { name?: unknown; status?: unknown }[]) : [];
  return {
    cliVersion: typeof v === "string" && v ? v : null,
    tools,
    connectedMcpServers: servers.filter((s) => s?.status === "connected" && typeof s.name === "string").map((s) => s.name as string),
  };
}

/** 一个会话的工具面期望由它的 spawn 参数决定 —— 与「按席位类型」等价，但不会和实际传给 CLI 的参数漂开。 */
export interface SeatToolContractInput {
  /** `--tools` 白名单（对话席只读降级轮）。给了它，期望**只是**它自己。 */
  toolsWhitelist?: readonly string[];
  /** 实际传进 `--disallowedTools` 的名单：被我们自己禁掉的名字不算缺失 */
  disallowedTools: readonly string[];
  /** bypassPermissions —— 后台任务纪律 / 轮内等待那几段系统提示只发给它，那几段按名字用到 Bash、Read */
  fullAccess: boolean;
  /** 本席提示词里按名字要求模型调用的内置工具（对话席扇出提示的 `Workflow`） */
  promptNamedTools?: readonly string[];
  /** 挂了 genkiai-ask-user 时的 server 名与本席暴露的工具短名（人等工具 ask_user / phase_gate 在其中） */
  mcpServer?: string;
  mcpTools?: readonly string[];
}

/** 人等工具：没有它，ask 卡 / 阶段闸整条静默消失（`mcp-health` 头注那种失败的工具面版本）。 */
const HUMAN_WAIT_MCP_TOOLS: readonly string[] = ["ask_user", "phase_gate"];

export function expectedTools(input: SeatToolContractInput): string[] {
  const banned = new Set(input.disallowedTools);
  // 白名单席位：期望只是白名单自己（`--tools` 对 MCP 惰性、MCP 的真闸是 --allowedTools，实测没覆盖那条组合 ⇒ 不对）
  if (input.toolsWhitelist?.length) return input.toolsWhitelist.filter((n) => !n.startsWith("mcp__") && !banned.has(n));
  const builtin = [...(input.fullAccess ? ["Bash", "Read"] : []), ...(input.promptNamedTools ?? [])];
  const mcp = input.mcpServer
    ? (input.mcpTools ?? []).filter((t) => HUMAN_WAIT_MCP_TOOLS.includes(t)).map((t) => `mcp__${input.mcpServer}__${t}`)
    : [];
  return [...new Set([...builtin, ...mcp])].filter((n) => !banned.has(n) && !banned.has(n.split("__").pop() ?? n));
}

/** 期望里有、init.tools 里没有的名字。MCP 名只在其 server 已 connected 时才判（见文件头 B3）。 */
export function missingTools(expected: readonly string[], facts: ToolSurfaceFacts): string[] {
  const have = new Set(facts.tools);
  const connected = new Set(facts.connectedMcpServers);
  return expected.filter((name) => {
    if (have.has(name)) return false;
    if (name.startsWith("mcp__")) return connected.has(name.split("__")[1] ?? "");
    return true;
  });
}

export interface ToolContractGap {
  cliVersion: string;
  missing: string[];
  projectId: string | null;
  turnId: string | null;
}

let gapSink: ((gap: ToolContractGap) => void) | null = null;
/** 宿主启动时接一次：缺名走既有 anomaly → Bug 立案通道（`ws-hub.fileToolContractGap`）。不接 = 只 WARN。 */
export function setToolContractGapSink(sink: ((gap: ToolContractGap) => void) | null): void {
  gapSink = sink;
}

const reported = new Set<string>();
/** 冒烟用：清「报过了」的账与见过的工具面。 */
export function resetToolContractForTest(): void {
  reported.clear();
  observedFullSurface = null;
  bootCli = null;
}

/**
 * init 帧到来时调一次：记下全量面（供提示词门控）+ 对账。**只报告、不阻断轮次**（与 cli-version「体检只报告」
 * 同一纪律），零模型调用。每个 (CLI 版本, 缺失名) 进程内只 WARN / 立案一次；跨重启的去重在立案侧
 * （anomalyKey 含 CLI 版本与缺失名）。
 * `spawnBinIdentity` = 这个会话 **spawn 那一刻**的 `cliBinIdentity()`：这份面属于那个二进制，不属于 init 到达时软链指向的
 * 那个（两者之间翻版的话，拿 init 时刻的身份去配旧面，会把过期的「有」重新盖成有效）。必传（2-9：身份是异步取的，调用方在 spawn 时已 await 好；
 * 冒烟 / 无 spawn 语境传 `await cliBinIdentity()`）。
 */
export function reportToolSurface(
  initEvent: Record<string, unknown>,
  contract: SeatToolContractInput,
  ids: { projectId: string | null; turnId: string | null },
  spawnBinIdentity: string | null,
): string[] {
  const facts = readToolSurface(initEvent);
  if (!facts) return [];
  if (!contract.toolsWhitelist?.length) observedFullSurface = { cliVersion: facts.cliVersion, tools: new Set(facts.tools), binIdentity: spawnBinIdentity };
  const version = facts.cliVersion ?? "unknown";
  const fresh = missingTools(expectedTools(contract), facts).filter((name) => {
    const key = `${version}\n${name}`;
    if (reported.has(key)) return false;
    reported.add(key);
    return true;
  });
  if (fresh.length === 0) return [];
  log.warn("CLI tool surface is missing tool(s) the host depends on by name", { ...ids, cliVersion: version, missing: fresh, surfaceSize: facts.tools.length });
  try {
    gapSink?.({ cliVersion: version, missing: fresh, ...ids });
  } catch (err) {
    log.warn("tool-contract gap sink failed", { err: err instanceof Error ? err.message : String(err) });
  }
  return fresh;
}
