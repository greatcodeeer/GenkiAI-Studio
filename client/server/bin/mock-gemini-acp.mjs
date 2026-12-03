#!/usr/bin/env node
/**
 * Gemini CLI ACP agent double (`gemini --acp`): ndjson JSON-RPC 2.0 over stdio with the message shapes of
 * Gemini CLI 0.72.0 (`packages/cli/src/acp/*`). GeminiAcpSession drives it through `spawnOverride`; a Studio smoke
 * can also put it on PATH as `gemini`. Like the CLI it reads its settings and its global context file from the user scope
 * of its home: `$GEMINI_CLI_HOME/.gemini/settings.json` and `$GEMINI_CLI_HOME/.gemini/GEMINI.md`.
 *
 * Environment knobs:
 *   MOCK_GEMINI_CAPTURE           jsonl evidence file (spawn argv / env / settings file / home entries, every request, permission outcomes)
 *   MOCK_GEMINI_INIT_DELAY_MS     delay before `initialize` answers
 *   MOCK_GEMINI_SESSION_DELAY_MS  delay before `session/new` / `session/load` answers
 *   MOCK_GEMINI_SESSION_ID        session id `session/new` returns
 *   MOCK_GEMINI_AUTH              required = session/new|load answer -32000; prompt = print the interactive sign-in
 *                                 prompt on stdout and never answer; prompt-stderr = the same on stderr
 *   MOCK_GEMINI_LOAD              missing = session/load fails (unknown session); default = replay a stored history
 *   MOCK_GEMINI_CAPTURE_ANSWERS   1 = also capture `{kind:"answer", method}` just before the `initialize` answer is written
 *                                 (frame order evidence: everything the client does after reading the answer comes later in the file)
 *   MOCK_GEMINI_EFFECTIVE_MODEL   model id `session/new` / `session/load` report as `currentModelId` (default: the `-m` value)
 *   MOCK_GEMINI_START_MCP         1 = start the settings' stdio MCP servers like the CLI: once before the `initialize` answer
 *                                 (process phase) and once before the `session/new` / `session/load` answer (session phase), both
 *                                 children of this process with the same env (inherited env without secret-looking names, then the
 *                                 server's own `env` with `${NAME}` / `${NAME:-default}` expanded from this process's env)
 *   MOCK_GEMINI_MCP_ASK_URL       test only: `GENKIAI_INTERNAL_ASK_URL` for those servers (the agent pins the CLI's own value to
 *                                 its callback socket, which a smoke without Studio cannot serve)
 *   MOCK_GEMINI_MCP_PHASE_FILE    test only: replaces the expanded `GENKIAI_ASK_USER_PHASE_FILE` of those servers (a marker path
 *                                 that cannot be created, so both starts skip the vouch claim)
 *
 * Prompt directives (anywhere in the prompt text):
 *   [mock:hold=N]            wait N ms before the turn ends (a cancel ends it early)
 *   [mock:tools]             one tool call of every kind (start + completion)
 *   [mock:ask]               a genkiai-ask-user ask call (registered as `ask_human`, as on a real Gemini seat) that stays open for the hold
 *   [mock:permission=KIND]   a built-in tool call of that kind that asks for permission
 *   [mock:permission-mcp=SERVER/TOOL]  an MCP tool call that asks for permission
 *   [mock:mcp-call=SERVER/TOOL {json}]  call TOOL on the session-phase SERVER (MOCK_GEMINI_START_MCP); the result text becomes a chunk
 *   [mock:fail=429|quota|500|401|403|auth]  the prompt answers a JSON-RPC error (an HTTP status is the error code)
 *   [mock:stop=REASON]       the prompt ends with that stop reason
 *   [mock:retry]             an API retry notice (the agent sends those as thought chunks)
 *   [mock:foreign]           a message chunk of another session in the middle of the turn
 *   [mock:silent]            never answer the prompt
 *   [mock:exit=N]            exit with code N in the middle of the turn
 */
