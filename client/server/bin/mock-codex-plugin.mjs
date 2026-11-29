#!/usr/bin/env node
/**
 * 2026-09-10 · Codex app-server **插件安装建议**夹具（`codex-plugin-install-smoke` 专用）。
 *
 * 与 `mock-codex-lifecycle.mjs` 同一 JSON-RPC transport；多出三样真 app-server 会做的事
 * （形状按本机 `codex app-server generate-json-schema` + 2026-09-10 真跑回执抄）：
 *   1. turn 里遇到 `[mock:plugin=<toolId>]` ⇒ 向客户端发 `mcpServer/elicitation/request`
 *      （form 模式、空 schema、`_meta.codex_approval_kind="tool_suggestion"` + tool 字段），
 *      **等客户端回执**，把回执原样写进 capture，再把它作为工具结果吐回对话文本；
 *      `[mock:plugin-noid=<toolId>]` ⇒ 同上但 `_meta` 里不带 remote_plugin_id（客户端得先 plugin/read）；
 *      `[mock:elicit=form]` ⇒ 一条**普通** form elicitation（没有 tool_suggestion 元数据）。
 *   2. `plugin/read` ⇒ `{plugin:{summary:{remotePluginId:"plugin_connector_mock", …}}}`；
 *      `plugin/install` ⇒ `{authPolicy:"ON_INSTALL", appsNeedingAuth:<MOCK_CODEX_PLUGIN_APPS 或 []>}`，
 *      `MOCK_CODEX_PLUGIN_INSTALL_FAIL=1` ⇒ JSON-RPC error（真后端用短名装时的那条 404 原文）。
 *   3. 每条客户端请求 / 回执都带单调 `seq` 落 capture —— 冒烟据此断言「先装后答」的顺序。
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const reply = (id, result) => send({ id, result });
const replyError = (id, code, message) => send({ id, error: { code, message } });
const notify = (method, params) => send({ method, params });
const capturePath = process.env.MOCK_CODEX_CAPTURE;
let seq = 0;
const capture = (entry) => {
  if (!capturePath) return;
  try {
    appendFileSync(capturePath, `${JSON.stringify({ seq: ++seq, at: Date.now(), ...entry })}\n`);
  } catch {
    /* smoke evidence only */
  }
};
capture({ kind: "spawn", argv: process.argv.slice(2), env: { projectId: process.env.GENKIAI_PROJECT_ID ?? null } });

let turnSeq = 0;
let elicitSeq = 0;
// W6 · 线程累计 token（真 app-server 的 `thread/tokenUsage/updated` 带 total 累计；台账按相邻增量记）
const tokenTotal = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
function tokenUsageFrame(last = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }) {
  return { tokenUsage: { total: { ...tokenTotal }, last, modelContextWindow: 200000 } };
}
const waiters = new Map();
let work = Promise.resolve();

const promptText = (params) => (Array.isArray(params?.input) ? params.input.map((block) => block?.text ?? "").join("") : "");

function suggestionMeta(toolId, withRemoteId) {
  const name = toolId.split("@")[0];
  return {
    codex_approval_kind: "tool_suggestion",
    persist: "always",
    tool_type: "plugin",
    suggest_type: "install",
    suggest_reason: `用于完整读取「黄果精选」${name} 文件的节点树与素材`,
    tool_id: toolId,
    tool_name: name.charAt(0).toUpperCase() + name.slice(1),
    suggestion_id: `sugg-${elicitSeq}`,
    ...(withRemoteId ? { remote_plugin_id: "plugin_connector_mock" } : {}),
    app_connector_ids: ["connector_mock"],
    install_url: "https://chatgpt.com/apps/figma/connector_mock",
  };
}

function askClient(params) {
  const id = `elic-${++elicitSeq}`;
  return new Promise((resolve) => {
    // 等人决定的期间真 app-server 仍会有**零星** stdout（token 用量等通知）——发一条就停，然后沉默：
    // 没有豁免的话这一条会把 idle 计时器重新上膛、沉默到点就把等人的轮判死；
    // 周期性心跳反而会一直续命，证明不了任何东西（红线 R3 第一版就是这么绿的）。
    const heartbeat = setTimeout(() => notify("thread/tokenUsage/updated", tokenUsageFrame()), 100);
    waiters.set(id, (result) => {
      clearTimeout(heartbeat);
      resolve(result);
    });
    send({ id, method: "mcpServer/elicitation/request", params });
  });
}

