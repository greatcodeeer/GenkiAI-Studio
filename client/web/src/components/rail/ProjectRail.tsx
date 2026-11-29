import type { ProjectModelSettings } from "@genkiai-studio/shared";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  api,
  cliProvidersNeedingSetup,
  createTeamPayload,
  filterProjectsByTeam,
  canSeeStaff,
  compareStaffByRecent,
  isStaffShared,
  localLastMessage,
  projectIsUnread,
  compareFloating,
  pinnedDividerIndex,
  parseStaffRoom,
  projectStatusTone,
  openStaffRoom,
  setActiveProject,
  setActiveTeam,
  staffIsUnread,
  staffLastActivityAt,
  staffRoomKey,
  studioSpaceName,
  useAuthStore,
  useConnectionStore,
  useDomainsStore,
  useHandoffStore,
  useProjectSeenStore,
  useProjectsStore,
  totalPendingAsks,
  useStaffPendingAsks,
  useStaffPendingAsksTotal,
  useStaffStatusTone,
  useStaffStore,
  useTeamsStore,
  useToastStore,
} from "@genkiai-studio/shared";
import type { ProjectInfo, ProjectStatusTone, StaffInfo, Team } from "@genkiai-studio/shared";
import { StaffModal } from "./StaffModal.js";
import { PluginPage } from "../plugins/PluginPage.js";
import { PluginsButton, type PluginsUi } from "../plugins/PluginsMenu.js";
import { Avatar } from "../common/ui.js";
import { StaffAvatar } from "../common/BloubAvatar.js";
import { IcoBellOff, IcoBellOn, IcoLink, IcoPin, IcoUnpin, IcoUnreadCheck, IcoUsers } from "../common/icons.js";
import { ProjectSettingsModal } from "./ProjectSettingsModal.js";
import { t } from "../../i18n.js";
import { requestWorkspaceNavigation } from "../../lib/workspace-navigation.js";
import { DIALOG_LAYERS, useRailDrawer } from "../../lib/panel-layout.js";
import { useIsDemo } from "../common/DemoBand.js";

const RAIL_TAB_KEY = "genkiai.railTab";
/** rail 的两个互斥 tab —— Project / Assistant（2026-09-07 Ethan 拍板：共享 Staff 整体退役，Staff 页签删除；
 *  Aide 页签改名 Assistant）。Library 仍在右栏（P1 单一居所）；存量 "staff" / "aide" / "library" 值按缺省兜底。 */
export type RailTab = "project" | "assistant";

function loadRailTab(fallback: RailTab): RailTab {
  try {
    const raw = localStorage.getItem(RAIL_TAB_KEY);
    return raw === "project" || raw === "assistant" ? raw : fallback;
  } catch {
    return fallback;
  }
}

function byCreatedAt(a: ProjectInfo, b: ProjectInfo): number {
  return (b.createdAt || 0) - (a.createdAt || 0) || a.name.localeCompare(b.name);
}

/** 类别由 shared `projectStatusTone` 定（iOS 侧栏同源）：聊天轮绿、任务在跑蓝，调工具不再换色。 */
const STATUS_TONE_COLOR: Record<ProjectStatusTone, string> = {
  chat: "var(--accent)",
  task: "var(--info)",
  waiting: "var(--warn)",
  interrupting: "var(--danger)",
  paused: "var(--warn)",
};

function projectStatusColor(p: ProjectInfo): string | undefined {
  const tone = projectStatusTone(p);
  return tone ? STATUS_TONE_COLOR[tone] : undefined;
}

/** 八调四批 · 光影扫过的触发类别：聊天轮（绿）与任务在跑（蓝）。
 *  静止→任一态、或两态互切都算一次状态改变；回到静止不扫。 */
function statusSweepCat(p: ProjectInfo): "chat" | "task" | null {
  const tone = projectStatusTone(p);
  return tone === "chat" || tone === "task" ? tone : null;
}

/** 状态类别变化 → 自增一次 sweep 计数；`key={n}` 重挂载覆盖层驱动动画重放。 */
function useStatusSweep(p: ProjectInfo): number {
  const cat = statusSweepCat(p);
  const prevRef = useRef(cat);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (prevRef.current === cat) return;
    prevRef.current = cat;
    if (cat !== null) setN((v) => v + 1);
  }, [cat]);
  return n;
}

