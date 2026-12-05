import { projectCodeTree } from "./project-code.js";
import { normalizeStoredProjectSettings, parseProjectSettings, projectDefaults, describeSettingsChange, repairStoredProjectSettings, settingsChangeScope } from "./project-settings.js";
/**
 * HTTP 层 — REST API + /internal/ask（仅回环）+ web/dist 静态托管（SPA 兜底）。
 * 手写极简路由，零框架依赖。
 */
// 拆分 1-6 / 1-7：这里剩下的 node:fs 只碰控制面自己的路径 —— 声纹（<dataDir>/voiceprints）、口述临时文件（os.tmpdir()）、
// web dist。租户树（uploads 分区 / 公司知识库 / 共享域）一律经 unitFsFor（上传 / 下载 / 删除 / 孤儿清扫全部 async）。
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { freemem, loadavg, tmpdir } from "node:os";
import { BlockList, isIP } from "node:net";
import { resolveInsideRoot, type ContainedFile } from "./fs-contain.js";
import { staticCacheControl } from "./static-cache.js";
import { pipeline, type Readable } from "node:stream";
import { readPathDenied } from "./control-paths.js";
import { platformFs, platformTopFs, unitFsFor, type UnitFileIdent, type UnitFs } from "./units/fs.js";
import { attachmentIdOf, attachmentRef, finalizeUploadFile, openAttachment, prepareUploadPartition, uploadEntry, UploadPartitionMissingError } from "./attachments.js";
import type { BuildVersion } from "./build-version.js";
import type { BackupService } from "./backup.js";
import { RelayCallError, type RelayAdmin } from "./relay-admin.js";
import { handleOpsApi } from "./ops-api.js";
import { handleAdminApi, revokeUserSessions, sessionActorNow } from "./admin-api.js";
import type { PushRelayClient } from "./push-relay-client.js";
import type { LocalNotify } from "./notify-local.js";
import { noteDeviceRegistered } from "./push.js";
import { handlePushNodeApi } from "./push-node-api.js";
import { handleLocalNotify } from "./notify-local.js";
import { handleAssistDownload } from "./assist-dl.js";
import type { LocalTiming } from "./relay-admin.js";
import type { HostReadings } from "./host-readings.js";
import type { HostPlan } from "./relay-client.js";
import { tenantQuotaStatus } from "./engine/run-gate.js";
import { isSpaceAdmin } from "./owner-notify.js";
import { LibraryFolderError, bumpLibraryFolderRevision, libraryDelete, libraryMkdir, libraryRename, libraryTree, libraryUploadTarget, resolveLibraryFile, type LibraryUploadHandle } from "./library/folder.js";
import { recordCustomChange, recordCustomCreator } from "./library/custom-audit.js";
import { emptySkillImportStages } from "./library/skill-import.js";
import { libraryPolicy } from "./library/policy.js";
import {
  DOMAIN_NAME_MAX,
  DomainFolderError,
  bumpDomainRevision,
  domainDelete,
  domainDir,
  domainDirExists,
  domainMkdir,
  domainRename,
  domainTree,
  domainUploadTarget,
  ensureDomainDir,
  resolveDomainFile,
  retireDomainDir,
  slugifyDomainName,
  type DomainUploadHandle,
} from "./domains/index.js";
import { domainCapRefusal } from "./units/lifecycle.js";
import { unitScopeOf } from "./units/registry.js";
import { anyMatlabRemoteConfigured, clearTenantMatlabRemote, matlabRemoteStatus, saveTenantMatlabRemote } from "./matlab-remote.js";
import { clearElevenLabsKey, elevenLabsConfigured, elevenLabsKeyStatus, saveElevenLabsKey } from "./elevenlabs-key.js";
import { DEFAULT_CHAT_ROOM, NON_HUMAN_CHAT_AUTHORS, TASK_ROOM, isTeamVoice, peerSuggestionOf, type ChatMessage } from "@genkiai-studio/shared/types";
import { parseStaffRoom, staffRoomKey } from "@genkiai-studio/shared/protocol";
import { iphoneAllowedFor, iphoneRoomOf, parseIphoneRoom } from "@genkiai-studio/shared/staff";
import { iphoneRoomAlive, revokeDepartedIphoneRooms } from "./plugins.js";
import { activeDemoBudget, DEMO_BLOCKED_STAFF_TOOLS, DEMO_REFUSED_MESSAGE, demoHttpRefusal, isDemoUser } from "./demo-user.js";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join, normalize, resolve } from "node:path";
import type { ClaudeAccountsMeta, CliAccountsMeta, GateId, QueueItem, Staff, User, VoiceWeekBudget } from "@genkiai-studio/shared/types";
import type { DictationTakeReceipt } from "@genkiai-studio/shared";
import { VOICEPRINT_NAME_MAX } from "@genkiai-studio/shared/meeting";
import { MEETBOT_MY_VOICE_PATH, MEETBOT_MY_VOICE_SAMPLE_PATH, MEETBOT_VOICE_CAP_BYTES, meetBotVoiceLang } from "@genkiai-studio/shared/meetbot";
import { MY_VOICE_UPLOAD_MS, MyVoiceError, type MyVoices, type MyVoiceTicket } from "./meetbot/my-voice.js";
import { checkInstruction, MAX_ASK_QUESTIONS, TRANSLATE_MAX_CHARS, TRANSLATE_MAX_TEXTS } from "@genkiai-studio/shared/limits";
import { resolveClaudeEffort } from "@genkiai-studio/shared/effort";
import { platformSkillsDir, type StudioConfig } from "./config.js";
import { claudeLoginCommand, currentClaudeConfigDir, isClaudeAccountId, readClaudeAccounts } from "./claude-account.js";
import { codexLoginCommand, currentCodexHome, readCodexAccounts } from "./codex-account.js";
import { currentGeminiDir, geminiAccountQuota, geminiLoginCommand, readGeminiAccounts } from "./gemini-account.js";
import { cachedAccountsQuota, getAccountsQuota } from "./account-usage.js";
import { manageCliAccount, providerUnavailable, staleSeats, switchCliAccount } from "./cli-credentials.js";
import { cancelCliLogin, cliLoginViewOf, startCliLogin, submitCliLoginCode } from "./cli-login.js";
import { ModelConfigError, modelCatalogForMeta, modelConfig, selectableCatalog, type ModelConfigStore } from "./model-config.js";
import { reviewProviders } from "./models.js";
import { AiBillingError, type AiBilling } from "./ai-billing.js";
import type { PhaseManager } from "./engine/phase.js";
import type { StudioDb } from "./db.js";
import { AuthError, type AuthService, isLoginName, relayBaseOriginFromHost, AUTH_BUSY_MESSAGE } from "./auth.js";
import { sanitizeProjectName, type ProjectRegistry, type ProjectRemoval } from "./projects.js";
import { isReservedProjectId } from "./remote-assist/host-table.js";
import type { OwnerNote, OwnerNoteResult } from "./owner-notify.js";
import type { NodeAutoUpdater } from "./node-auto-update.js";
import { withdrawalReason, type AskRegistry, type AskSeat } from "./internal-ask.js";
import { enrollVoicePrintAudio, removeTeamVoicePrints, removeVoicePrintAudio, voicePrintDir } from "./meeting/voiceprint.js";
import { admitInternalAsk, admitInternalBugFile, admitInternalCron, admitInternalQueue, admitSeatRoot, type ChatTurnRegistry, type ServerAskAttribution } from "./chat/chat-turns.js";
import { normalizeSeatRootCommand, SEAT_ROOT_GRANT_TTL_MS, seatRootActorId, subtreeVerdict } from "./seat-root.js";
import type { SeatRootGate } from "./seat-root-gate.js";
import { SEAT_TOKEN_HEADER } from "@genkiai-studio/shared/agent-protocol";
import { internalRouteOf, scopeFromSessionKey, type InternalRoute } from "./internal-routes.js";
import { VouchRegistry, vouchRecorded } from "./vouch-credential.js";
import { handleRemoteAssistHost, handleRemoteAssistInternal, handleRemoteAssistProject } from "./remote-assist/routes.js";
import { handlePanelInternal, handlePanelPage, type PanelAdmitFacts } from "./panel/routes.js";
import type { PanelManager } from "./panel/manager.js";
import { RemoteAssistError } from "./remote-assist/manager.js";
import type { RemoteAssistManager } from "./remote-assist/manager.js";
import { SEAT_TOKEN_REFUSAL_TEXT, seatTokens, type SeatTokenAuthority } from "./seat-token.js";
import { PLATFORM_TOKEN_HEADER, platformCallerValid } from "./platform-caller.js";
import { isFromOwnRelayTunnel } from "./relay-proof.js";
import { deliverRootGrant, type RootGrantDelivery } from "./agent-client/boot.js";
import { READ_FILE_MAX_BYTES } from "./agent-client/fs.js";
import { isLoopbackAddress } from "./loopback.js";
import {
  approvedQueueItemIds,
  QueueConfirmationStore,
  queueConfirmationQuestions,
} from "./chat/queue-confirmation.js";
import type { DevicePreviewManager } from "./preview/device/device-preview-manager.js";
import type { DevicePreviewProxy } from "./preview/device/device-preview-proxy.js";
import type { WebPreviewManager } from "./preview/web/web-preview-manager.js";
import type { WebPreviewProxy } from "./preview/web/web-preview-proxy.js";
import { DeviceError } from "./preview/device/device-errors.js";
import { hasIosApp } from "./preview/device/ios-app-detect.js";
import { detectWebApp } from "./preview/web/web-app-detect.js";
import { gitBranches, gitCheckout, gitCommitPatch, gitDiscardAll, gitDiscardFile, gitFileDiff, gitIgnoreAdd, gitLog, gitStatusView, resolveWorktree } from "./git-view.js";
import type { Hub } from "./ws-hub.js";
import { liveViewFingerprint, type LiveViewManager } from "./live-view.js";
import type { PhoneViewManager } from "./phone-view.js";
import { BROWSER_STATE_WORK_OUTCOMES, browserStateAction, browserStateReason, type BrowserStateNote } from "./cloak-browser-state.js";
import { agentCloakUpstream } from "./cloak-upstream.js";
import { InterruptedError, engineLockedUserText, type ProjectSessionManager } from "./engine/project-session.js";
import type { ProjectNotifier } from "./notify-project.js";
import { PLAN_CONTINUE_RE, stripProtocolMarkers } from "./engine/prompts.js";
import type { AutoRunOrchestrator } from "./orchestrator/auto-run.js";
import { fromB64Any, type WebPushService } from "./web-push.js";
import { buildManualReviewPrompt } from "./engine/prompts.js";
import { submitterDirective } from "./orchestrator/templates.js";
import { requesterClockLine } from "./requester-time.js";
import { newId } from "./ids.js";
import { readCliVersionHealth } from "./engine/cli-version.js";
import { classifyHandlerError, gitInFlight } from "./git-exec.js";
import { seatMachinePaths } from "./engine/seat-files.js";
import { createLogger, withFields } from "./log.js";
import { isAmbientWrite, originVerdict } from "./origin-gate.js";
import { BROWSER_CONSENT_ALLOW, BROWSER_CONSENT_DENY, BROWSER_CONSENT_HEADER, BrowserAccess, type BrowserTurn, type TurnMailBinding } from "./browser-access.js";
import { emitHttpTiming, newHttpTiming, noteHttpPathEvent, type HttpTiming } from "./http-slow.js";
import { archivedQueuePage, parseArchivedPageQuery } from "./queue-wire.js";
import { buildQueueListPage, parseQueueListQuery, truncateText, QUEUE_LIST_DEFAULT_LIMIT, QUEUE_LIST_DETAIL_MAX, QUEUE_LIST_MAX_LIMIT } from "./queue-list.js";
import { getCliUsageSnapshot, scopeCliUsage } from "./cli-usage.js";
import { buildCarryOverAudit, T47_STARTED_AT } from "./quality/carry-over-audit.js";
import { parseAnomalyInput } from "./anomaly-bug.js";
import { anomalyAnchorText } from "./anomaly-evidence.js";
import { suppressesAnomalyFiling, type AnomalyTriageRequest, type AnomalyTriageResult } from "./anomaly-triage.js";
import type { AssistantCardBinding, StaffManager } from "./staff/manager.js";
import { ASSISTANT_SEARCH_QUERY_MAX, assistantSearch, contextAnchorOf, messageContext, pageLimit } from "./staff/search.js";
import type { MailHttpResult, MailPerson, MailService } from "./staff/mail.js";
import { VoicePlatformError } from "./voice/platform.js";
import { SpeechError, type SpeechService } from "./voice/speech.js";
import { normalizeAutoInputItems, type AutoInputStore } from "./auto-input-store.js";
import { redactForLog, redactSecrets, redactUrlForLog } from "@genkiai-studio/shared/redact";
import { agentStatus, pullAgentLogTail } from "./status-agent.js";
import { reapProjectRuntime } from "./project-reaper.js";

const log = createLogger("http");

/** T293 · 一条同域建议的正文上限（字符）：建议是一段话，长材料放进共享域目录再指过去。 */
export const SUGGEST_TEXT_MAX = 8000;

/** T61 · git view 慢行门槛：≥ 此值的成功行仍留 info（"服务端/git 慢"是信号）。 */
export const SLOW_GIT_VIEW_MS = 1000;

/** T61 · git view 记什么级别：**2xx 且快（<1s）** → debug（out 里最吵的一条降噪）；
 *  慢行（≥1s）或非 2xx → info（分别是"服务端/git 慢"与"出错了"，一条不许降）。
 *  判据是两条同时成立才降——只看 status 会藏掉慢的成功行、只看 ms 会藏掉快的 500。 */
export function gitViewLogLevel(status: number, ms: number): "debug" | "info" {
  const okStatus = status >= 200 && status < 300;
  return okStatus && ms < SLOW_GIT_VIEW_MS ? "debug" : "info";
}

/** 单个附件总上限（2026-09-12 Ethan：200MB → **2GB**；与 shared `UPLOAD_MAX_BYTES` 同值 —— 客户端先筛、服务端 begin / 单请求都再拦）。
 *  Cloudflare 单请求体 100MB 的墙不受影响：客户端过 48MB 就分片（每片 ≤ 64MB），大文件只有分片路径能到这里。 */
const UPLOAD_CAP_BYTES = 2 * 1024 * 1024 * 1024;
/** 413 文案里的上限：≥ 1GB 用 GB 说，其余 MB。 */
function uploadCapLabel(bytes: number): string {
  return bytes >= 1024 * 1024 * 1024 ? `${Math.round((bytes / 1024 / 1024 / 1024) * 10) / 10}GB` : `${Math.round(bytes / 1024 / 1024)}MB`;
}
/** B27 · git view 慢行阈值：超过它（或发生降级）时日志行带 segMs/degraded 归因载荷。
 *  `STUDIO_GIT_SLOW_MS` 为**测试专用**覆写（冒烟缩到秒级），生产默认 5s。 */
const GIT_SLOW_MS = (() => {
  const v = Number(process.env["STUDIO_GIT_SLOW_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 5_000;
})();
/** 声纹样本的上限：10 秒单声道撑死几百 KB，25MB 已经是 250 倍余量。
 *  单独一条是因为这条路**先落盘再判**，吃 200MB 那条等于允许往盘上写 200MB 的"样本"。 */
const VOICE_SAMPLE_CAP_BYTES = 25 * 1024 * 1024;
const DOC_WHITELIST = new Set(["STATUS.md", "STEP.md", "PLAN.md", "DESIGN.md", "VERIFY.md", "AUDIT.md", "README.md"]);
// 模型白名单收敛在 models.ts（config env 归一化 / db 启动迁移与这里三处共用）
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  // pdf.js 的 worker 以 .mjs 资产随 web 构建发布（FileViewer 走 workerSrc 起模块 worker）；
  // 缺这条会被兜底成 octet-stream，模块 worker 被浏览器按 MIME 拒载
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".map": "application/json",
  // Teams 参会的音色试听样本（web/public/meetbot-voices/）。缺这条是 octet-stream，有的播放器按类型拒播
  ".mp3": "audio/mpeg",
};
/** 聊天附件可 inline 直显的类型（按扩展名判定，不信客户端上报的 mime）。
 *  svg/html 有脚本执行面，刻意不在列 —— 未列出的一律 octet-stream 强制下载。 */
const ATTACHMENT_VIEW_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
};

export interface HttpDeps {
  cfg: StudioConfig;
  /** 同源闸的放行名单（origin-gate.ts；`buildOriginAllowlist`）。缺席 = 只认「Origin 的宿主 == Host」。 */
  originAllow?: ReadonlySet<string>;
  /** 按人云浏览器的准入（browser-access.ts）：网关策略（studio.ts）与这里的 restore / 同意卡吃同一个实例 —— 同意记在它身上。缺席 = 就地建一个（冒烟）。 */
  browserAccess?: BrowserAccess;
  /** 担保凭据表（vouch-credential.ts）：`/internal/vouch/claim` 发、AI 入口的队列 / 定时写入验。studio.ts 给的那一个同时交给对话轮表与
   *  StaffManager（各自的键退役时 forget）。缺席 = 就地建一个（冒烟）。 */
  vouch?: VouchRegistry;
  db: StudioDb;
  auth: AuthService;
  registry: ProjectRegistry;
  asks: AskRegistry;
  devicePreview: DevicePreviewManager;
  deviceProxy: DevicePreviewProxy;
  webPreview: WebPreviewManager;
  webProxy: WebPreviewProxy;
  hub: Hub;
  /** 远程协助（remote-assist/manager.ts）：租户自己机器上的 genkiai-assist。缺席（冒烟桩）⇒ 三组路由 404 / 503、`preview-caps.remote` 为 false。 */
  remoteAssist?: RemoteAssistManager | null;
  /** T351 · 聊天里的 HTML 面板（panel/manager.ts）。缺席 = 这台 Studio 没装配（冒烟里手搭的 deps）⇒ 两个入口都回 404。 */
  panels?: PanelManager | null;
  /** Teams 参会 ·「我的声音」（meetbot/my-voice.ts）。缺席 = 没装配 ⇒ `GET` 回「不提供」，写入回 404。 */
  myVoices?: MyVoices | null;
  /** T229 grade#1 · 第二个持票 WS 端点（/ws/liveview）的踢票口；冒烟的桩 deps 可不给。 */
  liveView?: Pick<LiveViewManager, "revokeToken">;
  /** 2026-11-21 · 第三个持票 WS 端点（/ws/phoneview，成员 iPhone 插件的手机实时画面）：登出 / 删人 / 改密与 /ws/liveview 一起踢；
   *  成员删掉自己的 iPhone 连接时先关这间房（`closeRoom`）。冒烟的桩 deps 可不给。 */
  phoneView?: Pick<PhoneViewManager, "revokeToken" | "revokeUser" | "closeRoom">;
  sessions: ProjectSessionManager;
  /** 对话席轮的 nonce 表（与引擎那张分家）——`/internal/ask` 与 `/internal/cron/*` 认它，
   *  `/internal/gate` 不认（批准会切阶段，那是引擎席的东西）。 */
  chatTurns: ChatTurnRegistry;
  /** 2026-09-25 决议 38 · 席位 root 通道的放行状态机（审批卡 / 时间窗 / 一次性放行 / 审计）。 */
  seatRoot: SeatRootGate;
  /** 2-1 · 席位会话 token 的铸验者（`/internal/*` 准入）。缺省 ⇒ 进程单例（studio.ts 启动时装）；两者都没有 ⇒ 席位路由一律 401（不装 ≠ 不验）。 */
  seatTokens?: SeatTokenAuthority | null;
  /** 5-2 · 平台回环调用方的 key（platform-caller.ts）：`/internal/owner-notify` 与无席位 token 的浏览器态 save 只认它。不给 ⇒ 这两处一律 401（不装 ≠ 不验）。 */
  platformCallerKey?: Buffer | null;
  /** 2-2 · root 审批放行之后把 `root.grant` 送到会话所在的接入端（缺省 agent-client/boot.ts `deliverRootGrant`）；冒烟注入桩。 */
  rootGrant?: (grant: RootGrantDelivery) => Promise<void>;
  /** 3-5 · `/internal/browser-state` 过了鉴权之后的 CDP 半（缺省 cloak-browser-state.ts `browserStateAction`，经接入端的 cloak 隧道）；冒烟注入桩。 */
  browserState?: typeof browserStateAction;
  phase: PhaseManager;
  orchestrator: AutoRunOrchestrator;
  webPush: WebPushService;
  meta: { tailnetHost: string | null; version: string };
  /** T81 semantic gate. Main wires the real one-shot Dev-model runner; smoke injects a deterministic runner. */
  triageAnomaly: (request: AnomalyTriageRequest) => Promise<AnomalyTriageResult>;
  /** T109 面A：staff 席位编队（seatKey 验身 + 工具后端二次 ACL）。 */
  staff: StaffManager;
  /** T125 · 主机级事件（服务重启完成 / 普通启动 / QA 子进程结果）推给 Studio 创作者。
   *  收件人解析住在 `owner-notify.ts`（邮箱字面量绝不进代码），这里只做回环闸与形状校验。 */
  ownerNotify: (note: OwnerNote) => OwnerNoteResult;
  /** 2026-09-18 · Diff 面板 Review 按钮那一轮的**收尾推送**（push-policy ⑨）：收件人 = 点按钮的人（`notifyAskers` 收窄、
   *  认不出回全员、静音不推）。缺省不给（冒烟的桩 deps）⇒ 只落日志不推。 */
  notifier?: Pick<ProjectNotifier, "notifyAskers">;
  /** T109 面B：relay 主机连接器（team 主机形态；直连部署为 null）。
   *  设备注册路由用它把通用 app 的 device token 随手上云登记。 */
  relayClient: { registerApnsToken: (token: string) => void; unregisterApnsToken: (token: string) => void } | null;
  /** 2026-10-23 · Notify：设备 / 浏览器订阅登记一变就把登记簿推给 relay（notify-sync.ts）；没接 relay ⇒ null。 */
  notifySync?: { schedule(reason: string): void } | null;
  /** T157 · 本机版本（发布产物 version.json / dev-<sha>）。 */
  build: BuildVersion;
  /** T157 · 备份层（租户机才有；母舰为 null ⇒ 备份接口 404）。 */
  backup: BackupService | null;
  /** T157 · 母舰的 relay 管理面（租户表 / Push updates）；非管理者 Studio 为 null。 */
  relayAdmin: RelayAdmin | null;
  /** 2026-10-10 · 成员邮箱（staff/mail.ts；research/asst-mailbox-plan-2026-10-10.md）。缺席 / null ⇒ 激活 503 `mail_unavailable`、邮件工具 503。 */
  mail?: MailService | null;
  /** T285 · ops 面的本机读数（`/api/ops/status.host`）；缺席 ⇒ 不给 */
  hostReadings?: HostReadings;
  /** 2026-09-22 · Space 的 Model configuration（claude/codex 名单 + 自建端点）。缺省 ⇒ 进程单例（studio.ts 启动时 init 的那份）。 */
  modelConfig?: ModelConfigStore;
  /** 2026-10-25 · AI 计费方式（平台额度 / 订阅账号，ai-billing.ts）。缺省不给（冒烟的桩 deps）⇒ `/api/meta` 没有 aiBilling、路由 404。 */
  aiBilling?: AiBilling;
  /** 2026-09-09 · 单人口述转写（音频文件 → 文本，经平台网关的 Gemini 3.x Flash）。
   *  缺省不给（冒烟的桩 deps）⇒ `/voice/dictate` 回 503。 */
  dictate?: (opts: { file: string; user: { id: string; email?: string | null }; takeId?: string; onUpstream?: (ms: number) => void }) => Promise<string>;
  /** R8-CQ-1 · 这个人此刻再交一段（带这张回执）会不会被在途上限拒 —— 收上传之前先问，省掉白收的字节（voice/dictate.ts）。 */
  dictationBusy?: (userId: string, takeId?: string) => boolean;
  prepareDictation?: (user: { id: string; email?: string | null }) => Promise<DictationTakeReceipt>;
  /** Assistant 回复朗读（voice/speech.ts：复制源 → 一段 mp3，磁盘缓存 + 经平台合成）。缺省不给（冒烟的桩 deps）⇒ `/voice/speech` 回 503 `speech_unavailable`。 */
  speech?: SpeechService;
  /** 2026-09-17 · Auto-Input 预设列表的存储面（平台按邮箱同桶 / 本机 kv 回落）。缺省不给（冒烟的桩 deps）⇒ `/api/me/auto-input` 回 503。 */
  autoInput?: AutoInputStore;
  /** 2026-09-17 · 本周会议分钟（每人每周、平台同一本账）：录音开场前的闸 + 录制中「本周还剩」。回 null / 缺席 = 这台 Studio 不设额度。
   *  第三版：本周还开得了时附一枚平台签的开场授权 `opening`（客户端随 `meeting.submit.openedWith` 交回）；老平台 / 用完 ⇒ null。 */
  meetingBudget?: (user: { id: string; email?: string | null }) => Promise<{ week: VoiceWeekBudget; opening: string | null } | null>;
  /** 2026-09-13 · 这台 Studio 所属 Space 的档位（relay hello.ok 下发）。缺席 / null = 不设上限（母舰、静态租户、老 relay）。 */
  hostPlan?: () => HostPlan | null;
  /** 2026-09-13 · 席位数：owner 之外的不同邮箱（已注册成员 ∪ 未认领邀请，与 member-sync 担保名单同一口径）+ 档位上限。 */
  seatUsage?: () => SeatUsage;
  /** 2026-10-30 自节点 · 中心 relay 推送口的本节点身份（push-relay-client.ts 的 PushRelayClient）：`/api/meta.node.id` 读它；缺席 / null / 还没注册成功 ⇒ id null。 */
  /** 2026-10-30 自节点 · 中心 relay 推送口的客户端（push-relay-client.ts）：/api/meta 读 nodeId()，/api/push/ticket 铸票，DELETE /api/devices 顺带删 relay 侧句柄；没配 STUDIO_PUSH_RELAY_URL ⇒ null */
  pushNode?: PushRelayClient | null;
  /** 2026-10-30 自节点 · 节点本地 genkiai-notify 口（notify-local.ts）；非节点形态 ⇒ null */
  localNotify?: LocalNotify | null;
  /** 2026-11-04 自节点 · 自动更新器（node-auto-update.ts）：管理页读开关 / 最近一拍，`POST /api/node/auto-update` 改开关；非节点形态 ⇒ 缺席 */
  nodeAutoUpdate?: NodeAutoUpdater | null;
}

/** 邀请入口的席位判据（studio.ts 接线：member-sync 名单 − owner 邮箱；上限 = hostPlan.members）。 */
export interface SeatUsage {
  used: number;
  /** null = 不设上限 */
  limit: number | null;
  tier: "standard" | "pro" | null;
  name: string | null;
  /** 已占席位的邮箱（小写）：已在席的人再邀进别的团队不占新席位 */
  members: Set<string>;
}

/** `/api/meta` 的档位 / 存储两格：档位来自 hostPlan；存储只在配了用量日志的机器上（run-gate 同一份判据）。 */
function metaPlanFields(deps: Pick<HttpDeps, "hostPlan">): { plan?: HostPlan; storage?: { usedGib: number | null; quotaGb: number; sampledAt: string | null } } {
  const plan = deps.hostPlan?.() ?? null;
  const quota = tenantQuotaStatus(plan?.storageGb ?? null);
  return {
    ...(plan ? { plan } : {}),
    ...(quota.configured ? { storage: { usedGib: quota.gib === null ? null : Number(quota.gib.toFixed(2)), quotaGb: quota.quotaGb, sampledAt: quota.sampledAt } } : {}),
  };
}

/** 400 `member_limit` 的措辞（web / iOS 原样显示）。账号数含 owner（2026-10-12 Ethan：Standard 共 6、Pro 共 20，与邮箱上限同数）；
 *  `seats.limit` 是 owner 之外的人数，所以这里加 1。 */
export function memberLimitMessage(seats: SeatUsage): string {
  const plan = seats.name ? ` on the ${seats.name} plan` : "";
  return `This Space includes up to ${(seats.limit ?? 0) + 1} accounts, owner included${plan}. Remove a member or revoke an invite to free one.`;
}

/**
 * @param opts.slowMs T194 · 慢请求线的**测试注入参**。生产不传 ⇒ 用写死的 `HTTP_SLOW_MS`；
 *   冒烟传 0 让每条请求都算"慢"、传大值让每条都算"快"。**没有环境变量这条路**。
 */
export function createHttpHandler(deps: HttpDeps, opts: { slowMs?: number } = {}) {
  ensureChunkSweeper(deps);
  const queueConfirmations = new QueueConfirmationStore();
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    // **同一次请求的所有日志行共用这一个 id**（B12 判据 4）。
    // 病灶：耗时行走 stdout（`console.log`）、错误行走 stderr（`console.error`），
    // pm2 把它们劈成两个文件，而两边**没有任何关联字段** —— 只能按毫秒时间戳手工对账。
    // 只给其中一边加 id 等于没加：join 不上照旧。
    // **不靠"每处记得手写"**（grade #1 / R4 反例）：请求路径上任何一处裸 `log.*`
    // 都会漏掉 rid，而"点名两处"的守卫看不见第三处。改成绑定 —— 处理器体内
    // 只拿得到 `rlog`，带 rid 是它的性质，不是调用者的义务。
    const rid = newId("req");
    const rlog = withFields(log, { rid });
    // T194 · 请求耗时线：**整条处理路径只有这一处 finish 监听器**打耗时行。沿途的路由把
    // `projectId` / `detail`（行名·级别·附加字段）挂到 `timing` 上，出行的判断与拼装
    // 一律在 `emitHttpTiming` 里 —— 谁也不许再自己起一条"超阈值就 log 一行"。
    // 未超阈值且没人给 `detail` ⇒ **零行**（这不是全量访问日志）。
    const timing = newHttpTiming();
    timing.rid = rid; // T324 · 反代失败 WARN 带 rid，对回这里的慢行
    let responseFinished = false;
    const reportTiming = () => {
      emitHttpTiming(
        rlog,
        timing,
        { method: req.method ?? "GET", path, status: res.statusCode, ms: Date.now() - timing.t0 },
        opts.slowMs,
      );
    };
    res.once("finish", () => {
      responseFinished = true;
      reportTiming();
    });
    // 没写完就断开没有 finish：路由给了 onAborted（附件下载、browser-state）才过慢行；finish 之后的 close 不再报，一条请求至多一行。
    // onAborted 回 Promise ⇒ 等路由那头真做完（browser-state 的那一趟）再出行
    res.once("close", () => {
      if (responseFinished || !timing.onAborted) return;
      const pending = timing.onAborted();
      if (pending) void pending.then(reportTiming, reportTiming);
      else reportTiming();
    });
    // T194 review#1 · 项目身份的**单点挂载**：从前唯一的 `timing.projectId` 赋值点在
    // `/api/projects/:id` 主干上，internal / preview / staff 各分支都在它之前 return ——
    // 慢行"可得而未挂"。现在谁解析项目都经这一个口；查询语义与返回值对调用点零变化。
    // R8-CQ-2 · 正在被 owner 删的项目对 HTTP 面当场不存在（404）：DELETE 链的 await 窗口里不许再起会话 / 上传 / 定时任务等新动作。
    // 可选调用只为冒烟里手写的 registry 桩（只实现 get）；真 ProjectRegistry 恒有 isDeleting。
    const resolveProject = (pid: string | null | undefined) => {
      const record = pid && !deps.registry.isDeleting?.(pid) ? deps.registry.get(pid) : null;
      if (record) timing.projectId = record.id;
      return record;
    };
    // T146 · 经 relay 且带合法门户断言、而本机还没有会话票 ⇒ 当场铸一张并种 cookie。
    // 不种的话每个请求都要重铸一次，且 WS 的 `?token=` 引导拿不到票。不是本进程隧道来的请求 relaySignIn 恒为 null，先判它省一次 cookie 解析。
    if (isFromOwnRelayTunnel(req.headers as Record<string, unknown>) && !deps.auth.sessionCookie(req)) {
      const minted = deps.auth.relaySignIn(req);
      if (minted) res.setHeader("set-cookie", deps.auth.sessionCookieHeader(minted.token));
    }
    try {
      // ── 内部端点（仅回环；MCP/mock 的 ask 长轮询） ───────────────────
      // 2-1 · 一个准入口（`admitInternal`）：回环 / 内部 socket + 席位会话 token + 归属对得上；下面每条路由只拿它给的 `seat`，
      // 不再各自判「是不是回环」。平台路由（owner-notify）只过第一关（internal-routes.ts 的表）。
      let seat: SeatCaller | null = null;
      if (path.startsWith("/internal/")) {
        const gate = await admitInternal(deps, req, url);
        if (!gate.ok) return json(res, gate.status, { code: gate.code, message: gate.message });
        seat = gate.seat;
      }
      if (path === "/internal/browser-state" && req.method === "POST") {
        // 客户端（席位 CLI 40 s、close 看门狗）先走了，那一趟照样跑完：行在它结束时出，带 aborted:"client_closed"（不取消那一趟）
        let routeEnded = false;
        let endRoute = (): void => {};
        timing.onAborted = () => {
          const fields = timing.slowFields;
          timing.slowFields = () => ({ ...(fields?.() ?? {}), aborted: "client_closed" });
          return routeEnded ? undefined : new Promise<void>((done) => { endRoute = done; });
        };
        try {
          return await handleBrowserState(deps, req, res, timing, seat);
        } catch (err) {
          // Await here: a returned rejection bypasses the outer request catch and
          // both HTTP mounts discard that promise. Never log CDP/storage contents.
          // T330 · 终局行自带定位（2026-10-26 10:02:52 那条只有 rid、又快过慢线没有慢行）：慢行那张不含正文的表（`timing.slowFields`：
          // action / who / target / fp / reason / outcome / stage / stages / bindStage / bind / counts / bindFailed / bindMethod）+ 耗时 + 结果 +
          // 错误类别（类名 / 码，**不取 message** —— message 可能带 CDP 路径或存档内容）+ errCode（抛错点挂的固定词汇）+ 超时类的 timeoutMs
          rlog.warn("browser state request failed", { ...(timing.slowFields?.() ?? {}), ms: Date.now() - timing.t0, status: 502, ...errFieldsOf(err) });
          return json(res, 502, { code: "browser_state_failed", message: "Browser login data could not be saved or restored. Please retry." });
        } finally {
          routeEnded = true;
          endRoute();
        }
      }
      if (path === "/internal/ask" && req.method === "POST") {
        // T207 · 长轮询（挂到人答复为止）：时长是等待不是延迟，不进 http slow（见 HttpTiming.longWait）。
        // 入口置位 = 整条路由豁免（连到不了等待的 4xx 也不报 slow，T207/T215 冒烟钉的口径）；handler 里登记人答卡
        // 的 humanAsk 再置一次 = 等待点绑定（T227：新加等人路由忘了这一行也不会再漏）。
        timing.longWait = true;
        return await handleInternalAsk(deps, req, res, timing, seat);
      }
      if (path === "/internal/gate" && req.method === "POST") {
        timing.longWait = true; // T207 · phase_gate 长轮询，同上
        return await handleInternalGate(deps, req, res, timing, seat);
      }
      // T109 面A：staff 席位的团队层写工具（genkiai-staff MCP 后端）。回环 + seatKey 双闸；
      // 文件系统白名单挡不到"经服务端代写"的路径，所以这里按 staff 配置再判一层。
      if (path === "/internal/staff/tool" && req.method === "POST") {
        // 2026-09-17 · staff_create_project / staff_link_projects / staff_unlink_project 都是 registerLocal + await 等主人点卡（T227 同款）：
        // 从前漏了这一行，人工审批的秒数按 ms ≥ 1000 进了默认通道的 http slow
        timing.longWait = true;
        return await handleInternalStaffTool(deps, req, res, seat);
      }
      // T351 · 聊天里的 HTML 面板的席位 CLI（`genkiai-panel`）：两种席位同一条路。落在哪间房、替谁画、什么版式见 panel/routes.ts
      if (path.startsWith("/internal/panel/") && req.method === "POST") {
        if (!deps.panels) return json(res, 404, { code: "panel_unavailable", message: "HTML panels are not available on this Studio." });
        const body = (await readJson(req)) as Record<string, unknown> | null;
        return await handlePanelInternal(deps.panels, panelAdmitFacts(deps, resolveProject), res, path.slice("/internal/panel/".length), body);
      }
      // 2026-10-10 · 成员邮箱的席位 CLI（`genkiai-mail`）：Assistant 席与项目席同一条路，准入 / 选择卡 / 发信卡见 handleInternalMail
      if (path.startsWith("/internal/mail/") && req.method === "POST") {
        return await handleInternalMail(deps, req, res, timing, seat, path.slice("/internal/mail/".length), resolveProject);
      }
      // T237 · Aide 席位的记忆工具后端（genkiai-memory MCP：recall / remember / forget）。回环 + seatKey 双闸；
      // 身份 = 席位（服务端从 seatKey 解出 staff → 席位令牌 → 平台命名空间），请求体里的任何身份字段不参与。
      if (path === "/internal/staff/memory" && req.method === "POST") {
        return await handleInternalStaffMemory(deps, req, res, timing);
      }
      if (path === "/internal/queue/confirm" && req.method === "POST") {
        // T227 · 队列确认卡也是等人（registerLocal + await local.answer，与 ask 同一原语）：从前漏了这一行，
        // 9929ms 的人工确认按 ms ≥ 1000 进了默认通道的 http slow（AUDIT b0001efb）
        timing.longWait = true;
        return await handleInternalQueueConfirm(deps, queueConfirmations, req, res, timing, seat);
      }
      if (path === "/internal/queue/manage" && req.method === "POST") {
        return await handleInternalQueueManage(deps, queueConfirmations, req, res, timing, rid);
      }
      // 担保凭据（vouch-credential.ts）：席位的 ask-user MCP 服务进程起来时领一次（还没有任何模型轮），之后它代写的队列项 / 定时任务带上它
      if (path === "/internal/vouch/claim" && req.method === "POST") {
        return await handleInternalVouchClaim(deps, req, res, rid);
      }
      if (path === "/internal/chat/context" && req.method === "POST") {
        return await handleInternalChatContext(deps, req, res);
      }
      if (path === "/internal/engine/context" && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const sessionKey = typeof body?.["sessionKey"] === "string" ? body["sessionKey"] : "";
        const projectId = sessionKey.startsWith("studio:") ? sessionKey.slice(7) : "";
        if (!projectId || !deps.registry.get(projectId)) return json(res, 400, { error: "bad_session" });
        const query = body?.["query"];
        if (!query || typeof query !== "object" || Array.isArray(query)) return json(res, 400, { error: "bad_query" });
        const result = deps.sessions.readEngineContext(projectId, typeof body?.["turnKey"] === "string" ? body["turnKey"] : null, query as Record<string, unknown>);
        return json(res, result.status, result.body);
      }
      // T125 · 主机级通知推给 Studio 创作者（genkiai-memory 守护进程的启动/重启回执）。
      // 回环 only —— 与它同机的守护进程才发得出来；不认登录态（这条路上没有人类会话）。
      // 2-1 · 平台路由（internal-routes.ts `platform`）：调用方只有平台自己（boot-notice / backup 脚本），没有席位会话、也就没有 token；
      // cb 桥一律不转它 —— 席位（哪怕经接入端）到不了这里。准入只剩 `admitInternal` 的第一关（回环 / 内部 socket）。
      if (path === "/internal/owner-notify" && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const text = typeof body?.["body"] === "string" ? body["body"].trim() : "";
        const kind = body?.["kind"];
        const kindOk = kind === "service_restart" || kind === "service_boot" || kind === "backup_alert";
        if (!text || !kindOk) {
          return json(res, 400, { code: "bad_note", message: "kind must be service_restart|service_boot|backup_alert and body must be a non-empty string" });
        }
        const tab = body?.["tab"];
        const result = deps.ownerNotify({
          kind,
          body: text,
          ...(tab === "chat" || tab === "control" || tab === "preview" || tab === "history" ? { tab } : {}),
        });
        // T181 · 这里原本还打一行 `owner note` —— 与 `createOwnerNotifier` 内部那行**同秒成对**
        // 且字段是它的真子集（只多一个 `rid`），一次调用两行，24h 实测 36 行里有 18 行出自这里。
        // 归因留痕由 notifier 那一行承担（它还覆盖不经过 http 的 `backup_overdue` 调用方），
        // 这行整条退场；`rid` 的可追溯性由本请求已有的 rlog 上下文承担。
        return json(res, 200, result);
      }
      // T74：主项目两席共用的异常 Bug 归档入口。工具只在 main MCP inventory 注册；这里仍以
      // main-project + 活 turn nonce 双重硬闸防止伪造、僵尸进程与普通项目越权。
      if (path === "/internal/bug/file" && req.method === "POST") {
        // T263 · 分段账只上慢行（与 deploy-relay / push-updates 的 stages 同形：一层、只数字，不回给调用方）。本窗 5 行 17–33s
        // 的慢行答不出慢在 Dev-model triage 还是写库。六个键**恒在**（grade A8：被压下 / 查重命中 / 早退的那条没跑到的段记 0，
        // 而不是缺键 —— 慢行形状不随分支变），rest 兜余量，各段之和 = 行上的 ms。
        // 此路径无 Jev：dedupe = anomalyKey 原子查重写库（`insertAnomalyQueueItem`），file = 立案消息落库 + 广播。
        const stages: Record<"parse" | "evidence" | "triage" | "dedupe" | "file", number> = { parse: 0, evidence: 0, triage: 0, dedupe: 0, file: 0 };
        let stageMark = timing.t0;
        const endStage = (name: keyof typeof stages): number => {
          const t = Date.now();
          stages[name] = t - stageMark;
          stageMark = t;
          return stages[name];
        };
        timing.slowFields = () => {
          const total = Date.now() - timing.t0;
          const explained = Object.values(stages).reduce((a, b) => a + b, 0);
          return { stages: { ...stages, rest: Math.max(0, total - explained) } };
        };
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const sessionKey = typeof body?.["sessionKey"] === "string" ? body["sessionKey"] : "";
        const projectId = sessionKey.startsWith("studio:") ? sessionKey.slice(7) : "";
        const record = resolveProject(projectId);
        if (!record) return json(res, 400, { code: "bad_session", message: `unknown sessionKey: ${sessionKey}` });
        if (!record.isMain) return json(res, 403, { code: "main_only", message: "file_main_anomaly is available only in the GenkiAI main project" });

        const turnKey = typeof body?.["turnKey"] === "string" ? body["turnKey"] : null;
        const admission = admitInternalBugFile({
          engineTurnLive: deps.sessions.hasLiveEngineTurn(projectId),
          engineKeyOk: deps.sessions.isCurrentEngineKey(projectId, turnKey),
          chatTurnLive: deps.chatTurns.hasLiveTurn(projectId),
          chatKeyOk: deps.chatTurns.isCurrentTurnKey(projectId, turnKey),
        });
        if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });

        const turnId = admission.seat === "engine" ? deps.sessions.currentEngineTurnId(projectId) : deps.chatTurns.turnIdOf(turnKey);
        if (!turnId) return json(res, 409, { code: "no_turn_id", message: "the current turn has no attributable Studio turnId; no Bug was filed" });
        const parsed = parseAnomalyInput(body);
        if (!parsed.ok) return json(res, 400, { code: "bad_anomaly", message: parsed.message });
        endStage("parse");

        // Auto-Run item/phase 只属于 engine seat；并发 Chat 轮不得沾上另一个席位的上下文。
        // pass 同理仅对 engine review 有意义，Chat 自报值丢弃。
        const run = admission.seat === "engine" ? deps.orchestrator.runStateOf(projectId) : null;
        const { pass: claimedPass, ...baseInput } = parsed.value;
        const filingInput = admission.seat === "engine" && claimedPass !== undefined ? { ...baseInput, pass: claimedPass } : baseInput;
        const projectMeta = deps.db.getProjectMeta(projectId);
        // T316 ② · 举证窗先锚定举报本身（filer 说的 id / 工具名 / 命令片段所在的那几件事件优先保留），再用剩余预算补轮尾：
        // 10-14 16:46 一轮 194 件只剩尾 36 件，被举报的 16:07 那次 ok:false 在窗外，triage 花 10.9 s 只能判 uncertain
        const anchorText = anomalyAnchorText(filingInput);
        const turnEvidence = admission.seat === "engine"
          ? deps.sessions.currentEngineAnomalyEvidence(projectId, anchorText)
          : deps.chatTurns.anomalyEvidenceOf(turnKey, anchorText);
        endStage("evidence");
        const rawTriage = await deps.triageAnomaly({
          input: filingInput,
          turnEvidence,
          projectId: record.id,
          model: projectMeta.model ?? deps.cfg.model,
          effort: resolveClaudeEffort(projectMeta.effort ?? deps.cfg.effort),
          cwd: record.path,
          portTag: deps.cfg.port,
        });
        const triageMs = endStage("triage");
        // A filing model can omit or embellish attemptContext. Even an overconfident classifier is
        // not allowed to suppress unless the host transport captured a fully paired raw sequence.
        const triage = suppressesAnomalyFiling(rawTriage.verdict) && !turnEvidence.complete
          ? {
              ...rawTriage,
              verdict: "uncertain" as const,
              reason: "the host did not capture a complete paired tool call/result sequence required to suppress filing",
            }
          : rawTriage;
        const triageFields = {
          projectId,
          turnId,
          seat: admission.seat,
          operation: filingInput.operation,
          verdict: triage.verdict,
          triageStatus: triage.status,
          model: triage.model,
          effort: triage.effort,
          triageMs,
          reason: triage.reason,
          hostEvidenceComplete: turnEvidence.complete,
          hostDroppedEvents: turnEvidence.droppedEvents ?? 0,
          hostCallCount: turnEvidence.callCount,
          hostResultCount: turnEvidence.resultCount,
          // T316 ② · 窗口锚没锚到举报说的事件（found / not_found / none），锚到的在轮内第几件
          hostAnchor: turnEvidence.anchor ?? "none",
          ...(turnEvidence.anchoredAt ? { hostAnchoredAt: turnEvidence.anchoredAt } : {}),
        };
        if (suppressesAnomalyFiling(triage.verdict)) {
          rlog.info("auto-discovered Bug suppressed by Dev-model triage", triageFields);
          return json(res, 200, {
            created: false,
            suppressed: true,
            triage,
            message: triage.verdict === "test_maintenance"
              ? `No Bug filed: Dev-model triage found the check behind the product, not a product defect (${triage.reason}). Report which checks need catching up in your reply instead.`
              : `No Bug filed: Dev-model triage classified this as a harmless exploratory attempt (${triage.reason})`,
          });
        }
        // 裁决行在写库之后打：一行里有 triage 的原因与耗时，也有结果 —— created（true = 新建，false = 撞上已有的活 Bug）与 itemId（落到的那一张）。
        // 写库抛错 ⇒ 没有 accepted / kept 行，改打一行 WARN 说没立成，错误照旧上抛（500 的回执与 `request handler failed` 行不变）。
        let outcome: ReturnType<typeof deps.hub.fileAnomalyBug>;
        try {
          outcome = deps.hub.fileAnomalyBug(filingInput, {
            projectId,
            turnId,
            seat: admission.seat,
            ...(run?.currentItemId ? { itemId: run.currentItemId } : {}),
            ...(run?.phase ? { phase: run.phase } : {}),
            triage,
            turnEvidence,
          });
        } catch (err) {
          rlog.warn("auto-discovered Bug not filed: queue write failed", { ...triageFields, created: false, itemId: null, err: redactForLog(err instanceof Error ? err.message : String(err), 300) });
          throw err;
        }
        const filedFields = { ...triageFields, created: outcome.created, itemId: outcome.item.id };
        if (triage.status === "fallback" || triage.verdict === "uncertain") {
          rlog.warn("auto-discovered Bug kept after inconclusive Dev-model triage", filedFields);
        } else {
          rlog.info("auto-discovered Bug accepted by Dev-model triage", filedFields);
        }
        Object.assign(stages, outcome.stageMs);
        return json(res, 200, {
          created: outcome.created,
          itemId: outcome.item.id,
          title: outcome.item.title,
          suppressed: false,
          triage,
          message: outcome.created ? "Bug filed and broadcast" : "Matching non-archived Bug already exists; no duplicate was created",
        });
      }
      // 设备预览（genkiai-sim CLI 用；AI 与 Preview 面板收敛到同一台设备）
      /**
       * **AI 侧的 cron 写入通道**（bugfind #1，AUDIT `15d7a15e`）。
       *
       * 根因是 T35 只做了两个人类 UI，写入面只有已鉴权的 WS 帧 ⇒ AI 想把自己会话里的定时任务
       * 迁进来时无路可走，只能去猜 REST，撞上 `/api/*` 的登录闸拿到一个**误导性的 401**
       * （`/api/cron` 那条路由根本不存在）。这里给它与 `genkiai-sim`/`genkiai-web` **完全同形**的
       * 回环通道：`isLoopback` 守卫，调用方两个 —— 对话席 ask-user MCP 的 `cron_items` 工具，与
       * `genkiai-cron` CLI（在席位的 PATH 里，终端与没有那只工具的席位用）。
       *
       * 三道约束，缺一不可：
       * 1. **回环 only**（与其它 `/internal/*` 同）—— 不在 `/api/*` 之下，不需要也拿不到登录态；
       * 2. **必须有在跑的轮，且出示的 nonce 就是那一轮的**（同 `/internal/ask` 的幽灵门卫，
       *    T42 起**引擎席与对话席都认**）—— 定时任务是"以某人的名义每天说一句话"的东西，
       *    一个无主的僵尸 CLI 不该能种下它；
       * 3. **作者由服务端解析**（`hub.actingHumanOf`）—— 绝不接受调用方自报：到点那条消息以
       *    `createdBy` 的名义发出，而引擎读取链会滤掉 `NON_HUMAN_CHAT_AUTHORS`，
       *    写成 system 的任务**建好了也永远不会被执行**。
       *
       * **放宽到对话席的代价与依据**见 `chat/chat-turns.ts` 的 `admitInternalCron` 文件注释：
       * 一句话是"能种下 cron 的只能是此刻真活着的那个对话轮子进程本人，而它本来就已经能替人
       * 说话了"。租约随子进程退出当场作废，这是这条放宽成立的全部前提。
       *
       * 准入只证明「出示的 nonce 属于一个活着的席位进程」，而常驻席位的 nonce 跨轮不换：上一轮留下的后台进程同样过得了准入。
       * 所以**担保**（`authoredBy`，到点开谁的云浏览器）另要正文 `vouch` —— 只有席位的 ask-user MCP 服务进程领得到的那枚秘密
       * （vouch-credential.ts，`vouchedActor`）。`genkiai-cron` CLI 不带它：CLI 建 / 改的任务照常生效，到点不开任何人的云浏览器。
       */
      if (path.startsWith("/internal/cron/") && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const pid = typeof body?.["projectId"] === "string" ? (body["projectId"] as string) : "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        const verb = path.slice("/internal/cron/".length);
        if (verb === "list") return json(res, 200, { jobs: deps.hub.cronList(pid) });
        // **验身收敛在 `admitInternalCron`**（纯函数，与冒烟共用同一张真值表；T42 起两席都认）：
        // ① `GENKIAI_TURN_KEY` —— 你是不是**当前这个会话**（引擎的或对话的）。只问"这个项目有没有
        //    轮在跑"是不够的：上一个进程留下的僵尸 CLI 在项目恰好有另一轮在跑时就能蒙混过关，
        //    而它种下的是**天天都会执行**的 durable cron。两张 nonce 表都随进程轮换/删除，
        //    僵尸手里那把当场作废。（这和 ask 那条链上"绑轮身份而不是绑项目"是同一课。）
        // ② 引擎席还得真有一轮在跑 —— 契约就是"从你自己的轮里跑它"，也顺带保证 actingHuman
        //    有意义。对话席不需要再问：它的 nonce 与轮同生死，命中即等价于"子进程还活着"。
        //
        // **引擎席的每一格逐字未变**（放宽前后逐格比对过）：key 不对 → 403；key 对但轮没了 → 409；
        // 两条都过 → 放行。新增的只有"对话席 nonce 命中"这一条放行路径。
        const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : null;
        const admission = admitInternalCron({
          engineTurnLive: deps.sessions.hasLiveEngineTurn(pid),
          engineKeyOk: deps.sessions.isCurrentEngineKey(pid, turnKey),
          chatTurnLive: deps.chatTurns.hasLiveTurn(pid),
          chatKeyOk: deps.chatTurns.isCurrentTurnKey(pid, turnKey),
        });
        if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
        const actor = deps.hub.actingHumanOf(pid);
        if (!actor) {
          return json(res, 409, {
            code: "no_human",
            message:
              "cannot attribute a scheduled task: nobody has spoken in this project yet. A teammate must post in chat first — the task fires under their name, and a system-authored one would never be read.",
          });
        }
        // AI 入口的新建 / 改动当场生效（Ethan 2026-10-19：添加 / 编辑定时任务不弹确认卡，直接允许），与人在 UI 里写的同一条路：
        // 新建即启用、改期 / 重新启用即重算下次时刻，作者记归属到的那位真人。担保（`authoredBy`，到点开谁的云浏览器）与队列项同一把尺
        // （`vouchedActor`）：请求带着这把 nonce 领到的担保凭据（正文 `vouch`），且归属到的人就是起这一轮的人 ⇒ 记他；没带 / 带错 /
        // 凭据被争抢过（CLI、上一轮留下的后台进程）、或轮中别人插话把归属换了人 ⇒ 不记（任务照跑，到点不开任何人的浏览器）。
        // 回应的 `vouched` 告诉调用方这一次记上了没有（CLI 据此提示「这个任务不会开云浏览器」）。
        const writer = verb === "add" || verb === "update" ? vouchedActor(deps, pid, turnKey, actor, body?.["vouch"]) : actor;
        const out =
          verb === "add"
            ? deps.hub.cronAdd(pid, { title: body?.["title"], prompt: body?.["prompt"], schedule: body?.["schedule"], note: body?.["note"] }, writer)
            : verb === "update"
              ? deps.hub.cronUpdate(pid, String(body?.["jobId"] ?? ""), (body?.["patch"] ?? {}) as Record<string, unknown>, writer)
              : verb === "remove"
                ? deps.hub.cronRemove(pid, String(body?.["jobId"] ?? ""), actor)
                : null;
        if (!out) return json(res, 404, { code: "no_such_endpoint", message: `unknown cron verb: ${verb}` });
        if (!out.ok) return json(res, out.code === "no_job" ? 404 : 400, { code: out.code, message: out.message });
        const job = out.job;
        const vouched = verb === "add" || verb === "update" ? { vouched: vouchRecorded(writer, () => deps.db.cronAuthoredBy(job.id)) } : {};
        return json(res, 200, { job, attributedTo: actor.name, ...vouched });
      }
      /**
       * **席位 root 通道**（2026-09-10 Ethan：Space 主人发起的轮可以 root；2026-09-25 W2 决议 38 改**卡片放行**）：
       * `genkiai-seat-sudo`（sudoers 唯一放行 gk-seats 的路径）在以 root 跑任何命令之前回环问这里。
       * 验身 = `admitSeatRoot`（cron 那张真值表 + **对话席的轮活性**：持久对话席的 nonce 跨轮不换，只认 nonce 会让上一轮遗留的
       * 后台进程借下一轮的名义拿 root ⇒ 409，AUDIT cfd65326 #1）；调用进程树必须是本轮起的（`subtreeVerdict`）。
       * 归属（`seatRootActorId`：chat / mention ⇒ 说话的人；autorun ⇒ 点 Run 的人；cron / gate 对账 / review 钮 ⇒ 没有人）只上卡面、
       * 不再决定放行 —— 放行判据在 `SeatRootGate.decide`：本项目时间窗 → 命中的一次性放行 → 挂到同命令的卡 → 弹新卡给全部 owner
       * （adminOnly，推送收窄），陪等 ≤ 85 s；200 granted / 202 pending / 403 denied·withdrawn·once_consumed / 429 too_many_pending。
       * 助手侧不信调用方 env（沿 /proc 读席位 CLI 进程的 nonce），所以这里拿到的 turnKey 就是那一轮的。每次请求与判定都进审计表。
       */
      if (path === "/internal/seat/root" && req.method === "POST") {
        // 2-2 · 放行靠 `root.grant` 送到这个会话所在的接入端 —— 没有会话身份就无处可送（准入保证席位路由有 seat，这里是防御）
        if (!seat) return json(res, 401, { code: "seat_token_required", message: "no valid seat session token", granted: false });
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const pid = typeof body?.["projectId"] === "string" ? (body["projectId"] as string) : "";
        const record = resolveProject(pid);
        if (!record) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        const cmd = normalizeSeatRootCommand(body);
        if (!cmd) return json(res, 400, { code: "bad_command", message: "argv must be a non-empty string array (or legacy preview string)", granted: false });
        const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : null;
        const admission = admitSeatRoot({
          engineTurnLive: deps.sessions.hasLiveEngineTurn(pid),
          engineKeyOk: deps.sessions.isCurrentEngineKey(pid, turnKey),
          chatTurnLive: deps.chatTurns.hasLiveTurn(pid),
          chatKeyOk: deps.chatTurns.isCurrentTurnKey(pid, turnKey),
          chatTurnActive: deps.chatTurns.isTurnActive(turnKey),
        });
        if (!admission.ok) {
          deps.seatRoot.recordRefusal({ projectId: pid, seat: "-", cmd, code: admission.code });
          return json(res, admission.status, { code: admission.code, message: admission.message, granted: false });
        }
        // 调用进程树必须是本轮起的（AUDIT cfd65326 #1 另一半）：助手报的子树起始时刻 vs 本轮起点
        const turnBeganAt = admission.seat === "engine" ? deps.sessions.engineTurnBeganAt(pid) : deps.chatTurns.turnBeganAtOf(turnKey);
        const sub = subtreeVerdict(body?.["subtreeStartedAt"], turnBeganAt);
        if (!sub.ok) {
          log.warn("seat root denied", { projectId: pid, seat: admission.seat, code: sub.code, subtreeStartedAt: body?.["subtreeStartedAt"] ?? null, turnBeganAt, argv: cmd.argv.slice(0, 8) });
          deps.seatRoot.recordRefusal({ projectId: pid, seat: admission.seat, cmd, code: sub.code });
          return json(res, 403, { code: sub.code, message: sub.message, granted: false });
        }
        const attribution = admission.seat === "engine" ? deps.sessions.askAttributionOf(pid) : deps.chatTurns.attributionOf(turnKey);
        const actorId = seatRootActorId({ seat: admission.seat, attribution, runStarterId: deps.orchestrator.runStarterIdOf(pid) });
        const actorUser = actorId ? deps.db.getUserById(actorId) : null;
        const waitRaw = body?.["wait"];
        const waitMs = typeof waitRaw === "number" && Number.isFinite(waitRaw) ? Math.max(0, Math.floor(waitRaw)) : 0;
        // 卡上「这一轮在做什么」：聊天里最近一句真人的话（没有就空着）
        const latestHuman = deps.db.messagesTail(pid, 30).filter((m) => m.kind === "text" && !NON_HUMAN_CHAT_AUTHORS.has(m.authorId)).at(-1);
        const outcome = await humanAsk(timing, () =>
          deps.seatRoot.decide({
            projectId: pid,
            projectName: record.name,
            seat: admission.seat,
            attribution,
            actor: actorUser ? { id: actorUser.id, name: actorUser.name, role: actorUser.role } : null,
            cmd,
            waitMs,
            latestHuman: latestHuman ? `${latestHuman.authorName}: ${latestHuman.text}` : null,
            machine: seat.machine,
          }),
        );
        if (outcome.status !== 200) return json(res, outcome.status, outcome.body);
        return grantSeatRoot(deps, res, seat, pid, outcome.body);
      }
      /**
       * **genkiai-issue**（2026-09-04 Meng）：外部系统（定时同步任务、脚本）向本项目 Feature/Bug 看板的写入口。
       * 与 cron 通道完全同形：回环 only、`admitInternalCron` 同一张真值表（活轮 + 本轮 nonce，两席都认）、
       * 作者由服务端解析（`actingHumanOf`，创建人挂在最近说话的队友名下）。
       * 这条通道的全部要点是**稳定键 upsert**：`key`（如 `getder:<task id>`）同项目内唯一，不存在就建、存在就改，
       * 同步任务重复执行永不重复建档。状态只有 open/done 两态；`remove` = 归档（条目去留最终留给人，
       * 工具不硬删）。硬删/批量归档仍只走 queue_items 的确认卡路径。
       */
      if (path.startsWith("/internal/issue/") && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const pid = typeof body?.["projectId"] === "string" ? (body["projectId"] as string) : "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        const verb = path.slice("/internal/issue/".length);
        const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : null;
        const admission = admitInternalCron({
          engineTurnLive: deps.sessions.hasLiveEngineTurn(pid),
          engineKeyOk: deps.sessions.isCurrentEngineKey(pid, turnKey),
          chatTurnLive: deps.chatTurns.hasLiveTurn(pid),
          chatKeyOk: deps.chatTurns.isCurrentTurnKey(pid, turnKey),
        });
        if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
        const str = (k: string): string | null => {
          const v = body?.[k];
          return typeof v === "string" && v.trim() ? v.trim() : null;
        };
        const type = str("type");
        if (type && type !== "bug" && type !== "feature") return json(res, 400, { code: "bad_request", message: "type must be bug or feature." });
        if (verb === "list") {
          const status = str("status") ?? "open";
          if (status !== "open" && status !== "done" && status !== "all") return json(res, 400, { code: "bad_request", message: "status must be open, done or all." });
          const source = str("source");
          // open = 还没了结也没归档（pending/running/failed/cancelled）；done = 已了结；all = 全部含 archived
          const matches = (q: QueueItem): boolean =>
            (!type || q.type === type) &&
            (!source || q.source === source) &&
            (status === "all" || (status === "done" ? q.status === "done" : q.status !== "done" && q.status !== "archived"));
          // review#1 major：有界翻页，与 queue_items list 同一口径（默认 50、上限 200、offset/nextOffset/total/matched）——
          // CLI 的 stdout 会落进席位的工具结果，`--status all` 整队列一口气吐回正是 T218 治过的形状。
          const rawLimit = body?.["limit"];
          const rawOffset = body?.["offset"];
          if (rawLimit !== undefined && (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1)) {
            return json(res, 400, { code: "bad_request", message: "limit must be a positive integer." });
          }
          if (rawOffset !== undefined && (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0)) {
            return json(res, 400, { code: "bad_request", message: "offset must be a non-negative integer." });
          }
          const limit = Math.min(typeof rawLimit === "number" ? rawLimit : QUEUE_LIST_DEFAULT_LIMIT, QUEUE_LIST_MAX_LIMIT);
          const offset = typeof rawOffset === "number" ? rawOffset : 0;
          const all = deps.hub.queueList(pid);
          // open 按队列序（orderIdx）；done/all 按 updatedAt 降序（最近了结/归档的在前），与 queue-list.ts 同一排序口径
          const selected = all.filter(matches);
          if (status !== "open") selected.sort((a, b) => b.updatedAt - a.updatedAt);
          const page = selected.slice(offset, offset + limit);
          const items = page.map((q) => ({
            id: q.id,
            key: q.externalKey ?? null,
            type: q.type,
            status: q.status,
            title: q.title,
            source: q.source ?? null,
            createdByName: q.createdByName,
            createdAt: q.createdAt,
            updatedAt: q.updatedAt,
            detail: truncateText(q.detail, QUEUE_LIST_DETAIL_MAX),
          }));
          const nextOffset = offset + page.length < selected.length ? offset + page.length : null;
          return json(res, 200, { items, status, total: all.length, matched: selected.length, truncated: nextOffset !== null, limit, offset, nextOffset });
        }
        const key = str("key");
        if (!key) return json(res, 400, { code: "bad_request", message: "key is required (a stable external id such as getder:<task id>)." });
        if (key.length > 200) return json(res, 400, { code: "too_long", message: "key must be at most 200 characters." });
        const actor = deps.hub.actingHumanOf(pid);
        if (!actor) return json(res, 409, { code: "no_human", message: "Queue changes need an attributable human in this project chat." });
        if (verb === "upsert") {
          const priority = str("priority");
          if (priority && !/^P[0-2]$/.test(priority)) return json(res, 400, { code: "bad_request", message: "priority must be P0, P1 or P2." });
          const out = deps.hub.queueUpsertExternal(
            pid,
            { externalKey: key, itemType: type ?? undefined, title: body?.["title"], detail: body?.["detail"], source: str("source"), placeFront: priority === "P0" },
            actor,
          );
          if (!out.ok || !out.item) return queueWriteResponse(res, out);
          return json(res, 200, { id: out.item.id, key, created: out.created === true, status: out.item.status, attributedTo: actor.name, item: out.item });
        }
        const existing = deps.db.getQueueItemByExternalKey(pid, key);
        if (!existing) return json(res, 404, { code: "no_item", message: `No work item with key ${key} in this project.` });
        if (verb === "update") {
          const rawStatus = str("status");
          if (rawStatus && rawStatus !== "open" && rawStatus !== "done") return json(res, 400, { code: "bad_request", message: "status must be open or done." });
          const status = rawStatus as "open" | "done" | null;
          const patch: { title?: unknown; detail?: unknown; type?: unknown } = {};
          if (body?.["title"] !== undefined) patch.title = body["title"];
          if (body?.["detail"] !== undefined) patch.detail = body["detail"];
          if (type) patch.type = type;
          if (Object.keys(patch).length === 0 && !status) {
            return json(res, 400, { code: "bad_request", message: "update needs at least one of title, detail, type or status." });
          }
          let item: QueueItem = existing;
          if (Object.keys(patch).length > 0) {
            const out = deps.hub.queueUpdate(pid, existing.id, patch, actor);
            if (!out.ok || !out.item) return queueWriteResponse(res, out);
            item = out.item;
          }
          if (status) {
            const out = deps.hub.queueSetExternalStatus(pid, existing.id, status, actor, existing.source ?? null);
            if (!out.ok || !out.item) return queueWriteResponse(res, out);
            item = out.item;
          }
          return json(res, 200, { id: item.id, key, status: item.status, item });
        }
        if (verb === "remove") {
          if (existing.status === "archived") return json(res, 200, { id: existing.id, key, archived: true, changed: false });
          const out = deps.hub.queueUpdate(pid, existing.id, { status: "archived" }, actor);
          if (!out.ok) return queueWriteResponse(res, out);
          return json(res, 200, { id: existing.id, key, archived: true, changed: true });
        }
        return json(res, 404, { code: "no_such_endpoint", message: `unknown issue verb: ${verb}` });
      }
      /**
       * **genkiai-suggest**（T293）：席位把一条建议发给**同一共享域**里的另一个项目。从前席位只能用 Claude Code 自带的跨会话
       * SendMessage 直连对方席位 —— Studio 看不见：目标聊天里没有消息、不开轮，对方的 ask 卡与附件全落空（`git show 512d7fe4:AUDIT.md` 的 T293 节）。
       * 验身与 cron 同一张真值表（`admitInternalCron`：回环 + 活轮 + 本轮 nonce，两席都认）；来源与目标必须同在至少一个
       * 共享域（域是两个项目互相协作的唯一授权面）；发起人由服务端解析（`actingHumanOf`）。投递走 `hub.deliverPeerSuggestion`。
       * 防来回：来源项目最近一句队友话本身就是同域建议（这一轮在回答别的项目的建议，之后没有人说过话）⇒ 拒绝，
       * 否则两边的 AI 会用建议互相回话、无限来回；要再发，得有人在来源项目里开口。
       */
      if (path.startsWith("/internal/suggest/") && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const pid = typeof body?.["projectId"] === "string" ? (body["projectId"] as string) : "";
        const source = resolveProject(pid);
        if (!source) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        const verb = path.slice("/internal/suggest/".length);
        const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : null;
        const admission = admitInternalCron({
          engineTurnLive: deps.sessions.hasLiveEngineTurn(pid),
          engineKeyOk: deps.sessions.isCurrentEngineKey(pid, turnKey),
          chatTurnLive: deps.chatTurns.hasLiveTurn(pid),
          chatKeyOk: deps.chatTurns.isCurrentTurnKey(pid, turnKey),
        });
        if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
        const siblings: Array<{ id: string; name: string; domain: string }> = [];
        for (const domain of deps.db.domainsOfProject(pid)) {
          for (const other of deps.db.projectsOfDomain(domain.id)) {
            const rec = other !== pid && !deps.registry.isDeleting?.(other) ? deps.registry.get(other) : null;
            if (rec && !siblings.some((t) => t.id === rec.id)) siblings.push({ id: rec.id, name: rec.name, domain: domain.name });
          }
        }
        if (verb === "targets") return json(res, 200, { targets: siblings });
        if (verb !== "send") return json(res, 404, { code: "no_such_endpoint", message: `unknown suggest verb: ${verb}` });
        const to = typeof body?.["to"] === "string" ? body["to"].trim() : "";
        if (!to) return json(res, 400, { code: "bad_request", message: "to is required (a project id from `genkiai-suggest targets`)." });
        const byName = siblings.filter((t) => t.name === to);
        const target = siblings.find((t) => t.id === to) ?? (byName.length === 1 ? byName[0] : undefined);
        if (!target) {
          return json(res, 403, { code: "not_in_domain", message: `Project ${to} does not share a domain with this project. Suggestions go only to projects listed by \`genkiai-suggest targets\`.` });
        }
        const text = typeof body?.["text"] === "string" ? body["text"].trim() : "";
        if (!text) return json(res, 400, { code: "bad_request", message: "The suggestion text is empty." });
        if (text.length > SUGGEST_TEXT_MAX) return json(res, 400, { code: "too_long", message: `The suggestion is longer than ${SUGGEST_TEXT_MAX} characters. Shorten it or put the details in a shared-domain file and point to it.` });
        const lastVoice = latestTeamVoice(deps.db, pid);
        if (lastVoice && peerSuggestionOf(lastVoice)) {
          return json(res, 409, { code: "peer_reply_loop", message: "This turn answers a suggestion from another project. Reply in this project's chat; a person must speak here before this project sends a suggestion again." });
        }
        const requestedBy = deps.hub.actingHumanOf(pid);
        const targetRecord = deps.registry.get(target.id)!;
        const out = deps.hub.deliverPeerSuggestion(targetRecord, { id: source.id, name: source.name }, requestedBy ? { id: requestedBy.id, name: requestedBy.name } : null, text);
        log.info("peer suggestion delivered", { project: pid, target: target.id, messageId: out.messageId, held: out.held, chars: text.length });
        return json(res, 200, { delivered: true, to: { id: target.id, name: target.name }, messageId: out.messageId, held: out.held });
      }
      // MATLAB 主机连接的运行时配置（genkiai-matlab CLI 的后端；matlab-connect skill 定操作程序）。
      // 验身与 cron 同一张真值表（admitInternalCron：回环 + 活轮 + 本轮 nonce，两席都认）——
      // 写入的是**天天生效的 durable 配置**（之后每次 spawn 的 mcp-config 都按它连 ssh），
      // 僵尸进程手里的旧 nonce 必须当场作废，与 cron 是同一课。status 只读，回环即可。
      // 租户文件按单元存（matlab-remote.ts 文件头）：读写的都是**点名项目那个单元**的一份，与它席位 mcp-config 的解析同一个单元。
      if (path.startsWith("/internal/matlab/") && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const verb = path.slice("/internal/matlab/".length);
        const pid = typeof body?.["projectId"] === "string" ? (body["projectId"] as string) : "";
        if (verb === "status") {
          // 不点名项目（旧 CLI）⇒ 只报宿主配置
          if (!pid || !resolveProject(pid)) return json(res, 200, deps.cfg.matlabRemote ? matlabRemoteStatus(deps.cfg, null) : { configured: false, source: null });
          return json(res, 200, matlabRemoteStatus(deps.cfg, unitScopeOf(pid)));
        }
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        const unit = unitScopeOf(pid);
        const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : null;
        const admission = admitInternalCron({
          engineTurnLive: deps.sessions.hasLiveEngineTurn(pid),
          engineKeyOk: deps.sessions.isCurrentEngineKey(pid, turnKey),
          chatTurnLive: deps.chatTurns.hasLiveTurn(pid),
          chatKeyOk: deps.chatTurns.isCurrentTurnKey(pid, turnKey),
        });
        if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
        if (verb === "set") {
          // 宿主配置（母舰 config.json / STUDIO_MATLAB_*）在场时拒写：resolve 永远压过租户
          // 文件，写了也不生效 —— 静默吞下会让人以为改成功了。
          if (deps.cfg.matlabRemote) {
            return json(res, 409, { code: "host_configured", message: "MATLAB is configured at the host level (config.json / STUDIO_MATLAB_*); the tenant-side file would be ignored" });
          }
          const r = saveTenantMatlabRemote(deps.cfg.dataDir, unit, body ?? {});
          if (!r.ok) return json(res, 400, { code: "bad_config", message: r.error });
          rlog.info("tenant matlab remote configured", { projectId: pid, unit, target: r.remote.target, root: r.remote.root, bin: r.remote.bin });
          return json(res, 200, { ok: true, ...matlabRemoteStatus(deps.cfg, unit) });
        }
        if (verb === "clear") {
          const existed = clearTenantMatlabRemote(deps.cfg.dataDir, unit);
          rlog.info("tenant matlab remote cleared", { projectId: pid, unit, existed });
          return json(res, 200, { ok: true, existed, ...matlabRemoteStatus(deps.cfg, unit) });
        }
        return json(res, 404, { code: "no_such_endpoint", message: `unknown matlab verb: ${verb}` });
      }
      // ElevenLabs API key（Space 级；genkiai-elevenlabs CLI 的后端，skills/elevenlabs 定操作程序）。验身与 matlab 同一张真值表：
      // status 只读、回环即可；set / clear 写的是之后每次 spawn 都带的 durable 配置 ⇒ 活轮 + 本轮 nonce。key 本体不进日志，
      // 回包只给掩码尾号（elevenlabs-key.ts）。真伪核验在席位侧 CLI 做：控制面自己不出网。
      if (path.startsWith("/internal/elevenlabs/") && req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | null;
        const verb = path.slice("/internal/elevenlabs/".length);
        if (verb === "status") return json(res, 200, elevenLabsKeyStatus(deps.cfg.dataDir));
        const pid = typeof body?.["projectId"] === "string" ? (body["projectId"] as string) : "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : null;
        // Assistant（路由标 assistantProject: "owner-turn"）：可见集合 + 主人起的活轮已在 admitInternal 判过，它没有项目轮的 turnKey（同 /internal/remote/）
        const admission = seat?.scope.startsWith("staff:")
          ? { ok: true as const }
          : admitInternalCron({
              engineTurnLive: deps.sessions.hasLiveEngineTurn(pid),
              engineKeyOk: deps.sessions.isCurrentEngineKey(pid, turnKey),
              chatTurnLive: deps.chatTurns.hasLiveTurn(pid),
              chatKeyOk: deps.chatTurns.isCurrentTurnKey(pid, turnKey),
            });
        if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
        const by = seat?.scope ?? null;
        if (verb === "set") {
          const r = saveElevenLabsKey(deps.cfg.dataDir, body?.["api_key"]);
          if (!r.ok) return json(res, 400, { code: "bad_key", message: r.error });
          // 生效集合变了：动策略修订号，三类席位的复用键都带它 ⇒ 正在跑的会话下一轮重起、带上这条 server
          libraryPolicy().noteBuiltinMcpChanged();
          const status = elevenLabsKeyStatus(deps.cfg.dataDir);
          rlog.info("elevenlabs api key configured", { projectId: pid, by, hint: status.hint });
          return json(res, 200, { ok: true, ...status });
        }
        if (verb === "clear") {
          const existed = clearElevenLabsKey(deps.cfg.dataDir);
          if (existed) libraryPolicy().noteBuiltinMcpChanged();
          rlog.info("elevenlabs api key cleared", { projectId: pid, by, existed });
          return json(res, 200, { ok: true, existed, ...elevenLabsKeyStatus(deps.cfg.dataDir) });
        }
        return json(res, 404, { code: "no_such_endpoint", message: `unknown elevenlabs verb: ${verb}` });
      }
      if (path === "/internal/device-preview/ensure" && req.method === "POST") {
        const body = (await readJson(req)) as { projectId?: unknown } | null;
        const pid = typeof body?.projectId === "string" ? body.projectId : "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        try {
          // T90 · 这条是 loopback-only 的内部端点（genkiai-sim CLI 走它），**没有人**在触发 ——
          // 显式标 internal 并把 user/connId 写成 null，绝不编一个假身份冒充人触发。
          const session = await deps.devicePreview.ensure(pid, { source: "internal", user: null, connId: null, via: "http:internal/device-preview/ensure" });
          // remote：genkiai-sim CLI 据此把 xcrun/serve-sim/截图/安装转到远程 Xcode 主机执行
          return json(res, 200, { session, baseUrl: deps.devicePreview.endpointsOf(pid)?.baseUrl ?? null, remote: deps.cfg.xcodeRemote });
        } catch (err) {
          // T176 家族清扫 · `DeviceError` 是**业务失败**，不是源站故障：从前落在 502/501 上，
          // 走 Cloudflare 时 body 一样被换成 HTML，面板拿不到真实原因（与 push-updates 同病）。
          // 这里不能改 200 —— 共享 `req()` 靠 `!res.ok` 抛 ApiError，改 200 会让调用点静默成功；
          // 挪到 4xx 才两头都对：调用点照旧抛，body 照旧过 CF。精确原因始终在 `code` 里。
          if (err instanceof DeviceError) return json(res, 409, { code: err.code, message: err.message });
          throw err;
        }
      }
      if (path === "/internal/device-preview/status" && req.method === "GET") {
        const pid = url.searchParams.get("projectId") ?? "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        return json(res, 200, { session: deps.devicePreview.sessionInfoOf(pid), baseUrl: deps.devicePreview.endpointsOf(pid)?.baseUrl ?? null, remote: deps.cfg.xcodeRemote });
      }
      // 托管 web dev server（genkiai-web CLI 用；与 Preview 面板收敛到同一会话）
      // Assistant 也能点名可见项目（2026-10-13，路由标 assistantProject: "any-turn"）：可见集合与本席活轮已在 admitInternal 判过
      if (path === "/internal/web-preview/ensure" && req.method === "POST") {
        const body = (await readJson(req)) as { projectId?: unknown } | null;
        const pid = typeof body?.projectId === "string" ? body.projectId : "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        try {
          // T295 · 同设备预览（T90）：loopback-only 的内部端点（genkiai-web CLI 走它），没有人在触发 ⇒ internal + 身份两格 null
          // T312 ② · 慢行带这一次起会话的分段（reconcile / evict / detect / open / spawn / listen / rest），与 `web session ready` 同一张表
          timing.slowFields = () => ({ stages: deps.webPreview.startStagesOf(pid, timing.t0) ?? {} });
          return json(res, 200, { session: await deps.webPreview.ensure(pid, { source: "internal", user: null, connId: null, via: "http:internal/web-preview/ensure" }) });
        } catch (err) {
          if (err instanceof DeviceError) {
            // T176 家族清扫（同上）：404 那一支是 UI 依赖的「非故障空态」，保留；其余一律 409。
            return json(res, err.code === "web_no_app" ? 404 : 409, { code: err.code, message: err.message });
          }
          throw err;
        }
      }
      if (path === "/internal/web-preview/status" && req.method === "GET") {
        const pid = url.searchParams.get("projectId") ?? "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        return json(res, 200, { session: deps.webPreview.sessionInfoOf(pid) });
      }
      if (path === "/internal/web-preview/logs" && req.method === "GET") {
        const pid = url.searchParams.get("projectId") ?? "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        return json(res, 200, { logs: deps.webPreview.logsOf(pid) });
      }
      if (path === "/internal/web-preview/stop" && req.method === "POST") {
        const body = (await readJson(req)) as { projectId?: unknown } | null;
        const pid = typeof body?.projectId === "string" ? body.projectId : "";
        if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        // T312 ② · 显式停止带触发方（`web session terminated` 上分得出是 AI 停的、用户停的还是 ensure 判死）
        return json(res, 200, await deps.webPreview.stop(pid, { source: "internal", user: null, connId: null, via: "http:internal/web-preview/stop" })); // `{ pending }`：机器那一半（闸）链路不在时没关成、链路一上来补关
      }

      // 远程协助 · 席位 CLI（genkiai-remote）：全是 POST JSON（回调桥只转 GET / POST），admitInternal 已验席位 token 与归属（body.projectId），这里再过 turnKey（同 matlab / cron）
      if (path.startsWith("/internal/remote/")) {
        if (!deps.remoteAssist) return json(res, 503, { code: "remote_unavailable", message: "Remote Instance is not available on this Studio" });
        const body = req.method === "POST" ? await readJson(req) : null;
        // Assistant 席点名自己的房（`staff:<id>`）= 用主人的 iPhone 插件：房间换算与准入只走 admitIphoneSeat（准入、长轮询等完之后各判一次）；
        // 换不出房间（不是 Assistant 房、主人的插件房间不活）⇒ 与不存在的项目同一个 404
        const iphoneGate = (named: string): { ok: true } | { ok: false; status: number; code: string; message: string } =>
          admitIphoneSeat(deps, req, seat, named)?.admission ?? { ok: false, status: 404, code: "no_project", message: "Project does not exist" };
        return await handleRemoteAssistInternal(deps.remoteAssist, {
          req,
          res,
          url,
          verb: path.slice("/internal/remote/".length),
          body,
          // 席位不能直接点名插件房间（`iphone:<userId>`）：admitInternal 已按归属拒掉，这里也不认
          roomOf: (named) =>
            parseStaffRoom(named) !== null ? (admitIphoneSeat(deps, req, seat, named)?.room ?? null) : parseIphoneRoom(named) === null && resolveProject(named) ? named : null,
          // Assistant（路由标 assistantProject: "owner-turn"）点名项目时，可见集合 + 主人发起的活轮已在 admitInternal 判过；它没有项目轮的 turnKey
          admit: (named, turnKey) =>
            parseStaffRoom(named) !== null
              ? iphoneGate(named)
              : seat?.scope.startsWith("staff:")
                ? { ok: true }
                : admitInternalCron({
                    engineTurnLive: deps.sessions.hasLiveEngineTurn(named),
                    engineKeyOk: deps.sessions.isCurrentEngineKey(named, turnKey),
                    chatTurnLive: deps.chatTurns.hasLiveTurn(named),
                    chatKeyOk: deps.chatTurns.isCurrentTurnKey(named, turnKey),
                  }),
          recheck: (named) => (parseStaffRoom(named) !== null ? iphoneGate(named) : { ok: true }),
          // 2026-11-24 · 这一请求所在的轮（Assistant 点名自己的房）：等锁 / 长轮询前后比，换了一轮不放行
          turnOf: (named) => {
            const staffId = parseStaffRoom(named);
            return staffId ? (deps.staff.browserTurnOf(staffId, headerValue(req, STAFF_KEY_HEADER) ?? "")?.turnId ?? null) : null;
          },
          // 2026-11-24 · 手机操作锁里的身份：Assistant 席点名自己的房（= 主人的 iPhone 插件）⇒ `staff:<id>` 与它的名字
          party: (() => {
            const named = typeof (body as { projectId?: unknown } | null)?.projectId === "string" ? ((body as { projectId: string }).projectId) : "";
            const staffId = parseStaffRoom(named);
            const staff = staffId && seat?.scope === named ? deps.db.getStaff(staffId) : null;
            return staff ? { id: `staff:${staff.id}`, label: staff.name || "an assistant" } : null;
          })(),
        });
      }

      // ── 远程协助 · 主机面（/remote-assist/ 前缀下：主机 token，不走登录票也不在同源闸下；relay 对这个前缀免门户身份；WS 入口在 studio.ts routeUpgrade） ──
      if (path.startsWith("/remote-assist/")) {
        if (!deps.remoteAssist) return json(res, 404, { code: "no_such_route", message: "Remote Instance is not available on this Studio" });
        return await handleRemoteAssistHost(deps.remoteAssist, req, res, url);
      }

      // ── 设备预览反代（模拟器 MJPEG/ax） ──
      if (deps.deviceProxy.matches(path)) {
        const deviceUser = deps.auth.authenticate(req);
        if (!deviceUser) return json(res, 401, { code: "unauthorized", message: "Please sign in first" });
        const devicePid = deps.deviceProxy.projectIdOf(path);
        if (!devicePid || !deps.hub.canAccess(deviceUser, devicePid)) {
          return json(res, 403, { code: "forbidden", message: "This project is not visible to your team" });
        }
        // 项目必须存在（第二轮安全检测 A2-1）：admin 对任何 projectId 都 canAccess，从前不存在的 id 照样拿到 shell 页。
        // 排在 canAccess 之后：看不见的人对「不存在」与「不给看」拿到同一个 403
        if (!resolveProject(devicePid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        // mobile WebView 首帧 ?token= 引导：种 cookie 后 302 去 token（见 `bootstrapPreviewToken`）
        if (url.searchParams.has("token")) return bootstrapPreviewToken(deps, res, url);
        return deps.deviceProxy.handleHttp(req, res);
      }

      // ── 托管 web 预览反代（每项目 dev server） ──
      if (deps.webProxy.matches(path)) {
        // 能力路径（/preview/web/:pid/:nonce/…）：nonce 即凭证，代理内部校验 —— 免 cookie，
        // 沙箱 iframe（opaque origin 不发 SameSite cookie）与 WebView 都能加载资产
        // 项目必须存在（第二轮安全检测 A2-1 / A2-3）：不存在的 id 不进等待页、不进 ensure —— 从前 admin 点一条
        // `/preview/web/<带 </script> 的 id>/` 就执行脚本，`..%2F` 的 id 拼进 pidfile 路径能删 dataDir 下的 .json。
        // 能力路径不经登录：项目不在时回与 nonce 不符同一个 404，不给匿名方探项目 id
        if (deps.webProxy.isCapabilityPath(path)) {
          if (!resolveProject(deps.webProxy.projectIdOf(path))) return deps.webProxy.rejectCapabilityPath(req, res);
          return deps.webProxy.handleHttp(req, res, null, timing);
        }
        const webUser = deps.auth.authenticate(req);
        if (!webUser) return json(res, 401, { code: "unauthorized", message: "Please sign in first" });
        const webPid = deps.webProxy.projectIdOf(path);
        if (!webPid || !deps.hub.canAccess(webUser, webPid)) {
          return json(res, 403, { code: "forbidden", message: "This project is not visible to your team" });
        }
        if (!resolveProject(webPid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
        if (url.searchParams.has("token")) return bootstrapPreviewToken(deps, res, url);
        // T295 · 裸根 HTML 请求会后台自启（新标签打开预览链接那一路）：触发方 = 已过 cookie 鉴权的这个人
        return deps.webProxy.handleHttp(req, res, { source: "user", user: webUser.name, connId: webUser.id, via: "http:preview/web/autostart" }, timing);
      }
      // ── 托管 web 预览 · 按 Referer 回路由（2026-09-11）：剥前缀模式下应用的绝对路径请求（/_next/…、/api/…）
      //    落在 Studio 根上，凭 Referer 里的能力路径（含 nonce = 凭证）转回它的 dev server；顶层导航 302 回能力路径。
      //    必须排在 /api /internal 与 SPA 兜底之前，否则会被它们吃掉；Referer 不指向活会话时一个字节不碰。
      {
        const rr = deps.webProxy.refererSession(req);
        if (rr && resolveProject(rr.projectId)) {
          if (deps.webProxy.handleRefererRouted(req, res, rr, timing)) return;
        }
      }

      // ── `/preview/` 下只有上面两条反代（设备 / 托管 web）。从前这里还有一条 `/preview/:pid/:tid/…`：把成员登记的任意外部 URL
      //    以 Studio 自己的源返回（还剥掉上游的 CSP / X-Frame-Options）—— 对方的脚本就在 Studio 源里跑，读得到会话令牌。
      //    整条路由连同登记接口已下掉；这里显式 404，不让它落到 SPA 兜底页。
      if (path.startsWith("/preview/")) return json(res, 404, { code: "no_such_route", message: "Unknown preview route" });

      // ── 同源闸（origin-gate.ts）：靠 cookie / 门户断言认人的写请求，只认本源页面发出的 ─────────────
      // 排在预览反代与 Referer 回路由**之后**：被预览应用自己的 `POST /api/…` 走的是上面那条路（沙箱 iframe 的 Origin 是 `null`），
      // 不该撞这道闸；排在所有 `/auth/` `/api/` 路由**之前**：拒绝发生在任何副作用之前。
      if (isAmbientWrite(req, path)) {
        if (originVerdict(req, deps.originAllow ?? NO_ORIGINS) === "cross") {
          rlog.warn("cross-origin write rejected", { method: req.method, path: path.slice(0, 160), origin: String(req.headers.origin ?? "").slice(0, 160), site: req.headers["sec-fetch-site"] ?? null });
          return json(res, 403, { code: "cross_origin", message: "Cross-origin requests are not allowed." });
        }
        ambientWrites.add(req);
      }

      // ── OAuth 浏览器流 ───────────────────────────────────────────────
      // T146 · App 用门户票换一张本 space 的会话票 —— 只登一次那条路的 iOS 半。
      // 闸在 relay：这个请求能到这儿，说明门户会话已验过且断言已附上；
      // 授权仍是租户自己的规则（relaySignIn 里调的就是 Google 回调用的同一个 upsertGoogleUser）。
      if (path === "/auth/portal" && req.method === "POST") {
        const minted = deps.auth.relaySignIn(req);
        if (!minted) return json(res, 401, { code: "unauthorized", message: "Portal sign-in is not available here" });
        return json(res, 200, { token: minted.token, user: { ...minted.user, spaceAdmin: isSpaceAdmin(minted.user, deps.cfg, deps.db) } });
      }
      if (path === "/auth/google/start") return deps.auth.googleStart(req, res, url.searchParams.get("platform") ?? "web");
      if (path === "/auth/google/callback") return await deps.auth.googleCallback(req, res);

      // ── 公开 API ────────────────────────────────────────────────────
      if (path === "/api/meta") {
        const metaUser = deps.auth.authenticate(req);
        const usageFor = async (userId: string) => {
          const snapshot = await getCliUsageSnapshot();
          if (!snapshot.projects?.length) return snapshot;
          if (!deps.db.isAdminMember(userId)) {
            const visible = new Set([...deps.db.visibleProjectIdsFor(userId), ...deps.staff.assembleStaffInfosFor(userId).map((s) => staffRoomKey(s.id))]);
            return scopeCliUsage(snapshot, visible);
          }
          const usage = scopeCliUsage(snapshot, "all");
          const projects = usage.projects?.map((row) => {
            const staffId = parseStaffRoom(row.projectId);
            const ownerId = staffId ? deps.db.getStaff(staffId)?.ownerUserId : null;
            const ownerName = ownerId ? deps.db.getUserById(ownerId)?.name.trim() : null;
            return ownerName ? { ...row, name: `${row.name} [${ownerName}]` } : row;
          });
          return { ...usage, projects };
        };
        return json(res, 200, {
          name: "GenkiAI Studio",
          // 这台机器所属的 Space 名（母舰为 undefined）—— 客户端标题栏用它（`studioTitle`）
          ...(deps.cfg.relay?.tenant ? { tenant: deps.cfg.relay.tenant } : {}),
          version: deps.meta.version,
          tailnetHost: deps.meta.tailnetHost ?? undefined,
          googleAuth: !!deps.cfg.google,
          devLogin: deps.cfg.devLogin,
          engine: deps.cfg.engine,
          // 2026-09-22 · 活目录：出厂 ⊕ Space model configuration（管理员保存后客户端 refreshMeta 即见）；
          // 选择器只给这台机器跑得了的（`selectableCatalog`：接入端连着却不管 Gemini ⇒ 没有 Gemini 模型）
          modelCatalog: modelCatalogForMeta(selectableCatalog()),
          // Clients narrow the Review row to these (absent from an older Studio ⇒ Claude and Codex only)
          reviewProviders: reviewProviders(),
          defaultModel: deps.cfg.model,
          defaultEffort: deps.cfg.effort,
          planModel: deps.cfg.planModel,
          planEffort: deps.cfg.planEffort,
          reviewModel: deps.cfg.reviewModel,
          reviewEffort: deps.cfg.reviewEffort,
          chatModel: deps.cfg.chatModel,
          chatEffort: deps.cfg.chatEffort,
          ...(metaUser ? { cliUsage: await usageFor(metaUser.id) } : {}),
          // T53：CLI 版本体检结果（Status 视图读它渲染当前版本 + 过期警告条）。
          // **读侧也要按引擎关门**：体检只在真引擎下跑并落 kv，但 kv 是留在 dataDir 里的 ——
          // 同一个 dataDir 先跑真引擎、再以 mock 起，这里会把上一轮的旧行原样端出去，
          // Status 于是对着一个 mock 根本不用的二进制报"版本过期"。留着 kv（回真引擎时是有用的
          // 排查记录），只是 mock 下不端。
          ...(metaUser && deps.cfg.engine !== "mock" ? { cliVersion: readCliVersionHealth(deps.db) } : {}),
          // T54：**只要登录了就给** —— 非 owner 也必须看得见当前活跃账号，只是切不动。
          ...(metaUser ? { claudeAccounts: claudeAccountsMeta(metaUser.role === "owner") } : {}),
          // 多账号注册表 + 每账号 quota。quota 只端缓存（后台异步刷新）——首采可能要等
          // codex app-server 起停 20s+，绝不能把 /api/meta 挂在上面。
          ...(metaUser ? { cliAccounts: cliAccountsMeta(metaUser.role === "owner") } : {}),
          // 2026-10-25 · AI 计费方式（平台额度 / 订阅账号）：登录了就给（Status 面板显示剩余；前置选择只对 owner 弹，客户端按 role 判）
          ...(metaUser && deps.aiBilling ? { aiBilling: deps.aiBilling.view() } : {}),
          // T157 · 版本 + 管理面开关（租户表只有 owner 拿得到数据；这里只告诉 UI 要不要画那一块）
          build: { version: deps.build.version, sha: deps.build.sha, publishedAt: deps.build.publishedAt },
          // 2026-09-13 · 档位（relay hello.ok 下发）与存储用量 / 含量（夜间 du 采样）：只给登录用户；母舰 / 无档位缺席
          ...(metaUser ? metaPlanFields(deps) : {}),
          relayAdmin: !!deps.relayAdmin && !!metaUser && isGenkiAIAdmin(metaUser, deps.cfg),
          // 设置区「切换 Space」入口 / Space 已删除的落点（web 直接跳门户；iOS 有内嵌门户屏，不消费它）。
          // T147 同款：入口云可以配多个基域（relay `baseDomains`），静态配置只描述得了
          // 一个域 —— 真经 relay 进来的请求按**这一发的 Host** 推门户（去掉租户段就是基域），
          // 推不出（直连隧道 / Host 异常）才回静态配置。基域 `/` 是 welcome 页，门户页在 `/console`（relay PORTAL_CONSOLE_PATH）。
          // 2026-10-30 自节点 · 没有门户（cfg.portalUrl null：自节点 / STUDIO_PORTAL_URL=none）⇒ 不下发这一格，web 不画 Switch 键
          ...(portalOriginFor(req, deps) ? { portalUrl: `${portalOriginFor(req, deps)}/console` } : {}),
          // 2026-10-30 自节点（research/self-node-docker-plan-2026-10-30.md §2.2 / §4）· 本地账号密码开关、首启待办、节点身份（只在节点形态下发）、REST 协议版本
          passwordAuth: deps.cfg.passwordAuth,
          setupRequired: deps.cfg.passwordAuth && deps.db.userCount() === 0,
          ...(deps.cfg.node ? { node: { name: deps.cfg.node.name, id: deps.pushNode?.nodeId() ?? null, auth: "password" as const } } : {}),
          apiVersion: 1,
        });
      }
      if (path === "/api/auth/dev" && req.method === "POST") {
        const body = await readJson(req);
        const out = deps.auth.devLogin(typeof body?.name === "string" ? body.name : undefined, req.headers["accept-language"]);
        res.setHeader("set-cookie", deps.auth.sessionCookieHeader(out.token));
        return json(res, 200, out);
      }
      // 2026-10-30 自节点 · 本地账号密码的四条登录口（登录闸之前）：密码登录 / 凭邀请链接注册 / 首启建 owner / 凭重置链接设新密码（2026-11-04）。
      // 回执与 /api/auth/dev 同形 `{ token, user }` + 会话 cookie；密码登录没开 ⇒ 404（与没有这条路一样）。限流键 = 来源地址（clientIpOf）。
      if ((path === "/api/auth/password" || path === "/api/auth/register" || path === "/api/auth/setup" || path === "/api/auth/reset") && req.method === "POST") {
        if (!deps.cfg.passwordAuth) return json(res, 404, { code: "not_found", message: `No such endpoint: ${path}` });
        const body = await readJson(req);
        const lang = req.headers["accept-language"];
        const ip = clientIpOf(req, deps.cfg.trustedProxies);
        let out: Awaited<ReturnType<AuthService["passwordLogin"]>>;
        try {
          out =
            path === "/api/auth/password"
              ? await deps.auth.passwordLogin(body?.email, body?.password, lang, ip)
              : path === "/api/auth/register"
                ? deps.auth.register({ inviteToken: body?.token, login: body?.login, name: body?.name, password: body?.password, acceptLanguage: lang, ip })
                : path === "/api/auth/setup"
                  ? deps.auth.setup({ setupToken: body?.setupToken, email: body?.email, name: body?.name, password: body?.password, acceptLanguage: lang, ip })
                  : deps.auth.resetPassword({ token: body?.token, password: body?.password, acceptLanguage: lang, ip });
        } catch (err) {
          if (err instanceof AuthError && err.status === 429 && err.message === AUTH_BUSY_MESSAGE) return busyReply(res, err); // 登录口的 scrypt 并发满了
          throw err;
        }
        // 注册认领了邀请（team 成员变了）、首启建了 admin 组：在线的管理面板与门户担保名单跟上
        if (path === "/api/auth/register" || path === "/api/auth/setup") deps.hub.broadcastTeams();
        // 凭链接重置了密码：auth 已收掉此人全部旧票，在线连接（/ws、/ws/liveview）也当场登出；留的是这一发回执里的新票（还没有连接）
        if (path === "/api/auth/reset") revokeUserSessions(deps, out.user.id, "signout", out.token);
        res.setHeader("set-cookie", deps.auth.sessionCookieHeader(out.token));
        return json(res, 200, { token: out.token, user: { ...out.user, spaceAdmin: isSpaceAdmin(out.user, deps.cfg, deps.db) } });
      }
      // A11-2 · App 的 Google 登录（PKCE S256）：先领 verifier / challenge，start 带 challenge；回跳只给一次性 code，
      // 连 verifier 一起来这里换票（code 一次性、60 秒，对不上当场作废 ⇒ 400）。
      if (path === "/api/auth/mobile/begin" && req.method === "POST") return json(res, 200, deps.auth.mobileBegin());
      if (path === "/api/auth/mobile/exchange" && req.method === "POST") {
        const body = await readJson(req);
        return json(res, 200, deps.auth.mobileExchange(body?.code, body?.verifier));
      }

      // 2026-09-12 · 浏览器端「页面炸了」的上报口（web `lib/client-error.ts`：根级 ErrorBoundary + window error /
      // unhandledrejection）。起因：iPad Safari 进 Space 加载一会整页黑屏 —— web 此前没有 boundary，React 树里任何一处
      // 抛出就卸整棵树，人只见黑、服务端只见断线。登录前后都收（登录页也可能炸），有票就记人；只落一行 WARN
      // （`client error`，字段脱敏截断），不入库；每人 / 每 IP 每分钟 30 条，超了 429。来源 IP 与密码登录同一个口径（clientIpOf）：
      // 经 Caddy 进来的套接字对端全是代理，按它算就成了所有未登录的人共用一个桶，一个人就能把全体的上报挤成 429。
      if (path === "/api/client-error" && req.method === "POST") {
        // 预算先于读体（AUDIT 29984262 @ df475783 nit）：被限流的来源一个字节都不用收（readJson 另有 2MB 硬上限兜底）。
        const who = deps.auth.authenticate(req);
        const budgetKey = who ? `u:${who.id}` : `ip:${clientIpOf(req, deps.cfg.trustedProxies)}`;
        if (!takeClientErrorBudget(budgetKey)) return json(res, 429, { code: "rate_limited", message: "Too many error reports" });
        const body = await readJson(req);
        const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.length > 0 ? redactForLog(v, n) : undefined);
        const kind = body?.kind === "render" || body?.kind === "error" || body?.kind === "unhandledrejection" ? body.kind : "unknown";
        const uaHeader = req.headers["user-agent"];
        log.warn("client error", {
          kind,
          message: str(body?.message, 600) ?? "(no message)",
          stack: str(body?.stack, 3000),
          componentStack: str(body?.componentStack, 1500),
          url: str(body?.url, 300),
          ua: str(body?.ua, 300) ?? (typeof uaHeader === "string" ? uaHeader.slice(0, 300) : undefined),
          version: str(body?.version, 80),
          room: str(body?.room, 200),
          at: str(body?.at, 40),
          user: who ? who.name : null,
        });
        res.statusCode = 204;
        res.end();
        return;
      }

      // ── ops.rsi.am（client/ops 独立控制页）的运维口：Bearer opsToken，不走登录票 —— 放在登录闸之前（ops-api.ts）
      if (path.startsWith("/api/ops/")) return handleOpsApi(deps, req, res, path);
      // ── 2026-10-30 自节点 · 登录闸之前的两条公开口：远程协助二进制下载（assist-dl.ts）与节点本地 genkiai-notify 口（notify-local.ts，凭据 = token）
      if (path.startsWith("/dl/") && (await handleAssistDownload(deps, req, res, path))) return;
      if (path.startsWith("/notify/") && (await handleLocalNotify(deps, req, res, path))) return;

      // ── 以下都要登录 ────────────────────────────────────────────────
      if (path.startsWith("/api/")) {
        const user = deps.auth.authenticate(req);
        if (!user) return json(res, 401, { code: "unauthorized", message: "Please sign in first" });
        // ── 2026-10-30 自节点 · 登录之后的两组口：推送登记票据（push-node-api.ts）与节点管理页（admin-api.ts，owner 闸在模块里）
        if (path.startsWith("/api/push/") && (await handlePushNodeApi(deps, req, res, path, user))) return;
        if (path.startsWith("/api/node/") && (await handleAdminApi(deps, req, res, path, user))) return;
        // 2026-10-28 · App Review 演示用户：Space 共用的东西、Assistant 房、远程主机等的写一律拒（demo-user.ts）
        if (isDemoUser(user)) {
          const refusal = demoHttpRefusal(req.method ?? "GET", path);
          if (refusal) {
            rlog.info("demo user request refused", { method: req.method, path, reason: refusal });
            return json(res, 403, { code: "demo_refused", message: DEMO_REFUSED_MESSAGE });
          }
        }

        // T109 面D：Ethan 专属工具链功能（内部工具页）的后端。**服务端强制隔离** ——
        // 外部租户即使拿到 deep-link/直接构造这条 API，也必须 403（不是只在 UI 藏入口，
        // 那是本判据明文排除的更弱做法）。gate 早于任何内部工具子路由的分发。
        if (path.startsWith("/api/internal-tools")) {
          if (!deps.cfg.internalTools) {
            return json(res, 403, { code: "internal_tools_disabled", message: "Internal toolchain features are not available on this tenant." });
          }
          if (user.role !== "owner") {
            return json(res, 403, { code: "forbidden", message: "Owner only." });
          }
          if (path === "/api/internal-tools/status" && req.method === "GET") {
            return json(res, 200, { available: true, host: deps.meta.tailnetHost, relay: !!deps.cfg.relay });
          }
          return json(res, 404, { code: "not_found", message: "unknown internal tool" });
        }

        // 设备推送登记（mobile：注册 / 注销本机 APNs token）
        if (path === "/api/devices" && req.method === "POST") {
          const body = (await readJson(req)) as { token?: unknown; platform?: unknown } | null;
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不登记（收了票的会话不能再登一台设备收推送）
          const token = typeof body?.token === "string" ? body.token.trim() : "";
          // 5-2 · APNs device token = 十六进制（历史 32 字节 = 64 hex；Apple 不保证不变长，放宽到 64–200 hex 以免未来真机被拒）。
          // 非十六进制 / 空 / 超长一律拒：从前只做非空判，任意串都能灌进登记表、无界堆积。
          if (!/^[0-9a-f]{64,200}$/i.test(token)) return json(res, 400, { code: "bad_token", message: "Missing or malformed device token" });
          const platform = body?.platform === "ios" ? "ios" : "ios";
          deps.db.registerDevice(user.id, token, platform);
          // 这枚 token 本进程判死删过、现在又登记回来 ⇒ push.ts 打一行边沿 INFO（谁、哪个 UA 交回来的）。普通登记与续登零行。
          const uaHeader = req.headers["user-agent"];
          noteDeviceRegistered({ token, userId: user.id, platform, ua: typeof uaHeader === "string" ? uaHeader : null });
          // T109 面B：relay 形态下 device token 注册随之上云（通用 APNs 的登记面；
          // 发送时仍显式带 token，登记表只是云侧的对账/重放锚点）
          deps.relayClient?.registerApnsToken(token);
          deps.notifySync?.schedule("device");
          return json(res, 200, {});
        }
        const deviceDel = path.match(/^\/api\/devices\/([^/]+)$/);
        if (deviceDel && req.method === "DELETE") {
          const deviceToken = decodeURIComponent(deviceDel[1]!);
          // 2026-10-30 自节点 review · 只有真从**本人名下**删掉了一行才去 relay 撤：别人的 token / 句柄（知道了也一样）删不动、也撤不动
          if (deps.db.deleteDevice(deviceToken, user.id) > 0) {
            deps.relayClient?.unregisterApnsToken(deviceToken);
            // 2026-10-30 自节点 · 登记表里存的是 relay 句柄 ⇒ 顺带让 relay 删掉它（尽力，失败只记日志）
            if (deps.cfg.node) void deps.pushNode?.deleteHandle(deviceToken);
            deps.notifySync?.schedule("device");
          }
          return json(res, 200, {});
        }

        // 浏览器推送登记（web：applicationServerKey 下发 + 本浏览器订阅的注册/注销）
        if (path === "/api/web-push/key" && req.method === "GET") {
          return json(res, 200, { key: deps.webPush.publicKey() });
        }
        if (path === "/api/web-push/subscribe" && req.method === "POST") {
          const body = (await readJson(req)) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不登记
          const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : "";
          const p256dh = typeof body?.keys?.p256dh === "string" ? body.keys.p256dh : "";
          const auth = typeof body?.keys?.auth === "string" ? body.keys.auth : "";
          // 密钥结构在门口就验死（65B 未压缩 P-256 点 + 16B auth secret）——
          // 收下坏钥匙的订阅只会在每次投递时加密失败，永无送达可能
          if (!/^https:\/\/.+/.test(endpoint) || fromB64Any(p256dh).length !== 65 || fromB64Any(auth).length !== 16) {
            return json(res, 400, { code: "bad_subscription", message: "Missing or invalid push subscription" });
          }
          // 四调（用户指令）：订阅登记即自动清掉同人**其他站点**的订阅——哪个站在用保留哪个站。
          // site 取请求头（Origin 优先，兜底 Host）而不是收客户端 payload：一致性判据不吃自报值。
          const site = webPushSiteOf(req);
          const prunedSites = deps.db.registerWebPush(user.id, { endpoint, p256dh, auth }, site);
          deps.notifySync?.schedule("webpush");
          // R8-T4-2 · 端点在别人名下、密钥又对不上 ⇒ 不改绑（见 db.registerWebPush）
          if (prunedSites === null) return json(res, 409, { code: "subscription_owned", message: "This push subscription belongs to another account." });
          if (prunedSites > 0) rlog.info("web push other-site subs pruned on subscribe", { userId: user.id, site, removed: prunedSites });
          return json(res, 200, {});
        }
        // 2026-10-03 · 页面启动时问一次：本浏览器这条订阅登记上没有（`registered`），以及这个人在**别的站点**
        // 还有没有订阅（`otherSites`，去重的 Origin）。迁域后旧站的订阅还在投递、新站一条没有时，页面据此
        // 自动搬过来（本站已授权）或提示一键开启（lib/push.ts）。只读，不动任何一行
        if (path === "/api/web-push/status" && req.method === "POST") {
          const body = (await readJson(req)) as { endpoint?: unknown } | null;
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : "";
          const site = webPushSiteOf(req);
          const rows = deps.db.webPushSitesForUser(user.id);
          // 存量 site 为 NULL 的行（四调之前登记、之后再没开过页面）说不清是哪个站，不算
          const otherSites = [...new Set(rows.flatMap((r) => (r.site && r.site !== site && r.endpoint !== endpoint ? [r.site] : [])))];
          return json(res, 200, { registered: !!endpoint && rows.some((r) => r.endpoint === endpoint), otherSites });
        }
        // T126 · 「只在本站点收通知」：清掉本人在其它站点留下的订阅。
        // **keep 必须是他自己名下现存的那条**——否则一个瞎填的 endpoint 会把他所有订阅一把清空
        // （"删到只剩一条不存在的"= 全没了）。作用面只在 web_push_subs：APNs 设备与项目静音不碰。
        if (path === "/api/web-push/prune" && req.method === "POST") {
          const body = (await readJson(req)) as { endpoint?: unknown } | null;
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : "";
          if (!/^https:\/\/.+/.test(endpoint)) return json(res, 400, { code: "bad_request", message: "Missing endpoint" });
          if (!deps.db.webPushForUser(user.id).some((s) => s.endpoint === endpoint)) {
            return json(res, 400, { code: "unknown_subscription", message: "That subscription is not registered for this account" });
          }
          const removed = deps.db.pruneOtherWebPush(user.id, endpoint);
          deps.notifySync?.schedule("webpush");
          rlog.info("web push pruned", { userId: user.id, removed });
          return json(res, 200, { removed });
        }
        if (path === "/api/web-push/unsubscribe" && req.method === "POST") {
          const body = (await readJson(req)) as { endpoint?: unknown } | null;
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          if (typeof body?.endpoint !== "string" || !body.endpoint) return json(res, 400, { code: "bad_request", message: "Missing endpoint" });
          deps.db.deleteWebPush(body.endpoint, user.id);
          deps.notifySync?.schedule("webpush");
          return json(res, 200, {});
        }

        if (path === "/api/auth/logout" && req.method === "POST") {
          // T229 · 删票与踢连接是同一个动作：登出（含 HUD 移除账号 `logoutWith`）后，持这张票仍在线的 WS
          // 不能再借长连接续命（AUDIT `8e06a6eb`：另一标签页带死票照常聊天，点图片附件才撞 401）
          const revoked = deps.auth.tokenFromRequest(req);
          deps.auth.logout(req);
          if (revoked) {
            // **每一个**持票 WS 端点都要踢（grade#1 R1：/ws/liveview 用的是同一张票）
            deps.hub.revokeToken(revoked);
            deps.liveView?.revokeToken(revoked);
            deps.phoneView?.revokeToken(revoked);
          }
          res.setHeader("set-cookie", deps.auth.cookieHeaderForLogout());
          return json(res, 200, {});
        }
        // 看自己的那份 user 带 `spaceAdmin`（与 ws-hub auth.ok 同一位；第5轮 review F2）
        if (path === "/api/me" && req.method === "GET") return json(res, 200, { ...user, spaceAdmin: isSpaceAdmin(user, deps.cfg, deps.db) });
        // 2026-10-30 自节点 · 本人改密（必须给对当前密码；密码登录没开 ⇒ 404）
        if (path === "/api/me/password" && req.method === "POST") {
          if (!deps.cfg.passwordAuth) return json(res, 404, { code: "not_found", message: `No such endpoint: ${path}` });
          const body = await readJson(req);
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          // 2026-10-30 自节点 review · 改成之后本人别的会话票全作废、别的在线连接当场登出；发这一发的那张票与它的连接留着
          const current = deps.auth.tokenFromRequest(req);
          await deps.auth.changePassword(user, body?.current, body?.next, current); // review#4 · 异步 scrypt、并发封顶（满了 429 busy）、每人每分钟尝试封顶
          revokeUserSessions(deps, user.id, "signout", current);
          return json(res, 200, { ok: true });
        }
        // 2026-09-17 · Auto-Input 预设列表跟人走（平台按邮箱同桶：主站 / 任意 Space / 任意设备同一份；无平台通道回落本机 kv）
        if (path === "/api/me/auto-input" && (req.method === "GET" || req.method === "PUT")) return await handleAutoInput(deps, req, res, { id: user.id, email: user.email });
        // 2026-09-17 · 本周会议分钟：两端录音器开场前看一眼（用完了就不开新场），录制中 HUD 据它算「本周还剩」
        if (path === "/api/me/meeting-budget" && req.method === "GET") return await handleMeetingBudget(deps, res, { id: user.id, email: user.email });
        // Teams 参会 ·「我的声音」：录、听、删都只碰登录的这个人自己的那一份（路径里没有别人的 id 可填）
        if (path === MEETBOT_MY_VOICE_PATH || path === MEETBOT_MY_VOICE_SAMPLE_PATH) return await handleMyVoice(deps, req, res, url, user.id, path);
        // T67 · owner-only 只读历史审计：直接从完整 queue/runLog + New Chat 截点之前也保留的
        // 原始消息表建立母集。普通 /messages API 会受 chatCut 与 200 条分页上限影响，不够做全量回顾。
        if (path === "/api/quality/carry-over-audit" && req.method === "GET") {
          requireOwner(user);
          const rawSince = Number(url.searchParams.get("since") ?? T47_STARTED_AT);
          const rawUntil = Number(url.searchParams.get("until") ?? Date.now());
          if (!Number.isFinite(rawSince) || !Number.isFinite(rawUntil) || rawSince < 0 || rawUntil < rawSince) {
            return json(res, 400, { code: "bad_window", message: "since/until must be a valid millisecond window" });
          }
          const projects = deps.hub.assembleProjects(user).map((project) => ({
            id: project.id,
            name: project.name,
            queue: deps.db.listQueue(project.id),
            messages: deps.db.chatMessagesSince(project.id, rawSince).filter((message) => message.createdAt <= rawUntil),
          }));
          return json(res, 200, buildCarryOverAudit(projects, rawSince, rawUntil));
        }
        // web Google 回调只种 HttpOnly cookie —— SPA 开机用它换 bearer（同源请求才带 cookie）
        if (path === "/api/session" && req.method === "GET") return json(res, 200, { token: deps.auth.tokenFromRequest(req), user: { ...user, spaceAdmin: isSpaceAdmin(user, deps.cfg, deps.db) } });
        if (path === "/api/me" && req.method === "PATCH") {
          const body = await readJson(req);
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          let out = user;
          // 名字先判完再落任何一项：空名 / 重名被拒时，同一请求里的语言也不该半截生效
          let name: string | undefined;
          // 2026-10-28 · App Review 演示用户可以改输出语言，不能改显示名（demo-user.ts）
          if (body?.name !== undefined && isDemoUser(user)) return json(res, 403, { code: "demo_refused", message: DEMO_REFUSED_MESSAGE });
          if (body?.name !== undefined) {
            // 单行、去控制符与双向（bidi）控制符、折叠空白，再封顶 40：显示名原样进聊天转写行与引擎提示词
            // （权重最高处的 submitter 指令），内部换行 / 控制符会被用来伪造转写行、冒充他人或注入指令（与 sanitizeSkillName 同法）。
            name = String(body.name)
              // eslint-disable-next-line no-control-regex
              .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 40);
            if (!name) return json(res, 400, { code: "bad_name", message: "Name cannot be empty" });
            // R8-T4-3 · 本 Space 内显示名唯一（db.displayNameTaken 的折叠口径）：改成别人的名字 ⇒ 409
            if (deps.db.displayNameTaken(name, user.id)) return json(res, 409, { code: "name_taken", message: "Another member already uses this name. Choose a different one." });
          }
          if (body?.lang !== undefined) {
            if (body.lang !== "zh-CN" && body.lang !== "en") return json(res, 400, { code: "bad_lang", message: "Output language only supports Chinese / English" });
            deps.db.setUserLang(user.id, body.lang);
            // 面板帧全是事件驱动 —— 语言改完立刻按新语言重发在线连接的本地化快照，
            // 否则用户切完语言盯着的还是旧语言帧（2026-08-20 Ethan 两轮「切了没变化」）。
            deps.hub.refreshReaderLang(user.id);
            out = { ...out, lang: body.lang };
          }
          if (name !== undefined) {
            deps.db.updateUserName(user.id, name);
            deps.hub.refreshUserName(user.id, name);
            out = { ...out, name };
          }
          if (body?.lang === undefined && body?.name === undefined) return json(res, 400, { code: "bad_request", message: "Missing updatable fields" });
          return json(res, 200, { ...out, spaceAdmin: isSpaceAdmin(user, deps.cfg, deps.db) });
        }
        // ── T54 · Claude 双账号 ────────────────────────────────────────
        // GET：**所有登录用户**都读得到当前活跃账号（Details 原话是"其他成员只能看到
        // 当前活跃账号"，不是看不到）。
        if (path === "/api/claude-account" && req.method === "GET") {
          return json(res, 200, claudeAccountsMeta(user.role === "owner"));
        }
        // POST：**owner-only**，而且**必须在写盘之前**就拒 —— 先写后拒会把账号真的切了，
        // 再返回 403 只是骗了客户端（rubric R4）。
        if (path === "/api/claude-account" && req.method === "POST") {
          if (user.role !== "owner") return json(res, 403, { code: "forbidden", message: "Only the owner can switch the Claude account." });
          const body = await readJson(req);
          requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
          if (!isClaudeAccountId(body?.id)) return json(res, 400, { code: "bad_account", message: "Unknown Claude account." });
          const before = readClaudeAccounts();
          // 多账号化：id 合法性 = 注册表成员资格（2-8：注册表在接入端，这里问的是镜像）。
          if (!before.accounts.some((a) => a.id === body.id)) return json(res, 400, { code: "bad_account", message: "Unknown Claude account." });
          if (before.active === body.id) {
            // 已经是这个账号 ⇒ 不写盘。
            return json(res, 200, { ...claudeAccountsMeta(true), restarting: false });
          }
          // W6（决议 40 ④）：切号**不重启** —— 镜像当场改 + 凭据版本 +1，接入端改注册表（2-8），活流下一轮换人、
          // 跑着的那一轮不打断。`restarting` 字段留着（恒 false）：老客户端照旧读得到。接入端拒了 ⇒ 镜像已拨回，回 400 带原因。
          try {
            const switched = await switchCliAccount("claude", body.id).confirmed;
            return json(res, 200, { ...claudeAccountsMeta(true), active: switched.active, restarting: false });
          } catch (err) {
            return json(res, 400, { code: "account_switch_failed", message: err instanceof Error ? err.message : String(err) });
          }
        }
        // ── 席位 root 通道的放行（2026-09-25 决议 38）：Status 页「Root approvals」块 ─────────────────
        // 决议 B-F1（第5轮）：读 / 撤都限本 Space 指定创作者（`isSpaceAdmin`，与作答 seat-root 卡、推送受众同一集合）；
        // projectId 空 = 全部项目（owner 总览）。Admin 组日常管理员不再能读 / 撤别人 Space 的 root 放行。
        if (path === "/api/seat-root" && req.method === "GET") {
          if (!isSpaceAdmin(user, deps.cfg, deps.db)) return json(res, 403, { code: "forbidden", message: "Only the Space owner can view root approvals." });
          const pid = url.searchParams.get("projectId")?.trim() || null;
          if (pid && !resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
          return json(res, 200, {
            grants: deps.seatRoot.activeGrants(pid),
            audit: pid ? deps.seatRoot.recentAudit(pid, 50) : [],
            pending: deps.seatRoot.pendingCount(pid ?? undefined),
          });
        }
        if (path === "/api/seat-root/revoke" && req.method === "POST") {
          if (!isSpaceAdmin(user, deps.cfg, deps.db)) return json(res, 403, { code: "forbidden", message: "Only the Space owner can revoke root approvals." });
          const body = await readJson(req);
          // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不撤（isSpaceAdmin 没配 ownerEmails 时退到 role owner）
          if (!isSpaceAdmin(requestUserNow(deps, req, user), deps.cfg, deps.db)) return json(res, 403, { code: "forbidden", message: "Only the Space owner can revoke root approvals." });
          const id = typeof body?.id === "string" ? body.id.trim() : "";
          if (!id) return json(res, 400, { code: "bad_request", message: "id required" });
          const r = deps.seatRoot.revoke(id, { id: user.id, name: user.name });
          if (!r.ok) return json(res, r.code === "no_grant" ? 404 : 409, { code: r.code, message: r.code === "no_grant" ? "No such approval." : "That approval is no longer active." });
          return json(res, 200, { ok: true, id });
        }
        // ── 3-7 · 工作机诊断接口：接入端版本 / 链路 / 根 / 会话清单，与经接入端拉工作机日志尾巴（status-agent.ts）。web 的 Setting 页 2026-10-14 起不再画这一块 ──
        // 只给 owner：与 Restart services 同一道闸（requireOwner，C9）；接入端的回复在 status-agent.ts 里当不可信输入收
        if (path === "/api/status/agent" && req.method === "GET") {
          requireOwner(user);
          return json(res, 200, await agentStatus());
        }
        if (path === "/api/status/agent/tail" && req.method === "POST") {
          requireOwner(user);
          const tailReq = await readJson(req);
          requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不再经接入端拉日志
          const tail = await pullAgentLogTail(tailReq);
          return tail.ok ? json(res, 200, tail.tail) : json(res, tail.status, { code: tail.code, message: tail.message });
        }
        // ── 多账号注册表（claude + codex + gemini；2026-08-20）─────────────────────
        if (path === "/api/cli-accounts" && req.method === "GET") {
          return json(res, 200, cliAccountsMeta(user.role === "owner"));
        }
        if (path === "/api/cli-accounts" && req.method === "POST") {
          // 写口全部 owner-only，且与 /api/claude-account 同规矩：**写盘之前**就拒。
          if (user.role !== "owner") return json(res, 403, { code: "forbidden", message: "Only the owner can manage CLI accounts." });
          const body = await readJson(req);
          requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
          const provider = body?.provider;
          const action = body?.action;
          if (provider !== "claude" && provider !== "codex" && provider !== "gemini") return json(res, 400, { code: "bad_provider", message: "Unknown provider." });
          // 这一家在这台机器上用不了（gemini：接入端不管它）⇒ 当场拒，一帧都不发给接入端
          const unavailable = providerUnavailable(provider);
          if (unavailable) return json(res, 400, { code: "provider_unavailable", message: unavailable });
          if (action !== "add" && action !== "remove" && action !== "rename" && action !== "switch" && action !== "login" && action !== "login_code" && action !== "login_cancel") {
            return json(res, 400, { code: "bad_action", message: "Unknown action." });
          }
          const id = typeof body?.id === "string" ? body.id : "";
          const label = typeof body?.label === "string" ? body.label : undefined;
          const dir = typeof body?.dir === "string" ? body.dir : undefined;
          try {
            // 远端登录三动作（2026-08-20）：login 起会话拿链接、login_code 贴回授权码（claude / gemini）、
            // login_cancel 杀会话。会话状态随 cliAccountsMeta 的每账号 `login` 字段带出。
            // 2-8 · 登录会话跑在工作机上（接入端起 CLI、读输出、落令牌），这里只转链接 / 授权码
            if (action === "login") {
              await startCliLogin(provider, id);
              return json(res, 200, { ...cliAccountsMeta(true), restarting: false });
            }
            if (action === "login_code") {
              await submitCliLoginCode(provider, id, typeof body?.code === "string" ? body.code : "");
              return json(res, 200, { ...cliAccountsMeta(true), restarting: false });
            }
            if (action === "login_cancel") {
              cancelCliLogin(provider, id);
              return json(res, 200, { ...cliAccountsMeta(true), restarting: false });
            }
            if (action === "switch") {
              const before = provider === "claude" ? readClaudeAccounts() : provider === "codex" ? readCodexAccounts() : readGeminiAccounts();
              if (!before.accounts.some((a) => a.id === id)) return json(res, 400, { code: "bad_account", message: "Unknown account." });
              if (before.active === id) return json(res, 200, { ...cliAccountsMeta(true), restarting: false });
              // W6（决议 40 ④）：切号不重启 —— 镜像当场改 + 凭据版本 +1，接入端改注册表；活流按版本重建。等接入端确认再回话。
              await switchCliAccount(provider, id).confirmed;
              return json(res, 200, { ...cliAccountsMeta(true), restarting: false });
            }
            if (action === "add") {
              // 应答带回新账号 id（2026-08-21 Ethan：Add 的产品形态是"加号 → 居中登录引导"，
              // 前端拿到 id 立刻对它起 login 会话，登录成功列表里才见得到这一行）。注册表在接入端（2-8）。
              const added = await manageCliAccount(provider, "add", { ...(label !== undefined ? { label } : {}), ...(dir !== undefined ? { dir } : {}) });
              return json(res, 200, { ...cliAccountsMeta(true), added, restarting: false });
            }
            await manageCliAccount(provider, action, { accountId: id, ...(label !== undefined ? { label } : {}) });
          } catch (err) {
            return json(res, 400, { code: "account_mutation_failed", message: err instanceof Error ? err.message : String(err) });
          }
          return json(res, 200, { ...cliAccountsMeta(true), restarting: false });
        }
        // 2026-11-09 Ethan · iOS Assistant 页「搜全部历史」：请求者看得见的每只 Assistant（与 staff 帧同一判据）的主对话文本消息，
        // 含 New Chat 截点之前的。q 不 trim（可以搜一个空格 / 标点），只有空串回空结果。形状见 staff/search.ts
        if (path === "/api/assistants/search" && req.method === "GET") {
          const q = url.searchParams.get("q") ?? "";
          if (q.length > ASSISTANT_SEARCH_QUERY_MAX) return json(res, 400, { code: "too_long", message: `q must be at most ${ASSISTANT_SEARCH_QUERY_MAX} characters.` });
          return json(res, 200, assistantSearch(deps.db, deps.staff.visibleStaffIdsFor(user.id), q, url.searchParams.get("cursor") || null, pageLimit(url.searchParams.get("limit"), 10)));
        }
        if (path === "/api/projects" && req.method === "GET") return json(res, 200, { projects: deps.hub.assembleProjects(user) });
        if (path === "/api/projects" && req.method === "POST") {
          if (user.role !== "owner") return json(res, 403, { code: "forbidden", message: "Only admins can create projects" });
          const body = await readJson(req);
          requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
          const rawTeamId = typeof body?.teamId === "string" ? body.teamId : "";
          const team = rawTeamId ? deps.db.getTeam(rawTeamId) : null;
          if (rawTeamId && !team) return json(res, 404, { code: "no_team", message: "Team does not exist" });
          const parsed = parseProjectSettings(body, deps.cfg);
          if (parsed.error) return json(res, 400, { code: parsed.error, message: "Model or effort is not allowed" });
          const settings = parsed.settings;
          // `iphone_` 起头的 id 留给成员的 iPhone 插件房间（registry.create 同一条规则；这里先回 400，不走 5xx）
          if (isReservedProjectId(sanitizeProjectName(String(body?.name ?? "")))) return json(res, 400, { code: "reserved_project_id", message: 'Project ids cannot start with "iphone_".' });
          const record = await deps.registry.create(String(body?.name ?? ""));
          deps.db.touchProject(record.id);
          deps.db.setProjectSettings(record.id, settings.model, settings.effort, settings.chatModel, settings.designModel, settings);
          if (team && !team.isAdmin) deps.db.addTeamProject(team.id, record.id);
          deps.hub.broadcastProjects();
          if (team && !team.isAdmin) deps.hub.broadcastTeams();
          return json(res, 200, deps.hub.assembleProjects(user).find((p) => p.id === record.id) ?? record);
        }
        if (path === "/api/members" && req.method === "GET") {
          const teamId = url.searchParams.get("teamId")?.trim();
          if (teamId) {
            const team = deps.db.getTeam(teamId);
            if (!team) return json(res, 404, { code: "no_team", message: "Team does not exist" });
            const canRead = user.role === "owner" || deps.db.teamsOfUser(user.id).some((t) => t.id === teamId);
            if (!canRead) return json(res, 403, { code: "forbidden", message: "Only team members can view team members" });
            return json(res, 200, { members: deps.db.teamMembers(teamId) });
          }
          const seen = new Set<string>();
          const members = deps.db.teamsOfUser(user.id).flatMap((t) => deps.db.teamMembers(t.id)).filter((m) => {
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            return true;
          });
          return json(res, 200, { members });
        }
        // A1-4 · 与 /api/teams 同一把尺：owner 看全部；其余成员只看自己所在组的邀请（邮箱、邀请人都是那个组的事），不挂组的老邀请只给 owner
        if (path === "/api/invites" && req.method === "GET") {
          const all = deps.db.listInvites();
          if (user.role === "owner") return json(res, 200, { invites: all });
          const mine = new Set(deps.db.teamsOfUser(user.id).map((t) => t.id));
          return json(res, 200, { invites: all.filter((i) => i.teamId !== undefined && mine.has(i.teamId)) });
        }

        // 2026-10-30 自节点 · 邀请链接（owner）：明文 token 只在这一次回执里（库里只存 sha256），7 天过期；再调一次换新、旧链接作废。
        // 链接落在 publicUrl（compose 里必设），没配才按这一发的来源拼；密码登录没开 ⇒ 404（没有注册口，链接也没用）。
        const inviteLink = path.match(/^\/api\/invites\/([^/]+)\/link$/);
        if (inviteLink && req.method === "POST") {
          if (!deps.cfg.passwordAuth) return json(res, 404, { code: "not_found", message: `No such endpoint: ${path}` });
          if (user.role !== "owner") return json(res, 403, { code: "forbidden", message: "Only admins can create invite links" });
          const minted = deps.auth.mintInviteLink(decodeURIComponent(inviteLink[1]!));
          const base = (deps.cfg.publicUrl ?? requestOriginOf(req)).replace(/\/+$/, "");
          return json(res, 200, { url: `${base}/register?token=${encodeURIComponent(minted.token)}`, expiresAt: minted.expiresAt });
        }
        const inviteDel = path.match(/^\/api\/invites\/([^/]+)$/);
        if (inviteDel && req.method === "DELETE") {
          if (user.role !== "owner") return json(res, 403, { code: "forbidden", message: "Only admins can revoke invites" });
          deps.db.deleteInvite(decodeURIComponent(inviteDel[1]!));
          // T226 · 撤销邀请 ⇒ 门户担保表同步收窄（那人若已在门户登录，会话当场失效）
          deps.hub.broadcastTeams();
          return json(res, 200, {});
        }

        // ── Teams ────────────────────────────────────────────────
        if (path === "/api/teams" && req.method === "GET") {
          const isOwner = user.role === "owner";
          const teams = isOwner ? deps.db.listTeams() : deps.db.teamsOfUser(user.id);
          const pendingInvites = deps.db.listInvites().filter((i) => !i.claimedAt);
          const detail = teams.map((t) => ({
            ...t,
            members: deps.db.teamMembers(t.id),
            projectIds: t.isAdmin ? deps.registry.list().map((r) => r.id) : deps.db.teamProjects(t.id),
            invites: pendingInvites.filter((i) => i.teamId === t.id),
            // 声纹库随详情一起下发（管理面板要它）——**只给看得到这个组的人**：
            // 这条路上面已经按 owner / 自己所属的组筛过 teams 了
            voicePrints: deps.db.listVoicePrints(t.id),
          }));
          // 2026-09-13 · 席位数随详情下发（管理面板据此画「3/3」并灭邀请钮）；母舰 / 无档位 ⇒ limit null
          const seats = deps.seatUsage?.();
          return json(res, 200, { teams: detail, ...(seats ? { seats: { used: seats.used, limit: seats.limit, tier: seats.tier, name: seats.name } } : {}) });
        }
        // ── 2026-09-17 Ethan 拍板直改 · 共享域（Shared domains）：列 / 建 / 改 / 退役 + 域目录文件操作 ────────────
        // 可见性 = 并集规则（hub.assembleDomains：至少一个成员项目可见；admin 组全量）；看不见的域一律 404 not_found（不回声存在）。
        // 结构性操作（建 / 改 / 退役）走 owner 闸（requireOwner，与建项 / team 同一道）；文件操作任何看得见的成员都可
        //（与 Library 同口径：域是成员团队的共享资料）。每次写都 bumpDomainRevision（三席指纹 + staff 指纹的失效键）；
        // 业务失败一律 businessResult（200 + ok:false）。文件层的逃逸防护在 domains/dir.ts（library/folder.ts 同一套守卫）。
        if (path === "/api/domains" && req.method === "GET") return json(res, 200, { domains: deps.hub.assembleDomains(user) });
        if (path === "/api/domains" && req.method === "POST") {
          requireOwner(user);
          const body = await readJson(req);
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          const name = typeof body?.name === "string" ? body.name.trim() : "";
          if (!name || name.length > DOMAIN_NAME_MAX) return businessResult(res, { ok: false, code: "bad_name", message: `name is required (at most ${DOMAIN_NAME_MAX} characters)` });
          const projectIds = domainMemberIds(deps, body?.projectIds);
          if (projectIds.length === 0) return businessResult(res, { ok: false, code: "no_members", message: "At least one existing project is required" });
          // 2026-09-24 uid 隔离：域 = 附加组，NFS 每请求最多 16 个 ⇒ 每项目最多 12 个域（只在开关开着时拒）
          const capNew = domainCapRefusal(deps.db, projectIds, null);
          if (capNew) return businessResult(res, { ok: false, ...capNew });
          // review 2026-09-17 #2/#18：名字（trim + 大小写不敏感）也是唯一键 —— 非 ASCII 名的 id 是随机 `d-xxxx`，只按 id 查重会建出两个同名域；
          // codex review #1：POST 与 PATCH 同一个 helper（domainNameTaken），改名不能绕过
          if (domainNameTaken(deps.db, name)) return businessResult(res, { ok: false, code: "exists", message: `A shared domain named "${name}" already exists` });
          const id = slugifyDomainName(name);
          if (deps.db.getDomain(id)) return businessResult(res, { ok: false, code: "exists", message: `A shared domain with id "${id}" already exists` });
          // review #4：盘上已有同 id 目录（封存失败的遗留 / 来路不明）⇒ 拒，新域绝不认领它的 KEYS.md
          if (await domainDirExists(domainDir(deps.cfg, id))) return businessResult(res, { ok: false, code: "exists", message: `A directory with id "${id}" already exists on disk but no domain owns it; choose another name or clean up the shared root` });
          requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体 / 查盘的空当里被降级 / 票被收 ⇒ 不建
          const record = deps.db.createDomain({ id, name, crossRead: body?.crossRead !== false, createdBy: user.id });
          deps.db.setDomainProjects(id, projectIds);
          const { dir, complete } = await ensureDomainDir(deps.cfg, record);
          if (!complete || !(await domainDirExists(dir))) {
            // review #5 / codex #3：ensureDomainDir 只警告不抛 —— 目录没建出来或种子没写全（半截域）就回滚库行，不留「面板里有、盘上无、席位挂不上」的半截域。
            // codex 复审③R1：**先封存半截目录再删行** —— 只删行的话 mkdir 出来的空壳留在盘上，下一次同名重建被 domainDirExists 预检拒死，
            // 回执却说「nothing was saved」。封存走同一条「永不 rm」纪律（`.retired-<ts>` 本就在 sharedRoot 的非成员 deny 覆盖内）。
            const parked = await retireDomainDir(deps.cfg, id);
            deps.db.deleteDomain(id);
            rlog.warn("shared domain dir missing after ensure; creation rolled back", { domainId: id, dir, parked, by: user.id });
            return businessResult(res, {
              ok: false,
              code: "dir_failed",
              message: parked
                ? `The domain directory ${dir} could not be initialized; the partial folder was parked as ${parked} and no domain was saved — retrying with the same name is safe.`
                : `The domain directory ${dir} could not be created; nothing was saved. Check the shared root on disk.`,
            });
          }
          bumpDomainRevision();
          deps.hub.broadcastDomains();
          deps.hub.broadcastProjects();
          rlog.info("shared domain created", { domainId: id, projectIds, by: user.id });
          return json(res, 200, { ok: true, domain: deps.hub.assembleDomains(user).find((d) => d.id === id) });
        }
        const domainRoute = path.match(/^\/api\/domains\/([^/]+)(\/.*)?$/);
        if (domainRoute) {
          const domainId = decodeURIComponent(domainRoute[1]!);
          const sub = domainRoute[2] ?? "";
          // 可见性闸：assembleDomains 已按并集规则裁剪（也只含合法 id）——不在其中就是 404，不区分「不存在」与「看不见」
          const domainInfo = deps.hub.assembleDomains(user).find((d) => d.id === domainId);
          if (!domainInfo) return json(res, 404, { code: "not_found", message: "Not found" });
          if (sub === "" && req.method === "PATCH") {
            requireOwner(user);
            const body = await readJson(req);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            const patch: { name?: string; crossRead?: boolean } = {};
            if (typeof body?.name === "string") {
              const name = body.name.trim();
              if (!name || name.length > DOMAIN_NAME_MAX) return businessResult(res, { ok: false, code: "bad_name", message: `name must be 1–${DOMAIN_NAME_MAX} characters` });
              // codex review #1：改名同样过折叠名查重（排除自身）—— 否则两个同名域会让 resolveDomainRef 按名落到别人的 KEYS.md
              if (domainNameTaken(deps.db, name, domainId)) return businessResult(res, { ok: false, code: "exists", message: `A shared domain named "${name}" already exists` });
              patch.name = name;
            }
            if (typeof body?.crossRead === "boolean") patch.crossRead = body.crossRead;
            let members: string[] | null = null;
            if (Array.isArray(body?.projectIds)) {
              members = domainMemberIds(deps, body.projectIds);
              if (members.length === 0) return businessResult(res, { ok: false, code: "no_members", message: "At least one existing project is required" });
              const cap = domainCapRefusal(deps.db, members, domainId);
              if (cap) return businessResult(res, { ok: false, ...cap });
            }
            if (patch.name !== undefined || patch.crossRead !== undefined) deps.db.updateDomain(domainId, patch);
            if (members) deps.db.setDomainProjects(domainId, members);
            bumpDomainRevision();
            deps.hub.broadcastDomains();
            deps.hub.broadcastProjects();
            rlog.info("shared domain updated", { domainId, patch, ...(members ? { projectIds: members } : {}), by: user.id });
            return json(res, 200, { ok: true, domain: deps.hub.assembleDomains(user).find((d) => d.id === domainId) });
          }
          if (sub === "" && req.method === "DELETE") {
            requireOwner(user);
            // 退役不删盘：目录改名 `<id>.retired-<ts>`（共用凭据误删不可逆）。
            // review 2026-09-17 #4：**先封存目录、再删库行** —— 目录在而改名失败（EACCES/EBUSY）⇒ dir_busy，库一字不动；
            // 从前先删行，封存失败就留下一个无主目录，下次同 slug 建域会把它连 KEYS.md 一起认领。
            const hadDir = await domainDirExists(domainDir(deps.cfg, domainId));
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#10 · 查盘的 await 之后、封存之前再认一次人 + 仍是主人
            const parked = await retireDomainDir(deps.cfg, domainId);
            if (hadDir && !parked) {
              rlog.warn("shared domain dir retire failed; delete refused", { domainId, by: user.id });
              return businessResult(res, { ok: false, code: "dir_busy", message: `The domain directory could not be parked as "${domainId}.retired-<timestamp>" (busy or not writable); the domain was not retired. Retry after checking the shared root on disk.` });
            }
            deps.db.deleteDomain(domainId);
            bumpDomainRevision();
            deps.hub.broadcastDomains();
            deps.hub.broadcastProjects();
            rlog.info("shared domain retired", { domainId, parked, by: user.id });
            return json(res, 200, { ok: true });
          }
          if (sub.startsWith("/folder/")) {
            const fail = (err: unknown): void => {
              if (!(err instanceof DomainFolderError)) throw err;
              json(res, err.code === "not_found" ? 404 : err.code === "exists" ? 409 : 400, { code: err.code, message: err.message });
            };
            const root = domainDir(deps.cfg, domainId);
            const op = sub.slice("/folder/".length);
            // 2026-10-30 自节点 review#4 · 写口读完体（上传：收完流）再认一次人、再过一次可见性闸：握手时认的那份在读体的空当里可能已被删 /
            // 票被收（401）或被移出这个域的团队（与入口同一句 404）⇒ 不动盘
            const stillVisible = (): boolean => deps.hub.assembleDomains(requestUserNow(deps, req, user)).some((d) => d.id === domainId);
            const gone = (): void => json(res, 404, { code: "not_found", message: "Not found" });
            // 2026-09-24 uid 隔离：域内树 / 读 / 写全经域用户助手（domains/dir.ts ⇒ unitFsFor(root)）；关着 = 平台直碰，判据不变
            if (op === "tree" && req.method === "GET") return json(res, 200, await domainTree(root));
            if (op === "file" && req.method === "GET") {
              // 读出口纪律（Library 同款）：逃逸与不存在对外同一个 404
              try {
                const f = await resolveDomainFile(root, url.searchParams.get("path") ?? "");
                res.writeHead(200, folderFileHeaders(f.real, f.size));
                sendStream(res, f.fs.readStream(f.real, f.ident));
                return;
              } catch {
                return json(res, 404, { code: "not_found", message: "Not found" });
              }
            }
            if (op.startsWith("upload/") && req.method === "POST") {
              try {
                return await handleChunkedUpload(op.slice("upload/".length), req, res, url, { ...domainChunkScope(root, domainId, user.id), recheck: () => { if (!stillVisible()) throw new AuthError(404, "Not found"); } }, timing);
              } catch (err) {
                return fail(err);
              }
            }
            if (op === "upload" && req.method === "POST") {
              let up: DomainUploadHandle | null = null;
              try {
                up = await domainUploadTarget(root, url.searchParams.get("dir") ?? "", url.searchParams.get("name") ?? "");
                const size = await streamToFile(req, res, up.tmpPath, up.fs);
                if (size === null) {
                  await up.abort();
                  return; // 413 已发出，临时文件已清
                }
                if (!stillVisible()) {
                  await up.abort();
                  return gone();
                }
                const committed = await up.commit();
                bumpDomainRevision();
                return json(res, 200, { ...(await domainTree(root)), uploaded: { name: basename(committed.path), size } });
              } catch (err) {
                await up?.abort();
                return fail(err);
              }
            }
            if (op === "mkdir" && req.method === "POST") {
              const body = await readJson(req);
              if (!stillVisible()) return gone();
              try {
                await domainMkdir(root, typeof body?.path === "string" ? body.path : "");
                return json(res, 200, await domainTree(root));
              } catch (err) {
                return fail(err);
              }
            }
            if (op === "rename" && req.method === "POST") {
              const body = await readJson(req);
              if (!stillVisible()) return gone();
              try {
                await domainRename(root, typeof body?.from === "string" ? body.from : "", typeof body?.to === "string" ? body.to : "");
                return json(res, 200, await domainTree(root));
              } catch (err) {
                return fail(err);
              }
            }
            if (op === "delete" && req.method === "POST") {
              const body = await readJson(req);
              if (!stillVisible()) return gone();
              try {
                await domainDelete(root, typeof body?.path === "string" ? body.path : "");
                return json(res, 200, await domainTree(root));
              } catch (err) {
                return fail(err);
              }
            }
            return json(res, 404, { code: "no_such_route", message: "Unknown domain folder route" });
          }
          return json(res, 404, { code: "no_such_route", message: "Unknown domain route" });
        }
        // ── T165 · Library 三档策略面板（Skills / MCP 同一套路由）────────────────────
        // 生效口径唯一实现在 library/policy.ts；这里只做参数解析 + 身份闸 + 视图裁剪。
        // 租户面（不含 hidden）任何已登录成员**可读**；勾选与新建自定义条目只给 owner / Admin 团队（勾选是全 Space 的，
        // 自定义 MCP 会在每个项目的席位里拉起命令 —— 见下面 `canManageLibrary`）；档位调整（admin 面）仅 owner。
        if (path.startsWith("/api/library/")) {
          // ── T166 · Folder 子 tab（公司知识库）：树 / 下载 / 上传 / 建目录 / 重命名 / 删除。
          // 库的**唯一写入路**（席位只读挂载）；每个入口过 realpath 逃逸防护（library/folder.ts）。
          // 角色面：已认证成员即可（库是租户团队共享资料 —— rubric 冻结边界，不设 owner 闸）。
          if (path.startsWith("/api/library/folder/")) {
            const root = deps.cfg.libraryRoot;
            const fail = (err: unknown): void => {
              if (!(err instanceof LibraryFolderError)) throw err;
              json(res, err.code === "not_found" ? 404 : err.code === "exists" ? 409 : 400, { code: err.code, message: err.message });
            };
            // 拆分 1-7：库的入口全部 async（经 unitFsFor(root)）
            if (path === "/api/library/folder/tree" && req.method === "GET") {
              return json(res, 200, await libraryTree(root));
            }
            if (path === "/api/library/folder/file" && req.method === "GET") {
              // 读出口纪律（fs-contain 同款）：逃逸与不存在对外同一个 404 —— 不给探测者回声
              try {
                const f = await resolveLibraryFile(root, url.searchParams.get("path") ?? "");
                res.writeHead(200, folderFileHeaders(f.real, f.size));
                sendStream(res, f.fs.readStream(f.real, f.ident));
                return;
              } catch {
                return json(res, 404, { code: "not_found", message: "Not found" });
              }
            }
            if (path.startsWith("/api/library/folder/upload/") && req.method === "POST") {
              // 2026-09-08 · 分片上传（与项目附件同一套 begin / part / finish / abort；落点仍是 libraryUploadTarget 的临时文件 + 原子 rename）
              try {
                return await handleChunkedUpload(path.slice("/api/library/folder/upload/".length), req, res, url, { ...libraryChunkScope(root, user.id), recheck: () => void requestUserNow(deps, req, user) }, timing);
              } catch (err) {
                return fail(err);
              }
            }
            // 2026-10-30 自节点 review#4 · 四个写口读完体（上传：收完流）再认一次人：握手时认的那份在读体的空当里可能已被删 / 票被收（自节点删人 / 改密）⇒ 401、不动盘
            if (path === "/api/library/folder/upload" && req.method === "POST") {
              // review#1 [0] · 流先落库内隐藏临时文件，成功才原子 rename 顶上 —— 失败/超限/
              // 中断的**替换**上传绝不碰原有效文件（fs 写与校验都留在 library/folder.ts）
              let up: LibraryUploadHandle | null = null;
              try {
                up = await libraryUploadTarget(root, url.searchParams.get("dir") ?? "", url.searchParams.get("name") ?? "");
                const size = await streamToFile(req, res, up.tmpPath, up.fs);
                if (size === null) {
                  await up.abort();
                  return; // 413 已发出，临时文件已清
                }
                requestUserNow(deps, req, user); // 401 ⇒ catch 里 abort 临时文件，AuthError 原样抛给入口
                const committed = await up.commit();
                bumpLibraryFolderRevision();
                return json(res, 200, { ...(await libraryTree(root)), uploaded: { name: basename(committed.path), size } });
              } catch (err) {
                await up?.abort();
                return fail(err);
              }
            }
            if (path === "/api/library/folder/mkdir" && req.method === "POST") {
              const body = await readJson(req);
              requestUserNow(deps, req, user);
              try {
                await libraryMkdir(root, typeof body?.path === "string" ? body.path : "");
                return json(res, 200, await libraryTree(root));
              } catch (err) {
                return fail(err);
              }
            }
            if (path === "/api/library/folder/rename" && req.method === "POST") {
              const body = await readJson(req);
              requestUserNow(deps, req, user);
              try {
                await libraryRename(root, typeof body?.from === "string" ? body.from : "", typeof body?.to === "string" ? body.to : "");
                return json(res, 200, await libraryTree(root));
              } catch (err) {
                return fail(err);
              }
            }
            if (path === "/api/library/folder/delete" && req.method === "POST") {
              const body = await readJson(req);
              requestUserNow(deps, req, user);
              try {
                await libraryDelete(root, typeof body?.path === "string" ? body.path : "");
                return json(res, 200, await libraryTree(root));
              } catch (err) {
                return fail(err);
              }
            }
            return json(res, 404, { code: "no_such_route", message: "Unknown library folder route" });
          }
          const policy = libraryPolicy();
          const kindOf = (raw: string | undefined): "skill" | "mcp" | null => (raw === "skills" ? "skill" : raw === "mcp" ? "mcp" : null);
          // matlab 的在场判据：宿主配置，或任一单元的租户运行时文件 ——
          // 租户机上经 genkiai-matlab 配好后，面板要能立刻看见，不能等进程重启。
          // elevenlabs 的生效判据：Space 级 key 文件在不在（席位经 genkiai-elevenlabs 配好后面板立刻看得见）。
          const ctx = { skillsRoot: deps.cfg.skillsRoot, matlabConfigured: anyMatlabRemoteConfigured(deps.cfg), elevenlabsConfigured: elevenLabsConfigured(deps.cfg.dataDir) };
          // 拆分 1-7：公共面扫描经缝（async、进缓存）—— 面板读 / 勾选 / 调档之前先 await 一次 prime（自定义 MCP 现扫、skills 过 TTL 重扫），
          // 下面的同步 view / find 读到的就是新的（与从前「每次请求现读盘」对齐）
          await policy.primePublic(deps.cfg.skillsRoot);
          // 租户面用 tenantSkillEntries（**只**排除 hidden 档 —— T170 起 skill.json 的
          // git 侧 enabled 闸已废除，三档是唯一权威）；admin 面用全目录，owner 要能把任何
          // 条目在三档间调来调回（review#1 [2]：目录过滤若连 owner 面一起滤就成单向门）
          const view = (kind: "skill" | "mcp", admin: boolean) => {
            const entries =
              kind === "skill"
                ? admin
                  ? policy.skillEntries(deps.cfg.skillsRoot)
                  : policy.tenantSkillEntries(deps.cfg.skillsRoot)
                : policy.mcpEntries(ctx).filter((e) => admin || e.tier !== "hidden");
            const rows = entries.map((e) => ({ kind: e.kind, slug: e.slug, name: e.name, description: e.description, source: e.source, tier: e.tier, enabled: e.enabled, effective: e.effective }));
            // 两个面板都将自定义置顶；内置组中 required 在前，各组保留扫描顺序。
            const rank = (e: (typeof rows)[number]) => e.source === "custom" ? 0 : e.tier === "required" ? 1 : 2;
            return rows.sort((a, b) => rank(a) - rank(b));
          };

          // 租户面：GET 列表（任何成员）/ GET 详情 · PATCH 勾选 · POST 建 · PUT 改 · DELETE 删自定义（owner 或 Admin 团队）。
          // 这些写入改的是**整个 Space** 的席位行为：勾选进生效集合，自定义 MCP 的 command / args / env 会在每个项目的席位里
          // 被拉起，自定义 skill 的正文注入每个席位的提示 —— 与批准 root 同一档权限（见 /api/root-approvals 的判据），不是成员操作。
          // `canManage` 随列表下发，两端据此把勾选与「新增自定义」画成只读并说明原因；闸本身在这里，不靠 UI。
          const canManageLibrary = user.role === "owner" || deps.db.isAdminMember(user.id);
          const libraryForbidden = (): void => json(res, 403, { code: "forbidden", message: "Only the owner or Admin team can change Library skills and MCP servers." });
          // 2026-10-30 自节点 review#3 · 写口读完体再按库 + 这一发的票重核（读体的空当里被降级出 admin 组 / 票被收 ⇒ 403 / 401，不写）
          const canManageLibraryNow = (): boolean => {
            const now = requestUserNow(deps, req, user);
            return now.role === "owner" || deps.db.isAdminMember(now.id);
          };
          const tenantList = path.match(/^\/api\/library\/(skills|mcp)$/);
          if (tenantList && req.method === "GET") {
            const kind = kindOf(tenantList[1])!;
            return json(res, 200, { entries: view(kind, false), canManage: canManageLibrary });
          }
          const entryM = path.match(/^\/api\/library\/(skills|mcp)\/entries\/([^/]+)$/);
          // 点行进编辑的详情：与写入同一道闸 —— 自定义 MCP 的 command / args 可能夹着凭据（env 只回键名，值不出服务端）
          if (entryM && req.method === "GET") {
            if (!canManageLibrary) return libraryForbidden();
            const r = await policy.entryDetail(kindOf(entryM[1])!, decodeURIComponent(entryM[2]!), ctx);
            if ("error" in r) return json(res, r.code === "unknown_entry" || r.code === "not_in_panel" ? 404 : 400, { code: r.code, message: r.error });
            return json(res, 200, { detail: r.detail });
          }
          if (entryM && req.method === "PATCH") {
            if (!canManageLibrary) return libraryForbidden();
            const kind = kindOf(entryM[1])!;
            const slug = decodeURIComponent(entryM[2]!);
            const body = await readJson(req);
            if (!canManageLibraryNow()) return libraryForbidden();
            if (typeof body?.enabled !== "boolean") return json(res, 400, { code: "bad_request", message: "enabled must be a boolean" });
            // 必须档拒关闭 / hidden 不在面板 —— 闸在策略层入口（绕过 UI 直打这条路由同样被拒）
            const r = policy.setTenantEnabled(kind, slug, body.enabled, ctx);
            if ("error" in r) return json(res, r.code === "unknown_entry" || r.code === "not_in_panel" ? 404 : 400, { code: r.code, message: r.error });
            return json(res, 200, { entries: view(kind, false), canManage: true });
          }
          const customM = path.match(/^\/api\/library\/(skills|mcp)\/custom$/);
          if (customM && req.method === "POST") {
            if (!canManageLibrary) return libraryForbidden();
            const kind = kindOf(customM[1])!;
            const body = await readJson(req);
            if (!canManageLibraryNow()) return libraryForbidden();
            if (typeof body?.slug !== "string" || !body.slug.trim()) return json(res, 400, { code: "bad_request", message: "slug is required" });
            if (body.url !== undefined && (kind !== "skill" || typeof body.url !== "string" || !body.url.trim())) return json(res, 400, { code: "bad_url", message: "A skill URL must be a non-empty string" });
            // T288 · 导入的分段账只上慢行（与 deploy-relay / bug/file 的 stages 同形：一层、只数字，不回给客户端）。从前这条慢行只有 {path, ms}，
            // 答不出慢在上游 GitHub（fetch）还是本机（checkout / prepare / publish / refresh）。rest 兜 readJson 与路由余量，各段之和 = 行上的 ms。
            const importing = kind === "skill" && typeof body.url === "string" && !!body.url.trim();
            const importStages = importing ? emptySkillImportStages() : null;
            if (importStages) {
              timing.slowFields = () => {
                const total = Date.now() - timing.t0;
                const explained = Object.values(importStages).reduce((a, b) => a + b, 0);
                return { stages: { ...importStages, rest: Math.max(0, total - explained) } };
              };
            }
            const r =
              kind === "skill"
                ? importStages
                  ? await policy.importCustomSkill({ slug: body.slug, url: String(body.url), name: typeof body.name === "string" ? body.name : undefined, description: typeof body.description === "string" ? body.description : undefined }, { skillsRoot: deps.cfg.skillsRoot, stages: importStages })
                  : await policy.createCustomSkill(
                    { slug: body.slug, name: typeof body.name === "string" ? body.name : undefined, description: typeof body.description === "string" ? body.description : undefined, workflow: typeof body.workflow === "string" ? body.workflow : undefined },
                    { skillsRoot: deps.cfg.skillsRoot },
                  )
                : await policy.createCustomMcp({
                    slug: body.slug,
                    command: typeof body.command === "string" ? body.command : "",
                    args: Array.isArray(body.args) ? body.args.map(String) : undefined,
                    env: body.env && typeof body.env === "object" ? (body.env as Record<string, string>) : undefined,
                    description: typeof body.description === "string" ? body.description : undefined,
                  });
            if ("error" in r) return json(res, 400, { code: r.code, message: r.error });
            // 记下创建者：启动盘点（library/custom-audit.ts）靠它分清「经这道闸建的」与来历不明的存量条目。
            // T288 · 那一行带这次创建的耗时（请求起算）与落盘字节 / 文件数（导入 = 整理后的包），导入的还带 via:"url"
            recordCustomCreator(deps.db, kind, body.slug.trim(), user, { ms: Date.now() - timing.t0, files: r.files, bytes: r.bytes, ...(importStages ? { via: "url" as const } : {}) });
            return json(res, 200, { entries: view(kind, false), canManage: true, path: r.path });
          }
          // 改 / 删自定义条目（内置条目由策略层拒 not_custom）。slug 不改：档位与勾选按 slug 记。
          const customOneM = path.match(/^\/api\/library\/(skills|mcp)\/custom\/([^/]+)$/);
          if (customOneM && (req.method === "PUT" || req.method === "DELETE")) {
            if (!canManageLibrary) return libraryForbidden();
            const kind = kindOf(customOneM[1])!;
            const slug = decodeURIComponent(customOneM[2]!);
            let r: { ok: true } | { error: string; code: string };
            if (req.method === "DELETE") {
              if (!canManageLibraryNow()) return libraryForbidden(); // 2026-10-30 自节点 review#10 · 入口的 primePublic await 之后再认一次人 / 角色
              r = await policy.deleteCustom(kind, slug, ctx);
            } else {
              const body = await readJson(req);
              if (!canManageLibraryNow()) return libraryForbidden();
              const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
              r =
                kind === "skill"
                  ? await policy.updateCustomSkill({ slug, name: str(body?.name), description: str(body?.description), workflow: str(body?.workflow) }, ctx)
                  : await policy.updateCustomMcp(
                      {
                        slug,
                        command: str(body?.command) ?? "",
                        args: Array.isArray(body?.args) ? body.args.map(String) : undefined,
                        env: body?.env && typeof body.env === "object" ? (body.env as Record<string, string>) : undefined,
                        keepEnv: Array.isArray(body?.keepEnv) ? body.keepEnv.map(String) : undefined,
                        description: str(body?.description),
                      },
                      ctx,
                    );
            }
            if ("error" in r) return json(res, r.code === "unknown_entry" || r.code === "not_in_panel" ? 404 : 400, { code: r.code, message: r.error });
            recordCustomChange(deps.db, kind, slug, req.method === "DELETE" ? "deleted" : "updated", user);
            return json(res, 200, { entries: view(kind, false), canManage: true });
          }

          // 主管理员面（设置区 Team 行下方两个 Config 入口）：全目录（含 hidden）+ 档位调整。
          // 闸是 role owner（rubric 基线 5）—— 非 owner（含 space 管理员组员）一律 403。
          const adminList = path.match(/^\/api\/library\/admin\/(skills|mcp)$/);
          if (adminList && req.method === "GET") {
            requireOwner(user);
            const kind = kindOf(adminList[1])!;
            return json(res, 200, { entries: view(kind, true) });
          }
          const adminTier = path.match(/^\/api\/library\/admin\/(skills|mcp)\/([^/]+)$/);
          if (adminTier && req.method === "PATCH") {
            requireOwner(user);
            const kind = kindOf(adminTier[1])!;
            const slug = decodeURIComponent(adminTier[2]!);
            const body = await readJson(req);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            if (typeof body?.tier !== "string") return json(res, 400, { code: "bad_request", message: "tier must be a string" });
            const r = policy.setTier(kind, slug, body.tier, ctx);
            if ("error" in r) return json(res, r.code === "unknown_entry" ? 404 : 400, { code: r.code, message: r.error });
            return json(res, 200, { entries: view(kind, true) });
          }
          return json(res, 404, { code: "no_such_route", message: "Unknown library route" });
        }

        // ── T157 · 备份层（租户机）：清单 + 立即备份 —— owner-only ────────────────
        if (path === "/api/backup/manifest" && req.method === "GET") {
          requireOwner(user); // 快照清单含数据落点与时间线，只给 space 管理者
          if (!deps.backup?.enabled()) return json(res, 404, { code: "no_backup_layer", message: "This host has no backup layer" });
          return json(res, 200, await deps.backup.manifest());
        }
        if (path === "/api/backup/run" && req.method === "POST") {
          requireOwner(user); // 触发一班快照会占 IO 与数据卷空间，只给 space 管理者
          if (!deps.backup?.enabled()) return json(res, 404, { code: "no_backup_layer", message: "This host has no backup layer" });
          const r = await deps.backup.run("manual");
          return businessResult(res, { ok: r.ok, entry: r.entry, detail: r.detail });
        }
        // ── 2026-10-25 · AI 计费方式（平台额度 / 订阅账号；ai-billing.ts）：读 = 任何登录用户；改 = owner（role 闸，与账号面同一口径）──
        if (path === "/api/space/ai-billing" || path.startsWith("/api/space/ai-billing/")) {
          const billing = deps.aiBilling;
          if (!billing) return json(res, 404, { code: "no_ai_billing", message: "AI billing is not available on this Studio" });
          if (path === "/api/space/ai-billing" && req.method === "GET") return json(res, 200, { billing: billing.view() });
          // 用量：隔 60 s 才真问 relay（owner 开 Status 面板 / 点 Refresh）
          if (path === "/api/space/ai-billing/usage" && req.method === "GET") return json(res, 200, { billing: await billing.refreshUsage(true) });
          if (path === "/api/space/ai-billing" && req.method === "POST") {
            requireOwner(user);
            const body = await readJson(req);
            const mode = body?.["mode"];
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            if (mode !== "platform" && mode !== "subscription") return json(res, 400, { code: "bad_mode", message: "mode must be \"platform\" or \"subscription\"" });
            try {
              return json(res, 200, { billing: await billing.choose(mode) });
            } catch (err) {
              if (err instanceof AiBillingError) return json(res, err.status, { code: err.code, message: err.message });
              throw err;
            }
          }
          return json(res, 404, { code: "no_such_route", message: "Unknown AI billing route" });
        }
        // ── Model configuration（2026-09-22 · claude/codex 的 model 列表 + effort 列表、自建端点；2026-09-24 起独立入口）──
        // 从前这一段挂在 T158 的 Space Config 路由族（多平台绑定 + 备份查看）下；那一整套 Space 级平台绑定
        // 已按 Ethan 2026-09-24 拍板删除（机器级凭据改住项目 / 共享域），Model configuration 搬成自己的路由族 `/api/space/models*`。
        // 闸不变：是**身份**不是角色（`isSpaceAdmin`：先 ownerEmails 集合、没配才退到 role owner，与 owner-notify
        // 同一套两级口径，不发明第三套）。Space 内另一个 role=owner 的管理员直探这些路由同样 404 ——
        // 不是"UI 藏了入口"。读 / 写 / 探测三条路由共用这一道闸。
        if (path === "/api/space/models" || path.startsWith("/api/space/models/")) {
          if (!isSpaceAdmin(user, deps.cfg, deps.db)) return json(res, 404, { code: "not_space_admin", message: "This Space's model configuration is only available to its administrator" });
          if (path === "/api/space/models" && req.method === "GET") {
            return json(res, 200, { models: (deps.modelConfig ?? modelConfig()).view() });
          }
          // ── 2026-09-22 · Model configuration：claude/codex 的 model 列表 + effort 列表、自建端点（接口地址 + 名单）──
          // 一次整份 PUT（页面单个 Save）；校验全过才落盘（0600，key 不回显）。保存后立刻按新目录修一遍项目覆写：
          // 被删的档位 / 关掉的自建端点归 NULL（与启动迁移同一条规则），每个被修的项目再走一遍与 PATCH /settings 同一道分岔
          // （audit @ edfc7a7a F1）：引擎角色变了 ⇒ applySettingsChange 废活流（busy 的 defer 到轮末），只动 Chat ⇒ 只通告。
          // 这一步管的是 busy 流的 defer 与聊天里的通告；空闲流另有 ensureStream 的实参级守卫兜底（audit @ ee8d3214 R0：
          // 取流时比 --model/--effort，连「被继承的 effort 被裁掉、库行没变」这种 repair 报不出来的情形也会重建）。
          // 同一份 PUT 还带 `gemini`（Gemini 名单）与 `assistant`（所有 Assistant 的 model + effort；null = 跟发布默认）两个可缺席的键：
          // 缺席 = 已存的值不动（不认识它们的旧客户端只送 claude / codex / customs）。Assistant 设置不用在这里推给席位 ——
          // 它进活目录，每只 Assistant 的指纹带着那一对 model / effort，下一轮起轮时自己重建（staff/seat.ts `staffSnapshot`）。
          if (path === "/api/space/models" && req.method === "PUT") {
            const store = deps.modelConfig ?? modelConfig();
            const body = await readJson(req);
            // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写（与入口闸同一句 404）
            if (!isSpaceAdmin(requestUserNow(deps, req, user), deps.cfg, deps.db)) return json(res, 404, { code: "not_space_admin", message: "This Space's model configuration is only available to its administrator" });
            try {
              const models = store.save(body);
              for (const { id, before, next } of repairStoredProjectSettings(deps.db, deps.cfg)) {
                const record = deps.registry.get(id);
                if (!record) continue; // projects_meta 也放席位房行（staff:<id>），它们不是项目、也从不被修
                if (settingsChangeScope(before, next) === "engine") deps.sessions.applySettingsChange(record, describeSettingsChange(before, next, deps.cfg));
              }
              return json(res, 200, { models });
            } catch (err) {
              if (err instanceof ModelConfigError) return json(res, 400, { code: err.code, message: err.message });
              throw err;
            }
          }
          // ── 2026-09-22 pm · 自建端点卡的「Test」：按草稿（地址 / 输入框里的 key / 第一条 model）探一次连通性，不落盘 ──
          // 与 CLI 同一条路（`<base>/v1/messages`，Bearer）；探测失败是结果（ok:false 也 200），只有地址不合法才 400。
          if (path === "/api/space/models/test" && req.method === "POST") {
            const store = deps.modelConfig ?? modelConfig();
            const body = await readJson(req);
            // 2026-10-30 自节点 review#4 · 与上面的 PUT 同一道读体后闸：体扣着等被降级 / 票被收再发完 ⇒ 404，不把库里的 key 发给体里那个地址
            if (!isSpaceAdmin(requestUserNow(deps, req, user), deps.cfg, deps.db)) return json(res, 404, { code: "not_space_admin", message: "This Space's model configuration is only available to its administrator" });
            try {
              // M3 · 云租户槽位（cfg.relay 在席）拦私网 / 回环 / VPC / IMDS（跨租户 SSRF）；母舰 / 独立自建（指向本机 LLM 合法）放行。
              return json(res, 200, await store.testEndpoint(body, { allowPrivateHost: !deps.cfg.relay }));
            } catch (err) {
              if (err instanceof ModelConfigError) return json(res, 400, { code: err.code, message: err.message });
              throw err;
            }
          }
          return json(res, 404, { code: "no_such_route", message: "Unknown model configuration route" });
        }
        // ── T157 · 母舰管理面：租户版本表 + Push updates —— owner-only（GenkiAI 管理者）────
        if (path === "/api/admin/tenants" && req.method === "GET") {
          // T157 (3) · 身份闸，不是角色闸：Zion 上的另一个 owner 也拿不到（`isGenkiAIAdmin` 的注释说明为什么）
          if (!deps.relayAdmin || !isGenkiAIAdmin(user, deps.cfg)) return json(res, 404, { code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
          try {
            // T223 · 进程内 SWR（relay-admin-cache）：≤30s 直回 / >30s≤24h 先回旧值并后台刷新 / 其余等 relay。
            const r = await deps.relayAdmin.tenants();
            // 慢行定位字段（T217 同一条纪律：只数字与封闭枚举、只在超阈值那一行求值、快请求零行）：
            // upstreamMs = 本次请求自己打 relay 的墙钟（fresh/stale 为 0）、upstreamStatus 只在真往返时带、
            // localMs = 行上 ms − upstreamMs、source 说明来路。读日志的人一眼分得出「慢在 relay 还是本地」。
            timing.slowFields = () => ({
              upstreamMs: r.upstream.ms,
              ...(r.upstream.status !== undefined ? { upstreamStatus: r.upstream.status } : {}),
              localMs: Date.now() - timing.t0 - r.upstream.ms,
              source: r.source,
            });
            // 2026-09-09 · relay 自己那一行（跑的 / 磁盘上的 / 本仓的）—— 老一代 relay 不报 ⇒ null，面板显示 unknown
            const relay = await deps.relayAdmin.relayBuildRow(r.data.relay ?? null);
            return json(res, 200, {
              tenants: r.data.tenants,
              targetVersion: r.data.targetVersion,
              ...(relay ? { relay } : {}),
              ...(r.stale ? { stale: true, cachedAt: r.cachedAt, ...(r.error ? { error: `relay 连不上：${r.error}`.slice(0, 300) } : {}) } : {}),
            });
          } catch (err) {
            // **同一个坑的另一处**（grade#1 家族扫除）：relay 连不上是**业务/环境失败**，
            // 从前答 502 ⇒ Cloudflare 把 body 换成 HTML ⇒ 同一块面板的错误行变成一堵 HTML 墙。
            // 表也要有：给空表 + 一句 `error`，前端照常渲染并把原因显示出来。
            const up = err instanceof RelayCallError ? err.upstream : { ms: 0, status: "unreachable" as const };
            timing.slowFields = () => ({ upstreamMs: up.ms, upstreamStatus: up.status, localMs: Date.now() - timing.t0 - up.ms, source: "miss" });
            return businessResult(res, { ok: false, tenants: [], targetVersion: null, error: `relay 连不上：${err instanceof Error ? err.message : String(err)}`.slice(0, 300) });
          }
        }
        if (path === "/api/admin/push-updates" && req.method === "POST") {
          // 发布产物 + 推动全部租户更新：同一道身份闸
          if (!deps.relayAdmin || !isGenkiAIAdmin(user, deps.cfg)) return json(res, 404, { code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
          const body = await readJson(req);
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          const force = body?.force === true;
          const reason = `push-updates by ${user.email ?? user.name ?? user.id}${typeof body?.reason === "string" && body.reason.trim() ? `: ${String(body.reason).trim().slice(0, 120)}` : ""}`;
          const r = await deps.relayAdmin.pushUpdates({ force, reason });
          // T223 · relay 那一发（nudge）的上游账挂到慢行、不回给客户端（响应体形状不变）：
          // 这条请求的大头是本地发布脚本，localMs 把它与 relay 往返分开。
          const { upstream, local, ...pub } = r;
          timing.slowFields = () => {
            const upstreamMs = upstream?.ms ?? 0;
            const localMs = Date.now() - timing.t0 - upstreamMs;
            return {
              upstreamMs,
              ...(upstream ? { upstreamStatus: upstream.status } : {}),
              localMs,
              source: "miss",
              // T232 · localMs 过 1s 才带分段（快路径零新增字段）：preflight + 脚本自报各步 + spawn（脚本进程减各步之和 = node 起动/参数解析）+ rest（路由余量），
              // 各段之和 = localMs，读一行就知道慢在哪一步（AUDIT 08014160：此前只有 localMs 一个总数）
              ...(localMs > 1000 && local ? { stages: pushUpdatesStages(local, localMs) } : {}),
            };
          };
          return businessResult(res, { ...pub });
        }
        // 2026-09-09 · relay 的激活：与 push-updates 同构的 owner-only 路由 —— Studio 在轮外跑运维脚本，
        // 没有人需要记住一条要粘的命令，AI 席位也从不碰 pm2。
        if (path === "/api/admin/deploy-relay" && req.method === "POST") {
          if (!deps.relayAdmin || !isGenkiAIAdmin(user, deps.cfg)) return json(res, 404, { code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
          const body = await readJson(req);
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          // AUDIT aa745274#1 · 这个布尔只是**客户端的提示**（面板那一行可能来自 SWR 的旧值）。
          // 真正的动作由 `RelayAdmin.deployRelay` 在动作那一刻现取状态自己定，见那边的 freshRelayBuildState()。
          const restartOnly = body?.restartOnly === true;
          const reason = `deploy-relay by ${user.email ?? user.name ?? user.id}${typeof body?.reason === "string" && body.reason.trim() ? `: ${String(body.reason).trim().slice(0, 120)}` : ""}`;
          // 失败是**业务失败**（relay 主机连不上 / 重启没生效），不是 500 ——
          // 502/500 会被 Cloudflare 换成品牌 HTML 页，按钮上又是一堵墙（与 push-updates 同一条不变量）。
          const r = await deps.relayAdmin.deployRelay({ restartOnly, reason });
          // T260(5) · 分段账只上慢行（与 push-updates 的 stages 同形状：一层嵌套、只数字），**不回给客户端**：响应体形状不变。
          // `rest` = relay-admin 没解释掉的 + 路由自己的余量（readJson / businessResult），各段之和 = 行上的 ms。
          const { stages, scriptMs: _scriptMs, ...out } = r;
          if (stages) {
            timing.slowFields = () => {
              const total = Date.now() - timing.t0;
              const explained = Object.values(stages).reduce((a, b) => a + b, 0);
              return { restartOnly: r.restartOnly ? 1 : 0, stages: { ...stages, rest: Math.max(0, (stages["rest"] ?? 0) + (total - explained)) } };
            };
          }
          return businessResult(res, { ...out, ok: r.ok });
        }
        // 2026-10-10 · 母舰专设的每租户邮箱上限覆盖（契约 §14.4）：与 push-updates 同一道闸，结果原样转 relay 的回执（业务结果一律 200）。
        if (path === "/api/admin/mail-cap" && req.method === "POST") {
          if (!deps.relayAdmin || !isGenkiAIAdmin(user, deps.cfg)) return json(res, 404, { code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
          const body = await readJson(req);
          requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
          const input = mailCapInput(body);
          if ("error" in input) return json(res, 400, { code: "bad_request", message: input.error });
          const who = user.email ?? user.name ?? user.id;
          const note = typeof body?.reason === "string" ? String(body.reason).trim().slice(0, 120) : "";
          const r = await deps.relayAdmin.mailCap(input.tenant, input.cap, `mail-cap by ${who}${note ? `: ${note}` : ""}`);
          log.info("mail cap set", { tenant: input.tenant, cap: input.cap ?? "clear", userId: user.id, via: "admin-api", ok: r.ok, ...(r.ok ? {} : { code: r.code }) });
          return businessResult(res, { ...r });
        }
        if (path === "/api/teams" && req.method === "POST") {
          requireOwner(user);
          const name = String((await readJson(req))?.name ?? "").trim().slice(0, 40);
          requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
          if (!name) return json(res, 400, { code: "bad_name", message: "Team name cannot be empty" });
          const team = deps.db.createTeam(name);
          deps.db.addTeamMember(team.id, user.id); // 管理员默认在自己建的组里
          deps.hub.broadcastTeams();
          return json(res, 200, team);
        }
        const teamRoute = path.match(/^\/api\/teams\/([^/]+)(\/.*)?$/);
        if (teamRoute) {
          requireOwner(user);
          const teamId = decodeURIComponent(teamRoute[1]!);
          const team = deps.db.getTeam(teamId);
          if (!team) return json(res, 404, { code: "no_team", message: "Team does not exist" });
          const sub2 = teamRoute[2] ?? "";
          // Admin 组是系统组：不支持改名/邀请/移员等设定
          if (team.isAdmin && !(sub2 === "" && req.method === "DELETE")) {
            return json(res, 400, { code: "admin_team", message: "The Admin team is a system team and does not support invites or settings" });
          }
          if (sub2 === "" && req.method === "PATCH") {
            const name = String((await readJson(req))?.name ?? "").trim().slice(0, 40);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            if (name) deps.db.renameTeam(teamId, name);
            deps.hub.broadcastTeams();
            return json(res, 200, { ...team, name: name || team.name });
          }
          if (sub2 === "" && req.method === "DELETE") {
            if (team.isAdmin) return json(res, 400, { code: "admin_team", message: "The Admin team cannot be deleted" });
            const teamMemberIds = deps.db.teamMembers(teamId).map((u) => u.id); // 2026-10-10 · 邮箱：删组后已不在任何组的成员 = 离开 Space
            deps.db.deleteTeam(teamId);
            // 库里的行由 deleteTeam 收，**盘上的音频必须显式收** —— 那是人的录音，
            // 组解散之后没有任何一条删除路径会再碰到 dataDir/voiceprints/<teamId>
            await removeTeamVoicePrints(deps.cfg.dataDir, teamId);
            afterMembershipChange(deps, "team_deleted", teamMemberIds);
            deps.hub.broadcastProjects();
            deps.hub.broadcastTeams();
            return json(res, 200, {});
          }
          if (sub2 === "/projects" && req.method === "PUT") {
            if (team.isAdmin) return json(res, 400, { code: "admin_team", message: "The Admin team can see all projects and does not need configuration" });
            const ids = (await readJson(req))?.projectIds;
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            // 主项目仅 admin 组可见，不接受分配给普通团队
            const valid = Array.isArray(ids)
              ? ids.filter((i): i is string => typeof i === "string" && !!deps.registry.get(i) && !deps.registry.get(i)!.isMain)
              : [];
            deps.db.setTeamProjects(teamId, valid);
            deps.hub.broadcastProjects();
            // codex 复审 2026-09-18 N2 · 共享域可见性（并集规则）由可见项目集派生 —— team 的项目归属一变，在线的人手里的 domains
            // 帧就陈旧了（撤权后域还列着、缓存树不清；授权后新域要等重连才出现）。成员进出那条路经 broadcastTeams 末尾补发，
            // 这条路只发了 proj，漏了 domains。REST 每次重算 ⇒ 不泄露，纯 UI 陈旧；补一行即可。
            deps.hub.broadcastDomains();
            afterMembershipChange(deps, "team_projects_changed");
            return json(res, 200, { projectIds: valid });
          }
          if (sub2 === "/invites" && req.method === "POST") {
            const email = String((await readJson(req))?.email ?? "").trim().toLowerCase();
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            // 2026-11-04 用户名制 · 自节点上登录名可以是用户名（已注册成员按用户名直接进组）；Space / 母舰仍只认邮箱
            if (deps.cfg.passwordAuth ? !isLoginName(email) : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              return json(res, 400, { code: "bad_email", message: deps.cfg.passwordAuth ? "Enter a username or an email address" : "Invalid email format" });
            }
            // 2026-09-13 · 档位成员上限（owner 之外，已注册成员 ∪ 未认领邀请去重；母舰 / 无档位 ⇒ 不限）。
            // 两条路都拦（已注册直接进组 / 新建邀请）；已在席的人再进别的团队不占新席位。owner 自己的邮箱不占席位。
            const seats = deps.seatUsage?.();
            const ownerEmails = new Set(deps.cfg.ownerEmails.map((e) => e.toLowerCase()));
            // 2026-11-04 用户名制 review#6 · 待认领的**链接邀请**（email 空串，管理页 /api/node/invite-link 发的）没有邮箱、不在 seats.members 里，
            // 但每条都会变成一个新账号：两条邀请路同一本账，这里也把它们算进占用
            const pendingLinks = seats && seats.limit !== null ? deps.db.listInvites().filter((i) => i.claimedAt === undefined && i.email.trim() === "").length : 0;
            if (seats && seats.limit !== null && !seats.members.has(email) && !ownerEmails.has(email) && seats.used + pendingLinks >= seats.limit) {
              rlog.info("invite refused: member limit", { teamId, used: seats.used, pendingLinks, limit: seats.limit, tier: seats.tier });
              return json(res, 400, { code: "member_limit", message: memberLimitMessage(seats), used: seats.used + pendingLinks, limit: seats.limit });
            }
            // 已注册用户直接进组，无需再走邀请认领
            const existing = deps.db.getUserByEmail(email);
            if (existing) {
              deps.db.addTeamMember(teamId, existing.id);
              deps.hub.broadcastProjects();
              deps.hub.broadcastTeams();
              return json(res, 200, { joined: true, user: existing });
            }
            const invite = deps.db.createInvite(email, user.id, teamId);
            // T226 · 新邀请的邮箱要立刻推给门户担保（否则那人从 App 登录仍撞内测闸）—— 与成员变动同一钩子
            deps.hub.broadcastTeams();
            return json(res, 200, invite);
          }
          const memberDel = sub2.match(/^\/members\/([^/]+)$/);
          if (memberDel && req.method === "DELETE") {
            const targetId = decodeURIComponent(memberDel[1]!);
            if (team.isAdmin && targetId === user.id) return json(res, 400, { code: "self", message: "You cannot remove yourself from the Admin team" });
            deps.db.removeTeamMember(teamId, targetId);
            // AUDIT a75dfcfd #4 · 主人被移出 team ⇒ 他共享到自己已不在的 team 的席位名单行随之收掉（否则设置页看不到勾、
            // 每次 Save 都被拒、共享却还在）；下面的 broadcastTeams 顺带重发 staff 帧并修剪订阅。
            for (const pruned of deps.db.pruneStaffSharesOfUser(targetId)) {
              log.info("assistant sharing pruned (owner left team)", { staffId: pruned.staffId, ownerUserId: targetId, removed: pruned.removed });
            }
            // **声纹跟着人一起走**（Ethan 2026-07-31 拍板 A 案）：它现在是成员属性，
            // 人不在这个组的成员列表里之后，那条声纹就没有任何一行能承载它 ——
            // 留着等于一条看不见、删不掉、却仍在参与会议匹配的记录。行由 db 收，
            // 盘上的音频必须显式收（文件系统不归那一层管，同 `deleteTeam` 的分工）。
            for (const audioPath of deps.db.deleteMemberVoicePrints(teamId, targetId)) {
              await removeVoicePrintAudio(audioPath);
            }
            afterMembershipChange(deps, "member_removed", [targetId]);
            deps.hub.broadcastProjects();
            deps.hub.broadcastTeams();
            return json(res, 200, {});
          }
          // ── 声纹（T39）：注册 / 删除 ──────────────────────────────
          // **就住在这个 `requireOwner` 闸门里面**（本 if 块的第一行）。"声纹应该在管理员
          // 的部分中设置"这句话，落到代码上就是这一条 —— 不是再造一套角色判断，而是让它
          // 与改名 / 邀请 / 开放项目走同一道门。
          if (sub2 === "/voiceprints" && req.method === "POST") {
            // 这一段的拒收全部发生在**读 body 之前** —— 参数都在 query 里，没必要先收 25MB
            // 再说"没说是谁的"。回完就把请求掐掉（与 413 那条同款收尾），别让半截 body 吊着连接。
            const rejectEarly = (code: string, message: string): void => {
              json(res, 400, { code, message });
              setTimeout(() => req.destroy(), 60);
            };
            // **声纹是成员属性**（Ethan 2026-07-31 第五次拍板）：必须说清是谁的，
            // 而且那个人必须是**这个组的成员** —— 组是可见性边界，给组外的人存声纹等于在
            // 那条边界上开洞（组里会冒出一个不属于它的人）。没有自由昵称了，显示名就取成员名。
            const userId = url.searchParams.get("userId")?.trim() ?? "";
            if (!userId) return rejectEarly("no_user", "Say whose voice this is");
            const member = deps.db.teamMembers(teamId).find((m) => m.id === userId);
            if (!member) return rejectEarly("not_member", "That teammate is not in this team");
            const name = member.name.trim().slice(0, VOICEPRINT_NAME_MAX) || member.email;
            const id = newId("vp");
            // 原始上传直接落在该 team 的声纹目录里（`<id>.raw`），**不进任何项目的 uploads 区** ——
            // 库按 team 存，借道某个项目的上传通道等于让"这段音频归谁"多一个说法
            const dir = voicePrintDir(deps.cfg.dataDir, teamId);
            mkdirSync(dir, { recursive: true });
            const rawPath = resolve(dir, `${id}.raw`);
            // **自己的上限**，不吃 200MB 那条通用的：一段 10 秒单声道样本撑死几百 KB，
            // 而这条路会先把字节写到盘上再判 —— 通用上限等于允许往盘上写 200MB 的"声纹"
            const size = await streamToFile(req, res, rawPath, platformFs, { capBytes: VOICE_SAMPLE_CAP_BYTES }); // 声纹落 dataDir：控制面自己的目录
            if (size === null) return; // 超限：413 已发出
            if (size === 0) {
              await unlink(rawPath).catch(() => undefined);
              return json(res, 400, { code: "empty", message: "The voice sample came out empty" });
            }
            // 归一化产物的**唯一清理点**在下面的 finally：只要没走到"落库成功"，它就被收掉。
            // 之前每条拒收分支各自收一次 —— 那种写法漏一条就留下一份没人指向的录音，
            // 而**抛错那条路根本没人收**（review #2(T40)）。一个开关 + 一个清理点，漏不掉。
            let normalized: string | null = null;
            let stored = false;
            try {
              const { audioPath, durationMs } = await enrollVoicePrintAudio({ srcPath: rawPath, dataDir: deps.cfg.dataDir, teamId, id });
              normalized = audioPath;
              // **落库前复查**：上面那两条（组还在、他还是成员）是在**收 body 之前**查的，
              // 而中间隔着一次上传 + 一次 ffmpeg 转码 —— 几百毫秒里组可能被删、人可能被移出。
              // 不复查的后果是一条谁也看不见的孤儿行 + 一份删不掉的录音。
              //
              // **复查到替换之间不许有 await** —— 这不是风格，是这段代码正确性的全部依据：
              // 服务端是单进程、better-sqlite3 是同步驱动，所以"查完立刻换"在事件循环里
              // 是原子的。`(team_id, user_id)` 上的唯一索引是最后一道背板，
              // 哪天变成多进程/多实例，这条注释就是要先回来看的地方。
              if (!deps.db.getTeam(teamId)) return json(res, 404, { code: "no_team", message: "Team does not exist" });
              requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 上传 + 转码的空当里被降级 / 票被收 ⇒ 不落库（finally 收掉两份音频）
              if (!deps.db.teamMembers(teamId).some((m) => m.id === userId)) {
                return json(res, 400, { code: "not_member", message: "That teammate is not in this team" });
              }
              // **重录 = 替换**（一个成员一条），删旧行 + 插新行**在一个事务里** ——
              // 两条挨着的语句在中途抛错时会留下"旧的删了、新的没插进去"：那个人的声纹
              // 凭空消失，而他只是想重录一次。旧那份音频等事务提交之后再收（删文件是异步的）。
              const previousAudio = deps.db.replaceMemberVoicePrint({ id, teamId, name, userId, audioPath, durationMs, createdAt: Date.now() });
              stored = true;
              if (previousAudio) await removeVoicePrintAudio(previousAudio);
              return json(res, 200, deps.db.listVoicePrints(teamId).find((v) => v.id === id) ?? {});
            } catch (err) {
              if (err instanceof AuthError) throw err; // 2026-10-30 自节点 review#3 · requireOwnerNow 的 401 / 403 原样答，不折成 400
              return json(res, 400, { code: "voiceprint_failed", message: err instanceof Error ? err.message : String(err) });
            } finally {
              // **成功与失败都要收掉原始上传**（review #2 major）：归一化完之后原件就再也
              // 用不到了，而失败时连一行记录都没有 —— 谁也不知道盘上还躺着一段人的录音
              await removeVoicePrintAudio(rawPath);
              // 归一化产物同理：**没落库成功就不该留在盘上**
              if (normalized && !stored) await removeVoicePrintAudio(normalized);
            }
          }
          const vpDel = sub2.match(/^\/voiceprints\/([^/]+)$/);
          if (vpDel && req.method === "DELETE") {
            const row = deps.db.getVoicePrint(decodeURIComponent(vpDel[1]!));
            // teamId 必须对上：路径里的组是权限判据，光按 id 删等于任何 owner 都能跨组删
            if (!row || row.teamId !== teamId) return json(res, 404, { code: "no_voiceprint", message: "That voice print does not exist" });
            deps.db.deleteVoicePrint(row.id);
            await removeVoicePrintAudio(row.audioPath); // 库里那行没了，音频留着就是垃圾
            return json(res, 200, {});
          }
        }

        // 成员自己的邮箱（Mail 插件）：只动请求人自己的那一个，没有别人的邮箱可点名。POST 启用，校验顺序与码表在 MailService.activate
        // （启用只给还是成员的人 ⇒ 否则 403 not_member）。地址一经启用就定下：DELETE 在登录（401）、演示账号（403 demo_refused）、
        // 没有邮件服务（503）这几道之后一律 409 mailbox_fixed，什么都不删、不打 relay（MailService.refuseRelease）；查询串不看
        if (path === "/api/plugins/mail" && (req.method === "POST" || req.method === "DELETE")) {
          if (!deps.mail) return json(res, 503, { code: "mail_unavailable", message: "Mail is not available on this Studio." });
          if (req.method === "DELETE") {
            const refused = deps.mail.refuseRelease();
            rlog.info("mailbox release refused", { userId: user.id, status: refused.status, code: refused.body["code"] });
            return mailReply(res, refused);
          }
          const mailBody = (await readJson(req)) as Record<string, unknown> | null;
          requestUserNow(deps, req, user); // 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不开信箱
          const out = await deps.mail.activate(user.id, mailBody?.["local"]);
          timing.slowFields = mailSlowFields(timing, out);
          rlog.info("mailbox activate", { userId: user.id, status: out.status, ...(typeof out.body["code"] === "string" ? { code: out.body["code"] } : {}) });
          return mailReply(res, out);
        }

        // 成员读自己邮箱里的信（Mail 插件页）：只有请求人自己的，id 只在他的邮箱里找。闸的次序：登录（401）→ 演示账号（403 demo_refused，
        // GET 不过写闸，这里自己拒）→ 没有邮件服务（503 mail_unavailable）→ 还没开邮箱（404 no_mailbox），后两道与列表、翻页、读信在 MailService
        if (path === "/api/plugins/mail/messages" || path.startsWith("/api/plugins/mail/messages/")) {
          const msgId = path === "/api/plugins/mail/messages" ? null : path.slice("/api/plugins/mail/messages/".length);
          if (req.method !== "GET" || msgId === "" || msgId?.includes("/")) return json(res, 404, { code: "not_found", message: `No such endpoint: ${path}` });
          if (isDemoUser(user)) return json(res, 403, { code: "demo_refused", message: DEMO_REFUSED_MESSAGE });
          if (!deps.mail) return json(res, 503, { code: "mail_unavailable", message: "Mail is not available on this Studio." });
          if (msgId === null) return mailReply(res, deps.mail.ownerList(user.id, url.searchParams.get("limit"), url.searchParams.get("before")));
          return mailReply(res, await deps.mail.ownerRead(user.id, msgId));
        }

        // 成员删掉自己的整条 iPhone 连接（iPhone 插件页）：只动请求人自己的房间 `iphone:<userId>`，体是他确认删除时看到的那台 `{hostId}`。
        // 闸：登录（401）→ 演示账号（403 demo_refused，写闸里拒）→ 这台 Studio 没有远程协助、或他已不是成员（404 plugin_unavailable，与 pluginsFor
        // 列不列 iPhone 同一个判据）→ 没给 hostId（400 bad_host）。之后交给 manager 的删除队列（deleteRoomConnection）：房间里没有主机 ⇒ skipped；
        // 主机换了（409 host_changed）⇒ 什么都不动；否则一定删完：关这间房的手机实时画面，主机在线且已接入就先等手机上没做完的那一步、再释放手机，
        // 然后不论成没成都收回主机、清掉配对码。整条请求在租户 relay 的 60 s 之内答（在主机上至多等 RA_LIMITS.phoneDeleteWaitMs）
        if (path === "/api/plugins/iphone" && req.method === "DELETE") {
          const room = iphoneRoomOf(user.id);
          if (!deps.remoteAssist?.enabled() || !iphoneRoomAlive(deps.db, room)) {
            return json(res, 404, { code: "plugin_unavailable", message: "The iPhone plugin is not available to you on this Studio." });
          }
          const delBody = await readJson(req);
          const me = requestUserNow(deps, req, user); // 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401
          if (!iphoneRoomAlive(deps.db, room)) return json(res, 404, { code: "plugin_unavailable", message: "The iPhone plugin is not available to you on this Studio." });
          const hostId = typeof delBody?.["hostId"] === "string" ? delBody["hostId"].trim() : "";
          if (!hostId) return json(res, 400, { code: "bad_host", message: "Say which iPhone connection to delete: send {hostId}." });
          // 释放手机要等主机上的作业跑完（至多约 45 秒）—— 时长是等待不是延迟，不进 http slow
          timing.longWait = true;
          const out = await deps.remoteAssist.deleteRoomConnection(room, hostId, { closeLive: () => deps.phoneView?.closeRoom(room, "connection deleted") ?? (() => undefined) });
          if (!out.ok) {
            rlog.info("iphone plugin connection delete refused", { userId: me.id, code: out.code });
            return json(res, 409, { code: out.code, message: out.message });
          }
          rlog.info("iphone plugin connection deleted", { userId: me.id, hostId: out.hostId, released: out.released });
          return json(res, 200, { ok: true, released: out.released, ...(out.message !== undefined ? { message: out.message } : {}) });
        }

        // 项目子路由（team 可见性闸门）
        const proj = path.match(/^\/api\/projects\/([^/]+)(\/.*)?$/);
        if (proj) {
          const rawProjectId = decodeURIComponent(proj[1]!);
          // staff/aide 房放行三条子路由：录音/附件两条 uploads + 历史分页 /messages
          // （review#1 @ b95d2340：staff 房从来翻不了 120 条快照之前的历史——客户端
          // loadOlderMessages 本就房型通用，只缺服务端这条路；多标签页让每页更稀疏，
          // 必然更快撞到）。其余项目子路由对 staff 房都是无意义面，照旧 404。
          // 权限走 canAccess（aide 房仅其主人；房间不存在时它同样返回 false → 同一个 404，
          // 不向外泄露"这个 staff id 存在与否"）。
          const staffRoom = parseStaffRoom(rawProjectId);
          if (staffRoom) {
            if (!deps.hub.canAccess(user, rawProjectId)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
            // 2026-10-30 自节点 review#9 · Assistant 房的上传收尾前再认人 + 房间仍可见（与项目块 memberNow 同一口径）
            const roomNow = (): void => {
              const now = requestUserNow(deps, req, user);
              if (!deps.hub.canAccess(now, rawProjectId)) throw new AuthError(404, "Project does not exist");
            };
            // staff 房不在项目注册表里：房间 id 就是它的归属身份（audit#1 [3]，"可得时"要真挂）
            timing.projectId = rawProjectId;
            const staffSub = proj[2] ?? "";
            if (staffSub === "/messages" && req.method === "GET") {
              // 与项目房同一套读法（db 读口房型通用）：before 游标 + room 收窄 + 截点过滤
              const tRoute = Date.now(); // T217 · pre 段终点（进入路由）；db 从处理器进入 timing.t0 起算（见 sendMessagesPage）
              const before = url.searchParams.get("before");
              const rawLimit = Number(url.searchParams.get("limit") ?? 60);
              const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 60;
              const room = url.searchParams.get("room") || undefined;
              const cut = deps.db.chatCutOf(rawProjectId);
              const list = (before ? deps.db.messagesBefore(rawProjectId, before, limit, room) : deps.db.messagesTail(rawProjectId, limit, room)).filter(
                (m) => m.room === TASK_ROOM || m.createdAt >= cut, // 任务房不受 New Chat 截点约束（2026-10-25 Ethan：Logs 是 72 小时的任务产出）
              );
              return sendMessagesPage(res, timing, deps.db.attachAuthorAvatars(list), { tRoute, room, paged: !!before });
            }
            // 2026-11-09 Ethan · 搜索命中处的上下文窗口（around / before / after 三选一）：只有主对话文本消息，**不看** New Chat 截点
            // （命中可以在截点之前）。准入同上面的 canAccess。形状见 staff/search.ts
            if (staffSub === "/messages/context" && req.method === "GET") {
              const at = contextAnchorOf(url.searchParams);
              if (!at) return json(res, 400, { code: "bad_request", message: "Exactly one of around, before or after is required." });
              const out = messageContext(deps.db, rawProjectId, at, pageLimit(url.searchParams.get("limit"), "around" in at ? 6 : 20));
              return json(res, 200, { ...out, messages: deps.db.attachAuthorAvatars(out.messages) });
            }
            if (staffSub === "/uploads" && req.method === "POST") {
              return await handleUpload(deps, rawProjectId, req, res, url.searchParams.get("name") ?? "file.bin", timing, roomNow);
            }
            if (staffSub.startsWith("/uploads/") && req.method === "POST") {
              return await handleChunkedUpload(staffSub.slice("/uploads/".length), req, res, url, { ...projectChunkScope(deps, rawProjectId, user.id), recheck: roomNow }, timing);
            }
            if (staffSub === "/attachment" && req.method === "GET") {
              return serveUploadedAttachment(deps, rawProjectId, url, res, timing);
            }
            // T351 · HTML 面板的一个版本（文本；客户端放进隔离的容器）。准入同上面的 canAccess
            if (staffSub.startsWith("/panel/") && req.method === "GET") {
              const [panelId = "", panelVersion = "", extra] = staffSub.slice("/panel/".length).split("/");
              if (!deps.panels || extra !== undefined) return json(res, 404, { code: "panel_not_found", message: "No such panel page." });
              return await handlePanelPage(deps.panels, res, rawProjectId, panelId, panelVersion);
            }
            // 2026-09-09 · 口述转写（输入框空着长按录的那一段；音频不落附件区）
            if (staffSub === "/voice/dictate" && req.method === "POST") {
              return await handleDictate(deps, req, res, { id: user.id, email: user.email }, timing, false, roomNow); // review#11 · 收完音频再认人 + 房间可见
            }
            if (staffSub === "/voice/dictate/prepare" && req.method === "POST") return await handleDictationPrepare(deps, req, res, user);
            if (staffSub === "/voice/dictate/take" && req.method === "POST") return await handleDictate(deps, req, res, user, timing, true, roomNow);
            // Assistant 回复朗读：一段 mp3（准入同上面的 canAccess；读完体、花钱之前再认人 + 房间可见）
            if (staffSub === "/voice/speech" && req.method === "POST") return await handleSpeech(deps, req, res, { id: user.id, email: user.email }, timing, roomNow);
            // T244 · 席位实时语音通话的签发（只对主人；非主人 / 席位不存在 ⇒ 404 同形）。2026-09-08 起**这台 Studio 不带网关 key**：
            // 到平台（主站回环 / 租户经 relay）换一枚短期 secret，预算也由平台一份记。平台没配 key ⇒ 503 `no_key`；
            // 当日预算到上限 ⇒ 402 `voice_budget`；平台不可达 ⇒ 503 `voice_platform`；上游网关失败 ⇒ 502 `voice_upstream`。
            if (staffSub === "/voice/session" && req.method === "POST") {
              const seat = deps.db.getStaff(staffRoom);
              if (!seat || !seat.ownerUserId || seat.ownerUserId !== user.id) return json(res, 404, { code: "no_project", message: "Project does not exist" });
              try {
                const grant = await deps.staff.voiceGrant(seat, { id: user.id, email: user.email });
                return json(res, 200, { ok: true, ...grant });
              } catch (err) {
                // 失败路的措辞与日志同样过脱敏（grade#1 R3：上游 / 代理回显的 key 不得顺着 err 进日志或响应体）
                const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
                if (err instanceof VoicePlatformError) {
                  const level = err.status === 402 ? "info" : "warn";
                  rlog[level]("voice session refused", { staffId: seat.id, userId: user.id, status: err.status, code: err.code, ...(err.budget ? { spentUsd: Number(err.budget.spentUsd.toFixed(4)), limitUsd: err.budget.limitUsd } : {}) });
                  return json(res, err.status, { code: err.code, message, ...(err.budget ? { spentUsd: err.budget.spentUsd, limitUsd: err.budget.limitUsd } : {}) });
                }
                rlog.warn("voice session issue failed", { staffId: seat.id, userId: user.id, err: message });
                return json(res, 502, { code: "voice_upstream", message });
              }
            }
            // T244 · 一轮通话转写的 HTTP 兜底（grade#1 R4）：通话中 Studio WS 断了，客户端先走这里落房 + append（与 `voice.turn` 帧同一条 hub 路径）
            if (staffSub === "/voice/turn" && req.method === "POST") {
              const seat = deps.db.getStaff(staffRoom);
              if (!seat || !seat.ownerUserId || seat.ownerUserId !== user.id) return json(res, 404, { code: "no_project", message: "Project does not exist" });
              const body = (await readJson(req)) as Record<string, unknown> | null;
              requestUserNow(deps, req, user); // 2026-10-30 自节点 review#5 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
              const turnId = typeof body?.["turnId"] === "string" ? (body["turnId"] as string) : undefined;
              const out = deps.hub.recordVoiceTurn({ id: user.id, name: user.name }, seat, {
                callId: typeof body?.["callId"] === "string" ? (body["callId"] as string) : "http",
                ...(turnId ? { turnId } : {}),
                user: Array.isArray(body?.["user"]) ? (body["user"] as unknown[]) : [],
                assistant: typeof body?.["assistant"] === "string" ? (body["assistant"] as string) : "",
                final: body?.["final"] === true,
              });
              return json(res, 200, { ok: true, ...(turnId ? { turnId } : {}), ...out });
            }
            // T237 · Aide 席位记忆的管理面（只对主人）：摘要 / 清空。共享 Staff 没有这两条路（404，与不存在同形）。
            if ((staffSub === "/memory" && req.method === "GET") || (staffSub === "/memory/clear" && req.method === "POST")) {
              const seat = deps.db.getStaff(staffRoom);
              if (!seat || !seat.ownerUserId || seat.ownerUserId !== user.id) return json(res, 404, { code: "no_project", message: "Project does not exist" });
              if (!deps.staff.memoryEnabledFor(seat)) return json(res, 503, { code: "memory_off", message: "Long-term memory is not configured on this Studio" });
              try {
                if (staffSub === "/memory") return json(res, 200, { ok: true, ...(await deps.staff.memorySummary(seat)) });
                const out = await deps.staff.memoryClear(seat);
                rlog.info("aide memory cleared by owner", { staffId: seat.id, userId: user.id, before: out.before, files: out.files });
                return json(res, 200, { ok: true, ...out });
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return json(res, 502, { code: "memory_unavailable", message: message.slice(0, 300) });
              }
            }
            return json(res, 404, { code: "no_project", message: "Project does not exist" });
          }
          // 成员的 iPhone 插件房间（`iphone:<userId>`）：只有 Remote Instance 那一组路由与急停，只给这位成员本人（`isIphoneRoomOwner`，
          // 读完体、长等待之后各按此刻的人再判一次）。他在这里有项目主人的全部能力；别人（含 Space 管理员）一律是与不存在的项目同一个 404
          if (parseIphoneRoom(rawProjectId) !== null) {
            const iphoneSub = proj[2] ?? "";
            const ownerNow = (u: User): void => {
              if (!isIphoneRoomOwner(deps, rawProjectId, u.id)) throw new AuthError(404, "Project does not exist");
            };
            if (!deps.remoteAssist || !isIphoneRoomOwner(deps, rawProjectId, user.id) || !(iphoneSub.startsWith("/remote-assist/") || iphoneSub === "/emergency-stop")) {
              return json(res, 404, { code: "no_project", message: "Project does not exist" });
            }
            timing.projectId = rawProjectId;
            if (iphoneSub === "/emergency-stop") {
              if (req.method !== "POST") return json(res, 404, { code: "no_project", message: "Project does not exist" });
              const hostId = (await readJson(req))?.["hostId"];
              ownerNow(requestUserNow(deps, req, user));
              if (typeof hostId !== "string" || !hostId) return json(res, 400, { code: "host_required", message: "Emergency stop is per host: send {hostId}" });
              try {
                const r = deps.hub.emergencyStop(rawProjectId, { id: user.id, name: user.name }, hostId);
                return r ? json(res, 200, r) : json(res, 404, { code: "no_host", message: "Remote Instance is not available on this Studio" });
              } catch (err) {
                if (err instanceof RemoteAssistError) return json(res, err.status, { code: err.code, message: err.message });
                throw err;
              }
            }
            // 手机检查要等主机上的作业跑完（至多 2 分钟）—— 时长是等待不是延迟，不进 http slow
            if (iphoneSub === "/remote-assist/phone") timing.longWait = true;
            return await handleRemoteAssistProject(deps.remoteAssist, {
              req,
              res,
              url,
              sub: iphoneSub.slice("/remote-assist".length),
              projectId: rawProjectId,
              user: { id: user.id, name: user.name },
              isOwner: true,
              readBody: async () => {
                const body = await readJson(req);
                ownerNow(requestUserNow(deps, req, user));
                return body;
              },
              recheck: () => ownerNow(requestUserNow(deps, req, user)),
            });
          }
          const record = resolveProject(rawProjectId);
          if (!record) return json(res, 404, { code: "no_project", message: "Project does not exist" });
          // 2026-10-30 自节点 review#7 · 项目下的写口读完体再认人**并再过一次项目可见性**：空当里票被收 / 人被删 ⇒ 401，被移出项目（唯一的团队授权没了）⇒ 与入口同一句 404
          const memberNow = (): User => {
            const now = requestUserNow(deps, req, user);
            if (!deps.hub.canAccess(now, record.id)) throw new AuthError(404, "Project does not exist");
            return now;
          };
          if (!deps.hub.canAccess(user, record.id)) {
            return json(res, 403, { code: "forbidden", message: "This project is not visible to your team" });
          }
          const sub = proj[2] ?? "";

          if (sub === "" && req.method === "DELETE") {
            requireOwner(user);
            if (record.isMain) return json(res, 400, { code: "main_project", message: "The main project cannot be deleted" });
            // R8-CQ-2 · 从这一拍起到链收尾，起新轮 / 新动作的入口（ws 帧、HTTP 项目路由、引擎道、助手席、cron 到点）一律拒 ——
            // 否则链里那几步 await 期间成员还能起一条新轮，它在目录挪走、行删掉之后继续落孤儿行。失败也收（项目回到可用）。
            if (!deps.registry.beginDelete(record.id)) return json(res, 409, { code: "project_deleting", message: "This project is already being deleted" });
            let deleteStuck: ReturnType<typeof setTimeout> | null = null;
            try {
              // 撤回理由必须带 `EXPIRED:` 前缀（withdrawalReason）——它会原样成为模型那次
              // ask_user 的返回值，裸的 "project deleted" 读起来就像用户真打了这么一句话
              /**
               * **分阶段计时**（B17）：这条链原本从头到尾零日志，唯一那条 `project deleted`
               * 还是删完之后才打的 —— 于是 79 秒的空窗里没有任何线索可查，根因排查全靠反推
               * cron 漂移和 tunnel 日志。现在每一步的耗时都记下来，下次谁慢一眼就看得见。
               */
              const deleteStartedAt = Date.now();
              const phases: Record<string, number> = {};
              let failedPhase: string | null = null;
              let currentPhase: string | null = null;
              const phase = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
                const at = Date.now();
                currentPhase = name;
                try {
                  return await fn();
                } catch (err) {
                  failedPhase ??= name;
                  throw err;
                } finally {
                  phases[name] = Date.now() - at;
                }
              };
              let reaped: Awaited<ReturnType<typeof reapProjectRuntime>> | undefined;
              let removal: ProjectRemoval | undefined;
              let purgeSettled: ReturnType<NonNullable<ProjectRemoval["purge"]>["settleWithin"]> | undefined;
              // T270 · 目录那一步之后的事实（mode / 退掉的号 / 后台清理结算）：成功并进 finished，失败并进 failed —— 两条终局行同一口径
              const removalFields = (purge: Awaited<typeof purgeSettled>) => {
                if (!removal) return {};
                const unit = removal.unit;
                return {
                  dir: removal.dir,
                  ...(unit?.num != null ? { unit: { num: unit.num, name: unit.name, ...(unit.osUser ? { osUser: unit.osUser } : {}) } } : {}),
                  ...(purge === undefined ? {} : typeof purge === "number" ? { purgeMs: purge } : { purge }),
                };
              };
              // T318 · started 那一格（rid / projectId）finished / failed 都有 ⇒ debug。替它守「有始无终」的是下面的看门狗：
              // http 层只在请求结束时写慢行，某一步挂住时默认通道本来一行都没有 ⇒ 跑过 PROJECT_DELETE_STUCK_MS 还没收尾恰一次 WARN（同 ops job still running）
              rlog.debug("project delete started", { projectId: record.id });
              deleteStuck = setTimeout(() => {
                rlog.warn("project delete still running", { projectId: record.id, ms: Date.now() - deleteStartedAt, phase: currentPhase, phases: { ...phases } });
              }, PROJECT_DELETE_STUCK_MS);
              deleteStuck.unref();
              try {
                await phase("asks", () => deps.asks.cancelForProject(record.id, withdrawalReason("this question was withdrawn because the project was deleted.")));
                await phase("orchestrator", () => deps.orchestrator.dispose(record.id, { by: user.id })); // 先停 Auto-Run loop：否则它还会往已删 project_id 写消息；在跑的 run 落一条 run end（via:"dispose"，T339）
                await phase("interrupt", () => deps.sessions.interrupt(record, "dispose")); // 删除收尾，不是"用户打断了对话"——不留下一轮标记
                await phase("assistant", () => deps.hub.cancelAssistantForProject(record.id)); // 全权限助手轮树杀并等退出（防死后改仓/写孤儿行）
                await phase("session", () => deps.sessions.disposeProject(record.id)); // 内存态 + CLI 流一并回收（防重建同名继承旧态）
                deps.hub.forgetMentionState(record.id); // mention 路由内存旗（pending/draining）同理清掉
                await phase("devicePreview", () => deps.devicePreview.disposeProject(record.id)); // 停 helper + 删专属模拟器克隆
                await phase("webPreview", () => deps.webPreview.disposeProject(record.id)); // 停托管 dev server
                // T269 · 项目在 Studio 之外的运行时挂钩（指向项目目录的 launchd job、托孤进程）：不收的话 launchd 下一跳就把目录建回来
                reaped = await phase("processes", () => reapProjectRuntime(record.id, record.path));
                // 目录删除：`rename` 进 .trash（O(1)）+ 后台异步清理，**主线程不再同步删整棵树**
                removal = await phase("registry", () => deps.registry.remove(record.id));
                // T270 · 当场认领后台清理（在下面任何 I/O 让出事件循环之前）：清理若在 db / uploads 那几步里就跑完，
                // 认领晚了它会先自己打一行 INFO，删一个项目又变回三行。时限从这里算，最多 PURGE_SETTLE_MS。
                purgeSettled = removal.purge?.settleWithin(PURGE_SETTLE_MS);
                await phase("db", () => deps.db.deleteProjectData(record.id));
                bumpDomainRevision(); // 2026-09-17 共享域：成员资格已随 deleteProjectData 级联清掉，三席 / staff 指纹要失效
                // 拆分 1-6 / 1-5 fix：分区是 uploads 根下的直属条目 ⇒ 整棵删经 `top/uploads`（`uploads/<分区>` 那道缝不许删它自己的根）
                const projectUploads = resolve(deps.cfg.uploadsDir, record.id);
                await phase("uploads", () =>
                  Promise.resolve().then(() => platformTopFs(deps.cfg.uploadsDir).rm(projectUploads, { recursive: true, force: true })).catch((err: unknown) => {
                    rlog.warn("failed to delete project uploads directory", { projectId: record.id, err: String(err) });
                  }),
                );
                // T351 · 这个项目正在进行的 Teams 参会当场结束（不出纪要），然后才删面板（共享画面用着它）
                deps.hub.meetbot?.dispose(record.id, "The project was deleted.");
                // T351 · 这个项目的 HTML 面板（记录、页面、素材）整个删掉；在画的作废
                await phase("panels", () => deps.panels?.removeRoom(record.id));
                // 声纹**不在这里收**：它按 team 存，删一个项目不该动组里的库
                // （回收挂在删组那条路上，见 `removeTeamVoicePrints`）
                deps.hub.broadcastProjects();
                deps.hub.broadcastTeams();
                deps.hub.broadcastDomains(); // 2026-09-17 共享域：成员列表变了（broadcastTeams 末尾也会发一次；这里显式钉住删项这条路）
              } catch (err) {
                // T270 review #1 · 中途失败也要有终局行：目录已停走 / 号已退 / 清理已认领（那几行都降了 debug）的事实
                // 没有 finished 可并，只剩这一行能带出默认通道。不拖错误响应：外层照常回 5xx，本行等清理结算（≤ PURGE_SETTLE_MS）后再出。
                const ms = Date.now() - deleteStartedAt;
                void Promise.resolve(purgeSettled).then((purge) =>
                  rlog.warn("project delete failed", {
                    projectId: record.id,
                    ms,
                    phase: failedPhase,
                    phases,
                    err: (err instanceof Error ? err.message : String(err)).slice(0, 300),
                    ...(reaped ? { processes: reaped } : {}),
                    ...removalFields(purge),
                  }),
                );
                throw err;
              }
              const ms = Date.now() - deleteStartedAt;
              json(res, 200, {});
              // T270 / T318 · 删一个项目默认通道只出 finished 一行（started 是 debug）：目录那一步（mode / ms）、退掉的号、后台清理耗时都并进它。
              // 先回 200（等待不拖请求）：清完 ⇒ purgeMs；没清完 ⇒ purge:"background"，清完时它自己补一行 INFO。
              const purge = await purgeSettled;
              rlog.info("project delete finished", { projectId: record.id, ms, phases, processes: reaped, ...removalFields(purge) });
              return;
            } finally {
              if (deleteStuck) clearTimeout(deleteStuck);
              deps.registry.endDelete(record.id);
            }
          }

          if (sub === "/pin" && req.method === "PATCH") {
            const body = await readJson(req);
            memberNow(); // 2026-10-30 自节点 review#5 / #7 · 读完体再认一次人 + 项目仍可见：票被收 / 人被删 ⇒ 401，被移出 ⇒ 404，不写
            const pinned = body?.pinned === true;
            deps.db.setProjectPinned(user.id, record.id, pinned);
            deps.hub.broadcastProjects();
            return json(res, 200, { pinned });
          }

          // 项目静音（per-user，与 /pin 同形）。挡项目级广播推送；@ 我不受影响。
          if (sub === "/notify" && req.method === "PATCH") {
            const body = await readJson(req);
            memberNow(); // 2026-10-30 自节点 review#5 / #7 · 读完体再认一次人 + 项目仍可见：票被收 / 人被删 ⇒ 401，被移出 ⇒ 404，不写
            const muted = body?.muted === true;
            deps.db.setProjectMuted(user.id, record.id, muted);
            deps.hub.broadcastProjects();
            return json(res, 200, { muted });
          }

          if (sub === "/messages" && req.method === "GET") {
            const tRoute = Date.now(); // T217 · pre 段终点（进入路由）；db 从处理器进入 timing.t0 起算（见 sendMessagesPage）
            const before = url.searchParams.get("before");
            const rawLimit = Number(url.searchParams.get("limit") ?? 60);
            const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 60;
            // 多标签页（audit#1 major）：room 给了就按页收窄——按页渲染的客户端必须按页翻，
            // 否则稀疏页的更早历史被全局游标/别页流量埋掉。不带 = 全局（老客户端语义不变）
            const room = url.searchParams.get("room") || undefined;
            // New Chat 截点之前的消息不出视图（分页翻到截点即"到底"）
            const cut = deps.db.chatCutOf(record.id);
            const list = (before ? deps.db.messagesBefore(record.id, before, limit, room) : deps.db.messagesTail(record.id, limit, room)).filter(
              (m) => m.room === TASK_ROOM || m.createdAt >= cut, // 任务房不受 New Chat 截点约束（2026-10-25 Ethan：Logs 是 72 小时的任务产出）
            );
            return sendMessagesPage(res, timing, deps.db.attachAuthorAvatars(list), { tRoute, room, paged: !!before });
          }
          // 已归档的队列条目按页取：瘦形状（`queue=slim`）的快照与 queue 帧只带未归档的条目和已归档的条数（queue-wire.ts）
          if (sub === "/queue/archived" && req.method === "GET") {
            const query = parseArchivedPageQuery(url.searchParams);
            if (!query) return json(res, 400, { code: "bad_request", message: "type must be bug or feature" });
            return json(res, 200, archivedQueuePage(deps.db.listQueue(record.id), query.type, query.offset, query.limit));
          }
          // 2026-09-21 · 「翻译」按钮的按需翻译（chat 消息 / ask 卡 / Issue 卡）：目标语言 = 请求者本人的 Output Lang，
          // 由服务端按身份定。一次点击一个请求（一张 10 问的 ask 卡就有 60+ 条字串）；条数 / 总字符双闸只防拿它当通用翻译口。
          if (sub === "/translate" && req.method === "POST") {
            const body = await readJson(req);
            memberNow(); // 2026-10-30 自节点 review#5 / #7 · 读完体再认一次人 + 项目仍可见：票被收 / 人被删 ⇒ 401，被移出 ⇒ 404，不写
            const texts = Array.isArray(body?.["texts"]) ? (body["texts"] as unknown[]) : null;
            if (!texts || texts.length === 0 || texts.length > TRANSLATE_MAX_TEXTS || texts.some((v) => typeof v !== "string")) {
              return json(res, 400, { code: "bad_request", message: `texts must be 1-${TRANSLATE_MAX_TEXTS} strings` });
            }
            const chars = (texts as string[]).reduce((n, v) => n + v.length, 0);
            if (chars > TRANSLATE_MAX_CHARS) return json(res, 413, { code: "too_large", message: "Too much text to translate at once" });
            timing.slowFields = () => ({ texts: texts.length, chars });
            const out = await deps.hub.translateForReader(user.id, record.id, texts as string[]);
            // 2026-09-21 · 有块失败、且这一次一条译文都没拿到 ⇒ 如实报失败（按钮进「失败 · 可重试」态），
            // 不再 200 + 原文把失败装成「翻好了」。部分成功照旧 200（拿到的译文先显示，`failed` 带条数）。
            // **503 不是 502**：Space 前面是 Cloudflare，源站的 502/504 会被换成它自己的 HTML 页（code 过不了这一跳），
            // 而 502 在 relay 那层已经是「租户机不在线」的意思。与语音路由的 503 `no_key` 同一个口径。
            timing.slowFields = () => ({ texts: texts.length, chars, failed: out.failed });
            if (out.failed > 0 && out.texts.every((t, i) => t === texts[i])) {
              return json(res, 503, { code: "translate_failed", message: "Translation is unavailable right now" });
            }
            return json(res, 200, out);
          }
          if (sub === "/uploads" && req.method === "POST") {
            return await handleUpload(deps, record.id, req, res, url.searchParams.get("name") ?? "file.bin", timing, () => void memberNow()); // review#8 · 收完流、定稿之前再认人 + 项目可见
          }
          // 2026-09-09 · 口述转写（与 staff 房同一条 handler；项目房的长按录音同样只落输入框）
          if (sub === "/voice/dictate" && req.method === "POST") {
            return await handleDictate(deps, req, res, { id: user.id, email: user.email }, timing, false, () => void memberNow()); // review#11 · 收完音频再认人 + 项目可见
          }
          if (sub === "/voice/dictate/prepare" && req.method === "POST") return await handleDictationPrepare(deps, req, res, user);
          if (sub === "/voice/dictate/take" && req.method === "POST") return await handleDictate(deps, req, res, user, timing, true, () => void memberNow());
          // 2026-09-08 · 分片上传（Cloudflare 单请求体 100MB 上限；见 handleChunkedUpload）
          if (sub.startsWith("/uploads/") && req.method === "POST") {
            return await handleChunkedUpload(sub.slice("/uploads/".length), req, res, url, { ...projectChunkScope(deps, record.id, user.id), recheck: () => void memberNow() }, timing);
          }
          // ── git 改动视图（只读）────────────────────────────────
          // 每请求耗时日志：排查「点 DIFF 慢」到底是服务端处理慢还是链路慢
          // （finish = 响应写完 socket；ms 大 → 服务端/git 慢，ms 小但用户仍等 → 传输/浏览器侧）
          // B27 · 慢/降级行的归因载荷：/git/status 的 handler 把 view 里的 segMs/degraded 搁到
          // 这里，finish 监听器只在「慢或降级」时带进日志行（快行不背噪音，rubric R3④）
          let gitViewMeta: { degraded?: string[]; segMs?: Record<string, number>; segConc?: Record<string, number> } | undefined;
          if (sub.startsWith("/git/") && req.method === "GET") {
            // T194 · git view 的 ms 埋点**并进统一出口**：这里不再自己起 finish 监听器、也不再
            // 自己判"慢不慢、要不要打" —— 只交出这条请求的行名 / 级别 / 附加字段，由
            // `emitHttpTiming` 出**唯一**那一行。于是一条慢的 git 请求只出一行，不是新旧各一条；
            // `status` / `ms` / 归一化 `path` / `method` / `projectId` 由统一出口供给，这里不重复。
            // 注意 `GIT_SLOW_MS` 与**出行阈值是两件事**：它只决定慢/降级行带不带 B27 的归因载荷
            // （segMs / degraded / host），不决定这一行打不打。
            timing.detail = ({ ms, status }) => {
              const slow = ms >= GIT_SLOW_MS || (gitViewMeta?.degraded?.length ?? 0) > 0;
              return {
                name: "git view",
                // T61 · git view 是 out 里最吵的一条（8/8 巡检 31%）。**成功（2xx）且快（<1s）降
                // debug**；**慢行（≥1s）或非 2xx 仍 info**——它们分别是"服务端/git 慢"和"出错了"
                // 的信号，一条不许采样掉，ms 字段照旧带。判据是「2xx **且** 快」两条同时成立才降：
                // 只看 status 的弱版本会把慢的成功行也藏掉（慢正是要盯的），只看 ms 的会把快的 500 藏掉。
                // 决策与 payload 的 ms 是**同一个入参**（出口一次求值后同时喂给两边），
                // 结构上就没有"决策喂 0、payload 喂真值"的拆分余地。
                level: gitViewLogLevel(status, ms),
                fields: {
                    project: record.id,
                    sub,
                    q: url.search.slice(0, 200) || undefined,
                    // `getHeader()` 读不到 `writeHead()` 传进去的头 —— 这个字段此前 **393/393 恒为 0**。
                    // 现在 `json()` 改走 `setHeader()`，它才真的有值。
                    bytes: Number(res.getHeader("content-length")) || 0,
                    // B27 · 发起方：**每一行都带**（不是慢行才带——「17 组同秒双发是谁发的」此前
                    // 从日志答不出来，正是这一格的缺席）；grade#2 起 REST 也带端别两列（可得时）——
                    // 同一用户 web + iOS 同拍各发一条的场景靠 user 一列分不出端；
                    // 慢/降级行额外带各段耗时与降级原因
                    user: user.name,
                    ...(typeof req.headers["x-genkiai-platform"] === "string" ? { platform: req.headers["x-genkiai-platform"] } : {}),
                    ...(typeof req.headers["x-genkiai-client"] === "string" ? { client: String(req.headers["x-genkiai-client"]).slice(0, 40) } : {}),
                    ...(slow && gitViewMeta
                      ? {
                          slow: {
                            ...(gitViewMeta.degraded?.length ? { degraded: gitViewMeta.degraded } : {}),
                            segMs: gitViewMeta.segMs,
                            // T173 · 慢行光有"哪一段慢"不够 —— 同仓同命令壳里 50ms、生产 14000ms
                            // （实测），差别只可能在**现场**。补：各段起跑时在途的 git 子进程数、
                            // 此刻在途数、系统负载与空闲内存。下次再慢，一眼能分清是仓库还是机器。
                            ...(gitViewMeta.segConc ? { segConc: gitViewMeta.segConc } : {}),
                            host: {
                              gitInFlight: gitInFlight(),
                              load1: Math.round(loadavg()[0]! * 100) / 100,
                              freeMb: Math.round(freemem() / (1024 * 1024)),
                            },
                          },
                        }
                      : {}),
                },
              };
            };
          }
          if (sub === "/git/status" && req.method === "GET") {
            // T173 · review#1 · **先挂再 await**（与下面 /git/diff、/git/log 同一约定）——
            // 此前这一行在 await **之后**，于是核心段超时抛 504 时 `gitViewMeta` 还是 undefined，
            // 慢行一段都不带。而 504 正是本条最该被归因的那种慢。
            const view = await gitStatusView(
              { projectId: record.id },
              record.path,
              url.searchParams.get("worktree") ?? undefined,
              (t) => {
                gitViewMeta = { segMs: t.segMs, segConc: t.segConc };
              },
            );
            gitViewMeta = { degraded: view.degraded, segMs: view.segMs, segConc: view.segConc };
            return json(res, 200, view);
          }
          if (sub === "/git/diff" && req.method === "GET") {
            const file = url.searchParams.get("file") ?? "";
            if (!file) return json(res, 400, { code: "bad_request", message: "Missing file parameter" });
            const segMs: Record<string, number> = {};
            gitViewMeta = { segMs }; // 先挂再 await：超时抛 504 时 finally 已把段耗时写进 sink，慢因不丢
            const diff = await gitFileDiff({ projectId: record.id }, record.path, file, url.searchParams.get("worktree") ?? undefined, segMs);
            return json(res, 200, { diff });
          }
          if (sub === "/git/log" && req.method === "GET") {
            const segMs: Record<string, number> = {};
            gitViewMeta = { segMs }; // 先挂再 await（同上：504 路径慢因不丢）
            const commits = await gitLog(
              { projectId: record.id },
              record.path,
              url.searchParams.get("worktree") ?? undefined,
              Number(url.searchParams.get("limit") ?? 30),
              url.searchParams.get("ref") ?? undefined,
              segMs,
            );
            return json(res, 200, { commits });
          }
          if (sub === "/git/branches" && req.method === "GET") {
            const segMs: Record<string, number> = {};
            gitViewMeta = { segMs }; // 先挂再 await（同上）
            const branches = await gitBranches({ projectId: record.id }, record.path, url.searchParams.get("worktree") ?? undefined, segMs);
            return json(res, 200, branches);
          }
          // ── 项目级会话设置（Design / Dev / Review 的模型与 Effort、子代理下限；Chat 两格休眠）────────────
          if (sub === "/settings" && req.method === "GET") {
            const stored = deps.db.getProjectMeta(record.id);
            const m = { ...stored, ...normalizeStoredProjectSettings(stored, deps.cfg) };
            // 选择器的名单 = 可选目录；项目已存的、这台机器跑不了的 model 照旧回在设置值里（客户端显示原 id，可换成可选的）
            return json(res, 200, { ...projectDefaults(deps.cfg), ...m, modelCatalog: selectableCatalog(), reviewProviders: reviewProviders() });
          }
          // 2026-09-29 · 项目设置弹窗的会话上下文行：别的项目不是活跃房、收不到 ctx 帧，开设置时按需拉（可见性闸在上面已过）
          if (sub === "/context" && req.method === "GET") {
            return json(res, 200, deps.hub.projectContextOf(record));
          }
          if (sub === "/settings" && req.method === "PATCH") {
            requireOwner(user);
            const body = await readJson(req);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            const before = deps.db.getProjectMeta(record.id);
            const parsed = parseProjectSettings(body, deps.cfg, before);
            if (parsed.error) return json(res, 400, { code: parsed.error, message: "Model or effort is not allowed" });
            const next = parsed.settings;
            deps.db.setProjectSettings(record.id, next.model, next.effort, next.chatModel, next.designModel, next);
            if (settingsChangeScope(before, next) === "engine") deps.sessions.applySettingsChange(record, describeSettingsChange(before, next, deps.cfg));
            return json(res, 200, next);
          }

          if (sub === "/git/checkout" && req.method === "POST") {
            requireOwner(user); // 真切分支影响全项目，仅终极管理员
            const branch = String((await readJson(req))?.branch ?? "").trim();
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            if (!branch) return json(res, 400, { code: "bad_request", message: "Missing branch" });
            return json(res, 200, await gitCheckout({ projectId: record.id }, record.path, branch));
          }
          if (sub === "/git/show" && req.method === "GET") {
            const hash = url.searchParams.get("hash") ?? "";
            if (!hash) return json(res, 400, { code: "bad_request", message: "Missing hash parameter" });
            const segMs: Record<string, number> = {};
            gitViewMeta = { segMs }; // 先挂再 await（同上）
            const diff = await gitCommitPatch({ projectId: record.id }, record.path, hash, url.searchParams.get("worktree") ?? undefined, segMs);
            return json(res, 200, { diff });
          }
          // ── git 工作区操作（Diff 面板：ignore / discard）──────────
          if (sub === "/git/ignore" && req.method === "POST") {
            requireOwner(user); // 改 .gitignore 影响全队的 Diff/审查视野，与其余 git 变更端点同门
            const body = await readJson(req);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            const scope = String(body?.scope ?? "").trim();
            const kind = body?.kind === "dir" ? "dir" : "file";
            if (!scope) return json(res, 400, { code: "bad_request", message: "Missing scope" });
            const r = await gitIgnoreAdd({ projectId: record.id }, record.path, typeof body?.worktree === "string" ? body.worktree : undefined, scope, kind);
            return r.ok ? json(res, 200, { ok: true }) : json(res, 400, { code: "bad_scope", message: r.message ?? "Invalid scope" });
          }
          if (sub === "/git/discard" && req.method === "POST") {
            requireOwner(user); // 丢弃工作区改动是破坏性动作，与真切分支同级：仅终极管理员
            // 引擎互斥（与 /review 同规）：引擎轮进行中 reset/clean 会把半写文件从会话脚下抽走
            if (deps.orchestrator.isActive(record.id) || deps.sessions.turnStateOf(record.id).activity !== "idle") {
              return json(res, 409, { code: "engine_busy", message: "The engine is working — discard after the current turn finishes" });
            }
            const body = await readJson(req);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            // 2026-10-30 自节点 review#9 · 读体的空当里引擎开了轮 ⇒ 同样 409（判与 git 动作之间仍没有锁：引擎起轮与 reset/clean 的串行化是现网老账，见 carry-over）
            if (deps.orchestrator.isActive(record.id) || deps.sessions.turnStateOf(record.id).activity !== "idle") {
              return json(res, 409, { code: "engine_busy", message: "The engine is working — discard after the current turn finishes" });
            }
            const file = String(body?.file ?? "").trim();
            if (!file) return json(res, 400, { code: "bad_request", message: "Missing file" });
            const r = await gitDiscardFile({ projectId: record.id }, record.path, typeof body?.worktree === "string" ? body.worktree : undefined, file);
            return r.ok ? json(res, 200, { ok: true }) : json(res, 400, { code: "bad_file", message: r.message ?? "Cannot discard this file" });
          }
          if (sub === "/git/discard-all" && req.method === "POST") {
            requireOwner(user);
            if (deps.orchestrator.isActive(record.id) || deps.sessions.turnStateOf(record.id).activity !== "idle") {
              return json(res, 409, { code: "engine_busy", message: "The engine is working — discard after the current turn finishes" });
            }
            const body = await readJson(req);
            requireOwnerNow(deps, req, user); // 2026-10-30 自节点 review#3 · 读体的空当里被降级 / 票被收 ⇒ 不写
            if (deps.orchestrator.isActive(record.id) || deps.sessions.turnStateOf(record.id).activity !== "idle") { // review#9 · 读体的空当里引擎开了轮 ⇒ 409
              return json(res, 409, { code: "engine_busy", message: "The engine is working — discard after the current turn finishes" });
            }
            const r = await gitDiscardAll({ projectId: record.id }, record.path, typeof body?.worktree === "string" ? body.worktree : undefined);
            return r.ok ? json(res, 200, { ok: true }) : json(res, 400, { code: "bad_repo", message: r.message ?? "Cannot discard changes" });
          }
          // ── Diff 面板 Review 按钮：直通引擎的单次评审轮 ─────────────
          if (sub === "/review" && req.method === "POST") {
            // 引擎全局锁着（开机 / 重连对账没做完、接入端在更新；底层 runExclusive 也会拒，这里给友好回执、带原因）
            if (deps.sessions.isEngineLocked()) {
              return json(res, 409, { code: "sweep_incomplete", message: engineLockedUserText(deps.sessions.engineLockReason()) });
            }
            // 引擎单飞：Auto-Run / 进行中的轮先收尾（排队会让按钮行为不可预期）
            if (deps.orchestrator.isActive(record.id) || deps.sessions.turnStateOf(record.id).activity !== "idle") {
              return json(res, 409, { code: "engine_busy", message: "The engine is busy — try again after the current turn finishes" });
            }
            // worktree 读区一致：Diff 面板按所选 worktree 判定按钮可用，review 必须读同一棵树。
            // 显式携带的 worktree 已失效（状态加载后被删）→ 400，绝不静默回落主树审错对象；
            // 只读 git/status 的回落行为保持不变。
            const rvBody = await readJson(req);
            memberNow(); // 2026-10-30 自节点 review#5 / #7 · 读完体再认一次人 + 项目仍可见：票被收 / 人被删 ⇒ 401，被移出 ⇒ 404，不写
            const requestedWt = typeof rvBody?.worktree === "string" ? rvBody.worktree : undefined;
            const { wt: reviewWt } = await resolveWorktree({ projectId: record.id }, record.path, requestedWt);
            if (requestedWt !== undefined && reviewWt !== requestedWt) {
              return json(res, 400, { code: "stale_worktree", message: "The selected worktree no longer exists — refresh the Diff panel and try again" });
            }
            // 3-3 · worktree 在 Studio 视角里比（resolveWorktree 回的都是 Studio 视角的路径）；写进提示词的是引擎在工作机上要 cd 进去的那一个（机器路径）
            const reviewWtOnMachine = reviewWt !== record.path ? seatMachinePaths({ projectId: record.id }, { cwd: reviewWt }).cwd : undefined;
            const prompt = `${buildManualReviewPrompt(user.name, reviewWtOnMachine)}${submitterDirective({ name: user.name, lang: user.lang })}\n\n${requesterClockLine(user)}`;
            // AUDIT 3de86202 #1 · 切换期准入闸：上面两个 await 之间闸可能已关（自更新进快照 / 切换 / 重启）—— 起了轮也只会被重启砍掉。
            // 判在起轮前一句（无 await），与 engine_busy 同形回 409；底层 runExclusive 同判兜底。
            if (deps.sessions.hostDraining()) {
              return json(res, 409, { code: "host_updating", message: "This Space is switching to a new release and will restart in a moment — try again once it is back" });
            }
            memberNow(); // 2026-10-30 自节点 review#8 · 解析 worktree 的 await 之后、起轮之前再认一次人 + 项目可见：空当里被移出 / 票被收 ⇒ 不起 review
            // 收尾推送（2026-09-18 Ethan「结束了也没通知」；push-policy ⑨）：这一轮是**点按钮的人发起的**，与聊天 @ 一样
            // 「回答完毕」要推给发起者（notifyAskers 收窄；离队 / 认不出回全员；静音不推）。产出落任务面 Logs，
            // 推送点开项目聊天（任务钮就在顶栏）。Stop / 关停 / 切换期（InterruptedError 族）不推——那是人自己按的。
            const reviewStartedAt = Date.now();
            const reviewNote = (body: string): void => {
              deps.notifier?.notifyAskers([user.id], record.id, { body, tab: "chat" });
            };
            void deps.sessions.runExclusive(record, prompt).then(
              (text) => {
                const digest = stripProtocolMarkers(text).replace(PLAN_CONTINUE_RE, "").replace(/\s+/g, " ").trim().slice(0, 140);
                reviewNote(digest ? `Review finished · ${digest}` : "Review finished — see Task logs");
                rlog.info("manual review finished", { project: record.id, by: user.id, ms: Date.now() - reviewStartedAt, notified: !!deps.notifier });
              },
              (err: unknown) => {
                // runTurn 失败路径已落系统消息，这里只防未处理拒绝 + 把「没跑完」也告诉发起者
                const message = err instanceof Error ? err.message : String(err);
                const interrupted = err instanceof InterruptedError;
                if (!interrupted) reviewNote("Review turn failed — see Task logs");
                rlog.warn("manual review turn failed", { project: record.id, by: user.id, err: message, interrupted, notified: !interrupted && !!deps.notifier });
              },
            );
            return json(res, 200, { queued: true });
          }
          if (sub === "/code/tree" && req.method === "GET") {
            try {
              return json(res, 200, await projectCodeTree(record.path, { projectId: record.id }));
            } catch {
              return json(res, 503, { code: "code_unavailable", message: "Couldn't read project files — retry" });
            }
          }
          const doc = sub.match(/^\/doc\/([^/]+)$/);
          if (doc && req.method === "GET") {
            const name = decodeURIComponent(doc[1]!);
            if (!DOC_WHITELIST.has(name)) return json(res, 403, { code: "forbidden", message: "Only project status documents are exposed" });
            // T157 (6b) · 名字白名单挡得住 `../`，挡不住项目里一个叫 README.md 的 symlink 指向 root 外 ——
            // 与 /file、/attachment 同一条 realpath 包含校验；不在 root 内按"没有"处理（空文档）。
            // 解析后的真实路径还要过 /file 那条密钥判据（`readPathDenied`）：README.md 做成 symlink 指向项目里的 .env 也按"没有"处理
            let content = "";
            try {
              const f = await resolveInsideRoot(record.path, name);
              if (readPathDenied(record.path, f.rootReal, f.lexical, f.real)) throw new Error("control-plane path");
              // 2026-09-24 uid 隔离：项目文档在单元 0700 的树里 ⇒ 经项目单元的助手读（开关关着 = 平台直读，同今天）；只读批过身份的那一份（S1·TOCTOU）
              content = await readApprovedText(unitFsFor(record.path), f);
            } catch {
              content = "";
            }
            return json(res, 200, { name, content });
          }
          // Code 浏览与历史 AI 文件卡共用的只读出口。新 AI 出站仍复制进 uploads 后走 /attachment。
          if (sub === "/file" && req.method === "GET") {
            const rel = url.searchParams.get("path") ?? "";
            let real = "";
            let size = 0;
            let ident: UnitFileIdent;
            try {
              // T157 (6b) · 共用的 realpath root 包含校验。两类调用方（Code 浏览、历史 AI 文件卡）给的都是相对项目 root 的路径（文件卡从 c3d800c6
              // 起就存 relative(rootReal, real)）；绝对路径与别的出口一样当场拒（2-4 / 2-5 review，威胁模型 S1）。
              const f = await resolveInsideRoot(record.path, rel);
              // R8-D1 / T299 · 密钥文件名（任何项目：KEYS.md、.env*、私钥、.git …）与控制面路径（Studio 数据目录、主项目的平台目录 / 会话库）按「没有这个文件」处理。
              // 请求的名字与真实路径都判：`.env` 做成 symlink 指向普通名字的文件也拒
              if (readPathDenied(record.path, f.rootReal, f.lexical, f.real)) throw new Error("control-plane path");
              real = f.real;
              size = f.size;
              ident = f.ident;
            } catch {
              return json(res, 404, { code: "no_file", message: "File not found" });
            }
            const viewType = ATTACHMENT_VIEW_TYPES[extname(real).toLowerCase()];
            res.writeHead(200, {
              "content-type": viewType ?? "application/octet-stream",
              "content-length": size,
              "x-content-type-options": "nosniff",
              "content-disposition": `${viewType ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(basename(real))}`,
              "cache-control": "private, no-store",
            });
            // 2026-09-24 uid 隔离：以项目单元的身份流式读（real 已验在 record.path 内）；按批准时的身份核对（S1·TOCTOU，fs-contain.ts）
            sendStream(res, unitFsFor(record.path).readStream(real, ident));
            return;
          }
          // 入站与 AI 出站附件取回（uploads 区专属；realpath 包含校验与 ws-hub sanitizeAttachments 同一条线）。
          if (sub === "/attachment" && req.method === "GET") {
            return serveUploadedAttachment(deps, record.id, url, res, timing);
          }
          // T351 · HTML 面板的一个版本（文本；客户端放进隔离的容器）
          if (sub.startsWith("/panel/") && req.method === "GET") {
            const [panelId = "", panelVersion = "", extra] = sub.slice("/panel/".length).split("/");
            if (!deps.panels || extra !== undefined) return json(res, 404, { code: "panel_not_found", message: "No such panel page." });
            return await handlePanelPage(deps.panels, res, record.id, panelId, panelVersion);
          }
          // ── 一台远程主机的急停（Remote Instance 主机页签 / All 卡片的「Emergency stop」，2026-10-12 Ethan：按主机分开，只停这一台的任务，AI 照跑）；
          //    看得到项目的成员都能按（停比起安全） ──
          if (sub === "/emergency-stop" && req.method === "POST") {
            const hostId = (await readJson(req))?.["hostId"];
            memberNow(); // 2026-10-30 自节点 review#5 / #7 · 读完体再认一次人 + 项目仍可见：票被收 / 人被删 ⇒ 401，被移出 ⇒ 404，不写
            if (typeof hostId !== "string" || !hostId) return json(res, 400, { code: "host_required", message: "Emergency stop is per host: send {hostId}" });
            try {
              const r = deps.hub.emergencyStop(record.id, { id: user.id, name: user.name }, hostId);
              return r ? json(res, 200, r) : json(res, 404, { code: "no_host", message: "Remote Instance is not available on this Studio" });
            } catch (err) {
              if (err instanceof RemoteAssistError) return json(res, err.status, { code: err.code, message: err.message });
              throw err;
            }
          }
          // ── 预览能力（fs 实时检测：项目有没有 web / iOS 应用可预览） ──
          if (sub === "/preview-caps" && req.method === "GET") {
            const [web, ios] = await Promise.all([detectWebApp(record.path), hasIosApp(record.path)]);
            // 主项目仓根探到的不是可预览的 web 应用（web_preview 在 manager 入口就拒）⇒ 与之同口径报 false
            // remote：远程协助要这台 Studio 的公网 https 地址 + 门户下载根都在（remoteAssistUrlsOf）；缺一 ⇒ 地球菜单不显示 Remote Instance 一组
            return json(res, 200, { web: !!web && !record.isMain, ios, remote: !!deps.remoteAssist?.enabled() });
          }
          // 远程协助（成员：主机表 + 创建 / 换码；主人另有改名 / 收回 / 输出 / 停止 / 截屏 / 产物）
          if (sub.startsWith("/remote-assist/")) {
            if (!deps.remoteAssist) return json(res, 404, { code: "no_such_route", message: "Remote Instance is not available on this Studio" });
            const ownerAtAdmission = isSpaceAdmin(user, deps.cfg, deps.db);
            return await handleRemoteAssistProject(deps.remoteAssist, {
              req,
              res,
              url,
              sub: sub.slice("/remote-assist".length),
              projectId: record.id,
              user: { id: user.id, name: user.name },
              isOwner: ownerAtAdmission,
              // 2026-10-30 自节点 review#6 · 体在 manager 里读：读完再认一次人（票被收 / 人被删 ⇒ 401）、项目仍看得见（被移出 ⇒ 404）、
              // 握手时是主人的现在还得是（被降级 ⇒ 403；主人身份进了 ctx.isOwner，这里一刀切比把 isOwner 改成函数穿过 manager 小）
              readBody: async () => {
                const body = await readJson(req);
                const now = memberNow();
                if (ownerAtAdmission && !isSpaceAdmin(now, deps.cfg, deps.db)) throw new AuthError(403, "Only the Space owner can perform this action");
                return body;
              },
            });
          }
          // ── 设备预览（iOS 模拟器会话；状态经 devicePreview 帧/快照广播） ──
          if (sub === "/device-preview/start" && req.method === "POST") {
            try {
              // T90 · 这条在认证路由里，触发方是真人 —— 身份从入口线下来。
              return json(res, 200, await deps.devicePreview.ensure(record.id, { source: "user", user: user.name, connId: user.id, via: "http:device-preview/start" }));
            } catch (err) {
              if (err instanceof DeviceError) {
                // T176 家族清扫（同上；501 也是 5xx，一样会被 CF 换体）。
                const status = err.code === "ios_no_app" ? 404 : 409;
                return json(res, status, { code: err.code, message: err.message });
              }
              throw err;
            }
          }
          if (sub === "/device-preview/stop" && req.method === "POST") {
            await deps.devicePreview.stop(record.id, "stop");
            return json(res, 200, {});
          }
          if (sub === "/device-preview/reset" && req.method === "POST") {
            await deps.devicePreview.reset(record.id);
            return json(res, 200, {});
          }
          if (sub === "/web-preview/start" && req.method === "POST") {
            try {
              // T295 · 认证路由里，触发方是真人（同 device-preview/start）
              timing.slowFields = () => ({ stages: deps.webPreview.startStagesOf(record.id, timing.t0) ?? {} }); // T312 ② · 同 /internal/web-preview/ensure
              return json(res, 200, await deps.webPreview.ensure(record.id, { source: "user", user: user.name, connId: user.id, via: "http:web-preview/start" }));
            } catch (err) {
              if (err instanceof DeviceError) {
                // T176 家族清扫（同上；501 也是 5xx，一样会被 CF 换体）。
                const status = err.code === "web_no_app" ? 404 : 409;
                return json(res, status, { code: err.code, message: err.message });
              }
              throw err;
            }
          }
          if (sub === "/web-preview/stop" && req.method === "POST") {
            return json(res, 200, await deps.webPreview.stop(record.id, { source: "user", user: user.name, connId: user.id, via: "http:web-preview/stop" })); // `{ pending }`：闸这一趟没关成（链路不在）⇒ 链路一上来补关
          }
          // Reset access（2026-10-23；公网模式即 3-4 / E13 ③ 的换 token）：换掉项目的预览凭证，旧链接 / 旧 cookie 立刻失效，新会话随会话帧广播
          if (sub === "/web-preview/rotate" && req.method === "POST") {
            try {
              return json(res, 200, { session: await deps.webPreview.rotateLink(record.id, { source: "user", user: user.name, connId: user.id, via: "http:web-preview/rotate" }) });
            } catch (err) {
              if (err instanceof DeviceError) return json(res, err.code === "web_no_app" ? 404 : 409, { code: err.code, message: err.message });
              throw err;
            }
          }
          if (sub === "/device-preview/input" && req.method === "POST") {
            const body = (await readJson(req)) as { kind?: unknown; value?: unknown } | null;
            memberNow(); // 2026-10-30 自节点 review#7 · 读完体再认一次人 + 项目仍可见
            const kind = body?.kind;
            const value = typeof body?.value === "string" ? body.value : "";
            if (!isDeviceInputAllowed(kind, value)) {
              return json(res, 400, { code: "bad_request", message: "Unsupported device input" });
            }
            try {
              await deps.devicePreview.sendInput(record.id, kind, value);
              return json(res, 200, {});
            } catch (err) {
              // T176 家族清扫（同上）。
              if (err instanceof DeviceError) return json(res, 409, { code: err.code, message: err.message });
              throw err;
            }
          }
        }
        return json(res, 404, { code: "not_found", message: `No such endpoint: ${path}` });
      }

      // ── 静态托管 web/dist（SPA 兜底 index.html） ─────────────────────
      return serveStatic(deps.cfg.webDistDir, path, res);
    } catch (err) {
      // 2026-10-30 自节点 review#4 · scrypt 并发满了（登录 / 改密口，auth.ts SCRYPT_MAX_IN_FLIGHT）：429 busy + retry-after，客户端稍后重试
      if (err instanceof AuthError && err.status === 429 && err.message === AUTH_BUSY_MESSAGE) return busyReply(res, err);
      if (err instanceof AuthError) return json(res, err.status, { code: "auth", message: err.message });
      if (err instanceof UnsupportedBodyError) return json(res, 415, { code: "unsupported_media_type", message: err.message });
      if (err instanceof PayloadTooLargeError) return json(res, 413, { code: "payload_too_large", message: err.message });
      // 路径段里的坏百分号（`decodeURIComponent` 抛 URIError）是客户端的错：400，不是 500 `internal`。入口兜底只接得住 `handle` 的 try 之前那几步；
      // 登录之后才走到的 decode（library slug、team / domain / invite id）落在这里。
      if (err instanceof URIError) {
        rlog.warn("request rejected: malformed path segment", { path, err: err.message });
        return json(res, 400, { code: "bad_request", message: "Malformed request" });
      }
      const msg = err instanceof Error ? err.message : String(err);
      // **超时与真失败必须分得开**（B12 判据 3）：判据只能是 `killed`——
      // Node 超时错误的 message 里**没有 `timeout` 这个词**、`exitCode` 恒为 `null`，
      // 靠字符串匹配或 exit code 去认，对线上那 20 次失败一次都认不出来。
      // **三态，不是两态**（grade #1 / R3 反例）：此前 git 非 0 退出与"服务端自己崩了"
      // 共用 `500 + code:internal` —— 对着一条 500 无法判断该去查 git 还是查网关代码。
      // 分类逻辑住在 `git-exec.ts`，冒烟能拿真错误直接验它的行为（判据 7）。
      const c = classifyHandlerError(err, path);
      rlog.error("request handler failed", c.fields);
      if (!res.headersSent) {
        // 504 只给超时；git 非 0 仍是 5xx（不是客户端的错），但 `code` 把它与 internal 分开。
        json(res, c.status, { code: c.code, message: msg, rid });
      } else res.end();
    }
  };
  // 入口兜底：`handle` 里 try 之前的那几步（`new URL(req.url)`、cookie 解析）抛出时，
  // 调用方是 `void handler(req, res)` —— 没人接的拒绝在 Node 默认配置下直接退出进程。请求行 `//`
  // 就能让 `new URL` 抛 ERR_INVALID_URL，而它不需要登录。这里接住：畸形请求回 400，其余回 500，进程照常服务。
  // 注意 `handle` 里每一处 `return await handleX(...)` 的 await 都不是多余的：try 块里 `return` 一个 promise 不会被同一个 catch 接住，
  // 那个处理器抛出的 415 / 413 / AuthError 会越过上面的映射直接落到这里 ⇒ 500 `internal`（2026-10-04 的 auto-input 415 就是这么变成 500 的）。
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await handle(req, res);
    } catch (err) {
      const malformed = err instanceof URIError || (err as { code?: string } | null)?.code === "ERR_INVALID_URL";
      log.warn("request rejected at entry", {
        malformed,
        method: req.method ?? null,
        url: redactUrlForLog(req.url ?? ""),
        err: err instanceof Error ? (malformed ? err.message : (err.stack ?? err.message)) : String(err),
      });
      try {
        if (res.headersSent) res.end();
        else if (malformed) json(res, 400, { code: "bad_request", message: "Malformed request" });
        else json(res, 500, { code: "internal", message: "Internal error" });
      } catch {
        res.destroy();
      }
    }
  };
}

/**
 * 预览反代首帧的 `?token=` 引导：原生 WebView / 系统浏览器带不了 Bearer 头，首帧把令牌放在查询串里，这里种成 cookie 再 302 到去掉 token 的同址
 * （之后的子资源走 cookie，令牌不留在被预览页的 URL 里）。调用方已经用这枚令牌过了鉴权与项目可见性。
 *
 * R8-C2 · 种的是**预览 cookie**（auth.ts `previewCookieHeader`）：另起名字，**从不碰会话 cookie**；只种在预览前缀（`scope`）下的首帧，
 * 认它也只在 /preview/ 下（auth.ts `previewCookieToken`）。
 * 从前种的是会话 cookie：浏览器里没有会话的人点开别人构造的带票链接，就被种上对方的会话，SPA 开机经 /api/session 把它当成
 * 活跃账号（登录 CSRF，输入的内容都落到对方账号）。浏览器里已有有效会话时 `authenticate` 先认会话票，预览 cookie 让位。
 */
function bootstrapPreviewToken(deps: Pick<HttpDeps, "auth">, res: ServerResponse, url: URL): void {
  const bootToken = url.searchParams.get("token") ?? "";
  const clean = new URL(url.href);
  clean.searchParams.delete("token");
  const scope = /^\/preview\/(?:web|device)\/[A-Za-z0-9._~%-]+\//.exec(url.pathname)?.[0] ?? null;
  const incoming = scope ? deps.auth.userByToken(bootToken) : null;
  res.writeHead(302, {
    ...(incoming && scope ? { "set-cookie": deps.auth.previewCookieHeader(bootToken) } : {}),
    location: clean.pathname + clean.search,
  });
  res.end();
}

/**
 * R8-C3 · Library / 共享域文件读出口的响应头：恒 octet-stream（展示语义全在客户端按扩展名走）+ 下载处置 + nosniff + 不缓存，
 * 与 /file、/attachment 同一套纪律 —— 别处一旦出现注入点，这两条也不能被当成同源脚本 / 样式的加载源，鉴权资源不进浏览器缓存。
 */
function folderFileHeaders(real: string, size: number): Record<string, string | number> {
  return {
    "content-type": "application/octet-stream",
    "content-length": size,
    "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(basename(real))}`,
    "cache-control": "private, no-store",
  };
}

/** 2026-10-30 自节点 review · 登录 / 改密口的 scrypt 并发满了：429 busy + retry-after（429 不 503：AuthError 只出 4xx，push-updates-preflight R2 登记表） */
function busyReply(res: ServerResponse, err: AuthError): void {
  res.setHeader("retry-after", "1");
  return json(res, 429, { code: "busy", message: err.message });
}

function requireOwner(user: { role: string }): void {
  if (user.role !== "owner") throw new AuthError(403, "Only admins can perform this action");
}

/**
 * 2026-10-30 自节点 review#3 · 写口读完请求体（及之后、动手之前的 await）再认一次人：握手时认的那份在读体的空当里可能已过时 ——
 * 人被删 / 这一发凭的票被收（登出 / 改密 / 重置）⇒ 401，否则回库里那一行（角色 / 成员资格以它为准）。判据同节点管理页（admin-api `sessionActorNow`）。
 * 桩 auth 没有验票口（userByToken）⇒ 冒烟的桩世界（库里常没有这个人）⇒ 按认人那份。
 */
function requestUserNow(deps: HttpDeps, req: IncomingMessage, user: User): User {
  if (typeof (deps.auth as Partial<Pick<AuthService, "userByToken">>).userByToken !== "function") return user;
  const now = sessionActorNow(deps, req, user.id);
  if (!now) throw new AuthError(401, "Please sign in first");
  return now;
}

/** 2026-10-30 自节点 review#7 · 只认票不回人的版本（委托处理器手里只有 user.id）：票被收 / 人被删 ⇒ 401。桩 auth 没有验票口 ⇒ 不判。 */
function requireSessionNow(deps: HttpDeps, req: IncomingMessage, userId: string): void {
  if (typeof (deps.auth as Partial<Pick<AuthService, "userByToken">>).userByToken !== "function") return;
  if (!sessionActorNow(deps, req, userId)) throw new AuthError(401, "Please sign in first");
}

/** 2026-10-30 自节点 review#3 · owner 写口的读体后闸：`requestUserNow` + 仍是 owner（被降级 ⇒ 403）。没有体的 owner 口照旧 `requireOwner`（判与写之间没有 await）。 */
function requireOwnerNow(deps: HttpDeps, req: IncomingMessage, user: User): User {
  const now = requestUserNow(deps, req, user);
  requireOwner(now);
  return now;
}

/**
 * 2026-10-30 自节点 · 密码登录限流的来源键。
 * 2026-10-30 自节点 review · 只有对端在 `STUDIO_TRUSTED_PROXIES`（cfg.trustedProxies，IP / CIDR）里才认 `x-forwarded-for`：从最右一跳往左，
 * 跳过同样受信的代理，第一个不受信的就是客户端（客户端自己塞的只会在左边，轮不到）。没配 ⇒ 一个都不认、一律取套接字对端 ——
 * 从前「对端是私网就认」，compose 网里任何一个容器（或同网段的机器）都能伪造这个头，每发换一个来源绕开每 IP 滑窗。
 */
export function clientIpOf(req: IncomingMessage, trustedProxies: readonly string[] | undefined): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? "?");
  const trusted = trustedProxyList(trustedProxies);
  if (!trusted || !ipTrusted(trusted, peer)) return peer;
  const xff = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(xff) ? xff.join(",") : (xff ?? "")).split(",").map((h) => normalizeIp(h.trim())).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    // 坏跳（不是 IP）：受信代理不会写出这种东西 ⇒ 不再往左信，按对端算
    if (!isIP(hop)) return peer;
    if (!ipTrusted(trusted, hop)) return hop;
  }
  return peer;
}

/** IPv4 映射形（`::ffff:10.0.0.1`）归成 IPv4，BlockList 按族判。 */
function normalizeIp(addr: string): string {
  const a = addr.toLowerCase();
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/.test(a) ? a.slice(7) : a;
}

function ipTrusted(list: BlockList, addr: string): boolean {
  const family = isIP(addr);
  return family !== 0 && list.check(addr, family === 6 ? "ipv6" : "ipv4");
}

/** cfg.trustedProxies → BlockList（按数组身份缓存；空 / 没配 ⇒ null）。条目已由 config.ts 校验过形状，这里坏的照样跳过。 */
const trustedProxyCache = new WeakMap<readonly string[], BlockList | null>();
function trustedProxyList(entries: readonly string[] | undefined): BlockList | null {
  if (!entries?.length) return null;
  const hit = trustedProxyCache.get(entries);
  if (hit !== undefined) return hit;
  const list = new BlockList();
  let n = 0;
  for (const raw of entries) {
    const [addr, bits] = raw.split("/");
    const ip = normalizeIp((addr ?? "").trim());
    const family = isIP(ip);
    if (!family) continue;
    const type = family === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) list.addAddress(ip, type);
    else {
      // 只认纯数字前缀：`Number("")` 是 0，`10.0.0.0/` 若照收就成了 /0 —— 信任全网
      const prefix = /^\d{1,3}$/.test(bits) ? Number(bits) : -1;
      if (prefix < 0 || prefix > (family === 6 ? 128 : 32)) continue;
      list.addSubnet(ip, prefix, type);
    }
    n += 1;
  }
  const out = n ? list : null;
  trustedProxyCache.set(entries, out);
  return out;
}

/** 2026-10-30 自节点 · 没配 publicUrl 时这一发的来源（邀请链接 / 重置链接的根，admin-api 也用）：scheme 认代理的 `x-forwarded-proto`，host 认 Host 头。 */
export function requestOriginOf(req: IncomingMessage): string {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase() === "https" ? "https" : "http";
  return `${proto}://${req.headers.host ?? "localhost"}`;
}

/** `/api/meta.portalUrl` 的 origin：真经 relay 进来的请求按这一发的 Host 推（T147），推不出才回静态配置；没有门户 ⇒ null。 */
function portalOriginFor(req: IncomingMessage, deps: Pick<HttpDeps, "auth" | "cfg">): string | null {
  // 2026-10-30 自节点 review#2 · 配置说没有门户（自节点 / STUDIO_PORTAL_URL=none）就是没有：经 relay 进来也不按 Host 推一个出来
  if (deps.cfg.portalUrl === null) return null;
  return (req.headers["x-forwarded-by"] === "genkiai-relay"
    ? relayBaseOriginFromHost(req.headers.host, deps.auth.relayCtx?.tenant, req.headers["x-forwarded-proto"])
    : null) ?? deps.cfg.portalUrl;
}

/** 2026-09-17 共享域成员 id 收口（与 PUT /api/teams/:id/projects 同口径）：只收字符串、去重、必须是**存在的项目**。
 *  主项目也收（2026-10-03 Ethan：Zion 上建域要能勾主项目）—— 它入域是单向的，见 domains/seat.ts 文件头。 */
/** codex review 2026-09-17 #1：域名（trim + 大小写折叠）是唯一键，POST 建域与 PATCH 改名同一处判；`excludeId` = 改名时排除自身。 */
function domainNameTaken(db: Pick<StudioDb, "listDomains">, name: string, excludeId?: string): boolean {
  const folded = name.trim().toLowerCase();
  return db.listDomains().some((d) => d.id !== excludeId && d.name.trim().toLowerCase() === folded);
}

function domainMemberIds(deps: Pick<HttpDeps, "registry">, raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || out.includes(item)) continue;
    const record = deps.registry.get(item);
    if (record) out.push(item);
  }
  return out;
}

/**
 * T157 (3) · 母舰的租户运维面**只对 GenkiAI 管理者本人开**（判据点名的是身份，不是角色）。
 * `owner` 是**这台 Studio 的管理员角色**——Zion 上多一个日常管理员就是多一个 owner，而"看全体租户
 * 的版本与负载 / 一键推更新"不该跟着角色走。所以判据是三条同时成立：这台机接了 relay 管理端、
 * 请求者是 owner、且他的邮箱**在**配置的管理员集合 `ownerEmails` 里（T203：主邮箱与别名同权；
 * 成员 trim + 小写后全等比对，绝不做域后缀/近似匹配）。
 * 集合为空 ⇒ 整面不可用（fail-closed）——宁可 Ethan 补一行配置，也不要在身份未知时放行。
 */
/** 2026-10-10 · `POST /api/admin/mail-cap` 与 `genkiai-mail cap` 共用的体校验：租户名 = relay 的租户目录形状（`zion` / 静态租户也得过，
 *  所以不用开户名那条 6–30 位的规则）；cap = 整数 0..200 或 null（撤销），字符串数字不收。 */
const MAIL_CAP_TENANT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAIL_CAP_MAX = 200;
function mailCapInput(body: Record<string, unknown> | null | undefined): { tenant: string; cap: number | null } | { error: string } {
  const tenant = typeof body?.["tenant"] === "string" ? body["tenant"] : "";
  if (!MAIL_CAP_TENANT_RE.test(tenant)) return { error: "tenant must be a Space name (lowercase letters, digits, hyphens)" };
  if (!body || !("cap" in body)) return { error: `cap must be an integer 0..${MAIL_CAP_MAX} or null` };
  const cap = body["cap"];
  if (cap === null) return { tenant, cap: null };
  if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 0 || cap > MAIL_CAP_MAX) return { error: `cap must be an integer 0..${MAIL_CAP_MAX} or null` };
  return { tenant, cap };
}

function isGenkiAIAdmin(user: { role: string; email?: string | null }, cfg: { ownerEmails: readonly string[] }): boolean {
  if (user.role !== "owner") return false;
  const got = user.email?.trim().toLowerCase();
  return !!got && cfg.ownerEmails.some((w) => w.trim().toLowerCase() === got);
}

/** T54：Claude 账号的对外视图（老 `/api/claude-account` 形状）。读的是账号文件本身（活跃账号的**权威**）。
 *  W6 起切号即时生效；2-8 起名单是接入端注册表的镜像（cli-credentials.ts），`effectiveConfigDir` = 镜像里活跃账号的目录（新起的席位由接入端按它定），与 `active` 恒同步；
 *  「还有几个席位在旧账号上」由 `staleSeats` 回答（活席位登记表），不再靠 active≠effective 推断。 */
function claudeAccountsMeta(viewerIsOwner: boolean): ClaudeAccountsMeta {
  const state = readClaudeAccounts();
  // `effectiveConfigDir` = 镜像里活跃账号的目录（新 spawn 会用的那个 —— 接入端按同一个活跃账号定）；切号后与 `active` 同步。
  const effectiveConfigDir = currentClaudeConfigDir();
  // 非 owner 的信息面 = 名单 + 活跃标记（T54 已定形态），但**待机账号的邮箱是 PII**：
  // T54 原话「其他成员只能看到当前活跃账号」，端出全部账号的 email 就越界了
  // （B21 review #1 major）。收口在服务端这一处 —— web/mobile 都吃 /api/meta，
  // 客户端 `email ?? label` 的回落让非 owner 看到的待机行自然退回 label。
  const accounts = viewerIsOwner
    ? state.accounts
    : state.accounts.map((a) => (a.configDir === effectiveConfigDir ? a : { ...a, email: null }));
  return { active: state.active, effectiveConfigDir, accounts, staleSeats: staleSeats("claude") };
}

/** 多账号注册表视图（claude + codex + gemini，含每账号 quota 缓存）。PII 规矩沿用 T54：
 *  非 owner 只看得到"正在用"那个账号的邮箱，待机账号一律回落 label。
 *  quota 只读缓存并触发一次后台刷新 —— /api/meta 绝不等真采集（codex 首采 20s+）。
 *  gemini 的额度来自接入端的 `agy usage`；快照里没有它的行 ⇒ `geminiAccountQuota` 只给登录状态。接入端不管它时这一段是空名单 + `unavailable`（两端据它把「添加」置灰）。 */
function cliAccountsMeta(viewerIsOwner: boolean): CliAccountsMeta {
  const claudeState = readClaudeAccounts();
  const codexState = readCodexAccounts();
  const geminiState = readGeminiAccounts();
  const geminiUnavailable = providerUnavailable("gemini");
  const quota = cachedAccountsQuota();
  void getAccountsQuota().catch(() => undefined);
  const effectiveClaude = currentClaudeConfigDir();
  const effectiveCodex = currentCodexHome();
  const effectiveGemini = currentGeminiDir();
  const mask = (email: string | null, inUse: boolean): string | null => (viewerIsOwner || inUse ? email : null);
  return {
    updatedAt: quota?.fetchedAt ?? 0,
    claude: {
      active: claudeState.active,
      effectiveDir: effectiveClaude,
      staleSeats: staleSeats("claude"),
      accounts: claudeState.accounts.map((a) => {
        const inUse = !!effectiveClaude && a.configDir === effectiveClaude;
        return {
          id: a.id,
          label: a.label,
          dir: a.configDir,
          exists: a.exists,
          email: mask(a.email, inUse),
          active: a.id === claudeState.active,
          inUse,
          // W6 · 令牌通道（setup-token）：有无 + 到期；原文绝不出 claude-account.ts
          hasToken: a.hasToken,
          tokenExpiresAt: a.tokenExpiresAt,
          quota: quota?.claude[a.id] ?? null,
          loginCommand: claudeLoginCommand(a),
          login: viewerIsOwner ? cliLoginViewOf("claude", a.id) : null,
        };
      }),
    },
    codex: {
      active: codexState.active,
      effectiveDir: effectiveCodex,
      staleSeats: staleSeats("codex"),
      accounts: codexState.accounts.map((a) => {
        const inUse = !!effectiveCodex && a.home === effectiveCodex;
        return {
          id: a.id,
          label: a.label,
          dir: a.home,
          exists: a.exists,
          email: mask(a.email, inUse),
          active: a.id === codexState.active,
          inUse,
          hasToken: false,
          tokenExpiresAt: null,
          quota: quota?.codex[a.id] ?? null,
          loginCommand: codexLoginCommand(a),
          login: viewerIsOwner ? cliLoginViewOf("codex", a.id) : null,
        };
      }),
    },
    gemini: {
      active: geminiState.active,
      effectiveDir: effectiveGemini,
      staleSeats: staleSeats("gemini"),
      accounts: geminiState.accounts.map((a) => {
        const inUse = !!effectiveGemini && a.dir === effectiveGemini;
        return {
          id: a.id,
          label: a.label,
          dir: a.dir,
          exists: a.exists,
          email: mask(a.email, inUse),
          active: a.id === geminiState.active,
          inUse,
          hasToken: false,
          tokenExpiresAt: null,
          quota: quota?.gemini[a.id] ?? geminiAccountQuota(a),
          // 登录与否的证据是接入端的 `loggedIn`（额度行可能没有，邮箱可能读不到、非 owner 还看不到）；只有 gemini 行带这一格
          signedIn: a.loggedIn,
          loginCommand: geminiLoginCommand(a),
          login: viewerIsOwner ? cliLoginViewOf("gemini", a.id) : null,
        };
      }),
      ...(geminiUnavailable ? { unavailable: geminiUnavailable } : {}),
    },
  };
}

type InternalQueueIdentity =
  | { ok: true; projectId: string; turnKey: string }
  | { ok: false; status: number; code: string; message: string };

function uniqueQueueIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const ids = value.filter((id): id is string => typeof id === "string" && id.length > 0);
  return ids.length === value.length && new Set(ids).size === ids.length ? ids : null;
}

/** 这枚 nonce 此刻那一轮的 Studio 轮号：本项目的、活着的（`beginTurn` 之后、`endTurn` 之前）、轮号非空的一轮；否则 null。
 *  破坏性队列确认（archive / delete）的开卡、签凭据与用凭据都只认它。 */
function activeQueueTurnIdOf(deps: HttpDeps, projectId: string, turnKey: string): string | null {
  if (!deps.chatTurns.isCurrentTurnKey(projectId, turnKey) || !deps.chatTurns.isTurnActive(turnKey)) return null;
  const turnId = deps.chatTurns.turnIdOf(turnKey);
  return turnId ? turnId : null;
}

function internalQueueIdentity(deps: HttpDeps, body: Record<string, unknown> | null): InternalQueueIdentity {
  const sessionKey = typeof body?.["sessionKey"] === "string" ? body["sessionKey"] : "";
  const projectId = sessionKey.startsWith("studio:") ? sessionKey.slice(7) : "";
  if (!projectId || !deps.registry.get(projectId)) return { ok: false, status: 400, code: "bad_session", message: "The chat session does not belong to a live project." };
  const turnKey = typeof body?.["turnKey"] === "string" ? body["turnKey"] : "";
  const admission = admitInternalQueue({
    engineTurnLive: deps.sessions.hasLiveEngineTurn(projectId),
    engineKeyOk: deps.sessions.isCurrentEngineKey(projectId, turnKey),
    chatTurnLive: deps.chatTurns.hasLiveTurn(projectId),
    chatKeyOk: deps.chatTurns.isCurrentTurnKey(projectId, turnKey),
  });
  if (!admission.ok) return { ok: false, status: admission.status, code: admission.code, message: admission.message };
  return { ok: true, projectId, turnKey };
}

/** 浏览器订阅的「站点」= 页面的 Origin（兜底 Host）。登记（顺手清其他站点）与状态查询共用这一个口径，
 *  取请求头而不是客户端自报。 */
function webPushSiteOf(req: IncomingMessage): string {
  const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  return /^https?:\/\/.+/.test(rawOrigin) ? rawOrigin : `host:${req.headers.host ?? "unknown"}`;
}

/** Context is a read-only capability of this project's active chat turn. A persistent
 * stream's nonce outlives individual turns, so identity alone is insufficient here. */
async function handleInternalChatContext(deps: HttpDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const identity = internalQueueIdentity(deps, body);
  if (!identity.ok) return json(res, identity.status, { code: identity.code, message: identity.message });
  if (!deps.chatTurns.isTurnActive(identity.turnKey)) {
    return json(res, 409, { code: "no_live_turn", message: "Context is available only while this project's chat turn is active." });
  }
  const query = body?.["query"];
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return json(res, 400, { code: "bad_query", message: "Context query must be an object." });
  }
  const result = deps.chatTurns.readContext(identity.turnKey, query as Record<string, unknown>);
  if (!result) return json(res, 409, { code: "context_unavailable", message: "This chat seat does not provide on-demand context." });
  return json(res, result.status, result.body);
}

/**
 * T227 · 「等人」与 longWait **绑在一起**：http.ts 里登记一张人答卡（ask / phase_gate / 队列确认卡）只能经这里 ——
 * 置位与登记是同一个表达式，新加一条等人的内部路由不可能再漏标。
 * 病灶：T207 只在 ask/gate 两个路由入口手工写 `timing.longWait = true`，队列确认卡后加的第三条长轮询复用了同一
 * `registerLocal` + `await local.answer` 却没人回分发清单补那一行 ⇒ 9929ms 的人工确认按 ms ≥ 1000 进了默认通道的
 * `http slow`（AUDIT `b0001efb`）。不等人的内部路由（queue/manage、owner-notify、staff/tool）不经这里，也就不豁免。
 */
function humanAsk<T>(timing: HttpTiming, register: () => T): T {
  timing.longWait = true;
  return register();
}

async function handleInternalQueueConfirm(
  deps: HttpDeps,
  confirmations: QueueConfirmationStore,
  req: IncomingMessage,
  res: ServerResponse,
  timing: HttpTiming,
  seat: SeatCaller | null,
): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const identity = internalQueueIdentity(deps, body);
  if (!identity.ok) return json(res, identity.status, { code: identity.code, message: identity.message });
  const action = body?.["action"];
  if (action !== "archive" && action !== "delete") {
    return json(res, 400, { code: "bad_request", message: "Only archive/delete require a confirmation card." });
  }
  const itemIds = uniqueQueueIds(body?.["itemIds"]);
  if (!itemIds) {
    return json(res, 400, { code: "bad_request", message: "itemIds must be a non-empty list of unique queue item ids." });
  }
  if (itemIds.length > MAX_ASK_QUESTIONS) {
    return json(res, 400, { code: "too_many_items", message: `One confirmation card holds at most ${MAX_ASK_QUESTIONS} queue items.` });
  }
  const items = itemIds.map((id) => deps.db.getQueueItem(id));
  if (items.some((item) => !item || item.projectId !== identity.projectId)) {
    return json(res, 404, { code: "no_item", message: "At least one queue item does not exist in this project; nothing was confirmed or changed." });
  }
  const ownedItems = items.filter((item): item is NonNullable<typeof item> => !!item);
  if (ownedItems.some((item) => item.status === "running")) {
    return json(res, 409, { code: "item_running", message: "Running tasks cannot be archived or deleted." });
  }

  const actionText = action === "archive" ? "归档" : "删除";
  // 这张卡属于开它的那一轮：nonce 跟着席位进程跨轮不换，所以活性按「这枚 nonce 此刻的活轮还是不是这一轮」判，凭据也记下这一轮。
  // 没有活轮（轮已结束 / 从没开过轮）⇒ 不开卡：两个「没有轮号」不算同一轮
  const turnId = activeQueueTurnIdOf(deps, identity.projectId, identity.turnKey);
  if (turnId === null) {
    return json(res, 409, { code: "no_live_turn", message: "Archive/delete can be confirmed only inside this project's active chat turn; nothing was confirmed or changed." });
  }
  const sameTurn = (): boolean => activeQueueTurnIdOf(deps, identity.projectId, identity.turnKey) === turnId;
  const local = humanAsk(timing, () => deps.asks.registerLocal({
    projectId: identity.projectId,
    header: `队列${actionText}确认`,
    question: `请逐条确认本次${actionText}操作；拒绝的条目不会发生任何变化。`,
    options: [],
    multiSelect: false,
    questions: queueConfirmationQuestions(action, ownedItems),
    liveConsumer: sameTurn,
    // T156 · 卡是替这一轮对话的提问人问的 ⇒ 记在那一轮名下（chat + askerId 只推他 / 定时轮全员），不是缺省的 local 全员广播
    attribution: deps.chatTurns.attributionOf(identity.turnKey),
    machine: seat?.machine ?? null, // 3-2 · 与询问卡同源：那台机器失去控制面时按同一句撤回
  }));
  deps.chatTurns.askOpened(identity.turnKey);
  // 等确认的那个请求走了（席位放弃了这次调用、进程没了）⇒ 当场撤卡：没有人在等的确认卡不留给人点（与 /internal/ask 的 res close 同一口径）
  let waiting = true;
  res.on("close", () => {
    if (waiting && !res.writableEnded) deps.asks.withdraw(local.ask.id, withdrawalReason("this confirmation was withdrawn because the tool call that opened it was dropped."));
  });
  let answer = "";
  try {
    answer = await local.answer;
  } finally {
    waiting = false;
    deps.chatTurns.askClosed(identity.turnKey);
  }
  if (answer.startsWith("EXPIRED:")) {
    return json(res, 409, { code: "confirmation_expired", message: answer });
  }
  // 人点的时候这一轮已经过去了（卡还没来得及被回收）⇒ 同样不签凭据
  if (!sameTurn()) {
    return json(res, 409, { code: "confirmation_expired", message: withdrawalReason("this confirmation was answered after the turn that asked for it had ended; nothing changed.") });
  }
  const approvedItemIds = approvedQueueItemIds(action, ownedItems, answer);
  const rejectedItemIds = itemIds.filter((id) => !approvedItemIds.includes(id));
  if (approvedItemIds.length === 0) {
    return json(res, 409, { code: "confirmation_rejected", message: `Human rejected every ${action} request; no queue item changed.`, rejectedItemIds });
  }
  const confirmationId = confirmations.issue({
    projectId: identity.projectId,
    turnKey: identity.turnKey,
    turnId,
    action,
    itemIds: approvedItemIds,
  });
  return json(res, 200, { confirmationId, approvedItemIds, rejectedItemIds });
}

async function handleInternalQueueManage(
  deps: HttpDeps,
  confirmations: QueueConfirmationStore,
  req: IncomingMessage,
  res: ServerResponse,
  timing: HttpTiming,
  rid: string,
): Promise<void> {
  // T311 ② · 分段账只上慢行（与 `/internal/bug/file` 同形：键恒在、没跑到的段记 0、rest 兜余量，各段之和 = 行上的 ms）。
  // read = 读请求体；dedupe = 语义查重（Jev）连同回来后的身份复核；write = Hub 写库连同它同步发出的广播；其余（准入、分页、确认卡）进 rest。
  // 语义查重那一行带本请求的 rid（`semanticDuplicateOf` 的 logFields），两行不再只能靠时间戳对。
  const stages: Record<"read" | "dedupe" | "write", number> = { read: 0, dedupe: 0, write: 0 };
  timing.slowFields = () => {
    const total = Date.now() - timing.t0;
    const explained = stages.read + stages.dedupe + stages.write;
    return { stages: { ...stages, rest: Math.max(0, total - explained) } };
  };
  const timed = <T>(name: keyof typeof stages, run: () => T): T => {
    const t = Date.now();
    try {
      return run();
    } finally {
      stages[name] += Date.now() - t;
    }
  };
  const tRead = Date.now();
  const body = (await readJson(req)) as Record<string, unknown> | null;
  stages.read = Date.now() - tRead;
  const identity = internalQueueIdentity(deps, body);
  if (!identity.ok) return json(res, identity.status, { code: identity.code, message: identity.message });
  const action = typeof body?.["action"] === "string" ? body["action"] : "";
  if (action === "list") {
    // T218 · list 不再是整库回吐（AUDIT b462474d：323 条含 runLog ⇒ 1.57MB 撞工具上限）：
    // 形状（status 默认非 archived / limit 50·200 + total·truncated / 去 runLog 投影 / verbose 仅单条）
    // 全在 queue-list.ts；这里只解析 → 取整队列 → 出页。写路径分支在下面，一字不动。
    const parsed = parseQueueListQuery(body);
    if (!parsed.ok) return json(res, 400, parsed.error);
    return json(res, 200, buildQueueListPage(deps.hub.queueList(identity.projectId), parsed.query));
  }

  const actor = deps.hub.actingHumanOf(identity.projectId);
  if (!actor) return json(res, 409, { code: "no_human", message: "Queue changes need an attributable human in this project chat." });
  if (action === "create") {
    const input = { itemType: body?.["itemType"], title: body?.["title"], detail: body?.["detail"] };
    // 2026-09-23 · 标题全等之外再做一次语义查重（Jev；没配则直接 null）。命中 ⇒ 不建，回既有项并说明是语义合并，
    // 让对话席 / cron 席能如实告诉人「已有同一件事」，而不是说「已立案」。
    const turnAt = deps.chatTurns.turnBeganAtOf(identity.turnKey);
    const tDedupe = Date.now();
    const dup = await deps.hub.semanticDuplicateOf(identity.projectId, input, undefined, { rid });
    // review @ 47a123be R0：查重要等 Jev 几秒，这期间轮可能被 Stop（进程被收 ⇒ nonce 注销）或已收尾 / 换了下一轮。
    // 回来先重验身份，再比轮起点 —— 发起时那一轮不在了就什么都不写（命中也不回，免得席位据此说「已有」）。
    const again = internalQueueIdentity(deps, body);
    stages.dedupe = Date.now() - tDedupe;
    if (!again.ok) return json(res, again.status, { code: again.code, message: again.message });
    if (turnAt !== null && deps.chatTurns.turnBeganAtOf(identity.turnKey) !== turnAt) {
      return json(res, 409, { code: "no_live_turn", message: "The chat turn ended while the duplicate check was running; nothing was queued." });
    }
    if (dup) {
      return json(res, 200, {
        item: dup.item,
        created: false,
        duplicateOf: { id: dup.item.id, title: dup.item.title, status: dup.item.status, match: "semantic", confidence: dup.confidence },
        vouched: false,
      });
    }
    // 担保（`authoredBy`）只在请求带着这把 nonce 领到的担保凭据、且归属到的人就是起这一轮的人时记（`vouchedActor`）；`vouched` 回报记上了没有
    const writer = vouchedActor(deps, identity.projectId, identity.turnKey, actor, body?.["vouch"]);
    const out = timed("write", () => deps.hub.queueAdd(identity.projectId, input, writer, { dedupeLiveTitle: true }));
    return queueWriteResponse(res, out, out.ok ? { created: out.created, vouched: queueVouchRecorded(deps, writer, out.item) } : undefined);
  }
  if (action === "edit") {
    const itemId = typeof body?.["itemId"] === "string" ? body["itemId"] : "";
    const patch = body?.["patch"] && typeof body["patch"] === "object" ? (body["patch"] as Record<string, unknown>) : {};
    if (patch["title"] === undefined && patch["detail"] === undefined && patch["type"] === undefined) {
      return json(res, 400, { code: "bad_request", message: "Edit requires title, detail or itemType; queue status is not exposed to Chat AI." });
    }
    const allowedPatch = { title: patch["title"], detail: patch["detail"], type: patch["type"] };
    const writer = vouchedActor(deps, identity.projectId, identity.turnKey, actor, body?.["vouch"]);
    const out = timed("write", () => deps.hub.queueUpdate(identity.projectId, itemId, allowedPatch, writer));
    return queueWriteResponse(res, out, out.ok ? { vouched: queueVouchRecorded(deps, writer, out.item) } : undefined);
  }
  if (action === "reorder") {
    const orderedIds = uniqueQueueIds(body?.["orderedIds"]);
    if (!orderedIds) {
      return json(res, 400, { code: "bad_request", message: "orderedIds must be a non-empty list of unique queue item ids." });
    }
    const out = timed("write", () => deps.hub.queueReorder(identity.projectId, orderedIds, {
      strictIds: true,
      rejectRunning: true,
    }));
    return queueWriteResponse(res, out);
  }
  if (action === "archive" || action === "delete") {
    const itemIds = uniqueQueueIds(body?.["itemIds"]);
    if (!itemIds) {
      return json(res, 400, { code: "bad_request", message: "itemIds must be a non-empty list of unique queue item ids." });
    }
    const before = itemIds.map((id) => deps.db.getQueueItem(id));
    if (before.some((item) => !item || item.projectId !== identity.projectId)) {
      return json(res, 404, { code: "no_item", message: "At least one queue item does not exist in this project; nothing changed." });
    }
    if (before.some((item) => item?.status === "running")) {
      return json(res, 409, { code: "item_running", message: "Running tasks cannot be archived or deleted." });
    }
    // 动手之前最后一道：凭据只在开卡那一轮里有效（后面的轮拿着同一枚 nonce 也不行；轮结束后谁都不行）
    const confirmed = confirmations.consume({
      id: body?.["confirmationId"],
      projectId: identity.projectId,
      turnKey: identity.turnKey,
      turnId: activeQueueTurnIdOf(deps, identity.projectId, identity.turnKey),
      action,
      itemIds,
    });
    if (!confirmed.ok) return json(res, 409, { code: confirmed.code, message: confirmed.message });
    const changed: string[] = [];
    for (const itemId of itemIds) {
      const out = timed("write", () =>
        action === "archive"
          ? deps.hub.queueUpdate(identity.projectId, itemId, { status: "archived" }, actor)
          : deps.hub.queueRemove(identity.projectId, itemId));
      if (!out.ok) return queueWriteResponse(res, out, { changed });
      changed.push(itemId);
    }
    return json(res, 200, { changed, action });
  }
  return json(res, 400, { code: "bad_request", message: "Action must be list, create, edit, reorder, archive or delete. Auto-Run control is not exposed." });
}

function queueWriteResponse(res: ServerResponse, out: ReturnType<Hub["queueAdd"]>, extra?: Record<string, unknown>): void {
  if (out.ok) return json(res, 200, { ...(out.item ? { item: out.item } : {}), ...(out.items ? { items: out.items } : {}), ...extra });
  const status = out.code === "no_project" || out.code === "no_item" ? 404 : out.code === "item_running" || out.code === "sweep_incomplete" ? 409 : 400;
  return json(res, status, { code: out.code, message: out.message, ...extra });
}

// ── internal ask ─────────────────────────────────────────────────────────

/**
 * T260(2) · `/internal/browser-state` 的慢行定位字段（只上超线那一行；线 = max(全局 × `HTTP_PATH_SLOW_FACTOR`, 2 × 实测 p95)，http-slow.ts `httpPathSlowLine`）：
 *   read / auth / backend / connect / bind 五段墙钟（bind 含 restore 或 save+flush），`stage` = 独大的一段；
 *   `bytes` = 请求体字节数；`action` restore|save、`who` staff|studio|reaper、`target` owner|manager|unknown
 *   （这台浏览器属于哪种角色的成员，UserRole 封闭枚举；review#1 F1）；`who` 按验过的席位 token 定（没有 token 的平台调用方 = reaper），
 *   save / restore 同一条规则。哪只浏览器、什么触发、结果如何：`fp`（成员的 lv-* 指纹，过了格式校验才进；一人一个）、`reason`
 *   （cloak-browser-state.ts `BrowserStateReason`）、`outcome`（`BrowserStateNote`）；bind 段再分段：`bindStage` = 其中最大的一段、
 *   `bind` = 分段表（attach / lock / read / peek / snapshot / probe / write / restore）、`counts`（cookies / origins / pages / probes），
 *   抛出时另有 `bindFailed` / `bindMethod`。浏览器这一代的 CDP 路径、会话键、存档内容一律不进。
 *   快请求零行不变；常态分布走每小时一行 `http path summary`（`by` 里按 action / who / reason / outcome / fp / trailing 计数，
 *   restore 另按准入结果计 `auth`：allowed | denied，T291）。准入的审计行在 browser-access.ts `admitRestore`。
 */
async function handleBrowserState(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, timing: HttpTiming, seat: SeatCaller | null): Promise<void> {
  const seg: Record<string, number> = {};
  let mark = timing.t0;
  const lap = (name: string): void => { const t = Date.now(); seg[name] = Math.max(0, t - mark); mark = t; };
  const who = !seat ? "reaper" : seat.scope.startsWith("staff:") ? "staff" : "studio";
  const fields = { action: "unknown", who, target: "unknown", bytes: 0, fp: "unknown", reason: "unknown", outcome: "rejected" };
  // T291 · restore 的准入结果只进小时摘要（慢行字段不变）；没走到准入（save / 401 / 400）⇒ 不计
  let auth: "allowed" | "denied" | null = null;
  let note: BrowserStateNote = { outcome: "rejected", bind: {}, counts: {} };
  const top = (table: Record<string, number>): string | undefined => Object.entries(table).sort((a, b) => b[1] - a[1])[0]?.[0];
  timing.slowFields = () => {
    const bindStage = top(note.bind);
    return {
      ...fields,
      stage: top(seg) ?? "read",
      stages: { ...seg },
      ...(bindStage ? { bindStage, bind: { ...note.bind } } : {}),
      ...(Object.keys(note.counts).length > 0 ? { counts: { ...note.counts } } : {}),
      ...(note.failedStage ? { bindFailed: note.failedStage } : {}),
      ...(note.failedMethod ? { bindMethod: note.failedMethod } : {}),
    };
  };
  timing.pathNote = () => ({
    tags: { action: fields.action, who: fields.who, reason: fields.reason, outcome: fields.outcome, ...(fields.fp !== "unknown" ? { fp: fields.fp } : {}), ...(auth ? { auth } : {}) },
    work: BROWSER_STATE_WORK_OUTCOMES.has(fields.outcome),
  });
  const body = await readJson(req);
  fields.bytes = Buffer.byteLength(JSON.stringify(body ?? null));
  lap("read");
  const id = typeof body?.id === "string" ? body.id : "";
  const browserId = typeof body?.browserId === "string" ? body.browserId : "";
  const action = body?.action;
  if (!/^lv-[a-z0-9-]{1,80}$/.test(id) || !browserId || (action !== "restore" && action !== "save")) return json(res, 400, { code: "bad_request" });
  fields.action = action;
  fields.fp = id;
  const reason = browserStateReason(action, body?.reason);
  fields.reason = reason;
  // T260(2) review#1 F1 · `target` = 这台浏览器属于哪种角色的成员（UserRole 封闭枚举 owner|manager，反查不到 ⇒ unknown）；浏览器 id 本身不进行
  fields.target = deps.db.listUsers().find((user) => liveViewFingerprint(user.id) === id)?.role ?? "unknown";
  if (action === "restore") {
    // 2-1 · restore 把存着的登录态灌回浏览器 ⇒ 只给席位（会话 token 验过、归属与 sessionKey 对得上 —— 准入已核）；
    // 没有有效 token 的调用方（平台的 cloak-reaper）只做得了下面的 save
    if (!seat) return json(res, 401, { code: "seat_token_required" });
    const sessionKey = typeof body?.sessionKey === "string" ? body.sessionKey : "";
    const turnKey = typeof body?.turnKey === "string" ? body.turnKey : "";
    // 只灌回**这一轮开着的**那几只（发起人 + 本轮点过同意的人，browser-access.ts）：出示的 nonce 得是此刻活着的那一轮的。
    // 从前认的是「这个单元看得见的所有人」—— 任何成员的轮都能以 owner 的指纹重开浏览器、把他的登录态灌回去。
    // T291 · 判定与审计行都在 `admitRestore`：拒绝每次一行带 reason，放行同一轮同一只只有第一次 INFO（席位每次连浏览器都发一次 restore）
    const room = sessionKey.startsWith("staff:") ? sessionKey : sessionKey.startsWith("studio:") ? sessionKey.slice(7) : "";
    const { allowed } = browserAccessOf(deps).admitRestore(room, turnKey, id, fields.target);
    lap("auth");
    auth = allowed ? "allowed" : "denied";
    if (!allowed) return json(res, 403, { code: "forbidden" });
  }
  // Save is also available to the trusted local reaper after a turn ends. It can only
  // checkpoint an already-running browser of the SAME generation, never restore saved
  // secrets, accept caller-supplied cookies, choose a path, or return stored contents.
  // 3-5 · CDP 半在 cloak-browser-state.ts（控制面的回收器进程内共用同一份）：容器只经接入端的 `cloak` 隧道碰；skills 模块从发布树取（洞 3）。
  // T260(2) review F5 · bind 相位在那边的 finally 里记：bind/flush 慢或抛出时，慢行的 stage/stages 仍指得到它
  // 例行的 save（step / open / tab-close）在那边去抖：被跳过的那一次照样回 ok，欠下的补存由那边的定时器跑，跑完经 trailing 记进小时摘要
  fields.outcome = "failed";
  const out = await (deps.browserState ?? browserStateAction)({ upstream: agentCloakUpstream, skillsDir: platformSkillsDir(deps.cfg), stateDir: resolve(deps.cfg.dataDir, "cloak-state") }, { id, browserId, action, reason }, lap, {
    note: (n) => { note = n; fields.outcome = n.outcome; },
    trailing: (outcome) => noteHttpPathEvent("/internal/browser-state", { trailing: outcome }),
  });
  // 409 的两种、以及没经 note 报结果的实现（注入桩）：结果就是返回值
  if (out !== "ok" || fields.outcome === "failed") fields.outcome = out;
  if (out !== "ok") return json(res, 409, { code: out });
  return json(res, 200, { ok: true });
}

/** 错误码：只认短的固定词汇（字母、数字与 `_.:-`，≤ 40 字），别的形状一律当没有。 */
function errCodeOf(err: unknown): string | undefined {
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_.:-]{1,40}$/.test(code) ? code : undefined;
}

/** T330 · 错误的类别：类名，带得出码就再接码（`Error:ECONNRESET`）。只取这两样 —— message 可能带 CDP 路径、会话键或存档内容。 */
function errClassOf(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const code = errCodeOf(err);
  return code ? `${err.name}:${code}` : err.name;
}

/**
 * `browser state request failed` 的错误格：`errClass` + 抛错点挂的 `errCode`（browser-state.mjs `STATE_ERROR_CODES`，
 * 或 `CloakError` / Node 的码）+ 超时类的 `timeoutMs`（那份用完的预算）。message 一律不取。
 * 失败的产生点负责挂码：只写 message 的 throw 在这一行只剩类名，几种失败就分不开了。
 */
function errFieldsOf(err: unknown): { errClass: string; errCode?: string; timeoutMs?: number } {
  const code = errCodeOf(err);
  const timeoutMs = err instanceof Error ? (err as { timeoutMs?: unknown }).timeoutMs : undefined;
  return {
    errClass: errClassOf(err),
    ...(code ? { errCode: code } : {}),
    ...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
  };
}

const fallbackBrowserAccess = new WeakMap<HttpDeps, BrowserAccess>();
/** 接线版用 studio.ts 给的那一个（网关策略共用）；没给（冒烟直接起 handler）就按这份 deps 建一个，查询面缺哪个都按「没有活轮」处理。 */
function browserAccessOf(deps: HttpDeps): BrowserAccess {
  if (deps.browserAccess) return deps.browserAccess;
  let access = fallbackBrowserAccess.get(deps);
  if (!access) {
    access = new BrowserAccess({
      chatTurns: {
        browserTurnOf: (projectId, key) => deps.chatTurns.browserTurnOf?.(projectId, key) ?? null,
      },
      sessions: { engineBrowserTurn: (projectId, key) => deps.sessions.engineBrowserTurn?.(projectId, key) ?? null },
      staff: { browserTurnOf: (staffId, key) => deps.staff.browserTurnOf?.(staffId, key) ?? null },
      db: deps.db,
    });
    fallbackBrowserAccess.set(deps, access);
  }
  return access;
}

/**
 * R8-CRON-1 · 有人失去了项目访问权（移出 team、team 的项目集合变了、删 team）之后：
 * 停用作者已看不见项目的定时任务（到点那一道复核是第二道）。
 */
function afterMembershipChange(deps: HttpDeps, reason: string, departed: readonly string[] = []): void {
  const disabled = deps.hub.sweepCronAuthors(reason);
  log.info("membership change cleanup", { reason, cronDisabled: disabled });
  // 2026-10-10 · 成员邮箱（计划 §3.2 第 5 条）：这些人里此刻已不属于任何 team 的（离开了 Space）⇒ 邮箱停用 + 本地邮件与原文删掉；
  // relay 释放失败记账、每日清扫重试（MailService.releaseDeparted）。不挡这次请求。
  if (departed.length && deps.mail) {
    void deps.mail.releaseDeparted(departed, reason).catch((err: unknown) => log.warn("mailbox release on member departure failed", { reason, err: String(err).slice(0, 200) }));
  }
  // 同一批人里已经离开的：iPhone 插件房间里的主机一起收回（plugins.ts）
  revokeDepartedIphoneRooms({ db: deps.db, remote: deps.remoteAssist }, departed, reason);
}

const fallbackVouch = new WeakMap<HttpDeps, VouchRegistry>();
/** 接线版用 studio.ts 给的那一个（与对话轮表 / StaffManager 共用，键退役即 forget）；没给（冒烟直接起 handler）就按这份 deps 建一个。 */
function vouchOf(deps: HttpDeps): VouchRegistry {
  if (deps.vouch) return deps.vouch;
  let vouch = fallbackVouch.get(deps);
  if (!vouch) {
    vouch = new VouchRegistry();
    fallbackVouch.set(deps, vouch);
  }
  return vouch;
}

/**
 * AI 入口写队列项（`/internal/queue/manage`）与定时任务（`/internal/cron` add / update）时的担保。两条都成立才带上 `authoredBy`：
 * 1. 请求带着这把 nonce 领到的担保凭据（正文 `vouch`，vouch-credential.ts）—— 常驻席位的 nonce 跨轮不换，上一轮留下的后台进程也拿得到它、
 *    过得了准入；那枚秘密只在席位的 ask-user MCP 服务进程内存里。没带（`genkiai-cron` CLI）/ 带错 / 被争抢过 ⇒ 不记；
 * 2. 归属到的那位真人正是**起这一轮的人** —— 归属本身取的是「项目里最后发言的人」（`hub.actingHumanOf`），轮中别人插一句话它就换人，
 *    拿它决定日后开谁的云浏览器会被借名。
 * 不记 ⇒ 写入照常，只是那个任务 / 条目到点不开任何人的云浏览器。
 */
function vouchedActor<A extends { id: string }>(deps: HttpDeps, projectId: string, turnKey: string | null, actor: A, vouch: unknown): A & { authoredBy?: string } {
  const initiator = turnKey ? browserAccessOf(deps).turnOf(projectId, turnKey)?.principal : null;
  return initiator && initiator === actor.id && vouchOf(deps).verify(turnKey, vouch) ? { ...actor, authoredBy: actor.id } : actor;
}

/** 队列写入回应里的 `vouched`（判据在 vouch-credential.ts `vouchRecorded`，与定时任务、Assistant 定时工具同一把尺）。 */
function queueVouchRecorded(deps: HttpDeps, writer: { authoredBy?: string }, item: QueueItem | undefined): boolean {
  return !!item && vouchRecorded(writer, () => deps.db.queueAuthoredBy(item.id));
}

/**
 * `/internal/vouch/claim`：席位的 ask-user MCP 服务进程起来时领这把 nonce 的担保凭据（vouch-credential.ts）。准入（席位会话 token、归属 =
 * 会话键）在 `admitInternal` 已过；这里再要出示的 nonce 是一个活着的、带担保写工具的席位进程的：项目席只认对话轮表（对话席与 cron 席），
 * Assistant 认 seatKey（`authSeat`：聊天席那把与语音查询席那把）。引擎 nonce 一律 403：引擎席的 MCP 服务没有带担保的写工具、从不来领，
 * 能拿它来领的只剩握着 GENKIAI_TURN_KEY 的辅助进程 —— 领到了就能让 genkiai-cron 写入带上担保。
 * 第一次领 ⇒ 200 `{ secret }`；同一把再领 ⇒ 409 `vouch_contested` 并记一行 WARN（两个进程在要同一只席位的凭据：这把键之后谁也用不了）。
 * 键正被扣住 ⇒ 409 `vouch_held`，不记 WARN、不改表：Gemini 席的 ask-user 服务由 CLI 在 `session/new` / `session/load` 里起一次，Gemini 席在
 * 发这个请求之前扣住这把键，在那之前来领的领到 `vouch_held`；ask-user 服务在 `open` 之后领到秘密（vouch-credential.ts 文件头「扣住」）。
 * 键已封口（`seal`）且没有条目 ⇒ 同样 409 `vouch_held`，message 改说这次席位租约的领取已经关上、这个进程拿不到担保凭据（文件头「封口」）。
 */
async function handleInternalVouchClaim(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, rid: string): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const sessionKey = typeof body?.["sessionKey"] === "string" ? (body["sessionKey"] as string) : "";
  const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : "";
  const scope = scopeFromSessionKey(sessionKey);
  const staffId = scope?.startsWith("staff:") && sessionKey.startsWith("staff:") ? scope.slice("staff:".length) : null;
  const live = !!scope && !!turnKey && (staffId !== null ? !!deps.staff.authSeat(staffId, turnKey) : deps.chatTurns.isCurrentTurnKey(scope, turnKey));
  if (!live) {
    return json(res, 403, { code: "stale_turn_key", message: "stale or missing GENKIAI_TURN_KEY — only a live seat process can claim its vouch credential" });
  }
  const claimed = vouchOf(deps).claim(turnKey);
  if (!claimed.ok && claimed.code === "held") {
    log.debug("vouch credential held", { scope });
    return json(res, 409, {
      code: "vouch_held",
      message: claimed.sealed
        ? "vouch enrollment for this seat lease has closed; this process gets no vouch credential"
        : "this seat process is still starting; its ask-user server claims after the handshake",
    });
  }
  if (!claimed.ok) {
    log.warn("vouch credential contested", { scope, rid });
    return json(res, 409, {
      code: "vouch_contested",
      message: "this seat's vouch credential was already claimed — a second process asked for it, so it is void for this seat process; tasks and items it writes will not open a cloud browser",
    });
  }
  log.debug("vouch credential claimed", { scope });
  return json(res, 200, { secret: claimed.secret });
}

/**
 * 接管卡 / 同意卡。目标的浏览器对这一轮开着（他就是发起人，或本轮已点过同意）⇒ 照常是接管卡。
 * 没开着 ⇒ 这张卡换成**宿主拟文案**的同意卡：只有本人答得了（`canAnswerBrowserAsk`），点了 `BROWSER_CONSENT_ALLOW` 才记到这一轮上；
 * 席位写的正文只作为「AI 说的理由」引一小段，按钮不由它定。
 */
function askBrowserFlags(deps: HttpDeps, body: Record<string, unknown> | null, projectId: string, askerId: string | undefined, turn: BrowserTurn | null) {
  if (body?.browserTakeover !== true) return { ok: true as const, flags: {} };
  const userId = typeof body.browserUserId === "string" ? body.browserUserId.trim() : askerId;
  const user = userId ? deps.db.getUserById(userId) : null;
  const staffId = parseStaffRoom(projectId);
  const browserUserLive = () => {
    if (!userId || !deps.db.getUserById(userId)) return false;
    const staff = staffId ? deps.db.getStaff(staffId) : null;
    return staff ? deps.staff.isStaffVisibleTo(staff, userId)
      : !staffId && deps.db.usersForProject(projectId).some(member => member.id === userId);
  };
  if (!user || !browserUserLive()) return { ok: false as const, code: "invalid_browser_user" as const };
  const flags = { browserTakeover: true, browserUserId: user.id, browserUserName: user.name, browserUserLive };
  const access = browserAccessOf(deps);
  if (turn && access.allows(turn, user.id)) return { ok: true as const, flags };
  // 同意按轮记：这一轮没有 id（或根本不是活轮）就记不上 ⇒ 不弹一张点了也没用的卡
  if (!turn?.turnId) return { ok: false as const, code: "browser_not_open" as const };
  const requester = turn.principal ? deps.db.getUserById(turn.principal)?.name : undefined;
  const reason = String(body.question ?? "").replace(/\s+/g, " ").trim().slice(0, 280);
  return {
    ok: true as const,
    flags: {
      ...flags,
      onAnswered: (by: { name: string; id: string | null }, answer: string): void => {
        const granted = by.id === user.id && answer === BROWSER_CONSENT_ALLOW && access.grant(turn, user.id);
        log.info("cloud browser consent", { room: projectId, turnId: turn.turnId, principal: turn.principal, browserUser: user.id, by: by.id, granted });
      },
    },
    consent: {
      header: BROWSER_CONSENT_HEADER,
      question: `${requester ? `${requester}'s task` : "A task nobody is named on"} is asking to use YOUR cloud browser, ${user.name} — including every site you are signed in to there. Allow it for this one task?${reason ? `\n\nThe AI's stated reason: "${reason}"` : ""}`,
      options: [BROWSER_CONSENT_ALLOW, BROWSER_CONSENT_DENY],
    },
  };
}

const BROWSER_ASK_REJECTIONS = {
  invalid_browser_user: "Use browserUserId from the Cloud browsers mapping; the user must have access to this room.",
  browser_not_open: "That member's browser is not open to this turn, and this turn cannot ask for their approval.",
} as const;

/** `seat`（准入给的）：它的机器就是挂着这条长轮询的接入端 —— 登记进卡（2-3：那台机器窗口内没连回来 ⇒ 按「工作机失去控制面」撤回）。 */
async function handleInternalAsk(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, timing: HttpTiming, seat: SeatCaller | null): Promise<void> {
  const body = await readJson(req);
  const sessionKey = typeof body?.sessionKey === "string" ? body.sessionKey : "";
  const question = String(body?.question ?? "").trim();
  const hasQuestions = Array.isArray(body?.questions) && body.questions.length > 0;
  if (!sessionKey || (!question && !hasQuestions)) return json(res, 400, { code: "bad_request", message: "sessionKey and question/questions required" });
  // Both Assistant and project cards must reject an oversized batch before normalization.
  if (Array.isArray(body?.questions) && body.questions.length > MAX_ASK_QUESTIONS) {
    return json(res, 400, {
      code: "too_many_questions",
      message: `${body.questions.length} questions were sent — one card holds at most ${MAX_ASK_QUESTIONS}. Nothing was asked; split them across cards and retry (none are silently dropped).`,
    });
  }
  // T109 面A：staff 席位的 ask —— 卡投进 staff 自己的聊天房间。验身走 seatKey
  // （席位 spawn 时注入的一次性 nonce，与引擎/对话席的轮 nonce 同族语义：僵尸进程必拒）。
  if (sessionKey.startsWith("staff:")) {
    const staffTurnKey = typeof body?.turnKey === "string" ? body.turnKey : "";
    const staff = deps.staff.authSeat(sessionKey.slice("staff:".length), staffTurnKey);
    if (!staff) return json(res, 403, { code: "stale_seat", message: "staff seat key mismatch — stale/orphaned staff CLI rejected" });
    const consumer = deps.staff.askContextOf(staff.id, staffTurnKey);
    if (!consumer) return json(res, 409, { code: "no_live_turn", message: "No Assistant chat turn is waiting for an answer." });
    const browser = askBrowserFlags(deps, body, sessionKey, consumer.askerId, browserAccessOf(deps).turnOf(sessionKey, staffTurnKey));
    if (!browser.ok) return json(res, 400, { code: browser.code, message: BROWSER_ASK_REJECTIONS[browser.code] });
    // `phoneTakeover`（卡下嵌主人 iPhone 插件的实时画面）只在这一席此刻用得了主人的 iPhone 时留着（`iphoneTakeoverAllowed`）；
    // 别的情形、云浏览器的同意卡一律丢掉这一位（项目席那条路根本不读它）
    const phoneTakeover = body?.phoneTakeover === true && !browser.consent && iphoneTakeoverAllowed(deps, staff, staffTurnKey);
    const staffAsk = humanAsk(timing, () => deps.asks.register(
      sessionKey,
      browser.consent?.question ?? question,
      browser.consent?.header ?? (typeof body?.header === "string" ? body.header : undefined),
      browser.consent?.options ?? body?.options,
      !browser.consent && body?.multiSelect === true,
      browser.consent ? undefined : body?.questions,
      // T318 B4 · turnRef：终态行带这一轮的 turnId，作答进这条流的收尾行（`asks`）—— 短卡的 `ask answered` 因此降 debug
      { origin: "staff", label: staff.name, askerId: consumer.askerId, turnRef: consumer.turnRef },
      res,
      { liveConsumer: consumer.liveConsumer, chatContext: false },
      phoneTakeover ? { ...browser.flags, phoneTakeover: true } : browser.flags,
      seat?.machine ?? null,
      // A4-1 · 这张卡所属的是**Assistant 席**那一轮：别人替发起人答时撤 staff 席的发起人，而不是引擎席（review 第 21 轮 ①）
      { principal: () => deps.staff.browserTurnOf(staff.id, staffTurnKey)?.principal ?? null, drop: () => deps.staff.dropBrowserPrincipal(staff.id) },
    ));
    if (!staffAsk) return json(res, 400, { code: "bad_session", message: `unknown sessionKey: ${sessionKey}` });
    const closed = consumer.opened();
    res.on("close", closed);
    res.on("finish", closed);
    return; // 长轮询挂起
  }
  const projectId = sessionKey.startsWith("studio:") ? sessionKey.slice(7) : "";
  if (!projectId) {
    return json(res, 409, { code: "no_live_turn", message: "no engine or chat turn is running for this project — stale/orphaned CLI ask rejected" });
  }
  // 幽灵 ask 门卫（真值表收敛在 `admitInternalAsk`，与冒烟共用同一份判据）：
  //  ① 该项目**一个轮都没有**在跑 → 只可能是上一进程猝死后存活的僵尸 CLI 在断线重试
  //     （ask-user MCP 的重连恰为"网关重启窗口"设计）。挂起它会造出"能点、能答、但答案送进
  //     无主进程"的假卡（2026-07-10 事故）—— 409 让它快速失败。
  //  ② 有轮在跑，还得验"**你是不是那一轮**"：僵尸 MCP 撞上项目后来的任意一轮就能蒙混过关，
  //     而 `bindToCurrentTurn` 还会把它绑到新那一轮的 token 上 —— 一张看起来完全正常的假卡。
  //     nonce 让它当场出局。
  // 引擎席与对话席是**两套 key 空间、两条判据**：只读对话轮与引擎轮可以并行，共用一张表
  // 会把正在跑的引擎轮那枚挤掉 ⇒ 引擎侧 ask/gate/cron 全线 403。
  // **认对话席的是这一条与 /internal/cron/\***（后者 T42 放宽，判据在 `admitInternalCron`，
  // 顺序刻意与本函数相反 —— 见那边的注释）；**/internal/gate 仍然只认引擎席**。
  const turnKey = typeof body?.turnKey === "string" ? body.turnKey : null;
  const admission = admitInternalAsk({
    engineTurnLive: deps.sessions.hasLiveEngineTurn(projectId),
    engineKeyOk: deps.sessions.isCurrentEngineKey(projectId, turnKey),
    chatTurnLive: deps.chatTurns.hasLiveTurn(projectId),
    chatKeyOk: deps.chatTurns.isCurrentTurnKey(projectId, turnKey),
  });
  if (!admission.ok) return json(res, admission.status, { code: admission.code, message: admission.message });
  const chatSeat = admission.seat === "chat";
  // **来源身份取自「起这一轮的人」**（bugfind #1 治本位）：从前这里问的是
  // `isAutorunTurn(projectId)`，而那个谓词在**每个引擎轮**都为真 —— 于是聊天 @ 的卡、
  // gate 对账轮的卡、定时任务落到空闲引擎道的卡，统统被标成 `Auto-Run`（并附上
  // "确认按钮由 Auto-Run 自动处理"这句在那儿是假的提示）。现在两席各自去问自己那一轮。
  const attribution = chatSeat ? deps.chatTurns.attributionOf(turnKey) : deps.sessions.askAttributionOf(projectId);
  const browser = askBrowserFlags(deps, body, projectId, attribution.askerId, browserAccessOf(deps).turnOf(projectId, turnKey ?? ""));
  if (!browser.ok) return json(res, 400, { code: browser.code, message: BROWSER_ASK_REJECTIONS[browser.code] });
  const ask = humanAsk(timing, () => deps.asks.register(
    sessionKey,
    browser.consent?.question ?? question,
    browser.consent?.header ?? (typeof body?.header === "string" ? body.header : undefined),
    browser.consent?.options ?? body?.options,
    !browser.consent && body?.multiSelect === true,
    browser.consent ? undefined : body?.questions,
    attribution,
    res,
    chatSeat
      ? {
          // 活性绑**对话轮 nonce**（进程退出即删）——绑 liveEngineTurnToken 会在引擎轮结束时
          // 把还活着的聊天卡误杀，绑"项目有没有轮在跑"则会复发那条"投递进无主管道"的静默分支
          // **这里不设任何时限**（bugfind #1）：语义是"没人点就一直等"。原来挂过一个
          // 30 分钟 expiresAt，删了 —— 不许改成更大的数字，要的是没有时限。
          liveConsumer: () => deps.chatTurns.isCurrentTurnKey(projectId, turnKey),
          chatContext: false,
        }
      : undefined,
    browser.flags,
    seat?.machine ?? null,
    // A4-1 · 别人替发起人答这张面向模型的卡时，撤的必须是**问出它的那条席**的发起人（review 第 21 轮 ①）：
    // 对话席落 `chatTurns`（按轮 nonce）、引擎席落 `sessions`（按 projectId）。只认引擎注册表会漏掉对话席的卡。
    chatSeat
      ? { principal: () => deps.chatTurns.browserTurnOf(projectId, turnKey)?.principal ?? null, drop: () => deps.chatTurns.dropBrowserPrincipal(turnKey) }
      : { principal: () => deps.sessions.engineBrowserTurn(projectId)?.principal ?? null, drop: () => deps.sessions.dropBrowserPrincipal(projectId) },
  ));
  if (!ask) return json(res, 400, { code: "bad_session", message: `unknown sessionKey: ${sessionKey}` });
  // B41 · 引擎席的宿主腿：卡挂起 → 引擎流进入人等豁免（停滞看门狗不判死）；长轮询响应终结
  // （作答/撤回/回收/socket 断，四条路都会 close）→ 豁免解除、看门狗重新武装。与下面 chat 席
  // 的 chatTurns 接线互斥同构 —— 这条腿此前只有 chat/codex 有，引擎席没有（bugfind @ 475330e9）。
  if (!chatSeat) {
    deps.sessions.engineAskOpened(projectId);
    let engineClosed = false;
    const engineDone = (): void => {
      if (engineClosed) return;
      engineClosed = true;
      deps.sessions.engineAskClosed(projectId);
    };
    res.on("close", engineDone);
    res.on("finish", engineDone);
  }
  if (chatSeat && turnKey) {
    // 卡挂起 → 按下那一轮的静默看门狗（流上零事件，180s 必被 SIGTERM）；收口 → 放开。
    // 收口判据取**这条长轮询响应的终结**：作答 / 撤回 / 回收 / socket 断，四条路都会走到
    // 这里，不必去 hook AskRegistry 的每一处删除点（每加一条退出路径就漏一处）。
    deps.chatTurns.askOpened(turnKey);
    let closed = false;
    const done = (): void => {
      if (closed) return;
      closed = true;
      deps.chatTurns.askClosed(turnKey);
    };
    res.on("close", done);
    res.on("finish", done);
  }
  // 不 end —— 长轮询挂起，answer() 时回填
}

/** T109 面A：genkiai-staff 工具后端。所有分支先 seatKey 验身，再按 staff 配置二次 ACL
 *  （可见集合/关联集合判定在 StaffManager 里 —— 这里只做传输层与参数收口）。 */
/**
 * 把一张 Assistant 卡绑到弹它的那次工具请求上：`opened()` 让流按等人暂停，回应结束 / 连接断开归零。
 * 连接在回应写完之前断了 = 这次工具请求被丢下（席位进程没了 / 工具端 postQueueWithRetry 重试）：它弹的卡不再算活、当场撤
 * （与 /internal/ask 的 res close 同一口径）—— 否则旧卡和重试弹的新卡都点得中，同一个写执行两次。
 * 绑之前就断了（绑定是惰性的，工具可以先 await 再绑）⇒ close 事件已经过去，没有谁再来归零：等待位当场放掉、直接算丢下。
 */
/** @internal smoke seam */
export function bindCardToResponse(
  consumer: { liveConsumer: () => boolean; opened: () => () => void },
  res: ServerResponse,
  machine: AssistantCardBinding["machine"],
): AssistantCardBinding {
  const closed = consumer.opened();
  let abandoned = res.destroyed && !res.writableEnded;
  if (res.destroyed) closed();
  const onAbandoned: Array<() => void> = [];
  res.on("close", () => {
    closed();
    if (res.writableEnded || abandoned) return;
    abandoned = true;
    for (const fn of onAbandoned.splice(0)) fn();
  });
  res.on("finish", closed);
  return {
    liveConsumer: () => !abandoned && consumer.liveConsumer(),
    machine,
    onAbandoned: (fn) => {
      if (abandoned) fn();
      else onAbandoned.push(fn);
    },
  };
}

async function handleInternalStaffTool(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, seat: SeatCaller | null): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const sessionKey = typeof body?.["sessionKey"] === "string" ? (body["sessionKey"] as string) : "";
  const seatKey = typeof body?.["seatKey"] === "string" ? (body["seatKey"] as string) : "";
  const tool = typeof body?.["tool"] === "string" ? (body["tool"] as string) : "";
  if (!sessionKey.startsWith("staff:")) return json(res, 400, { code: "bad_session", message: "staff sessionKey required" });
  const staff = deps.staff.authSeat(sessionKey.slice("staff:".length), seatKey);
  if (!staff) return json(res, 403, { code: "stale_seat", message: "staff seat key mismatch" });
  const args = (body?.["args"] ?? {}) as Record<string, unknown>;
  const s = (k: string): string => (typeof args[k] === "string" ? (args[k] as string) : "");
  /** review 2026-09-17 #15 · 三只阻塞工具（建项 / 链接 / 移出）的卡绑到席位**当前这一轮**，与 /internal/ask 的 staff 分支同一个消费者：
   *  `askContextOf` 没有活的 chat 轮 ⇒ 409 no_live_turn（僵尸 / 轮外调用不弹卡）；`opened()` 让流的 setExternalAskWaiting 翻真
   *  （stall / idle 看门狗按等人暂停，cli-session.isHumanWaitTool 同款），res close/finish 归零；liveConsumer 进 registerLocal ⇒
   *  轮死了卡被回收器撤回，不会几小时后被点中才执行副作用。 */
  const bindCard = (): AssistantCardBinding | null => {
    const consumer = deps.staff.askContextOf(staff.id, seatKey);
    return consumer ? bindCardToResponse(consumer, res, seat?.machine ?? null) : null; // 3-2 · 卡记席位的机器（与 /internal/ask 同源）
  };
  const noLiveTurn = (): void => json(res, 409, { code: "no_live_turn", message: "No Assistant chat turn is waiting for an answer." });
  // 2026-10-28 · App Review 演示用户：这一轮的发起人或席位主人是演示用户 ⇒ 定时任务、建项目、改共享域链接一律拒（demo-user.ts）
  if (DEMO_BLOCKED_STAFF_TOOLS.has(tool)) {
    const askerId = deps.staff.askContextOf(staff.id, seatKey)?.askerId ?? null;
    // review 第五轮：演示用户的话可能并进别人起的轮（发起人不是演示用户）⇒ 再按范围判：这间 Assistant 房对演示用户可见就拒
    const demoScope = activeDemoBudget()?.covers(`staff:${staff.id}`) === true;
    if (demoScope || isDemoUser(askerId ? deps.db.getUserById(askerId) : null) || isDemoUser(staff.ownerUserId ? deps.db.getUserById(staff.ownerUserId) : null)) {
      log.info("demo user staff tool refused", { staffId: staff.id, tool, reason: demoScope ? "demo-visible assistant" : "demo asker or owner" });
      return json(res, 200, { ok: false, message: "This isn't available in the demo account." });
    }
  }
  try {
    switch (tool) {
      // 发言 = 传播：席位房里的人点卡才执行（被注入的席位自己做不成）。bindCard 惰性传入 —— 参数校验过了、真要弹卡才绑这一轮；
      // 轮外调用没有卡可弹 ⇒ 工具回拒。加定时 / 改定时当场生效、不弹卡（Ethan 2026-10-19），但只在席位活着的聊天轮里：
      // writeTurnOf 给出这一轮替谁跑（起这一轮的人 + 此刻的浏览器发起人），本房间的任务按它记作者与担保（manager `ownRoomWriter`）；
      // 发起人只在正文带着这把 seatKey 领到的担保凭据（`vouch`，genkiai-staff MCP 服务进程才有）时才算。两只工具的回应（`{ ok, message, vouched? }`，
      // manager `StaffCronWriteResult`）原样交回：`vouched` 告诉席位这次记上担保没有（与 `/internal/cron` 同一把尺）。
      case "staff_post_chat":
        return json(res, 200, await deps.staff.toolPostChat(staff, s("projectId"), s("text"), () => bindCard()));
      case "staff_file_item": {
        const type = s("type") === "bug" ? "bug" : "feature";
        return json(res, 200, deps.staff.toolFileItem(staff, s("projectId"), type, s("title"), s("detail")));
      }
      case "staff_add_cron":
        return json(res, 200, await deps.staff.toolAddCron(staff, s("projectId"), s("title"), s("prompt"), args["schedule"], () => deps.staff.writeTurnOf(staff.id, seatKey, body?.["vouch"])));
      case "staff_create_project": {
        const bind = bindCard();
        if (!bind) return noLiveTurn();
        return json(res, 200, await deps.staff.toolCreateProject(staff, s("name"), s("brief"), s("domain") || undefined, bind));
      }
      // 2026-09-17 Ethan 拍板直改 · 共享域：列 / 提议链接（弹卡阻塞到主人作答）/ 移出（弹卡）
      case "staff_list_domains":
        return json(res, 200, deps.staff.toolListDomains(staff));
      case "staff_link_projects": {
        const projects = Array.isArray(args["projects"]) ? args["projects"].filter((p): p is string => typeof p === "string") : [];
        const bind = bindCard();
        if (!bind) return noLiveTurn();
        return json(
          res,
          200,
          await deps.staff.toolLinkProjects(
            staff,
            {
              projects,
              ...(s("domain") ? { domain: s("domain") } : {}),
              ...(typeof args["crossRead"] === "boolean" ? { crossRead: args["crossRead"] } : {}),
              ...(s("why") ? { why: s("why") } : {}),
            },
            bind,
          ),
        );
      }
      case "staff_unlink_project": {
        const bind = bindCard();
        if (!bind) return noLiveTurn();
        return json(res, 200, await deps.staff.toolUnlinkProject(staff, s("domain"), s("project"), bind));
      }
      // 2026-09-07 Ethan「可见范围内全部可写」：队列 / 定时任务的列·改·归档·删（改定时的内容 / 重新启用要活聊天轮，见上）
      case "staff_list_items":
        return json(res, 200, deps.staff.toolListItems(staff, s("projectId"), s("status") || "open"));
      case "staff_update_item":
        return json(res, 200, deps.staff.toolUpdateItem(staff, s("projectId"), s("itemId"), (args["patch"] ?? {}) as { title?: string; detail?: string; type?: string }));
      case "staff_archive_item":
        return json(res, 200, deps.staff.toolArchiveItem(staff, s("projectId"), s("itemId")));
      case "staff_delete_item":
        return json(res, 200, deps.staff.toolDeleteItem(staff, s("projectId"), s("itemId")));
      case "staff_list_cron":
        return json(res, 200, deps.staff.toolListCron(staff, s("projectId")));
      case "staff_update_cron":
        return json(res, 200, await deps.staff.toolUpdateCron(staff, s("projectId"), s("jobId"), (args["patch"] ?? {}) as { title?: string; prompt?: string; schedule?: unknown; enabled?: boolean; note?: string }, () => deps.staff.writeTurnOf(staff.id, seatKey, body?.["vouch"])));
      case "staff_remove_cron":
        return json(res, 200, deps.staff.toolRemoveCron(staff, s("projectId"), s("jobId")));
      // 2026-09-25 决议 39 · Assistant 只读工具（W3）：列 / 读 / 搜经 unitFs 缝以目标单元身份、git 经 gitExec；
      // 敏感文件的读要 owner 的卡 —— bindCard 惰性传入（只有真要弹卡才绑这一轮）
      case "staff_list_dir":
        return json(res, 200, await deps.staff.toolListDir(staff, { projectId: s("projectId"), domain: s("domain"), path: s("path"), depth: args["depth"] }));
      case "staff_read_file":
        return json(
          res,
          200,
          await deps.staff.toolReadFile(staff, { projectId: s("projectId"), domain: s("domain"), path: s("path"), offset: args["offset"], maxBytes: args["maxBytes"] }, () => bindCard()),
        );
      case "staff_search":
        return json(
          res,
          200,
          await deps.staff.toolSearch(staff, {
            projectId: s("projectId"),
            domain: s("domain"),
            path: s("path"),
            query: s("query"),
            regex: args["regex"],
            caseSensitive: args["caseSensitive"],
            glob: s("glob"),
            maxMatches: args["maxMatches"],
          }),
        );
      case "staff_git":
        return json(
          res,
          200,
          await deps.staff.toolGit(staff, { projectId: s("projectId"), op: s("op"), rev: s("rev"), path: s("path"), limit: args["limit"], startLine: args["startLine"], endLine: args["endLine"] }),
        );
      default:
        return json(res, 400, { code: "bad_tool", message: `unknown staff tool: ${tool}` });
    }
  } catch (err) {
    return json(res, 500, { ok: false, message: String(err).slice(0, 300) });
  }
}

/** `/internal/mail/<verb>` 认的动词（`genkiai-mail` 的子命令一一对应；`cap` 只在 GenkiAI 管理主机上、只给 GenkiAI 管理员自己的轮）。 */
const MAIL_VERBS: ReadonlySet<string> = new Set(["status", "list", "read", "send", "cap"]);

/** 一次 `genkiai-mail` 调用过完准入之后的样子：在哪个房间、替谁（发起人）、用谁的邮箱、卡怎么绑。 */
interface MailCaller {
  roomId: string;
  actorName: string;
  principal: MailPerson;
  owner: MailPerson;
  roomShared: boolean;
  seat?: AskSeat;
  attribution?: ServerAskAttribution;
  logFields: Record<string, string>;
  principalStill: () => boolean;
  dropPrincipal: () => void;
  /** 发信卡的活消费者（本轮还活着才给；handler 自己 `bindCardToResponse`，卡的生死跟这一次请求走）。 */
  sendConsumer: () => { liveConsumer: () => boolean; opened: () => () => void } | null;
}

type MailAdmission = { ok: true; caller: MailCaller } | { ok: false; status: number; code: string; message: string };
type MailPickOutcome = { ok: true; userId: string } | { ok: false; status: number; code: string; message: string };

/** 项目席选择卡在途表（项目 + 轮 nonce + turnId → 那一张卡的结局）：同一轮里并发 / 被 Bash 超时杀掉后重来的 `genkiai-mail` 接着等同一张，不叠卡。 */
const mailPicksInFlight = new Map<string, Promise<MailPickOutcome>>();

const NOT_PRINCIPAL_TURN = "not_principal_turn";
const MAIL_NO_LIVE_TURN_MESSAGE = "Mail is available only inside a live chat turn that one person started (cron / Auto-Run / queue / review turns have nobody behind them).";

/**
 * 2026-10-10 · 成员邮箱的席位 CLI 后端（`genkiai-mail` → `POST /internal/mail/{status,list,read,send}`，research/asst-mailbox-plan-2026-10-10.md §7 / §14.4）。
 * seat token 对会话键的归属已由 admitInternal 过完（internal-routes.ts `/internal/mail/`：seat · bySessionKey）；这里每次调用现算准入，不信任何会话缓存：
 *   - Assistant 席（`staff:<id>`）：seatKey 验身 → 活的 chat 轮（`askContextOf`，否则 409 no_live_turn）→ 本轮发起人 = 主人（否则 403 not_principal_turn）
 *     → 用主人的邮箱（没有选择卡）。
 *   - 项目席（`studio:<pid>`）：本轮 nonce 指的那一轮（对话席 `chatTurns` / 引擎席 `sessions`，与 BrowserAccess.turnOf 同序）、且是人起的聊天轮
 *     （对话席 origin `chat`、引擎席 `mention`；cron / Auto-Run / 队列 / 对账轮 ⇒ 409）→ 有单一发起人（多人一组 / 被撤 ⇒ 403）→ 本轮绑定的邮箱：
 *     没绑过 ⇒ 给发起人弹**选择卡**（管理员：项目可见成员里有激活邮箱的都列、自己的排第一；非管理员：只有自己的；一个候选也弹）；
 *     别人答 / 撤回 / 没选 ⇒ 本轮记 withdrawn ⇒ 余下 403。管理员选了别人的 ⇒ 一行服务端日志（只记 id），聊天里不另发。
 *   - 没有 MailService ⇒ 503 mail_unavailable；用不上的邮箱 ⇒ 404 no_mailbox。
 * 发信另弹发起人卡（MailService.toolSend，卡跟这次请求走）：别人替发起人答 = 拒绝 + 撤本轮发起人（与云浏览器同一条线）。
 */
async function handleInternalMail(
  deps: HttpDeps,
  req: IncomingMessage,
  res: ServerResponse,
  timing: HttpTiming,
  seat: SeatCaller | null,
  verb: string,
  resolveProject: (pid: string) => unknown,
): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  if (!MAIL_VERBS.has(verb)) return json(res, 404, { code: "no_such_endpoint", message: `unknown mail verb: ${verb}` });
  // internal-auth E5：会话键只从这一处读（admitInternal 认的就是它）
  const sessionKey = typeof body?.["sessionKey"] === "string" ? (body["sessionKey"] as string) : "";
  if (verb === "cap") return await handleInternalMailCap(deps, res, timing, seat, sessionKey, body, resolveProject);
  const mail = deps.mail;
  let admission: MailAdmission;
  if (sessionKey.startsWith("staff:")) admission = admitStaffMail(deps, sessionKey, body);
  else if (sessionKey.startsWith("studio:")) {
    const pid = sessionKey.slice("studio:".length);
    if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
    admission = await admitProjectMail(deps, timing, seat, pid, body);
  } else return json(res, 400, { code: "bad_session", message: "genkiai-mail needs a staff:<id> or studio:<project> session key (run it inside a seat)" });
  if (!admission.ok) return mailReply(res, { status: admission.status, body: { code: admission.code, message: admission.message } });
  const c = admission.caller;
  // 2026-10-28 · App Review 演示用户不收发邮件：这一轮的发起人或邮箱主人是演示用户 ⇒ 拒（项目席、Assistant 席两条路都过这里；demo-user.ts）
  if (isDemoUser(c.principal ? deps.db.getUserById(c.principal.id) : null) || isDemoUser(deps.db.getUserById(c.owner.id))) {
    log.info("mail refused: demo account", { verb, room: c.roomId });
    return mailReply(res, { status: 403, body: { code: "demo_refused", message: "Mail isn't available in the demo account." } });
  }
  if (!mail) return json(res, 503, { code: "mail_unavailable", message: "Mail is not available on this Studio." });
  if (verb === "status") {
    const out = mail.toolStatus(c.owner, c.principal, c.roomShared);
    return mailReply(res, out);
  }
  const box = mail.activeMailbox(c.owner.id);
  if (!box) return json(res, 404, { code: "no_mailbox", message: `${c.owner.name} has no active mailbox yet. They can set one up under Plugins › Mail.` });
  if (verb === "list") {
    const out = mail.toolList(c.owner, box.address, body?.["limit"], body?.["unreadOnly"], c.roomShared);
    return mailReply(res, out);
  }
  if (verb === "read") {
    const out = await mail.toolRead(c.owner, box.address, body?.["id"], c.roomShared, body?.["html"] === true, c.logFields);
    return mailReply(res, out);
  }
  timing.longWait = true; // 发信卡阻塞到发起人作答（与 /internal/staff/tool 的审批卡同口径）
  const consumer = c.sendConsumer();
  if (!consumer) return json(res, 409, { code: "no_live_turn", message: MAIL_NO_LIVE_TURN_MESSAGE });
  const bind = bindCardToResponse(consumer, res, seat?.machine ?? null);
  const out = await mail.toolSend(
    {
      roomId: c.roomId,
      actorName: c.actorName,
      principal: c.principal,
      owner: c.owner,
      bind,
      ...(c.seat !== undefined ? { seat: c.seat } : {}),
      ...(c.attribution ? { attribution: c.attribution } : {}),
      principalStill: c.principalStill,
      dropPrincipal: c.dropPrincipal,
      roomShared: c.roomShared,
      logFields: c.logFields,
    },
    { to: body?.["to"], subject: body?.["subject"], text: body?.["text"], inReplyTo: body?.["inReplyTo"] },
  );
  return mailReply(res, out);
}

/**
 * MailService / 准入的回执出 HTTP。状态码在这里逐个写成字面量（push-updates-preflight R2：每个出口的状态码都要解得开、5xx 要按 code
 * 登记在「依赖不可用」表上）：200 / 400 / 403 / 404 / 409 原样；5xx 只有两种依赖不可用 —— `space_mail_not_ready`（relay 判本 Space
 * 的邮箱还没开通）与 `mail_unavailable`（没有传输 / relay 没答上来 / 卡片通道不在），都是 503；别的号码（不该出现）一律归 503
 * mail_unavailable，不透传。
 */
/**
 * T311 ② · 邮箱启用（`POST /api/plugins/mail`）的慢行：等 relay 的那几发（`out.upstream`，MailService 计）与本地其余（与 dictate / take 同形）。
 * 没等过 relay（码表早退、幂等同名）⇒ upstreamMs 0 / upstreamCalls 0。
 */
function mailSlowFields(timing: HttpTiming, out: MailHttpResult): () => Record<string, number> {
  return () => {
    const upstreamMs = out.upstream?.ms ?? 0;
    return { upstreamMs, upstreamCalls: out.upstream?.calls ?? 0, localMs: Math.max(0, Date.now() - timing.t0 - upstreamMs) };
  };
}

function mailReply(res: ServerResponse, out: MailHttpResult): void {
  const body = out.body;
  switch (out.status) {
    case 200:
      return json(res, 200, body);
    case 400:
      return json(res, 400, body);
    case 403:
      return json(res, 403, body);
    case 404:
      return json(res, 404, body);
    case 409:
      return json(res, 409, body);
  }
  const message = typeof body["message"] === "string" ? (body["message"] as string) : "Mail is not available on this Studio right now.";
  if (body["code"] === "space_mail_not_ready") return json(res, 503, { code: "space_mail_not_ready", message });
  return json(res, 503, { code: "mail_unavailable", message });
}

const MAIL_CAP_APPLY = "Apply";
const NOT_ADMIN_HOST_MESSAGE = "genkiai-mail cap works only on the GenkiAI admin host, in a turn a GenkiAI admin started (and nobody else joined).";

/**
 * 2026-10-10 · `genkiai-mail cap <tenant> <n|clear>`（契约 §14.4 母舰专设的上限覆盖）→ `POST /internal/mail/cap { tenant, cap }`。
 * 准入与其它动词同一套脚手架（seat token 归属 → 活的人起的聊天轮 → 本轮单一发起人），另加两道：这台是管理主机（`deps.relayAdmin`）、
 * 发起人过 `isGenkiAIAdmin` —— 任一不满足 ⇒ 403 not_admin_host。之后**必弹**确认卡给发起人（租户 / 现值（`GET /admin/mail` 拿得到才写）/ 新值），
 * 不点 Apply、别人答、撤回 ⇒ 403 declined、relay 一次都不打；点了 ⇒ `RelayAdmin.mailCap`，回执原样（业务结果 200）。不经 MailService：管理主机没开邮箱也能设。
 */
async function handleInternalMailCap(
  deps: HttpDeps,
  res: ServerResponse,
  timing: HttpTiming,
  seat: SeatCaller | null,
  sessionKey: string,
  body: Record<string, unknown> | null,
  resolveProject: (pid: string) => unknown,
): Promise<void> {
  const relayAdmin = deps.relayAdmin;
  if (!relayAdmin) return json(res, 403, { code: "not_admin_host", message: NOT_ADMIN_HOST_MESSAGE });
  // 本轮：房间 / 发起人 / 卡怎么绑（与邮箱动词同源：Assistant 席 askContextOf + browserTurnOf，项目席 projectMailTurn）
  let roomId: string;
  let actorName: string;
  let principalId: string | null;
  let askSeat: AskSeat | undefined;
  let attribution: ServerAskAttribution | undefined;
  let logFields: Record<string, string>;
  let principalStill: () => boolean;
  let dropPrincipal: () => string | null;
  let consumer: { liveConsumer: () => boolean; opened: () => () => void } | null;
  if (sessionKey.startsWith("staff:")) {
    const seatKey = typeof body?.["seatKey"] === "string" ? (body["seatKey"] as string) : "";
    const staff = deps.staff.authSeat(sessionKey.slice("staff:".length), seatKey);
    if (!staff) return json(res, 403, { code: "stale_seat", message: "staff seat key mismatch — run genkiai-mail from inside the assistant's own turn" });
    consumer = deps.staff.askContextOf(staff.id, seatKey);
    if (!consumer) return json(res, 409, { code: "no_live_turn", message: MAIL_NO_LIVE_TURN_MESSAGE });
    const pid = deps.staff.browserTurnOf(staff.id, seatKey)?.principal ?? null;
    roomId = `staff:${staff.id}`;
    actorName = staff.name;
    principalId = pid;
    logFields = { staffId: staff.id };
    principalStill = () => !!pid && deps.staff.browserTurnOf(staff.id, seatKey)?.principal === pid;
    dropPrincipal = () => deps.staff.dropBrowserPrincipal(staff.id);
  } else if (sessionKey.startsWith("studio:")) {
    const pid = sessionKey.slice("studio:".length);
    if (!resolveProject(pid)) return json(res, 404, { code: "no_project", message: "Project does not exist" });
    const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : "";
    const t = projectMailTurn(deps, pid, turnKey);
    if (!t) return json(res, 409, { code: "no_live_turn", message: MAIL_NO_LIVE_TURN_MESSAGE });
    roomId = pid;
    actorName = "GenkiAI";
    principalId = t.principalId;
    askSeat = t.kind;
    attribution = t.attribution;
    logFields = t.logFields;
    principalStill = t.principalLive;
    dropPrincipal = t.dropPrincipal;
    consumer = { liveConsumer: t.turnLive, opened: t.opened };
  } else return json(res, 400, { code: "bad_session", message: "genkiai-mail needs a staff:<id> or studio:<project> session key (run it inside a seat)" });
  const pUser = principalId ? deps.db.getUserById(principalId) : null;
  if (!pUser || !isGenkiAIAdmin(pUser, deps.cfg)) {
    log.info("mail cap refused: turn principal is not a GenkiAI admin", { ...logFields, hasPrincipal: principalId !== null });
    return json(res, 403, { code: "not_admin_host", message: NOT_ADMIN_HOST_MESSAGE });
  }
  const input = mailCapInput(body);
  if ("error" in input) return json(res, 400, { code: "bad_request", message: input.error });
  timing.longWait = true; // 确认卡阻塞到发起人作答
  const current = await relayAdmin.mailCapOf(input.tenant);
  if (!consumer.liveConsumer()) return json(res, 409, { code: "no_live_turn", message: MAIL_NO_LIVE_TURN_MESSAGE });
  const bind = bindCardToResponse(consumer, res, seat?.machine ?? null);
  const principal = { id: pUser.id, name: pUser.name };
  let answeredBy: { name: string; id: string | null } | null = null;
  const { ask: opened, answer } = humanAsk(timing, () => deps.asks.registerLocal({
    projectId: roomId,
    question: mailCapCardText(actorName, principal, input.tenant, input.cap, current),
    header: "邮箱 · Mail cap",
    options: [
      { label: MAIL_CAP_APPLY, description: "照上面改" },
      { label: "Don't apply", description: "不改" },
    ],
    multiSelect: false,
    liveConsumer: bind.liveConsumer,
    machine: bind.machine,
    ...(askSeat !== undefined ? { seat: askSeat } : {}),
    ...(attribution ? { attribution } : {}),
    audience: [principal.id],
    onAnswered: (by) => {
      answeredBy = by;
    },
  }));
  bind.onAbandoned(() => void deps.asks.withdraw(opened.id, withdrawalReason("this card was withdrawn because the genkiai-mail call that opened it was dropped.")));
  const picked = (await answer).trim();
  const by = answeredBy as { name: string; id: string | null } | null;
  if (picked.startsWith("EXPIRED:")) return json(res, 403, { code: "declined", message: "The mail cap card was withdrawn; nothing was changed." });
  if (!by || by.id !== principal.id) {
    const dropped = dropPrincipal();
    log.warn("mail cap card answered by someone other than the turn principal — treated as declined", { ...logFields, principal: principal.id, by: by?.id ?? null, dropped: dropped ? 1 : 0 });
    return json(res, 403, { code: "declined", message: `Someone other than ${principal.name} answered the mail cap card, so nothing was changed. Only ${principal.name} can confirm it.` });
  }
  if (picked !== MAIL_CAP_APPLY) return json(res, 403, { code: "declined", message: `${principal.name} did not confirm the mail cap change; nothing was changed. Do not retry unless they ask.` });
  if (!principalStill()) return json(res, 403, { code: "declined", message: `This turn is no longer ${principal.name}'s alone (someone else's message was folded in), so nothing was changed.` });
  const r = await relayAdmin.mailCap(input.tenant, input.cap, `mail-cap by ${pUser.email ?? pUser.name ?? pUser.id}: via genkiai-mail`);
  log.info("mail cap set", { tenant: input.tenant, cap: input.cap ?? "clear", userId: pUser.id, via: "seat", ...logFields, ok: r.ok, ...(r.ok ? {} : { code: r.code }) });
  return json(res, 200, r);
}

/** 上限确认卡正文：哪个 Space、现在多少（拿得到才写）、改成多少；只有发起人能确认。 */
function mailCapCardText(
  actorName: string,
  principal: { name: string },
  tenant: string,
  cap: number | null,
  current: { cap: number; tier: "standard" | "pro" | null; override: { cap: number } | null } | null,
): string {
  const tierLabel = current?.tier === "standard" ? "Standard" : current?.tier === "pro" ? "Pro" : null;
  const now = current
    ? `${current.cap}（${current.override ? "母舰覆盖 / override" : `档位上限 / plan cap${tierLabel ? ` · ${tierLabel}` : ""}`}）`
    : null;
  return [
    `「${actorName}」请求改 Space ${tenant} 的邮箱个数上限：`,
    `${actorName} asks to change the mailbox cap of Space ${tenant}:`,
    ``,
    ...(now ? [`现在 / Now: ${now}`] : []),
    `改为 / New: ${cap === null ? "撤销覆盖、回到档位上限（Standard 6 / Pro 20） / clear the override (back to the plan cap)" : String(cap)}`,
    ``,
    `已开的邮箱不受影响，上限只挡新开。Apply = 照改；Don't apply = 不改。只有 ${principal.name}（本轮发起人）能确认 —— 别人点了一律当不改。`,
  ].join("\n");
}

/** Assistant 席：发起人必须是主人；用主人的邮箱。 */
function admitStaffMail(deps: HttpDeps, sessionKey: string, body: Record<string, unknown> | null): MailAdmission {
  const seatKey = typeof body?.["seatKey"] === "string" ? (body["seatKey"] as string) : "";
  const staff = deps.staff.authSeat(sessionKey.slice("staff:".length), seatKey);
  if (!staff) return { ok: false, status: 403, code: "stale_seat", message: "staff seat key mismatch — run genkiai-mail from inside the assistant's own turn" };
  if (!deps.staff.askContextOf(staff.id, seatKey)) return { ok: false, status: 409, code: "no_live_turn", message: MAIL_NO_LIVE_TURN_MESSAGE };
  const ownerId = staff.ownerUserId ?? "";
  // 发起人（Assistant 席）：起轮那组消息的真人作者，轮内并入别人的话就撤（seat.ts chatPrincipal，与云浏览器同一份）
  const principalId = deps.staff.browserTurnOf(staff.id, seatKey)?.principal ?? null;
  const owner = ownerId ? deps.db.getUserById(ownerId) : null;
  if (!owner || principalId !== ownerId) {
    log.info("mail refused: not the owner's turn", { staffId: staff.id, hasPrincipal: principalId !== null });
    return { ok: false, status: 403, code: NOT_PRINCIPAL_TURN, message: "This Assistant's mailbox belongs to its owner and is usable only in a turn the owner started (and nobody else joined). Tell whoever asked that the owner needs to ask." };
  }
  const person = { id: owner.id, name: owner.name };
  return {
    ok: true,
    caller: {
      roomId: `staff:${staff.id}`,
      actorName: staff.name,
      principal: person,
      owner: person,
      roomShared: (deps.db.getStaff(staff.id)?.teamIds?.length ?? 0) > 0,
      // T312 ③ · 读者是谁：Assistant 席 + 它这一轮（与项目席的 {projectId, turnId, seat} 同口径，mail read by seat 据此署名、按轮去重）
      logFields: { staffId: staff.id, seat: "assistant", ...(deps.staff.browserTurnOf(staff.id, seatKey)?.turnId ? { turnId: deps.staff.browserTurnOf(staff.id, seatKey)!.turnId } : {}) },
      principalStill: () => deps.staff.browserTurnOf(staff.id, seatKey)?.principal === ownerId,
      dropPrincipal: () => {
        const dropped = deps.staff.dropBrowserPrincipal(staff.id);
        if (dropped) log.info("staff turn principal dropped (mail card answered by someone else)", { staffId: staff.id, principal: dropped });
      },
      sendConsumer: () => deps.staff.askContextOf(staff.id, seatKey),
    },
  };
}

/** 项目席的「这一轮」：nonce 指的那一轮、且是人起的聊天轮（对话席 origin `chat` / 引擎席 `mention`）；否则 null（⇒ 409 no_live_turn）。
 *  邮箱准入与 `genkiai-mail cap` 共用。 */
interface ProjectMailTurn {
  kind: "chat" | "engine";
  turnId: string;
  /** 本轮单一发起人（多人一组 / 并入别人的话 ⇒ null） */
  principalId: string | null;
  attribution: ServerAskAttribution;
  currentTurn: () => BrowserTurn | null;
  turnLive: () => boolean;
  principalLive: () => boolean;
  opened: () => () => void;
  dropPrincipal: () => string | null;
  logFields: Record<string, string>;
}

/**
 * T351 · `genkiai-panel` 的准入事实（panel/routes.ts `admitPanelCaller` 的输入）。每一项现查。
 * 项目席的「人发起的聊天轮」与邮箱同一个判据（`projectMailTurn`：对话席 origin `chat`、引擎席 `engine-chat`，本轮 nonce 对得上）。
 */
function panelAdmitFacts(deps: HttpDeps, resolveProject: (pid: string) => unknown): PanelAdmitFacts {
  return {
    projectExists: (pid) => !!resolveProject(pid),
    projectTurn: (pid, turnKey) => {
      const t = projectMailTurn(deps, pid, turnKey);
      if (!t) return null;
      // 对话席的行内回复轮（T350）钉在任务面；引擎席被 @ 的聊天轮恒在主对话
      const taskPage = t.kind === "chat" && deps.hub.chatSeatRoomOf(pid) === TASK_ROOM;
      return { seat: t.kind, taskPage, principalId: t.principalId };
    },
    actingHuman: (pid) => deps.hub.actingHumanOf(pid),
    staffTurn: (staffId, seatKey) => {
      const staff = deps.staff.authSeat(staffId, seatKey);
      if (!staff) return "stale_seat";
      const ctx = deps.staff.askContextOf(staff.id, seatKey);
      if (!ctx) return "no_live_turn";
      return { taskPage: ctx.taskPage, askerId: ctx.askerId ?? null, ownerId: staff.ownerUserId ?? null };
    },
    person: (userId) => {
      const u = deps.db.getUserById(userId);
      return u ? { id: u.id, name: u.name, lang: u.lang ?? "en", demo: isDemoUser(u) } : null;
    },
    lastPlatform: (room, userId) => {
      // 这个人在这间房最近一条消息来自哪个端（`chat.send` 写的 `meta.platform`）。只看尾部一页：再往前的不代表他现在用的端
      const mine = deps.db.messagesTail(room, 200).filter((m) => m.authorId === userId && typeof m.meta?.["platform"] === "string").at(-1);
      return mine ? (mine.meta!["platform"] as string) : null;
    },
  };
}

function projectMailTurn(deps: HttpDeps, pid: string, turnKey: string): ProjectMailTurn | null {
  // 发起人（项目席）：nonce 指的那一轮的 browserFor —— 对话席 ChatTurnRegistry.browserTurnOf、引擎席 ProjectSessionManager.engineBrowserTurn
  //（两席起轮时按整组未读 principalOfMessages 定、并入别人的话即撤；与 BrowserAccess.turnOf 同序同源）
  const chatTurn = deps.chatTurns.browserTurnOf(pid, turnKey);
  const engineTurn = chatTurn ? null : deps.sessions.engineBrowserTurn(pid, turnKey);
  const kind: "chat" | "engine" | null = chatTurn ? "chat" : engineTurn ? "engine" : null;
  const turn = chatTurn ?? engineTurn;
  if (!kind || !turn) return null;
  const attribution: ServerAskAttribution = kind === "chat" ? deps.chatTurns.attributionOf(turnKey) : deps.sessions.askAttributionOf(pid);
  if (attribution.origin !== (kind === "chat" ? "chat" : "engine-chat") || !turn.turnId) return null;
  const turnId = turn.turnId;
  const principalId = turn.principal ?? null;
  const currentTurn = (): BrowserTurn | null => (kind === "chat" ? deps.chatTurns.browserTurnOf(pid, turnKey) : deps.sessions.engineBrowserTurn(pid, turnKey));
  return {
    kind,
    turnId,
    principalId,
    attribution,
    currentTurn,
    turnLive: () => currentTurn()?.turnId === turnId,
    principalLive: () => {
      const t = currentTurn();
      return !!t && t.turnId === turnId && !!principalId && t.principal === principalId;
    },
    opened: () => {
      if (kind === "chat") deps.chatTurns.askOpened(turnKey);
      else deps.sessions.engineAskOpened(pid);
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        if (kind === "chat") deps.chatTurns.askClosed(turnKey);
        else deps.sessions.engineAskClosed(pid);
      };
    },
    dropPrincipal: () => (kind === "chat" ? deps.chatTurns.dropBrowserPrincipal(turnKey) : deps.sessions.dropBrowserPrincipal(pid)),
    logFields: { projectId: pid, turnId, seat: kind },
  };
}

/** 项目席：本轮发起人 + 本轮绑定的邮箱（没绑过 ⇒ 选择卡）。 */
async function admitProjectMail(deps: HttpDeps, timing: HttpTiming, seat: SeatCaller | null, pid: string, body: Record<string, unknown> | null): Promise<MailAdmission> {
  const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : "";
  const t = projectMailTurn(deps, pid, turnKey);
  if (!t) return { ok: false, status: 409, code: "no_live_turn", message: MAIL_NO_LIVE_TURN_MESSAGE };
  const { kind, turnId, principalId, attribution, turnLive, principalLive, opened, logFields } = t;
  const pUser = principalId ? deps.db.getUserById(principalId) : null;
  if (!principalId || !pUser) {
    log.info("mail refused: project turn has no single principal", logFields);
    return { ok: false, status: 403, code: NOT_PRINCIPAL_TURN, message: "This turn has no single person behind it (messages from several people were read together, or someone else's message joined it), so no mailbox is open to it." };
  }
  const principal = { id: pUser.id, name: pUser.name };
  const bindingOf = (): TurnMailBinding | null => (kind === "chat" ? deps.chatTurns.mailBindingOf(pid, turnKey) : deps.sessions.engineMailBinding(pid, turnKey));
  const setBinding = (b: TurnMailBinding): boolean => (kind === "chat" ? deps.chatTurns.setMailBinding(pid, turnKey, turnId, b) : deps.sessions.setEngineMailBinding(pid, turnId, b));
  const mail = deps.mail;
  if (!mail) return { ok: false, status: 503, code: "mail_unavailable", message: "Mail is not available on this Studio." };
  let binding = bindingOf();
  if (!binding) {
    // 本轮第一次：选择卡（同一轮并发 / 重来的调用等同一张）
    const flightKey = `${pid}\u0000${turnKey}\u0000${turnId}`;
    let flight = mailPicksInFlight.get(flightKey);
    if (!flight) {
      const admin = isSpaceAdmin(pUser, deps.cfg, deps.db);
      const visible = deps.db.usersForProject(pid).map((u) => ({ id: u.id, name: u.name }));
      const candidates = mail.pickCandidates(visible, principal, admin);
      if (candidates.length === 0) {
        return {
          ok: false,
          status: 404,
          code: "no_mailbox",
          message: admin ? "Nobody visible in this project has an active mailbox." : `${principal.name} has no active mailbox — they can set one up under Plugins › Mail (non-admins can only use their own).`,
        };
      }
      flight = (async (): Promise<MailPickOutcome> => {
        const r = await mail.pickMailbox({ roomId: pid, actorName: "GenkiAI", principal, seat: kind, attribution, logFields, candidates, liveConsumer: turnLive, machine: seat?.machine ?? null, opened });
        if (!r.ok) {
          setBinding({ withdrawn: true });
          log.info("project turn mail closed: mailbox pick card not answered by the principal", { ...logFields, principal: principalId, reason: r.reason });
          const why = r.reason === "other_answered" ? "someone other than the turn's principal answered the mailbox card" : r.reason === "not_picked" ? "no mailbox was picked on the card" : "the mailbox card was withdrawn";
          return { ok: false, status: 403, code: NOT_PRINCIPAL_TURN, message: `Mail is closed for the rest of this turn: ${why}.` };
        }
        if (!principalLive() || !setBinding({ userId: r.pick.id })) {
          return { ok: false, status: 403, code: NOT_PRINCIPAL_TURN, message: "The turn changed while the mailbox card was open (it ended, or someone else's message joined it)." };
        }
        if (r.pick.id !== principalId) log.info("project turn bound another member's mailbox (admin pick)", { ...logFields, principal: principalId, mailboxOwner: r.pick.id });
        else log.info("project turn bound the principal's own mailbox", { ...logFields, principal: principalId });
        return { ok: true, userId: r.pick.id };
      })().finally(() => mailPicksInFlight.delete(flightKey));
      mailPicksInFlight.set(flightKey, flight);
    }
    timing.longWait = true; // 选择卡阻塞到发起人作答
    const outcome = await flight;
    if (!outcome.ok) return outcome;
    binding = { userId: outcome.userId };
  }
  if ("withdrawn" in binding) {
    return { ok: false, status: 403, code: NOT_PRINCIPAL_TURN, message: "Mail is closed for the rest of this turn (the mailbox card was answered by someone else, withdrawn, or left unpicked)." };
  }
  // 每次现核绑定的那位：账号还在、发起人仍是管理员（用别人的时）、那位仍在本项目可见
  const ownerId = binding.userId;
  const ownerUser = deps.db.getUserById(ownerId);
  const stillAllowed =
    !!ownerUser && (ownerId === principalId || (isSpaceAdmin(pUser, deps.cfg, deps.db) && deps.db.usersForProject(pid).some((u) => u.id === ownerId)));
  if (!ownerUser || !stillAllowed) return { ok: false, status: 404, code: "no_mailbox", message: "The mailbox picked for this turn is no longer available to it." };
  const owner = { id: ownerUser.id, name: ownerUser.name };
  return {
    ok: true,
    caller: {
      roomId: pid,
      actorName: "GenkiAI",
      principal,
      owner,
      roomShared: true,
      seat: kind,
      attribution,
      logFields,
      principalStill: () => {
        const b = bindingOf();
        return principalLive() && !!b && "userId" in b && b.userId === ownerId;
      },
      dropPrincipal: () => {
        const dropped = t.dropPrincipal();
        if (dropped) log.info("project turn principal dropped (mail card answered by someone else)", { ...logFields, principal: dropped });
      },
      sendConsumer: () => (turnLive() ? { liveConsumer: turnLive, opened } : null),
    },
  };
}

const MEMORY_TOOL_OPS = new Set(["recall", "remember", "forget", "update_profile"]);

/** T270 · 删项目收尾行最多等后台 .trash 清理多久（Ethan 2026-09-29「有上限地等」；历史 purge 17–1002 ms）。 */
const PURGE_SETTLE_MS = 1_500;
/** T318 · 删除跑过这么久还没收尾 ⇒ 恰一次 WARN `project delete still running`（历史 141–255 ms；proc.reap 的上限是 60 s）。冒烟经环境变量缩短。 */
const PROJECT_DELETE_STUCK_MS = Number(process.env["STUDIO_PROJECT_DELETE_STUCK_MS"] ?? "") || 30_000;

/** T237 · genkiai-memory MCP 的后端：seatKey 验身 → 必须是 Aide（有主人）→ 平台记忆服务。 */
async function handleInternalStaffMemory(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, timing: HttpTiming): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const sessionKey = typeof body?.["sessionKey"] === "string" ? (body["sessionKey"] as string) : "";
  const seatKey = typeof body?.["seatKey"] === "string" ? (body["seatKey"] as string) : "";
  const tool = typeof body?.["tool"] === "string" ? (body["tool"] as string) : "";
  // T270 · 慢行定位字段：哪只席位（Aide 只有寥寥几只，基数有界 —— 不抹）、哪个工具、记忆服务占了多少。
  // 从前这条路由的慢行只有 path/ms，4 s 的 recall 分不清是平台慢还是本地排队。
  let staffId = "";
  let upstreamMs = 0;
  timing.slowFields = () => ({
    ...(staffId ? { staffId } : {}),
    op: MEMORY_TOOL_OPS.has(tool) ? tool : "unknown",
    upstreamMs,
    localMs: Date.now() - timing.t0 - upstreamMs,
  });
  if (!sessionKey.startsWith("staff:")) return json(res, 400, { code: "bad_session", message: "staff sessionKey required" });
  const staff = deps.staff.authSeat(sessionKey.slice("staff:".length), seatKey);
  if (!staff) return json(res, 403, { code: "stale_seat", message: "staff seat key mismatch" });
  staffId = staff.id;
  if (!deps.staff.memoryEnabledFor(staff)) return json(res, 403, { code: "no_memory", message: "this seat has no long-term memory" });
  const args = body?.["args"] && typeof body["args"] === "object" ? (body["args"] as Record<string, unknown>) : {};
  const out = await deps.staff.memoryTool(staff, tool, args);
  upstreamMs = out.upstreamMs;
  return json(res, 200, { ok: out.ok, text: out.text });
}

// 与 shared/types.ts GateId、bin/ask-user-server.mjs z.enum 三处同步（漏改 = MCP 层拒调）
const GATE_IDS = new Set(["A", "B", "C", "design", "develop", "verify", "deploy", "maintain"]);

/** 阶段门禁长轮询：入口先做合法性校验（越阶请求立即拒，模型自纠），合法则挂起等人批。 */
async function handleInternalGate(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, timing: HttpTiming, seat: SeatCaller | null): Promise<void> {
  const body = await readJson(req);
  const sessionKey = typeof body?.sessionKey === "string" ? body.sessionKey : "";
  const gate = String(body?.gate ?? "");
  const summary = String(body?.summary ?? "").trim();
  if (!sessionKey || !GATE_IDS.has(gate) || !summary) {
    return json(res, 400, { code: "bad_request", message: "sessionKey/gate/summary required" });
  }
  const projectId = sessionKey.startsWith("studio:") ? sessionKey.slice(7) : "";
  const record = projectId ? deps.registry.get(projectId) : null;
  if (!record) return json(res, 400, { code: "bad_session", message: `unknown sessionKey: ${sessionKey}` });
  // 与 /internal/ask 同款幽灵门卫（gate 卡被无主 CLI 挂起同样危险：批准会切阶段）
  if (!deps.sessions.hasLiveEngineTurn(projectId)) {
    return json(res, 409, { code: "no_live_turn", message: "no engine turn is running for this project — stale/orphaned CLI gate rejected" });
  }
  // 同 /internal/ask：项目级门卫挡不住"僵尸 MCP 撞上后来的某一轮"。gate 更要紧 —— 批准会切阶段。
  if (!deps.sessions.isCurrentEngineKey(projectId, typeof body?.turnKey === "string" ? body.turnKey : null)) {
    return json(res, 403, { code: "bad_turn_key", message: "stale or missing GENKIAI_TURN_KEY — this gate did not come from the project's current engine session" });
  }
  if (record.isMain) {
    return json(res, 200, { answer: "REJECTED: The main repository has no phase gates; it lives in MAINTAIN permanently." });
  }
  const allowed = deps.phase.gateAllowed(record, gate as GateId);
  if (!allowed.ok) {
    // 立即回球给模型（不打扰人）：说明为何非法，模型据此自纠
    return json(res, 200, { answer: `REJECTED: ${allowed.reason}` });
  }
  // **gate summary 也归指令类**（bugfind #1 同族，清单外我自己判定的一处）：
  // 它是人做批准决定的**唯一依据**，而批准会切阶段、不可逆 —— 截断它等于让人基于残缺信息
  // 点下 Approve，比 cron 那条还难发现（人不会知道自己少读了半页）。
  // 和 ask 一样把校验前移到入口：phase_gate 是 MCP 调用、有返回值，模型看得到这个 400。
  const summaryCheck = checkInstruction(summary, "The gate summary");
  if (!summaryCheck.ok) return json(res, 400, { code: "too_long", message: summaryCheck.message });
  // gate 只从引擎席发起（上面两道门卫已判过）——来源就是那一轮的身份
  // A4-1 · gate 只从引擎席发起（上面两道门卫已判过）⇒ 发起人把手走引擎注册表；别人替发起人批准/反馈时在 ws-hub 当场撤（review 第 21 轮 ②）
  const ask = humanAsk(timing, () => deps.asks.registerGate(sessionKey, gate as GateId, summaryCheck.value, deps.sessions.askAttributionOf(projectId), res, seat?.machine ?? null, { principal: () => deps.sessions.engineBrowserTurn(projectId)?.principal ?? null, drop: () => deps.sessions.dropBrowserPrincipal(projectId) }));
  if (!ask) return json(res, 400, { code: "bad_session", message: `unknown sessionKey: ${sessionKey}` });
  // B41 · gate 只从引擎席发起：同 ask 的宿主腿（挂起豁免停滞判死，响应终结即收线重新武装）。
  {
    deps.sessions.engineAskOpened(projectId);
    let gateClosed = false;
    const gateDone = (): void => {
      if (gateClosed) return;
      gateClosed = true;
      deps.sessions.engineAskClosed(projectId);
    };
    res.on("close", gateDone);
    res.on("finish", gateDone);
  }
  // 不 end —— 挂起等 Approve / Request changes
}

// ── uploads ──────────────────────────────────────────────────────────────

/**
 * T232 · push-updates 慢行的本地分段：preflight / 发布脚本自报各步（status/revparse/archive/gzip/list/upload/copy/target）/
 * spawn（脚本进程总时长减各步之和 = node 起动 + 参数解析等）/ rest（路由层余量：body 解析、缓存失效等）。
 * 各段之和恒等于 localMs —— 读日志的人不用再猜"剩下的时间去哪了"。
 */
export function pushUpdatesStages(local: LocalTiming, localMs: number): Record<string, number> {
  const script = local.scriptStages ?? {};
  const scriptSum = Object.values(script).reduce((a, b) => a + b, 0);
  const spawn = Math.max(0, local.publishMs - scriptSum);
  const rest = Math.max(0, localMs - local.preflightMs - local.publishMs);
  return { preflight: local.preflightMs, ...script, spawn, rest };
}

/**
 * uploads 分区附件取回（项目房与 staff/aide 房共用；`ownerId` 是 uploads 子目录名 = 房间 key）。
 * 图片/PDF/文本 inline 直显，其余强制下载；文本一律 text/plain + nosniff（杜绝 html/svg 注入执行）。
 */
/**
 * 慢行字段与上传同形（`uploadSlowFields`）：kind 按扩展名归的闭集类型，bytes = 文件大小，stages 只数字、各段之和 = 行上的 ms。
 * open = 请求进来到文件批过（含路由）；read = 等读盘（含接入端链路）；drainWait = 写缓冲满了等客户端收走（`sendMeteredStream`）；rest 兜余量。
 * 所以 1 s 以上的附件 GET 从一行就能分清文件大、读盘慢还是客户端收得慢。行上的 ms 算到整个文件写完，大文件慢是常态。文件名正文不进行。
 * 结果：打不开 ⇒ 行上 status 404（kind other、bytes 0）；传到一半断开 ⇒ 也出一行（`timing.onAborted`），带 `aborted: client_closed | read_error`。
 */
async function serveUploadedAttachment(deps: HttpDeps, ownerId: string, url: URL, res: ServerResponse, timing: HttpTiming): Promise<void> {
  // 2-6：新端给 `?id=`；2-6 之前发布的端给 `?path=`（新记录里就是 id，端上缓存的旧消息里是服务端绝对路径）—— 认法只在 attachments.ts（容错读）
  const id = attachmentIdOf(deps.cfg.uploadsDir, ownerId, { id: url.searchParams.get("id") ?? undefined, path: url.searchParams.get("path") ?? undefined });
  let size = 0;
  let kind: UploadKind = "other";
  let openMs: number | null = null;
  let sent: SendMeter | null = null;
  let aborted = false;
  timing.onAborted = () => {
    aborted = true;
  };
  timing.slowFields = () => {
    const now = Date.now();
    const drainWait = sent ? sent.drainWait + (sent.pausedAt === null ? 0 : now - sent.pausedAt) : 0;
    const read = sent ? Math.max(0, now - sent.startedAt - drainWait) : 0;
    return {
      ...uploadSlowFields(timing, kind, size, { open: openMs ?? now - timing.t0, read, drainWait }),
      ...(aborted ? { aborted: sent?.readFailed ? "read_error" : "client_closed" } : {}),
    };
  };
  // 拆分 1-6：读流经分区的身份（身份只按服务端算出的分区路径选，不按请求给的选）
  const partition = resolve(deps.cfg.uploadsDir, ownerId);
  let real = "";
  let ident: UnitFileIdent;
  try {
    // T157 (6b) · 同一条包含校验（root = 该房间的 uploads 分区，经接入端 realpath / stat）
    const f = await openAttachment(deps.cfg.uploadsDir, ownerId, id ?? "");
    real = f.real;
    size = f.size;
    ident = f.ident;
  } catch {
    return json(res, 404, { code: "no_file", message: "File not found" });
  }
  const viewType = ATTACHMENT_VIEW_TYPES[extname(real).toLowerCase()];
  res.writeHead(200, {
    "content-type": viewType ?? "application/octet-stream",
    "content-length": size,
    "x-content-type-options": "nosniff",
    "content-disposition": `${viewType ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(basename(real))}`,
    // 鉴权资源禁缓存：浏览器缓存不按 Authorization 分键，同机换账号会命中
    // 前一账号的缓存副本绕过可见性检查（RN 图片缓存对 Vary 也不可靠）
    "cache-control": "private, no-store",
  });
  openMs = Date.now() - timing.t0;
  kind = uploadKind(real);
  sent = sendMeteredStream(res, unitFsFor(partition).readStream(real, ident));
}

type SendMeter = { startedAt: number; drainWait: number; pausedAt: number | null; readFailed: boolean };

/** `sendStream` 加一份下行账：管道因写缓冲满暂停读流（`pause`）到响应 `drain` 之间记进 drainWait，发送期间其余时间是在等读盘；读流出错记 readFailed。 */
export function sendMeteredStream(res: ServerResponse, src: Readable): SendMeter {
  const meter: SendMeter = { startedAt: Date.now(), drainWait: 0, pausedAt: null, readFailed: false };
  src.once("error", () => {
    meter.readFailed = true;
  });
  src.on("pause", () => {
    meter.pausedAt ??= Date.now();
  });
  res.on("drain", () => {
    if (meter.pausedAt === null) return;
    meter.drainWait += Date.now() - meter.pausedAt;
    meter.pausedAt = null;
  });
  sendStream(res, src);
  return meter;
}

/** 读流交给已写好头的响应：流出错 ⇒ 断开连接；客户端先断 ⇒ 销毁读流（关 fd、不再向接入端要块）—— `.pipe` 只解开、不销毁源。 */
function sendStream(res: ServerResponse, src: Readable): void {
  pipeline(src, res, () => {});
}

/** /doc 的正文：从批过身份的那一份流式读（`readStream(real, ident)`，S1·TOCTOU 见 fs-contain.ts）；超过 READ_FILE_MAX_BYTES ⇒ 抛（调用方按空文档）。 */
async function readApprovedText(fs: UnitFs, f: ContainedFile): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of fs.readStream(f.real, f.ident) as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > READ_FILE_MAX_BYTES) throw new Error(`document is larger than ${READ_FILE_MAX_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * 2026-09-09 · **口述转写**（`POST /api/projects/<id>/voice/dictate`，请求体 = 裸音频字节）。
 *
 * 与录音上传刻意不同：音频**不进项目附件区**，只落一个临时文件、转写完立刻删 —— 这条链的产物是
 * 客户端输入框里的一段草稿，不是一份要留档的录音。回执只有 `{ text }`（空串 = 这段没录到人说话）。
 * 转写本身在平台（同一把网关 key、同一份每日预算台账），所以预算 / 无 key / 平台不可达的语义与通话逐条相同。
 */
/**
 * 2026-09-17 · `GET|PUT /api/me/auto-input`：Auto-Input 预设列表（跟人走）。
 * GET ⇒ `{ ok, items, version, scope }`；PUT `{ items, baseVersion }` ⇒ 200 `{ ok:true, items, version }`，或 **200** `{ ok:false, conflict:true, items, version }`
 * （另一台设备先写了：带平台当前值回去，客户端把自己那一步套上去再交 —— 用 200 而不是 409 是为了让共享 `api.req` 把正文原样交回，
 * 它对非 2xx 只留 code / message）。平台不可达 ⇒ 503 `voice_platform`（客户端拿本机缓存只读显示）；形状不对 ⇒ 400。
 */
async function handleAutoInput(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, user: { id: string; email?: string | null }): Promise<void> {
  if (!deps.autoInput) return json(res, 503, { code: "unavailable", message: "Auto-Input presets are not available on this Studio." });
  try {
    if (req.method === "GET") {
      const doc = await deps.autoInput.get(user);
      return json(res, 200, { ok: true, ...doc });
    }
    const body = (await readJson(req)) as Record<string, unknown> | null;
    requireSessionNow(deps, req, user.id); // 2026-10-30 自节点 review#7 · 读完体再认一次人：空当里票被收 / 人被删 ⇒ 401，不写
    const items = normalizeAutoInputItems(body?.["items"]);
    if (!items) return json(res, 400, { code: "bad_request", message: "items must be an array of strings" });
    const rawBase = body?.["baseVersion"];
    const baseVersion = typeof rawBase === "number" && Number.isInteger(rawBase) && rawBase >= 0 ? rawBase : undefined;
    const out = await deps.autoInput.set(user, items, baseVersion);
    return json(res, 200, out.ok ? { ok: true, ...out.doc } : { ok: false, conflict: true, ...out.doc });
  } catch (err) {
    // 正文本身的错（跨站 text/plain ⇒ 415、超 2 MB ⇒ 413）与认人的 401 交回外层统一映射：这里兜成 502 会把「客户端的错」记成「平台坏了」
    if (err instanceof UnsupportedBodyError || err instanceof PayloadTooLargeError || err instanceof AuthError) throw err;
    const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (err instanceof VoicePlatformError) {
      log.warn("auto-input presets request refused", { userId: user.id, status: err.status, code: err.code, err: message });
      return json(res, err.status === 503 || err.status === 502 || err.status === 400 ? err.status : 502, { code: err.code, message });
    }
    log.warn("auto-input presets request failed", { userId: user.id, err: message });
    return json(res, 502, { code: "auto_input", message });
  }
}

/**
 * 2026-09-17 · `GET /api/me/meeting-budget` ⇒ `{ ok:true, budget: VoiceWeekBudget | null, opening: string | null }`。
 * `budget` null = 这台 Studio 不设会议额度（无平台通道 / 老平台没有 week 一格）——客户端照常开场、HUD 不显示「本周还剩」。
 * `opening`（第三版）= 平台签的开场授权（本周还开得了才有）：客户端只搬运，随 `meeting.submit.openedWith` 交回。
 * 平台不可达 ⇒ 502 / 503（客户端当「不知道」处理：照常开场，服务端转写前还会再核一次）。不缓存：每次开场都要看最新的账。
 */
/**
 * Teams 参会 ·「我的声音」的四个口（meetbot/my-voice.ts）。`userId` 是登录的这个人：这里没有任何一格能指到别人。
 *   GET    /api/meetbot/voice          这台 Studio 提供不提供、我的音色的状态
 *   POST   /api/meetbot/voice?lang=…   交一段朗读样本并训练（等训练完才回，十几秒）。再交一次 = 重录
 *   DELETE /api/meetbot/voice          删掉我的音色记录和试听
 *   GET    /api/meetbot/voice/sample   用我的音色合成的那段试听（wav）
 * 这个人不能用「我的声音」（`MyVoicesDeps.mayUse`，现在只有 owner 能用）⇒ 状态、训练、试听回 403 `meetbot_voice_owner_only`。删除不挡：只删他自己的。
 */
async function handleMyVoice(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, url: URL, userId: string, path: string): Promise<void> {
  const voices = deps.myVoices ?? null;
  const fail = (err: unknown): void => {
    if (err instanceof AuthError) throw err; // `requireSessionNow` 的 401 原样交给外层，不折成 500
    if (err instanceof MyVoiceError) return json(res, err.responseStatus, { code: err.code, message: err.message });
    log.warn("my voice request failed", { path, method: req.method, by: userId, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    json(res, 424, { code: "meetbot_voice_failed", message: "The voice request failed. Try again." });
  };
  try {
    if (path === MEETBOT_MY_VOICE_SAMPLE_PATH) {
      if (req.method !== "GET") return json(res, 405, { code: "method_not_allowed", message: "Method not allowed" });
      const file = voices?.samplePath(userId) ?? null;
      if (!file) return json(res, 404, { code: "meetbot_voice_no_sample", message: "There is no preview of your voice." });
      const bytes = await platformFs.readFile(file); // 试听落 dataDir：控制面自己的目录
      // 这是这个人的声音：不让浏览器和中间的缓存留着
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(bytes.length), "cache-control": "private, no-store" });
      res.end(bytes);
      return;
    }
    if (req.method === "GET") return json(res, 200, voices ? voices.view(userId) : { available: false, voice: { state: "none" } });
    if (req.method !== "POST" && req.method !== "DELETE") return json(res, 405, { code: "method_not_allowed", message: "Method not allowed" });
    // 拒收发生在读 body 之前：回完就把请求掐掉，别让半截 body 吊着连接（与声纹那条同款收尾）
    const rejectEarly = (status: number, code: string, message: string): void => {
      json(res, status, { code, message });
      if (req.method === "POST") setTimeout(() => req.destroy(), 60);
    };
    if (!voices?.available()) return rejectEarly(404, "meetbot_voice_unavailable", "Voice cloning is not available on this Studio.");
    if (req.method === "DELETE") return json(res, 200, voices.remove(userId));
    const lang = meetBotVoiceLang(url.searchParams.get("lang"));
    if (!lang) return rejectEarly(400, "meetbot_voice_lang", "Say which language the recording is in.");
    // **先准入，再收字节**：这个人此刻不能录（在训练、次数用完、槽位满了、名额满了）⇒ 一个字节都不落盘。
    // 准入占一个名额（整台 Studio 同时最多 2 个），所以同时在收的上传也只有这么多
    let ticket: MyVoiceTicket;
    try {
      ticket = voices.begin(userId);
    } catch (err) {
      if (err instanceof MyVoiceError) return rejectEarly(err.responseStatus, err.code, err.message);
      throw err;
    }
    let trained = false;
    try {
      // 自己的上限（火山的上传上限），不吃 200MB 那条通用的。落点在 Studio 的临时区（不在数据目录里）。
      // 收字节有时限：到点 `streamToFile` 回 408、等写的那一头关上、删掉文件再回来，之后下面的 finally 才放名额
      const size = await streamToFile(req, res, ticket.rawPath, platformFs, { capBytes: MEETBOT_VOICE_CAP_BYTES, deadlineMs: MY_VOICE_UPLOAD_MS });
      if (size === null) return; // 超限（413）或超时（408）：已经回过话
      if (size === 0) return json(res, 400, { code: "empty", message: "The recording came out empty" });
      // 读完体再认一次人：收字节的空当里票被收 / 人被删 ⇒ 401，不训练（下面的 finally 放名额、删文件）
      requireSessionNow(deps, req, userId);
      trained = true; // 从这里起由 `train` 收尾（它成功失败都放名额、删文件）
      // 转码和训练还要十几秒：送出声音之前、落表之前，`train` 各再问一遍登录还有没有效
      const stillSignedIn = (): boolean => {
        try {
          requireSessionNow(deps, req, userId);
          return true;
        } catch {
          return false;
        }
      };
      return json(res, 200, await voices.train(ticket, lang, stillSignedIn));
    } finally {
      if (!trained) voices.abandon(ticket); // 上传断了、空的、超限、票被收了：名额放回去，收到的字节删掉
    }
  } catch (err) {
    fail(err);
  }
}

async function handleMeetingBudget(deps: HttpDeps, res: ServerResponse, user: { id: string; email?: string | null }): Promise<void> {
  res.setHeader("cache-control", "private, no-store");
  if (!deps.meetingBudget) return json(res, 200, { ok: true, budget: null, opening: null });
  try {
    const r = await deps.meetingBudget(user);
    return json(res, 200, { ok: true, budget: r?.week ?? null, opening: r?.opening ?? null });
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (err instanceof VoicePlatformError) {
      log.warn("meeting budget lookup refused", { userId: user.id, status: err.status, code: err.code, err: message });
      return json(res, err.status === 503 || err.status === 502 ? err.status : 502, { code: err.code, message });
    }
    log.warn("meeting budget lookup failed", { userId: user.id, err: message });
    return json(res, 502, { code: "meeting_budget", message });
  }
}

/**
 * **Assistant 回复朗读**（`POST /api/projects/staff%3A<staffId>/voice/speech`，体 `{ text, part }`）。
 * 200 = 这一段的 mp3（`audio/mpeg`），头 `X-Speech-Parts`（总段数）与 `X-Speech-Cache`（hit / miss），不让任何一层缓存。
 * 失败 = `{ code, message }`：400 `speech_bad_request` / 413 `speech_too_long` / 416 `speech_part_range` / 422 `speech_empty` /
 * 402 `speech_budget` / 503 `speech_unavailable` / 502 `speech_failed`（voice/speech.ts）。
 */
async function handleSpeech(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, user: { id: string; email?: string | null }, timing: HttpTiming, recheck: () => void): Promise<void> {
  let upstreamMs = 0;
  timing.slowFields = () => ({ upstreamMs, localMs: Date.now() - timing.t0 - upstreamMs });
  if (!deps.speech) {
    req.resume();
    return json(res, 503, { code: "speech_unavailable", message: "Read aloud is unavailable: this Studio has no platform voice service configured." });
  }
  const body = await readJson(req);
  recheck(); // 读完体、合成（要花钱）之前再认一次人 + 房间仍可见：空当里票被收 / 被移出 ⇒ 401 / 404 原样答
  try {
    const out = await deps.speech.part(user, body);
    upstreamMs = out.upstreamMs;
    res.writeHead(200, {
      "content-type": "audio/mpeg",
      "content-length": String(out.audio.length),
      "cache-control": "no-store",
      "x-speech-parts": String(out.parts),
      "x-speech-cache": out.cache,
    });
    res.end(out.audio);
  } catch (err) {
    if (err instanceof SpeechError) {
      // 失败时平台那一跳也有耗时：不带的话 http slow 把它全记成 localMs（11-26 四次 502 都是 upstreamMs:0）
      if (err.upstreamMs !== undefined) upstreamMs = err.upstreamMs;
      return json(res, err.status, { code: err.code, message: redactSecrets(err.message).slice(0, 300) });
    }
    log.warn("speech request failed", { userId: user.id, err: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200) });
    return json(res, 502, { code: "speech_failed", message: "Could not read this reply aloud. Try again." });
  }
}

async function handleDictationPrepare(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, user: { id: string; email?: string | null }): Promise<void> {
  req.resume(); // Preparation carries no audio and cannot transcribe or charge.
  if (!deps.prepareDictation) return json(res, 409, { code: "dictation_unsupported", message: "This Studio needs an update before it can safely retry transcription. Audio was not submitted." });
  try {
    const take = await deps.prepareDictation({ id: user.id, email: user.email });
    res.setHeader("cache-control", "private, no-store");
    return json(res, 200, { ok: true, take });
  } catch (err) {
    if (err instanceof VoicePlatformError) return json(res, err.status, { code: err.code, message: err.message });
    return json(res, 502, { code: "voice_upstream", message: "Could not prepare transcription. Audio was not submitted." });
  }
}

async function handleDictate(deps: HttpDeps, req: IncomingMessage, res: ServerResponse, user: { id: string; email?: string | null }, timing: HttpTiming, retrySafe = false, recheck?: () => void): Promise<void> {
  // T306 · 慢行拆上游与本地，进门就挂上：没走到平台就答掉的（超限 413、转码排队后本地拒）upstreamMs 是 0、整段都是本地。
  // 平台往返一报回来（失败也报）就换成真数；本地 = 收体写盘 + 读体 / 转码 + 回包
  let upstreamMs = 0;
  timing.slowFields = () => ({ upstreamMs, localMs: Date.now() - timing.t0 - upstreamMs });
  if (!deps.dictate) return json(res, 503, { code: "voice_platform", message: "Dictation is unavailable: this Studio has no platform voice service configured." });
  const takeId = retrySafe ? req.headers["x-genkiai-dictation-take"] : undefined;
  if (retrySafe && (typeof takeId !== "string" || !/^[a-f0-9]{48}$/.test(takeId))) {
    req.resume();
    return json(res, 400, { code: "dictation_invalid", message: "A recording retry receipt is required. Audio was not submitted." });
  }
  if (deps.dictationBusy?.(user.id, typeof takeId === "string" ? takeId : undefined)) {
    req.resume();
    return json(res, 429, { code: "dictation_inflight", message: "2 of your recordings are still being transcribed. Your recording is kept — try again when one of them finishes." });
  }
  // 2026-09-16 · web 口述交上来的是 MediaRecorder 的 webm/opus（Safari 是 mp4/aac）：临时文件后缀要跟着真实容器走，
  // 下游 `dictationMime(file)` 按后缀回填 mime，平台再按 mime 选 audio.format —— 从前一律 .m4a 会把 webm 当 m4a 交上去。
  const ctype = (req.headers["content-type"] ?? "").toString().toLowerCase();
  const ext = ctype.includes("wav") ? "wav" : ctype.includes("webm") ? "webm" : ctype.includes("ogg") || ctype.includes("opus") ? "ogg" : ctype.includes("mpeg") || ctype.includes("mp3") ? "mp3" : "m4a";
  // 文件名带随机段：`pid + 毫秒` 在"两个人同一毫秒各交一段"时会撞，撞了就是一方读到另一方的音频、
  // 另一方的 finally 把文件删掉（同一进程内两发口述完全可能同毫秒到达）。
  const filePath = resolve(tmpdir(), `genkiai-dictate-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.${ext}`);
  const size = await streamToFile(req, res, filePath, platformFs, { capBytes: DICTATE_CAP_BYTES }); // 口述临时文件落 os.tmpdir()：控制面自己的
  // 超限：413 已发出，但**半截的临时文件已经落在 tmpdir 里了** —— 这条路也要收拾干净
  // （上传那条的落点是项目附件区、有别的清理口径；口述这条只有这里会碰它）。
  if (size === null) return void (await unlink(filePath).catch(() => {}));
  // 2026-10-30 自节点 review#11 · 收完音频、送转写（要花钱）之前再认一次人（路由层传进来的 memberNow / roomNow）：空当里票被收 / 被移出 ⇒ 临时文件收掉、401 / 404 原样答
  try {
    recheck?.();
  } catch (err) {
    await unlink(filePath).catch(() => {});
    throw err;
  }
  try {
    const onUpstream = (ms: number) => void (upstreamMs = ms);
    const text = await deps.dictate({ file: filePath, user: { id: user.id, email: user.email }, ...(typeof takeId === "string" ? { takeId } : {}), onUpstream });
    res.setHeader("cache-control", "private, no-store");
    return json(res, 200, { ok: true, text });
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (err instanceof VoicePlatformError) return json(res, err.status, { code: err.code, message });
    return json(res, 502, { code: "voice_upstream", message });
  } finally {
    await unlink(filePath).catch(() => {});
  }
}

async function handleUpload(deps: HttpDeps, projectId: string, req: IncomingMessage, res: ServerResponse, rawName: string, timing: HttpTiming, beforeFinalize?: () => void): Promise<void> {
  // T295 · 分段账只上慢行（与 bug/file、skill 导入的 stages 同形）：从前这条慢行只有通用字段，答不出慢在客户端上传、写盘（含接入端链路）
  // 还是收尾。prepare = 请求进来到分区就绪（含路由）；receive / drainWait / flush 见 `StreamMeter`；finalize = 定模式；rest 兜回执与余量，
  // 各段之和 = 行上的 ms。bytes 是收到的字节数（超限 / 中断也如实）。kind 是按扩展名归的闭集类型（`uploadKind`）；文件名正文不进行（高基数，也是用户内容）。
  const meter = newStreamMeter();
  const laps = { prepare: 0, finalize: 0 };
  const kind = uploadKind(rawName);
  timing.slowFields = () => uploadSlowFields(timing, kind, meter.bytes, streamStages(meter, laps));
  const dir = resolve(deps.cfg.uploadsDir, projectId);
  // 附件由席位用户起的 CLI 读；平台进程 umask 不可依赖（租户机实测 077 ⇒ 子目录 700 / 文件 600，席位 Read 附件必 EACCES）。
  // 与 engine/mcp-config.ts 同一纪律：写完显式定模式 —— 两态的模式口径只在 attachments.ts 一处（W7 决议 41 ①：隔离开着
  // 分区归根助手建、Studio 不 mkdir / 不 chmod、缺席 ⇒ 503；文件 640）。
  try {
    await prepareUploadPartition(dir);
  } catch (err) {
    if (err instanceof UploadPartitionMissingError) return json(res, 503, { code: err.code, message: "This room has no uploads partition yet (unit not provisioned) — try again after the host finishes provisioning" });
    throw err;
  }
  // 2-6：回执只带 id（`attachmentRef`），不带落盘路径
  const entry = uploadEntry(rawName);
  const filePath = resolve(dir, entry.id);
  // 拆分 1-6：落盘经分区的身份（`unitFsFor(dir)`）
  laps.prepare = Date.now() - timing.t0;
  let size: number | null;
  try {
    size = await streamToFile(req, res, filePath, unitFsFor(dir), { meter });
    if (size === null) return; // 超限：413 已发出，文件已收掉
    // 2026-10-30 自节点 review#8 · 收完流、定稿之前再认一次人 + 项目可见（路由层传进来的 memberNow）：空当里票被收 / 被移出 ⇒ 刚落的文件收掉、401 / 404 原样答
    try {
      beforeFinalize?.();
    } catch (err) {
      await unitFsFor(dir).rm(filePath, { force: true }).catch(() => undefined);
      throw err;
    }
    const tFinalize = Date.now();
    await finalizeUploadFile(filePath);
    laps.finalize = Date.now() - tFinalize;
  } catch (err) {
    throw withoutUploadName(err, entry.id);
  }
  json(res, 200, attachmentRef({ id: entry.id, name: entry.name, mime: req.headers["content-type"] ?? "application/octet-stream", size }));
}

// ── 分片上传（2026-09-08 Ethan：web 传一个不到 200MB 的文件撞 `413 Payload Too Large`，页是 **cloudflare** 回的——
// 主站经 Cloudflare 暴露，CF 对单个请求体有 100MB 上限（Free / Pro），服务端自己的 200MB 上限根本没轮到）。
// 客户端对超过阈值的文件切成 32MB 一片顺序发：begin（申报 name / mime / size ⇒ uploadId）→ part（index 递增、服务端只认下一片、
// 追加写进同一个临时文件）→ finish（校验总长 = 申报长度 ⇒ 原子 rename 落到与单请求上传**同一个**落点 / 同一份响应）；abort 或
// 一小时没动静 ⇒ 临时文件清掉。会话绑定「作用域 + 发起用户」：别人的 uploadId 一律 404。项目附件与 Library 共用这套，只有 begin / finish 的落点不同。 ──
/** 口述音频的请求体上限。两端录的是 16 kHz 单声道 ~24 kbps ⇒ 25 MB 远超 `DICTATION_MAX_MS` 那 10 分钟，
 *  只是挡住"拿别的东西当口述发上来"。真正的模型侧上限在平台（`TRANSCRIBE_MAX_AUDIO_BYTES`）。 */
const DICTATE_CAP_BYTES = 25 * 1024 * 1024;
const UPLOAD_PART_CAP_BYTES = 64 * 1024 * 1024;
const CHUNK_SESSION_TTL_MS = 60 * 60 * 1000;
interface ChunkScope {
  key: string;
  userId: string;
  /** 2026-10-30 自节点 review#8 · 收尾（finish）落盘之前再认一次人 / 资源可见性：抛 AuthError ⇒ 整单作废（临时文件收掉）、401 / 404 原样答 */
  recheck?: () => void;
  /** 建临时落点（可抛 LibraryFolderError 等，由路由层收口）。`dir` = 目标子目录（Library 用；项目附件忽略）。
   *  2026-09-24 uid 隔离：共享域的落点在域用户目录里 ⇒ begin / finish / abort 可以是 async，`fs` 给出写 tmpPath 用的身份。 */
  begin: (name: string, mime: string, dir: string) => ChunkTarget | Promise<ChunkTarget>;
}
interface ChunkTarget {
  tmpPath: string;
  /** 写 tmpPath 的 fs（拆分 1-6 / 1-7 起必填：uploads 分区 / 库根 / 域目录各按自己的路径经 unitFsFor 选身份） */
  fs: UnitFs;
  finish: (size: number) => object | Promise<object>;
  abort: () => void | Promise<void>;
}
interface ChunkSession {
  id: string;
  scopeKey: string;
  userId: string;
  tmpPath: string;
  fs: UnitFs;
  /** begin 申报的文件名归出的闭集类型（`uploadKind`）：片与收尾的慢行带它，文件名正文不存 */
  kind: UploadKind;
  received: number;
  parts: number;
  size: number;
  touchedAt: number;
  /** R8-CQ-4 · 有一片正在落盘：同一会话的下一片 / finish 一律 409（`index !== parts` 是同步判定，挡不住并发同号片） */
  busy: boolean;
  finish: (size: number) => object | Promise<object>;
  abort: () => void | Promise<void>;
}
/** R8-CQ-4 · 每人同时存活的分片上传会话上限（只有 > 48 MB 的文件走分片；正常并发远低于此）。 */
export const CHUNK_SESSIONS_PER_USER_MAX = 8;
/** abort 可能是 async（域用户助手）：定时清扫 / 出错丢弃不等它，也不让拒绝冒成 unhandled。 */
function abortChunkSession(s: ChunkSession): void {
  void Promise.resolve()
    .then(() => s.abort())
    .catch(() => undefined);
}
const chunkSessions = new Map<string, ChunkSession>();
/** review #22 #2 · 每人正在 `scope.begin` 里等着的 begin 数：计数在 await 之前、登记在之后，并发 begin 不占名额就都能过闸 */
const chunkBeginsInFlight = new Map<string, number>();

function sweepChunkSessions(now = Date.now()): void {
  for (const [id, s] of chunkSessions) {
    if (now - s.touchedAt > CHUNK_SESSION_TTL_MS) {
      chunkSessions.delete(id);
      abortChunkSession(s);
    }
  }
}

/**
 * 最近一条队友发言（真人或同域建议，`isTeamVoice`）：按页往回翻，不受尾窗大小限制 —— 一轮建议回复后面跟着 30 条以上的
 * AI / 系统行时，固定尾窗就看不到那条建议了，建议回环闸跟着失效（T293 review F4）。翻到第一条就停。
 */
const TEAM_VOICE_PAGE = 200;
export function latestTeamVoice(db: Pick<StudioDb, "messagesTail" | "messagesBefore">, projectId: string): ChatMessage | undefined {
  let page = db.messagesTail(projectId, TEAM_VOICE_PAGE);
  while (page.length > 0) {
    const hit = page.filter((m) => m.kind === "text" && isTeamVoice(m)).at(-1);
    if (hit) return hit;
    if (page.length < TEAM_VOICE_PAGE) return undefined;
    page = db.messagesBefore(projectId, page[0]!.id, TEAM_VOICE_PAGE);
  }
  return undefined;
}

/**
 * review#2 major：清理不能只靠「下一次分片请求进来才扫一遍」——空闲的会话要按时清；进程重启后内存表没了，盘上的 `.part-*` / `.upload-*`
 * 没人认领 ⇒ 按 mtime 超过 TTL 直接删（两种前缀都是本模块 / libraryUploadTarget 自己起的隐藏临时文件，正常上传结束时不会留下）。
 * 启动时扫一次 + 每 10 分钟一次（unref，不拖住进程退出）。项目附件只看 uploads 根下一层的分区目录；Library 递归。
 */
const CHUNK_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
export async function sweepOrphanUploadTemps(uploadsDir: string, libraryRoots: string | readonly string[], now = Date.now(), ttlMs = CHUNK_SESSION_TTL_MS): Promise<number> {
  let removed = 0;
  const live = new Set([...chunkSessions.values()].map((s) => s.tmpPath));
  // 拆分 1-6：uploads 根与各分区都是租户树 ⇒ 经 unitFsFor（根一个身份、每个分区按自己的路径选身份）
  const tryRemove = async (fs: UnitFs, path: string): Promise<void> => {
    if (live.has(path)) return;
    try {
      const st = await fs.stat(path);
      if (!st.isFile() || now - st.mtimeMs < ttlMs) return;
      await fs.rm(path, { force: true }).catch(() => undefined);
      removed += 1;
    } catch {
      /* 已不在 */
    }
  };
  try {
    const rootFs = unitFsFor(uploadsDir);
    if (await rootFs.exists(uploadsDir)) {
      for (const part of await rootFs.readdir(uploadsDir)) {
        const dir = resolve(uploadsDir, part.name);
        const partFs = unitFsFor(dir);
        let names: string[] = [];
        try {
          names = (await partFs.stat(dir)).isDirectory() ? (await partFs.readdir(dir)).map((e) => e.name) : [];
        } catch {
          names = [];
        }
        for (const n of names) if (n.startsWith(".part-")) await tryRemove(partFs, resolve(dir, n));
      }
    }
  } catch {
    /* uploads 根读不了：下次再扫 */
  }
  // 2026-09-24 uid 隔离：库根是平台的，域目录归域用户 ⇒ 每个根按 `unitFsFor(root)` 选身份走（关着 = 平台直碰，行为同前）
  const walk = async (fs: UnitFs, dir: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    let names: string[] = [];
    try {
      names = (await fs.readdir(dir)).map((e) => e.name);
    } catch {
      return;
    }
    for (const n of names) {
      const full = resolve(dir, n);
      if (n.startsWith(".upload-")) {
        if (live.has(full)) continue;
        try {
          const st = await fs.stat(full);
          if (!st.isFile() || now - st.mtimeMs < ttlMs) continue;
          await fs.rm(full, { force: true }).catch(() => undefined);
          removed += 1;
        } catch {
          /* 已不在 */
        }
        continue;
      }
      if (n.startsWith(".")) continue;
      try {
        if ((await fs.stat(full)).isDirectory()) await walk(fs, full, depth + 1);
      } catch {
        /* 跳过 */
      }
    }
  };
  // 2026-09-17 共享域：域目录里的 `.upload-*` 与 Library 同一套临时文件纪律，一并递归扫（roots = [libraryRoot, ...域目录]）
  for (const root of typeof libraryRoots === "string" ? [libraryRoots] : libraryRoots) {
    if (!root) continue;
    const fs = unitFsFor(root);
    try {
      if (await fs.exists(root)) await walk(fs, root, 0);
    } catch (err) {
      // 决议 33：exists 只吞 ENOENT / ENOTDIR；某个域的助手不通 / 权限不对 ⇒ 记一笔、下次再扫，别中断其它根
      log.warn("orphan upload temp sweep skipped a root", { root, err: String(err) });
    }
  }
  return removed;
}

/** 2026-09-17 · 当前全部域目录（只含盘上真存在的）——孤儿临时文件清扫的额外根。
 *  清扫器是定时器，绝不能抛：deps 缺 db（离线冒烟 / 桩化 deps，codex 复审后 smoke:project-code 实撞）或 listDomains 抛 ⇒ 当作没有域。 */
async function domainUploadRoots(deps: Partial<Pick<HttpDeps, "cfg" | "db">>): Promise<string[]> {
  const out: string[] = [];
  if (!deps.cfg || typeof deps.db?.listDomains !== "function") return out;
  let domains: Array<{ id: string }> = [];
  try {
    domains = deps.db.listDomains();
  } catch {
    return out;
  }
  for (const d of domains) {
    try {
      const dir = domainDir(deps.cfg!, d.id);
      // 拆分 1-7：在不在按父目录（sharedRoot）的身份问（domainDirExists）
      if (await domainDirExists(dir)) out.push(dir);
    } catch {
      /* 库里的 id 不合形状（不该发生）：跳过，不让清扫器整体失败 */
    }
  }
  return out;
}

let chunkSweepTimer: NodeJS.Timeout | null = null;
function ensureChunkSweeper(deps: HttpDeps): void {
  if (chunkSweepTimer) return;
  const run = (): void => {
    sweepChunkSessions();
    void domainUploadRoots(deps).then((domainRoots) => sweepOrphanUploadTemps(deps.cfg.uploadsDir, [deps.cfg.libraryRoot, ...domainRoots])).then(
      (removed) => {
        if (removed) log.info("orphan upload temps removed", { removed });
      },
      (err: unknown) => log.warn("orphan upload sweep failed", { err: String(err) }),
    );
  };
  run();
  chunkSweepTimer = setInterval(run, CHUNK_SWEEP_INTERVAL_MS);
  chunkSweepTimer.unref();
}

function projectChunkScope(deps: HttpDeps, projectId: string, userId: string): ChunkScope {
  return {
    key: `project:${projectId}`,
    userId,
    begin: async (rawName, mime) => {
      const dir = resolve(deps.cfg.uploadsDir, projectId);
      await prepareUploadPartition(dir); // W7 · 与单请求上传同一份两态口径（分区缺席 ⇒ handleChunkedUpload 回 503）
      // 拆分 1-6：临时文件 / 原子改名 / 定模式 / 清理全经分区的身份（`unitFsFor(dir)`）
      const fs = unitFsFor(dir);
      const tmpPath = resolve(dir, `.part-${newId("up")}`);
      return {
        tmpPath,
        fs,
        finish: async (size) => {
          // 与单请求上传同一个落点命名、同一份回执（2-6：只带 id）
          const entry = uploadEntry(rawName);
          const filePath = resolve(dir, entry.id);
          try {
            await fs.rename(tmpPath, filePath);
            await finalizeUploadFile(filePath);
          } catch (err) {
            throw withoutUploadName(err, entry.id);
          }
          return attachmentRef({ id: entry.id, name: entry.name, mime: mime || "application/octet-stream", size });
        },
        abort: () => fs.rm(tmpPath, { force: true }).catch(() => undefined),
      };
    },
  };
}

function libraryChunkScope(root: string, userId: string): ChunkScope {
  return {
    key: `library:${root}`,
    userId,
    // review#2 major：dir 必须从 begin 带进来——从前写死 ""，嵌套目录里选的大文件会静默落到库根
    begin: async (name, _mime, dir) => {
      const up = await libraryUploadTarget(root, dir, name);
      return {
        tmpPath: up.tmpPath,
        fs: up.fs,
        finish: async (size) => {
          const committed = await up.commit();
          bumpLibraryFolderRevision();
          return { ...(await libraryTree(root)), uploaded: { name: basename(committed.path), size } };
        },
        abort: () => up.abort(),
      };
    },
  };
}

/** 2026-09-17 共享域的分片上传作用域：key 按域 id 命名空间化（与 library / project 会话绝不串台）；落点 domainUploadTarget，commit 后 bump 域修订号。 */
function domainChunkScope(root: string, domainId: string, userId: string): ChunkScope {
  return {
    key: `domain:${domainId}`,
    userId,
    begin: async (name, _mime, dir) => {
      const up = await domainUploadTarget(root, dir, name);
      return {
        tmpPath: up.tmpPath,
        fs: up.fs,
        finish: async (size) => {
          const committed = await up.commit();
          bumpDomainRevision();
          return { ...(await domainTree(root)), uploaded: { name: basename(committed.path), size } };
        },
        abort: () => up.abort(),
      };
    },
  };
}

async function handleChunkedUpload(action: string, req: IncomingMessage, res: ServerResponse, url: URL, scope: ChunkScope, timing: HttpTiming): Promise<void> {
  sweepChunkSessions();
  const reject = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): void => {
    json(res, status, { code, message, ...extra });
    setTimeout(() => req.destroy(), 60);
  };
  if (action === "begin") {
    const name = url.searchParams.get("name") ?? "file.bin";
    const mime = url.searchParams.get("mime") ?? "application/octet-stream";
    const size = Number(url.searchParams.get("size") ?? "");
    // T295 · begin 的慢行也带 kind 与 bytes（申报的整个文件），分段：prepare = 请求进来到备好落点之前；partition = 备分区与临时落点
    // （远程分区要经接入端）；rest 兜回执与余量。早退（400 / 413 / 429）的行照样带这几格，没跑到的段记 0。
    const laps = { prepare: 0, partition: 0 };
    timing.slowFields = () => uploadSlowFields(timing, uploadKind(name), Number.isFinite(size) && size > 0 ? size : 0, laps);
    if (!Number.isFinite(size) || size <= 0) return reject(400, "bad_size", "Say how large the file is");
    if (size > UPLOAD_CAP_BYTES) return reject(413, "too_large", `File exceeds the ${uploadCapLabel(UPLOAD_CAP_BYTES)} limit`);
    // R8-CQ-4 · 每人同时存活的会话有上限（否则 begin 不限量，内存表与盘上 .part-* 只受 1 小时 TTL 约束）
    // review #22 #2 · 在途的 begin 也算名额，且在 await 之前同步占上（finally 里退还；退还与下面的登记同步相接，中间没有空档）
    const pending = chunkBeginsInFlight.get(scope.userId) ?? 0;
    let live = pending;
    for (const s of chunkSessions.values()) if (s.userId === scope.userId) live += 1;
    if (live >= CHUNK_SESSIONS_PER_USER_MAX) return reject(429, "too_many_uploads", `You already have ${live} uploads in progress — finish or cancel one first`);
    laps.prepare = Date.now() - timing.t0;
    const tPartition = Date.now();
    chunkBeginsInFlight.set(scope.userId, pending + 1);
    let target: Awaited<ReturnType<ChunkScope["begin"]>>;
    try {
      target = await scope.begin(name, mime, url.searchParams.get("dir") ?? "");
      laps.partition = Date.now() - tPartition;
    } catch (err) {
      if (err instanceof UploadPartitionMissingError) return reject(503, err.code, "This room has no uploads partition yet (unit not provisioned) — try again after the host finishes provisioning");
      throw err;
    } finally {
      const left = (chunkBeginsInFlight.get(scope.userId) ?? 1) - 1;
      if (left > 0) chunkBeginsInFlight.set(scope.userId, left);
      else chunkBeginsInFlight.delete(scope.userId);
    }
    const id = newId("upl");
    chunkSessions.set(id, { id, scopeKey: scope.key, userId: scope.userId, tmpPath: target.tmpPath, fs: target.fs, kind: uploadKind(name), received: 0, parts: 0, size, touchedAt: Date.now(), busy: false, finish: target.finish, abort: target.abort });
    return json(res, 200, { uploadId: id, partCap: UPLOAD_PART_CAP_BYTES });
  }
  const id = url.searchParams.get("uploadId") ?? "";
  const session = chunkSessions.get(id);
  if (!session || session.scopeKey !== scope.key || session.userId !== scope.userId) return reject(404, "no_upload", "Unknown upload — start again");
  // T295 · 认得会话的每一支（abort / 409 / 400）慢行都带 kind 与已收到的 bytes；part / finish 下面换成各自的分段账
  timing.slowFields = () => uploadSlowFields(timing, session.kind, session.received, {});
  const drop = (): void => {
    chunkSessions.delete(session.id);
    abortChunkSession(session);
  };
  if (action === "abort") {
    drop();
    return json(res, 200, { ok: true });
  }
  // R8-CQ-4 · 一次只许一片在途：并发的同号片会都过 `index !== parts`（received / parts 在 await 之后才加），交错追加进同一个临时文件
  if (session.busy) return reject(409, "part_in_flight", "Another part of this upload is still being received", { received: session.received, parts: session.parts });
  if (action === "part") {
    const index = Number(url.searchParams.get("index") ?? "");
    if (index !== session.parts) return reject(409, "bad_part", `Expected part ${session.parts}`, { received: session.received, parts: session.parts });
    session.touchedAt = Date.now();
    let size: number | null;
    session.busy = true;
    // T295 · 一片的分段账（与单发上传同形，见 handleUpload）：片是追加写进同一个临时文件，没有定模式那一段 ⇒ finalize 恒 0
    const meter = newStreamMeter();
    const laps = { prepare: Date.now() - timing.t0, finalize: 0 };
    timing.slowFields = () => uploadSlowFields(timing, session.kind, meter.bytes, streamStages(meter, laps));
    try {
      // 每片上限按**申报的大小**余量算（申报 ≤ 2 GB 已在 begin 判过）：落盘字节永远到不了申报之外。
      // 超限时先把会话摘出表再回 413：否则收到 413 立刻 finish 会撞上还 busy 的会话（409 part_in_flight，不是 404）
      size = await streamToFile(req, res, session.tmpPath, session.fs, { capBytes: Math.min(UPLOAD_PART_CAP_BYTES, session.size - session.received), append: true, onOverflow: () => chunkSessions.delete(session.id), meter });
    } catch (err) {
      drop();
      throw err;
    } finally {
      session.busy = false;
    }
    if (size === null) {
      drop(); // 超限：413 已发出
      return;
    }
    session.received += size;
    session.parts += 1;
    session.touchedAt = Date.now();
    return json(res, 200, { received: session.received, parts: session.parts });
  }
  if (action === "finish") {
    if (session.received !== session.size) return reject(400, "incomplete", `Received ${session.received} of ${session.size} bytes`, { received: session.received, parts: session.parts });
    chunkSessions.delete(session.id);
    // T295 · 收尾的分段账（同一套慢行字段）：prepare = 请求进来到这里；stat = 按盘上实数核长度；finish = 落点的收尾
    // （rename + 定模式，Library / 共享域还有目录树）；rest 兜回执与余量，各段之和 = 行上的 ms。bytes = 整个文件的字节数。
    const laps = { prepare: Date.now() - timing.t0, stat: 0, finish: 0 };
    timing.slowFields = () => uploadSlowFields(timing, session.kind, session.received, laps);
    try {
      // R8-CQ-4 · 收尾前按盘上实数再核一次：和申报不符（不该发生 —— 在途片已被 busy 挡住）就整单作废，不让 ref.size 说假话
      const tStat = Date.now();
      const onDisk = (await session.fs.stat(session.tmpPath)).size;
      laps.stat = Date.now() - tStat;
      if (onDisk !== session.size) {
        abortChunkSession(session);
        return reject(409, "size_mismatch", `The stored file has ${onDisk} bytes, expected ${session.size} — start the upload again`);
      }
      scope.recheck?.(); // review#8 · 空当里票被收 / 人被删 / 被移出 ⇒ 不落盘（catch 里收掉临时文件）
      const tFinish = Date.now();
      const ref = await session.finish(session.received);
      laps.finish = Date.now() - tFinish;
      return json(res, 200, ref);
    } catch (err) {
      abortChunkSession(session);
      throw err;
    }
  }
  return reject(404, "not_found", "Not found");
}

/** T295 · `streamToFile` 的分段账（只喂上传慢行）。三段不重叠：receive = 开始收到请求体收完、扣掉反压暂停（客户端上传慢 ⇒ 它大）；
 *  drainWait = 写端没 drain 而暂停收的累计（写盘 / 接入端链路慢 ⇒ 它大）；flush = 请求体收完到写流 end 回调（尾部落盘）。
 *  bytes = 已收到的字节数（超限 / 中断也如实）。 */
type StreamMeter = { bytes: number; receive: number; drainWait: number; flush: number };

function newStreamMeter(): StreamMeter {
  return { bytes: 0, receive: 0, drainWait: 0, flush: 0 };
}

/** 流式收一段请求体的分段：prepare / receive / drainWait / flush / finalize 恒在（没跑到的段记 0）。 */
function streamStages(meter: StreamMeter, laps: { prepare: number; finalize: number }): Record<string, number> {
  return { prepare: laps.prepare, receive: meter.receive, drainWait: meter.drainWait, flush: meter.flush, finalize: laps.finalize };
}

/** 上传慢行的类型：按扩展名归进闭集（不信客户端上报的 mime），认不出 ⇒ other。只有这个值进行，文件名正文不进。 */
type UploadKind = "image" | "video" | "audio" | "pdf" | "text" | "archive" | "office" | "other";
const UPLOAD_KINDS: Record<string, UploadKind> = {
  ...Object.fromEntries([".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".heif", ".bmp", ".tif", ".tiff", ".svg"].map((e) => [e, "image" as const])),
  ...Object.fromEntries([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"].map((e) => [e, "video" as const])),
  ...Object.fromEntries([".mp3", ".m4a", ".wav", ".aac", ".flac", ".ogg", ".opus"].map((e) => [e, "audio" as const])),
  ".pdf": "pdf",
  ...Object.fromEntries([".txt", ".md", ".log", ".json", ".csv", ".yml", ".yaml", ".xml", ".html"].map((e) => [e, "text" as const])),
  ...Object.fromEntries([".zip", ".tar", ".gz", ".tgz", ".7z", ".rar"].map((e) => [e, "archive" as const])),
  ...Object.fromEntries([".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".key", ".pages", ".numbers"].map((e) => [e, "office" as const])),
};

function uploadKind(name: string): UploadKind {
  return UPLOAD_KINDS[extname(name).toLowerCase()] ?? "other";
}

/** T295 · fs 错误（本机 node:fs 与接入端回的错）的 message 里带着落点 `<时间戳>-<名>` = 文件名正文，上抛后会原样进 `request handler failed`。
 *  抛出前把它换成 `<upload>`（errno code 等其余字段不动），日志里不留名字。 */
function withoutUploadName(err: unknown, storedId: string): unknown {
  if (err instanceof Error && err.message.includes(storedId)) err.message = err.message.split(storedId).join("<upload>");
  const e = err as { path?: unknown; dest?: unknown } | null;
  for (const k of ["path", "dest"] as const) if (e && typeof e[k] === "string" && (e[k] as string).includes(storedId)) e[k] = (e[k] as string).split(storedId).join("<upload>");
  return err;
}

/** 上传慢行的 `kind` + `bytes` + `stages`（一层、只数字）：rest 兜余量，各段之和 = 行上的 ms。 */
function uploadSlowFields(timing: HttpTiming, kind: UploadKind, bytes: number, stages: Record<string, number>): { kind: UploadKind; bytes: number; stages: Record<string, number> } {
  const explained = Object.values(stages).reduce((a, b) => a + b, 0);
  return { kind, bytes, stages: { ...stages, rest: Math.max(0, Date.now() - timing.t0 - explained) } };
}

/**
 * 把请求体流式落到 `filePath`，返回字节数；**超限返回 null 并且已经回过 413**。
 *
 * 抽出来是因为声纹注册也要收一段原始音频，而它不属于任何项目的 uploads 区
 * （库按 team 存）。两条路共用同一份"不整段进内存 + 超限先回 413 再断连"的处理。
 * `onOverflow` 在 413 **发出之前**同步调用：客户端一看到 413 就可能发下一个请求，要作废的状态得先落定。
 */
async function streamToFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  fs: UnitFs,
  { capBytes = UPLOAD_CAP_BYTES, append = false, onOverflow, meter, deadlineMs }: { capBytes?: number; append?: boolean; onOverflow?: () => void; meter?: StreamMeter; deadlineMs?: number } = {},
): Promise<number | null> {
  // `deadlineMs`（「我的声音」的样本用，别的调用不给）：从这里算起到「字节全部落盘」的时限。到点 ⇒ 回 408、关掉写的那一头、掐掉请求，
  // **等写的那一头关上**之后删文件、回 null（与超限同一条出口）。体已经收完、只差落盘的那一刻到点也算超时：不会在时限之后才交出一个「收完了」的文件
  // 2026-09-24 uid 隔离 / 拆分 1-6：落点的身份由调用方显式给 —— 租户树（uploads 分区 / 库根 / 域目录）传 unitFsFor(…)，
  // 控制面自己的路径（声纹、口述临时文件）传 platformFs。不再有「不传 = node:fs 直写」的缺省：漏传在类型上就过不去。
  const out = fs.writeStream(filePath, { append });
  const discard = async (): Promise<void> => {
    await fs.rm(filePath, { force: true }).catch(() => undefined);
  };
  let size = 0;
  let overflow = false;
  let late = false;
  let deadline: NodeJS.Timeout | undefined;
  // 给了时限的那一条上传（「我的声音」的样本）：出错、超限、超时这三条不成功的出口，都等写的那一头**真的关上**才回去。
  // 调用方回去之后就放名额：名额管的是「同时有几份样本在落盘」，写的那一头还开着就不算完。落点是本机的文件（platformFs），销毁之后一定会关上，所以这里不设上限。
  // 别的上传不等（它们没有按名额管，落点也可能是远端的缝）
  const writerClosed = async (): Promise<void> => {
    if (deadlineMs === undefined || out.closed) return;
    if (!out.destroyed) out.destroy();
    await new Promise<void>((done) => out.once("close", () => done()));
  };
  const tStart = Date.now();
  // T295 · receive 在每个出口都结账（收完 / 超限 / 出错）：超限与中断的慢行也答得出慢在客户端上传，不全落进 rest
  let receiveClosed = false;
  const closeReceive = (): void => {
    if (!meter || receiveClosed) return;
    receiveClosed = true;
    meter.receive = Date.now() - tStart - meter.drainWait;
  };
  try {
    await new Promise<void>((resolveP, rejectP) => {
      if (deadlineMs !== undefined) {
        deadline = setTimeout(() => {
          if (overflow) return;
          overflow = true;
          late = true;
          closeReceive();
          if (!res.headersSent) json(res, 408, { code: "upload_timeout", message: "The upload took too long. Try again." });
          out.destroy();
          setTimeout(() => req.destroy(), 60);
          resolveP();
        }, deadlineMs);
      }
      req.on("data", (c: Buffer) => {
        if (overflow) return;
        size += c.length;
        if (meter) meter.bytes = size;
        if (size > capBytes) {
          overflow = true;
          closeReceive();
          onOverflow?.();
          json(res, 413, { code: "too_large", message: `File exceeds the ${uploadCapLabel(capBytes)} limit` });
          out.destroy();
          setTimeout(() => req.destroy(), 60);
          resolveP();
          return;
        }
        if (!out.write(c)) {
          req.pause();
          const tPause = Date.now();
          out.once("drain", () => {
            if (meter) meter.drainWait += Date.now() - tPause;
            req.resume();
          });
        }
      });
      req.on("end", () => {
        const tEnd = Date.now();
        closeReceive();
        // T295 grade #2 · 落点打不开 / 写失败的错可能晚于 end 才到（小请求体先收完）：end 的回调带着它 ⇒ 照样按失败走，不回 200
        out.end((err?: Error | null) => {
          if (late) return; // 时限已到：那一头已经在关了，这一发按超时走
          if (err) return rejectP(err);
          if (meter) meter.flush = Date.now() - tEnd;
          resolveP();
        });
      });
      req.on("error", rejectP);
      out.on("error", rejectP);
    });
  } catch (err) {
    clearTimeout(deadline);
    closeReceive();
    out.destroy();
    await writerClosed();
    await discard();
    throw err;
  }
  clearTimeout(deadline);
  if (overflow) {
    await writerClosed();
    await discard();
    return null;
  }
  return size;
}

// ── static ───────────────────────────────────────────────────────────────

async function serveStatic(distDir: string, path: string, res: ServerResponse): Promise<void> {
  if (!existsSync(distDir)) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<html><body style="background:#0B0D10;color:#E7EAEE;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;line-height:2"><div style="font-size:18px">GenkiAI Studio gateway is online</div><div style="color:#8A93A0;font-size:14px">The web client has not been built yet: <code>cd client && pnpm --filter @genkiai-studio/web build</code><br>For development, open Vite directly: <code>http://localhost:5173</code></div></div></body></html>`,
    );
    return;
  }
  const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
  // T157 (6b) · dist 里的 symlink 也不许带出去：与其它读出口同一条 realpath 包含校验，出界/不存在 = SPA 兜底。
  // web dist 是 Studio 自己的发布产物、不是租户树 ⇒ 显式平台直碰（经缝在远程形态下是 EXDEV，每个资源都会落到兜底的 index.html）
  let file: string;
  try {
    file = (await resolveInsideRoot(distDir, safe === "/" ? "index.html" : safe.replace(/^[/\\]+/, ""), { fs: platformFs })).real;
  } catch {
    file = join(distDir, "index.html");
  }
  res.writeHead(200, {
    "content-type": MIME[extname(file)] ?? "application/octet-stream",
    "cache-control": staticCacheControl(file),
  });
  createReadStream(file).pipe(res);
}

// ── helpers ──────────────────────────────────────────────────────────────

/** 设备输入白名单：kind 限定三类，button/rotate 限定 serve-sim 支持的取值，type 限长。 */
const DEVICE_BUTTONS = new Set(["home", "swipe_home", "app_switcher", "lock", "side_button", "siri"]);
const DEVICE_ORIENTATIONS = new Set(["portrait", "portrait_upside_down", "landscape_left", "landscape_right"]);
function isDeviceInputAllowed(kind: unknown, value: string): kind is "type" | "button" | "rotate" {
  if (kind === "type") return value.length > 0 && value.length <= 500;
  if (kind === "button") return DEVICE_BUTTONS.has(value);
  if (kind === "rotate") return DEVICE_ORIENTATIONS.has(value);
  return false;
}

function isLoopback(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress);
}

/** W3 · 内部 unix socket 的连接登记（main.ts 在内部 server 的 connection 事件上打标）。
 *  判据必须是**显式登记**而不是 `remoteAddress === undefined` —— 后者只是「不是 TCP」，
 *  任何将来新增的管道形态都会被它误放行（「判据少问一层」族）。 */
const internalSockConns = new WeakSet<object>();
export function markInternalSocket(sock: object): void {
  internalSockConns.add(sock);
}

/** 代理加的头：边缘 / relay 转发时写上、客户端摘不掉。带着其中任何一个的回环请求是「外面经代理进来的」，不是本机的内部调用方。 */
const PROXIED_REQUEST_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-forwarded-by"] as const;

/** 外面经代理进来的回环请求：本进程 relay-client 盖过隧道证据的（relay-proof.ts，权威判据），或带着代理头的（纵深）。 */
function isProxiedRequest(req: IncomingMessage): boolean {
  return isFromOwnRelayTunnel(req.headers as Record<string, unknown>) || PROXIED_REQUEST_HEADERS.some((name) => req.headers[name] !== undefined);
}

/** `/internal/*` 的第一关：内部 unix socket 的连接（接入端的 cb 桥转进来的），或**不是经代理进来的** loopback TCP。其余 = 外网来的，403 ——
 *  relay 隧道把公网请求从 127.0.0.1 送到这个口，回环地址本身不说明它是本机的。
 *  它只是 `admitInternal` 的第一步、**不是身份**：席位路由要席位 token，平台路由要平台调用方的 key（5-2：回环对端还可以是共享控制机上
 *  别的槽位）。 */
function isInternalPeer(req: IncomingMessage, allowPrivatePeers = false): boolean {
  if (internalSockConns.has(req.socket)) return true;
  if (isProxiedRequest(req)) return false;
  if (isLoopback(req)) return true;
  // 2026-10-30 自节点（Docker）· 记忆容器的开机回执（/internal/owner-notify）从 compose 网段来，不是回环：只在 node 形态放 RFC1918 / fc00::/7 的对端
  // 过第一道门，身份仍由第二步的平台 key 判；edge（Caddy）转进来的公网请求带 x-forwarded-*，上面一判已经拒掉，且 Caddyfile 剥掉两枚凭据头
  return allowPrivatePeers && isPrivateAddress(req.socket.remoteAddress);
}

/** RFC1918（10/8、172.16/12、192.168/16）与 IPv6 fc00::/7；IPv4 映射地址（`::ffff:…`）先剥前缀。 */
export function isPrivateAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/i, "");
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (m) {
    const [o1, o2] = [Number(m[1]), Number(m[2])];
    return o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168);
  }
  return /^f[cd][0-9a-f]{2}:/i.test(a);
}

/** 席位回调的身份（2-1）：会话 token 验过之后的归属 / 会话 / 机器 —— 处理者认它，不认请求体里自报的。 */
export interface SeatCaller {
  /** 项目 id 或 `staff:<id>`（= token 的 `p`）。 */
  scope: string;
  ch: string;
  machine: string;
}

type InternalAdmission = { ok: true; seat: SeatCaller | null } | { ok: false; status: 401 | 403 | 409; code: string; message: string };

function headerValue(req: IncomingMessage, name: string): string | null {
  const v = req.headers[name];
  return typeof v === "string" ? v : null;
}

/**
 * `/internal/*` 的**唯一**准入（2-1，威胁模型 S3 / S14）：
 * 1. 连接得是内部 socket，或不是经代理进来的回环（`isInternalPeer`）—— Studio 的 HTTP 口经 relay / Cloudflare 对外，token 不是从外网开门的
 *    理由：隧道进来的请求虽然从 127.0.0.1 到达，带着隧道证据 / 代理头 ⇒ 403，凭据对不对都不看。回环只是第一道门、**不是身份**
 *    （5-2：共享控制机上别的槽位也是回环对端）；
 * 2. 平台路由（`owner-notify`）只认平台调用方的 key（platform-caller.ts `x-genkiai-platform-token`），不过 ⇒ 401；cb 桥也不转（internal-routes.ts）；
 * 3. 其余要席位会话 token（验签 / 未过期 / 会话还活着），不过 ⇒ 401；「或」路由（browser-state）没有有效 token 时只在带着平台 key 时放行
 *    （处理者没有席位只做得了 save，`seat` 为 null）；
 * 4. 请求点名的归属必须就是 token 的归属，否则 403 —— 在任何处理者碰到项目之前，也不告诉调用方被点名的项目在不在。唯一的例外是标了
 *    `assistantProject` 的路由（Preview / Remote Instance）：Assistant 点名它可见的项目、且本轮对得上（`admitAssistantProjectCall`）也放行。
 * `ch` 只来自验过签的 token；接入端在 cb.request 上带的 `ch` 提示不参与（S14）。
 */
async function admitInternal(deps: HttpDeps, req: IncomingMessage, url: URL): Promise<InternalAdmission> {
  if (!isInternalPeer(req, !!deps.cfg?.node)) return { ok: false, status: 403, code: "forbidden", message: "loopback only" };
  const route = internalRouteOf(url.pathname);
  const platform = (): boolean => platformCallerValid(deps.platformCallerKey, headerValue(req, PLATFORM_TOKEN_HEADER));
  if (route?.credential === "platform") {
    return platform() ? { ok: true, seat: null } : { ok: false, status: 401, code: "platform_token_required", message: "this route is for the platform's own processes (x-genkiai-platform-token)" };
  }
  const authority = deps.seatTokens ?? seatTokens();
  const verdict = authority?.verify(headerValue(req, SEAT_TOKEN_HEADER)) ?? null;
  if (!verdict?.ok) {
    if (route?.credential === "seat-or-platform" && platform()) return { ok: true, seat: null };
    if (!verdict) return { ok: false, status: 401, code: "seat_tokens_unavailable", message: "this Studio cannot verify seat session tokens" };
    return { ok: false, status: 401, code: verdict.code, message: SEAT_TOKEN_REFUSAL_TEXT[verdict.code] };
  }
  const body = req.method === "POST" ? await readJson(req) : null;
  const wanted = route?.scopeOf({ body, query: url.searchParams }) ?? null;
  if (wanted !== null && wanted !== verdict.claims.p) {
    const asst = route?.assistantProject ? admitAssistantProjectCall(deps, req, verdict.claims.p, wanted, route.assistantProject) : null;
    if (!asst) return { ok: false, status: 403, code: "seat_scope_mismatch", message: "this seat session token belongs to another project or assistant than the one named in the request" };
    if (!asst.ok) return asst;
  }
  return { ok: true, seat: { scope: verdict.claims.p, ch: verdict.claims.ch, machine: verdict.claims.m } };
}

/** 2026-10-13 · Assistant 席的 seatKey（`GENKIAI_STAFF_KEY`）放在这个请求头里：genkiai-web 的 status / logs 是 GET，没有正文。 */
const STAFF_KEY_HEADER = "x-genkiai-staff-key";

/** 成员的 iPhone 插件房间（`iphone:<userId>`）的人面判据：`userId` 就是房间 id 里的那个人，而且房间此刻活着（他还在、还是这台 Studio 的成员、
 *  不是演示账号）。`/api/projects/iphone:<userId>/remote-assist/*` 与 `/emergency-stop` 只认它（Space 管理员没有例外）。 */
function isIphoneRoomOwner(deps: HttpDeps, room: string, userId: string): boolean {
  return parseIphoneRoom(room) === userId && iphoneRoomAlive(deps.db, room);
}

/**
 * `ask_user` 的 `phoneTakeover` 留不留：这只 Assistant 用得了主人的 iPhone 插件（`iphoneAllowedFor`：没有共享、也从没共享过）、
 * 这一轮是主人亲手发消息起的（`directTurnOf`；比 `admitIphoneSeat` 严：定时任务 / 续轮可以操作手机，但卡片不嵌画面）、主人的插件房间活着而且里面有一台已配对的主机
 * （待接入的不算；`roomHost`）。卡在这只 Assistant 的房里，只有没共享时才只有主人看得到。
 */
function iphoneTakeoverAllowed(deps: HttpDeps, staff: Staff, key: string): boolean {
  if (!staff.ownerUserId || !iphoneAllowedFor(staff)) return false;
  if (deps.staff.directTurnOf(staff.id, key) !== staff.ownerUserId) return false;
  try {
    const host = deps.remoteAssist?.roomHost(iphoneRoomOf(staff.ownerUserId)) ?? null;
    return !!host && !host.pending;
  } catch (err) {
    // 主机表读不出：卡照常弹，只是不带手机画面
    log.warn("phone takeover dropped: remote host table unreadable", { staffId: staff.id, err: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/**
 * Assistant 席用主人的 iPhone 插件：`/internal/remote/*` 点名自己的房（`staff:<id>`）时**唯一**的房间换算与准入（准入一次、`log` 长轮询等完再一次）。
 * 不是 Assistant 房、没有主人、主人的插件房间不活 ⇒ null（调用方回与不存在的项目同一个 404）。否则回主人的插件房间 id（之后每个动作都用它）与此刻的准入，
 * 全部成立才放：席位 token 的归属恰是这间房；这只 Assistant 没有共享、也从没共享过（`iphoneAllowedFor`，按库里此刻的行：轮中途共享了下一次就拒，
 * 收回成私人也不恢复 —— 队友写过的话还在它的对话、会话与记忆里）⇒ 否则 403 `iphone_shared_assistant`；
 * 席位没在删；seatKey（`x-genkiai-staff-key`）认得出就是这一席的 chat 钥；这一席有活的 chat 轮；这一轮替主人跑
 * （`browserTurnOf(...).principal` = 主人，与云浏览器同一条：主人亲手发消息起的轮、主人亲手担保的定时任务带起的轮、以主人名义的重启续轮都算；
 * 别人起的、并入了别人的话、担保作废的定时任务轮不算。Ethan 2026-11-24：允许自动操作，不再只认亲手发消息起的轮）⇒ 否则 403 `remote_owner_turn`。
 * 项目席 / 别的 Assistant 点名这间房、任何席位直接点名 `iphone:<userId>`，在 admitInternal 就被 seat_scope_mismatch 拒了，到不了这里。
 */
function admitIphoneSeat(
  deps: HttpDeps,
  req: IncomingMessage,
  seat: SeatCaller | null,
  named: string,
): { room: string; admission: { ok: true } | { ok: false; status: 403; code: string; message: string } } | null {
  const staffId = parseStaffRoom(named);
  const record = staffId ? deps.db.getStaff(staffId) : null;
  if (!record || !record.ownerUserId) return null;
  const room = iphoneRoomOf(record.ownerUserId);
  if (!iphoneRoomAlive(deps.db, room)) return null;
  const refuse = (code: string, message: string) => ({ room, admission: { ok: false as const, status: 403 as const, code, message } });
  const notOwnerTurn = refuse("remote_owner_turn", "Only a live turn that runs for this assistant's owner can use the iPhone (the owner's own message, or a scheduled task the owner set up).");
  if (!seat || seat.scope !== named) return notOwnerTurn;
  if (!iphoneAllowedFor(record)) return refuse("iphone_shared_assistant", "An assistant that is or was shared cannot use the iPhone.");
  if (!deps.staff.acceptsRoomMessage(record.id)) return notOwnerTurn;
  const key = headerValue(req, STAFF_KEY_HEADER) ?? "";
  if (deps.staff.authSeat(record.id, key)?.id !== record.id) return notOwnerTurn;
  if (!deps.staff.askContextOf(record.id, key)) return notOwnerTurn;
  if (deps.staff.browserTurnOf(record.id, key)?.principal !== record.ownerUserId) return notOwnerTurn;
  return { room, admission: { ok: true } };
}

/**
 * 2026-10-13 Ethan · `admitInternal` 第 4 步的 Assistant 分支（路由标了 `assistantProject`：Preview 的 genkiai-web、Remote Instance 的 genkiai-remote）：
 * token 归属是 `staff:<id>`、点名的项目在这位 Assistant 的可见集合里（`visibleProjectIdsOf`，与读工具 / 起轮帧现状段同一个口径）⇒ 再判本轮：
 * seatKey（`x-genkiai-staff-key`）验身 → 本席活的 chat 轮（语音查询流的 key 不认）→ `owner-turn` 还要本轮发起人是主人、没有别人并入
 * （seat.ts `chatPrincipal`，与邮箱 / 云浏览器同一份；定时任务带起的轮没有发起人）。
 * 不是 Assistant / 不在可见集合 ⇒ null（调用方照旧 403 seat_scope_mismatch，不告诉它项目在不在）。项目席的准入不经这里。
 */
function admitAssistantProjectCall(
  deps: HttpDeps,
  req: IncomingMessage,
  scope: string,
  projectId: string,
  turn: NonNullable<InternalRoute["assistantProject"]>,
): { ok: true } | { ok: false; status: 403 | 409; code: string; message: string } | null {
  if (!scope.startsWith("staff:")) return null;
  const staffId = scope.slice("staff:".length).replace(/:query$/, "");
  const record = deps.db.getStaff(staffId);
  if (!record || !deps.staff.visibleProjectIdsOf(record).includes(projectId)) return null;
  const key = headerValue(req, STAFF_KEY_HEADER) ?? "";
  const staff = deps.staff.authSeat(staffId, key);
  if (!staff) return { ok: false, status: 403, code: "stale_seat", message: "Assistant seat key mismatch — run genkiai-web / genkiai-remote from inside the Assistant's own turn" };
  if (!deps.staff.askContextOf(staff.id, key)) {
    return { ok: false, status: 409, code: "no_live_turn", message: "An Assistant can use Preview and Remote Instance only inside its live chat turn." };
  }
  if (turn === "owner-turn" && (!staff.ownerUserId || deps.staff.browserTurnOf(staff.id, key)?.principal !== staff.ownerUserId)) {
    return {
      ok: false,
      status: 403,
      code: "not_principal_turn",
      message: "An Assistant can use Remote Instance only in a turn its owner started (and nobody else joined). Tell whoever asked that the owner needs to ask.",
    };
  }
  return { ok: true };
}

/**
 * 2-2 · 审批放行（200）之后的执行凭据：铸一枚一次性 nonce，经 `root.grant` 送到**这个会话所在的**接入端（token 里的机器与 ch），
 * 接入端落成只有它的用户写得出来的文件；genkiai-seat-sudo 认的是那个文件，不是这个 HTTP 回包（回包走席位摸得到的本地 socket）。
 * 送不到（接入端没连着 / 太老不认 root.grant）⇒ 409，不放行 —— 回一个 200 而机器那头没有凭据，助手照样会拒，不如说清楚。
 * 409 不是 5xx：这是"此刻状态不允许、原样重试"的业务结果（与 engine_busy 同族），不是编程错误（push-preflight R2）。
 */
async function grantSeatRoot(deps: HttpDeps, res: ServerResponse, seat: SeatCaller, projectId: string, body: Record<string, unknown>): Promise<void> {
  const nonce = randomBytes(16).toString("hex");
  try {
    await (deps.rootGrant ?? deliverRootGrant)({ machine: seat.machine, ch: seat.ch, nonce, ttlMs: SEAT_ROOT_GRANT_TTL_MS });
  } catch (err) {
    log.warn("seat root grant could not be delivered to the agent", { projectId, machine: seat.machine, code: (err as { code?: string }).code ?? null, err: err instanceof Error ? err.message : String(err) });
    return json(res, 409, { granted: false, code: "grant_undeliverable", message: "the owner approved, but the approval could not be handed to this machine's agent — retry the same command" });
  }
  return json(res, 200, { ...body, nonce });
}

/**
 * **业务失败一律 `200 + {ok:false, …}`，绝不用 5xx 表达。**（AUDIT `f645a6c5`）
 *
 * 这条不变量不是洁癖，是被咬过：`push-updates` 从前写的是 `json(res, r.ok ? 200 : 502, r)`，
 * 而这台源站是**经 Cloudflare 暴露**的 —— CF 对源站 5xx **把响应体整个换成自己的品牌错误页**。
 * 于是服务端辛辛苦苦生成的 `{ok:false, detail:"publish failed: …"}` 在路上被换成 HTML，
 * `shared/src/api.ts` 解析失败后把整页 HTML 当 message 抛出来，按钮上弹出的就是一整页
 * "502 Bad gateway"。**真实原因一个字都到不了人眼前。**
 *
 * 换个 5xx 号码没有用：CF 对 502/503/504 一视同仁。唯一的出路是**业务结果不走状态码**——
 * 状态码只表达协议层的事（身份 404、参数 400、体积 413、未捕获异常 500），
 * 业务成败交给 body 里的 `ok` 字段，前端本来就是按它分支的。
 *
 * 新增/改动路由时如果想写 `r.ok ? 200 : 5xx`，请改用这个函数。
 */
function businessResult(res: ServerResponse, body: { ok: boolean } & Record<string, unknown>): void {
  json(res, 200, body);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, JSON.stringify(body));
}

/** 已序列化的 JSON 写出；返回响应体字节数（T217 · /messages 慢行的 `bytes` 与三段计时要在
 *  stringify 与 end() 之间划线，所以序列化与写出拆成两步；`json()` 只是它的便捷壳）。 */
function sendJson(res: ServerResponse, status: number, raw: string): number {
  const bytes = Buffer.byteLength(raw);
  // **必须走 `setHeader` 而不是把头塞进 `writeHead`**：Node 的 `getHeader()` 读不到
  // `writeHead()` 传入的头，于是「git view」那条日志的 `bytes` 字段此前 **393/393 恒为 0**——
  // 一个看着有用、实际永远是 0 的字段比没有更误导人。
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", bytes);
  res.writeHead(status);
  res.end(raw);
  return bytes;
}

/**
 * T217 · /messages 两处路由（项目房 / staff 房）共用的收尾：序列化 + 写出 + 给**慢行**挂定位字段。
 *
 * 病灶（AUDIT 59b6a588）：三条 35–47s 的 /messages 慢行只有 rid/path/method/status/ms/projectId，
 * 答不出「耗在哪」。这条路由从处理器进入到 `res.end()` 全同步、响应 ≈137KB（回环上同步写完、
 * finish 在 nextTick），所以那几十秒是主线程在**同步段内**被 OS 级挂住 —— 而 sqlite 读页缺页
 * （落 db 段）与内存压力下的缺页/交换（落 ser 段：纯 CPU 段被挂只能是这个）从一条只有总 ms 的行
 * 上分不开。于是把一次请求切成三段（db + ser + write = ms，一毫秒都不许漏在段外），慢行单行就能读出停在哪：
 *   db    = 处理器进入(timing.t0) → 拿到待序列化数组（路由前的鉴权/注册表同步 fs 段 + chatCut + 查询 + 头像补齐）。
 *           起点取**处理器进入**而不是进入路由（grade#1 R1）：路由前的 ACL/注册表一旦同步停顿，那段时间必须
 *           仍在三段之内 —— 否则 db+ser+write 对不上 ms，这一行又答不出「耗在哪」。
 *   pre   = 处理器进入 → 进入路由，是 db 的**子段**（只为把「停在路由前」与「停在查询里」分开，不参与求和）
 *   ser   = JSON.stringify → res.end() 返回
 *   write = res.end() 返回 → finish（写异步时=事件循环/排空；同步写完时≈0）
 * 字段只有数字与封闭枚举：`room` 落 chat/task/staff 三桶、`stage` 指出 db/ser/write 里独大的一段、
 * `paged` 只记 0/1 —— before 游标、消息/作者/席位 id 一律不进（高基数纪律同 T194 抹 id）。
 * 快请求零行：字段挂在 `timing.slowFields` 上，出口只在超阈值那一行求值。
 */
function sendMessagesPage(
  res: ServerResponse,
  timing: HttpTiming,
  list: ChatMessage[],
  opts: { tRoute: number; room?: string; paged: boolean },
): void {
  const tDb = Date.now();
  const raw = JSON.stringify({ messages: list });
  const bytes = sendJson(res, 200, raw);
  const tEnd = Date.now();
  const roomBucket: "chat" | "task" | "staff" | null = !opts.room ? null : opts.room === DEFAULT_CHAT_ROOM ? "chat" : opts.room === TASK_ROOM ? "task" : "staff";
  timing.slowFields = () => {
    const pre = opts.tRoute - timing.t0;
    const db = tDb - timing.t0; // 含 pre：三段必须把 ms 分完（grade#1 R1）
    const ser = tEnd - tDb;
    const write = Date.now() - tEnd;
    const stage: "db" | "ser" | "write" = db >= ser && db >= write ? "db" : ser >= write ? "ser" : "write";
    return {
      count: list.length,
      bytes,
      pre,
      db,
      ser,
      write,
      stage,
      paged: opts.paged ? 1 : 0,
      ...(roomBucket ? { room: roomBucket } : {}),
    };
  };
}

/** `/api/client-error` 的按人 / 按 IP 预算：60 秒窗口 30 条；表超过 500 键时顺手清掉过期窗口。 */
const clientErrorWindows = new Map<string, { start: number; n: number }>();
export function takeClientErrorBudget(key: string, now = Date.now()): boolean {
  const w = clientErrorWindows.get(key);
  if (!w || now - w.start > 60_000) {
    if (clientErrorWindows.size > 500) {
      for (const [k, v] of clientErrorWindows) if (now - v.start > 60_000) clientErrorWindows.delete(k);
    }
    clientErrorWindows.set(key, { start: now, n: 1 });
    return true;
  }
  if (w.n >= 30) return false;
  w.n += 1;
  return true;
}

/**
 * 2-1 · 同一个请求的正文只读一次：`/internal/*` 的准入要先看请求点名的归属（internal-routes.ts），处理者随后照旧 `readJson` ——
 * 流只能读一遍，第二次读到的是空。按请求记下第一次的结果（WeakMap：请求对象没了就一起没了）。
 */
const parsedBodies = new WeakMap<IncomingMessage, Promise<Record<string, unknown> | null>>();
function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let parsed = parsedBodies.get(req);
  if (!parsed) parsedBodies.set(req, (parsed = readJsonOnce(req)));
  return parsed;
}

/**
 * 同源闸的另一半：靠环境凭证的写请求（`ambientWrites`，见处理器里的同源闸）带 JSON 正文时，`Content-Type` 必须是 `application/json`。
 * 跨站 `<form>` 只发得出 urlencoded / multipart / text/plain 三种 —— 想带 `application/json` 就得先过预检，而这里不答预检。
 * 给「浏览器没带 Origin」的那一档补一层；带 Bearer 的请求、上传（不走 readJson）不受影响。
 */
const ambientWrites = new WeakSet<IncomingMessage>();
const NO_ORIGINS: ReadonlySet<string> = new Set();
class UnsupportedBodyError extends Error {}
/** JSON 正文超过 `JSON_BODY_MAX_BYTES`：客户端的错（413），不是网关的（从前落成 500 `internal`，日志里混在真故障里）。 */
class PayloadTooLargeError extends Error {}
const JSON_BODY_MAX_BYTES = 2 * 1024 * 1024;

async function readJsonOnce(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > JSON_BODY_MAX_BYTES) throw new PayloadTooLargeError("Request body is too large (JSON bodies are limited to 2 MB).");
    chunks.push(c as Buffer);
  }
  if (chunks.length === 0) return null;
  if (ambientWrites.has(req) && !/^application\/json\b/i.test(String(req.headers["content-type"] ?? "").trim())) {
    throw new UnsupportedBodyError("Send JSON bodies as application/json.");
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
