/**
 * T67 · carry-over 历史审计。
 *
 * 输入只接已经过权限过滤的项目快照；本模块不碰 DB、不猜用户权限。HTTP 层把 owner 可见的
 * queue/runLog + 非人类 Chat 消息喂进来，这里负责建立母集、逐件分类和旧/新命名策略回放。
 *
 * 重要口径："控制流是否收敛" 与 "文本里是否出现 carry-over" 是两件事。T51 后大量 pass-2
 * finding 已不计数甚至当轮已修，但旧 prompt 仍强制叫 carry-over；本模块把它们归为
 * resolved/converged_labeled，不能和真正 unresolved 的移交混算。
 */
import type { ChatMessage, QueueItem } from "@genkiai-studio/shared/types";
import { NON_HUMAN_CHAT_AUTHORS, peerSuggestionOf } from "@genkiai-studio/shared/types";

export const T47_STARTED_AT = Date.parse("2026-08-03T00:00:00+09:00");
export const T51_POLICY_AT = Date.parse("2026-08-05T00:00:00+09:00");

export type CarryOverGate = "grade" | "review" | "other";
export type CarryOverExit = "pass" | "budget" | "human" | "other";
export type CarryOverOutcome = "resolved" | "converged_labeled" | "unresolved" | "needs_review";
export type CarryOverDisposition = "carry_over" | "resolved_note";
export type CarryOverSubject = "product" | "freeze_rubric" | "guard" | "unknown";
export type CarryOverCause =
  | "A_true_unresolved_grade"
  | "B_converged_guard_label"
  | "C_fixed_label"
  | "D_review_or_exit"
  | "E_needs_review";

export interface CarryOverAuditProject {
  id: string;
  name: string;
  queue: QueueItem[];
  messages: ChatMessage[];
}

export interface CarryOverAuditEvent {
  id: string;
  at: number;
  era: "pre_t51" | "post_t51";
  projectId: string;
  projectName: string;
  itemId?: string;
  itemTitle?: string;
  surface: "run_log" | "message";
  locator: string;
  sourceEventId: string;
  occurrenceIndex: number;
  findingIndex: number;
  /** grade/review 是 gate phase；无法从这一处文本判断时显式为 other，不留隐含空值。 */
  phase: CarryOverGate;
  gate: CarryOverGate;
  exit: CarryOverExit;
  pass: number | null;
  verdict: number | null;
  outcome: CarryOverOutcome;
  subject: CarryOverSubject;
  cause: CarryOverCause;
  legacyDisposition: "carry_over";
  currentDisposition: CarryOverDisposition;
  excerpt: string;
}

export interface CarryOverAuditGroup {
  id: string;
  projectId: string;
  projectName: string;
  itemId: string | null;
  era: "pre_t51" | "post_t51";
  pass: number | null;
  verdict: number | null;
  findings: number;
  carryOverFindings: number;
  resolvedFindings: number;
  causes: CarryOverCause[];
}

export interface CarryOverPassDistribution {
  groups: number;
  passKnown: number;
  passLe2: number;
  maxPass: number | null;
  medianPass: number | null;
}

export interface CarryOverAudit {
  since: number;
  until: number;
  projects: Array<{ id: string; name: string; queueItems: number; messages: number; events: number }>;
  events: CarryOverAuditEvent[];
  groups: CarryOverAuditGroup[];
  summary: {
    total: number;
    byProject: Record<string, number>;
    byGate: Record<CarryOverGate, number>;
    byOutcome: Record<CarryOverOutcome, number>;
    bySubject: Record<CarryOverSubject, number>;
    byCause: Record<CarryOverCause, number>;
    byExit: Record<CarryOverExit, number>;
    passDistribution: Record<"pre_t51" | "post_t51", CarryOverPassDistribution>;
    legacyCarryOver: number;
    currentCarryOver: number;
    resolvedNotes: number;
  };
}

