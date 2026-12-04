// CloakBrowser shared core — a minimal Chrome DevTools Protocol client plus the
// action primitives and single-step executor used by every cli.mjs mode
// (one-shot fetch, declarative flow, interactive step-by-step). Zero deps at all:
// Node's built-in WebSocket (Node ≥ 22) + CDP over a single browser-level socket using
// flatten sessions. No `ws` import on purpose — this file is seeded onto tenant Space
// hosts as a bare skills directory (no node_modules next to it); a package import there is
// ERR_MODULE_NOT_FOUND and the whole skill is dead on arrival.
//
// Backend session model (per the CloakBrowser spec):
//   GET http://CLOAK_HOST:CLOAK_PORT/json/version?fingerprint=<id>[&proxy=<url>][&token=<CLOAK_TOKEN>]
//   Default egress is direct: the backend Chrome egresses through the cloak host's own network /
//   public IP. A proxy applies only when the caller passes one for this call (cli.mjs --proxy).
//   There is no environment default and the platform supplies no proxy. Chrome binds its egress
//   when it starts ("first launch wins"), so a proxy is only ever sent to start a Chrome, and
//   connect() checks the process it attached to.
//   Where the backend lives is entirely CLOAK_HOST's business: on a tenant Space host it is the CDP gateway the agent runs on this very machine (Studio puts
//   CLOAK_HOST=127.0.0.1 / CLOAK_PORT=<gateway port, 9222> / CLOAK_TOKEN into the seat env at
//   spawn time; studio.env itself holds the container upstream, CLOAK_PORT=19222, which only
//   Studio / the agent may reach; egress = the tenant's own public IP); on the dev/mothership
//   deployment it is walle over the tailnet, no gateway, no token. Nothing here assumes Tailscale.
//   LAN URL rewriting is handled separately by cli.mjs/runStep so localhost can resolve
//   to an address the backend browser can reach, and it cannot be combined with a proxy.
//   Take webSocketDebuggerUrl, swap its hostname to HOST, connect over CDP.
//   Gateway (2026-09-24, tenant uid isolation W1): on a tenant Space host the seat never
//   reaches the container directly — Studio's CDP gateway sits on CLOAK_HOST:CLOAK_PORT and
//   admits us by CLOAK_TOKEN (`<unit>.<hmac>`, riding in the URL query — WHATWG WebSocket
//   cannot set headers). The gateway prefixes every fingerprint with our unit namespace
//   upstream (`<unit>__<id>`), so two projects using the same --id get two different Chromes.
//   `lv-*` (per-person Live View browsers) are the one shared family and are policy-gated
//   per TURN: the token names only the unit, and one unit can run several members' turns at
//   once, so every gateway request also carries this turn's nonce (GENKIAI_TURN_KEY, as `turn`).
//   The gateway then opens only the lv-* browsers of that turn. No nonce ⇒ no lv-* at all.
//   No CLOAK_TOKEN ⇒ every request is exactly what it was before (mothership / dev).
//
// Persistence note (verified): the backend keeps a target alive across ws disconnect
// for the same fingerprint id. The interactive mode relies on this — `open` creates a
// target and records its id; each `step` reconnects + attaches; `close` tears it down.
// No long-lived local process; cookies/DOM/URL live in the remote browser between calls.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { bindBrowserState, brokerBrowserState, persistsState } from "./browser-state.mjs";
import { PngStripJoiner, pngSize } from "./png.mjs";

if (typeof globalThis.WebSocket !== "function") {
  throw new Error(`cloak-browser needs Node >= 22 (built-in WebSocket); running ${process.version}`);
}

// Where the backend is. The environment always wins. On a tenant Space host or a self-hosted node
// the seat env carries CLOAK_HOST=127.0.0.1 / CLOAK_PORT=<gateway port> / CLOAK_TOKEN, set by Studio
// when it spawns the seat (not read from studio.env: that file holds the container upstream 19222,
// which seats cannot reach). If a tenant seat sees CLOAK_PORT=19222 and no CLOAK_TOKEN, the seat env
// lost Studio's gateway triple: report it as a Studio bug; do not ask anyone to edit studio.env, the
// agent needs that upstream value.
// No CLOAK_HOST / CLOAK_PORT in the environment (a process Studio did not spawn: the reaper under
// pm2, a command typed in a terminal): this skill may sit in a repository checkout whose root
// config.json names the cloak host (`cloak.host` / `cloak.port`). The dev/mothership deployment keeps
// its address there, so no machine's address is written in this file. Only a config.json owned by the
// current user counts: a file another account dropped two directories up must not decide where this
// process sends CDP. Neither the environment nor that file ⇒ this machine.
function checkoutCloak() {
  if (process.env.CLOAK_HOST && process.env.CLOAK_PORT) return {};
  try {
    const file = new URL("../../config.json", import.meta.url);
    if (typeof process.getuid === "function" && statSync(file).uid !== process.getuid()) return {};
    const cloak = JSON.parse(readFileSync(file, "utf8"))?.cloak;
    return cloak && typeof cloak === "object" ? cloak : {};
  } catch {
    return {};
  }
}
const CHECKOUT = checkoutCloak();
export const HOST = process.env.CLOAK_HOST || (typeof CHECKOUT.host === "string" && CHECKOUT.host.trim()) || "127.0.0.1";
export const PORT = process.env.CLOAK_PORT || (Number.isInteger(CHECKOUT.port) && CHECKOUT.port > 0 ? String(CHECKOUT.port) : "") || "9222";
export const TOKEN = process.env.CLOAK_TOKEN || "";
// This turn's nonce. It goes to the gateway only (with TOKEN); it must never be printed.
const TURN = TOKEN ? process.env.GENKIAI_TURN_KEY || "" : "";

// --- stable error codes (the contract callers match on; SKILL.md «错误码») ---------------------
// Every failure the CLI reports carries one of these codes next to the human text. The text may
// change freely; a code keeps its meaning across releases, and a new situation gets a new code.
export const ERROR_CODES = Object.freeze([
  "session_gone", // the browser of this id is not running (closed, reaped, backend restart) → close, then open again
  "egress_mismatch", // the id runs with another egress than the call asks for → close, then open with the wanted egress
  "already_running", // open --proxy on an id that already runs → close first, or use another id
  "proxy_connect_failed", // the proxy did not accept the connection → stop and report; never retry direct
  "proxy_auth_failed", // the proxy refused the credentials → stop and report
  "rate_limited", // the gateway refused the call because of its rate limit (429) → wait, then retry
  "pool_full", // the backend could not start a browser (no free slot, Chrome failed to start) → retry later
  "auth", // the gateway refused the token or the turn → stop; a new turn or token is needed
  "timeout", // the CLI itself ran out of time (hard watchdog, backend handshake) → retry once
  "backend_unreachable", // no answer from the backend / gateway (refused, reset, DNS, no response) → retry later
  "backend_error", // the backend answered, but not what the protocol promises → report
  "invalid_args", // the call itself is wrong (usage, proxy url shape, step JSON) → fix the call; do not retry
  "lan_unresolved", // --lan: no address the backend browser can reach this machine at → set CLOAK_LAN_HOST
  "state_save_failed", // the browser login state could not be saved when the browser closed → report
  "step_failed", // any other failure of a step on the page (selector, assert, eval, page wait) → read the text
  "failed", // any other failure of the call → read the text
]);
const CODE_SET = new Set(ERROR_CODES);

