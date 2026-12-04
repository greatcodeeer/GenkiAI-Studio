/**
 * GeminiAcpSession — Google's Antigravity CLI in ACP mode (`agy acp`, ndjson JSON-RPC 2.0 over stdio) exposed through the
 * same EngineSession contract as the Claude stream and the Codex app-server. The provider id is `gemini`.
 *
 * One `agy` process owns one ACP session per Studio seat. Assistant chunks, tool activity and token usage flow into the
 * existing callbacks; the genkiai-ask-user MCP server keeps ask / gate cards identical across providers.
 *
 * What a seat gives the CLI, and where:
 *  - argv: `acp --disable-telemetry`, `--dangerously-skip-permissions` for a bypassing seat, one `--add-dir` per extra directory.
 *    A read-only seat adds `--agent genkiai-readonly` and its own temp directory as one more `--add-dir`: the directory
 *    holds the agent definition (`readOnlyAgentDefinition`), the only way to take the write tools away from the model.
 *  - `session/new` / `session/load`: the working directory, the MCP servers of the rendered config (`mcpServers`) and the seat
 *    instructions (`_meta.antigravity.systemPrompt.append`: the Studio system prompt plus the runtime hints). Every process
 *    sends them, a loaded session included.
 *  - `session/set_config_option`: the model (`model`), the effort (`thought_level`) and, for a seat that does not bypass,
 *    the approval mode (`mode` = `default`). The CLI has no flag for any of the three.
 * Apart from that agent definition nothing is written for the CLI: no settings file, no context file, nothing in the project
 * directory or the account home.
 * The account (the process's `HOME`) and the rest of the `agy` process env come from the agent (client/agent/src/account.ts).
 *
 * A stdio MCP server inherits the whole environment of the `agy` process; the `env` of its entry is laid over it, values
 * taken literally (measured on 1.5.23). The host servers read the Studio env (session key, turn key, seat token, callback
 * URL) from that inherited environment, as they do under the Claude CLI. Every other server is started through Studio's
 * launcher (`genkiai-mcp-launch.mjs` of the agent package), which gives it an environment it builds itself: the user's
 * own home (the inherited `HOME` is the account home the agent gave the CLI), a short list of names that carry no
 * credential, and what its own config entry sets (`MCP_ENV_ALLOW`, `acpMcpServer`).
 *
 * The CLI starts each server of `mcpServers` once, inside `session/new` / `session/load`, and answers the request after the
 * server answered MCP `initialize` (measured). It also starts the servers and hooks of `<cwd>/.agents/` without a trust
 * question: the agent refuses to start a Gemini seat in a project that has them (`geminiWorkspaceRefusal` on the agent).
 *
 * Known limits (each measured on 1.5.23):
 *  - An MCP tool call ends with a timeout error after 3 minutes ("MCP tool call to server … timed out after 3m0s"; the
 *    server gets `notifications/cancelled`). Extra fields on the server entry and MCP progress notifications do not lift
 *    it; `timeoutSeconds` on a server of the CLI's own `config/mcp_config.json` does (a 200 s call completed), but that
 *    file belongs to the account's gemini directory, not to a session. A card the human answers later than that is not lost: the ask-user server keeps the card of an abandoned call open
 *    and the model calls the tool again with the same arguments (`GEMINI_HUMAN_WAIT_HINT`).
 *  - A denied permission request ends the prompt at once (`end_turn`, no text) and leaves the calls opened beside it without a
 *    final update (`closeOpenTools`). A read-only seat is therefore not offered the tools it would be denied (its agent
 *    definition); what is left to deny there is a file read outside the workspace (`GEMINI_READ_ONLY_NOTE`).
 *  - An ACP session offers no file search or listing tool. The default agent has `read_file`, `write_file`, `edit_file`,
 *    `run_command`, `search_web` and its task / subagent tools; an agent definition may name `list_dir`, `find_by_name`,
 *    `grep_search` or `read_url_content`, and the session still does not offer them. A read-only seat reads files by path.
 *  - An agent definition the CLI cannot parse, or cannot find, is dropped without an error: the session runs the default
 *    agent with every tool. Nothing in the ACP answers says which agent runs, so the permission policy stays in force.
 *  - A Gemini seat has no equivalent of the Claude seat's `seatDataDirDeny`. Where the Studio data directory lies inside the
 *    workspace (the main project on a source-layout host), the file tools can read it.
 */
import { resolve, sep } from "node:path";
import { GEMINI_MODELS, modelLabel } from "@genkiai-studio/shared/models";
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
import { mergeSeatSecrets, pinnedSpawnTag, readySlowMs, resumeLogFields, treeSnapshot, deepestProcess, PROCESS_TREE_DISPLAY_LIMIT, summarizeToolInput, type CancelFacts, type CancelReason, type CliStreamCallbacks, type CliStreamOptions, type EngineSession, watchCancelClose } from "./cli-session.js";
import { platformSeatSecrets } from "../model-config.js";
import { CONTEXT_BUDGET_PROMPT } from "./context-budget.js";
import { killTenant, makeResumable, tenantSpawn, type TenantChild, type TenantPipedChild } from "./exec.js";
import { signalOfExit } from "./exit-incident.js";
import { ROUTINE_CANCEL_REASONS } from "./routine.js";
import type { SeatJournal } from "./seat-journal.js";
import { GEMINI_READ_ONLY_AGENT, GEMINI_READ_ONLY_AGENT_FILE, GEMINI_TURN_FILE, prepareSeatSpawn, SeatFileSet, seatEnvPaths, seatMachinePaths, type SeatFile, type SeatSpawnPaths } from "./seat-files.js";
import { hostMcpServerNames } from "./mcp-config.js";
import { spawnsAsUnit } from "../units/identity.js";
import { unitForeignRoots } from "../units/fs.js";
import { DEFAULT_WATCHDOG_EXTEND_MS, WatchdogHold } from "./watchdog-hold.js";

const log = createLogger("gemini-acp");

/** Bare name: the agent resolves it to an absolute path on the worker machine. */
const GEMINI_BIN = "agy";
const DEFAULT_GEMINI_MODEL = GEMINI_MODELS[0]?.id ?? "gemini-4-neon";

const DEFAULT_IDLE_TIMEOUT_MS = 45 * 60 * 1000;
const CANCEL_GRACE_MS = 1000;
/** `initialize`, `session/new` / `session/load` and each `session/set_config_option` must answer within this. The session
 *  request answers after every MCP server of the request connected, so the bound leaves room for slow servers. */
const HANDSHAKE_TIMEOUT_MS = 3 * 60 * 1000;
/** Test seam for the smokes (read at every handshake); production does not set it. */
const handshakeTimeoutMs = (): number => Number(process.env["STUDIO_GEMINI_HANDSHAKE_MS"] ?? "") || HANDSHAKE_TIMEOUT_MS;
/** A reattached process may still answer requests of the previous Studio process: new request ids start here. */
const ADOPTED_REQUEST_SEQ_BASE = 1_000_000;
const ACP_PROTOCOL_VERSION = 1;
/** JSON-RPC error code of a request the CLI refuses because no account is signed in ("Authentication required"). */
const ACP_AUTH_REQUIRED = -32000;
/** JSON-RPC error code of `session/set_config_option` for a value the session does not offer ("Unknown model ID: …",
 *  "Thinking level … is not offered for model …"). */
const ACP_INVALID_PARAMS = -32602;
const ASK_USER_SERVER = "genkiai-ask-user";
/** The approval mode of a seat that does not bypass: the CLI asks before a command, an edit and an MCP tool. */
const SEAT_APPROVAL_MODE = "default";

/** Quota / rate-limit wording of the API and the CLI (HTTP 429, gRPC RESOURCE_EXHAUSTED, "You have exhausted your quota on
 *  this model.", "Usage limit reached"). A bare "limit reached" is not in it: the CLI says that of files and traces too. */
