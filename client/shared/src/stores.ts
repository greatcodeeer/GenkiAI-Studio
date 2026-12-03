/**
 * 客户端状态中枢（zustand）— web / mobile 共用的全部业务逻辑。
 * 视图层只做两件事：订阅这些 store、调用下面导出的 action 函数。
 *
 * 装配流程：平台端调用 initStudio({ storage }) → hydrate 持久化字段 →
 * connectStudio() 建立 WS → dispatchFrame 把服务端帧归约进各 store。
 */
import { pinLockedInOrder, pinQueueItemToTop, queueReorderLocked, runDenialBody, RUN_START_ACK_TIMEOUT_MS, RUN_STORAGE_OVER_QUOTA } from "./run-controls.js";
import { clearAskDraft, pruneAskDrafts, resetAskDrafts } from "./ask-draft.js";
import { resetUploads } from "./upload-queue.js";
import { create } from "zustand";
import { getClientPlatform, localizeServerMessage, sharedText, StudioApi, type UploadBody, type UploadProgress } from "./api.js";
import { StudioSocket, type WsStatus } from "./ws-client.js";
import { nowMs } from "./retry-schedule.js";
import { VoiceUsageOutbox } from "./voice-usage-outbox.js";
import type { VoiceUsageFrame } from "./voice-call.js";
import type { C2S, S2C, AttachmentRef, StaffInfo, ServerCapabilities } from "./protocol.js";
import { parseStaffRoom, staffRoomKey } from "./protocol.js";
import { isMeetingOpening, type MeetingOpening } from "./meeting.js";
import { meetBotBrief, type MeetBotInfo, type MeetBotRole } from "./meetbot.js";
import { DEFAULT_CHAT_ROOM, EMPTY_MEETING_STATE, NON_HUMAN_CHAT_AUTHORS, SPACE_GONE_CLOSE_CODE, TASK_ROOM, isNonHumanChatAuthor, peerSuggestionOf, taskLogTime } from "./types.js";
import { projectMembers } from "./composer.js";
import { isAiAuthorId } from "./staff.js";
import { checkQueueDetails, checkQueueTitle } from "./limits.js";
import { mergeNotes, normalizeNoteText, settledDrafts, type ProjectNote } from "./project-notes.js";
import type {
  AssistantAvatar,
  AskRequest,
  BgTask,
  ChatMessage,
  ChatPendingInfo,
  ContextInfo,
  CronJob,
  CronSchedule,
  DeviceSessionInfo,
  LiveToolInfo,
  MeetingState,
  PhaseState,
  PresenceUser,
  PluginsInfo,
  ProjectPhase,
  ProjectInfo,
  LibraryEntryView,
  LibraryTreeView,
  LibraryKindParam,
  DomainInfo,
  ProjectSnapshot,
  MainServiceRestartInfo,
  QueueArchivedCounts,
  QueueItem,
  QueueItemClientStatusPatch,
  QueueItemType,
  RunState,
  ClaudeAccountId,
  CliAccountMutation,
  CliAccountQuota,
  CliAccountsMeta,
  ServerMeta,
  SessionInfo,
  StepsDoc,
  StoredAccount,
  Team,
  TurnActivity,
  TurnState,
  User,
  UserLang,
  WebSessionInfo,
  HostUpdateInfo,
  AgentLinkInfo,
  RemoteHostInfo,
} from "./types.js";
import { isCredentialFailure, taskRunning } from "./types.js";
import { cliUsageForActiveAccounts } from "./cli-usage-view.js";

// ─── 平台注入的持久化 ────────────────────────────────────────────────────────

export interface KVStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
}

const KEYS = {
  token: "genkiai.token",
  serverUrl: "genkiai.serverUrl",
  activeProject: "genkiai.activeProject",
  activeTeam: "genkiai.activeTeam",
  accounts: "genkiai.accounts",
  uiCache: "genkiai.uiCache",
  chatCache: "genkiai.chatCache",
  screenCuts: "genkiai.screenCuts",
  projectSeen: "genkiai.projectSeen",
  /** task 房已读水位（audit#1 cc37d2e5 [2]）：per-project 时刻，任务按钮未读点的持久判据 */
  taskSeen: "genkiai.taskSeen",
  meetingPending: "genkiai.meetingPending",
  /** T146(review#1 F2) · 当前 space 的 relay 子域会话（App 专用，见 RELAY_SESSION_HEADER） */
  relaySession: "genkiai.relaySession",
} as const;

/**
 * T174 · 持久化键名的**唯一声明处**对外开放。
 * iPad 外壳要在 WebView 的首帧脚本之前把身份写进 localStorage，写的必须是 web 侧 hydrate
 * 会去读的那两个键 —— 抄一份字面量就是必然漂移（键名改了，注入还写着老名字，
 * 表现是"iPad 上永远停在登录卡片"，而两端代码看起来都对）。
 */
export const STORAGE_KEYS = KEYS;

let storage: KVStorage | null = null;
/** 平台注入的持久化适配器（`initStudio` 之前为 null）。给活在 stores 之外的每用户本地偏好用
 *  （2026-09-17 首用：`auto-input.ts` 的 Auto-Input 预设列表）—— 读写都要能容忍 null（探针 / 未初始化）。 */
export function kvStorage(): KVStorage | null {
  return storage;
}
export const api = new StudioApi();
// T229 · 持 Bearer 的 HTTP 被 Studio 判「票已死」 ⇒ 与 WS `auth.err` 同一条终态（authError 置位、停止重连）
api.setUnauthorizedHandler(() => markSessionDead(sharedText("server.authExpired")));
let socket: StudioSocket | null = null;
let screenCuts: Record<string, number> = {};

// ─── auth / meta ────────────────────────────────────────────────────────────

interface AuthState {
  hydrated: boolean;
  token: string | null;
  user: User | null;
  serverUrl: string;
  /** T123：存储里**真有**过 serverUrl（区别于 hydrate 用 defaultServerUrl 填充的值）。
   *  fresh 首屏判定只能看它：store.serverUrl 被缺省合流后分不出「已存」与「填充」。 */
  serverStored: boolean;
  meta: ServerMeta | null;
  metaSession: number;
  metaRefresh?: { id: number; state: "loading" | "ready" | "failed" };
  authError: string | null;
  /** T109 面D：部署级能力（auth.ok 下发）。缺省 = 外部租户安全默认（internalTools 假）——
   *  重连/换服务器前保持保守，别让上一个服务器的能力泄漏到新连接。 */
  capabilities: ServerCapabilities;
}

export const useAuthStore = create<AuthState>(() => ({
  hydrated: false,
  token: null,
  user: null,
  serverUrl: "",
  serverStored: false,
  meta: null,
  metaSession: 0,
  authError: null,
  capabilities: { internalTools: false },
}));

// ─── 连接 ───────────────────────────────────────────────────────────────────

interface ConnectionState {
  status: WsStatus;
  /** auth.ok 已收到（open 但未 ready 说明 token 校验中/失败） */
  ready: boolean;
  /**
   * 下一次自动重连的时刻（`nowMs()` 域，与 ws-client 排定时器用的是同一把尺）。
   * `null` = 此刻没有在排队的自动重连（连着 / 正在拨 / 已停手）。遮罩靠它画倒计时。
   */
  retryAt: number | null;
  /** 自动重连预算（1 分钟）已耗尽：**不会再自动重拨了**，等用户手动点。 */
  retryExhausted: boolean;
  /** 回前台后发出的存活探测还没等到 pong —— 连接「未经证实」，遮罩显示 Syncing。 */
  probing: boolean;
  /** 本次连接建立后、活跃项目的快照还没回来 —— 用户此刻盯着的是旧数据。 */
  syncPending: boolean;
  /** 这次断线若发生在这个时刻之前，判定为「resume 探测捅出来的」→ 不给 1.2s 宽限。 */
  resumeGuardUntil: number;
  /** 最近一次「真回前台」的时刻（markResume 落）。iOS 聊天列表拿它做积压缓冲的
   *  起跑信号（chatTail.ts A 段）——只当变化检测用，不参与时间运算。0 = 冷启动尚未 resume。 */
  resumeAt: number;
  /**
   * T157 · 服务端最近宣告的自更新状态（auth.ok 携带 + `hostUpdate` 帧更新）。**断线不清空** ——
   * 更新的重启本身就是一次断线，遮罩正是靠它在断线期间说「正在更新」而不是「重连中」；
   * 重连成功后 auth.ok 带来新进程的状态（idle）才把它换掉。null = 老服务端 / 尚未收到。
   */
  hostUpdate: HostUpdateInfo | null;
  /**
   * 3-2 · 工作机链路状态（auth.ok 之后紧跟的 `agentLink` 帧 + 每次转换一帧；事实源 = 服务端 `machineState`）。**断线不清空**：
   * WS 自己断着时另有遮罩，重连后 auth.ok 紧跟的那一帧把它换成新进程的读数。null = 老服务端 / 尚未收到 ⇒ 端上不画。
   */
  agentLink: { machineId: string; link: AgentLinkInfo } | null;
}

export const useConnectionStore = create<ConnectionState>(() => ({
  status: "idle",
  ready: false,
  retryAt: null,
  retryExhausted: false,
  probing: false,
  syncPending: false,
  resumeGuardUntil: 0,
  resumeAt: 0,
  hostUpdate: null,
  agentLink: null,
}));

/**
 * 同步态的两道**超时兜底**（2026-07-29）。遮罩是全屏阻断的，所以每一条"等待"都必须有
 * 自己的放行阀 —— 漏一帧就是永久锁死界面，比多显示一会儿严重得多。
 */
/** 快照等待上限：超时即放行并降级（用户看到的仍是旧数据，但至少能操作）。 */
const SYNC_TIMEOUT_MS = 5_000;
/** 探测等待上限：比 ws-client 的 PROBE_TIMEOUT_MS(4s) 宽一档，兜住「ping 根本没发出去」那条路。 */
const PROBE_GUARD_MS = 6_000;
/** resume 之后多久内的断线仍算「探测捅出来的」（探测超时上限 4s + 余量）。 */
const RESUME_GUARD_MS = 8_000;

let syncGateTimer: ReturnType<typeof setTimeout> | null = null;
let probeGuardTimer: ReturnType<typeof setTimeout> | null = null;

function clearSyncGateTimer(): void {
  if (syncGateTimer) {
    clearTimeout(syncGateTimer);
    syncGateTimer = null;
  }
}
function clearProbeGuardTimer(): void {
  if (probeGuardTimer) {
    clearTimeout(probeGuardTimer);
    probeGuardTimer = null;
  }
}

/** 连接刚建立：活跃项目的快照还在路上，开闸等它（带超时放行）。 */
function armSyncGate(): void {
  clearSyncGateTimer();
  useConnectionStore.setState({ syncPending: true });
  syncGateTimer = setTimeout(() => {
    syncGateTimer = null;
    // 降级放行而不是继续等：快照可能因任何原因不来，界面不能陪葬
    useConnectionStore.setState({ syncPending: false });
  }, SYNC_TIMEOUT_MS);
}

/** 快照到了（或连接没了）——同步态结束。 */
function releaseSyncGate(): void {
  clearSyncGateTimer();
  if (useConnectionStore.getState().syncPending) useConnectionStore.setState({ syncPending: false });
}

/**
 * App 回到前台 / 标签页重新可见（2026-07-29，Ethan 拍板）。
 *
 * 语义是「**回前台 = 连接未经证实**」：先把遮罩盖上（`probing`），再发探测。不等 1.2s 宽限 ——
 * 那条宽限是给"断线抖动"用的，而这里根本还不知道断没断，让用户对着可能已经死掉的界面
 * 操作才是真正的坏结果。
 * 例外：刚打开的连接（ws-client `PROBE_FRESH_MS`）。握手本身就是证据，不探测，遮罩也不盖。
 *
 * 三条出口都必须闭合，否则全屏遮罩会锁死：
 *   ① pong 回来 → ws-client `onProbe(false)`；
 *   ② 探测超时判死 → `dropDead()` 里 `setProbing(false)`，遮罩翻成 Reconnecting；
 *   ③ **ping 根本没发出去**（socket 不在 open）→ ws-client 不会置位，但这里已经先置了，
 *      所以必须自带一个 `PROBE_GUARD_MS` 的兜底闸。
 */
/**
 * 告诉服务端「我进/出后台了」（rubric R3）。
 *
 * 这是判死的**第二个输入**在生产路径上的唯一来源 —— 少了这条线，
 * `wsLivenessAction` 的 `background` 参数就永远只有 `false`，
 * 签名变了而行为一格没变（那正是这条判据的红线）。
 * web 由 `bindVisibilityProbe` 的 visibilitychange 调用，RN 由 `useAppStateProbe` 调用。
 */
/**
 * 最近一次平台状态事实要独立于 socket 存活：RN 的 AppState effect 会先于 AsyncStorage
 * 水合完成，而 socket 可能后建、重建。只写 `socket?.setBackground()` 会把这个最早也最
 * 关键的状态丢掉，仍留下「probe 已看见 background、连接却以默认 false 建立」的窗口。
 */
let clientBackground: boolean | null = null;
export function markAppBackground(background: boolean): void {
  clientBackground = background;
  socket?.setBackground(background);
}

export function markResume(): void {
  const st = useConnectionStore.getState();
  /**
   * **guard 必须落在 ready 判断之前**（review #1 @ `fc3b51b8` 的 finding）。
   *
   * 回前台时连接**可能早就断了** —— iOS 后台期间 JS 整个挂起，恢复时 `onclose` 常常排在
   * `AppState('active')** 之前**被处理；web 那边标签页被深度节流时同理。此时 `ready` 已是
   * false，旧实现直接 return，于是 `resumeGuardUntil` 永远不落 → `isImmediatePhase` 拿到
   * `fromResume=false` → 遮罩仍要走满 1.2s 宽限。
   *
   * 那正是本特性要消灭的场景，而且是**最常见的一种 resume**（后台够久，连接自然就死了）：
   * 用户切回来，对着一个已经确定死掉的界面还能继续操作 1.2 秒。讽刺的是旧实现把
   * "可能死了"照顾到了，却漏掉了"确定死了"。
   */
  useConnectionStore.setState({ resumeGuardUntil: nowMs() + RESUME_GUARD_MS, resumeAt: nowMs() });
  // 已经断了就没什么可探的：**不置 probing** —— 置了遮罩会说"正在同步"，
  // 而此刻的真相是"正在重连"，那是另一句不成立的话。
  if (!st.ready) {
    const auth = useAuthStore.getState();
    // 回前台也是一次明确重试：后台可能已耗尽预算，或仍停在退避等待。
    // 复用 Retry 的在途守卫；已完成握手但尚在鉴权的连接继续等待，不重复换线。
    if (auth.hydrated && auth.token && !auth.authError && socket?.getStatus() !== "open") connectStudio();
    return;
  }
  // 刚打开的连接不探测（ws-client `PROBE_FRESH_MS`）：没有回音可等，遮罩不盖。
  // 不这样的话，重连后马上回前台会白盖 6 秒（只有下面的兜底闸能放行）
  if (socket?.probeLiveness() === "fresh") return;
  useConnectionStore.setState({ probing: true });
  clearProbeGuardTimer();
  probeGuardTimer = setTimeout(() => {
    probeGuardTimer = null;
    if (useConnectionStore.getState().probing) useConnectionStore.setState({ probing: false });
  }, PROBE_GUARD_MS);
}

// ─── 项目列表 / Teams ────────────────────────────────────────────────────────

interface ProjectsState {
  hydrated: boolean;
  projects: ProjectInfo[];
  activeId: string | null;
}

export const useProjectsStore = create<ProjectsState>(() => ({
  hydrated: false,
  projects: [],
  activeId: null,
}));

/**
 * app 图标角标的权威值（2026-09-03）：服务端按连接人算「可见的、还挂着 ask 卡的房间数」，
 * 随 auth.ok / proj 帧下发，与 APNs 推的 badge 同一事实源。iOS 收到就 setBadgeCount ——
 * 静默 badge 推送丢一条（APNs 抖动无重试）时角标不再永久挂住：App 一打开、WS 一连上就校正。
 * `null` = 尚未收到 / 老服务端不下发（端上不动图标）。
 */
export const useAskBadgeStore = create<{ badge: number | null }>(() => ({ badge: null }));

function applyAskBadge(badge: number | undefined): void {
  if (typeof badge !== "number" || !Number.isFinite(badge)) return;
  const next = Math.max(0, Math.floor(badge));
  if (useAskBadgeStore.getState().badge !== next) useAskBadgeStore.setState({ badge: next });
}

// ─── 多账号（web HUD）────────────────────────────────────────────────────────

export const useAccountsStore = create<{ accounts: StoredAccount[] }>(() => ({ accounts: [] }));

function upsertAccountList(list: StoredAccount[], token: string, user: User): StoredAccount[] {
  // 同一用户重新登录（新 token）只保留最新一条
  return [...list.filter((a) => a.token !== token && a.user.id !== user.id), { token, user }];
}

async function persistAccounts(list: StoredAccount[]): Promise<void> {
  useAccountsStore.setState({ accounts: list });
  await storage?.set(KEYS.accounts, JSON.stringify(list));
}

/** 切到另一个已登录账号（整页重载，干净复位所有 store）。 */
export async function switchAccount(token: string): Promise<void> {
  await storage?.set(KEYS.token, token);
  if (typeof location !== "undefined") location.reload();
}

/** 注销某个账号：服务端作废 token + 本地移除；若是当前账号则切到下一个或回登录页。 */
export async function logoutAccount(token: string): Promise<void> {
  await api.logoutWith(token);
  const rest = useAccountsStore.getState().accounts.filter((a) => a.token !== token);
  await persistAccounts(rest);
  if (token === useAuthStore.getState().token) {
    const next = rest[0];
    if (next) {
      await storage?.set(KEYS.token, next.token);
      if (typeof location !== "undefined") location.reload();
    } else {
      await logoutStudio();
    }
  }
}

interface TeamsState {
  /** 我所属的 teams（auth.ok 下发） */
  teams: Team[];
  /** 当前视图过滤的 team；null = 全部（admin 常用） */
  activeTeamId: string | null;
}

export const useTeamsStore = create<TeamsState>(() => ({
  teams: [],
  activeTeamId: null,
}));

// ─── 席位 = Assistant（T109 面A 的 staff 席位；2026-09-07 共享 Staff 退役后只剩每人自己的）──
// rail Assistant 页签的数据源：auth.ok / staff 帧全量下发（列表 + 运行态一体）。
// 席位聊天流复用 activeProject 通道（activeId = staff:<id>），无独立消息存储。
interface StaffState {
  hydrated: boolean;
  staffs: StaffInfo[];
}

export const useStaffStore = create<StaffState>(() => ({ staffs: [], hydrated: false }));

// ─── 插件（Mail / iPhone）─────────────────────────────────────────────────────
// 插件属于成员本人：`auth.ok.plugins` 给整份，之后邮箱或 iPhone 主机的状态一变，服务端发 `plugins` 帧再给整份。
// 空对象 = 这个人没有可用的插件（演示账号、两样都没开的 Studio、不发这一格的老服务端）：界面不画 Plugins 入口。
interface PluginsState {
  plugins: PluginsInfo;
}

export const usePluginsStore = create<PluginsState>(() => ({ plugins: {} }));

/** 打开某个席位的独立聊天流（rail Assistant 页签入口；房间键 = staff:<id>）。 */
export function openStaffRoom(staffId: string): void {
  setActiveProject(staffRoomKey(staffId));
}

/** 2026-09-07 · Assistant 交接建项的落点信号：服务端 `staff.handoff` 帧到达时活跃房间已切到新项目
 *  （`setActiveProject`），这里再记一个自增序号，让两端的"页签/席"跟着换（web rail 落 Project、
 *  iOS 落 Work 席）—— 活跃房间本身只是个 id，光看它分不出"用户点的"还是"交接来的"。 */
interface HandoffState {
  seq: number;
  projectId: string | null;
  staffId: string | null;
}
export const useHandoffStore = create<HandoffState>(() => ({ seq: 0, projectId: null, staffId: null }));

// ─── T165 · Library 三档策略（rail 第三 tab 的数据源）────────────────────────
// 两端共用：web 面板可写（勾选/自定义）；iOS 自 T169 起也可写，但入口只在底部按钮组
// （新建自定义），行内仍无勾选调档 —— 见 T166 rubric Amendment 1。列表经 REST 拉取（策略是
// 低频配置，不走 WS 帧）；写路由的响应就是新列表，直接回灌 store。
/** T219 review#1 · 各清单是否已有一份权威数据：refresh 成功一起置真；写路径（勾选/新建）回灌只置**自己那份**，
 *  另一份还没到就仍是 false —— 单个布尔盖两张清单会让"skills 写成功了、mcp 其实没读到"渲染成假空态。 */
export interface LibraryLoaded {
  skill: boolean;
  mcp: boolean;
}

interface LibraryState {
  skill: LibraryEntryView[];
  mcp: LibraryEntryView[];
  loaded: LibraryLoaded;
  /** 上一次读取失败的原因 —— 只在**没有可显示数据**时置（有数据的瞬时失败照旧保持上一份、不打扰）；
   *  读成功或写路径回灌即清空。视图靠它把"还在加载"与"读失败了、可重试"分开，否则首读失败就是永远的菊花。 */
  error: string | null;
  /** 当前用户能不能勾选 / 新建自定义条目（owner 与 Admin 团队）。服务端随列表下发；读到之前按可改画，闸始终在服务端。 */
  canManage: boolean;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 租户边界计数：`resetLibraryStores()` 每跑一次 +1。Library / 共享域的异步读写在 await 之前记下它，
 *  回来时变了 ⇒ 响应属于上一个身份 / Space（请求发在边界之前），丢掉不回灌 —— 否则迟到的响应会把旧 Space 的清单写进新 Space 的侧栏。 */
let libraryEpoch = 0;

export const useLibraryStore = create<LibraryState>(() => ({ skill: [], mcp: [], loaded: { skill: false, mcp: false }, error: null, canManage: true }));

/** 拉取租户面两张清单（Library tab 打开 / 切子 tab 时调用）。失败：有数据 ⇒ 保持上一份；
 *  还没有任何一份 ⇒ 记 error（视图显示"加载失败 + Retry"，不再永远转圈）。 */
export async function refreshLibrary(): Promise<void> {
  const epoch = libraryEpoch;
  try {
    const [skill, mcp] = await Promise.all([api.libraryView("skills"), api.libraryView("mcp")]);
    if (epoch !== libraryEpoch) return;
    useLibraryStore.setState({ skill: skill.entries, mcp: mcp.entries, loaded: { skill: true, mcp: true }, error: null, canManage: skill.canManage && mcp.canManage });
  } catch (err) {
    if (epoch !== libraryEpoch) return;
    const { loaded } = useLibraryStore.getState();
    if (!loaded.skill || !loaded.mcp) useLibraryStore.setState({ error: errText(err) });
  }
}

/** 写路径回灌：服务端返回的是该 kind 的**权威新列表** ⇒ 这一份即刻就绪（另一份的就绪位不动）。
 *  `epoch` = 发请求前记下的租户边界计数；中途过了边界 ⇒ 不回灌（写本身已落在旧 Space，照旧成功返回）。 */
function applyLibraryEntries(kind: LibraryKindParam, entries: LibraryEntryView[], epoch: number): void {
  if (epoch !== libraryEpoch) return;
  const { loaded } = useLibraryStore.getState();
  useLibraryStore.setState(
    kind === "skills" ? { skill: entries, loaded: { ...loaded, skill: true }, error: null } : { mcp: entries, loaded: { ...loaded, mcp: true }, error: null },
  );
}

/** 租户勾选（web）。必须档的拒绝来自服务端 —— 这里把错误抛给调用方提示。 */
export async function toggleLibraryEntry(kind: LibraryKindParam, slug: string, enabled: boolean): Promise<void> {
  const epoch = libraryEpoch;
  applyLibraryEntries(kind, await api.setLibraryEnabled(kind, slug, enabled), epoch);
}

/** 创建自定义条目（web / iOS）。成功后服务端返回新列表，直接回灌。 */
export async function createLibraryCustom(
  kind: LibraryKindParam,
  payload: Parameters<typeof api.createLibraryCustom>[1],
): Promise<void> {
  const epoch = libraryEpoch;
  applyLibraryEntries(kind, await api.createLibraryCustom(kind, payload), epoch);
}

/** 改自定义条目（web / iOS 的编辑面）。成功后服务端返回新列表，直接回灌。 */
export async function updateLibraryCustom(kind: LibraryKindParam, slug: string, payload: Parameters<typeof api.updateLibraryCustom>[2]): Promise<void> {
  const epoch = libraryEpoch;
  applyLibraryEntries(kind, await api.updateLibraryCustom(kind, slug, payload), epoch);
}

/** 删自定义条目（web / iOS 的编辑面）。成功后服务端返回新列表，直接回灌。 */
export async function deleteLibraryCustom(kind: LibraryKindParam, slug: string): Promise<void> {
  const epoch = libraryEpoch;
  applyLibraryEntries(kind, await api.deleteLibraryCustom(kind, slug), epoch);
}

// ─── T166 · 公司知识库（Library → Folder 子 tab 的数据源）────────────────────
// 两端可写（上传/建目录/重命名/删除）：web 的重命名/删除走右键菜单，iOS 走长按菜单，
// 上传/建目录在底部按钮组。写路由响应即新树，直接回灌。
interface LibraryFolderState {
  tree: LibraryTreeView | null;
  loaded: boolean;
  /** 同 LibraryState.error：树还没到时的读取失败原因（视图显示"加载失败 + Retry"）；读成功/写回灌即清 */
  error: string | null;
}

export const useLibraryFolderStore = create<LibraryFolderState>(() => ({ tree: null, loaded: false, error: null }));

/** 写路由响应即新树：回灌 + 就绪 + 清错（四条写路径同一入口） */
function applyFolderTree(tree: LibraryTreeView): void {
  useLibraryFolderStore.setState({ tree, loaded: true, error: null });
}

/** 拉取库树（Folder 子 tab 打开时调用）。失败：有树 ⇒ 保持上一份；树还没到 ⇒ 记 error。 */
export async function refreshLibraryFolder(): Promise<void> {
  try {
    applyFolderTree(await api.libraryFolderTree());
  } catch (err) {
    if (useLibraryFolderStore.getState().tree === null) useLibraryFolderStore.setState({ error: errText(err) });
  }
}

export async function libraryFolderMkdir(path: string): Promise<void> {
  applyFolderTree(await api.libraryFolderMkdir(path));
}

export async function libraryFolderRename(from: string, to: string): Promise<void> {
  applyFolderTree(await api.libraryFolderRename(from, to));
}

export async function libraryFolderDelete(path: string): Promise<void> {
  applyFolderTree(await api.libraryFolderDelete(path));
}

export async function libraryFolderUpload(
  dir: string,
  name: string,
  data: Blob | ArrayBuffer | Uint8Array,
  mime: string,
  onProgress?: (frac: number, loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  applyFolderTree(await api.libraryFolderUpload(dir, name, data, mime, onProgress, signal));
}

// ─── 2026-09-17 · 共享域（Shared Domains；Library → Shared 子 tab 的数据源；Ethan 拍板直改）─────
// 域列表随 auth.ok / `domains` 帧**全量**下发（实例级，服务端按读者可见性装配：admin 组见全部，
// 其他人只见「≥1 成员项目对他可见」的域）。每个域一棵文件树按需拉取（只在 Shared 子 tab 选中某域时），
// 写路由响应即新树，直接回灌 —— 与 T166 知识库树同一纪律。域的管理（建 / 改 / 退役）两端都有、只给 owner，直接走 api 的 /api/domains 路由。
export const useDomainsStore = create<{ domains: DomainInfo[] }>(() => ({ domains: [] }));

interface DomainFolderState {
  /** 域 id → 树；没拉过的域没有键。selector 只取 `s.trees[id]`（稳定引用或 undefined），派生在组件里算（zustand 红线）。 */
  trees: Record<string, LibraryTreeView>;
  loaded: Record<string, boolean>;
  /** 同 LibraryFolderState.error：树还没到时的读取失败原因；读成功 / 写回灌即清。 */
  errors: Record<string, string | null>;
}

export const useDomainFolderStore = create<DomainFolderState>(() => ({ trees: {}, loaded: {}, errors: {} }));

/**
 * domains 落库。同时把**不再可见**的域（退役 / 被移出我的可见集）从树缓存与文件页签里请出去 ——
 * 退役后服务端目录已改名，留着的树与页签只会 404；而且那是上一份可见性下的租户数据。
 * 没有被移除的域时不碰 folder / viewer store（保持引用稳定，不惊动订阅者）。
 */
/** 建 / 改 / 退役之后的兜底刷新（web 与 iOS 的编辑面共用）：REST 清单 → applyDomains（与 `domains` 帧同一入口，幂等）。
 *  过了租户边界才回来的清单属于上一个 Space ⇒ 丢掉。 */
export async function reloadDomains(): Promise<void> {
  const epoch = libraryEpoch;
  const out = await api.listDomains();
  if (epoch === libraryEpoch) applyDomains(out.domains);
}

export function applyDomains(list: DomainInfo[]): void {
  useDomainsStore.setState({ domains: list });
  const alive = new Set(list.map((d) => d.id));
  const folder = useDomainFolderStore.getState();
  const known = new Set([...Object.keys(folder.trees), ...Object.keys(folder.loaded), ...Object.keys(folder.errors)]);
  const stale = [...known].filter((id) => !alive.has(id));
  if (stale.length > 0) {
    const omit = <T>(rec: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(rec).filter(([id]) => alive.has(id)));
    useDomainFolderStore.setState({ trees: omit(folder.trees), loaded: omit(folder.loaded), errors: omit(folder.errors) });
  }
  useFileViewerStore.setState((s) => {
    const files = s.files.filter((f) => !f.domainId || alive.has(f.domainId));
    if (files.length === s.files.length) return s;
    const active = s.active !== null && !files.some((f) => f.path === s.active) ? (files[files.length - 1]?.path ?? null) : s.active;
    return { files, active };
  });
}

/** 写路由响应即新树：回灌 + 就绪 + 清错（域内四条写路径同一入口）。 */
function applyDomainTree(id: string, tree: LibraryTreeView): void {
  useDomainFolderStore.setState((s) => ({
    trees: { ...s.trees, [id]: tree },
    loaded: { ...s.loaded, [id]: true },
    errors: { ...s.errors, [id]: null },
  }));
}

/** 拉取某个域的树（Shared 子 tab 选中该域时调用）。失败：有树 ⇒ 保持上一份；树还没到 ⇒ 记 error。 */
export async function refreshDomainFolder(id: string): Promise<void> {
  try {
    applyDomainTree(id, await api.domainFolderTree(id));
  } catch (err) {
    if (!useDomainFolderStore.getState().trees[id]) useDomainFolderStore.setState((s) => ({ errors: { ...s.errors, [id]: errText(err) } }));
  }
}

export async function domainFolderMkdir(id: string, path: string): Promise<void> {
  applyDomainTree(id, await api.domainFolderMkdir(id, path));
}

export async function domainFolderRename(id: string, from: string, to: string): Promise<void> {
  applyDomainTree(id, await api.domainFolderRename(id, from, to));
}

export async function domainFolderDelete(id: string, path: string): Promise<void> {
  applyDomainTree(id, await api.domainFolderDelete(id, path));
}

export async function domainFolderUpload(
  id: string,
  dir: string,
  name: string,
  data: UploadBody,
  mime: string,
  onProgress?: UploadProgress,
  signal?: AbortSignal,
): Promise<void> {
  applyDomainTree(id, await api.domainFolderUpload(id, dir, name, data, mime, onProgress, signal));
}

/** 当前激活的是不是 staff 房间；是则返回 staffId。 */
export function activeStaffId(): string | null {
  const id = useProjectsStore.getState().activeId;
  return id ? parseStaffRoom(id) : null;
}

// ─── 未读项目标记（T6 起；表现形式见下，客户端 per-device）──────────────────
// unread = 项目 lastChatReplyAt（服务端记的最近 chat 回复时刻，不含 Auto-Run）晚于本地
// per-project last-seen；打开/切到该项目即清除（seen 记时刻）。per-user 全走本地 localStorage，
// 零 per-user 服务端状态（换设备/清缓存重置属可接受边界）。baseline = 本设备首次初始化时刻：
// 首次登录的设备不把历史回复全标未读，只认此后的新回复（friendly fresh start）。
interface ProjectSeenState {
  baseline: number;
  seen: Record<string, number>;
}
export const useProjectSeenStore = create<ProjectSeenState>(() => ({ baseline: 0, seen: {} }));

// 按稳定 user.id 分键持久化（`genkiai.projectSeen:<userId>`）—— 各账号在同一设备完全独立，
// 切来切去互不覆盖、token 轮换也不重置（review#2 major @ 32a9b3c；review#1 的单槽 token
// blob 仍会被账号切换覆盖）。store 只反映当前账号那一份供 UI 响应式渲染。
let projectSeenUserId: string | null = null; // 最近「已落定」的账号（store 当前反映谁）
let projectSeenReqId: string | null = null; // 最近「请求」的账号（去重 + 竞态裁决）
let projectSeenReq = 0; // 请求序号：async 读期间被更晚请求超车的旧请求放弃落定
const projectSeenKey = (userId: string): string => `${KEYS.projectSeen}:${userId}`;

function persistProjectSeen(): void {
  if (!projectSeenUserId || !storage) return;
  void storage.set(projectSeenKey(projectSeenUserId), JSON.stringify(useProjectSeenStore.getState()));
}

/** 载入某账号的 seen（initStudio 开机缓存用户 / completeLogin 新登录 / auth.ok 权威用户
 *  都调；按 user.id 去重，重连不重载）。该账号首次（无存储）落 baseline=now，只认此后新回复
 *  （历史回复不标未读），并落其专属 key。只读自己 user 的 key，绝不触碰其他账号的 key。
 *  竞态防护（review#3 major @ 37e0f1a）：**先读、读完再原子切换身份+落定 store**——绝不留
 *  「projectSeenUserId=新用户但 store 仍旧用户」窗口（否则 await 期间的 persist 会把旧账号
 *  seen 写进新账号 key）；请求序号裁决 A→B→A 快切，只有最新请求能落定。 */
async function hydrateProjectSeenForUser(userId: string): Promise<void> {
  if (!userId || userId === projectSeenReqId) return; // 已请求/已是该用户 → 去重
  projectSeenReqId = userId;
  const myReq = ++projectSeenReq;
  const raw = (await storage?.get(projectSeenKey(userId))) ?? null;
  if (myReq !== projectSeenReq) return; // 期间有更晚 hydrate 请求 → 放弃本次（防旧请求覆盖）
  let state: ProjectSeenState = { baseline: Date.now(), seen: {} };
  let hadStored = false;
  if (raw) {
    try {
      const c = JSON.parse(raw) as Partial<ProjectSeenState>;
      if (typeof c.baseline === "number" && c.seen && typeof c.seen === "object") {
        state = { baseline: c.baseline, seen: c.seen as Record<string, number> };
        hadStored = true;
      }
    } catch {
      /* 损坏 → 按全新处理 */
    }
  }
  // 身份切换 + store 落定紧挨着、其间无 await（单线程原子）：persist 永远看到一致的 (id, store)
  projectSeenUserId = userId;
  useProjectSeenStore.setState(state);
  if (!hadStored) persistProjectSeen(); // 首次落 baseline=now
}

/** 标记项目已读到此刻（打开/切到该项目、离开正在看的项目时调用）。 */
export function markProjectSeen(projectId: string): void {
  if (!projectId) return;
  useProjectSeenStore.setState((s) => ({ seen: { ...s.seen, [projectId]: Date.now() } }));
  persistProjectSeen();
}

/** 项目是否未读（供 rail/sidebar 的未读标记判定）：有 chat 回复且晚于 seen（无 seen 记录按 baseline），
 *  且不是当前打开的项目（正在看的永不标未读）。传入 reactive 的 seen state + activeId。 */
export function projectIsUnread(p: ProjectInfo, seenState: ProjectSeenState, activeId: string | null): boolean {
  if (p.lastChatReplyAt == null) return false;
  if (p.id === activeId) return false;
  // 八调二批（用户指令）：项目**又跑起来**时未读对勾熄灭——「完成待看」被「正在跑」覆盖，
  // 这轮跑完的完成回复会再次点亮它。只挡在干活的状态；waiting_user（ask 卡等人）不算跑，
  // 那正是需要人来看的时刻。
  if (p.activity === "thinking" || p.activity === "responding" || p.activity === "tool" || p.activity === "interrupting") return false;
  if (p.runState === "running" || p.runState === "stopping") return false;
  const seenAt = seenState.seen[p.id] ?? seenState.baseline;
  return p.lastChatReplyAt > seenAt;
}

/** 2026-09-19 Ethan（直改）· Assistant 房是否未读 —— 与 `projectIsUnread` 逐条同口径，只是
 *  「房间键」从项目 id 换成 `staff:<id>`（seen 水位本来就按这个键记：openStaffRoom → setActiveProject
 *  → markProjectSeen 走的就是它），「在干活」从 activity/runState 换成席位自己的 `runtime.busy`。
 *  传入的 activeId 是**当前活跃房的键**（正在看的房永不标未读）。 */
export function staffIsUnread(s: StaffInfo, seenState: ProjectSeenState, activeId: string | null): boolean {
  const at = s.runtime?.lastChatReplyAt;
  if (at == null) return false;
  const key = staffRoomKey(s.id);
  if (key === activeId) return false;
  // 与项目行同款：席位**又跑起来**时对勾熄灭，这一轮跑完的回复会再次点亮它
  if (s.runtime?.busy === true) return false;
  const seenAt = seenState.seen[key] ?? seenState.baseline;
  return at > seenAt;
}

/** 稳定数据（项目名/团队）快照 → 本地缓存，下次开机先画再等 auth.ok 覆盖。
 *  绑定 token：换账号后旧缓存不会闪现。 */
function persistUiCache(): void {
  const token = useAuthStore.getState().token;
  if (!token || !storage) return;
  const snapshot = JSON.stringify({
    token,
    projects: useProjectsStore.getState().projects,
    teams: useTeamsStore.getState().teams,
  });
  void storage.set(KEYS.uiCache, snapshot);
}

function hydrateUiCache(raw: string | null, token: string): void {
  if (!raw) return;
  try {
    const c = JSON.parse(raw) as { token?: string; projects?: ProjectInfo[]; teams?: Team[] };
    if (c.token !== token) return;
    const projects = Array.isArray(c.projects) ? c.projects : [];
    if (projects.length > 0) useProjectsStore.setState({ projects });
    if (Array.isArray(c.teams) && c.teams.length > 0) applyTeams(c.teams);
  } catch {
    /* 缓存损坏直接忽略 */
  }
}

// ─── task 房已读水位（audit#1 cc37d2e5 [2]）─────────────────────────────────
// 快照落地会清空 unreadRooms（本地易失态），断线/未订阅期间的任务产出因此点不亮任务按钮。
// 这里持久化一份 per-project 的 task 已读时刻：快照按「最新 task 消息 > 水位」推导未读，
// 只有任务弹层真的可见（clearTaskUnread）才推进水位。绑定 token，换账号不串。
let taskSeen = new Map<string, number>();

function persistTaskSeen(): void {
  const token = useAuthStore.getState().token;
  if (!token || !storage) return;
  void storage.set(KEYS.taskSeen, JSON.stringify({ token, byProject: Object.fromEntries(taskSeen) }));
}

function hydrateTaskSeen(raw: string | null, token: string): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { token?: string; byProject?: Record<string, number> };
    if (parsed.token !== token || !parsed.byProject) return;
    taskSeen = new Map(Object.entries(parsed.byProject).filter((e): e is [string, number] => typeof e[1] === "number"));
  } catch {
    /* 缓存损坏直接忽略 */
  }
}