export function ProjectRail() {
  const projects = useProjectsStore((s) => s.projects);
  const activeId = useProjectsStore((s) => s.activeId);
  const seen = useProjectSeenStore(); // 未读对勾的浮顶要 seen 水位（下面的排序）
  // 共享域标记只标**与当前项目同域**的那几个（2026-09-18 Ethan）：一整列都挂着链环等于没说，
  // 人想知道的是"我现在这个项目，跟谁是连着的"。当前项目没有域（或当前是席位房）⇒ 整列都不出现。
  const activeDomainIds = projects.find((p) => p.id === activeId)?.domainIds ?? [];
  const teams = useTeamsStore((s) => s.teams);
  const activeTeamId = useTeamsStore((s) => s.activeTeamId);
  const user = useAuthStore((s) => s.user);
  // 2026-10-28 · 演示账号：自动建的 Jarvis 照常可用，新建 Assistant 服务端拒（staff.add）⇒ 底部那颗不画（Plugins 键跟它在同一行，也不画）
  const demo = useIsDemo();
  // 左栏顶部与浏览器标题栏同一个名字来源（shared `studioSpaceName`）：这台机器属于哪个 Space 就写哪个名字
  const railTenant = useAuthStore((s) => s.meta?.tenant ?? null);
  // 猫咪指引的门（Meng 2026-08-27）：meta 已到且 claude+codex 都各有 ≥1 个已登录账号
  const cliAccountsAllSet = useAuthStore((s) => !!s.meta?.cliAccounts && cliProvidersNeedingSetup(s.meta.cliAccounts).length === 0);
  const push = useToastStore((s) => s.push);
  const [creating, setCreating] = useState(false);
  // Project/Assistant 共用一条桌面侧栏；选择记忆与显示模式无关。
  const [railTab, setRailTabState] = useState<RailTab>(() => loadRailTab("project"));
  // 席位 = 我的 Assistant 们（帧层按连接过滤，带 owner 标记的席位只会是自己的；可自建多只）。
  // "new-aide" = 新建弹窗；staffId = 编辑弹窗。
  const staffs = useStaffStore((s) => s.staffs);
  // 2026-09-11 Ethan（直改⑳）· 页签里除了我的 Assistant，还有**共享给我所在 team 的别人的**（帧层已按读者过滤，
  // 这里的 canSeeStaff 只是让夹具 / 旧帧同样按语义走）。排序走 shared `compareStaffByRecent`（T338，Ethan 2026-10-31「web 也一起改」，与 iOS
  // Asst 列表同一份）：置顶在前（跟人走）→ 最后活动从新到旧 → 创建从新到旧；从没聊过的按创建时刻算，刚建的排最前。本机兜底取 localLastMessage。
  // 行尾不再有齿轮（2026-10-17 Ethan：给名字留宽度）：主人的完整设置 / 成员的个人置顶静音都从聊天标题行的齿轮或右键进。
  const myTeamIds = teams.map((tm) => tm.id);
  const myAides = staffs.filter((s) => canSeeStaff(s, user?.id, myTeamIds)).sort((a, b) => compareStaffByRecent(a, b, (sf) => staffLastActivityAt(sf, localLastMessage(staffRoomKey(sf.id))?.createdAt)));
  // 2026-09-27 Ethan（直改）· 页签上的 ask 卡总数 = 该页签列表里各行序号之和（Project 那一格在下面随分组一起算）
  const assistantAsks = useStaffPendingAsksTotal(myAides);
  const [staffFor, setStaffFor] = useState<string | null>(null);
  // 插件（Mail / iPhone）：底部 New assistant 左边的 Plugins 键开列表（"menu"），点一行开那一页（"mail" / "iphone"）
  const [pluginsUi, setPluginsUi] = useState<PluginsUi>(null);
  // 关闭回调是同一个函数（不随重渲换）：插件页的 Esc 监听只在打开时挂一次，排在页面里后开的确认框之前（见 PluginDialog）
  const closePlugin = useCallback(() => setPluginsUi(null), []);
  const setRailTab = (next: RailTab) => {
    setRailTabState(next);
    try {
      localStorage.setItem(RAIL_TAB_KEY, next);
    } catch {
      /* 隐私模式等写失败：本页内仍生效，只是不记忆 */
    }
  };
  // 2026-10-18（Ethan）· 当前 team 视图下一个项目都没有 ⇒ **不切页签**，Project 页签内给一句空态提示（下面的 `rail-empty`）。
  // 此前这里把页签切到 Assistant（2026-09-07「空列表落 Assistant」）：切到空 team 的人被弹走，还得切回来挑房。
  // 首次落地仍由 StudioView 一次性进 Assistant 房（活跃房一变，下面那条 effect 让页签跟过去）。
  // 只在 auth.ok 已到（`ready`，名单权威）时判空；名单在路上时不提示（否则每次冷启动都闪一下）。
  const ready = useConnectionStore((s) => s.ready);
  const noProjects = ready && filterProjectsByTeam(projects, activeTeamId).length === 0;
  useEffect(() => {
    if (activeId) setRailTabState(parseStaffRoom(activeId) ? "assistant" : "project");
  }, [activeId]);
  // 2026-09-07 · Assistant 交接建项：服务端 `staff.handoff` 已把活跃房间切到新项目，这里让页签跟过去。
  const handoffSeq = useHandoffStore((s) => s.seq);
  useEffect(() => {
    if (handoffSeq > 0) setRailTabState("project");
  }, [handoffSeq]);
  // 插件列表锚在 Assistant 页签底部那一行：页签换走（点房间、通知、交接建项）列表就收起，不留一个看不见却撑着抽屉的「开着」
  useEffect(() => {
    if (railTab !== "assistant") setPluginsUi((ui) => (ui === "menu" ? null : ui));
  }, [railTab]);

  const togglePin = (project: ProjectInfo) => {
    void api.setProjectPin(project.id, !project.pinned).catch((err: unknown) => {
      push({ tone: "error", text: err instanceof Error ? err.message : "Could not update pin" });
    });
  };

  const toggleMute = (project: ProjectInfo) => {
    void api.setProjectMuted(project.id, !project.muted).catch((err: unknown) => {
      push({ tone: "error", text: err instanceof Error ? err.message : "Could not update notifications" });
    });
  };

  // 主项目固定首位 → 置顶组 → 其余（组内按目录创建时间，避免工作状态导致排序跳动）。
  // 八调二批（用户指令）：ask 卡在场的**非置顶**项目临时顶到非置顶区首位（不跻身真置顶区），
  // 卡片处理完（pendingAsks 归零）自然落回原位；主项目/置顶项目有 ask 时**不**挪位。
  // 2026-10-17 Ethan（直改）：未读对勾亮着的项目也临时浮上来（排在 ask 卡之后；打开它对勾灭、随之落回）——
  // 判据下沉 shared `compareFloating`，与 iOS 同源。
  const { main, pinnedList, others } = useMemo(() => {
    const visible = filterProjectsByTeam(projects, activeTeamId);
    const rest = visible.filter((p) => !p.isMain);
    return {
      main: visible.filter((p) => p.isMain).sort(byCreatedAt),
      pinnedList: rest.filter((p) => p.pinned).sort(byCreatedAt),
      others: rest.filter((p) => !p.pinned).sort((a, b) => compareFloating(a, b, (p) => projectIsUnread(p, seen, activeId), byCreatedAt)),
    };
  }, [projects, activeTeamId, seen, activeId]);
  const projectAsks = totalPendingAsks([...main, ...pinnedList, ...others]);

  // T257：归属组来自新建表单那一档（缺省已由 shared 判据钉成「当前组，Admin 也算」）；
  // 这里只把它翻成请求载荷 —— Admin / 无组 ⇒ 不带 teamId，与服务端建项路由同口径。
  const createProject = async ({ name, teamId, ...settings }: { name: string; teamId: string | null } & ProjectModelSettings) => {
    const p = await api.createProject(name, {
      ...createTeamPayload(teams, teamId),
      ...settings,
    });
    setActiveProject(p.id);
    push({ tone: "success", text: t("rail.projectCreated", { name: p.name }) });
    setCreating(false);
  };

  // 2026-09-28 Ethan（直改）· 侧栏收起态整体退役：没有折叠按钮，也不再读写 `genkiai.railCollapsed`；
  // 随它一起走的是收起态瓦片、瓦片备注编辑器（T106）与瓦片字号适配（lib/tile-fit）。
  // 2026-10-17 Ethan · ≤1180px 这一栏是抽屉（lib/panel-layout.ts useRailDrawer）：鼠标指针在栏内就不收，离开才收（触屏的 pointerleave 由 store 忽略）。
  // 只在抽屉已开时报到，>1180px 的常驻左栏不会把 open 置真。离开落进弹窗 / 确认框（右键 / 新建开的弹窗是它的 fixed 子元素，确认框挂在 ConfirmHost）不起收起计时（`intoDialog`）。
  const railHover = (over: boolean, e: ReactPointerEvent) => {
    const rail = useRailDrawer.getState();
    if (!rail.open) return;
    const to = e.relatedTarget;
    rail.hover(over, e.pointerType, !over && to instanceof Element && !!to.closest(DIALOG_LAYERS));
  };
  // 2026-10-19 Ethan · 左栏自己开的弹窗（新建项目、新建 / 设置 Assistant；行的右键开的也是 `staffFor` 这一只；插件列表与插件页）开着时撑住抽屉（`hold()`）：
  // 弹窗是抽屉的 fixed 子元素，抽屉一收（离开窗口时 relatedTarget 为 null、Esc、点外面）弹窗就跟着 display:none 不见了。
  // 不走 portal 挂到 body：那样弹窗出了 `.app-shell`，断线时不吃 inert（theme.css 的分层图）。
  // 弹窗关掉时按最后的指针位置判指针还在不在抽屉 / 键上（弹窗的 DOM 已卸下，elementFromPoint 看到的是它底下的东西）：不在 ⇒ 抽屉照常 220ms 收起。
  const dialogOpen = staffFor !== null || creating || pluginsUi !== null;
  useEffect(() => {
    if (!dialogOpen) return;
    const release = useRailDrawer.getState().hold();
    let last: { x: number; y: number } | null = null;
    const track = (e: PointerEvent) => { if (e.pointerType !== "touch") last = { x: e.clientX, y: e.clientY }; };
    window.addEventListener("pointermove", track);
    return () => {
      window.removeEventListener("pointermove", track);
      const under = last ? document.elementFromPoint(last.x, last.y) : null;
      release(!!under && !under.closest(".rail, [data-rail-toggle]"));
    };
  }, [dialogOpen]);
  // Meng 2026-08-27 · 新手指引：claude+codex 都绑好、还没有任何项目 ⇒ 一只猫指向 + New project；猫在场时空态提示不再重复「去建一个」。
  const catGuide = railTab === "project" && user?.role === "owner" && projects.length === 0 && cliAccountsAllSet;
  return (
    <aside className="rail" onPointerEnter={(e) => railHover(true, e)} onPointerLeave={(e) => railHover(false, e)}>
      <div className="rail-head">
        <img className="rail-logo" src="/apple-touch-icon.png?v=20260815" alt="" width="28" height="28" />
        {/* 2026-10-17 Ethan · 标题 = Space 名（母舰没有 ⇒ Studio），下面一行小字 GenkiAI；标签页标题仍是 studioTitle（GenkiAI · 名字） */}
        <span className="rail-heading">
          <span className="rail-title">{studioSpaceName(railTenant) ?? "Studio"}</span>
          <span className="rail-subtitle">GenkiAI</span>
        </span>
      </div>

      <div className="rail-list">
        {/* 六调（用户指令）：Teams 区两种模式**同样呈现**（Easy 隐藏被推翻），样式同一份。 */}
        {teams.length > 0 && (
          <>
            <div className="rail-sep">
              <span>{t("rail.teams")}</span>
            </div>
            {teams.map((team) => (
              <TeamRow key={team.id} t={team} active={team.id === activeTeamId} />
            ))}
          </>
        )}

        {/* T155 · rail 互斥页签（Ethan 2026-08-23 立）；2026-09-07 起两页签 Project / Assistant
            （共享 Staff 退役、Aide 改名 Assistant），两种模式同一根。
            Teams 不参与切换（它在 tab 之上，是"看哪个组"的过滤器）。
            2026-09-27 Ethan（直改）· 有 ask 卡挂着时两格各缀一枚总数徽标（与行内序号同一枚 .rail-badge.ask）：
            停在 Project 页签也看得见 Assistant 那边有几张卡在等，反之亦然。 */}
        <div className="rail-tabs" role="tablist">
          <button
            role="tab"
            aria-selected={railTab === "project"}
            className={railTab === "project" ? "on" : ""}
            title={t("rail.projects")}
            onClick={() => setRailTab("project")}
          >
            {t("rail.projects")}
            <RailTabBadge count={projectAsks} />
          </button>
          <button
            role="tab"
            aria-selected={railTab === "assistant"}
            className={railTab === "assistant" ? "on" : ""}
            title={t("rail.aide")}
            onClick={() => setRailTab("assistant")}
          >
            {t("rail.aide")}
            <RailTabBadge count={assistantAsks} />
          </button>
        </div>

        {/* Project 页签统一呈现；行尾只有静音 / 置顶（hover 现身），项目设置从聊天标题行的齿轮进（2026-10-17 Ethan 去掉行尾齿轮）。 */}
        {railTab === "project" && <>
        {/* 2026-10-18 Ethan · 本 team 视图没有项目 ⇒ 留在 Project 页签、给一句空态提示，不跳 Assistant（样式与 Library 空态同一枚 .rail-empty）。 */}
        {noProjects && (
          <div className="rail-empty">
            {t(teams.length > 0 ? "rail.emptyTeam" : "rail.emptyProjects")}
            {user?.role === "owner" && !catGuide && <> {t("rail.emptyCreateHint")}</>}
          </div>
        )}
        {[...main, ...pinnedList].map((p) => (
          <RailItem key={p.id} p={p} active={p.id === activeId} onTogglePin={() => togglePin(p)} onToggleMute={() => toggleMute(p)} activeDomainIds={activeDomainIds} />
        ))}
        {/* 置顶/非置顶之间的分割线：判据下沉 shared（`pinnedDividerIndex`）与 iOS 同源 ——
            这条曾经两端各写一份并且漂过（iOS 把主项目也算成置顶，于是零置顶时也画线）。 */}
        {pinnedDividerIndex(main.length, pinnedList.length, others.length) !== null && <div className="rail-divider" />}
        {others.map((p) => (
          <RailItem key={p.id} p={p} active={p.id === activeId} onTogglePin={() => togglePin(p)} onToggleMute={() => toggleMute(p)} activeDomainIds={activeDomainIds} />
        ))}
        </>}

        {/* Assistant 页签：我的私人助理们（帧层已过滤，别人的不会到场；每只一条独立聊天流，房间键 staff:<id>）。
            可自建多只；编辑 / 删除 / 清空 = 主人自己（同一 StaffModal，服务端只认主人）；共享成员打开同一弹窗只见个人置顶 / 静音。 */}
        {railTab === "assistant" &&
          myAides.map((s) => (
            <StaffRow key={s.id} s={s} active={activeId === staffRoomKey(s.id)} sharedTeams={teams.filter((tm) => (s.teamIds ?? []).includes(tm.id)).map((tm) => tm.name)} onConfig={() => setStaffFor(s.id)} />
          ))}
      </div>

      {/* 已知 minor（Ethan 决定带着提交）：弹窗开着时席位从 staffs 里消失（撤共享 / 别处删掉），find 落空 ⇒
          弹窗变成预填旧值的新建表单，Save 会新建一只。 */}
      {staffFor && <StaffModal staff={staffFor === "new-aide" ? null : (staffs.find((s) => s.id === staffFor) ?? null)} onClose={() => setStaffFor(null)} />}
      {creating && <ProjectSettingsModal mode="create" onCreate={createProject} onClose={() => setCreating(false)} />}
      {pluginsUi && pluginsUi !== "menu" && <PluginPage id={pluginsUi} onClose={closePlugin} />}

      {/* T155 · 底部**一颗**按钮跟着当前 tab 走：Project ⇒ 新建项目（owner）、
          Assistant ⇒ 自建私人助理（全员），它左边是 Plugins 键（有可用的插件才画，列表从键上方弹出）。权限闸各管各的 ——
          不满足的那一格**不出现按钮**，而不是出现一颗按下去会被服务端拒的按钮。
          八调五批（用户指令）：两颗在 Easy 与专家模式**都**在场。
          T241（Ethan 2026-09-07）：Project 这颗也一样 —— 此前挂着 `!easy`，而 2026-09-02 起
          所有人默认 easy，owner 不切专家就建不了项目。mode 是显示偏好不是权限：能不能建
          仍由服务端按 owner 判，两模式的权限闸一字不变（iOS Sidebar 本来就这么做）。 */}
      {/* Meng 2026-08-27 · 新手指引：claude+codex 都绑好、还没有任何项目 ⇒ 一只猫指向
          + New project。项目一建自然消失，无需 dismiss 态。跟着按钮走（T241）。 */}
      {catGuide && (
        <div className="rail-cat-guide" aria-hidden>
          <div className="rail-cat-bubble">{t("rail.catGuide")}</div>
          <div className="rail-cat">🐱</div>
          <div className="rail-cat-arrow">⤵</div>
        </div>
      )}
      {railTab === "project" && user?.role === "owner" && (
        <div className="rail-new">
          <button title={t("rail.newProject")} onClick={() => setCreating(true)}>
            {t("rail.newProject")}
          </button>
        </div>
      )}
      {railTab === "assistant" && !demo && (
        <div className="rail-new">
          <PluginsButton ui={pluginsUi} onUi={setPluginsUi} />
          <button title={t("rail.newAide")} onClick={() => setStaffFor("new-aide")}>
            {t("rail.newAide")}
          </button>
        </div>
      )}

    </aside>
  );
}

