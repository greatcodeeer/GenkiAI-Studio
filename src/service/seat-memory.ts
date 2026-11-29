/**
 * T237 · 一个 Aide 席位命名空间上的记忆操作（recall / remember / forget / append / summary / clear / distill / profile）。
 *
 * 所有函数都收 **已由服务端绑定** 的命名空间键（`aide:<tenant>:<seatId>:<owner>`），永远不从调用参数里取身份。
 * 引擎各层本就按 userId 隔离（Fragment/Event/Concept 的 userId、LanceDB 的 userId 列、L0 文件名），
 * 命名空间键同时充当 userId 与 sessionKey，所以 L0/L1/L2/L3 + 向量五处的隔离由同一串键保证。
 */
import type { TenantStack } from "./tenant-stores.js";
import { PROFILE_MAX_CHARS, PROFILE_OPS, ProfileConflictError, ProfileInputError, ProfileTooLongError, applyProfileOp, type ProfileBlock, type ProfileOp } from "../storage/profile-block.js";
import { DistillerBusyError, DistillRefusedError } from "../storage/distiller.js";
import { parseDateRange, parseStringArray } from "../storage/event-graph.js";
import { createLayerLogger } from "../shared/logger.js";

/** 清空 / 遗忘拿不到蒸馏锁（在途蒸馏没在期限内让位）：API 回 503 busy，让主人稍后再来，不做半截破坏。 */
export class MemoryBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryBusyError";
  }
}

/** 请求参数本身不对（缺字段 / 类型不对）：API 回 400，不落成 500。 */
export class SeatInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeatInputError";
  }
}

/** 排他执行（与蒸馏互斥）；等待上限 10s —— 与 Studio 客户端 15s 超时留出余量，超时即 503 而不是客户端已报错、服务端还在删。 */
async function exclusive<T>(stack: TenantStack, key: string, what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await stack.distiller.runExclusive(fn, 10_000);
  } catch (err) {
    if (err instanceof DistillerBusyError) {
      log.warn({ key, what, err: err.message }, "memory op refused: distiller busy");
      throw new MemoryBusyError(`${what} refused: a distillation is running for this seat, retry in a moment`);
    }
    throw err;
  }
}

const log = createLayerLogger("seat-memory");

export interface SeatRecallHit {
  memoryId: string;
  text: string;
  score: number;
  timestamp: string;
  via: "semantic" | "keyword";
}

export interface SeatRecallResult {
  query: string;
  fragments: SeatRecallHit[];
  events: Array<{ eventId: string; eventType: string; outcome: string; dateRange: [string, string]; score: number }>;
  concepts: Array<{ nodeType: string; name: string; properties: Record<string, unknown>; score: number }>;
  /** L0 里含关键词的近期消息（本命名空间的会话文件，精确匹配文件名） */
  recent: Array<{ role: string; text: string; timestamp?: string }>;
}

export interface SeatMemoryCounts {
  l0Lines: number;
  /** L0 比一次数行的读预算大：`l0Lines` 是按读过部分的平均行长估的 */
  l0LinesEstimated?: true;
  l1: number;
  l2: number;
  l3: number;
  vectors: number;
  /** 2026-10-23 · 画像块的字符数（上限 PROFILE_MAX_CHARS） */
  profileChars: number;
}

export interface SeatMemorySummary {
  namespace: string;
  counts: SeatMemoryCounts;
  recent: Array<{ role: string; content: string; timestamp?: string }>;
  fragments: Array<{ memoryId: string; text: string; timestamp: string; decayScore: number }>;
  /** 2026-10-23 · 画像块（随摘要回给 Studio；web / iOS 记忆面板的展示是后续项，面板此刻只画 counts / fragments / recent） */
  profile: SeatProfile;
}

/** 2026-10-23 · 席位看到的画像块形状（`/seat/profile`）。空块 = text 空串、version 0。 */
export interface SeatProfile {
  text: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
  maxChars: number;
}

/** 乐观并发冲突（API 回 409 `profile_conflict` + 当前块）。 */
export class SeatProfileConflictError extends Error {
  constructor(readonly current: SeatProfile) {
    super(`profile is at version ${current.version} now; re-read it and retry with baseVersion ${current.version}`);
    this.name = "SeatProfileConflictError";
  }
}

const MAX_TEXT = 4000;