/** 快照落地时的 task 未读推导：快照尾里最新的 task 行晚于已读水位 ⇒ 任务按钮亮点。
 *  （比快照尾更老的任务产出探不到——尾窗之外的账以「弹层打开即补水+标已读」收口。） */
function snapshotTaskUnread(snap: ProjectSnapshot): Set<string> {
  // 2026-10-25 · 定时任务那一条同 id 原地更新（起跑 → 🍺 / 🛑），按正文最近更新时刻（taskLogTime）判未读，不只看首发 createdAt
  const latestAt = snap.messages.reduce((acc, m) => (m.room === TASK_ROOM ? Math.max(acc, taskLogTime(m)) : acc), 0);
  return latestAt > (taskSeen.get(snap.projectId) ?? 0) ? new Set([TASK_ROOM]) : new Set<string>();
}

// ─── Chat 时间线本地缓存 ────────────────────────────────────────────────────
// 冷启动/切项目时先画上次的消息尾部（loading 蒙层免掉），snapshot 到达后整体
// 无感覆盖（applySnapshot 按 id 复用行，内容相同不闪）。绑定 token：换账号不串。

/** 每项目缓存的消息尾部条数（snapshot 尾 120 的子集，够填一屏多） */
const CHAT_CACHE_TAIL = 50;
/** 最多缓存的项目数（Map 插入序当 LRU 用：重写即挪到队尾） */
const CHAT_CACHE_PROJECTS = 6;
let chatCache = new Map<string, ChatMessage[]>();
let chatCachePersistTimer: ReturnType<typeof setTimeout> | null = null;

function hydrateChatCache(raw: string | null, token: string): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { token?: string; byProject?: Record<string, ChatMessage[]> };
    if (parsed.token !== token || !parsed.byProject) return;
    for (const [pid, msgs] of Object.entries(parsed.byProject)) {
      if (Array.isArray(msgs) && msgs.length > 0) chatCache.set(pid, msgs);
    }
  } catch {
    /* 缓存损坏直接忽略 */
  }
}

/** 缓存里该项目的可见消息（过 New Chat 截点滤网——screenCuts 先于本缓存 hydrate）。 */
function cachedMessagesOf(projectId: string): ChatMessage[] {
  return (chatCache.get(projectId) ?? []).filter(visibleAfterScreenCut);
}

/** 单项目缓存包字节上限（极端长消息防撑爆 localStorage/AsyncStorage） */
const CHAT_CACHE_BYTES = 200_000;
/** 八调九批 · 切换项目时从缓存**回灌进 store 的尾部条数**（缓存照存 CHAT_CACHE_TAIL 条，
 *  这是读侧切片）——首屏一屏出头即可，整份灌入正是长对话切换卡顿的来源之一（用户定位）。 */
const CHAT_CACHE_PAINT = 24;

/** 把当前活跃项目的消息尾部收进缓存并防抖落盘（msg 帧逐条到达，不能每条写盘）。
 *  loading 中不收：屏上画的就是缓存本身，没有新事实；乐观未回声的本地条也不收。 */
function persistChatCache(): void {
  const { projectId, messages, loading } = useActiveProjectStore.getState();
  const token = useAuthStore.getState().token;
  if (!projectId || !token || !storage || loading) return;
  let tail = messages.filter((m) => m.meta?.local !== true).slice(-CHAT_CACHE_TAIL);
  // 超预算从最旧端减半裁——保尾部真实，snapshot 覆盖仍无感（尾部对齐）；
  // 削到单条仍超限（一条巨型消息）就整个放弃，绝不绕过上限入库
  while (tail.length > 0 && JSON.stringify(tail).length > CHAT_CACHE_BYTES) {
    if (tail.length === 1) {
      tail = [];
      break;
    }
    tail = tail.slice(Math.ceil(tail.length / 2));
  }
  chatCache.delete(projectId);
  if (tail.length > 0) chatCache.set(projectId, tail);
  while (chatCache.size > CHAT_CACHE_PROJECTS) {
    const oldest = chatCache.keys().next().value;
    if (oldest == null) break;
    chatCache.delete(oldest);
  }
  scheduleChatCacheFlush();
}

/** 防抖落盘（内存 Map → storage）。配额满/私隐模式 setItem 会抛：吞掉，下次变更重试。 */
function scheduleChatCacheFlush(): void {
  if (chatCachePersistTimer) clearTimeout(chatCachePersistTimer);
  chatCachePersistTimer = setTimeout(() => {
    chatCachePersistTimer = null;
    const liveToken = useAuthStore.getState().token;
    if (!liveToken || !storage) return;
    storage.set(KEYS.chatCache, JSON.stringify({ token: liveToken, byProject: Object.fromEntries(chatCache) })).catch(() => {
      /* 配额/私隐模式写失败：静默，缓存只是加速层 */
    });
  }, 800);
}

/** 项目从服务端列表消失（删除/被移出团队）→ 缓存条目一并清；team 视图过滤不算消失。 */
function pruneChatCache(projects: ProjectInfo[]): void {
  const ids = new Set(projects.map((p) => p.id));
  let dropped = false;
  for (const pid of [...chatCache.keys()]) {
    if (!ids.has(pid)) {
      chatCache.delete(pid);
      dropped = true;
    }
  }
  if (dropped) scheduleChatCacheFlush();
}

function screenCutKey(projectId: string): string {
  const token = useAuthStore.getState().token ?? "";
  return `${token}:${projectId}:chat`;
}

function visibleAfterScreenCut(message: ChatMessage): boolean {
  // 任务房不受截点约束（2026-10-25 Ethan）：Logs 是 72 小时的任务产出，New Chat 只清主对话 —— 与服务端快照 / 翻页同口径
  if ((message.room ?? DEFAULT_CHAT_ROOM) === TASK_ROOM) return true;
  // 服务端把 New Chat 标记精确写在 cut 上，并以 >= cut 作为历史边界；客户端必须
  // 同口径，否则跨设备收到 cut 后会把这条应保留的标记从快照/离线缓存中删掉。
  return message.createdAt >= (screenCuts[screenCutKey(message.projectId)] ?? 0);
}

/** 服务端下发的 New Chat 截点并进本地（只升不降），供缓存恢复时过滤跨设备截断。 */
function noteServerChatCut(projectId: string, cut: number | undefined): void {
  if (!cut) return;
  const key = screenCutKey(projectId);
  if ((screenCuts[key] ?? 0) >= cut) return;
  screenCuts[key] = cut;
  void storage?.set(KEYS.screenCuts, JSON.stringify(screenCuts));
}

function hydrateScreenCuts(raw: string | null): void {
  try {
    const parsed = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    screenCuts = Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])),
    );
  } catch {
    screenCuts = {};
  }
}

/** teams 落库 + 校验 activeTeamId；无效时回落 Admin 组（owner）或第一个组。 */
function applyTeams(teams: Team[]): string | null {
  const { activeTeamId } = useTeamsStore.getState();
  const validTeam = teams.some((t) => t.id === activeTeamId)
    ? activeTeamId
    : ((teams.find((t) => t.isAdmin) ?? teams[0])?.id ?? null);
  useTeamsStore.setState({ teams, activeTeamId: validTeam });
  // teams 刚解析 → 重试待处理通知导航（teams 帧晚于 projects 到达的路径，review#1 major @ c2cfcd5）。
  // pendingNav 为空时 no-op；hydrate/auth.ok 早于 deep-link 请求时也 no-op（那时 pendingNav 未设）。
  consumeNav();
  return validTeam;
}

export function setActiveTeam(teamId: string | null): void {
  const previousTeamId = useTeamsStore.getState().activeTeamId;
  if (previousTeamId === teamId) return;
  useTeamsStore.setState({ activeTeamId: teamId });
  void storage?.set(KEYS.activeTeam, teamId ?? "");
  clearActiveProject();
}

export function filterProjectsByTeam(projects: ProjectInfo[], teamId: string | null): ProjectInfo[] {
  if (!teamId) return projects;
  const team = useTeamsStore.getState().teams.find((t) => t.id === teamId);
  if (team?.isAdmin) return projects;
  return projects.filter((p) => p.teamIds.includes(teamId));
}

// ─── 活跃项目数据 ────────────────────────────────────────────────────────────

/** 一条消息属于哪个房间（缺省 = 主对话；两端 MessageList / 任务弹层的过滤谓词共用）。 */
export const roomOfMessage = (m: Pick<ChatMessage, "room">): string => m.room ?? DEFAULT_CHAT_ROOM;

/** 输入框草稿的存储键 —— 按 **项目 × Chat 标签页** 分桶（2026-09-01 Meng：同项目里切
 *  tab，各页的未发文字要各留各的，不许一份草稿跟着人跑遍所有页）。双端 Composer 与
 *  各自的草稿存储共用这一个口径 —— 各写一份拼接就是下一个"改一处漏两处"。
 *  默认页刻意用裸 projectId：与改动前的存量草稿键逐字相同，升级瞬间默认页的草稿不丢。
 *  分隔符 ` ` 不可能出现在 projectId / roomId（`tab-…`/`staff:…`）里，无碰撞面。 */
export function composerDraftKey(projectId: string | null, room: string): string | null {
  if (!projectId) return null;
  return room === DEFAULT_CHAT_ROOM ? projectId : `${projectId} ${room}`;
}
// `roomOfAsk` 已退役（2026-09-16）：卡的弹出位置不再看 room，两端改走 `ask-queue.ts` 的 `askQueueOf`。

const EMPTY_RUN: RunState = { state: "idle", totals: { done: 0, failed: 0, pending: 0 } };
const EMPTY_TURN: TurnState = { activity: "idle" };
/** fail-closed：seenTs 取 MAX —— 旧服务端（不发 chatPending）配新客户端时绝不能
 *  把全部历史点亮成 pending；真水位随 snapshot/帧到达后覆盖。 */
const EMPTY_CHAT_PENDING: ChatPendingInfo = { seenTs: Number.MAX_SAFE_INTEGER, queued: false, held: [] };
const EMPTY_SESSION: SessionInfo = { hasSession: false };
const EMPTY_CTX: ContextInfo = { usedTokens: null, windowTokens: null, percent: null, compacting: false, updatedAt: null, lastCompact: null };
const EMPTY_PHASE: PhaseState = { phase: "design", gates: {}, updatedAt: 0 };
const EMPTY_SERVICE_RESTART: MainServiceRestartInfo = { state: "idle", stage: "idle" };

interface ActiveProjectState {
  projectId: string | null;
  loading: boolean;
  /** 八调八批（用户指令）· Status 面板字段此刻属于哪个**项目**：席位房间的快照是稳定
   *  空桩，进出席位房间时 run/ctx/session 等整组保留上一个项目的值（`preservedStatusSlice`），
   *  本字段随之保留——Status 只随项目切换而变，切换人物不再被清空。项目房间恒等于
   *  projectId；从未进过项目时 null。 */
  statusProjectId: string | null;
  /** T245 · 本端点下 Run 的时刻（`startRun` 发出成功即记）；服务端 `run{running|stopping}` 到达 / 超时 / 换房即清。
   *  只驱动按钮组的「starting」转圈（`runLiveState`），不参与 `runControls` 判定。 */
  runStartRequestedAt: number | null;
  /** 项目 Chat 全量时间线（团队讨论 + GenkiAI + 引擎执行流；多标签页共享一条，
   *  按 `message.room` 分页渲染——`roomOfMessage(m) === activeChatRoom` 的才上屏） */
  messages: ChatMessage[];
  /** 双房定型（2026-09-01）：正看着的房间恒为主对话 "chat"；task 房在任务弹层里渲染，
   *  不参与这里的切换（保留字段以稳住 MessageList / 分页游标等既有判据面）。 */
  activeChatRoom: string;
  /** 有新消息、且不在当前视野的房间（现只剩 "task" 一个可能值——任务按钮的未读微光；
   *  打开任务弹层即清）。 */
  unreadRooms: ReadonlySet<string>;
  /** 此刻在独立 cron 席位上跑着的 job id（cron 帧/快照携带）——任务按钮闪烁位。 */
  cronRunning: string[];
  /** 流式中的 assistant 草稿（delta 累积；终稿 msg 到达后清除）。`room` = 该轮输出页
   *  （delta 帧携带；缺省 = 默认页），非活跃页的草稿不渲染。 */
  draft: { turnId: string; text: string; room?: string } | null;
  queue: QueueItem[];
  /** 各类型已归档的条数（服务端的瘦形状才带）。`null` = 旧服务端：已归档的条目就在 `queue` 里。 */
  queueArchived: QueueArchivedCounts | null;
  /** T258 · Notepad 便签（项目内全员共享一份，Issue 第一个子 tab）。权威面来自服务端 `notes` 帧/快照。 */
  notes: ProjectNote[];
  /** 本端**正在编辑**的便签草稿（noteId → 文本，**写进来时就已归一化**，与发出去的载荷同一份）。
   *  远端广播到达时这几条按草稿留住 ——「最后保存者胜，但正在打字的一端不被覆盖」
   *  （Ethan 2026-09-20 Q3-A）就落在这里。退场判据**只有一条**：服务端回声与它一字不差
   *  （`settledDrafts`）；没有任何入口可以把一条**还没落盘**的草稿丢掉（review#1 major①）。 */
  noteDrafts: ReadonlyMap<string, string>;
  run: RunState;
  steps: StepsDoc | null;
  turn: TurnState;
  bgTasks: BgTask[];
  asks: AskRequest[];

  /** iOS 模拟器预览会话（null = 未启动） */
  deviceSession: DeviceSessionInfo | null;
  /** 托管 web dev server 会话（null = 未启动） */
  webSession: WebSessionInfo | null;
  /** 2026-10-12 · 远程协助主机表（`remoteAssist` 帧 / 快照整份覆盖） */
  remoteHosts: RemoteHostInfo[];
  presence: PresenceUser[];
  session: SessionInfo;
  /** 会话上下文占用（CLI 真实数字） */
  ctx: ContextInfo;
  /** 项目阶段状态（服务端硬门禁的镜像） */
  phaseState: PhaseState;
  /** GenkiAI（对话助手）正在工作（typing / 加载动画） */
  aiTyping: boolean;
  /** typing 归属的标签页（aiTyping 为真时有值，缺省 = 默认页）——三点/typing 条只在
   *  这一页渲染，新建的空白页不再跟着转（二调）。 */
  aiTypingRoom: string | null;
  /**
   * **已经收尾的轮**（B19）。轮结束时把它的 `turnId` 记进来，此后该轮的 delta 一律不许再开草稿。
   *
   * 判据必须是**轮级**的：`aiTyping` 是**项目级**的布尔，只要项目里还有任何 AI 活动它就是真，
   * 于是「第一轮已经收尾、第二轮正在跑」的时候，第一轮的迟到 delta 照样能开出一条草稿 ——
   * 而那条草稿永远等不到第二个终稿来清（`updateMessages` 只清同 turnId 的既有草稿），
   * 于是幽灵一直挂在屏幕上。这就是 B19。
   *
   * **只记「明确收尾了的」，不记「没证据说还活着的」**：重连后这个集合是空的 ⇒ 一律放行，
   * 宁可漏挡一次也不误杀正在流式的正文（后者会让用户眼睁睁看着字消失）。
   */
  endedTurns: ReadonlySet<string>;
  /** Chat 待处理水位（seenTs 之后的人类消息 = GenkiAI 还没读到） */
  chatPending: ChatPendingInfo;
  /** 会议录音流水线状态（输入框那颗开会 icon 的忙态来源） */
  meeting: MeetingState;
  /** T351 · 这一间项目房的 Teams 参会状态（null = 没有）。快照给初值，之后走 `meetbot` 帧；席位房恒 null。 */
  meetbot: MeetBotInfo | null;
  /** 正在跑的工具调用（时间线底部单行滚动位）。`at` = 本端推算的起始时刻（epoch ms）——
   *  秒表显示 `floor((now-at)/1000)s`；快照带 elapsedMs 回填，切 tab 不清零。 */
  liveTool: (LiveToolInfo & { at: number }) | null;
  /** 该项目的定时任务（Review 段） */
  cronJobs: CronJob[];
  /** 主项目服务重启状态；普通项目恒为 idle 且 UI 不渲染控制。 */
  serviceRestart: MainServiceRestartInfo;
  /** 拉更早历史的**按页**游标状态：已翻到底的标签页集合（audit#1 major：从前是全局一位，
   *  别的页翻到底会把稀疏页误锁成"没有更早了"）。快照重建时清空重来。 */
  historyExhaustedRooms: Set<string>;
  /** 快照落地次数（applySnapshot 每次 +1）：同项目重连 / 存档房迟到的快照会整批换掉时间线而 loading 不翻，
   *  列表靠它认出「这一批是快照换上来的」（web 的入场动画只给稳定后新到的行）。 */
  snapshotSeq: number;
}

const emptyProjectState = (): Omit<ActiveProjectState, "projectId" | "loading"> => ({
  statusProjectId: null,
  runStartRequestedAt: null,
  messages: [],
  activeChatRoom: DEFAULT_CHAT_ROOM,
  unreadRooms: new Set<string>(),
  cronRunning: [],
  draft: null,
  queue: [],
  queueArchived: null,
  notes: [],
  noteDrafts: new Map<string, string>(),
  run: EMPTY_RUN,
  steps: null,
  turn: EMPTY_TURN,
  bgTasks: [],
  asks: [],

  deviceSession: null,
  webSession: null,
  remoteHosts: [],
  presence: [],
  session: EMPTY_SESSION,
  ctx: EMPTY_CTX,
  phaseState: EMPTY_PHASE,
  aiTyping: false,
  aiTypingRoom: null,
  endedTurns: new Set<string>(),
  chatPending: EMPTY_CHAT_PENDING,
  meeting: EMPTY_MEETING_STATE,
  meetbot: null,
  liveTool: null,
  cronJobs: [],
  serviceRestart: EMPTY_SERVICE_RESTART,
  historyExhaustedRooms: new Set<string>(),
  snapshotSeq: 0,
});

export const useActiveProjectStore = create<ActiveProjectState>(() => ({
  projectId: null,
  loading: false,
  ...emptyProjectState(),
}));

/** 换房不再清屏（2026-08-31 Meng：iOS 点一次 Staff 后，Work 发送键、Status/Issue 面板
 *  全转菊花——Easy 双席互换 = 席位房↔项目房真换房，旧逻辑每次都 `emptyProjectState()`
 *  清屏等快照）。离开房间时把整组房间态存档，回到本会话来过的房间时原样恢复、不清屏：
 *  屏上立即是上次离开时的画面，快照到达后照旧整组无感覆盖——与「热重连不清屏」同一设计。
 *  权威面零改动：unsub/sub 照发、applySnapshot 照旧是唯一权威；stash 只决定等待窗口里
 *  首帧画什么。LRU 封顶防长会话吃内存；租户边界与 chatCache 同点清（completeLogin /
 *  clearLocalIdentity）；权威项目列表到达时剪掉已删项目的存档（installProjectList）。 */
type RoomStash = ReturnType<typeof emptyProjectState> & { loading: boolean };
const ROOM_STATE_KEYS = Object.keys(emptyProjectState()) as Array<keyof ReturnType<typeof emptyProjectState>>;
const ROOM_STASH_CAP = 6;
let roomStash = new Map<string, RoomStash>();

/** 2026-10-22 · 某房（项目房 / 席位房）**本机已知**的最后一条 chat 文本消息：活跃房看 store、刚离开的房看 roomStash、再看落盘的 chatCache
 *  （席位房的 chatCache 条目随项目列表对账被清，所以席位房实际只覆盖本次运行里打开过的房）。
 *  iOS Asst 列表在服务端还没下发 `runtime.lastMessage`（老服务端 / 改完还没重启）时用它兜底；跳过 tool / system 行与未回声的本地条。 */
export function localLastMessage(roomId: string): ChatMessage | undefined {
  const s = useActiveProjectStore.getState();
  const pool = s.projectId === roomId ? s.messages : (roomStash.get(roomId)?.messages ?? cachedMessagesOf(roomId));
  for (let i = pool.length - 1; i >= 0; i--) {
    const m = pool[i];
    if (m && m.kind === "text" && (m.room ?? DEFAULT_CHAT_ROOM) === DEFAULT_CHAT_ROOM && m.meta?.local !== true) return m;
  }
  return undefined;
}

function stashRoomState(s: ActiveProjectState): void {
  if (!s.projectId) return;
  const out = { loading: s.loading } as Record<string, unknown>;
  for (const k of ROOM_STATE_KEYS) out[k] = s[k];
  roomStash.delete(s.projectId); // 重插保 LRU 序
  roomStash.set(s.projectId, out as RoomStash);
  while (roomStash.size > ROOM_STASH_CAP) {
    const oldest = roomStash.keys().next().value;
    if (oldest === undefined) break;
    roomStash.delete(oldest);
  }
}

/** 八调八批 · Status 保留集：进出**席位房间**时整组保留（席位快照对这些字段只有稳定
 *  空桩，逐字段覆盖等于把上一个项目的 Status/Steps/Task 面板清成白板——用户报的正是
 *  「切换人物再点 Status 就看不到内容」）。turn/aiTyping/asks 不在此集：那是房间实时态。
 *  八调九批（用户指令）：**queue 也入集**——Issue 与 Status 一样跟着项目走，切换人物不
 *  重置（席位房间的 Issue 从"经手追踪"改为项目队列的只读视图；席位快照的 filed 列表
 *  不再被客户端消费）。 */
function preservedStatusSlice(s: ActiveProjectState) {
  return {
    statusProjectId: s.statusProjectId,
    run: s.run,
    steps: s.steps,
    ctx: s.ctx,
    session: s.session,
    phaseState: s.phaseState,
    bgTasks: s.bgTasks,

    deviceSession: s.deviceSession,
    webSession: s.webSession,
    remoteHosts: s.remoteHosts,
    serviceRestart: s.serviceRestart,
    cronJobs: s.cronJobs,
    cronRunning: s.cronRunning,
    queue: s.queue,
    queueArchived: s.queueArchived,
    notes: s.notes,
    // 草稿与 notes 同进同出：只留 notes 不留草稿的话，从席位房回来的那一帧会把没落盘的字冲掉
    noteDrafts: s.noteDrafts,
  };
}

