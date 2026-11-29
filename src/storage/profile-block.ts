/**
 * 2026-10-23 Ethan · L3 画像块（Letta「human block」式）：每个命名空间一块有上限的常驻文本，一行一条关于主人的事实，
 * 模型自选 `## ` 分组、每条带最后确认日期。它取代了「按节点类型挑选的冷启动锚点」做画像：块里有什么 Studio 就注入什么，
 * 取舍由模型在上限内自己做（Ethan：画像的重要程度由 AI 评估，不是固定几个问题）。
 *
 * 两条写入路：
 *   ① 席位轮中经 `/seat/profile`（append / replace / rewrite，乐观并发 `baseVersion`）—— 主人当面说了或纠正了，模型当场改；
 *   ② 蒸馏后 `Distiller.rethinkProfile` 把这一段蒸出的新事实并进块里（模型重写；离线实例走注入的确定性重写器）。
 * forget 同步删含子串的条目行，clear / revoke 清空（`GraphDb.deleteUser`）。版本历史保留最近 PROFILE_HISTORY_KEEP 版。
 * L3 概念节点照旧写入，只服务 recall 的概念扩散，不再承担画像。
 *
 * 旧库升级（Ethan：不要直接丢弃）：栈建起时对「有 L3 概念、没有画像块」的命名空间按概念节点生成首版
 * （`migrateProfilesFromConcepts`，updatedBy = migrate）；下一次蒸馏即使没有新事实也会让模型整体重排一次。
 */
import type { GraphDb } from "./graph-db.js";
import type { BeliefVersion } from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("profile");

/** 块的上限（字符）。Letta 缺省一块 2000 字符；中文信息密度更高，这个上限够放几十条事实。 */
export const PROFILE_MAX_CHARS = 2000;
/** 版本历史保留条数（回看 / 审计；forget 与 clear 不动历史表以外的东西）。 */
export const PROFILE_HISTORY_KEEP = 20;
/** 一行的上限：块里的一行就是一条事实；更长的多半是整段原文搬进来。 */
export const PROFILE_LINE_MAX_CHARS = 400;

export type ProfileWriter = "model" | "distill" | "migrate" | "forget";

export interface ProfileBlock {
  text: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

/** 乐观并发：调用方拿着的 baseVersion 已经不是当前版本（蒸馏重写 / 另一轮编辑先到了）。带当前块回去，调用方重读再改。 */
export class ProfileConflictError extends Error {
  constructor(readonly current: ProfileBlock) {
    super(`profile is at version ${current.version} now; re-read it and retry with baseVersion ${current.version}`);
    this.name = "ProfileConflictError";
  }
}

export class ProfileTooLongError extends Error {
  constructor(
    readonly chars: number,
    readonly max: number,
  ) {
    super(`profile would be ${chars} characters; the limit is ${max}. Drop or shorten the least useful lines first.`);
    this.name = "ProfileTooLongError";
  }
}

/** 编辑参数本身不对（缺 text / old 找不到）：API 回 400。 */
export class ProfileInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileInputError";
  }
}

