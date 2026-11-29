/**
 * GenkiAI 记忆服务（pm2: genkiai-memory）—— 根仓守护进程的最小引导（T236），T237 起是**平台集中式**记忆服务。
 *
 * 2026-09-06 起外部平台接入全部退役，根仓只剩四层记忆引擎，作为 GenkiAI Studio（client/）的记忆服务存在：
 *   1. storage —— 嵌入式 SQLite 图（fragments / events / concepts，`data/graph.db`）+ LanceDB 向量 + L0 会话缓冲；
 *   2. Memory MCP server —— 127.0.0.1:9101（`/mcp` 只认本机秘密）；
 *   3. 记忆服务 API（同一端口）—— `/tenant/seat-token`（已认证通道铸席位令牌）+ `/seat/*`（令牌 → 命名空间）；
 *   4. 按租户分栈 —— 主站一栈 + 每个租户各一栈（sessions / lancedb / graph.db / 蒸馏状态各自一份；隔离 = 各自的文件，首次访问自动建）；
 *   5. 蒸馏 worker —— L0 → L1/L2/L3 按空闲 / L0 阈值 / 手动钩子逐会话跑；
 *   6. boot-notice —— 启动/重启回执投给 Studio 创作者（/internal/owner-notify）。
 *
 * 通道：主站 Studio 走本机回环 + `data/memory-service.secret`；租户 Studio 经 relay（主机钥匙验过后
 * relay 用 MEMORY_RELAY_SECRET + x-genkiai-tenant 到这里）。租户机产物不含本目录（publish-tenant-source 守卫）。
 * 监听：缺省 127.0.0.1:9101；`GENKIAI_MEMORY_LISTEN=host:port` 是通用监听覆盖（云上专用机、docker 自节点 `0.0.0.0:9101`、隔离实例换口都用它）。
 * 隔离实例（smoke:aide-memory）另加 GENKIAI_MEMORY_OFFLINE=1（离线向量/抽取）。
 * Studio 的 Restart services 流程：根 pnpm run build → client pnpm build →（记忆地址是回环时才）marker + pm2 restart genkiai-memory → 重启 Studio。
 * 现网母舰的记忆在远程专用机（EC2 genkiai-memory），这一步被跳过（client/server/src/main-project-restart.ts `resolveMemoryTarget`），记忆单独部署。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { loadConfig } from "./shared/config.js";
import { injectClaudeConfigDir } from "./shared/claude-account.js";
import { createLayerLogger } from "./shared/logger.js";
import { setAppTimezone } from "./shared/datetime.js";
import { gatewayKeyFile, resolveGatewayKey } from "./shared/gateway-key.js";
import type { IntelligenceLayer } from "./intelligence/types.js";
import { IntelligenceManager } from "./intelligence/manager.js";
import { FileSessionBuffer } from "./storage/session-buffer.js";
import { GraphDb } from "./storage/graph-db.js";
import { EmbeddingService } from "./storage/embeddings.js";
import { SqliteFragmentGraph } from "./storage/fragment-graph.js";
import { SqliteEventGraph } from "./storage/event-graph.js";
import { SqliteConceptGraph } from "./storage/concept-graph.js";
import { Distiller, type DistillExtractor } from "./storage/distiller.js";
import { RecallService } from "./storage/recall.js";
import { AnchorService } from "./storage/anchor.js";
import { MemoryMcpServer } from "./mcp/memory-server.js";
import { runBootNotice } from "./service/boot-notice.js";
import { OfflineIntelligence, offlineExtract, offlineProfileRethink } from "./service/offline-intelligence.js";
import { ProfileStore, migrateProfilesFromConcepts } from "./storage/profile-block.js";
import { SeatRegistry, MAIN_TENANT } from "./service/seat-registry.js";
import { LIVENESS_INTERVAL_MS, TenantStores, type TenantStack } from "./service/tenant-stores.js";
import { MemoryApi } from "./service/memory-api.js";
import { MemoryQuota } from "./service/memory-quota.js";
import { MemoryConcurrencyGate } from "./service/memory-gate.js";
import { seatFragmentCount } from "./service/seat-memory.js";
import { extractUserId } from "./shared/utils.js";
import { VoicePlatform } from "./service/voice-api.js";
import { MeetbotGrants, probeVolcKey, volcKeyAdmin } from "./service/meetbot-keys.js";
import { VOLC_ASR_USD_PER_HOUR_DEFAULT } from "./service/volcengine-asr.js";
import { VOLC_TTS_USD_PER_10K_CHARS_DEFAULT } from "./service/volcengine-tts.js";
import { VoiceTokenRegistry } from "./service/voice-registry.js";
import { VoiceBudgetLedger } from "./service/voice-budget.js";
import { UserPrefsStore } from "./service/user-prefs.js";
import { MeetingOpeningSigner, loadOrCreateOpeningSecret } from "./service/meeting-opening.js";

const log = createLayerLogger("main");

/** Memory MCP 的监听地址：回环 + 固定端口，Studio 与蒸馏都按这个口径找它。 */
export const MEMORY_MCP_HOST = "127.0.0.1";
export const MEMORY_MCP_PORT = 9101;

