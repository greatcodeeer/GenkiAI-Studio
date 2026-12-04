import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, refreshMeta, useToastStore, assistantPinFor, cliProviderLabel, effortForModel, effortLabel, effortsFor, mergeModelCatalog, modelLabel, modelsFor, CUSTOM_EFFORT_MAX, CUSTOM_ENDPOINT_MAX, CUSTOM_NAME_MAX, MODEL_CATALOG, MODEL_ID_PATTERN, customEffortError, customEndpointError, normalizeModelEntry, sameProviderConfig } from "@genkiai-studio/shared";
import type { AssistantModelInput, AssistantModelSetting, CatalogProvider, CustomEndpointConfig, CustomEndpointTestResult, ModelListEntry, ModelOption, ModelProvider, ProviderModelConfig, SpaceModelConfigInput, SpaceModelConfigView } from "@genkiai-studio/shared";
import { SelectField } from "../common/SelectField.js";
import { t } from "../../i18n.js";

/**
 * 2026-09-22 · **Model configuration**（Ethan：模型选择要能接入自建模型）。2026-09-24 起它是自己的入口（web `ModelConfigModal.tsx`；iOS 是 `mobile/modules/genkiai-chat/ios/Stores/ModelConfigSheet.swift`，逻辑照这份移植，改语义两边同步，
 * 路由族 `/api/space/models*`，服务端 `isSpaceAdmin` 闸）—— 从前它是 T158 Space Config 面里的一段，那套 Space 级平台绑定已整体删除。
 *
 * Claude / Codex 两张卡（出厂目录的 model 列表 + effort 列表，管理员可增删；与出厂一致时卡头挂「Catalog」标签，改过就什么都不挂 ——
 * 同日晚 Ethan：Reset to catalog 没意义，去掉），后面跟**任意多张**（≤ `CUSTOM_ENDPOINT_MAX`）自建端点卡（同日下午 Ethan：「我想添加
 * 两个」）：每张 = 可编辑的名字 + 接口地址 + 可选 API key + 自己的 model / effort 名单，卡头右侧是 Test + Remove。自建卡的 effort
 * 是**手输的自由值**（同日夜 Ethan：「不同模型可能 effort 是 none 或其他字段」，不要只能点亮的预设排）：跟 model id 一样一条条敲进 chip
 * （`CUSTOM_EFFORT_PATTERN` / 最多 `CUSTOM_EFFORT_MAX` 条，页面先拦，服务端再校），原样按输入顺序存、原样进席位的 `--effort`；新卡一条
 * 都没有，可以为空（空 = 席位不传 `--effort`；**不是**「无 effort」——CLI 2.1.278 不带 flag 照发它自己的默认 high，VERIFY 实测）。CLI 自己只认
 * low…max，枚举外的值它告警后按默认跑 —— 名单下面提示一句，不替管理员猜。Test 让服务端按草稿（地址 / 输入框里的 key / 第一条 model）
 * 走 CLI 同一条路探一次（`POST /api/space/models/test`），结果画在地址栏下面；改地址 / key / model 名单就作废，在飞的那次回来
 * 也按序号丢掉（audit @ edfc7a7a F3：徽章不能描述一份已经不存在的草稿）。引擎侧仍只有 model 与 effort
 * 两个动态参数 —— 自建模型只是目录里多一条 provider=custom 的项，传输走 Claude CLI，按 model id 反查端点。
 *
 * 一次整份 Save（服务端整份校验，任何一张不合法整次拒掉）；钉住的档位（目录角色默认 + 本机 env 默认）不可删；
 * key 只往上走一次，回来的视图只有 `hasKey`；已存端点回传服务端铸的 `id`，key 才对得上。保存成功后 `refreshMeta()`：
 * 项目设置页的模型选择即刻换新名单。
 * 被出厂目录遮住的自建 id（升级后撞车，保存时撞不出来）：服务端 `view.shadowed` 下发，chip 标 shadowed + 卡上一条红字提示改名 / 删除（review#2 @ ee8d3214 nit）。
 *
 * Gemini 卡紧跟 Codex 卡，和 Codex 卡一样是 model 名单 + effort 档位（Antigravity CLI，档位取服务端 `effortChoices.gemini`）。
 * 服务端没给某个目录 provider 的 `effortChoices`（旧服务端的 Gemini）⇒ 按空读，那张卡不画 effort 行。自建卡之后是 **Assistant 块**：模型下拉
 * （草稿目录的 `modelsFor("staff")`，第一项「Release default」= `assistant: null`）+ 该模型的 effort 下拉（没有档位不画），
 * 与名单同一次 Save。服务端视图没有 `gemini` / `assistant`（旧服务端）⇒ 这两块不画、保存不发，存的值不动。
 */

