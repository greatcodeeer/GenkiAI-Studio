/**
 * GenkiAI Studio 领域模型 — server / web / mobile 三端共用。
 * 边界（2026-07-30 按实况改写；原话"server 只做 type-only import"已不成立）：
 * **本文件里的纯运行时常量/纯函数 server 可以直接 import**——`PHASE_ORDER`(phase.ts)、
 * `NON_HUMAN_CHAT_AUTHORS`(ws-hub / engine-chat / assistant)、`GENKIAI_MENTION_RE`、
 * `parseHumanMentions`(ws-hub) 都是有意为之：这些判据双端必须同源，各抄一份就是下一个
 * "改一处漏两处"。**不可以**进 server 的是本包的 UI/store 运行时（`stores.ts` 那一层：
 * zustand、react hooks、ws 客户端）。UI 端连同 stores 一起用。
 */
import type { AskOrigin } from "./ask-origin.js";
import type { CronSchedule } from "./cron.js";
import type { DiagLog, RefreshTrigger } from "./agent-protocol.js";
import type { HostStats } from "./host-stats.js";
import type { MeetBotMyVoiceAccess } from "./meetbot.js";

export type { CronSchedule };

export type UserRole = "owner" | "manager";

/** 用户语言（账号级，存服务端）：只控制 GenkiAI 回复语言；**未设 = 英文**
 *  —— 与 `chat/lang.ts` 的 `languageName(null) → "English"`（2026-07-10 Ethan 拍板）、
 *  `ws-hub.teamLangsOf` 的 `u.lang || "en"`（2026-08-23 收口）同口径。此处原先写的是
 *  「缺省按中文处理」，与全库实现相反（audit `85a5391a` #1 minor）。 */
export type UserLang = "zh-CN" | "en";

export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  role: UserRole;
  lang?: UserLang;
  /** 本机 IANA 时区（客户端连 WS 时上报，服务端校验后记下，最后连上的设备为准）。席位对这个人报时用它；没有 ⇒ 主机时区。 */
  tz?: string;
  /** 第5轮 review F2：**只在看自己**的那份 user 上有（auth.ok / `GET|PATCH /api/me` / `GET /api/session` / `/auth/portal`）——
   *  服务端 `isSpaceAdmin` 算好下发（`cfg.ownerEmails` 指定管理员，没配才退到 role owner），客户端据它给 `spaceAdminOnly` 卡置灰，
   *  不自己拼一套判据（两处各判迟早漂）。成员列表 / teams 帧里的 User 没有这一位。 */
  spaceAdmin?: boolean;
  /** 2026-10-28 · App Review 演示账号（relay `portal.demoAccount`，身份断言带 `demo: true` 时由 Studio 记下）。
   *  服务端据它限每日 AI 花费、拒掉会在后台继续花钱或有外部副作用的操作（`demo-user.ts`）；客户端据它画「Demo account」条、藏付费入口。 */
  demo?: boolean;
}

/** 团队成员轻量信息（项目栏头像堆叠用） */
export interface TeamMemberLite {
  id: string;
  name: string;
  avatarUrl?: string;
}

/** Team 组：可见性与邀请的边界。admin 组可见全部项目。 */
export interface Team {
  id: string;
  name: string;
  isAdmin: boolean;
  /** 成员（auth.ok / teams 帧携带；owner 收全部组，成员收所属组） */
  members?: TeamMemberLite[];
}

// ─── T165 · Library 三档策略（Skills / MCP 面板共用視图）────────────────────────
/** 路由参数形态（"skills" | "mcp"），与服务端 /api/library/<kind> 对齐。 */
export type LibraryKindParam = "skills" | "mcp";
export type LibraryTier = "required" | "allowed" | "hidden";
/** 来源标识：system = 系统作业依赖内置项；platform = 其余内置；custom = 租户自定义。 */
export type LibrarySource = "system" | "platform" | "custom";
export interface LibraryEntryView {
  kind: "skill" | "mcp";
  slug: string;
  name: string;
  description: string;
  source: LibrarySource;
  tier: LibraryTier;
  /** 租户勾选（required 恒 true，面板呈锁定态）。 */
  enabled: boolean;
  /** 在生效集合内（服务端 library/policy.ts 唯一口径的结论位）。 */
  effective: boolean;
}

/** Library 面板点行打开的编辑面内容（服务端 library/policy.ts 的 `LibraryEntryDetail`）。 */
export interface LibraryEntryDetail {
  /** 自定义条目 ⇒ true（可改、可删）；内置 ⇒ false（只读）。 */
  editable: boolean;
  name: string;
  description: string;
  /** skill：SKILL.md 正文。没有 ⇒ null；太大 ⇒ null 且 `workflowTooLarge`（编辑面不改正文）。 */
  workflow?: string | null;
  workflowTooLarge?: boolean;
  /** 自定义 MCP。env 只给键名：值可能是凭据，不离开服务端。 */
  command?: string;
  args?: string[];
  envKeys?: string[];
}

// ─── T166 · 公司知识库（Library → Folder 子 tab）────────────────────────────────
/** 树节点视图（服务端 library/folder.ts 的 libraryTree 产出；path = 库内相对路径）。 */
export interface LibraryTreeNodeView {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
  mtime?: number;
  /** dir：递归文件数。 */
  fileCount?: number;
  children?: LibraryTreeNodeView[];
}
export interface LibraryTreeView {
  nodes: LibraryTreeNodeView[];
  totalFiles: number;
  truncated: boolean;
}

// ─── 2026-09-17 · 共享域（Shared Domains；UI 措辞 "Shared"）──────────────────────
/**
 * 共享域 = `<sharedRoot>/<id>/` 一个目录，由成员项目共同拥有（KEYS.md / CONTEXT.md / LOG.md + 任意文件），
 * 以读写方式挂进每个成员项目的引擎 / 对话 / 定时席。2026-09-17 Ethan 拍板直改。
 * 服务端 ws-hub `assembleDomains(user)` 按读者装配：admin 组见全部；其他人只见「≥1 成员项目对他可见」的域（并集规则）。
 */
export interface DomainInfo {
  /** slug：小写 `[a-z0-9-]`，2..40 位；目录名即它。 */
  id: string;
  /** 展示名（≤ 60 字）。 */
  name: string;
  /** 参考挂载开关：开 = 成员项目互相只读挂载对方整个项目（密钥文件 / 密钥目录 / data/ 除外，名单是 server control-paths.ts `SECRET_FILE_GLOBS` / `SECRET_DIR_NAMES`）；关 = 只共用域目录。不看受众。 */
  crossRead: boolean;
  /** 成员项目 id（主项目永远不在其中）。 */
  projectIds: string[];
  createdAt: number;
  updatedAt: number;
  /** 当前读者能否增删改这个域（= role owner）；web 据此显示 New / Edit / Retire。 */
  canManage: boolean;
}

/**
 * T169 · 上传到公司知识库时"席位读不了"提示的判据 —— **两端唯一出处**。
 * 图片与（可能是扫描件的）PDF 给提示，纯文本零提示。从前它住在 web 的 LibraryPane 里，
 * iOS 补写入面时若各写一份，同一个文件会出现"web 提示、iOS 不提示"——本仓在 T44
 * （run 按钮真值表）与 T164（模型阵容）已经各栽过一次，判据必须只有一处。
 */
export function uploadHintKind(name: string, mime: string): "image" | "pdf" | null {
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|heic|bmp|tiff?)$/i.test(name)) return "image";
  if (mime === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
  return null;
}

/** staff 静默规则（T109 面A）：约束自主巡视的发言节奏，防噪声与失控消耗。 */
export interface StaffQuietRules {
  /** 静默时段起止（"HH:MM" 本地时区，跨零点允许 start > end）；缺省 = 无静默时段 */
  quietStart?: string;
  quietEnd?: string;
  /** 两次主动发言的最小间隔（分钟） */
  minIntervalMin?: number;
  /** 每日主动发言上限（条） */
  maxPostsPerDay?: number;
}

/** 2026-09-08 Ethan · Assistant 头像（bloub 引擎，`shared/bloub`）：体形 / 颜色 / 静息表情三个目录 id。
 *  落库形态是三个字符串（客户端经 `avatarOf` 归一化，非法值取缺省）；老记录无此字段 ⇒ 按 staff id 哈希兜底渲染、不写库。 */
export interface AssistantAvatar {
  shape: string;
  color: string;
  expression: string;
}

/** staff 常驻席位（T109 面A，数据形态 rubric 冻结）。聊天流寻址键 = `staff:<id>`。 */
export interface Staff {
  id: string;
  name: string;
  /** 职责 prompt（管理面五项之一） */
  prompt: string;
  /** 模型；'' = 跟随实例缺省 */
  model: string;
  /** 自主巡视 cron 计划；'' = 不巡视（仍可被 @ 唤起） */
  cron: string;
  /** 可见 project 集合：all = 默认全 team 可读；subset = 收窄到 visibleProjects */
  visibilityMode: "all" | "subset";
  visibleProjects: string[];
  /** 每日 token 预算（自主巡视消耗计入；耗尽即静默至次日） */
  budgetTokens: number;
  quietRules: StaffQuietRules;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** ask 卡批准建项后的关联 project */
  linkedProjects: string[];
  /** 化繁为简 P1 · Aide（2026-09-07 起产品面叫 Assistant）：非空 = 私人助理席位，仅这个用户可见/可进
   *  （帧下发按连接过滤）。null 曾表示共享 Staff —— **2026-09-07 Ethan 拍板共享 Staff 整体退役**：
   *  服务端启动迁移把 owner 为空的行归档删除，此后不会再有 null 的席位；cron / visibilityMode /
   *  visibleProjects / budgetTokens / quietRules / enabled / linkedProjects 都是那个时代的遗留列，
   *  类型与库列保留只为兼容，管理面不再暴露、服务端不再按它们行事。 */
  ownerUserId?: string | null;
  /** 2026-09-08 · 头像（见 `AssistantAvatar`）；建席时服务端挑同一主人名下未用过的颜色，主人可在管理面改。 */
  avatar?: AssistantAvatar | null;
  /** 2026-09-11 Ethan（直改⑳）· **可见范围**：空 / 缺省 = 私人（仅主人）；非空 = 共享给这些 team ——
   *  这些 team 的成员也收得到这只席位（帧层按读者过滤）、能进房聊 / 发附件 / 收回复推送；主人身份不变
   *  （改职责 / 模型 / 删席 / 清记忆 / 通话 / 交接建项仍只归主人）。老服务端不带这一位 ⇒ 当私人。 */
  teamIds?: string[];
  /** 这只 Assistant 共享过（此刻共享着，或从前共享过、后来收回了）。只在为真时带。一旦为真就不再变回去：
   *  队友写过的话留在它的对话、续接的会话与记忆里，所以它用不了主人的 iPhone 插件（`iphoneAllowedFor`）。 */
  everShared?: true;
}

/** 成员邮箱的状态（Mail 插件；数据按成员存，只发给本人）。 */
export interface MailboxInfo {
  /** none = 没启用；pending = 已向 relay 登记、等 Cloudflare 规则；active = 可收发。
   *  pending / active 的地址就定下了：成员这一端改不了、也停不掉（`DELETE /api/plugins/mail` 一律 409 `mailbox_fixed`）。 */
  status: "none" | "pending" | "active";
  /** `<space>.rsi.am`（母舰 = `zion.rsi.am`）；没启用时也给，UI 预览最终地址用 */
  domain: string;
  /** 已启用时的名字与完整地址 */
  local?: string;
  address?: string;
  activatedAt?: number;
  /** 未读封数（主人视角；pending / none 时 0） */
  unread?: number;
  /** 这个 Space 还没完成 Cloudflare 布线（ops 没标 mail-ready）⇒ 启用按钮灰并说明 */
  ready?: boolean;
}

/** 成员的插件。每条连接只收到自己那个用户的这一份（`auth.ok.plugins` 与 `plugins` 帧）。 */
export interface PluginsInfo {
  /** 有 ⇔ 这台 Studio 有邮件传输。没有 ⇒ 不列 Mail。 */
  mail?: MailboxInfo;
  /** 有 ⇔ 这台 Studio 有远程协助。没有 ⇒ 不列 iPhone。 */
  iphone?: IphonePluginInfo;
}

/** iPhone 插件那台主机的状态：none = 没有主机；pending = 发了安装命令、机器还没接入；awaiting = 机器要重新接入、在等主人决定；
 *  online / offline = 已配对的主机，连着且已批准，或没有。 */
export type IphonePluginHost = "none" | "pending" | "awaiting" | "online" | "offline";

export interface IphonePluginInfo {
  /** 这位成员的 iPhone 插件房间 id（`iphoneRoomOf(userId)`）。 */
  room: string;
  host: IphonePluginHost;
  /** 备注名，没有就是主机名；有主机的行才带。 */
  hostLabel?: string;
}

/** 2026-10-10 · 邮件元数据：信列表里的一行（席位的 `genkiai-mail list`、成员的 `GET /api/plugins/mail/messages`）；正文单独取。 */
export interface MailMessageMeta {
  id: string;
  dir: "in" | "out";
  from: string;
  to: string;
  subject: string;
  /** 正文前 ≤ 200 字，已脱敏 */
  snippet: string;
  /** 邮件 Date 头（没有就用收到时刻），ms */
  date: number;
  /** 收到的信读过没有；发出的信发出时就记成已读（恒为 true）。 */
  read: boolean;
  bytes: number;
}

/** `GET /api/plugins/mail/messages` 的一页：只有本人邮箱里的信，收的发的都在，按到达时间新的在前。 */
export interface MailListReply {
  items: MailMessageMeta[];
  /** 后面还有更早的信：下一页带 `before` = 这一页最后一封的 id。 */
  more: boolean;
}

/** 信里的一个网页链接：html 部分里的 http(s) 链接，正文里已经写出的不再列；按钮字为空时取图片的 alt。 */
export interface MailLink {
  label: string;
  url: string;
}

/** 附件只有名字、类型与字节数，内容不给。 */
export interface MailAttachmentMeta {
  name: string;
  type: string;
  size: number;
}

/** `GET /api/plugins/mail/messages/<id>`：本人邮箱里的一封信。读收到的信会标已读。 */
export interface MailMessageFull {
  id: string;
  dir: "in" | "out";
  from: string;
  to: string;
  subject: string;
  /** 邮件 Date 头（没有就用收到时刻），ms */
  date: number;
  /** 纯文本部分；没有就用 html 转的文字（链接写成 `[字](url)`）。至多 32 KiB。 */
  text: string;
  /** `text` 被截断过。 */
  truncated: boolean;
  links: MailLink[];
  /** html 部分去掉脚本、事件属性与 `javascript:` 地址之后的原文，至多 128 KiB；没有 html 部分 ⇒ ""。 */
  html: string;
  /** `html` 被截断过。 */
  htmlTruncated: boolean;
  attachments: MailAttachmentMeta[];
}

/** `DELETE /api/plugins/iphone {hostId}` 的 200 回执。`released` 是删之前在主机上释放手机的那一步：
 *  done = 释放了；failed = 跑了但没成、超时，或手机一直在忙没轮到（`message` 说原因），连接照样删了；skipped = 没有主机、主机不在线或还没接入，没跑。 */
export interface IphoneDeleteReply {
  ok: true;
  released: "done" | "failed" | "skipped";
  message?: string;
}

/** T237 · Aide 席位「最近记忆摘要」（GET /api/projects/staff:<id>/memory，只对主人）。 */
export interface StaffMemorySummary {
  ok: true;
  namespace: string;
  counts: { l0Lines: number; l1: number; l2: number; l3: number; vectors: number };
  recent: Array<{ role: string; content: string; timestamp?: string }>;
  fragments: Array<{ memoryId: string; text: string; timestamp: string; decayScore: number }>;
}

/**
 * T244 · 席位实时语音通话的签发回执（POST /api/projects/staff:<id>/voice/session，只对主人）。
 * `clientSecret` 是 OpenAI 的**短期** ephemeral secret（`ek_…`，`expiresAt` 秒级 epoch 到期），客户端只用它向 `callUrl`
 * 提交 WebRTC offer；服务端的长期 key 永远不在这里。`memory` = 签发时记忆摘要挂进 instructions 的结果。
 */
/** 2026-09-13 · 按周的分钟额度（ISO 周，周一 00:00 UTC 重置；`resetsAt` 毫秒）：通话与会议转写各一格。与服务端 `voice/platform.ts VoiceWeekSnapshot` 同形。 */
export interface VoiceWeekBudget {
  callSec: number;
  callLimitSec: number;
  meetingSec: number;
  meetingLimitSec: number;
  resetsAt: number;
}

export interface VoiceSessionGrant {
  ok: true;
  /** Vercel AI Gateway 的短期 client secret（`vcst_…`，只够建连；以 WebSocket 子协议 `ai-gateway-auth.<secret>` 递交，见 shared `voiceGatewayProtocols`）。 */
  clientSecret: string;
  /** 上面这枚 secret 的过期时刻（epoch 秒）。 */
  expiresAt: number;
  /** 展示用模型名（`gpt-realtime-2.1`）；网关侧的 id 是 `openai/gpt-realtime-2.1`。 */
  model: string;
  /** 网关 Realtime WebSocket 地址（`wss://…/v4/ai/realtime-model?ai-model-id=openai%2Fgpt-realtime-2.1`）。 */
  wsUrl: string;
  /** 建连后第一条 `session.update` 的 `session` 载荷（席位人格 + 记忆摘要 instructions、输入转写、server VAD、四个函数工具）——网关不绑 session，由客户端开口时下发。 */
  session: Record<string, unknown>;
  memory: "on" | "off" | "unreachable";
  /** 签发时刻的预算：美元两格是每日口述闸（UTC 日）；`week`（2026-09-13）= 本周通话 / 会议分钟额度，通话面画它；老服务端缺席。 */
  budget: { limitUsd: number; spentUsd: number; week?: VoiceWeekBudget };
}

