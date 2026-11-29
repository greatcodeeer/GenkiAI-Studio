/**
 * Auto-Run 批量分组的纯合同层。
 *
 * 模型只负责提出「哪些 item 有真实共同根因/联结点」；宿主负责冻结快照、校验精确分区、
 * 拒绝弱联结与生成稳定 group id。任何格式/合同错误都由调用方整体退化成 singleton，绝不
 * 猜测性修补模型输出（那会把本应独立的工作硬并到同一套闸里）。
 */
import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";
import { unitFsFor } from "../units/fs.js";
import type { QueueItem, QueueItemType } from "@genkiai-studio/shared/types";

export type GroupBasis = "same_root_cause" | "shared_component" | "shared_contract" | "singleton";
export type GroupEvidenceKind = "repo_path" | "acceptance_anchor";

export interface GroupEvidence {
  kind: GroupEvidenceKind;
  ref: string;
  itemIds: string[];
}

export interface AutoRunGroup {
  id: string;
  itemIds: string[];
  basis: GroupBasis;
  connection: string;
  reasons: Record<string, string>;
  evidence: GroupEvidence[];
  /** Separate adversarial model turn's semantic approval; never accepted from the proposal turn. */
  semanticVerification?: string;
  /** Persisted run denominator when this active group was restored from a prior run snapshot. */
  snapshotItemIds?: string[];
  minOrderIdx: number;
}

interface ProposedGroup {
  itemIds?: unknown;
  basis?: unknown;
  connection?: unknown;
  reasons?: unknown;
  evidence?: unknown;
  semanticVerification?: unknown;
  snapshotItemIds?: unknown;
}

const BASIS = new Set<GroupBasis>(["same_root_cause", "shared_component", "shared_contract", "singleton"]);
const WEAK_CONNECTION = /^(?:same\s+(?:type|list|queue|title|name)|similar(?:\s+(?:titles?|names?))?|title\s+similarity|related|both\s+(?:bugs?|features?)|同类|相似|相关|同标题|标题相同|标题相似|名称相同|名称相似|都是?(?:功能|特性|bug|问题))\s*[.!。]?$/i;

function groupId(itemIds: readonly string[]): string {
  const digest = createHash("sha256").update(itemIds.join("\n")).digest("hex").slice(0, 12);
  return `autorun-group-${digest}`;
}

function singletonGroup(item: QueueItem): AutoRunGroup {
  return {
    id: groupId([item.id]),
    itemIds: [item.id],
    basis: "singleton",
    connection: "No verified common root cause or linkage; run as a singleton.",
    reasons: { [item.id]: "No other selected item has a verified common root cause or linkage." },
    evidence: [],
    semanticVerification: "singleton",
    minOrderIdx: item.orderIdx,
  };
}

export function singletonGroups(items: readonly QueueItem[]): AutoRunGroup[] {
  return [...items].sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt).map(singletonGroup);
}

/**
 * 判据是「每名成员都引用了**这个文件**」，不是「每名成员都写了 ref 的那一种拼法」（2026-08-13）。
 * item 正文由人和模型写成，同一个文件会出现 `auto-run.ts` / `orchestrator/auto-run.ts` / 完整仓库
 * 路径三种写法；只做整串 includes 是比那句话本身更严的近似，会把正确分组判红（实测：主项目
 * 「客观verify闸接命令」+「Auto-Run 运行埋点」共同修改 client/server/src/orchestrator/auto-run.ts，
 * 前者写 `auto-run.ts`、后者写 `orchestrator/auto-run.ts`，分组被拒后 run 停在无计划 paused）。
 *
 * 放宽只发生在拼法这一层，判据本身不放宽：ref 整串仍按原样匹配；较短的路径后缀只有在**没有被
 * 反证**时才算引用——命中处前面是路径分隔符说明正文点名的是别的目录（`client/web/src/auto-run.ts`
 * 永远不算引用 `client/server/src/orchestrator/auto-run.ts`），后面接标识符字符说明是别的文件名
 * （`auto-run.tsx`）。文件存在性、精确分区、弱联结与独立语义核验一律不变。
 *
 * 已知边界（owner 已拍板接受、不修）：右边界只查较短后缀，ref 整串是纯 includes，完整路径写成
 * `…/orchestrator/auto-run.tsx` 仍算引用；左边界只排除路径分隔符，`myauto-run.ts` 这类同样算。
 */
