import * as lancedb from "@lancedb/lancedb";
import { Schema, Field, FixedSizeList, Float32, Utf8 } from "apache-arrow";
import type { VectorConfig, EmbeddingConfig } from "../shared/config.js";
import type { IntelligenceLayer } from "../intelligence/types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("embeddings");

const DEFAULT_LANCEDB_DIR = "./data/lancedb";

// ─── Score calibration (gemini-embedding, 3072-dim, cosine) ──────────────────
// The old 0.3 threshold was copied from the Qdrant/MiniLM era and is meaningless
// for gemini-embedding: its cosine scores cluster high — UNRELATED pairs commonly
// score 0.5+, genuinely related pairs 0.65+. Two-stage filter instead:
//   1. VECTOR_SCORE_FLOOR    — absolute floor; anything below is noise for this model.
//   2. RELATIVE_SCORE_CUTOFF — keep only hits scoring >= bestScore * cutoff, so a
//      strong best match suppresses trailing weak hits regardless of the floor.
//   3. RELATIVE_CUTOFF_CEIL  — but the relative cutoff is clamped to the related-pair
//      floor (0.65) so a near-duplicate best hit (0.9+) can't raise the bar into the
//      genuinely-related band and suppress real related memories (best 0.92 × 0.85 =
//      0.78 would otherwise drop everything scoring 0.65–0.78).
const VECTOR_SCORE_FLOOR = 0.5;
const RELATIVE_SCORE_CUTOFF = 0.85;
const RELATIVE_CUTOFF_CEIL = 0.65;

/** Max entries in the query-text embedding LRU (recall queries repeat across
 *  multi-user fan-out and follow-up turns; embeddings are deterministic). */
const QUERY_EMBED_CACHE_MAX = 100;