/** remember 正文 / recall 查询的归一化（去首尾空白、截到 MAX_TEXT）；API 层按归一化后的长度记配额。 */
export function clampText(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new SeatInputError(`${label} must be a string`);
  const v = raw.trim();
  if (!v) throw new SeatInputError(`${label} must not be empty`);
  return v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) : v;
}

/** 该命名空间未归档的 L1 片段数（配额判据；走 fragment(userId, …) 索引）。 */
export function seatFragmentCount(stack: Pick<TenantStack, "graph">, key: string): number {
  return Number(stack.graph.get<{ n: number }>("SELECT count(*) AS n FROM fragment WHERE userId = ? AND archived = 0", key)?.n ?? 0);
}

/** recall 的 L0 子串扫描一次最多读多少字节（跨文件合计，从最新的读起）。更旧的原文靠蒸馏出的 L1/L2/L3 召回。 */
export const SEAT_RECALL_SCAN_BYTES = 16 * 1024 * 1024;

/** 本命名空间的 L0 文件里做子串扫描（精确文件名匹配 —— `aide:a:st1:u1` 绝不会扫到 `…:u10`）。最新的先扫，逐行倒读，读满预算就停。 */
async function scanSessionFiles(stack: TenantStack, key: string, needle: string, max: number): Promise<SeatRecallResult["recent"]> {
  const lower = needle.toLowerCase();
  const hits: SeatRecallResult["recent"] = [];
  if (max <= 0) return hits;
  for await (const line of stack.sessionBuffer.linesNewestFirst(key, SEAT_RECALL_SCAN_BYTES)) {
    if (!line.toLowerCase().includes(lower)) continue;
    const m = line.match(/^\[(.+?)\]\s+(\w+):\s+(.*)$/);
    if (!m) continue;
    hits.push({ role: m[2]!, text: m[3]!.replace(/\\n/g, "\n").replace(/\\\\/g, "\\"), timestamp: m[1]! });
    if (hits.length >= max) break;
  }
  return hits;
}

/**
 * `onStored` 在片段行落进图库的那一刻调（之后还要等向量入库 / 回填 rawVector）：配额的在途预留要在这里放掉 ——
 * 落盘的量已经算进 `seatFragmentCount`，预留再多留到向量入库结束，这段并发来的 remember 会把同一条数两遍、多拒一发。
 */
export async function seatRemember(stack: TenantStack, key: string, rawText: unknown, onStored?: () => void): Promise<{ memoryId: string; text: string }> {
  const text = clampText(rawText, "text");
  const [vector] = await stack.embeddings.embed([text]);
  if (!vector) throw new Error("embedding returned nothing");
  const now = new Date().toISOString();
  const fragment = await stack.fragments.create(
    { userId: key, contentSummary: text, rawVector: "", timestamp: now, lastAccessed: now, accessCount: 0, decayScore: 1, emotionTag: "neutral" },
    key,
  );
  onStored?.();
  await stack.embeddings.upsert(fragment.memoryId, vector, { userId: key, channelId: "", sessionKey: key, emotionTag: "neutral", text });
  await stack.fragments.update(fragment.memoryId, { rawVector: fragment.memoryId });
  log.info({ key, memoryId: fragment.memoryId }, "seat memory remembered");
  return { memoryId: fragment.memoryId, text };
}

