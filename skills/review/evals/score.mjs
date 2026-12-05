#!/usr/bin/env node
// skills/review/evals/score.mjs
//
// T320 · 用 cases.json 给当前 reviewer 打分。每个抽中的 case：在 case.sha 上建一份只读快照，跑与宿主闸同一条管线
// （gate-host.ts：`prefetch.mjs <project> --since <baseSha>` 的 stdout 喂给 `cli.mjs <project> --depth=<d> [--model= --effort=]`），
// 解析机器块，按类记分；写 evals/last-run.json（含 reviewHash，smoke:review-evals-fresh 拿它对照活文件）。
//
//   node skills/review/evals/score.mjs <repoPath> [--sample 30] [--depth quick|standard|thorough] [--kind recall|clean|missed]
//        [--concurrency 3] [--cases <cases.json>] [--out <last-run.json>] [--seed <s>] [--model=<id>] [--effort=<tier>]
//        [--angle=security] [--common-bugs=<path>] [--timeout-min 60] [--dry-run] [--keep]
//
// 快照：不是 `git worktree add`，而是一个空仓借主仓的对象库（objects/info/alternates）再 `checkout --detach <sha>`。
// 两个原因：主仓的 .git 里什么都不登记（崩了也只剩一个临时目录，删掉即可）；快照里没有任何 ref / reflog 指向未来，
// reviewer 跑 `git log` 看不到后来的 fix（worktree 与主仓共用 refs，`git log main` 就能看到答案）。快照里没有
// node_modules：reviewer 只做静态审查，与它在宿主 read-only 沙箱里的处境一致（各版本之间同一口径，分数可比）。
// cli 的会话表落在每个 case 自己的 GENKIAI_ROOT（真实 data/review-sessions.json 不碰），证据目录同在临时目录里。
// T320 · 被打分的仓库与 build.mjs 一样不可信：本文件的 git 子进程（快照、提交 / 对象检查）只经 `gitIn` / `gitStatus` 起，
// argv 与环境用 build.mjs 那一份加固（`safeGitArgs` + `GIT_SAFE_ENV`：不读全局 / 系统配置、不起 fsmonitor / 签名程序、
// `--no-lazy-fetch` + `GIT_NO_LAZY_FETCH=1` 不懒取）。抽中的 case 可达的历史缺任何对象（部分克隆）⇒ 整次退出 2、不起 reviewer
// （缺的从不去取；快照借的是主仓对象库，自己没有远端，里面跑的 prefetch / reviewer 也取不了）。
//
// 记分：
// - recall / missed：expected 与 findings 一对一配对，同文件即命中（路径相等或在路径边界上互为后缀），同文件多条时
//   取标题最相近的那条；titleSim（词 / 汉字 Jaccard）记录在案、不卡命中。rate = matched / expected。
// - clean：findings 条数即误报（REFUTED 的按宿主口径剔掉，与 gate-host splitRefutedFindings 同），另记 major 以上条数。
// - 管线失败（prefetch / cli 起不来、ok:false、超时）记 error，不进分母。传输成功也不等于可记分：primary 机器块坏了 /
//   primary 有被丢弃的条目（`primaryMachineOk !== true` 或 `droppedFindings.primary` 不为 0，宿主 gate-host 的 `dropped` 同口径）记
//   `error: "machine_block_damaged"`，覆盖不完整（`coverage.complete !== true`）记 `error: "coverage_incomplete"`，
//   角度 / sweep 的机器块坏或有丢弃、被请求的角度 pass 自己没跑成、refuter 没交判决或有 finding 却没投票（宿主 gate-host `auxiliaryReviewGaps` 同口径，
//   宿主据此不许机械关闸）记 `error: "auxiliary_damaged"`——绝不按 findings = [] 记分（clean 上那就是一个凭空的「0 误报」）。
// - 一条都没记上分（`all_cases_errored`），或出错的超过抽样的 `MAX_ERRORED_SHARE`（20%，`too_many_cases_errored`）⇒ 退出 1，
//   不覆盖已有的 last-run.json（那是上一次真打过的分），这次的记录写到旁边的 `<out 去掉 .json>.failed.json` 供诊断；
//   记上分的那次顺手删掉旧的 .failed.json。
// --dry-run：快照、prefetch、拼命令都做，不起 cli、不调模型、不写 last-run.json（dry-run 不能冒充打过分）。

