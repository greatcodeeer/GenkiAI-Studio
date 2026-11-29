import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isMyAide, openStaffRoom, useActiveProjectStore, useConnectionStore, useAuthStore, useProjectsStore, useStaffStore } from "@genkiai-studio/shared";
import { ProjectRail } from "../components/rail/ProjectRail.js";
import { ChatPane } from "../components/chat/ChatPane.js";
import { PanelColumn } from "../components/panels/PanelColumn.js";
import { TeamsModal } from "../components/rail/TeamsModal.js";
import { ModelConfigModal } from "../components/rail/ModelConfigModal.js";
import { LibraryAdminModal } from "../components/rail/LibraryAdminModal.js";
import { CliAccountsHost } from "../components/panels/CliAccountsHost.js";
import { setCompactWorkspace, useCompactWorkspace, useWorkspaceRequest } from "../lib/workspace-navigation.js";
import { usePanelLayout, useRailDrawer } from "../lib/panel-layout.js";
import { DemoBand, useIsDemo } from "../components/common/DemoBand.js";
import "../panels.css";

/** 2026-08-25 二调～四调（用户指令）：右栏最小可压缩宽度。四调后 Issue 面板首行 =
 *  FEATURE/BUG 段控 + 归档/Add（居右同高），次行 = Run/Resume/Stop；324 是三调实测的
 *  安全底（当时最宽态 293 簇宽 + 31 边距），四调两行各自更窄、维持不变。
 *  改按钮文案/加按钮必须重测（相关行均无 flex-wrap，宽度不够是裁切不是换行）。 */
const RIGHT_MIN = 324;
const RIGHT_W_KEY = "genkiai.rightW";

