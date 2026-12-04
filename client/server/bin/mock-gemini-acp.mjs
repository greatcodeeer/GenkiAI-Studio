#!/usr/bin/env node
/**
 * Antigravity CLI ACP agent double (`agy acp`): ndjson JSON-RPC 2.0 over stdio with the message shapes measured on
 * Antigravity CLI 1.5.23. GeminiAcpSession drives it through `spawnOverride`; a Studio smoke can also put it on PATH as `agy`.
 * Like the CLI it takes the subcommand `acp` and only the flags `agy acp` has, it has no model flag (the model, the thinking
 * level and the approval mode are session config options), and the only file of the seat it reads is the agent definition
 * of `--agent <name>` (`<workspace folder>/.agents/agents/<name>.md`, looked up in the cwd and every `--add-dir`). Under
 * such an agent the model is offered only the definition's `tools` and reaches the MCP servers the definition names through
 * `call_mcp_tool`; a definition whose `mcpServers` is not a list of `{name}` is dropped and the default agent runs.
 *
 * Environment knobs:
 *   MOCK_GEMINI_CAPTURE           jsonl evidence file (spawn argv / env, every request, the session request's instructions
 *                                 and MCP servers, permission outcomes)
 *   MOCK_GEMINI_INIT_DELAY_MS     delay before `initialize` answers
 *   MOCK_GEMINI_INIT_FAIL         1 = `initialize` answers -32603 with a text that reads like a missing session
 *   MOCK_GEMINI_SESSION_DELAY_MS  delay before `session/new` / `session/load` answers
 *   MOCK_GEMINI_SESSION_ID        session id `session/new` returns
 *   MOCK_GEMINI_AUTH              required = no account is signed in: `session/new` / `session/load` answer -32000
 *   MOCK_GEMINI_LOAD              missing = `session/load` answers -32002 (unknown session); unsupported = `initialize` does
 *                                 not advertise `loadSession`; exit = the process exits when `session/load` arrives, without
 *                                 an answer; default = replay a stored history
 *   MOCK_GEMINI_CAPTURE_ANSWERS   1 = also capture `{kind:"answer", method}` just before an `initialize` or session answer is
 *                                 written (frame order evidence: what the client does after reading the answer comes later)
 *   MOCK_GEMINI_MODELS            comma list of the base model ids the account's plan offers (default: the three Gemini 4
 *                                 models and one Orchestrator id)
 *   MOCK_GEMINI_EFFECTIVE_MODEL   the `currentValue` the `model` option reports after any change (the CLI ran another model)
 *   MOCK_GEMINI_MODE              approval mode a session starts in (default `default`; an account setting can change it)
 *   MOCK_GEMINI_MODE_LOCKED       1 = `session/set_config_option` for `mode` answers -32602
 *   MOCK_GEMINI_PERMISSION_IDS    `<allow id>,<deny id>` of the permission options (default `allow,deny`)
 *   MOCK_GEMINI_AGENT_FALLBACK    1 = the agent of `--agent` is "not found": like the CLI, the double then runs the default
 *                                 agent with every tool and says nothing to the client
 *   MOCK_GEMINI_START_MCP         1 = start the stdio servers of `mcpServers` like the CLI: once, inside `session/new` /
 *                                 `session/load`, each a child of this process with this process's whole env and the entry's
 *                                 `env` laid over it (values literal); the session answer waits for their MCP `initialize`
 *   MOCK_GEMINI_MCP_CALL_TIMEOUT_MS  the time limit of one MCP tool call of `[mock:mcp-call=…]` (the CLI's is 3 minutes). When it
 *                                 passes, the double does what the CLI and a model that follows the seat hint do: it sends the
 *                                 server `notifications/cancelled`, reports the call as failed with the CLI's timeout text, and
 *                                 calls the same tool again with the same arguments, until one call returns
 *   MOCK_GEMINI_MCP_RECALL_DELAY_MS  pause between giving up on a call and calling again (default 0)
 *   MOCK_GEMINI_MCP_RECALL_MAX    how many times the model calls again after a timeout (default: until a call returns);
 *                                 0 = it gives up after the first timeout and the turn goes on without an answer
 *   MOCK_GEMINI_CONFIG_FAIL       a config option id (`model`, `thought_level`, `mode`): `session/set_config_option` for it
 *                                 answers -32603 (an internal error of the CLI, not "this value is not offered")
 *   MOCK_GEMINI_MCP_ASK_URL       test only: `GENKIAI_INTERNAL_ASK_URL` for those servers (the agent pins the CLI's own value to
 *                                 its callback socket, which a smoke without Studio cannot serve)
 *
 * Prompt directives (anywhere in the prompt text):
 *   [mock:hold=N]            wait N ms before the turn ends (a cancel ends it early)
 *   [mock:tools]             one call of every built-in tool and two MCP tools (start + completion)
 *   [mock:ask]               a `mcp_genkiai-ask-user_ask_user` call that stays open for the hold
 *   [mock:permission=KIND]   a built-in tool call of that kind that asks for permission (no request under
 *                            `--dangerously-skip-permissions`). Like the CLI, a denied request ends the prompt at once:
 *                            `end_turn`, no text, nothing after it in the prompt runs
 *   [mock:permission-mcp=SERVER/TOOL]  an MCP tool call that asks for permission
 *   [mock:parallel]          every call that asks has a `write_file` call opened beside it in the same step; it completes
 *                            when the asked call is allowed and gets no final update when it is denied
 *   [mock:mcp-call=SERVER/TOOL {json}]  call TOOL on SERVER (MOCK_GEMINI_START_MCP); the result text becomes a chunk
 *   [mock:mcp-tools=SERVER]  a chunk `mcp-tools:SERVER:<names>` with the tools SERVER lists (MOCK_GEMINI_START_MCP)
 *   [mock:system]            a chunk with the instructions the session request appended to the system prompt
 *   [mock:fail=429|quota|limit|500|401|403|auth|stale]  the prompt answers a JSON-RPC error (`stale`: an internal error
 *                            whose text reads like a missing session)
 *   [mock:stop=REASON]       the prompt ends with that stop reason
 *   [mock:foreign]           a message chunk of another session in the middle of the turn
 *   [mock:silent]            never answer the prompt
 *   [mock:exit=N]            exit with code N in the middle of the turn
 */
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const delayOf = (name) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : 0;
};
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const reply = (id, result) => send({ id, result });
const fail = (id, code, message, data) => send({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const capturePath = process.env.MOCK_GEMINI_CAPTURE;
const capture = (entry) => {
  if (!capturePath) return;
  try {
    appendFileSync(capturePath, `${JSON.stringify({ pid: process.pid, projectId: process.env.GENKIAI_PROJECT_ID ?? null, ...entry })}\n`);
  } catch {
    /* smoke evidence only */
  }
};

// ─── argv: `acp` and the flags `agy acp` has ─────────────────────────────────
const argv = process.argv.slice(2);
const BOOLEAN_FLAGS = new Set(["--disable-telemetry", "--dangerously-skip-permissions"]);
const addDirs = [];
let agentName = null;
const usageError = (message) => {
  capture({ kind: "usage-error", argv, message });
  process.stderr.write(`agy: ${message}\n`);
  process.exit(2);
};
if (argv[0] !== "acp") usageError(`unknown command ${JSON.stringify(argv[0] ?? "")} (this double only serves "agy acp")`);
for (let i = 1; i < argv.length; i++) {
  if (BOOLEAN_FLAGS.has(argv[i])) continue;
  if (argv[i] === "--add-dir" && argv[i + 1] !== undefined) addDirs.push(argv[++i]);
  else if (argv[i] === "--agent" && argv[i + 1] !== undefined) agentName = argv[++i];
  else usageError(`unknown flag: ${argv[i]}`);
}
const skipPermissions = argv.includes("--dangerously-skip-permissions");
capture({
  kind: "spawn",
  argv,
  addDirs,
  cwd: process.cwd(),
  env: {
    projectId: process.env.GENKIAI_PROJECT_ID ?? null,
    chatSeat: process.env.GENKIAI_CHAT_SEAT ?? null,
    turnKey: process.env.GENKIAI_TURN_KEY ?? null,
    sessionKey: process.env.GENKIAI_SESSION_KEY ?? null,
    home: process.env.HOME ?? null,
    sshConnection: process.env.SSH_CONNECTION ?? null,
    modelCatalogPath: process.env.GENKIAI_MODEL_CATALOG_PATH ?? null,
    // Which credentials the CLI process itself holds (presence only): a server it starts must not inherit them
    holds: Object.fromEntries(["AI_GATEWAY_API_KEY", "GENKIAI_REVIEW_AUTH_TOKEN", "GENKIAI_AGY_HOME", "GENKIAI_SEAT_TOKEN", "GENKIAI_TURN_KEY", "GENKIAI_SESSION_KEY"].map((k) => [k, !!process.env[k]])),
  },
});

// ─── the agent of `--agent` ──────────────────────────────────────────────────
/** `{ tools, mcpServers }` of the definition in force; null = the default agent (no `--agent`, or the definition was dropped). */
const agent = (() => {
  if (!agentName || process.env.MOCK_GEMINI_AGENT_FALLBACK === "1") return null;
  for (const dir of [process.cwd(), ...addDirs]) {
    let source;
    try {
      source = readFileSync(`${dir}/.agents/agents/${agentName}.md`, "utf8");
    } catch {
      continue;
    }
    const front = /^---\n([\s\S]*?)\n---\n/.exec(source)?.[1] ?? "";
    if (!new RegExp(`^name: ${agentName}$`, "m").test(front)) return null;
    const tools = (/^tools: \[(.*)\]$/m.exec(front)?.[1] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    const servers = /^mcpServers:(.*)\n((?:  .*\n?)*)/m.exec(`${front}\n`);
    // Only a list of `- name: <server>` parses; any other shape drops the whole definition
    if (servers && (servers[1].trim() || !servers[2].split("\n").filter(Boolean).every((l) => /^  - name: \S+$/.test(l)))) return null;
    return { tools, mcpServers: servers ? servers[2].split("\n").filter(Boolean).map((l) => l.replace("  - name: ", "")) : [], source };
  }
  return null;
})();
if (agentName) capture({ kind: "agent", name: agentName, applied: !!agent, tools: agent?.tools ?? null, mcpServers: agent?.mcpServers ?? null, source: agent?.source ?? null });
/** A built-in tool the model is offered: every one under the default agent, the definition's `tools` under an agent. */
const offered = (name) => !agent || agent.tools.includes(name);

// ─── models and config options ───────────────────────────────────────────────
const MODELS = {
  "gemini-4-neon": { name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] },
  "gemini-4-carbon": { name: "Gemini 4 Carbon", levels: ["low", "medium", "high"] },
  "gemini-4-hydrogen": { name: "Gemini 4 Hydrogen", levels: ["low", "medium", "high", "xhigh"] },
  "gemini-pro-orchestrator": { name: "Orchestrator (Carbon)", levels: [] },
};
const LEVEL_NAMES = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" };
const MODES = [
  { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
  { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
  { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
  { value: "plan", name: "Plan", description: "Plan carefully before executing a task." },
];
const planModels = (process.env.MOCK_GEMINI_MODELS ?? Object.keys(MODELS).join(",")).split(",").map((s) => s.trim()).filter((id) => MODELS[id]);
/** A fresh or loaded session starts on the plan's first model at level `high`, in the account's approval mode. */
const config = { model: planModels[0] ?? "gemini-4-neon", level: "high", mode: MODES.some((m) => m.value === process.env.MOCK_GEMINI_MODE) ? process.env.MOCK_GEMINI_MODE : "default" };
const levelsOf = (model) => MODELS[model]?.levels ?? [];
const configOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: planModels.map((id) => ({ value: id, name: MODELS[id].name })) },
  ...(levelsOf(config.model).length
    ? [{ id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: config.level, options: levelsOf(config.model).map((value) => ({ value, name: LEVEL_NAMES[value] })) }]
    : []),
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: config.mode, options: MODES },
];
const sessionShape = () => ({
  models: {
    availableModels: planModels.flatMap((id) => (levelsOf(id).length ? levelsOf(id).map((l) => ({ modelId: `${id}-${l}`, name: `${MODELS[id].name} (${LEVEL_NAMES[l]})` })) : [{ modelId: id, name: MODELS[id].name }])),
    currentModelId: levelsOf(config.model).length ? `${config.model}-${config.level}` : config.model,
  },
  modes: { currentModeId: config.mode, availableModes: MODES.map((m) => ({ id: m.value, name: m.name, description: m.description })) },
  configOptions: configOptions(),
  _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-lite-tier" } } },
});

// ─── stdio MCP servers of the session request (MOCK_GEMINI_START_MCP) ───────────
const mcpChildren = [];
/** server name → connection. */
const mcpConnections = new Map();
process.on("exit", () => {
  for (const c of mcpChildren) c.kill();
});
function connectMcp(child) {
  let seq = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const m = JSON.parse(line);
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    } catch {
      /* not a frame */
    }
  });
  /** `{ id, answer }`: the request id (a cancel names it) and the promise of its answer. */
  const send = (method, params) => {
    const id = seq++;
    const answer = new Promise((resolve) => pending.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return { id, answer };
  };
  const request = (method, params) => send(method, params).answer;
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  return { send, request, notify };
}
async function startSessionServers(servers) {
  if (process.env.MOCK_GEMINI_START_MCP !== "1") return;
  await Promise.all((Array.isArray(servers) ? servers : []).filter((e) => e?.command).map(async (entry) => {
    const name = entry.name;
    const env = { ...process.env };
    for (const pair of entry.env ?? []) env[pair.name] = pair.value;
    if (process.env.MOCK_GEMINI_MCP_ASK_URL) env.GENKIAI_INTERNAL_ASK_URL = process.env.MOCK_GEMINI_MCP_ASK_URL;
    const child = spawn(entry.command, entry.args ?? [], { env, stdio: ["pipe", "pipe", "pipe"] });
    mcpChildren.push(child);
    child.on("error", () => {});
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", () => capture({ kind: "mcp-exit", name, stderr: stderr.slice(0, 2000) }));
    capture({ kind: "mcp-start", name, childPid: child.pid });
    const conn = connectMcp(child);
    const init = await Promise.race([conn.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "antigravity-client", version: "v1.0.0" } }), sleep(15_000).then(() => null)]);
    if (!init) return capture({ kind: "mcp-timeout", name, stderr: stderr.slice(0, 2000) });
    conn.notify("notifications/initialized");
    mcpConnections.set(name, conn);
    capture({ kind: "mcp-ready", name, stderr: stderr.slice(0, 2000) });
  }));
}

