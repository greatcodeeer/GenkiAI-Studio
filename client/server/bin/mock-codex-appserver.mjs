#!/usr/bin/env node
/**
 * Mock Codex app-server（B28）—— 与真 codex `app-server --stdio` 同形的 JSON-RPC 回放。
 * CodexAppSession 的 spawnOverride 注入它，冒烟即可确定性复现「子代理 turn 穿插前台轮」。
 *
 * 应答请求：initialize / thread/start|resume / turn/start（回 {turn:{id:FG}} 后播通知）。
 * turn/start 的通知序列（前台 turn id=FG，子代理 id=SUB）：
 *   turn/started(FG) → delta 前台A → turn/started(SUB) → turn/completed(SUB)
 *   → delta 前台B（**子代理完成之后**）→ [停顿 600ms 供冒烟观测 pending] → turn/completed(FG)
 * prompt 含 `[mock:normal]` → 走无子代理的正常轮（started FG → delta → completed FG），
 * 作 R2 阴性对照。
 */
import { createInterface } from "node:readline";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const delta = (text) => notify("item/agentMessage/delta", { delta: text, itemId: "m1" });

let turnSeq = 0;

async function runTurn(prompt) {
  const fg = `FG-${++turnSeq}`;
  // turn/start 的请求响应先回（CodexAppSession 从这里拿前台 turn id）
  // —— 已在 handleLine 里回过；这里只播通知。
  notify("turn/started", { turn: { id: fg } });
  await sleep(20);
  delta("前台A：一致性检查");
  await sleep(20);
  if (!prompt.includes("[mock:normal]")) {
    // 子代理（inter_agent_communication）—— 独立 turn，复用同一条流
    const sub = `SUB-${turnSeq}`;
    notify("turn/started", { turn: { id: sub } });
    await sleep(20);
    notify("turn/completed", { turn: { id: sub, status: "completed" } }); // 陷阱：误清前台的那一下
    await sleep(20);
    delta("前台B：Blocker 不能写 none"); // 子代理完成**之后**的前台 delta
    await sleep(600); // 给冒烟一个窗口观测「前台仍 pending、未碎」
  }
  notify("turn/completed", { turn: { id: fg, status: "completed" } });
}

let busy = Promise.resolve();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    return;
  }
  if (typeof msg.id !== "number" || typeof msg.method !== "string") return; // 通知(如 initialized)忽略
  if (msg.method === "initialize") return reply(msg.id, {});
  if (msg.method === "thread/start" || msg.method === "thread/resume") return reply(msg.id, { thread: { id: "th-mock-1" } });
  if (msg.method === "turn/start") {
    const fg = `FG-${turnSeq + 1}`;
    reply(msg.id, { turn: { id: fg } });
    const prompt = Array.isArray(msg.params?.input) ? msg.params.input.map((b) => b?.text ?? "").join("") : "";
    busy = busy.then(() => runTurn(prompt));
    return;
  }
  if (msg.method === "turn/interrupt") return reply(msg.id, {});
  reply(msg.id, {}); // 其余请求回空
});
rl.on("close", () => process.exit(0));
