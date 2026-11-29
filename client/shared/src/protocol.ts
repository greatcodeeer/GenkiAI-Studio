/**
 * WS 线协议 — 单连接多路复用，JSON 帧，`t` 字段判型。
 * C2S = 客户端→服务端；S2C = 服务端→客户端。
 */
import type { MeetingOpening } from "./meeting.js";
import type { MeetBotInfo, MeetBotRole } from "./meetbot.js";
import type { ProjectNote } from "./project-notes.js";
import type {
  AskRequest,
  BgTask,
  CronJob,
  CronSchedule,
  ChatMessage,
  ChatPendingInfo,
  ContextInfo,
  DeviceSessionInfo,
  MeetingState,
  RemoteHostInfo,
  PhaseState,
  PluginsInfo,
  PresenceUser,
  ProjectInfo,
  ProjectPhase,
  ProjectSnapshot,
  QueueArchivedCounts,
  QueueItem,
  QueueItemClientStatusPatch,
  QueueItemType,
  RunState,
  SessionInfo,
  Staff,
  AssistantAvatar,
  StaffQuietRules,
  StaffRuntime,
  StepsDoc,
  Team,
  TurnState,
  User,
  WebSessionInfo,
  MainServiceRestartInfo,
  HostUpdateInfo,
  DomainInfo,
  AgentLinkInfo,
} from "./types.js";

/** staff 主体 + 运行态（S2C staff / auth.ok 携带）。
 *  八调五批：`pinned` 是 **per-user** 覆盖位（置顶跟人走）——服务端按读者合并下发。
 *  `muted`（2026-09-06 Ethan：web/iOS 补置顶与静音推送）同样 per-user：静音后该席位回复收尾
 *  的推送不再发给我（与项目静音同语义，只挡推送、不挡可见）。
 *  2026-11-09 Ethan · `pinnedAt` 只在置顶时带：排序键，小 = 先置顶（0 = 默认置顶的那只；存量置顶是很小的序号，不是时间戳）。
 *  iOS Assistant 页顶部几格按它排（`splitPinnedStaff`）；老服务端不下发 ⇒ 按 0。 */
export type StaffInfo = Staff & { runtime: StaffRuntime; pinned?: boolean; pinnedAt?: number; muted?: boolean };

/** 部署级能力（T109 面D）：这台主机暴露哪些**租户隔离**功能。auth.ok 下发；缺省
 *  （老服务端）= internalTools 假，外部租户视角安全默认。 */
export interface ServerCapabilities {
  /** Host supports persistence acknowledgements for voice usage. Absent on old hosts. */
  voiceUsageReceipts?: boolean;
  /** Ethan 专属工具链功能（专属 APNs 通道、内部工具页）；外部租户恒 false。 */
  internalTools: boolean;
  /** T244 · 服务端配了 OpenAI key（`cfg.openaiKey`，与会议转写同一把）⇒ 席位房可发起实时语音通话。
   *  只记有无、绝不带值；缺省（老服务端）= 视为没有 ⇒ 通话按钮置灰。 */
  voice?: boolean;
  /**
   * 2026-09-09 · 这台 Studio 到平台的**口述转写**那条路通不通（`/voice/transcribe`）。
   * 与 `voice` 分成两位是因为它们会分开坏：租户 Space 的 relay 比 Studio 老一代时，
   * 白名单里有 `voice/secret|budget` 却没有 `voice/transcribe` —— 通话照常能打，口述会 404。
   * 那时该消失的只有「按住说话」这个手势，不该把能用的通话按钮一起判死。
   * 缺省（老服务端没有这一位）= 视为没有 ⇒ 手势不成立（老服务端本来也没有这条接口）。
   */
  dictation?: boolean;
  /**
   * Assistant 回复朗读此刻能不能合成：这台 Studio 有平台通道、问得到平台、平台配了火山 key、relay 放行 `/voice/speech`。
   * 两端只在它是 true 时画朗读键。缺省（老服务端没有这条接口）= 视为没有。
   */
  speech?: boolean;
}

/** staff 聊天流的房间键（rubric 冻结寻址键 = staffId）。项目 id 来自文件系统目录名，
 *  不可能含 ":" —— 前缀键与真实项目 id 结构性不碰撞。 */
export const staffRoomKey = (staffId: string): string => `staff:${staffId}`;
export const parseStaffRoom = (roomId: string): string | null =>
  roomId.startsWith("staff:") ? roomId.slice("staff:".length) : null;

// ─── C2S ────────────────────────────────────────────────────────────────────

