/**
 * T350 · 任务 Logs 行内回复的草稿：按「房间 × 行」存，关掉输入层再打开同一行内容还在，发送成功后清掉。
 * 内存 + sessionStorage（本标签页刷新不丢；与 composer-draft.ts 同一种存法）。换了账号或换了 Space ⇒ 整份作废。
 */
import { useAuthStore } from "@genkiai-studio/shared";

const KEY = "genkiai.taskReplyDrafts";
let drafts: Map<string, string> | null = null;
let scopeTag = "";

function scopeNow(): string {
  const st = useAuthStore.getState();
  return `${st.serverUrl ?? ""}|${st.user?.id ?? ""}`;
}

function load(): Map<string, string> {
  const tag = scopeNow();
  if (drafts && scopeTag === tag) return drafts;
  scopeTag = tag;
  drafts = new Map();
  try {
    const raw = typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as { s?: string; d?: Record<string, unknown> }) : null;
    if (parsed?.s === tag && parsed.d) for (const [k, v] of Object.entries(parsed.d)) if (typeof v === "string" && v) drafts.set(k, v);
  } catch {
    // 存储不可用或内容坏了：只留内存
  }
  return drafts;
}

function save(map: Map<string, string>): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (map.size === 0) sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, JSON.stringify({ s: scopeTag, d: Object.fromEntries(map) }));
  } catch {
    // 被禁就只留内存
  }
}

const keyOf = (projectId: string, row: string): string => `${projectId}\n${row}`;

export function getTaskReplyDraft(projectId: string, row: string): string {
  return load().get(keyOf(projectId, row)) ?? "";
}

export function setTaskReplyDraft(projectId: string, row: string, text: string): void {
  const map = load();
  if (text) map.set(keyOf(projectId, row), text);
  else map.delete(keyOf(projectId, row));
  save(map);
}
