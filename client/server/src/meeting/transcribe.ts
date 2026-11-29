/**
 * 会议录音 → 带说话人的会议对话（OpenAI `gpt-4o-transcribe-diarize`）。
 *
 * **接口契约是 2026-07-30 真打过发坐实的**（不是照文档抄的），三件必须记住的事：
 *
 *  1. `chunking_strategy` 对 diarize 模型是**必填**，但只在长音频上暴露 —— 8.5 秒那发不带
 *     也 200，2 分钟就 400 `chunking_strategy is required for diarization models`。所以恒传。
 *  2. 单发**时长**上限 1400 秒（23 分 20 秒），错误信息明确报出这个数。`gpt-4o-transcribe`
 *     同限。要支持 90 分钟的会议，服务端切片是唯一手段。
 *  3. 上一条**不是体积上限的近似**：95 分钟 / 730KB 的小文件同样被拒。当时两次失败样本
 *     （95min/17.9MB、95min/17.6MB）同时差着时长和体积，是"长时长 + 小体积"这一发把
 *     两个变量拆开的 —— 别把这条退回成"文件太大就切"。
 *
 * **这里只负责转写，不负责认人**（2026-07-31 解耦）：返回的说话人是**位置性字母**，
 * 且每段独立 diarize —— 第 2 段的 "A" 与第 1 段的 "A" 无关，拼接处印出段边界让人看得见。
 * 身份是**之后**由 `voiceprint-match.ts` 拿声纹库去认领的（那条路不受 API 的 4 人上限约束）。
 * 本文件只额外导出一个 `probeSpeaker`：后置匹配要的"给一小段音频 + ≤4 候选问这是谁"，
 * 走的就是这里同一条请求路径。
 */
import { readFile, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  DIARIZE_MAX_SEC,
  MEETING_CHUNK_SEC,
  MEETING_HARD_MAX_SEC,
  formatMeetingClock,
  meetingPartHeader,
  mergeDiarizedSegments,
  planMeetingChunks,
  renderDialogue,
  type DialogueTurn,
  type DiarizedSegment,
} from "@genkiai-studio/shared/meeting";
import { createLogger } from "../log.js";
import { withTransientRetry } from "./transient.js";
// ffmpeg/ffprobe 的解析与探时长收敛在 meeting/ffmpeg.ts（声纹归一也用同一份）
import { FFMPEG_FOUND, probeDurationSec, runFfmpeg } from "./ffmpeg.js";
import type { KnownSpeaker } from "./voiceprint.js";

const log = createLogger("meeting-stt");

export const DIARIZE_MODEL = "gpt-4o-transcribe-diarize";
const TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
/** 单段（≤20 分钟）的转写超时。实测 8.5s 的片子 ~3s；20 分钟给足 10 分钟余量。 */
const CHUNK_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 2026-09-17 · 一发 diarize 请求走哪条路：
 *  · `openai`：本机 OpenAI key 直打（主站 / 自建 Studio，行为与从前逐字节一致）；
 *  · `platform`：经平台代理（`/voice/meeting`）。租户 Space 的机器上按方案 B 不存任何 key，从前会议入口在 Space 里恒报「未配置」——
 *    现在与口述同一条路：音频过路到平台，平台拿自己的 key 打 OpenAI，回执形状同 `diarized_json`，下游一个字不用改。
 * 探测（声纹认人）与转写走同一个 transport（`probe` 位只是让平台不过额度闸）。
 */
export type DiarizeTransport =
  | { kind: "openai"; apiKey: string }
  | { kind: "platform"; call: (audio: { base64: string; mime: string }, knownSpeakers: readonly KnownSpeaker[], probe: boolean) => Promise<DiarizedResponse> };

/**
 * 经平台时的切片长度（秒）。那条路一发要在 Cloudflare 的 100 s 内回来（平台上游 90 s、Studio 95 s），20 分钟一段的 diarize 到不了；
 * 5 分钟一段实测量级几十秒。代价是段边界多一些（字母每段重来），但声纹后置匹配本来就按段认人。直打 OpenAI 时仍是 20 分钟一段。
 */
