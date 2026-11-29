#!/usr/bin/env node
/**
 * T70 · Codex app-server 生命周期夹具。
 *
 * 保持 JSON-RPC transport 与真 `codex app-server --stdio` 同形；仅以 env/prompt 注入确定性
 * initialize/thread 延迟、usage-limit notification 与退出结局。既供 CodexAppSession 直驱，
 * 也可被全服冒烟通过临时 PATH 中的 `codex` 包装器调用。
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const delayOf = (name) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : 0;
};
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const capturePath = process.env.MOCK_CODEX_CAPTURE;
const capture = (entry) => {
  if (!capturePath) return;
  try {
    appendFileSync(capturePath, `${JSON.stringify({ pid: process.pid, projectId: process.env.GENKIAI_PROJECT_ID, reviewModel: process.env.GENKIAI_REVIEW_MODEL, reviewEffort: process.env.GENKIAI_REVIEW_EFFORT, ...entry })}\n`);
  } catch {
    /* smoke evidence only */
  }
};
capture({
  kind: "spawn",
  argv: process.argv.slice(2),
  env: {
    projectId: process.env.GENKIAI_PROJECT_ID ?? null,
    chatSeat: process.env.GENKIAI_CHAT_SEAT ?? null,
    turnKey: process.env.GENKIAI_TURN_KEY ?? null,
  },
});

let turnSeq = 0;
let work = Promise.resolve();

function promptText(params) {
  return Array.isArray(params?.input) ? params.input.map((block) => block?.text ?? "").join("") : "";
}

async function runTurn(prompt, turnId) {
  notify("turn/started", { turn: { id: turnId } });
  // T261 grade#1 A1 · 轮失败形态：turn/completed status:"failed" + error（真 codex app-server 的形状），
  // 不发 delta —— CodexAppSession 走 turn failed 的 reject（proc 四格 + codexErrorInfo）。
  const failed = prompt.match(/\[mock:turn-failed=(\d{3})\]/);
  if (failed) {
    const code = Number(failed[1]);
    notify("turn/completed", {
      turn: {
        id: turnId,
        status: "failed",
        error: {
          message: `API Error: ${code} Overloaded. This is a server-side issue, usually temporary — try again in a moment.`,
          codexErrorInfo: { status: code, type: "overloaded_error" },
        },
      },
    });
    return;
  }
  if (process.env.MOCK_CODEX_NOTIFY === "usage-limit" || prompt.includes("[mock:notify=usage-limit]")) {
    notify("error", { error: { message: "usage limit reached for lifecycle smoke" } });
  }
  if (prompt.includes("[mock:notify=plain-error]")) {
    notify("error", { error: { message: "context limit reached without quota semantics" } });
  }
  if (prompt.includes("[mock:notify=rate-limit]")) {
    notify("error", { error: { message: "429 rate limit exceeded for request burst" } });
  }
  const hold = prompt.match(/\[mock:hold=(\d+)\]/);
  if (hold) await sleep(Number(hold[1]));
  notify("item/agentMessage/delta", { delta: "codex lifecycle ok", itemId: `msg-${turnId}` });
  notify("turn/completed", { turn: { id: turnId, status: "completed" } });

  const exit = prompt.match(/\[mock:exit=(-?\d+)\]/);
  const signal = prompt.match(/\[mock:signal=(SIG[A-Z0-9]+)\]/);
  if (exit) setTimeout(() => process.exit(Number(exit[1])), 25);
  else if (signal) setTimeout(() => process.kill(process.pid, signal[1]), 25);
}

async function handle(msg) {
  if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
  capture({ kind: "request", method: msg.method, params: msg.params ?? null });
  if (msg.method === "initialize") {
    await sleep(delayOf("MOCK_CODEX_INIT_DELAY_MS"));
    reply(msg.id, {});
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    await sleep(delayOf("MOCK_CODEX_THREAD_DELAY_MS"));
    reply(msg.id, { thread: { id: process.env.MOCK_CODEX_THREAD_ID ?? "thread-lifecycle-shared" } });
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = `turn-lifecycle-${++turnSeq}`;
    reply(msg.id, { turn: { id: turnId } });
    await runTurn(promptText(msg.params), turnId);
    return;
  }
  if (msg.method === "turn/interrupt") {
    reply(msg.id, {});
    return;
  }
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
  work = work.then(() => handle(msg));
});
// T318 B2 · MOCK_CODEX_TERM_HOLD=1：对 SIGTERM 与 stdin 关闭都不理（只有接入端宽限后补的 SIGKILL 收得掉；30 s 兜底自退）——
// 造一次「cancel 了、收尾行迟迟不来」，冒烟据此看 Codex 会话的 `cancel not closed` 看门狗真武装了
const termHold = process.env.MOCK_CODEX_TERM_HOLD === "1";
if (termHold) process.on("SIGTERM", () => {});
rl.on("close", () => {
  if (termHold) {
    setTimeout(() => process.exit(0), 30_000);
    return;
  }
  void work.finally(() => process.exit(0));
});
