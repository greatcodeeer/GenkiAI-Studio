/**
 * Auto-Run 分组轮的**打散重组**合同层（T225，2026-09-05 Ethan 拍板）。
 *
 * 旧分组只在「item 之间」做分区（谁和谁一起跑），item 本身原封不动。打散重组多走一步：
 * 模型把冻结快照里的每一条拆成原子需求、全部混在一起整体观察、再按**同一改动面**聚成新
 * 条目；宿主校验后**用新条目替换旧条目**（新条目 `source:"grouped"` 上板，旧条目归档并
 * 记指针），随后 run 直接续跑新条目 —— 每条新条目都是完整的作业单元，不再有多成员组。
 *
 * 拍板边界：① 只混本次 run 同类型的 pending（run 按类型启动，新条目沿用该类型）；
 * ② 替换后直接续跑；③ 旧条目归档不删（runLog 与来源可追溯）；④ 一一对应（既无合并也无
 * 拆分）时**不替换**，原条目原样继续 —— 无意义地换 id 只会丢历史。
 *
 * 与 `run-groups.ts` 同一纪律：任何格式/合同错误整体退化为原条目的 singleton，绝不猜测性
 * 修补；多来源新条目的共享证据与弱联结黑名单**复用同一份**校验；语义核验仍是独立的对抗轮。
 */
import { createHash } from "node:crypto";
import type { QueueItem, QueueItemType } from "@genkiai-studio/shared/types";
import { checkQueueDetails, checkQueueTitle } from "@genkiai-studio/shared/limits";
import { type GroupBasis, type GroupEvidence, isWeakConnection, validateSharedEvidence, validateSingletonEvidence } from "./run-groups.js";

/**
 * 「什么算一个下游作业单元」的语义规则本体（T225，2026-09-05 Ethan）：打散重组的 Step 3 照它聚条目。
 * B42（2026-08-14，Ethan 裁定）：合并判据是**同一根因域/同一改动面**，type 按合并后的主导性质定 ——
 * 同一机制的修复与其配套改动（观测埋点、护栏）不再硬拆成 bug+feature 两条；独立目标不硬并、detail 完整性照旧。
 */
export const WORK_UNIT_RULES = `1. Extract the settled atomic requirements; leave undecided ideas and open questions out.
2. Merge requirements into ONE item when they belong to the same root-cause domain — the same change surface: they share one workflow, state, or invariant, including a defect fix together with its companion changes on that same mechanism (observability/instrumentation, guardrails, cleanup). The bug/feature label is NOT a partition boundary — never split one coherent change into a Bug plus a Feature just because one half fixes and the other half adds.
3. Type the merged item by its dominant nature: if any part corrects wrong behavior of an existing mechanism, the whole item is a "bug"; a purely new capability is a "feature".
4. Keep genuinely independent outcomes separate: requirements on different root-cause domains that can be implemented and accepted independently stay separate items, even when they share words, a screen, or a source file. Do not merge merely to reduce the item count.
5. Each item's detail must preserve EVERY requested outcome, constraint, negative boundary, and observable acceptance result — for a merged item, every half. Never write "see chat/history" and never merge only the title while dropping detail.

Surface similarity is not a grouping reason, and the type label is not a splitting reason: what decides is whether the requirements live on one change surface. Do not split one coherent work unit sentence-by-sentence and expect downstream Auto-Run to reconstruct it.

Concrete calibration:
- ONE Bug: "the engine ask card gets killed by the stall watchdog after 30min" + "log the human-wait duration when an ask is answered" — one mechanism (the ask human-wait lifecycle): the fix and its companion instrumentation are one work unit, filed as one bug (fix-dominant) whose detail carries both halves.
- ONE Feature: "add a Project Chat model option; persist it across restart; use it for the next project Chat turn; do not affect Dev model" — one outcome and one project-model routing invariant, so all four requirements belong in one complete item.
- SEPARATE items: "notification toggle + persistence" and "export audit logs" and "fix duplicate notification delivery" are three items — settings persistence, export pipeline and delivery dedup are three different change surfaces; the fix stays its own item because it shares no mechanism with either feature, not because of its type label.`;