const flatten = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 行首的列表符（符号 + 空白）与 Markdown 控制符（# > ` |）剥掉，重复直到不变；`-18°C` 这类事实里的负号不是列表符、保留。 */
export function stripProfileLead(s: string): string {
  let out = s.trim();
  for (;;) {
    const next = out.replace(/^(?:[-*•·]\s+|[#>`|]+\s*)/, "").trim();
    if (next === out) return out;
    out = next;
  }
}

/** 删掉下面没有任何条目的标题行（连续两个标题、或末尾标题）。 */
function dropEmptyHeadings(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.startsWith("## ")) {
      const next = lines[i + 1];
      if (!next || next.startsWith("## ")) continue;
    }
    out.push(l);
  }
  return out;
}

/**
 * 规整：一行一事。`#` 开头的行统一成 `## 标题`，其余行统一 `- ` 起头；每行折空白、截到上限；去空行、去重复行、去空标题。
 * 这也是 S39 的防线：块是模型写的文字、每轮回到提示词里 —— 一行只能是一条事实或一个小标题，伪造不出多行的「系统段」。
 */
export function normalizeProfileText(raw: string): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(raw ?? "").split(/\r?\n/)) {
    const flat = flatten(rawLine);
    if (!flat) continue;
    let line: string;
    if (/^#+(\s|$)/.test(flat)) {
      const title = flatten(flat.replace(/^#+\s*/, ""));
      if (!title) continue;
      line = `## ${title}`;
    } else {
      // review#1 @ 049a21af [4] · 正文去掉开头的列表符与 Markdown 控制符：一条事实起不了小节、围栏或引用。
      // review#2 [0] · 列表符只认「符号 + 空白」（`- -18°C` 剥成 `-18°C`，事实里的负号不动）；# > ` | 只剥行首那一串
      const body = stripProfileLead(flat);
      if (!body) continue;
      line = `- ${body}`;
    }
    if (line.length > PROFILE_LINE_MAX_CHARS) line = `${line.slice(0, PROFILE_LINE_MAX_CHARS)}…`;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return dropEmptyHeadings(out).join("\n");
}

/** 截到上限：按行截、不切半句；放不下的行从末尾丢。输入应已规整。 */
export function fitProfileText(text: string, max = PROFILE_MAX_CHARS): string {
  if (text.length <= max) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    const add = line.length + (kept.length ? 1 : 0);
    if (used + add > max) break;
    kept.push(line);
    used += add;
  }
  return dropEmptyHeadings(kept).join("\n");
}

/** 去掉含 needle（不分大小写）的条目行；标题行不参与匹配。 */
export function removeProfileLines(text: string, needle: string): { text: string; removed: number } {
  const n = flatten(needle).toLowerCase();
  if (!n) return { text, removed: 0 };
  const lines = text.split("\n").filter(Boolean);
  const kept = lines.filter((l) => l.startsWith("## ") || !l.toLowerCase().includes(n));
  return { text: dropEmptyHeadings(kept).join("\n"), removed: lines.length - kept.length };
}

/** 模型回复里的代码围栏去掉（只认整段被围住的形）。 */
export function stripCodeFences(s: string): string {
  const m = /^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/.exec(s);
  return m ? m[1]! : s;
}

export type ProfileOp = "append" | "replace" | "rewrite";
export const PROFILE_OPS: readonly ProfileOp[] = ["append", "replace", "rewrite"];

/**
 * 模型侧三种编辑（Letta 的 core_memory_append / core_memory_replace / memory_rethink）。
 * 结果已规整；长度由 `ProfileStore.set` 校验。`replace` 的 `old` 按折空白后的子串匹配，找不到 ⇒ ProfileInputError（让模型重读再改）。
 */
export function applyProfileOp(current: string, op: ProfileOp, text: string, old?: string): string {
  switch (op) {
    case "append":
      if (!flatten(text)) throw new ProfileInputError("append needs `text` (one or more lines, one fact per line)");
      return normalizeProfileText(`${current}\n${text}`);
    case "replace": {
      const target = flatten(old ?? "");
      if (!target) throw new ProfileInputError("replace needs `old`: the exact current text to replace");
      if (!current.includes(target)) throw new ProfileInputError("replace: `old` was not found in the profile — re-read the profile and pass the exact current text");
      return normalizeProfileText(current.replace(target, flatten(text)));
    }
    case "rewrite":
      return normalizeProfileText(text);
  }
}

export class ProfileStore {
  constructor(private readonly graph: GraphDb) {}

  get(userId: string): ProfileBlock | null {
    const r = this.graph.get<{ text: string; version: number; updatedAt: string; updatedBy: string }>("SELECT text, version, updatedAt, updatedBy FROM profile WHERE userId = ?", userId);
    return r ? { text: r.text, version: Number(r.version), updatedAt: r.updatedAt, updatedBy: r.updatedBy } : null;
  }

  chars(userId: string): number {
    return this.get(userId)?.text.length ?? 0;
  }

  /**
   * 写新版本。`expectedVersion` 在场且与当前不符 ⇒ ProfileConflictError（带当前块）；文本没变 ⇒ 不出新版本；超上限 ⇒ ProfileTooLongError。
   * 读当前 + 写新版在一个事务里（同一连接；worker 线程与主线程各自的连接靠 WAL + busy_timeout 串行）。
   */
  set(userId: string, rawText: string, by: ProfileWriter, opts: { expectedVersion?: number } = {}): ProfileBlock {
    const text = normalizeProfileText(rawText);
    if (text.length > PROFILE_MAX_CHARS) throw new ProfileTooLongError(text.length, PROFILE_MAX_CHARS);
    return this.graph.tx(() => {
      const current = this.get(userId);
      if (opts.expectedVersion !== undefined && (current?.version ?? 0) !== opts.expectedVersion) {
        throw new ProfileConflictError(current ?? { text: "", version: 0, updatedAt: "", updatedBy: "" });
      }
      if (current && current.text === text) return current;
      const version = (current?.version ?? 0) + 1;
      const updatedAt = new Date().toISOString();
      this.graph.run(
        `INSERT INTO profile(userId, text, version, updatedAt, updatedBy) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(userId) DO UPDATE SET text = excluded.text, version = excluded.version, updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy`,
        userId,
        text,
        version,
        updatedAt,
        by,
      );
      this.graph.run("INSERT OR REPLACE INTO profile_history(userId, version, text, updatedAt, updatedBy) VALUES(?, ?, ?, ?, ?)", userId, version, text, updatedAt, by);
      this.graph.run("DELETE FROM profile_history WHERE userId = ? AND version <= ?", userId, version - PROFILE_HISTORY_KEEP);
      log.info({ userId, version, by, chars: text.length }, "profile block written");
      return { text, version, updatedAt, updatedBy: by };
    });
  }

  /** forget：删含子串的条目行，有删才出新版本。返回删掉的行数。 */
  removeLines(userId: string, needle: string): number {
    const current = this.get(userId);
    if (!current || !current.text) return 0;
    const { text, removed } = removeProfileLines(current.text, needle);
    if (removed > 0) this.set(userId, text, "forget");
    return removed;
  }

  /** 有 L3 概念、还没有画像块的命名空间（旧库升级用）。 */
  usersWithoutProfile(): string[] {
    return this.graph.all<{ userId: string }>("SELECT DISTINCT userId FROM concept WHERE userId NOT IN (SELECT userId FROM profile)").map((r) => r.userId);
  }
}

// ─── 旧 L3 → 首版画像块 ────────────────────────────────────────────────────

interface ConceptRowLite {
  name: string;
  nodeType: string;
  beliefHistory: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

/** Person 按 (userId, name) 为键，改过名的用户有多条：取最近更新的那条（与 getAnchorData 同口径），同刻按名字定序。 */
const latestPersonName = (rows: ConceptRowLite[]): string | null => {
  const persons = rows.filter((r) => r.nodeType === "Person" && r.name);
  persons.sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "") || a.name.localeCompare(b.name));
  return persons[0]?.name ?? null;
};

