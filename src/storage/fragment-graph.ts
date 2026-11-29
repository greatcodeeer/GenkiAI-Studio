import { nanoid } from "nanoid";
import { decayedScore, fragmentKey, type GraphDb } from "./graph-db.js";
import type { DecayResult, FragmentGraph, FragmentNode, FragmentRelation } from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("fragment-graph");

interface FragmentRow {
  memoryId: string;
  userId: string;
  contentSummary: string;
  rawVector: string;
  timestamp: string;
  lastAccessed: string;
  accessCount: number;
  decayScore: number;
  emotionTag: string;
  archived: number;
  lastDecayAt: string | null;
}

function toNode(r: FragmentRow): FragmentNode {
  return {
    memoryId: r.memoryId,
    userId: r.userId,
    contentSummary: r.contentSummary,
    rawVector: r.rawVector,
    timestamp: r.timestamp,
    lastAccessed: r.lastAccessed,
    accessCount: r.accessCount,
    decayScore: r.decayScore,
    emotionTag: r.emotionTag,
    archived: r.archived === 1,
    ...(r.lastDecayAt ? { lastDecayAt: r.lastDecayAt } : {}),
  };
}

/**
 * Layer 1: Fragment Graph
 *
 * Stores conversation fragments with Ebbinghaus decay.
 * Nodes: individual memory fragments
 * Edges: NEXT_IN_SESSION, TRIGGERED_BY, CONTRADICTS
 */
export class SqliteFragmentGraph implements FragmentGraph {
  constructor(private graph: GraphDb) {}