/** B25 · 项目数据就绪判据——**唯一来源**，web/iOS 的 Status/Issue 四个面板都从这里取。
 *  「未就绪」= 本次订阅的 snapshot 尚未落地，两个半边缺一不可：
 *  - `projectId === null`：冷启动 auth 前的窗口。此时 `loading` 初值是 **false**（见上），
 *    只看 loading 的实现恰好在弱网最长的那段窗口里裸空态——这半边就是 bug 本体的一半。
 *  - `loading === true`：已选项目、`sub` 已发、等 snapshot（setActiveProject 置位，
 *    applySnapshot 收口）。
 *  热重连不清屏（setActiveProject 的同 id 守卫），所以已就绪的画面在重连期间**不会**翻回
 *  未就绪——这是 2026-07 防闪屏的既有设计，本判据刻意继承它。
 *  面板用法：`useActiveProjectStore(projectDataPending)` 为 true 时渲染加载指示；
 *  **禁止**拿 `queue.length === 0` / `meta == null` 等数据形状当未就绪的代理——
 *  快照落地后空数组就是真实空态，必须渲染空态文案而不是菊花。 */
export function projectDataPending(s: Pick<ActiveProjectState, "projectId" | "loading">): boolean {
  return s.projectId === null || s.loading;
}

/** Status 保留集视图（Status/Issue 面板）的就绪判据（2026-08-31）：席位房间里这些面板
 *  显示的是**上一个项目的保留切片**（八调八批），它的就绪性不随席位房自己的快照走——
 *  有保留内容（statusProjectId 非空）就直接渲染，别在席位快照的等待窗口里把现成内容
 *  盖成菊花。其余场景与 `projectDataPending` 逐字一致。Composer/发送键**不要**用这个：
 *  发送打的是活跃房间本体，席位房没就绪就该等。 */
export function statusDataPending(s: Pick<ActiveProjectState, "projectId" | "loading" | "statusProjectId">): boolean {
  if (s.projectId && parseStaffRoom(s.projectId) && s.statusProjectId) return false;
  return projectDataPending(s);
}

/** 席位房里 Status / Issue 面板**正在跟随**的项目（2026-09-12 Ethan：「就算在 assistant，bug/feature 也要沿用之前选择的
 *  project、我也是可以点击操作的」）= `statusProjectId`；项目房 / 从未进过项目 ⇒ null。跟随 = 端上对它保持一份
 *  `sub follow:true` 订阅（见 `followProject`），它的 Status 保留集帧（queue / run / steps / ctx …）照常归约进活跃 store，
 *  聊天面帧（msg / delta / turn / presence …）一律丢——那是席位房自己的。 */
export function followedProjectId(s: Pick<ActiveProjectState, "projectId" | "statusProjectId">): string | null {
  return s.projectId && parseStaffRoom(s.projectId) && s.statusProjectId ? s.statusProjectId : null;
}

/** Issue 面板动作（`queue.*` / `run.*`）的目标项目：项目房 = 本房；席位房 = 跟随的项目（没有既往项目 ⇒ null，动作空转）。
 *  两端 Issue 面板的按钮组显不显示按这个非空判，不再按「是不是席位房」判。 */
export function issueTargetProjectId(s: Pick<ActiveProjectState, "projectId" | "statusProjectId">): string | null {
  return s.projectId && parseStaffRoom(s.projectId) ? s.statusProjectId : s.projectId;
}

/**
 * **房间簿记帧（`sub` / `unsub`）与它们招来的那条 err** —— 2026-09-09（Ethan：「切换 space 之后
 * 总能看到 This project is not visible to your team，不需要显示」）。
 *
 * 服务端对**一切带 projectId 的帧**做可见性闸，`sub` / `unsub` 也在内。而这两帧不是用户干的事，
 * 是端上自己的簿记：换 Space 之后手里必然还攥着上一台的房间 id（活跃房恢复、席位房记忆、
 * `clearActiveProjectState` 的退订），送到新主机上必被判"看不见" —— 于是每切一次 Space 就弹一条
 * 「This project is not visible to your team」，而这条话对用户零信息量：那不是"你没权限"，
 * 是"这个 id 属于上一台机器"。
 *
 * 处置：只对**我们自己刚发出的房间簿记帧**吞掉紧随其后的 forbidden / no_project。用户动作
 * （chat.send / run.* / queue.* 等）招来的 forbidden 仍照常弹 —— 那时没有未消费的簿记帧在窗口里。
 * 这里**只管吐司**：房间本身该不该留下由现成的三条对账路决定（auth.ok 的活跃房对账 / proj 的
 * team 过滤 / staff 的死席位清除），不在这条噪声治理里顺手清房——那会在"上一间的 unsub 报错、
 * 新一间其实好好的"这一格误伤活房。
 *
 * 窗口 10 s（簿记帧的 err 只隔一个 RTT）+ 逐条消费 + 快照到达即作废（sub 被接受了就不可能再有它的
 * err），三条一起把"误吞别人的 forbidden"压到边缘。
 */
const ROOM_FRAME_ERR_WINDOW_MS = 10_000;
const ROOM_FRAME_WAITERS_MAX = 8;
let roomFrameWaiters: Array<{ room: string; at: number }> = [];

/** 发一帧房间簿记（`sub` / `unsub`）并记下"这一帧可能招来一条 err"。 */
function sendRoomFrame(frame: { t: "sub"; projectId: string; follow?: boolean } | { t: "unsub"; projectId: string }): void {
  if (!socket) return;
  roomFrameWaiters = [...roomFrameWaiters, { room: frame.projectId, at: Date.now() }].slice(-ROOM_FRAME_WAITERS_MAX);
  socket.send(frame);
}

/** 跟随订阅（见 `followedProjectId`）：席位房对上一个项目发 `sub follow:true` —— 服务端照常下发它的房间帧、不计 presence。
 *  同一间房重复 follow 是幂等的（服务端订阅集是 Set；多回一份快照，端上只归约 Status 保留集）。 */
function followProject(projectId: string): void {
  sendRoomFrame({ t: "sub", projectId, follow: true });
}
/** 退出跟随：与普通退订是同一帧（服务端 leaveRoom 同时清订阅位与跟随位）。 */
function unfollowProject(projectId: string): void {
  sendRoomFrame({ t: "unsub", projectId });
}

/** 这条 err 是不是在回我们自己的房间簿记帧；是则消费掉那一笔并给出房间 id。 */
function takeRoomFrameWaiter(): string | null {
  const now = Date.now();
  roomFrameWaiters = roomFrameWaiters.filter((w) => now - w.at <= ROOM_FRAME_ERR_WINDOW_MS);
  const first = roomFrameWaiters[0];
  if (!first) return null;
  roomFrameWaiters = roomFrameWaiters.slice(1);
  return first.room;
}

/** 快照到达 = 这间房的 sub 被接受了，它的簿记不可能再招来 err。 */
function dropRoomFrameWaiters(room: string): void {
  roomFrameWaiters = roomFrameWaiters.filter((w) => w.room !== room);
}

function clearActiveProjectState(previousId: string | null): void {
  // 席位房正跟随着的项目一并退订（活跃态整组清空，跟随随之结束）
  const followed = followedProjectId(useActiveProjectStore.getState());
  if (followed && followed !== previousId) unfollowProject(followed);
  if (previousId) {
    sendRoomFrame({ t: "unsub", projectId: previousId });
    roomStash.delete(previousId); // 走到这里 = 该房已不可见（删/失权/换 team 滤掉），存档一并作废
  }
  useProjectsStore.setState({ activeId: null });
  useActiveProjectStore.setState({ projectId: null, loading: false, ...emptyProjectState() });
  void storage?.del(KEYS.activeProject);
}

/** 项目列表落库的公共前置——**权威**列表的两个入口共用：`auth.ok`（冷启动首份）
 *  与 `proj`（后续广播）。列表级副作用一律加在这里，别再往两个分支各写一遍：
 *  T9 的 legacy 迁移当初只写了 `proj` 分支，冷启动那条最常走的路径直接漏掉
 *  （review #1 major）。UI 缓存恢复那条（persistUiCache 的读侧）不走这里——
 *  那是本地缓存不是权威列表，迁移只认服务端下发的那份。 */
/** Status 保留集的空桩（`preservedStatusSlice` 那几组字段全空、`statusProjectId: null`）——席位房跟随的项目失权 / 被删时把面板清回
 *  「Open a project once」空态用；与 `emptyProjectState()` 同一份初值，不另写一遍。 */
function emptyStatusSlice() {
  // 两处调用都是席位房（跟随的项目没了）：定时两格是本房自己的，不清（`withoutCron`）
  return { ...withoutCron(preservedStatusSlice({ projectId: null, loading: false, ...emptyProjectState() })), runStartRequestedAt: null };
}

function installProjectList(projects: ProjectInfo[]): void {
  useProjectsStore.setState({ projects, hydrated: true });
  pruneChatCache(projects);
  // 已删项目的房间存档随权威列表作废（席位房不在此列表里，由死席位守卫挡住重选、登出清）
  for (const id of [...roomStash.keys()]) {
    if (!parseStaffRoom(id) && !projects.some((p) => p.id === id)) roomStash.delete(id);
  }
  // AUDIT 184a50f6 · 席位房存档里的 Status 保留集若指向一个已不在权威列表里的项目（删了 / 失权），一并清回空桩——
  // 否则 `setActiveProject` 的 keepStatus 回落到存档那条路会把死项目的切片与跟随订阅带回来。
  for (const [id, stash] of roomStash) {
    if (parseStaffRoom(id) && stash.statusProjectId && !projects.some((p) => p.id === stash.statusProjectId)) roomStash.set(id, { ...stash, ...emptyStatusSlice() });
  }
}

function applyProjectList(projects: ProjectInfo[]): void {
  installProjectList(projects);
  // 待处理通知导航优先兑现（切 team + 选中目标）——必须在下面的 team 过滤清除之前，
  // 否则通知目标会被当前 team 过滤当成"不可见"清掉（bugfind @ ca2a8e8 确定性清除路径）。
  consumeNav();
  const { activeId } = useProjectsStore.getState();
  if (!activeId) {
    persistUiCache();
    return;
  }
  // T109 面A：staff 房间不在 project 列表里，天然不受 team 过滤 —— 别把正打开的
  // staff 聊天流当"不可见项目"清掉。
  if (parseStaffRoom(activeId)) {
    // AUDIT 184a50f6 · 但席位房**跟随着的项目**要对账：它不在权威列表里了（被移出 team / 项目换组 / 删项目）⇒ 退跟随 +
    // Status 保留集清回空桩（Issue 面板回到「Open a project once」空态、按钮组不画、动作目标为 null）。服务端同时也修剪了订阅
    //（broadcastProjects），这里是端上那一半：不留一个已无权限却还能点的目标。
    const cur = useActiveProjectStore.getState();
    const followed = followedProjectId(cur);
    if (followed && !projects.some((p) => p.id === followed)) {
      unfollowProject(followed);
      useActiveProjectStore.setState(emptyStatusSlice());
    }
    persistUiCache();
    return;
  }
  const visible = filterProjectsByTeam(projects, useTeamsStore.getState().activeTeamId);
  if (visible.some((p) => p.id === activeId)) {
    persistUiCache();
    return;
  }
  clearActiveProjectState(activeId);
  persistUiCache();
}

// ─── 帧归约 ─────────────────────────────────────────────────────────────────

/** 定时任务两格（cronJobs / cronRunning）。项目房随 Status 保留集整组来；席位房是**本房自己的**（2026-10-11 Ethan：Assistant 的任务面
 *  画的是 `cron_jobs.project_id = staff:<id>` 那些行，不是跟随项目的）—— `applySnapshot` 席位分支单独从席位房快照取，
 *  `applyFollowedSnapshot` / 跟随项目的 `cron` 帧 / 换房沿用的保留集都不碰它（`withoutCron`）。 */
function cronSlice(snap: ProjectSnapshot) {
  return { cronJobs: snap.cronJobs ?? [], cronRunning: snap.cronRunning ?? [] };
}

/** Status 保留集去掉定时两格（席位房专用：那两格是本房自己的，见 `cronSlice`）。 */
function withoutCron<T extends { cronJobs: unknown; cronRunning: unknown }>(s: T): Omit<T, "cronJobs" | "cronRunning"> {
  const { cronJobs: _jobs, cronRunning: _running, ...rest } = s;
  return rest;
}

/** 项目快照里的 Status 保留集（`preservedStatusSlice` 的权威面）：`applySnapshot`（项目房）与 `applyFollowedSnapshot`（席位房跟随）
 *  同一份取法 —— 两处各写一份的话，run 的迟到快照判据（T245 grade#2）迟早只改一边。 */
function snapshotStatusSlice(snap: ProjectSnapshot) {
  const cur = useActiveProjectStore.getState();
  const curRun = useActiveProjectStore.getState().run;
  // review#1 major：两边都是服务端 Date.now()，同一毫秒里「先装快照、后开跑」完全可能 ⇒ 判旧用 `<=`；
  // 同毫秒但快照报的就是这一轮 run（startedAt 相同且非 idle）⇒ 它不比本端旧，照常采用。
  const sameRun = snap.run.state !== "idle" && typeof snap.run.startedAt === "number" && snap.run.startedAt === curRun.startedAt;
  const snapRun = typeof snap.at === "number" && curRun.state !== "idle" && typeof curRun.startedAt === "number" && snap.at <= curRun.startedAt && !sameRun ? curRun : snap.run;
  return {
    statusProjectId: snap.projectId,
    // 快照是权威面：本地乐观行（localSave）**不保留** —— 走到这里意味着重新订阅
    //（重连/切回本项目），那条帧的命运已不可知，快照里有就是真落库了、没有就是真丢了
    queue: snap.queue,
    queueArchived: snap.queueArchived ?? null,
    // 便签：快照同样是权威面，但**本端正在打的那几条按草稿留住**（mergeNotes）；
    // 老服务端不带 notes ⇒ 空列表（功能未上线时就是没有便签，不是"保留旧的"）
    notes: mergeNotes(snap.notes ?? [], cur.noteDrafts),
    noteDrafts: settledDrafts(snap.notes ?? [], cur.noteDrafts),
    // T245 grade#2 · **迟到的旧快照不许把 run 盖回去**：快照装配时刻（snap.at，服务端时钟）早于本端已知 run 的开跑时刻
    // （run.startedAt，同一时钟）⇒ 这份快照是 run 开跑之前装的（重连 / 重订阅在途），run 保留本端那份；其余字段照常覆盖。
    // 快照没带 at（老服务端）⇒ 按从前整份覆盖。
    run: snapRun,
    runStartRequestedAt: snapRun.state === "running" || snapRun.state === "stopping" ? null : cur.runStartRequestedAt,
    steps: snap.steps,
    ctx: snap.ctx ?? EMPTY_CTX,
    session: snap.session,
    phaseState: snap.phase ?? EMPTY_PHASE,
    bgTasks: snap.bgTasks,

    deviceSession: snap.deviceSession ?? null,
    webSession: snap.webSession ?? null,
    remoteHosts: snap.remoteHosts ?? [],
    serviceRestart: snap.serviceRestart ?? EMPTY_SERVICE_RESTART,
    ...cronSlice(snap),
  };
}

/** 席位房里**跟随的项目**（`followedProjectId`）的快照到达：只把 Status 保留集换成权威面，聊天面（messages / turn / asks /
 *  presence …）一概不碰 —— 那些是席位房自己的。不放同步闸（`releaseSyncGate`）：闸等的是活跃房自己的快照。 */
function applyFollowedSnapshot(snap: ProjectSnapshot): void {
  dropRoomFrameWaiters(snap.projectId);
  // 定时两格不跟随：席位房的任务面是本房自己的（`cronSlice`）
  useActiveProjectStore.setState(withoutCron(snapshotStatusSlice(snap)));
}

function applySnapshot(snap: ProjectSnapshot, liveChatTurn?: string): void {
  // 快照落地 = 屏上内容已是本次连接的真数据，同步态到此为止
  releaseSyncGate();
  // 这一间的 sub 被接受了 ⇒ 它的簿记帧不可能再招来 err，别让它留在窗口里吞掉别人的（见 sendRoomFrame）
  dropRoomFrameWaiters(snap.projectId);
  // 服务端 New Chat 截点落到本地（先写后滤）：跨设备截断从此对离线缓存也生效，
  // 下次冷启动 cachedMessagesOf 不再闪回别的设备清掉的旧对话
  noteServerChatCut(snap.projectId, snap.chatCut);
  // 快照是这一间 ask 的权威面：不在场的卡（断线期间被答掉的）它的草稿一起丢；别的项目的桶不动（直改㉘）
  pruneAskDrafts(snap.projectId, snap.asks.map((a) => a.id));
  // 八调八批：席位房间的快照对 Status 保留集只有稳定空桩 —— 保留上一个项目的那组值
  //（setActiveProject 的清屏一侧已同样保留；两侧缺一都会闪白）。项目快照照常整组覆盖。
  // 定时两格例外（2026-10-11 Ethan）：席位房的 cronJobs / cronRunning 以**本房快照**为准（`cronSlice`），不沿用上一个项目的。
  const statusPart = parseStaffRoom(snap.projectId)
    ? { ...preservedStatusSlice(useActiveProjectStore.getState()), ...cronSlice(snap) }
    : snapshotStatusSlice(snap);
  useActiveProjectStore.setState({
    projectId: snap.projectId,
    loading: false,
    messages: snap.messages.filter(visibleAfterScreenCut),
    // 双房定型：主视图恒钉主对话；task 房只在任务弹层渲染。
    // task 未读不清零——按持久水位推导（audit#1 [2]：断线期间的任务产出也要点亮按钮）
    activeChatRoom: DEFAULT_CHAT_ROOM,
    unreadRooms: snapshotTaskUnread(snap),
    // 已知限制：快照不带在途草稿（服务端不缓存 delta）。中途退订过这间房（iOS 在 Work 与 Asst 之间切，或从 Asst 席切到 Issue 再回来，都会换房退订）⇒
    // 回来后这一轮还没发布的草稿字看不到，只接着显示新到的 delta，直到本轮消息发布。
    draft: null,
    // queue 随 statusPart 走（八调九批：Issue 跟项目，席位房间保留上一个项目的队列）
    turn: snap.turn,
    asks: snap.asks,
    presence: snap.presence,
    aiTyping: snap.aiTyping,
    aiTypingRoom: snap.aiTyping ? (snap.aiTypingRoom ?? DEFAULT_CHAT_ROOM) : null,
    // 工具滚动位随快照重建：elapsedMs 回填起点 —— 切 tab/重连回来秒表接着走，不清零
    // room 一并补水（audit#1）：快照带着它，从前这里丢掉 ⇒ 重连后非默认页的秒表归错到默认页
    liveTool: snap.liveTool ? { turnId: snap.liveTool.turnId, name: snap.liveTool.name, summary: snap.liveTool.summary, seq: snap.liveTool.seq, at: Date.now() - snap.liveTool.elapsedMs, ...(snap.liveTool.room ? { room: snap.liveTool.room } : {}), ...(snap.liveTool.sub ? { sub: true } : {}), ...(snap.liveTool.msgId ? { msgId: snap.liveTool.msgId } : {}) } : null,
    ...statusPart,
    // **从 snapshot 重建「已收尾的轮」**（B19 / grade #1 的 R1）。
    //
    // 早先这里是 `new Set()`（清空重来）—— 那恰好在**本 bug 最核心的场景上失效**：
    // 回前台/重连时先应用 snapshot（收尾记忆被清空），随后在途的旧 delta 才被处理 ⇒
    // 守卫放行 ⇒ 幽灵草稿照样建出来。而「回前台后重复两份」正是用户报的那个现象。
    //
    // 重建的依据：snapshot 帧带着 `snap.turn`（引擎轮）与 **`liveChatTurn`**（对话助手轮，
    // grade #2 起由 `protocol.ts` 的 snapshot 帧直接给出）—— 它们**精确指出此刻在跑的是哪两条**。
    // 时间线上每一条 assistant 消息所属的轮，**除了这两条之外一律记为已收尾**；
    // 正在跑的那两条照常放行，所以不会误杀正在流式的正文。
    // （早先没有 `liveChatTurn`，只能靠 `aiTyping` 猜，一猜就得**整类 `chat-` 轮**保守放行 ——
    // 那放得太宽：「轮 1 已收尾、轮 2 正在打字」时轮 1 也跟着漏挡，正是 grade #2 的 R1 反例。）
    endedTurns: endedTurnsFromSnapshot(snap, liveChatTurn),
    chatPending: snap.chatPending ?? EMPTY_CHAT_PENDING,
    meeting: snap.meeting ?? EMPTY_MEETING_STATE,
    // T351 · 老服务端不带这一格 ⇒ 没有参会
    meetbot: snap.meetbot ?? null,
    // cronJobs / serviceRestart 在 statusPart 里（Status 保留集）——别在这儿再写一份
    historyExhaustedRooms: new Set<string>(),
    snapshotSeq: useActiveProjectStore.getState().snapshotSeq + 1,
  });
  persistChatCache();
}

function addMessage(message: ChatMessage): void {
  if (!visibleAfterScreenCut(message)) return;
  updateMessages(message);
  // 多标签页未读点：消息落在没看着的页 → 该页标签亮点（切过去即清，见 setActiveChatRoom）。
  // 本地乐观行不算（自己刚发的必然在活跃页）。
  useActiveProjectStore.setState((s) => {
    if (message.projectId !== s.projectId || message.meta?.["local"] === true) return s;
    const room = roomOfMessage(message);
    if (room === s.activeChatRoom || s.unreadRooms.has(room)) return s;
    const next = new Set(s.unreadRooms);
    next.add(room);
    return { ...s, unreadRooms: next };
  });
  persistChatCache();
}

function updateMessages(message: ChatMessage): void {
  useActiveProjectStore.setState((s) => {
    // clientId 去重（乐观插入的本地消息被服务端回声替换）
    const clientId = message.meta?.clientId as string | undefined;
    let next = s.messages;
    if (clientId) {
      next = next.filter((m) => (m.meta?.clientId as string | undefined) !== clientId || m.id === message.id);
    }
    // 只有 AI 的**文本**消息才清草稿 —— 同 turnId 的工具 chip 落库时
    // 不能把流式中的正文抹掉（review#1 major#3）。八调五批起口径 = isAiAuthorId：
    // staff 席位（authorId staff:<id>）的终稿同样要替换自己的流式草稿。
    const isFinalText = message.kind === "text" && isAiAuthorId(message.authorId);
    const clearsDraft = !!(s.draft && isFinalText && message.turnId && s.draft.turnId === message.turnId);
    const existingIdx = next.findIndex((m) => m.id === message.id);
    if (existingIdx >= 0) {
      // 服务端会重播同 id 消息（`chat.dequeue` 打 engineSkip 标；B16 起一轮回复随轮增长）——
      // 原位替换保序；旧的"重复即丢弃"会吞掉这类更新。
      // **清草稿这一步在这条分支里同样要做**：B16 之后只有一轮的**第一次**发布走下面的新增
      // 分支，之后每次增长都走这里 —— 少了它，最后一段流式正文会以草稿形态**重影**留在
      // 屏幕上（气泡里一份、草稿里再一份），而且 turn 回 idle 也不清"已有文字的草稿"。
      const replaced = next === s.messages ? [...next] : next;
      replaced[existingIdx] = message;
      return { ...s, draft: clearsDraft ? null : s.draft, messages: replaced };
    }
    return {
      ...s,
      draft: clearsDraft ? null : s.draft,
      messages: [...next, message],
    };
  });
}

/**
 * 这条 `turnId` 是不是**陈旧轮**（迟到 / 重放帧应当被丢弃）。两层判据：
 *
 * ① **`endedTurns`** —— 轮级收尾事件记下来的那些（引擎轮 `turn` 回 idle、对话助手轮
 *    `aiTyping` 转 false 且带 turnId、以及重连时由 snapshot 重建）。
 * ② **第二个指纹**（grade #3）—— 这一轮**已经在时间线上有消息、却不是最新那一轮**。
 *    光靠 ① 有个够不着的窗口：收尾事件比终稿 `msg` 晚到，夹在中间那一刻旧轮还没被记为收尾。
 *    「有消息、却不是最新轮」通常只可能是迟到帧（B16 随轮增长，新一轮的消息一定更晚）。
 *
 *    **但它必须先给「此刻真在跑的那一轮」让路**（review #1）：引擎轮与对话助手轮
 *    **可以并行**（`assistant.ts` 的 `engineFree` 那条路：引擎道空闲就起全权限轮，
 *    忙则降级只读，两者都真的在跑）。并行时一条 chat 回复落在后面，
 *    较早那条**仍然活着**的引擎轮就不再是「最新 assistant 轮」——
 *    没有这道豁免，它正在出的正文会被当成迟到帧丢掉，用户眼睁睁看着字不出来。
 *    ① 不受影响：真收尾了的轮照样被 `endedTurns` 精确挡住。
 */
function staleTurn(s: ActiveProjectState, turnId: string): boolean {
  if (s.endedTurns.has(turnId)) return true;
  // 此刻活跃的引擎轮：永不算陈旧（它的消息可能因为并行的 chat 回复而不是最新的那条）
  if (s.turn.activity !== "idle" && s.turn.turnId === turnId) return false;
  // 有对话助手轮在跑但客户端说不出是哪一条 ⇒ 整类 `chat-` 轮不适用第二指纹（① 仍然精确挡）
  if (s.aiTyping && turnId.startsWith("chat-")) return false;
  const newest = newestAssistantTurn(s.messages);
  return !!newest && turnId !== newest && s.messages.some((m) => m.turnId === turnId);
}

/** 时间线上**最新那条 assistant 消息**所属的轮（没有则 undefined）。 */
function newestAssistantTurn(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && isAiAuthorId(m.authorId) && m.turnId) return m.turnId;
  }
  return undefined;
}

/**
 * 从 snapshot 重建「已收尾的轮」（B19）。判据见 `applySnapshot` 里的注释：
 * 用 snapshot 自带的 `turn` / `aiTyping` 判断此刻哪一轮还活着，其余 assistant 轮一律算收尾。
 */
function endedTurnsFromSnapshot(snap: ProjectSnapshot, liveChatTurn?: string): ReadonlySet<string> {
  const liveEngineTurn = snap.turn.activity !== "idle" ? snap.turn.turnId : undefined;
  const ids: string[] = [];
  for (const m of snap.messages) {
    const turnId = m.turnId;
    if (!turnId || !isAiAuthorId(m.authorId)) continue;
    // 只放行**此刻真在跑的那两条**（引擎轮 / 对话助手轮），其余一律算收尾。
    // 早先这里是「`aiTyping` 为真就把整类 `chat-` 轮保守放行」——那放得太宽：
    // chat 轮 1 已收尾、chat 轮 2 正在打字时重连，轮 1 也跟着被放行，它的迟到 delta
    // 照样能在已落库的消息旁边开出幽灵草稿（grade #2 的 R1 反例）。
    // 现在 `liveChatTurn` 由 snapshot 帧直接给出，精确到那一条。
    if (turnId === liveEngineTurn || turnId === liveChatTurn) continue;
    ids.push(turnId);
  }
  // 只留最近的那些：这个集合是用来挡迟到帧的，老得太多的轮不可能还有帧在路上
  return new Set(ids.slice(-ENDED_TURNS_CAP));
}

/**
 * 「已收尾的轮」保留上限（B19）。这个集合只用来挡**迟到帧**，而迟到帧不会隔几十轮才到 ——
 * 留最近这些足够，同时避免长会话里无界增长。
 */
const ENDED_TURNS_CAP = 64;

/** 追加一个已收尾的轮；超出上限就丢掉最早的（`Set` 的迭代顺序就是插入顺序）。 */
function withEndedTurn(prev: ReadonlySet<string>, turnId: string): ReadonlySet<string> {
  if (prev.has(turnId)) return prev;
  const next = new Set(prev);
  next.add(turnId);
  if (next.size > ENDED_TURNS_CAP) {
    const oldest = next.values().next().value;
    if (oldest !== undefined) next.delete(oldest);
  }
  return next;
}

function appendDelta(turnId: string, text: string, room?: string): void {
  useActiveProjectStore.setState((s) => {
    /**
     * **守卫必须排在「同 turnId 追加」之前**（grade #4 的 R1）。
     *
     * 早先顺序反了：先看 `s.draft.turnId === turnId` 就直接追加，守卫排在它后面。
     * 于是一条幽灵草稿一旦建起来，**后续同轮的 delta 会一路追加进去、根本不过问守卫**，
     * 幽灵越长越大。判据问的是「这一轮收尾没有」，那个问题跟「此刻有没有同轮草稿」无关，
     * 所以它必须先问。
     */
    if (staleTurn(s, turnId)) return s;
    if (s.draft && s.draft.turnId === turnId) {
      return { ...s, draft: { ...s.draft, text: s.draft.text + text } };
    }
    // 多标签页：草稿带上该轮的输出页（首帧携带即钉住；后续追加沿用）——
    // 非活跃页的流式草稿不上屏（MessageList 过滤），字落在它自己的页里
    /**
     * **已经收尾的轮，不许再开草稿**（B19，用户 bug：回前台后同一回复出现两份）。
     *
     * 迟到/重放的 delta（后台挂起期间排队的帧、重连窗口的尾巴、snapshot 之后才被处理的
     * 在途帧）属于已经收尾的轮：它的终稿 msg 早就落屏、草稿早就被清，这里再重建一条，
     * 就**永远不会有第二次终稿来清它**（`updateMessages` 的 `clearsDraft` 只认同 turnId 的
     * 既有草稿，而下一轮终稿的 turnId 又不一样）⇒ 落库气泡一份 + 幽灵草稿一份，逐字相同。
     *
     * **判据必须是轮级的。** 上一版写的是 `s.turn.turnId !== turnId && !s.aiTyping` ——
     * 要丢弃得**同时**满足两个条件，于是 `aiTyping` 一为真（第二轮已经开跑）就放行任何
     * turnId 的 delta，第一轮的迟到帧照样能开草稿。`aiTyping` 是**项目级**的粗粒度位，
     * 回答不了「这一轮收尾没有」——引擎轮的 `turn` 帧和对话助手轮的收尾 `aiTyping` 帧
     * （B19 起带 turnId）才是轮级的事实源，它们把收尾的轮记进 `endedTurns`。
     */
    return { ...s, draft: { turnId, text, ...(room ? { room } : {}) } };
  });
}

/** 服务端全部帧从这里归约（web/mobile 无需各写一遍） */
/**
 * Status 保留集帧（`preservedStatusSlice` 那几组字段的增量面）的归约 —— **活跃房**与**席位房跟随的项目**同一份：
 * 项目房里它们就是本房的帧；席位房里 Issue / Status 面板显示的是跟随项目的这几组值（2026-09-12 起随 follow 订阅在线更新，
 * 不再是切进席位房那一刻的冻结切片）。返回 true = 是这几类帧且已归约；其余帧（聊天面 / 房间实时态）返回 false 交回调用方。
 */
