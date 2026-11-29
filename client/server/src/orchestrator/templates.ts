/**
 * Auto-Run 各阶段的提示词模板。
 * 协议：CLI 回复末尾必须输出 `AUTORUN_DONE` 或 `AUTORUN_BLOCKED: <一句话原因>`，
 * 编排器据此推进状态机；漏标记按 done-with-warning 处理（记入 runLog）。
 * review 阶段额外要求 `REVIEW_REQUIRED: <n>`（**轮末仍未解决**的必修问题数——2026-08-14 起
 * 两个闸的报数都按轮末未解决计：当轮修完且带验证的不再买下一个确认 pass）——
 * 收敛循环由编排器驱动（单 pass prompt + 编排器按 n>0 排复审），不在 prompt 里自转。
 *
 * 2026-09-13 精简管线：`rubric` 相位退役——可证伪的验收要求并进 fix / implement 相位
 * （先复现、加回归测试、fail-before/pass-after、PLAN 块的 `Verify:` 行）。
 * 2026-10-25：独立 grader 相位退役，验收核对是 review 的第 4 条 lens（reviewer 拿到条目立项原文）。
 */
import { phasesForType } from "@genkiai-studio/shared/run-phases";
import type { QueueItem, RunPhase } from "@genkiai-studio/shared/types";
import { languageName } from "../chat/lang.js";
import { WORK_RECORD_RULES } from "../work-records.js";
import { BROWSER_PROVIDER_PROTOCOL } from "./browser-provider.js";
import type { HostReviewDepth, HostReviewOutcome } from "./gate-host.js";

export { phasesForType };

/**
 * T320 (F) · 根因轮必须答「哪一层本该在上线前拦下它」—— 账本按层汇总，评测集把 `review` 的收进 missed 集。
 * 回复里独占一行 `CAUGHT_BY_LAYER: <layer>`，AUDIT.md 根因节一条 `- CAUGHT_BY_LAYER: <layer>`；解析口径 = `CAUGHT_BY_LAYER_RE`（契约 §7）。
 */
export const CAUGHT_BY_LAYERS = ["review", "acceptance", "verify", "security", "none"] as const;
export type CaughtByLayer = (typeof CAUGHT_BY_LAYERS)[number];
/** `grade` 是 2026-10-25 之前的层名（独立 grader 相位）：历史 AUDIT 里还有，解析时归到 `acceptance`。 */
export const CAUGHT_BY_LAYER_RE = /^\s*-?\s*CAUGHT_BY_LAYER:\s*(review|acceptance|grade|verify|security|none)\b/m;

/** 回复 / AUDIT 文本里的 `CAUGHT_BY_LAYER:` 行 → 层名；没有 ⇒ null。 */
export function parseCaughtByLayer(text: string): CaughtByLayer | null {
  const m = CAUGHT_BY_LAYER_RE.exec(text);
  if (!m) return null;
  return m[1] === "grade" ? "acceptance" : (m[1] as CaughtByLayer);
}

const CAUGHT_BY_LAYER_RULE = `**Name the layer that should have caught it before it shipped.** Put this line on its own line in your reply, right before the protocol marker, and the same value as a bullet \`- CAUGHT_BY_LAYER: <layer>\` in AUDIT.md's root-cause section:
CAUGHT_BY_LAYER: <review|acceptance|verify|security|none>
- review — the change that introduced the defect went through (or should have gone through) the review gate, and a reviewer reading that diff could have flagged it;
- acceptance — the defect contradicts the item's own filed acceptance text (title + details), so the review gate's acceptance lens, checking that text against the evidence, would have failed it;
- verify — an existing or obviously needed host-runnable script on the \`Verify:\` line would have gone red;
- security — it is a security-scan class (a leaked credential, injection, path traversal, a permission or protocol-validation hole, an exfiltration channel);
- none — no pre-ship layer could reasonably have caught it (environment or external dependency, production-only data, code that never passed through the gates).
Pick exactly one: the earliest layer whose job it was.`;

/** 协议头（每个 Auto-Run 轮都带）：收尾 / 受阻 / 问人 / 不阻塞的待拍板四条规则。
 *  Auto-Run 的回复只进只读的 task Logs（和队列项 runLog），人在那里回不了话（Ethan 2026-10-07）：
 *  问人只能走 ask_user 卡片，回复正文里的问句永远等不到答复。 */
export const ASK_IN_CARD_RULE = `Your reply text goes only to the read-only task Logs, and nobody can answer it there. Every question or decision request to a human goes through \`mcp__genkiai-ask-user__ask_user\` in this turn (one call with a \`questions\` array when there are several). Never end a reply with a question, an offer ("Should I …?", "要我…吗？") or "waiting for your decision".`;

