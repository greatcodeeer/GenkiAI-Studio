/**
 * GeminiAcpSession — Gemini CLI in ACP mode (`gemini --acp`, ndjson JSON-RPC 2.0 over stdio) exposed through the same
 * EngineSession contract as the Claude stream and the Codex app-server.
 *
 * One Gemini process owns one ACP session per Studio seat. Assistant chunks, tool activity and token usage flow into the
 * existing callbacks; the genkiai-ask-user MCP server keeps ask / gate cards identical across providers.
 *
 * Every process runs in its own Gemini home ("seat home"): the seat's temp config directory (seat-files.ts) is the
 * process's `GEMINI_CLI_HOME`. Studio writes the two files it owns there; the agent links the account's state into it
 * (credentials, installation id, project registry, session storage `tmp/` and `history/`; client/agent/src/gemini-seat-home.ts)
 * and sets `GEMINI_CLI_HOME` (spawn tag `geminiHome`). The CLI skips a system-scope settings file that is not root-owned,
 * so the user scope of the seat home is the one per-process layer. Sessions land in the account home through the
 * `tmp/` link: a session made in one seat home loads in the next one.
 *  - `.gemini/settings.json` (user scope): the switches a headless seat needs (Google login, no auto update, no usage
 *    statistics / telemetry, no IDE mode, no sandbox relaunch, no folder-trust gate, no hooks, no plan mode, no project
 *    `.env`) and the host MCP servers (the config builder's host set, `HOST_MCP_SERVERS`). ACP `session/new` builds a
 *    server config from `{command, args, env}` only, so the tool-call timeout (10 minutes by default in the CLI, far below a human answering an ask card), `trust` and the tool allow-list
 *    can only be given through settings. Every other MCP server goes through `session/new`.
 *  - `.gemini/GEMINI.md`: the Studio system prompt. The CLI reads the context file of its home into the system instruction
 *    of every request (rebuilt by each process, so a loaded session gets it as well); ACP has no system-prompt parameter.
 * Nothing is written into the project directory or the account home. A trusted workspace's own `.gemini/settings.json`
 * would be merged over the seat home's settings (it could replace a host MCP server's command), so the agent refuses to
 * start a Gemini seat in a project that has a `.gemini` entry (client/agent/src/gemini-seat-home.ts `geminiWorkspaceRefusal`).
 */
import { resolve, sep } from "node:path";
import { GEMINI_MODELS } from "@genkiai-studio/shared/models";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import type { RunUsage } from "@genkiai-studio/shared/types";
import { agentKilledBy } from "../agent-client/child.js";
import { guardChildStdin } from "../child-stdin.js";
import { activeAccountRef, registerLiveSeat, unregisterLiveSeat } from "../cli-credentials.js";
import { logCliUsageLimitRejection } from "../cli-usage.js";
import { lookupKillIntent } from "../kill-intent.js";
import { createLogger, type Span } from "../log.js";
import { noteTokenUsage } from "../token-ledger.js";
import { AttachedSeat, PausedBudgets, type SeatReplay } from "./attached-seat.js";
import { ASK_USER_MCP_HINT, BG_TASK_DISCIPLINE } from "./cli-constants.js";
import { pinnedSpawnTag, readySlowMs, resumeLogFields, treeSnapshot, deepestProcess, PROCESS_TREE_DISPLAY_LIMIT, summarizeToolInput, type CancelFacts, type CancelReason, type CliStreamCallbacks, type CliStreamOptions, type EngineSession, watchCancelClose } from "./cli-session.js";
import { CONTEXT_BUDGET_PROMPT } from "./context-budget.js";
import { killTenant, makeResumable, tenantSpawn, type TenantChild, type TenantPipedChild } from "./exec.js";
import { signalOfExit } from "./exit-incident.js";
import { ROUTINE_CANCEL_REASONS } from "./routine.js";
import type { SeatJournal } from "./seat-journal.js";
import { prepareSeatSpawn, SeatFileSet, seatEnvPaths, seatMachinePaths, type SeatFile, type SeatSpawnPaths } from "./seat-files.js";
import { hostMcpServerNames } from "./mcp-config.js";
import { DEFAULT_WATCHDOG_EXTEND_MS, WatchdogHold } from "./watchdog-hold.js";

const log = createLogger("gemini-acp");

/** Bare name: the agent resolves it to an absolute path on the worker machine. */
const GEMINI_BIN = "gemini";
const DEFAULT_GEMINI_MODEL = GEMINI_MODELS[0]?.id ?? "gemini-3.1-pro-preview";

const DEFAULT_IDLE_TIMEOUT_MS = 45 * 60 * 1000;
const CANCEL_GRACE_MS = 1000;
/** `initialize` / `session/new` / `session/load` must answer within this. The CLI waits up to 5 minutes for a Google
 *  sign-in it cannot complete in a seat; the bound is longer so that its own `-32000` answer arrives first. */
const HANDSHAKE_TIMEOUT_MS = 6 * 60 * 1000;
/** Test seam for the smokes (read at every handshake); production does not set it. */
const handshakeTimeoutMs = (): number => Number(process.env["STUDIO_GEMINI_HANDSHAKE_MS"] ?? "") || HANDSHAKE_TIMEOUT_MS;
/** A reattached process may still answer requests of the previous Studio process: new request ids start here. */
const ADOPTED_REQUEST_SEQ_BASE = 1_000_000;
const ACP_PROTOCOL_VERSION = 1;
/** JSON-RPC error code the agent answers when `refreshAuth` fails (`RequestError.authRequired`). */
const ACP_AUTH_REQUIRED = -32000;
/** MCP tool-call timeout for the host servers: the largest value a Node timer takes (about 24.8 days). */
const HOST_MCP_TIMEOUT_MS = 2_147_483_647;
const ASK_USER_SERVER = "genkiai-ask-user";
/**
 * In ACP mode the CLI excludes every tool whose own name is `ask_user`, MCP tools included (bundle `gemini-WZWZZYPL.js:9081-9083`
 * `if (!interactive || isAcpMode) extraExcludes.push(ASK_USER_TOOL_NAME)`, matched against an MCP tool's server-side name in
 * `chunk-CP2ZRJOD.js:335874-335883` `isActiveTool`). The ask-user server of a Gemini seat registers the tool under this
 * name instead (env `GENKIAI_ASK_USER_TOOL_NAME`); `geminiToolName` maps it back to `mcp__genkiai-ask-user__ask_user`.
 */
export const GEMINI_ASK_USER_ALIAS = "ask_human";
/** Login the seat settings select: v1 runs Gemini seats on the bound Google account only. */
const SEAT_AUTH_TYPE = "oauth-personal";

/**
 * Text the CLI prints when it wants an interactive Google sign-in (`authWithUserCode` on stdout, the browser flow as
 * feedback). A seat cannot answer it: stdin is the JSON-RPC stream. Seeing it during the handshake fails the handshake
 * as a credential failure instead of waiting for the CLI's own timeout.
 */
const AUTH_PROMPT_RE = /Please visit the following URL to authorize the application|Enter the authorization code|accounts\.google\.com\/o\/oauth2|Attempting to open authentication page|Waiting for authentication/i;
/** Quota / rate-limit wording of the Gemini API and the CLI (HTTP 429, gRPC RESOURCE_EXHAUSTED, quota messages). */
const QUOTA_RE = /\b429\b|RESOURCE[_ ]EXHAUSTED|\bquota\b|rate limit|too many requests|exhausted your (?:daily |current )?(?:capacity|quota)/i;
const RETRY_NOTICE_RE = /^\[Retry \d+\/\d+\]|^_\[Stream interrupted/;

type CallbackKey = keyof CliStreamCallbacks;
type JsonObject = Record<string, unknown>;
type GeminiKilledBy = "cancel" | "initialization_error" | "process_error" | "watchdog";

type GeminiAcpOptions = CliStreamOptions & {
  projectId: string;
  currentTurnId: () => string | null;
  /**
   * The vouch hold of this seat's `GENKIAI_TURN_KEY` (chat / scheduled-task seats; vouch-credential.ts "扣住"). The CLI starts
   * every settings-defined MCP server twice per process: for the process config in `initialize`
   * (bundle `gemini-WZWZZYPL.js:18743`, awaited in ACP mode: `chunk-CP2ZRJOD.js:401115-401127`) and for the session config in
   * `session/new` / `session/load` (`gemini-WZWZZYPL.js:18448` / `18536`). `hold()` runs before each spawn, `open()` after
   * `initialize` answered and before the session request. The ask-user server tells the two starts apart itself (the phase
   * marker, `ASK_USER_PHASE_FILE`): the process-phase start never claims, the session-phase start claims. The hold covers a
   * start that mistakes its phase: a claim before `open()` gets `vouch_held`; after `open()` the first claim gets the secret.
   * A handshake that fails before `open()` leaves the key held (lease release clears it).
   * `seal()` runs once the session request has settled (answer or failure) and before any `session/prompt`: the session-phase
   * server claims before it connects, inside that request, so a normal claim is in. After the seal a key without a secret
   * answers every claim `vouch_held` (both starts skipped, a claim still in flight, a later process of the model), and a
   * later `hold()` / `open()` does not reopen it. An adopted process is sealed at once: its servers ran under an earlier Studio.
   */
  vouchGate?: { hold(): void; open(): void; seal(): void };
  /**
   * The company Library directory (Studio view, `cfg.libraryRoot`). It is never mounted as an include directory: the CLI reads every
   * `GEMINI.md` of an include root into the first request and no setting turns that off (`setGeminiMdFilename` keeps the default
   * name next to any configured one), so a Library upload would become instructions in every project. An add-dir at or under
   * it is dropped. When the workspace does not reach the dropped directory (not under the cwd or a mounted add-dir), the seat
   * instructions say how to reach the Library instead (`GEMINI_LIBRARY_NOTE`).
   */
  libraryDir?: string | null;
};

/** The agent answered a JSON-RPC error. `rpcCode` is the ACP error code; for a failed prompt it is the HTTP status. */
class RequestRejected extends Error {
  constructor(
    message: string,
    readonly rpcCode: number | null,
    readonly detail: string,
  ) {
    super(message);
  }
}
class RequestNotSent extends Error {}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface PendingTurn {
  resolve: (out: { text: string; sessionId?: string; usage?: RunUsage }) => void;
  reject: (err: Error) => void;
  text: string;
  /** performance.now() at dispatch (same clock as spawnedAt): a failed turn reports `turnMs`. */
  startedAt: number;
}

interface TrackedTool {
  name: string;
  human: boolean;
  /** `onToolResult` was delivered. */
  done: boolean;
}

/** Tools that wait for a human (same list as cli-session.ts): the idle watchdog is exempt while one is open. */
function isHumanWaitTool(name: string): boolean {
  return (
    name.includes("ask_user") ||
    name.includes("phase_gate") ||
    name.includes("staff_link_projects") ||
    name.includes("staff_unlink_project") ||
    name.includes("staff_create_project")
  );
}

function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const isObject = (v: unknown): v is JsonObject => !!v && typeof v === "object" && !Array.isArray(v);

/** `{code, message, data}` of a JSON-RPC error → one line. An internal error carries its real text in `data.details`. */
function rpcErrorText(error: unknown): string {
  if (!isObject(error)) return messageOf(error);
  const message = typeof error["message"] === "string" ? error["message"] : "";
  const data = error["data"];
  const details = isObject(data) && typeof data["details"] === "string" ? data["details"] : typeof data === "string" ? data : "";
  return [message, details].filter(Boolean).join(": ") || messageOf(error);
}

// ─── Seat home settings ──────────────────────────────────────────────────────

interface McpEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  type: string | null;
  headers: Record<string, string>;
}