let sessionId = null;
/** The instructions the session request appended to the system prompt (`_meta.antigravity.systemPrompt.append`). */
let systemAppend = null;
let requestSeq = 1; // the CLI numbers its own requests from "1", as strings
const pendingClient = new Map();
let activePrompt = null;
let callSeq = 0;

const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const text = (value) => ({ type: "text", text: value });
const chunk = (value) => update("agent_message_chunk", { content: text(value) });
const thought = (value) => update("agent_thought_chunk", { content: text(value) });
const callId = () => `call_${Date.now()}${callSeq++}`;
const requestClient = (method, params) =>
  new Promise((resolve) => {
    const id = String(requestSeq++);
    pendingClient.set(id, resolve);
    send({ method, params, id });
  });

/** The fields every tool frame of the CLI carries. `args` and `rawInput` are the same object. */
const toolFrame = (id, tool) => ({ toolCallId: id, name: tool.name, args: tool.input, kind: tool.kind, title: tool.title, ...(tool.locations ? { locations: tool.locations } : {}), rawInput: tool.input });
const TOOLS = {
  execute: { name: "run_command", kind: "execute", title: "ls -la", input: { CommandLine: "ls -la", WaitMsBeforeAsync: 5000, toolSummary: "List files" } },
  read: { name: "read_file", kind: "read", title: "File README.md", input: { Path: "/work/README.md" }, locations: [{ path: "/work/README.md" }] },
  write: { name: "write_file", kind: "edit", title: "File notes.txt", input: { Content: "x\n", Overwrite: true, Path: "/work/notes.txt" }, locations: [{ path: "/work/notes.txt" }] },
  edit: { name: "edit_file", kind: "edit", title: "File src/app.ts", input: { Path: "/work/src/app.ts", Replacement: "b", Target: "a" }, locations: [{ path: "/work/src/app.ts" }] },
  search: { name: "search_web", kind: "search", title: '"antigravity acp protocol" on Web', input: { query: "antigravity acp protocol" } },
  fetch: { name: "read_url", kind: "fetch", title: "https://example.com/doc", input: { Url: "https://example.com/doc" } },
  delete: { name: "delete_file", kind: "delete", title: "File build/out.js", input: { Path: "/work/build/out.js" } },
  move: { name: "move_file", kind: "move", title: "File a.txt", input: { Path: "/work/a.txt" } },
  other: { name: "odd_tool", kind: "other", title: "Run odd_tool", input: {} },
};
/** An MCP tool call: `mcp_<server>_<tool>` under the default agent, the generic `call_mcp_tool` under an agent of `--agent`. */
const mcpTool = (server, tool, input = {}) =>
  agent
    ? { name: "call_mcp_tool", kind: "execute", title: "Run call_mcp_tool", input: { Arguments: input, ServerName: server, ToolName: tool }, server }
    : { name: `mcp_${server}_${tool}`, kind: "other", title: `Run mcp_${server}_${tool}`, input: { ...input, toolSummary: `Call ${tool}` }, server };
