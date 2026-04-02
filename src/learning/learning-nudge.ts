/**
 * learning-nudge.ts
 *
 * C5: Learning Nudge — prompts agents to write to memory or create skills
 * based on turn/tool call thresholds.
 */

import type { NudgeState, NudgeConfig } from '../types.js';

export type { NudgeState, NudgeConfig } from '../types.js';

// ── constants ──────────────────────────────────────────────────────────────

const MAX_SESSIONS = 1000;

// ── nudge text constants ───────────────────────────────────────────────────

const MEMORY_NUDGE = 'Consider: any important facts or decisions from this conversation worth saving to memory?';
const SKILL_NUDGE = 'Consider: would a reusable skill help with this type of task?';

// ── LearningNudgeManager ──────────────────────────────────────────────────

/**
 * LearningNudgeManager tracks per-session turn and tool call counts,
 * emitting nudge messages when thresholds are reached.
 */
export class LearningNudgeManager {
  private state: Map<string, NudgeState> = new Map();
  private turnThreshold: number;
  private toolThreshold: number;

  constructor(config: NudgeConfig = {}) {
    this.turnThreshold = config.turnThreshold ?? 10;
    this.toolThreshold = config.toolThreshold ?? 20;
  }

  /**
   * Evict the session that hasn't been touched longest (LRU-style).
   */
  private evictOldestIfNeeded(): void {
    if (this.state.size <= MAX_SESSIONS) return;

    let oldestKey: string | null = null;
    let oldestTime = Infinity;

    for (const [key, s] of this.state) {
      const time = new Date(s.lastTouched).getTime();
      if (time < oldestTime) {
        oldestTime = time;
        oldestKey = key;
      }
    }

    if (oldestKey) {
      this.state.delete(oldestKey);
    }
  }

  /**
   * Get or create per-session state.
   */
  private ensureState(sessionId: string): NudgeState {
    let s = this.state.get(sessionId);
    if (!s) {
      // Enforce MAX_SESSIONS cap before adding new entry
      this.evictOldestIfNeeded();
      s = {
        turnsSinceMemoryWrite: 0,
        toolCallsSinceSkillUse: 0,
        lastTouched: new Date().toISOString(),
      };
      this.state.set(sessionId, s);
    }
    return s;
  }

  /** Update the lastTouched timestamp */
  private touch(sessionId: string): void {
    const s = this.state.get(sessionId);
    if (s) {
      s.lastTouched = new Date().toISOString();
    }
  }

  /**
   * Increment turn counter for a session.
   * Returns nudge text if threshold reached, null otherwise.
   */
  recordTurn(sessionId: string): string | null {
    const s = this.ensureState(sessionId);
    s.turnsSinceMemoryWrite += 1;
    this.touch(sessionId);
    if (s.turnsSinceMemoryWrite >= this.turnThreshold) {
      s.turnsSinceMemoryWrite = 0;
      return MEMORY_NUDGE;
    }
    return null;
  }

  /**
   * Increment tool call counter for a session.
   * Returns nudge text if threshold reached, null otherwise.
   */
  recordToolCall(sessionId: string): string | null {
    const s = this.ensureState(sessionId);
    s.toolCallsSinceSkillUse += 1;
    this.touch(sessionId);
    if (s.toolCallsSinceSkillUse >= this.toolThreshold) {
      s.toolCallsSinceSkillUse = 0;
      return SKILL_NUDGE;
    }
    return null;
  }

  /**
   * Reset the memory write counter (called when a memory write happens).
   */
  resetMemoryWriteCounter(sessionId: string): void {
    const s = this.ensureState(sessionId);
    s.turnsSinceMemoryWrite = 0;
    this.touch(sessionId);
  }

  /**
   * Reset the skill use counter (called when a skill is used).
   */
  resetSkillUseCounter(sessionId: string): void {
    const s = this.ensureState(sessionId);
    s.toolCallsSinceSkillUse = 0;
    this.touch(sessionId);
  }

  /**
   * Get the current state for a session (for testing/debugging).
   * Returns undefined if session has never been seen.
   */
  getState(sessionId: string): NudgeState | undefined {
    return this.state.get(sessionId);
  }

  /** Evict state for a single session */
  evict(sessionId: string): void {
    this.state.delete(sessionId);
  }

  /** Clear all state */
  clear(): void {
    this.state.clear();
  }
}
