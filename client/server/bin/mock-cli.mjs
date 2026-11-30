/**
 * Mock CLI —— 与 claude 的 stream-json 双向协议同形的回放脚本。
 * STUDIO_ENGINE=mock 时网关用它替换 claude，全链路 E2E 不烧配额。
 *
 * 剧本触发词（写在用户消息里）：
 *   [mock:ask]   → 发起 ask_user（真实走 /internal/ask 长轮询，测按钮回路）
 *   [mock:hold=N]→ 驻留 N 秒再收尾（造"turn 进行中"窗口：gate/ask 门卫要求活 turn）
 *   [mock:quiet=N]→ 这一轮先静默 N 秒（一个字、一个工具都不出），然后照常往下走（T357：轮在跑、还没有任何输出就被收掉的窗口）
 *     + [mock:noise=M] → 驻留前先往 stdout 灌 M MiB 非 JSON 噪音行（64 KiB 一行；1-3 落账上限冒烟）
 *   [mock:ask] + [mock:askhold=N] → 答完再驻留 N 秒才收尾（1-3 切段接回冒烟）
 *   [mock:attachask=<path>] → 一段正文以 genkiai-attach 块收尾 → ask_user → 作答后接着说（T293 按段交付冒烟）
 *   [mock:attachsplit=<path>] → 块前正文 + 块开头的 ``` → 等轮内并入的 user 帧 → 块的其余部分 + 块后正文（T293 切段落在块中间）
 *   [mock:ask] + [mock:askbg] → 收尾时留一个仍在跑的后台任务 ⇒ 对话席轮末回收（T289：`CLI closed reason=turn_end_bg_tasks` 带本轮的等卡拆分）
 *   [mock:holdwhile=<abs path>] → 文件在就驻留（100ms 一看，上限 120s），文件没了立刻收尾；对席位房的转写回放免疫
 *                  （2026-09-17 共享域冒烟：三只主人卡工具要求活 chat 轮，冒烟在驻留窗口里 POST、答卡、再删文件放行）
 *   [mock:stallwhile=<abs path>] → 文件在就只发 tool_progress 心跳（字节不断、零实质进展），文件没了照常收尾；T267 到点卡冒烟的停滞形状
 *   [mock:stalltool] → 与 stallwhile 同用：停滞前先发一条真 Bash tool_use（`sleep 120 # mock stuck step`）并起一个真 `sleep 120` 子进程，
 *     停滞结束收掉子进程、回同 id 的 tool_result；T329 到点 / 恢复两行的现场（lastTool / deepestChild）冒烟用
 *   [mock:gate=X]→ 发起 phase_gate X（真实走 /internal/gate 长轮询，测门禁卡回路；T240 日志降噪冒烟用）
 *   [mock:slow]  → 分片慢速输出（测流式 UI）
 *   [mock:bg]    → 模拟后台任务 started/notification（测执行状态面板）
 *   [mock:bgout=N] → T250 夜巡形状：后台 Bash（回执带 .output 路径）+ TaskOutput 阻塞心跳死等 N 秒；文件由冒烟外写（MOCK_BGOUT_FILE）
 *     + [mock:wait=poll] → 同一局换 CC ≥2.1.277 的等待形状（TaskOutput 已摘）：前台 Bash 轮询那份 .output，自带任务帧 + 超时转后台回执
 *   [mock:busytools] → 等待分类的阴性对照：10s 零文本，只有普通前台 Bash / Read（照旧算实质进展）
 *   mock-stall-{once,persist}-<pid> 内容为 `poll` → 停滞剧本回放新等待形状（Bash 轮询 / 纯 sleep 轮询 / Read .output 轮换）
 *   MOCK_INIT_TOOLS / MOCK_CLI_VERSION → init 帧带 `tools` + `claude_code_version`（tool-contract 对账夹具；`--tools` 白名单席位回白名单本身）
 *   [mock:bglive]→ 只发 started 不发 notification：轮末 bg 仍在跑 ⇒ 席位走 seat_recycle 回收（T189）
 *     [mock:bglive=N] → 同上起 N 个（第 1 个描述 120 字、带多行与空白；T288 测收尾行清单的 ≤5 个 / ≤80 字）
 *   [mock:bgkilled] → 起一个后台任务后按 CLI 2.1.293 的停任务形状收掉（task_updated killed + task_notification stopped）：T288 测已停任务出表
 *   [mock:error] → 中途非零退出（测错误路径）
 *   [mock:api-error=NNN] → error result（subtype:success + is_error）带真 CLI 形状的
 *                  `API Error: NNN …` 文案（T171：测引擎路的状态码解析与分类）
 *   [mock:exit=N]→ 中途以退出码 N 退出（N=128+n 时即"信号被子进程编码成退出码"的形态）
 *   [mock:stderr=T]→ 往 stderr 写一行 T（造"原始 stderr 经 withStderrTail 进失败原因"的真实链路）
 *   [mock:echo]  → 原样回显收到的完整 prompt（测服务端注入：发言人前缀/语言指示等）
 *   [mock:subagent] → 主轮起 Agent 子代理，子代理增量/整帧/工具帧带 parent_tool_use_id（测子代理正文不进主回复）；
 *                  主模型自己另发一帧带 model/usage 的空正文整帧（测主会话 ctx 表只报主模型）
 *   [mock:push]  → 前台回合不带标记收尾，随后自发一段轮外（out-of-turn）收尾文本
 *                  （模拟后台任务完成后的 CLI self-turn）；[mock:pushdrive] 变体让
 *                  轮外文本以 PLAN_CONTINUE 结束（测轮外续跑判定，2026-07-20 根因修复）
 * 收到含 AUTORUN 指令的编排提示时，回复自动以 AUTORUN_DONE 结尾（测队列状态机）。
 *
 * review gate 场景指令（写在 Feature/Bug 的 Details 里，随 implement/bugfind 提示到达）：
 *   [mock:review=1,1,0]      → 后续 review pass 依序报 REVIEW_REQUIRED: 1,1,0（耗尽后报 0）；
 *                              值写 skip = 该 pass 整行不输出（测标记缺失的放行分支）
 *   [mock:review-sleep=20]   → 每个 review pass 先 sleep 20s（模拟慢 review / 不收敛耗时）
 *   [mock:blocked=<原因>]     → 收尾标记换成 AUTORUN_BLOCKED: <原因>（驱动 BLOCKED 失败路）
 *   [mock:review-esc=accept] → 升级轮回复以 REVIEW_REQUIRED: 0 收尾（等效用户点了「验收通过」，
 *                              测编排器的"人当场关闸"出口）；不写则等效点了「继续 review」
 *   （旧夹具里的 [mock:grade=…] / [mock:grade-esc=…] 标签不再有对应相位，原样忽略）
 * review pass 的回复会带回显行【mock review pass=N mode=fresh|resume required=X】，
 * 供冒烟脚本断言编排器直传的 mode 序列（run 内首 pass fresh、其后一律 resume）。
 */
import http from "node:http";
import { spawn } from "node:child_process";
// 2-7 起席位侧工具（含 internal-url.mjs）随接入端包走（client/agent/bin）；mock 与真 MCP 客户端仍用同一个解析器
import { internalRequestOptions, seatTokenHeaders } from "../../agent/bin/internal-url.mjs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const sessionId = process.env["MOCK_SESSION_ID"] || randomUUID();

/**
 * **测试专用**：把服务端注入给本进程的 `GENKIAI_TURN_KEY` 落到数据目录里。
 *
 * 冒烟脚本要扮演 ask-user MCP 去 POST `/internal/ask`，而服务端现在要验"你是不是当前这个
 * 引擎会话"（review #2 major）——真 MCP 从自己的 env 里拿，冒烟拿不到。写这一份让它们读到，
 * 比让每个冒烟去 prompt 里塞 `[mock:env]` 再解析回显干净得多。
 * mock-cli 只在 `STUDIO_ENGINE=mock` 时被 spawn，生产链路上**不存在**这条路径。
 */
try {
  const key = process.env["GENKIAI_TURN_KEY"];
  const dir = process.env["STUDIO_DATA_DIR"];
  const pid = process.env["GENKIAI_PROJECT_ID"];
  if (key && dir && pid) writeFileSync(join(dir, `mock-turn-key-${pid}`), key);
  // 2-1 · 同理：冒烟扮演席位工具直打 `/internal/*` 时还得出示这个会话的席位 token（`x-genkiai-seat-token`），真工具从 env 拿
  const seatToken = process.env["GENKIAI_SEAT_TOKEN"];
  if (seatToken && dir && pid) writeFileSync(join(dir, `mock-seat-token-${pid}`), seatToken);
} catch {
  /* 冒烟辅助而已，写不成也不该拖垮 mock CLI */
}
/**
 * **测试专用**（T221 review#1 F2）：staff 席位子进程实际拿到的 env 摘要落到数据目录
 * （`mock-seat-env-<staffId>`），让 staff-absorb 冒烟经**真 spawn seam** 验证 StaffSeat →
 * CliStreamSession childEnv → 子进程 这条接线（沙箱态必须带 NODE_USE_ENV_PROXY=1），而不是
 * 直调 helper 自证。只落名单内的键，不落 seatKey 一类凭据。
 */
try {
  const sid = process.env["GENKIAI_STAFF_ID"];
  const dir = process.env["STUDIO_DATA_DIR"];
  if (sid && dir) {
    const pick = ["GENKIAI_STAFF_ID", "GENKIAI_STAFF_SEAT", "GENKIAI_STUDIO_PORT", "NODE_USE_ENV_PROXY"];
    const seen = Object.fromEntries(pick.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    writeFileSync(join(dir, `mock-seat-env-${sid}`), JSON.stringify(seen));
  }
} catch {
  /* 同上 */
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

/**
 * 死亡出口（B21）：**stdout 冲刷完成后**再退——`emit(...); process.exit(1)` 的写法在管道上
 * 会随机把最后那个事件截掉（实测：error result 丢失 → 服务器只看到裸退 code=1，
 * 「CLI turn errored」被顶成「CLI exited mid-turn」，冒烟随机红）。
 * 返回的 promise 永不 resolve —— 调用处 await 它，杜绝死亡分支之后的代码继续跑。
 */
function emitAndExit(obj, code, stderrLine) {
  if (stderrLine) process.stderr.write(stderrLine);
  return new Promise(() => {
    process.stdout.write(JSON.stringify(obj) + "\n", () => process.exit(code));
  });
}

/** T261 · **上游过载**形态（2026-09-22 生产实录同形）：10 帧 system/api_retry（attempt 1..10、
 *  error_status 529、retry_delay_ms 按下表 —— 冒烟按这张表算 Σ）+ 1 帧顶层 rate_limit_event
 *  （overageStatus:rejected / out_of_credits 那几格）+ result 帧 subtype:success api_error_status:529
 *  后 exit 1（与 fail429 同形）。两个入口共用：prompt 标记 `[mock:fail529]`（裸 CliStreamSession 直驱）
 *  与一次性 flag `mock-die-once-<pid>` 内容 `fail529`（chat 席：失败轮的消息会被回灌进下一轮 prompt，
 *  标记必然复发，只有 flag 才能"只死这一回"、让随后那轮真恢复）。延迟只写进帧、不真睡。
 *  延迟表的字面量被 chat-stream-smoke / chat-fail-log-smoke 按源码原样对拍，改数字先改两处冒烟。 */
const FAIL529_DELAYS = [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 38359];
function emitFail529(sessionId) {
  for (let i = 0; i < FAIL529_DELAYS.length; i++) {
    emit({ type: "system", subtype: "api_retry", attempt: i + 1, max_retries: 10, retry_delay_ms: FAIL529_DELAYS[i], error_status: 529, error: "overloaded_error", session_id: sessionId, uuid: `mock-retry-${i + 1}` });
  }
  emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1790047800, rateLimitType: "five_hour", overageStatus: "rejected", overageDisabledReason: "out_of_credits", isUsingOverage: false }, session_id: sessionId, uuid: "mock-rl-1" });
  return emitAndExit(
    { type: "result", subtype: "success", api_error_status: 529, result: "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.", session_id: sessionId },
    1,
  );
}

/**
 * **测试专用**：让冒烟能造出"MCP 没挂上"的 init 帧。
 *
 * 走 env 而不是 prompt 里的 `[mock:xxx]`：init 帧在**读 prompt 之前**就发出去了，
 * 指令来不及影响它（与 `MOCK_SESSION_ID` 同一条理由）。
 *
 * - `MOCK_MCP_SERVERS`       → 放进 `mcp_servers`，形如 `[{"name":"x","status":"failed"}]`
 * - `MOCK_MCP_RECHECK_SERVERS` → **复核**（B9）时 `mcp_status` 控制请求的回执内容；
 *                              不设就沿用 `MOCK_MCP_SERVERS`（即"状态没变")
 * - `MOCK_MCP_SERVER_ERRORS` → 放进 `mcp_server_errors`（**只在 config 校验失败时才有**）
 *
 * **两个都不设 = 两个字段都不出现**，与旧 CLI（< 2.1.219）同形 —— 那正是阴性对照要的：
 * 判据拿不到信息时一条噪音都不该产生。解析失败也当没设，绝不因为一个测试钩子把桩搞崩。
 */
