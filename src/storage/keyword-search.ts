import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { GraphDb } from "./graph-db.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("keyword-search");

export interface KeywordHit {
  source: "session" | "fragment";
  text: string;
  timestamp?: string;
  /** For session hits: the file the line came from. */
  sessionKey?: string;
}

/** Mirror of FileSessionBuffer.sanitize — file names replace non-safe chars. */
function sanitizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_\-@:#]/g, "_");
}

/**
 * Grep L0 session + archived history `.txt` files for a keyword
 * (case-insensitive substring). When `sessionKeyPrefix` is given, only files
 * whose sanitized name contains it are scanned.
 * 已知限制：整文件读，没命中就读完全部文件（没有字节预算）。只有 `/mcp`（本机密钥）调它；租户的 `/seat/recall` 走
 * `FileSessionBuffer.linesNewestFirst`（16 MiB 预算）。
 */
export async function searchSessionFiles(
  keyword: string,
  sessionKeyPrefix: string | undefined,
  max: number,
  sessionsDir: string,
): Promise<KeywordHit[]> {
  const historyDir = join(sessionsDir, "history");
  const needle = keyword.toLowerCase();
  const safePrefix = sessionKeyPrefix ? sanitizeKey(sessionKeyPrefix) : null;
  const hits: KeywordHit[] = [];

  const scan = async (dir: string, newestFirst: boolean): Promise<void> => {
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return; // dir missing — nothing to scan
    }
    if (newestFirst) {
      // History filenames are `<YYYY-MM-DD>_<key>.txt` — lexicographic sort on
      // the date prefix IS chronological. Scan newest first so the max-hits
      // quota is spent on recent matches instead of the oldest files.
      files = [...files].sort().reverse();
    }
    for (const f of files) {
      if (hits.length >= max) return;
      if (!f.endsWith(".txt")) continue;
      // Active files: session_<key>.txt / context_<key>.txt.
      // Archived files: <date>_<key>.txt. The sanitized key appears in all.
      if (safePrefix && !f.includes(safePrefix)) continue;
      let content: string;
      try {
        content = await readFile(join(dir, f), "utf-8");
      } catch {
        continue;
      }
      for (const line of content.split("\n")) {
        if (hits.length >= max) break;
        if (!line.toLowerCase().includes(needle)) continue;
        // Parse "[timestamp] Role: content"; fall back to the raw line.
        const m = line.match(/^\[(.+?)\]\s+\w+:\s+(.+)$/);
        hits.push({
          source: "session",
          text: m ? m[2]!.replace(/\\n/g, "\n").replace(/\\\\/g, "\\") : line,
          timestamp: m?.[1],
          sessionKey: f,
        });
      }
    }
  };

  await scan(sessionsDir, false); // active files carry no date prefix
  if (hits.length < max) await scan(historyDir, true);
  return hits.slice(0, max);
}

/**
 * Substring search over L1 Fragment.contentSummary, scoped to a userId.
 * Returns empty on query failure (keyword search is best-effort enrichment, not
 * a critical path — distinct from recall_semantic which re-throws).
 */
export async function searchFragmentSummaries(
  graph: GraphDb,
  keyword: string,
  userId: string,
  max: number,
): Promise<KeywordHit[]> {
  try {
    const rows = graph.all<{ summary: string; timestamp: string }>(
      `SELECT contentSummary AS summary, timestamp FROM fragment
       WHERE userId = ? AND archived = 0 AND icontains(contentSummary, ?)
       ORDER BY timestamp DESC
       LIMIT ?`,
      userId,
      keyword,
      Math.trunc(max),
    );
    return rows.map((r) => ({
      source: "fragment" as const,
      text: r.summary,
      timestamp: r.timestamp,
    }));
  } catch (err) {
    log.warn({ err, keyword: keyword.slice(0, 50) }, "Fragment keyword search failed");
    return [];
  }
}

/**
 * Orchestrate keyword search across L0 session files + L1 fragment summaries.
 * Session files always scanned; fragment summaries only when `userId` given.
 */
export async function keywordSearch(
  graph: GraphDb,
  keyword: string,
  opts: { sessionKey?: string; userId?: string; max?: number; sessionsDir: string },
): Promise<KeywordHit[]> {
  const max = opts.max ?? 10;
  const tasks: Array<Promise<KeywordHit[]>> = [
    searchSessionFiles(keyword, opts.sessionKey, max, opts.sessionsDir),
  ];
  if (opts.userId) {
    tasks.push(searchFragmentSummaries(graph, keyword, opts.userId, max));
  }
  const results = await Promise.all(tasks);
  return results.flat().slice(0, max);
}
