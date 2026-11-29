/**
 * 2026-09-08 · Studio 侧的**平台语音客户端**（Ethan 拍板方案 B：签发与记账集中到主站，租户机不存网关 key）。
 *
 * 从前每台 Studio 自己拿长期网关 key 去换短期 secret、自己记一份预算；租户 Space 的机器上根本没有那把 key，
 * 通话按钮于是恒置灰。现在两端一律不带 key，都到平台（根仓记忆/语音服务）换：
 *   · **主站**走本机回环（`data/memory-service.secret`）；
 *   · **租户 Space** 经已注册的 relay 通道（relay 验过主机钥匙后自己加 `x-genkiai-relay-secret` + `x-genkiai-tenant`）——
 *     租户机既没有平台地址也没有平台秘密，更没有网关 key。
 * 通道复用记忆客户端那一条（`MemoryChannel`），不新造第二套连接。
 *
 * 身份：每个用户一枚**委托凭据**（`/tenant/voice-token`，72 小时，kv 缓存 `voice.token.<userId>`），
 * 平台按凭据决定「租户 + 用户键」（用户键按邮箱，所以同一个人在主站和任意 Space 共用同一份每日预算）。
 * 凭据每天 0 点由 `rotate()` 主动轮换一次（72 小时的有效期给足冗余：平台或 relay 短暂不可达也不会到点断服）。
 */
import { MemoryUnavailableError, credentialRejected, throttleOf, type MemoryChannel } from "../memory/client.js";
import { createLogger } from "../log.js";
import type { DictationTakeReceipt } from "@genkiai-studio/shared";

const log = createLogger("voice-platform");

export const VOICE_TOKEN_KV_PREFIX = "voice.token.";
export const voiceTokenKvKey = (userId: string): string => `${VOICE_TOKEN_KV_PREFIX}${userId}`;

/** 平台不可达时的措辞（与「记忆服务不可达」同口径：说清是平台那一跳，不是用户的错）。 */
export const VOICE_PLATFORM_DOWN_MESSAGE = "Voice calls are unavailable right now: this Studio cannot reach the platform voice service.";
/**
 * 单人口述转写那一发的等待上限。2026-09-16 起平台整发总时限 75 s（对冲 + 换发都在里面，`TRANSCRIBE_DEADLINE_MS`），
 * 这里留 20 s 富余；**必须小于** iOS → Studio 前面 Cloudflare 的 100 s —— 从前 140 s 等于把决定权交给 CF：
 * 手机那头先收到一页 5xx，再按可重试补发，撞上的却是平台已经判 unconfirmed 的同一录音。其余语音操作仍走通道缺省的 15 s。
 */
export const VOICE_TRANSCRIBE_TIMEOUT_MS = 95_000;
/** 会议 diarize 代理那一发的等待上限（2026-09-17）：平台上游 90 s < 这里 95 s < Cloudflare 100 s；经平台时会议按 5 分钟切片，一发够用。 */
export const MEETING_TRANSCRIBE_TIMEOUT_MS = 95_000;
/**
 * T351 · 签发按场的火山 key 那一发的等待上限。平台给一次签发 20 秒（根仓 `src/service/meetbot-keys.ts` 的 `MEETBOT_GRANT_DEADLINE_MS`：
 * 建 key、验 key、被拒时换一把）。这里比它长 10 秒：先到时限的必须是平台。通道缺省的 15 秒比平台短，
 * Studio 会在平台还在建的时候放弃，建好的那一把没有人拿，还占着这个 Space 的在场名额。
 */
export const MEETBOT_GRANT_TIMEOUT_MS = 30_000;
/**
 * 朗读一段合成那一发的等待上限。平台那头一发合成最多 40 秒（根仓 `src/service/volcengine-tts.ts` 的 `VOLC_TTS_TIMEOUT_MS`），
 * 这里多留 10 秒，先到时限的必须是平台；又要小于租户 relay 给一条请求的 60 秒。
 */
export const SPEECH_PLATFORM_TIMEOUT_MS = 50_000;

