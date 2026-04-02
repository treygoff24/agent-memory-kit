/**
 * Maximal Marginal Relevance (MMR) diversity re-ranking.
 *
 * MMR balances relevance with diversity by iteratively selecting results
 * that maximize: λ * relevance - (1-λ) * max_similarity_to_selected
 *
 * This prevents the top N results from being near-duplicates — a common
 * failure mode with dense embeddings where similar chunks from the same
 * file dominate the result set.
 *
 * @see Carbonell & Goldstein, "The Use of MMR, Diversity-Based Reranking" (1998)
 */

// ── Types ──────────────────────────────────────────────────────────────────

export interface MMRConfig {
  /** Enable/disable MMR re-ranking. Default: false (opt-in) */
  enabled: boolean;
  /** Lambda: 0 = max diversity, 1 = max relevance. Default: 0.7 */
  lambda: number;
}

export const DEFAULT_MMR_CONFIG: MMRConfig = {
  enabled: false,
  lambda: 0.7,
};

export interface MMRItem {
  id: string;
  score: number;
  content: string;
}

// ── Tokenization ───────────────────────────────────────────────────────────

/**
 * CJK-family characters that lack whitespace word boundaries.
 * Covers Chinese hanzi, Japanese hiragana/katakana/kanji, Korean hangul/jamo.
 */
const CJK_RE = /[\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u1100-\u11ff]/;

/**
 * Tokenize text for Jaccard similarity computation.
 *
 * Extracts Unicode word tokens (including accented characters like café,
 * próspera) plus CJK unigrams and adjacent CJK bigrams. Bigrams are only
 * created from characters adjacent in the original text, so mixed content
 * won't produce spurious cross-boundary pairs.
 */
export function tokenize(text: string): Set<string> {
  const lower = text.toLowerCase();

  // Unicode-aware word extraction — handles diacritics, accented chars, etc.
  const words = lower.match(/[\p{L}\p{N}_]+/gu) ?? [];

  const chars = Array.from(lower);
  const cjkData: { char: string; index: number }[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (CJK_RE.test(chars[i])) {
      cjkData.push({ char: chars[i], index: i });
    }
  }

  const bigrams: string[] = [];
  for (let i = 0; i < cjkData.length - 1; i++) {
    if (cjkData[i + 1].index === cjkData[i].index + 1) {
      bigrams.push(cjkData[i].char + cjkData[i + 1].char);
    }
  }

  const unigrams = cjkData.map((d) => d.char);
  return new Set([...words, ...bigrams, ...unigrams]);
}

// ── Similarity ─────────────────────────────────────────────────────────────

/**
 * Jaccard similarity between two token sets: |A∩B| / |A∪B|.
 * Returns a value in [0, 1] where 1 means identical sets.
 */
export function jaccardSimilarity(setA: Set<string>, setB: Set<string>): number {
  if (setA.size === 0 && setB.size === 0) {
    return 1;
  }
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }

  let intersectionSize = 0;
  const smaller = setA.size <= setB.size ? setA : setB;
  const larger = setA.size <= setB.size ? setB : setA;

  for (const token of smaller) {
    if (larger.has(token)) {
      intersectionSize++;
    }
  }

  const unionSize = setA.size + setB.size - intersectionSize;
  return unionSize === 0 ? 0 : intersectionSize / unionSize;
}

/**
 * Text similarity between two strings using Jaccard on tokens.
 */
export function textSimilarity(contentA: string, contentB: string): number {
  return jaccardSimilarity(tokenize(contentA), tokenize(contentB));
}

// ── MMR Scoring ────────────────────────────────────────────────────────────

/**
 * Compute MMR score for a candidate item.
 * MMR = λ * relevance - (1-λ) * max_similarity_to_selected
 */
export function computeMMRScore(relevance: number, maxSimilarity: number, lambda: number): number {
  return lambda * relevance - (1 - lambda) * maxSimilarity;
}

// ── Re-ranking ─────────────────────────────────────────────────────────────

