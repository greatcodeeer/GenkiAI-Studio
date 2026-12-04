/**
 * 2026-09-22 · Space 级 **Model configuration** 的服务端那一半（Ethan：设置 → Space Configuration 下加 Model Configuration；
 * 2026-09-24 起 Space configuration 面整体删除，它成为自己的入口「Model configuration」（web 设置 Space 行的 Config；iOS 设置分组里 Switch Space 下面一行），路由族 `/api/space/models*`）。
 *
 * 管理员按 provider 编两张表 —— **model 列表**与 **effort 列表**；自建端点（provider `custom`）可有**多条**
 * （2026-09-22 下午 Ethan：「我想添加两个」；上限 `CUSTOM_ENDPOINT_MAX`），每条 = 名字 + **接口地址**（Anthropic
 * 兼容的 base URL）+ 可选 API key + 自己的 model / effort 名单。引擎侧动态参数仍只有 model + effort：自建模型就是
 * 目录里多出来的一行，传输走 Claude CLI + `ANTHROPIC_BASE_URL`（`transportEnv(model)` **按 model id 反查所属端点**），
 * 下游没人学新旋钮；model id 全 Space 唯一（两条端点不能都列同一个 id —— id 原样进 `--model`，没有别名层）。
 *
 * ## 落盘
 * `<dataDir>/model-config.json`（0600；每条端点的 API key 在同一份里，**对外只给 hasKey**）。version 2 = `customs[]`；
 * 旧 version 1（单条 `custom` + `customApiKey`）读入时迁成一条（id 现铸、名字 "Custom"），下次保存落成 v2。
 * 住 dataDir：在备份班次覆盖内、不并进全平台共用的 studio.secrets.json。合并后的目录（`{models, defaults}`，与
 * shared/model-catalog.json 同形）是席位要读的：review 席的 `skills/review/cli.mjs` 只认文件（`GENKIAI_MODEL_CATALOG_PATH`），
 * 改了名单它才看得见。1-8 起它不再落 `<dataDir>/model-catalog.json`（拆机之后 CLI 读不到 Studio 的数据目录）：这里只渲染
 *（`mergedCatalogJson`），席位 spawn 前随 `--settings` 一起经接入端写进席位自己的临时区（engine/seat-files.ts）。
 *
 * ## Gemini 名单与 Assistant 设置
 * `gemini`（Antigravity CLI 跑的 model 名单 + effort 名单，与 Codex 那张同形）与 `assistant`（管理员给所有 Assistant 选的 model + effort）是这份文件的
 * 两个**可缺席**的键，version 仍是 2：缺席 = 名单跟出厂目录 / Assistant 跟发布默认。不认识这两个键的旧版本照常读这份文件
 * （它只取自己认识的键）；它下一次写盘时这两个键不再写回，其余各段原样。
 * 存着的 Gemini 名单 `efforts: []`（不认识 Gemini 档位的版本写的）读作「跟出厂档位」（shared `providerEfforts`），不是「没有档位」。
 * Assistant 设置经**活目录**交给每个读者：`catalog()` 把 `defaultFor` 里的 `staff` 挪到选中的那条 model 上、并在它上面记
 * `assistantEffort`（`assistantModelFor(currentCatalog())` / `assistantEffortFor(currentCatalog())` 读的就是这两格）。选中的 model
 * 必须是活目录里的 staff 档（Claude 名单里的一条），它与选中的 effort 档都不能被之后的保存删掉（`pinned_model` / `pinned_effort`）。
 *
 * ## 谁读活目录
 * `currentCatalog()`：/api/meta 的 modelCatalog、项目设置校验（project-settings.ts）、启动迁移与 staff 白名单
 * （models.ts `modelWhitelist`）、provider 判定（`providerForModel`）。**必须早于 openDb 初始化**（studio.ts）：
 * 启动迁移按活目录判哪些覆写合法，先开库会把钉着自建模型的项目抹回默认。
 *
 * ## 钉住的 id
 * 目录角色默认 + 本实例 env 默认（cfg.model / planModel / chatModel / reviewModel）永远在名单里 —— 删掉它们
 * 会让「跟随默认」的项目指向一个不存在的档位；这里直接拒（`pinned_model`），页面也画成锁定。
 *
 * ## 自建端点的 effort 与「Test」（2026-09-22 pm / 夜）
 * 自建卡的 effort 名单是管理员**手输的自由值**（夜，Ethan：「不同模型可能 effort 是 none 或其他字段」）：每个值只校 `CUSTOM_EFFORT_PATTERN`
 * （`bad_effort`）、条数封顶 `CUSTOM_EFFORT_MAX`（`too_many_efforts`），原样按输入顺序存、原样进活目录、原样进席位的 `--effort <值>`，
 * 不按任何枚举过滤；**可以为空**：空 = 活目录该 model `efforts: []` ⇒ `effortForModel` 归成空串 ⇒ 席位不传 `--effort`（不是「无 effort」：
 * CLI 2.1.278 不带 flag 照发它自己的默认 high，VERIFY 实测；audit @ edfc7a7a F4）；
 * 不替管理员补 low/medium/high。CLI 2.1.278 自己只认 low…max（+ 别名 med / ultracode），枚举外的值它告警后按默认跑 —— 这是 CLI 的事，
 * 页面提示一句，服务端不替管理员猜。
 * 「Test」= `POST /api/space/models/test`（同一道管理员闸）：`testEndpoint` 用草稿里的地址 / 输入框里的 key（没输就用该 id 已存的）
 * / 第一条 model 走 `probeCustomEndpoint`，与 CLI 同一条路（`<base>/v1/messages`）探一次，不落盘。
 *
 * ## 计费段（2026-10-25 平台额度；2026-10-30 自节点 · 自有 Vercel key）
 * `billing.platform` 存这个 Space 唯一的 Vercel AI Gateway key：relay 开的（`kind` 缺省 = platform，赠额记在 grantedUsd）或
 * 自节点管理员在 `/admin` 自填的（`kind: "own"`，keyId `own`，grantedUsd 存 0，`setOwnKey` / `clearOwnKey`）。两种 key 走同一条传输
 *（transportEnv / codexTransport / seatSecrets）；`gatewayKey()` 不看 kind 也不看 mode，把 key 交给翻译（studio.ts 接线）。
 */
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP, type LookupFunction } from "node:net";
import { resolve } from "node:path";
import { Agent } from "undici";
import { ASSISTANT_EFFORT, MODEL_CATALOG, RETIRED_MODEL_IDS, assistantEffortFor, assistantModelFor, effortForModel, followRetiredModelIdFor, modelsFor, type ModelOption, type ModelProvider } from "@genkiai-studio/shared/models";
import {
  CATALOG_PROVIDERS,
  CUSTOM_ENDPOINT_MAX,
  CUSTOM_ID_PATTERN,
  CUSTOM_NAME_MAX,
  EFFORT_CHOICES,
  MODEL_ID_PATTERN,
  catalogProviderConfig,
  customEndpointError,
  customEnabled, customEndpointFor,
  mergeModelCatalog,
  normalizeModelEntry,
  orderEfforts,
  pinnedModelIds,
  providerEfforts,
  sameProviderConfig,
  validModelWindow,
  type CatalogProvider,
  type CustomEndpointTestResult,
  type ModelListEntry,
  type ModelProviderCorrection,
  type ProviderModelConfig,
  type SpaceModelConfigView,
  type StoredCustomEndpoint,
  type StoredProviderLists,
  customEffortError,
  CUSTOM_EFFORT_MAX
} from "@genkiai-studio/shared/model-config";
import { createLogger } from "./log.js";

const log = createLogger("model-config");

export const MODEL_CONFIG_FILE = "model-config.json";
/** 合并后的目录在席位临时区里的文件名（review CLI 经 GENKIAI_MODEL_CATALOG_PATH 读）；名字与 shared 那份相同。 */
export const MERGED_CATALOG_FILE = "model-catalog.json";
/** 自建端点没配 key 时给 CLI 的占位 Bearer（Claude CLI 没有任何鉴权材料会去走 OAuth 登录）。 */
export const CUSTOM_PLACEHOLDER_TOKEN = "genkiai-custom-endpoint";

// ─── 2026-10-25 · 平台 AI 额度（Ethan）：owner 二选一 —— 平台替这个 Space 开的 Vercel AI Gateway key（赠额）/ 自己的 Claude·Codex 订阅账号 ──
/** Claude Code 的网关兼容端点（Vercel 文档：**不带** `/v1`，SDK 自己拼 `/v1/messages`）。实测 2026-10-25：目录里的原生 id（`claude-opus-5-5`）直接可达，不需要别名层。 */
export const PLATFORM_CLAUDE_BASE_URL = "https://ai-gateway.vercel.sh/claude-code";
/** Codex 的网关兼容端点（`/codex/v1/models` 按 Codex 的 ModelsResponse 形状答；原生 id 直接可达。`gpt-6.1-sol` 实跑过，`gpt-6.2-sol` / `gpt-6.2-astra` 只核对过端点的模型列表里有，没有带 key 实跑）。 */
export const PLATFORM_CODEX_BASE_URL = "https://ai-gateway.vercel.sh/codex/v1";
/** Codex 读 key 的 env 名（`model_providers.<id>.env_key`）；经 seatSecrets 指名放行进席位（接入端的席位环境白名单剥 `*_KEY`，secrets 通道不剥）。
 *  Claude 席位的 secrets 也带它：席位里起的 review / bugfinder 跑手据它认出「平台额度模式」（跑手自己再起 codex 时加同一组 provider 覆盖）。 */