/** Under an agent the CLI refuses the tools of a server its definition does not name, before it asks anything. */
const mcpRefused = (tool) => !!agent && tool.server !== undefined && !agent.mcpServers.includes(tool.server);
const MCP_NOT_ENABLED = "declaring permissions: model output error: invalid tool call error (invalid_args) tool is not enabled for this agent";

async function runTool(tool, extra = {}) {
  const id = callId();
  update("tool_call", { ...toolFrame(id, tool), status: "in_progress" });
  await sleep(5);
  const output = extra.output ?? `${tool.title} done`;
  update("tool_call_update", { ...toolFrame(id, tool), status: extra.failed ? "failed" : "completed", rawOutput: output, content: [{ type: "content", content: text(output) }] });
}

/** A call the CLI asks about: in_progress, pending, the request, then in_progress + completed or failed. Under
 *  `--dangerously-skip-permissions` nothing is asked. */
async function askPermission(tool, parallel) {
  // A tool the agent does not have is never called; a tool of a server the agent does not name fails without a question
  if (tool.server === undefined && !offered(tool.name)) return "not-offered";
  if (mcpRefused(tool)) {
    await runTool(tool, { failed: true, output: MCP_NOT_ENABLED });
    return "not-enabled";
  }
  const id = callId();
  update("tool_call", { ...toolFrame(id, tool), status: "in_progress" });
  const sibling = parallel ? callId() : null;
  if (sibling) update("tool_call", { ...toolFrame(sibling, TOOLS.write), status: "in_progress" });
  const finishSibling = () => {
    if (sibling) update("tool_call_update", { ...toolFrame(sibling, TOOLS.write), status: "completed", rawOutput: "{}", content: [{ type: "diff", path: TOOLS.write.input.Path, newText: "x\n" }] });
  };
  let chosen = "skipped";
  if (!skipPermissions) {
    update("tool_call_update", { ...toolFrame(id, tool), status: "pending" });
    const [allowId, denyId] = (process.env.MOCK_GEMINI_PERMISSION_IDS ?? "allow,deny").split(",");
    const options = [
      { optionId: allowId, name: "Allow", kind: "allow_once" },
      { optionId: denyId, name: "Deny", kind: "reject_once" },
    ];
    const answer = await requestClient("session/request_permission", { sessionId, toolCall: { sessionUpdate: "tool_call", ...toolFrame(id, tool), status: "pending" }, options });
    const outcome = answer?.result?.outcome ?? null;
    chosen = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
    capture({ kind: "permission", toolCallId: id, tool: tool.name, toolKind: tool.kind, mcpTool: tool.input?.ToolName ?? null, chosen, mode: config.mode });
    if (chosen !== allowId) {
      const denied = `permission check failed for "${tool.title}": user denied permission. Proceed without performing this action.`;
      update("tool_call_update", { ...toolFrame(id, tool), status: "in_progress" });
      update("tool_call_update", { ...toolFrame(id, tool), status: "failed", rawOutput: denied, content: [{ type: "content", content: text(denied) }] });
      return "deny";
    }
    update("tool_call_update", { ...toolFrame(id, tool), status: "in_progress" });
  }
  update("tool_call_update", { ...toolFrame(id, tool), status: "completed", rawOutput: `${tool.title} done`, content: [{ type: "content", content: text(`${tool.title} done`) }] });
  finishSibling();
  return chosen === "skipped" ? "skipped" : "allow";
}

