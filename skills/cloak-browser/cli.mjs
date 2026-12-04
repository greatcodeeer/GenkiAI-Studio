#!/usr/bin/env node
// CloakBrowser CLI — drive a fingerprinted remote Chrome over CDP (direct egress by default).
// Five entry points, all sharing one action core (cdp.mjs):
//
//   cli.mjs <url> [opts]                 one-shot fetch (text/html/json/screenshot)
//   cli.mjs flow <flow.json> [opts]      run a declared multi-step flow, structured report
//   cli.mjs open  --id X <url> [--lan|--proxy <url>]   open a persistent interactive session
//   cli.mjs step  --id X '<json-step>'   run ONE step against the persistent session
//   cli.mjs close --id X                 tear the session down
//
// flow = repeatable E2E test (one process, one session lifetime, per-step report).
// open/step/close = interactive step-by-step debugging — the remote target survives
// between invocations (same fingerprint id), so cookies/DOM/URL carry over for free.
//
// Egress is direct (the cloak host's own network / public IP) unless a call names a proxy with
// --proxy <url>. A call that cannot honor the proxy stops: it never falls back to direct.
// LAN mode (--lan) stays direct and additionally rewrites localhost/127.0.0.1 to an address the backend browser can reach
// this machine at (CLOAK_LAN_HOST / docker bridge / tailnet — see cdp.mjs resolveLanHost),
// so it can hit a dev server running here (bind it to 0.0.0.0).
//
// Failures carry a stable code (cdp.mjs ERROR_CODES, SKILL.md «错误码»): the last stderr line is
// `cloak-error: <code>: <text>`, and the JSON-producing commands (open/step/close/flow/reap, fetch
// --format json) also print `{"ok":false,"code":…,"error":…}` on stdout. Callers branch on the
// code; the text may change.

import { readFile } from "node:fs/promises";
import {
  connect,
  createSession,
  attachSession,
  navigate,
  captureScreenshot,
  FULL_PAGE_BUDGET_MS,
  runStep,
  evalValue,
  sanitizeSeed,
  parseTimezone,
  parseProxy,
  lanRewrite,
  readState,
  writeState,
  clearState,
  targetExists,
  sleep,
  listBackend,
  reapFingerprint,
  leaseSeed,
  gatewayKeep,
  TOKEN,
  CloakError,
  codeOf,
} from "./cdp.mjs";
import { clearKeep, writeKeepUntil } from "./keep-store.mjs";
import { BROKER_RESTORE_TIMEOUT_MS, BROKER_SAVE_TIMEOUT_MS, LOCK_WAIT_MS, SAVE_TIMEOUT_MS, persistsState } from "./browser-state.mjs";

// Saved login state (only `lv-…` ids, `persistsState`). A watchdog adds, on top of the command's own work, the longest each state
// call the command awaits can take. That is the broker client's own limit for the request, so a watchdog never fires while a
// state call can still answer (a bind / flush run in this process is one lock wait and one pass, which is less).
//   restore   the connect to a browser generation the archive has not seen: one request (a lock wait and the restore pass).
//   saves     each `cdp.saveState` checkpoint: one request (Studio binds, then flushes: two lock waits, the bounded check
//             before the flush's lock, and a save pass).
//   teardown  the connect of close / reap. Through the broker it makes no state request: the one request is the final save.
//             With a state dir of its own (CLOAK_STATE_DIR: cdp.mjs binds in this process) it is one more lock wait and,
//             when no archive exists yet, one seeding pass.
const RESTORE_BUDGET_MS = BROKER_RESTORE_TIMEOUT_MS;
const SAVE_BUDGET_MS = BROKER_SAVE_TIMEOUT_MS;
const TEARDOWN_BIND_BUDGET_MS = process.env.CLOAK_STATE_DIR ? LOCK_WAIT_MS + SAVE_TIMEOUT_MS : 0;
function stateBudgetMs(id, { restore = false, saves = 0, teardown = false }) {
  return persistsState(id) ? (restore ? RESTORE_BUDGET_MS : 0) + saves * SAVE_BUDGET_MS + (teardown ? TEARDOWN_BIND_BUDGET_MS : 0) : 0;
}