const latestVersion = (history: string | null): { value: string; validFrom?: string } | null => {
  try {
    const arr = history ? (JSON.parse(history) as BeliefVersion[]) : [];
    const last = arr[arr.length - 1];
    if (!last || !String(last.value ?? "").trim()) return null;
    return { value: String(last.value), ...(last.validFrom ? { validFrom: last.validFrom } : {}) };
  } catch {
    return null;
  }
};

/** 确定性转换（不调模型）：称呼 / 事实与偏好（Belief 最新版 + validFrom，新的在前）/ 工作习惯（DevStyle）/ 技能与关注领域。 */
export function profileTextFromConcepts(rows: ConceptRowLite[]): string {
  const person = latestPersonName(rows);
  const beliefs = rows
    .filter((r) => r.nodeType === "Belief")
    .map((r) => ({ name: r.name, v: latestVersion(r.beliefHistory) }))
    .filter((x): x is { name: string; v: { value: string; validFrom?: string } } => x.v !== null)
    .sort((a, b) => (b.v.validFrom ?? "").localeCompare(a.v.validFrom ?? ""));
  const styles = rows
    .filter((r) => r.nodeType === "DevStyle")
    .map((r) => ({ name: r.name, v: latestVersion(r.beliefHistory) }))
    .filter((x): x is { name: string; v: { value: string; validFrom?: string } } => x.v !== null);
  const skills = rows.filter((r) => r.nodeType === "Skill").map((r) => r.name).filter(Boolean);
  const domains = rows.filter((r) => r.nodeType === "Domain").map((r) => r.name).filter(Boolean);
  const parts: string[] = [];
  if (person) parts.push("## 身份", `- 称呼：${person}`);
  if (beliefs.length) parts.push("## 事实与偏好", ...beliefs.map((b) => `- ${b.name}：${b.v.value}${b.v.validFrom ? `（${b.v.validFrom}）` : ""}`));
  if (styles.length) parts.push("## 工作习惯", ...styles.map((s) => `- ${s.name}：${s.v.value}`));
  if (skills.length || domains.length) {
    parts.push("## 技能与关注");
    if (skills.length) parts.push(`- 技能：${skills.slice(0, 30).join(" / ")}`);
    if (domains.length) parts.push(`- 关注领域：${domains.slice(0, 30).join(" / ")}`);
  }
  return fitProfileText(normalizeProfileText(parts.join("\n")));
}

