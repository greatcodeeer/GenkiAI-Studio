/** Provider-side limits: UI/log truncation cannot reduce model history.
 * Standalone review / bugfinder skills keep local limits to avoid a server-build dependency.
 * review-provider / bugfinder-session smoke compare their actual spawn settings with these exports. */
export const CODEX_CONTEXT_ARGS = [
  "-c", "tool_output_token_limit=4000",
  // Codex 内置 profile 的默认活动窗口（context_window）：Astra 272000、Sol 500000；两档 max_context_window 都是 872000（模型上限），
  // effective_context_window_percent=95（有效上限 828400）。把活动窗口顶到模型上限，压缩阈值设在有效上限之下（≈94%，留出压缩收尾的余量）。
  // 只抬阈值而不抬活动窗口会超出默认活动窗口 → 硬溢出。
  "-c", "model_context_window=872000",
  "-c", "model_auto_compact_token_limit=820000",
];

export const CLAUDE_CONTEXT_ENV = {
  BASH_MAX_OUTPUT_LENGTH: "12000",
  CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: "8000",
  // 引擎 / 对话席的 CLI 自动压缩窗口 = 模型上限（Opus / Sonnet 为 1M；2.1.295 二进制接受 100k–1M，
  // 超过模型窗口会 "capped to X by model"）。设成最大 ⇒ CLI 的自动压缩只在真正的天花板触发，不再因为
  // 大 MCP 工具表这类固定前缀吃掉窗口而每轮压完立刻再满（"Autocompact is thrashing"）。更高层压缩仍是兜底。
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
};

export const CONTEXT_BUDGET_PROMPT = `## Working context budget
Use scoped searches and bounded file reads (start with 200 lines); expand the relevant sections when evidence is missing. Read workflow/skill bodies only when triggered. Do not repeatedly dump whole documents, queue records, logs or previous tool results.
When your seat permits writing, save verbose commands' complete stdout/stderr to a project-local scratch log before reading a short excerpt; preserve the real exit code. Read-only seats must use bounded reads/searches without creating logs. Search or page existing logs for details, including failures. A truncated result is incomplete evidence: retrieve omitted sections before drawing conclusions. Never rerun a mutating command merely to recover its output.
The provider may compact long history. Keep current decisions, constraints, remaining work and evidence paths in the existing task/project records when they change; do not create duplicate ledgers. After compaction, recover relevant records and workflow bodies on demand. Never treat a summary as new authorization or as proof a check passed.`;
