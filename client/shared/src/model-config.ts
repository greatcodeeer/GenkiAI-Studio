/**
 * Space-level model configuration (Ethan 2026-09-22): the administrator edits, per provider, the **model list** and
 * the **effort list** that every project's settings offer, and may add up to `CUSTOM_ENDPOINT_MAX` **custom endpoints**
 * (2026-09-22 pm, Ethan: "I want two") — each an Anthropic-compatible base URL with its own name, optional key and
 * model / effort lists. They all share the logical provider `custom`: the engine keeps treating model + effort as the
 * only dynamic parameters — a custom model is simply an extra catalog entry whose transport is the Claude CLI pointed
 * at *its* endpoint (`ANTHROPIC_BASE_URL`, looked up by model id), so nothing downstream learns a new knob.
 *
 * Pure helpers live here (shared by the server store, both clients and smokes); persistence and secrets stay on the
 * server (`client/server/src/model-config.ts`). The shipped `model-catalog.json` remains the baseline: a provider whose
 * list was never edited follows it, and role defaults keep coming from it.
 */
import { MODEL_CATALOG, MODEL_PROVIDERS, type ModelOption, type ModelProvider } from "./models.js";

// `MODEL_PROVIDERS`（claude / codex / gemini / custom 穷举）自 audit @ 2deeb563 F1 起声明在 models.ts（db.ts 的 kv 清理与 New Chat 都读它）；这里只用，不再另声明。
/** Providers whose lists come from the shipped catalog when unedited. */
export const CATALOG_PROVIDERS = ["claude", "codex", "gemini"] as const;
export type CatalogProvider = (typeof CATALOG_PROVIDERS)[number];

/** Effort tiers the page offers as toggles. claude = the Claude CLI `--effort` enum (low…max); codex = the app-server's
 *  reasoning levels (the catalog's union); gemini = the Antigravity CLI's thought levels (the catalog's union: a model
 *  may carry fewer, Gemini 4 Carbon has no `xhigh`).
 *  A **custom** endpoint has no toggle row (2026-09-22 night, Ethan: "the effort
 *  here should all be typed by hand — different models take none or other values"): its list is free text, one value at
 *  a time (`CUSTOM_EFFORT_PATTERN`, at most `CUSTOM_EFFORT_MAX`), stored verbatim in typed order, may be **empty**
 *  (= the seats send no `--effort`; 2026-09-22 pm), and each value reaches the Claude CLI verbatim as `--effort <value>`.
 *  Caveat the page repeats: CLI 2.1.278 itself only honours low/medium/high/xhigh/max (+ aliases `med`, `ultracode`) and
 *  *ignores* anything else with a stderr warning, running at its default — a value such as `none` only takes effect once
 *  the CLI in use accepts it; the Space does not second-guess the administrator. */
export const EFFORT_CHOICES: Record<ModelProvider, readonly string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max", "ultra"],
  gemini: ["low", "medium", "high", "xhigh"],
  custom: [],
};
/** A typed custom effort value: letters, digits, `.` `_` `-`; no leading `-` (the settings' `-N` shorthand must not collide); 1–32 chars. */
export const CUSTOM_EFFORT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
/** Typed effort values per custom endpoint. */
export const CUSTOM_EFFORT_MAX = 12;

/** Model ids are passed verbatim to `--model` / `-m`: letters, digits and the punctuation vendors actually use. */
export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
export const MODEL_LABEL_MAX = 60;
/** Custom endpoints per Space: each is a card on the page and a namespace of `--model` ids (ids stay unique Space-wide). */
export const CUSTOM_ENDPOINT_MAX = 8;
export const CUSTOM_NAME_MAX = 40;
/** Endpoint ids are minted by the server (`c-` + 8 hex); the page echoes them back so a stored key stays attached to its endpoint. */
export const CUSTOM_ID_PATTERN = /^c-[a-f0-9]{8}$/;