export async function seatRecall(stack: TenantStack, key: string, rawQuery: unknown, rawLimit: unknown): Promise<SeatRecallResult> {
  const query = clampText(rawQuery, "query");
  // 取整：`LIMIT ?` 绑小数会被 SQLite 拒（datatype mismatch）
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(rawLimit ?? 8) || 8)));
  const semantic = await stack.recall.recall(query, key, key);
  const byId = new Map<string, SeatRecallHit>();
  for (const f of semantic.fragments) {
    byId.set(f.memoryId, { memoryId: f.memoryId, text: f.contentSummary, score: f.decayScore * f.activationScore, timestamp: f.timestamp, via: "semantic" });
  }
  // 关键词补召回：L1 片段摘要子串（同一命名空间）—— 向量分数在短查询上不可靠，精确词必须命中
  const rows = stack.graph.all<{ memoryId: string; text: string; timestamp: string; decayScore: number }>(
    `SELECT memoryId, contentSummary AS text, timestamp, decayScore FROM fragment
     WHERE userId = ? AND archived = 0 AND icontains(contentSummary, ?)
     ORDER BY timestamp DESC LIMIT ?`,
    key,
    query,
    limit,
  );
  for (const r of rows) {
    if (byId.has(r.memoryId)) continue;
    byId.set(r.memoryId, { memoryId: r.memoryId, text: r.text, score: Number(r.decayScore ?? 1), timestamp: r.timestamp, via: "keyword" });
  }
  const fragments = [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  const recent = await scanSessionFiles(stack, key, query, Math.min(limit, 10));
  // L2 / L3 也有关键词补召回（同一命名空间）：语义路只从本席位的片段种子扩散，短查询/无种子时事件与概念一个都出不来
  const events = new Map<string, SeatRecallResult["events"][number]>();
  for (const e of semantic.events) events.set(e.eventId, { eventId: e.eventId, eventType: e.eventType, outcome: e.outcome, dateRange: e.dateRange, score: e.activationScore });
  const eventRows = stack.graph.all<{ eventId: string; eventType: string; outcome: string; dateRange: string; decayScore: number }>(
    `SELECT eventId, eventType, outcome, dateRange, decayScore FROM event
     WHERE userId = ? AND archived = 0 AND icontains(outcome, ?)
     ORDER BY lastAccessed DESC LIMIT ?`,
    key,
    query,
    limit,
  );
  for (const r of eventRows) {
    if (events.has(r.eventId)) continue;
    events.set(r.eventId, { eventId: r.eventId, eventType: r.eventType, outcome: r.outcome, dateRange: parseDateRange(r.dateRange), score: Number(r.decayScore ?? 1) });
  }
  const concepts = new Map<string, SeatRecallResult["concepts"][number]>();
  for (const c of semantic.concepts) concepts.set(`${c.nodeType}:${c.name}`, { nodeType: c.nodeType, name: c.name, properties: c.properties, score: c.activationScore });
  const conceptRows = stack.graph.all<{ nodeType: string; name: string; properties: unknown }>(
    `SELECT nodeType, name, properties FROM concept
     WHERE userId = ? AND (icontains(name, ?) OR icontains(properties, ?)) LIMIT ?`,
    key,
    query,
    query,
    limit,
  );
  for (const r of conceptRows) {
    const id = `${r.nodeType}:${r.name}`;
    if (concepts.has(id)) continue;
    let props: Record<string, unknown> = {};
    if (typeof r.properties === "string") {
      try {
        props = JSON.parse(r.properties) as Record<string, unknown>;
      } catch {
        props = { raw: r.properties };
      }
    } else if (r.properties && typeof r.properties === "object") props = r.properties as Record<string, unknown>;
    concepts.set(id, { nodeType: r.nodeType, name: r.name, properties: props, score: 1 });
  }
  return {
    query,
    fragments,
    events: [...events.values()].sort((a, b) => b.score - a.score).slice(0, limit),
    concepts: [...concepts.values()].sort((a, b) => b.score - a.score).slice(0, limit),
    recent,
  };
}

export interface SeatForgetResult {
  /** 删掉的 L1 片段数（= memoryIds.length） */
  deleted: number;
  memoryIds: string[];
  events: number;
  concepts: number;
  l0Lines: number;
  /** 2026-10-23 · 画像块里删掉的条目行数（含子串的行） */
  profileLines: number;
}

/**
 * 遗忘 = 该命名空间里**每一处**能把这件事召回的表示都删掉（review#1 F1）：
 *   L1 片段 + 向量、挂在这些片段上的 L2 事件（及子串命中的事件）、子串命中的 L3 概念 + 因事件被删而孤立的话题概念、含该子串的 L0 行
 *   （否则下一次蒸馏会把它抽回来）。与蒸馏互斥（exclusive）。
 *   - memoryId 模式：以那条片段的正文当子串（remember 直写的片段正文不在 L0 里，删不到也无所谓）；
 *   - query 模式：子串本身。
 */