export const MEETING_PLATFORM_CHUNK_SEC = 300;
/** 经平台时单发上传上限（原始字节，与平台 `MEETING_MAX_AUDIO_BYTES` 留裕量）：单段路径不切片直接交原件，超过就先按切片同款转码。 */
const PLATFORM_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export function meetingChunkSecFor(transport: DiarizeTransport): number {
  return transport.kind === "platform" ? MEETING_PLATFORM_CHUNK_SEC : MEETING_CHUNK_SEC;
}

function mimeOf(file: string): string {
  const ext = extname(file).toLowerCase();
  return ext === ".webm" ? "audio/webm" : ext === ".mp3" ? "audio/mpeg" : ext === ".wav" ? "audio/wav" : "audio/mp4";
}


export interface TranscribeResult {
  /** 渲染好的会议对话（`[m:ss] A: …` 一行一句；多段时含段边界标注） */
  dialogue: string;
  turns: DialogueTurn[];
  durationSec: number;
  /** 实际切了几段（1 = 没切片，与不做切片的实现等价） */
  chunkCount: number;
  /** 这次用的切片长度（秒）：直打 20 分钟、经平台 5 分钟 —— 下游重渲染段边界（`renderDialogueByParts`）要拿同一个值算段起点 */
  chunkSec: number;
  /**
   * 某段**没有 diarize 分段、只回了整段文本**时的那段文本（键 = 段号）。
   * 下游若要重渲染整份对话（后置匹配换名字之后），必须拿它把这种段补回去 ——
   * 否则那一段会凭空消失（review #6 minor）。
   */
  fallbackByChunk: Record<number, string>;
}

interface DiarizedResponse {
  text?: string;
  duration?: number;
  segments?: Array<{ text?: string; speaker?: string; start?: number; end?: number }>;
}

/**
 * 切一段出来。**重编码而不是 `-c copy`**：copy 的裁切点受关键帧/容器时间基影响，
 * 边界会漂几百毫秒到几秒，而我们靠 `startSec` 给整段做时间偏移 —— 漂了之后对话时间戳
 * 就是错的。重编码到 m4a/AAC 单声道同时把"容器是否被 API 接受"这件事也定死。
 */
async function cutChunk(file: string, startSec: number, durationSec: number, index: number): Promise<string> {
  const out = join(tmpdir(), `genkiai-meeting-${process.pid}-${Date.now().toString(36)}-${index}.m4a`);
  await runFfmpeg([
    "-v", "error",
    "-y",
    "-ss", String(startSec),
    "-t", String(durationSec),
    "-i", file,
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "aac",
    "-b:a", "24k",
    out,
  ]);
  return out;
}

async function transcribeFile(file: string, transport: DiarizeTransport, knownSpeakers: readonly KnownSpeaker[] = [], probe = false): Promise<DiarizedResponse> {
  const buf = await readFile(file);
  const mime = mimeOf(file);
  // 经平台：音频 base64 过路（平台不落盘），key 一个字不经这台机器
  if (transport.kind === "platform") return transport.call({ base64: buf.toString("base64"), mime }, knownSpeakers, probe);
  const apiKey = transport.apiKey;
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buf)], { type: mime }), basename(file));
  form.append("model", DIARIZE_MODEL);
  form.append("response_format", "diarized_json");
  // 恒传：对 diarize 模型是必填项，只是短音频上服务端不追究（见文件头第 1 条）
  form.append("chunking_strategy", "auto");
  // 已知说话人：**转写本身不再带**（新设计把识别拆到后置匹配去了，见 voiceprint-match.ts）。
  // 这个参数现在只服务于**探测请求**——那条路要的正是"给一小段音频 + ≤4 个候选，问这段是谁"。
  for (const s of knownSpeakers) {
    form.append("known_speaker_names[]", s.name);
    form.append("known_speaker_references[]", s.dataUrl);
  }

  const res = await fetch(TRANSCRIBE_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      /* 非 JSON 错误体：原样带上前 400 字 */
    }
    throw new Error(`transcription failed (HTTP ${res.status}): ${message}`);
  }
  return JSON.parse(text) as DiarizedResponse;
}