type CustomDraft = ProviderModelConfig & {
  /** 本地行键：已存的 = 服务端 id；新加的 = `new-N`（列表 key / 定位用，不上行） */
  key: string;
  id: string | null;
  name: string;
  endpoint: string;
  hasKey: boolean;
  /** 输入框里的新 key（空 = 保留旧 key）；`clearKey` = 保存时清掉旧 key */
  apiKey: string;
  clearKey: boolean;
};
/** `gemini` / `assistant` 只在服务端视图带了它们时才有（旧服务端没有这两个键 ⇒ 不画 Gemini 卡和 Assistant 块，保存也不发）。
 *  `assistant: null` = 跟随出厂默认。 */
type Draft = {
  claude: ProviderModelConfig;
  codex: ProviderModelConfig;
  gemini?: ProviderModelConfig;
  customs: CustomDraft[];
  assistant?: AssistantModelInput | null;
};
type ListProvider = CatalogProvider;
/** 名单操作的目标：目录 provider 或某张自建卡（按行键） */
type Target = ListProvider | { custom: string };

let newSeq = 0;
const clone = (c: ProviderModelConfig): ProviderModelConfig => ({ models: c.models.map((m) => ({ ...m })), efforts: [...c.efforts] });
const customDraftOf = (c: CustomEndpointConfig): CustomDraft => ({ key: c.id, id: c.id, name: c.name, endpoint: c.endpoint, hasKey: c.hasKey, ...clone(c), apiKey: "", clearKey: false });
// 新自建卡一档 effort 都不预选（Ethan：不要默认 low 那一排）；空名单也能保存 = 席位不传 --effort
const newCustomDraft = (): CustomDraft => ({ key: `new-${++newSeq}`, id: null, name: "", endpoint: "", hasKey: false, models: [], efforts: [], apiKey: "", clearKey: false });
// 旧服务端的视图没有 gemini / assistant：类型说它们恒在，这里按可缺席读
const viewGemini = (v: SpaceModelConfigView): ProviderModelConfig | undefined => (v as Partial<SpaceModelConfigView>).gemini ?? undefined;
/** 服务端给的某个 provider 的可选档位；旧服务端没有 `effortChoices.gemini` ⇒ 空。 */
const effortChoicesOf = (v: SpaceModelConfigView, provider: ModelProvider): readonly string[] => (v.effortChoices as Partial<SpaceModelConfigView["effortChoices"]> | undefined)?.[provider] ?? [];
const viewAssistant = (v: SpaceModelConfigView): AssistantModelSetting | undefined => (v as Partial<SpaceModelConfigView>).assistant ?? undefined;
const assistantDraftOf = (a: AssistantModelSetting): AssistantModelInput | null => (a.custom ? { model: a.model, effort: a.effort } : null);
const draftOf = (v: SpaceModelConfigView): Draft => {
  const gemini = viewGemini(v);
  const assistant = viewAssistant(v);
  return {
    claude: clone(v.claude),
    codex: clone(v.codex),
    ...(gemini ? { gemini: clone(gemini) } : {}),
    customs: v.customs.map(customDraftOf),
    ...(assistant ? { assistant: assistantDraftOf(assistant) } : {}),
  };
};
const sameAssistant = (a: AssistantModelInput | null, b: AssistantModelInput | null) => (a === null || b === null ? a === b : a.model === b.model && a.effort === b.effort);
/** 草稿对应的目录（只算目录 provider 的名单；Assistant 只从 Claude 里挑，自建端点不进来）：Assistant 的模型 / effort 选项从这里读，
 *  名单或 effort 一改，选项当场跟着变。与服务端 `currentCatalog()` 同一个合并函数、同一条存法：与出厂一致的名单存成 null
 *  （= 各模型用出厂自己的档位，例如 Sonnet 只有 high），改过的名单整份套到该 provider 的每个模型上。 */
