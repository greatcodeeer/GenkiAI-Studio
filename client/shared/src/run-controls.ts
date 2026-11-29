/**
 * **Auto-Run 三颗按钮（play / pause / stop）的唯一判据**（T44）。
 *
 * ## 为什么下沉到 shared
 * T44 把 iOS 的 run bar 改成了顶栏右上角的常驻按钮组（Ethan 2026-08-01 拍板：
 * 三个一直都在、不可用的置灰），web 同步改成同形。**三个按钮什么时候能按**这件事
 * 一旦两端各写一份，必然漂开 —— 本仓刚在 T42（cron 闸）、T43（MCP 诊断）连着两轮
 * 栽在"只修了两个实现里的一个"。这里连同**可跑条数怎么数**一起收进来：
 * 那条规则（`pending` 且**不是**未落地的本地乐观行）此前在两端各抄了一遍。
 *
 * ## 常驻按钮组带来的一个新问题：play 到底跑哪一类
 * 按钮组挪到**屏幕顶栏**之后，它离 Bug/Feature 切换就远了。而暂停中再点 play，
 * 服务端的语义是"接着刚才那条跑"（auto-run.ts：`Use Continue or start the run again
 * to resume`）—— 如果这时按"你正在看的那一类"去发，就会在暂停 bug 的情况下开跑 feature。
 * 所以 play 的目标类型由 `playTargetType` 决定，**可跑条数也必须按那个类型数**
 * （按"正在看的那一类"数会算出一个跟即将发生的事无关的数）。
 */
import { UNRESOLVED_QUEUE_STATUSES, type QueueItem, type QueueItemStatus, type QueueItemType, type RunStateKind } from "./types.js";

export type RunControlKey = "play" | "pause" | "stop";

/** 不能按的原因；**端上翻成自己的文案**（iOS 直出英文、web 走 i18n），这里只给稳定的码。 */
export type RunControlReason = "ok" | "busy" | "empty" | "running" | "not-running" | "stopping" | "starting";

export interface RunControl {
  enabled: boolean;
  reason: RunControlReason;
  /**
   * **这颗按钮代表的请求正在进行中，界面上要持续脉冲**（T49）。
   *
   * 需求原话：「pause/stop 要持续闪烁，不然看不出状态」。它跟 `enabled` 是**两件事**：
   * `enabled` 说的是"还能不能点"，`pulsing` 说的是"你点的那件事还没完" ——
   * 两者可以同时为真的反面（`stopping` 时三颗全禁用，而 stop 那颗正应该脉冲）。
   *
   * 判定放在这个纯函数里而不是两端各写一份，理由与 `enabled` 完全相同：
   * 将来 `RunStateKind` 加一个状态、或"未决"的表达方式一改，两端各写会必然只改到一端
   * （T42 cron 闸、T43 MCP 诊断连着两轮栽在这上面）。
   */
  pulsing: boolean;
}

export type RunControlSet = Record<RunControlKey, RunControl>;

/**
 * 队列里**真正可跑**的条数。
 *
 * 两条规则，此前两端各抄一遍：
 * ① 只算 `pending`（`archived` / `done` / `failed` 天然不在其中）；
 * ② **排除还没落地的本地乐观行**（bugfind #2）—— 服务端还没有这条 row，
 *    为它把 play 点亮，点下去只会开一趟跑不到它的车。
 */
export function runnablePending(queue: readonly QueueItem[], type: QueueItemType): number {
  return queue.filter((q) => q.type === type && q.status === "pending" && !q.localSave).length;
}

/**
 * 点 play 时该跑哪一类。
 *
 * 跑着 / 暂停着的时候，认**那一轮自己的类型**（`run.itemType`），不认"你正在看哪一类" ——
 * 否则暂停 bug、切到 feature 页签、再点 play，会莫名其妙开一趟 feature。
 * 空闲时才用当前视图的类型（这时 play 的语义就是"开跑我在看的这一类"）。
 */
