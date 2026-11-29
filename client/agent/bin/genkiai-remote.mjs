#!/usr/bin/env node
/**
 * genkiai-remote — 在用户自己配对进本项目的 Windows / Linux / macOS 机器上跑命令、取文件、截屏（research/remote-assist-plan-2026-10-12.md §5）。
 *
 * 与 `genkiai-matlab` 同形：走 `/internal/remote/*` 回环端点（席位 token + 活轮的 GENKIAI_TURN_KEY），不碰登录态。主机由项目里的人（组员与主人都行）在面板的
 * 地球菜单 → Remote Instance → Create 配对；这里只能用已配对的主机。`run` 先把 `--file` 送到 Studio、再下发任务、然后长轮询输出
 * 直到结束（每次至多等 25 s，不会有一个请求挂满整轮），退出码 = 任务结果；结束时自动把产物下载到 `./.genkiai-remote/<job>/<name>`。
 * 席位的请求经接入端回调桥（只转 GET / POST，请求正文 ≤ 8 MiB，回包整帧 ≤ 16 MiB），所以全是 POST JSON、大文件两头分片：
 * 上传每片 1 MiB（base64 进 JSON，最后一片带 sha256 由 Studio 核），下载每次 ≤ 4 MiB（收齐后这里核 sha256，对上了才落成正式文件）。
 * 网络不好：连不上 Studio（回调桥断线、Studio 重启、限速）⇒ 同一个请求一直重发，节奏按这次断了多久 —— 不到 10 s 隔 1 s、不到 3 min 隔 5 s、
 * 之后一直隔 30 s（与 genkiai-assist 同一份）；不幂等的 run / shot / signal / 新开上传带 `requestId`，Studio 认出重发的不做第二遍。
 * Assistant 席（2026-10-13）没有自己的项目：`--project <id>` 点名一个看得见的项目，只在主人发起的活轮里可用（http.ts `admitAssistantProjectCall`）。
 * 不给 `--project` ⇒ 点名这只 Assistant 自己的房 `staff:<id>`，Studio 把它换成主人的 iPhone 插件（主人在 Plugins › iPhone 里连的那台机器）：
 * 只在从没共享过的 Assistant、替主人跑的活轮里可用（主人发消息起的、主人担保的定时任务带起的都算；http.ts `admitIphoneSeat`）；共享着或共享过的 Assistant ⇒ 403 `iphone_shared_assistant`。
 * 2026-11-24 · 插件房间有手机操作锁：`run` 没轮到 ⇒ Studio 回 409 `phone_wait`，这里接着问（每问一次 Studio 至多等 25 s），每 30 s 在 stderr 写一行排队现状，
 * 至多等 `--lock-wait`（缺省 9 分钟，Bash 一次调用的上限之内）；等满了退出码 75，同一条命令再跑一次位置不丢（轮还在跑就一直保留，至多 1 小时）。
 * `phone status|release|notes`：看锁 / 放锁 / 读推送记录（Studio 在勿扰模式下也照记微信、短信这类通知）。
 * `phone hook add|list|remove`：推送 hook —— 指定 App（或全部）有新推送时，Studio 让这只 Assistant 起一轮处理（落任务页 Logs），不用定时去查。
 * 操作程序见 `skills/remote-assist/SKILL.md`。
 */
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders, staffSeatHeaders, takeProjectFlag } from "./internal-url.mjs";

const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;
const FINISHED = new Set(["done", "failed", "killed", "timeout", "lost"]);
const WAIT_MS = 25_000;
const UP_CHUNK = 1024 * 1024;
/** 分片一片至少隔这么久（回调桥每会话每秒 20 个，留一半给 log 长轮询等别的回调）。 */
const CHUNK_GAP_MS = 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 重发间隔，按这次断了多久（`downMs`）：不到 10 s ⇒ 1 s；不到 3 min ⇒ 5 s；之后一直 30 s。 */
const retryDelay = (downMs) => (downMs < 10_000 ? 1_000 : downMs < 180_000 ? 5_000 : 30_000);
/** 回调桥 / 链路这一层的失败（请求可能没到 Studio，或到了但回包丢了）：可以重发。Studio 自己回的错带 `code`，不在此列。 */
const TRANSIENT_LINK = new Set(["ECTRLGONE", "EIO", "EPIPE", "ETIMEDOUT", "EUNREACHABLE"]);
const newRequestId = () => randomBytes(12).toString("base64url");

const { project: PROJECT_FLAG, argv: ARGV } = takeProjectFlag(process.argv.slice(2));

