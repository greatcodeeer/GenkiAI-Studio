import type { ProjectModelSettings } from "@genkiai-studio/shared/types";
import { isMeetingOpening, type MeetingOpening } from "@genkiai-studio/shared/meeting";
import type { ProjectNote } from "@genkiai-studio/shared/project-notes";
import { MODEL_PROVIDERS, RETIRED_MODEL_IDS, type ModelRole } from "@genkiai-studio/shared/models";
/**
 * SQLite 持久层（better-sqlite3，同步 API）。
 * 一个文件管 schema + 全部 DAO；行 ↔ 领域对象的映射就地完成。
 */
import Database from "better-sqlite3";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { modelWhitelist } from "./models.js";
import type {
  CronAction,
  CronJob,
  ChatMessage,
  InviteInfo,
  MessageKind,
  QueueItem,
  QueueItemStatus,
  QueueItemType,
  RunLogEntry,
  RunPhase,
  Staff,
  AssistantAvatar,
  StaffQuietRules,
  Team,
  User,
  UserLang,
  UserRole,
  VoicePrint,
} from "@genkiai-studio/shared/types";
import { normalizeCronSchedule } from "@genkiai-studio/shared/cron";
import { NON_HUMAN_CHAT_AUTHORS, TASK_ROOM, taskLogTime } from "@genkiai-studio/shared/types";
import { newId, sessionTokenKey } from "./ids.js";

/** token 滑动过期窗口（与 cookie Max-Age 对齐）。 */
const TOKEN_TTL_MS = 180 * 24 * 3600 * 1000;
/** 5-2 · 每位用户保留的 APNs device token 上限（按 last_seen_at 保最近的，更旧的在登记时删掉）。 */
const DEVICE_TOKENS_PER_USER_CAP = 20;

/** 浏览器推送订阅（PushSubscription 的服务端存形：keys 已拆平）。 */
export interface WebPushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 共享域（2026-09-17 Ethan 拍板）：`<sharedRoot>/<id>/` 由成员项目共有；`crossRead` = 成员项目互相只读参考挂载
 *  （不看受众，2026-10-01 Ethan 拍板）。shared 端镜像为 DomainInfo 的一部分。 */
/** 单元种类：p = 项目、s = Assistant、d = 共享域（只有组，没有用户）。 */
export type UnitKind = "p" | "s" | "d";
/** `unit_ids` 一行（列名照搬，registry 层再包装）。 */
export interface UnitRow {
  num: number;
  kind: UnitKind;
  id: string;
  uid: number;
  created_at: number;
  deleted_at: number | null;
}

/**
 * 项目在工作机上的对账状态（studio split 1-4）。控制面自己存项目清单，目录树只是它对账的对象：
 * - `present`：上一轮对账在工作机上见到了这个目录；
 * - `missing`：工作机连得上，但目录不在了（**行不删** —— 数据卷没挂上、有人在背后挪走，目录回来就回到 present；
 *   UI 据此能说「目录不见了」，而不是让项目悄悄消失）；
 * - `unreachable`：上一轮对账连不上工作机，什么也没改，只是此刻不知道。
 */
export type ProjectState = "present" | "missing" | "unreachable";
/** `projects` 一行（列名照搬，ProjectRegistry 再包装成 ProjectRecord）。路径不存：由 projectsRoot + id 推，换根不留脏路径。 */
export interface ProjectRow {
  id: string;
  name: string;
  created_at: number;
  last_seen_at: number | null;
  state: ProjectState;
}

/**
 * `seat_sessions` 一行（studio split 1-3）：接入端上一个 Studio 认得的会话。**会话归接入端**（E3）—— Studio 重启时进程照跑，
 * 重启后的 Studio 靠这张表认领（`proc.list` 里 ch 对得上 ⇒ 接回），对不上的一律无主收掉。
 * - `seen_out` / `seen_err`：已落库的输出偏移 = 发给接入端的 ack；接回时从这里 `proc.attach`。stdout 的偏移总落在整行末尾（半行不 ack，
 *   接回时接入端从行首重放那半行）。
 * - `turn_id` / `turn_off`：在跑的那一轮与它在 stdout 里的起点（轮间为 null）。轮在跑时 `[turn_off, seen_out)` 的每一行存在
 *   `seat_output` 里（超大的工具结果 / 正文体截短，偏移另记）：接回时整轮从起点重放进同一个流解析器，回复消息原样重建。
 * - `tag`：接回要用的宿主事实（回复消息 id、输出页、席位 nonce、切段点、挂着的确认卡、能不能重放…），JSON。
 */
export interface SeatSessionRow {
  ch: string;
  machine_id: string;
  kind: "engine" | "assistant" | "cron" | "preview";
  project_id: string | null;
  turn_id: string | null;
  turn_off: number | null;
  started_at: number;
  seen_out: number;
  seen_err: number;
  tag: string;
  updated_at: number;
}

/**
 * 轮内的一行输出（`seat_output` 一行）：`off` = 这一行在 stdout 里的起始偏移，`span` = 它在原始流里占的字节数（含换行），`data` = 存下来的
 * 那一行（超大的工具结果 / 正文体截短过，所以 `data.length` 可以小于 `span`）。重放只拿 `data` 喂解析器，偏移按 `off + span` 走。
 */
export interface SeatOutputRow {
  off: number;
  span: number;
  data: Buffer;
}

/** 一次落账（一个事务）：可选追加几行轮内输出、推进偏移与轮的起点；`clearOutput` = 轮结束 / 轮起步前 / 这一轮不再能重放 ⇒ 丢掉旧的轮内行。 */
export interface SeatCheckpoint {
  seenOut: number;
  seenErr: number;
  turnId: string | null;
  turnOff: number | null;
  tag: string;
  append: readonly SeatOutputRow[];
  clearOutput: boolean;
}

