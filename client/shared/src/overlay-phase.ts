/**
 * 遮罩相位的**纯判据**（2026-07-29）—— 从 `sync-gate.ts` 抽出来，零 import。
 *
 * 抽离有两个理由，都不是为了好看：
 * ① **可证伪**：`sync-gate` 那个 hook 依赖 zustand + React，冒烟喂不动；纯函数可以用
 *    Node 原生 strip-types 直接跑源码逐个断言（同仓 `retry-schedule.ts` / `composer.ts` 的老规矩）。
 * ② **没有兜底分支可落**：初版把相位写成一串三元、末尾兜底成 `"syncing"`，于是
 *    **登出态冷启动**（`hydrated=true` 但没有 token）四个判据全 false，落进兜底 →
 *    最短停留那 350ms 里显示「Syncing your workspace…」，而根本没有 workspace 在同步
 *    （review #2 @ `153bd9c1` 的 finding）。现在没有"真实相位"就明说 `null`，由调用方
 *    latch 上一个真实相位，不许猜。
 */

export type OverlayPhase =
  /** 会话水合中（还不知道有没有登录态） */
  | "hydrating"
  /** 本会话首次连接 */
  | "connecting"
  /** 连过又断了，正在自动重连（带倒计时） */
  | "reconnecting"
  /** 自动重连预算用尽，等用户手动点 */
  | "stopped"
  /** 连上了但还没同步完（回前台探测中 / 快照未回） */
  | "syncing"
  /** 终态：令牌被吊销之类，重连救不回来 */
  | "fatal"
  /** T157 · 租户机正在自更新（切换 + 重启期间）；完成后客户端自动重连 */
  | "updating";

export interface PhaseInput {
  hydrated: boolean;
  /** 有没有会话令牌（登出态为 null/空） */
  hasToken: boolean;
  /** WS 已 ready（auth.ok 到了） */
  ready: boolean;
  /** 回前台后的存活探测在途 */
  probing: boolean;
  /** 活跃项目的快照还没回来 */
  syncPending: boolean;
  /** 自动重连预算已耗尽 */
  retryExhausted: boolean;
  /** 令牌被吊销之类的终态错误 */
  hasAuthError: boolean;
  /** 本会话曾经连上过（决定 Reconnecting / Connecting 的措辞） */
  everReady: boolean;
  /** T157 · 服务端宣告的自更新在途（snapshotting / switching / restarting）。缺省 false（老服务端）。 */
  updating?: boolean;
}

/**
 * 当前**真实**相位；`null` = 此刻没有任何理由显示遮罩。
 *
 * 返回 `null` 而不是随便挑一个，是这次修复的核心：遮罩的 `show` 会被最短停留
 * （`useMinLoading`）多兜住 350ms，那段尾巴里真实理由已经消失。以前落进兜底就等于
 * **对用户说了一句不成立的话**；现在调用方拿到 `null` 就沿用上一个真实相位（落幕动画
 * 显示的仍是刚才那件事），既不闪也不撒谎。
 */
export function resolveOverlayPhase(i: PhaseInput): OverlayPhase | null {
  if (!i.hydrated) return "hydrating";
  // 未登录时不接管：登录页有它自己的连接态提示
  if (!i.hasToken) return null;
  if (!i.ready) {
    if (i.hasAuthError) return "fatal";
    if (i.retryExhausted) return "stopped";
    // T157 · 自更新导致的断线：文案说「正在更新」而不是「重连中」。终态（fatal/stopped）仍优先 ——
    // 更新把机器搞坏时用户必须拿回"手动重试"的把手，不能被一句 Updating 永远盖住。
    if (i.updating) return "updating";
    return i.everReady ? "reconnecting" : "connecting";
  }
  // 连着但服务端已宣告切换在途：立刻盖上（下一秒就断），比 syncing 更靠前
  if (i.updating) return "updating";
  if (i.probing || i.syncPending) return "syncing";
  return null;
}

/**
 * **软相位**（2026-08-28 Meng 拍板：去掉 syncing 的全屏遮罩）：软相位不盖全屏遮罩，
 * 改由 chat 区 Composer 的发送键表达（disabled + 三柱同步动画），用户的输入/浏览全程
 * 不被打断；其余页面靠各自既有的页面内加载指示（projectDataPending 等）。
 *
 * `syncing` / `reconnecting` 恒软。`connecting`（本会话首连）**看底下有没有内容**
 * （2026-08-28 Meng 二批：iOS 冷启动被系统杀进程是常态，`everReady` 存内存必然归零，
 * 每次点开 App 都吃一发首连遮罩 —— 而 chat/UI 缓存早已在连接发起前把上次的项目列表
 * 水合上屏，遮罩盖住的是真实内容，不是 T22 那个空工作区）：
 * `contentBehind=true`（缓存水合出了项目列表）→ 软；false（首次登录 / 换账号无缓存）
 * → 硬，T22 的空白裸奔场景不回退。
 *
 * 全屏遮罩只留给**硬相位**——底下真的没内容可看、或没有自动恢复路径、必须给用户把手的那些：
 * `hydrating`（水合中）/ `connecting` 且底下无内容 /
 * `stopped`（重连预算耗尽，手动 Retry 的把手只住在遮罩上）/ `fatal`（要重新登录）/
 * `updating`（租户自更新，T157：说清"正在更新"，完成自动回连）。
 *
 * 注意软/硬相位的判定**必须在这里按相位分**，不能由调用方各自比字符串 ——
 * 那就是两端各写一份判据的旧病（本文件头注里点名的"一端锁死一端放行"）。
 * `contentBehind` 是**必填**（T186 同款纪律：选填缺省就是给调用方留"忘了供给也编译"的后门）。
 */
export function isSoftOverlayPhase(phase: OverlayPhase | null, contentBehind: boolean): boolean {
  if (phase === "syncing" || phase === "reconnecting") return true;
  return phase === "connecting" && contentBehind;
}

/** 有没有"立刻显示"的理由（不吃 1.2s 宽限）。`fromResume` = 这次断线是 resume 探测捅出来的。 */
export function isImmediatePhase(phase: OverlayPhase | null, everReady: boolean, fromResume: boolean): boolean {
  if (phase === null) return false;
  if (phase === "hydrating" || phase === "fatal" || phase === "syncing" || phase === "updating") return true;
  // 重连三态（connecting / reconnecting / stopped）：本会话没连上过就立刻显示（那时底下
  // 本来就没有内容可看）；连上过的普通抖动吃宽限，除非是 resume 探测捅出来的
  return !everReady || fromResume;
}