async function runTurn(prompt, turnId) {
  notify("turn/started", { turn: { id: turnId } });
  let result = null;
  const plugin = prompt.match(/\[mock:plugin=([^\]]+)\]/);
  const pluginNoId = prompt.match(/\[mock:plugin-noid=([^\]]+)\]/);
  if (plugin || pluginNoId) {
    const toolId = (plugin ?? pluginNoId)[1];
    const meta = suggestionMeta(toolId, !!plugin);
    result = await askClient({ message: meta.suggest_reason, mode: "form", requestedSchema: { type: "object", properties: {} }, _meta: meta });
  } else if (prompt.includes("[mock:elicit=form]")) {
    result = await askClient({ message: "Pick a value", mode: "form", requestedSchema: { type: "object", properties: { v: { type: "string" } } } });
  }
  const text = result ? `plugin-result:${JSON.stringify(result)}` : "codex plugin mock ok";
  notify("item/agentMessage/delta", { delta: text, itemId: `msg-${turnId}` });
  // W6 · 每轮固定烧 120 in / 30 out（累计进 total，与真 app-server 同形）—— 台账冒烟据此断言增量
  const last = { inputTokens: 120, cachedInputTokens: 0, outputTokens: 30, totalTokens: 150 };
  tokenTotal.inputTokens += last.inputTokens;
  tokenTotal.outputTokens += last.outputTokens;
  tokenTotal.totalTokens += last.totalTokens;
  notify("thread/tokenUsage/updated", tokenUsageFrame(last));
  notify("turn/completed", { turn: { id: turnId, status: "completed" } });
}

async function handle(msg) {
  // 客户端对服务端请求的回执（id 是我们发的字符串）
  if (typeof msg.id === "string" && waiters.has(msg.id) && msg.method === undefined) {
    const resolve = waiters.get(msg.id);
    waiters.delete(msg.id);
    capture({ kind: "elicitation-response", id: msg.id, result: msg.result ?? null, error: msg.error ?? null });
    resolve(msg.result ?? { action: "error" });
    return;
  }
  if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
  capture({ kind: "request", method: msg.method, params: msg.params ?? null });
  if (msg.method === "initialize") return reply(msg.id, {});
  if (msg.method === "thread/start" || msg.method === "thread/resume") return reply(msg.id, { thread: { id: process.env.MOCK_CODEX_THREAD_ID ?? "thread-plugin-mock" } });
  if (msg.method === "turn/start") {
    const turnId = `turn-plugin-${++turnSeq}`;
    reply(msg.id, { turn: { id: turnId } });
    await runTurn(promptText(msg.params), turnId);
    return;
  }
  if (msg.method === "plugin/read") {
    const name = String(msg.params?.pluginName ?? "plugin");
    return reply(msg.id, {
      plugin: {
        marketplaceName: msg.params?.remoteMarketplaceName ?? null,
        marketplacePath: null,
        summary: { id: `${name}@${msg.params?.remoteMarketplaceName ?? "local"}`, remotePluginId: "plugin_connector_mock", version: "2.0.21", name, installed: false, enabled: false, installPolicy: "AVAILABLE", authPolicy: "ON_INSTALL" },
      },
    });
  }
  if (msg.method === "plugin/install") {
    // `MOCK_CODEX_PLUGIN_INSTALL_DELAY_MS`：后端慢到客户端包装层已超时、结果才回来（AUDIT c0b3b7df #3 的迟到成功）。
    const delay = Number(process.env.MOCK_CODEX_PLUGIN_INSTALL_DELAY_MS ?? 0);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (process.env.MOCK_CODEX_PLUGIN_INSTALL_FAIL === "1") {
      return replyError(msg.id, -32600, `install remote plugin: remote plugin catalog request to https://chatgpt.com/backend-api/ps/plugins/${String(msg.params?.pluginName)}/install?includeAppsNeedingAuth=true failed with status 404 Not Found: {"detail":"Plugin not found"}`);
    }
    let apps = [];
    try {
      apps = JSON.parse(process.env.MOCK_CODEX_PLUGIN_APPS ?? "[]");
    } catch {
      apps = [];
    }
    return reply(msg.id, { authPolicy: "ON_INSTALL", appsNeedingAuth: apps });
  }
  if (msg.method === "turn/interrupt") return reply(msg.id, {});
  reply(msg.id, {});
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // 真 app-server 对请求**并发**处理（每条 tokio::spawn；只有同 serialization scope 的才排队）——
  // turn 挂在 elicitation 上时，plugin/read / plugin/install / turn/interrupt 照样被受理并应答。
  // 这里只把 turn/start 串行化，其余（含客户端对 elicitation 的回执）即刻处理，否则就是自造死锁。
  if (msg.method === "turn/start") {
    work = work.then(() => handle(msg));
    return;
  }
  void handle(msg);
});
rl.on("close", () => {
  void work.finally(() => process.exit(0));
});
