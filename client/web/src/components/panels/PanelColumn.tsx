import { useEffect, useRef, useState } from "react";
import { issueTargetProjectId, parseStaffRoom, setChatView, unresolvedCountOf, useActiveProjectStore, useAuthStore, useChatViewStore, useConnectionStore } from "@genkiai-studio/shared";
import { QueuePanel } from "./QueuePanel.js";
import { NotepadPanel } from "./NotepadPanel.js";
import { StepsPanel } from "./StepsPanel.js";
import { ChangesPanel } from "./ChangesPanel.js";
import { SettingsPanel } from "./SettingsPanel.js";
import { HistoryPanel } from "./HistoryPanel.js";
import { CodePane, LibraryPane } from "../rail/LibraryPane.js";
import type { SpaceActionsProps } from "../rail/AccountHud.js";
import { IcoArrowLeft, IcoTabBoard, IcoTabLibrary, IcoTabSetting } from "../common/icons.js";
import { readWorkspaceSelection, requestWorkspaceNavigation, saveWorkspaceSelection, setCompactWorkspace, useCompactLayout, useWorkspaceRequest, type WorkspaceSelection, type WorkspaceTab } from "../../lib/workspace-navigation.js";
import { DIALOG_LAYERS, PANEL_BODY_LAYERS, usePanelLayout } from "../../lib/panel-layout.js";
import { t } from "../../i18n.js";

type Props = SpaceActionsProps & { onResizerDown?: (e: React.MouseEvent) => void };

export function PanelColumn(props: Props) {
  const projectId = useActiveProjectStore(s => s.projectId);
  const userId = useAuthStore(s => s.user?.id);
  const serverUrl = useAuthStore(s => s.serverUrl);
  const token = useAuthStore(s => s.token);
  const scope = JSON.stringify([serverUrl, userId, projectId]);
  return <WorkspaceColumn key={JSON.stringify([scope, token])} {...props} scope={scope} projectId={projectId} />;
}

