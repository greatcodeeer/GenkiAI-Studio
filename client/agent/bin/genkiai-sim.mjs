#!/usr/bin/env node
/**
 * genkiai-sim — AI 调试环 CLI：驱动项目专属 iOS 模拟器（与 Preview 面板同一台设备/同一画面）。
 *
 * 设备会话经 Studio 网关 /internal/device-preview/*（仅回环）与人看平面收敛；
 * 交互动词透传 serve-sim CLI；观察动词（screenshot/log/crash）走 xcrun simctl。
 * 坐标一律归一化 0..1（左上原点）。零依赖，node >= 20。
 *
 * 远程 Xcode 主机模式：网关 ensure 响应携带 remote {target, addr, root, sshCmd} 时，
 * 所有 xcrun / serve-sim 调用经 ssh 在远端执行（截图回传、.app 推送自动处理）——
 * 动词语义与本地完全一致，打印的路径永远是本机可读路径。
 * ssh 选项与 server/src/preview/device/xcode-host.ts 的 SSH_BASE_OPTS 保持镜像。
 *
 * 环境：GENKIAI_PROJECT_ID / GENKIAI_STUDIO_PORT 由 Studio 注入；缺失时从 cwd 推导
 * （projects/<id>/ 路径段）+ 默认端口 9800，便于人工在项目终端里直接使用。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders } from "./internal-url.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
// W3：优先吃 Studio 注入的回连基址（pool 形态下是 `unix:<sock>`，容器里 loopback 不通）；
// 缺失时按端口拼 loopback —— 人工在项目终端里直接敲的场景。
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;

function projectId() {
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  if (m) return m[1];
  fail("cannot determine project id — set GENKIAI_PROJECT_ID or run from a projects/<id>/ directory");
}

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-sim: ${msg}\n`);
  process.exit(code);
}

function httpJson(method, path, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      { ...internalRequestOptions(BASE, path), method, headers: { ...seatTokenHeaders(), ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) }, timeout: 300_000 },
      (res) => {
        let buf = "";
        res.on("data", (d) => (buf += d));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch {
            /* keep raw */
          }
          if ((res.statusCode ?? 500) >= 400) {
            rejectPromise(new Error(json?.message ?? `HTTP ${res.statusCode}: ${buf.slice(0, 300)}`));
          } else {
            resolvePromise(json ?? buf);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("gateway timeout")));
    req.on("error", (e) => rejectPromise(new Error(`cannot reach Studio gateway at ${internalTargetLabel(BASE)}: ${e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function httpGetRaw(url, timeoutMs = 15_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let buf = "";
      res.on("data", (d) => (buf += d));
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body: buf }));
    });
    req.on("timeout", () => req.destroy(new Error("helper timeout")));
    req.on("error", rejectPromise);
  });
}

/** boot/attach 项目模拟器并返回 {session, baseUrl, remote}（与 Preview 面板共用同一会话）。 */
async function ensureSession() {
  return httpJson("POST", "/internal/device-preview/ensure", { projectId: projectId() });
}

// ── 远程 Xcode 主机（镜像 server 侧 xcode-host.ts 的 ssh 语义）────────────────

const SSH_OPTS = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=8",
  "-o", "ServerAliveInterval=15",
  "-o", "ControlMaster=auto",
  "-o", "ControlPath=/tmp/genkiai-xcode-ssh-%C",
  "-o", "ControlPersist=600",
  "-q",
];

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const sshCmdOf = (remote) => process.env.GENKIAI_SIM_SSH || remote.sshCmd || "ssh";

function run(cmd, args, opts = {}) {
  const out = spawnSync(cmd, args, { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024, timeout: opts.timeoutMs ?? 90_000 });
  if (out.error) fail(out.error.message);
  if (opts.print !== false) {
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
  }
  if (out.status !== 0 && opts.tolerate !== true) process.exit(out.status ?? 1);
  return out.stdout ?? "";
}

/** 远端执行原样 shell 脚本（zsh -lc：登录 shell，brew PATH 可见）。 */
function rrunRaw(remote, script, opts = {}) {
  return run(sshCmdOf(remote), [...SSH_OPTS, "--", remote.target, "zsh", "-lc", shq(script)], opts);
}

/** 命令执行：remote 为空走本机，否则 ssh 远端（参数逐个转义）。 */
function rrun(remote, cmd, args, opts = {}) {
  if (!remote) return run(cmd, args, opts);
  return rrunRaw(remote, [cmd, ...args].map(shq).join(" "), opts);
}

/** 远端单文件回传（二进制安全：spawnSync 无 encoding → Buffer）。 */
function pullFile(remote, remotePath, localPath) {
  const out = spawnSync(sshCmdOf(remote), [...SSH_OPTS, "--", remote.target, "zsh", "-lc", shq(`cat ${shq(remotePath)}`)], {
    maxBuffer: 256 * 1024 * 1024,
    timeout: 60_000,
  });
  if (out.error) fail(out.error.message);
  if (out.status !== 0) fail(`failed to pull ${remotePath} from ${remote.target}: ${(out.stderr ?? "").toString().slice(0, 300)}`);
  mkdirSync(dirname(localPath), { recursive: true });
  writeFileSync(localPath, out.stdout);
}

/** 本地目录推到远端（rsync delta；重复推送近零成本）。 */
function pushDir(remote, localDir, remoteDir) {
  rrunRaw(remote, `mkdir -p ${shq(remoteDir)}`, { print: false });
  run(
    "rsync",
    ["-a", "--delete", "-e", [sshCmdOf(remote), ...SSH_OPTS].join(" "), localDir.replace(/\/+$/, "") + "/", `${remote.target}:${remoteDir.replace(/\/+$/, "")}/`],
    { timeoutMs: 600_000, print: false },
  );
}

/** 远端仓库根（相对路径锚定远端 $HOME）——只在 shell 脚本里展开，不在本地拼接。 */
const remoteRootExpr = (remote) => (remote.root.startsWith("/") ? shq(remote.root) : `"$HOME"/${shq(remote.root)}`);

function resolveServeSim() {
  let dir = HERE;
  for (let i = 0; i < 6; i++) {
    // serve-sim 是 server 包的依赖：2-7 起本脚本住在 client/agent/bin，往上找到 client/ 时顺带看一眼 server/node_modules（与远端那条同一个落点）
    for (const base of [resolve(dir, "node_modules"), resolve(dir, "server", "node_modules")]) {
      const candidate = resolve(base, "serve-sim", "dist", "serve-sim.js");
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  fail("serve-sim package not found — run pnpm install in client/");
}

/** serve-sim 动词执行：本机直跑；远端在镜像仓库里找 dist 入口（单次 ssh，无预探测）。 */
function runServeSim(remote, args) {
  if (!remote) return run(process.execPath, [resolveServeSim(), ...args]);
  const root = remoteRootExpr(remote);
  const candidates = [`${root}/client/server/node_modules/serve-sim/dist/serve-sim.js`, `${root}/client/node_modules/serve-sim/dist/serve-sim.js`];
  const script =
    `E=""; for c in ${candidates.join(" ")}; do if [ -f "$c" ]; then E="$c"; break; fi; done; ` +
    `if [ -z "$E" ]; then echo "serve-sim not installed on remote — run client/scripts/setup-xcode-host.sh" >&2; exit 127; fi; ` +
    `FORCE_COLOR=0 node "$E" ${args.map(shq).join(" ")}`;
  return rrunRaw(remote, script);
}

const serveSimVerb = (verb) => async (args) => {
  const { session, remote } = await ensureSession();
  runServeSim(remote ?? null, [verb, ...args, "-d", session.udid]);
};

const VERBS = {
  // ── 会话 ──────────────────────────────────────────────────────────────
  async ensure() {
    const out = await ensureSession();
    process.stdout.write(JSON.stringify(out.session, null, 2) + "\n");
  },
  async status() {
    const out = await httpJson("GET", `/internal/device-preview/status?projectId=${encodeURIComponent(projectId())}`);
    process.stdout.write(JSON.stringify(out.session, null, 2) + "\n");
  },

  // ── 交互（serve-sim 透传；坐标 0..1）──────────────────────────────────
  tap: serveSimVerb("tap"),
  gesture: serveSimVerb("gesture"),
  type: serveSimVerb("type"),
  button: serveSimVerb("button"),
  rotate: serveSimVerb("rotate"),

  // ── 结构化 UI（serve-sim helper /ax）─────────────────────────────────
  async ax() {
    const { baseUrl } = await ensureSession();
    const res = await httpGetRaw(`${baseUrl}/ax`);
    process.stdout.write(res.body + "\n");
    if (res.status >= 400) process.exit(1);
  },
  async "wait-ax"(args) {
    const label = flagValue(args, "--label");
    if (!label) fail("usage: genkiai-sim wait-ax --label <text> [--timeout <seconds>]");
    const timeoutMs = Number(flagValue(args, "--timeout") ?? 15) * 1000;
    const { baseUrl } = await ensureSession();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await httpGetRaw(`${baseUrl}/ax`).catch(() => null);
      if (res && res.status < 400 && res.body.includes(label)) {
        process.stdout.write(res.body + "\n");
        return;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    fail(`element "${label}" did not appear within ${timeoutMs / 1000}s`);
  },

  // ── 观察（simctl；远端时截图自动回传本机）────────────────────────────
  async screenshot(args) {
    const { session, remote } = await ensureSession();
    let out = args[0];
    if (!out) {
      const dir = join(tmpdir(), "genkiai-sim");
      mkdirSync(dir, { recursive: true });
      out = join(dir, `${session.projectId}-${Date.now()}.png`);
    }
    if (remote) {
      const remoteOut = `/tmp/genkiai-sim/shot-${session.projectId}-${Date.now()}.png`;
      rrunRaw(remote, `mkdir -p /tmp/genkiai-sim && xcrun simctl io ${shq(session.udid)} screenshot ${shq(remoteOut)}`, { print: false });
      pullFile(remote, remoteOut, out);
      rrunRaw(remote, `rm -f ${shq(remoteOut)}`, { print: false, tolerate: true });
    } else {
      run("xcrun", ["simctl", "io", session.udid, "screenshot", out], { print: false });
    }
    process.stdout.write(out + "\n");
  },
  async log(args) {
    const { session, remote } = await ensureSession();
    const last = flagValue(args, "--last") ?? "2m";
    const app = flagValue(args, "--app");
    const predicate = flagValue(args, "--predicate") ?? (app ? `process == "${app}"` : null);
    const cmd = ["simctl", "spawn", session.udid, "log", "show", "--last", last, "--style", "compact"];
    if (predicate) cmd.push("--predicate", predicate);
    rrun(remote ?? null, "xcrun", cmd, { timeoutMs: 60_000 });
  },
  async crash(args) {
    const { session, remote } = await ensureSession();
    const sinceMs = session.startedAt - 60_000;
    if (remote) {
      // 远端崩溃报告：mtime 列表在本地过滤；--latest 直接打印内容（路径在远端，Read 读不到）
      const listing = rrunRaw(remote, `cd "$HOME"/Library/Logs/DiagnosticReports 2>/dev/null && stat -f '%m %N' *.ips 2>/dev/null | sort -rn | head -40; true`, {
        print: false,
        tolerate: true,
      });
      const entries = listing
        .split("\n")
        .map((l) => l.match(/^(\d+) (.+)$/))
        .filter(Boolean)
        .map((m) => ({ f: m[2], at: Number(m[1]) * 1000 }))
        .filter((e) => e.at > sinceMs);
      if (entries.length === 0) {
        process.stdout.write("no crash reports since simulator session started\n");
        return;
      }
      if (args.includes("--latest")) {
        process.stdout.write(`# ${remote.target}:~/Library/Logs/DiagnosticReports/${entries[0].f}\n`);
        rrunRaw(remote, `sed -n '1,300p' "$HOME"/Library/Logs/DiagnosticReports/${shq(entries[0].f)}`);
      } else {
        for (const e of entries.slice(0, 20)) process.stdout.write(`${new Date(e.at).toISOString()}  ${e.f}  (on ${remote.target}; use --latest to print)\n`);
      }
      return;
    }
    const dir = join(homedir(), "Library", "Logs", "DiagnosticReports");
    let entries = [];
    try {
      entries = readdirSync(dir)
        .filter((f) => f.endsWith(".ips"))
        .map((f) => ({ f, at: statSync(join(dir, f)).mtimeMs }))
        .filter((e) => e.at > sinceMs)
        .sort((a, b) => b.at - a.at);
    } catch {
      /* no reports dir */
    }
    if (entries.length === 0) {
      process.stdout.write("no crash reports since simulator session started\n");
      return;
    }
    if (args.includes("--latest")) {
      const path = join(dir, entries[0].f);
      process.stdout.write(`# ${path}\n`);
      process.stdout.write(readFileSync(path, "utf-8").split("\n").slice(0, 300).join("\n") + "\n");
    } else {
      for (const e of entries.slice(0, 20)) process.stdout.write(`${new Date(e.at).toISOString()}  ${join(dir, e.f)}\n`);
    }
  },

  // ── App 生命周期（simctl 透传；远端时 .app 先 rsync 推送）───────────────
  async install(args) {
    if (!args[0]) fail("usage: genkiai-sim install <path-to.app>");
    const { session, remote } = await ensureSession();
    if (remote) {
      const localApp = resolve(args[0]);
      if (!existsSync(localApp)) fail(`app bundle not found: ${localApp}`);
      const staged = `/tmp/genkiai-sim/staging-${session.projectId}.app`;
      pushDir(remote, localApp, staged);
      rrun(remote, "xcrun", ["simctl", "install", session.udid, staged], { timeoutMs: 120_000 });
    } else {
      run("xcrun", ["simctl", "install", session.udid, args[0]], { timeoutMs: 120_000 });
    }
    process.stdout.write("installed\n");
  },
  async launch(args) {
    if (!args[0]) fail("usage: genkiai-sim launch <bundle-id>");
    const { session, remote } = await ensureSession();
    rrun(remote ?? null, "xcrun", ["simctl", "launch", session.udid, ...args]);
  },
  async terminate(args) {
    if (!args[0]) fail("usage: genkiai-sim terminate <bundle-id>");
    const { session, remote } = await ensureSession();
    rrun(remote ?? null, "xcrun", ["simctl", "terminate", session.udid, args[0]], { tolerate: true });
  },

  help() {
    process.stdout.write(USAGE);
  },
};

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const USAGE = `genkiai-sim — drive this project's iOS simulator (shared with the Preview panel)

Session:
  ensure                          Boot/attach the project simulator; prints session JSON
  status                          Session state without booting

Interact (coordinates normalized 0..1, top-left origin):
  tap <x> <y>                     Single tap (PREFER over gesture for taps)
  gesture '<json>'                Multi-point gesture [{"type":"begin","x":..,"y":..},...]
  type <text>                     Type text (US ASCII only)
  button <name>                   home | swipe_home | app_switcher | lock | side_button | siri
  rotate <orientation>            portrait | landscape_left | landscape_right | portrait_upside_down

Observe:
  ax                              Accessibility tree (JSON: roles, labels, frames)
  wait-ax --label <text> [--timeout <s>]   Poll ax until label appears (default 15s)
  screenshot [out.png]            Save a screenshot, prints its path (view it with Read)
  log [--last 2m] [--app <ProcessName>] [--predicate <p>]   Recent simulator logs
  crash [--latest]                Crash reports since session start

App lifecycle:
  install <path-to.app>           Install a built .app bundle
  launch <bundle-id> [args...]    Launch an app
  terminate <bundle-id>           Terminate an app

The simulator may live on a remote Xcode host (STUDIO_XCODE_HOST); all verbs behave
identically — screenshots come back to local paths, installs push the bundle over.
`;

const [verb, ...rest] = process.argv.slice(2);
const handler = VERBS[verb ?? "help"];
if (!handler) {
  process.stderr.write(`genkiai-sim: unknown verb "${verb}"\n\n${USAGE}`);
  process.exit(1);
}
try {
  await handler(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
