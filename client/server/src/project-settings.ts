import type { ProjectModelSettings, ProjectSettings } from "@genkiai-studio/shared/types";
import { EMPTY_MODEL_SETTINGS, PROJECT_MODEL_ROLES, SUBAGENT_FLOOR_ROLES, defaultProjectSettings, modelSettingsOf, projectRoleValue, subagentFloorModel, subagentFloorTitle } from "@genkiai-studio/shared";
import { MODEL_CATALOG, followRetiredModelId, modelsFor, effortsFor, effortForModel, modelLabel, effortLabel } from "@genkiai-studio/shared/models";
import { normalizeEffortSetting, resolveClaudeEffort } from "@genkiai-studio/shared/effort";
import type { StudioDb } from "./db.js";
import type { StudioConfig } from "./config.js";
import { currentCatalog, MERGED_CATALOG_FILE, modelConfig, providerOf, selectableCatalog } from "./model-config.js";
import { DESIGN_MODEL_WHITELIST } from "./models.js";
import type { SeatFile } from "./engine/seat-files.js";

export function projectDefaults(cfg: StudioConfig): ProjectSettings {
  return defaultProjectSettings({ name: "", version: "", googleAuth: false, devLogin: false, engine: cfg.engine,
    defaultModel: cfg.model, defaultEffort: cfg.effort, planModel: cfg.planModel, planEffort: cfg.planEffort,
    chatModel: cfg.chatModel, chatEffort: cfg.chatEffort, reviewModel: cfg.reviewModel, reviewEffort: cfg.reviewEffort });
}
/** 2026-10-26 · 出厂默认换档（Ethan：新建项目 Design = Opus 5.5 xhigh、Dev = Opus 5.5 high；此前 Design = Fable 5.1 xhigh、Dev effort xhigh）。
 *  默认是 Studio 级的，没覆写的角色跟着默认走；Ethan 定「所有现有项目钉在现值」⇒ 升级后第一次启动把每个现有项目当时**实际生效**的
 *  Dev effort / Design 模型写成显式覆写（只写 NULL 的格；Dev 模型 opus 与 Design effort xhigh 的缺省没变，不用钉），之后新建的项目才拿新默认。
 *  一次性（kv 标记），主站与每个 Space 各跑一次，排在 `repairStoredProjectSettings` 之前。env 钉了 STUDIO_EFFORT / STUDIO_PLAN_MODEL 的实例，
 *  旧生效值 = env **原值按旧缺省归一**（与 config.ts 同一规则：空白 / 越界负数 / 目录外的模型 id 都回退）—— 不能拿 cfg 里的值，
 *  `loadConfig()` 已把无效 env 按**新**缺省回退过，直接用会把新值钉给现有项目（audit 9744a9be F1）。席位房行（`staff:<id>`）不是项目，跳过；只在 `projects` 表里、还没有 meta 行的项目也钉。 */
