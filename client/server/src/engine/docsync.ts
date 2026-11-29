/**
 * 项目 git 引导 + doc-sync 看门狗 — 移植自 skills/project-mode/index.ts。
 * 逻辑：turn 前存 HEAD 快照，turn 后对比变更文件；代码变了但没动任务记录或
 * 项目文档时，提醒检查有无实际契约变化，不再要求每轮补写状态台账。
 * 记录审计（引擎席与对话席同一套，见 `recordTurnBaseline` / `auditRecordTurn`）：本轮改过的记录超过参考体积
 * （`RECORD_BUDGET_KB`）的 `RECORD_CLEANUP_FACTOR` 倍时，下一轮要求当轮清理；本轮从记录里删掉了看起来还没结的条目时，
 * 下一轮逐条点名，要它在记录里核对、补回。两种点名都是内部事务，不进回复。
 */
import { basename, dirname, join } from "node:path";
import type { TenantCtx } from "./exec.js";
import { GitCommandError, gitExec, isGitTimeout } from "../git-exec.js";
import { isUnitFsAbsent, platformTopFs, unitFsFor } from "../units/fs.js";
import { CONTRACT_DOCS, RECORD_BUDGET_KB, RECORD_CLEANUP_FACTOR } from "../work-records.js";
import { createLogger } from "../log.js";

const log = createLogger("docsync");

/**
 * docsync 每条 git 的墙钟上限。对话席每轮开始前要等记录审计拍底，git 卡住（index.lock 争用、慢盘）不许把一轮挂住：
 * 到点杀掉子进程，这一轮的记录审计跳过（一条 WARN）。`STUDIO_DOCSYNC_GIT_TIMEOUT_MS` 只给冒烟造确定性超时
 * （同 `git-exec.ts` 的 `STUDIO_GIT_TIMEOUT_MS` 先例），生产不设。
 */
const DOCSYNC_GIT_TIMEOUT_MS = 5_000;
function gitTimeoutMs(): number {
  const v = Number(process.env["STUDIO_DOCSYNC_GIT_TIMEOUT_MS"]);
  return Number.isFinite(v) && v > 0 ? v : DOCSYNC_GIT_TIMEOUT_MS;
}

export class DocsyncGitTimeout extends Error {
  constructor(
    readonly gitArgs: readonly string[],
    readonly timeoutMs: number,
  ) {
    super(`git ${gitArgs[0] ?? ""} timed out after ${timeoutMs} ms`);
    this.name = "DocsyncGitTimeout";
  }
}

/**
 * 跑一条 git，返回 stdout（git 报错 / 起不来 ⇒ 已写出的部分或空串）；超时 ⇒ 杀掉子进程并抛 `DocsyncGitTimeout`。
 * `core.quotePath=false`：非 ASCII 路径原样输出（仍带引号的只剩含引号 / 反斜杠 / 控制字符的路径，见 `unquoteGitPath`）。
 * `--no-optional-locks`：审计只读，`git status` 不顺手刷新 index，不跟席位自己的 git 抢 index.lock。
 * stdout 按字节收齐再解码：中文正文跨 chunk 边界时逐块 toString 会把那个字切坏。
 */
function runGit(ctx: TenantCtx, cwd: string, args: string[]): Promise<string> {
  // W2：走执行缝（git 动的是租户工作树）；W7：ctx 必传；3-6：只经唯一的 git 执行口（cwd 在那里换成工作机上的路径，超时在那里杀进程）。
  const timeoutMs = gitTimeoutMs();
  return gitExec(ctx, cwd, ["--no-optional-locks", "-c", "core.quotePath=false", ...args], { timeoutMs }).catch((err: unknown) => {
    if (isGitTimeout(err)) throw new DocsyncGitTimeout(args, timeoutMs);
    // git 报错 ⇒ 已写出的部分；起不来 / 连不上 ⇒ 空串（这里的读数只用来提醒，不是正确性的一环）
    return err instanceof GitCommandError ? err.stdout : "";
  });
}