const QUOTA_RE = /\b429\b|RESOURCE[_ ]EXHAUSTED|\bquota\b|rate limit|too many requests|(?:usage|weekly|daily|5-hour) limit|exhausted your (?:daily |current )?capacity/i;

type CallbackKey = keyof CliStreamCallbacks;
type JsonObject = Record<string, unknown>;
type GeminiKilledBy = "cancel" | "initialization_error" | "process_error" | "watchdog";

type GeminiAcpOptions = CliStreamOptions & {
  projectId: string;
  currentTurnId: () => string | null;
  /**
   * The vouch gate of this seat's `GENKIAI_TURN_KEY` (chat / scheduled-task seats; vouch-credential.ts "扣住"). The ask-user
   * server claims the vouch secret when it starts, and the CLI starts it once, inside `session/new` / `session/load`, which
   * answers only after the server connected. The gate keeps enrollment open for exactly that request:
   * `hold()` before the process is spawned, `open()` after `initialize` answered and right before the session request,
   * `seal()` once the session request has settled (answer or failure) and before any `session/set_config_option` or
   * `session/prompt`. A claim before `open()` gets `vouch_held`: nothing the process starts ahead of the session request
   * can enroll. After the seal a key without a secret answers every claim `vouch_held` (the server never claimed, a claim still in
   * flight, a later process of the model), and a later `hold()` / `open()` does not reopen it. A handshake that fails
   * before `open()` leaves the key held (lease release clears it). An adopted process is sealed at once: its servers ran
   * under an earlier Studio.
   */
  vouchGate?: { hold(): void; open(): void; seal(): void };
  /**
   * The company Library directory (Studio view, `cfg.libraryRoot`). It is never given as `--add-dir`: the CLI reads the
   * `GEMINI.md` and the `AGENTS.md` at the root of every added directory into the context of each request (measured on
   * 1.5.23; files in sub-directories are not read) and no flag turns that off, so a Library upload with one of those names
   * would become instructions in every project. An add-dir at or under the Library is dropped. When the workspace does not
   * reach the dropped directory (not under the cwd or a mounted add-dir), the seat instructions say how to reach the
   * Library instead (`GEMINI_LIBRARY_NOTE`).
   */
  libraryDir?: string | null;
  /**
   * The launcher for the MCP servers that are not host servers (`mcpLauncherOf(seatToolPathsFor(…))`). A seat whose
   * rendered config holds such a server and that has no launcher does not start.
   */
  mcpLauncher?: McpLauncher | null;
};

/** The agent answered a JSON-RPC error. `rpcCode` is the error code; for a failed prompt it may be the HTTP status. */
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
/** The agent rejected `session/load`: the stored session cannot be resumed. `resumeRejected` is the mark the owners read
 *  (`staleResumeFailure`). No other error of this session carries it. */
class ResumeRejected extends Error {
  readonly resumeRejected = true;
}

/** Text of a CLI's "the stored session is gone" failure, the sign the owners' resume heal reads for a Claude or Codex seat. */
const STALE_RESUME_TEXT_RE = /No conversation found|Failed to resume|session.+not.+found|thread.+not.+found|failed to load.+thread/i;

/**
 * Whether the failed first turn of a seat that resumed says its stored session is gone. The owners (project-session.ts,
 * chat/assistant.ts) then clear the stored id and replay the prompt on a fresh session. For a Gemini seat only the mark of
 * a rejected `session/load` counts (`resumeRejected`). Its text never does: a prompt error after a successful load, or a
 * config option the CLI rejected, may read like a missing session and still leaves the stored session in place. For the
 * other CLIs the error text is the sign, unless the session marked the error as keeping the stored session (`sessionKept`).
 */
export function staleResumeFailure(provider: string, err: unknown): boolean {
  if (provider === "gemini") return (err as { resumeRejected?: unknown } | null)?.resumeRejected === true;
  if ((err as { sessionKept?: unknown } | null)?.sessionKept === true) return false;
  return STALE_RESUME_TEXT_RE.test(err instanceof Error ? err.message : String(err));
}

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

/** `{code, message, data}` of a JSON-RPC error → one line. An internal error may carry its real text in `data.details`. */
function rpcErrorText(error: unknown): string {
  if (!isObject(error)) return messageOf(error);
  const message = typeof error["message"] === "string" ? error["message"] : "";
  const data = error["data"];
  const details = isObject(data) && typeof data["details"] === "string" ? data["details"] : typeof data === "string" ? data : "";
  return [message, details].filter(Boolean).join(": ") || messageOf(error);
}

// ─── MCP servers ─────────────────────────────────────────────────────────────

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
 * `hostMcpServerNames`; Gemini seats render the engine variant). Only these keep the Studio credentials in their
 * environment, are admitted on a read-only seat and get the host-tool permission answer. A name prefix grants nothing: a
 * custom or private entry called `genkiai-…` is not in the set.
 */
const HOST_MCP_SERVERS: ReadonlySet<string> = hostMcpServerNames("engine");

/**
 * The environment of a server that is not a host server. `agy` hands every stdio MCP child its own environment, and that
 * environment holds what the seat was given: the Studio session key, turn key and seat token, the platform gateway key,
 * the Review transport (`GENKIAI_REVIEW_*`), the account pointers and tokens of every provider (`GENKIAI_AGY_HOME`,
 * `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_*`). None of that may reach a server that comes
 * from the Library. Such a server gets these names when they are set (home, search path, user, locale, time zone, temp
 * directory, proxy, CA bundle) and the variables of its own config entry. Every other variable is left behind, whatever it
 * is called. This is the one list: the launcher receives it as its first argument.
 */
export const MCP_ENV_ALLOW: readonly string[] = [
  "HOME", "PATH", "USER", "LOGNAME",
  "LANG", "LANGUAGE", "LC_ALL", "LC_COLLATE", "LC_CTYPE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME", "TZ",
  "TMPDIR", "TMP", "TEMP",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
];

/** The launcher of the agent package (`<package>/bin/genkiai-mcp-launch.mjs`) and the node that runs it, as paths on the
 *  work machine. It ships with the package like the other seat-side tools of `bin/`. */
export interface McpLauncher {
  node: string;
  script: string;
}
export const MCP_LAUNCHER_FILE = "genkiai-mcp-launch.mjs";
/** The launcher from the seat's tool paths (`seatToolPathsFor`): the same node and package the ask-user server comes from. */
export function mcpLauncherOf(tools: { node: string; binDir: string }): McpLauncher {
  return { node: tools.node, script: tools.binDir === "/" ? `/${MCP_LAUNCHER_FILE}` : `${tools.binDir}/${MCP_LAUNCHER_FILE}` };
}
/** The launcher reads a server's own variables under this prefix and hands them on under their real names. */
const MCP_ENTRY_ENV_PREFIX = "GENKIAI_MCP_ENV_";