export function StudioView() {
  const [teamsOpen, setTeamsOpen] = useState(false);
  // Model configuration 与 Teams 平级：Space 级一份（claude / codex 名单 + 自建端点）。2026-09-24 起它是独立入口 ——
  // 从前的 T158 Space Config 面（多平台绑定 + 备份段）已整体删除。
  const [modelConfigOpen, setModelConfigOpen] = useState(false);
  // T165 · 主管理员的 Capabilities 面（Skills / MCP 同一弹层内 tab 切换；入口在
  // AccountHud 的 Team 行下方，仅 owner）
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const studioRef = useRef<HTMLDivElement>(null);
  // ≤900px 单工作面里此刻是右栏还是聊天卡（lib/workspace-navigation.ts）；>900px 不看它
  const workspaceVisible = useCompactWorkspace(s => s.visible);
  const navRequest = useWorkspaceRequest(s => s.request);
  const navProjectId = useActiveProjectStore(s => s.projectId);
  const token = useAuthStore(s => s.token);
  const serverUrl = useAuthStore(s => s.serverUrl);
  const ready = useConnectionStore(s => s.ready);
  // 2026-10-16 Ethan · 标题行「收起」键藏起右栏（桌面三栏）；通知 / 深链要去右栏时先展开，不然点了通知什么都看不到
  const panelHidden = usePanelLayout(s => s.hidden);
  // 2026-10-19 Ethan · 收起态悬停收起键 ⇒ 右栏浮出（fixed 层盖在聊天卡右侧，网格不变；app.css `.studio[data-panel-peek]`）
  const panelPeek = usePanelLayout(s => s.peek);
  // 2026-10-18 Ethan · 右栏的收起态只听收起键：切 team / 项目被删 / 席位被撤共享让活跃房没了，也不把右栏放回来。
  // 此前「有房 → 没房」那一跳会展开它（audit a3b9f8b4 #1：没房时标题行不画键、收不回来）；现在没房时标题行仍画收起 / 展开那一颗（ChatWorkspaceHeader），右栏可达。
  // 2026-10-17 Ethan · ≤1180px 的左栏抽屉（lib/panel-layout.ts useRailDrawer）：不论怎么开的，选了房间、点抽屉外、Esc 都收（点键不钉住）；
  // 左栏自己开的弹窗开着时抽屉被它撑住（store 的 `hold()`）：Esc / 点外面不收，这期间的选房等弹窗关掉再收。
  // 「选了房间」的规则在 store 的 roomPicked：左栏行点击自己报（点的就是当前房时活跃房 id 不变，这里的 effect 不会跑），
  // 这里只补活跃房 id 从别处变了的那些路（通知 / 深链）。切 team 把活跃房清成 null，不算选房、抽屉留着（2026-10-18 Ethan）。
  // 弹窗 / 确认框里的点击不算「外」（左栏右键 / 新建开的弹窗是左栏的 fixed 子元素，其确认框挂在 ConfirmHost）。
  const railOpen = useRailDrawer(s => s.open);
  // 2026-10-28 · App Review 演示账号：三栏上面一条细带（DemoBand）；.studio 让出它的高度（app.css `.studio[data-demo]`）
  const demo = useIsDemo();
  useEffect(() => { useRailDrawer.getState().roomPicked(navProjectId ?? null); }, [navProjectId]);
  useEffect(() => {
    if (!railOpen) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target;
      if (!(el instanceof Element) || el.closest('.rail, [data-rail-toggle], .modal-backdrop, .confirm-dialog, [role="dialog"]')) return;
      useRailDrawer.getState().close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") useRailDrawer.getState().close(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [railOpen]);
  useEffect(() => {
    if (!navRequest || (navRequest.projectId && navRequest.projectId !== navProjectId)) return;
    // preview 的地球键在聊天卡标题行（2026-10-16），不算右栏目的地
    const toWorkspace = navRequest.destination !== "chat" && navRequest.destination !== "tasks" && navRequest.destination !== "preview";
    setCompactWorkspace(toWorkspace);
    if (toWorkspace) usePanelLayout.getState().show();
  }, [navRequest, navProjectId]);
  useEffect(() => { setTeamsOpen(false); setModelConfigOpen(false); setCapabilitiesOpen(false); }, [token, serverUrl, ready]);

  // 没有恢复目标时默认进入自己的 Assistant，所有用户使用同一套导航。
  // 只在「没有任何选中项目」时接管——持久化的上次选择优先，绝不抢。
  // 八调修（用户报 bug）：**一次性**。切 team（setActiveTeam → clearActiveProject）也会把
  // 选中清空，若每次清空都重新接管，切 team 就被弹进 Aide 欢迎词。落过一次地（或曾有
  // 任何选中）之后，清空只呈现中性空态。
  const activeId = useProjectsStore((s) => s.activeId);
  const me = useAuthStore((s) => s.user);
  // 自动落地 = 名单里第一只自己的 Assistant
  const aideId = useStaffStore((s) => s.staffs.find((x) => isMyAide(x, me?.id))?.id ?? null);
  const landedRef = useRef(false);
  useEffect(() => {
    if (activeId) {
      landedRef.current = true;
      return;
    }
    if (aideId && !landedRef.current) {
      landedRef.current = true;
      openStaffRoom(aideId);
    }
  }, [activeId, aideId]);

  /** 右栏宽度 clamp：[324px, 与聊天区 1:1]。窄屏由 CSS 切为单工作面。
   *  只扣在网格里占一列的左栏：≤1180px 它要么 display:none（宽 0），要么是 fixed 的抽屉（不占列，按 0 算；audit 5087961b #1）。 */
  const clampRight = (w: number): number => {
    const studio = studioRef.current;
    if (!studio) return w;
    const rail = studio.querySelector(".rail");
    const railW = rail ? (getComputedStyle(rail).position === "fixed" ? 0 : rail.getBoundingClientRect().width) : 240;
    const max = Math.floor((studio.getBoundingClientRect().width - railW) / 2);
    return Math.min(Math.max(RIGHT_MIN, w), Math.max(RIGHT_MIN, max));
  };

  // 恢复上次拖出的宽度（并按当前视口重新 clamp）
  useLayoutEffect(() => {
    const restoreWidth = () => {
      let saved = 0;
      try { saved = Number(localStorage.getItem(RIGHT_W_KEY)); } catch { /* Use the responsive default. */ }
      if (saved > 0 && studioRef.current) studioRef.current.style.setProperty("--rightw", `${clampRight(saved)}px`);
    };
    restoreWidth();
    window.addEventListener("resize", restoreWidth);
    return () => window.removeEventListener("resize", restoreWidth);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onResizerDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const studio = studioRef.current;
    if (!studio) return;
    let w = 0;
    const move = (ev: MouseEvent) => {
      w = clampRight(Math.round(studio.getBoundingClientRect().right - ev.clientX));
      studio.style.setProperty("--rightw", `${w}px`);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      document.body.classList.remove("col-resizing");
      try { if (w > 0) localStorage.setItem(RIGHT_W_KEY, String(w)); } catch { /* The current width still applies. */ }
    };
    document.body.classList.add("col-resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up, { once: true });
  };

  return (
    <>
    {/* 细带与 .studio 是兄弟（同一 #root 高度链里上下叠）：条件槽位在前、.studio 位置不变，演示位翻转时三栏不重挂 */}
    {demo && <DemoBand />}
    <div className="studio" data-demo={demo || undefined} data-workspace-visible={workspaceVisible} data-panel-hidden={panelHidden} data-panel-peek={panelHidden && panelPeek} data-rail-open={railOpen} ref={studioRef}>
      <ProjectRail />
      <ChatPane />
      <PanelColumn onResizerDown={onResizerDown} onTeams={() => setTeamsOpen(true)} onModelConfig={() => setModelConfigOpen(true)} onCapabilities={() => setCapabilitiesOpen(true)} />
      {teamsOpen && <TeamsModal onClose={() => setTeamsOpen(false)} />}
      {modelConfigOpen && <ModelConfigModal onClose={() => setModelConfigOpen(false)} />}
      {capabilitiesOpen && <LibraryAdminModal onClose={() => setCapabilitiesOpen(false)} />}
      {/* T132：CLI 账号登录模态 + 无账号引导，与 tab 无关地挂在 Studio 壳上（fixed overlay，不占布局）。 */}
      <CliAccountsHost />
      {/* Live View（2026-08-29）："我的浏览器"全屏覆盖层，入口在 AccountHud，开关在 shared store。 */}
    </div>
    </>
  );
}
