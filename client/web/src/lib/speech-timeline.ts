/**
 * 朗读（Assistant 回复的 Read aloud，2026-11-26 Ethan）的 web 端**纯判据**：倍速读回、读屏念的时间、跨段时间轴与 ±10 s 跳转、分段内存缓存。
 * 零 DOM、零 React：`speech-player.ts` 驱动播放，这里只算数，冒烟直接喂数字断言（`scripts/speech-player-probe.ts`）。
 *
 * 一条回复由服务端切成若干段（第 0 段短、先出声），每段一段 MP3。时间轴 = 之前各段时长之和 + 当前段里的位置。
 * 「已加载」= 从第 0 段起连续到手、时长已知的那几段；跳转只在这些段里落点。
 */

import { SPEECH_RATES, type SpeechRate } from "@genkiai-studio/shared/speech";

// 三档倍速、±10 s、倍速循环、键上的字、m:ss 时间标签与服务端 / iOS 同一份（shared speech.ts）
export { SPEECH_RATES, SPEECH_SKIP_SEC, nextSpeechRate, speechClock, speechRateLabel, type SpeechRate } from "@genkiai-studio/shared/speech";
/** 倍速记在本机（iOS 是 UserDefaults `speech.rate`）。 */
export const SPEECH_RATE_STORAGE_KEY = "genkiai.speech.rate";
/** 本页会话里分段音频的内存上限，超了丢最久没用的。 */
export const SPEECH_CACHE_CAP_BYTES = 40 * 1024 * 1024;

/** 读回存着的倍速：只认三档之一，其余（空、坏值、旧档位）一律 1。 */
export function parseSpeechRate(raw: string | null | undefined): SpeechRate {
  const n = Number(raw);
  return SPEECH_RATES.find((r) => r === n) ?? 1;
}

/** 读屏念的时间：`7 seconds`、`1 minute 23 seconds`、`2 minutes`。 */
export function spokenSpeechClock(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const m = Math.floor(total / 60);
  const s = total % 60;
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (m === 0) return unit(s, "second");
  return s === 0 ? unit(m, "minute") : `${unit(m, "minute")} ${unit(s, "second")}`;
}

/** 已加载各段的总时长（秒）。 */
export function loadedSpeechSeconds(durations: readonly number[]): number {
  return durations.reduce((sum, d) => sum + d, 0);
}

/** 整条回复里的当前时刻：之前各段时长之和 + 当前段里的位置（位置夹在 0…本段时长之内）。 */
export function speechTimelineAt(durations: readonly number[], index: number, position: number): number {
  let before = 0;
  for (let i = 0; i < index && i < durations.length; i++) before += durations[i]!;
  const own = durations[index] ?? 0;
  return before + Math.min(Math.max(position, 0), own);
}

/** 跳转的落点：段号 + 段内位置。`atEnd` = 落在已加载音频的末尾（后面要么还有段在路上，要么整条读完了）。 */
export interface SpeechSeek {
  index: number;
  position: number;
  atEnd: boolean;
}

/**
 * 把时间轴挪 `delta` 秒（±10 s），只在已加载的段里落点：
 * - 往回夹在 0；
 * - 往前越过已加载音频的末尾 ⇒ 夹在末尾（`atEnd`），还有段在路上的话它到了接着播；
 * - 正好落在段与段的交界 ⇒ 落到后一段的开头（前一段已经播完）。
 * 一段都没加载 ⇒ `null`（无处可跳）。
 */
export function seekSpeech(durations: readonly number[], index: number, position: number, delta: number): SpeechSeek | null {
  if (durations.length === 0) return null;
  const end = loadedSpeechSeconds(durations);
  const target = Math.min(Math.max(speechTimelineAt(durations, index, position) + delta, 0), end);
  return speechPointAt(durations, target);
}

/** 时间轴上某一刻对应的段号 + 段内位置（`target` 先夹在已加载范围内）。 */
export function speechPointAt(durations: readonly number[], target: number): SpeechSeek | null {
  if (durations.length === 0) return null;
  const last = durations.length - 1;
  const end = loadedSpeechSeconds(durations);
  const t = Math.min(Math.max(target, 0), end);
  if (t >= end) return { index: last, position: durations[last]!, atEnd: true };
  let acc = 0;
  for (let i = 0; i <= last; i++) {
    const d = durations[i]!;
    if (t < acc + d) return { index: i, position: t - acc, atEnd: false };
    acc += d;
  }
  return { index: last, position: durations[last]!, atEnd: true };
}

/**
 * 回复正文的稳定短键（同一份字永远同一个键；cyrb53 + 长度）。不用 sha256：
 * `crypto.subtle` 只在安全上下文里有，自托管节点常是局域网 http。
 */
export function speechTextKey(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `${hash.toString(36)}.${text.length.toString(36)}`;
}

/**
 * 分段音频的内存缓存：键 = (正文键, 段号)，值带字节数；总量超上限丢最久没用的（读到一次就算用过）。
 * 段数（服务端的 `X-Speech-Parts`）另记一张小表：重播同一条回复时不用再问服务端。
 * 值是什么由调用方定（播放器放 Blob + 时长），这里只管记账。
 */
export class SpeechPartCache<T> {
  private readonly parts = new Map<string, { value: T; bytes: number }>();
  private readonly totals = new Map<string, number>();
  private used = 0;

  constructor(private readonly capBytes: number = SPEECH_CACHE_CAP_BYTES) {}

  get(textKey: string, part: number): T | undefined {
    const id = `${textKey}#${part}`;
    const hit = this.parts.get(id);
    if (!hit) return undefined;
    // 挪到队尾 = 最近用过
    this.parts.delete(id);
    this.parts.set(id, hit);
    return hit.value;
  }

  set(textKey: string, part: number, value: T, bytes: number): void {
    const id = `${textKey}#${part}`;
    const old = this.parts.get(id);
    if (old) {
      this.used -= old.bytes;
      this.parts.delete(id);
    }
    this.parts.set(id, { value, bytes });
    this.used += bytes;
    // 丢最久没用的；刚放进来的这一段自己超上限也留着（正在播的那段不能没有）
    for (const [key, entry] of this.parts) {
      if (this.used <= this.capBytes || key === id) break;
      this.parts.delete(key);
      this.used -= entry.bytes;
    }
  }

  total(textKey: string): number | undefined {
    return this.totals.get(textKey);
  }

  setTotal(textKey: string, total: number): void {
    this.totals.set(textKey, total);
  }

  get bytes(): number {
    return this.used;
  }

  get size(): number {
    return this.parts.size;
  }
}
