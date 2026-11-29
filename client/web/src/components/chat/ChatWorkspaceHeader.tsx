import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { agentLinkWord, canUseIphoneIn, confirmDialog, confirmStopAllTasks, isMyAide, parseStaffRoom, setChatView, stopAllTasks, taskLive, useActiveProjectStore, useAuthStore, useChatViewStore, useConnectionStore, usePluginsStore, useProjectContext, useProjectsStore, useStaffStore } from "@genkiai-studio/shared";
import { IcoArrowUpDown, IcoNotepad, IcoSettings, IcoSidebarLeft, IcoSidebarRight, IcoSmartphone, IcoStopCircle, IcoX } from "../common/icons.js";
import { togglePhoneView, usePhoneView } from "../liveview/phone-view-model.js";
import { confirmProjectNewChat } from "../panels/ContextRow.js";
import { NotepadPanel } from "../panels/NotepadPanel.js";
import { SchedPanel } from "../panels/SchedPanel.js";
import { PreviewLauncher } from "../preview/PreviewLauncher.js";
import { clickSource, pointerMovedIn, usePanelLayout, useRailDrawer } from "../../lib/panel-layout.js";
import { ProjectSettingsModal } from "../rail/ProjectSettingsModal.js";
import { confirmClearStaffChat, StaffModal } from "../rail/StaffModal.js";
import { setCompactWorkspace, useCompactLayout, useWorkspaceRequest } from "../../lib/workspace-navigation.js";
import { t } from "../../i18n.js";
import type { AgentLinkWord, AgentStatusView } from "@genkiai-studio/shared";

/** 链路那个词的 i18n 键（词本身由 shared `agentLinkWord` 定 —— iOS 同一处）。 */
const AGENT_LINK_LABEL: Record<AgentLinkWord, string> = { up: "run.agentLinkUp", reconnecting: "run.agentLinkReconnecting", lost: "run.agentLinkLost", neverConnected: "run.agentLinkNeverConnected" };
function agentLinkLabel(link: Pick<AgentStatusView["link"], "state" | "neverConnected">): string {
  return AGENT_LINK_LABEL[agentLinkWord(link)];
}

/** Hugeicons 圆角方框（iOS 页头键 `ChatPanelsBuilder.Icons` 同一张图、同 1.5 描边、22px）：任务键在框里画两竖线，新对话键画加号 */
const HUGE_FRAME = "M2.5 12c0-4.478 0-6.718 1.391-8.109S7.521 2.5 12 2.5c4.478 0 6.718 0 8.109 1.391S21.5 7.521 21.5 12c0 4.478 0 6.718-1.391 8.109S16.479 21.5 12 21.5c-4.478 0-6.718 0-8.109-1.391S2.5 16.479 2.5 12Z";
function FrameIcon({ children }: { children: ReactNode }) {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d={HUGE_FRAME} />{children}</svg>;
}

export function ChatWorkspaceHeader() {
  const projectId = useActiveProjectStore(s => s.projectId);
  const token = useAuthStore(s => s.token);
  const serverUrl = useAuthStore(s => s.serverUrl);
  const ready = useConnectionStore(s => s.ready);
  // Keying the controls removes overlays before any new room/account can render them.
  return <RoomScope key={JSON.stringify([projectId, token, serverUrl])} projectId={projectId} ready={ready} />;
}

/**
 * 2026-10-14 Ethan · 设置弹窗（项目房 = ProjectSettingsModal，Assistant 房 = StaffModal，与左栏齿轮同一只，权限分支在弹窗里）
 * 跟房间和账号走，不跟连接走：断线重连只重挂标题行（任务面随之关闭），设置弹窗留着，与左栏打开的一样，正在改的内容不丢。
 */
function RoomScope({ projectId, ready }: { projectId: string | null; ready: boolean }) {
  const [settings, setSettings] = useState(false);
  return <>
    <RoomHeader key={String(ready)} projectId={projectId} onSettings={() => setSettings(true)} onTasks={() => setSettings(false)} />
    {settings && <RoomSettings projectId={projectId} onClose={() => setSettings(false)} />}
  </>;
}