/** 主站 Studio 读的本机通道秘密（同机同用户；0600）。缺失即生成。 */
export const MEMORY_SECRET_FILE = "data/memory-service.secret";
export const SEAT_REGISTRY_FILE = "data/memory-seats.json";
/** 2026-09-08 · 平台语音面：委托凭据登记册（只存 sha256）+ 全平台共用的每日预算台账。 */
export const VOICE_REGISTRY_FILE = "data/voice-tokens.json";
export const VOICE_BUDGET_FILE = "data/voice-budget.json";
/** 2026-09-17 · 每用户偏好（Auto-Input 预设列表等；分桶键 = 语音用户键，按邮箱跨 Space 同桶）。 */
export const USER_PREFS_FILE = "data/user-prefs.json";
/** 2026-09-17 第三版 · 会议开场授权的 HMAC 密钥（首启生成、0600；env `GENKIAI_MEETING_OPENING_SECRET` 优先）。 */
export const MEETING_OPENING_SECRET_FILE = "data/meeting-opening.secret";
/** 席位记忆配额的当日计数（按租户、UTC 日；见 service/memory-quota.ts）。 */
export const MEMORY_QUOTA_FILE = "data/memory-quota.json";

function ensureLocalSecret(path: string): string {
  if (existsSync(path)) {
    const v = readFileSync(path, "utf-8").trim();
    if (v.length >= 32) return v;
  }
  mkdirSync(resolve(path, ".."), { recursive: true });
  const secret = randomBytes(32).toString("hex");
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  log.info({ path }, "memory service local secret generated");
  return secret;
}

