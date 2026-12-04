#!/usr/bin/env node
// skills/review/cli.mjs
//
// Launches the project-selected code reviewer (any model of the catalog: Claude, Codex, Gemini or a custom
// Anthropic-compatible endpoint) against the current project's
// uncommitted changes + top commit. The reviewer session is bound to
// projectPath in data/review-sessions.json — the main claude (in SKILL.md
// Step 1) decides resume vs fresh by asking the user with a button. For
// "fresh" the SKILL.md flow deletes the project's entry from the store before
// invoking this cli, so cli.mjs sees a clean miss and opens a new session.
// cli.mjs itself only does "load store: have entry → resume, no entry → fresh"
// — the resume/fresh decision is fully owned by SKILL.md.
//
// Argv: node cli.mjs <absoluteProjectPath> [--fresh] [--depth=quick|standard|thorough]
//                    [--angle=security] [--common-bugs=<path>] [--model=<id>] [--effort=<tier>]
//   --depth (default standard) picks the verification tier:
//     quick    — 1 reviewer call:  primary 5-lens review only (Auto-Run tier —
//                parameterized mode= calls default here per SKILL.md).
//     standard — 2 reviewer calls: primary review + one adversarial REFUTER pass
//                (fresh sessionless reviewer re-judges every finding:
//                CONFIRMED / PLAUSIBLE / REFUTED with quoted counter-evidence).
//     thorough — up to 6 calls: primary ∥ two fresh narrow ANGLE finders
//                (correctness-deep, cross-cutting-tracer) → merge+dedupe →
//                refuter → fresh-eyes SWEEP over the verified list (+refuter
//                for sweep additions when it finds any).
//   The reviewer session (resume memory) is only ever the primary pass; angle /
//   refuter / sweep runs are deliberately fresh and never touch the store.
//   --angle=security (T320, repeatable token form only) adds the `security`
//     ANGLES entry as one more fresh angle pass in parallel with the primary, at
//     ANY depth (thorough keeps its two fixed angles on top). Its findings carry
//     `angle: "security"` and are never below major. quick still runs no refuter.
//   --common-bugs=<path> (T320) feeds the project's known bug classes
//     (data/ai-common-bugs.json) as a document snapshot to every pass (primary,
//     angles, refuter, sweep) through context.mjs's shared budget. A missing /
//     unreadable / empty file is skipped silently: `commonBugs: null` plus one
//     `commonBugsSkipped` reason in the output.
//   --acceptance-file=<path> (2026-10-25 · the grade gate folded into review)
//     reads the item's FILED acceptance ({id, title, detail[, members]}) for the
//     manual / engine-run path; the host pipeline embeds the same object as the
//     `acceptance` key of the prefetched stdin JSON instead (file wins when both
//     are given). Lens 4 judges the diff against that text — three fail shapes
//     (not implemented / no evidence / evidence shallower than the criterion),
//     each tagged lens `acceptance` and floored to major by this cli. Without it
//     lens 4 falls back to PLAN.md `[x]` boxes and no floor applies.
// Stdin: the JSON object emitted by `skills/review/prefetch.mjs`
//        (topSha, stagedDiff, unstagedDiff, untrackedFiles, unpushedLog,
//         unpushedDiff, status, diffStats; optional `acceptance`).
//        cli.mjs no longer runs git itself — the main claude pre-fetches once
//        and pipes it in, so the diff path is observable in the channel.
//        Not read in --fresh mode.
// Stdout: a single JSON object (see end of main() for shape) — includes
//         `findings` (machine-parsed issue list, verdict-annotated when the
//         refuter ran), `refutation`, `angleReports`, `sweepReport`, `depth`,
//         `angles` (labels of the angle passes that ran, angleReports order),
//         `commonBugs` ({ path, chars } | null),
//         `timings` ({ totalMs, passes: [{ pass, ms }] } — one entry per model
//         pass that ran; angle passes overlap the primary).
//         In --fresh mode it is { ok, action:"fresh", projectPath, hadEntry }:
//         the SKILL.md 「全新 review」 branch calls this to drop the project's
//         entry through the hardened load/save instead of writing the store
//         inline.

import { runClaudeOnce } from "./claude-runner.mjs";
import { geminiScratchParent, runGeminiOnce } from "./gemini-runner.mjs";
import { prepareReviewContext, COMMON_BUGS_LABEL } from "./context.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, rename, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

let evidenceDirectory = null;

// 根不再钉母舰绝对路径（T256）：显式 `GENKIAI_ROOT` 覆盖 > 脚本自身位置上推两级
// （`<root>/skills/<skill>/<this>.mjs` ⇒ `<root>`）。母舰/开发树解析出来的就是仓根，与旧常量
// 逐字节相同、存量 store 不搬家；租户机上 skills 被播种到数据卷（`/mnt/genkiai-tenant/skills`），
// store 于是落在同一块可写卷上，而不是 Linux 上既不存在、也无权创建的 `/Users/...`
// —— 后者会让 saveStore 的递归 mkdir 在 `/Users` 处 EACCES，把已经跑完的一整轮结果丢掉。
const GENKIAI_ROOT = process.env["GENKIAI_ROOT"]?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Absolute once here, whatever GENKIAI_ROOT is: the Gemini runner records this path in its cleanup ledger.
const SESSION_STORE = resolve(GENKIAI_ROOT, "data", "review-sessions.json");

const argv = process.argv.slice(2);
const freshMode = argv.includes("--fresh");
const projectPath = resolve(argv.find((a) => !a.startsWith("--")) ?? "");
if (!projectPath || !existsSync(projectPath)) {
  console.log(JSON.stringify({ ok: false, error: "invalid_project_path", projectPath }));
  process.exit(1);
}
// Depth tier — strictly `--depth=<tier>` (single token, so it can never be
// mistaken for the projectPath positional). Bare/unknown values fail loud
// instead of silently reviewing at the wrong tier.
const depthArg = argv.find((a) => a.startsWith("--depth"));
const DEPTHS = ["quick", "standard", "thorough"];
const depth = depthArg ? (depthArg.match(/^--depth=(\w+)$/)?.[1] ?? "") : "standard";
if (!DEPTHS.includes(depth)) {
  console.log(JSON.stringify({ ok: false, error: "invalid_depth", hint: "use --depth=quick|standard|thorough (default standard)" }));
  process.exit(1);
}
// T320 · 按需加跑的角度（`--angle=<name>`，可重复）：宿主在高风险档传 security。与 depth 同一条规矩——只认单 token 形式，
// 未知名字大声失败（默默少跑一个角度 = 以为查过安全其实没查）。
const FLAG_ANGLES = ["security"];
const extraAngles = [];
for (const a of argv.filter((x) => x.startsWith("--angle"))) {
  const name = a.match(/^--angle=(\w+)$/)?.[1] ?? "";
  if (!FLAG_ANGLES.includes(name)) {
    console.log(JSON.stringify({ ok: false, error: "invalid_angle", hint: `use --angle=${FLAG_ANGLES.join("|")}` }));
    process.exit(1);
  }
  if (!extraAngles.includes(name)) extraAngles.push(name);
}
// T320 · 已知 bug 类清单的路径（`--common-bugs=<path>`）。旗标写坏（缺 `=`）大声失败；文件本身缺 / 读不了 / 空只是跳过
// （gatherContext 记一句原因），不拦 review —— 清单是线索，不是 review 的前提。
const commonBugsArg = argv.find((a) => a.startsWith("--common-bugs"));
const commonBugsPath = commonBugsArg ? (commonBugsArg.match(/^--common-bugs=(.+)$/)?.[1] ?? null) : null;
if (commonBugsArg && !commonBugsPath) {
  console.log(JSON.stringify({ ok: false, error: "invalid_common_bugs", hint: "use --common-bugs=<path to ai-common-bugs.json>" }));
  process.exit(1);
}
// 2026-10-25 · 条目立项原文（`--acceptance-file=<json>`，手工 / 引擎自跑路径；宿主管线改走 stdin 的 `acceptance` 键）。旗标写坏大声失败；
// 文件缺 / 读不了 / 形状不对只跳过并记一句原因（验收 lens 回退核 PLAN 的 [x]），不拦 review。
const acceptanceFileArg = argv.find((a) => a.startsWith("--acceptance-file"));
const acceptanceFilePath = acceptanceFileArg ? (acceptanceFileArg.match(/^--acceptance-file=(.+)$/)?.[1] ?? null) : null;
if (acceptanceFileArg && !acceptanceFilePath) {
  console.log(JSON.stringify({ ok: false, error: "invalid_acceptance_file", hint: "use --acceptance-file=<path to a {id, title, detail[, members]} JSON file>" }));
  process.exit(1);
}

// ─── store ───────────────────────────────────────────────────────────────────

async function loadStore() {
  let raw;
  try {
    raw = await readFile(SESSION_STORE, "utf-8");
  } catch (e) {
    if (e.code === "ENOENT") return {}; // first run — store doesn't exist yet
    throw e; // store exists but is unreadable (perms / IO) — fail loud rather
             // than proceed from an empty store and overwrite it on save
  }
  try {
    const parsed = JSON.parse(raw);
    // A valid store is a plain non-null object keyed by projectPath.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    // null / array / primitive — unusable shape; fall through to quarantine.
  } catch {
    // JSON.parse threw — corrupt content; fall through to quarantine.
  }
  // File exists but its content is unusable (corrupt JSON, or a non-object
  // shape from a half-written file or a bad manual edit). Do NOT silently
  // return {}: the next saveStore would overwrite this file from an empty
  // store and erase every other project's entry. Quarantine the bad file so
  // the damage is visible and recoverable, then start fresh. If even the
  // rename fails, throw rather than risk that overwrite.
  const quarantine = `${SESSION_STORE}.corrupt-${Date.now()}`;
  await rename(SESSION_STORE, quarantine);
  process.stderr.write(
    `[cli.mjs] session store ${SESSION_STORE} unreadable — quarantined to ${quarantine}, starting fresh\n`,
  );
  return {};
}

