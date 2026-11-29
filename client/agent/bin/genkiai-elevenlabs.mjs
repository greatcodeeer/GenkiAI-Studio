#!/usr/bin/env node
/**
 * genkiai-elevenlabs — 给本 Space 配 ElevenLabs API key（内置 `elevenlabs` MCP server 的接线开关）。
 *
 * 背景（Ethan 2026-10-21）：ElevenLabs 官方 MCP 做成产品内置，每个 Space 都在 Library → MCP 里，各自填自己的 key；
 * key 是**使用时**由席位 AI 问人拿到的 —— 操作程序见 `skills/elevenlabs/SKILL.md`。key 是 Space 级的（整个 Space 的
 * 项目共用），与 genkiai-matlab 按项目单元存不同。
 *
 * 与 `genkiai-matlab` 同形：走 `/internal/elevenlabs/*` 回环端点，不碰登录态；set / clear 必须从活轮里跑
 * （GENKIAI_TURN_KEY 已在你的环境里）；status 只读随时可查。配好后**下一次 CLI 会话 spawn** 的 mcp-config 才带
 * elevenlabs 那条 server（本轮不会长出来），Library → MCP 面板立即可见「已配 key」。
 *
 * key 只从 stdin 或 `--key-file` 读，**不收 argv**（进程列表可见）。set 之前先经 ElevenLabs 的订阅接口核一次真伪
 * （`--no-verify` 跳过），写入后再把 elevenlabs-mcp 包暖进本用户的 uv 缓存（`--no-warm` 跳过）：MCP server 与本 CLI
 * 同一个席位用户，暖过之后下一轮起 server 不用再下载，不会撞 CLI 的 MCP 连接超时。
 * 这台机器没有 uv（拆分形态的存量工作机：root 侧没有安装路径，SSM / ssh 也进不去）⇒ 暖缓存前先把钉死版本的 uv 装进**本席位用户**的
 * `~/.local/bin`（uv-locate.mjs，不要 root）。别的用户（uid 隔离下的其它项目 / Assistant）由启动器 genkiai-elevenlabs-mcp 在各自第一次起
 * server 时自己装，不依赖这里。`--no-warm` 同时跳过这一步。
 * Assistant 席（2026-10-13 那条线）没有自己的项目：`--project <id>` 点名一个看得见的项目，只在主人发起的活轮里可用
 * （http.ts `admitAssistantProjectCall`，路由标 owner-turn —— 写的是整个 Space 的凭据）。
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders, staffSeatHeaders, takeProjectFlag } from "./internal-url.mjs";
import { ensureUvx, findUvx } from "./uv-locate.mjs";

const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;
const ELEVENLABS_MCP_PACKAGE = "elevenlabs-mcp==0.12.2";
const ELEVENLABS_MCP_PYTHON = "3.12";
const SUBSCRIPTION_URL = process.env.GENKIAI_ELEVENLABS_API_BASE ? `${process.env.GENKIAI_ELEVENLABS_API_BASE}/v1/user/subscription` : "https://api.elevenlabs.io/v1/user/subscription";
/** 与服务端 elevenlabs-key.ts 同一条字符规则：fetch 之前先验 —— 带控制字符的 key 会让 fetch 的请求头校验把 key 原样写进报错（review @ 30a4de52）。 */
const KEY_RE = /^[A-Za-z0-9_-]{16,256}$/;
const { project: PROJECT_FLAG, argv: ARGV } = takeProjectFlag(process.argv.slice(2));

function projectIdOrNull() {
  if (PROJECT_FLAG !== null) return PROJECT_FLAG || fail("--project needs a project id");
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  return m ? m[1] : null;
}