export const PLATFORM_CODEX_KEY_ENV = "AI_GATEWAY_API_KEY";
export const PLATFORM_CODEX_PROVIDER = "vercel";
/** codex app-server / `codex exec` 的 provider 覆盖（`-c` 对；与 skills/review、skills/bugfinder 两份跑手里的字面量逐字相同 —— smoke:ai-billing 对拍）。 */
export const PLATFORM_CODEX_ARGS: readonly string[] = [
  "-c", `model_provider="${PLATFORM_CODEX_PROVIDER}"`,
  "-c", `model_providers.${PLATFORM_CODEX_PROVIDER}.name="Vercel AI Gateway"`,
  "-c", `model_providers.${PLATFORM_CODEX_PROVIDER}.base_url="${PLATFORM_CODEX_BASE_URL}"`,
  "-c", `model_providers.${PLATFORM_CODEX_PROVIDER}.env_key="${PLATFORM_CODEX_KEY_ENV}"`,
  "-c", `model_providers.${PLATFORM_CODEX_PROVIDER}.wire_api="responses"`,
];
export type AiBillingMode = "platform" | "subscription";
/** 2026-10-30 自节点 · key 的来路：relay 替 Space 开的（platform，缺省）/ 管理员自填的 Vercel key（own）。 */
export type BillingKeyKind = "platform" | "own";
/** 2026-10-30 自节点 · 自有 key 的 keyId（relay 开的 key 的 keyId 是 Vercel 侧的 id，不会撞这个值）。 */
export const OWN_KEY_ID = "own";
/** 2026-10-30 自节点 · 自有 Vercel key 的格式闸（Vercel AI Gateway key 的前缀 + URL-safe 字符，长度 20–200）。 */
export const OWN_KEY_PATTERN = /^[A-Za-z0-9_-]{20,200}$/;
/** 盘上的计费段（与自建端点同一份 `model-config.json`，0600；key 只在这里，对外只给 hasKey）。 */
interface StoredBilling {
  /** null = owner 还没选。 */
  mode: AiBillingMode | null;
  /** 平台开的 key（选过「平台额度」才有）。切回订阅不删它：赠额留着，切回来直接复用。
   *  2026-10-30 自节点 · 或管理员自填的 key（`kind: "own"`，grantedUsd 存 0）；缺 kind = platform。 */
  platform: { key: string; keyId: string; grantedUsd: number; mintedAt: number; kind?: BillingKeyKind } | null;
}
/** `billing()` 的出站形状：没有 key 明文。 */
export interface BillingView {
  mode: AiBillingMode | null;
  hasKey: boolean;
  keyId: string | null;
  grantedUsd: number | null;
  mintedAt: number | null;
  /** 2026-10-30 自节点 · 持 key 时才有这一位（没 key ⇒ 缺席）。 */
  kind?: BillingKeyKind;
}
function billingOf(raw: unknown): StoredBilling | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const mode = r["mode"] === "platform" || r["mode"] === "subscription" ? (r["mode"] as AiBillingMode) : null;
  const p = r["platform"] && typeof r["platform"] === "object" ? (r["platform"] as Record<string, unknown>) : null;
  const platform = p && typeof p["key"] === "string" && p["key"] && typeof p["keyId"] === "string" && typeof p["grantedUsd"] === "number" && Number.isFinite(p["grantedUsd"])
    ? { key: p["key"] as string, keyId: p["keyId"] as string, grantedUsd: p["grantedUsd"] as number, mintedAt: typeof p["mintedAt"] === "number" ? (p["mintedAt"] as number) : 0, ...(p["kind"] === "own" ? { kind: "own" as const } : {}) }
    : null;
  return { mode, platform };
}

export class ModelConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ModelConfigError";
  }
}

/** 一条端点连同它的 key（只在这里；出站载荷只有 hasKey）。 */
interface StoredCustomEndpointSecret extends StoredCustomEndpoint {
  apiKey: string | null;
}
/** 管理员给所有 Assistant 选的 model + effort。`effort` 是那条 model 的一档；它没有档位时是空串。 */
interface StoredAssistant {
  model: string;
  effort: string;
}
interface StoredModelConfig extends StoredProviderLists {
  version: 2;
  customs: StoredCustomEndpointSecret[];
  updatedAt: number | null;
  /** 2026-10-25 · AI 计费段（见 `StoredBilling`）；缺席 = 没选过、没 key。`save()` 原样保留它（页面的整份 PUT 不碰计费）。 */
  billing?: StoredBilling;
  /** Assistant 设置；缺席 = 跟发布默认（出厂目录的 staff 默认档 + `ASSISTANT_EFFORT`）。 */
  assistant?: StoredAssistant;
}
/** 盘上的 version 1（单条端点）—— 只在 load 时认，读进来就迁。 */
interface StoredModelConfigV1 {
  version?: 1;
  claude?: ProviderModelConfig | null;
  codex?: ProviderModelConfig | null;
  custom?: { endpoint: string; models: ModelListEntry[]; efforts: string[] } | null;
  customApiKey?: string | null;
  updatedAt?: number | null;
}

const EMPTY: StoredModelConfig = { version: 2, claude: null, codex: null, gemini: null, customs: [], updatedAt: null };
/** 「Test」探测的上限：DNS + 连接 + 一次 max_tokens 1 的应答；超时算失败（status null）。 */
export const ENDPOINT_TEST_TIMEOUT_MS = 15_000;

/** 端点 id：`c-` + 8 hex（`CUSTOM_ID_PATTERN`），铸时避开已用的。 */
function mintCustomId(used: ReadonlySet<string>): string {
  for (;;) {
    const id = `c-${randomBytes(4).toString("hex")}`;
    if (!used.has(id)) return id;
  }
}

/** 盘上的 `gemini` 名单：缺席 / 不成形 ⇒ null（跟出厂目录）。`efforts` 原样留（缺 / 不成形 ⇒ 空）：空的 effort 名单
 *  读的人一律经 `providerEfforts` 解成出厂档位（活目录 `mergeModelCatalog`、页面 `view`）。 */
function storedGeminiList(raw: unknown): ProviderModelConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const { models, efforts } = raw as { models?: unknown; efforts?: unknown };
  if (!Array.isArray(models)) return null;
  return { models: models as ModelListEntry[], efforts: Array.isArray(efforts) ? efforts.filter((e): e is string => typeof e === "string") : [] };
}

/** 盘上的 `assistant` 设置：缺席 / 不成形 ⇒ undefined（跟发布默认）。 */
function storedAssistant(raw: unknown): StoredAssistant | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  return typeof r["model"] === "string" && r["model"] && typeof r["effort"] === "string" ? { model: r["model"], effort: r["effort"] } : undefined;
}

/** 盘上任一版本 ⇒ 内存 v2。v1 的单条 `custom` 迁成一条端点（key 跟着走）；v2 逐条整形（缺字段按空）。 */
function upgradeStored(parsed: StoredModelConfigV1 | (Partial<StoredModelConfig> & { version: 2 })): StoredModelConfig {
  if (parsed.version === 2) {
    const customs: StoredCustomEndpointSecret[] = [];
    const used = new Set<string>();
    for (const raw of Array.isArray(parsed.customs) ? parsed.customs : []) {
      if (!raw || typeof raw !== "object" || typeof raw.endpoint !== "string" || !raw.endpoint) continue;
      const id = typeof raw.id === "string" && CUSTOM_ID_PATTERN.test(raw.id) && !used.has(raw.id) ? raw.id : mintCustomId(used);
      used.add(id);
      customs.push({ id, name: typeof raw.name === "string" && raw.name ? raw.name : `Custom ${customs.length + 1}`, endpoint: raw.endpoint, models: Array.isArray(raw.models) ? raw.models : [], efforts: Array.isArray(raw.efforts) ? raw.efforts : [], apiKey: typeof raw.apiKey === "string" ? raw.apiKey : null });
    }
    const billing = billingOf((parsed as Record<string, unknown>)["billing"]);
    const assistant = storedAssistant((parsed as Record<string, unknown>)["assistant"]);
    return { version: 2, claude: parsed.claude ?? null, codex: parsed.codex ?? null, gemini: storedGeminiList(parsed.gemini), customs, updatedAt: parsed.updatedAt ?? null, ...(billing ? { billing } : {}), ...(assistant ? { assistant } : {}) };
  }
  const v1 = parsed as StoredModelConfigV1;
  const customs: StoredCustomEndpointSecret[] = v1.custom?.endpoint
    ? [{ id: mintCustomId(new Set()), name: "Custom", endpoint: v1.custom.endpoint, models: v1.custom.models ?? [], efforts: v1.custom.efforts ?? [], apiKey: v1.customApiKey ?? null }]
    : [];
  return { version: 2, claude: v1.claude ?? null, codex: v1.codex ?? null, gemini: null, customs, updatedAt: v1.updatedAt ?? null };
}

