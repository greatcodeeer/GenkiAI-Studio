#!/usr/bin/env node
/**
 * Starts an MCP server that is not one of Studio's own, for a seat whose CLI hands every child process its whole
 * environment (the Antigravity CLI: server engine/gemini-session.ts `acpMcpServer`). That environment holds the seat's
 * credentials and those of its Review runners. This launcher stands between the CLI and the server and gives the server
 * an environment it builds itself.
 *
 *   node --disable-sigusr1 genkiai-mcp-launch.mjs <allowed names, comma separated> <command> [args…]
 *
 * This process lives as long as the server and keeps the seat's environment, so Studio starts its node with
 * `--disable-sigusr1`: a SIGUSR1 from a same-user process opens no inspector here.
 *
 * Nothing secret travels in argv. The server's own configuration arrives in this process's environment as
 * `GENKIAI_MCP_ENV_<NAME>=<value>`: the session renames every variable of the server's config entry, so no name the entry
 * chose reaches this process under its own name (`NODE_OPTIONS`, `LD_PRELOAD`, `PATH` and the like do nothing here).
 *
 * The server starts with:
 *  - the allowed names that are set in this process (home, search path, user, locale, time zone, temp directory, proxy,
 *    CA bundle: the session's `MCP_ENV_ALLOW`);
 *  - `HOME` = the home of the user in the passwd database, never `$HOME` (the CLI runs with `$HOME` = the account home);
 *  - an inherited proxy variable only when its value, trimmed, parses as a URL (a value without a scheme is read as
 *    `http://<value>`) with no user name, no password, no `@` and no whitespace in it. A value that carries credentials,
 *    or that cannot be read that way without doubt, is left out. What passes is the trimmed value;
 *  - then the entry's own variables under their real names. They win over the inherited ones.
 * Every other variable of this process is left behind. No shell runs and no file is read. The server is spawned directly
 * with this process's stdin / stdout / stderr, signals are passed on, and this process exits with the server's status.
 */
import { spawn } from "node:child_process";
import { constants, userInfo } from "node:os";

const ENTRY_PREFIX = "GENKIAI_MCP_ENV_";
/** The inherited variables that hold a proxy address (`no_proxy` holds host names and passes as it is). */
const PROXY_NAME_RE = /^(?:https?|all)_proxy$/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * The inherited proxy address the server may get, or `null` to leave it out. The value is trimmed first, the way URL
 * parsers and proxy clients read it. Left out: an address with credentials (`scheme://user:pass@host`, `user:pass@host`,
 * in any case, padded or not), any `@`, whitespace or control character inside it, and a value that does not parse.
 */
function inheritedProxy(value) {
  const trimmed = value.trim();
  if (trimmed === "") return trimmed;
  if (/[\s\u0000-\u001f\u007f@]/.test(trimmed)) return null;
  let url;
  try {
    url = new URL(SCHEME_RE.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.hostname === "") return null;
  return trimmed;
}

const [allowed, command, ...args] = process.argv.slice(2);
if (!command) {
  process.stderr.write("usage: genkiai-mcp-launch.mjs <allowed names, comma separated> <command> [args…]\n");
  process.exit(64);
}

const env = {};
for (const name of (allowed ?? "").split(",")) {
  const value = name ? process.env[name] : undefined;
  if (value === undefined) continue;
  if (!PROXY_NAME_RE.test(name)) {
    env[name] = value;
    continue;
  }
  const proxy = inheritedProxy(value);
  if (proxy !== null) env[name] = proxy;
}
if ("HOME" in env || (allowed ?? "").split(",").includes("HOME")) {
  try {
    env.HOME = userInfo().homedir;
  } catch {
    // No passwd entry for this uid: the server starts without a home rather than with the account home
    delete env.HOME;
  }
}
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith(ENTRY_PREFIX) && key.length > ENTRY_PREFIX.length && value !== undefined) env[key.slice(ENTRY_PREFIX.length)] = value;
}

const child = spawn(command, args, { env, stdio: "inherit" });
child.on("error", (err) => {
  process.stderr.write(`genkiai-mcp-launch: cannot start ${command}: ${err?.code ?? err?.message ?? "error"}\n`);
  process.exit(127);
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch {
      /* the server is gone */
    }
  });
}
child.on("exit", (code, signal) => process.exit(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)));