/** 2026-09-27 Ethan（直改）· 页签上的 ask 卡总数徽标：与行内序号同一枚（`.rail-badge.ask`），零张不渲染。 */
function RailTabBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="rail-badge ask rail-tab-badge" title={t("rail.pendingAsk")} data-testid="rail-tab-badge">
      {count}
    </span>
  );
}

/** 席位（Assistant）行。八调五批（用户指令）重构：昵称前**不再有状态色点**；右端槽位只有静音常驻标记与 ask 序号徽标。
 *  2026-09-24 Ethan（直改）· 行尾按钮太多挤掉名字：静音 / 置顶 / 清空搬进设置弹窗右上角（StaffModal 的 `StaffRoomActions`，
 *  与 iOS Sheet.headerRight 同一套图标同一顺序）；2026-10-17 Ethan 连设置齿轮也去掉（给名字留宽度）：设置弹窗从聊天标题行的
 *  齿轮或这一行的右键进（主人 = 完整设置，共享成员 = 只有个人置顶 / 静音的轻量弹窗，StaffModal 内按 isMyAide 分支）。 */
function StaffRow({ s, active, sharedTeams, onConfig }: { s: StaffInfo; active: boolean; sharedTeams?: string[]; onConfig: () => void }) {
  // 2026-09-11 Ethan（直改⑳）· 共享给 team 的席位：名字后面一枚 team 小标志（tooltip 列 team 名；名字在 teams 帧里
  // 查不到时只说「shared with a team」）。私人席位没有这一枚。
  const shared = isStaffShared(s);
  const sharedTitle = shared ? t("rail.staffShared", { teams: sharedTeams && sharedTeams.length > 0 ? sharedTeams.join(", ") : t("rail.staffSharedTeam") }) : "";
  // 2026-09-19 Ethan（直改）· Assistant 行与项目行对齐的两件事：
  //   ① 名字上状态色 —— 与项目行同一张色表（shared `useStaffStatusTone`，iOS 同源）：挂着 ask 卡 = 橙（--warn，压过其余；
  //      非活跃房看 staff 帧的 `runtime.pendingAsks`），定时任务在跑 = 蓝（--info，`runtime.taskLive`，2026-10-13 Ethan），
  //      只有普通 chat 轮 = 绿（--accent）。老服务端不带这两格时仍只有活跃房能亮。
  //   ② 一轮聊完打未读对勾 —— 判据 `staffIsUnread`，与项目行共用同一张 seen 水位表（键 = staff:<id>）。
  const tone = useStaffStatusTone(s);
  // 2026-09-27 Ethan（直改）· ask 序号徽标：与项目行同款、同位（右端槽位；静音标记不让位）
  const pendingAsks = useStaffPendingAsks(s);
  const statusColor = tone ? STATUS_TONE_COLOR[tone] : undefined;
  const textStyle = statusColor ? { color: statusColor } : undefined;
  const seen = useProjectSeenStore();
  const unread = staffIsUnread(s, seen, active ? staffRoomKey(s.id) : null);
  const title = shared ? `${s.name} · ${sharedTitle}` : s.name;
  // 2026-09-24 audit#1 major · 右键对所有看得见这只席位的人都开：非主人打开的是只有置顶 / 静音的轻量弹窗
  //（StaffModal 内按 isMyAide 分支，与 iOS StaffSheet 同构），主人照旧是完整设置
  const onCtx = (e: ReactMouseEvent) => {
    e.preventDefault();
    onConfig();
  };
  return (
    <div className={`rail-item staff-row assistant-row ${active ? "active" : ""}`} onClick={() => { requestWorkspaceNavigation("chat", staffRoomKey(s.id)); openStaffRoom(s.id); useRailDrawer.getState().roomPicked(staffRoomKey(s.id)); }} onContextMenu={onCtx} title={title}>
      {/* 2026-09-08 Ethan · 每只 Assistant 一枚 bloub 头像（底色互不相同），行高 = 普通 rail 行的 1.5 倍（`.assistant-row`），
          忙碌 / 等待 / 心情由 StaffAvatar 从席位处境翻译。iOS 侧行高不变、头像更小。 */}
      <StaffAvatar staff={s} size={38} />
      {unread && (
        <span className="rail-unread-mark" title={t("rail.unread")}>
          <IcoUnreadCheck size={13} />
        </span>
      )}
      <span className="name" style={textStyle}>
        {s.name}
        {shared && (
          <span className="staff-team-mark" title={sharedTitle} aria-label={sharedTitle} data-testid="staff-team-mark">
            <IcoUsers size={11} />
          </span>
        )}
      </span>
      <span className="rail-item-actions">
        {/* 2026-09-06 Ethan · 席位房静音（per-user）常驻标记；行内没有铃铛按钮，所以 hover 时也不让位（见 `.assistant-row .rail-muted-mark`）。
            2026-09-27 audit @ 1d323ccc · 挂着 ask 卡时也不让位：标记排在徽标左边（与 iOS 名册行同口径）。
            项目行不同 —— 那边标记随整组 hover 按钮一起让位。 */}
        {s.muted && (
          <span className="rail-muted-mark" title={t("rail.staffNotifyOff")}>
            <IcoBellOff size={13} />
          </span>
        )}
        {pendingAsks > 0 && (
          <span className="rail-badge ask" title={t("rail.pendingAsk")}>
            {pendingAsks}
          </span>
        )}
      </span>
    </div>
  );
}