// --- failure reporting (stable codes) ----------------------------------------------
// Every failure ends here (main().catch, or the watchdog): one stderr line
// `cloak-error: <code>: <text>`, plus `{"ok":false,"code","error"}` on stdout when this command's
// success output is JSON, so a caller reads the code from the stream it reads results from.
// Exit code stays 1. Usage errors throw CloakError("invalid_args", …) and land here too.
let jsonOut = false;
// The one stderr line every failure ends with. Line breaks in the text are escaped so the last stderr
// line is always this one (a caller reads `cloak-error: <code>: ` there); the JSON keeps the original text.
const codeLine = (code, text) => `cloak-error: ${code}: ${String(text).replace(/\r?\n/g, "\\n")}\n`;
function reportFailure(err, fallback = "failed") {
  const code = codeOf(err, fallback);
  // Node's fetch hides the system error in `cause` ("fetch failed" alone says nothing about ECONNREFUSED).
  const cause = err?.cause?.code ?? err?.cause?.message;
  const message = (err?.message ?? String(err)) + (cause && !String(err?.message ?? "").includes(cause) ? ` (${cause})` : "");
  process.stderr.write(codeLine(code, message));
  // Exit from the write callback — process.exit() truncates piped stdout if called before the buffer drains.
  if (jsonOut) process.stdout.write(JSON.stringify({ ok: false, code, error: message }) + "\n", () => process.exit(1));
  else process.exit(1);
}
const usage = (message) => new CloakError("invalid_args", message);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function parseArgs(argv) {
  const bool = new Set([
    "full-page",
    "include-html",
    "lan",
    "continue-on-fail",
    "mobile",
    "help",
    "dry-run",
  ]);
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const eq = key.indexOf("=");
      if (eq > 0) args[key.slice(0, eq)] = key.slice(eq + 1);
      else if (bool.has(key)) args[key] = true;
      else args[key] = argv[++i];
    } else {
      args._.push(a);
    }
  }
  return args;
}

