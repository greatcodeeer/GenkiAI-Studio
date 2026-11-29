#!/usr/bin/env node
// skills/review/evals/build.mjs
//
// T320 · review 评测集：从 git 历史切三类 case（只读，不调模型）。
//
//   node skills/review/evals/build.mjs <repoPath> [--out <cases.json>] [--since YYYY-MM-DD] [--verbose]
//
// 数据源只有 git：`audit @` 提交里的 AUDIT.md（Meta / 主 Claude 判定 / reviewer 报告机器块）与 `fix(` / `fix:` 提交。
// 每个 case 只存 { id, kind, sha, baseSha, expected: [{ title, file }], label, source }；score.mjs 在 sha 的只读快照上
// 跑 `prefetch --since baseSha | cli`，看 reviewer 找不找得到 expected。
//
// - recall：判定段「认可 / 必修」（含「共识 / 必修」「认可 / 跟进修复」等旧形状）里被采纳的条目，引用的文件在
//   baseSha..sha 的改动里、这一轮 reviewer 报告（机器块 / Location 行）也报过这个文件、之后有 commit 动过它（修了）。
//   一个 audit 一个 case，expected = 那几条。
// - clean：reviewer 机器块 0 finding、判定 0 必修的 audit；sha 是 HEAD（或 origin/main）的祖先；范围里至少一个非文档文件；
//   且之后没有任何 fix 提交「追责」到这个范围（见下），也没有任何 missed 证据落在它身上：同一范围（base..sha）已成
//   missed case 的、范围里含 `CAUGHT_BY_LAYER: review` 根因引入 commit 的，都不算 clean（在取最新 CASE_CAP 条之前剔）。
// - missed：reviewer 没报、后来证明是 bug 的。三个来源合并到同一个 audit 的 case 上：
//   ① fix 提交追责：fix 删掉 / 改掉的代码行在 fix^ 上 `git blame` 回引入它的 commit C；有 audit 的范围含 C、
//      该 audit 的 sha 早于这个 fix（bug 当时在）、reviewer 报告里没有任何条目落在这个文件 ⇒ 记给离 fix 最近的那个 audit；
//   ② 判定段「必修」里主 Claude 自己补的条目（我补 / 补漏），且这一轮 reviewer 没报过那个文件 —— 同一范围里漏了；
//   ③ 任何一版 AUDIT.md 里带 `- CAUGHT_BY_LAYER: review` 的根因节（T320 §7）：根因引用的 file:line 在那份 AUDIT 的
//      被审 sha（取法同下面的「sha」）上 blame 回引入 commit，再找覆盖它的 audit；没有 audit 覆盖 ⇒ 范围就是那个
//      commit 本身（C^..C）。
//
// 近似（写在这里，SKILL.md 评测段同口径）：
// - 「追责」= `git blame` 的行级近似，不是语义判定：只看 fix 删掉 / 改掉的旧行（纯新增行追不到）；fix 一次删超过
//   FIX_MAX_REMOVED_LINES 行代码的当成重构、不进 missed（clean 的污染判定仍算它，宁可少一个 clean）；引入与修复相隔
//   超过 MISSED_MAX_AGE_DAYS 天的不进 missed；fix 动到的文件里只要有一个被该 audit 报过，就当它是在修那条 finding。
// - 只看代码文件：文档 / 锁文件 / 构建产物不进 expected；冒烟 / 测试文件不进 missed（recall 里主 Claude 采纳的照收）。
// - sha：标题记的是一轮 review（`audit @ <sha> (#N)` / `(#N, …)`）⇒ 标题的 sha 优先（标题是这一轮写的；Meta 常是上一轮
//   留下没改的，本仓 T310–T312 四份 audit 共用一份过期的 Meta）；其余标题（`(grade #N)`、`(gate closed by human)`、
//   `(#N 收尾)`、没有轮次的「记录 / 修完」类）的 sha 是写记录时的 HEAD、不是被审的那个 ⇒ Meta 的 Top SHA / 受审 SHA 优先。
//   首选的解析不了才退到另一个。宿主机械写的 audit（标题含 `host all-green` / `host minor-only`）只认标题：它的上半区
//   （Meta、判定段）是原样继承的上一份，Meta 的 sha / 基线、判定段的必修条目都不是这一轮的事实，一概不读。
// - baseSha：Meta 里明写的 rangeBase / `<a>..<b>` / 「基线 `<sha>`」/ `--since <sha>` 优先（只在 Meta 的 Top SHA 与
//   上面定下的 sha 是同一个提交、或 Meta 没写 Top SHA 时才信——对不上说明 Meta 是继承来的）；否则取 Top SHA 自身或最近的
//   祖先 audit 提交（「上一份 audit 之后的产出」）。Top SHA 本身就是 audit 提交 ⇒ 范围为空、不成 case。
// - 范围过大（> MAX_SCOPE_FILES 个文件或 > MAX_SCOPE_LINES 行）的 audit 不成 case（一枪 review 的成本失控）。
// - bugfind audit（标题含 bugfind / Meta 有 Bugfind #）与宿主机械 audit（all-green / minor-only）的判定段（继承上一份）
//   不当 review 判定读。
// - 审的是「sha 之上没提交的工作树」的 audit（Meta 写明）不出 recall / 补漏；recall 条目若 reviewer 机器块里那个文件的
//   引用原文在 sha 上一段都找不到，也当作审的不是这份代码、不收（原文可验时才验，老 audit 没有机器块就不验）。
//
// 每类取最新 CASE_CAP 条（按来源提交时间）。输出顶层 { generatedAt, head, since, counts, cases }。
// 历史不全（部分克隆 / promisor 仓缺对象）不切：退出 1、不写 cases.json；缺的对象从不懒取（见 git 段）。

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CASE_CAP = 60;
export const FIX_MAX_REMOVED_LINES = 80;
export const MISSED_MAX_AGE_DAYS = 21;
export const MAX_SCOPE_FILES = 120;
export const MAX_SCOPE_LINES = 12_000;
export const CAUGHT_BY_LAYER_RE = /^\s*-?\s*CAUGHT_BY_LAYER:\s*(review|acceptance|grade|verify|security|none)\b/m;

