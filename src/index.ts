/**
 * agent-memory-kit
 * 
 * A standalone memory system for AI agents - recall, learning, and context management.
 * 
 * @packageDocumentation
 */

// ── Types ──────────────────────────────────────────────────────────────────

export type {
  // Core types
  RecallResult,
  EntityIndex,
  EntityWeight,
  DiscoveredEntity,
  DiscoveredEntityJSON,
  NudgeState,
  RelevanceEntry,
  SubagentContextConfig,
  ParentContext,
  WritebackConfig,
  WritebackResult,
  MemoryFrontmatter,
  RecencyConfig,
  ActiveEntitiesConfig,
  DiscoveryConfig,
  RelevanceConfig,
  NudgeConfig,
} from './types.js';

// ── Recall Module ───────────────────────────────────────────────────────────

export {
  // Entity lookup
  lookupEntities,
  buildMatchers,
  escapeRegex,
  entityLookupTesting,
  // Entity index loader
  EntityIndexLoader,
  // Active entities
  ActiveEntitiesSet,
  // Dynamic assembly
  computeEntityBudget,
  selectEntities,
  detectTopicShift,
  // Recency
  RecencyContextCache,
  getRecencyContext,
} from './recall/index.js';

// ── Learning Module ─────────────────────────────────────────────────────────

export {
  // Entity discovery
  EntityDiscoveryManager,
  // Learning nudges
  LearningNudgeManager,
  // Relevance feedback
  RelevanceFeedbackTracker,
} from './learning/index.js';

// ── Index Module ────────────────────────────────────────────────────────────

export {
  // Index building
  parseFrontmatter,
  buildEntityIndex,
  writeEntityIndex,
} from './index/index.js';

export type { BuildIndexOptions } from './index/index.js';

// ── Search Module ───────────────────────────────────────────────────────────

export {
  // BM25
  buildFtsQuery,
  bm25RankToScore,
  scoreKeywordResults,
  // Temporal decay
  toDecayLambda,
  calculateTemporalDecayMultiplier,
  applyTemporalDecayToScore,
  parseMemoryDateFromPath,
  isEvergreenMemoryPath,
  applyTemporalDecay,
  DEFAULT_TEMPORAL_DECAY_CONFIG,
  // MMR
  tokenize,
  jaccardSimilarity,
  textSimilarity,
  computeMMRScore,
  mmrRerank,
  applyMMRToHybridResults,
  DEFAULT_MMR_CONFIG,
  // Hybrid merge
  mergeHybridResults,
} from './search/index.js';

export type {
  RankType,
  KeywordResult,
  ScoredKeywordResult,
  TemporalDecayConfig,
  MMRConfig,
  MMRItem,
  HybridSource,
  HybridVectorResult,
  HybridKeywordResult,
  HybridSearchResult,
  HybridMergeConfig,
} from './search/index.js';

// ── Subagent Module ─────────────────────────────────────────────────────────

export {
  // Subagent context
  loadPsmFile,
  extractAgentId,
  selectRelevantEntities,
  buildSubagentContext,
  // Subagent writeback
  hasStagedWrite,
  validateStagedWrite,
  snapshotPsm,
  commitStagedWrite,
  rejectStagedWrite,
  logRejection,
} from './subagent/index.js';