/** git 的 C 风格引号路径（`"a\"b/\346\226\207.md"`）还原成原样；没带引号的原样返回。 */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  // 按码点走：emoji 这类 BMP 之外的字是一对代理项，按 UTF-16 单元拆开各自编码会变成两个 U+FFFD（quotePath=false 时它们原样出现在引号里）
  const body = [...raw.slice(1, -1)];
  const bytes: number[] = [];
  const ESC: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf-8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1, i + 4).join(""))![0];
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += oct.length;
    } else {
      const esc = ESC[next];
      bytes.push(...(esc !== undefined ? [esc] : Buffer.from(next, "utf-8")));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf-8");
}

export async function getCurrentHeadSha(ctx: TenantCtx, projectPath: string): Promise<string | null> {
  const out = (await runGit(ctx, projectPath, ["rev-parse", "HEAD"])).trim();
  return /^[0-9a-f]{40}$/.test(out) ? out : null;
}

/** 本轮触碰的文件 = 工作树脏文件 ∪ beforeSha..HEAD 的提交内容。`-z`：路径不加引号、改名条目不拼 ` -> `。 */
export async function getTurnChangedFiles(ctx: TenantCtx, projectPath: string, beforeSha: string | null): Promise<string[]> {
  const files = new Set<string>();
  const status = (await runGit(ctx, projectPath, ["status", "--porcelain", "-z"])).split("\0");
  for (let i = 0; i < status.length; i++) {
    const entry = status[i]!;
    if (entry.length < 4) continue;
    files.add(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++; // `XY 新路径\0旧路径\0`：旧路径那一段跳过
  }
  if (beforeSha) {
    const diff = await runGit(ctx, projectPath, ["diff", "--name-only", "-z", beforeSha, "HEAD"]);
    for (const name of diff.split("\0")) if (name) files.add(name);
  }
  return [...files];
}

const SYNC_DOC_RE = /(^|\/)(PLAN|AUDIT|STATUS|DESIGN|ARCHITECTURE|VERIFY|DISCUSS)\.md$/i;
const IGNORE_PREFIX_RE = /^(node_modules|dist|build|\.next|\.wrangler|\.turbo|\.git|coverage|out)\//;
/** GenkiAI 根仓变体：runtime 数据与子项目不算"主项目代码动了"。 */
const MAIN_SYNC_DOC_RE = /(^|\/)(PLAN|AUDIT|STATUS|DESIGN|ARCHITECTURE|VERIFY)\.md$/i;
const MAIN_IGNORE_PREFIX_RE =
  /^(node_modules|dist|build|\.next|\.wrangler|\.turbo|\.git|coverage|out|data|logs|attachments|backups|projects|client\/(node_modules|server\/data|web\/dist|mobile\/\.expo))\//;

export function classifyTurnChanges(files: string[], isMain: boolean): { codeFiles: string[]; syncDocsFiles: string[] } {
  const ignoreRe = isMain ? MAIN_IGNORE_PREFIX_RE : IGNORE_PREFIX_RE;
  const docRe = isMain ? MAIN_SYNC_DOC_RE : SYNC_DOC_RE;
  const codeFiles: string[] = [];
  const syncDocsFiles: string[] = [];
  for (const f of files) {
    if (ignoreRe.test(f)) continue;
    if (docRe.test(f)) syncDocsFiles.push(f);
    else if (!f.toLowerCase().endsWith(".md")) codeFiles.push(f);
  }
  return { codeFiles, syncDocsFiles };
}

export function buildDocSyncReminder(codeFiles: string[]): string {
  const sample = codeFiles.slice(0, 10).map((f) => `- ${f}`).join("\n");
  const more = codeFiles.length > 10 ? `\n...and ${codeFiles.length - 10} more` : "";
  return [
    `The previous turn changed ${codeFiles.length} code file${codeFiles.length === 1 ? "" : "s"} without changing a task record or project document.`,
    `Check whether a live requirement, interface, architecture contract, or project state now needs a correction. If so, rewrite the affected claim in place and delete every other statement of the old behaviour (docs, code comments, memory notes); code changes alone do not require a documentation edit. For queued work, keep changed evidence in the existing PLAN.md/AUDIT.md record, without duplicating it in STATUS.md, STEP.md, VERIFY.md, or archives. Continue with the user's request.`,
    ``,
    `Code files changed in the previous turn:`,
    sample + more,
    ``,
    `The user's new request for this turn follows:`,
  ].join("\n");
}

export interface OverBudgetRecord {
  path: string;
  kb: number;
  budgetKb: number;
}

/** 记录文档的清理提醒（`RECORD_BUDGET_KB` 按文件名；只提醒、不拦）：只报超过参考体积 `RECORD_CLEANUP_FACTOR` 倍的；读不到 / 不存在的一律跳过（体积提醒不值得打断一轮）。 */
export async function overBudgetRecords(projectPath: string, relPaths: readonly string[]): Promise<OverBudgetRecord[]> {
  const over: OverBudgetRecord[] = [];
  for (const rel of relPaths) {
    const budgetKb = RECORD_BUDGET_KB[basename(rel)];
    if (budgetKb === undefined) continue;
    const abs = join(projectPath, rel);
    try {
      const st = await unitFsFor(abs).stat(abs);
      const kb = Math.ceil(st.size / 1024);
      if (st.isFile() && kb > budgetKb * RECORD_CLEANUP_FACTOR) over.push({ path: rel, kb, budgetKb });
    } catch {
      // 不在 / 读故障：不报
    }
  }
  return over;
}

export function buildRecordBudgetNote(over: readonly OverBudgetRecord[]): string {
  if (over.length === 0) return "";
  const row = (r: OverBudgetRecord): string => `- ${r.path}: ${r.kb} KB (reference ${r.budgetKb} KB)`;
  const ledgers = over.filter((r) => !CONTRACT_DOCS.has(basename(r.path)));
  const contracts = over.filter((r) => CONTRACT_DOCS.has(basename(r.path)));
  const parts = [
    `Project records the previous turn changed that have grown past twice their size reference:`,
    over.map(row).join("\n"),
    `Clean them up in this turn, as part of your work.`,
  ];
  if (ledgers.length > 0) {
    parts.push(
      `In ${ledgers.map((r) => r.path).join(", ")}, delete finished or superseded entries, oldest first, until each file is back near its reference. Still-open items (unfixed bugs, pending decisions, unrun checks) are never cut: carry them to where they belong first.`,
    );
  }
  if (contracts.length > 0) {
    parts.push(
      `${contracts.map((r) => r.path).join(", ")} ${contracts.length === 1 ? "is a contract document" : "are contract documents"}: remove only superseded or duplicated text, oldest first, and never delete live contract text. If it cannot shrink without cutting live contract text, leave it as it is.`,
    );
  }
  parts.push(`This cleanup is internal housekeeping. Do not mention it, record sizes or references in your reply.`);
  return parts.join("\n");
}

/**
 * 记录删除审计：体积提醒只会催删，删多了没人知道 —— 一次性清理曾把约 20 条仍有效的未结项
 * （未修的 bug、待拍板的决定、没跑的检查）连同历史一起删掉。这里在一轮前后各拍一张「记录里被删掉的未结项行」，
 * 差集下一轮点名给席位，让它在记录里逐条核对、补回（内部事务，不进回复）。只提醒、不拦：判断是不是真的结了归席位。
 * 「未结项」按标记认（未勾的验收框 / 待定 / 未修 / 暂不处理 / 待…拍板 / 必修 / 存疑 / carry-over …），并按结构往下罩：标记落在标题上，
 * 罩住到下一个同级或更高级标题为止的整段；落在单独成行的粗体栏目标签上（AUDIT 的 `**认可 / 必修**`、`**存疑 / 待商榷**`），
 * 罩到下一个标签或标题为止；落在列表项上，罩住它缩进的子条目和续行；落在以冒号收尾的段落上，罩住紧跟的列表。
 * 合同文档（`CONTRACT_DOCS`）的标题和标签只认它自己那一行：合同的章节名常带「X 拍板」这类已定的出处，整段罩住会把原地改写合同也当删未结项。
 * 「拍板」只认悬而未决的说法（待 / 等 / 需 / 未 / 没 … 拍板），已定的「Meng 拍板直改」不算。
 * 原样挪到另一份记录里的行不算删。
 */
const OPEN_ITEM_RE =
  /^\s*(?:[-*+]|\d+\.)\s+\[ \]|待定|待办|待(?:裁决|人裁|确认|决定|排期)|(?:待|等|需|未|没)[^。；;，,\n]{0,16}?拍板|必修|待商榷|存疑|接受不修|未修|未入队|未上线|未部署|未验收|未跑|未闭合|未开工|未完成|未处理|(?:没|未)查清|没回头|没人认领|仍未|暂不(?:处理|修|做)|留待|已知\s*(?:bug|问题|限制)|红格|carry-over|\bknown (?:bugs?|limitations?|issues?)\b|\bTODO\b|\bFIXME\b|\bunfixed\b|\bnot yet\b|\bnot started\b|\bdeferred\b|\bopen items?\b|\bpending decisions?\b/i;
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s|$)/;
const LIST_ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+/;
const FENCE_RE = /^\s*(?:```|~~~)/;
/** 整行只是一段粗体（可带结尾冒号）= 栏目标签，当一级比当前标题低的小标题用。 */
const BOLD_LABEL_RE = /^\s*(?:\*\*[^*]+\*\*|__[^_]+__)\s*[:：]?\s*$/;
/** 段尾冒号判引导句时先剥掉收尾的粗体标记：`**已知 bug，未修：**`。 */
const LEAD_END_RE = /[:：]\s*(?:\*\*|__)?\s*$/;
/** 记录文件的唯一判据（两席、删除审计、体积提醒同一份）：文件名是 `RECORD_BUDGET_KB` 的键，任意深度（`client/ARCHITECTURE.md`
 *  按 ARCHITECTURE.md 的预算），git 看得见的（已跟踪；外加项目根上还没 add 的同名文件，见 `recordFiles`）。 */
const RECORD_NAMES = Object.keys(RECORD_BUDGET_KB);
const RECORD_PATHSPECS = RECORD_NAMES.flatMap((name) => [name, `*/${name}`]);
const NOTE_SAMPLE = 8;

export interface RemovedOpenItem {
  path: string;
  line: string;
}

export interface RecordTurnBaseline {
  head: string | null;
  /** 拍底时已经处于「删掉」状态的未结项（工作树里没提交的删除）—— 不算本轮的。 */
  removed: Set<string>;
  /** 拍底时各记录文件的 `size:mtime:ino`，轮后比对哪些记录本轮写过（体积提醒只点名这些）。缺省 = 拍底被跳过（git 超时）⇒ 这一轮不审计。 */
  stamps?: Map<string, string>;
}

export interface RecordTurnAudit {
  removed: RemovedOpenItem[];
  over: OverBudgetRecord[];
}

function normalizeRecordLine(line: string): string {
  return line
    .replace(/^ {0,3}#{1,6}\s+/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 值得点名的删除：有字（分隔线、空框、围栏这类不算）；普通行至少 6 个字符，标题不设下限（`## 待定` 删掉，下面的条目就不再算待定）。 */
function worthNaming(line: string): boolean {
  const n = normalizeRecordLine(line);
  if (!/[\p{L}\p{N}]/u.test(n)) return false;
  return HEADING_RE.test(line) || n.length >= 6;
}

const itemKey = (r: RemovedOpenItem): string => `${r.path}\u0000${normalizeRecordLine(r.line)}`;

function indentWidth(line: string): number {
  let w = 0;
  for (const c of line) {
    if (c === " ") w += 1;
    else if (c === "\t") w += 4 - (w % 4);
    else break;
  }
  return w;
}

/**
 * 旧文件逐行判「在不在未结块里」：行自己带标记，或被带标记的标题 / 栏目标签 / 父列表项 / 以冒号收尾的段落罩住。
 * 标题罩到下一个同级或更高级标题；栏目标签罩到下一个标签或标题；列表项罩它缩进更深的子项与续行；
 * 段落里任一行带标记整段都算，段尾是冒号时罩住紧跟的列表。`contract`：标题和标签不往下罩。
 */
export function openRecordLines(lines: readonly string[], opts: { contract?: boolean } = {}): boolean[] {
  const open = lines.map(() => false);
  const headings: { level: number; open: boolean }[] = [];
  let label: { open: boolean } | null = null;
  let items: { indent: number; open: boolean; own: number[] }[] = [];
  let para: number[] = [];
  let paraHit = false;
  let lead = false;
  let prevBlank = true;
  let fence = false;
  const headingOpen = (): boolean => label?.open ?? headings.at(-1)?.open ?? false;
  const flushPara = (): void => {
    if (para.length === 0) return;
    if (paraHit) for (const i of para) open[i] = true;
    lead = paraHit && LEAD_END_RE.test(lines[para.at(-1)!]!);
    para = [];
    paraHit = false;
  };
  lines.forEach((line, i) => {
    const hit = OPEN_ITEM_RE.test(line);
    if (fence || FENCE_RE.test(line)) {
      // 代码围栏：整块当它所在位置的正文，不认标题 / 列表
      if (FENCE_RE.test(line)) fence = !fence;
      open[i] = hit || headingOpen() || lead || (items.at(-1)?.open ?? false);
      prevBlank = false;
      return;
    }
    if (line.trim() === "") {
      flushPara();
      prevBlank = true;
      return;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushPara();
      lead = false;
      items = [];
      label = null;
      const level = heading[1]!.length;
      while (headings.length > 0 && headings.at(-1)!.level >= level) headings.pop();
      const covered = hit || headingOpen();
      headings.push({ level, open: opts.contract ? false : covered });
      open[i] = covered;
      prevBlank = false;
      return;
    }
    const item = LIST_ITEM_RE.exec(line);
    if (item) {
      flushPara();
      const indent = indentWidth(item[1]!);
      while (items.length > 0 && items.at(-1)!.indent >= indent) items.pop();
      const covered = hit || headingOpen() || lead || (items.at(-1)?.open ?? false);
      items.push({ indent, open: covered, own: [i] });
      open[i] = covered;
      prevBlank = false;
      return;
    }
    const indent = indentWidth(line);
    if (indent === 0 && para.length === 0 && BOLD_LABEL_RE.test(line)) {
      // 栏目标签（紧贴列表也算，不当惰性续行）：换掉上一个标签（不嵌套），罩不罩只看它自己和所在标题
      lead = false;
      items = [];
      label = null;
      const covered = hit || headingOpen();
      label = { open: opts.contract ? false : covered };
      open[i] = covered;
      prevBlank = false;
      return;
    }
    if (items.length > 0 && (indent > 0 || !prevBlank)) {
      // 列表项的续行（缩进的，或紧贴上一行的惰性续行）：归最内层缩进比它浅的那一项
      if (indent > 0) while (items.length > 1 && items.at(-1)!.indent >= indent) items.pop();
      const owner = items.at(-1)!;
      owner.own.push(i);
      if (hit && !owner.open) {
        owner.open = true;
        for (const j of owner.own) open[j] = true;
      }
      open[i] = owner.open;
      prevBlank = false;
      return;
    }
    // 顶层段落：隔着空行起的新段落结束前面的列表与冒号引导
    if (prevBlank) {
      flushPara();
      lead = false;
      items = [];
    }

    para.push(i);
    paraHit ||= hit;
    open[i] = hit || headingOpen();
    prevBlank = false;
  });
  flushPara();
  return open;
}

/**
 * `baseSha` → 工作树之间，记录文档里删掉的未结项行（已提交与未提交的删除都算）。
 * 整份上下文（`--unified` 取满）：旧文件逐行都在（' ' 与 '-'），才能按标题 / 父条目判断一行在不在未结块里。
 * 前缀显式给（压过用户的 `diff.noprefix` / `diff.mnemonicPrefix`），`--no-renames` 让改名成「删 + 增」、原样挪走的行照样对得上。
 */
async function removedOpenItems(ctx: TenantCtx, projectPath: string, baseSha: string): Promise<RemovedOpenItem[]> {
  const diff = await runGit(ctx, projectPath, [
    "diff",
    "--unified=2147483647",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    baseSha,
    "--",
    ...RECORD_PATHSPECS,
  ]);
  const files: { path: string; old: string[]; removed: number[] }[] = [];
  const added = new Set<string>();
  let cur: { path: string; old: string[]; removed: number[] } | null = null;
  let oldPath = "";
  let inHunk = false;
  let oldNo = 0;
  const headerPath = (raw: string, prefix: string): string => {
    const p = unquoteGitPath(raw.replace(/\t$/, "")); // 带空格的路径 git 在行尾补一个 TAB
    return p.startsWith(prefix) ? p.slice(prefix.length) : p;
  };
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      cur = null;
      oldPath = "";
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (raw.startsWith("--- ")) oldPath = raw === "--- /dev/null" ? "" : headerPath(raw.slice(4), "a/");
      else if (raw.startsWith("+++ ")) {
        cur = { path: raw === "+++ /dev/null" ? oldPath : headerPath(raw.slice(4), "b/"), old: [], removed: [] };
        files.push(cur);
      } else if (raw.startsWith("@@") && cur) {
        inHunk = true;
        oldNo = Number(/^@@ -(\d+)/.exec(raw)?.[1] ?? "1");
      }
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("@@")) {
      oldNo = Number(/^@@ -(\d+)/.exec(raw)?.[1] ?? "1");
      continue;
    }
    if (raw.startsWith("+")) added.add(normalizeRecordLine(raw.slice(1)));
    else if (raw.startsWith("\\")) continue; // \ No newline at end of file
    else {
      // ' ' 上下文 / '-' 删除；空串 = diff.suppressBlankEmpty 下的空白上下文行
      cur.old[Math.max(0, oldNo - 1)] = raw.slice(1);
      if (raw.startsWith("-")) cur.removed.push(Math.max(0, oldNo - 1));
      oldNo += 1;
    }
  }
  const removed: RemovedOpenItem[] = [];
  for (const f of files) {
    if (f.removed.length === 0) continue;
    const old = Array.from(f.old, (l) => l ?? "");
    const open = openRecordLines(old, { contract: CONTRACT_DOCS.has(basename(f.path)) });
    for (const idx of f.removed) {
      const line = old[idx]!;
      if (open[idx] && worthNaming(line) && !added.has(normalizeRecordLine(line))) removed.push({ path: f.path, line: line.trim() });
    }
  }
  return removed;
}