const HERE = dirname(fileURLToPath(import.meta.url));
const SHA_RE = /^[0-9a-f]{40}$/;
const HEX_TOKEN = /\b[0-9a-f]{7,40}\b/;

// ─── 文件分类 ────────────────────────────────────────────────────────────────

// 构建产物：通用形状 + 本仓两处入库的打包产物（Deploy relay 重建的 welcome 站、接入端打出的 imd 宿主脚本）
const GENERATED = [/(^|\/)(dist|build|node_modules)\//, /(^|\/)assets\//, /\.min\.js$/, /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/, /last-run(?:\.failed)?\.json$/, /(^|\/)cases\.json$/, /^client\/relay\/welcome\//, /^client\/relay\/imd\/genki-imd-host\.js$/];
const DOC_EXT = /\.(md|txt|rst)$/i;
const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|bash|zsh|go|rs|swift|kt|java|rb|sql|css|scss|html|vue|svelte|json|ya?ml|toml)$/i;
const TEST_FILE = [/-smoke\.mjs$/, /(^|\/)(tests?|__tests__)\//, /(^|\/)selftest\.mjs$/, /\.(test|spec)\.[cm]?[jt]sx?$/];

/** 能当 expected 的文件：代码 / 配置（不含文档、锁文件、构建产物、AUDIT.md 自己）。 */
export function isExpectableFile(path) {
  return CODE_EXT.test(path) && !DOC_EXT.test(path) && !GENERATED.some((re) => re.test(path));
}
/** fix 追责只看产品代码：再去掉 json / yaml 与冒烟、测试。 */
export function isBlameableFile(path) {
  return isExpectableFile(path) && !/\.(json|ya?ml|toml)$/i.test(path) && !TEST_FILE.some((re) => re.test(path));
}

// ─── git ─────────────────────────────────────────────────────────────────────

// T320 · 被切的仓库不可信：它的 .git/config 与 .gitattributes 能点名 textconv / 外部 diff 驱动、fsmonitor 钩子、签名校验程序，
// `git show -U0` / `git blame` / `git log -G` 会照着去执行（实测：三条都起 textconv）—— 在任何 reviewer 沙箱之前、以跑评测的人的身份。
// 所以本文件每个 git 子进程都只经 `gitChild` 起：`-c` 压掉会起命令的几项（命令行优先于仓库配置），出 diff 的子命令带
// `--no-ext-diff --no-textconv`（blame 只认 `--no-textconv`，给它 `--no-ext-diff` 会退出 129），全局 / 系统配置不读、
// 不等终端、不顺手写 index。只关掉转换与外部程序：各调用点的 `--format` 本来就是显式的，输出形状与解析不变。
// T320 · 懒取也关：部分克隆 / promisor 仓缺一个历史对象时，git 会照仓库配置去 promisor 远端取（`core.sshCommand`、
// `remote.<r>.uploadpack` 之类由仓库点名的命令，以跑评测的人的身份、带着他的凭据）。顶层 `--no-lazy-fetch` + 环境
// `GIT_NO_LAZY_FETCH=1`（git 2.45 起；更老的 git 不认这个旗标、直接退出 129 —— 宁可不跑也不取）。缺的对象只会报错，
// 不会被取回；`assertComplete` 在切之前把缺对象当错误整个拒掉（见那里）。
export const GIT_SAFE_CONFIG = ["--no-lazy-fetch", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "gpg.program=/usr/bin/false"];
export const GIT_SAFE_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
const GIT_DIFF_SUBCOMMANDS = new Set(["log", "show", "diff"]);
/** git 子命令 + 参数 ⇒ 加固后的完整 argv（导出供冒烟直测）。 */
export function safeGitArgs(args) {
  const [sub, ...rest] = args;
  const guard = sub === "blame" ? ["--no-textconv"] : GIT_DIFF_SUBCOMMANDS.has(sub) ? ["--no-ext-diff", "--no-textconv"] : [];
  return [...GIT_SAFE_CONFIG, sub, ...guard, ...rest];
}
/** 本文件唯一起 git 的地方。`statusOnly` ⇒ 只要退出码（spawnSync，不抛）；`encoding: null` ⇒ 返回 Buffer。 */
function gitChild(repo, args, { input, maxBuffer = 2 ** 30, encoding = "utf8", statusOnly = false } = {}) {
  const argv = safeGitArgs(args);
  const options = { cwd: repo, env: { ...process.env, ...GIT_SAFE_ENV }, input, maxBuffer, stdio: ["pipe", "pipe", "pipe"] };
  if (statusOnly) return spawnSync("git", argv, options).status;
  return execFileSync("git", argv, encoding === null ? options : { ...options, encoding });
}

export function makeGit(repo) {
  const run = (args, { allowFail = false, input } = {}) => {
    try {
      return gitChild(repo, args, { input });
    } catch (err) {
      if (allowFail) return null;
      throw new Error(`git ${args.join(" ")} failed: ${String(err?.stderr ?? err).trim().slice(0, 300)}`);
    }
  };
  const isAncestorCache = new Map();
  const resolveCache = new Map();
  return {
    run,
    /** 一个 token（短 sha / ref）解析成提交的全 sha；解析不了 / 有歧义 ⇒ null。 */
    resolve(token) {
      if (!token) return null;
      if (resolveCache.has(token)) return resolveCache.get(token);
      const out = run(["rev-parse", "--verify", "--quiet", `${token}^{commit}`], { allowFail: true });
      const sha = out && SHA_RE.test(out.trim()) ? out.trim() : null;
      resolveCache.set(token, sha);
      return sha;
    },
    /** a 是 b 的祖先或就是 b。 */
    isAncestor(a, b) {
      if (!a || !b) return false;
      if (a === b) return true;
      const key = `${a}>${b}`;
      if (!isAncestorCache.has(key)) {
        isAncestorCache.set(key, gitChild(repo, ["merge-base", "--is-ancestor", a, b], { statusOnly: true }) === 0);
      }
      return isAncestorCache.get(key);
    },
    /**
     * T320 · revs 可达的历史（减去 exclude 可达的）一个对象都不缺，否则抛。`rev-list --objects --missing=print` 只列不取
     * （缺的那行以 `?` 开头），本仓全历史约 0.2 s。缺对象时各读法不一定报错：`blame` 说「no such path」、`cat-file --batch`
     * 说 missing，静默跳过会让 fix 追责与 clean 的污染判定少证据（把该剔的范围当 clean）—— 所以缺一个就整个不切。
     */
    assertComplete(revs, exclude = []) {
      const out = run(["rev-list", "--objects", "--missing=print", ...revs, ...(exclude.length ? ["--not", ...exclude] : [])]);
      const missing = out.split("\n").filter((l) => l.startsWith("?")).map((l) => l.slice(1).trim());
      if (missing.length) {
        throw new Error(`${missing.length} object(s) missing from the history being read (first ${missing[0]}): a partial / promisor clone? lazy fetching is disabled here, so the cases are not built from incomplete history — build from a complete clone`);
      }
    },
    /** 一次 `cat-file --batch` 读一批 `<rev>:<path>`；缺的位置是 null。 */
    readBlobs(specs) {
      if (!specs.length) return [];
      const out = gitChild(repo, ["cat-file", "--batch"], { input: `${specs.join("\n")}\n`, maxBuffer: 2 ** 31, encoding: null });
      const res = [];
      let pos = 0;
      for (let i = 0; i < specs.length; i++) {
        const nl = out.indexOf(10, pos);
        const header = out.subarray(pos, nl).toString("utf8");
        pos = nl + 1;
        const m = header.match(/^[0-9a-f]{40} blob (\d+)$/);
        if (!m) { res.push(null); continue; }
        const size = Number(m[1]);
        res.push(out.subarray(pos, pos + size).toString("utf8"));
        pos += size + 1;
      }
      return res;
    },
  };
}

// ─── AUDIT.md 解析（对历史上的多种形状宽容）────────────────────────────────────

function headingLevel(line) {
  return line.match(/^(#{1,6})\s/)?.[1].length ?? 0;
}

/** 取一个标题（正则匹配标题文字）下的正文，直到下一个同级或更高级标题。 */
export function sectionOf(text, titleRe) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => headingLevel(l) >= 2 && headingLevel(l) <= 3 && titleRe.test(l.replace(/^#+\s*/, "")));
  if (start < 0) return null;
  const level = headingLevel(lines[start]);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = headingLevel(lines[i]);
    if (h > 0 && h <= level) { end = i; break; }
  }
  return lines.slice(start + 1, end).join("\n");
}

/** Meta 段：`- 键: 值` 行 → { 键: 值 }（中英文冒号都认）。 */
export function parseMeta(text) {
  const body = sectionOf(text, /^Meta\b/) ?? "";
  const meta = {};
  for (const m of body.matchAll(/^\s*-\s*([^:：\n]{1,40})[:：]\s*(.*)$/gm)) {
    const key = m[1].trim();
    if (!(key in meta)) meta[key] = m[2].trim();
  }
  return { meta, raw: body };
}

const MUSTFIX_LABEL = /^(认可|共识)\s*\/\s*(必修|跟进修复)|^必修/;
const DISPUTED_LABEL = /^(存疑|分歧|推翻|否决)/;
const OPTIONAL_LABEL = /^可选/;
// 「无」是 CJK 字，\b 在它后面不成立（JS 的 \b 只认 ASCII 词字符）——用「后面不是英文字母」代替
const NONE_ITEM = /^[\s*_~(（]*(无|none|no issues?|n\/a)(?![A-Za-z])/i;
const SUPPLEMENT = /我补|补漏|主\s*Claude\s*补|main[- ]claude/i;

/** 判定段里 `**标签**` 起头的块 → [{ label, bullets: [{ first, lines }] }]。只认行首（≤1 空格）的顶层条目。 */
export function verdictBlocks(verdict) {
  const blocks = [];
  let cur = null;
  let bullet = null;
  for (const line of verdict.split("\n")) {
    const label = line.match(/^\*\*([^*\n]+)\*\*/);
    if (label || /^#/.test(line)) {
      cur = label ? { label: label[1].trim(), bullets: [] } : null;
      if (cur) blocks.push(cur);
      bullet = null;
      continue;
    }
    if (!cur) continue;
    const top = line.match(/^ ?(?:[-*]|\d+[.)])\s+(.*)$/);
    if (top) {
      bullet = { first: top[1], lines: [top[1]] };
      cur.bullets.push(bullet);
    } else if (bullet && /^\s+\S/.test(line)) {
      bullet.lines.push(line.trim());
    } else if (!line.trim()) {
      // 空行不结束条目（条目里常有空行分段）
    } else {
      bullet = null;
    }
  }
  return blocks;
}

/** 条目首行 → 标题：去掉编号 / [severity] / 「major ·」前缀；剩下的以 `**` 开头就取那段粗体，否则取到第一个分隔符；
 *  开头是路径（`a/b.ts:12` 后接 —— / ：或直接接文字）就跳过路径。粗体不在开头时不取（那多半是「**修**：…」这种小标）。 */
export function bulletTitle(first) {
  const strip = (t) => t
    .replace(/^\s*(?:#?\d+|F\d+|\[\d+\])\s+/, "")
    .replace(/^\[[^\]]*\]\s*/, "")
    .replace(/^(critical|major|minor|nit)\b[^\s]*\s*[·:：,，]?\s*/i, "");
  let t = strip(first);
  const bold = t.match(/^\*\*(.+?)\*\*/);
  if (bold) t = strip(bold[1]);
  const lead = t.match(/^(?:`[^`]+`\s*)+(?:[—–-]{1,2}|[:：])?\s*(.+)$/);
  if (lead) t = lead[1];
  t = t.replace(/\*\*/g, "").replace(/`/g, "");
  t = t.split(/(?:（|\(|。|；|——|\s—\s|：)/)[0].trim();
  return t.slice(0, 160);
}

/** 文本里可能是路径的 token（反引号里的优先），去掉 `:行号`。 */
export function pathTokens(text) {
  const out = [];
  const push = (raw) => {
    const t = raw.trim().replace(/^[ab]\//, "").replace(/^\.\//, "").replace(/[:#]L?\d+(?:[-–]\d+)?(?::\d+)?$/, "").replace(/[),.;:，。；）]+$/, "");
    if (/[\w.-]+\.[A-Za-z0-9]{1,6}$/.test(t) && !/\s/.test(t) && !out.includes(t)) out.push(t);
  };
  for (const m of text.matchAll(/`([^`\n]+)`/g)) for (const part of m[1].split(/\s+/)) push(part);
  for (const m of text.matchAll(/(?:^|[\s（(、,，])((?:[\w@.~-]+\/|\.\.\.\/)*[\w@.-]+\.[A-Za-z]{1,6})(?::\d+)?/g)) push(m[1]);
  return out;
}

/** token → 范围里的那个文件：完全相同 > 路径边界上的后缀唯一匹配 > `a/.../b.tsx` 形式。歧义 ⇒ null。 */
export function resolveInScope(token, scopeFiles) {
  if (scopeFiles.includes(token)) return token;
  if (token.includes("...")) {
    const re = new RegExp(`(^|/)${token.split("...").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    const hits = scopeFiles.filter((f) => re.test(f));
    return hits.length === 1 ? hits[0] : null;
  }
  const hits = scopeFiles.filter((f) => f.endsWith(`/${token}`));
  return hits.length === 1 ? hits[0] : null;
}

/** reviewer 报告节里的 findings 个数与报过的文件。机器块优先，其次 `### [severity]` 标题；都没有 ⇒ count null。 */
export function reviewerFindings(text) {
  const start = text.search(/^#{2,3}\s+(Codex|Claude)\s+Reviewer\s*报告/m);
  if (start < 0) return { count: null, files: [], evidence: [] };
  let report = text.slice(start);
  const ref = report.search(/^#{2,3}\s+Refuter/m);
  if (ref > 0) report = report.slice(0, ref);
  const files = [];
  const evidence = []; // [{ token, quote }]：机器块里每条 finding 的文件 token 与引用的原文（验证「审的就是 sha 上这份代码」用）
  for (const m of report.matchAll(/^\s*-\s*Location:\s*(.+)$/gm)) files.push(...pathTokens(m[1]));
  let count = null;
  const blocks = [...report.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  for (let i = blocks.length - 1; i >= 0 && count === null; i--) {
    try {
      const parsed = JSON.parse(blocks[i][1]);
      if (Array.isArray(parsed?.findings)) {
        count = parsed.findings.length;
        for (const f of parsed.findings) {
          if (typeof f?.file !== "string") continue;
          const tokens = pathTokens(`\`${f.file}\``);
          files.push(...tokens);
          if (typeof f.evidence === "string") for (const token of tokens) evidence.push({ token, quote: f.evidence });
        }
      }
    } catch {
      // 坏机器块：往前找，或退回标题计数
    }
  }
  if (count === null) {
    const issues = sectionOf(report, /^Issues\b/);
    if (issues !== null) {
      const n = [...issues.matchAll(/^###\s*\[(critical|major|minor|nit)/gim)].length;
      count = n > 0 || /No issues found/i.test(issues) ? n : null;
    }
  }
  return { count, files: [...new Set(files)], evidence };
}

/** 引用原文的片段（按换行 / 省略号切开、去空白后 ≥ 12 字符）有一段出现在文件里 ⇒ true。没有可用片段 ⇒ null（验不了）。 */
export function quoteInFile(quote, body) {
  const squash = (t) => t.replace(/\s+/g, "");
  const parts = String(quote).split(/\n|\.\.\.|…/).map((p) => squash(p.replace(/^\s*[-+]\s?/, "").replace(/^`+|`+$/g, ""))).filter((p) => p.length >= 12);
  if (!parts.length) return null;
  const hay = squash(body);
  return parts.some((p) => hay.includes(p));
}

// 审的是「Top SHA 之上没提交的工作树」的那种 audit（Meta 的 Diff / 主审范围或标题写明）：sha 上没有被审的代码，
// recall 与「主 Claude 补漏」都不能拿这个 sha 当被审状态；clean 照收（范围里的代码事后没被追责就是干净的）。
const UNCOMMITTED_REVIEW = /工作树对\s*`?[0-9a-f]{7}|工作区里没提交|审的是工作区|未提交工作树|未提交改动\s*[1-9]\d*\s*个?文件|working tree (?:against|vs\.?)\s*`?[0-9a-f]{7}/i;

/** Meta 里明写的范围起点 token（rangeBase / `a..b` / 基线 / --since）；没有 ⇒ null。`head` 是 `a..b` 的 b（HEAD ⇒ null）。 */
export function explicitBase(meta) {
  const keys = Object.keys(meta);
  for (const k of keys) {
    if (/^(rangeBase|Base SHA|base)$/i.test(k)) {
      const tok = meta[k].match(HEX_TOKEN)?.[0];
      if (tok) return { base: tok, head: meta[k].match(/rangeHead:\s*([0-9a-f]{7,40})/)?.[1] ?? null };
    }
  }
  const all = keys.map((k) => `${k}: ${meta[k]}`).join("\n");
  const range = all.match(/\b([0-9a-f]{7,40})\.\.([0-9a-f]{7,40}|HEAD)\b/);
  if (range) return { base: range[1], head: range[2] === "HEAD" ? null : range[2] };
  const baseline = all.match(/基线\s*`?([0-9a-f]{7,40})/) ?? all.match(/--since\s+`?([0-9a-f]{7,40})/) ?? all.match(/\bbase(?:line)?\s*`([0-9a-f]{7,40})`/i);
  if (baseline) return { base: baseline[1], head: null };
  return null;
}

// 宿主机械写的 audit（gate-host allGreenAudit）：标题 `audit @ <sha8> (#N, host all-green)` / `(#N, host minor-only)`
const HOST_AUDIT = /\bhost (?:all-green|minor-only)\b/i;

// 标题记的是一轮 review：`audit @ <sha> (#N)` / `(#N, …)`（宿主 audit、bugfind 也是这个形状）
const ROUND_SUBJECT = /^audit @ [0-9a-f]{7,40} \(#\d+[,)]/;

/** 一份 AUDIT.md + 提交标题 → 结构化事实。`topToken` = 被审 sha 的首选 token、`altToken` = 首选解析不了时的退路（见文件头）；
 *  `metaToken` = Meta 写的那个，buildCases 用它判断 Meta 是不是这一轮的（对不上 ⇒ Meta 的基线不信）。宿主 audit 的
 *  Meta / 判定段整段不读（metaToken / altToken 都是 null）。 */
export function parseAudit(text, subject) {
  const hostAudit = HOST_AUDIT.test(subject);
  const { meta } = hostAudit ? { meta: {} } : parseMeta(text);
  const subjectToken = subject.match(/^audit @ ([0-9a-f]{7,40})\b/)?.[1] ?? null;
  const metaToken = (meta["Top SHA"] ?? meta["受审 SHA"] ?? meta["Reviewed SHA"] ?? "").match(HEX_TOKEN)?.[0] ?? null;
  const [first, second] = hostAudit || ROUND_SUBJECT.test(subject) ? [subjectToken, metaToken] : [metaToken, subjectToken];
  const topToken = first ?? second;
  const altToken = first && second && second !== first ? second : null;
  const bugfind = /bugfind/i.test(subject) || "Bugfind #" in meta || /^bugfind/i.test(meta["Mode"] ?? "");
  const hostAllGreen = /host all-green/i.test(subject);
  const verdict = hostAudit ? null : sectionOf(text, /^主\s*Claude\s*最终判定/);
  const mustFix = [];
  const counts = { mustFix: null, disputed: null, optional: null };
  if (verdict !== null) {
    counts.mustFix = 0; counts.disputed = 0; counts.optional = 0;
    for (const block of verdictBlocks(verdict)) {
      const items = block.bullets.filter((b) => !NONE_ITEM.test(b.first.replace(/\*\*/g, "")));
      if (MUSTFIX_LABEL.test(block.label)) {
        counts.mustFix += items.length;
        for (const b of items) {
          mustFix.push({
            title: bulletTitle(b.first),
            severity: b.first.match(/\b(critical|major|minor|nit)\b/i)?.[1].toLowerCase() ?? null,
            refuter: b.first.match(/\b(CONFIRMED|PLAUSIBLE|REFUTED|UNVERIFIED)\b/)?.[1] ?? null,
            supplement: SUPPLEMENT.test(b.first) || SUPPLEMENT.test(block.label),
            tokens: [...pathTokens(b.first), ...pathTokens(b.lines.slice(1).join("\n"))],
          });
        }
      } else if (DISPUTED_LABEL.test(block.label)) counts.disputed += items.length;
      else if (OPTIONAL_LABEL.test(block.label)) counts.optional += items.length;
    }
  }
  const reviewer = reviewerFindings(text);
  const layer = text.match(CAUGHT_BY_LAYER_RE)?.[1] ?? null;
  return {
    topToken,
    altToken,
    metaToken,
    bugfind,
    hostAudit,
    hostAllGreen,
    depth: (meta["Depth"] ?? "").match(/^(quick|standard|thorough)/)?.[1] ?? null,
    reviewerLine: meta["Reviewer"] ?? meta["Reviewers"] ?? null,
    review: meta["Review #"] ?? null,
    explicit: explicitBase(meta),
    counts,
    mustFix,
    reviewerCount: reviewer.count,
    reviewerTokens: reviewer.files,
    reviewerEvidence: reviewer.evidence,
    uncommittedReview: UNCOMMITTED_REVIEW.test(`${subject}\n${meta["Top SHA"] ?? ""}\n${meta["Diff"] ?? ""}\n${meta["主审范围"] ?? ""}`),
    reportedTokens: [...reviewer.files, ...mustFix.flatMap((f) => f.tokens)],
    layer,
    meta,
  };
}

/** 根因节里引用的第一个 file:line（带行号的才算）。 */
export function rootCauseCite(text) {
  const sec = sectionOf(text, /根因|root cause/i) ?? text;
  for (const m of sec.matchAll(/`([^`\n]+?):(\d+)(?:[-–]\d+)?`/g)) {
    const file = m[1].trim().replace(/^[ab]\//, "");
    if (/[\w.-]+\.[A-Za-z0-9]{1,6}$/.test(file)) return { file, line: Number(m[2]) };
  }
  return null;
}

/** `git show -U0` 的输出 → { file: [[start, count], …] }（旧侧被删 / 被改的行段）。 */
export function removedRanges(patch) {
  const out = {};
  let file = null;
  for (const line of patch.split("\n")) {
    const f = line.match(/^--- (?:a\/(.+)|\/dev\/null)$/);
    if (f) { file = f[1] ?? null; continue; }
    const h = line.match(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/);
    if (h && file) {
      const count = h[2] === undefined ? 1 : Number(h[2]);
      if (count > 0) (out[file] ??= []).push([Number(h[1]), count]);
    }
  }
  return out;
}

// ─── 构建 ────────────────────────────────────────────────────────────────────

export function buildCases(repo, { since = null, verbose = false } = {}) {
  const git = makeGit(repo);
  const log = (...a) => { if (verbose) process.stderr.write(`${a.join(" ")}\n`); };
  const head = git.resolve("HEAD");
  // 解析不了 ⇒ 先把 git 的原话抛出来（不是仓库、没有提交、git 早于 2.45 不认 --no-lazy-fetch），不笼统地说「没有 HEAD」
  if (!head) git.run(["rev-parse", "--verify", "HEAD"]);
  if (!head) throw new Error("repository has no HEAD");
  const tips = [head, git.resolve("origin/main")].filter(Boolean);
  const reachableSet = new Set(git.run(["rev-list", ...new Set(tips)]).split("\n").filter(Boolean));
  git.assertComplete([...new Set(tips)]);
  const reachable = (sha) => reachableSet.has(sha);
  const sinceArgs = since ? [`--since=${since}T00:00:00`] : [];

  // 全部提交（时间 / 标题），audit 与 fix 都从这里挑
  const rows = git.run(["log", "--format=%H%x09%ct%x09%s", ...sinceArgs, "HEAD"]).split("\n").filter(Boolean).map((l) => {
    const [sha, ct, ...rest] = l.split("\t");
    return { sha, time: Number(ct) * 1000, subject: rest.join("\t") };
  });
  const timeOf = new Map(rows.map((r) => [r.sha, r.time]));
  const commitTime = (sha) => {
    if (!timeOf.has(sha)) timeOf.set(sha, Number(git.run(["show", "-s", "--format=%ct", sha]).trim()) * 1000);
    return timeOf.get(sha);
  };
  const auditRows = rows.filter((r) => /^audit @ /.test(r.subject));
  const fixRows = rows.filter((r) => /^fix[(:]/i.test(r.subject));
  const texts = git.readBlobs(auditRows.map((r) => `${r.sha}:AUDIT.md`));
  log(`audit commits ${auditRows.length}, fix commits ${fixRows.length}`);

  // 最近的祖先 audit 提交（含自身）：沿 first-parent 链一次算好
  const auditSet = new Set(auditRows.map((r) => r.sha));
  const chain = git.run(["rev-list", "--first-parent", "HEAD"]).split("\n").filter(Boolean).reverse();
  const nearestAudit = new Map();
  let lastAudit = null;
  for (const sha of chain) {
    if (auditSet.has(sha)) lastAudit = sha;
    nearestAudit.set(sha, lastAudit);
  }

  const scopeCache = new Map();
  const scopeOf = (base, sha) => {
    const key = `${base}..${sha}`;
    if (!scopeCache.has(key)) {
      const files = [];
      let lines = 0;
      for (const l of git.run(["diff", "--numstat", "--no-renames", base, sha]).split("\n").filter(Boolean)) {
        const [a, d, ...p] = l.split("\t");
        files.push(p.join("\t"));
        lines += (Number(a) || 0) + (Number(d) || 0);
      }
      const commits = git.run(["rev-list", key]).split("\n").filter(Boolean);
      scopeCache.set(key, { files, lines, commits });
    }
    return scopeCache.get(key);
  };

  // 被审的 sha：首选 token（轮次标题 / 宿主 audit ⇒ 标题的，其余 ⇒ Meta 的）解析不了才退到另一个（宿主 audit 没有退路）
  const reviewedSha = (a) => git.resolve(a.topToken) ?? (a.altToken ? git.resolve(a.altToken) : null);

  // ── audits ⇒ 结构化（sha / base / 范围）──
  const audits = [];
  const stats = { audits: auditRows.length, parsed: 0, noSha: 0, unreachable: 0, emptyScope: 0, oversized: 0, bugfind: 0, layerLines: 0, staleMeta: 0, zeroFinding: 0, docsOnly: 0, tainted: 0, missedEvidence: 0, quoteMissing: 0 };
  auditRows.forEach((row, i) => {
    const text = texts[i];
    if (!text) return;
    const a = parseAudit(text, row.subject);
    if (a.layer) stats.layerLines++;
    if (a.bugfind) { stats.bugfind++; return; }
    const sha = reviewedSha(a);
    if (!sha || !git.isAncestor(sha, row.sha)) { stats.noSha++; return; }
    if (!reachable(sha)) { stats.unreachable++; return; }
    let base = null;
    // Meta 写的 Top SHA 对不上被审的 sha ⇒ 这份 Meta 是继承来的，它的基线也不是这一轮的（宿主 audit 的 explicit 本来就是 null）
    const metaCurrent = !a.metaToken || git.resolve(a.metaToken) === sha;
    if (!metaCurrent) stats.staleMeta++;
    if (a.explicit && metaCurrent) {
      const b = git.resolve(a.explicit.base);
      const h = a.explicit.head ? git.resolve(a.explicit.head) : sha;
      if (b && h === sha && b !== sha && git.isAncestor(b, sha)) base = b;
    }
    if (!base) {
      const near = nearestAudit.get(sha);
      if (near && near !== sha) base = near;
      else if (near === sha) { stats.emptyScope++; return; }
    }
    if (!base) { stats.emptyScope++; return; }
    const scope = scopeOf(base, sha);
    if (!scope.files.length) { stats.emptyScope++; return; }
    if (scope.files.length > MAX_SCOPE_FILES || scope.lines > MAX_SCOPE_LINES) { stats.oversized++; return; }
    // reviewerReported：reviewer 报告节自己报过的文件（recall 只收这些）；reported 再并上判定段引用的文件（missed 的「报过」口径）
    const inScope = (tokens) => new Set(tokens.map((t) => resolveInScope(t, scope.files)).filter(Boolean));
    const reviewerReported = inScope(a.reviewerTokens);
    const reported = inScope(a.reportedTokens);
    stats.parsed++;
    audits.push({ commit: row.sha, time: row.time, subject: row.subject, sha, base, scope, reported, reviewerReported, ...a });
  });
  const auditsByCommit = new Map();
  for (const a of audits) for (const c of a.scope.commits) (auditsByCommit.get(c) ?? auditsByCommit.set(c, []).get(c)).push(a);

  // ── fix 追责：fix^ 上 blame 被删 / 被改的代码行 ──
  const fixes = [];
  for (const row of fixRows) {
    const parents = git.run(["show", "-s", "--format=%P", row.sha]).trim().split(/\s+/).filter(Boolean);
    if (parents.length !== 1) continue;
    const ranges = removedRanges(git.run(["show", "-U0", "--no-renames", "--format=", row.sha]));
    const files = Object.keys(ranges).filter(isExpectableFile);
    if (!files.length) continue;
    const removed = files.filter(isBlameableFile).reduce((n, f) => n + ranges[f].reduce((m, [, c]) => m + c, 0), 0);
    const blamed = {};
    for (const file of files) {
      const args = ["blame", "--porcelain", ...ranges[file].flatMap(([s, c]) => ["-L", `${s},+${c}`]), `${row.sha}^`, "--", file];
      const out = git.run(args, { allowFail: true });
      if (!out) continue;
      const intro = new Set();
      for (const m of out.matchAll(/^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/gm)) intro.add(m[1]);
      blamed[file] = [...intro];
    }
    fixes.push({ ...row, files, removed, blamed });
  }
  log(`fix commits blamed ${fixes.length}`);

  // ── clean ──
  const clean = [];
  for (const a of audits) {
    // 宿主 audit 没有这一轮的判定段（继承的不算）：只有 all-green 且它自己的 reviewer 报告 0 条才算；minor-only 一定有过
    // finding（carry-over 的那几条可能只来自角度 pass，报告节里的 primary 机器块照样可以是 0 条）
    if (a.hostAudit ? !a.hostAllGreen || a.reviewerCount !== 0 : a.reviewerCount !== 0 || a.counts.mustFix !== 0) continue;
    stats.zeroFinding++;
    if (!a.scope.files.some((f) => !DOC_EXT.test(f))) { stats.docsOnly++; continue; }
    const inScope = new Set(a.scope.commits);
    // 先做集合判断（便宜），命中了才问祖先关系：fix 在 sha 之前 ⇒ reviewer 审的就是修好的版本，不算污染
    const tainted = fixes.some((f) => Object.values(f.blamed).some((intro) => intro.some((c) => inScope.has(c))) && !git.isAncestor(f.sha, a.sha));
    if (tainted) { stats.tainted++; continue; }
    clean.push({ time: a.time, key: `${a.base}..${a.sha}`, commits: inScope, case: { id: `clean:${a.commit.slice(0, 8)}`, kind: "clean", sha: a.sha, baseSha: a.base, expected: [], label: a.subject.slice(0, 140), source: `audit:${a.commit.slice(0, 8)}` } });
  }

  // ── recall + missed（补漏）──
  const recall = [];
  const missed = new Map(); // `${base}..${sha}` → { time, audit|null, sha, base, expected: [], sources: [] }
  const addMissed = (key, init, entry, source) => {
    const m = missed.get(key) ?? missed.set(key, { ...init, expected: [], sources: [] }).get(key);
    if (!m.expected.some((e) => e.file === entry.file && e.title === entry.title)) m.expected.push(entry);
    if (!m.sources.includes(source)) m.sources.push(source);
    m.time = Math.max(m.time, init.time);
  };
  for (const a of audits) {
    if (!a.mustFix.length || a.uncommittedReview) continue;
    const expected = [];
    for (const f of a.mustFix) {
      const file = f.tokens.map((t) => resolveInScope(t, a.scope.files)).find((p) => p && isExpectableFile(p) && p !== "AUDIT.md");
      if (!file || !f.title) continue;
      if (!git.run(["rev-list", "-1", `${a.sha}..HEAD`, "--", file]).trim()) continue; // 之后没人动过 ⇒ 没修，不当 bug
      // 判定段里也会列上一轮已修的条目：只有这一轮 reviewer 自己报过这个文件，才算它这一轮的 finding；
      // 主 Claude 补的则反过来要求 reviewer 没报过（报过就不叫漏）
      if (f.supplement ? a.reviewerReported.has(file) : !a.reviewerReported.has(file)) continue;
      // reviewer 机器块里这个文件的引用原文在 sha 上找得到 ⇒ 审的就是这份代码；全部找不到 ⇒ 审的是别的状态，不收
      if (!f.supplement) {
        const quotes = a.reviewerEvidence.filter((e) => resolveInScope(e.token, a.scope.files) === file);
        if (quotes.length) {
          const body = git.run(["show", `${a.sha}:${file}`], { allowFail: true }) ?? "";
          const verdicts = quotes.map((q) => quoteInFile(q.quote, body));
          if (verdicts.every((v) => v === false)) { stats.quoteMissing++; continue; }
        }
      }
      if (f.supplement) {
        addMissed(`${a.base}..${a.sha}`, { id: a.commit, time: a.time, sha: a.sha, base: a.base, label: a.subject }, { title: f.title, file }, `supplement:${a.commit.slice(0, 8)}`);
        continue;
      }
      if (!expected.some((e) => e.file === file && e.title === f.title)) expected.push({ title: f.title, file });
    }
    if (!expected.length) continue;
    const verdicts = a.mustFix.filter((f) => !f.supplement).map((f) => f.refuter ?? "owner").join("/");
    recall.push({ time: a.time, case: { id: `recall:${a.commit.slice(0, 8)}`, kind: "recall", sha: a.sha, baseSha: a.base, expected, label: `${a.subject.slice(0, 120)} [${verdicts}]`, source: `audit:${a.commit.slice(0, 8)}` } });
  }

  // 同一组必修条目在相邻几轮 audit 里原样出现（判定段结转）⇒ 只留最早那份（bug 一定还在的那一轮）
  const recallBySig = new Map();
  for (const r of recall) {
    const sig = JSON.stringify([...r.case.expected].map((e) => `${e.file}\n${e.title}`).sort());
    if (!recallBySig.has(sig) || recallBySig.get(sig).time > r.time) recallBySig.set(sig, r);
  }
  recall.length = 0;
  recall.push(...recallBySig.values());

  // ── missed（fix 追责）──
  for (const f of fixes) {
    if (f.removed > FIX_MAX_REMOVED_LINES) continue;
    for (const file of f.files.filter(isBlameableFile)) {
      for (const c of f.blamed[file] ?? []) {
        if (c === f.sha || f.time - commitTime(c) > MISSED_MAX_AGE_DAYS * 86_400_000) continue;
        const covering = (auditsByCommit.get(c) ?? [])
          .filter((a) => a.reviewerCount !== null && a.scope.files.includes(file) && !git.isAncestor(f.sha, a.sha))
          .sort((x, y) => y.time - x.time);
        const a = covering[0];
        if (!a || f.files.some((x) => a.reported.has(x))) continue;
        const title = f.subject.replace(/^fix(\([^)]*\))?:\s*/i, "").split(/——|；/)[0].trim().slice(0, 160);
        addMissed(`${a.base}..${a.sha}`, { id: a.commit, time: f.time, sha: a.sha, base: a.base, label: a.subject }, { title, file }, `fix:${f.sha.slice(0, 8)}@audit:${a.commit.slice(0, 8)}`);
      }
    }
  }

  // ── missed（CAUGHT_BY_LAYER: review）：任何一版 AUDIT.md 里带这一行的 ──
  const layerCommits = git.run(["log", "--format=%H%x09%ct%x09%s", ...sinceArgs, "-G", "CAUGHT_BY_LAYER", "HEAD", "--", "AUDIT.md"]).split("\n").filter(Boolean);
  const layerTexts = git.readBlobs(layerCommits.map((l) => `${l.split("\t")[0]}:AUDIT.md`));
  const seenLayer = new Set();
  const layerIntros = new Set(); // 被 `CAUGHT_BY_LAYER: review` 证实的漏报的引入 commit：范围里含它的 audit 不算 clean
  layerCommits.forEach((l, i) => {
    const [commit, ct, ...rest] = l.split("\t");
    const text = layerTexts[i];
    if (!text || text.match(CAUGHT_BY_LAYER_RE)?.[1] !== "review") return;
    const parsed = parseAudit(text, rest.join("\t"));
    const at = reviewedSha(parsed) ?? git.resolve(`${commit}^`);
    const cite = rootCauseCite(text);
    if (!at || !cite) return;
    // 被审的 sha 不在 HEAD / origin/main 的历史里 ⇒ 开头那次完整性检查没覆盖到它：只查它多出来的那段
    if (!reachable(at)) git.assertComplete([at], [...new Set(tips)]);
    const files = git.run(["ls-tree", "-r", "--name-only", at]).split("\n").filter(Boolean);
    const file = resolveInScope(cite.file, files);
    if (!file || !isExpectableFile(file)) return;
    const blame = git.run(["blame", "--porcelain", "-L", `${cite.line},+1`, at, "--", file], { allowFail: true });
    const intro = blame?.match(/^([0-9a-f]{40}) /m)?.[1];
    if (!intro) return;
    layerIntros.add(intro);
    const title = (parsed.meta["Symptom"] ?? parsed.meta["症状"] ?? rest.join("\t").replace(/^audit @ \S+\s*(\([^)]*\))?:?\s*/, "")).split(/——|。/)[0].trim().slice(0, 160);
    const dedupe = `${file}\n${title}`;
    if (seenLayer.has(dedupe)) return;
    seenLayer.add(dedupe);
    const time = Number(ct) * 1000;
    const a = (auditsByCommit.get(intro) ?? []).filter((x) => x.scope.files.includes(file) && x.time <= time).sort((x, y) => y.time - x.time)[0];
    const source = `layer:${commit.slice(0, 8)}${a ? `@audit:${a.commit.slice(0, 8)}` : ""}`;
    if (a) {
      addMissed(`${a.base}..${a.sha}`, { id: a.commit, time, sha: a.sha, base: a.base, label: a.subject }, { title, file }, source);
    } else {
      const parent = git.resolve(`${intro}^`);
      if (!parent || !reachable(intro)) return;
      addMissed(`${parent}..${intro}`, { id: intro, time, sha: intro, base: parent, label: `introducing commit ${intro.slice(0, 8)} (no audit covered it)` }, { title, file }, source);
    }
  });

  const missedCases = [...missed.values()].map((m) => ({ time: m.time, case: { id: `missed:${m.id.slice(0, 8)}`, kind: "missed", sha: m.sha, baseSha: m.base, expected: m.expected, label: m.label.slice(0, 140), source: m.sources.join(" ") } }));

  // T320 · 证实过漏报的范围不是 clean（在 cap 之前剔）：同一 base..sha 已成 missed case（任一来源：fix 追责 / 主 Claude 补漏 /
  // CAUGHT_BY_LAYER），或范围里含 CAUGHT_BY_LAYER 根因的引入 commit——否则 reviewer 找到那个真 bug 反倒记一条误报。
  // 与 fix 追责的 tainted 同一个取向：宁可少一个 clean。
  const cleanKept = clean.filter((c) => {
    if (missed.has(c.key) || [...layerIntros].some((intro) => c.commits.has(intro))) { stats.missedEvidence++; return false; }
    return true;
  });
  // clean 按范围去重（同一 sha 上的 #3 / #4 只留最新那个）
  const cleanByKey = new Map();
  for (const c of cleanKept) if (!cleanByKey.has(c.key) || cleanByKey.get(c.key).time < c.time) cleanByKey.set(c.key, c);
  const newest = (list) => list.sort((x, y) => y.time - x.time).slice(0, CASE_CAP).map((x) => x.case);
  const recallCases = newest(recall);
  const cleanCases = newest([...cleanByKey.values()]);
  const missedOut = newest(missedCases);
  const counts = {
    recall: recallCases.length, clean: cleanCases.length, missed: missedOut.length,
    candidates: { recall: recall.length, clean: cleanByKey.size, missed: missedCases.length },
    audits: stats,
  };
  return { generatedAt: new Date().toISOString(), head, since, counts, cases: [...recallCases, ...cleanCases, ...missedOut] };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function argValue(argv, name) {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const argv = process.argv.slice(2);
  const valueFlags = new Set(["--out", "--since"]);
  const repoArg = argv.find((a, i) => !a.startsWith("--") && !valueFlags.has(argv[i - 1]));
  if (!repoArg) {
    process.stderr.write("usage: node skills/review/evals/build.mjs <repoPath> [--out <cases.json>] [--since YYYY-MM-DD] [--verbose]\n");
    process.exit(2);
  }
  const since = argValue(argv, "--since");
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    process.stderr.write(`build.mjs: --since wants YYYY-MM-DD (got "${since}")\n`);
    process.exit(2);
  }
  const out = resolve(argValue(argv, "--out") ?? join(HERE, "cases.json"));
  let result;
  try {
    result = buildCases(resolve(repoArg), { since, verbose: argv.includes("--verbose") });
  } catch (err) {
    process.stderr.write(`build.mjs: ${String(err?.message ?? err)}\n`);
    process.exit(1);
  }
  mkdirSync(dirname(out), { recursive: true });
  // 一个 case 一行：入库文件小、重切之后的 diff 按 case 读得懂
  const { cases, ...head } = result;
  writeFileSync(out, `${JSON.stringify(head, null, 1).replace(/\n}$/, ",\n \"cases\": [\n")}${cases.map((c) => `  ${JSON.stringify(c)}`).join(",\n")}\n ]\n}\n`);
  console.log(JSON.stringify({ ok: true, out, head: result.head, counts: result.counts }));
}