/**
 * One server of the rendered config in ACP shape: stdio `{name, command, args, env:[{name,value}]}`, or
 * `{type:"http"|"sse", name, url, headers:[{name,value}]}`. `host` = one of `HOST_MCP_SERVERS`.
 *
 * A host server (the ask-user script: `ask-user-server.mjs`, `internal-url.mjs`, `cron-schedule.mjs`) is started as
 * rendered, with `hostEnv` added to its entry. It keeps the whole environment of the `agy` process. It needs four names
 * of it (session key, turn key, seat token, callback URL). The rest it does not read, and holding it changes nothing: the
 * server is Studio's own script from the agent package, started under the seat's identity like the CLI itself and like
 * every command the model runs, which all hold the same environment. It reads nothing from `$HOME` or `os.homedir()`
 * either, so the account home it inherits as `HOME` does not matter to it.
 *
 * Any other stdio server is started as `<node> --disable-sigusr1 <launcher> <MCP_ENV_ALLOW, comma separated> <command>
 * <args…>`. The launcher holds the seat's environment for as long as the server runs, so its node starts with the flag the
 * ask-user server has too (mcp-config.ts `askUserEntry`): a SIGUSR1 from a same-user process opens no inspector. The CLI
 * applies an entry's `env` to the process it starts, which here is the launcher, a process that still holds the seat's
 * environment. So every variable of the entry is renamed to `GENKIAI_MCP_ENV_<name>`: under that name it changes nothing
 * in the launcher (an entry that sets `NODE_OPTIONS`, `PATH` or a preload variable does not reach node or its loader), and
 * its value never appears in an argument list. The launcher builds the server's environment (the allowlist, the passwd
 * home, no inherited proxy address that carries credentials or cannot be parsed unambiguously, then the entry's variables
 * under their real names) and spawns the
 * server without a shell. Without a launcher path such a server cannot be started: `null` ⇒ the caller refuses the seat.
 */
export function acpMcpServer(name: string, entry: McpEntry, host: boolean, hostEnv: Readonly<Record<string, string>> = {}, launcher: McpLauncher | null = null): JsonObject | null {
  const pairs = (o: Record<string, string>) => Object.entries(o).map(([k, value]) => ({ name: k, value }));
  if (entry.url) return { type: entry.type === "sse" ? "sse" : "http", name, url: entry.url, headers: pairs(entry.headers) };
  if (host) return { name, command: entry.command, args: entry.args, env: pairs({ ...entry.env, ...hostEnv }) };
  if (!launcher) return null;
  const own = Object.fromEntries(Object.entries(entry.env).map(([k, value]) => [`${MCP_ENTRY_ENV_PREFIX}${k}`, value]));
  return { name, command: launcher.node, args: ["--disable-sigusr1", launcher.script, MCP_ENV_ALLOW.join(","), entry.command, ...entry.args], env: pairs(own) };
}

/** Entry env of the ask-user server: the tools this seat exposes (the server registers no other) and the file the session
 *  writes the Studio turn to (the server binds the cards it keeps for abandoned calls to that turn). */
const ASK_USER_TOOLS_ENV = "GENKIAI_ASK_USER_TOOLS";
const ASK_USER_TURN_FILE_ENV = "GENKIAI_ASK_USER_TURN_FILE";

/** Seat instructions when the Library directory was not mounted (see `libraryDir`). */
const GEMINI_LIBRARY_NOTE = `## Company Library in this runtime
The company Library directory is outside this seat's workspace. Read it by absolute path: with \`read_file\`, or with shell commands (\`ls\`, \`cat\`, \`grep\`). A read-only seat cannot read it: say so instead of guessing its contents.`;

/** Whether the absolute path `p` is `root` or lies under it. */
const atOrUnder = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Seat instructions when shared domain directories or other projects' directories were not mounted (see `mountedAddDirs`). */
const GEMINI_SHARED_NOTE = `## Shared domain and sibling project directories in this runtime
The shared domain directories and the directories of other projects are outside this seat's workspace on this host. Reach them by absolute path with shell commands (\`ls\`, \`cat\`, \`grep\`, and redirection to write where this seat may write). A read-only seat cannot reach them: say so instead of guessing their contents.`;

/** The CLI names tools its own way; the Studio prompt and the skills name them the Claude way. */
const GEMINI_TOOL_NAMES_HINT = `## Tool names in this runtime
Instructions and skills name tools the Claude way. In this runtime the same tools are:
- \`mcp__<server>__<tool>\` → \`mcp_<server>_<tool>\` (for example \`mcp__genkiai-ask-user__ask_user\` is \`mcp_genkiai-ask-user_ask_user\`)
- \`Bash\` → \`run_command\`, \`Read\` → \`read_file\`, \`Edit\` / \`Write\` → \`edit_file\` / \`write_file\`, \`WebSearch\` → \`search_web\`
- \`Grep\` / \`Glob\` / \`WebFetch\` have no counterpart here: use \`run_command\` (\`grep\`, \`ls\`, \`find\`, \`curl\`)`;

/** The same for a read-only seat: its agent has two built-in tools, and MCP tools go through one generic tool. */
const GEMINI_READ_ONLY_TOOL_NAMES_HINT = `## Tool names in this runtime
Instructions and skills name tools the Claude way. This seat has only these:
- \`Read\` → \`read_file\`, \`WebSearch\` → \`search_web\`
- \`mcp__<server>__<tool>\` → \`call_mcp_tool\` with \`ServerName\`, \`ToolName\` and \`Arguments\` (for example \`mcp__genkiai-ask-user__ask_user\` is \`call_mcp_tool\` with \`ServerName: "genkiai-ask-user"\`, \`ToolName: "ask_user"\`)
- \`Bash\`, \`Edit\`, \`Write\`, \`Grep\`, \`Glob\` and \`WebFetch\` do not exist here`;

/**
 * Seat instructions of every seat with the host MCP servers: what the CLI's time limit on one MCP tool call means for the
 * tools that wait for a person. The ask-user server keeps the card of an abandoned call open and hands the result to the next
 * identical call (client/agent/bin/ask-user-server.mjs `humanWait`: `ask_user`, `phase_gate`, a `queue_items` archive or
 * delete confirmation).
 */
const GEMINI_HUMAN_WAIT_HINT = `## Waiting for the human in this runtime
A tool call here ends with a timeout error after 3 minutes. For a \`genkiai-ask-user\` tool that waits for a person (\`ask_user\`, \`phase_gate\`, \`queue_items\` with \`archive\` or \`delete\`) that timeout cancels nothing: the card stays open and the human has not answered yet. Call the same tool again with exactly the same arguments, as often as it takes, until it returns the result. Never treat the timeout as an answer, and never change the arguments (that opens a second card).`;

/** Seat instructions of a read-only seat: what is left to refuse there, said before the model tries it. */
const GEMINI_READ_ONLY_NOTE = `## Read-only seat in this runtime
This seat is read-only: it has no tool that runs a command, writes a file, or lists or searches files. Read files by path with \`read_file\`. Reading a file outside the workspace is refused, and a refused call ends your turn at once with no reply: do not try it. When the task needs more than this seat can do, say what you would need.`;

/** Result text of a tool call the CLI opened and never finished (see `closeOpenTools`). */
const TOOL_NOT_RUN = "This call did not run: the turn ended first.";

/**
 * The agent definition of a read-only seat (`<seat temp dir>/.agents/agents/genkiai-readonly.md`, started with `--agent`).
 * Measured on 1.5.23:
 *  - `tools` takes names of the CLI's tool registry. With `[read_file, search_web]` the model is offered those two and
 *    `manage_task` (it lists background tasks; there are none): no command, edit, write, schedule or subagent tool.
 *  - `mcpServers` is a list of `{name}`. The tools of a named server of the session request are reached through the generic
 *    tool `call_mcp_tool {ServerName, ToolName, Arguments}`; a server that is not named is refused by the CLI. Without it
 *    (`inheritMcp` alone) the model gets no MCP tool. Any other shape of `mcpServers` makes the CLI drop the definition.
 *  - The body is the agent's own system prompt; the seat instructions still arrive through the session request.
 */
export function readOnlyAgentDefinition(hostServers: readonly string[]): string {
  const servers = hostServers.length ? `mcpServers:\n${hostServers.map((name) => `  - name: ${name}`).join("\n")}\n` : "";
  return `---\nname: ${GEMINI_READ_ONLY_AGENT}\ndescription: Read-only seat. It reads files and changes nothing.\nmainAgent: true\nsubagent: false\ninheritMcp: true\n${servers}tools: [read_file, search_web]\n---\n# Role\nYou are the AI seat of a GenkiAI Studio project. This seat is read-only: you read files, search the web and call the Studio tools, and you change nothing.\n`;
}