export function playTargetType(run: { state: RunStateKind; itemType?: QueueItemType }, viewing: QueueItemType): QueueItemType {
  if (run.state === "running" || run.state === "paused" || run.state === "stopping") return run.itemType ?? viewing;
  return viewing;
}

/**
 * 在飞的这一轮属于**另一类**页签时，返回那一类；就在当前页签（或没有在飞的轮）⇒ `undefined`。
 *
 * 三颗按钮跟着 run 走（`playTargetType`），列表却跟着页签走 —— 看着 Feature、跑着 Bug 时，
 * 按钮组亮着、下面是一张空列表，看不出这几颗钮在管谁（Ethan 2026-09-22）。端上据此画一行
 * 「在另一类跑着」的指路条。口径**就是** `playTargetType` 的那一组（running / paused / stopping）：
 * 指路条说的正是"这几颗钮此刻管的不是你在看的这一类"，两者不能各认一套。
 */
export function runElsewhereType(run: { state: RunStateKind; itemType?: QueueItemType }, viewing: QueueItemType): QueueItemType | undefined {
  const target = playTargetType(run, viewing);
  return target === viewing ? undefined : target;
}

/**
 * **这一行此刻能不能拖着重排**（T154 起；T161 收窄到逐项；2026-08-26 活水语义再收窄）——
 * 两端拖拽入口与锁图标的**唯一**判据。
 *
 * 锁 ⟺ 这个 item 是**当前正在跑的那一组**的成员（`currentItemIds` / `currentItemId`）。
 *
 * **"冻结批次"已废**（Meng 2026-08-26 拍板）：Auto-Run 的选件改成每轮重读现场 ——
 * 晚加的 pending 一样会被跑到、顺序随时可调，"批次成员"这个集合不复存在，`batchItemIds`
 * 也随之从 RunState 撤掉。运行中真正不能动的只有**正在跑的那几条**：它们已经 `running`，
 * 服务端编辑/删除本来就拒（`item_running`），这里让拖拽口径与之对齐。
 * 其余 item（包括 run 期间新增的、暂停期间的全部 pending）拖动只影响"下一轮选谁"，
 * `nextGroup()` 每轮按现场 `orderIdx` 重选，不存在可被拖坏的冻结顺序。
 *
 * 这里只回答"锁没锁"。**行首那一格画什么**（web 内联 svg / iOS `SvgXml`）由各端自己渲染，
 * 但**图标与拖拽入口必须吃同一个返回值** —— 只换图标不关手势，锁就是形同虚设；
 * 只解锁图标不开手势，用户看得见却拖不动。
 */
export function queueReorderLocked(run: { state: RunStateKind; currentItemIds?: string[]; currentItemId?: string | null }, item: { id: string }): boolean {
  if (run.state === "idle") return false;
  const runningIds = run.currentItemIds ?? (run.currentItemId ? [run.currentItemId] : []);
  return runningIds.includes(item.id);
}

/**
 * T211 · 重排的**钉住归并**：锁定行（运行批次成员）在任何重排结果里都保持它此刻的槽位 ——
 * UI 层的 `queueReorderLocked` 只关得住"从锁定行起拖"，关不住"把别的行拖过锁定行"：
 * 那种 payload 会把锁定行的新位置一并写进去（bugfind：WS 路径又不带 rejectRunning，
 * 于是 orderIdx 落库、相位切换一广播，用户看到"运行中的第一条自己变位"）。
 * 这里把契约收成一个纯函数：`orderedIds` 里锁定行的位置**一律作废**，改回它们在
 * `currentIds` 里的原槽位；其余 id 按 `orderedIds` 的相对序填进剩余槽位。
 * 两端 `reorderQueue` 发送前经它归一，服务端写路径再兜一层（防旧客户端）。
 */