/** On read, follow retired ids and add newly pinned release defaults to edited lists.
 * Keep existing choices and effort settings. Only an explicit save writes the upgraded lists to disk.
 * Only the provider lists follow: a custom endpoint's list is never rewritten (it may name a model after a retired shipped id,
 * and a save refuses the same id under a provider list and an endpoint). */
function upgradeProviderLists(stored: StoredModelConfig, base: readonly ModelOption[]) {
  const corrections: ModelProviderCorrection[] = [];
  const pinned = new Map(base.filter((m) => m.defaultFor?.length).map((m) => [m.id, m.provider]));
  const follow = (provider: CatalogProvider, cfg: ProviderModelConfig | null): ProviderModelConfig | null => {
    if (!cfg) return null;
    const models: ModelListEntry[] = [];
    const seen = new Set<string>();
    for (const m of cfg.models) {
      const successor = Object.hasOwn(RETIRED_MODEL_IDS, m.id) ? RETIRED_MODEL_IDS[m.id] : null;
      const id = successor ?? m.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const owner = pinned.get(id);
      if (owner && owner !== "custom" && owner !== provider) {
        corrections.push({ id, from: provider, to: owner });
        continue;
      }
      models.push(successor ? { id, label: base.find((b) => b.id === id)?.label ?? id } : m);
    }
    // Older saved lists may predate a role default. Expose it in the editable list as well as the live catalog.
    for (const m of base) {
      if (m.provider === provider && m.defaultFor?.length && !seen.has(m.id)) models.push({ id: m.id, label: m.label });
    }
    return { ...cfg, models };
  };
  return { claude: follow("claude", stored.claude), codex: follow("codex", stored.codex), gemini: follow("gemini", stored.gemini), corrections };
}

/** The live catalog with the administrator's Assistant choice on it: `staff` leaves every other entry's `defaultFor`
 *  and sits on the chosen model, which also carries `assistantEffort`. Every other role default stays where it is.
 *  `setting` null = the catalog as merged (the shipped staff default, no `assistantEffort`). */
function withAssistantSetting(models: ModelOption[], setting: StoredAssistant | null): ModelOption[] {
  if (!setting) return models;
  return models.map((m): ModelOption => {
    const others = (m.defaultFor ?? []).filter((role) => role !== "staff");
    if (m.id === setting.model) return { ...m, defaultFor: [...others, "staff"], assistantEffort: setting.effort };
    return m.defaultFor?.includes("staff") ? { ...m, defaultFor: others } : m;
  });
}

/** The stored Assistant choice as it runs on `merged` (the catalog before `withAssistantSetting`), or null when every
 *  Assistant follows the release default: nothing is stored, or the stored model is not a staff model of `merged`.
 *  A retired id follows its successor; the effort is kept runnable against the model's tiers. */
function assistantIn(stored: StoredAssistant | undefined, merged: readonly ModelOption[]): StoredAssistant | null {
  if (!stored) return null;
  const model = followRetiredModelIdFor("staff", stored.model, merged);
  return modelsFor("staff", merged).some((m) => m.id === model) ? { model, effort: effortForModel(model, stored.effort, merged) } : null;
}

/** The Assistant setting a save stores, or undefined for the release default. `raw` is the body's `assistant` key:
 *  absent keeps the stored choice, null clears it, an object replaces it. `candidate` is the catalog the save produces:
 *  the choice must be one of its staff models and one of that model's tiers. A kept choice that the save would take
 *  out of the lists is refused (`live` = the choice as it runs before the save; a choice that already stopped running is dropped). */
function assistantForSave(raw: unknown, stored: StoredAssistant | undefined, live: StoredAssistant | null, candidate: readonly ModelOption[]): StoredAssistant | undefined {
  if (raw === null) return undefined;
  const staff = modelsFor("staff", candidate);
  const fits = (entry: ModelOption, effort: string) => (entry.efforts.length ? entry.efforts.includes(effort) : effort === "");
  if (raw === undefined) {
    if (!stored || !live) return undefined;
    const entry = staff.find((m) => m.id === live.model);
    if (!entry) throw new ModelConfigError("pinned_model", `${live.model} is the Assistant model and must stay in the claude list.`);
    if (!fits(entry, live.effort)) throw new ModelConfigError("pinned_effort", `The Assistant runs at effort "${live.effort}": keep that tier in the claude effort list or change the Assistant setting.`);
    return live;
  }
  const obj = typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const model = followRetiredModelIdFor("staff", typeof obj["model"] === "string" ? obj["model"].trim() : "", candidate);
  const entry = staff.find((m) => m.id === model);
  if (!entry) throw new ModelConfigError("bad_assistant_model", model ? `Assistant model "${model}" is not in the claude model list.` : "The Assistant setting needs a model.");
  // 没有档位的 model ⇒ effort 归成空串（席位不传 --effort）
  const effort = entry.efforts.length ? (typeof obj["effort"] === "string" ? obj["effort"].trim() : "") : "";
  if (!fits(entry, effort)) throw new ModelConfigError("bad_assistant_effort", `Assistant effort "${effort}" is not one of ${model}'s tiers (${entry.efforts.join(", ")}).`);
  return { model, effort };
}

/** 目录角色默认（shared/model-catalog.json 的 `defaults`），从 `defaultFor` 反推 —— 合并目录写盘时要带。 */
function roleDefaults(base: readonly ModelOption[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of base) for (const role of m.defaultFor ?? []) out[role] = m.id;
  return out;
}

function parseList(provider: ModelProvider, raw: unknown, pinnedForProvider: readonly string[]): ProviderModelConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const models: ModelListEntry[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(obj["models"]) ? (obj["models"] as unknown[]) : []) {
    const entry = normalizeModelEntry(item as { id?: unknown; label?: unknown } | string);
    if (!entry) continue;
    if (!MODEL_ID_PATTERN.test(entry.id)) throw new ModelConfigError("bad_model_id", `Model id "${entry.id}" has unsupported characters.`);
    if (seen.has(entry.id)) throw new ModelConfigError("duplicate_model", `Model id "${entry.id}" is listed twice.`);
    seen.add(entry.id);
    models.push(entry);
  }
  const missing = pinnedForProvider.filter((id) => !seen.has(id));
  if (missing.length) throw new ModelConfigError("pinned_model", `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} an instance default and must stay in the ${provider} list.`);
  const efforts = orderEfforts(provider, (Array.isArray(obj["efforts"]) ? (obj["efforts"] as unknown[]) : []).filter((e): e is string => typeof e === "string"));
  if (provider === "custom") {
    // 自建卡的 effort 是手输的自由值（2026-09-22 夜）：逐个校格式、条数封顶；原样存、原样进 --effort，不按枚举过滤
    for (const e of efforts) {
      const why = customEffortError(e);
      if (why) throw new ModelConfigError("bad_effort", `Effort "${e}": ${why}`);
    }
    if (efforts.length > CUSTOM_EFFORT_MAX) throw new ModelConfigError("too_many_efforts", `At most ${CUSTOM_EFFORT_MAX} effort values per endpoint.`);
  }
  return { models, efforts };
}

/** 私网 / 回环 / 链路本地 / 唯一本地 / 多播地址判定（SSRF 防护用）。 */
function ipIsPrivate(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const p = ip.split(".").map(Number);
    if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true;
    const [a, b] = p as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local (含 IMDS)
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::1" || s === "::") return true;
    if (s.startsWith("fe80")) return true; // link-local
    if (s.startsWith("fc") || s.startsWith("fd")) return true; // unique-local
    if (s.startsWith("ff")) return true; // multicast
    if (s.startsWith("::ffff:")) return ipIsPrivate(s.slice(7)); // v4-mapped
    return false;
  }
  return true; // 不是 IP 字面量：调用方应先解析
}

export type PinnedAddr = { address: string; family: number };

/** 探测前拒内网地址，并返回**已校验**的地址清单（供连接钉死用）：IP 字面量直接判并原样返回；主机名先解析所有地址、逐个判，
 *  再把这批解析结果原样返回。无法解析或命中内网都抛 bad_endpoint。`lookup` 可注入（仅测试用，缺省走 node:dns/promises）。
 *  返回值交给 {@link pinnedDispatcher}：连接阶段只认这批地址，不让 fetch 自己再解析一次 —— 堵住 DNS rebinding。 */
export async function assertPublicEndpoint(rawUrl: string, deps: { lookup?: typeof lookup } = {}): Promise<PinnedAddr[]> {
  let host: string;
  try {
    host = new URL(rawUrl).hostname;
  } catch {
    throw new ModelConfigError("bad_endpoint", "Endpoint must be an absolute http(s) URL.");
  }
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  const fam = isIP(h);
  if (fam) {
    if (ipIsPrivate(h)) throw new ModelConfigError("bad_endpoint", "Endpoint must be a public address.");
    return [{ address: h, family: fam }];
  }
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) {
    throw new ModelConfigError("bad_endpoint", "Endpoint must be a public address.");
  }
  let addrs: PinnedAddr[];
  try {
    addrs = await (deps.lookup ?? lookup)(h, { all: true });
  } catch {
    throw new ModelConfigError("bad_endpoint", "Endpoint host could not be resolved.");
  }
  if (!addrs.length || addrs.some((a) => ipIsPrivate(a.address))) throw new ModelConfigError("bad_endpoint", "Endpoint must be a public address.");
  return addrs;
}