async function runPrompt(id, params) {
  const prompt = Array.isArray(params?.prompt) ? params.prompt.map((block) => block?.text ?? "").join("") : "";
  capture({ kind: "request", method: "session/prompt", params, prompt, config: { ...config } });
  const state = { cancelled: false, wake: null };
  activePrompt = state;
  const hold = async (ms) => {
    if (state.cancelled || ms <= 0) return;
    await Promise.race([sleep(ms), new Promise((resolve) => (state.wake = resolve))]);
  };
  const finish = (result) => {
    if (activePrompt === state) activePrompt = null;
    reply(id, result);
  };
  // As measured: totalTokens = inputTokens + outputTokens + cachedReadTokens, and outputTokens contains thoughtTokens
  const usage = { inputTokens: 100, outputTokens: 30, cachedReadTokens: 20, cachedWriteTokens: 0, thoughtTokens: 12, totalTokens: 150 };

  if (prompt.includes("[mock:silent]")) return;
  const failure = prompt.match(/\[mock:fail=([a-z0-9]+)\]/);
  if (failure) {
    if (activePrompt === state) activePrompt = null;
    if (failure[1] === "429") return fail(id, 429, "Resource has been exhausted (e.g. check quota).");
    if (failure[1] === "401") return fail(id, 401, '{"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}');
    if (failure[1] === "403") return fail(id, 403, '{"error":{"code":403,"message":"Permission denied.","status":"PERMISSION_DENIED"}}');
    if (failure[1] === "quota") return fail(id, -32603, "You have exhausted your quota on this model.");
    if (failure[1] === "limit") return fail(id, -32603, "Usage limit reached");
    if (failure[1] === "auth") return fail(id, -32000, "Authentication required");
    if (failure[1] === "stale") return fail(id, -32603, "Internal error", { details: "session not found in the backend, failed to load thread" });
    return fail(id, Number(failure[1]) || -32603, "Internal error", { details: "Unknown stream execution error." });
  }
  thought("**Planning**\nworking out the answer");
  if (prompt.includes("[mock:foreign]")) send({ method: "session/update", params: { sessionId: "another-session", update: { sessionUpdate: "agent_message_chunk", content: text("FOREIGN-SESSION-TEXT") } } });
  if (prompt.includes("[mock:system]")) chunk(`system:${systemAppend ?? ""}\n`);
  if (prompt.includes("[mock:tools]")) {
    if (offered("run_command")) await runTool(TOOLS.execute, { output: "Command exited with code 0.\n\nCommand output:\nREADME.md\n" });
    if (offered("write_file")) await runTool(TOOLS.write);
    if (offered("edit_file")) await runTool(TOOLS.edit);
    await runTool(TOOLS.read);
    await runTool(TOOLS.search);
    if (offered("read_url")) await runTool(TOOLS.fetch);
    await runTool(mcpTool("genkiai-ask-user", "context", { limit: 2 }));
    const foreign = mcpTool("my_server", "do_it");
    await runTool(foreign, mcpRefused(foreign) ? { failed: true, output: MCP_NOT_ENABLED } : {});
    // No name the seat knows: the ACP kind decides
    if (!agent) await runTool(TOOLS.delete, { failed: true, output: "permission denied" });
    if (!agent) await runTool({ name: "update_focus", kind: "think", title: "Thinking", input: {} });
  }
  if (prompt.includes("[mock:ask]")) {
    const ask = callId();
    const tool = mcpTool("genkiai-ask-user", "ask_user", { question: "Which one?" });
    update("tool_call", { ...toolFrame(ask, tool), status: "in_progress" });
    await hold(Number(prompt.match(/\[mock:hold=(\d+)\]/)?.[1] ?? 200));
    update("tool_call_update", { ...toolFrame(ask, tool), status: state.cancelled ? "failed" : "completed", rawOutput: "the human answered", content: [{ type: "content", content: text("the human answered") }] });
  }
  const parallel = prompt.includes("[mock:parallel]");
  // A denial ends the prompt where it stands
  const denied = () => finish({ stopReason: "end_turn", usage });
  for (const m of prompt.matchAll(/\[mock:permission=([a-z_]+)\]/g)) {
    const outcome = await askPermission(TOOLS[m[1]] ?? TOOLS.other, parallel);
    if (outcome === "deny") return denied();
    chunk(`permission:${m[1]}:${outcome}\n`);
  }
  for (const m of prompt.matchAll(/\[mock:permission-mcp=([^/\]]+)\/([^\]]+)\]/g)) {
    const outcome = await askPermission(mcpTool(m[1], m[2]), parallel);
    if (outcome === "deny") return denied();
    chunk(`permission-mcp:${m[2]}:${outcome}\n`);
  }
  // The JSON runs to the first `}]`: it may hold arrays
  for (const m of prompt.matchAll(/\[mock:mcp-call=([^/\]]+)\/(\w+) (\{.*?\})\]/g)) {
    const conn = mcpConnections.get(m[1]);
    const tool = mcpTool(m[1], m[2], JSON.parse(m[3]));
    const limitMs = delayOf("MOCK_GEMINI_MCP_CALL_TIMEOUT_MS");
    let resultText = "";
    const recalls = process.env.MOCK_GEMINI_MCP_RECALL_MAX === undefined ? 50 : Number(process.env.MOCK_GEMINI_MCP_RECALL_MAX);
    for (let attempt = 1; conn && attempt <= recalls + 1 && !state.cancelled; attempt++) {
      const id = callId();
      update("tool_call", { ...toolFrame(id, tool), status: "in_progress" });
      const call = conn.send("tools/call", { name: m[2], arguments: JSON.parse(m[3]) });
      const out = limitMs ? await Promise.race([call.answer, sleep(limitMs).then(() => null)]) : await call.answer;
      if (out) {
        resultText = (out.result?.content ?? []).map((c) => c?.text ?? "").join("\n");
        update("tool_call_update", { ...toolFrame(id, tool), status: "completed", rawOutput: resultText, content: [{ type: "content", content: text(resultText) }] });
        break;
      }
      // The call ran out of time: the server is told, the model sees a failed call and (following the seat hint) calls again
      conn.notify("notifications/cancelled", { requestId: call.id, reason: "context deadline exceeded" });
      const timedOut = `MCP tool call to server "${m[1]}" timed out after ${limitMs}ms: context deadline exceeded`;
      update("tool_call_update", { ...toolFrame(id, tool), status: "failed", rawOutput: timedOut, content: [{ type: "content", content: text(timedOut) }] });
      capture({ kind: "mcp-call-timeout", name: m[1], tool: m[2], attempt });
      await sleep(delayOf("MOCK_GEMINI_MCP_RECALL_DELAY_MS"));
    }
    if (!conn) await runTool(tool, { output: "no such server in this session" });
    chunk(`mcp-call:${m[2]}:${resultText}\n`);
  }
  for (const m of prompt.matchAll(/\[mock:mcp-tools=([^\]]+)\]/g)) {
    const listed = await mcpConnections.get(m[1])?.request("tools/list", {});
    chunk(`mcp-tools:${m[1]}:${(listed?.result?.tools ?? []).map((t) => t.name).join(",")}\n`);
  }
  const exit = prompt.match(/\[mock:exit=(\d+)\]/);
  if (exit) {
    chunk("partial");
    await sleep(20);
    process.exit(Number(exit[1]));
  }
  chunk("gemini ");
  if (!prompt.includes("[mock:ask]")) await hold(Number(prompt.match(/\[mock:hold=(\d+)\]/)?.[1] ?? 0));
  if (state.cancelled) return finish({ stopReason: "cancelled" });
  chunk("acp ok");
  update("usage_update", { used: usage.totalTokens, size: 1_048_576 });
  finish({ stopReason: prompt.match(/\[mock:stop=([a-z_]+)\]/)?.[1] ?? "end_turn", usage });
}

