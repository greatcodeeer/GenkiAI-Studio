// skills/review/evals/review-hash.mjs
//
// T320 · reviewer 的指纹与评测新鲜度。`reviewHash` = 五个文件内容的 sha256（顺序固定；每个文件前面垫相对路径与 NUL，
// 两个文件之间的字节挪动也算变化）。score.mjs 把它写进 last-run.json；smoke:review-evals-fresh 用 `evalsFreshness`
// 对照活文件 —— 改了 reviewer 的 prompt / 工具 / 传输而没重打分 ⇒ 红。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REVIEW_HASH_FILES = [
  "skills/review/cli.mjs",
  "skills/review/context.mjs",
  "skills/review/prefetch.mjs",
  "skills/review/claude-runner.mjs",
  "skills/review/gemini-runner.mjs",
];
export const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const LAST_RUN_REL = "skills/review/evals/last-run.json";
export const RESCORE_HINT = "node skills/review/evals/score.mjs <repoPath> --sample 30";
/**
 * 一次评测里出错的 case 最多占抽样的多少（含边界）。超过 ⇒ 这一次不算打过分：score.mjs 不覆盖 last-run.json、写 .failed.json、退出 1，
 * 新鲜度守卫也照红。历次正常打分出错 2–4 / 30；Bug qmx98nky7 那一次 25 / 30（23 条额度拒答）只靠 5 条记了分，却照样覆盖了 last-run.json。
 */
export const MAX_ERRORED_SHARE = 0.2;
/** cases 里出错的条数与总条数；`over` = 超过 `MAX_ERRORED_SHARE`。 */
export function erroredShare(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const errored = list.filter((c) => c && typeof c === "object" && !Array.isArray(c) && c.error).length;
  return { errored, total: list.length, over: list.length > 0 && errored / list.length > MAX_ERRORED_SHARE };
}

/** 指纹；任一文件缺失直接抛（缺文件不是「新的版本」，是坏树）。 */
export function reviewHash(root = CODE_ROOT) {
  const h = createHash("sha256");
  for (const rel of REVIEW_HASH_FILES) {
    h.update(`${rel}\0`);
    h.update(readFileSync(join(root, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * last-run.json 是否对得上当前的 reviewer：{ ok, reason, expected, recorded }。
 * 红的情形：文件缺、读不了 / 不是 JSON、是 dry-run 记录、没有 reviewHash、hash 不符、没有 scores、cases 为空、
 * 或 cases 里一条记上分的都没有（全是 error：reviewer 一次都没跑成，hash 对得上也不是「打过分」），
 * 或出错的 case 超过 `MAX_ERRORED_SHARE`。
 */
export function evalsFreshness(root = CODE_ROOT, lastRunPath = join(root, LAST_RUN_REL)) {
  const expected = reviewHash(root);
  const red = (reason, recorded = null) => ({ ok: false, reason, expected, recorded, hint: `${RESCORE_HINT}, then record the scores in AUDIT.md` });
  if (!existsSync(lastRunPath)) return red(`no ${LAST_RUN_REL}: the reviewer has never been scored`);
  let run;
  try {
    run = JSON.parse(readFileSync(lastRunPath, "utf8"));
  } catch (err) {
    return red(`${LAST_RUN_REL} is not readable JSON (${String(err?.message ?? err).slice(0, 120)})`);
  }
  if (!run || typeof run !== "object" || Array.isArray(run)) return red(`${LAST_RUN_REL} is not an object`);
  if (run.dryRun === true) return red(`${LAST_RUN_REL} is a dry-run record, not a scored run`);
  if (typeof run.reviewHash !== "string" || !/^[0-9a-f]{64}$/.test(run.reviewHash)) return red(`${LAST_RUN_REL} carries no reviewHash`);
  if (run.reviewHash !== expected) return red(`reviewer changed since the last scored run (recorded ${run.reviewHash.slice(0, 12)}, live ${expected.slice(0, 12)})`, run.reviewHash);
  if (!run.scores || typeof run.scores !== "object") return red(`${LAST_RUN_REL} carries no scores`, run.reviewHash);
  if (!Array.isArray(run.cases) || run.cases.length === 0) return red(`${LAST_RUN_REL} scored no cases`, run.reviewHash);
  // T320 · 至少一条真记上分（没有 error）、出错的不超过上限 —— score.mjs 这两种都不写这个文件，这里再挡一次手抄 / 旧版本写出的记录
  const scored = run.cases.filter((c) => c && typeof c === "object" && !Array.isArray(c) && !c.error && !c.dryRun).length;
  if (scored === 0) return red(`${LAST_RUN_REL} scored no cases successfully (${run.cases.length} case(s), all errored)`, run.reviewHash);
  const share = erroredShare(run.cases);
  if (share.over) return red(`${LAST_RUN_REL} has ${share.errored} of ${share.total} case(s) errored (more than ${Math.round(MAX_ERRORED_SHARE * 100)}%): too few cases were scored`, run.reviewHash);
  return { ok: true, reason: "fresh", expected, recorded: run.reviewHash, hint: null };
}
