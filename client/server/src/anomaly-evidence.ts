import { sanitizeAnomalyText, type AnomalyInput } from "./anomaly-bug.js";

// T316 ② · 从 80 提到 400：举证窗要能锚定举报本身。10-14 16:46 一轮 194 件、被举报的那次 ok:false 在第 ~36 件，
// 80 件的环早把它挤掉了，分诊只能判 uncertain（花 10.9 s）。一件事件的每个字符串都截在 MAX_VALUE_CHARS，400 件仍有界。
const MAX_EVENTS = 400;
const MAX_VALUE_CHARS = 2_400;
const MAX_RENDERED_CHARS = 24_000;
/** T316 ② · 锚定段的预算（整体预算的一半）：锚点事件及其配对先进，再按离锚点的远近补邻近事件（± ANCHOR_SPAN 件），整件取。 */
const ANCHOR_BUDGET_CHARS = 12_000;
const ANCHOR_SPAN = 3;
const ANCHOR_MAX = 4;
/** 锚文本里短于这个长度的词不参与匹配（"exit"、"error" 之类到处都是）。 */
const ANCHOR_TOKEN_MIN = 6;
const SENSITIVE_KEY = /(?:authorization|cookie|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|session[_-]?id|card|pan|ssn|token|secret|password)/i;

/** T316 ② · 举报锚定的结果：none = 没给锚文本；found = 举报说的事件在窗口里；not_found = 事件流里找不到举报说的东西（窗口照旧留尾）。 */
export type AnomalyEvidenceAnchor = "none" | "found" | "not_found";

export interface AnomalyEvidenceSnapshot {
  source: "host_turn_events";
  /** The retained window is whole-event and fully paired. With `droppedEvents > 0` it is the turn's most recent part, not the whole turn. */
  complete: boolean;
  callCount: number;
  resultCount: number;
  /** Events of the turn that are not in the window (the head, and with an anchored window the gap between the anchored segment and the tail). Absent on rows stored before the window kept the tail. */
  droppedEvents?: number;
  /** T316 ② · 举报锚定（见 `AnomalyEvidenceAnchor`）；老行 / `missingAnomalyEvidence` 没有这一格 ⇒ none。 */
  anchor?: AnomalyEvidenceAnchor;
  /** T316 ② · 锚点事件的轮内位置（`text` 里的编号），found 时非空。 */
  anchoredAt?: number[];
  text: string;
}

type EvidenceEvent =
  | { kind: "tool_call"; toolUseId: string | null; name: string; input: unknown }
  | { kind: "tool_result"; toolUseId: string | null; isError: boolean; output: unknown };

function safeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value ?? null;
  if (typeof value === "string") return sanitizeAnomalyText(value, MAX_VALUE_CHARS);
  if (depth >= 4) return "[TRUNCATED_DEPTH]";
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => safeValue(entry, depth + 1));
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 40);
    return Object.fromEntries(entries.map(([key, entry]) => [key, SENSITIVE_KEY.test(key) ? "[REDACTED]" : safeValue(entry, depth + 1)]));
  }
  return sanitizeAnomalyText(String(value), MAX_VALUE_CHARS);
}

function isFileBug(name: string): boolean {
  return name === "file_bug" || /(?:^|__)file_bug$/.test(name);
}

/**
 * T316 ② · 举报自己说的东西（filer 的 attemptContext / operation / tool / errorSignature / summary）：举证窗按它锚定。
 * 只是文本，不进任何持久状态。
 */
export function anomalyAnchorText(input: Pick<AnomalyInput, "attemptContext" | "operation" | "tool" | "errorSignature" | "summary">): string {
  return [input.attemptContext, input.operation, input.tool, input.errorSignature, input.summary].filter((s): s is string => typeof s === "string" && s.length > 0).join("\n");
}

/** 锚文本 → 参与匹配的词（≥ ANCHOR_TOKEN_MIN 字、含字母、去重、小写）。 */
function anchorTokens(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/[^A-Za-z0-9_./:\-]+/)) {
    const t = raw.toLowerCase();
    if (t.length < ANCHOR_TOKEN_MIN || !/[a-z]/.test(t)) continue;
    seen.add(t);
  }
  return [...seen];
}

/**
 * Host-owned, in-memory evidence for one live model turn. The transport feeds this from raw
 * tool_call/tool_result protocol events; the filing model can describe intent, but cannot omit a
 * contradictory result from this sequence. Nothing here is a second durable state source.
 */
export class AnomalyTurnEvidence {
  private events: EvidenceEvent[] = [];
  private dropped = 0;

  reset(): void {
    this.events = [];
    this.dropped = 0;
  }