export const PIN_ROLE_DEFAULTS_KV = "migration:pin-role-defaults-20261026";
const PRE_20261026_DEV_EFFORT = "xhigh";
/** The Design default before 2026-10-26 was Claude Fable 5.1; its live successor is what a late-running migration pins (RETIRED_MODEL_IDS). */
const PRE_20261026_DESIGN_MODEL = "claude-fable-5-2";
export function pinRoleDefaultsOnce(db: StudioDb, cfg: StudioConfig, env: NodeJS.ProcessEnv = process.env): { id: string; effort: string | null; designModel: string | null }[] {
  if (db.kvGet(PIN_ROLE_DEFAULTS_KV)) return [];
  const catalog = currentCatalog();
  const oldEffort = resolveClaudeEffort(env["STUDIO_EFFORT"], PRE_20261026_DEV_EFFORT);
  const envDesign = env["STUDIO_PLAN_MODEL"];
  const oldDesign = envDesign && DESIGN_MODEL_WHITELIST.has(envDesign) ? envDesign : PRE_20261026_DESIGN_MODEL;
  const designPinnable = modelsFor("design", catalog).some((m) => m.id === oldDesign);
  const pinned: { id: string; effort: string | null; designModel: string | null }[] = [];
  db.raw.transaction(() => {
    const ids = new Set<string>();
    for (const { id } of db.raw.prepare("SELECT id FROM projects").all() as { id: string }[]) ids.add(id);
    for (const { id } of db.raw.prepare("SELECT id FROM projects_meta").all() as { id: string }[]) if (!id.startsWith("staff:")) ids.add(id);
    for (const id of ids) {
      const before = modelSettingsOf(db.getProjectMeta(id));
      const next = { ...before };
      if (before.effort === null) {
        // 与 projectRoleValue 同一判据：模型不支持 xhigh 的（codex / 自建端点）钉它实际在用的那一档；没有档位的端点（空串）不钉
        const effective = effortForModel(before.model || cfg.model, oldEffort, catalog);
        if (effective) next.effort = effective;
      }
      if (before.designModel === null && designPinnable) next.designModel = oldDesign;
      if (next.effort !== before.effort || next.designModel !== before.designModel) {
        db.setProjectSettings(id, next.model, next.effort, next.chatModel, next.designModel, next);
        pinned.push({ id, effort: next.effort, designModel: next.designModel });
      }
    }
    db.kvSet(PIN_ROLE_DEFAULTS_KV, new Date().toISOString());
  })();
  return pinned;
}
/** Repair only stored overrides; incoming illegal combinations still fail atomically. */
export function normalizeStoredProjectSettings(before: ProjectModelSettings, cfg: StudioConfig): ProjectModelSettings {
  const settings = modelSettingsOf(before);
  const defaults = projectDefaults(cfg);
  for (const role of PROJECT_MODEL_ROLES) {
    // 2026-09-22 · 活目录（出厂 ⊕ Space model configuration）：管理员删掉一档 / 关掉自建端点后，钉着它的覆写归 NULL
    const catalog = currentCatalog();
    if (settings[role.model] && !modelsFor(role.id, catalog).some((m) => m.id === settings[role.model])) settings[role.model] = null;
    const model = settings[role.model] || defaults[role.defaultModel];
    const effort = settings[role.effort];
    if (effort) settings[role.effort] = effortsFor(model, catalog).includes(normalizeEffortSetting(effort)) ? normalizeEffortSetting(effort) : null;
  }
  for (const role of SUBAGENT_FLOOR_ROLES) {
    if (settings[role.model] && !modelsFor(role.id, currentCatalog()).some((m) => m.id === settings[role.model])) settings[role.model] = null;
  }
  return settings;
}
export type RepairedProjectSettings = { id: string; before: ProjectModelSettings; next: ProjectModelSettings };
/** Startup has the instance defaults needed to repair pairs left behind by catalog migration.
 *  Returns every project it rewrote (audit @ edfc7a7a F1): the catalog PUT pushes each one through
 *  `applySettingsChange` (busy streams defer to turn end, chat gets the notice); a repair of the dormant Chat fields stays silent.
 *  Only rows with a stored override show up here — an inherited effort that the catalog just dropped changes
 *  nothing in the db; `ensureStream` compares the effective `--model/--effort` for that (audit @ ee8d3214 R0). */
export function repairStoredProjectSettings(db: StudioDb, cfg: StudioConfig): RepairedProjectSettings[] {
  const repaired: RepairedProjectSettings[] = [];
  db.raw.transaction(() => {
    // 2026-09-20（audit e0200ccd #2）· `projects_meta` 不再是「一行 = 一个项目」：席位房的未读水位
    // （`last_chat_reply_at`）也记在这张表上，id = 房间键 `staff:<id>`（表无外键）。这条枚举因此会
    // 扫到席位行 —— 当下无害：它们的 model/effort 各列全是 NULL，normalize 前后相等，下面的 diff 不成立、
    // 不会写回。新增按 id 假定「这是个项目」的逻辑时，先在这里过滤。
    const rows = db.raw.prepare("SELECT id FROM projects_meta").all() as { id: string }[];
    for (const { id } of rows) {
      const before = modelSettingsOf(db.getProjectMeta(id));
      const next = normalizeStoredProjectSettings(before, cfg);
      if ((Object.keys(next) as (keyof ProjectModelSettings)[]).some((key) => before[key] !== next[key])) {
        db.setProjectSettings(id, next.model, next.effort, next.chatModel, next.designModel, next);
        repaired.push({ id, before, next });
      }
    }
  })();
  return repaired;
}
/** Seats read the Dev role, the chat and scheduled-task seats included (2026-10-13 Ethan: Chat merged into Dev). The Chat
 *  role stays in the data model as dormant fields that no seat reads, so a change to it alone is silent. */
