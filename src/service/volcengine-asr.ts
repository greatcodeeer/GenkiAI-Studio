/**
 * 2026-09-16 · **火山引擎（豆包）大模型语音识别 —— 录音文件识别极速版**（Ethan 拍板：口述换火山，key 全平台一把、
 * 之后每个 Space 自动开一把、用户直连火山）。
 *
 * 同日实测（同一段 4 s 的 16 kHz 单声道 m4a）：极速版同步接口 `POST /api/v3/auc/bigmodel/recognize/flash`
 * m4a 直接吃、1.0 s 出字（wav 0.8 s）；异步 `submit` + `query` 也通、约 1.3 s。网关那一路 Gemini 3.8 Flash 同日三发
 * 47 s / 3.8 s / 3.1 s —— 慢和 504 都出在那一跳，所以主引擎换这里，Gemini 只留作对冲 / 兜底（`voice-api.ts`）。
 *
 * 协议要点（都是打过才写下的，别照文档改回去）：
 *   · 鉴权只用一个头 `x-api-key`（API key 模式），配 `X-Api-Resource-Id: volc.bigasr.auc_turbo`（极速版）、
 *     `X-Api-Request-Id: <uuid>`、`X-Api-Sequence: -1`；
 *   · 音频走 `audio.data`（base64），`audio.format` 认 m4a / mp3 / wav / ogg / webm（opus 都行）；
 *   · 结果在响应头 `X-Api-Status-Code`：`20000000` 成功（`result.text`，可能为空）、`20000003` 静音（"no valid speech"）、
 *     `45xxxxxx` 请求方错误（401 + 45000010 = key 无效）、`55xxxxxx` 服务端错误；`audio_info.duration` 是音频毫秒数。
 * key 只出现在这里的出站请求头：不进回执、不进日志、不进错误体（错误体先抠字面值）。
 */
import { randomUUID } from "node:crypto";

export const VOLC_ASR_BASE_URL_DEFAULT = "https://openspeech.bytedance.com";
export const VOLC_ASR_FLASH_PATH = "/api/v3/auc/bigmodel/recognize/flash";
/** 极速版（同步）的资源 id；异步 submit/query 那条是 `volc.bigasr.auc`，本平台不用。 */
export const VOLC_ASR_RESOURCE_ID_DEFAULT = "volc.bigasr.auc_turbo";
export const VOLC_ASR_MODEL_NAME = "bigmodel";
/** 引擎标识（进日志 / 回执的 `model` 字段，与网关模型 id 同一个位置）。 */
export const VOLC_ASR_ENGINE = "volcengine/bigmodel-auc-turbo";
/** 记账估算单价（美元 / 音频小时）。火山按时长计费、回执无金额；`ai.volcengine.asr_usd_per_hour` 可覆盖，只影响每日口述美元闸的统计口径。 */
export const VOLC_ASR_USD_PER_HOUR_DEFAULT = 0.2;

export interface VolcAsrConfig {
  apiKey: string;
  resourceId?: string;
  baseUrl?: string;
  /** 记账用的估算单价（美元 / 音频小时；火山按时长计费，回执里没有金额）。0 = 不记美元、只记时长。 */
  usdPerHour?: number;
}

export interface VolcAsrResult {
  text: string;
  /** 音频时长（毫秒；火山回执 `audio_info.duration`，缺席按 0）。 */
  durationMs: number;
  statusCode: string;
}

/** 火山那一发失败：`retrySafe` 语义与 `VoiceUpstreamError` 同 —— 没拿到可用结果 ⇒ 同一段录音可以换引擎 / 再交。 */
export class VolcAsrError extends Error {
  constructor(message: string, readonly retrySafe: boolean, readonly statusCode: string | null, readonly httpStatus: number | null) {
    super(message);
    this.name = "VolcAsrError";
  }
}

/** mime → 火山 `audio.format`（m4a / mp3 / wav / ogg / webm 都实打通过）；认不出 ⇒ null（调用方换别的引擎，不拿一发必败的请求去撞）。 */
export function volcAudioFormat(mime: string): "m4a" | "mp3" | "wav" | "ogg" | "webm" | null {
  const m = mime.toLowerCase();
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("wav")) return "wav";
  if (m.includes("webm")) return "webm";
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  return null;
}

