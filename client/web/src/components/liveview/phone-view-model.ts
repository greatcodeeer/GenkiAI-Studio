/**
 * 手机画面与 iPhone 插件页 Phone 一步的判据（不碰 DOM，`plugins` 与 `phone-view` 探针核对）：
 *  - 哪个房间有手机画面（`canUseIphoneInRoom`）：一只 Assistant 的房间，而且 shared `canUseIphoneIn` 成立
 *    （我是主人、这只从没共享过、我的 iPhone 插件里有一台已配对的主机）。
 *  - 聊天中区铺什么（`askStageOf`）：浏览器接管卡 ⇒ 浏览器；手机接管卡（`phoneTakeover`）或画面开着（标题行的手机键）⇒ 手机。
 *  - 画面上罩什么（`phoneOverlay`）：`/ws/phoneview` 的每个状态各一层，按钮是 restart / claim / 重连。
 *  - Phone 一步有没有 Set up（`phoneCanSetUp`）：挡着的只有 not_set_up / ios17_tunnel；Check again 总在。
 *  - 聊天区的画面开没开记在 `usePhoneView`（按聊天房间，`phoneViewNext`）；记录跟着各个 store 走（模块里订阅），不靠哪个组件挂着。
 *    画面连的是插件房间（`plugins.iphone.room`），不是聊天房间。iPhone 插件页连上以后自己挂一份画面，不经这份记录（打开前先关掉聊天区那一份）。
 */
import { create } from "zustand";
import { canAnswerBrowserAsk, canUseIphoneIn, parseStaffRoom, setActiveLibraryFile, useActiveProjectStore, useAuthStore, usePluginsStore, useStaffStore, type AskRequest, type PhoneViewErrMsg, type PhoneViewServerMsg, type PhoneViewState, type PluginsInfo, type RemotePhoneCheck, type StaffInfo } from "@genkiai-studio/shared";

// ── 哪个房间有手机画面 ──────────────────────────────────────────────────────

/** 这个房间是一只 Assistant 的房间，而且看的人能在里面用手机（标题行的手机键、手机接管卡都只认这一条）。 */
export function canUseIphoneInRoom(
  projectId: string | null | undefined,
  staffs: readonly (Pick<StaffInfo, "id"> & Parameters<typeof canUseIphoneIn>[0])[],
  userId: string | null | undefined,
  plugins: PluginsInfo | null | undefined,
): boolean {
  const staffId = projectId ? parseStaffRoom(projectId) : null;
  const seat = staffId ? staffs.find((s) => s.id === staffId) : undefined;
  return !!seat && canUseIphoneIn(seat, userId, plugins);
}

// ── 画面开没开（按聊天房间记） ─────────────────────────────────────────────

/** `room` = 正在看的画面所在的聊天房间（null = 没开）。 */
export interface PhoneViewRecord {
  room: string | null;
}
/** 此刻看到的：活跃的聊天房间；看的人能不能在里面用手机（整条 `canUseIphoneIn`）。 */
export interface PhoneViewSeen {
  projectId: string | null;
  access: boolean;
}

/**
 * 记录怎么跟着此刻走（纯函数，没变就回原对象）：离开画面所在的房间、或这个房间不再能用手机（主机删了 / 换成还没配好的、这只共享了、换了人）⇒ 关。
 * 关了就是关了：之后只有人再点标题行的手机键才开。
 */
export function phoneViewNext(cur: PhoneViewRecord, seen: PhoneViewSeen): PhoneViewRecord {
  const room = cur.room !== null && cur.room === seen.projectId && seen.access ? cur.room : null;
  return room === cur.room ? cur : { room };
}

export const usePhoneView = create<PhoneViewRecord>(() => ({ room: null }));

function phoneViewSeen(): PhoneViewSeen {
  const projectId = useActiveProjectStore.getState().projectId;
  return { projectId, access: canUseIphoneInRoom(projectId, useStaffStore.getState().staffs, useAuthStore.getState().user?.id, usePluginsStore.getState().plugins) };
}
/** 按此刻的各个 store 收拾记录；没开着就不看。 */
function syncPhoneView(): void {
  const cur = usePhoneView.getState();
  if (cur.room === null) return;
  const next = phoneViewNext(cur, phoneViewSeen());
  if (next !== cur) usePhoneView.setState(next);
}

