/**
 * Subagent module index
 * 
 * Note: transcript-io.ts (compaction) is intentionally excluded from this package.
 */

export {
  loadPsmFile,
  extractAgentId,
  selectRelevantEntities,
  buildSubagentContext,
} from './subagent-context.js';
export type { SubagentContextConfig, ParentContext } from './subagent-context.js';

export {
  hasStagedWrite,
  validateStagedWrite,
  snapshotPsm,
  commitStagedWrite,
  rejectStagedWrite,
  logRejection,
} from './subagent-writeback.js';
export type { WritebackConfig, WritebackResult } from './subagent-writeback.js';