function reduceStatusFrame(frame: S2C & { projectId: string }): boolean {
  switch (frame.t) {
    case "queue":
      // 权威列表 + 还没收到 ack 的本地乐观行（saving/failed）。不保留的话，服务端因为
      // 别的原因广播一次 queue（别人加了条目、run 推进）就会把用户刚提交、还在途的那条
      // 从屏上抹掉 —— 又回到"看起来没保存成功"（bugfind #2）
      useActiveProjectStore.setState((s) => ({ queue: [...frame.items, ...s.queue.filter((q) => q.localSave !== undefined)], queueArchived: frame.archived ?? null }));
      return true;
    case "notes":
      // 广播是权威面，但本端**正在编辑**的那几条留住本地草稿（Q3-A：最后保存者胜，
      // 正在打字的一端不被覆盖）—— 这一条也是"别人删了我正在打的那张"的唯一挡位：
      // 不在 incoming 里的草稿条目不会被 mergeNotes 凭空造回来，屏上那张由 UI 自己收尾。
      useActiveProjectStore.setState((s) => ({ notes: mergeNotes(frame.notes, s.noteDrafts), noteDrafts: settledDrafts(frame.notes, s.noteDrafts) }));
      return true;
    case "queue.ack": {
      const localId = `${LOCAL_QUEUE_PREFIX}${frame.clientId}`;
      if (frame.ok) {
        // 服务端收下了：**原地把本地行换成权威 id**，不要先撤行等随后的 queue 帧补回来 ——
        // ack 与 queue 是两条独立 WS 帧、两次 setState（跨宏任务，React 不批），先撤后补
        // 中间那一帧屏上根本没有这条，用户刚保存的条目会闪一下不见；万一那帧因故没到，
        // 条目要一直缺到下一次快照，正好打穿"Save 后当场出现"这个本 feature 的全部理由
        // （review #10 minor；与轮末三点闪同一类"两帧之间"病，见 replyOutputOnScreen）。
        // 换 id 之后这条不再带 localSave：随后的 queue 帧用 `frame.items` 里的权威行覆盖它，
        // 尾部那个"保留在途本地行"的过滤器也自然不再保留它 —— 全程恰好一条，不缺帧也不重影。
        useActiveProjectStore.setState((s) => {
          const id = frame.itemId;
          if (!id) return { queue: s.queue.filter((q) => q.id !== localId) }; // ack 没带 id：退回撤行
          if (!s.queue.some((q) => q.id === localId)) return { queue: s.queue }; // 本地行已被快照清掉
          // 权威行居然已经先到（同一 socket 下 ack 必先于 queue 帧，这是防御）→ 撤本地行，
          // 否则换出来的 id 与它撞成两行，React key 重复
          if (s.queue.some((q) => q.id === id)) return { queue: s.queue.filter((q) => q.id !== localId) };
          return {
            queue: s.queue.map((q) => {
              if (q.id !== localId) return q;
              const { localSave: _settled, ...rest } = q;
              return { ...rest, id };
            }),
          };
        });
      } else {
        // 明确拒收：行留在屏上标红，别静默消失——用户至少知道要重来（内容也还在行里）
        useActiveProjectStore.setState((s) => ({
          queue: s.queue.map((q) => (q.id === localId ? { ...q, localSave: "failed" as const } : q)),
        }));
        if (frame.message) useToastStore.getState().push({ tone: "error", text: frame.message });
      }
      return true;
    }
    case "run":
      // T245 · 服务端状态到了就清本端「已请求」标记（running / stopping 都算受理；idle/paused 保留给超时兜底——
      // 起跑失败的播报另有 msg，这里不猜）。
      useActiveProjectStore.setState((s) => ({ run: frame.run, runStartRequestedAt: frame.run.state === "running" || frame.run.state === "stopping" ? null : s.runStartRequestedAt }));
      return true;
    case "session":
      useActiveProjectStore.setState({ session: frame.session });
      return true;
    case "ctx":
      useActiveProjectStore.setState({ ctx: frame.ctx });
      return true;
    case "phase":
      useActiveProjectStore.setState({ phaseState: frame.phase });
      return true;
    case "steps":
      useActiveProjectStore.setState({ steps: frame.steps });
      return true;
    case "devicePreview":
      useActiveProjectStore.setState({ deviceSession: frame.session });
      return true;
    case "webPreview":
      useActiveProjectStore.setState({ webSession: frame.session });
      return true;
    case "remoteAssist":
      // 只认本房的那一份：换房瞬间可能还挂着上一间的订阅
      if (useActiveProjectStore.getState().projectId === frame.projectId) useActiveProjectStore.setState({ remoteHosts: frame.hosts });
      return true;
    case "cron":
      // running（2026-09-01 独立 cron 席位）= 此刻在跑的 job id ——任务按钮据此闪烁
      useActiveProjectStore.setState({ cronJobs: frame.jobs, cronRunning: frame.running ?? [] });
      return true;
    case "serviceRestart":
      useActiveProjectStore.setState({ serviceRestart: frame.info });
      return true;
    default:
      return false;
  }
}

export function dispatchFrame(frame: S2C): void {
  switch (frame.t) {
    case "staff.ack": {
      const pending = staffWrites.get(frame.clientId);
      if (!pending) return;
      staffWrites.delete(frame.clientId);
      if (frame.ok) pending.resolve();
      else pending.reject(new Error(frame.message || "Save failed"));
      return;
    }

    case "capabilities": {
      // 2026-09-08 · 平台语音面掉线 / 恢复 ⇒ 通话按钮当场跟着变（从前只有重连才更新能力位）
      useAuthStore.setState({ capabilities: frame.capabilities });
      if (frame.capabilities.voiceUsageReceipts === true) voiceUsageOutbox.flush();
      return;
    }
    case "auth.ok": {
      // capabilities 缺省钉回安全默认：老服务端不下发时 internalTools 假，且换服务器/重连
      // 时不残留上一台的能力（外部租户视角的第一道，服务端仍会 403 兜底）。
      useAuthStore.setState({ user: frame.user, authError: null, capabilities: frame.capabilities ?? { internalTools: false } });
      // T244 · 重连后补送通话出箱里的转写（WS 断时没送出去的 voice.turn）
      flushVoiceOutbox();
      // T172 · **meta 必须跟着重连走**（根因 AUDIT `70978614`）。`meta.cliAccounts` 里的
      // `effectiveDir` / `inUse` 描述的是"**跑着的进程**用的是哪个账号"，而"跑着的进程"恰恰在
      // 重启那一刻被换掉 —— 重连正是"进程刚换过人"的信号。此前 meta 是全客户端**唯一**不跟着
      // 重连走的那一份，于是"重启成功"这个事件本身，保证了 Status 面板的 "pending restart"
      // 徽标一定是陈旧的（只能等面板自己那 60s 轮询自愈，iOS 连挂载补刷都没有）。
      // 放在这里而不是各端各补一个触发：web 与 iOS 共用这一条，新端接进来自然继承。
      void refreshMeta();
      // T157 · 新进程的自更新状态随 auth.ok 来（缺省 = 老服务端 → null）：更新重启后的重连正是
      // 在这里把 `restarting` 换成 `idle`，Updating 遮罩随之落幕；版本变了就说一声「已更新到 …」
      {
        const prev = useConnectionStore.getState().hostUpdate;
        const next = frame.hostUpdate ?? null;
        useConnectionStore.setState({ ready: true, hostUpdate: next });
        if (prev && next && prev.version !== next.version && (prev.state === "restarting" || prev.state === "switching" || prev.state === "snapshotting")) {
          useToastStore.getState().push({ tone: "info", text: `Updated to ${next.version}` });
        }
      }
      // **重连成功的信号是 auth.ok，不是 onopen**：阶梯与 1 分钟预算在这里才归零。
      // 接了就踹的服务端若在 onopen 归零，预算永远走不到头（见 ws-client 那段注释）
      socket?.markSessionReady();
      // Usage survives ended controllers and is resent only on this authenticated identity.
      authenticatedVoiceUsageIdentity = currentVoiceUsageIdentity();
      voiceUsageOutbox.flush();
      // T258 · 断线期间没发出去的便签草稿在这里补发（同一条判据：auth.ok 才算真能发东西）
      flushNoteDrafts();
      // 断线期间没被接手的会议提交在这里补发（录音早已上传，只欠这一帧）—— 同样以 auth.ok
      // 为准而不是 onopen：接了就踹的服务端下，onopen 不代表这条连接真能发东西。
      // **必须先按权威 user 载入票据再补发**：票据是按账号存的，顺序反了就会拿着上一个
      // 账号的内存残留去发（review #4 major 的那一半）。
      void hydratePendingMeetingsForUser(frame.user.id).then(() => flushPendingMeetingSubmits());
      installProjectList(frame.projects);
      applyAskBadge(frame.askBadge);
      // T6 未读标记：以服务端权威 user.id 载入该账号 seen（覆盖 initStudio 用户未知的路径；
      // hydrateProjectSeenForUser 按 user.id 幂等，重连不重载）
      void hydrateProjectSeenForUser(frame.user.id);
      // 刷新多账号缓存里的身份（昵称/头像变了跟着变）
      const curToken = useAuthStore.getState().token;
      if (curToken) void persistAccounts(upsertAccountList(useAccountsStore.getState().accounts, curToken, frame.user));
      applyTeams(frame.teams);
      // 2026-09-17 · 共享域全量随 auth.ok 来（缺省 = 老服务端 ⇒ 不动；换服务器的清理在 resetLibraryStores）
      if (frame.domains) applyDomains(frame.domains);
      if (frame.staffs) useStaffStore.setState({ staffs: frame.staffs, hydrated: true });
      // 插件整份跟着每次 auth.ok 换：不带这一格（老服务端）按空对象，不留上一台服务器的值
      usePluginsStore.setState({ plugins: frame.plugins ?? {} });
      // 通知深链意图最高优先：projects 已就位，先兑现待处理导航（bugfind @ ca2a8e8）——
      // 兑现成功就不走下面的持久化恢复（否则冷启动会落到上次所看项目而非通知目标）。
      if (!consumeNav()) {
        // 只恢复明确保存过的活跃项目；若用户处于“未选择项目”状态，刷新后也保持空。
        const { activeId } = useProjectsStore.getState();
        // T155 · **席位房间也要参与对账**（review#1 major）。席位房间的 activeId 是
        // `staff:<id>`，**永远不在 `frame.projects` 里** —— 只按 projects 对账的话，
        // 坐在席位里的人每次 auth.ok（含每一次重连）都会被判成"这个项目没了"而清空，
        // 于是无声地被踢回"未选择"。席位仍在名册上就照常 force 重订阅（重订阅那一步
        // 会重新发 `sub staff:<id>`，快照跟着回来）。
        const staffId = activeId ? parseStaffRoom(activeId) : null;
        const staffRoster = frame.staffs ?? useStaffStore.getState().staffs;
        const staffAlive = staffId ? staffRoster.some((st) => st.id === staffId) : false;
        const valid = activeId && !staffId ? frame.projects.find((p) => p.id === activeId) : null;
        if (staffAlive && activeId) setActiveProject(activeId, { force: true });
        else if (valid) setActiveProject(valid.id, { force: true });
        else if (activeId) clearActiveProjectState(activeId);
      }
      /**
       * **只有真的订阅了某个项目，才等它的快照**（review #3 @ `16e590b8` 的 finding）。
       *
       * 连上了 ≠ 同步完了：auth.ok 只证明鉴权过了，活跃项目的快照仍在路上，而重连路径
       * **刻意不清屏**（见 setActiveProject 注释）—— 不开这道闸，用户就在盯着旧数据而不自知。
       * 但 `sub` 帧全仓只有 `setActiveProject` 一处会发（`socket.send({t:"sub"})`），
       * 而上面那段在「没有活跃项目」时**根本不走那条路**：首次登录、或上次所看项目已不可访问，
       * 都落在 `activeId` 为空的分支。此时无 sub → 无快照 → 无条件开闸就成了**空等**，
       * 全屏遮罩要挂到 5s 超时兜底才放行 —— 实测 5163ms，正是新用户看到的第一屏。
       *
       * 所以判据改成「此刻有没有活跃项目」：有 = sub 已发出、快照在路上，等它；
       * 没有 = 没什么可同步，立刻放行。放在导航/恢复**之后**判，两条分支（深链兑现 /
       * 持久化恢复）才都被算进去。
       */
      if (useActiveProjectStore.getState().projectId) armSyncGate();
      else releaseSyncGate();
      persistUiCache();
      return;
    }
    case "auth.err":
      markSessionDead(localizeServerMessage(frame.message));
      return;
    case "teams":
      applyTeams(frame.teams);
      persistUiCache();
      return;
    case "domains":
      // 2026-09-17 · 实例级：共享域全量（按读者装配）——不进 uiCache，重连由 auth.ok 重新给出
      applyDomains(frame.domains);
      return;
    case "voice.usage.ack":
      voiceUsageOutbox.acknowledge(frame);
      for (const fn of voiceFrameListeners) fn(frame);
      return;
    case "voice.turn.ack":
      ackVoiceOutbox(frame.turnId);
      for (const fn of voiceFrameListeners) fn(frame);
      return;
    case "voice.tool.result":
    case "voice.budget":
      for (const fn of voiceFrameListeners) fn(frame);
      return;
    case "staff.handoff": {
      // 2026-09-07 · Assistant 交接建项：只有主人的连接收到这一帧。先切活跃房间（force：新项目刚进
      // projects 列表，普通路径的"同 id 不重订"守卫不碍事，但交接必须落到位），再记落点信号让页签跟着换。
      setActiveProject(frame.projectId, { force: true });
      useHandoffStore.setState((s) => ({ seq: s.seq + 1, projectId: frame.projectId, staffId: frame.staffId }));
      return;
    }
    case "staff": {
      useStaffStore.setState({ staffs: frame.staffs, hydrated: true });
      // 席位房的通知深链意图在 staffs 到齐时兑现（与 proj 帧对 projects 目标同一条纪律）
      consumeNav();
      // T155 · 正坐在某个席位房间里、而这个席位刚被删掉（review#1 major）——
      // 服务端此后对这个房间的一切**静默丢弃**（ws-hub 的 sub 分支：
      // `if (!this.db.getStaff(subStaffId)) …`），端上不撤出去就是个死房间：
      // 消息发得出去、永远没有回应，而界面上什么都没说。
      const activeRoom = useProjectsStore.getState().activeId;
      const activeStaffId = activeRoom ? parseStaffRoom(activeRoom) : null;
      if (activeStaffId && !frame.staffs.some((st) => st.id === activeStaffId)) clearActiveProjectState(activeRoom);
      return;
    }
    case "plugins":
      usePluginsStore.setState({ plugins: frame.plugins });
      return;
    case "proj":
      applyProjectList(frame.projects);
      applyAskBadge(frame.askBadge);
      return;
    case "asks":
      // 2026-11-14 · 跨房间待答卡整表（iOS Work 首页用）。web 还没有消费它的界面：卡照旧经房间快照与 ask / ask.done 帧进当前房间，
      // 这里刻意不存，免得多一份没人读、也没人清的状态。
      return;
    case "task.reply.ack": {
      // T350 · 行内回复的回执：交给等它的那一次 sendTaskReply（按 clientId 配对；人已经切走房间也照样结清）
      const waiter = frame.clientId ? taskReplyWaiters.get(frame.clientId) : undefined;
      if (waiter && frame.clientId) {
        taskReplyWaiters.delete(frame.clientId);
        waiter({ ok: frame.ok, ...(frame.code ? { code: frame.code } : {}), ...(frame.message ? { message: frame.message } : {}) });
      }
      return;
    }
    case "panel.redraw.ack": {
      // T351 · 「按本屏重画」的回执：帧里没有 clientId，按房间 + 面板 id 配对，这一对上等着的都结清
      const key = panelRedrawKey(frame.projectId, frame.id);
      const waiters = panelRedrawWaiters.get(key);
      if (waiters) {
        panelRedrawWaiters.delete(key);
        const result: PanelRedrawResult = { ok: frame.ok, ...(frame.code ? { code: frame.code } : {}), ...(frame.message ? { message: frame.message } : {}) };
        for (const w of waiters) w(result);
      }
      return;
    }
    case "meetbot.ack": {
      // T351 · 参会开始 / 离开的回执：没有 clientId，按项目 + 动作配对，这一对上等着的都结清（人切走了房间也照样结清）
      const key = meetBotKey(frame.projectId, frame.action);
      const waiters = meetBotWaiters.get(key);
      if (waiters) {
        meetBotWaiters.delete(key);
        const result: MeetBotResult = { ok: frame.ok, ...(frame.code ? { code: frame.code } : {}), ...(frame.message ? { message: frame.message } : {}) };
        for (const w of waiters) w(result);
      }
      return;
    }
    case "pong":
      // 走不到这里：pong 已在 `StudioSocket.onmessage` 里就地消费（带「是不是当前连接」的
      // 身份守卫）。此前是在这儿把它转交给**模块级全局 socket** —— 那条路丢掉了「这一发属于
      // 哪条连接」，旧连接的 late pong 会清掉新 socket 刚武装的看门狗（review #2 @ `0ef2021d`）。
      // 保留这条分支只为把 S2C 联合类型穷尽掉。
      return;
    case "err": {
      // 我们自己刚发的房间簿记帧（sub / unsub）招来的"看不见" ⇒ 不弹吐司（切 Space 后手里那个 id
      // 属于上一台机器，这条话对用户零信息量；见 sendRoomFrame 的头注）。房间本身的对账不在这里做 ——
      // 它有现成的三条路（auth.ok 的活跃房对账 / proj 的 team 过滤 / staff 的死席位清除）。
      if ((frame.code === "forbidden" || frame.code === "no_project") && takeRoomFrameWaiter()) return;
      // T266 · 存储超额拒起跑：点的人必须看见 ⇒ 对话框（点 OK 才关），不走 4 秒自消的 toast；同时收掉本端「已请求」
      // 标记（否则 play 位空转到 20s 超时，再补一句「未确认」）。它不是队列操作的回执 ⇒ 不动下面的计数位。
      if (frame.code === RUN_STORAGE_OVER_QUOTA) {
        useActiveProjectStore.setState({ runStartRequestedAt: null });
        void confirmDialog({ title: sharedText("shared.runNotStarted"), body: runDenialBody(frame.message), confirmLabel: sharedText("shared.ok"), acknowledge: true });
        return;
      }
      // 2026-10-28 · App Review 演示账号的每日 AI 预算用完：服务端拒了这一发 chat.send、不会有回声，
      // 乐观插入的本地气泡（meta.local）撤下来，否则它留到刷新（提示照常弹）
      if (frame.code === "demo_budget") {
        useActiveProjectStore.setState((s) => (s.messages.some((m) => m.meta?.["local"] === true) ? { messages: s.messages.filter((m) => m.meta?.["local"] !== true) } : s));
      }
      // 交给 UI 的全局 toast 订阅
      useToastStore.getState().push({ tone: "error", text: localizeServerMessage(frame.message) });
      // 2026-09-08 · 计数位：正在等服务端确认的操作（队列改 / 删 / 归档的转圈）据此知道「被拒了」而不是干等超时
      useServerErrorStore.setState((st) => ({ seq: st.seq + 1, code: frame.code, message: frame.message }));
      return;
    }
    case "snapshot": {
      // snapshot 的 projectId 在 snap 里；只接受当前活跃项目的快照（防切换竞态）——
      // 席位房里跟随的项目（follow 订阅）的快照只换 Status 保留集（2026-09-12）。
      const cur = useActiveProjectStore.getState();
      if (frame.snap.projectId === cur.projectId) applySnapshot(frame.snap, frame.liveChatTurn);
      else if (frame.snap.projectId === followedProjectId(cur)) applyFollowedSnapshot(frame.snap);
      return;
    }
    case "meeting.ack":
      // **必须留在这一段（项目作用域守卫之前）**：这条回执整条链的意义就是"票据可能属于你
      // 此刻没在看的那个项目"——断线后重启 App、或切去别的项目再重连，补发的正是别处的票据。
      // 放到下面那个 switch 里的话 ack 会被 `frame.projectId !== active` 直接丢掉 ⇒ 票据永不
      // 销账 ⇒ **每次重连都把同一场录音再发一遍**。（`meeting` 状态帧相反：它驱动当前项目的
      // UI，就该受那道守卫约束。）自查时是靠"ack 明明发了但队列不减"发现的，不是 reviewer 提的。
      settlePendingMeeting(frame.clientId);
      if (!frame.ok) {
        useToastStore.getState().push({ tone: "error", text: frame.message ?? "The meeting recording was not accepted." });
      }
      return;
    case "hostUpdate":
      // T157 · 实例级（无 projectId）：自更新状态驱动全屏 Updating 遮罩，与当前看哪个项目无关
      useConnectionStore.setState({ hostUpdate: frame.info });
      return;
    case "agentLink":
      // 3-2 · 实例级：工作机链路 up / reconnecting / lost（房间头上的小提示据此画，与当前看哪个项目无关）
      useConnectionStore.setState({ agentLink: { machineId: frame.machineId, link: frame.link } });
      return;
    default:
      break;
  }

  // 以下都是项目作用域帧
  const cur = useActiveProjectStore.getState();
  const active = cur.projectId;
  if (!("projectId" in frame)) return;
  if (frame.projectId !== active) {
    // 席位房里跟随的项目（follow 订阅，2026-09-12）：只归约 Status 保留集那几类帧；聊天面帧一律丢。
    // cron 帧例外（2026-10-11）：席位房的任务面是本房自己的 cron_jobs，跟随项目的定时变更不归约进来（`cronSlice`）
    if (frame.projectId === followedProjectId(cur) && frame.t !== "cron") reduceStatusFrame(frame);
    return;
  }
  if (reduceStatusFrame(frame)) return;

  switch (frame.t) {
    case "msg":
      addMessage(frame.message);
      return;
    case "delta":
      appendDelta(frame.turnId, frame.text, frame.room);
      return;
    case "tooluse":
      // 单行工具滚动位：新调用整体替换上一条（客户端以 seq/turnId 变化驱动换行动画 +
      // 秒表清零）。迟到帧守卫与 delta 同课：已收尾的轮不许再点亮滚动位。
      // 2026-09-27（Ethan 报：工具在跑时补充一条消息，滚动位不见了、换下一个工具才回来）：帧带 elapsedMs = 同一次调用
      // 换了归属消息后的重发 ⇒ 起点按它回填，秒表接着走（与快照补水同一口径）。
      useActiveProjectStore.setState((s) => {
        if (staleTurn(s, frame.turnId)) return s;
        const ran = typeof frame.elapsedMs === "number" && frame.elapsedMs > 0 ? frame.elapsedMs : 0;
        return { ...s, liveTool: { turnId: frame.turnId, name: frame.name, summary: frame.summary, seq: frame.seq, at: Date.now() - ran, ...(frame.room ? { room: frame.room } : {}), ...(frame.sub ? { sub: true } : {}), ...(frame.msgId ? { msgId: frame.msgId } : {}) } };
      });
      return;
    case "turn":
      // 回 idle 时只清空“还没产生文字”的等待态草稿；已有文字的草稿等同 turn
      // 的终稿 msg 到达后再替换，避免 idle 帧先渲染导致输出结尾闪一下。
      useActiveProjectStore.setState((s) => ({
        turn: frame.turn,
        // 回 idle 时：① 照旧清掉"还没产生文字"的等待态草稿；
        // ② **再清掉属于刚收尾那一轮的草稿**（B19 判据 ③，grade #4）——
        //    服务端的顺序是「最后一段 msg → 收尾帧」（`publishReply`/`flushSegment(true)` 都在
        //    `setTurn(idle)` 之前），所以收尾帧到达时若还挂着这一轮的草稿，它**只可能是幽灵**：
        //    终稿早把正文接管了，`clearsDraft` 也已经清过一次。留着它就是「不新建但残留」。
        draft: frame.turn.activity === "idle" && (!s.draft?.text || (!!s.turn.turnId && s.draft?.turnId === s.turn.turnId)) ? null : s.draft,
        // **引擎轮的收尾点**（B19）：这一刻起，刚结束那一轮的 delta 都算迟到帧。
        // 注意读的是 `s.turn.turnId`（收尾前那一轮）而不是 `frame.turn.turnId`（idle 帧通常没有）。
        endedTurns: frame.turn.activity === "idle" && s.turn.turnId ? withEndedTurn(s.endedTurns, s.turn.turnId) : s.endedTurns,
        // 引擎轮收尾 ⇒ 属于这一轮的工具滚动位一并熄灭（并行的 chat/staff 轮滚动位不连坐）。
        // 2026-08-27 Meng 报「run 结束 TaskOutput 秒表还在走」：轮被看门狗杀掉重试后，旧轮的
        // 滚动位 turnId 与收尾轮不等、永远清不掉。引擎轮串行 ⇒ 引擎轮收尾时残留的任何
        // 非 chat-/stt 滚动位都是死轮孤儿，一并熄灭（与服务端 toolTurnEnded 同口径）。
        liveTool:
          frame.turn.activity === "idle" && s.liveTool && !s.liveTool.turnId.startsWith("chat-") && !s.liveTool.turnId.startsWith("stt")
            ? null
            : s.liveTool,
      }));
      return;
    case "bg":
      useActiveProjectStore.setState({ bgTasks: frame.tasks });
      return;
    case "ask":
      useActiveProjectStore.setState((s) => ({
        asks: [...s.asks.filter((a) => a.id !== frame.ask.id), frame.ask],
      }));
      return;
    case "ask.done":
      useActiveProjectStore.setState((s) => ({ asks: s.asks.filter((a) => a.id !== frame.askId) }));
      // 卡了结 ⇒ 它的未提交草稿一起丢（直改㉘）；`answerAsk` 本身不清 —— 帧没送到卡还在，草稿也得在
      clearAskDraft(frame.askId);
      return;
    // queue / queue.ack / run / session / ctx / phase / steps / preview / devicePreview / webPreview / cron / serviceRestart
    // 在 `reduceStatusFrame`（Status 保留集帧；席位房跟随的项目同一份归约）。
    case "presence":
      useActiveProjectStore.setState({ presence: frame.users });
      return;
    case "meeting":
      useActiveProjectStore.setState({ meeting: frame.state });
      // 失败只在这里 toast 一次（服务端同时也发了一条聊天消息，那条是留痕；
      // toast 是给此刻正盯着屏幕的人的即时反馈）
      // 2026-09-17 · `tone:"info"` = 按规矩停下（本周会议分钟用完、录音留着下周再处理），不是出错 ⇒ 不用红
      if (frame.state.stage === "failed" && frame.state.error) {
        useToastStore.getState().push({ tone: frame.state.tone === "info" ? "info" : "error", text: frame.state.error });
      }
      return;
    case "meetbot":
      // T351 · 参会状态整份替换（null = host 清掉了）
      useActiveProjectStore.setState({ meetbot: frame.bot });
      return;
    case "aiTyping":
      useActiveProjectStore.setState((s) => ({
        aiTyping: frame.active,
        aiTypingRoom: frame.active ? (frame.room ?? DEFAULT_CHAT_ROOM) : null,
        // **对话助手轮的收尾点**（B19）：它的 `turn` 恒 idle，轮 id 只能由这一帧带过来。
        endedTurns: !frame.active && frame.turnId ? withEndedTurn(s.endedTurns, frame.turnId) : s.endedTurns,
        // 同 `turn` 回 idle 那条：收尾时若还挂着这一轮的草稿，它只可能是幽灵，清掉（判据 ③）
        draft: !frame.active && frame.turnId && s.draft?.turnId === frame.turnId ? null : s.draft,
        // 对话助手/staff 轮收尾 ⇒ 这一轮的工具滚动位熄灭。带 turnId 时精确清；老服务端
        // 收尾帧不带 turnId 时按前缀兜底（chat-/stt 都不是引擎轮，不会误熄引擎滚动位）。
        liveTool:
          !frame.active && s.liveTool && (frame.turnId ? s.liveTool.turnId === frame.turnId : s.liveTool.turnId !== s.turn.turnId)
            ? null
            : s.liveTool,
      }));
      return;
    case "chatPending":
      useActiveProjectStore.setState((s) => {
        // 静默持有回执：服务端把这条消息收进了持有队列（不进时间线）——乐观插入的
        // 本地气泡要撤下来，消息此刻只活在队列弹层里；物化时 msg 帧会带同 clientId
        // 回来（addMessage 的 clientId 去重兜底重复）。只动 local:true 的乐观条目。
        const heldIds = new Set(
          (frame.info.held ?? []).map((m) => m.meta?.["clientId"] as string | undefined).filter((v): v is string => typeof v === "string"),
        );
        const hasLocalHeld =
          heldIds.size > 0 && s.messages.some((m) => m.meta?.["local"] === true && heldIds.has(m.meta?.["clientId"] as string));
        return {
          chatPending: frame.info,
          messages: hasLocalHeld
            ? s.messages.filter((m) => !(m.meta?.["local"] === true && heldIds.has(m.meta?.["clientId"] as string)))
            : s.messages,
        };
      });
      return;
    default:
      return;
  }
}

// ─── toast（轻量全局提示，UI 自行渲染） ──────────────────────────────────────

export interface Toast {
  id: number;
  tone: "info" | "error" | "success";
  text: string;
}
let toastSeq = 1;
interface ToastState {
  toasts: Toast[];
  push(t: Omit<Toast, "id">): void;
  dismiss(id: number): void;
}
/** 最近一次服务端 `err` 帧（seq 单调递增）：等回执的 UI（队列编辑面的转圈）订阅它——err 一到就收转圈，不用等超时。 */
export const useServerErrorStore = create<{ seq: number; code: string; message: string }>(() => ({ seq: 0, code: "", message: "" }));

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push(t) {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { ...t, id }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
    }, 4200);
  },
  dismiss(id) {
    set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
  },
}));

// ─── UI 模式：Easy / Expert（化繁为简 P1，2026-08-25 用户拍板）───────────────
// Easy 面向公司普通员工（Grok bot 式：Staff/Projects + 纯聊天 + Issue/Library），
// Expert = 完整驾驶舱。这是**显示偏好不是权限**：Easy 用户切 Expert 后可见范围仍受
// 现有权限体系约束。存储按拍板走 localStorage（theme 先例，键 genkiai.uiMode，不随账号
// 同步）；RN 无 localStorage → 存值恒 null，走默认（iOS 的持久化归 P2）。
// 默认档（2026-09-02 Meng 拍板）：所有人一律 easy，expert 只经显式切换。

export type UiMode = "easy" | "expert";
const UI_MODE_KEY = "genkiai.uiMode";