const redactKey = (text: string, key: string): string => text.split(key).join("[redacted]");

/**
 * 一段音频 → 文本（同步极速版）。静音按约定回空串（`20000003`），不是错误。
 * 超时 / 断连 / 网络错误由调用方的 AbortSignal 盖住（请求 + 读正文），都归 retrySafe。
 */
export async function transcribeVolcFlash(
  cfg: VolcAsrConfig,
  audio: { base64: string; mime: string },
  opts: { signal?: AbortSignal; uid?: string; fetchImpl?: typeof fetch } = {},
): Promise<VolcAsrResult> {
  const format = volcAudioFormat(audio.mime);
  if (!format) throw new VolcAsrError(`volcengine asr: unsupported audio mime ${audio.mime}`, true, null, null);
  const doFetch = opts.fetchImpl ?? fetch;
  const base = (cfg.baseUrl ?? VOLC_ASR_BASE_URL_DEFAULT).replace(/\/+$/, "");
  let res: Response;
  try {
    res = await doFetch(`${base}${VOLC_ASR_FLASH_PATH}`, {
      method: "POST",
      signal: opts.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": cfg.apiKey,
        "X-Api-Resource-Id": cfg.resourceId ?? VOLC_ASR_RESOURCE_ID_DEFAULT,
        "X-Api-Request-Id": randomUUID(),
        "X-Api-Sequence": "-1",
      },
      body: JSON.stringify({
        user: { uid: opts.uid ?? "genkiai-studio" },
        audio: { data: audio.base64, format, codec: "raw", rate: 16000, bits: 16, channel: 1 },
        // itn（"三点"→"3点"）与标点都开：口述产物是聊天正文 / 输入框草稿，要的是可直接发出去的文本
        request: { model_name: VOLC_ASR_MODEL_NAME, enable_itn: true, enable_punc: true, enable_ddc: false, show_utterances: false },
      }),
    });
  } catch (err) {
    throw new VolcAsrError(`volcengine asr unreachable: ${redactKey(err instanceof Error ? err.message : String(err), cfg.apiKey).slice(0, 160)}`, true, null, null);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw new VolcAsrError(`volcengine asr body: ${redactKey(err instanceof Error ? err.message : String(err), cfg.apiKey).slice(0, 160)}`, true, null, res.status);
  }
  const statusCode = res.headers.get("x-api-status-code") ?? "";
  const message = res.headers.get("x-api-message") ?? "";
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  const audioInfo = parsed["audio_info"] as Record<string, unknown> | undefined;
  const durationMs = typeof audioInfo?.["duration"] === "number" && Number.isFinite(audioInfo["duration"]) ? Math.max(0, Math.round(audioInfo["duration"] as number)) : 0;
  if (statusCode === "20000003") return { text: "", durationMs, statusCode }; // 静音：明确的"没有人声"
  if (!res.ok || statusCode !== "20000000") {
    // 45xxxxxx 是请求方错误（key 无效 / 参数 / 格式），55xxxxxx 与 5xx 是服务端；两边都没拿到结果，都可以换引擎再来。
    // 只有 key 无效这种"再交也不会好"的情况没必要重试同一引擎 —— 但换 Gemini 仍然值得，所以一律 retrySafe。
    throw new VolcAsrError(`volcengine asr http ${res.status} status ${statusCode || "?"}: ${redactKey(message || text, cfg.apiKey).slice(0, 160)}`, true, statusCode || null, res.status);
  }
  const result = parsed["result"] as Record<string, unknown> | undefined;
  const out = typeof result?.["text"] === "string" ? (result["text"] as string).trim() : null;
  // 20000000 却没有 text 字段 ⇒ 形状不对（不是"空文本"）：按拿到了响应但不可用收口，让调用方决定
  if (out === null) throw new VolcAsrError("volcengine asr: success status without result.text", false, statusCode, res.status);
  return { text: out, durationMs, statusCode };
}

/** 按时长折美元（火山回执无金额；单价来自配置的估算值，0 = 不计美元）。 */
export function volcUsdFor(durationMs: number, usdPerHour: number | undefined): number {
  if (!usdPerHour || !Number.isFinite(usdPerHour) || usdPerHour <= 0 || durationMs <= 0) return 0;
  return (durationMs / 3_600_000) * usdPerHour;
}