/**
 * 第三轮安全 ① · 把 {@link assertPublicEndpoint} 校验过的地址钉死进连接：undici Agent 的 `connect.lookup` 只回这批地址，
 * 连接阶段不再自行解析主机名 —— 否则 fetch 会**独立地再解析一次**，攻击者用快速 rebinding 的域名（校验时回公网、连接时回
 * 127.0.0.1 / VPC）就能绕过上面的闸。TLS 的 SNI / 证书校验仍按原主机名走（这里只换 DNS 结果，不换 host）。一次性探测，用完即 close。
 */
export function pinnedDispatcher(addrs: PinnedAddr[]): Agent {
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, addrs);
    else callback(null, addrs[0]!.address, addrs[0]!.family);
  };
  return new Agent({ connect: { lookup } });
}

/**
 * 2026-09-22 pm · 自建端点卡的「Test」：与 Claude CLI **同一条路**探一次 —— 有 model 就 `POST <base>/v1/messages`（`max_tokens: 1`
 * 的最小请求，能一并验证 model id 与鉴权），没 model 就 `GET <base>/v1/models`；鉴权头与 `transportEnv` 同源（`Authorization: Bearer`，
 * 即 CLI 拿到 `ANTHROPIC_AUTH_TOKEN` 时发的那个）。base 只去尾斜杠，与 SDK 拼法一致 —— 管理员填 `https://h/v1` 就会探 `https://h/v1/v1/messages`，
 * 探测结果照实反映 CLI 会撞到什么。结果只有状态 / 耗时 / 一句 detail；token 既不进结果也不进日志（detail 里若被端点回显也抠掉）。
 */
export async function probeCustomEndpoint(target: { endpoint: string; token: string; model: string | null }, deps: { fetch?: typeof fetch; timeoutMs?: number; allowPrivateHost?: boolean } = {}): Promise<CustomEndpointTestResult> {
  const base = target.endpoint.trim().replace(/\/+$/, "");
  const probe: CustomEndpointTestResult["probe"] = target.model ? "messages" : "models";
  const url = `${base}/v1/${probe}`;
  // 第三轮安全 M3 · SSRF 防护：探测让本机 Studio 向管理员填的地址发请求。多租户槽位（cfg.relay 在席）里，一个 Space admin
  // 能借它打到控制机的 loopback（127.0.0.1:9800+m 是别的槽位）、VPC 与 IMDS —— 系统级 IPAddressDeny 只挡 IMDS，其余在这里挡：
  // 先解析主机名，拒私网 / 回环 / 链路本地 / 唯一本地 / CGNAT / 多播，重定向一律不跟（见下面 redirect: "manual"）。
  // `allowPrivateHost`（接线层按部署给：云租户槽位=false 拦，独立 / 母舰自建 LLM 指向 localhost 合法=true 放）缺省 false ⇒ 默认安全。
  // 拦住 ⇒ 顺手把校验过的地址钉死进连接（见 pinnedDispatcher），杜绝「校验一次解析、连接另一次解析」的 DNS rebinding。
  let dispatcher: Agent | undefined;
  if (!deps.allowPrivateHost) dispatcher = pinnedDispatcher(await assertPublicEndpoint(url));
  const doFetch = deps.fetch ?? fetch;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? ENDPOINT_TEST_TIMEOUT_MS);
  const headers: Record<string, string> = { authorization: `Bearer ${target.token}`, "anthropic-version": "2023-06-01", accept: "application/json" };
  const scrub = (s: string) => (target.token ? s.split(target.token).join("***") : s).replace(/\s+/g, " ").trim().slice(0, 200);
  const started = Date.now();
  const init: RequestInit = probe === "messages"
    ? { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ model: target.model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }), signal, redirect: "manual" }
    : { method: "GET", headers, signal, redirect: "manual" };
  // `dispatcher` 是 undici（Node 内置 fetch 底层）的 RequestInit 扩展，全局 fetch 运行时认它；@types/node 捆的 undici-types 版本
  // 与本地 undici 不一致，交叉类型对不上，故松散挂上（运行时已验证全局 fetch 读取 dispatcher.connect.lookup）。
  if (dispatcher) (init as unknown as { dispatcher?: unknown }).dispatcher = dispatcher;
  try {
    const res = await doFetch(url, init);
    const text = (await res.text()).slice(0, 4096);
    const ms = Date.now() - started;
    let parsed: Record<string, unknown> | null = null;
    try {
      const j: unknown = JSON.parse(text);
      parsed = j && typeof j === "object" ? (j as Record<string, unknown>) : null;
    } catch {
      /* 非 JSON 应答：detail 用正文片段 */
    }
    if (res.ok) {
      const model = typeof parsed?.["model"] === "string" ? (parsed["model"] as string) : null;
      const listed = Array.isArray(parsed?.["data"]) ? (parsed["data"] as unknown[]).length : null;
      return { ok: true, status: res.status, ms, probe, url, detail: scrub(model ? `model ${model}` : listed !== null ? `${listed} models listed` : `HTTP ${res.status}`) };
    }
    const errObj = parsed?.["error"] && typeof parsed["error"] === "object" ? (parsed["error"] as Record<string, unknown>) : null;
    const message = typeof errObj?.["message"] === "string" ? (errObj["message"] as string) : typeof parsed?.["message"] === "string" ? (parsed["message"] as string) : text;
    return { ok: false, status: res.status, ms, probe, url, detail: scrub(`HTTP ${res.status}${message.trim() ? ` · ${message}` : ""}`) };
  } catch (err) {
    const ms = Date.now() - started;
    const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
    const cause = e?.cause?.code ?? e?.cause?.message ?? null;
    const detail = e?.name === "TimeoutError" || e?.name === "AbortError" ? `timed out after ${ms} ms` : `${e?.message ?? String(err)}${cause ? ` (${cause})` : ""}`;
    return { ok: false, status: null, ms, probe, url, detail: scrub(detail) };
  } finally {
    void dispatcher?.close().catch(() => {}); // 一次性探测：连接池用完即关，不泄漏 socket
  }
}

/**
 * 读自建端点 `GET <base>/v1/models`，取每个 model 的 `max_model_len`（vLLM / 兼容端点自报的上下文窗口）映射成 id ⇒ 窗口。
 * 鉴权头与 SSRF 口径同 `probeCustomEndpoint`（Bearer token、私网闸 `allowPrivateHost`、地址钉死防 rebinding、重定向不跟）。
 * 非 2xx、非 JSON、缺字段都当作「该 model 没有窗口」静默跳过（返回里就没有它），由调用方回落 CLI 默认。
 */
export async function fetchCustomModelWindows(
  target: { endpoint: string; token: string },
  deps: { fetch?: typeof fetch; timeoutMs?: number; allowPrivateHost?: boolean } = {},
): Promise<Map<string, number>> {
  const base = target.endpoint.trim().replace(/\/+$/, "");
  const url = `${base}/v1/models`;
  let dispatcher: Agent | undefined;
  if (!deps.allowPrivateHost) dispatcher = pinnedDispatcher(await assertPublicEndpoint(url));
  const doFetch = deps.fetch ?? fetch;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? ENDPOINT_TEST_TIMEOUT_MS);
  const init: RequestInit = { method: "GET", headers: { authorization: `Bearer ${target.token}`, "anthropic-version": "2023-06-01", accept: "application/json" }, signal, redirect: "manual" };
  if (dispatcher) (init as unknown as { dispatcher?: unknown }).dispatcher = dispatcher;
  const out = new Map<string, number>();
  try {
    const res = await doFetch(url, init);
    const text = (await res.text()).slice(0, 65536);
    if (!res.ok) return out;
    const data: unknown = (JSON.parse(text) as { data?: unknown })?.data;
    if (!Array.isArray(data)) return out;
    for (const row of data) {
      if (!row || typeof row !== "object") continue;
      const r = row as { id?: unknown; max_model_len?: unknown };
      const id = typeof r.id === "string" ? r.id : null;
      const win = validModelWindow(r.max_model_len);
      if (id && win !== undefined) out.set(id, win);
    }
    return out;
  } catch {
    return out; // DNS / 连接 / TLS / 超时 / 坏 JSON：当作探不到，窗口留空
  } finally {
    void dispatcher?.close().catch(() => {});
  }
}

export interface ModelConfigStoreDeps {
  /** null = 只活在内存（夹具 / 冒烟）：不读不写盘，目录 = 出厂目录。 */
  dataDir: string | null;
  /** 本实例的 env 默认（cfg.model / planModel / chatModel / reviewModel）—— 与目录角色默认一起钉住。 */
  instanceDefaults?: () => readonly string[];
  base?: readonly ModelOption[];
  now?: () => number;
  /** SSRF 闸的部署口径（与 `testEndpoint` 同源）：云租户槽位 ⇒ false 拦内网，独立 / 母舰 ⇒ true 放。缺省 false。 */
  allowPrivateHost?: () => boolean;
  /** 启动与每次保存后自动补探自建模型窗口（真打 `/v1/models`）。只有生产接线（studio.ts）开；夹具 / 冒烟默认关，保持无网。 */
  probeWindowsOnChange?: boolean;
}