/** The servers of a rendered `--mcp-config` (`engine/mcp-config.ts`); a malformed entry is dropped. Not JSON ⇒ null. */
export function readMcpServers(mcpConfig: string | undefined): Record<string, McpEntry> | null {
  if (!mcpConfig) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(mcpConfig);
  } catch {
    return null;
  }
  const servers = isObject(parsed) && isObject(parsed["mcpServers"]) ? parsed["mcpServers"] : null;
  if (!servers) return null;
  const strings = (v: unknown): Record<string, string> =>
    isObject(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
  const out: Record<string, McpEntry> = {};
  for (const [name, raw] of Object.entries(servers)) {
    if (!isObject(raw)) continue;
    const url = typeof raw["url"] === "string" && raw["url"] ? raw["url"] : null;
    const args = Array.isArray(raw["args"]) && raw["args"].every((a): a is string => typeof a === "string") ? [...raw["args"]] : [];
    const command = typeof raw["command"] === "string" ? raw["command"] : "";
    if (!url && (!command || args.some((a) => !a))) continue;
    out[name] = { command, args, env: strings(raw["env"]), url, type: typeof raw["type"] === "string" ? raw["type"] : null, headers: strings(raw["headers"]) };
  }
  return out;
}

/**
 * Host MCP servers of a Gemini seat: the names the config builder made from the ask-user script (engine/mcp-config.ts
 * `hostMcpServerNames`; Gemini seats render the engine variant). Only these get the Studio env, `trust`, read-only admission
 * and the host-tool permission answer. A name prefix grants nothing: a custom or private entry called `genkiai-…` is not in the set.
 */
const HOST_MCP_SERVERS: ReadonlySet<string> = hostMcpServerNames("engine");

/**
 * Environment the ask-user MCP child reads. The CLI strips names that look like credentials (`*KEY*`, `*TOKEN*` …) from the
 * environment every MCP child inherits, but sets the values of a server's own `env` as given (`chunk-CP2ZRJOD.js:392158-392184`).
 * The host server's entry names these as `${NAME}` references, which the CLI expands from its own environment when it
 * loads the settings: the values never touch the disk, and no other MCP server receives the session / turn keys.
 */
const HOST_MCP_ENV = [
  "GENKIAI_SESSION_KEY",
  "GENKIAI_INTERNAL_ASK_URL",
  "GENKIAI_TURN_KEY",
  "GENKIAI_SEAT_TOKEN",
  "GENKIAI_PROJECT_ID",
  "GENKIAI_PROJECT_IS_MAIN",
  "GENKIAI_ENGINE_CONTEXT",
  "GENKIAI_CHAT_SEAT",
  "GENKIAI_CHAT_CONTEXT",
];

/** Built-in tools a read-only seat does not get at all (the permission policy below rejects them as well). */
const READ_ONLY_EXCLUDED_TOOLS = ["run_shell_command", "write_file", "replace"];

/** Host MCP env names whose value the CLI process may lack: the exec seam mints the seat token, the agent pins the ask URL. */
const HOST_MCP_ENV_INFRA: ReadonlySet<string> = new Set(["GENKIAI_SEAT_TOKEN", "GENKIAI_INTERNAL_ASK_URL"]);

/**
 * The `env` of a host server entry: the rendered entry's own values, then a reference for every name of `HOST_MCP_ENV` the
 * seat sets (`present`) and for the two the exec seam and the agent add (empty when absent), then the ask tool alias for
 * `genkiai-ask-user`.
 */
export function hostServerEnv(name: string, entry: McpEntry, present: ReadonlySet<string>): Record<string, string> {
  const env: Record<string, string> = { ...entry.env };
  for (const key of HOST_MCP_ENV) {
    if (HOST_MCP_ENV_INFRA.has(key)) env[key] = `\${${key}:-}`;
    else if (present.has(key)) env[key] = `\${${key}}`;
  }
  if (name === ASK_USER_SERVER) env["GENKIAI_ASK_USER_TOOL_NAME"] = GEMINI_ASK_USER_ALIAS;
  return env;
}

export interface GeminiSeatSettingsInput {
  /** Host MCP servers by name (command / args / env from the rendered config). */
  hostServers: Record<string, McpEntry>;
  /** `HOST_MCP_ENV` names this seat sets (the host servers get a `${NAME}` reference for each). */
  hostEnvNames: ReadonlySet<string>;
  /** Tools of `genkiai-ask-user` this seat exposes. */
  askUserTools: readonly string[];
  readOnly: boolean;
  /** Workspace directories that cannot be given as `--include-directories` (the flag splits on commas). */
  includeDirectories: readonly string[];
}

/**
 * The phase marker of the ask-user server (`client/agent/bin/ask-user-server.mjs` "phase"). The CLI starts a settings server
 * twice per process with the same environment, so the server tells the two starts apart by a file: the first start creates
 * `<marker>.<CLI pid>` and never claims the vouch secret, the second finds it and claims. The CLI expands `${GEMINI_CLI_HOME}`
 * (always passed to MCP servers, `chunk-CP2ZRJOD.js:268651`) to this process's seat home, so both starts get the same absolute
 * path, and the marker goes away with the seat home.
 */
const ASK_USER_PHASE_ENV = "GENKIAI_ASK_USER_PHASE_FILE";
const ASK_USER_PHASE_FILE = "${GEMINI_CLI_HOME}/.gemini/genkiai-ask-user-phase";

/**
 * The seat home's settings file (`<seat home>/.gemini/settings.json`, user scope). Key names are those of the CLI's settings
 * schema (0.72.0). The CLI expands `$NAME` / `${NAME}` in every settings string: only the host server env uses that on purpose.
 */
export function geminiSeatSettings(input: GeminiSeatSettingsInput): string {
  const mcpServers: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(input.hostServers)) {
    mcpServers[name] = {
      command: entry.command,
      args: entry.args,
      env: { ...hostServerEnv(name, entry, input.hostEnvNames), ...(name === ASK_USER_SERVER ? { [ASK_USER_PHASE_ENV]: ASK_USER_PHASE_FILE } : {}) },
      // These tools are Studio's own human approval loop: no second confirmation, and no 10-minute cap on the answer
      timeout: HOST_MCP_TIMEOUT_MS,
      trust: true,
      ...(name === ASK_USER_SERVER ? { includeTools: input.askUserTools.map(geminiMcpToolName) } : {}),
    };
  }
  return JSON.stringify(
    {
      general: {
        enableAutoUpdate: false,
        enableAutoUpdateNotification: false,
        // Plan mode waits for a human to approve leaving it
        plan: { enabled: false },
        checkpointing: { enabled: false },
      },
      privacy: { usageStatisticsEnabled: false },
      telemetry: { enabled: false },
      ide: { enabled: false, hasSeenNudge: true },
      // Known limit: a Gemini seat has no equivalent of the Claude seat's `seatDataDirDeny`. Where the Studio data directory
      // lies inside the workspace (the main project on a source-layout host), the file tools can read it. An ignore file
      // named in these settings (`context.fileFiltering.customIgnoreFilePaths`) does not stop `read_file` or `glob`
      // (checked on CLI 0.72.0), so no setting here closes it.
      tools: { sandbox: false, ...(input.readOnly ? { exclude: READ_ONLY_EXCLUDED_TOOLS } : {}) },
      security: {
        auth: { selectedType: SEAT_AUTH_TYPE },
        toolSandboxing: false,
        // Folder trust off = every folder trusted: stdio MCP servers, the approval mode and context files all need a trusted
        // folder (the spawn env adds `GEMINI_CLI_TRUST_WORKSPACE=true`, which the CLI checks first)
        folderTrust: { enabled: false },
      },
      hooksConfig: { enabled: false },
      // A project `.env` (cwd or any parent) does not enter the CLI's environment. The CLI has no `--ignore-env` flag (its
      // argument parser is strict), only this setting; it skips plain `.env` files, not `.gemini/.env`, which the agent
      // refuses instead (client/agent/src/gemini-seat-home.ts `geminiWorkspaceRefusal`)
      advanced: { ignoreLocalEnv: true },
      experimental: { autoMemory: false },
      ...(input.includeDirectories.length ? { context: { includeDirectories: [...input.includeDirectories] } } : {}),
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
    },
    null,
    2,
  );
}

/** Seat instructions when the Library directory was not mounted (see `libraryDir`). */
const GEMINI_LIBRARY_NOTE = `## Company Library in this runtime
The company Library directory is outside this seat's workspace. The file tools (\`read_file\`, \`glob\`, \`grep_search\`, \`read_many_files\`) refuse paths in it. A seat with a shell reads it with shell commands (\`ls\`, \`cat\`, \`grep\`). A read-only seat cannot read it: say so instead of guessing its contents.`;

/** The CLI names tools its own way; the Studio prompt and the skills name them the Claude way. */
const GEMINI_TOOL_NAMES_HINT = `## Tool names in this runtime
Instructions and skills name tools the Claude way. In this runtime the same tools are:
- \`mcp__<server>__<tool>\` → \`mcp_<server>_<tool>\` (for example \`mcp__genkiai-ask-user__phase_gate\` is \`mcp_genkiai-ask-user_phase_gate\`); the one exception: \`mcp__genkiai-ask-user__ask_user\` is \`mcp_genkiai-ask-user_${GEMINI_ASK_USER_ALIAS}\`
- \`Bash\` → \`run_shell_command\`, \`Read\` → \`read_file\`, \`Edit\` / \`Write\` → \`replace\` / \`write_file\`, \`Grep\` → \`grep_search\`, \`Glob\` → \`glob\`, \`WebFetch\` → \`web_fetch\`, \`WebSearch\` → \`google_web_search\``;

// ─── Tool names ──────────────────────────────────────────────────────────────

/** Server-side name of an ask-user tool for a Gemini seat (`ask_user` ⇒ the alias, everything else unchanged). */
function geminiMcpToolName(tool: string): string {
  return tool === "ask_user" ? GEMINI_ASK_USER_ALIAS : tool;
}

/** The CLI rewrites every character outside this set to `_` when it registers an MCP tool (`generateValidName`). */
const mcpNamePart = (s: string): string => s.replace(/[^a-zA-Z0-9_\-.:]/g, "_");

/**
 * Registry name of the tool behind a tool call id. ACP updates carry a display title but no tool name; the CLI builds the
 * id as `<tool name>__<raw id>` (core `Turn.handlePendingFunctionCall`), and the raw id it synthesises is `<tool name>_<ms>_<n>`.
 */