function mockJsonEnv(name) {
  const raw = process.env[name];
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
const mockMcpServers = mockJsonEnv("MOCK_MCP_SERVERS");
const mockMcpRecheck = mockJsonEnv("MOCK_MCP_RECHECK_SERVERS") ?? mockMcpServers;
const mockMcpErrors = mockJsonEnv("MOCK_MCP_SERVER_ERRORS");

// **测试专用**（T216）：真 CLI 收到 SIGTERM 会自己把它译成退出码 128+15=143（Node 报
// `code:143 signal:null`，2026-09-02 pm2-out 32/32 轮 cron 回收如此）；mock 默认不装处理器，
// 以 `code:null signal:"SIGTERM"` 死 —— exit-attribution 族冒烟正断言那副原始形状。
// 要复刻真 CLI 的常规回收（cron 席降档判定要 `code === 143`），冒烟设 MOCK_SIGTERM_EXIT_CODE=143
// 按需开；开着时 stdin EOF 不再自退（产线 grace=0 的取消里进程是被 SIGTERM 收走的，不是读到
// EOF 自己走的 —— 否则 mock 会抢在信号前以 code:0 退出，形状就不是产线那副）。
// `MOCK_SIGTERM_EXIT_CODE=raw`：**不译码但也不在 EOF 自退**，让 SIGTERM 原样打死进程
// （`code:null signal:"SIGTERM"`）—— 那正是「进程没把信号译成退出码」的产线形状，降档判定必须
// 把它当非常规（code ≠ 143）。
const sigtermMode = (process.env.MOCK_SIGTERM_EXIT_CODE ?? "").trim();
const sigtermExitCode = Number(sigtermMode);
const translateSigterm = Number.isInteger(sigtermExitCode) && sigtermExitCode > 0;
const holdOnEof = translateSigterm || sigtermMode === "raw";
if (translateSigterm) process.on("SIGTERM", () => process.exit(sigtermExitCode));

// **测试专用**（B21）：spawn 记账 —— 每次被 spawn 把 resume id + 完整 argv 追加进数据目录，
// 让冒烟能断言「第一次带 --resume <stale>、自愈重试那次不带」。spawnOverride 现在会把真实
// CLI 参数原样附在 mock 自己的 argv 后面（cli-session spawnChild），这里照单入账。
// `sid` = 本进程将自报的 session_id（T62 grade#1）：init/result 都用它 ⇒ 冒烟可断
// 「重试轮 resume === 报错轮自报 sid」——会话链条连续，而不只是"resume 非空"。
// `model` = --model 实参（T62 grade#2）：plan 兜底「回落 **Dev 模型**」的实锤就是
// 重试轮 spawn 换了引擎实参——光看文案/kv 断不出 ensureStream 真按 flag 换了模型。
// `systemPrompt` / `addDirs` = B30 隔离冒烟读取**真实 spawn 参数**，证明 prompt 与目录授权
// 收到的是项目分区而不是全局 uploads 根；只写临时 STUDIO_DATA_DIR，生产路径不存在。
const argvTail = process.argv.slice(2);
const resumeAt = argvTail.indexOf("--resume");
const resumeId = resumeAt >= 0 ? (argvTail[resumeAt + 1] ?? null) : null;
const modelAt = argvTail.indexOf("--model");
const modelArg = modelAt >= 0 ? (argvTail[modelAt + 1] ?? null) : null;
const systemPromptAt = argvTail.indexOf("--append-system-prompt");
const systemPromptArg = systemPromptAt >= 0 ? (argvTail[systemPromptAt + 1] ?? null) : null;
// `mcpConfig` = --mcp-config 实参（T165）：library 冒烟按它**读真被指向的文件**断 mcpServers
// 键集 —— 生效集合翻转后写盘缓存不失效的话，这里露馅。
const mcpConfigAt = argvTail.indexOf("--mcp-config");
const mcpConfigArg = mcpConfigAt >= 0 ? (argvTail[mcpConfigAt + 1] ?? null) : null;
// `settings` / `permissionMode` = --settings / --permission-mode 实参（2026-09-17 共享域）：引擎/chat/cron 席在
// bypassPermissions 之下也会带一份生成的 deny `--settings`（兄弟项目只读 + 秘密排除）—— 冒烟按 `settings`
// 读盘上那份文件断规则，按 `permissionMode` 证明它与 bypassPermissions 同车。
const settingsAt = argvTail.indexOf("--settings");
const settingsArg = settingsAt >= 0 ? (argvTail[settingsAt + 1] ?? null) : null;
const permissionModeAt = argvTail.indexOf("--permission-mode");
const permissionModeArg = permissionModeAt >= 0 ? (argvTail[permissionModeAt + 1] ?? null) : null;
// `effort` = --effort 实参（2026-09-22 夜，自建端点手输 effort）：model-config 冒烟按它断「Space Config 里敲的值原样到了 spawn」；缺席 = null（空名单不传）。
const effortAt = argvTail.indexOf("--effort");
const effortArg = effortAt >= 0 ? (argvTail[effortAt + 1] ?? null) : null;
// R8-T3-1 · `--setting-sources` 的实参（席位恒给 ""；没给 ⇒ null）+ 隔离相关的环境变量（T293 起含跨会话通讯开关）：seat-config 冒烟按真 spawn 断言
const settingSourcesAt = argvTail.indexOf("--setting-sources");
const settingSourcesArg = settingSourcesAt >= 0 ? (argvTail[settingSourcesAt + 1] ?? null) : null;
const isolationEnv = Object.fromEntries(["DISABLE_AUTOUPDATER", "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD", "CLAUDE_CODE_HARBOR_KITE"].map((k) => [k, process.env[k] ?? null]));
const addDirs = [];
for (let i = 0; i < argvTail.length; i++) {
  if (argvTail[i] !== "--add-dir") continue;
  for (i += 1; i < argvTail.length && !argvTail[i].startsWith("--"); i++) addDirs.push(argvTail[i]);
  i -= 1;
}
// 1-8 · `cwd` = 子进程真正的工作目录；`mcpConfigBody` / `settingsBody` = spawn 那一刻**从 CLI 这一侧**读到的文件全文（读不到 ⇒ null）——
// 席位配置文件改为每只进程写进席位临时区、进程退出后删，冒烟据此证明「CLI 起来时文件就在、内容就是 Studio 渲染的那份」，事后不必再去找文件；
// `modelCatalog` = GENKIAI_MODEL_CATALOG_PATH（review CLI 读的合并目录在工作机上的路径）。
const readBody = (p) => {
  if (!p) return null;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
try {
  const dir = process.env["STUDIO_DATA_DIR"];
  // staff 席位的 spawn env 没有 GENKIAI_PROJECT_ID —— 用 GENKIAI_STAFF_ID 回退记账（T165：
  // library 冒烟要对 staff 席的真 spawn 参数断言）。
  const pid = process.env["GENKIAI_PROJECT_ID"] ?? (process.env["GENKIAI_STAFF_ID"] ? `staff-${process.env["GENKIAI_STAFF_ID"]}` : null);
  if (dir && pid) {
    appendFileSync(
      join(dir, `mock-spawns-${pid}`),
      JSON.stringify({
        resume: resumeId, sid: sessionId, model: modelArg, effort: effortArg, systemPrompt: systemPromptArg, addDirs, mcpConfig: mcpConfigArg, settings: settingsArg, permissionMode: permissionModeArg, settingSources: settingSourcesArg, isolationEnv,
        cwd: process.cwd(), mcpConfigBody: readBody(mcpConfigArg), settingsBody: readBody(settingsArg), modelCatalog: process.env["GENKIAI_MODEL_CATALOG_PATH"] ?? null,
      }) + "\n",
    );
  }
} catch {
  /* 冒烟辅助而已 */
}

// B21：失效 resume 复现 —— id 以 `stale-` 开头视为「另一个配置目录里的会话」，逐字复刻真 CLI
// 的死法（探针实测 @ AUDIT 1c1d32e9）：**不发 init**，唯一一个 error result 事件（is_error:true、
// errors:[...]、`result` 字符串字段缺失）+ stderr 同文 + exit 1。正常 UUID 的 --resume（mock
// 自己上一轮的 session id）不受影响，既有多轮冒烟照旧。
if (resumeId && resumeId.startsWith("stale-")) {
  const msg = `No conversation found with session ID: ${resumeId}`;
  await sleep(150); // 真 CLI ~1.3s 才退：给宿主的 stdin 写入留一拍，别在写入前就关管道
  await emitAndExit(
    {
      type: "result",
      subtype: "error_during_execution",
      duration_ms: 0,
      duration_api_ms: 0,
      is_error: true,
      num_turns: 0,
      stop_reason: null,
      session_id: resumeId,
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      uuid: randomUUID(),
      errors: [msg],
    },
    1,
    msg + "\n",
  );
}

// **测试专用**（T57）：init 帧的两种形态钩子，走数据目录里的 flag 文件而非 prompt 标记 ——
// init 在读 prompt **之前**就发出去了，prompt 标记根本来不及影响它（与 MOCK_SESSION_ID 同一条理由）。
//   mock-no-init-<pid>   → **一个 init 都不发** ⇒ 服务端侧 sessionId 恒为 null（复刻 2026-08-06 事故形态）
//   mock-slow-init-<pid> → 发 init 之前先 sleep N 毫秒（给 ready 埋点造一个真实可测的差值）
const flagOf = (name) => {
  const dir = process.env["STUDIO_DATA_DIR"];
  const pid = process.env["GENKIAI_PROJECT_ID"];
  return dir && pid ? join(dir, `${name}-${pid}`) : null;
};
{
  const noInit = flagOf("mock-no-init");
  if (noInit && existsSync(noInit)) {
    // 一次性：读到即删，只影响这一次 spawn
    try { rmSync(noInit); } catch { /* 冒烟辅助 */ }
    // 不发 init、也不退出 —— 就这么挂着等被 cancel（正是事故里那个形态）。
    // 必须自己吊住事件循环：光 `await new Promise(() => {})` 会让 Node 判定"无事可做"
    // 并以 **code 13** 直接退（实测），那就变成"自己死了"而不是"被 cancel 杀了"。
    setInterval(() => {}, 1 << 30);
    await new Promise(() => {});
  }
  // T233 · MOCK_READY_DELAY_MS：env 形式的首帧延迟（与 mock-slow-init 旗标同义，冒烟起隔离实例时更顺手）
  const slow = flagOf("mock-slow-init") ?? (Number(process.env["MOCK_READY_DELAY_MS"]) > 0 ? String(Number(process.env["MOCK_READY_DELAY_MS"])) : null);
  if (slow && existsSync(slow)) {
    const ms = Number(readFileSync(slow, "utf-8").trim()) || 1500;
    try { rmSync(slow); } catch { /* 冒烟辅助 */ }
    await sleep(ms);
  }
}

// 2026-09-21 · init 工具面（tool-contract 对账的夹具）：`MOCK_INIT_TOOLS="Bash,Read,…"` + `MOCK_CLI_VERSION`。
// 不设 = 老样子没有 `tools` 字段（宿主把「没有」当「不知道」，整段对账跳过 —— 既有冒烟零影响）。
// `--tools` 白名单席位照真 CLI 实测（2.1.278）：init.tools **恰是白名单本身**。
const mockInitTools = (() => {
  const raw = process.env["MOCK_INIT_TOOLS"];
  if (!raw) return null;
  const at = process.argv.indexOf("--tools");
  const whitelist = at >= 0 ? (process.argv[at + 1] ?? "").split(",").filter(Boolean) : null;
  return whitelist ?? raw.split(",").map((t) => t.trim()).filter(Boolean);
})();

emit({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  ...(mockInitTools ? { tools: mockInitTools, claude_code_version: process.env["MOCK_CLI_VERSION"] ?? "0.0.0-mock" } : {}),
  ...(mockMcpServers ? { mcp_servers: mockMcpServers } : {}),
  ...(mockMcpErrors ? { mcp_server_errors: mockMcpErrors } : {}),
});

function emitText(text) {
  // 裸文本 -p 形态（对话席）：真 CLI 在 --include-partial-messages 下**先发 text_delta
  // 流、再发全量 assistant 事件**，而对话席的展示文本只吃 stream_event 的 delta
  // （assistant.ts handleLine —— 全量事件只用于工具 chip / usage）。mock 只发全量事件的话，
  // 对话席一轮"整字未说"、误判失败（T165 library 冒烟实测撞到）。同形补上 delta；
  // stream-json bidi 形态（引擎/staff）不变 —— cli-session 吃的是全量事件，补 delta 会双份。
  if (bareTextMode) {
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } }, session_id: sessionId });
  }
  emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
}
let bareTextMode = false;
function emitTool(name, input, id) {
  emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", ...(id ? { id } : {}), name, input }] } });
}

