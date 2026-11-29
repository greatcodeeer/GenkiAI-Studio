import { confirmDialog, setProjectPhase, useActiveProjectStore, useProjectsStore, PHASE_ORDER } from "@genkiai-studio/shared";
import type { ProjectPhase } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";

const LABEL: Record<ProjectPhase, string> = {
  design: "Design",
  develop: "Develop",
  verify: "Verify",
  deploy: "Deploy",
  maintain: "Maintain",
};

/** 项目生命周期 stepper（竖排，Step 面板顶部）—— 服务端硬门禁的可视化。
 *  前进只能走 gate 审批（聊天区的 Gate 卡）；这里只提供人向回拨/重置。 */
export function PhaseStepper() {
  const projectId = useActiveProjectStore((s) => s.projectId);
  const phaseState = useActiveProjectStore((s) => s.phaseState);
  const loading = useActiveProjectStore((s) => s.loading);
  const projects = useProjectsStore((s) => s.projects);
  const isMain = projects.find((p) => p.id === projectId)?.isMain ?? false;
  if (!projectId || isMain) return null;

  // 快照未到时 phaseState 还是 EMPTY_PHASE 缺省值——渲染骨架而非假 DESIGN
  // （用户曾据此误信"已回拨到 DESIGN"，见 PhotoBazinga 事故）
  const pending = loading || phaseState.updatedAt === 0;
  const cur = pending ? -1 : PHASE_ORDER.indexOf(phaseState.phase);
  const gatesApproved = !pending && Object.keys(phaseState.gates).length > 0;

  const regress = async (target: ProjectPhase) => {
    const ok = await confirmDialog({
      title: t("phase.regressTitle", { phase: LABEL[target] }),
      body: target === "design" ? t("phase.regressBodyDesign") : t("phase.regressBody"),
      confirmLabel: t("phase.regressConfirm"),
      danger: true,
    });
    if (ok) setProjectPhase(target);
  };

  return (
    <div className="phase-stepper-v" title={t("phase.title")} style={pending ? { opacity: 0.45, pointerEvents: "none" } : undefined}>
      {PHASE_ORDER.map((p, i) => {
        const state = i === cur ? "cur" : i < cur ? "done" : "todo";
        // 更早阶段可回拨；DESIGN 内已有闸记录时，点 Design 本行 = 重置三闸重新确认
        const clickable = i < cur || (i === cur && p === "design" && gatesApproved);
        return (
          <button
            key={p}
            className={`psv-row ${state} ${clickable ? "clickable" : ""}`}
            disabled={!clickable}
            title={
              clickable
                ? i === cur
                  ? t("phase.resetGatesTitle")
                  : t("phase.regressHint", { phase: LABEL[p] })
                : LABEL[p]
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void regress(p)}
          >
            <span className="psv-rail">
              <span className="psv-dot" />
            </span>
            <span className="psv-name">{LABEL[p]}</span>
            {p === "design" && (
              <span className="ps-gates" title={t("phase.gatesHint")}>
                {(["A", "B", "C"] as const).map((g) => {
                  const rec = phaseState.gates[g];
                  return (
                    <span
                      key={g}
                      className={`ps-gate ${rec ? "ok" : ""}`}
                      title={rec ? t("phase.gateApproved", { gate: g, by: rec.by }) : t("phase.gatePending", { gate: g })}
                    >
                      {g}
                    </span>
                  );
                })}
              </span>
            )}
          </button>
        );
      })}
      {/* 化繁为简 P0（2026-08-25）：推进方法从 tooltip 上屏——"后面的阶段为什么点不了"
          此前没有任何一处可见文字解释，触屏设备连 title 都拿不到。 */}
      <div className="psv-explain">{t("phase.explain")}</div>
    </div>
  );
}
