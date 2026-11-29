/**
 * Teams 参会（T351 B 部分 §B4 / §B6）：实时记录。纯逻辑，零 I/O。
 *
 *   - `SpeakerTimeline`：页面脚本报「此刻谁在说话」，这里按会议音频的时刻记下来。一句话定稿时（识别给了起止时刻），
 *     取这段时间里说得最久的那个名字。几个人共用一个会议室麦克风时，他们是同一个名字（§B4）。
 *   - `MeetTranscript`：一句一句的记录。发言条取最后几条，纪要取全文。
 *   - `addressedIn`：这句话是不是在叫机器人。不调模型：强匹配（叫了它的名字）让会议大脑马上看，弱匹配只让它早一点看。
 */
import type { MeetBotCaption } from "@genkiai-studio/shared/meetbot";

export interface MeetLine {
  /** 这句话结束在会议音频的第几毫秒。 */
  atMs: number;
  name: string | null;
  text: string;
  /** `en-US` / `zh-CN` / `ja-JP` …；不知道 ⇒ null。 */
  lang: string | null;
  /** 这句是机器人自己说的。 */
  bot?: boolean;
}

/** 谁在说话的时间线只留最近这么久（一句话不会比它长）。 */
const SPEAKER_KEEP_MS = 5 * 60_000;

export class SpeakerTimeline {
  /** 从 `atMs` 起是 `name` 在说话（null = 没有人 / 不知道）。按时刻升序。 */
  private marks: Array<{ atMs: number; name: string | null }> = [];

  note(atMs: number, name: string | null): void {
    const last = this.marks.at(-1);
    if (last && last.name === name) return;
    this.marks.push({ atMs, name });
    const floor = atMs - SPEAKER_KEEP_MS;
    // 留着 floor 之前的最后一条：它管着 floor 之后的那一段
    while (this.marks.length > 2 && this.marks[1]!.atMs <= floor) this.marks.shift();
  }

  /** `[startMs, endMs]` 里说得最久的那个名字。这段时间里没有名字 ⇒ null。 */
  nameFor(startMs: number, endMs: number): string | null {
    if (endMs <= startMs) return null;
    const share = new Map<string, number>();
    for (let i = 0; i < this.marks.length; i++) {
      const m = this.marks[i]!;
      const until = this.marks[i + 1]?.atMs ?? Number.POSITIVE_INFINITY;
      const from = Math.max(m.atMs, startMs);
      const to = Math.min(until, endMs);
      if (to > from && m.name) share.set(m.name, (share.get(m.name) ?? 0) + (to - from));
    }
    let best: string | null = null;
    let bestMs = 0;
    for (const [name, ms] of share) {
      if (ms > bestMs) {
        best = name;
        bestMs = ms;
      }
    }
    return best;
  }
}

/** 记录的上限（一场 90 分钟的会议大约一两千句；到上限后最老的不再留，纪要会写明被截过）。 */
export const MEET_LINES_MAX = 6000;

export class MeetTranscript {
  private readonly lines: MeetLine[] = [];
  private dropped = 0;

  add(line: MeetLine): number {
    const text = line.text.replace(/\s+/g, " ").trim();
    if (!text) return this.count;
    this.lines.push({ ...line, text });
    if (this.lines.length > MEET_LINES_MAX) {
      this.lines.shift();
      this.dropped++;
    }
    return this.count;
  }

  /** 到现在一共有过几句（含已经丢掉的）。用作「从第几句起是新的」的游标。 */
  get count(): number {
    return this.dropped + this.lines.length;
  }

  /** 游标 `from` 之后的句子。 */
  since(from: number): MeetLine[] {
    return this.lines.slice(Math.max(0, from - this.dropped));
  }

  /** 最近 `n` 句。 */
  tail(n: number): MeetLine[] {
    return this.lines.slice(-n);
  }

  /** 发言条：最近几条（页面脚本自己折行并裁到 6 行，这里给够用的条数）。 */
  captions(max = 6): MeetBotCaption[] {
    return this.lines.slice(-max).map((l) => ({ name: l.name, text: l.text }));
  }

