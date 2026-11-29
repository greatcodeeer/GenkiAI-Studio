/**
 * Teams 参会 ·「我的声音」：火山声音复刻的客户端（把一段朗读样本训练进一个音色槽位）。
 *
 * 2026-11-19 实测过：`POST /api/v3/tts/voice_clone`，与语音合成同一把 key（`X-Api-Key`）。训练同步返回，11 到 15 秒。
 * 回应里带一段用新音色合成的试听（`demo_audio`，签名链接，24 kHz 单声道 16 位 wav）。
 *
 * 要守的规矩：
 *   - **样本的语种要和 `language` 一致**：中文样本配英语的 `language` 回 `45001122`（没有检测到人声）。
 *   - **试听要自己挑**：`speaker_status` 里有两项，`model_type` 5（或 4）是复刻 2.0 的效果，1 是旧模型的。顶层的 `demo_audio` 不保证是哪一项。
 *   - **试听的文本按样本的语种读**：中文样本配日语的试听文本，汉字会被读成中文。所以试听文本用和样本同一语种的。
 *   - 训练好的音色用语音合成的接口出声，资源是 `seed-icl-2.0`（`volc-tts.ts` 的 `ttsResourceFor`）。
 *
 * 槽位代号（`S_…`）是在火山控制台买的，一个槽位放一个人的音色，能重训 15 次，新的盖掉旧的。
 */
import { randomUUID } from "node:crypto";
import type { MeetBotVoiceLang } from "@genkiai-studio/shared/meetbot";

export const VOLC_CLONE_URL = "https://openspeech.bytedance.com/api/v3/tts/voice_clone";
/**
 * 训练的时限。实测 11 到 15 秒，给三倍。不给更多：客户端在等这一发 HTTP（中间还隔着 100 秒上限的代理），
 * 转码、训练、取试听三步加起来要在它超时之前回完（`my-voice.ts` 的三个时限合计约 90 秒）。
 */
export const VOLC_CLONE_TIMEOUT_MS = 45_000;
/** 取试听的时限。取不到不算训练失败。 */
export const VOLC_CLONE_DEMO_TIMEOUT_MS = 10_000;
/** 试听音频的字节上限（实测 0.4 到 0.8 MB）。 */
export const VOLC_CLONE_DEMO_CAP_BYTES = 8 * 1024 * 1024;

const LANG_CODE: Readonly<Record<MeetBotVoiceLang, number>> = { zh: 0, en: 1, ja: 2 };

/** 训练之后的试听文本（和样本同一语种，4 到 300 个字）。它不是朗读的那一段：这样听得出音色说新句子时像不像。 */
export const VOLC_CLONE_DEMO_TEXT: Readonly<Record<MeetBotVoiceLang, string>> = {
  zh: "大家好，这是用你的声音合成的一段试听。明天上午十点我们开项目周会，请大家提前看一下文档。",
  en: "Hello everyone, this is a short preview made with your voice. Our weekly project meeting starts at ten tomorrow morning.",
  ja: "みなさん、こんにちは。これはあなたの声で合成した試聴用の音声です。明日の午前十時から定例会議を始めます。",
};

/**
 * 训练失败的原因。`message` 直接给录音的人看。
 *   misread       读的和给的那一段对不上
 *   quality       听不清：噪声大、人声弱、没有检测到人声、转码不了
 *   rejected      火山的审核或声纹检测没有通过
 *   no_trainings  这个槽位的训练次数用完了
 *   no_slot       火山说没有这个槽位（配置里写错了，或者它被退订了）。换一个槽位可能就行
 *   unavailable   这把 key 没有声音复刻的权限
 *   upstream      火山那边出错或者没有回应（可以重试）
 */
export type VolcCloneFailure = "misread" | "quality" | "rejected" | "no_trainings" | "no_slot" | "unavailable" | "upstream";