function projectId() {
  if (PROJECT_FLAG !== null) return PROJECT_FLAG || fail("--project needs a project id");
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  // Assistant 席：缺省点名它自己的房（Studio 换成主人的 iPhone 插件）
  if (process.env.GENKIAI_STAFF_SEAT === "1" && process.env.GENKIAI_STAFF_ID) return `staff:${process.env.GENKIAI_STAFF_ID}`;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  return m ? m[1] : fail("cannot determine project id — pass --project <id> (inside an Assistant: a project you can see), set GENKIAI_PROJECT_ID or run from a projects/<id>/ directory");
}
/** Assistant 席没给 `--project`：点名的是它自己的房，主机是主人 iPhone 插件里的那一台（给人看的话按它写）。 */
const usesOwnerIphone = () => PROJECT_FLAG === null && !process.env.GENKIAI_PROJECT_ID && process.env.GENKIAI_STAFF_SEAT === "1" && !!process.env.GENKIAI_STAFF_ID;
const turnKey = () => process.env.GENKIAI_TURN_KEY ?? null;

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-remote: ${msg}\n`);
  process.exit(code);
}

/**
 * JSON 进（POST）/ JSON 出。`raw: true` ⇒ 回原始字节与回包头（产物分段）。连不上 / 链路断 / 限速 ⇒ 同一份正文按 `retryDelay` 一直重发
 * （断线开始、换档、恢复各在 stderr 记一行；限速不记）；Studio 明确回的错（带 `code`）当场抛。
 */
async function call(path, body, opts = {}) {
  let downSince = null;
  let lastDelay = 0;
  for (;;) {
    try {
      const r = await callOnce(path, body, opts);
      if (downSince !== null && lastDelay) process.stderr.write(`genkiai-remote: Studio reachable again after ${Math.round((Date.now() - downSince) / 1000)}s\n`);
      return r;
    } catch (err) {
      if (!(err instanceof Error && err.transient)) throw err;
      const now = Date.now();
      downSince ??= now;
      const delay = retryDelay(now - downSince);
      if (!err.rateLimited && delay !== lastDelay) {
        process.stderr.write(`genkiai-remote: ${err.message} — retrying every ${delay / 1000}s (down ${Math.round((now - downSince) / 1000)}s)\n`);
        lastDelay = delay;
      }
      await sleep(delay);
    }
  }
}

function callOnce(path, body, { raw = false } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const data = Buffer.from(JSON.stringify({ ...body, projectId: projectId(), turnKey: turnKey() }));
    const headers = { ...seatTokenHeaders(), ...staffSeatHeaders(), "content-type": "application/json", "content-length": data.length };
    const linkLost = (why) => rejectPromise(Object.assign(new Error(`cannot reach Studio gateway at ${internalTargetLabel(BASE)}: ${why}`), { transient: true }));
    const req = http.request({ ...internalRequestOptions(BASE, path), method: "POST", headers, timeout: WAIT_MS + 15_000 }, (res) => {
      const chunks = [];
      // 回包头到了、正文没收完链路就断（AUDIT #13-3）：Node 销毁 res 却不发 end，req 也不再发 error —— 不接住就永远挂着、
      // 顶层 await 落空退 13。当链路错重发（不幂等的请求带 requestId，Studio 认得出）
      res.on("error", (e) => linkLost(`the reply was cut off (${e.message})`));
      res.on("close", () => {
        if (!res.complete) linkLost("the reply was cut off");
      });
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const status = res.statusCode ?? 500;
        if (status >= 400) {
          let json = null;
          try {
            json = JSON.parse(buf.toString("utf8"));
          } catch {
            /* raw */
          }
          const e = new Error(json?.message ? `${json.message}${json.code ? ` (${json.code})` : ""}` : json?.error ? `HTTP ${status} ${json.error}` : `HTTP ${status}`);
          e.status = status;
          e.body = json;
          e.rateLimited = status === 429 && json?.error === "ELIMIT";
          e.transient = e.rateLimited || (!json?.code && (TRANSIENT_LINK.has(json?.error) || (!json?.error && status >= 502 && status <= 504)));
          rejectPromise(e);
          return;
        }
        if (raw) return resolvePromise({ bytes: buf, headers: res.headers });
        try {
          resolvePromise(JSON.parse(buf.toString("utf8")));
        } catch {
          rejectPromise(new Error("Studio returned a non-JSON body"));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("gateway timeout")));
    req.on("error", (e) => linkLost(e.message));
    req.end(data);
  });
}

// ─── 参数 ──────────────────────────────────────────────────────────────

/** 取 `--flag value`（可重复 ⇒ 数组）；`--` 之后的全是命令。 */
function parseArgs(argv) {
  const flags = {};
  const rest = [];
  let cmd = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      cmd = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const bool = key === "follow" || key === "no-wait" || key === "json" || key === "clear" || key === "refresh" || key === "all";
      const val = bool ? true : argv[++i];
      if (!bool && val === undefined) fail(`--${key} needs a value`);
      if (key in flags) flags[key] = [].concat(flags[key], val);
      else flags[key] = val;
      continue;
    }
    if (a === "-o") {
      flags.o = argv[++i] ?? fail("-o needs a path");
      continue;
    }
    rest.push(a);
  }
  return { flags, rest, cmd };
}
const list = (v) => (v === undefined ? [] : [].concat(v));

function parseTimeout(v) {
  if (v === undefined) return undefined;
  const m = /^(\d+)(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) fail(`bad --timeout "${v}" (use 90s, 10m, 2h or seconds)`);
  const n = Number(m[1]);
  return { ms: n, s: n * 1000, m: n * 60_000, h: n * 3_600_000 }[m[2] ?? "s"];
}

/** 人怎么称呼这台机器：备注名（主人起的，项目内不重名）> 主机名 > id。 */
const titleOf = (h) => h.label || h.name || h.id;
/** 待接入：主人在面板里建了、机器还没跑安装命令 —— 不能跑任务。 */
const PENDING_NOTE = "created in Remote Instance, but its machine has not connected yet — it cannot run jobs until someone runs the install command from Remote Instance on that machine";
/** 等批准（Ethan 2026-10-13）：机器重启后连上来了，允许之前不能跑任务，任务照离线排队；AI 不能替人答。
 *  项目的主机：卡片在项目聊天里等人点。主人 iPhone 插件里的那一台没有卡，主人在 Plugins › iPhone 里答。 */
const awaitingNote = () =>
  usesOwnerIphone()
    ? "it restarted and asks to reconnect — it cannot run jobs until your owner allows it under Plugins › iPhone (there is no card in the chat and you cannot answer it); jobs queue like offline"
    : "it restarted and asks to reconnect — it cannot run jobs until someone in the project allows it on the card in the chat (you cannot answer that card); jobs queue like offline";
/** 老程序：照常能跑任务，但没有重新接入批准；更新命令在面板的主机页签里。 */
const OUTDATED_NOTE = "outdated agent (old genkiai-assist — it works, but ask a person to update it with the command in Remote Instance)";

/** `--host` 依次认 id、备注名、主机名（后两者不分大小写）。人在对话里说的通常是备注名。 */
async function resolveHost(flagHost) {
  if (!flagHost) fail("--host <label|hostname|id> is required (see `genkiai-remote hosts`)");
  const { hosts } = await call("/internal/remote/hosts", {});
  const want = String(flagHost).trim().toLowerCase();
  const exact = hosts.find((h) => h.id === flagHost);
  if (exact) return exact;
  const byLabel = hosts.find((h) => h.label && h.label.toLowerCase() === want);
  if (byLabel) return byLabel;
  const byName = hosts.filter((h) => h.name.toLowerCase() === want);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) fail(`several hosts have the hostname "${flagHost}" — use the label or id: ${byName.map((h) => `${titleOf(h)} (${h.id})`).join(", ")}`);
  fail(hosts.length ? `no host "${flagHost}" — paired hosts: ${hosts.map((h) => `"${titleOf(h)}" (${h.id}, hostname ${h.name || "?"})`).join(", ")}` : "no host is paired with this project yet — ask the project owner to open the globe menu → Remote Instance → Create and run the install command on their machine");
}

// ─── 输出跟读 / 产物 ───────────────────────────────────────────────────

async function follow(jobId, { quiet = false } = {}) {
  let cursor = { out: 0, err: 0 };
  let last = null;
  for (;;) {
    const r = await call("/internal/remote/log", { jobId, out: cursor.out, err: cursor.err, wait: WAIT_MS });
    if (!quiet) {
      if (r.out) process.stdout.write(r.out);
      if (r.err) process.stderr.write(r.err);
    }
    cursor = r.next;
    last = r.job;
    if (FINISHED.has(r.job.state) && !r.out && !r.err) break;
  }
  return last;
}

function artifactDir(jobId) {
  return resolve(process.cwd(), ".genkiai-remote", jobId);
}

/** 按偏移分段取（Studio 一次至多回 4 MiB），写进同目录一个点开头的随机临时名（撞不上别的产物），收齐核 sha256，对上了才改名成 `to`。 */
async function download(jobId, name, to) {
  mkdirSync(dirname(to), { recursive: true });
  const tmp = join(dirname(to), `.${basename(to)}.${randomBytes(6).toString("hex")}.part`);
  const fd = openSync(tmp, "w", 0o600);
  const h = createHash("sha256");
  let off = 0;
  let total = null;
  let sha = null;
  try {
    do {
      if (off > 0) await sleep(CHUNK_GAP_MS);
      const r = await call("/internal/remote/get", { jobId, name, off }, { raw: true });
      total = Number(r.headers["x-genkiai-total-bytes"]);
      sha = r.headers["x-genkiai-sha256"] ?? null;
      if (!Number.isFinite(total) || Number(r.headers["x-genkiai-offset"]) !== off) throw new Error(`Studio answered ${name} with a bad offset`);
      if (!r.bytes.length && off < total) throw new Error(`Studio returned no bytes for ${name} at ${off}/${total}`);
      writeSync(fd, r.bytes);
      h.update(r.bytes);
      off += r.bytes.length;
    } while (off < total);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  const got = h.digest("hex");
  if (off !== total || (sha && got !== sha)) {
    rmSync(tmp, { force: true });
    throw new Error(`${name}: received ${off} of ${total} bytes, sha256 ${got} ≠ ${sha} — try \`genkiai-remote get ${jobId} ${name}\` again`);
  }
  renameSync(tmp, to);
  return { path: to, bytes: off, sha256: got };
}

