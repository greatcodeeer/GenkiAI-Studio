/**
 * 2026-09-08 · 平台语音签发（Ethan 拍板方案 B）：**长期网关 key 只在这一个进程里**。
 *
 * 从前每台 Studio（主站 + 每个租户 Space）各自拿 `vck_` 去换短期 secret、各自记一份预算；租户机没有 key
 * ⇒ Space 里的通话按钮恒置灰。现在改成：
 *   · 谁都不带 key —— 主站 Studio 走本机回环、租户 Studio 经 relay，都到这里换一枚 `vcst_` 短期 secret（≤ 300 s，
 *     它本来就要交到用户设备上：客户端直连网关 WebSocket，secret 在子协议字段里）；
 *   · 预算是**一份**（`VoiceBudgetLedger`，按用户键 + UTC 日）：同一个人在主站和任意 Space 共用每天 1 美元；
 *   · 身份来自委托凭据（`voice-registry.ts`，72 小时、Studio 每天 0 点轮换），请求体里的身份字段一律不看。
 *
 * key 只出现在本文件对网关那一发出站请求头里：不进回执、不进日志、不进上游错误体（错误体先抠字面值再脱敏）。
 */
import { VoiceBudgetLedger, VoiceRateLimitError, voiceBudgetWeekKey, type VoiceBudgetSnapshot, type VoiceUsage, type VoiceUsageKind, type VoiceCallUsage } from "./voice-budget.js";
import type { MeetingOpeningReason, MeetingOpeningSigner, MeetingOpeningVerdict } from "./meeting-opening.js";

/** `admitMeeting` 的回执：`admitted` = 这场放不放行；`opening` = 放行时的**正本**授权（带来的那枚或当场补签的）；`reason` 说明为什么。 */
export interface MeetingAdmission {
  admitted: boolean;
  opening: string | null;
  reason: MeetingOpeningReason | "exhausted" | "reissued" | null;
}
import type { VoiceIdentity, VoiceTokenRegistry } from "./voice-registry.js";
import { createLayerLogger } from "../shared/logger.js";
import type { MeetbotGrants } from "./meetbot-keys.js";
import { createHash } from "node:crypto";
import { DictationReplay, DictationReplayError, type DictationReplayOptions, type DictationTakeReceipt } from "./dictation-replay.js";
import { transcribeVolcFlash, volcAudioFormat, volcUsdFor, VolcAsrError, VOLC_ASR_ENGINE, VOLC_ASR_USD_PER_HOUR_DEFAULT, type VolcAsrConfig } from "./volcengine-asr.js";
import { synthesizeVolcTts, volcTtsUsdFor, VolcTtsError, VOLC_TTS_ENGINE, type VolcTtsConfig } from "./volcengine-tts.js";

const log = createLayerLogger("voice-api");

/** 网关缺省根地址（冒烟用 `GENKIAI_VOICE_GATEWAY_BASE_URL` 指到本地桩）。 */
export const VOICE_GATEWAY_BASE_URL_DEFAULT = "https://ai-gateway.vercel.sh";
/** 语音脑（展示名）与它在网关上的模型 id —— 与 `client/shared/src/voice-call.ts` 的 `VOICE_MODEL` / `VOICE_GATEWAY_MODEL` 同值。 */
export const VOICE_MODEL = "gpt-realtime-2.1";
export const VOICE_GATEWAY_MODEL = `openai/${VOICE_MODEL}`;
/**
 * 短期 secret 有效期：只够建连，建连后会话不受它约束。2026-10-04 起缺省 60 s（从前直接给网关硬上限 300 s）——
 * secret 一签出来就交到用户设备上，窗口越短，它被拿去另开会话的余地越小；设备拿到后先开麦再建连，正常几秒。
 * `ai.vercel_gateway.voice_secret_ttl_seconds` 可调（10–300）。网关若拒收这个值（400 / 422）⇒ 退回 300 s 重试一次并记住，
 * 通话不因这一格挂掉（60 s 这个值没有对着真网关打过）。
 */
export const VOICE_SECRET_TTL_S = 60;
/** 网关对 `expiresIn` 的硬上限。 */
export const VOICE_SECRET_TTL_MAX_S = 300;
const VOICE_SECRET_TTL_MIN_S = 10;
/** 网关 Realtime WebSocket 路径（`@ai-sdk/gateway` 的 baseURL `/v4/ai` + `/realtime-model`）。 */
export const VOICE_GATEWAY_WS_PATH = "/v4/ai/realtime-model";
/** 铸 secret 时带的协议头（网关按它认请求形状）。 */
export const VOICE_GATEWAY_PROTOCOL_VERSION = "0.0.1";
/** 没配 key 时的措辞（Studio 原样端给用户；落点是**主仓** config.json，租户机不需要任何 key）。 */
export const VOICE_NO_KEY_MESSAGE = "Voice call is off: the platform has no voice gateway key. Set `ai.vercel_gateway.voice_api_key` in the main repo's `config.json`.";

/**
 * 2026-09-09 · **单人口述**的转写脑（Ethan 拍板：口述换 Gemini 3.x Flash，会议那条不动）。
 *
 * 落在这里而不是 Studio，是因为它要用的就是**同一把长期网关 key** —— 全平台一处赋值
 * （`ai.vercel_gateway.voice_api_key` → `src/index.ts` → `VoicePlatformDeps.gatewayKey`；2026-10-30 自节点起没配它时
 * 由 `src/shared/gateway-key.ts` 的那一把兜底，于是 key 可以运行中才到，`gatewayKey` 收 getter），
 * 租户 Space 的机器上一个字都不存。签发、记账、转写共用这一把、共用同一份每日预算台账。
 *
 * 模型 id 是**对着网关 `/v1/models` 实打实核过的**（2026-09-09）：`google/gemini-3.x-flash`
 * 一族里 3.8 是当前最新的 Flash 档。同族里还有 `google/gemini-3.5-transcribe`（type=transcription），
 * 但网关**没有** `/v1/audio/transcriptions` 这条 OpenAI 兼容路（实打 404），转写模型够不着；
 * 而 Flash 档走 `/v1/chat/completions` 的 `type:"file"` 内容块（`file_data` 是 data URL）
 * 就能吃音频 —— `type:"input_audio"` 那种 OpenAI 形状网关直接 400。这两条都是打过才写下的，别照文档改回去。
 */
export const TRANSCRIBE_GATEWAY_MODEL = "google/gemini-3.8-flash";
/**
 * 2026-09-16 · **对冲用的备用转写模型**（Ethan：「按住说话非常慢而且有时候会报 504」）。
 * 同日实测网关：`gemini-3.8-flash` 三发 47 s / 3.8 s / 3.1 s（生产日志同日还有一发挂满 120 s），
 * `gemini-3.5-flash-lite` 三发 1.8 s / 3.4 s / 1.9 s、成本约一半、同段样本逐字一致。
 * 主模型不换（09-09 起在用、质量已验），只在它超过 `TRANSCRIBE_HEDGE_MS` 还没回时**并行**起这一路，谁先回用谁。
 */
export const TRANSCRIBE_FALLBACK_MODEL = "google/gemini-3.5-flash-lite";
/** 主模型这么久还没回 ⇒ 起备用模型并行跑（主模型正常 3–4 s 回；超过它多半是撞上了尾延迟）。 */
export const TRANSCRIBE_HEDGE_MS = 4_000;
/** 单发网关请求的上限：口述是"一句话"，30 s 还没回的那一发不会再回了，砍掉换下一发。 */
export const TRANSCRIBE_ATTEMPT_TIMEOUT_MS = 30_000;
/**
 * 一次 `/voice/transcribe` 的总时限（对冲 + 换发都在这里面）。必须**小于**链路上的两道闸：Studio 那一跳
 * `VOICE_TRANSCRIBE_TIMEOUT_MS`（95 s）与 iOS → Studio 前面 Cloudflare 的 100 s —— 从前 120 s 的等待
 * 从来到不了手机：CF 先在 100 s 断成 5xx，客户端按可重试再发一次，撞上的却是平台那边已判 unconfirmed 的同一录音。
 */