function RoomHeader({ projectId, onSettings, onTasks }: { projectId: string | null; onSettings: () => void; onTasks: () => void }) {
  const staffId = projectId ? parseStaffRoom(projectId) : null;
  const project = useProjectsStore(s => s.projects.find(p => p.id === projectId));
  const staff = useStaffStore(s => s.staffs.find(p => p.id === staffId));
  const userId = useAuthStore(s => s.user?.id);
  // 2026-10-11 Ethan · Assistant 房也有定时任务（沿用项目那一套，服务端 cron_jobs.project_id = 房间 key）：任务钮同样画在右上角，
  // 面板在席位房与项目同形（TASKS | LOGS；2026-10-20 起定时任务回执落本房任务房，SchedPanel 不再按房型分支）。
  // 任务钮只剩「在跑」蓝灯（2026-10-13 Ethan：绿留给聊天轮）：任务卡 2026-09-16 起与其它卡统一弹在聊天窗口本身，不再在这里闪黄引人去点面板。
  // 判据单点 shared `taskLive`（与 iOS TaskClockButton 同源）：Auto-Run / cron / **任务房里在途的引擎轮**（Diff 面板 Review
  // 按钮起的那一轮从前两盏灯都照不到，2026-09-18 Ethan）。
  const running = useActiveProjectStore(s => taskLive(s));
  const ready = useConnectionStore(s => s.ready);
  // 3-2 · 工作机链路状态（`agentLink` 帧，事实源 = 服务端 machineState）：不是 up 才画一颗小提示，措辞表是本文件顶部的 AGENT_LINK_LABEL
  const agentLink = useConnectionStore(s => s.agentLink);
  const request = useWorkspaceRequest(s => s.request);
  const [tasks, setTasks] = useState(false);
  // 2026-10-16 Ethan · 标题行右端六键：New chat / Clear chat → Sched → Notepad → Preview 地球 → 设置齿轮 → 收起右栏。
  // Notepad 浮层与任务层互斥（任务层盖满整张卡）；地球复用 Board 的 PreviewLauncher（席位房同 Board：没有项目 ⇒ 置灰）；
  // 收起键的状态在 usePanelLayout（StudioView 据此藏右栏）：收起态下鼠标 / 笔悬停这颗键 ⇒ 右栏浮出（盖在聊天卡右侧、不挤聊天卡），点键 ⇒ 钉住（展开）。
  const [notepad, setNotepad] = useState(false);
  const closeNotepad = useCallback(() => setNotepad(false), []);
  const panelHidden = usePanelLayout(s => s.hidden);
  const togglePanel = usePanelLayout(s => s.toggle);
  const hoverPanelButton = usePanelLayout(s => s.hoverButton);
  // 2026-11-27 Ethan · ≤900px 单工作面没有 Work / Workspace 那一行：同一颗右栏键改成「进右栏」（整格换成右栏，右栏顶行左端的返回键回来），不收起、不浮出
  const compact = useCompactLayout();
  // 2026-10-17 Ethan · ≤1180px 左栏是抽屉：标题行左端的 Work / Assistant 字样换成侧栏键（CSS 按宽度切）。
  // 鼠标挪进键浮出（只认挪进来的 pointerenter：`pointerMovedIn`）、离开收起，触屏 / 键盘点键开 / 收（点键不钉住；悬停浮出时鼠标点键不改变它，键盘 Enter / Space 与触屏点键照样收：`clickSource`；左栏自己开的弹窗开着时抽屉被撑住不收）；抽屉开着时这颗键原位浮在抽屉之上，不随状态挪位（lib/panel-layout.ts useRailDrawer）
  const railOpen = useRailDrawer(s => s.open);
  const toggleRail = useRailDrawer(s => s.toggle);
  const hoverRail = useRailDrawer(s => s.hover);
  // 没选房间（没有活跃房 / 房间对象已不在）右端只留收起 / 展开右栏那一颗，其余五键不画（2026-10-17 Ethan，iOS 聊天页同样；2026-10-18 Ethan 留下收起键）
  const hasRoom = !!project || !!staff;
  // 2026-10-16 Ethan · 地球键只在这里（Board 标题行不再挂）：通知 / 深链的 preview 目的地与旧 ChatView("preview") 都由这一只消费
  const isProject = !!project;
  const [previewRequested, setPreviewRequested] = useState(false);
  const consumePreview = useCallback(() => setPreviewRequested(false), []);
  // 地球菜单画在这张标题行里，而任务层把卡内兄弟元素全设 inert（TaskOverlay）：Preview 导航先关任务层，不然菜单亮着却点不动
  // （audit @ a3b9f8b4 #1；与 openTasks 先关 Notepad 浮层同一个对称）
  const requestPreview = () => {
    if (isProject) setTasks(false);
    setPreviewRequested(isProject);
  };
  useEffect(() => {
    if (request?.destination !== "preview" || (request.projectId && request.projectId !== projectId) || !ready) return;
    requestPreview();
    useWorkspaceRequest.setState({ request: null });
  }, [request, projectId, isProject, ready]);
  const legacyView = useChatViewStore(s => s.view);
  useEffect(() => {
    if (legacyView !== "preview") return;
    requestPreview();
    setChatView("chat");
  }, [legacyView, isProject]);
  useEffect(() => { if (!ready) setPreviewRequested(false); }, [ready]);
  // 任务面把聊天卡里的兄弟元素都设成 inert：通知点开任务面时先关掉设置弹窗，不然它留在上面却点不动
  const openTasks = () => {
    onTasks();
    setNotepad(false);
    setTasks(true);
  };
  useEffect(() => {
    if (request?.destination !== "tasks" || (request.projectId && request.projectId !== projectId) || !ready) return;
    if (project || staff) openTasks();
    useWorkspaceRequest.setState({ request: null });
  }, [request, projectId, project, staffId, ready]);
  const settingsLabel = staff ? (isMyAide(staff, userId) ? t("staff.configure") : t("staff.personalSettings")) : t("rail.projectSettings");
  // 2026-10-16 Ethan · 右端最左一枚是新对话钮（与 iOS 顶栏同位、同一张 Hugeicons 加号图）：项目房 = New Chat（useProjectContext 带项目 id 发
  // chat.new，确认框与守卫同 ContextRow 的重置钮）；Assistant 房 = Clear chat（只给主人，确认框同 StaffModal 的清空钮）。
  // 活跃房在跑（turn 非 idle / aiTyping）两者都禁用：席位基于旧上下文的回复不该落进新对话。
  const projectCtx = useProjectContext(project ? project.id : null);
  const idle = useActiveProjectStore(s => s.turn.activity === "idle" && !s.aiTyping);
  const canNewChat = idle && projectCtx.loaded && !projectCtx.failed;
  const ownsStaff = !!staff && isMyAide(staff, userId);
  // 手机键：这个房间是自己的、从没共享过的 Assistant，而且自己的 iPhone 插件里有一台已配对的主机（shared `canUseIphoneIn`）。
  // 点一下在聊天中区铺开手机实时画面（AskCards 的舞台，与浏览器接管同形），再点 / 画面的 Close / Esc 收起。不跟主连接走（画面有自己的 WS）。
  // 开着的画面在离开房间或条件不再成立时就关（`usePhoneView` 自己跟着 store 走，`phoneViewNext`），之后只有再点才开。
  const plugins = usePluginsStore(s => s.plugins);
  const phoneRoom = !!staff && canUseIphoneIn(staff, userId, plugins);
  const phoneOpen = usePhoneView(s => !!projectId && s.room === projectId);
  return <>
    <header className="chat-workspace-head">
      <div className="chat-room-name">
        <button className="ghost chat-rail-button" data-rail-toggle title={t(railOpen ? "chat.hideRail" : "chat.showRail")} aria-label={t(railOpen ? "chat.hideRail" : "chat.showRail")}
          aria-expanded={railOpen} onClick={(e) => toggleRail(clickSource(e))} onPointerEnter={(e) => hoverRail(true, e.pointerType, undefined, pointerMovedIn(e))} onPointerLeave={(e) => hoverRail(false, e.pointerType)}>
          <IcoSidebarLeft size={22} />
        </button>
        <span className="chat-room-kind">{staffId ? t("rail.aide") : "Work"}</span>{hasRoom && <strong>{staff?.name ?? project?.name}</strong>}
        {/* 活区域常驻（先空着挂上、再填）：读屏器只播报已挂上的活区域里的变化 —— 带着字一起挂上的，第一次变化会被跳过 */}
        <span role="status" className="chat-link-live">
          {agentLink && agentLink.link.state !== "up" && (
            <span className={`chat-link-state chat-link-state--${agentLink.link.state}`} title={`${t("run.agentMachine")}: ${agentLink.machineId}`} data-testid="chat-link-state">
              {t("chat.machineLink", { state: t(agentLinkLabel(agentLink.link)) })}
              {agentLink.link.since !== null && !agentLink.link.neverConnected ? ` · ${t("run.agentSince", { time: new Date(agentLink.link.since).toLocaleTimeString() })}` : ""}
            </span>
          )}
        </span>
      </div>
      <div className="chat-room-actions">
        {hasRoom && <>
        {project ? (
          <button className="ghost chat-new-chat-button" title={t("chat.newChatTitle")} aria-label={t("chat.newChat")} disabled={!ready || !canNewChat}
            onClick={() => confirmProjectNewChat(projectCtx.newChat)}>
            <FrameIcon><path strokeLinecap="round" d="M12 8v8m4-4H8" /></FrameIcon>
          </button>
        ) : staff && ownsStaff ? (
          <button className="ghost chat-new-chat-button" title={idle ? t("chat.clearStaffTitle") : t("chat.clearStaffBusy")} aria-label={t("chat.clearStaff")} disabled={!ready || !idle}
            onClick={() => confirmClearStaffChat(staff.id)}>
            <FrameIcon><path strokeLinecap="round" d="M12 8v8m4-4H8" /></FrameIcon>
          </button>
        ) : null}
        {phoneRoom && projectId && (
          <button className="ghost chat-phone-button" data-testid="chat-phone-button" title={t(phoneOpen ? "pv.hide" : "pv.show")} aria-label={t(phoneOpen ? "pv.hide" : "pv.show")}
            aria-pressed={phoneOpen} onClick={() => togglePhoneView(projectId)}>
            <IcoSmartphone size={22} strokeWidth={1.5} />
          </button>
        )}
        <button className={`ghost chat-task-button${running ? " run-live" : ""}`}
          title={t("task.sched")} aria-label={t("task.sched")} aria-haspopup="dialog" disabled={!ready} onClick={openTasks}>
          <FrameIcon><path d="M8.5 2.5v19m7-19v19" /></FrameIcon>
        </button>
        <button className="ghost chat-notepad-button" title={t("notepad.title")} aria-label={t("notepad.title")} aria-haspopup="dialog" aria-expanded={notepad}
          disabled={!ready} onClick={() => setNotepad(v => !v)}>
          <IcoNotepad size={22} />
        </button>
        <PreviewLauncher projectId={project ? project.id : null} requested={previewRequested} onConsume={consumePreview} />
        {/* 2026-10-14 Ethan · 本房间的设置键（左栏行尾的齿轮照旧在）：描边 1.5、22px，与任务键同形；字形 Hugeicons settings-05（Ethan 2026-10-24，iOS 席位房顶栏同一枚） */}
        <button className="ghost chat-settings-button" title={settingsLabel} aria-label={settingsLabel} aria-haspopup="dialog" disabled={!ready} onClick={() => { setNotepad(false); onSettings(); }}>
          <IcoSettings size={22} strokeWidth={1.5} />
        </button>
        </>}
        {/* 收起 / 展开右栏键（Hugeicons sidebar-right）有房没房都画（2026-10-18 Ethan）：收起态只听这颗键，切 team 把活跃房清空也不把右栏放回来
            （此前没房时不画它、由 StudioView 按「房间对象没了」展开右栏，audit a3b9f8b4 #1）；没房时右栏里的 Library / Setting 仍要能到，所以它是没房时唯一留下的键。
            2026-10-19 Ethan · 收起态鼠标 / 笔悬停 ⇒ 右栏浮出（触屏不算悬停），点键（浮出与否）⇒ 钉住；浮出时这颗键原位浮在右栏之上（app.css）。
            2026-10-21 Ethan · 鼠标 / 笔任何一次 pointerenter 都浮出：去掉了 10-20 的「只认挪进来的 pointerenter」规则（它让键落到静止指针底下后在键里怎么动都不浮出，就是悬停时灵时不灵的来源）。
            同轮把任务面的关闭键改成通栏收拢条，点正中关掉后指针落在标题行中段、不再落在这颗键上，那条规则也就不需要了（左栏侧栏键仍用 `pointerMovedIn`） */}
        <button className="ghost chat-expand-button" title={t(compact || panelHidden ? "chat.showPanel" : "chat.hidePanel")} aria-label={t(compact || panelHidden ? "chat.showPanel" : "chat.hidePanel")}
          aria-pressed={compact ? undefined : panelHidden} onClick={() => (compact ? setCompactWorkspace(true) : togglePanel())}
          onPointerEnter={(e) => { if (!compact) hoverPanelButton(true, e.pointerType); }} onPointerLeave={(e) => { if (!compact) hoverPanelButton(false, e.pointerType); }}>
          <IcoSidebarRight size={22} />
        </button>
      </div>
    </header>
    {notepad && !tasks && (project || staff) && <NotepadPopover onClose={closeNotepad} />}
    {tasks && (project || staff) && <TaskOverlay label={t("task.sched")} name={staff?.name ?? project?.name ?? ""} onClose={() => setTasks(false)} />}
  </>;
}

