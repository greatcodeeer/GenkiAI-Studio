import { create } from "zustand";

const KEY = "genkiai.panelHidden";
function readHidden(): boolean {
  try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
}
function writeHidden(hidden: boolean): void {
  try { if (hidden) localStorage.setItem(KEY, "1"); else localStorage.removeItem(KEY); } catch { /* 存不了就只在本次会话生效 */ }
}

/** 离开落进去不算「离开」的那几种层：弹窗遮罩、全站确认框（ConfirmHost）、其余 role=dialog。左栏抽屉与右栏浮出共用。 */
export const DIALOG_LAYERS = '.modal-backdrop, .confirm-dialog, [role="dialog"]';
/** 右栏开出去、挂在栏外（body / Studio 壳）的层：账号齿轮菜单（RunStatusPanel 用 createPortal 挂在 body 上，web 里唯一一处 portal）、
 *  菜单项接着开的登录引导（CliAccountsHost）与确认框（ConfirmHost）。浮出的右栏在它们开着时不收（PanelColumn 的 `busy`）。 */
export const PANEL_BODY_LAYERS = ".cli-acct-pop-overlay, .cli-acct-pop, .cli-login-overlay, .confirm-dialog";
/** relatedTarget 落在 `selector` 里？鸭子类型（不用 instanceof Element）：store 在 node 探针里也跑。 */
const landsIn = (target: unknown, selector: string): boolean =>
  !!target && typeof (target as { closest?: unknown }).closest === "function" && !!(target as Element).closest(selector);

/** 指针最近一次采样点：document 捕获阶段记 pointermove / pointerdown / pointerup 的 clientX / clientY。store 在 node 探针里也跑：没有 document 就不装监听，探针直接喂 `trackPointer`。 */
let lastPointer: { x: number; y: number } | null = null;
export const trackPointer = (e: { clientX: number; clientY: number }): void => { lastPointer = { x: e.clientX, y: e.clientY }; };
if (typeof document !== "undefined") {
  const track = (e: PointerEvent) => trackPointer(e);
  for (const type of ["pointermove", "pointerdown", "pointerup"] as const) document.addEventListener(type, track, { capture: true, passive: true });
}
/** 2026-10-20 Ethan · 键的 pointerenter 是不是「挪进来」（move in）：这次 enter 之前，指针上一次采样点在键的矩形之外。左栏侧栏键的浮出只认挪进来的 enter（右栏收起键 2026-10-21 Ethan 起不用它：任务面的关闭键改成通栏收拢条后指针不再落在收起键上，收起键任何 enter 都浮出）。
 *  真的挪进来：同一次输入先派发 pointerenter 再派发 pointermove，判定时上一次采样点还是键外那一点 ⇒ 算。
 *  键落到静止的指针底下（盖住键的层关掉：Esc 关任务面时指针停在侧栏键上）：浏览器补的 enter 与上一次采样点同一位置、在键里 ⇒ 不算，
 *  之后在键里怎么动都没有新的 enter ⇒ 不浮出，离开再进才浮出。不依赖浏览器补不补 move。一个采样点都没有（页面刚载入指针就在键上）也不算。 */
export const pointerMovedIn = (e: { clientX: number; clientY: number; currentTarget: EventTarget | null }): boolean => {
  const el = e.currentTarget as Partial<Element> | null;
  if (!lastPointer || typeof el?.getBoundingClientRect !== "function") return false;
  const r = el.getBoundingClientRect();
  return lastPointer.x < r.left || lastPointer.x >= r.right || lastPointer.y < r.top || lastPointer.y >= r.bottom;
};

/** 2026-10-16 Ethan · 聊天卡标题行的「收起」键：桌面三栏下把右栏整列藏起来，聊天卡占满剩余宽度。记在 localStorage（跨刷新）；
 *  通知 / 深链要去右栏（issue / history / preview / settings）时先展开（StudioView 调 `show()`）。≤900px 的单工作面布局不用它（CSS 把键藏掉）。
 *  2026-10-19 Ethan · 收起态下鼠标 / 笔悬停这颗键 ⇒ 右栏**浮出**（`peek`）：fixed 层盖在聊天卡右侧，网格仍是收起态的列、聊天卡宽度不变（不挤压编辑区；
 *  CSS 在 app.css `.studio[data-panel-peek]`）。鼠标 / 笔任何一次 pointerenter 都浮出（2026-10-21 Ethan 去掉 10-20 的「只认挪进来的 pointerenter」规则：它让键落到静止指针底下后在键里怎么动都不浮出，是悬停时灵时不灵的来源；
 *  同轮把任务面的关闭键改成通栏收拢条，点正中关掉后指针落在标题行中段、不再落在这颗键上。左栏侧栏键仍用 `pointerMovedIn`）。
 *  指针离开键与浮出的右栏 220ms 后收回（从键挪进右栏、或从右栏挪回键不算离开）；
 *  离开落进弹窗 / 确认框、或右栏自己开的弹窗还开着（调用方传 `busy`）⇒ 先不收，等那一层没了再按 220ms 收。触屏的 pointerenter / pointerleave 不算悬停。
 *  点键（浮出与否、鼠标 / 触屏 / 键盘都一样）⇒ 收起态变展开（钉住，写 localStorage）、浮出态清掉；展开态点键照旧收起。
 *  点键收起时鼠标 / 笔还压在键上（`overButton`）⇒ 这一次悬停不再浮出（`peekBlocked`，指针离开键后解除）；指针不在键上（键盘收起）不挡下一次悬停。
 *  `show()` 同样清掉浮出态。 */