export function pinLockedInOrder(currentIds: readonly string[], orderedIds: readonly string[], isPinned: (id: string) => boolean): string[] {
  const current = [...currentIds];
  const known = new Set(current);
  // 名单内的可动行：按所发相对序，**只在它们自己此刻占的槽位内**换序；
  // 锁定行与名单外的可动行（乐观本地行被过滤等）一律原槽不动 —— 与服务端写路径的
  // 归并逐字同型（一份契约两端各执一层）。
  const listed = orderedIds.filter((id) => known.has(id) && !isPinned(id));
  const listedSet = new Set(listed);
  let li = 0;
  return current.map((id) => (listedSet.has(id) ? listed[li++]! : id));
}

/**
 * T249 · **一次性置顶**（Ethan 2026-09-10 拍板：无置顶状态位、无取消置顶）。
 * 目标行落到**它所在列表（同 `type`）的未解决分区里第一个非锁定槽位**：锁定行（在跑批次成员，`queueReorderLocked`）
 * 保持它此刻的槽位且仍在其上；已了结行（done / cancelled / archived）占着上面的槽位也不算数 —— 显示是
 * `sortQueueForDisplay` 的「未解决在上」分区，用户看到的「最前」就是这一格；其余可动行相对序不变、另一类型的行相对序不变。
 * 没有在跑项 ⇒ 落到该列表最前（全量序里第一个可动槽位）。`id` 不在队列里、本身锁定、或已经在那一格 ⇒ 原序原样返回（调用方据此不发帧）。
 * 两端置顶按钮都只调它再走 `reorderQueue(full)`：协议 / 服务端 T211 归并 / 显示排序全部复用，不新增字段。
 */
export function pinQueueItemToTop<T extends { id: string; type: QueueItemType; status: QueueItemStatus }>(
  queue: readonly T[],
  id: string,
  isLocked: (item: T) => boolean,
): string[] {
  const ids = queue.map((q) => q.id);
  const target = queue.find((q) => q.id === id);
  if (!target || isLocked(target)) return ids;
  const rest = queue.filter((q) => !isLocked(q) && q.id !== id);
  // 同列表未解决分区里、目标行之外的第一条可动行 —— 目标行就插在它前面（占它的槽位，它与其后的可动行各退一格）
  const at = rest.findIndex((q) => q.type === target.type && UNRESOLVED_QUEUE_STATUSES.has(q.status));
  if (at < 0) return ids;
  const next = [...rest.slice(0, at).map((q) => q.id), id, ...rest.slice(at).map((q) => q.id)];
  let i = 0;
  return queue.map((q) => (isLocked(q) ? q.id : next[i++]!));
}

export interface RunControlsInput {
  runState: RunStateKind;
  /**
   * **服务端广播的**「已请求暂停、当前 item 还没跑完」（`RunState.pauseRequested`）。
   *
   * 必须来自 `RunState`，**不能**是端上记住的"我点过 pause" —— 后者别的成员看不到、
   * 刷新一次就没了，而服务端那边请求其实还未决（T49 R1）。
   * 服务端只在**真的受理**时置位（`pause()` 对非 running 早返回），所以它同时是
   * "这次请求被接受了"的凭证：拒绝掉的点击不会让任何东西脉冲。
   */
  pauseRequested?: boolean;
  /** 服务端 RunState.canContinue；允许暂停执行在零 pending 时继续完成结算。 */
  canContinue?: boolean;
  /** 服务端 RunState.continuableTypes；idle 时只能续跑 targetType 对应的挂起执行。 */
  continuableTypes?: readonly QueueItemType[];
  targetType?: QueueItemType;
  /** AI 车道被占着（`aiLaneBusy`）。不再禁用 play（2026-08-18）：只把 play 的 reason
   *  标成 "busy"，供端上把提示词换成"将排队、当前对话结束后自动开始"。 */
  busy: boolean;
  /** **`playTargetType` 那一类**的可跑条数，不是当前视图那一类的。 */
  pendingOfTarget: number;
  /** T245 · 本端刚点了 Run、服务端 `run{running}` 还没到（`runLiveState` 判 starting）⇒ play 不许再点（防连点两发 run.start）。
   *  只影响 idle / paused 那一行的 play；running / stopping 的表原样。 */
  startRequested?: boolean;
}