// Known gap: no lock. main() loads the store at start and writes the whole map back
// minutes later, so two concurrent reviews sharing one store (same Space) are
// last-writer-wins and can drop the other's resume entry; re-read + merge right
// before the write (or a lockfile) would fix it.
async function saveStore(store) {
  await mkdir(dirname(SESSION_STORE), { recursive: true });
  // Atomic write: serialize to a per-pid temp file in the same directory, then
  // rename over the target. rename(2) is atomic within a filesystem, so a
  // concurrent reader — or this process killed mid-write by !stop / idle
  // timeout / daemon restart — always sees either the old complete file or the
  // new complete file, never a half-written one that loadStore would quarantine.
  const tmp = `${SESSION_STORE}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(store, null, 2));
  await rename(tmp, SESSION_STORE);
}

// `--fresh` entry point: drop this project's entry so the next run opens a
// clean reviewer session. Routed through the same hardened loadStore / saveStore
// as every other write — SKILL.md no longer rewrites the store with an inline
// node -e (which collapsed parse failures to {} + a non-atomic whole-file
// writeFile, re-opening the very corruption window the hardening closes).
// loadStore quarantines a corrupt store here too, so --fresh on a damaged file
// isolates it instead of blindly overwriting.
async function resetEntry() {
  const store = await loadStore();
  if (!(projectPath in store)) return false;
  delete store[projectPath];
  await saveStore(store);
  return true;
}

// ─── stdin: prefetched context ────────────────────────────────────────────────

function readStdin() {
  return new Promise((res, rej) => {
    if (process.stdin.isTTY) {
      rej(new Error("missing_prefetched_context — pipe `prefetch.mjs <path>` into cli.mjs"));
      return;
    }
    let buf = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => res(buf));
    process.stdin.on("error", rej);
  });
}

// 立项原文的形状（宿主 `ReviewAcceptance` 同形）：id + title 必须是字符串，detail 缺省空串，members 只收形状合法的成员。
// 不合法 ⇒ null（验收 lens 回退核 PLAN 的 [x]），绝不拿半截对象冒充原文。
export function acceptanceOf(raw, source) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const str = (v) => (typeof v === "string" && v.trim().length > 0 ? v : null);
  const id = str(raw.id);
  const title = str(raw.title);
  if (!id || !title) return null;
  const detail = typeof raw.detail === "string" ? raw.detail : "";
  const members = Array.isArray(raw.members)
    ? raw.members
      .filter((m) => m && typeof m === "object" && !Array.isArray(m) && str(m.id) && str(m.title))
      .map((m) => ({ id: m.id, title: m.title, detail: typeof m.detail === "string" ? m.detail : "" }))
    : [];
  return { id, title, detail, ...(members.length > 0 ? { members } : {}), source };
}

// Full prefetched text is snapshotted by context.mjs; never head-truncate review scope.
async function gatherContext() {
  const raw = await readStdin();
  let prefetched;
  try {
    prefetched = JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid_prefetched_json: ${e}`);
  }

  const {
    mode = "staged",
    topSha = "INITIAL",
    rangeSpec = null,
    rangeBase = null,
    rangeHead = null,
    rangeLog = "",
    rangeDiff = "",
    sinceBase = null,
    sinceSpec = null,
    sinceLog = "",
    sinceDiff = "",
    stagedDiff = "",
    unstagedDiff = "",
    untrackedFiles = [],
    unpushedLog = "",
    unpushedDiff = "",
    status = "",
    diffStats = {},
    acceptance: stdinAcceptance = null,
  } = prefetched;

  // Current plan + contract only; historical ledgers are available via targeted reads.
  const docs = {};
  for (const name of [existsSync(join(projectPath, "PLAN.md")) ? "PLAN.md" : "STEP.md", "DESIGN.md"]) {
    const p = join(projectPath, name);
    if (existsSync(p)) {
      try {
        docs[name] = await readFile(p, "utf-8");
      } catch {
        // skip unreadable doc
      }
    }
  }

  // Standing-adjudication ledger (2026-08-14): the main-claude verdict half of the
  // last committed AUDIT.md — everything ABOVE the "## Codex Reviewer 报告" heading
  // (认可/存疑/推翻/carry-over dispositions). Fed to the reviewer so it stops
  // re-reporting findings the owner already ruled on (one repo finding was re-filed
  // 18 audits in a row purely because each fresh reviewer had no memory of the
  // ruling). The codex-report half is deliberately NOT fed — prior prose would
  // anchor a fresh reviewer far beyond the ledger's worth.
  let priorAudit = "";
  const auditPath = join(projectPath, "AUDIT.md");
  if (existsSync(auditPath)) {
    try {
      const rawAudit = await readFile(auditPath, "utf-8");
      const cut = rawAudit.search(/^##\s+Codex Reviewer 报告/m);
      priorAudit = (cut >= 0 ? rawAudit.slice(0, cut) : rawAudit).trim();
      const AUDIT_CAP = 16_000;
      if (priorAudit.length > AUDIT_CAP) {
        priorAudit = `${priorAudit.slice(0, AUDIT_CAP - 1_000)}\n\n...[truncated — open AUDIT.md for the rest]`;
      }
    } catch {
      // unreadable audit — skip; reviewer just reviews without the ledger
    }
  }

  // T320 · 项目的已知 bug 类（ai-common-bugs.json）：原文交给 context.mjs 当 document 快照，与 diff / 文档共用一份预算。
  // 缺 / 读不了 / 空 ⇒ 跳过，原因只留一句（输出的 commonBugsSkipped + stderr），review 照跑。
  let commonBugs = "";
  let commonBugsSkipped = null;
  if (commonBugsPath) {
    try {
      commonBugs = (await readFile(resolve(commonBugsPath), "utf-8")).trim();
      if (!commonBugs) commonBugsSkipped = "empty file";
    } catch (e) {
      commonBugsSkipped = e?.code ?? String(e?.message ?? e);
    }
    if (commonBugsSkipped) process.stderr.write(`[cli.mjs] --common-bugs ${commonBugsPath} skipped (${commonBugsSkipped})\n`);
  }

  // 2026-10-25 · 立项原文：stdin 的 `acceptance` 键（宿主管线并进 prefetch JSON）或 `--acceptance-file`（手工 / 引擎自跑）；文件优先。
  let acceptance = acceptanceOf(stdinAcceptance, "stdin");
  let acceptanceSkipped = null;
  if (acceptanceFilePath) {
    try {
      const fromFile = acceptanceOf(JSON.parse(await readFile(resolve(acceptanceFilePath), "utf-8")), "file");
      if (!fromFile) throw new Error("not an acceptance object ({id, title, detail[, members]})");
      acceptance = fromFile;
    } catch (e) {
      acceptanceSkipped = e?.code ?? String(e?.message ?? e);
      process.stderr.write(`[cli.mjs] --acceptance-file ${acceptanceFilePath} skipped (${acceptanceSkipped})\n`);
    }
  }

  return {
    acceptance,
    acceptanceSkipped,
    commonBugs,
    commonBugsSkipped,
    mode,
    topSha,
    rangeSpec,
    rangeBase,
    rangeHead,
    rangeLog,
    rangeDiff,
    sinceBase,
    sinceSpec,
    sinceLog,
    sinceDiff,
    docs,
    priorAudit,
    stagedDiff,
    unstagedDiff,
    untrackedFiles: Array.isArray(untrackedFiles) ? untrackedFiles : [],
    unpushedLog,
    unpushedDiff,
    status,
    filesChanged: diffStats.filesChanged ?? 0,
    linesAdded: diffStats.linesAdded ?? 0,
    linesRemoved: diffStats.linesRemoved ?? 0,
  };
}

// ─── prompt ──────────────────────────────────────────────────────────────────

// Scope payload section — shared verbatim by the primary reviewer and the
// fresh angle / refuter / sweep passes so every pass judges the same evidence.
function buildScopeSection(ctx) {
  const statusBlock = ctx.status
    ? `\`\`\`\n${ctx.status}\n\`\`\``
    : "(working tree clean)";

  const isRange = ctx.mode === "range";
  let scopeSection;
  let emptyNote = "";

  if (isRange) {
    const rangeLogBlock = ctx.rangeLog
      ? `\`\`\`\n${ctx.rangeLog}\n\`\`\``
      : "(no commits in range)";
    const rangeDiffBlock = ctx.rangeDiff
      ? `\`\`\`diff\n${ctx.rangeDiff}\n\`\`\``
      : "(empty diff)";
    scopeSection = `## Scope under review — POST-SHIP SANITY CHECK

The primary scope is the **commit range \`${ctx.rangeSpec}\`** (rangeBase \`${ctx.rangeBase}\` → rangeHead \`${ctx.rangeHead}\`). **These commits have already been pushed to origin.** This is a **post-ship sanity check, NOT a pre-commit gate.** The question you are answering is:

- Was the ship decision sound? Any post-ship blockers?
- If something needs fixing, is it a **follow-up fix** (a later commit is fine, no urgency) or a **hotfix / rollback** (real production impact, ship-the-fix-now)?

Do **NOT** phrase findings as "ready to commit" / "fix-then-commit" — the code is already out the door. Use the post-ship verdict vocabulary defined in Output format below.

The diff payload is inline below or available through the exact snapshot and index paths below. Re-run narrower views (\`git diff <path>\` / \`git log <file>\` / \`git blame <file>\`) only when you need extra historical context.

### Reviewed range: \`${ctx.rangeSpec}\`

### Commits in range (\`git log --oneline ${ctx.rangeSpec}\`)

${rangeLogBlock}

### Full diff in range (\`git diff ${ctx.rangeSpec}\`)

${rangeDiffBlock}

### Local working tree status (\`git status --porcelain\`) — informational only

${statusBlock}
`;
    if (!ctx.rangeDiff) {
      emptyNote = "**NOTE: The reviewed range produced an empty diff.** Either base == head, or the commits don't touch tracked files. Call this out in Summary. Still run the Pre-flight scan below.\n\n";
    }
  } else {
    const stagedBlock = ctx.stagedDiff
      ? `\`\`\`diff\n${ctx.stagedDiff}\n\`\`\``
      : "(empty — nothing staged)";
    const unstagedBlock = ctx.unstagedDiff
      ? `\`\`\`diff\n${ctx.unstagedDiff}\n\`\`\``
      : "(empty — no unstaged edits)";
    const untrackedBlock = ctx.untrackedFiles.length
      ? ctx.untrackedFiles
          .map((f) =>
            f.body != null
              ? `#### ${f.path}${f.truncated ? " (truncated)" : ""}\n\n\`\`\`\n${f.body}\n\`\`\``
              : `#### ${f.path}\n\n${f.note ?? "(no content)"}`,
          )
          .join("\n\n")
      : "(none)";
    const unpushedLogBlock = ctx.unpushedLog
      ? `\`\`\`\n${ctx.unpushedLog}\n\`\`\``
      : "(none — no unpushed commits, or no upstream configured)";
    const unpushedDiffBlock = ctx.unpushedDiff
      ? `\`\`\`diff\n${ctx.unpushedDiff}\n\`\`\``
      : "(empty — no unpushed commits, or no upstream configured)";

    if (ctx.sinceBase) {
      // Item-scoped staged mode (Ethan 2026-08-14): the committed half of the
      // scope is `<itemStartSha>..HEAD` — the commits this work item produced —
      // instead of the whole unpushed pile, which is earlier items' already-
      // reviewed work and only re-anchors reviewers on stale findings.
      const sinceLogBlock = ctx.sinceLog
        ? `\`\`\`\n${ctx.sinceLog}\n\`\`\``
        : "(no commits produced by this item yet)";
      const sinceDiffBlock = ctx.sinceDiff
        ? `\`\`\`diff\n${ctx.sinceDiff}\n\`\`\``
        : "(empty)";
      scopeSection = `## Scope under review — THIS WORK ITEM

The primary scope is **the change surface of ONE work item**: the commits in \`${ctx.sinceSpec}\` (produced since this item started at \`${ctx.sinceBase}\`) **plus the entire uncommitted working tree — staged, unstaged, and untracked files alike**. Older unpushed history from before this item is deliberately NOT attached: it is earlier, already-reviewed work. You may still open any file or run \`git log\`/\`git diff\` on older revisions when the item's changes interact with them — the narrowed scope is about what you are ASKED to judge, not what you are allowed to read.

The evidence below contains inline patches or snapshot references. Prefer those snapshots before running \`git diff\` yourself. Re-run narrower views (\`git diff <path>\` / \`git log <file>\` / \`git blame <file>\`) only when you need extra historical context.

### Commits produced by this item (\`git log --oneline ${ctx.sinceSpec}\`)

${sinceLogBlock}

### Full diff produced by this item (\`git diff ${ctx.sinceSpec}\`)

${sinceDiffBlock}

### Staged diff (\`git diff --cached\`)

${stagedBlock}

### Unstaged diff (\`git diff\`)

${unstagedBlock}

### Untracked files (full content, capped)

${untrackedBlock}

### Working tree status (\`git status --porcelain -uall\`)

${statusBlock}
`;
      if (!ctx.stagedDiff && !ctx.unstagedDiff && !ctx.untrackedFiles.length && !ctx.sinceDiff) {
        emptyNote = "**NOTE: The entire item scope is empty** — clean working tree and no commits since the item's start sha. State exactly that in Summary. Still run the Pre-flight scan below.\n\n";
      }
    } else {
      scopeSection = `## Scope under review

The primary scope is **everything not yet pushed**: unpushed commits **plus the entire uncommitted working tree — staged, unstaged, and untracked files alike** (2026-07-09 scope change: this matches exactly what the user sees in their Diff panel, so nothing visible to them escapes review). Untracked file contents are pre-attached below; entries marked (binary/omitted/unreadable) were not read.

The evidence below contains inline patches or snapshot references. Prefer those snapshots before running \`git diff\` yourself. Re-run narrower views (\`git diff <path>\` / \`git log <file>\` / \`git blame <file>\`) only when you need extra historical context.

### Staged diff (\`git diff --cached\`)

${stagedBlock}

### Unstaged diff (\`git diff\`)

${unstagedBlock}

### Untracked files (full content, capped)

${untrackedBlock}

### Unpushed commits (\`git log --oneline @{u}..HEAD\`)

${unpushedLogBlock}

### Unpushed full patch (\`git diff @{u}..HEAD\`)

${unpushedDiffBlock}

### Working tree status (\`git status --porcelain -uall\`)

${statusBlock}
`;
      if (!ctx.stagedDiff && !ctx.unstagedDiff && !ctx.untrackedFiles.length && !ctx.unpushedDiff) {
        emptyNote = "**NOTE: The entire scope is empty** — clean working tree and no unpushed commits. There is nothing to review since the last push; state exactly that in Summary. Still run the Pre-flight scan below.\n\n";
      }
    }
  }

  // 2026-10-25 · 立项原文挂在共享证据段里 ⇒ primary 的验收 lens 与 refuter 看到同一份；没给就没有这一段（验收 lens 回退核 PLAN 的 [x]）。
  const acceptanceSection = filedAcceptanceSection(ctx.acceptance);
  // T320 · 已知 bug 类挂在共享证据段的末尾 ⇒ primary / angle / refuter / sweep 四种 pass 看到的是同一份。
  // 写明它是线索不是证据：refuter 不能拿「清单里有这一类」当 CONFIRMED 的理由。
  const commonBugsSection = ctx.commonBugs
    ? `\n## ${COMMON_BUGS_LABEL}\n\nFailure shapes this project has recorded before (summary / scenario / solution). They are leads for where to look, not evidence: a change that resembles a class is a finding only when you verify the defect in the code under review, under the same quoting rules as everything else. Never cite this list as the evidence for a finding or a verdict.\n\n${ctx.commonBugs}\n`
    : "";
  return { scopeSection: `${ctx.evidenceInstructions ?? ""}\n\n${scopeSection}${acceptanceSection}${commonBugsSection}`, emptyNote, isRange };
}