export async function seatForget(stack: TenantStack, key: string, args: { memoryId?: unknown; query?: unknown }): Promise<SeatForgetResult> {
  const memoryId = typeof args.memoryId === "string" ? args.memoryId.trim() : "";
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!memoryId && !query) throw new SeatInputError("forget needs memoryId or query");
  return exclusive(stack, key, "forget", async () => {
    let needle = query;
    let fragmentIds: string[] = [];
    if (memoryId) {
      const rows = stack.graph.all<{ memoryId: string; text: string }>("SELECT memoryId, contentSummary AS text FROM fragment WHERE memoryId = ? AND userId = ?", memoryId, key);
      if (rows.length === 0) return { deleted: 0, memoryIds: [], events: 0, concepts: 0, l0Lines: 0, profileLines: 0 };
      fragmentIds = rows.map((r) => r.memoryId);
      needle = rows[0]!.text;
    } else {
      const rows = stack.graph.all<{ memoryId: string }>("SELECT memoryId FROM fragment WHERE userId = ? AND icontains(contentSummary, ?) LIMIT 500", key, needle);
      fragmentIds = rows.map((r) => r.memoryId);
    }
    // L2：挂在这些片段上的事件 ∪（query 模式）outcome 含子串的事件；记下它们涉及的概念名
    const q = memoryId ? "" : needle;
    const eventRows = stack.graph.all<{ eventId: string; involved: string }>(
      `SELECT e.eventId AS eventId, e.involvedConcepts AS involved FROM event e
       WHERE e.userId = ?
         AND (EXISTS (SELECT 1 FROM edge g WHERE g.dst = 'E:' || e.eventId AND g.rel = 'PART_OF' AND g.src IN (SELECT 'F:' || value FROM json_each(?)))
              OR (? <> '' AND icontains(e.outcome, ?)))`,
      key,
      JSON.stringify(fragmentIds),
      q,
      q,
    );
    const eventIds = eventRows.map((r) => r.eventId);
    const involved = new Set<string>();
    for (const r of eventRows) for (const n of parseStringArray(r.involved)) involved.add(n);
    if (fragmentIds.length) {
      stack.graph.deleteFragments(fragmentIds, key);
      await stack.embeddings.deleteMany(fragmentIds);
    }
    stack.graph.deleteEvents(eventIds, key);
    // L3：名字/属性含子串的概念（query 模式）+ 事件删光后孤立的话题概念
    const conceptRows = stack.graph.all<{ name: string }>(
      `SELECT c.name AS name FROM concept c
       WHERE c.userId = ?
         AND ((? <> '' AND (icontains(c.name, ?) OR icontains(c.properties, ?)))
              OR (c.name IN (SELECT value FROM json_each(?))
                  AND NOT EXISTS (SELECT 1 FROM edge g WHERE g.dst = 'C:' || c.userId || char(31) || c.name AND g.rel = 'INVOLVES')))`,
      key,
      q,
      q,
      q,
      JSON.stringify([...involved]),
    );
    const conceptNames = conceptRows.map((r) => r.name);
    stack.graph.deleteConcepts(conceptNames, key);
    const l0Lines = needle ? await stack.sessionBuffer.removeLines(key, needle) : 0;
    // 2026-10-23 · 画像块里含子串的条目行一并删（否则下一轮照样注入；标题行不参与匹配）
    const profileLines = needle ? stack.profiles.removeLines(key, needle) : 0;
    stack.anchor.invalidate(key);
    log.info({ key, mode: memoryId ? "memoryId" : "query", fragments: fragmentIds.length, events: eventIds.length, concepts: conceptNames.length, l0Lines, profileLines }, "seat memory forgotten");
    return { deleted: fragmentIds.length, memoryIds: fragmentIds, events: eventIds.length, concepts: conceptNames.length, l0Lines, profileLines };
  });
}

export interface SeatMessage {
  /** L0 行的角色写成 `User` / `Assistant`（session-buffer.parseLines 只认这两个大写形；席位回复以外一律记成 User） */
  role: "User" | "Assistant";
  content: string;
}

/** 一次 append 实际会写进 L0 的行：最多 50 条、每条截到 20,000 字符、空内容丢掉。API 层按这份结果记配额。 */
export function normalizeSeatMessages(rawMessages: unknown): SeatMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) throw new SeatInputError("messages must be a non-empty array");
  const out: SeatMessage[] = [];
  for (const m of rawMessages.slice(0, 50)) {
    const role = m && typeof m === "object" && typeof (m as { role?: unknown }).role === "string" ? ((m as { role: string }).role.trim() || "user") : "user";
    const content = m && typeof m === "object" ? (m as { content?: unknown }).content : undefined;
    if (typeof content !== "string" || !content.trim()) continue;
    out.push({ role: /^assistant$/i.test(role) ? "Assistant" : "User", content: content.length > 20_000 ? content.slice(0, 20_000) : content });
  }
  return out;
}

