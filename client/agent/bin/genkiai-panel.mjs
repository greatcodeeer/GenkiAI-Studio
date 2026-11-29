#!/usr/bin/env node
/**
 * genkiai-panel — 在聊天里画一张 HTML 面板的席位 CLI（T351 §A / §C3）。
 *
 * 与 `genkiai-mail` 同形：走 `/internal/panel/{draw,status}` 回环端点（seat token + 会话键 + 本轮凭据）。
 *   - Assistant 席：`GENKIAI_STAFF_KEY`（seatKey）验身；项目席：`GENKIAI_TURN_KEY`（本轮 nonce）验身。
 *   - 准入（人发起的聊天轮、只在主聊天、演示账号不行）、版式、语言全在服务端定。
 * `draw` 立刻返回 `{ id, version, state, queued }`，不等画完：页面由另一个绘制会话画，画好后聊天里的块自己换成页面。
 *
 * 环境：GENKIAI_SESSION_KEY / GENKIAI_SEAT_TOKEN / GENKIAI_STUDIO_PORT / GENKIAI_INTERNAL_ASK_URL 由 Studio 注入；缺会话键时从 staff 身份或 cwd 推导。
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { internalRequestOptions, internalTargetLabel, seatTokenHeaders } from "./internal-url.mjs";

const PORT = Number(process.env.GENKIAI_STUDIO_PORT ?? 9800);
const BASE = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${PORT}`;
const IS_STAFF = process.env.GENKIAI_STAFF_SEAT === "1" && !!process.env.GENKIAI_STAFF_ID;
/** draw 只登记、不等画完：一分钟足够（读素材也在这一分钟里）。 */
const REQUEST_TIMEOUT_MS = 60_000;

function fail(msg, code = 1) {
  process.stderr.write(`genkiai-panel: ${msg}\n`);
  process.exit(code);
}

function projectId() {
  if (process.env.GENKIAI_PROJECT_ID) return process.env.GENKIAI_PROJECT_ID;
  const m = process.cwd().match(/\/projects\/([^/]+)/);
  if (m) return m[1];
  fail("bad_session: cannot determine the session. Run genkiai-panel inside a seat (GENKIAI_SESSION_KEY is missing).");
}

/** 身份段：与 genkiai-mail 相同（会话键 + Assistant 席 seatKey / 项目席 turnKey）。 */
function identity() {
  const envKey = process.env.GENKIAI_SESSION_KEY ?? "";
  const sessionKey = envKey || (IS_STAFF ? `staff:${process.env.GENKIAI_STAFF_ID}` : `studio:${projectId()}`);
  if (sessionKey.startsWith("staff:")) return { sessionKey, seatKey: process.env.GENKIAI_STAFF_KEY ?? "" };
  return { sessionKey, turnKey: process.env.GENKIAI_TURN_KEY ?? "" };
}

/** 回执：2xx ⇒ JSON；≥ 400 ⇒ `code: message` 抛出。 */
function call(verb, body) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = JSON.stringify({ ...identity(), ...body });
    const req = http.request(
      {
        ...internalRequestOptions(BASE, `/internal/panel/${verb}`),
        method: "POST",
        headers: { ...seatTokenHeaders(), "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (buf += d));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch {
            /* raw */
          }
          const status = res.statusCode ?? 500;
          if (status >= 400 || !json || typeof json !== "object") {
            const code = typeof json?.code === "string" ? json.code : `http_${status}`;
            rejectPromise(new Error(`${code}: ${typeof json?.message === "string" ? json.message : buf.slice(0, 300) || `HTTP ${status}`}`));
          } else resolvePromise(json);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("gateway timeout")));
    req.on("error", (e) => rejectPromise(new Error(`cannot reach Studio gateway at ${internalTargetLabel(BASE)}: ${e.message}`)));
    req.write(payload);
    req.end();
  });
}

const KNOWN_FLAGS = new Set(["--brief", "--brief-file", "--id", "--title", "--asset"]);

