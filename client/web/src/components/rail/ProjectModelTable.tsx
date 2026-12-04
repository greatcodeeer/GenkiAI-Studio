import { PROJECT_MODEL_ROLES, SUBAGENT_FLOOR_ROLES, projectRoleValue, pickProjectRole, subagentFloorModel, subagentFloorTitle, pickSubagentFloor, modelsFor, reviewModelsFor, effortsFor, effortLabel, type ProjectModelSettings, type ProjectSettings, type ModelOption, type ModelProvider } from "@genkiai-studio/shared";
import { SelectField } from "../common/SelectField.js";
/** `reviewProviders` = what this Studio admits for Review (`reviewProvidersOf(meta)`: an older Studio ⇒ Claude and Codex only). */
export function ProjectModelTable({ value, defaults, catalog, reviewProviders, onChange, disabled }: {
  value: ProjectModelSettings; defaults: ProjectSettings; catalog: readonly ModelOption[]; reviewProviders: readonly ModelProvider[]; onChange: (value: ProjectModelSettings) => void; disabled: boolean;
}) {
  return <div className="project-model-table" role="group" aria-label="Project models">
    {/* 2026-10-13 Ethan · Chat 模型并入 Dev：面板不再单列 Chat（对话 / 定时任务席随 Dev 模型）。chat 角色仍留在数据模型里当休眠字段。 */}
    {PROJECT_MODEL_ROLES.filter((role) => role.id !== "chat").map((role) => {
      const selected = projectRoleValue(value, defaults, role, catalog);
      return <div className="project-model-row" key={role.id} data-model-role={role.id}>
        <span className="project-model-role">{role.label}</span>
        <span className="project-model-caption" aria-hidden="true">Model</span>
        <SelectField label={`${role.label} model`} testId={`ps-${role.id}-model`} value={selected.model} options={role.id === "review" ? reviewModelsFor(catalog, { reviewProviders }) : modelsFor(role.id, catalog)} disabled={disabled} onChange={(v) => onChange(pickProjectRole(value, defaults, role, "model", v, catalog))} />
        <span className="project-model-caption" aria-hidden="true">Effort</span>
        <SelectField label={`${role.label} effort`} testId={`ps-${role.id}-effort`} value={selected.effort} options={effortsFor(selected.model, catalog).map((id) => ({ id, label: effortLabel(id) }))} disabled={disabled} onChange={(v) => onChange(pickProjectRole(value, defaults, role, "effort", v, catalog))} />
      </div>;
    })}
    {/* 2026-10-05（Ethan）· 子代理下限：席位给自己起的子代理至少用这个模型（只进提示词，不在 spawn 时拦；Agent 工具没有 effort，所以只有模型） */}
    <div className="project-model-group" data-testid="ps-subagent-floor">
      <span className="project-model-role">Subagent minimum</span>
      <span className="project-model-caption">Seats do not start subagents below this.</span>
    </div>
    {SUBAGENT_FLOOR_ROLES.map((role) => <div className="project-model-row project-model-floor" key={role.id} data-model-role={role.id}>
      <span className="project-model-role">{role.label}</span>
      <span className="project-model-caption" aria-hidden="true">Model</span>
      <SelectField label={`${subagentFloorTitle(role)} model`} testId={`ps-${role.id}-model`} value={subagentFloorModel(value, defaults, role)} options={modelsFor(role.id, catalog)} disabled={disabled} onChange={(v) => onChange(pickSubagentFloor(value, defaults, role, v))} />
    </div>)}
  </div>;
}