export function geminiToolOfCallId(toolCallId: string): string | null {
  const synthesised = /^(.+)__\1_\d+_\d+$/.exec(toolCallId);
  if (synthesised) return synthesised[1] ?? null;
  const at = toolCallId.indexOf("__");
  return at > 0 ? toolCallId.slice(0, at) : null;
}

const BUILTIN_TOOL_NAMES: Readonly<Record<string, string>> = {
  run_shell_command: "Bash",
  replace: "Edit",
  write_file: "Edit",
  read_file: "Read",
  read_many_files: "Read",
  grep_search: "Grep",
  glob: "Glob",
  list_directory: "Glob",
  web_fetch: "WebFetch",
  google_web_search: "WebSearch",
  write_todos: "TodoWrite",
  invoke_agent: "Agent",
};
/** Narration tools: like thoughts, they are not tool activity. */
const SILENT_TOOLS: ReadonlySet<string> = new Set(["update_topic", "complete_task"]);
const KIND_TOOL_NAMES: Readonly<Record<string, string>> = { execute: "Bash", edit: "Edit", delete: "Edit", move: "Edit", read: "Read", search: "Grep", fetch: "WebFetch" };

/**
 * Claude-style name of a tool call: `mcp__<server>__<tool>` for MCP tools (server matched against the names this seat
 * passed, longest first: a server name may contain `_`), the built-in table, then the ACP tool kind. `null` = not shown.
 */
export function geminiToolName(tool: { toolCallId: string; kind?: string | null; title?: string | null; mcp?: { server: string; tool: string } | null }, mcpServers: readonly string[]): string | null {
  const name = registeredToolName(tool, mcpServers);
  // The ask alias is `ask_user` everywhere else (ask state, transcript, permission policy)
  return name === `mcp__${ASK_USER_SERVER}__${GEMINI_ASK_USER_ALIAS}` ? `mcp__${ASK_USER_SERVER}__ask_user` : name;
}

function registeredToolName(tool: { toolCallId: string; kind?: string | null; title?: string | null; mcp?: { server: string; tool: string } | null }, mcpServers: readonly string[]): string | null {
  if (tool.mcp) return `mcp__${tool.mcp.server}__${tool.mcp.tool}`;
  const registered = geminiToolOfCallId(tool.toolCallId);
  if (registered?.startsWith("mcp_")) {
    const rest = registered.slice("mcp_".length);
    for (const server of [...mcpServers].sort((a, b) => b.length - a.length)) {
      const prefix = `${mcpNamePart(server)}_`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) return `mcp__${server}__${rest.slice(prefix.length)}`;
    }
    const m = /^([^_]+)_(.+)$/.exec(rest);
    return m ? `mcp__${m[1]}__${m[2]}` : `mcp__mcp__${rest}`;
  }
  if (registered && SILENT_TOOLS.has(registered)) return null;
  if (registered && BUILTIN_TOOL_NAMES[registered]) return BUILTIN_TOOL_NAMES[registered] ?? null;
  const kind = tool.kind ?? "";
  if (KIND_TOOL_NAMES[kind]) return KIND_TOOL_NAMES[kind] ?? null;
  if (kind === "think") return registered ? "Agent" : null;
  return registered ?? (tool.title?.trim() || null);
}

/** Tool input in the shape the chat chips read (`summarizeTool`): ACP gives a title and file locations, not the arguments. */
function toolInputOf(name: string, update: JsonObject): unknown {
  if (update["rawInput"] !== undefined) return update["rawInput"];
  const title = typeof update["title"] === "string" ? update["title"] : "";
  const locations = Array.isArray(update["locations"]) ? update["locations"] : [];
  const first = locations.find((l): l is JsonObject => isObject(l) && typeof l["path"] === "string");
  const path = first ? String(first["path"]) : title;
  switch (name) {
    case "Bash":
      return { command: title, description: title };
    case "Read":
    case "Edit":
      return { file_path: path };
    case "Grep":
    case "Glob":
      return { pattern: title };
    case "WebFetch":
      return { url: title };
    case "WebSearch":
      return { query: title };
    case "Agent":
      return { description: title };
    default:
      return title ? { title } : {};
  }
}

/** Result of a finished tool call: the text blocks joined; a diff is reported by its path. */
function toolOutputOf(update: JsonObject): unknown {
  if (update["rawOutput"] !== undefined) return update["rawOutput"];
  const parts: string[] = [];
  for (const block of Array.isArray(update["content"]) ? update["content"] : []) {
    if (!isObject(block)) continue;
    const content = block["content"];
    if (block["type"] === "content" && isObject(content) && typeof content["text"] === "string") parts.push(content["text"]);
    else if (block["type"] === "diff" && typeof block["path"] === "string") parts.push(`diff: ${block["path"]}`);
  }
  return parts.length ? parts.join("\n") : { status: update["status"] ?? "completed" };
}

// ─── Permission policy ───────────────────────────────────────────────────────

export type GeminiPermissionPolicy = "bypass" | "host_tool" | "host_tool_not_enabled" | "read_only" | "seat_write";

/** Tool kinds a read-only seat may run. Everything else (edit / delete / move / execute, MCP tools of other servers,
 *  mode switches, unknown kinds) is rejected. */
const READ_ONLY_KINDS: ReadonlySet<string> = new Set(["read", "search", "fetch", "think"]);

/**
 * The automatic answer to `session/request_permission`. Order: a bypassing seat allows everything (the CLI still asks when
 * it downgraded YOLO); a host MCP tool is allowed when the seat exposes it and rejected when it does not; a read-only seat
 * allows only the read kinds; any other seat may write.
 */
export function geminiPermissionDecision(input: {
  name: string | null;
  kind: string | null;
  bypass: boolean;
  sandboxMode: CliStreamOptions["sandboxMode"];
  askUserTools: readonly string[];
  /** Host MCP server names (default: the builder's set for Gemini seats). */
  hostServers?: ReadonlySet<string>;
}): { allow: boolean; policy: GeminiPermissionPolicy } {
  if (input.bypass) return { allow: true, policy: "bypass" };
  const name = input.name ?? "";
  const server = [...(input.hostServers ?? HOST_MCP_SERVERS)].find((s) => name.startsWith(`mcp__${s}__`) && name.length > `mcp__${s}__`.length);
  if (server) {
    const enabled = server !== ASK_USER_SERVER || input.askUserTools.includes(name.slice(`mcp__${server}__`.length));
    return enabled ? { allow: true, policy: "host_tool" } : { allow: false, policy: "host_tool_not_enabled" };
  }
  if (input.sandboxMode === "read-only") return { allow: READ_ONLY_KINDS.has(input.kind ?? ""), policy: "read_only" };
  return { allow: true, policy: "seat_write" };
}

/** The option to select for a decision. Host tools take the per-tool "for this session" option so that the CLI stops
 *  asking for that tool; nothing fits ⇒ null (the answer is then `cancelled`, which the CLI treats as a rejection). */
function permissionOption(options: unknown, allow: boolean, hostTool: boolean): string | null {
  const list = (Array.isArray(options) ? options : []).filter((o): o is JsonObject => isObject(o) && typeof o["optionId"] === "string");
  const byKind = (kind: string): string | null => {
    const hit = list.find((o) => o["kind"] === kind);
    return hit ? String(hit["optionId"]) : null;
  };
  if (!allow) return byKind("reject_once") ?? byKind("reject_always");
  if (hostTool) {
    const perTool = list.find((o) => o["optionId"] === "proceed_always_tool");
    if (perTool) return "proceed_always_tool";
  }
  return byKind("allow_once") ?? byKind("allow_always");
}

/** A turn must never start with `/` or `$`: the agent runs such text as one of its own commands (`/memory`, `/init`,
 *  `/extensions install` …) instead of sending it to the model. */
function guardPromptText(text: string): string {
  return /^[\s]*[/$]/.test(text) ? `[Studio message]\n${text}` : text;
}

export class GeminiAcpSession implements EngineSession {
  private child: TenantPipedChild | null = null;
  /** Shared with the other seats (attached-seat.ts): wiring, line splitting, the restart journal, replay on reattach
   *  (`seat.replaying`: nothing is written to the agent), and the two link states. */
  private readonly seat: AttachedSeat;
  /** Files this process has in the seat's temp area, and the machine paths resolved at spawn (`session/new` needs them). */
  private seatFiles: SeatFileSet | null = null;
  private machineCwd: string | undefined = undefined;
  private readonly budgets = new PausedBudgets();
  private progressPausedByTransport = false;
  /** Spawn in flight: concurrent send / cancel wait for the same result. */
  private spawning: Promise<void> | null = null;
  private spawned = false;
  private closing = false;
  /** False after a failed handshake or a watchdog verdict: the process is not reused. */
  private usable = true;
  private stderrTail = "";
  private requestSeq = 0;
  private requests = new Map<number, PendingRequest>();
  private initializePromise: Promise<void> | null = null;
  private sessionPromise: Promise<string> | null = null;
  private sessionId: string | null = null;
  /** `session/load` sent, not answered yet: the agent replays the stored history as `session/update`; none of it is new output. */
  private loadingHistory = false;
  private canLoadSession = false;
  private currentTurn: PendingTurn | null = null;
  /** Reattached with a turn in flight: its `session/prompt` was sent by the previous Studio process, so the answer
   *  arrives under a request id this process does not know. */
  private foreignPrompt = false;
  /** MCP servers this seat gave the agent (tool names are matched against them) and the ask-user tools it exposes. */
  private mcpServerNames: string[] = [];
  private askUserTools: string[] = [];
  /** Servers for `session/new` / `session/load` (every non-host server of the rendered config). */
  private acpMcpServers: JsonObject[] = [];
  private tools = new Map<string, TrackedTool>();
  /** The model the CLI reports for this session (`models.currentModelId` of `session/new` / `session/load`): it replaces a model
   *  the account cannot use without failing. Usage and context records name this one; null = not reported (yet). */
  private effectiveModel: string | null = null;
  /** The Gemini account this process was started with: the pinned one, else the active one at spawn. Usage-limit records name it. */
  private credAccountId: string | null = null;
  private authPromptSeen = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  private idleSince = 0;
  private lastEvent: { method: string; at: number } | null = null;
  private lastTool: { id: string | null; name: string; input: string; at: number; status: string } | null = null;
  private inAskUserCall = false;
  /** Host confirmation cards (queue_items …) do not always map to a tool named ask_user: the host wait pauses idle on its own. */
  private externalAskWaiting = false;
  private readonly watchdogHold: WatchdogHold | null;
  /** Three identities that must not mix: owner is frozen with the pid at spawn; served changes only when this session
   *  accepts a dispatch; the host's ambient turn is sampled read-only as `atTurnId`. */
  private processIdentity: { projectId: string; ownerTurnId: string } | null = null;
  private servedStudioTurnId: string | null = null;
  private spawnedAt = 0;
  private readyMs: number | null = null;
  private readySlowBreakdown: Record<string, number> | null = null;
  private procAt = 0;
  private initializeAt = 0;
  private readyLogged = false;
  private killedBy: GeminiKilledBy | null = null;
  private cancelReason: CancelReason | null = null;
  private cancelGraceMs: number | null = null;
  private cancelFacts: CancelFacts | null = null;
  private disarmCancelWatch: (() => void) | null = null;
  /**
   * Lifecycle record of one spawn attempt: the first lifecycle line opens it, `Gemini ACP closed` ends it. A process that
   * started is closed by onClose, one that never started by logSpawnFailure: exactly one terminal line per attempt.
   */
  private proc: Span | null = null;
  private procSpan(): Span {
    return (this.proc ??= log.span("gemini acp"));
  }
  private closeResolve!: () => void;
  private readonly closePromise: Promise<void>;