/** T237 · 「清空记忆」的回执（POST /api/projects/staff:<id>/memory/clear）。 */
export interface StaffMemoryClearResult {
  ok: true;
  before: StaffMemorySummary["counts"];
  after: StaffMemorySummary["counts"];
  files: number;
}

/** 2026-11-09 Ethan · Assistant 全历史搜索的一条命中（GET /api/assistants/search）。范围 = 请求者看得见的每只 Assistant 的主对话
 *  文本消息，含 New Chat 截点之前的。`snippet` 是首个命中附近的一小段（命中之外的空白压成单个空格，两端被截时带 "…"）；
 *  `matchStart` / `matchLength` = 命中在 `snippet` 里的 UTF-16 偏移（已把开头的 "…" 算在内，直接 `snippet.slice` 就是命中那段）。 */
export interface AssistantSearchHit {
  /** 消息 id（也是翻页游标、`messages/context?around=` 的锚点） */
  id: string;
  staffId: string;
  authorId: string;
  authorName: string;
  createdAt: number;
  snippet: string;
  matchStart: number;
  matchLength: number;
}

/** staff 运行态（S2C staff 帧携带；不落库） */
export interface StaffRuntime {
  /** 今日已花 token（预算口径） */
  spentTokens: number;
  /** 席位在线（常驻 session 活着） */
  alive: boolean;
  /** 当前静默原因；null = 可发言 */
  muted: "budget" | "quiet_hours" | "interval" | "daily_cap" | null;
  /**
   * 2026-09-08（Ethan）：这只 Assistant 的长期记忆服务此刻**不可达**（启动探针窗口耗尽 / 轮末 append 失败 /
   * 模型 recall·remember·forget 失败）——任一次记忆调用成功或后台探针探到就绪即复位。客户端据此把该房的
   * 发送键画成**橙色菊花**（与 dataPending 的菊花同形，只换色；发送不受阻），房里**不再**投任何文本提示。
   * 缺省 = 老服务端 / 没有记忆面的席位，按 false 处理。
   */
  memoryUnreachable?: boolean;
  /** 2026-09-08 · 这只 Assistant 此刻有轮在跑 / 在排（席位 `isTurnInFlight`，起轮与落轮各广播一次）。
   *  客户端据此把**非活跃房**的头像也画成忙碌态（活跃房另有本地 turn / aiTyping 可看）。缺省 = 老服务端，按 false。 */
  busy?: boolean;
  /** 2026-09-27 Ethan（直改）· 这只 Assistant 的房（`staff:<id>`）里还挂着的 ask 卡张数 —— 与项目的
   *  `ProjectInfo.pendingAsks` 同一口径（`asks.countForProject`，键就是房间键），卡开 / 卡终态各广播一次 staff 帧。
   *  客户端据此在 Assistant 行上画与项目行同款的序号徽标，并汇总成页签 / 底部 tab 的总数。缺省 = 老服务端，
   *  端上回落到活跃房本地的 `asks.length`（见 `useStaffPendingAsks`）。 */
  pendingAsks?: number;
  /** 2026-10-13 Ethan · 这只 Assistant 的房里此刻有**定时任务带起的轮**在跑（服务端 `StaffManager.cronRunningJobIds` 非空，
   *  与任务钮 `taskLive` 同一份在跑集；在跑集起落各广播一次 staff 帧）。客户端据此把 Assistant 行画成蓝色（普通 chat 轮仍是绿）。
   *  缺省 = 老服务端，端上回落到活跃房本地的 `cronRunning`（见 `useStaffTaskLive`）。 */
  taskLive?: boolean;
  /** 2026-09-19 Ethan（直改）· 这只 Assistant 的房（`staff:<id>`）里**最近一条 chat 回复完成**的时刻 ——
   *  与项目的 `ProjectInfo.lastChatReplyAt` 同一口径、同一张表（`projects_meta`，键就是房间键），
   *  客户端拿它与本用户 per-room 的 last-seen 水位比，在 Assistant 行上打与项目行同款的未读对勾
   *  （`staffIsUnread`）。undefined = 从未回复 / 老服务端。 */
  lastChatReplyAt?: number;
  /** 2026-10-19 · 这只 Assistant 刚建、还在工作机上建席（目录与 OS 身份）：行照常列出，房里的消息先由服务端扣着、建好再起轮
   *  （建不成 ⇒ 那条消息回一句 `staff_setup_failed`）。客户端可据此画「正在准备」。缺省 = 已建好 / 老服务端。 */
  provisioning?: boolean;
  /** 2026-10-22 Ethan · 这只 Assistant 房最后一条 chat 文本消息的摘要（iOS Asst 列表第二行 + 排序依据，像真正的聊天列表）。
   *  服务端取库里 chat 房最后一条 kind=text 的消息（人 / AI 都算），正文经 shared `messagePreview` 去 markdown、截 140 字；
   *  随既有 staff 帧广播（人发一条 ⇒ 起轮那一帧带上，AI 回完 ⇒ 落轮那一帧带上）。缺省 = 老服务端 / 房里还没有消息。 */
  lastMessage?: StaffLastMessage;
}

/** `StaffRuntime.lastMessage` 的形状（见那里的说明）。列表只显示正文，不显示发言者（Ethan 2026-10-22），所以不带作者字段。 */
export interface StaffLastMessage {
  text: string;
  at: number;
  from: "user" | "assistant";
}

/** Team 详情（管理面板用） */
export interface TeamDetail extends Team {
  members: User[];
  projectIds: string[];
  /** 未认领的邀请（待对方 Google 登录） */
  invites?: InviteInfo[];
  /**
   * 该 team 的声纹库（说话人匹配）。**随 `/api/teams` 一起下发，不走 WS 广播** ——
   * 它和成员/邀请/项目开放一样是管理面板的一节，面板打开时拉一次就够；
   * 而 WS 的项目频道按项目分发，本来就送不到"按 team 存的东西"。
   * 缺省 = 老服务端，客户端按空列表处理。
   */
  voicePrints?: VoicePrint[];
}

/** 本地已登录过的账号（web 多账号 HUD 用） */
export interface StoredAccount {
  token: string;
  user: User;
}

// ─── git 改动视图（右栏「改动」tab）─────────────────────────────────────────

export interface GitWorktree {
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
}

export interface GitFileChange {
  path: string;
  /** M/A/D/R/C…（?? 归一为 A + untracked 标记） */
  status: string;
  untracked?: boolean;
  additions: number | null;
  deletions: number | null;
  /** R/C 的原路径（discard 时需要连原路径一起恢复） */
  origPath?: string;
}

export interface GitCommitInfo {
  hash: string;
  subject: string;
  when: string;
}

export interface GitStatusView {
  isRepo: boolean;
  worktrees: GitWorktree[];
  /** 当前查看的 worktree 路径 */
  worktree: string;
  branch: string;
  head: string;
  lastCommit?: string;
  files: GitFileChange[];
  clean: boolean;
  /** 未 push 的 commit 数（无 upstream → 0）。Review 按钮据 clean && unpushed===0 判定"无可审" */
  unpushed?: number;
  /** 未 push commit 的单行列表（≤20；Diff 面板展示"列表空但 Review 可用"的原因） */
  unpushedLog?: string[];
  /** 本地分支（改动 tab 的真实切换列表） */
  branches?: string[];
  /** B27 · 辅助段超时降级标示：哪些锦上添花段（numstat/unpushed 类）超时被略过。
   *  缺席 = 无降级。核心内容（branch/head/porcelain 文件列表）不在此列——它们超时仍是 504。 */
  degraded?: string[];
  /** B27 · 各 git 段耗时（毫秒）——慢行归因用（http 层只在慢/降级时把它带进日志行）。
   *  T173 起**每一段都是该段自己命令的真实耗时**（此前 unpushed/unpushedLog 两段用的是
   *  共享起点的就绪时刻，与其余段口径不一致，读日志时没法放在一起比）。 */
  segMs?: Record<string, number>;
  /** T173 · 各段**起跑那一刻在途的 git 子进程数** —— 慢行归因的第三样。
   *  同仓同命令壳里 50ms、生产 14000ms（实测），差别不在仓库里而在现场。 */
  segConc?: Record<string, number>;
}

export interface GitBranches {
  current: string;
  branches: string[];
}

/** 左侧栏项目条目（轻量，快照外的全局态；服务端已按可见性过滤） */
export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  /** GenkiAI 根仓（自我开发入口） */
  isMain: boolean;
  phase?: string;
  busy: boolean;
  activity: TurnActivity;
  runState: RunStateKind;
  /** 2026-10-13 · 这个项目此刻有任务在跑（判据 `taskRunning`）：项目行据此画蓝色。
   *  可选：老服务端不下发 ⇒ undefined ⇒ `projectStatusTone` 只按 Auto-Run 判。 */
  taskLive?: boolean;
  /** 这个项目此刻在跑的定时任务（独立 cron 席位）的显示名（`CronJob.title`，取不到 = 空串），按在跑集的次序。
   *  只在有定时任务在跑时带；iOS Work 瓦片据此写「Task · 名字」、画任务钟。可选：老服务端不下发。 */
  cronTasks?: string[];
  /** T350 · 这个项目的任务 Logs 此刻收不收行内回复：聊天归对话席（主项目，或处于 MAINTAIN 阶段）才收。
   *  false ⇒ 两端的回复按钮置灰并写明原因。可选：老服务端不下发（那时任务行也没有 `meta.cronRun`，按钮本来就不出现）。 */
  taskReply?: boolean;
  /** T351 · 这个项目能不能发起 Teams 参会（这台 Studio 有识别 / 合成的 key 和云浏览器）。false / 缺省 ⇒ 会议按钮照旧只有录音。 */
  meetbot?: boolean;
  /** 这台 Studio 的 Teams 参会认角色、音色和会前交代（`meetbot.start` 的 `role` / `voice` / `brief`）。
   *  缺省 ⇒ 旧的服务端：两端不画这三格，发起帧也不带它们（旧服务端会按演讲者开，选了别的角色就骗了人）。 */
  meetbotRoles?: boolean;
  /** 「我的声音」对这个人开不开（发起帧的 `voice: "mine"`，`/api/meetbot/voice`，见 `MeetBotMyVoiceAccess`）。按登录的人算。
   *  `allowed` ⇒ 能录、能选（现在只有 owner）。`locked` ⇒ 两端画一项灰掉的「My voice」。
   *  缺省 ⇒ 这台 Studio 不提供（没有本机的火山 key 或没有配音色槽位，租户 Space 都是这样）：两端不画音色那一格。 */
  meetbotMyVoice?: MeetBotMyVoiceAccess;
  pendingAsks: number;
  /** 2026-11-14 · 队列里 status === "pending" 的条目数，按类型。新服务端总是带（可以是 0）；缺 = 老服务端。 */
  pendingItems?: ProjectPendingItems;
  /** 2026-11-14 · Auto-Run 的进度。只在这个项目的 run 不是 idle 时带。 */
  autoRun?: ProjectAutoRunProgress;
  lastActiveAt?: number;
  /** 最近一条 @GenkiAI **chat 对话回复**完成时刻（不含 Auto-Run 阶段产出）——客户端据此
   *  与本地 per-project last-seen 比较，判「未读」并在项目列表打未读标记（T6）。undefined = 从未回复。 */
  lastChatReplyAt?: number;
  /** 当前用户的置顶偏好（服务端同步，web / iOS 共用） */
  pinned: boolean;
  /** 当前用户把该项目**静音**了（服务端同步）。静音只挡项目级广播推送
   *  （AI 回答完毕 / Bug·Feature 入队 / 门禁待审）；**「有人 @ 我」照常推送**
   *  ——用户拍板：静音是降噪，不是失联。缺省 false。 */
  muted: boolean;
  /** 该项目开放给了哪些 team（用于客户端按 team 过滤视图） */
  teamIds: string[];
  /** 2026-09-17 · 该项目所属的共享域 id（ws-hub assembleDomains / assembleProjects 同一事实源）。
   *  可选：老服务端不下发 ⇒ undefined ⇒ 按「不属于任何域」处理；rail 据此打 shared 标记。 */
  domainIds?: string[];
  /** 2026-09-21 · 看得见这个项目的人各用什么 Output Lang（去重；未设按 en 计，与 `ws-hub.teamLangsOf` 同口径）。
   *  出现不止一种 ⇒ 两端在 chat 消息 / ask 卡 / Issue 卡上挂「翻译」按钮（只此一道闸，不判内容，见 `text-lang.ts`）。
   *  可选：老服务端不下发 ⇒ undefined ⇒ 不挂钮。 */
  teamLangs?: UserLang[];
}

/** `ProjectInfo.pendingItems`：排着队、还没开跑的条目数。 */
export interface ProjectPendingItems {
  feature: number;
  bug: number;
}

/**
 * `ProjectInfo.autoRun`：项目行上的 Auto-Run 进度。
 * `done` = 这一次 run 里已经结束的条目数（成功与失败都算）；`total` = 已结束 + 正在跑 + 还排着的。
 * 客户端显示「第 min(done + 1, total) 张 / 共 total 张」。`title` = 正在跑的那一条的标题（并跑取第一条）；`phase` = 它此刻的阶段。
 */
export interface ProjectAutoRunProgress {
  state: Exclude<RunStateKind, "idle">;
  done: number;
  total: number;
  phase?: RunPhase;
  title?: string;
}

export type MessageKind =
  | "text"        // 普通对话（markdown）
  | "tool"        // 工具调用摘要（transcript 内的紧凑 chip）
  | "system"      // 系统事件（会话重开、中断、错误横幅等）
  | "ask"         // ask_user 提问（历史归档形态；活跃的走 AskRequest）
  | "answer"      // 某成员对 ask 的回答
  | "run";        // auto-run 编排器的进度播报

/** 项目 Chat 时间线消息（2026-07 单房间重构：团队讨论 + GenkiAI + 引擎执行流同栈；
 *  2026-09-01 双房定型：底层仍是一条项目时间线，`room` = 所属房间（缺省 = 主对话 / "task"），
 *  分页是渲染/路由维度，不是存储分库）。 */
export interface ChatMessage {
  id: string;
  projectId: string;
  /** user id 或保留值 "assistant" / "system" / "orchestrator" */
  authorId: string;
  authorName: string;
  /** 作者 Google 头像 —— 服务端读取时按 authorId 实时补齐（不落库，避免存过期 URL） */
  authorAvatar?: string;
  kind: MessageKind;
  text: string;
  meta?: Record<string, unknown>;
  createdAt: number;
  turnId?: string;
  /** 消息归属的房间（2026-09-01 双房定型，多 tab 账本退役）：缺省 = 主对话 `"chat"`
   *  （与 messages 表 room 列的历史恒值同名）；`"task"` = 任务面（Auto-Run 过程输出 +
   *  独立 cron 席位的收尾回执 + 两类任务卡的 ask / answer **消息行**——卡本身 2026-09-16 起
   *  弹在聊天窗口，见 `AskRequest.room` / `ask-queue.ts`）。
   *  存量 tab-* 房由启动迁移一次性归并（接手过的并回 chat、任务页并进 task）。 */
  room?: string;
}

/** 主对话房间 id（消息缺省 room 的恒值；随双房定型从 server/chat-tabs.ts 迁来）。 */
export const DEFAULT_CHAT_ROOM = "chat";
/** 任务面的固定房间 id（2026-09-01 双房定型）：Auto-Run / cron 席位产出的唯一落点。 */
export const TASK_ROOM = "task";
/** 任务 Logs 的展示窗口（Meng 2026-09-01）：两端 LOGS 段只呈现最近 72 小时的 task 房产出；
 *  更旧的行仍在库里（历史/审计不受影响），只是不再进这个面。 */
export const TASK_LOG_WINDOW_MS = 72 * 60 * 60 * 1000;

/** 「任务在跑」的唯一判据（服务端 `ProjectInfo.taskLive` 与客户端 `taskLive` 同用）。三支任一为真：
 *   ① Auto-Run 在跑 / 收尾中（running / stopping）；② 独立 cron 席位在跑；③ 任务房里有一轮引擎轮在途
 *  （Diff 面板 Review、gate 相位对账这类直呼 `runExclusive` 的轮；含 waiting_user 与 interrupting）。
 *  刻意不看 `queued`（排队灯没有 room）、不看 task 房的 log 流 / unread（T205 口径）。 */
export function taskRunning(s: { runState: RunStateKind; cronRunning: number; turnActivity: TurnActivity; turnRoom?: string | null }): boolean {
  if (s.runState === "running" || s.runState === "stopping") return true;
  if (s.cronRunning > 0) return true;
  return s.turnActivity !== "idle" && s.turnRoom === TASK_ROOM;
}

/** 项目行状态色的类别（web rail 与 iOS 侧栏同用）。2026-10-13 Ethan：任务在跑用蓝（`task`），聊天轮整轮保持绿（`chat`），
 *  不再因为调工具在绿蓝之间切换。等人答卡（黄）与正在打断（红）优先；老服务端没有 `taskLive` ⇒ 只按 Auto-Run 判任务。 */
export type ProjectStatusTone = "chat" | "task" | "waiting" | "interrupting" | "paused";
export function projectStatusTone(p: Pick<ProjectInfo, "activity" | "runState" | "taskLive">): ProjectStatusTone | null {
  if (p.activity === "waiting_user") return "waiting";
  if (p.activity === "interrupting") return "interrupting";
  if (p.taskLive ?? (p.runState === "running" || p.runState === "stopping")) return "task";
  if (p.activity === "thinking" || p.activity === "responding" || p.activity === "tool") return "chat";
  if (p.runState === "paused") return "paused";
  return null;
}