function citesRepoPath(text: string, ref: string): boolean {
  const haystack = text.toLocaleLowerCase();
  const segments = ref.toLocaleLowerCase().replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (haystack.includes(segments.join("/"))) return true;
  for (let i = 1; i < segments.length; i += 1) {
    const needle = segments.slice(i).join("/");
    for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
      const before = at === 0 ? "" : haystack[at - 1]!;
      const after = haystack[at + needle.length] ?? "";
      if (before !== "/" && before !== "\\" && !/[a-z0-9_-]/.test(after)) return true;
    }
  }
  return false;
}

/**
 * 多成员共享证据的合同（分区形式与打散重组形式**同一份**，2026-09-05 T225 抽出）：每条证据要么是
 * 每名成员正文都点名的既有仓内文件（repo_path），要么是每名成员正文都含的原句（acceptance_anchor），
 * 且恰好覆盖全部成员。答案里现编的"组件/类别"不是证据。
 */
/** 2026-09-24 uid 隔离：repo_path 证据的存在性经 `unitFsFor`（async；关着 = 平台直连）。 */
export async function validateSharedEvidence(raw: unknown, members: readonly QueueItem[], projectPath?: string): Promise<GroupEvidence[]> {
  const memberIds = members.map((item) => item.id).sort();
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("multi-item groups require concrete shared evidence");
  }
  const evidence: GroupEvidence[] = [];
  for (const rawEvidence of raw) {
    if (!rawEvidence || typeof rawEvidence !== "object") throw new Error("group evidence is invalid");
    const candidate = rawEvidence as { kind?: unknown; ref?: unknown; itemIds?: unknown };
    if (candidate.kind !== "repo_path" && candidate.kind !== "acceptance_anchor") {
      throw new Error("group evidence kind is invalid");
    }
    if (typeof candidate.ref !== "string" || candidate.ref.trim().length < 4) {
      throw new Error("group evidence ref is empty or too vague");
    }
    if (!Array.isArray(candidate.itemIds) || candidate.itemIds.some((id) => typeof id !== "string")) {
      throw new Error("group evidence itemIds are invalid");
    }
    const evidenceIds = [...new Set(candidate.itemIds as string[])].sort();
    if (evidenceIds.length !== memberIds.length || evidenceIds.some((id, i) => id !== memberIds[i])) {
      throw new Error("every evidence entry must cover exactly the group members");
    }
    const ref = candidate.ref.trim();
    if (candidate.kind === "acceptance_anchor") {
      const needle = ref.toLocaleLowerCase();
      if (!members.every((item) => `${item.title}\n${item.detail}`.toLocaleLowerCase().includes(needle))) {
        throw new Error(`acceptance evidence is not present in every member: ${ref}`);
      }
    } else {
      if (!projectPath) throw new Error("repo_path evidence cannot be verified without a project path");
      if (!members.every((item) => citesRepoPath(`${item.title}\n${item.detail}`, ref))) {
        throw new Error(`repo_path evidence is not cited by every member: ${ref}`);
      }
      const root = resolve(projectPath);
      const target = resolve(root, ref);
      const rel = relative(root, target);
      const lexicalOk = !!rel && !rel.startsWith("..") && resolve(root, rel) === target;
      const isFile = lexicalOk && (await unitFsFor(root).stat(target).then((st) => st.isFile(), () => false));
      if (!isFile) {
        throw new Error(`repo_path evidence is not an existing project file: ${ref}`);
      }
    }
    evidence.push({ kind: candidate.kind, ref, itemIds: memberIds });
  }
  return evidence;
}

export function validateSingletonEvidence(raw: unknown): GroupEvidence[] {
  if (raw !== undefined && (!Array.isArray(raw) || raw.length !== 0)) {
    throw new Error("singleton evidence must be omitted or empty");
  }
  return [];
}

/** 弱/泛联结（「同类」「相似」「相关」…）不是分组理由 —— 分区形式与打散重组形式共用同一张黑名单。 */
export function isWeakConnection(connection: string): boolean {
  return WEAK_CONNECTION.test(connection);
}