export const TRANSCRIBE_DEADLINE_MS = 75_000;
/** @deprecated 2026-09-16 起改为 `TRANSCRIBE_DEADLINE_MS`（留作旧引用）。 */
export const TRANSCRIBE_TIMEOUT_MS = TRANSCRIBE_DEADLINE_MS;
/** 转写请求的推理档：口述转写不需要想，低档省钱也省延迟。 */
export const TRANSCRIBE_REASONING_EFFORT = "low";
/** 单发音频上限（**base64 之前**的原始字节）。Studio 交来的已经是 16 kHz 单声道 ~24 kbps AAC ⇒ 约 45 分钟。 */
export const TRANSCRIBE_MAX_AUDIO_BYTES = 8 * 1024 * 1024;
/** 口述在途预留估值用的码率（两端录音 16 kHz 单声道 ~24 kbps）与时长封顶（Studio 侧 `DICTATION_MAX_MS` 同值）。 */
const DICTATION_ESTIMATE_BYTES_PER_SEC = 3000;
const DICTATION_ESTIMATE_MAX_MS = 10 * 60_000;

/** 一发转写走哪条路：火山极速版，或网关上的某个模型。 */
export type TranscribeEngine = { kind: "volc" } | { kind: "gateway"; model: string };

/** 对冲 / 换发的可调项（冒烟把时间压到毫秒级；生产用缺省）。`fallbackModel: null` = 只打主模型、不对冲。 */
export interface TranscribeOptions {
  hedgeMs?: number;
  attemptTimeoutMs?: number;
  deadlineMs?: number;
  fallbackModel?: string | null;
}
/** 空录音（全静音 / 没录到）时模型被要求吐的定值 —— 服务端据此判空，而不是去猜自然语言的"没听清"。 */
export const TRANSCRIBE_EMPTY_MARKER = "<no-speech>";
/** 转写指令。刻意只要正文：这条链的产物要么直接变成一条用户消息，要么落进输入框。 */
export const TRANSCRIBE_PROMPT = [
  "Transcribe the attached audio verbatim.",
  "Output ONLY the transcript text — no preamble, no translation, no summary, no speaker labels, no timestamps, no quotation marks around it.",
  "Keep the speaker's own language and wording. Use normal punctuation and capitalization.",
  `If the audio contains no intelligible speech, output exactly ${TRANSCRIBE_EMPTY_MARKER} and nothing else.`,
].join("\n");

/** 额度到上限（402）。措辞按链：通话 / 会议 = 本周分钟（周一 00:00 UTC 重置）；口述 = 当日美元（午夜 UTC 重置）。 */
export class VoiceBudgetError extends Error {
  constructor(
    readonly budget: VoiceBudgetSnapshot,
    readonly kind: VoiceUsageKind = "call",
  ) {
    super(voiceBudgetMessage(budget, kind));
    this.name = "VoiceBudgetError";
  }
}

const minutesOf = (sec: number): number => Math.round(sec / 60);

export function voiceBudgetMessage(budget: VoiceBudgetSnapshot, kind: VoiceUsageKind): string {
  if (kind === "speech") {
    const used = budget.speechUsd ?? 0;
    const limit = budget.speechLimitUsd ?? budget.limitUsd;
    // 还没用完、但剩下的被正在合成的几段占住：过一会儿就能再念
    if (used < limit) return `The rest of today's read-aloud budget is held by replies being read right now ($${used.toFixed(2)} of $${limit.toFixed(2)} used). Try again in a moment.`;
    return `Today's read-aloud budget is used up ($${used.toFixed(2)} of $${limit.toFixed(2)}). It resets at midnight UTC.`;
  }
  // 2026-10-08 · 还没用完、但剩下的被在途口述预留占住（已过闸、还没转完的那几段）：不是「用完了」，等它们转完就能再说
  if (kind === "dictation" && budget.dictationUsd < budget.limitUsd && (budget.dictationHeldUsd ?? 0) > 0) return `The rest of today's dictation budget is held for recordings still being transcribed ($${budget.dictationUsd.toFixed(2)} of $${budget.limitUsd.toFixed(2)} used, $${(budget.dictationHeldUsd ?? 0).toFixed(2)} held). Try again when they finish.`;
  if (kind === "dictation") return `Today's dictation budget is used up ($${budget.dictationUsd.toFixed(2)} of $${budget.limitUsd.toFixed(2)}). It resets at midnight UTC.`;
  const w = budget.week;
  // 2026-09-17 · 会议这条的口吻是「用完了、下周再开」，不是报错（Ethan：「402 文案要友好」）
  if (kind === "meeting") return `This week's meeting minutes are all used (${minutesOf(w.meetingSec)} of ${minutesOf(w.meetingLimitSec)} min). New meetings open again on Monday 00:00 UTC — recordings you already made are kept and can be processed then.`;
  // 2026-10-04 · 还没用完、但剩下的被在途预留占住（已签发、还没有回执的通话各占一整通）：不是「用完了」，过一会儿就能再打
  if (w.callSec < w.callLimitSec && (w.reservedSec ?? 0) > 0) return `The rest of this week's call time is held for calls that have not reported back yet (${minutesOf(w.callSec)} of ${minutesOf(w.callLimitSec)} min used, ${minutesOf(w.reservedSec ?? 0)} min held). Try again when they end.`;
  return `This week's call time is used up (${minutesOf(w.callSec)} of ${minutesOf(w.callLimitSec)} min). It resets Monday 00:00 UTC.`;
}
/** 朗读：平台没配火山 key 时的措辞（Studio 原样端给用户）。 */
export const SPEECH_NO_KEY_MESSAGE = "Read aloud is off: the platform has no Volcengine key. Set `ai.volcengine.asr_api_key` in the main repo's `config.json`.";

/** 一段朗读的回执：整段 mp3（base64）+ 字数 + 记账后的朗读快照。 */
export interface VoiceSpeechWire {
  audio: string;
  mime: "audio/mpeg";
  chars: number;
  budget: VoiceBudgetSnapshot;
}

/** 平台没配网关 key（503）。会议转写那条没配 OpenAI key 也走这一类（措辞另给）。 */
export class VoiceNoKeyError extends Error {
  constructor(message: string = VOICE_NO_KEY_MESSAGE) {
    super(message);
    this.name = "VoiceNoKeyError";
  }
}

// ─── 会议转写代理（2026-09-17）────────────────────────────────────────────────
//
// Ethan 在 Space 里点会议录音撞见「Speech-to-text is not configured (no OpenAI key)」：会议链（`gpt-4o-transcribe-diarize`）从前
// 只在 Studio 侧拿本机 `openaiKey` 直打 OpenAI，而租户机按方案 B 不存任何 key ⇒ Space 的会议永远起不来。现在与口述同一条路：
// 音频过路到平台，OpenAI key 只在本进程；Studio 侧的切片 / 声纹后置匹配 / 记账都不动，只是「那一发请求」换成打这里。
// 探测请求（声纹认人：一小段音频 + ≤4 候选）也走同一条路（`probe: true`），不过额度闸（额度只在会议正式转写那一发上判）。
export const MEETING_DIARIZE_MODEL = "gpt-4o-transcribe-diarize";
export const MEETING_OPENAI_BASE_URL_DEFAULT = "https://api.openai.com";
/** 单发音频上限（base64 之前的原始字节）。Studio 经平台时按 5 分钟切片（~24 kbps ⇒ 不到 1 MB），探测片更小；12 MB 只是防呆。 */
export const MEETING_MAX_AUDIO_BYTES = 12 * 1024 * 1024;
/** 一发 diarize 的上游等待上限：必须小于 Studio 那一跳（95 s）与 Cloudflare 的 100 s。 */
export const MEETING_UPSTREAM_TIMEOUT_MS = 90_000;
/** 一发探测最多带几个候选声纹（OpenAI 那条 4 人上限，Studio 的 voiceprint-match 也按它分批）。 */
export const MEETING_MAX_KNOWN_SPEAKERS = 4;
export const MEETING_NO_KEY_MESSAGE = "Meeting transcription is off: the platform has no OpenAI key. Set `ai.openai.api_key` in the main repo's `config.json`.";
/**
 * 2026-09-17（Ethan 拍板）· 本周会议分钟**只闸开场**：开了场的会议照常处理到底，哪怕把本周额度用成负数（剩 25 分钟开 50 分钟 ⇒ −25）。
 * 开场闸在 Studio 侧（两端录音器 + 流水线转写前核对）；这里只是兜底——一场会议最长 90 分钟（+60 s 宽限），所以本周分钟已经**超出上限
 * 一整场以上**的请求不可能来自一场合法开场的会议（Studio 太老 / 绕过了闸），才 402。恰到上限、或超出不足一场的都放行：
 * 否则一场合法开场的会议会在中途某段被拒——而记账在 Studio 侧整场转完才记一笔，中途拒掉等于让人白录。
 */