const PROTOCOL_HEAD = `
-- Studio Auto-Run Protocol (important) --
You are running GenkiAI Studio Auto-Run and processing queued tasks in sequence:
1. After fully completing this phase, output \`AUTORUN_DONE\` as the final line by itself.
2. If you are blocked by the environment or missing information you cannot get with ask_user, output \`AUTORUN_BLOCKED: <one-sentence reason>\` and stop.
3. ${ASK_IN_CARD_RULE} Do not assume or auto-confirm decision points.
4. When the answer would change what you do in this run (restart or deploy now, which design), ask with ask_user and act on the answer. When it would not (whether to queue a follow-up later), do not ask: record it as an open item in STATUS.md (pending decisions) or AUDIT.md (Carry-over) and state in one sentence where it is recorded. If a blocking decision cannot be asked (ask_user is unavailable or returns \`EXPIRED:\`), record it the same way, then end with \`AUTORUN_BLOCKED: decision needed — <one line>\`.`;

/** All phases use the same record contract; a gate must not recreate the retired ledgers. */
const MARKER_RULES = `${PROTOCOL_HEAD}
${WORK_RECORD_RULES}
${BROWSER_PROVIDER_PROTOCOL}`;

function itemBrief(item: QueueItem): string {
  return `**${item.title}** (itemId=${item.id})${item.detail ? `\n\nDetails:\n${item.detail}` : ""}`;
}

export interface WorkGroupPromptContext {
  id: string;
  items: QueueItem[];
  connection: string;
  reasons: Record<string, string>;
}

function groupPrelude(group: WorkGroupPromptContext | undefined): string {
  if (!group || group.items.length <= 1) return "";
  const rows = group.items
    .map((member, i) => `${i + 1}. itemId=${member.id} · ${member.title}${member.detail ? `\n   Details: ${member.detail}` : ""}\n   Group reason: ${group.reasons[member.id] ?? "(missing)"}`)
    .join("\n");
  return `Auto-Run work group ${group.id} (one shared job unit):
Shared root cause/linkage: ${group.connection}
Members:
${rows}

Work on the whole group in one pass. One implementation and one review gate must cover every member; do not silently drop or split a member.
The grouping preflight already reviewed the complete selected snapshot and centralized all then-known human decisions; ask again only if genuinely new blocking evidence appears during this group.
`;
}

function workBrief(item: QueueItem, group: WorkGroupPromptContext | undefined): string {
  return group && group.items.length > 1 ? `**work group ${group.id} (${group.items.length} items)**` : itemBrief(item);
}

/**
 * 验收证据纪律（2026-09-13 精简管线）—— **一份文本、两处使用**（fix / implement）。
 *
 * rubric 相位退役后，条目自己的 title + details 就是验收，review 的验收 lens 对着原文核。所以证据必须由
 * 实现轮自己产出、且是客观的：复现 → 回归测试 fail-before/pass-after → 跑套件；本仓的
 * smoke 型守卫要写上 PLAN 块的 `Verify:` 行（宿主在 review 闸前真跑，红了报数压不下去）。
 * 设计取舍先问人：从前这是 rubric 轮的副作用（"先想清楚再动手"），现在挂到实现轮开头。
 */
function acceptanceEvidenceRules(kind: "bug" | "feature", item: QueueItem, group: WorkGroupPromptContext | undefined): string {
  const subject = kind === "bug" ? "The Bug description above IS the acceptance" : "The Feature's title + Details above ARE the acceptance";
  const proof = kind === "bug"
    ? "reproduce the reported symptom first, then add or extend a regression test where the repo has a test suite (it must fail before your fix and pass after), and run the suite around the change"
    : "add tests for each requested behavior where the repo has a test suite (each must fail before and pass after), and run the suite around the change";
  const planLine = group && group.items.length > 1
    ? `an \`Items: ${group.items.map((member) => member.id).join(", ")}\` line`
    : `an \`Item: ${item.id}\` line`;
  return `**${subject}** — no rubric is written. Prove it with objective evidence you produce yourself: ${proof}. Name this repo's host-runnable smoke guards on the \`Verify:\` line of the item's PLAN.md task block — comma-separated script names from client/server/package.json only; prose, parentheses or a script the host cannot run are ignored with a warning (put notes on their own line). The host runs them before the review gate, and a red script cannot be talked past. Keep the \`Verify:\` line to the scripts this item directly affects (at most 12); the nightly sweep covers the rest.
   The PLAN.md task block for this work must carry ${planLine} (that is how the host finds its \`Verify:\` line).
   Decisions that materially change scope (which behavior to keep, which contract to break, which of two designs) go to the submitter through ONE ask_user call BEFORE you write code — do not assume.
   The review gate that follows checks the diff and your evidence against the FILED acceptance text (the title + details above, which you cannot edit), not your narrative: a criterion that is not implemented, is implemented without evidence, or is covered only by a check that asks less than the criterion is a major finding there. The reviewer runs deeper (thorough) when the diff is risk tier high (protocol/state/security paths or a deployment surface) or the item carries a \`[strict]\` tag.`;
}

