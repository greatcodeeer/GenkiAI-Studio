/** Shipped model catalog shared by HTTP validation, both clients and the source-only review CLI.
 * model-catalog.json is the shipped baseline only: since 2026-09-22 the catalog a Space actually serves is
 * shipped ⊕ the admin's Model configuration (trimmed claude/codex/gemini lists + up to 8 custom endpoints) — see
 * model-config.ts on both sides. Servers read `currentCatalog()` at runtime, never MODEL_CATALOG directly.
 * ServerMeta refreshes installed clients' choices. Role filters (`modelsFor`): Assistant is Claude-only, a subagent
 * minimum lists its own provider, every other role offers the whole list.
 */
import catalog from "./model-catalog.json" with { type: "json" };

/** `custom` (2026-09-22) = the Space's own Anthropic-compatible endpoints (one logical provider, several base URLs — see model-config.ts); driven through the Claude CLI, the base URL looked up per model id.
 *  `gemini` = the Antigravity CLI (binary `agy`) on the bound Google account. Its models carry effort tiers like the others. */
export type ModelProvider = "claude" | "codex" | "gemini" | "custom";
/** Every logical provider a project may pin — the exhaustive list for provider-keyed kv (`cli-session:<p>:<pid>` / `ctx:<p>:<pid>`);
 *  New Chat and project deletion clear those keys by walking this list (audit @ 2deeb563 F1). */
export const MODEL_PROVIDERS: readonly ModelProvider[] = ["claude", "codex", "gemini", "custom"];
/** Retired shipped ids → their successor (Claude Opus 5 → Opus 5.5; Claude Fable 5 → 5.1 → 5.2; Codex Sol 5.6 → 6 → 6.1 → 6.2; Codex Astra 6 → 6.2;
 *  Gemini 3.1 Pro → Gemini 4 Carbon; Gemini 3.5 Flash → Gemini 4 Hydrogen). The server
 *  reads this at boot so a project / Assistant pin and an *edited* Model-configuration list follow the successor in place instead of
 *  silently falling back to the role default the moment the old id leaves the whitelist. The write paths read it too
 *  (`parseProjectSettings`, `StaffManager.checkModel`): a client that still carries the old catalog (Ethan 2026-11-10, Fable 5.1 → 5.2)
 *  may keep sending the retired id, and the server stores the successor instead of answering 400.
 *  Every reader follows ONE hop, so every value is a live shipped id: a new generation re-points the older entries too. */
export const RETIRED_MODEL_IDS: Readonly<Record<string, string>> = { "claude-opus-5": "claude-opus-5-5", "claude-fable-5": "claude-fable-5-2", "claude-fable-5-1": "claude-fable-5-2", "gpt-5.6-sol": "gpt-6.2-sol", "gpt-6-sol": "gpt-6.2-sol", "gpt-6.1-sol": "gpt-6.2-sol", "gpt-6-astra": "gpt-6.2-astra", "gemini-3.1-pro-preview": "gemini-4-carbon", "gemini-3.5-flash": "gemini-4-hydrogen" };
/** The live id for a model id a client sent: a retired id becomes its successor, anything else is returned as is.
 *  `live` = the catalog the id is read against (shipped ⊕ Model configuration). An id that catalog lists is never followed:
 *  a custom endpoint may list a model under a retired shipped id (`gemini-3.5-flash`), and that is its own model. */
export function followRetiredModelId(id: string, live?: readonly Pick<ModelOption, "id">[] | ReadonlySet<string>): string {
  if (!Object.hasOwn(RETIRED_MODEL_IDS, id)) return id;
  if (live && (live instanceof Set ? live.has(id) : (live as readonly Pick<ModelOption, "id">[]).some((m) => m.id === id))) return id;
  return RETIRED_MODEL_IDS[id]!;
}
/** `followRetiredModelId` for one role: a retired id is kept only when the role's own list on the live catalog
 *  (`modelsFor(role, live)`) contains it (a custom endpoint that lists it, on a role that admits custom models); for any other
 *  role the successor applies (the Assistant and the Claude subagent floor never keep a custom model named `claude-fable-5-1`). */
export function followRetiredModelIdFor(role: ModelRole, id: string, live: readonly ModelOption[]): string {
  return followRetiredModelId(id, modelsFor(role, live));
}
/** `subagentClaude` / `subagentCodex` (2026-10-05, Ethan): the project's minimum model for subagents a seat starts, one per provider. */
export type ModelRole = "design" | "dev" | "chat" | "review" | "staff" | "subagentClaude" | "subagentCodex";
export interface ModelOption {
  id: string;
  label: string;
  provider: ModelProvider;
  efforts: readonly string[];
  defaultFor?: readonly ModelRole[];
  /** Set by the server on the staff-default entry when the administrator chose the Assistant effort. Absent = `ASSISTANT_EFFORT`. */
  assistantEffort?: string;
}
export const MODEL_CATALOG: readonly ModelOption[] = catalog.models.map((m) => ({ ...m, defaultFor: (Object.entries(catalog.defaults) as [ModelRole, string][]).filter(([, id]) => id === m.id).map(([role]) => role) })) as ModelOption[];
/** The models a role offers. Assistants are Claude-only. A subagent minimum lists only its own provider's models.
 *  Every other role offers the whole list: Design, Dev, Chat and Review each take Claude, Codex, Gemini and custom
 *  endpoints (the review and bugfinder CLIs have a launcher per provider). */