export const MEETING_OVERDRAFT_GRACE_SEC = 90 * 60 + 60;

/** 会议链的 402 判据：本周会议分钟超出上限一整场以上（见 `MEETING_OVERDRAFT_GRACE_SEC`）。没有 week 一格 / 额度不封顶（自节点）⇒ 不拦。 */
export function meetingOverdrawn(budget: VoiceBudgetSnapshot): boolean {
  const w = budget.week;
  return !budget.unlimited && !!w && w.meetingSec >= w.meetingLimitSec + MEETING_OVERDRAFT_GRACE_SEC;
}

export interface MeetingKnownSpeaker {
  name: string;
  /** `data:audio/…;base64,…` —— OpenAI 要的就是 data URL */
  dataUrl: string;
}

/** OpenAI `diarized_json` 的回执（原样转给 Studio，Studio 侧的 `toSegments` / `mergeDiarizedSegments` 不用认识第二种形状）。 */
export interface MeetingDiarizeWire {
  text: string;
  duration: number | null;
  segments: Array<{ text: string; speaker: string; start: number; end: number }>;
}
/**
 * 上游网关拒绝 / 不可达（502）。
 * `retrySafe`（2026-09-16）：这一发**没有拿到可用结果**——网络错误 / 超时砍掉 / 网关非 2xx ——
 * 同一段录音可以再交一次（口述台账按次数封顶，见 `dictation-replay.ts`）；
 * 反之 2xx 到手却不可用（空文 / 截断 / 拒答 / 超大）已经计了费、结果又没法用，仍按 unconfirmed 收口。
 */
export class VoiceUpstreamError extends Error {
  constructor(message: string, readonly retrySafe: boolean = false) {
    super(message);
    this.name = "VoiceUpstreamError";
  }
}

/** 出站文本里的凭据字面值一律抹掉（网关 key `vck_`、短期 secret `vcst_`、平台委托凭据 `vgt_`）。 */
export function redactVoiceSecrets(text: string): string {
  return text.replace(/\b(vck|vcst|vgt)_[A-Za-z0-9_-]{6,}/g, (m) => `${m.slice(0, m.indexOf("_") + 1)}[redacted]`);
}

/** 一发口述转写的回执（文本 + 这一发实际花掉的钱 + 记账后的当日快照）。 */
export interface VoiceTranscriptWire {
  text: string;
  usd: number;
  budget: VoiceBudgetSnapshot;
  model: string;
}

export interface VoiceGrantWire {
  clientSecret: string;
  expiresAt: number;
  model: string;
  wsUrl: string;
  budget: VoiceBudgetSnapshot;
}

export interface VoicePlatformDeps {
  registry: VoiceTokenRegistry;
  ledger: VoiceBudgetLedger;
  /** 长期网关 key（`vck_…`）；null = 本平台没配 ⇒ 任何 Studio 的通话都签不出来。
   *  2026-10-30 自节点 · 也收 getter：key 文件运行中才出现 / 被换时，每次用到都现取（见 `gwKey()`）。 */
  gatewayKey: string | null | (() => string | null);
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  dictationReplay?: DictationReplayOptions;
  transcribe?: TranscribeOptions;
  /**
   * 2026-09-16 · 口述主引擎：火山引擎大模型录音文件识别极速版（Ethan 拍板；key 全平台一把，`ai.volcengine.asr_api_key`）。
   * 配了它 ⇒ 计划 = [火山, Gemini-lite 对冲, 火山]；没配 ⇒ 沿用网关 Gemini 计划。两者都没配 ⇒ 口述 503（no_key）。
   */
  asr?: { volcengine?: VolcAsrConfig };
  /**
   * 2026-09-17 · 会议转写代理用的 OpenAI key（`ai.openai.api_key`；与主站 Studio 本机那把同源）。null = 本平台不代理会议转写
   * ⇒ 401 体的 `meeting` 位为 false，没有本机 key 的 Studio（租户 Space）会议入口明确报未配置。
   */
  openaiKey?: string | null;
  /** 冒烟把 OpenAI 根地址指到本地桩。 */
  openaiBaseUrl?: string;
  /**
   * 2026-09-17 第三版 · 会议开场授权的签发器（`meeting-opening.ts`）。null / 缺席 = 不签（`openMeeting` 恒 null、验签恒无效 ⇒
   * Studio 只按当前余额闸、平台只按兜底闸——即老行为）。
   */
  openingSigner?: MeetingOpeningSigner | null;
  /** T351 · Teams 参会按场签发火山 key（`meetbot-keys.ts`）。null / 缺席 = 本平台没配火山账号密钥 ⇒ 401 体的 `meetbot` 位为 false。 */
  meetbot?: MeetbotGrants | null;
  /** Assistant 回复朗读的合成（火山语音合成 2.0，key 与口述识别同一把）。缺席 ⇒ `/voice/speech` 503 `no_key`，401 体的 `speech` 位为 false。 */
  tts?: { volcengine?: VolcTtsConfig };
  /** 短期 secret 的有效期（秒，夹在 10–300）；缺省 `VOICE_SECRET_TTL_S`。 */
  secretTtlSec?: number;
  /** 时钟（冒烟拨表）；缺省 Date.now。 */
  now?: () => number;
}

/** 网关 Realtime WebSocket 地址（http(s) 根 → ws(s)；模型 id 走 query）。 */
export function voiceGatewayWsUrl(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, "").replace(/^http/, "ws");
  return `${root}${VOICE_GATEWAY_WS_PATH}?ai-model-id=${encodeURIComponent(VOICE_GATEWAY_MODEL)}`;
}

export class VoicePlatform {
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;
  private readonly dictationReplay: DictationReplay<VoiceTranscriptWire>;
  private secretTtlSec: number;
  /** 限流拒绝的日志去重：`userKey\0limit` → 那一次的 `resetsAt`。同一个窗口里再被拒不再记（防被拒的人把日志刷满）。 */
  private readonly rateLimitLogged = new Map<string, number>();

  constructor(private readonly deps: VoicePlatformDeps) {
    this.baseUrl = (deps.baseUrl ?? VOICE_GATEWAY_BASE_URL_DEFAULT).replace(/\/+$/, "");
    this.doFetch = deps.fetchImpl ?? fetch;
    this.dictationReplay = new DictationReplay(deps.dictationReplay);
    const ttl = deps.secretTtlSec;
    this.secretTtlSec = ttl !== undefined && Number.isFinite(ttl) ? Math.min(VOICE_SECRET_TTL_MAX_S, Math.max(VOICE_SECRET_TTL_MIN_S, Math.round(ttl))) : VOICE_SECRET_TTL_S;
    // 到期仍没有回执的预留：台账只回报、日志在这里记（一枚预留只到期一次 ⇒ 一通电话最多一行）
    deps.ledger.onHoldExpired = (e) =>
      log.warn(
        { tenant: e.tenant, hold: e.hold, issuedAt: new Date(e.issuedAt).toISOString(), chargedSec: e.chargedSec, callSec: e.callSec, callLimitSec: e.callLimitSec },
        e.chargedSec > 0 ? "voice call never reported usage — reservation charged in full" : "voice call never reported usage — reservation released without charge (voice_charge_unsettled_calls is off)",
      );
  }