/** 2026-10-16 Ethan · 标题行 Notepad 键的浮层：Board 的 Notepad 列表挂在聊天卡右上角（同一只 NotepadPanel，便签随项目 / 席位房跟随的项目走）。
 *  点浮层外或 Esc 关（Notepad 键本身不算「外」，由它的 toggle 收）；换房由 RoomScope 的 key 整组卸掉。 */
function NotepadPopover({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 焦点契约与 TaskOverlay 同款（audit a3b9f8b4 #3）：打开聚焦关闭键，关闭回焦到 Notepad 键（键不在场就回打开前的元素）
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      const el = e.target as Node;
      if (ref.current?.contains(el) || (el instanceof Element && el.closest(".chat-notepad-button"))) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      const trigger = document.querySelector<HTMLElement>(".chat-notepad-button");
      if (trigger?.isConnected) trigger.focus();
      else if (previous?.isConnected) previous.focus();
    };
  }, [onClose]);
  // Tab 在浮层内循环
  const trapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab" || !ref.current) return;
    const items = [...ref.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  return <div ref={ref} className="chat-notepad-pop" role="dialog" aria-label={t("notepad.title")} onKeyDown={trapTab}>
    <div className="chat-notepad-pop-head"><span>{t("notepad.title")}</span>
      <button ref={closeRef} className="ghost chat-notepad-close" title={t("common.close")} aria-label={t("common.close")} onClick={onClose}><IcoX size={16} /></button>
    </div>
    <NotepadPanel />
  </div>;
}

