import type {
  ColdStartAnchor,
  RecallResult,
} from "../shared/types.js";

// ─── Layer 0: SessionBuffer ─────────────────────────────────────────────────

export interface SessionBufferManager {
  /** Absolute path to the active sessions directory (consumed by keyword-search). */
  readonly sessionsDir: string;

  /** Append a message to the session buffer file */
  append(sessionKey: string, role: string, content: string): Promise<void>;

  /** Read the full session buffer */
  read(sessionKey: string): Promise<string>;

  /**
   * Read ONLY the active (not-yet-distilled) portion of the session buffer,
   * skipping the retained context_ tail from previous archives. Used by the
   * Distiller so already-distilled lines are never re-extracted; conversation
   * continuity consumers keep using read().
   */
  readActive(sessionKey: string): Promise<string>;

  /**
   * Last-modified time (epoch ms) of the active session file, or null when no
   * active file exists. Used by the Distiller as an activity proxy for session
   * files found on disk without an in-memory lastActivity entry (daemon restart).
   */
  getLastModified(sessionKey: string): Promise<number | null>;

  /** List all session files (for distillation scanning) */
  listSessions(): Promise<string[]>;

  /** Delete a session buffer after distillation */
  delete(sessionKey: string): Promise<void>;

  /** Archive current session to daily history, then delete active file */
  archive(sessionKey: string): Promise<void>;

  /**
   * Read recent history messages for a session key (cross-day lookup).
   * Returns parsed messages (most recent `limit` entries).
   */
  readHistory(sessionKey: string, limit: number): Promise<Array<{ role: string; content: string; timestamp?: string }>>;

  /**
   * Read today's messages for a session key, filtered by timezone-local date.
   * Default timezone resolves to the app timezone (config.cron.timezone).
   */
  readToday(sessionKey: string, timezone?: string): Promise<Array<{ role: string; content: string; timestamp?: string }>>;
}

// ─── Layer 1: Fragment Graph ────────────────────────────────────────────────

export interface FragmentNode {
  memoryId: string;
  userId: string;
  contentSummary: string;
  rawVector: string;         // Qdrant point ID
  timestamp: string;
  lastAccessed: string;
  accessCount: number;
  decayScore: number;
  emotionTag: string;
  /** Set by the Ebbinghaus decay pass when decayScore falls below the floor.
   *  Archived fragments are excluded from every read path (recall, neighbors,
   *  keyword search) and their LanceDB rows are deleted. Soft delete only. */
  archived?: boolean;
  /** Timestamp of the last decay pass applied to this node (double-decay guard). */
  lastDecayAt?: string;
}

/** Result of one batched Ebbinghaus decay pass over a graph layer. */
export interface DecayResult {
  /** Number of nodes whose decayScore was updated this pass. */
  decayed: number;
  /** IDs of nodes newly archived this pass (decayScore fell below the floor). */
  archivedIds: string[];
}

export interface FragmentGraph {
  create(fragment: Omit<FragmentNode, "memoryId">, userId: string): Promise<FragmentNode>;
  get(memoryId: string): Promise<FragmentNode | null>;
  /** Batched fetch by IDs (single query, archived excluded, only rows owned by `userId`). */
  getByIds(memoryIds: string[], userId: string): Promise<FragmentNode[]>;
  update(memoryId: string, updates: Partial<FragmentNode>): Promise<void>;

  /** Link two fragments with a relationship */
  link(
    fromId: string,
    toId: string,
    relType: FragmentRelation,
  ): Promise<void>;

  /**
   * Get neighbors within N hops, scoped to userId. Returns full node fields so
   * recall does not need per-node follow-up gets (N+1 avoidance).
   */
  getNeighbors(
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
  }>>;

  /** Bulk update access counts and decay scores (only rows owned by `userId`) */
  reinforce(
    memoryIds: string[],
    signal: "direct" | "spread" | "distill",
    userId: string,
  ): Promise<void>;

  /**
   * Ebbinghaus decay pass (single batched Cypher UPDATE):
   *   decayScore *= exp(-deltaDays / (tauBaseDays * (1 + accessCount * accessBonus)))
   * deltaDays measured from max(lastAccessed, lastDecayAt) (fallback timestamp).
   * Nodes falling below archiveFloor are soft-archived (f.archived = true).
   */
  applyDecay(opts: {
    nowIso: string;
    tauBaseDays: number;
    accessBonus: number;
    archiveFloor: number;
  }): Promise<DecayResult>;
}

export type FragmentRelation =
  | "NEXT_IN_SESSION"
  | "TRIGGERED_BY"
  | "CONTRADICTS";

// ─── Layer 2: Event Graph ───────────────────────────────────────────────────