function loadStoredUiMode(): UiMode | null {
  try {
    const raw = (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage?.getItem(UI_MODE_KEY);
    return raw === "easy" || raw === "expert" ? raw : null;
  } catch {
    return null;
  }
}

/** mode=null 表示用户没显式选过 —— 渲染前经 resolveUiMode 按角色推默认。 */
export const useUiModeStore = create<{ mode: UiMode | null }>(() => ({ mode: loadStoredUiMode() }));

export function setUiMode(mode: UiMode): void {
  useUiModeStore.setState({ mode });
  try {
    (globalThis as { localStorage?: { setItem(k: string, v: string): void } }).localStorage?.setItem(UI_MODE_KEY, mode);
  } catch {
    /* 隐私模式等写失败：本页内仍生效 */
  }
  // P2（八调六批）· RN 侧持久化走 storage 抽象（AsyncStorage）；web 双写无害（同键同值）
  void storage?.set(UI_MODE_KEY, mode);
}

export function resolveUiMode(stored: UiMode | null, _user: User | null | undefined, _teams: readonly Team[]): UiMode {
  // 2026-09-02 Meng 拍板：所有人（含 owner/admin）默认 easy —— 角色分档退役，
  // expert 只经显式切换进入。签名保留 user/teams 参数：调用面不动，日后要回角色分档零迁移。
  return stored ?? "easy";
}

/** 组件用的一站式 hook：显式选择优先，否则按角色推。 */
export function useUiMode(): UiMode {
  const stored = useUiModeStore((s) => s.mode);
  const user = useAuthStore((s) => s.user);
  const teams = useTeamsStore((s) => s.teams);
  return resolveUiMode(stored, user, teams);
}

// ─── Library 文件查看器（化繁为简 七调）：浏览器式多标签，占用 web 中栏 ─────────
// 右栏 Library 点文件 → 这里开标签；标签常驻（切回 Chat 不关闭），路径即身份。
// 移动/改名/删除由 FolderPane 的写操作同步进来（libraryPathMoved / libraryPathDeleted）。

export interface LibraryOpenFile {
  path: string;
  name: string;
  projectId?: string;
  /** 2026-09-17 · 共享域文件：path = `\0domain/<id>/<sourcePath>`；FileViewer 按它分流取字节 / 文本 / 存回（domainFolderUpload）。 */
  domainId?: string;
  sourcePath?: string;
}
export const useFileViewerStore = create<{ files: LibraryOpenFile[]; active: string | null }>(() => ({ files: [], active: null }));

const libBasename = (p: string): string => p.split("/").pop() || p;

export function openLibraryFile(path: string): void {
  useFileViewerStore.setState((s) => ({
    files: s.files.some((f) => f.path === path) ? s.files : [...s.files, { path, name: libBasename(path) }],
    active: path,
  }));
}

/** NUL cannot occur in a real filename, so Code and Folder tabs cannot collide. */
export function openProjectCodeFile(projectId: string, sourcePath: string): void {
  const path = `\0code/${projectId}/${sourcePath}`;
  useFileViewerStore.setState((s) => ({
    files: s.files.some((f) => f.path === path) ? s.files : [...s.files, { path, name: libBasename(sourcePath), projectId, sourcePath }],
    active: path,
  }));
}

/** 2026-09-17 · 共享域文件页签的身份：`\0domain/<id>/<path>` —— 与 `\0code/` 同一招，三类页签互不碰撞。 */
const domainFilePath = (domainId: string, sourcePath: string): string => `\0domain/${domainId}/${sourcePath}`;

/** 打开共享域文件（web 中栏页签 / iOS 文件面）。页签不随切换项目关闭 —— 域不属于任何一个项目。 */
export function openDomainFile(domainId: string, sourcePath: string): void {
  const path = domainFilePath(domainId, sourcePath);
  useFileViewerStore.setState((s) => ({
    files: s.files.some((f) => f.path === path) ? s.files : [...s.files, { path, name: libBasename(sourcePath), domainId, sourcePath }],
    active: path,
  }));
}

useProjectsStore.subscribe((next, prev) => {
  if (next.activeId === prev.activeId) return;
  useFileViewerStore.setState((s) => {
    const files = s.files.filter((f) => !f.projectId);
    return { files, active: files.some((f) => f.path === s.active) ? s.active : null };
  });
});

export function closeLibraryFile(path: string): void {
  useFileViewerStore.setState((s) => {
    const idx = s.files.findIndex((f) => f.path === path);
    const files = s.files.filter((f) => f.path !== path);
    // 关的是活动页 → 邻位接棒（浏览器习惯：优先右邻，没有取左邻；全关回 Chat）
    const active = s.active === path ? ((files[idx] ?? files[idx - 1])?.path ?? null) : s.active;
    return { files, active };
  });
}

export function setActiveLibraryFile(path: string | null): void {
  useFileViewerStore.setState({ active: path });
}

/** 移动/改名（含目录：前缀整体迁移）后同步已开标签的路径身份。 */
export function libraryPathMoved(from: string, to: string): void {
  const remap = (p: string): string => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
  useFileViewerStore.setState((s) => ({
    files: s.files.map((f) => {
      if (f.projectId || f.domainId) return f;
      const next = remap(f.path);
      return next === f.path ? f : { path: next, name: libBasename(next) };
    }),
    active: s.active === null ? null : remap(s.active),
  }));
}

/** 删除（含目录）后关掉对应标签。 */
export function libraryPathDeleted(path: string): void {
  const gone = (p: string): boolean => p === path || p.startsWith(`${path}/`);
  useFileViewerStore.setState((s) => {
    const files = s.files.filter((f) => f.projectId || f.domainId ? true : !gone(f.path));
    const active = s.active !== null && !files.some((f) => f.path === s.active) ? (files[files.length - 1]?.path ?? null) : s.active;
    return { files, active };
  });
}

/** 2026-09-17 · 共享域内移动/改名（含目录前缀）后同步该域已开页签的身份；其他域 / 库 / Code 页签不动。 */
export function domainPathMoved(domainId: string, from: string, to: string): void {
  const remap = (p: string): string => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
  useFileViewerStore.setState((s) => {
    let active = s.active;
    const files = s.files.map((f) => {
      if (f.domainId !== domainId || !f.sourcePath) return f;
      const next = remap(f.sourcePath);
      if (next === f.sourcePath) return f;
      const path = domainFilePath(domainId, next);
      if (s.active === f.path) active = path;
      return { path, name: libBasename(next), domainId, sourcePath: next };
    });
    return { files, active };
  });
}

/** 2026-09-17 · 共享域内删除（含目录）后关掉该域对应页签。 */
export function domainPathDeleted(domainId: string, path: string): void {
  const gone = (p: string): boolean => p === path || p.startsWith(`${path}/`);
  useFileViewerStore.setState((s) => {
    const files = s.files.filter((f) => !(f.domainId === domainId && !!f.sourcePath && gone(f.sourcePath)));
    if (files.length === s.files.length) return s;
    const active = s.active !== null && !files.some((f) => f.path === s.active) ? (files[files.length - 1]?.path ?? null) : s.active;
    return { files, active };
  });
}

// ─── 对话区主视图（聊天 / 预览 / 历史）── web 多组件共享 ─────────────────────

export type ChatView = "chat" | "preview" | "history";
export const useChatViewStore = create<{ view: ChatView }>(() => ({ view: "chat" }));
export function setChatView(view: ChatView): void {
  useChatViewStore.setState({ view });
}

// ─── confirm 对话框（替代原生 window.confirm，UI 用内部 Modal 渲染） ──────────

export interface ConfirmSpec {
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Exact, case-sensitive text required before confirmation can resolve true. */
  requiredText?: string;
  /** 告知类弹窗：没有可取消的动作 ⇒ 两端只画一颗确认键，且只有按下它才关（web 的 Esc / 点遮罩、iOS 的 dismiss 都不作数）。 */
  acknowledge?: boolean;
}
interface ConfirmState {
  current: (ConfirmSpec & { resolve: (ok: boolean) => void }) | null;
}
export const useConfirmStore = create<ConfirmState>(() => ({ current: null }));

/** 返回 Promise<boolean>：用户点确认→true，取消/关闭→false。 */
export function confirmDialog(spec: ConfirmSpec): Promise<boolean> {
  return new Promise((resolve) => {
    const prev = useConfirmStore.getState().current;
    prev?.resolve(false); // 若已有一个挂着，先当取消处理
    useConfirmStore.setState({ current: { ...spec, resolve } });
  });
}

export function confirmTextMatches(requiredText: string | undefined, input: string | undefined): boolean {
  return requiredText === undefined || (input !== undefined && input.length > 0 && input === requiredText);
}

export function resolveConfirm(ok: boolean, input?: string): void {
  const cur = useConfirmStore.getState().current;
  if (!cur || (ok && !confirmTextMatches(cur.requiredText, input))) return;
  cur.resolve(ok);
  useConfirmStore.setState({ current: null });
}

// ─── 装配 / 生命周期 ─────────────────────────────────────────────────────────

export interface InitOptions {
  storage: KVStorage;
  /** web 留空（同源）；mobile 必填 http://<tailnet-ip>:9800 */
  defaultServerUrl?: string;
  /** Native clients have no browser origin to fall back to. */
  requireServerUrl?: boolean;
}

export async function initStudio(opts: InitOptions): Promise<void> {
  storage = opts.storage;
  let [storedToken, serverUrl, activeProject, activeTeam, accountsRaw, screenCutsRaw, relaySession, storedUiMode] = await Promise.all([
    storage.get(KEYS.token),
    storage.get(KEYS.serverUrl),
    storage.get(KEYS.activeProject),
    storage.get(KEYS.activeTeam),
    storage.get(KEYS.accounts),
    storage.get(KEYS.screenCuts),
    storage.get(KEYS.relaySession),
    storage.get(UI_MODE_KEY),
  ]);
  hydrateScreenCuts(screenCutsRaw);
  // P2（八调六批）· iOS 的 UI 模式持久化：RN 无 localStorage（web 端 loadStoredUiMode
  // 已同步读过，storage 这份是同键冗余，两边写入时同步双写），存值只在「尚未有显式
  // 选择」时补位——web 的 localStorage 读数不被覆盖。
  if (useUiModeStore.getState().mode === null && (storedUiMode === "easy" || storedUiMode === "expert")) {
    useUiModeStore.setState({ mode: storedUiMode });
  }
  const url = serverUrl ?? opts.defaultServerUrl ?? "";
  if (opts.requireServerUrl && !url.trim()) {
    // Old mobile builds could persist a tenant token alongside an empty address.
    // Recover to Spaces before hydration starts any REST/WS requests; retain the
    // separate portal session so the user can select their Space without OAuth.
    await clearLocalIdentity();
    await storage.del(KEYS.relaySession);
    storedToken = null;
    accountsRaw = null;
    relaySession = null;
  }
  api.setBaseUrl(url);
  // 冷启动就得带上：没有它，App 重开后每一发都被子域那道闸 401（review#1 F2）
  api.setRelaySession(relaySession ?? null);
  let token = storedToken;
  let user: User | null = null;
  let accounts: StoredAccount[] = [];
  try {
    accounts = JSON.parse(accountsRaw ?? "[]") as StoredAccount[];
  } catch {
    accounts = [];
  }
  if (typeof document !== "undefined") {
    // web：Google 回调只种 HttpOnly cookie —— 开机拿它换 bearer。
    // cookie 里是「没见过的」token = 刚完成的新登录（含 HUD「添加账号」）→ 设为活跃账号。
    try {
      const sess = await api.session();
      if (sess.token) {
        const known = accounts.some((a) => a.token === sess.token);
        accounts = upsertAccountList(accounts, sess.token, sess.user);
        if (!token || !known) {
          token = sess.token;
          user = sess.user;
          await storage.set(KEYS.token, token);
        }
      }
    } catch {
      /* 没有 cookie 会话 → 本地 token 或登录页 */
    }
  }
  if (token && !user) user = accounts.find((a) => a.token === token)?.user ?? null;
  await persistAccounts(accounts);
  api.setToken(token);
  if (activeProject) useProjectsStore.setState({ activeId: activeProject });
  if (activeTeam) useTeamsStore.setState({ activeTeamId: activeTeam });
  if (token) {
    // 稳定数据（项目名/团队）先用本地缓存秒画，auth.ok 到达后覆盖。
    // 必须先于下面 `hydrated: true` 落定：sync-gate 用「水合完成那一刻 projects 空不空」
    // 决定首连 connecting 走软相位（发送键忙态）还是全屏遮罩，缓存晚一拍上屏就会
    // 先硬后软闪一帧（2026-08-28 Meng 二批）。
    const [uiCacheRaw, chatCacheRaw, taskSeenRaw] = await Promise.all([storage.get(KEYS.uiCache), storage.get(KEYS.chatCache), storage.get(KEYS.taskSeen)]);
    hydrateUiCache(uiCacheRaw, token);
    hydrateChatCache(chatCacheRaw, token);
    hydrateTaskSeen(taskSeenRaw, token);
  }
  const previous = useAuthStore.getState();
  const changedIdentity = token !== previous.token || url !== previous.serverUrl;
  useAuthStore.setState({
    token, user, serverUrl: url, serverStored: serverUrl != null, hydrated: true,
    ...(changedIdentity ? resetSessionMeta(url === previous.serverUrl ? previous.meta : null) : {}),
  });
  if (token) {
    // T6 未读标记：缓存里有该 token 的用户就先按 user.id 载入其 seen（冷启动预画不把历史标未读，
    // await 在 connectStudio 前落定）；用户未知时留给 auth.ok 的权威用户兜底。
    if (user) await hydrateProjectSeenForUser(user.id);
    // 冷启动预播活跃项目：TabScreen/PanelColumn 等以 useActiveProjectStore.projectId
    // 为"有无项目"之门，而它原本要等 auth.ok 里的 setActiveProject 才有值 ——
    // 首帧会闪一屏 "No project selected"。缓存列表里能找到持久化的 activeId 就先播上；
    // auth.ok 的 force 重订阅走"同 id 不清屏"路径（setActiveProject 内守卫）无感覆盖。
    if (activeProject && useProjectsStore.getState().projects.some((p) => p.id === activeProject)) {
      // 时间线也先用缓存尾部画上（loading 保持 true，snapshot 到达后无感覆盖）
      useActiveProjectStore.setState({ projectId: activeProject, loading: true, ...emptyProjectState(), messages: cachedMessagesOf(activeProject) });
    }
    connectStudio({ identity: true }); // 水合出 token = 身份落定，必须换一条带该 token 的 socket
    void refreshMeta();
  }
}

let metaRefreshSeq = 0;

// 换身份时只保留登录页、节点落点和门户跳转用到的公开字段。
function resetSessionMeta(meta: ServerMeta | null): Pick<AuthState, "meta" | "metaSession" | "metaRefresh"> {
  const metaSession = useAuthStore.getState().metaSession + 1;
  if (!meta) return { meta: null, metaSession, metaRefresh: undefined };
  const { name, version, engine, googleAuth, devLogin, passwordAuth, setupRequired, node, portalUrl, tenant, tailnetHost } = meta;
  return { meta: { name, version, engine, googleAuth, devLogin, passwordAuth, setupRequired, node, portalUrl, tenant, tailnetHost }, metaSession, metaRefresh: undefined };
}

function sameSpace(a: string, b: string): boolean {
  const left = a.replace(/\/+$/, "");
  const right = b.replace(/\/+$/, "");
  if (left === right) return true;
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

type MetaIdentity = Pick<AuthState, "metaSession" | "token" | "serverUrl">;

export function sameMetaSession(a: MetaIdentity, b: MetaIdentity): boolean {
  return a.metaSession === b.metaSession && a.token === b.token && sameSpace(a.serverUrl, b.serverUrl);
}

/** 异步读到的额度或账号信息只属于请求发出时的登录会话。 */
export function metaSessionGuard(): () => boolean {
  const { metaSession, token, serverUrl } = useAuthStore.getState();
  const identity = { metaSession, token, serverUrl };
  return () => sameMetaSession(identity, useAuthStore.getState());
}

export async function refreshMeta(): Promise<ServerMeta | null> {
  const id = ++metaRefreshSeq;
  const sameSession = metaSessionGuard();
  const current = () => id === metaRefreshSeq && sameSession();
  useAuthStore.setState({ metaRefresh: { id, state: "loading" } });
  try {
    // QUOTA 卡里不属于在用账号的读数换成空卡（旧服务端的派生缓存会在切号后端上一个账号的数）
    const meta = cliUsageForActiveAccounts(await api.meta());
    if (!current()) return useAuthStore.getState().meta;
    useAuthStore.setState({ meta, metaRefresh: { id, state: "ready" } });
    return meta;
  } catch {
    if (!current()) return useAuthStore.getState().meta;
    useAuthStore.setState({ metaRefresh: { id, state: "failed" } });
    return null;
  }
}

/**
 * 会话票已死的终态（WS `auth.err` 与 T229 的 HTTP 401 `code:"unauthorized"` 共用）：authError 置位、
 * 连接不再 ready、同步闸作废、**停掉自动重连**（review #1 @ 5c56f04）：服务端只在 `authenticate()` 查不到
 * 该 token 时才判死，拿同一张死票一路退避重拨永远不会成功，只是白耗电和流量，还跟 iOS 那张
 * "Session ended" 终态遮罩自相矛盾。**不清 token**：清了就成了静默登出，用户看不到原因；回登录页由
 * 遮罩上的 Sign in again（logoutStudio）显式触发。
 */
export function markSessionDead(message: string): void {
  useAuthStore.setState({ authError: message, ...resetSessionMeta(useAuthStore.getState().meta) });
  useConnectionStore.setState({ ready: false });
  releaseSyncGate();
  socket?.close();
}

/**
 * 2026-09-11 · **Space 被删之后的退场**（Ethan：删了 Space 之后 web / iOS 没有自动退出，还能聊天、别的功能全坏）。
 *
 * 信号有两路，都由 relay 给（见 `types.ts` 的 SPACE_GONE_*）：在位连接被以 `SPACE_GONE_CLOSE_CODE` 关掉、
 * 或握手被拒后探 `/api/meta` 见「Space 没了」的头。到了这里就只做一件事：**离开这个 Space** —— 与登出不同，
 * 登出还记得地址（下次直落该 Space 的登录页），这里连地址一起忘，那台已经不存在了。
 *  · iOS 原生：token 归零 ⇒ `_layout` 换成 EntryGate；`serverStored:false` ⇒ 门户目录（门户票另存，不用重新 OAuth）；
 *  · web：由 App 层挂的 `spaceGoneHandler` 决定去处（跳门户目录；旧版 iPad App 的网页壳里通知原生退场，母舰没有门户就留在登录页）。
 */
let spaceGoneHandler: (() => void) | null = null;
export function setSpaceGoneHandler(fn: (() => void) | null): void {
  spaceGoneHandler = fn;
}

/** 离开当前 Space：本地作废身份（`clearLocalIdentity`）+ 忘掉地址与子域会话。不打网络 —— 那台机器可能已经没了。 */
export async function leaveSpace(): Promise<void> {
  await clearLocalIdentity();
  api.setRelaySession(null);
  await storage?.del(KEYS.relaySession);
  await storage?.del(KEYS.serverUrl);
  api.setBaseUrl("");
  useAuthStore.setState({ serverUrl: "", serverStored: false, authError: null, capabilities: { internalTools: false } });
}

let spaceGoneInFlight = false;
/** relay 说这个 Space 没了：吐司一句、离开、交给平台侧决定去处。两路信号可能先后都到，只处置一次。 */
export async function markSpaceGone(): Promise<void> {
  if (spaceGoneInFlight) return;
  // AUDIT da8ed9e4 #8 · 已经离开（无票且地址已忘）就 no-op：iOS 目录里删当前 Space 的 DELETE 回执与 relay 的 4410 关闭码
  // 先后都会到，两条路都走这一个入口 ⇒ 只吐一次司、只退一次场。
  const st = useAuthStore.getState();
  if (!st.token && !st.serverStored) return;
  spaceGoneInFlight = true;
  try {
    useToastStore.getState().push({ tone: "error", text: sharedText("server.spaceDeleted") });
    await leaveSpace();
    spaceGoneHandler?.();
  } finally {
    spaceGoneInFlight = false;
  }
}

/**
 * T180 · `identity` = **身份变了**（登录 / 切账号 / 水合出 token）—— 必须换一条 socket，
 * 因为 URL 里的 token 是建连那一刻定死的，旧连接再活着也是上一个账号的。
 * 手动 Retry **不是**身份变化，它走缺省的在途守卫那条路。
 */
export function connectStudio(opts?: { identity?: boolean }): void {
  /**
   * **在途守卫 —— 本 item 的治本位**（bugfind AUDIT `1705c6b7`）。
   *
   * 症状：网络差时连点 Retry，同一 clientId 在 hub 侧被百毫秒内接受一串零帧连接。
   * 机制：每点一次就无条件新建一条 socket，而 `close()` 对一条**还在 CONNECTING** 的 socket
   * 只是本地放手 —— 已经发出去的 upgrade 请求并不会随之消失。于是 N 次点击 = N 条并发在途
   * 握手，链路一恢复它们一起兑现，每条一建立就发现自己早被弃了（0 帧、1006、寿命毫秒级）。
   * 实测对拍：边缘侧发起时刻跨 13 秒、间隔 1–2 秒（人手连点），源站侧 8 条落地挤在 112ms 内。
   *
   * 所以修的不是按钮节流（点得够快、网络够慢照样并发），而是**让"在途"成为一等状态**：
   * 链路上已经挂着一发时，再点不另起一条 —— 那一发要么落定，要么被在途看门狗
   * （`CONNECT_TIMEOUT_MS`）真正放弃后让位。
   *
   * **判据只认"真的挂在链路上"**（`hasInFlightAttempt()`），不认 `status === "connecting"`：
   * 退避等待期间 status 也是 connecting 而链路上空无一物，那时 Retry 必须照旧立刻重拨。
   */
  if (!opts?.identity && socket?.hasInFlightAttempt()) {
    // 已有一发在途：这一下点击不产生新连接。UI 状态仍刷一遍（遮罩从"已停止自动重试"翻回
    // "正在连接"），否则用户会觉得按钮没反应 —— 事实是"正在连的就是你要的那一发"。
    useConnectionStore.setState({ retryAt: null, retryExhausted: false });
    return;
  }
  if (socket) socket.close();
  /**
   * **回调一律带身份守卫**（与 `ws-client` 里那条 late-frame 守卫同族，review #2 @ `0ef2021d`）：
   * 手动 Retry / 切账号会反复调用本函数，旧 socket 被 close 之后仍可能吐出迟到的状态或排期，
   * 而那时 `socket` 已经指向新的一条。没有守卫的话，旧连接的 late `onRetry` 会把新连接刚
   * 排好的倒计时抹掉（遮罩上就是"倒计时突然消失、只剩转圈"）。
   */
  const self: StudioSocket = new StudioSocket({
    url: () => api.wsUrl(),
    onFrame: dispatchFrame,
    onStatus: (status) => {
      if (socket !== self) return;
      useConnectionStore.setState({ status, ...(status !== "open" ? { ready: false } : {}) });
      // 连接没了：同步闸作废，交给重连遮罩（否则两个理由叠着，落幕判据就有两个真值来源）
      if (status !== "open") releaseSyncGate();
    },
    onProbe: (probing) => {
      if (socket !== self) return;
      if (!probing) clearProbeGuardTimer();
      useConnectionStore.setState({ probing });
    },
    onRetry: (retryAt, retryExhausted) => {
      if (socket !== self) return;
      useConnectionStore.setState({ retryAt, retryExhausted });
    },
    onClosed: ({ code }) => {
      if (socket !== self) return;
      // 2026-09-11 · Space 被删：relay 以 SPACE_GONE_CLOSE_CODE 收掉在位的浏览器桥 ⇒ 当场退场。
      if (code === SPACE_GONE_CLOSE_CODE) {
        void markSpaceGone();
        return;
      }
      // 握手被拒 / 异常断（1006）：浏览器与 RN 都读不到 relay 回的状态码，探一发 `/api/meta` ——
      // 只有 404 + 「Space 没了」的头才退场；502（租户机掉线）/ 401 / 网络错一律照常重连。
      if (code === 1006 && useAuthStore.getState().token) {
        void api.probeSpaceGone().then((gone) => {
          if (gone && socket === self) void markSpaceGone();
        });
      }
    },
    onDiagnostic: (event) => {
      if (getClientPlatform() !== "ios") return;
      console.info("[StudioWS]", JSON.stringify(event));
    },
  });
  socket = self;
  // AppState/visibility 可能早于 token 水合与 socket 创建；建连前先灌入最近事实，onopen
  // 会带 seq 发送并等待 Hub ack。这样“尚无 socket”不再等于“状态事实不存在”。
  if (clientBackground !== null) self.setBackground(clientBackground);
  // 手动 Retry 走的就是这里：新 socket = 新预算，遮罩必须立刻从"已停止自动重试"翻回"正在连接"
  useConnectionStore.setState({ retryAt: null, retryExhausted: false, probing: false });
  clearProbeGuardTimer();
  bindVisibilityProbe();
  self.connect();
}

/**
 * 页面重新可见时主动探一次连接（2026-07-28）。
 *
 * 光靠 25s 心跳不够：标签页在后台被挂起时定时器也被节流甚至停摆，切回来的头几秒界面照旧
 * 显示 `Live`，而底下的 TCP 可能早就断了 —— 用户看到的就是"假 live 且数据不同步"。
 * 可见即探测把这个窗口压到探测超时以内。
 *
 * 只在有 `document` 的环境装（web）；RN 那侧走 AppState、且已有 T18 的重连遮罩兜着。
 * 监听装一次就够，故用模块级 guard —— `connectStudio` 会被切账号/手动 Retry 反复调用。
 */
let visibilityProbeBound = false;
function bindVisibilityProbe(): void {
  if (visibilityProbeBound) return;
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  visibilityProbeBound = true;
  // 与 RN 初始化同步同一条判据：`visible` 也不能与“从未报告”共用默认 false。
  markAppBackground(document.visibilityState !== "visible");
  let wentBackground = document.visibilityState !== "visible";
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") {
      // **进后台要说一声**：标签页被挂起时 JS 定时器会被节流甚至停摆，
      // 那 25s 的应用心跳就不再准时 —— 不声明的话服务端仍拿 75s 的尺子量它（rubric R3）。
      markAppBackground(true);
      wentBackground = true;
      return;
    }
    if (!wentBackground) return;
    wentBackground = false;
    markAppBackground(false);
    // 不再直接探测：先把遮罩盖上再探，见 markResume 的注释（Ethan 2026-07-29）
    markResume();
  });
}

export async function setServerUrl(url: string): Promise<void> {
  const previous = useAuthStore.getState().serverUrl;
  // 换地址之前清身份：存储的任一次 await 都可能让挂载中的视图刷新。
  // 不能先发布 B 的 URL、等落盘后才清 A 的票；同址重连仍保留登录。
  const changedSpace = !sameSpace(previous, url);
  if (changedSpace) await clearLocalIdentity();
  api.setRelaySession(null);
  await storage?.del(KEYS.relaySession);
  api.setBaseUrl(url);
  // 新服务器的 auth.ok 到达前不继承上一台的内部能力。
  useAuthStore.setState({
    serverUrl: url, serverStored: true, capabilities: { internalTools: false },
    ...(changedSpace ? resetSessionMeta(null) : {}),
  });
  // 5-2 · 工作机链路读数是上一台 Space 的事实：换服务器就清掉（新服务器 auth.ok 之后紧跟的 agentLink 帧再给新的），不把别人的「连不上」挂在这台头上
  useConnectionStore.setState({ agentLink: null });
  resetLibraryStores();
  await storage?.set(KEYS.serverUrl, url);
}

/** T146(review#1 F2) · 落定这个 space 的 relay 子域会话（App：进场换票时调）。 */
export async function setRelaySession(session: string | null): Promise<void> {
  api.setRelaySession(session);
  if (session) await storage?.set(KEYS.relaySession, session);
  else await storage?.del(KEYS.relaySession);
}

export async function completeLogin(token: string, user: User): Promise<void> {
  // 身份切换：上一账号的时间线缓存与在途落盘绝不能带进新身份（镜像 logoutStudio）
  resetLibraryStores();
  chatCache = new Map();
  hydratedTaskFeeds.clear(); // review#1 F2 · 换身份/换 space 后同名项目不许继承「已补水」标记
  taskSeen = new Map(); // task 已读水位同为租户数据，与 chatCache 同点清
  roomStash = new Map(); // 房间态存档同为租户数据，与 chatCache 同点清
  if (chatCachePersistTimer) {
    clearTimeout(chatCachePersistTimer);
    chatCachePersistTimer = null;
  }
  api.setToken(token);
  useAuthStore.setState({ token, user, authError: null, ...resetSessionMeta(useAuthStore.getState().meta) });
  await storage?.set(KEYS.token, token);
  await persistAccounts(upsertAccountList(useAccountsStore.getState().accounts, token, user));
  // T6 未读标记：新登录（尤其 mobile 无 reload）按 user.id 载入该账号 seen —— 否则 baseline
  // 停在 0、把历史回复全标未读（review#1 @ 3ff8e13）。**await 在 connectStudio 之前**：身份切换
  // 边界内先把 seen 落定，auth.ok/markProjectSeen 不会在半态里写错账号 key（review#3 @ 37e0f1a）。
  await hydrateProjectSeenForUser(user.id);
  connectStudio({ identity: true }); // 登录/切账号：旧连接带的是上一个账号的 token，必须换线
  void refreshMeta();
}

/** 账号级 GenkiAI 语言设定同步到服务端（dev 回复语言 / collab 多语言判定依据）。 */
export async function syncMyLang(lang: UserLang): Promise<boolean> {
  const cur = useAuthStore.getState().user;
  const token = useAuthStore.getState().token;
  if (!cur) return false;
  if (cur.lang === lang) return true;
  try {
    const user = await api.updateMyLang(lang);
    useAuthStore.setState({ user });
    if (token) await persistAccounts(upsertAccountList(useAccountsStore.getState().accounts, token, user));
    return true;
  } catch {
    return false;
  }
}

/** 修改昵称（登录后在个人处设置）。 */
export async function renameMe(name: string): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) return false;
  try {
    const user = await api.updateMe(trimmed);
    useAuthStore.setState({ user });
    useToastStore.getState().push({ tone: "success", text: sharedText("shared.renameDone", { name: user.name }) });
    return true;
  } catch (err) {
    useToastStore.getState().push({ tone: "error", text: err instanceof Error ? err.message : sharedText("shared.renameFailed") });
    return false;
  }
}

/** 第三轮安全 M2 · **登出前**要在会话仍然有效时跑完的异步清理（目前只有：把本设备的 APNs
 *  device token 从当前账号名下注销）。平台侧（iOS 推送钩子）挂进来；shared 自己够不着设备 token，
 *  又必须赶在 `clearLocalIdentity()` 把 token 清空、`api.logout()` 把服务端会话作废**之前**发出 DELETE，
 *  否则这台设备登出后仍挂在该账号名下继续收推送，同机换账号登录还会把这条登记带给下一个人。 */
const preLogoutHooks = new Set<() => Promise<void> | void>();
export function registerPreLogoutHook(fn: () => Promise<void> | void): () => void {
  preLogoutHooks.add(fn);
  return () => {
    preLogoutHooks.delete(fn);
  };
}
async function runPreLogoutHooks(): Promise<void> {
  for (const fn of [...preLogoutHooks]) {
    try {
      await fn();
    } catch {
      /* 某个钩子失败（离线 / 权限）不拦截登出：本地身份照常作废 */
    }
  }
}

export async function logoutStudio(): Promise<void> {
  await runPreLogoutHooks(); // M2 · token 还在、会话还活着时先把本机推送登记注销
  try {
    await api.logout();
  } catch {
    /* 网络失败也照常本地登出 */
  }
  await api.relayLogout(); // A3a-4 · 网页经 relay：子域会话一起作废，否则下次打开凭它自动登回来
  await clearLocalIdentity();
}