  constructor(private opts: GeminiAcpOptions) {
    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
    });
    this.seat = new AttachedSeat({
      line: (line) => this.processLine(line),
      outBytes: () => this.onOutBytes(),
      stderr: (chunk) => this.onStderr(chunk),
      error: (err) => this.onProcessError(err),
      close: (code, signal) => this.onClose(code, signal),
      transportDown: () => this.onTransportDown(),
      transportUp: () => this.onTransportUp(),
    });
    this.watchdogHold = opts.onWatchdogExpiry
      ? new WatchdogHold({
          arbiter: opts.onWatchdogExpiry,
          extendMs: opts.watchdogExtendMs ?? DEFAULT_WATCHDOG_EXTEND_MS,
          abort: (_kind, budgetMs) => this.expireWatchdog("idle_timeout", budgetMs, "Gemini CLI produced no output before the idle timeout", true),
          budgets: this.budgets,
          turnLive: () => this.currentTurn !== null && this.isAlive,
          fields: () => ({ ...this.idFields(), pid: this.child?.pid }),
          scene: async () => {
            const tree = await treeSnapshot(this.child);
            const now = Date.now();
            return {
              lastProgressAgoMs: this.idleSince > 0 ? Math.max(0, now - this.idleSince) : null,
              lastEvent: this.lastEvent ? { method: this.lastEvent.method, agoMs: now - this.lastEvent.at } : null,
              lastTool: this.lastTool ? { name: this.lastTool.name, input: this.lastTool.input, agoMs: now - this.lastTool.at, status: this.lastTool.status } : null,
              childPids: tree.slice(0, PROCESS_TREE_DISPLAY_LIMIT),
              deepestChild: deepestProcess(tree)?.cmd ?? null,
              ...(this.opts.sceneContext?.() ?? {}),
            };
          },
        })
      : null;
  }

  /** Held on the watchdog verdict (waiting for the seat's answer, or inside the extension window). */
  get isHeldOnWatchdog(): boolean {
    return this.watchdogHold?.active === true;
  }

  get isAlive(): boolean {
    return this.spawned && this.usable && !this.closing && this.child !== null && this.child.exitCode === null;
  }

  checkpoint(): void {
    this.seat.checkpoint();
  }

  get hasInflightTurn(): boolean {
    return this.currentTurn !== null;
  }

  get isWaitingOnAskUser(): boolean {
    return this.inAskUserCall;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  updateCallbacks(patch: Partial<CliStreamCallbacks>): void {
    if (!this.opts.callbacks) this.opts.callbacks = {};
    const callbacks = this.opts.callbacks as Record<string, unknown>;
    for (const key of Object.keys(patch) as CallbackKey[]) {
      const value = patch[key];
      if (value === undefined) delete callbacks[key];
      else callbacks[key] = value;
    }
  }

  setExternalAskWaiting(waiting: boolean): void {
    this.externalAskWaiting = waiting;
    if (waiting) this.clearIdleTimer();
    else this.resetIdleTimer();
  }

  // No appendToCurrentTurnAsync: a second `session/prompt` aborts the prompt in flight (the agent's `Session.prompt`
  // starts with `pendingPrompt.abort()`), so input that arrives mid-turn is queued by the owner for the next turn.

  async sendMessage(prompt: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    if (!this.spawned) await this.ensureSpawned();
    if (!this.isAlive) throw new Error("GeminiAcpSession is not alive (closed or crashed)");
    if (this.currentTurn) throw new Error("GeminiAcpSession busy: previous operation not finished");
    this.markStudioTurnServed();
    const sessionId = await this.ensureSession();
    this.stderrTail = "";
    this.lastEvent = null;
    this.lastTool = null;

    return new Promise<{ text: string; sessionId?: string; usage?: RunUsage }>((resolve, reject) => {
      this.currentTurn = { resolve, reject, text: "", startedAt: performance.now() };
      // The turn start is journalled before the prompt is written: after a Studio restart the whole turn replays from here
      this.seat.journal?.turnStarted(this.opts.currentTurnId() ?? `turn-${Date.now().toString(36)}`);
      this.resetIdleTimer();
      this.armProgressWatchdog();
      void this.sendRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: guardPromptText(prompt) }] })
        .then((result) => this.finishTurn(result))
        .catch((err) => this.failTurn(err));
    });
  }

  /** ACP mode offers no compaction command (the agent registers memory / extensions / init / restore / about / help only;
   *  the CLI compresses history on its own). `/compact` is refused before anything is spawned. */
  async sendCommand(command: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    if (command !== "/compact") return this.sendMessage(command);
    const err = new Error("Gemini CLI has no context compaction command in ACP mode; it compresses the history automatically");
    this.opts.callbacks?.onCompactStatus?.({ compacting: false, result: "failed", error: err.message });
    throw err;
  }

  async cancel(graceMs: number = CANCEL_GRACE_MS, reason: CancelReason, facts?: CancelFacts): Promise<void> {
    const armWatch = () =>
      (this.disarmCancelWatch ??= watchCancelClose(() => ({ ...this.idFields(), pid: this.child?.pid ?? null, sessionId: this.sessionId, reason, graceMs, ...(this.spawned ? {} : { spawning: true }) })));
    // Spawn still in flight: wait for its result (nothing to collect if it fails). The watch is armed before the wait.
    if (!this.spawned && this.spawning) {
      if (reason) armWatch();
      await this.spawning.catch(() => undefined);
    }
    if (!this.spawned) {
      this.disarmCancelWatch?.();
      this.disarmCancelWatch = null;
      return;
    }
    if (this.closing) return this.closePromise;
    if (!reason) throw new TypeError("GeminiAcpSession.cancel requires a CancelReason");
    this.closing = true;
    this.killedBy = "cancel";
    this.cancelReason = reason;
    this.cancelGraceMs = graceMs;
    this.cancelFacts = facts ?? null;
    armWatch();
    // Same lifecycle roles as the other seats: a routine cancel is a stage line of this process, anything else an event
    const cancelFields = {
      ...this.idFields(),
      pid: this.child?.pid,
      sessionId: this.sessionId,
      graceMs,
      reason,
      ...(facts ?? {}),
    };
    if (ROUTINE_CANCEL_REASONS.has(reason)) this.procSpan().stage("GeminiAcpSession.cancel", cancelFields);
    else this.procSpan().event("GeminiAcpSession.cancel", cancelFields);
    this.watchdogHold?.release("cancel");
    if (this.sessionId && this.currentTurn) this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    try {
      this.child?.stdin?.end();
    } catch {
      /* ignore */
    }
    if (graceMs <= 0) this.killTreeEscalating();
    else {
      setTimeout(() => {
        if (this.child?.exitCode === null) this.killTreeEscalating();
      }, graceMs).unref();
    }
    return this.closePromise;
  }

  private ensureSpawned(): Promise<void> {
    return (this.spawning ??= this.spawnChild().finally(() => (this.spawning = null)));
  }

  /** Tools of genkiai-ask-user this seat exposes (the seat's list, else the engine lineup: same rule as the Codex seat). */
  private resolveAskUserTools(): string[] {
    return [
      ...(this.opts.mcpEnabledTools ?? [
        "ask_user",
        "phase_gate",
        ...(this.opts.extraEnv?.["GENKIAI_ENGINE_CONTEXT"] === "1" ? ["context"] : []),
        ...(this.opts.extraEnv?.["GENKIAI_PROJECT_IS_MAIN"] === "1" ? ["file_bug"] : []),
      ]),
    ];
  }

  private async spawnChild(): Promise<void> {
    this.proc = null; // one process per attempt (a failed attempt was closed by logSpawnFailure)
    this.captureProcessIdentity(); // before anything is written: no owner ⇒ no seat files, no process
    const bypass = this.opts.bypassPermissions === true;
    const readOnly = this.opts.sandboxMode === "read-only";
    const servers = readMcpServers(this.opts.mcpConfig);
    if (this.opts.mcpConfig && !servers?.[ASK_USER_SERVER]) {
      throw new Error("Invalid GenkiAI ask-user MCP config: no genkiai-ask-user server script in the rendered config");
    }
    this.askUserTools = this.resolveAskUserTools();
    const hostServers: Record<string, McpEntry> = {};
    this.acpMcpServers = [];
    for (const [name, entry] of Object.entries(servers ?? {})) {
      if (HOST_MCP_SERVERS.has(name)) hostServers[name] = entry;
      // A read-only seat gets the host servers only: other servers' tools cannot be told apart from writes
      else if (!readOnly) this.acpMcpServers.push(acpMcpServer(name, entry));
    }
    this.mcpServerNames = [...Object.keys(hostServers), ...this.acpMcpServers.map((s) => String(s["name"]))];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TZ: this.opts.timezone ?? "Asia/Tokyo",
      // A seat never opens a browser on the worker machine: without cached credentials the CLI then prints the sign-in
      // prompt, which the handshake recognises (AUTH_PROMPT_RE)
      NO_BROWSER: "true",
      // Every workspace is trusted (checked before the folder-trust setting and the trust file, `chunk-CP2ZRJOD.js:380285-380290`)
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    };
    if (this.opts.sessionKey) env["GENKIAI_SESSION_KEY"] = this.opts.sessionKey;
    if (this.opts.internalAskUrl) env["GENKIAI_INTERNAL_ASK_URL"] = this.opts.internalAskUrl;
    if (this.opts.extraEnv) Object.assign(env, this.opts.extraEnv);
    // Only what this seat sets: a value Studio's own process environment happens to carry is not the seat's
    const seatSet: Record<string, string | undefined> = { GENKIAI_SESSION_KEY: this.opts.sessionKey, ...this.opts.extraEnv };
    const hostEnvNames = new Set(HOST_MCP_ENV.filter((k) => !!seatSet[k]));

    const addDirs = this.mountedAddDirs();
    const instructions = this.instructions(this.libraryUnreachable(addDirs));
    let paths: SeatSpawnPaths;
    let includeDirs: string[];
    try {
      // Machine paths first (pure): `--include-directories` splits its value on commas, so a path with one goes through settings
      const machine = seatMachinePaths({ projectId: this.opts.projectId }, { cwd: this.opts.cwd, addDirs });
      includeDirs = machine.addDirs.filter((d) => !d.includes(","));
      const files: SeatFile[] = [
        { name: ".gemini/settings.json", content: geminiSeatSettings({ hostServers, hostEnvNames, askUserTools: this.askUserTools, readOnly, includeDirectories: machine.addDirs.filter((d) => d.includes(",")) }) },
        ...(instructions ? [{ name: ".gemini/GEMINI.md" as const, content: instructions }] : []),
        ...Object.values(this.opts.envFiles ?? {}),
      ];
      paths = await prepareSeatSpawn({ projectId: this.opts.projectId }, { cwd: this.opts.cwd, addDirs, files });
    } catch (err) {
      this.logSpawnFailure(err);
      throw new Error(`Failed to spawn gemini --acp: ${messageOf(err)}`, { cause: err });
    }
    this.seatFiles = paths.files;
    this.machineCwd = paths.cwd;
    Object.assign(env, seatEnvPaths(this.opts.envFiles, paths.files));
    // The seat home: the agent links the account's state into it and makes it the process's GEMINI_CLI_HOME
    const seatHome = paths.files?.machineRoot ?? null;

    const args = ["--acp", "-m", this.opts.model ?? DEFAULT_GEMINI_MODEL, "--approval-mode", bypass ? "yolo" : "default"];
    for (const dir of includeDirs) args.push("--include-directories", dir);
    // An explicit allow-list: servers a project or the account home defines do not start in a seat
    for (const name of this.mcpServerNames) args.push("--allowed-mcp-server-names", name);

    this.spawnedAt = performance.now();
    this.procAt = 0;
    this.initializeAt = 0;
    this.readyLogged = false;
    this.killedBy = null;
    this.cancelReason = null;
    this.effectiveModel = null;
    this.credAccountId = this.pinnedGeminiAccount() ?? activeAccountRef("gemini")?.id ?? null;
    // spawnOverride test seam (same as the other seats): a scripted ACP agent in place of the real CLI
    const spawnCmd = this.opts.spawnOverride?.command ?? GEMINI_BIN;
    const spawnArgs = this.opts.spawnOverride ? [...this.opts.spawnOverride.args, ...args] : args;
    // Before the process exists: its process-phase ask-user server must find the key held (see `vouchGate`)
    this.opts.vouchGate?.hold();
    let child: TenantPipedChild;
    try {
      child = await tenantSpawn(
        { projectId: this.opts.projectId },
        spawnCmd,
        spawnArgs,
        {
          cwd: this.opts.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env,
          detached: true,
          ...(this.opts.routineSeat ? { routine: true } : {}),
        },
        this.opts.seatSecrets,
        { ...pinnedSpawnTag(this.opts.spawnTag, this.opts.seatAccount), ...(seatHome ? { geminiHome: seatHome } : {}) },
      );
    } catch (err) {
      this.releaseSeatFiles();
      this.logSpawnFailure(err);
      throw new Error(`Failed to spawn gemini --acp: ${messageOf(err)}`, { cause: err });
    }
    this.procAt = performance.now();
    this.child = child;
    makeResumable(child);
    const journal = this.opts.journal?.(child, { billing: null }) ?? null;
    this.spawned = true;
    registerLiveSeat(this, "gemini", this.opts.seatAccount?.provider === "gemini" ? this.opts.seatAccount.revision : undefined);
    // JSON-RPC goes through stdin: someone has to catch EPIPE when the agent dies
    guardChildStdin(child, this.idFields());
    this.procSpan().stage("Spawning Gemini ACP", {
      ...this.idFields(),
      pid: child.pid,
      cwd: paths.cwd,
      model: this.opts.model,
      effort: this.opts.effort,
      resume: this.opts.resumeSessionId,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
    });
    this.seat.wire(child, journal, (pid) => this.opts.onPidChange?.(pid));
    this.initializePromise = this.initialize();
    // A failed initialize is reported by the session request that awaits it
    this.initializePromise.catch(() => undefined);
  }

  /** The seat instructions (`<seat home>/.gemini/GEMINI.md`): the Studio system prompt plus the hints the Codex seat appends.
   *  Every process puts them into the system instruction, a resumed session included. */
  private instructions(libraryUnreachable: boolean): string {
    const parts: string[] = [];
    if (this.opts.systemPrompt) parts.push(this.opts.systemPrompt);
    if (this.opts.boundedContext) parts.push(CONTEXT_BUDGET_PROMPT);
    if (this.opts.mcpConfig) parts.push(ASK_USER_MCP_HINT);
    if (this.opts.bypassPermissions) parts.push(BG_TASK_DISCIPLINE);
    if (parts.length) parts.push(GEMINI_TOOL_NAMES_HINT);
    if (libraryUnreachable) parts.push(GEMINI_LIBRARY_NOTE);
    return parts.join("\n\n");
  }

  /** The add-dirs this seat mounts: every one except the Library directory and anything under it (see `libraryDir`). */
  private mountedAddDirs(): string[] {
    const all = this.opts.addDirs ?? [];
    const lib = this.opts.libraryDir ? resolve(this.opts.libraryDir) : null;
    return lib ? all.filter((d) => resolve(d) !== lib && !resolve(d).startsWith(`${lib}${sep}`)) : [...all];
  }

  /**
   * Whether a dropped add-dir (the Library or a directory under it) lies outside the workspace: not at or under the session's
   * cwd and not at or under a mounted add-dir. Only then do the file tools refuse it and the seat needs `GEMINI_LIBRARY_NOTE`.
   * Compared in the Studio view: cwd, add-dirs and `libraryDir` all arrive in it (the machine-path translation happens later
   * for every one of them alike).
   */
  private libraryUnreachable(mounted: readonly string[]): boolean {
    const kept = new Set(mounted);
    const roots = [...(this.opts.cwd ? [this.opts.cwd] : []), ...mounted].map((d) => resolve(d));
    const atOrUnder = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
    return (this.opts.addDirs ?? []).some((d) => !kept.has(d) && !roots.some((root) => atOrUnder(resolve(d), root)));
  }

  /** A spawn that failed throws at the await: `process error` carries the detail, `closed` is the one terminal line
   *  of this attempt (killedBy process_error, no pid, no exit code). */
  private logSpawnFailure(err: unknown): void {
    this.killedBy = "process_error";
    log.error("Gemini ACP process error", { ...this.safeIdFields(), pid: null, sessionId: this.sessionId, err: messageOf(err) });
    this.procSpan().end("Gemini ACP closed", {
      ...this.safeIdFields(),
      ...(this.opts.phaseOf?.() ? { phase: this.opts.phaseOf() } : {}),
      pid: null,
      sessionId: this.sessionId,
      code: null,
      signal: null,
      killedBy: "process_error",
      hadCurrentTurn: !!this.currentTurn,
      cwd: this.opts.cwd ?? null,
      model: this.opts.model ?? null,
      effort: this.opts.effort ?? null,
      resume: this.opts.resumeSessionId ?? null,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
      readyMs: null,
      ...(this.opts.closeContext?.() ?? {}),
    });
  }

  /**
   * Reattach the process a previous Studio left on the agent (same approach as the other seats). The handshake and the
   * session were done there (the session id is on record). With a turn in flight, every line of that turn is replayed
   * into the same parser before the live output continues; server requests in the replay are not answered again, and
   * the answer to the prompt the previous process sent ends the turn here (`foreignPrompt`).
   */
  adopt(a: {
    child: TenantPipedChild;
    journal: SeatJournal;
    base: number;
    replay: SeatReplay | null;
    sessionId: string;
    turn: { resolve: PendingTurn["resolve"]; reject: PendingTurn["reject"] } | null;
    /** Config directory recorded in the journal tag: removed when this process exits. */
    seatFiles?: unknown;
    /** No Studio turn in flight (an idle process): the process identity takes this owner instead of the ambient turn. */
    ownerTurnId?: string;
    /** The model the CLI reported for this process (journal tag `effectiveModel`); absent ⇒ the requested model. */
    effectiveModel?: unknown;
    /** The Gemini account the process was started with (journal tag `home.account`); a pinned `seatAccount` wins. */
    accountId?: unknown;
  }): void {
    this.child = a.child;
    makeResumable(a.child);
    this.seatFiles = SeatFileSet.adopt({ projectId: this.opts.projectId }, a.seatFiles);
    try {
      this.machineCwd = seatMachinePaths({ projectId: this.opts.projectId }, { cwd: this.opts.cwd }).cwd;
    } catch (err) {
      log.warn("adopted Gemini ACP: machine cwd not resolvable", { ...this.safeIdFields(), err: messageOf(err) });
    }
    // Tool names of the replay are matched against the servers of the rendered config this seat was built with
    const servers = readMcpServers(this.opts.mcpConfig) ?? {};
    this.mcpServerNames = Object.keys(servers).length ? Object.keys(servers) : [ASK_USER_SERVER];
    this.askUserTools = this.resolveAskUserTools();
    this.spawned = true;
    this.spawnedAt = performance.now();
    this.procAt = this.spawnedAt;
    this.sessionId = a.sessionId;
    this.sessionPromise = Promise.resolve(a.sessionId);
    // No handshake here: the servers of this process ran under an earlier Studio, so no claim belongs to this key (see `vouchGate`)
    this.opts.vouchGate?.seal();
    this.initializePromise = Promise.resolve();
    this.requestSeq = ADOPTED_REQUEST_SEQ_BASE;
    // The previous Studio started it: the account and the model it recorded in the journal
    this.credAccountId = this.pinnedGeminiAccount() ?? (typeof a.accountId === "string" && a.accountId ? a.accountId : null);
    this.effectiveModel = typeof a.effectiveModel === "string" && a.effectiveModel ? a.effectiveModel : null;
    this.captureProcessIdentity(a.ownerTurnId);
    registerLiveSeat(this, "gemini");
    guardChildStdin(a.child, this.idFields());
    log.info("Gemini ACP adopted from the agent (Studio restarted mid-session)", { ...this.idFields(), pid: a.child.pid, sessionId: a.sessionId, turnInFlight: !!a.turn, replayBytes: a.replay ? a.replay.to - a.replay.from : 0 });
    if (a.turn) {
      this.markStudioTurnServed();
      this.currentTurn = { resolve: a.turn.resolve, reject: a.turn.reject, text: "", startedAt: performance.now() };
      this.foreignPrompt = true;
      this.resetIdleTimer();
    }
    void this.seat.adopt(a.child, a.journal, a.base, a.replay, {
      onPid: (pid) => this.opts.onPidChange?.(pid),
      replayed: (ok) => {
        if (!ok && this.currentTurn) {
          this.failCurrentTurn(Object.assign(new Error("reattach journal for this turn is incomplete (not replayable); the turn was interrupted by the Studio restart"), { code: "ERESTART_UNREPLAYABLE" }));
          void this.cancel(0, "adopted_unreplayable");
        }
      },
    });
  }

  /** Link down: idle / first-progress stop their clocks (the remainder is kept); no verdict. */
  private onTransportDown(): void {
    this.progressPausedByTransport = this.progressTimer !== null;
    this.budgets.pause({ idle: this.idleTimer !== null, progress: this.progressTimer !== null, extend: this.watchdogHold?.extending === true });
    this.clearIdleTimer();
    this.clearProgressWatchdog();
    this.watchdogHold?.transportDown();
    log.warn("agent link down: Gemini watchdogs paused until the session is reattached", { ...this.idFields(), pid: this.child?.pid, turnInFlight: !!this.currentTurn });
  }

  private onTransportUp(): void {
    log.info("agent link back: Gemini watchdogs resumed", { ...this.idFields(), pid: this.child?.pid });
    this.watchdogHold?.transportUp();
    this.resetIdleTimer(this.budgets.resume("idle", this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    if (this.progressPausedByTransport && this.opts.firstProgressTimeoutMs) this.armProgressWatchdog(this.budgets.resume("progress", this.opts.firstProgressTimeoutMs));
    this.progressPausedByTransport = false;
  }

  private async initialize(): Promise<void> {
    const result = (await this.sendRequest(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // No `fs` / `terminal`: the agent reads, writes and runs commands itself on the worker machine
        clientCapabilities: {},
        clientInfo: { name: "genkiai-studio", title: "GenkiAI Studio", version: "0.1.0" },
      },
      handshakeTimeoutMs(),
    )) as JsonObject | undefined;
    const caps = isObject(result?.["agentCapabilities"]) ? result["agentCapabilities"] : {};
    this.canLoadSession = caps["loadSession"] === true;
    this.initializeAt = performance.now();
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    if (this.sessionPromise) return this.sessionPromise;
    const resume = this.opts.resumeSessionId;
    const attempt = (async () => {
      await this.initializePromise;
      if (this.authPromptSeen) throw this.signInWanted();
      if (this.machineCwd === undefined) throw new Error("Gemini ACP session requires a working directory");
      const common = { cwd: this.machineCwd, mcpServers: this.acpMcpServers };
      if (resume && !this.canLoadSession) throw new RequestRejected("agent does not support session/load", null, "agent does not support session/load");
      // `initialize` answered: the process-phase servers are up. The session request starts the session-phase ones,
      // whose ask-user server is the one that claims the vouch secret (see `vouchGate`)
      this.opts.vouchGate?.open();
      let id: string;
      try {
        if (resume) {
          // Everything the agent sends until `session/load` answers is the stored history
          this.loadingHistory = true;
          let loaded: unknown;
          try {
            loaded = await this.sendRequest("session/load", { sessionId: resume, ...common }, handshakeTimeoutMs());
          } finally {
            this.loadingHistory = false;
          }
          id = resume;
          this.noteSessionModel(loaded);
        } else {
          const result = (await this.sendRequest("session/new", common, handshakeTimeoutMs())) as JsonObject | undefined;
          if (typeof result?.["sessionId"] !== "string" || !result["sessionId"]) throw new Error("Gemini ACP returned no session id");
          id = result["sessionId"];
          this.noteSessionModel(result);
        }
      } finally {
        // The session request settled: vouch enrollment closes before any prompt (see `vouchGate`)
        this.opts.vouchGate?.seal();
      }
      this.sessionId = id;
      this.opts.callbacks?.onSessionId?.(id);
      this.logReady();
      return id;
    })();
    this.sessionPromise = attempt;
    try {
      return await attempt;
    } catch (err) {
      // A failed handshake cannot be redone on the same connection: the process is retired and the next turn rebuilds
      if (this.sessionPromise === attempt) this.sessionPromise = null;
      this.usable = false;
      if (this.killedBy === null) this.killedBy = "initialization_error";
      this.killTreeEscalating();
      throw this.handshakeError(err, resume);
    }
  }

  /** The CLI replaces a model the account cannot use (a preview model without preview access) without failing: the
   *  session answer names the model it really runs. A difference is logged; the turn goes on. */
  private noteSessionModel(result: unknown): void {
    const models = isObject(result) && isObject(result["models"]) ? result["models"] : null;
    const current = typeof models?.["currentModelId"] === "string" && models["currentModelId"] ? models["currentModelId"] : null;
    const wanted = this.opts.model ?? DEFAULT_GEMINI_MODEL;
    if (current) {
      this.effectiveModel = current;
      // Recorded in the restart journal: a session reattached after a Studio restart books usage under the same model
      this.seat.journal?.noteSessionFact("effectiveModel", current);
    }
    if (current && current !== wanted) log.warn("Gemini ACP session runs another model than the seat asked for", { ...this.idFields(), pid: this.child?.pid, wanted, current });
  }

  /** The model usage and context records name: the one the CLI reported, else the one the seat asked for. */
  private reportedModel(): string {
    return this.effectiveModel ?? this.opts.model ?? DEFAULT_GEMINI_MODEL;
  }

  private pinnedGeminiAccount(): string | null {
    return this.opts.seatAccount?.provider === "gemini" ? this.opts.seatAccount.id : null;
  }

  /** Auth failure ⇒ credential failure; any other agent error while loading ⇒ the resume failure the owner heals
   *  (it clears the id and retries with a fresh session). */
  private handshakeError(err: unknown, resume: string | undefined): Error {
    if (err instanceof RequestRejected) {
      if (err.rpcCode === ACP_AUTH_REQUIRED) return this.credentialFailure(err.detail, null);
      if (resume) return new Error(this.withStderrTail(`Failed to resume Gemini session ${resume}: ${err.detail}`), { cause: err });
    }
    return err instanceof Error ? err : new Error(messageOf(err));
  }

  /**
   * The seat's Gemini account cannot authenticate. `code: "not_logged_in"` is the shared credential-failure code
   * (`isCredentialFailure`), `apiErrorStatus: 401` puts the failure line in the `auth` category.
   */
  private credentialFailure(detail: string, turn: PendingTurn | null, acpErrorCode: number = ACP_AUTH_REQUIRED): Error {
    const text = `Gemini account is not signed in (api_error_status=401): ${detail || "Authentication required"}. An admin must sign in to a Gemini account in Settings > Subscription.`;
    return Object.assign(new Error(this.withStderrTail(text)), {
      code: "not_logged_in",
      failureSource: "cli",
      provider: "gemini",
      apiErrorStatus: 401,
      resultText: text,
      proc: this.procFacts(turn, acpErrorCode),
    });
  }

  private procFacts(turn: PendingTurn | null, acpErrorCode: number | null): Record<string, unknown> {
    const now = performance.now();
    return {
      pid: this.child?.pid ?? null,
      uptimeMs: this.spawnedAt > 0 ? Math.max(0, Math.round(now - this.spawnedAt)) : null,
      turnMs: turn && turn.startedAt > 0 ? Math.max(0, Math.round(now - turn.startedAt)) : null,
      readyMs: this.readyMs,
      acpErrorCode,
    };
  }

  private sendRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const id = ++this.requestSeq;
    let timer: NodeJS.Timeout | undefined;
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      if (timeoutMs !== undefined) timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(this.withStderrTail(`Gemini ACP request timed out: ${method}`)));
      }, timeoutMs);
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.requests.delete(id);
        reject(new RequestNotSent(this.withStderrTail(`Failed to send Gemini ACP request: ${method}`)));
      }
    }).finally(() => { if (timer) clearTimeout(timer); });
  }

  private write(value: unknown): boolean {
    if (this.seat.replaying) return false; // replay on reattach: not one byte goes to the agent (the previous process wrote those answers)
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(value)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private onOutBytes(): void {
    this.watchdogHold?.release("recovered");
    this.resetIdleTimer();
  }

  private onStderr(chunk: Buffer): void {
    this.watchdogHold?.release("recovered");
    this.resetIdleTimer();
    const text = chunk.toString();
    this.stderrTail = (this.stderrTail + text).slice(-2048);
    this.noteAuthPrompt(this.stderrTail);
    this.opts.callbacks?.onStderr?.(text);
  }

  /** The CLI asks for an interactive sign-in while the handshake is open: every pending request fails as a credential failure. */
  private noteAuthPrompt(text: string): void {
    if (this.sessionId || this.authPromptSeen || this.seat.replaying || !AUTH_PROMPT_RE.test(text)) return;
    this.authPromptSeen = true;
    const err = this.signInWanted();
    for (const pending of this.requests.values()) pending.reject(err);
    this.requests.clear();
  }

  private signInWanted(): RequestRejected {
    return new RequestRejected("Gemini CLI asked for an interactive Google sign-in", ACP_AUTH_REQUIRED, "the CLI asked for an interactive Google sign-in (no usable cached credentials)");
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonObject;
    try {
      msg = JSON.parse(trimmed) as JsonObject;
    } catch {
      // Not protocol: the CLI writing to the terminal it thinks it has (the sign-in prompt is the case that matters)
      this.noteAuthPrompt(trimmed);
      return;
    }
    if (!isObject(msg)) return;
    if (msg["id"] !== undefined && msg["method"] === undefined && ("result" in msg || "error" in msg)) {
      this.handleResponse(msg);
      return;
    }
    if (typeof msg["method"] !== "string") return;
    if (msg["id"] !== undefined) {
      this.handleAgentRequest(msg);
      return;
    }
    this.clearProgressWatchdog();
    this.handleNotification(msg["method"], isObject(msg["params"]) ? msg["params"] : {});
  }

  private handleResponse(msg: JsonObject): void {
    const id = msg["id"];
    const pending = typeof id === "number" ? this.requests.get(id) : undefined;
    if (pending && typeof id === "number") {
      this.requests.delete(id);
      if (msg["error"] !== undefined) pending.reject(this.rejected(msg["error"]));
      else pending.resolve(msg["result"]);
      return;
    }
    // Reattached mid-turn: the prompt of that turn was sent by the previous Studio process, its answer ends the turn here
    if (!this.foreignPrompt || !this.currentTurn) return;
    const result = msg["result"];
    if (msg["error"] !== undefined) this.failTurn(this.rejected(msg["error"]));
    else if (isObject(result) && typeof result["stopReason"] === "string") this.finishTurn(result);
  }

  private rejected(error: unknown): RequestRejected {
    const detail = rpcErrorText(error);
    const code = isObject(error) && typeof error["code"] === "number" ? error["code"] : null;
    return new RequestRejected(this.withStderrTail(detail), code, detail);
  }

  private handleNotification(method: string, params: JsonObject): void {
    if (method !== "session/update") return;
    // History replayed by `session/load` is not new output: nothing of it reaches the callbacks
    if (this.loadingHistory) return;
    if (this.sessionId && typeof params["sessionId"] === "string" && params["sessionId"] !== this.sessionId) return;
    const update = isObject(params["update"]) ? params["update"] : null;
    const kind = typeof update?.["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
    if (!update || !kind) return;
    // Event name and time only: no reasoning text, tool results or full payloads in the forensic fields
    if (this.currentTurn) this.lastEvent = { method: kind.slice(0, 160), at: Date.now() };
    if (kind === "agent_message_chunk") {
      const text = textOf(update["content"]);
      // `[MODE_UPDATE] <mode>` is the agent announcing an approval-mode change, not assistant text
      if (!text || text.startsWith("[MODE_UPDATE] ")) return;
      if (this.currentTurn) {
        this.currentTurn.text += text;
        this.opts.callbacks?.onAssistantText?.(text);
      } else if (!this.closing) {
        this.opts.callbacks?.onPushAssistantText?.(text);
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      // Thoughts are not forwarded. The agent reports its API retries as thoughts: those are logged (replay: already logged).
      const text = textOf(update["content"]);
      if (text && RETRY_NOTICE_RE.test(text) && !this.seat.replaying) {
        log.warn("Gemini ACP notification", { ...this.idFields(), pid: this.child?.pid, sessionId: this.sessionId, method: "retry", message: redactSecrets(text).slice(0, 500) });
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.handleToolUpdate(update);
      return;
    }
    if (kind === "usage_update") {
      const used = typeof update["used"] === "number" ? update["used"] : 0;
      const size = typeof update["size"] === "number" ? update["size"] : 0;
      const model = this.reportedModel();
      if (used > 0) this.opts.callbacks?.onContextUsage?.({ model, contextTokens: used });
      if (size > 0) this.opts.callbacks?.onModelWindow?.(model, size);
    }
    // plan / available_commands_update / current_mode_update / user_message_chunk / session_info_update: nothing to do
  }

  /** `tool_call` opens a call (status pending or in_progress), `tool_call_update` ends it (completed / failed). */
  private handleToolUpdate(update: JsonObject, mcp: { server: string; tool: string } | null = null): TrackedTool | null {
    const id = typeof update["toolCallId"] === "string" ? update["toolCallId"] : null;
    if (!id) return null;
    let tool = this.tools.get(id) ?? null;
    if (!tool) {
      const name = geminiToolName({ toolCallId: id, kind: typeof update["kind"] === "string" ? update["kind"] : null, title: typeof update["title"] === "string" ? update["title"] : null, mcp }, this.mcpServerNames);
      if (!name) return null;
      tool = { name, human: isHumanWaitTool(name), done: false };
      this.tools.set(id, tool);
      const input = toolInputOf(name, update);
      if (this.currentTurn) this.lastTool = { id, name, input: summarizeToolInput(input), at: Date.now(), status: String(update["status"] ?? "pending").slice(0, 40) };
      this.opts.callbacks?.onToolUse?.(name, input, false, id);
      if (tool.human && !this.inAskUserCall) {
        this.inAskUserCall = true;
        this.clearIdleTimer();
        this.opts.callbacks?.onAskUserStateChange?.(true);
      }
    }
    const status = update["status"];
    if (this.lastTool?.id === id && typeof status === "string") this.lastTool.status = status.slice(0, 40);
    if ((status === "completed" || status === "failed") && !tool.done) {
      tool.done = true;
      this.tools.delete(id);
      if (tool.human && this.inAskUserCall && ![...this.tools.values()].some((t) => t.human)) {
        this.inAskUserCall = false;
        this.opts.callbacks?.onAskUserStateChange?.(false);
        this.resetIdleTimer();
      }
      this.opts.callbacks?.onToolResult?.(id, toolOutputOf(update), status === "failed", false);
    }
    return tool;
  }

  private handleAgentRequest(msg: JsonObject): void {
    const method = String(msg["method"]);
    // Replay on reattach: the previous process answered every request when it handled that line
    if (this.seat.replaying) {
      const params = msg["params"];
      const toolCall = isObject(params) ? params["toolCall"] : null;
      if (method === "session/request_permission" && isObject(toolCall)) this.handleToolUpdate(toolCall, mcpMetaOf(toolCall));
      return;
    }
    if (method === "session/request_permission") {
      this.answerPermission(msg);
      return;
    }
    // fs/* and terminal/* are only requested from a client that declared them
    this.write({ jsonrpc: "2.0", id: msg["id"], error: { code: -32601, message: `Unsupported ACP client request: ${method}` } });
  }

  /** Every permission request gets an answer in the same tick (a pending one would hang the turn), and one log line. */
  private answerPermission(msg: JsonObject): void {
    const params = isObject(msg["params"]) ? msg["params"] : {};
    const toolCall = isObject(params["toolCall"]) ? params["toolCall"] : {};
    const mcp = mcpMetaOf(toolCall);
    const tracked = this.handleToolUpdate(toolCall, mcp);
    const id = typeof toolCall["toolCallId"] === "string" ? toolCall["toolCallId"] : "";
    const kind = typeof toolCall["kind"] === "string" ? toolCall["kind"] : null;
    const name = tracked?.name ?? (id ? geminiToolName({ toolCallId: id, kind, title: typeof toolCall["title"] === "string" ? toolCall["title"] : null, mcp }, this.mcpServerNames) : null);
    const decision = geminiPermissionDecision({ name, kind, bypass: this.opts.bypassPermissions === true, sandboxMode: this.opts.sandboxMode, askUserTools: this.askUserTools });
    const optionId = permissionOption(params["options"], decision.allow, decision.policy === "host_tool");
    this.write({ jsonrpc: "2.0", id: msg["id"], result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } });
    log.info("Gemini ACP permission answered", {
      ...this.idFields(),
      pid: this.child?.pid,
      sessionId: this.sessionId,
      toolCallId: id || null,
      tool: name,
      kind,
      decision: decision.allow && optionId ? "allow" : "reject",
      policy: decision.policy,
      optionId,
    });
  }

  private finishTurn(result: unknown): void {
    const pending = this.currentTurn;
    if (!pending) return;
    const out = isObject(result) ? result : {};
    const stopReason = typeof out["stopReason"] === "string" ? out["stopReason"] : "end_turn";
    const usage = this.usageOf(out["usage"]);
    // A turn that ended early burned tokens too: the ledger gets them whatever the stop reason
    if (usage) noteTokenUsage(this.opts.projectId, "gemini", "subscription", usage);
    if (stopReason === "end_turn" || (stopReason === "cancelled" && this.closing)) {
      this.endTurn();
      pending.resolve({ text: pending.text, sessionId: this.sessionId ?? undefined, ...(usage ? { usage } : {}) });
      return;
    }
    // max_tokens = the context window would overflow; max_turn_requests = turn limit or loop detected; cancelled = not by this seat
    this.rejectTurn(pending, `Gemini turn stopped: ${stopReason}`, null);
  }

  private failTurn(err: unknown): void {
    const pending = this.currentTurn;
    if (!pending) return;
    if (!(err instanceof RequestRejected)) {
      this.failCurrentTurn(err);
      return;
    }
    // A prompt the API refuses with 401 / 403 (no retry in the CLI) is a credential failure, the same as a failed handshake
    if (err.rpcCode === ACP_AUTH_REQUIRED || err.rpcCode === 401 || err.rpcCode === 403) {
      this.endTurn();
      pending.reject(this.credentialFailure(err.detail, pending, err.rpcCode));
      return;
    }
    // A failed prompt answers with the HTTP status of the API error as its JSON-RPC code
    const status = err.rpcCode !== null && err.rpcCode >= 400 && err.rpcCode <= 599 ? err.rpcCode : null;
    const quota = status === 429 || QUOTA_RE.test(err.detail);
    // The shared detector reads provider wording; Gemini's own wording is put behind a prefix it recognises
    const detail = quota ? `Gemini quota exceeded: ${err.detail}` : err.detail;
    if (quota && !this.seat.replaying) logCliUsageLimitRejection("gemini", detail, { ...this.idFields(), pid: this.child?.pid, sessionId: this.sessionId, method: "session/prompt" }, Date.now(), this.credAccountId);
    const code = quota ? 429 : status;
    this.rejectTurn(pending, code !== null ? `Gemini turn failed (api_error_status=${code}): ${detail}` : `Gemini turn failed: ${detail}`, err.rpcCode);
  }

  /** Same union as the other seats' failed turn: failureSource / provider / resultText / proc (pid, uptimeMs, turnMs, readyMs). */
  private rejectTurn(pending: PendingTurn, message: string, acpErrorCode: number | null): void {
    this.endTurn();
    pending.reject(Object.assign(new Error(this.withStderrTail(message)), { failureSource: "cli", provider: "gemini", resultText: message, proc: this.procFacts(pending, acpErrorCode) }));
  }

  private endTurn(): void {
    this.currentTurn = null;
    this.foreignPrompt = false;
    this.seat.journal?.turnEnded();
    this.clearTimers();
  }

  /** `inputTokens` already contains the cached part (the API's promptTokenCount). No tokens ⇒ undefined, not a made-up 0. */
  private usageOf(raw: unknown): RunUsage | undefined {
    if (!isObject(raw)) return undefined;
    const n = (k: string): number => (typeof raw[k] === "number" && Number.isFinite(raw[k]) ? Math.max(0, raw[k] as number) : 0);
    const inputTokens = n("inputTokens");
    const outputTokens = n("outputTokens");
    if (inputTokens <= 0 && outputTokens <= 0) return undefined;
    const cached = Math.min(inputTokens, n("cachedReadTokens"));
    const model = this.effectiveModel ?? this.opts.model;
    return { inputTokens, outputTokens, ...(model ? { model } : {}), ...(cached > 0 ? { cacheReadTokens: cached } : {}) };
  }

  private failCurrentTurn(err: unknown): void {
    const pending = this.currentTurn;
    if (!pending) return;
    this.endTurn();
    pending.reject(err instanceof Error ? err : new Error(messageOf(err)));
  }

  private onProcessError(err: Error): void {
    if (this.killedBy === null) this.killedBy = "process_error";
    log.error("Gemini ACP process error", {
      ...this.idFields(),
      pid: this.child?.pid,
      sessionId: this.sessionId,
      err: err.message,
    });
    this.failAll(new Error(this.withStderrTail(`Gemini ACP error: ${err.message}`), { cause: err }));
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.disarmCancelWatch?.();
    this.disarmCancelWatch = null;
    const wasClosing = this.closing;
    // The killer-side ledger is asked only when this session cannot attribute the exit itself; a session the agent
    // collected (control plane unreachable) is attributed to that
    const agentKill = agentKilledBy(this.child);
    const intent = this.killedBy || agentKill ? null : lookupKillIntent(this.child?.pid ?? null, Date.now(), signalOfExit(code, signal).signalName);
    const killedBy = this.killedBy
      ?? agentKill
      ?? intent?.source
      ?? (signal !== null ? "signal" : code === 0 ? "natural_exit" : "nonzero_exit");
    // The one terminal line: it carries every field of the lines that are debug (spawn: cwd / model / effort / resume / mock; ready: readyMs + slow breakdown)
    this.procSpan().end("Gemini ACP closed", {
      ...this.idFields(),
      ...(this.opts.phaseOf?.() ? { phase: this.opts.phaseOf() } : {}),
      pid: this.child?.pid,
      sessionId: this.sessionId,
      code,
      signal,
      killedBy,
      ...(killedBy === "cancel"
        ? { reason: this.cancelReason, ...(this.cancelGraceMs !== null ? { graceMs: this.cancelGraceMs } : {}), ...(this.cancelFacts ?? {}) }
        : {}),
      ...(intent ? { killIntent: { source: intent.source, reason: intent.reason, signal: intent.signal, ageMs: Math.max(0, Date.now() - intent.at) } } : {}),
      hadCurrentTurn: !!this.currentTurn,
      cwd: this.opts.cwd ?? null,
      model: this.opts.model ?? null,
      effort: this.opts.effort ?? null,
      resume: this.opts.resumeSessionId ?? null,
      ...resumeLogFields(this.opts, null),
      mock: !!this.opts.spawnOverride,
      readyMs: this.readyMs,
      ...(this.readySlowBreakdown ? { breakdown: this.readySlowBreakdown } : {}),
      ...(this.opts.closeContext?.() ?? {}),
    });
    this.usable = false;
    this.closing = true;
    this.clearTimers();
    this.opts.onPidChange?.(null);
    if (this.inAskUserCall) {
      this.inAskUserCall = false;
      this.opts.callbacks?.onAskUserStateChange?.(false);
    }
    this.externalAskWaiting = false;
    this.tools.clear();
    const closeError = Object.assign(new Error(this.withStderrTail(`Gemini ACP exited (code=${String(code)}, signal=${String(signal)}, killedBy=${killedBy})`)), agentKill ? { code: agentKill } : {});
    if (wasClosing) {
      for (const pending of this.requests.values()) pending.reject(closeError);
      this.requests.clear();
      const turn = this.currentTurn;
      this.currentTurn = null;
      this.foreignPrompt = false;
      if (turn) turn.resolve({ text: turn.text, sessionId: this.sessionId ?? undefined });
    } else {
      this.failAll(closeError);
    }
    this.child = null;
    this.seat.closeJournal();
    this.releaseSeatFiles();
    unregisterLiveSeat(this);
    this.closeResolve();
  }

  /** Config directory of this process (Studio view; the engine seat records it in the journal tag); none ⇒ null. */
  get seatFilesDir(): string | null {
    return this.seatFiles?.dir ?? null;
  }

  private releaseSeatFiles(): void {
    const files = this.seatFiles;
    this.seatFiles = null;
    if (files) void files.remove();
  }

  private failAll(err: Error): void {
    for (const pending of this.requests.values()) pending.reject(err);
    this.requests.clear();
    this.failCurrentTurn(err);
  }

  /** `waitMs` = the remainder when the link comes back; default the full budget. */
  private armProgressWatchdog(waitMs?: number): void {
    const timeout = this.opts.firstProgressTimeoutMs;
    if (!timeout || this.seat.transportDown) return;
    const ms = waitMs ?? this.budgets.arm("progress", timeout);
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      this.expireWatchdog("first_progress", timeout, `Gemini produced no output within ${Math.round(timeout / 1000)}s — the model may be unavailable`);
    }, ms);
  }

  private clearProgressWatchdog(): void {
    if (!this.progressTimer) return;
    clearTimeout(this.progressTimer);
    this.progressTimer = null;
  }

  private resetIdleTimer(waitMs?: number): void {
    if (!this.currentTurn || this.inAskUserCall || this.externalAskWaiting) return;
    if (this.seat.transportDown) return;
    if (this.watchdogHold?.active) return;
    this.clearIdleTimer();
    this.idleSince = Date.now();
    const timeout = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const ms = waitMs ?? this.budgets.arm("idle", timeout);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // The seat gave an arbiter ⇒ ask it first instead of killing
      if (this.watchdogHold && this.currentTurn && !this.closing) {
        this.watchdogHold.raise("idle", timeout);
        return;
      }
      this.expireWatchdog("idle_timeout", timeout, "Gemini CLI produced no output before the idle timeout");
    }, ms);
  }

  /** `verdict`: true = the seat's arbiter decided to abort; default = the timer expired with no arbiter. */
  private expireWatchdog(kind: "idle_timeout" | "first_progress", timeoutMs: number, message: string, verdict = false): void {
    const turn = this.currentTurn;
    if (!turn || this.closing) return;
    // The turn is taken down synchronously: reading the process tree is a round trip, and a late prompt answer must not
    // turn this into a successful turn or let the next message reuse this process
    this.usable = false;
    this.endTurn();
    if (this.killedBy === null) this.killedBy = "watchdog";
    const child = this.child;
    const facts = { idleMs: Math.max(0, Date.now() - this.idleSince), lastEvent: this.lastEvent, lastTool: this.lastTool };
    void treeSnapshot(child).then((tree) => this.watchdogVerdict(turn, kind, timeoutMs, message, verdict, child, tree, facts));
  }

  private watchdogVerdict(
    turn: PendingTurn,
    kind: "idle_timeout" | "first_progress",
    timeoutMs: number,
    message: string,
    verdict: boolean,
    child: TenantChild | null,
    tree: Array<{ pid: number; cmd: string; depth: number }>,
    facts: { idleMs: number; lastEvent: { method: string; at: number } | null; lastTool: { id: string | null; name: string; input: string; at: number; status: string } | null },
  ): void {
    const now = Date.now();
    const proc = {
      provider: "gemini", failureSource: "host_watchdog", watchdog: kind, timeoutMs,
      idleMs: facts.idleMs, pid: child?.pid ?? null,
      sessionId: this.sessionId, killedBy: "watchdog",
      model: this.opts.model ?? null, effort: this.opts.effort ?? null,
      lastEvent: facts.lastEvent ? { method: facts.lastEvent.method, agoMs: now - facts.lastEvent.at } : null,
      lastTool: facts.lastTool ? { ...facts.lastTool, agoMs: now - facts.lastTool.at } : null,
      processTree: tree.slice(0, PROCESS_TREE_DISPLAY_LIMIT), deepestChild: deepestProcess(tree),
      ...(verdict ? { verdict: "abort" } : {}),
    };
    log.warn("Gemini watchdog expired", { ...this.idFields(), ...proc });
    turn.reject(Object.assign(new Error(this.withStderrTail(message)), { failureSource: "host_watchdog", provider: "gemini", proc }));
    this.killTreeEscalating(child);
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearTimers(): void {
    this.clearIdleTimer();
    this.clearProgressWatchdog();
    // Called where a turn ends or the process closes: an open watchdog question is withdrawn with it
    this.watchdogHold?.release(this.child && !this.closing ? "turn_end" : "closed");
  }

  private withStderrTail(message: string): string {
    return this.stderrTail ? `${message} | stderr tail: ${this.stderrTail}` : message;
  }

  /** No `(gemini-acp)` lifecycle without a non-empty Studio owner: failing fast beats writing null and guessing the
   *  project from neighbouring lines. `adoptedOwner` is given by adopt only (an idle process has no ambient turn). */
  private captureProcessIdentity(adoptedOwner?: string): void {
    const projectId = this.opts.projectId.trim();
    const ownerTurnId = this.currentStudioTurnId() ?? (adoptedOwner?.trim() || null);
    if (!projectId || !ownerTurnId) {
      throw new Error("Gemini ACP spawn requires non-empty projectId and Studio turnId");
    }
    this.processIdentity = { projectId, ownerTurnId };
    this.servedStudioTurnId = ownerTurnId;
  }

  private idFields(): {
    projectId: string;
    turnId: string;
    ownerTurnId: string;
    servedTurnId: string;
    atTurnId: string | null;
  } {
    if (!this.processIdentity) throw new Error("Gemini ACP process identity is not initialized");
    const servedTurnId = this.servedStudioTurnId ?? this.processIdentity.ownerTurnId;
    return {
      projectId: this.processIdentity.projectId,
      // `turnId` is the compatibility column: the Studio turn this pid served last
      turnId: servedTurnId,
      ownerTurnId: this.processIdentity.ownerTurnId,
      servedTurnId,
      atTurnId: this.currentStudioTurnId(),
    };
  }

  /** Lines written before the identity exists (a spawn that failed while preparing the seat files). */
  private safeIdFields(): Record<string, unknown> {
    return this.processIdentity ? this.idFields() : { projectId: this.opts.projectId, turnId: this.currentStudioTurnId(), ownerTurnId: null, servedTurnId: null, atTurnId: this.currentStudioTurnId() };
  }

  /** Only a dispatch accepted by sendMessage counts as "this pid served that turn". */
  private markStudioTurnServed(): void {
    const turnId = this.currentStudioTurnId();
    if (turnId) this.servedStudioTurnId = turnId;
  }

  private currentStudioTurnId(): string | null {
    const turnId = this.opts.currentTurnId()?.trim() ?? "";
    return turnId || null;
  }

  /** spawn → ready in three segments on one monotonic clock: process start / initialize / session new|load. */
  private readyBreakdown(now: number): Record<string, number> {
    const procMs = this.procAt > 0 ? Math.max(0, Math.round(this.procAt - this.spawnedAt)) : -1;
    const initializeBase = this.procAt > 0 ? this.procAt : this.spawnedAt;
    const initializeMs = this.initializeAt > 0 ? Math.max(0, Math.round(this.initializeAt - initializeBase)) : -1;
    const sessionBase = this.initializeAt > 0 ? this.initializeAt : initializeBase;
    const sessionMs = Math.max(0, Math.round(now - sessionBase));
    return { procMs, initializeMs, sessionMs };
  }

  private logReady(): void {
    if (this.readyLogged || this.spawnedAt === 0) return;
    this.readyLogged = true;
    const now = performance.now();
    const readyRawMs = Math.max(0, now - this.spawnedAt);
    const readyMs = Math.round(readyRawMs);
    // Frozen here: the ready line is debug, the closing line answers for it
    this.readyMs = readyMs;
    this.readySlowBreakdown = readyRawMs > readySlowMs() ? this.readyBreakdown(now) : null;
    this.procSpan().stage("Gemini ACP ready", {
      ...this.idFields(),
      pid: this.child?.pid,
      sessionId: this.sessionId,
      readyMs,
      ...(readyRawMs > readySlowMs() ? { breakdown: this.readyBreakdown(now) } : {}),
    });
  }

  /** The whole tree: one `proc.signal SIGTERM scope:tree`; the agent finds the tree on the worker machine and adds KILL
   *  after 5 s. The root pid goes into `pids`: the dead-side lookup matches on it. */
  private killTreeEscalating(child: TenantChild | null = this.child): void {
    if (!child) return;
    killTenant(child, "SIGTERM", {
      source: "gemini_tree_kill",
      reason: this.cancelReason ?? this.killedBy ?? "tree kill",
      pids: child.pid ? [child.pid] : [],
      projectId: this.opts.projectId ?? null,
    });
  }
}

