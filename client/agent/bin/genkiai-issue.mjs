#!/usr/bin/env node
/**
 * genkiai-issue — 这个项目 Feature/Bug 看板的**外部写入口**（2026-09-04 Meng）。
 *
 * 为什么需要它：定时任务每小时同步一个外部任务系统（getder 之类）到看板时，需要一个**幂等**的写法 ——
 * 重复执行不能重复建档，而 `queue_items` MCP 工具是给对话席"按标题去重"用的，没有稳定键。
 * 这个 CLI 与 `genkiai-cron` 完全同形：走 `/internal/issue/*` 回环端点，不碰登录态、不需要 token；
 * 三条服务端约束同 cron（回环 only、**必须有在跑的轮且 nonce 就是那一轮的**、作者由服务端解析 ——
 * 条目挂在最近说话的队友名下）。
 *
 * 核心字段是 `--key <source>:<id>`：服务端按它 upsert —— 不存在就新建，存在就更新标题/正文，永不重复。
 * 状态只有 open / done 两态；`remove` 只**归档**，硬删留给人在看板上决定。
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
  process.stderr.write(`genkiai-issue: ${msg}\n`);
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

/** 正文：`--body` 直给，或 `--body-file` 读文件（看板正文 = Auto-Run 派发时的 prompt，通常由脚本维护成文件）。 */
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

function printItems(items, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
    return;
  }
  if (items.length === 0) {
    process.stdout.write("(no matching work items in this project)\n");
    return;
  }
  for (const it of items) {
    process.stdout.write(
      `${it.status === "done" ? "✔" : it.status === "archived" ? "▣" : "○"} ${it.id}  ${it.type.padEnd(7)} ${it.status.padEnd(9)} key=${it.key ?? "-"}  src=${it.source ?? "-"}  by=${it.createdByName}\n    ${it.title}\n`,
    );
  }
}

const VERBS = {
  async upsert(args) {
    const type = flagValue(args, "--type");
    const key = flagValue(args, "--key");
    const title = flagValue(args, "--title");
    const detail = bodyValue(args);
    const priority = flagValue(args, "--priority");
    const source = flagValue(args, "--source");
    if (!type || !key || !title || detail === null) fail("upsert needs --type bug|feature, --key <source>:<id>, --title and --body TEXT | --body-file PATH");
    if (!detail.trim()) fail("the body is empty — it is the prompt Auto-Run will execute, so it cannot be blank");
    const out = await httpJson("/internal/issue/upsert", {
      projectId: projectId(),
      key,
      type,
      title,
      ...(detail !== null ? { detail } : {}),
      ...(priority !== null ? { priority } : {}),
      ...(source !== null ? { source } : {}),
    });
    process.stdout.write(`${JSON.stringify({ id: out.id, key: out.key, created: out.created, status: out.status, attributedTo: out.attributedTo })}\n`);
  },
  async list(args) {
    const type = flagValue(args, "--type");
    const status = flagValue(args, "--status");
    const source = flagValue(args, "--source");
    const limit = flagValue(args, "--limit");
    const offset = flagValue(args, "--offset");
    // review#1：有界翻页（服务端默认 50、上限 200，与 queue_items list 同一口径）—— stdout 会落进席位的工具结果，
    // `--status all` 整队列一口气吐回正是 T218 治过的形状。
    const page = await httpJson("/internal/issue/list", {
      projectId: projectId(),
      ...(type !== null ? { type } : {}),
      ...(status !== null ? { status } : {}),
      ...(source !== null ? { source } : {}),
      ...(limit !== null ? { limit: Number(limit) } : {}),
      ...(offset !== null ? { offset: Number(offset) } : {}),
    });
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify(page, null, 2)}\n`);
      return;
    }
    printItems(page.items, false);
    if (page.truncated) {
      process.stdout.write(`(showing ${page.items.length} of ${page.matched} matching — continue with --offset ${page.nextOffset})\n`);
    }
  },
  async update(args) {
    const key = flagValue(args, "--key");
    if (!key) fail("update needs --key <source>:<id>");
    const status = flagValue(args, "--status");
    const title = flagValue(args, "--title");
    const detail = bodyValue(args);
    const type = flagValue(args, "--type");
    if (status === null && title === null && detail === null && type === null) fail("update needs at least one of --status open|done / --title / --body|--body-file / --type");
    const out = await httpJson("/internal/issue/update", {
      projectId: projectId(),
      key,
      ...(status !== null ? { status } : {}),
      ...(title !== null ? { title } : {}),
      ...(detail !== null ? { detail } : {}),
      ...(type !== null ? { type } : {}),
    });
    process.stdout.write(`${JSON.stringify({ id: out.id, key: out.key, status: out.status })}\n`);
  },
  async remove(args) {
    const key = flagValue(args, "--key");
    if (!key) fail("remove needs --key <source>:<id>");
    const out = await httpJson("/internal/issue/remove", { projectId: projectId(), key });
    process.stdout.write(`${JSON.stringify({ id: out.id, key: out.key, archived: out.archived, changed: out.changed })}\n`);
  },
  help() {
    process.stdout.write(USAGE);
  },
};

const USAGE = `genkiai-issue — this project's Feature/Bug board, written from scripts and scheduled tasks (idempotent)

  upsert --type bug|feature --key <source>:<id> --title T (--body TEXT | --body-file PATH) [--priority P0|P1|P2] [--source NAME]
  list   [--type bug|feature] [--status open|done|all] [--source NAME] [--limit N] [--offset N] [--json]
         (paged: default 50 per call, max 200; the footer / JSON "nextOffset" tells you where to continue)
  update --key <source>:<id> [--status open|done] [--title T] [--body TEXT | --body-file PATH] [--type bug|feature]
  remove --key <source>:<id>          # archives the item (people decide about deletion on the board)

  --key is the stable external key. upsert creates the item when the key is new and otherwise updates
  title/body/type in place — running the same sync again never files a duplicate. It prints JSON with
  "id" and "created": true|false so a report can say how many were added vs updated.
  --priority P0 puts a NEW item at the top of the queue; P1/P2 append (default). Existing items keep their slot.
  The body is exactly what Auto-Run executes for the item, so write it as the task prompt
  (task id, how to fetch details, branch and verification requirements).
  Status is only open|done; the item's creator is whoever last spoke in this project chat, and --source
  is shown on the board so synced items stand apart from hand-filed ones.

Requires a live turn (engine, chat or scheduled-task seat) and the GENKIAI_TURN_KEY of that turn — already in
your environment. Loopback only: no token to obtain and no /api/issue endpoint.
`;

const [verb, ...rest] = process.argv.slice(2);
const fn = VERBS[verb ?? "help"];
if (!fn) fail(`unknown verb "${verb}" — try: upsert | list | update | remove | help`);
try {
  await fn(rest);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
