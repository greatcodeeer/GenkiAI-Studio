#!/usr/bin/env node
// skills/review/prefetch.mjs
//
// Pulls the git context needed for review and emits it as a single JSON object
// on stdout. The main claude in the channel invokes this and pipes the output
// straight into cli.mjs, so reviewers see "what changed" without burning turns
// running git themselves.
//
// Two modes:
//
// 1. **staged mode (default)** — pre-push gate. Audits everything not yet
//    pushed: unpushed commits + the ENTIRE uncommitted working tree
//    (staged / unstaged / untracked contents — 与 Studio Diff 面板所见对齐，
//    2026-07-09 口径变更；untracked 逐文件附内容，二进制/超预算截断跳过).
//      node prefetch.mjs <absoluteProjectPath>
//
// 2. **range mode** — post-ship sanity check on already-pushed commits.
//    The reviewed scope is a `<base>..<head>` revision range (single `..`,
//    not `...`). Use this when you want a sanity re-look at code that's
//    already been pushed, without `git reset`-ing it back into staged.
//      node prefetch.mjs <absoluteProjectPath> --range <base>..<head>
//
//    Examples:
//      --range origin/main~1..origin/main      (last pushed commit)
//      --range 5eb19d8~1..5eb19d8              (specific commit)
//      --range origin/main~3..origin/main      (last 3 commits as one)
//
// 1b. **item-scoped staged mode** — staged mode narrowed to one work item
//    (Auto-Run review gate, Ethan 2026-08-14): `--since <rev>` replaces the
//    unpushed-pile sections with `<rev>..HEAD` (the commits this item
//    produced); the uncommitted working tree is still fully included.
//      node prefetch.mjs <absoluteProjectPath> --since <itemStartSha>
//
// Argv: node prefetch.mjs <absoluteProjectPath> [--range <base>..<head> | --since <rev>]
// Stdout: a single JSON object (consumed by cli.mjs over stdin).

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// untracked 内容预算：单文件 48KB、总量 120KB（超出的只留占位说明，reviewer 可自行 cat）
const UNTRACKED_FILE_CAP = 48_000;
const UNTRACKED_TOTAL_CAP = 120_000;

const projectPath = resolve(process.argv[2] ?? "");
if (!projectPath || !existsSync(projectPath)) {
  process.stderr.write(`prefetch.mjs: invalid project path "${projectPath}"\n`);
  process.exit(2);
}

let rangeSpec = null;
let sinceRev = null;
for (let i = 3; i < process.argv.length; i++) {
  if (process.argv[i] === "--range") {
    rangeSpec = process.argv[i + 1] ?? null;
    i++;
  } else if (process.argv[i] === "--since") {
    // Item-scoped staged mode (Ethan 2026-08-14): primary scope = commits
    // produced since <rev> + the entire uncommitted working tree, instead of
    // the whole unpushed pile. The Auto-Run orchestrator passes the HEAD sha
    // captured when the item started, so each review pass reads exactly this
    // item's change surface (unpushed history from earlier, already-reviewed
    // items stays out of the prompt).
    sinceRev = process.argv[i + 1] ?? null;
    i++;
  }
}
if (rangeSpec && sinceRev) {
  process.stderr.write("prefetch.mjs: --range and --since are mutually exclusive\n");
  process.exit(2);
}