/** 看板上的来源胶囊：打散重组产出的条目都带这一格（`QueueItem.source`），与 genkiai-issue 的同步来源同一显示位。 */
export const REGROUP_SOURCE_TAG = "grouped";
export const REGROUP_MARKER = "AUTORUN_REGROUP:";
export const REGROUP_VERDICT_MARKER = "AUTORUN_REGROUP_VERDICT:";
/** 拆分上限：一条旧条目最多拆成这么多份 —— 防「每句话一条」把队列炸开。 */
export const REGROUP_MAX_FANOUT = 3;

export interface RegroupUnit {
  /** 稳定键（来源 id 集合 + 标题的摘要）：核验轮按它回答，宿主按它对账。 */
  key: string;
  title: string;
  detail: string;
  /** 来源旧条目 id，按 orderIdx 稳定排序；首个是 leader（新条目的提交者/语言沿用它）。 */
  sources: string[];
  basis: GroupBasis;
  connection: string;
  reasons: Record<string, string>;
  evidence: GroupEvidence[];
  /** 独立核验轮的语义批准；提案轮自带的一律不认。 */
  semanticVerification?: string;
}

export interface RegroupPlan {
  units: RegroupUnit[];
  /** 一一对应：每个来源恰好映射到一条新条目，且没有任何合并/拆分 ⇒ 宿主保留原条目。 */
  identity: boolean;
}

interface ProposedUnit {
  title?: unknown;
  detail?: unknown;
  sources?: unknown;
  basis?: unknown;
  connection?: unknown;
  reasons?: unknown;
  evidence?: unknown;
}

const BASIS = new Set<GroupBasis>(["same_root_cause", "shared_component", "shared_contract", "singleton"]);

function unitKey(sources: readonly string[], title: string): string {
  const digest = createHash("sha256").update(`${[...sources].sort().join("\n")}\n${title}`).digest("hex").slice(0, 12);
  return `regroup-${digest}`;
}

function lastMarkerPayload(text: string, marker: string): string {
  let raw = "";
  const pattern = new RegExp(`^${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(\\{.*\\})$`);
  for (const line of text.slice(-40_000).split("\n")) {
    const match = line.trim().match(pattern);
    if (match) raw = match[1]!;
  }
  return raw;
}

export function hasRegroupMarker(text: string): boolean {
  return lastMarkerPayload(text, REGROUP_MARKER) !== "";
}