// Parse a --viewport "WxH" string (e.g. "390x844") into { width, height }; exit on bad input.
function parseViewport(s) {
  if (!s) return null;
  const m = String(s).trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  if (!m) throw usage(`invalid --viewport "${s}" (expected WxH, e.g. 390x844)`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

// A proxy that this call cannot honor must stop the call. Going on would browse from the host's own IP.
function resolveProxy(args, lan) {
  if (!("proxy" in args)) return null;
  if (lan) throw usage("--lan and --proxy cannot be used together: a proxy cannot reach a local address");
  return parseProxy(args.proxy); // a bad shape throws CloakError("invalid_args", …)
}

// --timezone <IANA>: the zone a Chrome this call starts presents (launch-only, like --proxy). Without
// it a direct launch uses CLOAK_TIMEZONE / this machine's zone and a proxied launch none (cdp.mjs identityParams).
function resolveTimezone(args) {
  if ("timezone" in args && (args.timezone === undefined || args.timezone === true || args.timezone === "")) throw usage("--timezone needs an IANA zone, for example --timezone Asia/Tokyo");
  return parseTimezone(args.timezone);
}

function printUsage() {
  process.stderr.write(
    "Usage:\n" +
      "  cli.mjs <url> [--id <fp>] [--format text|html|json|screenshot] [--lan|--proxy <url>] [--timezone <IANA>]\n" +
      "          [--wait <ms>] [--timeout <ms>] [--full-page] [--screenshot <path>]\n" +
      "          [--include-html] [--user-agent <ua>]\n" +
      "          [--viewport <WxH>] [--mobile]\n" +
      "  cli.mjs flow  <flow.json> [--id <fp>] [--lan|--proxy <url>] [--timezone <IANA>] [--base-url <url>] [--continue-on-fail] [--viewport <WxH>] [--mobile]\n" +
      "  cli.mjs open  --id <fp> <url> [--lan|--proxy <url>] [--timezone <IANA>] [--timeout <ms>] [--wait <ms>] [--viewport <WxH>] [--mobile] [--ttl <seconds>]\n" +
      "  cli.mjs step  --id <fp> '<json-step>'   (or --step-file <path>)\n" +
      "  cli.mjs close --id <fp>\n" +
      "  cli.mjs reap  [--dry-run]            free idle (connections=0) orphan Chromes on the backend\n"
  );
}

// Best-effort async cleanup the hard watchdog runs (bounded) BEFORE exiting. fetch/flow
// register teardown here right after connect(), so a hang AFTER a backend Chrome has been
// spawned still fires Browser.close instead of leaking the process via a raw process.exit.
// open/step deliberately leave it null — their target is meant to survive for later steps.
let activeCleanup = null;
function setWatchdogCleanup(fn) {
  activeCleanup = fn;
}

// Hard watchdog so a hung backend/page can never wedge the caller forever. On fire it runs any
// registered cleanup (capped at 3s so cleanup itself can't wedge it) then exits non-zero.
function armWatchdog(ms, label) {
  const t = setTimeout(async () => {
    if (activeCleanup) {
      try {
        await Promise.race([Promise.resolve(activeCleanup()), sleep(3000)]);
      } catch {
        /* best effort — leak is still better avoided than the process wedging */
      }
    }
    reportFailure(new CloakError("timeout", `[cloak] hard timeout after ${ms}ms (${label})`));
  }, ms);
  t.unref();
  return t;
}

// Upper-bound ms a single step could legitimately take, derived from its declared
// timeout/ms — so the hard watchdog is sized to the work and never cuts a valid long
// wait (e.g. {"wait":{"ms":60000}}) short.
function stepBudgetMs(step) {
  let declared = 5000;
  if (step.goto != null) {
    declared =
      (typeof step.timeout === "number" ? step.timeout : 30000) +
      (typeof step.settle === "number" ? step.settle : 600);
  } else if (step.click || step.type || step.fill) {
    const a = step.click || step.type || step.fill;
    declared = typeof a.timeout === "number" ? a.timeout : 10000;
  } else if (step.wait) {
    const w = step.wait;
    declared =
      typeof w.ms === "number" ? w.ms : typeof w.timeout === "number" ? w.timeout : 10000;
  }
  if (step.screenshot && step.screenshot.fullPage) declared = FULL_PAGE_BUDGET_MS; // taken in strips (cdp.mjs captureScreenshot)
  return declared + 10000; // margin for connect/attach/eval overhead
}

// Terminate the fingerprint's whole browser (fetch/flow own it). Closing the BROWSER —
// not just the tab — frees the per-fingerprint Chrome process; leaked Chromes exhaust
// the backend pool ("Chrome failed to start").
//
// NEVER await Browser.close: Chrome drops the CDP socket without replying to it, so the
// response never arrives and awaiting hangs ~30s until the socket dies. Fire it (the
// frame is written synchronously by cdp.send), let it flush, then drop the ws.
async function teardown(ws, cdp) {
  let saved = true;
  try { await cdp.saveState("close"); } // the final save before this browser goes away — never debounced
  catch { saved = false; process.stderr.write(codeLine("state_save_failed", "Browser login state could not be saved.")); process.exitCode = 1; }
  try {
    cdp.send("Browser.close").catch(() => {});
  } catch {
    /* ignore */
  }
  await sleep(150);
  try {
    ws.close();
  } catch {
    /* already closed */
  }
  return saved;
}

// --- one-shot fetch (unchanged output contract) --------------------------------------

async function runFetch(args) {
  const target = args._[0];
  const format = args.format || "text";
  jsonOut = format === "json";
  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    throw usage(`invalid url: ${target}`);
  }

  const lan = !!args.lan;
  const proxy = resolveProxy(args, lan);
  const id = sanitizeSeed(args.id || targetUrl.hostname || "genkiai-default");
  const waitMs = Number(args.wait ?? 800);
  const navTimeout = Number(args.timeout ?? 30000);
  const fullPage = !!args["full-page"];
  const includeHtml = !!args["include-html"];
  const userAgent = args["user-agent"];
  const viewport = parseViewport(args.viewport);
  const mobile = !!args.mobile;
  const navUrl = lanRewrite(target, lan);
  const screenshotPath =
    args.screenshot || (format === "screenshot" ? `/tmp/cloak-${Date.now()}.png` : null);

  // a full-page shot is taken in strips (cdp.mjs captureScreenshot): give it its own budget on top
  armWatchdog(navTimeout + waitMs + 15000 + (format === "screenshot" && fullPage ? FULL_PAGE_BUDGET_MS : 0) + stateBudgetMs(id, { restore: true, saves: 1 }), "fetch");
  console.error(
    `[cloak] id="${id}" format=${format} lan=${lan} egress=${proxy?.label ?? "direct"} mobile=${mobile}` +
      `${viewport ? ` viewport=${viewport.width}x${viewport.height}` : ""} -> ${navUrl}`
  );

  const { ws, cdp } = await connect({ id, proxy, timezone: resolveTimezone(args) });
  setWatchdogCleanup(() => teardown(ws, cdp));
  let pendingJson = null; // --format json is written after teardown, so a failed state save can mark it
  try {
    const ctx = await createSession(cdp, { userAgent, viewport, mobile });
    await navigate(ctx, navUrl, { timeout: navTimeout, settle: waitMs });

    const finalUrl = await evalValue(cdp, ctx.sessionId, "location.href");
    const title = await evalValue(cdp, ctx.sessionId, "document.title");
    const status = ctx.statusRef.status;

    if (format === "screenshot") {
      const shot = await captureScreenshot(ctx, { fullPage, path: screenshotPath });
      process.stdout.write(
        `Saved screenshot: ${shot.path} (${shot.bytes} bytes)\n` +
          `URL: ${finalUrl}  HTTP: ${status ?? "?"}  TITLE: ${title ?? ""}\n`
      );
      return; // finally owns teardown
    }

    const text = await evalValue(cdp, ctx.sessionId, "document.body ? document.body.innerText : ''");
    let html = null;
    if (format === "html" || (format === "json" && includeHtml)) {
      html = await evalValue(cdp, ctx.sessionId, "document.documentElement.outerHTML");
    }

    if (status === null && !(text && text.trim())) {
      console.error(
        "[cloak] warning: empty page and no HTTP status — browser networking may have failed"
      );
    }

    if (format === "html") {
      process.stdout.write(html ?? "");
    } else if (format === "json") {
      const out = {
        id,
        requestedUrl: target,
        finalUrl,
        status,
        title,
        text,
      };
      if (includeHtml) out.html = html;
      pendingJson = out;
    } else {
      process.stdout.write(
        `=== ${finalUrl} (HTTP ${status ?? "?"}) — ${title ?? ""} ===\n\n${text ?? ""}\n`
      );
    }
  } finally {
    const saved = await teardown(ws, cdp);
    setWatchdogCleanup(null);
    if (pendingJson) {
      // Text / html / screenshot output is already on stdout by now: for those formats the stderr code
      // line and exit code 1 (teardown sets it) carry the failure.
      if (!saved) Object.assign(pendingJson, { ok: false, code: "state_save_failed", error: "Browser login state could not be saved." });
      process.stdout.write(JSON.stringify(pendingJson, null, 2) + "\n");
    }
  }
}

// --- declarative flow ----------------------------------------------------------------

async function runFlow(args) {
  jsonOut = true;
  const file = args._[1];
  if (!file) throw usage("flow: missing <flow.json>");
  let flow;
  try {
    flow = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    throw usage(`flow: could not read ${file}: ${e?.message ?? e}`);
  }
  if (!isObject(flow)) throw usage(`flow: ${file} must hold one JSON object`);
  if (flow.steps !== undefined && !(Array.isArray(flow.steps) && flow.steps.every(isObject))) {
    throw usage(`flow: "steps" in ${file} must be an array of step objects`);
  }
  const lan = !!args.lan || !!flow.lan;
  // "proxy": false is the one accepted value: it says direct, and existing flow files use it.
  if ("proxy" in flow && flow.proxy !== false) {
    throw usage("flow: a flow file cannot set a proxy; pass --proxy <url> on the command line");
  }
  const proxy = resolveProxy(args, lan);
  const baseUrl = args["base-url"] || flow.baseUrl || "";
  const id = sanitizeSeed(args.id || flow.id || "cloak-flow");
  const userAgent = args["user-agent"] || flow.userAgent;
  const viewport = parseViewport(args.viewport || flow.viewport);
  const mobile = !!(args.mobile || flow.mobile);
  const stopOnFail = !(args["continue-on-fail"] || flow.continueOnFail);
  const steps = (flow.steps || []).map((s) =>
    baseUrl ? JSON.parse(JSON.stringify(s).split("${baseUrl}").join(baseUrl)) : s
  );

  armWatchdog(15000 + steps.reduce((sum, s) => sum + stepBudgetMs(s), 0) + stateBudgetMs(id, { restore: true, saves: 1 }), "flow");
  console.error(
    `[cloak] flow id="${id}" lan=${lan} egress=${proxy?.label ?? "direct"} baseUrl="${baseUrl}" steps=${steps.length}`
  );

  const { ws, cdp } = await connect({ id, proxy, timezone: resolveTimezone(args) });
  setWatchdogCleanup(() => teardown(ws, cdp));
  const report = { ok: true, id, baseUrl, steps: [], extracts: {}, finalUrl: null };
  try {
    const ctx = await createSession(cdp, { userAgent, viewport, mobile });
    for (let i = 0; i < steps.length; i++) {
      const r = await runStep(ctx, steps[i], i, { lan });
      if (r.extract) {
        report.extracts[r.extract.key] = r.extract.value;
        delete r.extract; // keep per-step lean; values collected at top level
      }
      report.steps.push(r);
      if (!r.ok) {
        report.ok = false;
        // The first failure fills the top-level { code, error } (SKILL.md «错误码»), for callers that only read the top level.
        if (!report.code) Object.assign(report, { code: r.code ?? "step_failed", error: `step ${r.i} (${r.action}): ${r.error}` });
        if (stopOnFail) break;
      }
    }
    report.finalUrl = await evalValue(cdp, ctx.sessionId, "location.href").catch(() => null);
  } finally {
    if (!(await teardown(ws, cdp))) {
      report.ok = false;
      if (!report.code) Object.assign(report, { code: "state_save_failed", error: "Browser login state could not be saved." });
    }
    setWatchdogCleanup(null);
  }
  if (!report.ok) process.stderr.write(codeLine(report.code, report.error));
  // Exit from the write callback, not synchronously after it — process.exit() drops
  // unflushed stdout when it's a pipe, truncating large reports for a piped consumer.
  process.stdout.write(JSON.stringify(report, null, 2) + "\n", () =>
    process.exit(report.ok ? 0 : 1)
  );
}

// --- interactive: open / step / close ------------------------------------------------

async function runOpen(args) {
  jsonOut = true;
  const url = args._[1];
  if (!url) throw usage("open: missing <url>");
  const lan = !!args.lan;
  const proxy = resolveProxy(args, lan);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw usage(`invalid url: ${url}`);
  }
  const id = sanitizeSeed(args.id || parsed.hostname);
  const userAgent = args["user-agent"];
  const viewport = parseViewport(args.viewport);
  const mobile = !!args.mobile;
  const navUrl = lanRewrite(url, lan);
  const navTimeout = Number(args.timeout ?? 30000);
  const waitMs = Number(args.wait ?? 800);

  // A reopen saves twice: before the tab of the previous open is closed (`tab-close`) and after the navigation (`open`).
  armWatchdog(navTimeout + waitMs + 15000 + stateBudgetMs(id, { restore: true, saves: 2 }), "open");
  console.error(
    `[cloak] open id="${id}" lan=${lan} egress=${proxy?.label ?? "direct"} -> ${navUrl}`
  );

  const { ws, cdp } = await connect({ id, proxy, timezone: resolveTimezone(args) });
  // Best-effort: close a stale target from a prior open of this id, so repeated
  // `open --id X` doesn't leak remote tabs until backend cleanup.
  const prev = await readState(id);
  if (prev?.targetId) {
    await cdp.saveState("tab-close");
    try {
      await cdp.send("Target.closeTarget", { targetId: prev.targetId });
    } catch {
      /* already gone */
    }
  }
  const ctx = await createSession(cdp, { userAgent, viewport, mobile });
  await navigate(ctx, navUrl, { timeout: navTimeout, settle: waitMs });
  const finalUrl = await evalValue(cdp, ctx.sessionId, "location.href");
  const title = await evalValue(cdp, ctx.sessionId, "document.title");
  const status = ctx.statusRef.status;

  await writeState(id, {
    targetId: ctx.targetId,
    id,
    lan,
    egress: proxy?.label ?? null, // the label only: this file never holds proxy credentials
    viewport,
    mobile,
    userAgent: userAgent || null,
    lastUrl: finalUrl,
    createdAt: new Date().toISOString(),
  });
  // T97 · --ttl <seconds>（别名 --keep-alive <seconds>）：显式声明"这个指纹的浏览器请至少
  // 保留到 now+TTL"。写进**持久** keep 表（不是 /tmp lease —— TTL 要防的正是 lease 丢失后
  // 被 reaper 收走）。过期点在此一次算定，不随 reaper tick 顺延。
  const ttlSec = Number(args.ttl ?? args["keep-alive"] ?? 0);
  let keepUntil = null;
  if (Number.isFinite(ttlSec) && ttlSec > 0) {
    keepUntil = await writeKeepUntil(leaseSeed(id), Date.now() + ttlSec * 1000); // keyed like the reaper sees it (gateway ns prefix)
    // W9 review #1 [2]：拿着网关 token（租户席位）⇒ 同时登记到网关（reaper 跑平台身份时只认网关那张表）。登记不上就明说：
    // TTL 的承诺在隔离机上靠它兑现，静默吞掉等于"以为保住了其实会被收"。
    if (TOKEN) {
      try {
        const acked = await gatewayKeep(id, keepUntil);
        if (typeof acked === "number" && acked > 0) keepUntil = acked;
      } catch (e) {
        console.error(`[cloak] keep-alive: gateway did not register the TTL (${e?.message ?? e}) — the reaper may reclaim this browser after idle grace`);
      }
    }
    console.error(`[cloak] keep-alive: id="${id}" protected from reaper until ${new Date(keepUntil).toISOString()}`);
  }
  await cdp.saveState("open");
  ws.close(); // leave the target alive; subsequent `step` reconnects to it

  process.stdout.write(
    JSON.stringify({ ok: true, id, targetId: ctx.targetId, url: finalUrl, status, title, ...(keepUntil ? { keepUntil } : {}) }, null, 2) + "\n"
  );
}