export class CloakError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CloakError";
    this.code = CODE_SET.has(code) ? code : "failed";
  }
}
// A failure on the page itself (wait / assert / element / eval / step shape). Its text quotes page content and user
// selectors, so it must never be classified by text: "429" or "407" on a page is not a transport fault.
const stepError = (message) => new CloakError("step_failed", message);

// Classify an error. A CloakError carries its code. Anything else (Chrome, fetch, the gateway, a
// page step) is classified by its text, `fallback` covers the rest. Node's own `err.code`
// (ECONNREFUSED …) is a system code, not a cloak code: it only helps the classification.
// Network errno codes only. A local filesystem error (EACCES, ENOSPC, EROFS, ENOENT) is not a backend fault.
const NET_ERRNO = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "ETIMEDOUT", "EPIPE", "EADDRNOTAVAIL"]);
export function codeOf(err, fallback = "failed") {
  if (err instanceof CloakError) return err.code;
  const m = String(err?.message ?? err ?? "");
  const sys = typeof err?.code === "string" ? err.code : "";
  if (/not running or not open to this turn|session target gone|no open session for id|CDP connection closed/.test(m)) return "session_gone";
  if (/is running with .* egress, not |keeps the egress of its open/.test(m)) return "egress_mismatch";
  if (/is already running/.test(m)) return "already_running";
  if (/ERR_PROXY_AUTH|ERR_HTTP_RESPONSE_CODE_FAILURE|\b407\b/.test(m)) return "proxy_auth_failed";
  if (/ERR_PROXY_|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_|ERR_NO_SUPPORTED_PROXIES/.test(m)) return "proxy_connect_failed";
  if (/\b429\b|rate limit/i.test(m)) return "rate_limited";
  if (/\b40[13]\b/.test(m) && /json\/version|status|HTTP|gateway/.test(m)) return "auth";
  if (/Chrome failed to start|no free slot|pool (is )?full|too many browsers/i.test(m)) return "pool_full";
  if (err?.name === "TimeoutError" || /hard timeout after|handshake timeout|TimeoutError|aborted due to timeout/.test(m)) return "timeout";
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|EPIPE|fetch failed|ws connect to .* failed/.test(m) || NET_ERRNO.has(sys)) return "backend_unreachable";
  if (/\/json\/version \d{3}|no webSocketDebuggerUrl|backend process not listed|CloakBrowser status \d{3}|gateway keep HTTP \d{3}/.test(m)) return "backend_error";
  if (/could not be saved/.test(m)) return "state_save_failed";
  if (/LAN mode: could not work out/.test(m)) return "lan_unresolved";
  if (/^invalid proxy: |--lan and --proxy cannot/.test(m)) return "invalid_args";
  return fallback;
}

// Code for a non-2xx answer from the backend / gateway.
export function codeForStatus(status, body = "") {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "auth";
  if (status >= 500 && /Chrome failed to start|no free slot|pool|too many/i.test(body)) return "pool_full";
  return "backend_error";
}
// Namespace the gateway will prefix our seeds with (parsed by shape only; the gateway verifies).
export const TOKEN_NS = (() => {
  const m = /^([A-Za-z0-9-]+)\.[0-9a-f]{32}$/.exec(TOKEN);
  return m ? m[1] : null;
})();
const NS_SEP = "__"; // mirrors CLOAK_NS_SEP in client/server/src/cloak-gateway.ts

// Backend URL builder: appends `token` when we hold one. Every backend call goes through here.
/** A URL fit for logs / error text: same endpoint; gateway token, turn nonce and proxy removed (none of them may ever be printed). */
export function redactUrl(url) {
  try {
    const u = new URL(String(url));
    for (const secret of ["token", "turn", "proxy"]) if (u.searchParams.has(secret)) u.searchParams.set(secret, "…");
    return u.toString();
  } catch {
    return "<endpoint>";
  }
}

