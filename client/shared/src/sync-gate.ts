import { useRef } from "react";
import { useActiveProjectStore, useAuthStore, useConnectionStore, useProjectsStore } from "./stores.js";
import { nowMs } from "./retry-schedule.js";
import { useDelayedFlag } from "./use-delayed-flag.js";
import { useMinLoading } from "./use-min-loading.js";
import { useRetryCountdown } from "./use-retry-countdown.js";
import { isImmediatePhase, isSoftOverlayPhase, resolveOverlayPhase, type OverlayPhase } from "./overlay-phase.js";

export type { OverlayPhase } from "./overlay-phase.js";

/**
 * 连接遮罩的**唯一判据**（2026-07-29）—— web `ConnectionOverlay` 与 iOS `ReconnectOverlay`
 * 都从这里取状态，两端不各算一份。
 *
 * 之前两端各写一套：web 在 `ConnectionOverlay.useConnectionState()`、iOS 直接写在组件里。
 * 那时判据只有"断没断"，两份还能靠人工同步；这次加进来的语义（回前台先盖上、快照没回来
 * 就还在同步中、两道超时兜底）任何一处分叉都会变成"一端锁死一端放行"，必须同源。
 *
 * 语义从「断线才显示」改为「**连接未经证实就先盖上**」（Ethan 2026-07-29）：
 * - 回前台 → `markResume()` 立刻把 `probing` 打开 → 遮罩 Syncing，不等 1.2s 宽限（刚打开的连接除外：不探测，不盖）；
 * - pong 回来 → 落幕（最短显示 350ms，见 `MIN_SHOW_MS`）；
 * - 探测失败 → `ready` 翻 false，遮罩**不落幕**、直接换成 Reconnecting + 倒计时；
 * - 1.2s 宽限只留给**非 resume** 的普通抖动（T18 用户拍板的场景不能一刀砍）。
 *
 * 2026-08-28（Meng 拍板）：**软相位不再全屏盖**。`syncing` / `reconnecting` 从遮罩出口
 * 挪到 `connBusy` 出口（chat 区发送键 disabled + 三柱动画），用户输入/浏览不被打断；
 * 全屏遮罩只留给硬相位（hydrating / connecting 首连 / stopped / fatal / updating）。
 * 「该不该亮」的判据机械一行未动 —— 变的只是亮在哪儿。
 */

/** 断线多久才浮出遮罩：只对**非 resume** 的普通抖动生效。 */
export const GRACE_MS = 1200;
/**
 * 遮罩最短停留。常态 resume 的 pong 往返只有几十毫秒，不给最短显示就是"闪一帧"——
 * 比不显示更难受。用既有 `useMinLoading`（它管的正是"最短停留"）。
 */
export const MIN_SHOW_MS = 350;

export interface OverlayState {
  /**
   * 遮罩显不显示 —— 同时也是「底层该不该被 inert 掉」的唯一判据。
   * 2026-08-28（Meng 拍板）起只对**硬相位**为真：软相位（syncing / reconnecting）
   * 不再全屏盖，改走下面的 `connBusy` 由 Composer 发送键表达 —— 用户输入全程不被打断。
   */
  show: boolean;
  /**
   * 软相位在忙（syncing / 断线重连中，含最短停留的尾巴）：chat 区发送键该 disabled 并
   * 换成三柱同步动画。与 `show` 互斥 —— 同一套「该不该亮」的机械（立即/宽限/最短停留/续亮）
   * 算出一个总闸，再按相位软硬分流到两个出口，两边不可能同时亮、也不可能都不亮着丢状态。
   */
  connBusy: boolean;
  phase: OverlayPhase;
  /** `syncing` 阶段的项目名；null = 没有活跃项目（文案退化成 workspace） */
  syncingProjectName: string | null;
  /** `reconnecting` 阶段距下一次自动重拨的秒数；null = 这一发正在拨 */
  countdown: number | null;
  authError: string | null;
  /** 本会话曾经连上过（决定 Reconnecting / Connecting 的措辞） */
  everReady: boolean;
  /** T157 · `updating` 阶段：本机版本 → 目标版本（文案用）；非更新阶段为 null */
  updatingVersion: { from: string; to: string | null } | null;
}

/** 服务端宣告这些态时，断线就是更新引起的（`hostUpdate` 帧 / auth.ok 携带）。 */
export const UPDATING_STATES: ReadonlySet<string> = new Set(["snapshotting", "switching", "restarting"]);