const LIVE_MODEL_ROLES = PROJECT_MODEL_ROLES.filter((role) => role.id !== "chat");
/** Which seats a settings diff reaches: a live role (Design / Dev / Review) or a subagent minimum (it sits in the engine
 *  system prompt) ⇒ `applySettingsChange` (drop the live stream, or defer to turn end when busy; the chat seat compares
 *  model / effort each turn and re-spawns itself); nothing effective changed, or only the dormant Chat fields ⇒ stay silent.
 *  Shared by PATCH /settings and the catalog PUT's repair loop. */
export function settingsChangeScope(before: Partial<ProjectModelSettings>, next: ProjectModelSettings): "engine" | "none" {
  const touched = LIVE_MODEL_ROLES.some((role) => (before[role.model] ?? null) !== next[role.model] || (before[role.effort] ?? null) !== next[role.effort]);
  return touched || SUBAGENT_FLOOR_ROLES.some((role) => (before[role.model] ?? null) !== next[role.model]) ? "engine" : "none";
}
/** Validate the complete candidate before any write; absent PATCH keys preserve overrides.
 *  A retired shipped id (`RETIRED_MODEL_IDS`) is accepted and stored as its successor: a client that still runs an older
 *  catalog keeps sending the old id for a while (Ethan 2026-11-10, Fable 5.1 → 5.2), and that must not turn into `bad_model`.
 *  Gemini models are valid for Design / Dev / Chat only (`modelsFor`): Review and the two subagent minimums answer `bad_model`.
 *  A Gemini model has no effort tiers, so an effort override on its role is stored as NULL (effective effort "") instead of
 *  answering `bad_effort`: a client that switches the model alone keeps sending the effort it had.
 *  A model that differs from the stored value must be in `selectableCatalog()` (a host that cannot run Gemini answers
 *  `bad_model` for a new Gemini choice); the stored value itself is checked against the live catalog. */
export function parseProjectSettings(body: unknown, cfg: StudioConfig, before: ProjectModelSettings = EMPTY_MODEL_SETTINGS):
  { settings: ProjectModelSettings; error?: never } | { error: "bad_model" | "bad_effort"; settings?: never } {
  const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const stored = normalizeStoredProjectSettings(before, cfg);
  const settings = { ...stored };
  const defaults = projectDefaults(cfg);
  // A new choice must be selectable on this host (`selectableCatalog`); the value the project already stores stays valid
  // against the live catalog, so saving other fields of a project that keeps a model this host cannot run does not fail.
  const selectable = selectableCatalog();
  for (const role of PROJECT_MODEL_ROLES) {
    for (const key of [role.model, role.effort]) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      const raw = input[key];
      if (raw !== null && typeof raw !== "string") return { error: key === role.model ? "bad_model" : "bad_effort" };
      settings[key] = typeof raw === "string" ? (key === role.effort ? normalizeEffortSetting(raw) : followRetiredModelId(raw.trim())) || null : null;
    }
    const model = settings[role.model] || defaults[role.defaultModel];
    const choices = settings[role.model] === stored[role.model] ? currentCatalog() : selectable;
    // Only an override is checked. An inherited instance default (STUDIO_MODEL, STUDIO_PLAN_MODEL, STUDIO_CHAT_MODEL) is not
    // checked against `selectableCatalog()`: a Gemini default on a host that cannot run Gemini gives a seat start that fails
    // with the agent's ENOTSUP reason.
    if (settings[role.model] && !modelsFor(role.id, choices).some((m) => m.id === model)) return { error: "bad_model" };
    if (providerOf(model) === "gemini") settings[role.effort] = null;
    const effort = settings[role.effort];
    if (effort && !effortsFor(model, currentCatalog()).includes(normalizeEffortSetting(effort))) return { error: "bad_effort" };
  }
  for (const role of SUBAGENT_FLOOR_ROLES) {
    if (!Object.prototype.hasOwnProperty.call(input, role.model)) continue;
    const raw = input[role.model];
    if (raw !== null && typeof raw !== "string") return { error: "bad_model" };
    settings[role.model] = typeof raw === "string" ? followRetiredModelId(raw.trim()) || null : null;
    if (settings[role.model] && !modelsFor(role.id, currentCatalog()).some((m) => m.id === settings[role.model])) return { error: "bad_model" };
  }
  return { settings };
}
/** The one line people see in chat after a settings save (Ethan 2026-09-20: just say the model changed). Compares
 * effective values, so clearing an override back to the same default says nothing role-specific. */