/** 只接受独占一行的协议载荷；正文里的 JSON 示例不能冒充最后结论（与 parseGroupingPlan 同一规矩）。 */
export async function parseRegroupPlan(text: string, snapshot: readonly QueueItem[], projectPath?: string): Promise<RegroupPlan> {
  const raw = lastMarkerPayload(text, REGROUP_MARKER);
  if (!raw) throw new Error(`${REGROUP_MARKER.slice(0, -1)} marker missing`);
  let decoded: { items?: unknown };
  try {
    decoded = JSON.parse(raw) as { items?: unknown };
  } catch {
    throw new Error("AUTORUN_REGROUP payload is not valid one-line JSON");
  }
  if (!Array.isArray(decoded.items) || decoded.items.length === 0) {
    throw new Error("regroup items must be a non-empty array");
  }
  if (decoded.items.length > snapshot.length * REGROUP_MAX_FANOUT) {
    throw new Error(`regroup produced ${decoded.items.length} items from ${snapshot.length}; maximum fan-out is ${REGROUP_MAX_FANOUT}x`);
  }

  const byId = new Map(snapshot.map((item) => [item.id, item]));
  const usage = new Map<string, number>();
  const keys = new Set<string>();
  const units: RegroupUnit[] = [];
  for (const value of decoded.items as ProposedUnit[]) {
    if (!value || typeof value !== "object") throw new Error("every regroup item must be an object");
    const titleCheck = checkQueueTitle(value.title);
    if (!titleCheck.ok) throw new Error(`regroup item title rejected: ${titleCheck.message}`);
    if (!titleCheck.value) throw new Error("regroup item title is empty");
    const detailCheck = checkQueueDetails(value.detail);
    if (!detailCheck.ok) throw new Error(`regroup item detail rejected: ${detailCheck.message}`);
    if (!detailCheck.value) throw new Error(`regroup item detail is empty: ${titleCheck.value}`);
    if (!Array.isArray(value.sources) || value.sources.length === 0) {
      throw new Error(`regroup item has no sources: ${titleCheck.value}`);
    }
    const seenHere = new Set<string>();
    for (const id of value.sources) {
      if (typeof id !== "string" || !byId.has(id)) throw new Error(`regroup item cites an unselected itemId: ${String(id)}`);
      if (seenHere.has(id)) throw new Error(`regroup item repeats a source: ${id}`);
      seenHere.add(id);
      usage.set(id, (usage.get(id) ?? 0) + 1);
    }
    const members = [...seenHere].map((id) => byId.get(id)!).sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt);
    const sources = members.map((item) => item.id);
    if (typeof value.basis !== "string" || !BASIS.has(value.basis as GroupBasis)) throw new Error("regroup item basis is invalid");
    const basis = value.basis as GroupBasis;
    if ((sources.length === 1) !== (basis === "singleton")) {
      throw new Error("singleton basis and regroup source cardinality disagree");
    }
    if (typeof value.connection !== "string" || !value.connection.trim()) throw new Error("regroup item connection is empty");
    const connection = value.connection.trim();
    if (sources.length > 1 && isWeakConnection(connection)) {
      throw new Error(`multi-source regroup item uses only a weak/generic connection: ${connection}`);
    }
    if (!value.reasons || typeof value.reasons !== "object" || Array.isArray(value.reasons)) {
      throw new Error("regroup item reasons must be a source-itemId-keyed object");
    }
    const reasonInput = value.reasons as Record<string, unknown>;
    const reasonIds = Object.keys(reasonInput).sort();
    const sortedSources = [...sources].sort();
    if (reasonIds.length !== sortedSources.length || reasonIds.some((id, i) => id !== sortedSources[i])) {
      throw new Error("regroup item reasons must cover exactly its sources");
    }
    const reasons: Record<string, string> = {};
    for (const id of sources) {
      const reason = reasonInput[id];
      if (typeof reason !== "string" || !reason.trim()) throw new Error(`regroup reason is empty for ${id}`);
      reasons[id] = reason.trim();
    }
    const evidence = sources.length > 1 ? await validateSharedEvidence(value.evidence, members, projectPath) : validateSingletonEvidence(value.evidence);
    const key = unitKey(sources, titleCheck.value);
    if (keys.has(key)) throw new Error(`regroup produced two items with the same sources and title: ${titleCheck.value}`);
    keys.add(key);
    units.push({ key, title: titleCheck.value, detail: detailCheck.value, sources, basis, connection, reasons, evidence });
  }
  const dropped = snapshot.filter((item) => !usage.has(item.id)).map((item) => item.id);
  if (dropped.length > 0) throw new Error(`regroup drops selected items (every source must survive somewhere): ${dropped.join(", ")}`);
  for (const [id, n] of usage) {
    if (n > REGROUP_MAX_FANOUT) throw new Error(`regroup splits ${id} into ${n} items; maximum fan-out is ${REGROUP_MAX_FANOUT}`);
  }
  const identity = units.length === snapshot.length && units.every((unit) => unit.sources.length === 1) && usage.size === snapshot.length;
  units.sort((a, b) => {
    const ao = Math.min(...a.sources.map((id) => byId.get(id)!.orderIdx));
    const bo = Math.min(...b.sources.map((id) => byId.get(id)!.orderIdx));
    return ao - bo || a.key.localeCompare(b.key);
  });
  return { units, identity };
}

/** 非一一对应的计划里，哪些新条目「动过」：多来源（合并）或其来源同时出现在别的新条目里（拆分）。 */
export function changedRegroupUnits(plan: RegroupPlan): RegroupUnit[] {
  const usage = new Map<string, number>();
  for (const unit of plan.units) for (const id of unit.sources) usage.set(id, (usage.get(id) ?? 0) + 1);
  return plan.units.filter((unit) => unit.sources.length > 1 || unit.sources.some((id) => (usage.get(id) ?? 0) > 1));
}