/** `seat_root_grants` 一行（决议 38 · root 通道卡片放行）：`once` 绑命令键、用一次作废；`1h` / `1d` 是本项目的时间窗。 */
export interface SeatRootGrantRow {
  id: string;
  project_id: string;
  kind: "once" | "1h" | "1d";
  command_key: string | null;
  argv_preview: string;
  cwd: string | null;
  approved_by: string;
  approved_by_name: string;
  approved_at: number;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

/** `seat_root_audit` 一行：每次 root 请求及其判定（含 admit / 子树被拒）。 */
export interface SeatRootAuditRow {
  id: string;
  project_id: string;
  ts: number;
  seat: string;
  origin: string;
  actor_id: string | null;
  actor_name: string | null;
  argv_preview: string;
  cwd: string | null;
  target_user: string | null;
  wrapper: string | null;
  result: string;
  grant_id: string | null;
  decided_by: string | null;
  ask_id: string | null;
  /** owner 拒绝时的自由文本原话 / 撤卡的 `EXPIRED:` 说明（≤200 字）；按钮 Deny 与其余结果为 null。 */
  reason: string | null;
}

export interface DomainRecord {
  id: string;
  name: string;
  crossRead: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** 2026-10-30 自节点 · 邀请链接用的单张邀请（库层视图；token_hash 不在里面）。 */
export interface InviteRecord {
  id: string;
  email: string;
  teamId: string | null;
  claimedAt: number | null;
  /** 链接过期时刻；null = 没生成过链接 */
  linkExpiresAt: number | null;
}

type InviteRecordRow = { id: string; email: string; team_id: string | null; claimed_at: number | null; expires_at: number | null };

function toInviteRecord(r: InviteRecordRow | undefined): InviteRecord | null {
  return r ? { id: r.id, email: r.email, teamId: r.team_id ?? null, claimedAt: r.claimed_at ?? null, linkExpiresAt: r.expires_at ?? null } : null;
}

/** 2026-11-09 Ethan · `searchChatText` 的一行（搜索只要这几列）。 */
export interface ChatTextHit {
  id: string;
  projectId: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: number;
}

/** 2026-11-09 Ethan · 「默认 Assistant 默认置顶」做过的记号（按人，值 = 做的时刻）。按人的键不进下面的 PROJECT_KV_PREFIXES
 *  （那是 `prefix:{projectId}` 的项目键）；删用户时在 `deleteUser` 里清。 */
const defaultStaffPinKey = (userId: string): string => `staff.default-pin.${userId}`;

export type StudioDb = ReturnType<typeof openDb>;

/** 引擎 provider 段（与 project-session 的 EngineProvider 同步）：cli-session/ctx
 *  除历史裸形态外还有 `prefix:{provider}:{projectId}` 复合键。
 *  audit @ 2deeb563 F1 · 直接引用 shared 的 `MODEL_PROVIDERS`（claude / codex / custom）—— 从前这里手写两家，
 *  自建模型（custom）的复合键漏清 ⇒ 同名重建继承旧 CLI 会话与上下文。New Chat 走同一张表。 */
const ENGINE_KV_PROVIDERS = MODEL_PROVIDERS;

/** 项目域 kv 键前缀全集（键形态 `prefix:{projectId}`）——deleteProjectData 按此精确
 *  清除。必须与代码中的 kvSet 调用保持穷举同步；宁可显式列举也不做后缀通配（全局键
 *  如 webpush:vapid / usage-push:{series} 的第二段不是项目 id，通配会误删）。
 *  cli-session/ctx 的 provider 复合形态（cli-session:claude:{pid} 等）由派生项覆盖——
 *  漏它们的话同名重建仍会继承旧 CLI 会话与上下文（2026-07-18 review 复现）。 */
/** 三段键族 `<family>:<projectId>:<messageId>`（并入回执耐久标记；audit @ bee29386 F4）：deleteProjectData 按前缀通配清。
 *  新增同形态的键族时**必须**同步补进这里。 */
const STEER_KV_FAMILIES: readonly string[] = ["engine-steer", "assistant-steer"];
const PROJECT_KV_PREFIXES: readonly string[] = [
  "assistant-read",
  "chat-cut",
  "chat-held",
  "chat-held-route",
  "chat-last-human-room",
  "chat-record-note", // 对话席记录审计的待点名（chat/assistant.ts）
  "chat-run-seen",
  "chat-seen",
  "chat-tabs",
  "cli-pid",
  "cli-provider",
  "cli-session",
  "ctx",
  "engine-record-note", // 引擎席记录审计的待点名（engine/project-session.ts noteRecordAudit）
  "pending-interrupt",
  "phase",
  ...ENGINE_KV_PROVIDERS.flatMap((p) => [`cli-session:${p}`, `cli-session-origin:${p}`, `ctx:${p}`]), // T295 · cli-session-origin = id 的来处（engine/resume-origin.ts）
];

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 会议会话的行形态（失败可重来的把手；见建表注释）。 */
export interface MeetingSessionRow {
  id: string;
  projectId: string;
  /** 录音附件的 id（2-6；列名 `attachment_path` 沿用，旧版本回滚也读得到这张表）。2-6 之前落的行由 `migrateLegacyAttachmentPaths`
   *  改成 id；迁移认不出的行**这一格仍是旧的服务端绝对路径**（不是 id）—— 读它一律经 `attachmentIdOf` 的容错读（会议流水线），不许直接当 id 用。 */
  attachmentId: string;
  attachmentName: string;
  durationMs: number;
  submitterId: string;
  submitterName: string;
  lang?: UserLang;
  /** transcribing | summarizing | confirming | filing | failed */
  stage: string;
  /** 已转写出来的会议对话 —— 有它就说明**不必再花钱转写一遍** */
  dialogue?: string;
  minutes?: string;
  items?: Array<{ type: "bug" | "feature"; title: string; detail: string }>;
  error?: string;
  /** 录音发起时所在的标签页（多标签页；缺省 = 默认页）——重试续跑也要落回同一页 */
  room?: string;
  /** 开场快照（audit @ e55c402a F1）：这场是有余额时开的 ⇒ 「重新处理」时额度闸也认它，不按彼时的当前余额重判 */
  openedWith?: MeetingOpening;
  createdAt: number;
}

/** 声纹在服务端多带一个 `audioPath`（参考音频落盘位置）—— 那是**服务端专用**的，
 *  绝不下发给客户端（`VoicePrint` 里没有它）。 */
export interface VoicePrintRow extends VoicePrint {
  audioPath: string;
}

interface RawVoicePrintRow {
  id: string;
  team_id: string;
  name: string;
  user_id: string;
  audio_path: string;
  duration_ms: number;
  selected: number;
  created_at: number;
  last_used_at: number | null;
}

function toVoicePrint(r: RawVoicePrintRow, nameOf: (userId: string) => string | undefined): VoicePrint {
  const userName = nameOf(r.user_id);
  return {
    id: r.id,
    teamId: r.team_id,
    name: r.name,
    userId: r.user_id,
    ...(userName ? { userName } : {}),
    durationMs: r.duration_ms,
    createdAt: r.created_at,
    ...(r.last_used_at ? { lastUsedAt: r.last_used_at } : {}),
  };
}

/** `vpInsert` 的具名参数 —— 插入与"替换"两条路共用，免得字段哪天只改了一处。 */
function vpInsertArgs(v: VoicePrintRow): Record<string, string | number> {
  return {
    id: v.id,
    teamId: v.teamId,
    name: v.name,
    userId: v.userId,
    audioPath: v.audioPath,
    durationMs: v.durationMs,
    createdAt: v.createdAt,
  };
}

interface RawMeetingRow {
  id: string;
  project_id: string;
  attachment_path: string;
  attachment_name: string;
  duration_ms: number;
  submitter_id: string;
  submitter_name: string;
  lang: string | null;
  stage: string;
  dialogue: string | null;
  minutes: string | null;
  items: string | null;
  error: string | null;
  room: string | null;
  opened_with: string | null;
  created_at: number;
  updated_at: number;
}

function toMeetingSession(r: RawMeetingRow): MeetingSessionRow {
  let items: MeetingSessionRow["items"];
  if (r.items) {
    const parsed = safeParse(r.items);
    if (Array.isArray(parsed)) items = parsed as MeetingSessionRow["items"];
  }
  // 开场快照按形状校验（老行 NULL / 坏 JSON ⇒ 当没带，与线上帧同一条纪律）
  const openedWithRaw: unknown = r.opened_with ? safeParse(r.opened_with) : null;
  const openedWith = isMeetingOpening(openedWithRaw) ? openedWithRaw : undefined;
  return {
    id: r.id,
    projectId: r.project_id,
    attachmentId: r.attachment_path,
    attachmentName: r.attachment_name,
    durationMs: r.duration_ms,
    submitterId: r.submitter_id,
    submitterName: r.submitter_name,
    ...(r.lang === "zh-CN" || r.lang === "en" ? { lang: r.lang } : {}),
    stage: r.stage,
    ...(r.dialogue ? { dialogue: r.dialogue } : {}),
    ...(r.minutes ? { minutes: r.minutes } : {}),
    ...(items ? { items } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.room ? { room: r.room } : {}),
    ...(openedWith ? { openedWith } : {}),
    createdAt: r.created_at,
  };
}

/**
 * 声纹（T39/T40）：一段 2~10 秒参考音频，**挂在一个 team 成员身上**，
 * 转写之后拿来认领位置性说话人标签。
 *
 * **按 team 存，不按项目**（Ethan 2026-07-31 第三次拍板）。按项目存的话同一批人每换一个
 * 项目就得重录一遍；而 team 本来就是这个产品里"可见性与邀请的边界"，声纹是人的录音，
 * 让它跨 team 流动等于在那条边界上开洞。
 *
 * **而且它是成员属性**（第五次拍板）：`user_id` 必填，`(team_id, user_id)` 上有唯一索引 ——
 * 一个成员一条，重录即替换。**唯一索引敢加是因为这张表此刻是空的**（下面那段迁移会把
 * 旧形状连行带音频整个收掉再重建）；对着一张可能已有重复的表建唯一索引会在**启动路径上**
 * 失败，那是这一轮已经被咬过一次的坑。
 *
 * **必须落库**：需求就是"下次点开还能看见历史匹配关系"，内存态一重启就没了。
 * audio_path 是**归一化之后**的那份（服务端 ffmpeg 重编码 m4a/16k/单声道），不是原始上传 ——
 * 原始容器五花八门（webm/opus、m4a…），而这段音频每场会议的每一段都要重发一次。
 * name 是**入库那一刻的成员显示名快照**，不是事实源 —— 读库时按 user_id 实时解析当前名字
 * （`listVoicePrints`），解析不出来（账号没了）才退回这一列。**没有自由昵称**：
 * 那一版连同"同组昵称唯一"的检查一起撤了。
 * **成员被移出 team 时整行删掉**（`vpDeleteMember`，Ethan 拍板 A 案）—— 声纹是成员属性，
 * 人不在成员列表里之后，留着就是一条看不见、删不掉、却仍在参与匹配的记录。
 *
 * 这段 DDL 单独拎出来是因为**迁移那条路要重建它**（见 openDb 里的 project_id → team_id）。
 * 注意：它被插进 JS 模板字符串，SQL 注释里不能出现反引号 —— 会把模板提前闭合。
 */
const VOICE_PRINTS_DDL = `
    CREATE TABLE IF NOT EXISTS voice_prints (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      name TEXT NOT NULL,
      user_id TEXT NOT NULL,
      audio_path TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_voiceprint_team_user ON voice_prints(team_id, user_id);
`;

/** W6 · token 台账的窗口聚合行（按 (project_id, provider) 汇总）。 */
export interface TokenUsageRow {
  project_id: string;
  provider: string;
  input: number;
  output: number;
  turns: number;
}

/** 2026-10-10 · Assistant 邮箱（研究稿 asst-mailbox-plan §2.1）：每位成员至多一个地址；released 直接删行。 */
export interface MailboxRow {
  user_id: string;
  local: string;
  address: string;
  /** pending = 已写行、relay 还没回执；active = relay 已登记、收发可用 */
  status: "pending" | "active";
  activated_at: number | null;
  rule_id: string | null;
  created_at: number;
  /** 这一行自己的实例 id（建行时生成；同一个人的每一行，哪怕同一个地址，各是一个）。只作行的标识，没有代码读它。 */
  instance: string;
}

/** 一封邮件的元数据行（正文不入库：原文在 `<dataDir>/mail/<userId>/<id>.eml`，`raw_path` 指过去）。 */
export interface MailMessageRow {
  id: string;
  user_id: string;
  dir: "in" | "out";
  from_addr: string;
  to_addr: string;
  subject: string;
  /** ≤ 200 字、已过 redact */
  snippet: string;
  date: number;
  raw_path: string | null;
  raw_bytes: number;
  read_at: number | null;
  created_at: number;
}

/**
 * 2026-11-04 自节点 · 一次性密码重置链接的表（auth.ts）。单独导出：容器里的 owner 自救命令（node-reset-link.ts）不走 `openDb`
 * —— 那条路会跑全部启动迁移（含按活模型目录抹项目 / 席位的模型选择，studio.ts 在 openDb 之前先 initModelConfig 才安全），
 * 它只用一条裸连接建这张表 + 写一行，DDL 与这里同一份。
 */
export const PASSWORD_RESETS_DDL = "CREATE TABLE IF NOT EXISTS password_resets (user_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)";
/** 同上：一人一行，再发就覆盖（旧链接当场作废）。参数顺序 user_id, token_hash, expires_at, created_at。 */
export const PASSWORD_RESET_UPSERT_SQL =
  "INSERT INTO password_resets (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at, created_at = excluded.created_at";

export function openDb(dataDir: string) {
  const db = new Database(resolve(dataDir, "studio.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      google_sub TEXT UNIQUE,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      avatar_url TEXT,
      role TEXT NOT NULL DEFAULT 'manager',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      invited_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS projects_meta (
      id TEXT PRIMARY KEY,
      display_name TEXT,
      collab_enabled INTEGER NOT NULL DEFAULT 0,
      effort TEXT,
      model TEXT,
      chat_model TEXT,
      design_model TEXT,
      design_effort TEXT,
      chat_effort TEXT,
      review_model TEXT,
      review_effort TEXT,
      subagent_claude_model TEXT,
      subagent_codex_model TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      last_active_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      room TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      meta TEXT,
      turn_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_proj_time ON messages(project_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS queue_items (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      order_idx REAL NOT NULL,
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      phase TEXT,
      run_log TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      anomaly_key TEXT,
      resume_phase TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_queue_proj ON queue_items(project_id, order_idx);
    -- requirements：旧「需求草稿卡」子系统（2026-07 单房间 Chat 后助手直接入队，
    -- 生产者已退役）。表与存量数据保留作历史；项目删除仍清理本表行。
    CREATE TABLE IF NOT EXISTS requirements (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      confidence REAL NOT NULL DEFAULT 0.5,
      source_hint TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    DROP TABLE IF EXISTS preview_targets;
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS team_members (
      team_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY (team_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS team_projects (
      team_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (team_id, project_id)
    );
    CREATE TABLE IF NOT EXISTS project_pins (
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      pinned_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, project_id)
    );
    -- 项目静音（per-user）：有行 = 该用户把这个项目静音了。与 project_pins 同形。
    CREATE TABLE IF NOT EXISTS project_mutes (
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      muted_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, project_id)
    );
    -- 项目备注：功能已删（Ethan 2026-11-17），没有代码读或写这张表。表与旧行留着没有删；
    -- 留着建表语句只为两处清理仍能跑：删人（deleteUser）与删项目时把那个人 / 那个项目的旧行带走。
    CREATE TABLE IF NOT EXISTS project_remarks (
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      remark TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, project_id)
    );
    -- Notepad 便签（T258，Ethan 2026-09-20）：挂**项目**，项目内全员共享一份 ——
    -- 谁都能改，卡片上署的是**最后改的那个人**（updated_by_name）与更新时刻。
    -- 「临时」体现在它不进队列、不进归档、不参与 run：项目删除即随 deleteProjectData 清行。
    CREATE TABLE IF NOT EXISTS project_notes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notes_proj ON project_notes(project_id, created_at);
    -- staff 常驻席位（T109 面A，数据形态在 rubric 冻结）：team 管理员创建，每个 staff
    -- 负责一件事。管理面配置全部落主表（职责 prompt / 模型 / 可见集合模式 / cron 巡视
    -- 计划）；聊天流复用 messages 表，寻址键 = staff:<id>（冻结为 staffId）。
    -- 2026-08-26 用户拍板：工具链 ssh 权限全量授予（必备技能，不再按席位开关）——
    -- toolchain_enabled 列从建表语句移除；存量库的旧列留着不读不写（DEFAULT 0，无害）。
    CREATE TABLE IF NOT EXISTS staffs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      cron TEXT NOT NULL DEFAULT '',
      visibility_mode TEXT NOT NULL DEFAULT 'all',
      budget_tokens INTEGER NOT NULL DEFAULT 200000,
      quiet_rules TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    -- 可见收窄（仅 visibility_mode='subset' 时有行；无行 + mode='all' = 默认全 team 可读）
    CREATE TABLE IF NOT EXISTS staff_project_visibility (
      staff_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (staff_id, project_id)
    );
    -- ask 卡管理员批准建项后的关联（staff 可向关联 project 队列 file 工作项、读其台账）
    CREATE TABLE IF NOT EXISTS staff_projects (
      staff_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (staff_id, project_id)
    );
    -- 定时任务（Review 段）。落库而不是内存是这张表存在的全部理由：Claude Code 自带的
    -- cron 是 session-only 的，Studio 一重启就没了。next_run_at 也落库 —— 起来之后直接读，
    -- 不靠任何进程内状态重建。（注意：这段 SQL 在模板字符串里，注释别用反引号）
    CREATE TABLE IF NOT EXISTS cron_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_run_at INTEGER,
      next_run_at INTEGER NOT NULL,
      -- 到点执行的内建动作（T48）。NULL = 走原来的「发提示词 @GenkiAI」通道。
      action TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cron_project ON cron_jobs(project_id);
    -- 到点扫描按 (enabled, next_run_at) 走索引：项目多了也不必全表扫
    CREATE INDEX IF NOT EXISTS idx_cron_due ON cron_jobs(enabled, next_run_at);
    -- 会议会话（T34 的可重来把手）。存在理由是一次真实事故（pm2-err.log 2026-07-30 09:25）：
    -- 一次上游 529 把整场会议打掉，而转写早已跑完、钱已经花了，用户手上那段录音**物理上
    -- 无法二次录制**。所以每一步的产物都落库：失败之后可以「重新处理」，从最远已完成的
    -- 步骤续跑（有 dialogue 就不再转写、有 items 就不再跑轮 1）。
    CREATE TABLE IF NOT EXISTS meeting_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      -- 2-6 起存录音附件的 id（列名沿用：改名会让回滚到旧版本的 Studio 读写不了这张表）
      attachment_path TEXT NOT NULL,
      attachment_name TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      submitter_id TEXT NOT NULL,
      submitter_name TEXT NOT NULL,
      lang TEXT,
      stage TEXT NOT NULL,
      dialogue TEXT,
      minutes TEXT,
      items TEXT,
      error TEXT,
      room TEXT,
      opened_with TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_project ON meeting_sessions(project_id);
    -- voice_prints 不在这里建：它的索引建在 team_id 上，而老库那张表还没有这一列。
    -- 放在主 exec 里 = 老库启动时 CREATE INDEX 直接报 no such column（服务端整个起不来）。
    -- 真正的建表在下面的迁移之后（见 VOICE_PRINTS_DDL）。
    CREATE TABLE IF NOT EXISTS device_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'ios',
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_device_user ON device_tokens(user_id);
    CREATE TABLE IF NOT EXISTS web_push_subs (
      endpoint TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webpush_user ON web_push_subs(user_id);
    -- T165 · Library 三档策略（Skills/MCP 同一张表）：档位与租户勾选**只存这里**，
    -- 绝不写回 skill.json（git 内容，自更新会覆盖 —— 写回去的策略会静默回滚）。
    -- tier/enabled 允许 NULL = 使用默认（默认档位表在 library/policy.ts，唯一实现处）。
    CREATE TABLE IF NOT EXISTS library_policy (
      kind TEXT NOT NULL,
      slug TEXT NOT NULL,
      tier TEXT,
      enabled INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, slug)
    );
  `);
  // 迁移：声纹 project_id → team_id（T39 改设计，Ethan 2026-07-31）。
  //
  // **不做半吊子迁移，直接重建**：这个特性从头到尾没上线过（生产库零行），存量只可能是
  // 开发机上几条测试数据；而把它们"映射"到某个 team 需要猜（一个项目可以开放给多个组，
  // 也可以一个都没有）。猜错的后果不是少一行 —— 是**把甲组的人的录音塞进乙组的库**。
  //
  // 音频文件跟着一起收：那是**人的录音**，行删了而文件留在盘上正是 review #1 抓过的问题。
  // 老布局是 voiceprints/<projectId>/，整个目录只属于那个项目，可以整棵删。
  // 判据有两条：**按项目存的老表**（有 project_id），以及**按 team 但 user_id 可空的那一版**
  // （声纹还不是成员属性的时候）。两者都要重建 —— 后者不重建的话唯一索引加不上去。
  const vpCols = db.prepare("PRAGMA table_info(voice_prints)").all() as Array<{ name: string; notnull: number }>;
  const vpStale = vpCols.length > 0 && (vpCols.some((c) => c.name === "project_id") || vpCols.some((c) => c.name === "user_id" && !c.notnull));
  if (vpStale) {
    const staleRows = db.prepare("SELECT audio_path FROM voice_prints").all() as Array<{ audio_path: string }>;
    for (const row of staleRows) {
      // 目录 = voiceprints/<projectId 或 teamId>；连目录一起收，免得留下一堆空壳
      rmSync(dirname(row.audio_path), { recursive: true, force: true });
    }
    db.exec("DROP TABLE voice_prints");
  }
  // **建表放在迁移之后**：索引建在 team_id 上，老库那张表还没有这一列 ——
  // 跟主 exec 一起跑的话，老库启动时 CREATE INDEX 会直接 no such column，服务端起不来。
  db.exec(VOICE_PRINTS_DDL);
  // 迁移：invites 增加 team_id（老库无此列）
  try {
    db.exec("ALTER TABLE invites ADD COLUMN team_id TEXT");
  } catch {
    /* 列已存在 */
  }
  // 2026-10-30 自节点 · 邀请链接（research/self-node-docker-plan-2026-10-30.md §2.2）：token 只存 sha256（hex），expires_at = 链接过期时刻；
  // 都是 NULL = 没生成过链接（Google / 门户形态的邀请照旧按邮箱认领，不看这两列）
  try {
    db.exec("ALTER TABLE invites ADD COLUMN token_hash TEXT");
  } catch {
    /* 列已存在 */
  }
  try {
    db.exec("ALTER TABLE invites ADD COLUMN expires_at INTEGER");
  } catch {
    /* 列已存在 */
  }
  // 2026-10-30 自节点 · 本地账号密码：一人一行，hash = `scrypt$N$r$p$<salt>$<key>`（auth.ts hashPassword）；没有行 = 没设过密码
  db.exec("CREATE TABLE IF NOT EXISTS user_credentials (user_id TEXT PRIMARY KEY, hash TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  // 2026-11-04 自节点 · 一次性密码重置链接（auth.ts mintPasswordReset / resetPassword）：一人至多一条，token 只存 sha256（hex），
  // expires_at = 链接过期时刻；用掉即删。owner 在管理页发链接，或 owner 自己在容器里跑 node-reset-link.ts 发给自己（同一张表，DDL 共用 PASSWORD_RESETS_DDL）。
  db.exec(PASSWORD_RESETS_DDL);
  // 迁移：users 增加 lang（账号级 GenkiAI 语言设定；NULL = 未设定，视为 English）
  try {
    db.exec("ALTER TABLE users ADD COLUMN lang TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移：users 增加 tz（客户端连 WS 时报的本机 IANA 时区，最后连上的设备为准；NULL = 还没报过 ⇒ 席位按主机时区报时）
  try {
    db.exec("ALTER TABLE users ADD COLUMN tz TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移：users 增加 demo（2026-10-28 · App Review 演示账号；relay 身份断言带 demo:true 时置 1，只置不清）
  try {
    db.exec("ALTER TABLE users ADD COLUMN demo INTEGER NOT NULL DEFAULT 0");
  } catch {
    /* 列已存在 */
  }
  // 迁移：队列项携带提交者 user id（结构随行、不展示；引擎按其语言回复）
  try {
    db.exec("ALTER TABLE queue_items ADD COLUMN submitter_id TEXT");
  } catch {
    /* 列已存在 */
  }
  // T74：主项目异常 skill 的去重键。partial UNIQUE 直接把「同一非 archived Bug 只有一条」
  // 变成 SQLite 不变量；archive 后该 key 自动释放，真实复发可重新建档。
  try {
    db.exec("ALTER TABLE queue_items ADD COLUMN anomaly_key TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移：失败/中断相位定格（2026-08-18）——恢复重跑从这一相续，不从头
  try {
    db.exec("ALTER TABLE queue_items ADD COLUMN resume_phase TEXT");
  } catch {
    /* 列已存在 */
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_live_anomaly ON queue_items(project_id, anomaly_key) " +
      "WHERE anomaly_key IS NOT NULL AND status <> 'archived'",
  );
  // 迁移（2026-09-04，genkiai-issue）：外部系统的稳定键 + 来源标签。external_key 同项目内**全状态**唯一
  // （含 archived）—— upsert 的语义就是"同一个外部任务永远只有这一条"，归档了也不该再长出第二条。
  try {
    db.exec("ALTER TABLE queue_items ADD COLUMN external_key TEXT");
  } catch {
    /* 列已存在 */
  }
  try {
    db.exec("ALTER TABLE queue_items ADD COLUMN source TEXT");
  } catch {
    /* 列已存在 */
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_external_key ON queue_items(project_id, external_key) WHERE external_key IS NOT NULL");
  // 迁移：authored_by —— 这条任务**现在这份内容**是哪位真人亲手写下的（本人在 UI 上建 / 改，或起轮的就是他）。
  // 云浏览器准入（browser-access.ts）只认这一格：`submitter_id` / `created_by` 是「归属给谁」，AI 入口取的是项目里最后发言的人、
  // 别人改内容也不换人，拿来决定「开谁的浏览器」会被借名。NULL = 没人担保 ⇒ 这条任务起的轮没有发起人。
  // 存量行按当时的归属回填一次（列是这一刻才有的，之前没有更准的记录）。
  try {
    db.exec("ALTER TABLE queue_items ADD COLUMN authored_by TEXT");
    db.exec("UPDATE queue_items SET authored_by = COALESCE(submitter_id, created_by)");
  } catch {
    /* 列已存在 */
  }
  try {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN authored_by TEXT");
    db.exec("UPDATE cron_jobs SET authored_by = created_by");
  } catch {
    /* 列已存在 */
  }
  // Additive migration: old installations keep every override and receive NULL defaults.
  const projectColumns = new Set((db.prepare("PRAGMA table_info(projects_meta)").all() as { name: string }[]).map((c) => c.name));
  for (const column of ["design_effort", "chat_effort", "review_model", "review_effort", "subagent_claude_model", "subagent_codex_model"]) {
    if (!projectColumns.has(column)) db.exec(`ALTER TABLE projects_meta ADD COLUMN ${column} TEXT`);
  }
  // 迁移：projects_meta 增加 chat_model（项目级 Chat 助手模型；NULL = 跟随全局默认）
  try {
    db.exec("ALTER TABLE projects_meta ADD COLUMN chat_model TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移（2026-09-09 Ethan）：projects_meta 增加 design_model（DESIGN 阶段的规划模型；NULL = 跟随全局 planModel）
  try {
    db.exec("ALTER TABLE projects_meta ADD COLUMN design_model TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移（T48）：cron_jobs 增加 action —— 到点执行内建动作而不是发提示词。
  // 老库那张表没有这一列，而上面的 CREATE TABLE 是 IF NOT EXISTS，不会补列。
  try {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN action TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移（T124）：cron_jobs 增加 note —— prompts 的一部分，到点随 prompt 原文下发，可空
  try {
    db.exec("ALTER TABLE cron_jobs ADD COLUMN note TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移：meeting_sessions 增加 room（录音发起页；多标签页 2026-08-30——老库无此列）
  try {
    db.exec("ALTER TABLE meeting_sessions ADD COLUMN room TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移：meeting_sessions 增加 opened_with（开场快照 JSON；audit @ e55c402a F1，2026-09-17——老库无此列）
  try {
    db.exec("ALTER TABLE meeting_sessions ADD COLUMN opened_with TEXT");
  } catch {
    /* 列已存在 */
  }
  // 迁移（T6 未读标记）：projects_meta 增加 last_chat_reply_at —— 最近一条
  // chat 对话回复完成时刻（不含 Auto-Run 产出），供客户端判未读（与本地 last-seen 比）
  try {
    db.exec("ALTER TABLE projects_meta ADD COLUMN last_chat_reply_at INTEGER");
  } catch {
    /* 列已存在 */
  }
  // 化繁为简 P1 · Aide（2026-08-25 用户拍板）：席位加「属于谁」标记 —— 非空 = 私人助理，
  // 仅该用户可见/可进（帧下发按连接过滤、房间访问仅主人）；NULL = 共享 Staff（T109 原形态不变）。
  try {
    db.exec("ALTER TABLE staffs ADD COLUMN owner_user_id TEXT");
  } catch {
    /* 列已存在 */
  }
  // 2026-09-08 Ethan · Assistant 头像（bloub）：JSON `{shape,color,expression}`；NULL = 老记录，客户端按 id 哈希兜底。
  try {
    db.exec("ALTER TABLE staffs ADD COLUMN avatar TEXT");
  } catch {
    /* 列已存在 */
  }
  // 共享过的标记（`Staff.everShared`）：写共享名单时置 1，之后不清。共享过的 Assistant 用不了主人的 iPhone 插件。
  try {
    db.exec("ALTER TABLE staffs ADD COLUMN ever_shared INTEGER NOT NULL DEFAULT 0");
  } catch {
    /* 列已存在 */
  }
  // 席位角色列：'mail' / 'iphone' 是从前自动建的两种专属 Assistant。Mail 与 iPhone 现在是成员的插件，这一列只剩开机迁移读（`roleStaffs`，删掉还带着 role 的行）。
  try {
    db.exec("ALTER TABLE staffs ADD COLUMN role TEXT");
  } catch {
    /* 列已存在 */
  }
  // 2026-08-25 四调（用户指令）：web push 订阅登记「站点」（页面 Origin，服务端从请求头取）——
  // 订阅时自动清掉同人**其他站点**的订阅（哪个站在用就保留哪个站；同站多设备不受影响）。
  // NULL = 本列上线前的存量行，视作"旧站点"参与清理（该设备下次打开任一站点会静默重订阅补回）。
  try {
    db.exec("ALTER TABLE web_push_subs ADD COLUMN site TEXT");
  } catch {
    /* 列已存在 */
  }
  // 八调五批（用户指令）：staff/Aide 行的置顶**跟人走**（project_pins 同款形态）——
  // 只影响本人 rail 里的排序，帧装配按读者合并成 StaffInfo.pinned。
  db.exec("CREATE TABLE IF NOT EXISTS staff_pins (user_id TEXT NOT NULL, staff_id TEXT NOT NULL, PRIMARY KEY (user_id, staff_id))");
  // 2026-11-09 Ethan · 置顶时刻（iOS Assistant 页顶部几格按置顶先后排）。存量行**只在加列这一次**回填成 rowid：保住原插入序，
  // 且小于任何真实时间戳。不能每次开库都回填 —— 0 是「默认置顶的那只排最前」的有效值（applyDefaultStaffPin）。
  const staffPinsTimed = (): boolean => (db.prepare("PRAGMA table_info(staff_pins)").all() as Array<{ name: string }>).some((c) => c.name === "pinned_at");
  if (!staffPinsTimed()) {
    try {
      db.transaction(() => {
        db.exec("ALTER TABLE staff_pins ADD COLUMN pinned_at INTEGER NOT NULL DEFAULT 0");
        db.exec("UPDATE staff_pins SET pinned_at = rowid WHERE pinned_at = 0");
      })();
    } catch (err) {
      if (!staffPinsTimed()) throw err; // 列已在 = 另一个进程同时开库、先加上了（回填归它）
    }
  }
  // 2026-09-06（Ethan：web/iOS 补席位置顶与静音推送）：staff/Aide 房静音**跟人走**（project_mutes 同款形态）——
  // 只挡「该席位回复收尾」推送发给本人，不影响可见；帧装配按读者合并成 StaffInfo.muted。
  db.exec("CREATE TABLE IF NOT EXISTS staff_mutes (user_id TEXT NOT NULL, staff_id TEXT NOT NULL, PRIMARY KEY (user_id, staff_id))");
  // 2026-09-11 Ethan（直改⑳）：Assistant **共享给 team**——无行 = 私人（仅主人）；有行 = 该 team 的成员也收得到这只席位、
  // 能进房聊。按 team 不按人（team 成员进出自动跟随）；主人身份与管理权不变。删席 / 删 team 各自清行。
  db.exec("CREATE TABLE IF NOT EXISTS staff_teams (staff_id TEXT NOT NULL, team_id TEXT NOT NULL, PRIMARY KEY (staff_id, team_id))");
  // 2026-09-17 Ethan 拍板：**共享域（Shared domains）**——几个项目「是一家的」时共有一个 `<sharedRoot>/<id>/` 目录
  // （KEYS.md / CONTEXT.md / LOG.md），成员项目三席读写挂载；`cross_read` = 成员互相只读参考挂载（不看受众）。
  // 成员关系一张表（team_projects 同形）；删项目时在 deleteProjectData 事务内连带清行；删域 cascade 清成员。
  db.exec(
    "CREATE TABLE IF NOT EXISTS domains (id TEXT PRIMARY KEY, name TEXT NOT NULL, cross_read INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  );
  db.exec("CREATE TABLE IF NOT EXISTS domain_projects (domain_id TEXT NOT NULL, project_id TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (domain_id, project_id))");
  // 2026-09-24 租户 uid 隔离（计划 §9.6 决议 20）：**单元登记表** —— 项目（p）/ Assistant（s）/ 共享域（d）各占一个
  // 全 Space 唯一、永不复用的序号 num；uid = gid = 30000 + num；OS 名字 gk-<kind>-<num>。删了只记 deleted_at，行永远留着
  //（号不回收）；同一 (kind, id) 只允许一行「活着」（部分唯一索引），同 id 删后再建拿新号。真身在这里，镜像由
  // units/registry.ts 写进平台保险库 uids.json 给 root 侧脚本读。
  db.exec(
    "CREATE TABLE IF NOT EXISTS unit_ids (num INTEGER PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL, uid INTEGER NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER)",
  );
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_unit_ids_live ON unit_ids (kind, id) WHERE deleted_at IS NULL");
  // studio split 1-4（2026-09-29）· **项目清单归控制面**：从前「项目存在」==「projects/<id> 目录存在」，list()/get() 每次同步探目录；
  // 拆机后目录在工作机上，请求路径不许同步摸它。这张表是 Studio 眼里的真相，目录树是对账对象（projects-reconcile.ts）。
  // 纯新增：老库第一次开机表是空的，由启动那一轮对账把现有目录逐个补行（日志 `project imported from the work machine`）。
  db.exec(
    "CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER, state TEXT NOT NULL DEFAULT 'present')",
  );
  // studio split 1-3（2026-09-29）· 接入端会话的落账（见 SeatSessionRow）。纯新增两张表：老库第一次开机都是空的。
  db.exec(
    "CREATE TABLE IF NOT EXISTS seat_sessions (ch TEXT PRIMARY KEY, machine_id TEXT NOT NULL, kind TEXT NOT NULL, project_id TEXT, turn_id TEXT, turn_off INTEGER, started_at INTEGER NOT NULL, seen_out INTEGER NOT NULL DEFAULT 0, seen_err INTEGER NOT NULL DEFAULT 0, tag TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL)",
  );
  db.exec("CREATE TABLE IF NOT EXISTS seat_output (ch TEXT NOT NULL, off INTEGER NOT NULL, span INTEGER, data BLOB NOT NULL, PRIMARY KEY (ch, off))");
  // 1-3 review（MAJOR 5）加的 span 列（这一行在原始流里占多少字节；data 可能截短过）。早一版的库没有这一列：补上（空 = data 就是原始字节）
  if (!(db.prepare("PRAGMA table_info(seat_output)").all() as Array<{ name: string }>).some((c) => c.name === "span")) db.exec("ALTER TABLE seat_output ADD COLUMN span INTEGER");
  // 决议 38（2026-09-25 W2）· 席位 root 通道卡片放行的两张表：放行（时间窗 / 一次性）与逐次审计；保留 180 天（seat-root-gate 清）。
  db.exec(
    "CREATE TABLE IF NOT EXISTS seat_root_grants (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, command_key TEXT, argv_preview TEXT NOT NULL, cwd TEXT, approved_by TEXT NOT NULL, approved_by_name TEXT NOT NULL, approved_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER, revoked_by TEXT)",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_seat_root_grants_project ON seat_root_grants (project_id, expires_at)");
  db.exec(
    "CREATE TABLE IF NOT EXISTS seat_root_audit (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, ts INTEGER NOT NULL, seat TEXT NOT NULL, origin TEXT NOT NULL, actor_id TEXT, actor_name TEXT, argv_preview TEXT NOT NULL, cwd TEXT, target_user TEXT, wrapper TEXT, result TEXT NOT NULL, grant_id TEXT, decided_by TEXT, ask_id TEXT, reason TEXT)",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_seat_root_audit_project ON seat_root_audit (project_id, ts)");
  // audit @ 65863bd6 #2 · 拒绝 / 撤回的原话进审计行（W2 开发期已建过表的库补列；幂等）
  const seatRootAuditColumns = new Set((db.prepare("PRAGMA table_info(seat_root_audit)").all() as { name: string }[]).map((c) => c.name));
  if (!seatRootAuditColumns.has("reason")) db.exec("ALTER TABLE seat_root_audit ADD COLUMN reason TEXT");
  // W6（决议 40 ⑦，2026-09-25）· 按项目 token 台账：小时桶 (project_id, provider, channel, hour)；保留 8 天由 token-ledger 清；随项目删。
  // channel = 这一笔的钱从哪出（2026-10-26，Ethan：API KEY 模式下按项目的统计要独立计算）：platform = 平台额度的网关 / subscription = 订阅账号。
  // 没有这一列的老表（主键要换，SQLite 不能原地改）整表搬一次：存量行一律归 subscription —— 加列之前只有订阅通道记账。
  const TOKEN_USAGE_DDL =
    "CREATE TABLE IF NOT EXISTS token_usage (project_id TEXT NOT NULL, provider TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'subscription', hour INTEGER NOT NULL, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, provider, channel, hour))";
  db.exec(TOKEN_USAGE_DDL);
  // 2026-10-28 · App Review 演示账号的每日 AI 花费（demo-user.ts）：一天一行（UTC 日期），估算美元；只留近 30 天
  db.exec("CREATE TABLE IF NOT EXISTS demo_spend (day TEXT PRIMARY KEY, usd REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)");
  const tokenUsageColumns = new Set((db.prepare("PRAGMA table_info(token_usage)").all() as { name: string }[]).map((c) => c.name));
  if (!tokenUsageColumns.has("channel")) {
    db.transaction(() => {
      db.exec("ALTER TABLE token_usage RENAME TO token_usage_legacy");
      db.exec(TOKEN_USAGE_DDL);
      db.exec(
        "INSERT INTO token_usage (project_id, provider, channel, hour, input, output, turns, updated_at) SELECT project_id, provider, 'subscription', hour, input, output, turns, updated_at FROM token_usage_legacy",
      );
      db.exec("DROP TABLE token_usage_legacy");
    })();
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_token_usage_hour ON token_usage (hour)");
  // 2026-10-10 · Assistant 邮箱（asst-mailbox-plan §2.1）：member_mailboxes 每成员一行（地址 UNIQUE；released 直接删行），
  // mail_messages 只存元数据（正文在 dataDir/mail/<userId>/<id>.eml，0600）。纯新增两张表：老库第一次开机都是空的。
  db.exec(
    "CREATE TABLE IF NOT EXISTS member_mailboxes (user_id TEXT PRIMARY KEY, local TEXT NOT NULL, address TEXT NOT NULL UNIQUE, status TEXT NOT NULL, activated_at INTEGER, rule_id TEXT, created_at INTEGER NOT NULL)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS mail_messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, dir TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, snippet TEXT NOT NULL, date INTEGER NOT NULL, raw_path TEXT, raw_bytes INTEGER NOT NULL, read_at INTEGER, created_at INTEGER NOT NULL)",
  );
  db.exec("CREATE INDEX IF NOT EXISTS mail_messages_user ON mail_messages (user_id, created_at DESC)"); // 列表 / 条数上限都按到达时间
  // 每一行邮箱自己的实例 id：建行时生成（`mailboxInsertPending`），同一个人的新一行（哪怕同一个地址）就是新的一个。只作行的标识，没有代码读它；
  // 没有这一列的老库开机补列，已有的行补一个随机 id。
  try {
    db.exec("ALTER TABLE member_mailboxes ADD COLUMN instance TEXT");
  } catch {
    /* 列已存在 */
  }
  db.exec("UPDATE member_mailboxes SET instance = lower(hex(randomblob(12))) WHERE instance IS NULL");
  // 迁移（2026-07 队列语义变更）：PLAN.md 成为执行唯一账本，Gate C 不再向队列灌任务；
  // 存量由 plan 灌入且未完结（pending / 崩溃残留的 running）的幽灵项归档，done/failed 留作历史。
  // kv 标记保证真·一次性——此后被人工恢复 pending 的项不会在重启时被再次收走。
  try {
    const marker = "migration:plan-queue-archive";
    if (!db.prepare("SELECT value FROM kv WHERE key = ?").get(marker)) {
      db.prepare("UPDATE queue_items SET status = 'archived', updated_at = ? WHERE status IN ('pending', 'running') AND created_by = 'plan'").run(Date.now());
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run(marker, String(Date.now()));
    }
  } catch {
    /* 表尚未建立（全新库）时静默 */
  }
  // 迁移（2026-07 单房间 Chat）：dev/collab 双房间合并为项目唯一 Chat 时间线。
  // room 列保留作历史（旧行仍带 dev/collab，新行一律写 'chat'，读侧不再按房间过滤）；
  // 旧的按房间索引与 dev 投递队列的 kv 遗产（chatq/chatq-mode/chatq-tail）幂等清理。
  // 迁移（2026-08-27 播放/暂停阀门下线）：`chat-queue-mode:{pid}` 一并清——功能没了，
  // 残留的 "paused" 值不该在任何未来代码里再被读到（每次启动幂等跑，与 chatq% 同一手）。
  try {
    db.exec("DROP INDEX IF EXISTS idx_messages_proj");
    db.prepare("DELETE FROM kv WHERE key LIKE 'chatq%'").run();
    db.prepare("DELETE FROM kv WHERE key LIKE 'chat-queue-mode:%'").run();
    // 迁移（2026-10-03 规划模型兜底下线）：`plan-fallback:{pid}` 粘性标记同一手清 —— 规划轮失败不再换 Dev 模型
    db.prepare("DELETE FROM kv WHERE key LIKE 'plan-fallback:%'").run();
  } catch {
    /* 全新库静默 */
  }
  // 迁移（2026-09-01 双房定型，多 tab 账本退役）：tab-* 房归并 —— 台账里**未接手**的
  // 标签页（纯任务输出）并进固定 task 房，其余一切非 task 房（含接手页、2026-07 之前的
  // dev/collab 历史）拍平回主对话（库内恒值 'chat'，读侧照旧剥缺省）。台账 kv 随之清除；
  // 每次启动幂等（首跑之后台账为空、拍平语句零行命中，与 chatq% 清理同一手）。
  try {
    const ledgers = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'chat-tabs:%'").all() as Array<{ key: string; value: string }>;
    const toTask = db.prepare("UPDATE messages SET room = 'task' WHERE project_id = ? AND room = ?");
    for (const row of ledgers) {
      const roomKey = row.key.slice("chat-tabs:".length);
      if (roomKey.startsWith("staff:")) continue; // staff 房没有任务面：全部拍平回主对话
      try {
        const parsed = JSON.parse(row.value) as { tabs?: Array<{ id?: string; claimed?: boolean }> };
        for (const t of parsed.tabs ?? []) {
          if (t?.id && t.id !== "chat" && !t.claimed) toTask.run(roomKey, t.id);
        }
      } catch {
        /* 坏账：该项目的 tab 房走下面的拍平兜底（并回主对话） */
      }
    }
    db.prepare("UPDATE messages SET room = 'chat' WHERE room NOT IN ('chat', 'task')").run();
    db.prepare("DELETE FROM kv WHERE key LIKE 'chat-tabs:%'").run();
  } catch {
    /* 全新库静默 */
  }
  // 迁移（2026-07-17 模型阵容收窄；2026-07-25 opus-4-8 下架换 opus-5）：已下架档位归一为 NULL=跟随全局默认。
  // 不迁移的话旧覆写会继续跑下架模型，且设置页加载旧值后保存被 http 白名单 400 拒。
  // 幂等 UPDATE，每次启动都跑；白名单收敛在 models.ts。
  try {
    // 出厂换代表 `RETIRED_MODEL_IDS`（2026-09-02 fable-5 → fable-5-1 起；2026-11-10 起 fable-5 / fable-5-1 都直指 fable-5-2）：
    // 钉旧 id 的项目行 / 席位行**原地跟随**后继。必须排在下面的通配 NULL 之前 —— 否则换代那一刻旧 id 出白名单，
    // 钉着它的项目会被抹回全局默认。Space 覆写名单里的旧 id 由 model-config.ts 读盘时跟随，所以这里不用再看活目录。
    // 按角色判：这一列所属角色在活目录上的名单（`modelsFor(role)`）列着这个 id 就不跟随（自建端点可以用一个已退役的出厂 id 当自己的
    // model 名，收自建 model 的角色留着它）；角色不收它（Assistant、Claude / Codex 子代理下限）⇒ 照样跟到后继
    const columns: [string, string, ModelRole][] = [
      ["projects_meta", "model", "dev"], ["projects_meta", "chat_model", "chat"], ["projects_meta", "design_model", "design"], ["projects_meta", "review_model", "review"],
      ["projects_meta", "subagent_claude_model", "subagentClaude"], ["projects_meta", "subagent_codex_model", "subagentCodex"], ["staffs", "model", "staff"],
    ];
    for (const [table, col, role] of columns) {
      const keep = modelWhitelist(role);
      for (const [retired, successor] of Object.entries(RETIRED_MODEL_IDS)) {
        if (!keep.has(retired)) db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`).run(successor, retired);
      }
    }
    // 2026-09-22 · 白名单取**活目录**（出厂 ⊕ Space model configuration）：studio.ts 在 openDb 之前 initModelConfig ——
    // 否则每次启动都会把钉着自建模型 / 管理员新增档位的项目覆写抹回默认。
    const DEV_MODEL_WHITELIST = modelWhitelist("dev");
    const CHAT_MODEL_WHITELIST = modelWhitelist("chat");
    const DESIGN_MODEL_WHITELIST = modelWhitelist("design");
    const REVIEW_MODEL_WHITELIST = modelWhitelist("review");
    const STAFF_MODEL_WHITELIST = modelWhitelist("staff");
    const devHoles = [...DEV_MODEL_WHITELIST].map(() => "?").join(",");
    const chatHoles = [...CHAT_MODEL_WHITELIST].map(() => "?").join(",");
    db.prepare(`UPDATE projects_meta SET model = NULL WHERE model IS NOT NULL AND model NOT IN (${devHoles})`).run(...DEV_MODEL_WHITELIST);
    db.prepare(`UPDATE projects_meta SET chat_model = NULL WHERE chat_model IS NOT NULL AND chat_model NOT IN (${chatHoles})`).run(...CHAT_MODEL_WHITELIST);
    const designHoles = [...DESIGN_MODEL_WHITELIST].map(() => "?").join(",");
    db.prepare(`UPDATE projects_meta SET design_model = NULL WHERE design_model IS NOT NULL AND design_model NOT IN (${designHoles})`).run(...DESIGN_MODEL_WHITELIST);
    const reviewHoles = [...REVIEW_MODEL_WHITELIST].map(() => "?").join(",");
    db.prepare(`UPDATE projects_meta SET review_model = NULL WHERE review_model IS NOT NULL AND review_model NOT IN (${reviewHoles})`).run(...REVIEW_MODEL_WHITELIST);
    // 2026-09-09 audit#4 [0]：席位阵容摘掉 Codex 档（席位这条链没有 provider 分流，选了必失败）。
    // 存量钉着出名单 id 的席位行归一为 ''（= 跟随实例默认，与 staffs.model 的空值语义一致）——
    // 不迁的话那些席位会继续每轮失败，编辑器又只显示第一档、保存时被白名单 400 拒。
    const staffHoles = [...STAFF_MODEL_WHITELIST].map(() => "?").join(",");
    db.prepare(`UPDATE staffs SET model = '' WHERE model <> '' AND model NOT IN (${staffHoles})`).run(...STAFF_MODEL_WHITELIST);
  } catch {
    /* 全新库静默 */
  }
  // 迁移（R8-D2）：auth_tokens 只存会话票的哈希（`sessionTokenKey`）。存量明文行原地换成哈希（不同明文的哈希不同 ⇒
  // PRIMARY KEY 不冲突）；幂等，已带前缀的行不动。
  // T298 · 没有配对码登录（没有铸码方，也没有认领口）⇒ 存量 pair_codes 表整表删（更老的表在 token 列放明文票）。
  {
    const rawRows = db.prepare("SELECT token FROM auth_tokens WHERE token NOT LIKE 'sha256:%'").all() as Array<{ token: string }>;
    if (rawRows.length > 0) {
      const rekey = db.prepare("UPDATE auth_tokens SET token = ? WHERE token = ?");
      db.transaction(() => {
        for (const r of rawRows) rekey.run(sessionTokenKey(r.token), r.token);
      })();
    }
    db.exec("DROP TABLE IF EXISTS pair_codes");
  }

/** cron_jobs 的行形态（schedule 以 JSON 文本存；坏行按"停用"处理而不是让整表读崩）。 */
interface CronRow {
  id: string;
  project_id: string;
  title: string;
  prompt: string;
  schedule: string;
  enabled: number;
  created_by: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  last_run_at: number | null;
  next_run_at: number;
  action: string | null;
  note: string | null;
}

function toCronJob(r: CronRow): CronJob {
  // schedule 解析失败时**退化成停用的每天 09:00** 而不是抛：一条坏行不该让整个项目的
  // 定时列表读不出来；停用保证它绝不会在用户没同意的时刻真跑起来。
  let schedule = normalizeCronSchedule(safeParse(r.schedule));
  const broken = schedule === null;
  if (!schedule) schedule = { kind: "daily", hour: 9, minute: 0 };
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    prompt: r.prompt,
    schedule,
    enabled: !broken && r.enabled === 1,
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.last_run_at ? { lastRunAt: r.last_run_at } : {}),
    ...(r.note ? { note: r.note } : {}),
    nextRunAt: r.next_run_at,
    // 只认已知的动作名：库里出现别的值时**当作没有动作**（退回发提示词），
    // 而不是把一个不认识的字符串交给执行通道。
    ...(r.action === "backup" || r.action === "code-stats" ? { action: r.action as CronAction } : {}),
  };
}


const stmts = {
    userById: db.prepare("SELECT * FROM users WHERE id = ?"),
    userByEmail: db.prepare("SELECT * FROM users WHERE lower(email) = lower(?)"),
    userByGoogleSub: db.prepare("SELECT * FROM users WHERE google_sub = ?"),
    userCount: db.prepare("SELECT COUNT(*) AS c FROM users"),
    userInsert: db.prepare(
      "INSERT INTO users (id, google_sub, email, name, avatar_url, role, created_at) VALUES (@id, @googleSub, @email, @name, @avatarUrl, @role, @createdAt)",
    ),
    userBindGoogle: db.prepare("UPDATE users SET avatar_url = COALESCE(?, avatar_url), google_sub = ?, name = ? WHERE id = ?"),
    usersAll: db.prepare("SELECT * FROM users ORDER BY created_at ASC"),

    tokenInsert: db.prepare("INSERT INTO auth_tokens (token, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)"),
    tokenGet: db.prepare("SELECT * FROM auth_tokens WHERE token = ?"),
    tokenTouch: db.prepare("UPDATE auth_tokens SET last_seen_at = ? WHERE token = ?"),
    tokenDelete: db.prepare("DELETE FROM auth_tokens WHERE token = ?"),

    inviteInsert: db.prepare("INSERT INTO invites (id, email, invited_by, created_at, team_id) VALUES (?, ?, ?, ?, ?)"),
    invitesUnclaimedByEmail: db.prepare("SELECT * FROM invites WHERE lower(email) = lower(?) AND claimed_at IS NULL"),
    inviteClaim: db.prepare("UPDATE invites SET claimed_at = ? WHERE id = ?"),
    invitesAll: db.prepare("SELECT i.*, u.name AS inviter_name FROM invites i LEFT JOIN users u ON u.id = i.invited_by ORDER BY i.created_at DESC"),
    inviteDelete: db.prepare("DELETE FROM invites WHERE id = ?"),
    invitesDeleteByTeam: db.prepare("DELETE FROM invites WHERE team_id = ?"),
    inviteById: db.prepare("SELECT id, email, team_id, claimed_at, expires_at FROM invites WHERE id = ?"),
    inviteByTokenHash: db.prepare("SELECT id, email, team_id, claimed_at, expires_at FROM invites WHERE token_hash = ?"),
    inviteSetToken: db.prepare("UPDATE invites SET token_hash = ?, expires_at = ? WHERE id = ?"),

    credentialUpsert: db.prepare(
      "INSERT INTO user_credentials (user_id, hash, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at",
    ),
    credentialGet: db.prepare("SELECT hash FROM user_credentials WHERE user_id = ?"),
    credentialDelete: db.prepare("DELETE FROM user_credentials WHERE user_id = ?"),
    passwordResetUpsert: db.prepare(PASSWORD_RESET_UPSERT_SQL),
    passwordResetByHash: db.prepare("SELECT user_id, expires_at FROM password_resets WHERE token_hash = ?"),
    passwordResetDelete: db.prepare("DELETE FROM password_resets WHERE user_id = ?"),
    passwordResetConsume: db.prepare("DELETE FROM password_resets WHERE user_id = ? AND token_hash = ?"),

    teamInsert: db.prepare("INSERT INTO teams (id, name, is_admin, created_at) VALUES (?, ?, ?, ?)"),
    teamGet: db.prepare("SELECT * FROM teams WHERE id = ?"),
    teamsAll: db.prepare("SELECT * FROM teams ORDER BY is_admin DESC, created_at ASC"),
    teamRename: db.prepare("UPDATE teams SET name = ? WHERE id = ? AND is_admin = 0"),
    teamDelete: db.prepare("DELETE FROM teams WHERE id = ? AND is_admin = 0"),
    teamMemberAdd: db.prepare("INSERT OR IGNORE INTO team_members (team_id, user_id) VALUES (?, ?)"),
    teamMemberDel: db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?"),
    teamMembersOf: db.prepare("SELECT u.* FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ? ORDER BY u.created_at ASC"),
    teamsOfUser: db.prepare("SELECT t.* FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.user_id = ? ORDER BY t.is_admin DESC, t.created_at ASC"),
    userIsAdminMember: db.prepare("SELECT 1 AS ok FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.user_id = ? AND t.is_admin = 1 LIMIT 1"),
    teamProjectsSet: db.prepare("INSERT OR IGNORE INTO team_projects (team_id, project_id) VALUES (?, ?)"),
    teamProjectsClear: db.prepare("DELETE FROM team_projects WHERE team_id = ?"),
    teamProjectsClearProject: db.prepare("DELETE FROM team_projects WHERE project_id = ?"),
    teamProjectsOf: db.prepare("SELECT project_id FROM team_projects WHERE team_id = ?"),
    staffInsert: db.prepare(
      "INSERT INTO staffs (id, name, prompt, model, cron, visibility_mode, budget_tokens, quiet_rules, enabled, created_by, created_at, updated_at, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    // 八调五批起 Aide 可自建多只：取**最老**的一只（= 自动建的默认席）——无排序的 LIMIT 1
    // 会让 ensureAide 的幂等判据与旧默认名迁移挑到任意一行（audit#1 minor）。
    staffAideOf: db.prepare("SELECT * FROM staffs WHERE owner_user_id = ? ORDER BY created_at ASC, id ASC LIMIT 1"),
    staffsWithRole: db.prepare("SELECT id, owner_user_id FROM staffs WHERE role IN ('mail', 'iphone') ORDER BY created_at ASC, id ASC"),
    staffsOfOwner: db.prepare("SELECT * FROM staffs WHERE owner_user_id = ? ORDER BY created_at ASC, id ASC"),
    staffGet: db.prepare("SELECT * FROM staffs WHERE id = ?"),
    staffAll: db.prepare("SELECT * FROM staffs ORDER BY created_at ASC"),
    staffUpdate: db.prepare(
      "UPDATE staffs SET name = ?, prompt = ?, model = ?, cron = ?, visibility_mode = ?, budget_tokens = ?, quiet_rules = ?, enabled = ?, updated_at = ? WHERE id = ?",
    ),
    /** 头像单独一条 UPDATE：`staffUpdate` 是位置参数、setStaffVisibility 也在用它，不往里加列。 */
    staffAvatarSet: db.prepare("UPDATE staffs SET avatar = ?, updated_at = ? WHERE id = ?"),
    staffDelete: db.prepare("DELETE FROM staffs WHERE id = ?"),
    // 2026-11-09 Ethan · 带置顶时刻；OR IGNORE = 已置顶的再置顶不改时刻
    staffPinSet: db.prepare("INSERT OR IGNORE INTO staff_pins (user_id, staff_id, pinned_at) VALUES (?, ?, ?)"),
    staffPinDel: db.prepare("DELETE FROM staff_pins WHERE user_id = ? AND staff_id = ?"),
    staffPinsOf: db.prepare("SELECT staff_id, pinned_at FROM staff_pins WHERE user_id = ?"),
    staffPinsClear: db.prepare("DELETE FROM staff_pins WHERE staff_id = ?"),
    staffMuteSet: db.prepare("INSERT OR IGNORE INTO staff_mutes (user_id, staff_id) VALUES (?, ?)"),
    staffMuteDel: db.prepare("DELETE FROM staff_mutes WHERE user_id = ? AND staff_id = ?"),
    staffMutesOf: db.prepare("SELECT staff_id FROM staff_mutes WHERE user_id = ?"),
    mutedUserIdsForStaff: db.prepare("SELECT user_id FROM staff_mutes WHERE staff_id = ?"),
    staffMutesClear: db.prepare("DELETE FROM staff_mutes WHERE staff_id = ?"),
    // 2026-09-11（直改⑳）· 共享 team 名单 + 改名单时只碰 updated_at（席位流指纹含它 ⇒ 下一轮重建 settings / 提示词）
    staffTeamsOf: db.prepare("SELECT team_id FROM staff_teams WHERE staff_id = ? ORDER BY rowid ASC"),
    staffTeamsClear: db.prepare("DELETE FROM staff_teams WHERE staff_id = ?"),
    staffTeamsSet: db.prepare("INSERT OR IGNORE INTO staff_teams (staff_id, team_id) VALUES (?, ?)"),
    staffTeamsClearTeam: db.prepare("DELETE FROM staff_teams WHERE team_id = ?"),
    staffTouch: db.prepare("UPDATE staffs SET updated_at = ? WHERE id = ?"),
    staffEverSharedSet: db.prepare("UPDATE staffs SET ever_shared = 1 WHERE id = ?"),
    // 补记「共享过」：此刻有共享名单的；私人的、但房间里有主人以外的人写过的消息的（作者不是 AI / 系统 / 席位）
    staffEverSharedBackfill: db.prepare(
      `UPDATE staffs SET ever_shared = 1
       WHERE ever_shared = 0 AND (
         EXISTS (SELECT 1 FROM staff_teams st WHERE st.staff_id = staffs.id)
         OR (owner_user_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM messages m
           WHERE m.project_id = 'staff:' || staffs.id
             AND m.author_id <> staffs.owner_user_id
             AND m.author_id NOT LIKE 'staff:%'
             AND m.author_id NOT IN (${[...NON_HUMAN_CHAT_AUTHORS].map(() => "?").join(", ")})))
       )`,
    ),
    staffVisClear: db.prepare("DELETE FROM staff_project_visibility WHERE staff_id = ?"),
    staffVisSet: db.prepare("INSERT OR IGNORE INTO staff_project_visibility (staff_id, project_id) VALUES (?, ?)"),
    staffVisOf: db.prepare("SELECT project_id FROM staff_project_visibility WHERE staff_id = ?"),
    staffVisClearProject: db.prepare("DELETE FROM staff_project_visibility WHERE project_id = ?"),
    staffLinkSet: db.prepare("INSERT OR IGNORE INTO staff_projects (staff_id, project_id, created_at) VALUES (?, ?, ?)"),
    staffLinkClear: db.prepare("DELETE FROM staff_projects WHERE staff_id = ?"),
    staffLinkClearProject: db.prepare("DELETE FROM staff_projects WHERE project_id = ?"),
    staffLinksOf: db.prepare("SELECT project_id FROM staff_projects WHERE staff_id = ?"),
    projectIdsForUser: db.prepare(
      "SELECT DISTINCT tp.project_id FROM team_members tm JOIN team_projects tp ON tp.team_id = tm.team_id WHERE tm.user_id = ?",
    ),
    teamIdsForProject: db.prepare("SELECT team_id FROM team_projects WHERE project_id = ?"),
    // 2026-09-17 · 共享域（domains / domain_projects）
    domainInsert: db.prepare("INSERT INTO domains (id, name, cross_read, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"),
    domainGet: db.prepare("SELECT * FROM domains WHERE id = ?"),
    domainsAll: db.prepare("SELECT * FROM domains ORDER BY created_at ASC, id ASC"),
    domainUpdate: db.prepare("UPDATE domains SET name = ?, cross_read = ?, updated_at = ? WHERE id = ?"),
    domainDelete: db.prepare("DELETE FROM domains WHERE id = ?"),
    domainProjectAdd: db.prepare("INSERT OR IGNORE INTO domain_projects (domain_id, project_id, added_at) VALUES (?, ?, ?)"),
    domainProjectDel: db.prepare("DELETE FROM domain_projects WHERE domain_id = ? AND project_id = ?"),
    domainProjectsClear: db.prepare("DELETE FROM domain_projects WHERE domain_id = ?"),
    domainProjectsClearProject: db.prepare("DELETE FROM domain_projects WHERE project_id = ?"),
    domainProjectsOf: db.prepare("SELECT project_id FROM domain_projects WHERE domain_id = ? ORDER BY added_at ASC, project_id ASC"),
    domainsOfProject: db.prepare(
      "SELECT d.* FROM domain_projects dp JOIN domains d ON d.id = dp.domain_id WHERE dp.project_id = ? ORDER BY d.created_at ASC, d.id ASC",
    ),
    projectPinsForUser: db.prepare("SELECT project_id FROM project_pins WHERE user_id = ?"),
    projectPinSet: db.prepare(
      "INSERT INTO project_pins (user_id, project_id, pinned_at) VALUES (?, ?, ?) ON CONFLICT(user_id, project_id) DO UPDATE SET pinned_at = excluded.pinned_at",
    ),
    projectPinClear: db.prepare("DELETE FROM project_pins WHERE user_id = ? AND project_id = ?"),
    projectPinsClearProject: db.prepare("DELETE FROM project_pins WHERE project_id = ?"),
    projectMutesForUser: db.prepare("SELECT project_id FROM project_mutes WHERE user_id = ?"),
    projectMuteSet: db.prepare(
      "INSERT INTO project_mutes (user_id, project_id, muted_at) VALUES (?, ?, ?) ON CONFLICT(user_id, project_id) DO UPDATE SET muted_at = excluded.muted_at",
    ),
    projectMuteClear: db.prepare("DELETE FROM project_mutes WHERE user_id = ? AND project_id = ?"),
    projectMutesClearProject: db.prepare("DELETE FROM project_mutes WHERE project_id = ?"),
    projectRemarksClearProject: db.prepare("DELETE FROM project_remarks WHERE project_id = ?"),
    mutedUserIdsForProject: db.prepare("SELECT user_id FROM project_mutes WHERE project_id = ?"),
    teamMembersCleanupUser: db.prepare("DELETE FROM team_members WHERE user_id = ?"),
    // 项目可见用户（开放团队成员 ∪ admin 组成员）。**这是「谁看得见」，不是「推给谁」**——
    // 推送收件人走 pushTargetsForProject（再减去静音者）；这里还兼作 @ 名字解析的数据源，
    // 在此过滤静音会让被静音的人无法被 @ 出来。
    usersForProject: db.prepare(
      `SELECT DISTINCT u.* FROM users u WHERE u.id IN (
         SELECT tm.user_id FROM team_members tm JOIN team_projects tp ON tp.team_id = tm.team_id WHERE tp.project_id = ?
         UNION
         SELECT tm.user_id FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE t.is_admin = 1
       )`,
    ),
    deviceUpsert: db.prepare(
      `INSERT INTO device_tokens (token, user_id, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform, last_seen_at = excluded.last_seen_at`,
    ),
    devicesByUser: db.prepare("SELECT token FROM device_tokens WHERE user_id = ?"),
    // 2026-10-23 · Notify 同步：整份登记簿（notify-sync.ts）
    devicesAll: db.prepare("SELECT token, user_id, platform FROM device_tokens ORDER BY last_seen_at DESC"),
    webPushAllByUser: db.prepare("SELECT endpoint, user_id, p256dh, auth FROM web_push_subs ORDER BY last_seen_at DESC"),
    // 5-2 · 每人只留最近用的 N 个 token（按 last_seen_at 降序），更旧的删掉 —— 挡无界登记。
    devicePruneForUser: db.prepare(
      `DELETE FROM device_tokens WHERE user_id = ? AND token NOT IN (
         SELECT token FROM device_tokens WHERE user_id = ? ORDER BY last_seen_at DESC, token DESC LIMIT ?
       )`,
    ),
    deviceDelete: db.prepare("DELETE FROM device_tokens WHERE token = ?"),
    deviceDeleteForUser: db.prepare("DELETE FROM device_tokens WHERE token = ? AND user_id = ?"),

    webPushUpsert: db.prepare(
      `INSERT INTO web_push_subs (endpoint, user_id, p256dh, auth, created_at, last_seen_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, last_seen_at = excluded.last_seen_at, site = excluded.site`,
    ),
    webPushByEndpoint: db.prepare("SELECT user_id, p256dh, auth FROM web_push_subs WHERE endpoint = ?"),
    webPushByUser: db.prepare("SELECT endpoint, p256dh, auth FROM web_push_subs WHERE user_id = ?"),
    webPushSitesByUser: db.prepare("SELECT endpoint, site FROM web_push_subs WHERE user_id = ?"),
    webPushDelete: db.prepare("DELETE FROM web_push_subs WHERE endpoint = ?"),
    webPushDeleteForUser: db.prepare("DELETE FROM web_push_subs WHERE endpoint = ? AND user_id = ?"),
    // T126 · 只留一条：本人其余浏览器订阅全清（endpoint 是 PK，`<>` 天然精确）
    webPushDeleteOthers: db.prepare("DELETE FROM web_push_subs WHERE user_id = ? AND endpoint <> ?"),
    // 四调 · 站点级自动清理：删同人**其他站点**的订阅（site 不同或存量 NULL），
    // 同站点的其他设备/浏览器保留——与上面那条"全清"是两个不同的收窄面
    webPushDeleteOtherSites: db.prepare("DELETE FROM web_push_subs WHERE user_id = ? AND endpoint <> ? AND (site IS NULL OR site <> ?)"),


    projMetaGet: db.prepare("SELECT * FROM projects_meta WHERE id = ?"),
    projTouchChatReply: db.prepare(
      "INSERT INTO projects_meta (id, last_chat_reply_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET last_chat_reply_at = excluded.last_chat_reply_at",
    ),
    projTouch: db.prepare(
      "INSERT INTO projects_meta (id, last_active_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET last_active_at = excluded.last_active_at",
    ),
    // 2026-09-20 Ethan（直改）· 清空对话把「最近一条回复」时刻一并抹掉（audit 7d513959 #1）。
    // 不能复用 projTouchChatReply —— 它只会写 Date.now()；这里要的是回到「从未回复」。
    projClearChatReply: db.prepare("UPDATE projects_meta SET last_chat_reply_at = NULL WHERE id = ?"),
    // 显式写 model/effort/chat_model/design_model（含 NULL = 跟随全局默认）；不能走 COALESCE upsert，否则清不掉
    projSetSettings: db.prepare(
      "INSERT INTO projects_meta (id, model, effort, chat_model, design_model, design_effort, chat_effort, review_model, review_effort, subagent_claude_model, subagent_codex_model) VALUES (@id, @model, @effort, @chatModel, @designModel, @designEffort, @chatEffort, @reviewModel, @reviewEffort, @subagentClaudeModel, @subagentCodexModel) ON CONFLICT(id) DO UPDATE SET model = excluded.model, effort = excluded.effort, chat_model = excluded.chat_model, design_model = excluded.design_model, design_effort = excluded.design_effort, chat_effort = excluded.chat_effort, review_model = excluded.review_model, review_effort = excluded.review_effort, subagent_claude_model = excluded.subagent_claude_model, subagent_codex_model = excluded.subagent_codex_model",
    ),
    projMetaDelete: db.prepare("DELETE FROM projects_meta WHERE id = ?"),

    msgInsert: db.prepare(
      "INSERT INTO messages (id, project_id, room, author_id, author_name, kind, text, meta, turn_id, created_at) VALUES (@id, @projectId, @room, @authorId, @authorName, @kind, @text, @meta, @turnId, @createdAt)",
    ),
    msgDeleteProject: db.prepare("DELETE FROM messages WHERE project_id = ?"),
    msgTail: db.prepare(
      "SELECT * FROM (SELECT * FROM messages WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY created_at ASC, id ASC",
    ),
    // 多标签页翻页收窄（audit#1 major）：按页取尾窗/游标前——ifnull 兜历史 NULL 行（与默认页同义）
    msgTailRoom: db.prepare(
      "SELECT * FROM (SELECT * FROM messages WHERE project_id = ? AND ifnull(room, 'chat') = ? ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY created_at ASC, id ASC",
    ),
    msgById: db.prepare("SELECT * FROM messages WHERE id = ?"),
    msgByTurn: db.prepare(
      "SELECT * FROM messages WHERE project_id = ? AND turn_id = ? ORDER BY created_at ASC, id ASC",
    ),
    msgSetMeta: db.prepare("UPDATE messages SET meta = ? WHERE id = ?"),
    /** B16：一轮回复只占**一条**消息，随轮增长 —— 首次插入、之后原地更新正文与 parts。
     *  `created_at` / `kind` / 作者**故意不进 DO UPDATE**：它在时间线上的位置由第一次
     *  落库定死，随轮长大不该往下跳（跳了就成了"每次都是新消息"，等于没合并）。 */
    msgUpsert: db.prepare(
      "INSERT INTO messages (id, project_id, room, author_id, author_name, kind, text, meta, turn_id, created_at) " +
        "VALUES (@id, @projectId, @room, @authorId, @authorName, @kind, @text, @meta, @turnId, @createdAt) " +
        "ON CONFLICT(id) DO UPDATE SET text = excluded.text, meta = excluded.meta",
    ),
    msgBefore: db.prepare(
      `SELECT * FROM (
         SELECT * FROM messages WHERE project_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?
       ) ORDER BY created_at ASC, id ASC`,
    ),
    msgBeforeRoom: db.prepare(
      `SELECT * FROM (
         SELECT * FROM messages WHERE project_id = ? AND ifnull(room, 'chat') = ? AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?
       ) ORDER BY created_at ASC, id ASC`,
    ),
    // 2026-11-09 Ethan · Assistant 全历史搜索的上下文窗口：只取主对话房（chat）的文本消息，锚点两侧各一条；
    // 次序与 msgBefore 同一枚 (created_at, id)。Before = 由近到远，After = 由旧到新（调用方自己摆成升序）
    msgChatTextBefore: db.prepare(
      "SELECT * FROM messages WHERE project_id = ? AND ifnull(room, 'chat') = 'chat' AND kind = 'text' AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?",
    ),
    msgChatTextAfter: db.prepare(
      "SELECT * FROM messages WHERE project_id = ? AND ifnull(room, 'chat') = 'chat' AND kind = 'text' AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at ASC, id ASC LIMIT ?",
    ),
    // The assistant may never have run in an engine-owned room. Read only recovery texts on handoff.
    resumeTextsSince: db.prepare(
      `SELECT * FROM messages WHERE project_id = ? AND created_at >= ? AND kind = 'text'
       AND json_type(CASE WHEN json_valid(meta) THEN meta END, '$.restartResume') = 'true'
       ORDER BY created_at ASC, id ASC`,
    ),
    msgSince: db.prepare("SELECT * FROM messages WHERE project_id = ? AND created_at >= ? ORDER BY created_at ASC, id ASC"),
    userAvatars: db.prepare("SELECT id, avatar_url FROM users WHERE avatar_url IS NOT NULL"),

    queueByProject: db.prepare("SELECT * FROM queue_items WHERE project_id = ? ORDER BY order_idx ASC, created_at ASC"),
    queuePendingCounts: db.prepare("SELECT project_id, type, COUNT(*) AS n FROM queue_items WHERE status = 'pending' GROUP BY project_id, type"),
    queueFiledBy: db.prepare("SELECT * FROM queue_items WHERE created_by = ? ORDER BY updated_at DESC LIMIT ?"),
    cronByProject: db.prepare("SELECT * FROM cron_jobs WHERE project_id = ? ORDER BY created_at ASC"),
    meetingUpsert: db.prepare(
      `INSERT INTO meeting_sessions (id, project_id, attachment_path, attachment_name, duration_ms, submitter_id, submitter_name, lang, stage, dialogue, minutes, items, error, room, opened_with, created_at, updated_at)
       VALUES (@id, @projectId, @attachmentId, @attachmentName, @durationMs, @submitterId, @submitterName, @lang, @stage, @dialogue, @minutes, @items, @error, @room, @openedWith, @createdAt, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET stage = excluded.stage, dialogue = excluded.dialogue,
         minutes = excluded.minutes, items = excluded.items, error = excluded.error, room = excluded.room, opened_with = excluded.opened_with, updated_at = excluded.updated_at`,
    ),
    meetingGet: db.prepare("SELECT * FROM meeting_sessions WHERE id = ?"),
    meetingFailed: db.prepare("SELECT * FROM meeting_sessions WHERE stage = 'failed' ORDER BY created_at ASC"),
    meetingDelete: db.prepare("DELETE FROM meeting_sessions WHERE id = ?"),
    meetingDeleteProject: db.prepare("DELETE FROM meeting_sessions WHERE project_id = ?"),

    // ── voice_prints（T39 声纹）───────────────────────────────────────────
    vpInsert: db.prepare(
      `INSERT INTO voice_prints (id, team_id, name, user_id, audio_path, duration_ms, created_at, last_used_at)
       VALUES (@id, @teamId, @name, @userId, @audioPath, @durationMs, @createdAt, NULL)`,
    ),
    vpByTeam: db.prepare("SELECT * FROM voice_prints WHERE team_id = ? ORDER BY created_at ASC"),
    vpOfMember: db.prepare("SELECT * FROM voice_prints WHERE team_id = ? AND user_id = ?"),
    vpGet: db.prepare("SELECT * FROM voice_prints WHERE id = ?"),
    vpDelete: db.prepare("DELETE FROM voice_prints WHERE id = ?"),
    vpDeleteTeam: db.prepare("DELETE FROM voice_prints WHERE team_id = ?"),
    vpDeleteMember: db.prepare("DELETE FROM voice_prints WHERE team_id = ? AND user_id = ?"),
    vpTouchUsed: db.prepare("UPDATE voice_prints SET last_used_at = ? WHERE id = ?"),
    // 这里曾有一条 `vpUnbindUser`（"成员被删就解绑"），**定义了却一次都没调用**（review #2）。
    // 现在也**永远不会有解绑**：声纹是成员属性，`user_id` 必填 —— 置空这条记录就没有意义了。
    // 成员被移出 team 时走的是 `vpDeleteMember`（连行带盘上音频整个删掉，Ethan 拍板 A 案），
    // 不是解绑。`toVoicePrint` 仍按 `user_id` 实时解析显示名，账号没了就退回入库时那份快照。
    cronGet: db.prepare("SELECT * FROM cron_jobs WHERE id = ?"),
    cronAll: db.prepare("SELECT * FROM cron_jobs"),
    cronDue: db.prepare("SELECT * FROM cron_jobs WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC"),
    cronCount: db.prepare("SELECT COUNT(*) AS n FROM cron_jobs WHERE project_id = ?"),
    cronInsert: db.prepare(
      `INSERT INTO cron_jobs (id, project_id, title, prompt, schedule, enabled, created_by, created_by_name, created_at, updated_at, last_run_at, next_run_at, action, note)
       VALUES (@id, @projectId, @title, @prompt, @schedule, @enabled, @createdBy, @createdByName, @createdAt, @updatedAt, @lastRunAt, @nextRunAt, @action, @note)`,
    ),
    // created_by / created_by_name **也在更新列里**：改了内容要转移作者（到点那条消息以它的
    // 名义发出）。漏掉这两列的话，作者转移在内存里算对了、落库时被静默丢弃（实测踩过）。
    cronUpdate: db.prepare(
      `UPDATE cron_jobs SET title = @title, prompt = @prompt, schedule = @schedule, enabled = @enabled,
       created_by = @createdBy, created_by_name = @createdByName,
       updated_at = @updatedAt, last_run_at = @lastRunAt, next_run_at = @nextRunAt, action = @action, note = @note WHERE id = @id`,
    ),
    cronDelete: db.prepare("DELETE FROM cron_jobs WHERE id = ?"),
    cronAuthoredBy: db.prepare("SELECT authored_by FROM cron_jobs WHERE id = ?"),
    cronSetAuthoredBy: db.prepare("UPDATE cron_jobs SET authored_by = ? WHERE id = ?"),
    queueAuthoredBy: db.prepare("SELECT authored_by FROM queue_items WHERE id = ?"),
    queueSetAuthoredBy: db.prepare("UPDATE queue_items SET authored_by = ? WHERE id = ?"),
    cronDeleteProject: db.prepare("DELETE FROM cron_jobs WHERE project_id = ?"),
    queueGet: db.prepare("SELECT * FROM queue_items WHERE id = ?"),
    queueInsert: db.prepare(
      `INSERT INTO queue_items (id, project_id, type, title, detail, status, order_idx, created_by, created_by_name, submitter_id, created_at, updated_at, run_log, external_key, source)
       VALUES (@id, @projectId, @type, @title, @detail, @status, @orderIdx, @createdBy, @createdByName, @submitterId, @createdAt, @updatedAt, '[]', @externalKey, @source)`,
    ),
    queueByExternalKey: db.prepare("SELECT * FROM queue_items WHERE project_id = ? AND external_key = ? LIMIT 1"),
    queueMinOrder: db.prepare("SELECT COALESCE(MIN(order_idx), 0) AS m FROM queue_items WHERE project_id = ?"),
    queueAnomalyInsert: db.prepare(
      `INSERT INTO queue_items (id, project_id, type, title, detail, status, order_idx, created_by, created_by_name, submitter_id, created_at, updated_at, run_log, anomaly_key)
       VALUES (@id, @projectId, 'bug', @title, @detail, 'pending', @orderIdx, 'anomaly-skill', 'GenkiAI · Anomaly Filer', NULL, @createdAt, @updatedAt, '[]', @anomalyKey)
       ON CONFLICT DO NOTHING`,
    ),
    queueLiveAnomaly: db.prepare(
      "SELECT * FROM queue_items WHERE project_id = ? AND anomaly_key = ? AND status <> 'archived' LIMIT 1",
    ),
    queueActiveAnomalies: db.prepare(
      "SELECT * FROM queue_items WHERE project_id = ? AND anomaly_key IS NOT NULL AND status <> 'archived' ORDER BY order_idx ASC, created_at ASC",
    ),
    queueUpdate: db.prepare(
      "UPDATE queue_items SET type=@type, title=@title, detail=@detail, status=@status, order_idx=@orderIdx, updated_at=@updatedAt, phase=@phase, resume_phase=@resumePhase, run_log=@runLog, error=@error WHERE id=@id",
    ),
    queueDelete: db.prepare("DELETE FROM queue_items WHERE id = ?"),
    queueDeleteProject: db.prepare("DELETE FROM queue_items WHERE project_id = ?"),
    notesByProject: db.prepare("SELECT * FROM project_notes WHERE project_id = ? ORDER BY created_at DESC"),
    noteCount: db.prepare("SELECT COUNT(*) AS n FROM project_notes WHERE project_id = ?"),
    noteInsert: db.prepare(
      "INSERT INTO project_notes (id, project_id, text, created_by, created_by_name, created_at, updated_by, updated_by_name, updated_at) VALUES (@id, @projectId, @text, @createdBy, @createdByName, @createdAt, @updatedBy, @updatedByName, @updatedAt)",
    ),
    noteUpdate: db.prepare("UPDATE project_notes SET text = @text, updated_by = @updatedBy, updated_by_name = @updatedByName, updated_at = @updatedAt WHERE id = @id"),
    noteGet: db.prepare("SELECT * FROM project_notes WHERE id = ?"),
    noteDelete: db.prepare("DELETE FROM project_notes WHERE id = ?"),
    notesDeleteProject: db.prepare("DELETE FROM project_notes WHERE project_id = ?"),
    queueMaxOrder: db.prepare("SELECT COALESCE(MAX(order_idx), 0) AS m FROM queue_items WHERE project_id = ?"),

    reqDeleteProject: db.prepare("DELETE FROM requirements WHERE project_id = ?"),

    libraryPolicyAll: db.prepare("SELECT kind, slug, tier, enabled FROM library_policy"),
    libraryPolicyGet: db.prepare("SELECT kind, slug, tier, enabled FROM library_policy WHERE kind = ? AND slug = ?"),
    libraryPolicyUpsert: db.prepare(
      "INSERT INTO library_policy (kind, slug, tier, enabled, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(kind, slug) DO UPDATE SET tier = excluded.tier, enabled = excluded.enabled, updated_at = excluded.updated_at",
    ),

    unitAll: db.prepare("SELECT num, kind, id, uid, created_at, deleted_at FROM unit_ids ORDER BY num ASC"),
    unitLive: db.prepare("SELECT num, kind, id, uid, created_at, deleted_at FROM unit_ids WHERE kind = ? AND id = ? AND deleted_at IS NULL"),
    unitMaxNum: db.prepare("SELECT COALESCE(MAX(num), 0) AS n FROM unit_ids"),
    unitInsert: db.prepare("INSERT INTO unit_ids (num, kind, id, uid, created_at) VALUES (?, ?, ?, ?, ?)"),
    unitRetire: db.prepare("UPDATE unit_ids SET deleted_at = ? WHERE num = ? AND deleted_at IS NULL"),
    // studio split 1-4 · 项目清单（ProjectRegistry 是唯一调用方）
    projectRowsAll: db.prepare("SELECT id, name, created_at, last_seen_at, state FROM projects ORDER BY created_at ASC, id ASC"),
    projectRowInsert: db.prepare("INSERT INTO projects (id, name, created_at, last_seen_at, state) VALUES (?, ?, ?, ?, ?)"),
    projectRowDelete: db.prepare("DELETE FROM projects WHERE id = ?"),
    projectRowState: db.prepare("UPDATE projects SET state = ?, last_seen_at = COALESCE(?, last_seen_at) WHERE id = ?"),
    // 决议 38 · root 通道放行 / 审计
    seatRootGrantInsert: db.prepare(
      "INSERT INTO seat_root_grants (id, project_id, kind, command_key, argv_preview, cwd, approved_by, approved_by_name, approved_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    seatRootGrantGet: db.prepare("SELECT * FROM seat_root_grants WHERE id = ?"),
    seatRootWindow: db.prepare(
      "SELECT * FROM seat_root_grants WHERE project_id = ? AND kind IN ('1h', '1d') AND revoked_at IS NULL AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
    ),
    seatRootOnce: db.prepare(
      "SELECT * FROM seat_root_grants WHERE project_id = ? AND kind = 'once' AND command_key = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY approved_at ASC LIMIT 1",
    ),
    seatRootConsume: db.prepare("UPDATE seat_root_grants SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL"),
    seatRootRevoke: db.prepare("UPDATE seat_root_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ?"),
    seatRootActive: db.prepare(
      "SELECT * FROM seat_root_grants WHERE project_id = ? AND revoked_at IS NULL AND expires_at > ? AND (kind <> 'once' OR used_at IS NULL) ORDER BY approved_at DESC",
    ),
    seatRootActiveAll: db.prepare(
      "SELECT * FROM seat_root_grants WHERE revoked_at IS NULL AND expires_at > ? AND (kind <> 'once' OR used_at IS NULL) ORDER BY approved_at DESC",
    ),
    seatRootAuditInsert: db.prepare(
      "INSERT INTO seat_root_audit (id, project_id, ts, seat, origin, actor_id, actor_name, argv_preview, cwd, target_user, wrapper, result, grant_id, decided_by, ask_id, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    seatRootAuditRecent: db.prepare("SELECT * FROM seat_root_audit WHERE project_id = ? ORDER BY ts DESC LIMIT ?"),
    seatRootAuditPurge: db.prepare("DELETE FROM seat_root_audit WHERE ts < ?"),
    seatRootGrantPurge: db.prepare("DELETE FROM seat_root_grants WHERE expires_at < ?"),
    seatRootGrantsDeleteProject: db.prepare("DELETE FROM seat_root_grants WHERE project_id = ?"),
    // W6 · token 台账
    tokenUsageAdd: db.prepare(
      "INSERT INTO token_usage (project_id, provider, channel, hour, input, output, turns, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(project_id, provider, channel, hour) DO UPDATE SET input = input + excluded.input, output = output + excluded.output, turns = turns + 1, updated_at = excluded.updated_at",
    ),
    // 读侧只看一条通道（Status 面板按当前计费模式问；撞限留痕只问 subscription）
    tokenUsageSince: db.prepare(
      "SELECT project_id, provider, SUM(input) AS input, SUM(output) AS output, SUM(turns) AS turns FROM token_usage WHERE hour >= ? AND channel = ? GROUP BY project_id, provider ORDER BY (SUM(input) + SUM(output)) DESC",
    ),
    tokenUsagePrune: db.prepare("DELETE FROM token_usage WHERE hour < ?"),
    tokenUsageDeleteProject: db.prepare("DELETE FROM token_usage WHERE project_id = ?"),

    // 2026-10-10 · Assistant 邮箱
    mailboxOf: db.prepare("SELECT * FROM member_mailboxes WHERE user_id = ?"),
    mailboxByAddress: db.prepare("SELECT * FROM member_mailboxes WHERE address = ?"),
    mailboxAll: db.prepare("SELECT * FROM member_mailboxes ORDER BY created_at ASC"),
    mailboxActiveCount: db.prepare("SELECT COUNT(*) AS n FROM member_mailboxes WHERE status = 'active'"),
    mailboxInsertPending: db.prepare("INSERT INTO member_mailboxes (user_id, local, address, status, activated_at, rule_id, created_at, instance) VALUES (?, ?, ?, 'pending', NULL, NULL, ?, ?)"),
    mailboxActivate: db.prepare("UPDATE member_mailboxes SET status = 'active', activated_at = ?, rule_id = ?, address = ? WHERE user_id = ? AND status = 'pending'"),
    mailboxDelete: db.prepare("DELETE FROM member_mailboxes WHERE user_id = ?"),
    mailInsert: db.prepare(
      "INSERT INTO mail_messages (id, user_id, dir, from_addr, to_addr, subject, snippet, date, raw_path, raw_bytes, read_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    mailGet: db.prepare("SELECT * FROM mail_messages WHERE user_id = ? AND id = ?"),
    // 按到达时间（created_at）排：信头 Date 由发件方写、可以造假（未来日期会把一封信钉在最上面，验证码流程看的是「最新到的」）
    mailList: db.prepare("SELECT * FROM mail_messages WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?"),
    mailListUnread: db.prepare("SELECT * FROM mail_messages WHERE user_id = ? AND dir = 'in' AND read_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?"),
    /** 成员翻页（键集）：比游标那封更早的，次序与 mailList 相同（created_at DESC, id DESC） */
    mailListBefore: db.prepare("SELECT * FROM mail_messages WHERE user_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?"),
    mailMarkRead: db.prepare("UPDATE mail_messages SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL"),
    mailUnreadCount: db.prepare("SELECT COUNT(*) AS n FROM mail_messages WHERE user_id = ? AND dir = 'in' AND read_at IS NULL"),
    mailAllOf: db.prepare("SELECT * FROM mail_messages WHERE user_id = ?"),
    mailDeleteAllOf: db.prepare("DELETE FROM mail_messages WHERE user_id = ?"),
    mailDeleteOne: db.prepare("DELETE FROM mail_messages WHERE id = ?"),
    /** 保留期外（created_at 早于界）的行；与「超出每邮箱条数」那份一起交给 mail 服务删原文再删行 */
    mailOlderThan: db.prepare("SELECT * FROM mail_messages WHERE created_at < ?"),
    mailUsersOverCap: db.prepare("SELECT user_id FROM mail_messages GROUP BY user_id HAVING COUNT(*) > ?"),
    /** 某人最新 cap 封之外的全部（按到达时间 created_at；不看可造假的信头 Date） */
    mailBeyondCap: db.prepare("SELECT * FROM mail_messages WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?"),

    // 1-3 · 接入端会话落账
    seatSessionInsert: db.prepare(
      "INSERT OR REPLACE INTO seat_sessions (ch, machine_id, kind, project_id, turn_id, turn_off, started_at, seen_out, seen_err, tag, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    seatSessionCheckpoint: db.prepare("UPDATE seat_sessions SET seen_out = ?, seen_err = ?, turn_id = ?, turn_off = ?, tag = ?, updated_at = ? WHERE ch = ?"),
    seatSessionAll: db.prepare("SELECT * FROM seat_sessions ORDER BY started_at ASC, ch ASC"),
    seatSessionDelete: db.prepare("DELETE FROM seat_sessions WHERE ch = ?"),
    seatOutputAppend: db.prepare("INSERT OR REPLACE INTO seat_output (ch, off, span, data) VALUES (?, ?, ?, ?)"),
    seatOutputPage: db.prepare("SELECT off, coalesce(span, length(data)) AS span, data FROM seat_output WHERE ch = ? AND off >= ? AND off < ? ORDER BY off ASC LIMIT ?"),
    seatOutputClear: db.prepare("DELETE FROM seat_output WHERE ch = ?"),

    kvGet: db.prepare("SELECT value FROM kv WHERE key = ?"),
    kvSet: db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
    kvDel: db.prepare("DELETE FROM kv WHERE key = ?"),
    kvByPrefix: db.prepare("SELECT key, value FROM kv WHERE key LIKE ? ESCAPE '\\'"),
    kvDelByPrefix: db.prepare("DELETE FROM kv WHERE key LIKE ? ESCAPE '\\'"),
    queueRunning: db.prepare("SELECT * FROM queue_items WHERE status = 'running'"),
  };
  // 2026-11-09 Ethan · searchChatText 的语句按房间个数缓存（IN 列表长度不定）
  const searchStmts = new Map<number, Database.Statement<unknown[]>>();

  // ── 行映射 ──────────────────────────────────────────────────────────────

  interface UserRow {
    id: string;
    google_sub: string | null;
    email: string;
    name: string;
    avatar_url: string | null;
    role: string;
    created_at: number;
    lang: string | null;
    tz: string | null;
    demo?: number | null;
  }
  const toUser = (r: UserRow): User => ({
    id: r.id,
    email: r.email,
    name: r.name,
    avatarUrl: r.avatar_url ?? undefined,
    role: (r.role as UserRole) ?? "manager",
    lang: r.lang === "en" ? "en" : r.lang ? "zh-CN" : undefined,
    ...(r.tz ? { tz: r.tz } : {}),
    ...(r.demo ? { demo: true } : {}),
  });

  interface MsgRow {
    id: string;
    project_id: string;
    room: string;
    author_id: string;
    author_name: string;
    kind: string;
    text: string;
    meta: string | null;
    turn_id: string | null;
    created_at: number;
  }
  const toMessage = (r: MsgRow): ChatMessage => ({
    id: r.id,
    projectId: r.project_id,
    authorId: r.author_id,
    authorName: r.author_name,
    kind: r.kind as MessageKind,
    text: r.text,
    meta: r.meta ? (JSON.parse(r.meta) as Record<string, unknown>) : undefined,
    turnId: r.turn_id ?? undefined,
    createdAt: r.created_at,
    // 多 Chat 标签页（2026-08-30）：room 列从"历史兼容保留"转正为标签页 id。
    // 默认页 "chat" 不带出（帧/快照体积不变，老客户端语义等价）。
    ...(r.room && r.room !== "chat" ? { room: r.room } : {}),
  });

  interface NoteRow {
    id: string;
    project_id: string;
    text: string;
    created_by: string;
    created_by_name: string;
    created_at: number;
    updated_by: string;
    updated_by_name: string;
    updated_at: number;
  }
  const toNote = (r: NoteRow): ProjectNote => ({
    id: r.id,
    projectId: r.project_id,
    text: r.text,
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: r.created_at,
    updatedBy: r.updated_by,
    updatedByName: r.updated_by_name,
    updatedAt: r.updated_at,
  });

  interface QueueRow {
    id: string;
    project_id: string;
    type: string;
    title: string;
    detail: string;
    status: string;
    order_idx: number;
    created_by: string;
    created_by_name: string;
    submitter_id: string | null;
    created_at: number;
    updated_at: number;
    phase: string | null;
    run_log: string;
    error: string | null;
    anomaly_key: string | null;
    resume_phase: string | null;
    external_key: string | null;
    source: string | null;
  }
  const toQueueItem = (r: QueueRow): QueueItem => ({
    id: r.id,
    projectId: r.project_id,
    type: r.type as QueueItemType,
    title: r.title,
    detail: r.detail,
    status: r.status as QueueItemStatus,
    orderIdx: r.order_idx,
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    submitterId: r.submitter_id ?? undefined,
    ...(r.external_key ? { externalKey: r.external_key } : {}),
    ...(r.source ? { source: r.source } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    phase: (r.phase as RunPhase | null) ?? null,
    resumePhase: (r.resume_phase as RunPhase | null) ?? null,
    runLog: safeParseArray<RunLogEntry>(r.run_log),
    error: r.error ?? undefined,
  });

  /**
   * 同步 transaction + partial UNIQUE：两个并发 turn 即使在同一 tick 抵达，也只有一个 INSERT
   * 能 changes=1；败者在同一事务里读回胜者，不会向调用方谎报「已新建」。
   */
  const insertAnomalyQueueItem = db.transaction(
    (input: { id: string; projectId: string; title: string; detail: string; anomalyKey: string; createdAt: number }): { inserted: boolean; item: QueueItem } => {
      const result = stmts.queueAnomalyInsert.run({
        ...input,
        orderIdx: ((stmts.queueMaxOrder.get(input.projectId) as { m: number }).m ?? 0) + 1,
        updatedAt: input.createdAt,
      });
      const row = stmts.queueLiveAnomaly.get(input.projectId, input.anomalyKey) as QueueRow | undefined;
      if (!row) throw new Error("anomaly queue insert did not produce or resolve a live row");
      return { inserted: result.changes === 1, item: toQueueItem(row) };
    },
  );


  interface TeamRow {
    id: string;
    name: string;
    is_admin: number;
    created_at: number;
  }
  const toTeam = (r: TeamRow): Team => ({ id: r.id, name: r.name, isAdmin: !!r.is_admin });

  interface DomainRow {
    id: string;
    name: string;
    cross_read: number;
    created_by: string;
    created_at: number;
    updated_at: number;
  }
  const toDomain = (r: DomainRow): DomainRecord => ({
    id: r.id,
    name: r.name,
    crossRead: !!r.cross_read,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  interface StaffRow {
    id: string;
    name: string;
    prompt: string;
    model: string;
    cron: string;
    visibility_mode: string;
    budget_tokens: number;
    quiet_rules: string;
    enabled: number;
    created_by: string;
    created_at: number;
    updated_at: number;
    owner_user_id: string | null;
    avatar?: string | null;
    ever_shared?: number | null;
  }
  const parseAvatar = (raw: string | null | undefined): AssistantAvatar | null => {
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      const r = v as Record<string, unknown>;
      if (typeof r["shape"] !== "string" || typeof r["color"] !== "string" || typeof r["expression"] !== "string") return null;
      return { shape: r["shape"], color: r["color"], expression: r["expression"] };
    } catch {
      return null;
    }
  };
  const parseQuietRules = (raw: string): StaffQuietRules => {
    if (!raw) return {};
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as StaffQuietRules) : {};
    } catch {
      return {};
    }
  };
  const toStaff = (r: StaffRow): Staff => ({
    id: r.id,
    name: r.name,
    prompt: r.prompt,
    model: r.model,
    cron: r.cron,
    visibilityMode: r.visibility_mode === "subset" ? "subset" : "all",
    visibleProjects: (stmts.staffVisOf.all(r.id) as Array<{ project_id: string }>).map((x) => x.project_id),
    budgetTokens: r.budget_tokens,
    quietRules: parseQuietRules(r.quiet_rules),
    enabled: !!r.enabled,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    linkedProjects: (stmts.staffLinksOf.all(r.id) as Array<{ project_id: string }>).map((x) => x.project_id),
    ownerUserId: r.owner_user_id ?? null,
    avatar: parseAvatar(r.avatar),
    teamIds: (stmts.staffTeamsOf.all(r.id) as Array<{ team_id: string }>).map((x) => x.team_id),
    ...(r.ever_shared ? { everShared: true as const } : {}),
  });
  /** 写一行共享（共享名单只从这里落库）：同时记下「共享过」，之后不清。 */
  const shareStaffWith = (staffId: string, teamId: string): void => {
    stmts.staffTeamsSet.run(staffId, teamId);
    stmts.staffEverSharedSet.run(staffId);
  };

  function safeParseArray<T>(raw: string): T[] {
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v) ? (v as T[]) : [];
    } catch {
      return [];
    }
  }

  // ── DAO ────────────────────────────────────────────────────────────────

  return {
    raw: db as Database.Database,

    // users
    getUserById: (id: string): User | null => {
      const r = stmts.userById.get(id) as UserRow | undefined;
      return r ? toUser(r) : null;
    },
    getUserByEmail: (email: string): User | null => {
      const r = stmts.userByEmail.get(email) as UserRow | undefined;
      return r ? toUser(r) : null;
    },
    getUserByGoogleSub: (sub: string): User | null => {
      const r = stmts.userByGoogleSub.get(sub) as UserRow | undefined;
      return r ? toUser(r) : null;
    },
    userCount: (): number => (stmts.userCount.get() as { c: number }).c,
    createUser: (u: { googleSub?: string; email: string; name: string; avatarUrl?: string; role: UserRole }): User => {
      const row = {
        id: newId("u"),
        googleSub: u.googleSub ?? null,
        email: u.email,
        name: u.name,
        avatarUrl: u.avatarUrl ?? null,
        role: u.role,
        createdAt: Date.now(),
      };
      stmts.userInsert.run(row);
      return { id: row.id, email: u.email, name: u.name, avatarUrl: u.avatarUrl, role: u.role };
    },
    /** 登录时绑定/刷新 Google 身份：sub、头像、昵称、邮箱全部跟随 Google 资料
     *  （客户端不再提供自定昵称）。 */
    bindGoogleIdentity: (id: string, googleSub: string, email: string, name: string, avatarUrl?: string): void => {
      stmts.userBindGoogle.run(avatarUrl ?? null, googleSub, name, id);
      const holder = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as { id: string } | undefined;
      if (!holder || holder.id === id) db.prepare("UPDATE users SET email = ? WHERE id = ?").run(email, id);
    },
    /** 只改角色。space 开通时的指定管理员（STUDIO_OWNER_EMAIL）登录即据此提权。 */
    setUserRole: (id: string, role: UserRole): void => {
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
    },
    /** 只改昵称（不动 avatar/google_sub）。 */
    updateUserName: (id: string, name: string): void => {
      db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, id);
    },
    /**
     * R8-T4-3 · 显示名是否已被**别人**占用：NFKC + 去零宽 / 软连字符 + 折叠空白 + 大小写折叠后比。
     * 聊天转写、@提及、门禁卡「谁答的」都按名字给人看 —— 改成别人的名字就是冒名。
     */
    displayNameTaken: (name: string, excludeUserId: string): boolean => {
      const fold = (s: string): string =>
        s.normalize("NFKC").replace(/[\u00ad\u180e\u200b-\u200f\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
      const want = fold(name);
      return (stmts.usersAll.all() as UserRow[]).some((r) => r.id !== excludeUserId && fold(r.name) === want);
    },
    /** 账号级 GenkiAI 回复语言设定。 */
    setUserLang: (id: string, lang: UserLang): void => {
      db.prepare("UPDATE users SET lang = ? WHERE id = ?").run(lang, id);
    },
    /** 客户端本机时区（调用方先经 `validTimeZone` 校验）。 */
    setUserTz: (id: string, tz: string): void => {
      db.prepare("UPDATE users SET tz = ? WHERE id = ?").run(tz, id);
    },
    /** 2026-10-28 · 标成 App Review 演示用户（只置不清：relay 配置撤掉后这个人照旧受限，删用户才清）。 */
    markUserDemo: (id: string): void => {
      db.prepare("UPDATE users SET demo = 1 WHERE id = ?").run(id);
    },
    /** 按名字解析项目可见用户（LLM 从讨论转录认出的 sourceHint → user id）。
     *  精确（忽略大小写）优先；否则唯一包含匹配；歧义/无匹配 → null。 */
    findProjectUserByName: (projectId: string, name: string): User | null => {
      const needle = name.trim().toLowerCase();
      if (!needle) return null;
      const users = (stmts.usersForProject.all(projectId) as UserRow[]).map(toUser);
      const exact = users.filter((u) => u.name.trim().toLowerCase() === needle);
      if (exact.length === 1) return exact[0]!;
      const partial = users.filter((u) => u.name.toLowerCase().includes(needle) || needle.includes(u.name.trim().toLowerCase()));
      return partial.length === 1 ? partial[0]! : null;
    },
    listUsers: (): User[] => (stmts.usersAll.all() as UserRow[]).map(toUser),

    // tokens
    // R8-D2 · 入参一律是明文票，落库 / 查库只用 `sessionTokenKey(token)`
    createToken: (userId: string, token: string): void => {
      const now = Date.now();
      stmts.tokenInsert.run(sessionTokenKey(token), userId, now, now);
    },
    getUserByToken: (token: string): User | null => {
      const key = sessionTokenKey(token);
      const t = stmts.tokenGet.get(key) as { user_id: string; created_at: number; last_seen_at?: number | null } | undefined;
      if (!t) return null;
      // 滑动过期：180 天无活动的 token 作废（活跃用户 touch 续期，不会被登出）
      const lastAlive = t.last_seen_at ?? t.created_at;
      if (Date.now() - lastAlive > TOKEN_TTL_MS) {
        stmts.tokenDelete.run(key);
        return null;
      }
      stmts.tokenTouch.run(Date.now(), key);
      const r = stmts.userById.get(t.user_id) as UserRow | undefined;
      return r ? toUser(r) : null;
    },
    deleteToken: (token: string): void => {
      stmts.tokenDelete.run(sessionTokenKey(token));
    },
    /**
     * 2026-10-30 自节点 review · 收掉某人的全部会话票（owner 重置密码 / 本人改密之后：旧密码换来的票不许续命）。
     * `exceptToken`（明文）= 留下的那一张（本人改密时正在改密的这台）。回删掉的行数。在线 WS 归调用方踢（ws-hub `kickUser`）。
     */
    deleteTokensOfUser: (userId: string, exceptToken?: string | null): number =>
      exceptToken
        ? db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND token != ?").run(userId, sessionTokenKey(exceptToken)).changes
        : db.prepare("DELETE FROM auth_tokens WHERE user_id = ?").run(userId).changes,

    // invites（team 维度）
    createInvite: (email: string, invitedBy: string, teamId: string): InviteInfo => {
      const id = newId("inv");
      stmts.inviteInsert.run(id, email, invitedBy, Date.now(), teamId);
      return { id, email, invitedByName: "", createdAt: Date.now(), teamId };
    },
    /** 该邮箱是否有仍有效的未认领邀请（team 仍存在，或 team_id 为空的旧版通用邀请）。
     *  防御纵深：即便某处漏删邀请，指向已删 team 的邀请也不再放行注册。 */
    hasUnclaimedInvite: (email: string): boolean => {
      const rows = stmts.invitesUnclaimedByEmail.all(email) as Array<{ team_id?: string | null }>;
      return rows.some((r) => !r.team_id || !!stmts.teamGet.get(r.team_id));
    },
    /**
     * 2026-11-04 用户名制 · 认领**这一张**邀请（凭链接注册：链接邀请没有邮箱 —— email 空串 —— 按邮箱认领不到它）。
     * 回它的 team（可能为 null）；已认领 / 不存在 ⇒ null，调用方当坏链接处理。
     */
    claimInviteById: (id: string): { teamId: string | null } | null => {
      const r = stmts.inviteById.get(id) as { claimed_at: number | null; team_id: string | null } | undefined;
      if (!r || r.claimed_at !== null) return null;
      stmts.inviteClaim.run(Date.now(), id);
      return { teamId: r.team_id ?? null };
    },
    /** 认领该邮箱全部未认领邀请，返回应加入的 teamIds。 */
    claimAllInvites: (email: string): string[] => {
      const rows = stmts.invitesUnclaimedByEmail.all(email) as Array<{ id: string; team_id: string | null }>;
      const teamIds: string[] = [];
      for (const r of rows) {
        stmts.inviteClaim.run(Date.now(), r.id);
        if (r.team_id) teamIds.push(r.team_id);
      }
      return [...new Set(teamIds)];
    },
    listInvites: (): InviteInfo[] =>
      (
        stmts.invitesAll.all() as Array<{
          id: string;
          email: string;
          inviter_name: string | null;
          created_at: number;
          claimed_at: number | null;
          team_id: string | null;
          expires_at?: number | null;
        }>
      ).map((r) => ({
        id: r.id,
        email: r.email,
        invitedByName: r.inviter_name ?? "?",
        createdAt: r.created_at,
        claimedAt: r.claimed_at ?? undefined,
        teamId: r.team_id ?? undefined,
        // 2026-10-30 自节点 · 只给链接过期时刻；token_hash 不出库层（逐字段映射，`i.*` 里的哈希到此为止）
        ...(r.expires_at ? { linkExpiresAt: r.expires_at } : {}),
      })),
    deleteInvite: (id: string): void => {
      stmts.inviteDelete.run(id);
    },
    /** 2026-10-30 自节点 · 单张邀请（链接生成 / 注册认的是**这一张**）。 */
    inviteById: (id: string): InviteRecord | null => toInviteRecord(stmts.inviteById.get(id) as InviteRecordRow | undefined),
    /** 2026-10-30 自节点 · 凭链接 token 的 sha256（hex）找邀请；过期 / 已认领由调用方判（auth.ts register）。 */
    inviteByTokenHash: (tokenHash: string): InviteRecord | null => toInviteRecord(stmts.inviteByTokenHash.get(tokenHash) as InviteRecordRow | undefined),
    /** 2026-10-30 自节点 · 落链接 token 的哈希与过期时刻；再生成就覆盖 ⇒ 旧链接当场作废。 */
    setInviteToken: (id: string, tokenHash: string, expiresAt: number): void => {
      stmts.inviteSetToken.run(tokenHash, expiresAt, id);
    },

    // 2026-10-30 自节点 · 本地账号密码（auth.ts）：库里只有 scrypt 哈希
    setCredential: (userId: string, hash: string): void => {
      stmts.credentialUpsert.run(userId, hash, Date.now());
    },
    credentialOf: (userId: string): string | null => (stmts.credentialGet.get(userId) as { hash: string } | undefined)?.hash ?? null,
    hasCredential: (userId: string): boolean => stmts.credentialGet.get(userId) !== undefined,
    deleteCredential: (userId: string): void => {
      stmts.credentialDelete.run(userId);
    },
    // 2026-11-04 自节点 · 一次性密码重置链接：一人一行，再发就覆盖（旧链接当场作废）；token_hash 不出库层
    setPasswordReset: (userId: string, tokenHash: string, expiresAt: number): void => {
      stmts.passwordResetUpsert.run(userId, tokenHash, expiresAt, Date.now());
    },
    /** 凭链接 token 的 sha256（hex）找那一行；过期由调用方判（auth.ts resetPassword）。 */
    passwordResetByHash: (tokenHash: string): { userId: string; expiresAt: number } | null => {
      const r = stmts.passwordResetByHash.get(tokenHash) as { user_id: string; expires_at: number } | undefined;
      return r ? { userId: r.user_id, expiresAt: r.expires_at } : null;
    },
    /** 本人改密 / 人已删：收掉此人的重置链接（不看是哪一枚）。回有没有删到行。 */
    deletePasswordReset: (userId: string): boolean => stmts.passwordResetDelete.run(userId).changes > 0,
    /**
     * 用掉**这一枚**链接：只删 token_hash 对得上的那一行。回 false = 这一枚在校验之后被换掉了（另一个进程 —— 容器里的 node-reset-link.ts ——
     * 刚给同一个人重新发了链接），调用方当作坏链接拒掉，新链接留着。
     */
    consumePasswordReset: (userId: string, tokenHash: string): boolean => stmts.passwordResetConsume.run(userId, tokenHash).changes > 0,
    /**
     * 2026-10-30 自节点 · 删用户（节点管理页 `DELETE /api/node/users/:id`）：一个事务收掉 users 行与**纯按人**的行
     * （会话票、密码、重置链接、team 成员资格、置顶 / 静音 / 备注、iOS 设备、Web Push 订阅）。
     * **不碰**带盘上文件或外部状态的：声纹（调用方先按 team 调 `deleteMemberVoicePrints` 收音频）、
     * 此人的 Assistant（staffs.owner_user_id）、成员邮箱 —— 那些各有自己的收尾，归调用方编排。已在线的 WS 连接也归调用方踢。
     */
    deleteUser: (id: string): void => {
      db.transaction(() => {
        for (const table of ["auth_tokens", "user_credentials", "password_resets", "team_members", "project_pins", "project_mutes", "project_remarks", "staff_pins", "staff_mutes", "device_tokens", "web_push_subs"]) {
          db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
        }
        stmts.kvDel.run(defaultStaffPinKey(id)); // 2026-11-09 · 默认置顶的记号也是纯按人的
        db.prepare("DELETE FROM users WHERE id = ?").run(id);
      })();
    },

    // teams
    // ─── staff（T109 面A，数据形态 rubric 冻结）────────────────────────────
    createStaff: (input: {
      name: string;
      prompt?: string;
      model?: string;
      cron?: string;
      budgetTokens?: number;
      quietRules?: StaffQuietRules;
      createdBy: string;
      /** 化繁为简 P1 · Aide：非空 = 私人助理席位（仅该用户可见） */
      ownerUserId?: string | null;
      /** 2026-09-08 · 头像；manager 已校验/分配好再传进来 */
      avatar?: AssistantAvatar | null;
    }): Staff => {
      const id = newId("st");
      const now = Date.now();
      stmts.staffInsert.run(
        id,
        input.name,
        input.prompt ?? "",
        input.model ?? "",
        input.cron ?? "",
        "all",
        input.budgetTokens ?? 200000,
        input.quietRules ? JSON.stringify(input.quietRules) : "",
        1,
        input.createdBy,
        now,
        now,
        input.ownerUserId ?? null,
      );
      if (input.avatar) stmts.staffAvatarSet.run(JSON.stringify(input.avatar), now, id);
      const row = stmts.staffGet.get(id) as StaffRow;
      return toStaff(row);
    },
    /** 化繁为简 P1 · 该用户**最老的** Aide（= 自动建的默认席；ensureAide 的幂等判据与
     *  旧默认名迁移锚点——Aide 已可自建多只，无序取行会迁错对象）。 */
    aideOf: (userId: string): Staff | null => {
      const r = stmts.staffAideOf.get(userId) as StaffRow | undefined;
      return r ? toStaff(r) : null;
    },
    /** 开机迁移用（只跑一次）：给已有的席位补记「共享过」—— 此刻共享着的；私人的、但房间里有主人以外的人写过消息的
     *  （那是从前共享过的最好证据）。回这一次新标了几只。之后的共享在写名单时当场记（`shareStaffWith`）。 */
    backfillStaffEverShared: (): number => stmts.staffEverSharedBackfill.run(...NON_HUMAN_CHAT_AUTHORS).changes,
    /** 开机迁移用：库里还带着 role（`mail` / `iphone`）的席位行。别处不读这一列。 */
    roleStaffs: (): Array<{ id: string; ownerUserId: string | null }> =>
      (stmts.staffsWithRole.all() as Array<{ id: string; owner_user_id: string | null }>).map((r) => ({ id: r.id, ownerUserId: r.owner_user_id ?? null })),
    getStaff: (id: string): Staff | null => {
      const r = stmts.staffGet.get(id) as StaffRow | undefined;
      return r ? toStaff(r) : null;
    },
    listStaffs: (): Staff[] => (stmts.staffAll.all() as StaffRow[]).map(toStaff),
    /** 八调五批 · staff/Aide 置顶（跟人走，只影响本人的排序）。
     *  2026-11-09 Ethan · 带置顶时刻 `at`：已置顶的再置顶**不改**时刻；取消 = 删行，所以取消后再置顶排到最后。 */
    setStaffPin: (userId: string, staffId: string, pinned: boolean, at: number = Date.now()): void => {
      if (pinned) stmts.staffPinSet.run(userId, staffId, at);
      else stmts.staffPinDel.run(userId, staffId);
    },
    /** staffId → 置顶时刻（排序键，小 = 先置顶；0 = 默认置顶的那只）。 */
    staffPinsOf: (userId: string): Map<string, number> =>
      new Map((stmts.staffPinsOf.all(userId) as Array<{ staff_id: string; pinned_at: number }>).map((r) => [r.staff_id, r.pinned_at])),
    /** 2026-11-09 Ethan「默认要把 Jarvis 置顶」· 每人一次：把这只席位置顶到最前（pinned_at = 0）；它已有置顶行就不动那一行。
     *  做过记 kv ⇒ 主人之后取消置顶不会被补回。返回 true = 这一次真的加了置顶行。 */
    applyDefaultStaffPin: (userId: string, staffId: string): boolean =>
      db.transaction((): boolean => {
        if (stmts.kvGet.get(defaultStaffPinKey(userId))) return false;
        stmts.kvSet.run(defaultStaffPinKey(userId), String(Date.now()));
        return stmts.staffPinSet.run(userId, staffId, 0).changes > 0;
      })(),
    /** 建席失败撤行时用：把「默认置顶做过」的记号撤掉，下次建出来的默认 Assistant 再置顶一次。 */
    forgetDefaultStaffPin: (userId: string): void => {
      stmts.kvDel.run(defaultStaffPinKey(userId));
    },
    /** 席位房静音（per-user，2026-09-06）：只挡该席位回复收尾的推送发给本人。 */
    setStaffMuted: (userId: string, staffId: string, muted: boolean): void => {
      if (muted) stmts.staffMuteSet.run(userId, staffId);
      else stmts.staffMuteDel.run(userId, staffId);
    },
    staffMutesOf: (userId: string): Set<string> => new Set((stmts.staffMutesOf.all(userId) as Array<{ staff_id: string }>).map((r) => r.staff_id)),
    /** 静音了该席位的用户 —— 席位回复推送的减法项（staff/notify.ts 的唯一取件口）。 */
    mutedUserIdsForStaff: (staffId: string): string[] => (stmts.mutedUserIdsForStaff.all(staffId) as Array<{ user_id: string }>).map((r) => r.user_id),
    staffByName: (name: string): Staff | null => {
      // 只查共享席位：每个用户的 Aide 都叫同一个名字（owner_user_id 非空），
      // 撞进重名判定会让「已有任何 Aide」挡掉新建共享席位。
      const hit = (stmts.staffAll.all() as StaffRow[]).find((r) => r.name === name && !r.owner_user_id);
      return hit ? toStaff(hit) : null;
    },
    /** 2026-09-11（直改⑳）· 共享名单整份替换（`[]` = 收回成私人）；顺手 touch updated_at —— 席位流指纹（seat.ensureStream）
     *  含它，下一轮才会重建 settings（可见集合按交集收窄）与提示词（共享段）。调用方（manager.updateStaff）已校验 team。
     *  名单非空 ⇒ 同时记下「共享过」（`everShared`）；收回成私人不清它。 */
    setStaffTeams: (id: string, teamIds: string[]): Staff | null => {
      const row = stmts.staffGet.get(id) as StaffRow | undefined;
      if (!row) return null;
      stmts.staffTeamsClear.run(id);
      for (const tid of teamIds) shareStaffWith(id, tid);
      stmts.staffTouch.run(Date.now(), id);
      return toStaff(stmts.staffGet.get(id) as StaffRow);
    },
    updateStaff: (id: string, patch: Partial<Omit<Staff, "id" | "createdBy" | "createdAt" | "visibleProjects" | "linkedProjects" | "teamIds">>): Staff | null => {
      const r = stmts.staffGet.get(id) as StaffRow | undefined;
      if (!r) return null;
      const cur = toStaff(r);
      const next = { ...cur, ...patch };
      if ("avatar" in patch) stmts.staffAvatarSet.run(patch.avatar ? JSON.stringify(patch.avatar) : null, Date.now(), id);
      stmts.staffUpdate.run(
        next.name,
        next.prompt,
        next.model,
        next.cron,
        next.visibilityMode,
        next.budgetTokens,
        Object.keys(next.quietRules).length ? JSON.stringify(next.quietRules) : "",
        next.enabled ? 1 : 0,
        Date.now(),
        id,
      );
      return toStaff(stmts.staffGet.get(id) as StaffRow);
    },
    /** 席位行与跟着它走的东西在一个事务里删：中途停下不会留下没有席位的聊天记录。 */
    deleteStaff: (id: string): void => {
      db.transaction(() => {
        stmts.staffDelete.run(id);
        stmts.staffVisClear.run(id);
        stmts.staffLinkClear.run(id);
        stmts.staffPinsClear.run(id);
        stmts.staffMutesClear.run(id);
        stmts.staffTeamsClear.run(id);
        // 聊天流寻址键 = staff:<id>（rubric 冻结）：删席位连带清聊天历史
        stmts.msgDeleteProject.run(`staff:${id}`);
        // 2026-08-26 · staff 房的持有队列/已读水位 kv 也随席位走 —— 不清会泄给同 id 重建
        // 席位聊天会话的投递水位（staff/seat.ts `staffDeliveryKey`）同样随席位走
        for (const key of [`chat-held:staff:${id}`, `chat-held-route:staff:${id}`, `chat-seen:staff:${id}`, `staff.delivered.${id}`]) stmts.kvDel.run(key);
        // 2026-09-19 Ethan（直改）· 未读时刻也记在 projects_meta 的 `staff:<id>` 行上（表无外键），同样随席位走
        stmts.projMetaDelete.run(`staff:${id}`);
        // 2026-10-11 · Assistant 房的定时任务（cron_jobs.project_id = `staff:<id>`，表无外键）随席位走 —— 不清会留下到点找不到房的孤儿行
        stmts.cronDeleteProject.run(`staff:${id}`);
      })();
    },
    /** null = 收回收窄、回到默认全 team 可读；数组 = 收窄到该集合。 */
    setStaffVisibility: (id: string, projectIds: string[] | null): Staff | null => {
      const r = stmts.staffGet.get(id) as StaffRow | undefined;
      if (!r) return null;
      stmts.staffVisClear.run(id);
      if (projectIds === null) {
        stmts.staffUpdate.run(r.name, r.prompt, r.model, r.cron, "all", r.budget_tokens, r.quiet_rules, r.enabled, Date.now(), id);
      } else {
        for (const pid of projectIds) stmts.staffVisSet.run(id, pid);
        stmts.staffUpdate.run(r.name, r.prompt, r.model, r.cron, "subset", r.budget_tokens, r.quiet_rules, r.enabled, Date.now(), id);
      }
      return toStaff(stmts.staffGet.get(id) as StaffRow);
    },
    linkStaffProject: (id: string, projectId: string): void => {
      stmts.staffLinkSet.run(id, projectId, Date.now());
    },
    /** project 删除时的连带清理（可见收窄行 + 关联行）。 */
    staffCleanupProject: (projectId: string): void => {
      stmts.staffVisClearProject.run(projectId);
      stmts.staffLinkClearProject.run(projectId);
    },
    createTeam: (name: string, isAdmin = false): Team => {
      const id = isAdmin ? "team-admin" : newId("tm");
      stmts.teamInsert.run(id, name, isAdmin ? 1 : 0, Date.now());
      return { id, name, isAdmin };
    },
    getTeam: (id: string): Team | null => {
      const r = stmts.teamGet.get(id) as TeamRow | undefined;
      return r ? toTeam(r) : null;
    },
    listTeams: (): Team[] => (stmts.teamsAll.all() as TeamRow[]).map(toTeam),
    renameTeam: (id: string, name: string): void => {
      stmts.teamRename.run(name, id);
    },
    deleteTeam: (id: string): void => {
      stmts.teamDelete.run(id);
      stmts.teamProjectsClear.run(id);
      db.prepare("DELETE FROM team_members WHERE team_id = ?").run(id);
      // 2026-09-11（直改⑳）· 共享给这个 team 的席位：名单里的这一条随 team 走（只剩它的席位就回到私人）
      stmts.staffTeamsClearTeam.run(id);
      // 声纹跟着 team 走：组没了，组里那些人的录音就不该继续留在库里。
      // （盘上那份音频由调用方 removeTeamVoicePrints 收 —— 文件系统不归这一层管。）
      stmts.vpDeleteTeam.run(id);
      // 未认领邀请一并撤销：否则被删 team 的邀请邮箱仍能注册进系统（只是没 team）
      stmts.invitesDeleteByTeam.run(id);
    },
    addTeamMember: (teamId: string, userId: string): void => {
      stmts.teamMemberAdd.run(teamId, userId);
    },
    removeTeamMember: (teamId: string, userId: string): void => {
      stmts.teamMemberDel.run(teamId, userId);
    },
    /**
     * AUDIT a75dfcfd #4 · 主人被移出 team 之后，他共享到「自己已不在的 team」的名单行要收掉 —— 否则设置页看不到那个勾、
     * 每次 Save 都被「只能共享给你所在的 team」拒、共享却还在生效（僵尸共享，没有收回的路）。Admin 组成员不受限（他本就能
     * 共享到任意 team）。名单变了 touch updated_at（席位下一轮重建）。返回真收了的 (staffId, removed)，调用方落日志。
     */
    pruneStaffSharesOfUser: (userId: string): Array<{ staffId: string; removed: string[] }> => {
      if (stmts.userIsAdminMember.get(userId)) return [];
      const mine = new Set((stmts.teamsOfUser.all(userId) as TeamRow[]).map((t) => t.id));
      const out: Array<{ staffId: string; removed: string[] }> = [];
      for (const r of stmts.staffsOfOwner.all(userId) as StaffRow[]) {
        const teams = (stmts.staffTeamsOf.all(r.id) as Array<{ team_id: string }>).map((x) => x.team_id);
        const removed = teams.filter((t) => !mine.has(t));
        if (removed.length === 0) continue;
        stmts.staffTeamsClear.run(r.id);
        for (const t of teams) if (mine.has(t)) shareStaffWith(r.id, t);
        stmts.staffTouch.run(Date.now(), r.id);
        out.push({ staffId: r.id, removed });
      }
      return out;
    },
    teamMembers: (teamId: string): User[] => (stmts.teamMembersOf.all(teamId) as UserRow[]).map(toUser),
    teamsOfUser: (userId: string): Team[] => (stmts.teamsOfUser.all(userId) as TeamRow[]).map(toTeam),
    isAdminMember: (userId: string): boolean => !!stmts.userIsAdminMember.get(userId),
    setTeamProjects: (teamId: string, projectIds: string[]): void => {
      stmts.teamProjectsClear.run(teamId);
      for (const pid of projectIds) stmts.teamProjectsSet.run(teamId, pid);
    },
    addTeamProject: (teamId: string, projectId: string): void => {
      stmts.teamProjectsSet.run(teamId, projectId);
    },
    teamProjects: (teamId: string): string[] => (stmts.teamProjectsOf.all(teamId) as Array<{ project_id: string }>).map((r) => r.project_id),
    visibleProjectIdsFor: (userId: string): string[] =>
      (stmts.projectIdsForUser.all(userId) as Array<{ project_id: string }>).map((r) => r.project_id),
    teamIdsForProject: (projectId: string): string[] =>
      (stmts.teamIdsForProject.all(projectId) as Array<{ team_id: string }>).map((r) => r.team_id),
    pinnedProjectsForUser: (userId: string): string[] =>
      (stmts.projectPinsForUser.all(userId) as Array<{ project_id: string }>).map((r) => r.project_id),
    mutedProjectsForUser: (userId: string): string[] =>
      (stmts.projectMutesForUser.all(userId) as Array<{ project_id: string }>).map((r) => r.project_id),
    setProjectMuted: (userId: string, projectId: string, muted: boolean): void => {
      if (muted) stmts.projectMuteSet.run(userId, projectId, Date.now());
      else stmts.projectMuteClear.run(userId, projectId);
    },
    /** **项目级广播推送的收件人** = 项目可见用户 − 静音了该项目的用户。
     *  APNs `dispatch` 与 web push `notifyProject` 的唯一取件口 —— 别再直接用
     *  `usersForProject`，那个是「谁看得见这个项目」，混用会让静音失效。
     *  按人投递（notifyUsers）不经这里：收件人由调用方指定。 */
    pushTargetsForProject: (projectId: string): User[] => {
      const muted = new Set((stmts.mutedUserIdsForProject.all(projectId) as Array<{ user_id: string }>).map((r) => r.user_id));
      return (stmts.usersForProject.all(projectId) as UserRow[]).map(toUser).filter((u) => !muted.has(u.id));
    },
    setProjectPinned: (userId: string, projectId: string, pinned: boolean): void => {
      if (pinned) stmts.projectPinSet.run(userId, projectId, Date.now());
      else stmts.projectPinClear.run(userId, projectId);
    },

    // project meta
    getProjectMeta: (id: string): ProjectModelSettings & { lastActiveAt: number | null; lastChatReplyAt: number | null } => {
      const r = stmts.projMetaGet.get(id) as
        | { effort: string | null; model: string | null; chat_model: string | null; design_model: string | null; design_effort: string | null; chat_effort: string | null; review_model: string | null; review_effort: string | null; subagent_claude_model: string | null; subagent_codex_model: string | null; last_active_at: number | null; last_chat_reply_at: number | null }
        | undefined;
      return {
        effort: r?.effort ?? null,
        model: r?.model ?? null,
        chatModel: r?.chat_model ?? null,
        designModel: r?.design_model ?? null,
        designEffort: r?.design_effort ?? null,
        chatEffort: r?.chat_effort ?? null,
        reviewModel: r?.review_model ?? null,
        reviewEffort: r?.review_effort ?? null,
        subagentClaudeModel: r?.subagent_claude_model ?? null,
        subagentCodexModel: r?.subagent_codex_model ?? null,
        lastActiveAt: r?.last_active_at ?? null,
        lastChatReplyAt: r?.last_chat_reply_at ?? null,
      };
    },
    touchProject: (id: string): void => {
      stmts.projTouch.run(id, Date.now());
    },
    /** T6：标记项目「最近一条 chat 对话回复」时刻（只在 engine-chat 收尾 / ChatAssistant
     *  回复处调用，绝不在 Auto-Run 阶段轮调用——那样会常年挂着未读）。 */
    touchChatReply: (id: string): void => {
      stmts.projTouchChatReply.run(id, Date.now());
    },
    /** 2026-09-20 Ethan（直改）· 截断这个房的未读水位（「清空对话」= 那条回复连同整段对话都归档了，
     *  角勾不该再挂着；audit 7d513959 #1 —— 席位房的清空按钮**支持非活跃房**，客户端 seen 水位
     *  只在进/出房时推，不从服务端清就会一直亮到下次进房）。行不存在时是 no-op。 */
    clearChatReply: (id: string): void => {
      stmts.projClearChatReply.run(id);
    },
    /** 项目级会话模型 / Effort / Chat 模型（null = 跟随全局默认）。 */
    setProjectSettings: (id: string, model: string | null, effort: string | null, chatModel: string | null, designModel: string | null, extra: Partial<ProjectModelSettings> = {}): void => {
      const before = stmts.projMetaGet.get(id) as Record<string, string | null> | undefined;
      const added = Object.fromEntries([["designEffort", "design_effort"], ["chatEffort", "chat_effort"], ["reviewModel", "review_model"], ["reviewEffort", "review_effort"],
        ["subagentClaudeModel", "subagent_claude_model"], ["subagentCodexModel", "subagent_codex_model"]].map(([key, column]) => [key!, extra[key as keyof ProjectModelSettings] !== undefined ? extra[key as keyof ProjectModelSettings] : before?.[column!] ?? null]));
      stmts.projSetSettings.run({ id, model: model ?? null, effort: effort ?? null, chatModel: chatModel ?? null, designModel: designModel ?? null, ...added });
    },
    deleteProjectData: (id: string): void => {
      db.transaction((projectId: string) => {
        stmts.teamProjectsClearProject.run(projectId);
        // 2026-09-17 · 共享域成员关系连带清行（域本身留着——其余成员还在用它的目录）
        stmts.domainProjectsClearProject.run(projectId);
        stmts.msgDeleteProject.run(projectId);
        stmts.queueDeleteProject.run(projectId);
        stmts.notesDeleteProject.run(projectId);
        stmts.reqDeleteProject.run(projectId);
        stmts.cronDeleteProject.run(projectId);
        stmts.meetingDeleteProject.run(projectId);
        // 决议 38（audit @ 65863bd6 #1）· root 放行是运行态，随项目删（否则同名重建 / 全项目视图里还挂着别人的窗）；
        // 审计**不删**——它是「谁在何时拿过 root」的留痕，留到 180 天保留期由 seat-root-gate 清。
        stmts.seatRootGrantsDeleteProject.run(projectId);
        stmts.tokenUsageDeleteProject.run(projectId); // W6 · token 台账随项目删
        // 声纹**不在这里删** —— 它按 team 存，删一个项目不该动组里的声纹库。
        stmts.projectPinsClearProject.run(projectId);
        stmts.projectMutesClearProject.run(projectId);
        stmts.projectRemarksClearProject.run(projectId);
        stmts.projMetaDelete.run(projectId);
        // 清项目域 kv：只按**穷举的前缀清单**精确删除。两个方向的事故都发生过——
        // ① 漏键：chat-held 不在旧清单 → 重建同名项目继承旧队列指令并执行；
        // ② 过删：按 `%:{pid}` 后缀通配会误伤全局键（项目名叫 vapid 时删掉
        //    webpush:vapid → 重启轮换 VAPID 密钥、现有 Web Push 订阅全部失效）。
        // 新增项目域 kv 键（`prefix:{projectId}` 形态）时**必须**同步补进这里。
        for (const prefix of PROJECT_KV_PREFIXES) {
          stmts.kvDel.run(`${prefix}:${projectId}`);
        }
        // audit @ bee29386 F4 · 三段键 `<family>:<pid>:<messageId>`（对话席 assistant-steer 2026-09-14 / 引擎席 engine-steer
        // 2026-09-16 的并入回执耐久标记）精确清单够不着 —— 按**前缀**通配清。与上面禁的「后缀通配」不是一回事：
        // 模式以完整 projectId + 冒号收口，撞不到别的项目（`<pid>x:…`）或任何全局键；pid 里的 LIKE 元字符按字面转义。
        for (const family of STEER_KV_FAMILIES) stmts.kvDelByPrefix.run(`${family}:${projectId.replace(/[\\%_]/g, "\\$&")}:%`);
      })(id);
    },
    /** 单连接事务包裹（better-sqlite3 嵌套自动 SAVEPOINT）——多步写要么全成要么全滚。 */
    tx: <T>(fn: () => T): T => db.transaction(fn)(),

    // messages（项目 Chat 时间线；room = Chat 标签页 id，缺省落默认页 'chat'——
    // 与存量行恒值同名，零迁移）
    insertMessage: (m: ChatMessage): void => {
      stmts.msgInsert.run({
        id: m.id,
        projectId: m.projectId,
        room: m.room ?? "chat",
        authorId: m.authorId,
        authorName: m.authorName,
        kind: m.kind,
        text: m.text,
        meta: m.meta ? JSON.stringify(m.meta) : null,
        turnId: m.turnId ?? null,
        createdAt: m.createdAt,
      });
    },
    getChatMessage: (id: string): ChatMessage | null => {
      const r = stmts.msgById.get(id) as MsgRow | undefined;
      return r ? toMessage(r) : null;
    },
    /** 覆写单条消息的 meta（chat.dequeue 打 engineSkip 标用）。调用侧自行读-改-写。 */
    /** B16：同 id 反复写 —— 首次 INSERT、之后原地更新（位置不动）。见 msgUpsert 注释。 */
    upsertMessage: (m: ChatMessage): void => {
      if (m.room === TASK_ROOM) {
        const previous = stmts.msgById.get(m.id) as MsgRow | undefined;
        const previousAt = previous ? taskLogTime(toMessage(previous)) : m.createdAt;
        // 同步写回待广播对象和 meta JSON，重进 Logs 后时间一致。工具状态变化不算正文更新。
        m.meta = {
          ...m.meta,
          taskContentUpdatedAt: previous && previous.text !== m.text ? Math.max(Date.now(), previousAt) : previousAt,
        };
      }
      stmts.msgUpsert.run({
        id: m.id,
        projectId: m.projectId,
        room: m.room ?? "chat",
        authorId: m.authorId,
        authorName: m.authorName,
        kind: m.kind,
        text: m.text,
        meta: m.meta ? JSON.stringify(m.meta) : null,
        turnId: m.turnId ?? null,
        createdAt: m.createdAt,
      });
    },
    setMessageMeta: (id: string, meta: Record<string, unknown> | undefined): void => {
      stmts.msgSetMeta.run(meta ? JSON.stringify(meta) : null, id);
    },
    /** 尾窗；room 给了就按标签页收窄（audit#1：翻页链路与按页渲染对齐）。 */
    messagesTail: (projectId: string, limit: number, room?: string): ChatMessage[] =>
      (room ? (stmts.msgTailRoom.all(projectId, room, limit) as MsgRow[]) : (stmts.msgTail.all(projectId, limit) as MsgRow[])).map(toMessage),
    /** Exact original-turn transcript lookup for T81 historical anomaly evidence. */
    messagesByTurn: (projectId: string, turnId: string): ChatMessage[] =>
      (stmts.msgByTurn.all(projectId, turnId) as MsgRow[]).map(toMessage),
    messagesBefore: (projectId: string, beforeId: string, limit: number, room?: string): ChatMessage[] => {
      const anchor = stmts.msgById.get(beforeId) as MsgRow | undefined;
      if (!anchor) return [];
      const rows = room
        ? (stmts.msgBeforeRoom.all(projectId, room, anchor.created_at, anchor.created_at, anchor.id, limit) as MsgRow[])
        : (stmts.msgBefore.all(projectId, anchor.created_at, anchor.created_at, anchor.id, limit) as MsgRow[]);
      return rows.map(toMessage);
    },
    /** 2026-11-09 Ethan · 某个位置（`(createdAt, id)`，不含）之前的主对话文本消息，**由近到远**；不看 New Chat 截点。 */
    chatTextBefore: (projectId: string, at: { createdAt: number; id: string }, limit: number): ChatMessage[] =>
      (stmts.msgChatTextBefore.all(projectId, at.createdAt, at.createdAt, at.id, limit) as MsgRow[]).map(toMessage),
    /** 同上，之后的，**由旧到新**。 */
    chatTextAfter: (projectId: string, at: { createdAt: number; id: string }, limit: number): ChatMessage[] =>
      (stmts.msgChatTextAfter.all(projectId, at.createdAt, at.createdAt, at.id, limit) as MsgRow[]).map(toMessage),
    /** 2026-11-09 Ethan · 在一组房间的主对话文本消息里按子串找（`LIKE … ESCAPE`：`%` `_` `\` 按字面；只有 ASCII 不分大小写），
     *  由新到旧，`before` = 上一页最后一条的位置（不含）。不看 New Chat 截点（「全部历史」）。只回搜索要的列，不解 meta。 */
    searchChatText: (projectIds: readonly string[], q: string, before: { createdAt: number; id: string } | null, limit: number): ChatTextHit[] => {
      if (projectIds.length === 0 || q.length === 0) return [];
      let stmt = searchStmts.get(projectIds.length);
      if (!stmt) {
        stmt = db.prepare(
          `SELECT id, project_id, author_id, author_name, text, created_at FROM messages
           WHERE project_id IN (${projectIds.map(() => "?").join(", ")}) AND ifnull(room, 'chat') = 'chat' AND kind = 'text'
             AND text LIKE ? ESCAPE '\\'
             AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC LIMIT ?`,
        );
        searchStmts.set(projectIds.length, stmt);
      }
      const at = before?.createdAt ?? null;
      const rows = stmt.all(...projectIds, `%${q.replace(/[\\%_]/g, "\\$&")}%`, at, at, at, before?.id ?? null, limit) as Array<Pick<MsgRow, "id" | "project_id" | "author_id" | "author_name" | "text" | "created_at">>;
      return rows.map((r) => ({ id: r.id, projectId: r.project_id, authorId: r.author_id, authorName: r.author_name, text: r.text, createdAt: r.created_at }));
    },
    /** 最近 N 条消息（对话助手的上下文窗口；含全部 kind，调用侧自行过滤）。 */
    recentChatMessages: (projectId: string, limit: number): ChatMessage[] =>
      (stmts.msgTail.all(projectId, limit) as MsgRow[]).map(toMessage),
    /** 自 sinceMs 起的全部消息（对话助手取「上次 compact 至今」窗口）。 */
    chatMessagesSince: (projectId: string, sinceMs: number): ChatMessage[] =>
      (stmts.msgSince.all(projectId, sinceMs) as MsgRow[]).map(toMessage),
    restartTextsSince: (projectId: string, sinceMs: number): ChatMessage[] =>
      (stmts.resumeTextsSince.all(projectId, sinceMs) as MsgRow[]).map(toMessage),
    /** 按 authorId 实时补齐 Google 头像（不落库 —— Google 头像 URL 会轮换，存了就是过期数据）。 */
    attachAuthorAvatars: (messages: ChatMessage[]): ChatMessage[] => {
      if (messages.length === 0) return messages;
      const avatars = new Map(
        (stmts.userAvatars.all() as Array<{ id: string; avatar_url: string }>).map((r) => [r.id, r.avatar_url]),
      );
      for (const m of messages) {
        const url = avatars.get(m.authorId);
        if (url) m.authorAvatar = url;
      }
      return messages;
    },

    // queue
    // ── meeting_sessions（失败可重来的把手；录音无法二次录制）──────────────────
    saveMeetingSession: (m: MeetingSessionRow): void => {
      stmts.meetingUpsert.run({
        id: m.id,
        projectId: m.projectId,
        attachmentId: m.attachmentId,
        attachmentName: m.attachmentName,
        durationMs: m.durationMs,
        submitterId: m.submitterId,
        submitterName: m.submitterName,
        lang: m.lang ?? null,
        stage: m.stage,
        dialogue: m.dialogue ?? null,
        minutes: m.minutes ?? null,
        items: m.items ? JSON.stringify(m.items) : null,
        error: m.error ?? null,
        room: m.room ?? null,
        openedWith: m.openedWith ? JSON.stringify(m.openedWith) : null,
        createdAt: m.createdAt,
        updatedAt: Date.now(),
      });
    },
    getMeetingSession: (id: string): MeetingSessionRow | null => {
      const r = stmts.meetingGet.get(id) as RawMeetingRow | undefined;
      return r ? toMeetingSession(r) : null;
    },
    /** 全库 failed 会话（启动时重新挂出「重新处理」用；跨项目）。 */
    listFailedMeetingSessions: (): MeetingSessionRow[] => (stmts.meetingFailed.all() as RawMeetingRow[]).map(toMeetingSession),
    deleteMeetingSession: (id: string): void => {
      stmts.meetingDelete.run(id);
    },

    // ── voice_prints（T39 声纹 / 说话人匹配）─────────────────────────────────
    /** 该 **team** 全部声纹；`userName` 在这里解析好带上（客户端不必再查一遍成员表）。 */
    listVoicePrints: (teamId: string): VoicePrint[] =>
      (stmts.vpByTeam.all(teamId) as RawVoicePrintRow[]).map((r) => toVoicePrint(r, (uid) => (stmts.userById.get(uid) as { name?: string } | undefined)?.name)),
    /** 同上，但带 `audioPath` —— **服务端专用**（匹配要拿它去读音频）。
     *  单独一条而不是让调用方 list 完再逐行 getVoicePrint：那是个 N+1，
     *  而这条路每场会议都要走一次。 */
    listVoicePrintRows: (teamId: string): VoicePrintRow[] =>
      (stmts.vpByTeam.all(teamId) as RawVoicePrintRow[]).map((r) => ({
        // **`userName` 也实时解析**：纪要里该用成员现在的名字，不是入库那天的快照
        ...toVoicePrint(r, (uid) => (stmts.userById.get(uid) as { name?: string } | undefined)?.name),
        audioPath: r.audio_path,
      })),
    getVoicePrint: (id: string): VoicePrintRow | null => {
      const r = stmts.vpGet.get(id) as RawVoicePrintRow | undefined;
      return r ? { ...toVoicePrint(r, () => undefined), audioPath: r.audio_path } : null;
    },
    insertVoicePrint: (v: VoicePrintRow): void => {
      stmts.vpInsert.run(vpInsertArgs(v));
    },
    /**
     * **重录 = 替换**：删旧行 + 插新行**在一个事务里**，返回旧那份音频的路径
     * （文件由调用方去删 —— 文件系统不归这一层管）。
     *
     * 必须是事务而不是两条挨着的语句：中途抛错（磁盘满 / SQLITE_BUSY）时的结果是
     * **旧的已经删了、新的没插进去** —— 那个人的声纹凭空消失了，而他只是想重录一次。
     * 这比"多留一个孤儿文件"严重得多：文件是垃圾，行是数据。
     */
    replaceMemberVoicePrint: (v: VoicePrintRow): string | null =>
      db.transaction((): string | null => {
        const prev = stmts.vpOfMember.get(v.teamId, v.userId) as RawVoicePrintRow | undefined;
        if (prev) stmts.vpDelete.run(prev.id);
        stmts.vpInsert.run(vpInsertArgs(v));
        return prev?.audio_path ?? null;
      })(),
    deleteVoicePrint: (id: string): void => {
      stmts.vpDelete.run(id);
    },
    /** 某成员在某组的那一条（一个成员一条，见 `(team_id, user_id)` 唯一索引）。
     *  重录走替换、移出成员走删除，两条路都要先拿到它的 `audioPath`。 */
    getMemberVoicePrint: (teamId: string, userId: string): VoicePrintRow | null => {
      const r = stmts.vpOfMember.get(teamId, userId) as RawVoicePrintRow | undefined;
      return r ? { ...toVoicePrint(r, () => undefined), audioPath: r.audio_path } : null;
    },
    /** 移出成员时连人带声纹一起收（Ethan 2026-07-31 拍板 A 案）。返回**盘上要删的音频路径** ——
     *  文件系统不归这一层管，删文件由调用方做（同 `deleteTeam` 的分工）。 */
    deleteMemberVoicePrints: (teamId: string, userId: string): string[] => {
      const rows = stmts.vpOfMember.all(teamId, userId) as RawVoicePrintRow[];
      stmts.vpDeleteMember.run(teamId, userId);
      return rows.map((r) => r.audio_path);
    },
    markVoicePrintsUsed: (ids: readonly string[], at: number): void => {
      db.transaction(() => {
        for (const id of ids) stmts.vpTouchUsed.run(at, id);
      })();
    },

    // ── cron_jobs（Review 段的定时任务；重启不丢的那份）─────────────────────
    listCronJobs: (projectId: string): CronJob[] => (stmts.cronByProject.all(projectId) as CronRow[]).map(toCronJob),
    listAllCronJobs: (): CronJob[] => (stmts.cronAll.all() as CronRow[]).map(toCronJob),
    /** 到点的任务（enabled 且 next_run_at <= now）。扫描走 idx_cron_due。 */
    listDueCronJobs: (nowMs: number): CronJob[] => (stmts.cronDue.all(nowMs) as CronRow[]).map(toCronJob),
    getCronJob: (id: string): CronJob | null => {
      const r = stmts.cronGet.get(id) as CronRow | undefined;
      return r ? toCronJob(r) : null;
    },
    countCronJobs: (projectId: string): number => (stmts.cronCount.get(projectId) as { n: number }).n,
    insertCronJob: (job: CronJob): void => {
      stmts.cronInsert.run({
        id: job.id,
        projectId: job.projectId,
        title: job.title,
        prompt: job.prompt,
        schedule: JSON.stringify(job.schedule),
        enabled: job.enabled ? 1 : 0,
        createdBy: job.createdBy,
        createdByName: job.createdByName,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        lastRunAt: job.lastRunAt ?? null,
        nextRunAt: job.nextRunAt,
        action: job.action ?? null,
        note: job.note ?? null,
      });
    },
    updateCronJob: (job: CronJob): void => {
      stmts.cronUpdate.run({
        id: job.id,
        title: job.title,
        prompt: job.prompt,
        schedule: JSON.stringify(job.schedule),
        enabled: job.enabled ? 1 : 0,
        createdBy: job.createdBy,
        createdByName: job.createdByName,
        updatedAt: job.updatedAt,
        lastRunAt: job.lastRunAt ?? null,
        nextRunAt: job.nextRunAt,
        action: job.action ?? null,
        note: job.note ?? null,
      });
    },
    /** 这条定时任务 / 队列项现在这份内容是哪位真人亲手写下的（云浏览器准入用，见迁移处注释）；没人担保 ⇒ null。 */
    cronAuthoredBy: (id: string): string | null => (stmts.cronAuthoredBy.get(id) as { authored_by: string | null } | undefined)?.authored_by ?? null,
    setCronAuthoredBy: (id: string, userId: string | null): void => {
      stmts.cronSetAuthoredBy.run(userId, id);
    },
    queueAuthoredBy: (id: string): string | null => (stmts.queueAuthoredBy.get(id) as { authored_by: string | null } | undefined)?.authored_by ?? null,
    setQueueAuthoredBy: (id: string, userId: string | null): void => {
      stmts.queueSetAuthoredBy.run(userId, id);
    },
    deleteCronJob: (id: string): void => {
      stmts.cronDelete.run(id);
    },

    /** T258 · Notepad 便签（项目内共享）。次序在 shared 的 `sortNotes` 里定，这里只按同一口径出库。 */
    listNotes: (projectId: string): ProjectNote[] => (stmts.notesByProject.all(projectId) as NoteRow[]).map(toNote),
    countNotes: (projectId: string): number => ((stmts.noteCount.get(projectId) as { n: number }).n ?? 0),
    getNote: (id: string): ProjectNote | null => {
      const r = stmts.noteGet.get(id) as NoteRow | undefined;
      return r ? toNote(r) : null;
    },
    insertNote: (note: ProjectNote): void => {
      stmts.noteInsert.run({
        id: note.id,
        projectId: note.projectId,
        text: note.text,
        createdBy: note.createdBy,
        createdByName: note.createdByName,
        createdAt: note.createdAt,
        updatedBy: note.updatedBy,
        updatedByName: note.updatedByName,
        updatedAt: note.updatedAt,
      });
    },
    updateNoteText: (id: string, text: string, by: { id: string; name: string }, at = Date.now()): void => {
      stmts.noteUpdate.run({ id, text, updatedBy: by.id, updatedByName: by.name, updatedAt: at });
    },
    deleteNote: (id: string): void => {
      stmts.noteDelete.run(id);
    },

    listQueue: (projectId: string): QueueItem[] => (stmts.queueByProject.all(projectId) as QueueRow[]).map(toQueueItem),
    /** 2026-11-14 · 各项目排着队（status = pending）的条目数，按类型 —— 项目名册 `pendingItems` 的来源。
     *  一条分组查询覆盖全部项目（名册广播从前每用户每项目各读一遍整条队列）。没有 pending 的项目不在表里。 */
    pendingQueueCounts: (): Map<string, { feature: number; bug: number }> => {
      const out = new Map<string, { feature: number; bug: number }>();
      for (const row of stmts.queuePendingCounts.all() as Array<{ project_id: string; type: string; n: number }>) {
        if (row.type !== "feature" && row.type !== "bug") continue;
        const counts = out.get(row.project_id) ?? { feature: 0, bug: 0 };
        counts[row.type] = row.n;
        out.set(row.project_id, counts);
      }
      return out;
    },
    /** 化繁为简 P1 · 席位经手追踪：该创建者（staff:<id>）file 过的条目（跨项目，新的在前）。
     *  staff 房间快照 Issue 页签的数据源——只读；live 更新刻意不做（staff 房间订阅收不到
     *  各项目的 queue 帧，快照粒度即本口径的新鲜度）。 */
    queueFiledBy: (creator: string, limit = 100): QueueItem[] => (stmts.queueFiledBy.all(creator, limit) as QueueRow[]).map(toQueueItem),
    /** 全库 running 项（跨项目）。只在启动对账用：活进程里 running 必然对应内存 RunCtl，
     *  刚启动时查到的都是上一进程猝死留下的孤儿。 */
    listRunningQueueItems: (): QueueItem[] => (stmts.queueRunning.all() as QueueRow[]).map(toQueueItem),
    getQueueItem: (id: string): QueueItem | null => {
      const r = stmts.queueGet.get(id) as QueueRow | undefined;
      return r ? toQueueItem(r) : null;
    },
    insertQueueItem: (item: QueueItem): void => {
      stmts.queueInsert.run({
        id: item.id,
        projectId: item.projectId,
        type: item.type,
        title: item.title,
        detail: item.detail,
        status: item.status,
        orderIdx: item.orderIdx,
        createdBy: item.createdBy,
        createdByName: item.createdByName,
        submitterId: item.submitterId ?? null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        externalKey: item.externalKey ?? null,
        source: item.source ?? null,
      });
    },
    /** genkiai-issue：按外部键取同项目内的那一条（全状态，含 archived —— upsert 认的就是"这条存不存在"）。 */
    getQueueItemByExternalKey: (projectId: string, externalKey: string): QueueItem | null => {
      const r = stmts.queueByExternalKey.get(projectId, externalKey) as QueueRow | undefined;
      return r ? toQueueItem(r) : null;
    },
    insertAnomalyQueueItem: (input: { id: string; projectId: string; title: string; detail: string; anomalyKey: string; createdAt: number }): { inserted: boolean; item: QueueItem } =>
      insertAnomalyQueueItem(input),
    /** T81 internal-only view: anomaly_key remains out of the client QueueItem protocol. */
    listActiveAnomalyQueueItems: (projectId: string): Array<{ item: QueueItem; anomalyKey: string }> =>
      (stmts.queueActiveAnomalies.all(projectId) as QueueRow[]).flatMap((row) =>
        row.anomaly_key ? [{ item: toQueueItem(row), anomalyKey: row.anomaly_key }] : [],
      ),
    updateQueueItem: (item: QueueItem): void => {
      stmts.queueUpdate.run({
        id: item.id,
        type: item.type,
        title: item.title,
        detail: item.detail,
        status: item.status,
        orderIdx: item.orderIdx,
        updatedAt: Date.now(),
        phase: item.phase ?? null,
        resumePhase: item.resumePhase ?? null,
        runLog: JSON.stringify(item.runLog ?? []),
        error: item.error ?? null,
      });
    },
    deleteQueueItem: (id: string): void => {
      stmts.queueDelete.run(id);
    },
    nextQueueOrder: (projectId: string): number => ((stmts.queueMaxOrder.get(projectId) as { m: number }).m ?? 0) + 1,
    /** 排到队首（genkiai-issue `--priority P0`）：order_idx 是 REAL，取现有最小值再减一即可，不必给全队列重编号。 */
    firstQueueOrder: (projectId: string): number => ((stmts.queueMinOrder.get(projectId) as { m: number }).m ?? 0) - 1,


    // device tokens（APNs 推送）
    usersForProject: (projectId: string): User[] => (stmts.usersForProject.all(projectId) as UserRow[]).map(toUser),
    registerDevice: (userId: string, token: string, platform: string): void => {
      const now = Date.now();
      stmts.deviceUpsert.run(token, userId, platform, now, now);
      // 5-2 · 登记后收口：每人只留最近用的 N 个 token，更旧的删掉（无界登记 = 推送扇出 + relay 内存 Set 膨胀）。
      stmts.devicePruneForUser.run(userId, userId, DEVICE_TOKENS_PER_USER_CAP);
    },
    devicesForUser: (userId: string): string[] => (stmts.devicesByUser.all(userId) as Array<{ token: string }>).map((r) => r.token),
    /** 2026-10-23 · Notify 同步：全部 APNs token（最近用的在前）。 */
    devicesAll: (): Array<{ token: string; userId: string; platform: string }> =>
      (stmts.devicesAll.all() as Array<{ token: string; user_id: string; platform: string }>).map((r) => ({ token: r.token, userId: r.user_id, platform: r.platform })),
    /** 回删掉的行数（2026-10-30 自节点 review：按人删时 0 = 这个 token 不在本人名下，调用方别再去 relay 撤别人的句柄）。 */
    deleteDevice: (token: string, userId?: string): number =>
      userId ? stmts.deviceDeleteForUser.run(token, userId).changes : stmts.deviceDelete.run(token).changes,

    // web push subscriptions（浏览器通知；与 device_tokens 平行的 web 端登记簿）。
    // 四调起登记带 site（页面 Origin）并**顺手清掉同人其他站点的订阅**——「哪个浏览器在用
    // 就保留哪个站」全自动化（T126 的手动按钮已按用户指令退役）；同站点其他设备不受影响。
    /**
     * 登记 / 续登一条浏览器订阅；返回同人其他站点被清掉的条数。
     * R8-T4-2 · 端点已登记在**别人**名下时，只有带着同一对密钥（同一个浏览器订阅的持有证明）才改绑 —— 同一浏览器换账号照常；
     * 只知道端点、拿自己密钥来抢的 ⇒ 返回 null（HTTP 回 409），原主人的订阅不动。
     */
    registerWebPush: (userId: string, sub: WebPushSub, site?: string | null): number | null => {
      const held = stmts.webPushByEndpoint.get(sub.endpoint) as { user_id: string; p256dh: string; auth: string } | undefined;
      const sameKey = (a: string, b: string): boolean => Buffer.from(a, "base64").equals(Buffer.from(b, "base64"));
      if (held && held.user_id !== userId && !(sameKey(held.p256dh, sub.p256dh) && sameKey(held.auth, sub.auth))) return null;
      const now = Date.now();
      stmts.webPushUpsert.run(sub.endpoint, userId, sub.p256dh, sub.auth, now, now, site ?? null);
      // site 缺省（直调库的测试/工具路径）不触发清理——自动清理只挂在带站点上下文的 HTTP 登记上
      if (!site) return 0;
      return stmts.webPushDeleteOtherSites.run(userId, sub.endpoint, site).changes;
    },
    webPushForUser: (userId: string): WebPushSub[] => stmts.webPushByUser.all(userId) as WebPushSub[],
    /** 2026-10-03 · 页面问「本浏览器登记上没有、我还在哪些站点有订阅」（`/api/web-push/status`）：只要端点与站点，不出密钥。 */
    webPushSitesForUser: (userId: string): Array<{ endpoint: string; site: string | null }> =>
      stmts.webPushSitesByUser.all(userId) as Array<{ endpoint: string; site: string | null }>,
    /** 全员广播用：一条语句取全部订阅（endpoint 是 PK，无需去重）。 */
    /** 2026-10-23 · Notify 同步：全部浏览器订阅带 userId（最近用的在前）。 */
    webPushAllByUser: (): Array<{ endpoint: string; userId: string; p256dh: string; auth: string }> =>
      (stmts.webPushAllByUser.all() as Array<{ endpoint: string; user_id: string; p256dh: string; auth: string }>).map((r) => ({ endpoint: r.endpoint, userId: r.user_id, p256dh: r.p256dh, auth: r.auth })),
    deleteWebPush: (endpoint: string, userId?: string): void => {
      if (userId) stmts.webPushDeleteForUser.run(endpoint, userId);
      else stmts.webPushDelete.run(endpoint);
    },
    /** T126 · 「只在本站点收通知」：删掉该用户**除 keepEndpoint 之外**的全部浏览器订阅，返回删了几条。
     *  为什么需要它：一个人在两个站点（本仓现状 = `zion.rsi.am` 直连 + `meng.rsi.am` 经入口云）
     *  各留一条订阅时，同一条通知会发两份，点到旧那份就打开旧站点。endpoint 是 push service 的
     *  URL、**不携带站点信息**，服务端无从分辨谁是"旧的"——所以口径是「保留调用方指名的那条」，
     *  由当前浏览器自己报上它的 endpoint。作用面严格三重收窄：只这张表、只这个 user、只这条之外。 */
    pruneOtherWebPush: (userId: string, keepEndpoint: string): number =>
      stmts.webPushDeleteOthers.run(userId, keepEndpoint).changes,

    // T165 · Library 策略行（library/policy.ts 的持久层；patch 语义 = 只覆盖给到的列）
    libraryPolicyAll: (): Array<{ kind: string; slug: string; tier: string | null; enabled: number | null }> =>
      stmts.libraryPolicyAll.all() as Array<{ kind: string; slug: string; tier: string | null; enabled: number | null }>,
    libraryPolicySet: (kind: string, slug: string, patch: { tier?: string | null; enabled?: boolean | null }): void => {
      const prev = stmts.libraryPolicyGet.get(kind, slug) as { tier: string | null; enabled: number | null } | undefined;
      const tier = patch.tier !== undefined ? patch.tier : (prev?.tier ?? null);
      const enabled = patch.enabled !== undefined ? (patch.enabled == null ? null : patch.enabled ? 1 : 0) : (prev?.enabled ?? null);
      stmts.libraryPolicyUpsert.run(kind, slug, tier, enabled, Date.now());
    },

    // 2026-09-17 · 共享域 DAO（domains/ 模块与 http/ws-hub/studio 按这些名字编码）
    listDomains: (): DomainRecord[] => (stmts.domainsAll.all() as DomainRow[]).map(toDomain),
    getDomain: (id: string): DomainRecord | null => {
      const r = stmts.domainGet.get(id) as DomainRow | undefined;
      return r ? toDomain(r) : null;
    },
    /** 建域。2026-09-17 review #16/#33：`domain_projects` 无外键，退役后若还有同 id 的成员残行（卡挂着期间域被退役、
     *  批准落到已删的 id 上），下一次同 id 建域会把这些残行当成员继承 —— 所以插行与清残行在**同一事务**里。 */
    createDomain: (input: { id: string; name: string; crossRead: boolean; createdBy: string }): DomainRecord => {
      const now = Date.now();
      db.transaction((domainId: string) => {
        stmts.domainProjectsClear.run(domainId);
        stmts.domainInsert.run(domainId, input.name, input.crossRead ? 1 : 0, input.createdBy, now, now);
      })(input.id);
      return { id: input.id, name: input.name, crossRead: input.crossRead, createdBy: input.createdBy, createdAt: now, updatedAt: now };
    },
    /** 改名 / 翻 crossRead；任一字段变更都碰 updated_at（席位指纹按 domainRevision 失效，这里只管持久化）。 */
    updateDomain: (id: string, patch: { name?: string; crossRead?: boolean }): void => {
      const r = stmts.domainGet.get(id) as DomainRow | undefined;
      if (!r) return;
      const name = patch.name ?? r.name;
      const crossRead = patch.crossRead === undefined ? !!r.cross_read : patch.crossRead;
      stmts.domainUpdate.run(name, crossRead ? 1 : 0, Date.now(), id);
    },
    /** 删域：成员关系 cascade 清掉（目录由 domains/dir.ts retireDomainDir 改名封存，不在这里动盘）。 */
    deleteDomain: (id: string): void => {
      db.transaction((domainId: string) => {
        stmts.domainProjectsClear.run(domainId);
        stmts.domainDelete.run(domainId);
      })(id);
    },
    setDomainProjects: (id: string, projectIds: string[]): void => {
      db.transaction((domainId: string, ids: string[]) => {
        stmts.domainProjectsClear.run(domainId);
        const now = Date.now();
        for (const pid of ids) stmts.domainProjectAdd.run(domainId, pid, now);
      })(id, projectIds);
    },
    addDomainProject: (id: string, projectId: string): void => {
      stmts.domainProjectAdd.run(id, projectId, Date.now());
    },
    removeDomainProject: (id: string, projectId: string): void => {
      stmts.domainProjectDel.run(id, projectId);
    },
    domainsOfProject: (projectId: string): DomainRecord[] => (stmts.domainsOfProject.all(projectId) as DomainRow[]).map(toDomain),
    projectsOfDomain: (id: string): string[] => (stmts.domainProjectsOf.all(id) as Array<{ project_id: string }>).map((r) => r.project_id),
    /** 项目删除时的连带清行（deleteProjectData 事务内已调；单独暴露给需要独立清理的路径）。 */
    domainProjectsClearProject: (projectId: string): void => {
      stmts.domainProjectsClearProject.run(projectId);
    },

    // 2026-09-24 · 单元登记表 DAO（units/registry.ts 是唯一调用方：分号 / 退役 / 镜像都在那边）
    unitRows: (): UnitRow[] => stmts.unitAll.all() as UnitRow[],
    unitLive: (kind: UnitKind, id: string): UnitRow | null => (stmts.unitLive.get(kind, id) as UnitRow | undefined) ?? null,
    unitMaxNum: (): number => Number((stmts.unitMaxNum.get() as { n: number }).n) || 0,
    unitInsert: (row: Omit<UnitRow, "deleted_at">): void => {
      stmts.unitInsert.run(row.num, row.kind, row.id, row.uid, row.created_at);
    },
    unitRetire: (num: number, at: number): boolean => stmts.unitRetire.run(at, num).changes > 0,
    // ── studio split 1-4 · 项目清单 DAO（projects.ts 的 ProjectRegistry 是唯一调用方：内存镜像与这张表同步写） ──
    projectRows: (): ProjectRow[] => stmts.projectRowsAll.all() as ProjectRow[],
    projectInsert: (row: ProjectRow): void => {
      stmts.projectRowInsert.run(row.id, row.name, row.created_at, row.last_seen_at, row.state);
    },
    projectDelete: (id: string): boolean => stmts.projectRowDelete.run(id).changes > 0,
    /** 一批行改状态（一个事务）；`seenAt` 非空 ⇒ 顺带记「这一刻见到了目录」，空 ⇒ last_seen_at 原样留着。 */
    projectSetState: (ids: readonly string[], state: ProjectState, seenAt: number | null): void => {
      db.transaction((list: readonly string[]) => {
        for (const id of list) stmts.projectRowState.run(state, seenAt, id);
      })(ids);
    },
    // ── 决议 38 · root 通道放行 / 审计 ──
    seatRootGrantInsert: (row: Omit<SeatRootGrantRow, "used_at" | "revoked_at" | "revoked_by">): void => {
      stmts.seatRootGrantInsert.run(row.id, row.project_id, row.kind, row.command_key, row.argv_preview, row.cwd, row.approved_by, row.approved_by_name, row.approved_at, row.expires_at);
    },
    seatRootGrant: (id: string): SeatRootGrantRow | null => (stmts.seatRootGrantGet.get(id) as SeatRootGrantRow | undefined) ?? null,
    /** 本项目此刻生效的时间窗（未撤销、未到期；到期最晚的那条）。 */
    seatRootActiveWindow: (projectId: string, now: number): SeatRootGrantRow | null => (stmts.seatRootWindow.get(projectId, now) as SeatRootGrantRow | undefined) ?? null,
    /** 与命令键匹配、未用过、未撤销、未到期的一次性放行（最早批的先用）。 */
    seatRootMatchOnce: (projectId: string, commandKey: string, now: number): SeatRootGrantRow | null =>
      (stmts.seatRootOnce.get(projectId, commandKey, now) as SeatRootGrantRow | undefined) ?? null,
    /** 原子消费一次性放行：并发两条同命令只有一条拿到 true。 */
    seatRootConsume: (id: string, at: number): boolean => stmts.seatRootConsume.run(at, id).changes > 0,
    /** 撤销（只对还生效的：未撤销、未用掉、未到期）。 */
    seatRootRevoke: (id: string, at: number, byUserId: string): boolean => stmts.seatRootRevoke.run(at, byUserId, id, at).changes > 0,
    /** 生效中的放行：时间窗 + 未用的 once；`projectId` 空 = 全部项目（Status 页）。 */
    seatRootActiveGrants: (projectId: string | null, now: number): SeatRootGrantRow[] =>
      (projectId ? stmts.seatRootActive.all(projectId, now) : stmts.seatRootActiveAll.all(now)) as SeatRootGrantRow[],
    seatRootAuditInsert: (row: SeatRootAuditRow): void => {
      stmts.seatRootAuditInsert.run(row.id, row.project_id, row.ts, row.seat, row.origin, row.actor_id, row.actor_name, row.argv_preview, row.cwd, row.target_user, row.wrapper, row.result, row.grant_id, row.decided_by, row.ask_id, row.reason);
    },
    seatRootAuditRecent: (projectId: string, limit: number): SeatRootAuditRow[] => stmts.seatRootAuditRecent.all(projectId, limit) as SeatRootAuditRow[],
    /** 保留期外的审计与放行（到期时刻早于 `before`）一并清掉；返回删了几行。 */
    seatRootPurge: (before: number): number => stmts.seatRootAuditPurge.run(before).changes + stmts.seatRootGrantPurge.run(before).changes,
    // W6（决议 40 ⑦）· 按项目 token 台账（小时桶 upsert / 窗口聚合 / 清旧）
    tokenUsageAdd: (projectId: string, provider: string, channel: string, hour: number, input: number, output: number, at: number): void => {
      stmts.tokenUsageAdd.run(projectId, provider, channel, hour, input, output, at);
    },
    tokenUsageSince: (hour: number, channel: string): TokenUsageRow[] => stmts.tokenUsageSince.all(hour, channel) as TokenUsageRow[],
    tokenUsagePrune: (beforeHour: number): number => stmts.tokenUsagePrune.run(beforeHour).changes,
    // 2026-10-28 · 演示账号每日花费（demo-user.ts 是唯一写者）
    demoSpendAdd: (day: string, usd: number, at: number): void => {
      db.prepare("INSERT INTO demo_spend (day, usd, updated_at) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET usd = usd + excluded.usd, updated_at = excluded.updated_at").run(day, usd, at);
      db.prepare("DELETE FROM demo_spend WHERE day < ?").run(new Date(at - 30 * 86_400_000).toISOString().slice(0, 10));
    },
    demoSpendOf: (day: string): number => Number((db.prepare("SELECT usd FROM demo_spend WHERE day = ?").get(day) as { usd: number } | undefined)?.usd ?? 0),

    // ── 2026-10-10 · Assistant 邮箱（staff/mail.ts 是唯一写者；原文文件的增删也在那边） ──
    mailboxOf: (userId: string): MailboxRow | null => (stmts.mailboxOf.get(userId) as MailboxRow | undefined) ?? null,
    mailboxByAddress: (address: string): MailboxRow | null => (stmts.mailboxByAddress.get(address) as MailboxRow | undefined) ?? null,
    mailboxes: (): MailboxRow[] => stmts.mailboxAll.all() as MailboxRow[],
    mailboxActiveCount: (): number => Number((stmts.mailboxActiveCount.get() as { n: number }).n) || 0,
    /** 写 pending 行；地址 / user_id 撞了 ⇒ false（UNIQUE 约束，由调用方先查表给出具体错误码，这里只兜竞态）。 */
    mailboxInsertPending: (userId: string, local: string, address: string, at: number): boolean => {
      try {
        stmts.mailboxInsertPending.run(userId, local, address, at, newId("mb"));
        return true;
      } catch {
        return false;
      }
    },
    /** pending → active（只翻 pending 行：行已被删掉（离开、对账丢弃）⇒ 0 行 ⇒ false）。 */
    mailboxActivate: (userId: string, address: string, ruleId: string | null, at: number): boolean => stmts.mailboxActivate.run(at, ruleId, address, userId).changes > 0,
    mailboxDelete: (userId: string): boolean => stmts.mailboxDelete.run(userId).changes > 0,
    mailInsert: (row: MailMessageRow): void => {
      stmts.mailInsert.run(row.id, row.user_id, row.dir, row.from_addr, row.to_addr, row.subject, row.snippet, row.date, row.raw_path, row.raw_bytes, row.read_at, row.created_at);
    },
    mailGet: (userId: string, id: string): MailMessageRow | null => (stmts.mailGet.get(userId, id) as MailMessageRow | undefined) ?? null,
    mailList: (userId: string, limit: number, unreadOnly: boolean): MailMessageRow[] =>
      (unreadOnly ? stmts.mailListUnread : stmts.mailList).all(userId, limit) as MailMessageRow[],
    /** 这只邮箱里排在 `cursor` 那封之后（更早）的至多 `limit` 封，次序与 `mailList` 相同。游标是调用方从同一只邮箱里取出的那一行。 */
    mailListBefore: (userId: string, cursor: Pick<MailMessageRow, "created_at" | "id">, limit: number): MailMessageRow[] =>
      stmts.mailListBefore.all(userId, cursor.created_at, cursor.created_at, cursor.id, limit) as MailMessageRow[],
    mailMarkRead: (userId: string, id: string, at: number): boolean => stmts.mailMarkRead.run(at, userId, id).changes > 0,
    mailUnreadCount: (userId: string): number => Number((stmts.mailUnreadCount.get(userId) as { n: number }).n) || 0,
    mailAllOf: (userId: string): MailMessageRow[] => stmts.mailAllOf.all(userId) as MailMessageRow[],
    mailDeleteAllOf: (userId: string): number => stmts.mailDeleteAllOf.run(userId).changes,
    mailDeleteOne: (id: string): boolean => stmts.mailDeleteOne.run(id).changes > 0,
    /** 保留期扫除的候选：早于 `before` 的全部 + 每人超出 `cap` 封的最旧那批（去重）。删除由调用方逐行做（先原文后行）。 */
    mailRetentionVictims: (before: number, cap: number): MailMessageRow[] => {
      const out = new Map<string, MailMessageRow>();
      for (const r of stmts.mailOlderThan.all(before) as MailMessageRow[]) out.set(r.id, r);
      for (const u of stmts.mailUsersOverCap.all(cap) as Array<{ user_id: string }>) {
        for (const r of stmts.mailBeyondCap.all(u.user_id, cap) as MailMessageRow[]) out.set(r.id, r);
      }
      return [...out.values()];
    },

    // ── studio split 1-3 · 接入端会话落账（engine/seat-journal.ts 是唯一写者） ──
    seatSessionInsert: (row: SeatSessionRow): void => {
      stmts.seatSessionInsert.run(row.ch, row.machine_id, row.kind, row.project_id, row.turn_id, row.turn_off, row.started_at, row.seen_out, row.seen_err, row.tag, row.updated_at);
    },
    /** 追加轮内行与推进偏移同一个事务：崩在两步之间也不会出现「偏移过了、行没存」的缺口。 */
    seatSessionCheckpoint: (ch: string, cp: SeatCheckpoint, at: number): void => {
      db.transaction(() => {
        if (cp.clearOutput) stmts.seatOutputClear.run(ch);
        for (const r of cp.append) stmts.seatOutputAppend.run(ch, r.off, r.span, r.data);
        stmts.seatSessionCheckpoint.run(cp.seenOut, cp.seenErr, cp.turnId, cp.turnOff, cp.tag, at, ch);
      })();
    },
    seatSessions: (): SeatSessionRow[] => stmts.seatSessionAll.all() as SeatSessionRow[],
    /** 轮内行的一页（`off ∈ [from, before)`，按偏移排好，至多 `limit` 行）：接回时分页从轮起点重放，不一次读进整轮。 */
    seatOutputPage: (ch: string, from: number, before: number, limit: number): SeatOutputRow[] => stmts.seatOutputPage.all(ch, from, before, limit) as SeatOutputRow[],
    seatSessionDelete: (ch: string): void => {
      db.transaction(() => {
        stmts.seatOutputClear.run(ch);
        stmts.seatSessionDelete.run(ch);
      })();
    },

    // kv
    kvGet: (key: string): string | null => (stmts.kvGet.get(key) as { value: string } | undefined)?.value ?? null,
    kvSet: (key: string, value: string): void => {
      stmts.kvSet.run(key, value);
    },
    kvDel: (key: string): void => {
      stmts.kvDel.run(key);
    },
    /** 前缀扫描（启动对账用，如 cli-pid:*）。prefix 中的 LIKE 元字符按字面转义。 */
    kvByPrefix: (prefix: string): Array<{ key: string; value: string }> =>
      stmts.kvByPrefix.all(`${prefix.replace(/[\\%_]/g, "\\$&")}%`) as Array<{ key: string; value: string }>,
    /** New Chat 截点（0 = 从未重开）。所有消息读取面（快照/REST 分页/助手转写）
     *  必须经此单一访问器——键名或表示法一旦漂移，旧对话会漏回某个视图。 */
    chatCutOf: (projectId: string): number =>
      Number((stmts.kvGet.get(`chat-cut:${projectId}`) as { value: string } | undefined)?.value) || 0,
  };
}
