import { useEffect } from "react";
import { create } from "zustand";
import { api, registerLibraryResetHook, useAuthStore, useConnectionStore, useProjectsStore } from "./stores.js";
import type { LibraryTreeView } from "./types.js";

const useCodeStore = create<{ projectId: string | null; tree: LibraryTreeView | null; error: string | null }>(() => ({ projectId: null, tree: null, error: null }));
let request = 0;
registerLibraryResetHook(() => {
  request++;
  useCodeStore.setState({ projectId: null, tree: null, error: null });
});

export async function refreshProjectCode(projectId: string): Promise<void> {
  const projects = useProjectsStore.getState();
  // Covers pull-to-refresh too: old callbacks cannot read before the new identity is ready.
  if (!useAuthStore.getState().token || !useConnectionStore.getState().ready ||
      projects.activeId !== projectId || !projects.projects.some((p) => p.id === projectId)) return;
  const seq = ++request;
  useCodeStore.setState((s) => ({ projectId, tree: s.projectId === projectId ? s.tree : null, error: null }));
  try {
    const tree = await api.projectCodeTree(projectId);
    if (seq === request) useCodeStore.setState({ tree, error: null });
  } catch (err) {
    if (seq === request) useCodeStore.setState({ error: err instanceof Error ? err.message : "Couldn't read project files" });
  }
}

/** No project/Assistant selected: no request. Responses from old projects/identities never apply. */
export function useProjectCode(active = true) {
  const projectId = useProjectsStore((s) => s.projects.some((p) => p.id === s.activeId) ? s.activeId : null);
  const server = useAuthStore((s) => s.serverUrl);
  const token = useAuthStore((s) => s.token);
  const ready = useConnectionStore((s) => s.ready);
  const state = useCodeStore();
  useEffect(() => {
    if (!active || !projectId || !token || !ready) return;
    void refreshProjectCode(projectId);
    return () => { request++; };
  }, [active, projectId, server, token, ready]);
  return {
    projectId,
    tree: state.projectId === projectId ? state.tree : null,
    error: state.projectId === projectId ? state.error : null,
    refresh: () => projectId ? refreshProjectCode(projectId) : Promise.resolve(),
  };
}