export function backendUrl(path, params = {}, { host = HOST, port = PORT } = {}) {
  const u = new URL(`http://${host}:${port}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (TOKEN) u.searchParams.set("token", TOKEN);
  if (TURN) u.searchParams.set("turn", TURN);
  return u.toString();
}

// The seed the backend actually sees for one of our ids: behind the gateway it is
// `<unit>__<id>` (lv-* untouched); without a token it is the bare sanitized id. Leases
// (/tmp/cloak-sessions) and keep entries are keyed by this so the reaper — which lists the
// upstream pool — matches them 1:1, and two units using the same --id no longer share a file.
export function leaseSeed(id) {
  const seed = sanitizeSeed(id);
  return TOKEN_NS && !/^lv-/.test(seed) ? `${TOKEN_NS}${NS_SEP}${seed}` : seed;
}
const SESSION_DIR = process.env.CLOAK_SESSION_DIR || "/tmp/cloak-sessions";
const SHOTS_DIR = process.env.CLOAK_SHOTS_DIR || "/tmp/cloak-shots";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- fingerprint seed ------------------------------------------------------------------

// The backend rejects a fingerprint seed containing dots / raw hostnames
// ("Invalid fingerprint seed") but accepts letters (incl. uppercase), digits, `_` and
// `-` (verified against the live endpoint). Keep any already-accepted id byte-identical
// (back-compat — an explicit `--id FooBar` must not be silently folded to a different
// fingerprint), otherwise fold to a deterministic lowercase [a-z0-9-] form so the
// same input maps to the same stable identity. The default id (URL hostname) and LAN's
// IP both contain dots and rely on this fold.
export function sanitizeSeed(id) {
  const s = String(id ?? "");
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s; // already backend-accepted — untouched
  const folded = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (folded) return folded;
  // Degenerate input (all-invalid chars): fall back to a short stable hash.
  return "fp-" + createHash("sha256").update(s).digest("hex").slice(0, 12);
}

// --- browser identity (launch parameters) ---------------------------------------------
//
// cloakserve turns `timezone`, `locale` and `platform` on /json/version into the Chrome's own launch
// flags (no CDP emulation a page could notice). Like the proxy, they apply only when the call STARTS
// the Chrome: the first launch of a seed wins and a running seed ignores them. Every launcher sends
// the same values — this CLI, Studio's Live View (client/server/src/cloak-upstream.ts) and the
// tenant gateway, which forwards exactly these three after the same checks
// (client/agent/src/cloak-gateway.ts). Keep the three validators below identical in all three files.
//   timezone  --timezone <IANA> on this call; else, for a direct launch, CLOAK_TIMEZONE (`off` = none)
//             or this machine's own zone when it is not UTC; a proxied launch sends none (the exit
//             country is the proxy's), unless --timezone names one.
//   locale    CLOAK_LOCALE only (no guessing a language).
//   platform  CLOAK_PLATFORM only (`windows` | `macos`). Studio resolves it and puts it in the seat env.
// One more launch parameter is not configuration: `storage-quota` (storageQuotaMb below), a fixed
// function of the backend seed. This CLI and Studio send it for the seed they launch. The tenant
// gateway drops a caller's value and sends its own for the seed it really uses (`<ns>__<id>`).
const TIMEZONE_RE = /^(?=.{1,64}$)[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/;
export const PLATFORMS = Object.freeze(["windows", "macos"]);
export function validTimezone(v) {
  if (typeof v !== "string" || !TIMEZONE_RE.test(v)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}
export const validLocale = (v) => typeof v === "string" && LOCALE_RE.test(v);
export const validPlatform = (v) => PLATFORMS.includes(v);
const isUtcZone = (z) => /^(?:Etc\/)?(?:UTC|UCT|GMT|Zulu|Universal|Greenwich)(?:[+-]0)?$/i.test(z);

/** The machine's own IANA zone, or null when it is UTC (a server default, not a place) or unknown. */
export function systemTimezone() {
  const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return validTimezone(z) && !isUtcZone(z) ? z : null;
}

// One warning per process for an env value that fails its check (it is then not sent).
const warned = new Set();
function envValue(name, valid) {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return null;
  if (raw === "off") return "off";
  if (valid(raw)) return raw;
  if (!warned.has(name)) {
    warned.add(name);
    console.error(`[cloak] ${name} is not valid and is ignored`);
  }
  return null;
}

// Chrome 146 of the cloak image reports about 0.45 GB for navigator.storage.estimate().quota.
// That is less than performance.memory.jsHeapSizeLimit, and the common private-window checks read
// "quota < heap limit" as an incognito window. `--fingerprint-storage-quota` takes MB. The value
// is what Chrome reports on a real PC: 60 % of a 256 GB, 512 GB or 1 TB system volume, less 0–3 %
// (recovery partitions differ), fixed per seed so a site sees the same disk on every visit.
// Keep it identical to cloakStorageQuotaMb (client/server/src/cloak-upstream.ts) and
// storageQuotaMb (client/agent/src/cloak-gateway.ts).
const QUOTA_VOLUMES_GIB = [237, 475, 475, 930];
export function storageQuotaMb(seed) {
  const h = createHash("sha256").update(String(seed)).digest();
  const volume = QUOTA_VOLUMES_GIB[h[0] % QUOTA_VOLUMES_GIB.length];
  const trim = 1 - (h.readUInt16BE(1) % 3000) / 100000;
  return Math.floor(volume * 1024 * 0.6 * trim);
}

/**
 * The identity parameters a launch of this call sends. `timezone` = a validated --timezone, or
 * null. `seed` = the fingerprint id the call launches: it adds `storage-quota`, with or without a proxy.
 */
export function identityParams({ proxy = null, timezone = null, seed = null } = {}) {
  const out = {};
  if (timezone) out.timezone = timezone;
  else if (!proxy) {
    const env = envValue("CLOAK_TIMEZONE", validTimezone);
    const tz = env === "off" ? null : env ?? systemTimezone();
    if (tz) out.timezone = tz;
  }
  const locale = envValue("CLOAK_LOCALE", validLocale);
  if (locale && locale !== "off") out.locale = locale;
  const platform = envValue("CLOAK_PLATFORM", validPlatform);
  if (platform && platform !== "off") out.platform = platform;
  if (seed) out["storage-quota"] = String(storageQuotaMb(seed));
  return out;
}

/** --timezone <IANA>: null when absent; a bad value is the caller's error. */
export function parseTimezone(raw) {
  if (raw === undefined || raw === null || raw === true) return null;
  const v = String(raw).trim();
  if (!validTimezone(v)) throw new CloakError("invalid_args", `invalid --timezone "${v.slice(0, 64)}" (expected an IANA zone such as Asia/Tokyo)`);
  return v;
}

// --- proxy egress --------------------------------------------------------------------

const PROXY_RE = /^(http|https|socks5):\/\/(?:([^\s:@/?#]*)(?::([^\s@/?#]*))?@)?(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+):(\d{1,5})\/?$/i;
// The error never quotes the value: it can hold a password.
const PROXY_SHAPE = "invalid proxy: expected http://, https:// or socks5://[user[:password]@]host:port, with special characters in the user and password percent-encoded";
const PROXY_SERVER_MAX = 2048; // the same limit as PROXY_PARAM_RE in client/agent/src/cloak-gateway.ts: what passes here must pass the gateway

// parseProxy turns a proxy URL into what the backend and this process need:
//   label  scheme://host:port. It has no credentials: safe to log, to store and to compare.
//   server the value for the backend's proxy parameter.
//   auth   HTTP(S) proxy credentials to answer over CDP, or null.
// HTTP(S) credentials never go to the backend: the arm64 Chrome (146.0.7680.177.x) rejects inline
// HTTP credentials with ERR_NO_SUPPORTED_PROXIES. SOCKS5 credentials can only go inline.
// cloakserve (0.3.28 and 0.6.4) decodes the query twice (aiohttp query_string, then parse_qs), and
// it expects encoded credentials after that, so they are encoded twice here. Retest with
// special characters when the cloak image changes.
export function parseProxy(raw) {
  const m = PROXY_RE.exec(String(raw ?? "").trim());
  const port = m ? Number(m[5]) : 0;
  if (!m || port < 1 || port > 65535 || (m[3] !== undefined && !m[2])) throw new CloakError("invalid_args", PROXY_SHAPE);
  let username;
  let password;
  try {
    username = decodeURIComponent(m[2] ?? "");
    password = m[3] === undefined ? null : decodeURIComponent(m[3]);
  } catch {
    throw new CloakError("invalid_args", PROXY_SHAPE);
  }
  const scheme = m[1].toLowerCase();
  const hostPort = `${m[4].toLowerCase()}:${port}`;
  const label = `${scheme}://${hostPort}`;
  if (!username) return { label, server: label, auth: null };
  if (scheme !== "socks5") return { label, server: label, auth: { username, password: password ?? "" } };
  const twice = (v) => encodeURIComponent(encodeURIComponent(v));
  const userinfo = password === null ? twice(username) : `${twice(username)}:${twice(password)}`;
  const server = `socks5://${userinfo}@${hostPort}`;
  if (server.length > PROXY_SERVER_MAX) throw new CloakError("invalid_args", `${PROXY_SHAPE}; the user and password are too long`);
  return { label, server, auth: null };
}

// The label of a backend status page's proxy field. The backend shows that field with decoded
// credentials, so a password can hold "@" or "/". Everything to the last "@" is credentials.
export function proxyLabel(value) {
  if (!value) return null;
  const m = /^([a-z0-9]+):\/\/(?:.*@)?([^@/]+)\/?$/i.exec(String(value));
  return m ? `${m[1].toLowerCase()}://${m[2].toLowerCase()}` : "unrecognized proxy";
}

// Answer HTTP(S) proxy challenges on the sessions of this connection. Chrome raises
// Fetch.authRequired only for a session that pauses requests (a pattern that never matches gets
// no event), so every request of such a session is paused and continued here. After one success
// the browser keeps the credentials: later connections and Live View need no handler.
export function answerProxyAuth(cdp, { username, password }) {
  const sessions = new Set();
  const answered = new Set();
  cdp.on("Fetch.requestPaused", (p, sid) => {
    if (sessions.has(sid)) cdp.send("Fetch.continueRequest", { requestId: p.requestId }, sid).catch(() => {});
  });
  cdp.on("Fetch.authRequired", (p, sid) => {
    if (!sessions.has(sid)) return;
    let authChallengeResponse = { response: "Default" }; // a site's own HTTP auth stays the browser's business
    if (p.authChallenge?.source === "Proxy") {
      // The second challenge for one request means the proxy refused these credentials. Stop: answering again loops forever.
      authChallengeResponse = answered.has(p.requestId) ? { response: "CancelAuth" } : { response: "ProvideCredentials", username, password };
      answered.add(p.requestId);
    }
    cdp.send("Fetch.continueWithAuth", { requestId: p.requestId, authChallengeResponse }, sid).catch(() => {});
  });
  cdp.enableProxyAuth = async (sid) => {
    sessions.add(sid);
    await cdp.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] }, sid);
  };
}

