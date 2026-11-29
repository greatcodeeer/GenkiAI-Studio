/**
 * 2026-09-09 · **单人口述转写**（Ethan 拍板：口述换 Gemini 3.x Flash，会议那条 diarize 链不动）。
 *
 * 两个入口共用这一条：
 *   · 席位房录音（`meeting/pipeline.ts` 的 staff 短路径 —— "对席位说话就是口述一条消息，不是开会"）；
 *   · iOS 输入框空着时长按录的那一段（`/api/projects/<id>/voice/dictate`，转写完只落进输入框）。
 *
 * 转写本身在**平台**（根仓 `src/service/voice-api.ts`）：网关 key 全平台一处赋值，Studio 一个字都不存，
 * 租户 Space 与主站走同一条已认证通道、记同一份每日预算台账。这里只负责把音频弄小、编码、交上去。
 *
 * 音频不落库、不进日志：临时文件用完即删，日志只有时长 / 字节 / 字数。
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { MEETING_BITRATE, MEETING_SAMPLE_RATE } from "@genkiai-studio/shared/meeting";
import { FFMPEG_FOUND, runFfmpeg } from "../meeting/ffmpeg.js";
import { createLogger } from "../log.js";
import { VoicePlatformError, type VoicePlatformClient, type VoicePlatformUser } from "./platform.js";

const log = createLogger("dictate");

/** 一段口述的上限（毫秒）。比会议短得多是故意的：口述是"说一句话"，不是"开一场会"。 */
export const DICTATION_MAX_MS = 10 * 60 * 1000;
/**
 * 5-1 · 转码硬解码上限（秒），作为 ffmpeg **输出端** `-t` 封顶 —— 与 `DICTATION_MAX_MS`（10 分钟）同值，
 * 既不截断任何合法口述，又让恶意的多小时上传（25 MiB 体积上限内 ~2.4 小时）只被解码到这一截就停，而不是整条转码。
 */
export const DICTATION_MAX_SEC = DICTATION_MAX_MS / 1000;
/**
 * 小于这个大小就**原样交上去**，不再过一遍 ffmpeg。两端的录音本来就是 16 kHz / 单声道 / ~24 kbps
 * （`MEETING_SAMPLE_RATE` / `MEETING_BITRATE`），1.5 MB ≈ 8 分钟 —— 常规口述全落在这一档，
 * 省掉的是一次几百毫秒到一两秒的转码延迟，而口述这条链是要"松手就出字"的。
 */
export const DICTATION_REENCODE_OVER_BYTES = 1_500_000;
/**
 * 交给平台的上限（与根仓 `TRANSCRIBE_MAX_AUDIO_BYTES` 同值）。正常路径够不到它：两端录的是 ~24 kbps，
 * 8 MB ≈ 45 分钟，而口述本身还有 `DICTATION_MAX_MS` 十分钟的上限。真正会撞到的是"这台机器没有 ffmpeg
 * 且原件很大"——那时要给一句人话，而不是把平台的 413「body too large」翻译成一句 502。
 */
export const DICTATION_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
/**
 * 2026-10-08 · R8-CQ-1：同一个用户同时在转的口述上限（与平台 `VOICE_MAX_INFLIGHT_DICTATION_DEFAULT` 同值）。超出 ⇒ 429 `dictation_inflight`
 * （`VoicePlatformError`，http.ts 的 handleDictate 原样回状态码）—— 在本机就挡掉，不读文件、不起 ffmpeg、不打平台。
 * 按**回执**计：同一张回执（takeId）的并发重试共用一格 —— 平台本来就把它们并成一次执行、只记一笔；没带回执的老请求每发各占一格。
 */
export const DICTATION_MAX_INFLIGHT_PER_USER = 2;
/** 同一张回执同时最多并进几发（断线重试的正常量级是一两发；再多只是白占本机内存与上行）。 */
const DICTATION_MAX_JOINED_PER_TAKE = 8;
/** 转码排不到 ffmpeg 格子时最多等多久（口述要「松手就出字」，宁可回一句稍后再试也不干等）。 */
const DICTATION_FFMPEG_QUEUE_MS = 15_000;

/** userId → (回执 id / 单发键 → 并进的请求数)：此刻在转的口述。 */
const inflight = new Map<string, Map<string, number>>();

const MIME_BY_EXT: Record<string, string> = {
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".caf": "audio/x-caf",
};

/** 文件名 → 音频 mime（认不出按 m4a：两端录音器出的就是它）。 */
export function dictationMime(file: string): string {
  return MIME_BY_EXT[extname(file).toLowerCase()] ?? "audio/mp4";
}

/** 转成 16 kHz 单声道 AAC —— 只在原件偏大时走这一步。失败不抛：退回原件让上游自己判大小（`busy` = 排不到 ffmpeg 格子才退回的）。 */
async function shrink(file: string): Promise<{ path: string; mime: string; temp: boolean; busy?: true }> {
  // 随机段同 http.ts 那条：pid + 毫秒在并发两发时会撞，撞了就是互相删对方的转码产物
  const out = join(tmpdir(), `genkiai-dictation-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.m4a`);
  try {
    // 5-1 · `-t DICTATION_MAX_SEC` 作为**输出端**选项（在 `-i file` 之后）：ffmpeg 解码到该时长即停，不再把整条（可能多小时的）输入转码完。
    //        再加一道进程超时兜底（见 meeting/ffmpeg.ts）。
    // 2026-10-08 · 与会议切片 / 声纹共用 ffmpeg 并发闸；排不到格子不干等，退回原件（超出上传上限时由调用方回 503 稍后再试）
    await runFfmpeg(["-v", "error", "-y", "-i", file, "-t", String(DICTATION_MAX_SEC), "-vn", "-ac", "1", "-ar", String(MEETING_SAMPLE_RATE), "-c:a", "aac", "-b:a", String(MEETING_BITRATE), out], { timeoutMs: 300_000, queueTimeoutMs: DICTATION_FFMPEG_QUEUE_MS });
    return { path: out, mime: "audio/mp4", temp: true };
  } catch (err) {
    const busy = (err as { code?: unknown }).code === "FFMPEG_BUSY";
    log.warn(busy ? "dictation re-encode skipped (ffmpeg busy) — sending the original file" : "dictation re-encode failed — sending the original file", { err: String(err).slice(0, 200) });
    return { path: file, mime: dictationMime(file), temp: false, ...(busy ? { busy: true as const } : {}) };
  }
}