/**
 * T320 (E) · 失败形状进现有机制 —— **一份文本、两处使用**（fix / implement）：同类缺陷先在源头补（缺陷类清单与 prompt），再上 lint / tsc 规则，
 * 最后才是冒烟；选了哪一层写进记录。外加「一个 commit 一件事」。清单就是现有的 AI Common Bug Database（`data/ai-common-bugs.json`），不另起文件。
 */
const SOURCE_FIRST_RULES = `**Fix failure shapes at the source first.** When the defect (or a finding you fix) matches an entry in the AI Common Bug Database (\`data/ai-common-bugs.json\`, when your Restrictions list it) or repeats a class this repo has hit before (AUDIT.md, earlier findings, the monthly ledger's most-repeated findings under \`data/ledger/\`), close the class in this order: (1) the source — add or sharpen the entry in that bug-class list and the prompt/contract text that should have prevented it; (2) a lint / tsc rule that makes the shape unwritable; (3) only last, a smoke. State in the PLAN/AUDIT record which layer you chose and why the earlier layers did not fit.
   **One commit per concern**: the fix, a bug-class / prompt update and an unrelated cleanup are separate commits with their own messages.`;

function batchPrelude(batch: { itemType: QueueItem["type"]; items: QueueItem[] } | undefined): string {
  if (!batch) return "";
  const listName = batch.itemType === "bug" ? "Bug" : "Feature";
  const rows = batch.items.map((item, i) => `${i + 1}. ${item.title}${item.detail ? `\n   Details: ${item.detail}` : ""}`).join("\n");
  return `Selected ${listName} task list:
${rows}

Before making changes, review the full ${listName} list first. If anything needs my decision, ask everything in ONE ask_user call using its \`questions\` array (one entry per decision, each with its own options) — never fold several questions into a single question text. After I answer, or if no questions are needed, work through the list item by item in one pass.
`;
}

/** review 闸的报数契约（REVIEW_REQUIRED 计数规则）。**一份文本、两处使用**：模型自跑管线的
 *  legacy review prompt，与宿主已代跑管线的 host review prompt（buildHostReviewPrompt）——
 *  报数语义是收敛环的地基，两条路必须逐字同一份，谁也不许各自措辞。 */
const REVIEW_COUNT_RULES = `End your reply with this line right before the protocol marker:
REVIEW_REQUIRED: <n>
<n> counts the INDEPENDENT reviewer's verified required issues still UNRESOLVED when this pass ends:
- Candidates are ONLY codex findings that survived your verification. One fixed AND verified this same pass (typecheck / guard rerun green / a real run — record finding + fix + verification under **Resolved review note**) does NOT count. A fix WITHOUT verification DOES count and goes under **Carry-over**.
- Issues you dug up on your own initiative: fix + commit + mention in prose, never in <n> — self-found diligence must not push the gate toward escalation when the reviewer came back clean.
- **Standing adjudications are settled**: a finding matching one already adjudicated (owner ruling, or an out-of-scope carry-over on record) is never re-litigated and never countable — one-line disposition citing the ruling.
- **Scope — <n> is a verdict on THIS item's produced work**: a verified finding living entirely in code/docs this item's phases never touched is PRE-EXISTING, not countable. Small fix → separate commit under **Resolved out-of-scope note**; unresolved → **Out-of-scope carry-over**; a human reads it there and decides whether to queue it, so do not ask about it in your reply.
- **Acceptance-lens findings count**: a reviewer finding with lens \`acceptance\` says the item's FILED acceptance text (its title + details) is not met — not implemented, implemented without evidence, or proven only by a check that asks less than the criterion. These are major and count until fixed AND verified this pass (implement the behavior, or add the regression test / \`Verify:\` script that asks exactly what the criterion asks); softening a PLAN.md checkbox never resolves one.
- **Other guard-layer findings never enter <n>**: a finding whose whole content is "this comment is stale" or "this unrelated check is shallow" (outside the acceptance lens) is fixed or recorded (**Resolved review note** / **Carry-over**) but not counted — this gate exists for production behavior, correctness, cross-cutting risk and the filed acceptance.
- **Host-recorded minors are closed**: the \`[minor · review #N @ <sha> · <date>]\` bullets the host wrote under \`## Carry-over\` when it closed an earlier pass with only minor findings stay as they are — do not re-open, re-fix or count them unless the item or a human asks for it.`;