/** 取一个旗标的值；旗标在但没值 ⇒ 报错（免得把下一个旗标当成值）。brief 可以以 `---` 开头，只拦已知旗标。 */
function flagValue(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return null;
  const v = args[i + 1];
  if (v === undefined || KNOWN_FLAGS.has(v)) fail(`bad_args: ${flag} needs a value`);
  return v;
}

/** `--asset` 可以重复：按出现顺序收齐。 */
function flagValues(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== flag) continue;
    const v = args[i + 1];
    if (v === undefined || KNOWN_FLAGS.has(v)) fail(`bad_args: ${flag} needs a value`);
    out.push(v);
    i++;
  }
  return out;
}

const VERBS = {
  async draw(args) {
    for (let i = 0; i < args.length; i += 2) {
      if (!KNOWN_FLAGS.has(args[i])) fail(`bad_args: unknown argument "${args[i]}" (see genkiai-panel help)`);
    }
    const briefInline = flagValue(args, "--brief");
    const briefFile = flagValue(args, "--brief-file");
    if (briefInline !== null && briefFile !== null) fail("bad_args: give --brief or --brief-file, not both");
    if (briefInline === null && briefFile === null) fail('panel_brief_empty: draw needs --brief "…" or --brief-file <path>');
    let brief = briefInline;
    if (briefFile !== null) {
      try {
        brief = readFileSync(briefFile, "utf8");
      } catch (err) {
        fail(`bad_args: cannot read --brief-file: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!brief || !brief.trim()) fail("panel_brief_empty: the brief is empty. Put every fact, number and label the page needs into it.");
    const id = flagValue(args, "--id");
    const title = flagValue(args, "--title");
    const assets = flagValues(args, "--asset");
    const r = await call("draw", { brief, ...(id ? { id } : {}), ...(title ? { title } : {}), ...(assets.length ? { assets } : {}) });
    process.stdout.write(`${JSON.stringify({ id: r.id, version: r.version, state: r.state, queued: r.queued === true })}\n`);
  },
  async status(args) {
    const id = flagValue(args, "--id");
    if (!id) fail("bad_args: status needs --id <panel id>");
    const r = await call("status", { id });
    process.stdout.write(`${JSON.stringify(r)}\n`);
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-panel — draw an HTML page that appears as a block in this chat

  draw (--brief "…" | --brief-file <path>) [--title "…"] [--asset <path>]...
                         New panel. Prints {"id","version","state","queued"} at once and does not
                         wait: the block shows "Drawing…" in the chat, then changes to the page by itself.
                         Keep writing your reply.
  draw --id hp_… (--brief "what to change" | --brief-file <path>) [--asset <path>]...
                         Adjust that panel: a new version appears as a new block; the old block keeps
                         the old version. queued=true means a drawing is running; this change follows it.
  status --id hp_…       {"id","title","state","version","readyVersion","queued","error"?};
                         state is drawing | ready | failed.
  help                   This text.

The brief: a separate drawing session draws the page. It cannot read files, the chat or the
project, so the brief must contain every fact, number, label and exact wording the page needs,
plus the structure you want (e.g. "a 3-column comparison, then a timeline"). Never put passwords,
private keys or tokens in a brief. Pages are static: no scripts, links, external images or fonts.
Layout (portrait for a phone, landscape for a browser) and language are set by Studio; leave them out.

Assets: image files (PNG, JPEG, GIF, WebP), at most 1.5 MB each and at most 6 per panel, named by
a path relative to the room root (the project root, or the Assistant's working directory).

Works only in a chat turn a person started, in the main chat. Errors print as "<code>: <message>"
with exit code 1: no_live_turn / panel_main_chat_only (scheduled task, Auto-Run or task Logs;
answer in text instead), panel_not_found, panel_bad_id, panel_brief_too_long, panel_version_limit,
panel_queue_full (changes already wait for this panel: wait for status ready, then send again),
panel_asset_unreadable / panel_asset_too_large / panel_asset_not_image / panel_too_many_assets,
demo_refused, stale_seat, bad_session.
`;

const [verb, ...rest] = process.argv.slice(2);
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}"\n${USAGE}`, 2);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
