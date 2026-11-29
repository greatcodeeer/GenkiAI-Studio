import { conceptKey, type GraphDb } from "./graph-db.js";
import type {
  ConceptGraph,
  ConceptNode,
  ConceptNodeType,
  ConceptRelation,
  BeliefVersion,
} from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("concept-graph");

interface ConceptRow {
  name: string;
  nodeType: ConceptNodeType;
  properties: string;
  beliefHistory: string | null;
}

const COLUMNS = "name, nodeType, properties, beliefHistory";

function toNode(r: ConceptRow, userId: string): ConceptNode {
  return {
    name: r.name,
    userId,
    nodeType: r.nodeType,
    properties: safeParseJson(r.properties),
    beliefHistory: safeParseJsonArray(r.beliefHistory) as BeliefVersion[] | undefined,
  };
}

/**
 * Layer 3: Concept Graph
 *
 * Long-term stable knowledge graph.
 * Node types: Person, Skill, Domain, Belief
 * Only updated, never decayed.
 */
export class SqliteConceptGraph implements ConceptGraph {
  constructor(private graph: GraphDb) {}

  async upsert(node: ConceptNode): Promise<void> {
    const propsJson = JSON.stringify(node.properties);
    const historyJson = node.beliefHistory
      ? JSON.stringify(node.beliefHistory)
      : null;
    const now = new Date().toISOString();

    // The conflict branch deliberately NEVER touches beliefHistory: history is
    // append-only and owned by addBeliefVersion — overwriting it here would wipe
    // all prior versions whenever a distill upserts an existing belief with a
    // fresh single-element history.
    this.graph.run(
      `INSERT INTO concept(userId, name, nodeType, properties, beliefHistory, createdAt)
       VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(userId, name) DO UPDATE SET
         nodeType = excluded.nodeType,
         properties = excluded.properties,
         updatedAt = excluded.createdAt`,
      node.userId,
      node.name,
      node.nodeType,
      propsJson,
      historyJson,
      now,
    );

    log.debug({ name: node.name, userId: node.userId, type: node.nodeType }, "Concept upserted");
  }

  async get(name: string, userId: string): Promise<ConceptNode | null> {
    const row = this.graph.get<ConceptRow>(`SELECT ${COLUMNS} FROM concept WHERE userId = ? AND name = ?`, userId, name);
    return row ? toNode(row, userId) : null;
  }

  /** Batched fetch by names — single query (recall N+1 avoidance). */
  async getMany(names: string[], userId: string): Promise<ConceptNode[]> {
    if (names.length === 0) return [];
    return this.graph
      .all<ConceptRow>(`SELECT ${COLUMNS} FROM concept WHERE userId = ? AND name IN (SELECT value FROM json_each(?))`, userId, JSON.stringify(names))
      .map((r) => toNode(r, userId));
  }

  async getByType(type: ConceptNodeType, userId: string): Promise<ConceptNode[]> {
    return this.graph
      .all<ConceptRow>(`SELECT ${COLUMNS} FROM concept WHERE userId = ? AND nodeType = ?`, userId, type)
      .map((r) => toNode(r, userId));
  }

  private static readonly ALLOWED_RELATIONS = new Set<string>([
    "HAS_SKILL", "INTERESTED_IN", "HOLDS_BELIEF", "USES_METHOD", "REQUIRES",
  ]);

  async link(
    fromName: string,
    toName: string,
    relType: ConceptRelation,
    userId: string,
  ): Promise<void> {
    if (!SqliteConceptGraph.ALLOWED_RELATIONS.has(relType)) {
      throw new Error(`Invalid concept relation type: ${relType}`);
    }
    const both = this.graph.get<{ n: number }>("SELECT count(*) AS n FROM concept WHERE userId = ? AND name IN (?, ?)", userId, fromName, toName);
    if ((both?.n ?? 0) < (fromName === toName ? 1 : 2)) return;
    this.graph.link(conceptKey(userId, fromName), relType, conceptKey(userId, toName));
  }

  /**
   * Add a new belief version.
   * Beliefs are append-only — old versions are preserved for history.
   */
  async addBeliefVersion(
    name: string,
    version: BeliefVersion,
    userId: string,
  ): Promise<void> {
    const node = await this.get(name, userId);
    if (!node) {
      log.warn({ name, userId }, "Cannot add belief version: concept not found");
      return;
    }

    const history = node.beliefHistory ?? [];
    // Mark previous current version's validUntil
    if (history.length > 0) {
      const last = history[history.length - 1];
      if (last && !last.validUntil) {
        last.validUntil = version.validFrom ?? new Date().toISOString().slice(0, 7);
      }
    }

    history.push(version);

    this.graph.run(
      "UPDATE concept SET beliefHistory = ?, updatedAt = ? WHERE userId = ? AND name = ?",
      JSON.stringify(history),
      new Date().toISOString(),
      userId,
      name,
    );

    log.info({ name, userId, versions: history.length }, "Belief version added");
  }

  /**
   * Get all data needed for cold-start anchor generation.
   * Person is picked deterministically: most recently updated node wins.
   */
  async getAnchorData(userId: string): Promise<{
    person: ConceptNode | null;
    skills: ConceptNode[];
    domains: ConceptNode[];
    beliefs: ConceptNode[];
  }> {
    const personRow = this.graph.get<ConceptRow>(
      `SELECT ${COLUMNS} FROM concept WHERE userId = ? AND nodeType = 'Person'
       ORDER BY coalesce(updatedAt, createdAt) DESC LIMIT 1`,
      userId,
    );
    const [skills, domains, beliefs] = await Promise.all([
      this.getByType("Skill", userId),
      this.getByType("Domain", userId),
      this.getByType("Belief", userId),
    ]);

    return {
      person: personRow ? toNode(personRow, userId) : null,
      skills,
      domains,
      beliefs,
    };
  }
}

function safeParseJson(str: string): Record<string, unknown> {
  try {
    return JSON.parse(str) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function safeParseJsonArray(str: string | null): unknown[] | undefined {
  if (!str) return undefined;
  try {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