/** 记录文件清单：已跟踪的（任意深度）+ 项目根上的同名文件（新项目第一轮写出、还没 add 的 STATUS.md 也算；不在的 stat 时自然落掉）。 */
async function recordFiles(ctx: TenantCtx, projectPath: string): Promise<string[]> {
  const tracked = (await runGit(ctx, projectPath, ["ls-files", "-z", "--cached", "--", ...RECORD_PATHSPECS])).split("\0").filter(Boolean);
  return [...new Set([...tracked, ...RECORD_NAMES])];
}

async function recordStamps(projectPath: string, rels: readonly string[]): Promise<Map<string, string>> {
  const stamps = new Map<string, string>();
  for (const rel of rels) {
    const abs = join(projectPath, rel);
    try {
      const st = await unitFsFor(abs).stat(abs);
      if (st.isFile()) stamps.set(rel, `${st.size}:${st.mtimeMs}:${st.ino}`);
    } catch {
      // 不在 / 读故障：当没有
    }
  }
  return stamps;
}

function skipAudit(ctx: TenantCtx, stage: "baseline" | "audit", err: unknown): void {
  if (!(err instanceof DocsyncGitTimeout)) throw err;
  log.warn("record audit skipped for this turn: git timed out", { projectId: ctx.projectId ?? null, stage, gitArgs: err.gitArgs.join(" "), timeoutMs: err.timeoutMs });
}

