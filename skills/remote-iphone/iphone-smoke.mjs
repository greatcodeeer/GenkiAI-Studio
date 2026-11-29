#!/usr/bin/env node
// iphone.py against stand-ins, no phone needed:  node skills/remote-iphone/iphone-smoke.mjs
//
// A fake go-ios (shell script), a fake usbmuxd (unix socket that speaks the plist protocol), a fake WDA (HTTP) and a
// fake WDA live picture server (MJPEG over TCP) per phone. The real iphone.py runs as a child process, as it does on
// a Remote Instance host.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createConnection, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "iphone.py");
const root = mkdtempSync(join(tmpdir(), "iphone-smoke-"));
const home = join(root, "home");
const fake = join(root, "fake");
const work = join(root, "work"); // the job's working directory
const A = "FAKEUDID000000000000000000000000000000A1";
const B = "FAKEUDID000000000000000000000000000000B2";
const BUNDLE = "test.wda.WebDriverAgentRunner.xctrunner";
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("fake-screen")]);
const APP = join(home, "wda", "WebDriverAgentRunner-Runner.app");
const LIB = join(APP, "PlugIns", "WebDriverAgentRunner.xctest", "Frameworks", "WebDriverAgentLib.framework", "WebDriverAgentLib");
// a JPEG that holds only its markers: SOI, APP0 (JFIF), SOF0 with the size, EOI
const jpeg = (w, h) => Buffer.concat([Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"),
  Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]),
  Buffer.from("fake-scan"), Buffer.from("ffd9", "hex")]);
const TALL = jpeg(188, 334), WIDE = jpeg(334, 188);

let pass = 0;
const failed = [];
function check(name, ok, detail = "") {
  if (ok) pass++;
  else failed.push(name.split(":")[0]);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
}

// ─── fake WDA: one HTTP server per phone (stands for that phone's port 8100) ───
function makeWda(udid) {
  // checkSessions: a call on a session that a newer one replaced fails like WDA's (invalid session id)
  const w = { udid, calls: [], locked: false, failNext: null, holdNext: null, held: null, truncateStatus: 0, deepFails: false, orientation: "PORTRAIT", front: "com.apple.Preferences",
    sessions: 0, checkSessions: false, elements: { OK: [{ label: "OK", rect: { x: 100, y: 300, width: 50, height: 20 } }] } };
  w.up = () => existsSync(join(fake, `wda-up-${udid}`)); // the fake `ios runwda` holds this file while it runs
  w.release = () => { w.held?.socket?.destroy(); w.held = null; }; // end the request that holdNext kept without an answer
  w.server = httpServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const sid = /\/session\/([^/]+)/.exec(req.url)?.[1];
      const path = req.url.replace(/\/session\/[^/]+/, "/session/S");
      w.calls.push({ method: req.method, path, body });
      const send = (code, value, extra = {}) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ value, ...extra })); };
      if (!w.up()) return send(503, { error: "down", message: "WDA is not running" });
      if (path === "/status" && w.truncateStatus > 0) { w.truncateStatus--; res.writeHead(200, { "content-type": "application/json", "content-length": "500" }); res.write('{"value":'); return res.socket.destroy(); }
      if (w.holdNext && path.endsWith(w.holdNext)) { w.holdNext = null; w.held = res; return; }
      if (w.failNext && path.endsWith(w.failNext)) { w.failNext = null; return send(400, { error: "invalid argument", message: "the fake refused this call: " + JSON.stringify(body) }); }
      if (w.checkSessions && sid && sid !== `sid${w.sessions}`) return send(404, { error: "invalid session id", message: `session ${sid} does not exist` });
      if (path === "/status") return send(200, { ready: true });
      if (path === "/session" && req.method === "POST") { w.sessions++; return send(200, { sessionId: `sid${w.sessions}` }, { sessionId: `sid${w.sessions}` }); }
      if (path === "/wda/screen") return send(200, { screenSize: w.orientation === "PORTRAIT" ? { width: 375, height: 667 } : { width: 667, height: 375 }, scale: 2 });
      if (path === "/session/S/orientation") return send(200, w.orientation);
      if (path === "/wda/locked") return send(200, w.locked);
      if (path === "/session/S/wda/unlock") { w.locked = false; return send(200, null); }
      if (path === "/session/S/wda/lock") { w.locked = true; return send(200, null); }
      if (path === "/screenshot") return send(200, PNG.toString("base64"));
      if (path === "/wda/activeAppInfo") return w.deepFails ? send(500, { error: "unknown error", message: "XCTest lost the device" }) : send(200, { bundleId: w.front, name: "" });
      if (path === "/session/S/wda/activeAppInfo") return send(200, { bundleId: w.front, name: "" });
      if (path === "/session/S/wda/batteryInfo") return send(200, { level: 0.5, state: 2 });
      if (path === "/session/S/elements") {
        const exact = /^label == '((?:[^'\\]|\\.)*)' OR/.exec(body.value)?.[1]?.replace(/\\(.)/g, "$1");
        const part = /^label CONTAINS '((?:[^'\\]|\\.)*)' OR/.exec(body.value)?.[1]?.replace(/\\(.)/g, "$1");
        const all = Object.values(w.elements).flat();
        const hit = exact !== undefined ? all.filter((e) => e.label === exact) : all.filter((e) => e.label.includes(part));
        return send(200, hit.map((e) => ({ ELEMENT: `e${all.indexOf(e)}` })));
      }
      const el = /^\/session\/S\/element\/e(\d+)\/(rect|attribute\/label)$/.exec(path);
      if (el) { const e = Object.values(w.elements).flat()[Number(el[1])]; return send(200, el[2] === "rect" ? e.rect : e.label); }
      if (path === "/session/S/source?format=description") return send(200, "Window (Main)\n  Button 'OK'");
      return send(200, null);
    });
  });
  return w;
}
const wdaA = makeWda(A);
const wdaB = makeWda(B);
const last = (w, suffix, method) => [...w.calls].reverse().find((c) => c.path.endsWith(suffix) && (!method || c.method === method));
const touches = (w) => w.calls.filter((c) => c.path.endsWith("/actions")).length;

// ─── fake live picture server: one per phone (stands for that phone's port 9100), only while its WDA runs ───
function makeMjpeg(w) {
  const m = { conns: 0, sent: 0, wide: false, closeAfter: 0, refuse: false };
  m.server = netServer((sock) => {
    m.conns++;
    let timer = null, n = 0;
    sock.on("error", () => {});
    sock.on("close", () => clearInterval(timer));
    if (m.refuse || !w.up()) return sock.destroy();
    sock.once("data", () => { // like WDA: it starts to send once the client said something
      sock.write("HTTP/1.0 200 OK\r\nServer: WDA MJPEG Server\r\nConnection: close\r\nContent-Type: multipart/x-mixed-replace; boundary=--BoundaryString\r\n\r\n");
      timer = setInterval(() => {
        if (sock.destroyed || !w.up()) { clearInterval(timer); return sock.destroy(); }
        const img = m.wide ? WIDE : TALL;
        sock.write(Buffer.concat([Buffer.from(`--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: ${img.length}\r\n\r\n`), img, Buffer.from("\r\n\r\n")]));
        m.sent++;
        if (m.closeAfter && ++n >= m.closeAfter) { m.closeAfter = 0; clearInterval(timer); sock.destroy(); }
      }, 50);
    });
  });
  return m;
}
const mjA = makeMjpeg(wdaA);
const mjB = makeMjpeg(wdaB);

// ─── fake usbmuxd ────────────────────────────────────────────────────────
const plist = (inner) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${inner}</dict></plist>`;
const frame = (xml) => { const b = Buffer.from(xml); const h = Buffer.alloc(16); h.writeUInt32LE(16 + b.length, 0); h.writeUInt32LE(1, 4); h.writeUInt32LE(8, 8); h.writeUInt32LE(1, 12); return Buffer.concat([h, b]); };
// devices: [{udid, type: "USB" | "Network"}]; ports: udid → {8100: tcp port, 9100: tcp port}; untrusted: udids without a pair record
const mux = { devices: [{ udid: A, type: "USB" }], connects: [], ports: {}, untrusted: new Set() };
const muxServer = netServer((sock) => {
  let buf = Buffer.alloc(0);
  let piped = false;
  sock.on("error", () => {});
  sock.on("data", (d) => {
    if (piped) return;
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 16 && buf.length >= buf.readUInt32LE(0)) {
      const len = buf.readUInt32LE(0);
      const xml = buf.subarray(16, len).toString();
      buf = buf.subarray(len);
      if (xml.includes("<string>ListDevices</string>")) {
        const list = mux.devices.map((dev, i) => `<dict><key>DeviceID</key><integer>${i + 7}</integer><key>Properties</key><dict><key>SerialNumber</key><string>${dev.udid}</string><key>ConnectionType</key><string>${dev.type}</string></dict></dict>`).join("");
        sock.write(frame(plist(`<key>DeviceList</key><array>${list}</array>`)));
      } else if (xml.includes("<string>ReadPairRecord</string>")) {
        const id = /<key>PairRecordID<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1];
        sock.write(frame(plist(mux.devices.some((d) => d.udid === id) && !mux.untrusted.has(id) ? "<key>PairRecordData</key><data>cGFpcg==</data>" : "<key>MessageType</key><string>Result</string><key>Number</key><integer>2</integer>")));
      } else if (xml.includes("<string>Connect</string>")) {
        const id = Number(/<key>DeviceID<\/key>\s*<integer>(\d+)<\/integer>/.exec(xml)?.[1]);
        const swapped = Number(/<key>PortNumber<\/key>\s*<integer>(\d+)<\/integer>/.exec(xml)?.[1]);
        const port = ((swapped & 0xff) << 8) | (swapped >> 8); // the client sends the port in network byte order
        const dev = mux.devices[id - 7];
        mux.connects.push({ udid: dev?.udid, type: dev?.type, port });
        const target = dev && mux.ports[dev.udid]?.[port];
        if (!target) { sock.write(frame(plist(`<key>MessageType</key><string>Result</string><key>Number</key><integer>3</integer>`))); return; }
        sock.write(frame(plist(`<key>MessageType</key><string>Result</string><key>Number</key><integer>0</integer>`)));
        piped = true;
        const up = createConnection(target, "127.0.0.1");
        up.on("error", () => sock.destroy());
        sock.pipe(up).pipe(sock);
      }
    }
  });
});

// ─── fake go-ios ─────────────────────────────────────────────────────────
function writeApp(signature = "sig-1", lib = "…USE_IP…nw_parameters_set_local_endpoint…") {
  mkdirSync(join(APP, "_CodeSignature"), { recursive: true });
  mkdirSync(dirname(LIB), { recursive: true });
  writeFileSync(join(APP, "Info.plist"), plist(`<key>CFBundleIdentifier</key><string>${BUNDLE}</string>`));
  writeFileSync(join(APP, "embedded.mobileprovision"), "profile");
  writeFileSync(join(APP, "_CodeSignature", "CodeResources"), signature);
  writeFileSync(LIB, lib);
}
function writeFakeIos() {
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(fake, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeApp();
  // `--udid=<u>` is the last argument of every call the script makes to a phone. Files under fake/ switch a phone:
  // ios17-<u> (iOS 17.5: runwda needs the tunnel), passcode-<u>, devmode-off-<u>; tunnel-list is what `tunnel ls` prints
// (a new agent takes tunnel-list-next when there is one); tunnel-mute: the agent runs but does not answer `tunnel ls`.
  writeFileSync(join(home, "bin", "ios"), `#!/bin/sh
echo "ios $*" >> "${fake}/calls.log"
for a in "$@"; do case "$a" in --udid=*) U="\${a#--udid=}" ;; esac; done
case "$1" in
  image) [ -f "${fake}/image-fails" ] && { echo '{"level":"error","msg":"mount failed","err":"developer mode is off"}' >&2; exit 1; }; exit 0 ;;
  apps) if [ "$2" = "--list" ]; then [ -f "${fake}/installed-$U" ] && echo "${BUNDLE} WDA"; else echo '[{"CFBundleIdentifier":"com.example.b","CFBundleDisplayName":"Beta"},{"CFBundleIdentifier":"com.example.a","CFBundleDisplayName":"Alpha"}]'; fi ;;
  install) : > "${fake}/installed-$U" ;;
  info) [ -f "${fake}/info-fails" ] && { echo '{"level":"error","msg":"lockdown refused"}' >&2; exit 1; }
    V=16.7.16; [ -f "${fake}/ios17-$U" ] && V=17.5; P=false; [ -f "${fake}/passcode-$U" ] && P=true
    echo '{"level":"WARN","msg":"go-ios agent is not running."}'; echo "{\\"DeviceName\\":\\"Fake Phone\\",\\"ProductType\\":\\"iPhone10,1\\",\\"ProductVersion\\":\\"$V\\",\\"PasswordProtected\\":$P}" ;;
  devmode) if [ -f "${fake}/devmode-off-$U" ]; then echo '{"DeveloperModeEnabled":false}'; else echo '{"DeveloperModeEnabled":true}'; fi ;;
  reboot) : > "${fake}/rebooted-$U" ;;
  tunnel) case "$2" in
    start) [ -f "${fake}/tunnel-dies" ] && { echo '{"level":"error","msg":"tunnel failed","err":"no remote pairing"}' >&2; exit 1; }
      [ -f "${fake}/tunnel-list-next" ] && /bin/mv "${fake}/tunnel-list-next" "${fake}/tunnel-list"; /bin/rm -f "${fake}/tunnel-mute"
      trap '/bin/rm -f "${fake}/tunnel-up"; exit 0' TERM INT; : > "${fake}/tunnel-up"; while :; do /bin/sleep 0.1; done ;;
    ls) if [ -f "${fake}/tunnel-up" ] && [ ! -f "${fake}/tunnel-mute" ]; then cat "${fake}/tunnel-list"; else echo '{"level":"ERROR","msg":"failed to get tunnel infos"}'; fi ;;
  esac ;;
  syslog) : >> "${fake}/syslog-$U"; exec /usr/bin/tail -n 0 -f "${fake}/syslog-$U" ;;
  runwda) [ -f "${fake}/runwda-dies" ] && exit 1; [ -f "${fake}/ios17-$U" ] && [ ! -f "${fake}/tunnel-up" ] && { echo '{"level":"error","msg":"no tunnel"}' >&2; exit 1; }
    trap '/bin/rm -f "${fake}/wda-up-$U"; exit 0' TERM INT; : > "${fake}/wda-up-$U"; while :; do /bin/sleep 0.1; done ;;
