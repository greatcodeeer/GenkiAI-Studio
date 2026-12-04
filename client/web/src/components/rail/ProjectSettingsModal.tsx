import { useEffect, useState } from "react";
import { api, confirmDialog, createTeamChoices, defaultCreateTeamId, removeProjectLocal, useAuthStore, useProjectContext, useTeamsStore, useToastStore } from "@genkiai-studio/shared";
import { EMPTY_MODEL_SETTINGS, defaultProjectSettings, modelSettingsOf, projectModelsDirty, reviewProvidersOf, useModelCatalog, type ProjectModelSettings } from "@genkiai-studio/shared";
import { ProjectModelTable } from "./ProjectModelTable.js";
import { ContextRow } from "../panels/ContextRow.js";
import type { ProjectSettings } from "@genkiai-studio/shared";
import { isSubmitEnter } from "../common/keyboard.js";
import { Modal } from "../common/ui.js";
import { Loading, useMinLoading } from "../common/loading.js";
import { t } from "../../i18n.js";

type ProjectSettingsModalProps =
  | {
      mode?: "edit";
      projectId: string;
      projectName: string;
      isMain: boolean;
      onClose: () => void;
    }
  | {
      mode: "create";
      /** T257：归属组由这张表决定（Admin 档 = 不挂任何普通组）；rail 只负责把它翻成请求载荷。 */
      onCreate: (input: { name: string; teamId: string | null } & ProjectModelSettings) => Promise<void>;
      onClose: () => void;
    };

