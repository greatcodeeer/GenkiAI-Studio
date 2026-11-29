import type { ProjectModelSettings, ProjectSettings, ServerMeta } from "./types.js";
import { DEFAULT_DEV_MODEL, DEFAULT_CHAT_MODEL, DEFAULT_DESIGN_MODEL, DEFAULT_REVIEW_MODEL, DEFAULT_SUBAGENT_CLAUDE_MODEL, DEFAULT_SUBAGENT_CODEX_MODEL, effortForModel, MODEL_CATALOG, type ModelOption } from "./models.js";
import { normalizeEffortSetting } from "./effort.js";

export const PROJECT_MODEL_ROLES = [
  { id: "design", label: "Design", model: "designModel", effort: "designEffort", defaultModel: "defaultDesignModel", defaultEffort: "defaultDesignEffort" },
  { id: "dev", label: "Dev", model: "model", effort: "effort", defaultModel: "defaultModel", defaultEffort: "defaultEffort" },
  // 休眠角色（2026-10-13 Chat 并入 Dev）：面板不显示，没有席位读；留给旧客户端与已存数据
  { id: "chat", label: "Chat", model: "chatModel", effort: "chatEffort", defaultModel: "defaultChatModel", defaultEffort: "defaultChatEffort" },
  { id: "review", label: "Review", model: "reviewModel", effort: "reviewEffort", defaultModel: "defaultReviewModel", defaultEffort: "defaultReviewEffort" },
] as const;
export type ProjectModelRole = typeof PROJECT_MODEL_ROLES[number];
/** Subagent minimum (Ethan 2026-10-05): the weakest model a seat may give a subagent it starts, one row per provider. Model only —
 *  the Agent tool takes no effort. Seats read it as prompt guidance (server `subagentFloorSection`). Nothing enforces it at spawn time. */
export const SUBAGENT_FLOOR_ROLES = [
  { id: "subagentClaude", label: "Claude", provider: "claude", model: "subagentClaudeModel", defaultModel: "defaultSubagentClaudeModel" },
  { id: "subagentCodex", label: "Codex", provider: "codex", model: "subagentCodexModel", defaultModel: "defaultSubagentCodexModel" },
] as const;
export type SubagentFloorRole = typeof SUBAGENT_FLOOR_ROLES[number];
/** Name of a floor row in notices and accessible labels ("Claude subagent minimum", not a bare "Claude"). */
export function subagentFloorTitle(role: SubagentFloorRole): string {
  return `${role.label} subagent minimum`;
}
export function subagentFloorModel(draft: ProjectModelSettings, defaults: ProjectSettings, role: SubagentFloorRole): string {
  return draft[role.model] || defaults[role.defaultModel];
}
/** Picking the default stores NULL, so the row keeps following it (same rule as `pickProjectRole`). */
export function pickSubagentFloor(draft: ProjectModelSettings, defaults: ProjectSettings, role: SubagentFloorRole, value: string): ProjectModelSettings {
  return { ...draft, [role.model]: value === defaults[role.defaultModel] ? null : value };
}
export const EMPTY_MODEL_SETTINGS: ProjectModelSettings = { model: null, effort: null, designModel: null, designEffort: null, chatModel: null, chatEffort: null, reviewModel: null, reviewEffort: null,
  subagentClaudeModel: null, subagentCodexModel: null };
export function defaultProjectSettings(meta?: ServerMeta | null): ProjectSettings {
  return { ...EMPTY_MODEL_SETTINGS,
    defaultModel: meta?.defaultModel ?? DEFAULT_DEV_MODEL, defaultEffort: normalizeEffortSetting(meta?.defaultEffort) || "high",
    defaultDesignModel: meta?.planModel ?? DEFAULT_DESIGN_MODEL, defaultDesignEffort: normalizeEffortSetting(meta?.planEffort) || "xhigh",
    defaultChatModel: meta?.chatModel ?? DEFAULT_CHAT_MODEL, defaultChatEffort: normalizeEffortSetting(meta?.chatEffort) || "xhigh",
    defaultReviewModel: meta?.reviewModel ?? DEFAULT_REVIEW_MODEL, defaultReviewEffort: normalizeEffortSetting(meta?.reviewEffort) || "high",
    defaultSubagentClaudeModel: DEFAULT_SUBAGENT_CLAUDE_MODEL, defaultSubagentCodexModel: DEFAULT_SUBAGENT_CODEX_MODEL,
  };
}
export function modelSettingsOf(settings: Partial<ProjectModelSettings>): ProjectModelSettings {
  return Object.fromEntries(Object.keys(EMPTY_MODEL_SETTINGS).map((key) => [key, settings[key as keyof ProjectModelSettings] ?? null])) as unknown as ProjectModelSettings;
}
export function projectRoleValue(draft: ProjectModelSettings, defaults: ProjectSettings, role: ProjectModelRole, catalog: readonly ModelOption[] = MODEL_CATALOG) {
  const model = draft[role.model] || defaults[role.defaultModel];
  const effort = effortForModel(model, normalizeEffortSetting(draft[role.effort] || defaults[role.defaultEffort]), catalog);
  return { model, effort };
}
export function pickProjectRole(draft: ProjectModelSettings, defaults: ProjectSettings, role: ProjectModelRole, field: "model" | "effort", value: string, catalog: readonly ModelOption[] = MODEL_CATALOG): ProjectModelSettings {
  const key = role[field];
  const fallback = field === "model" ? defaults[role.defaultModel] : effortForModel(draft[role.model] || defaults[role.defaultModel], normalizeEffortSetting(defaults[role.defaultEffort]), catalog);
  const next = { ...draft, [key]: value === fallback ? null : value };
  if (field === "model" && next[role.effort]) {
    const selected = projectRoleValue(next, defaults, role, catalog);
    next[role.effort] = selected.effort === effortForModel(selected.model, normalizeEffortSetting(defaults[role.defaultEffort]), catalog) ? null : selected.effort;
  }
  return next;
}
export function projectModelsDirty(draft: ProjectModelSettings, baseline: ProjectSettings, catalog: readonly ModelOption[] = MODEL_CATALOG): boolean {
  return PROJECT_MODEL_ROLES.some((role) => {
    const current = projectRoleValue(draft, baseline, role, catalog);
    const original = projectRoleValue(modelSettingsOf(baseline), baseline, role, catalog);
    return current.model !== original.model || current.effort !== original.effort;
  }) || SUBAGENT_FLOOR_ROLES.some((role) => subagentFloorModel(draft, baseline, role) !== subagentFloorModel(modelSettingsOf(baseline), baseline, role));
}
