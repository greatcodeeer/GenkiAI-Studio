/**
 * **后置说话人匹配** —— 转写与身份识别解耦（Ethan 2026-07-31 拍板的新设计）。
 *
 * ## 为什么不再把声纹塞进转写请求
 * 旧做法是把 `known_speaker_names[]` / `known_speaker_references[]` 带进每一段转写 ——
 * 能用，但被 API 的**4 人硬上限**锁死：注册再多也只能带 4 个进去，于是 UI 上不得不让人
 * "开会前勾选本场带谁"，会议流程凭空多一步。
 *
 * 新做法把两件事拆开：
 *  1. **转写照常跑**（不带任何声纹）→ 拿到位置性标签 A/B/C/D/E…，**数量不受限**；
 *  2. **拿到标签之后再去和声纹库匹配**：给每个标签切一小段它自己的音频，用同一个 API
 *     分批（每批 ≤4 个）去问"这段是谁"，命中即认领。
 *
 * 于是**声纹库可以有任意多人**：4 这个数字只约束"一次探测带几个候选"，而探测可以多跑几轮。
 * 代价是额外的小请求（标签数 × ⌈N/4⌉），每发都只有几秒音频。
 *
 * ## 为什么这条路成立（而不是需要本地声纹模型）
 * diarize 的响应里**没有声纹特征**（只有 speaker 标签 + 文本 + 时间戳），所以"拿返回结果
 * 自己算相似度"是做不到的。但**同一个 API 本身就是一个匹配器** —— 给它一段音频和几个候选
 * 参考，它会直接把段落标成候选的名字。把它当匹配器用，就不必引入任何新依赖。
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { VOICEPRINT_PROBE_BATCH } from "@genkiai-studio/shared/meeting";
import type { DialogueTurn } from "@genkiai-studio/shared/meeting";
import { createLogger } from "../log.js";
import { FFMPEG_FOUND, runFfmpeg } from "./ffmpeg.js";
import { loadKnownSpeakers, type KnownSpeaker } from "./voiceprint.js";

const log = createLogger("voiceprint-match");

/** 探测切片的长度上限（秒）：够模型判断，又不至于让每发探测变大。 */
const PROBE_MAX_SEC = 8;
/** 探测切片的长度下限（秒）：太短的片子判不准，宁可跳过这个标签。 */
const PROBE_MIN_SEC = 1.5;

export interface VoicePrintRef {
  id: string;
  /** 这条声纹属于谁 —— **认领按它收**（见下面那段说明）。 */
  userId: string;
  /** 纪要里显示的名字（成员的当前显示名；账号没了才退回入库快照）。**不保证唯一**。 */
  name: string;
  audioPath: string;
}

/**
 * `(段号, 说话人标签)` → 认领到的声纹（没认领到就不在表里）。
 *
 * **键必须带段号**：转写的字母是位置性的、**每段重来**（`transcribe.ts` 文件头明写着这条），
 * 只按字母做键的话，第 1 段认出来的人会被套到后面每一段的同名字母上 —— 那比不认更糟，
 * 是张冠李戴（review #4 major）。
 */
export type SpeakerMatches = Map<string, VoicePrintRef>;

/** 匹配键：段号 + 标签。渲染不看它，只有这张表用。 */
function turnKey(t: { speaker: string; chunk?: number }): string {
  return `${t.chunk ?? 0}\u0000${t.speaker}`;
}

/**
 * 把某个标签说得最久的那一段挑出来（信号最好的一段），作为探测切片。
 *
 * `DialogueTurn` 只有 `startSec`（合并后的发言起点），没有终点 —— 时长用**下一轮的起点**估：
 * 相邻两轮之间就是这一轮说话的时间。最后一轮没有下一轮，给它一个满长度，ffmpeg 到文件尾
 * 自然截断（`-t` 超出不会报错）。
 */
function bestSliceFor(turns: readonly DialogueTurn[], key: string): { startSec: number; durationSec: number } | null {
  let best: { startSec: number; durationSec: number } | null = null;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    if (turnKey(t) !== key) continue;
    const next = turns[i + 1];
    const span = next ? Math.max(0, next.startSec - t.startSec) : PROBE_MAX_SEC;
    if (span < PROBE_MIN_SEC) continue;
    const durationSec = Math.min(span, PROBE_MAX_SEC);
    if (!best || durationSec > best.durationSec) best = { startSec: t.startSec, durationSec };
  }
  return best;
}

/**
 * 后置匹配：给每个说话人标签认领一个声纹。
 *
 * `probe` 由调用方注入（就是 transcribe 那条发请求的路）——**这里不自己拼 HTTP**，
 * 转写请求的形状（chunking_strategy 之类踩坑换来的必填项）只该有一处知道。
 */