export class ModelConfigStore {
  private cache: StoredModelConfig | null = null;
  private providerLists: ReturnType<typeof upgradeProviderLists> | null = null;
  private rev = 0;
  private catalogMemo: { rev: number; models: ModelOption[]; assistant: StoredAssistant | null } | null = null;

  constructor(private readonly deps: ModelConfigStoreDeps) {}

  /** 变更计数（进程内）：席位流按它判「我这条流是按旧端点 spawn 的」，下一轮前重建。 */
  revision(): number {
    return this.rev;
  }

  private base(): readonly ModelOption[] {
    return this.deps.base ?? MODEL_CATALOG;
  }

  private pinned(): string[] {
    return pinnedModelIds(this.deps.instanceDefaults?.() ?? [], this.base());
  }

  private path(): string | null {
    return this.deps.dataDir ? resolve(this.deps.dataDir, MODEL_CONFIG_FILE) : null;
  }

  private load(): StoredModelConfig {
    if (this.cache) return this.cache;
    let stored: StoredModelConfig = { ...EMPTY };
    const p = this.path();
    if (p && existsSync(p)) {
      try {
        const raw = upgradeStored(JSON.parse(readFileSync(p, "utf-8")) as StoredModelConfigV1);
        this.providerLists = upgradeProviderLists(raw, this.base());
        if (this.providerLists.corrections.length) {
          log.warn("pinned model assigned to its release provider", { corrections: this.providerLists.corrections });
        }
        stored = raw;
      } catch (err) {
        // 坏文件按空处理但不覆盖：运维还能捡回来
        log.warn("model-config unreadable; treating as catalog defaults", { err: err instanceof Error ? err.message : String(err) });
      }
    }
    this.cache = stored;
    return stored;
  }

  private effectiveLists() {
    const stored = this.load();
    return this.providerLists ??= upgradeProviderLists(stored, this.base());
  }