/**
 * **说话人探测**：给一小段音频 + ≤4 个候选声纹，问"这段是谁"。
 * 返回响应里出现过的 speaker 名字集合 —— 命中某个候选名 = 这段就是他。
 * 走的是与转写**同一条**请求路径（`chunking_strategy` 之类踩坑换来的必填项只有一处知道）。
 */
export async function probeSpeaker(sliceFile: string, transport: DiarizeTransport, candidates: readonly KnownSpeaker[]): Promise<Set<string>> {
  const res = await transcribeFile(sliceFile, transport, candidates, true);
  return new Set((res.segments ?? []).map((s) => s.speaker).filter((x): x is string => !!x));
}

function toSegments(res: DiarizedResponse): DiarizedSegment[] {
  return (res.segments ?? []).map((s) => ({
    text: s.text ?? "",
    speaker: s.speaker ?? "?",
    start: Number.isFinite(s.start) ? (s.start as number) : 0,
    end: Number.isFinite(s.end) ? (s.end as number) : 0,
  }));
}

/**
 * 转写整场会议。`fallbackDurationSec` 是客户端计时（只在 ffprobe 拿不到时用）。
 * `onProgress` 用于把「第 2/5 段转写中」推给客户端 —— 长会议这里会静默好几分钟。
 * `onRetry` 是**瞬时故障退避**时的通报（review #1 minor）：这一段本来就已经很安静，切片会议
 * 最坏情况是 5 段 × 3 次退避 ≈ 每段 70 秒纯等待 —— 不说一声，用户只会以为它卡死了。
 */