async function main(): Promise<void> {
  log.info("GenkiAI memory service starting...");

  // unhandledRejection：大声记日志但不退出 —— 一个漏 await 的 promise 不该拖垮记忆服务。
  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    log.error({ err, stack: err.stack }, "Unhandled promise rejection (service continues)");
  });
  // uncaughtException：状态可能已坏 —— 记日志后 exit(1)，pm2 拉起。
  process.on("uncaughtException", (err) => {
    log.error({ err, stack: err.stack }, "Uncaught exception — exiting for pm2 restart");
    process.exit(1);
  });

  // ── 1. 配置 ──
  const config = loadConfig();
  setAppTimezone(config.cron?.timezone);
  const offline = process.env["GENKIAI_MEMORY_OFFLINE"] === "1";
  if (offline) {
    log.warn("GENKIAI_MEMORY_OFFLINE=1 — deterministic offline embeddings/extraction (isolated instance only; never production)");
  } else {
    // T54 · Claude 账号目录只在这里决定一次；之后每个子进程（蒸馏用的 claude CLI）经 env 继承。
    log.info(injectClaudeConfigDir(), "Claude config dir injected");
  }

  // ── 2. 智能层（蒸馏 / 向量化用的模型路由；离线实例用确定性实现）──
  const intelligence: IntelligenceLayer = offline ? new OfflineIntelligence(config.embedding.dimensions) : new IntelligenceManager(config);
  // 离线抽取经 intelligence.chat 走（与生产同一条「模型调用」缝：GENKIAI_MEMORY_OFFLINE_EXTRACT_DELAY_MS 的人工耗时在那里生效）
  const extractor: DistillExtractor | null = offline
    ? async (content) => {
        const r = await intelligence.chat({ messages: [{ role: "user", content }] });
        return JSON.parse(r.content) as ReturnType<typeof offlineExtract>;
      }
    : null;

  // ── 3. 存储层（主站栈）──
  const sessionBuffer = new FileSessionBuffer();
  await sessionBuffer.initialize();

  const graph = new GraphDb(resolve(process.cwd(), config.storage.graph.file));
  graph.open();
  const embeddings = new EmbeddingService();
  log.info("Connecting to LanceDB...");
  await embeddings.connect(config.storage.vector, config.embedding);
  embeddings.setIntelligence(intelligence);

  const fragments = new SqliteFragmentGraph(graph);
  const events = new SqliteEventGraph(graph);
  const concepts = new SqliteConceptGraph(graph);
  const recallService = new RecallService(embeddings, fragments, events, concepts, config.storage.recall);
  const anchorService = new AnchorService(concepts);
  // 2026-10-23 · 画像块（主站栈）；旧库（有 L3 概念、没画像）一次性转成首版，不丢
  const profiles = new ProfileStore(graph);
  migrateProfilesFromConcepts(graph, profiles);

  // ── 4. Memory MCP server（历史面，只认本机秘密）+ 记忆服务 API（席位令牌面）──
  const localSecret = ensureLocalSecret(resolve(process.cwd(), MEMORY_SECRET_FILE));
  const relaySecret = (process.env["MEMORY_RELAY_SECRET"] ?? config.storage.memory_service?.relay_secret ?? "").trim() || null;
  if (!relaySecret) log.warn("no MEMORY_RELAY_SECRET / storage.memory_service.relay_secret — tenant Spaces cannot reach this memory service");
  const registry = new SeatRegistry(resolve(process.cwd(), SEAT_REGISTRY_FILE));
  registry.load();

  // 2026-09-08 · 平台语音签发（Ethan 拍板方案 B）：长期网关 key **只在本进程**。主站 Studio 走本机回环、
  // 租户 Studio 经 relay，都到 `/voice/secret` 换短期 secret；预算一份，按用户键（邮箱优先）+ UTC 日记。
  const voiceRegistry = new VoiceTokenRegistry(resolve(process.cwd(), VOICE_REGISTRY_FILE));
  voiceRegistry.load();
  // 2026-10-30 自节点 · 语音 key 先认原来的两档（env GENKIAI_VOICE_GATEWAY_KEY → voice_api_key，现网就停在这里），都没有再落到
  // 共用的那一把（GENKIAI_GATEWAY_KEY → GENKIAI_GATEWAY_KEY_FILE → ai.vercel_gateway.api_key）；后者是 getter，key 文件运行中出现也能接上。
  const voiceKeyFixed = (process.env["GENKIAI_VOICE_GATEWAY_KEY"] ?? config.ai.vercel_gateway?.voice_api_key ?? "").trim() || null;
  const voiceKey: string | (() => string | null) = voiceKeyFixed ?? resolveGatewayKey(config.ai.vercel_gateway?.api_key);
  const voiceKeyNow = typeof voiceKey === "function" ? voiceKey() : voiceKey;
  const voiceKeyFile = voiceKeyNow ? null : gatewayKeyFile();
  const volcKey = (process.env["GENKIAI_VOLC_ASR_KEY"] ?? config.ai.volcengine?.asr_api_key ?? "").trim() || null;
  // 2026-09-17 · 会议 diarize 转写代理：租户机没有 OpenAI key，会议音频过路到平台、key 只在本进程（与主站 Studio 本机那把同源）
  const openaiKey = (process.env["GENKIAI_OPENAI_KEY"] ?? config.ai.openai?.api_key ?? "").trim() || null;
  const voiceBudgetEnv = Number(process.env["GENKIAI_VOICE_DAILY_BUDGET_USD"]);
  // 2026-09-13 · 三条链的上限：口述每日美元；通话 / 会议每人每周分钟（缺省 60 / 300，与 relay 档位表同值）
  const voiceLedger = new VoiceBudgetLedger(resolve(process.cwd(), VOICE_BUDGET_FILE), {
    dailyUsd: Number.isFinite(voiceBudgetEnv) && voiceBudgetEnv > 0 ? voiceBudgetEnv : config.ai.vercel_gateway?.voice_daily_budget_usd,
    callMinutesPerWeek: config.ai.vercel_gateway?.voice_weekly_call_minutes,
    meetingMinutesPerWeek: config.ai.vercel_gateway?.voice_weekly_meeting_minutes,
    // 通话签发的服务端硬闸：频率 / 并发上限 + 始终不报用量的通话到期整通记账（缺省值见 voice-budget.ts）
    issuePerHour: config.ai.vercel_gateway?.voice_issue_per_hour,
    issuePerDay: config.ai.vercel_gateway?.voice_issue_per_day,
    maxUnsettledCalls: config.ai.vercel_gateway?.voice_max_unsettled_calls,
    chargeUnsettledCalls: config.ai.vercel_gateway?.voice_charge_unsettled_calls,
    // 朗读的每日美元上限：缺省与口述同值
    speechDailyUsd: config.ai.volcengine?.tts_daily_budget_usd,
    // 2026-10-30 自节点 review#2 · 自节点无档位、无上限（docker/memory.config.json 写 true）：上面三格额度不封顶，签发频率 / 在途数照旧
    unlimited: config.ai.vercel_gateway?.unlimited === true,
  });
  if (voiceLedger.unlimited) log.info("voice quotas: unlimited (self-node)");
  // T351 · Teams 参会按场建火山 key（方案 A）：平台有火山账号密钥才提供这一面。密钥只在本进程
  const volcIamAk = (process.env["GENKIAI_VOLC_IAM_AK"] ?? config.ai.volcengine?.iam_access_key_id ?? "").trim();
  const volcIamSk = (process.env["GENKIAI_VOLC_IAM_SK"] ?? config.ai.volcengine?.iam_secret_access_key ?? "").trim();
  const meetbotGrants = volcIamAk && volcIamSk
    ? new MeetbotGrants({
        admin: volcKeyAdmin({ accessKeyId: volcIamAk, secretAccessKey: volcIamSk, ...(config.ai.volcengine?.meetbot_project?.trim() ? { project: config.ai.volcengine.meetbot_project.trim() } : {}) }),
        ledger: voiceLedger,
        probe: probeVolcKey,
      })
    : null;
  meetbotGrants?.start();
  const voice = new VoicePlatform({
    registry: voiceRegistry,
    ledger: voiceLedger,
    meetbot: meetbotGrants,
    ...(config.ai.vercel_gateway?.voice_secret_ttl_seconds !== undefined ? { secretTtlSec: config.ai.vercel_gateway.voice_secret_ttl_seconds } : {}),
    gatewayKey: voiceKey,
    ...(process.env["GENKIAI_VOICE_GATEWAY_BASE_URL"]?.trim() ? { baseUrl: process.env["GENKIAI_VOICE_GATEWAY_BASE_URL"]!.trim() } : {}),
    // 2026-09-16 · 口述主引擎换火山引擎极速版（Ethan 拍板，key 全平台一把）；网关 Gemini-lite 只做 4 s 对冲兜底
    ...(volcKey ? { asr: { volcengine: {
      apiKey: volcKey,
      ...(config.ai.volcengine?.asr_resource_id?.trim() ? { resourceId: config.ai.volcengine.asr_resource_id.trim() } : {}),
      ...(process.env["GENKIAI_VOLC_ASR_BASE_URL"]?.trim() ? { baseUrl: process.env["GENKIAI_VOLC_ASR_BASE_URL"]!.trim() } : {}),
      usdPerHour: Number.isFinite(config.ai.volcengine?.asr_usd_per_hour) ? config.ai.volcengine!.asr_usd_per_hour! : VOLC_ASR_USD_PER_HOUR_DEFAULT,
    } } } : {}),
    // Assistant 回复朗读：火山语音合成 2.0，与口述识别同一把 key（只在本进程）
    ...(volcKey ? { tts: { volcengine: {
      apiKey: volcKey,
      ...(process.env["GENKIAI_VOLC_TTS_URL"]?.trim() ? { url: process.env["GENKIAI_VOLC_TTS_URL"]!.trim() } : {}),
      usdPer10kChars: Number.isFinite(config.ai.volcengine?.tts_usd_per_10k_chars) ? config.ai.volcengine!.tts_usd_per_10k_chars! : VOLC_TTS_USD_PER_10K_CHARS_DEFAULT,
    } } } : {}),
    openaiKey,
    ...(process.env["GENKIAI_OPENAI_BASE_URL"]?.trim() ? { openaiBaseUrl: process.env["GENKIAI_OPENAI_BASE_URL"]!.trim() } : {}),
    // 2026-09-17 第三版 · 会议开场授权由平台签发（台账在这里；Studio 与客户端只搬运）
    openingSigner: new MeetingOpeningSigner((process.env["GENKIAI_MEETING_OPENING_SECRET"] ?? "").trim() || loadOrCreateOpeningSecret(resolve(process.cwd(), MEETING_OPENING_SECRET_FILE))),
  });
  if (voiceKeyFile) log.info({ file: voiceKeyFile }, `voice key will be read from ${voiceKeyFile} when it appears`);
  else if (!voiceKeyNow) log.warn("no ai.vercel_gateway.voice_api_key — voice calls are off for the main site and every Space");
  if (!openaiKey) log.warn("no ai.openai.api_key — meeting transcription is off for Studios without a local OpenAI key (every Space)");
  if (!meetbotGrants) log.warn("no ai.volcengine.iam_access_key_id / iam_secret_access_key — Teams join is off for Studios without a local Volcengine key (every Space)");
  if (!volcKey) log.warn("no ai.volcengine.asr_api_key — read aloud is off for the main site and every Space");
  log.info({ engine: volcKey ? "volcengine/bigmodel-auc-turbo" : voiceKeyNow ? "gateway/gemini" : voiceKeyFile ? "gateway/gemini (key pending)" : "none", meeting: openaiKey ? "openai/diarize" : "none" }, "dictation engine");
  // 2026-09-17 · 每用户偏好（Auto-Input 预设列表跟人走：分桶键与语音台账同一把、按邮箱跨 Space 同桶）
  const userPrefs = new UserPrefsStore(resolve(process.cwd(), USER_PREFS_FILE));
  userPrefs.load();

  const memoryMcpServer = new MemoryMcpServer({
    recallService,
    sessionBuffer,
    anchorService,
    conceptGraph: concepts,
    graph,
  });

  // 席位记忆配额：主站与每个租户各一套每日计数（同一个文件），蒸馏的输入预算由各自的 Distiller 执行
  const quota = new MemoryQuota(resolve(process.cwd(), MEMORY_QUOTA_FILE), config.storage.memory_service?.quota);
  quota.load();

  // ── 5. 蒸馏 worker（主站栈）──
  const l0ThresholdLines = config.storage.memory_service?.l0_threshold_lines ?? 0;
  const distiller = new Distiller(intelligence, sessionBuffer, fragments, events, concepts, embeddings, {
    idleMinutes: config.storage.distill.idle_minutes,
    afterMidnight: config.storage.distill.after_midnight,
    timezone: config.cron?.timezone,
    l0ThresholdLines,
  });
  if (extractor) distiller.setExtractor(extractor);
  else distiller.setAppConfig(config);
  distiller.setProfileStore(profiles);
  if (offline) distiller.setProfileRethinker(offlineProfileRethink);
  distiller.setStoreCheck(() => graph.stale(), () => graph.identity());
  // 主站栈上的一切蒸馏（席位命名空间与经 MCP 写入的历史会话）都记在 main 这个租户名下
  distiller.setBudget(quota.distillBudget(MAIN_TENANT, (key) => seatFragmentCount({ graph }, extractUserId(key))));
  // 蒸馏后该用户的长期图已变，作废冷启动锚点缓存，下次访问按新 L3 重生成。
  distiller.setOnDistilled((userIds) => {
    for (const id of userIds) anchorService.invalidate(id);
  });
  // 经 MCP 写入的会话喂给蒸馏器的空闲门：谁写谁计时，不靠别的进程报活动。
  memoryMcpServer.setActivityHook((key) => distiller.recordActivity(key));
  distiller.start();

  const mainStack: TenantStack = {
    tenant: MAIN_TENANT,
    dataDir: process.cwd(),
    sessionBuffer,
    graph,
    embeddings,
    fragments,
    events,
    concepts,
    recall: recallService,
    anchor: anchorService,
    profiles,
    distiller,
  };
  const stores = new TenantStores({ config, intelligence, main: mainStack, extractor, profileRethinker: offline ? offlineProfileRethink : null, quota });
  await stores.boot();
  // 后台活探巡检：每 LIVENESS_INTERVAL_MS 对每个栈（含建不起来的租户）做一次真实的图文件读，
  // 跨边沿落 error / info（setLiveness 里），`/health.stacks` 随之翻；告警推送由母舰 Studio 读 `/health` 后经 owner-notify 发
  // （记忆服务在云上的控制机，回环 /internal/owner-notify 到不了 Studio —— boot-notice 那条在那台机上只会 WARN）。
  stores.startWatch({ intervalMs: LIVENESS_INTERVAL_MS });
  // `/seat/*` 与 `/mcp` 工具调用共用的并发闸（按租户 + 全服务；`/mcp` 记在 main 名下）：配额管一天多少次，闸管同一刻多少个
  const gate = new MemoryConcurrencyGate(config.storage.memory_service?.concurrency);
  const api = new MemoryApi({ stores, registry, localSecret, relaySecret, l0ThresholdLines, voice, userPrefs, quota, gate });
  memoryMcpServer.setApiHandler((req, res) => api.handle(req, res));
  memoryMcpServer.setMcpGate((req) => api.mcpGate(req));
  memoryMcpServer.setConcurrencyGate(gate);
  await memoryMcpServer.start(MEMORY_MCP_PORT, MEMORY_MCP_HOST);

  // ── 6. 启动 / 重启回执 → Studio 创作者（fire-and-forget，绝不拖住启动）──
  if (!offline) void runBootNotice().catch((err) => log.warn({ err }, "boot notice failed"));

  // ── 7. 体面关停（pm2 kill_timeout 5000ms 预算内）──
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "Shutting down...");
    distiller.stop();
    quota.flush();
    await stores.shutdown();
    await intelligence.shutdownProviders?.();
    await memoryMcpServer.stop();
    graph.close();
    await embeddings.disconnect();
    log.info("GenkiAI memory service stopped");
    process.exit(0);
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  const bound = memoryMcpServer.address ?? { host: MEMORY_MCP_HOST, port: MEMORY_MCP_PORT };
  log.info({ mcp: `http://${bound.host}:${bound.port}/mcp`, api: `http://${bound.host}:${bound.port}/seat/*`, tenants: stores.list(), livenessMs: LIVENESS_INTERVAL_MS }, "GenkiAI memory service is running");
}

main().catch((err) => {
  // 双保险：logger 可能没初始化好，console.error 一定能输出
  console.error("Fatal startup error:", err);
  log.fatal({ err }, "Fatal startup error");
  process.exit(1);
});