export interface ModelListEntry {
  id: string;
  label: string;
  /** Custom endpoints only: the model's real context window in tokens (vLLM `max_model_len`), read from the
   *  endpoint's `/v1/models`. Fed to the Claude CLI as `CLAUDE_CODE_MAX_CONTEXT_TOKENS` so auto-compact uses the
   *  true window instead of the CLI's 200K default for a model it does not recognise (otherwise a 1M model is
   *  compacted at 200K and trips "Autocompact is thrashing"). Absent = unknown ⇒ CLI default. */
  window?: number;
}
/** Upper bound for a custom model's declared context window (sanity clamp on `max_model_len`). */
export const CUSTOM_WINDOW_MAX = 10_000_000;
/** A positive integer context window within bounds, or undefined. */
export function validModelWindow(n: unknown): number | undefined {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= CUSTOM_WINDOW_MAX ? n : undefined;
}
export interface ProviderModelConfig {
  models: ModelListEntry[];
  efforts: string[];
}
/** One custom endpoint as stored (minus its secret): the shape `mergeModelCatalog` and the transport lookup read. */
export interface StoredCustomEndpoint extends ProviderModelConfig {
  /** Server-minted id (`CUSTOM_ID_PATTERN`). */
  id: string;
  /** Display name (card title); defaults to "Custom N" when left blank. */
  name: string;
  /** Anthropic-compatible base URL (`ANTHROPIC_BASE_URL`). Never empty once stored. */
  endpoint: string;
}
/** What the page sees per endpoint. The key itself never leaves the server. */
export interface CustomEndpointConfig extends StoredCustomEndpoint {
  hasKey: boolean;
}
/** What the page writes back per endpoint. `id` absent = new endpoint (the server mints one);
 *  `apiKey`: absent / "" = keep the stored key, null = clear it, string = replace it. */
export interface CustomEndpointInput extends ProviderModelConfig {
  id?: string;
  name: string;
  endpoint: string;
  apiKey?: string | null;
}
/** A stored entry assigned to a different built-in provider by the current release. */
export interface ModelProviderCorrection {
  id: string;
  from: CatalogProvider;
  to: CatalogProvider;
}

/** The administrator's Assistant choice as the page reads it. `custom: false` = following the release default
 *  (`model` / `effort` are then what the release default resolves to). */
export interface AssistantModelSetting {
  model: string;
  /** "" when the model has no effort tiers. */
  effort: string;
  custom: boolean;
}
/** What the page writes back for the Assistant: a model from `modelsFor("staff")` of the live catalog and one of its efforts. */
export interface AssistantModelInput {
  model: string;
  effort: string;
}

/** What the Space configuration page reads. */
export interface SpaceModelConfigView {
  claude: ProviderModelConfig;
  codex: ProviderModelConfig;
  /** The Gemini model list and effort list, edited like the Codex ones. */
  gemini: ProviderModelConfig;
  customs: CustomEndpointConfig[];
  /** Shipped-catalog lists (the page shows a "Catalog" tag while a provider still matches them; no Reset button since 2026-09-22 pm). */
  defaults: Record<CatalogProvider, ProviderModelConfig>;
  /** Ids the instance runs by default (catalog role defaults + this Studio's env defaults): always offered, cannot be removed. */
  pinned: string[];
  /** Custom model ids the live catalog hides because a shipped Claude / Codex entry now carries the same id (a catalog
   *  upgrade after the endpoint was saved; a save itself refuses duplicates). They route to Claude / Codex, never to the
   *  endpoint (`transportEnv`), so the page flags them: rename or remove (review#2 @ ee8d3214 nit). */
  shadowed: string[];
  providerCorrections?: ModelProviderCorrection[];
  effortChoices: Record<ModelProvider, readonly string[]>;
  /** The model and effort every Assistant runs. */
  assistant: AssistantModelSetting;
  updatedAt: number | null;
}
/** What the page writes back — the whole list of custom endpoints replaces the stored one (absent = leave it alone).
 *  `gemini` and `assistant` are optional: absent = leave the stored value alone (a client that predates them sends
 *  neither); `assistant: null` = follow the release default. A client that knows no Gemini tiers sends
 *  `gemini.efforts: []`, which means the shipped tiers (`providerEfforts`). */
export interface SpaceModelConfigInput {
  claude: ProviderModelConfig;
  codex: ProviderModelConfig;
  gemini?: ProviderModelConfig;
  customs: CustomEndpointInput[];
  assistant?: AssistantModelInput | null;
}
/** The server's stored shape minus the secrets (each endpoint's apiKey lives beside it, server-only). `null` = follow the catalog.
 *  A Gemini list may be stored with `efforts: []`: it follows the shipped tiers (`providerEfforts`). */
