#!/usr/bin/env node
// Browser identity smoke: which launch parameters (timezone / locale / platform) a launch sends, and that
// connect() puts exactly them on /json/version. A fake backend on 127.0.0.1 only; no real browser.
import http from "node:http";
import { WebSocketServer } from "../../client/server/node_modules/ws/wrapper.mjs";

const seen = []; // /json/version query of every handshake
const running = new Set(["busy-id"]);
const backend = http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/") {
    const processes = { __default__: { connections: 0, proxy: null } };
    for (const s of running) processes[s] = { connections: 0, proxy: null };
    return res.end(JSON.stringify({ status: "ok", processes }));
  }
  if (u.pathname === "/json/version") {
    seen.push(Object.fromEntries(u.searchParams));
    running.add(u.searchParams.get("fingerprint"));
    return res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://elsewhere:1/devtools/browser/x` }));
  }
  res.writeHead(404);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
backend.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", () => {})));
await new Promise((r) => backend.listen(0, "127.0.0.1", r));
process.env.CLOAK_HOST = "127.0.0.1";
process.env.CLOAK_PORT = String(backend.address().port);
for (const k of ["CLOAK_TOKEN", "CLOAK_TIMEZONE", "CLOAK_LOCALE", "CLOAK_PLATFORM"]) delete process.env[k];

const { identityParams, storageQuotaMb, parseTimezone, validTimezone, validLocale, connect, parseProxy, CloakError } = await import("./cdp.mjs");

const results = [];
const check = (name, ok, detail = "") => {
  results.push([name, !!ok]);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const withEnv = (env, fn) => {
  const keys = ["TZ", "CLOAK_TIMEZONE", "CLOAK_LOCALE", "CLOAK_PLATFORM"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
};
const J = JSON.stringify;
const proxy = parseProxy("http://127.0.0.1:3128");

const table = [
  ["machine zone (not UTC) on a direct launch", { TZ: "Asia/Tokyo" }, {}, { timezone: "Asia/Tokyo" }],
  ["machine zone UTC ⇒ none", { TZ: "UTC" }, {}, {}],
  ["machine zone Etc/UTC ⇒ none", { TZ: "Etc/UTC" }, {}, {}],
  ["CLOAK_TIMEZONE wins over the machine zone", { TZ: "Asia/Tokyo", CLOAK_TIMEZONE: "Europe/Berlin" }, {}, { timezone: "Europe/Berlin" }],
  ["CLOAK_TIMEZONE=off ⇒ none", { TZ: "Asia/Tokyo", CLOAK_TIMEZONE: "off" }, {}, {}],
  ["bad CLOAK_TIMEZONE ⇒ ignored, machine zone used", { TZ: "Asia/Tokyo", CLOAK_TIMEZONE: "Mars/Base" }, {}, { timezone: "Asia/Tokyo" }],
  ["proxied launch ⇒ no timezone (the exit is the proxy's)", { TZ: "Asia/Tokyo", CLOAK_TIMEZONE: "Europe/Berlin" }, { proxy }, {}],
  ["proxied launch + --timezone ⇒ that zone", { TZ: "Asia/Tokyo" }, { proxy, timezone: "America/New_York" }, { timezone: "America/New_York" }],
  ["locale and platform from env", { TZ: "UTC", CLOAK_LOCALE: "ja-JP", CLOAK_PLATFORM: "macos" }, {}, { locale: "ja-JP", platform: "macos" }],
  ["bad locale / unknown platform ⇒ not sent", { TZ: "UTC", CLOAK_LOCALE: "en_US", CLOAK_PLATFORM: "linux" }, {}, {}],
  ["no env at all ⇒ no locale, no platform", { TZ: "UTC" }, {}, {}],
  ["a launch with a seed ⇒ storage-quota for that seed", { TZ: "UTC" }, { seed: "fresh-id" }, { "storage-quota": "142549" }],
  ["a proxied launch keeps storage-quota (it is not about the exit)", { TZ: "Asia/Tokyo" }, { proxy, seed: "lv-abc" }, { "storage-quota": "145529" }],
];
for (const [name, env, args, want] of table) {
  const got = withEnv(env, () => identityParams(args));
  check(`ID · ${name}`, J(got) === J(want), J(got));
}
check("ID · validators", validTimezone("America/Argentina/Buenos_Aires") && !validTimezone("../etc/passwd") && !validTimezone("Asia/Tokyo?x=1") && validLocale("zh-Hans-CN") && validLocale("es-419") && !validLocale("en_US") && !validLocale("x"), "");
// storage-quota: the same three vectors pin the copies in cloak-upstream.ts (liveview-path-smoke P2-id) and cloak-gateway.ts (cloak-gateway-smoke G13)
{
  const all = Array.from({ length: 2000 }, (_, i) => storageQuotaMb(`seed-${i}`));
  check("ID · storageQuotaMb: fixed per seed, 60 % of a 256 GB – 1 TB volume, never below the JS heap limit",
    storageQuotaMb("fresh-id") === 142549 && storageQuotaMb("gk-p-1__px") === 570837 && storageQuotaMb("lv-abc") === 145529 && storageQuotaMb("lv-abc") === storageQuotaMb("lv-abc") &&
      all.every((v) => Number.isInteger(v) && v >= 137900 && v <= 571392) && new Set(all).size > 1000,
    J([storageQuotaMb("fresh-id"), storageQuotaMb("gk-p-1__px"), storageQuotaMb("lv-abc"), Math.min(...all), Math.max(...all)]));
}
let bad = null;
try {
  parseTimezone("Mars/Base");
} catch (e) {
  bad = e;
}
check("ID · --timezone with a bad zone ⇒ invalid_args", bad instanceof CloakError && bad.code === "invalid_args", bad?.message);

// connect(): the handshake carries exactly fingerprint + the identity; --timezone on a running id is refused like --proxy
await withEnv({ TZ: "Asia/Tokyo", CLOAK_LOCALE: "ja-JP" }, async () => {
  const { ws } = await connect({ id: "fresh-id", persist: false });
  ws.close();
});
check("ID-c · connect sends fingerprint + timezone + locale + storage-quota, nothing else", J(seen.at(-1)) === J({ fingerprint: "fresh-id", timezone: "Asia/Tokyo", locale: "ja-JP", "storage-quota": "142549" }), J(seen.at(-1)));
const before = seen.length;
let refused = null;
try {
  await connect({ id: "busy-id", timezone: "Europe/Berlin", persist: false });
} catch (e) {
  refused = e;
}
check("ID-c · --timezone on an id that already runs ⇒ already_running, no handshake", refused?.code === "already_running" && seen.length === before, refused?.message);

backend.close();
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${failed.length === 0 ? "✅" : "❌"} identity-smoke: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
