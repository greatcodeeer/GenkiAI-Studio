/**
 * WS 连接存活判定 + 断连归因 —— 纯函数，供 Hub 调用、供冒烟直接跑真值表。
 *
 * 为什么单独一份（2026-07-31）：旧实现是**全局 30s tick 上翻一个 alive 布尔** ——
 * 判定精度取决于连接接在 tick 的哪一刻，最快 30s、最慢 60s 就可能被 terminate，
 * 而客户端自己的僵尸检测是 25s ping + 10s pong 超时（约 35s 判死）。两个窗口叠在一起，
 * 肉眼根本分不出"客户端自己放弃了"还是"服务端心跳误杀"。现在按**每条连接自己的时间线**
 * 判定，并且把断连的归因写进日志。
 *
 * 另一处治本：生命迹象取**任意入站帧**，不只是协议 pong。客户端每 25s 会发一帧应用层
 * `{t:"ping"}`，一条正在说话的连接绝不该因为"没回协议 pong"被判死（RN/代理层不保证
 * 自动回 pong）。
 *
 * ## 2026-08-05：判死不再只看「多久没听到」（bugfind #1 / rubric R3）
 *
 * 上面那句「客户端每 25s 会发一帧」是一个**从未被验证的前提**。生产实测把它证伪了：
 * 全量 377 次判死里，**46.4%（175 条）从建立到死一帧都没收到过** ——
 * 它们的 `lifetimeMs` 是 min 75416 / p50 80520 / max 86354，精确死在期限上，
 * 而那 75–85 秒里服务端发了 2 次协议 ping、收到 0 个 pong。
 *
 * 「多久没听到」只是「是不是死了」的**代理**，而代理只在那个前提成立时才等价。
 * 所以现在 terminate 的输入**不止 `lastSeenAt` 一个**：客户端可以**显式声明**自己进了后台
 * （`{t:"appstate", background:true}`，web 的 visibilitychange / RN 的 AppState 触发），
 * 此时沉默不再意味着死 —— 预算放宽到 `WS_DORMANT_MS`。
 *
 * **为什么不加「到期先探一枪、探不到再杀」那一层**：任何入站帧（含协议 pong）都会刷新
 * `lastSeenAt`，所以能走到"到期"的连接必然是**全静默**的，那一枪注定也没有回音 ——
 * 它的净效果只是把判死推迟一个探测窗口，也就是**换个写法把阈值调大**，
 * 而不是真的多了一个输入。宁可不加。
 *
 * **后台预算仍然有界**：`WS_DORMANT_MS` 之后照杀，否则一个声明了后台就再也不出声的
 * 客户端会把连接永久挂在表里。
 */

/** 巡检节拍：判定精度 ≈ 一个 tick，而不是一个 ping 周期。 */
export const WS_TICK_MS = 10_000;
/** 每条连接的协议 ping 间隔（按它自己上一次 ping 起算）。 */
export const WS_PING_MS = 30_000;
/** 多久没有任何生命迹象就判死。取得比客户端 35s 的自检宽一档，让客户端先自己发现。 */
export const WS_DEAD_MS = 75_000;
/**
 * **客户端自己声明在后台时**的沉默预算。
 * 后台的 JS 定时器被节流甚至停摆是客户端源码自己承认的事实
 * （`client/shared/src/stores.ts` 的 visibility 探测注释），拿前台的尺子去量它就是误杀。
 * 仍然有界 —— 声明了后台也不等于可以永久占着一条连接。
 */
export const WS_DORMANT_MS = 600_000;
/** T72：后台心跳按预算到点收割的日志容差窗；覆盖 10s tick + 短时 event-loop 抖动。 */
export const HEARTBEAT_REAP_LOG_WINDOW_MS = 30_000;

export interface WsLivenessState {
  /** 最近一次收到任何东西的时刻（协议 pong 或任意客户端帧） */
  lastSeenAt: number;
  /** 最近一次发出协议 ping 的时刻 */
  lastPingAt: number;
  /**
   * 客户端**自己声明**它进了后台。判死的**第二个输入** ——
   * 没有它的话，「多久没听到」就是唯一依据，而那个代理已被生产数据证伪。
   */
  background: boolean;
}

export type WsLivenessAction = "terminate" | "ping" | "wait";