export interface StoredProviderLists {
  claude: ProviderModelConfig | null;
  codex: ProviderModelConfig | null;
  gemini: ProviderModelConfig | null;
  customs: StoredCustomEndpoint[];
}
/** The card's "Test" button (2026-09-22 pm): the server probes the endpoint the way the Claude CLI would reach it.
 *  `apiKey`: string = use this (unsaved) key, null = no key, absent = the key stored for `id` (if any);
 *  `model`: probe `POST <endpoint>/v1/messages` with it (`max_tokens: 1`); absent = `GET <endpoint>/v1/models`. */
export interface CustomEndpointTestInput {
  id?: string;
  endpoint: string;
  apiKey?: string | null;
  model?: string | null;
}
/** Probe outcome. `ok:false` is a *result*, not an HTTP error (only a malformed endpoint is a 400). `detail` never carries the key. */
export interface CustomEndpointTestResult {
  ok: boolean;
  /** HTTP status of the endpoint's answer; null = no answer (DNS / connect / TLS / timeout). */
  status: number | null;
  ms: number;
  probe: "messages" | "models";
  url: string;
  detail: string;
}

/** Canonical effort order for a provider: the choices' order, unknown tiers dropped. `custom` has no choices — its
 *  typed values are kept verbatim (trimmed, de-duplicated, typed order); whether each is acceptable is `customEffortError`. */
export function orderEfforts(provider: ModelProvider, efforts: readonly string[]): string[] {
  if (provider === "custom") return [...new Set(efforts.map((e) => e.trim()).filter(Boolean))];
  const wanted = new Set(efforts);
  return EFFORT_CHOICES[provider].filter((e) => wanted.has(e));
}

/** Why a typed custom effort value is refused, or null when it fits `CUSTOM_EFFORT_PATTERN`. */
export function customEffortError(raw: string): string | null {
  const s = raw.trim();
  if (!s) return "Effort value is empty.";
  return CUSTOM_EFFORT_PATTERN.test(s) ? null : "Effort values use letters, digits and . _ - only (up to 32 characters, no leading -).";
}

/** The shipped catalog's lists for a provider (model order preserved; efforts = union in canonical order). */
export function catalogProviderConfig(provider: CatalogProvider, base: readonly ModelOption[] = MODEL_CATALOG): ProviderModelConfig {
  const models = base.filter((m) => m.provider === provider);
  return {
    models: models.map((m) => ({ id: m.id, label: m.label })),
    efforts: orderEfforts(provider, models.flatMap((m) => [...m.efforts])),
  };
}

/** The effort list a configured provider list runs with: its own tiers in canonical order. A list without a known tier
 *  follows the shipped tiers of the provider. That is how a Gemini list stored as `efforts: []` reads: "follow the
 *  catalog", never "no tiers". The live catalog (`mergeModelCatalog`) reads a stored list through this function. */
export function providerEfforts(provider: CatalogProvider, cfg: Pick<ProviderModelConfig, "efforts">, base: readonly ModelOption[] = MODEL_CATALOG): string[] {
  const own = orderEfforts(provider, cfg.efforts);
  return own.length ? own : catalogProviderConfig(provider, base).efforts;
}

/** Ids that must stay offered: catalog role defaults plus whatever this instance's env defaults point at. */
export function pinnedModelIds(instanceDefaults: readonly string[] = [], base: readonly ModelOption[] = MODEL_CATALOG): string[] {
  const out = new Set<string>();
  for (const m of base) if (m.defaultFor?.length) out.add(m.id);
  for (const id of instanceDefaults) if (id) out.add(id);
  return [...out];
}

/** Same lists ⇒ the provider follows the catalog (stored as null, so a catalog upgrade still reaches it). */
export function sameProviderConfig(a: ProviderModelConfig, b: ProviderModelConfig): boolean {
  return a.models.length === b.models.length && a.models.every((m, i) => m.id === b.models[i]?.id && m.label === b.models[i]?.label) && a.efforts.join(",") === b.efforts.join(",");
}

/** Whether a custom endpoint is usable: a base URL and at least one model. */
export function customEnabled(custom: { endpoint: string; models: readonly ModelListEntry[] } | null | undefined): boolean {
  return !!custom && custom.endpoint.trim() !== "" && custom.models.length > 0;
}