export function useOverlayState(): OverlayState {
  const hydrated = useAuthStore((s) => s.hydrated);
  const token = useAuthStore((s) => s.token);
  const authError = useAuthStore((s) => s.authError);
  const ready = useConnectionStore((s) => s.ready);
  const probing = useConnectionStore((s) => s.probing);
  const syncPending = useConnectionStore((s) => s.syncPending);
  const retryExhausted = useConnectionStore((s) => s.retryExhausted);
  const resumeGuardUntil = useConnectionStore((s) => s.resumeGuardUntil);
  const hostUpdate = useConnectionStore((s) => s.hostUpdate);
  const activeId = useActiveProjectStore((s) => s.projectId);
  const projects = useProjectsStore((s) => s.projects);
  const countdown = useRetryCountdown();

  /**
   * **「曾经连上过」按 token 记，不能用裸布尔**（web review #1 @ `82bc4a7`）：本 hook 的宿主
   * 组件挂在登录判断之外、登出再登录都不卸载，而 `completeLogin` 是先写 token 再 `connectStudio()`。
   * 裸布尔会让上个会话的 true 活到新会话，于是新会话的**首次**连接被谎称成 Reconnecting，
   * 且会走进 1.2s 宽限分支 —— 空工作区裸奔 1.2 秒，正是 T22 要消灭的场景。
   */
  const readyToken = useRef<string | null>(null);
  if (ready && token) readyToken.current = token;
  const everReady = !!token && readyToken.current === token;

  const fromResumeAt = resumeGuardUntil > 0 && nowMs() < resumeGuardUntil;
  /**
   * **真实相位交给纯函数算**（`overlay-phase.ts`），这里只管把它接到 React 的节拍上。
   * 判据混在 hook 里就只能靠帧序推断，冒烟喂不动 zustand + React。
   */
  const realPhase = resolveOverlayPhase({
    hydrated,
    hasToken: !!token,
    ready,
    probing,
    syncPending,
    retryExhausted,
    hasAuthError: !!authError,
    everReady,
    updating: !!hostUpdate && UPDATING_STATES.has(hostUpdate.state),
  });

  /** 立刻显示的理由（不吃宽限） */
  const immediate = isImmediatePhase(realPhase, everReady, fromResumeAt);
  const reconnecting = realPhase === "reconnecting" || realPhase === "connecting" || realPhase === "stopped";
  // 宽限只给「连过又断了、且不是 resume 捅出来的」——切网/锁屏回来常常不到一秒就好，
  // 一断就弹会把无关抖动糊到脸上（T18 用户拍板）
  const graced = useDelayedFlag(reconnecting && !immediate, GRACE_MS);

  /**
   * **宽限只作用于「隐藏 → 显示」的跃迁**（bugfind #1 @ `f23d1e4c` 的治本第 2 条）。
   *
   * 它的语义一直是「要不要为这一下抖动**浮出**遮罩」。但旧写法把它当成了持续判据，于是
   * **已经亮着**的遮罩也会被它按下去：`syncing`（恒 immediate）→ 普通断线的 `reconnecting`
   * （`!everReady || fromResume` 都不成立 ⇒ 非 immediate）那一下，`immediate` 落而 `graced`
   * 还要等 1.2s，`show` 被 `useMinLoading` 兜 350ms 之后直接掉 false ——
   * `ReconnectOverlay` 的 `if (!show) return null` 把**整个遮罩卸载**，脉冲环 cleanup 归零，
   * 等宽限到期再挂回来从头播。**实测这个缺口有 853ms**（≈ GRACE 1200 − MIN_SHOW 350）：
   * 用户看到的根本不是"动画重置"，是遮罩整块消失了将近一秒再回来。
   *
   * 所以：只要**上一帧还显示着**且此刻**仍有显示的理由**（`realPhase != null`），就直接续上。
   * 隐藏状态下的首次浮出仍照旧吃宽限 —— T18 那条「无关抖动不糊脸」没有被削弱。
   */
  const wasShown = useRef(false);
  const stayShown = wasShown.current && realPhase !== null;
  // 最短停留：常态 resume 只亮几十毫秒，不兜住就是闪一帧
  const lit = useMinLoading(immediate || graced || stayShown, MIN_SHOW_MS);
  wasShown.current = lit;

  /**
   * **latch 上一个真实相位**（review #2 @ `153bd9c1` 的 finding）。
   *
   * `show` 被最短停留多兜住 350ms，那段尾巴里 `realPhase` 已经是 `null`。初版在那儿兜底成
   * `"syncing"`，于是**登出态冷启动**（水合完成但没有 token）会显示「Syncing your
   * workspace…」——根本没有 workspace 在同步，是一句不成立的话。改成沿用刚才那个真实相位：
   * 落幕动画显示的仍是它自己刚才在说的事，既不闪回也不撒谎。
   */
  const lastPhase = useRef<OverlayPhase>("hydrating");
  if (realPhase) lastPhase.current = realPhase;
  const phase: OverlayPhase = realPhase ?? lastPhase.current;

  /**
   * **出口分流**（2026-08-28 Meng：去掉 syncing/断线的全屏遮罩，不打断用户输入）：
   * 「该不该亮」仍由上面那一套机械算出唯一总闸 `lit`（立即/宽限/最短停留/续亮全保留 ——
   * syncing→reconnecting 的连贯性照旧由 stayShown 兜住，只是现在连贯的是发送键的忙态）；
   * 按（latch 过的）相位软硬分流：软相位喂 `connBusy`（Composer 发送键），硬相位喂 `show`
   * （全屏遮罩 + inert）。用 latch 后的 phase 分流，落幕尾巴才跟着它自己刚说的那件事走。
   *
   * `contentBehind`（2026-08-28 Meng 二批：冷启动首连不再盖真实缓存）：projects 非空
   * = UI 缓存已把上次的工作区水合上屏（`hydrateUiCache` 先于 `hydrated` 置真，见
   * stores.ts 水合序）或 auth.ok 已到 —— 首连 `connecting` 此时归软；首次登录 / 换账号
   * 无缓存时 projects 为空，照旧全屏遮罩（T22 的空白裸奔不回退）。
   */
  const soft = isSoftOverlayPhase(phase, projects.length > 0);
  const show = lit && !soft;
  const connBusy = lit && soft;

  const syncingProjectName = activeId ? (projects.find((p) => p.id === activeId)?.name ?? null) : null;

  const updatingVersion = hostUpdate && UPDATING_STATES.has(hostUpdate.state) ? { from: hostUpdate.version, to: hostUpdate.targetVersion } : null;

  return { show, connBusy, phase, syncingProjectName, countdown, authError, everReady, updatingVersion };
}