import { spawn } from "node:child_process";
import { appendFileSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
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
const readFile = (path) => {
  try {
    return path ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
};
const argv = process.argv.slice(2);
const home = process.env.GEMINI_CLI_HOME ?? null;
const settingsPath = home ? `${home}/.gemini/settings.json` : null;
/** `<home>/.gemini` entries: a link ⇒ its target, else the entry kind. */
const homeEntries = () => {
  try {
    return Object.fromEntries(readdirSync(`${home}/.gemini`).map((name) => {
      const p = `${home}/.gemini/${name}`;
      const st = lstatSync(p);
      return [name, st.isSymbolicLink() ? { link: readlinkSync(p) } : { kind: st.isDirectory() ? "dir" : "file" }];
    }));
  } catch {
    return null;
  }
};
capture({
  kind: "spawn",
  argv,
  cwd: process.cwd(),
  env: {
    projectId: process.env.GENKIAI_PROJECT_ID ?? null,
    chatSeat: process.env.GENKIAI_CHAT_SEAT ?? null,
    turnKey: process.env.GENKIAI_TURN_KEY ?? null,
    noBrowser: process.env.NO_BROWSER ?? null,
    geminiCliHome: home,
    systemSettingsPath: process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? null,
    trustWorkspace: process.env.GEMINI_CLI_TRUST_WORKSPACE ?? null,
  },
  homeEntries: home ? homeEntries() : null,
  settings: (() => {
    try {
      return JSON.parse(readFile(settingsPath) ?? "null");
    } catch {
      return "unparseable";
    }
  })(),
  // The seat instructions: the global context file of the home (the CLI puts it into the system instruction)
  context: home ? readFile(`${home}/.gemini/GEMINI.md`) : null,
});

// ─── settings MCP servers (MOCK_GEMINI_START_MCP) ───────────────────────────────
/** The CLI's name patterns for inherited env it never passes to an MCP server (`GEMINI_CLI_*` always passes). */
const REDACTED_NAME = [/TOKEN/i, /SECRET/i, /PASSWORD/i, /PASSWD/i, /KEY/i, /AUTH/i, /CREDENTIAL/i, /CREDS/i, /PRIVATE/i, /CERT/i];
const expandEnv = (value) =>
  String(value).replace(/\$(?:(\w+)|{([^}]+?)(?::-([^}]*))?})/g, (_m, a, b, dflt) => {
    const v = process.env[a || b];
    return v !== undefined && (v !== "" || dflt === undefined) ? v : (dflt ?? "");
  });
