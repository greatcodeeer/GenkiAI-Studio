import { useSyncExternalStore } from "react";
import { useAuthStore } from "@genkiai-studio/shared";
import { create } from "zustand";

/** 单工作面那一档，与 CSS 的 `@media (max-width: 900px)` 同一个断点。 */
const COMPACT_QUERY = "(max-width: 900px)";
export function isCompactLayout(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(COMPACT_QUERY).matches;
}
function subscribeCompact(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(COMPACT_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}
export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribeCompact, isCompactLayout, () => false);
}

/**
 * 2026-11-27 Ethan · ≤900px 单工作面：聊天卡与右栏二选一，不画 Work / Workspace 那一行（小屏有节制地显示）。
 * 进右栏 = 聊天标题行右端的右栏键，回聊天 = 右栏顶行左端的返回键；通知 / 深链要去右栏时 StudioView 同样经这里切过去。
 */
export const useCompactWorkspace = create<{ visible: boolean }>(() => ({ visible: false }));
export function setCompactWorkspace(visible: boolean) {
  if (useCompactWorkspace.getState().visible !== visible) useCompactWorkspace.setState({ visible });
}

export type WorkspaceTab = "issue" | "library" | "settings";
/** T258 · "notepad" 排在最前（Ethan：放在第一 tab 的位置），但**落地页仍是 feature** ——
 *  新增一个 tab 不该把所有老用户的默认落点挪走。 */
export type IssueTab = "notepad" | "feature" | "bug" | "review";
export type ReviewTab = "steps" | "changes" | "history" | "code";
export type WorkspaceDestination = "chat" | "issue" | "settings" | "history" | "preview" | "tasks";
export interface WorkspaceSelection { tab: WorkspaceTab; issue: IssueTab; review: ReviewTab }

/** View intent waits for the notification's actual project, including cold-start hydration. */
export const useWorkspaceRequest = create<{ request: { projectId: string | null; destination: WorkspaceDestination } | null }>(() => ({ request: null }));
export function requestWorkspaceNavigation(destination: WorkspaceDestination, projectId: string | null = null) {
  useWorkspaceRequest.setState({ request: { projectId, destination } });
}

/** T350 · 任务面打开后要滚到并高亮的那一行（通知点开时带来的 Logs 行 id）。SchedPanel 找到这一行后清掉；找不到（已滚出 72 小时窗口）也清掉。 */
export const useTaskFocus = create<{ focus: { projectId: string; row: string } | null }>(() => ({ focus: null }));
export function requestTaskFocus(projectId: string, row: string) {
  useTaskFocus.setState({ focus: { projectId, row } });
}

export function readWorkspaceSelection(scope: string, projectId: string | null): WorkspaceSelection {
  const fallback: WorkspaceSelection = { tab: "issue", issue: "feature", review: "steps" };
  try {
    const raw = localStorage.getItem(`genkiai.workspace.${scope}`);
    if (raw) {
      const value = JSON.parse(raw);
      return {
        tab: ["issue", "library", "settings"].includes(value?.tab) ? value.tab : fallback.tab,
        issue: ["notepad", "feature", "bug", "review"].includes(value?.issue) ? value.issue : fallback.issue,
        review: ["steps", "changes", "history", "code"].includes(value?.review) ? value.review : fallback.review,
      };
    }
    // Migrate the former per-project tabs without reviving a hidden display mode.
    if (projectId) {
      const old = localStorage.getItem(`genkiai.panelTab.${projectId}`);
      if (old === "status") fallback.tab = "settings";
      if (old === "library") fallback.tab = "library";
      if (old === "steps" || old === "changes" || old === "history") {
        fallback.issue = "review";
        fallback.review = old;
      } else if (localStorage.getItem(`genkiai.issueType.${projectId}`) === "bug") fallback.issue = "bug";
    }
  } catch { /* Storage can be unavailable or contain an older malformed value. */ }
  return fallback;
}

export function saveWorkspaceSelection(scope: string, value: WorkspaceSelection) {
  try { localStorage.setItem(`genkiai.workspace.${scope}`, JSON.stringify(value)); } catch { /* In-memory navigation remains available. */ }
}

// A notification waiting for one identity must not open a view in the next identity.
useAuthStore.subscribe((state, previous) => {
  if (previous.token && (state.token !== previous.token || state.serverUrl !== previous.serverUrl)) {
    useWorkspaceRequest.setState({ request: null });
    useTaskFocus.setState({ focus: null });
    setCompactWorkspace(false);
  }
});