esac
exit 0
`);
  chmodSync(join(home, "bin", "ios"), 0o755);
}

const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8") : "");
const clearCalls = () => rmSync(join(fake, "calls.log"), { force: true });
// every phone has its own directory under run/: state.json, pid files, logs
const dirOf = (u = A) => join(home, "run", u);
const state = (u = A) => (existsSync(join(dirOf(u), "state.json")) ? JSON.parse(readFileSync(join(dirOf(u), "state.json"), "utf8")) : {});
const watchLog = (u = A) => (existsSync(join(dirOf(u), "watch.log")) ? readFileSync(join(dirOf(u), "watch.log"), "utf8") : "");
const configFile = join(home, "config.json");
const config = () => (existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : null);
const pidOf = (name, u = A) => (existsSync(join(dirOf(u), `${name}.pid`)) ? Number(readFileSync(join(dirOf(u), `${name}.pid`), "utf8")) : 0);
const tunnelPid = () => (existsSync(join(home, "run", "tunnel.pid")) ? Number(readFileSync(join(home, "run", "tunnel.pid"), "utf8")) : 0);
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
// Never signal pid 0: kill(-0) is this process's own group, the smoke and the shell that started it.
// LC_ALL=C: under a UTF-8 locale macOS pgrep stops at the first process whose arguments are not UTF-8 (exit 3, nothing found)
const running = (text) => spawnSync("pgrep", ["-f", text], { env: { ...process.env, LC_ALL: "C" } }).status === 0; // a process of this smoke's home with text in its command line
const killGroup = (pid) => { if (pid > 1) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } } };
const COPY = join(home, "run", "iphone.py");
const STUDIO = "https://s.example";
const P = (id, base = STUDIO) => ({ GENKIAI_PROJECT_ID: id, GENKIAI_ASSIST_BASE: base }); // a Remote Instance job of project id

let env;
const strays = []; // processes this smoke started outside the pid files: killed at the end
// Not spawnSync: the fakes live in this process and must answer while iphone.py runs.
function runPy(script, args, extraEnv = {}) {
  return new Promise((res) => {
    const p = spawn("python3", [script, ...args], { env: { ...env, ...extraEnv }, cwd: work, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), 120000);
    p.on("close", (code) => { clearTimeout(timer); res({ code, out, err }); });
  });
}
const ip = (...args) => runPy(SCRIPT, args);
const ipc = (...args) => runPy(COPY, args);
const steps = async (list, extraEnv = {}) => { writeFileSync(join(work, "steps.json"), JSON.stringify({ steps: list })); return runPy(COPY, ["run", "steps.json"], extraEnv); };
// `check --json`: the last line of stdout is the one JSON object
const checkJson = async (args = [], extraEnv = {}, script = COPY) => {
  const r = await runPy(script, ["check", "--json", ...args], extraEnv);
  let j = null;
  try { j = JSON.parse(r.out.trim().split("\n").at(-1)); } catch { /* reported by the cell */ }
  return { ...r, j, codes: (j?.missing ?? []).map((m) => m.code).join(",") };
};
// `live`: stdout is parsed into records [type][u32 BE length][payload]; stdin takes JSON lines
// group: a process group of its own, as genkiai-assist starts it (it stops the whole group)
function startLive(args = [], extraEnv = {}, script = COPY, group = false) {
  const p = spawn("python3", [script, "live", ...args], { env: { ...env, ...extraEnv }, cwd: work, stdio: ["pipe", "pipe", "pipe"], detached: group });
  const L = { p, records: [], err: "", code: undefined, bad: 0, buf: Buffer.alloc(0) };
  p.stdout.on("data", (d) => {
    L.buf = Buffer.concat([L.buf, d]);
    while (L.buf.length >= 5 && L.buf.length >= 5 + L.buf.readUInt32BE(1)) {
      const type = String.fromCharCode(L.buf[0]), payload = L.buf.subarray(5, 5 + L.buf.readUInt32BE(1));
      if (type !== "S" && type !== "J") L.bad++;
      let json = null;
      if (type === "S") { try { json = JSON.parse(payload.toString()); } catch { L.bad++; } }
      L.records.push({ type, payload, json });
      L.buf = L.buf.subarray(5 + payload.length);
    }
  });
  p.stderr.on("data", (d) => (L.err += d));
  p.stdin.on("error", () => {});
  L.done = new Promise((res) => p.on("close", (code, sig) => { L.code = code ?? sig; res(L.code); }));
  L.send = (x) => p.stdin.write((typeof x === "string" ? x : JSON.stringify(x)) + "\n");
  L.frames = () => L.records.filter((x) => x.type === "J");
  L.statuses = () => L.records.filter((x) => x.type === "S").map((x) => x.json);
  L.end = async () => { p.stdin.end(); await Promise.race([L.done, sleep(5000)]); if (L.code === undefined) p.kill("SIGKILL"); await L.done; };
  return L;
}

async function main() {
  writeFakeIos();
  const sockPath = join(root, "usbmuxd.sock");
  await new Promise((r) => wdaA.server.listen(0, "127.0.0.1", r));
  await new Promise((r) => wdaB.server.listen(0, "127.0.0.1", r));
  await new Promise((r) => mjA.server.listen(0, "127.0.0.1", r));
  await new Promise((r) => mjB.server.listen(0, "127.0.0.1", r));
  await new Promise((r) => muxServer.listen(sockPath, r));
  mux.ports = { [A]: { 8100: wdaA.server.address().port, 9100: mjA.server.address().port }, [B]: { 8100: wdaB.server.address().port, 9100: mjB.server.address().port } };
  env = { ...process.env, GENKIAI_IPHONE_HOME: home, USBMUXD_SOCKET_ADDRESS: sockPath, GENKIAI_IPHONE_WATCH_EVERY: "0.5", GENKIAI_IPHONE_REBOOT_WAIT: "0.2", GENKIAI_IPHONE_LIVE_GIVE_UP: "2", GENKIAI_IPHONE_TUNNEL_WAIT: "3" };
  delete env.GENKIAI_PROJECT_ID; // the smoke may itself run inside a Remote Instance job: each cell sets its caller
  delete env.GENKIAI_ASSIST_BASE;

  // ── before `up`
  let r = await ip("status");
  let st = r.code === 0 ? JSON.parse(r.out) : {};
  check("S1 status before up: exit 0, the USB phone is listed, WDA down, the watcher stopped, no errors", r.code === 0 && st.attached?.[0] === A && st.udid === A && st.wda === "down" && st.watcher === "stopped" && st.device?.DeviceName === "Fake Phone" && st.developerMode?.DeveloperModeEnabled === true && st.binding?.projects?.length === 0 && !("errors" in st), r.err.slice(0, 200));
  r = await ip("tap", "0.5", "0.5");
  check("S2 a verb before up: exit 1 and the message says to run up", r.code === 1 && /run `up` first/.test(r.err), r.err.slice(0, 200));

  // ── up
  wdaA.locked = true;
  r = await ip("up");
  let log = calls();
  check("S3 up: exit 0; mounts the image, installs WDA, starts runwda with the app's bundle id and USE_IP=127.0.0.1; unlocks a locked phone",
    r.code === 0 && /^up: /.test(r.out) && log.includes(`ios image auto --basedir=${join(home, "ddi")} --udid=${A}`) && log.includes(`ios install --path=${APP} --udid=${A}`)
      && log.includes(`ios runwda --bundleid=${BUNDLE} --testrunnerbundleid=${BUNDLE} --xctestconfig=WebDriverAgentRunner.xctest --env=USE_IP=127.0.0.1 --udid=${A}`) && wdaA.locked === false,
    (r.err || r.out).slice(0, 300));
  check("S4 no port forward exists: go-ios forward is never called, no forward process, every connection is USB to port 8100 of this phone",
    !log.includes("ios forward") && !log.includes("ios list") && !readdirSync(join(home, "run")).some((f) => f.startsWith("forward")) && mux.connects.length > 0 && mux.connects.every((c) => c.udid === A && c.type === "USB" && c.port === 8100), JSON.stringify(mux.connects.slice(0, 2)));
  const settings = last(wdaA, "/appium/settings", "POST")?.body?.settings ?? {};
  check("S5 the session pins SpringBoard and turns the idle waits off", settings.defaultActiveApplication === "com.apple.springboard" && settings.waitForIdleTimeout === 0 && settings.animationCoolOffTimeout === 0, JSON.stringify(settings));
  st = state();
  check("S6 state under run/<udid>/: udid, runwda's udid, portrait size, health ok, the WDA fingerprint; a copy of the script under run/; the watcher runs", st.udid === A && st.runwdaUdid === A && st.width === 375 && st.height === 667 && st.health === "ok" && /^[0-9a-f]{32}$/.test(st.wdaFingerprint) && existsSync(dirOf(A)) && existsSync(COPY) && alive(pidOf("watch")) && alive(pidOf("runwda")), JSON.stringify(st));
  const before = pidOf("runwda");
  clearCalls();
  r = await ip("up");
  check("S7 up again: exit 0, WDA is not restarted and not installed again", r.code === 0 && pidOf("runwda") === before && alive(before) && !calls().includes("ios install") && !calls().includes("ios runwda"), r.err.slice(0, 200));

  // ── touches
  wdaA.calls.length = 0;
  r = await ipc("tap", "0.5", "0.25");
  let act = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  check("S8 tap 0.5 0.25 ⇒ one touch at 187.5,166.8 pt: move, down, pause 50, up", r.code === 0 && act?.parameters?.pointerType === "touch" && act.actions.length === 4 && act.actions[0].x === 187.5 && act.actions[0].y === 166.8 && act.actions[1].type === "pointerDown" && act.actions[2].duration === 50 && act.actions[3].type === "pointerUp", JSON.stringify(act?.actions));
  r = await ipc("tap", "0", "1", "--ms", "900");
  act = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  check("S9 tap with --ms 900 holds 900 ms; the corner 0,1 is 0,667 pt", r.code === 0 && act.actions[0].x === 0 && act.actions[0].y === 667 && act.actions[2].duration === 900 && /held 900 ms/.test(r.out), r.out.trim());
  r = await ipc("swipe", "0.5", "0.8", "0.5", "0.2", "--ms", "300");
  act = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  check("S10 swipe ⇒ down at the start, one 300 ms move to the end, up", r.code === 0 && act.actions[0].y === 533.6 && act.actions[1].type === "pointerDown" && act.actions[2].type === "pointerMove" && act.actions[2].duration === 300 && act.actions[2].y === 133.4 && act.actions[3].type === "pointerUp", JSON.stringify(act?.actions));
  for (const bad of [["tap", "1.5", "0.2"], ["tap", "-0.1", "0.2"], ["tap", "abc", "0.2"], ["tap", "nan", "0.2"], ["swipe", "0.1", "0.1", "0.2", "7"]]) {
    const n = touches(wdaA);
    r = await ipc(...bad);
    check(`S11 ${bad.join(" ")} ⇒ exit 1, says 0 to 1, no touch is sent`, r.code === 1 && /from 0 to 1/.test(r.err) && touches(wdaA) === n, r.err.trim());
  }
  wdaA.orientation = "LANDSCAPE";
  r = await ipc("tap", "0.5", "0.5");
  act = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  const land = await ipc("shot", "land.png");
  wdaA.orientation = "UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT";
  const land2 = await ipc("tap", "1", "1");
  const act2 = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  wdaA.orientation = "PORTRAIT";
  check("S12 a rotated phone: the same fractions map to the landscape size (333.5,187.5; corner 667,375), and shot reports 667 x 375",
    r.code === 0 && act.actions[0].x === 333.5 && act.actions[0].y === 187.5 && /667 x 375 pt/.test(land.out) && land2.code === 0 && act2.actions[0].x === 667 && act2.actions[0].y === 375 && state().width === 375, JSON.stringify([act?.actions?.[0], land.out.trim()]));

  // ── buttons, apps, screenshots
  r = await ipc("key", "home");
  const home1 = last(wdaA, "/wda/homescreen", "POST");
  r = await ipc("key", "volup");
  check("S13 key home ⇒ /wda/homescreen; key volup ⇒ pressButton volumeUp", !!home1 && r.code === 0 && last(wdaA, "/wda/pressButton", "POST")?.body?.name === "volumeUp");
  r = await ipc("launch", "com.example.app");
  const launched = last(wdaA, "/wda/apps/launch", "POST")?.body?.bundleId;
  r = await ipc("kill", "com.example.app");
  const bad1 = await ipc("launch", "com.example;rm -rf x");
  check("S14 launch / kill pass the bundle id; a bundle id with other characters is refused before WDA", launched === "com.example.app" && r.code === 0 && last(wdaA, "/wda/apps/terminate", "POST")?.body?.bundleId === "com.example.app" && bad1.code === 1 && /letters, digits, dots and hyphens/.test(bad1.err));
  wdaA.locked = true;
  r = await ipc("shot");
  check("S15 shot: unlocks first, writes the PNG bytes WDA gave into the working directory, names the 0..1 rule", r.code === 0 && wdaA.locked === false && readFileSync(join(work, "iphone.png")).equals(PNG) && /fractions 0\.\.1/.test(r.out), r.err);
  wdaA.locked = true;
  r = await ipc("shot", "s2.png", "--no-wake");
  const outside = await ipc("shot", "/tmp/outside.png");
  const dots = await ipc("shot", "../up.png");
  check("S16 shot --no-wake leaves the phone locked; a path outside the working directory is refused", r.code === 0 && wdaA.locked === true && existsSync(join(work, "s2.png")) && outside.code === 1 && dots.code === 1 && /inside the working directory/.test(outside.err + dots.err) && !existsSync(join(root, "up.png")));
  wdaA.locked = false;
  wdaA.calls.length = 0;
  r = await ipc("front");
  check("S17 front prints the front app and asks with the front-app search on", r.code === 0 && r.out.startsWith("com.apple.Preferences\t") && last(wdaA, "/appium/settings", "POST")?.body?.settings?.defaultActiveApplication === "auto", r.out.trim());
  r = await ipc("tree");
  check("S18 tree prints WDA's description text", r.code === 0 && r.out === "Window (Main)\n  Button 'OK'\n", r.err.trim());
  r = await ipc("apps");
  check("S19 apps lists bundle id and name, sorted by name", r.code === 0 && r.out === "com.example.a\tAlpha\ncom.example.b\tBeta\n", r.out + r.err);
  wdaA.failNext = "/wda/apps/launch";
  r = await ipc("launch", "com.example.app");
  check("S20 a WDA error ⇒ exit 1 with WDA's error and message", r.code === 1 && /WDA: invalid argument — the fake refused this call/.test(r.err), r.err.trim());

  // ── free text only through a steps file
  for (const gone of ["type", "find", "open"]) {
    r = await ipc(gone, "x");
    check(`S21 ${gone} is not a command-line verb (free text does not go on a command line)`, r.code === 2 && /invalid choice/.test(r.err));
  }
  const evil = `OK"; touch "${join(root, "pwned")}"; echo "`;
  wdaA.elements.evil = [{ label: evil, rect: { x: 10, y: 10, width: 20, height: 20 } }];
  wdaA.calls.length = 0;
  r = await steps([{ do: "find", label: evil, tap: true }, { do: "type", text: "héllo 你好 $(touch x) `id`" }, { do: "open", url: "https://example.com/a?b=1&c='d'" }, { do: "wait", seconds: 0.1 }, { do: "shot", file: "step.png" }]);
  check("S22 a steps file: label, text and URL reach WDA byte for byte; nothing in them runs; five numbered lines",
    r.code === 0 && r.out.trim().split("\n").length === 5 && /^1\. tapped /.test(r.out) && JSON.stringify(last(wdaA, "/wda/keys", "POST")?.body?.value) === JSON.stringify([..."héllo 你好 $(touch x) `id`"])
      && last(wdaA, "/url", "POST")?.body?.url === "https://example.com/a?b=1&c='d'" && wdaA.calls.some((c) => c.path.endsWith("/elements") && c.body.value.includes(evil.replace(/'/g, "\\'"))) && !existsSync(join(root, "pwned")) && !existsSync(join(work, "x")) && existsSync(join(work, "step.png")),
    (r.err || r.out).slice(0, 300));
  check("S23 the typed text and the URL are not echoed in the output (the output is visible to the project)", !r.out.includes("héllo") && !r.out.includes("example.com"), r.out.trim().split("\n").slice(1, 3).join(" | "));
  wdaA.failNext = "/url";
  r = await steps([{ do: "open", url: "https://secret.example/reset?token=abc123" }]);
  wdaA.failNext = "/wda/keys";
  const typed = await steps([{ do: "type", text: "hunter2-password" }]);
  check("S23b a step with private input fails ⇒ WDA's message (which repeats the input) is not copied: only the error name", r.code === 1 && /step 1 of 1 failed: WDA: invalid argument$/m.test(r.err.trim()) && !/secret\.example|abc123/.test(r.err + r.out) && typed.code === 1 && !/hunter2/.test(typed.err + typed.out), (r.err + typed.err).trim());
  r = await steps([{ do: "tap", x: 0.5, y: 0.5 }, { do: "nope" }, { do: "key", name: "home" }]);
  check("S24 a bad step stops the file: exit 1, names step 2 of 3, the step after it does not run", r.code === 1 && /^1\. tapped/.test(r.out) && /step 2 of 3 failed: unknown step — steps are/.test(r.err) && !/^3\. /m.test(r.out), r.err.trim());
  const leaks = [];
  for (const bad of [[{ do: "tap", x: "my-secret-text", y: 0.5 }], [{ do: "opn", url: "https://secret.example/x" }], ["a-secret-string-instead-of-a-step"], [{ do: "launch", bundle: "secret bundle; id" }], [{ do: "key", name: "secret-key-name" }], [{ do: "shot", file: "/secret/path.png" }], [{ do: "tap", x: 0.5, y: 0.5, ms: "secret-ms" }]]) {
    const x = await steps(bad);
    if (x.code !== 1 || /secret/.test(x.err + x.out)) leaks.push(x.err.trim());
  }
  check("S24b a malformed step is refused without repeating what it held (a field of the wrong kind may hold private text)", leaks.length === 0, leaks.join(" | ").slice(0, 300));
  writeFileSync(join(work, "bad.json"), "{not json");
  r = await ipc("run", "bad.json");
  const none = await ipc("run", "missing.json");
  check("S25 a steps file that is not JSON, or is missing ⇒ exit 1 with a plain message", r.code === 1 && /is not JSON/.test(r.err) && none.code === 1 && /cannot read missing\.json/.test(none.err));

  // ── find
  r = await steps([{ do: "find", label: "OK" }]);
  check("S26 find prints the element's centre as fractions", r.code === 0 && /'OK' is at 0\.333,0\.465/.test(r.out), r.out.trim() + r.err.trim());
  wdaA.calls.length = 0;
  r = await steps([{ do: "find", label: "OK", tap: true }]);
  act = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  const pinned = wdaA.calls.filter((c) => c.path.endsWith("/appium/settings")).at(-1)?.body?.settings?.defaultActiveApplication;
  check("S27 find with tap taps the centre (125,310 pt) with SpringBoard pinned again", r.code === 0 && act?.actions[0].x === 125 && act.actions[0].y === 310 && pinned === "com.apple.springboard", JSON.stringify(act?.actions?.[0]));
  wdaA.elements.allow = [{ label: "Don't Allow", rect: { x: 20, y: 400, width: 100, height: 40 } }, { label: "Allow Once", rect: { x: 200, y: 400, width: 100, height: 40 } }];
  let n = touches(wdaA);
  r = await steps([{ do: "find", label: "Allow", tap: true }]);
  check("S28 no exact label ⇒ exit 1, the near labels are listed, nothing is tapped (Allow never presses Don't Allow)", r.code === 1 && /no element is labelled exactly 'Allow'/.test(r.err) && r.err.includes(`"Don't Allow"`) && r.err.includes("'Allow Once'") && touches(wdaA) === n, r.err.trim());
  r = await steps([{ do: "find", label: "Don't Allow", tap: true }]);
  check("S29 an exact label with a quote is found and tapped", r.code === 0 && touches(wdaA) === n + 1 && /tapped "Don't Allow"/.test(r.out), r.out.trim() + r.err.trim());
  wdaA.elements.twins = [{ label: "Edit", rect: { x: 10, y: 100, width: 40, height: 20 } }, { label: "Edit", rect: { x: 300, y: 100, width: 40, height: 20 } }];
  n = touches(wdaA);
  r = await steps([{ do: "find", label: "Edit", tap: true }]);
  const twins = await steps([{ do: "find", label: "Edit" }]);
  check("S30 two controls with the same label ⇒ tap is refused with both positions; without tap both positions print", r.code === 1 && /2 controls are labelled 'Edit' \(at 0\.080,0\.165, 0\.853,0\.165\)/.test(r.err) && touches(wdaA) === n && twins.code === 0 && /2 controls are labelled 'Edit', at/.test(twins.out), r.err.trim());
  // a list row and the text inside it share one label: they are one control
  wdaA.elements.row = [{ label: "General", rect: { x: 0, y: 200, width: 375, height: 44 } }, { label: "General", rect: { x: 60, y: 212, width: 70, height: 20 } }, { label: "General", rect: { x: 0, y: 200, width: 375, height: 44 } }];
  n = touches(wdaA);
  r = await steps([{ do: "find", label: "General", tap: true }]);
  act = last(wdaA, "/actions", "POST")?.body?.actions?.[0];
  check("S30b a row and the text inside it share a label ⇒ one control: it is tapped once, at the centre of the row (187.5,222 pt)", r.code === 0 && touches(wdaA) === n + 1 && act.actions[0].x === 187.5 && act.actions[0].y === 222 && /tapped 'General' at 0\.500,0\.333/.test(r.out), r.out.trim() + r.err.trim());
  n = touches(wdaA);
  const strTap = await steps([{ do: "find", label: "OK", tap: "false" }]);
  wdaA.locked = true;
  const strWake = await steps([{ do: "shot", file: "sw.png", wake: "false" }]);
  const zeroWake = await steps([{ do: "shot", file: "sw.png", wake: 0 }]);
  check("S30c a flag that is not a JSON boolean is refused: \"false\" does not tap, and does not unlock the phone", strTap.code === 1 && /tap must be true or false/.test(strTap.err) && touches(wdaA) === n && strWake.code === 1 && zeroWake.code === 1 && /wake must be true or false/.test(strWake.err) && wdaA.locked === true && !existsSync(join(work, "sw.png")), strTap.err.trim() + " | " + strWake.err.trim());
  wdaA.locked = false;
  wdaA.elements.low = [{ label: "Below", rect: { x: 100, y: 700, width: 50, height: 20 } }];
  n = touches(wdaA);
  r = await steps([{ do: "find", label: "Below", tap: true }]);
  check("S31 an element below the screen ⇒ exit 1, says to scroll, no touch", r.code === 1 && /off the screen/.test(r.err) && touches(wdaA) === n, r.err.trim());
  r = await steps([{ do: "find", label: "Nowhere" }]);
  check("S32 no such label at all ⇒ exit 1 with a plain message", r.code === 1 && /no element on the screen is labelled 'Nowhere'/.test(r.err), r.err.trim());

  // ── status
  r = await ipc("status");
  st = r.code === 0 ? JSON.parse(r.out) : {};
  check("S33 status when up: WDA ready, watcher running, health ok, front app, battery, screen", st.wda === "ready" && st.watcher === "running" && st.health === "ok" && st.frontApp === "com.apple.Preferences" && st.battery?.level === 0.5 && st.screen?.width === 375 && !("errors" in st) && !("ports" in st), r.err);
  writeFileSync(join(fake, "info-fails"), "");
  r = await ipc("status");
  rmSync(join(fake, "info-fails"));
  st = r.code === 0 ? JSON.parse(r.out) : {};
  check("S34 a device probe fails ⇒ status still prints JSON with watcher, health and WDA state, and the failure under errors", r.code === 0 && st.wda === "ready" && st.watcher === "running" && st.health === "ok" && st.errors?.length === 1 && /^info: .*lockdown refused/.test(st.errors[0]), r.out.slice(0, 200) + r.err);

  // ── state under concurrency
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? ipc("tap", "0.5", "0.5") : ipc("status"))));
  check("S35 twelve verbs at once all succeed: the wda lock gives each its own session, and state.json stays whole", many.every((m) => m.code === 0) && state().udid === A && state().health === "ok" && !readdirSync(join(home, "run")).some((f) => f.endsWith(".tmp")), many.filter((m) => m.code !== 0).map((m) => m.err.trim()).join(" | ").slice(0, 300));

  // ── the watcher
  let oldRun = pidOf("runwda");
  process.kill(oldRun, "SIGTERM");
  let back = await waitUntil(() => !alive(oldRun) && wdaA.up() && pidOf("runwda") !== oldRun && alive(pidOf("runwda")), 20000);
  let okAgain = await waitUntil(() => state().health === "ok" && state().runwdaUdid === A, 10000);
  r = await ipc("tap", "0.5", "0.5");
  check("S36 WDA stops ⇒ the watcher starts it again (a new runwda), health returns to ok, verbs work", back && okAgain && r.code === 0 && /WDA does not answer: restart 1/.test(watchLog()), JSON.stringify([back, okAgain, r.code, r.err.trim()]));
  const watcher = pidOf("watch");
  wdaA.truncateStatus = 3;
  await waitUntil(() => wdaA.truncateStatus === 0, 10000);
  await sleep(1500);
  check("S37 a status reply cut off in the middle does not end the watcher", alive(watcher) && pidOf("watch") === watcher && (await waitUntil(() => state().health === "ok", 15000)), watchLog().split("\n").slice(-4).join(" | "));
  oldRun = pidOf("runwda");
  wdaA.deepFails = true;
  back = await waitUntil(() => pidOf("runwda") !== oldRun && alive(pidOf("runwda")), 20000);
  wdaA.deepFails = false;
  okAgain = await waitUntil(() => state().health === "ok", 10000);
  check("S38 /status answers but automation fails twice ⇒ the watcher restarts WDA", back && okAgain && alive(watcher));
  // the automation stays broken: restarts are not health; after three the phone is restarted once, then a person is asked
  const logMark = watchLog().length;
  wdaA.deepFails = true;
  const sawRecovering = await waitUntil(() => state().health === "recovering" && /cannot operate the phone \(restart/.test(state().reason ?? ""), 15000);
  const asked = await waitUntil(() => state().health === "needs_human" && existsSync(join(fake, `rebooted-${A}`)), 40000);
  const reboots = () => calls().split("\n").filter((l) => l.startsWith("ios reboot")).length;
  const rebootsThen = reboots();
  await sleep(3000);
  const neverOk = !watchLog().slice(logMark).includes("health: ok");
  const oldWatcher = pidOf("watch");
  const reup = await ip("up"); // a new watcher takes over while the automation is still broken
  await waitUntil(() => pidOf("watch") !== oldWatcher && alive(pidOf("watch")), 5000);
  await waitUntil(() => state().health === "needs_human", 20000);
  await sleep(2500);
  check("S38c a new watcher keeps to the reboot gap of the one it replaced: no second reboot of the same phone", reup.code === 0 && pidOf("watch") !== oldWatcher && reboots() === 1 && state().lastReboot?.[A] > 0, JSON.stringify([reup.code, reboots(), state().lastReboot]));
  check("S38b automation stays broken ⇒ never reported ok between restarts; after three restarts the phone is restarted once (not again), health needs_human with the reason",
    sawRecovering && asked && rebootsThen === 1 && reboots() === 1 && neverOk && /WDA answers but cannot operate the phone/.test(state().reason), JSON.stringify([sawRecovering, asked, rebootsThen, reboots(), neverOk, state().reason]));
  wdaA.deepFails = false;
  await waitUntil(() => state().health === "ok", 15000);
  rmSync(join(fake, `rebooted-${A}`), { force: true });
  // a probe that could not run (a verb holds the lock) is "nothing known", not "healthy"
  const py = (code) => new Promise((res) => { const p = spawn("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(join(home, "run"))}); import iphone\n${code}`], { env, cwd: work, stdio: ["ignore", "pipe", "pipe"] }); let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", () => res(out.trim())); p.out = () => out; res.p = p; });
  const holder = spawn("python3", ["-c", `import sys, time; sys.path.insert(0, ${JSON.stringify(join(home, "run"))}); import iphone\nwith iphone.locked("wda", "${A}"):\n    print("held", flush=True)\n    time.sleep(4)`], { env, cwd: work, stdio: ["ignore", "pipe", "pipe"] });
  const holderDone = new Promise((r) => holder.on("close", r)); // taken now: the helper may exit before the next await
  let heldOut = ""; holder.stdout.on("data", (d) => (heldOut += d));
  await waitUntil(() => heldOut.includes("held"), 5000);
  const whileHeld = await py(`print(iphone.deep_probe(iphone.Phone("${A}")))`);
  await Promise.race([holderDone, sleep(15000)]);
  const afterHeld = await py(`print(iphone.deep_probe(iphone.Phone("${A}")))`);
  check("S38d the automation probe reports None while a verb holds the lock, and True once it can ask", whileHeld === "None" && afterHeld === "True", JSON.stringify([whileHeld, afterHeld]));
  let settled = pidOf("runwda"); // let the watcher finish any restart it began while the probe was failing
  await waitUntil(async () => { await sleep(2500); const now = pidOf("runwda"); const same = now === settled && state().health === "ok"; settled = now; return same; }, 30000);

  // ── the phone leaves the cable
  clearCalls();
  mux.devices = [{ udid: A, type: "Network" }];
  const gone = await waitUntil(() => state().health === "no_device", 10000);
  await sleep(4000); // eight watcher rounds: more than the three failures that lead to a reboot
  const noReboot = !existsSync(join(fake, `rebooted-${A}`)) && !calls().includes("ios reboot") && !calls().includes("ios runwda");
  r = await ipc("tap", "0.5", "0.5");
  const appsNet = await ipc("apps");
  const noGoIos = !calls().includes("ios apps");
  mux.devices = [{ udid: A, type: "USB" }];
  const here = await waitUntil(() => state().health === "ok", 10000);
  check("S39a apps on a phone that is only on Wi-Fi ⇒ exit 1 with the USB message, go-ios is not asked", appsNet.code === 1 && /is not attached to this machine by USB/.test(appsNet.err) && noGoIos, appsNet.err.trim());
  if (!gone) console.log("   watch.log tail: " + watchLog().split("\n").slice(-8).join(" | "));
  check("S39 the phone is only on Wi-Fi ⇒ health no_device, no restart and no reboot of an unplugged phone, verbs fail plainly; back on the cable ⇒ ok", gone && noReboot && r.code === 1 && /is not attached to this machine by USB/.test(r.err) && here, JSON.stringify([gone, noReboot, r.err.trim(), here]));

  // ── the cable is pulled while WDA starts
  clearCalls();
  process.kill(pidOf("runwda"), "SIGTERM");
  await waitUntil(() => calls().includes("ios runwda"), 15000); // the watcher has begun the restart
  mux.devices = [{ udid: A, type: "Network" }];
  const t0 = Date.now();
  const noticed = await waitUntil(() => state().health === "no_device" || /left the USB cable/.test(state().reason ?? ""), 15000);
  mux.devices = [{ udid: A, type: "USB" }];
  const recovered = await waitUntil(() => state().health === "ok" && wdaA.up(), 20000);
  check("S39b the cable is pulled while WDA starts ⇒ the watcher notices at once (not after the 60 s start wait) and recovers when the cable is back", noticed && Date.now() - t0 < 15000 && recovered, JSON.stringify([noticed, Date.now() - t0, recovered, state().reason]));

  // ── this machine restarted: no watcher, no WDA, state says it was up
  for (const name of ["watch", "runwda"]) killGroup(pidOf(name));
  await waitUntil(() => !alive(pidOf("watch")) && !alive(pidOf("runwda")), 5000);
  rmSync(join(fake, `wda-up-${A}`), { force: true });
  r = await ipc("tap", "0.5", "0.5");
  check("S40 after a restart of the machine the first verb starts WDA and the watcher again, then works", r.code === 0 && wdaA.up() && alive(pidOf("runwda")) && alive(pidOf("watch")) && state().health === "ok", r.err.trim());

  for (const name of ["watch", "runwda"]) killGroup(pidOf(name));
  await waitUntil(() => !alive(pidOf("watch")) && !alive(pidOf("runwda")), 5000);
  rmSync(join(fake, `wda-up-${A}`), { force: true });
  wdaA.locked = true;
  r = await ipc("shot", "nw.png", "--no-wake");
  check("S40b the automatic start does not unlock: shot --no-wake after WDA was lost still sees the locked phone", r.code === 0 && wdaA.locked === true && wdaA.up() && existsSync(join(work, "nw.png")), r.err.trim());
  wdaA.locked = false;

  // ── a renewed WDA app
  writeApp("sig-2-renewed");
  clearCalls();
  process.kill(pidOf("runwda"), "SIGTERM");
  await waitUntil(() => calls().includes("ios runwda") && wdaA.up(), 20000);
  await waitUntil(() => state().health === "ok", 10000);
  const fp1 = state().wdaFingerprint;
  check("S41 the signed app on the machine changed ⇒ the next start installs it again although the bundle id is already on the phone", calls().includes("ios install") && calls().indexOf("ios install") < calls().indexOf("ios runwda") && /^[0-9a-f]{32}$/.test(fp1), calls().split("\n").filter((l) => /install|runwda/.test(l)).join(" | ").slice(0, 200));

  writeApp("sig-3-renewed-again");
  clearCalls();
  const healthyRun = pidOf("runwda");
  r = await ip("up");
  check("S41b up while the old WDA still answers: the app on the machine changed ⇒ it is installed and WDA is started again", r.code === 0 && calls().includes("ios install") && calls().includes("ios runwda") && pidOf("runwda") !== healthyRun && state().wdaFingerprint !== fp1, calls().split("\n").filter((l) => /install|runwda/.test(l)).join(" | ").slice(0, 200));

  const keptWatch = pidOf("watch"), keptRun = pidOf("runwda");
  const copyBefore = readFileSync(COPY);
  // a file-size limit lets the small state files through and stops the copy of the script half way (EFBIG)
  r = await new Promise((res) => { const p = spawn("bash", ["-c", 'ulimit -f 32; exec python3 "$0" up', SCRIPT], { env, cwd: work, stdio: ["ignore", "pipe", "pipe"] }); let out = "", err = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d)); p.on("close", (code) => res({ code, out, err })); });
  check("S41c the copy of the script fails half way ⇒ exit 1 with the reason; the working copy is whole (replaced in one step or not at all), no temp file is left, and the watcher and WDA that run are kept",
    r.code === 1 && /cannot start the watcher: its copy/.test(r.err) && !/Traceback/.test(r.err) && readFileSync(COPY).equals(copyBefore) && !readdirSync(join(home, "run")).some((x) => x.endsWith(".tmp")) && pidOf("watch") === keptWatch && alive(keptWatch) && pidOf("runwda") === keptRun && alive(keptRun) && wdaA.up(), r.err.trim().slice(0, 240));

  // ── live: the screen as binary records on stdout, inputs as JSON lines on stdin
  wdaA.calls.length = 0;
  mux.connects.length = 0;
  let L = startLive(["--fps", "4", "--scale", "30", "--quality", "20"]);
  await waitUntil(() => L.frames().length >= 3, 8000);
  const mj = wdaA.calls.filter((c) => c.path.endsWith("/appium/settings") && c.body?.settings && "mjpegServerFramerate" in c.body.settings).at(-1)?.body?.settings ?? {};
  check("L1 live: the first record is S live with the screen in points and the udid, then J records that are the JPEG bytes WDA sent; every record is S or J",
    L.records[0]?.type === "S" && L.records[0].json?.state === "live" && L.records[0].json.w === 375 && L.records[0].json.h === 667 && L.records[0].json.udid === A && L.frames().length >= 3 && L.frames().every((f) => f.payload.equals(TALL)) && L.bad === 0,
    JSON.stringify([L.records.slice(0, 2).map((x) => x.type + (x.json ? JSON.stringify(x.json) : x.payload.length)), L.err.slice(-300)]));
  check("L2 live sets WDA's live picture (4 fps, 30 %, quality 20, turned with the app) and reads it from the phone's port 9100 through USB: no port on the machine",
    mj.mjpegServerFramerate === 4 && mj.mjpegScalingFactor === 30 && mj.mjpegServerScreenshotQuality === 20 && mj.mjpegFixOrientation === true && mux.connects.some((c) => c.udid === A && c.port === 9100 && c.type === "USB") && !calls().includes("ios forward"), JSON.stringify(mj));
  wdaA.calls.length = 0;
  wdaA.checkSessions = true;
  const sessions0 = wdaA.sessions;
  const secret = "héllo 你好 $(touch x) `id`; rm -rf ~";
  for (const x of [{ t: "tap", x: 0.5, y: 0.25 }, { t: "long", x: 0, y: 1, ms: 800 }, { t: "long", x: 0.5, y: 0.5, ms: 10 }, { t: "swipe", x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, ms: 300 },
    { t: "text", text: secret }, { t: "key", key: "backspace" }, { t: "key", key: "enter" }, { t: "key", key: "home" }]) L.send(x);
  await waitUntil(() => !!last(wdaA, "/wda/homescreen", "POST"), 10000);
  const acts = wdaA.calls.filter((c) => c.path.endsWith("/actions")).map((c) => c.body.actions[0].actions);
  const typedKeys = wdaA.calls.filter((c) => c.path.endsWith("/wda/keys")).map((c) => c.body.value);
  const order = wdaA.calls.filter((c) => /\/(actions|keys|homescreen)$/.test(c.path)).map((c) => c.path.split("/").pop()).join(",");
  check("L3 inputs run in order with the verbs' rules: tap at 187.5,166.8; long press 800 ms at the corner; a too short one is 300 ms; swipe 300 ms; text byte for byte; backspace = \\b, enter = \\n; home",
    order === "actions,actions,actions,actions,keys,keys,keys,homescreen" && acts[0][0].x === 187.5 && acts[0][0].y === 166.8 && acts[0][2].duration === 50 && acts[1][0].y === 667 && acts[1][2].duration === 800 && acts[2][2].duration === 300
      && acts[3][2].type === "pointerMove" && acts[3][2].duration === 300 && JSON.stringify(typedKeys) === JSON.stringify([[...secret], ["\b"], ["\n"]]), JSON.stringify([order, acts.map((a) => a[2]), L.err.slice(-300)]));
  check("L3b one WDA session serves the inputs (none per input); no part of the typed text is in the log; nothing in it ran", wdaA.sessions === sessions0 && !/héllo|touch x|rm -rf/.test(L.err) && !existsSync(join(work, "x")), JSON.stringify([wdaA.sessions, sessions0, L.err.slice(-200)]));
  let mark = wdaA.calls.length, frames0 = L.frames().length;
  for (const bad of ["not json", JSON.stringify({ t: "tap", x: 5, y: 0 }), JSON.stringify({ t: "tap", x: "nan", y: 0.1 }), JSON.stringify({ t: "key", key: "reboot" }), JSON.stringify({ t: "text", text: "" }),
    JSON.stringify({ t: "text", text: "s".repeat(1001) }), JSON.stringify({ t: "text", text: 7 }), JSON.stringify(["tap"]), "[".repeat(5000), "x".repeat(20000)]) L.send(bad);
  L.send({ t: "key", key: "volup" });
  await waitUntil(() => !!last(wdaA, "/wda/pressButton", "POST"), 8000);
  check("L4 lines that are not a known input are ignored (not JSON, out of range, unknown key, empty / too long / not text, 20000 bytes, deep nesting): nothing reaches WDA, the next input runs, the picture goes on",
    !wdaA.calls.slice(mark).some((c) => /\/(actions|keys|homescreen)$/.test(c.path)) && last(wdaA, "/wda/pressButton", "POST")?.body?.name === "volumeUp" && L.code === undefined && (await waitUntil(() => L.frames().length > frames0 + 2, 5000)), L.err.slice(-300));
  wdaA.failNext = "/actions";
  L.send({ t: "tap", x: 0.1, y: 0.1 });
  L.send({ t: "tap", x: 0.2, y: 0.2 });
  await waitUntil(() => last(wdaA, "/actions", "POST")?.body?.actions?.[0]?.actions?.[0]?.x === 75, 8000);
  check("L5 a failed input writes one stderr line and the stream goes on: the next input runs", /a tap input failed: WDA: invalid argument/.test(L.err) && last(wdaA, "/actions", "POST")?.body?.actions?.[0]?.actions?.[0]?.x === 75 && L.code === undefined, L.err.split("\n").slice(-3).join(" | "));
  const sessions1 = wdaA.sessions;
  r = await ipc("key", "home"); // a verb makes its own session: live's is gone
  L.send({ t: "tap", x: 0.4, y: 0.4 });
  await waitUntil(() => last(wdaA, "/actions", "POST")?.body?.actions?.[0]?.actions?.[0]?.x === 150, 8000);
  check("L6 a verb that runs meanwhile replaces live's WDA session: the next input makes a new one and lands, without a failure line", r.code === 0 && wdaA.sessions === sessions1 + 2 && last(wdaA, "/actions", "POST")?.body?.actions?.[0]?.actions?.[0]?.x === 150 && !/invalid session id/.test(L.err), JSON.stringify([wdaA.sessions, sessions1, L.err.slice(-200)]));
  wdaA.checkSessions = false;
  mjA.wide = true;
  const turned = await waitUntil(() => L.statuses().some((x) => x.state === "live" && x.w === 667 && x.h === 375), 5000);
  mjA.wide = false;
  const upright = await waitUntil(() => L.statuses().at(-1)?.w === 375 && L.statuses().at(-1)?.h === 667, 5000);
  check("L7 the picture turns (a frame wider than tall) ⇒ a new S live with the screen turned, 667 x 375; upright again ⇒ 375 x 667", turned && upright && L.statuses().every((x) => x.state === "live"), JSON.stringify(L.statuses()));
  const conns0 = mjA.conns;
  mjA.closeAfter = 1;
  frames0 = L.frames().length;
  const again = await waitUntil(() => mjA.conns > conns0 && L.frames().length > frames0 + 3, 6000);
  check("L8 the picture connection breaks ⇒ live opens it again, the frames go on, no error status", again && !L.statuses().some((x) => x.state === "error") && L.code === undefined && /broke off/.test(L.err), JSON.stringify([mjA.conns, conns0, L.err.slice(-200)]));
  let tl = Date.now();
  L.p.stdin.end();
  await Promise.race([L.done, sleep(5000)]);
  const lastLine = (x) => x.err.trim().split("\n").at(-1);
  check("L9 stdin closes ⇒ live ends by itself, exit 0, within 2 s; the last stderr line says why", L.code === 0 && Date.now() - tl < 2500 && lastLine(L) === "iphone live: stopped: the input (stdin) closed", JSON.stringify([L.code, Date.now() - tl, lastLine(L)]));
  L = startLive();
  await waitUntil(() => L.frames().length >= 1, 8000);
  tl = Date.now();
  L.p.kill("SIGTERM");
  await Promise.race([L.done, sleep(5000)]);
  check("L10 SIGTERM ⇒ live ends at once, exit 0, last stderr line 'stopped: SIGTERM'; the defaults are 8 fps, 50 %, quality 45", L.code === 0 && Date.now() - tl < 2000 && lastLine(L) === "iphone live: stopped: SIGTERM" && JSON.stringify(wdaA.calls.filter((c) => c.body?.settings && "mjpegServerFramerate" in c.body.settings).at(-1)?.body?.settings) === JSON.stringify({ mjpegServerFramerate: 8, mjpegScalingFactor: 50, mjpegServerScreenshotQuality: 45, mjpegFixOrientation: true }), JSON.stringify([L.code, Date.now() - tl]));
  L = startLive(["--fps", "99", "--scale", "5", "--quality", "100"]);
  await waitUntil(() => L.frames().length >= 1, 8000);
  const clamped = wdaA.calls.filter((c) => c.body?.settings && "mjpegServerFramerate" in c.body.settings).at(-1)?.body?.settings ?? {};
  mjA.refuse = true;
  mjA.closeAfter = 1;
  tl = Date.now();
  await Promise.race([L.done, sleep(10000)]);
  mjA.refuse = false;
  const lastS = L.statuses().at(-1);
  check("L11 out-of-range options are held to 15 fps, 25 %, quality 90; the picture cannot be opened again for the give-up time (2 s here, 10 s by default) ⇒ a last S error with the reason, exit 1",
    clamped.mjpegServerFramerate === 15 && clamped.mjpegScalingFactor === 25 && clamped.mjpegServerScreenshotQuality === 90 && L.code === 1 && lastS?.state === "error" && /the phone's live picture stopped: /.test(lastS.reason) && Date.now() - tl >= 1500 && Date.now() - tl < 8000,
    JSON.stringify([clamped, L.code, lastS, Date.now() - tl]));
  const lp = startLive([], P("proj-a"));
  await Promise.race([lp.done, sleep(10000)]);
  check("L12 a job of a project, the phone set up by hand and not bound: one S error that says to set the phone up first, exit 1, no frame", lp.code === 1 && lp.frames().length === 0 && lp.statuses().length === 1 && lp.statuses()[0].state === "error" && /not bound to a project yet — set the phone up first/.test(lp.statuses()[0].reason), JSON.stringify([lp.code, lp.statuses(), lp.err.slice(-200)]));
  for (const name of ["watch", "runwda"]) killGroup(pidOf(name));
  await waitUntil(() => !alive(pidOf("watch")) && !alive(pidOf("runwda")), 5000);
  rmSync(join(fake, `wda-up-${A}`), { force: true });
  L = startLive([], {}, COPY, true);
  await waitUntil(() => L.frames().length >= 1, 15000);
  check("L13 WDA is gone (not stopped by down) ⇒ live starts it and its watcher again, like a verb, then streams", L.frames().length >= 1 && wdaA.up() && alive(pidOf("watch")) && alive(pidOf("runwda")), L.err.slice(-300));
  const startedRun = pidOf("runwda"), startedWatch = pidOf("watch");
  L.p.stdin.end();
  try { process.kill(-L.p.pid, "SIGTERM"); } catch { /* already gone */ }
  await Promise.race([L.done, sleep(5000)]);
  await sleep(500);
  check("L13b genkiai-assist's stop (stdin closed, SIGTERM to live's whole process group) ends live and leaves the WDA and the watcher that live started running: they have their own sessions",
    L.code === 0 && alive(startedRun) && alive(startedWatch) && pidOf("runwda") === startedRun && wdaA.up(), JSON.stringify([L.code, alive(startedRun), alive(startedWatch)]));

  // ── several phones: each has its own WDA, watcher and state under run/<udid>/
  mux.devices = [{ udid: A, type: "USB" }, { udid: B, type: "USB" }];
  const aWatch = pidOf("watch"), aRun = pidOf("runwda");
  wdaB.calls.length = 0;
  n = touches(wdaA);
  r = await ip("up", "--udid", B);
  check("M1 up --udid B while A runs: B gets its own WDA, watcher and run/B/state.json; A's WDA and watcher go on untouched",
    r.code === 0 && wdaB.up() && state(B).udid === B && state(B).health === "ok" && alive(pidOf("watch", B)) && alive(pidOf("runwda", B)) && pidOf("watch", B) !== aWatch
      && pidOf("watch") === aWatch && alive(aWatch) && pidOf("runwda") === aRun && alive(aRun) && wdaA.up() && state().udid === A && existsSync(join(fake, `installed-${B}`)), r.err.trim());
  const anyTap = await ipc("tap", "0.5", "0.5");
  const tapB = await ipc("--udid", B, "tap", "0.5", "0.5");
  const tapA = await ipc("tap", "--udid", A, "0.5", "0.25");
  check("M2 by hand with two phones set up: a verb without --udid asks for one; --udid before or after the verb picks the phone, and the tap reaches only that phone",
    anyTap.code === 1 && /several phones are set up on this machine — choose one with --udid: /.test(anyTap.err) && anyTap.err.includes(A) && anyTap.err.includes(B) && tapB.code === 0 && touches(wdaB) === 1 && tapA.code === 0 && touches(wdaA) === n + 1,
    JSON.stringify([anyTap.err.trim(), tapB.err.trim(), tapA.err.trim(), touches(wdaB), touches(wdaA) - n]));
  const stB = JSON.parse((await ipc("--udid", B, "status")).out);
  const stAny = JSON.parse((await ipc("status")).out);
  check("M3 status --udid B shows B's own WDA, watcher and health; status without --udid says to choose", stB.udid === B && stB.wda === "ready" && stB.watcher === "running" && stB.health === "ok" && stAny.udid === "" && !!stAny.errors?.some((e) => /^phone: several phones are set up/.test(e)), JSON.stringify([stB.udid, stB.watcher, stAny.errors]));
  const bRun = pidOf("runwda", B);
  process.kill(bRun, "SIGTERM");
  const bBack = await waitUntil(() => pidOf("runwda", B) !== bRun && alive(pidOf("runwda", B)) && wdaB.up() && state(B).health === "ok", 20000);
  check("M4 B's WDA stops ⇒ B's watcher starts it again; A's WDA is not touched", bBack && /WDA does not answer: restart 1/.test(watchLog(B)) && pidOf("runwda") === aRun && alive(aRun) && wdaA.up(), JSON.stringify([bBack, watchLog(B).split("\n").slice(-3)]));
  const second = spawn("python3", [COPY, "--udid", A, "watch"], { env, cwd: work, stdio: "ignore", detached: true }); // a second watcher of A, started by hand
  second.unref();
  strays.push(second.pid);
  const oneWatcher = await waitUntil(() => pidOf("watch") === second.pid && !alive(aWatch), 10000);
  check("M5 a second watcher of A takes over and the first one stops by itself: one phone has one watcher; B's watcher goes on", oneWatcher && alive(second.pid) && alive(pidOf("runwda")) && /another watcher took over/.test(watchLog()) && alive(pidOf("watch", B)), JSON.stringify([pidOf("watch"), second.pid, alive(aWatch)]));
  const bWatch = pidOf("watch", B);
  r = await ipc("--udid", B, "down", "--release");
  const bGone = await waitUntil(() => !alive(bWatch) && !wdaB.up(), 8000);
  n = touches(wdaA);
  const tapOne = await ipc("tap", "0.5", "0.5");
  check("M6 down --release of B stops and frees only B; with one phone set up again a verb without --udid reaches A", r.code === 0 && bGone && !("udid" in state(B)) && wdaA.up() && alive(pidOf("runwda")) && alive(second.pid) && tapOne.code === 0 && touches(wdaA) === n + 1, (r.err + tapOne.err).trim());
  mux.devices = [{ udid: A, type: "USB" }];

  // ── project binding
  r = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-a"));
  const unboundDown = await runPy(COPY, ["down"], P("proj-a"));
  const unboundWatch = await runPy(COPY, ["watch"], P("proj-a"));
  check("S44 a job of a project, phone started by hand and not bound yet ⇒ it cannot use it, stop it or put a watcher on it, until that project runs up", r.code === 1 && /not bound to a project yet/.test(r.err) && [unboundDown, unboundWatch].every((x) => x.code === 1 && /not bound to a project yet/.test(x.err)) && wdaA.up() && alive(pidOf("runwda")) && alive(pidOf("watch")) && state().stopped === false, (r.err + unboundDown.err).trim());
  r = await runPy(COPY, ["up"], P("proj-a"));
  const mine = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-a"));
  n = touches(wdaA);
  const other = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-b"));
  const otherUp = await runPy(COPY, ["up"], P("proj-b"));
  const otherDown = await runPy(COPY, ["down"], P("proj-b"));
  const otherSteps = await steps([{ do: "key", name: "home" }], P("proj-b"));
  const otherApps = await runPy(COPY, ["apps"], P("proj-b"));
  const otherWatch = await runPy(COPY, ["--udid", A, "watch"], P("proj-b"));
  check("S45 up binds the phone to its project; a job of another project cannot tap, run steps, list apps, start a watcher, up or down; nothing reaches the phone",
    r.code === 0 && mine.code === 0 && JSON.stringify(config()) === JSON.stringify({ phones: { [A]: [`proj-a @ ${STUDIO}`] } }) && [other, otherUp, otherDown, otherSteps, otherApps, otherWatch].every((x) => x.code === 1 && /belongs to project proj-a @ https:\/\/s\.example, not to proj-b @ https:\/\/s\.example/.test(x.err)) && touches(wdaA) === n && alive(pidOf("runwda")), other.err.trim());
  n = touches(wdaA);
  const bare = [await runPy(COPY, ["tap", "0.5", "0.5"], { GENKIAI_PROJECT_ID: "proj-a" }), await runPy(COPY, ["up"], { GENKIAI_PROJECT_ID: "proj-a" }), await runPy(COPY, ["down", "--release"], { GENKIAI_PROJECT_ID: "proj-a" })];
  const bareStatus = JSON.parse((await runPy(COPY, ["status"], { GENKIAI_PROJECT_ID: "proj-a" })).out);
  check("S45b a job that does not say which Studio it comes from (an old genkiai-assist) is refused everywhere, also for the project that owns the phone", bare.every((x) => x.code === 1 && /does not say which Studio it comes from — update genkiai-assist/.test(x.err)) && touches(wdaA) === n && alive(pidOf("runwda")) && Object.keys(bareStatus).sort().join() === "binding,errors", bare[0].err.trim());
  const withCreds = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-a", "https://user:s3cret@s.example/"));
  const deniedCreds = await runPy(COPY, ["status"], P("proj-b", "https://user:s3cret@s.example"));
  check("S45c a user name and password in the Studio address are dropped: the owner is still the owner, and no reply or file holds them", withCreds.code === 0 && deniedCreds.code === 0 && !/s3cret|user:/.test(withCreds.out + withCreds.err + deniedCreds.out + readFileSync(configFile, "utf8")) && /not to proj-b @ https:\/\/s\.example/.test(deniedCreds.out), deniedCreds.out.slice(0, 200));
  r = await ipc("status");
  check("S46 status shows the binding; by hand on the host (no project id) every verb still works", JSON.parse(r.out).binding?.projects?.[0] === `proj-a @ ${STUDIO}` && (await ipc("key", "home")).code === 0);
  wdaA.calls.length = 0;
  r = await runPy(COPY, ["status"], P("proj-b"));
  st = r.code === 0 ? JSON.parse(r.out) : {};
  check("S46b status for another project: the binding and the refusal only — no phone id, no device, WDA, battery, front app or state; WDA is not asked",
    r.code === 0 && Object.keys(st).sort().join() === "binding,errors" && st.binding.projects[0] === `proj-a @ ${STUDIO}` && /^binding: this phone belongs to project proj-a/.test(st.errors[0]) && !r.out.includes(A) && wdaA.calls.length === 0, r.out.slice(0, 300));
  const liveB = startLive([], P("proj-b"));
  await Promise.race([liveB.done, sleep(10000)]);
  const liveOwn = startLive([], P("proj-a"));
  await waitUntil(() => liveOwn.frames().length >= 2, 8000);
  await liveOwn.end();
  check("L14 live for a job of another project is refused with the owner's name (one S error, exit 1, no frame); for the owner's job it streams",
    liveB.code === 1 && liveB.frames().length === 0 && /belongs to project proj-a/.test(liveB.statuses()[0]?.reason ?? "") && liveOwn.frames().length >= 2 && liveOwn.statuses()[0]?.state === "live" && liveOwn.code === 0, JSON.stringify([liveB.statuses(), liveOwn.code, liveOwn.err.slice(-200)]));
  // the binding is checked again while live runs: before every (re)open of the picture and before every input
  const lostRe = /^the phone is no longer bound to this project/;
  let lv = startLive([], { ...P("proj-a"), GENKIAI_IPHONE_LIVE_GIVE_UP: "30" }); // the give-up time cannot be the reason here
  await waitUntil(() => lv.frames().length >= 2, 8000);
  tl = Date.now();
  r = await runPy(COPY, ["down", "--release"], P("proj-a"));
  const framesAtRelease = lv.frames().length;
  const rebound = await runPy(COPY, ["up"], P("proj-b")); // another project sets the phone up within the retry window
  await Promise.race([lv.done, sleep(15000)]);
  check("L16 the phone is released and set up by another project while live waits to open the picture again ⇒ live does not open it: one S error 'no longer bound to this project', exit 1, long before the give-up time; no frame after the release",
    r.code === 0 && rebound.code === 0 && lv.code === 1 && lostRe.test(lv.statuses().at(-1)?.reason ?? "") && lostRe.test(lastLine(lv).replace("iphone live: ", "")) && Date.now() - tl < 15000 && lv.frames().length === framesAtRelease && config()?.phones?.[A]?.[0] === `proj-b @ ${STUDIO}`,
    JSON.stringify([r.err.trim(), rebound.err.trim(), lv.code, lv.statuses().at(-1), lastLine(lv), lv.frames().length - framesAtRelease]));
  await runPy(COPY, ["down", "--release"], P("proj-b"));
  r = await runPy(COPY, ["up"], P("proj-a")); // back to proj-a for the cells that follow
  const okConfig = readFileSync(configFile, "utf8");
  lv = startLive([], { ...P("proj-a"), GENKIAI_IPHONE_LIVE_GIVE_UP: "30" });
  await waitUntil(() => lv.frames().length >= 2, 8000);
  const connsBefore = mjA.conns;
  writeFileSync(configFile, JSON.stringify({ phones: { [A]: [`proj-b @ ${STUDIO}`] } })); // the host's owner gives the phone to proj-b
  mjA.closeAfter = 1;
  await Promise.race([lv.done, sleep(10000)]);
  writeFileSync(configFile, okConfig);
  check("L16b the binding changes by hand and the picture breaks ⇒ live does not open it again (no new connection to port 9100) and ends with 'no longer bound to this project'",
    r.code === 0 && lv.code === 1 && mjA.conns === connsBefore && lostRe.test(lv.statuses().at(-1)?.reason ?? "") && wdaA.up(), JSON.stringify([r.err.trim(), lv.code, mjA.conns - connsBefore, lv.statuses().at(-1)]));
  lv = startLive([], { ...P("proj-a"), GENKIAI_IPHONE_LIVE_GIVE_UP: "30" });
  await waitUntil(() => lv.frames().length >= 2, 8000);
  n = touches(wdaA);
  writeFileSync(configFile, JSON.stringify({ phones: { [A]: [`proj-b @ ${STUDIO}`] } }));
  lv.send({ t: "tap", x: 0.5, y: 0.5 });
  await Promise.race([lv.done, sleep(10000)]);
  writeFileSync(configFile, okConfig);
  check("L17 an input that comes after the phone was given to another project is not run; live ends (exit 1) with 'no longer bound to this project'",
    lv.code === 1 && touches(wdaA) === n && lostRe.test(lv.statuses().at(-1)?.reason ?? ""), JSON.stringify([lv.code, touches(wdaA) - n, lv.statuses().at(-1), lv.err.slice(-300)]));
  const unit = spawnSync("python3", ["-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("iphone", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
ran = []
m.live_do = lambda phone, item: ran.append(item) or "ran"
class Ph:
    u = sys.argv[2]
out = {}
m.write_bindings({Ph.u: ["proj-b @ https://s.example"]})
try:
    m.live_run(Ph(), ("tap", 0.5, 0.5))
    out["other"] = "ran"
except m.Lost as e:
    out["other"] = str(e)
out["ranForOther"] = len(ran)
m.write_bindings({Ph.u: ["proj-a @ https://s.example"]})
out["own"] = m.live_run(Ph(), ("tap", 0.5, 0.5))
out["ran"] = len(ran)
print(json.dumps(out))
  `, COPY, A], { env: { ...env, ...P("proj-a") }, cwd: work, encoding: "utf8" });
  writeFileSync(configFile, okConfig);
  let unitOut = {};
  try { unitOut = JSON.parse(unit.stdout); } catch { /* reported below */ }
  check("L17b live_run checks the binding under the phone's lock before it runs an input: another project's phone ⇒ Lost, nothing run; its own ⇒ run",
    lostRe.test(unitOut.other ?? "") && unitOut.ranForOther === 0 && unitOut.own === "ran" && unitOut.ran === 1, (unit.stdout + unit.stderr).trim().slice(0, 300));

  // ── several phones of several projects on one machine
  mux.devices = [{ udid: A, type: "USB" }, { udid: B, type: "USB" }];
  r = await runPy(COPY, ["up"], P("proj-b")); // proj-b has no phone yet: the attached one that is not bound
  n = touches(wdaA);
  const nB = touches(wdaB);
  const mineA = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-a"));
  const mineB = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-b"));
  const crossed = await runPy(COPY, ["--udid", B, "tap", "0.5", "0.5"], P("proj-a"));
  const checkA = await checkJson([], P("proj-a"));
  const checkB = await checkJson([], P("proj-b"));
  const checkHand = await checkJson();
  check("M7 two projects, two phones: up without --udid takes the phone that is not bound; each project's verbs and check go to its own phone without --udid; naming the other's phone is refused; by hand without --udid check says several_phones",
    r.code === 0 && config()?.phones?.[B]?.[0] === `proj-b @ ${STUDIO}` && mineA.code === 0 && mineB.code === 0 && touches(wdaA) === n + 1 && touches(wdaB) === nB + 1 && crossed.code === 1 && /belongs to project proj-b/.test(crossed.err)
      && checkA.j?.ready === true && checkA.j.phone?.udid === A && checkB.j?.ready === true && checkB.j.phone?.udid === B && checkHand.codes === "several_phones" && checkHand.j.phone === null,
    JSON.stringify([r.err.trim(), mineA.err.trim(), mineB.err.trim(), crossed.err.trim(), checkA.j, checkB.j?.phone, checkHand.codes]).slice(0, 500));
  r = await runPy(COPY, ["down", "--release"], P("proj-b"));
  check("M8 down --release from proj-b stops and frees B only; A stays bound to proj-a and running", r.code === 0 && !wdaB.up() && !config()?.phones?.[B] && config()?.phones?.[A]?.[0] === `proj-a @ ${STUDIO}` && wdaA.up() && alive(pidOf("watch")), r.err.trim());
  mux.devices = [{ udid: A, type: "USB" }];
  const goodConfig = readFileSync(configFile, "utf8");
  n = touches(wdaA);
  const broken = [];
  for (const bad of ["{not json", '{"projects": ["proj-b"]}', `{"phones": {"${A}": "proj-b"}}`, `{"phones": {"${A}": []}}`, `{"phones": {"${A}": [7]}}`, '{"phones": {}, "extra": 1}', "{}", "[]"]) {
    writeFileSync(configFile, bad);
    const x = await runPy(COPY, ["tap", "0.5", "0.5"], P("proj-b"));
    const y = await runPy(COPY, ["up"], P("proj-b"));
    const z = JSON.parse((await runPy(COPY, ["status"], P("proj-b"))).out);
    if (!(x.code === 1 && y.code === 1 && /repair or remove it/.test(x.err) && /repair or remove it/.test(y.err) && z.binding.projects === null && /^binding: /.test(z.errors[0]) && readFileSync(configFile, "utf8") === bad)) broken.push(bad + " → " + x.err.trim());
  }
  check("S46c a binding file that cannot be read as a list of project ids is an error, never 'not bound': a job cannot use the phone or bind it, and the file is left as it is", broken.length === 0 && touches(wdaA) === n, broken.join(" | ").slice(0, 300));
  writeFileSync(configFile, goodConfig);

  // ── notifications: notes-poll starts the notes daemon, which turns SpringBoard's log lines into arrivals
  const pollJson = (x) => { try { return JSON.parse(x.out.trim().split("\n").at(-1)); } catch { return null; } };
  let np = await runPy(COPY, ["notes-poll", "--since", "-1", "--wait", "0"], P("proj-a"));
  let nj = pollJson(np);
  const notesPid = pidOf("notes");
  const daemonUp = await waitUntil(() => running(`syslog-${A}`) && existsSync(join(dirOf(), "notes-daemon.json")), 5000); // the fake `ios syslog` execs tail on that file
  const beat = existsSync(join(dirOf(), "notes-daemon.json")) ? JSON.parse(readFileSync(join(dirOf(), "notes-daemon.json"), "utf8")) : {};
  check("S46d notes-poll --since -1: starts the notes daemon (pid file, heartbeat with version 4, it runs `ios syslog`; the stream is not up until a log line comes) and starts from now: no arrivals, next 0",
    np.code === 0 && nj?.ok === true && nj.started === true && nj.next === 0 && nj.arrivals.length === 0 && alive(notesPid) && beat.version === "4" && beat.stream === "starting" && daemonUp,
    JSON.stringify({ code: np.code, nj, alive: alive(notesPid), beat, daemonUp, err: np.err.slice(0, 200) }));
  const sbLine = (bundle, id) => JSON.stringify({ msg: `Nov 24 13:11:17 iPhone-8 SpringBoard(UserNotificationsServer)[33] <Notice>: [${bundle}] Saving notification ${id}: YES [ hasAlertContent: YES, shouldPresentAlert: YES settingsShouldSave: YES]` });
  const tBase = Date.now();
  const pollWaiting = runPy(COPY, ["notes-poll", "--since", "0", "--wait", "10"], P("proj-a"));
  await sleep(800);
  const tArrive = Date.now();
  appendFileSync(join(fake, `syslog-${A}`), `${JSON.stringify({ msg: "Nov 24 13:11:17 iPhone-8 SpringBoard(UserNotificationsServer)[33] <Notice>: [com.tencent.xin] Got effective section info [ hasResult: 1 ]" })}\n${sbLine("com.tencent.xin", "9E14-C1E4")}\n`);
  np = await pollWaiting;
  nj = pollJson(np);
  const beatE = JSON.parse(readFileSync(join(dirOf(), "notes-daemon.json"), "utf8"));
  const g0 = nj?.arrivals?.[0]?.n ?? -1; // a new arrivals file numbers from the clock (ms): a rebuilt file never reuses a number
  check("S46e notes-poll --wait: the first log line makes the stream up and writes a gap line (gap: notifications before it have no arrival; a new file numbers from the clock in ms); an arrival written meanwhile comes back at once (the next n, bundle, id); the other SpringBoard line is no arrival; the daemon is not started again",
    np.code === 0 && nj?.arrivals?.length === 2 && g0 > tBase - 60000 && g0 <= Date.now() + 1 && nj.arrivals[0].gap === true && nj.arrivals[0].bundle === "" && nj.arrivals[1].n === g0 + 1 && nj.arrivals[1].gap === undefined && nj.arrivals[1].bundle === "com.tencent.xin" && nj.arrivals[1].id === "9E14-C1E4" && nj.next === g0 + 1 && nj.started === false && beatE.stream === "up" && Date.now() - tArrive < 5000, np.out.slice(0, 300));
  appendFileSync(join(fake, `syslog-${A}`), `${sbLine("com.apple.MobileSMS", "8E33-B2A3")}\n`);
  await waitUntil(() => readFileSync(join(dirOf(), "arrivals.jsonl"), "utf8").includes("8E33-B2A3"), 5000);
  const [n1, n2, n3] = [g0 + 1, g0 + 2, g0 + 3].map(String);
  const after1 = pollJson(await runPy(COPY, ["notes-poll", "--since", n1, "--wait", "0"], P("proj-a")));
  const after2 = pollJson(await runPy(COPY, ["notes-poll", "--since", n2, "--wait", "0"], P("proj-a")));
  check("S46f --since (the WeChat arrival) ⇒ only the SMS arrival (the next n, no second gap line while the stream stays up); --since that ⇒ nothing, next stays", after1?.arrivals?.map((x) => x.n).join() === n2 && after1.arrivals[0].bundle === "com.apple.MobileSMS" && after1.next === g0 + 2 && after2?.arrivals?.length === 0 && after2.next === g0 + 2, JSON.stringify({ after1, after2 }));
  const termed = runPy(COPY, ["notes-poll", "--since", n2, "--wait", "20"], P("proj-a"));
  await sleep(700);
  const tTerm = Date.now();
  spawnSync("pkill", ["-TERM", "-f", `${COPY} notes-poll --since ${n2} --wait 20`]);
  np = await termed;
  check("S46g SIGTERM ends a waiting notes-poll at once (Studio stops it when a seat needs the host): it still prints its JSON", np.code === 0 && pollJson(np)?.next === g0 + 2 && Date.now() - tTerm < 3000, `${np.code} ${np.out.slice(0, 120)} ${Date.now() - tTerm}ms`);
  np = await runPy(COPY, ["notes-poll", "--since", "-1"], P("proj-b"));
  check("S46h another project's job cannot poll this phone's arrivals: exit 1, nothing on stdout", np.code === 1 && np.out === "" && /proj-a/.test(np.err), np.err.slice(0, 200));
  // the log stream ends (cable out, go-ios fails): the poll says stream down; the daemon starts it again after 5 s
  spawnSync("pkill", ["-f", `syslog-${A}`]);
  await sleep(700);
  const downPoll = pollJson(await runPy(COPY, ["notes-poll", "--since", n2, "--wait", "0"], P("proj-a")));
  // the daemon starts the stream again after 5 s; it is up (and writes a gap line) when a log line comes
  const restarted = await waitUntil(() => running(`syslog-${A}`), 12000);
  const stillDown = pollJson(await runPy(COPY, ["notes-poll", "--since", n2, "--wait", "0"], P("proj-a")));
  await sleep(300);
  appendFileSync(join(fake, `syslog-${A}`), `${JSON.stringify({ msg: "Nov 24 13:12:00 iPhone-8 kernel[0] <Notice>: something" })}\n`);
  let upPoll = null;
  const backUp = await waitUntil(async () => (upPoll = pollJson(await runPy(COPY, ["notes-poll", "--since", n2, "--wait", "0"], P("proj-a"))))?.stream === "up", 8000);
  check("S46j the phone's log stream ends ⇒ notes-poll reports stream down (Studio then reads Notification Center on a timer); the daemon starts the stream again: still down until a line comes, then up with one gap line (the next n: notifications saved meanwhile have no arrival)",
    downPoll?.stream === "down" && restarted && stillDown?.stream === "down" && stillDown.arrivals.length === 0 && backUp && upPoll?.arrivals?.length === 1 && upPoll.arrivals[0].n === g0 + 3 && upPoll.arrivals[0].gap === true,
    JSON.stringify({ downPoll, stillDown, upPoll }));
  // arrivals.top: an arrivals file restored from an old copy does not make the numbers go back
  const topBefore = Number(readFileSync(join(dirOf(), "arrivals.top"), "utf8"));
  killGroup(pidOf("notes"));
  await waitUntil(() => !running(`syslog-${A}`), 5000);
  writeFileSync(join(dirOf(), "arrivals.jsonl"), `${JSON.stringify({ n: g0 + 1, bundle: "com.tencent.xin", id: "OLD", at: 1 })}\n`);
  await runPy(COPY, ["notes-poll", "--since", "-1", "--wait", "0"], P("proj-a"));
  await waitUntil(() => running(`syslog-${A}`), 5000);
  await sleep(300);
  appendFileSync(join(fake, `syslog-${A}`), `${JSON.stringify({ msg: "Nov 24 13:13:00 iPhone-8 kernel[0] <Notice>: again" })}\n`);
  await waitUntil(() => readFileSync(join(dirOf(), "arrivals.jsonl"), "utf8").includes('"gap"'), 5000);
  const restoredLast = (() => { try { return JSON.parse(readFileSync(join(dirOf(), "arrivals.jsonl"), "utf8").trim().split("\n").at(-1)); } catch { return null; } })();
  check("S46r arrivals.top keeps the highest number ever written: after the arrivals file is restored from an old copy, the daemon goes on above it (the gap line is top + 1, not the old file's next number)",
    topBefore === g0 + 3 && restoredLast?.gap === true && restoredLast.n === topBefore + 1 && Number(readFileSync(join(dirOf(), "arrivals.top"), "utf8")) === topBefore + 1,
    JSON.stringify({ topBefore, g0, restoredLast }));
  // the arrivals file is replaced under a running daemon: before the next arrival it writes a gap line (arrivals are missing)
  writeFileSync(join(dirOf(), "arrivals.jsonl"), `${JSON.stringify({ n: g0 + 1, bundle: "com.tencent.xin", id: "OLD", at: 1 })}\n`);
  appendFileSync(join(fake, `syslog-${A}`), `${sbLine("com.apple.MobileSMS", "7A11-C2D3")}\n`);
  await waitUntil(() => readFileSync(join(dirOf(), "arrivals.jsonl"), "utf8").includes("7A11-C2D3"), 5000);
  const replaced = readFileSync(join(dirOf(), "arrivals.jsonl"), "utf8").trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } });
  check("S46s the arrivals file is replaced under a running daemon (it no longer ends at the last number written) ⇒ before the next arrival a gap line, then the arrival, both above arrivals.top",
    replaced.length === 3 && replaced[1]?.gap === true && replaced[1].n === topBefore + 2 && replaced[2]?.id === "7A11-C2D3" && replaced[2].n === topBefore + 3 && Number(readFileSync(join(dirOf(), "arrivals.top"), "utf8")) === topBefore + 3,
    JSON.stringify(replaced));
  // the lease: a daemon that no poll renews ends by itself (GENKIAI_IPHONE_NOTE_LEASE = 2 s here; 30 minutes on a host)
  killGroup(pidOf("notes"));
  await waitUntil(() => !running(`syslog-${A}`), 5000);
  await runPy(COPY, ["notes-poll", "--since", "-1", "--wait", "0"], { ...P("proj-a"), GENKIAI_IPHONE_NOTE_LEASE: "2" });
  const leased = pidOf("notes");
  const ended = await waitUntil(() => !alive(leased), 10000);
  check("S46k no poll renews the lease ⇒ the notes daemon ends by itself (a revoked pairing leaves nothing reading the phone's log)", leased > 0 && ended && !running(`syslog-${A}`), String(leased));
  await runPy(COPY, ["notes-poll", "--since", "-1", "--wait", "0"], P("proj-a")); // a daemon for the down cells below
  const parsed = spawnSync("python3", ["-c", `import json, sys; sys.path.insert(0, ${JSON.stringify(dirname(COPY))}); import iphone; print(json.dumps([iphone.note_parts(x) for x in sys.argv[1:]], ensure_ascii=False))`,
    "微信, 现在, Meng, GenkiAI测试 7391", "信息, 已分组, 周五 10:49, 10086, 账单, 请查收", "屏幕使用时间, 星期一, 每周报告"], { encoding: "utf8" });
  const parts = (() => { try { return JSON.parse(parsed.stdout); } catch { return []; } })();
  check("S46i note_parts: App / when / title / body; a grouped stack is marked and the body keeps its ', '; a label with three parts has no title",
    parts[0]?.app === "微信" && parts[0].when === "现在" && parts[0].title === "Meng" && parts[0].body === "GenkiAI测试 7391" && parts[1]?.grouped === true && parts[1].when === "周五 10:49" && parts[1].title === "10086" && parts[1].body === "账单, 请查收" && parts[2]?.title === "" && parts[2].body === "每周报告",
    parsed.stdout.slice(0, 300) + parsed.stderr.slice(0, 200));
  // note_key is Studio's keyOf (phone-notes.ts): sha256 of "app\ntitle\nbody", base64url, 32 characters
  const keyLabels = ["微信, 现在, Meng, GenkiAI测试 7391", "信息, 已分组, 周五 10:49, 10086, 账单, 请查收"];
  const keyed = spawnSync("python3", ["-c", `import json, sys; sys.path.insert(0, ${JSON.stringify(dirname(COPY))}); import iphone
out = {"keys": [iphone.note_key(x) for x in sys.argv[1:]], "ok": iphone.clear_arg("A" * 32 + ":2," + "b" * 32 + ":1," + "A" * 32 + ":1"), "empty": iphone.clear_arg(""), "bad": []}
for v in ["A" * 31 + ":1", "A" * 32 + ":0", "A" * 32 + ":x", "A" * 32 + ":1;rm", ",".join("%032d:1" % i for i in range(41))]:
    try:
        iphone.clear_arg(v)
        out["bad"].append("accepted")
    except iphone.Fail:
        out["bad"].append("refused")
print(json.dumps(out))`, ...keyLabels], { encoding: "utf8" });
  const kj = (() => { try { return JSON.parse(keyed.stdout); } catch { return null; } })();
  const nodeKey = (app, title, body) => createHash("sha256").update(`${app}\n${title}\n${body}`, "utf8").digest("base64url").slice(0, 32);
  // Studio sends --clear=KEY:N: a key that starts with "-" must reach clear_arg, not be taken for an option
  const dashKey = `-${"a".repeat(31)}`;
  const dashRun = await runPy(COPY, ["notes", `--clear=${dashKey}:1`, "--after=0", "--udid", "0000-not-attached"], P("proj-a"));
  const badRun = await runPy(COPY, ["notes", "--clear=short:1", "--udid", "0000-not-attached"], P("proj-a"));
  check("S46m notes --clear=KEY:N takes a key that starts with \"-\" (it reaches the phone check, no argparse error); a bad key fails on --clear before the phone is touched",
    dashRun.code !== 0 && !/expected one argument|--clear takes|unrecognized/.test(dashRun.err) && badRun.code !== 0 && /--clear takes/.test(badRun.err),
    `${dashRun.code} ${dashRun.err.slice(0, 200)} | ${badRun.code} ${badRun.err.slice(0, 200)}`);
  // Studio sends the keys in the job file clear.txt (--clear-file): keys on a command line are visible to other users (ps)
  writeFileSync(join(work, "clear.txt"), `${dashKey}:1\n`);
  const fileRun = await runPy(COPY, ["notes", "--clear-file=clear.txt", "--after=0", "--udid", "0000-not-attached"], P("proj-a"));
  writeFileSync(join(work, "clear-bad.txt"), "short:1");
  const fileBad = await runPy(COPY, ["notes", "--clear-file=clear-bad.txt", "--after=0", "--udid", "0000-not-attached"], P("proj-a"));
  const fileBoth = await runPy(COPY, ["notes", `--clear=${dashKey}:1`, "--clear-file=clear.txt", "--after=0", "--udid", "0000-not-attached"], P("proj-a"));
  const fileGone = await runPy(COPY, ["notes", "--clear-file=nothing.txt", "--after=0", "--udid", "0000-not-attached"], P("proj-a"));
  const fileOut = await runPy(COPY, ["notes", "--clear-file=../clear.txt", "--after=0", "--udid", "0000-not-attached"], P("proj-a"));
  check("S46n notes --clear-file=NAME reads KEY:N,... from a file in the job's directory (a key with \"-\" reaches the phone check); bad content, both forms, a missing file, a name outside the directory fail before the phone is touched",
    fileRun.code !== 0 && !/--clear takes|--clear-file|unrecognized/.test(fileRun.err) && /--clear takes/.test(fileBad.err) && /not both/.test(fileBoth.err) && /cannot read --clear-file/.test(fileGone.err) && /inside the working directory/.test(fileOut.err),
    [fileRun, fileBad, fileBoth, fileGone, fileOut].map((x) => `${x.code} ${x.err.trim().split("\n").at(-1)?.slice(0, 120)}`).join(" | "));
  // newer_arrival: a removal goes on only while the arrivals file ends at Studio's number (--after)
  const na = spawnSync("python3", ["-c", `import json, os, sys, tempfile; sys.path.insert(0, ${JSON.stringify(dirname(COPY))}); import iphone
d = tempfile.mkdtemp(); p = os.path.join(d, "arrivals.jsonl")
iphone.arrivals_path = lambda u: p
tp = os.path.join(d, "arrivals.top")
iphone.arrivals_top_path = lambda u: tp
def w(lines):
    with open(p, "w") as f:
        f.write("".join(json.dumps(x) + "\\n" for x in lines))
out = {}
w([{"n": 5, "bundle": "x"}]); out["same"] = iphone.newer_arrival("u", 5)
w([{"n": 5, "bundle": "x"}, {"n": 6, "bundle": "x"}]); out["newer"] = iphone.newer_arrival("u", 5)
w([{"n": 5, "bundle": "x"}, {"n": 6, "gap": True}]); out["gap"] = iphone.newer_arrival("u", 5)
w([{"n": 1, "bundle": "x"}]); out["back"] = iphone.newer_arrival("u", 5)
os.remove(p); out["gone"] = iphone.newer_arrival("u", 5); out["gone0"] = iphone.newer_arrival("u", 0)
w([{"n": 5, "bundle": "x"}])
with open(tp, "w") as f:
    f.write("6")
out["behind"] = iphone.newer_arrival("u", 5)
with open(tp, "w") as f:
    f.write("5")
out["level"] = iphone.newer_arrival("u", 5)
w([{"n": 3, "bundle": "x"}])
out["stale"] = iphone.newer_arrival("u", 5)
print(json.dumps(out))`], { encoding: "utf8" });
  const naj = (() => { try { return JSON.parse(na.stdout); } catch { return null; } })();
  check("S46o newer_arrival: the file ends at --after ⇒ go on; a newer arrival, a gap line, numbers that went back (the file was made again), a removed file, a file that trails arrivals.top (restored under the daemon), a file that ends below --after while arrivals.top is level ⇒ stop",
    naj?.same === false && naj.newer === true && naj.gap === true && naj.back === true && naj.gone === true && naj.gone0 === false && naj.behind === true && naj.level === false && naj.stale === true, na.stdout.slice(0, 200) + na.stderr.slice(0, 300));
  // do_notes against a stand-in Notification Center (notes-sim.py): lists, scrolls, half swipes and Clear taps by position
  const sim = spawnSync("python3", [join(HERE, "notes-sim.py"), HERE], { encoding: "utf8", timeout: 60000 });
  const simOf = Object.fromEntries(sim.stdout.trim().split("\n").map((l) => { try { const j = JSON.parse(l); return [j.case, j]; } catch { return ["?", null]; } }));
  const sm = (c) => simOf[c] ?? {};
  check("S46p notes on a list longer than a page: a missed removal or a new arrival on the second page opens the list at its top ⇒ the read is not complete (cards below were not counted); a removal that works goes on to the end (complete, 9 left); a miss on the first page counts from the top again (complete); a Clear tap after a scroll that closes the list but leaves the card ⇒ not confirmed (the top of the list proves nothing), not complete; on the first page the reopened list still shows it (not confirmed, complete)",
    sm("miss-scrolled").complete === false && sm("arrive-scrolled").complete === false && sm("arrive-scrolled").arrivedDuring === true && sm("clear-scrolled").complete === true && sm("clear-scrolled").cells?.length === 9 && sm("miss-first").complete === true && sm("miss-first").cells?.join() === "A,B,C"
      && sm("closed-scrolled").complete === false && Object.keys(sm("closed-scrolled").cleared ?? { x: 1 }).length === 0 && sm("closed-scrolled").left?.includes("F") && sm("closed-first").complete === true && Object.keys(sm("closed-first").cleared ?? { x: 1 }).length === 0 && sm("closed-first").left?.join() === "A,B,C",
    sim.stdout.slice(0, 600) + sim.stderr.slice(0, 300));
  check("S46q notes removal guards: the target taken back before the swipe ⇒ the card that moved into its frame gets no tap (missed, C stays); an alert after the swipe ⇒ no tap, interrupted; a read that fails after a confirmed removal still reports it (progress); seenArrivals stop at a gap line",
    sm("withdrawn").clearTaps === 0 && sm("withdrawn").left?.join() === "A,C,D" && Object.keys(sm("withdrawn").clearMissed ?? {}).length === 1 && sm("alert").interrupted === true && sm("alert").clearTaps === 0 && sm("alert").left?.length === 4
      && /left the lock screen/.test(sm("fail-after").fail ?? "") && Object.values(sm("fail-after").progress ?? {}).join() === "1" && sm("seen-gap").seenN === 6 && sm("seen-gap").seenArrivals?.length === 1,
    JSON.stringify({ withdrawn: sm("withdrawn"), alert: sm("alert"), fail: sm("fail-after").progress, seen: sm("seen-gap").seenN }).slice(0, 600));
  check("S46l note_key = Studio's keyOf (app / title / body as notes prints them); --clear takes KEY:N,... (copies of one key add up) and refuses a short key, N 0, N not a number, anything after N, more than 40 keys",
    kj?.keys?.[0] === nodeKey("微信", "Meng", "GenkiAI测试 7391") && kj?.keys?.[1] === nodeKey("信息", "10086", "账单, 请查收") && kj.ok?.["A".repeat(32)] === 3 && kj.ok?.["b".repeat(32)] === 1 && Object.keys(kj.empty ?? { x: 1 }).length === 0 && kj.bad.every((x) => x === "refused"),
    keyed.stdout.slice(0, 300) + keyed.stderr.slice(0, 300));

  // ── down
  const pids = ["watch", "runwda", "notes"].map((x) => pidOf(x));
  r = await runPy(COPY, ["down"], P("proj-a"));
  const allGone = await waitUntil(() => pids.every((p) => !alive(p)), 8000);
  check("S47 down: exit 0; the watcher, the notes daemon and WDA are gone; health down; the binding stays", r.code === 0 && allGone && state().health === "down" && state().stopped === true && !wdaA.up() && config()?.phones?.[A]?.[0] === `proj-a @ ${STUDIO}`, JSON.stringify(pids.map(alive)));
  await sleep(1500);
  r = await ipc("tap", "0.5", "0.5");
  const pollAfterDown = await runPy(COPY, ["notes-poll", "--since", "-1"], P("proj-a"));
  await sleep(500);
  check("S47b after down a notes-poll does not start the notes daemon again: exit 1, says the phone was stopped", pollAfterDown.code === 1 && /stopped with `down`/.test(pollAfterDown.err) && !alive(pidOf("notes")) && !running(`syslog-${A}`), pollAfterDown.err.slice(0, 200));
  check("S48 after down nothing starts WDA again, and a verb says to run up", !wdaA.up() && pids.every((p) => !alive(p)) && r.code === 1 && /run `up` first/.test(r.err) && !wdaA.up(), r.err.trim());
  const liveDown = startLive([], P("proj-a"));
  await Promise.race([liveDown.done, sleep(10000)]);
  check("L15 live after down: WDA is not started again; one S error that says to set the phone up first, exit 1", liveDown.code === 1 && /WDA is not running on this phone — set the phone up first/.test(liveDown.statuses()[0]?.reason ?? "") && !wdaA.up(), JSON.stringify(liveDown.statuses()));
  r = await runPy(COPY, ["down", "--release"], P("proj-a"));
  check("S49 down --release unbinds the phone and frees the machine for another phone", r.code === 0 && config() === null && !("udid" in state()) && /not bound to a project any more/.test(r.out));
  const one = { GENKIAI_PROJECT_ID: "main", GENKIAI_ASSIST_BASE: "https://one.example" }, two = { GENKIAI_PROJECT_ID: "main", GENKIAI_ASSIST_BASE: "https://two.example/" };
  r = await runPy(COPY, ["up"], one);
  n = touches(wdaA);
  const sameStudio = await runPy(COPY, ["tap", "0.5", "0.5"], one);
  const otherStudio = await runPy(COPY, ["tap", "0.5", "0.5"], two);
  check("S49a a project id is taken together with its Studio: the same id in another Studio is another project and is refused",
    r.code === 0 && config()?.phones?.[A]?.[0] === "main @ https://one.example" && sameStudio.code === 0 && otherStudio.code === 1 && /belongs to project main @ https:\/\/one\.example, not to main @ https:\/\/two\.example/.test(otherStudio.err) && touches(wdaA) === n + 1, otherStudio.err.trim());
  // a verb that waited for the lock while `down` ran must not start WDA again
  const downInside = spawn("python3", ["-c", `import sys, time; sys.path.insert(0, ${JSON.stringify(join(home, "run"))}); import iphone\nwith iphone.locked("wda", "${A}"):\n    print("held", flush=True)\n    time.sleep(2)\n    iphone.main(["down"])`], { env: { ...env, ...one }, cwd: work, stdio: ["ignore", "pipe", "pipe"] });
  const downDone = new Promise((res) => downInside.on("close", res));
  let downOut = ""; downInside.stdout.on("data", (d) => (downOut += d));
  await waitUntil(() => downOut.includes("held"), 5000);
  const waiting = runPy(COPY, ["tap", "0.5", "0.5"], one); // reads the state while WDA is still up, then waits for the lock
  await Promise.race([downDone, sleep(15000)]);
  const late = await waiting;
  await sleep(1000);
  check("S49c a verb that waited for the lock while down ran sees the stop: it fails with 'run up' and does not start WDA again", late.code === 1 && /run `up` first/.test(late.err) && !wdaA.up() && !alive(pidOf("runwda")) && state().stopped === true, late.err.trim());
  r = await runPy(COPY, ["down", "--release"], one);
  mux.devices = [{ udid: A, type: "Network" }];
  r = await runPy(COPY, ["up"], P("proj-c"));
  const absent = r.code === 1 && /attached to this machine by USB/.test(r.err) && config() === null;
  mux.devices = [{ udid: A, type: "USB" }];
  writeFileSync(join(fake, "runwda-dies"), "");
  r = await runPy(COPY, ["up"], P("proj-c"));
  rmSync(join(fake, "runwda-dies"));
  const noStart = r.code === 1 && /WDA did not start/.test(r.err) && config() === null;
  rmSync(COPY, { force: true });
  mkdirSync(COPY); // the watcher cannot be installed: the failure comes after the binding was written
  r = await runPy(SCRIPT, ["up"], P("proj-c"));
  rmSync(COPY, { recursive: true });
  check("S49b up binds nothing when the phone is not on the cable or WDA does not start; when a later step fails, the binding it wrote is taken back, WDA is stopped and the state says down, not ok",
    absent && noStart && r.code === 1 && /cannot start the watcher/.test(r.err) && config() === null && !wdaA.up() && !alive(pidOf("runwda")) && state().health === "down" && /the start failed/.test(state().reason), JSON.stringify([absent, noStart, r.err.trim(), config(), state().health]));
  r = await ip("up"); // the controller copy is back for the cells that follow
  await ipc("down", "--release");

  // ── up that cannot work
  writeFileSync(join(fake, "image-fails"), "");
  r = await ip("up");
  check("S50 the image does not mount ⇒ exit 1, go-ios's reason and the Developer Mode hint, nothing left running", r.code === 1 && /developer disk image did not mount: mount failed — developer mode is off/.test(r.err) && /Developer Mode/.test(r.err) && !wdaA.up() && !alive(pidOf("watch")), r.err.trim());
  rmSync(join(fake, "image-fails"));
  writeFileSync(join(fake, "runwda-dies"), "");
  r = await ip("up");
  rmSync(join(fake, "runwda-dies"));
  check("S51 WDA does not start ⇒ exit 1, nothing left running, no watcher", r.code === 1 && /WDA did not start on the phone/.test(r.err) && !alive(pidOf("runwda")) && !alive(pidOf("watch")), r.err.trim());
  wdaA.failNext = "/session";
  r = await ip("up");
  check("S52 WDA starts but the first session fails ⇒ exit 1 and WDA is stopped again: it never runs without its watcher", r.code === 1 && /WDA: invalid argument/.test(r.err) && !wdaA.up() && !alive(pidOf("runwda")) && !alive(pidOf("watch")) && !("runwdaUdid" in state()), r.err.trim());
  rmSync(COPY, { force: true });
  mkdirSync(COPY); // the watcher's copy cannot be written
  r = await ip("up");
  rmSync(COPY, { recursive: true });
  check("S52b the watcher cannot be started ⇒ exit 1 with the reason, and the WDA this call started is stopped again", r.code === 1 && /cannot start the watcher/.test(r.err) && !wdaA.up() && !alive(pidOf("runwda")) && !alive(pidOf("watch")), r.err.trim());
  writeApp("sig-2-renewed", "an old build without the loopback switch");
  clearCalls();
  r = await ip("up");
  check("S53 a WDA build that cannot bind to the phone's loopback is never started, and a first start that fails leaves no phone set up", r.code === 1 && /cannot keep its servers on the phone's loopback/.test(r.err) && !calls().includes("ios runwda") && !wdaA.up() && !state().udid, r.err.trim());
  writeApp("sig-2-renewed");
  r = await ip("up");
  const okWatch = pidOf("watch"), okRun = pidOf("runwda");
  writeApp("sig-4-bad", "a replacement that cannot bind to loopback");
  const badSwap = await ip("up");
  writeApp("sig-2-renewed");
  check("S53b the app on the machine is replaced by one that is refused ⇒ up fails and the phone that runs keeps its WDA and its watcher", r.code === 0 && badSwap.code === 1 && /cannot keep its servers/.test(badSwap.err) && pidOf("watch") === okWatch && alive(okWatch) && pidOf("runwda") === okRun && alive(okRun) && wdaA.up() && state().udid === A && state().stopped === false, badSwap.err.trim());
  await ip("up"); // the right app again: installed over the phone's copy
  await ipc("down", "--release");

  {
    // ── an `up` that is killed before it wrote the binding
    wdaA.holdNext = "/session";
    const cut = spawn("python3", [COPY, "up"], { env: { ...env, ...P("proj-c") }, cwd: work, stdio: "ignore" });
    const heldIt = await waitUntil(() => wdaA.held);
    const mid = { setupBy: state().setupBy, udid: state().udid, bound: config() };
    cut.kill("SIGKILL");
    await new Promise((res) => cut.on("close", res));
    wdaA.release();
    const leftRun = pidOf("runwda");
    const otherDown = await runPy(COPY, ["down", "--release"], P("proj-b"));
    const stillUp = wdaA.up() && alive(leftRun) && state().udid === A;
    const ownDown = await runPy(COPY, ["down", "--release"], P("proj-c"));
    check("S53c an `up` that is killed before it wrote the binding: another project cannot stop the phone; the project that started it can, and the machine is free again",
      heldIt && mid.setupBy === `proj-c @ ${STUDIO}` && mid.udid === A && mid.bound === null && otherDown.code === 1 && /not bound to a project yet/.test(otherDown.err) && stillUp
        && ownDown.code === 0 && !wdaA.up() && !alive(leftRun) && !("udid" in state()) && !("setupBy" in state()) && config() === null,
      JSON.stringify([heldIt, mid, otherDown.code, otherDown.err.trim(), stillUp, ownDown.code, ownDown.err.trim(), state()]));
    r = await runPy(COPY, ["up"], P("proj-c"));
    check("S53c2 an `up` that finishes leaves no setupBy: the binding says whose phone it is", r.code === 0 && !("setupBy" in state()) && config()?.phones?.[A]?.[0] === `proj-c @ ${STUDIO}`, r.err.trim() + JSON.stringify(state()));
    await runPy(COPY, ["down", "--release"], P("proj-c"));

    // ── the pid of a process that was started cannot be written
    rmSync(join(dirOf(), "runwda.pid"), { force: true });
    mkdirSync(join(dirOf(), "runwda.pid"));
    r = await ip("up"); // the process is started first and its pid is written after: the write fails, the process is there
    rmSync(join(dirOf(), "runwda.pid"), { recursive: true });
    check("S53d the pid of the WDA that was started cannot be written ⇒ exit 1 and that WDA is stopped at once: nothing runs that `down` cannot find",
      r.code === 1 && /runwda\.pid/.test(r.err) && !running(`${join(home, "bin", "ios")} runwda`) && !wdaA.up() && !state().udid, r.err.trim());
    r = await ip("up");
    killGroup(pidOf("watch"));
    await waitUntil(() => !running(`${COPY} --udid`));
    rmSync(join(dirOf(), "watch.pid"), { force: true });
    mkdirSync(join(dirOf(), "watch.pid")); // the next watcher's pid cannot be written
    const noWatch = await ip("up"); // the WDA that runs is used again; only the watcher is replaced
    rmSync(join(dirOf(), "watch.pid"), { recursive: true });
    st = JSON.parse((await ipc("status")).out);
    check("S53e up on a phone that runs, and the watcher cannot be started ⇒ exit 1, WDA is stopped, no watcher is left, and the state says down, not ok",
      r.code === 0 && noWatch.code === 1 && /cannot start the watcher/.test(noWatch.err) && !wdaA.up() && !running(`${COPY} --udid`) && state().health === "down"
        && /watcher could not be started/.test(state().reason) && st.health === "down" && st.wda === "down" && st.watcher === "stopped",
      noWatch.err.trim() + JSON.stringify([state().health, state().reason, st.wda, st.watcher]));
    await ipc("down", "--release");

    // ── a failed start is undone to the end, also when the note about a failed step cannot be written
    const undo = spawnSync("python3", ["-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("iphone", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls = []
class NoPhone:
    def __init__(self, u): pass
    def ready(self, t): return False
    def session(self): raise m.Fail("the first failure")
def bad_stop(u, name, *markers):
    calls.append("stop " + name)
    raise OSError("this step of the undo fails")
m.usb_udids = lambda: ["UDID0001"]
m.Phone = NoPhone
m.wda_checked = lambda: "b"
m.start_wda = lambda u, b: calls.append("start")
m.stop = bad_stop
sys.stderr = None  # what Python has when the job's stderr is closed
try:
    m.bring_up("UDID0001")
    print("no error")
except m.Fail as e:
    print(json.dumps({"raised": str(e), "calls": calls, "health": m.read_state("UDID0001").get("health"), "udid": m.read_state("UDID0001").get("udid")}))
except BaseException as e:
    print(json.dumps({"masked": type(e).__name__ + ": " + str(e), "calls": calls}))
  `, SCRIPT], { env, cwd: work, encoding: "utf8" });
    let undone = {};
    try { undone = JSON.parse(undo.stdout); } catch { /* reported below */ }
    check("S53f the undo of a failed start goes to its end when a step fails and stderr is closed: every step runs, the state says down, and the first failure is the one raised",
      undone.raised === "the first failure" && JSON.stringify(undone.calls) === JSON.stringify(["start", "stop watch", "stop runwda"]) && undone.health === "down" && !undone.udid,
      (undo.stdout + undo.stderr).trim().slice(0, 400));
  }

  // ── the layout of one phone per machine (before several phones) moves to run/<udid>/; a phone that runs keeps running
  const fpKept = state().wdaFingerprint;
  rmSync(dirOf(A), { recursive: true, force: true });
  const layoutRun = spawn(join(home, "bin", "ios"), ["runwda", `--bundleid=${BUNDLE}`, "--env=USE_IP=127.0.0.1", `--udid=${A}`], { cwd: work, stdio: "ignore", detached: true });
  layoutRun.unref();
  strays.push(layoutRun.pid);
  await waitUntil(() => wdaA.up(), 5000);
  writeFileSync(COPY, "import time\ntime.sleep(600)\n"); // stands for the old file and its watcher
  const layoutWatch = spawn("python3", [COPY, "--udid", A, "watch"], { cwd: work, stdio: "ignore", detached: true });
  layoutWatch.unref();
  strays.push(layoutWatch.pid);
  writeFileSync(join(home, "run", "runwda.pid"), String(layoutRun.pid));
  writeFileSync(join(home, "run", "watch.pid"), String(layoutWatch.pid));
  writeFileSync(join(home, "run", "watch.log"), "2026-11-20 10:00:00 a line of the old watcher\n");
  writeFileSync(join(home, "run", "runwda.log"), "a line of the old runwda\n");
  writeFileSync(join(home, "run", "state.json"), JSON.stringify({ udid: A, runwdaUdid: A, wdaUdid: A, wdaFingerprint: fpKept, stopped: false, health: "ok", reason: "", width: 375, height: 667, lastReboot: { [A]: 123 } }));
  await waitUntil(() => running(`${COPY} --udid ${A} watch`), 5000);
  clearCalls();
  r = await runPy(SCRIPT, ["status"], P("proj-x")); // any caller moves it: here a job of a project that does not own the phone
  await sleep(1500); // the new watcher must pass its own start (it runs without the job's project)
  const moved = state();
  check("G1 the old layout moves: run/state.json → run/<udid>/state.json with all it held; the old watcher is stopped; WDA is left running (its pid file moved); a watcher of the new file takes over and stays up; the copy under run/ is the new file",
    r.code === 0 && !existsSync(join(home, "run", "state.json")) && !existsSync(join(home, "run", "watch.pid")) && !existsSync(join(home, "run", "runwda.pid")) && moved.udid === A && moved.lastReboot?.[A] === 123 && moved.wdaFingerprint === fpKept && !("wdaUdid" in moved) && moved.health === "ok"
      && !alive(layoutWatch.pid) && pidOf("runwda") === layoutRun.pid && alive(layoutRun.pid) && wdaA.up() && pidOf("watch") !== layoutWatch.pid && alive(pidOf("watch")) && running(`${COPY} --udid ${A} watch`) && readFileSync(COPY).equals(readFileSync(SCRIPT))
      && watchLog().includes("a line of the old watcher") && watchLog().includes("moved to run/") && readFileSync(join(dirOf(), "runwda.log"), "utf8").includes("old runwda") && !calls().includes("ios runwda"),
    JSON.stringify([r.code, r.err.trim(), moved, alive(layoutWatch.pid), pidOf("runwda") === layoutRun.pid, alive(pidOf("watch")), running(`${COPY} --udid ${A} watch`)]).slice(0, 500));
  n = touches(wdaA);
  r = await ipc("tap", "0.5", "0.5");
  st = JSON.parse((await ipc("status")).out);
  check("G2 after the move verbs work on the same WDA (not started again); status shows the new watcher running and health ok", r.code === 0 && touches(wdaA) === n + 1 && pidOf("runwda") === layoutRun.pid && !calls().includes("ios runwda") && st.watcher === "running" && st.wda === "ready" && st.health === "ok", JSON.stringify([r.err.trim(), st.watcher, st.health]));
  r = await ipc("down", "--release");
  check("G2b down after the move stops the WDA that the old layout started", r.code === 0 && !alive(layoutRun.pid) && !wdaA.up(), r.err.trim());
  rmSync(dirOf(A), { recursive: true, force: true });
  writeFileSync(join(home, "run", "state.json"), JSON.stringify({ stopped: true, health: "down", reason: "stopped with `down`", wdaUdid: A, wdaFingerprint: fpKept }));
  r = await ipc("status");
  st = r.code === 0 ? JSON.parse(r.out) : {};
  check("G3 an old layout whose phone was released: the fingerprint moves to run/<udid>/, the phone is not set up, nothing is started", r.code === 0 && !existsSync(join(home, "run", "state.json")) && state().wdaFingerprint === fpKept && !("udid" in state()) && st.watcher === "stopped" && !wdaA.up() && !alive(pidOf("watch")), r.out.slice(0, 200) + r.err);
  writeFileSync(join(home, "run", "state.json"), JSON.stringify({ health: "down" }));
  r = await ipc("status");
  check("G3b an old state.json that names no phone is removed", r.code === 0 && !existsSync(join(home, "run", "state.json")), r.err.trim());

  // ── check: what the phone still needs, as one JSON object
  let c = await checkJson();
  check("C1 check --json by hand, phone not set up: exit 0; one JSON object on the last line with exactly ready, phone, binding, missing, message; the phone's name, model and iOS; binding none; not_set_up with an English sentence",
    c.code === 0 && !!c.j && Object.keys(c.j).sort().join() === "binding,message,missing,phone,ready" && c.j.ready === false && JSON.stringify(c.j.phone) === JSON.stringify({ udid: A, name: "Fake Phone", model: "iPhone10,1", ios: "16.7.16" })
      && c.j.binding === "none" && c.codes === "not_set_up" && /^Press Set up/.test(c.j.missing[0].text) && c.j.message === null, c.out + c.err);
  c = await checkJson(["--do", "setup"], P("proj-a"));
  check("C2 check --do setup from a job: up runs (the phone is bound to the project, WDA and the watcher run); then ready, binding this, nothing missing; up's own line is not on stdout",
    c.code === 0 && c.j?.ready === true && c.j.binding === "this" && c.codes === "" && c.j.phone?.udid === A && c.out.trim().split("\n").length === 1 && /^up: /m.test(c.err) && config()?.phones?.[A]?.[0] === `proj-a @ ${STUDIO}` && wdaA.up() && alive(pidOf("watch")), c.out + c.err);
  const otherCheck = await checkJson([], P("proj-b"));
  const otherNamed = await checkJson(["--udid", A], P("proj-b"));
  check("C3 check from another project (with or without --udid): binding other, phone null, bound_elsewhere only, not ready; no udid in the output",
    [otherCheck, otherNamed].every((x) => x.code === 0 && x.j?.binding === "other" && x.j.phone === null && x.codes === "bound_elsewhere" && x.j.ready === false && !x.out.includes(A)), otherCheck.out + otherNamed.out);
  c = await runPy(COPY, ["check"], P("proj-a"));
  check("C3b check without --json prints lines for a person", c.code === 0 && /^check: ready · Fake Phone \(iPhone10,1, iOS 16\.7\.16, /.test(c.out) && /binding this/.test(c.out), c.out + c.err);
  writeFileSync(join(fake, `devmode-off-${A}`), "");
  writeFileSync(join(fake, `passcode-${A}`), "");
  c = await checkJson([], P("proj-a"));
  rmSync(join(fake, `devmode-off-${A}`));
  rmSync(join(fake, `passcode-${A}`));
  check("C4 Developer Mode off and a passcode ⇒ developer_mode, then passcode (the order to fix them); ready is what WDA says", c.codes === "developer_mode,passcode" && c.j.ready === true && c.j.missing.every((m) => typeof m.text === "string" && m.text.endsWith(".")), c.out);
  c = await checkJson(["--do", "release"], P("proj-a"));
  check("C5 check --do release: down --release ran (WDA and the watcher stopped, the binding gone); binding none, not ready, not_set_up", c.code === 0 && c.j?.binding === "none" && c.j.ready === false && c.codes === "not_set_up" && config() === null && !wdaA.up() && !alive(pidOf("watch")), c.out + c.err);
  writeFileSync(join(fake, "runwda-dies"), "");
  c = await checkJson(["--do", "setup"], P("proj-a"));
  rmSync(join(fake, "runwda-dies"));
  check("C6 a setup that fails does not stop the check: exit 0, the failure in message, not ready, not_set_up, nothing bound", c.code === 0 && /WDA did not start on the phone/.test(c.j?.message ?? "") && c.j.ready === false && c.codes === "not_set_up" && config() === null, c.out + c.err);
  mux.untrusted.add(A);
  c = await checkJson();
  mux.untrusted.delete(A);
  writeFileSync(join(fake, "info-fails"), "");
  const noInfo = await checkJson();
  rmSync(join(fake, "info-fails"));
  check("C7 Trust not tapped (no pair record) ⇒ not_trusted, phone null; go-ios cannot read the phone ⇒ not_trusted with its reason in message",
    c.codes === "not_trusted" && c.j.phone === null && noInfo.codes === "not_trusted,not_set_up" && noInfo.j.phone === null && /lockdown refused/.test(noInfo.j.message ?? ""), c.out + noInfo.out);
  mux.devices = [{ udid: A, type: "Network" }];
  c = await checkJson();
  mux.devices = [{ udid: A, type: "USB" }, { udid: B, type: "USB" }];
  const twoPhones = await checkJson();
  const namedB = await checkJson(["--udid", B]);
  mux.devices = [{ udid: A, type: "USB" }];
  check("C8 no phone on the cable ⇒ no_phone; two phones, none set up or named ⇒ several_phones; --udid names one", c.codes === "no_phone" && c.j.phone === null && twoPhones.codes === "several_phones" && twoPhones.j.phone === null && namedB.j?.phone?.udid === B && namedB.codes === "not_set_up", c.out + twoPhones.out + namedB.out);
  renameSync(join(home, "bin", "ios"), join(home, "bin", "ios.off"));
  const noGo = await checkJson();
  renameSync(join(home, "bin", "ios.off"), join(home, "bin", "ios"));
  writeApp("sig-2-renewed", "an old build without the loopback switch");
  const oldApp = await checkJson();
  renameSync(APP, APP + ".off");
  const noApp = await checkJson();
  renameSync(APP + ".off", APP);
  writeApp("sig-2-renewed");
  check("C9 host software: go-ios missing ⇒ no_go_ios (with its path; the phone is still seen through usbmuxd); an old WDA ⇒ wda_old; no WDA app ⇒ no_wda",
    noGo.codes === "no_go_ios,not_set_up" && noGo.j.missing[0].text.includes("bin/ios") && noGo.j.phone === null && oldApp.codes === "wda_old,not_set_up" && noApp.codes === "no_wda,not_set_up", noGo.out + oldApp.out + noApp.out);
  c = await checkJson([], { GENKIAI_PROJECT_ID: "proj-a" });
  writeFileSync(configFile, "{not json");
  const brokenCheck = await checkJson([], P("proj-b"));
  rmSync(configFile);
  check("C10 a job without its Studio (old genkiai-assist), or a broken binding file ⇒ still exit 0 and the JSON, binding unknown, the reason in message, no phone",
    c.code === 0 && /does not say which Studio/.test(c.j?.message ?? "") && c.j.binding === "unknown" && brokenCheck.code === 0 && brokenCheck.j?.binding === "unknown" && /repair or remove it/.test(brokenCheck.j.message ?? "") && brokenCheck.j.phone === null, c.out + brokenCheck.out);

  // ── iOS 17: go-ios's tunnel comes before runwda (the fake go-ios stands for go-ios 1.3; the real tunnel is not verified here)
  writeFileSync(join(fake, `ios17-${A}`), "");
  writeFileSync(join(fake, "tunnel-list"), JSON.stringify([{ address: "fd00::1", rsdPort: 1234, udid: A, userspaceTun: true, userspaceTunPort: 60106 }]) + "\n");
  clearCalls();
  r = await ip("up");
  const tlog = calls();
  check("T1 up on an iOS 17 phone: `ios tunnel start --userspace` with its pair records under the home, before runwda; its pid and log under run/; WDA starts",
    r.code === 0 && tlog.includes(`ios tunnel start --userspace --pair-record-path=${join(home, "pair")}`) && tlog.indexOf("ios tunnel start") < tlog.indexOf("ios runwda") && alive(tunnelPid()) && wdaA.up() && existsSync(join(home, "run", "tunnel.log")),
    (r.err + tlog.split("\n").filter((l) => /tunnel|runwda/.test(l)).join(" | ")).slice(0, 400));
  clearCalls();
  const run17 = pidOf("runwda");
  process.kill(run17, "SIGTERM");
  await waitUntil(() => pidOf("runwda") !== run17 && alive(pidOf("runwda")) && wdaA.up() && state().health === "ok", 20000);
  check("T2 the watcher starts WDA again on the iOS 17 phone: the tunnel that runs is used, not started again", calls().includes("ios runwda") && !calls().includes("ios tunnel start") && calls().includes("ios tunnel ls") && alive(tunnelPid()), calls().split("\n").filter((l) => /tunnel|runwda/.test(l)).join(" | "));
  await ipc("down", "--release");
  killGroup(tunnelPid());
  await waitUntil(() => !alive(tunnelPid()), 5000);
  rmSync(join(fake, "tunnel-up"), { force: true }); // SIGKILL leaves the fake's file behind
  writeFileSync(join(fake, "tunnel-dies"), "");
  clearCalls();
  c = await checkJson(["--do", "setup"]);
  check("T3 the tunnel does not come up ⇒ setup fails with go-ios's reason and runwda is not started; check says not_set_up and ios17_tunnel, iOS 17.5",
    c.code === 0 && /needs go-ios's tunnel, and it did not come up: tunnel failed — no remote pairing/.test(c.j?.message ?? "") && c.codes === "not_set_up,ios17_tunnel" && c.j.phone?.ios === "17.5" && !calls().includes("ios runwda") && !wdaA.up(), c.out + c.err);
  rmSync(join(fake, "tunnel-dies"));
  clearCalls();
  c = await checkJson(["--do", "setup"]);
  check("T4 the cause is gone and Set up runs again (check --do setup) ⇒ the tunnel is started again, WDA runs, ready, nothing missing: the saved tunnel failure is gone",
    c.code === 0 && c.j?.ready === true && c.codes === "" && c.j.message === null && calls().includes("ios tunnel start") && alive(tunnelPid()) && wdaA.up() && !("tunnelError" in state()), c.out + c.err);
  r = await ipc("down"); // WDA stops, the tunnel stays
  writeFileSync(join(dirOf(), "state.json"), JSON.stringify({ ...state(), tunnelError: "iOS 17 or newer needs go-ios's tunnel, and it did not come up: an old failure" }));
  c = await checkJson();
  check("T5 a saved tunnel failure while the tunnel is up now: check does not report ios17_tunnel (it asks go-ios) and drops the saved failure", r.code === 0 && c.codes === "not_set_up" && !("tunnelError" in state()) && alive(tunnelPid()), c.out + JSON.stringify(state()));
  // one agent serves every iOS 17 phone: a phone without a tunnel never makes Set up restart it
  await ipc("down", "--release");
  writeFileSync(join(fake, `ios17-${B}`), "");
  mux.devices = [{ udid: A, type: "USB" }, { udid: B, type: "USB" }];
  writeFileSync(join(fake, "tunnel-list"), JSON.stringify([{ udid: B, address: "fd00::2", rsdPort: 1235 }]) + "\n"); // the agent has a tunnel to B only
  r = await ip("up", "--udid", B);
  const agent = tunnelPid();
  clearCalls();
  c = await checkJson(["--do", "setup", "--udid", A]);
  check("T6 two iOS 17 phones, the agent has a tunnel to B only: Set up of A does not restart the agent (same process, no `tunnel start` or `stopagent`); it fails with the replug hint and check lists ios17_tunnel; B's tunnel and WDA stay",
    r.code === 0 && wdaB.up() && c.code === 0 && c.j?.ready === false && c.codes === "not_set_up,ios17_tunnel" && /has no tunnel to this iPhone — unplug the iPhone, plug it in again and unlock it/.test(c.j.message ?? "")
      && tunnelPid() === agent && alive(agent) && !/tunnel start|stopagent/.test(calls()) && !calls().includes(`runwda --bundleid=${BUNDLE} --testrunnerbundleid=${BUNDLE} --xctestconfig=WebDriverAgentRunner.xctest --env=USE_IP=127.0.0.1 --udid=${A}`) && wdaB.up() && alive(pidOf("runwda", B)) && !wdaA.up(),
    JSON.stringify([r.err.trim(), c.j, tunnelPid() === agent, calls().split("\n").filter((l) => /tunnel/.test(l))]).slice(0, 500));
  writeFileSync(join(fake, "tunnel-list"), JSON.stringify([{ udid: B, address: "fd00::2", rsdPort: 1235 }, { udid: A, address: "fd00::1", rsdPort: 1234 }]) + "\n"); // the agent found A again (plugged in again)
  const after = await checkJson(["--udid", A]);
  c = await checkJson(["--do", "setup", "--udid", A]);
  check("T7 once the agent has A's tunnel (A plugged in again): check drops the old failure, and Set up of A works with the same agent; B was never interrupted",
    after.codes === "not_set_up" && c.j?.ready === true && c.codes === "" && wdaA.up() && tunnelPid() === agent && alive(agent) && wdaB.up() && pidOf("runwda", B) > 0 && alive(pidOf("runwda", B)), JSON.stringify([after.codes, c.j, tunnelPid() === agent]));
  await ipc("--udid", A, "down");
  writeFileSync(join(fake, "tunnel-mute"), ""); // the agent of ours runs but does not answer: it is broken
  clearCalls();
  tl = Date.now();
  c = await checkJson(["--do", "setup", "--udid", A]);
  check("T8 an agent of ours that runs but does not answer `tunnel ls` is broken: after a few seconds it is stopped and started again, and the phone is ready",
    c.code === 0 && c.j?.ready === true && c.codes === "" && !alive(agent) && alive(tunnelPid()) && tunnelPid() !== agent && calls().includes("ios tunnel start") && Date.now() - tl < 20000, JSON.stringify([c.j, alive(agent), Date.now() - tl]));
  await ipc("--udid", A, "down");
  await ipc("--udid", B, "down");
  writeFileSync(join(fake, "tunnel-list"), JSON.stringify([{ udid: B, address: "fd00::2", rsdPort: 1235 }]) + "\n"); // A has no tunnel now, B has
  const agent2 = tunnelPid();
  const slow = { GENKIAI_IPHONE_TUNNEL_WAIT: "8" };
  let aDone = false;
  const tA = Date.now();
  const upA = runPy(COPY, ["--udid", A, "up"], slow).then((x) => { aDone = true; return x; }); // waits 8 s for a tunnel that does not come
  await sleep(1500);
  const tB = Date.now();
  const upB = await runPy(COPY, ["--udid", B, "up"], slow);
  const tookB = Date.now() - tB, aDoneWhenB = aDone;
  const resA = await upA;
  const tookA = Date.now() - tA;
  check("T9 phone A waits for its tunnel (it does not come) while phone B, whose tunnel is there, starts WDA: B does not wait for A's wait (B is up in a few seconds while A still waits); A then fails with the replug hint; the agent is the same",
    upB.code === 0 && wdaB.up() && tookB < 5000 && !aDoneWhenB && resA.code === 1 && /has no tunnel to this iPhone/.test(resA.err) && tookA >= 8000 && !wdaA.up() && tunnelPid() === agent2 && alive(agent2),
    JSON.stringify([upB.code, upB.err.trim(), tookB, aDoneWhenB, resA.code, resA.err.trim(), tookA, tunnelPid() === agent2]).slice(0, 500));
  await ipc("--udid", B, "down", "--release");
  rmSync(join(fake, `ios17-${B}`), { force: true });
  mux.devices = [{ udid: A, type: "USB" }];
  await ipc("down", "--release");
  killGroup(tunnelPid());
  await waitUntil(() => !alive(tunnelPid()), 5000);
  for (const f of ["tunnel-dies", `ios17-${A}`, "tunnel-list", "tunnel-list-next", "tunnel-up", "tunnel-mute"]) rmSync(join(fake, f), { force: true });

  mux.devices = [{ udid: A, type: "USB" }, { udid: B, type: "USB" }];
  for (const u of [A, B]) rmSync(join(dirOf(u), "state.json"), { force: true });
  r = await ip("up");
  check("S54 two phones and none chosen ⇒ exit 1, asks for --udid", r.code === 1 && /several phones are attached — choose one with `up --udid <udid>`/.test(r.err), r.err.trim());
  r = await ip("--udid", A, "up", "--no-watch");
  check("S55 --udid picks the phone; --no-watch starts no watcher but installs the copy that the next commands use", r.code === 0 && state().udid === A && !alive(pidOf("watch")) && wdaA.up() && existsSync(COPY) && readFileSync(COPY).equals(readFileSync(SCRIPT)), r.err.trim());
  await ipc("down");
  mux.devices = [{ udid: A, type: "Network" }];
  rmSync(join(dirOf(A), "state.json"), { force: true });
  r = await ip("up");
  check("S56 a phone that is only on Wi-Fi is not a phone to drive ⇒ exit 1 with the cable / Trust hint", r.code === 1 && /no iPhone that this project may use is attached to this machine by USB/.test(r.err), r.err.trim());
  mux.devices = [{ udid: A, type: "USB" }];
  rmSync(join(home, "wda"), { recursive: true });
  r = await ip("up");
  check("S57 the signed WDA app is missing ⇒ exit 1, points at the host setup", r.code === 1 && /signed WDA app is missing/.test(r.err) && /host setup section/.test(r.err), r.err.trim());
  muxServer.close();
  rmSync(sockPath, { force: true });
  r = await ip("status");
  st = r.code === 0 ? JSON.parse(r.out) : {};
  check("S58 usbmuxd is gone ⇒ status still prints JSON, with the reason under errors", r.code === 0 && st.wda === "down" && /^usb: usbmuxd does not answer/.test(st.errors?.[0] ?? ""), r.out.slice(0, 200) + r.err);
}

try {
  await main();
} catch (e) {
  failed.push("crash");
  console.log(`❌ the smoke itself failed: ${e?.stack ?? e}`);
} finally {
  for (const u of [A, B]) for (const name of ["watch", "runwda", "notes"]) killGroup(pidOf(name, u));
  killGroup(tunnelPid());
  for (const pid of strays) killGroup(pid);
  for (const s of [wdaA.server, wdaB.server, mjA.server, mjB.server, muxServer]) { try { s.close(); s.closeAllConnections?.(); } catch { /* already closed */ } }
  if (process.env.IPHONE_SMOKE_KEEP) console.log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
console.log(`\n${failed.length ? "❌" : "✅"} iphone-smoke: ${pass}/${pass + failed.length} PASS${failed.length ? ` — failed: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