  /** 2026-10-30 自节点 · 网关 key 的唯一读口（deps 可能是字符串也可能是 getter）。 */
  private gwKey(): string | null {
    const k = this.deps.gatewayKey;
    return typeof k === "function" ? k() : k;
  }

  get configured(): boolean {
    return !!this.gwKey();
  }

  mintToken(id: VoiceIdentity): { token: string; expiresAt: number; userKey: string } {
    const out = this.deps.registry.mint(id);
    return { ...out, userKey: id.userKey };
  }

  resolveToken(token: string): (VoiceIdentity & { expiresAt: number }) | null {
    return this.deps.registry.resolve(token);
  }

  snapshot(userKey: string, kind: VoiceUsageKind = "call"): VoiceBudgetSnapshot {
    return this.deps.ledger.snapshot(userKey, kind);
  }

  charge(userKey: string, usage: number | VoiceUsage): VoiceBudgetSnapshot {
    return this.deps.ledger.charge(userKey, usage);
  }

  chargeCallUsage(id: VoiceIdentity, usage: VoiceCallUsage): VoiceBudgetSnapshot {
    return this.deps.ledger.chargeCallUsage(id, usage);
  }

  private get clock(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * 2026-09-17 第三版 · **签一枚会议开场授权**：本周还开得了（`meetingSec < meetingLimitSec`，与 Studio shared `canStartMeeting` 同一把闸）才签；
   * 用完 / 没配签发器 ⇒ null。客户端拿到它只搬运（随 `meeting.submit` 交回 Studio），Studio 转写前经 `verifyMeetingOpening(consume)` 才放行。
   */
  openMeeting(id: VoiceIdentity): string | null {
    const signer = this.deps.openingSigner;
    if (!signer) return null;
    const w = this.deps.ledger.week(id.userKey);
    // 2026-10-30 自节点 review#2 · 额度不封顶 ⇒ 总签得出（不靠占位上限够大）
    if (!this.deps.ledger.unlimited && w.meetingSec >= w.meetingLimitSec) return null;
    return signer.issue(id.userKey, voiceBudgetWeekKey(this.clock));
  }

  /** 验签：绑同一个台账用户键 + 本周；`consume` 见 `MeetingOpeningSigner.verify`。没配签发器 ⇒ 一律无效。 */
  verifyMeetingOpening(id: VoiceIdentity, token: unknown, opts: { consume?: boolean } = {}): MeetingOpeningVerdict {
    const signer = this.deps.openingSigner;
    if (!signer) return { ok: false, reason: "malformed" };
    return signer.verify(token, id.userKey, voiceBudgetWeekKey(this.clock), opts);
  }

  /**
   * **准入**（Studio 转写前那一次，audit @ c650d1d3 第三轮 F2''）：带来的授权有效 ⇒ 消费并放行（哪怕本周此刻已用完——这场是有余额时开的）；
   * 无效 / 没带（开场查询超时照常开场、老客户端）但**本周还开得了** ⇒ 当场补签一枚正本（已消费）放行——随后每一段 `/voice/meeting` 都带着它，
   * 转写中途同一人另几场并发记完超过宽限也不会被兜底闸拒段；都不行 ⇒ 不放行（Studio 按「暂停」口吻停下）。没配签发器 ⇒ null（Studio 按当前余额判）。
   */
  admitMeeting(id: VoiceIdentity, token: unknown): MeetingAdmission | null {
    const signer = this.deps.openingSigner;
    if (!signer) return null;
    const weekKey = voiceBudgetWeekKey(this.clock);
    let reason: MeetingOpeningReason | null = null;
    if (token !== undefined && token !== null) {
      const v = signer.verify(token, id.userKey, weekKey, { consume: true });
      if (v.ok) return { admitted: true, opening: token as string, reason: null };
      reason = v.reason;
    }
    const w = this.deps.ledger.week(id.userKey);
    if (this.deps.ledger.unlimited || w.meetingSec < w.meetingLimitSec) {
      const fresh = signer.issue(id.userKey, weekKey);
      signer.verify(fresh, id.userKey, weekKey, { consume: true });
      return { admitted: true, opening: fresh, reason: "reissued" };
    }
    return { admitted: false, opening: null, reason: reason ?? "exhausted" };
  }

  /**
   * 换一枚短期 client secret（`POST /v1/realtime/client-secrets`，与 `@ai-sdk/gateway` 的 `getToken` 同一请求形状）。
   * 预算已到上限 ⇒ 先抛 `VoiceBudgetError`（**根本不打网关**）。
   *
   * 2026-10-04 · 签发即预留（见 `voice-budget.ts` 头注）：打网关之前先过签发限流 / 在途通话数（⇒ `VoiceRateLimitError`，429）
   * 并预留一整通（「已用 + 在途预留」到顶 ⇒ 同一个 402）；网关没签出来 ⇒ 撤掉预留。回执里的 `budget` 仍是签发前的快照。
   */
  async issueSecret(id: VoiceIdentity): Promise<VoiceGrantWire> {
    const key = this.gwKey();
    if (!key) throw new VoiceNoKeyError();
    // 2026-09-13 · 通话按本周分钟判（每人每周 60 分钟）；美元照记不封顶通话
    const budget = this.deps.ledger.snapshot(id.userKey, "call");
    if (budget.exceeded) throw new VoiceBudgetError(budget, "call");
    let hold: string | null;
    try {
      hold = this.deps.ledger.reserveCall(id);
    } catch (err) {
      if (err instanceof VoiceRateLimitError) this.noteRateLimited(id, err);
      throw err;
    }
    if (!hold) throw new VoiceBudgetError(budget, "call");
    try {
      const grant = await this.requestSecret(key);
      log.info({ tenant: id.tenant, model: VOICE_MODEL, expiresAt: grant.expiresAt, hold: hold.slice(0, 8), spentUsd: Number(budget.spentUsd.toFixed(4)), limitUsd: budget.limitUsd }, "voice client secret issued");
      return { ...grant, model: VOICE_MODEL, wsUrl: voiceGatewayWsUrl(this.baseUrl), budget };
    } catch (err) {
      this.deps.ledger.releaseCall(hold);
      throw err;
    }
  }

  /** 同一个人同一条限流在同一个窗口里只记一行。 */
  private noteRateLimited(id: VoiceIdentity, err: VoiceRateLimitError): void {
    const now = this.clock;
    const tag = `${id.userKey}\0${err.limit}`;
    if ((this.rateLimitLogged.get(tag) ?? 0) > now) return;
    if (this.rateLimitLogged.size >= 1000) for (const [k, until] of this.rateLimitLogged) if (until <= now) this.rateLimitLogged.delete(k);
    this.rateLimitLogged.set(tag, err.resetsAt);
    log.warn({ tenant: id.tenant, limit: err.limit, used: err.used, max: err.max, resetsAt: new Date(err.resetsAt).toISOString() }, err.limit === "dictation_inflight" ? "dictation rate limited: too many in flight (further refusals in this window are not logged)" : "voice secret issuance rate limited (further refusals in this window are not logged)");
  }

  /** 向网关要 secret 的那一发。缩短过的 `expiresIn` 被网关按请求形状拒（400 / 422）⇒ 退回硬上限再试一次，此后一直用硬上限。 */
  private async requestSecret(key: string): Promise<{ clientSecret: string; expiresAt: number }> {
    const post = async (ttl: number): Promise<{ res: Response; text: string }> => {
      let res: Response;
      try {
        res = await this.doFetch(`${this.baseUrl}/v1/realtime/client-secrets`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            "ai-gateway-protocol-version": VOICE_GATEWAY_PROTOCOL_VERSION,
            "ai-gateway-auth-method": "api-key",
          },
          body: JSON.stringify({ model: VOICE_GATEWAY_MODEL, expiresIn: ttl }),
        });
      } catch (err) {
        throw new VoiceUpstreamError(`voice gateway unreachable: ${redactVoiceSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160)}`);
      }
      return { res, text: await res.text() };
    };
    let ttl = this.secretTtlSec;
    let { res, text } = await post(ttl);
    if ((res.status === 400 || res.status === 422) && ttl < VOICE_SECRET_TTL_MAX_S) {
      log.warn({ status: res.status, expiresIn: ttl, fallback: VOICE_SECRET_TTL_MAX_S }, "voice gateway refused the shortened secret lifetime — falling back to the gateway maximum");
      ttl = this.secretTtlSec = VOICE_SECRET_TTL_MAX_S;
      ({ res, text } = await post(ttl));
    }
    // 上游错误体**不原样带回**：某些代理会把请求头回显进错误体，key 会顺着 error.message 进日志 / 502 响应。
    if (!res.ok) throw new VoiceUpstreamError(`voice gateway client-secrets http ${res.status}: ${redactVoiceSecrets(text.split(key).join("[redacted]")).slice(0, 160)}`);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new VoiceUpstreamError("voice gateway client-secrets: response is not JSON");
    }
    const clientSecret = typeof parsed["token"] === "string" ? (parsed["token"] as string) : "";
    if (!clientSecret) throw new VoiceUpstreamError("voice gateway client-secrets: no client secret in response");
    return { clientSecret, expiresAt: typeof parsed["expiresAt"] === "number" ? (parsed["expiresAt"] as number) : Math.floor(Date.now() / 1000) + ttl };
  }

  /**
   * **单人口述转写**（`POST /v1/chat/completions`，Gemini 3.x Flash 吃 `type:"file"` 的音频 data URL）。
   *
   * 与 `issueSecret` 同一把 key、同一份台账：预算已到上限 ⇒ 先抛 `VoiceBudgetError`（**根本不打网关**），
   * 成功后按网关回执里的 `usage.cost`（美元）如实记一笔 —— 不自己按 token 折算，省得单价一变账就飘。
   * 网关没给 cost（老版本 / 某些 provider）⇒ 记 0 并 WARN：宁可漏记一发，也不要凭猜扣人预算。
   */
  prepareDictation(id: VoiceIdentity): DictationTakeReceipt {
    // A5b-2 · 回执占的是全平台共用的格子：口述面没引擎、或这个人今天的口述额度已到顶，签了也转不了 —— 当场回 503 / 402，不签
    if (!this.dictationConfigured) throw new VoiceNoKeyError();
    const budget = this.deps.ledger.snapshot(id.userKey, "dictation");
    if (budget.exceeded) throw new VoiceBudgetError(budget, "dictation");
    // 2026-10-08 · R8-CQ-1：剩下的额度已被在途口述预留占满 ⇒ 同样不签（在途数上限不在这里判：签回执不花钱，真正交音频时再判）
    if (this.deps.ledger.dictationBlocked(id.userKey)) throw new VoiceBudgetError(budget, "dictation");
    return this.dictationReplay.prepare(id);
  }

  async transcribe(id: VoiceIdentity, audio: { base64: string; mime: string }, take?: { id: string; digest: string }): Promise<VoiceTranscriptWire> {
    if (take) {
      if (!/^[a-f0-9]{48}$/.test(take.id) || !/^[a-f0-9]{64}$/.test(take.digest)) {
        throw new DictationReplayError(400, "dictation_invalid", "The recording retry receipt is invalid. Audio was not submitted.");
      }
      // Bind both Studio's original-file digest and the actual audio handed to the
      // gateway. A caller cannot reuse a claimed digest with different encoded bytes.
      const fingerprint = createHash("sha256").update(take.digest).update("\0").update(audio.mime)
        .update("\0").update(Buffer.from(audio.base64, "base64")).digest("hex");
      return this.dictationReplay.run(id, take.id, fingerprint, () => this.transcribeFresh(id, audio));
    }
    return this.transcribeFresh(id, audio); // Legacy clients retain their existing contract.
  }

  /**
   * 口述面配没配引擎（火山或网关任一即可）。2026-09-16（audit @ a6b6d150 #2）起它随 401 体的 `dictation` 位下发给 Studio 的能力探针
   * （`memory-api.ts`），与签发面的 `voice` 位（= `configured`，只看网关 key）分开——只配火山的平台通话关、口述开。
   */
  get dictationConfigured(): boolean {
    return !!this.deps.asr?.volcengine?.apiKey || !!this.gwKey();
  }

  /** 会议转写代理配没配 OpenAI key（随 401 体的 `meeting` 位下发给 Studio 的能力探针）。 */
  get meetingConfigured(): boolean {
    return !!this.deps.openaiKey;
  }

  /** T351 · Teams 参会按场签发的那一面（没配 ⇒ null）。 */
  get meetbot(): MeetbotGrants | null {
    return this.deps.meetbot ?? null;
  }

  get meetbotConfigured(): boolean {
    return !!this.deps.meetbot;
  }

  /** 朗读配没配火山 key（随 401 体的 `speech` 位下发给 Studio）。 */
  get speechConfigured(): boolean {
    return !!this.deps.tts?.volcengine?.apiKey;
  }

  /**
   * **一段朗读的合成**（Studio 切好的一段，≤ 1000 字 → 火山语音合成 2.0 → 整段 mp3）。
   * 每日美元闸（kind `speech`）：已到上限 ⇒ `VoiceBudgetError`（**根本不打火山**）；过闸即按字数占一枚在途预留，收口释放；
   * 成功后按字数 × 配置单价如实记一笔。失败不记账。key 只在出站头里。
   */
  async speech(id: VoiceIdentity, req: { text: string; voice: string; lang?: "ja" | null }): Promise<VoiceSpeechWire> {
    const cfg = this.deps.tts?.volcengine;
    if (!cfg?.apiKey) throw new VoiceNoKeyError(SPEECH_NO_KEY_MESSAGE);
    const text = req.text.trim();
    const chars = text.length;
    const usd = volcTtsUsdFor(chars, cfg.usdPer10kChars);
    const budget = this.deps.ledger.snapshot(id.userKey, "speech");
    if (budget.exceeded) throw new VoiceBudgetError(budget, "speech");
    const hold = this.deps.ledger.reserveSpeech(id.userKey, usd);
    if (!hold) throw new VoiceBudgetError(this.deps.ledger.snapshot(id.userKey, "speech"), "speech");
    const startedAt = Date.now();
    try {
      const out = await synthesizeVolcTts(cfg, { text, voice: req.voice, lang: req.lang ?? null }, { fetchImpl: this.doFetch, uid: `genkiai:${id.tenant}` });
      const after = this.deps.ledger.charge(id.userKey, { usd, kind: "speech" });
      log.info({ tenant: id.tenant, model: VOLC_TTS_ENGINE, voice: req.voice, lang: req.lang ?? null, chars, bytes: out.audio.length, ms: out.ms, usd: Number(usd.toFixed(6)), speechUsd: Number((after.speechUsd ?? 0).toFixed(4)), limitUsd: after.speechLimitUsd }, "speech synthesized");
      return { audio: out.audio.toString("base64"), mime: "audio/mpeg", chars, budget: after };
    } catch (err) {
      if (err instanceof VolcTtsError) {
        log.warn({ tenant: id.tenant, model: VOLC_TTS_ENGINE, voice: req.voice, lang: req.lang ?? null, chars, ms: Date.now() - startedAt, http: err.httpStatus, code: err.code, retrySafe: err.retrySafe }, "speech synthesis failed");
        throw new VoiceUpstreamError(err.message, err.retrySafe);
      }
      throw err;
    } finally {
      this.deps.ledger.releaseSpeech(hold);
    }
  }

  /**
   * **会议 diarize 转写的代理**（`POST /v1/audio/transcriptions`，`gpt-4o-transcribe-diarize` + `diarized_json`）。
   * 请求形状与 Studio 侧 `meeting/transcribe.ts` 直打时逐字相同（`chunking_strategy=auto` 恒传：长音频上它是必填；
   * `known_speaker_*` 只有探测请求带）。key 只出现在这一发的 authorization 头：不进回执、不进日志、上游错误体先抠字面值再截断。
   *
   * 记账仍在 Studio 侧（转写成功后按录音时长 `/voice/usage {kind:meeting}`）：这里只在**正式转写**那一发前看一眼本周会议分钟有没有
   * 超出上限一整场以上（`meetingOverdrawn` ⇒ 402，根本不打 OpenAI；恰到上限 / 超出不足一场的放行——额度只闸开场，开了场照常处理）；
   * 探测（`probe`）不过闸——它跟在已经付过费的转写后面，被闸住只会让认人白做。
   * 失败分两类：网络错 / 超时 / 429 / 5xx ⇒ `retrySafe`（Studio 的 withTransientRetry 见 429 / 5xx 字样会退避重试）；4xx ⇒ 不重试。
   */
  async transcribeMeeting(id: VoiceIdentity, audio: { base64: string; mime: string }, opts: { knownSpeakers?: MeetingKnownSpeaker[]; probe?: boolean; opening?: string } = {}): Promise<MeetingDiarizeWire> {
    const key = this.deps.openaiKey;
    if (!key) throw new VoiceNoKeyError(MEETING_NO_KEY_MESSAGE);
    if (!audio.base64) throw new VoiceUpstreamError("meeting transcription: no audio in request");
    const bytes = Math.floor((audio.base64.length * 3) / 4);
    if (bytes > MEETING_MAX_AUDIO_BYTES) {
      throw new VoiceUpstreamError(`meeting transcription: audio is too large (limit ${Math.round(MEETING_MAX_AUDIO_BYTES / (1024 * 1024))} MB per request)`);
    }
    const speakers = (opts.knownSpeakers ?? []).slice(0, MEETING_MAX_KNOWN_SPEAKERS);
    if (!opts.probe) {
      // 到顶不拦（额度只闸开场、开了场照常处理，见 MEETING_OVERDRAFT_GRACE_SEC）；超出一整场以上才 402——
      // 除非这一段带着**本平台签的开场授权**（第三版，audit @ bafd9cd1 F2'）：这场是有余额时开的，哪怕同一人另几场并发记完把本周
      // 推过了宽限也照常转（验签不消费：一场有多段）。伪造 / 过期 / 别人的 ⇒ 仍按兜底闸。
      const budget = this.deps.ledger.snapshot(id.userKey, "meeting");
      if (meetingOverdrawn(budget)) {
        const opening = opts.opening !== undefined ? this.verifyMeetingOpening(id, opts.opening) : null;
        if (!opening?.ok) throw new VoiceBudgetError(budget, "meeting");
        log.info({ tenant: id.tenant, openingId: opening.claims.id, meetingSec: budget.week.meetingSec }, "meeting overdrawn but opened with allowance — transcribing");
      }
    }
    const mime = /^audio\/[a-z0-9.+-]+$/i.test(audio.mime) ? audio.mime : "audio/mp4";
    const ext = mime === "audio/webm" ? "webm" : mime === "audio/mpeg" ? "mp3" : mime === "audio/wav" ? "wav" : "m4a";
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(audio.base64, "base64")], { type: mime }), `audio.${ext}`);
    form.append("model", MEETING_DIARIZE_MODEL);
    form.append("response_format", "diarized_json");
    form.append("chunking_strategy", "auto");
    for (const s of speakers) {
      form.append("known_speaker_names[]", s.name);
      form.append("known_speaker_references[]", s.dataUrl);
    }
    const base = (this.deps.openaiBaseUrl ?? MEETING_OPENAI_BASE_URL_DEFAULT).replace(/\/+$/, "");
    const startedAt = Date.now();
    let res: Response;
    try {
      res = await this.doFetch(`${base}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(MEETING_UPSTREAM_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new VoiceUpstreamError(`meeting transcription upstream ${timedOut ? `timed out after ${Math.round(MEETING_UPSTREAM_TIMEOUT_MS / 1000)} s (HTTP 504)` : `unreachable (HTTP 503): ${redactVoiceSecrets(reason.split(key).join("[redacted]")).slice(0, 160)}`}`, true);
    }
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 400);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (parsed.error?.message) detail = parsed.error.message;
      } catch {
        /* 非 JSON 错误体：截断原样 */
      }
      const safe = redactVoiceSecrets(detail.split(key).join("[redacted]")).slice(0, 200);
      throw new VoiceUpstreamError(`meeting transcription failed (HTTP ${res.status}): ${safe}`, res.status === 429 || res.status >= 500);
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new VoiceUpstreamError("meeting transcription: upstream response is not JSON");
    }
    const rawSegments = Array.isArray(parsed["segments"]) ? (parsed["segments"] as Array<Record<string, unknown>>) : [];
    const out: MeetingDiarizeWire = {
      text: typeof parsed["text"] === "string" ? (parsed["text"] as string) : "",
      duration: typeof parsed["duration"] === "number" && Number.isFinite(parsed["duration"]) ? (parsed["duration"] as number) : null,
      segments: rawSegments
        .filter((s) => s && typeof s === "object")
        .map((s) => ({
          text: typeof s["text"] === "string" ? (s["text"] as string) : "",
          speaker: typeof s["speaker"] === "string" ? (s["speaker"] as string) : "?",
          start: typeof s["start"] === "number" && Number.isFinite(s["start"]) ? (s["start"] as number) : 0,
          end: typeof s["end"] === "number" && Number.isFinite(s["end"]) ? (s["end"] as number) : 0,
        })),
    };
    log.info({ tenant: id.tenant, model: MEETING_DIARIZE_MODEL, ms: Date.now() - startedAt, bytes, probe: !!opts.probe, speakers: speakers.length, segments: out.segments.length, durationSec: out.duration ?? null }, opts.probe ? "meeting speaker probe answered" : "meeting audio transcribed");
    return out;
  }

  private transcribeFresh(id: VoiceIdentity, audio: { base64: string; mime: string }): Promise<VoiceTranscriptWire> {
    const key = this.gwKey();
    if (!key && !this.deps.asr?.volcengine?.apiKey) throw new VoiceNoKeyError();
    if (!audio.base64) throw new VoiceUpstreamError("transcribe: no audio in request");
    // base64 长度反推原始字节（4 字符 → 3 字节），够用来挡住明显超限的一发
    if (Math.floor((audio.base64.length * 3) / 4) > TRANSCRIBE_MAX_AUDIO_BYTES) {
      throw new VoiceUpstreamError(`transcribe: audio is too large (limit ${Math.round(TRANSCRIBE_MAX_AUDIO_BYTES / (1024 * 1024))} MB after Studio re-encodes it)`);
    }
    // 口述仍按每日美元防爆闸
    const budget = this.deps.ledger.snapshot(id.userKey, "dictation");
    if (budget.exceeded) throw new VoiceBudgetError(budget, "dictation");
    const mime = /^audio\/[a-z0-9.+-]+$/i.test(audio.mime) ? audio.mime : "audio/mp4";
    // 2026-10-08 · R8-CQ-1：从前只看「已记的」，同一个人并发 N 段在第一笔落账前全部过闸。现在过闸即占一枚在途预留
    // （按音频估这一段的成本；在途数到上限 ⇒ 429 `dictation_inflight`，「已记 + 在途」到上限 ⇒ 402），收口（成功 / 失败）在 finally 里释放。
    // 这一段仍全同步：被拒时还没有 Promise 交出去，口述台账不会把回执算作「已交」（同一张回执可以再来）。
    let hold: string | null;
    try {
      hold = this.deps.ledger.reserveDictation(id.userKey, this.dictationEstimateUsd(Math.floor((audio.base64.length * 3) / 4)));
    } catch (err) {
      if (err instanceof VoiceRateLimitError) this.noteRateLimited(id, err);
      throw err;
    }
    if (!hold) throw new VoiceBudgetError(this.deps.ledger.snapshot(id.userKey, "dictation"), "dictation");
    const held = hold;
    // transcribeHedged 是 async：不会同步抛，所有收口（成功 / 失败 / 超时）都走这条 finally
    return this.transcribeHedged(id, { base64: audio.base64, mime }, key, budget).finally(() => this.deps.ledger.releaseDictation(held));
  }

  /** 一段口述的在途预留估值：按两端录音的码率（~24 kbps ≈ 3000 B/s）由字节反推时长、封顶十分钟（Studio 侧口述上限），乘火山单价（缺省 $0.2/h，配了更高的取更高）。只用来占格，实账仍按回执记。 */
  private dictationEstimateUsd(bytes: number): number {
    const durationMs = Math.min(DICTATION_ESTIMATE_MAX_MS, (bytes / DICTATION_ESTIMATE_BYTES_PER_SEC) * 1000);
    return volcUsdFor(durationMs, Math.max(VOLC_ASR_USD_PER_HOUR_DEFAULT, this.deps.asr?.volcengine?.usdPerHour ?? 0));
  }

  /**
   * 引擎计划（2026-09-16）：火山配了且格式认得 ⇒ [火山, Gemini-lite, 火山]（网关没 key 时只有火山）；
   * 否则沿用网关 [主, 备, 主]。`fallbackModel: null` 把网关那一路的对冲关掉（冒烟用）。
   */
  private enginePlan(mime: string): TranscribeEngine[] {
    const opts = this.deps.transcribe ?? {};
    const fallback = opts.fallbackModel === undefined ? TRANSCRIBE_FALLBACK_MODEL : opts.fallbackModel;
    const volc = this.deps.asr?.volcengine?.apiKey && volcAudioFormat(mime) ? ({ kind: "volc" } as const) : null;
    const gwOk = !!this.gwKey();
    const gw = (model: string): TranscribeEngine => ({ kind: "gateway", model });
    if (volc) return gwOk && fallback ? [volc, gw(fallback), volc] : [volc];
    if (!gwOk) return []; // 火山认不出这个格式、网关又没 key ⇒ 没有可用引擎（调用方按 retrySafe 收口，不打任何一发）
    return fallback ? [gw(TRANSCRIBE_GATEWAY_MODEL), gw(fallback), gw(TRANSCRIBE_GATEWAY_MODEL)] : [gw(TRANSCRIBE_GATEWAY_MODEL)];
  }

  /** 火山那一发：静音回空串；失败按 `VolcAsrError.retrySafe` 原样映射成 `VoiceUpstreamError`，对冲逻辑不用认识第二种错误。 */
  private async transcribeVolc(id: VoiceIdentity, audio: { base64: string; mime: string }, budget: VoiceBudgetSnapshot, signal: AbortSignal): Promise<VoiceTranscriptWire> {
    const cfg = this.deps.asr!.volcengine!;
    const startedAt = Date.now();
    let out;
    try {
      out = await transcribeVolcFlash(cfg, audio, { signal, uid: `genkiai:${id.tenant}`, fetchImpl: this.doFetch });
    } catch (err) {
      if (err instanceof VolcAsrError) {
        // 被 abort（对冲另一路先回 / 单发或总时限到）不是火山的失败——不记 WARN；网关那一路被淘汰时同样只抛不记，
        // 真正的超时由 transcribeHedged 收口时的汇总行记（audit @ a6b6d150 补漏 nit）
        if (!signal.aborted) log.warn({ tenant: id.tenant, model: VOLC_ASR_ENGINE, ms: Date.now() - startedAt, statusCode: err.statusCode, http: err.httpStatus, retrySafe: err.retrySafe }, err.retrySafe ? "volcengine asr failed" : "volcengine asr result unusable");
        throw new VoiceUpstreamError(err.message, err.retrySafe);
      }
      throw err;
    }
    // 火山按时长计费、回执无金额：按配置单价折算后记进同一本口述台账（单价缺省 0 = 只记时长不记美元）
    const usd = volcUsdFor(out.durationMs, cfg.usdPerHour);
    const after = this.deps.ledger.charge(id.userKey, { usd, kind: "dictation", seconds: Math.round(out.durationMs / 1000) });
    log.info({ tenant: id.tenant, model: VOLC_ASR_ENGINE, ms: Date.now() - startedAt, statusCode: out.statusCode, outcome: out.text ? "transcript" : "no_speech", chars: out.text.length, audioMs: out.durationMs, usd: Number(usd.toFixed(6)), spentUsd: Number(after.spentUsd.toFixed(4)), limitUsd: after.limitUsd }, "dictation transcribed");
    return { text: out.text, usd, budget: after, model: VOLC_ASR_ENGINE };
  }

  /**
   * 2026-09-16 · **对冲 + 换发**（Ethan：「按住说话非常慢而且有时候会报 504」）。
   *
   * 从前是一发主模型、等满 120 s；实测那一发偶尔就是不回（同日生产日志一次挂满 120 s，网关探针一次 47 s），
   * 于是链路前面的 Cloudflare 先在 100 s 断掉、平台随后把这段录音判成 unconfirmed，用户只能重录。现在：
   *   · 先打主模型；`hedgeMs` 内没回就**并行**起备用模型，谁先回用谁，另一路当场 abort；
   *   · 任何一路以 **retrySafe** 的方式失败（网络错 / 超时砍掉 / 非 2xx）⇒ 立刻起计划里的下一发；
   *   · 2xx 到手却不可用（空文 / 截断 / 拒答）**不再另起新发**（它已经计了费）——但已经在跑的对冲那一路照常等它回；
   *   · 计划 = [主, 备, 主]，每发不超过 `attemptTimeoutMs`，整体不超过 `deadlineMs`；全部失败时若都是 retrySafe
   *     ⇒ 抛 retrySafe（口述台账放同一段录音再来、按次数封顶），否则按不可用那一发收口（unconfirmed）。
   * 每一路的计费仍在 `transcribeUpstream` 里各记各的：对冲双双回来就是两笔，账面如实。
   */
  private async transcribeHedged(id: VoiceIdentity, audio: { base64: string; mime: string }, key: string | null, budget: VoiceBudgetSnapshot): Promise<VoiceTranscriptWire> {
    const opts = this.deps.transcribe ?? {};
    const hedgeMs = opts.hedgeMs ?? TRANSCRIBE_HEDGE_MS;
    const attemptTimeoutMs = opts.attemptTimeoutMs ?? TRANSCRIBE_ATTEMPT_TIMEOUT_MS;
    const deadlineMs = opts.deadlineMs ?? TRANSCRIBE_DEADLINE_MS;
    const plan = this.enginePlan(audio.mime);
    if (plan.length === 0) throw new VoiceUpstreamError(`transcribe: no engine accepts ${audio.mime} (volcengine formats: m4a/mp3/wav/ogg/webm; no gateway key)`, true);
    const startedAt = Date.now();
    const deadline = startedAt + deadlineMs;
    type Settled = { attempt: number; model: string; ms: number } & ({ ok: true; out: VoiceTranscriptWire } | { ok: false; err: Error });
    const inflight = new Map<number, { ctrl: AbortController; settled: Promise<Settled> }>();
    const failures: Array<{ attempt: number; model: string; ms: number; err: Error }> = [];
    let launched = 0;
    const launch = (): void => {
      const attempt = launched++;
      const engine = plan[attempt]!;
      const model = engine.kind === "volc" ? VOLC_ASR_ENGINE : engine.model;
      const ctrl = new AbortController();
      const at = Date.now();
      // 每一发自己的上限还要被总时限截掉：最后一发不能越过 deadline
      const timer = setTimeout(() => ctrl.abort(), Math.max(1, Math.min(attemptTimeoutMs, deadline - at)));
      const run = engine.kind === "volc"
        ? this.transcribeVolc(id, audio, budget, ctrl.signal)
        : this.transcribeUpstream(id, audio, key!, budget, ctrl.signal, engine.model);
      const settled: Promise<Settled> = run
        .then<Settled, Settled>(
          (out) => ({ ok: true, out, attempt, model, ms: Date.now() - at }),
          (err: unknown) => ({ ok: false, err: err instanceof Error ? err : new Error(String(err)), attempt, model, ms: Date.now() - at }),
        )
        .finally(() => {
          clearTimeout(timer);
          inflight.delete(attempt);
        });
      inflight.set(attempt, { ctrl, settled });
    };
    // 还能不能再起一发：计划没用完、没被"不可用的 2xx"冻结，且离总时限还剩得够一发有意义的等待（生产 3 s；冒烟按时限的十分之一）
    const launchMargin = Math.min(3_000, deadlineMs / 10);
    let frozen = false;
    const canLaunch = (): boolean => !frozen && launched < plan.length && deadline - Date.now() > launchMargin;
    launch();
    for (;;) {
      const pending = [...inflight.values()].map((x) => x.settled);
      if (pending.length === 0) break;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      // 对冲只发生一次、且只对"主模型独自在跑、还没有任何失败"这个形状：之后的换发一律由失败触发，不由计时器触发
      const hedge = canLaunch() && launched === 1 && failures.length === 0
        ? new Promise<"hedge">((r) => { hedgeTimer = setTimeout(() => r("hedge"), Math.max(0, Math.min(hedgeMs, deadline - Date.now()))); })
        : null;
      const event = await Promise.race<Settled | "hedge">(hedge ? [...pending, hedge] : pending);
      clearTimeout(hedgeTimer);
      if (event === "hedge") {
        launch();
        continue;
      }
      if (event.ok) {
        for (const other of inflight.values()) other.ctrl.abort();
        if (event.attempt > 0 || event.ms > hedgeMs) {
          log.info({ tenant: id.tenant, model: event.model, attempt: event.attempt + 1, ms: event.ms, totalMs: Date.now() - startedAt, failed: failures.map((f) => ({ model: f.model, ms: f.ms, err: f.err.message.slice(0, 120) })) }, "dictation transcribed via hedge/retry");
        }
        return event.out;
      }
      failures.push({ attempt: event.attempt, model: event.model, ms: event.ms, err: event.err });
      const retrySafe = event.err instanceof VoiceUpstreamError && event.err.retrySafe;
      // 不可用的 2xx 已经计费：从此不再起任何新发，但已在跑的对冲那一路照常等（它可能是好的）
      if (!retrySafe) frozen = true;
      else if (canLaunch()) launch();
    }
    const unusable = failures.find((f) => !(f.err instanceof VoiceUpstreamError && f.err.retrySafe));
    const detail = failures.map((f) => `${f.model} ${f.ms}ms: ${f.err.message.slice(0, 100)}`).join(" | ");
    log.warn({ tenant: id.tenant, totalMs: Date.now() - startedAt, attempts: failures.map((f) => ({ model: f.model, ms: f.ms, retrySafe: f.err instanceof VoiceUpstreamError && f.err.retrySafe, err: f.err.message.slice(0, 120) })) }, unusable ? "dictation upstream returned no usable transcript" : "dictation upstream did not answer in time");
    if (unusable) throw unusable.err;
    throw new VoiceUpstreamError(`transcribe gateway did not answer within ${Math.round(deadlineMs / 1000)} s (${detail})`, true);
  }

  /** 真正打网关那一段（超时由调用方的 AbortSignal 统一盖住：请求 + 读正文）。 */
  private async transcribeUpstream(
    id: VoiceIdentity,
    audio: { base64: string; mime: string },
    key: string,
    budget: VoiceBudgetSnapshot,
    signal: AbortSignal,
    model: string = TRANSCRIBE_GATEWAY_MODEL,
  ): Promise<VoiceTranscriptWire> {
    const mime = audio.mime;
    const startedAt = Date.now();
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        signal,
        body: JSON.stringify({
          model,
          reasoning: { effort: TRANSCRIBE_REASONING_EFFORT },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: TRANSCRIBE_PROMPT },
                { type: "file", file: { filename: `dictation.${mime.includes("wav") ? "wav" : "m4a"}`, file_data: `data:${mime};base64,${audio.base64}` } },
              ],
            },
          ],
        }),
      });
    } catch (err) {
      // 没有响应头 ⇒ 没有结果：网络错 / 被 abort（超时或对冲另一路先回）都可以再交一次
      throw new VoiceUpstreamError(`transcribe gateway unreachable: ${redactVoiceSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160)}`, true);
    }
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new VoiceUpstreamError(`transcribe gateway body: ${redactVoiceSecrets(err instanceof Error ? err.message : String(err)).slice(0, 160)}`, true);
    }
    // 与 issueSecret 同一条纪律：上游错误体不原样带回（代理会回显请求头）。非 2xx = 没有结果、可再交
    if (!res.ok) throw new VoiceUpstreamError(`transcribe gateway http ${res.status}: ${redactVoiceSecrets(text.split(key).join("[redacted]")).slice(0, 160)}`, true);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new VoiceUpstreamError("transcribe gateway: response is not JSON");
    }
    const body = transcriptRecord(parsed);
    const choice = transcriptRecord(Array.isArray(body?.["choices"]) ? body["choices"][0] : null);
    const message = transcriptRecord(choice?.["message"]);
    const content = message?.["content"];
    // Some compatible providers return text parts instead of a plain string. Never
    // coerce missing/unsupported content to silence: only the explicit marker means that.
    const raw = typeof content === "string" ? content : Array.isArray(content) && content.length > 0 &&
      content.every(part => transcriptRecord(part)?.["type"] === "text" && typeof part.text === "string")
      ? content.map(part => part.text as string).join("") : "";
    const usage = transcriptRecord(body?.["usage"]) ?? {};
    const usd = typeof usage["cost"] === "number" && Number.isFinite(usage["cost"]) && (usage["cost"] as number) > 0 ? (usage["cost"] as number) : 0;
    if (!usd) log.warn({ tenant: id.tenant, model }, "transcribe: gateway reported no cost — not charging this one");
    const after = usd > 0 ? this.deps.ledger.charge(id.userKey, { usd, kind: "dictation" }) : budget;
    // Charge a reported cost once even if the response is unusable. The take ledger
    // marks a rejection unconfirmed and prevents a second paid request on retry.
    const finish = choice?.["finish_reason"];
    const finishReason = finish === undefined ? "missing" : ["stop", "length", "content_filter", "tool_calls", "function_call"].includes(String(finish)) ? String(finish) : "other";
    let out: string;
    try {
      if ((finish !== undefined && finish !== "stop") || message?.["refusal"]) {
        throw new VoiceUpstreamError("transcribe gateway: no complete transcript was returned");
      }
      out = normalizeTranscript(raw);
    } catch (err) {
      log.warn({ tenant: id.tenant, model, ms: Date.now() - startedAt, finishReason, contentKind: typeof content === "string" ? "text" : Array.isArray(content) ? "parts" : "missing", rawChars: raw.length }, "dictation result unconfirmed");
      throw err;
    }
    log.info({ tenant: id.tenant, model, ms: Date.now() - startedAt, finishReason, outcome: out ? "transcript" : "no_speech", chars: out.length, usd: Number(usd.toFixed(6)), spentUsd: Number(after.spentUsd.toFixed(4)), limitUsd: after.limitUsd }, "dictation transcribed");
    return { text: out, usd, budget: after, model };
  }
}

function transcriptRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 模型偶尔会把整段答案包一层引号或加个 "Transcript:" 前缀；空录音按约定回 `<no-speech>`。
 * 这一步把这些收干净 —— 下游（一条聊天消息 / 输入框里的草稿）拿到的必须是纯正文。
 */
export function normalizeTranscript(raw: string): string {
  let t = raw.trim();
  t = t.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "").trim();
  t = t.replace(/^(?:transcript|transcription)\s*[:：]\s*/i, "").trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("\u201c") && t.endsWith("\u201d")))) t = t.slice(1, -1).trim();
  if (!t) throw new VoiceUpstreamError("transcribe gateway: empty response; no transcript was confirmed");
  if (/^(?:<no-speech>|no-speech)[.。!！?？]*$/i.test(t)) return "";
  return t;
}