export async function transcribeMeeting(opts: {
  file: string;
  /** 直打 OpenAI 的 key（老调用形状 = `{ kind: "openai", apiKey }`）；给了 `transport` 就以它为准。 */
  apiKey?: string;
  transport?: DiarizeTransport;
  fallbackDurationSec: number;
  onProgress?: (detail: string) => void;
  onRetry?: (attempt: number, waitMs: number, message: string) => void;
}): Promise<TranscribeResult> {
  const { file, fallbackDurationSec, onProgress, onRetry } = opts;
  const transport: DiarizeTransport | null = opts.transport ?? (opts.apiKey ? { kind: "openai", apiKey: opts.apiKey } : null);
  if (!transport) throw new Error("meeting transcription has no transport (no OpenAI key and no platform proxy)");
  const chunkSec = meetingChunkSecFor(transport);
  if (!existsSync(file)) throw new Error(`recording not found: ${file}`);

  const probed = await probeDurationSec(file);
  // ffprobe 失败时客户端报的时长是**唯一**可用的依据，所以它必须站得住：不是有限正数就
  // **拒收而不是猜**（review #4 major）。猜的后果是 `planMeetingChunks(0|NaN)` 返回 0 段 →
  // 走单段路径把整个文件直接上传，那条 90 分钟上限等于不存在。
  if (probed === null && (!Number.isFinite(fallbackDurationSec) || fallbackDurationSec <= 0)) {
    throw new Error("could not determine the recording length (ffprobe failed and the client-reported duration is unusable)");
  }
  const durationSec = probed ?? fallbackDurationSec;
  // 服务端自己也要守 90 分钟上限（review #2 minor）：此前它只活在两端录音器里，旧版客户端
  // 或一帧手搓的 `meeting.submit` 都能塞进任意长音频，服务端照样切片照样逐段转写。
  // **探测值与回退值都过这道闸** —— ffprobe 失败时唯一可用的就是客户端报的时长，
  // 那更不该无条件相信。宽限 60s 的理由见 MEETING_HARD_MAX_SEC。
  if (durationSec > MEETING_HARD_MAX_SEC) {
    throw new Error(
      `this recording is ${formatMeetingClock(durationSec * 1000)} long — over the ${formatMeetingClock(MEETING_HARD_MAX_SEC * 1000)} per-meeting cap`,
    );
  }
  const plan = planMeetingChunks(durationSec, chunkSec);

  // 单段 = 整文件直接上传，一次 ffmpeg 都不动（短会议与"不做切片"逐字节等价）。
  // 经平台且原件超过单发上限（网页端的原始 webm / 不是两端录音器出的 24 kbps）⇒ 先按切片同款转码成 16 kHz 单声道 AAC 再交。
  if (plan.length <= 1) {
    onProgress?.("transcribing");
    let upload = file;
    let temp: string | null = null;
    if (transport.kind === "platform" && (await stat(file)).size > PLATFORM_MAX_UPLOAD_BYTES) {
      if (!FFMPEG_FOUND) throw new Error(`this recording is over the ${Math.round(PLATFORM_MAX_UPLOAD_BYTES / (1024 * 1024))} MB per-request limit for platform transcription and ffmpeg was not found to shrink it`);
      temp = await cutChunk(file, 0, Math.ceil(durationSec) + 1, 0);
      upload = temp;
    }
    try {
      // 与总结轮同一条瞬时重试判据（家族扫描：OpenAI 侧同样会 429/5xx，一次抖动不该报废整场会议）
      const res = await withTransientRetry(() => transcribeFile(upload, transport), { label: "transcribe", ...(onRetry ? { onRetry } : {}) });
      const turns = mergeDiarizedSegments(toSegments(res));
      return {
        dialogue: turns.length ? renderDialogue(turns) : (res.text ?? "").trim(),
        turns,
        durationSec: res.duration ?? durationSec,
        chunkCount: 1,
        chunkSec,
        fallbackByChunk: {},
      };
    } finally {
      if (temp) await unlink(temp).catch(() => {});
    }
  }

  // 走到这里必然 durationSec > chunkSec（直打时 = 必然超过 API 的 DIARIZE_MAX_SEC 线；经平台时 = 超过一发能在时限内回来的长度），
  // 只能切片。没有 ffmpeg 就明说，而不是让 execFile 抛一句光秃秃的 ENOENT。
  if (!FFMPEG_FOUND) {
    throw new Error(
      `this recording is ${formatMeetingClock(durationSec * 1000)} long — over the ${transport.kind === "platform" ? chunkSec : DIARIZE_MAX_SEC}s per-request limit, so it must be split, but ffmpeg was not found`,
    );
  }

  const sections: string[] = [];
  const allTurns: DialogueTurn[] = [];
  const fallbackByChunk: Record<number, string> = {};
  for (const chunk of plan) {
    onProgress?.(`${chunk.index + 1}/${plan.length}`);
    const cut = await cutChunk(file, chunk.startSec, chunk.durationSec, chunk.index);
    try {
      const res = await withTransientRetry(() => transcribeFile(cut, transport), {
        label: `transcribe-chunk-${chunk.index + 1}`,
        ...(onRetry ? { onRetry } : {}),
      });
      // **段号必须随轮带出去**：字母每段重来，后置匹配要靠它区分"第 2 段的 A"与"第 1 段的 A"
      const turns = mergeDiarizedSegments(toSegments(res), chunk.startSec).map((t) => ({ ...t, chunk: chunk.index }));
      allTurns.push(...turns);
      // 段边界如实印出来：跨段说话人标签不保证是同一个人（每段独立 diarize）。
      // **这一行与「匹配后重渲染」共用 `meetingPartHeader`** —— 各拼一份必然漂开。
      const fallback = (res.text ?? "").trim();
      if (turns.length === 0 && fallback) fallbackByChunk[chunk.index] = fallback;
      sections.push(`${meetingPartHeader(chunk.index, plan.length, chunkSec)}\n${turns.length ? renderDialogue(turns) : fallback}`);
    } finally {
      await unlink(cut).catch(() => {
        /* 临时片清理失败不该拖垮整场转写 */
      });
    }
  }

  return { dialogue: sections.join("\n\n"), turns: allTurns, durationSec, chunkCount: plan.length, chunkSec, fallbackByChunk };
}
