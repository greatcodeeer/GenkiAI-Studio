/**
 * 插件界面的几块小件（列表与两张页面共用，样式在 app.css 的「Plugins」一段）。Mail 与 iPhone 两页只用这几块拼，长得一样：
 *  - `PluginTile`：装图标的圆角方块。页头 44px（`large`），按三种样子 lit / attention / idle 着色；列表里 36px，不给 `look` ⇒ 中性。
 *  - `PluginAction`：页头右边操作位里的键（关闭键左边）：图标 + 字的安静小键，两页同一个样子；`danger` ⇒ 红字。窄屏只留图标（读屏名不变）。
 *  - `PluginSetup`：还没设好时的居中一栏（两页同宽）：标题、一句说明、内容，主按钮排在内容下面的同一个位置（`primary`），最后是小字说明（`notes`）。
 *  - `PluginState`：转圈 / 空 / 出错的居中一块（图标或菊花、一句标题、一句说明、可选一个键）；铺满它所在的那一格。
 *  - `PluginPane`：铺满内容区的一块（Mail 的两栏、iPhone 的画面），四周同样的留白与圆角；`dark` ⇒ 深底（手机画面）。
 *  - `PluginDot`：一颗状态点（accent / warn / muted）；没有色调就不画。`PluginStatusText`：点 + 一句状态（iPhone 两步标题右边）。
 *  - `PluginStep`：iPhone 设置的一步，卡片里是序号圆 + 标题 + 右边的状态，下面是内容；done ⇒ 序号换成对勾，locked ⇒ 整张变淡、点不动。
 * 都没有 hook。
 */
import type { ReactNode } from "react";
import { IcoMail, IcoSmartphone, IcoSpinner, IcoUploadDone } from "../common/icons.js";
import { pluginStatusLine, type PluginId, type PluginLook, type PluginStatus, type PluginTone } from "./plugin-model.js";

export function PluginTile({ id, look, large = false }: { id: PluginId; look?: PluginLook; large?: boolean }) {
  const size = large ? 24 : 20;
  return (
    <span className={large ? "plugin-tile large" : "plugin-tile"} data-look={look} aria-hidden="true">
      {id === "mail" ? <IcoMail size={size} /> : <IcoSmartphone size={size} strokeWidth={1.5} />}
    </span>
  );
}

export function PluginAction({ icon, label, onClick, danger = false, disabled = false, busy = false, testId }: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  busy?: boolean;
  testId?: string;
}) {
  return (
    <button type="button" className={danger ? "plugin-action danger" : "plugin-action"} title={label} aria-label={label} disabled={disabled} aria-busy={busy || undefined} data-testid={testId} onClick={onClick}>
      {icon}
      <span className="plugin-action-label">{label}</span>
    </button>
  );
}

export function PluginSetup({ title, lead, primary, notes, testId, state, children }: {
  title: string;
  lead: string;
  /** 主按钮那一行（内容下面）；没有就不占位。 */
  primary?: ReactNode;
  /** 最后的小字说明，排在一条发丝线之下。 */
  notes?: string[];
  testId?: string;
  state?: string;
  children?: ReactNode;
}) {
  return (
    <div className="plugin-scroll">
      <section className="plugin-setup" data-testid={testId} data-state={state}>
        <header className="plugin-setup-head">
          <h3 className="plugin-setup-title">{title}</h3>
          <p className="plugin-setup-lead">{lead}</p>
        </header>
        {children}
        {primary && <div className="plugin-setup-primary">{primary}</div>}
        {notes && notes.length > 0 && (
          <footer className="plugin-notes" data-testid={testId ? `${testId}-notes` : undefined}>
            {notes.map((note) => <p key={note}>{note}</p>)}
          </footer>
        )}
      </section>
    </div>
  );
}

export function PluginState({ icon, spin = false, title, text, action, tone, testId }: {
  icon?: ReactNode;
  /** 转圈（代替图标）。 */
  spin?: boolean;
  title: string;
  text?: string;
  action?: ReactNode;
  /** danger ⇒ 标题红字（出错）。 */
  tone?: "danger";
  testId?: string;
}) {
  return (
    <div className="plugin-state" role={spin ? "status" : undefined} data-tone={tone} data-testid={testId}>
      {spin ? <span className="plugin-state-icon"><IcoSpinner size={20} /></span> : icon ? <span className="plugin-state-icon">{icon}</span> : null}
      <p className="plugin-state-title">{title}</p>
      {text && <p className="plugin-state-text">{text}</p>}
      {action}
    </div>
  );
}

export function PluginPane({ dark = false, testId, view, children }: { dark?: boolean; testId?: string; view?: string; children: ReactNode }) {
  return (
    <div className="plugin-pane" data-dark={dark || undefined} data-testid={testId} data-view={view}>
      {children}
    </div>
  );
}

export function PluginDot({ tone, className, testId }: { tone: PluginTone; className?: string; testId?: string }) {
  return tone ? <span className={className ? `plugin-dot ${className}` : "plugin-dot"} data-tone={tone} data-testid={testId} aria-hidden="true" /> : null;
}

export function PluginStatusText({ status, className, testId }: { status: PluginStatus; className: string; testId?: string }) {
  return (
    <span className={className} data-tone={status.tone ?? undefined} data-testid={testId}>
      <PluginDot tone={status.tone} />
      <span className="plugin-status-text">{pluginStatusLine(status)}</span>
    </span>
  );
}

export function PluginStep({ n, title, mark, done = false, locked = false, testId, state, children }: {
  n: number;
  title: string;
  /** 标题右边的状态；锁着的一步不写。 */
  mark?: PluginStatus | null;
  done?: boolean;
  locked?: boolean;
  testId?: string;
  state?: string;
  children: ReactNode;
}) {
  return (
    <section className="plugin-step" aria-label={`${n}. ${title}`} data-testid={testId} data-state={state} data-done={done || undefined} data-locked={locked || undefined} aria-disabled={locked || undefined}>
      <header className="plugin-step-head">
        <span className="plugin-step-badge" aria-hidden="true">{done ? <IcoUploadDone size={12} strokeWidth={2.5} /> : n}</span>
        <h3 className="plugin-step-title">{title}</h3>
        {mark && <PluginStatusText status={mark} className="plugin-mark" testId={testId ? `${testId}-mark` : undefined} />}
      </header>
      <div className="plugin-step-body">{children}</div>
    </section>
  );
}