  private persist(next: StoredModelConfig): void {
    const p = this.path();
    if (p) {
      mkdirSync(resolve(p, ".."), { recursive: true });
      const tmp = `${p}.tmp`;
      // audit @ ee8d3214 R2 · 文件里有端点 key：临时文件**创建时**就 0600（不靠进程 umask），已存在的残留（上次崩在 rename 前）
      // 先收紧再覆盖；rename 后再 chmod 一次只是兜底。启动加固（config.ts files600）另收 model-config.json 与它的 .tmp。
      writeFileSync(tmp, JSON.stringify(next, null, 1), { encoding: "utf-8", mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* 文件系统不支持就算了 */
      }
      renameSync(tmp, p);
      try {
        chmodSync(p, 0o600);
      } catch {
        /* 文件系统不支持就算了 */
      }
    }
    this.cache = next;
    this.providerLists = null;
    this.rev += 1;
    this.catalogMemo = null;
  }

  /**
   * 合并目录的全文（review CLI 的事实源，1-8）：没有密钥（只有 id / label / provider / efforts 与角色缺省；自建端点的 key 在
   * model-config.json 里）。席位 spawn 前经接入端写进席位临时区（seat-files.ts）—— 从前落 `<dataDir>/model-catalog.json` 再放宽成 0644。
   */
  mergedCatalogJson(): string {
    const models = this.catalog().map(({ id, label, provider, efforts }) => ({ id, label, provider, efforts: [...efforts] }));
    return JSON.stringify({ models, defaults: roleDefaults(this.base()) }, null, 2);
  }

  /** 活目录：出厂目录 ⊕ 本配置，再带上 Assistant 设置（`withAssistantSetting`）。 */
  catalog(): readonly ModelOption[] {
    return this.live().models;
  }

  /** 活目录与此刻生效的 Assistant 设置，按变更计数记一份。 */
  private live(): { models: ModelOption[]; assistant: StoredAssistant | null } {
    if (this.catalogMemo && this.catalogMemo.rev === this.rev) return this.catalogMemo;
    const s = this.load();
    const merged = mergeModelCatalog({ ...this.effectiveLists(), customs: s.customs }, this.base(), this.pinned());
    const assistant = assistantIn(s.assistant, merged);
    if (s.assistant && !assistant) log.warn("stored Assistant model is not a staff model of the live catalog; Assistants follow the release default", { model: s.assistant.model });
    this.catalogMemo = { rev: this.rev, models: withAssistantSetting(merged, assistant), assistant };
    return this.catalogMemo;
  }

  /** 自建端点列着、活目录里却不是 `custom` 的 model id（升级后出厂同 id 遮住它；保存时同 id 会被拒，只有升级能造出来）。
   *  页面据此标红并提示改名 / 删除，启动与 `transportEnv` 各告警一条（review#2 @ ee8d3214 nit）。 */
  shadowedCustomIds(): string[] {
    const live = new Map(this.catalog().map((m) => [m.id, m.provider] as const));
    const out: string[] = [];
    for (const custom of this.load().customs) {
      if (!customEnabled(custom)) continue;
      for (const m of custom.models) if (live.get(m.id) !== "custom" && !out.includes(m.id)) out.push(m.id);
    }
    return out;
  }

  view(): SpaceModelConfigView {
    const s = this.load();
    const lists = this.effectiveLists();
    const defaults = { claude: catalogProviderConfig("claude", this.base()), codex: catalogProviderConfig("codex", this.base()), gemini: catalogProviderConfig("gemini", this.base()) };
    const { models: catalog, assistant } = this.live();
    return {
      claude: lists.claude ?? defaults.claude,
      codex: lists.codex ?? defaults.codex,
      // 页面看到的是席位跑的那份档位：存着的空 effort 名单 = 出厂档位
      gemini: lists.gemini ? { ...lists.gemini, efforts: providerEfforts("gemini", lists.gemini, this.base()) } : defaults.gemini,
      // 两格取自活目录（席位读的同一处）；custom = 管理员的设置此刻在生效
      assistant: { model: assistantModelFor(catalog), effort: assistantEffortFor(catalog), custom: !!assistant },
      ...(lists.corrections.length ? { providerCorrections: lists.corrections } : {}),
      customs: s.customs.map(({ apiKey, ...c }) => ({ ...c, hasKey: !!apiKey })),
      defaults,
      // 管理员选给 Assistant 的那条 model 也在锁定之列（删它的保存会被拒）
      pinned: assistant && !this.pinned().includes(assistant.model) ? [...this.pinned(), assistant.model] : this.pinned(),
      shadowed: this.shadowedCustomIds(),
      effortChoices: EFFORT_CHOICES,
      updatedAt: s.updatedAt,
    };
  }

  /** 整份校验通过才落盘；任何一家不合法整次拒掉（页面是一个 Save）。`customs` 整列替换（缺席 = 不动）；
   *  兼容旧单数 `custom`（重启前已打开的旧页面）：当作一条、沿用第一条的 id（key 不丢）。 */
  save(input: unknown): SpaceModelConfigView {
    const body = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const prev = this.load();
    const lists = this.effectiveLists();
    const pinned = this.pinned();
    const base = this.base();
    const next: StoredModelConfig = { ...prev, updatedAt: this.deps.now?.() ?? Date.now() };
    const taken = new Set<string>();
    for (const provider of CATALOG_PROVIDERS) {
      const shipped = catalogProviderConfig(provider, base);
      // Gemini 的 model 名单可以整个清空（= 这个 Space 不提供 Gemini 模型）。正因为空名单合法，`gemini: null` 与缺席同义（不动），
      // 不当成一份空名单收下。它的 effort 名单为空 = 跟出厂档位（不认识 Gemini 档位的客户端就这么发），落盘前先解成出厂档位再与出厂比。
      const given = provider === "gemini" && body[provider] === null ? undefined : body[provider];
      const read = given === undefined ? (lists[provider] ?? shipped) : parseList(provider, given, pinned.filter((id) => shipped.models.some((m) => m.id === id)));
      const parsed = provider === "gemini" ? { ...read, efforts: providerEfforts("gemini", read, base) } : read;
      if (provider !== "gemini") {
        if (!parsed.models.length) throw new ModelConfigError("empty_list", `The ${provider} model list needs at least one model.`);
        if (!parsed.efforts.length) throw new ModelConfigError("empty_efforts", `The ${provider} effort list needs at least one tier.`);
      }
      for (const m of parsed.models) {
        if (taken.has(m.id)) throw new ModelConfigError("duplicate_model", `Model id "${m.id}" is listed under two providers.`);
        taken.add(m.id);
      }
      // 与出厂一致 ⇒ 存 null（目录升级仍到得了它）
      if (given !== undefined) next[provider] = sameProviderConfig(parsed, shipped) ? null : parsed;
    }
    const rawCustoms: unknown[] | null = Array.isArray(body["customs"])
      ? (body["customs"] as unknown[])
      : body["customs"] === undefined && body["custom"] !== undefined
        ? [{ ...(prev.customs[0] ? { id: prev.customs[0].id } : {}), ...(body["custom"] && typeof body["custom"] === "object" ? (body["custom"] as Record<string, unknown>) : {}) }]
        : null;
    if (rawCustoms) {
      if (rawCustoms.length > CUSTOM_ENDPOINT_MAX) throw new ModelConfigError("too_many_endpoints", `At most ${CUSTOM_ENDPOINT_MAX} custom endpoints per Space.`);
      const customs: StoredCustomEndpointSecret[] = [];
      const ids = new Set<string>();
      rawCustoms.forEach((item, i) => {
        const raw = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
        const endpoint = typeof raw["endpoint"] === "string" ? raw["endpoint"].trim() : "";
        const name = (typeof raw["name"] === "string" ? raw["name"] : "").trim().slice(0, CUSTOM_NAME_MAX) || `Custom ${i + 1}`;
        const list = parseList("custom", raw, []);
        // 空卡（没地址没模型）= 用户加了又没填 ⇒ 静默丢
        if (!endpoint && !list.models.length) return;
        const endpointError = customEndpointError(endpoint);
        if (endpointError) throw new ModelConfigError("bad_endpoint", `${name}: ${endpointError}`);
        if (endpoint && !list.models.length) throw new ModelConfigError("custom_models_required", `${name}: add at least one model id for the endpoint.`);
        if (!endpoint && list.models.length) throw new ModelConfigError("endpoint_required", `${name}: the endpoint URL is required when models are listed.`);
        for (const m of list.models) {
          if (taken.has(m.id)) throw new ModelConfigError("duplicate_model", `Model id "${m.id}" is already listed under another provider or endpoint (ids go straight to --model, so they must be unique).`);
          taken.add(m.id);
        }
        // id：页面回传的合法且未重复的沿用（stored key 靠它对上）；其余现铸
        const given = typeof raw["id"] === "string" && CUSTOM_ID_PATTERN.test(raw["id"]) && !ids.has(raw["id"]) ? raw["id"] : null;
        const id = given ?? mintCustomId(new Set([...ids, ...prev.customs.map((c) => c.id)]));
        ids.add(id);
        const stored = prev.customs.find((c) => c.id === id);
        const key = raw["apiKey"];
        // null = 清；非空串 = 换；缺席 / 空串 = 保留该 id 原来的 key（新 id ⇒ 没有）
        const apiKey = key === null ? null : typeof key === "string" && key.trim() ? key.trim() : (stored?.apiKey ?? null);
        // 探得的上下文窗口（`refreshCustomWindows` 落盘）是服务器侧元数据，页面回传的一律不信（shared `normalizeModelEntry`
        // 已剥掉 window）：**端点 URL 没变**才从旧档按 model id 沿用，省得每次保存都抹掉、等下一轮探测补回（抹掉的那一小段
        // 时间里新轮会按 CLI 默认 200K 起）。URL 变了就不沿用——换了端点，旧窗口不再适用，等对新 URL 重探（review#7 F3）。
        const sameEndpoint = stored?.endpoint === endpoint ? stored : undefined;
        const models = sameEndpoint
          ? list.models.map((m) => {
              const carried = validModelWindow(sameEndpoint.models.find((pm) => pm.id === m.id)?.window);
              return carried !== undefined ? { ...m, window: carried } : m;
            })
          : list.models;
        // effort 名单原样存（手输自由值、可以为空 = 不传 --effort）：不替管理员补 low/medium/high，也不按枚举过滤
        customs.push({ id, name, endpoint, models, efforts: list.efforts, apiKey });
      });
      next.customs = customs;
    }
    // Assistant 设置按**这次保存之后**的活目录校验（同一份 PUT 里改了 Claude 名单也算在内）
    const candidate = mergeModelCatalog({ ...upgradeProviderLists(next, base), customs: next.customs }, base, pinned);
    const assistant = assistantForSave(body["assistant"], prev.assistant, this.live().assistant, candidate);
    if (assistant) next.assistant = assistant;
    else delete next.assistant;
    this.persist(next);
    log.info("model configuration saved", {
      claude: next.claude ? next.claude.models.length : "catalog",
      codex: next.codex ? next.codex.models.length : "catalog",
      gemini: next.gemini ? next.gemini.models.length : "catalog",
      assistant: next.assistant ?? "release default",
      customs: next.customs.map((c) => ({ id: c.id, name: c.name, endpoint: c.endpoint, models: c.models.length, hasKey: !!c.apiKey })),
    });
    // 保存后补探自建模型的上下文窗口（best-effort，不阻塞保存）：新端点 / 改了地址的才需要重探。
    this.autoRefreshWindows();
    return this.view();
  }

  /** 后台（非阻塞）补探自建端点的上下文窗口：只在生产接线开关打开、有真盘且列了启用的自建端点时跑；探测或落盘失败只记日志。 */
  autoRefreshWindows(): void {
    if (!this.deps.probeWindowsOnChange) return;
    if (!this.path()) return;
    if (!this.load().customs.some((c) => customEnabled(c))) return;
    void this.refreshCustomWindows().catch((err) => {
      log.warn("custom window refresh failed", { err: err instanceof Error ? err.message : String(err) });
    });
  }

  /**
   * 探每条启用的自建端点 `/v1/models`，把每个 model 的 `max_model_len` 记进它那条 `ModelListEntry.window`（变了才落盘）。
   * `transportEnv` 据此给 CLI 传 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`。鉴权与 SSRF 口径同 `probeCustomEndpoint`（Bearer token、
   * 私网闸按 `allowPrivateHost`）。返回是否落了盘。探测失败的端点原样跳过（窗口留空 ⇒ CLI 回落默认）。
   */
  async refreshCustomWindows(deps: { fetch?: typeof fetch; timeoutMs?: number; allowPrivateHost?: boolean } = {}): Promise<boolean> {
    const allowPrivateHost = deps.allowPrivateHost ?? this.deps.allowPrivateHost?.() ?? false;
    // 先按当前每条端点探一次：窗口映射按端点 id 收集（下面并回**重读后的**配置，不整条替换，避免与并发保存抢）。
    const probed = await Promise.all(
      this.load().customs.map(async (c): Promise<{ id: string; endpoint: string; windows: Map<string, number> } | null> => {
        if (!customEnabled(c)) return null;
        try {
          return { id: c.id, endpoint: c.endpoint, windows: await fetchCustomModelWindows({ endpoint: c.endpoint, token: c.apiKey ?? CUSTOM_PLACEHOLDER_TOKEN }, { ...deps, allowPrivateHost }) };
        } catch (err) {
          log.warn("custom window probe failed", { id: c.id, err: err instanceof Error ? err.message : String(err) });
          return null;
        }
      }),
    );
    const byId = new Map(probed.filter((p): p is { id: string; endpoint: string; windows: Map<string, number> } => p !== null).map((p) => [p.id, p]));
    if (!byId.size) return false;
    // 落盘前重读：以最新配置为准，只把窗口并回**仍然在册**的 model。
    const latest = this.load();
    let changed = false;
    const customs = latest.customs.map((c) => {
      const p = byId.get(c.id);
      // review#7 F2：只按端点 id 认不够——改了 URL（同 id）时旧 URL 的迟到探测会盖掉新端点刚探到的窗口。
      // 按探测时的 URL 比对：URL 已变就丢弃这次（陈旧）结果，等下一轮对新 URL 重探。
      if (!p || p.endpoint !== c.endpoint) return c;
      const windows = p.windows;
      let touched = false;
      const models = c.models.map((m) => {
        const win = validModelWindow(windows.get(m.id));
        if (win === undefined || win === m.window) return m;
        touched = true;
        changed = true;
        return { ...m, window: win };
      });
      return touched ? { ...c, models } : c;
    });
    if (!changed) return false;
    this.persist({ ...latest, customs });
    log.info("custom model windows refreshed", { customs: customs.filter((c) => customEnabled(c)).map((c) => ({ id: c.id, windows: c.models.map((m) => m.window ?? null) })) });
    return true;
  }

  // ─── 2026-10-25 · AI 计费（平台额度 / 订阅账号）────────────────────────────────────────────────────

  /** 计费段的变更计数（进程内）：模式切换 / 换 key 才 +1（加赠不算 —— 同一把 key，席位不用换）。长活席位（对话席 / 引擎流 / Assistant）把它并进复用判据：
   *  变了 ⇒ 下一轮前重建，旧进程不再按旧的计费源跑（audit 2026-10-25 #1）。 */
  billingRevision(): number {
    return this.billingRev;
  }
  private billingRev = 0;

  /** 计费段（没有 key 明文）。2026-10-30 自节点 · 持 key 时多一位 `kind`。 */
  billing(): BillingView {
    const b = this.load().billing;
    return {
      mode: b?.mode ?? null,
      hasKey: !!b?.platform,
      keyId: b?.platform?.keyId ?? null,
      grantedUsd: b?.platform?.grantedUsd ?? null,
      mintedAt: b?.platform?.mintedAt ?? null,
      ...(b?.platform ? { kind: b.platform.kind ?? "platform" } : {}),
    };
  }

  /** 2026-10-30 自节点 · 计费段里的那把网关 key 原文（不看 kind、不看 mode）：翻译经 studio.ts 的 getter 每次调用时取。没 key ⇒ null。 */
  gatewayKey(): string | null {
    return this.load().billing?.platform?.key ?? null;
  }

  /** 2026-10-30 自节点 · 管理员自填的 Vercel AI Gateway key：整条替换计费段的 key（relay 开过的那把也被换掉），模式置 platform。 */
  setOwnKey(key: string): BillingView {
    const k = typeof key === "string" ? key.trim() : "";
    if (!OWN_KEY_PATTERN.test(k)) throw new ModelConfigError("bad_key", "The Vercel AI Gateway key must be 20-200 letters, digits, \"_\" or \"-\".");
    const prev = this.load();
    this.persist({ ...prev, billing: { mode: "platform", platform: { key: k, keyId: OWN_KEY_ID, grantedUsd: 0, mintedAt: this.deps.now?.() ?? Date.now(), kind: "own" } } });
    this.billingRev += 1;
    log.info("ai billing own key stored", { keyId: OWN_KEY_ID, replaced: prev.billing?.platform ? (prev.billing.platform.kind ?? "platform") : null });
    return this.billing();
  }

  /** 2026-10-30 自节点 · 清掉自有 key（relay 开的 key 不动 ⇒ 原样返回）。之前是 platform 模式 ⇒ 回到「还没选」；订阅模式照旧。 */
  clearOwnKey(): BillingView {
    const prev = this.load();
    if (prev.billing?.platform?.kind !== "own") return this.billing();
    this.persist({ ...prev, billing: { mode: prev.billing.mode === "subscription" ? "subscription" : null, platform: null } });
    this.billingRev += 1;
    log.info("ai billing own key cleared", { mode: prev.billing.mode });
    return this.billing();
  }

  /** owner 选了「平台额度」且本机持有 key ⇒ Claude / Codex 两家席位都走网关。 */
  platformActive(): boolean {
    const b = this.load().billing;
    return b?.mode === "platform" && !!b.platform;
  }

  /** owner 的选择。切到 `platform` 必须已有 key（没有先 `setPlatformKey` / 自节点 `setOwnKey`）；切到 `subscription` 不删 key。 */
  setBillingMode(mode: AiBillingMode): BillingView {
    const prev = this.load();
    if (mode === "platform" && !prev.billing?.platform) throw new ModelConfigError("no_platform_key", "Choose API KEY after the relay has issued this Space's key.");
    if (prev.billing?.mode === mode) return this.billing();
    this.persist({ ...prev, billing: { mode, platform: prev.billing?.platform ?? null } });
    this.billingRev += 1;
    log.info("ai billing mode set", { mode, hasKey: !!prev.billing?.platform });
    return this.billing();
  }

  /** relay 开出的 key 落盘（0600）并把模式置为 `platform`。重开的 key 整条替换（旧 key 在 relay 那头已收）。 */
  setPlatformKey(issued: { key: string; keyId: string; grantedUsd: number }): BillingView {
    if (!issued.key || !issued.keyId || !Number.isFinite(issued.grantedUsd)) throw new ModelConfigError("bad_platform_key", "The issued key is malformed.");
    const prev = this.load();
    this.persist({ ...prev, billing: { mode: "platform", platform: { key: issued.key, keyId: issued.keyId, grantedUsd: issued.grantedUsd, mintedAt: this.deps.now?.() ?? Date.now() } } });
    this.billingRev += 1;
    log.info("ai billing platform key stored", { keyId: issued.keyId, grantedUsd: issued.grantedUsd });
    return this.billing();
  }

  /** relay 报的这把 key 的上限变了（管理员加赠）⇒ 跟着改账面；同一把 key，不动 billingRevision（席位不用换）。别的 key / 没变 ⇒ false。 */
  updatePlatformGrant(keyId: string, grantedUsd: number): boolean {
    const prev = this.load();
    const p = prev.billing?.platform;
    if (!p || p.kind === "own" || p.keyId !== keyId || !Number.isFinite(grantedUsd) || p.grantedUsd === grantedUsd) return false;
    this.persist({ ...prev, billing: { mode: prev.billing!.mode, platform: { ...p, grantedUsd } } });
    log.info("ai billing platform grant updated", { keyId, grantedUsd });
    return true;
  }

  /** 平台额度下给宿主直起的跑手（Auto-Run 的 review 闸）的 secrets：key 的 env。不看 model：Review 是 claude / codex 时跑手据它走网关，
   *  是 gemini / 自建 model 时跑手不用它。没开 ⇒ null。 */
  keySecrets(): Record<string, string> | null {
    const b = this.load().billing;
    return b?.mode === "platform" && b.platform ? { [PLATFORM_CODEX_KEY_ENV]: b.platform.key } : null;
  }

  /** 平台额度下 Codex 席位的传输：provider 覆盖（argv）+ key（经 seatSecrets 指名放行）。不是 codex 的 model / 没开平台额度 ⇒ 两者皆空。 */
  codexTransport(model: string): { args: string[]; secrets: Record<string, string> | null } {
    const b = this.load().billing;
    if (!(b?.mode === "platform" && b.platform) || this.providerOf(model) !== "codex") return { args: [], secrets: null };
    return { args: [...PLATFORM_CODEX_ARGS], secrets: { [PLATFORM_CODEX_KEY_ENV]: b.platform.key } };
  }

  /** 平台额度下**每个**席位（claude / codex / gemini / 自建端点）的 secrets：带 key 的 env。席位里起的 review / bugfinder 跑手据此认出模式，
   *  Review 是 Claude / Codex model 时自己走网关（自建端点的 Review 有自己的传输，跑手的 `claudePassEnv(base, transport)` 不看这把 key）。
   *  席位自己的 CLI 不读这个名字：Claude CLI 读 `ANTHROPIC_*`（自建端点席位的传输在 `transportEnv`），codex 只按 `codexTransport` 的
   *  `env_key` 覆盖读它，`agy` 只走绑定的 Google 账号。没开平台额度 ⇒ null。`model` 不再参与判断，参数留给调用方。 */
  seatSecrets(_model: string): Record<string, string> | null {
    return this.keySecrets();
  }

  /** 活目录里 `model` 的 provider；认不出的 id 按前缀猜（与模块级 `providerOf` 同一条兜底）。 */
  private providerOf(model: string): ModelProvider {
    return this.catalog().find((m) => m.id === model)?.provider ?? providerByPrefix(model);
  }

  /** `model` 所属传输的 env（席位 spawn 时并进 extraEnv）：自建端点 ⇒ 按 model id 反查列着它的端点；平台额度（owner 选了且本机持有 key）
   *  ⇒ claude 家的 model 打网关的 Claude Code 兼容端点（codex 家走 `codexTransport`，不在 env 里）；其余 ⇒ 空对象。
   *  `ANTHROPIC_API_KEY` 置空：宿主 env 里若有真 key，CLI 会拿它去打别家端点。 */
  transportEnv(model: string): Record<string, string> {
    // 传输归属先看**活目录**里这个 id 属于谁（review#3 #2：升级后出厂同 id 遮住自建项时，这个 id 是出厂 claude 的，平台额度照样要接管，
    // 不能因为自建名单里还列着它就退成空 env）
    const provider = this.providerOf(model);
    if (provider !== "custom") {
      const b = this.load().billing;
      if (b?.mode === "platform" && b.platform && provider === "claude") {
        return { ANTHROPIC_BASE_URL: PLATFORM_CLAUDE_BASE_URL, ANTHROPIC_AUTH_TOKEN: b.platform.key, ANTHROPIC_API_KEY: "" };
      }
      return {};
    }
    const t = this.reviewTransport(model);
    if (!t) return {};
    return {
      ANTHROPIC_BASE_URL: t.baseUrl,
      ANTHROPIC_AUTH_TOKEN: t.authToken,
      ANTHROPIC_API_KEY: "",
      ...(t.maxContextTokens !== undefined ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(t.maxContextTokens) } : {}),
    };
  }