/**
 * Re-rank items using Maximal Marginal Relevance (MMR).
 *
 * The algorithm iteratively selects items that balance relevance with diversity:
 * 1. Start with the highest-scoring item
 * 2. For each remaining slot, pick the item that maximizes the MMR score
 * 3. MMR = λ * relevance - (1-λ) * max_similarity_to_already_selected
 *
 * Uses an incremental maxSim cache: when an item is selected, each remaining
 * candidate's cached max similarity is updated by comparing only against the
 * newly selected item. This gives O(N²) total similarity comparisons instead
 * of O(N³).
 *
 * @param items Items to re-rank (must have score and content)
 * @param config MMR configuration
 * @returns Re-ranked items in MMR order
 */
export function mmrRerank<T extends MMRItem>(items: T[], config: Partial<MMRConfig> = {}): T[] {
  const { enabled = DEFAULT_MMR_CONFIG.enabled, lambda = DEFAULT_MMR_CONFIG.lambda } = config;

  if (!enabled || items.length <= 1) {
    return [...items];
  }

  const clampedLambda = Math.max(0, Math.min(1, lambda));

  // λ=1 means pure relevance, no diversity penalty
  if (clampedLambda === 1) {
    return [...items].sort((a, b) => b.score - a.score);
  }

  // Pre-tokenize for efficiency
  const tokenCache = new Map<string, Set<string>>();
  for (const item of items) {
    tokenCache.set(item.id, tokenize(item.content));
  }

  // Safe min/max without spread (avoids stack overflow on large arrays)
  let maxScore = -Infinity;
  let minScore = Infinity;
  for (const item of items) {
    if (item.score > maxScore) maxScore = item.score;
    if (item.score < minScore) minScore = item.score;
  }
  const scoreRange = maxScore - minScore;

  const normalizeScore = (score: number): number => {
    if (scoreRange === 0) return 1;
    return (score - minScore) / scoreRange;
  };

  // Incremental maxSim cache: tracks the maximum similarity each candidate
  // has to any already-selected item. Updated incrementally when a new item
  // is selected, avoiding O(N³) recomputation.
  const maxSimCache = new Map<string, number>();
  for (const item of items) {
    maxSimCache.set(item.id, 0);
  }

  const selected: T[] = [];
  const remaining = new Set(items);

  while (remaining.size > 0) {
    let bestItem: T | null = null;
    let bestMMRScore = -Infinity;

    for (const candidate of remaining) {
      const normalizedRelevance = normalizeScore(candidate.score);
      const maxSim = maxSimCache.get(candidate.id) ?? 0;
      const mmrScore = computeMMRScore(normalizedRelevance, maxSim, clampedLambda);

      if (
        mmrScore > bestMMRScore ||
        (mmrScore === bestMMRScore && candidate.score > (bestItem?.score ?? -Infinity))
      ) {
        bestMMRScore = mmrScore;
        bestItem = candidate;
      }
    }

    if (!bestItem) {
      break;
    }

    selected.push(bestItem);
    remaining.delete(bestItem);
    maxSimCache.delete(bestItem.id);

    // Update maxSim for all remaining candidates against the newly selected item
    const selectedTokens = tokenCache.get(bestItem.id)!;
    for (const candidate of remaining) {
      const candidateTokens = tokenCache.get(candidate.id)!;
      const sim = jaccardSimilarity(candidateTokens, selectedTokens);
      const currentMax = maxSimCache.get(candidate.id) ?? 0;
      if (sim > currentMax) {
        maxSimCache.set(candidate.id, sim);
      }
    }
  }

  return selected;
}

/**
 * Apply MMR re-ranking to hybrid search results.
 *
 * Adapts the generic MMR function to work with the standard search result
 * format used by mergeHybridResults.
 */
export function applyMMRToHybridResults<
  T extends { score: number; snippet: string; path: string; startLine: number },
>(results: T[], config: Partial<MMRConfig> = {}): T[] {
  if (results.length === 0) {
    return results;
  }

  const itemById = new Map<string, T>();
  const mmrItems: MMRItem[] = results.map((r, index) => {
    const id = `${r.path}:${r.startLine}:${index}`;
    itemById.set(id, r);
    return {
      id,
      score: r.score,
      content: r.snippet,
    };
  });

  const reranked = mmrRerank(mmrItems, config);
  return reranked.map((item) => itemById.get(item.id)!);
}