/** 弹窗开着时房间对象消失（项目被删、席位被撤共享或删掉）就关掉；左栏那只此时会落成新建表单（ProjectRail 里记着的已知 minor），这里不照搬。 */
function RoomSettings({ projectId, onClose }: { projectId: string | null; onClose: () => void }) {
  const staffId = projectId ? parseStaffRoom(projectId) : null;
  const project = useProjectsStore(s => s.projects.find(p => p.id === projectId));
  const staff = useStaffStore(s => s.staffs.find(p => p.id === staffId));
  const gone = !project && !staff;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (staff) return <StaffModal staff={staff} onClose={onClose} />;
  if (project) return <ProjectSettingsModal projectId={project.id} projectName={project.name} isMain={project.isMain} onClose={onClose} />;
  return null;
}

/** 任务层收拢条右端的「停下全部任务」键（2026-10-25 Ethan；iOS 任务面 Close 左边那颗 StopAllTasksButton 的同款）。有任务在跑才可按（判据同任务钮蓝灯 shared `taskLive`）；
 *  按下先过二次确认（shared `confirmStopAllTasks`，ConfirmHost 弹），确认后一帧 `task.stopAll`：服务端停掉这个房间此刻在跑的全部任务作业
 *  （Auto-Run、在途的定时任务轮、任务房里的引擎轮；席位房 = 席位在跑的 chat 轮）。排队条目与定时计划不动。字形 TDesign stop-circle，在跑 --danger 红、空闲灰。
 *  它是收拢键的兄弟而不是子元素（按钮不能嵌按钮），由 .chat-task-head 绝对定位到条的右端（panels.css）。 */
