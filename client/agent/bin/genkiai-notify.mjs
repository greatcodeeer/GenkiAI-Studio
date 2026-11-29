#!/usr/bin/env node
/**
 * genkiai-notify — 席位 / 任何程序直呼 relay 的 Notify 通道（2026-10-23 Ethan：「把推送做到 relay 上，让其脱离 Space……
 * 只要提到推送、提醒、告知都用这个；凭据只需要把个人身份 id 提交过去」）。
 *
 * 不走本机 Studio 的回环口，直接 HTTPS 打 relay 基域（`GENKIAI_NOTIFY_URL`，Studio 按部署注入；没有就如实说没接）。
 * 凭据 = 收件人的 **notify id**（`ntk_…`，提示词的「Notify ids」段 / `[Notify id of …]` 行给的）：Studio 每轮按人 × 项目新铸，
 * 24 h 过期（Ethan 2026-10-23：「合成的串，和 Space 的 project / assistant 绑定，每次 AI 请求拿到的都是新的串」）；不看轮次、不看 Space、
 * 定时任务里也能用。点开推送落到 id 绑定的那个项目，不开外链。
 * 回执：送达了几台设备（iOS / 浏览器）或提醒 id + 时间 —— 席位照实转告；`no_devices` = 对方还没开通推送；`expired_id` = 用了上一轮的 id。
 * 标题由 relay 盖成「房间名 [Space]」（Ethan 2026-10-26）；`--title` 只是一个短标签，relay 把它并到正文开头。
 *
 * 用法：
 *   genkiai-notify send   --to <id>[,<id>] --body "一句话" [--title "短标签"] [--tab chat|control|preview|history|tasks]
 *   genkiai-notify at     --to <id> --body "…" (--in 30m|2h|1d|90s | --at "2026-09-08T09:00+08:00")
 *   genkiai-notify list   --to <id>
 *   genkiai-notify cancel --to <id> --id <reminderId>
 */
import https from "node:https";
import http from "node:http";

const BASE = (process.env.GENKIAI_NOTIFY_URL ?? "").trim().replace(/\/+$/, "");

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-notify: ${msg}\n`);
  process.exit(code);
}

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

/** `--url` 已取消（Ethan 2026-10-23：推送不开链接，只进 Space 的项目）：给了就停，不要静默吞掉一个以为生效的参数。 */
function rejectUrlFlag(args) {
  if (args.includes("--url")) fail("--url is not supported: a tap on the push opens the project the notify id is bound to (use --tab to pick its tab)");
}

function postJson(path, body) {
  if (!BASE) fail("this Studio is not connected to the relay Notify channel (GENKIAI_NOTIFY_URL is not set) — push is not available on this deployment");
  let url;
  try {
    url = new URL(path, `${BASE}/`);
  } catch {
    fail(`bad GENKIAI_NOTIFY_URL: ${BASE}`);
  }
  const payload = JSON.stringify(body);
  const mod = url.protocol === "http:" ? http : https;
  return new Promise((resolvePromise, rejectPromise) => {
    const req = mod.request(
      url,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), accept: "application/json", "user-agent": "genkiai-notify/1.1" }, timeout: 30_000 },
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
          if (!json) return rejectPromise(new Error(`relay answered ${res.statusCode} without JSON (${buf.slice(0, 80)})`));
          if ((res.statusCode ?? 500) >= 400) return rejectPromise(new Error(`${json.code ?? res.statusCode}: ${json.message ?? "relay refused the request"}`));
          resolvePromise(json);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("relay timeout")));
    req.on("error", (e) => rejectPromise(new Error(`cannot reach the relay at ${BASE}: ${e.message}`)));
    req.write(payload);
    req.end();
  });
}

/** `--in 30m|2h|1d|90s` 或 `--at` ISO（带请求人的 UTC 偏移）；裸 "YYYY-MM-DD HH:MM" 按本机时区。合法性由 relay 判。 */
function parseWhen(args) {
  const rel = flagValue(args, "--in");
  const abs = flagValue(args, "--at");
  if (rel && abs) fail("give either --in or --at, not both");
  if (rel) {
    const m = String(rel).match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i);
    if (!m) fail(`bad --in "${rel}" — use 90s / 30m / 2h / 1d`);
    const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()];
    return Date.now() + Math.round(Number(m[1]) * unit);
  }
  if (abs) {
    const s = String(abs).trim();
    const local = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    const ms = local ? new Date(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4]), Number(local[5]), Number(local[6] ?? 0)).getTime() : Date.parse(s);
    if (!Number.isFinite(ms)) fail(`bad --at "${abs}" — use an ISO time with the requester's UTC offset (2026-09-08T09:00+08:00)`);
    return ms;
  }
  return null;
}