export const ACCEPTANCE_LABEL = "Filed acceptance";
export const ACCEPTANCE_LENS = "acceptance";

// 立项原文段：条目 filing 时落库的 title + detail（组作业逐成员）。它是 reviewer 比 PLAN.md 多拿到的唯一输入 —— PLAN 的验收框是实现者自己写的。
function filedAcceptanceSection(acc) {
  if (!acc) return "";
  const indent = (text) => text.replace(/\n/g, "\n   ");
  const members = acc.members?.length
    ? `\n\nMembers of this work group (each member's own filed text is part of the acceptance):\n${acc.members.map((m, i) => `${i + 1}. [${m.id}] ${m.title}${m.detail ? `\n   ${indent(m.detail)}` : ""}`).join("\n")}`
    : "";
  return `\n## ${ACCEPTANCE_LABEL} (the item as filed — this is what the diff must satisfy)\n\nItem id: \`${acc.id}\`\nTitle: ${acc.title}${acc.detail ? `\n\nDetails:\n${acc.detail}` : ""}${members}\n\nThis text was written when the item was filed; the implementer cannot edit it. PLAN.md checkboxes are the implementer's own claims and are NOT the acceptance.\n`;
}

// 验收 lens 的正文：有立项原文 ⇒ 对着它核三问（三种 fail、每条 major）；没有 ⇒ 回退核 PLAN 的 [x]（手工 review 没给原文时）。
function acceptanceLens(ctx) {
  if (!ctx.acceptance) {
    return `### 4. Acceptance — task-completion truthfulness (lens tag \`${ACCEPTANCE_LENS}\`)
No filed acceptance text was supplied for this run. Fall back to the current task's acceptance items marked \`[x]\` in PLAN.md (STEP.md only in legacy projects without PLAN) — does the code really implement them? Any "claimed done but actually half-baked"? Any current acceptance boxes whose result contradicts the evidence? Do not require historical task blocks to be rewritten after later work changes the system.`;
  }
  return `### 4. Acceptance — the filed item text (lens tag \`${ACCEPTANCE_LENS}\`)
Judge the diff against the **${ACCEPTANCE_LABEL}** section in the scope above. Split that text into its concrete criteria (what the item says must happen, must not happen, or must be observable). For EACH criterion answer three questions, in order:
(a) **Implemented?** — the behavior exists in the diff (or already existed and is wired as the text says).
(b) **Proven?** — objective evidence exercises exactly this criterion: a regression test, a host-runnable \`Verify:\` script, a reproduced run with its output. "The code looks right" is not evidence.
(c) **Does the evidence ask what the criterion asks?** — not a weaker proxy: a check that still passes with the behavior absent, a source-text regex when the criterion is about runtime behavior, an assertion on a name or comment instead of the effect.
Exactly three fail shapes exist — **not implemented**, **implemented without evidence**, **evidence shallower than the criterion** — and each is a finding with lens \`${ACCEPTANCE_LENS}\` and severity \`major\` (the host counts them until they are fixed and verified). Quote the criterion text verbatim in \`evidence\` and point \`file:line\` at the implementation, test or script site that is missing or shallow. Do NOT invent requirements the text does not state, do NOT construct adversarial scenarios beyond what a criterion literally says, and do NOT fail a criterion that can only be observed after shipping (a production log window, TestFlight, a human eye, a real device) — list those under Open questions as "deferred: …". A criterion that is implemented and proven is not a finding; mention satisfied criteria only as a count in Summary.`;
}

// 2026-10-25 · 验收 lens 的 finding 在带了立项原文时一律 ≥ major：三种 fail（没实现 / 没证据 / 证据浅）都是闸要计数的，reviewer 自己标
// minor 不改变这个口径。没有立项原文（回退核 PLAN 的 [x]）时不抬。只抬 severity，其余字段原样。
// primary / angle / sweep 三个机器块入口都过这一道（review#1 2026-10-25：只套 primary 时，thorough 档 sweep 报的 acceptance minor
// 经 CONFIRMED 仍是 minor，宿主「只剩 minor」机械关闸把验收 fail 写成 Carry-over 不修）。守卫 smoke:lean-pipeline ④。
function floorAcceptanceFindings(machine, acceptance) {
  if (!machine || !acceptance) return machine;
  const floor = SEVERITY_RANK.major;
  const list = machine.list.map((f) =>
    String(f.lens).trim().toLowerCase() === ACCEPTANCE_LENS && SEVERITY_RANK[f.severity.trim().toLowerCase()] < floor ? { ...f, severity: "major" } : f,
  );
  return { ...machine, list };
}