/** 团队行：名称 + 成员头像堆叠。members 缺省 / 空的统一口径：照常显示（不藏行、不崩）。点击切换视图过滤。 */
function TeamRow({ t: team, active }: { t: Team; active: boolean }) {
  const members = team.members ?? [];
  const title = team.isAdmin ? t("rail.adminAllProjects") : `${team.name} · ${t("common.people", { count: members.length })}`;
  const shown = members.slice(0, 3);
  const extra = members.length - shown.length;
  return (
    <div className={`rail-item team ${active ? "active" : ""}`} onClick={() => setActiveTeam(team.id)} title={title}>
      <span className="name">{team.name}</span>
      <span className="team-avs">
        {shown.map((m) => (
          <Avatar key={m.id} name={m.name} url={m.avatarUrl} />
        ))}
        {extra > 0 && (
          <span className="avatar more" title={t("rail.totalPeople", { count: members.length })}>
            ⋯
          </span>
        )}
      </span>
    </div>
  );
}

function RailItem({
  p,
  active,
  onTogglePin,
  onToggleMute,
  activeDomainIds,
}: {
  p: ProjectInfo;
  active: boolean;
  onTogglePin: () => void;
  onToggleMute: () => void;
  /** 当前激活项目所在的共享域；本行只在与它有交集时才挂关联标记。 */
  activeDomainIds: string[];
}) {
  const statusColor = projectStatusColor(p);
  // 未读标记（T6 起淡黄底，2026-07-28 Ethan 拍板改轻）：AI chat 回复过但本用户尚未查看 →
  // 名字前一个对勾，不再动行背景。底色一去，"未读时让出 statusColor 让文字继承黑字"的
  // 妥协也随之作废 —— textStyle 无条件跟随 statusColor，未读行不再莫名丢掉状态色。
  const seen = useProjectSeenStore();
  const unread = projectIsUnread(p, seen, active ? p.id : null);
  const textStyle = statusColor ? { color: statusColor } : undefined;
  const sweep = useStatusSweep(p);
  // 共享域标记（2026-09-17；2026-09-18 Ethan 改口）：挂在**名字后面**，而且只挂"与当前项目同域"的行 ——
  // 取的是交集，所以 tooltip 里列出来的就是把这两个项目连起来的那几个域，不是这个项目的全部域。
  // a/b/c/d 里 a、c 同域：停在 a 或 c 上 ⇒ a、c 各一枚；切到 b ⇒ 整列都没有。
  //（域名在 useDomainsStore 里查——selector 只取 s.domains，派生在这里算：zustand 红线）
  const domains = useDomainsStore((s) => s.domains);
  const domainNames = (p.domainIds ?? []).filter((id) => activeDomainIds.includes(id)).map((id) => domains.find((d) => d.id === id)?.name ?? id);
  const domainTip = domainNames.length > 0 ? t("rail.sharedMark", { names: domainNames.join(", ") }) : "";
  return (
    <div className={`rail-item ${active ? "active" : ""} ${p.isMain ? "main-project" : ""} ${unread ? "unread" : ""}`} onClick={() => { requestWorkspaceNavigation("chat", p.id); setActiveProject(p.id); useRailDrawer.getState().roomPicked(p.id); }}>
      {/* 套一层 span 才有 tooltip：title 直接写在 <svg> 上不会被浏览器当提示渲染（SVG 要 <title> 子元素）。 */}
      {unread && (
        <span className="rail-unread-mark" title={t("rail.unread")}>
          <IcoUnreadCheck size={13} />
        </span>
      )}
      <span className="rail-name-wrap">
        <span className="name" style={textStyle}>
          {p.name}
        </span>
        {domainNames.length > 0 && (
          <span className="rail-domain-mark" title={domainTip}>
            <IcoLink size={12} />
          </span>
        )}
      </span>
      {/* 右端槽位：静音标记与 hover 按钮组**共享同一格**（bugfind #1 @ 6b77a57 的治本）。
          此前两者是并列的两个 flex 项，而按钮组为了「hover 前后行内容不跳」刻意用
          opacity:0 常驻占位 —— 于是标记被那 59px 的隐形宽度 + 9px gap 顶开 68px，怎么也贴不到右边。
          现在按钮组照旧撑出槽宽，标记绝对定位到槽的右端：**贴右与占位两个约束同时满足**，
          且与按钮数无关（owner/main 项目按钮数不同，靠 margin 凑的数字必然对不齐）。
          八调二批（用户指令）：ask 序号徽标从名字后挪进这一格**居右**，且在场时整组
          hover 按钮（通知/置顶/设置）连同静音标记一起让位——序号优先级最高。 */}
      {p.pendingAsks > 0 ? (
        <span className="rail-item-actions">
          <span className="rail-badge ask" title={t("rail.pendingAsk")}>
            {p.pendingAsks}
          </span>
        </span>
      ) : (
      <span className="rail-item-actions">
        {/* 静音常驻标记：按钮组是 hover 才现身的，但「这个项目被静音了」必须在不划过时
            也看得见（用户拍板）。hover 时让位给按钮组，避免同一状态并排出现两次。 */}
        {p.muted && (
          <span className="rail-muted-mark" title={t("rail.notifyOff")}>
            <IcoBellOff size={13} />
          </span>
        )}
        <span className="rail-item-btns">
          <button
            className="row-btn"
            title={p.muted ? t("rail.notifyOff") : t("rail.notifyOn")}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMute();
            }}
          >
            {p.muted ? <IcoBellOff size={13} /> : <IcoBellOn size={13} />}
          </button>
          {!p.isMain && (
            <button
              className="row-btn"
              title={p.pinned ? t("rail.unpin") : t("rail.pin")}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin();
              }}
            >
              {p.pinned ? <IcoUnpin size={13} /> : <IcoPin size={13} />}
            </button>
          )}
          {/* 2026-10-17 Ethan · 行尾不再有设置齿轮（给名字留宽度）：项目设置对所有成员从聊天标题行的齿轮进（弹窗里模型表对非 owner 只读、
              没有 Save / Delete，写权限仍是服务端 requireOwner）。 */}
        </span>
      </span>
      )}
      {sweep > 0 && <span key={sweep} className="rail-sweep" aria-hidden />}
    </div>
  );
}