/**
 * **本地作废当前身份**（不打网络）——登出与换 space 共用的那一半。
 *
 * 换 Space 在更改 API 地址之前调用。只清本地身份，不依赖旧服务器可达；
 * 内存中的 token / 连接 / 项目必须在任何存储 await 之前失效。
 */
async function clearLocalIdentity(): Promise<void> {
  socket?.close();
  socket = null;
  api.setToken(null);
  clearVoiceOutbox(); // T244 review#1 · 通话出箱是本人的转写，换身份即清
  // AUDIT e643a641 #1：上传队列 / Ask 草稿都是模块级状态，iOS 不重载模块 —— 不清就把上一个身份的行（payload、失败行的重试 driver、
  // 在飞 XHR）与半句草稿带给下一个身份；同一台设备换人登录打开同一个 projectId 就撞上（主站 genkiai-main 这类固定 id 最容易）
  resetUploads();
  resetAskDrafts();

  chatCache = new Map();
  hydratedTaskFeeds.clear(); // review#1 F2 · 换身份/换 space 后同名项目不许继承「已补水」标记
  taskSeen = new Map(); // task 已读水位同为租户数据，与 chatCache 同点清
  roomStash = new Map(); // 房间态存档同为租户数据，与 chatCache 同点清
  if (chatCachePersistTimer) {
    clearTimeout(chatCachePersistTimer);
    chatCachePersistTimer = null;
  }
  // T6：清未读追踪身份 + bump 请求序号作废在途 hydrate（防登出后旧 hydrate 落定别人状态），
  // 下次登录（任何账号）按 user.id 重新载入其 seen
  projectSeenUserId = null;
  projectSeenReqId = null;
  projectSeenReq++;
  useProjectSeenStore.setState({ baseline: 0, seen: {} });
  useAuthStore.setState({ token: null, user: null, ...resetSessionMeta(useAuthStore.getState().meta) });
  clearSyncGateTimer();
  clearProbeGuardTimer();
  useConnectionStore.setState({ status: "idle", ready: false, retryAt: null, retryExhausted: false, probing: false, syncPending: false, resumeGuardUntil: 0 });
  settleNotificationNav(false);
  useProjectsStore.setState({ projects: [], activeId: null, hydrated: false });
  useStaffStore.setState({ staffs: [], hydrated: false });
  usePluginsStore.setState({ plugins: {} });
  // 登出即无可见房间：角标归零（下一个账号的 auth.ok 再给出它自己的数）
  useAskBadgeStore.setState({ badge: 0 });
  useActiveProjectStore.setState({ projectId: null, loading: false, ...emptyProjectState() });
  resetLibraryStores(); // T166 review#1 [2]：库树/技能清单是租户数据，登出即清（防跨身份残留）
  // review#1 (2026-09-07 [3])：交接导航态是一次性事件，换身份不许残留——否则下一个账号登录时 rail 的 seq 订阅会把
  // 上一个账号的 handoff 当成新事件回放，被硬切到一个看不见的项目 / Work 席。
  useHandoffStore.setState({ seq: 0, projectId: null, staffId: null });
  await storage?.del(KEYS.token);
  await storage?.del(KEYS.uiCache);
  await storage?.del(KEYS.chatCache);
}

/** T169 review#1 [0] · 平台侧还有**自己的** Library 本地态（iOS 的选中上传落点就住在
 *  mobile 的模块级 store 里，shared 够不着），它同样是租户数据。挂进来即可 ——
 *  登出 / 新登录 / 换服务器三处租户边界**都已经汇流到 `resetLibraryStores()`**，
 *  挂在这一个汇流点上就不必在每处边界重新点一遍名（漏点一处就是一次跨租户残留）。 */
const libraryResetHooks = new Set<() => void>();
export function registerLibraryResetHook(fn: () => void): () => void {
  libraryResetHooks.add(fn);
  return () => {
    libraryResetHooks.delete(fn);
  };
}

/** T166 review#1 [2] · Library 两张缓存（skills/mcp 清单 + 知识库树）是**租户侧数据**：
 *  登出 / 新登录 / 换服务器都必须清 —— refresh 失败会"保持上一份"，不清的话上一个
 *  租户的文件名与目录结构会一直挂在下一个身份的侧栏里。 */
export function resetLibraryStores(): void {
  libraryEpoch += 1; // 在途的 Library / 共享域响应从此作废（见 libraryEpoch）
  useFileViewerStore.setState({ files: [], active: null });
  useLibraryStore.setState({ skill: [], mcp: [], loaded: { skill: false, mcp: false }, error: null });
  useLibraryFolderStore.setState({ tree: null, loaded: false, error: null });
  // 2026-09-17 · 共享域列表与各域的树同为租户数据，同点清
  useDomainsStore.setState({ domains: [] });
  useDomainFolderStore.setState({ trees: {}, loaded: {}, errors: {} });
  for (const fn of libraryResetHooks) fn();
}

// ─── actions（视图层唯一入口） ───────────────────────────────────────────────

function send(frame: C2S): boolean {
  const ok = socket?.send(frame) ?? false;
  if (!ok) useToastStore.getState().push({ tone: "error", text: sharedText("shared.disconnected") });
  return ok;
}

// ─── T244 · 语音通话的 WS 通道（voice.tool / voice.turn 出站；voice.tool.result / voice.turn.ack 入站） ───
// 不走 `send()` 的断线吐司：断线时通话控制器自己按 ws_lost 收尾并在通话面说明，不再叠一条吐司。
const voiceFrameListeners = new Set<(frame: S2C) => void>();

/** 发通话帧（工具中转 / 轮末转写 / usage 上报）；WS 不在 ⇒ false（控制器据此 ws_lost 收尾）。 */
export function sendVoiceFrame(frame: Extract<C2S, { t: "voice.tool" | "voice.turn" | "voice.usage" }>): boolean {
  return socket?.send(frame) ?? false;
}

/** A reporter belongs to the identity at controller creation, including its final usage. */
export function createVoiceUsageReporter(): (frame: VoiceUsageFrame) => void {
  return voiceUsageOutbox.createReporter();
}

function currentVoiceUsageIdentity(): string | null {
  const { token, user, serverUrl } = useAuthStore.getState();
  return token && user ? JSON.stringify([serverUrl, user.id]) : null;
}

let authenticatedVoiceUsageIdentity: string | null = null;
const voiceUsageOutbox = new VoiceUsageOutbox({
  isReady: () => {
    const state = useConnectionStore.getState();
    const identity = currentVoiceUsageIdentity();
    return !!identity && identity === authenticatedVoiceUsageIdentity && state.status === "open" && state.ready
      && useAuthStore.getState().capabilities.voiceUsageReceipts === true;
  },
  send: sendVoiceFrame,
  onExpired: ({ staffId, callId, usageId }) => {
    console.warn("[VoiceUsageOutbox] Usage remained unacknowledged for 7 days; automatic retry stopped.", { staffId, callId, usageId });
  },
});
voiceUsageOutbox.setIdentity(currentVoiceUsageIdentity());
useAuthStore.subscribe(() => {
  if (voiceUsageOutbox.setIdentity(currentVoiceUsageIdentity())) authenticatedVoiceUsageIdentity = null;
});

/** Read-only probe of outstanding response/final usage, including ended calls. */
export function voiceUsageOutboxSize(): number { return voiceUsageOutbox.size; }

/**
 * `voice.turn` 出箱（grade#1 R4）：通话中 Studio WS 断了、HTTP 兜底也不通（真断网）时，已产生的转写整帧暂存在这里，
 * 下一次 auth.ok（重连 / 重登）后按序补送——落房 + append 只是晚到，不丢。进程内存态：App 被杀则随之丢（可接受的边界）。
 */
const voiceOutbox: Array<Extract<C2S, { t: "voice.turn" }>> = [];

export function queueVoiceTurn(frame: Extract<C2S, { t: "voice.turn" }>): void {
  voiceOutbox.push(frame);
}

export function voiceOutboxSize(): number {
  return voiceOutbox.length;
}

/** 出箱队首（只读副本；探针 / 调试看"排着的是哪一轮"）。 */
export function voiceOutboxPeek(): Extract<C2S, { t: "voice.turn" }> | null {
  return voiceOutbox.length > 0 ? { ...voiceOutbox[0]! } : null;
}

/**
 * 按序补送出箱（auth.ok 后调）。**发出去不等于收到**（review#1 major）：帧留在箱里，等服务端的 `voice.turn.ack`（按 turnId）才删——
 * 送出后断线的那条下次重连再送，服务端按 (staffId, turnId) 去重，不会落两次。返回这次送出的条数。
 */
export function flushVoiceOutbox(): number {
  let sent = 0;
  for (const frame of voiceOutbox) {
    if (!(socket?.send(frame) ?? false)) break;
    sent++;
  }
  return sent;
}

/** `voice.turn.ack` 到 ⇒ 正向删除；ok:false（非主人 / 席位已删）也删——留着永远送不成。 */
function ackVoiceOutbox(turnId: string | undefined): void {
  if (!turnId) return;
  const i = voiceOutbox.findIndex((f) => f.turnId === turnId);
  if (i >= 0) voiceOutbox.splice(i, 1);
}

/** 换身份 / 登出：出箱是这个人的转写，不许带到下一位登录者的连接上（服务端也会按主人拒，但不该发）。 */
export function clearVoiceOutbox(): void {
  voiceOutbox.length = 0;
}

/** 订阅通话回帧（voice.tool.result / voice.turn.ack / voice.budget）；返回退订。 */
export function onVoiceFrame(fn: (frame: S2C) => void): () => void {
  voiceFrameListeners.add(fn);
  return () => {
    voiceFrameListeners.delete(fn);
  };
}

export function setActiveProject(projectId: string, opts?: { force?: boolean }): void {
  const { activeId } = useProjectsStore.getState();
  if (activeId === projectId && !opts?.force) return;
  // 席位房此前跟随着的项目（换房前取；换完房按新活跃态重算，两者不同才退订，见函数尾）
  const prevFollowed = followedProjectId(useActiveProjectStore.getState());
  // T6 未读标记：打开即已读——离开正在看的项目标记它「读到此刻」（消其间到达的回复），
  // 并标记刚打开的项目（消打开前的历史回复）。当前项目本就被 projectIsUnread 排除。
  if (activeId && activeId !== projectId) {
    sendRoomFrame({ t: "unsub", projectId: activeId });
    markProjectSeen(activeId);
  }
  markProjectSeen(projectId);
  useProjectsStore.setState({ activeId: projectId });
  // 化繁为简 P0（2026-08-25）：ChatView 是全局单例、切房间不重置——停在 Preview 再进 staff
  // 房间时首帧会渲染 Preview 分支（staff 房间根本没有那个页签，还会对 `staff:<id>` 发预览
  // 探测）。切进 staff 房间强制回 Chat；普通项目之间的视图延续保持原状（有意的跨项目粘性）。
  if (parseStaffRoom(projectId) && useChatViewStore.getState().view !== "chat") setChatView("chat");
  // 只有真正换项目才清屏进 loading。重连（后台返回 / auth.ok force 重订阅）保留现有画面，
  // snapshot 到达后整体无感覆盖 —— 否则每次回前台都会闪一下空屏。
  // 换项目时时间线先用本地缓存尾部画上（没有缓存才露加载动画）。
  if (useActiveProjectStore.getState().projectId !== projectId) {
    // 八调八批：切进席位房间时 Status 保留集不清（快照到达后 applySnapshot 同样保留）。
    // 八调九批（用户定位）：缓存回灌**只画尾部一小截**——本地缓存里攒着很长的对话时，
    // 切换瞬间把整份（≤50 条）灌进 store 是那口卡顿的来源之一；首屏只需要一屏出头，
    // 快照到达后 chat 房自然带满自己的 120 条（服务端按房各取尾窗，task 房刷屏不挤占），往上翻由 MessageList 的 cap/网络翻页接管。
    const prev = useActiveProjectStore.getState();
    stashRoomState(prev);
    // 刚离开的房间没有 Status 保留集可言（活跃位是空的：parkActiveRoom / clearActiveProject 之后）⇒ 不用空桩盖存档，
    // 席位房存档里那份（含 statusProjectId）原样回来，跟随订阅随之重建（2026-09-12）。
    // 定时两格不沿用（`withoutCron`）：席位房自己的 cronJobs 在存档里 / 随本房快照来，刚离开的项目那份不该先闪一下
    const keepStatus = parseStaffRoom(projectId) && prev.statusProjectId ? withoutCron(preservedStatusSlice(prev)) : null;
    const stash = roomStash.get(projectId);
    if (stash) {
      // 换房不清屏（见 roomStash 头注）：回到本会话来过的房间，整组恢复上次离开时的
      // 画面，loading 沿用存档值（存档时快照还没到就继续等）。Status 保留集仍以刚离开
      // 的房间为准盖在存档上——席位房存档里那份是上上次的，不是最新。
      useActiveProjectStore.setState({ projectId, ...stash, ...(keepStatus ?? {}) });
    } else {
      useActiveProjectStore.setState({ projectId, loading: true, ...emptyProjectState(), ...(keepStatus ?? {}), messages: cachedMessagesOf(projectId).slice(-CHAT_CACHE_PAINT) });
    }
  }
  void storage?.set(KEYS.activeProject, projectId);
  sendRoomFrame({ t: "sub", projectId });
  // 2026-09-12 · 席位房对上一个项目的**跟随订阅**（Ethan：bug/feature 在 assistant 里也沿用之前的 project、还能点）：
  // 进席位房 ⇒ 对 Status 保留集所属的项目发 `sub follow:true`（重连的 force 重订阅同样走到这里，跟随随之重建）；
  // 离开席位房去别的项目 ⇒ 退掉旧跟随（去的正是那个项目时上面那条普通 sub 已覆盖它，服务端把跟随位换回普通订阅）；
  // 席位房之间互切跟随对象不变，不多发。
  const nextFollowed = followedProjectId(useActiveProjectStore.getState());
  if (prevFollowed && prevFollowed !== nextFollowed && prevFollowed !== projectId) unfollowProject(prevFollowed);
  if (nextFollowed && (nextFollowed !== prevFollowed || opts?.force)) followProject(nextFollowed);
}

// ─── 通知深链导航意图（bugfind @ ca2a8e8）──────────────────────────────────
// 通知点击的目标项目此前只是普通 setActiveProject 写入 → 被 team 过滤清除（applyProjectList）、
// 被冷启动持久化恢复 / auth.ok 竞态覆盖。改建模为「一等待兑现意图」：projects 列表一到就
// 最高优先级兑现（必要时切到能看见目标的 team），压过 auth.ok 持久化恢复与 team 过滤清除。
let pendingNav: string | null = null;
let pendingNavResult: ((accepted: boolean) => void) | undefined;

function settleNotificationNav(accepted: boolean): void {
  const result = pendingNavResult;
  pendingNav = null;
  pendingNavResult = undefined;
  result?.(accepted);
}

/** View callers receive the same resolution as the room intent, including late hydration. */
export function requestNotificationNav(projectId: string, onResolved?: (accepted: boolean) => void): void {
  if (!projectId) return;
  settleNotificationNav(false);
  pendingNav = projectId;
  pendingNavResult = onResolved;
  consumeNav();
}

/** 兑现待处理意图：目标在列表可达就切到含它的具体 team（否则 applyProjectList 的 team
 *  过滤会清掉它）+ force 选中并清意图；列表/teams 未解析 → 保持 pending（auth.ok / proj /
 *  teams 帧到达再试）；目标不可访问（无权限）→ 放弃意图回落常规。返回是否已兑现。 */
function consumeNav(): boolean {
  const targetId = pendingNav;
  if (!targetId) return false;
  // 席位房键 staff:<id>（2026-09-06 review#1 补漏：席位回复推送点开要进席位房）：目标永远不在 projects 里，
  // 按 staffs 帧对账 —— staffs 未到保持 pending（auth.ok / staff 帧到达再试）；席位不在本人可见集
  // （别人的 Aide / 已删）⇒ 放弃意图回落常规。席位房不参与 team 过滤，直接 force 选中。
  const staffId = parseStaffRoom(targetId);
  if (staffId) {
    const { staffs, hydrated } = useStaffStore.getState();
    if (!hydrated && staffs.length === 0) return false;
    if (!staffs.some((s) => s.id === staffId)) { settleNotificationNav(false); return false; }
    setActiveProject(targetId, { force: true });
    settleNotificationNav(true);
    return true;
  }
  const { projects, hydrated } = useProjectsStore.getState();
  if (!hydrated && projects.length === 0) return false; // 列表未到，保持 pending
  const target = projects.find((p) => p.id === targetId);
  if (!target) {
    settleNotificationNav(false); // 列表已到但目标不在可访问集 → 放弃，回落常规恢复
    return false;
  }
  const { teams, activeTeamId } = useTeamsStore.getState();
  if (teams.length === 0) return false; // teams 未解析 → 保持 pending（review#1 major @ c2cfcd5）：
  // 此时 activeTeamId 多为 null，filterProjectsByTeam(_, null) 把一切当"可见"会误放行，
  // 清掉意图后 auth.ok 选默认 team + proj 过滤会再把目标清掉——等 teams 权威解析再兑现。
  // 只有在「具体（非 null）team 上下文」下目标已可见才免切；null/不可见一律切到含目标的具体 team。
  const visibleUnderConcreteTeam =
    activeTeamId !== null && filterProjectsByTeam(projects, activeTeamId).some((p) => p.id === target.id);
  if (!visibleUnderConcreteTeam) {
    // admin 看全部；否则目标所属的用户 team。直接写 activeTeamId 而非 setActiveTeam
    // （后者会 clearActiveProject，正是要避免的）。找不到任何含目标的 team → 保持 pending，
    // 绝不回落成 activeTeamId=null（那会重蹈 null-全可见的覆辙）。
    const team = teams.find((t) => t.isAdmin) ?? teams.find((t) => target.teamIds.includes(t.id));
    if (!team) return false;
    useTeamsStore.setState({ activeTeamId: team.id });
    void storage?.set(KEYS.activeTeam, team.id);
  }
  setActiveProject(target.id, { force: true });
  settleNotificationNav(true);
  return true;
}

export function clearActiveProject(): void {
  clearActiveProjectState(useProjectsStore.getState().activeId);
  persistUiCache();
}

/** 2026-09-12（Ethan：首启没选项目、Asst 选人后切 Work，Work 画的是 Asst 的对话）· Easy 双席的 Work 席没有可回的项目房时，
 *  把席位房从活跃位上**让开**：退订 + 存档（回 Assistant 席 `setActiveProject` 原样恢复画面，不清屏）、两只 store 的活跃房清空
 *  ⇒ Work 露 TabScreen 的「No project selected」空态。与 `clearActiveProject` 的差别：房间仍可见、`roomStash` 保留、不动项目列表缓存；
 *  席位房的记忆（mobile `lastRooms().staff`）由订阅回调早已记下，这里只清活跃位。活跃房已空 ⇒ 空转。 */
export function parkActiveRoom(): void {
  const { activeId } = useProjectsStore.getState();
  if (!activeId) return;
  // 席位房让开 = 活跃态整组清空，它跟随着的项目一并退订（回席位房时 setActiveProject 会重新跟随）
  const followed = followedProjectId(useActiveProjectStore.getState());
  if (followed && followed !== activeId) unfollowProject(followed);
  sendRoomFrame({ t: "unsub", projectId: activeId });
  markProjectSeen(activeId);
  stashRoomState(useActiveProjectStore.getState());
  useProjectsStore.setState({ activeId: null });
  useActiveProjectStore.setState({ projectId: null, loading: false, ...emptyProjectState() });
  void storage?.del(KEYS.activeProject);
}

export function removeProjectLocal(projectId: string): void {
  useProjectsStore.setState((s) => ({ projects: s.projects.filter((p) => p.id !== projectId) }));
  if (chatCache.delete(projectId)) scheduleChatCacheFlush();
  clearActiveProject();
}

let clientSeq = 1;
/** 发一条 Chat 消息（即发即存；project chat 的每条消息服务端都发给 AI）。 */
/** T350 · 行内回复的结果：`ok` = 服务端收下了（已落任务房，或进了持有队列）。`code` 在失败时说明原因（`offline` / `timeout` 是本端给的）。 */
export interface TaskReplyResult {
  ok: boolean;
  code?: string;
  message?: string;
}
/** 等 `task.reply.ack` 的上限。到点按没送到算：草稿留着，人可以再发一次。 */
export const TASK_REPLY_ACK_TIMEOUT_MS = 20_000;
const taskReplyWaiters = new Map<string, (result: TaskReplyResult) => void>();

/**
 * T350 · 对任务 Logs 里一轮定时任务的那一行回复（`row` = 那一行的消息 id）。只发文字。
 * 服务端每一条都回 `task.reply.ack`：收到 `ok:true` 才算发出去了（调用方据此清草稿、关输入层）。
 * 回复本身经 `msg` 帧（或持有队列的 `chatPending` 帧）回来，这里不插乐观气泡。
 */