const draftCatalog = (d: Draft, v: SpaceModelConfigView): ModelOption[] => {
  const stored = (p: CatalogProvider): ProviderModelConfig | null => {
    const list = d[p];
    if (!list) return null;
    const shipped = (v.defaults as Partial<SpaceModelConfigView["defaults"]>)[p];
    return shipped && sameLists(list, shipped) ? null : list;
  };
  return mergeModelCatalog({ claude: stored("claude"), codex: stored("codex"), gemini: stored("gemini"), customs: [] }, MODEL_CATALOG, v.pinned);
};
/** 一次保存要发的整份。`gemini` / `assistant` 只在服务端视图带了它们、且管理员这次改了它们时发（缺席 = 服务端原样保留）：
 *  没改的 Assistant 不回传 —— 跟随出厂默认（`custom:false`）时回传视图里的那一对会把出厂默认存成自选；自选没动时回传会把
 *  「删了它用的模型」从 `pinned_model` 变成 `bad_assistant_model`。旧服务端 ⇒ 都不发，存的值不动。 */
export function modelConfigPayload(draft: Draft, view: SpaceModelConfigView): SpaceModelConfigInput {
  const gemini = viewGemini(view);
  const assistant = viewAssistant(view);
  return {
    claude: draft.claude,
    codex: draft.codex,
    ...(gemini && draft.gemini && !sameLists(draft.gemini, gemini) ? { gemini: draft.gemini } : {}),
    customs: draft.customs.map((c) => ({
      ...(c.id ? { id: c.id } : {}),
      name: c.name.trim(),
      endpoint: c.endpoint.trim(),
      models: c.models,
      efforts: c.efforts,
      ...(c.clearKey ? { apiKey: null } : c.apiKey.trim() ? { apiKey: c.apiKey.trim() } : {}),
    })),
    ...(assistant && draft.assistant !== undefined && !sameAssistant(draft.assistant, assistantDraftOf(assistant)) ? { assistant: draft.assistant } : {}),
  };
}
/** 草稿与视图是否不同（Save 键亮不亮）。 */
export function modelConfigDirty(draft: Draft, view: SpaceModelConfigView): boolean {
  const gemini = viewGemini(view);
  const assistant = viewAssistant(view);
  return (
    !!view.providerCorrections?.length ||
    !sameLists(draft.claude, view.claude) ||
    !sameLists(draft.codex, view.codex) ||
    (!!gemini && !!draft.gemini && !sameLists(draft.gemini, gemini)) ||
    draft.customs.length !== view.customs.length ||
    draft.customs.some((c, i) => !sameCustom(c, view.customs[i])) ||
    (!!assistant && !sameAssistant(draft.assistant ?? null, assistantDraftOf(assistant)))
  );
}
export { draftOf as modelConfigDraftOf };
export type { Draft as ModelConfigDraft };
const sameLists = (a: ProviderModelConfig, b: ProviderModelConfig) => sameProviderConfig(a, b);
const sameCustom = (d: CustomDraft, v: CustomEndpointConfig | undefined) =>
  !!v && d.id === v.id && d.name.trim() === v.name && d.endpoint.trim() === v.endpoint && sameLists(d, v) && d.apiKey.trim() === "" && !d.clearKey;