export function wsLivenessAction(
  conn: WsLivenessState,
  now: number,
  opts?: { pingMs?: number; deadMs?: number; dormantMs?: number },
): WsLivenessAction {
  const pingMs = opts?.pingMs ?? WS_PING_MS;
  const deadMs = opts?.deadMs ?? WS_DEAD_MS;
  const dormantMs = opts?.dormantMs ?? WS_DORMANT_MS;
  // **两个输入**：沉默时长 + 客户端声明的前后台状态。后者能否决前者。
  const limit = conn.background ? dormantMs : deadMs;
  if (now - conn.lastSeenAt >= limit) return "terminate";
  if (now - conn.lastPingAt >= pingMs) return "ping";
  return "wait";
}

export interface WsCloseFacts {
  code: number;
  /** 服务端心跳判死后 terminate 的 */
  killedByHeartbeat: boolean;
  /** 服务端主动 close 的（优雅关停） */
  serverInitiated: boolean;
  /**
   * 这条连接**曾经**产生过任何入站生命迹象（协议 pong 或任意客户端帧）。
   *
   * **不能用 `sinceSeenMs === lifetimeMs` 代替**（rubric R2 红线 1）：判死那一刻这两个值
   * 是分别取 `Date.now()` 算的，实测**相差 1ms**（79278 vs 79279 那一对就是证据），
   * 严格相等的写法会让 `heartbeat_kill_never_seen` 这一类**一条都产生不出来** ——
   * 三个字符串齐全、类型也对，而判据恒假。所以它必须是一个由入站路径**真的置位过**的布尔。
   */
  everSeen: boolean;
}

export type WsCloseCause =
  /** 心跳判死，且这条连接**活过一阵**（曾有入站生命迹象后转静默） */
  | "heartbeat_kill_after_life"
  /** 心跳判死，且这条连接**从建立到死一帧都没收到过** —— 生产实测占判死的 46.4% */
  | "heartbeat_kill_never_seen"
  | "server_shutdown"
  | "auth"
  | "client_clean"
  /**
   * T89 · close code **1005**（No Status Received）—— 对端关得干干净净，只是没带码。
   * 浏览器关标签页/刷新走的就是这条：24h 实测 32 条断开明细里 24 条是它，close code 100% 是 1005
   * （样本 `sinceSeenMs:4, lastInboundType:ping, lifetimeMs:8539146`），占明细 75%、日志字节 11%。
   *
   * **单列一个 cause 而不是并进 `client_clean`**（Ethan 2026-08-13 拍板）：语义上它确实是 clean、
   * 该跟着降 debug；但摘要的 `byCause` 里它得**仍然认得出来**，否则日后再问"关标签页到底多少次"
   * 就没数了 —— 并进去等于用降噪换掉一列事实。
   */
  | "client_no_code"
  | "network_drop"
  /**
   * T180 · **会话从未建立起来**：WS 握手过了，但这条连接**从建立到死一帧都没收到过**，
   * 且对端连 close 帧都没留下（1006）。
   *
   * 它与 `network_drop` 在 close code 上**完全同形**，此前整批混在同一个桶里 ——
   * 而两者是量级完全不同的两个群体（2026-08-24 生产窗口实测：63 条 network_drop 里 44 条
   * 零入站帧、其中 36 条寿命 < 1s；真掉线那一组寿命中位 1,061,433ms ≈ 17.7 分钟）。
   * 典型来源：客户端在握手在途时放手（用户连点 Retry）、边缘超时、以及服务端事件循环
   * 停顿后积压 upgrade 被一次性 accept（`projects.ts` 里 B17 那段注释记的正是这个形状）。
   *
   * **判据里刻意没有 lifetime 阈值**：实测零帧连接最长 38489ms（另有 6540/8107ms 各一条），
   * 拿"短命"去切会把同因的几条重新丢回 network_drop。真正分开两个群体的是"有没有说过话"。
   */
  | "handshake_never_established"
  | "client_other";

/** 心跳判死的两类 —— 摘要与告警要把它们分开看。 */
export const HEARTBEAT_KILL_CAUSES: readonly WsCloseCause[] = [
  "heartbeat_kill_after_life",
  "heartbeat_kill_never_seen",
];