/**
 * `--file`：按 1 MiB 一片送，最后一片带 `final` 与整份的 sha256（Studio 核对上了才认这份上传；整份先算好 —— 重发对齐时不会把一片算两遍）。
 * 断线重发的那一片 Studio 其实已经收了（回包丢在路上）⇒ 它回 409 `out_of_order` / `file_complete` 并带 fileId 与已收字节：按它对齐、接着送。
 */
async function upload(local, remote) {
  const size = statSync(local).size;
  const fd = openSync(local, "r");
  const buf = Buffer.alloc(UP_CHUNK);
  const h = createHash("sha256");
  for (let at = 0, n; at < size && (n = readSync(fd, buf, 0, Math.min(UP_CHUNK, size - at), at)) > 0; at += n) h.update(buf.subarray(0, n));
  const sha256 = h.digest("hex");
  const requestId = newRequestId();
  let fileId = null;
  let off = 0;
  let resyncs = 0;
  try {
    for (;;) {
      if (off > 0) await sleep(CHUNK_GAP_MS);
      const n = readSync(fd, buf, 0, Math.min(UP_CHUNK, size - off), off);
      if (n === 0 && off < size) throw new Error(`${local} changed while it was being sent`);
      const final = off + n >= size;
      let r;
      try {
        r = await call("/internal/remote/file", { name: remote, fileId, off, data: buf.subarray(0, n).toString("base64"), ...(fileId ? {} : { requestId }), ...(final ? { final: true, sha256 } : {}) });
      } catch (err) {
        const x = err?.body;
        if (err?.status !== 409 || typeof x?.fileId !== "string" || ++resyncs > 16) throw err;
        fileId = x.fileId;
        if (x.code === "file_complete") return { fileId, bytes: x.bytes };
        if (x.code !== "out_of_order" || !Number.isInteger(x.expected) || x.expected > size) throw err;
        off = x.expected;
        continue;
      }
      fileId = r.fileId;
      off = r.bytes;
      if (final) return { fileId, bytes: r.bytes };
    }
  } finally {
    closeSync(fd);
  }
}