export function buildRegroupPrompt(itemType: QueueItemType, snapshot: readonly QueueItem[]): string {
  const listName = itemType === "bug" ? "Bug" : "Feature";
  const rows = snapshot
    .map((item, i) => `${i + 1}. itemId=${item.id}\n   title=${item.title}\n   detail=${item.detail || "(none)"}`)
    .join("\n");
  return `[Auto-Run Grouping] Before any phase runs, regroup this frozen ${listName} snapshot by change surface. This is a dissolve-and-recompose pass, not a partition of the items as filed.

${rows}

Step 1 — dissolve: break every listed item into its atomic settled requirements (outcomes, constraints, negative boundaries, observable acceptance results). Keep the source itemId next to each requirement.
Step 2 — mix: look at ALL requirements together as one pool, ignoring which item they arrived in and the order they were filed.
Step 3 — recompose the pool into work items using exactly these rules (rule 3 is moot here: every item in this snapshot is a ${listName}, and every recomposed item stays a ${listName}):
${WORK_UNIT_RULES}

Step 4 — return the new list. Every listed itemId must be a source of at least one new item (no requirement may be dropped). A source may feed several new items (a split) and a new item may draw from several sources (a merge); a source may not be split into more than ${REGROUP_MAX_FANOUT} items. Each new item carries: a short verb-phrase title; a detail that spells out EVERY requirement it took from EVERY source in full (never "see original", never a bare pointer); its sources; a basis; the concrete connection that makes it one change surface; reasons keyed by source itemId saying which requirements of that source landed here and why; and, for a multi-source item, an evidence array.
If the honest answer is that every listed item is already one clean work unit, return them 1:1 — one new item per source with that source's title and detail unchanged; the host then keeps the original items untouched.

Review the full snapshot before returning the plan. If any human decision is genuinely required for regrouping or for executing these listed requirements, ask every such decision in ONE ask_user call using its questions array (one entry per decision, each with its own options), wait for the answers, and incorporate them into the plan. Do not split known decisions across later items.

Return a short human-readable explanation (which requirements moved where) with no questions in it — this reply goes only to the read-only task Logs, where nobody can answer — then exactly one final line:
${REGROUP_MARKER} {"items":[{"title":"short verb phrase","detail":"complete requirements and acceptance from every source","sources":["<itemId>",...],"basis":"same_root_cause|shared_component|shared_contract|singleton","connection":"specific shared change surface","reasons":{"<itemId>":"which of its requirements landed here and why"},"evidence":[{"kind":"repo_path|acceptance_anchor","ref":"verifiable reference","itemIds":["..."]}]}]}

For every multi-source item add an evidence array. Each evidence entry must cover exactly all of that item's sources and be either {"kind":"repo_path","ref":"an existing project-relative file explicitly cited in every source title/details","itemIds":[...]} or {"kind":"acceptance_anchor","ref":"an exact phrase present in every source title/details","itemIds":[...]}. A generic component/category invented only in the answer is not evidence. A single-source item uses basis=singleton and omits evidence or uses an empty array; a multi-source item must not use basis=singleton.

Do not edit files, queue state, or project docs in this grouping turn — after an independent verification turn the host itself replaces the queue items (new items are tagged "grouped", the originals are archived with a pointer) and continues the run on the new items.`;
}

export function buildRegroupVerificationPrompt(itemType: QueueItemType, snapshot: readonly QueueItem[], plan: RegroupPlan): string {
  const itemRows = snapshot
    .map((item) => `itemId=${item.id}\ntitle=${item.title}\ndetail=${item.detail || "(none)"}`)
    .join("\n\n");
  const proposals = changedRegroupUnits(plan).map((unit) => ({
    key: unit.key,
    title: unit.title,
    detail: unit.detail,
    sources: unit.sources,
    basis: unit.basis,
    connection: unit.connection,
    reasons: unit.reasons,
    evidence: unit.evidence,
  }));
  return `[Auto-Run Regroup Verification] Adversarially verify the proposed regrouping of ${itemType} items before any phase runs and before the host replaces any queue item.

This is a separate verification turn. Do not defer to the proposal merely because it supplied syntactically valid evidence. Approve a proposed item only when BOTH hold: (a) its requirements genuinely live on one change surface — one shared implementation and one shared gate are materially correct for everything it contains, judged from the original item texts (a commonly cited STATUS/PLAN/doc file, mandatory docs/typecheck boilerplate, the same broad component path, similar wording, or the same queue type is incidental and MUST be rejected); and (b) its detail preserves every requested outcome, constraint, negative boundary and acceptance result it took from its sources — nothing dropped, nothing weakened, no bare pointer to the original. When uncertain, reject: the original items then run as they were filed instead of being rewritten. Do not ask a human anything in this turn; your reply goes only to the read-only task Logs.

Frozen original items:
${itemRows}

Proposed replacement items (only the ones that merge or split sources are listed; 1:1 copies need no verdict):
${JSON.stringify(proposals)}

Return exactly one decision for every proposed key, no extras. Give a concrete reason grounded in the original item texts, then exactly one final line:
${REGROUP_VERDICT_MARKER} {"decisions":[{"key":"regroup-...","approved":true|false,"reason":"why one change surface and full requirement coverage are or are not justified"}]}`;
}

