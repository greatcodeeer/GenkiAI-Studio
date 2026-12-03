import { pinRoleDefaultsOnce, repairStoredProjectSettings, reviewSettings, subagentFloorSection } from "./project-settings.js";
import { currentCatalog, initModelConfig, providerOf, setUnavailableProviderGate } from "./model-config.js";
import { AiBilling } from "./ai-billing.js";
/**
 * GenkiAI Studio 网关入口 — 装配全部部件，HTTP + WS 同端口。
 */
import { execFile } from "node:child_process";
import { unlinkSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir, uptime as hostUptime } from "node:os";
import { performance } from "node:perf_hooks";
import type { Duplex } from "node:stream";
import { isRemoteMachine } from "@genkiai-studio/shared/agent-protocol";
import { redactUrlForLog } from "@genkiai-studio/shared/redact";
import { resolveClaudeEffort } from "@genkiai-studio/shared/effort";
import { assertExecMode, loadConfig, platformSkillsDir, platformVaultRoot, startupConfigFields } from "./config.js";
import { setControlPlanePaths } from "./control-paths.js";
import { portHeldByLiveListener } from "./boot-port-guard.js";
import { claudeConfigSummary } from "./claude-account.js";
import { activeClaudeAccountId, attachAccountsStore, exportAccountImportEnv, providerUnsupportedOnHost, refreshAccounts, watchAgentAccounts } from "./cli-credentials.js";
import { configureObservedQuota } from "./claude-quota-observed.js";
import { configureTokenLedger, usageLeaders } from "./token-ledger.js";
import { activeDemoBudget, DemoBudget, setActiveDemoBudget } from "./demo-user.js";
import { codexHomeSummary } from "./codex-account.js";
import { attachQuotaFailureStore, setLiveUsageAllowed } from "./account-usage.js";
import { stopAllCliLogins } from "./cli-login.js";
import { openDb, type DomainRecord } from "./db.js";
import { ensureLibraryRoot } from "./library/folder.js";
import { bumpDomainRevision, crossReadCardLine, crossReadGrants, DOMAIN_NAME_MAX, onDomainRevision, domainDir, domainDirExists, ensureDomainDir, ensureSharedRoot, isValidDomainId, retireDomainDir, slugifyDomainName } from "./domains/index.js";
import { auditCustomEntries } from "./library/custom-audit.js";
import { initLibraryPolicy, libraryCustomRoots, libraryPolicy } from "./library/policy.js";
import { BoundedRetry, SEED_MAX_ATTEMPTS, seedBuiltinSkills } from "./library/seed.js";
import { ensureUploadsRoot, migrateLegacyAttachmentPaths } from "./attachments.js";
import { AuthService } from "./auth.js";
import { ProjectRegistry, type ProjectRecord } from "./projects.js";
import { startProjectReconcile } from "./projects-reconcile.js";
import { warnReappearedProjects } from "./project-reaper.js";
import { UnitAdmin } from "./units/admin.js";
import { domainCapRefusal, UnitLifecycle, UnitProvisioner } from "./units/lifecycle.js";
import { installUnitResolver, isolationOn, UnitRegistry, unitNameForWorkload } from "./units/registry.js";
import { CloakGatewayAuthority, cloakOnline } from "./cloak-gateway.js";
import { CloakReaper } from "./cloak-reaper.js";
import { agentCloakUpstream, cloakBrowserPath, cloakIdentitySeatEnv, cloakStatus, cloakWebSocket, cloakWsOpen, exportCloakUpstreamEnv } from "./cloak-upstream.js";
import { MeetBotManager } from "./meetbot/manager.js";
import { createMeetBotKeys } from "./meetbot/keys.js";
import { MyVoices } from "./meetbot/my-voice.js";
import { normalizeVoiceSample } from "./meetbot/voice-sample.js";
import { CdpClient, type CdpSocket } from "./meetbot/bot-browser.js";
import { claudeBrainThink, mockBrainThink } from "./meetbot/brain.js";
import type { AsrSocket } from "./meetbot/volc-asr.js";
import { meetingBrainDenyRules } from "./meetbot/deny.js";
import { assistantEffortFor, assistantModelFor } from "@genkiai-studio/shared/models";
import WebSocket from "ws";
import { agentRootsOf, configureUnitFs, platformFs, routeOf, studioUnitFsRoots, unitFsFor } from "./units/fs.js";
import { PANEL_ASSET_MAX_BYTES, PanelManager } from "./panel/manager.js";
import { mockDrawRunner, runDrawSession } from "./panel/draw-session.js";
import { PathEscapeError, resolveInsideRoot } from "./fs-contain.js";
import { ensureGitScanWarm } from "./git-exec.js";
import { configureSeatEnvAugment, ensureSeatTmpRoot } from "./engine/exec.js";
import { configureSeatFiles, seatRulePath, sweepSeatConfigDirs } from "./engine/seat-files.js";
import { sweepStaleControlCopies } from "./units/control-copy.js";
import { seatTag } from "./engine/seat-journal.js";
import { seatUser, tenantId } from "./units/identity.js";
import { agentBootFacts, agentShutdownFacts, currentWorkAgent, noteStudioStopping, onAgentCtrlGone, onAgentLinkState, onAgentUp, onWorkAgentUp, startAgentPlane, stopAgentPlane, workAgent, workMachine, workMachineRemote } from "./agent-client/boot.js";
import { installSeatTokens, seatTokenAuthorityFor } from "./seat-token.js";
import type { AgentLinkHost } from "./agent-client/link-host.js";
import { reapLegacyPidLedger, reconcileAgentSessions, type ReconcileDeps } from "./agent-client/reconcile.js";
import { AskRegistry, withdrawalReason } from "./internal-ask.js";
import { DevicePreviewManager } from "./preview/device/device-preview-manager.js";
import { initXcodeHost } from "./preview/device/xcode-host.js";
import { DevicePreviewProxy } from "./preview/device/device-preview-proxy.js";
import { WebPreviewManager, previewDomainOf } from "./preview/web/web-preview-manager.js";
import { WebPreviewProxy } from "./preview/web/web-preview-proxy.js";
import { previewTokenAuthorityFor } from "./preview/web/preview-token.js";
import { LiveViewManager, liveViewFingerprint, liveViewHandshakeGate } from "./live-view.js";
import { PhoneViewManager } from "./phone-view.js";
import { Hub } from "./ws-hub.js";
import { RemoteHostTable } from "./remote-assist/host-table.js";
import { RA_LIMITS, RemoteAssistManager, remoteAssistUrlsOf } from "./remote-assist/manager.js";
import { iphoneTurnSection } from "./remote-assist/prompt.js";
import { iphoneRoomAlive, migrateToPlugins, pluginsFor } from "./plugins.js";
import { PushService, roomPushTitle, spaceLabelFor, spaceRefOf, type PushNote } from "./push.js";
import { PushRelayClient } from "./push-relay-client.js";
import { LocalNotify } from "./notify-local.js";
import { WebPushService } from "./web-push.js";
import { createProjectNotifier } from "./notify-project.js";
import { buildStaffAnsweredNote, staffAnswerPushTargets } from "./staff/notify.js";
import { createUsageNotifier, setUsageLimitSink, startUsagePushWatcher } from "./cli-usage.js";
import { createQuotaHeal } from "./quota-heal.js";
import { createGateHost } from "./orchestrator/gate-host.js";
import { SeatRootGate } from "./seat-root-gate.js";
import { createOwnerNotifier, isSpaceAdmin, resolveOwnerUserIds } from "./owner-notify.js";
import { MEMORY_DOWN_EPISODES_KV_KEY, MEMORY_LIVENESS_WATCH_MS, MemoryLivenessWatcher } from "./memory/liveness-watch.js";
import { MEMORY_AI_EPISODES_KV_KEY, MemoryAiUpstreamWatcher } from "./memory/ai-upstream-watch.js";
import { PhaseManager } from "./engine/phase.js";
import { ProjectSessionManager } from "./engine/project-session.js";
import { autorunBlockOf, laneBlockOf } from "./engine/lane-block.js";
import { AutoRunOrchestrator } from "./orchestrator/auto-run.js";
import { testAutoRetryBackoffMs } from "./orchestrator/run-failure.js";
import { autoPushPolicy, autoPushProject } from "./orchestrator/auto-push.js";
import { ChatAssistant, warmNoticeTranslations } from "./chat/assistant.js";
import { noteRestartResume, registryReasker, resumeInterruptedTurns, takeRestartResume } from "./chat/restart-resume.js";
import { Translator } from "./chat/translate.js";
import { jevTranslationCheck } from "./chat/translation-check.js";
import { JevClient } from "./jev.js";
import { jevQueueDedupe } from "./queue-dedupe.js";
import { isChatSeatResume } from "./chat/transcript.js";
import { HeldQueue, heldAuthorAllowed, HELD_REFUSED_DEMO_BUDGET, HELD_REFUSED_NO_ACCESS } from "./chat/held-queue.js";
import { ChatTurnRegistry } from "./chat/chat-turns.js";
import { VouchRegistry } from "./vouch-credential.js";
import { EngineChatRouter, buildEngineChatAnsweredNote } from "./chat/engine-chat.js";
import { MeetingPipeline } from "./meeting/pipeline.js";
import { AutoInputStore } from "./auto-input-store.js";
import { poolTeamIds } from "./meeting/voiceprint-pool.js";
import { CronScheduler } from "./cron/scheduler.js";
import { CronSeat } from "./cron/cron-seat.js";
import { bindCronRunLedger, CODE_STATS_FILE, ensureBackupCronJob, ensureCodeStatsCronJob, fireCronJob, interruptCronActions } from "./cron/actions.js";
import { CodeStatsPublisher } from "./code-stats.js";
import { CronRunLedger } from "./cron/run-ledger.js";
import { createHttpHandler, markInternalSocket, type SeatUsage } from "./http.js";
import { flushHttpPathSummaries } from "./http-slow.js";
import { StaffManager, assistantWriteCardText, quoteLines, type AssistantCardBinding } from "./staff/manager.js";
import { LoopbackMemoryChannel, MemoryClient, RelayMemoryChannel, type MemoryChannel } from "./memory/client.js";
import { VoicePlatformClient, VoicePlatformError, scheduleVoiceTokenRotation } from "./voice/platform.js";
import { VoiceProbeState } from "./voice/probe-state.js";
import { dictationBusy, transcribeDictation } from "./voice/dictate.js";
import { SPEECH_CACHE_DIR, SpeechCache, SpeechService } from "./voice/speech.js";
import { STARTUP_JEV_KV_KEY, STARTUP_SNAPSHOT_KV_KEY, diffStartupSnapshot, jevStartupChanged, parseStartupSnapshot, unitsBootEventful } from "./startup-snapshot.js";
import { RelayHostClient, hostPlanOf, type HostPlan } from "./relay-client.js";
import { WorkerStats, startSelfSampler } from "./host-readings.js";
import { classifyAnomalyCandidate, historicalAnomalyEvidenceFromTranscript, logHistoricalTriageFinished, triageHistoricalAnomalyBugs } from "./anomaly-triage.js";
import {
  CLAUDE_BIN,
  startCliVersionCheckPersisted,
  type CliVersionHealth,
} from "./engine/cli-version.js";
import { noteBootCliVersion, setToolContractGapSink } from "./engine/tool-contract.js";
import { createLogger, drainLogCounts } from "./log.js";
import {
  flushProcessLogs,
  mergeShutdownWorkloads,
  startShutdownTasks,
  shutdownDeadlineMs,
  shutdownLogTailField,
  shutdownTaskMsField,
  type LateReconcile,
  type ShutdownExecution,
  type ShutdownSettlement,
  type ShutdownTask,
} from "./shutdown.js";

import { basename, resolve } from "node:path";
import { readBuildVersion } from "./build-version.js";
import { startAliveMarker } from "./alive-marker.js";
import { shutdownOrigin } from "./kill-intent.js";
import { BootSettle } from "./boot-settle.js";
import { BackupService, nodeBackupLayer, slotBackupLayer, type BackupLayer } from "./backup.js";
import { BackupScheduler } from "./backup-scheduler.js";
import { NodeAutoUpdater } from "./node-auto-update.js";
import { autoNodeUpdate, nodeUpdateBusy, releaseNow } from "./admin-api.js";
import { VAULT_FILES, vaultStatus } from "./vault.js";
import { platformCallerKeyFor } from "./platform-caller.js";
import { HostDrainGate } from "./host-drain.js";
import { HostUpdater } from "./host-update.js";
import { createHostUpdater, selfUpdateDecision } from "./host-update-wiring.js";
import { startAgentUpdater, type LinkVerdict } from "./agent-update.js";
import { RelayAdmin } from "./relay-admin.js";
import { MailService, RelayAdminTransport, RelayFrameTransport, type MailTransport } from "./staff/mail.js";
import { mailTurnSection } from "./staff/mail-prompt.js";
import { projectSurfaceSection } from "./staff/project-surface.js";
import { CodexPluginInstallHost } from "./engine/codex-plugin-install.js";
import { NotifySync, notifyRoomNameOf, type NotifyTokenOpts } from "./notify-sync.js";
import { MemberSync, MOTHERSHIP_MEMBER_LABEL, MOTHERSHIP_MEMBER_SOURCE } from "./member-sync.js";
import { buildOriginAllowlist, wsHandshakeGate } from "./origin-gate.js";
import { BrowserAccess } from "./browser-access.js";
import { BackupOverdueWatcher } from "./backup-overdue.js";
import { VolumeFullWatcher } from "./volume-watch.js";
import { RELAY_DRIFT_NOTIFIED_KV_KEY, RelayDriftWatcher } from "./relay-drift.js";
import { TENANT_OFFLINE_EPISODES_KV_KEY, TenantOfflineWatcher } from "./tenant-offline.js";
import { TASK_ROOM, type ChatMessage, type PluginsInfo, type RemoteHostInfo, type Staff, type User } from "@genkiai-studio/shared/types";
import { parseStaffRoom, staffRoomKey } from "@genkiai-studio/shared/protocol";
import { iphoneAllowedFor, iphoneRoomOf, parseIphoneRoom } from "@genkiai-studio/shared/staff";
import { cronMetaOf } from "@genkiai-studio/shared/cron";
import { betterSqliteAddonHazard, nodeRuntimeHazard } from "./node-runtime.js";
import { newId } from "./ids.js";

/** 记忆服务启动探针的等待窗口 / 重探间隔（2026-09-07：Restart services 里记忆服务比 Studio 晚几秒就绪，一次性探针必误报）。
 *  `STUDIO_MEMORY_BOOT_WAIT_MS` / `STUDIO_MEMORY_BOOT_PROBE_MS` 只给冒烟注入；生产不设。 */
const MEMORY_BOOT_WAIT_MS = Math.max(0, Number(process.env["STUDIO_MEMORY_BOOT_WAIT_MS"] ?? 90_000) || 0);
const MEMORY_BOOT_PROBE_MS = Math.max(100, Number(process.env["STUDIO_MEMORY_BOOT_PROBE_MS"] ?? 2_000) || 2_000);
/** 2026-09-08 · 平台语音面的探针间隔（缺省 60s）：平台掉线 / 恢复 ⇒ `capabilities.voice` 当场翻，
 *  两端通话按钮跟着灰 / 亮，不必重连。`STUDIO_VOICE_PROBE_MS` 只给冒烟注入；生产不设。 */
const VOICE_PROBE_MS = Math.max(200, Number(process.env["STUDIO_VOICE_PROBE_MS"] ?? 60_000) || 60_000);
/** 2026-09-20 · 启动后首次成功之前的快速重试节奏（隧道通常几秒就连上；封顶别超过一个常规探针周期）。 */
const VOICE_BOOT_PROBE_MS = Math.max(200, Math.min(3_000, VOICE_PROBE_MS));
const VOICE_BOOT_PROBE_TRIES = 10;
/** 2026-09-08 · 席位标着记忆不可达期间的后台恢复探针间隔（缺省 15s；`STUDIO_MEMORY_RECOVERY_PROBE_MS` 只给冒烟注入）。 */
const MEMORY_RECOVERY_PROBE_MS = Math.max(100, Number(process.env["STUDIO_MEMORY_RECOVERY_PROBE_MS"] ?? 15_000) || 15_000);
/** 2026-09-11 · 母舰读 /health.stacks 推 owner 告警的节奏（缺省 60s；`STUDIO_MEMORY_LIVENESS_WATCH_MS` 只给冒烟注入）。 */
const MEMORY_LIVENESS_WATCH_MS_EFFECTIVE = Math.max(100, Number(process.env["STUDIO_MEMORY_LIVENESS_WATCH_MS"] ?? MEMORY_LIVENESS_WATCH_MS) || MEMORY_LIVENESS_WATCH_MS);

const log = createLogger("main");
/**
 * **开机这一段**（span `boot`）：模块求值起，到 `GenkiAI Studio gateway started`（终局行，恒 INFO）；起不来 ⇒ `startup failed`（ERROR）收尾。
 * 阶段行（seat tmp root ready / tenant roots ready / build / internal unix socket listening / 没有 hostLayout 时的 self-update off /
 * historical auto-discovered Bug triage started）是 `boot.stage`：它们的每一格都被 `gateway started` 吃下（build 子对象、seatTmpRoot、
 * internalSock、tailnet……）；降级 ≠ 删除，`STUDIO_LOG_LEVEL=debug` 下原样回来。终局之后才到的阶段行（链路回来时的 tenant roots ready、
 * triage started、gateway started config）照样是 stage。
 * 这一段不记事实（不调 `fact`）：终局行的字段逐格写在写点上，`startup failed` 也就不会沾上它们。
 */
const boot = log.span("boot");

/** 2026-10-12 Ethan · 租户（非 owner）经 Assistant 申请建项：申请人在自己房里点「Send request」⇒ 卡弹到 Space 创建者的 Assistant 房，
 *  一键建好、挂进申请人的 team。卡只活在进程里，挂着的申请落 kv（`PROJECT_REQUESTS_KV`），重启后按它重开创建者那张卡。 */
interface AssistantProjectRequest {
  id: string;
  staffId: string;
  /** 点「Send request」的人（共享席位里可能不是席位主人）；项目挂进其 team、通知也给其。 */
  requesterId: string;
  name: string;
  brief: string;
  /** 申请时席位看得见的已有共享域；作答时重查，没了就不入域。 */
  domainId: string | null;
  at: number;
}
const PROJECT_REQUESTS_KV = "assistant.project-requests";

/** 包形态版本号（/api/meta.version 的老口径；T157 起真正的发布版本见 `build`） */
const VERSION = "0.1.0";

/** tailscale 重探周期（T57）。生产默认 5 分钟；`STUDIO_TAILNET_RETRY_MS` 只为冒烟把它调短，
 *  与仓内 `STUDIO_MAIN_RESTART` 等测试钩子同款姿态 —— 生产默认值不受影响。 */
const TAILNET_RETRY_MS = Number(process.env["STUDIO_TAILNET_RETRY_MS"] ?? "") || 300_000;


/** B32 协调轮询的可中断短拍：不把 stop/dispose 困在固定 timeout 后面。 */
function waitForYieldTick(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 20);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function detectTailnetIp(): Promise<string | null> {
  // `STUDIO_TAILSCALE_BIN` 是**测试钩子**（T57 Amendment 1）：冒烟要造「探不到」这个形态，
  // 而光把假 tailscale 前置进 PATH 拦不住下面两条**绝对路径**回退（开发机上
  // `/opt/homebrew/bin/tailscale` 真实存在且在线）。不设 ⇒ 列表与之前逐字相同，生产行为不变。
  const override = process.env["STUDIO_TAILSCALE_BIN"];
  const bins = override
    ? [override]
    : ["tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  for (const bin of bins) {
    const ip = await new Promise<string | null>((resolve) => {
      execFile(bin, ["ip", "-4"], { timeout: 3000 }, (err, stdout) => {
        if (err) return resolve(null);
        const line = stdout.trim().split("\n")[0]?.trim();
        resolve(line && /^100\./.test(line) ? line : null);
      });
    });
    if (ip) return ip;
  }
  return null;
}