async function runStepCmd(args) {
  jsonOut = true;
  const id = args.id ? sanitizeSeed(args.id) : null;
  if (!id) throw usage("step: --id <fp> is required");
  const state = await readState(id);
  if (!state) {
    throw new CloakError("session_gone", `step: no open session for id "${id}". Run: cli.mjs open --id ${id} <url>`);
  }
  let step;
  try {
    const raw = args["step-file"] ? await readFile(args["step-file"], "utf8") : args._[1];
    step = JSON.parse(raw);
  } catch (e) {
    throw usage(`step: could not parse step JSON: ${e.message}`);
  }
  if (!isObject(step)) throw usage('step: the step must be one JSON object, for example {"goto":"https://example.com/"}');

  // Hard backstop for a wedged ws/backend, sized to this step's declared budget (≥120s)
  // so a long user-set wait/ms isn't cut off; inner click/wait fail gracefully first. The browser may be a generation this id's
  // saved state has not seen yet (the attach restores it), and the step ends with a save.
  armWatchdog(Math.max(120000, stepBudgetMs(step) + 20000 + stateBudgetMs(id, { restore: true, saves: 1 })), "step");
  const sessionState = state;
  // The session keeps the egress of its open. The session file holds no credentials and the
  // browser keeps them after the first success, so the step needs only the label to check.
  const sessionEgress = sessionState.egress ?? null;
  if ("proxy" in args) {
    throw new CloakError("egress_mismatch", `step: session "${id}" keeps the egress of its open (${sessionEgress ?? "direct"}). Run close and open to change it.`);
  }
  const proxy = sessionEgress ? parseProxy(sessionEgress) : null;
  console.error(
    `[cloak] step id="${id}" lan=${!!sessionState.lan} egress=${sessionEgress ?? "direct"} target=${sessionState.targetId}`
  );

  const { ws, cdp } = await connect({ id, proxy, resume: true });
  try {
    if (!(await targetExists(cdp, sessionState.targetId))) {
      throw new CloakError("session_gone", `step: session target gone (browser recycled?). Re-open: cli.mjs open --id ${id} <url>`);
    }
    const ctx = await attachSession(cdp, sessionState.targetId, {
      userAgent: sessionState.userAgent,
      viewport: sessionState.viewport,
      mobile: sessionState.mobile,
    });
    const r = await runStep(ctx, step, 0, { lan: sessionState.lan });
    const url =
      r.url ||
      (await evalValue(cdp, ctx.sessionId, "location.href").catch(() => sessionState.lastUrl));
    await writeState(id, { ...sessionState, lastUrl: url });
    await cdp.saveState("step");
    ws.close(); // detach; target stays alive for the next step
    // A failed step is a failure of the call too: the stderr code line goes out with it (the step
    // result on stdout already carries ok / code / error).
    if (!r.ok) process.stderr.write(codeLine(r.code ?? "step_failed", r.error ?? "step failed"));
    // Exit from the write callback — process.exit() truncates piped stdout if called
    // before the buffer drains.
    process.stdout.write(JSON.stringify(r, null, 2) + "\n", () => process.exit(r.ok ? 0 : 1));
  } catch (e) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    throw e; // main() reports it with its code
  }
}

