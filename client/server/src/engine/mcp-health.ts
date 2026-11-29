/**
 * **MCP 缺席的判据**（纯函数，供 `cli-session` 与冒烟共用同一张真值表）。
 *
 * ## 为什么需要它
 * `mcp__genkiai-ask-user__ask_user` 一旦没挂上，**ask 卡整条静默消失** —— Auto-Run 的 review 轮
 * 想问也问不了，现场看到的只是"它没问就往下走了"。没有报错、没有降级提示，
 * 只是模型压根用不上那个能力。这是 T42 记下的第三种失败方式，也是最难发现的一种。
 *
 * ## 两种失败方式，形态完全不同（2026-08-01 拿 CLI 2.1.220 实测）
 * 任务单里写的是"init 事件带 `mcp_server_errors`，列出被 config 校验跳过的条目"。
 * 那句话**只对了一半**，实测两种失败的表现是：
 *
 * | 失败方式 | `mcp_server_errors` | `mcp_servers` |
 * |---|---|---|
 * | **config 校验非法**（结构错，如缺 `command`） | ✅ 出现，带 `invalid_config` + 原因 | **该 server 完全不在列表里** |
 * | **命令起不来**（路径写错 / 依赖崩） | ❌ **不出现** | 在列表里，但 `status: "failed"` |
 *
 * **所以只看 `mcp_server_errors` 会漏掉整个第二类** —— 而第二类恰恰更可能发生：
 * config 是我们自己生成的、结构一般不会错；会坏的是脚本路径和它的 import
 * （`ask-user-server.mjs` 上一轮刚加过一条 `@genkiai-studio/shared/limits` 的 import）。
 * 判据因此按验收里那句话来写：**看 init 帧实际报告的 server 列表，不是"配置文件里写了就算有"**。
 *
 * ## `pending` 不是失败（B9，2026-08-02）
 * 生产里这条告警响了 9 次，**9 次全是 `status: pending`**，而那些会话随后 ask 卡都正常开出来了
 * （ElizaOS 报警 4 分钟后 ask 卡被回答、Gate A/B/C 全过；主项目更是在报警 2 分钟后弹出了
 * bugfinder 的确认卡）。根因是这里曾经写着 `if (status !== "connected")` —— 把**还在连**
 * 与**连不上**压成了同一类，而检查只在 init 帧采样一次。
 * `pending`/`connecting` 因此单列为 `connecting`：**init 帧上不下结论**，交给调用方延迟复核
 * （`cli-session` 用 CLI 官方的 `{"subtype":"mcp_status"}` 控制请求再查一次）。
 * 这不是"把告警调轻"，而是**分清瞬时态与终局态** —— 前者根本不该上屏，后者才配那句刺目的后果说明。
 * 报错的告警比不报更贵：T43 自己就写着「狼来了之后没人再看这条告警」。
 *
 * ## 三类问题 ＋ 一格「还在连」
 * - `invalid_config`：出现在 `mcp_server_errors` 里 —— 被 config 校验跳过，压根没起。
 * - `not_connected`：在 `mcp_servers` 里、且状态是**终局不可用**的那几种（`failed` / `needs-auth` / …）。
 *   **`pending` / `connecting` 不在此列**（B9）——它们是"还在连"，单独走下面那格 `connecting`，
 *   由调用方延迟复核；曾经这里写的是"`status !== "connected"` 就算"，那正是 B9 的病根。
 * - `absent`：**期望里有，而 errors 与 servers 两边都没提它** —— 最静默的一种，
 *   CLI 连"我跳过了它"都没说。
 * - （不是问题）`connecting`：`pending` / `connecting` —— init 那一刻还没握完手。
 *   **它不进 `problems`**，只进 `connecting` 让调用方隔几秒再问一次。
 *
 * ## 两条防噪音的纪律
 * 1. **只判期望集合内的**（`expectedMcpServers`，即我们自己写进 `--mcp-config` 的那几台）。
 *    用户全局 `~/.claude.json` 里常年挂着几台 `needs-auth` 的（实测有 4 台），
 *    一并报会天天刷噪音、把真问题淹掉。
 * 2. **`mcp_servers` 字段整个缺席时，一条都不报**。那是旧 CLI（< 2.1.219 没有这个能力）
 *    或非 claude 引擎，**"CLI 没说" ≠ "server 不在"** —— 把它当缺席会全量误报，
 *    比不报警更糟（狼来了之后没人再看这条告警）。
 */

/** init 帧里与 MCP 有关的那两格（都可能缺席 —— 见文件头第 2 条纪律）。 */
export interface McpInitReport {
  /** `mcp_servers`：CLI **实际**起了哪几台、各自什么状态。 */
  servers?: { name?: unknown; status?: unknown }[];
  /** `mcp_server_errors`：**只在 config 校验失败时出现**，不覆盖"起不来"那一类。 */
  errors?: { name?: unknown; type?: unknown; message?: unknown }[];
}

export type McpProblemKind = "invalid_config" | "not_connected" | "absent";

/** CLI 报的哪些状态算**还在连**（瞬时态，不是失败）—— 见文件头 B9 那一格。 */
const CONNECTING_STATUS = new Set(["pending", "connecting"]);