export class VolcCloneError extends Error {
  constructor(
    readonly failure: VolcCloneFailure,
    message: string,
    /** 火山的错误码（没有 ⇒ 0）。只进日志。 */
    readonly upstreamCode = 0,
    /**
     * 火山有没有明确地拒掉这一次（见 `cloneRejected`）。true ⇒ 槽位里还是原来的声音。
     * false ⇒ 不知道：请求可能已经到了火山、还在训练，槽位可能已经被盖掉，也可能过一会儿才被盖掉。
     */
    readonly rejected = false,
  ) {
    super(message);
    this.name = "VolcCloneError";
  }
}

const FAILURE_TEXT: Readonly<Record<VolcCloneFailure, string>> = {
  misread: "The recording does not match the text. Read the text as shown and record again.",
  quality: "The recording is not clear enough. Record again in a quiet room, closer to the microphone.",
  rejected: "The speech service did not accept this recording. Record again with your own voice.",
  no_trainings: "This voice cannot be recorded again: all its recordings are used.",
  no_slot: "This voice slot is not available. Record again to use another one.",
  unavailable: "Voice cloning is not available on this Studio.",
  upstream: "The speech service could not create the voice. Try again in a moment.",
};

/** 火山的错误码归成上面七类。不认识的码算上游错误（可重试）。 */
export function cloneFailureOf(code: number, httpStatus: number): VolcCloneFailure {
  if (code === 45001109) return "misread";
  if (code === 45001102 || code === 45001105 || code === 45001108 || code === 45001112 || code === 45001113 || code === 45001114 || code === 45001122) return "quality";
  if (code === 45001104 || code === 45001124 || code === 45001127 || code === 45001128) return "rejected";
  if (code === 45001123) return "no_trainings";
  if (code === 45001107) return "no_slot";
  if (code === 45000030 || httpStatus === 401 || httpStatus === 403) return "unavailable";
  return "upstream";
}

/**
 * 这个回应算不算「火山明确拒了」。认得的失败（读错、听不清、被拒、次数用完、没有这个槽位、不可用）算。
 * 不认得的：要**火山自己的回应**（JSON，带一个非 0 的错误码）而且是 HTTP 4xx 才算（请求没被接受）。
 * 别的都不算，那一头可能已经动了槽位：5xx、不成功也不报错的 2xx（比如还在训练）、不是 JSON 或没有错误码的 4xx（中间的网关回的 408 / 429 页，请求可能已经到了火山）。
 * 「不可用」里有一种只看 HTTP 状态（401 / 403）：它不管是谁回的都算拒了，没有通过鉴权的请求不会被拿去训练。
 * `providerCode` 是回应里的错误码（没有、或者回应读不懂 ⇒ 0）。
 */
export function cloneRejected(failure: VolcCloneFailure, httpStatus: number, providerCode: number): boolean {
  return failure !== "upstream" || (providerCode !== 0 && httpStatus >= 400 && httpStatus < 500);
}

export interface VolcCloneRequest {
  apiKey: string;
  /** 槽位代号（`S_…`）。 */
  speaker: string;
  audio: Buffer;
  /** 样本的容器。服务端先把上传的样本转成 m4a，所以这里总是它。 */
  format: "m4a" | "wav" | "mp3";
  lang: MeetBotVoiceLang;
  /** 朗读的那一段。火山拿它核对样本。 */
  text: string;
  fetchImpl?: typeof fetch;
  url?: string;
  timeoutMs?: number;
}

export interface VolcCloneResult {
  /** 这个槽位还能训练几次。回应里没有这个数 ⇒ null。 */
  trainingsLeft: number | null;
  /** 试听音频的链接（一小时内有效）。没有 ⇒ null。 */
  demoUrl: string | null;
}