function recipients(args) {
  const to = flagValue(args, "--to");
  if (!to) fail("--to <notify id> is required (ntk_… from the \"Notify ids\" section of your prompt; comma-separate several from the same prompt)");
  return to;
}

function receipt(out) {
  if (out.scheduled) {
    const who = (out.recipients ?? []).map((r) => `${r.name} (${r.devices} device${r.devices === 1 ? "" : "s"})`).join(", ");
    const lines = [`Reminder ${out.id} set for ${new Date(out.at).toISOString()} → ${who}`];
    for (const w of out.warnings ?? []) lines.push(`warning: ${w}`);
    return lines.join("\n");
  }
  const d = out.delivered ?? { apns: 0, web: 0 };
  const f = out.failed ?? { apns: 0, web: 0 };
  const who = (out.recipients ?? []).map((r) => `${r.name}: iOS ${r.apns.ok}/${r.apns.ok + r.apns.failed}, browser ${r.web.ok}/${r.web.ok + r.web.failed}`).join("; ");
  const lines = [`Delivered to ${d.apns + d.web} device${d.apns + d.web === 1 ? "" : "s"} (iOS ${d.apns}, browser ${d.web}${f.apns + f.web ? `; ${f.apns + f.web} failed` : ""}) — ${who}`];
  for (const w of out.warnings ?? []) lines.push(`warning: ${w}`);
  return lines.join("\n");
}

const VERBS = {
  async send(args) {
    rejectUrlFlag(args);
    const body = flagValue(args, "--body");
    if (!body) fail('send needs --to <id> and --body "one sentence" (optional --title, --tab chat|control|preview|history|tasks)');
    const title = flagValue(args, "--title");
    const tab = flagValue(args, "--tab");
    const out = await postJson("notify/send", { to: recipients(args), body, ...(title ? { title } : {}), ...(tab ? { tab } : {}) });
    process.stdout.write(`${receipt(out)}\n${JSON.stringify(out)}\n`);
  },
  async at(args) {
    rejectUrlFlag(args);
    const body = flagValue(args, "--body");
    const at = parseWhen(args);
    if (!body || at === null) fail('at needs --to <id>, --body "one sentence" and one of --in 30m|2h|1d / --at "2026-09-08T09:00+08:00"');
    const title = flagValue(args, "--title");
    const tab = flagValue(args, "--tab");
    const out = await postJson("notify/send", { to: recipients(args), body, at, ...(title ? { title } : {}), ...(tab ? { tab } : {}) });
    process.stdout.write(`${receipt(out)}\n${JSON.stringify(out)}\n`);
  },
  async list(args) {
    const out = await postJson("notify/list", { to: recipients(args) });
    const rs = out.reminders ?? [];
    if (rs.length === 0) process.stdout.write("(no pending reminders for this person)\n");
    for (const r of rs) process.stdout.write(`${r.id}  at=${new Date(r.atMs).toISOString()}  to=${r.to.length} recipient(s)${r.projectId ? `  project=${r.projectId}` : ""}\n    ${r.body}\n`);
  },
  async cancel(args) {
    const id = flagValue(args, "--id");
    if (!id) fail("cancel needs --to <id> and --id <reminderId> (see `genkiai-notify list --to <id>`)");
    const out = await postJson("notify/cancel", { to: recipients(args), id });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-notify — push / remind / notify a person through the relay (works from any seat, after the turn ends, and from scheduled tasks)

  send   --to <id>[,<id>] --body "…" [--title "label"] [--tab chat|control|preview|history|tasks]                    Push now
  at     --to <id> --body "…" (--in 30m|2h|1d | --at "2026-09-08T09:00+08:00") [--title "label"]            One-shot reminder, delivered by the relay at that time
  list   --to <id>                                                                                           Pending reminders of that person set from this project (an id only sees its own project's)
  cancel --to <id> --id <reminderId>

<id> is the person's notify id (ntk_…) from the "Notify ids" section / "[Notify id of …]" line of your prompt. It is the only
credential: no token, no login, no live turn needed. Each id is minted for this turn and bound to this project — a tap on
the push opens that project in its Space (no web links) — and it expires 24 h after it was minted; use the ids in your
current prompt. The receipt says how many devices got the push (iOS / browser) or the reminder id and time — report it in
one line. "no_devices" means the person has not enabled push yet; "expired_id" means the id is from an earlier turn.
The relay sets the push title to the project (or Assistant) name and the Space, for example "Poly Tracker [zion]".
--title is a short label that the relay puts in front of the body.
Relay: ${BASE || "(GENKIAI_NOTIFY_URL not set — this Studio is not connected to the relay Notify channel)"}
`;

const [verb, ...rest] = process.argv.slice(2);
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}"\n${USAGE}`, 2);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