export function modelsFor(role: ModelRole, models: readonly ModelOption[] = MODEL_CATALOG): readonly ModelOption[] {
  return models.filter((m) => role === "staff" || role === "subagentClaude" ? m.provider === "claude" : role === "subagentCodex" ? m.provider === "codex" : true);
}
/** Providers a Studio admits for the Review role (`ServerMeta.reviewProviders`). A Studio that does not send the field
 *  (the release before Review took the whole catalog) admits Claude and Codex only. */
export const LEGACY_REVIEW_PROVIDERS: readonly ModelProvider[] = ["claude", "codex"];
export function reviewProvidersOf(meta: { reviewProviders?: readonly ModelProvider[] } | null | undefined): readonly ModelProvider[] {
  return Array.isArray(meta?.reviewProviders) ? meta.reviewProviders : LEGACY_REVIEW_PROVIDERS;
}
/** The Review row's choices: the role list (`modelsFor("review")`) narrowed to the providers this Studio admits. */
export function reviewModelsFor(models: readonly ModelOption[], meta: { reviewProviders?: readonly ModelProvider[] } | null | undefined): readonly ModelOption[] {
  const providers = reviewProvidersOf(meta);
  return modelsFor("review", models).filter((m) => providers.includes(m.provider));
}
export const CLAUDE_MODELS = MODEL_CATALOG.filter((m) => m.provider === "claude");
export const CODEX_MODELS = MODEL_CATALOG.filter((m) => m.provider === "codex");
export const GEMINI_MODELS = MODEL_CATALOG.filter((m) => m.provider === "gemini");
export const DEV_MODELS = modelsFor("dev");
export const CHAT_MODELS = modelsFor("chat");
export const DESIGN_MODELS = modelsFor("design");
export const REVIEW_MODELS = modelsFor("review");
export const STAFF_MODELS = modelsFor("staff");
export const DEFAULT_DEV_MODEL = catalog.defaults.dev;
export const DEFAULT_CHAT_MODEL = catalog.defaults.chat;
export const DEFAULT_DESIGN_MODEL = catalog.defaults.design;
export const DEFAULT_REVIEW_MODEL = catalog.defaults.review;
export const DEFAULT_SUBAGENT_CLAUDE_MODEL = catalog.defaults.subagentClaude;
export const DEFAULT_SUBAGENT_CODEX_MODEL = catalog.defaults.subagentCodex;
export function modelIds(list: readonly ModelOption[]): string[] { return list.map((m) => m.id); }
export function modelLabel(id: string, list: readonly ModelOption[] = MODEL_CATALOG): string {
  return list.find((m) => m.id === id)?.label ?? id;
}
/** Every Assistant runs the staff default of the catalog it is given — no per-assistant choice, and a stored
 * `staffs.model` value is inert. The shipped catalog carries the release default; the live catalog a server serves
 * carries the administrator's Assistant setting when there is one (the server moves `defaultFor: ["staff"]` onto the
 * chosen model). The settings editors only display the pin (`assistantPinFor`). */
export function assistantModelFor(list: readonly ModelOption[] = STAFF_MODELS): string {
  const staff = modelsFor("staff", list);
  return staff.find((m) => m.defaultFor?.includes("staff"))?.id ?? staff[0]?.id ?? "";
}
/** Release default of the Assistant effort (Ethan 2026-09-17: high, not the instance `cfg.effort`). */
export const ASSISTANT_EFFORT = "high";
/** The Assistant effort for `list`. The staff-default entry's `assistantEffort` (the administrator's choice, set by the
 *  server) is one of that model's tiers in `list` and is kept runnable against them. Without it the release default
 *  applies: `ASSISTANT_EFFORT` is not a project tier, so it is resolved against the shipped tiers and holds when the
 *  administrator trimmed the model's list. */
export function assistantEffortFor(list: readonly ModelOption[] = MODEL_CATALOG): string {
  const model = assistantModelFor(list);
  const chosen = list.find((m) => m.id === model)?.assistantEffort;
  return chosen !== undefined ? effortForModel(model, chosen, list) : effortForModel(model, ASSISTANT_EFFORT, MODEL_CATALOG);
}
/** Editors read the model, label and effort from the same catalog (server meta once loaded). */
export function assistantPinFor(list: readonly ModelOption[] = MODEL_CATALOG): { model: string; label: string; effort: string } {
  const model = assistantModelFor(list);
  return { model, label: modelLabel(model, list), effort: assistantEffortFor(list) };
}
export function effortsFor(model: string, models: readonly ModelOption[] = MODEL_CATALOG): readonly string[] {
  return models.find((m) => m.id === model)?.efforts ?? [];
}
/** Inherited effort must remain runnable when switching providers or retiring a tier. */
export function effortForModel(model: string, value: string, models: readonly ModelOption[] = MODEL_CATALOG): string {
  const entry = models.find((m) => m.id === model);
  // 2026-09-22 pm · 自建端点的 effort 名单可以为空（管理员一档不勾；只有自建端点的 model 会没有档位）：目录认得这条 model 而它没有档位 ⇒ 空串 = 席位不传 --effort
  // （不是「无 effort」：CLI 2.1.278 不带 flag 照发它自己的默认 high，VERIFY 实测；audit @ edfc7a7a F4）。
  // 目录不认得的 id 仍原样透传 value（旧兜底不变）。
  if (entry && entry.efforts.length === 0) return "";
  const supported = entry?.efforts ?? [];
  return supported.includes(value) ? value : supported.includes("high") ? "high" : supported[0] ?? value;
}
export function effortLabel(value: string): string {
  return value === "xhigh" ? "X-High" : value.charAt(0).toUpperCase() + value.slice(1);
}