export function isHeartbeatKill(cause: WsCloseCause): boolean {
  return HEARTBEAT_KILL_CAUSES.includes(cause);
}

export type ConnLogLevel = "debug" | "info" | "warn";

/**
 * 一条断连该用什么级别记（grade #1 / R2 反例）。
 *
 * 判据要的是「**默认级别下**仍然答得出**任意一次**断连属于哪一类」，而默认级别是 `info`。
 * 所以三类里**任何一类都不能落在 debug**：`network_drop` 一旦降到 debug，
 * 「哪一次网络断」在默认级别下就只剩摘要里的一个总数 —— 定位不到具体那一次，
 * 而那正是 `ws-hub.ts` 那行注释（上次事故换来的）点名要保住的能力。
 *
 * 真正"常规"到可以只进摘要的，只有**干净关闭**与**优雅关停** —— 它们本来就没有可查性问题。
 */
export function causeLogLevel(cause: WsCloseCause): ConnLogLevel {
  // 还没查清的那个问题，降噪不许把它藏起来
  if (isHeartbeatKill(cause)) return "warn";
  // 会话过期→反复重连，同样是要盯的症状
  if (cause === "auth") return "warn";
  // T89 · `client_no_code`（1005）与 `client_clean` 同属"对端好好关的"，一起降 debug。
  // 它此前落在 `client_other` 兜底桶里走 info，逐条落盘占了断开明细的 75%。
  if (cause === "client_clean" || cause === "client_no_code" || cause === "server_shutdown") return "debug";
  // T180 · `handshake_never_established` 逐条**没有可查内容**：零入站帧 ⇒ `lastInboundType`
  // 恒 null、`clientPings` 恒 0，一条明细能回答的问题和一个计数完全一样。故明细降 debug，
  // **发生量由摘要 byCause 单列承担**（`recordDisconnect` 第一行先记账，降级不影响计数）。
  // 注意这不是"把它藏起来当修好"：并发在途的源头由客户端侧的在途串行化治（见 ws-client.ts），
  // 摘要那一列任何时候都读得出这一小时发生了几条。
  if (cause === "handshake_never_established") return "debug";
  return "info";
}

/**
 * **短命连接的门槛**（T55 引入；T65 起只作语义参照与真值表采样点）：`lifetimeMs` 低于它
 * 曾被当作「重连风暴信号，必须留默认级别」——T65 按 8/9 巡检证据撤销了**后台**那一半
 * （34/35 条噪音正是后台短命 churn），前台短命风暴仍由「前台不降」保护（2026-08-06 毫秒级
 * 风暴那批恰是 background:false，保护不减）。 */
export const SHORT_LIFETIME_MS = 60_000;

/**
 * 一条断连该用什么级别记 —— **归因 + 现场**（T55，比 `causeLogLevel` 多问两层）。
 *
 * `causeLogLevel` 只看归因，于是 `network_drop` 整类恒 info：实测 188 条断连里 140 条是它，
 * 其中「App 切后台、长连接自然掉」这种**没有可查性问题**的常态占大头——摘要的 `byCause`
 * 已经把量聚合了（明细与摘要双份记账正是 T65 的立案证据）。
 *
 * 两类默认**一条都不能降**：
 *  ① 非 `network_drop`——归因本身就是要查的东西；唯一例外是 T72 已经解释清楚的
 *     「后台 heartbeat kill 恰在 600s 预算后的 30s 收割窗」；
 *  ② 前台断开（`background:false`）——用户当时正看着，掉线是他能感知的故障；
 *     毫秒级重连风暴（2026-08-06T01:22:50 那批，寿命 2–16ms、background:false）也靠
 *     这一条保住明细。
 *
 * **T65 · 对 T55「短命不降」承重格的有意反转**（rubric 事实 3，8/9 巡检证据）：T55 曾有
 * ③「lifetimeMs < 60s 一条不降」——当年防的是风暴埋声，但其价值样本恰在前台（靠 ② 已活）；
 * 而 24h 实测 35 条 network_drop 明细里 34 条是**后台**短命 churn（28 条同一 iOS 用户后台
 * 重连，p50 29.7s）。故后台列**整列**退出 info（不论 lifetime）：background=true 的
 * network_drop 只进摘要账，不再逐条落明细。
 */