/** `session/load` replays the stored conversation as session updates before it answers. */
function replayHistory() {
  update("user_message_chunk", { content: text("an earlier question") });
  update("agent_thought_chunk", { content: text("**Earlier**\nan earlier thought") });
  update("agent_message_chunk", { content: text("REPLAYED-HISTORY-REPLY") });
  update("tool_call", { ...toolFrame("call_history_1", TOOLS.execute), status: "completed", rawOutput: "replayed", content: [{ type: "content", content: text("replayed") }] });
}

function setConfigOption(id, params) {
  const { configId, value } = params ?? {};
  if (params?.sessionId !== sessionId) return fail(id, -32002, `Session not found: ${params?.sessionId}`);
  if (configId && process.env.MOCK_GEMINI_CONFIG_FAIL === configId) return fail(id, -32603, "Internal error", { details: "session state not found in the cache" });
  if (configId === "model") {
    if (!planModels.includes(value)) return fail(id, -32602, `Unknown model ID: ${value}`);
    config.model = process.env.MOCK_GEMINI_EFFECTIVE_MODEL && MODELS[process.env.MOCK_GEMINI_EFFECTIVE_MODEL] ? process.env.MOCK_GEMINI_EFFECTIVE_MODEL : value;
    // A level the new model does not have falls back to the model's highest
    if (!levelsOf(config.model).includes(config.level)) config.level = levelsOf(config.model).at(-1) ?? config.level;
  } else if (configId === "thought_level") {
    if (!levelsOf(config.model).includes(value)) return fail(id, -32602, `Thinking level "${value}" is not offered for model "${MODELS[config.model]?.name ?? config.model}"`);
    config.level = value;
  } else if (configId === "mode") {
    if (process.env.MOCK_GEMINI_MODE_LOCKED === "1" || !MODES.some((m) => m.value === value)) return fail(id, -32602, `Unknown mode: ${value}`);
    config.mode = value;
  } else {
    return fail(id, -32602, `Unknown config option: ${configId}`);
  }
  reply(id, { configOptions: configOptions() });
  update("config_option_update", { configOptions: configOptions() });
}

