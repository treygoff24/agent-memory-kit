/**
 * BM25 keyword search utilities.
 *
 * Provides query construction for SQLite FTS5 (or similar full-text search
 * engines) and score normalization for merging keyword results with vector
 * similarity scores.
 *
 * The kit does not implement the FTS engine itself — that lives in the host
 * framework's database layer. These utilities handle the scoring math and
 * query formatting so the host can feed raw FTS results into the hybrid
 * merge pipeline.
 */

// ── Types ──────────────────────────────────────────────────────────────────

export interface KeywordResult {
  /** Unique chunk/document identifier */
  id: string;
  /** File path relative to workspace */
  path: string;
  /** Start line of the matching chunk */
  startLine: number;
  /** End line of the matching chunk */
  endLine: number;
  /** Source collection (e.g. 'memory', 'sessions') */
  source: string;
  /** Matched text snippet */
  snippet: string;
  /**
   * Raw BM25 rank from the FTS engine. SQLite FTS5 bm25() returns negative
   * values where more negative = more relevant. Other engines may return
   * positive relevance scores. Use bm25RankToScore() to normalize.
   */
  rank: number;
}

export interface ScoredKeywordResult {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  source: string;
  snippet: string;
  /** Normalized score in [0, 1) */
  textScore: number;
}

// ── Query Building ─────────────────────────────────────────────────────────

/**
 * Build an FTS5 MATCH query from a natural language string.
 *
 * Extracts word-like tokens and wraps each in quotes, joined with AND.
 * This produces exact-word matches for each token — the FTS engine handles
 * stemming and case normalization.
 *
 * Returns null if no valid tokens are found (empty query, punctuation only).
 *
 * @example
 * buildFtsQuery('BM25 temporal decay')
 * // => '"BM25" AND "temporal" AND "decay"'
 *
 * buildFtsQuery('!!!')
 * // => null
 */
export function buildFtsQuery(raw: string): string | null {
  const tokens =
    raw
      .match(/[\p{L}\p{N}_]+/gu)
      ?.map((t) => t.trim())
      .filter(Boolean) ?? [];
  if (tokens.length === 0) {
    return null;
  }
  const quoted = tokens.map((t) => `"${t.replaceAll('"', '')}"`);
  return quoted.join(' AND ');
}

// ── Score Normalization ────────────────────────────────────────────────────

/**
 * Convert a raw BM25 rank into a normalized score in [0, 1).
 *
 * SQLite FTS5's bm25() function returns negative values where more negative
 * means more relevant. This function handles that convention:
 *
 * - Negative rank (SQLite FTS5): treats -rank as relevance, normalizes
 *   via relevance / (1 + relevance)
 * - Non-negative rank (ordinal): normalizes via 1 / (1 + rank)
 * - Non-finite: returns a small default score
 *
 * The output is always in [0, 1), suitable for weighted combination with
 * vector similarity scores.
 *
 * @example
 * bm25RankToScore(-5.2)   // => 0.839  (highly relevant)
 * bm25RankToScore(-0.5)   // => 0.333  (moderately relevant)
 * bm25RankToScore(0)      // => 1.0    (rank 0 = top result)
 * bm25RankToScore(10)     // => 0.091  (low rank)
 */
export function bm25RankToScore(rank: number): number {
  if (!Number.isFinite(rank)) {
    return 1 / (1 + 999);
  }
  if (rank < 0) {
    const relevance = -rank;
    return relevance / (1 + relevance);
  }
  return 1 / (1 + rank);
}

/**
 * Normalize an array of raw keyword results into scored results.
 *
 * Convenience wrapper that applies bm25RankToScore to each result's rank
 * and returns the scored form ready for hybrid merging.
 */
export function scoreKeywordResults(results: KeywordResult[]): ScoredKeywordResult[] {
  return results.map((r) => ({
    id: r.id,
    path: r.path,
    startLine: r.startLine,
    endLine: r.endLine,
    source: r.source,
    snippet: r.snippet,
    textScore: bm25RankToScore(r.rank),
  }));
}
