/**
 * Assistant 回复朗读（Read aloud）的合成：**火山引擎语音合成 2.0**（`seed-tts-2.0`，单向流式 HTTP）。
 *
 * key 与口述识别同一把（`ai.volcengine.asr_api_key`），只在本进程。协议与 Studio 侧 Teams 参会那条
 * （`client/server/src/meetbot/volc-tts.ts`）相同，只是要 mp3：
 *   · `POST /api/v3/tts/unidirectional`，头 `X-Api-Key` + `X-Api-Resource-Id: seed-tts-2.0` + `X-Api-Request-Id`；
 *   · 体 `req_params.audio_params = { format: "mp3", sample_rate: 24000 }`；
 *   · 回应一行一个 JSON（`{ code, message, data }`），`data` 是一段 base64 的 mp3，各段按序接起来就是一个完整的 mp3；
 *   · **日语要显式带语种**（`additions` 里 `explicit_language: "ja"`）：不带时回 HTTP 200 和成功码，但是没有声音；
 *   · **没有声音就是失败**：不只看状态码，看有没有拿到音频。
 * key 只出现在出站请求头：不进回执、不进日志、不进错误体（错误体先抠字面值）。
 */
import { randomUUID } from "node:crypto";

export const VOLC_TTS_URL_DEFAULT = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
export const VOLC_TTS_RESOURCE_ID = "seed-tts-2.0";
export const VOLC_TTS_SAMPLE_RATE = 24_000;
/** 一次合成的字数上限（火山单向接口；Studio 切的每段都远小于它）。 */
export const VOLC_TTS_TEXT_MAX = 1_000;
/** 记账估算单价（美元 / 万字）。火山回执里没有金额；`ai.volcengine.tts_usd_per_10k_chars` 可覆盖。 */
export const VOLC_TTS_USD_PER_10K_CHARS_DEFAULT = 0.5;
/** 一发合成的等待上限：必须小于 Studio 那一跳（`SPEECH_PLATFORM_TIMEOUT_MS` 50 s）与租户 relay 的 60 s。 */
export const VOLC_TTS_TIMEOUT_MS = 40_000;
/** 引擎标识（进日志）。 */
export const VOLC_TTS_ENGINE = "volcengine/seed-tts-2.0";

export interface VolcTtsConfig {
  apiKey: string;
  /** 冒烟把地址指到本地桩。 */
  url?: string;
  /** 记账估算单价（美元 / 万字）；缺省 `VOLC_TTS_USD_PER_10K_CHARS_DEFAULT`，0 = 只合成不记美元。 */
  usdPer10kChars?: number;
}

export interface VolcTtsRequest {
  text: string;
  /** 火山预置音色 id（声音复刻的 `S_` 槽位不收）。 */
  voice: string;
  /** `ja` ⇒ 显式按日语合成；别的语种不带。 */
  lang?: "ja" | null;
}

/** 合成失败。`retrySafe` = 没拿到可用的声音，同一段可以再交（网络错、超时、5xx、429）；接口明确拒了（4xx / 错误码）就不是。 */
export class VolcTtsError extends Error {
  constructor(message: string, readonly retrySafe: boolean, readonly httpStatus: number | null, readonly code: number | null) {
    super(message);
    this.name = "VolcTtsError";
  }
}

/** 朗读收的音色：火山预置音色 id 的形状（小写字母、数字、下划线），声音复刻的 `S_` 槽位不收（那是某个人自己的声音）。 */
export function speechVoiceOk(voice: unknown): voice is string {
  return typeof voice === "string" && /^[a-z][a-z0-9_]{2,79}$/.test(voice);
}

/** 请求体。日语带显式语种，别的语种不带（实测中文、英语、中英混读都出声）。 */
export function volcTtsBody(req: VolcTtsRequest, uid = "genkiai-speech"): Record<string, unknown> {
  return {
    user: { uid },
    req_params: {
      text: req.text,
      speaker: req.voice,
      audio_params: { format: "mp3", sample_rate: VOLC_TTS_SAMPLE_RATE },
      ...(req.lang === "ja" ? { additions: JSON.stringify({ explicit_language: "ja" }) } : {}),
    },
  };
}