const providerOf = (target: Target): ModelProvider => (typeof target === "string" ? target : "custom");
const EMPTY_LISTS: ProviderModelConfig = { models: [], efforts: [] };
const listsOf = (d: Draft, target: Target): ProviderModelConfig => (typeof target === "string" ? (d[target] ?? EMPTY_LISTS) : (d.customs.find((c) => c.key === target.custom) ?? EMPTY_LISTS));
const patchLists = (d: Draft, target: Target, next: Partial<ProviderModelConfig>): Draft =>
  typeof target === "string" ? { ...d, [target]: { ...(d[target] ?? EMPTY_LISTS), ...next } } : { ...d, customs: d.customs.map((c) => (c.key === target.custom ? { ...c, ...next } : c)) };

export function ModelConfigSection({ view, onSaved }: { view: SpaceModelConfigView; onSaved: (models: SpaceModelConfigView) => void }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(view));
  const [saving, setSaving] = useState(false);
  const push = useToastStore((s) => s.push);
  // 服务端视图换了（保存回执 / 重新加载）⇒ 草稿跟着重置
  useEffect(() => setDraft(draftOf(view)), [view]);

  const dirty = modelConfigDirty(draft, view);
  const endpointErrors = new Map(draft.customs.map((c) => [c.key, customEndpointError(c.endpoint)] as const));
  const anyEndpointError = [...endpointErrors.values()].some(Boolean);

  // 「Test」：按行键记在飞 / 最近一次结果。探的是「地址 + key + 第一条 model」这份草稿：其中任何一项一改（或又点一次 Test）
  // 就 invalidateTest —— 清掉已显示的结果并把该行的序号 +1，在飞的那次请求回来时对不上序号就丢掉，徽章永远只描述当前草稿。
  const [testing, setTesting] = useState<Set<string>>(() => new Set());
  const [tests, setTests] = useState<Map<string, CustomEndpointTestResult>>(() => new Map());
  const testSeq = useRef(new Map<string, number>());
  const invalidateTest = (key: string): number => {
    const seq = (testSeq.current.get(key) ?? 0) + 1;
    testSeq.current.set(key, seq);
    setTests((m) => {
      if (!m.has(key)) return m;
      const next = new Map(m);
      next.delete(key);
      return next;
    });
    return seq;
  };

  const allIds = (): Set<string> => new Set([...draft.claude.models, ...draft.codex.models, ...(draft.gemini?.models ?? []), ...draft.customs.flatMap((c) => c.models)].map((m) => m.id));

  /** 加一条 model id：格式 / 重复（全 Space，含别的自建卡）在这里就拦（服务端还会再校一遍） */
  const addModel = (target: Target, raw: string): boolean => {
    const entry = normalizeModelEntry(raw);
    if (!entry) return false;
    if (!MODEL_ID_PATTERN.test(entry.id)) {
      push({ tone: "error", text: t("models.badId") });
      return false;
    }
    if (allIds().has(entry.id)) {
      push({ tone: "error", text: t("models.dup", { id: entry.id }) });
      return false;
    }
    if (typeof target !== "string") invalidateTest(target.custom); // Test 探的是第一条 model：名单一动，旧结果就不再描述这份草稿
    setDraft((d) => patchLists(d, target, { models: [...listsOf(d, target).models, entry] }));
    return true;
  };
  const removeModel = (target: Target, id: string) => {
    if (typeof target !== "string") invalidateTest(target.custom);
    setDraft((d) => patchLists(d, target, { models: listsOf(d, target).models.filter((m) => m.id !== id) }));
  };
  const toggleEffort = (target: Target, tier: string) =>
    setDraft((d) => {
      const lists = listsOf(d, target);
      const on = lists.efforts.includes(tier);
      const efforts = effortChoicesOf(view, providerOf(target)).filter((e) => (e === tier ? !on : lists.efforts.includes(e)));
      return patchLists(d, target, { efforts });
    });
  /** 自建卡的 effort 手输一条（格式 / 重复 / 条数在这里就拦；服务端还会再校一遍） */
  const addEffort = (target: Target, raw: string): boolean => {
    const value = raw.trim();
    if (customEffortError(value)) {
      push({ tone: "error", text: t("models.badEffort") });
      return false;
    }
    const lists = listsOf(draft, target);
    if (lists.efforts.includes(value)) {
      push({ tone: "error", text: t("models.dup", { id: value }) });
      return false;
    }
    if (lists.efforts.length >= CUSTOM_EFFORT_MAX) {
      push({ tone: "error", text: t("models.effortMax", { n: CUSTOM_EFFORT_MAX }) });
      return false;
    }
    setDraft((d) => patchLists(d, target, { efforts: [...listsOf(d, target).efforts, value] }));
    return true;
  };
  const removeEffort = (target: Target, value: string) => setDraft((d) => patchLists(d, target, { efforts: listsOf(d, target).efforts.filter((e) => e !== value) }));
  const patchCustom = (key: string, next: Partial<CustomDraft>) => setDraft((d) => ({ ...d, customs: d.customs.map((c) => (c.key === key ? { ...c, ...next } : c)) }));
  const addCustom = () => setDraft((d) => (d.customs.length >= CUSTOM_ENDPOINT_MAX ? d : { ...d, customs: [...d.customs, newCustomDraft()] }));
  const removeCustom = (key: string) => {
    invalidateTest(key);
    setDraft((d) => ({ ...d, customs: d.customs.filter((c) => c.key !== key) }));
  };

  const patchEndpoint = (key: string, next: Partial<CustomDraft>) => {
    invalidateTest(key);
    patchCustom(key, next);
  };
  const testCustom = async (c: CustomDraft) => {
    const seq = invalidateTest(c.key);
    setTesting((s) => new Set(s).add(c.key));
    try {
      const r = await api.testSpaceModelEndpoint({
        ...(c.id ? { id: c.id } : {}),
        endpoint: c.endpoint.trim(),
        // 输入框里有新 key 就用它；标了清除 ⇒ 无 key；否则服务端用该 id 已存的 key
        ...(c.clearKey ? { apiKey: null } : c.apiKey.trim() ? { apiKey: c.apiKey.trim() } : {}),
        ...(c.models[0] ? { model: c.models[0].id } : {}),
      });
      // 回来时序号已经变了 = 这期间改过地址 / key / model 名单：结果描述的是一份不存在的草稿，丢掉（audit @ edfc7a7a F3）
      if (testSeq.current.get(c.key) !== seq) return;
      setTests((m) => new Map(m).set(c.key, r));
    } catch (err) {
      if (testSeq.current.get(c.key) !== seq) return;
      push({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting((s) => {
        const next = new Set(s);
        next.delete(c.key);
        return next;
      });
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.saveSpaceModelConfig(modelConfigPayload(draft, view));
      onSaved(r.models);
      // 项目设置页读的是 ServerMeta.modelCatalog ⇒ 立刻刷一遍，新名单不用等下次打开
      void refreshMeta();
      push({ tone: "info", text: t("models.saved") });
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const card = ({ target, title, sub, off, testId, tail, extra }: { target: Target; title: ReactNode; sub: string; off?: boolean; testId: string; tail: ReactNode; extra?: ReactNode }) => {
    const lists = listsOf(draft, target);
    const provider = providerOf(target);
    const pinned = new Set(provider === "custom" ? [] : view.pinned);
    const shadowed = new Set(provider === "custom" ? (view.shadowed ?? []) : []);
    const choices = effortChoicesOf(view, provider);
    return (
      <div className={`space-model-card ${off ? "off" : ""}`} data-testid={testId}>
        <div className="space-model-head">
          <div className="space-model-title">
            {typeof title === "string" ? <span className="cli-acct-provider">{title}</span> : title}
            <span className="space-model-sub">{sub}</span>
          </div>
          <span className="spacer" />
          {tail}
        </div>
        {extra}
        <div className="space-model-grid">
          <span className="space-model-label">{t("models.models")}</span>
          <div className="space-chips">
            {lists.models.map((m) => (
              <span key={m.id} className={`space-chip ${pinned.has(m.id) ? "locked" : ""} ${shadowed.has(m.id) ? "shadowed" : ""}`} title={pinned.has(m.id) ? t("models.pinned") : shadowed.has(m.id) ? t("models.shadowed") : m.label !== m.id ? m.label : undefined}>
                {m.id}
                {pinned.has(m.id) ? (
                  <span className="space-chip-pin" aria-hidden>●</span>
                ) : (
                  <button type="button" className="space-chip-x" aria-label={t("models.remove", { id: m.id })} disabled={saving} onClick={() => removeModel(target, m.id)}>×</button>
                )}
              </span>
            ))}
            <ChipInput placeholder={t("models.add")} disabled={saving} onAdd={(v) => addModel(target, v)} testId={`${testId}-add`} />
          </div>
          {/* 目录卡没有可选档位（旧服务端的 Gemini 不带 effortChoices.gemini）⇒ 不画 effort 行 */}
          {provider !== "custom" && choices.length === 0 ? null : <span className="space-model-label">{t("models.efforts")}</span>}
          {provider !== "custom" && choices.length === 0 ? null : <div className="space-chips">
            {provider === "custom" ? (
              // 自建卡：手输的自由值，跟 model id 一样是 chip + 输入框（没有预设排）
              <>
                {lists.efforts.map((tier) => (
                  <span key={tier} className="space-chip">
                    {tier}
                    <button type="button" className="space-chip-x" aria-label={t("models.remove", { id: tier })} disabled={saving} onClick={() => removeEffort(target, tier)}>×</button>
                  </span>
                ))}
                <ChipInput placeholder={t("models.effortAdd")} disabled={saving} onAdd={(v) => addEffort(target, v)} testId={`${testId}-effort-add`} />
                <span className="space-model-note">{lists.efforts.length === 0 ? t("models.effortsNone") : t("models.effortsFree")}</span>
              </>
            ) : (
              choices.map((tier) => (
                <button key={tier} type="button" className={`space-effort ${lists.efforts.includes(tier) ? "on" : ""}`} aria-pressed={lists.efforts.includes(tier)} disabled={saving} onClick={() => toggleEffort(target, tier)}>
                  {tier}
                </button>
              ))
            )}
          </div>}
        </div>
      </div>
    );
  };

  /** 目录卡卡头右侧：与出厂一致 ⇒ 「Catalog」标签；改过 ⇒ 什么都不挂（Reset to catalog 已去掉） */
  const catalogTail = (provider: ListProvider) => {
    const shipped = (view.defaults as Partial<SpaceModelConfigView["defaults"]>)[provider];
    return shipped && sameLists(listsOf(draft, provider), shipped) ? <span className="cli-acct-tag">{t("models.follows")}</span> : null;
  };

  /** Assistant 块：模型从草稿目录的 `modelsFor("staff")` 里挑（第一项「Release default」= null），effort 是那个模型的档位（没有档位就不画）。 */
  const assistantBlock = () => {
    const catalog = draftCatalog(draft, view);
    const staff = modelsFor("staff", catalog);
    const chosen = draft.assistant ?? null;
    // 出厂默认按出厂目录解析（与 shared assistantEffortFor 无 assistantEffort 时同一口径）
    const release = assistantPinFor(MODEL_CATALOG);
    const releaseLabel = release.effort ? `${release.label} · ${effortLabel(release.effort)}` : release.label;
    const modelOptions = [{ id: "", label: t("models.assistantRelease", { model: releaseLabel }) }, ...staff.map((m) => ({ id: m.id, label: m.label }))];
    const efforts = chosen ? effortsFor(chosen.model, catalog) : [];
    const pickModel = (id: string) =>
      setDraft((d) => ({ ...d, assistant: id ? { model: id, effort: effortForModel(id, d.assistant?.effort ?? release.effort, draftCatalog(d, view)) } : null }));
    return (
      <div className="space-model-card" data-testid="space-model-assistant">
        <div className="space-model-head">
          <div className="space-model-title">
            <span className="cli-acct-provider">{t("models.assistant")}</span>
            <span className="space-model-sub">{t("models.assistantHint")}</span>
          </div>
        </div>
        <div className="space-model-grid">
          <span className="space-model-label">{t("models.assistantModel")}</span>
          <div className="space-model-field">
            <SelectField label={t("models.assistantModel")} value={chosen?.model ?? ""} options={chosen && !staff.some((m) => m.id === chosen.model) ? [...modelOptions, { id: chosen.model, label: modelLabel(chosen.model, catalog) }] : modelOptions} disabled={saving} onChange={pickModel} testId="space-model-assistant-model" />
          </div>
          {chosen && efforts.length > 0 ? (
            <>
              <span className="space-model-label">{t("models.efforts")}</span>
              <div className="space-model-field">
                <SelectField
                  label={t("models.assistantEffort")}
                  value={chosen.effort}
                  options={efforts.map((e) => ({ id: e, label: effortLabel(e) }))}
                  disabled={saving}
                  onChange={(effort) => setDraft((d) => (d.assistant ? { ...d, assistant: { ...d.assistant, effort } } : d))}
                  testId="space-model-assistant-effort"
                />
              </div>
            </>
          ) : null}
        </div>
      </div>
    );
  };

  const customCard = (c: CustomDraft, i: number) => {
    const testId = `space-model-custom-${i}`;
    const endpointError = endpointErrors.get(c.key) ?? null;
    const test = tests.get(c.key) ?? null;
    const off = !c.endpoint.trim() || c.models.length === 0;
    const shadowedHere = c.models.filter((m) => (view.shadowed ?? []).includes(m.id)).map((m) => m.id);
    return card({
      target: { custom: c.key },
      title: (
        <input
          className="space-model-input space-model-name"
          maxLength={CUSTOM_NAME_MAX}
          spellCheck={false}
          placeholder={t("models.customNamePh", { n: i + 1 })}
          aria-label={t("models.customName")}
          value={c.name}
          disabled={saving}
          data-testid={`${testId}-name`}
          onChange={(e) => patchCustom(c.key, { name: e.target.value })}
        />
      ),
      sub: t("models.customSub"),
      off,
      testId,
      tail: (
        <>
          <button type="button" className="ghost-btn" disabled={saving || testing.has(c.key) || !c.endpoint.trim() || !!endpointError} data-testid={`${testId}-test`} onClick={() => void testCustom(c)}>
            {testing.has(c.key) ? t("models.testing") : t("models.test")}
          </button>
          <button type="button" className="ghost-btn danger" disabled={saving} data-testid={`${testId}-remove`} onClick={() => removeCustom(c.key)}>
            {t("models.customRemove")}
          </button>
        </>
      ),
      extra: (
        <div className="space-model-grid">
          <span className="space-model-label">{t("models.endpoint")}</span>
          <div className="space-model-field">
            <input
              className={`space-model-input ${endpointError ? "bad" : ""}`}
              type="url"
              spellCheck={false}
              placeholder={t("models.endpointPh")}
              value={c.endpoint}
              disabled={saving}
              data-testid={`${testId}-endpoint`}
              onChange={(e) => patchEndpoint(c.key, { endpoint: e.target.value })}
            />
            {endpointError ? <span className="space-model-err">{endpointError}</span> : off ? <span className="space-model-note">{t("models.customOff")}</span> : null}
            {shadowedHere.length ? <span className="space-model-err" data-testid={`${testId}-shadowed`}>{t("models.shadowedNote", { ids: shadowedHere.join(", ") })}</span> : null}
            {test ? (
              <span className={test.ok ? "space-model-note ok" : "space-model-err"} data-testid={`${testId}-test-result`} title={test.url}>
                {test.ok ? t("models.testOk", { status: String(test.status ?? "—"), ms: String(test.ms), detail: test.detail }) : t("models.testFail", { detail: test.detail, ms: String(test.ms) })}
              </span>
            ) : null}
          </div>
          <span className="space-model-label">{t("models.key")}</span>
          <div className="space-model-field row">
            <input
              className="space-model-input"
              type="password"
              autoComplete="off"
              placeholder={c.clearKey ? t("models.keyCleared") : c.hasKey ? t("models.keySet") : t("models.keyUnset")}
              value={c.apiKey}
              disabled={saving || c.clearKey}
              data-testid={`${testId}-key`}
              onChange={(e) => patchEndpoint(c.key, { apiKey: e.target.value })}
            />
            {c.hasKey && (
              <button type="button" className={`ghost-btn ${c.clearKey ? "" : "danger"}`} disabled={saving} onClick={() => patchEndpoint(c.key, { clearKey: !c.clearKey, apiKey: "" })}>
                {c.clearKey ? t("common.cancel") : t("models.keyClear")}
              </button>
            )}
          </div>
        </div>
      ),
    });
  };

  const atMax = draft.customs.length >= CUSTOM_ENDPOINT_MAX;
  return (
    <>
      <div className="cli-acct-head" style={{ marginTop: 18 }}>
        <span className="cli-acct-provider">{t("models.title")}</span>
        <span className="status-service-hint">{t("models.hint")}</span>
      </div>
      {view.providerCorrections?.map(({ id, from, to }) => (
        <p className="status-service-hint" key={id}>
          {t("models.providerMoved", { id, from: cliProviderLabel(from), to: cliProviderLabel(to) })}
        </p>
      ))}
      <div className="space-model-cards">
        {card({ target: "claude", title: "Claude", sub: t("models.claudeSub"), testId: "space-model-claude", tail: catalogTail("claude") })}
        {card({ target: "codex", title: "Codex", sub: t("models.codexSub"), testId: "space-model-codex", tail: catalogTail("codex") })}
        {draft.gemini ? card({ target: "gemini", title: "Gemini", sub: t("models.geminiSub"), testId: "space-model-gemini", tail: catalogTail("gemini") }) : null}
        {draft.customs.map(customCard)}
        <div className="space-model-add-row">
          <button type="button" className="ghost-btn" disabled={saving || atMax} data-testid="space-model-custom-new" onClick={addCustom}>
            {t("models.customNew")}
          </button>
          <span className="space-model-note">{atMax ? t("models.customMax", { n: CUSTOM_ENDPOINT_MAX }) : t("models.customHint", { n: CUSTOM_ENDPOINT_MAX })}</span>
        </div>
        {draft.assistant !== undefined ? assistantBlock() : null}
      </div>
      <div className="status-service tenant-push space-model-foot">
        <div className="status-service-copy">
          <span className="status-service-hint">
            {dirty ? t("models.edited") : view.updatedAt ? t("models.updated", { at: new Date(view.updatedAt).toLocaleString() }) : t("models.neverEdited")}
          </span>
        </div>
        <button type="button" className="primary status-service-button" disabled={saving || !dirty || anyEndpointError} data-testid="space-model-save" onClick={() => void save()}>
          {t("models.save")}
        </button>
      </div>
    </>
  );
}

/** 名单尾巴上的输入格：Enter / 失焦提交，提交成功才清空。 */
function ChipInput({ placeholder, disabled, onAdd, testId }: { placeholder: string; disabled: boolean; onAdd: (raw: string) => boolean; testId: string }) {
  const [value, setValue] = useState("");
  const commit = () => {
    if (!value.trim()) return;
    if (onAdd(value)) setValue("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      commit();
    }
  };
  return <input className="space-chip-input" spellCheck={false} placeholder={placeholder} value={value} disabled={disabled} data-testid={testId} onChange={(e) => setValue(e.target.value)} onKeyDown={onKey} onBlur={commit} />;
}