export function sendTaskReply(projectId: string, row: string, text: string): Promise<TaskReplyResult> {
  const body = text.trim();
  if (!projectId || !row || !body) return Promise.resolve({ ok: false, code: "task_reply_empty" });
  const clientId = `tr${Date.now().toString(36)}-${clientSeq++}`;
  return new Promise((resolve) => {
    if (!send({ t: "task.reply", projectId, row, text: body, clientId })) return resolve({ ok: false, code: "offline" });
    const timer = setTimeout(() => {
      if (taskReplyWaiters.delete(clientId)) resolve({ ok: false, code: "timeout" });
    }, TASK_REPLY_ACK_TIMEOUT_MS);
    taskReplyWaiters.set(clientId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

/** T351 · 「按本屏重画」的结果：`ok` = 已经开画（新块随后以 `msg` 帧到）。`offline` / `timeout` 是本端给的。 */
export interface PanelRedrawResult {
  ok: boolean;
  code?: string;
  message?: string;
}
/** 等 `panel.redraw.ack` 的上限。到点按没回执算，按钮重新可点。 */
export const PANEL_REDRAW_ACK_TIMEOUT_MS = 20_000;
const panelRedrawWaiters = new Map<string, Set<(result: PanelRedrawResult) => void>>();
function panelRedrawKey(projectId: string, id: string): string {
  return `${projectId}\u0000${id}`;
}

/**
 * T351 · HTML 面板标题栏上的「按本屏重画」。`projectId` 是房间键（项目房或 `staff:<id>`）。
 * 回执没有 clientId：同一房间同一面板的几次请求共用一次回执。
 */
export function sendPanelRedraw(projectId: string, id: string): Promise<PanelRedrawResult> {
  if (!projectId || !id) return Promise.resolve({ ok: false, code: "panel_bad_id" });
  const key = panelRedrawKey(projectId, id);
  return new Promise((resolve) => {
    if (!send({ t: "panel.redraw", projectId, id })) return resolve({ ok: false, code: "offline" });
    let waiters = panelRedrawWaiters.get(key);
    if (!waiters) panelRedrawWaiters.set(key, (waiters = new Set()));
    const waiter = (result: PanelRedrawResult): void => {
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      const set = panelRedrawWaiters.get(key);
      if (!set?.delete(waiter)) return;
      if (set.size === 0) panelRedrawWaiters.delete(key);
      resolve({ ok: false, code: "timeout" });
    }, PANEL_REDRAW_ACK_TIMEOUT_MS);
    waiters.add(waiter);
  });
}

/** T351 · Teams 参会开始 / 离开的结果：`ok` = 服务端收下了（状态随后走 `meetbot` 帧）。`offline` / `timeout` 是本端给的。 */
export interface MeetBotResult {
  ok: boolean;
  code?: string;
  message?: string;
}
/** 等 `meetbot.ack` 的上限。到点按没回执算，按钮重新可点。 */
export const MEETBOT_ACK_TIMEOUT_MS = 20_000;
const meetBotWaiters = new Map<string, Set<(result: MeetBotResult) => void>>();
function meetBotKey(projectId: string, action: "start" | "stop"): string {
  return `${projectId}\u0000${action}`;
}

function sendMeetBotFrame(projectId: string, action: "start" | "stop", frame: C2S): Promise<MeetBotResult> {
  const key = meetBotKey(projectId, action);
  return new Promise((resolve) => {
    if (!send(frame)) return resolve({ ok: false, code: "offline" });
    let waiters = meetBotWaiters.get(key);
    if (!waiters) meetBotWaiters.set(key, (waiters = new Set()));
    const waiter = (result: MeetBotResult): void => {
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      const set = meetBotWaiters.get(key);
      if (!set?.delete(waiter)) return;
      if (set.size === 0) meetBotWaiters.delete(key);
      resolve({ ok: false, code: "timeout" });
    }, MEETBOT_ACK_TIMEOUT_MS);
    waiters.add(waiter);
  });
}

/** `startMeetBot` 的选项。只在服务端认它们时给（项目列表里的 `meetbotRoles`）。 */
export interface MeetBotStartOptions {
  role?: MeetBotRole;
  voice?: string;
  /** 会前交代。只有「为我发声」带。 */
  brief?: string;
}

/** T351 · 让机器人进一场 Teams 会议。只在项目房（不是 `staff:<id>`）。链接、角色、音色由服务端再认一遍。 */
export function startMeetBot(projectId: string, url: string, options: MeetBotStartOptions = {}): Promise<MeetBotResult> {
  const link = url.trim();
  if (!projectId || parseStaffRoom(projectId) || !link) return Promise.resolve({ ok: false, code: "meetbot_bad_request" });
  const brief = options.role === "delegate" ? meetBotBrief(options.brief) : "";
  return sendMeetBotFrame(projectId, "start", {
    t: "meetbot.start",
    projectId,
    url: link,
    ...(options.role ? { role: options.role } : {}),
    ...(options.voice ? { voice: options.voice } : {}),
    ...(brief ? { brief } : {}),
  });
}

/** T351 · 让机器人离开这个项目正在进行的那一场。 */
export function stopMeetBot(projectId: string): Promise<MeetBotResult> {
  if (!projectId || parseStaffRoom(projectId)) return Promise.resolve({ ok: false, code: "meetbot_bad_request" });
  return sendMeetBotFrame(projectId, "stop", { t: "meetbot.stop", projectId });
}

/**
 * 发一条 chat 消息。**返回是否真的发出去了** —— 调用方据此决定要不要清空输入区
 * （review #3 @ `90a7eac`）：此前这里是 `void`，`ok` 明明拿到了却不告诉外面，于是断线时
 * 按 Enter → 帧没发出去（只弹一条 toast）、草稿却被无条件清空**连同 sessionStorage 条目**，
 * 用户辛苦打的内容凭空消失。返回值口径是"帧已交给 socket"，不是"服务端已收到" ——
 * 后者本地判不了，但"发不出去"是唯一会丢内容的本地可判失败，够用。
 */
export function sendChat(text: string, attachments?: AttachmentRef[]): boolean {
  const projectId = useActiveProjectStore.getState().projectId;
  const user = useAuthStore.getState().user;
  if (!projectId || !user || (!text.trim() && !attachments?.length)) return false;
  // **全员直达**（2026-08-28 Meng 拍板，接替 T115 的客户端补 @）：路由保证整个搬进了
  // 服务端 —— project chat 的每一条人类消息服务端都发给 AI，客户端不再改写正文。
  // 落库原文 = 用户手打原文；@GenkiAI 字面量不再有路由含义（历史消息渲染剥前缀照旧）。
  // **已知并接受的后果**：project chat 里人与人的对话无法不惊动 AI（Ethan 明示不留
  // 逃生口）——任何人说的任何一句都会起一轮。
  const clientId = `c${Date.now().toString(36)}-${clientSeq++}`;
  // 双房定型（2026-09-01）：人声恒落主对话（服务端也只认 chat），不再带 room
  const room = undefined;
  const ok = send({ t: "chat.send", projectId, text, attachments, clientId });
  // 静默持有预测：引擎路由的 @ 且引擎腾不出手（轮进行中/暂停/已排队/已有持有）
  // → 服务端会收进持有队列而非时间线，乐观气泡就不插了（否则闪现一下又被
  // chatPending 帧撤走）。预测错了也无害：msg 帧回来照常上屏（无乐观条可撞）。
  const st = useActiveProjectStore.getState();
  // 2026-08-26 · staff 房也有持有语义了（服务端与项目聊天同一个 HeldQueue）：席位轮在跑
  // （aiTyping）或已有排队时，这条会进持有队列而不是时间线 —— 乐观气泡同样不插，
  // 否则闪现一下又被 chatPending 帧撤走、物化时再重影一次。
  const willHold = parseStaffRoom(projectId)
    ? (st.aiTyping || st.chatPending.queued || (st.chatPending.held?.length ?? 0) > 0)
    // 全员直达：非 staff 房间每条消息都路由 AI，持有预测不再看 @ ——
    // B8（2026-08-01）：**不再排除 maintain** —— 助手路径也静默持有了（此前这里的
    // `phase !== "maintain"` 与服务端"助手从不持有"是一对；服务端改了，这条跟着改，
    // 否则主项目每条被持有的消息都会先闪一个乐观气泡再被 chatPending 帧撤走）
    // turn.queued：有轮已接单在等引擎道（drain 在场）——服务端 canStartNow 必假、这条必被
    // 持有。漏判的代价比误判大：误判只是晚一个 msg 帧上屏，漏判会留一条永不被回声替换的
    // 乐观气泡、等物化时变成重影（bugfind #1 顺手收口）
    : (st.turn.activity !== "idle" ||
      st.turn.queued === true ||
      // aiTyping：助手在答 —— 助手路径唯一的忙信号。2026-09-26 起 debounce 那一格服务端**不再持有**（落时间线、
      // 并进到点那一轮），这里仍按忙预测只是保守：误判只是晚一个 msg 帧上屏，不必为它多接一路状态
      st.aiTyping ||
      st.chatPending.queued ||
      (st.chatPending.held?.length ?? 0) > 0);
  if (ok && !willHold) {
    // 乐观插入；服务端回声按 clientId 替换
    addMessage({
      id: `local-${clientId}`,
      projectId,
      authorId: user.id,
      authorName: user.name,
      authorAvatar: user.avatarUrl,
      kind: "text",
      text,
      meta: { clientId, attachments, local: true },
      createdAt: Date.now(),
      ...(room ? { room } : {}),
    });
  }
  return ok;
}

/** 发送位的停止键（双端 Composer）。`room` = 按下时所在的页：服务端只停这一页上的轮（引擎道的轮按 turn 帧的页、对话席的轮按它的输出页），
 *  不带 ⇒ 老行为（两边都停）。 */
export function interruptTurn(room?: string): void {
  const projectId = useActiveProjectStore.getState().projectId;
  if (projectId) send({ t: "chat.interrupt", projectId, ...(room ? { room } : {}) });
}

// ─── 任务面（双房定型 2026-09-01；多 tab 动作已随账本退役） ─────────────────────

/** 打开任务弹层时清 task 房的未读微光（弹层可见 = 已读），并推进持久已读水位
 *  （audit#1 [2]：快照按水位推导未读，水位只在这里前进）。 */
export function clearTaskUnread(): void {
  const s = useActiveProjectStore.getState();
  if (s.projectId) {
    taskSeen.set(s.projectId, Date.now());
    persistTaskSeen();
  }
  if (!s.unreadRooms.has(TASK_ROOM)) return;
  const unread = new Set(s.unreadRooms);
  unread.delete(TASK_ROOM);
  useActiveProjectStore.setState({ unreadRooms: unread });
}


/** GenkiAI 的活动此刻归属这一页吗（三点占位/typing 条按页渲染的唯一判据，双端共用）：
 *  对话席看 aiTypingRoom、引擎席看 turn.room（含排队灯）。缺省 room = 默认页——
 *  老服务端全部活动落默认页，单页世界行为与改动前一致。 */
/** 对话席此刻在这一页出活吗（2026-10-26，Ethan 报：定时任务占道时只读降级的聊天轮在跑，发送键没变停止键）：降级的聊天轮不占引擎道、
 *  服务端不发它的 turn 帧，它唯一的忙态信号就是带页的 aiTyping。发送位的忙态与停止键的分派都要认它（双端 Composer 共用）；缺省页同 aiActiveInRoom。 */
export function chatSeatActiveInRoom(s: Pick<ActiveProjectState, "aiTyping" | "aiTypingRoom">, room: string): boolean {
  return s.aiTyping && (s.aiTypingRoom ?? DEFAULT_CHAT_ROOM) === room;
}

export function aiActiveInRoom(s: Pick<ActiveProjectState, "turn" | "aiTyping" | "aiTypingRoom">, room: string): boolean {
  if (chatSeatActiveInRoom(s, room)) return true;
  if (engineBusyOrQueued(s.turn) && (s.turn.room ?? DEFAULT_CHAT_ROOM) === room) return true;
  return false;
}

/** 任务钮「在跑」蓝灯的判据（web `ChatWorkspaceHeader` 与 iOS `TaskClockButton` 同源）。项目房按 `taskRunning`（types.ts）：
 *  Auto-Run 在跑 / cron 在跑 / 任务房里有一轮引擎轮在途（第三支 2026-09-18 Ethan 报：Diff 点 Review 之后任务钮不亮）。
 *  服务端 compact 轮的 turn 帧不带房（`project-session.ts setTurn`），所以 Free up memory 不会误亮这盏灯。
 *  席位房（`staff:<id>`，review#2 @ 878ac0d8 补漏）**只看 ②**：它的 `run` 是跟随项目沿用来的（别人项目的 Auto-Run 不该点亮席位房的钟），
 *  它没有任务房（③ 永远假）；`cronRunning` 由席位房自己的快照 / cron 帧喂（服务端 `StaffManager.cronRunningJobIds`）。 */
export function taskLive(s: Pick<ActiveProjectState, "projectId" | "run" | "cronRunning" | "turn">): boolean {
  // review#2 @ 878ac0d8 补漏 · 席位房（staff:<id>）：`run` 是跟随项目沿用的 Status 保留集（那是别人项目的 Auto-Run）、`turn` 是本房 chat 轮（席位房没有任务房），
  // 都不是本房的任务 ⇒ 只看本房自己的 `cronRunning`（席位房快照 / cron 帧单独取本房的，见 cronSlice；服务端由 StaffManager.cronRunningJobIds 喂）。
  if (s.projectId && parseStaffRoom(s.projectId)) return s.cronRunning.length > 0;
  return taskRunning({ runState: s.run.state, cronRunning: s.cronRunning.length, turnActivity: s.turn.activity, turnRoom: s.turn.room });
}

/** 发送位「停止」形态按页判（双端 Composer 共用；2026-08-30 Meng：别页在跑时本页不许亮
 *  停止键——那颗点下去打断的是别页的轮）。判据与原全局版同一条（activity !== "idle"，
 *  含 waiting_user：挂卡期急停语义保留），只加 room 收窄；对话席占道时 turn.room 已是
 *  它的页（setTurn 咽喉），缺省 room = 默认页——老服务端单页世界行为与从前逐格一致。 */
export function turnActiveInRoom(turn: ActiveProjectState["turn"], room: string): boolean {
  return turn.activity !== "idle" && (turn.room ?? DEFAULT_CHAT_ROOM) === room;
}

/** Auto-Run 此刻在这一页干活吗（发送位忙态的第二半边，双端 Composer 共用）。
 *  2026-09-01 Meng 报：run 的宿主闸窗口（reviewer 独立管线，最长 45 分钟）里
 *  引擎轮是 idle 的，发送位只看 turn 就会回常规态——明明 run 还在这一页持续输出。
 *  判据：run 活跃（running/stopping）且服务端盖了 `room`（peekTaskRoom 只探不建）。
 *  **room 缺席不兜底默认页**：探不出落页（全部页已接手）或老服务端没有这一格时，
 *  宁可不亮也不把忙态钉在可能错误的页上（与 T179 tier 徽章"宁缺勿猜"同姿态）。 */
export function runActiveInRoom(rs: Pick<RunState, "state" | "room">, room: string): boolean {
  return (rs.state === "running" || rs.state === "stopping") && rs.room !== undefined && rs.room === room;
}

// ─── 「GenkiAI 在为这个项目干活」判定（三点动画 / typing 条唯一事实源） ──────

/** 引擎道**正在跑一轮**的活动态（不含 waiting_user —— 那一支各视图另有语义：
 *  出了 ask 卡就不该再挂三点）。 */
const ENGINE_RUNNING_ACTIVITIES = new Set<TurnActivity>(["thinking", "responding", "tool"]);

/**
 * 引擎道**在忙或已接单在等锁** —— web MessageList / web TypingStrip / mobile MessageList
 * 三处三点动画共用这一个判据（此前是三份各自维护的 Set，改一处漏两处）。
 *
 * `turn.queued` 那一支是 bugfind #1（AUDIT `531d4ec2`）的治本：非 maintain 项目的 @GenkiAI
 * 与 Auto-Run 阶段都经 `runExclusive` 等引擎道，而 `activity` 最早要到 `runTurn` 才离开
 * idle —— 等锁那一整段（前一轮跑多久就是多久）此前零广播，用户看到的是"提交完什么都没
 * 发生"，直到拿到锁消息和三点一起蹦出来。
 *
 * 注意这里**不碰** `activity !== "idle"`：那个口径是"有一轮在跑"，急停按钮、引擎互斥、
 * 秒表都靠它，排队不该顶替（详见 types.ts `TurnState.queued` 注释）。
 */
export function engineBusyOrQueued(turn: Pick<TurnState, "activity" | "queued">): boolean {
  return ENGINE_RUNNING_ACTIVITIES.has(turn.activity) || turn.queued === true;
}

/**
 * **AI 车道此刻腾不出手** —— Auto-Run 的 Run 闸用（bugfind #1 (B) 治本位）。
 *
 * 与三点动画的 `engineBusyOrQueued` **刻意不同源**，两者问的不是同一个问题：
 * - `engineBusyOrQueued` 问"AI 在干活吗"——`waiting_user` 要让位给 ask 卡、`interrupting`
 *   是收尾不是干活，所以那两支不算。
 * - 这里问"引擎道被占着/即将被占吗"——`waiting_user`（ask 卡挂着、`runExclusive` 的锁还
 *   在手里）与 `interrupting`（正在收尾、锁未释放）**都算占道**。这时点 Run 会真的开跑
 *   （`orchestrator.start` 立刻置 running 并发时间线通告），然后卡在 `runExclusive` 等锁
 *   （`project-session.ts` 的 `while (occupied) await`）—— 按钮不禁用就是在骗人。
 *
 * `aiTyping` 是 MAINTAIN 对话助手那一路的载体（引擎 turn 一直 idle），并联进来，口径按
 * 用户 2026-07-30 拍板取最严：引擎轮在跑 / 已接单排队 / 助手在打字，任一即忙。
 *
 * **为什么不顺手把其它"忙"守卫也换成它**：那些问的是第三种问题，换了是改行为不是修 bug ——
 * `ContextRow`/`ChangesPanel` 的 `turn.activity !== "idle"`（compact / 丢弃改动的引擎互斥，
 * 只关心"有轮在跑"），`RunStatusBar`/`RunStatusPanel` 的 `running || aiTyping`（秒表要不要
 * 走）。要动它们得各自拿证据，不在本 bug 范围内。
 */
export function aiLaneBusy(s: { turn: Pick<TurnState, "activity" | "queued">; aiTyping: boolean }): boolean {
  return s.turn.activity !== "idle" || s.turn.queued === true || s.aiTyping;
}

/**
 * **展示用**活动名（状态栏标签 / 标题栏副标题的取值口径）：等锁时 `activity` 仍是 `idle`，
 * 但三点正转着的时候状态栏写「Idle」是自相矛盾 —— 这里把它折算成 `"queued"`。
 *
 * 返回值刻意是 `TurnActivity | "queued"` 而不是 `TurnActivity`：`"queued"` 只是 ACTIVITY_META
 * 的一个展示条目，**绝不参与任何 `activity !== "idle"` 判定**（那条口径归 `turn.activity`
 * 本身，见 types.ts 的 `TurnState.queued`）。
 */
export function turnDisplayActivity(turn: Pick<TurnState, "activity" | "queued">): TurnActivity | "queued" {
  return turn.activity === "idle" && turn.queued === true ? "queued" : turn.activity;
}

/**
 * **本轮 AI 的产出是否已经在屏上** —— 三点占位符不该在这之后再回来。
 *
 * bugfind #6 的治本位。轮末服务端把终稿 `msg` 与「不再打字」（`aiTyping=false` / `turn:idle`）
 * 前后脚发出（中间全是同步动作，推送是发射后不管），但客户端是**两条独立 WS 消息、两次
 * setState**，React 不跨 macrotask 批处理 ⇒ 必然有一次中间渲染：草稿已随终稿被清
 * （`hasDraft` 假）、状态位却还没转 ⇒ 三点气泡回来**渲染一帧再消失**，就是用户看到的「闪一下」。
 *
 * 语义是「占位符只在**这一段回复还什么都看不见**时出现」。所以判据是：最新一条是不是本轮
 * AI 的产出（text 或 tool chip）。
 * - **引擎轮**有 `turn.turnId`，直接比对（这也是 web 原来 `hasAssistantOutputForTurn` 的做法）；
 * - **对话助手路径（MAINTAIN，含主项目）没有 `turn.turnId`**（`aiTyping` 才是载体，引擎 turn
 *   一直 idle）—— web 原来的守卫因此恒假，且它只与 `engineBusyOrQueued` 相乘、**没盖住
 *   `aiTyping`**，所以那条路 web 也会闪。此时退化成「最新一条是带 turnId 的 assistant 产出」。
 *
 * 用户发了新消息后最新一条是**人类**消息 ⇒ 不抑制 ⇒ 下一轮的三点照常出现。
 */
export function replyOutputOnScreen(turn: Pick<TurnState, "turnId">, messages: readonly ChatMessage[]): boolean {
  const last = messages[messages.length - 1];
  // 作者口径 = isAiAuthorId（2026-08-30 Meng 报 staff/aide 房输出收尾闪一下）：席位回复的
  // authorId 是 `staff:<id>`，钉死 "assistant" 让这道闸在席位房恒假 ⇒ 终稿已上屏、typing/turn
  // 收尾帧还在路上的那一两次中间渲染里，三点占位又插回列表底部再消失——正是本函数头注说的
  // 那个「闪一下」在 staff 房的复刻。项目房里席位被 @ 的回复（postStaffMessage）不带 turnId，
  // 两条 turnId 判据都放不过它——放宽作者判据不会误灭项目房的三点。
  if (!last || !isAiAuthorId(last.authorId)) return false;
  if (last.kind !== "text" && last.kind !== "tool") return false;
  /**
   * **判据是「屏上有没有默认看得见的东西」，不是「它是不是一条 assistant text 消息」**
   * （B18，用户 bug 2026-08-06：「只有 GenkiAI，没有三点」）。
   *
   * 服务端那一侧已经不再发「工具先跑、正文还没来」的空消息了（`publish` / `publishReply`
   * 的准入改成必须有正文）。这里是**纵深防御**：万一别处再造出正文为空的 assistant 消息，
   * 三点也不该被它灭掉 —— 屏上什么都没有的时候，"AI 还在干活"才是此刻的真相。
   *
   * **但不能写成只看 `text.trim()`**：交付附件（`meta.attachments`）正文本来就可以是空的，
   * 而它**默认就渲染在气泡里**（两端都有 FileChips / 文件卡）——把它判成「什么都没有」，
   * 就会在明明已经有产出时让三点一直转。工具 chip（`meta.parts`）则**不算**：
   * 它默认收起在折叠条里，且方向 A 之后 tool-only 的消息根本不会单独存在。
   */
  const bodyVisible = last.text.trim() !== "";
  const attachments = last.meta?.["attachments"];
  const attachmentsVisible = Array.isArray(attachments) && attachments.length > 0;
  if (!bodyVisible && !attachmentsVisible) return false;
  return turn.turnId ? last.turnId === turn.turnId : last.turnId !== undefined;
}

// ─── Chat pending 判定（web / mobile 共用同一套语义） ────────────────────────

/** GenkiAI 会消化的队友发言（与服务端 mention/ambient 打包同一过滤——
 *  NON_HUMAN_CHAT_AUTHORS 是 types.ts 里的同一事实源）。同域建议（作者是 assistant，带 `meta.peer`）
 *  与人话走同一条路由、等同一轮来读 ⇒ 同样亮 pending、进计数（T293 review F5）。 */
export function isHumanChatText(m: ChatMessage): boolean {
  // staff/Aide 席位的发言（含它正在流式写的那条）不是「等 AI 读」的人类消息 —— 见 types.isNonHumanChatAuthor
  return m.kind === "text" && (!isNonHumanChatAuthor(m.authorId) || peerSuggestionOf(m) !== null);
}

/** 已被撤单的消息（chat.dequeue 打的标）——引擎当它不存在，pending 标/计数同步熄灭。 */
export function isEngineSkipped(m: ChatMessage): boolean {
  return m.meta?.["engineSkip"] === true;
}

/** pending 标记是否点亮：有消费者会来（@ 已排队 / 引擎轮活跃 / **已接单在等锁** /
 *  助手在打字）才亮 —— 空闲时团队闲聊不该人人挂着"未读"。 */
export function chatPendingLit(s: Pick<ActiveProjectState, "chatPending" | "turn" | "aiTyping">): boolean {
  return s.chatPending.queued || s.turn.activity !== "idle" || s.turn.queued === true || s.aiTyping;
}

/** 单条消息的 pending 标（web 时钟标 / mobile 时钟标 / 计数共用的唯一谓词）。 */
export function isPendingChatMessage(s: Pick<ActiveProjectState, "chatPending" | "turn" | "aiTyping">, m: ChatMessage): boolean {
  return isHumanChatText(m) && !isEngineSkipped(m) && m.createdAt > s.chatPending.seenTs && chatPendingLit(s);
}

/** 待 GenkiAI 下一轮消化的消息条数（队列角标）：时间线侧（水位之后）+ 静默持有侧。
 *  从尾部倒扫、撞到水位即停（时间线升序）：流式期间每帧都会重算，别做全量 filter。 */
export function pendingChatCount(s: Pick<ActiveProjectState, "chatPending" | "turn" | "aiTyping" | "messages">): number {
  if (!chatPendingLit(s)) return 0;
  let n = s.chatPending.held?.length ?? 0;
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i]!;
    if (m.createdAt <= s.chatPending.seenTs) break;
    if (isHumanChatText(m) && !isEngineSkipped(m)) n++;
  }
  return n;
}

/** 待投递清单（composer 队列弹层的数据源）：时间线侧 seenTs 之后的人类消息 + 静默
 *  持有的消息（不在时间线里，服务端 chatPending 帧下发），按提交时间升序合并。
 *  与 pendingChatCount 同一谓词——列表与计数永不打架；纯旁观（非 @）消息也在列，
 *  它们会随下一个 @ 的包一起送达，撤单同样有效。未点亮（无消费者且未积压 @）时
 *  为空——暂停后只发普通消息不构成队列（@ 才召唤引擎），播放也不会投递它们。
 *  返回新数组：勿直接当 zustand selector 用（每次新引用=永远重渲），组件侧
 *  subscribe 原始字段后 useMemo 调用。 */
export function pendingChatMessages(s: Pick<ActiveProjectState, "chatPending" | "turn" | "aiTyping" | "messages">): ChatMessage[] {
  if (!chatPendingLit(s)) return [];
  const out: ChatMessage[] = [];
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i]!;
    if (m.createdAt <= s.chatPending.seenTs) break;
    if (isHumanChatText(m) && !isEngineSkipped(m)) out.push(m);
  }
  out.reverse();
  const held = s.chatPending.held ?? [];
  if (held.length === 0) return out;
  return [...out, ...held].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * **聊天队列入口该长什么样**（输入框右上角那颗队列按钮，双端同源；bugfind #1 (A) 治本位）。
 *
 * 此前两端各写一份 `!isMain && phase !== "maintain" && (autoOn || paused || queued)`，并且在
 * 助手路径上直接 `return null` —— 主项目里这颗按钮**整个消失**，用户看不到自己排在那儿的 @。
 * 当时那么做是自洽的：队列的原始语义是「引擎腾不出手时逐条静默持有」（`engineChat.tryHold`），
 * 而主仓/MAINTAIN 的 `@` 直接进对话助手、从不持有，所以清单恒空。
 *
 * 2026-07-30 一度走**混合档**：助手路径能看见排队的 @、可逐条撤回，但收尾一次性合并回答
 * （「连发三句得到一次回答」当时被当成这条路径的优点）。
 *
 * **2026-08-01（B8）Ethan 推翻了它**：主项目里当前问答没结束就提交新输入，它仍然立刻上屏，
 * 「没卡在 pending 等这一轮」。于是助手路径也上了**静默持有 + 一条一轮**（服务端
 * `ChatAssistant.tryHold` / `HeldQueue`，与引擎路由共用同一个 kv FIFO）——忙时提交的 @
 * **不进时间线**，本轮收尾后放一条、答完再放下一条。所以这里的清单现在两个来源都有：
 * 时间线水位之后的人类消息 **+** 服务端下发的 `chatPending.held`。
 *
 * 2026-08-27（Meng 拍板）：暂停/播放那套阀门（`chatq.mode`）整体下线 —— 两条路由的队列
 * 语义统一为「忙时静默持有、一条一轮」，没有手动攒指令模式，入口也不再分 pausable。
 */
export function chatQueueEntry(s: {
  chatPending: Pick<ChatPendingInfo, "queued">;
  itemCount: number;
}): { usable: boolean } {
  // 化繁为简 P0（2026-08-25 用户拍板）：入口**有活账才出现**——T115 后的「一律可用」让输入框
  // 右上角常驻一颗空的、无法自解释的图标（空时 dim），对不懂它的人是纯噪音。活账两判据：
  // 服务端 pending 旗（held 物化前的窗口期，itemCount 可能还是 0）/ 清单非空。
  // bugfind #1 (A) 的不变量仍然成立：只要有排队条目，入口必然在场。
  return { usable: s.chatPending.queued || s.itemCount > 0 };
}

/** 撤下一条还没被 GenkiAI 消化的消息：引擎将当它不存在；消息本身留在聊天里。 */
export function dequeueChat(itemId: string): void {
  const projectId = useActiveProjectStore.getState().projectId;
  if (projectId) send({ t: "chat.dequeue", projectId, itemId });
}

/**
 * 待补发的会议提交（录音**已经上传成功**，只是那一帧还没被服务端接手）。
 *
 * 起因（review #3 major）：此前两端都是"发不出去 → toast 一句 → `finally` 里 `emit(IDLE)`"，
 * ref 连同 blob 一起扔了 —— 而文案却让用户"连上后再试"，**根本没有可再试的东西**。
 * 上传成功是个明确的分界：过了这条线，这场会议的数据已经是服务端的了，客户端唯一还欠的
 * 就是把那一帧送到。
 *
 * review #4 又指出第一版票据只是**进程内的、还不认人**，于是这一版补齐三件事：
 *  1. **落盘**（`KEYS.meetingPending:{userId}`）—— 刷新页面 / 杀掉 App 之后票据还在。
 *     不落盘的话文案承诺的"重连后自动提交"在最常见的那个动作（刷新）上就是假的。
 *  2. **按账号隔离**（key 带 userId，只读自己那把）—— 与 `projectSeen` 同一条既有先例。
 *     否则换个账号登进来，`auth.ok` 会把别人的录音以**你的名义**提交上去。
 *  3. **只有收到 `meeting.ack` 才删票据** —— `send()` 返回 true 只意味着帧写进了 socket，
 *     写完就断线的窗口真实存在；据此删票据就等于把那段录音永久孤儿化。
 *
 * **至少一次、可能重复**（如实标注）：ack 丢在回程时下次连上会重发。重发落到服务端会被
 * 「每项目同时只允许一场」挡住（回 `ok:false` + 一条聊天说明），队列侧还有同名去重兜底 ——
 * 所以重复的代价是一条说明，而不是重复归档。反过来（只发一次、丢了就算）的代价是整场录音，
 * 两害之间选前者。
 *
 * 上限 10 条纯属防失控；真撞上了**明说丢了哪一条**，绝不静默丢（静默丢正是 #3 那条 finding 本身）。
 */
interface PendingMeetingSubmit {
  /** 与服务端 `meeting.ack` 对账的钥匙 */
  clientId: string;
  projectId: string;
  attachment: AttachmentRef;
  durationMs: number;
  /** 录音**开始时**所在的标签页（多标签页 2026-08-30；缺省 = 默认页）——补发也不换页 */
  room?: string;
  /** 开场快照（audit @ e55c402a F1）：补发也带——票据存的是「这场是有余额时开的」这个事实，不能在重连后丢掉 */
  openedWith?: MeetingOpening;
}
let pendingMeetingSubmits: PendingMeetingSubmit[] = [];
/** 票据归属的账号；null = 还没认到人（此时只在内存里攒，不落盘到任何人名下） */
let pendingMeetingUserId: string | null = null;
/** hydrate 请求序号（防旧的异步读覆盖新账号的清单；见 hydratePendingMeetingsForUser）。 */
let pendingMeetingReq = 0;
const PENDING_MEETING_CAP = 10;
const pendingMeetingKey = (userId: string): string => `${KEYS.meetingPending}:${userId}`;

function persistPendingMeetings(): void {
  if (!pendingMeetingUserId || !storage) return;
  void storage.set(pendingMeetingKey(pendingMeetingUserId), JSON.stringify(pendingMeetingSubmits));
}

/** 存档里的条目形状校验：存储可能是旧版本写的、也可能被改坏，坏条目一律丢掉不复活。 */
function isPendingMeeting(v: unknown): v is PendingMeetingSubmit {
  const e = v as PendingMeetingSubmit | null;
  return (
    !!e &&
    typeof e.clientId === "string" &&
    typeof e.projectId === "string" &&
    !!e.attachment &&
    typeof e.attachment.path === "string" &&
    typeof e.attachment.name === "string" &&
    typeof e.durationMs === "number" &&
    Number.isFinite(e.durationMs) &&
    (e.room === undefined || typeof e.room === "string") &&
    (e.openedWith === undefined || isMeetingOpening(e.openedWith))
  );
}

/**
 * 载入某账号的待发票据（`auth.ok` 拿到权威 user 时调）。**只读自己 user 的 key，
 * 绝不触碰其他账号的**（与 `hydrateProjectSeenForUser` 同一条纪律）。
 * 换账号时把内存里那份换成新账号的，旧账号的票据仍安安静静存在它自己的 key 下。
 */
export async function hydratePendingMeetingsForUser(userId: string): Promise<void> {
  if (!userId || pendingMeetingUserId === userId) return; // 重连不重载
  // **竞态防护**（review #1 major，照 `hydrateProjectSeenForUser` 那条既有先例）：
  // 这一读是异步的，而它的续段会**覆盖内存清单并触发补发**。若期间换了账号或登出，
  // 旧续段就会把上一个账号的票据装进新会话、以新账号的名义发出去 —— 正是这条链
  // 声称已经关掉的那类事故。两道守卫：
  //  ① 序号：期间有更晚的 hydrate 请求 → 放弃本次（与 projectSeen 同款）；
  //  ② 身份复核：登出不会产生新的 hydrate 请求，序号拦不住它，所以还要看当前 auth 是不是他。
  const myReq = ++pendingMeetingReq;
  const raw = (await storage?.get(pendingMeetingKey(userId))) ?? null;
  if (myReq !== pendingMeetingReq) return;
  if (useAuthStore.getState().user?.id !== userId) return;
  let loaded: PendingMeetingSubmit[] = [];
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) loaded = parsed.filter(isPendingMeeting).slice(-PENDING_MEETING_CAP);
    } catch {
      /* 存档坏了就当没有：绝不因为解析失败把整条链拖挂 */
    }
  }
  // 身份切换 + 清单落定紧挨着、其间无 await（单线程原子）：persist 永远看到一致的 (id, list)
  pendingMeetingUserId = userId;
  pendingMeetingSubmits = loaded;
}

/** 还有几场录音在等着补发（UI 想提示时可读）。 */
export function pendingMeetingCount(): number {
  return pendingMeetingSubmits.length;
}

/**
 * 连上之后把攒下的会议提交按序补发。**发不出去就停在原地**（保持顺序，下次再来），
 * 不跳过、不丢弃、**也不因为发出去了就删** —— 删票据只认 `meeting.ack`（见上方第 3 条）。
 * 绑在 `auth.ok` 上而不是 onopen：与重连阶梯同一条判据（见那边注释）。
 */
export function flushPendingMeetingSubmits(): void {
  // 复核归属：hydrate 的续段会调它，而那一段之后可能已经换了账号（review #1 major 的第二半）
  if (!pendingMeetingUserId || useAuthStore.getState().user?.id !== pendingMeetingUserId) return;
  for (const entry of [...pendingMeetingSubmits]) {
    const ok = send({
      t: "meeting.submit",
      projectId: entry.projectId,
      attachment: entry.attachment,
      durationMs: entry.durationMs,
      clientId: entry.clientId,
      ...(entry.room ? { room: entry.room } : {}),
      ...(entry.openedWith ? { openedWith: entry.openedWith } : {}),
    });
    if (!ok) return; // 这一发都出不去，后面的更不必试；顺序原样保留
    if (useActiveProjectStore.getState().projectId === entry.projectId) {
      useActiveProjectStore.setState({ meeting: { stage: "transcribing", startedAt: Date.now() } });
    }
  }
}

/** 收到 ack → 这张票据到此为止（不论收下还是拒收，都不该再重试）。 */
function settlePendingMeeting(clientId: string): void {
  const before = pendingMeetingSubmits.length;
  pendingMeetingSubmits = pendingMeetingSubmits.filter((e) => e.clientId !== clientId);
  if (pendingMeetingSubmits.length !== before) persistPendingMeetings();
}

/**
 * 会议录音结束 → 把已上传的音频交给服务端流水线。
 * 返回帧有没有真发出去（口径同 `sendChat`）。**返回 false 不等于这场会议丢了**：
 * 该次提交已被存进 `pendingMeetingSubmits`，连上后自动补发（见上方注释）。
 *
 * **`projectId` 必须由调用方传入录制起点钉死的那个**（review #1 minor）：录音器把上传归属
 * 钉在起点，这里若改读"此刻的活动项目"就把那条不变量丢了 —— 上传落在 A、提交报 B，
 * 服务端的 uploads 根校验必然拒收，**整场录音就这么没了**。这不是理论路径：iOS 的通知横幅
 * 是系统级的、录音 HUD 挡不住，点一下 `applyDeepLink` → `requestNotificationNav` 就会切走项目。
 */
export function submitMeeting(projectId: string, attachment: AttachmentRef, durationMs: number, room?: string, openedWith?: MeetingOpening | null): boolean {
  if (!projectId) return false;
  // 乐观置忙：`meeting` 帧要等服务端读完文件才回来，这中间入口不能是"可以再点一次"的样子。
  // **只在钉死的项目仍是活动项目时置**：activeProject store 存的是"当前这个项目"的状态，
  // 录音期间切走了还去写，等于把忙态挂到一个跟这场会议无关的项目头上。
  // **票据先落下、再发帧**：顺序反过来的话，"发出去但 ack 没回来"这段窗口里票据还不存在，
  // 一断线就永久孤儿化 —— 那正是这条链要防的事。收到 ack 时才销票。
  const clientId = `mt${Date.now().toString(36)}-${clientSeq++}`;
  if (pendingMeetingSubmits.length >= PENDING_MEETING_CAP) {
    const dropped = pendingMeetingSubmits.shift();
    useToastStore.getState().push({
      tone: "error",
      text: `Too many meetings are waiting to be submitted — the oldest one (${Math.round((dropped?.durationMs ?? 0) / 60000)} min) was dropped.`,
    });
  }
  // room 与 projectId 同一条纪律：录制起点钉死（调用方传入），不读"此刻的活动页"
  const roomField = room && room !== DEFAULT_CHAT_ROOM ? { room } : {};
  // 开场快照（audit @ e55c402a F1）：录音器在闸放行那一刻钉下的本周会议分钟，票据与帧都带——服务端据它认出「这场是有余额时开的」
  const openedField = openedWith ? { openedWith } : {};
  pendingMeetingSubmits.push({ clientId, projectId, attachment, durationMs, ...roomField, ...openedField });
  persistPendingMeetings();

  const active = useActiveProjectStore.getState().projectId === projectId;
  if (active) useActiveProjectStore.setState({ meeting: { stage: "transcribing", startedAt: Date.now() } });
  const ok = send({ t: "meeting.submit", projectId, attachment, durationMs, clientId, ...roomField, ...openedField });
  if (!ok && active) useActiveProjectStore.setState({ meeting: EMPTY_MEETING_STATE });
  return ok;
}

// 声纹（T39）**没有 store 动作** —— 它按 team 存，而这个 store 是按项目组织的。
// 注册/删除/列表都走 `api.enrollVoicePrint` / `api.deleteVoicePrint` / `api.teams()`，
// 数据只活在团队管理面板自己的局部 state 里（与成员、邀请、项目开放同一条路）。

// ── 定时任务（Review 段）───────────────────────────────────────────────────
/** 新建定时任务：到点以你的名义在 Chat 里 @GenkiAI 发一次 `prompt`。
 *  （内建动作那种任务不从这里建，由服务端 `ensureBackupCronJob` 播种。） */
export function addCronJob(title: string, prompt: string, schedule: CronSchedule, note?: string): boolean {
  const projectId = useActiveProjectStore.getState().projectId;
  if (!projectId) return false;
  return send({ t: "cron.add", projectId, title, prompt, schedule, ...(note !== undefined ? { note } : {}) });
}

