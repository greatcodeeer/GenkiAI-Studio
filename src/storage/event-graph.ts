import { nanoid } from "nanoid";
import { conceptKey, decayedScore, eventKey, fragmentKey, type GraphDb } from "./graph-db.js";
import type { DecayResult, EventGraph, EventNode, EventRelation } from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("event-graph");

interface EventRow {
  eventId: string;
  userId: string;
  eventType: string;
  dateRange: string;
  involvedConcepts: string;
  outcome: string;
  decayScore: number;
  lastAccessed: string;
  accessCount: number;
  archived: number;
  lastDecayAt: string | null;
}

/** dateRange / involvedConcepts are stored as JSON arrays. */
export function parseStringArray(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

export function parseDateRange(json: string | null | undefined): [string, string] {
  const a = parseStringArray(json);
  return [a[0] ?? "", a[1] ?? ""];
}

function toNode(r: EventRow): EventNode {
  return {
    eventId: r.eventId,
    userId: r.userId,
    eventType: r.eventType,
    dateRange: parseDateRange(r.dateRange),
    involvedConcepts: parseStringArray(r.involvedConcepts),
    outcome: r.outcome,
    decayScore: r.decayScore,
    lastAccessed: r.lastAccessed,
    archived: r.archived === 1,
    ...(r.lastDecayAt ? { lastDecayAt: r.lastDecayAt } : {}),
  };
}

/**
 * Layer 2: Event Graph
 *
 * Stores aggregated events with medium-term decay.
 * Events are higher-level than fragments — they represent
 * complete episodes (problem solving, learning, etc.)
 */
export class SqliteEventGraph implements EventGraph {
  constructor(private graph: GraphDb) {}

  async create(data: Omit<EventNode, "eventId">, userId: string): Promise<EventNode> {
    const eventId = `e_${nanoid(10)}`;

    this.graph.run(
      `INSERT INTO event(eventId, userId, eventType, dateRange, involvedConcepts, outcome, decayScore, lastAccessed)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      eventId,
      userId,
      data.eventType,
      JSON.stringify(data.dateRange),
      JSON.stringify(data.involvedConcepts),
      data.outcome,
      data.decayScore,
      data.lastAccessed,
    );

    log.debug({ eventId, userId }, "Event created");
    return { ...data, eventId, userId };
  }

  async get(eventId: string): Promise<EventNode | null> {
    const row = this.graph.get<EventRow>("SELECT * FROM event WHERE eventId = ?", eventId);
    return row ? toNode(row) : null;
  }

  private static readonly ALLOWED_FIELDS = new Set<string>([
    "eventType", "dateRange", "involvedConcepts", "outcome",
    "decayScore", "lastAccessed",
  ]);

  private static readonly JSON_FIELDS = new Set<string>(["dateRange", "involvedConcepts"]);

  private static readonly ALLOWED_RELATIONS = new Set<string>([
    "LEADS_TO", "PRECEDES", "ENABLES", "REVISITS",
  ]);

  async update(eventId: string, updates: Partial<EventNode>): Promise<void> {
    const safeKeys = Object.keys(updates).filter((k) =>
      SqliteEventGraph.ALLOWED_FIELDS.has(k),
    );
    if (safeKeys.length === 0) return;

    const setClause = safeKeys.map((k) => `${k} = ?`).join(", ");
    const values = safeKeys.map((k) => {
      const v = (updates as Record<string, unknown>)[k];
      return SqliteEventGraph.JSON_FIELDS.has(k) ? JSON.stringify(v) : (v as string | number);
    });

    this.graph.run(`UPDATE event SET ${setClause} WHERE eventId = ?`, ...values, eventId);
  }

  private exists(eventId: string): boolean {
    return this.graph.get("SELECT 1 AS x FROM event WHERE eventId = ?", eventId) !== undefined;
  }

  async link(
    fromId: string,
    toId: string,
    relType: EventRelation,
  ): Promise<void> {
    if (!SqliteEventGraph.ALLOWED_RELATIONS.has(relType)) {
      throw new Error(`Invalid event relation type: ${relType}`);
    }
    if (!this.exists(fromId) || !this.exists(toId)) return;
    this.graph.link(eventKey(fromId), relType, eventKey(toId));
  }

  async linkFragment(eventId: string, memoryId: string): Promise<void> {
    await this.linkFragments(eventId, [memoryId]);
  }

  /**
   * Batched PART_OF linking — one transaction for all fragments of an event.
   * This is what makes L2/L3 cross-layer recall (recall.ts Step 5
   * Fragment-[:PART_OF]->Event) actually resolvable.
   */
  async linkFragments(eventId: string, memoryIds: string[]): Promise<void> {
    if (memoryIds.length === 0) return;
    if (!this.exists(eventId)) return;
    this.graph.tx(() => {
      const present = this.graph.all<{ memoryId: string }>("SELECT memoryId FROM fragment WHERE memoryId IN (SELECT value FROM json_each(?))", JSON.stringify(memoryIds));
      for (const { memoryId } of present) this.graph.link(fragmentKey(memoryId), "PART_OF", eventKey(eventId));
    });
    log.debug({ eventId, fragments: memoryIds.length }, "Event linked to fragments (PART_OF)");
  }

  async linkConcept(eventId: string, conceptName: string, userId: string): Promise<void> {
    if (!this.exists(eventId)) return;
    if (this.graph.get("SELECT 1 AS x FROM concept WHERE userId = ? AND name = ?", userId, conceptName) === undefined) return;
    this.graph.link(eventKey(eventId), "INVOLVES", conceptKey(userId, conceptName));
  }

  async getNeighbors(
    eventIds: string[],
    maxHops: number,
    decayFactor: number,
    userId: string,
  ): Promise<Array<{ eventId: string; activationScore: number }>> {
    if (eventIds.length === 0) return [];

    const hops = new Map<string, number>();
    for (const seedId of new Set(eventIds)) {
      for (const [key, depth] of this.graph.reach(eventKey(seedId), maxHops)) {
        if (!key.startsWith("E:")) continue;
        const id = key.slice(2);
        const prev = hops.get(id);
        if (prev === undefined || depth < prev) hops.set(id, depth);
      }
    }
    if (hops.size === 0) return [];

    const rows = this.graph.all<{ eventId: string }>(
      "SELECT eventId FROM event WHERE userId = ? AND archived = 0 AND eventId IN (SELECT value FROM json_each(?))",
      userId,
      JSON.stringify([...hops.keys()]),
    );

    return rows.map((r) => ({
      eventId: r.eventId,
      activationScore: Math.pow(decayFactor, hops.get(r.eventId)!),
    }));
  }

  /**
   * Cross-layer recall: find events linked to given fragments via PART_OF.
   */
  async getByFragments(
    memoryIds: string[],
    userId: string,
  ): Promise<Array<{ eventId: string; memoryId: string; eventType: string; outcome: string; dateRange: [string, string]; decayScore: number }>> {
    if (memoryIds.length === 0) return [];

    const rows = this.graph.all<{ eventId: string; memoryId: string; eventType: string; outcome: string; dateRange: string; decayScore: number }>(
      `SELECT DISTINCT e.eventId AS eventId, f.memoryId AS memoryId, e.eventType AS eventType,
              e.outcome AS outcome, e.dateRange AS dateRange, e.decayScore AS decayScore
       FROM fragment f
       JOIN edge g ON g.src = 'F:' || f.memoryId AND g.rel = 'PART_OF'
       JOIN event e ON e.eventId = substr(g.dst, 3)
       WHERE f.memoryId IN (SELECT value FROM json_each(?))
         AND e.userId = ? AND e.archived = 0 AND f.archived = 0`,
      JSON.stringify(memoryIds),
      userId,
    );

    return rows.map((r) => ({ ...r, dateRange: parseDateRange(r.dateRange) }));
  }

  /**
   * Cross-layer recall: find concepts linked to given events via INVOLVES.
   */
  async getLinkedConcepts(
    eventIds: string[],
    userId: string,
  ): Promise<Array<{ eventId: string; conceptName: string }>> {
    if (eventIds.length === 0) return [];

    // Concept edge keys are `C:<userId>\x1f<name>`: match this user's prefix, the rest is the concept name
    const prefix = conceptKey(userId, "");
    return this.graph.all<{ eventId: string; conceptName: string }>(
      `SELECT DISTINCT e.eventId AS eventId, c.name AS conceptName
       FROM event e
       JOIN edge g ON g.src = 'E:' || e.eventId AND g.rel = 'INVOLVES' AND substr(g.dst, 1, ?) = ?
       JOIN concept c ON c.userId = ? AND c.name = substr(g.dst, ? + 1)
       WHERE e.eventId IN (SELECT value FROM json_each(?))`,
      prefix.length,
      prefix,
      userId,
      prefix.length,
      JSON.stringify(eventIds),
    );
  }

  /**
   * Ebbinghaus decay pass for events — same compounding semantics as
   * SqliteFragmentGraph.applyDecay (deltaDays from max(lastAccessed, lastDecayAt),
   * fallback to the event's dateRange end). Events decay slower (longer tau) and
   * archive at a lower floor; archived events are excluded from recall reads.
   */
  async applyDecay(opts: {
    nowIso: string;
    tauBaseDays: number;
    accessBonus: number;
    archiveFloor: number;
  }): Promise<DecayResult> {
    const archivedIds: string[] = [];
    const decayed = this.graph.tx(() => {
      const rows = this.graph.all<EventRow>("SELECT * FROM event WHERE archived = 0");
      let n = 0;
      for (const r of rows) {
        const newScore = decayedScore({ decayScore: r.decayScore, accessCount: r.accessCount, refs: [r.lastAccessed, r.lastDecayAt, parseDateRange(r.dateRange)[1]] }, opts);
        if (newScore === null) continue;
        const archive = newScore < opts.archiveFloor;
        this.graph.run("UPDATE event SET decayScore = ?, lastDecayAt = ?, archived = ? WHERE eventId = ?", newScore, opts.nowIso, archive ? 1 : 0, r.eventId);
        if (archive) archivedIds.push(r.eventId);
        n++;
      }
      return n;
    });

    log.info(
      { decayed, archived: archivedIds.length, tauBaseDays: opts.tauBaseDays },
      "Event decay pass applied",
    );
    return { decayed, archivedIds };
  }
}