type PanelLayout = {
  hidden: boolean;
  peek: boolean;
  toggle: () => void;
  show: () => void;
  hoverButton: (over: boolean, pointerType?: string) => void;
  hoverPanel: (over: boolean, relatedTarget?: EventTarget | null, pointerType?: string, busy?: () => boolean) => void;
};
let peekTimer: ReturnType<typeof setTimeout> | null = null;
let peekBlocked = false;
/** 鼠标 / 笔此刻压在收起键上（键的 pointerenter / pointerleave 记，触屏不记）。 */
let overButton = false;
const clearPeek = () => { if (peekTimer) { clearTimeout(peekTimer); peekTimer = null; } };
export const usePanelLayout = create<PanelLayout>((set, get) => {
  /** 220ms 后收回浮出；`wait()` 为真（弹窗 / 确认框还在）就再等一个 220ms。 */
  const leaveSoon = (wait?: () => boolean) => {
    clearPeek();
    const fire = () => {
      if (wait?.()) { peekTimer = setTimeout(fire, 220); return; }
      peekTimer = null;
      if (get().peek) set({ peek: false });
    };
    peekTimer = setTimeout(fire, 220);
  };
  return {
    hidden: readHidden(),
    peek: false,
    toggle: () => {
      clearPeek();
      if (get().hidden) { writeHidden(false); set({ hidden: false, peek: false }); return; }
      peekBlocked = overButton;
      writeHidden(true);
      set({ hidden: true, peek: false });
    },
    show: () => {
      clearPeek();
      if (!get().hidden && !get().peek) return;
      writeHidden(false);
      set({ hidden: false, peek: false });
    },
    hoverButton: (over, pointerType) => {
      if (pointerType === "touch") return;
      clearPeek();
      overButton = over;
      if (over) { if (get().hidden && !peekBlocked && !get().peek) set({ peek: true }); return; }
      peekBlocked = false;
      if (get().peek) leaveSoon();
    },
    hoverPanel: (over, relatedTarget, pointerType, busy) => {
      if (pointerType === "touch" || !get().peek) return;
      clearPeek();
      // 挪回收起键：键自己的 pointerenter 接手（键浮在右栏之上，见 app.css）
      if (over || landsIn(relatedTarget, ".chat-expand-button")) return;
      // 落进确认框之类挂在右栏外的层：那一层还连在文档里就接着等（ConfirmHost 关掉即整棵卸下）
      const into = landsIn(relatedTarget, DIALOG_LAYERS) ? (relatedTarget as Node) : null;
      leaveSoon(() => !!busy?.() || !!into?.isConnected);
    },
  };
});