export async function matchSpeakers(opts: {
  file: string;
  turns: readonly DialogueTurn[];
  prints: readonly VoicePrintRef[];
  /** 拿一段音频 + 一批候选去问"这段是谁"，返回响应里出现过的 speaker 名字集合。 */
  probe: (sliceFile: string, candidates: readonly KnownSpeaker[]) => Promise<Set<string>>;
  onProgress?: (detail: string) => void;
}): Promise<SpeakerMatches> {
  const { file, turns, prints, probe, onProgress } = opts;
  const matches: SpeakerMatches = new Map();
  if (prints.length === 0 || turns.length === 0) return matches;
  if (!FFMPEG_FOUND) {
    log.warn("ffmpeg not found — skipping speaker matching (the transcript keeps positional labels)");
    return matches;
  }

  // **按 (段号, 标签) 枚举**，不是按字母 —— 见 SpeakerMatches 的说明
  const labels = [...new Set(turns.map(turnKey))];
  // **重名在这个池里是完全合法的**：声纹成为成员属性之后连"同组昵称唯一"那道检查都撤了
  // （它只为自由昵称存在），显示名直接来自 Google 账号 —— 同一个组里两个人同名并不稀奇，
  // 跨组就更常见。所以池按 **id** 建表（每一份样本都探得到），只有送给 API 的标签需要消歧。
  // 真正剩下的问题是显示层：两个同名的人被认出来，纪要里长得一模一样 —— 这个说出来。
  if (new Set(prints.map((p) => p.name.toLowerCase())).size !== prints.length) {
    log.warn("duplicate display names in the merged voice print pool — probes stay distinct, but the transcript cannot tell these people apart", {
      total: prints.length,
      distinct: new Set(prints.map((p) => p.name.toLowerCase())).size,
    });
  }
  // 已被认领的声纹不再参与**同一段内**后续标签的探测：一个人不该在同一段里同时是 A 又是 C。
  // 跨段则要各认各的（第 2 段的 A 可能正是第 1 段已认出的那个人），所以池按段重置。
  let currentChunk: string | null = null;
  let remaining = new Map(prints.map((p) => [p.id, p]));

  for (const [i, label] of labels.entries()) {
    const chunkOf = label.slice(0, label.indexOf("\u0000"));
    if (chunkOf !== currentChunk) {
      currentChunk = chunkOf;
      remaining = new Map(prints.map((p) => [p.id, p]));
    }
    if (remaining.size === 0) continue;
    const slice = bestSliceFor(turns, label);
    if (!slice) {
      log.info("no usable slice for a speaker label — leaving it positional", { label });
      continue;
    }
    onProgress?.(`matching ${i + 1}/${labels.length}`);
    const cut = join(tmpdir(), `genkiai-vpmatch-${process.pid}-${Date.now().toString(36)}-${i}.m4a`);
    try {
      await runFfmpeg([
        "-v", "error", "-y",
        "-ss", String(slice.startSec),
        "-t", String(slice.durationSec),
        "-i", file,
        "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "24k",
        cut,
      ]);
      // **分批探测**：每发最多 4 个候选（API 硬上限），批数 = ⌈剩余人数 / 4⌉ ——
      // 这正是"声纹库可以有任意多人"的实现方式：上限只约束一发带几个，不约束库有多大。
      const pool = [...remaining.values()];
      for (let b = 0; b < pool.length; b += VOICEPRINT_PROBE_BATCH) {
        const batch = withUniqueProbeLabels(pool.slice(b, b + VOICEPRINT_PROBE_BATCH));
        const candidates = await loadKnownSpeakers(batch);
        if (candidates.length === 0) continue;
        const seen = await probe(cut, candidates);
        // 回读认的是**消歧后的标签**，不是显示名 —— 否则同名的两份谁被认出来分辨不出来
        const hit = batch.find((p) => seen.has(p.probeLabel));
        if (hit) {
          matches.set(label, hit);
          // **认领按 userId 收**（不是按名字）：同一个人在两个组各存了一份样本时，两份都不该
          // 再去认这一段里的别的标签 —— 那会让同一个人在同一段里同时是 A 又是 C。
          // 按名字收在自由昵称年代还勉强成立，现在显示名来自 Google 账号、同名完全可能，
          // **按名字收会把另一个真人一起踢出候选池**。探测按行、认领按人，"人"就是 userId。
          for (const [id, p] of remaining) {
            if (p.userId === hit.userId) remaining.delete(id);
          }
          log.info("speaker label matched a voice print", { label, name: hit.name, probeLabel: hit.probeLabel });
          break;
        }
      }
    } catch (err) {
      // 匹配失败只是"这个标签保持字母"，绝不能把整场会议带走
      log.warn("speaker matching failed for a label — keeping the positional label", { label, err: String(err) });
    } finally {
      await rm(cut, { force: true }).catch(() => {
        /* 临时切片删不掉不影响本场 */
      });
    }
  }
  return matches;
}

/**
 * 给一发请求里的候选取**互不相同**的标签。
 *
 * API 靠 `known_speaker_names[]` 回读命中，所以一发里重名 = 结果无法归属。合并多个组的
 * 候选池时重名是常态（显示名来自各自的 Google 账号，谁也没保证过唯一），因此消歧必须在
 * 这一层做，而不是靠注册去保证一个它管不到的范围。显示名不变 —— 命中之后按标签映射回 `name`。
 */
export function withUniqueProbeLabels(batch: readonly VoicePrintRef[]): Array<VoicePrintRef & { probeLabel: string }> {
  const used = new Set<string>();
  return batch.map((p) => {
    let probeLabel = p.name;
    for (let n = 2; used.has(probeLabel.toLowerCase()); n++) probeLabel = `${p.name} (${n})`;
    used.add(probeLabel.toLowerCase());
    return { ...p, probeLabel };
  });
}

/** 把匹配结果套回对话轮（没认领到的标签原样保留）。 */
export function applyMatches(turns: readonly DialogueTurn[], matches: SpeakerMatches): DialogueTurn[] {
  if (matches.size === 0) return [...turns];
  return turns.map((t) => {
    const hit = matches.get(turnKey(t));
    return hit ? { ...t, speaker: hit.name } : { ...t };
  });
}
