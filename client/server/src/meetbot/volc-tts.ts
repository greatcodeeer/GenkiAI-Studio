/**
 * Teams 参会（T351 B 部分 §B6 / §B10）：火山语音合成 2.0 的客户端（单向流式 HTTP）。
 *
 * 2026-11-16 实测过：`POST /api/v3/tts/unidirectional`，资源 `seed-tts-2.0`，与流式识别同一把 key。声音复刻的音色走同一个接口，资源是 `seed-icl-2.0`（`ttsResourceFor`）。回应是一行一个 JSON
 * （`{ code, message, data }`，`data` 是一段 base64 的音频）。首包声音 330 到 460 毫秒到。
 *
 * 两条要守的规矩：
 *   - **日语要显式带语种**：`additions`（JSON 字符串）里写 `explicit_language: "ja"`。不带时接口回 HTTP 200 和成功码，但是没有声音。
 *   - **没有声音就是失败**：不看状态码，看有没有拿到音频。
 *
 * 音频要 24 kHz 单声道 16 位 PCM：机器人脚本把它接进会议的麦克风那条轨。
 * 打断（有人开口）走 `signal`：中止请求，已经交出去的声音由调用方在页面里停掉。
 */
import { randomUUID } from "node:crypto";
import { MEETBOT_DEFAULT_VOICE } from "@genkiai-studio/shared/meetbot";

export const VOLC_TTS_URL = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
export const VOLC_TTS_RESOURCE = "seed-tts-2.0";
/** 声音复刻的音色（「我的声音」）用的资源。同一个接口、同一个请求体，只换这一格（2026-11-19 实测，首包 450 到 900 毫秒）。 */
export const VOLC_TTS_CLONE_RESOURCE = "seed-icl-2.0";

/** 这个音色用哪个资源：火山的音色槽位代号以 `S_` 开头，是声音复刻的音色。别的是预置音色。 */
export function ttsResourceFor(speaker: string): string {
  return speaker.startsWith("S_") ? VOLC_TTS_CLONE_RESOURCE : VOLC_TTS_RESOURCE;
}
/** 调用方没给音色时用的那一个（shared `MEETBOT_VOICES` 的默认项）。 */
export const VOLC_TTS_DEFAULT_SPEAKER = MEETBOT_DEFAULT_VOICE;
export const TTS_SAMPLE_RATE = 24_000;
/** 一次合成的文字上限。更长的由调用方按句切开。 */
export const TTS_TEXT_MAX_CHARS = 1_000;

export class VolcTtsError extends Error {}

export interface VolcTtsRequest {
  apiKey: string;
  text: string;
  /** 这句话的语种（识别给的 `ja-JP` / `zh-CN` / `en-US`，或 null）。只用来判断要不要带日语的语种。 */
  lang?: string | null;
  speaker?: string;
  signal?: AbortSignal;
  /** 每到一段音频就调（24 kHz 单声道 16 位 PCM）。 */
  onAudio: (pcm: Buffer) => void;
  fetchImpl?: typeof fetch;
  url?: string;
}

/** 请求体。日语带显式语种，别的语种不带（实测中文、英语、中英混读都出声）。 */
export function ttsRequestBody(text: string, lang: string | null | undefined, speaker: string): Record<string, unknown> {
  const ja = typeof lang === "string" && lang.toLowerCase().startsWith("ja");
  return {
    user: { uid: "genkiai-meetbot" },
    req_params: {
      text,
      speaker,
      audio_params: { format: "pcm", sample_rate: TTS_SAMPLE_RATE },
      ...(ja ? { additions: JSON.stringify({ explicit_language: "ja" }) } : {}),
    },
  };
}

/** 文字里有没有假名（识别没给语种时用它认日语）。 */
export function looksJapanese(text: string): boolean {
  return /[぀-ヿ]/.test(text);
}

/**
 * 合成一段话。音频一段一段交给 `onAudio`。返回拿到的音频总字节数。
 * 抛 `VolcTtsError`：HTTP 不是 2xx、接口给了错误码、或者一段音频都没有。被 `signal` 中止 ⇒ 抛中止错误（调用方按打断处理）。
 */
export async function synthesizeSpeech(req: VolcTtsRequest): Promise<{ bytes: number; ms: number }> {
  const text = req.text.trim();
  if (!text) throw new VolcTtsError("nothing to say");
  if (text.length > TTS_TEXT_MAX_CHARS) throw new VolcTtsError(`the text is longer than ${TTS_TEXT_MAX_CHARS} characters`);
  const lang = req.lang ?? (looksJapanese(text) ? "ja" : null);
  const speaker = req.speaker ?? VOLC_TTS_DEFAULT_SPEAKER;
  const doFetch = req.fetchImpl ?? fetch;
  const res = await doFetch(req.url ?? VOLC_TTS_URL, {
    method: "POST",
    headers: { "X-Api-Key": req.apiKey, "X-Api-Resource-Id": ttsResourceFor(speaker), "X-Api-Request-Id": randomUUID(), "Content-Type": "application/json" },
    body: JSON.stringify(ttsRequestBody(text, lang, speaker)),
    ...(req.signal ? { signal: req.signal } : {}),
  });
  if (!res.ok || !res.body) throw new VolcTtsError(`speech synthesis failed: HTTP ${res.status}`);
  let bytes = 0;
  let failure: string | null = null;
  const handle = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let j: { code?: unknown; message?: unknown; data?: unknown };
    try {
      j = JSON.parse(trimmed) as typeof j;
    } catch {
      return; // 不是 JSON 的行（不该有）不算数
    }
    // 0 = 这一段正常；20000000 = 整段合成完成。别的码是错误
    if (typeof j.code === "number" && j.code !== 0 && j.code !== 20000000) failure = `code ${j.code}${typeof j.message === "string" && j.message ? `: ${j.message.slice(0, 200)}` : ""}`;
    if (typeof j.data === "string" && j.data) {
      const pcm = Buffer.from(j.data, "base64");
      if (pcm.length > 0) {
        bytes += pcm.length;
        req.onAudio(pcm);
      }
    }
  };
  const decoder = new TextDecoder();
  let buf = "";
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(part, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      handle(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  handle(buf);
  if (failure) throw new VolcTtsError(`speech synthesis failed: ${failure}`);
  if (bytes === 0) throw new VolcTtsError("speech synthesis returned no audio");
  // 24 kHz、16 位、单声道：每毫秒 48 字节
  return { bytes, ms: Math.round(bytes / 48) };
}

/**
 * 把一段要说的话按句切开（每段不超过 `max` 个字），一段一段合成：首段更快出声，打断也更及时。
 * 中日文的句末标点后面直接切；英文的句末标点要后面跟着空白才切（`3.5` 这样的数字不切开）。
 */
export function splitForSpeech(text: string, max = 220): string[] {
  const out: string[] = [];
  let cur = "";
  const flush = (): void => {
    if (cur) out.push(cur);
    cur = "";
  };
  for (const piece of text.replace(/\s+/g, " ").trim().split(/(?<=[。！？；])|(?<=[.!?;])\s+/)) {
    const part = piece.trim();
    if (!part) continue;
    if (cur && cur.length + part.length + 1 > max) flush();
    if (part.length > max) {
      flush();
      for (let i = 0; i < part.length; i += max) out.push(part.slice(i, i + max));
      continue;
    }
    cur += (cur && /[\x21-\x7e]$/.test(cur) ? " " : "") + part;
  }
  flush();
  return out;
}