  /** 自建端点 model 的传输：端点的 base URL、key（没配 key ⇒ 占位 token，与席位同一套口径）与探得的上下文窗口。
   *  `transportEnv` 把它译成席位的 `ANTHROPIC_*`，Review 用同一份译成 `GENKIAI_REVIEW_*`（project-settings.ts `reviewModelEnvironment`）。
   *  不是自建 model（含被出厂同 id 遮住的）⇒ null。 */
  reviewTransport(model: string): { baseUrl: string; authToken: string; maxContextTokens?: number } | null {
    if (this.providerOf(model) !== "custom") return null;
    const entry = customEndpointFor(this.load().customs, model);
    if (!entry) return null;
    // audit @ ee8d3214 R1 · 传输归属以**活目录**为准：保存时拒同 id，但升级后出厂目录新带了一个与已存自建 model 同 id 的档位时，
    // 合并目录让出厂那条胜出（自建那条隐掉），这里若仍按原始 customs 反查，出厂模型的请求会被打到自建端点（带它的 token）。
    if (this.catalog().find((m) => m.id === model)?.provider !== "custom") {
      log.warn("custom model id shadowed by the shipped catalog; not routing to the custom endpoint", { model, endpoint: entry.endpoint });
      return null;
    }
    // 自建模型的真实上下文窗口（`refreshCustomWindows` 从 `/v1/models` 的 max_model_len 探得）并进 CLI 的
    // `CLAUDE_CODE_MAX_CONTEXT_TOKENS`：否则 CLI 认不出这个 model id，上下文窗口回落到 200K 默认，
    // 自动压缩（`CLAUDE_CODE_AUTO_COMPACT_WINDOW` 被 min(窗口, 1M) 钳回 200K）每轮压完立刻再满 → "Autocompact is thrashing"。
    const window = validModelWindow(entry.models.find((m) => m.id === model)?.window);
    return { baseUrl: entry.endpoint, authToken: entry.apiKey ?? CUSTOM_PLACEHOLDER_TOKEN, ...(window !== undefined ? { maxContextTokens: window } : {}) };
  }