// --- LAN host detection + url rewrite -------------------------------------------------

let _lanHost = null;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// Resolve the address this machine has *from the cloak browser's point of view*, so LAN mode
// can rewrite localhost/127.0.0.1 to something the backend Chrome can actually reach.
// Order: env override → backend is on this machine (CLOAK_HOST loopback = Studio's gateway in
// front of the local container) ⇒ the docker bridge gateway (tenant Space hosts; provisioning
// also bakes CLOAK_LAN_HOST=172.17.0.1 so this probe is only a fallback) → a tailnet IP if a
// tailscale CLI happens to exist
// (dev/mothership deployment). Cached per process.
export function resolveLanHost() {
  if (_lanHost) return _lanHost;
  if (process.env.CLOAK_LAN_HOST) return (_lanHost = process.env.CLOAK_LAN_HOST);
  if (LOOPBACK_HOSTS.has(HOST)) {
    try {
      const out = execFileSync("ip", ["-4", "-o", "addr", "show", "docker0"], { encoding: "utf8", timeout: 4000 });
      const m = out.match(/inet (\d+\.\d+\.\d+\.\d+)\//);
      if (m) return (_lanHost = m[1]);
    } catch {
      /* no docker0 here — fall through */
    }
  }
  const candidates = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ["ip", "-4"], { encoding: "utf8", timeout: 4000 });
      const ip = out.split("\n").map((l) => l.trim()).find((l) => /^100\./.test(l) || /^\d+\.\d+\.\d+\.\d+$/.test(l));
      if (ip) return (_lanHost = ip);
    } catch {
      /* try next */
    }
  }
  throw new CloakError(
    "lan_unresolved",
    "LAN mode: could not work out an address the cloak browser can reach this machine at " +
      "(no CLOAK_LAN_HOST, no docker0 bridge, no tailnet). Set CLOAK_LAN_HOST=<ip> explicitly, " +
      "or skip --lan and pass a URL the browser can reach directly."
  );
}

// In LAN mode, point localhost/127.0.0.1 URLs at this machine's reachable address so the
// backend browser can reach the dev server. Other hosts pass through unchanged.
export function lanRewrite(url, lan) {
  if (!lan || !url) return url;
  let u;
  try {
    u = new URL(url);
  } catch {
    return url; // not a parseable URL — leave as-is
  }
  if (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "0.0.0.0") {
    u.hostname = resolveLanHost(); // throws lan_unresolved when no reachable address exists — never fall back to localhost
    return u.toString();
  }
  return url;
}

// --- minimal CDP client ---------------------------------------------------------------

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    // WHATWG WebSocket (Node built-in): CDP frames are text, so `data` is a string; a stray
    // binary frame arrives as an ArrayBuffer (binaryType set in connect()).
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        const data = ev.data;
        msg = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      } catch {
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.handlers.get(msg.method);
        if (set) for (const fn of set) fn(msg.params, msg.sessionId);
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const pending of this.pending.values()) pending.reject(new CloakError("session_gone", "CDP connection closed"));
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId) {
    // A closed WebSocket drops send() silently, so a request after the close would wait for the watchdog. Fail it now.
    if (this.closed) return Promise.reject(new CloakError("session_gone", "CDP connection closed"));
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(fn);
    return () => this.handlers.get(method)?.delete(fn);
  }
}

// A 2xx answer whose body is not one JSON object is a backend fault (backend_error). A body cut off mid-read
// is not: that error comes from the network read and keeps its own classification (codeOf).
async function backendJson(resp, what) {
  const text = await resp.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new CloakError("backend_error", `${what} ${resp.status}: the answer is not a JSON object: ${text.slice(0, 120)}`);
  }
  return body;
}

async function openWsEndpoint({ id, proxy, identity = {}, host = HOST, port = PORT }) {
  const url = backendUrl("/json/version", { fingerprint: id, ...(proxy ? { proxy: proxy.server } : {}), ...identity }, { host, port });
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new CloakError(codeForStatus(resp.status, body), `CloakBrowser /json/version ${resp.status}: ${body.slice(0, 300)}`);
  }
  const info = await backendJson(resp, "CloakBrowser /json/version");
  const wsUrl = info.webSocketDebuggerUrl;
  if (!wsUrl) throw new CloakError("backend_error", "no webSocketDebuggerUrl in /json/version response");
  const u = new URL(wsUrl);
  u.hostname = host; // spec: the backend reports its own view of localhost; dial the host we were told about
  u.port = String(port);
  if (TOKEN && !u.searchParams.has("token")) u.searchParams.set("token", TOKEN); // gateway admits the ws by token too
  if (TURN && !u.searchParams.has("turn")) u.searchParams.set("turn", TURN); // and judges lv-* by this turn
  return u.toString();
}

