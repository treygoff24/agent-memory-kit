/**
 * relevance-feedback.ts
 *
 * C6: Relevance Feedback — tracks how often surfaced entities are referenced,
 * enabling quality scoring for entity selection.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { RelevanceEntry, RelevanceConfig } from '../types.js';

export type { RelevanceEntry, RelevanceConfig } from '../types.js';

// ── constants ──────────────────────────────────────────────────────────────

const MAX_ENTRIES = 500;

// Log mutation line written to JSONL
interface LogMutation {
  action: 'surfaced' | 'referenced';
  entityId: string;
  timestamp: string;
}

// ── RelevanceFeedbackTracker ───────────────────────────────────────────────

/**
 * RelevanceFeedbackTracker tracks how often entities are surfaced vs. referenced,
 * computing a relevance score (referenced/surfaced) for each entity.
 */
export class RelevanceFeedbackTracker {
  private entries: Map<string, RelevanceEntry> = new Map();
  private logPath: string;
  /** Pending mutations to write on the next flushLog() call */
  private pending: LogMutation[] = [];

  constructor(config: RelevanceConfig) {
    this.logPath = config.logPath;
  }

  /**
   * Evict the entry with the oldest lastUpdated (LRU-style eviction).
   */
  private evictOldestEntry(): void {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;

    for (const [key, entry] of this.entries) {
      const time = new Date(entry.lastUpdated).getTime();
      if (time < oldestTime) {
        oldestTime = time;
        oldestKey = key;
      }
    }

    if (oldestKey) {
      this.entries.delete(oldestKey);
    }
  }

  /**
   * Ensure an entry exists for the given entityId.
   */
  private ensureEntry(entityId: string): RelevanceEntry {
    let entry = this.entries.get(entityId);
    if (!entry) {
      // Enforce MAX_ENTRIES cap before adding new entry
      if (this.entries.size >= MAX_ENTRIES) {
        this.evictOldestEntry();
      }
      entry = {
        entityId,
        surfacedCount: 0,
        referencedCount: 0,
        score: 0,
        lastUpdated: new Date().toISOString(),
      };
      this.entries.set(entityId, entry);
    }
    return entry;
  }

  private recalcScore(entry: RelevanceEntry): void {
    if (entry.surfacedCount === 0) {
      // Referenced but never surfaced = unusual; treat as highly relevant (1.0)
      // since the model sought it out independently
      entry.score = entry.referencedCount > 0 ? 1.0 : 0;
    } else {
      entry.score = entry.referencedCount / entry.surfacedCount;
    }
    entry.lastUpdated = new Date().toISOString();
  }

  /**
   * Record that entities were surfaced (included in context).
   */
  recordSurfaced(entityIds: string[]): void {
    const timestamp = new Date().toISOString();
    for (const entityId of entityIds) {
      const entry = this.ensureEntry(entityId);
      entry.surfacedCount += 1;
      this.recalcScore(entry);
      this.pending.push({ action: 'surfaced', entityId, timestamp });
    }
  }

  /**
   * Record that the model referenced a surfaced entity.
   */
  recordReferenced(entityIds: string[]): void {
    const timestamp = new Date().toISOString();
    for (const entityId of entityIds) {
      const entry = this.ensureEntry(entityId);
      entry.referencedCount += 1;
      this.recalcScore(entry);
      this.pending.push({ action: 'referenced', entityId, timestamp });
    }
  }

  /**
   * Get the relevance score for an entity (0 to 1).
   * Returns 0.5 for unknown entities (neutral default).
   */
  getScore(entityId: string): number {
    const entry = this.entries.get(entityId);
    if (!entry) return 0.5;
    return entry.score;
  }

  /**
   * Get all entries sorted by score ascending (least relevant first).
   */
  getLeastRelevant(limit?: number): RelevanceEntry[] {
    const all = Array.from(this.entries.values())
      .slice()
      .sort((a, b) => a.score - b.score);
    return limit !== undefined ? all.slice(0, limit) : all;
  }

  /**
   * Append all pending mutations to the log file. Creates parent dir if needed.
   */
  flushLog(): void {
    if (this.pending.length === 0) return;

    const dir = path.dirname(this.logPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const lines = this.pending.map(m => JSON.stringify(m));
    fs.appendFileSync(this.logPath, lines.join('\n') + '\n', 'utf-8');
    this.pending = [];
  }

  /** Clear all entries and pending mutations */
  clear(): void {
    this.entries.clear();
    this.pending = [];
  }
}