/** 一轮开始前拍底（HEAD + 此刻已被删的未结项 + 各记录文件的戳）。git 超时 ⇒ 返回「已跳过」的底，这一轮不审计。 */
export async function recordTurnBaseline(ctx: TenantCtx, projectPath: string): Promise<RecordTurnBaseline> {
  try {
    const head = await getCurrentHeadSha(ctx, projectPath);
    const removed = head ? await removedOpenItems(ctx, projectPath, head) : [];
    const stamps = await recordStamps(projectPath, await recordFiles(ctx, projectPath));
    return { head, removed: new Set(removed.map(itemKey)), stamps };
  } catch (err) {
    skipAudit(ctx, "baseline", err);
    return { head: null, removed: new Set() };
  }
}

/**
 * 一轮之后比对（两席同一个判据）：
 * - 删除审计：拍底之后新删的未结项（本轮里已提交的删除也算，比的是起点 HEAD → 工作树）；
 * - 体积提醒：只看本轮写过的记录（戳变了或新出现），没碰记录的轮（含 cron 轮）不点名。
 */
export async function auditRecordTurn(ctx: TenantCtx, projectPath: string, base: RecordTurnBaseline): Promise<RecordTurnAudit> {
  const before = base.stamps;
  if (!before) return { removed: [], over: [] };
  try {
    const removed = base.head ? (await removedOpenItems(ctx, projectPath, base.head)).filter((r) => !base.removed.has(itemKey(r))) : [];
    const after = await recordStamps(projectPath, await recordFiles(ctx, projectPath));
    const changed = [...after].filter(([rel, stamp]) => before.get(rel) !== stamp).map(([rel]) => rel);
    return { removed, over: await overBudgetRecords(projectPath, changed) };
  } catch (err) {
    skipAudit(ctx, "audit", err);
    return { removed: [], over: [] };
  }
}