// Open a browser-level CDP connection for a fingerprint id. Egress is direct unless `proxy`
// (a parseProxy result) names a proxy for this call.
// A running Chrome keeps the proxy it started with and ignores a later value, so:
//   - A call that names a proxy must start the Chrome. If the id is already running, it is
//     refused. The label cannot prove the same egress: the status page has no HTTP(S) account,
//     and proxy services often select the exit country or session by the user name.
//   - `resume: true` (a step of an open session) attaches to the running Chrome and sends no
//     proxy. cloakserve logs the running proxy, credentials included, when a call for a running
//     seed sends one. If that Chrome is gone, the call fails: it never starts another one.
// Known limit: the check and the launch are two requests. If two calls start the same id at the
// same time with different accounts, both pass and the first launch wins. Do not start one id
// from two processes at the same time. An atomic check needs a lock in the gateway and on walle.
// `teardownOnly: true` is the cleanup-only attachment (close/reap): it attaches to whatever
// process the backend has for this id, whatever its egress, purely to save state and issue
// Browser.close. Page work must never use it.
// `timezone` (a parseTimezone result) follows the proxy's rule: it only means something when this
// call starts the Chrome, so an id that already runs is refused. Every other launch parameter is
// the identity from identityParams (the same on every handshake; a running Chrome ignores it).
export async function connect({ id, proxy = null, timezone = null, resume = false, teardownOnly = false, host = HOST, port = PORT, stateDir, persist = true }) {
  if (proxy || timezone || resume) {
    const running = !!(await listBackend({ host, port })).processes?.[id];
    if (running && !resume) {
      const what = proxy ? "a proxy" : "--timezone";
      throw new CloakError("already_running", `fingerprint "${id}" is already running: ${what} applies only when a call starts the browser. Run: cli.mjs close --id ${id} and try again, or use a different --id.`);
    }
    if (!running && resume) throw new CloakError("session_gone", `fingerprint "${id}" is not running or not open to this turn, so its ${proxy?.label ?? "direct"} session is gone. Open it again.`);
  }
  const wsUrl = await openWsEndpoint({ id, proxy: resume ? null : proxy, identity: identityParams({ proxy, timezone, seed: id }), host, port });
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    // Bound the handshake: a backend that accepts the TCP connection but never completes the
    // ws upgrade would otherwise hang forever. fetch/flow/open/step have armWatchdog on top,
    // but the long-lived reaper (reapFingerprint -> connect) has no such backstop.
    const t = setTimeout(() => {
      reject(new CloakError("timeout", "ws handshake timeout (15s)"));
      try {
        ws.close();
      } catch {
        /* already gone */
      }
    }, 15000);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true }
    );
    ws.addEventListener(
      "error",
      (ev) => {
        clearTimeout(t);
        // The WHATWG 'error' event carries no cause; the close event that follows does.
        reject(new CloakError("backend_unreachable", `ws connect to ${redactUrl(wsUrl)} failed${ev?.message ? `: ${ev.message}` : ""}`));
      },
      { once: true }
    );
  });
  // Later socket errors (e.g. ECONNRESET when Chrome drops the pipe in response to a
  // fire-and-forget Browser.close) are plain events on the WHATWG socket — nothing to
  // crash the process — so no swallow-handler is needed. Real failures still surface via
  // CDP send timeouts.

  // The backend keys Chrome processes by fingerprint only. If this id is already alive,
  // /json/version reuses it as-is, whatever egress it was originally started with.
  // Verify the egress of the process we actually attached to before any page work, so callers
  // can never browse through another egress than the one they asked for. This also fails
  // closed when a gateway that does not know the proxy parameter started a direct Chrome.
  let backend;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      backend = (await listBackend({ host, port })).processes?.[id];
      if (backend) break;
      await sleep(50);
    }
  } catch (err) {
    ws.close();
    throw new CloakError(codeOf(err, "backend_unreachable"), `could not verify egress for fingerprint "${id}": ${err?.message ?? err}`);
  }
  if (!backend) {
    ws.close();
    throw new CloakError("backend_error", `could not verify egress for fingerprint "${id}": backend process not listed`);
  }
  const expected = proxy?.label ?? null;
  const actual = proxyLabel(backend.proxy);
  if (actual !== expected && !teardownOnly) {
    ws.close();
    throw new CloakError(
      "egress_mismatch",
      `fingerprint "${id}" is running with ${actual ?? "direct"} egress, not ${expected ?? "direct"}. ` +
        `Run: cli.mjs close --id ${id} and try again, or use a different --id.`
    );
  }
  const cdp = new CDP(ws);
  if (proxy?.auth) answerProxyAuth(cdp, proxy.auth);
  try {
    let state = null;
    if (persist && persistsState(id)) {
      const opts = { id, browserId: new URL(wsUrl).pathname, cdp, stateDir, restore: !teardownOnly };
      if (!stateDir && !process.env.CLOAK_STATE_DIR && (process.env.GENKIAI_SESSION_KEY || teardownOnly)) state = await brokerBrowserState(opts);
      else state = await bindBrowserState(opts);
    }
    // `reason` = what triggered this save (step / open / tab-close / close / reap). Through the broker, Studio debounces the
    // per-step checkpoints and always runs the final ones (close / reap); a local bind saves in full every time.
    cdp.saveState = (reason) => state?.flush(reason ? { reason } : {}) ?? Promise.resolve();
    return { ws, cdp };
  } catch (err) { ws.close(); throw err; }
}

// --- session context (status + network-idle tracking) --------------------------------

// Wire main-document status capture and in-flight request counting onto a session.
function instrumentSession(cdp, sessionId, mainFrameId) {
  const net = { inflight: 0, lastChangeAt: Date.now() };
  const ref = { status: null };
  cdp.on("Network.responseReceived", (p, sid) => {
    if (sid === sessionId && p.frameId === mainFrameId && p.type === "Document") {
      ref.status = p.response.status; // last main-document response = final landing page
    }
  });
  cdp.on("Network.requestWillBeSent", (_p, sid) => {
    if (sid === sessionId) {
      net.inflight++;
      net.lastChangeAt = Date.now();
    }
  });
  const done = (_p, sid) => {
    if (sid === sessionId) {
      net.inflight = Math.max(0, net.inflight - 1);
      net.lastChangeAt = Date.now();
    }
  };
  cdp.on("Network.loadingFinished", done);
  cdp.on("Network.loadingFailed", done);
  return { net, statusRef: ref };
}

// Default mobile UA used when `mobile` is set without an explicit userAgent. A mobile UA
// paired with the device-metrics override below is what makes responsive sites serve their
// mobile layout — most key off viewport width + UA together, so UA alone is not enough.
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

// Apply UA + viewport/device emulation to a CDP session. Both overrides are per-session, so
// this must re-run on every fresh attach (createSession AND interactive-step attachSession),
// else a re-attached target silently loses its mobile/viewport state.
//   viewport: { width, height } | null    mobile: boolean
async function applyEmulation(cdp, sessionId, { userAgent, viewport, mobile } = {}) {
  const ua = userAgent || (mobile ? MOBILE_UA : null);
  if (ua) await cdp.send("Network.setUserAgentOverride", { userAgent: ua }, sessionId);
  if (viewport || mobile) {
    const width = viewport?.width || 390;
    const height = viewport?.height || 844;
    const deviceScaleFactor = mobile ? 3 : 1;
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor, mobile: !!mobile },
      sessionId
    );
    if (mobile) {
      await cdp.send(
        "Emulation.setTouchEmulationEnabled",
        { enabled: true, maxTouchPoints: 5 },
        sessionId
      );
    }
  }
}

// Create a fresh target (tab) and return a ready-to-drive session context.
export async function createSession(cdp, { userAgent, viewport, mobile } = {}) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.enableProxyAuth?.(sessionId);
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Network.enable", {}, sessionId);
  await applyEmulation(cdp, sessionId, { userAgent, viewport, mobile });
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
  const mainFrameId = frameTree.frame.id;
  const { net, statusRef } = instrumentSession(cdp, sessionId, mainFrameId);
  return { cdp, targetId, sessionId, mainFrameId, net, statusRef };
}

// Re-attach to an already-open target (interactive step reconnect).
export async function attachSession(cdp, targetId, { userAgent, viewport, mobile } = {}) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.enableProxyAuth?.(sessionId);
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Network.enable", {}, sessionId);
  await applyEmulation(cdp, sessionId, { userAgent, viewport, mobile });
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
  const mainFrameId = frameTree.frame.id;
  const { net, statusRef } = instrumentSession(cdp, sessionId, mainFrameId);
  return { cdp, targetId, sessionId, mainFrameId, net, statusRef };
}

export async function targetExists(cdp, targetId) {
  const { targetInfos } = await cdp.send("Target.getTargets");
  return targetInfos.some((t) => t.targetId === targetId);
}

// --- in-page eval + element finder ---------------------------------------------------

export async function evalValue(cdp, sessionId, expression) {
  const r = await cdp.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId
  );
  if (r.exceptionDetails) {
    throw stepError("eval failed: " + (r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)));
  }
  return r.result?.value;
}