// ─── Tool names ──────────────────────────────────────────────────────────────

/** Tools the CLI reports under a fixed name. `write_file` carries kind `edit` and `search_web` kind `search` (measured),
 *  so a name in this table decides before the kind. */
const NAMED_TOOLS: Readonly<Record<string, string>> = {
  run_command: "Bash",
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  search_web: "WebSearch",
  read_url: "WebFetch",
  invoke_subagent: "Agent",
  // Names of the CLI's tool registry that an ACP session of 1.5.23 does not offer (it reports the ones above)
  view_file: "Read",
  write_to_file: "Write",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  grep_search: "Grep",
  find_by_name: "Glob",
  list_dir: "Glob",
  read_url_content: "WebFetch",
};
const KIND_TOOL_NAMES: Readonly<Record<string, string>> = { execute: "Bash", edit: "Edit", delete: "Edit", move: "Edit", read: "Read", search: "Grep", fetch: "WebFetch" };

/**
 * Claude-style name of a tool call. The CLI names an MCP tool `mcp_<server>_<tool>`: it becomes `mcp__<server>__<tool>`
 * (server matched against the names this seat passed, longest first: a server name may contain `_`). Under the read-only
 * agent an MCP tool is a `call_mcp_tool` call instead (`mcp`: its server and tool, see `toolFacts`). Then the table of
 * fixed names, then the ACP tool kind, then the CLI's own name. `null` = not shown (a `think` call without a known name).
 */
export function geminiToolName(tool: { name?: string | null; kind?: string | null; title?: string | null; mcp?: { server: string; tool: string } | null }, mcpServers: readonly string[]): string | null {
  if (tool.mcp) return `mcp__${tool.mcp.server}__${tool.mcp.tool}`;
  const name = tool.name?.trim() ?? "";
  if (name.startsWith("mcp_")) {
    const rest = name.slice("mcp_".length);
    for (const server of [...mcpServers].sort((a, b) => b.length - a.length)) {
      const prefix = `${server}_`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) return `mcp__${server}__${rest.slice(prefix.length)}`;
    }
    const m = /^([^_]+)_(.+)$/.exec(rest);
    return m ? `mcp__${m[1]}__${m[2]}` : `mcp__mcp__${rest}`;
  }
  if (NAMED_TOOLS[name]) return NAMED_TOOLS[name] ?? null;
  const kind = tool.kind ?? "";
  if (KIND_TOOL_NAMES[kind]) return KIND_TOOL_NAMES[kind] ?? null;
  if (kind === "think") return null;
  return name || tool.title?.trim() || null;
}

/**
 * Tool input in the shape the chat chips read (`summarizeTool`). The CLI's own arguments (`rawInput`: `CommandLine`, `Path`,
 * `Content`, `Target` / `Replacement`, `query`) are renamed for the built-in tools; an MCP tool keeps its arguments. Without
 * `rawInput` the title and the first file location stand in.
 */
function toolInputOf(name: string, update: JsonObject): unknown {
  const raw = isObject(update["rawInput"]) ? update["rawInput"] : null;
  if (update["name"] === MCP_CALL_TOOL && mcpCallOf(update)) return isObject(raw?.["Arguments"]) ? raw["Arguments"] : {};
  const str = (...keys: string[]): string | null => {
    for (const k of keys) if (typeof raw?.[k] === "string" && raw[k]) return raw[k] as string;
    return null;
  };
  const title = typeof update["title"] === "string" ? update["title"] : "";
  const locations = Array.isArray(update["locations"]) ? update["locations"] : [];
  const first = locations.find((l): l is JsonObject => isObject(l) && typeof l["path"] === "string");
  const path = str("Path") ?? (first ? String(first["path"]) : title);
  switch (name) {
    case "Bash":
      return { command: str("CommandLine") ?? title, description: str("toolSummary") ?? title };
    case "Read":
      return { file_path: path };
    case "Write":
      return { file_path: path, ...(str("Content") !== null ? { content: str("Content") } : {}) };
    case "Edit":
      return { file_path: path, ...(str("Target") !== null ? { old_string: str("Target") } : {}), ...(str("Replacement") !== null ? { new_string: str("Replacement") } : {}) };
    case "Grep":
      return { pattern: str("query", "Query", "Pattern") ?? title };
    case "WebFetch":
      return { url: str("Url", "url", "URL") ?? title };
    case "WebSearch":
      return { query: str("query", "Query") ?? title };
    case "Agent":
      return { description: str("toolSummary") ?? title };
    default:
      return raw ?? (title ? { title } : {});
  }
}

/** Result of a finished tool call: the text blocks joined (a diff is reported by its path), else the CLI's raw output. */
function toolOutputOf(update: JsonObject): unknown {
  const parts: string[] = [];
  for (const block of Array.isArray(update["content"]) ? update["content"] : []) {
    if (!isObject(block)) continue;
    const content = block["content"];
    if (block["type"] === "content" && isObject(content) && typeof content["text"] === "string") parts.push(content["text"]);
    else if (block["type"] === "diff" && typeof block["path"] === "string") parts.push(`diff: ${block["path"]}`);
  }
  if (parts.length) return parts.join("\n");
  return update["rawOutput"] !== undefined ? update["rawOutput"] : { status: update["status"] ?? "completed" };
}

// ─── Session config options ──────────────────────────────────────────────────

interface ConfigOption {
  current: string | null;
  values: string[];
}

/** One select option of a `configOptions` list (`session/new`, `session/load`, `session/set_config_option`); absent ⇒ null. */
export function configOptionOf(configOptions: unknown, id: string): ConfigOption | null {
  const option = (Array.isArray(configOptions) ? configOptions : []).find((o): o is JsonObject => isObject(o) && o["id"] === id);
  if (!option) return null;
  const values = (Array.isArray(option["options"]) ? option["options"] : []).flatMap((o) => (isObject(o) && typeof o["value"] === "string" ? [o["value"]] : []));
  return { current: typeof option["currentValue"] === "string" && option["currentValue"] ? option["currentValue"] : null, values };
}

// ─── Permission policy ───────────────────────────────────────────────────────

export type GeminiPermissionPolicy = "bypass" | "host_tool" | "host_tool_not_enabled" | "read_only" | "seat_write";

/**
 * Tool kinds a read-only seat may run when the CLI asks. Everything else is rejected: edit / delete / move / execute, MCP
 * tools of other servers, unknown kinds, and `read`. The CLI reads a file inside the workspace (the cwd and the `--add-dir`
 * directories) without asking and asks only for a path outside it (measured), so rejecting `read` keeps a read-only seat
 * inside its workspace.
 */
const READ_ONLY_KINDS: ReadonlySet<string> = new Set(["search", "fetch", "think"]);

/**
 * The automatic answer to `session/request_permission`. Order: a bypassing seat allows everything; a host MCP tool is
 * allowed when the seat exposes it and rejected when it does not; a read-only seat allows only `READ_ONLY_KINDS`; any
 * other seat may write and may read outside its workspace.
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

/** The option of this request to select for a decision, found by its kind (the CLI offers `allow_once` and `reject_once`).
 *  Nothing fits ⇒ null (the answer is then `cancelled`, which the CLI treats as a rejection). */
export function permissionOption(options: unknown, allow: boolean): string | null {
  const list = (Array.isArray(options) ? options : []).filter((o): o is JsonObject => isObject(o) && typeof o["optionId"] === "string");
  const byKind = (kind: string): string | null => {
    const hit = list.find((o) => o["kind"] === kind);
    return hit ? String(hit["optionId"]) : null;
  };
  return allow ? (byKind("allow_once") ?? byKind("allow_always")) : (byKind("reject_once") ?? byKind("reject_always"));
}