export function buildRemovedOpenItemsNote(removed: readonly RemovedOpenItem[], baseSha: string | null = null): string {
  if (removed.length === 0) return "";
  const rows = removed.slice(0, NOTE_SAMPLE).map((r) => `- ${r.path}: ${r.line.length > 160 ? `${r.line.slice(0, 160)}…` : r.line}`).join("\n");
  const more = removed.length > NOTE_SAMPLE ? `\n...and ${removed.length - NOTE_SAMPLE} more (\`git diff ${baseSha ? `${baseSha.slice(0, 12)} ` : ""}-- ${[...new Set(removed.map((r) => r.path))].join(" ")}\` shows them all)` : "";
  return [
    `Record lines deleted while the previous turn ran that still looked open (an unticked box or a pending / unfixed / deferred / carry-over marker on the line itself, or on the heading, parent item or lead-in it sat under) and were not moved verbatim into another record:`,
    rows + more,
    `Deleting finished or superseded text is right; deleting a still-open item loses it. For each line, confirm it is done, was rewritten in place, or now lives where it belongs (STATUS.md pending items, a code comment at the site, DESIGN.md / ARCHITECTURE.md, or the queue). Restore anything that is none of these. This check is internal housekeeping: do it in the records and do not report it in your reply.`,
  ].join("\n");
}