const mcpChildren = [];
/** phase → server name → connection. */
const mcpConnections = { process: new Map(), session: new Map() };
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
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = seq++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  return { request, notify };
}
async function startSettingsServers(phase) {
  if (process.env.MOCK_GEMINI_START_MCP !== "1") return;
  let servers = {};
  try {
    servers = JSON.parse(readFile(settingsPath) ?? "{}").mcpServers ?? {};
  } catch {
    servers = {};
  }
  await Promise.all(Object.entries(servers).filter(([, e]) => e?.command).map(async ([name, entry]) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GEMINI_CLI_") || !REDACTED_NAME.some((r) => r.test(k))));
    for (const [k, v] of Object.entries(entry.env ?? {})) env[k] = expandEnv(v);
    if (process.env.MOCK_GEMINI_MCP_ASK_URL) env.GENKIAI_INTERNAL_ASK_URL = process.env.MOCK_GEMINI_MCP_ASK_URL;
    if (process.env.MOCK_GEMINI_MCP_PHASE_FILE && env.GENKIAI_ASK_USER_PHASE_FILE) env.GENKIAI_ASK_USER_PHASE_FILE = process.env.MOCK_GEMINI_MCP_PHASE_FILE;
    const child = spawn(entry.command, entry.args ?? [], { env, stdio: ["pipe", "pipe", "pipe"] });
    mcpChildren.push(child);
    child.on("error", () => {});
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", () => capture({ kind: "mcp-exit", phase, name, stderr: stderr.slice(0, 2000) }));
    capture({ kind: "mcp-start", phase, name, childPid: child.pid });
    const conn = connectMcp(child);
    const init = await Promise.race([conn.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock-gemini", version: "0.72.0" } }), sleep(15_000).then(() => null)]);
    if (!init) return capture({ kind: "mcp-timeout", phase, name, stderr: stderr.slice(0, 2000) });
    conn.notify("notifications/initialized");
    mcpConnections[phase].set(name, conn);
    capture({ kind: "mcp-ready", phase, name, stderr: stderr.slice(0, 2000) });
  }));
}

let sessionId = null;
let requestSeq = 0; // the agent numbers its own requests from 0
const pendingClient = new Map();
let activePrompt = null;
let callSeq = 0;

const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const text = (value) => ({ type: "text", text: value });
const chunk = (value) => update("agent_message_chunk", { content: text(value) });
const thought = (value) => update("agent_thought_chunk", { content: text(value) });
/** The CLI's call id: `<tool>__<raw id>`; without an id from the API the raw id is `<tool>_<ms>_<n>`. */
const callId = (tool) => `${tool}__${tool}_${Date.now()}_${callSeq++}`;
const requestClient = (method, params) =>
  new Promise((resolve) => {
    const id = requestSeq++;
    pendingClient.set(id, resolve);
    send({ id, method, params });
  });

async function runTool(id, kind, title, extra = {}) {
  update("tool_call", { toolCallId: id, status: "in_progress", title, content: [], locations: extra.locations ?? [], kind });
  await sleep(5);
  update("tool_call_update", { toolCallId: id, status: extra.failed ? "failed" : "completed", title, content: [{ type: "content", content: text(extra.output ?? `${title} done`) }], locations: extra.locations ?? [], kind });
}

async function askPermission(id, kind, title, mcp) {
  const toolCall = {
    toolCallId: id,
    status: "pending",
    title,
    content: [],
    locations: [],
    kind,
    ...(mcp ? { _meta: { "gemini-cli": { mcp: { server_name: mcp.server, tool_name: mcp.tool } } } } : {}),
  };
  update("tool_call", toolCall);
  const options = [
    ...(mcp
      ? [
          { optionId: "proceed_always_server", name: `Allow all "${mcp.server}" server tools for this session`, kind: "allow_always" },
          { optionId: "proceed_always_tool", name: `Allow tool "${mcp.tool}" for this session`, kind: "allow_always" },
        ]
      : [{ optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" }]),
    { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
    { optionId: "cancel", name: "Reject", kind: "reject_once" },
  ];
  const answer = await requestClient("session/request_permission", { sessionId, options, toolCall });
  const outcome = answer?.result?.outcome ?? null;
  const chosen = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
  capture({ kind: "permission", toolCallId: id, toolKind: kind, mcp: mcp ?? null, chosen });
  const allowed = typeof chosen === "string" && chosen.startsWith("proceed");
  update("tool_call_update", {
    toolCallId: id,
    status: allowed ? "completed" : "failed",
    content: [{ type: "content", content: text(allowed ? `${title} done` : `Tool "${title}" was canceled by the user.`) }],
    kind,
  });
  return chosen;
}

async function runPrompt(id, params) {
  const prompt = Array.isArray(params?.prompt) ? params.prompt.map((block) => block?.text ?? "").join("") : "";
  capture({ kind: "request", method: "session/prompt", params, prompt });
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
  const usage = { inputTokens: 120, outputTokens: 30, cachedReadTokens: 20, totalTokens: 150 };
  const done = (stopReason) => finish({ stopReason, usage, _meta: { quota: { token_count: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens }, model_usage: [] } } });

  if (prompt.includes("[mock:silent]")) return;
  const failure = prompt.match(/\[mock:fail=([a-z0-9]+)\]/);
  if (failure) {
    if (activePrompt === state) activePrompt = null;
    if (failure[1] === "429") return fail(id, 429, "Rate limit exceeded. Try again later.");
    if (failure[1] === "401") return fail(id, 401, '{"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}');
    if (failure[1] === "403") return fail(id, 403, '{"error":{"code":403,"message":"Permission denied.","status":"PERMISSION_DENIED"}}');
    if (failure[1] === "quota") return fail(id, 500, "You have exhausted your daily quota on this model.");
    if (failure[1] === "auth") return fail(id, -32000, "Authentication required.");
    return fail(id, Number(failure[1]) || 500, "Unknown stream execution error.");
  }
  thought("**Planning**\nworking out the answer");
  if (prompt.includes("[mock:retry]")) thought("[Retry 1/3] fetch failed. Retrying in 2s...");
  if (prompt.includes("[mock:foreign]")) send({ method: "session/update", params: { sessionId: "another-session", update: { sessionUpdate: "agent_message_chunk", content: text("FOREIGN-SESSION-TEXT") } } });
  if (prompt.includes("[mock:tools]")) {
    await runTool(callId("run_shell_command"), "execute", "ls -la");
    await runTool(callId("replace"), "edit", "src/app.ts: a => b", { locations: [{ path: "/work/src/app.ts" }] });
    await runTool(callId("read_file"), "read", "README.md", { locations: [{ path: "/work/README.md" }] });
    await runTool(callId("grep_search"), "search", "TODO");
    await runTool(callId("web_fetch"), "fetch", "https://example.com/doc");
    await runTool(callId("mcp_genkiai-ask-user_context"), "other", "context (genkiai-ask-user MCP Server)");
    await runTool(callId("mcp_my_server_do_it"), "other", "do_it (my_server MCP Server)");
    await runTool(callId("update_topic"), "other", "Update topic");
    // An id the API supplied: the tool name is still the part before the first `__`
    await runTool("google_web_search__function-call-7", "search", "gemini acp protocol");
    // No recognisable tool name: the ACP kind decides
    await runTool("opaque-call-1", "delete", "remove build/", { failed: true, output: "permission denied" });
  }
  if (prompt.includes("[mock:ask]")) {
    const ask = callId("mcp_genkiai-ask-user_ask_human");
    update("tool_call", { toolCallId: ask, status: "in_progress", title: "ask_human (genkiai-ask-user MCP Server)", content: [], locations: [], kind: "other" });
    await hold(Number(prompt.match(/\[mock:hold=(\d+)\]/)?.[1] ?? 200));
    update("tool_call_update", { toolCallId: ask, status: state.cancelled ? "failed" : "completed", content: [{ type: "content", content: text("the human answered") }], kind: "other" });
  }
  for (const m of prompt.matchAll(/\[mock:permission=([a-z_]+)\]/g)) {
    const tool = { execute: "run_shell_command", edit: "replace", read: "read_file", search: "grep_search", fetch: "web_fetch", delete: "delete_file", move: "move_file", other: "odd_tool" }[m[1]] ?? "odd_tool";
    chunk(`permission:${m[1]}:${await askPermission(callId(tool), m[1], `${tool} call`, null)}\n`);
  }
  for (const m of prompt.matchAll(/\[mock:permission-mcp=([^/\]]+)\/([^\]]+)\]/g)) {
    chunk(`permission-mcp:${m[2]}:${await askPermission(callId(`mcp_${m[1]}_${m[2]}`), "other", `${m[2]} (${m[1]} MCP Server)`, { server: m[1], tool: m[2] })}\n`);
  }
  for (const m of prompt.matchAll(/\[mock:mcp-call=([^/\]]+)\/(\w+) (\{[^\]]*\})\]/g)) {
    const conn = mcpConnections.session.get(m[1]);
    const out = conn ? await conn.request("tools/call", { name: m[2], arguments: JSON.parse(m[3]) }) : null;
    const resultText = (out?.result?.content ?? []).map((c) => c?.text ?? "").join("\n");
    await runTool(callId(`mcp_${m[1]}_${m[2]}`), "other", `${m[2]} (${m[1]} MCP Server)`, { output: resultText || "no session-phase server" });
    chunk(`mcp-call:${m[2]}:${resultText}\n`);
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
  update("usage_update", { used: usage.inputTokens + usage.outputTokens, size: 1_048_576 });
  done(prompt.match(/\[mock:stop=([a-z_]+)\]/)?.[1] ?? "end_turn");
}

/** `session/load` replays the stored conversation as session updates before it answers. */
function replayHistory() {
  update("user_message_chunk", { content: text("an earlier question") });
  update("agent_thought_chunk", { content: text("**Earlier**\nan earlier thought") });
  update("agent_message_chunk", { content: text("REPLAYED-HISTORY-REPLY") });
  update("tool_call", { toolCallId: "run_shell_command__history-1", status: "completed", title: "echo replayed", content: [{ type: "content", content: text("replayed") }], kind: "execute" });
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
  if (method === "initialize") {
    if (process.env.MOCK_GEMINI_AUTH === "prompt" || process.env.MOCK_GEMINI_AUTH === "prompt-stderr") {
      // What `authWithUserCode` writes to the terminal; the answer to `initialize` never comes
      const out = process.env.MOCK_GEMINI_AUTH === "prompt" ? process.stdout : process.stderr;
      out.write("Please visit the following URL to authorize the application:\n\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=mock\n\nEnter the authorization code: ");
      if (process.env.MOCK_GEMINI_AUTH === "prompt") out.write("\n");
      return;
    }
    await sleep(delayOf("MOCK_GEMINI_INIT_DELAY_MS"));
    await startSettingsServers("process");
    if (process.env.MOCK_GEMINI_CAPTURE_ANSWERS === "1") capture({ kind: "answer", method });
    return reply(id, {
      protocolVersion: 1,
      authMethods: [{ id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" }],
      agentInfo: { name: "gemini-cli", title: "Gemini CLI", version: "0.72.0" },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true } },
    });
  }
  if (method === "session/new" || method === "session/load") {
    await sleep(delayOf("MOCK_GEMINI_SESSION_DELAY_MS"));
    if (process.env.MOCK_GEMINI_AUTH === "required") return fail(id, -32000, "Authentication required.");
    await startSettingsServers("session");
    const session = { modes: { availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }], currentModeId: argv.includes("yolo") ? "yolo" : "default" }, models: { availableModels: [], currentModelId: process.env.MOCK_GEMINI_EFFECTIVE_MODEL || (argv[argv.indexOf("-m") + 1] ?? "auto") } };
    if (method === "session/load") {
      if (process.env.MOCK_GEMINI_LOAD === "missing") return fail(id, -32603, "Internal error", { details: `Invalid session identifier "${params?.sessionId}".` });
      sessionId = params.sessionId;
      replayHistory();
      await sleep(10);
      return reply(id, session);
    }
    sessionId = process.env.MOCK_GEMINI_SESSION_ID || `mock-gemini-session-${process.pid}`;
    return reply(id, { sessionId, ...session });
  }
  if (method === "session/prompt") return runPrompt(id, params);
  if (method === "session/cancel") {
    if (activePrompt) {
      activePrompt.cancelled = true;
      activePrompt.wake?.();
    }
    return;
  }
  if (id !== undefined) fail(id, -32601, `"Method not found": ${method}`, { method });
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