export interface EventNode {
  eventId: string;
  userId: string;
  eventType: string;
  dateRange: [string, string];
  involvedConcepts: string[];
  outcome: string;
  decayScore: number;
  lastAccessed: string;
  /** Set by the Ebbinghaus decay pass when decayScore falls below the floor. */
  archived?: boolean;
  /** Timestamp of the last decay pass applied to this node (double-decay guard). */
  lastDecayAt?: string;
}

export interface EventGraph {
  create(event: Omit<EventNode, "eventId">, userId: string): Promise<EventNode>;
  get(eventId: string): Promise<EventNode | null>;
  update(eventId: string, updates: Partial<EventNode>): Promise<void>;

  link(
    fromId: string,
    toId: string,
    relType: EventRelation,
  ): Promise<void>;

  /** Link an event to fragment nodes */
  linkFragment(eventId: string, memoryId: string): Promise<void>;

  /** Batched PART_OF linking: one UNWIND MERGE for all memoryIds of an event */
  linkFragments(eventId: string, memoryIds: string[]): Promise<void>;

  /** Link an event to concept nodes (userId scopes the Concept MATCH) */
  linkConcept(eventId: string, conceptName: string, userId: string): Promise<void>;

  /** Get neighbors within N hops, scoped to userId */
  getNeighbors(
    eventIds: string[],
    maxHops: number,
    decayFactor: number,
    userId: string,
  ): Promise<Array<{ eventId: string; activationScore: number }>>;

  /** Find events linked to given fragments (via PART_OF relationship) */
  getByFragments(
    memoryIds: string[],
    userId: string,
  ): Promise<Array<{ eventId: string; memoryId: string; eventType: string; outcome: string; dateRange: [string, string]; decayScore: number }>>;

  /** Find concept names linked to given events (via INVOLVES relationship) */
  getLinkedConcepts(
    eventIds: string[],
    userId: string,
  ): Promise<Array<{ eventId: string; conceptName: string }>>;

  /** Ebbinghaus decay pass for events (same formula as fragments, longer tau). */
  applyDecay(opts: {
    nowIso: string;
    tauBaseDays: number;
    accessBonus: number;
    archiveFloor: number;
  }): Promise<DecayResult>;
}

export type EventRelation =
  | "LEADS_TO"
  | "PRECEDES"
  | "ENABLES"
  | "REVISITS";

// ─── Layer 3: Concept Graph ─────────────────────────────────────────────────

export type ConceptNodeType = "Person" | "Skill" | "Domain" | "Belief" | "DevStyle";

export interface ConceptNode {
  name: string;
  userId: string;
  nodeType: ConceptNodeType;
  properties: Record<string, unknown>;
  /** Belief version history (only for Belief type) */
  beliefHistory?: BeliefVersion[];
}

export interface BeliefVersion {
  value: string;
  validFrom?: string;
  validUntil?: string;
}

export interface ConceptGraph {
  upsert(node: ConceptNode): Promise<void>;
  get(name: string, userId: string): Promise<ConceptNode | null>;
  /** Batched fetch by names (single UNWIND query, scoped to userId). */
  getMany(names: string[], userId: string): Promise<ConceptNode[]>;
  getByType(type: ConceptNodeType, userId: string): Promise<ConceptNode[]>;

  link(
    fromName: string,
    toName: string,
    relType: ConceptRelation,
    userId: string,
  ): Promise<void>;

  /** Add a new belief version (append, not overwrite) */
  addBeliefVersion(name: string, version: BeliefVersion, userId: string): Promise<void>;

  /** Get all concepts for cold-start anchor generation, scoped to userId */
  getAnchorData(userId: string): Promise<{
    person: ConceptNode | null;
    skills: ConceptNode[];
    domains: ConceptNode[];
    beliefs: ConceptNode[];
  }>;
}

export type ConceptRelation =
  | "HAS_SKILL"
  | "INTERESTED_IN"
  | "HOLDS_BELIEF"
  | "USES_METHOD"
  | "REQUIRES";

// ─── Distillation ───────────────────────────────────────────────────────────

export interface DistillState {
  lastDistillAt: string;
  distillRange: {
    from: string;
    to: string;
  };
  /** ISO timestamp of the last completed Ebbinghaus decay pass (runs once per local day). */
  lastDecayAt?: string;
}

// ─── Combined Storage Layer ─────────────────────────────────────────────────

export interface StorageLayer {
  sessionBuffer: SessionBufferManager;
  fragments: FragmentGraph;
  events: EventGraph;
  concepts: ConceptGraph;

  distill(sessionFile: string): Promise<void>;
  recall(query: string, sessionKey: string, userId: string): Promise<RecallResult>;
  getAnchor(userId: string): Promise<ColdStartAnchor>;
  invalidateAnchor(userId: string): void;

  initialize(): Promise<void>;
  shutdown(): Promise<void>;
}
