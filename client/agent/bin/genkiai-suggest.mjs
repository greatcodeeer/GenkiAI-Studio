#!/usr/bin/env node
/**
 * genkiai-suggest — 把一条建议发给**同一共享域**里的另一个项目（T293）。
 *
 * 为什么需要它：从前席位只能用 Claude Code 自带的跨会话 SendMessage 直连对方席位 —— Studio 看不见那条线：
 * 目标聊天里没有消息、不开轮，对方在轮外弹的 ask 卡 409 no_live_turn。这个 CLI 走 `/internal/suggest/*` 回环端点，
 * Studio 在目标项目聊天里落一条消息（两端画成「对方」气泡，发言人「<来源项目名> Project」+ 时间，首行写明来自哪个项目），再按正常的一轮去跑。
 * 服务端约束与 genkiai-cron 同形：回环 only、**必须有在跑的轮且 nonce 就是那一轮的**、发起人由服务端解析；
 * 另加两条：目标必须与本项目同在一个共享域；本轮在回答别的项目的建议（之后没人说过话）时不许再发（防两边 AI 无限来回）。
 *
 * 环境：GENKIAI_PROJECT_ID / GENKIAI_STUDIO_PORT / GENKIAI_INTERNAL_ASK_URL / GENKIAI_TURN_KEY 由 Studio 注入。
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders } from "./internal-url.mjs";

const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;

function projectId() {
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  if (m) return m[1];
  fail("cannot determine project id — set GENKIAI_PROJECT_ID or run from a projects/<id>/ directory");
}

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-suggest: ${msg}\n`);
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

/** 正文：`--body` 直给，或 `--body-file` 读文件（多行建议用文件，免得 shell 转义）。 */
function bodyValue(args) {
  const inline = flagValue(args, "--body");
  const file = flagValue(args, "--body-file");
  if (inline !== null && file !== null) fail("use either --body or --body-file, not both");
  if (file !== null) {
    try {
      return readFileSync(file, "utf8");
    } catch (err) {
      fail(`cannot read --body-file ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return inline;
}

const VERBS = {
  async targets(args) {
    const out = await httpJson("/internal/suggest/targets", { projectId: projectId() });
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify(out.targets, null, 2)}\n`);
      return;
    }
    if (out.targets.length === 0) {
      process.stdout.write("(this project shares no domain with another project — there is nobody to send a suggestion to)\n");
      return;
    }
    for (const t of out.targets) process.stdout.write(`${t.id}  ${t.name}  (domain: ${t.domain})\n`);
  },
  async send(args) {
    const to = flagValue(args, "--to");
    const text = bodyValue(args);
    if (!to || text === null) fail("send needs --to <project id> and --body TEXT | --body-file PATH");
    if (!text.trim()) fail("the suggestion is empty");
    const out = await httpJson("/internal/suggest/send", { projectId: projectId(), to, text });
    process.stdout.write(`${JSON.stringify({ delivered: out.delivered, to: out.to, messageId: out.messageId, held: out.held })}\n`);
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-suggest — send a suggestion to another project in the same shared domain

  targets [--json]                                       # projects that share a domain with this one
  send --to <project id> (--body TEXT | --body-file PATH)

  The suggestion appears in that project's chat as a GenkiAI message (avatar, time and the name GenkiAI;
  its first line names this project and the person you work for). That project then answers it in a normal
  turn: its cards and file deliveries work as usual. If it is busy, the message waits in its queue ("held": true).
  Its reply stays in that project's chat and does not come back to you.
  Only projects listed by "targets" are accepted. While this turn answers a suggestion from another project,
  send is refused: reply in this chat instead, so that two projects do not answer each other without end.

Requires a live turn (engine, chat or scheduled-task seat) and the GENKIAI_TURN_KEY of that turn — already in
your environment. Loopback only: no token to obtain.
`;

const [verb, ...rest] = process.argv.slice(2);
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}" — try: targets | send | help`);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