/** The (enabled) custom endpoint that lists `model`, or null — the transport lookup (`ANTHROPIC_BASE_URL` per model). */
export function customEndpointFor<T extends { endpoint: string; models: readonly ModelListEntry[] }>(customs: readonly T[] | null | undefined, model: string): T | null {
  return customs?.find((c) => customEnabled(c) && c.models.some((m) => m.id === model)) ?? null;
}

/**
 * The live catalog = shipped catalog ⊕ this configuration. Per provider the configured list wins (labels and
 * `defaultFor` are taken from the shipped entry when the id is known); pinned ids are re-added if a list dropped
 * them (the server rejects such a save, this is the belt to that suspender). A configured list's efforts (`providerEfforts`:
 * a list without tiers takes the shipped ones) go to each model; a shipped Gemini model keeps only the ones it has itself. Custom models come last, endpoint
 * by endpoint (each endpoint's own effort list; an id already taken by an earlier provider / endpoint is skipped).
 */
export function mergeModelCatalog(config: Partial<StoredProviderLists> | null | undefined, base: readonly ModelOption[] = MODEL_CATALOG, pinned: readonly string[] = pinnedModelIds([], base)): ModelOption[] {
  const out: ModelOption[] = [];
  for (const provider of CATALOG_PROVIDERS) {
    const shipped = base.filter((m) => m.provider === provider);
    const cfg = config?.[provider] ?? null;
    if (!cfg) {
      out.push(...shipped);
      continue;
    }
    const efforts = providerEfforts(provider, cfg, base);
    const seen = new Set<string>();
    for (const entry of [...cfg.models, ...shipped.filter((m) => pinned.includes(m.id))]) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const known = shipped.find((m) => m.id === entry.id);
      // A shipped Gemini model keeps only the configured tiers it has itself: its shipped tiers are what the Antigravity CLI offers
      // for it (Gemini 4 Carbon has no xhigh). An id the shipped catalog does not know takes the provider-level list. Claude and
      // Codex models take the list as is (a shipped Claude entry's tiers may be only the Assistant pin, not a CLI limit).
      const own = provider === "gemini" && known ? efforts.filter((e) => known.efforts.includes(e)) : efforts;
      out.push({ id: entry.id, label: entry.label || known?.label || entry.id, provider, efforts: own, ...(known?.defaultFor?.length ? { defaultFor: known.defaultFor } : {}) });
    }
  }
  const taken = new Set(out.map((m) => m.id));
  for (const custom of config?.customs ?? []) {
    if (!customEnabled(custom)) continue;
    // 自建端点的 effort 名单 = 管理员手输的自由值（原样、按输入顺序；2026-09-22 夜），可以为空（空 = 不传 --effort）；不回落到任何预设排
    const efforts = orderEfforts("custom", custom.efforts);
    for (const entry of custom.models) {
      if (taken.has(entry.id)) continue;
      taken.add(entry.id);
      out.push({ id: entry.id, label: entry.label || entry.id, provider: "custom", efforts });
    }
  }
  return out;
}

/** Endpoint = absolute http(s) URL; anything else (a bare host, a path, a data: URL) is refused. */
export function customEndpointError(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return "Endpoint must be an absolute http(s) URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Endpoint must use http or https.";
  if (url.username || url.password) return "Put credentials in the API key field, not in the URL.";
  return null;
}

/** Normalise one model entry (trim, label fallback). Returns null when the id is empty. */
export function normalizeModelEntry(raw: { id?: unknown; label?: unknown } | string): ModelListEntry | null {
  const id = (typeof raw === "string" ? raw : typeof raw.id === "string" ? raw.id : "").trim();
  if (!id) return null;
  const label = (typeof raw === "string" ? "" : typeof raw.label === "string" ? raw.label : "").trim().slice(0, MODEL_LABEL_MAX);
  // window 不从这里（页面输入）接：它是服务端自探的服务器侧元数据（`refreshCustomWindows`），页面回传的值一律不信
  // （review#7 F3：设置页把整份 model 对象连 window 一起回传，改了端点 URL 也会把旧窗口带回来）。存盘的 window 经 config
  // 原样读回（`upgradeStored` 直接取 `raw.models`），保存时由服务端按端点身份沿用，见 server `model-config.ts` 的 save。
  return { id, label: label || id };
}
