/**
 * Shared by the engine session, Auto-Run and the chat seat so every writer follows one record contract.
 *
 * 记录是「现状快照」，不是累积的日志：被取代的说法留在文档 / 注释 / 记忆里，下一个读者就会把它当现状读回来。
 * 反过来删多了同样是漂移：删之前先把仍有效的条目挪到归处（carry out），docsync 的删除审计会把删掉的未结项行下一轮点名回来。
 * `RECORD_BUDGET_KB` 同时是记录的参考体积、docsync 清理提醒的判据和「哪些文件算记录」的名单（按文件名，任意深度）；
 * 两个席位都只在本轮改过某份记录时才点名它（`engine/docsync.ts` 的 `auditRecordTurn`）。
 * 记录体积是动态的，参考体积不是限制，也是内部设计、不让用户感知（Ethan 2026-10-09）：
 * - 固定的记录规则（`WORK_RECORD_RULES`）不列 KB 数；没过参考体积的 `RECORD_CLEANUP_FACTOR` 倍（200%）什么都不点名，小改大改都不为体积删、压条目。
 * - 过了 2 倍，下一轮点名并要求当轮清理：先清最老的已完成 / 被取代条目，清回参考体积附近；未结项照旧先挪到归处。
 *   合同文档（`CONTRACT_DOCS`：DESIGN.md、ARCHITECTURE.md）装的是现行合同，没有「做完就该删」的部分：只删被取代 / 重复的文字，
 *   绝不为体积删现行合同（删除审计按标记认未结项，兜不住合同正文）。
 * - 过线后的清理提醒列出文件体积与参考体积，只给模型看；体积、参考体积与清理都不进回复。
 * 参考体积：台账（STATUS / PLAN / AUDIT / VERIFY）按一份现状快照留足余量（STATUS 装的是现状 + 所有未结的待拍板 / 没回头确认 /
 * 已知 bug / 守卫红格，未结项一多就该大，不按「一屏」定）；合同文档定在现有体积之上留余量。
 * STEP.md 不在表里：它只是旧项目的只读历史（`engine/prompts.ts`），没有现行写入方。
 */
export const RECORD_BUDGET_KB: Readonly<Record<string, number>> = {
  "STATUS.md": 32,
  "PLAN.md": 96,
  "AUDIT.md": 96,
  "VERIFY.md": 96,
  "DESIGN.md": 240,
  "ARCHITECTURE.md": 960,
};

/** 记录超过参考体积的这个倍数才点名清理（见上）。 */
export const RECORD_CLEANUP_FACTOR = 2;

/** 装现行合同的文档：清理时只删被取代 / 重复的文字（见上）。 */
export const CONTRACT_DOCS: ReadonlySet<string> = new Set(["DESIGN.md", "ARCHITECTURE.md"]);

const nameList = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? ""));
const contractNames = nameList([...CONTRACT_DOCS]);

export const WORK_RECORD_RULES = `### Task records
Project documents, code comments and memory notes describe the project as it is NOW. They are snapshots, not logs: history lives in git, commit messages and run logs. A stale statement is worse than a missing one, because the next reader takes it as current.
- Replace, never append. When a change alters or retires something a record states, rewrite or delete the old statement in place. Do not add a newer paragraph beside it, and do not keep the old one as "retired / superseded / 已退役 / 此前 / kept for history".
- Supersede sweep before you finish: grep the retired names, terms, flags and paths across the project's docs (root *.md, architecture and research notes), the code comments around the change, and your memory directory. Rewrite or delete every hit that still describes the old state as current, and say in your reply what you removed.
- Carry out before you delete. Only finished or superseded statements go. Before deleting or rewriting a passage, move each item in it that is still live to its home: an unfixed bug or known limitation to a code comment at the site (or the queue), a contract or decision in force to DESIGN.md/ARCHITECTURE.md, an open item, unrun check or pending owner decision to STATUS.md. Age alone is never a reason to delete; when unsure whether an item still holds, check the code and keep it. Point readers at code, a doc section or "git show <sha>:<file>", never at a record entry that may be deleted next. Except for a size cleanup, your reply names what you removed and where each live item went. The host lists record lines you deleted that still looked open back to you on the next turn.
- No dated changelog entries in any document (direct-fix logs, build/TestFlight logs, a growing Last Action history). The commit message is the changelog. The one designated feed is a shared domain's LOG.md (one line per change sibling projects depend on); its CONTEXT.md still follows the snapshot rule.
- Guards and tests assert code and live contracts, never that a history entry exists in a document.
- Memory notes follow the same rule: correct a stale note by rewriting or deleting it, not by appending a correction. A note or code comment is a pointer, not proof: confirm the current state in code or config before presenting it as fact.

For queued bugs/features, keep the minimal PLAN.md + AUDIT.md contract:
- PLAN.md: one task block per item or work group, with Item:/Items:, Acceptance checkboxes, and Verify: script names. Update the existing block; keep it in the live file while the item is running so the host and task panel can find it. When you add a block, delete the other queued-item blocks (Item:/Items: lines) whose Acceptance boxes are all ticked; finished work lives in git. A block with an unticked box stays until that box is done or carried out.
- AUDIT.md: the current item's root cause, findings, fixes, and actual verification evidence, plus standing adjudications that still apply. When a new item starts, drop earlier items' sections once any still-open side finding in them has been carried out. Later phases update only changed evidence/dispositions. Do not repeat the narrative in PLAN.md or other ledgers.
- Do not add per-phase entries to STATUS.md, STEP.md, VERIFY.md, or ARCHITECTURE.md, and do not create archive files; git retains execution history.
- Update DESIGN.md/ARCHITECTURE.md only when a live requirement, interface, or architecture contract changes, and then describe the new contract in place of the old one. Update STATUS.md for a real project-state/blocker change: it is a short current snapshot (what is live, open blockers, pending decisions), rewritten rather than extended. Lifecycle VERIFY.md remains the release-verification artifact. Ordinary task progress belongs in PLAN.md/AUDIT.md only.
- Record sizes are dynamic. The host keeps a soft size reference for each record. It is not a limit, so never trim or condense entries only to keep a record small. Only when the host reports that a record you changed has grown past twice its reference, clean it up in that turn: delete its finished or superseded entries, oldest first, until it is back near its reference. For ${contractNames} remove only superseded or duplicated text, and never delete live contract text. Never cut a live item in a cleanup; carry it out first. Record sizes, references and these cleanups are internal housekeeping: never mention them in your reply.`;