/** 按字数折美元（火山回执无金额；单价来自配置的估算值，0 = 不计美元）。 */
export function volcTtsUsdFor(chars: number, usdPer10kChars: number | undefined): number {
  const price = usdPer10kChars ?? VOLC_TTS_USD_PER_10K_CHARS_DEFAULT;
  if (!Number.isFinite(price) || price <= 0 || chars <= 0) return 0;
  return (chars / 10_000) * price;
}

const redactKey = (text: string, key: string): string => (key ? text.split(key).join("[redacted]") : text);

/**
 * 合成一段话，回整段 mp3。抛 `VolcTtsError`：不可达 / 超时 / HTTP 不是 2xx / 接口给了错误码 / 一段音频都没有。
 * 超时由 `VOLC_TTS_TIMEOUT_MS`（或调用方的 `timeoutMs`）盖住请求 + 读正文。
 */
export async function synthesizeVolcTts(
  cfg: VolcTtsConfig,
  req: VolcTtsRequest,
  opts: { fetchImpl?: typeof fetch; uid?: string; timeoutMs?: number } = {},
): Promise<{ audio: Buffer; ms: number }> {
  const text = req.text.trim();
  if (!text) throw new VolcTtsError("speech synthesis: nothing to say", false, null, null);
  if (text.length > VOLC_TTS_TEXT_MAX) throw new VolcTtsError(`speech synthesis: the text is longer than ${VOLC_TTS_TEXT_MAX} characters`, false, null, null);
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? VOLC_TTS_TIMEOUT_MS;
  const startedAt = Date.now();
  let res: Response;
  let raw: string;
  try {
    res = await doFetch(cfg.url ?? VOLC_TTS_URL_DEFAULT, {
      method: "POST",
      headers: { "X-Api-Key": cfg.apiKey, "X-Api-Resource-Id": VOLC_TTS_RESOURCE_ID, "X-Api-Request-Id": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify(volcTtsBody({ ...req, text }, opts.uid)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    raw = await res.text();
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    const reason = timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : `unreachable: ${redactKey(err instanceof Error ? err.message : String(err), cfg.apiKey).slice(0, 160)}`;
    throw new VolcTtsError(`speech synthesis ${reason}`, true, null, null);
  }
  if (!res.ok) {
    throw new VolcTtsError(`speech synthesis failed (HTTP ${res.status}): ${redactKey(raw, cfg.apiKey).replace(/\s+/g, " ").slice(0, 200)}`, res.status === 429 || res.status >= 500, res.status, null);
  }
  const chunks: Buffer[] = [];
  let failure: { code: number; message: string } | null = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let j: { code?: unknown; message?: unknown; data?: unknown };
    try {
      j = JSON.parse(trimmed) as typeof j;
    } catch {
      continue; // 不是 JSON 的行（不该有）不算数
    }
    // 0 = 这一段正常；20000000 = 整段合成完成。别的码是错误
    if (typeof j.code === "number" && j.code !== 0 && j.code !== 20000000 && !failure) failure = { code: j.code, message: typeof j.message === "string" ? j.message : "" };
    if (typeof j.data === "string" && j.data) {
      const part = Buffer.from(j.data, "base64");
      if (part.length > 0) chunks.push(part);
    }
  }
  if (failure) throw new VolcTtsError(`speech synthesis failed: code ${failure.code}${failure.message ? `: ${redactKey(failure.message, cfg.apiKey).slice(0, 200)}` : ""}`, false, res.status, failure.code);
  const audio = Buffer.concat(chunks);
  if (audio.length === 0) throw new VolcTtsError("speech synthesis returned no audio", false, res.status, null);
  return { audio, ms: Date.now() - startedAt };
}
