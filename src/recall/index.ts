/**
 * Recall module index
 */

export { 
  lookupEntities, 
  buildMatchers, 
  escapeRegex,
  __testing as entityLookupTesting 
} from './entity-lookup.js';
export type { EntityIndex, RecallResult } from './entity-lookup.js';

export { EntityIndexLoader } from './entity-index.js';

export { ActiveEntitiesSet } from './active-entities.js';
export type { EntityWeight, ActiveEntitiesConfig } from './active-entities.js';

export { 
  computeEntityBudget, 
  selectEntities, 
  detectTopicShift 
} from './dynamic-assembly.js';

export { RecencyContextCache, getRecencyContext } from './recency.js';
export type { RecencyConfig } from './recency.js';
