/**
 * Teams 参会 ·「我的声音」：把上传的朗读样本转成火山收的形状（单声道 m4a），并量出实测的时长。
 *
 * 两端录出来的容器不一样（web 是 webm/opus 或 mp4，iOS 是 m4a）。火山不收 webm，所以统一转成 m4a/AAC/48 kHz/单声道/128 kbps。
 * **不往下压音质**：训练出来的音色像不像，看的就是这段录音的细节。2026-11-19 被认可的那一版试听，样本是 48 kHz 的 AAC。
 * `-t` 把样本裁到上限（火山只用前 25 秒）。
 * 时长以 ffprobe 的读数为准：客户端报的时长不可信。
 *
 * **上传的字节不可信**，所以转码之前先认容器（`looksLikeAudio`）：只收几种音频容器的文件头。
 * 播放列表、拼接清单、SDP 这类「文本里写着别的地址」的输入不是音频容器，在这里就被拒：ffmpeg 读它们时会去打开里面写的文件或网址。
 * ffmpeg 另外只许用本地文件这一种协议（`-protocol_whitelist file`）。
 */
import { open } from "node:fs/promises";
import { FFMPEG_FOUND, probeDurationSec, runFfmpeg } from "../meeting/ffmpeg.js";

const UNREADABLE = "The recording could not be read. Record again.";
const SERVER_BUSY = "The server is busy. Try again in a moment.";
/**
 * 转码这一步的时限（客户端在等这一发 HTTP）：排队最多 15 秒，转码 15 秒（一段 25 秒的录音转码不到 1 秒），量时长 10 秒。
 * 量时长用的 ffprobe 和 ffmpeg 排同一条队：给它排队的时限和执行的时限。排不到就从队里摘掉（不会在请求结束之后才跑起来，去量一个已经删掉的文件），执行超时就杀掉。
 */
const TRANSCODE_QUEUE_MS = 15_000;
const TRANSCODE_TIMEOUT_MS = 15_000;
const PROBE_QUEUE_MS = 5_000;
const PROBE_TIMEOUT_MS = 5_000;

/**
 * 文件头像不像一个音频容器：WAV（RIFF…WAVE）、MP4 / M4A（第 4 字节起是 `ftyp`）、WebM / Matroska（EBML 头）、Ogg、FLAC、CAF、
 * 带 ID3 标签的 MP3、裸的 MPEG 音频帧或 ADTS AAC（帧同步 0xFFE / 0xFFF）。
 */
export function looksLikeAudio(head: Buffer): boolean {
  if (head.length < 12) return false;
  const ascii = (from: number, to: number): string => head.subarray(from, to).toString("latin1");
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return true;
  if (ascii(4, 8) === "ftyp") return true;
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true;
  if (ascii(0, 4) === "OggS" || ascii(0, 4) === "fLaC" || ascii(0, 4) === "caff") return true;
  if (ascii(0, 3) === "ID3") return true;
  return head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0;
}

export async function normalizeVoiceSample(srcPath: string, outPath: string, maxMs: number): Promise<{ durationMs: number }> {
  if (!FFMPEG_FOUND) throw new Error("ffmpeg is not installed on the server, so the recording cannot be prepared");
  const head = Buffer.alloc(16);
  const file = await open(srcPath, "r");
  let got = 0;
  try {
    got = (await file.read(head, 0, head.length, 0)).bytesRead;
  } finally {
    await file.close();
  }
  if (!looksLikeAudio(head.subarray(0, got))) throw new Error(UNREADABLE);
  try {
    await runFfmpeg(["-v", "error", "-y", "-protocol_whitelist", "file", "-i", srcPath, "-t", String(maxMs / 1000), "-vn", "-ac", "1", "-ar", "48000", "-c:a", "aac", "-b:a", "128k", outPath], { timeoutMs: TRANSCODE_TIMEOUT_MS, queueTimeoutMs: TRANSCODE_QUEUE_MS });
  } catch (err) {
    // 排不到、或者跑到时限被杀：是服务器忙，不是录音有问题（不让人白白重录）
    const e = err as { code?: unknown; killed?: unknown } | null;
    if (e?.code === "FFMPEG_BUSY" || e?.killed === true) throw new Error(SERVER_BUSY);
    // ffmpeg 的原话带着服务器上的路径，不给人看
    throw new Error(UNREADABLE);
  }
  let sec: number | null;
  try {
    sec = await probeDurationSec(outPath, { timeoutMs: PROBE_TIMEOUT_MS, queueTimeoutMs: PROBE_QUEUE_MS });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "FFMPEG_BUSY" || code === "FFMPEG_TIMEOUT") throw new Error(SERVER_BUSY);
    throw new Error(UNREADABLE);
  }
  if (sec === null) throw new Error(UNREADABLE);
  return { durationMs: Math.round(sec * 1000) };
}
