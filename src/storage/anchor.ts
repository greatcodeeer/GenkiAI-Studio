import type { ColdStartAnchor } from "../shared/types.js";
import type { ConceptGraph } from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("anchor");

/**
 * Cold-Start Anchor Generator
 *
 * Replaces hand-maintained SOUL/Persona files.
 * Automatically distills a minimal context injection from Layer 3 (Concept Graph).
 * Injected at the start of every conversation to give the AI immediate context.
 *
 * Per-user cache: each userId gets its own cached anchor with independent TTL.
 */
export class AnchorService {
  private cache = new Map<string, { anchor: ColdStartAnchor; expiry: number }>();
  private readonly CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

  constructor(private concepts: ConceptGraph) {}

  async getAnchor(userId: string): Promise<ColdStartAnchor> {
    // Return cached if still valid
    const hit = this.cache.get(userId);
    if (hit && Date.now() < hit.expiry) {
      return hit.anchor;
    }

    const data = await this.concepts.getAnchorData(userId);

    // Build traits from Belief nodes (take latest value from each belief),
    // capped to the 10 most recently updated beliefs (latest validFrom desc) —
    // an unbounded list bloats every cold-start injection as beliefs accumulate.
    const MAX_TRAITS = 10;
    const datedTraits: Array<{ name: string; value: string; validFrom: string }> = [];
    for (const belief of data.beliefs) {
      const history = belief.beliefHistory;
      if (history && history.length > 0) {
        const latest = history[history.length - 1]!;
        datedTraits.push({
          name: belief.name,
          value: latest.value,
          validFrom: latest.validFrom ?? "",
        });
      }
    }
    // validFrom is "YYYY-MM" (or ISO) — lexicographic compare is chronological.
    datedTraits.sort((a, b) => b.validFrom.localeCompare(a.validFrom));
    const traits: Array<{ name: string; value: string }> = datedTraits
      .slice(0, MAX_TRAITS)
      .map(({ name, value }) => ({ name, value }));

    // Build focus from domains + skills
    const focus: string[] = data.domains
      .slice(0, 5)
      .map((d) => d.name);

    if (data.skills.length > 0 && focus.length < 5) {
      const remaining = 5 - focus.length;
      const skillNames = data.skills.slice(0, remaining).map((s) => s.name);
      focus.push(...skillNames);
    }

    const anchor: ColdStartAnchor = {
      name: data.person?.name ?? "",
      traits,
      focus,
    };

    this.cache.set(userId, { anchor, expiry: Date.now() + this.CACHE_TTL_MS });

    log.info({ userId, anchor }, "Anchor generated");
    return anchor;
  }

  /** Force regeneration for a specific user on next access */
  invalidate(userId: string): void {
    this.cache.delete(userId);
  }

  /** Invalidate all cached anchors (used by admin reset) */
  invalidateAll(): void {
    this.cache.clear();
  }
}
