#!/usr/bin/env node
/**
 * genkiai-cron — 这个项目的**持久化定时任务**（用户在 Review > Task 里看到的同一张表）。
 *
 * 为什么需要它（bugfind #1，AUDIT `15d7a15e`）：T35 上线时只做了 web + iOS 两个**人类** UI，
 * 写入面只有已鉴权的 WS 帧。于是 AI 想把自己会话内存里的定时任务迁进 Studio 时**无路可走** ——
 * 它去猜 `/api/cron`，而那条路由根本不存在，`/api/*` 的登录闸又在路由匹配之前就返回 401，
 * 于是它把"没有这条 API"误读成"我缺凭证"，卡了整整二十分钟也没能建成一条任务。
 *
 * 这个 CLI 与 `genkiai-sim` / `genkiai-web` 完全同形：走 `/internal/cron/*` 回环端点，
 * 不碰登录态、不需要 token。三条服务端约束（见 `http.ts` 那段注释）：回环 only、
 * **必须有在跑的轮且 nonce 就是那一轮的**（T42 起引擎席与对话席都认，`/internal/gate` 仍只认
 * 引擎席）、**作者由服务端解析**（到点那条消息以那个人的名义发出，
 * 所以定时任务永远归属一个真实的人，而不是 system）。**云浏览器担保（`authoredBy`：到点开谁的云浏览器）只走 MCP**：
 * 只有 ask-user MCP 的 `cron_items` 带着那个进程启动时领到的担保凭据（只在它自己的内存里），这个 CLI 拿不到也不带 ——
 * 经 CLI 建的任务到点从不开任何人的云浏览器；经 CLI 改的任务：改了标题 / 指令 / 附注 / 时刻或重新启用 ⇒ 原有担保作废，纯停用 / 没改动 ⇒
 * 原有担保留着（ws-hub `cronUpdate`）。在席位里跑（有 GENKIAI_TURN_KEY）而服务端回 `vouched: false` 时打一行 note，
 * 把需要云浏览器的任务指到 `cron_items`。
 *
 * 环境：GENKIAI_PROJECT_ID / GENKIAI_STUDIO_PORT 由 Studio 注入；缺失时从 cwd 推导。
 */
import http from "node:http";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders } from "./internal-url.mjs";
import { flagValue, parseScheduleFlags } from "./cron-schedule.mjs";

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
  process.stderr.write(`genkiai-cron: ${msg}\n`);
  process.exit(code);
}