// Injected helpers: resolve an element by CSS selector or visible text (`text=` style),
// with an `nth` index. Text match picks the leaf-most visible element containing it.
const FINDER_SRC = `
function __cloakVisible(e){
  if(!e) return false;
  const s = getComputedStyle(e);
  if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0') return false;
  const r = e.getBoundingClientRect();
  return r.width>0 && r.height>0;
}
function __cloakFind(d, visibleOnly){
  const nth = d.nth||0;
  if(d.selector){
    let els=[...document.querySelectorAll(d.selector)];
    if(visibleOnly) els=els.filter(__cloakVisible);
    return els[nth]||null;
  }
  if(d.text!=null){
    const t=d.text;
    let hits=[...document.querySelectorAll('body *')].filter(e=>{
      const txt=(e.innerText||e.textContent||'').trim();
      if(!txt.includes(t)) return false;
      return ![...e.children].some(c=>((c.innerText||c.textContent||'').includes(t)));
    });
    // visible operations filter by visibility BEFORE nth — otherwise a hidden
    // duplicate (template / responsive copy / offscreen menu) earlier in DOM order
    // would be picked by nth and then fail the visibility gate, masking the real one.
    if(visibleOnly) hits=hits.filter(__cloakVisible);
    return hits[nth]||null;
  }
  return null;
}`;

const J = (v) => JSON.stringify(v);
const descOf = (a) => ({ selector: a.selector, text: a.text, nth: a.nth });

// Poll an in-page boolean expression until truthy or timeout. Returns whether satisfied.
async function pollUntil(cdp, sessionId, expression, timeout, interval = 120) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let ok = false;
    try {
      ok = !!(await evalValue(cdp, sessionId, expression));
    } catch (e) {
      if (e instanceof CloakError && e.code === "session_gone") throw e; // the browser is gone: no later poll can succeed
      ok = false; // a page-side error (mid-navigation, finder) — poll again
    }
    if (ok) return true;
    if (Date.now() >= deadline) return false;
    await sleep(interval);
  }
}

// --- navigation ----------------------------------------------------------------------

export async function navigate(ctx, url, { timeout = 30000, settle = 600 } = {}) {
  const { cdp, sessionId } = ctx;
  const loaded = new Promise((resolve) =>
    cdp.on("Page.loadEventFired", (_p, sid) => {
      if (sid === sessionId) resolve();
    })
  );
  ctx.statusRef.status = null;
  const nav = await cdp.send("Page.navigate", { url }, sessionId);
  if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
  // Race load against a timeout, but CLEAR the timer once load wins. An un-cleared
  // setTimeout(timeout) keeps the Node event loop alive for the full timeout, delaying
  // natural process exit on paths without an explicit process.exit (e.g. fetch) — that
  // was making every fetch hang ~navTimeout after the work had already finished.
  let timer;
  await Promise.race([
    loaded,
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeout);
    }),
  ]);
  clearTimeout(timer);
  await sleep(settle);
}

// --- screenshots ---------------------------------------------------------------------

// The cloak backend drops the CDP connection (WebSocket close 1006 ⇒ `session_gone`) when one message is larger than
// about 4 MiB. Measured 2026-11-30 on a 390x8968 CSS px page at mobile DPR 3: a PNG of 1170x21000 px (4.0 MB base64)
// passed, 1170x22500 px failed, and a JPEG of 1170x26700 px (1.9 MB) passed, so the limit is the message size. A
// full-page shot is therefore taken in strips and joined into one PNG (png.mjs PngStripJoiner).
// A strip is bounded by its worst case, not by a typical page: an incompressible RGBA strip is 4 bytes a pixel plus a
// filter byte a row, and base64 adds a third. 700,000 px ⇒ about 2.8 MB of PNG ⇒ 3.74 MB in the message.
export const STRIP_MAX_PIXELS = 700_000;
// About 115 strips. With the per-strip time measured on walle this fits FULL_PAGE_BUDGET_MS, which the CLI adds to its
// watchdog for a full-page shot (fetch, and a flow or step screenshot with fullPage).
export const FULL_PAGE_MAX_PIXELS = 80_000_000;
export const FULL_PAGE_BUDGET_MS = 90_000;

async function capturePng(cdp, sessionId, clip) {
  const shot = await cdp.send(
    "Page.captureScreenshot",
    { format: "png", ...(clip ? { captureBeyondViewport: true, clip } : {}) },
    sessionId
  );
  return Buffer.from(shot.data, "base64");
}

export async function captureScreenshot(ctx, { name, fullPage = false, path } = {}) {
  const { cdp, sessionId } = ctx;
  let buf;
  let strips = 1;
  if (fullPage) {
    const m = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
    const cs = m.cssContentSize || m.contentSize;
    const total = Math.max(1, Math.ceil(cs.height));
    const width = Math.max(1, Math.ceil(cs.width));
    const refuse = (px, scale) => {
      throw new CloakError(
        "failed",
        `full-page screenshot refused: the page is ${width}x${total} CSS px at ${scale} device px per CSS px ` +
          `(${Math.ceil(px / 1e6)} Mpx, limit ${FULL_PAGE_MAX_PIXELS / 1e6} Mpx). Take a first-screen shot, or scroll and shoot parts.`
      );
    };
    // Each strip is its own beyond-viewport capture. Chrome renders it without changing the page's layout viewport, so
    // a 100vh section keeps the viewport height and the content below it stays (measured 2026-11-30: strips equal a
    // single beyond-viewport shot). Resizing the view to the whole page instead stretched such a section over the
    // page and cut everything under it.
    // The scale is measured, never assumed (page zoom and the capture surface can differ from devicePixelRatio):
    //  1. a tiny probe of at most 32x32 CSS px gives a rough scale (10 % margin for its rounding), whatever the scale is;
    //  2. a page that fits one strip at the rough scale is one capture;
    //  3. else a full-width calibration strip, bounded with the rough scale, gives the exact scale from its width.
    // Strips then start and end on whole device-pixel rows: their CSS height is a multiple of the smallest q with
    // scale*q whole (1 at DPR 1, 2 or 3; 8 at 2.625). Chrome rounds the y and the height of a fractional clip
    // separately, which dropped a row at each seam (measured 2026-11-30). With no such q within the budget (an odd
    // zoom such as 110 %), strips use whole CSS rows and a seam can be one device row off: a known limit.
    const pw = Math.min(width, 32);
    const ph = Math.min(total, 32);
    const tiny = pngSize(await capturePng(cdp, sessionId, { x: 0, y: 0, width: pw, height: ph, scale: 1 }));
    const est = Math.max(tiny.width / pw, tiny.height / ph);
    const rough = est * 1.1;
    // the page limit is checked on the measured scale, before any capture bigger than the probe (a reported ratio can be too high or too low)
    if (width * total * est * est > FULL_PAGE_MAX_PIXELS) refuse(width * total * est * est, est);
    if (width * total * rough * rough <= STRIP_MAX_PIXELS) {
      buf = await capturePng(cdp, sessionId, { x: 0, y: 0, width, height: total, scale: 1 });
    } else {
      // the calibration strip needs only a 2 % margin: a 32 px probe rounds by at most 1.6 %
      const calRows = Math.floor(STRIP_MAX_PIXELS / (width * est * est * 1.04));
      if (calRows < 1) refuse(width * total * est * est, est); // not even one full-width row fits a message
      const cal = pngSize(await capturePng(cdp, sessionId, { x: 0, y: 0, width, height: Math.min(total, calRows, 8), scale: 1 }));
      const scale = cal.width / width;
      if (cal.width * Math.round(total * scale) > FULL_PAGE_MAX_PIXELS) refuse(cal.width * Math.round(total * scale), scale);
      const whole = (v) => Math.abs(v - Math.round(v)) < 1e-6;
      let q = 1;
      while (q < 64 && !whole(scale * q)) q += 1;
      if (!whole(scale * q) || q * scale * cal.width > STRIP_MAX_PIXELS) q = 1;
      const stripCss = Math.max(1, Math.floor(STRIP_MAX_PIXELS / (cal.width * scale) / q) * q);
      const joiner = new PngStripJoiner();
      for (let y = 0; y < total; y += stripCss) {
        const h = Math.min(stripCss, total - y);
        // every row the browser returns is kept: on the exact grid a strip is exactly h*scale rows
        await joiner.push(await capturePng(cdp, sessionId, { x: 0, y, width, height: h, scale: 1 }));
      }
      strips = joiner.count;
      buf = await joiner.finish();
    }
  } else {
    buf = await capturePng(cdp, sessionId, null);
  }
  const safe = String(name || `shot-${Date.now()}`).replace(/[^a-z0-9_.-]+/gi, "-");
  const out = path || `${SHOTS_DIR}/${safe}.png`;
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, buf);
  return { path: out, bytes: buf.length, strips };
}