const CARRY_OVER_RE = /carry[ -]over/gi;
const RESOLVED_RE = /\b(?:fixed|resolved|repaired|landed|applied in-pass)\b|已(?:修|解决|落地)|当轮已修|产品面零改动/i;
const CONVERGED_RE = /\bnon-countable\b|不计数|n\s*=\s*0|(?:failed|required)\s*=\s*0|(?:GRADE_FAILED|REVIEW_REQUIRED)[:：]\s*0/i;
const UNRESOLVED_RE = /\b(?:remaining|unresolved|outstanding|not fixed|awaits|queued|failing|broken freeze)\b|未(?:修|解决)|待(?:修|排期|处理)|冻结.*(?:坏|失败)/i;
const EXPLICIT_UNRESOLVED_RE = /\bnot (?:yet )?fixed\b|\bunfixed\b|(?:仍|尚)未(?:修|解决)/i;
/** “fix landed, but ... still failing” 这类句子的终态在转折后；不能被前半句的 resolved 词抢先。 */
const ACTIVE_UNRESOLVED_RE =
  /\b(?:still|remains?|continues? to be)\s+(?:failing|broken|unresolved|outstanding)\b|\b(?:but|however|yet)\b[^.!?\n]{0,200}\b(?:failing|broken|unresolved|outstanding|not fixed)\b|(?:仍|尚).{0,40}(?:失败|未修|未解决|有缺口)|(?:但|不过|然而).{0,80}(?:仍|尚|失败|未修|未解决|有缺口)/i;

interface CarryOverOccurrence {
  index: number;
  context: string;
}

/**
 * 一个 Carry-over heading 是一个来源 occurrence，不保证只含一个 finding。按 markdown bullet /
 * `R<n>` 行拆成最终处置行；pass/verdict 仍从完整 occurrence 取，避免把来源元数据复制进分类文本。
 */