/** T240 · 与 askUser 同形，只是走 /internal/gate（tool_use 帧名 phase_gate；服务端按 Approve / 其它 回球）。 */
async function requestGate(gate, summary) {
  const base = process.env["GENKIAI_INTERNAL_ASK_URL"];
  const sessionKey = process.env["GENKIAI_SESSION_KEY"];
  if (!base || !sessionKey) return "(no gate endpoint)";
  const toolId = `toolu_gate_${++askSeq}`;
  emitTool("mcp__genkiai-ask-user__phase_gate", { gate, summary }, toolId);
  const body = JSON.stringify({ sessionKey, turnKey: process.env["GENKIAI_TURN_KEY"] ?? null, gate, summary });
  const answer = await new Promise((resolve) => {
    const req = http.request(
      { ...internalRequestOptions(base, "/internal/gate"), method: "POST", headers: { ...seatTokenHeaders(), "content-type": "application/json" } },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(buf).answer ?? JSON.parse(buf).message ?? "");
          } catch {
            resolve("");
          }
        });
      },
    );
    req.setTimeout(0);
    req.on("error", () => resolve("(gate transport error)"));
    req.end(body);
  });
  emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: String(answer) }] } });
  return answer;
}

let askSeq = 0;
async function askUser(question, options, opts = {}) {
  const base = process.env["GENKIAI_INTERNAL_ASK_URL"];
  const sessionKey = process.env["GENKIAI_SESSION_KEY"];
  if (!base || !sessionKey) return "(no ask endpoint)";
  // T233 · 对齐真 CLI：tool_use 必带 id，答完必回同 id 的 tool_result 用户帧。旧写法不带 id 也不回执，
  // cli-session 的 inAskUserCall 只在收到回执或流关闭时复位 ⇒ 一次 [mock:ask] 之后整条流的停滞看门狗
  // 永久停摆（stall-watchdog S4 之后再排 S5 停滞局就永远判不死——实测挂满 180s）。
  const askToolId = opts.skipToolFrame ? null : `toolu_ask_${++askSeq}`;
  if (askToolId) emitTool("mcp__genkiai-ask-user__ask_user", { question, options }, askToolId);
  // W3：与真 MCP 客户端同一解析器（internal-url.mjs）—— unix 基址下 mock 引擎的 ask
  // 回路照样走 socket，冒烟才能在 unix 形态下端到端驱动 [mock:ask]。
  // 与真 MCP 同款：带上会话 nonce（服务端要验"你是不是当前这个引擎会话"）
  const body = JSON.stringify({ sessionKey, turnKey: process.env["GENKIAI_TURN_KEY"] ?? null, question, options });
  const answer = await new Promise((resolve) => {
    const req = http.request(
      { ...internalRequestOptions(base, "/internal/ask"), method: "POST", headers: { ...seatTokenHeaders(), "content-type": "application/json" } },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(buf).answer ?? "");
          } catch {
            resolve("");
          }
        });
      },
    );
    req.setTimeout(0);
    req.on("error", () => resolve("(ask transport error)"));
    req.end(body);
  });
  if (askToolId) emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: askToolId, content: String(answer) }] } });
  return answer;
}

// review gate 场景状态（进程 = 一条 CLI 流，跨 turn 持久；每个 item 的 phase-start 提示重置）
const review = { plan: [], sleepSec: 0, pass: 0, escAccept: false };
/** T150 · `[mock:blocked=<原因>]` —— 收尾标记换成 `AUTORUN_BLOCKED: <原因>`，
 *  用来驱动 failGroup 的**另一条**失败路（BLOCKED 收尾），与"引擎子进程被杀"那条区分开。 */
let blockedReason = null;

// T64 · usage 帧回放（`[mock:usage]` 写在 item Details 里）。开关**随带 itemBrief 的阶段轮
// 锁存**：gate/fix/升级轮的 prompt 不带 Details，沿用锁存值；跨 item 的第一个带 brief 轮
//（feature=rubric / bug=bugfind）必然重置 —— 不会把上一个 item 的开关漂给下一个。
// 帧数字是 usage-ledger 冒烟的显式期望常量（改这里必须同步冒烟）：
//   帧 A（同 message.id **发两次** —— 真 CLI 同一条消息事件重发两次，去重探针）
//   帧 B 一次；synthetic 帧 usage 全 0（真 CLI 补帧形态 ——「拿最后一个 model 当模型名」在这现形）
//   result 自带自洽总计（= 去重后 A+B）：input 630 = (100+20+300)+(50+10+150)，output 60 = 40+20
const usageFrames = { on: false };
const USAGE_MODEL = "mock-sonnet";
function emitUsageFrames() {
  const frame = (id, model, usage) => emit({ type: "assistant", message: { id, role: "assistant", model, content: [], usage } });
  const A = { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 300, output_tokens: 40 };
  frame("mock-usage-a", USAGE_MODEL, A);
  frame("mock-usage-a", USAGE_MODEL, A); // 重发（同 id）—— 台账只许计一次
  frame("mock-usage-b", USAGE_MODEL, { input_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 150, output_tokens: 20 });
  frame("mock-usage-syn", "<synthetic>", { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 });
}
const usageResultExtra = () =>
  usageFrames.on
    ? {
        usage: { input_tokens: 150, cache_creation_input_tokens: 30, cache_read_input_tokens: 450, output_tokens: 60 },
        modelUsage: { [USAGE_MODEL]: { inputTokens: 630, outputTokens: 60, contextWindow: 200000 } },
      }
    : // 出厂降级形态 = **空 usage 对象**，不是缺字段（与上面 stale-resume 的 error result 同形，
      // rubric 事实 3 的原文）——「result usage:{} 被伪造成 {0,0}」这类回归必须真的走到
      // turnUsage 的零守卫上（grade#1 R3 反例）
      { usage: {}, modelUsage: {} };

// 轮内追加（2026-08-28 换轨）：真 CLI 2.1.245 在 stream-json 双向模式下把**轮中到达的
// user 帧并入当前轮**（恰一个 result、终稿覆盖追加内容——宿主真跑探针实测）。mock 同形：
// 轮在途时收到的 user 帧进 midTurnTexts，收尾统一"看见"（MID-TURN-SEEN 行进终稿）。
let turnActive = false;
let midTurnTexts = [];