// --- single-step executor ------------------------------------------------------------

// A step is one object with exactly one action key. Shared by flow mode (run an array)
// and interactive mode (run one at a time). Returns a structured per-step result.
const ACTION_KEYS = [
  "goto", "click", "type", "fill", "key", "wait", "assert", "screenshot", "eval",
  "setCookies", "setStorage", "getCookies", "clearCookies",
];

export async function runStep(ctx, step, i = 0, opts = {}) {
  const t0 = Date.now();
  const action = ACTION_KEYS.find((k) => k in step) || "(none)";
  const result = { i, action, ok: false, ms: 0 };
  try {
    await dispatchStep(ctx, step, result, opts);
    result.ok = true;
  } catch (err) {
    result.ok = false;
    result.error = err?.message ?? String(err);
    result.code = codeOf(err, "step_failed"); // stable code next to the text (SKILL.md «错误码»)
    // Auto-capture a screenshot on any failure to make the report actionable.
    try {
      const shot = await captureScreenshot(ctx, { name: `fail-${i}-${action}` });
      result.screenshot = shot.path;
    } catch {
      /* best effort */
    }
  }
  result.ms = Date.now() - t0;
  try {
    result.url = await evalValue(ctx.cdp, ctx.sessionId, "location.href");
  } catch {
    /* ignore */
  }
  return result;
}

async function dispatchStep(ctx, step, result, opts) {
  const { cdp, sessionId } = ctx;

  if ("goto" in step) {
    const url = lanRewrite(step.goto, opts.lan);
    await navigate(ctx, url, { timeout: step.timeout ?? 30000, settle: step.settle ?? 600 });
    result.status = ctx.statusRef.status;
    return;
  }

  if ("click" in step) {
    const d = descOf(step.click);
    const timeout = step.click.timeout ?? 10000;
    const ready = await pollUntil(
      cdp,
      sessionId,
      `${FINDER_SRC}; !!__cloakFind(${J(d)}, true)`,
      timeout
    );
    if (!ready) throw stepError(`click target not present+visible within ${timeout}ms: ${J(d)}`);
    const tag = await evalValue(
      cdp,
      sessionId,
      `${FINDER_SRC}; (()=>{const el=__cloakFind(${J(d)}, true); if(!el) throw new Error('vanished'); el.scrollIntoView({block:'center'}); el.click(); return el.tagName;})()`
    );
    result.clicked = tag;
    return;
  }

  if ("type" in step || "fill" in step) {
    const a = step.type || step.fill;
    const clear = "fill" in step ? true : a.clear ?? false; // fill replaces, type appends
    const d = descOf(a);
    const timeout = a.timeout ?? 10000;
    const ready = await pollUntil(
      cdp,
      sessionId,
      `${FINDER_SRC}; !!__cloakFind(${J(d)}, true)`,
      timeout
    );
    if (!ready) throw stepError(`input not found (visible) within ${timeout}ms: ${J(d)}`);
    // React-safe value set: native value setter + bubbling input/change events, else a
    // controlled input's onChange never fires and the framework state stays stale.
    const val = await evalValue(
      cdp,
      sessionId,
      `${FINDER_SRC}; (()=>{
        const el=__cloakFind(${J(d)}, true); if(!el) throw new Error('vanished');
        el.focus();
        const isTA = el instanceof HTMLTextAreaElement;
        const proto = isTA ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto,'value') && Object.getOwnPropertyDescriptor(proto,'value').set;
        const value = ${clear ? J(a.text) : `(el.value||'') + ${J(a.text)}`};
        if(setter && (el instanceof HTMLInputElement || isTA)) setter.call(el, value); else el.value = value;
        el.dispatchEvent(new Event('input',{bubbles:true}));
        el.dispatchEvent(new Event('change',{bubbles:true}));
        return el.value;
      })()`
    );
    result.value = val;
    return;
  }

  if ("key" in step) {
    await pressKey(cdp, sessionId, step.key.key || step.key);
    return;
  }

  if ("wait" in step) {
    await doWait(ctx, step.wait);
    return;
  }

  if ("assert" in step) {
    await doAssert(ctx, step.assert, result);
    return;
  }

  if ("screenshot" in step) {
    const shot = await captureScreenshot(ctx, {
      name: step.screenshot.name || `step-${result.i}`,
      fullPage: !!step.screenshot.fullPage,
    });
    result.screenshot = shot.path;
    return;
  }

  if ("eval" in step) {
    const value = await evalValue(cdp, sessionId, step.eval.js ?? step.eval);
    const key = step.eval.as || `extract-${result.i}`;
    result.extract = { key, value };
    return;
  }

  if ("setCookies" in step) {
    await cdp.send("Network.setCookies", { cookies: step.setCookies }, sessionId);
    result.cookies = step.setCookies.length;
    return;
  }

  if ("getCookies" in step) {
    // T97 · 唯一能看见 httpOnly 的读法（document.cookie 按规范看不见它，而认证 cookie 全是
    // httpOnly）。返回字段与 setCookies 收的 CookieParam 同套 —— 导出可**原样**喂回 set。
    // 可选 urls 过滤走 Network.getCookies；全量走 Network.getAllCookies（新 CDP 弃用时回落
    // Storage.getCookies，两者返回同构 Cookie[]）。
    const spec = step.getCookies && typeof step.getCookies === "object" ? step.getCookies : {};
    const urls = Array.isArray(spec.urls) && spec.urls.length > 0 ? spec.urls : null;
    let cookies;
    if (urls) {
      ({ cookies } = await cdp.send("Network.getCookies", { urls }, sessionId));
    } else {
      try {
        ({ cookies } = await cdp.send("Network.getAllCookies", {}, sessionId));
      } catch {
        ({ cookies } = await cdp.send("Storage.getCookies", {}));
      }
    }
    const key = spec.as || `cookies-${result.i}`;
    result.extract = { key, value: cookies };
    result.cookies = cookies.length;
    return;
  }

  if ("clearCookies" in step) {
    // T97 · 恢复会话前清场，避免旧 cookie 与新注入的打架。
    await cdp.send("Network.clearBrowserCookies", {}, sessionId);
    return;
  }

  if ("setStorage" in step) {
    const { local = {}, session = {} } = step.setStorage;
    await evalValue(
      cdp,
      sessionId,
      `(()=>{
        const L=${J(local)}, S=${J(session)};
        for(const k in L) localStorage.setItem(k, L[k]);
        for(const k in S) sessionStorage.setItem(k, S[k]);
        return true;
      })()`
    );
    return;
  }

  throw stepError(`unknown step (no recognized action key): ${J(step)}`);
}

const KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};

async function pressKey(cdp, sessionId, keyName) {
  const k = KEY_MAP[keyName];
  if (!k) throw stepError(`unsupported key: ${keyName} (Enter/Tab/Escape only)`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...k }, sessionId);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...k }, sessionId);
}

async function doWait(ctx, w) {
  const { cdp, sessionId } = ctx;
  const timeout = w.timeout ?? 10000;

  if ("ms" in w) {
    await sleep(w.ms);
    return;
  }
  if ("networkIdle" in w) {
    const idleMs = typeof w.networkIdle === "number" ? w.networkIdle : 500;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (ctx.net.inflight === 0 && Date.now() - ctx.net.lastChangeAt >= idleMs) return;
      await sleep(60);
    }
    throw stepError(`wait networkIdle(${idleMs}ms) timed out after ${timeout}ms (inflight=${ctx.net.inflight})`);
  }

  let expr;
  let label;
  // selector/text waits require the element to be present AND visible ("appears",
  // matching Playwright's default) — otherwise a display:none element that's always in
  // the DOM would satisfy the wait before the UI actually reveals it.
  if ("selector" in w) {
    const d = { selector: w.selector, nth: w.nth };
    expr = `${FINDER_SRC}; !!__cloakFind(${J(d)}, true)`;
    label = `selector ${w.selector} (visible)`;
  } else if ("text" in w) {
    const d = { text: w.text, nth: w.nth };
    expr = `${FINDER_SRC}; !!__cloakFind(${J(d)}, true)`;
    label = `text "${w.text}" (visible)`;
  } else if ("url" in w) {
    expr = `location.href.includes(${J(w.url)})`;
    label = `url ~ ${w.url}`;
  } else if ("js" in w) {
    expr = `!!(${w.js})`;
    label = `js predicate`;
  } else {
    throw stepError(`unknown wait spec: ${J(w)}`);
  }
  const ok = await pollUntil(cdp, sessionId, expr, timeout);
  if (!ok) throw stepError(`wait for ${label} timed out after ${timeout}ms`);
}

async function doAssert(ctx, a, result) {
  const { cdp, sessionId } = ctx;
  const kind = a.kind;
  let pass = false;
  let detail = "";

  if (kind === "exists" || kind === "visible") {
    const expr =
      kind === "visible"
        ? `${FINDER_SRC}; !!__cloakFind(${J(descOf(a))}, true)`
        : `${FINDER_SRC}; !!__cloakFind(${J(descOf(a))})`;
    pass = !!(await evalValue(cdp, sessionId, expr));
    detail = `${kind} ${J(descOf(a))}`;
  } else if (kind === "textContains") {
    const actual = await evalValue(
      cdp,
      sessionId,
      `${FINDER_SRC}; (()=>{const el=__cloakFind(${J(descOf(a))}); return el?(el.innerText||el.textContent||''):null;})()`
    );
    pass = actual != null && actual.includes(a.value);
    detail = `textContains "${a.value}" — actual: ${actual == null ? "(no element)" : J(String(actual).slice(0, 120))}`;
  } else if (kind === "urlMatches") {
    const href = await evalValue(cdp, sessionId, "location.href");
    pass = String(href).includes(a.value);
    detail = `urlMatches "${a.value}" — actual: ${href}`;
  } else if (kind === "count") {
    const n = await evalValue(cdp, sessionId, `document.querySelectorAll(${J(a.selector)}).length`);
    pass = n === a.value;
    detail = `count ${a.selector} === ${a.value} — actual: ${n}`;
  } else if (kind === "jsTrue") {
    pass = !!(await evalValue(cdp, sessionId, `!!(${a.js})`));
    detail = `jsTrue: ${a.js}`;
  } else {
    throw stepError(`unknown assert kind: ${kind}`);
  }

  result.assert = { kind, pass, detail };
  if (!pass) throw stepError(`assert failed: ${detail}`);
}

// --- session state file (interactive open/step/close) --------------------------------

function statePath(id) {
  return `${SESSION_DIR}/${leaseSeed(id)}.json`;
}

export async function writeState(id, data) {
  const path = statePath(id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2));
}

export async function readState(id) {
  try {
    return JSON.parse(await readFile(statePath(id), "utf8"));
  } catch {
    return null;
  }
}

export async function clearState(id) {
  await rm(statePath(id), { force: true });
}

// The lease file's modified time (ms) = the last open / step of this id on this host; null when there is no lease.
// cloak-reaper counts it as activity for the 2-hour idle rule.
export async function leaseMtimeMs(id) {
  try {
    return (await stat(statePath(id))).mtimeMs;
  } catch {
    return null;
  }
}

// --- backend pool introspection + reaping --------------------------------------------

// GET the CloakBrowser router status page (http://HOST:PORT/):
//   { status, active, processes: { <seed>: { pid, port, seed, connections, timezone, locale, proxy } } }
// This is the only window into per-fingerprint backend Chromes (each --id = one process);
// /json/list only shows the default instance's own tabs.
export async function listBackend({ host = HOST, port = PORT } = {}) {
  const resp = await fetch(backendUrl("/", {}, { host, port }), { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new CloakError(codeForStatus(resp.status), `CloakBrowser status ${resp.status}`);
  return backendJson(resp, "CloakBrowser status");
}

// Reconnect to one fingerprint's EXISTING backend Chrome and fire Browser.close to free it.
// The /json/version handshake carries only the fingerprint, so it reuses the running
// process instead of spawning a new one.
// Fire-and-forget Browser.close (it never replies — see cli.mjs teardown).
// W9 review #1 [2] · `open --ttl` 的保留声明：拿着网关 token（租户席位）⇒ POST 网关 /genkiai/keep（网关按 ns 加前缀、落盘；
// reaper 跑 genkiai-svc 时从 /genkiai/online 一并读到 —— 席位自己 ~/.cloak/keep.json 它读不到）。没 token（母舰 / 直连）⇒ 只有
// 本地 keep 表（调用方另写，逐字节不变）。返回网关认下的 until（撤销 = 0）；网关不可达 / 拒 ⇒ 抛给调用方。
export async function gatewayKeep(id, untilMs, { host = HOST, port = PORT } = {}) {
  if (!TOKEN) return null;
  const resp = await fetch(backendUrl("/genkiai/keep", { fingerprint: sanitizeSeed(id), until: String(Math.max(0, Math.floor(untilMs))) }, { host, port }), {
    method: "POST",
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new CloakError(codeForStatus(resp.status), `gateway keep HTTP ${resp.status}`);
  const body = await backendJson(resp, "gateway keep HTTP");
  return typeof body?.until === "number" ? body.until : null;
}

// `saveState: false` = close without saving: the attachment then never binds the browser state at all, so nothing about the saved
// state can fail the "no save" attempt (with a state dir of its own a bind locks and reads the archive at connect; through the
// broker the one request is the save itself, and this attempt makes none).
export async function reapFingerprint(seed, { saveState = true } = {}) {
  const { ws, cdp } = await connect({ id: seed, teardownOnly: true, persist: saveState });
  try {
    if (saveState) await cdp.saveState("reap");
    cdp.send("Browser.close").catch(() => {});
  } finally {
    await sleep(200);
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
}