function autoInputDocOf(raw: Record<string, unknown>): { items: string[]; version: number } {
  const items = Array.isArray(raw["items"]) ? (raw["items"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const version = typeof raw["version"] === "number" && Number.isFinite(raw["version"]) ? (raw["version"] as number) : 0;
  return { items, version };
}

export interface VoicePlatformUser {
  id: string;
  email?: string | null;
}

/** 2026-09-13 · 按周的分钟额度（ISO 周，周一 00:00 UTC 重置）：通话与会议转写各一格；`resetsAt` = 毫秒时间戳。 */
export interface VoiceWeekSnapshot {
  callSec: number;
  callLimitSec: number;
  meetingSec: number;
  meetingLimitSec: number;
  resetsAt: number;
}

/** 记账的三条链：通话（按周分钟 + 美元）/ 口述（每日美元防爆闸）/ 会议转写（按周分钟）。朗读由平台合成时自己记，不经这里。 */
export type VoiceUsageKind = "call" | "dictation" | "meeting";

export interface VoiceChargeUsage {
  usd?: number;
  kind?: VoiceUsageKind;
  seconds?: number;
  /** Complete trio selects the durable receipt route; old platforms reject it before charging. */
  callId?: string;
  usageId?: string;
  elapsedSec?: number;
}

export interface VoiceBudgetSnapshot {
  /** 每日美元闸（2026-09-13 起只对口述生效；通话 / 会议按周分钟） */
  limitUsd: number;
  spentUsd: number;
  /** 本次记账所属那条链的额度已到（通话 = 本周通话分钟；口述 = 当日美元；会议 = 本周会议分钟） */
  exceeded: boolean;
  /** 老平台没有这一格 ⇒ 缺席 */
  week?: VoiceWeekSnapshot;
}

/** 平台侧的签发回执（transport 三件套 + 预算；`session` / `memory` 仍由本 Studio 拼）。 */
export interface VoiceGrantWire {
  clientSecret: string;
  expiresAt: number;
  model: string;
  wsUrl: string;
  budget: VoiceBudgetSnapshot;
}

/** 带 HTTP 语义的失败：`status` / `code` 直接映射成 Studio 自己的 402 / 429 / 503 / 502。 */
export class VoicePlatformError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly budget?: VoiceBudgetSnapshot,
    /** 平台（或它前面的 Cloudflare / relay）回的原始 HTTP 状态。`status` 是映射后的（不认识的一律 502），日志要看原始的这一格 */
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "VoicePlatformError";
  }
}

/** T268 · 通道这一跳不通（连接拒绝 / 超时 / relay 未连）。对外仍是 503 `voice_platform`，子类只给回执日志分类：
 *  「平台没接上」与「平台答了 5xx」「平台版本落后回 404」是三件事。 */
export class VoicePlatformUnreachableError extends VoicePlatformError {
  constructor() {
    super(503, "voice_platform", VOICE_PLATFORM_DOWN_MESSAGE);
  }
}

export interface VoicePlatformDeps {
  channel: MemoryChannel;
  kvGet: (key: string) => string | null | undefined;
  kvSet: (key: string, value: string) => void;
  kvDel: (key: string) => void;
  kvByPrefix: (prefix: string) => Array<{ key: string; value: string }>;
}

function snapshotOf(raw: unknown): VoiceBudgetSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const b = raw as Record<string, unknown>;
  if (typeof b["limitUsd"] !== "number" || typeof b["spentUsd"] !== "number") return undefined;
  const w = b["week"] as Record<string, unknown> | undefined;
  const n = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const week: VoiceWeekSnapshot | undefined =
    w && typeof w === "object" && n(w["callSec"]) && n(w["callLimitSec"]) && n(w["meetingSec"]) && n(w["meetingLimitSec"]) && n(w["resetsAt"])
      ? { callSec: w["callSec"], callLimitSec: w["callLimitSec"], meetingSec: w["meetingSec"], meetingLimitSec: w["meetingLimitSec"], resetsAt: w["resetsAt"] }
      : undefined;
  return { limitUsd: b["limitUsd"], spentUsd: b["spentUsd"], exceeded: b["exceeded"] === true, ...(week ? { week } : {}) };
}

export class VoicePlatformClient {
  /** 单飞：userId → 在途的铸凭据（并发各铸会互相作废，与记忆席位令牌同一条纪律）。 */
  private minting = new Map<string, Promise<{ token: string; expiresAt: unknown }>>();

  constructor(private readonly deps: VoicePlatformDeps) {}

  get channelKind(): "loopback" | "relay" {
    return this.deps.channel.kind;
  }