/** 标题行的手机键：打开这个房间的画面。聊天卡此刻在看文件就切回 Chat 页签（画面铺在聊天区里，文件页签留着）。 */
export function openPhoneView(room: string): void {
  setActiveLibraryFile(null);
  usePhoneView.setState({ room });
  syncPhoneView();
}
/** 关掉聊天区的画面（标题行的手机键再点一次、换账号、iPhone 插件页连上之前）。 */
export function closePhoneView(): void {
  if (usePhoneView.getState().room !== null) usePhoneView.setState({ room: null });
}
export function togglePhoneView(room: string): void {
  if (usePhoneView.getState().room === room) closePhoneView();
  else openPhoneView(room);
}

// 记录跟着房间、名单、插件与登录走；换了账号或 Studio ⇒ 关
useActiveProjectStore.subscribe(syncPhoneView);
useStaffStore.subscribe(syncPhoneView);
usePluginsStore.subscribe(syncPhoneView);
useAuthStore.subscribe((state, previous) => {
  if (state.token !== previous.token || state.serverUrl !== previous.serverUrl) closePhoneView();
  else syncPhoneView();
});

// ── 聊天中区铺什么 ──────────────────────────────────────────────────────────

export type AskStage = "browser" | "phone" | null;

/**
 * 聊天中区的「舞台」：
 *  - 弹着的卡是浏览器接管、我能答 ⇒ browser（与从前一样）；
 *  - 弹着的卡是手机接管（`phoneTakeover`），而且这个房间能用手机（`phoneRoom`）⇒ phone（phoneAsk = true：卡浮在画面上，画面没有关闭键，答卡即收）；
 *  - 主人从标题行打开了这个房间的画面 ⇒ phone（有卡就浮在画面上，没卡只铺画面）。
 * shown = 卡区此刻弹着卡（不在 loading 窗口里）。
 */
export function askStageOf(o: {
  shown: boolean;
  current: Pick<AskRequest, "browserTakeover" | "browserUserId" | "phoneTakeover"> | null | undefined;
  userId: string | null | undefined;
  phoneRoom: boolean;
  phoneOpen: boolean;
}): { stage: AskStage; phoneAsk: boolean } {
  const current = o.shown ? o.current : null;
  if (current?.browserTakeover && canAnswerBrowserAsk(current, o.userId)) return { stage: "browser", phoneAsk: false };
  const phoneAsk = !!current?.phoneTakeover && o.phoneRoom;
  return { stage: phoneAsk || (o.phoneRoom && o.phoneOpen) ? "phone" : null, phoneAsk };
}

// ── 画面的状态与罩层 ────────────────────────────────────────────────────────

/** 一条 `/ws/phoneview` 连接看到的样子：link = 这条 WS 还连着没有；state 等 = 服务端最近一次 hello / state。 */
export interface PhoneViewModel {
  link: "open" | "closed";
  state: PhoneViewState;
  reason?: string;
  /** 同一个人在别的设备上看着（服务端只推给一台）。 */
  elsewhere: boolean;
  /** 服务端的 err 帧原话（之后它关连接）。 */
  error?: string;
  screen?: { w: number; h: number };
}
export const PHONE_VIEW_INITIAL: PhoneViewModel = { link: "open", state: "connecting", elsewhere: false };

/**
 * 这一刻能不能操作手机：连接还在、画面 live、而且是**这里**在收画面。不成立时手势 / 键 / 字 / Home 一律不发（隐藏输入框收起、禁用、清空）。
 * 规则（review round 3 起，服务端同一条）：非活跃观看端的输入 Studio **直接丢掉**，不当 claim；画面换到这台只有两条路 ——
 * 罩层上明确的「Show here」（`claim`），或新开一条观看端（打开即活跃：标题行手机键、iPhone 插件页连上、手机接管卡挂上、断线后 Retry 重连）。
 * 所以这道闸不是为了防抢画面，而是别让人在看不到画面时打的字、点的手势悄悄丢掉还以为生效了：输入框直接禁用、清空。
 */
export function phoneCanDrive(model: Pick<PhoneViewModel, "link" | "state" | "elsewhere">): boolean {
  return model.link === "open" && model.state === "live" && !model.elsewhere;
}