function httpJson(path, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    // GENKIAI_TURN_KEY 由 Studio 在 spawn 这个引擎会话时注入：它证明"我就是这个项目当前的
    // 引擎会话"。上一个进程留下的僵尸 CLI 握的是旧的那把，服务端当场拒掉。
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

/** 三枚时刻旗 → 服务端的 schedule 对象（写法与规则在 cron-schedule.mjs，与 MCP 的 `cron_items` 同一份）；写法不成形 ⇒ 报错退出。 */
function parseSchedule(args) {
  try {
    return parseScheduleFlags(args);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** 服务端没记担保（`vouched: false`）且这是席位里的一次写（有 GENKIAI_TURN_KEY）⇒ 一行 note。`vouched` 说的是「这一次写记上了担保」：
 *  add 没记上 ⇒ 这个任务没有担保；update 没记上 ⇒ 看改了什么（见文件头），所以 update 那句把两种情况都说出来。 */
const UNVOUCHED_NOTE = {
  add: "note: this task has no cloud-browser vouch, so it will not open a cloud browser when it fires. Use the cron_items MCP tool for a task that needs one.",
  update:
    "note: this change carried no cloud-browser vouch. If it changed the title, prompt, note or schedule, or re-enabled the task, the task will not open a cloud browser when it fires; otherwise it keeps the vouch it had, if any. Use the cron_items MCP tool when a change must carry one.",
};
function noteUnvouched(out, verb) {
  if (out?.vouched === false && process.env.GENKIAI_TURN_KEY) process.stdout.write(`${UNVOUCHED_NOTE[verb]}\n`);
}

function printJobs(jobs) {
  if (jobs.length === 0) {
    process.stdout.write("(no scheduled tasks in this project)\n");
    return;
  }
  for (const j of jobs) {
    const s = j.schedule;
    const when =
      s.kind === "daily"
        ? `daily ${pad(s.hour)}:${pad(s.minute)}`
        : s.kind === "weekly"
          ? `weekly ${["sun", "mon", "tue", "wed", "thu", "fri", "sat"][s.weekday]}@${pad(s.hour)}:${pad(s.minute)}`
          : `every ${s.hours}h at :${pad(s.minute)}`;
    process.stdout.write(
      `${j.enabled ? "●" : "○"} ${j.id}  ${when}  next=${new Date(j.nextRunAt).toISOString()}  by=${j.createdByName}\n    ${j.title}\n    ${j.prompt.slice(0, 160).replace(/\n/g, " ")}${j.note ? `\n    note: ${j.note.slice(0, 120).replace(/\n/g, " ")}` : ""}\n`,
    );
  }
}
const pad = (n) => String(n).padStart(2, "0");

const VERBS = {
  async list() {
    const { jobs } = await httpJson("/internal/cron/list", { projectId: projectId() });
    printJobs(jobs);
  },
  async add(args) {
    const title = flagValue(args, "--title");
    const prompt = flagValue(args, "--prompt");
    const note = flagValue(args, "--note");
    const schedule = parseSchedule(args);
    if (!title || !prompt || !schedule) fail("add needs --title, --prompt and one of --daily / --weekly / --every");
    const out = await httpJson("/internal/cron/add", { projectId: projectId(), title, prompt, schedule, ...(note !== null ? { note } : {}) });
    process.stdout.write(`created ${out.job.id} (fires as ${out.attributedTo}) next=${new Date(out.job.nextRunAt).toISOString()}\n`);
    noteUnvouched(out, "add");
  },
  async update(args) {
    const jobId = flagValue(args, "--id");
    if (!jobId) fail("update needs --id <jobId> (see `genkiai-cron list`)");
    const patch = {};
    const title = flagValue(args, "--title");
    const prompt = flagValue(args, "--prompt");
    const note = flagValue(args, "--note");
    const schedule = parseSchedule(args);
    if (title !== null) patch.title = title;
    if (prompt !== null) patch.prompt = prompt;
    if (note !== null) patch.note = note;
    if (schedule) patch.schedule = schedule;
    if (args.includes("--enable")) patch.enabled = true;
    if (args.includes("--disable")) patch.enabled = false;
    if (Object.keys(patch).length === 0) fail("update needs at least one of --title / --prompt / --daily|--weekly|--every / --enable / --disable");
    const out = await httpJson("/internal/cron/update", { projectId: projectId(), jobId, patch });
    process.stdout.write(`updated ${out.job.id} ${out.job.enabled ? "enabled" : "disabled"} (fires as ${out.attributedTo}) next=${new Date(out.job.nextRunAt).toISOString()}\n`);
    noteUnvouched(out, "update");
  },
  async remove(args) {
    const jobId = flagValue(args, "--id");
    if (!jobId) fail("remove needs --id <jobId>");
    const { job } = await httpJson("/internal/cron/remove", { projectId: projectId(), jobId });
    process.stdout.write(`removed ${job.id}\n`);
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-cron — this project's persistent scheduled tasks (the same table the team sees in Review > Task)

  list                                       Show this project's tasks (id, schedule, next fire, author)
  add --title T --prompt P [--note N] <when>  Create one (note is appended to the prompt verbatim at fire time; may set the reply language)
  update --id <jobId> [--title T] [--prompt P] [--note N] [<when>] [--enable|--disable]
  remove --id <jobId>

add, update and remove take effect at once (no confirmation card). A new task is enabled and
scheduled right away. It fires under the name of the teammate who last spoke in this project
(the server picks that person; you cannot set it). --disable stops it without deleting it.
A task created here never opens a cloud browser when it fires; changing a task's title, prompt,
note or schedule here, or re-enabling it, drops the cloud-browser vouch it had. In a chat seat, use
the cron_items MCP tool for a task that needs one.

  <when> is exactly one of:
    --daily 09:30            every day at 09:30
    --weekly mon@09:30       every Monday at 09:30   (sun mon tue wed thu fri sat)
    --every 4h[:07]          every 4 hours, at :07 past   (hours must divide 24)

At the scheduled time the server starts a new one-off turn in this project's scheduled-task seat,
in parallel with the chat and with no context from earlier runs. The prompt (plus the note) is that
turn's instruction, so write it as an instruction addressed to yourself; the final reply goes to the
task room. If a scheduled task of this project is still running, the new fire is dropped (no queue,
no pile-ups). If the write lane is busy (Auto-Run or a full-access chat turn), the run is read-only.

Requires a live turn — **engine or chat, whichever seat you are** (run it from inside your own
turn) — and the GENKIAI_TURN_KEY that turn was started with (already in your environment — nothing
to fetch; both seats get one). Loopback only:
there is no token to obtain and no /api/cron endpoint (asking for one is how the 2026-07-30
"auth bug" happened: /api/* returns 401 for routes that do not exist).
`;

const [verb, ...rest] = process.argv.slice(2);
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}" — try: list | add | update | remove | help`);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
