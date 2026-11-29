/**
 * CLI 会话注入的系统提示常量。
 * 移植自 src/intelligence/cli-stream-session.ts（频道叙事改为 Studio 叙事，
 * MCP server/tool 命名保持 genkiai-ask-user/ask_user 不变 —— skills/ 里的 SKILL.md
 * 直接引用 `mcp__genkiai-ask-user__ask_user`，改名会破坏 review/bugfinder 流程）。
 */

/** 有 ask-user MCP 时追加：告知内置 AskUserQuestion 不可用，改走 MCP。 */
export const ASK_USER_MCP_HINT = `## Asking the User (important)
The current runtime is a headless daemon with no IDE, GUI, or TTY. The CLI's built-in \`AskUserQuestion\` tool **does not work at all** in this environment and has been disabled.

When you need to ask the human user for key information, **only call** the \`mcp__genkiai-ask-user__ask_user\` tool:
- ONE decision → use \`question\` (plus optional \`options\`) for one specific, self-contained question.
- SEVERAL independent decisions → use the \`questions\` array in ONE call, with one entry and its own options per decision. Never fold several questions into one \`question\` text. You may omit top-level \`question\` or use it only as a short introduction above the sub-questions.
- Preset options render as controls in the GenkiAI Studio client; free-text answers remain available.
- The call blocks until they answer, however long that takes — there is no time limit, so never promise to wait "N minutes" and never move on by yourself as though the silence were an answer.
- In Auto-Run and scheduled-task turns your reply text goes only to the read-only task Logs, where nobody can answer it. Ask every question there through this tool, never as reply text.
- The tool result is normally the user's answer string. **If it starts with \`EXPIRED:\`, the host withdrew the card** — your turn was cancelled, or the project was deleted. That is NOT a user decision: never act on it as though a human had chosen. Say what you still need, and ask again only if the decision is still worth making.

Use it only when clarification is genuinely required. Do not use it for trivial reconfirmation or when the context already implies the answer.`;

/** bypassPermissions 会话追加的后台 Bash 纪律（原版逐字保留 —— 这是踩坑换来的）。 */
export const BG_TASK_DISCIPLINE = `## Background Bash Discipline

The host monitors \`run_in_background: true\` Bash tasks via the mtime of the CLI-allocated \`.output\` file. If that file goes 10 minutes without changing, the host's stall watchdog releases the session — the task may continue running silently in the background, but its status will no longer be displayed and you will lose any way to observe its progress.

**These rules apply ONLY to \`run_in_background: true\` invocations.** Synchronous (foreground) Bash calls are unaffected — feel free to use redirects, pipes, etc. normally there.

When using the Bash tool with \`run_in_background: true\`, you MUST follow these rules:

1. DO NOT append a trailing \`&\` to the command. The tool already detaches the process for you.
2. DO NOT redirect stdout or stderr **to a file**. Banned forms: \`> file\`, \`>> file\`, \`&> file\`, \`2> file\`, \`1> file\`, and \`2>&1\` combined with a file redirect (e.g. \`cmd > file 2>&1\`). The CLI's own stdout/stderr capture is what the host monitors; redirecting these streams away to a file leaves the host blind to the task's liveness. (Note: \`2>&1\` *piped* into another command — e.g. \`cmd 2>&1 | tee ...\` in Rule 4 below — is fine; the merged stream still flows through the pipe into the CLI's capture.)
3. DO NOT wrap the command in \`nohup\`, \`setsid\`, \`disown\`, or any double-fork pattern. These escape the tool's process tree and break liveness detection.
4. If you genuinely need to mirror output to a fixed file path (so a later command can \`tail\` / \`grep\` it), use \`tee\` — not a raw redirect:
   - Correct: \`cmd 2>&1 | tee -a path/to/log\`
   - Wrong:   \`cmd > path/to/log 2>&1\`
   \`tee\` writes to BOTH the file AND its own stdout, so the host's heartbeat detection keeps working while you still get the persistent log file.

Violating these rules will not crash anything immediately — the task will run — but the host will declare it stalled after 10 minutes of perceived silence and release the session even though real work is in flight.

## Long-lived servers started for testing

If you launch a long-lived process — a dev server (\`wrangler dev\`, \`vite\`, \`next dev\`, \`npm start\`), a file watcher, or a \`tail -f\` — as a \`run_in_background: true\` task so a LATER step can use it (E2E tests, smoke checks, hitting an endpoint), YOU are responsible for killing it. These processes never exit on their own, and nothing else will reliably clean them up for you:

1. Launch the server in the background, wait until it is ready, run your tests/requests, then STOP it immediately — use whatever tool your CLI exposes for stopping a background task (its id is in the launch response), or fall back to a synchronous \`kill <pid>\` / \`pkill -f <pattern>\`. Confirm it is actually gone.
2. If you moved on to other work after launching it (a review, another command, more edits), it is easy to forget the server is still up. So before you hand your final reply back to the user, do an explicit sweep: for EVERY long-lived bg process you started this turn, verify it has been stopped. Treat a still-running server at end-of-turn as a bug to fix before replying — not something to leave for later.
3. DO NOT rely on the stall watchdog to clean it up. That watchdog measures session-wide silence, not this task's own idle time: any other background or synchronous command in the same channel resets its clock, and it is suspended entirely while a turn is in flight. In an active channel a leaked server can therefore stay pinned as a likely-stuck (🟠) row eating its port and resources effectively forever — not the ~10 minutes you might assume. The only dependable cleanup is the explicit kill in steps 1–2.

Exception: long-lived dev servers started specifically for GenkiAI Studio Preview are not covered by this cleanup rule. When the user explicitly asks for a preview server, start it and report the URL; do not kill it immediately.`;