function WorkspaceColumn({ scope, projectId, onResizerDown, ...settings }: Props & { scope: string; projectId: string | null }) {
  const [selection, setSelection] = useState(() => readWorkspaceSelection(scope, projectId));
  const ready = useConnectionStore(s => s.ready);
  // 2026-10-10 Ethan（直改）· 没选项目（项目房没有 / 席位房没跟随过项目）⇒ **整个 Board 面**（子 tab 行、面板）
  // 盖一句「Please select a project」，而不是子面板里无限菊花；ready = auth.ok 对账已完成（与 RunStatusPanel noProject 同一判据）。
  const hasIssueTarget = useActiveProjectStore(s => issueTargetProjectId(s) !== null);
  const issueCovered = ready && !hasIssueTarget;
  const queue = useActiveProjectStore(s => s.queue);
  // 在跑的那一类子 tab 亮主绿 + 循环扫光（`.run-live`）：这条信号原先挂在 QueuePanel 自带的 FEATURE/BUG 段控上，
  // 段控并进这条子 tab 之后就丢了 —— 看着 Feature 时看不出 Bug 在跑（Ethan 2026-09-22）。
  const runningType = useActiveProjectStore(s => s.run.state === "running" || s.run.state === "stopping" ? s.run.itemType : undefined);
  // Auto-Run 在跑时 Feature / Bug 两格都不挂未解决数（Ethan 2026-09-27：子 tab 里地方太小）；暂停 / 停下后数字回来
  const runActive = useActiveProjectStore(s => s.run.state === "running" || s.run.state === "stopping");
  const request = useWorkspaceRequest(s => s.request);
  const legacyView = useChatViewStore(s => s.view);
  const isProject = !!projectId && !parseStaffRoom(projectId);
  const pick = (patch: Partial<WorkspaceSelection>) => {
    setSelection(previous => {
      const next = { ...previous, ...patch };
      saveWorkspaceSelection(scope, next);
      return next;
    });
  };

  useEffect(() => {
    // tasks / preview 两个目的地归聊天卡标题行（TaskOverlay / 地球键），这里不消费
    if (!request || !ready || (request.projectId && request.projectId !== projectId) || request.destination === "tasks" || request.destination === "preview") return;
    if (request.destination === "settings") pick({ tab: "settings" });
    if (request.destination === "issue") pick({ tab: "issue" });
    if (request.destination === "history") pick({ tab: "issue", issue: "review", review: "history" });
    useWorkspaceRequest.setState({ request: null });
  }, [request, ready, projectId]);

  // Older in-app callers may still emit ChatView; history belongs to Board, preview to the chat header globe (ChatWorkspaceHeader).
  useEffect(() => {
    if (legacyView === "chat" || legacyView === "preview") return;
    if (legacyView === "history") pick({ tab: "issue", issue: "review", review: "history" });
    setChatView("chat");
  }, [legacyView]);

  const mainTab = (key: WorkspaceTab, label: string, icon: React.ReactNode) => <button role="tab" aria-selected={selection.tab === key}
    className={selection.tab === key ? "on" : ""} onClick={() => pick({ tab: key })}>
    {icon}<span>{label}</span>
  </button>;

  // 2026-10-19 Ethan · 收起态悬停收起键浮出的右栏（lib/panel-layout.ts usePanelLayout.peek）：指针在栏内不收、离开 220ms 收。
  // 右栏开的弹窗 / 菜单还开着时离开（含移出浏览器窗口）不收，等它们关掉再收（`busy`）：栏内的 fixed 子元素（弹窗、右键菜单，指针在上面也算栏内），
  // 与挂在栏外的账号齿轮菜单 portal 及其后续层（`PANEL_BODY_LAYERS`）。那一层关掉时指针若压在右栏 / 收起键上（`:hover`）也不收。
  // 用原生 pointerenter / pointerleave（按 DOM 树）而不是 React 的：React 按组件树算进出，账号菜单是 RunStatusPanel 的 portal，
  // 指针挪进它不算离开右栏、菜单卸下后也补不出那一次离开，浮出的右栏就再也收不回去。
  const colRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const col = colRef.current;
    if (!col) return;
    const busy = () => !!col.querySelector(`${DIALOG_LAYERS}, .gf-ctx-overlay, .library-menu-backdrop`) || !!document.querySelector(PANEL_BODY_LAYERS)
      || col.matches(":hover") || !!document.querySelector(".chat-expand-button:hover");
    const enter = (e: PointerEvent) => usePanelLayout.getState().hoverPanel(true, e.relatedTarget, e.pointerType, busy);
    const leave = (e: PointerEvent) => usePanelLayout.getState().hoverPanel(false, e.relatedTarget, e.pointerType, busy);
    col.addEventListener("pointerenter", enter);
    col.addEventListener("pointerleave", leave);
    return () => { col.removeEventListener("pointerenter", enter); col.removeEventListener("pointerleave", leave); };
  }, []);

  // 2026-11-27 Ethan · ≤900px 单工作面没有 Work / Workspace 那一行：右栏顶行左端一颗返回键回聊天卡（进来走聊天标题行右端的右栏键）
  const compact = useCompactLayout();
  const tabs = <div className="col-tabs workspace-tabs" role="tablist" aria-label="Workspace">
    {mainTab("issue", t("queue.title"), <IcoTabBoard />)}
    {mainTab("library", t("rail.library"), <IcoTabLibrary />)}
    {mainTab("settings", "Setting", <IcoTabSetting />)}
  </div>;

  return <aside className="panel-col" ref={colRef}>
    {onResizerDown && <div className="col-resizer" title={t("panel.resize")} onMouseDown={onResizerDown} />}
    {compact ? <div className="workspace-compact-head">
      <button className="ghost workspace-back-button" title={t("chat.backToChat")} aria-label={t("chat.backToChat")}
        onClick={() => { setCompactWorkspace(false); requestWorkspaceNavigation("chat"); }}>
        <IcoArrowLeft size={22} />
      </button>
      {tabs}
    </div> : tabs}
    {selection.tab === "settings" && <SettingsPanel {...settings} />}
    {selection.tab === "library" && <LibraryPane />}
    {selection.tab === "issue" && (issueCovered ? <div className="q-empty workspace-empty workspace-cover" role="status">{t("queue.selectProject")}</div> : <>
      <div className="issue-workspace-head">
        <div className="workspace-segments" role="tablist" aria-label="Board">
          {/* T258 · Notepad 排在第一位（Ethan 2026-09-20）；落地页仍是 feature，见 workspace-navigation */}
          {(["notepad", "feature", "bug", "review"] as const).map(key => {
            const count = key === "review" || key === "notepad" || runActive ? 0 : unresolvedCountOf(queue, key);
            // 2026-09-28 Ethan（直改）· Feature / Bug 只大写首字母：与同排的 Notepad / Review、iOS 子 tab 同款（此前取 common.* 的全大写）
            const label = key === "review" ? "Review" : key === "notepad" ? t("notepad.title") : key === "feature" ? "Feature" : "Bug";
            return <button key={key} role="tab" aria-selected={selection.issue === key} className={`${selection.issue === key ? `on ${key}` : ""} ${runningType === key ? "run-live" : ""}`.trim()}
              onClick={() => pick({ issue: key })}>{label}{count > 0 && <span className="workspace-count">{count}</span>}</button>;
          })}
        </div>
      </div>
      {/* 门禁卡 2026-09-16 起随其它卡统一弹在聊天窗口（AskCards 一条队），Issue 面不再放 */}
      {selection.issue === "notepad" ? <NotepadPanel /> : selection.issue !== "review" ? <QueuePanel selectedType={selection.issue} onSelectType={issue => pick({ issue })} showTypeTabs={false} /> : <>
        <div className="workspace-review-tabs" role="tablist" aria-label="Review">
          {([ ["steps", "Step"], ["changes", "Diff"], ["history", "History"], ["code", "Code"] ] as const).map(([key, label]) => <button key={key} role="tab"
            aria-selected={selection.review === key} className={selection.review === key ? "on" : ""} onClick={() => pick({ review: key })}>{label}</button>)}
        </div>
        {!isProject ? <div className="q-empty workspace-empty">Pick a project to review its work.</div> :
          selection.review === "steps" ? <StepsPanel /> : selection.review === "changes" ? <ChangesPanel /> : selection.review === "code" ? <CodePane /> : <HistoryPanel key={projectId} projectId={projectId!} />}
      </>}
    </>)}
  </aside>;
}