/** Text of an ACP content block (`{type:"text", text}`); anything else ⇒ "". */
function textOf(content: unknown): string {
  return isObject(content) && content["type"] === "text" && typeof content["text"] === "string" ? content["text"] : "";
}

/** MCP server and tool of a permission request (`toolCall._meta["gemini-cli"].mcp`); absent for built-in tools. */
function mcpMetaOf(toolCall: JsonObject): { server: string; tool: string } | null {
  const meta = isObject(toolCall["_meta"]) ? toolCall["_meta"]["gemini-cli"] : null;
  const mcp = isObject(meta) ? meta["mcp"] : null;
  if (!isObject(mcp) || typeof mcp["server_name"] !== "string" || typeof mcp["tool_name"] !== "string") return null;
  return { server: mcp["server_name"], tool: mcp["tool_name"] };
}

/** One server of the rendered config in ACP shape: stdio `{name, command, args, env:[{name,value}]}`, or
 *  `{type:"http"|"sse", name, url, headers:[{name,value}]}`. */
function acpMcpServer(name: string, entry: McpEntry): JsonObject {
  const pairs = (o: Record<string, string>) => Object.entries(o).map(([k, value]) => ({ name: k, value }));
  if (entry.url) return { type: entry.type === "sse" ? "sse" : "http", name, url: entry.url, headers: pairs(entry.headers) };
  return { name, command: entry.command, args: entry.args, env: pairs(entry.env) };
}