/** Escape a single-quote-bearing string for SQL where-clauses (LanceDB DataFusion). */
function sqlEscape(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * Embedding service — manages vector storage in a local LanceDB table.
 * Uses Gemini Embedding 2 (3072-dim) via the Intelligence layer.
 *
 * Schema (fragments table):
 *   id          Utf8   — caller-supplied memoryId (e.g. "m_KpAfTQIjW0")
 *   vector      FixedSizeList<Float32, dimensions>
 *   userId      Utf8   — required filter for per-user isolation
 *   channelId   Utf8   — empty string means "no channel scope" (DM)
 *   sessionKey  Utf8
 *   emotionTag  Utf8
 *   text        Utf8   — distilled summary (also the embedded text)
 */
export class EmbeddingService {
  private db: lancedb.Connection | null = null;
  private tbl: lancedb.Table | null = null;
  private dir: string = DEFAULT_LANCEDB_DIR;
  private tableName: string = "";
  private dimensions: number = 3072;
  private intelligence: IntelligenceLayer | null = null;
  /** LRU over query-text → in-flight/settled embedding promise. Caching the
   *  promise (not the value) lets concurrent recalls for the same query (e.g.
   *  recall_semantic fanning out over multiple user_ids) share ONE embed call. */
  private queryEmbedCache = new Map<string, Promise<number[]>>();

  async connect(
    config: VectorConfig,
    embeddingConfig: EmbeddingConfig,
  ): Promise<void> {
    this.dir = config.dir ?? DEFAULT_LANCEDB_DIR;
    this.tableName = config.table;
    this.dimensions = embeddingConfig.dimensions;

    this.db = await lancedb.connect(this.dir);
    const existing = await this.db.tableNames();
    if (existing.includes(this.tableName)) {
      this.tbl = await this.db.openTable(this.tableName);
      log.info({ dir: this.dir, table: this.tableName }, "LanceDB table opened");
    } else {
      this.tbl = await this.db.createEmptyTable(this.tableName, this.buildSchema(), {
        mode: "create",
      });
      log.info(
        { dir: this.dir, table: this.tableName, dimensions: this.dimensions },
        "LanceDB table created",
      );
    }
  }

  private buildSchema(): Schema {
    return new Schema([
      new Field("id", new Utf8(), false),
      new Field(
        "vector",
        new FixedSizeList(this.dimensions, new Field("item", new Float32(), true)),
        false,
      ),
      new Field("userId", new Utf8(), false),
      new Field("channelId", new Utf8(), false),
      new Field("sessionKey", new Utf8(), false),
      new Field("emotionTag", new Utf8(), false),
      new Field("text", new Utf8(), false),
    ]);
  }

  setIntelligence(intelligence: IntelligenceLayer): void {
    this.intelligence = intelligence;
  }

  /** Generate embedding vectors for texts */
  async embed(texts: string[]): Promise<number[][]> {
    if (!this.intelligence) throw new Error("Intelligence layer not set");
    return this.intelligence.embed(texts);
  }

  /** Embed a query text through the LRU cache (failures are evicted, not cached). */
  private embedQueryCached(text: string): Promise<number[]> {
    const hit = this.queryEmbedCache.get(text);
    if (hit) {
      // LRU touch: re-insert at the tail (Map preserves insertion order).
      this.queryEmbedCache.delete(text);
      this.queryEmbedCache.set(text, hit);
      return hit;
    }

    const pending = this.embed([text]).then(([vector]) => {
      if (!vector) throw new Error("Embedding returned empty result");
      return vector;
    });
    // Never cache failures — evict so the next call retries.
    pending.catch(() => this.queryEmbedCache.delete(text));

    this.queryEmbedCache.set(text, pending);
    while (this.queryEmbedCache.size > QUERY_EMBED_CACHE_MAX) {
      const oldest = this.queryEmbedCache.keys().next().value;
      if (oldest === undefined) break;
      this.queryEmbedCache.delete(oldest);
    }
    return pending;
  }

  /**
   * Store a vector with associated payload. Upserts by `id` — if a row with the
   * same id already exists, it is replaced.
   */
  async upsert(
    id: string,
    vector: number[],
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.tbl) throw new Error("LanceDB not connected");
    // Fail fast on dimension mismatch. Without this guard, a provider /
    // config swap that produces a vector of the wrong size is caught later
    // inside LanceDB with a low-information schema error, or worse silently
    // truncated/zero-padded by the apache-arrow binding. Asserting here
    // produces a clear error pointing at the actual mismatch.
    if (vector.length !== this.dimensions) {
      throw new Error(
        `Embedding dimension mismatch: got ${vector.length}, expected ${this.dimensions} (provider/config drift?)`,
      );
    }

    const record = {
      id,
      vector,
      userId: pickString(payload, "userId"),
      channelId: pickString(payload, "channelId"),
      sessionKey: pickString(payload, "sessionKey"),
      emotionTag: pickString(payload, "emotionTag"),
      text: pickString(payload, "text"),
    };

    await this.tbl
      .mergeInsert("id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([record]);
  }

  /** Store text with auto-embedding */
  async upsertText(
    id: string,
    text: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const [vector] = await this.embed([text]);
    if (!vector) throw new Error("Embedding returned empty result");
    await this.upsert(id, vector, { ...payload, text });
  }

  /**
   * Semantic search — find top-K similar vectors.
   * userId is always a hard filter (per-user isolation).
   * channelId, when provided, matches the channel itself OR an empty string
   * (DM/no-channel data is shared across the user's channels — same semantics
   * as the prior Qdrant `should` clause).
   *
   * Hits are filtered by the calibrated two-stage threshold (absolute floor +
   * relative cutoff against the best hit) — see constants at the top.
   */
  async search(
    queryText: string,
    topK: number,
    userId: string,
    channelId?: string,
  ): Promise<Array<{ id: string; score: number; payload: Record<string, unknown> }>> {
    const queryVector = await this.embedQueryCached(queryText);
    const hits = await this.searchByVector(queryVector, topK, userId, channelId);

    const bestScore = hits[0]?.score ?? 0;
    const cutoff = Math.max(VECTOR_SCORE_FLOOR, Math.min(RELATIVE_CUTOFF_CEIL, bestScore * RELATIVE_SCORE_CUTOFF));
    return hits.filter((h) => h.score >= cutoff);
  }

  /**
   * Raw vector search with a precomputed embedding — NO threshold filtering
   * (callers apply their own: search() uses floor+relative cutoff, the
   * distiller's dedup pass compares top-1 against its own 0.9 similarity bar).
   */
  async searchByVector(
    queryVector: number[],
    topK: number,
    userId: string,
    channelId?: string,
  ): Promise<Array<{ id: string; score: number; payload: Record<string, unknown> }>> {
    if (!this.tbl) throw new Error("LanceDB not connected");

    let where = `userId = '${sqlEscape(userId)}'`;
    if (channelId !== undefined) {
      where += ` AND (channelId = '${sqlEscape(channelId)}' OR channelId = '')`;
    }

    const rows = await (this.tbl.search(queryVector) as lancedb.VectorQuery)
      .distanceType("cosine")
      .where(where)
      .limit(topK)
      .toArray();

    return rows.map((r: Record<string, unknown>) => {
      const dist = typeof r["_distance"] === "number" ? (r["_distance"] as number) : 1;
      const score = 1 - dist;
      const payload: Record<string, unknown> = {
        memoryId: typeof r["id"] === "string" ? r["id"] : String(r["id"]),
        userId: typeof r["userId"] === "string" ? r["userId"] : "",
        channelId: typeof r["channelId"] === "string" ? r["channelId"] : "",
        sessionKey: typeof r["sessionKey"] === "string" ? r["sessionKey"] : "",
        emotionTag: typeof r["emotionTag"] === "string" ? r["emotionTag"] : "",
        text: typeof r["text"] === "string" ? r["text"] : "",
      };
      return { id: String(r["id"]), score, payload };
    });
  }

  /** T237 · 某个命名空间（userId）在向量表里的行数（席位记忆摘要 / 清空核对用）。 */
  async countByUser(userId: string): Promise<number> {
    if (!this.tbl) throw new Error("LanceDB not connected");
    return this.tbl.countRows(`userId = '${sqlEscape(userId)}'`);
  }

  /** T237 · 删掉某个命名空间的全部向量（清空记忆）。返回删前行数。 */
  async deleteByUser(userId: string): Promise<number> {
    if (!this.tbl) throw new Error("LanceDB not connected");
    const before = await this.tbl.countRows(`userId = '${sqlEscape(userId)}'`);
    if (before > 0) await this.tbl.delete(`userId = '${sqlEscape(userId)}'`);
    return before;
  }

  /** Delete and recreate the table (full reset) */
  async resetCollection(): Promise<void> {
    if (!this.db) throw new Error("LanceDB not connected");
    const existing = await this.db.tableNames();
    if (existing.includes(this.tableName)) {
      await this.db.dropTable(this.tableName);
    }
    this.tbl = await this.db.createEmptyTable(this.tableName, this.buildSchema(), {
      mode: "create",
    });
    log.info({ table: this.tableName }, "LanceDB table reset");
  }

  /** Delete a row by ID */
  async delete(id: string): Promise<void> {
    if (!this.tbl) throw new Error("LanceDB not connected");
    await this.tbl.delete(`id = '${sqlEscape(id)}'`);
  }

  /** Delete many rows by ID (chunked IN-list predicate). Used by the decay pass
   *  to drop archived fragments from vector recall. */
  async deleteMany(ids: string[]): Promise<void> {
    if (!this.tbl) throw new Error("LanceDB not connected");
    if (ids.length === 0) return;
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const inList = chunk.map((id) => `'${sqlEscape(id)}'`).join(", ");
      await this.tbl.delete(`id IN (${inList})`);
    }
    log.info({ count: ids.length }, "LanceDB rows deleted (archived fragments)");
  }

  /** Compact/optimize the table (nightly, after distill+decay). Best-effort. */
  async optimize(): Promise<void> {
    if (!this.tbl) return;
    try {
      const stats = await this.tbl.optimize();
      log.info(
        { compaction: stats?.compaction?.fragmentsRemoved ?? undefined },
        "LanceDB table optimized",
      );
    } catch (err) {
      log.warn({ err }, "LanceDB optimize failed (non-fatal)");
    }
  }

  async disconnect(): Promise<void> {
    this.tbl = null;
    this.db = null;
    log.info("LanceDB disconnected");
  }
}

function pickString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}