  /** Review 传输的修订号（不含秘密）：base URL、窗口与 key 的摘要的哈希；不是自建 model ⇒ ""。席位复用判据比它：
   *  管理员换了同一条自建 Review model 的端点 / key ⇒ 下一轮换新进程。 */
  reviewTransportRevision(model: string): string {
    const t = this.reviewTransport(model);
    if (!t) return "";
    const keyDigest = createHash("sha256").update(t.authToken).digest("hex");
    return createHash("sha256").update(JSON.stringify([t.baseUrl, t.maxContextTokens ?? null, keyDigest])).digest("hex").slice(0, 16);
  }

  /** 页面「Test」（草稿态，不落盘）：鉴权材料按 typed key > 该 `id` 已存的 key > 占位 token（与 `transportEnv` 同一套口径），
   *  再 `probeCustomEndpoint`。地址不合法抛 `bad_endpoint`；探测失败是**结果**（ok:false），不是异常。 */
  async testEndpoint(input: unknown, deps: { fetch?: typeof fetch; timeoutMs?: number; allowPrivateHost?: boolean } = {}): Promise<CustomEndpointTestResult> {
    const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const endpoint = typeof raw["endpoint"] === "string" ? raw["endpoint"].trim() : "";
    const endpointError = endpoint ? customEndpointError(endpoint) : "Endpoint is required.";
    if (endpointError) throw new ModelConfigError("bad_endpoint", endpointError);
    const stored = typeof raw["id"] === "string" ? this.load().customs.find((c) => c.id === raw["id"]) : undefined;
    const key = raw["apiKey"];
    const typed = typeof key === "string" && key.trim() ? key.trim() : null;
    const keySource: "typed" | "none" | "stored" | "placeholder" = typed ? "typed" : key === null ? "none" : stored?.apiKey ? "stored" : "placeholder";
    const token = typed ?? (keySource === "stored" ? (stored?.apiKey as string) : CUSTOM_PLACEHOLDER_TOKEN);
    const modelRaw = typeof raw["model"] === "string" ? raw["model"].trim() : "";
    const model = modelRaw && MODEL_ID_PATTERN.test(modelRaw) ? modelRaw : null;
    const result = await probeCustomEndpoint({ endpoint, token, model }, deps);
    log.info("custom endpoint test", { id: stored?.id ?? null, url: result.url, probe: result.probe, model, keySource, ok: result.ok, status: result.status, ms: result.ms });
    return result;
  }
}

// ── 进程级单例：models.ts / project-settings.ts / http.ts / 三席都从这里取活目录 ──────────────────
let current = new ModelConfigStore({ dataDir: null });

/** 启动时接上 dataDir（studio.ts，**早于 openDb**）。夹具不调 ⇒ 内存态 = 出厂目录。 */
export function initModelConfig(deps: ModelConfigStoreDeps): ModelConfigStore {
  current = new ModelConfigStore(deps);
  const shadowed = current.shadowedCustomIds();
  if (shadowed.length) log.warn("custom model ids shadowed by the shipped catalog; they route to Claude / Codex, not to their endpoint", { shadowed });
  // 启动补探一次自建模型窗口（best-effort，不阻塞启动）：端点在线就把 CLAUDE_CODE_MAX_CONTEXT_TOKENS 的值备好。
  current.autoRefreshWindows();
  return current;
}

export function modelConfig(): ModelConfigStore {
  return current;
}

export function currentCatalog(): readonly ModelOption[] {
  return current.catalog();
}

/** Which providers this host definitively cannot run. Production wires it at boot (studio.ts: Gemini when the agent is
 *  connected and does not declare the Gemini capability). Default: none. An unknown state (agent offline) must answer false. */
let unavailableProviderGate: (provider: ModelProvider) => boolean = () => false;

export function setUnavailableProviderGate(gate: (provider: ModelProvider) => boolean): void {
  unavailableProviderGate = gate;
}

/**
 * The live catalog without the models of a provider this host definitively cannot run. New choices use it: project
 * settings validation (`parseProjectSettings`) and the pickers of both clients (`/api/meta`, project settings GET).
 * A choice that is already stored keeps working against `currentCatalog()`: repair, routing (`providerOf`) and labels.
 */
export function selectableCatalog(): readonly ModelOption[] {
  const live = currentCatalog();
  const blocked = new Map<ModelProvider, boolean>();
  const isBlocked = (provider: ModelProvider): boolean => {
    let hit = blocked.get(provider);
    if (hit === undefined) {
      try {
        hit = unavailableProviderGate(provider);
      } catch {
        hit = false;
      }
      blocked.set(provider, hit);
    }
    return hit;
  };
  return live.some((m) => isBlocked(m.provider)) ? live.filter((m) => !isBlocked(m.provider)) : live;
}

/** Legacy Assistant editors read the fixed effort from /api/meta. Keep compatibility at this wire boundary. */
export function modelCatalogForMeta(catalog: readonly ModelOption[]) {
  return catalog.map((m) => {
    if (!m.defaultFor?.includes("staff") || m.efforts.includes(ASSISTANT_EFFORT)) return m;
    return { ...m, projectEfforts: m.efforts, efforts: orderEfforts(m.provider, [...m.efforts, ASSISTANT_EFFORT]) };
  });
}

/** 席位 extraEnv 的那一小块：自建模型 ⇒ 它那条端点的 base URL + token；平台额度下 claude 家的模型 ⇒ 网关端点 + 这个 Space 的 key；其余 ⇒ 空。三席都按**本轮的 model id** 传。 */
export function customTransportEnv(model: string): Record<string, string> {
  return current.transportEnv(model);
}

/** Review 传输的修订号（`ModelConfigStore.reviewTransportRevision`，不含秘密）。 */
export function customReviewTransportRevision(model: string): string {
  return current.reviewTransportRevision(model);
}

/** Review model 的自建端点传输（`ModelConfigStore.reviewTransport`）；不是自建 model ⇒ null。 */
export function customReviewTransport(model: string): { baseUrl: string; authToken: string; maxContextTokens?: number } | null {
  return current.reviewTransport(model);
}

/** 2026-10-25 · 平台额度下 Codex 席位的 provider 覆盖（argv）与 key（seatSecrets）；codex-session spawn 时并入。其余 ⇒ 空。 */
export function platformCodexTransport(model: string): { args: string[]; secrets: Record<string, string> | null } {
  return current.codexTransport(model);
}

/** 2026-10-25 · 平台额度下每个席位要指名放行的 secrets（key 的 env）；Claude、Codex、Gemini 三种席位 spawn 时与租户绑定的 seatSecrets 合并。其余 ⇒ null。 */
export function platformSeatSecrets(model: string): Record<string, string> | null {
  return current.seatSecrets(model);
}

/** 2026-10-25 · owner 选了平台额度且本机持有 key。 */
export function platformBillingActive(): boolean {
  return current.platformActive();
}

/** 2026-10-25 · 计费段的变更计数：长活席位的复用判据（模式切换 / 换 key ⇒ 下一轮前重建）。 */
export function platformBillingRevision(): number {
  return current.billingRevision();
}

/** 2026-10-25 · 宿主直起的 review 跑手（gate-host.ts runNode）要指名放行的 secrets；没开平台额度 ⇒ null。 */
export function platformKeySecrets(): Record<string, string> | null {
  return current.keySecrets();
}

/** 目录不认得的 model id 按前缀猜 provider：gpt-* = codex，gemini-* = gemini，其余 claude。 */
function providerByPrefix(model: string): ModelProvider {
  return model.startsWith("gpt-") ? "codex" : model.startsWith("gemini-") ? "gemini" : "claude";
}

/** 目录里认得的 provider；认不出的 id 按前缀猜（`providerByPrefix`）。 */
export function providerOf(model: string): ModelProvider {
  return currentCatalog().find((m) => m.id === model)?.provider ?? providerByPrefix(model);
}

/** 这个 provider 的席位由哪个 CLI 驱动：custom 走 Claude CLI；其余各归各家。 */
export function transportOf(provider: ModelProvider): "claude" | "codex" | "gemini" {
  return provider === "custom" ? "claude" : provider;
}

/** audit @ 2deeb563 F2 · Claude CLI 传输上的**额度归因** provider：自建端点 ⇒ `null`（端点原样转出的 spend-limit 文案
 *  过得了 `isCliUsageLimitRejection`，但那不是 Claude 账号的额度 —— 进了 sink 会切 Claude 账号 + 重启服务，治不了自建端点；
 *  只落日志）；其余 ⇒ claude。Codex 传输（CodexAppSession）自己归 codex，不经这里。三席构造 CliStreamSession 时都传。
 *  gemini ⇒ `null`：Gemini 的额度不是 Claude 账号的额度，绝不能据它切 Claude 账号。 */
export function cliUsageProviderOf(provider: ModelProvider): "claude" | null {
  // 2026-10-25 · 平台额度下 claude 家的席位打的是网关：402（额度用完）/ 429 不是 Claude 账号的额度，同自建端点只落日志
  return provider === "custom" || provider === "gemini" || (provider === "claude" && current.platformActive()) ? null : "claude";
}

export type { CatalogProvider };