/** 只接受独占一行的协议载荷；正文里的 JSON 示例不能冒充最后分组结论。 */
export async function parseGroupingPlan(text: string, snapshot: readonly QueueItem[], projectPath?: string): Promise<AutoRunGroup[]> {
  let raw = "";
  for (const line of text.slice(-20_000).split("\n")) {
    const match = line.trim().match(/^AUTORUN_GROUPS:\s*(\{.*\})$/);
    if (match) raw = match[1]!;
  }
  if (!raw) throw new Error("AUTORUN_GROUPS marker missing");

  let decoded: { groups?: unknown };
  try {
    decoded = JSON.parse(raw) as { groups?: unknown };
  } catch {
    throw new Error("AUTORUN_GROUPS payload is not valid one-line JSON");
  }
  if (!Array.isArray(decoded.groups) || decoded.groups.length === 0 || decoded.groups.length > snapshot.length) {
    throw new Error("groups must be a non-empty array no longer than the selected snapshot");
  }

  const byId = new Map(snapshot.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const groups: AutoRunGroup[] = [];
  for (const value of decoded.groups as ProposedGroup[]) {
    if (!value || typeof value !== "object" || !Array.isArray(value.itemIds) || value.itemIds.length === 0) {
      throw new Error("every group must contain a non-empty itemIds array");
    }
    const itemIds = value.itemIds.map((id) => {
      if (typeof id !== "string" || !byId.has(id)) throw new Error(`group contains an unselected itemId: ${String(id)}`);
      if (seen.has(id)) throw new Error(`itemId appears in more than one group: ${id}`);
      seen.add(id);
      return id;
    });
    if (typeof value.basis !== "string" || !BASIS.has(value.basis as GroupBasis)) throw new Error("group basis is invalid");
    const basis = value.basis as GroupBasis;
    if ((itemIds.length === 1) !== (basis === "singleton")) {
      throw new Error("singleton basis and group cardinality disagree");
    }
    if (typeof value.connection !== "string" || !value.connection.trim()) throw new Error("group connection is empty");
    const connection = value.connection.trim();
    if (itemIds.length > 1 && WEAK_CONNECTION.test(connection)) {
      throw new Error(`multi-item group uses only a weak/generic connection: ${connection}`);
    }
    if (!value.reasons || typeof value.reasons !== "object" || Array.isArray(value.reasons)) {
      throw new Error("group reasons must be an itemId-keyed object");
    }
    const reasonInput = value.reasons as Record<string, unknown>;
    const reasonIds = Object.keys(reasonInput).sort();
    if (reasonIds.length !== itemIds.length || reasonIds.some((id, i) => id !== [...itemIds].sort()[i])) {
      throw new Error("group reasons must cover exactly its member itemIds");
    }
    const reasons: Record<string, string> = {};
    for (const id of itemIds) {
      const reason = reasonInput[id];
      if (typeof reason !== "string" || !reason.trim()) throw new Error(`group reason is empty for ${id}`);
      reasons[id] = reason.trim();
    }
    const members = itemIds.map((id) => byId.get(id)!);
    const evidence: GroupEvidence[] = itemIds.length > 1
      ? await validateSharedEvidence(value.evidence, members, projectPath)
      : validateSingletonEvidence(value.evidence);
    members.sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt);
    groups.push({
      id: groupId(members.map((item) => item.id)),
      itemIds: members.map((item) => item.id),
      basis,
      connection,
      reasons,
      evidence,
      ...(typeof value.semanticVerification === "string" && value.semanticVerification.trim()
        ? { semanticVerification: value.semanticVerification.trim() }
        : {}),
      minOrderIdx: Math.min(...members.map((item) => item.orderIdx)),
    });
  }
  if (seen.size !== snapshot.length) {
    const missing = snapshot.filter((item) => !seen.has(item.id)).map((item) => item.id);
    throw new Error(`group plan does not cover the selected snapshot: ${missing.join(", ")}`);
  }
  return groups.sort((a, b) => a.minOrderIdx - b.minOrderIdx || a.id.localeCompare(b.id));
}

interface GroupVerificationDecision {
  groupId?: unknown;
  approved?: unknown;
  reason?: unknown;
}

export function buildGroupingVerificationPrompt(
  itemType: QueueItemType,
  snapshot: readonly QueueItem[],
  groups: readonly AutoRunGroup[],
): string {
  const multi = groups.filter((group) => group.itemIds.length > 1);
  const itemRows = snapshot
    .map((item) => `itemId=${item.id}\ntitle=${item.title}\ndetail=${item.detail || "(none)"}`)
    .join("\n\n");
  const proposals = multi.map((group) => ({
    groupId: group.id,
    itemIds: group.itemIds,
    basis: group.basis,
    connection: group.connection,
    reasons: group.reasons,
    evidence: group.evidence,
  }));
  return `[Auto-Run Group Verification] Adversarially verify the proposed multi-item ${itemType} groups before any phase runs.

This is a separate verification turn. Do not defer to the proposal merely because it supplied syntactically valid evidence. Approve a group only when the original item texts prove that one shared implementation at the claimed root/linkage point and one shared gate are materially correct for every member. A commonly cited STATUS/PLAN/doc file, mandatory docs/typecheck boilerplate, the same broad component path, similar wording, or the same queue type is incidental and MUST be rejected. When uncertain, reject: the items will remain pending for a corrected plan rather than being hard-grouped.

Frozen items:
${itemRows}

Proposed multi-item groups:
${JSON.stringify(proposals)}

Return exactly one decision for every proposed groupId, no extras. Give a concrete reason grounded in the original item texts, then exactly one final line:
AUTORUN_GROUP_VERDICT: {"decisions":[{"groupId":"autorun-group-...","approved":true|false,"reason":"why one shared implementation/gate is or is not justified"}]}`;
}