  /**
   * 平台语音面此刻可不可用 —— **一发**无凭据的 `/voice/budget` 同时回答两问：
   *  ① 这条路通不通：期望恰好 **401**（平台说「要凭据」＝ 请求真到了平台）。relay 的路径白名单比租户
   *     Studio 老一代时 `/voice/*` 会被挡成 404 —— 那时按钮必须是灰的，而不是亮着、点下去才失败
   *     （2026-09-08 Ethan 在 Space 里撞见的正是那种误导）。**只认 401**：200 是不该发生的形状
   *     （无凭据不该成功），当作探针失败而不是通过（review#1 minor）。
   *  ② 平台配没配网关 key：401 体里的 `voice` 位（老平台没有这一位 ⇒ 视为没有）。
   * 刻意**不查** `/health`：那条路会碰租户的记忆栈（栈建不起来就 503），而语音面根本不用它 ——
   * 拿 /health 当前置条件就会让记忆的故障把无关的通话一并判死（review#1 major）。
   */
  async health(): Promise<{ ok: boolean; voice: boolean; dictation: boolean; meeting: boolean; meetbot: boolean; speech: boolean; detail: string }> {
    try {
      const probe = await this.deps.channel.request("POST", "/voice/budget", {});
      if (probe.status !== 401) {
        return { ok: false, voice: false, dictation: false, meeting: false, meetbot: false, speech: false, detail: `voice route probe expected 401, got http ${probe.status}${probe.status === 200 ? " (unauthenticated success — refusing)" : `: ${String(probe.body["error"] ?? "")}`}` };
      }
      const voice = probe.body["voice"] === true;
      // 2026-09-16（audit @ a6b6d150 #2）· 口述面有自己的位：平台 401 体带 `dictation`（火山 key 或网关 key 任一在场 ⇒ true）——
      // 只配火山、不配网关 key 的平台**通话关、口述开**，从前这里见 voice=false 就把两位一起判死，火山-only 形态端到端走不通。
      // 老平台没这一位 ⇒ 沿用 voice 位（那时口述与通话本来就是同一把网关 key）。
      const dictationBit = typeof probe.body["dictation"] === "boolean" ? probe.body["dictation"] === true : voice;
      // 2026-09-17 · 第三位 `meeting`：会议 diarize 转写代理（平台有没有 OpenAI key）——与口述同一套判据：位在场才探那条路真通不通
      // （老 relay 的白名单没有 `/voice/meeting` ⇒ 404 ⇒ 这台 Studio 的会议入口按「没有本机 key」照旧报未配置，而不是点下去才失败）。
      let meeting = false;
      if (probe.body["meeting"] === true) {
        const meetingProbe = await this.deps.channel.request("POST", "/voice/meeting", {});
        meeting = meetingProbe.status === 401;
        if (!meeting) log.warn("meeting transcription route unreachable — the relay in front of this Studio is older than this build (deploy the relay, then push tenant updates)", { channel: this.deps.channel.kind, status: meetingProbe.status });
      }
      // T351 · 第四位 `meetbot`：Teams 参会按场的火山 key（平台有没有火山账号密钥）。与会议位同一套判据：位在场才探那条路真通不通
      // （老 relay 的白名单没有 `/voice/meetbot` ⇒ 404 ⇒ 没有本机 key 的 Studio 上参会入口不出现，而不是点下去才失败）。
      let meetbot = false;
      if (probe.body["meetbot"] === true) {
        const meetbotProbe = await this.deps.channel.request("POST", "/voice/meetbot", {});
        meetbot = meetbotProbe.status === 401;
        if (!meetbot) log.warn("Teams join key route unreachable — the relay in front of this Studio is older than this build (deploy the relay, then push tenant updates)", { channel: this.deps.channel.kind, status: meetbotProbe.status });
      }
      // 第五位 `speech`：Assistant 回复朗读的合成（平台有没有火山 key）。同一套判据：位在场才探那条路真通不通
      // （老 relay 的白名单没有 `/voice/speech` ⇒ 404 ⇒ 两端不画朗读键，而不是点下去才失败）。
      let speech = false;
      if (probe.body["speech"] === true) {
        const speechProbe = await this.deps.channel.request("POST", "/voice/speech", {});
        speech = speechProbe.status === 401;
        if (!speech) log.warn("read-aloud route unreachable — the relay in front of this Studio is older than this build (deploy the relay, then push tenant updates)", { channel: this.deps.channel.kind, status: speechProbe.status });
      }
      if (!voice && !dictationBit) return { ok: true, voice: false, dictation: false, meeting, meetbot, speech, detail: `platform has no voice gateway key${meeting ? "" : " (meeting transcription off too)"}` };
      // 2026-09-09（review#5 major）· **口述那条路单独探一次**：它是 2026-09-09 才进 relay 白名单的，
      // 租户 Space 的 relay 比 Studio 老一代时 `/voice/transcribe` 会被挡成 404（而 `/voice/budget` 通）——
      // 那时通话照常能打、口述必失败。同一条判据（恰好 401 = 请求真到了平台），只是换一条路径试。平台自己说没引擎就不探。
      let dictation = false;
      if (dictationBit) {
        const dictationProbe = await this.deps.channel.request("POST", "/voice/transcribe", {});
        dictation = dictationProbe.status === 401;
        if (!dictation) {
          log.warn("dictation route unreachable — the relay in front of this Studio is older than this build (deploy the relay, then push tenant updates)", { channel: this.deps.channel.kind, status: dictationProbe.status });
        }
      }
      const notes = [
        voice ? "" : " (voice calls off — platform has no gateway key)",
        dictationBit ? "" : " (dictation off — platform has no transcription engine)",
        dictationBit && !dictation ? " (dictation route blocked — relay needs redeploy)" : "",
        meeting ? "" : probe.body["meeting"] === true ? " (meeting route blocked — relay needs redeploy)" : " (meeting transcription off — platform has no OpenAI key)",
      ].join("");
      return { ok: true, voice, dictation, meeting, meetbot, speech, detail: `channel=${this.deps.channel.kind}${notes}` };
    } catch (err) {
      return { ok: false, voice: false, dictation: false, meeting: false, meetbot: false, speech: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  /** T318 · `voice delegation token minted` 一律 debug：0 点轮换由 `voice delegation tokens rotated`（计数 + expiresAt）承载，失败逐条 WARN 带 userId；
   *  缓存的凭据被平台拒了、要换新（那才是异常）由 `voice delegation token rejected`（INFO，带 userId / status）承载；首次取凭据是常态。 */
  private async mint(user: VoicePlatformUser): Promise<{ token: string; expiresAt: unknown }> {
    const inflight = this.minting.get(user.id);
    if (inflight) return inflight;
    const p = (async () => {
      const r = await this.request("POST", "/tenant/voice-token", { userId: user.id, ...(user.email ? { userEmail: user.email } : {}) });
      if (r.status !== 200 || typeof r.body["token"] !== "string") {
        const throttled = throttleOf(r);
        if (throttled) throw new VoicePlatformError(429, throttled.code, throttled.message, undefined, r.status);
        throw new VoicePlatformError(r.status === 503 ? 503 : 502, String(r.body["code"] ?? "voice_platform"), `voice token mint failed: http ${r.status} ${String(r.body["error"] ?? "")}`.trim(), undefined, r.status);
      }
      const token = r.body["token"] as string;
      const expiresAt = r.body["expiresAt"] ?? null;
      this.deps.kvSet(voiceTokenKvKey(user.id), token);
      log.debug("voice delegation token minted", { userId: user.id, channel: this.deps.channel.kind, expiresAt });
      return { token, expiresAt };
    })().finally(() => this.minting.delete(user.id));
    this.minting.set(user.id, p);
    return p;
  }

  /**
   * 带凭据的一发；凭据被拒（`credentialRejected`）⇒ 换一枚新的重试一次。
   * T318 · 换凭据这件事恰一行 INFO，打在重试有了结局之后：起因（被拒的 status）与结局（重试的 `retryStatus`，或铸 / 发失败的 `err`）同在一行，
   * 开头与收尾不分家 —— minted 落 debug 之后，这是「凭据出过事」唯一的默认通道痕迹。
   */
  private async sendWithToken(user: VoicePlatformUser, path: string, body: unknown, timeoutMs?: number): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = await this.token(user);
    const r = await this.request("POST", path, body, token, timeoutMs);
    if (!credentialRejected(r)) return r;
    const t0 = Date.now();
    const facts = { userId: user.id, status: r.status, channel: this.deps.channel.kind, path };
    try {
      const retried = await this.request("POST", path, body, await this.token(user, token), timeoutMs);
      log.info("voice delegation token rejected; retried with a new one", { ...facts, retryStatus: retried.status, ms: Date.now() - t0 });
      return retried;
    } catch (err) {
      log.info("voice delegation token rejected; retried with a new one", { ...facts, err: (err instanceof Error ? err.message : String(err)).slice(0, 200), ms: Date.now() - t0 });
      throw err;
    }
  }

  private async token(user: VoicePlatformUser, failed?: string): Promise<string> {
    const cached = this.deps.kvGet(voiceTokenKvKey(user.id));
    if (cached && cached !== failed) return cached;
    return (await this.mint(user)).token;
  }

  /** 一发到平台；通道不可达 ⇒ 503 `voice_platform`（可读，不是 500）。 */
  private async request(method: "GET" | "POST", path: string, body: unknown, auth?: string, timeoutMs?: number): Promise<{ status: number; body: Record<string, unknown> }> {
    try {
      return await this.deps.channel.request(method, path, body, auth, timeoutMs);
    } catch (err) {
      if (err instanceof MemoryUnavailableError) throw new VoicePlatformUnreachableError();
      throw err;
    }
  }

  /** 带凭据的一发；凭据被拒 ⇒ 换凭据重试一次（每天 0 点轮换、平台重启后凭据仍在，401 基本只发生在过期；
   *  403「别的租户名下」= kv 是从别的 Space 拷来的，见 `credentialRejected`）。
   *  `notFoundCode`（2026-09-17）：这条路在老平台 / 老 relay 上是 404 —— 给了就按 404 + 该 code 抛出，调用方据此回落，而不是混进 502。 */
  private async op<T extends Record<string, unknown>>(user: VoicePlatformUser, path: string, body: Record<string, unknown>, timeoutMs?: number, notFoundCode?: string): Promise<T> {
    const r = await this.sendWithToken(user, path, body, timeoutMs);
    if (r.status === 404 && notFoundCode) throw new VoicePlatformError(404, notFoundCode, String(r.body["error"] ?? `voice platform http 404`), undefined, 404);
    // 签发限流（`voice_rate_limit`）/ relay 的每租户上限：429 原样穿出（过一会儿自己就好，与 402「额度用完」、502「上游坏了」分开）。
    // 这里不重试；会议切片那条由 `withTransientRetry` 按它的慢退避（最多 3 次）重来
    const throttled = throttleOf(r);
    if (throttled) throw new VoicePlatformError(429, throttled.code, throttled.message, undefined, r.status);
    // 平台的上游失败（`voice_upstream` / `meetbot_upstream`）在线上是 424（平台 `UPSTREAM_FAILURE_STATUS`：502 会被 Cloudflare 换成错误页），
    // 老平台是 502：都落进下面「其余 ⇒ 502」，对外的状态与 code 不变。原始状态留在 `httpStatus` 给日志
    if (r.status !== 200 || r.body["ok"] !== true) {
      const code = typeof r.body["code"] === "string" ? (r.body["code"] as string) : "voice_platform";
      const message = String(r.body["error"] ?? `voice platform http ${r.status}`);
      throw new VoicePlatformError(r.status === 402 || r.status === 503 || r.status === 502 || (code.startsWith("dictation_") && (r.status === 400 || r.status === 409)) ? r.status : 502, code, message, snapshotOf(r.body["budget"]), r.status);
    }
    return r.body as T;
  }

  /**
   * T351 · Teams 参会按场的火山 key（平台 `meetbot-keys.ts`）。三个动作走同一条路 `/voice/meetbot`：
   *   `grant` 建一把（额度用完 ⇒ 402 `voice_budget`；这个 Space 在场的太多 / 建得太频繁 ⇒ 429；平台没配 ⇒ 503；老平台 / 老 relay ⇒ 404 `meetbot_unsupported`）；
   *   `beat` 续租约并报已送去识别的音频秒数（累计值），回 `exceeded`；`release` 报最后的数并交回。
   * 回执里的 `apiKey` 只交给调用方，不进日志。
   */
  async meetbotGrant(user: VoicePlatformUser): Promise<{ grantId: string; apiKey: string; beatSec: number }> {
    const out = await this.op<Record<string, unknown>>(user, "/voice/meetbot", { action: "grant" }, MEETBOT_GRANT_TIMEOUT_MS, "meetbot_unsupported");
    const grantId = typeof out["grantId"] === "string" ? (out["grantId"] as string) : "";
    const apiKey = typeof out["apiKey"] === "string" ? (out["apiKey"] as string) : "";
    if (!grantId || !apiKey) throw new VoicePlatformError(502, "voice_platform", "the platform returned no meeting key");
    const beatSec = typeof out["beatSec"] === "number" && Number.isFinite(out["beatSec"]) && (out["beatSec"] as number) > 0 ? (out["beatSec"] as number) : 60;
    return { grantId, apiKey, beatSec };
  }

  async meetbotBeat(user: VoicePlatformUser, grantId: string, seconds: number): Promise<{ exceeded: boolean }> {
    const out = await this.op<Record<string, unknown>>(user, "/voice/meetbot", { action: "beat", grantId, seconds }, undefined, "meetbot_grant_gone");
    return { exceeded: out["exceeded"] === true };
  }

  async meetbotRelease(user: VoicePlatformUser, grantId: string, seconds: number): Promise<void> {
    await this.op<Record<string, unknown>>(user, "/voice/meetbot", { action: "release", grantId, seconds }, undefined, "meetbot_grant_gone");
  }

  /**
   * Assistant 回复朗读的**一段合成**（Studio 切好的一段 → 平台 → 火山语音合成 2.0 → 整段 mp3）。
   * 额度到顶 ⇒ 402 `voice_budget`（措辞来自平台）；平台没配火山 key ⇒ 503 `no_key`；通道不通 ⇒ 503 `voice_platform`；
   * 老平台 / 老 relay 没这条路 ⇒ 404 `speech_unsupported`；合成失败 ⇒ 502。正文与音频都不进日志。
   */
  async speech(user: VoicePlatformUser, req: { text: string; voice: string; lang?: "ja" | null }): Promise<{ audio: Buffer; chars: number }> {
    const body = { text: req.text, voice: req.voice, ...(req.lang ? { lang: req.lang } : {}) };
    const out = await this.op<Record<string, unknown>>(user, "/voice/speech", body, SPEECH_PLATFORM_TIMEOUT_MS, "speech_unsupported");
    const audio = typeof out["audio"] === "string" ? Buffer.from(out["audio"] as string, "base64") : Buffer.alloc(0);
    if (audio.length === 0) throw new VoicePlatformError(502, "voice_upstream", "The platform returned no audio.", undefined, 200);
    return { audio, chars: typeof out["chars"] === "number" ? (out["chars"] as number) : req.text.length };
  }

  /** 换一枚短期 client secret（预算到顶 ⇒ 402 `voice_budget`；平台没配 key ⇒ 503 `no_key`）。 */
  async secret(user: VoicePlatformUser): Promise<VoiceGrantWire> {
    const out = await this.op<Record<string, unknown>>(user, "/voice/secret", {});
    const budget = snapshotOf(out["budget"]);
    if (typeof out["clientSecret"] !== "string" || typeof out["wsUrl"] !== "string" || !budget) {
      throw new VoicePlatformError(502, "voice_upstream", "voice platform returned an incomplete grant");
    }
    return {
      clientSecret: out["clientSecret"],
      expiresAt: typeof out["expiresAt"] === "number" ? (out["expiresAt"] as number) : 0,
      model: typeof out["model"] === "string" ? (out["model"] as string) : "",
      wsUrl: out["wsUrl"],
      budget,
    };
  }

  /**
   * 记一条用量，回记完后的快照。2026-09-13 起带链别：通话 = 美元（Studio 按 shared 单价折算）+ 本条覆盖的秒数；
   * 会议转写 = 秒数（按周分钟计）；口述 = 美元（每日闸）。老形状 `charge(user, usd)` 仍通（= 通话、无秒数）。
   */
  async charge(user: VoicePlatformUser, usage: number | VoiceChargeUsage): Promise<VoiceBudgetSnapshot> {
    const body = typeof usage === "number" ? { usd: usage } : { ...(usage.usd !== undefined ? { usd: usage.usd } : {}), ...(usage.kind ? { kind: usage.kind } : {}), ...(usage.seconds !== undefined ? { seconds: usage.seconds } : {}) };
    if (typeof usage !== "number" && [usage.callId, usage.usageId, usage.elapsedSec].some((value) => value !== undefined)) {
      if (typeof usage.callId !== "string" || !usage.callId.trim() || usage.callId.length > 512 || typeof usage.usageId !== "string" || !usage.usageId.trim() || usage.usageId.length > 200 || typeof usage.elapsedSec !== "number" || !Number.isFinite(usage.elapsedSec) || usage.elapsedSec < 0 || usage.elapsedSec > 1500 || (usage.kind !== undefined && usage.kind !== "call")) {
        throw new VoicePlatformError(400, "voice_usage_invalid", "Reliable call usage needs a complete, valid receipt identity and cumulative seconds.");
      }
      const out = await this.op<Record<string, unknown>>(user, "/voice/usage/reliable", { ...body, callId: usage.callId, usageId: usage.usageId, elapsedSec: usage.elapsedSec }, undefined, "voice_usage_unsupported");
      const receipt = out["usageReceipt"] as { callId?: unknown; usageId?: unknown } | undefined;
      const budget = snapshotOf(out["budget"]);
      if (!receipt || receipt.callId !== usage.callId || receipt.usageId !== usage.usageId || !budget) throw new VoicePlatformError(502, "voice_usage_unconfirmed", "The platform did not confirm this usage receipt. Retry the same usage ID.");
      return budget;
    }
    const out = await this.op<Record<string, unknown>>(user, "/voice/usage", body);
    return snapshotOf(out["budget"]) ?? { limitUsd: 0, spentUsd: 0, exceeded: false };
  }

  /**
   * 单人口述转写（平台 → Gemini 3.x Flash）。音频只是过路：Studio 不留、平台不落盘、日志只记字数与金额。
   * 预算到顶 ⇒ 402 `voice_budget`（与通话同一份台账、同一条措辞）；平台没配 key ⇒ 503 `no_key`。
   */
  async prepareDictation(user: VoicePlatformUser): Promise<DictationTakeReceipt> {
    const out = await this.op<Record<string, unknown>>(user, "/voice/transcribe", { action: "prepare" });
    const take = out["take"] as DictationTakeReceipt | undefined;
    if (!take || typeof take.id !== "string" || !/^[a-f0-9]{48}$/.test(take.id) || !Number.isFinite(take.expiresAt)) {
      throw new VoicePlatformError(409, "dictation_unsupported", "The platform needs an update before it can safely retry transcription. Audio was not submitted.");
    }
    return take;
  }

  async transcribe(user: VoicePlatformUser, audio: { base64: string; mime: string }, take?: { id: string; digest: string }): Promise<{ text: string; usd: number; budget: VoiceBudgetSnapshot }> {
    const body = take ? { take: { ...take, audio: audio.base64, mime: audio.mime } } : { audio: audio.base64, mime: audio.mime };
    const out = await this.op<Record<string, unknown>>(user, "/voice/transcribe", body, VOICE_TRANSCRIBE_TIMEOUT_MS);
    if (typeof out["text"] !== "string") throw new VoicePlatformError(502, "voice_upstream", "voice platform returned no transcript");
    return {
      text: out["text"],
      usd: typeof out["usd"] === "number" ? (out["usd"] as number) : 0,
      budget: snapshotOf(out["budget"]) ?? { limitUsd: 0, spentUsd: 0, exceeded: false },
    };
  }

  /**
   * 预算快照。2026-09-17 第三版 · 会议开场授权也挂在这一发上：`open:true`（客户端开场）⇒ 平台本周还开得了就随快照签一枚 `opening`（用完 ⇒ 缺席）；
   * `admit:true`（流水线转写前）⇒ 平台准入：带来的 `opening` 有效就消费放行、无效 / 没带但还开得了就补签正本放行，回 `admitted` + 正本 `opening`。
   * 老平台不认这些字段 ⇒ 都缺席（调用方当「平台没答」处理：按当前余额判）。
   */
  async budget(user: VoicePlatformUser, opts: { open?: boolean; admit?: boolean; opening?: string } = {}): Promise<VoiceBudgetSnapshot & { opening?: string; admitted?: boolean }> {
    const body: Record<string, unknown> = { ...(opts.open ? { open: true } : {}), ...(opts.admit ? { admit: true } : {}), ...(opts.opening ? { opening: opts.opening } : {}) };
    const out = await this.op<Record<string, unknown>>(user, "/voice/budget", body);
    const snap = snapshotOf(out["budget"]) ?? { limitUsd: 0, spentUsd: 0, exceeded: false };
    return {
      ...snap,
      ...(typeof out["opening"] === "string" && out["opening"] ? { opening: out["opening"] as string } : {}),
      ...(typeof out["admitted"] === "boolean" ? { admitted: out["admitted"] as boolean } : {}),
    };
  }

  /**
   * 2026-09-17 · **会议 diarize 转写代理**（一段切片 / 一片声纹探测音频 → 平台 → OpenAI `gpt-4o-transcribe-diarize`）。
   * 租户 Space 的机器上没有 OpenAI key（方案 B：key 只在平台），从前会议入口在 Space 里恒报「未配置」。回执形状与直打 OpenAI 的
   * `diarized_json` 一致，`meeting/transcribe.ts` 下游一个字不用改。额度到顶 ⇒ 402（平台判）；平台没配 key ⇒ 503 `no_key`；
   * 上游失败 ⇒ 502（措辞里带上游 HTTP 状态，`withTransientRetry` 见 429 / 5xx 会退避重试）。
   */
  async transcribeMeeting(
    user: VoicePlatformUser,
    audio: { base64: string; mime: string },
    opts: { knownSpeakers?: ReadonlyArray<{ name: string; dataUrl: string }>; probe?: boolean; opening?: string } = {},
  ): Promise<{ text: string; duration?: number; segments: Array<{ text: string; speaker: string; start: number; end: number }> }> {
    // `opening`（第三版）：平台签的开场授权，本周超过宽限时凭它照常转（平台验签、不消费）
    const body: Record<string, unknown> = { audio: audio.base64, mime: audio.mime, ...(opts.probe ? { probe: true } : {}), ...(opts.opening ? { opening: opts.opening } : {}), ...(opts.knownSpeakers?.length ? { knownSpeakers: opts.knownSpeakers.map((s) => ({ name: s.name, dataUrl: s.dataUrl })) } : {}) };
    const out = await this.op<Record<string, unknown>>(user, "/voice/meeting", body, MEETING_TRANSCRIBE_TIMEOUT_MS, "meeting_unsupported");
    const segments = Array.isArray(out["segments"]) ? (out["segments"] as Array<Record<string, unknown>>) : [];
    return {
      text: typeof out["text"] === "string" ? (out["text"] as string) : "",
      // 与直打 OpenAI 的 `DiarizedResponse` 同形：拿不到就缺席（不是 null），下游 `res.duration ?? durationSec` 照旧
      ...(typeof out["duration"] === "number" && Number.isFinite(out["duration"]) ? { duration: out["duration"] as number } : {}),
      segments: segments.map((s) => ({
        text: typeof s["text"] === "string" ? (s["text"] as string) : "",
        speaker: typeof s["speaker"] === "string" ? (s["speaker"] as string) : "?",
        start: typeof s["start"] === "number" ? (s["start"] as number) : 0,
        end: typeof s["end"] === "number" ? (s["end"] as number) : 0,
      })),
    };
  }

  /**
   * 2026-09-17 · **每用户 Auto-Input 预设列表**（跟人走：平台按邮箱同桶，主站 / 任意 Space / 任意设备同一份）。
   * 老平台 / 老 relay 没这条路 ⇒ 404 `autoinput_unsupported`（调用方回落本机 kv）。
   */
  async getAutoInput(user: VoicePlatformUser): Promise<{ items: string[]; version: number }> {
    const out = await this.op<Record<string, unknown>>(user, "/user/autoinput", { action: "get" }, undefined, "autoinput_unsupported");
    return autoInputDocOf(out);
  }

  /** 整份替换；`baseVersion` 不等于平台当前 ⇒ conflict（带当前值回来，调用方合并后再交）。 */
  async setAutoInput(user: VoicePlatformUser, items: readonly string[], baseVersion?: number): Promise<{ ok: true; items: string[]; version: number } | { ok: false; conflict: true; items: string[]; version: number }> {
    const body = { action: "set", items: [...items], ...(baseVersion !== undefined ? { baseVersion } : {}) };
    const r = await this.sendWithToken(user, "/user/autoinput", body);
    if (r.status === 409 && r.body["code"] === "autoinput_conflict") return { ok: false, conflict: true, ...autoInputDocOf(r.body) };
    if (r.status === 404) throw new VoicePlatformError(404, "autoinput_unsupported", String(r.body["error"] ?? "voice platform http 404"), undefined, 404);
    if (r.status !== 200 || r.body["ok"] !== true) {
      const code = typeof r.body["code"] === "string" ? (r.body["code"] as string) : "voice_platform";
      throw new VoicePlatformError(r.status === 400 || r.status === 503 || r.status === 502 ? r.status : 502, code, String(r.body["error"] ?? `voice platform http ${r.status}`), undefined, r.status);
    }
    return { ok: true, ...autoInputDocOf(r.body) };
  }

  /** kv 里缓存过凭据的用户（每天 0 点轮换的对象）。 */
  cachedUserIds(): string[] {
    return this.deps.kvByPrefix(VOICE_TOKEN_KV_PREFIX).map((r) => r.key.slice(VOICE_TOKEN_KV_PREFIX.length)).filter(Boolean);
  }

  /**
   * 每天 0 点的凭据轮换：给还在缓存里的用户各铸一枚新的（平台侧铸新即作废旧的）。
   * 用户查不到（已删）⇒ 直接把缓存清掉。任何一枚失败都只记 WARN：旧凭据还有最多 72 小时，通话不会当场断。
   */
  async rotate(lookup: (userId: string) => VoicePlatformUser | null): Promise<{ rotated: number; dropped: number; failed: number }> {
    let rotated = 0;
    let dropped = 0;
    let failed = 0;
    let expiresAt: unknown = null;
    for (const userId of this.cachedUserIds()) {
      const user = lookup(userId);
      if (!user) {
        this.deps.kvDel(voiceTokenKvKey(userId));
        dropped++;
        continue;
      }
      try {
        ({ expiresAt } = await this.mint(user));
        rotated++;
      } catch (err) {
        failed++;
        log.warn("voice token rotation failed", { userId, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      }
    }
    // T318 · 每枚新凭据那一行（minted）在轮换里是 debug：这一行带计数与最后一枚的 expiresAt；失败的每枚上面各有一行 WARN 带 userId
    if (rotated || dropped || failed) log.info("voice delegation tokens rotated", { rotated, dropped, failed, channel: this.deps.channel.kind, ...(rotated ? { expiresAt } : {}) });
    return { rotated, dropped, failed };
  }
}

/**
 * 每天 0 点（Studio 所在时区）的凭据轮换 —— Ethan 2026-09-08 指定的「72 小时有效、每天 0 点更新」的后半句。
 * 自重排：每次跑完按当下算下一次，跨夏令时也不会漂。定时器 `unref`，冒烟里不会拖住进程退出。
 */
export function scheduleVoiceTokenRotation(opts: {
  client: VoicePlatformClient;
  timezone: string;
  lookup: (userId: string) => VoicePlatformUser | null;
  /** 只给冒烟：把「到下一个 0 点」压成几十毫秒。 */
  delayMs?: (tz: string) => number;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const arm = (): void => {
    if (stopped) return;
    const ms = opts.delayMs ? opts.delayMs(opts.timezone) : msUntilNextMidnight(opts.timezone);
    timer = setTimeout(() => {
      void opts.client
        .rotate(opts.lookup)
        .catch((err: unknown) => log.warn("voice token rotation failed", { err: err instanceof Error ? err.message.slice(0, 200) : String(err) }))
        .finally(arm);
    }, ms);
    timer.unref?.();
  };
  arm();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** 到该时区下一个 00:00 还有多少毫秒（至少 60 s，免得刚好卡在 0 点时空转）。 */
export function msUntilNextMidnight(timezone: string, now: number = Date.now()): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(now));
  const num = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const elapsed = ((num("hour") % 24) * 60 + num("minute")) * 60_000 + num("second") * 1000;
  return Math.max(24 * 60 * 60_000 - elapsed, 60_000);
}