export function disconnectLogLevel(rec: {
  cause: WsCloseCause;
  background: boolean;
  lifetimeMs: number;
  sinceSeenMs: number | null;
}): ConnLogLevel {
  // T72 · 只降「后台 + 心跳归因 + 命中后台沉默预算后的闭区间 30s」完整交集。
  // 8/10 巡检的 22 条 after_life 全在 600491–609928ms，正是 600s 收割器按 10s tick 开火；
  // 摘要 byCause 已先记全量。窗口下界/上界都包含，窗外一律回到 T61/T55 原级别。
  const sinceSeenMs = rec.sinceSeenMs;
  if (
    rec.background
    && isHeartbeatKill(rec.cause)
    && typeof sinceSeenMs === "number"
    && sinceSeenMs >= WS_DORMANT_MS
    && sinceSeenMs <= WS_DORMANT_MS + HEARTBEAT_REAP_LOG_WINDOW_MS
  ) return "debug";

  // T61 · **心跳收割的常态一格降级**（对 T55「heartbeat kill 不许藏」的**单格**收窄）。
  // 依据 8/8 巡检：err 54 行里 11 条是 `heartbeat_kill_after_life`+`background:true`——
  // 「App 切后台、长连接被心跳收割」这种**已经活过、也已经解释得清**的常态，占着 err 通道
  // 却没有可查性。把**恰好这一格**降 info 走 out（现场字段一个不减，摘要 byCause 已聚合其量）。
  //   **不许顺手多降的两类**（T72 rubric R2）：
  //   · 79.615s 的快速 `heartbeat_kill_never_seen`——未命中 600s 收割窗，仍是待查异常；
  //   · **任何前台** heartbeat kill（background:false）——用户当时正看着，掉线他能感知。
  //   这两类必须留 warn 进 err。只问 cause、background 或窗口任一维都会把阴性样本吞掉。
  if (rec.cause === "heartbeat_kill_after_life" && rec.background) return "info";

  const base = causeLogLevel(rec.cause);
  if (base !== "info") return base; // warn / debug 的归因不受本规则影响
  if (rec.cause !== "network_drop") return base; // ①
  if (!rec.background) return base; // ②（前台不降 —— 毫秒级风暴的保护层）
  return "debug"; // T65：后台 network_drop 整列降 debug（不论 lifetime），摘要 byCause 记全量账
}

/** 断连归因 —— 日志里那一列，用来回答"这条是谁挂的"。 */
export function wsCloseCause(f: WsCloseFacts): WsCloseCause {
  // 误杀分两类：**活过一阵**与**从没出过声**。后者此前与前者共用 `server_heartbeat`，
  // 于是那 46.4% 在日志里完全看不见 —— 而它们恰恰是还没查清的那一类。
  if (f.killedByHeartbeat) return f.everSeen ? "heartbeat_kill_after_life" : "heartbeat_kill_never_seen";
  if (f.serverInitiated) return "server_shutdown";
  if (f.code === 4401) return "auth";
  // 1000 正常 / 1001 going away（浏览器关标签、页面跳转，以及客户端自己的僵尸检测重拨）
  if (f.code === 1000 || f.code === 1001) return "client_clean";
  // 1005 = No Status Received：**收到了** close 帧，只是没带码（浏览器关标签页/刷新的常态）。
  // 与 1006 是两回事——那个是压根没收到帧。放在 1006 之前只为读起来挨着，判据互斥、顺序无关。
  if (f.code === 1005) return "client_no_code";
  // 1006 = 根本没收到 close 帧：TCP 被掐了 / 进程没了 / 中间层超时
  if (f.code === 1006) {
    // T180 · 在判"网络断了"之前先问一句：**这条连接说过话没有**。
    // `everSeen` 与 `inboundFrames` 同在 `ws-identity.ts` 的 `markInbound()` 里一起置位
    // （`everSeen = true` 与 `inboundFrames += 1` 相邻两行），故 `!everSeen` 就是
    // 「inboundFrames === 0」这一事实本身，不是它的近似。
    // **只在这一支分家**：1000/1001/1005 那几档的对端是**留了 close 帧的**（说过话了），
    // 本档要从 `network_drop` 里切出来的是"从头到尾一声没吭"的那一批。
    return f.everSeen ? "network_drop" : "handshake_never_established";
  }
  return "client_other";
}