/** Logs 显示正文最近更新时间；旧消息回落首发时间。createdAt 仍用于排序与分页。 */
export function taskLogTime(message: ChatMessage): number {
  const updatedAt = message.meta?.taskContentUpdatedAt;
  return typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt >= message.createdAt
    ? updatedAt
    : message.createdAt;
}

/** T350 · Logs 的一行和它下面的回复串。 */
export interface TaskLogThread {
  row: ChatMessage;
  /** 对这一行的回复与回答，按时间升序。没有 ⇒ 空数组。 */
  replies: ChatMessage[];
}

/**
 * T350 · 把任务房的消息排成 Logs 的行（两端同一条规则，Swift 侧 `TaskRules.logThreads` 是同规则的一份）。
 * - 行 = 任务房里不带 `meta.logReply` 的消息，且 `createdAt` 在 72 小时窗口内。顺序与输入相同（旧 → 新）。
 * - 带 `meta.logReply` 的消息挂到 `row` 那一行下面。那一行不在窗口内（或不在手里）时，这些消息不显示。
 * `messages` 可以混着别的房间的消息。
 */
export function taskLogThreads(messages: readonly ChatMessage[], nowMs: number = Date.now()): TaskLogThread[] {
  const cutoff = nowMs - TASK_LOG_WINDOW_MS;
  const threads: TaskLogThread[] = [];
  const byRow = new Map<string, TaskLogThread>();
  const pending: Array<{ row: string; message: ChatMessage }> = [];
  for (const m of messages) {
    if (m.room !== TASK_ROOM) continue;
    const row = taskLogReplyRow(m);
    if (row) {
      pending.push({ row, message: m });
      continue;
    }
    if (m.createdAt < cutoff) continue;
    const thread: TaskLogThread = { row: m, replies: [] };
    threads.push(thread);
    byRow.set(m.id, thread);
  }
  for (const p of pending) byRow.get(p.row)?.replies.push(p.message);
  for (const t of threads) if (t.replies.length > 1) t.replies.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return threads;
}