/** Semantic grouping cannot be reduced to path co-occurrence; require a separate adversarial model verdict. */
export function applyGroupingVerification(text: string, groups: readonly AutoRunGroup[]): AutoRunGroup[] {
  const multi = groups.filter((group) => group.itemIds.length > 1);
  if (multi.length === 0) return groups.map((group) => ({ ...group, semanticVerification: "singleton" }));
  let raw = "";
  for (const line of text.slice(-20_000).split("\n")) {
    const match = line.trim().match(/^AUTORUN_GROUP_VERDICT:\s*(\{.*\})$/);
    if (match) raw = match[1]!;
  }
  if (!raw) throw new Error("AUTORUN_GROUP_VERDICT marker missing");
  let decoded: { decisions?: unknown };
  try {
    decoded = JSON.parse(raw) as { decisions?: unknown };
  } catch {
    throw new Error("AUTORUN_GROUP_VERDICT payload is not valid one-line JSON");
  }
  if (!Array.isArray(decoded.decisions)) throw new Error("group verification decisions must be an array");
  const expected = new Map(multi.map((group) => [group.id, group]));
  const decisions = new Map<string, { approved: boolean; reason: string }>();
  for (const value of decoded.decisions as GroupVerificationDecision[]) {
    if (!value || typeof value !== "object" || typeof value.groupId !== "string" || !expected.has(value.groupId)) {
      throw new Error(`group verification contains an unknown groupId: ${String(value?.groupId)}`);
    }
    if (decisions.has(value.groupId)) throw new Error(`group verification duplicates groupId: ${value.groupId}`);
    if (typeof value.approved !== "boolean" || typeof value.reason !== "string" || value.reason.trim().length < 12) {
      throw new Error(`group verification decision is incomplete for ${value.groupId}`);
    }
    decisions.set(value.groupId, { approved: value.approved, reason: value.reason.trim() });
  }
  if (decisions.size !== expected.size) {
    const missing = [...expected.keys()].filter((id) => !decisions.has(id));
    throw new Error(`group verification omitted: ${missing.join(", ")}`);
  }
  const rejected = [...decisions].filter(([, decision]) => !decision.approved);
  if (rejected.length > 0) {
    throw new Error(`semantic grouping verification rejected ${rejected.map(([id, decision]) => `${id}: ${decision.reason}`).join(" | ")}`);
  }
  return groups.map((group) => ({
    ...group,
    semanticVerification: group.itemIds.length === 1 ? "singleton" : decisions.get(group.id)!.reason,
  }));
}

/** 分组轮的提示词自 T225 起在 run-regroup.ts（打散重组）；本文件只保留分区形式的解析/核验/恢复合同。 */
export function groupingAuditLine(group: AutoRunGroup, snapshotItemIds: readonly string[] = group.itemIds): string {
  const reasons = group.itemIds.map((id) => `${id}: ${group.reasons[id]}`).join(" | ");
  const evidence = group.evidence.map((entry) => `${entry.kind}:${entry.ref}`).join(" | ") || "singleton";
  const verification = group.semanticVerification ?? "unverified";
  const plan = JSON.stringify({ itemIds: group.itemIds, basis: group.basis, connection: group.connection, reasons: group.reasons, evidence: group.evidence, semanticVerification: verification, snapshotItemIds });
  return `Grouping decision ${group.id} · members=[${group.itemIds.join(", ")}] · basis=${group.basis} · connection=${group.connection} · evidence=${evidence} · semanticVerification=${verification} · reasons=${reasons} · AUTORUN_GROUP_PLAN: ${plan}`;
}

/**
 * stop/pause/进程重启后，从所有仍 pending 成员的审计记录恢复同一分区。只有完整快照中每一项
 * 都带可共同验证的 plan 才复用；部分/陈旧/被人改过的分组整体拒绝，交回新 grouping turn。
 */