async function collect(job, outPath = null) {
  const got = [];
  for (const a of job.artifacts ?? []) {
    const to = outPath && job.artifacts.length === 1 ? resolve(outPath) : resolve(outPath ?? artifactDir(job.id), a.name);
    got.push(await download(job.id, a.name, to));
  }
  return got;
}

function summary(job, got) {
  const when = job.endedAt && job.startedAt ? ` in ${((job.endedAt - job.startedAt) / 1000).toFixed(1)}s` : "";
  const exit = job.exit === null ? "" : ` exit ${job.exit}`;
  process.stderr.write(`genkiai-remote: job ${job.id} ${job.state}${exit}${when}${job.truncated ? " (output truncated at 64 MiB)" : ""}${job.error ? ` — ${job.error}` : ""}\n`);
  for (const g of got) process.stderr.write(`genkiai-remote: artifact ${g.path} (${g.bytes} bytes, sha256 ${g.sha256 ?? "?"})\n`);
}

const exitCodeOf = (job) => (job.state === "done" ? 0 : 2);

/** 插件房间的手机锁：`run` 至多排这么久（Bash 一次调用至多 10 分钟；`--file` 送上去的文件在 Studio 只留 10 分钟，排久了会过期）。 */
const LOCK_WAIT_DEFAULT_MS = 8 * 60_000;
const LOCK_WAIT_MAX_MS = 9 * 60_000;
/** 排队现状每隔这么久在 stderr 写一行。 */
const LOCK_NOTE_EVERY_MS = 30_000;
/** 排满 `--lock-wait` 还没轮到：退出码 75（再跑一次同一条命令，位置不丢）。 */
const EXIT_STILL_QUEUED = 75;

