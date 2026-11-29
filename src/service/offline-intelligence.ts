/**
 * T237 · 离线智能层（`GENKIAI_MEMORY_OFFLINE=1`）—— 隔离实例专用。
 *
 * smoke:aide-memory 起的是**真记忆服务**（真 HTTP 面、真图存储、真 LanceDB、真 L0 文件、真蒸馏流水），
 * 唯一被替换的是要打第三方 API 的两处：向量化与蒸馏抽取的模型调用。这里给出**确定性**实现：
 *   - embed：字符 + 二元组 + 词的哈希词袋，L2 归一化（同文本同向量；子串/同词命中高分）；
 *   - chat（蒸馏抽取）：会话里每条 user 行 ⇒ 一条 L1 片段 + 一条 L2 事件（指回该片段）+ 一个话题 Domain 概念，`我叫X` ⇒ Person、含「喜欢」⇒ Belief、`我住在X` ⇒ Belief「居住地」（四层都有真数据）；
 *     `GENKIAI_MEMORY_OFFLINE_EXTRACT_DELAY_MS` 可注入人工耗时（smoke 用它证明蒸馏不阻塞席位轮）；
 *     `GENKIAI_MEMORY_OFFLINE_EXTRACT_LOG=<file>` 把每次抽取调用收到的输入长度记成一行 JSON（smoke 用它证明单次输入不超过上限）；
 *   - 画像重写（`offlineProfileRethink`，2026-10-23）：当前块 + 每条候选事实一行「- 事实（日期）」，规整后截到上限 —— 不调模型。
 * 生产从不走这里：index.ts 只在 offline 位下装配它。
 */
import { appendFileSync } from "node:fs";
import type { IntelligenceLayer, UrlContent } from "../intelligence/types.js";
import type { ChatParams, ChatResponse, ChatChunk, ExtractionParams, ModelRole } from "../shared/types.js";
import { fitProfileText, normalizeProfileText, type ProfileRethinker } from "../storage/profile-block.js";

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 词袋向量：每个 token 落到一个维度并带符号（哈希最低位），文本相似度 ≈ token 重叠。 */
export function offlineEmbed(text: string, dimensions: number): number[] {
  const v = new Array<number>(dimensions).fill(0);
  const t = text.toLowerCase();
  const tokens: string[] = [];
  const chars = [...t.replace(/\s+/g, "")];
  for (const ch of chars) tokens.push(`c:${ch}`);
  for (let i = 0; i + 1 < chars.length; i++) tokens.push(`b:${chars[i]}${chars[i + 1]}`);
  for (const w of t.split(/[^\p{L}\p{N}]+/u)) if (w) tokens.push(`w:${w}`);
  for (const tok of tokens) {
    const h = fnv1a(tok);
    const idx = h % dimensions;
    const sign = (h >>> 16) & 1 ? 1 : -1;
    v[idx]! += sign;
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return v.map((x) => x / norm);
}

export interface OfflineExtraction {
  fragments: Array<{ summary: string; emotionTag: string; isNewKnowledge: boolean }>;
  events: Array<{ eventType: string; outcome: string; involvedConcepts: string[]; isSignificant: boolean; relatedFragmentIndices: number[] }>;
  concepts: {
    person?: { name: string };
    skills: string[];
    domains: string[];
    beliefs: Array<{ name: string; value: string }>;
    updatedBeliefs: never[];
  };
}

/**
 * 会话文本（`[ts] role: content` 行）→ 抽取结果，**四层都产出**（grade#1 R1/R3：L2/L3 的隔离与清空要有真数据才验得到）：
 *   - 每条 user 行一条 L1 片段；
 *   - 每条 user 行一条 L2 事件（outcome = 原话，PART_OF 指回那条片段，INVOLVES 指向同名话题概念）；
 *   - L3：每条 user 行一个「话题」Domain 概念（名字 = 原话前 24 字，所以关键词能命中）；`我叫X` ⇒ Person；含「喜欢」⇒ Belief；`我住在X` ⇒ Belief「居住地」（smoke 用它验旧 L3 → 画像块的升级转换）。
 */
export function offlineExtract(content: string): OfflineExtraction {
  const out: OfflineExtraction = { fragments: [], events: [], concepts: { skills: [], domains: [], beliefs: [], updatedBeliefs: [] } };
  for (const line of content.split("\n")) {
    const m = line.match(/^\[[^\]]+\]\s+user:\s+(.+)$/i);
    if (!m) continue;
    const text = m[1]!.replace(/\\n/g, "\n").replace(/\\\\/g, "\\").trim();
    if (text.length < 2) continue;
    const index = out.fragments.length;
    out.fragments.push({ summary: text.slice(0, 400), emotionTag: "neutral", isNewKnowledge: true });
    const topic = `话题:${text.slice(0, 24)}`;
    out.concepts.domains.push(topic);
    out.events.push({ eventType: "discussion", outcome: text.slice(0, 400), involvedConcepts: [topic], isSignificant: true, relatedFragmentIndices: [index] });
    const person = text.match(/我叫([^\s，。,.!！?？]{1,20})/);
    if (person?.[1] && !out.concepts.person) out.concepts.person = { name: person[1] };
    if (text.includes("喜欢")) out.concepts.beliefs.push({ name: `喜欢:${text.slice(0, 24)}`, value: text.slice(0, 200) });
    const home = text.match(/我住在([^\s，。,.!！?？]{1,20})/);
    if (home?.[1]) out.concepts.beliefs.push({ name: "居住地", value: home[1] });
  }
  return out;
}

export class OfflineIntelligence implements IntelligenceLayer {
  constructor(private readonly dimensions: number) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => offlineEmbed(t, this.dimensions));
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    const delay = Number(process.env["GENKIAI_MEMORY_OFFLINE_EXTRACT_DELAY_MS"] ?? 0);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    const last = params.messages[params.messages.length - 1];
    const content = typeof last?.content === "string" ? last.content : "";
    const record = process.env["GENKIAI_MEMORY_OFFLINE_EXTRACT_LOG"];
    if (record) appendFileSync(record, `${JSON.stringify({ at: Date.now(), chars: content.length, lines: content.split("\n").filter(Boolean).length })}\n`);
    return { content: JSON.stringify(offlineExtract(content)) };
  }

  async *chatStream(_params: ChatParams): AsyncIterable<ChatChunk> {
    yield { content: "", done: true };
  }

  async extract<T>(_params: ExtractionParams): Promise<T> {
    throw new Error("offline intelligence: extract() unsupported");
  }

  async prefetchUrls(_text: string): Promise<UrlContent[]> {
    return [];
  }

  withRole(_role: ModelRole): IntelligenceLayer {
    return this;
  }

  withProvider(_providerName: string): IntelligenceLayer {
    return this;
  }

  async shutdownProviders(): Promise<void> {
    /* nothing to close */
  }
}

/** 2026-10-23 · 离线实例的画像重写器：确定性地把候选事实追加成「- 事实（日期）」行，规整 + 截到上限；不调模型。 */
export const offlineProfileRethink: ProfileRethinker = async ({ current, facts, date, maxChars }) => {
  const lines = [current.trim(), ...facts.map((f) => `- ${f}（${date}）`)].filter(Boolean).join("\n");
  return fitProfileText(normalizeProfileText(lines), maxChars);
};