// What `close` does besides its final save: the gateway keep, the backend lookup, connect and Browser.close.
const CLOSE_BASE_MS = 20000;

async function runClose(args) {
  jsonOut = true;
  const id = args.id ? sanitizeSeed(args.id) : null;
  if (!id) throw usage("close: --id <fp> is required");
  armWatchdog(CLOSE_BASE_MS + stateBudgetMs(id, { saves: 1, teardown: true }), "close");
  // T97 · 显式 close = 完整拆除：--ttl 声明的保留意愿一并撤销（keep 表条目删除）。
  await clearKeep(leaseSeed(id)).catch(() => {});
  if (TOKEN) await gatewayKeep(id, 0).catch(() => {}); // W9 ④：网关那份保留声明一并撤（best-effort：浏览器本身正被关掉）
  const state = await readState(id);
  // Cleanup must NOT depend on the volatile /tmp lease file: if local state is gone (daemon
  // restart, tmp reap, another process opened this id), the remote Chrome may still be alive
  // and leaking. Consult the backend directly — close it if it is running there OR we still
  // have local state; only truly no-op when neither exists.
  let backend = null;
  let lookupErr = null;
  try {
    backend = (await listBackend()).processes?.[id];
  } catch (e) {
    lookupErr = e; // backend status page unavailable — with local state, fall back to local-state behavior
  }
  // Without local state, only a successful lookup can say "not running": a failed one is reported with its own code.
  if (!state && lookupErr) throw lookupErr;
  if (!state && !backend) {
    await clearState(id); // belt-and-suspenders; usually already absent
    process.stdout.write(
      JSON.stringify({ ok: true, id, note: "no local session and not running on backend" }) + "\n"
    );
    return;
  }
  // Reconnect to the running process (the handshake carries only the fingerprint, so it
  // reuses the existing Chrome rather than spawning a new one). Teardown-only: a process
  // must be closable from here whatever its egress.
  const { ws, cdp } = await connect({ id, teardownOnly: true });
  const saved = await teardown(ws, cdp);
  await clearState(id);
  if (!saved) throw new CloakError("state_save_failed", "Browser closed, but its latest login state could not be saved.");
  process.stdout.write(
    JSON.stringify({ ok: true, id, closed: state?.targetId ?? null, hadLocalState: !!state, wasOnBackend: !!backend }) + "\n"
  );
}

