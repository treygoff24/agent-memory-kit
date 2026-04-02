/**
 * Search module — hybrid BM25 + vector search with temporal decay and MMR.
 *
 * This module provides the scoring, merging, and post-processing layer
 * for memory search. The host framework handles the actual vector and
 * keyword searches; this module combines their results.
 *
 * @example
 * ```ts
 * import {
 *   mergeHybridResults,
 *   bm25RankToScore,
 *   buildFtsQuery,
 *   scoreKeywordResults,
 * } from 'agent-memory-kit/search';
 *
 * // Host runs vector search and keyword search...
 * // Then merge them:
 * const results = await mergeHybridResults({
 *   vector: vectorResults,
 *   keyword: scoredKeywordResults,
 *   config: {
 *     vectorWeight: 0.6,
 *     textWeight: 0.4,
 *     temporalDecay: { enabled: true, halfLifeDays: 60 },
 *     mmr: { enabled: true, lambda: 0.65 },
 *   },
 * });
 * ```
 *
 * @packageDocumentation
 */

// ── BM25 ───────────────────────────────────────────────────────────────────

export {
  buildFtsQuery,
  bm25RankToScore,
  scoreKeywordResults,
  type RankType,
  type KeywordResult,
  type ScoredKeywordResult,
} from './bm25.js';

// ── Temporal Decay ─────────────────────────────────────────────────────────

export {
  toDecayLambda,
  calculateTemporalDecayMultiplier,
  applyTemporalDecayToScore,
  parseMemoryDateFromPath,
  isEvergreenMemoryPath,
  extractTimestamp,
  applyTemporalDecay,
  type TemporalDecayConfig,
  DEFAULT_TEMPORAL_DECAY_CONFIG,
} from './temporal-decay.js';

// ── MMR Diversity Re-ranking ───────────────────────────────────────────────

export {
  tokenize,
  jaccardSimilarity,
  textSimilarity,
  computeMMRScore,
  mmrRerank,
  applyMMRToHybridResults,
  type MMRConfig,
  DEFAULT_MMR_CONFIG,
  type MMRItem,
} from './mmr.js';

// ── Hybrid Merge Pipeline ──────────────────────────────────────────────────

export {
  mergeHybridResults,
  type HybridSource,
  type HybridVectorResult,
  type HybridKeywordResult,
  type HybridSearchResult,
  type HybridMergeConfig,
} from './hybrid.js';