function buildReviewerPrompt(ctx) {
  const docsSection = Object.entries(ctx.docs).length
    ? Object.entries(ctx.docs).map(([n, b]) => `### ${n}\n\n${b}`).join("\n\n---\n\n")
    : "(no PLAN/DESIGN docs present; STEP is the legacy plan fallback)";

  const { scopeSection, emptyNote, isRange } = buildScopeSection(ctx);

  const verdictVocab = isRange
    ? `"ship sound" (pushed code is fine as-is) / "follow-up fix" (address in a later commit, not urgent) / "hotfix needed" (real production impact, fix-the-ship-now) / "rollback" (commit should not have shipped, revert)`
    : `"ready to commit" / "fix-then-commit" / "do-not-commit"`;

  return `# Code Review Task

## Your role

You are a **read-only code reviewer**. **Never** invoke any tool that mutates files / repo state / the system (Write / Edit / NotebookEdit / git commit / git push / any destructive Bash). Your only deliverable is a written report. If you want to fix something, write it as a "suggested fix" inside the report.

Calling read-only tools (Read / Grep / Glob / read-only Bash like \`ls\` / \`cat\` / \`git log\` / \`git diff\` / \`git status\` / \`rg\`) to verify details is allowed and encouraged. You should actively open files in the repo to understand the surrounding code, especially when checking cross-cutting impact (see lens 2 below).

## Project directory

\`${projectPath}\`

You are already cwd'd here. Use relative or absolute paths freely.

## Project goal & current state (from project docs)

${docsSection}

${ctx.priorAudit ? `## Standing adjudications (main-claude verdict of the last audit)

${ctx.priorAudit}

The dispositions above are SETTLED rulings by the project owner's side of the pipeline. A finding listed there as 存疑/推翻 (rejected), accepted-as-is, or recorded as an (out-of-scope) carry-over must NOT be re-reported unless the cited code actually changed since that audit, or you have concrete NEW evidence the ruling did not consider. Re-reporting a standing ruling is noise, not diligence — it costs a full adjudication round downstream and erodes trust in real findings.

` : ""}${scopeSection}
${emptyNote}## Pre-flight: untracked candidate scan (cheap, mandatory)

Look at the \`git status\` block above. Entries prefixed with \`??\` are untracked — their contents are already attached in scope (unless marked binary/omitted/unreadable), so they get the same deep review as everything else. This Pre-flight is a separate, cheap **workflow check**: which of them look like real source that should be \`git add\`-ed vs local noise?

Classification (by filename; for attached files you may confirm with the content above):
- **Looks like new source code** (\`.ts\` / \`.tsx\` / \`.js\` / \`.mjs\` / \`.py\` / \`.go\` / \`.rs\` / \`skill.json\` / \`package.json\` / \`index.*\` / new files under \`skills/\` / \`src/\` / \`scripts/\`) → **add to candidate list** — likely AI-authored file that forgot \`git add\`.
- **Looks like noise** (\`.bak\` / \`.bak.*\` / \`.log\` / \`logs/\` / user data dirs / temp dumps) → skip; do not list.

Output a top section \`## Pre-flight: untracked candidates\`. If nothing qualifies, write a single line \`Pre-flight: clean\`. **Never pad the list with obvious noise.**

## Calibration — guard against false positives & hallucinated findings

This is at least as important as finding real issues. A reviewer who reports imaginary problems trains the user to discount reviews — that is **worse** than a quiet review that misses one minor item. **Aim for signal, not volume.**

Before you write down any issue:

1. **Verify, don't assume.** The diff hides unchanged context. If your concern depends on what surrounding code does, open the file (Read / Grep / Bash \`cat\` / \`git show\`) and confirm — do **not** flag based on the diff hunk alone when the surrounding (unshown) lines could disprove your hypothesis.

2. **Quote, don't paraphrase.** Every reported issue must cite a concrete \`file:line\` (or a copyable code excerpt that you literally read). If you can't quote it, you're guessing. Do **NOT** invent function names, file paths, type names, exported symbols, config keys, env var names, log field names, or API signatures — only refer to identifiers you've literally observed in the diff or via a tool call. If you're unsure of an exact spelling, look it up before naming it.

3. **Run the grep before claiming cross-cutting damage.** Before stating "X breaks caller Y" or "old field still referenced in Z", actually \`rg\`-search the repo and confirm the caller / reference exists *after* the diff is applied. Plausible-sounding speculation is exactly how reviewers manufacture false positives. "I assumed there must be callers" is not a finding.

4. **Calibrate severity honestly. When in doubt, downgrade.**
   - \`critical\`: confirmed bug breaking core functionality, security hole, or data loss — must be reproducible from the code shown.
   - \`major\`: confirmed user-visible bug, confirmed architectural drift, or confirmed cross-cutting break with named call sites.
   - \`minor\`: confirmed but small-impact issue.
   - \`nit\`: subjective preference / style.
   - **Uncertainty is not bug evidence.** If you're not sure the issue is real, drop one tier — never bump up "to be safe".

5. **Don't critique a fix the diff already applied.** If an earlier hunk introduces a problem and a later hunk in the same diff fixes it, the net result is fine — say nothing. Read the **whole** diff before writing issues.

6. **If you suspect but cannot verify, ask — don't accuse.** Put genuinely uncertain concerns under \`## Open questions\` (see Output format), phrased as "I couldn't verify whether X — worth checking", **not** under \`## Issues\`. Do **not** lump speculative concerns into the Issues section "just in case".

7. **Trust live contracts unless the diff contradicts them.** PLAN / DESIGN describe *intended* state. The diff matching them is alignment, not a problem to flag. Disagree with the design itself only with concrete contradicting evidence — don't second-guess approved design choices on aesthetic grounds. Check other relevant contracts (including ARCHITECTURE.md or a current VERIFY.md release claim) by targeted reads. Missing duplicate task-progress entries in STATUS / STEP / VERIFY or unrotated historical blocks are not findings; a changed requirement, interface, or architectural promise left inaccurate still is.

8. **Don't speculate about unattached contents.** Untracked entries marked (binary/omitted/unreadable) were not read — judge those by filename only, never guess what's inside. Attached untracked contents are fair game for real findings like any other change.

A short report with three high-confidence findings beats a long report with twelve low-confidence ones. False positives have a real cost: they erode the user's trust in this skill.

## Your job — five lenses

Cross-check the actual diff ("what was done") against the project docs ("what was supposed to be done") and judge across all five lenses:

### 1. Design alignment
Does the diff implement what DESIGN.md describes? Any architecture drift? Did the diff sneak in something DESIGN.md explicitly said *not* to do? **Invariants framed as "must / shall / throws / requires / never" in DESIGN.md need a corresponding enforcement in code** — a documented promise that the code silently lets pass is itself a design-alignment finding.

### 2. Cross-cutting impact (MANDATORY — actively investigate)
For every non-trivial symbol the diff changes — exported function, exported type, module-level constant, public method signature, return shape, config key name, log field name, JSON schema key — you **must** actively \`rg\` (or Grep) the rest of the repo for callers / importers / consumers and verify nothing was broken.

Two scope rules that catch what diff-only reading misses:
- **The enclosing function is in scope, not just the hunk.** For every hunk, Read the whole function/method it lives in — a bug on an unchanged line of a touched function is re-exposed by this diff and counts as a finding.
- **Removed-behavior audit.** For every line the diff DELETES or replaces, name the invariant/behavior it used to enforce (a guard, an error path, a validation, a return-value contract), then locate where the new code re-establishes it. If you can't find where, that missing invariant is a finding — deletions hide bugs better than additions.

Patterns to hunt aggressively:
- Function / method **signature** changed but only some call sites updated.
- Return **shape** changed (added / removed field, renamed key) but downstream code still reads the old shape.
- Config / state-file **key** renamed but old references remain (e.g. \`config.json\`, persisted JSON files under \`data/\`, env vars, topic fields).
- A function **removed or renamed**, with surviving imports / dynamic references / string-name lookups.
- **String-literal type / discriminated union / enum widened** (e.g. \`'foo' | 'bar'\` → \`'foo' | 'bar' | 'baz'\`) — the old narrow check-sites scatter across files in *multiple* syntactic forms: strict equality (\`x === "foo"\`), inequality (\`x !== "foo"\`), function-argument literals (\`fn("foo", …)\`), array literals (\`["foo", …]\`), shape-guard validators, persistence-layer legacy migration, admin / UI form validators, jsdoc references. **Single-pattern grep finds only one form.** Finding the first stale check-site is **not a stopping signal** — assume more siblings exist and re-sweep with different patterns until repeated passes return empty.
- Behavior change in a **shared helper** used by many callers — does each caller still hold up under the new behavior?
- Public surface of a **skill** (\`skill.json\` triggers, exported helpers, CLI args) changed — does the registry / loader still work?
- Persisted-state schema change without a migration — old on-disk records will fail to load.
- **Fabricated identifiers (AI hallucination in the diff itself)** — does the diff \`import\` / call / reference any function, type, field, config key, env var, or method that does **not** actually exist? AI-authored code routinely invents API shapes that look plausible but aren't real (wrong import path, made-up method name, imaginary type field, misspelled config key, half-remembered SDK shape).

  Verification strategy depends on what kind of identifier — **don't blindly judge "I rg'd and found nothing → critical"** (most external APIs live in \`node_modules\` and won't appear in repo \`rg\`):
  - **Local symbols, local imports, config keys, env vars, state-file fields, log field names** → \`rg\` the repo for the definition. Missing definition = **critical** (code can't run / config silently no-ops).
  - **External package APIs, SDK methods, library types** → repo-internal \`rg\` is the wrong tool. Verify via TypeScript type-check (tsc surfaces unknown property / wrong signature), \`node_modules/.../*.d.ts\` type files, the package's README or your own knowledge of the SDK. If you genuinely cannot confirm the API exists, put it under \`## Open questions\` — do **NOT** escalate to critical based on "I couldn't find it in this repo".
  - **Dynamic JSON / response shapes (e.g. \`response.data.choices[0].message.content\`)** → static repo verification is limited. Check against SDK docs if the shape is well-known; otherwise treat as Open question, not Issue.

  The classic AI trap: hallucinating a *plausible-looking* method name (\`client.foo.barAsync()\` when the real API is \`client.foo.bar()\`), or inventing a non-existent field on a known type. These are usually caught by tsc / package typings rather than by repo \`rg\` — use the right tool for the kind of identifier.

This is the most common AI-coding bug class — call it out aggressively. "I checked N callers of \`foo()\` and M of them still pass the old shape" is exactly the kind of finding to surface.

### 3. Architectural boundary
Does the diff respect the layered module model described in DESIGN.md (Interaction → Inbox Queue → Gateway/Router → Controller → Intelligence / Storage / Execution)? Is logic that belongs in layer X being implemented in layer Y? Are concerns leaking across module boundaries (e.g. interaction layer reaching into storage directly)? Was a new abstraction introduced where three repeated lines would have been cleaner (violates "delete before optimizing / minimal abstraction / no speculative code" first principles in DESIGN.md)? Does the diff introduce a parallel pathway for something a canonical helper already does?

AI tends to **dress simple operations in unnecessary layers** (helper around helper, wrapper around wrapper, factory for a single use, options object for a single boolean, generic class hierarchy for two concrete cases). Three repeated lines beat a premature abstraction. Flag this even when each individual layer "looks reasonable" — the question is whether the layering buys anything, not whether it's clean. Equivalent AI failure modes to call out: **overbuilt error handling** (try/catch around code that can't throw, fallbacks for impossible states), **speculative configurability** (config keys / flags / options no caller will ever set), and **defensive validation at internal boundaries** that trust internal callers already provide. These don't add safety, they add surface area.

${acceptanceLens(ctx)}

### 5. Code quality & residual risk
Bugs, security, performance, error handling, naming, readability, dead code, missing edge cases, missed regression paths, docs that should be updated alongside the code but weren't.

**Diagnostic log lines.** For each WARN / ERROR / end-of-lifecycle (terminal, summary) log line the diff adds or changes, check that it carries the values that explain why it fired — counts, sizes, durations, the reason — when they are in scope or cheap to keep. A line whose only variable fields are identifiers (everything else constant) forces the reader to rebuild the event from other lines: report it under this lens (minor; major when the item itself is a log-gap report). Never ask for content, secrets or payload bodies on a log line.

For live normative facts asserted in **multiple places** (jsdoc + DESIGN / ARCHITECTURE / SKILL prose + inline comments + user-facing config prompts), verify the affected promises stayed in sync after the change. Historical task/run records describe their own point in time and need no retrospective rewrite. Within a live contract, conflicting summary headers, tables, and file lists remain valid findings. Keep one task record in PLAN/AUDIT; do not request duplicate bookkeeping or archive rotation.

## Output format (strict)

\`\`\`
## Pre-flight: untracked candidates
<list (each line: \`- \\\`<path>\\\` — <one-line reason>\`), OR a single line "Pre-flight: clean". Never pad the list.>

## Summary
<2–4 sentences. Overall verdict: ${verdictVocab}. State which lens(es) drove the verdict.>

## Issues

### [severity] short title
- Location: <file>:<line> (concrete; never "somewhere in module X")
- Lens: <design-alignment | cross-cutting | architecture | acceptance | code-quality>
- Evidence: <a quoted code excerpt from the diff or a tool result that demonstrates the concern. If you cannot quote the exact code you object to, this issue does not belong here — move it to Open questions instead.>
- Problem: <one paragraph description>
- Suggested fix: <how to address>

(severity = critical / major / minor / nit; sort severity-descending; write "No issues found." if clean. Per the Calibration section: if you're not sure, **downgrade** the tier rather than upgrading.)

## Open questions (optional)
<Concerns you couldn't verify and want the user to double-check — *not* presented as confirmed bugs. Phrase each line as a hedged statement naming the specific symbol / file / behavior you couldn't verify, e.g. \`I couldn't verify whether X — worth checking\`. Omit the whole section if empty; do not write "None.".>

## Praise (optional)
<good practices worth keeping>
\`\`\`

${findingsJsonContract(true)}

In that same JSON object, include \`"coverage": {"complete": true, "uninspected": []}\` ONLY after inspecting the complete declared change scope and the relevant contract sections. If any required evidence remains unread, incomplete or unavailable, set complete to false and list those gaps as strings in uninspected. Do not equate zero findings with complete coverage. Missing or incomplete coverage prevents the host from treating this run as a clean review.

No pleasantries, no context recap, no disclaimers. Ship the report.`;
}

// Machine-readable mirror appended to every report — downstream (refuter pass,
// Studio rendering, AUDIT tables, Auto-Run fix loops) consumes this instead of
// re-parsing prose. Shared by the primary (verdict included) / angle / sweep
// (findings only) prompts.
function findingsJsonContract(withVerdict) {
  const shape = `{${withVerdict ? `"verdict": "<the exact verdict phrase from Summary>", ` : ""}"findings": [{"severity": "critical|major|minor|nit", "title": "<short title>", "file": "<repo-relative path>", "line": 123, "lens": "<lens tag>", "evidence": "<the quoted excerpt>", "problem": "<one sentence>", "fix": "<one sentence>"}]}`;
  return `## Machine block (MANDATORY — the very last thing in your reply)

Append a fenced \`json\` block mirroring your ${withVerdict ? "Issues" : "findings"} exactly (same items, same order, same severities; no items → empty array). Nothing may follow it.

\`\`\`json
${shape}
\`\`\``;
}

// Shared read-only + honesty preamble for the fresh sessionless passes (angle /
// refuter / sweep). Deliberately shorter than the primary prompt's Calibration —
// these are narrow single-purpose runs.
function passPreamble(role) {
  return `## Your role

You are a **read-only ${role}**. Never invoke anything that mutates files / repo state / the system — your only deliverable is the written output below. Read-only investigation (Read / Grep / Glob / \`rg\` / \`git log\` / \`git blame\` / read-only Bash) is expected and encouraged.

Hard honesty rules: quote what you literally read (never invent identifiers, paths, or line numbers); read the WHOLE diff before judging any hunk (a later hunk may fix an earlier one); when unsure, say so instead of asserting.

## Project directory

\`${projectPath}\` — you are already cwd'd here.`;
}

// ─── thorough-tier angle finders (fresh, narrow, parallel with the primary) ──