/**
 * 三颗按钮各自能不能按。
 *
 * | runState | play | pause | stop |
 * |---|---|---|---|
 * | idle     | 有可跑项或目标类型有挂起执行（AI 忙时照样可按） | ✗ 没在跑 | ✗ 没在跑 |
 * | running  | ✗ 已经在跑 | ✓ | ✓ |
 * | paused   | 有可跑项或服务端允许 Continue | ✗ 已经暂停了 | ✓ **停掉这一轮** |
 * | stopping | ✗ | ✗ | ✗ 已经在收尾 |
 *
 * **脉冲**（T49，`pulsing`）只有两格为真：`running` 且 `pauseRequested` → pause 那颗；
 * `stopping` → stop 那颗。其余一律 false ——「请求未决」才脉冲，「最近点过」不算。
 *
 * `paused` 那一行的 stop 必须是**可按**的：服务端对 paused 有专门的同步终局
 * （auto-run.ts `stop()` 里 `ctl.state === "paused"` 那一支），暂停之后不给 stop
 * 就只剩"再跑一趟"这一条出路。
 */
export function runControls(input: RunControlsInput): RunControlSet {
  const { runState, busy, pendingOfTarget, pauseRequested, startRequested, canContinue, continuableTypes, targetType } = input;
  if (runState === "stopping") {
    return {
      play: { enabled: false, reason: "stopping", pulsing: false },
      // **stop 正在进行中 → 它自己脉冲**（T49）。禁用与脉冲同时为真是对的：
      // 禁用说"别再点了"，脉冲说"你点的这件事还在收尾"。
      pause: { enabled: false, reason: "stopping", pulsing: false },
      stop: { enabled: false, reason: "stopping", pulsing: true },
    };
  }
  if (runState === "running") {
    // **点哪颗脉冲哪颗**（T49 R3）：pause 未决时只有 pause 脉冲，stop 不跟着闪 ——
    // 整组一起闪与什么都不闪在信息量上等价，分不出你点的是哪一个。
    const pausePending = pauseRequested === true;
    return {
      play: { enabled: false, reason: "running", pulsing: false },
      pause: { enabled: true, reason: "ok", pulsing: pausePending },
      stop: { enabled: true, reason: "ok", pulsing: false },
    };
  }
  // paused 可继续当前执行；idle 可继续被另一类型遮住的执行，均须服务端按目标确认。
  // **这两个状态下没有未决请求**：paused 说明 pause 已被解析（服务端收口时把标记清了），
  // idle 说明什么都没在跑。于是三颗都不脉冲 —— 判据是"请求未决"，不是"最近点过"。
  //
  // **AI 车道忙不再禁用 play**（2026-08-18 Ethan 拍板）：busy 时点击照样受理 ——
  // 服务端 start() 的第一个引擎轮走 runExclusive 排队，当前 chat 轮一结束自动开跑，
  // 编排器在聊天里播报"排队等当前对话收尾"。原来禁用的理由（bugfind #1 (B)：点了
  // 卡在等锁却毫无表示）由那条播报 + run 状态广播补齐。`reason` 仍标 "busy"：
  // enabled 与 reason 是两件事——端上可以用它把提示词换成"将排队自动开始"。
  const canResume = (runState === "paused" && canContinue === true) ||
    (runState === "idle" && targetType !== undefined && continuableTypes?.includes(targetType) === true);
  const play: RunControl = startRequested === true
    ? { enabled: false, reason: "starting", pulsing: false } // T245：请求在途，等服务端那一帧
    : pendingOfTarget === 0 && !canResume
      ? { enabled: false, reason: "empty", pulsing: false }
      : { enabled: true, reason: busy ? "busy" : "ok", pulsing: false };
  return {
    play,
    pause: { enabled: false, reason: "not-running", pulsing: false },
    stop: { enabled: runState === "paused", reason: runState === "paused" ? "ok" : "not-running", pulsing: false },
  };
}