import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CODE_ROOT, MAX_ERRORED_SHARE, erroredShare, reviewHash } from "./review-hash.mjs";
import { GIT_SAFE_ENV, safeGitArgs } from "./build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PREFETCH = join(CODE_ROOT, "skills/review/prefetch.mjs");
const CLI = join(CODE_ROOT, "skills/review/cli.mjs");
const KINDS = ["recall", "clean", "missed"];
const DEPTHS = ["quick", "standard", "thorough"];

// ─── 记分（纯函数，冒烟直接测）──────────────────────────────────────────────

function normPath(p, projectPath = "") {
  let s = String(p ?? "").trim().replace(/\\/g, "/");
  if (projectPath && s.startsWith(`${projectPath}/`)) s = s.slice(projectPath.length + 1);
  return s.replace(/^\.\//, "").replace(/^[ab]\//, "").replace(/:\d+(?::\d+)?$/, "");
}
/** 同一个文件：相等，或一方是另一方在路径边界上的后缀（reviewer 偶尔给的是 `src/x.ts` 而不是全路径）。 */
export function fileMatches(expected, found, projectPath = "") {
  const a = normPath(expected, projectPath);
  const b = normPath(found, projectPath);
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}
function titleTokens(t) {
  const s = String(t ?? "").toLowerCase();
  return new Set([...(s.match(/[a-z0-9_]{2,}/g) ?? []), ...(s.match(/[㐀-鿿]/g) ?? [])]);
}
/** 标题相似度：英文词（≥2 字符）与单个汉字的 Jaccard。 */
export function titleSimilarity(a, b) {
  const x = titleTokens(a);
  const y = titleTokens(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const t of x) if (y.has(t)) inter++;
  return inter / (x.size + y.size - inter);
}
/** 宿主口径：REFUTED 的不算 finding。 */
export function keptFindings(findings) {
  return (Array.isArray(findings) ? findings : []).filter((f) => f && typeof f === "object" && String(f.verdict ?? "").toUpperCase() !== "REFUTED");
}
/** 一个 case 的分：{ expected, matched, matches, unmatchedFindings, findings, majorPlus }。 */
export function scoreCase(c, findings, projectPath = "") {
  const kept = keptFindings(findings);
  const majorPlus = kept.filter((f) => ["critical", "major"].includes(String(f.severity ?? "").toLowerCase())).length;
  const used = new Set();
  const matches = [];
  for (const e of c.expected ?? []) {
    let best = -1;
    let bestSim = -1;
    kept.forEach((f, i) => {
      if (used.has(i) || !fileMatches(e.file, f.file, projectPath)) return;
      const sim = titleSimilarity(e.title, f.title);
      if (sim > bestSim) { best = i; bestSim = sim; }
    });
    if (best >= 0) used.add(best);
    matches.push({ file: e.file, title: e.title, matched: best >= 0, findingTitle: best >= 0 ? kept[best].title : null, titleSim: best >= 0 ? Math.round(bestSim * 100) / 100 : null });
  }
  return {
    expected: (c.expected ?? []).length,
    matched: matches.filter((m) => m.matched).length,
    matches,
    findings: kept.length,
    majorPlus,
    unmatchedFindings: kept.length - used.size,
  };
}
/** 汇总：三类各自的率 + 误报 + 错误数。 */
export function aggregate(results) {
  const ok = results.filter((r) => !r.error);
  const rate = (kind) => {
    const rs = ok.filter((r) => r.kind === kind);
    const expected = rs.reduce((n, r) => n + r.expected, 0);
    const matched = rs.reduce((n, r) => n + r.matched, 0);
    // casesHit：至少命中一条的 case 数 —— 不受「一个 case 并了十几条 expected」的权重影响
    const casesHit = rs.filter((r) => r.matched > 0).length;
    return { cases: rs.length, expected, matched, rate: expected ? Math.round((matched / expected) * 1000) / 1000 : null, casesHit, caseHitRate: rs.length ? Math.round((casesHit / rs.length) * 1000) / 1000 : null };
  };
  const cleanRs = ok.filter((r) => r.kind === "clean");
  const findings = cleanRs.reduce((n, r) => n + r.findings, 0);
  return {
    recall: rate("recall"),
    missed: rate("missed"),
    clean: {
      cases: cleanRs.length,
      falsePositives: findings,
      majorPlus: cleanRs.reduce((n, r) => n + r.majorPlus, 0),
      casesWithFindings: cleanRs.filter((r) => r.findings > 0).length,
      meanFalsePositives: cleanRs.length ? Math.round((findings / cleanRs.length) * 100) / 100 : null,
    },
    errors: results.length - ok.length,
  };
}
/** 确定性抽样：每类按 sha256(seed:id) 排序，三类轮流取，直到 N 条（某类取完就跳过它）。 */
export function sampleCases(cases, n, seed = "0") {
  const order = (c) => createHash("sha256").update(`${seed}:${c.id}`).digest("hex");
  const byKind = KINDS.map((k) => cases.filter((c) => c.kind === k).sort((x, y) => (order(x) < order(y) ? -1 : 1)));
  const out = [];
  for (let i = 0; out.length < n && byKind.some((l) => i < l.length); i++) {
    for (const list of byKind) if (i < list.length && out.length < n) out.push(list[i]);
  }
  return out;
}

// ─── 选型（与 cli.mjs 同一条优先级，只为记账；真正的选择由 cli 自己做）──────────

export function resolveSelection(argv) {
  const flag = (name) => argv.find((a) => a.startsWith(name))?.slice(name.length) || null;
  const paths = [process.env.GENKIAI_MODEL_CATALOG_PATH, join(CODE_ROOT, "client/shared/src/model-catalog.json"), join(CODE_ROOT, "client/shared/dist/model-catalog.json")];
  let catalog = null;
  for (const p of paths) {
    if (!p || !existsSync(p)) continue;
    try { catalog = JSON.parse(readFileSync(p, "utf8")); break; } catch { /* 下一份 */ }
  }
  const model = flag("--model=") || process.env.GENKIAI_REVIEW_MODEL || catalog?.defaults?.review || null;
  const option = catalog?.models?.find((m) => m.id === model) ?? null;
  // 没有档位的模型（只有自建端点会这样）effort 是空串，与 cli.mjs 同一条规矩
  const effort = flag("--effort=") || process.env.GENKIAI_REVIEW_EFFORT || (Array.isArray(option?.efforts) && option.efforts.length === 0 ? "" : "high");
  return { provider: option?.provider ?? null, model, effort };
}

// ─── 快照与管线 ──────────────────────────────────────────────────────────────

/** 本文件起 git 的两处之一（见文件头）：输出。 */
function gitIn(cwd, args) {
  return execFileSync("git", safeGitArgs(args), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 ** 28, env: { ...process.env, ...GIT_SAFE_ENV } });
}
/** git 失败的一行原因：stderr 里最后一句 fatal / error / unknown option（git 早于 2.45 不认 --no-lazy-fetch 就是这句），没有就取异常首行。 */
function gitReason(err) {
  const lines = String(err?.stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.filter((l) => /^(?:fatal|error|unknown option)\b/i.test(l)).pop() ?? lines.pop() ?? String(err?.message ?? err).split("\n")[0]).slice(0, 200);
}
/** 本文件起 git 的两处之二：只要退出码（不抛）。 */
function gitStatus(cwd, args) {
  return spawnSync("git", safeGitArgs(args), { cwd, stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, ...GIT_SAFE_ENV } }).status;
}