// T318 B2 · [mock:termhold]：这只进程从此对 SIGTERM 与 stdin EOF 都不理（只有接入端宽限后补的 SIGKILL 收得掉）——
// 造一次「cancel 了、收尾行迟迟不来」，冒烟据此看 `cancel not closed` 的看门狗真在会话上武装了
let termHold = false;
async function handleTurn(prompt) {
  if (!termHold && prompt.includes("[mock:termhold]")) {
    termHold = true;
    process.removeAllListeners("SIGTERM"); // MOCK_SIGTERM_EXIT_CODE 装的「收到就退」也摘掉
    process.on("SIGTERM", () => {});
  }
  let full = "";
  const say = async (t, delay = 120) => {
    full += t;
    emitText(t);
    await sleep(delay);
  };

  // [mock:quiet=N]（T357）：先静默 N 秒。与 [mock:hold] 一样会随席位房的转写回放，所以只给不再起下一轮的席位用
  const quiet = prompt.match(/\[mock:quiet=(\d+)\]/);
  if (quiet) await sleep(Number(quiet[1]) * 1000);
  // **测试专用**（2026-11-30）：`mock-drive-fail-at-<pid>`（内容 K）⇒ 第 K 个续航轮一开始就以 error result 失败退出、不吐正文
  // （测「第 20 轮没回成不算撞上限」；`mock-drive-rounds-<pid>` 见下方续航段）
  {
    const k = prompt.match(/\[Plan drive · continuation (\d+)\]/)?.[1];
    const dir = process.env["STUDIO_DATA_DIR"];
    const pid = process.env["GENKIAI_PROJECT_ID"];
    const failFlag = k && dir && pid ? join(dir, `mock-drive-fail-at-${pid}`) : null;
    if (failFlag && existsSync(failFlag) && Number(k) === Number(readFileSync(failFlag, "utf-8").trim())) {
      await emitAndExit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, session_id: sessionId, errors: ["mock boom (drive fail-at)"] }, 1, "mock boom drive fail-at\n");
    }
  }

  let stallMode = false; // B26 停滞剧本开关（flag 判定在下面的 try 里，循环本体在 try 外）
  let stallShape = "taskoutput"; // 2026-09-21 · flag 文件内容 `poll` ⇒ 回放 CC ≥2.1.277 的等待形状（TaskOutput 已摘）
  // **测试专用**（B21 R2）：一次性死亡 flag —— 冒烟往数据目录放 `mock-die-once-<pid>`
  // （内容 `errresult` = 吐非 resume 类 error result 后退 1；`exit1` = 一个 result 都不吐直接退 1），
  // mock 读到即删、只死这一回。**故意不走 prompt 标记**：engine mention 会把上一轮之后的人类
  // 发言回灌进下一轮 prompt，失败轮的消息必然复发，prompt 标记会把「下一条 @ 能起轮」的
  // 探针也一并炸掉（empty-reply-guard 场景 3 踩过的同一类坑）。
  try {
    const dir = process.env["STUDIO_DATA_DIR"];
    const pid = process.env["GENKIAI_PROJECT_ID"];
    // **测试专用**（T62 R2a）：**持续**死亡 flag —— `mock-die-persist-<pid>` 存在则**每一轮**
    // 都吐 error_during_execution 退 1，**不自删**（由冒烟控制移除）。die-once 读后即删、逮不住
    // T62「二连败」：一次性 flag 在重试轮已被消费，重试必然成功。二连败要每一轮都死。
    const persistFlag = dir && pid ? join(dir, `mock-die-persist-${pid}`) : null;
    if (persistFlag && existsSync(persistFlag)) {
      await emitAndExit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, session_id: sessionId, errors: ["mock boom (persistent errresult)"] }, 1, "mock boom persist\n");
    }
    // **测试专用**（B26）：停滞剧本 flag 判定 —— 事故形状回放的开关。
    // `mock-stall-once-<pid>` 读到即删（重试轮换新进程、flag 已消费 → 恢复正常）；
    // `mock-stall-persist-<pid>` 不自删（二连停滞 → failItem 那条腿，由冒烟移除）。
    // 走 flag 不走 prompt 标记：停滞重试轮的 prompt 与原轮**逐字相同**，标记分不出第几次。
    // **只在这里读 flag**，死等循环本体放在吞错 try 之外 —— 循环内任何异常若被这个
    // catch 吞掉会跌落到正常收尾，把"永挂"夹具意外洗白成"成功轮"（突变验红时实测过一次）。
    const stallPersist = dir && pid ? join(dir, `mock-stall-persist-${pid}`) : null;
    const stallOnce = dir && pid ? join(dir, `mock-stall-once-${pid}`) : null;
    const shapeOf = (file) => (readFileSync(file, "utf-8").trim() === "poll" ? "poll" : "taskoutput");
    if (stallPersist && existsSync(stallPersist)) {
      stallShape = shapeOf(stallPersist);
      stallMode = true;
    } else if (stallOnce && existsSync(stallOnce)) {
      stallShape = shapeOf(stallOnce);
      rmSync(stallOnce);
      stallMode = true;
    }

    const flag = dir && pid ? join(dir, `mock-die-once-${pid}`) : null;
    if (flag && existsSync(flag)) {
      const mode = readFileSync(flag, "utf-8").trim();
      rmSync(flag);
      if (mode === "errresult") {
        await emitAndExit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, session_id: sessionId, errors: ["mock boom (one-shot errresult)"] }, 1, "mock boom\n");
      }
      if (mode === "errresult-partial") {
        // grade #2 carry-over：先流出一段正文再死 —— 「拿部分正文当成功 resolve」的削弱
        // 重构会在这一腿现形（失败行消失、错误被吞成一条普通回复）。
        emitText("PARTIAL-BEFORE-BOOM 这段已经说出口了。");
        await sleep(200);
        await emitAndExit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, session_id: sessionId, errors: ["mock boom after partial"] }, 1, "mock boom after partial\n");
      }
      if (mode === "exit1") {
        await sleep(50);
        process.exit(1);
      }
      if (mode === "model-not-found") {
        // 真 CLI（2.1.288，探针 2026-10-03）对不存在的模型名的形状：一条合成的 assistant 事件（error:"model_not_found"）说那段罐头话，
        // 然后 result 是 subtype:success + is_error:true + api_error_status:404、正文同一段话，退 1。
        const text = "There's an issue with the selected model (mock-missing-model). It may not exist or you may not have access to it. Run --model to pick a different model.";
        emit({ type: "assistant", error: "model_not_found", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] }, session_id: sessionId });
        await emitAndExit({ type: "result", subtype: "success", is_error: true, api_error_status: 404, num_turns: 1, result: text, session_id: sessionId }, 1, "");
      }
      if (mode === "fail529") {
        await emitFail529(sessionId); // T261 · 一次性上游过载（见 emitFail529）
      }
      if (mode.startsWith("fail429-while=")) {
        // 账号归因冒烟 · 轮跑到一半再撞限额：`fail429-while=<abs path>` ⇒ 文件在就驻留（100ms 一看，上限 120s），文件没了吐一条
        // 撞周限额的 result（subtype:success + api_error_status:429，与 [mock:fail429] 同形）后退 1。驻留期间冒烟去切号，
        // 于是撞限额的是一只切号前起的进程。
        const holdFile = mode.slice("fail429-while=".length);
        const until = Date.now() + 120_000;
        while (existsSync(holdFile) && Date.now() < until) await sleep(100);
        await emitAndExit(
          { type: "result", subtype: "success", api_error_status: 429, result: "You've hit your weekly limit · resets 8am (Asia/Tokyo)", session_id: sessionId, usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 80, output_tokens: 5 }, modelUsage: {} },
          1,
        );
      }
      if (mode === "pushdrive") {
        // B22 review#1：一次性 push 续航剧本 —— **必须走 flag 而不是 prompt 标记**：
        // ① mention/orchestrator prompt 都会把聊天上下文带进来，`[mock:pushdrive]` 字样会被
        //    之后每个阶段轮重放（实测把阶段回复拆得面目全非）；② 轮外窗口拉长（tool 后 1.5s
        //    才收尾），让冒烟能在「轮外已占道」期间起 run，轮外落定才真的落在 run 运行态里。
        emitText("前台回合收尾（后台任务还在跑）。");
        emit({ type: "result", result: "前台回合收尾（后台任务还在跑）。", session_id: sessionId });
        await sleep(600);
        emitTool("Bash", { command: "echo bg-done", description: "check bg result" });
        await sleep(1500);
        emitText("后台任务完成，真正收尾。\n\nPLAN_CONTINUE");
        emit({ type: "result", result: "", session_id: sessionId });
        return;
      }
    }
  } catch {
    /* 冒烟辅助而已 */
  }

  // **测试专用**（B26）：停滞剧本本体 —— 事故形状回放：短文本后进入 TaskOutput 阻塞心跳
  // 死等循环（调用 + 超时回执、混入非进展 system 心跳、永不 result）。**必须在吞错 try
  // 之外**：夹具要挂就挂得纯粹，异常被吞会洗白成成功轮。
  if (stallMode && stallShape === "poll") {
    // 2026-09-21 · CC ≥2.1.277 的事故形状（2.1.278 真机实测回放，帧形逐字段同形）：后台 Bash 起任务（回执带 .output 路径）→
    // 死等循环三种等待轮换：① 前台 Bash 轮询那份 .output ② 循环体只有 sleep 的纯轮询（等哨兵文件，不点名已知落点）
    // ③ Read 那份 .output。每个前台 Bash 自带 `task_started{tool_use_id,is_backgrounded:false}`、顶层 `tool_progress`
    // 心跳、超时回执 "was moved to the background" + `task_updated{patch:{is_backgrounded:true}}` —— 这三种任务帧都在
    // 停滞看门狗的 system 白名单里：只把 tool_use / tool_result 判成心跳的弱实现，会被它们永续命，这局挂死（冒烟超时红）。
    const out = join(process.env["STUDIO_DATA_DIR"] ?? "/tmp", "mock-hang.output");
    emitText("开始等一个永远不会回来的后台任务……");
    emitTool("Bash", { command: "node scripts/never-ends.mjs; echo \"__DONE exit=$?\"", run_in_background: true, description: "hang (mock)" }, "mock-hang-launch");
    await sleep(100);
    emit({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-hang-launch", content: `Command running in background with ID: mock-hang. Output is being written to: ${out}. You will be notified when it completes. To check interim output, use Read on that file path.` }] },
      tool_use_result: { backgroundTaskId: "mock-hang" },
    });
    emit({ type: "system", subtype: "task_started", task_id: "mock-hang", tool_use_id: "mock-hang-launch", description: "hang (mock)", is_backgrounded: true, task_type: "local_bash" });
    for (let i = 1; ; i++) {
      const id = `mock-hang-wait-${i}`;
      if (i % 3 === 0) {
        emitTool("Read", { file_path: out }, id);
        await sleep(300);
        emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "1\tstage 1" }] } });
        await sleep(500);
        continue;
      }
      const command = i % 3 === 1
        ? `f="${out}"; until grep -q "__DONE" "$f"; do sleep 5; done; tail -n 5 "$f"`
        : "until [ -f /tmp/mock-never-appears.flag ]; do\n  sleep 5\ndone";
      emitTool("Bash", { command, timeout: 600000, description: "Wait for the task to finish" }, id);
      emit({ type: "system", subtype: "task_started", task_id: `mock-poll-${i}`, tool_use_id: id, description: "Wait for the task to finish", is_backgrounded: false, task_type: "local_bash" });
      await sleep(400);
      emit({ type: "tool_progress", tool_use_id: id, tool_name: "Bash", elapsed_time_seconds: 30 });
      emit({ type: "system", subtype: "status", status: "waiting_for_tool" });
      emit({ type: "system", subtype: "rate_limit_event", info: { mock: true } });
      await sleep(400);
      emit({ type: "system", subtype: "task_updated", task_id: `mock-poll-${i}`, patch: { is_backgrounded: true } });
      emit({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `Command did not complete within its 600s timeout and was moved to the background (ID: mock-poll-${i}). Output is being written to: ${out}.poll-${i}. You will be notified when it completes. To check interim output, use Read on that file path.` }] },
        tool_use_result: { backgroundTaskId: `mock-poll-${i}`, timedOutAfterMs: 600000 },
      });
      await sleep(700);
    }
  }
  if (stallMode) {
    emitText("开始等一个永远不会回来的后台任务……");
    for (let i = 1; ; i++) {
      emitTool("TaskOutput", { task_id: "mock-hang", block: true, timeout: 600000 }, `mock-hang-call-${i}`);
      await sleep(500);
      // grade#1 R1 反例常驻夹具：死等期间混入**非进展 system 心跳**（status/rate_limit）——
      // 「非 init system 帧皆进展」的弱实现会被它们永续命，这局直接挂死（冒烟超时红）。
      emit({ type: "system", subtype: "status", status: "waiting_for_tool" });
      emit({ type: "system", subtype: "rate_limit_event", info: { mock: true } });
      // T265 · 生产形状的**顶层** rate_limit_event（没有分支消费 ⇒ 落 rawOutBuf ⇒ 判死 Error 带 ` | stdout tail: …`）：
      // 事故里 reason = msg.slice(-300) 只剩这段尾巴、错误头 "turn stalled" 被挤掉，夹具要复现的正是这个长度。
      emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1790000000, rateLimitType: "five_hour", overageStatus: "rejected", overageDisabledReason: "org_level_disabled", isUsingOverage: false }, uuid: `mock-rl-${i}`, session_id: sessionId });
      await sleep(300);
      emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `mock-hang-call-${i}`, content: "<retrieval_status>timeout</retrieval_status>" }] } });
      await sleep(800);
    }
  }

  // T64 · usage 帧开关锁存：带 itemBrief 的阶段轮（rubric/implement/bugfind）按**本 item**
  // 的 Details 重置；其余轮沿用。slice 从 opener 起 —— 批量 prelude 里其他 item 的 Details
  // 排在 opener 之前，不能误读（与下面 review 剧本的 phaseStart 同一条理由）。
  const briefAt = prompt.search(/Investigate Bug:|Build Feature:|Write the acceptance RUBRIC for:/);
  if (briefAt >= 0) usageFrames.on = /\[mock:usage\]/.test(prompt.slice(briefAt));

  // item 开工提示（implement/bugfind 带 Details）→ 重置并解析 review 场景指令。
  // 只看 phase 标记之后的段落：批量 prelude 会把其他 item 的 Details 排在前面，不能误读。
  const phaseStart = prompt.search(/Build Feature:|Investigate Bug:/);
  if (phaseStart >= 0) {
    const seg = prompt.slice(phaseStart);
    review.plan = [];
    review.sleepSec = 0;
    review.pass = 0;
    review.escAccept = false;
    const parsePlan = (raw) => raw.split(",").map((s) => s.trim()).filter(Boolean).map((s) => (s === "skip" ? "skip" : Number(s)));
    const plan = seg.match(/\[mock:review=([^\]]*)\]/);
    if (plan) review.plan = parsePlan(plan[1]);
    const slp = seg.match(/\[mock:review-sleep=(\d+)\]/);
    if (slp) review.sleepSec = Number(slp[1]);
    review.escAccept = /\[mock:review-esc=accept\]/.test(seg);
    const blocked = seg.match(/\[mock:blocked=([^\]]*)\]/);
    blockedReason = blocked ? blocked[1] : null;
  }

  // 冒烟取"服务端注入进来的 env"用（**只在 mock CLI 里存在**，生产 CLI 无此路径）。
  // 顺带证明注入链本身是通的：真实 CLI 拿不到 GENKIAI_TURN_KEY 的话，genkiai-cron 在生产上
  // 就会一直 403，而那种"接线漏了"读代码看不出来。
  if (prompt.includes("[mock:env]")) {
    const picked = Object.entries(process.env)
      .filter(([k]) => k.startsWith("GENKIAI_"))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    await say(`ENV>>>\n${picked}\n<<<ENV`);
  }

  // **测试专用**：在席位子进程**自己的 env** 里真跑一条命令（PATH / GENKIAI_* 都是服务端注入的
  // 那份），把退出码与输出回显进回复——证明的是「席位真能直接调 genkiai-suggest / genkiai-mail / genkiai-panel」这条接线，不是通用 shell 口：
  // 只认这三个 CLI 开头的命令，别的一律拒。生产 CLI 无此路径。
  // 取**最后一条**：席位房的提示词是整段转写（含之前几轮的用户消息），第一条永远是最早那轮的命令。
  const execm = [...prompt.matchAll(/\[mock:exec=([^\]]+)\]/g)].at(-1) ?? null;
  if (execm) {
    const cmd = execm[1].trim();
    let rc = -1;
    let out = "";
    let err = "";
    if (!/^genkiai-(suggest|mail|panel)(\s|$)/.test(cmd)) err = "mock:exec only runs genkiai-suggest / genkiai-mail / genkiai-panel";
    else {
      await new Promise((done) => {
        const child = spawn("/bin/sh", ["-c", cmd], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => {
          rc = code ?? -1;
          done();
        });
        child.on("error", (e) => {
          err += String(e);
          done();
        });
      });
    }
    await say(`EXEC>>>\n${JSON.stringify({ rc, out: out.trim(), err: err.trim() })}\n<<<EXEC`);
  }

  // **测试专用**（2026-08-30 Meng 报「staff 发消息 AI 不回」根因回放）：复刻 CLI 2.1.245
  // 在 --resume 一个「被杀时还有孤儿后台任务」的会话时的自举噪音——用户轮**已在飞**的
  // 当口，先吐 model:"<synthetic>" 的 "No response requested." assistant 帧 + 一个无真实
  // 模型的空 result 帧（生产事故里正是这一发把用户轮空收掉、真答案沦为轮外被丢），
  // 随后才正常作答。守卫（cli-session 合成 bootstrap result 忽略）该让真答案照常终轮。
  if (prompt.includes("[mock:synthetic-boot]")) {
    emit({
      type: "assistant",
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "No response requested." }],
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
      session_id: sessionId,
    });
    emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "", session_id: sessionId, usage: {}, modelUsage: { "<synthetic>": {} } });
    await sleep(120);
    await say("REAL_ANSWER_AFTER_BOOT");
    emit({ type: "result", result: full, session_id: sessionId, ...usageResultExtra() });
    return;
  }

  // **测试专用**（2026-09-21 pioneer/poly-weather「真聊天轮被空收 → ask / sudo 全线 409 no_live_turn」根因回放）：
  // CLI ≥2.1.274 的同一类自举噪音换了形态 —— 没有 `<synthetic>` 帧，孤儿后台任务走
  // `system task_notification`(stopped，task id 不是本进程起的) ＋ 一个 `num_turns:0` 的空 result
  // （本机 2.1.274 逐帧实测；两个孤儿也只有这一发 result），随后才是真答案。
  // 形态三（T359，CLI 2.1.325 本机逐帧实测）：同样是孤儿通知 ＋ 零轮空 result，但 `modelUsage` 是**整个会话的累计用量**
  // （带真实模型名、costUSD 不为 0）；这一发自己的用量是 0：`duration_api_ms: 0`、`usage` 各项 token 都是 0。
  // 真答案里带两次连续的 Bash：守卫漏判时它们被记成轮外（各落一条 kind:"tool"、不进回复的 parts），守卫认出时收成回复里的一组。
  if (prompt.includes("[mock:orphan-boot3]")) {
    emit({ type: "system", subtype: "task_notification", task_id: "borphan03", tool_use_id: "toolu_orphan03", status: "stopped", output_file: "", summary: "Background shell command didn't finish before the previous session ended", session_id: sessionId });
    emit({
      type: "result", subtype: "success", is_error: false, num_turns: 0, duration_ms: 22, duration_api_ms: 0, result: "", stop_reason: null, session_id: sessionId, total_cost_usd: 0.4213,
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, output_tokens_details: { thinking_tokens: 0 }, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, service_tier: "standard", iterations: [] },
      modelUsage: { "claude-fable-5-2": { inputTokens: 8296, outputTokens: 448, cacheReadInputTokens: 27959, cacheCreationInputTokens: 62658, webSearchRequests: 0, costUSD: 0.4213, contextWindow: 1000000, maxOutputTokens: 128000 } },
    });
    await sleep(120);
    emitTool("Bash", { command: "ls", description: "List the project files" }, "toolu_orphan3_ls");
    await sleep(60);
    emitTool("Bash", { command: "git status --short", description: "Show the working tree state" }, "toolu_orphan3_status");
    await sleep(60);
    await say("REAL_ANSWER_AFTER_ORPHAN_BOOT3");
    emit({ type: "result", result: full, session_id: sessionId, ...usageResultExtra() });
    return;
  }

  // **测试专用**（形态三的两条负边界）：孤儿通知 ＋ 零轮空 result，但这一发**自己**报了模型调用 ⇒ 不是自举噪音，守卫不许扣、必须立即空收。
  // 两种信号各一格（只带一种），任一条检查被删掉，对应那一格就红：`-api` 只有 `duration_api_ms`，`-tokens` 只有 `usage` 的 token。
  if (prompt.includes("[mock:orphan-boot-billed-api]") || prompt.includes("[mock:orphan-boot-billed-tokens]")) {
    const apiOnly = prompt.includes("[mock:orphan-boot-billed-api]");
    emit({ type: "system", subtype: "task_notification", task_id: "borphan04", tool_use_id: "toolu_orphan04", status: "stopped", output_file: "", summary: "Background shell command didn't finish before the previous session ended", session_id: sessionId });
    emit({
      type: "result", subtype: "success", is_error: false, num_turns: 0, duration_ms: 900, duration_api_ms: apiOnly ? 812 : 0, result: "", session_id: sessionId,
      usage: apiOnly
        ? { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
        : { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3 },
      modelUsage: { "claude-fable-5-2": { inputTokens: 120, outputTokens: 3, costUSD: 0.0021 } },
    });
    return;
  }

  if (prompt.includes("[mock:orphan-boot]")) {
    emit({ type: "system", subtype: "task_notification", task_id: "borphan01", tool_use_id: "toolu_orphan01", status: "stopped", output_file: "", summary: "Background shell command didn't finish before the previous session ended", session_id: sessionId });
    emit({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", session_id: sessionId, usage: {}, modelUsage: {} });
    await sleep(120);
    await say("REAL_ANSWER_AFTER_ORPHAN_BOOT");
    emit({ type: "result", result: full, session_id: sessionId, ...usageResultExtra() });
    return;
  }

  // **测试专用**（上一格的负边界）：见过孤儿通知，但随后的空 result 是**真跑过一轮**的（`num_turns:1`，
  // 出厂降级空轮同形）⇒ 守卫不许扣，必须立即空收 —— 孤儿通知只是证据的一半，零轮才是另一半。
  if (prompt.includes("[mock:orphan-emptyresult]")) {
    emit({ type: "system", subtype: "task_notification", task_id: "borphan02", tool_use_id: "toolu_orphan02", status: "stopped", output_file: "", summary: "Background shell command didn't finish before the previous session ended", session_id: sessionId });
    emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "", session_id: sessionId, usage: {}, modelUsage: {} });
    return;
  }

  // **测试专用**（synthetic-boot 守卫 audit#2 finding① 负边界）：出厂降级形态的**合法**
  // 空成功轮——零帧直接 `result:"" + usage:{} + modelUsage:{}`（与上面 stale-resume 的
  // 空 usage 对象同形）。stream 里从没出现过 bootstrap 帧 ⇒ 守卫不许扣，必须立即空收。
  if (prompt.includes("[mock:emptyresult]")) {
    emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "", session_id: sessionId, usage: {}, modelUsage: {} });
    return;
  }

  if (prompt.includes("[Auto-Run Grouping]")) {
    // T75：分组提示会包含整批 item 的原文，也就可能携带任意旧 mock 触发词。
    // 因此必须在所有按 prompt 字面量分派的剧本之前截获，不能让某个成员的
    // [mock:echo]/[mock:drive]/[mock:error] 抢走这一轮。
    const itemIds = [...prompt.matchAll(/^\d+\. itemId=(.+)$/gm)].map((match) => match[1].trim());
    const groups = itemIds.map((itemId) => ({
      itemIds: [itemId],
      basis: "singleton",
      connection: "Mock has no verified common linkage; preserve the existing per-item E2E scenario.",
      reasons: { [itemId]: "Mock fixture intentionally preserves this item's independent gate script." },
      evidence: [],
    }));
    if (prompt.includes("[mock:echo]")) await say("ECHO>>>\n```\n" + prompt + "\n```");
    // T104 · 分组轮驻留缝：普通 [mock:hold] 被本分支刻意抢占（T75），要造「run 已 start、
    // 首个 item 未开」的 idle 窗口只能用这个**显式**新指令——冒烟拿它在分组轮里接真 SIGINT。
    const ghold = prompt.match(/\[mock:grouphold=(\d+)\]/);
    if (ghold) {
      await say(`分组驻留 ${ghold[1]}s……`);
      await sleep(Number(ghold[1]) * 1000);
    }
    await say(`\nAUTORUN_GROUPS: ${JSON.stringify({ groups })}`);
    if (/AUTORUN/.test(prompt)) await say("\n\n（mock 按编排指令收尾）\n\nAUTORUN_DONE");
    emit({ type: "result", result: full, session_id: sessionId, ...usageResultExtra() });
    return;
  }

  if (prompt.includes("[mock:usage-limit-error]")) {
    await emitAndExit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      session_id: sessionId,
      errors: ["5-hour usage limit reached for lifecycle smoke"],
    }, 1, "usage limit reached\n");
  }

  if (prompt.includes("[mock:monthly-spend-limit-error]")) {
    await emitAndExit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      session_id: sessionId,
      errors: ["monthly spend limit reached"],
    }, 1, "monthly spend limit reached\n");
  }

  // T171 · 真 CLI 在引擎路上的 API 错误形状是 `API Error: <code> <text>`（生产实例：
  // "CLI turn errored (success): API Error: 529 Overloaded…"）。上面那两个 fixture 的文案
  // 不带 `API Error:` 前缀，测不到状态码解析这一格。
  const apiErr = prompt.match(/\[mock:api-error=(\d{3})\]/);
  if (apiErr) {
    const code = apiErr[1];
    const msg = code === "429"
      ? `API Error: ${code} Rate limit exceeded for this organization`
      : code.startsWith("4")
        // T261 grade#1 A2 · 已知 4xx（非 429/401/403）形态：真 CLI 回显的是 API 的 JSON 错误体
        ? `API Error: ${code} {"type":"error","error":{"type":"not_found_error","message":"model: mock-model"}}`
        : `API Error: ${code} Overloaded. This is a server-side issue, usually temporary — try again in a moment.`;
    await emitAndExit({
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      session_id: sessionId,
      errors: [msg],
    }, 1, `${msg}\n`);
  }

  if (prompt.includes("[mock:rate-limit-error]")) {
    await emitAndExit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      session_id: sessionId,
      errors: ["429 rate limit exceeded for request burst"],
    }, 1, "rate limit exceeded\n");
  }

  // T150 grade#1 R1 · 那次事故里的 `code:143` 就是 128+15：子进程自己把 SIGTERM 翻译成退出码，
  // Node 报 `signal:null`。只跑 SIGKILL 那条路的话，128+n 解码去掉了照样全绿。
  const toStderr = prompt.match(/\[mock:stderr=([^\]]*)\]/);
  if (toStderr) process.stderr.write(`${toStderr[1]}\n`);
  // T171 review#1 · 每轮都失败（env 开关，垫片按 modeFile 决定是否下发）。放在 toStderr **之后**，
  // 这样 `[mock:stderr=killedBy=idle]` 能先落进 stderr 尾 —— 引擎据此走 idle 复活分支，
  // 而复活轮（提示里没有任何 marker）同样失败 ⇒ 真跑得到 `mention turn retry failed` 那一行。
  if (process.env.MOCK_FAIL_ALL_TURNS === "1") {
    await emitAndExit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      session_id: sessionId,
      errors: ["monthly spend limit reached"],
    }, 1, "monthly spend limit reached\n");
  }

  const exitAs = prompt.match(/\[mock:exit=(\d+)\]/);
  if (exitAs) {
    await say("模拟一次被编码成退出码的信号……");
    process.exit(Number(exitAs[1]));
  }
  if (prompt.includes("[mock:error]")) {
    await say("模拟一个崩溃……");
    process.exit(1);
  }

  // [mock:fail429] → 复刻真实撞限形态（T112）：result 帧 subtype:success 却带
  // api_error_status:429 + spend-limit 文案，随后 exit 1（真 CLI 就是这么退的）。
  if (prompt.includes("[mock:fail429]")) {
    await emitAndExit(
      // W6 review#3 #1 · 真 CLI 的错误 result 帧同样带 usage（这轮的输入已经花了）：台账要把失败轮也记上（cli-credentials E9）
      { type: "result", subtype: "success", api_error_status: 429, result: "You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message", session_id: sessionId, usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 80, output_tokens: 5 }, modelUsage: {} },
      1,
    );
  }

  // [mock:fail529] → T261 上游过载形态（见 emitFail529；chat 席请用 flag `mock-die-once-<pid>`=`fail529`）
  if (prompt.includes("[mock:fail529]")) {
    await emitFail529(sessionId);
  }

  // [mock:subagent] → 主轮起一个 Agent 子代理：子代理的增量 / 整帧 / 工具帧都带 parent_tool_use_id
  // （真 CLI --verbose 形态）；主轮收尾只说自己的话。宿主必须把子代理正文挡在主回复外（2026-09-23）。
  if (prompt.includes("[mock:subagent]")) {
    const parent = "toolu_mock_agent";
    const sub = (content, extra = {}) => emit({ type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content, ...extra }, session_id: sessionId });
    await say("MAIN-BEFORE 起子代理。");
    emitTool("Agent", { description: "Review lens (mock)", prompt: "review" }, parent);
    emit({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT-NARRATION I'll start by reading the diff." } }, session_id: sessionId });
    sub([{ type: "text", text: "SUBAGENT-NARRATION I'll start by reading the diff." }], {
      id: "mock-sub-1",
      model: "mock-subagent-model",
      usage: { input_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3 },
    });
    sub([{ type: "tool_use", id: "toolu_mock_sub_bash", name: "Bash", input: { command: "git diff --stat", description: "Show diff stats" } }]);
    emit({ type: "user", parent_tool_use_id: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_mock_sub_bash", content: "1 file changed" }] }, session_id: sessionId });
    sub([{ type: "text", text: "SUBAGENT-REPORT No major issues found." }]);
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: parent, content: "SUBAGENT-REPORT No major issues found." }] }, session_id: sessionId });
    // 主模型自己的整帧（不带 parent_tool_use_id）带 model/usage、正文为空：主会话 ctx 表只该报它（U8d 的肯定面）
    emit({ type: "assistant", message: { role: "assistant", id: "mock-main-1", model: "mock-main-model", usage: { input_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 }, content: [{ type: "text", text: "" }] }, session_id: sessionId });
    await say("MAIN-AFTER 收尾。");
    emit({ type: "result", result: "MAIN-AFTER 收尾。", session_id: sessionId });
    return;
  }

  if (prompt.includes("[mock:echo]")) {
    await say("ECHO>>>\n```\n" + prompt + "\n```");
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  // T293 · [mock:attachsplit=a.md] —— 交付块刚开头时插话并入（切段恰在开头的 ``` 之后）：块前正文 + ``` → 等轮内并入的
  // user 帧（上限 10s）→ 块的其余部分 + 块后正文。闸要把整块交付到切段前那条消息上，块后正文进新段且可见，不报 malformed。
  // 排在 attachask 之前、取最后一个指令：席位轮的 prompt 是累积转写，同一席位上一轮的 attachask 指令还在里面。
  const attachSplit = [...prompt.matchAll(/\[mock:attachsplit=([^\]]+)\]/g)].at(-1) ?? null;
  if (attachSplit) {
    const block = "```genkiai-attach\n" + JSON.stringify({ paths: [attachSplit[1].trim()] }) + "\n```";
    const half = 3;
    await say("ATTACHSPLIT-A 交付如下。\n\n" + block.slice(0, half));
    for (let i = 0; i < 100 && midTurnTexts.length === 0; i++) await sleep(100);
    midTurnTexts.splice(0);
    await say(block.slice(half) + "\n\nATTACHSPLIT-B 块之后接着说。");
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  // T293 · [mock:attachask=a.md] —— 段尾交付块之后出卡（news-local review 轮的形状）：一段正文以 genkiai-attach 块收尾 →
  // ask_user → 作答后接着说。按段算的闸要把附件交付到出卡前那条消息上，作答后的正文照常可见，不报 malformed。
  const attachAsk = prompt.match(/\[mock:attachask=([^\]]+)\]/);
  if (attachAsk) {
    const paths = attachAsk[1].split(",").map((p) => p.trim()).filter(Boolean);
    await say("ATTACHASK-A 记录已更新，交付如下。\n\n```genkiai-attach\n" + JSON.stringify({ paths }) + "\n```");
    const answer = await askUser("Mock 提问：下一步？", ["继续", "停止"]);
    await say(`ATTACHASK-B 收到「${answer}」，作答之后接着说。`);
    emit({ type: "result", result: `ATTACHASK-B 收到「${answer}」，作答之后接着说。`, session_id: sessionId });
    return;
  }

  // T230 · [mock:attach=a.md,b/c.png] —— 回复末尾带 genkiai-attach 块（席位/引擎席出站文件通道的夹具入口；
  // 路径相对该席位的根：staff 席 = staffDir，引擎席 = 项目根）。块前故意放一段正文，测流式门不漏块。
  // 席位轮的 prompt 是累积转写：取**最后一个**指令，否则第二轮还在交付第一条消息要的文件
  const attachDirective = [...prompt.matchAll(/\[mock:attach=([^\]]+)\]/g)].at(-1) ?? null;
  if (attachDirective) {
    const paths = attachDirective[1].split(",").map((p) => p.trim()).filter(Boolean);
    await say("交付如下，见附件。\n\n```genkiai-attach\n" + JSON.stringify({ paths }) + "\n```");
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  if (prompt.includes("[mock:push]") || prompt.includes("[mock:pushdrive]")) {
    // 轮外收尾场景：真实链路 = 轮内起后台任务 → 前台回合先收尾（此刻无标记）→ 任务
    // 完成后 CLI 自发 out-of-turn 总结（无 turn 的 assistant 事件 + result 终结）。
    await say("前台回合收尾（后台任务还在跑）。");
    emit({ type: "result", result: full, session_id: sessionId });
    await sleep(800);
    // 轮外工具活动：测 activity 亮灯 → 收尾复位 + chip 轮外记账（无前台 turnId）
    emitTool("Bash", { command: "echo bg-done", description: "check bg result" });
    // [mock:pushhold=N] —— 把**轮外窗口**撑开 N 秒（缺省仍是 200ms，既有用法逐字不变）。
    // 关停清单要验的那个状态（前台轮已收尾、只剩轮外 self-turn 在飞）默认只存在 ~200ms，
    // 拿固定 sleep 去够它就是在赌时序；撑开它才能真发信号去看那一行怎么写。
    const pushHoldMs = Number(prompt.match(/\[mock:pushhold=(\d+)\]/)?.[1] ?? 0) * 1000;
    await sleep(pushHoldMs || 200);
    const tail = prompt.includes("[mock:pushdrive]") ? "\n\nPLAN_CONTINUE" : "";
    emitText(`后台任务完成，真正收尾。${tail}`);
    emit({ type: "result", result: "", session_id: sessionId });
    return;
  }

  if (prompt.includes("[mock:seqtool]")) {
    // 负向对照（rubric R2 点名要的形状）：**工具打头、工具收尾**，正文夹在中间。
    // 「正文一坨 + 工具一坨」那种拍平表示在这个形状上会原形毕露；
    // 只测 text→tool→text→tool→text 的话，"没有正文就跳过工具" 这类改动也照样绿。
    emitTool("Grep", { pattern: "TODO" });
    await sleep(150);
    await say("SEQ-B1 中间只有这一段。");
    emitTool("Write", { file_path: "out.md" });
    await sleep(150);
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  const requestedAttachment = prompt.match(/\[mock:attach=([^\]]+)\]/)?.[1]?.trim();
  if (prompt.includes("[mock:filedeliver]") || requestedAttachment) {
    // **纯附件交付**：正文一个字都没有，只有终端 genkiai-attach 块。
    // 这是产品**有意允许**的「正文为空」形态 —— 交付卡本身就是默认可见的产出。
    // 没有这个场景的话，B18 的守卫会把「零空正文行」当成全局不变量，
    // 而它与这条合法路径直接冲突（review #1 抓到的就是这个）。
    if (!requestedAttachment) writeFileSync(`${process.cwd()}/mock-deliverable.md`, "# delivered by mock\n");
    emitText(`\`\`\`genkiai-attach\n${JSON.stringify({ paths: [requestedAttachment || "mock-deliverable.md"] })}\n\`\`\``);
    emit({ type: "result", result: "", session_id: sessionId });
    return;
  }

  // T316 ③ · [mock:tools=<ms>]：一次 Bash 工具调用 —— tool_use → 等 ms → 同 id 的 tool_result → 一句正文（cron 席按配对计 toolMs / slowestTool）
  const toolsMs = /\[mock:tools=(\d+)\]/.exec(prompt);
  if (toolsMs) {
    emitTool("Bash", { command: `sleep ${Number(toolsMs[1]) / 1000}` }, "mock-tools-1");
    await sleep(Number(toolsMs[1]));
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-tools-1", content: "done" }] } });
    await say("TOOLS done.");
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  // T318 C · [mock:tooltimeout=<ms>]：一次 Bash（多行命令）撞超时 —— 回执照真 CLI 的形状（is_error:false，首行 `Command did not complete within its 600s
  // timeout and was moved to the background …`）；一次 Bash 报错、正文碰巧提到 timed out（不是超时）；再一次 Agent（description 是它的名字）正常回执。
  // cron 席的 slowestTool 要带 timedOut / input，breakdown 的 toolTimeouts 只算第一次
  const toolTimeout = /\[mock:tooltimeout=(\d+)\]/.exec(prompt);
  if (toolTimeout) {
    emitTool("Bash", { command: "pnpm smoke:fake-long --token=t318LEAKvalue\necho second line" }, "mock-tt-1");
    await sleep(Number(toolTimeout[1]));
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-tt-1", is_error: false, content: "Command did not complete within its 600s timeout and was moved to the background (ID: bmock318). Output is being written to: /tmp/bmock318.output." }] } });
    emitTool("Bash", { command: "node scripts/assert-timeout.mjs" }, "mock-tt-3");
    await sleep(20);
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-tt-3", is_error: true, content: "AssertionError: expected command to have timed out\n    at check" }] } });
    emitTool("Agent", { description: "t318 sub-agent", prompt: "a long prompt that must not appear" }, "mock-tt-2");
    await sleep(50);
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-tt-2", content: [{ type: "text", text: "agent done" }] }] } });
    await say("TOOLTIMEOUT done.");
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  if (prompt.includes("[mock:toolonly]")) {
    // **一轮从头到尾只有工具、一个字正文都没有**（B18 的边界）。这条路以前会落一条
    // `text:""` 的空壳消息；现在 `publishReply()` 的准入要求有正文或有 files，
    // 于是它应当在时间线上什么都不留。没有这个场景的话，「不发空的」只被验到
    // 「正文迟到」那一半，「正文永远不来」那一半照样能溜过去。
    emitTool("Grep", { pattern: "TODO" });
    await sleep(150);
    emitTool("Read", { file_path: "STATUS.md" });
    await sleep(150);
    emit({ type: "result", result: "", session_id: sessionId });
    return;
  }

  if (prompt.includes("[mock:seq]")) {
    // B16 的交替序列：三段正文**互不相同**、两个工具名不同 —— 冒烟要逐项断言真实顺序
    // （只断言"有个 tool 排在某个 text 之后"分不出交替与"正文一坨+工具一坨"）。
    await say("SEQ-A1 先说第一段。");
    emitTool("Read", { file_path: "STATUS.md" });
    await sleep(200);
    await say("SEQ-A2 看完之后说第二段。");
    emitTool("Bash", { command: "git log --oneline -3", description: "看最近提交" });
    await sleep(200);
    await say("SEQ-A3 最后收个尾。");
    emit({ type: "result", result: full, session_id: sessionId });
    return;
  }

  // T263 · [mock:toolstall-scratch=<abs scratchpad dir>]：同 toolstall，但照 seat 的真实 Bash 惯例 —— 先 `S=<scratchpad>;` 再跑命令
  //（x13be-2 那条），子进程命令行也以 scratchpad 路径开头（`/bin/sh <dir>/stall.sh …`）。死者行的 lastTool / childPids
  // 要看得见命令本体，而不是被 ~120 字的路径前缀吃光。
  const scratchStall = /\[mock:toolstall-scratch=([^\]]+)\]/.exec(prompt);
  if (scratchStall) {
    const dir = scratchStall[1];
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stall.sh"), "sleep 30\n");
    const kid = spawn("/bin/sh", [join(dir, "stall.sh"), "toolstall-scratch-kid"], { stdio: "ignore" });
    const dataDir = process.env["STUDIO_DATA_DIR"];
    if (dataDir) writeFileSync(join(dataDir, "mock-toolstall-pid"), String(kid.pid ?? ""));
    const body = "cd client/server && node --import $S/register-hook.mjs scripts/host-resilience-smoke.mjs > $S/hr-after.log 2>&1; echo exit=$?";
    emitTool("Bash", { command: `S=${dir}; ${body}`, description: "run smoke" }, "toolu_toolstall_scratch");
    await say("在跑一条长命令……");
    await sleep(600_000);
    return;
  }

  // T233 · [mock:toolstall]：先调一次 Bash 工具（真起一个 sleep 子进程，pid 落 STUDIO_DATA_DIR/mock-toolstall-pid），说一段话，
  // 然后彻底不再进展也不 result —— 停滞看门狗判死时那行 WARN 要答得出「最后工具是 Bash sleep、子进程还活着、期间零字节」。
  if (prompt.includes("[mock:toolstall]")) {
    const kid = spawn("sleep", ["30"], { stdio: "ignore" });
    const dir = process.env["STUDIO_DATA_DIR"];
    if (dir) writeFileSync(join(dir, "mock-toolstall-pid"), String(kid.pid ?? ""));
    emitTool("Bash", { command: "sleep 30 # toolstall", description: "hang" }, "toolu_toolstall");
    await say("在跑一条长命令……");
    await sleep(600_000);
    return;
  }

  // 2026-09-17 共享域冒烟 · [mock:holdwhile=<abs path>]：文件在就驻留（100ms 一看，上限 120s），文件没了立刻收尾。
  // 与 [mock:hold=N] 的差别是**对转写回放免疫**：席位房每轮把最近 30 条消息整段转写进 prompt，一条 [mock:hold=N]
  // 会让之后每一轮都驻留 N 秒（下一条消息被「轮内并入」吸走、席位 spawn 计数全乱）；按文件驻留则回放时文件早已删掉
  // ⇒ 零等待。取**最后一条**（同 [mock:exec]：最新那条消息在转写末尾）。独立 if，不进下面的 else-if 链——既有剧本一字不动。
  const holdWhile = [...prompt.matchAll(/\[mock:holdwhile=([^\]]+)\]/g)].at(-1) ?? null;
  if (holdWhile) {
    const holdFile = holdWhile[1].trim();
    await say(`驻留到 ${holdFile} 消失……`);
    const holdUntil = Date.now() + 120_000;
    while (existsSync(holdFile) && Date.now() < holdUntil) await sleep(100);
    await say("驻留结束。");
  }

  // task-stop-all 冒烟 R7 · 环境变量 MOCK_HOLDWHILE_FILE：与 [mock:holdwhile=…] 同一套「文件在就驻留」，但不走 prompt ——
  // 给 prompt 由服务端固定生成、冒烟插不进指令的那种轮（/compact）用；变量没设或文件不在 ⇒ 零等待，其它冒烟不受影响。
  const envHoldFile = process.env["MOCK_HOLDWHILE_FILE"];
  if (envHoldFile && !holdWhile && existsSync(envHoldFile)) {
    await say(`驻留到 ${envHoldFile} 消失（env）……`);
    const envHoldUntil = Date.now() + 120_000;
    while (existsSync(envHoldFile) && Date.now() < envHoldUntil) await sleep(100);
    await say("驻留结束。");
  }

  // T267 看门狗到点卡冒烟 · [mock:stallwhile=<abs path>]：文件在就**只发心跳**（顶层 tool_progress，400ms 一条）——raw 字节
  // 不断（静默看门狗不到点）、零实质进展（停滞看门狗到点）；文件没了停心跳、照常收尾，上限 120s。与 [mock:heartbeat-stall]
  // 的差别是**放得开**：那一条永不收尾，测不了「等裁决期间 CLI 自己恢复」。按文件、取最后一条的理由同 [mock:holdwhile]。
  const stallWhile = [...prompt.matchAll(/\[mock:stallwhile=([^\]]+)\]/g)].at(-1) ?? null;
  if (stallWhile) {
    const stallFile = stallWhile[1].trim();
    await say(`只发心跳直到 ${stallFile} 消失……`);
    // T329 · [mock:stalltool]：卡在一条真 Bash 上（tool_use 帧 + 真子进程），到点 / 恢复两行的 lastTool / deepestChild 才有得读
    const stallTool = /\[mock:stalltool\]/.test(prompt);
    const stuckChild = stallTool ? spawn("sleep", ["120"], { stdio: "ignore" }) : null;
    if (stallTool) emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "mock-stall-bash", name: "Bash", input: { command: "sleep 120 # mock stuck step" } }] }, session_id: sessionId });
    let beat = 0;
    const beats = setInterval(() => {
      beat += 1;
      emit({ type: "tool_progress", tool_use_id: `stallwhile-${beat}`, tool_name: "SomeSlowTool", elapsed_time_seconds: beat, heartbeat: true, session_id: sessionId });
    }, 400);
    beats.unref?.();
    const stallUntil = Date.now() + 120_000;
    while (existsSync(stallFile) && Date.now() < stallUntil) await sleep(100);
    clearInterval(beats);
    if (stuckChild) {
      stuckChild.kill("SIGKILL");
      emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-stall-bash", content: "done" }] }, session_id: sessionId });
    }
    await say("心跳等待结束。");
  }

  const hold = prompt.match(/\[mock:hold=(\d+)\]/);
  if (hold) {
    // 驻留 N 秒再收尾：给冒烟一个"turn 进行中"的窗口（gate/ask 长轮询只在活 turn 内合法）
    await say(`驻留 ${hold[1]}s……`);
    // [mock:noise=N]（1-3 seat-reattach 冒烟）：先往 stdout 灌 N MiB 非 JSON 噪音行（一行正好 64 KiB，解析器当杂音丢掉、不进回复），
    // 把这一轮的落账撑过 16 MiB 的上限 —— 验「超上限的轮接回时按重启中断收尾」
    const noise = prompt.match(/\[mock:noise=(\d+)\]/);
    if (noise) {
      const line = `${"~".repeat(64 * 1024 - 1)}\n`;
      for (let i = 0; i < Number(noise[1]) * 16; i++) if (!process.stdout.write(line)) await new Promise((r) => process.stdout.once("drain", r));
    }
    await sleep(Number(hold[1]) * 1000);
    await say("驻留结束。");
  } else if (/\[mock:gate=[A-Za-z]+\]/.test(prompt)) {
    // T240 · 门禁卡回路：服务端 registerGate → 人在 Studio 点 Approve / 其它 → 这里拿到回球
    const gate = prompt.match(/\[mock:gate=([A-Za-z]+)\]/)[1];
    await say(`请求门禁 ${gate}。`);
    const answer = await requestGate(gate, `Mock 门禁 ${gate}：请批准。`);
    await say(`门禁回复：「${answer}」。`);
  } else if (prompt.includes("[mock:ask]")) {
    await say("我需要你确认一下方向。");
    const answer = await askUser("Mock 提问：选哪个方案？", ["方案 A", "方案 B", "取消"]);
    await say(`收到，你选了「${answer}」。按这个继续。`);
    // [mock:askhold=N]（1-3 seat-reattach 冒烟）：答完再驻留 N 秒才收尾 —— 造「回复已切段、轮还在跑」的窗口
    const askHold = prompt.match(/\[mock:askhold=(\d+)\]/);
    if (askHold) {
      await sleep(Number(askHold[1]) * 1000);
      await say("驻留结束。");
    }
    if (prompt.includes("[mock:askbg]")) {
      emit({ type: "system", subtype: "task_started", task_id: "mock-askbg", description: "still running past the turn (mock)", task_type: "local_bash" });
      await say("后台任务还在跑，本轮先收尾。");
    }
  } else if (prompt.includes("[mock:ask-orphan]")) {
    // T98 · expired 终态真造：把 /internal/ask 长轮询交给一个**脱离进程树**的孙进程去握
    // （detached + unref），父 CLI 随后正常收尾 —— 正是孤儿回收器注释里那句「孤儿 MCP
    // 子进程一直握着 socket、close 永远不来」的实况形状：socket 活着 ⇒ withdrawn 不来，
    // liveConsumer 已死 ⇒ 30s 孤儿回收器打出 expired 终态行。
    await say("发起一张注定成为孤儿的卡……");
    const orphanCode = [
      `const http = require("node:http");`,
      // `node -e` 孙进程 import 不了 sibling 模块，两形态解析内联（与 internal-url.mjs 同逻辑）
      `const b = process.env.GENKIAI_INTERNAL_ASK_URL;`,
      `const t = b.startsWith("unix:") ? { socketPath: b.slice(5), path: "/internal/ask" } : (() => { const u = new URL("/internal/ask", b); return { hostname: u.hostname, port: u.port, path: u.pathname }; })();`,
      `const body = JSON.stringify({ sessionKey: process.env.GENKIAI_SESSION_KEY, turnKey: process.env.GENKIAI_TURN_KEY ?? null, question: "Orphan 提问：这张卡等不到收线。", options: ["好"] });`,
      `const req = http.request({ ...t, method: "POST", headers: { "content-type": "application/json", ...(process.env.GENKIAI_SEAT_TOKEN ? { "x-genkiai-seat-token": process.env.GENKIAI_SEAT_TOKEN } : {}) } }, (res) => { res.resume(); res.on("end", () => process.exit(0)); });`,
      `req.setTimeout(0);`,
      `req.on("error", () => process.exit(0));`,
      `req.end(body);`,
      `setTimeout(() => process.exit(0), 120000);`, // 兜底：两分钟后自杀，绝不留常驻进程
    ].join("\n");
    spawn(process.execPath, ["-e", orphanCode], { detached: true, stdio: "ignore", env: process.env }).unref();
    await sleep(1500); // 等孙进程把卡挂上（pending 行已落）再让本轮正常收尾
    await say("本轮正常收尾，卡留给孤儿回收器。");
  } else if (prompt.includes("[mock:ask-hostleg]")) {
    // B41 grade#1 R1 补格：**只有宿主腿**的人等——不发可识别的 tool_use 帧（传输腿失明），
    // 长轮询挂 hub ⇒ 只有 http.ts→engineAskOpened→setExternalAskWaiting 这条腿在保命。
    // 把宿主腿改成 no-op 的"顺手重构"在这一格当场红。
    await say("我需要你确认一下方向（宿主腿局）。");
    const hb2 = setInterval(() => emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed" }, session_id: sessionId }), 500);
    hb2.unref?.();
    const answer = await askUser("HostLeg 提问：继续吗？", ["继续", "取消"], { skipToolFrame: true });
    clearInterval(hb2);
    await say(`收到，你选了「${answer}」。按这个继续。`);
  } else if (prompt.includes("[mock:heartbeat-stall]")) {
    // B41 grade#1 R2 补格：**人等窗口之外**的纯 heartbeat 流——顶层 tool_progress 帧每 400ms
    // 一条、永不 result。它们不是实质进展（processLine 无分支即 fail-closed），停滞看门狗
    // 必须在阈值处判死。"把顶层 tool_progress 当进展"的未来实现在这一格当场红（永不判死）。
    await say("开始一段只有心跳的长等待……");
    let hb3 = 0;
    const beats = setInterval(() => {
      hb3 += 1;
      emit({ type: "tool_progress", tool_use_id: `hb-only-${hb3}`, tool_name: "SomeSlowTool", elapsed_time_seconds: hb3, heartbeat: true, session_id: sessionId });
    }, 400);
    beats.unref?.();
    await sleep(600_000);
  } else if (prompt.includes("[mock:ask-stall]") || prompt.includes("[mock:ask-then-silent]")) {
    // B41 · 事故形状回放（rubric 事实基线 4）：ask 的 tool_use 帧之后**毫秒级尾随**
    // message_stop 等 stream_event 帧（partial 模式实况，活体 probe 捕获），随后每 400ms
    // 一条 tool_progress heartbeat；中途再插一条 rate_limit_event 与一条**无关工具的
    // tool_result**（外来帧不收线半格）。旧代码：第一条尾随帧就把人等豁免清掉并重新武装
    // 停滞定时器 ⇒ 压缩阈值处判死（修复前验红正是这一格）。
    await say("我需要你确认一下方向。");
    const askToolId = "mock-ask-stall-1";
    emitTool("mcp__genkiai-ask-user__ask_user", { question: "Stall 提问：继续吗？", options: ["继续", "取消"] }, askToolId);
    emit({ type: "stream_event", event: { type: "message_stop" }, session_id: sessionId });
    let hb = 0;
    const heartbeats = setInterval(() => {
      hb += 1;
      emit({ type: "tool_progress", tool_use_id: `${askToolId}-heartbeat-${hb}`, tool_name: "mcp__genkiai-ask-user__ask_user", parent_tool_use_id: askToolId, elapsed_time_seconds: hb, heartbeat: true, session_id: sessionId });
      if (hb === 2) emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed" }, session_id: sessionId });
      if (hb === 3) emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "mock-unrelated-tool-1", content: "unrelated tool finished" }] }, session_id: sessionId });
    }, 400);
    heartbeats.unref?.();
    const answer = await askUser("Stall 提问：继续吗？", ["继续", "取消"], { skipToolFrame: true });
    clearInterval(heartbeats);
    // 人答后：这只 ask 自己的 tool_result 收线（收线只认它 —— 修复后的对账点）
    emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: askToolId, content: String(answer) }] }, session_id: sessionId });
    if (prompt.includes("[mock:ask-then-silent]")) {
      // R2 格 1：答完之后**真静默**（零实质进展帧）——重新武装的停滞看门狗必须在阈值处判死
      await sleep(600_000);
    }
    await say(`收到，你选了「${answer}」。按这个继续。`);
  } else if (/\[mock:bgout=\d+\]/.test(prompt)) {
    // T250 · 夜巡形状回放：后台 Bash（回执带 `.output` 路径 + backgroundTaskId，与真 CLI 措辞逐字同形）→
    // TaskOutput 阻塞心跳死等 N 秒（调用 + 超时回执 + 非进展 system 心跳，零文本零普通工具）→ 任务终态帧 → 收尾。
    // 文件长不长由冒烟在外面写（MOCK_BGOUT_FILE）：长 ⇒ `bgOutputProgress` 席位续命；不长 ⇒ Smallville 形状照样判死。
    // 真起一条 sh→sleep 子进程：stalled 现场的「进程树最深一条命令」要有东西可答。
    const secs = Number(prompt.match(/\[mock:bgout=(\d+)\]/)[1]);
    const file = process.env["MOCK_BGOUT_FILE"] || join(process.env["STUDIO_DATA_DIR"] ?? "/tmp", "mock-bgout.output");
    // grade#1 R3 反例夹具：先起 13 个 helper（直接子进程，depth 1，排在 ps 表前面），**再**起真正卡住的嵌套命令
    // sh -c "sleep 601; :"（sh 不 exec 最后一条 ⇒ sleep 601 是 depth 2）。显示上限 12 条截不到它，最深一条必须仍是它。
    const helpers = Array.from({ length: 13 }, () => spawn("sleep", ["600"], { stdio: "ignore" }));
    const kid = spawn("/bin/sh", ["-c", "sleep 601; :"], { stdio: "ignore" });
    emitTool("Bash", { command: "node scripts/smoke-sweep.mjs 2>&1 | tee -a sweep.log", run_in_background: true, description: "nightly sweep (mock)" }, "toolu_bgout");
    await sleep(100);
    emit({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_bgout", content: `Command running in background with ID: mock-bgout. Output is being written to: ${file}. You will be notified when it completes. To check interim output, use Read on that file path.` }] },
      tool_use_result: { backgroundTaskId: "mock-bgout" },
      session_id: sessionId,
    });
    emit({ type: "system", subtype: "task_started", task_id: "mock-bgout", description: "nightly sweep (mock)", task_type: "local_bash" });
    await say("后台夜巡起了，等它收尾……");
    const until = Date.now() + secs * 1000;
    // 2026-09-21 · `[mock:bgout=N][mock:wait=poll]` ⇒ CC ≥2.1.277 的等待形状：前台 Bash 轮询那份 .output（自带任务帧 +
    // 超时转后台回执，帧形见上面 stall 剧本的注释）；不带 = TaskOutput 旧形状（< 2.1.277）。两种形状判据同一处、结论必须相同。
    const pollWait = prompt.includes("[mock:wait=poll]");
    for (let i = 1; Date.now() < until; i++) {
      const id = `bgout-wait-${i}`;
      if (pollWait) {
        emitTool("Bash", { command: `f="${file}"; until grep -q "__SWEEP_DONE" "$f"; do sleep 5; done; tail -n 20 "$f"`, timeout: 600000, description: "Wait for the nightly sweep" }, id);
        emit({ type: "system", subtype: "task_started", task_id: `bgout-poll-${i}`, tool_use_id: id, description: "Wait for the nightly sweep", is_backgrounded: false, task_type: "local_bash" });
      } else {
        emitTool("TaskOutput", { task_id: "mock-bgout", block: true, timeout: 600000 }, id);
      }
      await sleep(300);
      if (pollWait) emit({ type: "tool_progress", tool_use_id: id, tool_name: "Bash", elapsed_time_seconds: 30 });
      emit({ type: "system", subtype: "status", status: "waiting_for_tool" });
      emit({ type: "system", subtype: "rate_limit_event", info: { mock: true } });
      await sleep(300);
      if (pollWait) {
        emit({ type: "system", subtype: "task_updated", task_id: `bgout-poll-${i}`, patch: { is_backgrounded: true } });
        emit({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `Command did not complete within its 600s timeout and was moved to the background (ID: bgout-poll-${i}). Output is being written to: ${file}.poll-${i}. You will be notified when it completes. To check interim output, use Read on that file path.` }] },
          tool_use_result: { backgroundTaskId: `bgout-poll-${i}`, timedOutAfterMs: 600000 },
        });
      } else {
        emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "<retrieval_status>timeout</retrieval_status>" }] } });
      }
      await sleep(400);
    }
    for (const h of [...helpers, kid]) { try { h.kill("SIGKILL"); } catch { /* 已随整树被杀 */ } }
    emit({ type: "system", subtype: "task_notification", task_id: "mock-bgout", status: "completed" });
    await say("夜巡收尾了，读账本汇报。");
  } else if (prompt.includes("[mock:bgwait]")) {
    // B26 阴性对照：**安静但活着**的长后台等待 —— 窗口内零文本零普通工具，只有 bg
    // task_progress 帧（真实等价物：xcodebuild 等在产出的长任务）。停滞看门狗把 bg 帧
    // 当实质进展 —— 冒烟阈值(3s)×3 的墙钟后正常收尾，不许被误杀。
    emit({ type: "system", subtype: "task_started", task_id: "mock-bgwait", description: "long quiet build (mock)", task_type: "local_bash" });
    for (let i = 1; i <= 10; i++) {
      await sleep(1000);
      emit({ type: "system", subtype: "task_progress", task_id: "mock-bgwait", description: `still building ${i}s` });
    }
    emit({ type: "system", subtype: "task_notification", task_id: "mock-bgwait", status: "completed" });
    await say("后台等待结束，继续。");
  } else if (prompt.includes("[mock:busytools]")) {
    // 2026-09-21 · 等待形状分类的阴性对照：10s 窗口（> 3×冒烟阈值）里**零文本**，只有普通的前台 Bash / Read ——
    // 它们照旧是实质进展。特意放三条离「等待」最近的普通调用：① 已有后台任务在场时跑别的命令；② 循环里有 sleep
    // 但循环体在干活（不是纯轮询）；③ Read 一个不是后台任务落点的文件。把 Bash / Read 一刀切成等待的实现，这局会被误杀。
    const out = join(process.env["STUDIO_DATA_DIR"] ?? "/tmp", "mock-busy.output");
    emitTool("Bash", { command: "pnpm build --watch", run_in_background: true, description: "watch build (mock)" }, "busy-launch");
    emit({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "busy-launch", content: `Command running in background with ID: mock-busy. Output is being written to: ${out}. You will be notified when it completes. To check interim output, use Read on that file path.` }] },
      tool_use_result: { backgroundTaskId: "mock-busy" },
    });
    const calls = [
      ["Bash", { command: "pnpm --filter server test -- --run stall", timeout: 300000, description: "Run unit tests" }],
      ["Bash", { command: "for t in a b c; do node scripts/$t-smoke.mjs; sleep 1; done", description: "Run three smokes" }],
      ["Read", { file_path: join(process.cwd(), "src/index.ts") }],
    ];
    for (let i = 1; i <= 5; i++) {
      await sleep(2000);
      const [name, input] = calls[i % calls.length];
      const id = `busy-call-${i}`;
      emitTool(name, input, id);
      if (name === "Bash") emit({ type: "system", subtype: "task_started", task_id: `busy-task-${i}`, tool_use_id: id, description: input.description, is_backgrounded: false, task_type: "local_bash" });
      emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
    }
    emit({ type: "system", subtype: "task_notification", task_id: "mock-busy", tool_use_id: "busy-launch", status: "completed", output_file: out });
    await say("普通工具干完了，继续。");
  } else if (/\[mock:bglive=\d+\]/.test(prompt)) {
    // T288 · 轮末 N 个任务仍在跑：收尾行只列前 5 个，描述截到 80 字
    const n = Number(prompt.match(/\[mock:bglive=(\d+)\]/)[1]);
    for (let i = 1; i <= n; i++) {
      const description = i === 1 ? `long running watcher\n   ${"x".repeat(150)}` : `live task ${i} (mock)`;
      emit({ type: "system", subtype: "task_started", task_id: `mock-bglive-${i}`, description, task_type: "local_bash" });
    }
    await say(`${n} 个后台任务还在跑，本轮先收尾。`);
  } else if (prompt.includes("[mock:bgkilled]")) {
    // T288 · CLI 2.1.293 停任务（TaskStop）的两帧：task_updated 的 patch 写 killed，task_notification 写 stopped
    emit({ type: "system", subtype: "task_started", task_id: "mock-bgkilled", description: "watcher that gets stopped (mock)", task_type: "local_bash" });
    await sleep(100);
    emit({ type: "system", subtype: "task_updated", task_id: "mock-bgkilled", patch: { status: "killed", end_time: Date.now() } });
    emit({ type: "system", subtype: "task_notification", task_id: "mock-bgkilled", status: "stopped", summary: "Task stopped" });
    await say("后台任务已停，本轮收尾。");
  } else if (prompt.includes("[mock:bglive]")) {
    // T189 · **轮末仍在跑的后台任务**：只发 task_started、**不发** task_notification ——
    // 轮结束时 liveBgTasks 非空 ⇒ 走 settleChatStream 的 `seat_recycle` 分支（bg 不许跨轮）。
    // 实测这是对话席最常见的收尾形态（24h 窗口 52/97 轮），也是 rubric R1 点名的那一轮。
    emit({ type: "system", subtype: "task_started", task_id: "mock-bglive", description: "still running past the turn (mock)", task_type: "local_bash" });
    await say("后台任务还在跑，本轮先收尾。");
  } else if (prompt.includes("[mock:bg]")) {
    await say("起一个后台任务试试。");
    emit({ type: "system", subtype: "task_started", task_id: "mock-task-1", description: "pnpm build (mock)", task_type: "local_bash" });
    await sleep(1500);
    emit({ type: "system", subtype: "task_notification", task_id: "mock-task-1", status: "completed" });
    await say("后台任务完成。");
  } else if (prompt.includes("[mock:slow]")) {
    for (let i = 1; i <= 8; i++) await say(`第 ${i} 段流式输出……`, 350);
  } else {
    await say("收到请求，我看一下项目现状。");
    emitTool("Read", { file_path: "STATUS.md" });
    await sleep(250);
    emitTool("Bash", { command: "git log --oneline -3", description: "看最近提交" });
    await sleep(250);
    await say("\n\n分析完成：这是 mock 引擎的回复。**加粗**、`code`、列表都支持：\n- 第一点\n- 第二点\n");
  }

  if (/AUTORUN/.test(prompt)) {
    // 编排器要求的完成标记（模拟一次成功的阶段执行）
    let reviewLine = "";
    // review pass 判定用模板签名（不是 /REVIEW_REQUIRED/：item Details 可能含该字面量，
    // 会随 itemBrief/批量 prelude 混进 implement/bugfind 提示造成误判偷跑剧本）
    if (/review pass #\d+/.test(prompt)) {
      // review pass：按场景剧本报数（无剧本/耗尽 → 0 = 收敛），并回显编排器直传的 mode
      review.pass += 1;
      const mode = (prompt.match(/mode=(fresh|resume)/) ?? [])[1] ?? "unknown";
      if (review.sleepSec > 0) await sleep(review.sleepSec * 1000);
      const next = review.plan.length > 0 ? review.plan.shift() : 0;
      await say(`\n\n【mock review pass=${review.pass} mode=${mode} required=${next}】`);
      if (next !== "skip") reviewLine = `REVIEW_REQUIRED: ${next}\n`;
    } else if (/Review escalation/.test(prompt)) {
      // 升级轮：真实流程会 ask_user；mock 直接应答（等效用户点了「继续 review」）
      await say("\n\n【mock escalation ack】");
      if (review.escAccept) reviewLine = "REVIEW_REQUIRED: 0\n";
    }
    await say(blockedReason
      ? `\n\n（mock 按编排指令收尾）\n\nAUTORUN_BLOCKED: ${blockedReason}`
      : `\n\n（mock 按编排指令收尾）\n\n${reviewLine}AUTORUN_DONE`);
  }

  if (prompt.includes("[mock:drive]")) {
    // plan drive 续航标记（测 DEVELOP 的服务端续航链：续航轮 prompt 不含触发词 → 链自然收束）
    await say("\n\nPLAN_CONTINUE");
  }
  // **测试专用**（2026-11-30，续航链撞 20 轮上限那一行）：数据目录里有 `mock-drive-rounds-<pid>`（内容 N）时，
  // 第 K 个续航轮在 K < N 时也以 PLAN_CONTINUE 收尾 ⇒ 链一直续到第 N 轮（N > 20 ⇒ 撞上限时计划还没走完）。
  // 走 flag 不走 prompt 标记：续航轮的 prompt 不带聊天上下文，标记传不进来。
  const contRound = prompt.match(/\[Plan drive · continuation (\d+)\]/);
  if (contRound) {
    const dir = process.env["STUDIO_DATA_DIR"];
    const pid = process.env["GENKIAI_PROJECT_ID"];
    const flag = dir && pid ? join(dir, `mock-drive-rounds-${pid}`) : null;
    if (flag && existsSync(flag) && Number(contRound[1]) < Number(readFileSync(flag, "utf-8").trim())) await say("\n\nPLAN_CONTINUE");
  }

  // 轮内追加的并入语义：收尾前把轮中到达的 user 帧统一"看见"进同一份终稿（同真 CLI）
  if (midTurnTexts.length > 0) {
    const absorbed = midTurnTexts.splice(0);
    await say(`\n\nMID-TURN-SEEN: ${absorbed.join(" | ")}`);
  }

  if (usageFrames.on) emitUsageFrames(); // T64：收尾前重演 usage 帧（去重/synthetic 探针见常量注释）
  emit({ type: "result", result: full, session_id: sessionId, ...usageResultExtra() });
}

