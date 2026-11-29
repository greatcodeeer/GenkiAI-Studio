#!/usr/bin/env node
/**
 * genkiai-matlab — 把本项目连到一台装有 MATLAB 的 x86 主机（matlab MCP server 的接线开关）。
 * 连接按项目的单元存（第二轮安全检测 A7-1）：只进本项目席位的 mcp-config，别的项目要用得各自再接。
 *
 * 背景（Meng 2026-08-28 拍板）：MATLAB 没有 Linux/arm64 版本，租户机（Graviton）本机装不了，
 * 所以 MATLAB 主机是**使用时**由席位 AI 问用户拿到 ssh 连法后配进来的 —— 操作程序见
 * `skills/matlab-connect/SKILL.md`（先探通 ssh、探出 MATLAB 根与 matlab-mcp-server 路径再 set）。
 *
 * 与 `genkiai-cron` 完全同形：走 `/internal/matlab/*` 回环端点，不碰登录态；set/clear 必须
 * 从活轮里跑（GENKIAI_TURN_KEY 已在你的环境里）；status 只读随时可查。配好后**下一次 CLI 会话
 * spawn** 的 mcp-config 就带 matlab 那条 server（本轮不会长出来），Settings 的 MCP 面板立即可见。
 */
import http from "node:http";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders } from "./internal-url.mjs";

const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;

function projectIdOrNull() {
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  return m ? m[1] : null;
}

function projectId() {
  return projectIdOrNull() ?? fail("cannot determine project id — set GENKIAI_PROJECT_ID or run from a projects/<id>/ directory");
}

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-matlab: ${msg}\n`);
  process.exit(code);
}

function httpJson(path, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = JSON.stringify({ ...body, turnKey: process.env.GENKIAI_TURN_KEY ?? null });
    const req = http.request(
      { ...internalRequestOptions(BASE, path), method: "POST", headers: { ...seatTokenHeaders(), "content-type": "application/json", "content-length": Buffer.byteLength(payload) }, timeout: 30_000 },
      (res) => {
        let buf = "";
        res.on("data", (d) => (buf += d));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch {
            /* raw */
          }
          if ((res.statusCode ?? 500) >= 400) rejectPromise(new Error(json?.message ?? `HTTP ${res.statusCode}`));
          else resolvePromise(json ?? buf);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("gateway timeout")));
    req.on("error", (e) => rejectPromise(new Error(`cannot reach Studio gateway at ${internalTargetLabel(BASE)}: ${e.message}`)));
    req.write(payload);
    req.end();
  });
}

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function printStatus(s) {
  if (!s.configured) {
    process.stdout.write("matlab: not configured (no MATLAB host connected)\n");
    return;
  }
  process.stdout.write(`matlab: configured (${s.source})\n  target      ${s.target}\n  matlab_root ${s.matlab_root}\n  bin         ${s.bin}\n`);
}

const VERBS = {
  async status() {
    // 连接按项目的单元存：带上项目才报得出本项目那一份（不带 ⇒ 只报宿主配置）
    const pid = projectIdOrNull();
    printStatus(await httpJson("/internal/matlab/status", pid ? { projectId: pid } : {}));
  },
  async set(args) {
    const target = flagValue(args, "--target");
    const root = flagValue(args, "--root");
    if (!target || !root) fail("set needs --target user@host and --root /abs/path/to/MATLAB (see skills/matlab-connect)");
    const bin = flagValue(args, "--bin");
    const body = { projectId: projectId(), target, matlab_root: root, ...(bin !== null ? { bin } : {}) };
    const out = await httpJson("/internal/matlab/set", body);
    printStatus(out);
    process.stdout.write("takes effect on the next CLI session spawn (current turn keeps its existing servers)\n");
  },
  async clear() {
    const out = await httpJson("/internal/matlab/clear", { projectId: projectId() });
    process.stdout.write(out.existed ? "cleared\n" : "nothing to clear\n");
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-matlab — connect this project to an x86 machine that has MATLAB installed

  status                                        Show whether a MATLAB host is connected
  set --target user@host --root /abs/MATLAB/dir [--bin /abs/matlab-mcp-server]
                                                Connect (bin defaults to "matlab-mcp-server" on the remote PATH)
  clear                                         Disconnect

Follow skills/matlab-connect/SKILL.md before running set: verify ssh works non-interactively
(BatchMode), detect the MATLAB root and the matlab-mcp-server binary on the remote machine.
set/clear require a live turn (GENKIAI_TURN_KEY is already in your environment); loopback only.
The matlab MCP server appears in the NEXT CLI session after set — not in the current turn.
`;

const [verb, ...rest] = process.argv.slice(2);
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}" — try: status | set | clear | help`);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