/** 下一轮开头的记录提醒（两席共用）：删掉的未结项在前，过了清理线的在后；都没有 = 空串。 */
export function buildRecordTurnNote(audit: RecordTurnAudit, baseSha: string | null): string {
  return [buildRemovedOpenItemsNote(audit.removed, baseSha), buildRecordBudgetNote(audit.over)].filter(Boolean).join("\n\n");
}

const KEYS_MD_TEMPLATE =`# KEYS.md - Sensitive Project Data (git-ignored)

> API keys, tokens, webhooks, signing secrets, and similar values belong here. Never commit them to tracked files.

(none)
`;

/** 项目引导：目录 + git init + .gitignore(KEYS.md) + KEYS.md。幂等。 */
export async function ensureProjectBootstrap(ctx: TenantCtx, projectPath: string): Promise<void> {
  // 2026-09-24 uid 隔离：项目根目录项归 `projects/` 顶层（平台建；开着时已存在且归单元），树内的 .git / .gitignore / KEYS.md
  // 经项目单元的助手（`unitFsFor`）读写。5-2：目录项本身也经缝（`top/projects`，接入端以自己的身份建）—— 从前 node:fs 直建，拆分形态下每个
  // 非主项目引擎轮都在控制面的盘上建一个 `<dataDir>/work-machine/projects/<id>`
  await platformTopFs(dirname(projectPath)).mkdir(projectPath, { recursive: true });
  const fs = unitFsFor(projectPath);
  if (!(await fs.exists(join(projectPath, ".git")))) {
    // git init 卡住不挡这一轮：下一轮看到还没有 .git 会再 init
    await runGit(ctx, projectPath, ["init"]).catch((err: unknown) => {
      if (!(err instanceof DocsyncGitTimeout)) throw err;
      log.warn("git init timed out during project bootstrap", { projectId: ctx.projectId ?? null, timeoutMs: err.timeoutMs });
    });
  }
  const gitignorePath = join(projectPath, ".gitignore");
  let gitignore = "";
  try {
    gitignore = await fs.readFile(gitignorePath, "utf-8");
  } catch (err) {
    if (!isUnitFsAbsent(err)) throw err; // 决议 33：故障不当"没有"（不然会往读不到的 .gitignore 里再追加一行）
  }
  if (!/^KEYS\.md$/m.test(gitignore)) {
    const prefix = gitignore.length > 0 && !gitignore.endsWith("\n") ? "\n" : "";
    await fs.appendFile(gitignorePath, `${prefix}# Sensitive project-local data\nKEYS.md\n`);
  }
  const keysPath = join(projectPath, "KEYS.md");
  if (!(await fs.exists(keysPath))) {
    await fs.writeFile(keysPath, KEYS_MD_TEMPLATE);
  }
}