const rl = createInterface({ input: process.stdin });
let busy = Promise.resolve();
// 裸文本 -p 形态（T112 grade#1）：对话助手 runClaudeStreaming 是 `-p` + stdin.end(裸 prompt)
// ——不是 stream-json user 帧。真 CLI 读完 stdin 跑一轮；mock 同形：JSON.parse 失败的行
// 累积成 prompt，EOF 时执行一轮（帧模式的行都 parse 成功，互不干扰）。
const rawPromptLines = [];
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let obj;
  try {
    obj = JSON.parse(t);
  } catch {
    rawPromptLines.push(line);
    return;
  }
  // B9：真 CLI 在 stream-json 下认这个控制请求（SDK 的 `mcpServerStatus()` 走同一条），
  // mock 也得认 —— 否则"延迟复核"这条路在冒烟里根本走不到。
  if (obj?.type === "control_request" && obj?.request?.subtype === "mcp_status") {
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: obj.request_id, response: { mcpServers: mockMcpRecheck ?? [] } },
    });
    return;
  }
  if (obj?.type !== "user") return;
  const content = obj?.message?.content;
  const text = Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
  // 轮在途的 user 帧 = 轮内追加（真 CLI 并入语义）；轮间到达的照旧排下一轮。
  // 追加门之外没有别的调用方会在轮中写帧（cli-session sendTurn 一轮一投），互不干扰。
  if (turnActive) {
    midTurnTexts.push(text);
    return;
  }
  busy = busy.then(async () => {
    turnActive = true;
    try {
      await handleTurn(text);
    } finally {
      turnActive = false;
    }
  });
});
rl.on("close", () => {
  // 裸文本 -p 形态：EOF 即整份 prompt 到齐 → 跑一轮再退（真 CLI print 模式同义）
  if (rawPromptLines.length > 0) {
    bareTextMode = true;
    busy = busy.then(() => handleTurn(rawPromptLines.join("\n"))).then(() => process.exit(0));
    return;
  }
  // stdin EOF = 宿主取消 —— 与真 CLI 一致地体面退出（T216：开了 SIGTERM 译码就等信号来收，
  // 30s 兜底仍自退，绝不留常驻进程）。T318 termhold：同样 30 s 兜底，等的是 SIGKILL
  if (holdOnEof || termHold) {
    setTimeout(() => process.exit(0), 30_000);
    return;
  }
  process.exit(0);
});
