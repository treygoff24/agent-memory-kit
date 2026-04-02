/**
 * Core types for agent-memory-kit
 * 
 * These types define the interfaces that consumers inject to adapt
 * the memory system to their specific agent framework.
 */

// ── Entity Index Types ───────────────────────────────────────────────────────

/**
 * Result from recall operations, containing text to inject and token estimate.
 */
export interface RecallResult {
  text: string;
  estimatedTokens: number;
  /** Optional entity ID if this result is associated with a specific entity */
  entityId?: string;
}

/**
 * Entity index structure mapping entities to files and metadata.
 */
export interface EntityIndex {
  /** Lowercase entity key -> file paths */
  entities: Record<string, string[]>;
  /** Lowercase entity key -> original display name */
  entityDisplayNames: Record<string, string>;
  /** Tag -> file paths */
  tags: Record<string, string[]>;
  /** File path -> summary text */
  summaries: Record<string, string>;
  /** File path -> priority level */
  priorities: Record<string, string>;
  /** File path -> related file paths */
  related: Record<string, string[]>;
  /** ISO timestamp when index was built */
  buildTime: string;
  /** Number of files indexed */
  fileCount: number;
}

// ── Active Entity Types ──────────────────────────────────────────────────────

/**
 * Weighted entity in the active set.
 */
export interface EntityWeight {
  entityId: string;
  weight: number;
  lastMentionTurn: number;
}

// ── Discovery Types ──────────────────────────────────────────────────────────

/**
 * A discovered entity candidate awaiting qualification.
 */
export interface DiscoveredEntity {
  name: string;
  firstSeenSession: string;
  sessionsSeenIn: Set<string>;
  turnCount: number;
  /** 'conversation' if ever seen in a non-tool turn, otherwise 'tool_output' */
  source: 'conversation' | 'tool_output';
  firstSeen: string; // ISO timestamp
}

/**
 * Serializable form of DiscoveredEntity for persistence.
 */
export interface DiscoveredEntityJSON {
  name: string;
  firstSeenSession: string;
  sessionsSeenIn: string[];
  turnCount: number;
  source: 'conversation' | 'tool_output';
  firstSeen: string;
}

// ── Learning Nudge Types ─────────────────────────────────────────────────────

/**
 * Per-session state for learning nudges.
 */
export interface NudgeState {
  turnsSinceMemoryWrite: number;
  toolCallsSinceSkillUse: number;
  lastTouched: string; // ISO timestamp
}

// ── Relevance Feedback Types ────────────────────────────────────────────────

/**
 * Relevance tracking entry for an entity.
 */
export interface RelevanceEntry {
  entityId: string;
  surfacedCount: number;
  referencedCount: number;
  score: number; // referencedCount / surfacedCount (0 to 1)
  lastUpdated: string; // ISO timestamp
}

// ── Subagent Context Types ───────────────────────────────────────────────────

/**
 * Configuration for subagent context injection.
 */
export interface SubagentContextConfig {
  /** Absolute path to PSM/persona directory */
  psmDir: string;
  /** Token budget for context injection (default: 3000) */
  budgetTokens: number;
}

/**
 * Parent context to inject into subagents.
 */
export interface ParentContext {
  /** Current active project name */
  activeProject?: string;
  /** Top entities from parent's active set */
  activeEntityNames: string[];
  /** Current task plan if autonomous task is running */
  taskDescription?: string;
  /** Where this subtask fits in the task graph */
  taskGraphPosition?: string;
}

/**
 * Configuration for subagent writeback operations.
 */
export interface WritebackConfig {
  /** PSM/persona directory */
  psmDir: string;
  /** Staging directory for pending writes */
  stagingDir: string;
  /** Snapshot directory for backups */
  snapshotDir: string;
  /** Maximum allowed size delta in bytes (default: 2048) */
  maxDeltaBytes: number;
}

/**
 * Result of a writeback operation.
 */
export interface WritebackResult {
  committed: boolean;
  reason?: string;
  stagingPath?: string;
}

// ── Frontmatter Types ────────────────────────────────────────────────────────

/**
 * Parsed frontmatter from a memory file.
 */
export interface MemoryFrontmatter {
  entities?: string[];
  tags?: string[];
  summary?: string;
  priority?: string;
  related?: string[];
  [key: string]: unknown;
}

// ── Configuration Types ──────────────────────────────────────────────────────

/**
 * Configuration for the recency context system.
 */
export interface RecencyConfig {
  /** Token budget for recency context (default: 255) */
  tokenBudget?: number;
  /** Characters per estimated token (default: 3.5) */
  charsPerToken?: number;
}

/**
 * Configuration for active entities tracking.
 */
export interface ActiveEntitiesConfig {
  /** Maximum entities to track (default: 200) */
  maxEntities?: number;
  /** Weight decay rate per turn (default: 0.9) */
  decayRate?: number;
  /** Weight threshold for eviction (default: 0.05) */
  evictionThreshold?: number;
}

/**
 * Configuration for entity discovery.
 */
export interface DiscoveryConfig {
  /** Path to staging file for discovered entities */
  stagingPath: string;
}

/**
 * Configuration for relevance feedback tracking.
 */
export interface RelevanceConfig {
  /** Path to log file for relevance mutations */
  logPath: string;
}

/**
 * Configuration for learning nudge manager.
 */
export interface NudgeConfig {
  /** Turn threshold for memory write nudges */
  turnThreshold?: number;
  /** Tool call threshold for skill use nudges */
  toolThreshold?: number;
}
