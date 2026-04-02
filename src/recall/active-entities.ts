/**
 * active-entities.ts
 *
 * C2: Active Entities Set — tracks which entities are currently relevant
 * with exponential decay weighting.
 */

import type { EntityWeight, ActiveEntitiesConfig } from '../types.js';

export type { EntityWeight, ActiveEntitiesConfig } from '../types.js';

interface EntityRecord {
  weight: number;
  lastMentionTurn: number;
}

/**
 * ActiveEntitiesSet tracks entities mentioned in the current conversation
 * with exponential decay weighting and automatic eviction.
 * 
 * Weight formula: weight = 1.0 × decayRate^(currentTurn - lastMentionTurn)
 */
export class ActiveEntitiesSet {
  private entities: Map<string, EntityRecord>;
  private maxEntities: number;
  private decayRate: number;
  private evictionThreshold: number;

  constructor(config: ActiveEntitiesConfig = {}) {
    this.entities = new Map();
    this.maxEntities = config.maxEntities ?? 200;
    this.decayRate = config.decayRate ?? 0.9;
    this.evictionThreshold = config.evictionThreshold ?? 0.05;
  }

  /**
   * Compute the decayed weight of an entity at a given turn.
   * weight = 1.0 × decayRate^(currentTurn - lastMentionTurn)
   */
  private computeWeight(record: EntityRecord, currentTurn: number): number {
    const delta = currentTurn - record.lastMentionTurn;
    return Math.pow(this.decayRate, delta);
  }

  /**
   * Add or refresh an entity mention. Resets weight to 1.0 at currentTurn.
   * Enforces the hard cap by evicting the lowest-weight entity when over limit.
   */
  mention(entityId: string, currentTurn: number): void {
    this.entities.set(entityId, {
      weight: 1.0,
      lastMentionTurn: currentTurn,
    });

    // Enforce hard cap: evict lowest-weight entity if over limit
    if (this.entities.size > this.maxEntities) {
      let lowestId: string | null = null;
      let lowestWeight = Infinity;

      for (const [id, record] of this.entities) {
        // Don't evict the entity we just mentioned
        if (id === entityId) continue;
        const w = this.computeWeight(record, currentTurn);
        if (w < lowestWeight) {
          lowestWeight = w;
          lowestId = id;
        }
      }

      if (lowestId !== null) {
        this.entities.delete(lowestId);
      }
    }
  }

  /**
   * Get all active entities with current decayed weights, sorted by weight descending.
   */
  getActive(currentTurn: number): EntityWeight[] {
    const result: EntityWeight[] = [];
    for (const [entityId, record] of this.entities) {
      result.push({
        entityId,
        weight: this.computeWeight(record, currentTurn),
        lastMentionTurn: record.lastMentionTurn,
      });
    }
    return result.sort((a, b) => b.weight - a.weight);
  }

  /**
   * Get weight of a specific entity at the current turn.
   * Returns 0 for unknown entities.
   */
  getWeight(entityId: string, currentTurn: number): number {
    const record = this.entities.get(entityId);
    if (!record) return 0;
    return this.computeWeight(record, currentTurn);
  }

  /**
   * Remove entities below eviction threshold and enforce cap.
   */
  prune(currentTurn: number): void {
    // First pass: remove entities below threshold
    for (const [entityId, record] of this.entities) {
      const w = this.computeWeight(record, currentTurn);
      if (w < this.evictionThreshold) {
        this.entities.delete(entityId);
      }
    }

    // Second pass: enforce cap if still over (sort by weight, keep top N)
    if (this.entities.size > this.maxEntities) {
      const sorted = this.getActive(currentTurn);
      // Keep only the top maxEntities entries
      const toKeep = new Set(
        sorted.slice(0, this.maxEntities).map((e) => e.entityId)
      );
      for (const entityId of this.entities.keys()) {
        if (!toKeep.has(entityId)) {
          this.entities.delete(entityId);
        }
      }
    }
  }

  /**
   * Number of currently tracked entities.
   */
  get size(): number {
    return this.entities.size;
  }

  /**
   * Clear all entities.
   */
  clear(): void {
    this.entities.clear();
  }

  /**
   * Serialize to a plain JSON-safe object for persistence.
   */
  serialize(): { 
    entities: Array<{ id: string; weight: number; lastMentionTurn: number }>; 
    config: { maxEntities: number; decayRate: number; evictionThreshold: number } 
  } {
    const entries: Array<{ id: string; weight: number; lastMentionTurn: number }> = [];
    for (const [id, record] of this.entities) {
      entries.push({ id, weight: record.weight, lastMentionTurn: record.lastMentionTurn });
    }
    return {
      entities: entries,
      config: {
        maxEntities: this.maxEntities,
        decayRate: this.decayRate,
        evictionThreshold: this.evictionThreshold,
      },
    };
  }

  /**
   * Restore from serialized data. Replaces current state.
   */
  static deserialize(data: { 
    entities: Array<{ id: string; weight: number; lastMentionTurn: number }>; 
    config?: { maxEntities?: number; decayRate?: number; evictionThreshold?: number } 
  }): ActiveEntitiesSet {
    const set = new ActiveEntitiesSet({
      maxEntities: data.config?.maxEntities,
      decayRate: data.config?.decayRate,
      evictionThreshold: data.config?.evictionThreshold,
    });
    for (const entry of data.entities) {
      set.entities.set(entry.id, {
        weight: entry.weight,
        lastMentionTurn: entry.lastMentionTurn,
      });
    }
    return set;
  }
}
