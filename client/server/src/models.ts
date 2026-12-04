import { CHAT_MODELS, CLAUDE_MODELS, DESIGN_MODELS, DEV_MODELS, MODEL_PROVIDERS, modelIds, modelsFor, REVIEW_MODELS, STAFF_MODELS, type ModelProvider, type ModelRole } from "@genkiai-studio/shared/models";
import { currentCatalog, providerOf } from "./model-config.js";
/**
 * 模型档位白名单 —— **由共享阵容派生**（T164）。
 *
 * 从前这里是三串字面量，而 web / iOS 又各自在组件里抄了一份局部 `const`（且两份已经漂开）。
 * 注释当时写着"调整阵容只改这里"，那句话对**校验**是真的、对**界面**从来不是 ——
 * staff 席的 model 因此一直是个没有名单可选、也没人校验的裸文本框。
 * 现在阵容的**唯一声明**在 `@genkiai-studio/shared/models`，这里只做"哪些 id 算合法"的收口，
 * 那句话才真的成立。
 *
 * 2026-09-22 · 两层：下面这几个 `Set` 是**出厂目录**（config.ts 在启动时归一 env 指定的默认模型 —— 那时
 * Space 的 Model configuration 还没接上，且 env 默认本来就该指向出厂档位）；**运行期**一律走
 * `modelWhitelist(role)` / `providerForModel`（出厂目录 ⊕ 管理员编的名单 ⊕ 自建端点，见 model-config.ts）。
 *
 * 消费方：config env 归一化（出厂集合）；http 写入校验、db 启动迁移、staff 写入校验（活集合）。
 */
export const CLAUDE_MODEL_WHITELIST = new Set(modelIds(CLAUDE_MODELS));
export const DEV_MODEL_WHITELIST = new Set(modelIds(DEV_MODELS));
export const CHAT_MODEL_WHITELIST = new Set(modelIds(CHAT_MODELS));
/** DESIGN 阶段（规划窗口）的 model 白名单（2026-09-09）——项目级可配，NULL = 跟随全局 `cfg.planModel`。 */
export const DESIGN_MODEL_WHITELIST = new Set(modelIds(DESIGN_MODELS));
/** staff 席位的 model 白名单（T164）—— 由目录按 Claude 传输能力筛选。 */
export const STAFF_MODEL_WHITELIST = new Set(modelIds(STAFF_MODELS));

export const REVIEW_MODEL_WHITELIST = new Set(modelIds(REVIEW_MODELS));

/** 活白名单（按角色过滤活目录）：每次调用现算 —— 管理员保存名单后下一次校验就生效。 */
export function modelWhitelist(role: ModelRole): Set<string> {
  return new Set(modelIds(modelsFor(role, currentCatalog())));
}

export type { ModelProvider };
/** The providers the Review role admits (`ServerMeta.reviewProviders`): each provider `modelsFor("review")` keeps. */
export function reviewProviders(): ModelProvider[] {
  return MODEL_PROVIDERS.filter((provider) => modelsFor("review", [{ id: "probe", label: "probe", provider, efforts: [] }]).length > 0);
}
export function providerForModel(model: string): ModelProvider {
  return providerOf(model);
}
