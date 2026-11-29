import type {
  RecallResult,
  RecalledFragment,
  RecalledEvent,
  RecalledConcept,
} from "../shared/types.js";
import type { RecallConfig } from "../shared/config.js";
import type { FragmentGraph, EventGraph, ConceptGraph } from "./types.js";
import type { EmbeddingService } from "./embeddings.js";
import { extractChannelId } from "../shared/utils.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("recall");

/**
 * Unified Recall — combines vector search with graph activation spreading.
 *
 * Flow:
 *   1. Vector coarse recall (Qdrant Top-K) → seed fragment IDs
 *   2. Graph activation spreading (1-2 hops over the edge table) → expand to neighbors
 *   3. Cross-layer spreading: fragments → events → concepts
 *   4. Sort by decay_score × activation_score
 *   5. Reinforce all accessed nodes
 */
export class RecallService {
  constructor(
    private embeddings: EmbeddingService,
    private fragments: FragmentGraph,
    private events: EventGraph,
    private concepts: ConceptGraph,
    private config: RecallConfig,
  ) {}

  async recall(query: string, sessionKey: string, userId: string): Promise<RecallResult> {
    const { top_k, spread_hops, spread_decay } = this.config;

    // Extract channelId for cross-channel isolation
    // Guild channels and threads filter by channel; DMs search globally
    const channelId = extractChannelId(sessionKey);

    // ─── Step 1: Vector Coarse Recall ───────────────────────────────────
    let vectorResults: Array<{ id: string; score: number; payload: Record<string, unknown> }>;
    try {
      vectorResults = await this.embeddings.search(query, top_k, userId, channelId ?? undefined);
    } catch (err) {
      // Re-throw instead of swallowing to empty. In the LLM-as-caller paradigm
      // (memory MCP server → recall_semantic tool), an empty result is
      // indistinguishable from "no relevant memories" — the LLM would reason on
      // a false "no memory" premise. Propagating the error lets the MCP server
      // surface a tool_error so the LLM can tell infrastructure failure apart
      // from a genuinely empty recall.
      log.error(
        { failure: "vector_search", query: query.slice(0, 80), err },
        "Vector search failed at runtime — re-throwing for MCP tool_error propagation",
      );
      throw err;
    }

    if (vectorResults.length === 0) {
      return { fragments: [], events: [], concepts: [] };
    }

    const seedMemoryIds = vectorResults.map((r) => r.id);
    const seedScores = new Map(vectorResults.map((r) => [r.id, r.score]));

    // ─── Step 2: Graph Activation Spreading (Layer 1) ───────────────────
    const neighborFragments = await this.fragments.getNeighbors(
      seedMemoryIds,
      spread_hops,
      spread_decay,
      userId,
    );

    // Combine seed and neighbor scores
    const allFragmentScores = new Map<string, number>();
    for (const id of seedMemoryIds) {
      allFragmentScores.set(id, seedScores.get(id) ?? 0);
    }
    for (const n of neighborFragments) {
      const existing = allFragmentScores.get(n.memoryId) ?? 0;
      allFragmentScores.set(n.memoryId, Math.max(existing, n.activationScore));
    }

    // ─── Step 3: Fetch Fragment Details (batched — no per-node round-trips) ──
    // Seeds: one UNWIND query. Neighbors: getNeighbors already returned full
    // node fields, so no follow-up gets at all.
    const seedIdSet = new Set(seedMemoryIds);
    const seedNodes = await this.fragments.getByIds(seedMemoryIds, userId);
    const fragments: RecalledFragment[] = [];
    for (const node of seedNodes) {
      fragments.push({
        memoryId: node.memoryId,
        contentSummary: node.contentSummary,
        decayScore: node.decayScore,
        activationScore: allFragmentScores.get(node.memoryId) ?? 0,
        emotionTag: node.emotionTag,
        timestamp: node.timestamp,
      });
    }
    for (const n of neighborFragments) {
      if (seedIdSet.has(n.memoryId)) continue; // already covered as a seed
      fragments.push({
        memoryId: n.memoryId,
        contentSummary: n.contentSummary,
        decayScore: n.decayScore,
        activationScore: allFragmentScores.get(n.memoryId) ?? n.activationScore,
        emotionTag: n.emotionTag,
        timestamp: n.timestamp,
      });
    }

    // Sort by combined score (decay × activation), filter out low-relevance noise
    const MIN_COMBINED_SCORE = 0.15;
    fragments.sort(
      (a, b) =>
        b.decayScore * b.activationScore - a.decayScore * a.activationScore,
    );
    const filtered = fragments.filter(
      (f) => f.decayScore * f.activationScore >= MIN_COMBINED_SCORE,
    );

    // ─── Step 4: Reinforce Hit Nodes (fire-and-forget) ──────────────────
    // Reinforcement is a side-effect write — recall latency must not pay for
    // it. Errors are logged, never propagated.
    void this.fragments
      .reinforce(seedMemoryIds, "direct", userId)
      .catch((err) => log.warn({ err }, "Reinforce (direct) failed"));
    const spreadIds = neighborFragments.map((n) => n.memoryId);
    if (spreadIds.length > 0) {
      void this.fragments
        .reinforce(spreadIds, "spread", userId)
        .catch((err) => log.warn({ err }, "Reinforce (spread) failed"));
    }

    // ─── Step 5: Cross-layer spreading — Fragments → Events → Concepts ──
    const allFragmentIds = [...allFragmentScores.keys()];
    let events: RecalledEvent[] = [];
    let concepts: RecalledConcept[] = [];

    try {
      // 5a: Find events linked to recalled fragments (via PART_OF)
      const linkedEvents = await this.events.getByFragments(allFragmentIds, userId);

      if (linkedEvents.length > 0) {
        // Score events: average activation of their linked fragments × event decay
        const eventLinks = new Map<string, {
          eventType: string;
          outcome: string;
          dateRange: [string, string];
          decayScore: number;
          fragmentIds: Set<string>;
        }>();

        for (const e of linkedEvents) {
          const existing = eventLinks.get(e.eventId) ?? {
            eventType: e.eventType,
            outcome: e.outcome,
            dateRange: e.dateRange,
            decayScore: e.decayScore,
            fragmentIds: new Set<string>(),
          };
          existing.fragmentIds.add(e.memoryId);
          eventLinks.set(e.eventId, existing);
        }

        // Compute event activation from the fragments actually linked to that event
        for (const [eventId, entry] of eventLinks) {
          const fragScores = [...entry.fragmentIds]
            .map((fragmentId) => allFragmentScores.get(fragmentId))
            .filter((score): score is number => typeof score === "number");
          const avgFragScore = fragScores.length > 0
            ? fragScores.reduce((a, b) => a + b, 0) / fragScores.length
            : 0.5;
          const activationScore = avgFragScore * entry.decayScore;

          if (activationScore >= MIN_COMBINED_SCORE) {
            events.push({
              eventId,
              eventType: entry.eventType,
              dateRange: entry.dateRange,
              involvedConcepts: [], // populated below
              outcome: entry.outcome,
              activationScore,
            });
          }
        }

        // Sort events by activation score
        events.sort((a, b) => b.activationScore - a.activationScore);
        // Keep top 5 events max
        events = events.slice(0, 5);

        // 5b: Find concepts linked to recalled events (via INVOLVES)
        if (events.length > 0) {
          const eventIds = events.map((e) => e.eventId);
          const linkedConcepts = await this.events.getLinkedConcepts(eventIds, userId);

          // Populate involvedConcepts on events
          for (const lc of linkedConcepts) {
            const event = events.find((e) => e.eventId === lc.eventId);
            if (event && !event.involvedConcepts.includes(lc.conceptName)) {
              event.involvedConcepts.push(lc.conceptName);
            }
          }

          // 5c: Fetch full concept nodes — single batched UNWIND query
          const uniqueConceptNames = [...new Set(linkedConcepts.map((lc) => lc.conceptName))]
            .slice(0, 10);
          const conceptNodes = await this.concepts.getMany(uniqueConceptNames, userId);
          for (const node of conceptNodes) {
            // Concept activation = max activation of events that reference it
            const refEvents = linkedConcepts
              .filter((lc) => lc.conceptName === node.name)
              .map((lc) => events.find((e) => e.eventId === lc.eventId))
              .filter(Boolean) as RecalledEvent[];
            const maxActivation = refEvents.length > 0
              ? Math.max(...refEvents.map((e) => e.activationScore))
              : 0.3;

            concepts.push({
              nodeType: node.nodeType,
              name: node.name,
              properties: node.properties,
              activationScore: maxActivation,
            });
          }

          // Sort concepts by activation
          concepts.sort((a, b) => b.activationScore - a.activationScore);
        }
      }
    } catch (err) {
      log.warn(
        { degraded: "cross_layer_recall", err },
        "DEGRADED: Cross-layer recall (events/concepts) failed, returning fragments only",
      );
      // Non-fatal: fragments still returned
    }

    log.info(
      {
        query: query.slice(0, 50),
        seedCount: seedMemoryIds.length,
        spreadCount: spreadIds.length,
        totalFragments: filtered.length,
        droppedLowScore: fragments.length - filtered.length,
        eventCount: events.length,
        conceptCount: concepts.length,
      },
      "Recall complete",
    );

    return { fragments: filtered, events, concepts };
  }
}