/** 发 run；插件房间没轮到（409 `phone_wait`）⇒ 接着问，直到轮到、排满 `budgetMs`、或 Studio 说排满 1 小时（`phone_busy`，照常报错）。 */
async function runInQueue(body, budgetMs) {
  const started = Date.now();
  let noted = 0;
  for (;;) {
    const left = Math.max(0, budgetMs - (Date.now() - started));
    try {
      const r = await call("/internal/remote/run", { ...body, lockWait: Math.min(WAIT_MS, left) });
      if (r.phoneLock?.waitedMs || noted) process.stderr.write(`genkiai-remote: got the iPhone after ${Math.round((Date.now() - started) / 1000)}s in the queue\n`);
      return r.job;
    } catch (err) {
      if (err?.body?.code !== "phone_wait") throw err;
      if (!noted || Date.now() - noted >= LOCK_NOTE_EVERY_MS) {
        process.stderr.write(`genkiai-remote: ${err.body.message} (waited ${Math.round((Date.now() - started) / 1000)}s)\n`);
        noted = Date.now();
      }
      if (Date.now() - started >= budgetMs) {
        fail(`${err.body.message} — still in the queue after ${Math.round(budgetMs / 1000)}s. Run the same command again to keep your place (it is kept while your turn runs, for up to 1 hour).`, EXIT_STILL_QUEUED);
      }
    }
  }
}

const isoLocal = (ms) => (ms ? new Date(ms).toISOString() : "?");
/** 通知里的文字（别人发来的）打印成一行：换行与控制字符换成可见的转义，伪造不出下一条记录。 */
const oneLine = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** 锁的现状给人看的几行。 */
function lockLines(lock) {
  const out = [];
  if (!lock.holder) out.push("iPhone lock: free");
  else out.push(`iPhone lock: held by ${lock.holder.you ? "you" : lock.holder.label} since ${isoLocal(lock.holder.since)}${lock.holder.busy ? " (its turn is running)" : lock.holder.idleSince ? ` (idle since ${isoLocal(lock.holder.idleSince)}; released 5 minutes after that)` : ""}`);
  lock.queue.forEach((w, i) => out.push(`  queue ${i + 1}: ${w.you ? "you" : w.label} since ${isoLocal(w.since)}`));
  if (lock.lent) out.push("  the notification reader is reading Notification Center now (a few seconds)");
  if (lock.humanUntil) out.push(`  your owner is using the phone in Plugins › iPhone — jobs wait until ${isoLocal(lock.humanUntil)}`);
  return out;
}

// ─── 动词 ──────────────────────────────────────────────────────────────