function runGit(args) {
  return new Promise((res) => {
    // T320 · 读 diff 的子命令不执行仓库配置 / .gitattributes 点名的外部 diff 与 textconv：宿主跑手在固定席位回落时以平台身份跑，
    // 接入端注入的 GIT_CONFIG_COUNT 压得住 fsmonitor / hooks，压不住 textconv（只能靠命令行开关）
    const safe = ["diff", "log", "show"].includes(args[0]) ? [args[0], "--no-ext-diff", "--no-textconv", ...args.slice(1)] : args;
    const c = spawn("git", safe, { cwd: projectPath, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.setEncoding("utf8");
    c.stdout.on("data", (text) => (out += text));
    c.on("close", () => res(out));
    c.on("error", () => res(""));
  });
}

function parseNumstat(numstat) {
  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [add, rem] = line.split("\t");
    if (add && add !== "-") linesAdded += parseInt(add, 10) || 0;
    if (rem && rem !== "-") linesRemoved += parseInt(rem, 10) || 0;
    filesChanged++;
  }
  return { filesChanged, linesAdded, linesRemoved };
}

/** porcelain 引号路径解码。git core.quotePath 输出 C 风格转义（八进制 \ooo 字节），
 *  不是合法 JSON —— 中文等非 ASCII 文件名必须手工解字节再按 utf8 组装。
 *  （client/server/src/git-view.ts 有一份行为一致的拷贝——两处需同步修。） */
function decodePorcelainPath(p) {
  if (!p.startsWith('"') || !p.endsWith('"') || p.length < 2) return p;
  const inner = p.slice(1, -1);
  const bytes = [];
  const ESC = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== "\\") {
      for (const b of Buffer.from(c, "utf-8")) bytes.push(b);
      continue;
    }
    const n = inner[i + 1];
    if (n === undefined) {
      bytes.push(92);
      break;
    }
    if (n >= "0" && n <= "7") {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(ESC[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf-8");
}

/** 附带的 untracked 条目数上限（超出汇总为一条占位，防止上万文件把 prompt 撑爆）。 */
const UNTRACKED_LIST_CAP = 100;
/** 单文件读上限（先看 statSync 尺寸再读，超大文件不整读进内存）。 */
const UNTRACKED_READ_CAP = 2 * 1024 * 1024;

/** untracked 文件逐个附内容（主审对齐工作树全量）；二进制/超大/超预算 → 占位说明。 */
function collectUntracked(status) {
  const files = [];
  let budget = UNTRACKED_TOTAL_CAP;
  let omitted = 0;
  for (const line of status.split("\n")) {
    if (!line.startsWith("?? ")) continue;
    const path = decodePorcelainPath(line.slice(3).trim());
    if (files.length >= UNTRACKED_LIST_CAP || budget <= 0) {
      omitted++;
      continue;
    }
    try {
      const abs = join(projectPath, path);
      const size = statSync(abs).size;
      if (size > UNTRACKED_READ_CAP) {
        files.push({ path, note: `(large file, ${size} bytes — skipped; open it yourself if relevant)` });
        continue;
      }
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) {
        files.push({ path, note: `(binary, ${size} bytes — skipped)` });
        continue;
      }
      // 预算即上限：本文件最多附 min(单文件上限, 剩余预算)，总量严格不超 UNTRACKED_TOTAL_CAP
      const allowed = Math.min(UNTRACKED_FILE_CAP, budget);
      let body = buf.toString("utf-8");
      const truncated = body.length > allowed;
      if (truncated) body = body.slice(0, allowed);
      budget -= body.length;
      files.push({ path, body, ...(truncated ? { truncated: true } : {}) });
    } catch {
      files.push({ path, note: "(unreadable — skipped)" });
    }
  }
  if (omitted > 0) {
    files.push({ path: `(+${omitted} more untracked files)`, note: "(omitted — untracked list/content budget exhausted; run `git status` yourself if relevant)" });
  }
  return files;
}

async function mainStaged() {
  const shaRaw = (await runGit(["rev-parse", "HEAD"])).trim();
  const topSha = /^[0-9a-f]{40}$/.test(shaRaw) ? shaRaw : "INITIAL";

  // --since <rev>: resolve loudly up front. A base that no longer resolves
  // (history rewrite, wrong sha) must not silently fall back to the whole
  // unpushed scope — the caller believes it narrowed the review.
  let sinceBase = null;
  if (sinceRev) {
    if (topSha === "INITIAL") {
      process.stderr.write("prefetch.mjs: --since is meaningless in a repo with no commits\n");
      process.exit(2);
    }
    sinceBase = (await runGit(["rev-parse", `${sinceRev}^{commit}`])).trim();
    if (!/^[0-9a-f]{40}$/.test(sinceBase)) {
      process.stderr.write(`prefetch.mjs: --since failed to resolve "${sinceRev}"\n`);
      process.exit(2);
    }
  }

  // In --since mode the unpushed pile is deliberately NOT collected — the
  // whole point is to stop re-feeding earlier items' already-reviewed history
  // (which can be tens of thousands of lines) into every review pass.
  const [stagedDiff, unstagedDiff, unpushedLog, unpushedDiff, sinceLog, sinceDiff, status, numstat] = await Promise.all([
    runGit(["diff", "--cached"]),
    runGit(["diff"]),
    topSha === "INITIAL" || sinceBase ? Promise.resolve("") : runGit(["log", "--oneline", "@{u}..HEAD"]),
    topSha === "INITIAL" || sinceBase ? Promise.resolve("") : runGit(["diff", "@{u}..HEAD"]),
    sinceBase ? runGit(["log", "--oneline", `${sinceBase}..HEAD`]) : Promise.resolve(""),
    sinceBase ? runGit(["diff", `${sinceBase}..HEAD`]) : Promise.resolve(""),
    runGit(["status", "--porcelain", "-uall"]),
    topSha === "INITIAL"
      ? Promise.resolve("")
      : // --since stats span base→working tree (commits since base + uncommitted),
        // matching what the reviewer is actually shown.
        runGit(["diff", "--numstat", sinceBase ?? "HEAD"]),
  ]);

  const diffStats = parseNumstat(numstat);
  for (const line of status.split("\n")) {
    if (line.startsWith("?? ")) diffStats.filesChanged++;
  }

  const ctx = {
    mode: "staged",
    topSha,
    sinceBase,
    sinceSpec: sinceBase ? `${sinceBase.slice(0, 12)}..HEAD` : null,
    sinceLog,
    sinceDiff,
    stagedDiff,
    unstagedDiff,
    untrackedFiles: collectUntracked(status),
    unpushedLog,
    unpushedDiff,
    status,
    diffStats,
  };
  process.stdout.write(JSON.stringify(ctx));
}

async function mainRange(spec) {
  // Require single `..` (not `...` — symmetric diff has different semantics).
  if (!/^[^.]+\.\.[^.]+$/.test(spec) || spec.includes("...")) {
    process.stderr.write(`prefetch.mjs: --range requires "<base>..<head>" syntax with a single \`..\` (got "${spec}")\n`);
    process.exit(2);
  }
  const [baseRev, headRev] = spec.split("..");
  const rangeBase = (await runGit(["rev-parse", baseRev])).trim();
  const rangeHead = (await runGit(["rev-parse", headRev])).trim();
  if (!/^[0-9a-f]{40}$/.test(rangeBase) || !/^[0-9a-f]{40}$/.test(rangeHead)) {
    process.stderr.write(`prefetch.mjs: --range failed to resolve "${spec}" (base="${rangeBase}", head="${rangeHead}")\n`);
    process.exit(2);
  }

  const [rangeLog, rangeDiff, status, numstat] = await Promise.all([
    runGit(["log", "--oneline", spec]),
    runGit(["diff", spec]),
    runGit(["status", "--porcelain"]),
    runGit(["diff", "--numstat", spec]),
  ]);

  const diffStats = parseNumstat(numstat);

  const ctx = {
    mode: "range",
    rangeSpec: spec,
    rangeBase,
    rangeHead,
    topSha: rangeHead,
    rangeLog,
    rangeDiff,
    status,
    diffStats,
    stagedDiff: "",
    unpushedLog: "",
    unpushedDiff: "",
  };
  process.stdout.write(JSON.stringify(ctx));
}

const main = rangeSpec ? () => mainRange(rangeSpec) : mainStaged;

main().catch((e) => {
  process.stderr.write(`prefetch.mjs: ${e}\n`);
  process.exit(1);
});