interface RegroupDecision {
  key?: unknown;
  approved?: unknown;
  reason?: unknown;
}

/** 语义核验不能归约为路径共现；每条动过的新条目都要有独立对抗轮的明确批准，缺一即整体拒绝。 */
export function applyRegroupVerification(text: string, plan: RegroupPlan): RegroupPlan {
  const changed = changedRegroupUnits(plan);
  if (changed.length === 0) return { ...plan, units: plan.units.map((unit) => ({ ...unit, semanticVerification: "identity" })) };
  const raw = lastMarkerPayload(text, REGROUP_VERDICT_MARKER);
  if (!raw) throw new Error(`${REGROUP_VERDICT_MARKER.slice(0, -1)} marker missing`);
  let decoded: { decisions?: unknown };
  try {
    decoded = JSON.parse(raw) as { decisions?: unknown };
  } catch {
    throw new Error("AUTORUN_REGROUP_VERDICT payload is not valid one-line JSON");
  }
  if (!Array.isArray(decoded.decisions)) throw new Error("regroup verification decisions must be an array");
  const expected = new Map(changed.map((unit) => [unit.key, unit]));
  const decisions = new Map<string, { approved: boolean; reason: string }>();
  for (const value of decoded.decisions as RegroupDecision[]) {
    if (!value || typeof value !== "object" || typeof value.key !== "string" || !expected.has(value.key)) {
      throw new Error(`regroup verification contains an unknown key: ${String(value?.key)}`);
    }
    if (decisions.has(value.key)) throw new Error(`regroup verification duplicates key: ${value.key}`);
    if (typeof value.approved !== "boolean" || typeof value.reason !== "string" || value.reason.trim().length < 12) {
      throw new Error(`regroup verification decision is incomplete for ${value.key}`);
    }
    decisions.set(value.key, { approved: value.approved, reason: value.reason.trim() });
  }
  if (decisions.size !== expected.size) {
    const missing = [...expected.keys()].filter((key) => !decisions.has(key));
    throw new Error(`regroup verification omitted: ${missing.join(", ")}`);
  }
  const rejected = [...decisions].filter(([, decision]) => !decision.approved);
  if (rejected.length > 0) {
    throw new Error(`semantic regroup verification rejected ${rejected.map(([key, decision]) => `${key}: ${decision.reason}`).join(" | ")}`);
  }
  return {
    ...plan,
    units: plan.units.map((unit) => ({
      ...unit,
      semanticVerification: decisions.get(unit.key)?.reason ?? "unchanged copy",
    })),
  };
}

/** 新条目的正文：模型写的完整需求 + 宿主追加的来源指针（事后翻账从新条目就能找回旧条目）。 */
export function regroupedItemDetail(unit: RegroupUnit): string {
  return `${unit.detail}\n\n---\nGrouped from: ${unit.sources.join(", ")}`;
}

/** 新条目 runLog 首条：为什么这些来源被并/拆到这里（与 groupingAuditLine 同款可 grep 形状）。 */
export function regroupAuditLine(unit: RegroupUnit, batch: string): string {
  const reasons = unit.sources.map((id) => `${id}: ${unit.reasons[id]}`).join(" | ");
  const evidence = unit.evidence.map((entry) => `${entry.kind}:${entry.ref}`).join(" | ") || "single-source";
  return `Regroup ${batch} · key=${unit.key} · sources=[${unit.sources.join(", ")}] · basis=${unit.basis} · connection=${unit.connection} · evidence=${evidence} · semanticVerification=${unit.semanticVerification ?? "unverified"} · reasons=${reasons}`;
}