  /** 给纪要用的全文：一行一句，`[分:秒] 名字: 内容`。`preface` = 放在最前面的一句说明（给出纪要的那一步看）。 */
  text(preface?: string): string {
    const head = [...(preface ? [preface] : []), ...(this.dropped > 0 ? [`(the first ${this.dropped} lines of this meeting were dropped: the record was too long)`] : [])];
    return [...head, ...this.lines.map((l) => formatMeetLine(l))].join("\n");
  }
}

export function formatMeetLine(l: MeetLine): string {
  const s = Math.max(0, Math.floor(l.atMs / 1000));
  const stamp = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  return `[${stamp}] ${l.name ?? (l.bot ? "GenkiAI" : "Someone")}: ${l.text}`;
}

/** 识别对「GenkiAI」这个名字的几种写法（它不是词典里的词，中日英的识别各有各的听法）。 */
const STRONG_NAME_RE = /genki\s*-?\s*ai|genkiai|ゲンキ\s*(?:AI|エーアイ)|元气\s*AI|元気\s*AI|根基\s*AI|跟其\s*AI/i;
/** 泛指的叫法：只让会议大脑早一点看，不触发固定的应答。 */
const WEAK_NAME_RE = /机器人|機器人|助手|ロボット|アシスタント|\b(?:assistant|the bot|asst)\b/i;

/**
 * 一个名字里可以单独拿来叫人的词（「为我发声」时别人叫的是操作者：`Ethan Meng` ⇒ `Ethan`、`Meng`）。
 * 拉丁字母的词至少 3 个字母，别的文字至少 2 个字：更短的词在别的话里太常见。
 */
export function callNames(name: string): string[] {
  const out: string[] = [];
  for (const token of name.split(/\s+/)) {
    if (!token) continue;
    const latin = /^[\x00-\x7f]+$/.test(token);
    if (latin ? /^[A-Za-z][A-Za-z'.-]{2,}$/.test(token) : [...token].length >= 2) out.push(token);
  }
  return out;
}

/** 这句话里有没有这个叫法。拉丁字母的词要前后都不是字母（`Ethan` 不认 `Ethanol`），别的文字按子串。 */
function saysName(text: string, name: string): boolean {
  if (!/^[\x00-\x7f]+$/.test(name)) return text.includes(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, "i").test(text);
}

/**
 * 这句话是不是在叫机器人。`displayName` = 它在会议里的显示名。`names` = 另外认的叫法（「为我发声」时是操作者名字里的词）。
 *   strong ⇒ 叫了它的名字。演讲者和记录员：host 立刻先说一句固定的应答，会议大脑马上开始。「为我发声」：会议大脑马上开始，没有固定的应答。
 *   weak   ⇒ 提到了「机器人 / 助手」这类词。会议大脑马上看这一句，由它判断要不要出声（记录员不理会）。
 * 这里不调模型，所以它只管「要不要马上看」。这句话是不是真的在对它说，由会议大脑按意思判断。
 */
export function addressedIn(text: string, displayName: string, names: readonly string[] = []): "strong" | "weak" | null {
  const t = text.trim();
  if (!t) return null;
  const own = displayName.replace(/\s+/g, " ").trim();
  if (own && t.toLowerCase().includes(own.toLowerCase())) return "strong";
  if (names.some((n) => saysName(t, n))) return "strong";
  if (STRONG_NAME_RE.test(t)) return "strong";
  return WEAK_NAME_RE.test(t) ? "weak" : null;
}

/** 固定的应答（不经过模型）：按提问人的语言。 */
export function quickAck(lang: string | null): { text: string; lang: string } {
  const tag = (lang ?? "").toLowerCase();
  if (tag.startsWith("ja")) return { text: "はい、少々お待ちください。", lang: "ja-JP" };
  if (tag.startsWith("zh")) return { text: "好的，我看一下。", lang: "zh-CN" };
  return { text: "Sure, give me a moment.", lang: "en-US" };
}