/** review pass 的编排器直传参数：mode 决定 reviewer session fresh/resume，pass 用于展示与提示。 */
export interface ReviewPassCtx {
  mode: "fresh" | "resume";
  pass: number;
  /** item 开工时的 HEAD sha（Ethan 2026-08-14 拍板收窄）：有值 ⇒ review 主审范围 =
   *  `<baseSha>..HEAD` 的本 item 产出 + 全部未提交工作树，不再整座未 push 大山每 pass
   *  重喂。捕获失败（非 git 目录等）⇒ undefined，回退全量未 push 范围（fail-open 到旧
   *  行为——范围宽只花钱不漏审）。 */
  baseSha?: string;
  /** T320 · 本组风险档选定的 review 档位（low quick / medium standard / high thorough）。宿主 reviewer 管线失败 / 不可用、本 pass 回落引擎自跑时，
   *  引擎的参数化调用照用同一套 cli 旗标（`--depth=` / `--angle=security` / `--common-bugs=`）—— 不然回落路径按缺省 standard 跑，
   *  高风险组的闸可能在没有 thorough + 安全角度的 review 下关上。缺席 = 编排器没给（旧口径：SKILL.md 的缺省 standard）。 */
  depth?: HostReviewDepth;
  /** 与 `depth` 同来：high 档 ⇒ true ⇒ `--angle=security`。 */
  securityAngle?: boolean;
  /** 项目的 `ai-common-bugs.json`（已换成引擎那台机器上的路径）⇒ `--common-bugs=<path>`；null / 缺席 = 不带。 */
  commonBugsPath?: string | null;
}

/** T320 · 回落引擎自跑 review 时交给 cli.mjs 的旗标串（与 gate-host.ts review() 的 argv 同序：`--depth=` → `--angle=security` → `--common-bugs=`）；没给档位 ⇒ null（不加这一行）。 */
export function reviewCliFlags(rv: ReviewPassCtx): string | null {
  if (!rv.depth) return null;
  return [`--depth=${rv.depth}`, ...(rv.securityAngle === true ? ["--angle=security"] : []), ...(rv.commonBugsPath ? [`--common-bugs=${rv.commonBugsPath}`] : [])].join(" ");
}

export function buildPhasePrompt(
  item: QueueItem,
  phase: RunPhase,
  position: string,
  batch?: { itemType: QueueItem["type"]; items: QueueItem[] },
  review?: ReviewPassCtx,
  group?: WorkGroupPromptContext,
): string {
  const prelude = groupPrelude(group) || batchPrelude(batch);
  const rv: ReviewPassCtx = review ?? { mode: "fresh", pass: 1 };
  const cliFlags = reviewCliFlags(rv);
  switch (phase) {
    case "bugfind":
      return `${prelude}[Auto-Run ${position}] Investigate Bug: ${workBrief(item, group)}

Phase goal: **identify the root cause only; do not change code**.
**Scope the investigation to the report** (Ethan 2026-08-14): this is a user-filed bug, and the symptom is the Bug description above. When that report already names a clear symptom and a usable reproduction path, do a scoped repro-and-localize — reproduce (or trace) the reported path directly, follow the evidence to the defect, and confirm the root cause yourself with real read-only commands. Do NOT launch the open-ended whole-codebase codex hunt for a bug that arrives pre-localized; write a compact AUDIT.md with the item id, confirmed root cause, command/output evidence, and fix direction (Mode: scoped repro-localize; briefly say why the hunt/refuter were skipped). Commit only AUDIT.md with a pathspec, without pushing.
Only when the report is genuinely vague — no reproduction path, or the mechanism is in real dispute — read \`skills/bugfinder/SKILL.md\` and follow the full process strictly (use Details as additional clues; Codex investigates -> you verify the finding -> write AUDIT.md and commit as required by the skill).
In your reply, clearly cover: symptom -> why-chain -> confirmed root cause -> superficial fix vs root-cause fix — both paths end at the same deliverable; only the depth of the search differs.
${CAUGHT_BY_LAYER_RULE}
Add the item to PLAN.md as a task block (with an \`Item: ${item.id}\` line${group && group.items.length > 1 ? ` — for this work group an \`Items: ${group.items.map((member) => member.id).join(", ")}\` line` : ""}) if it isn't there; the next phase fills in its acceptance checkboxes and \`Verify:\` line.
${MARKER_RULES}`;
    case "fix":
      return `${prelude}[Auto-Run ${position}] Fix Bug: ${workBrief(item, group)}

The previous bugfinder phase confirmed the root cause (see AUDIT.md and the previous turn). Phase goal: **fix the confirmed root cause and prove the reported symptom is cured**:
1. Implement the root-cause fix, not a superficial patch.
2. ${acceptanceEvidenceRules("bug", item, group)}
3. ${SOURCE_FIRST_RULES}
4. Typecheck/build must pass; run tests when available.
5. Update the current PLAN.md acceptance and AUDIT.md fix/verification evidence once; change other docs only as specified under Task records.
6. Commit the fix without pushing; reference the root cause in the commit message.
${MARKER_RULES}`;
    case "implement":
      return `${prelude}[Auto-Run ${position}] Build Feature: ${workBrief(item, group)}