/** 2026-10-17 Ethan · ≤1180px 左栏不再分档缩窄而是整栏藏起，由侧栏键（聊天卡标题行左端；两态都不挪位）作为抽屉盖在页面左侧（CSS 在 app.css `.studio[data-rail-open]`）。只有一种打开态，点键不钉住（2026-10-18 Ethan 去掉点键钉住）：
 *  - 鼠标 / 笔挪进键 ⇒ 浮出：只认「挪进来」的 pointerenter（调用方传 `movedIn`，`pointerMovedIn(e)`；2026-10-20 Ethan：盖住键的层关掉后键落到静止的指针底下，
 *    那次 enter 不算挪进来、在键里动也不浮出，离开再进才浮出；右栏收起键 2026-10-21 起不用这条规则，见 usePanelLayout）。指针离开键与抽屉 220ms 后收起。悬停浮出的那种鼠标点键不改变它（`hoverOpened`），离开才收；键盘 Enter / Space 与触屏点键照样收（audit 3a455b91 #1、d497c6a3 #1）。
 *    触屏的 pointerenter / pointerleave 不算悬停（调用方传 pointerType，touch 一律忽略），不然在抽屉里点非房间的东西或滚动，pointerleave 就把它收掉。
 *    离开落进弹窗 / 确认框（调用方判 relatedTarget，传 `intoDialog`）不起计时，只记下「指针已在外面」。
 *  - 触屏 / 键盘点键 ⇒ 开着就收、收着就开。调用方传 `clickSource(e)`（键盘激活的 click `detail === 0` ⇒ keyboard，其余取 `pointerType`），
 *    悬停浮出的例外只给鼠标 / 笔这种能悬停的指针。
 *  - 点抽屉外、Esc、选了房间都收起，鼠标与触屏同一套。
 *  「选了房间」= `roomPicked(room)`：左栏行点击（含点的就是当前房 —— `setActiveProject` 同房直接返回、活跃房 id 不变）与活跃房 id 变化（通知 /
 *  深链）都走它（audit 5087961b #1）。活跃房被**清空**（`room === null`：切 team 时 `setActiveTeam` 清活跃房、项目没了）不算选房、不收 ——
 *  2026-10-18 Ethan：切 team 后人还要在这同一个抽屉里挑新组的房，收了就得再开一次。
 *  点键收起后指针还压在键上，这一次悬停不再把它重新浮出（`hoverBlocked`，指针离开键后解除）。不记忆。
 *  2026-10-19 Ethan · 左栏自己开的弹窗（新建项目、新建 / 设置 Assistant —— 右键也开这一只）是抽屉的 fixed 子元素，抽屉一收弹窗就跟着不见：
 *  弹窗开着时左栏调 `hold()` 撑住抽屉 —— 指针离开（含移出浏览器窗口）、Esc、点外面、点键都不收；这期间的「选了房间」记下、弹窗关掉再收。
 *  弹窗关掉（`hold()` 返回的 release）时指针不在抽屉 / 键上（离开过、或调用方按指针位置判在外面）⇒ 照常 220ms 收起；还在上面就留着。 */
type RailDrawer = {
  open: boolean;
  hover: (over: boolean, pointerType?: string, intoDialog?: boolean, movedIn?: boolean) => void;
  toggle: (source?: string) => void;
  close: () => void;
  roomPicked: (room: string | null) => void;
  hold: () => (pointerAway?: boolean) => void;
};
/** 侧栏键 click 的来源：键盘激活的 click `detail === 0`；其余按 PointerEvent 的 `pointerType`（老浏览器的 click 还是 MouseEvent，没有这一位就当 mouse）。 */
export const clickSource = (e: { detail: number; nativeEvent: Event }): string => e.detail === 0 ? "keyboard" : (e.nativeEvent as Partial<PointerEvent>).pointerType || "mouse";
let leaveTimer: ReturnType<typeof setTimeout> | null = null;
let hoverBlocked = false;
let hoverOpened = false;
/** 最近一次鼠标 / 笔的边界事件是「离开键与抽屉」（抽屉开着时才记）；抽屉收起即复位。 */
let pointerOut = false;
let holds = 0;
let closeOnRelease = false;
const clearLeave = () => { if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; } };
export const useRailDrawer = create<RailDrawer>((set, get) => {
  const shut = () => { clearLeave(); hoverOpened = false; pointerOut = false; if (get().open) set({ open: false }); };
  const leaveSoon = () => { clearLeave(); leaveTimer = setTimeout(() => { leaveTimer = null; shut(); }, 220); };
  return {
    open: false,
    hover: (over, pointerType, intoDialog, movedIn = true) => {
      if (pointerType === "touch") return;
      if (!over && intoDialog) { if (get().open) pointerOut = true; return; }
      clearLeave();
      if (over) { pointerOut = false; if (movedIn && !hoverBlocked && !get().open) { hoverOpened = true; set({ open: true }); } return; }
      hoverBlocked = false;
      if (!get().open) return;
      pointerOut = true;
      if (holds === 0) leaveSoon();
    },
    toggle: (source = "mouse") => {
      clearLeave();
      const open = get().open;
      if (open && (holds > 0 || (hoverOpened && source !== "keyboard" && source !== "touch"))) return;
      hoverOpened = false;
      if (open) { hoverBlocked = true; shut(); } else { hoverBlocked = false; set({ open: true }); }
    },
    close: () => { if (holds === 0) shut(); },
    roomPicked: (room) => {
      if (room === null) return;
      if (holds > 0) { closeOnRelease = true; return; }
      shut();
    },
    hold: () => {
      holds += 1;
      clearLeave();
      let released = false;
      return (pointerAway) => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds > 0) return;
        if (closeOnRelease) { closeOnRelease = false; shut(); return; }
        if (get().open && (pointerOut || pointerAway === true)) { pointerOut = true; leaveSoon(); }
      };
    },
  };
});