/** 每个栈里已经有一发后台蒸馏在排队 / 在跑的命名空间（不叠第二发：每一发都要读一遍缓冲）。 */
const distillPending = new WeakMap<object, Set<string>>();

/** 后台蒸馏这一个命名空间，不等它。返回 false = 已经有一发在途。 */
export function kickDistill(stack: TenantStack, key: string, why: string): boolean {
  let pending = distillPending.get(stack.distiller);
  if (!pending) {
    pending = new Set();
    distillPending.set(stack.distiller, pending);
  }
  if (pending.has(key)) return false;
  pending.add(key);
  const set = pending;
  void stack.distiller
    .distillNow(key)
    .catch((err) => {
      // 被额度拒掉不是故障（拒绝那一行由配额自己记）
      if (err instanceof DistillRefusedError) log.debug({ key, why, reason: err.message }, "background distill refused");
      else log.warn({ key, why, err }, "threshold distill failed");
    })
    .finally(() => set.delete(key));
  return true;
}

/**
 * `softBytes` > 0：活动缓冲到这么多字节也触发蒸馏（行数阈值之外的第二个判据 —— 行很长时不必等满行数）。
 * `onStored` 在全部消息写进 L0 文件之后、数行 / 量字节之前调：配额的在途预留在这里放掉（落盘的字节已经算进 `activeBytes`，不再两边都算）。
 */
export async function seatAppend(
  stack: TenantStack,
  key: string,
  rawMessages: unknown,
  threshold: number,
  softBytes = 0,
  onStored?: () => void,
): Promise<{ appended: number; l0Lines: number; distillQueued: boolean }> {
  let appended = 0;
  for (const m of normalizeSeatMessages(rawMessages)) {
    await stack.sessionBuffer.append(key, m.role, m.content);
    appended++;
  }
  onStored?.();
  stack.distiller.recordActivity(key);
  const l0Lines = await stack.sessionBuffer.countActiveLines(key);
  let distillQueued = false;
  if ((threshold > 0 && l0Lines >= threshold) || (softBytes > 0 && (await stack.sessionBuffer.activeBytes(key)) >= softBytes)) {
    distillQueued = true;
    // 不等它：阈值蒸馏在后台跑，席位轮此刻就回去（rubric R2「不阻塞席位轮」）
    kickDistill(stack, key, "threshold");
  }
  return { appended, l0Lines, distillQueued };
}

export async function seatCounts(stack: TenantStack, key: string): Promise<SeatMemoryCounts> {
  const row = stack.graph.get<{ l1: number; l2: number; l3: number }>(
    `SELECT (SELECT count(*) FROM fragment WHERE userId = ?1 AND archived = 0) AS l1,
            (SELECT count(*) FROM event WHERE userId = ?1 AND archived = 0) AS l2,
            (SELECT count(*) FROM concept WHERE userId = ?1) AS l3`,
    key,
  );
  // 按块数换行，一次最多读 16 MiB：历史再大，这一步内存只用一块、读的字节也有顶（从前整文件读进来再 split，几个并发就能把进程推过 MemoryMax）
  const l0 = await stack.sessionBuffer.countLines(key);
  return { l0Lines: l0.lines, ...(l0.estimated ? { l0LinesEstimated: true as const } : {}), l1: row?.l1 ?? 0, l2: row?.l2 ?? 0, l3: row?.l3 ?? 0, vectors: await stack.embeddings.countByUser(key), profileChars: stack.profiles.chars(key) };
}

export async function seatSummary(stack: TenantStack, key: string): Promise<SeatMemorySummary> {
  const [counts, recent] = await Promise.all([seatCounts(stack, key), stack.sessionBuffer.readRecent(key, 20)]);
  const rows = stack.graph.all<{ memoryId: string; text: string; timestamp: string; decayScore: number }>(
    `SELECT memoryId, contentSummary AS text, timestamp, decayScore FROM fragment
     WHERE userId = ? AND archived = 0
     ORDER BY timestamp DESC LIMIT 10`,
    key,
  );
  return {
    namespace: key,
    counts,
    recent: recent.map((m) => ({ role: m.role, content: m.content, ...(m.timestamp ? { timestamp: m.timestamp } : {}) })),
    fragments: rows.map((r) => ({ memoryId: r.memoryId, text: r.text, timestamp: r.timestamp, decayScore: Number(r.decayScore ?? 1) })),
    profile: seatProfileGet(stack, key),
  };
}