function findingContexts(context: string): string[] {
  const lines = context.split("\n");
  if (/^\s{0,3}#{1,6}\s/.test(lines[0] ?? "")) lines.shift();
  const body = lines
    .join("\n")
    .replace(/([.;]\s+)(?=(?:\*\*)?R\d+\b)/g, "$1\n")
    .trim();
  if (!body) return [context];

  const chunks: string[] = [];
  let current = "";
  for (const line of body.split("\n")) {
    const startsFinding = /^\s*(?:[-*+]\s+|\d+[.)]\s+|(?:\*\*)?R\d+\b)/i.test(line);
    if (startsFinding) {
      if (current.trim()) chunks.push(current.trim());
      current = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, "");
    } else if (current) {
      current += `\n${line}`;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.length > 0 ? chunks : [body];
}

/**
 * 一条 assistant 消息可能同时含多个 Carry-over 小节；按消息整段建一件会把「一个已修、一个未修」
 * 错并成同一处置。这里逐字面出现点建母集，并优先截取该 markdown 小节（否则截所在段落）。
 */
function carryOverOccurrences(text: string): CarryOverOccurrence[] {
  const matches = [...text.matchAll(CARRY_OVER_RE)];
  return matches.map((match, index) => {
    const at = match.index ?? 0;
    const lineStart = text.lastIndexOf("\n", at - 1) + 1;
    const lineEndRaw = text.indexOf("\n", at);
    const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
    const line = text.slice(lineStart, lineEnd);
    const isHeading = /^\s{0,3}#{1,6}\s/.test(line);
    let end: number;
    if (isHeading) {
      const headingLevel = (line.match(/^\s{0,3}(#{1,6})\s/)?.[1] ?? "#").length;
      const nextHeading = new RegExp(`^\\s{0,3}#{1,${headingLevel}}\\s`, "gm");
      nextHeading.lastIndex = lineEnd;
      end = nextHeading.exec(text)?.index ?? text.length;
    } else {
      const paragraphEnd = text.indexOf("\n\n", lineEnd);
      const nextOccurrence = matches[index + 1]?.index;
      end = Math.min(paragraphEnd < 0 ? text.length : paragraphEnd, nextOccurrence ?? text.length);
    }
    // 上文只带当前行之前至多 160 字；主体保留本小节/段落，最终 excerpt 仍有 500 字上限。
    const start = Math.max(0, isHeading ? lineStart : at - 160);
    return { index, context: text.slice(start, end) };
  });
}

function passOf(text: string): number | undefined {
  const m = text.match(/(?:after\s+)?pass(?:es)?\s*#?\s*(\d+)|(?:grade|review)\s*#\s*(\d+)/i);
  const raw = m?.[1] ?? m?.[2];
  return raw === undefined ? undefined : Number.parseInt(raw, 10);
}

function verdictOf(text: string): number | undefined {
  const m = text.match(/(?:GRADE_FAILED|REVIEW_REQUIRED)[:：]\s*(\d+)|(?:failed|required)\s*=\s*(\d+)/i);
  const raw = m?.[1] ?? m?.[2];
  return raw === undefined ? undefined : Number.parseInt(raw, 10);
}

function gateOf(text: string, phase?: string): CarryOverGate {
  // runLog 的结构化 phase 最权威；Chat 再用该闸自己的报数/产物判，不能因 review 正文提到
  // “belongs to grade gate” 就倒算成 grade 事件。
  if (phase === "grade" || phase === "review") return phase;
  if (/(?:REVIEW_REQUIRED|review\s*(?:pass|#)|quality gate|AUDIT\.md|out-of-scope)|质量闸|复审/i.test(text)) return "review";
  if (/(?:GRADE_FAILED|grade\s*(?:pass|#)|rubric gate|\bgrader\b)|打分闸/i.test(text)) return "grade";
  return "other";
}

function exitOf(text: string): CarryOverExit {
  if (/budget|预算/i.test(text)) return "budget";
  if (/closed by decision|human acceptance|验收通过|人工关闸|拍板/i.test(text)) return "human";
  if (/\bpass\b|第\s*\d+\s*轮/i.test(text)) return "pass";
  return "other";
}

function outcomeOf(text: string): CarryOverOutcome {
  // 同一段常写「remaining finding 已在 pass 内修掉」；最终处置以修复事实优先，不能再叫未解决。
  // 但显式否定与转折后的活跃失败必须先拦住，不能被前半句的 fixed/landed 误判成已修。
  if (EXPLICIT_UNRESOLVED_RE.test(text) || ACTIVE_UNRESOLVED_RE.test(text)) return "unresolved";
  if (RESOLVED_RE.test(text)) return "resolved";
  if (CONVERGED_RE.test(text)) return "converged_labeled";
  if (UNRESOLVED_RE.test(text)) return "unresolved";
  return "needs_review";
}

function subjectOf(text: string): CarryOverSubject {
  if (/product(?:ion)?\s+(?:behavior|code|path|failure)|产品(?:行为|链路|缺口)|真实产品/i.test(text)) return "product";
  if (/broken freeze|freeze|frozen rubric|rubric failure|冻结(?:破坏|失败)|判据(?:错误|未满足)/i.test(text)) return "freeze_rubric";
  if (/guard|verifier|check|probe|scanner|harness|fixture|assert|test depth|守卫|探针|检查|夹具|验证债/i.test(text)) return "guard";
  return "unknown";
}

function causeOf(gate: CarryOverGate, exit: CarryOverExit, outcome: CarryOverOutcome, subject: CarryOverSubject): CarryOverCause {
  if (gate === "review" || exit === "human" || exit === "budget") return "D_review_or_exit";
  if (outcome === "resolved") return "C_fixed_label";
  if (outcome === "converged_labeled" || subject === "guard") return "B_converged_guard_label";
  if (gate === "grade" && outcome === "unresolved" && (subject === "product" || subject === "freeze_rubric")) {
    return "A_true_unresolved_grade";
  }
  return "E_needs_review";
}

function eventOf(input: {
  id: string;
  at: number;
  projectId: string;
  projectName: string;
  surface: "run_log" | "message";
  locator: string;
  text: string;
  sourceText: string;
  sourceEventId: string;
  occurrenceIndex: number;
  findingIndex: number;
  phase?: string;
  itemId?: string;
  itemTitle?: string;
}): CarryOverAuditEvent {
  const outcome = outcomeOf(input.text);
  const gate = gateOf(input.sourceText, input.phase);
  const exit = exitOf(input.sourceText);
  const pass = passOf(input.sourceText);
  const verdict = verdictOf(input.sourceText);
  const subject = subjectOf(input.text);
  return {
    id: input.id,
    at: input.at,
    era: input.at < T51_POLICY_AT ? "pre_t51" : "post_t51",
    projectId: input.projectId,
    projectName: input.projectName,
    ...(input.itemId ? { itemId: input.itemId } : {}),
    ...(input.itemTitle ? { itemTitle: input.itemTitle } : {}),
    surface: input.surface,
    locator: input.locator,
    sourceEventId: input.sourceEventId,
    occurrenceIndex: input.occurrenceIndex,
    findingIndex: input.findingIndex,
    phase: gate,
    gate,
    exit,
    pass: pass ?? null,
    verdict: verdict ?? null,
    outcome,
    subject,
    cause: causeOf(gate, exit, outcome, subject),
    legacyDisposition: "carry_over",
    currentDisposition: outcome === "unresolved" || outcome === "needs_review" ? "carry_over" : "resolved_note",
    excerpt: input.text.replace(/\s+/g, " ").trim().slice(0, 500),
  };
}

function emptyCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function passDistribution(groups: CarryOverAuditGroup[], era: "pre_t51" | "post_t51"): CarryOverPassDistribution {
  const inEra = groups.filter((group) => group.era === era);
  const passes = inEra.flatMap((group) => (group.pass === null ? [] : [group.pass]));
  return {
    groups: inEra.length,
    passKnown: passes.length,
    passLe2: passes.filter((pass) => pass <= 2).length,
    maxPass: passes.length === 0 ? null : Math.max(...passes),
    medianPass: median(passes),
  };
}

/** 枚举所有 carry-over 文本出现点；不按关键词直接下因果结论，分类字段保留每一层。 */
export function buildCarryOverAudit(projects: CarryOverAuditProject[], since = T47_STARTED_AT, until = Date.now()): CarryOverAudit {
  const events: CarryOverAuditEvent[] = [];
  const coverage: CarryOverAudit["projects"] = [];

  for (const project of projects) {
    const before = events.length;
    for (const item of project.queue) {
      item.runLog.forEach((entry, entryIndex) => {
        if (entry.at < since || entry.at > until) return;
        for (const occurrence of carryOverOccurrences(entry.summary)) {
          const sourceEventId = `run:${project.id}:${item.id}:${entryIndex}:${occurrence.index}`;
          findingContexts(occurrence.context).forEach((finding, findingIndex) => {
            events.push(eventOf({
              id: `${sourceEventId}:${findingIndex}`,
              at: entry.at,
              projectId: project.id,
              projectName: project.name,
              itemId: item.id,
              itemTitle: item.title,
              surface: "run_log",
              locator: `queue:${item.id}#runLog:${entryIndex}#carry-over:${occurrence.index}#finding:${findingIndex}`,
              text: finding,
              // terminal entry 的 budget/human/pass 元数据常在 Carry-over heading 之前；runLog
              // 本身是一条结构化来源，故从整条取 gate/pass/verdict/exit，finding 仍只用小节正文。
              sourceText: entry.summary,
              sourceEventId,
              occurrenceIndex: occurrence.index,
              findingIndex,
              phase: entry.phase,
            }));
          });
        }
      });
    }
    for (const message of project.messages) {
      if (
        message.createdAt < since ||
        message.createdAt > until ||
        !NON_HUMAN_CHAT_AUTHORS.has(message.authorId) ||
        // T293 · 同域建议是别的项目写进来的话，不是本项目 AI 的回复
        peerSuggestionOf(message) !== null
      ) {
        continue;
      }
      for (const occurrence of carryOverOccurrences(message.text)) {
        const sourceEventId = `message:${message.id}:${occurrence.index}`;
        findingContexts(occurrence.context).forEach((finding, findingIndex) => {
          events.push(eventOf({
            id: `${sourceEventId}:${findingIndex}`,
            at: message.createdAt,
            projectId: project.id,
            projectName: project.name,
            surface: "message",
            locator: `message:${message.id}#carry-over:${occurrence.index}#finding:${findingIndex}`,
            text: finding,
            sourceText: occurrence.context,
            sourceEventId,
            occurrenceIndex: occurrence.index,
            findingIndex,
          }));
        });
      }
    }
    coverage.push({
      id: project.id,
      name: project.name,
      queueItems: project.queue.length,
      messages: project.messages.length,
      events: events.length - before,
    });
  }

  events.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const groupMap = new Map<string, CarryOverAuditEvent[]>();
  for (const event of events) {
    const groupId = event.itemId ? `queue:${event.projectId}:${event.itemId}` : event.sourceEventId;
    groupMap.set(groupId, [...(groupMap.get(groupId) ?? []), event]);
  }
  const groups: CarryOverAuditGroup[] = [...groupMap].map(([id, rows]) => {
    const passes = rows.flatMap((row) => (row.pass === null ? [] : [row.pass]));
    const verdicts = rows.flatMap((row) => (row.verdict === null ? [] : [row.verdict]));
    return {
      id,
      projectId: rows[0]!.projectId,
      projectName: rows[0]!.projectName,
      itemId: rows[0]!.itemId ?? null,
      era: rows.some((row) => row.era === "pre_t51") ? "pre_t51" : "post_t51",
      pass: passes.length === 0 ? null : Math.max(...passes),
      verdict: verdicts.length === 0 ? null : verdicts.at(-1)!,
      findings: rows.length,
      carryOverFindings: rows.filter((row) => row.currentDisposition === "carry_over").length,
      resolvedFindings: rows.filter((row) => row.currentDisposition === "resolved_note").length,
      causes: [...new Set(rows.map((row) => row.cause))].sort(),
    };
  });
  const byProject: Record<string, number> = Object.fromEntries(projects.map((project) => [project.id, 0]));
  const byGate = emptyCounts(["grade", "review", "other"] as const);
  const byOutcome = emptyCounts(["resolved", "converged_labeled", "unresolved", "needs_review"] as const);
  const bySubject = emptyCounts(["product", "freeze_rubric", "guard", "unknown"] as const);
  const byCause = emptyCounts(["A_true_unresolved_grade", "B_converged_guard_label", "C_fixed_label", "D_review_or_exit", "E_needs_review"] as const);
  const byExit = emptyCounts(["pass", "budget", "human", "other"] as const);
  for (const event of events) {
    byProject[event.projectId] = (byProject[event.projectId] ?? 0) + 1;
    byGate[event.gate] += 1;
    byOutcome[event.outcome] += 1;
    bySubject[event.subject] += 1;
    byCause[event.cause] += 1;
    byExit[event.exit] += 1;
  }
  const currentCarryOver = events.filter((e) => e.currentDisposition === "carry_over").length;
  return {
    since,
    until,
    projects: coverage,
    events,
    groups,
    summary: {
      total: events.length,
      byProject,
      byGate,
      byOutcome,
      bySubject,
      byCause,
      byExit,
      passDistribution: {
        pre_t51: passDistribution(groups, "pre_t51"),
        post_t51: passDistribution(groups, "post_t51"),
      },
      legacyCarryOver: events.length,
      currentCarryOver,
      resolvedNotes: events.length - currentCarryOver,
    },
  };
}