/** T320 · revs 可达的历史里缺的对象（`rev-list --objects --missing=print` 只列不取）；读不了 ⇒ 抛。 */
export function missingObjects(repo, revs) {
  return gitIn(repo, ["rev-list", "--objects", "--missing=print", ...revs]).split("\n").filter((l) => l.startsWith("?")).map((l) => l.slice(1).trim());
}

/** sha 上的只读快照：空仓 + alternates 借主仓对象 + detached checkout。没有 ref、没有远端。 */
export function makeSnapshot(repo, sha, dir) {
  const objects = gitIn(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim() + "/objects";
  gitIn(dirname(dir), ["init", "-q", dir]);
  writeFileSync(join(dir, ".git/objects/info/alternates"), `${objects}\n`);
  gitIn(dir, ["config", "gc.auto", "0"]);
  gitIn(dir, ["-c", "advice.detachedHead=false", "checkout", "-q", "--detach", sha]);
  const head = gitIn(dir, ["rev-parse", "HEAD"]).trim();
  if (head !== sha) throw new Error(`snapshot HEAD ${head} ≠ ${sha}`);
  return { head, refs: gitIn(dir, ["for-each-ref"]).split("\n").filter(Boolean).length };
}

const children = new Set();
const snapshots = new Set(); // 在用的临时目录：中断时由 stop() 删（process.exit 不走 finally）
export function runNode(script, args, { input = null, env = process.env, timeoutMs = 0 } = {}) {
  return new Promise((res) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    children.add(child);
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch { /* 已退 */ } }, timeoutMs) : null;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.on("error", (e) => { err += String(e); });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      children.delete(child);
      res({ code, out, err, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

function lastJsonLine(text) {
  const lines = String(text ?? "").trim().split("\n").reverse();
  for (const l of lines) {
    try { const v = JSON.parse(l); if (v && typeof v === "object") return v; } catch { /* 往上一行 */ }
  }
  return null;
}

const asObj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

/**
 * T320 · 辅助 pass（角度 finder、gap sweep）与 refuter 投票没交完整卷的原因（空数组 = 完整）。口径逐条照宿主
 * gate-host.ts `auxiliaryReviewGaps`（宿主据此置 dropped、不许机械关闸；冒烟拿两边对拍同一批夹具）：
 * - 跑成了的角度 pass（`angleReports[i].ok === true`）机器块缺 / 坏（`machineOk !== true`）或有被丢弃的条目（`droppedFindings.angles[i]`）；
 * - refuter 起了却没交判决（`refutation.ok !== true` 或 `verdicts == null`），或有 finding 却根本没投票
 *  （`refutation: null`、档位 standard / thorough）；
 * - sweep 机器块坏（`sweepMachineOk === false`）或有丢弃（`droppedFindings.sweep > 0`）；sweep 那一轮的 refuter 同上；
 * - 被请求的角度 pass 自己没跑成（`angleReports[i].ok !== true`）：这个角度没人审过，宿主不许机械关，评测也不当一轮完整的 review 记分。
 * sweep 自己没跑成（`sweepMachineOk` 为 null，与「没跑 sweep」同值）不在这里，与宿主同口径。
 */
export function auxiliaryGaps(parsed) {
  const reasons = [];
  const p = asObj(parsed) ?? {};
  const dropped = asObj(p.droppedFindings);
  const droppedAngles = Array.isArray(dropped?.angles) ? dropped.angles : [];
  const droppedSweep = typeof dropped?.sweep === "number" ? dropped.sweep : 0;
  const incomplete = (r) => {
    if (!r) return null;
    if (r.ok !== true) return `failed: ${String(r.error ?? "no reason given").slice(0, 120)}`;
    if (r.verdicts == null) return String(r.parseError ?? "no parsable verdicts").slice(0, 120);
    return null;
  };
  (Array.isArray(p.angleReports) ? p.angleReports : []).forEach((raw, i) => {
    const a = asObj(raw);
    if (!a) return;
    if (a.ok !== true) {
      reasons.push(`${a.angle || `angle #${i + 1}`} angle: pass did not run (${String(a.report || "no reason given").slice(0, 120)})`);
      return;
    }
    const lost = typeof droppedAngles[i] === "number" ? droppedAngles[i] : 0;
    if (a.machineOk === true && lost === 0) return;
    reasons.push(`${a.angle || `angle #${i + 1}`} angle: ${a.machineOk !== true ? "machine block missing or invalid" : `${lost} machine entr${lost === 1 ? "y" : "ies"} dropped`}`);
  });
  const refuterGap = incomplete(asObj(p.refutation));
  const findingsCount = Array.isArray(p.findings) ? p.findings.length : 0;
  if (refuterGap) reasons.push(`refuter: ${refuterGap}`);
  else if ("refutation" in p && p.refutation === null && findingsCount > 0 && (p.depth === "standard" || p.depth === "thorough")) {
    reasons.push(`refuter: did not run although ${findingsCount} finding(s) at depth ${p.depth}`);
  }
  if (p.sweepMachineOk === false || droppedSweep > 0) {
    reasons.push(`gap sweep: ${p.sweepMachineOk === false ? "machine block missing or invalid" : `${droppedSweep} machine entr${droppedSweep === 1 ? "y" : "ies"} dropped`}`);
  }
  const sweepGap = incomplete(asObj(p.sweepRefutation));
  if (sweepGap) reasons.push(`sweep refuter: ${sweepGap}`);
  return reasons;
}

/**
 * T320 · 传输成功（ok:true）之后、记分之前的可用性检查：null = 可以记分；否则 { error, errorDetail }。
 * 机器块坏 / 有丢弃条目时 findings 只是 prose 里那份的一部分，覆盖不完整时 reviewer 自己说了没看完——两种都不是
 * 「reviewer 在这个范围里报了这些」，按 error 记、不进分母（与宿主不肯据此机械关闸同理）。
 * 先 primary（`machine_block_damaged`：primary 机器块坏 / findings 不是数组 / `droppedFindings` 不是一份 primary 为 0 的账），
 * 再覆盖（`coverage_incomplete`），再辅助 pass 与投票（`auxiliary_damaged`，见 `auxiliaryGaps`）；`droppedFindings` 非 null
 * 而上面都没解释到的（宿主照样置 dropped）也记 `auxiliary_damaged` —— 宿主不肯机械关的那一轮，评测不当干净的一轮记分。
 */
export function unusableReview(parsed) {
  const dropped = parsed?.droppedFindings ?? null;
  const primaryDropped = dropped !== null && asObj(dropped)?.primary !== 0;
  if (parsed?.primaryMachineOk !== true || primaryDropped || !Array.isArray(parsed.findings)) {
    const why = parsed?.primaryMachineOk !== true ? `primaryMachineOk ${JSON.stringify(parsed?.primaryMachineOk ?? null)}` : !Array.isArray(parsed.findings) ? "findings is not an array" : `droppedFindings ${JSON.stringify(dropped)}`;
    return { error: "machine_block_damaged", errorDetail: why.slice(0, 300) };
  }
  if (parsed.coverage?.complete !== true) {
    const uninspected = Array.isArray(parsed.coverage?.uninspected) ? parsed.coverage.uninspected : [];
    return { error: "coverage_incomplete", errorDetail: (uninspected.length ? `uninspected: ${uninspected.join("; ")}` : "coverage not declared complete").slice(0, 300) };
  }
  const aux = auxiliaryGaps(parsed);
  if (aux.length > 0 || dropped !== null) {
    return { error: "auxiliary_damaged", errorDetail: (aux.length ? aux.join("; ") : `droppedFindings ${JSON.stringify(dropped)}`).slice(0, 300) };
  }
  return null;
}

/** 没算打过分的那次（全 error / 出错超过上限）的诊断文件：`last-run.json` ⇒ `last-run.failed.json`（--out 给了别的名字同理）。 */
export function failedRunPath(outPath) {
  return `${outPath.replace(/\.json$/i, "")}.failed.json`;
}

function cliArgs(project, opts) {
  return [project, `--depth=${opts.depth}`, ...opts.passthrough];
}

async function runCase(repo, c, opts) {
  const started = Date.now();
  const tmp = mkdtempSync(join(tmpdir(), "genkiai-review-eval-"));
  snapshots.add(tmp);
  const wt = join(tmp, "wt");
  const base = { id: c.id, kind: c.kind, sha: c.sha, baseSha: c.baseSha };
  try {
    const snap = makeSnapshot(repo, c.sha, wt);
    const pre = await runNode(PREFETCH, [wt, "--since", c.baseSha]);
    const prefetched = pre.code === 0 ? lastJsonLine(pre.out) : null;
    if (!prefetched) return { ...base, error: `prefetch failed (exit ${pre.code}): ${pre.err.trim().slice(0, 300)}`, durationMs: Date.now() - started };
    const scopeFiles = [...String(prefetched.sinceDiff ?? "").matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]);
    const expectedInScope = (c.expected ?? []).filter((e) => scopeFiles.includes(e.file)).length;
    const command = `node ${PREFETCH} ${wt} --since ${c.baseSha} | node ${CLI} ${cliArgs(wt, opts).join(" ")}`;
    if (opts.dryRun) {
      return { ...base, dryRun: true, snapshot: wt, snapshotHead: snap.head, snapshotRefs: snap.refs, prefetchOk: true, scopeFiles: scopeFiles.length, expected: (c.expected ?? []).length, expectedInScope, command, durationMs: Date.now() - started };
    }
    const env = { ...process.env, GENKIAI_ROOT: join(tmp, "root"), GENKIAI_REVIEW_EVIDENCE_PARENT: join(tmp, "evidence") };
    mkdirSync(join(tmp, "root/data"), { recursive: true });
    mkdirSync(join(tmp, "evidence"), { recursive: true });
    const run = await runNode(CLI, cliArgs(wt, opts), { input: JSON.stringify(prefetched), env, timeoutMs: opts.timeoutMs });
    const parsed = lastJsonLine(run.out);
    if (run.timedOut) return { ...base, error: `cli timed out after ${Math.round(opts.timeoutMs / 60000)} min`, durationMs: Date.now() - started };
    if (!parsed || parsed.ok !== true) return { ...base, error: `cli failed (exit ${run.code}): ${String(parsed?.codexError ?? parsed?.error ?? run.err).trim().slice(0, 300)}`, durationMs: Date.now() - started };
    const unusable = unusableReview(parsed);
    if (unusable) return { ...base, ...unusable, durationMs: Date.now() - started };
    const s = scoreCase(c, parsed.findings, wt);
    return {
      ...base,
      ...s,
      scopeFiles: scopeFiles.length,
      expectedInScope,
      refuted: (parsed.findings ?? []).length - s.findings,
      coverageComplete: parsed.coverage?.complete === true,
      primaryMachineOk: parsed.primaryMachineOk ?? null,
      angles: parsed.angles ?? [],
      provider: parsed.reviewerProvider ?? null,
      model: parsed.reviewerModel ?? null,
      effort: parsed.reviewerEffort ?? null,
      // clean 的误报逐条留标题 / 位置，便于复核；recall / missed 的命中在 matches 里
      ...(c.kind === "clean" ? { reported: keptFindings(parsed.findings).map((f) => ({ severity: f.severity, file: normPath(f.file, wt), line: f.line, title: f.title })) } : {}),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return { ...base, error: String(err?.message ?? err).slice(0, 300), durationMs: Date.now() - started };
  } finally {
    snapshots.delete(tmp);
    if (!opts.keep) rmSync(tmp, { recursive: true, force: true });
  }
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function argValue(argv, name) {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

async function main() {
  const argv = process.argv.slice(2);
  const valueFlags = new Set(["--sample", "--depth", "--kind", "--concurrency", "--cases", "--out", "--seed", "--timeout-min"]);
  const repoArg = argv.find((a, i) => !a.startsWith("--") && !valueFlags.has(argv[i - 1]));
  const die = (msg) => { process.stderr.write(`score.mjs: ${msg}\n`); process.exit(2); };
  if (!repoArg) die("usage: node skills/review/evals/score.mjs <repoPath> [--sample N] [--depth quick|standard|thorough] [--kind recall|clean|missed] [--concurrency 3] [--dry-run]");
  const repo = resolve(repoArg);
  const sample = Number(argValue(argv, "--sample") ?? 30);
  const depth = argValue(argv, "--depth") ?? "standard";
  const kind = argValue(argv, "--kind");
  const concurrency = Number(argValue(argv, "--concurrency") ?? 3);
  const seed = argValue(argv, "--seed") ?? "0";
  const timeoutMin = Number(argValue(argv, "--timeout-min") ?? 60);
  const casesPath = resolve(argValue(argv, "--cases") ?? join(HERE, "cases.json"));
  const outPath = resolve(argValue(argv, "--out") ?? join(HERE, "last-run.json"));
  const dryRun = argv.includes("--dry-run");
  if (!Number.isInteger(sample) || sample < 1) die(`--sample wants a positive integer (got ${argValue(argv, "--sample")})`);
  if (!DEPTHS.includes(depth)) die(`--depth wants quick|standard|thorough (got ${depth})`);
  if (kind && !KINDS.includes(kind)) die(`--kind wants recall|clean|missed (got ${kind})`);
  if (!Number.isInteger(concurrency) || concurrency < 1) die("--concurrency wants a positive integer");
  if (!(timeoutMin > 0)) die("--timeout-min wants a positive number");
  if (!existsSync(join(repo, ".git"))) die(`not a git repository: ${repo}`);
  // 加固过的 git 读不了这个仓 ⇒ 带着 git 的原话退出（否则下面的 cat-file -e 失败会被说成「没有这些提交」）
  try {
    gitIn(repo, ["rev-parse", "--git-dir"]);
  } catch (err) {
    die(`git cannot read ${repo} with the hardened options: ${gitReason(err)}`);
  }
  // 原样转交给 cli 的旗标（模型 / effort / 角度 / 已知 bug 类）——选择逻辑只在 cli 里
  const passthrough = argv.filter((a) => /^--(model|effort|angle|common-bugs)=/.test(a));

  const file = JSON.parse(readFileSync(casesPath, "utf8"));
  const pool = (Array.isArray(file.cases) ? file.cases : []).filter((c) => !kind || c.kind === kind);
  const picked = sampleCases(pool, sample, seed);
  if (!picked.length) die(`no cases to score in ${casesPath}${kind ? ` (kind ${kind})` : ""}`);
  const missingSha = picked.filter((c) => gitStatus(repo, ["cat-file", "-e", `${c.sha}^{commit}`]) !== 0 || gitStatus(repo, ["cat-file", "-e", `${c.baseSha}^{commit}`]) !== 0);
  if (missingSha.length) die(`cases reference commits this repository does not have: ${missingSha.map((c) => c.id).join(", ")}`);
  // T320 · 缺对象不取、也不带着缺口打分：快照 checkout / prefetch 的 diff / reviewer 的 git log 都会撞上它（见文件头）
  let missing;
  try {
    missing = missingObjects(repo, [...new Set(picked.flatMap((c) => [c.sha, c.baseSha]))]);
  } catch (err) {
    die(`could not check the cases' history for missing objects: ${gitReason(err)}`);
  }
  if (missing.length) die(`${missing.length} object(s) missing from the history of the picked cases (first ${missing[0]}): a partial / promisor clone? lazy fetching is disabled, so nothing is scored — score from a complete clone`);

  const selection = resolveSelection(passthrough);
  const opts = { depth, passthrough, dryRun, keep: argv.includes("--keep"), timeoutMs: timeoutMin * 60_000 };
  const hashStart = reviewHash();
  const started = Date.now();
  const stop = (sig) => {
    for (const c of children) { try { process.kill(-c.pid, "SIGKILL"); } catch { /* 已退 */ } }
    if (!opts.keep) for (const dir of snapshots) rmSync(dir, { recursive: true, force: true });
    process.stderr.write(`score.mjs: ${sig} — reviewer children killed, ${opts.keep ? "snapshots kept (--keep)" : "snapshots removed"}; no last-run.json written\n`);
    process.exit(130);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  const results = new Array(picked.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= picked.length) return;
      results[i] = await runCase(repo, picked[i], opts);
      const r = results[i];
      const what = r.error ? `ERROR ${r.error.slice(0, 120)}${r.errorDetail ? ` (${r.errorDetail.slice(0, 120)})` : ""}` : r.dryRun ? `dry-run scope ${r.scopeFiles} files, expected in scope ${r.expectedInScope}/${r.expected}` : r.kind === "clean" ? `${r.findings} finding(s) on a clean case` : `${r.matched}/${r.expected} matched`;
      process.stderr.write(`[${i + 1}/${picked.length}] ${r.id} ${what} (${Math.round(r.durationMs / 1000)} s)\n`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, picked.length) }, worker));

  if (dryRun) {
    const leftover = results.filter((r) => r.snapshot && existsSync(r.snapshot)).length;
    console.log(JSON.stringify({ ok: results.every((r) => !r.error), dryRun: true, ...selection, depth, sample: picked.length, seed, leftoverSnapshots: opts.keep ? null : leftover, cases: results }));
    return;
  }
  const hashEnd = reviewHash();
  const recorded = results.find((r) => r.model) ?? {};
  const record = {
    at: new Date().toISOString(),
    provider: recorded.provider ?? selection.provider,
    model: recorded.model ?? selection.model,
    effort: recorded.effort ?? selection.effort,
    depth,
    sample: picked.length,
    seed,
    kind: kind ?? null,
    passthrough,
    casesFile: casesPath.startsWith(`${CODE_ROOT}/`) ? casesPath.slice(CODE_ROOT.length + 1) : casesPath,
    casesHead: file.head ?? null,
    durationMs: Date.now() - started,
    // 跑的过程中 reviewer 被改了 ⇒ 这份分数不对应任何一个版本：不写 hash，新鲜度守卫照红
    reviewHash: hashStart === hashEnd ? hashStart : null,
    ...(hashStart === hashEnd ? {} : { reviewHashChanged: { start: hashStart, end: hashEnd } }),
    scores: aggregate(results),
    cases: results,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  const failedPath = failedRunPath(outPath);
  // T320 · 一条都没记上分，或出错的超过 MAX_ERRORED_SHARE（Bug qmx98nky7）⇒ 这次不是「打过分」：不碰已有的 last-run.json
  //（新鲜度守卫照旧对照上一次真打过的分），记录落到 .failed.json，退出 1
  const share = erroredShare(results);
  const failed = share.errored === share.total ? "all_cases_errored" : share.over ? "too_many_cases_errored" : null;
  if (failed) {
    writeFileSync(failedPath, `${JSON.stringify({ ...record, failed }, null, 1)}\n`);
    console.log(JSON.stringify({ ok: false, error: failed, maxErroredShare: MAX_ERRORED_SHARE, out: null, failedOut: failedPath, kept: existsSync(outPath) ? outPath : null, provider: record.provider, model: record.model, effort: record.effort, depth, sample: record.sample, errors: record.scores.errors, reviewHash: record.reviewHash }));
    process.exitCode = 1;
    return;
  }
  writeFileSync(outPath, `${JSON.stringify(record, null, 1)}\n`);
  rmSync(failedPath, { force: true });
  console.log(JSON.stringify({ ok: record.reviewHash !== null, out: outPath, provider: record.provider, model: record.model, effort: record.effort, depth, sample: record.sample, scores: record.scores, reviewHash: record.reviewHash }));
  if (record.reviewHash === null) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`score.mjs: ${String(err?.stack ?? err)}\n`);
    process.exit(1);
  });
}