/** 清空 = 与蒸馏互斥地删光五处（拿不到锁 ⇒ MemoryBusyError → 503，不带锁硬来）。 */
export async function seatClear(stack: TenantStack, key: string): Promise<{ before: SeatMemoryCounts; after: SeatMemoryCounts; files: number }> {
  return exclusive(stack, key, "clear", async () => {
    const before = await seatCounts(stack, key);
    stack.graph.deleteUser(key);
    await stack.embeddings.deleteByUser(key);
    const files = await stack.sessionBuffer.purge(key);
    stack.anchor.invalidate(key);
    const after = await seatCounts(stack, key);
    log.info({ key, before, files }, "seat memory cleared");
    return { before, after, files };
  });
}

export async function seatDistill(stack: TenantStack, key: string): Promise<{ outcome: "done" | "skipped"; counts: SeatMemoryCounts }> {
  const outcome = await stack.distiller.distillNow(key);
  return { outcome, counts: await seatCounts(stack, key) };
}

const seatProfileOf = (b: ProfileBlock | null): SeatProfile => ({ text: b?.text ?? "", version: b?.version ?? 0, updatedAt: b?.updatedAt ?? "", updatedBy: b?.updatedBy ?? "", maxChars: PROFILE_MAX_CHARS });

/** 2026-10-23 · 画像块（Letta 式，`storage/profile-block.ts`）：Studio 每轮起轮前取一次注入提示词。不读 L0、不调模型。 */
export function seatProfileGet(stack: TenantStack, key: string): SeatProfile {
  return seatProfileOf(stack.profiles.get(key));
}

/**
 * 2026-10-23 · 模型侧编辑画像块（append / replace / rewrite）。与蒸馏互斥（蒸馏后的重写与席位轮中的编辑不互相覆盖）；
 * `baseVersion` 在场且不是当前版本 ⇒ SeatProfileConflictError（409，带当前块）；超上限 / old 找不到 ⇒ SeatInputError（400）。
 */
export async function seatProfileEdit(stack: TenantStack, key: string, args: { op: unknown; text: unknown; old: unknown; baseVersion: unknown }): Promise<SeatProfile> {
  const op = typeof args.op === "string" ? args.op.trim() : "";
  if (!(PROFILE_OPS as readonly string[]).includes(op)) throw new SeatInputError(`profile op must be one of ${PROFILE_OPS.join(" / ")}`);
  const text = typeof args.text === "string" ? args.text : "";
  if (text.length > MAX_TEXT) throw new SeatInputError(`text must be at most ${MAX_TEXT} characters`);
  const old = typeof args.old === "string" ? args.old : undefined;
  const baseVersion = args.baseVersion === undefined || args.baseVersion === null ? undefined : Number(args.baseVersion);
  if (baseVersion !== undefined && (!Number.isInteger(baseVersion) || baseVersion < 0)) throw new SeatInputError("baseVersion must be a non-negative integer");
  return exclusive(stack, key, "profile", async () => {
    const current = stack.profiles.get(key);
    // review#1 @ 049a21af [2] · 先比版本再应用编辑：过期的 baseVersion 一律 409 带当前块（否则 replace 的 old 因块已变找不到会先撞 400，模型拿不到当前块）
    if (baseVersion !== undefined && (current?.version ?? 0) !== baseVersion) throw new SeatProfileConflictError(seatProfileOf(current));
    let next: string;
    try {
      next = applyProfileOp(current?.text ?? "", op as ProfileOp, text, old);
    } catch (err) {
      if (err instanceof ProfileInputError) throw new SeatInputError(err.message);
      throw err;
    }
    try {
      const block = stack.profiles.set(key, next, "model", baseVersion === undefined ? {} : { expectedVersion: baseVersion });
      log.info({ key, op, version: block.version, chars: block.text.length }, "seat profile edited");
      return seatProfileOf(block);
    } catch (err) {
      if (err instanceof ProfileConflictError) throw new SeatProfileConflictError(seatProfileOf(err.current));
      if (err instanceof ProfileTooLongError) throw new SeatInputError(err.message);
      throw err;
    }
  });
}
