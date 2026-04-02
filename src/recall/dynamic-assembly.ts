/**
 * dynamic-assembly.ts
 *
 * C3: Dynamic assembly — adapts context each turn based on active entities
 * and conversation state.
 *
 * All pure functions, no side effects, no I/O.
 */

import type { RecallResult } from '../types.js';

export type { EntityWeight, RecallResult } from '../types.js';

// ── Constants ──────────────────────────────────────────────────────────────

/**
 * Usage fraction at which scaling begins (below this = full budget).
 * Full budget is returned until this point, then linear scale-down begins.
 */
const SCALE_START_USAGE = 0.75;

/**
 * Usage fraction at which budget reaches its minimum (25% of max).
 */
const SCALE_END_USAGE = 0.90;

/**
 * Minimum fraction of maxEntityBudget to return at/above SCALE_END_USAGE.
 */
const MIN_BUDGET_FRACTION = 0.25;

// ── computeEntityBudget ────────────────────────────────────────────────────

/**
 * Determine how much entity context to surface based on conversation state.
 * - Far from compaction (< 75% usage): returns maxEntityBudget
 * - At 90% usage: returns 25% of maxEntityBudget
 * - Linear interpolation in between
 * - Never exceeds maxEntityBudget, never goes below 0
 */
export function computeEntityBudget(params: {
  tokenBudget: number;
  currentTokenCount: number;
  maxEntityBudget: number;
}): number {
  const { tokenBudget, currentTokenCount, maxEntityBudget } = params;

  const usage = tokenBudget > 0 ? currentTokenCount / tokenBudget : 0;

  // Below scale-start: full budget
  if (usage <= SCALE_START_USAGE) {
    return maxEntityBudget;
  }

  // At or above scale-end: minimum budget
  if (usage >= SCALE_END_USAGE) {
    return Math.round(maxEntityBudget * MIN_BUDGET_FRACTION);
  }

  // Linear interpolation between SCALE_START_USAGE (factor=1.0) and SCALE_END_USAGE (factor=MIN_BUDGET_FRACTION)
  const t = (usage - SCALE_START_USAGE) / (SCALE_END_USAGE - SCALE_START_USAGE);
  const factor = 1.0 - t * (1.0 - MIN_BUDGET_FRACTION);
  return Math.round(maxEntityBudget * factor);
}

// ── selectEntities ─────────────────────────────────────────────────────────

/**
 * Select which entity results to include based on active weights and budget.
 * Higher-weight entities get priority.
 *
 * Matching strategy: prefer the structured result.entityId when present,
 * otherwise fall back to case-insensitive boundary matching in the rendered text.
 */
export function selectEntities(params: {
  entityResults: RecallResult[];
  activeWeights: Map<string, number>;
  budget: number;
}): RecallResult[] {
  const { entityResults, activeWeights, budget } = params;

  if (entityResults.length === 0 || activeWeights.size === 0) {
    return [];
  }

  // Build a list of (result, maxWeight) pairs — only for results that match
  // at least one active entity key
  const matched: Array<{ result: RecallResult; weight: number }> = [];

  for (const result of entityResults) {
    let maxWeight = -1;

    if (result.entityId && activeWeights.has(result.entityId)) {
      maxWeight = activeWeights.get(result.entityId) ?? -1;
    } else {
      for (const [entityId, weight] of activeWeights) {
        // Fallback for results without a structured entityId.
        const escaped = entityId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const startsWithWord = /^\w/.test(entityId);
        const endsWithWord = /\w$/.test(entityId);
        const prefix = startsWithWord ? '\\b' : '(?<=\\s|^)';
        const suffix = endsWithWord ? '\\b' : '(?=\\s|$)';
        const re = new RegExp(`${prefix}${escaped}${suffix}`, 'i');
        if (re.test(result.text) && weight > maxWeight) {
          maxWeight = weight;
        }
      }
    }

    if (maxWeight >= 0) {
      matched.push({ result, weight: maxWeight });
    }
  }

  // Sort by weight descending (higher weight first)
  matched.sort((a, b) => b.weight - a.weight);

  // Truncate to budget
  const selected: RecallResult[] = [];
  let tokensUsed = 0;

  for (const { result } of matched) {
    if (tokensUsed + result.estimatedTokens > budget) break;
    selected.push(result);
    tokensUsed += result.estimatedTokens;
  }

  return selected;
}

// ── detectTopicShift ───────────────────────────────────────────────────────

/**
 * Check if a significant topic shift occurred.
 * Returns true if the number of entities in currentEntityIds but NOT in
 * previousEntityIds is >= threshold (default 3).
 */
export function detectTopicShift(params: {
  previousEntityIds: Set<string>;
  currentEntityIds: Set<string>;
  threshold?: number;
}): boolean {
  const { previousEntityIds, currentEntityIds, threshold = 3 } = params;

  let newEntityCount = 0;
  for (const entityId of currentEntityIds) {
    if (!previousEntityIds.has(entityId)) {
      newEntityCount++;
    }
  }

  return newEntityCount >= threshold;
}