  async create(
    data: Omit<FragmentNode, "memoryId">,
    userId: string,
  ): Promise<FragmentNode> {
    const memoryId = `m_${nanoid(10)}`;

    this.graph.run(
      `INSERT INTO fragment(memoryId, userId, contentSummary, rawVector, timestamp, lastAccessed, accessCount, decayScore, emotionTag)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      memoryId,
      userId,
      data.contentSummary,
      data.rawVector,
      data.timestamp,
      data.lastAccessed,
      data.accessCount,
      data.decayScore,
      data.emotionTag,
    );

    log.debug({ memoryId, userId }, "Fragment created");
    return { ...data, memoryId, userId };
  }

  async get(memoryId: string): Promise<FragmentNode | null> {
    const row = this.graph.get<FragmentRow>("SELECT * FROM fragment WHERE memoryId = ? AND archived = 0", memoryId);
    return row ? toNode(row) : null;
  }

  /** Batched fetch by IDs — single query, archived excluded, only rows of `userId`（向量层的隔离之外再按行主人过滤一次）. */
  async getByIds(memoryIds: string[], userId: string): Promise<FragmentNode[]> {
    if (memoryIds.length === 0) return [];
    return this.graph
      .all<FragmentRow>("SELECT * FROM fragment WHERE archived = 0 AND userId = ? AND memoryId IN (SELECT value FROM json_each(?))", userId, JSON.stringify(memoryIds))
      .map(toNode);
  }

  private static readonly ALLOWED_FIELDS = new Set<string>([
    "contentSummary", "rawVector", "timestamp", "lastAccessed",
    "accessCount", "decayScore", "emotionTag",
  ]);

  async update(
    memoryId: string,
    updates: Partial<FragmentNode>,
  ): Promise<void> {
    const safeKeys = Object.keys(updates).filter((k) =>
      SqliteFragmentGraph.ALLOWED_FIELDS.has(k),
    );
    if (safeKeys.length === 0) return;

    const setClause = safeKeys.map((k) => `${k} = ?`).join(", ");
    const values = safeKeys.map((k) => (updates as Record<string, string | number>)[k]!);

    this.graph.run(`UPDATE fragment SET ${setClause} WHERE memoryId = ?`, ...values, memoryId);
  }

  private static readonly ALLOWED_RELATIONS = new Set<string>([
    "NEXT_IN_SESSION", "TRIGGERED_BY", "CONTRADICTS",
  ]);

  async link(
    fromId: string,
    toId: string,
    relType: FragmentRelation,
  ): Promise<void> {
    if (!SqliteFragmentGraph.ALLOWED_RELATIONS.has(relType)) {
      throw new Error(`Invalid fragment relation type: ${relType}`);
    }
    const both = this.graph.get<{ n: number }>("SELECT count(*) AS n FROM fragment WHERE memoryId IN (?, ?)", fromId, toId);
    if ((both?.n ?? 0) < (fromId === toId ? 1 : 2)) return;
    this.graph.link(fragmentKey(fromId), relType, fragmentKey(toId));
  }

  /**
   * Activation spreading — get neighbors within N hops.
   *
   * Starting from seed nodes, traverse edges up to maxHops,
   * with activation decaying by decayFactor at each hop.
   * Returns full node fields so recall needs no per-node follow-up gets.
   */
  async getNeighbors(
    memoryIds: string[],
    maxHops: number,
    decayFactor: number,
    userId: string,
  ): Promise<Array<{
    memoryId: string;
    activationScore: number;
    contentSummary: string;
    decayScore: number;
    emotionTag: string;
    timestamp: string;
  }>> {
    if (memoryIds.length === 0) return [];

    // Shortest hop count per neighbor across all seeds (a seed can be another seed's neighbor)
    const hops = new Map<string, number>();
    for (const seedId of new Set(memoryIds)) {
      for (const [key, depth] of this.graph.reach(fragmentKey(seedId), maxHops)) {
        if (!key.startsWith("F:")) continue;
        const id = key.slice(2);
        const prev = hops.get(id);
        if (prev === undefined || depth < prev) hops.set(id, depth);
      }
    }
    if (hops.size === 0) return [];

    const rows = this.graph.all<FragmentRow>(
      "SELECT * FROM fragment WHERE userId = ? AND archived = 0 AND memoryId IN (SELECT value FROM json_each(?))",
      userId,
      JSON.stringify([...hops.keys()]),
    );

    return rows.map((r) => ({
      memoryId: r.memoryId,
      activationScore: Math.pow(decayFactor, hops.get(r.memoryId)!),
      contentSummary: r.contentSummary,
      decayScore: r.decayScore,
      emotionTag: r.emotionTag,
      timestamp: r.timestamp,
    }));
  }

  /**
   * Reinforce nodes — update access metrics based on signal type.
   *
   * Signals:
   *   direct  — vector recall hit (×1.0)
   *   spread  — neighbor activation (×0.5)
   *   distill — new knowledge confirmed (strongest)
   */
  async reinforce(
    memoryIds: string[],
    signal: "direct" | "spread" | "distill",
    userId: string,
  ): Promise<void> {
    if (memoryIds.length === 0) return;

    const multiplier = signal === "distill" ? 2.0 : signal === "direct" ? 1.0 : 0.5;
    const now = new Date().toISOString();

    this.graph.run(
      `UPDATE fragment
       SET accessCount = accessCount + 1,
           lastAccessed = ?,
           decayScore = min(1.0, decayScore + ?)
       WHERE userId = ? AND memoryId IN (SELECT value FROM json_each(?))`,
      now,
      0.1 * multiplier,
      userId,
      JSON.stringify(memoryIds),
    );

    log.debug({ count: memoryIds.length, signal }, "Fragments reinforced");
  }

  /**
   * Ebbinghaus decay pass — one transaction over all live fragments.
   *
   *   decayScore *= exp(-deltaDays / tau),  tau = tauBaseDays * (1 + accessCount * accessBonus)
   *
   * deltaDays is measured from max(lastAccessed, lastDecayAt) (fallback to
   * timestamp) so repeated passes never double-decay the same elapsed window:
   * setting lastDecayAt = now after each pass makes decay compound correctly
   * (exp(-d1/tau) * exp(-d2/tau) = exp(-(d1+d2)/tau)). Frequently recalled
   * memories have a larger tau and decay slower (spacing effect).
   *
   * Fragments falling below archiveFloor are soft-archived (archived = true),
   * never hard-deleted — this is live user data. Their IDs are returned so the
   * caller can drop the LanceDB vector rows.
   */
  async applyDecay(opts: {
    nowIso: string;
    tauBaseDays: number;
    accessBonus: number;
    archiveFloor: number;
  }): Promise<DecayResult> {
    const archivedIds: string[] = [];
    const decayed = this.graph.tx(() => {
      const rows = this.graph.all<FragmentRow>("SELECT * FROM fragment WHERE archived = 0");
      let n = 0;
      for (const r of rows) {
        const newScore = decayedScore({ decayScore: r.decayScore, accessCount: r.accessCount, refs: [r.lastAccessed, r.lastDecayAt, r.timestamp] }, opts);
        if (newScore === null) continue;
        const archive = newScore < opts.archiveFloor;
        this.graph.run("UPDATE fragment SET decayScore = ?, lastDecayAt = ?, archived = ? WHERE memoryId = ?", newScore, opts.nowIso, archive ? 1 : 0, r.memoryId);
        if (archive) archivedIds.push(r.memoryId);
        n++;
      }
      return n;
    });

    log.info(
      { decayed, archived: archivedIds.length, tauBaseDays: opts.tauBaseDays },
      "Fragment decay pass applied",
    );
    return { decayed, archivedIds };
  }
}