export function describeSettingsChange(before: Partial<ProjectModelSettings>, next: ProjectModelSettings, cfg: StudioConfig): string {
  const defaults = projectDefaults(cfg);
  const lines: string[] = [];
  for (const role of LIVE_MODEL_ROLES) {
    const was = projectRoleValue(modelSettingsOf(before), defaults, role, currentCatalog());
    const now = projectRoleValue(next, defaults, role, currentCatalog());
    if (was.model !== now.model) lines.push(`${role.label} model switched to ${modelLabel(now.model, currentCatalog())}.`);
    else if (was.effort !== now.effort) lines.push(`${role.label} effort set to ${effortLabel(now.effort)}.`);
  }
  for (const role of SUBAGENT_FLOOR_ROLES) {
    const now = subagentFloorModel(next, defaults, role);
    if (subagentFloorModel(modelSettingsOf(before), defaults, role) !== now) lines.push(`${subagentFloorTitle(role)} switched to ${modelLabel(now, currentCatalog())}.`);
  }
  return lines.join(" ") || "Model settings updated.";
}
/** The project's subagent minimum as a seat prompt section (Ethan 2026-10-05: prompt guidance is enough, no spawn-time
 *  enforcement; model only, the Agent tool takes no effort). The engine system prompt carries it (a settings change drops the
 *  stream: `settingsChangeScope`; `ensureStream` also compares the rendered text, so a catalog label edit rebuilds too). The
 *  scheduled-task seat builds it each run; the chat seat sends it in the fresh prompt and again in a continuation when it
 *  differs from what the session has. */
export function subagentFloorSection(settings: Partial<ProjectModelSettings>, cfg: StudioConfig): string {
  const defaults = projectDefaults(cfg);
  const catalog = currentCatalog();
  const lines = SUBAGENT_FLOOR_ROLES.map((role) => {
    const model = subagentFloorModel(modelSettingsOf(settings), defaults, role);
    const alias = role.provider === "claude" ? model.match(/^claude-([a-z]+)-/)?.[1] : undefined;
    return `- ${role.label} subagents: ${modelLabel(model, catalog)} (\`${model}\`${alias ? `, Agent tool alias \`${alias}\`` : ""}) or a stronger ${role.label} model.`;
  });
  return `## Subagent minimum (project setting)
Every subagent that you start for this project uses at least this model. This applies to the Agent tool, Workflow agents and any \`claude\` or \`codex\` CLI run that you start yourself.
${lines.join("\n")}
- Set the model on every Agent and Workflow agent call. Some built-in agent types use a weaker model when you omit it.
- Do not choose a weaker model to save time or quota.
- The review and bugfinder CLIs run on the project's Review model, which this seat's environment already carries (\`GENKIAI_REVIEW_MODEL\` and its tier); do not pass them a model.`;
}
export function reviewSettings(settings: Partial<ProjectModelSettings>, cfg: StudioConfig) {
  const model = settings.reviewModel ?? cfg.reviewModel;
  return { model, effort: effortForModel(model, normalizeEffortSetting(settings.reviewEffort ?? cfg.reviewEffort), currentCatalog()) };
}
/** The review CLI's model / effort for this seat (its catalog comes as a seat file: `reviewEnvFiles`). */
export function reviewEnvironment(settings: Partial<ProjectModelSettings>, cfg: StudioConfig): Record<string, string> {
  const selected = reviewSettings(settings, cfg);
  return {
    GENKIAI_REVIEW_MODEL: selected.model,
    GENKIAI_REVIEW_EFFORT: selected.effort,
  };
}
/**
 * review CLI 的合并模型目录（1-8）：`GENKIAI_MODEL_CATALOG_PATH` 指向的文件由会话在 spawn 前经接入端写进席位临时区（seat-files.ts），
 * 环境变量里是工作机上的机器路径 —— 从前指 `<dataDir>/model-catalog.json`（Studio 的数据目录，拆机后工作机上没有）。
 * 内容总是活目录（管理员编过的名单 review CLI 才看得见）；内存态就是出厂目录，不再回落发布树里那份文件。
 */
export function reviewEnvFiles(): Record<string, SeatFile> {
  return { GENKIAI_MODEL_CATALOG_PATH: { name: MERGED_CATALOG_FILE, content: modelConfig().mergedCatalogJson() } };
}
export { MODEL_CATALOG };