// ── 席位管理（T109 面A 起；2026-09-07 共享 Staff 退役：`staff.add` 一律建**本人**的 Assistant，
//    任何成员可建/可管/可删自己的；服务端帧层按主人判）────────
const staffWrites = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
/** 回执超时时比对 staff 帧带来的现状：数组不计顺序（teamIds）、对象不计键序（avatar）。 */
const canonStaffValue = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (Array.isArray(x) ? [...x].sort() : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
/** 这次保存是不是已经落进 staff 帧了。
 *  新建 = 出现了一只发帧时还不在的、我的、同名 Assistant，且职责 prompt 与头像就是这一帧带的（另一个标签页同时建同名的那只
 *  不算：服务端按主人判重名，这边的拒绝回执丢了时不能把别人那只当成自己的）。服务端存 prompt 原值、没带 prompt 存它自己的缺省
 *  （AIDE_PROMPT，只在服务端）、没带头像自动分配 ⇒ 这两样没带就核对不了，按没确认处理。修改 = patch 的每一格都已在那一行上。 */
function staffWriteLanded(frame: Extract<C2S, { t: "staff.add" | "staff.update" }>, before: ReadonlySet<string>): boolean {
  const staffs = useStaffStore.getState().staffs;
  if (frame.t === "staff.add") {
    const me = useAuthStore.getState().user?.id;
    const name = frame.name.trim();
    const { prompt, avatar } = frame;
    if (!prompt || avatar === undefined) return false;
    return staffs.some((s) => !before.has(s.id) && s.name === name && (!me || s.ownerUserId === me) && s.prompt === prompt && canonStaffValue(s.avatar) === canonStaffValue(avatar));
  }
  const cur = staffs.find((s) => s.id === frame.staffId) as (StaffInfo & Record<string, unknown>) | undefined;
  if (!cur) return false;
  return Object.entries(frame.patch).every(([key, want]) =>
    want === undefined || canonStaffValue(key === "name" && typeof want === "string" ? want.trim() : want) === canonStaffValue(cur[key] ?? (key === "teamIds" ? [] : undefined)));
}
/** Close editors only on the matching server acknowledgement; never replay a timed-out write.
 *  2026-10-19 · 回执 15 s 没到、但 staff 帧已经把这次保存带回来了（`staffWriteLanded`）⇒ 按成功收（弹窗照常关），不报「没收到确认」。 */
function saveStaffFrame(frame: Extract<C2S, { t: "staff.add" | "staff.update" }>): Promise<void> {
  const clientId = `staff-save-${Date.now().toString(36)}-${clientSeq++}`;
  const before = new Set(useStaffStore.getState().staffs.map((s) => s.id));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      staffWrites.delete(clientId);
      if (staffWriteLanded(frame, before)) resolve();
      else reject(new Error("Save confirmation was not received. Check the Assistant list before retrying."));
    }, 15_000);
    staffWrites.set(clientId, {
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    if (!send({ ...frame, clientId })) {
      staffWrites.get(clientId)?.reject(new Error("Not connected. Please reconnect and save again."));
      staffWrites.delete(clientId);
    }
  });
}
export function addStaffConfirmed(name: string, prompt?: string, model?: string, avatar?: AssistantAvatar): Promise<void> {
  return saveStaffFrame({ t: "staff.add", name, prompt, model, avatar, aide: true });
}
export function updateStaffConfirmed(staffId: string, patch: Extract<C2S, { t: "staff.update" }>["patch"]): Promise<void> {
  return saveStaffFrame({ t: "staff.update", staffId, patch });
}
export function addStaff(name: string, prompt?: string, model?: string, avatar?: AssistantAvatar): boolean {
  return send({ t: "staff.add", name, ...(prompt ? { prompt } : {}), ...(model ? { model } : {}), ...(avatar ? { avatar } : {}), aide: true });
}

/** 八调五批 · staff/Aide 行置顶（跟人走；服务端按读者合并回 StaffInfo.pinned）。 */
export function setStaffPin(staffId: string, pinned: boolean): boolean {
  return send({ t: "staff.pin", staffId, pinned });
}

/** 席位房静音（per-user，2026-09-06）：只挡该席位回复收尾的推送发给我；服务端按读者合并回 StaffInfo.muted。 */
export function setStaffMuted(staffId: string, muted: boolean): boolean {
  return send({ t: "staff.mute", staffId, muted });
}

export function updateStaff(staffId: string, patch: Extract<C2S, { t: "staff.update" }>["patch"]): boolean {
  return send({ t: "staff.update", staffId, patch });
}

export function removeStaff(staffId: string): boolean {
  return send({ t: "staff.remove", staffId });
}

export function updateCronJob(jobId: string, patch: { title?: string; prompt?: string; schedule?: CronSchedule; enabled?: boolean; note?: string }): boolean {
  const projectId = useActiveProjectStore.getState().projectId;
  if (!projectId) return false;
  return send({ t: "cron.update", projectId, jobId, patch });
}

export function removeCronJob(jobId: string): boolean {
  const projectId = useActiveProjectStore.getState().projectId;
  if (!projectId) return false;
  return send({ t: "cron.remove", projectId, jobId });
}

/** 让 CLI 压缩当前会话上下文（/compact）。进展与结果由 ctx 帧回流。 */
export function compactSession(): void {
  const projectId = useActiveProjectStore.getState().projectId;
  if (projectId) compactSessionFor(projectId);
}

/** 对**指定项目**压缩（2026-09-29 · 项目设置里给别的项目按 Compact —— 那个项目未必是活跃房）。帧本就带 projectId，
 *  服务端按它找会话；活跃房之外收不到 ctx 帧，进展由 `useProjectContext` 按项目列表帧重拉。
 *  @returns 帧有没有真交给 socket（断线时 send 自己会弹 toast） */
export function compactSessionFor(projectId: string): boolean {
  return send({ t: "session.compact", projectId });
}

/** 阶段回拨（stepper 点击更早阶段；前进只能走 gate 审批，服务端强制）。 */
export function setProjectPhase(phase: ProjectPhase): void {
  const projectId = useActiveProjectStore.getState().projectId;
  // send() 断线时已统一弹 shared.disconnected，这里不重复报
  if (projectId) send({ t: "phase.set", projectId, phase });
}

/** New Chat（2026-07-09，取代本地清屏 Clear）：服务端同步重开对话——
 *  引擎开新 session、全端按截点过滤旧消息、留「xxx 开启了新对话」标记消息。
 *  引擎忙时服务端回 err(engine_busy) → 全局 toast。
 *  （旧 screenCuts 本地过滤机制保留：历史设备上已存的截点继续生效。） */
export function startNewChat(): void {
  const projectId = useActiveProjectStore.getState().projectId;
  if (projectId) send({ t: "chat.new", projectId });
}

/** T220 · 对**指定房间**重开对话 —— 左栏 staff/aide 行的清空钮：那一行未必是活跃房。同一帧、同一截点纪律；
 *  服务端按房间键分流（`staff:<id>` → handleStaffChatNew），席位忙时回 err(engine_busy) → 全局 toast。
 *  @returns 帧有没有真交给 socket（断线时 send 自己会弹 toast） */
export function startNewChatFor(roomId: string): boolean {
  return send({ t: "chat.new", projectId: roomId });
}

/**
 * 作答一张 ask 卡。**返回帧有没有真的交给 socket**（口径同 `sendChat` / `addQueueItem`）——
 * 调用方据此决定要不要播成功触感、清输入：发不出去还照播照清，就是把失败伪装成成功
 * （移动端此前正是先 `hx.success()` 再发帧）。`send()` 自己会在断线时弹 toast。
 *
 * 卡片的移除**一律等服务端**（`ask.done`）：投递成功、卡早没了、撞上孤儿轮三种归宿
 * 服务端都会广播一次 `ask.done`，所以这里不做乐观撤卡 —— 乐观撤了而其实没送到，
 * 用户就再也找不到那张卡了（bugfind #2）。
 */
export function answerAsk(askId: string, answer: string): boolean {
  const projectId = useActiveProjectStore.getState().projectId;
  if (!projectId) return false;
  return send({ t: "ask.answer", projectId, askId, answer });
}

/** 本地乐观行的 id 前缀 —— 服务端永远不会发出这个形状的 id。双端渲染判"是不是本地行"
 *  一律看 `item.localSave`（同一事实源，见 types.ts）；这个前缀只用于 id 收发两侧的守卫。 */
const LOCAL_QUEUE_PREFIX = "local-";

/**
 * 入队一条 Feature/Bug。**返回帧有没有真的交给 socket**（口径同 `sendChat`，见
 * commit `5a14f6eb0`）—— 调用方据此决定要不要关弹层、清输入：发不出去还照关照清，
 * 用户刚打的标题和详情就凭空没了。
 *
 * 发送成功后**立刻插一条本地乐观行**（`local-<clientId>`，`localSave:"saving"`），
 * 于是 Save 之后条目当场出现，不必等一个 RTT 的服务端回声；服务端的 `queue.ack`
 * 到达时**原地把这行的 id 换成权威 `itemId`**（ok）或标成 failed（拒收）—— 不是撤行等
 * `queue` 帧补，那样中间会缺一帧（review #10）。这是 bugfind #2（AUDIT `3ab18034`）
 * 的治本位：此前这里是 `void` + 无本地行，点完 Save 界面上什么都没有。
 */
export function addQueueItem(itemType: QueueItemType, title: string, detail: string): boolean {
  // 2026-09-12 · 动作目标 = Issue 面板正显示的那个项目（席位房里是跟随的项目），不再是活跃房本体 —— queue.* / run.* 七条同此。
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  const titleCheck = checkQueueTitle(title);
  const detailCheck = checkQueueDetails(detail);
  if (!titleCheck.ok) {
    useToastStore.getState().push({ tone: "error", text: titleCheck.message });
    return false;
  }
  if (!detailCheck.ok) {
    useToastStore.getState().push({ tone: "error", text: detailCheck.message });
    return false;
  }
  const text = titleCheck.value;
  if (!projectId || !text) return false;
  const clientId = `q${Date.now().toString(36)}-${clientSeq++}`;
  const ok = send({ t: "queue.add", projectId, itemType, title: text, detail: detailCheck.value, clientId });
  // 发不出去就不插行：留一条永远转不完的"保存中"比没有反馈更糟（send 自己已弹断线 toast）
  if (!ok) return false;
  const user = useAuthStore.getState().user;
  useActiveProjectStore.setState((s) => ({
    queue: [
      ...s.queue,
      {
        id: `${LOCAL_QUEUE_PREFIX}${clientId}`,
        projectId,
        type: itemType,
        title: text,
        detail: detailCheck.value,
        status: "pending",
        // 排在现有条目之后（服务端 nextQueueOrder 同语义）——随后的 queue 帧会给出真实次序
        orderIdx: s.queue.reduce((max, q) => Math.max(max, q.orderIdx), 0) + 1,
        createdBy: user?.id ?? "",
        createdByName: user?.name ?? "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        runLog: [],
        localSave: "saving",
      },
    ],
  }));
  return true;
}

export function updateQueueItem(itemId: string, patch: { title?: string; detail?: string; type?: QueueItemType; status?: QueueItemClientStatusPatch }): boolean {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (!projectId) return false;
  // 本地乐观行还没拿到服务端 id，改它服务端只会 no-op —— 挡在这里，别让 UI 以为改成了
  if (itemId.startsWith(LOCAL_QUEUE_PREFIX)) return false;
  const titleCheck = patch.title === undefined ? undefined : checkQueueTitle(patch.title);
  const detailCheck = patch.detail === undefined ? undefined : checkQueueDetails(patch.detail);
  if (titleCheck && !titleCheck.ok) {
    useToastStore.getState().push({ tone: "error", text: titleCheck.message });
    return false;
  }
  if (detailCheck && !detailCheck.ok) {
    useToastStore.getState().push({ tone: "error", text: detailCheck.message });
    return false;
  }
  return send({
    t: "queue.update",
    projectId,
    itemId,
    patch: {
      ...patch,
      ...(titleCheck?.ok ? { title: titleCheck.value } : {}),
      ...(detailCheck?.ok ? { detail: detailCheck.value } : {}),
    },
  });
}

export function removeQueueItem(itemId: string): boolean {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (!projectId) return false;
  if (itemId.startsWith(LOCAL_QUEUE_PREFIX)) return false;
  return send({ t: "queue.remove", projectId, itemId });
}

// ── T258 · Notepad 便签（Issue 第一个子 tab；动作目标与 queue.* 同一个项目）──────────
/** 新建一条空便签（服务端补 id / 记录人 / 时刻，随即广播回来）。 */
export function addNote(text = ""): boolean {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (!projectId) return false;
  return send({ t: "note.add", projectId, text: normalizeNoteText(text) });
}

/** 保存一条便签的正文。草稿**不在这里清** —— 等服务端回声到达再退场（`settledDrafts`），
 *  否则发帧与回声之间的那一段，别人的旧帧会把刚打的字盖回去。 */
export function updateNote(noteId: string, text: string): boolean {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (!projectId) return false;
  return send({ t: "note.update", projectId, noteId, text: normalizeNoteText(text) });
}

/** 删一条。**先发帧、发得出去才本地撤行**（review#1 major③）：断线时乐观撤行等于
 *  骗自己——服务端那条还在，下一份快照又会把它带回来，中间这段用户以为删掉了。 */
export function removeNote(noteId: string): boolean {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (!projectId) return false;
  if (!send({ t: "note.remove", projectId, noteId })) return false;
  // 发出去了就立刻撤行：删除没有回执帧，等广播会让这张卡多挂一个 RTT
  useActiveProjectStore.setState((s) => ({ notes: s.notes.filter((n) => n.id !== noteId), noteDrafts: dropDraft(s.noteDrafts, noteId) }));
  return true;
}

/** 本端开始编辑某条便签（每次击键）：把文本记进草稿，于是远端广播不会盖掉它。
 *  **写进来时就归一化**（review#1 major②）：`updateNote` 发的是归一化之后的文本，草稿若留着
 *  原样（粘贴超 4000 字 / CRLF），服务端回声永远与它对不上 ⇒ 这条草稿一辈子退不了场，
 *  这台设备从此自己一个世界，而多出来的那截重启后就没了。屏上所见 = 发出去的那份。 */
export function setNoteDraft(noteId: string, rawText: string): void {
  const text = normalizeNoteText(rawText);
  useActiveProjectStore.setState((s) => {
    const drafts = new Map(s.noteDrafts);
    drafts.set(noteId, text);
    return { noteDrafts: drafts, notes: s.notes.map((n) => (n.id === noteId ? { ...n, text } : n)) };
  });
}

/** 重连之后把断线期间没发出去的草稿补发一遍（挂在 `auth.ok`，与会议补发 / 用量 outbox 同一处）。
 *  草稿集本身就是「本端改过、还没被回声确认」的那一份，不必再维护第二本账；服务端按到达次序
 *  覆盖（最后保存者胜），回声一到 `settledDrafts` 自然退场。重发一条早已落库的草稿是幂等的。 */
export function flushNoteDrafts(): void {
  const s = useActiveProjectStore.getState();
  if (s.noteDrafts.size === 0) return;
  for (const [noteId, text] of s.noteDrafts) updateNote(noteId, text);
}

function dropDraft(drafts: ReadonlyMap<string, string>, noteId: string): ReadonlyMap<string, string> {
  if (!drafts.has(noteId)) return drafts;
  const next = new Map(drafts);
  next.delete(noteId);
  return next;
}

/**
 * T249 · 置顶按钮的唯一动作（两端同一入口）：算出新全序（`pinQueueItemToTop`）再走 `reorderQueue` —— 乐观改序、发 `queue.reorder`、
 * 发不出回滚，全部复用。序没变（已在最前 / 锁定行 / 不在队列里）⇒ 不发帧、返回 false。
 */
export function pinQueueItem(id: string): boolean {
  const s = useActiveProjectStore.getState();
  const ids = s.queue.map((q) => q.id);
  const full = pinQueueItemToTop(s.queue, id, (it) => queueReorderLocked(s.run, it));
  if (full.length === ids.length && full.every((v, i) => v === ids[i])) return false;
  return reorderQueue(full);
}

export function reorderQueue(orderedIds: string[]): boolean {
  const state0 = useActiveProjectStore.getState();
  const projectId = issueTargetProjectId(state0);
  if (!projectId) return false;
  // T211 · 锁定行钉住归并（见 run-controls.pinLockedInOrder）：把锁定行拖过/被拖过产生的
  // 位移在**发送前**作废 —— 乐观视图与服务端权威序从此同型，锁定语义在写路径闭环。
  const byId = new Map(state0.queue.map((q) => [q.id, q]));
  orderedIds = pinLockedInOrder(
    state0.queue.map((q) => q.id),
    orderedIds,
    (id) => {
      const it = byId.get(id);
      return !!it && queueReorderLocked(state0.run, it);
    },
  );
  // 乐观排序（发不出去就回滚 —— 否则本地顺序与服务端永久劈叉，直到下次 snapshot）
  const before = useActiveProjectStore.getState().queue;
  useActiveProjectStore.setState((s) => {
    const map = new Map(s.queue.map((q) => [q.id, q]));
    const next = orderedIds.map((id) => map.get(id)).filter((q): q is QueueItem => !!q);
    for (const q of s.queue) if (!orderedIds.includes(q.id)) next.push(q);
    return { queue: next };
  });
  // 本地乐观行的 id 服务端不认识 —— 过滤掉再发（本地顺序仍按完整 orderedIds 排）
  const ok = send({ t: "queue.reorder", projectId, orderedIds: orderedIds.filter((id) => !id.startsWith(LOCAL_QUEUE_PREFIX)) });
  if (!ok) useActiveProjectStore.setState({ queue: before });
  return ok;
}

export function startRun(itemType: QueueItemType): void {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (!projectId) return;
  if (!send({ t: "run.start", projectId, itemType })) return;
  // T245 · 发出成功即记「已请求」：按钮组立刻进 starting（转圈），不等服务端那一帧；ack（run 帧）到了就清。
  // 超时（RUN_START_ACK_TIMEOUT_MS）还没等到 running ⇒ 清掉 + 吐司提醒——不许永远转。
  const at = Date.now();
  useActiveProjectStore.setState({ runStartRequestedAt: at });
  setTimeout(() => {
    const s = useActiveProjectStore.getState();
    if (issueTargetProjectId(s) !== projectId || s.runStartRequestedAt !== at) return;
    useActiveProjectStore.setState({ runStartRequestedAt: null });
    if (s.run.state !== "running" && s.run.state !== "stopping") useToastStore.getState().push({ tone: "info", text: sharedText("shared.runStartUnacked") });
  }, RUN_START_ACK_TIMEOUT_MS);
}
export function pauseRun(): void {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (projectId) send({ t: "run.pause", projectId });
}
export function stopRun(): void {
  const projectId = issueTargetProjectId(useActiveProjectStore.getState());
  if (projectId) send({ t: "run.stop", projectId });
}
/** 任务面的「停下全部任务」键（2026-10-25 Ethan）：一帧停掉**当前房间**此刻在跑的全部任务作业 —— Auto-Run（含打断当前轮，同 stopRun）、
 *  在途的定时任务轮、任务房里的引擎轮（Diff 面板 review 等）；席位房 = 席位在跑的 chat 轮（定时带起的那一轮也是它）。
 *  排队中的条目留在队列里，定时计划本身不动。两端任务面同用；按下前必过 `confirmStopAllTasks`（destructive.ts）。
 *  目标是**按下那一刻**的活跃房间（含 staff:<id>），由调用方在按下时取、确认之后传进来，不走 issueTargetProjectId —— 那是 Issue 板「主项目看别人的 run」的口径。
 *  确认框挂着时通知导航（`openFromNotification` → 切活跃房）能把活跃房换掉；这里确认落定时活跃房已不是按下时那一间 ⇒ 不发帧、返回 false
 *  （review#1 @ b1e8cf2b major#0：从前确认后才读活跃房，会把别的房间的任务停掉）。 */
export function stopAllTasks(projectId: string): boolean {
  if (!projectId || useActiveProjectStore.getState().projectId !== projectId) return false;
  return send({ t: "task.stopAll", projectId });
}

/**
 * T54 · 切换活跃 Claude 账号（owner-only，服务端复核并在**写盘之前**拒非 owner）。
 * W6（决议 40 ④）起切号即时生效、不重启：应答就是切完后的整份 `claudeAccounts`，原样落 meta。
 * 切完 QUOTA 卡里上一个账号的读数当场变空（`cliUsageForActiveAccounts`），并立刻补拉一次 meta 取新账号的读数，不等 60 s 的轮询。
 */
export async function switchClaudeAccount(id: ClaudeAccountId): Promise<{ ok: boolean; error?: string }> {
  const sameSession = metaSessionGuard();
  try {
    const out = await api.switchClaudeAccount(id);
    if (!sameSession()) return { ok: false };
    // `effectiveConfigDir` 必须原样带过来 —— 它才是"新 spawn 用的是谁"；切完它已与 active 同步，
    // 只在注入失败这种异常下才分叉（界面仍照它标"正在用"，额度不会挂错名下）。`staleSeats` = 仍在旧账号上跑完的活席位数。
    const claudeAccounts = { active: out.active, effectiveConfigDir: out.effectiveConfigDir, accounts: out.accounts, staleSeats: out.staleSeats };
    useAuthStore.setState((s) => ({ meta: s.meta ? cliUsageForActiveAccounts({ ...s.meta, claudeAccounts }) : s.meta }));
    void refreshMeta();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** `/api/cli-accounts` 应答里属于 `cliAccounts` 的那几格（应答还带 `restarting` / `added`，不进 meta）。`gemini` 服务端发了才带。 */
function cliAccountsMetaOf(out: CliAccountsMeta): CliAccountsMeta {
  return { updatedAt: out.updatedAt, claude: out.claude, codex: out.codex, ...(out.gemini ? { gemini: out.gemini } : {}) };
}

/**
 * 多账号注册表动作（owner-only，服务端复核）。switch 与 T54 同一条路：即时生效、不重启（W6）；
 * add/remove/rename 只动注册表。
 * 服务端应答就是整份新 `cliAccounts`（含 effectiveDir 与每账号 quota 缓存），原样落 meta。
 * switch 成功 ⇒ QUOTA 卡里上一个账号的读数当场变空，并立刻补拉一次 meta 取新账号的读数（与 `switchClaudeAccount` 同）。
 */
export async function mutateCliAccounts(mutation: CliAccountMutation): Promise<{ ok: boolean; error?: string; addedId?: string }> {
  const sameSession = metaSessionGuard();
  try {
    const out = await api.mutateCliAccounts(mutation);
    if (!sameSession()) return { ok: false };
    const cliAccounts = cliAccountsMetaOf(out);
    useAuthStore.setState((s) => ({ meta: s.meta ? cliUsageForActiveAccounts({ ...s.meta, cliAccounts }) : s.meta }));
    if (mutation.action === "switch") void refreshMeta();
    // add 的应答带新账号 id（2026-08-21）：调用方用它接力起居中登录引导。
    return typeof out.added === "string" && out.added ? { ok: true, addedId: out.added } : { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 登录会话进行中 UI 轮询用：只刷 cliAccounts（比整份 refreshMeta 轻）。 */
export async function refreshCliAccounts(): Promise<void> {
  const sameSession = metaSessionGuard();
  try {
    const out = await api.getCliAccounts();
    if (!sameSession()) return;
    const cliAccounts = cliAccountsMetaOf(out);
    // 服务端自己换了人（quota-heal）时，账号面先到 ⇒ 旧账号的读数同样当场变空
    useAuthStore.setState((s) => ({ meta: s.meta ? cliUsageForActiveAccounts({ ...s.meta, cliAccounts }) : s.meta }));
  } catch {
    /* 轮询失败静默——下一拍重试 */
  }
}

/**
 * 账号"已登录"判定（2026-08-21 Ethan：状态灯语义重定——绿灯只属于**真登录过**的账号；
 * 添加了还没登录的账号亮红灯引导去登录）。登录证据：邮箱在场（登录时才读得到）或额度
 * 采集成功过；**凭据类失败**（`isCredentialFailure`：not_logged_in / token_* / usage_api_401/403）
 * 是采集层的明确否证，一票否决。判定收口在 shared —— 渲染文件不许直读 quota.error
 * （T131 grade#1 R1 守卫）。
 *
 * T149 review#1 F3 · 这里原来只否证 `not_logged_in`：凭据刷不动（token_*）或刷新后仍被上游拒
 * （401/403）时，只要邮箱还在（登录过一次就存下来了）状态灯照旧是绿的、行级「去登录」入口被吞掉——
 * 用户看到一个"正常"的账号却永远没有读数。凭据死了就是没登录。
 */
export function cliAccountSignedIn(
  account: { email: string | null; quota: CliAccountQuota | null; hasToken?: boolean; tokenExpiresAt?: number | null; signedIn?: boolean },
  now = Date.now(),
): boolean {
  if (isCredentialFailure(account.quota?.error)) return false;
  // W6 review#2 #0 · 令牌账号（`claude setup-token`）：登录成功那一刻就有 `hasToken`，但邮箱读不到、额度也不采
  // （令牌 scope 没有 usage API）—— 令牌在手且未到期本身就是登录证据；到期 / 被 401 拒过由服务端折成
  // `token_expired`，上一行一票否决。不认这一条，Add 流程会把刚登录成功的令牌账号当"没登录"删掉。
  // review#5 #1 · 持令牌的账号只看令牌：到期就是没登录 —— 席位拿到的是 env 令牌（CLI 里它压过文件凭据），
  // 邮箱还留着也救不了；不能落到下一行按邮箱判成「已登录」。
  if (account.hasToken === true) return account.tokenExpiresAt == null || account.tokenExpiresAt > now;
  // gemini 行不读额度、邮箱也可能读不到：服务端带来的 `signedIn`（接入端的 `loggedIn`）就是登录证据。不认这一条，Add 流程会把刚登录成功的 Google 账号当「没登录」删掉。
  return account.signedIn === true || !!account.email || account.quota?.ok === true;
}

/** 账号行显示名：自定义昵称优先；自动名（"Account N"）视为未设昵称 ⇒ 回落邮箱。 */
export function cliAccountDisplayName(account: { label: string; email: string | null }): string {
  const auto = /^Account \d+$/.test(account.label);
  return auto && account.email ? account.email : account.label;
}

/** 账号折叠行显示名（Ethan 2026-08-20 指定形态）：昵称（邮箱）；未设昵称 ⇒ 只邮箱；无邮箱回落昵称/自动名。 */
export function cliAccountRowName(account: { label: string; email: string | null }): string {
  const nickname = /^Account \d+$/.test(account.label) ? null : account.label;
  if (nickname && account.email) return `${nickname} (${account.email})`;
  return account.email ?? account.label;
}

export function sendTyping(active: boolean): void {
  const projectId = useActiveProjectStore.getState().projectId;
  if (projectId) socket?.send({ t: "typing", projectId, active });
}

/** 上翻加载更早的历史消息 —— **按标签页**（audit#1 major）。
 *  游标 = 该页在本地最旧的一条（快照/翻页都是全局数组，但游标、加载位、耗尽位全按页记）；
 *  该页本地一条都没有（快照尾窗没带到）时不带 before，按页取尾窗兜底。
 *  staff 房/老客户端路径 room 恒为默认页，行为与改前等价。 */
const loadingOlderRooms = new Set<string>();
/** review#1 F1 · 返回值让调用方分得清「真翻到了/本来就翻完了」与「这轮被跳过/失败」——
 *  hydrateTaskFeed 只在前者置位补水完成，spinner 才不会在什么都没拿到时提前退场。
 *  既有 fire-and-forget 调用方忽略返回值，行为零变化。 */
export async function loadOlderMessages(roomArg?: string): Promise<"done" | "skipped" | "failed"> {
  const s = useActiveProjectStore.getState();
  const room = roomArg ?? s.activeChatRoom;
  // in-flight 按**项目+页**记（review#1 F1）：切项目瞬间旧项目同页的在途请求不该挡住新项目
  const flightKey = `${s.projectId}:${room}`;
  // 该页历史本来就翻完了 ⇒ 对补水语义就是「完成」
  if (s.projectId && s.historyExhaustedRooms.has(room)) return "done";
  // loading 中屏上画的是本地缓存（陈旧游标）——等 snapshot 校准后再翻
  if (loadingOlderRooms.has(flightKey) || !s.projectId || s.loading) return "skipped";
  const oldest = s.messages.find((m) => roomOfMessage(m) === room);
  loadingOlderRooms.add(flightKey);
  try {
    const older = await api.messages(s.projectId, oldest?.id, 60, room);
    useActiveProjectStore.setState((cur) => {
      // 锚校验：fetch 期间 snapshot 覆盖/他处 prepend 过（该页最旧行已不是发起时
      // 的游标）→ 这批结果基于过期锚，拼上会产生时间线空洞/误锁 exhausted，丢弃
      const curOldest = cur.messages.find((m) => roomOfMessage(m) === room);
      if (cur.projectId !== s.projectId || curOldest?.id !== oldest?.id) return cur;
      const existing = new Set(cur.messages.map((m) => m.id));
      const fresh = older.filter((m) => visibleAfterScreenCut(m) && !existing.has(m.id));
      const exhausted = older.length < 60 || fresh.length === 0;
      const nextExhausted = exhausted ? new Set(cur.historyExhaustedRooms).add(room) : cur.historyExhaustedRooms;
      return {
        // 按页取回的旧批可能比**别页**的现有头部还新——全局数组按时间序归位
        // （页内渲染只看相对序，但 addMessage/秒表等以数组序为时间序，不能裸 prepend）
        messages: [...fresh, ...cur.messages].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        historyExhaustedRooms: nextExhausted,
      };
    });
    return "done";
  } catch {
    /* 静默；下次滚动再试 */
    return "failed";
  } finally {
    loadingOlderRooms.delete(flightKey);
  }
}

/** T205 · 任务面（SCHED/TaskSheet）补水的**可观察**完成位：按项目记「task 房独立补水
 *  已经做过一次」。两端的菊花过渡靠它 —— 组件以它作 loading 初值（同项目重进不再闪菊花），
 *  补水 settle 后置位并由组件 setState 收尾。放 shared：web/iOS 同一份实现，探针可直接驱动。 */
export const hydratedTaskFeeds = new Set<string>();

/** snapshot 就绪（loading 落 false）后 resolve true；期间项目被切走 ⇒ false（这轮作废）。 */
function whenSnapshotReady(projectId: string): Promise<boolean> {
  const s = useActiveProjectStore.getState();
  if (s.projectId !== projectId) return Promise.resolve(false);
  if (!s.loading) return Promise.resolve(true);
  return new Promise((resolve) => {
    const unsub = useActiveProjectStore.subscribe((cur) => {
      if (cur.projectId !== projectId) {
        unsub();
        resolve(false);
      } else if (!cur.loading) {
        unsub();
        resolve(true);
      }
    });
  });
}

/** review#1 F1 · 只有**真拿到过一轮**（fetch 成功或该页本来就翻完）才把项目记为已补水：
 *  快照未就绪时先等（不再撞 `s.loading` 的早退然后照样置位）；失败/被跳过不置位 ——
 *  本次 spinner 仍会收敛（调用方 settle），下次进入任务面自动重试。 */
export async function hydrateTaskFeed(projectId: string): Promise<void> {
  if (hydratedTaskFeeds.has(projectId)) return;
  if (!(await whenSnapshotReady(projectId))) return;
  if ((await loadOlderMessages(TASK_ROOM)) === "done") hydratedTaskFeeds.add(projectId);
}

/** **仅供冒烟**：待发票据的 id 只读视图（销票语义要能被断言，而队列本身刻意不导出）。 */
export function __pendingMeetingIdsForTest(): string[] {
  return pendingMeetingSubmits.map((e) => e.clientId);
}
