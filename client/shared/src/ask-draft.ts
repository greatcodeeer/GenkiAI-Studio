/**
 * Ask 卡的**未提交草稿**（自由输入 / 已勾选项），按 项目 × ask id 活在组件外（2026-09-12 Ethan 直改㉘）。
 *
 * 起因：loading 窗口里两端把整片 ask 卡藏起来（`askCardsHidden`，2026-09-09）——藏 = 卡组件卸载，
 * 卡里 `useState` 的自由输入 / 勾选当场销毁；同步一结束卡回来了，人填了一半的内容却没了，
 * 每次网络抖一下就得重填。ask 还挂着，草稿就该一直在。
 *
 * 形状：`projectId → askId → field → value`。字段名由卡自己定（plain / multi / gate 各用各的，别撞名——同一张 ask
 * 在 plain 卡与 multi 卡里 `picked` 的形状不同）。`get` 缺省时**按 init 建一条并记住**，于是 useSyncExternalStore
 * 的快照是稳定引用。清理只认服务端：`ask.done` 到达清那一张、**该项目的**快照到达修剪它不在场的（`stores.ts`；
 * 按项目修剪，切到别的项目不会把这边挂着的卡的草稿冲掉）；`answerAsk` **不清**——帧没送到卡还在，草稿也得在。
 * **刻意不落盘**：ask 本身也不跨刷新。
 */

import { useSyncExternalStore } from "react";

/** 卡的最小身份：草稿按它分桶。 */
export interface AskDraftKey {
  id: string;
  projectId: string;
}

const drafts = new Map<string, Map<string, Map<string, unknown>>>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function subscribeAskDrafts(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function bucket(ask: AskDraftKey): Map<string, unknown> {
  let byAsk = drafts.get(ask.projectId);
  if (!byAsk) {
    byAsk = new Map();
    drafts.set(ask.projectId, byAsk);
  }
  let fields = byAsk.get(ask.id);
  if (!fields) {
    fields = new Map();
    byAsk.set(ask.id, fields);
  }
  return fields;
}

/** 取某张卡某个字段的草稿；没有就按 `init` 建一条记住（不通知）—— 快照要稳定引用。 */
export function getAskDraft<T>(ask: AskDraftKey, field: string, init: () => T): T {
  const fields = bucket(ask);
  if (!fields.has(field)) fields.set(field, init());
  return fields.get(field) as T;
}

/** 写草稿（值或 updater）。 */
export function setAskDraft<T>(ask: AskDraftKey, field: string, next: T | ((prev: T) => T), init: () => T): void {
  const prev = getAskDraft(ask, field, init);
  const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
  bucket(ask).set(field, value);
  emit();
}

/** 一张卡了结（服务端 `ask.done` 只带 askId）⇒ 它的草稿整份丢（各项目桶里找）。 */
export function clearAskDraft(askId: string): void {
  let changed = false;
  for (const [projectId, byAsk] of drafts) {
    if (byAsk.delete(askId)) changed = true;
    if (byAsk.size === 0) drafts.delete(projectId);
  }
  if (changed) emit();
}

/** 某项目的快照到达：只留它还挂着的卡的草稿；别的项目的桶不动。 */
export function pruneAskDrafts(projectId: string, liveIds: Iterable<string>): void {
  const byAsk = drafts.get(projectId);
  if (!byAsk) return;
  const live = new Set(liveIds);
  let changed = false;
  for (const id of [...byAsk.keys()]) {
    if (!live.has(id)) {
      byAsk.delete(id);
      changed = true;
    }
  }
  if (byAsk.size === 0) drafts.delete(projectId);
  if (changed) emit();
}

/** 仅供守卫：有草稿的卡数（跨项目）。 */
export function askDraftCount(): number {
  let n = 0;
  for (const byAsk of drafts.values()) n += byAsk.size;
  return n;
}

/** 身份清场（AUDIT e643a641，与 upload-queue 的 `resetUploads` 同一处被 `clearLocalIdentity()` 调）：草稿是模块级状态，
 *  A 在某张仍挂着的 ask 里打了半句就登出，B 在同一设备登录、同一 ask 仍 pending ⇒ 不清的话 B 的卡里带着 A 的半句。守卫也用它复位。 */
export function resetAskDrafts(): void {
  drafts.clear();
  emit();
}

/**
 * 卡里替代 `useState` 的钩子：`[value, set]`，值按 (projectId, askId, field) 活在模块里 —— 卡被藏起来（卸载）再回来，
 * 填了一半的内容原样在。`init` 只在第一次建条目时调用。
 */
export function useAskDraft<T>(ask: AskDraftKey, field: string, init: () => T): [T, (next: T | ((prev: T) => T)) => void] {
  const get = () => getAskDraft(ask, field, init);
  const value = useSyncExternalStore(subscribeAskDrafts, get, get);
  return [value, (next) => setAskDraft(ask, field, next, init)];
}