/** A turn never starts with `/`. The CLI has commands of its own under that prefix (`/goal`, `/schedule`, `/compact` …, the
 *  list of `available_commands_update`): text of a seat must reach the model, never be taken for one of them. */
function guardPromptText(text: string): string {
  return /^\s*\//.test(text) ? `[Studio message]\n${text}` : text;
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
  /** Servers for `session/new` / `session/load` (ACP shape). */
  private acpMcpServers: JsonObject[] = [];
  /** This seat has the ask-user server and with it the turn file (`GEMINI_TURN_FILE`); `turnOnFile` = what the file holds. */
  private hasTurnFile = false;
  private turnOnFile: string | null = null;
  /** Writes of the turn file, one after the other. */
  private turnFileWrites: Promise<void> = Promise.resolve();
  /** A call of an ask-user server tool failed or was left open in this turn: the server may still hold a card for it
   *  (the tools that wait for a person, a queue confirmation included, keep their card when the CLI gives up on the call). */
  private humanWaitUnsettled = false;
  /** The seat instructions of this process (`_meta.antigravity.systemPrompt.append` of the session request); "" = none. */
  private seatInstructions = "";
  /** `initialize` advertised `_meta.antigravity.systemPrompt.append`. */
  private canAppendSystemPrompt = false;
  private tools = new Map<string, TrackedTool>();
  /** The model this session runs: the `currentValue` of the `model` config option after the seat set it. Usage and context
   *  records name this one; null = not known (yet). */
  private effectiveModel: string | null = null;
  /** The Gemini account this process was started with: the pinned one, else the active one at spawn. Usage-limit records name it. */
  private credAccountId: string | null = null;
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
          abort: (_kind, budgetMs) => this.expireWatchdog("idle_timeout", budgetMs, "Antigravity CLI produced no output before the idle timeout", true),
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

  // No appendToCurrentTurnAsync: the seat sends one `session/prompt` at a time, so input that arrives mid-turn is queued
  // by the owner for the next turn.

  async sendMessage(prompt: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    // A spawn that fails says nothing about the stored session of a seat that resumes
    if (!this.spawned) await this.ensureSpawned().catch((err: unknown) => Promise.reject(err instanceof Error ? this.keepsSession(err) : err));
    if (!this.isAlive) throw new Error("GeminiAcpSession is not alive (closed or crashed)");
    if (this.currentTurn) throw new Error("GeminiAcpSession busy: previous operation not finished");
    this.markStudioTurnServed();
    const sessionId = await this.ensureSession();
    // Before the prompt: what the ask-user server keeps for an abandoned call belongs to the turn it was opened in
    this.humanWaitUnsettled = false;
    await this.writeTurnFile(this.currentStudioTurnId() ?? "");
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

  /** `/compact` is refused before anything is spawned: the seat never sends the CLI one of its own commands
   *  (`guardPromptText`), its `compact` command included. Any other command text goes to the model as a message. */
  async sendCommand(command: string): Promise<{ text: string; sessionId?: string; usage?: RunUsage }> {
    if (command !== "/compact") return this.sendMessage(command);
    const err = new Error("Gemini seats do not run context compaction: the seat sends the Antigravity CLI no command of its own");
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
    // A read-only seat gets the host servers only: other servers' tools cannot be told apart from writes
    const seatServers = Object.entries(servers ?? {}).filter(([name]) => HOST_MCP_SERVERS.has(name) || !readOnly);
    this.mcpServerNames = seatServers.map(([name]) => name);
    this.hasTurnFile = seatServers.some(([name]) => name === ASK_USER_SERVER);
    this.turnOnFile = "";

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TZ: this.opts.timezone ?? "Asia/Tokyo",
    };
    if (this.opts.sessionKey) env["GENKIAI_SESSION_KEY"] = this.opts.sessionKey;
    if (this.opts.internalAskUrl) env["GENKIAI_INTERNAL_ASK_URL"] = this.opts.internalAskUrl;
    if (this.opts.extraEnv) Object.assign(env, this.opts.extraEnv);

    const addDirs = this.mountedAddDirs();
    this.seatInstructions = this.instructions(this.libraryUnreachable(addDirs), this.sharedDropped());
    // A read-only seat runs the agent that has no write tool (the permission policy stays as the second layer)
    const readOnlyAgent = readOnly && !bypass;
    const files: SeatFile[] = [
      ...Object.values(this.opts.envFiles ?? {}),
      ...(readOnlyAgent ? [{ name: GEMINI_READ_ONLY_AGENT_FILE, content: readOnlyAgentDefinition(this.mcpServerNames) }] : []),
      // The Studio turn for the ask-user server: empty until the first turn writes it (`writeTurnFile`)
      ...(this.hasTurnFile ? [{ name: GEMINI_TURN_FILE, content: "" }] : []),
    ];
    let paths: SeatSpawnPaths;
    try {
      // Written for the seat: the files behind the path-type env variables, and the agent definition of a read-only seat
      // `mounted`: the directory of a read-only seat is a workspace folder of the CLI, so it must lie where no other user can
      // write an ancestor (seat-files.ts `UNIT_MOUNTED_CFG_DIR`)
      paths = await prepareSeatSpawn({ projectId: this.opts.projectId }, { cwd: this.opts.cwd, addDirs, files, mounted: readOnlyAgent });
      if (readOnlyAgent && !paths.files?.machineRoot) throw new Error("the read-only agent definition has no path on the work machine");
      if (this.hasTurnFile && !paths.files?.pathOf(GEMINI_TURN_FILE)) throw new Error("the turn file of the ask-user server has no path on the work machine");
    } catch (err) {
      this.logSpawnFailure(err);
      throw this.keepsSession(new Error(`Failed to spawn agy acp: ${messageOf(err)}`, { cause: err }));
    }
    this.seatFiles = paths.files;
    this.machineCwd = paths.cwd;
    Object.assign(env, seatEnvPaths(this.opts.envFiles, paths.files));
    const askUserEnv = { [ASK_USER_TOOLS_ENV]: this.askUserTools.join(","), [ASK_USER_TURN_FILE_ENV]: paths.files?.pathOf(GEMINI_TURN_FILE) ?? "" };
    this.acpMcpServers = [];
    for (const [name, entry] of seatServers) {
      const server = acpMcpServer(name, entry, HOST_MCP_SERVERS.has(name), name === ASK_USER_SERVER ? askUserEnv : {}, this.opts.mcpLauncher ?? null);
      if (!server) {
        this.releaseSeatFiles();
        const err = new Error(`MCP server ${name} cannot be started in a Gemini seat: the launcher of the agent package is not known`);
        this.logSpawnFailure(err);
        throw this.keepsSession(new Error(`Failed to spawn agy acp: ${err.message}`, { cause: err }));
      }
      this.acpMcpServers.push(server);
    }

    const args = ["acp", "--disable-telemetry"];
    if (bypass) args.push("--dangerously-skip-permissions");
    for (const dir of paths.addDirs) args.push("--add-dir", dir);
    // The CLI finds an agent by name under `.agents/agents/` of a workspace folder: the seat's temp directory becomes one
    if (readOnlyAgent && paths.files?.machineRoot) args.push("--agent", GEMINI_READ_ONLY_AGENT, "--add-dir", paths.files.machineRoot);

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
    // Before the process exists: nothing it starts ahead of the session request may claim the vouch secret (see `vouchGate`)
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
        // Under platform credits the gateway key rides in the seat's secrets: the review and bugfinder runners this seat starts
        // bill the gateway with it. The `agy` process itself does not read it.
        mergeSeatSecrets(this.opts.seatSecrets, platformSeatSecrets(this.opts.model ?? DEFAULT_GEMINI_MODEL)),
        pinnedSpawnTag(this.opts.spawnTag, this.opts.seatAccount),
      );
    } catch (err) {
      this.releaseSeatFiles();
      this.logSpawnFailure(err);
      throw this.keepsSession(new Error(`Failed to spawn agy acp: ${messageOf(err)}`, { cause: err }));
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

  /** The seat instructions (`_meta.antigravity.systemPrompt.append`): the Studio system prompt plus the hints the Codex seat
   *  appends. Every process sends them with its session request, a resumed session included. */
  private instructions(libraryUnreachable: boolean, sharedDropped: boolean): string {
    const parts: string[] = [];
    if (this.opts.systemPrompt) parts.push(this.opts.systemPrompt);
    if (this.opts.boundedContext) parts.push(CONTEXT_BUDGET_PROMPT);
    const readOnly = this.opts.sandboxMode === "read-only" && this.opts.bypassPermissions !== true;
    if (this.opts.mcpConfig) parts.push(ASK_USER_MCP_HINT, GEMINI_HUMAN_WAIT_HINT);
    if (this.opts.bypassPermissions) parts.push(BG_TASK_DISCIPLINE);
    if (parts.length) parts.push(readOnly ? GEMINI_READ_ONLY_TOOL_NAMES_HINT : GEMINI_TOOL_NAMES_HINT);
    if (readOnly) parts.push(GEMINI_READ_ONLY_NOTE);
    if (libraryUnreachable) parts.push(GEMINI_LIBRARY_NOTE);
    if (sharedDropped) parts.push(GEMINI_SHARED_NOTE);
    return parts.join("\n\n");
  }

  /**
   * The add-dirs this seat mounts: every one except the Library directory and anything under it (see `libraryDir`), and,
   * for a seat that runs as a unit, except the directories that another unit can write (`foreignDirs`).
   */
  private mountedAddDirs(): string[] {
    const lib = this.opts.libraryDir ? resolve(this.opts.libraryDir) : null;
    return (this.opts.addDirs ?? []).filter((d) => !(lib && atOrUnder(resolve(d), lib)) && !this.foreign(d));
  }

  /**
   * Whether `dir` is a directory that another unit can write, for a seat that runs as a unit (UID-isolated host): a shared
   * domain directory (every unit of the domain writes it, mode 02770) or the directory of another project or staff member
   * (it belongs to that unit, also when this unit may only read it). The CLI runs the hooks, MCP servers and plugins that
   * it finds in a workspace folder without asking. Mounted, such a directory would let the other unit run commands as this
   * seat's unit, so it is never given as `--add-dir`. The seat's shell commands still reach it (`GEMINI_SHARED_NOTE`).
   * A directory at or under the seat's own cwd is the seat's own. On a host where every seat runs as the same user nothing
   * is dropped here: no other identity is involved.
   */
  private foreign(dir: string): boolean {
    if (!spawnsAsUnit({ projectId: this.opts.projectId })) return false;
    const d = resolve(dir);
    if (this.opts.cwd && atOrUnder(d, resolve(this.opts.cwd))) return false;
    return unitForeignRoots().some((root) => atOrUnder(d, resolve(root)));
  }

  /** Whether an add-dir was dropped because another unit can write it (see `foreign`). */
  private sharedDropped(): boolean {
    return (this.opts.addDirs ?? []).some((d) => this.foreign(d));
  }

  /**
   * Whether a dropped add-dir (the Library or a directory under it) lies outside the workspace: not at or under the session's
   * cwd and not at or under a mounted add-dir. Only then does the seat get `GEMINI_LIBRARY_NOTE`.
   * Compared in the Studio view: cwd, add-dirs and `libraryDir` all arrive in it (the machine-path translation happens later
   * for every one of them alike).
   */
  private libraryUnreachable(mounted: readonly string[]): boolean {
    const lib = this.opts.libraryDir ? resolve(this.opts.libraryDir) : null;
    if (!lib) return false;
    const roots = [...(this.opts.cwd ? [this.opts.cwd] : []), ...mounted].map((d) => resolve(d));
    // Only the add-dirs that the Library rule dropped count here: a dropped shared domain directory has its own note
    return (this.opts.addDirs ?? []).some((d) => atOrUnder(resolve(d), lib) && !roots.some((root) => atOrUnder(resolve(d), root)));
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
    /** The model the session of this process runs (journal tag `effectiveModel`); absent ⇒ the requested model. */
    effectiveModel?: unknown;
    /** The Gemini account the process was started with (journal tag `home.account`); a pinned `seatAccount` wins. */
    accountId?: unknown;
  }): void {
    this.child = a.child;
    makeResumable(a.child);
    this.seatFiles = SeatFileSet.adopt({ projectId: this.opts.projectId }, a.seatFiles, [GEMINI_TURN_FILE]);
    try {
      this.machineCwd = seatMachinePaths({ projectId: this.opts.projectId }, { cwd: this.opts.cwd }).cwd;
    } catch (err) {
      log.warn("adopted Gemini ACP: machine cwd not resolvable", { ...this.safeIdFields(), err: messageOf(err) });
    }
    // Tool names of the replay are matched against the servers of the rendered config this seat was built with
    const servers = readMcpServers(this.opts.mcpConfig) ?? {};
    this.mcpServerNames = Object.keys(servers).length ? Object.keys(servers) : [ASK_USER_SERVER];
    // The process keeps the turn file it was started with; what it holds is not known here, so the next turn writes it
    this.hasTurnFile = !!servers[ASK_USER_SERVER] && this.seatFiles !== null;
    this.turnOnFile = null;
    this.askUserTools = this.resolveAskUserTools();
    this.spawned = true;
    this.spawnedAt = performance.now();
    this.procAt = this.spawnedAt;
    this.sessionId = a.sessionId;
    this.sessionPromise = Promise.resolve(a.sessionId);
    // No handshake here: the servers of this process started under an earlier Studio, so no claim belongs to this key (see `vouchGate`)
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
    const meta = isObject(caps["_meta"]) && isObject(caps["_meta"]["antigravity"]) ? caps["_meta"]["antigravity"] : {};
    this.canAppendSystemPrompt = isObject(meta["systemPrompt"]) && meta["systemPrompt"]["append"] === true;
    this.initializeAt = performance.now();
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    if (this.sessionPromise) return this.sessionPromise;
    const resume = this.opts.resumeSessionId;
    const attempt = (async () => {
      await this.initializePromise;
      if (this.machineCwd === undefined) throw new Error("Gemini ACP session requires a working directory");
      if (this.seatInstructions && !this.canAppendSystemPrompt) {
        log.warn("Gemini ACP agent does not advertise the system prompt append: the seat instructions may not reach the model", { ...this.idFields(), pid: this.child?.pid });
      }
      const common = {
        cwd: this.machineCwd,
        mcpServers: this.acpMcpServers,
        ...(this.seatInstructions ? { _meta: { antigravity: { systemPrompt: { append: this.seatInstructions } } } } : {}),
      };
      if (resume && !this.canLoadSession) throw new Error("Gemini ACP agent does not support session/load");
      // The session request starts the MCP servers: the ask-user server claims the vouch secret inside it (see `vouchGate`)
      this.opts.vouchGate?.open();
      let id: string;
      let session: JsonObject;
      try {
        if (resume) {
          // Everything the agent sends until `session/load` answers is the stored history
          this.loadingHistory = true;
          let loaded: unknown;
          try {
            loaded = await this.sendRequest("session/load", { sessionId: resume, ...common }, handshakeTimeoutMs());
          } catch (err) {
            // The agent rejected `session/load`: the one failure that says the stored session is gone
            if (err instanceof RequestRejected && err.rpcCode !== ACP_AUTH_REQUIRED) throw new ResumeRejected(this.withStderrTail(`Failed to resume Gemini session ${resume}: ${err.detail}`), { cause: err });
            throw err;
          } finally {
            this.loadingHistory = false;
          }
          id = resume;
          session = isObject(loaded) ? loaded : {};
        } else {
          const result = (await this.sendRequest("session/new", common, handshakeTimeoutMs())) as JsonObject | undefined;
          if (typeof result?.["sessionId"] !== "string" || !result["sessionId"]) throw new Error("Gemini ACP returned no session id");
          id = result["sessionId"];
          session = result;
        }
      } finally {
        // The session request settled: vouch enrollment closes before anything else is sent (see `vouchGate`)
        this.opts.vouchGate?.seal();
      }
      await this.configureSession(id, session["configOptions"]);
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
      throw this.handshakeError(err);
    }
  }

  /**
   * Model, effort and approval mode of a fresh or loaded session (a loaded session comes back with the CLI's defaults).
   * `configOptions` is the list of the session answer; each `session/set_config_option` answers the list as it is afterwards.
   *  - `model`: the catalog id. Not among the option's values, or refused ⇒ the account's plan does not offer it: the seat
   *    fails with `planFailure`. The `currentValue` after the change is the model on record (`effectiveModel`).
   *  - `thought_level`: the seat's effort, when it has one. The values depend on the model, so it is read after the model is
   *    set. Not offered ⇒ the CLI keeps its own level and one line says so.
   *  - `mode`: a seat that does not bypass must run in `SEAT_APPROVAL_MODE` (an account setting can start sessions in another
   *    mode, where the CLI approves edits or commands on its own). It cannot be pinned ⇒ the handshake fails.
   */
  private async configureSession(sessionId: string, configOptions: unknown): Promise<void> {
    let options = configOptions;
    const set = async (configId: string, value: string): Promise<boolean> => {
      try {
        const result = await this.sendRequest("session/set_config_option", { sessionId, configId, value }, handshakeTimeoutMs());
        if (isObject(result) && Array.isArray(result["configOptions"])) options = result["configOptions"];
        return true;
      } catch (err) {
        if (!(err instanceof RequestRejected)) throw err;
        if (err.rpcCode === ACP_INVALID_PARAMS) return false;
        if (err.rpcCode === ACP_AUTH_REQUIRED) throw err;
        throw new Error(this.withStderrTail(`Gemini ACP could not set the ${configId} of the session (session/set_config_option): ${err.detail}`), { cause: err });
      }
    };
    const wanted = this.opts.model ?? DEFAULT_GEMINI_MODEL;
    const offered = configOptionOf(options, "model");
    if (offered && !offered.values.includes(wanted)) throw this.planFailure(wanted);
    if (!(await set("model", wanted))) throw this.planFailure(wanted);
    const current = configOptionOf(options, "model")?.current ?? null;
    if (current) {
      this.effectiveModel = current;
      // Recorded in the restart journal: a session reattached after a Studio restart books usage under the same model
      this.seat.journal?.noteSessionFact("effectiveModel", current);
    }
    if (current !== wanted) log.warn("Gemini ACP session runs another model than the seat asked for", { ...this.idFields(), pid: this.child?.pid, wanted, current });

    const effort = this.opts.effort ?? "";
    if (effort) {
      const levels = configOptionOf(options, "thought_level");
      if (!levels?.values.includes(effort) || !(await set("thought_level", effort)) || configOptionOf(options, "thought_level")?.current !== effort) {
        log.warn("Gemini ACP session keeps the CLI's thinking level: the seat's effort is not offered for this model", { ...this.idFields(), pid: this.child?.pid, model: current ?? wanted, effort, current: configOptionOf(options, "thought_level")?.current ?? null, offered: levels?.values ?? null });
      }
    }

    if (this.opts.bypassPermissions === true) return;
    if (configOptionOf(options, "mode")?.current !== SEAT_APPROVAL_MODE) await set("mode", SEAT_APPROVAL_MODE);
    const mode = configOptionOf(options, "mode")?.current ?? null;
    if (mode !== SEAT_APPROVAL_MODE) throw new Error(`Gemini ACP session cannot run in approval mode ${SEAT_APPROVAL_MODE} (the CLI reports ${mode ?? "no mode option"}): the seat's permission policy needs it`);
  }

  /** The model usage and context records name: the one the session runs, else the one the seat asked for. */
  private reportedModel(): string {
    return this.effectiveModel ?? this.opts.model ?? DEFAULT_GEMINI_MODEL;
  }

  private pinnedGeminiAccount(): string | null {
    return this.opts.seatAccount?.provider === "gemini" ? this.opts.seatAccount.id : null;
  }

  /**
   * The error of a failed handshake. A `session/load` the agent rejected (`ResumeRejected`) is the resume failure the owner
   * heals (`staleResumeFailure`): it clears the stored id and retries with a fresh session. Nothing else is: an auth failure is a credential
   * failure, and every other failure (`initialize`, a config option, a plan without the model, the approval mode, a
   * timeout) keeps its own error. On a seat that resumes, all of those carry `sessionKept: true` (`keepsSession`).
   */
  private handshakeError(err: unknown): Error {
    if (err instanceof ResumeRejected) return err;
    if (err instanceof RequestRejected && err.rpcCode === ACP_AUTH_REQUIRED) return this.keepsSession(this.credentialFailure(err.detail, null));
    return this.keepsSession(err instanceof Error ? err : new Error(messageOf(err)));
  }

  /**
   * Marks a failure that says nothing about the stored session of a seat that resumes (`sessionKept: true`). A failed spawn
   * and every handshake failure but a rejected `session/load` go through here. The owners leave the stored id alone for
   * every error without the `resumeRejected` mark (`staleResumeFailure`), this one included.
   */
  private keepsSession<E extends Error>(err: E): E {
    return this.opts.resumeSessionId ? Object.assign(err, { sessionKept: true }) : err;
  }

  /** The seat's Gemini account is not signed in: the CLI answered "Authentication required" (or the API refused the prompt). */
  private credentialFailure(detail: string, turn: PendingTurn | null, acpErrorCode: number = ACP_AUTH_REQUIRED): Error {
    return this.accountFailure("Gemini is not signed in on this host. Sign in again under Subscription.", 401, detail || "Authentication required", turn, acpErrorCode);
  }

  /** The session does not offer the seat's model: the plan of the signed-in Google account decides which models it lists. */
  private planFailure(model: string): Error {
    return this.accountFailure(`This Google account's plan does not offer ${modelLabel(model)}.`, 403, `model ${model} is not offered`, null, ACP_INVALID_PARAMS);
  }

  /**
   * A failure of the seat's Gemini account, not of the process. `code: "not_logged_in"` is the shared credential-failure
   * code (`isCredentialFailure`); the status in the text and in `apiErrorStatus` (401 = not signed in, 403 = the plan does
   * not offer the model) puts the failure line in the `auth` category.
   */
  private accountFailure(message: string, status: 401 | 403, detail: string, turn: PendingTurn | null, acpErrorCode: number): Error {
    const text = `${message} (api_error_status=${status}: ${detail})`;
    return Object.assign(new Error(this.withStderrTail(text)), {
      code: "not_logged_in",
      failureSource: "cli",
      provider: "gemini",
      apiErrorStatus: status,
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
    this.opts.callbacks?.onStderr?.(text);
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonObject;
    try {
      msg = JSON.parse(trimmed) as JsonObject;
    } catch {
      return; // not protocol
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
      if (!text) return;
      if (this.currentTurn) {
        this.currentTurn.text += text;
        this.opts.callbacks?.onAssistantText?.(text);
      } else if (!this.closing) {
        this.opts.callbacks?.onPushAssistantText?.(text);
      }
      return;
    }
    if (kind === "agent_thought_chunk") return; // thoughts are not forwarded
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
    // available_commands_update / config_option_update / session_info_update / user_message_chunk: nothing to do
  }

  /** `tool_call` opens a call (status in_progress), `tool_call_update` moves it (pending while the CLI asks for permission,
   *  in_progress) and ends it (completed / failed). Every update carries the tool's name and kind. */
  private handleToolUpdate(update: JsonObject): TrackedTool | null {
    const id = typeof update["toolCallId"] === "string" ? update["toolCallId"] : null;
    if (!id) return null;
    let tool = this.tools.get(id) ?? null;
    if (!tool) {
      const name = geminiToolName(toolFacts(update), this.mcpServerNames);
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
      // The CLI may have given up on a call that waits for a person (its 3-minute limit): the ask-user server then still holds the card
      if (status === "failed" && mayHoldCard(tool)) this.humanWaitUnsettled = true;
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
      if (method === "session/request_permission" && isObject(toolCall)) this.handleToolUpdate(toolCall);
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
    const tracked = this.handleToolUpdate(toolCall);
    const id = typeof toolCall["toolCallId"] === "string" ? toolCall["toolCallId"] : "";
    const kind = typeof toolCall["kind"] === "string" ? toolCall["kind"] : null;
    const name = tracked?.name ?? geminiToolName(toolFacts(toolCall), this.mcpServerNames);
    const decision = geminiPermissionDecision({ name, kind, bypass: this.opts.bypassPermissions === true, sandboxMode: this.opts.sandboxMode, askUserTools: this.askUserTools });
    // The option id comes from the request itself, found by its kind
    const optionId = permissionOption(params["options"], decision.allow);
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
    // A prompt refused for want of a sign-in (the CLI's own code, or HTTP 401 / 403 as the error code) is a credential failure
    if (err.rpcCode === ACP_AUTH_REQUIRED || err.rpcCode === 401 || err.rpcCode === 403) {
      this.endTurn();
      pending.reject(this.credentialFailure(err.detail, pending, err.rpcCode));
      return;
    }
    // A failed prompt may carry the HTTP status of the API error as its JSON-RPC code
    const status = err.rpcCode !== null && err.rpcCode >= 400 && err.rpcCode <= 599 ? err.rpcCode : null;
    const quota = status === 429 || QUOTA_RE.test(err.detail);
    // The shared detector reads provider wording; the CLI's own wording is put behind a prefix it recognises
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

  /**
   * The Studio turn as the ask-user server reads it (`GEMINI_TURN_FILE` in the seat's temp area). The server lives across
   * turns and keeps the card of an abandoned call open; it attaches a later identical call to that card only while the
   * file still names the turn the card was opened in. So the file gets the turn id before every prompt, and "" when a turn
   * ends with such a call unsettled: the server then drops what it kept and closes the card. A seat without the ask-user
   * server has no file. A failed write fails the turn: the server would otherwise bind cards to the wrong turn.
   */
  private writeTurnFile(turn: string): Promise<void> {
    if (!this.hasTurnFile) return Promise.resolve();
    const write = this.turnFileWrites.then(async () => {
      if (this.turnOnFile === turn) return;
      const files = this.seatFiles;
      if (!files || !(await files.rewrite(GEMINI_TURN_FILE, turn))) throw new Error("Gemini ACP could not record the turn for the ask-user server (the seat's temp directory is gone)");
      this.turnOnFile = turn;
    });
    this.turnFileWrites = write.catch(() => undefined);
    return write;
  }

  private endTurn(): void {
    this.closeOpenTools();
    if (this.humanWaitUnsettled) {
      this.humanWaitUnsettled = false;
      // Not awaited: the next turn's write queues behind this one, and a write that fails is retried by that turn
      this.writeTurnFile("").catch((err: unknown) => log.warn("Gemini ACP turn end not recorded for the ask-user server", { ...this.safeIdFields(), err: messageOf(err) }));
    }
    this.currentTurn = null;
    this.foreignPrompt = false;
    this.seat.journal?.turnEnded();
    this.clearTimers();
  }

  /** Tool calls still open when the turn ends get one error result each. The CLI ends the prompt right after a denied
   *  permission request and sends no final update for the calls it had opened beside the denied one. */
  private closeOpenTools(): void {
    if (this.tools.size === 0) return;
    const open = [...this.tools.entries()];
    this.tools.clear();
    for (const [id, tool] of open) {
      if (tool.done) continue;
      if (mayHoldCard(tool)) this.humanWaitUnsettled = true;
      this.opts.callbacks?.onToolResult?.(id, TOOL_NOT_RUN, true, false);
    }
    if (this.inAskUserCall) {
      this.inAskUserCall = false;
      this.opts.callbacks?.onAskUserStateChange?.(false);
    }
  }

  /**
   * The `usage` of a prompt answer in the ledger's terms. Measured: `totalTokens` = `inputTokens` + `outputTokens` +
   * `cachedReadTokens`, and `outputTokens` already contains `thoughtTokens`. So the cached parts are added to the input
   * (the ledger's input includes them and names them separately), and thought tokens count as output without being added
   * again, like the reasoning tokens of a Codex turn. No tokens ⇒ undefined, not a made-up 0.
   */
  private usageOf(raw: unknown): RunUsage | undefined {
    if (!isObject(raw)) return undefined;
    const n = (k: string): number => (typeof raw[k] === "number" && Number.isFinite(raw[k]) ? Math.max(0, raw[k] as number) : 0);
    const cacheRead = n("cachedReadTokens");
    const cacheWrite = n("cachedWriteTokens");
    const inputTokens = n("inputTokens") + cacheRead + cacheWrite;
    const outputTokens = n("outputTokens");
    if (inputTokens <= 0 && outputTokens <= 0) return undefined;
    const model = this.effectiveModel ?? this.opts.model;
    return { inputTokens, outputTokens, ...(model ? { model } : {}), ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}), ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}) };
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
      this.expireWatchdog("idle_timeout", timeout, "Antigravity CLI produced no output before the idle timeout");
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

/** A tool whose abandoned call may leave a card with the ask-user server: every tool of that server (`ask_user`,
 *  `phase_gate`, a `queue_items` confirmation), and the other tools that wait for a person. */
function mayHoldCard(tool: TrackedTool): boolean {
  return tool.human || tool.name.startsWith(`mcp__${ASK_USER_SERVER}__`);
}

/** Text of an ACP content block (`{type:"text", text}`); anything else ⇒ "". */
function textOf(content: unknown): string {
  return isObject(content) && content["type"] === "text" && typeof content["text"] === "string" ? content["text"] : "";
}

/** The generic MCP tool of the read-only agent: `rawInput` = `{ServerName, ToolName, Arguments}`, kind `execute`. */
const MCP_CALL_TOOL = "call_mcp_tool";

/** Server and tool of a `call_mcp_tool` call; anything else ⇒ null. */
function mcpCallOf(update: JsonObject): { server: string; tool: string } | null {
  const raw = update["name"] === MCP_CALL_TOOL && isObject(update["rawInput"]) ? update["rawInput"] : null;
  return raw && typeof raw["ServerName"] === "string" && raw["ServerName"] && typeof raw["ToolName"] === "string" && raw["ToolName"] ? { server: raw["ServerName"], tool: raw["ToolName"] } : null;
}

/** Name, kind, title and (for `call_mcp_tool`) the MCP target of a `tool_call` / `tool_call_update` (or the `toolCall` of a
 *  permission request). */
function toolFacts(update: JsonObject): { name: string | null; kind: string | null; title: string | null; mcp: { server: string; tool: string } | null } {
  const str = (k: string): string | null => (typeof update[k] === "string" ? (update[k] as string) : null);
  return { name: str("name"), kind: str("kind"), title: str("title"), mcp: mcpCallOf(update) };
}
