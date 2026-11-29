/**
 * 声纹（说话人匹配）的服务端半边 —— 参考音频的归一化落盘 + 转写时的 data URL 装配。
 *
 * ## 为什么要重编码而不是直接存上传的那份
 * 参考音频**每场会议的每一段**都要重发一次（90 分钟切 5 段 = 发 5 遍）。两端录出来的容器
 * 五花八门（web 是 webm/opus，iOS 是 m4a/AAC），而 API 对参考样本的要求是"2~10 秒 + 与
 * `file` 相同的输入格式"。统一重编码到 m4a/AAC/16k/单声道，一次把"格式是否被接受"和
 * "体积是否够小"两件事都定死；顺带 `-t` 硬裁到 10 秒上限，不用指望客户端算得准。
 *
 * ## 时长以 ffprobe 为准
 * 客户端报的时长只用于录制时的即时提示。真正决定"这段样本合不合法"的是服务端 ffprobe ——
 * 上传的东西不可信，而 <2 秒会被 API 直接拒（那时已经在一场会议中间了）。
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { VOICEPRINT_MAX_MS, VOICEPRINT_MIN_MS } from "@genkiai-studio/shared/meeting";
import { createLogger } from "../log.js";
import { FFMPEG_FOUND, probeDurationSec, runFfmpeg } from "./ffmpeg.js";

const log = createLogger("voiceprint");

/** 归一化之后的容器/编码 —— 与切片产物一致（那条路已经被真打过发坐实）。 */
const NORMALIZED_EXT = "m4a";
const NORMALIZED_MIME = "audio/mp4";

/** 送给探测请求的一个已知说话人。 */
export interface KnownSpeaker {
  /** 送给 API 的 speaker name —— **同一发请求里必须唯一**（回读命中就靠它）。
   *  它不一定等于声纹的显示名：重名时调用方会加后缀消歧，再按标签映射回真名。 */
  name: string;
  /** `data:audio/mp4;base64,…` —— API 要的就是 data URL，不是 multipart 文件 */
  dataUrl: string;
}

/** 参考音频的落盘目录 —— **按 team 分**（库就是按 team 存的，见 `types.ts` 的 VoicePrint）。 */
export function voicePrintDir(dataDir: string, teamId: string): string {
  return resolve(dataDir, "voiceprints", teamId);
}

/**
 * 把刚上传的样本归一化到声纹目录，返回落盘路径与**实测**时长。
 * 时长不在 [2s, 10s] 窗口内 → 抛错（调用方转成给人看的话）。
 */
export async function enrollVoicePrintAudio(opts: {
  srcPath: string;
  dataDir: string;
  teamId: string;
  id: string;
}): Promise<{ audioPath: string; durationMs: number }> {
  const { srcPath, dataDir, teamId, id } = opts;
  if (!existsSync(srcPath)) throw new Error("the uploaded voice sample could not be found");
  if (!FFMPEG_FOUND) throw new Error("ffmpeg is not installed on the server, so voice samples cannot be normalized");

  const dir = voicePrintDir(dataDir, teamId);
  await mkdir(dir, { recursive: true });
  const audioPath = resolve(dir, `${id}.${NORMALIZED_EXT}`);

  // `-t` 硬裁到上限：录长了就取前 10 秒，而不是整条拒收（人已经录完了，别让他重来）
  await runFfmpeg([
    "-v", "error",
    "-y",
    "-i", srcPath,
    "-t", String(VOICEPRINT_MAX_MS / 1000),
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "aac",
    "-b:a", "24k",
    audioPath,
  ]);

  const sec = await probeDurationSec(audioPath);
  if (sec === null) {
    await rm(audioPath, { force: true });
    throw new Error("the voice sample could not be read back after conversion");
  }
  const durationMs = Math.round(sec * 1000);
  // 下限只能拒 —— API 对 <2 秒的参考样本直接报错，放它进库等于埋一颗会议中途才炸的雷
  if (durationMs < VOICEPRINT_MIN_MS) {
    await rm(audioPath, { force: true });
    throw new Error(`the voice sample is only ${(durationMs / 1000).toFixed(1)}s — it must be at least ${VOICEPRINT_MIN_MS / 1000}s`);
  }
  log.info("voice print enrolled", { teamId, id, durationMs });
  return { audioPath, durationMs };
}

/**
 * 删 team 时把该 team 的整个声纹目录回收（源自 review #1 major，随作用域一起从项目挪到 team）。
 *
 * **必须显式做**：`deleteTeam` 清的是库里的行，而归一化后的样本落在
 * `dataDir/voiceprints/<teamId>` —— 是**另一棵树**，没有任何一条删除路径会顺带碰到它。
 * 漏了它的后果不是"多几个文件"：那是**人的录音**在组解散之后继续留在盘上。
 */
export async function removeTeamVoicePrints(dataDir: string, teamId: string): Promise<void> {
  const dir = voicePrintDir(dataDir, teamId);
  await rm(dir, { recursive: true, force: true }).catch((err: unknown) => {
    log.warn("failed to delete a team's voice print directory", { teamId, dir, err: String(err) });
  });
}

/**
 * 删掉一份声纹相关的音频文件（归一化产物，或**注册用完之后的原始上传**）。
 *
 * 原始上传那一半是 review #2 major 抓到的：注册会产生**两份拷贝** —— 客户端传上来的原件
 * （`voiceprints/<teamId>/<id>.raw`）和归一化后的那份（`<id>.m4a`）。删声纹时只收后者的话，
 * **人的原始录音会一直留在盘上**（注册失败时更糟：连一行记录都没有，谁也不知道它在那）。
 * 与会议录音刻意不同：那份留着是为了「重新处理」把手，声纹样本归一化完就再也用不到了。
 */
export async function removeVoicePrintAudio(audioPath: string): Promise<void> {
  await rm(audioPath, { force: true }).catch((err: unknown) => {
    log.warn("failed to delete a voice print audio file", { audioPath, err: String(err) });
  });
}

/**
 * 把选中的声纹装成转写请求要的 `KnownSpeaker[]`。
 *
 * **读不出来的那条跳过而不是整场失败**（文件被手工删了/盘坏了）：少一个已知说话人只是
 * 那个人退回位置性标签，而整场会议报错意味着一段无法二次录制的录音白录了。
 */
export async function loadKnownSpeakers(
  rows: ReadonlyArray<{ id: string; name: string; audioPath: string; probeLabel?: string }>,
): Promise<KnownSpeaker[]> {
  const out: KnownSpeaker[] = [];
  for (const row of rows) {
    try {
      const buf = await readFile(row.audioPath);
      // `probeLabel` 优先：**一发请求里的 name 必须互不相同**（API 靠它回读命中），
      // 而合并多个组的候选池时两个组各有一个"Ethan"完全合法 —— 消歧由调用方负责。
      out.push({ name: row.probeLabel ?? row.name, dataUrl: `data:${NORMALIZED_MIME};base64,${buf.toString("base64")}` });
    } catch (err) {
      log.warn("skipping a voice print whose audio could not be read", { id: row.id, name: row.name, err: String(err) });
    }
  }
  return out;
}
