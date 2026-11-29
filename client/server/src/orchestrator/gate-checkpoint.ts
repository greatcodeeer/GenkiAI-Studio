import { createHash } from "node:crypto";
import type { QueueItem, RunGateCheckpoint } from "@genkiai-studio/shared/types";

/** 绑定完整成员与原文，不能把旧任务/旧分组的闸证据套到编辑后的任务上。 */
export function gateIdentity(items: readonly QueueItem[]): string {
  const rows = items.map(({ id, type, title, detail }) => [id, type, title, detail]).sort((a, b) => a[0]!.localeCompare(b[0]!));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** 只认每个成员最新、同一份宿主检查点；半写/旧版本/坏数据均回到保守恢复路径。 */
export function readGateCheckpoint(items: readonly QueueItem[]): RunGateCheckpoint | null {
  if (items.length === 0) return null;
  const identity = gateIdentity(items);
  const latest = items.map((item) => item.runLog.findLast((entry) => entry.gateCheckpoint)?.gateCheckpoint);
  const cp = latest[0];
  if (!cp || cp.version !== 1 || cp.identity !== identity || !latest.every((entry) => JSON.stringify(entry) === JSON.stringify(cp))) return null;
  const count = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0;
  const absentOr = (v: unknown, ok: (v: unknown) => boolean): boolean => v === undefined || ok(v);
  const hex = (len: number) => (v: unknown): boolean => typeof v === "string" && new RegExp(`^[0-9a-f]{${len}}$`).test(v);
  const v = cp.verify;
  if (!(cp.baseSha === null || /^[0-9a-f]{40}$/.test(cp.baseSha)) || typeof cp.reviewClosed !== "boolean"
    || !absentOr(cp.risk, validRiskMemory)
    || !(v === null || (count(v?.floor) && count(v?.ran) && count(v?.planned) && typeof v?.allGreen === "boolean"
      && absentOr(v.fingerprint, hex(64)) && absentOr(v.tree, hex(12)) && absentOr(v.scriptSet, hex(12))
      && absentOr(v.phase, (p) => typeof p === "string" && p.length > 0) && absentOr(v.pass, count) && absentOr(v.ms, count)
      && absentOr(v.sansAudit, hex(64)) && absentOr(v.auditSha, hex(64))
      && absentOr(v.red, (r) => Array.isArray(r) && r.length > 0 && r.every((s) => typeof s === "string" && s.length > 0))
      && absentOr(v.fullMs, count)))) return null;
  // 退役字段（grade 判定记忆 / review 事实簿，2026-10-25 随 grade 相位退役）：旧检查点里还带着，读回时丢掉，不再随新检查点落库
  const { review: _review, gradeReasons: _gradeReasons, grade: _grade, ...live } = cp as RunGateCheckpoint & { review?: unknown; gradeReasons?: unknown; grade?: unknown };
  return structuredClone(live) as RunGateCheckpoint;
}

/** T320 · 风险档记忆：档位只在三值里、理由串是字符串数组。不符 ⇒ 整份检查点作废（与其余坏字段同一条保守纪律）。 */
function validRiskMemory(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (r["tier"] === "low" || r["tier"] === "medium" || r["tier"] === "high")
    && Array.isArray(r["reasons"]) && (r["reasons"] as unknown[]).every((s) => typeof s === "string");
}
