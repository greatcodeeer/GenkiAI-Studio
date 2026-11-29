import { useState } from "react";
import { shortPhase, useActiveProjectStore } from "@genkiai-studio/shared";
import type { StepGroup } from "@genkiai-studio/shared";
import { IcoCircleCheck } from "../common/icons.js";
import { PhaseStepper } from "./PhaseStepper.js";
import { t } from "../../i18n.js";

/** Step tab 内容体：标题/阶段/时间的旧头部整块移除（2026-07-09 用户拍板）——
 *  阶段徽章从 tab 文案下沉到内容首行（Current | MAINTAIN，2026-07-10），时间不再展示。 */
export function StepsPanel() {
  const steps = useActiveProjectStore((s) => s.steps);
  const isEmpty = !steps || (!steps.phase && steps.workstreams.length === 0);

  return (
    <section className="panel steps-panel">
      <PhaseStepper />
      {isEmpty ? (
          <div className="steps-empty">
            {t("steps.emptyA")}
            <br />
            {t("steps.emptyB")}
          </div>
        ) : steps ? (
          <>
            <div className="steps-meta">
              {steps.phase && (
                <div className="kv">
                  <span className="k">{t("steps.current")}</span>
                  <span className="v steps-cur">{shortPhase(steps.phase)}</span>
                </div>
              )}
              {steps.lastAction && (
                <div className="kv">
                  <span className="k">{t("steps.recentAction")}</span>
                  <span className="v">{steps.lastAction}</span>
                </div>
              )}
              {steps.blocker && (
                <div className="kv">
                  <span className="k">{t("steps.blocker")}</span>
                  <span className="v" style={{ color: "var(--warn)" }}>
                    {steps.blocker}
                  </span>
                </div>
              )}
            </div>

            {steps.workstreams.map((g, i) => (
              <Group key={`w${i}`} g={g} defaultOpen={i === activeGroupIndex(steps.workstreams)} />
            ))}
            {steps.verify.length > 0 && (
              <>
                <div className="panel-head" style={{ margin: "12px 0 6px" }}>
                  <span className="t"><IcoCircleCheck size={12} /> {t("steps.acceptance")}</span>
                </div>
                {steps.verify.map((g, i) => (
                  <Group key={`v${i}`} g={g} defaultOpen={false} />
                ))}
              </>
            )}
          </>
        ) : null}
    </section>
  );
}

/** 默认展开第一个未完成的组 */
function activeGroupIndex(groups: StepGroup[]): number {
  const idx = groups.findIndex((g) => g.items.some((it) => !it.done));
  return idx >= 0 ? idx : 0;
}

function Group({ g, defaultOpen }: { g: StepGroup; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const done = g.items.filter((i) => i.done).length;
  const pct = g.items.length ? (done / g.items.length) * 100 : 0;

  return (
    <div className="step-group">
      <div className="g-head" onClick={() => setOpen(!open)}>
        <span style={{ color: "var(--text-3)", fontSize: 10, transform: open ? "rotate(90deg)" : "none", transition: "transform .15s var(--ease)" }}>▶</span>
        <span className="g-title" title={g.title}>
          {g.title}
        </span>
        <span className="g-count">
          {done}/{g.items.length}
        </span>
      </div>
      <div className="g-bar">
        <div style={{ width: `${pct}%`, background: pct === 100 ? "var(--accent)" : "var(--info)" }} />
      </div>
      {open &&
        g.items.map((it, i) => (
          <div key={i} className={`step-item ${it.done ? "done" : ""}`}>
            <span className="box">{it.done ? "✓" : ""}</span>
            <span>{it.text}</span>
          </div>
        ))}
    </div>
  );
}