/**
 * 附件引用（2-6）。服务端只按「房间 + id」认附件：id 解析到 `uploads/<房间>` 这个根下的条目（经接入端读），记录与线上都不带机器路径。
 * 端上拼取回链接只经 `attachmentHref`（api.ts），不自己解析 `id`。
 */
export interface AttachmentRef {
  /** 附件 id：房间 uploads 分区里的条目名，不透明。2-6 之前的记录没有（只有 `path`）。 */
  id?: string;
  /** 兼容字段（不改名、不删）：2-6 起新记录里恒等于 `id`，让 2-6 之前发布的端照旧拼 `?path=` 取回、回传；
   *  2-6 之前的记录 / 端上缓存的旧消息里是服务端绝对路径（服务端按容错读认）。iOS 下一版发布后随 2-6 之前的端一起退役 ——
   *  届时一起改的：web 草稿去重（`composer-draft.ts` `mergeAttachmentsById` / Composer 的 append 去重）与两端列表 key 按它认身份。 */
  path: string;
  name: string;
  mime?: string;
  size?: number;
}

export type C2S =
  | { t: "auth"; token: string }
  /** `follow: true`（2026-09-12 Ethan：席位房里 bug/feature 跟着上一个项目、还能点）= **跟随订阅**：端上坐在席位房，
   *  对 Status / Issue 面板正显示的那个项目保持在线 —— 该项目的全部房间帧照常下发（端上只归约 Status 保留集那几类），
   *  但**不计 presence**（人在席位房，不该在项目房的「谁在线」里露脸）。缺省 / false = 普通订阅（同时把已有的跟随位清掉）。 */
  | { t: "sub"; projectId: string; follow?: boolean }
  | { t: "unsub"; projectId: string }
  /** `room`（2026-09-01 双房定型后为兼容遗留）：人声只落主对话 —— 服务端一律按 "chat"
   *  处理，旧客户端带来的 tab id 被忽略。 */
  | { t: "chat.send"; projectId: string; text: string; attachments?: AttachmentRef[]; clientId?: string; room?: string }
  // chat.tab.create / chat.tab.close（多 tab，2026-08-30~09-01）已随双房定型退役：
  // 旧客户端发来按未知帧忽略。
  | { t: "chat.new"; projectId: string }
  /** `room`（2026-10-26）：按下停止键的那一页。服务端只停**这一页**上的轮：引擎道上的轮只在它的 turn 帧落在这一页时打断，对话席的轮只在它此刻的
   *  输出页是这一页时取消（只读降级的聊天轮不占道、只有本页的 aiTyping —— 定时任务 / Auto-Run 占道时按下的停止键不能去碰占道者的轮）。
   *  缺省 = 老客户端：两边都停。 */
  | { t: "chat.interrupt"; projectId: string; room?: string }
  /** T350 · 对任务 Logs 里一轮定时任务的那一行回复（`row` = 那一行的消息 id）。只收文字。服务端回 `task.reply.ack`。 */
  | { t: "task.reply"; projectId: string; row: string; text: string; clientId?: string }
  | { t: "chat.dequeue"; projectId: string; itemId: string }
  /**
   * T351 · Teams 参会：让机器人进一场 Teams 会议（`url` = 会议链接，只收 Teams 的地址）。只在项目房。服务端回 `meetbot.ack`，之后的状态走 `meetbot` 帧。
   * `role` = 机器人的角色（没给 ⇒ 演讲者），`voice` = 音色 id（没给 ⇒ 默认音色。`mine` = 发起人自己的声音，只在项目列表的 `meetbotMyVoice` 是 `allowed` 时发），`brief` = 会前交代（只有「为我发声」用）。
   * 只对项目列表里带 `meetbotRoles` 的 Studio 发这三格：旧的服务端不认它们，会按演讲者开。
   */
  | { t: "meetbot.start"; projectId: string; url: string; role?: MeetBotRole; voice?: string; brief?: string }
  /** T351 · Teams 参会：让机器人离开这个项目正在进行的那一场。服务端回 `meetbot.ack`。 */
  | { t: "meetbot.stop"; projectId: string }
  /** T351 · HTML 面板标题栏上的「按本屏重画」：同一张面板按这条连接的端（手机竖屏 / 其余横屏）重排，出一条新的块消息。服务端回 `panel.redraw.ack`。 */
  | { t: "panel.redraw"; projectId: string; id: string }
  // `chatq.mode`（播放/暂停阀门）2026-08-27 随功能下线：旧客户端发来按未知帧忽略
  | { t: "session.compact"; projectId: string }
  | { t: "phase.set"; projectId: string; phase: ProjectPhase }
  | { t: "ask.answer"; projectId: string; askId: string; answer: string }
  /** clientId：本地乐观行的对账钥匙（bugfind #2 治本）。服务端只把它原样回在 `queue.ack`
   *  里，不入库 —— 客户端据此找到本地 `local-<clientId>` 行，**原地把 id 换成权威
   *  `itemId`**（ok）或标成失败。
   *  可选：老客户端不带它时服务端照旧只广播 `queue`，行为完全不变。 */
  | { t: "queue.add"; projectId: string; itemType: QueueItemType; title: string; detail: string; clientId?: string }
  | { t: "queue.update"; projectId: string; itemId: string; patch: { title?: string; detail?: string; type?: QueueItemType; status?: QueueItemClientStatusPatch } }
  | { t: "queue.remove"; projectId: string; itemId: string }
  | { t: "queue.reorder"; projectId: string; orderedIds: string[] }
  /** T258 · Notepad（Issue 第一个子 tab）—— 便签挂**项目**，项目内全员共享一份（Ethan 拍板 Q1-A）。
   *  `note.add` 建一条空便签（服务端定 id 与时刻）；`note.update` 覆写正文（最后保存者胜，Q3-A —— 正在
   *  打字的那一端由客户端的本地缓冲保护，服务端不做版本仲裁）；`note.remove` 删一条。三条都按项目广播 `notes`。 */
  | { t: "note.add"; projectId: string; text?: string; clientId?: string }
  | { t: "note.update"; projectId: string; noteId: string; text: string }
  | { t: "note.remove"; projectId: string; noteId: string }
  /** 会议录音结束：录音已作为附件上传，这里把它交给服务端流水线（转写 → 总结 →
   *  两轮 ask 确认 → 写队列）。
   *
   *  `durationMs` 是**客户端**计时。**ffprobe 可用时它只用于展示**——切片依据取 ffprobe
   *  实测时长（两个口径会差几秒，押在客户端那份上会切错）。**ffprobe 失败时它是唯一可用的
   *  时长**，此时切片计划与 90 分钟硬拒线都落在它身上（`transcribe.ts`；review #3 nit ——
   *  这里原先写着"服务端只拿它做展示"，加了服务端上限之后那句就不成立了）。 */
  /** `clientId`：待发票据的对账钥匙（review #4 major）。服务端原样回在 `meeting.ack` 里，
   *  客户端**只有收到 ack 才删票据** —— 帧写出去 ≠ 服务端收到了（写完就断线的窗口真实存在），
   *  而这条链上游是一段已经上传好、删了就再也认领不回来的录音。可选：不带它则零 ack、
   *  行为与改动前一致。 */
  /** `room`（双房定型后为兼容遗留）：会议全链路恒落主对话，旧客户端带来的 tab id 被忽略。 */
  /** `openedWith`（2026-09-17，audit @ e55c402a F1）：录音器起录那一刻的本周会议分钟快照（shared `meetingOpening`）。服务端据它认出
   *  「这场是有余额时开的」⇒ 哪怕提交时本周已被同一人的另一场推到上限也照常处理；不带 / 形状不对 ⇒ 按当前余额兜底（老客户端零改动）。 */
  | { t: "meeting.submit"; projectId: string; attachment: AttachmentRef; durationMs: number; clientId?: string; room?: string; openedWith?: MeetingOpening }
  // 声纹（T39）**不在这条协议上** —— 它按 team 存，而 WS 的每一帧都按项目分发。
  // 注册/删除走 `/api/teams/:id/voiceprints`（与改名/邀请/开放项目同一条 owner 闸门）。
  /** 定时任务（Review 段）。到点 = 起**独立 cron 席位**的一次性 CLI 轮（2026-09-01 起；
   *  与主 chat 并行、上下文隔离，指令不进聊天时间线，收尾回执落任务面；席位忙则本发丢弃）。
   *  **带 `action` 的除外**（内建动作，T48 起）：到点在服务端直接执行一条写死的命令，不起 LLM 轮。 */
  | { t: "cron.add"; projectId: string; title: string; prompt: string; schedule: CronSchedule; note?: string }
  | { t: "cron.update"; projectId: string; jobId: string; patch: { title?: string; prompt?: string; schedule?: CronSchedule; enabled?: boolean; note?: string } }
  | { t: "cron.remove"; projectId: string; jobId: string }
  /** 席位管理（T109 面A 起；2026-09-07 Ethan 拍板**共享 Staff 整体退役**，席位只剩每人自己的
   *  Assistant（内部仍叫 staff / Aide：房间键 `staff:<staffId>`、表 `staffs`、`ownerUserId` 非空））。
   *  `staff.add` 一律建**发帧者本人**的 Assistant（`aide` 位保留只为旧客户端兼容，服务端不看）；
   *  聊天不走新帧 —— 席位聊天流复用 chat.send / sub / msg / delta。 */
  | { t: "staff.add"; clientId?: string; name: string; prompt?: string; model?: string; aide?: boolean; avatar?: AssistantAvatar }
  | { t: "staff.pin"; staffId: string; pinned: boolean }
  /** 席位房静音（per-user，2026-09-06）：与 staff.pin 同闸（共享席位 or 自己的 Aide）。 */
  | { t: "staff.mute"; staffId: string; muted: boolean }
  | {
      t: "staff.update";
      clientId?: string;
      staffId: string;
      /** 2026-09-07 起管理面只剩 name / prompt / model（+ 2026-09-08 的 avatar）；其余键是共享 Staff 时代的遗留（巡视 cron /
       *  可见收窄 / 预算 / 静默 / 启停），旧客户端发来服务端一律忽略。 */
      patch: {
        name?: string;
        prompt?: string;
        model?: string;
        /** 2026-09-08 · 头像（三个目录 id 都得合法，否则整帧 staff_rejected） */
        avatar?: AssistantAvatar;
        /** 2026-09-11（直改⑳）· 可见范围：`[]` = 私人；否则共享给这些 team（只有主人能改；team 须存在且主人在其中，
         *  Admin 组成员的主人可共享给任意 team；不合法 ⇒ 整帧 staff_rejected）。 */
        teamIds?: string[];
        cron?: string;
        visibleProjects?: string[] | null;
        budgetTokens?: number;
        quietRules?: StaffQuietRules;
        enabled?: boolean;
      };
    }
  | { t: "staff.remove"; staffId: string }
  /**
   * T244 · 席位实时语音通话（记忆挂钩②）：Realtime 模型在通话中调 recall / remember / forget，或 `delegate {task}`（2026-09-08 方案 A：
   * 把查询委托给同一只席位文字脑的只读查询流，见 `StaffSeat.queryTurn`）⇒ 客户端把工具名 + 模型实参原样转来。**身份只由服务端定**（连接用户 + `staffId` 的主人判据）；`args` 里任何身份字段（staffId / ownerUserId /
   * seat / sessionKey / seatKey …）服务端一律剥掉不看。`callId` / `toolCallId` 只用于回帧对账。
   */
  | { t: "voice.tool"; staffId: string; callId: string; toolCallId: string; tool: string; args: Record<string, unknown> }
  /**
   * T244 · 记忆挂钩③：一轮通话（主人说的话 + 助手的回答）——服务端按 chat 轮末同一形状 append 进席位记忆，并以带
   * `meta.voice` 的消息落进席位房（主人转写 = 本人消息、助手转写 = 席位消息），**不起文字席位的轮**。`final` = 通话收尾的最后一次冲刷。
   */
  | { t: "voice.turn"; staffId: string; callId: string; /** 稳定轮 id（`<callId>:<seq>`）：服务端按 (staffId, turnId) 去重——WS / HTTP 兜底 / 重连补送重复到达只落一次。 */ turnId?: string; user: string[]; assistant: string; final?: boolean }
  /**
   * 2026-09-08 · 语音通话**按用户每日预算**（Ethan 拍板方案 B：预算记在 Studio 服务端；传输改走 Vercel AI Gateway，key 在网关侧）：
   * 每条 Realtime `response.done` 的 `usage` 原样转来 ⇒ 服务端按 shared `voiceUsageCostUsd` 折成美元记到「连接用户 + UTC 当日」的台账，
   * 回 `voice.budget`；到上限 ⇒ `exceeded:true`，客户端以 `budget` 原因收尾。身份只由服务端定（连接用户 + `staffId` 主人判据）；
   * usage 是客户端上报（通话直连网关、服务端看不到事件流），只用于封顶，不作对外计费依据。
   */
  | {
      t: "voice.usage";
      staffId: string;
      callId: string;
      responseId?: string;
      /** Stable per-call delivery key; retained until voice.usage.ack confirms persistence. */
      usageId?: string;
      usage: Record<string, unknown>;
      /** 2026-09-13 · 通话按周分钟记账：本帧时刻的**累计接通秒数**（服务端取与上一帧的增量记到平台）；老客户端没有 ⇒ 服务端按到达间隔估。 */
      elapsedSec?: number;
      /** 收尾帧（通话结束时补最后一段秒数；usage 为空对象、无 responseId）。 */
      final?: boolean;
    }
  | { t: "run.start"; projectId: string; itemType: QueueItemType }
  | { t: "run.pause"; projectId: string }
  | { t: "run.stop"; projectId: string }
  /** 任务面「停下全部任务」（2026-10-25）：停掉这个房间此刻在跑的全部任务作业 —— Auto-Run、在途的定时任务轮、任务房里的引擎轮；席位房 = 席位在跑的 chat 轮。 */
  | { t: "task.stopAll"; projectId: string }
  | { t: "service.restart"; projectId: string }
  | { t: "typing"; projectId: string; active: boolean }
  | { t: "ping" }
  /**
   * **客户端显式声明自己进了前台/后台**（2026-08-05，bugfind #1 / rubric R3）。
   *
   * 服务端此前把「多久没听到」当作「是不是死了」的唯一依据，而后台的 JS 定时器被节流
   * 甚至停摆是本仓客户端源码自己承认的事实 —— 拿前台的尺子去量后台就是误杀。
   * 有了这一帧，判死才有了**第二个输入**：声明在后台时沉默预算放宽（仍然有界）。
   *
   * 叫 `appstate` 不叫 `bg`：**S2C 里已经有一个 `{t:"bg"}`**（后台任务列表）。
   * 两个联合类型互不冲突，但同名两义是给下一个人埋的坑。
   */
  | { t: "appstate"; background: boolean; seq?: number };