async function main(): Promise<void> {
  // T148 · 退役的执行形态（STUDIO_EXEC_MODE=podman / 拼错）当场拒绝启动 —— 1-1 起启动时查一次，执行缝不再每次 spawn 都查
  assertExecMode();
  const cfg = loadConfig();
  // R8-D1 / R8-T3-3 · 项目文件读出口（/file、genkiai-attach 复制）不交出 Studio 数据目录与主项目的平台密钥
  setControlPlanePaths({ repoRoot: cfg.repoRoot, dataDir: cfg.dataDir, staffRoot: cfg.staffRoot });
  // 2026-09-26 · 端口已有活监听者 ⇒ 本进程是同端口的重复实例：清扫会按端口标签把活实例的引擎当遗孤杀掉（见 boot-port-guard.ts）。
  // 放在一切之前 —— 存活标记、开库、清扫都不许碰。
  if (await portHeldByLiveListener(cfg.port, cfg.host)) {
    throw new Error(`port ${cfg.port} already has a live listener — refusing to start a duplicate instance (it would attach to the same agent socket and sweep the live instance's sessions as orphans)`);
  }
  // 2026-09-22 · Space 的 Model configuration（管理员编的 claude/codex 名单 + 自建端点）：**必须早于 openDb** ——
  // 启动迁移按活目录判哪些项目覆写合法，先开库会把钉着自建模型的项目抹回默认。env 默认四档与目录角色默认一起钉住。
  const modelConfig = initModelConfig({ dataDir: cfg.dataDir, instanceDefaults: () => [cfg.model, cfg.planModel, cfg.chatModel, cfg.reviewModel], allowPrivateHost: () => !cfg.relay, probeWindowsOnChange: true });
  // 接入端连着却没声明 Gemini 能力 ⇒ 可选目录里没有 Gemini 模型（两端选择器、新选的 model）；没连着不算（`providerUnsupportedOnHost`）
  setUnavailableProviderGate(providerUnsupportedOnHost);
  // T224 · 上一个进程的生死账（alive-marker.ts）：非 clean 的上一份 ⇒ WARN previous process died unclean；
  // 然后本进程接管标记并起心跳。放在一切之前 —— 这一行必须早于 `gateway started`。
  const build = readBuildVersion(cfg.repoRoot);
  const alive = startAliveMarker({ dataDir: cfg.dataDir, pid: process.pid, sha: build.sha || null, log });
  // 5-2 · 录音拷贝（units/control-copy.ts）在进程被杀时留下的临时目录：开机收一次（只收本属主、早于一小时的），不挡启动
  void sweepStaleControlCopies().then((dirs) => {
    if (dirs) log.info("stale recording copies from a killed process swept", { dirs });
  });
  // 2-8（E11 / C13）· 模型账号只在工作机、归接入端：Studio 不再读注册表、不再改写自己 process.env 的 CLAUDE_CONFIG_DIR / CODEX_HOME ——
  // 起席位时只在 tag.account 里说账号 id，令牌与目录由接入端本地并入（client/agent/src/account.ts）。母舰 / 旧形态的一次性迁移：把旧注册表
  // 所在的目录交进本机接入端的环境（早于 startAgentPlane —— 接入端的环境在起它那一刻定格），接入端首启单向导入，Studio 从此不读它们。
  exportAccountImportEnv({ repoRoot: cfg.repoRoot, dataDir: cfg.dataDir });
  // 3-5 · 云浏览器的容器只经接入端的 `cloak` 隧道碰：本机接入端（母舰 / 旧形态）连哪由 Studio 的 cfg.cloak 定 —— 同样赶在它起来之前写进环境
  //（拆分形态的接入端读它自己的 CLOAK_HOST / CLOAK_PORT，缺省工作机布局）。控制面从此没有任何代码拨 cfg.cloak。
  exportCloakUpstreamEnv(cfg.cloak);
  // 席位会话临时区根（母舰/开发态）：把 claude CLI 的 tasks/scratchpad 从 `/tmp/claude-<uid>/…`
  // 挪到装机根同级的 `<名>-seat-tmp/`，绕开 /tmp 里可能残留的坏符号链接（手工链到别处会触发
  // CLI tasks-dir 自检、令整个席位 Bash 通道瘫痪，Bug qmtjxf379…）。
  // 与 configDir 同纪律：boot 一次注入 process.env，子进程经 {...process.env} 继承（cli-session
  // 装配 childEnv 时读它设 CLAUDE_CODE_TMPDIR）。租户 seat 形态不接管，见 exec.ts。
  // T216 · 开机段的阶段行（`boot.stage`）：根目录这一格并进 `gateway started`（下方 `seatTmpRoot`）。
  const seatTmpRoot = ensureSeatTmpRoot(cfg.repoRoot);
  if (seatTmpRoot) boot.stage("seat tmp root ready", { root: seatTmpRoot });
  // 令牌账号的额度读数（只有百分比与时刻）落 dataDir；席位起进程时带上镜像里的活跃账号 id（exec 缝 → tag.account）。切号（http / quota-heal）
  // 走 `switchCliAccount`：镜像当场改 + 凭据版本 +1（活流按版本重建，**不重启**）+ 发 account.switch 让接入端改注册表。
  configureObservedQuota(cfg.dataDir);
  // 1-1 · 接入端面：Studio 不再自己起租户进程，一切经接入端（PROTOCOL §4.1）。听 `<dataDir>/agent.sock`；本机形态把接入端当子进程起
  // （生产主机 `STUDIO_AGENT_SPAWN=0`，由 pm2 / systemd 托管）。必须早于任何租户 spawn（下面的 git 预热、阶段物化、引擎轮），
  // 又必须晚于上面几步对 process.env 的注入（身份目录、席位临时区根 —— 接入端的环境在起它那一刻定格）。
  // 接入端迟迟不来（1-9）：记一条 WARN 照常启动，租户侧一切 EUNREACHABLE，Studio 自己照常服务。
  // 1-5 fix · 文件缝的路由表只有一份（units/fs.ts studioUnitFsRoots）：本机接入端的根从它推（agentRootsOf，review minor 13），缝在接入端连上后就装。
  // 自定义 skill / MCP 的根（2026-09-10 起落租户根（数据卷）；见 libraryCustomRoots 的注释与代价说明）也在这张表里（lib-public/<id>）。
  // 3-6 · 租户根按 cfg.tenantRoot（拆分形态 = 名字 <dataDir>/work-machine，同机形态 = GENKIAI_TENANT_ROOT）：私有面 / units 根在拆分形态下也叫得出名字；
  // 搬家前的旧根（dataDir 下）只在同机形态存在
  const libRoots = libraryCustomRoots(cfg.dataDir, cfg.tenantRoot, { legacy: !isRemoteMachine(cfg.workMachine) });
  const tenantFsRoots = studioUnitFsRoots(cfg, libRoots, cfg.tenantRoot);
  // 2-1 · 席位会话 token 的铸验者：早于接入端面 —— 链路一起来就要按 hello 认下「上一个进程铸的、还在跑的」会话（boot.ts carry），
  // 第一个租户 spawn 就要铸。key 落 `<dataDir>/seat-token.key`（坏了就抛：拒启，好过让在跑的席位全体 401 又没人知道）。
  const seatTokenAuthority = seatTokenAuthorityFor(cfg.dataDir);
  installSeatTokens(seatTokenAuthority);
  // 3-6 · CDP 网关的控制面那一半（token 的铸 / 验、对端 uid 提示）：监听在接入端（工作机的 127.0.0.1:<STUDIO_CLOAK_GATEWAY_PORT>，hello 报地址），
  // 准入请求 `cloak.admit` 挂在每条链路上（boot.ts onUp）—— 链路在下面 workAgent() 之前就会起来，所以先于接入端面建；lv-* 策略要 db / 单元表 /
  // 员工表，它们建好之后再装（下方）。key 落 `<dataDir>/cloak-gateway.key`（坏了就抛：拒启，好过让在跑的席位全体 401 又没人知道）。
  const cloakGateway = new CloakGatewayAuthority({ keyFile: resolve(cfg.dataDir, VAULT_FILES.cloakGatewayKey), peerUidHint: isolationOn() });
  await startAgentPlane({
    dataDir: cfg.dataDir,
    workMachine: cfg.workMachine, // 5-2 · 工作机这个事实只有 config 读的这一份
    studioVersion: build.version || VERSION,
    roots: agentRootsOf(tenantFsRoots),
    isolation: isolationOn(),
    ...(seatTmpRoot ? { seatTmpRoot } : {}),
    internal: { socketPath: cfg.internalSock, port: cfg.port },
    cloakAdmit: (req) => cloakGateway.admit(req),
  });
  await workAgent().catch((err: unknown) => {
    log.warn("the work machine's agent did not connect — Studio starts without it; tenant processes fail with EUNREACHABLE until it does", { err: err instanceof Error ? err.message : String(err) });
  });
  // 2-8 · 账号镜像：接入端每次（重）连上来都刷一次；现在先刷一份（早于任何席位 spawn：tag.account 与 401 归属读它）
  watchAgentAccounts();
  await refreshAccounts().catch((err: unknown) => log.warn("account list not available at boot — the Status panel shows the last known accounts", { err: err instanceof Error ? err.message : String(err) }));
  const claudeConfig = claudeConfigSummary();
  const codexConfig = codexHomeSummary();
  // W5（决议 31）/ 1-5：平台碰租户树的文件缝 —— 租户树下的路径一律经接入端（根名 + 相对路径，身份由接入端按根定）；其余是 Studio 自己的数据。
  // 1-5 fix：装在接入端连上之后、一切碰租户树的启动步骤（`tenantRootsReady`，下方）之前 —— 从前装在它们之后，那几步全是平台直碰。
  configureUnitFs(tenantFsRoots);
  // live quota 采集 fail-closed：mock 引擎（= 冒烟隔离实例的标准姿态）绝不摸真
  // Keychain / 真网络 / 真 codex；env 强制开关（STUDIO_LIVE_USAGE）仍最高优先。
  setLiveUsageAllowed(cfg.engine !== "mock");
  const db = openDb(cfg.dataDir);
  attachAccountsStore(db); // 账号镜像落 kv：接入端掉线时 Status 面板照样有名单
  attachQuotaFailureStore(db); // T322 · 额度采集失败段的账落 kv：一段红态跨 Restart services 仍是一段（恰一行 WARN + 一行 recovered）
  // 2026-10-26 · 出厂默认换档（Design → Opus 5.5 xhigh、Dev → Opus 5.5 high）：现有项目钉在当时生效值，一次性（kv 标记），排在 repair 之前
  const pinnedRoles = pinRoleDefaultsOnce(db, cfg);
  if (pinnedRoles.length) log.info(`project role defaults pinned for ${pinnedRoles.length} existing project(s) before the 2026-10-26 default change`, { projects: pinnedRoles.map((p) => p.id) });
  repairStoredProjectSettings(db, cfg);
  // 2-6 · 历史消息 / 会议会话行里的附件绝对路径 ⇒ id（一次性，kv 标记；认不出的留给容错读）
  const attachmentsMigrated = migrateLegacyAttachmentPaths(db, cfg.uploadsDir);
  if (attachmentsMigrated) log.info("legacy attachment paths migrated to ids", attachmentsMigrated);
  // T165 · Library 三档策略：生效口径的唯一实现（library/policy.ts）接上 SQLite 持久层。
  // 必须早于任何席位 spawn / 面板路由 —— skills 注入与 --mcp-config 的成员资格都从它取。
  // W7（决议 41 ②）· 私有根只经 unitFsFor（按路径路由到该单元身份的助手）读；关着 / 没有租户根 ⇒ 私有面整体关闭
  initLibraryPolicy({ all: db.libraryPolicyAll, set: db.libraryPolicySet }, { ...libRoots, fsFor: unitFsFor });
  /**
   * 3-6 · 租户树上的开机步骤，一步（`tenantRootsReady`）—— 六件事全经文件缝（根名交给接入端，Studio 这边的路径只是路由用的名字），所以只在工作机的
   * 链路在时跑：开机时已连着 ⇒ 现在跑（同机形态：本机接入端先起、上面 workAgent 等过它 —— 与从前同一时刻、同一顺序）；没连着（拆分形态：工作机还在
   * 开通，4-2）⇒ 等它第一次连上来，之后每次重连都再跑一遍（每步幂等；工作机被重建 / 还原过也补得回来）。从前开机无条件跑：没链路时六条 EUNREACHABLE
   * WARN、从此不再重试。挂钩只有 onWorkAgentUp 这一个事件源（2-3 / 3-2）。
   *   ① uploads 根（席位读的租户树，拆分 1-6：从 loadConfig 的同步 node:fs 挪来）：建 / 定模式 —— 早于一切会读它的东西（ACL 枚举 / 上传路由 / 附件校验）；
   *      `harden` = 租户机形态：本机的 release 布局，或工作机是另一台机器（拆分形态的工作机就是租户机）；母舰 / 开发态不定模式
   *   ② 自定义 skill / MCP 的公共根（2026-09-10 落租户根，席位写得进）：先建出来，AI 在会话里装东西时找得到落点而不是先撞 ENOENT（1-5 fix：经 lib-public/<id>）
   *   ③ 公司知识库根（T166）+ ④ 共享域根（2026-09-17 Ethan 拍板直改）：建 + 内置自述 README，失败只警告
   *   ⑤ 租户机内置 skills 播种（2026-08-28）：发布产物带 TENANT_SKILLS 白名单（仓根 skills/ 的公用子集），镜像进 skills 根（同一产物且 slug 都在 ⇒ 跳过；
   *      逐 slug 暂存写全再换位）；母舰 skillsRoot 就是仓根 skills/ 本身（同一 realpath）⇒ no-op；失败不挡启动（失败的 slug 留旧树，skills 面板 / 注入只是旧账），
   *      之后按 30 s / 60 s / 120 s / 5 min 在后台再播，每次链路起来最多 SEED_MAX_ATTEMPTS 次，播成了再扫一遍公共面
   *   ⑥ 公共 skills / MCP 扫描进缓存（拆分 1-7）：播种之后，三席注入 / --mcp-config / 面板同步读的才有内容
   */
  // 自定义 Library 条目的启动盘点要等两样东西：公共面扫完（下面第 ⑥ 步）与 ownerNotify（更后面才建）—— 谁后到谁触发；
  // 工作机每次重连、公共面重扫之后跟着再对一遍
  let libraryPublicScanned = false;
  let libraryCustomAudit: (() => void) | null = null;
  /** ⑤ 的有界重试：一个定时器；链路每次起来开新一轮（上一轮没到点的重试作废）。同一根的播种在 seed.ts 里串行，重试与新一轮不会并发播。 */
  const seedRetry = new BoundedRetry({ maxAttempts: SEED_MAX_ATTEMPTS });
  const tenantRootsReady = async (): Promise<void> => {
    await ensureUploadsRoot(cfg.uploadsDir, { harden: !!cfg.hostLayout || workMachineRemote() });
    for (const d of [libRoots.customSkillsRoot, libRoots.customMcpRoot]) {
      try {
        await unitFsFor(d).mkdir(d, { recursive: true });
      } catch (err) {
        log.warn("library custom root not creatable", { dir: d, err: err instanceof Error ? err.message : String(err) });
      }
    }
    await ensureLibraryRoot(cfg.libraryRoot);
    await ensureSharedRoot(cfg.sharedRoot);
    const seedRound = seedRetry.restart();
    let seedAttempts = 0;
    /** 播一次；失败 ⇒ 按退避排下一次（播成的重试跟着重扫公共面）。返回播成没有。 */
    const seedAttempt = async (): Promise<boolean> => {
      const attempt = ++seedAttempts;
      try {
        // 产物身份只认发布产物的 sha（version.json）：开发树的 HEAD sha 盖不住工作树里没提交的 skills 改动 ⇒ null，每次整轮播
        const seeded = await seedBuiltinSkills({ sourceRoot: resolve(cfg.repoRoot, "skills"), skillsRoot: cfg.skillsRoot, release: build.fromArtifact ? build.sha || null : null });
        seedRetry.succeeded(seedRound);
        if (!seeded.skipped || attempt > 1) log.info("builtin skills seeded", { seeded: seeded.seeded.length, removed: seeded.removed.length, skipped: seeded.skipped, attempt });
        return true;
      } catch (err) {
        const nextRetryMs = seedRetry.failed(seedRound, () => {
          void seedAttempt()
            .then((ok) => (ok ? libraryPolicy().refreshPublic(cfg.skillsRoot) : undefined))
            .catch(() => undefined);
        });
        log.error("builtin skills seeding failed", { err: err instanceof Error ? err.message : String(err), attempt, nextRetryMs });
        return false;
      }
    };
    await seedAttempt();
    await libraryPolicy().refreshPublic(cfg.skillsRoot);
    libraryPublicScanned = true;
    libraryCustomAudit?.();
    boot.stage("tenant roots ready", { workMachine: workMachine() }); // 开机段的阶段行；链路回来时再跑一遍也是 stage
  };
  onWorkAgentUp(() => void tenantRootsReady());
  if (currentWorkAgent()) await tenantRootsReady();
  else log.info("tenant roots not initialised: the work machine's agent is not connected — deferred to its first link-up", { workMachine: workMachine() });
  const auth = new AuthService(cfg, db);
  // admin 组兜底：已有 owner 则确保其在组内（幂等）
  const owner = db.listUsers().find((u) => u.role === "owner");
  if (owner) auth.ensureAdminMembership(owner.id);
  // 2026-10-30 自节点 · 首启防抢注：密码登录开着且还没有用户 ⇒ <dataDir>/setup-token（0600，日志只记路径）；已有用户 ⇒ 收掉残留
  if (cfg.passwordAuth) auth.ensureSetupToken();
  // 2026-09-24 · 租户 uid 隔离（计划 §9.6 决议 20–30）：单元登记表（号 + 保险库镜像）→ root 助手缝（只在开关开着时构造）→
  // 生命周期编排。开关关着时只分号，不碰 OS，行为与今天逐字节相同。开着却不是租户机形态 / 没有独立
  // 席位用户 ⇒ 拒绝启动：半配置的隔离开关不许静默退回 ubuntu（原则 8）。
  const vaultRoot = platformVaultRoot();
  const unitRegistry = new UnitRegistry(db, vaultRoot);
  const uidIsolation = isolationOn();
  // 3-6 · 租户机布局 / 席位用户 / 保险库都是**工作机**的事实：同机形态（工作机就是这台机器）照旧在这里查；拆分形态的控制机上没有它们 ——
  // 隔离开没开由工作机在 hello 里报（`host.isolation`），与这里的开关不符 ⇒ 接入端面拒链路（ECONFIG，判据 AgentServer `isolationMismatch` 一处）。
  // uids.json 镜像拆分形态不写（vaultRoot 为 null）—— 4-5 定：它只服务于 rsync 式还原后的属主纠回（genkiai-restore.sh），工作机的 EBS 快照是块级的、属主随卷，
  // 接入端也不读它（agent/src/units.ts）；控制面的备份是 control/slot-backup.sh（STORAGE.md「拆分形态」）。
  if (uidIsolation && !workMachineRemote() && (!cfg.hostLayout || !seatUser() || !vaultRoot)) {
    // review #3 [major]：没有保险库就没有 uids.json 镜像 —— 还原（genkiai-restore.sh）读的是镜像，开着时不许静默不写
    throw new Error("STUDIO_UID_ISOLATION=on requires the tenant host layout (GENKIAI_RELEASES_DIR), STUDIO_EXEC_USER and the platform vault (uids.json mirror); refusing to start half-isolated");
  }
  // 1-9：root 助手经接入端（unit.admin），Studio 不再自己 sudo
  const unitAdmin = uidIsolation ? new UnitAdmin() : null;
  const units = new UnitLifecycle({ registry: unitRegistry, db, admin: unitAdmin });
  installUnitResolver((kind, id) => unitRegistry.get(kind, id));
  // 1-8 review minor 3 / 1-9 review minor 9 · 席位配置文件：非单元父目录按本实例（dataDir）分开；单元的 tmp/<单元> 被按时限清扫删了 ⇒
  // 在单元锁里重跑一次幂等的 unit create 建回来（只修登记表里活着的 p / s 单元）
  configureSeatFiles({
    instance: cfg.dataDir,
    // R8-T3-3 · 项目席数据目录 deny 的根：STUDIO_DATA_DIR 不过 resolve（config.ts），相对路径在这里规整，不让 deny 静默不生成
    dataDir: resolve(cfg.dataDir),
    repairUnit: async (unit) => {
      const rec = unitRegistry.byName(unit);
      return rec && rec.kind !== "d" ? units.repairUnit(rec.kind, rec.id) : false;
    },
  });
  // 文件缝（configureUnitFs）已在接入端连上时装好（见上）
  const registry = new ProjectRegistry(cfg, units, db);
  // studio split 1-4 · 清单归控制面（studio.db 的 projects 表）：启动那一轮对账**落账之后**才往下走 —— 升级后第一次开机表是空的，
  // 紧跟着的 allocateAll / 读者组对账 / 网关开门都要看到补齐的清单。之后每分钟一轮（定时器 unref）。
  const projectReconcile = await startProjectReconcile({ registry, projectsRoot: cfg.projectsRoot }, { intervalMs: 60_000 });
  // W6（决议 40 ⑦）· 按项目 token 台账接 sqlite；行名：项目走注册表，`staff:<id>`（Assistant）走员工表，删了的回落 id
  configureTokenLedger({ db, nameOf: (id) => (id.startsWith("staff:") ? (db.getStaff(id.slice("staff:".length))?.name ?? null) : (registry.get(id)?.name ?? null)) });
  // 2026-10-28 · App Review 演示用户的每日 AI 预算（demo-user.ts）：旁听上面的台账，花费记进 demo_spend
  {
    const demoBudget = new DemoBudget({
      demoUserIds: () => db.listUsers().filter((u) => u.demo).map((u) => u.id),
      visibleProjectIdsFor: (uid) => db.visibleProjectIdsFor(uid),
      // review 2026-10-28 #2（第二轮）：演示用户进得去的 Assistant 房都算 —— 自己的，和主人共享到它 team 的（与 ws-hub canAccess 同一枚判据）。
      // `staff` 在下面才建；这个闭包只在开机之后的记账时被调
      staffRoomIdsOf: (uid) => db.listStaffs().filter((s) => staff.isStaffVisibleTo(s, uid)).map((s) => `staff:${s.id}`),
      spendAdd: (day, usd, at) => db.demoSpendAdd(day, usd, at),
      spendOf: (day) => db.demoSpendOf(day),
    });
    demoBudget.attach();
    setActiveDemoBudget(demoBudget);
  }
  // T265 · 并进 gateway started 的恒打格；`units allocated` 只在本次开机有事时单独出行（unitsBootEventful）
  let unitsStartup: { n: number; isolation: "on" | "off" } | null = null;
  {
    // T269 · 删过（单元已退役）的目录又出现了 ⇒ 分号前先 WARN；照常认作项目（删除失败的恢复路径靠它），只是不再无声。
    // 只看对账说「在盘上」的行（missing / unreachable 的行没有目录可复活）；目录内容经文件缝读（拆分：目录在工作机上）
    await warnReappearedProjects(registry.listPresent().filter((r) => !r.isMain), unitRegistry);
    // 决议 48（2026-09-26）· 兄弟项目只读的 OS 读者组：授权表 = 域 crossRead 的成员互为读者（与席位挂兄弟目录同一处），
    // 启动 + 每次域 bump 对账。
    const readerGrants = () => crossReadGrants({ cfg, db, allProjects: () => registry.list() });
    // 1-9 · 开机对账（分号 → 建 / 修单元 → 域组 → 读者组）：分号当场做完；root 助手那半经接入端异步跑、最多等一个预算。工作机连不上 /
    // 助手超时 / 拒了 / 账号与登记表不符 ⇒ 把工作机标成「单元不可用」、照常启动（从前这里一律拒绝启动），接入端再连上来时重跑。
    const provisioner = new UnitProvisioner(units, unitAdmin, {
      // 只给在盘上的（missing / unreachable 的行不许替它重建一个空目录）
      projects: () => registry.listPresent().filter((r) => !r.isMain).map((r) => r.id),
      staffs: () => db.listStaffs().map((s) => s.id),
      domains: () => db.listDomains().map((d) => d.id),
      readerGrants,
    });
    // 任何一台机器的链路（重）起来都 relink：没成的重跑、ready 的复核账号表（1-9 review minor 5）；先挂再 boot，免得漏掉启动期间的链路起来
    onAgentUp(() => provisioner.relink());
    const booted = await provisioner.boot();
    unitsStartup = { n: unitRegistry.list().length, isolation: uidIsolation ? "on" : "off" };
    if (booted && unitsBootEventful(booted.allocate)) log.info("units allocated", { ...booted.allocate, isolation: unitsStartup.isolation, units: unitsStartup.n });
    // 域成员 / 建域 / 退域的每一次 bump 之后对账组成员（决议 30：对账而非事件，漏接一条路径也会自愈；连发的 bump 合成一轮）
    onDomainRevision(() => void units.reconcileSoon(readerGrants));
  }
  const asks = new AskRegistry();
  // 对话席轮的 nonce 表 —— **与引擎那张分家**（ProjectSessionManager.engineKeys 是 per-project
  // 单枚，而只读对话轮可以与引擎轮并行；共用会把正在跑的引擎轮那枚挤掉 ⇒ 引擎侧
  // ask/gate/cron 全线 403）。ChatAssistant 发、/internal/ask 验，别处不认。
  // 担保凭据表（vouch-credential.ts）：一个实例，HTTP 处理者发 / 验，对话轮表与 StaffManager 在各自的键退役时 forget
  const vouch = new VouchRegistry();
  const chatTurns = new ChatTurnRegistry(vouch);
  const push = new PushService(cfg, db);
  // 2026-10-30 自节点 · iOS 推送经中心 relay 的推送口（句柄，不是 token；push-relay-client.ts）：配了 STUDIO_PUSH_RELAY_URL 才有，首启自动注册、5 min 心跳只报数字
  const pushNode = cfg.pushRelay
    ? new PushRelayClient({ url: cfg.pushRelay.url, dataDir: cfg.dataDir, name: spaceLabelFor(cfg), version: build.version, publicUrl: cfg.publicUrl, members: () => db.userCount(), handles: () => db.devicesAll().length })
    : null;
  if (pushNode) {
    push.pushRelayNode = pushNode;
    pushNode.onDead = (handles) => push.purgeRelayDead(handles);
    pushNode.start();
  }
  // T109 面B：team 主机形态 —— 出向长连注册进入口云 relay。直连部署（cfg.relay=null，
  // Ethan 主仓现状）零行为变化：不建连接、OAuth/推送全走原路径。
  const relayClient = cfg.relay ? new RelayHostClient({ url: cfg.relay.url, tenant: cfg.relay.tenant, hostKey: cfg.relay.hostKey, localPort: cfg.port }) : null;
  // 2026-10-25 · AI 计费方式（平台额度 / 订阅账号）：key 落 model-config.json，开 key / 查用量经 relay（没 relay 的母舰 ⇒ 永远只有订阅账号一条路）
  const aiBilling = new AiBilling({ modelConfig, relay: relayClient });
  // 2026-09-13 · 这台 Studio 的档位：relay hello.ok 下发（正常路）；`STUDIO_HOST_PLAN`（JSON）是运维 / 冒烟的显式覆盖
  //（例如给没有 relay 的机器钉一个档位）。坏 JSON / 坏形状 ⇒ 忽略并 WARN，不许半截生效。
  const envPlanRaw = (process.env["STUDIO_HOST_PLAN"] ?? "").trim();
  let envPlan: HostPlan | null = null;
  if (envPlanRaw) {
    try {
      envPlan = hostPlanOf(JSON.parse(envPlanRaw));
    } catch {
      envPlan = null;
    }
    if (!envPlan) log.warn("STUDIO_HOST_PLAN ignored: not a valid plan (tier + positive integers members/storageGb/callMinutesPerWeek/meetingMinutesPerWeek)");
    else log.info("host plan pinned by STUDIO_HOST_PLAN", { tier: envPlan.tier, members: envPlan.members, storageGb: envPlan.storageGb });
  }
  const hostPlan = (): HostPlan | null => envPlan ?? relayClient?.plan ?? null;
  if (relayClient && cfg.relay) {
    auth.relayCtx = { tenant: cfg.relay.tenant, callback: () => relayClient.oauthCallback };
    push.relayApns = {
      connected: () => relayClient.connected,
      send: (tokens, payload) => relayClient.sendApns(tokens, payload),
    };
  }
  let cliVersionFirst: Promise<CliVersionHealth | null>;
  if (cfg.engine === "mock") {
    log.info("skipping claude CLI version check (mock engine)", { reason: "mock_engine" });
    cliVersionFirst = Promise.resolve(null);
  } else {
    const cliCheck = startCliVersionCheckPersisted(db, cfg.claudeMinVersion);
    let cliCheckErrorLogged = false;
    const logCliCheckError = (err: unknown): void => {
      if (cliCheckErrorLogged) return;
      cliCheckErrorLogged = true;
      log.warn("cli version check failed", { err: String(err) });
    };
    cliVersionFirst = cliCheck.first.catch((err: unknown) => {
      logCliCheckError(err);
      return null;
    });
    // 2026-09-21 · 提示词的 TaskOutput 门控在第一帧 init 到来之前先认这个版本（之后以 init 工具面为准）
    void cliVersionFirst.then((h) => noteBootCliVersion(h?.version ?? null));
    void cliCheck.done.catch(logCliCheckError);
  }
  const webPush = new WebPushService(db, !cfg.relay);
  const relayAdmin = cfg.relayAdmin ? new RelayAdmin({ url: cfg.relayAdmin.url, key: cfg.relayAdmin.key, repoRoot: cfg.repoRoot, memo: db }) : null;
  // 2026-10-23 · Notify 登记簿同步（notify-sync.ts）：与担保名单同一组触发；租户走隧道帧、母舰走管理口。放在开机对账接线之前建：
  // 第一次完整对账会把上一进程没消化完的聊天引擎轮重新起来，那一帧的 notify 段要能从 kv 缓存里拿到 token（review @ 461dd2d9 [2]）
  // roomName：token 里签项目名 / Assistant 席位名，relay 据此把 genkiai-notify 推送的标题盖成「房间名 [Space]」（与 projectTitle / pushToSeatRoom 同名同缺省）
  const notifySync = new NotifySync({
    db,
    relayClient,
    relayAdmin,
    vapid: () => webPush.exportKeys(),
    apnsTopic: cfg.apns?.bundleId ?? null,
    space: spaceRefOf(cfg),
    roomName: (projectId) => notifyRoomNameOf(projectId, { projectName: (id) => registry.get(id)?.name, staffName: (id) => db.getStaff(id)?.name }),
  });
  // 统一通知面：APNs（iOS）+ Web Push（浏览器）同内容同扇出。
  // 额度提醒的分通道判定与短窗去重都住在 `cli-usage.ts` 的 `createUsageNotifier` 里（T138）。
  const USAGE_WEB_DEDUP_MS = 6 * 3600_000;
  // 项目级扇出的判据整体住在 `notify-project.ts`（T156 起）——收件人口径要能被冒烟
  // 反复驱动才证得出来，锁在启动闭包里就只能靠读代码相信。这里只把真服务接进去。
  const projectNotifier = createProjectNotifier({
    visibleUserIds: (projectId) => db.usersForProject(projectId).map((u) => u.id),
    audibleUserIds: (projectId) => db.pushTargetsForProject(projectId).map((u) => u.id),
    // 2026-09-10 Ethan：标题带 Space 名 —— `FreeMusic [zion]` / `Jarvis [olaf369]`（主站 = zion，租户 = relay 子域）
    // 2026-11-25 · Assistant 房（`staff:<id>`，卡片推送）的标题是 Assistant 名，与它的回复推送（`buildStaffAnsweredNote`）同一种
    projectTitle: (projectId) => {
      const staffId = parseStaffRoom(projectId);
      return roomPushTitle((staffId ? db.getStaff(staffId)?.name : registry.get(projectId)?.name) || "GenkiAI", spaceLabelFor(cfg));
    },
    apns: push,
    web: webPush,
  });
  // 2026-08-26 Meng 拍板 · app 图标 badge = 该用户**可见**的、还挂着 ask 卡的房间数：
  // 两个项目都有卡 ⇒ 2，作答清掉一房 ⇒ -1，全部清空 ⇒ 0；普通消息推送不带 badge。
  // **全员重算**（listUsers × canAccess）而不按事件房间收窄扇面：静音 / askerScoped
  // 收不到 alert 的人 badge 也要对，项目删除清扫后旧成员的 badge 也要落回去。
  // `hub` 在下方才构造 —— 这个闭包只被 hub 的 ask 事件回调（构造完成后）调用。
  // 算法本体在 hub.askBadgeFor（WS 帧 auth.ok / proj 的 `askBadge` 同一口取数，2026-09-03）。
  const askBadgeEntries = (): Array<{ userId: string; badge: number }> => db.listUsers().map((u) => ({ userId: u.id, badge: hub.askBadgeFor(u) }));
  // 2026-08-27 · ask 卡 alert 驮角标的取数口（同一事实源，别另算一份）：
  // APNs 离线单槽只存最后一条推送，角标必须驮在 alert 上才不会被休眠手机丢掉。
  push.askBadgeProvider = (userId) => askBadgeEntries().find((e) => e.userId === userId)?.badge ?? 0;
  const notifier = {
    ...projectNotifier,
    /** ask 卡角标同步（纯 badge 静默推送，载荷见 push.ts buildBadgeSyncPayload）。 */
    syncAskBadges: (): void => push.syncAskBadges(askBadgeEntries()),
    /** 额度提醒（三态），只推 Space 管理员（Ethan 2026-11-06）：收件人与 owner 告警同一集合。实现搬去 `cli-usage.ts` 的 `createUsageNotifier`——
     *  那里能被冒烟反复驱动，「可达性不看投递历史」这条才证得出来（grade#1 R3）。这里只负责把真服务接进去。 */
    notifyAdmins: createUsageNotifier({
      adminIds: () => resolveOwnerUserIds(cfg, db, { quiet: true }).ids,
      apnsEnabled: () => push.enabled(),
      deviceCount: (ids) => ids.reduce((n, id) => n + db.devicesForUser(id).length, 0),
      webSubCount: (ids) => ids.reduce((n, id) => n + db.webPushForUser(id).length, 0),
      sendApns: (ids, note) => push.notifyUsage(ids, note),
      sendWeb: (ids, note) => webPush.notifyUsage(ids, note),
      dedupMs: USAGE_WEB_DEDUP_MS,
    }),
  };
  // T125 · 主机级事件（服务重启完成/普通启动/QA 子进程结果）→ Studio 创作者。
  // genkiai-memory 守护进程经回环 `/internal/owner-notify` 投进来；收件人解析在 owner-notify.ts。
  const ownerNotify = createOwnerNotifier({
    cfg,
    db,
    mainProjectId: () => registry.list().find((r) => r.isMain)?.id ?? null,
    notifyUsers: notifier.notifyUsers,
  });

  // 自定义 Library 条目盘点（library/custom-audit.ts）：公共根里没经 owner / Admin 闸建的存量 skill / MCP ⇒ 一行 WARN + 推主人一次；
  // 不删不关，去留由主人在 Library 面板里定。读的是 `tenantRootsReady` 第 ⑥ 步刚扫进缓存的公共面（自己不扫：没链路时扫只会多几条
  // EUNREACHABLE）；工作机每次重连后跟着再对一遍（同一批不重推）。
  libraryCustomAudit = () => {
    try {
      const policy = libraryPolicy();
      const present = [
        ...policy.skillEntries(cfg.skillsRoot).filter((e) => e.source === "custom").map((e) => ({ kind: "skill" as const, slug: e.slug })),
        ...policy.mcpEntries({ matlabConfigured: false, elevenlabsConfigured: false }).filter((e) => e.source === "custom").map((e) => ({ kind: "mcp" as const, slug: e.slug })),
      ];
      auditCustomEntries({
        kv: db,
        present,
        isManager: (userId) => db.getUserById(userId)?.role === "owner" || db.isAdminMember(userId),
        notify: (body) => ownerNotify({ kind: "library_custom_review", body, tab: "control" }).ok,
      });
    } catch (err) {
      log.warn("custom library audit failed", { err: err instanceof Error ? err.message : String(err) });
    }
  };
  if (libraryPublicScanned) libraryCustomAudit();

  // Claude/Codex 账号用量阈值推送（50/60/70/80/85/90/95/100% 只推 Space 管理员；水位 kv 持久化）
  startUsagePushWatcher({ db, space: spaceLabelFor(cfg), notifyAdmins: notifier.notifyAdmins });

  // 2026-09-25 决议 38 · 席位 root 通道的放行状态机：审批卡（adminOnly，推给全部 owner）/ 时间窗 / 一次性放行 / 审计。
  // 放行表在 db（重启不丢）；挂着的卡只在内存（与 AskRegistry 同命）—— 重启后 helper 下一次请求会重新弹。
  const seatRoot = new SeatRootGate({ db, asks, owners: () => resolveOwnerUserIds(cfg, db).ids });
  seatRoot.purge();
  setInterval(() => seatRoot.purge(), 24 * 60 * 60 * 1000).unref();

  // 席位直呼推送走 relay 的 Notify 通道（genkiai-notify），不经本 Studio；旧回环通道留在 kv 里的项目级 push token 与一次性提醒开机清掉。
  for (const prefix of ["push-token:", "push.reminder."]) for (const row of db.kvByPrefix(prefix)) db.kvDel(row.key);

  // **开机就把 git 扫描预热掉**（B12 判据 6）：主仓工作树挂着 37 个子项目，
  // fsmonitor daemon 没跑时一次 `status --porcelain -uall` 要 14–19s ——
  // 正好撞上 git 调用那道 15s 超时，线上 24h 的 20 次 500 全是这么来的。
  // 这里 fire-and-forget，把那一次全量 walk 付在开机、而不是付在用户点开「改动」面板那一下。
  // 只对**自己配了** `core.fsmonitor` 的仓库生效，其余是一次 config 读取的 no-op。
  for (const rec of registry.listPresent()) ensureGitScanWarm({ projectId: rec.id }, rec.path);

  const phase = new PhaseManager({ db });
  // 2026-09-24 uid 隔离（决议 31 ⑤）：STATUS.md 经单元助手读是异步的；开 hub 之前先把存量项目的阶段全部物化，
  // 运行期 `stateOf` 才几乎只命中 kv（缺失时给未物化缺省 + 异步播种）。
  await phase.reconcileLegacyStatusSeeds(registry.listPresent());
  await phase.primeAll(registry.listPresent());
  /** 当前唯一聊天消费者（与 ws-hub 的 @ 分流同判）：主项目恒走 assistant，子项目只在
   * MAINTAIN 走 assistant；其余阶段走 engine。让路、终局与启动对账共用，避免旧 held route
   * 标记在跨相后被误当成当前路由。 */
  const routesToAssistant = (record: ProjectRecord): boolean => record.isMain || phase.stateOf(record).phase === "maintain";
  // 罐头文案的翻译出口（2026-08-20 拆 i18n 双语表）：英文正文按读者 Output Lang 出，
  // T151 · Vercel AI Gateway 的 gemini-2.5-flash-lite + 磁盘缓存（凭据服务端持有、全租户共用）；
  // mock 引擎（冒烟）下为确定性伪翻译
  // 2026-09-21 · 租户 Space 不持有网关 key：本机没有 key 且接着 relay ⇒ 经隧道代调（key / 模型 / 调用日志都在 relay）。
  const translateViaRelay = !cfg.translateGatewayKey && !!relayClient;
  // 2026-09-23 · TypeSafe Jev（类型化判定）：队列语义查重 + 译文落缓存前的拒答/漏翻复核。
  // 本机有 key（母舰）⇒ 直连；没有 key 但接着 relay（租户 Space）⇒ 经隧道代调（key / 模型版本 / 逐次调用日志都在 relay，
  // 同翻译那条）—— relay 没报 Jev 能力位 / 隧道断着时 `available` 为 false，调用方当场按「没接」处理。
  // mock 引擎（冒烟不摸外网）/ 两者都没有 ⇒ null，两个功能都不启用，行为与接入前一字不差。
  const jev =
    cfg.engine === "mock"
      ? null
      : cfg.jev
        ? new JevClient(cfg.jev)
        : relayClient
          ? new JevClient({ relay: { available: () => relayClient.jevAvailable, call: (req) => relayClient.jevRequest(req) } })
          : null;
  // 经 relay 时这里只是接上了：真正可用看 relay 的 hello.ok 有没有 `jev` 能力位（"registered with relay" 那行的 jev 字段）。
  // T265 · `jev:{via, model}` 并进 gateway started；`jev enabled` 只在与上次开机不同时单独出行（上次的事实存 kv startup.jev）
  const jevStartup = jev ? { via: jev.via, model: jev.model ?? "pinned by relay" } : null;
  if (jev && jevStartupChanged(db.kvGet(STARTUP_JEV_KV_KEY), jevStartup)) {
    log.info("jev enabled", { ...jevStartup, features: ["queue_dedupe", "translation_check"] });
  }
  try {
    db.kvSet(STARTUP_JEV_KV_KEY, JSON.stringify(jevStartup));
  } catch {
    /* 存不下 ⇒ 下次开机多打一行 jev enabled，不影响功能 */
  }
  const translator = new Translator({
    dataDir: cfg.dataDir,
    mode: cfg.engine === "mock" ? "mock" : "live",
    // 2026-10-30 自节点 · 没有平台翻译 key 的节点用管理页填的那把 Vercel key（model-config billing 段，kind own）；Space / 母舰不动（平台额度的 key 不该付翻译）
    gatewayKey: () => cfg.translateGatewayKey ?? (cfg.node ? modelConfig.gatewayKey() : null),
    ...(relayClient ? { relayCall: (req) => relayClient.translateRequest(req) } : {}),
    ...(jev ? { verifyOutputs: jevTranslationCheck(jev) } : {}),
  });
  // 罐头通告（"出了点问题…"/"已停止本轮"/"这个聊天还没有讨论"）的启动预热：这几条是
  // **越出故障越要发**的一类，却是发的那一刻才现翻的 —— 上游一抖读者就落回英文。
  // 集合封闭（几条 × 一种非英文读者语言），开机翻一次落盘，之后永远命中缓存、零外呼。
  // fire-and-forget：预热失败不拦启动，运行期照旧现翻 + 原文兜底。mock 引擎不外呼也不用缓存。
  // 经 relay 的那条路要等隧道注册成功才走得通 —— 抢在 hello.ok 之前预热只会整批失败（pioneer 每次开机 5 条 WARN）。
  if (cfg.engine !== "mock") {
    if (translateViaRelay) relayClient!.onceRegistered(() => void warmNoticeTranslations(translator));
    else void warmNoticeTranslations(translator);
  }
  const hub = new Hub(cfg, db, registry, asks, auth, phase, notifier, translator);
  hub.setSemanticDedupe(jev ? jevQueueDedupe(jev) : null);
  // 2026-09-21 · init 工具面对账的缺口 → 既有 anomaly→Bug 通道（只报告，不阻断任何轮）
  setToolContractGapSink((gap) => void hub.fileToolContractGap(gap));
  // 2026-09-10 · Codex 插件安装的宿主确认通道：三种席（引擎 / 对话 / cron）共用一个实例。
  // 卡经 AskRegistry.registerLocal（adminOnly，随会话活性撤回），留痕经 GenkiAI 文本消息（markdown ⇒ 授权链接可点）。
  const codexPluginHost = new CodexPluginInstallHost({
    askLocal: (opts) => asks.registerLocal(opts),
    // 留痕钉发起页（AUDIT c0b3b7df #1）：与确认卡 / 授权卡同页，缺省才回落对话席归页
    postNote: (projectId, text, room, opts) => hub.postAssistantChatMessage(projectId, text, undefined, room, opts),
  });

  // 远程 Xcode 主机（STUDIO_XCODE_HOST）：模拟器/serve-sim/xcodebuild 整体外移到 walle 等
  initXcodeHost(cfg.xcodeRemote);
  const devicePreview = new DevicePreviewManager({
    serverRoot: cfg.serverRoot,
    broadcast: (projectId, frame) => hub.broadcast(projectId, frame),
    getProjectPath: (projectId) => registry.get(projectId)?.path ?? null,
  });
  const deviceProxy = new DevicePreviewProxy(devicePreview);
  void devicePreview.reconcileOnBoot(); // 回收上次进程崩溃残留的 booted 克隆/孤儿 helper（异步，不阻塞启动）

  const webPreview = new WebPreviewManager({
    dataDir: cfg.dataDir,
    broadcast: (projectId, frame) => hub.broadcast(projectId, frame),
    getProjectPath: (projectId) => registry.get(projectId)?.path ?? null,
    isMainProject: (projectId) => registry.get(projectId)?.isMain ?? false,
    // 租户实例（经 relay 的 Space）走公网模式：工作机的接入端在安全组放开的端口段里开闸（token 由这里签、绑机器 / 项目 / 闸端口），dev server 只绑回环（2026-09-11 / W1 决议 35 / 3-4）
    ...(cfg.relay?.tenant ? { gateTokens: previewTokenAuthorityFor(cfg.dataDir) } : {}),
    // 2026-10-17 · 入口链接走预览域名 `https://pv-<space>-<门端口>.<基域>/…`（基域取自 STUDIO_PUBLIC_URL 的主机去掉 `<space>.`，退而取 relay 地址的主机）；
    // 推不出基域 ⇒ 回落 `http://<公网 IP>:<门端口>/…`
    ...(cfg.relay?.tenant ? (() => { const d = previewDomainOf(cfg.relay!.tenant, cfg.publicUrl, cfg.relay!.url); return d ? { publicDomain: d } : {}; })() : {}),
  });
  const webProxy = new WebPreviewProxy(webPreview);
  void webPreview.reconcileOnBoot(); // 认领上次存活的 dev server（死进程才按 pidfile 击杀）

  // T351 · 聊天里的 HTML 面板（panel/manager.ts）：记录与页面文件在 `<dataDir>/panels`（Studio 自己的数据，平台直写）；
  // 绘制会话在这间房的单元里跑（项目 = 项目单元，Assistant 房 = 那只 Assistant 的单元），没有任何工具
  /** 一间房的根目录（项目根 / Assistant 的工作目录）；房间不在、项目正在删 ⇒ null。 */
  const panelRoomRoot = (room: string): string | null => {
    const staffId = parseStaffRoom(room);
    if (staffId) return db.getStaff(staffId) ? resolve(cfg.staffRoot, staffId) : null;
    const rec = registry.isDeleting?.(room) ? null : registry.get(room);
    return rec ? rec.path : null;
  };
  const panels = new PanelManager({
    root: resolve(cfg.dataDir, "panels"),
    fs: platformFs,
    runDraw: cfg.engine === "mock" ? mockDrawRunner : runDrawSession, // mock 引擎（冒烟）不起真的绘制会话
    portTag: cfg.port,
    roomOf: (room) => {
      const root = panelRoomRoot(room);
      return root ? { ctx: { projectId: room }, cwd: root } : null;
    },
    postBlock: hub.postPanelBlock,
    updateBlock: hub.updatePanelBlock,
    activeAccountId: activeClaudeAccountId,
    // 素材：席位点名的图片，只收这间房根目录之内的相对路径（realpath 包含校验，与文件读出口同一份 fs-contain），经这间房单元的身份读
    readAsset: async (room, path) => {
      const root = panelRoomRoot(room);
      if (!root) throw new Error("this room has no files");
      let file;
      try {
        file = await resolveInsideRoot(root, path);
      } catch (err) {
        if (err instanceof PathEscapeError) throw new Error("it must be a relative path to an existing image file inside this room's root directory");
        throw err;
      }
      if (file.size > PANEL_ASSET_MAX_BYTES) throw new Error(`it is larger than ${Math.round(PANEL_ASSET_MAX_BYTES / 1000)} KB`);
      const { data } = await unitFsFor(root).readRange(file.real, 0, file.size, file.ident);
      return { name: basename(file.real), bytes: data };
    },
  });
  hub.panels = panels;
  void panels.reconcileOnBoot(); // 上一个进程在画的那一版丢了：标成 failed，聊天里的块跟着改

  // 远程协助（research/remote-assist-plan-2026-10-12.md）：租户自己的 Windows / Linux / macOS 机器外连到这台 Studio。主机表在数据目录（0600），
  // 任务在内存 + <dataDir>/remote-assist/；能力开关 = 公网 https 地址 + 门户下载根都在（remoteAssistUrlsOf）
  /** iPhone 推送 hook 能不能让这只 Assistant 起轮（触发前、投递落队前、放持有队列前都用这一个）。 */
  const hookEligible = (staffId: string, room: string, createdBy: string): { ok: true; authorName: string } | { ok: false; gone: boolean; why: string } => {
    const row = db.getStaff(staffId);
    if (!row) return { ok: false, gone: true, why: "the assistant was deleted" };
    if (!row.ownerUserId || row.ownerUserId !== createdBy || parseIphoneRoom(room) !== createdBy) return { ok: false, gone: false, why: "the assistant's owner changed" };
    if (!iphoneAllowedFor(row)) return { ok: false, gone: false, why: "the assistant is or was shared" };
    if (!row.enabled || !(staffManagerRef?.acceptsRoomMessage(staffId) ?? false)) return { ok: false, gone: false, why: "the assistant does not take messages now" };
    const owner = db.getUserById(createdBy);
    if (!owner || !iphoneRoomAlive(db, room)) return { ok: false, gone: false, why: "the owner is not a member now" };
    return { ok: true, authorName: owner.name };
  };
  const remoteAssist = new RemoteAssistManager({
    dataDir: cfg.dataDir,
    table: new RemoteHostTable(cfg.dataDir),
    broadcast: (projectId, frame) => hub.broadcast(projectId, frame),
    // 成员的 iPhone 插件房间（iphone:<userId>）给人看的名字：「<他的名字>'s iPhone」（配对页、enroll 回包、genkiai-assist 的窗口标题都用它）
    projectName: (projectId) => registry.get(projectId)?.name ?? iphoneRoomName(projectId),
    urls: () => remoteAssistUrlsOf(cfg),
    // 重新接入批准（Ethan 2026-10-13）：项目聊天里的卡（同一个询问卡注册表）+ 决定落一行系统消息
    asks,
    notice: (projectId, text, tone) => hub.remoteAssistNotice(projectId, text, tone),
    // 配对前的撞名检查（插件房间 iphone:<userId> ↔ iphone_<userId> 的老项目）：全部项目 id 与每位成员的插件房间 id
    roomIds: () => [...registry.list().map((p) => p.id), ...db.listUsers().map((u) => iphoneRoomOf(u.id))],
    // 主机侧入口的房间闸：插件房间活着 = 这个人还在、还是成员、不是演示账号
    privateRoomAlive: (projectId) => iphoneRoomAlive(db, projectId),
    // 插件房间的主机表变了 ⇒ 这位成员的 `plugins` 帧
    privateRoomChanged: (projectId) => {
      const userId = parseIphoneRoom(projectId);
      if (userId) hub.broadcastPlugins(userId);
    },
    // 插件房间有主机来问重新接入：只推这位成员本人。点开推送落到他的默认 Assistant 房（插件房间不是聊天房，端上没有它的页面），正文写明去 Plugins › iPhone 答
    pushRoomOwner: (projectId, body) => {
      const userId = parseIphoneRoom(projectId);
      const landing = userId ? db.aideOf(userId) : null;
      if (!userId || !landing) return;
      const note: PushNote = { title: roomPushTitle("iPhone", spaceLabelFor(cfg)), body, tab: "chat" };
      push.notifyUsers([userId], staffRoomKey(landing.id), note);
      webPush.notifyUsers([userId], staffRoomKey(landing.id), note);
    },
    // 手机检查作业的作业文件与实时画面的 helper 都是这一份（发布树，席位改不了）
    iphoneScriptPath: resolve(platformSkillsDir(cfg), "remote-iphone/iphone.py"),
    // 2026-11-24 · 手机操作锁的「持锁席位忙不忙」（staffManagerRef 在下面赋值；锁只在运行期问）与推送记录
    seatBusy: (partyId) => (partyId.startsWith("staff:") ? (staffManagerRef?.seatBusy(partyId.slice("staff:".length)) ?? false) : false),
    seatEligible: (partyId) => {
      const row = partyId.startsWith("staff:") ? db.getStaff(partyId.slice("staff:".length)) : null;
      return !!row && iphoneAllowedFor(row);
    },
    phoneNotes: true,
    // 2026-11-24 · iPhone 推送 hook：与 Assistant 房的定时任务到点同一条投递路（以 hook 作者 = 主人的名义、meta.cron、落任务页）
    phoneHooks: {
      // 回 hub 投递链的 promise：落库或进队之后才 resolve，hook 的游标等它（resolve 的是没投成的原因，null = 投了）
      deliver: (staffId, author, text, meta, admit) => hub.deliverStaffRoomText(staffId, author, text, undefined, undefined, undefined, meta, admit),
      // 只数这一条 hook 的（dropStaleCron 顺手撤掉的别的过期条目不算：那会让 hook 以为上一发没送出、重送）
      dropQueued: (staffId, jobId) => {
        const room = `staff:${staffId}`;
        const mine = held.list(room).filter((m) => cronMetaOf(m.meta)?.jobId === jobId).length;
        held.dropStaleCron(room, { jobId, nowMs: Date.now() });
        return mine;
      },
      eligible: (staffId, room, createdBy) => hookEligible(staffId, room, createdBy),
      // 投递链 resolve 了：这一发真在持有队列里，或已落进任务页（hub 写库出错也会 resolve，所以看一眼）
      confirm: (staffId, jobId, since) => {
        const room = `staff:${staffId}`;
        if (held.list(room).some((m) => cronMetaOf(m.meta)?.jobId === jobId)) return true;
        return db.messagesTail(room, 30, TASK_ROOM).some((m) => cronMetaOf(m.meta)?.jobId === jobId && m.createdAt >= since - 1_000);
      },
    },
  });
  function iphoneRoomName(projectId: string): string | null {
    const userId = parseIphoneRoom(projectId);
    if (!userId) return null;
    const owner = db.getUserById(userId);
    return owner?.name ? `${owner.name}'s iPhone` : "iPhone";
  }
  /** 一位成员 iPhone 插件房间的主机表（至多一台）；这台 Studio 没有远程协助、或他的房间不活 ⇒ null。插件帧、起轮段同一个口。
   *  主机表读不出（坏表 / 权限不对）也回 null、记一行：每条连接的首帧与每只 Assistant 的起轮都经这里，不能跟着一起坏。 */
  const iphoneHostsOf = (room: string): RemoteHostInfo[] | null => {
    if (!remoteAssist.enabled() || !iphoneRoomAlive(db, room)) return null;
    try {
      return remoteAssist.hostsOf(room);
    } catch (err) {
      log.warn("iphone plugin hosts unavailable: remote host table unreadable", { room, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  };
  /** 席位每轮开头的主机现状段（Ethan 2026-10-12：每轮自动把主机状态给 AI）—— 对话席 / 聊天引擎轮 / Auto-Run / 定时任务四处同一个口；没配主机 ⇒ ""。 */
  const remoteSectionFor = (projectId: string): string => remoteAssist.promptSection(projectId);

  // Live View（2026-08-29）：每用户"自己的云端浏览器"实时画面 + 接管。指纹在 upgrade 时
  // 从已鉴权身份推导（live-view.ts），/ws/liveview 分支必须先于宽匹配的 /ws。
  // 2026-09-24 洞 3 · 模块从发布树取（platformSkillsDir）：租户机的生效 skills 根是数据卷上的播种拷贝、不是发布树，不能 import 进 Studio 主进程
  const liveView = new LiveViewManager(agentCloakUpstream, { modulePath: resolve(platformSkillsDir(cfg), "cloak-browser/browser-state.mjs"), stateDir: resolve(cfg.dataDir, "cloak-state") });
  // 成员 iPhone 插件房间的手机实时画面（/ws/phoneview）。只给房间 id 里的那位成员本人（每条输入前再认），帧与状态从 remoteAssist 来
  const phoneView = new PhoneViewManager({
    remote: remoteAssist,
    isRoomOwner: (room, userId) => parseIphoneRoom(room) === userId && iphoneRoomAlive(db, room),
    tokenUser: (token) => auth.userByToken(token)?.id ?? null,
  });
  remoteAssist.attachLiveSink(phoneView);

  // 三者互相以回调接线；对象都在 main 完成装配后才会受理请求。
  // 直改㉞ · 切换期准入闸：四席 + Auto-Run 共用同一把（`hostDraining` 闭包），自更新器进快照 / 切换 / 重启时关、退回时开。
  // 母舰（不走自更新）上它永远开着 —— 各席多一次布尔读取，零行为差异。
  const hostDrain = new HostDrainGate();
  const hostDraining = (): boolean => hostDrain.closed();
  // R8-CQ-2 · 项目此刻还在且没在被 owner 删：引擎道 / 助手席 / cron 到点共用这一个判据（DELETE 链的 await 窗口里不起新轮）
  const projectLive = (projectId: string): boolean => registry.get(projectId) !== null && !registry.isDeleting(projectId);
  let orchestrator: AutoRunOrchestrator;
  let engineChat: EngineChatRouter;
  let assistant: ChatAssistant;
  // 静默持有队列：**两条聊天路由共用同一个实例**（B8 治本位——这套语义此前只长在引擎路由上，
  // 主项目恒 MAINTAIN 走对话助手，结构上接不住；再抄一份 kv 读写就是第二份实现）
  const chatProject = (id: string) => {
    const record = registry.get(id);
    return record && routesToAssistant(record) ? record : null;
  };
  const routeChangeNotice = (projectId: string, lang: User["lang"] | null): ChatMessage => ({
    id: newId("m"), projectId, authorId: "system", authorName: "System", kind: "system", createdAt: Date.now(),
    text: translator.peek({ projectId }, "The interrupted reply was not resumed because the project phase changed.", lang),
  });
  const held = new HeldQueue({
    db,
    persistMessage: hub.storeMessage,
    publishMessage: hub.publishStoredMessage,
    onChanged: hub.broadcastChatPending,
    // 2026-10-28 · 演示用户的持有消息：每日 AI 预算用完后不再起轮（demo-user.ts）
    // T350 review#55 [1] · 作者此刻已经进不了这间房（被移出团队、Assistant 取消共享、账号没了）⇒ 压着的那条不放出来起轮
    admit: (m) => {
      if (!heldAuthorAllowed(m, { userOf: (id) => db.getUserById(id), canAccess: (user, roomKey) => hub.canAccess(user, roomKey) })) return HELD_REFUSED_NO_ACCESS;
      if (isChatSeatResume(m) && !parseStaffRoom(m.projectId)) {
        const project = registry.get(m.projectId);
        if (!project) return HELD_REFUSED_NO_ACCESS;
        if (!routesToAssistant(project)) return { reason: "project left the chat seat", notice: routeChangeNotice(m.projectId, db.getUserById(m.authorId)?.lang) };
      }
      return db.getUserById(m.authorId)?.demo === true && activeDemoBudget()?.exhausted() === true ? HELD_REFUSED_DEMO_BUDGET : true;
    },
  });

  // 2026-09-24 · 从前这里接着 T158 的 Space 级平台绑定（凭据注册表 + 三席共用的席位凭据投递闭包），已整体删除：
  // 机器级凭据改住项目 / 共享域。`tenantSpawn` / `seatWrap` 的 `seatSecrets` 通道留在 exec.ts，等注入式 CLI 凭据复用。

  const sessions = new ProjectSessionManager({
    cfg,
    db,
    allProjects: () => registry.list(), // 2026-09-17 共享域：domainSeatContext 的全量项目清单（成员 / 兄弟 / 隔离 deny 都要它）
    notifyUrl: cfg.notifyUrl, // 2026-10-23 · relay Notify 通道的公开口（genkiai-notify）
    codexPluginHost,
    broadcast: (projectId, frame) => hub.broadcast(projectId, frame),
    broadcastProjects: hub.broadcastProjects,
    hostDraining, // AUDIT 3de86202 #1 · 切换期准入闸的中央入口：runExclusive / compactContext 闸关即拒（review 钮 / phase 回拨 / compact 直呼方全兜住）
    projectLive, // R8-CQ-2 · 正在删的项目：runExclusive / compactContext 不起轮、不懒建状态
    toolUse: hub.broadcastToolUse,
    toolRetarget: hub.retargetLiveTool,
    toolTurnEnded: (projectId, turnId) => hub.toolTurnEnded(projectId, turnId),
    // 多 Chat 标签页：非 mention 引擎轮（Auto-Run / phase 校正 / review …）的任务页解析
    // ——找未接手**且无未作答卡**的页，没有就新开（Meng 的任务输出路由规则 + 卡片阻塞
    // 双房定型（2026-09-01）：任务产出恒落固定 task 房
    resolveTaskRoom: (projectId) => hub.resolveTaskRoom(projectId),
    // 引擎席直写 db 不过 hub 的 persist 口：关闭页自动重开的账在这里补
    ensureRoom: () => {}, // 双房定型：固定房恒存在，无需建页兜底
    // 设置类通告每个打开页各发一份（Meng 2026-09-01）：项目级会话状态与任何一页的对话无关
    openRooms: () => ["chat"], // 双房定型：系统通告只落主对话（任务面只装任务产出）
    // 二调：对话席占道段（externalTurn）的 turn 帧归对话席的页（三点按页渲染的事实源）
    chatSeatRoomOf: (projectId) => hub.chatSeatRoomOf(projectId),
    phaseStateOf: (record) => phase.stateOf(record),
    // 轮外收尾（后台任务完成的 CLI 自发总结）回灌 plan-drive 续跑判定——轮外通道的
    // PLAN_CONTINUE 此前无人消费，续跑链静默断（2026-07-20 bugfind #1 根因修复）
    onOutOfTurnSettled: (record, tail, turnId) => engineChat?.onOutOfTurnSettled(record, tail, turnId),
    // B22：「已接单」灯的第二事实源——Auto-Run 运行态期间 drain 不挂锁 waiter（挂了就是
    // 阶段间隙插队），queued 章改由 mention 的排队/持有事实维持
    externalQueued: (projectId) => engineChat?.hasQueued(projectId) ?? false,
    // MCP 缺席不再静默：聊天播报由 sessions 自己做，这条只负责把它记进**当前那个 item** 的
    // runLog —— 否则事后翻账只知道"那天有台 MCP 挂了"，不知道哪一轮因此没能弹卡。
    onMcpProblems: (record, problems) => {
      orchestrator?.noteOnCurrentItem(record.id, `MCP unavailable: ${problems.map((p) => `${p.server} (${p.kind})`).join(", ")}`);
    },
    // T186 · 退出行的相位那一格（同上：orchestrator 晚一步装配，照 onMcpProblems 的先例懒读）
    autoRunPhaseOf: (projectId) => orchestrator?.runStateOf(projectId)?.phase ?? null,
  });

  const testRetryBackoff = testAutoRetryBackoffMs();
  // bugfind #1（audit @ a031ee06）· 关停旗声明在这里而不是 listen 那段：broadcastRun 与提及路由的 shuttingDown 钩子在开机 reconcile
  //（rehydrate → drain）就会被读，声明放后面 = TDZ ReferenceError（修复首版就红在 chat-queue 冒烟的重启用例上）。
  let shuttingDown = false;
  // 2026-10-23 · relay Notify 通道：席位提示词按 userId × 项目取 notify token（NotifySync 在上面与 webPush 一起建好，先于开机对账接线）
  // 2026-10-23 · 席位凭据 = 本轮新铸的 notify token（人 × 项目；Assistant 房间 = staff:<id>）；没接 relay / 还没拿到 host secret ⇒ null
  // 2026-10-30 自节点 · 没有 relay 隧道 / 管理口 ⇒ 节点自己开 genkiai-notify 口（notify-local.ts：token 本地签、发送走 PushService + WebPush、提醒落 kv）
  const localNotify = cfg.node
    ? new LocalNotify({ db, push, webPush, users: () => db.listUsers(), roomName: (projectId) => notifyRoomNameOf(projectId, { projectName: (id) => registry.get(id)?.name, staffName: (id) => db.getStaff(id)?.name }), nodeName: cfg.node.name })
    : null;
  localNotify?.start();
  // T350 · opts.row：定时任务的轮把这一轮的 Logs 行 id 签进 token（点开推送落到那一行）
  const notifyIdOf = (userId: string, projectId: string | null, opts?: NotifyTokenOpts): string | null => notifySync?.tokenFor(db.getUserById(userId)?.email, projectId, opts) ?? localNotify?.tokenFor(db.getUserById(userId)?.email, projectId, opts) ?? null;
  orchestrator = new AutoRunOrchestrator({
    remoteSectionFor,
    notifyIdOf,
    db,
    registry,
    sessions,
    // 冒烟缝（只在 NODE_ENV=test 接受）：隔离实例缩短自动重试的退避；生产恒用 AUTO_RETRY_BACKOFF_MS
    ...(testRetryBackoff ? { autoRetryBackoffMs: testRetryBackoff } : {}),
    // 2026-09-13 · 档位存储含量（relay hello.ok 的 plan）：超含量拒起新 run；母舰 / 未接 relay ⇒ null（env 或缺省 300）
    storageQuotaGb: () => hostPlan()?.storageGb ?? null,
    // B22：run 状态每次广播后复查——已离开运行态（idle/paused）就补投运行期间攒下的 @。
    // 所有收尾路径（finalizeRun / 暂停落定 / stop-on-paused）都必经 broadcastRun，单点全覆盖；
    // dispose（项目删除）不广播也无需投递。onRunSettled 无积压时 no-op，run 启动的广播天然跳过。
    // 2026-08-08 起助手路由同款（「run 期间聊天一律排队等」）：两侧各自按 held 批次归属
    // （routeOf）把关，不会双消费。
    broadcastRun: (projectId) => {
      hub.broadcastRun(projectId);
      // bugfind #1（audit @ a031ee06）· 关停中不再 kick：run 落定的补投会让提及路由 / 对话席在 runExclusive 已拒一切新轮的进程里
      // 起轮 —— 提及路由的 drain 会原地转成微任务死循环（SIGTERM 失效）。关停期的 held / pending 原样留给下一个进程的 rehydrate。
      if (shuttingDown) return;
      if (!orchestrator.isActive(projectId)) {
        const record = registry.get(projectId);
        if (record) engineChat.onRunSettled(record);
        if (record && routesToAssistant(record)) assistant.onRunSettled(projectId);
      }
    },
    broadcastQueue: hub.broadcastQueue,
    broadcastProjects: hub.broadcastProjects,
    hostDraining, // 直改㉞ · 切换期准入闸：闸关 ⇒ start() 拒、聊天里一句 warn
    // 多 Chat 标签页：Auto-Run 的播报（run 起止/阶段公告）跟任务输出同页——
    // 落进任务页（未接手的页；没有就新开），别插进用户接手的对话页
    persistMessage: (m) => hub.persistMessage(m.room !== undefined ? m : { ...m, room: hub.resolveTaskRoom(m.projectId) }),
    // run 状态 `room` 格（发送位忙态按页收窄）：只探不建，与关页守卫同一份谓词
    taskRoomOf: (projectId) => hub.peekTaskRoom(projectId),
    // T105 · 组边界让路窗（当前组全员终态后、下一组首轮前——运行中唯一放行点）：
    // run 仍 active；两条真实消费者轮流一批一轮地投递，直到共用 held FIFO 与窗口中新到的 @
    // 都落定。外部轮占着 ProjectSession 时 Auto-Run await。
    drainHeldForYield: async (record, signal) => {
      for (;;) {
        if (signal.aborted) return;
        engineChat.drainForRunYield(record);
        if (routesToAssistant(record)) assistant.drainForRunYield(record.id);
        if (
          held.count(record.id) === 0 &&
          engineChat.isRunYieldIdle(record) &&
          assistant.isRunYieldIdle(record.id)
        ) return;
        await waitForYieldTick(signal);
      }
    },
    notify: notifier.notifyProject,
    onChatSeenChanged: hub.broadcastChatPending,
    // 「busy 时排队开始」的助手侧事实源（2026-08-18 bugfix）：闭包晚绑定（assistant 在
    // orchestrator 之后构造，broadcastRun 里同款写法）；start 只可能经 hub 输入到达，
    // 届时两者都已就绪。
    assistantBusy: (projectId) => assistant.hasTurnInFlight(projectId),
    assistantTurnId: (projectId) => assistant.turnIdInFlight(projectId), // 2026-09-23 · 等聊天轮超阈值那一行要点名在等哪一轮
    // T127 · 额度耗尽自愈的两只手：选人只认每账号 live 读数（quota-heal 的归属纪律；W6 起令牌账号按撞限记忆排最后），
    // 换人走 switchCliAccount（注册表 + 重跑注入 + 凭据版本 +1，不重启）。
    quotaHeal: createQuotaHeal({ repoRoot: cfg.repoRoot }),
    usageLeaders: (provider) => usageLeaders(provider), // W6 · 撞限留痕点名本周烧量前几名
    // T178 · 闸宿主化：真引擎实例才接线。mock 实例（冒烟/开发）绝不能真的 spawn codex，
    // 缺席 ⇒ 两闸按 legacy 模型自跑路径走，行为与接线前逐字一致。skills/ 缺席（租户 host
    // 从 S3 源包起建）时 createGateHost 的两条管线各自 fail-open 回 null，同样回退。
    ...(cfg.engine === "mock" ? {} : { gateHost: createGateHost({ repoRoot: cfg.repoRoot, skillsRoot: cfg.skillsRoot, modelCatalogJson: () => modelConfig.mergedCatalogJson(), reviewSettingsFor: (path) => { const record = registry.list().find((p) => p.path === path); return reviewSettings(record ? db.getProjectMeta(record.id) : {}, cfg); } }) }),
    // 2026-09-06 · item 收尾自动推送（Ethan 直改）：与 gateHost 同一道门 —— 只给真引擎实例；mock 实例 / 冒烟绝不
    // 往任何远端推。policy（只主项目、STUDIO_AUTO_PUSH=0 逃生口）与 git 细节在 auto-push.ts。
    ...(cfg.engine === "mock" ? {} : {
      autoPush: (record: ProjectRecord) => {
        const skip = autoPushPolicy(record);
        return skip ? Promise.resolve({ kind: "skipped" as const, reason: skip }) : autoPushProject({ projectId: record.id }, record.path);
      },
    }),
  });
  // 额度拒绝的唯一判真处（cli-usage）把归因结果交给自愈闸。**只此一处接线**：
  // 两个引擎的上报路径都汇进 logCliUsageLimitRejection，这里不需要各接一遍。
  setUsageLimitSink((event) => orchestrator.noteUsageLimit(event));

  // 2026-10-10 · 成员邮箱（staff/mail.ts）：传输要等 relayAdmin 建好（下方）才定，先占个引用位（staff 帧 / 两席的本轮邮箱段经它现问）
  let mailService: MailService | null = null;
  /** 项目席（对话席全权限轮 / 聊天引擎轮）的本轮邮箱段：发起人有激活邮箱，或发起人是 Space 管理员且项目里有成员开了邮箱 ⇒ 段；否则 ""。
   *  候选口径与 http.ts handleInternalMail 的选择卡同一个（MailService.pickCandidates + isSpaceAdmin + usersForProject）。 */
  const projectMailSection = (projectId: string, principalId: string): string => {
    const svc = mailService;
    const p = db.getUserById(principalId);
    if (!svc || !p) return "";
    const visible = db.usersForProject(projectId).map((u) => ({ id: u.id, name: u.name }));
    if (svc.pickCandidates(visible, { id: p.id, name: p.name }, isSpaceAdmin(p, cfg, db)).length === 0) return "";
    return mailTurnSection({ principalName: p.name, project: true, roomShared: true });
  };
  // T313 · 写道判定的唯一口子（lane-block.ts）：两席的 engineFree 由它派生，cron 席降级时把同一份原因与占道者并进 turn end
  const laneBlock = (projectId: string) => laneBlockOf({ engineLockReason: () => sessions.engineLockReason(), isBusy: (p) => sessions.isBusy(p), laneHolderOf: (p) => sessions.laneHolderOf(p) }, orchestrator, projectId);
  assistant = new ChatAssistant({
    notifyIdOf,
    notifyUrl: cfg.notifyUrl,
    cfg,
    translator,
    db,
    allProjects: () => registry.list(), // 2026-09-17 共享域：domainSeatContext 的全量项目清单
    held,
    chatTurns,
    // 第 4 位是 hub 的 roomOverride（对话席不用），quietUnread 走第 5 位（2026-09-22 review #2）
    postMessage: (projectId, text, turnId, opts) => hub.postAssistantChatMessage(projectId, text, turnId, undefined, opts),
    streamDelta: hub.streamChatDelta,
    // 对话席的工具滚动位带上落点页（本轮锚定页，缺省最近人声页）——客户端按活跃标签页过滤渲染
    streamTool: (projectId, turnId, name, summary, sub, msgId) => hub.broadcastToolUse(projectId, turnId, name, summary, hub.chatSeatRoomOf(projectId), sub, msgId),
    retargetTool: hub.retargetLiveTool,
    // cron 任务轮起轮钉任务页 / 收尾清（回复、增量、工具帧、ask 卡的落点全跟它）
    setTurnRoom: hub.setChatTurnRoom,
    upsertReply: hub.upsertAssistantReply,
    replySettled: hub.touchAssistantReplySettled, // 轮末补盖未读水位（2026-10-17）
    // 2026-09-10 · Codex 插件安装确认卡（对话席跑 codex 时弹）；卡与留痕钉对话席此刻的输出页
    codexPluginHost,
    chatSeatRoomOf: (projectId) => hub.chatSeatRoomOf(projectId),
    // T267 · 对话席看门狗到点卡（继续等待 / 中止）：卡走 ask 的现成通道，恢复 / 取消时宿主定点撤回
    watchdogAsks: {
      open: (opts) => asks.registerLocal(opts),
      withdraw: (askId) => void asks.withdraw(askId, withdrawalReason("this timeout question was withdrawn because the reply resumed or ended.")),
    },
    // chat 即工作（2026-07-12）：引擎道空闲 → 助手全权限轮并入引擎单飞锁；
    // 非 run 的忙/锁 → 该轮自动降级只读（2026-10-25 Ethan：回复前先落一条系统行说明本轮只读、被谁占道，lane-notice.ts）。
    // Auto-Run 运行态则一律静默持有、收尾补投
    // （2026-08-08 Ethan 拍板「run 期间聊天一律排队等」，对齐引擎路由 B22——交互式
    // 问答与 run 穿插会造成混乱场景）
    engineFree: (projectId) => laneBlock(projectId) === null,
    laneBlockOf: laneBlock,
    // 只读降级的可见提示：一条系统行（与 T210 持有回执同形）落进 Chat，不进模型转写
    postSystemNotice: (projectId, text) => hub.persistMessage({ id: newId("m"), projectId, authorId: "system", authorName: "System", kind: "system", text, meta: { ui: { tone: "info", icon: "pause" } }, createdAt: Date.now() }),
    runActive: (projectId) => orchestrator.isActive(projectId),
    runYielding: (projectId) => orchestrator.isYielding(projectId),
    routesToAssistant: (projectId) => {
      const record = registry.get(projectId);
      return !!record && routesToAssistant(record);
    },
    hostDraining, // 直改㉞ · 切换期准入闸：闸关 ⇒ 消息持有、debounce 到点不 spawn
    projectLive, // R8-CQ-2 · 正在删的项目：到点不 spawn、重跑丢掉
    holdEngineLane: (projectId, detail, fn, holder) => {
      const record = registry.get(projectId);
      return record ? sessions.runExternalExclusive(record, detail, fn, undefined, holder) : fn();
    },
    getProjectPath: (projectId) => registry.get(projectId)?.path ?? null,
    onReadCommitted: (projectId, readTs) => {
      const record = registry.get(projectId);
      if (record) engineChat?.commitAssistantRead(record, readTs);
    },
    onSettled: (projectId) => {
      const record = registry.get(projectId);
      if (record) engineChat?.onAssistantSettled(record);
    },
    setTyping: (projectId, active) => {
      hub.broadcastAiTyping(projectId, active);
      hub.broadcastProjects();
    },
    onReadAdvanced: hub.broadcastChatPending,
    advanceChatClock: hub.advanceMsgClock,
    // 聊天轮的后台任务并入引擎同一张 bgTasks 表（Status 卡可见 + bg 帧广播）
    reportBgTask: (projectId, ev) => {
      const record = registry.get(projectId);
      if (record) sessions.chatBgTask(record, ev);
    },
    // 聊天轮的上下文占用并入引擎同一张 ctx 状态（Status ContextRow）——主项目聊天恒走
    // assistant，New Chat 清掉引擎 ctx 槽后没有这条道就只能等下一次 Auto-Run 才有读数
    reportCtx: (projectId, ev) => {
      const record = registry.get(projectId);
      if (record) sessions.chatCtx(record, ev);
    },
    // 终态结果推送（成功正文或失败通告，白名单①/⑧）：与 engine-chat
    // 同一 notifier.notifyProject 双通道扇出 + 同一 buildEngineChatAnsweredNote 摘要（tab:chat）
    // T156：收件人收窄到**这一轮被回答到的提问者**（认不出则由 notifyAskers 回全员）
    // T350 · `opts.row`：这一轮答的是任务 Logs 里某一行下面的回复 ⇒ 点开推送落到那一行（tab = tasks，载荷带 row）
    notifyAnswered: (projectId, replyText, askerIds, opts) => {
      const record = registry.get(projectId);
      if (!record) return;
      const note = buildEngineChatAnsweredNote(record, replyText);
      notifier.notifyAskers(askerIds ?? [], projectId, opts?.row ? { ...note, tab: "tasks", row: opts.row } : note);
    },
    // T92 · 决策卡的单调计数（与 engine-chat 同一个 hub 计数器，两席各写一份必然漂开）
    asksRaisedCount: hub.asksRaisedCount,
    mailSectionFor: projectMailSection,
    remoteSectionFor,
    // 2026-11-16 · 主项目的服务控制段按发起人分叉。判据 = Admin 团队的成员（Ethan：Admin 团队的人都有重启的权限）。
    // 主项目只有 Admin 团队看得见（ws-hub.ts `canAccess`），所以能在这里说话、答卡的人都过这一条。运维页的闸是另一条（http.ts `isGenkiAIAdmin`）
    serviceAdminOf: (principalId) => db.isAdminMember(principalId),
  });
  assistant.reconcileInterruptedReads(registry.list().map((record) => record.id));

  // 非 maintain 阶段的人类消息 → 引擎轮（DESIGN=Plan 模型 / DEVELOP..DEPLOY=Dev 模型；
  // DEVELOP 附带 plan drive 续航链）
  engineChat = new EngineChatRouter({
    notifyIdOf,
    db,
    sessions,
    persistMessage: hub.persistMessage,
    held,
    phaseOf: (record) => phase.stateOf(record).phase,
    onPendingChanged: hub.broadcastChatPending,
    // 切进 maintain 时解散引擎队列：未投递的 @ 移交对话助手接手（绝不静默蒸发）
    handToAssistant: (projectId) => assistant.onChatMessage(projectId),
    assistantBusy: (projectId) => assistant.isBusy(projectId),
    // B22：持有释放判据补上 Auto-Run 运行态——与 ChatAssistant 的 engineFree/runActive 同一事实源
    runActive: (projectId) => orchestrator.isActive(projectId),
    runYielding: (projectId) => orchestrator.isYielding(projectId),
    cancelAssistantPending: (projectId) => assistant.cancelPendingForEngineHandoff(projectId),
    cancelUnreadRestarts: (id, read) => hub.cancelUnreadRestarts(id, read, (m) => routeChangeNotice(id, db.getUserById(m.authorId)?.lang)),
    hostDraining, // 直改㉞ · 切换期准入闸：闸关 ⇒ @ 持有、不挂引擎锁 waiter
    // bugfind #1（audit @ a031ee06）· 关停闸：SIGTERM 之后 drain 不起轮、不转圈（held / pending 留给下一个进程）
    shuttingDown: () => shuttingDown,
    // engine-chat 回合收尾推送（T5）：与 ask/入队推送同一 notifyProject 双通道扇出；
    // 前台静音是 iOS 行为（GenkiCore `SystemPush` / `PushRules`）；web 没有前台静音（client/web/public/sw.js 的 push 处理器无条件展示）；
    // orchestrator phase 走独立 runExclusive 不经此
    // T156：与对话席同一个漏斗 —— 合并 drain 的一轮里，被回答到的**每一个** @ 的人都收到
    notify: (projectId, note, askerIds) => notifier.notifyAskers(askerIds ?? [], projectId, note),
    // T6 未读标记：drain 收尾标记 lastChatReplyAt 后刷新项目列表，让未在看的用户 rail 显示未读
    refreshProjects: hub.broadcastProjects,
    // T92 · 决策卡的单调计数（与 ChatAssistant 同一个 hub 计数器）
    asksRaisedCount: hub.asksRaisedCount,
    // 2026-09-16 · Codex 并入回执无法确认时的隔离口（与撤单同一实现：engineSkip 打标 + 重播帧）
    skipMessage: hub.markEngineSkip,
    // 2026-10-10 · 成员邮箱的本轮段（与对话席同一个口）
    mailSectionFor: projectMailSection,
    remoteSectionFor,
  });

  // 会议录音流水线（Chat「开会」开关）：转写 → dev 模型抽调整方案 → 两轮 ask 勾选 → 写队列。
  // 归档刻意走 hub.fileChatItems（与 genkiai-file 同一条：去重 + Clerk 播报；T56 起无相位封板守卫），
  // 播报走 postAssistantChatMessage（纪要/对话是 GenkiAI 的产出，要 markdown 渲染与头像）。
  // 2026-09-17 · 平台会议转写代理此刻可不可用（启动 / 周期探针写它；见下方 probeVoice）。
  // 2026-09-20（audit @ c5e6df71 #1 major 收口）· 两个位提成 `VoiceProbeState`：闸门读 `meetingOk`、
  // 措辞读三态 `meeting`。提出去是为了能**行为级**驱动迁移（成功→掉线那一格从前只有源码锚，证明不了）。
  const voiceProbe = new VoiceProbeState();
  const meeting = new MeetingPipeline({
    cfg,
    asks,
    translator,
    // 会话落库 = 失败之后还能「重新处理」的把手（录音无法二次录制）
    saveSession: (row) => db.saveMeetingSession(row),
    loadSession: (id) => db.getMeetingSession(id),
    listFailedSessions: () => db.listFailedMeetingSessions(),
    dropSession: (id) => db.deleteMeetingSession(id),
    postMessage: (projectId, text, room) => hub.postAssistantChatMessage(projectId, text, undefined, room),
    publishState: (projectId, state) => hub.broadcast(projectId, { t: "meeting", projectId, state }),
    // 会议认页（audit#2 @ 55028634 F2）：Clerk 逐条回执钉回录音发起页
    fileItems: (projectId, items, room) => hub.fileChatItemsChecked(projectId, items, room),
    getProjectPath: (projectId) => registry.get(projectId)?.path ?? null,
    getProjectName: (projectId) => registry.get(projectId)?.name ?? projectId,
    // 声纹（T39）：**全量**候选池 —— 匹配在转写之后按标签分批探测，没有"本场带谁"这一步。
    // 库的事收敛在 db，pipeline 只认音频与文本（与其余 deps 同规矩）。
    //
    // **"这场会议该拿谁的声纹库去认"**由 `poolTeamIds` 定（库按 team 存、会议按项目跑，
    // 那是两者唯一的接缝，单拎成纯函数就是为了能直接断言它）。这里只负责把两个来源查出来。
    listVoicePrints: async (projectId, submitterId) => {
      const pool = poolTeamIds({
        projectTeamIds: db.teamIdsForProject(projectId),
        submitterTeamIds: db.teamsOfUser(submitterId).map((t) => t.id),
      });
      const seen = new Set<string>();
      const out: Array<{ id: string; userId: string; name: string; audioPath: string }> = [];
      for (const teamId of pool) {
        for (const row of db.listVoicePrintRows(teamId)) {
          if (!row.audioPath || seen.has(row.id)) continue;
          seen.add(row.id);
          // 显示名优先取**当前**的成员名（`userName` 是按 userId 实时解析的）——
          // Google 那边改了名字纪要就跟着改；`name` 是入库快照，只在账号没了时兜底。
          out.push({ id: row.id, userId: row.userId, name: row.userName ?? row.name, audioPath: row.audioPath });
        }
      }
      return out;
    },
    // 只落库。**没有广播** —— 声纹随 `/api/teams` 走，管理面板下次打开时自然拿到新的
    // lastUsedAt；为它单开一条 WS 广播等于把"按 team 的东西"塞进按项目分发的通道。
    markVoicePrintsUsed: (ids) => db.markVoicePrintsUsed(ids, Date.now()),
    // staff/aide 房录音（2026-08-26）：转写文本按 chat.send 同一入口物化成提交者本人的
    // 消息 —— 持有/FIFO 语义与打字完全一致，席位照常起轮。
    deliverUserText: (staffRoomId, submitter, text, room) => hub.deliverStaffRoomText(staffRoomId, submitter, text, undefined, room),
    // 2026-09-09（Ethan）：**单人口述**换 Gemini 3.x Flash，经平台（同一把网关 key、同一份每日预算）。
    // `voicePlatform` 在下面才建，但这个闭包只在真有人录音时才跑 —— 到那时它早就装好了。
    transcribeSolo: async (file, submitterId) => {
      const u = db.getUserById(submitterId);
      return transcribeDictation({ file, platform: voicePlatform, user: { id: submitterId, ...(u?.email ? { email: u.email } : {}) } });
    },
    // 2026-09-17 · 会议 diarize 的平台代理：本机没 OpenAI key 的 Studio（租户 Space）把切片 / 探测片交平台打 OpenAI。
    // 只在探针说「平台配了 key 且 relay 放行那条路」时给 transport；否则 null ⇒ 入口照旧报未配置（点下去才失败是 2026-09-08 撞过的误导）。
    platformMeeting: (submitterId, opening) => {
      if (!voicePlatform || !voiceProbe.meetingOk) return null;
      // （拒收时说哪一句由 platformMeetingPending 决定；闸门判据不变）
      const u = db.getUserById(submitterId);
      const user = { id: submitterId, ...(u?.email ? { email: u.email } : {}) };
      // `opening`（第三版）：这场的开场授权随每一段带到平台，本周超过宽限时凭它照常转
      return { kind: "platform", call: (audio, knownSpeakers, probe) => voicePlatform.transcribeMeeting(user, audio, { knownSpeakers, probe, ...(opening ? { opening } : {}) }) };
    },
    // 2026-09-20 · 有平台通道、但此刻根本问不到平台（还没问到 / 刚断）⇒ 能力**未知**：拒收的话换成「还没就绪、等一下再点重新处理」。
    platformMeetingPending: () => Boolean(voicePlatform) && voiceProbe.meeting === "unknown",
    // 2026-09-13 · 会议转写按周分钟额度（每人每周，平台同一本账）：转写前核对剩余、转写后按录音时长记账。
    // 这台 Studio 没有平台通道（直连自用、无记忆服务）⇒ 不设额度（voicePlatform 为 null 时闭包回 null / 空转）。
    meetingQuota: {
      // 2026-09-17 · 交整份周快照（不再夹成非负剩余）：额度只闸开场，开了场照常处理、本周分钟可记成负数。
      // 第三版：带着这场的开场授权去平台**准入**（`admit:true`）——授权有效就消费放行；没带 / 无效但本周还开得了就由平台补签正本放行；
      // 都不行 ⇒ 不放行。老平台不答（`admitted` 缺席 ⇒ null）⇒ 流水线按当前余额判。
      week: async (submitterId, opening) => {
        if (!voicePlatform) return null;
        const u = db.getUserById(submitterId);
        const b = await voicePlatform.budget({ id: submitterId, ...(u?.email ? { email: u.email } : {}) }, { admit: true, ...(opening ? { opening } : {}) });
        return b.week ? { week: b.week, admitted: typeof b.admitted === "boolean" ? b.admitted : null, opening: b.opening ?? null } : null;
      },
      charge: async (submitterId, seconds) => {
        if (!voicePlatform) return;
        const u = db.getUserById(submitterId);
        await voicePlatform.charge({ id: submitterId, ...(u?.email ? { email: u.email } : {}) }, { kind: "meeting", seconds });
      },
    },
  });

  // T351 · Teams 参会（meetbot/manager.ts）：一个项目同时一场。机器人在一只专用的云浏览器里以访客身份入会。
  // 火山 key（meetbot/keys.ts，方案 A）：平台给每一场建一把专用的、会议结束收回，租户机器上不存 key。平台不提供这一面时退回本机的 key（母舰）。
  const meetbotPlatform = (): VoicePlatformClient => {
    if (!voicePlatform) throw new Error("this Studio has no platform channel");
    return voicePlatform;
  };
  // 「我的声音」（meetbot/my-voice.ts）：每个人一个自己的音色。训练用本机的火山 key，所以只有本机有 key、并且配了槽位的 Studio 有这一项
  // 样本只在 Studio 的临时区里过一下（按端口分开，一台机器上的几个实例互不相碰），不进数据目录：备份镜像扫不到它
  let meetbotRef: MeetBotManager | null = null;
  const myVoices = new MyVoices({
    dataDir: cfg.dataDir,
    stagingDir: resolve(tmpdir(), `genkiai-myvoice-${cfg.port}`),
    localKey: () => cfg.volcKey,
    slots: () => cfg.volcVoiceSlots,
    // 2026-11-20 Ethan：现在只有 Studio 的 owner 能用。别的人在对话框里看到一项灰掉的「My voice」
    mayUse: (userId) => db.getUserById(userId)?.role === "owner",
    normalize: normalizeVoiceSample,
    // 正在一场会议里用着的槽位不换人
    slotInUse: (slot) => meetbotRef?.voiceInUse(slot) ?? false,
    userExists: (userId) => !!db.getUserById(userId),
  });
  myVoices.harden();
  const meetbot = new MeetBotManager({
    portTag: cfg.port,
    draining: () => hostDrain.closed(), // 切换期准入闸关着（Space 自更新 / 自节点自动更新）⇒ 不发起新的参会
    myVoice: (operatorId) => myVoices.speakerOf(operatorId),
    panels,
    project: (projectId) => {
      const rec = registry.isDeleting?.(projectId) ? null : registry.get(projectId);
      return rec ? { id: rec.id, name: rec.name, path: rec.path } : null;
    },
    keys: createMeetBotKeys({
      localKey: () => cfg.volcKey,
      platform: {
        meetbotGrant: (user) => meetbotPlatform().meetbotGrant(user),
        meetbotBeat: (user, grantId, seconds) => meetbotPlatform().meetbotBeat(user, grantId, seconds),
        meetbotRelease: (user, grantId, seconds) => meetbotPlatform().meetbotRelease(user, grantId, seconds),
      },
      // 探针的结论（平台配了火山账号密钥，且 relay 放行那条路）。这台 Studio 没有平台通道 ⇒ 探针不跑，这一位一直是 false
      platformReady: () => voiceProbe.meetbotOk,
      emailOf: (userId) => db.getUserById(userId)?.email ?? null,
    }),
    // 专用浏览器：给指纹 `mb-<会话 id>` 开一只（云浏览器按指纹各起一只 Chrome），拿浏览器级的 CDP
    openBrowser: async (fingerprint) => {
      const path = await cloakBrowserPath(agentCloakUpstream, fingerprint);
      const ws = cloakWebSocket(agentCloakUpstream, path, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      await cloakWsOpen(ws);
      return new CdpClient(ws as unknown as CdpSocket);
    },
    // 机器人脚本与头像是 Studio 自己的发布产物（`<serverRoot>/bin/meetbot/`），平台直读。头像的 SVG 文本先放进页面的一个全局变量
    // （脚本读不了文件），脚本拿它画摄像头那一路的画面
    botScript: async () => {
      const dir = resolve(cfg.serverRoot, "bin/meetbot");
      const [script, avatar] = await Promise.all([platformFs.readFile(resolve(dir, "bot-script.js"), "utf-8"), platformFs.readFile(resolve(dir, "avatar.svg"), "utf-8").catch(() => "")]);
      return `${avatar ? `window.__meetBotAvatarSVG = ${JSON.stringify(avatar)};\n` : ""}${script}`;
    },
    connectAsr: (url, headers) => new WebSocket(url, { headers }) as unknown as AsrSocket,
    brainThink: cfg.engine === "mock" ? mockBrainThink : claudeBrainThink,
    // 会议大脑的模型和 effort = Assistant 的标准，每一场开始时现取（owner：这是一个标准，标准调整时会议大脑跟着变）
    brainModel: () => {
      const catalog = currentCatalog();
      const model = assistantModelFor(catalog);
      return { model, effort: assistantEffortFor(catalog), provider: providerOf(model) };
    },
    // 会议大脑的拒读规则（meetbot/deny.ts）：密钥文件的名单；主项目另拒平台自己的目录、config.json 与数据库文件；
    // Studio 的数据目录与 Assistant 的席位根落在项目根之内时也拒。会议里任何人都能对它说话，所以按最严的一档给
    denyRules: (project) =>
      meetingBrainDenyRules({ projectPath: project.path, isMain: registry.get(project.id)?.isMain === true, dataDir: cfg.dataDir, staffRoot: cfg.staffRoot, pathOf: seatRulePath({ projectId: project.id }) }),
    broadcast: hub.broadcastMeetBot,
    // 会后：整份实时记录从「抽条目」那一步接进现有的会议流水线（纪要、两轮勾选、进队列）
    finish: (project, operator, transcript, durationMs) => {
      const out = meeting.submitTranscript({
        projectId: project.id,
        dialogue: transcript,
        durationMs,
        submitterName: operator.name,
        submitterId: operator.id,
        lang: db.getUserById(operator.id)?.lang,
        source: "Teams meeting",
      });
      if (!out.accepted) log.warn("meetbot record was not accepted by the meeting pipeline", { projectId: project.id, code: out.code, message: out.message });
    },
  });
  meetbotRef = meetbot;
  hub.meetbot = meetbot;
  hub.myVoices = myVoices;
  // 上一个进程留下的专用浏览器（Studio 被强杀、关停时没等到它关掉）：启动时关掉。参会的状态只在内存里，这些浏览器已经没有主人了。
  // 只动指纹以 `mb-` 开头的（参会专用），成员的个人浏览器不碰。每台 Studio 都查：没有本机 key 的 Studio 经平台拿 key 也能参会。
  if (cfg.engine !== "mock") {
    void (async () => {
      try {
        const status = await cloakStatus(agentCloakUpstream);
        const stale = Object.entries(status.processes ?? {})
          .map(([key, v]) => (key.startsWith("mb-") ? key : typeof (v as { seed?: unknown } | undefined)?.seed === "string" && (v as { seed: string }).seed.startsWith("mb-") ? (v as { seed: string }).seed : null))
          .filter((f): f is string => f !== null);
        for (const fingerprint of stale) {
          const ws = cloakWebSocket(agentCloakUpstream, await cloakBrowserPath(agentCloakUpstream, fingerprint), { perMessageDeflate: false });
          await cloakWsOpen(ws);
          const cdp = new CdpClient(ws as unknown as CdpSocket);
          await cdp.send("Browser.close", {}, null, 5_000).catch(() => undefined);
          cdp.close();
        }
        if (stale.length > 0) log.info("meetbot browsers left by the previous process were closed", { count: stale.length });
      } catch (err) {
        log.debug("meetbot orphan browser sweep skipped", { err: err instanceof Error ? err.message : String(err) });
      }
    })();
  }


  // 定时任务独立席位（2026-09-01 Meng 拍板）：prompt 型任务到点起一次性 CLI 轮，
  // 与主 chat 完全并行、上下文隔离；席位忙则本发直接丢弃。单写租约与 chat 席同一对闭包。
  // 在途账本：一发 cron（席位轮 / 内建动作）从起跑到收口在 kv 里有一条记录 —— 被重启打断的那一发，新进程启动时读得到（cron/run-ledger.ts）。
  const cronRuns = new CronRunLedger(db);
  bindCronRunLedger(cronRuns);
  const cronSeat = new CronSeat({
    remoteSectionFor,
    notifyIdOf,
    notifyUrl: cfg.notifyUrl,
    runLedger: cronRuns,
    cfg,
    chatTurns,
    db, // 2026-09-17 共享域：domainSeatContext 的查询面（域 / 成员）
    baselineKv: db, // T309 · 窗口摘要免打基线跨重启保留
    allProjects: () => registry.list(), // 2026-09-17 共享域：全量项目清单
    getProjectPath: (projectId) => registry.get(projectId)?.path ?? null,
    devModelOf: (projectId) => db.getProjectMeta(projectId).model,
    devEffortOf: (projectId) => db.getProjectMeta(projectId).effort,
    reviewSettingsOf: (projectId) => reviewSettings(db.getProjectMeta(projectId), cfg),
    subagentFloorOf: (projectId) => subagentFloorSection(db.getProjectMeta(projectId), cfg),
    codexPluginHost,
    engineFree: (projectId) => laneBlock(projectId) === null,
    laneBlockOf: laneBlock,
    holdEngineLane: (projectId, detail, fn, holder) => {
      const record = registry.get(projectId);
      // 占道段 turn 帧锚 task 房：cron 席的过程/产出全在任务面，主 chat 不该亮 typing
      return record ? sessions.runExternalExclusive(record, detail, fn, TASK_ROOM, holder) : fn();
    },
    runBlocksWrite: (projectId) => autorunBlockOf(orchestrator, projectId) !== null,
    autorunBlockOf: (projectId) => autorunBlockOf(orchestrator, projectId),
    postTaskLog: (projectId, ref, log, turnId, createdBy, run) => hub.postCronTaskLog(projectId, ref, log, turnId, createdBy, run),
    onRunningChanged: (projectId) => {
      hub.broadcastCron(projectId);
      hub.broadcastProjects(); // 项目行的 taskLive 跟着 cron 起落变（只读并行的 cron 轮不动 turn，列表不会自己重发）
    },
    userTzOf: (userId) => db.getUserById(userId)?.tz,
    browserPrincipalOf: (job) => {
      const authoredBy = db.cronAuthoredBy(job.id);
      const user = authoredBy && authoredBy === job.createdBy ? db.getUserById(authoredBy) : null;
      return user ? { id: user.id, name: user.name } : null;
    },
    // 2026-10-23 · notify id 给谁：真人创建者本人；Assistant 替项目建的（createdBy = staff:<id>）给那只 Assistant 的主人（review @ 461dd2d9 [3]）
    notifyPrincipalOf: (job) => {
      const direct = db.getUserById(job.createdBy);
      if (direct) return { id: direct.id, name: direct.name };
      const staffId = job.createdBy.startsWith("staff:") ? job.createdBy.slice("staff:".length) : null;
      const ownerId = staffId ? db.getStaff(staffId)?.ownerUserId : null;
      const owner = ownerId ? db.getUserById(ownerId) : null;
      return owner ? { id: owner.id, name: owner.name } : null;
    },
    hostDraining, // 直改㉞ · 切换期准入闸：闸关 ⇒ 到点的任务本发跳过
  });

  // 定时任务调度器（Review 段）：状态全在 sqlite，内存里只有一个 setInterval。
  // 到点默认走 hub.fireCronJob —— 起独立 cron 席位的一次性轮（2026-09-01 起不再发消息进聊天）。
  // **带 action 的任务走另一条路**（T48）：执行一个写死的内建动作，不发提示词、不占 LLM 轮次。
  // 名字 → 命令的映射在 cron/actions.ts，库里存的只是动作名（不是自由 shell 命令）。
  const cron = new CronScheduler({
    db,
    // R8-CQ-2 · 正在删的项目与已删同口径：到点跳过（任务行随 deleteProjectData 一并清掉）。
    // 2026-10-11 · Assistant 房的任务（project_id = `staff:<id>`）：席位行在就算在（删席位时 deleteStaff 连带清任务行）
    projectExists: (projectId) => {
      const staffId = parseStaffRoom(projectId);
      return staffId ? !!db.getStaff(staffId) : projectLive(projectId);
    },
    fire: (job) => fireCronJob(job, (j) => hub.fireCronJob(j)),
    onChanged: (projectId) => hub.broadcastCron(projectId),
    // 被上一个进程的重启打断的那一发：启动后每发一行处置（重跑一次 / 跳过 / 接管还活着的子进程），任务面留一条说明；
    // 重跑又被打断 ⇒ 不跑第三次，推主人一条（点开落 control）。
    ledger: cronRuns,
    recovery: {
      postNotice: (projectId, log, turnId, createdBy) => hub.postCronTaskNotice(projectId, log, turnId, createdBy),
      notifyOwner: (body) => void ownerNotify({ kind: "cron_interrupted", body, tab: "control" }),
    },
  });
  // 「每日备份」这条任务**建出来就是停用的**（Ethan 2026-08-04 拍板：磁盘空间没解决前不许真跑）。
  // 幂等且不覆盖 enabled —— 人手动启用之后不会被下一次重启打回去。
  ensureBackupCronJob(db);
  // 2026-10-12 · rsi.am 主页「代码 · Tokens」数据（genkiai-lineflow 并入主仓库）：每日采集任务 + 推送，只在母舰 ——
  // 有 relayAdmin，且数据目录是生产那个（STUDIO_DATA_DIR 指到别处的隔离实例 / 冒烟不建任务、不推，与主站记忆通道同一条判据）。
  const codeStatsOn = !!cfg.relayAdmin && cfg.dataDir === resolve(cfg.serverRoot, "data");
  if (codeStatsOn) ensureCodeStatsCronJob(db);

  // T109 面A 起的席位编队（2026-09-07 共享 Staff 退役，只剩每人的 Assistant）。团队层写操作复用 hub 的
  // 同一套入口（queueAdd/cronAdd）；Assistant 前门建项 = 席位房里一张 ask 卡（registerLocal 的 Promise 语义
  // 天然阻塞 staff_create_project 那次工具调用，直到主人作答），批准 ⇒ 建项 + hub.handoffAssistantProject。
  // T237 · Aide 席位记忆客户端：租户 Space（cfg.relay）经 relay 隧道；主站走本机回环 + 秘密文件；两者都没有 = 记忆面关。
  // 2026-09-08 · 同一条通道也是**平台语音**那条：签发短期 secret / 记账都走它（本机不带网关 key）。
  // 2026-10-30 自节点 · 显式给了 STUDIO_MEMORY_URL（`memory.explicit`）⇒ 本地记忆容器优先，relay 隧道只剩推送 / 别的面（§5「有 relayClient 时记忆一律走 relay」）
  const platformChannel: MemoryChannel | null =
    cfg.memory?.explicit ? new LoopbackMemoryChannel(cfg.memory.url, cfg.memory.secretFile)
    : relayClient ? new RelayMemoryChannel(relayClient)
    : cfg.memory ? new LoopbackMemoryChannel(cfg.memory.url, cfg.memory.secretFile)
    : null;
  const memoryClient: MemoryClient | null = platformChannel
    ? new MemoryClient({ channel: platformChannel, kvGet: (k) => db.kvGet(k), kvSet: (k, v) => db.kvSet(k, v), kvDel: (k) => db.kvDel(k), kvByPrefix: (p) => db.kvByPrefix(p) })
    : null;
  const voicePlatform: VoicePlatformClient | null = platformChannel
    ? new VoicePlatformClient({ channel: platformChannel, kvGet: (k) => db.kvGet(k), kvSet: (k, v) => db.kvSet(k, v), kvDel: (k) => db.kvDel(k), kvByPrefix: (p) => db.kvByPrefix(p) })
    : null;
  hub.setVoicePlatform(voicePlatform);

  // 2026-09-11（直改⑳）· notifyAnswered 回调要问 manager 拿共享成员名单，而 manager 就是下面这只 —— 先占个引用位，构造完再赋
  let staffManagerRef: StaffManager | null = null;
  const staff = new StaffManager({
    hookAuthoredBy: (jobId) => remoteAssist.phoneHooks?.authorOf(jobId) ?? null,
    dropStaleHookHeld: (staffId) => {
      const room = `staff:${staffId}`;
      for (const m of held.list(room)) {
        const jobId = cronMetaOf(m.meta)?.jobId ?? "";
        if (!jobId.startsWith("iphone-hook:")) continue;
        const author = remoteAssist.phoneHooks?.authorOf(jobId) ?? null;
        const ok = author ? hookEligible(staffId, iphoneRoomOf(author), author) : null;
        if (!ok?.ok) {
          held.remove(room, m.id);
          log.info("iphone hook trigger withdrawn before it ran", { staffId, jobId, why: !author ? "hook removed" : ok && !ok.ok ? ok.why : "not allowed" });
        }
      }
    },
    cfg,
    db,
    vouch, // 两只定时写工具的担保要 seatKey 领到的那枚凭据；seatKey 一换 / 席位一摘就作废
    removeRoomPanels: (roomKey) => panels.removeRoom(roomKey), // T351 · 删席位连带删这间房的 HTML 面板
    memory: memoryClient,
    voice: voicePlatform,
    postStaffMessage: hub.postStaffMessage,
    staffTyping: hub.staffTyping,
    staffDelta: hub.staffDelta,
    staffTool: hub.broadcastToolUse,
    staffToolRetarget: hub.retargetLiveTool,
    staffTurn: hub.setStaffTurn,
    upsertStaffReply: hub.upsertStaffReply,
    broadcastStaffs: () => hub.broadcastStaffs(),
    // 主人的 iPhone 插件：他亲手起的轮里带连接现状（他的插件房间里没有主机 ⇒ 空串）
    iphoneSectionOf: (ownerUserId) => iphoneTurnSection(iphoneHostsOf(iphoneRoomOf(ownerUserId)) ?? [], Date.now()),
    notifyIdOf,
    // 2026-10-13 Ethan · 可见项目的 Preview 与 Remote Instance 也对 Assistant 可见：起轮帧一段现状（与项目席的主机段同一份主机行）
    projectSurfaceOf: (projectIds) =>
      projectSurfaceSection(
        projectIds.map((pid) => ({ projectId: pid, preview: webPreview.sessionInfoOf(pid), hosts: remoteAssist.hostsOf(pid) })),
        RA_LIMITS.hostsPerProject,
        Date.now(),
      ),
    pendingAsksOf: (roomKey) => asks.countForProject(roomKey), // 2026-09-27：Assistant 行的 ask 序号（与项目行同一口取数）
    // 2026-09-06 Ethan「staff/aide 回复结束时没有推送提醒」：白名单 ⑤（push-policy.ts）——只推这一轮的提问者、
    // 减静音、Aide 只推主人；title = 席位名 [Space]（房间名纪律，2026-09-10 加 Space 名），双通道同扇出。projectId 用房间键 staff:<id>，
    // 两端点开即进该席位房（web sw / iOS GenkiCore `PushTapFlow` 都按 projectId 导航，openStaffRoom 就是 setActiveProject("staff:…")）。
    notifyAnswered: (staff, askerIds, replyText, opts) => {
      // 2026-09-11（直改⑳）· 共享席位：提问的 team 成员也收「席位回复了」（白名单 = 主人 ∪ 共享 team 成员，减静音；
      // 成员名单从 manager 取——回调在轮末才跑，那时 staffManagerRef 早已赋值）
      const memberUserIds = staffManagerRef?.sharedMemberIdsOf(staff) ?? [];
      const targets = staffAnswerPushTargets({ staff, askerIds, mutedUserIds: db.mutedUserIdsForStaff(staff.id), memberUserIds });
      if (targets.length === 0) return;
      // T350 · 答的是任务 Logs 里某一行下面的回复 ⇒ 点开落到那一行（tab = tasks，载荷带 row）
      const answered = buildStaffAnsweredNote(staff, replyText, spaceLabelFor(cfg));
      const note: PushNote = opts?.row ? { ...answered, tab: "tasks", row: opts.row } : answered;
      const roomKey = `staff:${staff.id}`;
      push.notifyUsers(targets, roomKey, note);
      webPush.notifyUsers(targets, roomKey, note);
    },
    held,
    hostDraining, // 直改㉞ · 切换期准入闸：闸关 ⇒ 房间消息持有、delegate 可读拒绝
    broadcastChatPending: hub.broadcastChatPending,
    broadcastCron: hub.broadcastCron,
    allProjects: () => registry.list().map((r) => ({ id: r.id, path: r.path })),
    units,
    fileQueueItem: (projectId, type, title, detail, submitter) => {
      const out = hub.queueAdd(projectId, { itemType: type, title, detail }, submitter, { broadcast: true });
      return out.ok ? { ok: true } : { ok: false, message: out.message };
    },
    addCronJob: (projectId, title, prompt, schedule, creator) => {
      const out = hub.cronAdd(projectId, { title, prompt, schedule }, { ...creator, via: "ai" });
      return out.ok ? { ok: true, jobId: out.job.id } : { ok: false, message: out.message };
    },
    // 2026-09-07 Ethan「可见范围内全部可写」：队列 / 定时任务的列·改·归档·删走 hub 既有入口（与人类 UI 同一条路，hub 自己广播）
    listQueue: (projectId) => hub.queueList(projectId).map((q) => ({ id: q.id, type: q.type, status: q.status, title: q.title, detail: q.detail, updatedAt: q.updatedAt })),
    updateQueueItem: (projectId, itemId, patch, actor) => {
      const out = hub.queueUpdate(projectId, itemId, patch, actor);
      return out.ok ? { ok: true } : { ok: false, message: out.message };
    },
    removeQueueItem: (projectId, itemId) => {
      const out = hub.queueRemove(projectId, itemId);
      return out.ok ? { ok: true } : { ok: false, message: out.message };
    },
    listCron: (projectId) => db.listCronJobs(projectId).map((j) => ({ id: j.id, title: j.title, prompt: j.prompt, ...(j.note ? { note: j.note } : {}), schedule: j.schedule, enabled: j.enabled, nextRunAt: j.nextRunAt ?? null })),
    updateCronJob: (projectId, jobId, patch, actor) => {
      const out = hub.cronUpdate(projectId, jobId, patch, { ...actor, via: "ai" });
      return out.ok ? { ok: true } : { ok: false, message: out.message };
    },
    removeCronJob: (projectId, jobId, actor) => {
      const out = hub.cronRemove(projectId, jobId, { ...actor, via: "ai" });
      return out.ok ? { ok: true } : { ok: false, message: out.message };
    },
    createProjectForAssistant: async (staff, name, brief, domain, bind) => {
      const ownerId = staff.ownerUserId ?? "";
      const owner = ownerId ? db.getUserById(ownerId) : null;
      // 2026-09-17 共享域：可选 domain 只认**已有且席位看得见**的域（id 或名字，review #2/#18）；不新建域（建域走 staff_link_projects 的卡）
      const targetDomain = domain ? visibleDomainOf(staff, domain) : null;
      // 建项权限与 POST /api/projects 同一道闸：只有 owner 角色能建项目。2026-10-12 Ethan：别的人（租户成员）改走申请 ——
      // 自己房里确认 ⇒ 卡弹到 Space 创建者那里，一键建好、挂进申请人的 team（requestProjectFromCreator）
      if (!owner || owner.role !== "owner") return requestProjectFromCreator(staff, name, brief, targetDomain, domain, bind);
      // review #15：卡绑到席位当前这一轮（liveConsumer 来自 http 层的 askContextOf）——轮死了卡被撤回，不会几小时后才建项
      const { ask: opened, answer } = asks.registerLocal({
        ...(bind ? { liveConsumer: bind.liveConsumer, machine: bind.machine } : {}),
        projectId: `staff:${staff.id}`,
        question: [
          `「${staff.name}」判断这项工作需要真正的开发，建议创建项目「${name}」接着做。`,
          ...(targetDomain ? [`建好后加入共享域「${targetDomain.name}」（${targetDomain.id}）—— 与 ${db.projectsOfDomain(targetDomain.id).join(", ") || "(暂无成员)"} 共用该域目录 / KEYS.md。`] : []),
          ``,
          `交接摘要（brief）：`,
          brief,
          ``,
          `Create = 立即创建项目、把这份 brief 投进项目聊天并起引擎首轮，然后带你过去；Not now = 留在这里继续聊。`,
        ].join("\n"),
        header: "创建项目 · Create project",
        options: [
          { label: "Create", description: "创建项目并切过去（引擎从 brief 开工）" },
          { label: "Not now", description: "暂不创建，继续在这里聊" },
        ],
        multiSelect: false,
        // 2026-09-11（直改⑳）· 席位可共享给 team 之后这张卡不再只有主人看得见：只让 owner 角色 / Admin 组作答
        //（上面已要求主人是 owner 角色，所以主人自己照常点得动；共享房里的普通成员替主人点不了）
        adminOnly: true,
      });
      withdrawIfAbandoned(bind, opened.id);
      const picked = (await answer).trim();
      // 卡被撤回（轮死了 / 房间清卡）⇒ 原话回给模型（它写明「不是用户答复」），不当拒绝措辞
      if (withdrawnAnswer(picked)) return { ok: false, message: picked };
      // review #17：选项标签**整串**匹配；自由文本一律当拒绝（原话转给模型）
      if (!/^create$/i.test(picked)) {
        return { ok: false, message: `The owner declined for now: ${picked || "(no reason given)"}. Keep helping here; do not re-ask unless they bring it up again.` };
      }
      // review #16：卡挂着的时间无上界 —— 卡上承诺的目标域作答后重查；退役了就不按一张已失真的卡建项
      if (targetDomain && !db.getDomain(targetDomain.id)) {
        return { ok: false, message: "That shared domain was retired while the card was pending; the project was not created. Re-propose without `domain`, or link it later with staff_link_projects." };
      }
      // codex 复审 N3：域还在，但席位这会儿已经看不见它了（主人的 team 变了）⇒ 不按一张已失真的卡建项
      if (targetDomain && seatVisibilityLost(staff, [], targetDomain.id)) {
        return { ok: false, message: `Shared domain "${targetDomain.name}" (${targetDomain.id}) is no longer among the domains you can see; the project was not created. Re-propose without \`domain\`.` };
      }
      try {
        const made = await createAssistantProject(staff, ownerId, name, targetDomain, domain);
        hub.handoffAssistantProject({ id: staff.id, name: staff.name, ownerUserId: ownerId }, made.projectId, brief);
        return {
          ok: true,
          projectId: made.projectId,
          message: `Project "${made.projectId}" created.${made.domainNote} The brief is posted in its chat, its engine has started from it, and the owner has been taken there. Tell them in one line that the project has taken over, then stop.`,
        };
      } catch (err) {
        return { ok: false, message: `Approved, but project creation failed: ${String(err).slice(0, 200)}` };
      }
    },
    // 2026-09-17 Ethan 拍板直改 · 共享域链接：席位提议 ⇒ 席位房 adminOnly 卡（域目录与 cross-read 开关写在卡上）⇒ 主人批准即
    // 建域 / 入域 + 目录种子 + bump + 广播 + owner note。可见性二次 ACL 在 manager.toolLinkProjects；这里是 owner 角色闸 + 卡 + 落库。
    linkProjectsForAssistant: async (staff, input, bind) => {
      const ownerId = staff.ownerUserId ?? "";
      const owner = ownerId ? db.getUserById(ownerId) : null;
      if (!owner || owner.role !== "owner") {
        return { ok: false, message: "Only the Space owner can link projects into a shared domain. Ask the owner to do it from Studio → Library → Shared." };
      }
      const projects = [...new Set(input.projects)];
      const bad = projects.filter((pid) => !registry.get(pid));
      if (bad.length) return { ok: false, message: `Unknown project: ${bad.join(", ")}. Only existing projects can join a shared domain.` };
      // 域解析（review #2/#18/#32）：manager.resolveDomainRef 判据一枚 —— id 精确 → 名字大小写不敏感，只认席位看得见的域；
      // 都没命中 ⇒ 当新域名 ⇒ slug 建域。看不见的命中在 manager.toolLinkProjects 已拦（这里再问同一处，不另写判据）。
      // review #20：缺省名（项目 id 拼接）自己截到上限；长度错误只在席位**真传了名字**时报。
      const passedName = (input.domain ?? "").trim();
      if (passedName.length > DOMAIN_NAME_MAX) return { ok: false, message: `Domain name must be at most ${DOMAIN_NAME_MAX} characters.` };
      const ref = passedName || defaultDomainName(projects);
      const resolved = staffManagerRef?.resolveDomainRef(staff, ref) ?? { record: null, hidden: false, ambiguous: false };
      if (resolved.hidden) return { ok: false, message: `Shared domain ${ref} is not among the domains you can see.` };
      // codex review #1：同名多命中不猜第一条（也不能当新名建出第三个同名域）
      if (resolved.ambiguous) return { ok: false, message: `Several shared domains you can see are named "${ref}"; pass the domain id instead (staff_list_domains lists them).` };
      const existing = resolved.record;
      const slug = existing ? existing.id : slugifyDomainName(ref);
      if (!existing) {
        // 新域：id 在库里 / 盘上都得是空的（review #4/#32：库里撞上别的域 ⇒ 中性拒，不回声那个域的名字）
        const taken = await newDomainIdBlocked(slug);
        if (taken) return { ok: false, code: taken.code, message: taken.message };
      }
      const domainName = existing ? existing.name : ref;
      const crossRead = existing ? existing.crossRead : input.crossRead !== false;
      // review #19：入已有域时席位传的 crossRead 不生效（域设置只在 Library › Shared 的编辑面里改）—— 卡与结果都把实际值说清，不静默吞掉
      const crossReadIgnored = !!existing && typeof input.crossRead === "boolean" && input.crossRead !== existing.crossRead;
      const current = existing ? db.projectsOfDomain(existing.id) : [];
      const joining = projects.filter((pid) => !current.includes(pid));
      if (joining.length === 0) return { ok: false, message: `${projects.join(", ")} ${projects.length > 1 ? "are" : "is"} already in shared domain "${domainName}" (${slug}).` };
      const membersAfter = [...current, ...joining];
      // review #15：卡绑到席位当前这一轮（liveConsumer 来自 http 层的 askContextOf）——轮死了卡被撤回，不会几小时后才建域
      const { ask: opened, answer } = asks.registerLocal({
        ...(bind ? { liveConsumer: bind.liveConsumer, machine: bind.machine } : {}),
        projectId: `staff:${staff.id}`,
        question: [
          existing
            ? `「${staff.name}」提议把 ${joining.join("、")} 加入共享域「${domainName}」（${slug}）。`
            : `「${staff.name}」提议把 ${joining.join("、")} 链接成共享域「${domainName}」（${slug}），新建目录 ${domainDir(cfg, slug)}。`,
          `${staff.name} proposes ${existing ? "adding" : "linking"} ${joining.join(", ")} ${existing ? "to" : "into"} shared domain "${domainName}" (${slug}).`,
          ...(input.why ? [``, `理由 / Why: ${input.why}`] : []),
          ``,
          `域目录由成员项目共有（KEYS.md 共用凭据 / CONTEXT.md / LOG.md），成员项目的引擎 / 对话 / 定时席位都读写挂载它。`,
          `成员 / Members: ${membersAfter.join(", ")}`,
          `${crossReadCardLine(crossRead)}${crossReadIgnored ? `（席位请求 ${input.crossRead ? "on" : "off"}；入域不改域设置，改在 Studio → Library → Shared）` : ""}`,
          ``,
          `Link = 立即建域 / 入域（席位下一轮起才读写得到域目录：它会先告诉你要迁哪些 KEYS.md 段，你回复后再迁）；Not now = 暂不链接。`,
        ].join("\n"),
        header: "共享域 · Link projects",
        options: [
          { label: "Link", description: existing ? "加入该共享域" : "新建共享域并链接这些项目" },
          { label: "Not now", description: "暂不链接" },
        ],
        multiSelect: false,
        adminOnly: true,
      });
      withdrawIfAbandoned(bind, opened.id);
      const picked = (await answer).trim();
      if (withdrawnAnswer(picked)) return { ok: false, message: picked };
      // review #17：选项标签**整串**匹配；「Link them later…」这类自由文本一律当拒绝（原话转给模型）
      if (!/^link$/i.test(picked)) {
        return { ok: false, message: `The owner declined for now: ${picked || "(no reason given)"}. Keep helping here; do not re-ask unless they bring it up again.` };
      }
      // review #16/#33：卡挂着的时间无上界 —— 作答后按**此刻**的世界重算：域退役了 ⇒ 拒；同 id 域在挂卡期间冒出来了 ⇒
      // 同名就改为入域，异名中性拒；点名的项目有没有被删；成员名单有没有被人先改了。
      const nowRecord = db.getDomain(slug);
      if (existing && !nowRecord) return { ok: false, message: "That shared domain was retired while the card was pending. Re-propose if it is still wanted." };
      // 入已有域用作答后重读的记录：卡挂着期间 owner 可能改了名字 / crossRead，回执要说此刻的设置（review @ 53602a57 #1）
      let record: DomainRecord | null = existing ? nowRecord : null;
      if (!existing && nowRecord) {
        if (nowRecord.name.trim().toLowerCase() !== domainName.trim().toLowerCase()) {
          return { ok: false, code: "exists", message: "That domain id was taken by a different domain while the card was pending; pass the existing domain's id to join it, or choose another name." };
        }
        record = nowRecord;
      }
      if (!record) {
        const taken = await newDomainIdBlocked(slug);
        if (taken) return { ok: false, code: taken.code, message: taken.message };
      }
      // 与卡前同一判据：只问项目还在不在（主项目也收，入域单向 —— domains/seat.ts 文件头）
      const stillThere = joining.filter((pid) => !!registry.get(pid));
      if (stillThere.length === 0) return { ok: false, message: `${joining.join(", ")} no longer exist${joining.length > 1 ? "" : "s"}; nothing was linked.` };
      // codex 复审 N3：项目还在、域也还在，但席位此刻还看不看得见 —— 看不见就不落库
      const lostSightLink = seatVisibilityLost(staff, stillThere, record?.id);
      if (lostSightLink) return { ok: false, message: lostSightLink };
      const currentNow = record ? db.projectsOfDomain(record.id) : [];
      const joiningNow = stillThere.filter((pid) => !currentNow.includes(pid));
      // 2026-09-24 uid 隔离：每项目最多 12 个域（只在开关开着时拒；与 HTTP POST / PATCH 同一判据）
      const cap = domainCapRefusal(db, joiningNow, record?.id ?? null);
      if (cap) return { ok: false, code: cap.code, message: cap.message };
      try {
        const created = !record;
        const target = record ?? db.createDomain({ id: slug, name: domainName, crossRead, createdBy: ownerId });
        for (const pid of joiningNow) db.addDomainProject(target.id, pid);
        const { dir, complete } = await ensureDomainDir(cfg, target);
        if (!complete || !(await domainDirExists(dir))) {
          // review #5 / codex #3：目录没建出来或种子没写全 ⇒ 回滚（新域删行；入域退成员），不留「库里有、盘上无」的半截域。
          // codex 复审③R1：新域分支先封存半截目录再删行（与 POST 同口径），否则空壳留盘把同名重试挡死。入域分支的目录本来就在，不动。
          const parked = created ? await retireDomainDir(cfg, target.id) : null;
          if (created) db.deleteDomain(target.id);
          else for (const pid of joiningNow) db.removeDomainProject(target.id, pid);
          log.warn("domain dir missing after ensure; link rolled back", { domainId: target.id, dir, created, parked, joining: joiningNow });
          return {
            ok: false,
            code: "dir_failed",
            message: parked
              ? `Approved, but the domain directory ${dir} could not be initialized; the partial folder was parked as ${parked} and nothing was linked — proposing the same name again is safe.`
              : `Approved, but the domain directory ${dir} could not be created; nothing was linked. Ask the owner to check the shared root on disk.`,
          };
        }
        bumpDomainRevision();
        hub.broadcastDomains();
        hub.broadcastProjects();
        // review #14：尽力重写本席位 settings（会热重载的 CLI 本轮受益）；保证的口径仍是「下一轮」
        staffManagerRef?.refreshSeatSettings(staff.id);
        const members = db.projectsOfDomain(target.id);
        log.info("shared domain linked via assistant", { domainId: target.id, joining: joiningNow, members, staffId: staff.id, ownerUserId: ownerId, created });
        ownerNotify({ kind: "domain_link", body: `Shared domain "${target.name}" (${target.id}): ${(joiningNow.length ? joiningNow : stillThere).join(", ")} linked via ${staff.name}. Members: ${members.join(", ")}.`, tab: "chat" });
        return {
          ok: true,
          domainId: target.id,
          dir,
          members,
          message: [
            `Linked. Shared domain "${target.name}" (${target.id}) at ${dir} — members: ${members.join(", ")}.`,
            joiningNow.length ? "" : `(${stillThere.join(", ")} had already been added while the card was pending.)`,
            `It is mounted read/write into every member's seats from their next turn, and it becomes readable/writable for you only from YOUR next turn (your permission file is regenerated when the next turn starts) — do not touch it in this turn.`,
            target.crossRead && members.length > 1 ? `Cross-read is on: member projects can read each other's whole project (read-only) from their next turn.` : "",
            !created && typeof input.crossRead === "boolean" && input.crossRead !== target.crossRead
              ? `crossRead is unchanged (${target.crossRead ? "on" : "off"}); change it in Studio → Library → Shared.`
              : "",
            `End this turn by telling the owner what you will migrate (which KEYS.md sections of each member, CONTEXT.md, one LOG.md line); when they reply, move those sections into ${dir}/KEYS.md (leave a one-line pointer), fill CONTEXT.md and append the LOG.md line. Never paste secret values into chat.`,
          ]
            .filter(Boolean)
            .join(" "),
        };
      } catch (err) {
        return { ok: false, message: `Approved, but linking failed: ${String(err).slice(0, 200)}` };
      }
    },
    // 2026-09-25 决议 39 · Assistant 读工具碰到默认隐藏的敏感文件（.env / 私钥 / KEYS.md …）⇒ 席位房 adminOnly 卡，主人一次一放
    // （不做持久白名单：敏感文件读得少，一次一卡最简单也最可审计）。卡绑席位当前这一轮（bind 来自 http 层的 bindCard）。
    revealSensitiveReadForAssistant: async (staff, target, bind) => {
      const { ask: opened, answer } = asks.registerLocal({
        ...(bind ? { liveConsumer: bind.liveConsumer, machine: bind.machine } : {}),
        projectId: `staff:${staff.id}`,
        question: [
          `「${staff.name}」想读 ${target.label} 里一个默认隐藏的敏感文件：${target.rel}`,
          `${staff.name} asks to read a sensitive file (hidden by default) in ${target.label}: ${target.rel}`,
          ``,
          `Allow once = 只放这一次，内容只回给席位这一轮（席位不会把密钥值贴进聊天）；Deny = 不给看。`,
        ].join("\n"),
        header: "Assistant · Read sensitive file",
        options: [
          { label: "Allow once", description: "只放这一次" },
          { label: "Deny", description: "不给看" },
        ],
        multiSelect: false,
        adminOnly: true,
      });
      withdrawIfAbandoned(bind, opened.id);
      const picked = (await answer).trim();
      if (withdrawnAnswer(picked)) return { ok: false, message: picked };
      if (!/^allow once$/i.test(picked)) {
        return { ok: false, message: `The owner declined to reveal ${target.rel}: ${picked || "(no reason given)"}. Do not retry unless they bring it up again.` };
      }
      log.info("assistant sensitive read revealed", { staffId: staff.id, target: target.label, rel: target.rel });
      return { ok: true, message: "revealed" };
    },
    // Assistant 的发言先弹卡（席位房，绑席位当前这一轮）。不是 adminOnly：发言本来就是房里的人可以叫席位做的事，
    // 卡要的是「有一个人看过将要发出去的原文」—— 共享房里谁点都算（与席位自己的 ask_user 卡同一口径）。谁批的记进日志。
    confirmWriteForAssistant: async (staff, card, bind) => {
      let approver: { name: string; id: string | null } | null = null;
      const { ask: opened, answer } = asks.registerLocal({
        liveConsumer: bind.liveConsumer,
        machine: bind.machine,
        projectId: `staff:${staff.id}`,
        // 一种语言：席位主人的（别的人卡上有翻译开关）
        question: assistantWriteCardText(staff.name, card, userLang(staff.ownerUserId ?? "")),
        header: card.header,
        options: [
          { label: "Approve", description: "照原文执行" },
          { label: "Deny", description: "不做" },
        ],
        multiSelect: false,
        onAnswered: (by) => {
          approver = by;
        },
      });
      withdrawIfAbandoned(bind, opened.id);
      const picked = (await answer).trim();
      if (withdrawnAnswer(picked)) return { ok: false, message: picked };
      // 选项标签**整串**匹配；自由文本一律当拒绝（原话转给模型）
      if (!/^approve$/i.test(picked)) {
        return { ok: false, message: `Not approved in your room: ${picked || "(no reason given)"}. Do not retry unless they bring it up again.` };
      }
      log.info("assistant write approved", { staffId: staff.id, action: card.en, by: approver });
      return { ok: true, message: "approved" };
    },
    unlinkProjectForAssistant: async (staff, domainId, projectId, bind) => {
      const ownerId = staff.ownerUserId ?? "";
      const owner = ownerId ? db.getUserById(ownerId) : null;
      if (!owner || owner.role !== "owner") {
        return { ok: false, message: "Only the Space owner can change shared-domain membership. Ask the owner to do it from Studio → Library → Shared." };
      }
      const record = isValidDomainId(domainId) ? db.getDomain(domainId) : null;
      if (!record) return { ok: false, message: `Shared domain ${domainId} does not exist.` };
      const members = db.projectsOfDomain(record.id);
      if (!members.includes(projectId)) return { ok: false, message: `${projectId} is not a member of shared domain "${record.name}" (${record.id}).` };
      // review #22 守卫：最后一个成员不可移出（与 PATCH 的 no_members 同口径）—— 零成员域只有退役一条路，不经席位
      const lastMember = lastMemberRefusal(record, projectId, members);
      if (lastMember) return lastMember;
      // review #15：卡绑到席位当前这一轮（liveConsumer 来自 http 层的 askContextOf）
      const { ask: opened, answer } = asks.registerLocal({
        ...(bind ? { liveConsumer: bind.liveConsumer, machine: bind.machine } : {}),
        projectId: `staff:${staff.id}`,
        question: [
          `「${staff.name}」提议把 ${projectId} 移出共享域「${record.name}」（${record.id}）。`,
          `${staff.name} proposes removing ${projectId} from shared domain "${record.name}" (${record.id}).`,
          ``,
          `移出后该项目的席位下一轮起不再挂载域目录（域目录与其他成员不受影响）。Remove = 移出；Not now = 保持不变。`,
        ].join("\n"),
        header: "共享域 · Remove project",
        options: [
          { label: "Remove", description: "移出该项目" },
          { label: "Not now", description: "保持不变" },
        ],
        multiSelect: false,
        adminOnly: true,
      });
      withdrawIfAbandoned(bind, opened.id);
      const picked = (await answer).trim();
      if (withdrawnAnswer(picked)) return { ok: false, message: picked };
      // review #17：选项标签**整串**匹配；「Remove? no, keep …」这类自由文本一律当拒绝
      if (!/^remove$/i.test(picked)) {
        return { ok: false, message: `The owner declined for now: ${picked || "(no reason given)"}. Keep helping here; do not re-ask unless they bring it up again.` };
      }
      // review #16：作答后按此刻的世界重查 —— 域退役了 / 项目已不是成员 / 已经是最后一个成员
      const live = db.getDomain(record.id);
      if (!live) return { ok: false, message: "That shared domain was retired while the card was pending." };
      const membersNow = db.projectsOfDomain(live.id);
      if (!membersNow.includes(projectId)) return { ok: false, message: `${projectId} is no longer a member of shared domain "${live.name}" (${live.id}); nothing changed.` };
      // codex 复审 N3：同一条重查纪律 —— 项目 / 域此刻仍在席位可见范围内才动手
      const lostSightUnlink = seatVisibilityLost(staff, [projectId], live.id);
      if (lostSightUnlink) return { ok: false, message: lostSightUnlink };
      const lastNow = lastMemberRefusal(live, projectId, membersNow);
      if (lastNow) return lastNow;
      db.removeDomainProject(live.id, projectId);
      bumpDomainRevision();
      hub.broadcastDomains();
      hub.broadcastProjects();
      staffManagerRef?.refreshSeatSettings(staff.id);
      const remaining = db.projectsOfDomain(live.id);
      log.info("shared domain member removed via assistant", { domainId: live.id, projectId, members: remaining, staffId: staff.id, ownerUserId: ownerId });
      ownerNotify({ kind: "domain_link", body: `Shared domain "${live.name}" (${live.id}): ${projectId} removed via ${staff.name}. Members now: ${remaining.join(", ")}.`, tab: "chat" });
      return { ok: true, message: `Removed ${projectId} from shared domain "${live.name}" (${live.id}). Members now: ${remaining.join(", ")}. Its seats stop mounting the domain from their next turn.` };
    },
  });
  staffManagerRef = staff;

  // 按人云浏览器的准入（browser-access.ts）：一轮只开这一轮替谁跑的那个人的浏览器，别人的要本人在卡上同意。网关策略（下面）、
  // 浏览器态端点的 restore 与同意卡（http.ts）吃这同一个实例。
  const browserAccess = new BrowserAccess({ chatTurns, sessions, staff, db });
  // CDP 网关（2026-09-24 · 租户 uid 隔离 W1，决议 36）：席位到 cloak 容器的唯一通道 —— 3-6 起听在工作机上（接入端 cloak-gateway.ts），这里只装
  // lv-*（按人的浏览器）的放行清单（席位出示的轮 nonce 指的那一轮开着的那几只；接入端每个请求都回问，轮一结束就空）与席位 env（exec.ts 的追加缝：CLOAK_HOST /
  // CLOAK_PORT = 接入端 hello 报的网关地址 + 本单元的 CLOAK_TOKEN；负载没有单元（主项目 / instance:* / cli-login:*）或这台机器没起网关 ⇒ env 不动）。
  // 绑不上 9222 的拒启（决议 37）现在在接入端那头。
  // lv-* 清单在第一次**完整**对账之前答 `"pending"` 而不是空：上一个进程的轮还没接回、活轮表不全 —— 答空等于叫接入端 2 s 内把人开着的
  // Live View 全关（saturn 2026-10-04）；接入端把 pending 当「这一拍没确认」（与链路断同款）。对账做过一次完整的，之后不完整只锁引擎、不回到 pending。
  let liveTurnsReconciled = false;
  cloakGateway.policy = {
    liveViewSeeds: (ns, turnKey) => {
      if (!liveTurnsReconciled) return "pending";
      const unit = unitRegistry.byName(ns);
      if (!unit) return [];
      return browserAccess.fingerprintsForTurn(unit.kind === "p" ? unit.id : staffRoomKey(unit.id), ns, turnKey);
    },
  };
  // 云浏览器身份（cloak-upstream.ts `cloakIdentity`）也进席位 env：席位里的 CLI 起 Chrome 时送的与 Studio 送的是同一份。
  configureSeatEnvAugment((ctx) => ({ ...cloakIdentitySeatEnv(), ...cloakGateway.seatEnvFor(unitNameForWorkload(ctx?.projectId)) }));
  // 3-5 · 拆分形态的孤儿 Chrome 回收：工作机上没有回收器单元，由控制面收（cloak-reaper.ts；判据是 skills 里的同一份 seedDecision）。
  // 同机形态主机上有 genkiai-cloak-reaper 单元 ⇒ 这里不跑（active 每拍现问）。在线表 / 保留声明经 `cloak.online` 问工作机上的网关（3-6）；
  // 收之前的存档是进程内的平台调用，不经 HTTP / cb。
  // 2026-10-30 自节点（Docker）· 容器里没有 genkiai-cloak-reaper systemd 单元，控制面自己收（§5「cloak 孤儿回收器只在拆分形态跑」）
  const cloakReaper = new CloakReaper({
    env: { upstream: agentCloakUpstream, skillsDir: platformSkillsDir(cfg), stateDir: resolve(cfg.dataDir, "cloak-state") },
    active: () => workMachineRemote() || !!cfg.node,
    online: () => cloakOnline(currentWorkAgent()),
  });
  await cloakReaper.start().catch((err: unknown) => log.warn("control-plane cloak reaper not armed (skills module missing?)", { err: err instanceof Error ? err.message : String(err) }));

  /** 卡与通知用哪种语言：那个人设的界面语言（中文 ⇒ zh，其余 ⇒ en）。 */
  function userLang(userId: string): "zh" | "en" {
    return db.getUserById(userId)?.lang?.startsWith("zh") ? "zh" : "en";
  }

  /** 往一间 Assistant 房推一条（title = 席位名 [Space]，与 notifyAnswered 同一条房间名纪律），减掉把这间房静音的人。 */
  function pushToSeatRoom(seat: Staff, userIds: readonly string[], body: string, askBadge = false): void {
    const muted = new Set(db.mutedUserIdsForStaff(seat.id));
    const targets = userIds.filter((id) => !muted.has(id));
    if (targets.length === 0) return;
    const roomKey = staffRoomKey(seat.id);
    const note: PushNote = { title: roomPushTitle(seat.name || "Assistant", spaceLabelFor(cfg)), body: body.slice(0, 160), tab: "chat", ...(askBadge ? { askBadge: true } : {}) };
    push.notifyUsers(targets, roomKey, note);
    webPush.notifyUsers(targets, roomKey, note);
  }

  /** Assistant 前门建项挂进哪些 team：非 Admin 的人 ⇒ 其所在的普通 team；Admin 组天然看全部项目，不需要挂。 */
  function assistantProjectTeams(userId: string): Array<{ id: string; name: string }> {
    return db.isAdminMember(userId) ? [] : db.teamsOfUser(userId).filter((t) => !t.isAdmin);
  }

  /** Assistant 前门建项的落库段（主人自己批 / 创建者批租户的申请，两条路同一份）：建项 + 挂进 `requesterId` 的 team + 可选入域。
   *  交接（handoffAssistantProject）由调用方做：措辞与要不要把人带过去不同。`domainNote` 是写给席位模型的一句。 */
  async function createAssistantProject(staff: Staff, requesterId: string, name: string, targetDomain: DomainRecord | null, domain: string | undefined): Promise<{ projectId: string; teams: string[]; domainNote: string }> {
    const record = await registry.create(name);
    db.touchProject(record.id);
    // 2026-09-08 Ethan：非 Admin 的人经 Assistant 建项后，新项目**当场挂进其所在的 team**（否则自己都看不见它、
    // 交接跳转落空，得先去 team 面板手工勾）。主项目本就不会经这条路建。
    const teams = assistantProjectTeams(requesterId);
    for (const team of teams) db.addTeamProject(team.id, record.id);
    if (teams.length) log.info("assistant front-door project linked to requester teams", { projectId: record.id, requesterId, teams: teams.map((t) => t.id) });
    hub.broadcastProjects();
    if (teams.length) hub.broadcastTeams();
    // 2026-09-17 共享域：批准卡上写明了要入域 ⇒ 交接前先入域 + bump + 广播（新项目引擎首轮就带着域目录起）
    let domainNote = "";
    const domainCap = targetDomain ? domainCapRefusal(db, [record.id], targetDomain.id) : null;
    if (targetDomain && domainCap) {
      domainNote = ` It was NOT linked into shared domain "${targetDomain.name}" (${targetDomain.id}): ${domainCap.message}`;
    } else if (targetDomain) {
      db.addDomainProject(targetDomain.id, record.id);
      const { dir, complete } = await ensureDomainDir(cfg, targetDomain);
      if (!complete || !(await domainDirExists(dir))) {
        // review #5 / codex #3：目录不在盘上或种子没写全 ⇒ 入域回滚（项目本身已按卡建好，不回滚），不留「库里是成员、席位挂不上」的半截关系
        db.removeDomainProject(targetDomain.id, record.id);
        log.warn("domain dir missing after ensure; join rolled back", { domainId: targetDomain.id, projectId: record.id, dir });
        domainNote = ` It was NOT linked into shared domain "${targetDomain.name}" (${targetDomain.id}): the domain directory ${dir} is missing on disk — ask the owner to check the shared root, then use staff_link_projects.`;
      } else {
        bumpDomainRevision();
        hub.broadcastDomains();
        hub.broadcastProjects();
        staffManagerRef?.refreshSeatSettings(staff.id);
        domainNote = ` It joined shared domain "${targetDomain.name}" (${targetDomain.id}); that directory becomes readable/writable for you from your next turn.`;
      }
    } else if (domain) {
      domainNote = ` (Shared domain "${domain}" was not found among the domains you can see, so the project was not linked — use staff_link_projects if it should be.)`;
    }
    return { projectId: record.id, teams: teams.map((t) => t.name), domainNote };
  }

  // ── 2026-10-12 Ethan · 租户经 Assistant 申请建项（AssistantProjectRequest）──────────────────────────────────────

  function pendingProjectRequests(): AssistantProjectRequest[] {
    try {
      const list: unknown = JSON.parse(db.kvGet(PROJECT_REQUESTS_KV) ?? "[]");
      return Array.isArray(list) ? (list as AssistantProjectRequest[]) : [];
    } catch {
      return [];
    }
  }

  function dropProjectRequest(id: string): void {
    db.kvSet(PROJECT_REQUESTS_KV, JSON.stringify(pendingProjectRequests().filter((r) => r.id !== id)));
  }

  /** 收申请的人：Space 创建者（`resolveOwnerUserIds`，与 seat-root 卡同一集合）里第一位有 Assistant 房的 —— 卡落在其默认 Assistant 房（`db.aideOf`）。 */
  function projectRequestCreator(): { user: User; aide: Staff } | null {
    for (const id of resolveOwnerUserIds(cfg, db).ids) {
      const user = db.getUserById(id);
      const aide = db.aideOf(id);
      if (user && aide) return { user, aide };
    }
    return null;
  }

  /** 建了申请人也看不见（不是 Admin 组成员、又不在任何普通 team 里）⇒ 不发；返回给模型的拒绝文案，null = 可以发。 */
  function projectRequestBlocked(userId: string): string | null {
    if (db.isAdminMember(userId) || assistantProjectTeams(userId).length > 0) return null;
    return "The requester is not in any team yet, so a project created for them would not be visible to them. Nothing was sent. Tell them to ask the Space creator to add them to a team first.";
  }

  /** 非 owner 的 staff_create_project：申请人房里一张确认卡（绑席位当前这一轮，与主人的建项卡同一纪律）；点「Send request」⇒ 落 kv +
   *  弹创建者那张卡，工具当场返回（不等创建者 —— 那可能是几小时后）。 */
  async function requestProjectFromCreator(staff: Staff, name: string, brief: string, targetDomain: DomainRecord | null, domain: string | undefined, bind: AssistantCardBinding | undefined): Promise<{ ok: boolean; message: string }> {
    const ownerId = staff.ownerUserId ?? "";
    const creator = projectRequestCreator();
    if (!ownerId || !creator) {
      return { ok: false, message: "Only the Space creator can create projects, and there is no creator account to send a request to. File the work into an existing project with staff_file_item instead." };
    }
    if (domain && !targetDomain) return { ok: false, message: `Shared domain "${domain}" is not among the domains you can see. Send the request without \`domain\`.` };
    const blocked = projectRequestBlocked(ownerId);
    if (blocked) return { ok: false, message: blocked };
    if (pendingProjectRequests().some((r) => r.staffId === staff.id && r.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, message: `A request to create "${name}" is already waiting for the Space creator. Do not send it again; tell them it is still pending.` };
    }
    const zh = userLang(ownerId) === "zh";
    const teams = assistantProjectTeams(ownerId).map((t) => t.name);
    const intoTeams = teams.length ? (zh ? `，项目放进你所在的 team：${teams.join("、")}` : `, and the project goes into your team${teams.length > 1 ? "s" : ""}: ${teams.join(", ")}`) : "";
    let approver: { name: string; id: string | null } | null = null;
    const { ask: opened, answer } = asks.registerLocal({
      ...(bind ? { liveConsumer: bind.liveConsumer, machine: bind.machine } : {}),
      projectId: staffRoomKey(staff.id),
      question: (zh
        ? [
            `「${staff.name}」建议为这项工作创建项目「${name}」。你没有创建项目的权限，需要 Space 创建者 ${creator.user.name} 来建。`,
            `点「Send request」：把下面的交接摘要发给 ${creator.user.name}，对方点一下就能建好${intoTeams}；建好后这里会通知你。`,
            `点「Not now」：不申请，留在这里继续聊。`,
            ...(targetDomain ? [`建好后加入共享域「${targetDomain.name}」（${targetDomain.id}）。`] : []),
            ``,
            `交接摘要（brief）：`,
            quoteLines(brief),
          ]
        : [
            `${staff.name} suggests a new project "${name}" for this work. You cannot create projects, so ${creator.user.name}, the Space creator, has to create it.`,
            `Tap Send request: the brief below goes to ${creator.user.name}, who can create it with one tap${intoTeams}. You get a note here when it is created.`,
            `Tap Not now: nothing is sent, and you keep talking here.`,
            ...(targetDomain ? [`After creation it joins shared domain "${targetDomain.name}" (${targetDomain.id}).`] : []),
            ``,
            `Brief:`,
            quoteLines(brief),
          ]
      ).join("\n"),
      header: zh ? "申请创建项目" : "Request a project",
      options: [
        { label: "Send request", description: zh ? `发给 Space 创建者 ${creator.user.name}` : `Send it to ${creator.user.name}, the Space creator` },
        { label: "Not now", description: zh ? "不申请，继续在这里聊" : "Keep talking here" },
      ],
      multiSelect: false,
      onAnswered: (by) => {
        approver = by;
      },
    });
    withdrawIfAbandoned(bind, opened.id);
    const picked = (await answer).trim();
    if (withdrawnAnswer(picked)) return { ok: false, message: picked };
    // 选项标签**整串**匹配；自由文本一律当不发（原话转给模型）
    if (!/^send request$/i.test(picked)) {
      return { ok: false, message: `Not sent: ${picked || "(no reason given)"}. Keep helping here; do not re-ask unless they bring it up again.` };
    }
    // 申请人 = 点卡的人（共享席位里可能是 team 成员）；认不出 ⇒ 席位主人
    const by = approver as { name: string; id: string | null } | null;
    const requesterId = by?.id && db.getUserById(by.id) ? by.id : ownerId;
    const late = requesterId === ownerId ? null : projectRequestBlocked(requesterId);
    if (late) return { ok: false, message: late };
    const req: AssistantProjectRequest = { id: newId("preq"), staffId: staff.id, requesterId, name, brief, domainId: targetDomain?.id ?? null, at: Date.now() };
    db.kvSet(PROJECT_REQUESTS_KV, JSON.stringify([...pendingProjectRequests(), req]));
    openProjectRequestCard(req, true);
    log.info("assistant project request sent", { requestId: req.id, staffId: staff.id, requesterId, creatorId: creator.user.id, name });
    return {
      ok: true,
      message: `Request sent. ${creator.user.name} (the Space creator) has a card to create "${name}" with one tap; it goes into the requester's team. Tell them in one line that ${creator.user.name} has the request and that they will get a note in this room when it is created, then stop. Do not call staff_create_project again for it.`,
    };
  }

  /** 创建者那张卡：落在创建者的 Assistant 房，只有 Space 创建者点得动（adminOnly + spaceAdminOnly，与 seat-root 卡同一道）；
   *  不替哪一轮问（seat: null、不绑 liveConsumer），卡不随谁的轮结束。`notify` = 推送创建者（开机重开时不再推，卡照样在房里）。 */
  function openProjectRequestCard(req: AssistantProjectRequest, notify: boolean): void {
    const staff = db.getStaff(req.staffId);
    const requester = db.getUserById(req.requesterId);
    const creator = projectRequestCreator();
    if (!staff || !requester || !creator) {
      dropProjectRequest(req.id);
      log.warn("assistant project request dropped: the seat, the requester or the creator is gone", { requestId: req.id, staffId: req.staffId, requesterId: req.requesterId, creator: !!creator });
      return;
    }
    const zh = userLang(creator.user.id) === "zh";
    const teams = assistantProjectTeams(requester.id).map((t) => t.name);
    const domainRec = req.domainId ? db.getDomain(req.domainId) : null;
    const intoTeams = teams.length ? (zh ? `，放进 ${requester.name} 所在的 team：${teams.join("、")}` : ` in ${requester.name}'s team${teams.length > 1 ? "s" : ""}: ${teams.join(", ")}`) : "";
    let approver: { name: string; id: string | null } | null = null;
    const { answer } = asks.registerLocal({
      projectId: staffRoomKey(creator.aide.id),
      question: (zh
        ? [
            `${requester.name} 想做一个新项目「${req.name}」，没有创建项目的权限，经 Assistant「${staff.name}」向你申请。`,
            `点「Create」：立即创建项目${intoTeams}；下面的交接摘要投进项目聊天，引擎从它开工，${requester.name} 会收到通知。`,
            `点「Decline」：不创建，${requester.name} 会收到通知。`,
            ...(domainRec ? [`建好后加入共享域「${domainRec.name}」（${domainRec.id}）。`] : []),
            ``,
            `交接摘要（brief）：`,
            quoteLines(req.brief),
          ]
        : [
            `${requester.name} wants a new project "${req.name}" and cannot create projects, so their Assistant "${staff.name}" sent you this request.`,
            `Tap Create: the project is created now${intoTeams}; the brief below goes into its chat, its engine starts from it, and ${requester.name} is notified.`,
            `Tap Decline: nothing is created, and ${requester.name} is notified.`,
            ...(domainRec ? [`After creation it joins shared domain "${domainRec.name}" (${domainRec.id}).`] : []),
            ``,
            `Brief:`,
            quoteLines(req.brief),
          ]
      ).join("\n"),
      header: zh ? "项目申请" : "Project request",
      options: [
        { label: "Create", description: zh ? `创建项目，交给 ${requester.name}` : `Create it for ${requester.name}` },
        { label: "Decline", description: zh ? "不创建" : "Do not create it" },
      ],
      multiSelect: false,
      adminOnly: true,
      spaceAdminOnly: true,
      seat: null,
      // 推送这里自己发：席位房的可见成员口径（usersForProject）只认 Admin 组，创建者未必在里面 ⇒ 空受众让 hub 不推
      audience: [],
      onAnswered: (by) => {
        approver = by;
      },
    });
    if (notify) pushToSeatRoom(creator.aide, [creator.user.id], zh ? `项目申请：${requester.name} 请你创建「${req.name}」` : `Project request: ${requester.name} asks you to create "${req.name}"`, true);
    void answer
      .then((picked) => settleProjectRequest(req, picked.trim(), approver as { name: string; id: string | null } | null))
      .catch((err: unknown) => log.warn("assistant project request could not be settled", { requestId: req.id, err: String(err).slice(0, 200) }));
  }

  /** 创建者作答：Create ⇒ 建项 + 挂进申请人的 team + 交接（brief 投进项目聊天、引擎开工，不把申请人强行带过去）；
   *  Decline / 自由文本 ⇒ 不建；卡被撤 ⇒ 申请作废。每种结果都在申请人的 Assistant 房里说一句并推送给其。 */
  async function settleProjectRequest(req: AssistantProjectRequest, picked: string, by: { name: string; id: string | null } | null): Promise<void> {
    dropProjectRequest(req.id);
    const staff = db.getStaff(req.staffId);
    const requester = db.getUserById(req.requesterId);
    if (!staff || !requester) {
      log.info("assistant project request settled after the seat or the requester was removed", { requestId: req.id });
      return;
    }
    const creator = projectRequestCreator();
    const zh = userLang(requester.id) === "zh";
    const tell = (zhText: string, enText: string): void => {
      const text = zh ? zhText : enText;
      hub.postStaffMessage(staffRoomKey(staff.id), staff, text);
      pushToSeatRoom(staff, [requester.id], text);
    };
    const tellCreator = (zhText: string, enText: string): void => {
      if (creator) hub.postStaffMessage(staffRoomKey(creator.aide.id), creator.aide, userLang(creator.user.id) === "zh" ? zhText : enText);
    };
    const who = by?.name ?? creator?.user.name ?? "The Space creator";
    if (withdrawnAnswer(picked)) {
      log.info("assistant project request withdrawn", { requestId: req.id });
      tell(`项目「${req.name}」的申请没有送到：Space 创建者那边的卡片被撤掉了。还需要的话，让我再申请一次。`, `The request for project "${req.name}" did not get through: the card on the Space creator's side was withdrawn. Ask me to send it again if you still need it.`);
      return;
    }
    if (!/^create$/i.test(picked)) {
      const reason = /^decline$/i.test(picked) ? "" : picked.slice(0, 300);
      log.info("assistant project request declined", { requestId: req.id, by: who });
      tell(`${who} 暂不创建项目「${req.name}」。${reason ? `留言：${reason}` : ""}`, `${who} declined to create project "${req.name}" for now.${reason ? ` Note: ${reason}` : ""}`);
      return;
    }
    // 卡挂着的时间无上界：作答后按此刻重查（申请人还看得见吗、域还在吗），与主人建项卡同一条作答后重查纪律
    if (projectRequestBlocked(requester.id)) {
      tellCreator(`没有创建「${req.name}」：${requester.name} 现在不在任何 team 里，建了也看不到。先把 ${requester.name} 加进一个 team，再让 ${requester.name} 重新申请。`, `"${req.name}" was not created: ${requester.name} is not in any team now, so the project would not be visible to them. Add them to a team, then have them send the request again.`);
      tell(`${who} 同意了，但项目「${req.name}」没有创建：你现在不在任何 team 里，建了你也看不到。请 Space 创建者先把你加进一个 team，再申请一次。`, `${who} approved, but project "${req.name}" was not created: you are not in any team now, so you could not see it. Ask the Space creator to add you to a team, then send the request again.`);
      return;
    }
    const domainRec = req.domainId ? db.getDomain(req.domainId) : null;
    const targetDomain = domainRec && !seatVisibilityLost(staff, [], domainRec.id) ? domainRec : null;
    try {
      const made = await createAssistantProject(staff, requester.id, req.name, targetDomain, undefined);
      db.linkStaffProject(staff.id, made.projectId);
      hub.broadcastStaffs();
      hub.handoffAssistantProject({ id: staff.id, name: staff.name, ownerUserId: requester.id }, made.projectId, req.brief, { approvedBy: who });
      log.info("assistant project request approved", { requestId: req.id, projectId: made.projectId, by: who, teams: made.teams });
      const teamsZh = made.teams.length ? `，放进了 team：${made.teams.join("、")}` : "";
      const teamsEn = made.teams.length ? ` in team${made.teams.length > 1 ? "s" : ""} ${made.teams.join(", ")}` : "";
      tell(`${who} 已创建项目「${made.projectId}」${teamsZh}。交接摘要已投进项目聊天，引擎已经开工，去项目里看进度。`, `${who} created project "${made.projectId}"${teamsEn}. The brief is in its chat and its engine has started; open the project to follow it.`);
      // 推送点开直达新项目（「有人 @ 你」那条按人通道，title = 项目名 [Space]）
      notifier.notifyUsers([requester.id], made.projectId, { body: zh ? `${who} 已创建项目「${made.projectId}」，引擎已开工` : `${who} created "${made.projectId}"; its engine has started`, tab: "chat" });
      tellCreator(`已为 ${requester.name} 创建项目「${made.projectId}」${teamsZh}。`, `Created project "${made.projectId}" for ${requester.name}${teamsEn}.`);
    } catch (err) {
      log.warn("assistant project request: creation failed", { requestId: req.id, err: String(err).slice(0, 200) });
      tellCreator(`创建「${req.name}」失败：${String(err).slice(0, 200)}`, `Creating "${req.name}" failed: ${String(err).slice(0, 200)}`);
      tell(`${who} 同意了，但项目「${req.name}」创建失败。可以过一会儿让我再申请一次。`, `${who} approved, but creating project "${req.name}" failed. Ask me to send the request again later.`);
    }
  }

  /** codex 复审 2026-09-18 N3 · 卡挂着的时间无上界，期间主人的 team / 项目归属可能变 —— 作答后按此刻重查席位可见性
   *  （与既有的「域退役 / 项目被删 / 已是最后一个成员」同一条作答后重查纪律）。返回拒绝文案；null = 仍看得见。
   *  作答者是 owner / Admin、卡上逐字列了 id，所以这不是权限漏洞，是把「批准的那张卡」与「此刻的世界」对齐。 */
  function seatVisibilityLost(staff: Staff, projectIds: readonly string[], domainId?: string): string | null {
    const mgr = staffManagerRef;
    if (!mgr) return null;
    const visible = new Set(mgr.visibleProjectIdsOf(staff));
    const lost = projectIds.filter((pid) => !visible.has(pid));
    if (lost.length) return `${lost.join(", ")} left your owner's visible set while the card was pending; nothing changed.`;
    if (domainId && !mgr.visibleDomainsFor(staff).some((dm) => dm.id === domainId)) {
      return `Shared domain ${domainId} is no longer among the domains you can see; nothing changed.`;
    }
    return null;
  }

  /** 2026-09-17 · 席位看得见的已有域（review #2/#18：id 精确或名字大小写不敏感命中；判据 = manager.resolveDomainRef，只此一处）。 */
  function visibleDomainOf(staff: Staff, ref: string): DomainRecord | null {
    return staffManagerRef?.resolveDomainRef(staff, ref).record ?? null;
  }

  /** review 2026-09-17 #20 · staff_link_projects 缺省域名 = 项目 id 以 " & " 拼接，超上限自己截（带省略号），不报「名字太长」。 */
  function defaultDomainName(projects: readonly string[]): string {
    const joined = projects.join(" & ");
    return joined.length > DOMAIN_NAME_MAX ? `${joined.slice(0, DOMAIN_NAME_MAX - 1)}…` : joined;
  }

  /** review 2026-09-17 #4/#32 · 新域 id 可用吗：库里有行（任何名字、可见与否）⇒ 中性拒（不回声那个域的名字）；
   *  盘上已有同 id 目录 ⇒ 拒 —— 新域绝不认领来路不明 / 封存失败的目录（其 KEYS.md 会被新成员当成自己的）。 */
  async function newDomainIdBlocked(slug: string): Promise<{ code: string; message: string } | null> {
    if (db.getDomain(slug)) return { code: "exists", message: "That domain id is already in use; pass the existing domain's id to join it, or choose another name." };
    if (await domainDirExists(domainDir(cfg, slug))) return { code: "exists", message: `A directory with id "${slug}" already exists on disk but no domain owns it; choose another name or ask the owner to clean up the shared root.` };
    return null;
  }

  /** 卡被撤回（轮死了 / 房间清卡）时 registerLocal 的 Promise 以 `EXPIRED: …` 结算（internal-ask.ts withdrawalReason）——
   *  那句话自带「不是用户答复」，原样回给模型，不套「The owner declined」的措辞。 */
  function withdrawnAnswer(picked: string): boolean {
    return picked.startsWith("EXPIRED:");
  }

  /** Assistant 工具弹的卡：那次工具请求被丢下（连接在作答之前断了，`AssistantCardBinding.onAbandoned`）⇒ 当场撤卡 ——
   *  没有人在等的卡不留给人点（工具端的传输重试弹的是另一张，两张都批就执行两次）。与 /internal/ask 的 res close 同一口径。 */
  function withdrawIfAbandoned(bind: AssistantCardBinding | undefined, askId: string): void {
    bind?.onAbandoned(() => void asks.withdraw(askId, withdrawalReason("this card was withdrawn because the tool call that opened it was dropped.")));
  }

  /** review 2026-09-17 #22 守卫 · 最后一个成员不可经席位移出（与 PATCH /api/domains/:id 的 no_members 同口径）：null = 可以移。 */
  function lastMemberRefusal(record: DomainRecord, projectId: string, members: readonly string[]): { ok: false; message: string } | null {
    if (members.length > 1) return null;
    return { ok: false, message: `${projectId} is the only member of shared domain "${record.name}" (${record.id}); removing it would leave the domain empty — ask the owner to retire the domain instead (Studio → Library → Shared).` };
  }

  // 每个人自己的插件（Mail、iPhone）：没有邮件传输 ⇒ 不列 Mail；没有远程协助 ⇒ 不列 iPhone
  const pluginsOf = (userId: string): PluginsInfo =>
    pluginsFor({ db, mailboxOf: (id) => ((mailService?.transportKind ?? null) !== null ? (mailService?.info(id) ?? null) : null), iphoneHostsOf }, userId);
  hub.init({ sessions, orchestrator, assistant, engineChat, held, devicePreview, webPreview, remoteAssist, meeting, cron, cronSeat, staff, pluginsOf, laneBlockOf: laneBlock });
  // Mail / iPhone 从两种自动建的 Assistant 改成成员的插件：旧形态留下的东西在这里清掉（幂等；要在 staff.start() 给每一行建席位之前、Hub 收连接之前）
  migrateToPlugins({ staff, remote: remoteAssist, db });
  staff.start();
  // 2026-10-12 · 上个进程挂着的建项申请：创建者那张卡按 kv 重开（不再推送）
  for (const req of pendingProjectRequests()) openProjectRequestCard(req, false);
  // 2026-10-13 · Remote Instance 挂着的重新接入请求（落在主机表里）：项目的每台重开一张卡（不再推送）；主机重连回到同一张。
  // 成员 iPhone 插件房间的请求没有卡，就在主机行上，他打开 Plugins › iPhone 时看得到
  remoteAssist.reopenApprovals();
  // T237 · 启动探针：记忆服务不可达要在每个 Aide 房里**看得见**（2026-09-08 起 = staff 帧 runtime.memoryUnreachable ⇒ 发送键橙色菊花，不再投文本），不是静默无记忆（rubric R2）。不拖住启动。
  // 2026-09-07 修（Ethan：管家房「一直在报」不可达）：Restart services 先 pm2 restart genkiai-memory 再自重启，记忆服务要先把栈建好
  // 再监听，今天四次重启都比 Studio 晚 3–6 秒就绪（09:33 那次连本机秘密文件都还没生成）——一次性探针四次全误报到每个
  // Assistant 房。改成**窗口内重探**：缺省 90 秒、每 2 秒一探，就绪即记一行（带等了多久），窗口耗尽才算不可达、才置席位 memoryUnreachable（2026-09-08 起不投文本）。
  // T260(3) · 启动收口：memory / voice / members 三件事在 `gateway started` 之后 2–6 s 各自落定，从前各占一行 INFO（每次重启 +4）。
  // 现在各自把数字交给 bootSettle、原行降 debug，到齐（或 120s 到期带 pending）打**一行** `boot settled`。members 只在母舰
  // （relayAdmin + publicUrl ⇒ MemberSync.start 会做 boot 首推）才等；租户机的 members 帧由 hello.ok 重放，不在这一行里。
  const bootSettle = new BootSettle({
    expect: [
      ...(memoryClient ? ["memory" as const] : []),
      ...(voicePlatform ? ["voice" as const] : []),
      ...(cfg.relayAdmin && cfg.publicUrl ? ["members" as const] : []),
    ],
  });
  if (memoryClient) {
    void (async () => {
      const t0 = Date.now();
      let attempts = 0;
      let h = await memoryClient.health();
      attempts++;
      while (!h.ok && Date.now() - t0 < MEMORY_BOOT_WAIT_MS) {
        await new Promise<void>((r) => setTimeout(r, MEMORY_BOOT_PROBE_MS).unref());
        h = await memoryClient.health();
        attempts++;
      }
      const waitedMs = Date.now() - t0;
      if (h.ok) {
        // T260(3) · 一探即中（attempts 1）是常态 ⇒ 折进 boot settled、本行 debug；等过（attempts > 1）仍单独 info —— 那是记忆服务比 Studio 晚就绪的证据
        const folded = bootSettle.note("memory", { ok: true, waitedMs, attempts });
        log[folded && attempts <= 1 ? "debug" : "info"]("memory service reachable", { channel: memoryClient.channelKind, detail: h.detail, waitedMs, attempts });
        void staff.retryMemoryCleanups(); // 上次删席没清成的命名空间（review#1 F3）
        return;
      }
      bootSettle.note("memory", { ok: false, waitedMs, attempts });
      const staffIds = staff.noteMemoryUnreachable(h.detail);
      log.warn("memory service unreachable at boot — Aide seats have no long-term memory until it is back", { channel: memoryClient.channelKind, detail: h.detail, waitedMs, attempts, seats: staffIds.length, staffIds });
    })();
    // 待清理台账的周期重试（服务恢复后自动收尾）
    setInterval(() => void staff.retryMemoryCleanups(), 10 * 60_000).unref();
    // 2026-09-08 · 席位标着记忆不可达时的后台恢复探针（就绪即复位 runtime.memoryUnreachable，橙色菊花自己回落）
    staff.startMemoryRecoveryWatch(MEMORY_RECOVERY_PROBE_MS);
  }
  // 2026-09-08 · 平台语音面探针 + 委托凭据的每天 0 点轮换（方案 B）。探针决定 `capabilities.voice`：
  // 平台没配网关 key、或本机到平台的通道断了 ⇒ 通话按钮置灰（与从前"本机没 key"同一个位，只是事实源换了）。
  if (voicePlatform) {
    // T260(3) · boot 窗口内的第一次翻位折进 boot settled（hub 那行降 debug）；之后的周期翻位照旧 info
    hub.foldVoiceLine = (fields) => bootSettle.note("voice", fields);
    const probeVoice = async (): Promise<void> => {
      const h = await voicePlatform.health();
      // 2026-09-17 · 第三位：会议 diarize 代理（只对本机没 OpenAI key 的 Studio 有意义；MeetingPipeline 的 platformMeeting 读它）。
      // T260(2)§C · 先记 meeting 位再调 setVoiceCapable：三位合成 hub 的**一行** `voice capability changed {voice, dictation, meeting}`
      // （从前 voice 与 meeting 同一毫秒各占一行）。位的事实源仍是 voiceProbe（MeetingPipeline 读它），hub 只拿它进日志行。
      const flipped = voiceProbe.apply(h);
      hub.setMeetingCapable(voiceProbe.meetingOk);
      // T351 · Teams 参会能不能经平台拿 key 变了：项目列表里的 `meetbot` 一格跟着变，补一帧列表
      if (flipped.meetbotFlipped) {
        log.info("meetbot key source changed", { platform: voiceProbe.meetbotOk, local: Boolean(cfg.volcKey) });
        hub.broadcastProjects();
      }
      // 两位分开：通话看 voice，口述（按住说话）另看 dictation —— 老一代 relay 会挡掉转写路而放行签发；
      // 2026-09-16（audit @ a6b6d150 #2）：口述位**不再**被 voice 位一票否决——只配火山的平台通话关、口述开。
      hub.setVoiceCapable(h.ok && h.voice, h.detail, h.ok && h.dictation, voiceProbe.speechOk);
    };
    // **启动那一发几乎必然扑空**：进程起来的瞬间到 relay 的隧道还没连上（实测 pioneer Space：gateway started 之后
    // 整整一个探针周期 60 s 语音面才亮）。那 60 s 里会议入口是「拒 + 说没配 key」，而 Space 的自更新每次都制造这样一个窗口 ——
    // 2026-09-17 Ethan 重启后 17 秒点「重新处理」撞见的就是它。所以首次成功之前按秒级快速重试，别等满一个周期。
    void (async () => {
      for (let i = 0; i < VOICE_BOOT_PROBE_TRIES && !voiceProbe.reachable; i += 1) {
        await probeVoice();
        if (voiceProbe.reachable) return;
        await new Promise((r) => setTimeout(r, VOICE_BOOT_PROBE_MS).unref());
      }
    })();
    setInterval(() => void probeVoice(), VOICE_PROBE_MS).unref();
    scheduleVoiceTokenRotation({ client: voicePlatform, timezone: cfg.timezone, lookup: (id) => db.getUserById(id) });
  }
  // 启动即把停机期间错过的点向前滚（用户拍板：跳过不补跑），随后开始扫
  cron.start();
  // 上次进程留下的 failed 会议：ask 卡是内存态的，重启就没了 —— 这里把「重新处理」重新挂出来，
  // 否则一场撞上服务重启的失败会议就永久失去把手（而那段录音再也录不回来）
  meeting.reofferFailedOnBoot();
  // 消费者已死的 ask 每 30 秒回收一次（bugfind #2）：只靠 res.on("close") 收不干净 ——
  // 孤儿 MCP 子进程会一直握着那个 socket，close 永远不来，卡片就一直挂在屏上等人点。
  asks.startOrphanReaper();
  // 2-3 · 工作机的链路断了、D16 窗口内没连回来 ⇒ 经它挂着的询问卡 / 门禁卡按「工作机失去控制面」撤回（窗口内连回来 = 链路抖动，卡照挂）
  onAgentCtrlGone((machine) => asks.controlPlaneLost(machine));
  // 3-2 · 链路每次 up / reconnecting / lost 转换 ⇒ 全部客户端一帧 `agentLink`（房间头上的小提示；读数与 `/api/status/agent` 同一份 machineState）
  onAgentLinkState(() => hub.broadcastAgentLink());
  // 阶段迁移 → 队列旗标对账（切进 maintain 时收回引擎侧 pending，防指令永久卡住）
  phase.onTransition = (record) => engineChat.onPhaseChanged(record);

  // 启动对账（顺序敏感）：先把上一进程留在接入端上的会话对清楚 —— 1-3 起会话归接入端：落账（seat_sessions）对得上的引擎会话
  // **接回**（正在跑的轮照常跑完），Studio 不认识的整棵树收掉；确认收掉的都没了，再把孤儿 running 队列项还原 pending（否则
  // requeue 后的重跑会跟僵尸抢仓库）—— 接回的轮服务的队列项不还原，由那一轮收尾时交还编排器（MAJOR 7）。
  // 本机接入端开机时没连上 ⇒ 对账**推迟到它第一次连上来**，在那之前引擎轮锁住（此刻说不清上一个进程的会话还在不在；先重排、先起新轮，
  // 等它连上来时要么把接回的轮当孤儿杀掉、要么两个引擎并发写同一个仓库）。之后每次重连只对账会话（接回 / 无主收掉），结果不完整同样锁。
  // 对账失败绝不拖死启动（清单拿不到 / 收不干净 → 记日志、锁引擎轮）。
  sessions.adoptedTurnSettled = (projectId, itemIds, outcome, interrupted) => orchestrator.settleAdoptedItems(projectId, itemIds, outcome, interrupted);
  const reconcileDeps: ReconcileDeps = {
    db,
    adoptEngine: (row, attach, listed) => {
      const record = row.project_id ? registry.get(row.project_id) : null;
      return !!record && sessions.adoptEngine(record, row, attach, listed);
    },
    knownPreview: (ch) => webPreview.knowsAgentSession(ch),
  };
  // 4-4 · 工作机接入端包的版本协商与推送（拆分形态；同机形态只记 off）：每条链路 hello 之后对拍打包戳，落后就推、推不上去就提示 owner。
  // 建在对账**之前**、而且对账等它的裁决：链路「连上」≠「能做生意」—— 推包成了接入端换本体、链路重来一次，这期间接回的会话 / 重排的队列 /
  // 起的轮全跟着那条旧链路一起没（saturn 2026-10-04：开机对账刚接回的 Codex 会话撞上换本体，整个 Space 的引擎轮锁死）。
  const agentUpdater = startAgentUpdater({
    repoRoot: cfg.repoRoot, dataDir: cfg.dataDir, enabled: workMachineRemote(),
    notify: (body) => void ownerNotify({ kind: "agent_update", body, tab: "control" }),
    onChange: () => relayClient?.sendStatus(),
  });
  /** 对账一次只跑一个（开机那一次与链路抖动带来的重连对账不交错：两个对账同时认领 / 收掉同一批会话）。 */
  let reconcileChain: Promise<unknown> = Promise.resolve();
  const serialReconcile = <T>(run: () => Promise<T>): Promise<T> => {
    const next = reconcileChain.then(run, run);
    reconcileChain = next.catch(() => undefined);
    return next;
  };
  // ── 引擎锁：一个入口、带原因、每次完整对账都解 ──────────────────────────────────────────────
  // 锁设在 ProjectSessionManager（runExclusive / compactContext 唯一瓶颈：Auto-Run、@提及、phase 校正、手动 review、compact 全被拦）。上锁的三种情形
  // 都是「此刻证明不了上一个进程的引擎已死 / 接入端此刻不能做生意」：接入端没连着、接入端在换本体、对账没做完（清单不全 / 旧 pid 账没交完 / 对账抛错）。
  // 原因随锁走（`engineLockedUserText`：hub / @ 回执 / HTTP 都说同一句、说清在等什么），解锁只有一条路：一次**完整**的对账 —— 开机那次、每次重连、
  // 以及锁着时每 60 s 的重试；从前「开机锁要等一次干净的重启」的分叉没有了。
  const LOCK_NOT_CONNECTED = "the work machine's agent is not connected";
  const LOCK_UPDATING = "the work machine's agent is being updated to this release";
  const lockEngine = (reason: string, detail: Record<string, unknown> = {}): void => {
    sessions.setEngineLocked(true, reason);
    log.warn("engine turns locked", { reason, ...detail });
  };
  const unlockEngine = (why: string, detail: Record<string, unknown> = {}): void => {
    reconcileLocked = false;
    if (!sessions.isEngineLocked()) return;
    sessions.setEngineLocked(false);
    log.info("engine turns unlocked", { why, ...detail });
    // 锁着时被挡回去的 @（引擎席 drain 整体退出、pending 旗还在、人已经看到「locked」回执）重新 kick：不补这手，它们要等下一条人话才被带出来
    engineChat.kickPending(registry.listPresent());
  };
  /** 对账没做成而上的锁（接入端连着却答不全 / 抛错）：每 `RECONCILE_RETRY_MS` 再对一次，直到完整。 */
  let reconcileLocked = false;
  /** 开机那一轮才做的几手（队列对账、@ 与各路持有的续投、席位目录清扫）：只在第一次**完整**对账时做一次 —— 不管它发生在开机还是接入端第 N 次连上来。 */
  let bootHooksDone = false;
  /** T347 · 收到关停信号时已经在跑、信号之后才收口的那一次对账的结果（`shutdown complete.lateReconcile`）；没有 ⇒ null。 */
  let lateReconcile: LateReconcile | null = null;
  const lockDuringShutdown = (reason: string): void => {
    sessions.setEngineLocked(true, reason);
    lateReconcile = { result: "engineLocked", reason, lock: "dies_with_process" };
  };
  const reconcile = async (host: AgentLinkHost, verdict?: Promise<LinkVerdict>): Promise<void> => {
    // T347 · 关停中不再起对账（下面每个 await 之后同判）：垂死的进程认领 / 收掉会话、上锁解锁、续跑都没有意义，
    // 而它正撞上关停在停接入端 —— 11-14 那次因此多出 13 WARN + 2 ERROR 与一把 1 ms 后随进程消失的锁。下一个进程开机时从头对一遍
    if (shuttingDown) return;
    if (verdict) {
      // 更新器的裁决先于一切：推着包（等换本体）⇒ 先锁、等；这条链路被顶掉（换了本体 / 途中断线）⇒ 新链路自己会来走这一遍，这里什么都不碰
      if (agentUpdater.settling(host.machineId)) lockEngine(LOCK_UPDATING, { machineId: host.machineId });
      if ((await verdict) !== "stays") {
        if (sessions.isEngineLocked() && !currentWorkAgent()) sessions.setEngineLocked(true, LOCK_NOT_CONNECTED);
        return;
      }
    }
    if (host.isClosed || shuttingDown) return; // 等裁决期间断了：新链路自己来
    // 5-2 · 先让项目清单对账一轮、再对会话 —— 链路在开机之后才来（拆分形态的常态）时，开机那一轮已把每一行标成 unreachable，不先对一轮，
    // `engineChat.rehydrate(registry.listPresent())` 看到的是空清单、排队的 @ 全丢（review minor 11）；重连同理（不必等下一个 60 s）。
    await projectReconcile.runNow();
    if (shuttingDown) return;
    // T347 冒烟缝（只在 NODE_ENV=test 接受，与关停那几条缝同一条纪律）：重连带来的对账在会话清扫之前停一段，让关停信号落在这次对账途中。
    // 开机那一次不停（那时信号处理器还没装上）
    const holdMs = process.env["NODE_ENV"] === "test" && bootHooksDone ? Number(process.env["STUDIO_RECONCILE_TEST_HOLD_MS"] ?? "") : NaN;
    if (Number.isFinite(holdMs) && holdMs > 0) await new Promise<void>((r) => setTimeout(r, holdMs));
    try {
      // 1-3 之前的 pid 账（升级后第一次开机）：读一次、交接入端按 (pid, 启动时刻, 项目根) 验明正身再收，按回执销账（review minor 12）
      // 账上留着的（kept：验不了 / 收不掉 / 超过一次的条数）与会话清扫没做完同义：证明不了上一个进程的引擎已死 ⇒ 不重排、不解锁；每次对账都再交一次
      const legacy = await reapLegacyPidLedger(host, { db, rootOf: (id) => { const r = registry.get(id); return r ? (routeOf(r.path)?.root ?? null) : null; } });
      const sweep = await reconcileAgentSessions(host, reconcileDeps);
      if (sweep.swept > 0 || sweep.adopted > 0) log.warn("agent sessions from the previous process reconciled", { ...sweep });
      if (!sweep.complete || legacy.kept > 0) {
        // 对账没做成 = 无法证明僵尸已死 —— 此时任何新引擎轮都是邀请双引擎并发写仓库；下一次完整对账（重连 / 60 s 重试）即解
        reconcileLocked = true;
        const reason = legacy.kept > 0
          ? `${legacy.kept} engine process(es) left by the previous release could not be verified or stopped yet`
          : "the work machine's agent could not account for every engine from the previous run";
        // T347 · 信号之后才收口：锁照上（事实），但它随这个进程消失 —— 结果由终局行的 lateReconcile 带出，不写「等下一次对账」的 WARN / ERROR
        if (shuttingDown) return void lockDuringShutdown(reason);
        lockEngine(reason, { sessionsComplete: sweep.complete, legacyPidsKept: legacy.kept });
        log.error("orphan sweep incomplete — skipping queue reconciliation (engine turns locked until a later reconcile completes)", { sessionsComplete: sweep.complete, legacyPidsKept: legacy.kept });
        return;
      }
      // T347 · 信号之后才收口：只记结果。不解锁、不跑开机钩子（重排队列、续投、代发「继续」都留给下一个进程）
      if (shuttingDown) return void (lateReconcile = { result: "complete" });
      const first = !bootHooksDone;
      bootHooksDone = true;
      if (first) orchestrator.reconcileOnBoot(sessions.adoptedQueueItemIds());
      liveTurnsReconciled = true; // 活轮表从此可信：cloak.admit 的 lv-* 清单不再答 pending
      unlockEngine("reconcile complete", { ...sweep, first });
      if (first) {
        // 上一进程没消化完的 @（水位之后仍有未读消息）重新入列——pending 集合是内存态，
        // 不补这手，重启就把排队中的 @ 弄丢（paused 项目只点亮 queued 位等播放）
        engineChat.rehydrate(registry.listPresent());
        // 助手自己攒的那批持有（B8）由它续投：按合并投递一批一轮地放，不是被当成引擎遗留整队倒出来
        // （review #1 major）。放在 engineChat.rehydrate 之后 —— 引擎那批先解散完，剩下的才是助手的活。
        //
        // **只把此刻真归助手的项目交给它**（review #2 major）：光看 kv 里的归属标记不够 ——
        // 项目可能在 MAINTAIN 里攒下 assistant 批次、随后（甚至停机期间）被拨回 DESIGN/DEVELOP，
        // 那时标记还写着 assistant，而 `engineChat.rehydrate` 已经按引擎路由把这批 kick 起来了。
        // 两边都动同一批 = 同一条指令被两个消费者吃掉。当前路由与 ws-hub 分流同判。
        assistant.rehydrateHeld(
          registry
            .list()
            .filter(routesToAssistant)
            .map((record) => record.id),
        );
        // 直改㉞ · 席位房那批持有同样要在启动时续投（从前只在某轮 settle 后放，一条残留就把房间锁死到下次重启；
        // 切换期准入闸把「持有着就重启」变成常态路径，这一手从此必须有）。归属按 routeOf 判，与上面两条路由同纪律。
        staff.rehydrateHeld();
        // 2026-10-10 · 上一个进程关停时打断的对话席 / Assistant 席轮：以提问人的名义按他的语言发「继续」（chat/restart-resume.ts）。
        // 放在各路持有续投之后：持有的消息先放出来，打断之后已经有人说话的房就不再代发
        void resumeInterruptedTurns(
          {
            db,
            localize: (text, lang) => translator.localize({}, text, lang),
            chatProject,
            postChat: (record, author, text, onStored) => hub.deliverRestartResume(record, author, text, onStored),
            rerunChat: (id) => assistant.onChatMessage(id),
            admittedHeldMessages: (key) => held.admittedMessages(key),
            notifyRouteChange: (projectId, lang) => {
              if (!registry.get(projectId)) return;
              hub.persistMessage(routeChangeNotice(projectId, lang));
            },
            postStaff: async (staffId, author, text, admit, onStored) => void (await hub.deliverStaffRoomText(staffId, author, text, undefined, undefined, undefined, { restartResume: true }, admit, onStored)),
            // 停在卡上的轮：同样的问题、选项重弹（宿主卡，推送只给原提问人）
            reaskCard: registryReasker(asks),
            // 接管卡的接管人还在不在这间房（与 http.ts 接管卡的 `browserUserLive` 同口径：账号在 + Assistant 房按 isStaffVisibleTo、项目房按项目成员）
            roomMember: (roomKey, userId) => {
              if (!db.getUserById(userId)) return false;
              const staffId = parseStaffRoom(roomKey);
              if (!staffId) return db.usersForProject(roomKey).some((member) => member.id === userId);
              const seat = db.getStaff(staffId);
              return !!seat && staff.isStaffVisibleTo(seat, userId);
            },
          },
          takeRestartResume(db),
        );
        // 2026-10-10 · 关停时在跑的 Auto-Run：替点 run 的人再点一次 Build / Fix（引擎已解锁；接回的轮还在跑的项目等它收尾，见 settleAdoptedItems）
        orchestrator.resumeAfterRestart();
        // 1-9 review minor 9 · 上一个 Studio 不干净地退了留下的席位配置目录：对账完成之后 seat_sessions 里只剩真会被接回的会话 ——
        // 它们记着的目录留着（收尾时自己删），其余（本实例的、早于本进程的）收掉。后台跑、不抛、不挡启动
        void sweepSeatConfigDirs({
          keep: new Set(db.seatSessions().map((r) => seatTag(r)["seatFiles"]).filter((d): d is string => typeof d === "string" && d !== "")),
          units: isolationOn() ? unitRegistry.list().filter((r) => r.kind !== "d").map((r) => r.name) : [],
        });
      }
    } catch (err) {
      // 对账自身抛错与清扫 incomplete 同语义：环境不可信，锁住引擎（启动照常；下一次对账再试）
      reconcileLocked = true;
      const reason = `reconciliation with the work machine's agent failed: ${err instanceof Error ? err.message : String(err)}`;
      if (shuttingDown) return void lockDuringShutdown(reason);
      lockEngine(reason);
      log.error("agent session reconciliation failed (continuing, engine turns locked until a later reconcile completes)", { err: err instanceof Error ? err.message : String(err) });
    }
  };
  // 每次工作机的链路（重）起来：先拿更新器的裁决（同步 —— 不排进对账链，排进去就等着被自己顶掉的那条），再排一次对账
  onWorkAgentUp((host) => {
    if (shuttingDown) return; // T347 · 关停中连上来的链路不裁决、不对账（见 reconcile）
    const verdict = agentUpdater.onLinkUp(host);
    void serialReconcile(() => reconcile(host, verdict));
  });
  const RECONCILE_RETRY_MS = 60_000;
  let reconcileRetrying = false;
  const reconcileRetry = setInterval(() => {
    const work = currentWorkAgent();
    if (shuttingDown || !reconcileLocked || reconcileRetrying || !work || agentUpdater.settling(work.machineId)) return;
    reconcileRetrying = true;
    void serialReconcile(() => reconcile(work)).finally(() => (reconcileRetrying = false));
  }, RECONCILE_RETRY_MS);
  reconcileRetry.unref();
  {
    const work = currentWorkAgent();
    if (work) {
      const verdict = agentUpdater.onLinkUp(work);
      const run = serialReconcile(() => reconcile(work, verdict));
      // 推着包的那次不等（换本体最多 60 s）：启动照常，锁着的原因就是「在更新」
      if (!agentUpdater.settling(work.machineId)) await run;
    } else {
      lockEngine(LOCK_NOT_CONNECTED);
      log.warn("work machine's agent not connected at boot — session reconciliation deferred to its first connection; engine turns locked until then");
    }
  }

  // ── T57 ② tailscale 探测：不再是「启动探一次、只进 INFO、探不到就算了」──────────
  // 病灶（2026-08-06 巡检）：探不到时唯一的痕迹是启动行里的一句
  // `tailnet: "(tailscale not detected)"`，级别 INFO ⇒ 只读 out.log 的人看到的是一个
  // 「一切正常」的系统，而**手机上根本连不进来**；而且探完就不再探了，tailscale 后来起来
  // 也没人知道 —— 只能靠重启 Studio 才能恢复外网地址。
  //
  // 现在：探不到 → **WARN**（进 err.log，那是"要看的东西"所在的通道）；此后按周期重探；
  // 真的探到了 → **恰好打一行**恢复（带地址），并从此安静（不再刷同一条 WARN）。
  // `meta` 是**共享可变对象**而不是拷贝：下面 createHttpHandler 拿的是它的引用，
  // 于是重探成功时改一处，`/api/meta` 立刻跟着变。写成 `meta: { tailnetHost }` 那样拷值的话，
  // 日志会说 "recovered" 而 Status 仍报没有外网地址 —— 直到下次重启，
  // 恰恰把这条需求（「外网地址不可用，手机/异地进不来」）自愈掉的那一半又丢了。
  const meta: { tailnetHost: string | null; version: string } = { tailnetHost: null, version: VERSION };
  // ── T157 · 版本 / 备份层 / 自更新 / 母舰管理面 ─────────────────────────────────
  //（`build` 在 main() 开头随存活标记一起读了一次，这里复用）
  // 4-5 · 备份层按形态选脚本（backup.ts `BackupLayer`）：租户机 = genkiai-backup.sh（保险库清单 + EBS 层）；控制机槽位 = control/slot-backup.sh <space>
  //（studio.db 在线备份 + 保险库清单 vault.ts + 槽位 studio.env，落控制机自己的盘）。自更新切换前的回退快照 `backup.run("pre-update")` 一个入口、两种形态。
  const hostLayout = cfg.hostLayout;
  const backupLayer: BackupLayer | null = hostLayout
    ? {
        kind: "tenant-host",
        scriptPath: resolve(hostLayout.currentDir, "client/scripts/host/genkiai-backup.sh"),
        // 2026-09-24 洞 4 · 每次取值时重判保险库：存量机由 refresh-host-root 在 Studio 在跑时启用它，不重启也得读对清单
        //（启动时算好的 hostLayout.snapshotsDir 那时还指着卷内 platform/ 的老落点；备份脚本自己按同一判据落保险库）
        get snapshotsDir() {
          const vault = platformVaultRoot();
          return vault ? resolve(vault, "snapshots") : hostLayout.snapshotsDir;
        },
        get backupDir() {
          const vault = platformVaultRoot();
          return vault ? resolve(vault, "backup") : hostLayout.backupDir;
        },
        envFile: hostLayout.envFile,
        awsBin: hostLayout.awsBin,
        volumeId: hostLayout.volumeId,
      }
    : workMachineRemote()
      ? slotBackupLayer(tenantId())
      : nodeBackupLayer(cfg.nodeBackup); // 2026-10-30 自节点（Docker）：同一份 genkiai-backup.sh，落点由 env 给，班次在进程内（下方 BackupScheduler）
  const backup: BackupService | null = backupLayer ? new BackupService({ layer: backupLayer }) : null;
  const backupScheduler = backup && cfg.nodeBackup ? new BackupScheduler({ backup }) : null;
  backupScheduler?.start();
  // 2026-10-10 · 成员邮箱（research/asst-mailbox-plan-2026-10-10.md §5）：租户 Space 走 relay 隧道帧；母舰（有管理口、没有隧道）走 relay 管理口
  // （tenant = zion、基域 = 门户地址的主机名，收件 15 s 轮询、只在有激活邮箱时轮询）；两样都没有 ⇒ 无传输（激活 503、`plugins` 里没有 mail）。
  // 入站处理器在构造时挂上 —— 必须早于下面的 relayClient.start()（relay 在 hello 之后会立刻重放未 ack 的信）。
  const mailTransport: MailTransport | null = relayClient && cfg.relay
    ? new RelayFrameTransport(relayClient, cfg.relay.tenant)
    : relayAdmin
      ? new RelayAdminTransport(relayAdmin, MOTHERSHIP_MEMBER_SOURCE, mailBaseDomainOf(cfg.portalUrl), undefined, db)
      : null;
  mailService = new MailService({ db, dataDir: cfg.dataDir, transport: mailTransport, mailboxChanged: (userId) => hub.broadcastPlugins(userId), asks });
  // 自更新器：只在同机形态的租户机（hostLayout + 产物地址 + 是发布产物）启动；母舰（Zion）不走自更新（仍 Restart services 手动激活）；
  // 拆分形态一律关（4-4：控制机的槽位由 release-switch.sh 换发布目录 + 滚动重启，接入端包经链路推）—— 判据 selfUpdateDecision 一处
  let hostUpdater: HostUpdater | null = null;
  const selfUpdate = selfUpdateDecision({ hostLayout: cfg.hostLayout, fromArtifact: build.fromArtifact, splitForm: workMachineRemote() });
  // 直改㉞ · 开闸（快照 / 切换失败退回 waiting / update_failed；自节点自动更新没起成 / 超时放行）⇒ 三条持有队列各自当场再 kick；
  // 成功重启的进程走不到这里 —— 那条路靠启动对账（engineChat.rehydrate / assistant.rehydrateHeld / staff.rehydrateHeld）。
  // 2026-11-04 review#2 · 监听与哪个更新器无关：Space 自更新器与自节点自动更新器（下方 NodeAutoUpdater）共用这把闸，所以注册在
  // selfUpdate.on 分支之外 —— 从前只在分支里注册，自节点开闸后持有的消息没人放。守卫 smoke:node-admin 源码锚点。
  hostDrain.onReopen(() => {
    for (const record of registry.list()) {
      engineChat.onHostDrainReopened(record);
      if (routesToAssistant(record)) assistant.onHostDrainReopened(record.id);
    }
    staff.releaseHeldAfterDrain();
  });
  if (selfUpdate.on) {
    hostUpdater = createHostUpdater({
      layout: cfg.hostLayout!,
      localVersion: build.version,
      backup: backup!,
      busy: () => hub.hostBusy(),
      restart: async () => hub.startMainServiceRestart().ok,
      drain: hostDrain, // 直改㉞ · 进快照 / 切换 / 重启关闸，退回非切换态开闸
      report: (info) => {
        hub.setHostUpdate(info);
        relayClient?.sendStatus();
      },
    });
    hostUpdater.start();
    relayClient?.onUpdateCheck((o) => void hostUpdater!.check({ force: o.force, reason: o.reason ?? "relay nudge" }));
  } else {
    hub.setHostUpdate({ state: "idle", version: build.version, targetVersion: null, updatedAt: Date.now() });
    // T290 · 没有 hostLayout（母舰 / dev）时理由恒定、开关已在 gateway started 的 build.selfUpdate ⇒ 阶段行（stage）；hostLayout 下关着是要人看的 WARN
    boot[cfg.hostLayout ? "warn" : "stage"]("self-update off", { why: selfUpdate.why });
  }
  // T285 · 主机读数（ops.rsi.am 的主机卡片）：本机采样器每 60 秒一份、拆分形态的工作机每 60 秒推一份 `machine.stats`，
  // 每到一份就发一帧 status 给 relay（不等 45 秒的心跳）
  const selfHost = startSelfSampler([cfg.dataDir, ...(cfg.tenantRoot ? [cfg.tenantRoot] : [])], () => relayClient?.sendStatus());
  const workerHost = workMachineRemote() ? new WorkerStats(() => relayClient?.sendStatus()) : null;
  if (workerHost) {
    onWorkAgentUp((link) => workerHost.attach(link));
    const work = currentWorkAgent();
    if (work) workerHost.attach(work);
  }
  // 4-4 · 接入端包的更新器建在上面的对账块里（对账等它的裁决）；这里只剩状态上报
  relayClient?.setStatusProvider(() => {
    const busy = hub.hostBusy();
    const hu = hub.hostUpdate();
    const host = selfHost.latest();
    const worker = workerHost?.latest() ?? null;
    return {
      version: build.version,
      targetVersion: hu?.targetVersion ?? null,
      activeAutoRuns: busy.autoRuns,
      activeChats: busy.chats,
      updateState: hu?.state ?? "idle",
      ...(hu?.detail ? { updateDetail: hu.detail } : {}),
      // 4-6 · 拆分形态：两个版本号的第二个（工作机接入端在跑的打包 sha）+ 链路在不在 + 推包的进度 —— relay 据此算母舰 Push updates 结果里这个 Space 的状态
      ...(workMachineRemote() ? { agent: { online: !!currentWorkAgent(), sha: currentWorkAgent()?.info.sha ?? null, update: agentUpdater.view()?.state ?? null } } : {}),
      ...(host ? { host } : {}),
      ...(worker ? { worker } : {}),
    };
  });
  // T226 · Team 邀请即门户准入：把「该被担保的邮箱全集」（T239 起 = 属于至少一个 team 的已注册用户 ∪ 有效未认领邀请）推给入口云门户 ——
  // 租户机经隧道 members 帧、母舰经 /admin/members（带目录条目 label/url）。两条路都没有 ⇒ 不起。
  const memberSync = new MemberSync({
    db,
    relayClient,
    relayAdmin,
    entry: relayAdmin && cfg.publicUrl ? { source: MOTHERSHIP_MEMBER_SOURCE, label: MOTHERSHIP_MEMBER_LABEL, url: cfg.publicUrl } : null,
    foldBootLine: (fields) => bootSettle.note("members", fields), // T260(3)
  });
  if (relayAdmin && !cfg.publicUrl) log.warn("relayAdmin configured but STUDIO_PUBLIC_URL unset — mothership members will not be vouched on the portal");
  // T299 · ops 口没配 Cloudflare Access（ops-access.ts）：只凭 bearer，局域网 / Tailscale 直连也一样 —— 开机说一次，ops 页另有一行
  if (cfg.opsToken && !cfg.opsAccess) log.warn("ops API accepts the ops token alone: Cloudflare Access is not configured (set opsAccess.teamDomain and opsAccess.aud)");
  relayClient?.setMembersProvider(() => memberSync.emails());
  hub.onTeamsChanged = () => {
    memberSync.schedule("teams");
    notifySync?.schedule("teams");
  };
  auth.onUserUpserted = () => {
    memberSync.schedule("login");
    notifySync?.schedule("login");
  };
  memberSync.start();
  notifySync.start();
  if (!notifySync.available() && !localNotify) log.info("notify channel off: no relay tunnel and no relayAdmin — genkiai-notify is unavailable on this Studio");
  const codeStats = codeStatsOn && relayAdmin ? new CodeStatsPublisher({ file: CODE_STATS_FILE, relayAdmin }) : null;
  codeStats?.start();
  mailService.start(); // 保留期清扫（开机一次 + 每 24 h）、补做没成功的 relay 释放、母舰按有无激活邮箱开轮询
  // 2026-09-13 · 席位判据（邀请入口的成员上限）：与门户担保名单**同一口径**（memberSync.emails：属于至少一个 team 的已注册用户 ∪ 有效未认领邀请），
  // 减去 owner 邮箱；上限 = relay hello.ok 下发的 plan.members（母舰 / 静态租户 / 老 relay ⇒ null 不限）。
  const ownerEmailSet = new Set(cfg.ownerEmails.map((e) => e.toLowerCase()));
  const seatUsage = (): SeatUsage => {
    const plan = hostPlan();
    const members = new Set(memberSync.emails().filter((e) => !ownerEmailSet.has(e)));
    return { used: members.size, limit: plan?.members ?? null, tier: plan?.tier ?? null, name: plan?.name ?? null, members };
  };
  // 备份超时：跨越阈值推一次，持续超时不重复刷、恢复后重置（T138 那次每分钟刷 WARN 是同一族教训）
  const overdueWatcher = backup
    ? new BackupOverdueWatcher({
        manifest: () => backup.manifest(),
        notify: (body) => {
          const r = ownerNotify({ kind: "backup_overdue", body, tab: "control" }); // 点开落 control（Issue 工作面；备份没有页面了，2026-09-24）
          return { ok: r.ok, recipients: r.recipients };
        },
      })
    : null;
  overdueWatcher?.start();
  // 2026-09-26 · 数据卷满盘：挂载点 statfs ≥ 95% 跨边沿推一次（Status → control），回落 90% 以下重置；母舰 / 没有租户根不巡
  const volumeWatcher = hostLayout?.tenantRoot
    ? new VolumeFullWatcher({
        path: hostLayout.tenantRoot,
        notify: (body) => {
          const r = ownerNotify({ kind: "volume_full", body, tab: "control" });
          return { ok: r.ok, recipients: r.recipients };
        },
      })
    : null;
  volumeWatcher?.start();
  // 2026-09-09 · relay 落后（磁盘 ≠ 在跑 / 仓 ≠ 磁盘）跨边沿推一次 —— 只有母舰有 relayAdmin。
  // 那天真正说对话的那条 WARN 只落在租户机日志里，母舰一个字都看不到；这条出口是补的正是那一格。
  // T277 · 推过的那一段（状态 + relay 侧两位指纹；T287 起 repo 不进这一段）落 kv：重启后同一段不再推一遍。
  const relayDrift = relayAdmin
    ? new RelayDriftWatcher({
        read: async () => relayAdmin.relayBuildRow((await relayAdmin.tenants()).data.relay ?? null),
        notify: (body) => {
          const r = ownerNotify({ kind: "relay_drift", body, tab: "control" }); // 点开落 control（Issue 工作面）；正文说了去 ops.rsi.am 按哪个钮
          return { ok: r.ok, recipients: r.recipients };
        },
        store: { get: () => db.kvGet(RELAY_DRIFT_NOTIFIED_KV_KEY), set: (value) => db.kvSet(RELAY_DRIFT_NOTIFIED_KV_KEY, value), clear: () => db.kvDel(RELAY_DRIFT_NOTIFIED_KV_KEY) },
      })
    : null;
  relayDrift?.start();
  // 2026-09-10 · 租户机连续掉线 ⇒ 跨边沿推一次（olaf369 那次断了 40 分钟，系统一声没吭，
  // 最后是人用眼睛发现的）。阈值 10 分钟，显著高于 relay 重启时 30–55 秒的自愈窗口。
  const tenantOffline = relayAdmin
    ? new TenantOfflineWatcher({
        // AUDIT cc50d21f#4 · 必须是**强制新鲜**的读：SWR 的旧快照会让告警既误报又滞后
        read: () => relayAdmin.tenantsFresh(),
        notify: (body) => {
          const r = ownerNotify({ kind: "tenant_offline", body, tab: "control" });
          return { ok: r.ok, recipients: r.recipients };
        },
        // T263 · 推过的掉线段跨重启：否则 notify 之后重启一次，恢复那一条就永远不会来
        store: { get: () => db.kvGet(TENANT_OFFLINE_EPISODES_KV_KEY), set: (value) => db.kvSet(TENANT_OFFLINE_EPISODES_KV_KEY, value) },
      })
    : null;
  tenantOffline?.start();
  // 2026-09-11（直改⑱）· 记忆服务巡检告警 —— **只有母舰**（loopback 通道 = 本机秘密 + 主站栈；租户 Space 的通道是 relay、
  // 它的 /health 只见自己那一格，且 owner 是租户不是平台）。记忆服务在云上的控制机，自己的 boot-notice 回环到不了 Studio，
  // 所以「某租户 / 主站的记忆图读不了」「记忆服务整个连不上」这两条推送只能从这里出：读 /health.stacks，跨边沿推一次、恢复推一次。
  // 同一个 watcher 每个周期把读到的 `/health` 交给 MemoryAiUpstreamWatcher：记忆服务背后的 AI 供应商账户没钱时
  // （`/health.ai`，记忆服务自己是通的、上面两条都不响）跨边沿推一次、恢复推一次。账同样跨重启。
  const memoryLiveness =
    memoryClient && memoryClient.channelKind === "loopback"
      ? new MemoryLivenessWatcher({
          read: () => memoryClient.health(),
          // T262 · kind 由 watcher 定：活性告警 memory_alert / 静态配置缺口 memory_config_missing
          notify: (body, kind) => {
            const r = ownerNotify({ kind, body, tab: "control" });
            return { ok: r.ok, recipients: r.recipients };
          },
          intervalMs: MEMORY_LIVENESS_WATCH_MS_EFFECTIVE,
          // T259 · down 段的账跨重启：仍 down 不重推「首次」、重启那一秒里恢复的也补得上恢复推送
          store: { get: () => db.kvGet(MEMORY_DOWN_EPISODES_KV_KEY), set: (value) => db.kvSet(MEMORY_DOWN_EPISODES_KV_KEY, value) },
          ai: new MemoryAiUpstreamWatcher({
            notify: (body, kind) => {
              const r = ownerNotify({ kind, body, tab: "control" });
              return { ok: r.ok, recipients: r.recipients };
            },
            store: { get: () => db.kvGet(MEMORY_AI_EPISODES_KV_KEY), set: (value) => db.kvSet(MEMORY_AI_EPISODES_KV_KEY, value) },
          }),
        })
      : null;
  memoryLiveness?.start();
  // T189 · 开机段的阶段行（stage）—— 这几格由 `gateway started` 的 `build` 子对象吃下
  // （rubric R3：重启后仍读得到 version/sha）。降级 ≠ 删除：debug 下本行原样回来。
  // 4-5 · `vault` = 保险库清单（vault.ts）此刻在场 / 缺席的文件 —— 「密钥在不在」只有这一处读数（缺席不是错：key 首次用到才生成、机器表首次铸密钥才有）
  const buildFields = { version: build.version, sha: build.sha, fromArtifact: build.fromArtifact, backup: backupLayer?.kind ?? null, selfUpdate: !!hostUpdater, relayAdmin: !!relayAdmin, vault: vaultStatus(cfg.dataDir) };
  boot.stage("build", buildFields);
  const tailnetIp = await detectTailnetIp();
  meta.tailnetHost = tailnetIp ? `http://${tailnetIp}:${cfg.port}` : null;
  if (!tailnetIp) {
    log.warn("tailscale not detected — 外网地址不可用（手机/异地进不来）；将定期重探", {
      probeEveryMs: TAILNET_RETRY_MS,
    });
    const timer = setInterval(() => {
      void detectTailnetIp().then((ip) => {
        if (!ip) return; // **静默重试**：每周期再刷一条 WARN 就是把降噪的账重新欠回来
        meta.tailnetHost = `http://${ip}:${cfg.port}`;
        clearInterval(timer); // 恢复即停 —— 恢复行只此一条
        log.info("tailscale recovered", { tailnet: meta.tailnetHost });
      });
    }, TAILNET_RETRY_MS);
    timer.unref();
  }

  // 同源闸的放行名单：publicUrl + STUDIO_ALLOWED_ORIGINS；判据本身（Origin 的宿主 == Host）不靠这张表
  const originAllow = buildOriginAllowlist(cfg, cfg.allowedOrigins.join(","), (entry) => log.warn("ignoring malformed allowed origin", { entry: entry.slice(0, 120) }));

  // 2026-11-04 自节点 · 自动更新（Ethan 方案 B，node-auto-update.ts）：开关在 kv，缺省开着；空闲判据 = hub.hostBusy() + 还没走完的参会 + 正在处理的会议记录；
  // 更新路 = 管理页 Update 键那条（admin-api autoNodeUpdate：pre-update 备份 → 更新器）；换容器前给 owner 推 node_update
  const nodeAutoUpdate = cfg.node
    ? new NodeAutoUpdater({
        db,
        hasUpdater: () => !!cfg.updater,
        hasBackup: () => !!backup?.enabled(),
        updateWorkRunning: () => !!backup?.running() || nodeUpdateBusy(),
        release: () => releaseNow(cfg.node?.imageRef ?? null, build.sha),
        // Space 自更新那一条再加会议：换容器会把还没走完的 Teams 参会、正在转写 / 归纳的会议记录一起砍掉
        busy: () => {
          const b = hub.hostBusy();
          return { autoRuns: b.autoRuns, chats: b.chats + meetbot.activeCount() + meeting.processingCount() };
        },
        update: () => autoNodeUpdate({ cfg, backup }),
        notify: (body) => void ownerNotify({ kind: "node_update", body }),
        drain: hostDrain, // 直改㉞ 同一把准入闸：判空闲即关、换容器前一直关、没起成才开
      })
    : null;
  nodeAutoUpdate?.start();

  const handler = createHttpHandler({
    notifySync,
    pushNode, // 2026-10-30 自节点 · /api/meta 的 node.id、/api/push/ticket 的票
    localNotify, // 2026-10-30 自节点 · /notify/send|list|cancel 本地口
    nodeAutoUpdate, // 2026-11-04 自节点 · 自动更新开关 / 读数
    cfg,
    db,
    originAllow,
    browserAccess,
    vouch, // `/internal/vouch/claim` 发、AI 入口的队列 / 定时写入验 —— 与上面两处 forget 同一个实例
    auth,
    seatTokens: seatTokenAuthority, // 2-1 · `/internal/*` 准入验席位会话 token
    platformCallerKey: platformCallerKeyFor(cfg.dataDir), // 5-2 · 平台路由只认平台回环调用方的 key（回环不是身份）
    liveView, // T229 grade#1 · 登出删票要踢到 /ws/liveview 这条持票 WS
    phoneView, // 同上：/ws/phoneview 也是持票 WS
    registry,
    ownerNotify,
    notifier, // 2026-09-18 · Diff 面板 Review 轮收尾推送（push-policy ⑨：notifyAskers 收窄到点按钮的人）
    asks,
    devicePreview,
    deviceProxy,
    webPreview,
    webProxy,
    remoteAssist,
    panels,
    myVoices,
    hub,
    sessions,
    chatTurns,
    seatRoot,
    phase,
    orchestrator,
    webPush,
    meta,
    triageAnomaly: classifyAnomalyCandidate,
    staff,
    relayClient,
    build,
    backup,
    relayAdmin,
    mail: mailService,
    hostReadings: { self: () => selfHost.latest() },
    modelConfig,
    aiBilling,
    // 2026-09-13 · 档位（relay hello.ok）与席位判据：邀请入口的成员上限、/api/teams 的 seats、/api/meta 的 plan / storage
    hostPlan,
    seatUsage,
    // 2026-09-09 · 口述转写（输入框空着长按录的那一段 → 文本）：与席位房录音走同一个平台入口。
    dictate: ({ file, user, takeId, onUpstream }) => transcribeDictation({ file, platform: voicePlatform, user, takeId, onUpstream }),
    dictationBusy,
    // Assistant 回复朗读：一段一段经平台合成（火山 key 只在平台），`<dataDir>/speech-cache` 磁盘缓存，同一段不再合成第二次
    speech: new SpeechService({ platform: voicePlatform, cache: new SpeechCache(resolve(cfg.dataDir, SPEECH_CACHE_DIR)) }),
    // 2026-09-17 · Auto-Input 预设列表跟人走：平台按邮箱同桶（主站 / 任意 Space / 任意设备同一份）；没有平台通道就落本机 kv
    autoInput: new AutoInputStore({ platform: voicePlatform, kvGet: (k) => db.kvGet(k), kvSet: (k, v) => db.kvSet(k, v) }),
    // 2026-09-17 · 本周会议分钟（开场闸 + HUD「本周还剩」）：与流水线 `meetingQuota.week` 同一发 `/voice/budget`；
    // 第三版 `open:true` ⇒ 本周还开得了就顺手拿一枚平台签的开场授权（客户端随提交交回来）
    meetingBudget: async (user) => {
      if (!voicePlatform) return null;
      const b = await voicePlatform.budget({ id: user.id, ...(user.email ? { email: user.email } : {}) }, { open: true });
      return b.week ? { week: b.week, opening: b.opening ?? null } : null;
    },
    prepareDictation: async (user) => {
      if (!voicePlatform) throw new VoicePlatformError(503, "voice_platform", "This Studio has no platform voice service configured.");
      return voicePlatform.prepareDictation(user);
    },
  });

  const server = createServer((req, res) => void handler(req, res));

  // T113 · 关停收尸的两只真计数器：
  // - upgradeSockets：**单点登记一切 upgrade socket**（hub / device·web preview 代理 /
  //   未来任何新路径自动覆盖）。已 upgrade 的 socket 逃逸出 closeAllConnections() 的清理
  //   范围（Node 连接追踪 upgrade 后不再覆盖它），却仍被 server.close() 计数等待——
  //   一只不回 close 帧的装死 WS（后台 iOS/半开 TCP）就能把 http-server 关停任务挂满
  //   4.5s 兜底（AUDIT 双实验实锤）。关停时对该集合主动 destroy 收尸。
  // - liveConnections：http 层活连接计数（超时归因用真值，不读 deprecated _connections）。
  const upgradeSockets = new Set<Duplex>();
  let liveConnections = 0;
  server.on("connection", (sock) => {
    liveConnections++;
    sock.on("close", () => liveConnections--);
  });

  server.on("upgrade", (req, socket, head) => {
    upgradeSockets.add(socket);
    socket.on("close", () => upgradeSockets.delete(socket));
    // 握手入口兜底：下面各分支在鉴权前后都要解析不可信输入（cookie、路径里的百分号编码），
    // 任何一处同步抛出都是 uncaughtException = 整个网关退出，而握手不需要登录。接住 → 400 + 断开。
    try {
      routeUpgrade(req, socket, head);
    } catch (err) {
      log.warn("upgrade rejected at entry", { url: redactUrlForLog(req.url ?? ""), err: err instanceof Error ? err.message : String(err) });
      try {
        if (socket.writable) socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      } catch {
        /* 对端已走 */
      }
      socket.destroy();
    }
  });
  const routeUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = req.url ?? "";
    // Live View WS —— 自带握手闸，先于 Hub 判。
    // audit#1 critical · 不走 auth.authenticate（那条有 cookie/relay 兜底）：闸在
    // live-view.ts 单点（显式 ?token= + Origin/Host 同宿主），这里只查 token 真伪。
    if (liveView.matches(url)) {
      const gate = liveViewHandshakeGate(req);
      const u = gate.ok ? auth.userByToken(gate.token) : null;
      if (!u) {
        log.warn("liveview upgrade rejected", { reason: gate.ok ? "bad_token" : gate.reason, origin: req.headers.origin ?? null });
        socket.destroy();
        return;
      }
      liveView.handleUpgrade(req, socket, head, u, gate.ok ? gate.token : "");
      return;
    }
    // 手机实时画面 WS（成员的 iPhone 插件房间）：与 Live View 同一道握手闸（显式 ?token= + Origin 与 Host 同宿主），房间与主人在 phone-view.ts 里判
    if (phoneView.matches(url)) {
      const gate = liveViewHandshakeGate(req);
      const u = gate.ok ? auth.userByToken(gate.token) : null;
      if (!u || !gate.ok) {
        log.warn("phoneview upgrade rejected", { reason: gate.ok ? "bad_token" : gate.reason, origin: req.headers.origin ?? null });
        socket.destroy();
        return;
      }
      phoneView.handleUpgrade(req, socket, head, u, gate.token);
      return;
    }
    // 同源闸（origin-gate.ts）：没有真票的握手只能靠 cookie / 门户断言认人 —— 那就必须是本源页面开的。
    // 兄弟子域的页面开得出带 cookie 的 WS，而 WS 的回包不受同源策略约束：不拦就是整条会话被读走。
    const gateUpgrade = (route: "hub" | "device"): boolean => {
      const ticket = auth.explicitTokenFromRequest(req);
      const gate = wsHandshakeGate(req, originAllow, !!ticket && !!auth.userByToken(ticket));
      if (gate.ok) return true;
      log.warn("ws upgrade rejected", { route, reason: gate.reason, origin: String(req.headers.origin ?? "").slice(0, 160), host: req.headers.host ?? null });
      if (socket.writable) socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return false;
    };
    // Hub 只在**恰好** `/ws` 这一条路径上（与 `explicitTokenFromRequest` 认 `?token=` 的路径同一个判据）：
    // 前缀匹配会把 `/ws/`、`/wsx` 也送进来，而那些路径上的 `?token=` 不作数、认人回落到 cookie。
    if (new URL(url || "/", "http://x").pathname === "/ws") {
      if (gateUpgrade("hub")) hub.handleUpgrade(req, socket, head);
      return;
    }
    // 远程协助的控制 WS：主机 token 在 Authorization（不是 cookie，不过同源闸）；带 Origin 的握手 manager 自己拒
    if (new URL(url || "/", "http://x").pathname === "/remote-assist/ws") {
      remoteAssist.handleUpgrade(req, socket, head);
      return;
    }
    // 设备 / 托管 web 预览 WS（`/preview/` 下只有这两条；其余落到最后的 destroy）
    if (deviceProxy.matches(url)) {
      // 手势通道同样靠 cookie 认人（WebView 首帧 `?token=` 引导之后也是 cookie）：过同一道闸，别的源的页面点不了受害者的模拟器
      if (!gateUpgrade("device")) return;
      const u = auth.authenticate(req);
      const pid = deviceProxy.projectIdOf(url);
      if (!u || !pid || !hub.canAccess(u, pid)) {
        socket.destroy();
        return;
      }
      if (!deviceProxy.handleUpgrade(req, socket, head)) socket.destroy();
      return;
    }
    if (webProxy.matches(url)) {
      // HMR WS 只存在于 nonce 能力路径下（vite base 含 nonce）——代理内部按 nonce 校验，
      // 免 cookie（沙箱 iframe 的 WS 请求同样不带 SameSite cookie）
      if (!webProxy.isCapabilityPath(url) || !webProxy.handleUpgrade(req, socket, head)) socket.destroy();
      return;
    }
    // 远程接入端不从这里进（3-1）：它有自己的入口（STUDIO_AGENT_LISTEN，AgentServer.listenRemote）—— Studio 的 HTTP 面拆分形态下只绑回环
    socket.destroy();
  };

  // W3（archive/UPGRADE-POOL.md）· `/internal/*` 专用 unix socket 面：pool 形态挂进租户容器后，
  // 引擎回连不再依赖 loopback（容器 IP 过不了 isLoopback）。三条纪律：
  // ① 只服务 `/internal/*` —— socket 会被挂进租户命名空间，绝不许把 /api、静态面带进去；
  // ② 准入靠 connection 事件上的显式登记（markInternalSocket），不靠「不是 TCP」这类弱判据；
  // ③ tcp 模式下是纯附加通道：listen 失败只 WARN 不拖垮 TCP 主面（local 形态四客户端缺省
  //   仍走 loopback）；**unix 模式下它是引擎回连的唯一通道** —— bind 失败必须拒绝启动
  //   （audit#1 [4]：fail-open 会给出一个貌似健康、引擎却永远连不回来的实例）。
  let internalServer: ReturnType<typeof createServer> | null = null;
  // T189 · `internal unix socket listening` 降 debug 后，路径与是否 bind 上由
  // `gateway started` 带进默认通道（rubric R3：内部 socket 路径不许丢）。
  const internalSock: { path: string; bound: boolean } | null = cfg.internalSock ? { path: cfg.internalSock, bound: false } : null;
  if (cfg.internalSock) {
    const sockPath = cfg.internalSock;
    internalServer = createServer((req, res) => {
      if (!(req.url ?? "").startsWith("/internal/")) {
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.writeHead(404);
        res.end(JSON.stringify({ code: "not_found", message: "internal socket serves /internal/* only" }));
        return;
      }
      void handler(req, res);
    });
    internalServer.on("connection", (sock) => markInternalSocket(sock));
    let internalSockBound = false;
    internalServer.on("error", (err) => {
      if (cfg.internalAskMode === "unix" && !internalSockBound) {
        // 唯一回连通道起不来 = 实例残缺；停在启动失败，好过带病上线（真机首跑事故同款教训）
        log.error("internal unix socket failed to bind in unix ask mode — refusing to start a tenant instance without its engine backchannel", {
          path: sockPath,
          err: String(err),
        });
        process.exit(1);
      }
      log.warn("internal unix socket unavailable", { path: sockPath, err: String(err) });
    });
    try {
      unlinkSync(sockPath); // 上次非正常退出的残留 socket 文件会让 listen EADDRINUSE
    } catch {
      /* 不存在即最常态 */
    }
    internalServer.listen(sockPath, () => {
      internalSockBound = true;
      if (internalSock) internalSock.bound = true;
      boot.stage("internal unix socket listening", { path: sockPath }); // 开机段的阶段行：路径并进 gateway started 的 internalSock
    });
  }

  let listening = false;
  let cliVersionReady = false;
  let firstCliVersion: CliVersionHealth | null = null;
  let gatewayStartedWritten = false;
  const writeGatewayStarted = (): void => {
    if (!listening || !cliVersionReady || gatewayStartedWritten || shuttingDown) return;
    gatewayStartedWritten = true;
    const cliVersion = cfg.engine === "mock"
      ? { status: "skipped", reason: "mock_engine", bin: null, version: null, floor: cfg.claudeMinVersion }
      : {
          status: firstCliVersion ? (firstCliVersion.version === null ? "unknown" : firstCliVersion.belowFloor ? "below_floor" : "ok") : "failed",
          bin: CLAUDE_BIN,
          version: firstCliVersion?.version ?? null,
          floor: firstCliVersion?.floor ?? cfg.claudeMinVersion,
        };
    // T72：四条健康成功载荷并入这一行。分组避免 engine/devLogin 等重名字段互相覆盖；
    // openai 仍只是布尔值，APNs key / OpenAI key 等秘密从不进入摘要。
    // 探不到 tailnet 时给 **null**，不再给 `"(tailscale not detected)"` 那个字符串（T57 ② / grade #1）：
    // 那形态是把一条"要看的东西"塞进 INFO 通道里冒充正常 —— 真正的告警在**上面那条 WARN**（err.log）。
    const configBlock = { config: startupConfigFields(cfg), claudeConfig, codexConfig, apns: push.startupState() };
    // T240 · 与上次启动的快照比 diff：24h 8 次重启整段 config 全同、只有 build.sha 变 —— 只有首启打全量，之后只打变化的叶子路径。
    // 快照形状（rubric 冻结）= config / claudeConfig / codexConfig / apns / cliVersion / build.version / internalSock / seatTmpRoot / tailnet；
    // build.sha / local / staffManager 不入快照（每次都变或每次都要看）。
    const snapshotNext: Record<string, unknown> = { ...configBlock, cliVersion, build: { version: build.version }, internalSock, seatTmpRoot, tailnet: meta.tailnetHost };
    const snapshotDiff = diffStartupSnapshot(parseStartupSnapshot(db.kvGet(STARTUP_SNAPSHOT_KV_KEY)), snapshotNext);
    try {
      db.kvSet(STARTUP_SNAPSHOT_KV_KEY, JSON.stringify(snapshotNext));
    } catch (err) {
      log.warn("startup snapshot not persisted — next boot prints the full config again", { err: err instanceof Error ? err.message : String(err) });
    }
    // T235 · Node 运行时处在已知会整进程 SIGABRT 的区间（24.19.0+ × better-sqlite3）⇒ 启动即 WARN（err.log），
    // 任何漂回受影响版本的主机在这里露头；租户机供机钉 24.18.1（relay tenant-host-userdata TENANT_NODE_VERSION）。
    const runtimeHazard = nodeRuntimeHazard();
    if (runtimeHazard) log.warn("node runtime in known-crash range — pin 24.18.1 (apt-get install --allow-downgrades nodejs=24.18.1-1nodesource1 && apt-mark hold nodejs)", { ...runtimeHazard });
    // T235 review#1 · 插件层：ObjectWrap 的钩子是头文件内联进 .node 的，换二进制不重建插件照崩 —— 看插件文件本身
    const addonHazard = betterSqliteAddonHazard();
    if (addonHazard) log.warn("better-sqlite3 addon was built against node >=24.19 headers — rebuild it on the pinned node (npm rebuild --build-from-source) and restart", { ...addonHazard });
    // T318 · 开机那一只本机接入端的 pid / sha / dirty / linkMs（`local agent spawned` 与它第一条 `agent link up` 因此是 stage）。
    // 这几格经 agent-client/boot.ts 的 AgentPlane 带过来、不经 `boot.fact()`：产出它们的是接入端面（另一个对象、另一个进程的链路），
    // 开机段够不着，账就留在那里，终局行取一次。
    const bootAgent = agentBootFacts();
    // 开机段的终局行：恒 INFO（T240 · 正文按与上次启动快照的 diff 收，全量配置在下面那条 stage）
    boot.end("GenkiAI Studio gateway started", {
      // **恒打格**（rubric R3：build.sha / cliVersion / local / staffManager，外加 T189 起 log-context / log-gaps / disconnect-digest 读的
      // `build` 子对象与 `internalSock`——"一格不丢"）。build.version / internalSock / cliVersion 同时在快照里：变了也会出现在 configDiff。
      local: `http://127.0.0.1:${cfg.port}`,
      build: buildFields,
      internalSock,
      staffManager: { seats: staff.seatCount },
      cliVersion,
      // T265 · 从前各占一行、每启重打的两条开机事实（有事时仍单独出行，见上面 unitsBootEventful / jevStartupChanged）
      units: unitsStartup,
      jev: jevStartup,
      // T270 · 本机已开机多久：刚开机就起来 ⇒ 这次启动是整机重启带起来的（与 died unclean 的 hostRebooted 对看）
      hostUptimeMs: Math.round(hostUptime() * 1000),
      ...(bootAgent ? { agent: bootAgent } : {}),
      // T240 · 首启：全量快照（含 seatTmpRoot / tailnet / 四个配置块）；之后：只打 diff（零变化 ⇒ configUnchanged:true）。
      // seatTmpRoot（T216）与 tailnet（T57）只随 diff 出现——它们的现值在上一次全量行 + 之后每条 diff 里可还原。
      ...(snapshotDiff.first ? { ...configBlock, seatTmpRoot, tailnet: meta.tailnetHost, configSnapshot: "first" } : snapshotDiff.unchanged ? { configUnchanged: true } : { configDiff: snapshotDiff.changed }),
    });
    // 终局行之后的配套 stage：非首启的全量快照在 debug 通道仍能看全（降级 ≠ 删除）
    if (!snapshotDiff.first) boot.stage("gateway started config", snapshotNext);
  };

  void cliVersionFirst.then((health) => {
    firstCliVersion = health;
    cliVersionReady = true;
    writeGatewayStarted();
  });

  // 启动顺序只此一处：HTTP 面先 listen 成功，relay 隧道才拨。隧道转进来的请求与 WS 连同 cookie / authorization / 门户身份头一律打到
  // 127.0.0.1:<port> —— 端口先被别人占住（共享控制机上一个被攻破的槽位抢了正在重启的邻居的口）时，早拨的隧道就是把邻居的用户流量送给占位者。
  // listen 失败 = 拒启：抛给 main().catch（记一行、退出码 1），隧道一次都没拨过。
  await new Promise<void>((listened, listenFailed) => {
    const onError = (err: NodeJS.ErrnoException): void => listenFailed(new Error(`HTTP listen on ${cfg.host}:${cfg.port} failed (${err.code ?? err.message}) — refusing to start; the relay tunnel dials only after listen`));
    server.once("error", onError);
    server.listen(cfg.port, cfg.host, () => {
      server.off("error", onError);
      listened();
    });
  });
  listening = true;
  relayClient?.start();
  writeGatewayStarted();
  {
    // T81 one-time-by-row reconciliation: pre-T81 anomaly rows have neither triage detail nor the
    // existing runLog note. Run after listen so a slow Dev-model review never delays availability;
    // each application rechecks status and broadcasts through Hub. Mock mode must never spawn a
    // real subscription CLI behind a deterministic test server.
    if (cfg.engine !== "mock") {
      const mainRecord = registry.list().find((record) => record.isMain);
      if (mainRecord) {
        const candidates = db.listActiveAnomalyQueueItems(mainRecord.id);
        const projectMeta = db.getProjectMeta(mainRecord.id);
        const model = projectMeta.model ?? cfg.model;
        const effort = resolveClaudeEffort(projectMeta.effort ?? cfg.effort);
        boot.stage("historical auto-discovered Bug triage started", {
          projectId: mainRecord.id,
          candidates: candidates.length,
          model,
          effort,
        });
        void triageHistoricalAnomalyBugs({
          candidates,
          projectId: mainRecord.id,
          model,
          effort,
          cwd: mainRecord.path,
          portTag: cfg.port,
          evidenceForCandidate: (candidate) => historicalAnomalyEvidenceFromTranscript(
            candidate.item,
            (turnId) => db.messagesByTurn(mainRecord.id, turnId),
          ),
          apply: (candidate, triage) => hub.applyHistoricalAnomalyTriage(mainRecord.id, candidate.item.id, triage).ok,
        }).then((summary) => {
          // T222 / T290 · 收尾行按结果求值（没真复核任何候选 ⇒ debug）；写点在 anomaly-triage.logHistoricalTriageFinished，与冒烟共用同一处
          logHistoricalTriageFinished(log, { projectId: mainRecord.id, model, effort }, summary);
        }).catch((error: unknown) => {
          log.warn("historical auto-discovered Bug triage failed", {
            projectId: mainRecord.id,
            model,
            effort,
            err: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
  }

  // T53：CLI 版本体检 —— 启动时**真的执行** `claude --version`，结果落 kv 供 Status 与排查。
  // unknown 会限次重试（2026-08-06 实况：切换账号那次重启撞上一次瞬时失败，Status 卡在
  // unchecked/unknown 直到下一次重启 —— 见 checkCliVersionPersisted 的注释）。
  // **mock 引擎一次都不跑**（回放脚本没有版本可言，跑了纯属噪音）。
  // 首发与后续重试已在 PushService 装配后启动：监听与其并行，不阻断 HTTP 或引擎起轮；
  // 唯一 gateway started 只等首发结果以带齐成功载荷，不会等待 30s unknown 重试。

  const shutdown = async (signal: "SIGTERM" | "SIGINT"): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // T292 · 内部面先关、接入端链路最后停：这一段里工作机回调打不到内部面是关停的一部分（boot.ts forwardCb 那一行落 INFO）
    noteStudioStopping();
    const startedAt = performance.now();
    // T247 / T357 · 四席都要供数：引擎席 / chat 席 / 独立 cron 席（cron 轮由 CronSeat 自己持有）/ Assistant 席（流由 StaffManager 持有，
    // 在下面的 `staff` task 里收）。每一席的账本都看不见别的席。取数在任何 shutdown task 之前 —— 下面的 task 才会去 cancel 它们。
    const workload = mergeShutdownWorkloads(sessions.shutdownWorkload(), assistant.shutdownWorkload(), cronSeat.shutdownWorkload(), staff.shutdownWorkload());
    // 2026-10-10 · 对话席 / Assistant 席要被打断的轮记下来，新进程按提问人语言代发「继续」（chat/restart-resume.ts）。同样在任何 task 之前取：
    // 停在卡上的轮连卡一起记（新进程重弹那张卡、不代发「继续」）；上一次重启重弹、还没人答的卡也再记一遍
    const openCard = asks.openSeatCard.bind(asks);
    const at = Date.now();
    const resumeTargets = [...assistant.restartResumeTargets(at, openCard), ...staff.restartResumeTargets(at, openCard)];
    noteRestartResume(db, resumeTargets, { includeReshown: true });
    orchestrator.noteRestartResume(); // 在跑的 Auto-Run 同理：新进程重排之后替点 run 的人续跑
    // 在跑的 cron 内建动作不是一轮（三席的账本都看不见它）：这里每发写一行 `cron action interrupted`、标进在途账本，清单随终局行出
    const unfinishedActions = interruptCronActions();
    const deadlineMs = shutdownDeadlineMs();
    // T224 · 归因：owner 的 Restart services 在账本里有已送达的 restart_studio 意图；否则是外部（pm2 CLI / 人手）
    const origin = shutdownOrigin(process.pid, signal);
    // **关停这一段**（span `shutdown`）：信号行起，到 `shutdown complete`（终局行，恒 INFO）。
    // 2026-09-23 · 信号行按归因求值：对上本进程 kill intent（owner 的 Restart services）⇒ stage —— 它与 1–2ms 前的 `kill intent` 行
    // 字段全同；外来 / 归因不到的信号 ⇒ event（外部杀进程必须留痕）。
    // review A9：ownIntent 取「账本命中本 pid」而非 origin === "owner_restart" —— 今天只有 restart_studio 会登记本 pid
    // （host_update 登记的是更新子步骤的 pid），两者等价；将来别的来源若登记本 pid，那也是我方意图，同样该降。
    const ownIntent = origin.intentSource !== undefined;
    const shutdownSpan = log.span("shutdown");
    shutdownSpan[ownIntent ? "stage" : "event"](`received ${signal}, shutting down gracefully...`, { signal, ...origin });
    let terminalWritten = false;
    let execution: ShutdownExecution | null = null;
    /** T318 · 本机接入端怎么退的（stopAgentPlane 的回执；deadline 先到 ⇒ 还没有，终局行不带）。 */
    let agentStop: Awaited<ReturnType<typeof stopAgentPlane>> = null;
    const complete = async (settlement: ShutdownSettlement): Promise<void> => {
      if (terminalWritten) return;
      terminalWritten = true;
      const shutdownMs = Math.max(0, Math.round(performance.now() - startedAt));
      shutdownSpan.end("shutdown complete", {
        signal,
        ...origin,
        shutdownMs,
        ...workload,
        // T357 review #88 · 受理时起进程的回执还在路上的 Assistant 流：起来了又被这次关停收掉的，这时才数得出来（起不来的不算）
        cancelledSessions: workload.cancelledSessions + staff.lateShutdownCancels(),
        unfinishedActions,
        timedOut: settlement.timedOut,
        failedTasks: settlement.failedTasks,
        pendingTasks: settlement.pendingTasks,
        // T259 · 够慢（≥1s）才带的分任务耗时；正常关停终局行形态不变
        ...shutdownTaskMsField(shutdownMs, settlement),
        // T318 · 本机接入端的 pid / code / signal / stopMs（`kill intent` SIGTERM 因此是 routine，`agent link down` / `local agent exited`
        // 是 fold:true 的终局行）。经 stopAgentPlane 的回执带到这里、不经 span 父子：那两段属于接入端面（另一个对象）。
        ...(agentStop ? { agent: agentStop } : {}),
        // T347 · 四格都只在发生时才带。前三格要信号同时打到本机接入端（pm2 的 treekill、系统关机）或落在一次对账途中，只打 Studio 的关停没有：
        //  · agentEarlyExit / lostSessions：接入端先于 stopAgentPlane 自己退了（为什么、距信号多久）与它带走的会话（接入端面的事实，boot.ts）；
        //  · lateReconcile：收到信号时已经在跑的那次对账的结果，上了锁也随进程消失（上面 reconcile）；
        //  · warn / error：关停冲刷的那条连接摘要之后写出的条数（hub.shutdown 取走过一次，这里取第二次）；都是 0 就不带。
        ...agentShutdownFacts(),
        ...(lateReconcile ? { lateReconcile } : {}),
        ...shutdownLogTailField(drainLogCounts()),
        // T113 · 超时才带的挂起归因（正常关停终局行形态不变）：**按任务归属**打——
        // connections/upgradeSockets 是 http-server 名下的计数，只在它尚未收口时打
        // （它在 pendingTasks，或挂在协调器之前所有任务都没跑）。别的任务挂死时不打
        // http-server 的数字——那会把读者引去错误的方向（grade#1 R2 CE）。
        ...(settlement.timedOut && (settlement.pendingTasks.includes("http-server") || settlement.pendingTasks.includes("pre-shutdown-coordinator"))
          ? { hang: { "http-server": { connections: liveConnections, upgradeSockets: upgradeSockets.size } } }
          : {}),
      });
      // T224 · 优雅关停终局：存活标记标 clean —— 下一次 boot 据此不报 unclean
      alive.markClean();
      await flushProcessLogs();
      process.exit(0);
    };
    // **进程级** deadline 在任何 cleanup 调用之前先武装。以后即使有人把真实依赖错误地
    // await 到 task coordinator 外面，terminal line 仍不会被它吞掉。
    const deadlineTimer = setTimeout(() => {
      void complete(execution?.snapshot(true) ?? {
        timedOut: true,
        failedTasks: [],
        pendingTasks: ["pre-shutdown-coordinator"],
        taskMs: {},
      });
    }, deadlineMs);

    // grade 真实进程反例：模拟一个被误放在 task coordinator 之前且永不 settle 的依赖。
    if (process.env["NODE_ENV"] === "test" && process.env["STUDIO_SHUTDOWN_TEST_PRE_TASK_HANG"] === "1") {
      await new Promise(() => {});
    }

    // 所有现存 cleanup（包括同步 stop/shutdown）都登记成 task；任一参与方挂死由上面的
    // 进程级 deadline 兜底。ecosystem 给 5s hard-kill，默认留 500ms 写 terminal line/退出。
    const tasks: ShutdownTask[] = [
      // T104 · 第一个跑：给每个在跑 run 落终局行（同步 console 写）。必须在 engine-sessions
      // 杀子进程**之前**——否则 loop 被打崩的 crash 收尾会与关停终局赛跑（见 logShutdown 注释）。
      { name: "auto-run", run: () => orchestrator.logShutdown() },
      { name: "hub", run: () => hub.shutdown() },
      { name: "cron", run: () => cron.stop() },
      // 独立 cron 席位的在途一次性轮：取消并等进程退出（不留孤儿 CLI 树）
      { name: "cron-seat", run: () => cronSeat.shutdown() },
      { name: "push", run: () => push.shutdown() },
      { name: "engine-sessions", run: () => sessions.shutdown() },
      { name: "chat-assistant", run: () => assistant.shutdown() },
      // 远端登录子进程（claude auth login / codex device-auth）不留孤儿。
      { name: "cli-logins", run: () => stopAllCliLogins() },
      // T109：staff 席位的 CLI 子进程与 relay 出向连接也要走优雅关停 —— 否则重启时
      // detached 席位进程树/悬挂隧道留到 hard-kill。两个 cleanup 方法本就存在。
      { name: "staff", run: () => staff.dispose() },
      { name: "member-sync", run: () => memberSync.stop() } as ShutdownTask,
      { name: "notify-sync", run: () => notifySync?.stop() } as ShutdownTask,
      ...(pushNode ? [{ name: "push-node", run: () => pushNode.stop() } as ShutdownTask] : []),
      ...(localNotify ? [{ name: "notify-local", run: () => localNotify.stop() } as ShutdownTask] : []),
      ...(codeStats ? [{ name: "code-stats", run: () => codeStats.stop() } as ShutdownTask] : []),
      { name: "mail", run: () => mailService?.stop() } as ShutdownTask,
      { name: "boot-settle", run: () => bootSettle.stop() } as ShutdownTask,
      ...(relayClient ? [{ name: "relay-client", run: () => relayClient.stop() } as ShutdownTask] : []),
      ...(hostUpdater ? [{ name: "host-updater", run: () => hostUpdater!.stop() } as ShutdownTask] : []),
      { name: "agent-updater", run: () => agentUpdater.stop() } as ShutdownTask,
      { name: "reconcile-retry", run: () => clearInterval(reconcileRetry) } as ShutdownTask,
      ...(overdueWatcher ? [{ name: "backup-overdue", run: () => overdueWatcher.stop() } as ShutdownTask] : []),
      ...(backupScheduler ? [{ name: "backup-scheduler", run: () => backupScheduler.stop() } as ShutdownTask] : []),
      ...(nodeAutoUpdate ? [{ name: "node-auto-update", run: () => nodeAutoUpdate.stop() } as ShutdownTask] : []),
      ...(volumeWatcher ? [{ name: "volume-full", run: () => volumeWatcher.stop() } as ShutdownTask] : []),
      // T259 · 停表 + 对仍开着的 down 段各落一行（账已在 kv，下一个进程接着算）
      ...(memoryLiveness ? [{ name: "memory-liveness", run: () => memoryLiveness.shutdown() } as ShutdownTask] : []),
      { name: "device-preview", run: () => devicePreview.shutdown() },
      { name: "web-preview", run: () => webPreview.shutdown() },
      // T351 · 正在进行的 Teams 参会随 Studio 结束：机器人离会、专用浏览器关掉（状态只在内存里，不跨重启）
      { name: "meetbot", run: () => meetbot.disposeAll("Studio is restarting.") },
      { name: "phone-view", run: () => phoneView.shutdown() },
      { name: "remote-assist", run: () => remoteAssist.shutdown() },
      { name: "cloak-reaper", run: () => cloakReaper.stop() },
      {
        name: "http-server",
        run: () =>
          new Promise<void>((resolve) => {
            try {
              // T330 · 连接都收完（在途请求的 finish 已记进摘要窗）再把未满的 `http path summary` 以 partial:true 冲出 —— 失败计数不随重启消失
              server.close(() => {
                flushHttpPathSummaries(Date.now(), true, true);
                resolve();
              });
              // 普通 keep-alive 归 closeAllConnections；**upgrade socket 它摸不到**
              // （Node 连接追踪不含已 upgrade 的），必须对登记集合主动 destroy——
              // hub.shutdown 已在前发过体面的 close(1001) 帧，这里收尸不回帧者。
              server.closeAllConnections();
              for (const sock of upgradeSockets) sock.destroy();
              upgradeSockets.clear();
              // W3：内部 socket 面同步收口（无 upgrade 路径，closeAllConnections 即全量；
              // 在途 /internal 长轮询与 TCP 面同语义 —— 关停即断，MCP 侧 2s×30 重试兜接）。
              // 收口不计入 http-server 的完成判据：装死的 unix 长轮询不该把关停挂满兜底。
              if (internalServer) {
                internalServer.close();
                internalServer.closeAllConnections();
                try {
                  unlinkSync(cfg.internalSock!);
                } catch {
                  /* 已被移走即目的达成 */
                }
              }
            } catch {
              flushHttpPathSummaries(Date.now(), true, true);
              resolve();
            }
          }),
      },
    ];
    if (process.env["NODE_ENV"] === "test" && process.env["STUDIO_SHUTDOWN_TEST_REJECT"] === "1") {
      tasks.push({ name: "smoke-reject", run: () => Promise.reject(new Error("expected shutdown smoke rejection")) });
    }
    // T259 冒烟缝：一个慢但会 settle 的 task（只在 NODE_ENV=test 接受，与上面两条缝同一条纪律）
    const slowTaskMs = process.env["NODE_ENV"] === "test" ? Number(process.env["STUDIO_SHUTDOWN_TEST_SLOW_TASK_MS"] ?? "") : NaN;
    if (Number.isFinite(slowTaskMs) && slowTaskMs > 0) {
      tasks.push({ name: "smoke-slow", run: () => new Promise<void>((r) => setTimeout(r, slowTaskMs)) });
    }
    execution = startShutdownTasks(tasks);
    const settlement = await execution.done;
    // 1-1 · 最后才停接入端：上面各席的收尾（取消引擎轮、收登录会话）都要经它把信号送到。进程级 deadline 仍武装着 ——
    // 它挂住也不要紧，Studio 一退接入端的 stdin 管道就断，它自己收摊（local-agent.ts 的同生共死）。
    agentStop = await stopAgentPlane().catch((err: unknown) => {
      log.warn("agent plane stop failed", { err: err instanceof Error ? err.message : String(err) });
      return null;
    });
    clearTimeout(deadlineTimer);
    await complete(settlement);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  // 进程级最后一道兜底。装在这里（启动完成之后）而不是文件头：启动期的失败仍然照旧让进程退出
  // （main().catch 那条），不会被吞成一个起不来却不死的实例。运行期任何漏网的同步抛出 / 无人接的拒绝
  // 只记一行完整错误并继续服务 —— 一个网关背着所有项目的会话，被单个请求或单个子进程事件带走的代价
  // 远大于带着一处局部坏状态继续跑；真正该修的是抛出点，日志里的栈就是线索。
  process.on("uncaughtException", (err, origin) => {
    log.error("uncaught exception — kept serving", { origin, err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  });
  process.on("unhandledRejection", (reason) => {
    log.error("unhandled rejection — kept serving", { err: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason) });
  });
}

main().catch((err) => {
  const fields = { err: err instanceof Error ? (err.stack ?? err.message) : String(err) };
  // 开机段没走到 `gateway started` ⇒ 这一行就是它的终局行（ERROR）；走到之后才抛的（main 里收尾的那几步）⇒ 开机段已收，照写一行 ERROR
  if (boot.ended) log.error("startup failed", fields);
  else boot.end("startup failed", fields, { level: "error" });
  process.exit(1);
});

/** 2026-10-10 · 母舰邮箱的基域：门户地址的主机名（`https://rsi.am` ⇒ `rsi.am`）；解析不了 ⇒ 空串（= 母舰邮箱不可用）。 */
function mailBaseDomainOf(portalUrl: string | null): string {
  if (!portalUrl) return "";
  try {
    return new URL(portalUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}