/** 栈建起时跑一次：对每个「有概念、没画像」的命名空间写首版（updatedBy = migrate）。幂等；已有画像的不碰。 */
export function migrateProfilesFromConcepts(graph: GraphDb, profiles: ProfileStore): number {
  let migrated = 0;
  for (const userId of profiles.usersWithoutProfile()) {
    const rows = graph.all<ConceptRowLite>("SELECT name, nodeType, beliefHistory, updatedAt, createdAt FROM concept WHERE userId = ?", userId);
    const text = profileTextFromConcepts(rows);
    if (!text) continue;
    profiles.set(userId, text, "migrate");
    migrated++;
  }
  if (migrated) log.info({ migrated }, "profile blocks migrated from L3 concepts");
  return migrated;
}

// ─── 蒸馏后的重写（模型评重要度）────────────────────────────────────────────

export interface ProfileRethinkInput {
  /** 当前块（空串 = 还没有） */
  current: string;
  /** 这一段蒸出的候选事实（片段摘要 + 概念），已折成一行一条 */
  facts: string[];
  /** 对话发生的日期 YYYY-MM-DD（相对时间已在抽取时换算成绝对日期） */
  date: string;
  maxChars: number;
  /** 当前块是旧 L3 自动转换来的首版 ⇒ 让模型整体重排 */
  migrated: boolean;
}

export type ProfileRethinker = (input: ProfileRethinkInput) => Promise<string>;

/** 蒸馏结果 → 候选事实行（结构与 distiller 的 DistillationResult 同形，这里只用到的字段）。 */
export function profileFactsFromDistillation(d: {
  fragments: Array<{ summary: string; isNewKnowledge: boolean }>;
  concepts: {
    person?: { name: string } | undefined;
    skills: string[];
    domains: string[];
    beliefs: Array<{ name: string; value: string }>;
    updatedBeliefs: Array<{ name: string; oldValue: string; newValue: string }>;
    devStyles?: Array<{ name: string; value: string }> | undefined;
  };
}): string[] {
  const facts: string[] = [];
  const push = (s: string): void => {
    const f = flatten(s);
    if (f && !facts.includes(f)) facts.push(f);
  };
  for (const frag of d.fragments) if (frag.isNewKnowledge) push(frag.summary);
  if (d.concepts.person?.name) push(`称呼：${d.concepts.person.name}`);
  for (const b of d.concepts.beliefs) push(`${b.name}：${b.value}`);
  for (const u of d.concepts.updatedBeliefs) push(`${u.name}：${u.newValue}（此前：${u.oldValue}）`);
  for (const s of d.concepts.devStyles ?? []) push(`${s.name}：${s.value}`);
  if (d.concepts.skills.length) push(`技能：${d.concepts.skills.join(" / ")}`);
  if (d.concepts.domains.length) push(`关注领域：${d.concepts.domains.join(" / ")}`);
  return facts;
}

export function profileRethinkSystemPrompt(input: Pick<ProfileRethinkInput, "date" | "maxChars" | "migrated">): string {
  return [
    `You maintain a compact, always-present profile of one user for their personal assistant (like a "human" memory block). Rewrite the profile so it stays accurate, current and useful.`,
    ``,
    `Rules:`,
    `- Output ONLY the new profile text. No explanations, no code fences.`,
    `- Hard limit: ${input.maxChars} characters in total. If you are over, drop the least useful lines first.`,
    `- One fact per line; every fact line starts with "- ". Group lines under short "## " headings you choose yourself (identity, home, family, work, health, preferences, habits, goals, constraints, communication style, important dates, …). Use only the headings you need, in the user's language.`,
    `- End each fact with the date it was last confirmed, in parentheses as YYYY-MM-DD. Today's conversation is dated ${input.date}.`,
    `- Judge importance yourself: keep what will help the assistant serve this user in future conversations. Drop trivia, one-off requests and anything that can simply be asked again.`,
    `- When a new fact contradicts an old one, keep only the new fact (never both). Do not invent anything that is not in the inputs.`,
    `- A fact about a named third person stays attributed to that person.`,
    `- Keep existing lines that are still true. Refresh a line's date only when today's conversation re-confirms it.`,
    ...(input.migrated ? [`- The current profile was auto-converted from older structured memory. Reorganize it fully into the format above.`] : []),
  ].join("\n");
}

export function profileRethinkUserMessage(input: ProfileRethinkInput): string {
  return [
    `## Current profile`,
    input.current.trim() || "(empty)",
    ``,
    `## New facts from the conversation on ${input.date}`,
    input.facts.length ? input.facts.map((f) => `- ${f}`).join("\n") : "(none — just reorganize the current profile)",
  ].join("\n");
}