export async function restoreGroupingPlan(snapshot: readonly QueueItem[], projectPath?: string): Promise<AutoRunGroup[] | null> {
  if (snapshot.length === 0) return null;
  const latest = new Map<string, { plan: ProposedGroup; at: number }>();
  for (const item of snapshot) {
    for (let i = item.runLog.length - 1; i >= 0; i--) {
      const summary = item.runLog[i]?.summary ?? "";
      const at = summary.lastIndexOf("AUTORUN_GROUP_PLAN: ");
      if (at < 0) continue;
      try {
        latest.set(item.id, {
          plan: JSON.parse(summary.slice(at + "AUTORUN_GROUP_PLAN: ".length)) as ProposedGroup,
          at: item.runLog[i]?.at ?? 0,
        });
      } catch {
        return null;
      }
      break;
    }
  }

  // 新合同：审计里冻结了原 run 的完整 selected snapshot。启动后加入的 pending 没有这张
  // snapshot 凭证，因此不会被一次“恢复旧 run”的点击顺手吸进去。
  const candidates = new Map<string, { ids: string[]; at: number }>();
  for (const entry of latest.values()) {
    if (!Array.isArray(entry.plan.snapshotItemIds) || entry.plan.snapshotItemIds.some((id) => typeof id !== "string")) continue;
    const ids = [...new Set(entry.plan.snapshotItemIds as string[])];
    if (ids.length === 0) continue;
    const key = [...ids].sort().join("\n");
    const prior = candidates.get(key);
    if (!prior || entry.at > prior.at) candidates.set(key, { ids, at: entry.at });
  }
  const byId = new Map(snapshot.map((item) => [item.id, item]));
  for (const candidate of [...candidates.values()].sort((a, b) => b.at - a.at)) {
    const active = candidate.ids.map((id) => byId.get(id)).filter((item): item is QueueItem => !!item);
    if (active.length === 0) continue;
    const activeIds = new Set(active.map((item) => item.id));
    const proposals = new Map<string, ProposedGroup>();
    let valid = true;
    for (const item of active) {
      const entry = latest.get(item.id);
      const planIds = Array.isArray(entry?.plan.snapshotItemIds) ? [...new Set(entry.plan.snapshotItemIds as string[])].sort() : [];
      if (!entry || planIds.join("\n") !== [...candidate.ids].sort().join("\n") || !Array.isArray(entry.plan.itemIds)) {
        valid = false;
        break;
      }
      const members = entry.plan.itemIds as string[];
      // 同组同生共死：当前 pending snapshot 里只能出现完整组或整组缺席，不能恢复半组。
      if (members.some((id) => activeIds.has(id)) && members.some((id) => !activeIds.has(id))) {
        valid = false;
        break;
      }
      const key = [...members].sort().join("\n");
      const prior = proposals.get(key);
      if (prior && JSON.stringify(prior) !== JSON.stringify(entry.plan)) {
        valid = false;
        break;
      }
      proposals.set(key, entry.plan);
    }
    if (!valid) continue;
    try {
      const restored = await parseGroupingPlan(`AUTORUN_GROUPS: ${JSON.stringify({ groups: [...proposals.values()] })}`, active, projectPath);
      if (restored.some((group) => group.itemIds.length > 1 && !group.semanticVerification)) continue;
      return restored.map((group) => ({ ...group, snapshotItemIds: [...candidate.ids] }));
    } catch {
      continue;
    }
  }

  // 兼容 T75 首版已经落下、但尚未带 snapshotItemIds 的完整审计；只允许覆盖当前快照全部成员，
  // 因而不会把一个部分旧计划误认成可恢复 run。
  const proposals = new Map<string, ProposedGroup>();
  for (const item of snapshot) {
    const found = latest.get(item.id)?.plan;
    if (!found || !Array.isArray(found.itemIds)) return null;
    const key = [...found.itemIds].sort().join("\n");
    const prior = proposals.get(key);
    if (prior && JSON.stringify(prior) !== JSON.stringify(found)) return null;
    proposals.set(key, found);
  }
  try {
    const restored = await parseGroupingPlan(`AUTORUN_GROUPS: ${JSON.stringify({ groups: [...proposals.values()] })}`, snapshot, projectPath);
    return restored.some((group) => group.itemIds.length > 1 && !group.semanticVerification) ? null : restored;
  } catch {
    return null;
  }
}