/** 点下 Run 到服务端 `run{running}` 帧到达之间，本地「已请求」标记的有效期；超时按「没起来」处理（清标记 + 吐司）。 */
export const RUN_START_ACK_TIMEOUT_MS = 20_000;

export type RunLiveState = "starting" | "running" | "stopping";

/**
 * T245 · 按钮组的「在跑」标识（Ethan 2026-09-08：点 Run 后要**第一时间**看到变化，且在跑时要有明显标识）——**双端唯一来源**。
 *
 * - `starting`：本端刚点了 Run（`startRequestedAt` 在有效期内）、服务端的 `run{running}` 帧还没到 ⇒ play 位立刻转圈。
 *   这是**本端的**「请求在途」，与 T49 的脉冲（服务端广播的未决请求）不是一回事：它只给点的人看、只活到 ack 或超时，
 *   不进 `runControls` 的真值表（三颗钮能不能按仍全由服务端状态决定）。
 * - `running` / `stopping`：服务端状态；play 位换成转圈 + 文案，让「在跑」一眼可见（此前只有 play 变灰、pause/stop 亮起）。
 * - `null`：idle / paused 且没有在途请求 ⇒ 原样三颗钮。
 */
export function runLiveState(run: { state: RunStateKind }, startRequestedAt: number | null | undefined, now = Date.now()): RunLiveState | null {
  if (run.state === "running") return "running";
  if (run.state === "stopping") return "stopping";
  if (typeof startRequestedAt === "number" && now - startRequestedAt < RUN_START_ACK_TIMEOUT_MS) return "starting";
  return null;
}

/**
 * T266 · 存储超额拒起跑 —— 服务端回给**点击者那条连接**的 `err` 帧 code（server `RunGateDenial["code"]` 同名）。
 * 端上认它弹对话框（点 OK 才关）而不是 4 秒自消的 toast；老客户端不认这个码 ⇒ 落到 `err` 的通用 toast。
 */
export const RUN_STORAGE_OVER_QUOTA = "storage_over_quota";

/** 服务端拒绝句的固定开头：对话框标题已经说了这半句，正文从冒号后面起。 */
const RUN_DENIAL_PREFIX = "Auto-Run not started: ";

/** 拒绝句 → 对话框正文：去掉与标题重复的开头、首字母大写；不是这个句式就原样返回（不丢字）。 */
export function runDenialBody(message: string): string {
  if (!message.startsWith(RUN_DENIAL_PREFIX)) return message;
  const rest = message.slice(RUN_DENIAL_PREFIX.length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/**
 * T127 · parked（等账号额度重置）的人话 —— **双端唯一来源**。
 *
 * 为什么下沉到 shared：与三颗按钮同一个理由 —— 「暂停」和「在等额度」在界面上必须分得开，
 * 这句判断一旦 web/iOS 各写一份就会漂（本仓 T42/T43 连着栽过两轮）。
 *
 * 入参就是 `RunState.parkedUntil` 的三态：`undefined` = 不是 parked（返回 null，调用方照旧
 * 显示 Paused）、`null` = parked 但重置时刻读不到（如实说不知道，等人工）、`number` = 预计
 * 续跑时刻。**任何情况下都不会说成 running** —— 那是本项的负例。
 */
export function parkedRunLabel(parkedUntil: number | null | undefined, now = Date.now()): string | null {
  if (parkedUntil === undefined) return null;
  if (parkedUntil === null) return "Quota exhausted · reset time unknown";
  const mins = Math.max(0, Math.round((parkedUntil - now) / 60_000));
  const eta = mins < 90 ? `${mins}m` : mins < 48 * 60 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / (24 * 60))}d`;
  return `Quota exhausted · resumes in ~${eta}`;
}