  // 2026-09-21 · 窗口留**尾**不留头：file_bug 总是紧跟在出事的那次调用之后，而长轮（几十上百次工具调用）
  // 的头 80 个事件里根本没有它——从前丢的恰恰是尾巴，分诊看不到现场，只能保守立案。
  private push(event: EvidenceEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.shift();
      this.dropped += 1;
    }
  }

  recordToolUse(name: string, input: unknown, toolUseId?: string | null): void {
    this.push({ kind: "tool_call", toolUseId: toolUseId?.trim() || null, name, input: safeValue(input) });
  }

  recordToolResult(toolUseId: string | null | undefined, output: unknown, isError = false): void {
    this.push({ kind: "tool_result", toolUseId: toolUseId?.trim() || null, isError, output: safeValue(output) });
  }

  /**
   * T316 ② · 锚定：在 `relevant` 里找举报说的事件 —— 锚文本里出现的 tool_use id（最强）、以及只在少数事件里出现的长词（命令片段、
   * 错误类名、文件名）。返回命中的下标（分高在前、同分新在前），至多 ANCHOR_MAX 个；锚文本为空 ⇒ null（= none）。
   */
  private anchorsOf(relevant: readonly EvidenceEvent[], lines: readonly string[], anchorText: string | undefined): number[] | null {
    if (!anchorText || !anchorText.trim()) return null;
    const lowerLines = lines.map((l) => l.toLowerCase());
    const haystack = anchorText.toLowerCase();
    const rareMax = Math.max(2, Math.ceil(relevant.length * 0.1));
    const tokens = anchorTokens(anchorText).map((t) => ({ t, hits: lowerLines.filter((l) => l.includes(t)).length })).filter((x) => x.hits > 0 && x.hits <= rareMax);
    const scored = relevant.map((event, index) => {
      let score = 0;
      if (event.toolUseId && event.toolUseId.length >= ANCHOR_TOKEN_MIN && haystack.includes(event.toolUseId.toLowerCase())) score += 10;
      for (const { t } of tokens) if (lowerLines[index]!.includes(t)) score += 1;
      return { index, score };
    }).filter((x) => x.score > 0);
    scored.sort((a, b) => b.score - a.score || b.index - a.index);
    return scored.slice(0, ANCHOR_MAX).map((x) => x.index);
  }

  snapshot(anchorText?: string): AnomalyEvidenceSnapshot {
    // Cut at the filing call that is in flight (the last one). An earlier filing in the same turn, and its
    // result, are this workflow's own traffic: cutting at the *first* one hid everything a second filing
    // was about.
    const fileBugIds = new Set<string>();
    let fileBugAt = -1;
    this.events.forEach((event, index) => {
      if (event.kind !== "tool_call" || !isFileBug(event.name)) return;
      fileBugAt = index;
      if (event.toolUseId) fileBugIds.add(event.toolUseId);
    });
    let relevant = (fileBugAt >= 0 ? this.events.slice(0, fileBugAt) : this.events).filter((event) =>
      event.kind === "tool_call" ? !isFileBug(event.name) : !(event.toolUseId && fileBugIds.has(event.toolUseId)),
    );

    // Whole events only, inside the render budget. Positions are by place in the turn, so a window that
    // starts at 57 says by itself that a head is missing (a gap inside the window is a result that went
    // with that head, or — with an anchored window — the stretch between the anchored segment and the tail).
    const render = (event: EvidenceEvent): string =>
      event.kind === "tool_call"
        ? `CALL id=${event.toolUseId ?? "missing"} name=${event.name} input=${JSON.stringify(event.input)}`
        : `RESULT id=${event.toolUseId ?? "missing"} isError=${event.isError} output=${JSON.stringify(event.output)}`;
    const allLines = relevant.map(render);
    const cost = (index: number): number => allLines[index]!.length + 8;

    // T316 ② · 锚定段：锚点事件 + 它们的配对先进，再按离锚点的远近补 ± ANCHOR_SPAN 件；整件取、不超 ANCHOR_BUDGET_CHARS。
    const anchors = this.anchorsOf(relevant, allLines, anchorText);
    const anchor: AnomalyEvidenceAnchor = anchors === null ? "none" : anchors.length > 0 ? "found" : "not_found";
    const kept = new Set<number>();
    let used = 0;
    if (anchors && anchors.length > 0) {
      const partnerOf = (index: number): number | null => {
        const e = relevant[index]!;
        if (!e.toolUseId) return null;
        const want = e.kind === "tool_call" ? "tool_result" : "tool_call";
        const at = relevant.findIndex((x, i) => i !== index && x.kind === want && x.toolUseId === e.toolUseId);
        return at >= 0 ? at : null;
      };
      const take = (index: number): boolean => {
        if (kept.has(index)) return true;
        if (used + cost(index) > ANCHOR_BUDGET_CHARS) return false;
        kept.add(index);
        used += cost(index);
        return true;
      };
      for (const a of anchors) {
        if (!take(a)) continue;
        const p = partnerOf(a);
        if (p !== null) take(p);
      }
      // 邻近事件：按与最近锚点的距离从近到远，同距离新的先；每件都连同它的配对一起进（配对可能落在 ± ANCHOR_SPAN 之外 —— 整对取，窗口才配得齐）
      const near: Array<{ index: number; dist: number }> = [];
      for (let index = 0; index < relevant.length; index += 1) {
        if (kept.has(index)) continue;
        const dist = Math.min(...anchors.map((a) => Math.abs(a - index)));
        if (dist <= ANCHOR_SPAN) near.push({ index, dist });
      }
      near.sort((x, y) => x.dist - y.dist || y.index - x.index);
      for (const { index } of near) {
        const p = partnerOf(index);
        if (p !== null && !kept.has(p) && used + cost(index) + cost(p) > ANCHOR_BUDGET_CHARS) continue; // 整对装不下就都不进
        if (!take(index)) continue;
        if (p !== null) take(p);
      }
    }

    // Tail: newest first, whole events, inside what the anchored segment left of the budget. The newest events are
    // the ones the candidate is usually about.
    let budget = MAX_RENDERED_CHARS - used;
    let start = relevant.length;
    while (start > 0 && (kept.has(start - 1) || cost(start - 1) <= budget)) {
      if (!kept.has(start - 1)) budget -= cost(start - 1);
      start -= 1;
    }
    for (let index = start; index < relevant.length; index += 1) kept.add(index);
    // Not even the newest event fits and nothing is anchored: keep its head for diagnosis, but a cut event can never be complete.
    const cutNewest = kept.size === 0 && relevant.length > 0;
    if (cutNewest) kept.add(relevant.length - 1);

    const order = [...kept].sort((a, b) => a - b);
    const anchoredAt = (anchors ?? []).filter((a) => kept.has(a)).map((a) => this.dropped + a + 1).sort((a, b) => a - b);
    let dropped = this.dropped + (relevant.length - order.length);
    let positions = order.map((index) => this.dropped + index + 1);
    relevant = order.map((index) => relevant[index]!);
    let lines = order.map((index) => allLines[index]!);
    if (cutNewest) lines[0] = `${lines[0]!.slice(0, MAX_RENDERED_CHARS - 1)}…`;

    // Results whose call is not in the window belong to the part that was left out, not to a pairing failure of
    // the window. Anywhere in the window, not only its first lines: with parallel calls (CALL a, CALL b, RESULT a,
    // RESULT b) a head that ends between the two calls leaves RESULT a behind CALL b. A call always precedes its
    // result, so an id-bearing result without its call here can only belong to a dropped stretch. A cut newest event
    // stays for diagnosis; it is never complete anyway.
    if (dropped > 0 && !cutNewest) {
      const retainedCalls = new Set(relevant.flatMap((event) => (event.kind === "tool_call" && event.toolUseId ? [event.toolUseId] : [])));
      const keep = relevant.map((event) => event.kind !== "tool_result" || !event.toolUseId || retainedCalls.has(event.toolUseId));
      dropped += keep.filter((k) => !k).length;
      relevant = relevant.filter((_, index) => keep[index]);
      lines = lines.filter((_, index) => keep[index]);
      positions = positions.filter((_, index) => keep[index]);
    }

    const calls = relevant.filter((event): event is Extract<EvidenceEvent, { kind: "tool_call" }> => event.kind === "tool_call");
    const results = relevant.filter((event): event is Extract<EvidenceEvent, { kind: "tool_result" }> => event.kind === "tool_result");
    const callIds = new Set(calls.map((event) => event.toolUseId).filter((id): id is string => !!id));
    const resultIds = new Set(results.map((event) => event.toolUseId).filter((id): id is string => !!id));
    // Fail closed when the provider omitted ids/results or a call is still waiting for its result.
    const paired =
      calls.length > 0 &&
      callIds.size === calls.length &&
      resultIds.size === results.length &&
      callIds.size === resultIds.size &&
      calls.every((event) => !!event.toolUseId && resultIds.has(event.toolUseId));
    const text = lines.map((line, index) => `${positions[index]}. ${line}`).join("\n");
    return { source: "host_turn_events", complete: paired && !cutNewest, callCount: calls.length, resultCount: results.length, droppedEvents: dropped, anchor, ...(anchoredAt.length > 0 ? { anchoredAt } : {}), text };
  }
}

export function missingAnomalyEvidence(reason: string): AnomalyEvidenceSnapshot {
  return {
    source: "host_turn_events",
    complete: false,
    callCount: 0,
    resultCount: 0,
    droppedEvents: 0,
    anchor: "none",
    text: sanitizeAnomalyText(reason, 600),
  };
}