// ─── S2C ────────────────────────────────────────────────────────────────────

export type S2C =
  | {
      t: "auth.ok";
      user: User;
      projects: ProjectInfo[];
      teams: Team[];
      connId?: string;
      staffs?: StaffInfo[];
      capabilities?: ServerCapabilities;
      /** T157 · 本机版本 + 自更新状态（租户机才有意义；母舰为 dev 版本 + idle）。缺省 = 老服务端。 */
      hostUpdate?: HostUpdateInfo;
      /** 2026-09-03 · 该用户此刻的 app 图标角标权威值（= 他可见的、还挂着 ask 卡的房间数，
       *  与 APNs 推的 badge 同一事实源）。iOS 收到就按它校正图标 —— 静默 badge 推送丢一条
       *  （APNs ECONNRESET 无重试）角标就永久挂住的病根在此闭合。缺省 = 老服务端，端上不动。 */
      askBadge?: number;
      /** 2026-09-17 · 共享域全量（按读者可见性装配，与随后的 `domains` 帧同形）。缺省 = 老服务端 ⇒ 端上不动。 */
      domains?: DomainInfo[];
      /** 这个用户自己的插件（Mail、iPhone）。演示账号与两样都没有的 Studio 是 `{}`；缺省 = 老服务端。 */
      plugins?: PluginsInfo;
    }
  | { t: "auth.err"; message: string }
  /** 2026-09-08 · 部署级能力位变了（今天只有 `voice`：平台语音面掉线 / 恢复）——不必等重连，
   *  在线连接原地更新（缺省口径与 auth.ok 的 `capabilities` 完全同形）。 */
  | { t: "capabilities"; capabilities: ServerCapabilities }
  /**
   * `liveChatTurn` = **此刻正在跑的对话助手轮**（B19 / grade #2 的 R1）。
   *
   * 引擎轮的 id 在 `snap.turn.turnId` 里，对话助手轮**没有**任何字段承载 —— 于是重连时
   * 客户端只能靠 `aiTyping` 这个项目级布尔猜「哪些 chat 轮还活着」，一猜就得整类保守放行：
   * chat 轮 1 已收尾、chat 轮 2 正在打字时重连，轮 1 就会被漏挡，它的迟到 delta 照样能在
   * 已落库的消息旁边开出一条幽灵草稿。带上这一个 id，客户端就能精确地「只放行这一轮」。
   * 没有对话助手轮在跑时省略。
   */
  | { t: "snapshot"; snap: ProjectSnapshot; liveChatTurn?: string }
  /** `askBadge` 语义同 auth.ok：按连接人算的角标权威值（ask 集合每变一次 proj 帧就广播一次）。 */
  | { t: "proj"; projects: ProjectInfo[]; askBadge?: number }
  | { t: "teams"; teams: Team[] }
  /** 2026-11-14 · 这个用户此刻进得去的所有房间（项目房与 `staff:<id>` 席位房）里还挂着的全部提问卡，按 `createdAt` 升序。
   *  实例级帧（无 projectId）：auth.ok 之后发一次（空表也发），之后这条连接看得见的那份表一变就重发整表。
   *  可见性与 `askBadge` 同一判据（canAccess）。作答照旧走 `ask.answer`，projectId 用卡自己的。旧客户端按未知帧忽略。 */
  | { t: "asks"; asks: AskRequest[] }
  /** 2026-09-17 · 共享域全量（建 / 改 / 退役 / 成员变动后逐连接广播，teams 变动也会带一发 —— 可见性跟着 team 走）。
   *  实例级帧（无 projectId）。旧客户端按未知帧忽略。 */
  | { t: "domains"; domains: DomainInfo[] }
  /** staff 席位全量（增删改/运行态变化后广播；auth.ok 也随帧下发）。 */
  | { t: "staff"; staffs: StaffInfo[] }
  /** 这个用户自己的插件整份（邮箱的状态或未读数、iPhone 主机的状态变了就发给他的每条连接）。实例级帧（无 projectId）。旧客户端按未知帧忽略。 */
  | { t: "plugins"; plugins: PluginsInfo }
  /** 2026-09-07 · Assistant 交接建项：主人在 Assistant 房批准建项 ⇒ 服务端建项 + 把 brief 投进新项目聊天 +
   *  起引擎首轮，然后只给**主人的连接**发这一帧 —— 客户端据此切到新项目的会话（web rail 落 Project 页签、
   *  iOS 落 Work 席）。旧客户端按未知帧忽略。 */
  | { t: "staff.handoff"; staffId: string; projectId: string }
  /** T244 · `voice.tool` 的回帧（只发给发帧的连接）：`text` 原样回填 Realtime 的 function_call_output；`ok:false` 的 text 是可读错误
   *  （记忆不可达 / 未知工具 / 缺参；`delegate` 的超时 / 失败是一句通用错误，CLI 原文不出服务端），通话照常继续。
   *  `delegate` 成功的 text = 文字脑查到的口头转述要点；它的回帧永远不带 `unreachable`（记忆态不跟它走）。 */
  | { t: "voice.tool.result"; callId: string; toolCallId: string; ok: boolean; text: string; /** 这次失败是记忆服务不可达（不是缺参 / 未知工具）——通话面据此亮 / 灭「记忆暂不可用」。 */ unreachable?: boolean }
  /** T244 · `voice.turn` 的回执（只发给发帧的连接）：落房 + append 已受理；`ok:false` 带原因（非主人 / 席位不存在）。 */
  | { t: "voice.turn.ack"; callId: string; ok: boolean; message?: string; /** 回执对应的轮（出箱按它做正向 ACK 删除）；`duplicate` = 服务端已收过同一轮，本次未重复落房。 */ turnId?: string; duplicate?: boolean }
  /** Reliable usage delivery: success means the platform ledger persisted this event.
   * ok:false is a permanent rejection; transient failures receive no acknowledgement. */
  | { t: "voice.usage.ack"; staffId: string; callId: string; usageId: string; ok: boolean; message?: string }
  /** 2026-09-08 · `voice.usage` 的回帧（只发给发帧的连接）：当日已花 / 上限（美元）；`exceeded` = 已到上限 ⇒ 客户端以 `budget` 原因收尾、通话面说明。 */
  | {
      t: "voice.budget";
      callId: string;
      spentUsd: number;
      limitUsd: number;
      exceeded: boolean;
      /** 2026-09-13 · 本周通话已用秒数 / 上限 / 重置时刻（毫秒）；`exceeded` 从此按这一格判（老平台不给时缺席，`exceeded` 仍按美元）。 */
      callSec?: number;
      callLimitSec?: number;
      resetsAt?: number;
    }
  | { t: "msg"; projectId: string; message: ChatMessage }
  /** `room`：该轮流式草稿所属的房间（缺省 = 主对话；"task" = 任务面，弹层里渲染）。 */
  | { t: "delta"; projectId: string; turnId: string; text: string; room?: string }
  // 工具调用实时帧（chat/staff/引擎三席同一条）：客户端"单行工具滚动位"的驱动源。
  // 不落库——parts 仍是持久权威；这帧只为"正文还没到之前工具就可见 + 秒表起点"存在。
  // `sub`（2026-09-23）= 子代理的调用（缺省 = 主模型），滚动位据此换紫色。
  // `msgId`（2026-09-26）= 这次调用折进的那条回复消息 id：客户端据它判滚动位归哪条消息——id 不在时间线上 = 该段还没发布
  //（B18 无正文不发 / ask 作答·插话切段后的新段）⇒ 独立行照亮，不再摸到同轮旧消息（工具组已收口）而误让位。
  // `elapsedMs`（2026-09-27）= 这次调用已经跑了多久。只有**重发**才带（插话切段时那次调用还在跑 ⇒ 同一 seq 换 msgId 再发一遍，
  // 见 hub.retargetLiveTool）：客户端据它回填起点，秒表接着走；缺省 = 新调用，从 0 起。
  | { t: "tooluse"; projectId: string; turnId: string; name: string; summary: string; seq: number; room?: string; sub?: boolean; msgId?: string; elapsedMs?: number }
  // chatTabs 帧（多 tab 清单）已随双房定型退役。
  | { t: "turn"; projectId: string; turn: TurnState }
  | { t: "bg"; projectId: string; tasks: BgTask[] }
  | { t: "ask"; projectId: string; ask: AskRequest }
  | { t: "ask.done"; projectId: string; askId: string; answer: string; byName: string }
  /** `archived` 只在瘦形状里有（连接带 `queue=slim`）：`items` 不含已归档的条目，条数在这里。缺席 = 旧形状，`items` 是整份队列。 */
  | { t: "queue"; projectId: string; items: QueueItem[]; archived?: QueueArchivedCounts }
  /** T258 · 该项目便签的权威列表（新建 / 改字 / 删除后广播给订阅者，含改动者自己）。 */
  | { t: "notes"; projectId: string; notes: ProjectNote[] }
  /** queue.add 的**逐条回执**（只发给提交者本人，不广播）。`ok:false` 时带 code/message
   *  说明为什么没收下 —— 在此之前 `!record` / 空 title 两条路是彻底静默的，客户端永远
   *  等不到任何东西（bugfind #2）。`ok:true` 必带 `itemId`：客户端拿它**原地把本地乐观行
   *  换成权威 id**（不是撤行等 `queue` 帧补 —— 那样中间会缺一帧，见 stores.ts 的 `queue.ack`
   *  与 review #10）。ack 仍**先于** `queue` 广播发出：反过来的话权威行先到、本地行还在，
   *  会重影一帧（客户端另有防御分支兜底，但顺序是第一道保证）。 */
  | { t: "staff.ack"; clientId: string; ok: boolean; message?: string; code?: string }
  | { t: "queue.ack"; projectId: string; clientId: string; ok: boolean; itemId?: string; code?: string; message?: string }
  | { t: "run"; projectId: string; run: RunState }
  | { t: "session"; projectId: string; session: SessionInfo }
  | { t: "ctx"; projectId: string; ctx: ContextInfo }
  | { t: "phase"; projectId: string; phase: PhaseState }
  | { t: "steps"; projectId: string; steps: StepsDoc }
  | { t: "devicePreview"; projectId: string; session: DeviceSessionInfo | null }
  | { t: "webPreview"; projectId: string; session: WebSessionInfo | null }
  /** 2026-10-12 · 远程协助主机表整份下发（主机上下线 / 作业状态变化时；输出不广播，弹层按需拉 log）。 */
  | { t: "remoteAssist"; projectId: string; hosts: RemoteHostInfo[] }
  | { t: "presence"; projectId: string; users: PresenceUser[] }
  /**
   * 对话助手轮的「正在打字」。**收尾那一发（`active:false`）带上刚结束那一轮的 `turnId`**（B19）——
   * 客户端要用它把这一轮记进「已收尾」，此后该轮的迟到 delta 一律不许再开草稿。
   * 起头那一发没有 `turnId`（那时轮还没生成 id），也不需要：判据问的是「收没收尾」。
   */
  // room：typing 归属的房间（active 且非主对话时在场——现只可能是 "task"）
  | { t: "aiTyping"; projectId: string; active: boolean; turnId?: string; room?: string }
  | { t: "chatPending"; projectId: string; info: ChatPendingInfo }
  | { t: "meeting"; projectId: string; state: MeetingState }
  /** 该项目的定时任务全量（增删改后广播；订阅时随 snapshot 下发）。
   *  `running`（2026-09-01 独立 cron 席位）= 此刻在跑的 job id（客户端任务按钮据此闪烁；
   *  缺省 = 没有在跑的）。 */
  | { t: "cron"; projectId: string; jobs: CronJob[]; running?: string[] }
  /** `meeting.submit` 的**逐条回执**（只发给提交者本人，不广播；口径同 `queue.ack`）。
   *  `ok:true` = 服务端已接手这场会议（流水线起了）；`ok:false` = 明确拒收、**不要重试**
   *  （坏附件 / 非法时长 / 未配 key / 该项目已有一场在跑），拒收原因另有
   *  一条聊天消息说明。客户端据此删掉待发票据 —— 没有它就只能靠"帧发出去了"猜。 */
  | { t: "meeting.ack"; projectId: string; clientId: string; ok: boolean; code?: string; message?: string }
  | { t: "serviceRestart"; projectId: string; info: MainServiceRestartInfo }
  /** T157 · 租户机自更新状态（实例级，全部连接广播；web/iOS 据此盖 Updating 遮罩） */
  | { t: "hostUpdate"; info: HostUpdateInfo }
  /** 3-2 · 工作机链路状态（实例级、无 projectId）：auth.ok 之后紧跟一帧，之后每次 up / reconnecting / lost 转换各一帧（事实源 = 服务端 `machineState`，
   *  与 `/api/status/agent` 的 `AgentStatusView.link` 同一份读数）。老客户端按未知帧忽略。 */
  | { t: "agentLink"; machineId: string; link: AgentLinkInfo }
  /** 服务端拒了一件事。`askId`：拒的是一次 `ask.answer` 时带上那张卡的 id（卡还挂着也带，卡已回收也带）——
   *  从 `asks` 整表作答的端据此撤回那一张的「正在交」；别的拒绝不带。老客户端忽略此可选字段。 */
  /** T350 · `task.reply` 的回执：`ok` = 回复已收下（已落任务房，或在持有队列里等对话席）。`ok:false` 时 `code` / `message` 说明原因，客户端保留草稿。 */
  | { t: "task.reply.ack"; projectId: string; row: string; clientId?: string; ok: boolean; code?: string; message?: string }
  /** T351 · 这个项目的 Teams 参会状态（`bot: null` = 没有）。订阅时快照里也有一格（`Snapshot.meetbot`）。 */
  | { t: "meetbot"; projectId: string; bot: MeetBotInfo | null }
  /** T351 · `meetbot.start` / `meetbot.stop` 的回执。`ok:false` 带原因（链接不认、已经有一场、这台 Studio 不支持、演示账号）。 */
  | { t: "meetbot.ack"; projectId: string; action: "start" | "stop"; ok: boolean; code?: string; message?: string }
  /** T351 · `panel.redraw` 的回执：`ok` = 已经开画（新块随后以 `msg` 帧到），或最新一版本来就是这一端的版式。`ok:false` 带原因。 */
  | { t: "panel.redraw.ack"; projectId: string; id: string; ok: boolean; code?: string; message?: string }
  | { t: "err"; code: string; message: string; askId?: string }
  /** 新客户端用序号确认 AppState 已被当前 Hub 连接接收；可选序号保持老客户端兼容。 */
  | { t: "appstate.ack"; seq: number; background: boolean }
  | { t: "pong" };