// --- reap: free orphaned backend Chromes (connections=0) -----------------------------

// Scan the backend status page and Browser.close every idle orphan Chrome. An orphan is a
// fingerprint process with no live CDP connection, EXCLUDING the backend's own __default__
// instance and any fingerprint THIS host has a live interactive session for
// (/tmp/cloak-sessions/<id>.json) — those are between-step idle, not abandoned. `--dry-run`
// lists what would be reaped without touching it. Used both by hand and by the pm2 reaper.
async function runReap(args) {
  jsonOut = true;
  const dryRun = !!args["dry-run"];
  let watchdog = armWatchdog(120000, "reap");
  const status = await listBackend();
  const procs = status.processes || {};
  const orphans = [];
  for (const [seed, p] of Object.entries(procs)) {
    if (seed === "__default__") continue;
    if ((p.connections || 0) > 0) continue;
    if (await readState(seed)) continue; // local active interactive session — protect it
    orphans.push([seed, p]);
  }
  console.error(
    `[cloak] reap: backend active=${status.active}, ${orphans.length} idle orphan(s)` +
      `${dryRun ? " (dry-run, not reaping)" : ""}`
  );
  const reaped = [];
  const failed = [];
  if (!dryRun) {
    // Each orphan ends with one state request, the final save of its login state: the watchdog grows by one save budget per such orphan.
    clearTimeout(watchdog);
    watchdog = armWatchdog(120000 + orphans.reduce((sum, [seed]) => sum + stateBudgetMs(seed, { saves: 1, teardown: true }), 0), "reap");
    for (const [seed] of orphans) {
      try {
        await reapFingerprint(seed);
        reaped.push(seed);
      } catch (e) {
        failed.push({ seed, code: codeOf(e), error: e?.message ?? String(e) });
        console.error(`[cloak] reap FAIL ${seed}: ${e?.message ?? e}`);
      }
    }
  }
  // A reap that could not close every orphan is a failed call (exit 1, stderr code line), not a success
  // with a non-empty `failed` list nobody reads.
  const ok = failed.length === 0;
  if (!ok) process.stderr.write(codeLine(failed[0].code, `reap could not close ${failed.length} of ${orphans.length} orphan(s): ${failed.map((f) => f.seed).join(", ")}`));
  process.stdout.write(
    JSON.stringify(
      { ok, ...(ok ? {} : { code: failed[0].code, error: failed[0].error }), active: status.active, orphans: orphans.map(([s]) => s), reaped, failed, dryRun },
      null,
      2
    ) + "\n",
    () => process.exit(ok ? 0 : 1)
  );
}

// --- dispatch ------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (args.help || args._.length === 0) {
    printUsage();
    if (args.help) process.exit(0);
    throw usage("missing <url> or subcommand");
  }
  const sub = args._[0];
  if (sub === "flow") return runFlow(args);
  if (sub === "open") return runOpen(args);
  if (sub === "step") return runStepCmd(args);
  if (sub === "close") return runClose(args);
  if (sub === "reap") return runReap(args);
  return runFetch(args);
}

main().catch((err) => reportFailure(err));