const ANGLES = {
  correctness: {
    label: "correctness-deep",
    body: `## Your single angle — deep line-level correctness

Hunt ONLY for concrete bugs in the changed code. Per hunk:
1. Read every changed line and ask: what input, state, timing, or platform makes this line wrong? (inverted conditions, off-by-one, null/undefined deref, missing await, falsy-zero \`||\` vs \`??\`, wrong-variable copy-paste, swallowed errors, unescaped regex metachars, boundary equalities with strict comparisons)
2. Read the ENTIRE enclosing function — unchanged lines of a touched function are in scope.
3. Removed-behavior audit: for every deleted/replaced line, name the invariant it enforced and find where the new code re-establishes it; missing = finding.
4. Language pitfalls for the file's language (JS/TS: NaN propagation, Number() coercion, closure-captured loop vars, floating promises; React: hook order, stale closures, effect deps; SQL: injection, NULL semantics).

Up to 8 findings, highest-confidence first. This angle does NOT cover design/architecture/docs — skip those even if you notice them.`,
  },
  crosscut: {
    label: "cross-cutting-tracer",
    body: `## Your single angle — cross-cutting impact tracing

For each function/type/constant/config key/schema field the diff changes, \`rg\` the repo for its callers, importers, and consumers, and verify each one still holds:
- signature/return-shape changes with un-updated call sites;
- renamed/removed symbols with surviving references (imports, dynamic lookups, string names, docs that executable code reads);
- widened string-literal unions / enums whose old narrow check-sites survive in OTHER syntactic forms (===, !==, array literals, validators, persisted data) — one grep pattern is never enough, re-sweep until passes come back empty;
- shared-helper behavior changes that break specific existing callers (name them);
- persisted-state/schema changes without migration for existing on-disk data;
- identifiers the diff references that do not exist (hallucinated imports/methods/fields) — verify local symbols via rg, external APIs via typings, and put unverifiable external shapes in notes instead of findings.

Up to 8 findings, each naming the exact caller/reference that breaks. Skip pure style/design commentary.`,
  },
  // T320 · 只经 `--angle=security` 起跑（宿主在高风险档传）。不在 thorough 的固定角度里：没要就不烧这一枪。
  // minSeverity：prompt 要求只报 critical / major，解析后再把低于 major 的抬到 major（这个角度的契约就是「报了就至少 major」）。
  security: {
    label: "security",
    minSeverity: "major",
    body: `## Your single angle — security

Hunt ONLY for exploitable security defects that the changed code introduces or re-exposes (unchanged lines of a touched function are in scope):
- credentials and secrets: tokens / keys / passwords / cookies reaching logs, prompts, URLs, argv, error messages, persisted files, responses or a less-privileged process; missing redaction; secrets readable by a party that should not hold them;
- injection: shell / command (string-built exec, shell:true, unquoted interpolation), SQL, path or glob, regex, HTML / script, and prompt injection where repository, user or remote text reaches an instruction channel or a privileged tool;
- path traversal: externally controlled paths joined without normalisation and a containment check (\`..\`, absolute paths, symlinks, encoded separators), including archive extraction and file serving;
- permission surfaces: authentication / authorisation missing, bypassable, or checked after the action; new endpoints, sockets, IPC, files or directories created with broader access or mode than needed; seat / platform, unit / tenant or project / project boundaries crossed;
- protocol validation: untrusted input (HTTP / WebSocket bodies, headers, JSON from a model or a remote host, env, CLI output) used without type, shape, size or origin checks; unbounded sizes or counts that enable denial of service;
- exfiltration channels: data leaving its trust boundary (outbound requests, push payloads, shared logs, cross-tenant caches, error reports) that should not.

For each finding name the attacker (who controls the input), the entry point (file:line) and the concrete impact. Report ONLY \`critical\` or \`major\` severity — something you would rate minor or nit does not belong in this pass, and hardening advice without a concrete exploit path is not a finding.

Up to 8 findings, highest-confidence first. Skip correctness, design and docs commentary that has no security impact.`,
  },
};
// thorough 档固定的两个角度；`--angle=` 加跑的在它们之后（angleReports / angles 同序）。
const THOROUGH_ANGLES = ["correctness", "crosscut"];
const SEVERITY_RANK = { nit: 0, minor: 1, major: 2, critical: 3 };

// 角度 pass 的 findings 由 cli 打角度标签、按该角度的最低档抬 severity（其余字段原样）。`angle` 与 verdict 一样归 cli：
// 入口 stripFinderJudgment 已剥掉 finder 自填的那份，这里只给 security 角度写，machine block 其余不变。
function tagAngleFindings(angleKey, machine) {
  const angle = ANGLES[angleKey];
  if (!machine || !angle.minSeverity) return machine;
  const floor = SEVERITY_RANK[angle.minSeverity];
  const list = machine.list.map((f) => ({
    ...f,
    ...(SEVERITY_RANK[f.severity.trim().toLowerCase()] < floor ? { severity: angle.minSeverity } : {}),
    angle: angleKey,
  }));
  return { ...machine, list };
}

function buildAnglePrompt(angleKey, scopeSection) {
  const angle = ANGLES[angleKey];
  return `# Focused Review Pass — ${angle.label}

${passPreamble("bug finder running one narrow review angle")}

${scopeSection}
${angle.body}

## Output format (strict)

Brief notes (a few lines max — what you swept, what came up empty), then:

${findingsJsonContract(false)}`;
}

// ─── adversarial refuter (standard & thorough tiers) ─────────────────────────

// `findings` and `unparsedReports` may BOTH be present: any pass (primary or
// angle/sweep) whose machine findings are absent or incomplete still has its
// prose face the refuter — dropping either subject lets findings ship
// unverified. `unparsedReports` is a list of { label, report } so one refuter
// call can judge several damaged-machine-block passes at once.
function buildRefuterPrompt(findings, unparsedReports, scopeSection) {
  const sections = [];
  if (findings) {
    sections.push(`## Findings under verification (JSON)

\`\`\`json
${JSON.stringify({ findings }, null, 1)}
\`\`\``);
  }
  for (const r of unparsedReports ?? []) {
    sections.push(`## Report under verification — ${r.label} (this pass's machine findings are absent or incomplete — judge every finding it describes${findings ? " as well" : ""})

${r.report}`);
  }
  const subject = sections.join("\n\n");

  return `# Adversarial Verification Pass

${passPreamble("verifier whose default stance is that each finding below is WRONG")}

A separate reviewer produced the findings below against the same scope. Your job is the opposite of theirs: for EACH finding, actively try to REFUTE it against the real codebase — open the cited file, check the quoted evidence is really there, check whether surrounding/unchanged code, another hunk of the same diff, or an existing guard already handles the claimed problem.

${scopeSection}
${subject}

## Verdict rules (exactly one per finding)

- **CONFIRMED** — you independently reproduced the reasoning: name the inputs/state that trigger it and quote the code path (file:line) that fails.
- **PLAUSIBLE** — the mechanism is real but the trigger is unverifiable from the repo alone (timing, env, external service); state what would settle it.
- **REFUTED** — factually wrong: the quoted code doesn't say that, an existing guard covers it, or a later hunk already fixes it. QUOTE the disproving line (file:line) — no quote, no refutation.

Also refute on bad evidence: if a finding's quoted excerpt is misquoted or cites identifiers that don't exist, that alone is REFUTED (note why).

A finding with lens \`acceptance\` claims the item's filed acceptance text (the "Filed acceptance" section above) is not met. It is REFUTED only when that criterion IS implemented AND proven by evidence that asks what the criterion asks — quote the test, script or run that proves it. "The code looks right" does not refute a missing-evidence finding, and a criterion the filed text does not state is REFUTED as invented.

## Output format (strict)

Per finding one short paragraph (\`[index] VERDICT — reasoning with file:line\`), then the machine block as the very last thing in your reply:

\`\`\`json
{"verdicts": [{"index": 0, "verdict": "CONFIRMED|PLAUSIBLE|REFUTED", "note": "<one sentence>", "evidence": "<file:line quote>"}]}
\`\`\`

Index rule: \`index\` refers to the JSON findings array position. Issues judged from a prose report (no JSON entry) use \`"index": null\` plus a \`"title"\` field quoting the issue's heading.`;
}

// ─── fresh-eyes sweep (thorough tier) ────────────────────────────────────────

function buildSweepPrompt(verifiedFindings, scopeSection) {
  return `# Gap Sweep Pass

${passPreamble("fresh reviewer whose ONLY job is defects NOT already on the list below")}

Prior passes over the same scope already produced (and adversarially verified) this list — do NOT re-derive, re-confirm, or re-litigate anything on it:

\`\`\`json
${JSON.stringify({ knownFindings: verifiedFindings.map((f) => ({ title: f.title, file: f.file, line: f.line })) }, null, 1)}
\`\`\`

${scopeSection}
## What to hunt (classic first-pass misses)

Moved/extracted code that dropped a guard or anchor on the way; setup/teardown asymmetry (opened but not closed on early-exit paths); config/default value flips; boundary equalities (\`>\` vs \`>=\` at watermarks/cursors); state written before validation with no rollback on failure; error paths that leave partial state; version/compat skew between components shipped separately.

Up to 8 NEW findings. Nothing new → empty findings array; do not pad.

## Output format (strict)

Brief notes, then:

${findingsJsonContract(false)}`;
}

// ─── machine-block parsing / merging ─────────────────────────────────────────