export interface McpProblem {
  server: string;
  kind: McpProblemKind;
  /** 给人读的一句话（会进 runLog 与聊天播报）。 */
  detail: string;
}

/**
 * 判据的产物**分两格**（B9）：`problems` 是**终局不可用**、现在就该报；
 * `connecting` 是**还在连**、此刻什么都不该说，由调用方隔几秒复核。
 *
 * 之所以不做成"problems 里塞一个 connecting kind 让调用方自己滤"：那等于把
 * "别把还在连的当失败"这条纪律交给每个调用方去记，忘一次就回到 B9 的原样。
 */
export interface McpDiagnosis {
  problems: McpProblem[];
  /** init 帧里还在连的那几台（server 名）。 */
  connecting: string[];
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * 拿期望集合去比对 init 帧实际报告的内容。**返回两格**（B9）：`{problems: [], connecting: []}`
 * = 一切正常（或没有可判据的信息）；`connecting` 非空 **不是问题**，是"还在连"，
 * 调用方该做的是隔几秒复核，不是报警。
 *
 * **不抛错、不猜**：init 帧的形状由 CLI 决定，我们只在拿得到判据时才下结论。
 */
export function diagnoseMcp(expected: readonly string[], report: McpInitReport): McpDiagnosis {
  // 纪律 2：CLI 没报告 server 列表 ⇒ 无从判断"在不在"。此时**只信 errors 那一半**
  // （它出现就一定是真问题），绝不因为"列表里没有"而报 absent。
  const hasServerList = Array.isArray(report.servers);
  const wanted = new Set(expected);
  const problems: McpProblem[] = [];
  const connecting: string[] = [];
  const seen = new Set<string>();

  for (const e of report.errors ?? []) {
    const name = str(e?.name);
    // 纪律 1：只报我们自己传进去的那几台
    if (!name || !wanted.has(name)) continue;
    seen.add(name);
    const why = str(e?.message) || str(e?.type) || "no reason reported";
    problems.push({ server: name, kind: "invalid_config", detail: why });
  }

  if (hasServerList) {
    for (const s of report.servers ?? []) {
      const name = str(s?.name);
      if (!name || !wanted.has(name)) continue;
      seen.add(name);
      const status = str(s?.status);
      if (status === "connected") continue;
      // **还在连 ≠ 连不上**（B9）：init 帧上不下结论，交给调用方复核
      if (CONNECTING_STATUS.has(status)) {
        connecting.push(name);
        continue;
      }
      problems.push({ server: name, kind: "not_connected", detail: `status: ${status || "(none reported)"}` });
    }
    // 两边都没提它 —— CLI 连"我跳过了"都没说
    for (const name of expected) {
      if (seen.has(name)) continue;
      problems.push({ server: name, kind: "absent", detail: "the CLI did not report this server at all" });
    }
  }

  return { problems, connecting };
}

/**
 * **复核**（B9）：init 时还在连的那几台，隔几秒拿 CLI 的 `mcp_status` 回执再判一次。
 *
 * 与 init 判据的区别只有一处，但很关键：**回执里没提到的，一律不报**。
 * init 帧那边"两边都没提"是 `absent`（CLI 连跳过都没说，确实可疑）；而复核这一步
 * 只为回答"刚才那几台连上了吗"，查不到就是**没查到**，"没查到" ≠ "不可用" ——
 * 宁可少报一次，也不能让这条告警再退化成噪音。
 */
export function recheckMcp(connecting: readonly string[], servers: readonly { name?: unknown; status?: unknown }[], waitedMs: number): McpProblem[] {
  const problems: McpProblem[] = [];
  const wanted = new Set(connecting);
  for (const s of servers) {
    const name = str(s?.name);
    if (!name || !wanted.has(name)) continue;
    const status = str(s?.status);
    if (status === "connected") continue;
    problems.push({
      server: name,
      kind: "not_connected",
      detail: `status: ${status || "(none reported)"} — 起会话后 ${Math.round(waitedMs / 1000)}s 复核仍未连上`,
    });
  }
  return problems;
}

/**
 * 播报文案。**点名 ask-user**：其余 server 缺席是能力少一块，而它缺席意味着
 * **人机回路整条断掉**（问不出问题，只会看起来"没问就往下走了"）——
 * 那句话必须出现在告警里，否则读的人不会意识到严重性。
 */
export function describeMcpProblems(problems: readonly McpProblem[]): string {
  const lines = problems.map((p) => `- \`${p.server}\` — ${p.kind === "absent" ? "not reported by the CLI" : p.kind === "invalid_config" ? "skipped by config validation" : "not connected"}: ${p.detail}`);
  const askUserDown = problems.some((p) => p.server === "genkiai-ask-user");
  const tail = askUserDown
    ? "\n\n**`genkiai-ask-user` is one of them — ask cards cannot open this run.** A turn that needed a decision will look like it simply moved on without asking."
    : "";
  return `⚠️ MCP server(s) unavailable for this engine session:\n${lines.join("\n")}${tail}`;
}
