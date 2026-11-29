#!/usr/bin/env node
/**
 * genkiai-web — 项目 dev server 的托管入口（与 Preview 面板「App」页签同一会话）。
 *
 * 为什么不自己 `npm run dev`：多项目同机时端口自增漂移会互相串台（A 的预览连到 B 的
 * 5174），孤儿进程越积越多。Studio 托管 = 临时端口 + strictPort + 127.0.0.1 绑定 +
 * 统一生命周期（闲置回收/项目删除清理），用户在 Preview 面板实时看到同一个 server。
 *
 * 环境：GENKIAI_PROJECT_ID / GENKIAI_STUDIO_PORT 由 Studio 注入；缺失时从 cwd 推导。
 * Assistant 席（2026-10-13）没有自己的项目：`--project <id>` 点名一个看得见的项目（Studio 按可见集合 + 本席活轮判，http.ts `admitAssistantProjectCall`）。
 */
import http from "node:http";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders, staffSeatHeaders, takeProjectFlag } from "./internal-url.mjs";

const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
// W3：优先吃 Studio 注入的回连基址（pool 形态下是 `unix:<sock>`，容器里 loopback 不通）；
// 缺失时按端口拼 loopback —— 人工在项目终端里直接敲的场景。
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;

const { project: PROJECT_FLAG, argv: ARGV } = takeProjectFlag(process.argv.slice(2));

function projectId() {
  if (PROJECT_FLAG !== null) return PROJECT_FLAG || fail("--project needs a project id");
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  if (m) return m[1];
  fail("cannot determine project id — pass --project <id> (inside an Assistant: a project you can see), set GENKIAI_PROJECT_ID or run from a projects/<id>/ directory");
}

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-web: ${msg}\n`);
  process.exit(code);
}

function httpJson(method, path, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      { ...internalRequestOptions(BASE, path), method, headers: { ...seatTokenHeaders(), ...staffSeatHeaders(), ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) }, timeout: 120_000 },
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
    if (payload) req.write(payload);
    req.end();
  });
}

const VERBS = {
  async ensure() {
    const { session } = await httpJson("POST", "/internal/web-preview/ensure", { projectId: projectId() });
    printSession(session);
  },
  async status() {
    const { session } = await httpJson("GET", `/internal/web-preview/status?projectId=${encodeURIComponent(projectId())}`);
    printSession(session);
  },
  async url(args) {
    const { session } = await httpJson("POST", "/internal/web-preview/ensure", { projectId: projectId() });
    // 租户公网模式（2026-09-11；2026-09-24 W1 加闸）：会话带 publicUrl ⇒ 打印它。这是带 token 的**入口链接**（`/__gk/<token>`），
    // 开一次种 cookie 后整站可看；只有拿到它的人能看。`--lan`：同一链接但 host 换成 localhost，给 cloak-browser 的 `--lan`
    // 改写成容器可达的宿主地址（门绑 0.0.0.0）。
    if (session.publicUrl) {
      if (args.includes("--lan")) {
        // 2026-10-17 起入口链接是预览域名（https、无端口），容器直连要的是工作机上的门：`http://localhost:<门端口>/__gk/<token>`；
        // 老 Studio 的会话没有 publicPort（链接本身就是 IP:端口）⇒ 照旧只换 host
        const u = new URL(session.publicUrl);
        if (typeof session.publicPort === "number") {
          u.protocol = "http:";
          u.port = String(session.publicPort);
        }
        u.hostname = "localhost";
        process.stdout.write(`${u.toString()}\n`);
        return;
      }
      process.stdout.write(`${session.publicUrl}\n`);
      return;
    }
    // 直连地址（同机 loopback，curl/fetch 验证用）；vite 会话资产在 --base 前缀下（含会话 nonce）
    const basePath =
      session.framework === "vite"
        ? `/preview/web/${encodeURIComponent(session.projectId)}/${session.nonce ? `${session.nonce}/` : ""}`
        : "/";
    process.stdout.write(`http://127.0.0.1:${session.port}${basePath}\n`);
  },
  async logs(args) {
    const n = Number(flagValue(args, "--tail") ?? 80);
    const { logs } = await httpJson("GET", `/internal/web-preview/logs?projectId=${encodeURIComponent(projectId())}`);
    process.stdout.write((logs ?? []).slice(-n).join("\n") + "\n");
  },
  async stop() {
    await httpJson("POST", "/internal/web-preview/stop", { projectId: projectId() });
    process.stdout.write("stopped\n");
  },
  async restart() {
    await httpJson("POST", "/internal/web-preview/stop", { projectId: projectId() });
    const { session } = await httpJson("POST", "/internal/web-preview/ensure", { projectId: projectId() });
    printSession(session);
  },
  help() {
    process.stdout.write(USAGE);
  },
};

function printSession(session) {
  process.stdout.write(JSON.stringify(session, null, 2) + "\n");
}

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const USAGE = `genkiai-web — this project's managed dev server (same session the user sees in Preview > App)

  --project <id>        Name the project (required inside an Assistant: a project you can see)

  ensure                Start/attach the dev server; prints session JSON (framework, port)
  status                Session state without starting
  url                   Print a loopback URL you can curl/fetch to verify the page
                        (on a Space: the public access link; url --lan swaps its host for localhost
                        so the cloak-browser skill's --lan can reach it)
  logs [--tail 80]      Recent dev server output (vite compile errors live here)
  restart               Stop + start (after dependency or config changes)
  stop                  Stop the dev server

Do NOT start dev servers yourself with npm run dev — ports are managed here to avoid
cross-project collisions, and the user watches this exact server in the Preview panel.
`;

const [verb, ...rest] = ARGV;
const handler = VERBS[verb ?? "help"];
if (!handler) {
  process.stderr.write(`genkiai-web: unknown verb "${verb}"\n\n${USAGE}`);
  process.exit(1);
}
try {
  await handler(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