// Pull the LAST fenced json block out of a codex reply. Tolerant by design:
// null on absence/parse-failure — prose report stays authoritative, downstream
// just loses the structured mirror. KEEP IN SYNC with bugfinder/cli.mjs's copy
// (same inlining convention as EFFORT_SCALES).
function parseMachineJson(text) {
  if (!text) return null;
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  if (!blocks.length) return null;
  try {
    const parsed = JSON.parse(blocks[blocks.length - 1][1]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// A usable machine finding must satisfy the FULL contract the prompt demands
// (findingsJsonContract): loose intake bites downstream — entries missing
// `line` used to pass and then collide in dedupeFindings under the same
// "file:?" loc key (distinct real issues in one file silently merged into
// one), and junk severity/empty evidence flowed into AUDIT.md as-is. Anything
// off-contract counts as dropped in machineFindings, which routes the whole
// safety net: droppedFindings 记账 + primary prose fallback + aux prose 送
// refuter. Severity is matched case-insensitively but NOT rewritten.
const FINDING_SEVERITIES = new Set(["critical", "major", "minor", "nit"]);
function isFindingShape(f) {
  if (f == null || typeof f !== "object") return false;
  const str = (v) => typeof v === "string" && v.trim().length > 0;
  return (
    str(f.title) &&
    str(f.file) &&
    Number.isInteger(f.line) &&
    f.line >= 1 &&
    typeof f.severity === "string" &&
    FINDING_SEVERITIES.has(f.severity.trim().toLowerCase()) &&
    str(f.lens) &&
    str(f.evidence) &&
    str(f.problem) &&
    str(f.fix)
  );
}

// Machine-block fields arrive from an LLM: structurally-valid JSON with wrong
// TYPES ({"findings": "none"}, {"verdicts": "all good"}) must degrade exactly
// like a missing block — never crash a .filter, never impersonate "parsed
// clean". Returns null when there is no findings ARRAY at all; otherwise
// { list, dropped }: malformed entries are COUNTED in `dropped` instead of
// vanishing (their content still lives in that pass's prose report — callers
// record the count so Step 3 knows to look there, and the primary treats
// dropped>0 as "prose must go to the refuter too"). Entries are stripped of
// finder-supplied judgment fields (see stripFinderJudgment).
function machineFindings(parsed) {
  const raw = parsed?.findings;
  if (!Array.isArray(raw)) return null;
  const list = raw.filter(isFindingShape).map(stripFinderJudgment);
  return { list, dropped: raw.length - list.length };
}

// verdict/refuterNote are refuter-owned, sweep / angle are cli-owned: a finder machine
// block that ships them pre-filled would self-certify — a planted
// "verdict":"CONFIRMED" survives annotateVerdicts misses and dodges
// stampUnverified's `== null` check, impersonating a verified finding exactly
// when the refuter failed or skipped it. Strip at intake; only this cli
// writes these fields.
function stripFinderJudgment(f) {
  const { verdict, refuterNote, sweep, angle, ...rest } = f;
  return rest;
}
function machineVerdicts(output) {
  const v = parseMachineJson(output)?.verdicts;
  return Array.isArray(v) ? v : null;
}

// The only verdicts a refuter may hand down. Anything else ("UNKNOWN", "",
// prose musings) is dropped on write-back so stampUnverified catches the
// finding — an invented verdict must not impersonate a valid judgment.
// Case-insensitive on intake, canonical uppercase out.
// KEEP IN SYNC with bugfinder/cli.mjs.
const REFUTER_VERDICTS = new Set(["CONFIRMED", "PLAUSIBLE", "REFUTED"]);
function normalizeVerdict(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toUpperCase();
  return REFUTER_VERDICTS.has(v) ? v : null;
}

// Dedupe across passes: same file+line, or same normalized title, = same
// finding. T320 · 并条不丢档：一组重复里留「最站得住」的那份——没被 REFUTED 的
// 先于被推翻的（判决只在 sweep 合并时才有），其次 severity 高的（critical >
// major > minor > nit），同档留先到的（primary 排在最前，平常就是它）；留下的
// 那份整条原样（正文、判决、sweep 标记都是同一个 pass 的，不拼接），只把来源
// 标记 `angle` 从没被推翻的副本并进来。旧的「先到者全胜」在 primary 报 minor、
// security 角度同一处报 major 时留下 minor 且丢了 angle，宿主「只剩 minor」的
// 机械关闸就会放过一个安全 major；refuter 也该判那条 major 的论证，而不是挂着
// major 的 nit 正文。重复条目自己的键不登记（与旧行为同：不做传递合并）。
// 返回新对象，不改入参。
function severityRank(s) {
  return SEVERITY_RANK[String(s ?? "").trim().toLowerCase()] ?? -1;
}
function isRefutedFinding(f) {
  return String(f?.verdict ?? "").trim().toUpperCase() === "REFUTED";
}
function dedupeFindings(list) {
  const slot = new Map(); // key → out 下标
  const out = [];
  for (const f of list) {
    // line 经 isFindingShape 保证为正整数——loc 键不再有 "file:?" 这种缺行黑洞
    // （旧形态会把同文件多条缺行的真问题静默并成一条）
    const keys = [`loc:${f.file}:${f.line}`, `title:${f.title.toLowerCase().replace(/\s+/g, " ").trim()}`];
    const hit = keys.map((k) => slot.get(k)).find((i) => i !== undefined);
    if (hit === undefined) {
      for (const k of keys) slot.set(k, out.length);
      out.push({ ...f });
      continue;
    }
    const kept = out[hit];
    const promote = isRefutedFinding(kept) !== isRefutedFinding(f) ? isRefutedFinding(kept) : severityRank(f.severity) > severityRank(kept.severity);
    const angle = [kept, f].find((x) => x.angle && !isRefutedFinding(x))?.angle;
    const rep = promote ? { ...f } : kept;
    if (angle && !rep.angle) rep.angle = angle;
    out[hit] = rep;
  }
  return out;
}

// Fold refuter verdicts back into the findings they judged (by index).
// Write-back is whitelist-gated: an off-enum verdict leaves the finding
// verdict-less, which stampUnverified then flags.
function annotateVerdicts(findings, verdicts) {
  if (!findings || !Array.isArray(verdicts)) return;
  for (const v of verdicts) {
    const f = typeof v?.index === "number" ? findings[v.index] : null;
    const verdict = normalizeVerdict(v?.verdict);
    if (!f || !verdict) continue;
    f.verdict = verdict;
    if (typeof v.note === "string" && v.note) f.refuterNote = v.note;
  }
}

// A refuter stage was ATTEMPTED for these findings but produced no judgment —
// process failure, missing machine block, or a verdicts array that skipped
// indices. Stamp the holes so "no verdict" can never impersonate "passed
// verification". (quick-tier findings stay verdict-less by design: no refuter
// is attempted there, and absence means "tier doesn't verify", not anomaly.)
function stampUnverified(findings) {
  let n = 0;
  for (const f of findings ?? []) {
    if (f.verdict == null) {
      f.verdict = "UNVERIFIED";
      n += 1;
    }
  }
  return n;
}

// ─── reviewer launchers ──────────────────────────────────────────────────────

// The same catalog as the product, read from source (works before a build).
const sourceCatalog = new URL("../../client/shared/src/model-catalog.json", import.meta.url);
const catalogPath = process.env.GENKIAI_MODEL_CATALOG_PATH || (existsSync(sourceCatalog) ? sourceCatalog : new URL("../../client/shared/dist/model-catalog.json", import.meta.url));
const modelCatalog = JSON.parse(await readFile(catalogPath, "utf8"));
// Every catalog provider has a launcher: `claude` and `custom` run on the Claude CLI, `codex` on the Codex CLI, `gemini` on
// the Antigravity CLI. A model without effort tiers takes the empty effort and its launcher passes no effort flag.
const REVIEW_PROVIDERS = ["codex", "claude", "gemini", "custom"];
const REVIEW_MODEL = argv.find((a) => a.startsWith("--model="))?.slice(8) || process.env.GENKIAI_REVIEW_MODEL || modelCatalog.defaults.review;
const reviewOption = modelCatalog.models.find((m) => m.id === REVIEW_MODEL && REVIEW_PROVIDERS.includes(m.provider));
const reviewTiers = Array.isArray(reviewOption?.efforts) ? reviewOption.efforts : [];
const REVIEW_EFFORT = argv.find((a) => a.startsWith("--effort="))?.slice(9) || process.env.GENKIAI_REVIEW_EFFORT || (reviewTiers.length ? "high" : "");
// The seat environment names the provider that Studio resolved. The catalog file decides. A difference is reported with the error.
const seatProvider = process.env.GENKIAI_REVIEW_PROVIDER?.trim() || null;
const providerNote = reviewOption && seatProvider && seatProvider !== reviewOption.provider
  ? { detail: `The seat environment names provider ${seatProvider} for this model. The model catalog says ${reviewOption.provider}.` }
  : {};
if (!reviewOption || (reviewTiers.length ? !reviewTiers.includes(REVIEW_EFFORT) : REVIEW_EFFORT !== "")) {
  console.log(JSON.stringify({ ok: false, error: "invalid_review_model_or_effort", ...providerNote }));
  process.exit(1);
}
// A custom-endpoint model runs on the Claude CLI against its own endpoint. Studio puts the endpoint in the seat environment
// (the key may be empty: an endpoint without a key). That endpoint is the one of GENKIAI_REVIEW_MODEL: another custom model
// (`--model=`) has no transport here, and the first model's endpoint and key are never used for it.
// `--fresh` only edits the store and needs no transport.
const transportOwner = process.env.GENKIAI_REVIEW_MODEL?.trim() || null;
const transportIsOurs = transportOwner === REVIEW_MODEL;
const reviewTransport = reviewOption.provider === "custom"
  ? { baseUrl: transportIsOurs ? process.env.GENKIAI_REVIEW_BASE_URL?.trim() ?? "" : "", authToken: transportIsOurs ? process.env.GENKIAI_REVIEW_AUTH_TOKEN ?? "" : "", maxContextTokens: transportIsOurs ? process.env.GENKIAI_REVIEW_MAX_CONTEXT_TOKENS?.trim() ?? "" : "" }
  : null;
if (reviewTransport && !reviewTransport.baseUrl && !freshMode) {
  const ownerNote = !transportIsOurs && transportOwner ? { detail: `The endpoint in the seat environment belongs to ${transportOwner}, not to ${REVIEW_MODEL}.` } : providerNote;
  console.log(JSON.stringify({ ok: false, error: "review_transport_missing", ...ownerNote }));
  process.exit(1);
}
/** Which endpoint a custom model's session talked to: a hash of the base URL, no key in it. A model that the administrator
 *  moved to another endpoint must not resume the conversation of the old one. */
const reviewEndpoint = reviewTransport?.baseUrl ? createHash("sha256").update(reviewTransport.baseUrl.replace(/\/+$/, "")).digest("hex").slice(0, 16) : null;

// ── OS 级沙箱旗标（2026-08-26 加固 + 版本地板）────────────────────────────────
// 实测基线 **codex-cli 0.149.1（2026-08-26）**：fresh `codex exec` 接受 `--sandbox` 与
// `--ephemeral`；`codex exec resume` 接受 `--ephemeral` 但仍拒收 `--sandbox`。
// 旧 workaround（"Sandbox is intentionally NOT set"）为了保 resume 把 fresh 的沙箱一并
// 放弃了 —— read-only 契约只剩 prompt 一道。现在按 pass 形态分层：
//  - 一次性 pass（angle / refuter / sweep：不 resume、session id 从不使用）⇒
//    `--sandbox read-only --ephemeral`（与 grader 同款：改不动仓、不留 session 文件）。
//  - fresh 主 pass（session 要留给下次「继续 review」）⇒ 只加 `--sandbox read-only`。
//  - 所有调用同时传 sandbox_mode="read-only" 配置覆盖；resume 也有明确沙箱。
//  - resume ⇒ 帮助文本探针（每进程一次）：上游哪天给 resume 补了 `--sandbox`，
//    workaround 自动退休 —— 版本地板做成能力探测，不做手写版本比较（那会陈旧）。
let resumeSandboxProbe = null;
function resumeSupportsSandbox() {
  if (resumeSandboxProbe === null) {
    try {
      const r = spawnSync("codex", ["exec", "resume", "--help"], { encoding: "utf-8", timeout: 10_000 });
      resumeSandboxProbe = /^\s*(?:-s, )?--sandbox\b/m.test(r.stdout ?? "");
    } catch {
      resumeSandboxProbe = false;
    }
  }
  return resumeSandboxProbe;
}
// Standalone copies are parity-checked, including the actual retry decisions.
function isContextOverflow(error) {
  return /ran out of room in the model's context window|prompt is too (?:long|large)|context(?: window| length)? (?:exceeded|overflow)|exceeds? (?:the )?(?:maximum )?context/i.test(error ?? "");
}

function sandboxFlags(existingSessionId, sessionMarker) {
  if (existingSessionId) return resumeSupportsSandbox() ? ["--sandbox", "read-only"] : [];
  return sessionMarker ? ["--sandbox", "read-only"] : ["--sandbox", "read-only", "--ephemeral"];
}

/**
 * Consume this invocation's documented JSONL protocol, not Codex's private
 * rollout directory or SQLite schema. Only the primary pass is persistent.
 * The last completed agent_message is the report; tool/progress output is not.
 */
/** 2026-10-25 · Platform credits (Studio ai-billing): the seat's secrets carry the Space's Vercel AI Gateway key under AI_GATEWAY_API_KEY.
 *  Then codex bills that key instead of a ChatGPT account: same provider override Studio gives its own codex seats (model-config.ts
 *  PLATFORM_CODEX_ARGS; the pairs are byte-identical, smoke:ai-billing compares them). Without the key: unchanged. */
const PLATFORM_CODEX_FLAGS = process.env.AI_GATEWAY_API_KEY ? [
  "-c", `model_provider="vercel"`,
  "-c", `model_providers.vercel.name="Vercel AI Gateway"`,
  "-c", `model_providers.vercel.base_url="https://ai-gateway.vercel.sh/codex/v1"`,
  "-c", `model_providers.vercel.env_key="AI_GATEWAY_API_KEY"`,
  "-c", `model_providers.vercel.wire_api="responses"`,
] : [];

function runCodexOnce(prompt, existingSessionId, sessionMarker) {
  return new Promise((res) => {
    const commonFlags = [
      "--model", REVIEW_MODEL,
      ...PLATFORM_CODEX_FLAGS,
      "-c", `model_reasoning_effort="${REVIEW_EFFORT}"`,
      "-c", `approval_policy="never"`,
      // Config overrides work for exec AND resume, including CLI versions
      // whose resume subcommand does not expose --sandbox.
      "-c", `sandbox_mode="read-only"`,
      "-c", "tool_output_token_limit=4000",
      "-c", "model_context_window=872000",
      "-c", "model_auto_compact_token_limit=820000",
      "--json", "--skip-git-repo-check",
      ...sandboxFlags(existingSessionId, sessionMarker),
    ];
    // Stdin avoids argv size limits and keeps the evidence out of process args.
    const args = existingSessionId
      ? ["exec", "resume", existingSessionId, ...commonFlags, "-"]
      : ["exec", "-C", projectPath, ...commonFlags, "-"];
    const c = spawn("codex", args, { stdio: ["pipe", "pipe", "pipe"] });
    let pending = "", err = "", output = "", sessionId = null;
    let completed = false, turnFailure = null, eventError = null, protocolError = null, stdinError = null;
    const fail = (error) => res({ ok: false, output: "", error, sessionId: existingSessionId ?? null });
    function consume(line) {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { protocolError ??= "codex returned invalid JSONL"; return; }
      if (!event || typeof event !== "object" || typeof event.type !== "string") {
        protocolError ??= "codex returned an invalid event";
        return;
      }
      if (event.type === "thread.started") {
        const id = event.thread_id;
        if (typeof id !== "string" || !id.trim() ||
            (sessionId !== null && sessionId !== id) ||
            (existingSessionId && existingSessionId !== id)) {
          protocolError ??= "codex returned an unexpected session";
        } else sessionId = id;
      } else if (event.type === "item.completed" && event.item?.type === "agent_message") {
        if (typeof event.item.text !== "string") protocolError ??= "codex returned an invalid agent message";
        else output = event.item.text.trim();
      } else if (event.type === "turn.completed") {
        completed = true;
      } else if (event.type === "turn.failed") {
        turnFailure = typeof event.error?.message === "string" ? event.error.message : "codex turn failed";
      } else if (event.type === "error") {
        // Recoverable connection errors can precede a successful terminal event.
        eventError = typeof event.message === "string" ? event.message : "codex error";
      }
    }
    c.stdout.setEncoding("utf8");
    c.stderr.setEncoding("utf8");
    c.stdout.on("data", (chunk) => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        consume(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
    });
    c.stderr.on("data", (chunk) => { err = (err + chunk).slice(-12_000); });
    c.on("close", (code) => {
      consume(pending);
      if (code !== 0) return fail(turnFailure || eventError || err.trim() || `codex exited with code ${code}`);
      if (protocolError || turnFailure || stdinError) return fail(protocolError || turnFailure || stdinError);
      if (!completed) return fail(eventError || "codex returned no completed turn");
      if (!sessionId) return fail("codex returned no session ID");
      if (!output) return fail("codex returned no report");
      res({ ok: true, output, error: null, sessionId: sessionMarker ? sessionId : null });
    });
    c.on("error", (e) => fail(String(e)));
    c.stdin.on("error", (e) => { stdinError = `codex prompt delivery failed: ${e.message}`; });
    c.stdin.end(prompt);
  });
}

/** Dispatch every pass through the selected provider. */
function runReviewOnce(prompt, existingSessionId, sessionMarker) {
  if (reviewOption.provider === "codex") return runCodexOnce(prompt, existingSessionId, sessionMarker);
  const pass = { prompt, projectPath, model: REVIEW_MODEL, effort: REVIEW_EFFORT, existingSessionId, persistent: !!sessionMarker, evidenceDirectory };
  return reviewOption.provider === "gemini" ? runGeminiOnce({ ...pass, sessionStore: SESSION_STORE }) : runClaudeOnce({ ...pass, transport: reviewTransport });
}

/** Retry a failed resume fresh, once, in two cases: the resumed context is exhausted, or the Gemini launcher reports
 *  that the stored conversation is gone (`sessionLost`). Other failures remain failures. */
async function runReviewer(prompt, existingSessionId, sessionMarker) {
  const first = await runReviewOnce(prompt, existingSessionId, sessionMarker);
  const overflow = isContextOverflow(first.error);
  const lost = first.sessionLost === true;
  if (first.ok || !existingSessionId || !(overflow || lost)) return first;
  process.stderr.write(overflow
    ? `[cli.mjs] ${reviewOption.provider} review resume exceeded context — retrying fresh\n`
    : `[cli.mjs] ${reviewOption.provider} review conversation is gone — retrying fresh\n`);
  return { ...await runReviewOnce(prompt, null, sessionMarker), codexAutoFresh: true };
}

/** The store field that holds this provider's session: a custom-endpoint model runs on the Claude CLI, so its session is a
 *  Claude CLI session. */
const SESSION_FIELD = { codex: "codexSessionId", claude: "claudeSessionId", custom: "claudeSessionId", gemini: "geminiSessionId" }[reviewOption.provider];

/** Legacy entries belong only to the old default Codex reviewer. Never cross model/provider sessions. A custom model's
 *  session also belongs to one endpoint: an entry of another endpoint, or without one, does not resume. */
function reviewSessionFor(entry) {
  if ((entry.reviewerProvider ?? "codex") !== reviewOption.provider || (entry.reviewerModel ?? modelCatalog.defaults.review) !== REVIEW_MODEL) return null;
  if (reviewOption.provider === "custom" && (!reviewEndpoint || entry.reviewerEndpoint !== reviewEndpoint)) return null;
  const id = entry[SESSION_FIELD];
  return typeof id === "string" && id ? id : null;
}

// ─── main ────────────────────────────────────────────────────────────────────

/** 2026-10-20 · pass 名 → 输出里的固定顺序（primary、角度、refuter、sweep、sweep-refuter）；角度 pass 与 primary 并行，各记各的墙钟。 */
const PASS_RANK = (pass) => (pass === "primary" ? 0 : pass.startsWith("angle:") ? 1 : pass === "refuter" ? 2 : pass === "sweep" ? 3 : 4);

async function main() {
  // 2026-10-20 · 每个模型 pass 的墙钟：Ethan 要按账本定 refuter 的去留，而此前没有任何 pass 级耗时记录。
  // 只记时、不改 prompt 与调用；`timings` 随结果 JSON 交出去，AUDIT Meta 抄一行 `- Timings:`，run-ledger 按 audit 提交读它。
  const startedAt = Date.now();
  const passTimings = [];
  const timed = async (pass, run) => {
    const t0 = Date.now();
    try {
      return await run();
    } finally {
      passTimings.push({ pass, ms: Date.now() - t0 });
    }
  };
  const rawContext = await gatherContext();
  // Always create and remove our own child, never delete an environment-supplied
  // parent. The gate host owns that parent for cleanup even if this CLI is killed.
  // The physical path: snapshot paths go into the prompt, and a reviewer CLI that checks reads against its workspace
  // folders must see the same spelling there and in `--add-dir` (the macOS temp directory is behind a symlink).
  // A Gemini pass attaches this folder to the Antigravity CLI, so its parent must be one that no other user can write
  // (gemini-runner.mjs `geminiScratchParent`: the unit temp directories of a UID-isolated host lie under `/var/tmp`).
  const evidenceParent = reviewOption?.provider === "gemini" ? geminiScratchParent() : process.env.GENKIAI_REVIEW_EVIDENCE_PARENT || tmpdir();
  evidenceDirectory = await realpath(await mkdtemp(join(evidenceParent, "genkiai-review-context-")));
  const ctx = await prepareReviewContext(rawContext, evidenceDirectory);
  const store = await loadStore();

  // Entry shape guard. The schema is { projectPath: { codexSessionId,
  // reviewCount, ... } }. Legacy two-level records left over from before the
  // flatten ({ projectPath: { [sha]: {...} } }) must be treated as miss and
  // overwritten fresh — without this guard, a legacy sha-map would be a truthy
  // object, reviewCount += 1 would be NaN, and the store would end up a
  // mutated hybrid.
  // We validate every field cli.mjs actually consumes downstream
  // (codexSessionId is passed to `codex exec resume`; reviewCount is
  // incremented). Any new consumed field added later needs to be added to this
  // guard. claudeSessionId and geminiSessionId are consumed only with explicit
  // matching provider/model metadata; legacy dual-reviewer records cannot
  // accidentally resume Claude.
  const raw = store[projectPath];
  const isValidEntry =
    raw != null &&
    typeof raw === "object" &&
    typeof raw.reviewCount === "number" &&
    (raw.codexSessionId === null || typeof raw.codexSessionId === "string");

  let entry = isValidEntry ? raw : null;
  const isFirstReview = !entry;
  if (isFirstReview) {
    entry = {
      codexSessionId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      reviewCount: 0,
    };
  }

  // Correlation anchor for this primary pass. Session identity comes directly
  // from the child JSONL stream; this also marks the primary as persistent.
  const runAnchor = `run-anchor:${randomUUID()}`;
  const codexPrompt = `(${runAnchor} — internal correlation id, ignore this line)\n\n${buildReviewerPrompt(ctx)}`;
  const { scopeSection } = buildScopeSection(ctx); // aux passes share the same evidence payload

  // thorough: two fresh narrow finders run in parallel with the primary session
  // pass (independent perspectives — the whole point is that they can't anchor
  // on each other). quick/standard: primary only. T320 · `--angle=` passes join
  // at any depth, after the thorough pair.
  const angleKeys = [...(depth === "thorough" ? THOROUGH_ANGLES : []), ...extraAngles];
  const [codexResult, ...angleResults] = await Promise.all([
    // Only the primary receives a persistent session; auxiliary IDs are ignored.
    timed("primary", () => runReviewer(codexPrompt, reviewSessionFor(entry), runAnchor)),
    ...angleKeys.map((k) => timed(`angle:${ANGLES[k].label}`, () => runReviewOnce(buildAnglePrompt(k, scopeSection), null))),
  ]);

  const primaryParsed = codexResult.ok ? parseMachineJson(codexResult.output) : null;
  const coverage = primaryParsed?.coverage;
  const coverageComplete = coverage?.complete === true && Array.isArray(coverage.uninspected) && coverage.uninspected.length === 0;
  // Transport success and coverage are separate facts. Partial/unknown
  // coverage keeps its report and findings for adjudication, including refuter
  // passes; it must not fall back to rerunning the reviewer or become clean.
  const primaryOk = codexResult.ok;
  const reviewCountAdvanced = primaryOk && coverageComplete;
  // A successful auto-fresh has replaced a known exhausted session. Save its
  // usable identity even if coverage is partial; never retry the poisoned ID
  // next time. Other uncertified reports keep the existing persistence policy.
  const sessionPersisted = primaryOk && (coverageComplete || codexResult.codexAutoFresh === true);

  // Session recovery and completed-review accounting are independent.
  // T256 · 记账写失败不再毁掉已经跑完的一整轮：store 落盘是会话簿记，失败时报告照常
  // 交出去 + stderr 告警 + 结果里显式 `storeError`，会话续接降级成「下一轮全新」。
  // 旧行为是让 main() reject ⇒ 顶层 catch 打 ok:false + exit 1，reviewer 烧掉的那一轮
  // 连报告一起丢 —— 正是 EACCES `/Users` 现场看到的形状。
  let storeError = null;
  if (sessionPersisted) {
    entry.reviewerProvider = reviewOption.provider;
    entry.reviewerModel = REVIEW_MODEL;
    if (reviewEndpoint) entry.reviewerEndpoint = reviewEndpoint;
    else delete entry.reviewerEndpoint;
    // Exactly one provider field holds the session. codexSessionId stays in every entry (null for the others): the entry
    // shape guard reads it.
    entry.codexSessionId = null;
    delete entry.claudeSessionId;
    delete entry.geminiSessionId;
    entry[SESSION_FIELD] = codexResult.sessionId;
    entry.lastUsedAt = new Date().toISOString();
    if (reviewCountAdvanced) entry.reviewCount += 1;
    store[projectPath] = entry;
    try {
      await saveStore(store);
    } catch (e) {
      storeError = String(e?.message ?? e);
      process.stderr.write(`[cli.mjs] session store write failed (${storeError}) — report kept; session continuity degrades to fresh next run\n`);
    }
  }
  // A launcher that keeps a conversation it opened in a cleanup ledger (Gemini) learns here what became of it: the store
  // holds the id ⇒ the ledger lets go of it. Not stored (coverage not certified, or the write failed) ⇒ the conversation
  // is removed, nothing would ever resume it. A resumed session is not the launcher's to remove and is left as it is.
  const sessionKept = sessionPersisted && storeError === null;
  await codexResult.settleSession?.(sessionKept);
  // A conversation that settlement has just removed is no session of anyone's: the result names none.
  const sessionDiscarded = typeof codexResult.settleSession === "function" && !sessionKept;

  // ── findings assembly: primary machine block + angle additions, deduped ──
  // 结构合法 ≠ 字段可用：findings 字段类型错（字符串/对象）时 machineFindings
  // 归 null，等同"没吐机器块"；数组里混有非法条目时保留合法条目、非法条目计入
  // dropped（内容只在 prose 里）——primary 只要 null 或 dropped>0 就走 prose
  // 送审，绝不把"滤剩空数组"当"确凿零发现"。
  const primaryMachine = floorAcceptanceFindings(machineFindings(primaryParsed), ctx.acceptance);
  const primaryDropped = primaryMachine?.dropped ?? 0;
  const angleMachines = angleResults.map((r, i) => (r.ok ? tagAngleFindings(angleKeys[i], floorAcceptanceFindings(machineFindings(parseMachineJson(r.output)), ctx.acceptance)) : null));
  const angleDropped = angleMachines.map((m) => m?.dropped ?? 0);
  // machineOk = 该 pass 跑成且机器块给出了合法 findings 数组；false = 输出损坏
  // （缺块/解析失败/类型错），其 prose 是发现的唯一载体（下方会整篇送 refuter）
  // ——绝不能把"输出损坏"读成"确实没有发现"。pass 本身失败时为 null。
  const angleReports = angleKeys.map((k, i) => ({
    angle: ANGLES[k].label,
    ok: angleResults[i].ok,
    machineOk: angleResults[i].ok ? angleMachines[i] != null : null,
    report: angleResults[i].ok ? angleResults[i].output : (angleResults[i].error ?? "failed"),
  }));
  let findings = null;
  if (codexResult.ok) {
    findings = dedupeFindings([
      ...(primaryMachine?.list ?? []),
      ...angleMachines.flatMap((m) => m?.list ?? []),
    ]);
  }

  // ── adversarial refuter (standard & thorough): every finding re-judged by a
  // fresh skeptic. Skip only when there is provably nothing to judge (machine
  // block parsed AND empty). A primary that emitted no machine block still gets
  // refuted via its raw report — the prose Issues are the findings then.
  let refutation = null;
  // prose 未受审清单：机器 findings 缺失/不完整的 pass（primary 或 angle），其
  // prose 是发现的唯一/部分载体，必须整篇送 refuter——"angle 输出损坏"和
  // "angle 确实没发现"是两回事，后者要求机器块给出合法（可为空的）数组。
  const unjudgedReports = [];
  if (codexResult.ok) {
    if (primaryMachine == null || primaryDropped > 0) {
      unjudgedReports.push({ label: "primary reviewer", report: codexResult.output });
    }
    angleMachines.forEach((m, i) => {
      if (angleResults[i].ok && (m == null || m.dropped > 0)) {
        unjudgedReports.push({ label: `${ANGLES[angleKeys[i]].label} angle`, report: angleResults[i].output });
      }
    });
  }
  if (primaryOk && depth !== "quick" && (findings.length > 0 || unjudgedReports.length > 0)) {
    const refRes = await timed("refuter", () =>
      runReviewOnce(buildRefuterPrompt(findings.length > 0 ? findings : null, unjudgedReports.length > 0 ? unjudgedReports : null, scopeSection), null),
    );
    refutation = refRes.ok
      ? { ok: true, report: refRes.output, verdicts: machineVerdicts(refRes.output) }
      : { ok: false, report: null, verdicts: null, error: refRes.error };
    if (refutation.ok) annotateVerdicts(findings, refutation.verdicts);
    // refuter 进程退出 0 ≠ 判决可用：机器块缺失、判决漏项、进程失败——凡没拿到
    // 判决的 finding 一律标 UNVERIFIED，绝不让"无 verdict"冒充"已过验证"。
    // 缺块记 parseError（此时全员 UNVERIFIED），漏项记 uncovered 数。
    const uncovered = stampUnverified(findings);
    if (refutation.ok && refutation.verdicts == null) {
      refutation.parseError = "refuter reply carried no parsable verdicts machine block";
    } else if (refutation.ok && uncovered > 0) {
      refutation.uncovered = uncovered;
    }
  }

  // ── fresh-eyes sweep (thorough): gaps only, against the verified list; its
  // additions get their own refuter round so nothing unverified ships.
  let sweepReport = null;
  let sweepRefutation = null;
  let sweepDropped = 0;
  let sweepMachineOk = null;
  if (primaryOk && depth === "thorough") {
    const sweepRes = await timed("sweep", () => runReviewOnce(buildSweepPrompt(findings ?? [], scopeSection), null));
    if (sweepRes.ok) {
      sweepReport = sweepRes.output;
      const sweepMachine = floorAcceptanceFindings(machineFindings(parseMachineJson(sweepRes.output)), ctx.acceptance);
      sweepMachineOk = sweepMachine != null;
      sweepDropped = sweepMachine?.dropped ?? 0;
      const extra = (sweepMachine?.list ?? []).map((f) => ({ ...f, sweep: true }));
      // 机器块不可用/有丢弃时 sweep 的 prose 也要过二轮 refuter（extra 可为空，
      // 此时 ref2 只判 prose，判决以 index:null 落在 sweepRefutation.verdicts）
      const sweepProseUnjudged = sweepMachine == null || sweepDropped > 0;
      if (extra.length > 0 || sweepProseUnjudged) {
        const ref2 = await timed("sweep-refuter", () =>
          runReviewOnce(
            buildRefuterPrompt(
              extra.length > 0 ? extra : null,
              sweepProseUnjudged ? [{ label: "gap-sweep pass", report: sweepRes.output }] : null,
              scopeSection,
            ),
            null,
          ),
        );
        sweepRefutation = ref2.ok
          ? { ok: true, report: ref2.output, verdicts: machineVerdicts(ref2.output) }
          : { ok: false, report: null, verdicts: null, error: ref2.error };
        if (sweepRefutation.ok) annotateVerdicts(extra, sweepRefutation.verdicts);
        // 二轮验证没跑成/没吐判决 —— 补漏项照样上报（召回优先），但凡没拿到判决
        // 的一律标 UNVERIFIED 进清单，绝不冒充已验证；进程失败原因在 error，
        // 缺机器块记 parseError，判决漏项记 uncovered 数。
        const uncovered = stampUnverified(extra);
        if (sweepRefutation.ok && sweepRefutation.verdicts == null) {
          sweepRefutation.parseError = "refuter reply carried no parsable verdicts machine block";
        } else if (sweepRefutation.ok && uncovered > 0) {
          sweepRefutation.uncovered = uncovered;
        }
        findings = dedupeFindings([...(findings ?? []), ...extra]);
      }
    } else {
      sweepReport = `(sweep pass failed: ${sweepRes.error})`;
    }
  }

  const result = {
    ok: primaryOk,
    depth,
    reviewerProvider: reviewOption.provider,
    reviewerModel: REVIEW_MODEL,
    reviewerEffort: REVIEW_EFFORT,
    topSha: ctx.topSha,
    isFirstReview,
    reviewCount: entry.reviewCount,
    codexReport: codexResult.output,
    codexError: codexResult.error,
    // 写失败 ⇒ 这一轮的 session id 并没有真的存下去，必须如实报 false（否则调用方
    // 会以为下次能 resume，实际拿到的是旧/空 entry）。
    sessionPersisted: sessionPersisted && storeError === null,
    storeError,
    reviewCountAdvanced,
    reviewerSessionId: primaryOk && !sessionDiscarded ? codexResult.sessionId : null,
    coverage: { complete: coverageComplete, uninspected: Array.isArray(coverage?.uninspected) ? coverage.uninspected.filter((item) => typeof item === "string") : ["coverage declaration missing or invalid"] },
    primaryMachineOk: codexResult.ok ? primaryMachine != null : null,
    contextMetrics: { primaryPromptChars: codexPrompt.length, snapshotChars: ctx.evidenceArtifacts.reduce((sum, entry) => sum + entry.chars, 0), snapshots: ctx.evidenceArtifacts.length },
    codexAutoFresh: codexResult.codexAutoFresh === true,
    findings,
    refutation,
    angleReports,
    sweepReport,
    sweepRefutation,
    // sweep 机器块可用性：true=给出合法数组，false=输出损坏（prose 已送二轮
    // refuter），null=sweep 没跑（非 thorough / sweep pass 失败）。
    sweepMachineOk,
    // T320 · 跑了哪些角度 pass（label，与 angleReports 同序）与已知 bug 类快照（null = 没给旗标或文件被跳过，原因在 commonBugsSkipped）
    angles: angleKeys.map((k) => ANGLES[k].label),
    commonBugs: ctx.commonBugs ? { path: resolve(commonBugsPath), chars: rawContext.commonBugs.length } : null,
    commonBugsSkipped: ctx.commonBugsSkipped,
    // 2026-10-25 · 验收 lens 的输入：立项原文来自 stdin（宿主管线）还是 --acceptance-file（手工）；null = 没给（lens 回退核 PLAN 的 [x]），原因在 acceptanceSkipped
    acceptance: ctx.acceptance ? { id: ctx.acceptance.id, source: ctx.acceptance.source, members: ctx.acceptance.members?.length ?? 0, chars: ctx.acceptance.title.length + ctx.acceptance.detail.length } : null,
    acceptanceSkipped: ctx.acceptanceSkipped ?? null,
    // 机器块里被丢弃的非法条目数（内容在对应 pass 的 report 原文里）；null =
    // 无丢弃。angles 与 angleReports 同序。
    droppedFindings:
      primaryDropped > 0 || angleDropped.some((n) => n > 0) || sweepDropped > 0
        ? { primary: primaryDropped, angles: angleDropped, sweep: sweepDropped }
        : null,
    diffStats: {
      filesChanged: ctx.filesChanged,
      linesAdded: ctx.linesAdded,
      linesRemoved: ctx.linesRemoved,
    },
    // 2026-10-20 · 墙钟：totalMs 从 main 进入算到这里（含证据准备）；passes 每个模型 pass 一条（primary 含 auto-fresh 重跑），
    // 角度 pass 与 primary 并行所以各条相加会大于 totalMs。没起的 pass 没有条目。
    timings: { totalMs: Date.now() - startedAt, passes: [...passTimings].sort((a, b) => PASS_RANK(a.pass) - PASS_RANK(b.pass)) },
  };
  console.log(JSON.stringify(result));
}

if (freshMode) {
  resetEntry()
    .then((hadEntry) => {
      console.log(JSON.stringify({ ok: true, action: "fresh", projectPath, hadEntry }));
    })
    .catch((e) => {
      console.log(JSON.stringify({ ok: false, error: String(e) }));
      process.exit(1);
    });
} else {
  main().finally(async () => {
    if (evidenceDirectory) await rm(evidenceDirectory, { recursive: true, force: true }).catch((e) => {
      process.stderr.write(`[cli.mjs] evidence cleanup failed: ${e.message}\n`);
    });
  }).catch((e) => {
    console.log(JSON.stringify({ ok: false, error: String(e) }));
    process.exit(1);
  });
}