async function handle(msg) {
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingClient.get(msg.id);
    pendingClient.delete(msg.id);
    resolve?.(msg);
    return;
  }
  const { id, method, params } = msg;
  if (method !== "session/prompt") capture({ kind: "request", method, params });
  const answering = () => {
    if (process.env.MOCK_GEMINI_CAPTURE_ANSWERS === "1") capture({ kind: "answer", method });
  };
  if (method === "initialize") {
    await sleep(delayOf("MOCK_GEMINI_INIT_DELAY_MS"));
    answering();
    if (process.env.MOCK_GEMINI_INIT_FAIL === "1") return fail(id, -32603, "Internal error: session registry not found");
    return reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: process.env.MOCK_GEMINI_LOAD !== "unsupported",
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} },
        auth: { logout: {} },
        _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
      },
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.23" },
      authMethods: [{ id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" }],
    });
  }
  if (method === "session/new" || method === "session/load") {
    await sleep(delayOf("MOCK_GEMINI_SESSION_DELAY_MS"));
    if (process.env.MOCK_GEMINI_AUTH === "required") return fail(id, -32000, "Authentication required");
    if (method === "session/load" && process.env.MOCK_GEMINI_LOAD === "missing") return fail(id, -32002, `Session not found: ${params?.sessionId}`);
    if (method === "session/load" && process.env.MOCK_GEMINI_LOAD === "exit") process.exit(3);
    const append = params?._meta?.antigravity?.systemPrompt?.append;
    systemAppend = typeof append === "string" ? append : null;
    capture({ kind: "session", method, append: systemAppend, mcpServers: params?.mcpServers ?? null, cwd: params?.cwd ?? null });
    await startSessionServers(params?.mcpServers);
    if (method === "session/load") {
      sessionId = params.sessionId;
      replayHistory();
      await sleep(10);
    } else {
      sessionId = process.env.MOCK_GEMINI_SESSION_ID || `mock-agy-session-${process.pid}`;
    }
    answering();
    reply(id, { sessionId, ...sessionShape() });
    update("available_commands_update", { availableCommands: [{ name: "goal", description: "Run until the specified goal is completely finished." }, { name: "compact", description: "Compact the conversation now (summarize history to free up the context window)." }] });
    update("usage_update", { used: 0, size: 1_048_576 });
    return;
  }
  if (method === "session/set_config_option") return setConfigOption(id, params);
  if (method === "session/prompt") {
    if (process.env.MOCK_GEMINI_AUTH === "required") return fail(id, -32000, "Authentication required");
    if (params?.sessionId !== sessionId) return fail(id, -32002, `Session not found: ${params?.sessionId}`);
    return runPrompt(id, params);
  }
  if (method === "session/cancel") {
    if (activePrompt) {
      activePrompt.cancelled = true;
      activePrompt.wake?.();
    }
    return;
  }
  if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // Like the real connection, requests are handled concurrently: a cancel reaches a prompt that is still running
  void handle(msg);
});
rl.on("close", () => process.exit(0));