Phase goal: fully implement this requirement:
1. Read the current PLAN.md task and relevant design contracts to align with the current state.
   - If this item comes from PLAN.md (title starts with "T<n> · "), read that task block — its Acceptance checklist IS the definition of done; tick those boxes \`[x]\` in PLAN.md as each criterion passes.
   - Otherwise add it to PLAN.md as a new task with acceptance checkboxes (and touch DESIGN.md if it changes requirements/architecture).
2. Implement it using the project's existing stack and code style; avoid files over 1000 lines where practical.
3. ${acceptanceEvidenceRules("feature", item, group)}
4. ${SOURCE_FIRST_RULES}
5. Typecheck/build must pass; verify behavior directly when possible.
6. Update the current PLAN.md acceptance and a concise AUDIT.md implementation/verification record; change other docs only as specified under Task records.
7. Commit without pushing.
${MARKER_RULES}`;
    case "review":
      return `${prelude}[Auto-Run ${position}] Quality gate — review pass #${rv.pass} for ${workBrief(item, group)}: review the work that was just completed.

Read \`skills/review/SKILL.md\` and follow its **参数化调用 (parameterized invocation)** path with **mode=${rv.mode}** — the orchestrator has already decided the reviewer-session mode, so skip Step 1's ask_user entirely (no buttons, no questions):
${rv.mode === "fresh"
  ? "- mode=fresh（全新 review）: run cli.mjs with `--fresh` first to drop this project's reviewer-session entry, then run the pipeline — the reviewer starts with a clean view."
  : "- mode=resume（继续 review）: run the pipeline directly — the reviewer continues its existing session and remembers the previous passes."}
${rv.baseSha
  ? `- baseSha=${rv.baseSha} — pass \`--since ${rv.baseSha}\` to prefetch.mjs (SKILL.md item 收窄范围): the review scope is THIS item's produced commits since that sha plus the entire uncommitted working tree, not the whole unpushed history.`
  : ""}
${cliFlags
  ? `- depth=${rv.depth}${rv.securityAngle === true ? " + security angle" : ""} — the orchestrator chose this from the work group's risk tier (the same settings the host reviewer pipeline uses): run cli.mjs with \`${cliFlags}\` (SKILL.md: 深度档位 and the \`--angle\` / \`--common-bugs\` paragraphs). Do not pick a different depth or drop a flag.\n`
  : ""}Run exactly ONE review pass:
1. Codex reviews independently (SKILL.md Step 2); you verify every finding (Step 3); write AUDIT.md and commit it as the skill requires.
   - **Acceptance lens input**: before running cli.mjs, write this item's FILED acceptance verbatim from the brief above as JSON \`{"id": "<itemId>", "title": "...", "detail": "..."}\` (a work group: the group id, its linkage as \`detail\`, plus \`"members": [{"id","title","detail"}]\`) to a file in your scratchpad and pass \`--acceptance-file=<that path>\` to cli.mjs, so the reviewer checks the filed text, not only PLAN.md checkboxes.
2. Fix all verified **required** issues immediately and commit the fixes. Optional/nit findings: record without forcing changes.
   - **Sweep the whole family, not just the cited instance**: if a finding is one occurrence of a repeating pattern, grep the repo for its siblings and fix them ALL in this pass — otherwise the next pass rediscovers the family one file at a time and the gate never converges.
3. Update only changed evidence/dispositions in the current task record. Do NOT start another review pass yourself — the orchestrator schedules re-reviews.

${REVIEW_COUNT_RULES}
${MARKER_RULES}`;
  }
}

/** host 闸 prompt 里嵌大段原文（reviewer report）时的预算。掐尾保头：
 *  报告是"逐条判据/逐条 finding"的结构，头部先到的是结论清单。
 *  T320 · gate-host 把辅助 pass 的 prose（发现只活在那里）放在 codexReport **最前面**、总长压在这个帽之内（`AUX_PROSE_TOTAL_CAP`），
 *  所以这里掐掉的只会是 primary 原文的尾巴，辅助 prose 每段都进 prompt（段太长由 gate-host 按预算压短并点名）。 */
export const HOST_REPORT_CAP = 20_000;
/** `findingBearing` = 机器块缺失 / 损坏 / 不完整，原文本身就是 finding 的载体：掐掉的尾巴里可能有结构化清单里没有的问题，
 *  截断说明必须如实说出来，并要求引擎自己去审完整的改动范围（旧说明一律写「机器判定完整」，在这种形状下是假话）。 */
function capReport(text: string, findingBearing = false): string {
  if (text.length <= HOST_REPORT_CAP) return text;
  const notice = findingBearing
    ? `\n\n…[truncated — the full report is ${text.length} chars and the cut tail is finding-bearing prose: the machine output was absent, damaged or incomplete, so the cut part may describe issues that are in no structured list — inspect the full declared change scope yourself for them]`
    : `\n\n…[truncated — the full report is ${text.length} chars; the machine verdicts above are complete]`;
  return `${text.slice(0, HOST_REPORT_CAP - notice.length)}${notice}`;
}

/**
 * T178 · 闸宿主化 —— review 复核轮的 prompt：宿主已代跑 prefetch → review cli（standard 档：primary + refuter 投票），
 * 模型从 SKILL.md Step 3 起步（复核 finding、修必修项、写 AUDIT.md、报数）。报数契约与
 * legacy 完全同一份（REVIEW_COUNT_RULES）—— 收敛语义不因谁跑了管线而变。
 *
 * T319 (3) · 被驳回的条目怎么进这段 prompt：refuter 判 REFUTED 的 finding 宿主已从 `findings` 拿掉（`outcome.refuted`），
 * 但 reviewer 的原文报告是 primary 的全文、不带 refuter 标记，它们还原样在里面。原文必须附——引擎轮要把它原样留在
 * AUDIT.md 的 `## Codex Reviewer 报告` 下，复核也要看每条 finding 背后的推理。所以这里把被驳回的条目单列一段
 * （标题 + 位置 + refuter 的反证，"informational only, do not act"），并明说：
 * 机器块完好时结构化清单就是要判的全部，只出现在原文里的指控就是被驳回的那些。机器块缺失 / 损坏时原文才是载体，照旧逐条判。
 * 守卫：host-gate W18c / W18d（一条 REFUTED + 一条 CONFIRMED）、lean-pipeline（无驳回 / 机器块损坏 / 混合三种形状）。
 */