/** 收到服务端一帧文字：hello / state 换状态；err 记下原话并当作断开（服务端随后关连接）。 */
export function phoneViewOnServer(model: PhoneViewModel, msg: PhoneViewServerMsg | PhoneViewErrMsg): PhoneViewModel {
  if (msg.t === "err") return { ...model, link: "closed", error: msg.message || msg.code };
  if (msg.t !== "hello" && msg.t !== "state") return model;
  return {
    link: "open",
    state: msg.state,
    ...(msg.reason ? { reason: msg.reason } : {}),
    elsewhere: msg.viewing === "elsewhere",
    ...(msg.screen ? { screen: msg.screen } : model.screen ? { screen: model.screen } : {}),
  };
}

export type PhoneAction = "restart" | "claim" | "reconnect";
/** 罩层：none = 露出画面；spinner = 菊花 + 一句；message = 一句 + 原因 + 一个键。text / label 是 i18n 键。 */
export type PhoneOverlay =
  | { kind: "none" }
  | { kind: "spinner"; text: string }
  | { kind: "message"; text: string; reason?: string; action?: { do: PhoneAction; label: string } };

/** 这一刻画面上罩什么（hasFrame = 已经画出过一帧）。 */
export function phoneOverlay(model: PhoneViewModel, hasFrame: boolean): PhoneOverlay {
  if (model.link === "closed") return { kind: "message", text: "pv.lost", ...(model.error ? { reason: model.error } : {}), action: { do: "reconnect", label: "pv.retry" } };
  const why = model.reason ? { reason: model.reason } : {};
  switch (model.state) {
    case "connecting":
    case "live":
      if (model.elsewhere) return { kind: "message", text: "pv.elsewhere", action: { do: "claim", label: "pv.showHere" } };
      if (model.state === "connecting") return { kind: "spinner", text: "pv.connecting" };
      return hasFrame ? { kind: "none" } : { kind: "spinner", text: "pv.waitingFrame" };
    case "offline":
      return { kind: "message", text: "pv.offline" };
    case "no_host":
      return { kind: "message", text: "pv.noHost" };
    case "outdated":
      return { kind: "message", text: "pv.outdated" };
    case "error":
      return { kind: "message", text: "pv.error", ...why, action: { do: "restart", label: "pv.retry" } };
    case "ended":
      return { kind: "message", text: "pv.ended", ...why, action: { do: "restart", label: "pv.retry" } };
    case "idle_released":
      return { kind: "message", text: "pv.idleReleased", action: { do: "restart", label: "pv.resume" } };
    default:
      return { kind: "message", text: "pv.error", ...why, action: { do: "restart", label: "pv.retry" } };
  }
}

/**
 * 上行的一段字至多 1000 个字：长的粘贴切成几段、顺序发。单位与服务端 `phoneLiveInput` 一致 —— 按**码点**数
 * （服务端 `[...text].slice(0, PHONE_TEXT_MAX)`），不按 UTF-16 的 `.length`；按码点切也就不会把代理对劈成两半。
 */
export const PHONE_TEXT_MAX = 1000;
export function phoneTextChunks(text: string, max = PHONE_TEXT_MAX): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += max) out.push(chars.slice(i, i + max).join(""));
  return out;
}

// ── iPhone 插件页的 Phone 一步 ──────────────────────────────────────────────

/**
 * Set up 只在「没就绪、而且挡着的只有 Set up 本身能修的」时给：没起来（`not_set_up`）、iOS 17+ 的隧道没起来（`ios17_tunnel`，
 * helper 的那句话就是让人再按一次 Set up）、或者还没绑。别的缺项（开发者模式、密码、没信任、绑在别处…）Set up 修不了。
 * 不认识的 code（服务端以后新加的，比如操作超时被停）一律当「Set up 修不了」：照样写出它的那句话，键只有 Check again。
 */
const SETUP_FIXES: ReadonlySet<string> = new Set(["not_set_up", "ios17_tunnel"]);

/** 一份检查结果下 Phone 一步有没有 Set up（Check again 总在）。 */
export function phoneCanSetUp(result: Pick<RemotePhoneCheck, "ready" | "phone" | "binding" | "missing"> | null | undefined): boolean {
  return !!result && !result.ready && !!result.phone && (result.binding === "none" || result.binding === "this") && result.missing.every((m) => SETUP_FIXES.has(m.code));
}