export function ProjectSettingsModal(props: ProjectSettingsModalProps) {
  const createProps = props.mode === "create" ? props : null;
  const editProps = props.mode === "create" ? null : props;
  const isCreate = !!createProps;
  const onClose = props.onClose;
  const isOwner = useAuthStore((s) => s.user?.role === "owner");
  const meta = useAuthStore((s) => s.meta);
  // 2026-09-28（Ethan）：会话上下文 + Compact / New Chat 从 Settings 的 Current 搬到这里（模型表上方）。
  // 2026-09-29（Ethan）：任意项目都挂 —— 数据与动作目标按**本弹窗的项目**取（useProjectContext：活跃项目读实时值，
  // 别的项目按需拉），不再只限活跃项目。新建模式没有项目，传 null 不拉。
  const ctxView = useProjectContext(editProps?.projectId ?? null);
  const canDelete = !!editProps && isOwner && !editProps.isMain;
  const push = useToastStore((s) => s.push);
  const [cfg, setCfg] = useState<ProjectSettings | null>(null);
  const [name, setName] = useState(editProps?.projectName ?? "");
  const [draft, setDraft] = useState<ProjectModelSettings>(EMPTY_MODEL_SETTINGS);
  const [cfgError, setCfgError] = useState(false);
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // 化繁为简 P0（2026-08-25 用户拍板）：新建项目默认只见名字——三个模型下拉是还没开工就要
  // 做的三个专家决策，折进 Advanced（默认值即推荐配置）。编辑模式不折：模型就是那张表的正文。
  const [advancedOpen, setAdvancedOpen] = useState(!isCreate);
  // T257（Ethan 2026-08-14）：新建时能直接选归属组 —— 此前 web 没有这一档，只能先切 rail 的组再建；
  // 而 iOS 那份自造的档位把 Admin 滤掉了。两端现在同调 shared 的同一份判据（缺省跟随当前组，Admin 也是一档）。
  const teams = useTeamsStore((s) => s.teams);
  const activeTeamId = useTeamsStore((s) => s.activeTeamId);
  const teamChoices = createTeamChoices(teams);
  const [teamId, setTeamId] = useState<string | null>(() => defaultCreateTeamId(teams, activeTeamId));
  const effectiveCfg = cfg ? { ...defaultProjectSettings(meta), ...cfg } : isCreate ? defaultProjectSettings(meta) : null;

  useEffect(() => {
    if (!editProps) return;
    let alive = true;
    setCfg(null);
    setCfgError(false);
    void api.getProjectSettings(editProps.projectId).then((settings) => {
      if (!alive) return;
      setCfg(settings);
      setDraft(modelSettingsOf(settings));
    }).catch(() => { if (alive) { setCfgError(true); push({ tone: "error", text: t("settings.loadFailed") }); } });
    return () => { alive = false; };
  }, [editProps?.projectId, push, reload]);
  const { catalog: choices, loaded: catalogLoaded, failed: catalogFailed, retry: retryCatalog } = useModelCatalog(true, cfg?.modelCatalog);
  // 编辑模式一道门等齐三样（设置 / 会话上下文 / 模型目录）再整体出现（2026-09-29 Ethan：不许先出一截再跳）——
  // 此前只等设置：上下文行或 "Loading models…" 后到一步，就在已画好的表单里把模型表往下顶。
  // 失败各自落终态（cfgError / ctxView.failed / catalogFailed）放行，不让菊花永远转。
  // 门**只关一次**：第一次到齐就放行并记下这一轮（项目 + 重试次数），换项目 / 点 Retry 才重新关。之后的后台刷新 ——
  // 右栏 Settings 每 60s 的 refreshMeta、断线重连都会把 catalogLoaded 先打回 false —— 不再把整页收回菊花；刷新期间模型表照旧只是禁用。
  const waiting = (!effectiveCfg && !cfgError) || !ctxView.loaded || (!catalogLoaded && !catalogFailed);
  const gateKey = editProps ? `${editProps.projectId}|${reload}` : "";
  const [openedKey, setOpenedKey] = useState("");
  if (editProps && !waiting && openedKey !== gateKey) setOpenedKey(gateKey);
  const bodyLoading = useMinLoading(!!editProps && openedKey !== gateKey);
  const dirty = isCreate || !!effectiveCfg && projectModelsDirty(draft, effectiveCfg, choices);

  const save = async () => {
    if (!catalogLoaded || saving || deleting || (!isCreate && !effectiveCfg)) return;
    const cleanName = name.trim();
    if (isCreate && !cleanName) {
      push({ tone: "error", text: t("server.nameRequired") });
      return;
    }
    setSaving(true);
    try {
      if (createProps) {
        await createProps.onCreate({ name: cleanName, teamId, ...draft });
      } else if (editProps) {
        await api.setProjectSettings(editProps.projectId, draft.model, draft.effort, draft.chatModel, draft.designModel, draft);
        push({ tone: "success", text: t("settings.updated", { name: editProps.projectName }) });
      }
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("common.saveFailed") });
      setSaving(false);
    }
  };

  const deleteProject = async () => {
    if (!editProps || !canDelete) return;
    const ok = await confirmDialog({
      title: t("settings.deleteTitle", { name: editProps.projectName }),
      body: t("settings.deleteBody"),
      confirmLabel: t("common.delete"),
      danger: true,
      requiredText: editProps.projectName,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await api.deleteProject(editProps.projectId);
      removeProjectLocal(editProps.projectId);
      push({ tone: "success", text: t("settings.deleted", { name: editProps.projectName }) });
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("settings.deleteFailed") });
      setDeleting(false);
    }
  };

  const actions = (
    <div className="ps-actions">
      {canDelete && (
        <button className="danger-btn ps-delete" onClick={() => void deleteProject()} disabled={saving || deleting}>
          {deleting ? <span className="spinner" /> : t("settings.deleteProject")}
        </button>
      )}
      <span className="spacer" />
      <button onClick={onClose} disabled={deleting}>
        {t("common.cancel")}
      </button>
      {isOwner && (
        <button className="primary" onClick={() => void save()} disabled={!catalogLoaded || bodyLoading || saving || deleting || !dirty}>
          {saving ? <span className="spinner" /> : isCreate ? t("common.create") : t("common.save")}
        </button>
      )}
    </div>
  );

  return (
    <Modal onClose={deleting ? () => undefined : onClose}>
      {/* 编辑模式定高（.ps-edit，2026-09-29 Ethan）：弹出即完整高度 —— 菊花居中在内容区、操作条从第一帧就钉在底部，
          数据到齐整表一次出现，弹窗不再从一截矮菊花长成整表。新建模式没有要等的远端数据，仍随内容高。 */}
      <div className={`proj-settings ${isCreate ? "" : "ps-edit"}`.trim()}>
        <div className="ps-head">
          <b>{isCreate ? t("settings.createTitle") : t("settings.title", { name: editProps?.projectName ?? "" })}</b>
        </div>

        {bodyLoading ? (
          <div className="ps-body ps-body-loading"><Loading /></div>
        ) : cfgError ? <div className="ps-body ps-load-error"><p>{t("settings.loadFailed")}</p><button onClick={() => setReload((n) => n + 1)}>Retry</button></div> : !effectiveCfg ? null : (
          <div className="ps-body">
            {!isCreate && <div className="ps-ctx"><ContextRow view={ctxView} /></div>}

            {isCreate && <label className="ps-field">
              <span className="ps-label">{t("settings.projectName")}</span>
              <input
                autoFocus
                value={name}
                placeholder={t("rail.projectNamePlaceholder")}
                onChange={(e) => setName(e.target.value)}
                disabled={saving || deleting}
                onKeyDown={(e) => {
                  if (isCreate && isSubmitEnter(e)) void save();
                }}
              />
            </label>}

            {/* 一档没得选时不画（只有 Admin 组的租户建出来必然 admin-only） */}
            {isCreate && teamChoices.length > 1 && (
              <label className="ps-field">
                <span className="ps-label">{t("settings.team")}</span>
                <select aria-label="Team" value={teamId ?? ""} disabled={saving || deleting} onChange={(e) => setTeamId(e.target.value || null)}>
                  {teamChoices.map((tm) => (
                    <option key={tm.id} value={tm.id}>{tm.name}</option>
                  ))}
                </select>
                <span className="ps-hint">{t("settings.teamHint")}</span>
              </label>
            )}

            {isCreate && (
              <button type="button" className="ps-advanced-toggle" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((v) => !v)}>
                <span className={`ps-advanced-chevron ${advancedOpen ? "open" : ""}`.trim()}>▸</span> {t("settings.advanced")}
                {!advancedOpen && <span className="ps-hint" style={{ marginLeft: 8 }}>{t("settings.advancedHint")}</span>}
              </button>
            )}
            {(!catalogLoaded || catalogFailed) && <div className="ps-load-error"><p>{catalogFailed ? "Could not load models." : "Loading models…"}</p>{catalogFailed && <button onClick={retryCatalog}>Retry</button>}</div>}
            {advancedOpen && <ProjectModelTable value={draft} defaults={effectiveCfg} catalog={choices} reviewProviders={reviewProvidersOf(cfg?.reviewProviders ? cfg : meta)} onChange={setDraft} disabled={!catalogLoaded || !isOwner || saving || deleting} />}
          </div>
        )}

        {actions}
      </div>
    </Modal>
  );
}