export function buildHostReviewPrompt(
  item: QueueItem,
  position: string,
  rv: ReviewPassCtx,
  outcome: HostReviewOutcome,
  group?: WorkGroupPromptContext,
): string {
  const prelude = groupPrelude(group);
  const findings = outcome.findings ?? [];
  const refuted = outcome.refuted ?? [];
  const machineOk = outcome.findings !== null && !outcome.dropped;
  const findingLines = findings
    .map((f) => `- [${f.severity}] ${f.title} — \`${f.file}:${f.line}\` (${f.lens})\n  Problem: ${f.problem}\n  Suggested fix: ${f.fix}\n  Evidence: ${f.evidence}`)
    .join("\n");
  const refutedSection = refuted.length > 0
    ? `\nRefuted by the verifier — informational only, do NOT verify, fix or count them (the reviewer's prose below still describes them without the verdict; the refuter's counter-evidence stands for this pass):\n${refuted.map((f) => `- ${f.title} — \`${f.file}:${f.line}\`: ${f.refuterNote?.trim() || "(the refuter gave no reason)"}`).join("\n")}\n`
    : "";
  // T320 (D) · 档位随风险档；安全角度的 protego 扫描结果单列一句（命中已作为 `protego:` major 进上面的清单；没跑成也说清楚）
  const depth = outcome.depth ?? "standard";
  const depthText = depth === "quick"
    ? "depth=quick: primary reviewer only, no refuter vote"
    : depth === "thorough"
      ? "depth=thorough: primary reviewer + narrow angle finders + a fresh-eyes sweep, then an independent refuter vote"
      : "depth=standard: primary reviewer + an independent refuter vote";
  const security = outcome.security
    ? outcome.security.ran
      ? `\nHost security scan (protego, read-only, risk tier high): ${outcome.security.highCount} high finding(s) in the changed files${outcome.security.highCount > 0 ? (outcome.findings !== null ? " — posted above as `protego:` major findings; verify each like any other finding (the scanner is heuristic: a fixture or a false positive is resolved with a one-line note)" : ":\n" + outcome.security.report) : "."}\n`
      : `\nHost security scan (protego) did not run (${outcome.security.report || "no output"}) — no security finding was synthesized; the reviewer's own security angle still ran.\n`
    : "";
  const reportLead = machineOk
    ? `Reviewer report (verbatim — the reasoning behind each listed finding, kept for the AUDIT.md record; the structured list above is the COMPLETE set of findings to judge${refuted.length > 0 ? ", and an issue that appears only in this prose is one of the refuted entries listed above" : ""}):`
    : "Reviewer report (verbatim — the machine block was absent, damaged or incomplete, so this prose carries findings the structured list may lack; judge every issue in it):";
  return `${prelude}[Auto-Run ${position}] Quality gate — review pass #${rv.pass} for ${workBrief(item, group)}: the HOST has already run the reviewer pipeline (prefetch → review cli, mode=${rv.mode}, ${depthText}${outcome.security ? " + a security angle" : ""}; findings the refuter REFUTED are removed from the structured list${refuted.length > 0 ? " and listed separately as informational" : ""}${rv.baseSha ? `, scope \`${rv.baseSha.slice(0, 8)}..HEAD\` + the uncommitted working tree` : ""}). Do NOT run prefetch.mjs or cli.mjs yourself and skip \`skills/review/SKILL.md\` Steps 1–2 entirely — this turn starts at its Step 3: verify the findings, fix what holds, write AUDIT.md.

Reviewer findings (machine block, ${findings.length} item(s)):
${findingLines || (machineOk
    ? "(No structured findings; this does not certify coverage.)"
    : "(the reviewer's machine block, or an auxiliary pass's, was absent or damaged — the prose report below is the ONLY carrier of those findings; judge every issue it describes)")}
${outcome.dropped ? "\nSome machine output was absent, malformed or dropped — judge every issue in the prose report, including entries missing from the structured list.\n" : ""}${refutedSection}${security}
${outcome.coverageComplete !== true ? "\nCoverage was not certified. Keep this host report and inspect the full declared change scope and relevant contracts yourself before reporting REVIEW_REQUIRED: 0. Record any remaining evidence gaps in AUDIT.md; unresolved coverage blocks a clean verdict.\n" : ""}
${reportLead}

${capReport(outcome.codexReport || "(no report text)", !machineOk)}

Run exactly ONE review pass from here:
1. Verify every finding${machineOk ? " in the structured list" : " (structured list and prose)"} against the real code (Read/rg — reviewers misreport; you are the second judgment): 认可 / 存疑·推翻 / 补漏, per the skill's Step 3.
2. Fix all verified **required** issues immediately and commit the fixes. Optional/nit findings: record without forcing changes.
   - **Sweep the whole family, not just the cited instance**: if a finding is one occurrence of a repeating pattern, grep the repo for its siblings and fix them ALL in this pass.
   - **Acceptance-lens findings** (lens \`acceptance\`: the filed title + details not met) are fixed by implementing the missing behavior or adding the missing / deeper evidence with the SMALLEST change inside the item's declared scope — a fix that needs a new mechanism is not made here; record it under **Carry-over** with why. Never resolve one by softening a PLAN.md checkbox. If you can demonstrate the reviewer misread the filed text, record the exact input→behavior under **Disputed review note** and do not count it.
3. Update AUDIT.md using the skill's compact Auto-Run record: verified findings, dispositions, and command/result evidence; retain the current item's root cause and relevant standing adjudications. Keep the reviewer report once under \`## Codex Reviewer 报告\`, separate from your compact verdict. Commit it per Step 4 (pathspec commit, no push).
4. Update PLAN.md only if acceptance/check results changed. Do NOT start another review pass yourself — the orchestrator schedules re-reviews.
${REVIEW_COUNT_RULES}
${MARKER_RULES}`;
}