/** 此刻这个用户再交一段（带这张回执）会不会被在途上限拒（http.ts 可在收上传之前先问一句，省掉白收的那份字节）。 */
export function dictationBusy(userId: string, takeId?: string): boolean {
  const mine = inflight.get(userId);
  if (!mine) return false;
  const joined = takeId ? mine.get(takeId) : undefined;
  return joined === undefined ? mine.size >= DICTATION_MAX_INFLIGHT_PER_USER : joined >= DICTATION_MAX_JOINED_PER_TAKE;
}

/**
 * 一段音频 → 文本。空白录音（全静音 / 没录到）回空串，由调用方决定怎么说这句话 ——
 * 这里不替他们编一句"没听清"。`onUpstream` 收平台往返的耗时（失败也报）：HTTP 路由拿它把慢行拆成上游与本地（T306）。
 */
export async function transcribeDictation(opts: { file: string; user: VoicePlatformUser; platform: VoicePlatformClient | null; takeId?: string; onUpstream?: (ms: number) => void }): Promise<string> {
  const { platform } = opts;
  if (!platform) throw new VoicePlatformError(503, "voice_platform", "Dictation is unavailable: this Studio has no platform voice service configured.");
  // 2026-10-08 · R8-CQ-1：每人在途上限 —— 「查 + 占」同步完成（单线程下不可被插队），收口在 finally 里还格子
  const userId = opts.user.id;
  if (dictationBusy(userId, opts.takeId)) {
    const open = inflight.get(userId)?.size ?? 0;
    throw new VoicePlatformError(429, "dictation_inflight", `${open} of your recordings are still being transcribed (limit ${DICTATION_MAX_INFLIGHT_PER_USER} at a time). Your recording is kept — try again when one of them finishes.`);
  }
  const slot = opts.takeId ?? `once:${randomBytes(8).toString("hex")}`;
  const mine = inflight.get(userId) ?? new Map<string, number>();
  inflight.set(userId, mine);
  mine.set(slot, (mine.get(slot) ?? 0) + 1);
  try {
    return await transcribeAdmitted(opts, platform);
  } finally {
    const left = (mine.get(slot) ?? 1) - 1;
    if (left > 0) mine.set(slot, left);
    else mine.delete(slot);
    if (mine.size === 0 && inflight.get(userId) === mine) inflight.delete(userId);
  }
}

async function transcribeAdmitted(opts: { file: string; user: VoicePlatformUser; takeId?: string; onUpstream?: (ms: number) => void }, platform: VoicePlatformClient): Promise<string> {
  const t0 = Date.now();
  const raw = await readFile(opts.file);
  let source: { path: string; mime: string; temp: boolean; busy?: true } = { path: opts.file, mime: dictationMime(opts.file), temp: false };
  if (raw.length > DICTATION_REENCODE_OVER_BYTES && FFMPEG_FOUND) source = await shrink(opts.file);
  const bytes = source.temp ? await readFile(source.path) : raw;
  // 交上去之前先自己判一次大小：平台那边超限回的是 413「body too large」，顺着 op() 会变成一句
  // 与用户无关的 502 措辞。这里先说人话（多半只发生在这台机器没有 ffmpeg、原件又很大的时候）。
  if (bytes.length > DICTATION_MAX_UPLOAD_BYTES) {
    if (source.temp) await unlink(source.path).catch(() => {});
    // 原件过大只是因为 ffmpeg 一时排不到格子 ⇒ 不是「太长」，是「稍后再试」（同一张回执重来即可）
    if (source.busy) throw new VoicePlatformError(503, "dictation_busy", "Studio is busy converting other recordings. Your recording is kept — try again in a moment.");
    throw new VoicePlatformError(413, "dictation_too_large", `That recording is too long to transcribe in one go (${Math.round(bytes.length / (1024 * 1024))} MB after re-encoding).`);
  }
  try {
    const take = opts.takeId ? { id: opts.takeId, digest: createHash("sha256").update(raw).digest("hex") } : undefined;
    // T306 · 平台往返单独计时：`ms` 是这一段的全程（读体 + 转码 + 往返），`upstreamMs` 只是往返
    const tUp = Date.now();
    let upstreamMs = 0;
    const out = await platform.transcribe(opts.user, { base64: bytes.toString("base64"), mime: source.mime }, take).finally(() => {
      upstreamMs = Date.now() - tUp;
      opts.onUpstream?.(upstreamMs);
    });
    log.info("dictation transcribed", { bytes: bytes.length, chars: out.text.length, ms: Date.now() - t0, upstreamMs, usd: Number(out.usd.toFixed(6)), spentUsd: Number(out.budget.spentUsd.toFixed(4)) });
    return out.text;
  } finally {
    if (source.temp) await unlink(source.path).catch(() => {});
  }
}