/**
 * 大帧压缩：Hub 压，客户端解（服务端实现与取舍见 server `ws-frame-z.ts`）。
 * - 客户端在 WS 地址上带 `z=deflate`，表示它解得了。没带的连接只收文本帧。
 * - 对带了的连接，JSON 文本达到 `WS_Z_MIN_CHARS` 个 UTF-16 单元的帧发成一条二进制消息：
 *   第 0 字节是 `WS_Z_FRAME_DEFLATE`，后面是这段 UTF-8 文本的 raw DEFLATE（RFC 1951）。更小的帧照旧是文本消息。
 * - 客户端收到二进制消息：第 0 字节对上就解压，之后与文本帧同一条路。对不上或解不出来就丢掉这一帧。
 */
export const WS_Z_QUERY = "z";
export const WS_Z_DEFLATE = "deflate";
export const WS_Z_FRAME_DEFLATE = 0x01;
export const WS_Z_MIN_CHARS = 8192;

/** 帧编解码（双端统一走这里，方便未来换 msgpack） */
export function encodeFrame(frame: C2S | S2C): string {
  return JSON.stringify(frame);
}

export function decodeFrame<T = C2S | S2C>(raw: unknown): T | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = JSON.parse(raw) as T & { t?: unknown };
    if (!obj || typeof obj.t !== "string") return null;
    return obj;
  } catch {
    return null;
  }
}