function StopAllTasksButton() {
  const live = useActiveProjectStore(s => taskLive(s));
  const projectId = useActiveProjectStore(s => s.projectId);
  const onPress = async () => {
    // 按下那一刻的房间才是目标：确认框挂着时通知导航能把活跃房换掉（任务层随 RoomHeader 卸掉、ConfirmHost 是全局的仍挂着），
    // shared `stopAllTasks` 在房间已换时不发帧
    const target = projectId;
    if (!target) return;
    if (!(await confirmDialog(confirmStopAllTasks()))) return;
    stopAllTasks(target);
  };
  return (
    <button className={`ghost chat-task-stop${live ? " run-live" : ""}`} disabled={!live}
      title={live ? t("task.stopAllHint") : t("task.stopAllIdle")} aria-label={t("task.stopAll")} onClick={() => { void onPress(); }}>
      <IcoStopCircle size={18} />
    </button>
  );
}

/**
 * 2026-10-14 Ethan · 任务面**盖住整张聊天卡**（标题行、消息流、输入框都在它下面），不再是页面中央的小弹窗：
 * 顶行是一条通栏的收拢键（`.chat-task-fold`，2026-10-21 Ethan）：与聊天卡标题行同高同内边距、正好盖住标题行；左边「Sched + 房间名」，正中只有 Hugeicons 上下箭头、没有文字，
 * 整条都是关闭键（样式在 panels.css）。它替掉从前标题行右端那颗 28px × 关闭键：那颗正压在收起右栏键的位置，关掉后收起键落到静止的指针底下，
 * 浏览器补的 pointerenter 会把收起态的右栏浮出来，10-20 为此给收起键加过「只认挪进来的 pointerenter」规则，又带来悬停时灵时不灵；
 * 现在点正中的箭头关掉，指针落在标题行中段，那条规则随之去掉（点在条的右端关掉，指针落在收起键上，右栏浮出一次、离开即收）。
 * 2026-10-25 Ethan：条的右端是「停下全部任务」键（StopAllTasksButton，收拢键的兄弟，同装在 .chat-task-head 里；它不关任务层，上面那条指针顾虑不适用）。下面是 SchedPanel 的左右两栏（TASKS | LOGS）。
 * 不是整页模态：右栏照常可用。聊天卡里被盖住的部分加 inert（Tab 不会钻进看不见的输入框），打开期间新挂上的也加，关闭时撤掉。
 * Esc 关闭；打开时焦点落在收拢键，关闭后回到任务键——从通知 / 任务导航打开时也一样（audit @ 4672d31e #1：此前回的是打开前的焦点元素，那是输入框）；
 * 任务键卸掉或禁用时才退回打开前的焦点元素。房间 / 账号 / 连接变化时随 RoomHeader 的 key 一起卸掉。
 */