/** T350 · `meta.logReply.row`（形状不对 ⇒ null）。与 `cron.ts` 的 `logReplyOf` 同一条规则；写在这里是为了 types 不反向依赖 cron。 */
export function taskLogReplyRow(message: Pick<ChatMessage, "meta">): string | null {
  const raw = message.meta?.["logReply"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = (raw as Record<string, unknown>)["row"];
  return typeof row === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(row) ? row : null;
}

export type QueueItemType = "bug" | "feature";
export type QueueItemStatus = "pending" | "running" | "done" | "failed" | "cancelled" | "archived";
export type QueueItemClientStatusPatch = "pending" | "cancelled" | "archived";
/** Auto-Run 的阶段枚举。**阶段的顺序不在这里** —— 见 `run-phases.ts` 的 `phasesForType()`，
 *  那是编排器与两端 UI 共同的唯一来源（从前 server/web/mobile 各硬编码一份数组）。
 *  退役的相位（2026-09-13 `rubric`、2026-10-25 `grade`）：历史 runLog 里的 `phase:"rubric"` / `phase:"grade"`
 *  条目原样保留、按裸字符串渲染，不再是合法的进行中相位。 */
export type RunPhase = "bugfind" | "fix" | "implement" | "review";

/** T64 · 单引擎轮的 token 台账。口径钉死（rubric 事实 4）：
 *  input = input_tokens + cache_creation_input_tokens + cache_read_input_tokens（与 ctx 占用同式），
 *  output = output_tokens。usage 帧缺失的轮**整个字段缺席**（降级仅时长）——纯观测，绝不伪造 0。 */
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  model?: string;
  /** `inputTokens` 里缓存读 / 缓存写的那部分（2026-10-28，演示账号按价估费用：缓存读约原价一成）。引擎没报 ⇒ 缺席。 */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** 宿主保存的闸检查点：随既有 runLog JSON 落库，客户端只读；不新增数据库列。 */
export interface RunGateCheckpoint {
  version: 1;
  identity: string;
  baseSha: string | null;
  reviewClosed: boolean;
  /** T320 · 本组的风险档（server `risk-tier.ts`，review 闸入口算一次）：驱动 review 深度。缺席 = 还没算 / T320 之前的检查点。 */
  risk?: { tier: "low" | "medium" | "high"; reasons: string[] };
  /** 宿主 Verify 的最近结果。`fingerprint` 只落在可复用的结果上（复用规则见 server `verify-evidence.ts` 的 `verifyRerunReason`）；
   *  `tree` / `scriptSet` / `phase` / `pass` / `ms` 是那次真跑的身份与耗时，复用时进 `host verify reused` 行；
   *  `sansAudit` = 不含 AUDIT.md 的指纹，`auditSha` = 那次验到的 AUDIT.md 的 sha256（没有 AUDIT.md 就不带）：
   *  宿主写完自己那份 AUDIT.md 后，据这两项认出「变化只是宿主自己写的」才换指纹（`restampAfterHostAudit`）。
   *  `red` = 这份结果里红的脚本名（failed / timeout。`verify:prepare` 红了就是它一条）。只落在带指纹的结果上：
   *  同一份输入再取证时只重跑这几支，已经绿的不陪跑（server `verify-evidence.ts` 的 `redOnlyRerun`）。
   *  `fullMs` = 这份输入上最近一次整套真跑的耗时（只重跑红的那几支时沿用它）：算「这一次少跑了多久」用。 */
  verify: {
    floor: number;
    ran: number;
    allGreen: boolean;
    planned: number;
    fingerprint?: string;
    tree?: string;
    scriptSet?: string;
    phase?: RunPhase;
    pass?: number;
    ms?: number;
    sansAudit?: string;
    auditSha?: string;
    red?: string[];
    fullMs?: number;
  } | null;
}

export interface RunLogEntry {
  at: number;
  phase: RunPhase | "done" | "note";
  summary: string;
  /** T64 · 该条目对应引擎轮的墙钟毫秒；`"done"` 条目上是全 run 合计（= 各引擎轮条目之和）。
   *  note 等非引擎轮条目缺席。 */
  durationMs?: number;
  /** T64 · 该轮 token 台账；`"done"` 条目上是全 run 逐项合计。见 RunUsage 的降级语义。 */
  usage?: RunUsage;
  gateCheckpoint?: RunGateCheckpoint;
}

/**
 * 各类型已归档条目的条数。客户端在 WS 地址上带 `queue=slim` 后，`snapshot.queue` 与 `queue` 帧只带未归档的条目，
 * 已归档的只给这两个数。条目本身按页取：`GET /api/projects/:id/queue/archived?type=&offset=&limit=`。
 */
export interface QueueArchivedCounts {
  bug: number;
  feature: number;
}

/** `GET /api/projects/:id/queue/archived` 的回应：一页已归档的条目（归档时刻从新到旧）与这个类型的总条数。 */
export interface QueueArchivedPage {
  items: QueueItem[];
  total: number;
  offset: number;
}

export interface QueueItem {
  id: string;
  projectId: string;
  type: QueueItemType;
  title: string;
  detail: string;
  status: QueueItemStatus;
  orderIdx: number;
  createdBy: string;
  createdByName: string;
  /** 提交者 user id（结构随行、不展示）——引擎按其账号语言回复；chat 确认项 = 讨论中的提出者 */
  submitterId?: string;
  /** 外部系统的稳定键（2026-09-04，`genkiai-issue upsert --key <source>:<id>`）：同项目内唯一，
   *  服务端按它 upsert —— 同步任务重复执行永不重复建档。手工建的条目没有这一格。 */
  externalKey?: string;
  /** 条目来源标签（`--source getder` 之类），看板上一眼分清手工建的与同步来的；缺席 = 手工/席位建的。 */
  source?: string;
  createdAt: number;
  updatedAt: number;
  /** running 时所处阶段 */
  phase?: RunPhase | null;
  /** 失败/中断时定格的相位（2026-08-18 Ethan 拍板）：恢复重跑从这一相**续**，不从头。
   *  只在「该组真的跑起来过」的收尾路径写入（跑前拒绝没有可续的进度）；开跑消费后清空；
   *  编辑 title/detail/type 会清掉它——内容变了，"续跑"的前提（同一份判据、同一个范围）
   *  不再成立。组作业要求全员定格一致才续，否则整组从头（宁可重跑，不可跳过没跑过的相位）。 */
  resumePhase?: RunPhase | null;
  /** 瘦形状（`queue=slim`）里每条的 `summary` 只有前 200 个 UTF-16 单元，没有 `gateCheckpoint`：两端的卡片只画这么多。 */
  runLog: RunLogEntry[];
  error?: string;
  /** **仅客户端**的本地乐观行标记（服务端永不下发这个字段，也不入库）。
   *  `"saving"` = 帧已交给 socket、在等 `queue.ack`；`"failed"` = 服务端明确拒收。
   *  `ack{ok:true}` 到达时这一位**连同 `local-` id 一起消失**（行原地换成权威 `itemId`，
   *  见 stores.ts 的 `queue.ack` 与 review #10）—— 所以"是不是本地行"看这一位就够。
   *  带这个标记的行 id 形如 `local-<clientId>`，**服务端不认识它** —— 所以这类行不可
   *  拖拽/编辑/删除/归档，双端渲染都要按 `localSave` 关掉这些入口。
   *
   *  这是 bugfind #2（AUDIT `3ab18034`）的治本位：此前 queue 写入是无 ack 的
   *  fire-and-forget，条目只在服务端 `queue` 帧回声到达后才出现 —— 点完 Save 到那一刻
   *  之间，界面上没有任何东西，用户以为没保存成功。 */
  localSave?: "saving" | "failed";
}

/** 「未解决」的队列状态集 —— tab 未解决计数与队列显示排序的**同一事实源**。
 *  `failed` 算未解决（跑挂了还得有人管），`done`/`cancelled` 算已了结，
 *  `archived` 不在此列（它有独立的归档抽屉）。 */
export const UNRESOLVED_QUEUE_STATUSES: ReadonlySet<QueueItemStatus> = new Set(["pending", "running", "failed"]);

/** Feature/Bug 切换上那个数字：该类型还压着几条未解决。
 *
 *  T91 起**两端都调这一个** —— 此前 web 在 `QueuePanel` 里内联 filter、mobile 干脆没有数字，
 *  再各写一份就是第三处口径。判据只有一处：`UNRESOLVED_QUEUE_STATUSES`（连同 `type` 相等），
 *  于是改那份状态集时两端的数字必然一起变，不会一端跟一端不跟。
 *  `archived` 天然不计（它不在未解决集里），无需调用方另外过滤。 */
export function unresolvedCountOf<T extends { type: QueueItemType; status: QueueItemStatus }>(
  items: readonly T[],
  type: QueueItemType,
): number {
  let n = 0;
  for (const it of items) if (it.type === type && UNRESOLVED_QUEUE_STATUSES.has(it.status)) n += 1;
  return n;
}

/**
 * 队列显示排序：**未解决的在上、已了结的在下**（用户拍板：已完成但还没归档的堆多了
 * 会把没执行的淹掉）。
 *
 * 未解决组是**稳定分区**——组内相对次序原样保留（那就是用户拖出来的 `orderIdx`）。
 * 这一点是刻意的：两端的拖拽把手都只对 `pending` 渲染，拖动只会发生在未解决组内部，
 * 而组内次序不变意味着 web（按 store 顺序 splice）与 mobile（按可见槽位回写）两套
 * 既有的重排逻辑都**无需改动**。已了结组则按完成时间降序（八调二批，见函数内注释）。
 *
 * 纯显示层：不碰 `orderIdx`、不改服务端，Auto-Run 取下一条 pending 的执行顺序不受影响。
 */
export function sortQueueForDisplay<T extends { status: QueueItemStatus; updatedAt?: number }>(items: readonly T[]): T[] {
  const unresolved: T[] = [];
  const settled: T[] = [];
  for (const it of items) (UNRESOLVED_QUEUE_STATUSES.has(it.status) ? unresolved : settled).push(it);
  // 八调二批（用户指令）：已了结组**最新完成的排最前**（updatedAt 降序；sort 稳定，同刻保原序）
  // ——此前保留队列原序，新完成的会沉到老完成堆的尾部。未解决组仍原样（= 用户拖的 orderIdx）。
  settled.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return [...unresolved, ...settled];
}

export type RunStateKind = "idle" | "running" | "paused" | "stopping";

export interface RunState {
  state: RunStateKind;
  /** 向后兼容的当前 work-group leader；新客户端应优先读 currentItemIds。 */
  currentItemId?: string;
  /** 当前作业组的完整成员；组内所有卡片共享 status/phase 与同一套闸。 */
  currentItemIds?: string[];
  /** 当前稳定组 id（也是多成员组 rubric 文件名前缀）。 */
  currentGroupId?: string;
  /* `batchItemIds`（T161 的冻结批次）已废（2026-08-26 活水语义）：run 不再冻结批次，
   * 晚加的 pending 一样会被跑到；锁面板只看 `currentItemIds`（正在跑的那几条）。 */
  /** 多项 run 正在 phase 前产出/校验分组结论；不是暂停或结束。 */
  grouping?: boolean;
  phase?: RunPhase;
  itemType?: QueueItemType;
  startedAt?: number;
  startedByName?: string;
  /**
   * **已请求暂停、但当前 item 还没跑完**（T49）。
   *
   * 为什么必须是**服务端广播的事实**而不是客户端记住自己点过：点 pause 之后
   * `state` **仍然是 `"running"`**（要等当前 item 收尾才变 `"paused"`），
   * 于是在此之前界面上没有任何东西说明"你点过了" —— 这正是需求说的"看不出状态"。
   * 放在这里，`broadcastRun` 一发，**项目里每个成员的客户端都看得到**，
   * 刷新 / 重连也还在；做成客户端本地 state 的话这两条都没有。
   *
   * 只在服务端**真的受理了**那次 pause 时为 true（`pause()` 对非 running 会早返回），
   * 所以它同时也是"这次请求被接受了"的凭证。stop 不需要对应字段 ——
   * running 态点 stop 会立刻把 `state` 置成 `"stopping"` 广播出去，事实已经在了。
   */
  pauseRequested?: boolean;
  /** 服务端确认该暂停执行可继续（包括零 pending、全部成员终态后仍待结算）。
   *  旧服务端缺席时，客户端仍按 pending 条数判断；不适用于 idle 新开跑。 */
  canContinue?: boolean;
  /** 已处理但暂停待续/待结算的类型，包含被另一类型运行遮住的执行；当前活动执行不在列。
   *  idle 时客户端按所选类型启用 Continue，不能借另一类型的能力放行空跑。 */
  continuableTypes?: QueueItemType[];
  /** Auto-Run 仍 active、但正在 phase/pass 边界让引擎道给 held FIFO 的短窗口（B32）。 */
  yielding?: boolean;
  /**
   * T127 · **不是人按的暂停，是在等账号额度重置**（parked）。
   *
   * 复用 `paused` 而不新造状态词（Ethan 2026-08-20 裁定）：停法与手动暂停完全一致
   * （item 回 pending + resumePhase 定格），差别只在**为什么停**与**要不要自己醒**。三态：
   * - `number` —— 预计续跑时刻（ms）。唯一来源是 `cli-usage.ts` 的 `rejectionWindow`
   *   当场归因出的 `resetAt`；到点由服务端自己续跑。
   * - `null` —— parked，但**重置时刻读不到**。**不猜值**（不拿旧 KV、不解析错误文案里的数字），
   *   停在这儿等人工点 Continue。
   * - 缺席 —— 这不是 parked（普通手动暂停 / 其它状态）。
   *
   * 客户端据此把「Paused」换成「等额度重置（预计 …）」——**谎报 running 是本项的负例**。
   */
  parkedUntil?: number | null;
  /* `tier` / `tierReason`（T179 档位徽章）已随 rubric 相位与 light 快车道于 2026-09-13 退役：
   * 没有 rubric 文件就没有 `Tier:` 行可读；风险档只写进 runLog note，不再有运行时档位这回事。
   * 旧客户端读不到这两格 = 不显示徽章（本来就是缺席语义）。 */
  /** 2026-09-01（Meng 报"run 在跑但发送键回常规"）· run 输出此刻落在哪个房间（双房定型后恒 "task"）
   *  （hub 广播时经 `peekTaskRoom` 只探不建盖上；与"run 中任务页不能关"的守卫同一判据）。
   *  只在 running/stopping 时在场；缺席 = 此刻探不出落页（如全部页已接手、下一条输出才会
   *  新建页）——客户端**宁缺勿猜**，不显示 run 忙态。仅供展示（发送位忙态按页收窄），
   *  不参与任何调度判定。 */
  room?: string;
  totals: { done: number; failed: number; pending: number };
}

export type TurnActivity =
  | "idle"
  | "thinking"
  | "responding"   // 正在产出文本
  | "tool"         // 正在跑工具
  | "waiting_user" // 阻塞在 ask_user 上
  | "interrupting";

export interface TurnState {
  activity: TurnActivity;
  /** 例如当前工具名 "Bash: pnpm build" */
  detail?: string;
  turnId?: string;
  startedAt?: number;
  /** **已接单、正在等引擎道**：至少有一个 runExclusive 调用方（引擎 @ / Auto-Run 阶段 /
   *  Diff 面板 review）已经收下活儿，但引擎道被别的轮占着，还没轮到它起轮。
   *
   *  这是 bugfind #1（AUDIT `531d4ec2`）的治本位：`activity` 只描述**正在跑的那一轮**，
   *  等锁那一段整个没有状态可播 —— 非 maintain 项目里 `aiTyping` 恒假（那条只有对话助手
   *  会点），于是「@ 已提交 → 拿到锁」之间客户端一片死寂，用户以为没收到。
   *
   *  刻意做成 `activity` 之外的**正交字段**而不是新的 activity 枚举值：全站十余处
   *  `activity !== "idle"` 的语义是「**有一轮正在跑**」（急停按钮、丢弃改动/review 的
   *  引擎互斥、秒表），排队不该改变它们 —— 尤其 mobile Composer 会把发送键换成停止键，
   *  排队期间正该允许用户继续追加指令。三点动画走 `engineBusyOrQueued()` 这一个判据。 */
  queued?: boolean;
  /** 本轮输出所属的房间（双房定型：缺省 = 主对话 / "task"；旧注：缺省 = 默认页 / 空闲 /
   *  老服务端）。引擎轮 = turnRoom；对话席占道段（externalTurn）= 对话席锚定页。
   *  客户端据此把三点/typing 指示与「页正忙」判据钉在正确的页上，新建的空白页不再转三点。 */
  room?: string;
}

/** Chat 待处理水位：GenkiAI（引擎/助手）已读到的时间戳 + 是否有下一轮在排队。
 *  客户端据此给 seenTs 之后的人类消息打 pending 标（仅在有消费者时显示）。
 *  待投递清单本身**客户端自导**（stores.pendingChatMessages：messages + seenTs
 *  同一谓词）——不走帧下发，否则普通消息只广播 msg 帧时清单会陈旧（双数据源）。
 *  2026-08-27 · 播放/暂停阀门（`mode`/`chatq.mode` 帧）随功能整体下线（Meng 拍板）：
 *  队列只剩「忙时静默持有、放出时合并成一轮」这一种语义（2026-11-15 起合并投递，一批的边界见 server `heldBatchLength`），没有手动攒指令模式。 */
export interface ChatPendingInfo {
  /** 已消费水位 = max(mention chat-seen, run 双轮水位 cur, 助手轮开读时刻, ask 应答打包) */
  seenTs: number;
  /** @ 已排队等下一轮（engine-chat pending 集合）。助手侧的 debounce/重跑
   *  不进此位——那段时间 aiTyping 恒真，客户端 chatPendingLit 由它点亮 */
  queued: boolean;
  /** 静默持有中的消息（busy 时提交的 @ ——不在时间线里，服务端 kv 是唯一
   *  事实源；下一轮开始时物化进对话）。可选：旧服务端不发此字段。 */
  held?: ChatMessage[];
}

/** 通知深链 tab（APNs payload / web push data 共用词表；消费端各自映射到自家视图）。 */
export type PushTab = "chat" | "control" | "preview" | "history" | "tasks";

/** 非人类聊天作者（引擎产物/系统噪音）——服务端消费过滤与客户端 pending 判定的
 *  同一事实源（住在 types：server 只吃 shared 子路径，不能把 zustand 拖进来）。 */
export const NON_HUMAN_CHAT_AUTHORS: ReadonlySet<string> = new Set(["assistant", "system", "orchestrator"]);

/** 客户端「待投递 / pending」判定用的**非人类作者**口径：NON_HUMAN_CHAT_AUTHORS **加上** staff/Aide 席位
 *  （authorId `staff:<id>` 命名空间）。2026-09-06 olaf369 幕僚房实测：席位自己正在流式写的回复被
 *  `pendingChatMessages` 当成「GenkiAI 还没读的消息」列进队列面板、计数 +1——因为 NON_HUMAN_CHAT_AUTHORS
 *  只认 assistant/system/orchestrator。服务端的转录过滤**刻意不用**这个口径（Staff 往项目聊天的发言是
 *  团队声音，引擎该读到），所以单独一个函数，只给 pending 侧用。 */
export function isNonHumanChatAuthor(authorId: string): boolean {
  return NON_HUMAN_CHAT_AUTHORS.has(authorId) || authorId.startsWith("staff:");
}

/** T293 · 同域项目发来的建议（`genkiai-suggest`）在目标项目聊天里的 `meta.peer`：来源项目 + 在来源项目里替谁发的。 */
export interface PeerSuggestionMeta {
  fromProjectId: string;
  fromProjectName: string;
  requestedBy?: { id: string; name: string };
}

/** 这条消息是不是同域建议：作者是 GenkiAI（`assistant`），却是要目标项目的 AI 读并回答的队友话。
 *  两端把它画成「对方」气泡（T335，见 staff.ts `chatFaceOf`），发言人名是 `peerSenderName`。 */
export function peerSuggestionOf(m: { authorId: string; meta?: Record<string, unknown> | null }): PeerSuggestionMeta | null {
  if (m.authorId !== "assistant") return null;
  const peer = m.meta?.["peer"];
  if (typeof peer !== "object" || peer === null) return null;
  const p = peer as Record<string, unknown>;
  if (typeof p["fromProjectId"] !== "string" || typeof p["fromProjectName"] !== "string") return null;
  const by = p["requestedBy"] as Record<string, unknown> | undefined;
  const requestedBy = by && typeof by["id"] === "string" && typeof by["name"] === "string" ? { id: by["id"], name: by["name"] } : undefined;
  return { fromProjectId: p["fromProjectId"], fromProjectName: p["fromProjectName"], ...(requestedBy ? { requestedBy } : {}) };
}

/** T335（Ethan 2026-10-31「这个『其他人』就叫『xx Project』」）：同域建议在「对方」气泡 meta 行里的发言人名。 */
export function peerSenderName(peer: PeerSuggestionMeta): string {
  return `${peer.fromProjectName} Project`;
}

/** T335 · 同域建议的连发折叠（两端同一份）：上一条也是**同一来源项目**的建议正文、3 分钟内 ⇒ 续行，与人类消息的连发同一口径。
 *  上一条是 GenkiAI 回复、人或别的项目的建议 ⇒ 另起一只气泡。 */
export function isPeerContinuation(prev: { authorId: string; kind: string; createdAt: number; meta?: Record<string, unknown> | null } | undefined, m: { authorId: string; createdAt: number; meta?: Record<string, unknown> | null }): boolean {
  if (!prev || prev.kind !== "text") return false;
  const a = peerSuggestionOf(prev);
  const b = peerSuggestionOf(m);
  return !!a && !!b && a.fromProjectId === b.fromProjectId && m.createdAt - prev.createdAt < 180_000;
}

/** 队友话的「说话人」：同域建议 = 来源项目里发起它的那个人（回复语言 / 时区跟他走），其余 = 作者本人。 */
export function speakerIdOf(m: { authorId: string; meta?: Record<string, unknown> | null }): string {
  return peerSuggestionOf(m)?.requestedBy?.id ?? m.authorId;
}

/** 服务端读取链的「队友话」口径：人类发言 + 同域建议。AI 自己的回复、引擎产物、系统通告都不算。 */
export function isTeamVoice(m: { authorId: string; meta?: Record<string, unknown> | null }): boolean {
  return !NON_HUMAN_CHAT_AUTHORS.has(m.authorId) || peerSuggestionOf(m) !== null;
}

/** @GenkiAI 字面量判定——2026-08-28 全员直达后**不再参与任何路由**（服务端把 project
 *  chat 的每条人类消息都发给 AI）。仅剩两个消费面：历史消息的渲染剥前缀
 *  （stripLeadingGenkiAIMention）与人名解析的 AI 排除（parseHumanMentions）。 */
export const GENKIAI_MENTION_RE = /@genkiai(ai)?\b/i;

/** 只匹配**开头**的 @GenkiAI/@genkiai 前缀（含其后紧邻空白）。与 `GENKIAI_MENTION_RE`
 *  同形（`@genkiai` + 可选 `ai` + 词边界、大小写不敏感），但钉死在位置 0 且要求其后
 *  是空白或结尾——句中的 @GenkiAI 必须原样保留（团队模式下「刚才 @GenkiAI 说的那个」
 *  是有意义的原文），后面跟标点的也不动（那不是自动补出来的形状）。 */
const LEADING_GENKIAI_RE = /^@genkiai(ai)?(?=\s|$)\s*/i;

/**
 * 气泡渲染时剥掉开头的 @GenkiAI 前缀 —— **纯渲染层**，线上文本一个字都不改。
 *
 * 全员直达（2026-08-28）后新消息落库原文本来就不带前缀，这里剥的是**存量历史**：
 * T115（2026-08-17）～全员直达之间 sendChat 自动补出的那批 `@GenkiAI ` 开头消息，
 * 以及更早用户手打的前缀。用户句中的 @GenkiAI 仍原样保留（那是有意义的原文）。
 *
 * 剥完若正文为空（整条就是「@GenkiAI」）则返回原文——不出现空气泡。
 * 返回值 !== 入参 即「这条带过 @ 前缀」，调用方据此挂机器人角标（历史消息原本靠
 * 时间线上真带 @ 自解释，剥了要有东西顶上）。
 */
export function stripLeadingGenkiAIMention(text: string): string {
  const stripped = text.replace(LEADING_GENKIAI_RE, "");
  return stripped.trim() ? stripped : text;
}

/** 名字延续字符——判定「@名字」的边界用。Unicode 字母/数字覆盖中日韩与拉丁等全部
 *  书写系统，另收 `_ · -`（与渲染侧 `splitMentions` 的字符类同款三个连接符）。
 *  空格**不在**此列：显示名本身可以含空格，靠成员名单最长匹配吃进来，不靠字符类。 */
const NAME_CHAR_RE = /[\p{L}\p{N}_·-]/u;

/**
 * 人类 @ 解析——从一条消息文本里解出被 @ 到的**成员显示名**。
 *
 * 为什么必须拿成员名单来匹配、而不能用「@ 后面一串名字字符」的正则反推：
 * 显示名可以含空格（`@Ethan Meng`），字符类不含空格的正则反推只能拿到 `@Ethan`，
 * 含空格的名字必然解错人。所以这里反过来做：以成员名单为词表，在文本里按**最长优先**扫匹配。
 * （2026-09-17 起输入框不再帮忙补人名——`@` 是 Auto-Input 预设词语；手工敲出的 `@Name` 仍走这里推送。）
 *
 * 规则：
 * - 最长优先：名字互为前缀时（`Ethan` / `Ethan Meng`）命中更长的那个。
 * - 大小写不敏感；返回的是**名单里的原始写法**，不是文本里的写法。
 * - 排除 GenkiAI（AI 分流是 `GENKIAI_MENTION_RE` 那条独立路径，不走人类通知）。
 * - 去重：同一个人被 @ 多次只返回一次，按首次出现顺序。
 * - `@` 前必须是文本开头 / 非名字字符（`a@b.com` 不算提及）；紧邻上一个提及之后
 *   也算合法边界，所以 `@A@B` 与 `@A @B` 同解。
 * - 名字后若紧跟名字字符则不算命中（成员 `Al` 不会从 `@Alice` 里被误解出来）。
 *
 * **只解析、不做权限判定**：发送者自 @、非本项目成员的排除都由调用方按 userId 处理
 * （按 id 比按名字可靠——显示名可重名、可改名）。
 */
export function parseHumanMentions(text: string, memberNames: readonly string[]): string[] {
  if (!text || memberNames.length === 0) return [];
  const cands = [...new Set(memberNames.map((n) => n.trim()))]
    .filter((n) => n.length > 0 && !GENKIAI_MENTION_RE.test(`@${n}`))
    .sort((a, b) => b.length - a.length);
  if (cands.length === 0) return [];
  const lowerText = text.toLowerCase();
  const lowerCands = cands.map((n) => n.toLowerCase());

  const hits: string[] = [];
  const seen = new Set<string>();
  let i = 0;
  let atBoundary = true; // 文本开头
  while (i < text.length) {
    const ch = text[i]!;
    if (ch !== "@" || !atBoundary) {
      atBoundary = !NAME_CHAR_RE.test(ch);
      i += 1;
      continue;
    }
    let matched = -1;
    for (let k = 0; k < cands.length; k++) {
      const name = lowerCands[k]!;
      if (!lowerText.startsWith(name, i + 1)) continue;
      const after = text[i + 1 + name.length];
      if (after !== undefined && NAME_CHAR_RE.test(after)) continue; // 更长的名字还没试完，别提前吃掉
      matched = k;
      break;
    }
    if (matched < 0) {
      atBoundary = false;
      i += 1;
      continue;
    }
    const key = lowerCands[matched]!;
    if (!seen.has(key)) {
      seen.add(key);
      hits.push(cands[matched]!);
    }
    i += 1 + key.length;
    atBoundary = true; // 紧邻的下一个 @ 仍算提及
  }
  return hits;
}

export interface BgTask {
  id: string;
  description?: string;
  taskType?: string;
  startedAt: number;
  lastProgressAt?: number;
  tokens?: number;
  /** 缺省视为 running。2026-07-19 T2 起服务端终态即删（Status 只显示活跃任务），
   *  正常不再下发非 running 条目；字段保留作线上兼容 + 客户端防御过滤
   *  （旧服务端可能仍广播终态条目）。orphaned = 所属轮已结束而任务仍在跑。 */
  status?: "running" | "completed" | "failed" | "orphaned";
  endedAt?: number;
  /** 来源：dev = 引擎轮内启动；chat = 聊天助手轮内启动 */
  source?: "dev" | "chat";
}

export interface StepItem {
  text: string;
  done: boolean;
}
export interface StepGroup {
  title: string;
  items: StepItem[];
}

/** STATUS.md / PLAN.md(旧 STEP.md) / VERIFY.md 的容错解析结果 */
export interface StepsDoc {
  phase?: string;
  lastAction?: string;
  blocker?: string;
  updated?: string;
  workstreams: StepGroup[];
  verify: StepGroup[];
  /** 项目根存在 PLAN.md（右栏默认展开组的判定依据） */
  hasPlan?: boolean;
  parsedAt: number;
}

export interface AskOption {
  label: string;
  description?: string;
}

/** 多问题 ask 卡的单个问题（各自带选项/多选语义，逐问作答、一次提交）。 */
export interface AskQuestion {
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect: boolean;
}

export interface AskRequest {
  id: string;
  projectId: string;
  /** 单问题正文；多问题卡里是可选的引言（空串 = 无引言，客户端隐藏）。 */
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect: boolean;
  /** 多问题卡：一次 ask_user 携带多个独立决定，每问单独作答（2026-07-10：
   *  单问题模型下引擎把 Q1/Q2/Q3 塞进一段正文，点任一选项整卡就被 resolve）。 */
  questions?: AskQuestion[];
  createdAt: number;
  /** 注册时刻的项目聊天高水位（**单调化时间轴**，非墙钟）——应答附带"提问之后的聊天"
   *  的下界。createdAt 是墙钟，密集消息把消息时间戳单调推到墙钟之前时会漏（服务端用）。 */
  chatFloor?: number;
  /** T109 面A：仅 owner/admin 组成员可作答（staff 建项审批卡）。服务端 ask.answer 强制；
   *  客户端据此对非管理员禁用按钮（禁不禁都拦得住，展示层只是少一次徒劳点击）。 */
  adminOnly?: boolean;
  /** 决议 B-F1（第5轮）：这张卡只能由**本 Space 的指定创作者**（`isSpaceAdmin` = `resolveOwnerUserIds` 集合）作答 ——
   *  seat-root 提权卡专用，比 `adminOnly` 更窄（后者还放行 Admin 组日常管理员）。服务端 ask.answer 强制。
   *  不配 ownerEmails 的单机 / 母舰形态下 `isSpaceAdmin` 退到 role owner，与原行为一致。 */
  spaceAdminOnly?: boolean;
  /** 只有本 Space 的指定创作者（`isSpaceAdmin`）能选的那几个选项（按选项文字；Remote Instance 重新接入卡的「Permanently deny」）。
   *  其余选项人人可选。服务端 ask.answer 强制；客户端对别人把这几个按钮置灰。 */
  ownerOnlyOptions?: string[];
  /** T156 · 这张卡是**替谁**问出来的（userId）。`chat` / `mention` / Assistant 聊天来源可有值 ——
   *  服务端据此把"有人需要你决定"这条推送收窄到那个人；Auto-Run/cron/门禁的卡没有这一位，
   *  照旧全项目广播。客户端不消费它。 */
  askerId?: string;
  /**
   * **谁问的这张卡**（bugfind #1 的治本位，判据见 `ask-origin.ts`）。
   *
   * 这里曾经是一位 `source: "session" | "autorun"`，而 `autorun` 那一位填的其实是
   * "这一轮跑在引擎道上" —— 定时任务落到空闲引擎道时会挂着 `Auto-Run` 徽标而并没有
   * Auto-Run，普通聊天 @ 的卡也会跟着挂上"确认按钮由 Auto-Run 自动处理"这句假话。
   * **不要把它改回一位布尔**：来源是数据，不是从"跑在哪条道"推出来的。
   */
  origin: AskOrigin;
  /** 人读得懂的来源补充：定时任务的 title / @ 的人 / 请求者。空 = 不显示。 */
  originLabel?: string;
  /** 阶段门禁请求（phase_gate 工具发起）；普通 ask 无此字段 */
  gate?: GateId;
  /** Live View（2026-08-29）：这张卡是"请人接管云端浏览器"的请求 —— 客户端在卡上
   *  额外渲染"打开我的浏览器"按钮（本地打开 Live View 面板，不作答）。AI 侧由
   *  ask_user 的 browserTakeover 参数声明；答卡即交还驾驶权。 */
  browserTakeover?: boolean;
  /** 这张卡是「请主人在手机上操作一下」的请求（锁屏密码、登录、付款、系统弹窗）——
   *  客户端在卡下面嵌主人 iPhone 插件的实时画面（`/ws/phoneview`）。AI 侧由 ask_user 的 `phoneTakeover` 声明；
   *  服务端只给主人直接起的轮里、没有共享的 Assistant 席位留着这一位，而且主人的插件里要有已配对的主机，别处一律丢掉。 */
  phoneTakeover?: boolean;
  /** Authenticated room member whose own browser is being handed back. Server validated. */
  browserUserId?: string;
  browserUserName?: string;
  /** 这张卡归属的房间（双房定型：缺省 = 主对话；"task" = 任务面；staff 房 / 老服务端缺省）。
   *  服务端发布卡时确定归属页，快照沿用此页。它决定 ask / answer
   *  **消息行**落哪个房。**2026-09-16 起客户端不再据它决定卡弹在哪**：一个聊天窗口的卡不分来源排成一条队、
   *  一次弹一张（`ask-queue.ts`），项目房的卡全弹在项目聊天窗口，席位房的卡弹在 Assistant 聊天窗口。 */
  room?: string;
}

// ─── 项目阶段状态机（服务端硬门禁；prompt 只描述当前阶段该做的事）──────────

export type ProjectPhase = "design" | "develop" | "verify" | "deploy" | "maintain";

/**
 * 门禁 ID：
 *  A/B/C = DESIGN 内三道记录闸（需求真相 / 架构 / 执行计划）——批准只盖章不切阶段
 *  develop = 进入 DEVELOP 的确认闸：C 批准后服务端把 PLAN.md 发进聊天，
 *            用户看过实际文件再批这道闸，阶段才真正切换（design/maintain → develop）
 *  verify / deploy / maintain = 对应阶段的进入闸
 */
export type GateId = "A" | "B" | "C" | "design" | "develop" | "verify" | "deploy" | "maintain";

export interface GateRecord {
  by: string;
  at: number;
}

export interface PhaseState {
  phase: ProjectPhase;
  /** DESIGN 三闸批准记录（进入后续阶段仍保留，作审计与 UI 展示） */
  gates: { A?: GateRecord; B?: GateRecord; C?: GateRecord };
  updatedAt: number;
}

export const PHASE_ORDER: ProjectPhase[] = ["design", "develop", "verify", "deploy", "maintain"];

/** 每项目托管 dev server 会话（服务端 spawn：临时端口 + strictPort + 127.0.0.1 + vite --base 子路径） */
export interface WebSessionInfo {
  projectId: string;
  status: "starting" | "ready" | "error";
  /** dev 目录（相对项目根："frontend" | "web" | "."） */
  appDir: string;
  /** "vite" | "next" | "generic" */
  framework: string;
  /** dev server 监听端口（仅 127.0.0.1；客户端一律走网关代理） */
  port: number;
  /** starting 阶段的过程文案（英文，直接展示） */
  detail?: string;
  /** status=error 时的可读原因（含 dev server 日志尾巴） */
  error?: string;
  /** status=error 时的错误码；"web_no_app" = 项目还没有 web 前端（非故障，UI 给友好空态）；"deps_missing" = dev 命令不在（127 / command not found，先装依赖，重试没用） */
  errorCode?: string;
  /** 项目级能力凭证（128-bit hex）：预览一切流量走 /preview/web/:pid/:nonce/…，
   *  免 cookie 鉴权 —— 沙箱 iframe（opaque origin 不带 SameSite cookie）/ WebView 通吃。重起 dev server 不换，只有 Reset access 换 */
  nonce?: string;
  /** 租户实例公网模式（2026-09-11；2026-09-24 W1 加闸；3-4 起闸在工作机上的接入端里）：接入端在安全组放开的那一段里占一个端口当门、反代到只绑回环的 dev server，
   *  这是给人**新标签打开**的入口链接 `https://pv-<space>-<门端口>.<基域>/__gk/<token>`（2026-10-17 起走预览域名，经 Cloudflare 与 relay 反代到工作机的门；
   *  Studio 不知道基域时回落 `http://<公网 IP>:<门端口>/__gk/<token>`）。开一次种 cookie，之后整站可看；没 cookie 一律 403 ——
   *  另一个 origin，与 Studio 什么都不共享。缺省（母舰）不带：面板仍沙箱 iframe 内嵌。 */
  publicUrl?: string;
  /** 公网模式的门端口（工作机上 3000–3099 里占的那一个）：`genkiai-web url --lan` 用它拼 `http://localhost:<门端口>/__gk/<token>` 给同机的 cloak 容器。 */
  publicPort?: number;
  startedAt: number;
}

/** 每项目 iOS 模拟器预览会话（服务端自管；坐标一律归一化 0..1，客户端无需知道像素尺寸） */
export interface DeviceSessionInfo {
  projectId: string;
  status: "starting" | "ready" | "error";
  /** CoreSimulator 设备 UDID（genkiai-<projectId> 专属克隆） */
  udid: string;
  /** 展示名（"iPhone 17 Pro"） */
  deviceName: string;
  /** 运行时展示名（"iOS 26.5"） */
  runtime: string;
  /** starting 阶段的过程文案（英文，直接展示："Booting simulator…" 等） */
  detail?: string;
  /** status=error 时的可读原因 */
  error?: string;
  /** status=error 时的错误码；"ios_no_app" = 项目没有 iOS 应用（非故障态） */
  errorCode?: string;
  startedAt: number;
}

/** 项目的预览能力（fs 实时检测，随 AI 建应用而变化） */
export interface PreviewCaps {
  web: boolean;
  ios: boolean;
  /** 2026-10-12 · 远程协助（地球菜单的 Remote Instance 一组）可用：Studio 有 https 公网地址与门户基域可发下载命令。缺省 = 老服务端 ⇒ 不显示这一组。 */
  remote?: boolean;
}

// ─── 远程协助（research/remote-assist-plan-2026-10-12.md）─────────────────────

/** 每个项目的主机上限（Ethan 2026-10-12：一共 6 台，Windows / Linux / macOS 合计，待接入的也算）。服务端主机表与两端面板共用这一个数。 */
export const REMOTE_HOST_LIMIT = 6;
/** 备注名上限（字符，按码点）。 */
export const REMOTE_LABEL_MAX = 32;

/** 界面上的主机名：有备注名用备注名，没有用主机名；待接入又没起名 ⇒ "New host"；再没有用 id。 */
export const remoteHostTitle = (host: Pick<RemoteHostInfo, "id" | "label" | "name" | "pending">): string => host.label || host.name || (host.pending ? "New host" : host.id);

/** 远程作业的状态：queued = 主机离线排队 / sent = 已下发未开跑 / running / done（exit 0）/ failed（非 0 或出错）/ killed / timeout / lost（主机重连后不认这条）。 */
export type RemoteJobState = "queued" | "sent" | "running" | "done" | "failed" | "killed" | "timeout" | "lost";

export interface RemoteArtifactInfo {
  name: string;
  bytes: number;
  sha256: string;
  /** 按扩展名与魔数判的 content-type（image/png 等可内嵌预览）。 */
  type: string;
}

export interface RemoteJobInfo {
  id: string;
  hostId: string;
  kind: "run" | "shot";
  /** 一行摘要：脚本首行 / "screenshot"。 */
  title: string;
  state: RemoteJobState;
  exit: number | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  /**
   * 子进程输出的最后一行（进度就是它，`[n/m]` 由作业自己打印）。属于输出：只在主人 / 席位的读口里有（主人的 `/hosts`、`/jobs/<id>`、log、席位面）；
   * 广播帧、进房快照与成员的 `/hosts` 不带（Ethan 2026-10-12：看输出只给 owner）。
   */
  lastLine?: string;
  bytes: { out: number; err: number };
  /** 输出到了 64 MiB 上限 ⇒ 停收并标记。 */
  truncated: boolean;
  artifacts: RemoteArtifactInfo[];
  error?: string;
}

export interface RemoteHostInfo {
  id: string;
  /** 备注名（主人起的，项目内不重名；Ethan 2026-10-12）。空 = 没起名 ⇒ 界面显示 `name`。老服务端没有这一项。 */
  label?: string;
  /** 主机名（主机自报）。 */
  name: string;
  /** windows | linux | darwin（主机自报）。 */
  os: string;
  arch: string;
  user: string;
  /** genkiai-assist 自报的版本串。 */
  version: string;
  online: boolean;
  lastSeenAt: number | null;
  /** 接入时刻；待接入的 = 创建时刻。 */
  enrolledAt: number;
  jobs: RemoteJobInfo[];
  /**
   * 待接入（Ethan 2026-10-12：点 Create 就进 n/6）：主人建了、机器还没跑安装命令连上来 —— 占名额、可改名可删除，不能跑任务；
   * `os` / `arch` 是创建时选的系统，`name` / `user` / `version` 为空。老服务端没有这一项。
   */
  pending?: boolean;
  /**
   * 等项目批准重新接入（Ethan 2026-10-13）：这台机器开机后第一次连上来，卡片在项目聊天里等人点 Allow / Trust / Deny / Permanently deny。
   * 等待期间不算在线、不派任务。`keyChanged` = 这次的机器密钥与上次批准的不同。
   */
  awaiting?: { since: number; keyChanged: boolean };
  /** 主机跑的是不认重新接入批准的老 genkiai-assist（hello 不带机器密钥）：照常可用，面板标「请更新」。 */
  outdated?: boolean;
  /** 有人点过「Trust this machine」：这台机器（同一把机器密钥）以后开机不再问。 */
  trusted?: boolean;
  /** 2026-10-21 · 这台机器的内存占用（%）：genkiai-assist 随每 20 s 一帧 status 报，在线才有，老程序不报。 */
  memLoad?: number;
  /** 2026-10-21 · genkiai-assist 守护最近一次警告 / 停掉（一小时内的才带）：任务进程失控、内存将尽。stop = 守护已停掉那条任务（或它留下的进程）。 */
  guard?: { level: "warn" | "stop"; reason: string; at: number; jobId?: string };
  /** 机器密钥指纹（`XXXX-XXXX-XXXX-XXXX`）；老程序接入的、还没出示过密钥的没有。 */
  fingerprint?: string;
  /** 这台主机下次怎么启动 / 怎么更新（按它的系统拼好的一行命令；待接入的没有）。 */
  commands?: RemoteHostCommands;
  /** 2026-11-21 · genkiai-assist 在 hello 里报的能力（`["live"]` = 能给手机实时画面）。老程序、待接入的、没连过的没有。 */
  caps?: string[];
  /**
   * iPhone 插件房间（`iphone:<userId>`）里等主人决定的那次重新接入：只在主人读自己房间的主机表、而且主机正在等的时候带。
   * `key` 是这次请求的标识（不透明），作答时原样带回；`text` 是给主人看的那句话（谁、主机名、系统账号、机器密钥变没变）。
   */
  approval?: { key: string; text: string };
}

/** iPhone 检查里缺的一样（`iphone.py check` 的 `missing[].code`，加上 Studio 自己判的三样）。 */
export type RemotePhoneMissingCode =
  | "no_phone"
  | "not_trusted"
  | "developer_mode"
  | "passcode"
  | "no_go_ios"
  | "no_wda"
  | "wda_old"
  | "bound_elsewhere"
  | "not_set_up"
  | "ios17_tunnel"
  | "several_phones"
  /** Studio 判的：主机不在线 / 没被批准（没跑作业）。 */
  | "host_offline"
  /** Studio 判的：主机上没有 python3。 */
  | "no_python"
  /** Studio 判的：作业失败、没吐出检查结果（text = 最后一行错误）。 */
  | "host_failed";

export type RemotePhoneOp = "check" | "setup" | "release";

/**
 * `POST /api/projects/iphone:<userId>/remote-assist/phone` 的结果：
 * `iphone.py check --json [--do setup|release]` 打出的那个对象，加上这次做的是什么、什么时候。
 * 主机不在线 / 作业失败时由 Studio 填（`missing` 里是 `host_offline` / `no_python` / `host_failed`）。
 */
export interface RemotePhoneCheck {
  op: RemotePhoneOp;
  at: number;
  /** 手机绑在这个房间、WDA 答应。 */
  ready: boolean;
  /** 没找到能用的手机、或手机绑在别处时是 null。 */
  phone: { udid: string; name: string; model: string; ios: string } | null;
  binding: "this" | "other" | "none" | "unknown";
  /** 缺的那几样，按该修的次序；text 是一句给人看的英文。 */
  missing: { code: RemotePhoneMissingCode | string; text: string }[];
  /** 这次操作（setup / release）失败的原因等；没有 = null。 */
  message: string | null;
}

/** `/ws/phoneview` 的画面状态（服务端 → 观看端 `hello` / `state` 的 `state`）。 */
export type PhoneViewState = "connecting" | "live" | "offline" | "no_host" | "outdated" | "error" | "ended" | "idle_released";

/** `/ws/phoneview` 服务端发给观看端的文字帧。二进制帧 = `[u32 BE 头长][头 JSON {w,h,dropped?}][JPEG]`。 */
export interface PhoneViewServerMsg {
  t: "hello" | "state";
  state: PhoneViewState;
  reason?: string;
  /** here = 这条连接在收画面；elsewhere = 同一个人在别的设备上看着（发 `claim` 抢过来）。 */
  viewing: "here" | "elsewhere";
  elsewherePlatform?: string;
  host?: { id: string; label: string };
  /** 手机屏幕的大小（点）。 */
  screen?: { w: number; h: number };
}

export interface PhoneViewErrMsg {
  t: "err";
  code: string;
  message: string;
}

/** 观看端 → 服务端的输入（坐标是画面的比例 0..1；服务端逐项钳制、只取白名单字段）。 */
export type PhoneViewInput =
  | { t: "tap"; x: number; y: number }
  | { t: "long"; x: number; y: number; ms: number }
  | { t: "swipe"; x1: number; y1: number; x2: number; y2: number; ms: number }
  | { t: "text"; text: string }
  | { t: "key"; key: "home" | "lock" | "volup" | "voldown" | "backspace" | "enter" };

/** 观看端 → 服务端的文字帧。 */
export type PhoneViewClientMsg = { t: "ack" } | { t: "claim" } | { t: "restart" } | PhoneViewInput;

/** 已接入主机的启动与更新命令（服务端按主机的系统 / 架构与项目拼）。 */
export interface RemoteHostCommands {
  /** 再启动这一个项目：Windows 在主目录起 genkiai-assist.exe（登录时任务计划程序自启；restart.bat 起全部配对，手动双击）；Linux 重启用户单元，没有单元就在主目录前台跑；macOS kickstart / bootstrap LaunchAgent，都不行就在主目录前台跑。 */
  start: string;
  /** 下载最新的 genkiai-assist 并用已保存的配对启动（不需要新码）。 */
  update: string;
}

/** 被「Permanently deny」的机器（按机器密钥指纹）：这个项目不再接受它重新接入，也不接受它拿新码配对。只有主人能看、能解封。 */
export interface RemoteBlockedMachine {
  fingerprint: string;
  /** 被拒时那台主机的名字（备注名 || 主机名）。 */
  title: string;
  os: string;
  at: number;
  by: string;
}

/** `POST …/remote-assist/code` 的回包：配对码只在这里出现一次（服务端只存 sha256）。 */
export interface RemotePairIssue {
  code: string;
  expiresAt: number;
  /** 人用浏览器点开能看到安装步骤的链接（程序 `--join` 的参数就是它）。 */
  joinUrl: string;
  /** 下载基址（门户基域，如 https://rsi.am/dl）。 */
  downloadBase: string;
  /** 两步安装命令，按目标系统 / 架构。darwin 两项老服务端没有。 */
  commands: { windows: string; linuxAmd64: string; linuxArm64: string; darwinArm64?: string; darwinAmd64?: string };
  /** 二进制文件名（配 `downloadBase` 拼 `.sha256` 的地址）。darwin 两项老服务端没有。 */
  binaries: { windows: string; linuxAmd64: string; linuxArm64: string; darwinArm64?: string; darwinAmd64?: string };
  /** 项目已有几台（含刚建的这台与别的待接入的；删掉的不计）/ 上限。 */
  hosts: { used: number; limit: number };
  /** 创建时起的备注名（规范化后；空 = 没起）：这台机器接入后就叫这个。 */
  label?: string;
  /** 这枚码给哪台待接入主机（刚建的那台，或换码的那台）。老服务端没有这一项（码不绑主机，接入前不进主机表）。 */
  hostId?: string;
}

/** `GET …/remote-assist/jobs/<id>/log` 的回包：两条流各一段文本与下一次该从哪里起。 */
export interface RemoteJobLog {
  job: RemoteJobInfo;
  out: string;
  err: string;
  next: { out: number; err: number };
}

export interface PresenceUser {
  id: string;
  name: string;
  avatarUrl?: string;
  online: boolean;
  typing?: boolean;
}

export interface SessionInfo {
  hasSession: boolean;
  sessionId?: string;
  model?: string;
  effort?: string;
  /** 规划模型（Gate A→C 窗口内的会话轮用；**项目级覆写 ?? 全局默认**，已解析成生效值） */
  planModel?: string;
  /** 规划轮 Effort（项目覆写或实例默认） */
  planEffort?: string;
  /** 休眠字段（2026-10-13 Chat 并入 Dev，对话席用 Dev 模型）：Chat 角色的生效值（项目级覆写 ?? 全局默认），只为旧客户端保留 */
  chatModel?: string;
  /** Chat 助手 Effort（项目覆写或实例默认） */
  chatEffort?: string;
  reviewModel?: string;
  reviewEffort?: string;
}

/** 会话上下文占用 — 全部取自 CLI 事件的真实数字（assistant.usage / result.modelUsage），非估算。 */
export interface ContextInfo {
  /** 最近一次 API 响应时的上下文 token（input + cache_read + cache_creation + output）；null = 尚无数据 */
  usedTokens: number | null;
  /** 模型上下文窗口（result.modelUsage[model].contextWindow）；null = 未知 */
  windowTokens: number | null;
  /** 已用百分比 0-100（两个真实数相除）；任一缺失时为 null */
  percent: number | null;
  /** CLI 正在压缩（手动 /compact 或自动压缩，system/status 事件驱动） */
  compacting: boolean;
  updatedAt: number | null;
  /** 最近一次压缩结果；pre/postTokens 来自 CLI compact_boundary 事件（对话段真实 token） */
  lastCompact: { at: number; ok: boolean; error?: string; preTokens?: number; postTokens?: number } | null;
}

/** 2026-09-29 · 项目设置里「会话上下文」行要的四格（`GET /api/projects/:id/context`，与 snapshot 同名字段同源）——
 *  给**不是活跃房**的项目开设置时按需拉一次（ctx / session / turn 帧只推订阅者）。 */
export interface ProjectContextView {
  ctx: ContextInfo;
  session: SessionInfo;
  turn: TurnState;
  aiTyping: boolean;
}

/** 母舰的独立控制页（`client/ops/`）。主项目没有 dev server 可预览，web / iOS 主项目顶栏的地球按钮直接打开它（2026-10-12 Ethan）。 */
export const OPS_PAGE_URL = "https://ops.rsi.am";

/** GenkiAI 主项目的服务发布/重启状态。触发入口只有独立控制页 ops.rsi.am（经母舰 `/api/ops/restart-services`）；客户端只读这份进度（`serviceRestart` 帧）。 */
export type MainServiceRestartStage =
  | "idle"
  | "building_engine"
  | "engine_build_failed"
  | "building_studio"
  | "studio_build_failed"
  | "marker_failed"
  | "restarting_engine"
  | "engine_restart_failed"
  | "restarting_studio"
  | "studio_restart_failed";

export interface MainServiceRestartInfo {
  state: "idle" | "running" | "failed";
  stage: MainServiceRestartStage;
  startedAt?: number;
  detail?: string;
}

// ── 租户机自更新 + 备份（T157）────────────────────────────────────────────────

/**
 * 租户机自更新状态机的可观察态（T157）。顺序是 `idle → checking → building → (waiting)* →
 * snapshotting → switching → restarting`；`update_failed` 是 build / 回退快照 / 切换任一步失败
 * 的终态，下一次检测重试。`waiting` = 目标版本已 build 好、非强制且本机 busy，无限等。
 */
export type HostUpdateState =
  | "idle"
  | "checking"
  | "building"
  | "waiting"
  | "snapshotting"
  | "switching"
  | "restarting"
  | "update_failed";

export interface HostUpdateInfo {
  state: HostUpdateState;
  /** 本机正在跑的版本（发布产物的 version.json；母舰/开发态为 `dev-<sha>`） */
  version: string;
  /** 已知的目标版本（S3 target.json）；null = 尚未检测到 / 与本机相同 */
  targetVersion: string | null;
  /** 人可读的补充（build 失败尾巴、等待原因、切换进度） */
  detail?: string;
  updatedAt: number;
  /** 目标标记带 force（无视 busy） */
  force?: boolean;
}

/**
 * 2026-09-09 · relay 自身的产物两位（ops.rsi.am 控制页 relay 卡的「构建」一行；母舰 relay-drift 推送按同一判定）。
 *
 * 为什么是**两位**而不是一个版本号：那天 Space 的「按住说话」哑了一整天，唯一堵点是
 * relay 的磁盘产物已经换成新的、而进程从头到尾没重启（restarts 停在 71）。只报一个
 * "磁盘上是哪一份"会显示「relay 是最新的」—— 这个 bug 照样看不见。
 * 所以 `artifact` 必须是**进程启动那一刻**的快照，`onDisk` 才是现读磁盘。
 */
export interface RelayBuildInfo {
  /** relay 进程启动那一刻读到的清单指纹 = 它此刻真正在跑的那一份 */
  artifact: string;
  /** relay 主机磁盘上此刻的指纹；relay 算不出来时 null */
  onDisk: string | null;
  /** relay 进程启动时刻，ISO。线上 relay 上报的是 epoch ms（老一代也是），母舰 `parseRelayBuildInfo` 解析时转 ——
   *  与部署回执的 `startedAt`（deploy-relay.mjs，同样 ISO）一个名字一种编码（review A10, 2026-09-23）。没报 / 非法 ⇒ null。 */
  startedAt: string | null;
  pid: number;
}

/** `needs_deploy` 仓里有新代码没推上去（要整轮 deploy）；`needs_restart` 推上去了但进程还在跑旧的（restart-only 就够）。 */
export type RelayBuildState = "current" | "needs_deploy" | "needs_restart" | "unknown";

export interface RelayBuildRow extends RelayBuildInfo {
  /** 母舰本机按 `client/relay/{dist,scripts,bin}` 现算的指纹（relay 不参与）；算不出来 null */
  repo: string | null;
  state: RelayBuildState;
}

/** 管理者（Zion）视角的一行租户（relay `/admin/tenants` 的行，Studio 原样转发）。 */
export interface TenantHostRow {
  sub: string;
  ownerEmail: string;
  /** relay 记录的 space 状态 */
  status: "provisioning" | "ready" | "failed";
  /** 隧道此刻是否在线 */
  online: boolean;
  version: string | null;
  /** 最近一次发布的目标版本（relay 从 Push updates 记下的；null = 没推过） */
  targetVersion: string | null;
  /** version 与 targetVersion 不一致 */
  behind: boolean;
  activeAutoRuns: number;
  activeChats: number;
  updateState: HostUpdateState | "unknown";
  updateDetail?: string;
  /** 最近一次 status 帧的时刻；null = 从未上报 */
  reportedAt: number | null;
  /**
   * 4-6 · split Space（控制机上的槽位 + 工作机）才有这一格：两个版本号的第二个 —— `version` 是控制面槽位跑的 release，`agent` 是工作机上接入端
   * 在跑的打包 sha（槽位 Studio 的 status 帧报的；工作机没连着 ⇒ null）—— 以及这次 Push updates 到了哪一步（relay `spaceReleaseState` 一处算；
   * 没有目标版本（从没推过）或记录上没有控制机 ⇒ null；目标版本落盘，relay 重启后照样有）。classic 行不带（它们照旧自更新，看 updateState）。
   */
  split?: { agent: string | null; release: SplitReleaseState | null; detail?: string };
  /** T285 · 最近一帧 status 带的读数：Studio 所在的机器（split = 控制机，classic = 租户机）/ split 的工作机。没报 ⇒ 缺席（ops.rsi.am 那一行显示「—」） */
  studioHost?: HostStats;
  workerHost?: HostStats;
}

/**
 * 4-6 · 一个 split Space 在这次发版里的状态：`rolling` 控制机还在换发布目录 / 滚到它之前（或结果未知、还在等它答）；`agent-behind` 槽位已在新 release、
 * 工作机的接入端还没换到这份发布的包（推着）；`agent-offline` 同上但工作机此刻没连着（它回来时再推 —— 不是推不上去）；`ok` 两个都到了；`failed` 要人看
 *（滚动在它这停了 / 停在它前面 / 途中槽位被删了、它的控制机推的那一刻没连着、接入端推送失败或是要重装的老接入端）。
 */
export type SplitReleaseState = "ok" | "rolling" | "agent-behind" | "agent-offline" | "failed";

/** 一份快照在清单里的样子（备份脚本写 `manifest.json`，Studio 只读）。 */
export interface BackupSnapshotEntry {
  id: string;
  at: number;
  file: string;
  bytes: number;
  integrity: "ok" | "failed";
  /** 4-5 · `pre-restore` = slot-restore.sh 换库前给活着的那份留的底（只在控制机槽位形态出现） */
  trigger: "cron" | "manual" | "pre-update" | "pre-restore";
  durationMs: number;
  error?: string;
}

/** 快照清单（备份层对外的唯一数据面；自更新与超时告警都只从它读。2026-09-24 起没有页面画它：Space configuration 面已删）。 */
export interface BackupManifest {
  snapshots: BackupSnapshotEntry[];
  lastSuccessAt: number | null;
  /** 存放位置：快照目录 + 小目录 rsync 落点（字段名 `ap` 沿用 EFS 时代的 wire；现在是数据卷保险库里的目录） */
  location: { ap: string; backupDir: string };
  /** 最近一班 rsync 的结果（与快照同班） */
  rsync: { at: number; ok: boolean; detail?: string } | null;
  /** 云侧快照那一层（2026-09-26 起 = 数据卷的 EBS 日级快照，字段名沿用）：最近一份 completed 的时间；null = 本机查不到（无权限 / 没卷 id） */
  awsBackup: { lastRecoveryPointAt: number | null; count: number; checkedAt: number } | null;
  /** 12h 班次 + 容差之内没有成功快照 ⇒ 超时（`BackupOverdueWatcher` 推送的判据） */
  overdue: boolean;
}

// ── 定时任务（Review 段；落库、重启不丢）──────────────────────────────────────

/**
 * 一条定时任务：到点像人一样在 Chat 里 `@GenkiAI <prompt>`。
 * **除非它带 `action`**（内建动作，T48 起）：那种到点在服务端直接执行一条写死的命令，什么都不发进 Chat。
 *
 * **`nextRunAt` 落库**（不是进程内算出来的）—— 这正是"重启不丢"的实现方式：
 * 起来之后从库里读，不依赖任何内存状态。
 */
/**
 * 到点要做的事，除了「发提示词」之外的那一类（T48）。
 *
 * **刻意是一个封闭枚举，不是自由 shell 命令**：任务行是任何项目成员都能写的，
 * 而服务端是以守护进程的身份执行它 —— 放开成任意命令等于把 shell 交出去。
 * 名字 → 命令的映射写死在服务端（`cron/actions.ts`）。
 */
export type CronAction = "backup" | "code-stats";

export interface CronJob {
  id: string;
  projectId: string;
  /** 列表里的显示名 */
  title: string;
  /** 发给 GenkiAI 的正文（不含 @ 前缀，发送时补）。`action` 非空时这里只作说明用。 */
  prompt: string;
  /**
   * 非空时：到点**执行这个内建动作**，而不是发提示词进 Chat。
   * 缺省（老任务行、以及绝大多数任务）仍走原来的 @GenkiAI 通道。
   */
  action?: CronAction;
  schedule: CronSchedule;
  /**
   * 备注（T124）：prompts 的一部分，到点随 prompt **原文**下发（`fireCronJob` 追加在正文
   * 之后）；可空 = 不附加任何行。用户想定输出语言/加任何自由指令都写这里——服务端不解析。
   */
  note?: string;
  enabled: boolean;
  /** 建任务的人：到点那条消息就以他的名义发出（归属/引擎可见性随他；语言设定 T124 起
   *  已从 cron 回合整体移除——想定语言写 `note`） */
  createdBy: string;
  createdByName: string;
  createdAt: number;
  updatedAt: number;
  /** 上次真正触发的时刻；从未触发过则缺省 */
  lastRunAt?: number;
  /** 下次触发时刻 —— 同时也是"这一发指令的过期时刻"的来源 */
  nextRunAt: number;
}

// ── 会议录音流水线（Chat「开会」开关）────────────────────────────────────────

/**
 * 服务端流水线阶段。客户端只用它做两件事：输入框那颗开会 icon 转不转圈、
 * 以及"这一场还在跑，别起第二场"。
 *
 * `confirming` 期间真正在屏上的是**两张 ask 卡**（复用既有通道），不是这个状态
 * —— 状态位只负责让入口保持忙态，卡自己会说要选什么。
 */
export type MeetingStage = "idle" | "transcribing" | "summarizing" | "confirming" | "filing" | "failed";

export interface MeetingState {
  stage: MeetingStage;
  /** 本场开始时间（ms）；idle 时缺省 */
  startedAt?: number;
  /** 进度补充说明（如 `第 2/5 段转写中`）——直接展示给人看 */
  detail?: string;
  /** stage=failed 时的原因（客户端 toast） */
  error?: string;
  /**
   * 2026-09-17 · `failed` 的**口吻**：`info` = 不是出错，是「这周会议分钟用完了、录音留着、下周再处理」这一类
   * 按规矩的停下（客户端 toast 用 info 色、不用红）。缺席 = 真失败（老服务端 / 其他失败原因）。
   */
  tone?: "info";
}

export const EMPTY_MEETING_STATE: MeetingState = { stage: "idle" };

/** 2026-09-17 · `GET /api/me/meeting-budget` 回执：`budget` null = 这台 Studio 不设会议额度（无平台通道 / 老平台没有 week 一格）。
 *  `opening`（第三版）= 平台签的开场授权（本周还开得了才有；老 Studio 服务端没有这一格）——客户端只搬运，随 `meeting.submit.openedWith` 交回。 */
export interface MeetingBudgetWire {
  ok: true;
  budget: VoiceWeekBudget | null;
  opening?: string | null;
}

/**
 * 声纹（说话人匹配）—— 一段 2~10 秒的参考音频，**挂在一个 team 成员身上**。
 *
 * **为什么值得长期存**：不带声纹时说话人只是**位置性字母**（A/B/…），而且每段音频独立
 * diarize —— 90 分钟的会切 5 段，第 2 段的 "A" 与第 1 段的 "A" 毫无关系。有了这个库，
 * 已注册的人在**每一段**里都被认回同一个人，纪要里才有真名字而不是"说话人 A"。
 *
 * **它不参与转写**（2026-07-31 第二次拍板，识别与库解耦）：转写照常跑、拿到位置性标签
 * 之后**再**给每个标签切一小段音频、拿这个库分批去问"这段是谁"
 * （`server/meeting/voiceprint-match.ts`）。所以**没有"本场带谁"这一步** ——
 * API 那条 4 人上限只约束"一次探测带几个候选"，库有多少人都行。
 *
 * **作用域是 team**（2026-07-31 第三次拍板）—— 见下面 `teamId` 的说明。
 *
 * **它是成员属性**（2026-07-31 第五次拍板："把声纹设置挪进成员列表每行的邮箱后面……
 * 只有本组成员能有声纹"）：一个成员一条、重录即替换，没有自由昵称，显示名就是成员名。
 * 成员被移出 team 时这条**连同盘上音频一起删掉** —— 新模型下成员列表里没有他了，
 * 留着就是一条看不见、删不掉、却仍在参与会议匹配的行。
 */
export interface VoicePrint {
  id: string;
  /**
   * 归属 **team**，不是项目（Ethan 2026-07-31 第三次拍板："按 team 中的人去匹配，
   * 这样声纹库更稳妥，并且同一个人出现在不同 team 中也不会受影响"）。
   *
   * 按项目存的问题是**同一批人每换一个项目就要重录一遍**；按 team 存则一次入库、
   * 该 team 名下所有项目的会议都认得出来。而 team 本来就是这个产品里"可见性与邀请的
   * 边界"（见 `Team` 的注释）—— 声纹是人的录音，让它跨 team 流动等于在这条边界上开洞：
   * 同一个人在 A 组录的样本，不该被拿去认 B 组的会。
   */
  teamId: string;
  /** 入库那一刻的成员显示名 —— **快照，不是事实源**。
   *
   *  真正拿去显示 / 送给探测请求的是 `userName`（每次读库按 `userId` 实时解析），
   *  Google 那边改了名字纪要就跟着改；这一列只在那个账号已经不存在、解析不出名字时兜底。
   *  **不再有自由昵称**（那一版连同"同组昵称唯一"的检查一起撤了 —— 那道检查只为自由昵称
   *  存在）。重名因此完全可能（两个人 Google 名字一样），而匹配靠 `userId` 认领、
   *  靠一发内的标签消歧归属，两条都不依赖名字唯一。 */
  name: string;
  /** 这条声纹属于**哪个成员** —— 必填，且必须是该 team 的成员（注册路由查 `teamMembers`）。
   *
   *  `(teamId, userId)` 上有唯一索引：**一个成员一条**，重录 = 替换（删旧行 + 删盘上音频）。
   *
   *  **成员被移出 team 时整条删掉**（Ethan 2026-07-31 拍板 A 案）。这与更早那次"不解绑"
   *  的拍板不矛盾 —— 那次说的是旧模型里"别把 user_id 置空"，而旧模型下声纹是独立条目，
   *  离组之后它仍好端端摆在库列表里；现在它是成员属性，人一走就没有承载它的行了，
   *  留着等于一条看不见、删不掉、却仍在参与匹配的记录。 */
  userId: string;
  /** 成员的**当前**显示名（服务端按 `userId` 实时解析后带上，客户端不必自己查）。
   *  **缺省只意味着那个账号已经不在了** —— 此时退回 `name` 那份入库快照。 */
  userName?: string;
  /** 参考音频实际时长（服务端 ffprobe 实测，不信客户端上报） */
  durationMs: number;
  createdAt: number;
  /** 最近一次真正**认领到**某个说话人标签的时刻（探测过但没命中不算；没用过则缺省） */
  lastUsedAt?: number;
}

/** 订阅项目时推送的全量快照 */
/**
 * 正在跑的工具调用（chat/staff/引擎三席共用）——时间线底部"单行工具滚动位"的事实源。
 * 语义（Meng 2026-08-26 拍板）：工具调用不再一长串排屏，只有**一行**；新调用产生时
 * 刷新掉上一条（左出→左进的快动画），并从 0 起重新计秒 —— 用户看到的是"工具在变"，
 * 不是"卡住了"。`seq` 是本轮第几次调用（1 起），客户端以它的变化驱动换行动画与秒表清零。
 */
export interface LiveToolInfo {
  turnId: string;
  name: string;
  summary: string;
  seq: number;
  /** 该轮输出所属的房间（缺省 = 主对话；"task" = 任务面）。客户端按视图过滤展示。 */
  room?: string;
  /** 2026-09-23 · 这次调用出自 Agent 子代理（缺省 = 主模型）：滚动位的蓝色读秒换成紫色。 */
  sub?: boolean;
  /** 2026-09-26 · 这次调用折进的那条回复消息 id（三席随轮增长的那条）。客户端据它判「滚动位归哪条消息」：
   *  id 不在时间线上 ⇒ 该段还没发布（B18 无正文不发 / ask 作答·插话切段后的新段）⇒ 独立行；在 ⇒ 看它的工具组开没开。
   *  缺省 = 老服务端，客户端回落「同轮最新 AI 文本消息」的旧判据。 */
  msgId?: string;
}

export interface ProjectSnapshot {
  projectId: string;
  /** T245 · 服务端装配这份快照的时刻（ms）。客户端用它判「迟到的旧快照」：装配早于本端已知 run 的开跑时刻 ⇒ 不许把 run 盖回去。 */
  at?: number;
  messages: ChatMessage[];
  /** 连接声明了 `queue=slim` 时只有未归档的条目（见 `QueueArchivedCounts`）；没声明时是整份队列。 */
  queue: QueueItem[];
  /** 只在瘦形状里有：各类型已归档的条数。缺席 = 旧形状，已归档的条目就在 `queue` 里。 */
  queueArchived?: QueueArchivedCounts;
  run: RunState;
  steps: StepsDoc | null;
  turn: TurnState;
  bgTasks: BgTask[];
  asks: AskRequest[];
  /** iOS 模拟器预览会话；null = 未启动 */
  deviceSession: DeviceSessionInfo | null;
  /** 托管 web dev server 会话；null = 未启动 */
  webSession: WebSessionInfo | null;
  /** 2026-10-12 · 远程协助主机表（在线 / 作业状态）；缺省 = 老服务端 */
  remoteHosts?: RemoteHostInfo[];
  presence: PresenceUser[];
  session: SessionInfo;
  ctx: ContextInfo;
  /** 项目阶段状态（服务端为唯一事实源） */
  phase: PhaseState;
  /** 对话助手（@GenkiAI）此刻是否在为该项目工作（订阅时补显 typing） */
  aiTyping: boolean;
  /** typing 归属的房间（仅 aiTyping 为真且非主对话时在场——现只可能是 "task"）——
   *  订阅进来补显的三点要落在正确的页上，不是每一页都转 */
  aiTypingRoom?: string;
  /** Chat 待处理水位（提交多条时的 pending 可视化） */
  chatPending: ChatPendingInfo;
  /** 会议录音流水线状态（订阅时补显忙态；无在跑的场次时为 idle） */
  meeting?: MeetingState;
  /** T351 · 这个项目的 Teams 参会状态（缺省 / null = 没有）。之后的变化走 `meetbot` 帧。 */
  meetbot?: import("./meetbot.js").MeetBotInfo | null;
  /** 正在跑的工具调用（缺省 = 此刻没有）。`elapsedMs` = 服务端已计时长——切 tab/重连
   *  重订阅拿快照时秒表不清零（与 meeting 忙态同一课的预防针）。 */
  liveTool?: LiveToolInfo & { elapsedMs: number };
  /** 该项目的定时任务（Review 段）。缺省 = 老服务端，客户端按空列表处理 */
  cronJobs?: CronJob[];
  /** 此刻在独立 cron 席位上跑着的 job id（2026-09-01）。缺省 = 没有在跑的。 */
  cronRunning?: string[];
  /** 服务端 New Chat 截点（ms）——客户端持久化到本地，供离线缓存过滤跨设备的截断 */
  chatCut?: number;
  /** 仅主项目下发；其他项目必须缺省，避免客户端误画服务控制。 */
  serviceRestart?: MainServiceRestartInfo;
  /** T258 · Notepad 便签（项目内共享）。缺省 = 老服务端，客户端按空列表处理。 */
  notes?: import("./project-notes.js").ProjectNote[];
}

export interface InviteInfo {
  id: string;
  email: string;
  invitedByName: string;
  createdAt: number;
  claimedAt?: number;
  teamId?: string;
  /** 2026-10-30 自节点 · 邀请链接的过期时刻（`POST /api/invites/:id/link` 生成过才有）；链接本身只在生成那一刻回一次，不在这里。 */
  linkExpiresAt?: number | null;
}

/** phase 字段可能是整句（根仓风格）——展示用短形态：截到首个标点/括号。 */
export function shortPhase(phase: string | undefined): string | undefined {
  if (!phase) return undefined;
  const cut = phase.split(/[（(：:，,;；—]/)[0]?.trim() ?? phase;
  return cut.length > 14 ? `${cut.slice(0, 14)}…` : cut || undefined;
}

/** path 的每一级目录前缀（浅→深）。Diff 面板 ignore 范围选单（web/mobile 共用）——
 *  产出的 scope 必须满足服务端 gitIgnoreAdd 的锚定规则，务必保持单一实现。 */
export function ancestorDirs(path: string): string[] {
  const segs = path.split("/").slice(0, -1);
  return segs.map((_, i) => segs.slice(0, i + 1).join("/"));
}

export interface ServerMeta {
  /** Older clients read the Assistant pin from efforts. projectEfforts contains the configured project tiers when they differ. */
  modelCatalog?: (import("./models.js").ModelOption & { projectEfforts?: readonly string[] })[];
  name: string;
  version: string;
  tailnetHost?: string;
  googleAuth: boolean;
  devLogin: boolean;
  engine: "claude" | "mock";
  /** 全局默认会话模型 / Effort（项目未单独设定时生效） */
  defaultModel?: string;
  defaultEffort?: string;
  /** 规划模型 / Effort（Gate B/C 窗口，展示用） */
  planModel?: string;
  planEffort?: string;
  /** Review 的实例默认模型（项目可覆盖） */
  reviewModel?: string;
  reviewEffort?: string;
  /** 休眠字段（2026-10-13 Chat 并入 Dev，对话席用 Dev 模型）：实例的 Chat 默认模型 / Effort，只为旧客户端保留 */
  chatModel?: string;
  chatEffort?: string;
  cliUsage?: CliUsageSnapshot;
  /** Claude CLI 版本体检（T53）。mock 引擎不体检 ⇒ 这里 undefined。 */
  cliVersion?: CliVersionHealth;
  /** Claude 双账号（T54）。**所有登录用户都拿得到**——非 owner 也要看得见当前活跃账号，
   *  只是切不动（切换是 owner-only 的 POST，服务端拒）。 */
  claudeAccounts?: ClaudeAccountsMeta;
  /** 多账号注册表（2026-08-20）：claude/codex 两个 provider 的全账号名单 + 每账号 quota。
   *  取代 claudeAccounts 作为 UI 的账号面数据源（claudeAccounts 仍在，兼容期保留）。 */
  cliAccounts?: CliAccountsMeta;
  /** 2026-10-25 · AI 计费方式（平台额度 / 订阅账号）：所有登录用户都拿得到；owner 第一次进 Space 要先选（`mode: null` + `platformAvailable`）。
   *  旧服务端没有这一格 ⇒ 客户端按「订阅账号」老形态走。 */
  aiBilling?: AiBillingMeta;
  /** T157 · 这台 Studio 能否看到/推动租户更新（= 配了 relay 管理端凭据的母舰）。缺省 false。 */
  relayAdmin?: boolean;
  /** Spaces 门户目录页地址（`<基域 origin>/console`）—— 设置区「切换 Space」入口与 Space 已删除的落点。
   *  基域由入站 Host / relay 配置推导；可用 STUDIO_PORTAL_URL / secrets.portalUrl 覆盖。 */
  portalUrl?: string;
  /** T157 · 发布产物的版本信息（租户机：version.json；母舰：dev-<sha>）。 */
  build?: { version: string; sha: string; publishedAt: number | null };
  /** 这台 Studio 所属的 Space 名（= relay 租户名，如 `olaf369`）。母舰没有这一位。
   *  唯一消费者是标题（`studioTitle`）：浏览器标签页与左栏顶部都要说清「这是谁的 Space」。 */
  tenant?: string;
  /** 2026-09-13 · 这台 Studio 所属 Space 的档位（relay hello.ok 下发）：成员上限 / 存储含量 / 语音额度。母舰 / 老 relay 缺席 = 不设上限。 */
  plan?: SpacePlan;
  /** 2026-09-13 · 存储用量（租户机夜间 du 采样）与含量；母舰 / 未配用量日志缺席。`usedGib` null = 还没采过样。 */
  storage?: { usedGib: number | null; quotaGb: number; sampledAt: string | null };
  /** 2026-10-30 自节点 · 本地账号密码登录开着（`/api/auth/password|register|setup`）。旧服务端缺席 = false。 */
  passwordAuth?: boolean;
  /** 2026-10-30 自节点 · 还没有任何用户：web 画首启表单（setup token + 邮箱 + 名字 + 密码）。 */
  setupRequired?: boolean;
  /** 2026-10-30 自节点 · 只在节点形态下发：名字（STUDIO_NODE_NAME）、推送节点 id（还没在中心 relay 注册成功 ⇒ null）、登录方式。 */
  node?: { name: string; id: string | null; auth: "password" };
  /** 2026-10-30 · REST 协议版本（缺席 = 老服务端，客户端降级、不硬拒）。 */
  apiVersion?: number;
}

/** 2026-09-13 · Space 档位（与 relay `plan.ts HostPlanWire` 同形；两端只展示与执行，不定数字）。 */
export interface SpacePlan {
  tier: "standard" | "pro";
  name: string;
  members: number;
  storageGb: number;
  callMinutesPerWeek: number;
  meetingMinutesPerWeek: number;
}

/** 2026-09-13 · `/api/teams` 随详情一起下发的席位数：owner 之外的不同邮箱（已注册成员 ∪ 未认领邀请）。`limit` null = 不设上限（母舰）。 */
export interface TeamSeats {
  used: number;
  limit: number | null;
  tier: "standard" | "pro" | null;
  name: string | null;
}

/** 多账号化：id 是注册表里的自由字符串（旧双账号时代的 "primary"/"secondary" 仍是合法 id）。 */
export type ClaudeAccountId = string;

// ── 多账号注册表 + 每账号 quota（2026-08-20）──────────────────────────────

export interface CliQuotaWindow {
  percent: number | null;
  resetAt: number | null;
}

/**
 * **凭据类失败**：账号的登录态出了问题，重试解决不了（要人去重登）。与瞬态失败
 * （429 / timeout / 5xx / fetch_failed）分家的理由就在这里 —— 后者下一轮 TTL 自然抹平，前者不会。
 *
 * 三族成员（T149 review#1 F2/F3 把后两族并进来 —— 它们此前散在三个地方各判各的）：
 *  - `not_logged_in`：压根没有凭据；
 *  - `token_*`：刷新失败（token_expired / token_refresh_400 / token_refresh_timeout / …）；
 *  - `usage_api_401` / `usage_api_403`：**刷新后**的新 token 仍被上游拒 —— 凭据是死的，
 *    重试同样不会成功。
 *
 * **判据收口在这里**（shared 零运行时依赖，server / web / iOS 同引一份）：三个消费点必须同口径 ——
 * ① 采集层的 last-good 遮罩（凭据类失败不许被旧读数盖成「还有额度、还在重试」）；
 * ② 「已登录」状态灯（凭据死了不许还亮绿灯、不许吞掉行级重登入口）；
 * ③ 用户面文案（出「登录已过期」而不是「限流，会重试」）。各写一份必然漂。
 */
/**
 * T168 · keychain 这条路本身用不了（`security` 超时 / spawn 失败）—— **基础设施码，不是凭据码**。
 * 刻意**不**进 `isCredentialFailure`：凭据还在那儿，只是这一轮读不到，所以要走 last-good 遮罩
 * （旧读数 + retrying），而不是删读数翻红。把它算成凭据类 = 本 bug 原样复活。
 */
export const KEYCHAIN_UNAVAILABLE = "keychain_unavailable";

export function isCredentialFailure(error: string | null | undefined): boolean {
  if (typeof error !== "string") return false;
  return error === "not_logged_in" || error === "usage_api_401" || error === "usage_api_403" || error.startsWith("token_");
}

/** 单账号的额度读数。ok=false 时 error 点名原因（not_logged_in / usage_api_401 / timeout /
 *  fetch_failed / codex_bin_not_found / bad_response），窗口全 null —— 不造假数据。
 *  T131 例外形态：`ok=true, stale=true` = 本轮采集失败但保留了上一轮成功读数（last-good），
 *  此时窗口是上一轮的真数据、error 是**本轮**失败码（附注用）——瞬态 429 不再抹掉整行额度。 */
export interface CliAccountQuota {
  ok: boolean;
  error: string | null;
  /** 失败归因明细（如 `keychain=not_found file=missing`）——只进日志行，展示端不渲染。
   *  低频瞬时掉线（两账号同毫秒翻红又秒恢复）光有 error 码答不出"哪种读不到"。 */
  errorDetail?: string;
  /** T355 · Claude 账号刷新失败时，这次刷新为什么发起（`expiring` / `forced` / `no_access_token`）——只进日志行，展示端不渲染。 */
  refreshTrigger?: RefreshTrigger;
  /** T131：窗口读数来自 last-good（本轮采集失败）。消费纪律：展示端降级成尾注；
   *  quota-heal 一律不认（stale 不是 live 读数，T127 归属纪律）。 */
  stale?: boolean;
  fiveHour: CliQuotaWindow | null;
  sevenDay: CliQuotaWindow | null;
  /** Claude 专属：Fable 的 weekly_scoped 周窗（有 scoped 限额才出现）。 */
  fable: CliQuotaWindow | null;
  /** W6（决议 40 ⑦）· Claude 专属：该账号走 setup-token 令牌通道，**眼下还没有**额度读数（令牌 scope 不含 usage API，
   *  读数只能来自席位每轮的 rate_limit_event / 1 token 探测的响应头，见 server `claude-quota-observed.ts`；2026-09-28 起有读数的令牌账号
   *  与文件账号同形、不带本标记）。ok=true + 三窗 null；展示端画「Token」而不是空条，quota-heal 按撞限记忆选它。 */
  tokenOnly?: boolean;
  /** Claude 专属：上游给了 7d、没给 5h ⇒ 这个账号的套餐没有 5 小时限额（2026-10-30 起，已验证的 Ultra，原 Max 20x）。
   *  ok=true + `fiveHour` null + `sevenDay` 有值；展示端像 Codex 一样只画周窗，不画 `5h —`。Pro / Max / 未验证的 Ultra 照旧两窗，不带本标记。 */
  weeklyOnly?: boolean;
}

export interface CliAccountView {
  id: string;
  label: string;
  /** claude=CLAUDE_CONFIG_DIR，codex=CODEX_HOME（绝对路径）。 */
  dir: string;
  /** 目录存在 ≠ 已登录（凭据可能在 Keychain）——只做"还没设置过"的提示。 */
  exists: boolean;
  email: string | null;
  /** 账号文件说的活跃账号。W6 起切号即时生效（新起的席位进程就用它）；跑着的席位下一轮才换 —— 数目见 `staleSeats`。 */
  active: boolean;
  /** 本进程此刻注入的 dir 与之相等（切号后与 active 同步；只在注入失败这种异常下分叉）。 */
  inUse: boolean;
  /** W6 · Claude 专属：持有 `claude setup-token` 铸出的长期令牌（隔离席位只认它）；codex 恒 false。 */
  hasToken: boolean;
  /** 令牌到期时刻（ms）；无令牌 / 未知 ⇒ null。 */
  tokenExpiresAt: number | null;
  quota: CliAccountQuota | null;
  /** 让这个账号登录进来要跑的命令（复制给用户用）。 */
  loginCommand: string;
  /** 进行中/刚结束的远端登录会话（2026-08-20 Ethan：登录发链接远端完成，不再去服务端跑命令）。 */
  login?: CliLoginView | null;
}

/** 远端登录会话视图（服务端 spawn `claude auth login` / `codex login --device-auth` 的实时状态）。
 *  - starting：进程已起，还没吐出链接；
 *  - awaiting_code：链接已出，等用户把浏览器给的授权码贴回来（claude 专属）；
 *  - awaiting_confirmation：链接 + 一次性设备码已出，等用户在浏览器完成（codex 设备码流）；
 *  - success / failed：进程终局（failed 带 message）。 */
export interface CliLoginView {
  status: "starting" | "awaiting_code" | "awaiting_confirmation" | "success" | "failed";
  /** 发给用户点开的授权链接。 */
  url: string | null;
  /** codex 设备码流的一次性码（在浏览器里输入）。 */
  userCode: string | null;
  message: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface CliProviderAccountsMeta {
  active: string;
  effectiveDir: string | null;
  /** W6 · 还在上一个账号（旧凭据版本）上跑的席位数：它们下一轮自然换人，不需要重启。0 = 全部已换。 */
  staleSeats: number;
  accounts: CliAccountView[];
}

export interface CliAccountsMeta {
  updatedAt: number;
  claude: CliProviderAccountsMeta;
  codex: CliProviderAccountsMeta;
}

export type CliAccountProvider = "claude" | "codex";

/** 2026-10-25 · 这个 Space 怎么付 AI 的钱（Ethan）：`platform` = 平台额度（relay 替 Space 开的 Vercel AI Gateway key，开通即赠 $5）；
 *  `subscription` = owner 自己的 Claude / Codex 订阅账号（CLI 登录）。`null` = owner 还没选（新 Space 第一次进来要先选）。 */
export type AiBillingMode = "platform" | "subscription";

/** `/api/meta.aiBilling` 与 `/api/space/ai-billing`：所有登录用户都拿得到（Status 面板显示剩余额度），只有 owner 能改。 */
export interface AiBillingMeta {
  mode: AiBillingMode | null;
  /** 此刻能不能走平台额度：relay 报了 gateway 位（在线且这个 Space 在门户目录里），或本机已经持有 key。母舰 / 没 relay ⇒ false ⇒ 不弹前置选择。 */
  platformAvailable: boolean;
  /** relay 报的赠额（美元）；缺席 ⇒ null。 */
  giftUsd: number | null;
  /** 本机已持有这个 Space 的 key（选过平台额度）。 */
  hasKey: boolean;
  /** 当前这把 key 的上限（美元）；没 key ⇒ null。 */
  grantedUsd: number | null;
  /** 最近一次问到的已花（美元）；没问过 / 问不到 ⇒ null。 */
  spentUsd: number | null;
  /** `spentUsd` 的采样时刻（ms）；null = 没问过。 */
  spentAt: number | null;
  /** 2026-10-30 自节点 · 这把 key 是管理员在 /admin 自填的 Vercel key（不是 relay 开的）：没有赠额、不问 relay 用量。 */
  ownKey: boolean;
}

/** POST /api/cli-accounts 的动作面。switch 即时生效、**不重启**（W6：服务端重跑注入 + 凭据版本 +1，活席位下一轮换人；
 *  与 /api/claude-account 同一条路）；add/remove/rename 只动注册表文件；login/login_code/login_cancel 驱动远端登录会话
 *  （login 起会话拿链接、login_code 贴回授权码——claude 专属、login_cancel 杀会话；隔离机上 claude 的 login 走 setup-token）。 */
export interface CliAccountMutation {
  provider: CliAccountProvider;
  action: "add" | "remove" | "rename" | "switch" | "login" | "login_code" | "login_cancel";
  id?: string;
  label?: string;
  dir?: string;
  /** login_code 专用：用户从浏览器贴回来的授权码。 */
  code?: string;
}

/**
 * Claude 双账号（T54）—— 靠 `CLAUDE_CONFIG_DIR` 隔离，两个目录的凭据互不可见
 * （实测：拿一个空 configDir 跑真 `claude -p`，在账号一登录着的前提下得到
 * `Not logged in · Please run /login`）。
 */
export interface ClaudeAccountView {
  id: ClaudeAccountId;
  label: string;
  /** 该账号的 `CLAUDE_CONFIG_DIR` 绝对路径。 */
  configDir: string;
  /** **只表示这个目录存在**，不表示"已登录" —— macOS 上凭据在 Keychain 里，
   *  文件系统看不出来；空目录跑一次 claude 也会把目录建出来。UI 只拿它做"还没设置过"的提示。 */
  exists: boolean;
  /** 该账号凭据域里登着的邮箱（`.claude.json` 的 `oauthAccount.emailAddress`）。
   *  没登录过 / 读不到 → null，UI 回落显示 label。 */
  email: string | null;
}

export interface ClaudeAccountsMeta {
  /** 账号文件里记着的活跃账号。W6 起切号即时生效：新起的席位进程就用它。 */
  active: ClaudeAccountId;
  /**
   * **当前这个进程此刻注入的 configDir**。切号时服务端重跑注入，它与 `active` 同步；只在注入失败这种异常下分叉。
   * 客户端拿它与每个账号的 `configDir` 比对标"正在用"（历史上 T54 的重启窗口语义已随 W6 退场）。
   */
  effectiveConfigDir: string | null;
  accounts: ClaudeAccountView[];
  /** W6 · 还在上一个账号上跑的席位数（下一轮自然换人）。 */
  staleSeats: number;
}

/**
 * Claude CLI 版本体检结果（T53）—— 服务端启动时**真的执行一次** `claude --version` 得来的。
 *
 * 为什么要这个：CC 2.1.221 修了 `-p` 模式下 `--mcp-config` 的 MCP server 首轮未连接竞态
 * （工具调用被当**字面文本**吐出），而 ask 卡整个押在那条 MCP 通道上。低于地板 ⇒ ask 卡可能失灵。
 */
export interface CliVersionHealth {
  /** 解析出来的版本；解析不出来 = null（**未知**，告警但不算"低于地板"） */
  version: string | null;
  /** `claude --version` 的原样输出，供排查 */
  raw: string;
  /** 本次体检生效的地板（默认 2.1.221，可配置） */
  floor: string;
  belowFloor: boolean;
  checkedAt: number;
}

export interface CliUsageSnapshot {
  updatedAt: number;
  claudeCli: CliUsageTool;
  claudeFable?: CliUsageTool;
  codexCli: CliUsageTool;
  /** W6（决议 40 ⑦）· 按项目的 token 台账（近 7 天，一个项目一行、claude + codex 合计，按总量降序，最多 12 行）：谁把额度烧掉的一眼可见。缺席 = 老服务端。
   *  2026-10-26 起只算 `projectsChannel` 那一条通道的轮。 */
  projects?: CliUsageProjectRow[];
  /** 2026-10-26 · `projects[]` 按哪条通道汇总（Ethan：切到 API KEY 之后按项目的统计独立计算）：`platform` = 只算走网关的轮（API KEY 模式）、
   *  `subscription` = 只算订阅账号的轮。缺席 = 老服务端（当时只有订阅通道记账）。两端据此选空表文案。 */
  projectsChannel?: AiBillingMode;
}

/**
 * 一个项目（或 `staff:<id>` Assistant）近 7 天的 token 用量；input 含缓存读写。快照里的行是两条通道合计
 * （服务端 `usageProjectTotals`）；服务端内部的 `usageProjectRows` 用同一形状装按 provider 分开的行。
 */
export interface CliUsageProjectRow {
  projectId: string;
  /** 行的显示名。Admin 团队看到的 Assistant 名称可带 [所有者显示名]。已删项目回落 id。 */
  name: string;
  /** 快照行 = 烧得多的那一边。web / iOS 不显示它（项目会切换通道），只留给还没更新的 iOS 包画旧格式那一行。 */
  provider: "claude" | "codex";
  inputTokens: number;
  outputTokens: number;
  /** 同 `provider`：web / iOS 不显示，只留给还没更新的 iOS 包。 */
  turns: number;
}

/**
 * T95 · **只有 5h / 7d 两窗**。T58 曾在这里挂过 `monthly`（oauth/usage 的 `extra_usage` 段），
 * 2026-08-14 Ethan 裁定退场：那一格量的是**付费额外用量的月度消费封顶**，与订阅套餐额度无关
 * （套餐额度就是这两窗），不该占额度行的位置——别顺手把字段加回来（当年落盘 `lastMonthly*`
 * 的独立 monitor 进程已于 2026-08-21 整体退役）。
 */
export interface CliUsageTool {
  available: boolean;
  fiveHour: CliUsageWindow;
  sevenDay: CliUsageWindow;
  /** T272 · 这两窗读数**属于哪个账号**（注册表 id，与 `cliAccounts[].id` 同一套）。和读数在同一处、
   *  同一次查表里绑定——阈值推送按它分账号存水位；事后按当前账号另查一次会被派生缓存错开。 */
  accountId?: string;
  /** 这个账号没有 5h 窗（`CliAccountQuota.weeklyOnly` 原样带过来）：QUOTA 卡这一行只画 7d。 */
  weeklyOnly?: boolean;
}

export interface CliUsageWindow {
  percent?: number | null;
  tokens: number | null;
  requests: number;
  resetAt: number | null;
}

/** Project overrides; null follows the instance default. */
export interface ProjectModelSettings {
  model: string | null;
  effort: string | null;
  designModel: string | null;
  designEffort: string | null;
  chatModel: string | null;
  chatEffort: string | null;
  reviewModel: string | null;
  reviewEffort: string | null;
  /** Minimum model for subagents the project's seats start (prompt guidance). */
  subagentClaudeModel: string | null;
  subagentCodexModel: string | null;
}
export interface ProjectSettings extends ProjectModelSettings {
  defaultModel: string;
  defaultEffort: string;
  defaultDesignModel: string;
  defaultDesignEffort: string;
  defaultChatModel: string;
  defaultChatEffort: string;
  defaultReviewModel: string;
  defaultReviewEffort: string;
  defaultSubagentClaudeModel: string;
  defaultSubagentCodexModel: string;
  modelCatalog?: import("./models.js").ModelOption[];
}

/**
 * T146 · relay → 租户的**门户身份断言**头。
 *
 * 只由 relay 产生：`sanitizeHeaders()` 在**每一条**转发路径上无条件接管它
 * （有会话就写、没会话就删），客户端自己带的同名头一律不作数。
 * 载荷 = base64url(JSON{ sub?, email, name?, picture? })。
 *
 * 租户只在「**本进程隧道证据** `x-genkiai-relay-proof` 合法 **且**本头能解出邮箱」时据此建会话
 * （~~`x-forwarded-by`~~ 不是信任锚 —— 直连可达的租户上那是个谁都能写的头，grade#1 推翻），
 * 且**授权仍走租户自己现有那套**（已注册 / 持未认领邀请 / designated owner）——
 * relay 只说"你是谁"，不说"你能不能进"（rubric Amendment 1，Ethan 拍板 A）。
 */
export const PORTAL_USER_HEADER = "x-genkiai-portal-user";

/**
 * 2026-09-11 · 「这个 Space 已经没了」的两个对外信号 —— **与 `relay/src/protocol.ts` 同名常量逐字同源**
 * （relay 不依赖 shared；`smoke:space-gone` 对拍两份）：
 *  · `SPACE_GONE_CLOSE_CODE`：owner 删 Space 时 relay 以它收掉该 Space 的浏览器桥，客户端见码当场退场
 *    （清票、清地址、回 Spaces 目录）；
 *  · `SPACE_GONE_HEADER: SPACE_GONE_HEADER_VALUE`：目录里没有的子域回 404 时带的头。WS 握手被拒时浏览器 / RN
 *    读不到状态码（只见 1006），客户端探一发 `/api/meta`，见这枚头才算「Space 没了」——租户机暂时掉线是 502、
 *    门户票过期是 401，都不带它，照常重连。
 */
export const SPACE_GONE_CLOSE_CODE = 4410;
export const SPACE_GONE_HEADER = "x-genkiai-space";
export const SPACE_GONE_HEADER_VALUE = "gone";

/**
 * T146(review#1 F2) · **relay 的子域会话**：App 用它过子域那道闸。
 *
 * 为什么不能沿用门户票：门户 cookie 是 host-only 的（只回 `rsi.am`），
 * 而 App 换完票手里只剩租户 token —— 那张票 relay 不认，之后每一发都被闸 401
 * （review#1 F2 实测）。现在两端各持一张**只对这个 space 有效**的 relay 会话：
 * 网页是 host-scoped cookie（浏览器自动带），App 是这个头；
 * WS 那条路带不了自定义头，走 `?rs=`。
 *
 * 它到 relay 为止：`stripCredentials()` 在转发前删掉它，租户进程见不到。
 */
export const RELAY_SESSION_HEADER = "x-genkiai-relay-session";
export const RELAY_SESSION_QUERY = "rs";

/** 断言载荷（两端共用形状）。 */
export interface PortalIdentity {
  /** Google `sub`（门户回调里本来就有；有它租户就能原样复用既有的 upsertGoogleUser） */
  sub?: string;
  email: string;
  name?: string;
  picture?: string;
  /** 2026-10-28 · relay 的 App Review 演示账号（只有那一个账号会带）。 */
  demo?: true;
}

// ── 席位 root 通道的放行（2026-09-25 决议 38）：Status 页「Root approvals」块 ─────────────────────────
/** 生效中的一条放行：时间窗（本项目 1 小时 / 1 天，任何命令）或未用过的一次性放行（只放 `command` 那一条）。 */
export interface SeatRootGrantView {
  id: string;
  projectId: string;
  kind: "once" | "1h" | "1d";
  /** once 才有：放行的那一条命令（预览，≤300 字）与目录。 */
  command: string | null;
  cwd: string | null;
  approvedBy: string;
  approvedAt: number;
  expiresAt: number;
}

/** 审计一行：每次 root 请求的结果（granted:window / granted:once / pending / denied / withdrawn / refused:<code>）、每张卡的决定（card:approved:<kind> / card:denied / card:withdrawn）与撤销（revoked:<kind>）。 */
export interface SeatRootAuditView {
  id: string;
  ts: number;
  seat: string;
  origin: string;
  actor: string | null;
  command: string;
  cwd: string | null;
  wrapper: string | null;
  result: string;
  grantId: string | null;
  decidedBy: string | null;
  /** owner 拒绝时的自由文本原话 / 撤卡说明；按钮 Deny 与其余结果为 null。 */
  reason: string | null;
}

export interface SeatRootOverview {
  grants: SeatRootGrantView[];
  audit: SeatRootAuditView[];
  /** 此刻还挂着、没人答的审批卡数。 */
  pending: number;
}

// ─── 3-7 · 工作机诊断接口（GET /api/status/agent、POST /api/status/agent/tail，owner-only）────────────
// 字段都来自接入端（不可信输入）：服务端逐字段收过、截过长才端出来。`link` 那份读数也供房间头上的链路小提示（`agentLink` 帧）。

/**
 * 链路状态：`up` 的 since = 这条链路 hello 的时刻；`reconnecting` / `lost` 的 since = 断开的时刻（不详 ⇒ null）——
 * 除非 `neverConnected`：Studio 起来以后它一次都没连上过，since 是 Studio 开机的时刻，不是断开的时刻（页面另说一句，不当断线时间）。
 */
export type AgentLinkState = "up" | "reconnecting" | "lost";
/** 一台工作机的链路状态读数（`GET /api/status/agent` 的 `link` 与 3-2 房间头上的小提示同一份；`agentLink` 帧与 `AgentStatusView.link` 同形）。 */
export interface AgentLinkInfo {
  state: AgentLinkState;
  since: number | null;
  neverConnected: boolean;
}
/** 5-2 · 链路那个词（web 的房间头、iOS 的聊天副标题同一处）：开机以来一次都没连上过的不叫「重连中」—— 那是开机的时刻，不是断线的时刻。 */
export type AgentLinkWord = AgentLinkState | "neverConnected";
export function agentLinkWord(link: Pick<AgentLinkInfo, "state" | "neverConnected">): AgentLinkWord {
  return link.state !== "up" && link.neverConnected ? "neverConnected" : link.state;
}
/** 那个词的英文（iOS 直接渲染；web 走 i18n `run.agentLink*`，en 值与这里同值）。 */
export const AGENT_LINK_WORD_EN: Readonly<Record<AgentLinkWord, string>> = { up: "Up", reconnecting: "Reconnecting", lost: "Lost", neverConnected: "Not connected yet" };

export interface AgentSessionRow {
  ch: string;
  status: "running" | "exited";
  cmd: string;
  startedAt: number;
  /** spawn 帧 tag 里的归属（engine / preview …、项目 id）；读不出 ⇒ null。 */
  kind: string | null;
  projectId: string | null;
  /** 这个会话写过的 stderr 字节数（为 0 就不必拉）。 */
  stderrBytes: number;
}

/**
 * 4-4 · 工作机接入端包与这份发布的对照（server `agent-update.ts`，`/api/status/agent` 的 `update` 字段）：
 * `off` 同机形态（本机接入端随 Studio 走，不推）；`current` 同一份本体；`pushing` 正在推 / 等它换本体；`updated` 换好了；
 * `failed` 推送或换本体失败（`detail` 说为什么）；`stale` 老接入端没有推送能力或没报打包戳 ⇒ 要人去重装（`detail` 说怎么做）。
 */
export interface AgentUpdateView {
  state: "off" | "current" | "pushing" | "updated" | "failed" | "stale";
  /** 这份发布里接入端本体的打包 sha（工作机该跑的那一份）；开发树不知道 ⇒ null。 */
  release: string | null;
  detail: string | null;
  at: number;
}

export interface AgentStatusView {
  /** 没有活链路 ⇒ 这个 Studio 认的那台机器（母舰 / 旧形态 = `local`）。 */
  machineId: string;
  link: AgentLinkInfo;
  /** 4-4 · 接入端包与这份发布的对照；null = 还没判过（Studio 刚起、链路还没来过）。 */
  update: AgentUpdateView | null;
  /** 活链路上 hello 报的；没有活链路 ⇒ null。`sha` / `dirty` = 包的打包戳（工作机上跑的是哪一次打包；老接入端 / 构建机上不知道 ⇒ null）。 */
  agent: { version: string; sha: string | null; dirty: boolean | null; via: "unix" | "ws"; hostname: string; arch: string } | null;
  /** hello 报的根：种类 → 那台机器上的目录（给人看的读数；Studio 不拿它碰文件，协议 §6）。 */
  roots: Array<{ name: string; machinePath: string }>;
  /** 此刻的会话清单（proc.list）；没有活链路 / 问不到 ⇒ null，`sessionsError` 给原因码。 */
  sessions: AgentSessionRow[] | null;
  /** 清单比 `sessions` 长时的总条数（服务端只端前若干条）。 */
  sessionsTotal: number;
  sessionsError: string | null;
}

export interface AgentLogTail {
  what: DiagLog;
  ch: string | null;
  /** 尾巴的文本（UTF-8 解码的原文，owner-only）；截断处可能有一个替换字符。 */
  text: string;
  /** 这次拿到的字节数 / 那份日志此刻的总长 / 前面还有没给的。 */
  bytes: number;
  size: number;
  truncated: boolean;
}

/**
 * 2026-10-30 自节点 · 中心 relay `GET /admin/nodes` 的一行（母舰 relay-admin `nodes()` 滤过形状后经 `/api/ops/nodes` 交 ops.rsi.am）。
 * 心跳只报数字（版本、成员数、句柄数、推送计数），不报成员邮箱（计划 §2.3）。`pushes.d1` / `d7` = 近 1 / 7 天桶；`failedD1` / `droppedD1` = 近 1 天
 * APNs 失败数 / 超每分钟限额直接丢掉的条数。`disabled` = ops 封禁（relay `/send` 回 403 node_disabled，心跳照收）。
 */
export interface SelfNodeRow {
  nodeId: string;
  name: string;
  version: string | null;
  registeredAt: number;
  lastSeenAt: number | null;
  online: boolean;
  members: number;
  handles: number;
  /** 2026-10-30 · 活句柄里 Apple 没认过（发句柄时的探测没答上）、至今也没送达过的（relay README「验真」）；老 relay 不给 ⇒ 0 */
  unverified: number;
  /** `probedD1` = 近 1 天发句柄前到 Apple 的探测数（不进 total）；老 relay 不给 ⇒ 0 */
  pushes: { total: number; d1: number; d7: number; failedD1: number; droppedD1: number; probedD1: number };
  disabled: boolean;
}