/** 提交者尾注：身份 + 语言指令（挂在每段 phase prompt 末尾，权重最高的位置）。
 *  submitterId 解析不到（离队成员/名字歧义）→ 空串，回退 STUDIO_STYLE 的缺省语言规则。
 *
 *  **T94 · 语言跟谁走是可以与"谁提的"分开的**：`langOwner` 缺省就是提交者本人（聊天引擎轮、
 *  Diff 面板 review 按钮走这条 —— 那里说话的人和读答复的人本来就是同一个）。Auto-Run 传的是
 *  **启动这次 run 的人**：那些 ask/gate 卡片是弹给**正在跑它的人**做决定的，用提交者的语言写
 *  等于让执行的人对着看不懂的卡片点按钮。`Submitted by:` 那半句仍报提交者 —— 产出交付给谁
 *  没有变，变的只是用哪种语言说话。 */
export function submitterDirective(
  submitter: { name: string; lang?: "zh-CN" | "en" } | null,
  langOwner?: { name: string; lang?: "zh-CN" | "en" } | null,
): string {
  if (!submitter) return "";
  // 解析不到 langOwner（非人触发、离队成员）⇒ 回退提交者本人，与本功能引入前逐字一致
  const owner = langOwner ?? submitter;
  const lang = languageName(owner.lang);
  const whose = owner.name === submitter.name ? "the submitter's" : `${owner.name}'s`;
  return `\n\nSubmitted by: ${submitter.name}. [Language directive] Write your replies in ${lang} — it is ${whose} language.`;
}

/** cron 回合专用（T124，Ethan 拍板）：**只报归因、零语言设定**。定时产出的语言不该被
 *  创建者账号语言先入为主 —— 想定语言的用户写进任务「备注」（随 prompt 原文下发）。 */
export function submitterAttribution(submitter: { name: string } | null): string {
  return submitter ? `\n\nSubmitted by: ${submitter.name}.` : "";
}

export const PHASE_LABEL: Record<RunPhase, string> = {
  bugfind: "Root cause",
  fix: "Fix",
  implement: "Build",
  review: "Review",
};

export interface MarkerResult {
  status: "done" | "blocked" | "missing";
  reason?: string;
}

