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

/**
 * How to interpret the raw rank value from the FTS engine.
 *
 * - `'sqlite'`: SQLite FTS5 convention. bm25() returns negative values
 *   where more negative = more relevant. A rank of -5 is more relevant
 *   than -1. Normalized via |rank| / (1 + |rank|).
 *
 * - `'ordinal'`: Positional rank where 0 = best match, 1 = second best, etc.
 *   Normalized via 1 / (1 + rank).
 *
 * - `'relevance'`: Raw positive relevance score where higher = more relevant.
 *   Normalized via score / (1 + score).
 */
export type RankType = 'sqlite' | 'ordinal' | 'relevance';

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
   * Raw rank/score from the FTS engine. Interpretation depends on rankType:
   * - sqlite: negative values, more negative = more relevant
   * - ordinal: non-negative integers, 0 = best
   * - relevance: positive values, higher = more relevant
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
  return tokens.map((t) => `"${t}"`).join(' AND ');
}

// ── Score Normalization ────────────────────────────────────────────────────

/**
 * Convert a raw BM25 rank into a normalized score in [0, 1).
 *
 * The rankType parameter declares the convention used by your FTS engine:
 *
 * - `'sqlite'` (default): SQLite FTS5's bm25() returns negative values
 *   where more negative = more relevant. Normalizes via |rank| / (1 + |rank|).
 *   A rank of 0 means no relevance and returns 0.
 *
 * - `'ordinal'`: Positional rank (0 = best). Normalizes via 1 / (1 + rank).
 *
 * - `'relevance'`: Raw positive score (higher = better).
 *   Normalizes via score / (1 + score).
 *
 * Non-finite values always return a small default score.
 *
 * @example
 * // SQLite FTS5 (default)
 * bm25RankToScore(-5.2)              // => 0.839  (highly relevant)
 * bm25RankToScore(-0.5)              // => 0.333  (moderately relevant)
 * bm25RankToScore(0)                 // => 0.0    (no relevance)
 *
 * // Ordinal rank
 * bm25RankToScore(0, 'ordinal')      // => 1.0    (top result)
 * bm25RankToScore(10, 'ordinal')     // => 0.091  (low rank)
 *
 * // Raw relevance score
 * bm25RankToScore(50, 'relevance')   // => 0.980  (highly relevant)
 * bm25RankToScore(0.5, 'relevance')  // => 0.333  (moderate)
 */
export function bm25RankToScore(rank: number, rankType: RankType = 'sqlite'): number {
  if (!Number.isFinite(rank)) {
    return 1 / (1 + 999);
  }

  switch (rankType) {
    case 'sqlite': {
      // SQLite FTS5: negative values, more negative = more relevant
      // rank=0 means no match/relevance → score 0
      if (rank >= 0) {
        return 0;
      }
      const relevance = -rank;
      return relevance / (1 + relevance);
    }
    case 'ordinal': {
      // Positional rank: 0 = best, higher = worse
      const clampedRank = Math.max(0, rank);
      return 1 / (1 + clampedRank);
    }
    case 'relevance': {
      // Raw relevance score: higher = better
      const clampedScore = Math.max(0, rank);
      return clampedScore / (1 + clampedScore);
    }
  }
}

/**
 * Normalize an array of raw keyword results into scored results.
 *
 * Convenience wrapper that applies bm25RankToScore to each result's rank
 * and returns the scored form ready for hybrid merging.
 *
 * @param results Raw keyword results from the FTS engine
 * @param rankType How to interpret the rank values (default: 'sqlite')
 */
export function scoreKeywordResults(
  results: KeywordResult[],
  rankType: RankType = 'sqlite',
): ScoredKeywordResult[] {
  return results.map((r) => ({
    id: r.id,
    path: r.path,
    startLine: r.startLine,
    endLine: r.endLine,
    source: r.source,
    snippet: r.snippet,
    textScore: bm25RankToScore(r.rank, rankType),
  }));
}