const VERBS = {
  async hosts(argv) {
    const { flags } = parseArgs(argv);
    const { hosts, enabled, limit } = await call("/internal/remote/hosts", {});
    if (flags.json) return process.stdout.write(JSON.stringify({ hosts, enabled, limit }, null, 2) + "\n");
    if (!enabled) process.stdout.write("Remote Instance is not enabled on this Studio (needs a public https address and the portal download address)\n");
    if (!hosts.length) {
      return process.stdout.write(
        usesOwnerIphone()
          ? "no host connected — your owner connects a Mac or Linux machine under Plugins › iPhone\n"
          : `no hosts paired (limit ${limit}) — the project owner creates one from the globe menu → Remote Instance → Create\n`,
      );
    }
    process.stdout.write(`${hosts.length}/${limit} hosts\n`);
    for (const h of hosts) {
      if (h.pending) {
        process.stdout.write(`"${titleOf(h)}"  ${h.id}  waiting  ${h.os || "?"}  (${PENDING_NOTE})\n`);
        continue;
      }
      const lastJob = h.jobs?.[0];
      const running = (h.jobs ?? []).filter((j) => j.state === "running" || j.state === "sent" || j.state === "queued").length;
      // 在线的那条照写 online；没在线又挂着重新接入请求 ⇒ 状态就是 awaiting approval
      const state = h.online ? "online " : h.awaiting ? "awaiting approval" : "offline";
      const awaiting = h.awaiting ? `  (${h.online ? "a newer boot is awaiting approval: " : ""}${awaitingNote()}; asked ${new Date(h.awaiting.since).toISOString()}${h.awaiting.keyChanged ? "; its machine key changed" : ""})` : "";
      process.stdout.write(`"${titleOf(h)}"  ${h.id}  ${state}  hostname=${h.name || "?"}  ${h.os}/${h.arch}  user=${h.user || "?"}  v${h.version || "?"}${h.lastSeenAt ? `  seen ${new Date(h.lastSeenAt).toISOString()}` : ""}  active=${running}${lastJob ? `  last job ${lastJob.id} ${lastJob.state}${lastJob.lastLine ? ` "${lastJob.lastLine.slice(0, 120)}"` : ""}` : ""}${awaiting}${h.outdated ? `  ${OUTDATED_NOTE}` : ""}${typeof h.memLoad === "number" ? `  mem ${h.memLoad}%` : ""}${h.guard ? `  guard ${h.guard.level === "stop" ? "stopped" : "warned"} ${new Date(h.guard.at).toISOString()}${h.guard.jobId ? ` job ${h.guard.jobId}` : ""}: ${String(h.guard.reason).slice(0, 200)}` : ""}\n`);
    }
  },
  async run(argv) {
    const { flags, cmd } = parseArgs(argv);
    const host = await resolveHost(flags.host);
    let script = flags["script-file"] ? readFileSync(resolve(flags["script-file"]), "utf8") : (cmd ?? []).join(" ");
    if (!script.trim()) fail("nothing to run — put the command after `--` or give --script-file <path>");
    const files = [];
    for (const spec of list(flags.file)) {
      const eq = spec.indexOf("=");
      const local = eq > 0 ? spec.slice(0, eq) : spec;
      const remote = eq > 0 ? spec.slice(eq + 1) : basename(local);
      if (!statSync(resolve(local)).isFile()) fail(`--file ${local} is not a regular file`);
      const up = await upload(resolve(local), remote);
      files.push({ name: remote, fileId: up.fileId });
    }
    const body = { hostId: host.id, script, shell: flags.shell ?? null, cwd: flags.cwd ?? null, timeoutMs: parseTimeout(flags.timeout), files, artifacts: list(flags.artifact), title: flags.title ?? undefined, requestId: newRequestId() };
    const job = await runInQueue(body, flags["lock-wait"] === undefined ? LOCK_WAIT_DEFAULT_MS : Math.min(LOCK_WAIT_MAX_MS, parseTimeout(flags["lock-wait"])));
    process.stderr.write(`genkiai-remote: job ${job.id} ${job.state} on ${titleOf(host)}${host.online ? "" : host.awaiting ? " (host awaiting approval — it runs when someone in the project allows it on the chat card)" : " (host offline — it runs when the host reconnects)"}\n`);
    if (flags["no-wait"]) return process.stdout.write(`${job.id}\n`);
    const done = await follow(job.id);
    const got = await collect(done);
    summary(done, got);
    process.exit(exitCodeOf(done));
  },
  async rename(argv) {
    const { flags, rest } = parseArgs(argv);
    const host = await resolveHost(flags.host);
    const label = flags.clear ? "" : rest.join(" ").trim();
    if (!flags.clear && !label) fail("give the new label after --host (or --clear to go back to the hostname)");
    // 同名重发无害（改成同一个名字 = 原样成功），不用 requestId
    const { host: after } = await call("/internal/remote/rename", { hostId: host.id, label });
    process.stdout.write(after.label ? `"${titleOf(host)}" is now called "${after.label}" (${after.id})\n` : `"${titleOf(host)}" has no label now — shown as its hostname "${after.name || after.id}" (${after.id})\n`);
  },
  async shot(argv) {
    const { flags } = parseArgs(argv);
    const host = await resolveHost(flags.host);
    const { job } = await call("/internal/remote/shot", { hostId: host.id, screen: Number(flags.screen ?? 0), requestId: newRequestId() });
    process.stderr.write(`genkiai-remote: screenshot job ${job.id} on ${titleOf(host)}\n`);
    const done = await follow(job.id, { quiet: true });
    const got = await collect(done, flags.o ?? null);
    summary(done, got);
    if (got[0]) process.stdout.write(`${got[0].path}\n`);
    process.exit(exitCodeOf(done));
  },
  async log(argv) {
    const { flags, rest } = parseArgs(argv);
    const jobId = rest[0] ?? fail("log <jobId> [--follow]");
    if (flags.follow) {
      const done = await follow(jobId);
      summary(done, []);
      process.exit(exitCodeOf(done));
    }
    let cursor = { out: 0, err: 0 };
    for (;;) {
      const r = await call("/internal/remote/log", { jobId, out: cursor.out, err: cursor.err, wait: 0 });
      if (r.out) process.stdout.write(r.out);
      if (r.err) process.stderr.write(r.err);
      cursor = r.next;
      if (!r.out && !r.err) {
        summary(r.job, []);
        return;
      }
    }
  },
  async signal(argv) {
    const { rest } = parseArgs(argv);
    const [jobId, kind] = rest;
    if (!jobId || !["term", "kill"].includes(kind)) fail("signal <jobId> term|kill");
    const { job, pending } = await call("/internal/remote/signal", { jobId, kind, requestId: newRequestId() });
    process.stdout.write(`${job.id} ${job.state}${pending ? " (host offline — the signal is delivered when it reconnects)" : ""}\n`);
  },
  async get(argv) {
    const { flags, rest } = parseArgs(argv);
    const [jobId, name] = rest;
    if (!jobId || !name) fail("get <jobId> <name> [-o path]");
    const g = await download(jobId, name, flags.o ? resolve(flags.o) : resolve(artifactDir(jobId), name));
    process.stdout.write(`${g.path}\n`);
  },
  /** 2026-11-24 · 主人 iPhone 插件的手机锁与推送记录（只在 Assistant 里、不带 --project）。 */
  async phone(argv) {
    const [sub, ...more] = argv;
    const { flags } = parseArgs(more);
    if (sub === "status") {
      const { lock, notes } = await call("/internal/remote/phone-status", {});
      if (flags.json) return process.stdout.write(JSON.stringify({ lock, notes }, null, 2) + "\n");
      const lines = lockLines(lock);
      if (notes) {
        lines.push(`notification records: watch ${notes.watch}${notes.retryAt ? ` (retry at ${isoLocal(notes.retryAt)})` : ""}${notes.error ? ` — ${notes.error}` : ""}`);
        lines.push(`  last arrival ${isoLocal(notes.lastArrivalAt)}, last read ${isoLocal(notes.lastReadAt)}${notes.lastReadMs ? ` (${(notes.lastReadMs / 1000).toFixed(1)}s)` : ""}${notes.lastReadError ? ` — ${notes.lastReadError}` : ""}${notes.pending ? ", a read is pending" : ""}`);
      }
      return process.stdout.write(lines.join("\n") + "\n");
    }
    if (sub === "release") {
      const { was, lock } = await call("/internal/remote/phone-release", {});
      process.stdout.write(`${was === 0 ? "released the iPhone" : was > 0 ? `left the queue (you were number ${was})` : "you did not hold the iPhone and were not in the queue"}\n${lockLines(lock).join("\n")}\n`);
      return;
    }
    if (sub === "notes") {
      const since = flags.since === undefined ? null : Number(flags.since);
      if (since !== null && (!Number.isInteger(since) || since < 0)) fail("--since takes the `next` number of the last read");
      const waitS = flags.wait === undefined ? 0 : Number(flags.wait);
      if (!Number.isFinite(waitS) || waitS < 0) fail("--wait takes seconds (at most 25)");
      const r = await call("/internal/remote/notes", { since, app: flags.app ?? null, limit: flags.limit === undefined ? undefined : Number(flags.limit), wait: Math.min(WAIT_MS, Math.round(waitS * 1000)), refresh: !!flags.refresh });
      if (flags.json) return process.stdout.write(JSON.stringify(r, null, 2) + "\n");
      for (const n of r.notes) {
        process.stdout.write(`#${n.seq} ${isoLocal(n.at)} [${oneLine(n.app)}${n.bundle ? ` ${n.bundle}` : ""}]${n.when ? ` (${oneLine(n.when)})` : ""} ${n.title ? `${oneLine(n.title)}: ` : ""}${oneLine(n.body)}\n`);
      }
      if (!r.notes.length) process.stdout.write(since === null ? "no notification records yet\n" : "no new notifications\n");
      const v = r.view;
      if (v && v.watch !== "running") process.stderr.write(`genkiai-remote: the notification watch is ${v.watch}${v.error ? ` — ${v.error}` : ""}; new notifications may be late\n`);
      if (r.refreshed) process.stderr.write("genkiai-remote: a read of Notification Center was started; ask again in about 30 s\n");
      process.stdout.write(`next ${r.next}\n`);
      return;
    }
    if (sub === "hook") {
      const [action, ...args] = more;
      const { flags: hf, rest: hrest } = parseArgs(args);
      const scopeOf = (h) => (h.apps.length ? h.apps.join(", ") : "all apps");
      const show = (h) => `${h.id}  [${scopeOf(h)}]  "${oneLine(h.title)}"  fired ${h.fired}×${h.firedAt ? `, last ${isoLocal(h.firedAt)}` : ""}\n    do: ${oneLine(h.prompt)}`;
      if (action === "list") {
        const { hooks } = await call("/internal/remote/phone-hook-list", {});
        if (hf.json) return process.stdout.write(JSON.stringify(hooks, null, 2) + "\n");
        process.stdout.write(hooks.length ? hooks.map(show).join("\n") + "\n" : "no notification hooks — add one with `genkiai-remote phone hook add --app <name> --prompt \"...\"` (or --all)\n");
        return;
      }
      if (action === "remove") {
        const id = hrest[0] ?? fail("phone hook remove <id> (see `genkiai-remote phone hook list`)");
        const { hooks } = await call("/internal/remote/phone-hook-remove", { id });
        process.stdout.write(`removed ${id}; ${hooks.length} hook(s) left\n`);
        return;
      }
      if (action === "add") {
        const apps = hf.all ? [] : list(hf.app);
        if (!hf.all && !apps.length) fail("say which apps: --app 微信 (repeat for more) — or --all for every app");
        const prompt = hf["prompt-file"] ? readFileSync(resolve(hf["prompt-file"]), "utf8") : hf.prompt;
        if (!prompt || !String(prompt).trim()) fail("say what to do when a notification arrives: --prompt \"...\" (or --prompt-file F)");
        const { hook, notes } = await call("/internal/remote/phone-hook-add", { apps, title: hf.title ?? null, prompt: String(prompt), requestId: newRequestId() });
        process.stdout.write(`added ${show(hook)}\nFrom now on a matching notification starts a turn of this assistant (on its task page, Logs), at most every 30 s per hook.\n`);
        if (notes && notes.watch !== "running") process.stderr.write(`genkiai-remote: the notification watch is ${notes.watch}${notes.error ? ` — ${notes.error}` : ""}; hooks fire only while it runs\n`);
        return;
      }
      fail("phone hook add (--app NAME... | --all) --prompt TEXT [--title T] | phone hook list | phone hook remove <id>");
    }
    fail("phone status | phone release | phone notes [--since N] [--app NAME] [--wait SECONDS] [--limit N] [--refresh] [--json] | phone hook add|list|remove");
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-remote — run work on the user's own Windows / Linux / macOS machine (paired by people in the project)

  --project <id>                                       Name the project (inside an Assistant: a project you can see; owner's turns only).
                                                       Inside an Assistant without it: your owner's iPhone plugin connection (the machine
                                                       connected under Plugins › iPhone); only an assistant that was never shared, in a turn
                                                       that runs for the owner (the owner's message or a scheduled task the owner set up)

  hosts [--json]                                       List hosts ("label", id, online, hostname, os/arch, user, version, jobs; "waiting" = not connected yet;
                                                       "awaiting approval" = restarted, a person must allow it on the chat card; "outdated agent" = old genkiai-assist)
  run --host <label|hostname|id> [--cwd DIR] [--timeout 10m] [--shell powershell|cmd|bash|sh]
      [--file local[=remote]]... [--artifact GLOB]... [--title T] [--no-wait] [--lock-wait 8m] -- <command...>
                                                       Run a command there; streams output; exit 0 = done, 2 = failed/killed/timeout/lost.
                                                       Owner's iPhone: waits in the phone queue first (up to --lock-wait; exit 75 = still
                                                       queued, run it again to keep your place)
      --script-file PATH                               Send a whole script instead of a one-line command
  shot --host <label|hostname|id> [--screen N] [-o out.png]
                                                       Screenshot of the host's display (default ./.genkiai-remote/<job>/screen-*.png)
  rename --host <label|hostname|id> <new label> | --clear
                                                       Change a host's label (unique in the project, max 32 characters)
  log <jobId> [--follow]                               Print a job's output (follow = wait until it ends)
  signal <jobId> term|kill                             Stop a running job
  get <jobId> <name> [-o path]                         Download an artifact (default ./.genkiai-remote/<job>/<name>)
  phone status [--json]                                Owner's iPhone: who holds the phone, who waits, the notification records' state
  phone release                                        Owner's iPhone: give the phone back now (or leave the queue)
  phone notes [--since N] [--app NAME] [--wait S] [--limit N] [--refresh] [--json]
                                                       Owner's iPhone: notifications (WeChat, SMS, ...) recorded by Studio, also under
                                                       Do Not Disturb. --since = the "next" of the last read; --wait ≤ 25 s for new ones
  phone hook add (--app NAME... | --all) --prompt TEXT [--title T] | phone hook list | phone hook remove <id>
                                                       Owner's iPhone: when a matching notification arrives, Studio starts a turn of this
                                                       assistant with it (no polling); the turn's reply is on the task page (Logs)

People in the project call hosts by their label (set by the project owner, or with rename); --host takes the label, hostname or id.
Files given with --file land in the job's working directory on the host; --artifact globs (relative to cwd) are
brought back when the job ends (32 MiB per file). Output is kept per job up to 64 MiB. Default timeout 10 minutes.
If Studio cannot be reached, every request is retried until it can (every 1s, after 10s every 5s, after 3 min every 30s).
Needs a live turn (GENKIAI_TURN_KEY in a project seat; in an Assistant, a turn that runs for its owner) and the seat token;
loopback only. See skills/remote-assist/SKILL.md.
`;

const [verb, ...rest] = ARGV;
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}" — try: hosts | run | shot | rename | log | signal | get | phone | help`);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
