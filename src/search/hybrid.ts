/**
 * Hybrid search merge pipeline.
 *
 * Combines vector similarity results with BM25 keyword results using
 * configurable weights, then applies temporal decay and MMR diversity
 * re-ranking.
 *
 * The pipeline is harness-agnostic: the host framework runs its own
 * vector and keyword searches, then feeds the raw results here for
 * scoring, merging, and post-processing.
 *
 * Typical flow:
 * 1. Host runs vector search → HybridVectorResult[]
 * 2. Host runs keyword search → HybridKeywordResult[]
 * 3. Call mergeHybridResults() with both sets + config
 * 4. Pipeline merges by ID, applies weighted scoring, temporal decay, MMR
 * 5. Returns ranked, deduplicated, diversity-aware results
 */

import { applyMMRToHybridResults, type MMRConfig, DEFAULT_MMR_CONFIG } from './mmr.js';
import {
  applyTemporalDecay,
  type TemporalDecayConfig,
  DEFAULT_TEMPORAL_DECAY_CONFIG,
} from './temporal-decay.js';

// ── Types ──────────────────────────────────────────────────────────────────

export { type MMRConfig, DEFAULT_MMR_CONFIG };
export { type TemporalDecayConfig, DEFAULT_TEMPORAL_DECAY_CONFIG };

export type HybridSource = string;

/** Vector search result from the host framework */
export interface HybridVectorResult {
  /** Unique chunk identifier */
  id: string;
  /** File path relative to workspace */
  path: string;
  /** Start line of the chunk */
  startLine: number;
  /** End line of the chunk */
  endLine: number;
  /** Source collection (e.g. 'memory', 'sessions') */
  source: HybridSource;
  /** Chunk text */
  snippet: string;
  /** Cosine similarity score, typically in [0, 1] */
  vectorScore: number;
}

/** Keyword search result from the host framework */
export interface HybridKeywordResult {
  /** Unique chunk identifier (must match vector result IDs for dedup) */
  id: string;
  /** File path relative to workspace */
  path: string;
  /** Start line of the chunk */
  startLine: number;
  /** End line of the chunk */
  endLine: number;
  /** Source collection */
  source: HybridSource;
  /** Chunk text */
  snippet: string;
  /** Normalized keyword score in [0, 1), from bm25RankToScore() */
  textScore: number;
}

/** Merged search result after the hybrid pipeline */
export interface HybridSearchResult {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  source: HybridSource;
}

/** Configuration for the hybrid merge pipeline */
export interface HybridMergeConfig {
  /** Weight for vector similarity scores. Default: 0.6 */
  vectorWeight: number;
  /** Weight for BM25 keyword scores. Default: 0.4 */
  textWeight: number;
  /** Workspace directory for temporal decay file-age lookups */
  workspaceDir?: string;
  /** MMR diversity re-ranking configuration */
  mmr?: Partial<MMRConfig>;
  /** Temporal decay configuration */
  temporalDecay?: Partial<TemporalDecayConfig>;
  /** Override current time for deterministic testing */
  nowMs?: number;
}

// ── Merge Pipeline ─────────────────────────────────────────────────────────

/**
 * Merge vector and keyword search results into a single ranked list.
 *
 * The pipeline:
 * 1. Deduplicates by chunk ID — chunks found in both searches get
 *    scores from both, chunks found in only one get 0 for the other.
 * 2. Computes weighted combined score: vectorWeight * vectorScore + textWeight * textScore
 * 3. Applies temporal decay (if enabled) to privilege recent results
 * 4. Sorts by decayed score descending
 * 5. Applies MMR re-ranking (if enabled) for diversity
 *
 * @example
 * ```ts
 * import { mergeHybridResults } from 'agent-memory-kit/search';
 *
 * const results = await mergeHybridResults({
 *   vector: vectorSearchResults,
 *   keyword: keywordSearchResults,
 *   config: {
 *     vectorWeight: 0.6,
 *     textWeight: 0.4,
 *     temporalDecay: { enabled: true, halfLifeDays: 60 },
 *     mmr: { enabled: true, lambda: 0.65 },
 *   },
 * });
 * ```
 */
export async function mergeHybridResults(params: {
  vector: HybridVectorResult[];
  keyword: HybridKeywordResult[];
  config: HybridMergeConfig;
}): Promise<HybridSearchResult[]> {
  const { vector, keyword, config } = params;

  // ── Step 1: Merge by ID ──────────────────────────────────────────────

  const byId = new Map<
    string,
    {
      id: string;
      path: string;
      startLine: number;
      endLine: number;
      source: HybridSource;
      snippet: string;
      vectorScore: number;
      textScore: number;
    }
  >();

  for (const r of vector) {
    byId.set(r.id, {
      id: r.id,
      path: r.path,
      startLine: r.startLine,
      endLine: r.endLine,
      source: r.source,
      snippet: r.snippet,
      vectorScore: r.vectorScore,
      textScore: 0,
    });
  }

  for (const r of keyword) {
    const existing = byId.get(r.id);
    if (existing) {
      existing.textScore = r.textScore;
      // Prefer keyword snippet if available (often has match highlights)
      if (r.snippet && r.snippet.length > 0) {
        existing.snippet = r.snippet;
      }
    } else {
      byId.set(r.id, {
        id: r.id,
        path: r.path,
        startLine: r.startLine,
        endLine: r.endLine,
        source: r.source,
        snippet: r.snippet,
        vectorScore: 0,
        textScore: r.textScore,
      });
    }
  }

  // ── Step 2: Weighted scoring ─────────────────────────────────────────

  const merged: HybridSearchResult[] = Array.from(byId.values()).map((entry) => ({
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    score: config.vectorWeight * entry.vectorScore + config.textWeight * entry.textScore,
    snippet: entry.snippet,
    source: entry.source,
  }));

  // ── Step 3: Temporal decay ───────────────────────────────────────────

  const temporalDecayConfig = { ...DEFAULT_TEMPORAL_DECAY_CONFIG, ...config.temporalDecay };
  const decayed = await applyTemporalDecay({
    results: merged,
    config: temporalDecayConfig,
    workspaceDir: config.workspaceDir,
    nowMs: config.nowMs,
  });

  // ── Step 4: Sort by score ────────────────────────────────────────────

  const sorted = [...decayed].sort((a, b) => b.score - a.score);

  // ── Step 5: MMR re-ranking ───────────────────────────────────────────

  const mmrConfig = { ...DEFAULT_MMR_CONFIG, ...config.mmr };
  if (mmrConfig.enabled) {
    return applyMMRToHybridResults(sorted, mmrConfig);
  }

  return sorted;
}