function projectId() {
  return projectIdOrNull() ?? fail("cannot determine project id — pass --project <id> (inside an Assistant: a project you can see, owner's turn only), set GENKIAI_PROJECT_ID or run from a projects/<id>/ directory");
}

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-elevenlabs: ${msg}\n`);
  process.exit(code);
}

function httpJson(path, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = JSON.stringify({ ...body, turnKey: process.env.GENKIAI_TURN_KEY ?? null });
    const req = http.request(
      { ...internalRequestOptions(BASE, path), method: "POST", headers: { ...seatTokenHeaders(), ...staffSeatHeaders(), "content-type": "application/json", "content-length": Buffer.byteLength(payload) }, timeout: 30_000 },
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
  process.stdout.write(s.configured ? `elevenlabs: configured (key ${s.hint})\n` : "elevenlabs: not configured (no API key for this Space)\n");
}

/** key 只从 --key-file 或 stdin 读：不收 argv。 */
function readKey(args) {
  const file = flagValue(args, "--key-file");
  let raw;
  if (file) raw = readFileSync(file, "utf8");
  else if (process.stdin.isTTY) fail("set reads the key from stdin or --key-file <path>, never from the command line (e.g. printf %s \"$KEY\" | genkiai-elevenlabs set)");
  else raw = readFileSync(0, "utf8");
  const key = raw.trim().split(/\s+/)[0] ?? "";
  if (!key) fail("no key given");
  if (!KEY_RE.test(key)) fail("the key must be 16–256 characters of letters, digits, '_' or '-' (copy it again from elevenlabs.io → Developers → API Keys) — not stored");
  return key;
}

/** 真伪核验：GET /v1/user/subscription（xi-api-key）。401 ⇒ key 错；其它网络错 ⇒ 报出来让人决定要不要 --no-verify。 */
async function verifyKey(key) {
  let res;
  try {
    res = await fetch(SUBSCRIPTION_URL, { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    // 只报错误类别：fetch / undici 的 message 可能引用请求头（即 key）
    const kind = e instanceof Error ? (e.cause instanceof Error && e.cause.code ? String(e.cause.code) : e.name) : "error";
    fail(`cannot reach ElevenLabs to verify the key (${kind}) — retry, or pass --no-verify to store it unverified`);
  }
  if (res.status === 401 || res.status === 403) fail(`ElevenLabs rejected this key (HTTP ${res.status}) — not stored`);
  if (!res.ok) fail(`ElevenLabs answered HTTP ${res.status} while verifying — not stored; retry or pass --no-verify`);
  const j = await res.json().catch(() => ({}));
  return { tier: j.tier ?? "?", used: j.character_count ?? "?", limit: j.character_limit ?? "?" };
}

/** 把包暖进本用户的 uv 缓存（下载 CPython 3.12 + 依赖）；失败只警告，不影响已写入的 key。 */
function warmCache() {
  return new Promise((resolvePromise) => {
    const located = ensureUvx((line) => process.stdout.write(`${line}\n`));
    if (!located.uvx) return resolvePromise(`warm-up skipped: ${located.error} — the MCP server cannot start for this user until uv is present (see skills/elevenlabs/SKILL.md)`);
    const uvx = located.uvx;
    const child = spawn(uvx, ["--python", ELEVENLABS_MCP_PYTHON, "--from", ELEVENLABS_MCP_PACKAGE, "python", "-c", "import elevenlabs_mcp"], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY ?? "warm" } });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolvePromise(`warm-up skipped: cannot run uvx (${e.message}) — install uv on this machine, otherwise the MCP server cannot start`);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise(code === 0 ? null : `warm-up failed (uvx exit ${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`);
    });
  });
}

const VERBS = {
  async status() {
    printStatus(await httpJson("/internal/elevenlabs/status", {}));
    const uvx = findUvx();
    process.stdout.write(uvx ? `uvx: ${uvx}\n` : "uvx: not found on this machine (set will install uv for this seat user)\n");
  },
  async set(args) {
    const key = readKey(args);
    if (!args.includes("--no-verify")) {
      const v = await verifyKey(key);
      process.stdout.write(`verified: tier ${v.tier}, ${v.used}/${v.limit} credits used this period\n`);
    }
    const out = await httpJson("/internal/elevenlabs/set", { projectId: projectId(), api_key: key });
    printStatus(out);
    if (!args.includes("--no-warm")) {
      const warn = await warmCache();
      process.stdout.write(warn ? `${warn}\n` : "elevenlabs-mcp package is cached for this seat user\n");
    }
    process.stdout.write("takes effect on the next CLI session spawn (current turn keeps its existing servers)\n");
  },
  async clear() {
    const out = await httpJson("/internal/elevenlabs/clear", { projectId: projectId() });
    process.stdout.write(out.existed ? "cleared\n" : "nothing to clear\n");
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-elevenlabs — set this Space's ElevenLabs API key for the built-in elevenlabs MCP server

  status                                    Show whether a key is configured (masked tail only) and whether uvx is present
  --project <id>                            Name the project (required inside an Assistant: a project you can see; owner's turns only)
  set [--key-file <path>] [--no-verify] [--no-warm]
                                            Store the key (read from --key-file or stdin, never argv); verifies it against
                                            ElevenLabs first and pre-downloads the MCP package for this seat user
  clear                                     Remove the key

Follow skills/elevenlabs/SKILL.md: ask the person for their key (elevenlabs.io → Developers → API Keys), then
printf %s "$KEY" | genkiai-elevenlabs set. set/clear require a live turn (GENKIAI_TURN_KEY is already in your
environment); loopback only. The elevenlabs MCP server appears in the NEXT CLI session — not in the current turn.
`;

const [verb, ...rest] = ARGV;
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}" — try: status | set | clear | help`);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