/** 请求体。降噪不开：2026-11-19 试过，不降噪的效果可以接受，降噪会损失声音的细节。 */
export function cloneRequestBody(req: Pick<VolcCloneRequest, "speaker" | "audio" | "format" | "lang" | "text">): Record<string, unknown> {
  return {
    speaker_id: req.speaker,
    audio: { data: req.audio.toString("base64"), format: req.format },
    text: req.text,
    language: LANG_CODE[req.lang],
    extra_params: { demo_text: VOLC_CLONE_DEMO_TEXT[req.lang], enable_audio_denoise: false },
  };
}

/** 从回应里挑复刻 2.0 的那一段试听。 */
export function cloneDemoUrl(body: Record<string, unknown>): string | null {
  const list = Array.isArray(body["speaker_status"]) ? (body["speaker_status"] as Array<Record<string, unknown>>) : [];
  const pick = list.find((x) => x?.["model_type"] === 5) ?? list.find((x) => x?.["model_type"] === 4);
  const url = pick ? pick["demo_audio"] : body["demo_audio"];
  return typeof url === "string" && /^https:\/\//.test(url) ? url : null;
}

/**
 * 训练一次。成功 ⇒ 这个槽位里现在是这段样本的音色（之前的被盖掉）。
 * 失败抛 `VolcCloneError`。
 */
export async function trainVoice(req: VolcCloneRequest): Promise<VolcCloneResult> {
  const doFetch = req.fetchImpl ?? fetch;
  let res: Response;
  let raw: string;
  try {
    res = await doFetch(req.url ?? VOLC_CLONE_URL, {
      method: "POST",
      headers: { "X-Api-Key": req.apiKey, "X-Api-Request-Id": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify(cloneRequestBody(req)),
      signal: AbortSignal.timeout(req.timeoutMs ?? VOLC_CLONE_TIMEOUT_MS),
    });
    raw = await res.text();
  } catch {
    throw new VolcCloneError("upstream", FAILURE_TEXT.upstream);
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    /* 不是 JSON：按上游错误处理 */
  }
  const code = typeof body["code"] === "number" ? body["code"] : 0;
  // 成功的回应没有 `code`（或者是 0），HTTP 是 200，`status` 是 2（训练成功）或 4（已激活）
  const status = body["status"];
  if (!res.ok || code !== 0 || !(status === 2 || status === 4)) {
    const failure = cloneFailureOf(code, res.status);
    throw new VolcCloneError(failure, FAILURE_TEXT[failure], code, cloneRejected(failure, res.status, code));
  }
  const left = body["available_training_times"];
  return { trainingsLeft: typeof left === "number" && Number.isFinite(left) ? Math.max(0, Math.floor(left)) : null, demoUrl: cloneDemoUrl(body) };
}

/**
 * 取试听音频。只认火山给的 https 链接，有字节上限。取不到抛错（调用方当「没有试听」处理，训练本身已经成功）。
 * 上限是边读边数的：回应没报长度（或者报小了）时，超过上限就当场掐掉，不先把整个回应读进内存。
 */
export async function fetchCloneDemo(url: string, opts: { fetchImpl?: typeof fetch; capBytes?: number; timeoutMs?: number } = {}): Promise<Buffer> {
  const cap = opts.capBytes ?? VOLC_CLONE_DEMO_CAP_BYTES;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? VOLC_CLONE_DEMO_TIMEOUT_MS);
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { signal: abort.signal });
    if (!res.ok) throw new Error(`the preview audio could not be fetched: HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > cap) throw new Error("the preview audio is too large");
    if (!res.body) throw new Error("the preview audio is empty or too large");
    const parts: Buffer[] = [];
    let bytes = 0;
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += part.byteLength;
      if (bytes > cap) {
        abort.abort();
        throw new Error("the preview audio is too large");
      }
      parts.push(Buffer.from(part));
    }
    if (bytes === 0) throw new Error("the preview audio is empty or too large");
    return Buffer.concat(parts, bytes);
  } finally {
    clearTimeout(timer);
  }
}