function TaskOverlay({ label, name, onClose }: { label: string; name: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const self = ref.current;
    const host = self?.parentElement;
    // 关闭后焦点回的那颗任务键在打开时就记下：房间换了（RoomHeader 重 key）它就不在文档里，那时退回 previous（通常也已卸掉，不抢新房间的焦点）
    const taskButton = host?.querySelector<HTMLButtonElement>(".chat-task-button") ?? null;
    // 打开那一刻在场的兄弟元素，和打开期间新挂上的（右栏 Library 打开文件 ⇒ 文件页签与文件视图、关掉文件 ⇒ 聊天区重挂；
    // audit @ dc775de2 #2）都加 inert。打开前就已 inert 的不碰，关闭时也不撤。
    const covered = new Set<HTMLElement>();
    const cover = (el: Node) => {
      if (el instanceof HTMLElement && el !== self && !el.inert) {
        el.inert = true;
        covered.add(el);
      }
    };
    const watch = new MutationObserver((records) => {
      for (const r of records) r.addedNodes.forEach(cover);
    });
    if (host) {
      for (const el of host.children) cover(el);
      watch.observe(host, { childList: true });
    }
    closeRef.current?.focus();
    return () => {
      watch.disconnect();
      for (const el of covered) el.inert = false;
      if (taskButton?.isConnected && !taskButton.disabled) taskButton.focus();
      else if (previous?.isConnected) previous.focus();
    };
  }, []);
  return (
    <div ref={ref} className="chat-task-overlay" role="dialog" aria-label={label} onKeyDown={(e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    }}>
      <div className="chat-task-head">
        <button ref={closeRef} className="chat-task-fold" title={t("common.close")} aria-label={t("common.close")} onClick={onClose}>
          <span className="chat-room-name"><span>{label}</span><strong>{name}</strong></span>
          <IcoArrowUpDown size={22} />
        </button>
        <StopAllTasksButton />
      </div>
      <SchedPanel />
    </div>
  );
}