/** 从回复尾部解析协议标记。协议规定标记**独占收尾行**，而正文散文完全可能引用标记词
 *  （讨论协议本身的回复不少见），所以只认**行首起匹配的标记行**、取尾窗内最后一条——
 *  行锚定口径与 `stripProtocolMarkers` 一致，"最后一条压过正文复述"与 `parseReviewRequired`
 *  同哲学。受阻标记若被误判优先级还在 done 之上，会把一个正常收尾的 item 直接 fail 掉。 */
export function parseMarker(text: string): MarkerResult {
  let result: MarkerResult = { status: "missing" };
  for (const line of text.slice(-600).split("\n")) {
    const t = line.trim();
    // 冒号强制（review#1(T61) 件外）：`^AUTORUN_BLOCKED[:：]?` 会把行首散文
    // （"AUTORUN_BLOCKED is not applicable…"）当受阻标记吃掉——协议形态始终带冒号，
    // 裸词整行独占仍认（无理由受阻）。
    // 保留独占标记行的完整 reason：B34 的双 provider JSON 在这里之后才按字段校验/压缩，
    // 若共享层先截成 200 字符，会把合法 JSON 截断并退化成无归因的泛化 blocker。
    const blocked = t === "AUTORUN_BLOCKED" ? ["", ""] : t.match(/^AUTORUN_BLOCKED[:：]\s*(.*)$/);
    if (blocked) {
      result = { status: "blocked", reason: (blocked[1] ?? "").trim() || "No reason provided" };
    } else if (t === "AUTORUN_DONE") {
      result = { status: "done" };
    }
  }
  return result;
}

/** review pass 回复尾部的必修数标记；缺失 → null（编排器按收敛放行并记警告，与漏 DONE 同哲学）。
 *  取尾窗内**最后一次**出现——协议规定标记紧贴收尾，正文散文若复述该标记（如引用上一 pass
 *  的结果）不应压过最终报数行。 */
export function parseReviewRequired(text: string): number | null {
  // **只认独占一行的报数行**（review#1(T61) 件外，与 a1f9db74 的 parseMarker 行锚定、
  // stripProtocolMarkers 的整行口径同族补齐）：不锚行的 matchAll 会让正文散文里的
  // "REVIEW_REQUIRED: 0" 内联提及压过真实报数行，闸被一句解释性文字误关。
  let last: string | null = null;
  for (const line of text.slice(-600).split("\n")) {
    const m = line.trim().match(/^REVIEW_REQUIRED[:：]\s*(\d+)$/);
    if (m) last = m[1]!;
  }
  return last === null ? null : Number.parseInt(last, 10);
}

/** review 连续不收敛的升级轮：ask_user 三选一（继续 review / 调整方案 / 验收通过）。
 *  前两支答完 DONE 交还编排器，重置计数继续排 resume pass；「验收通过」以字面
 *  \`REVIEW_REQUIRED: 0\` 关闸 —— 编排器**会**解析升级轮的报数，第三支的 0 改变控制流。 */
export function buildReviewEscalationPrompt(item: QueueItem, lastRequired: number, passes: number, elapsed: string): string {
  return `[Auto-Run Review escalation] "${item.title}" — the review gate has NOT converged: ${passes} passes so far, and the latest pass still found ${lastRequired} verified required issue(s).

Ask the user how to proceed using \`mcp__genkiai-ask-user__ask_user\`:
- question: briefly summarize (in the submitter's language) the still-outstanding required issues from the latest AUDIT.md, and state that ${passes} review passes have not converged **and have already cost ${elapsed} of wall clock** — say that number plainly, it is what makes the answer an informed one.
- options: exactly ["继续 review", "调整方案", "验收通过（记录当前处置）"].

Handle the answer in this SAME turn:
- 「继续 review」→ do nothing further; the orchestrator will keep scheduling review passes.
- 「调整方案」→ rethink the approach to the outstanding required issues (the user's answer may carry free-text direction — follow it), implement the code changes, commit them, update the changed evidence/dispositions in the current task record. The orchestrator re-enters the review loop afterwards.
- 「验收通过（记录当前处置）」→ reconcile every latest-pass issue against the current tree, then stop the gate. Record only still-unresolved issues in AUDIT.md under **Carry-over** (verbatim, so the next review can still see them); record already-fixed-but-not-independently-re-reviewed issues under **Resolved review note** with the fix and verification. Commit the disposition record and end your reply with \`REVIEW_REQUIRED: 0\` — that literal zero is what tells the orchestrator the human closed the gate. **Only this branch may end with 0** while issues are still open; do not report 0 for the other two answers.
${MARKER_RULES}`;
}

/** 给 runLog 的阶段摘要：去掉标记行后的尾部片段。 */
export function summarizeForLog(text: string, max = 280): string {
  const cleaned = text
    .replace(/REVIEW_REQUIRED[:：]\s*\d+\s*/g, "")
    .replace(/AUTORUN_(DONE|BLOCKED[:：]?.*)\s*$/s, "")
    .trim();
  if (cleaned.length <= max) return cleaned;
  return `…${cleaned.slice(-max)}`;
}
