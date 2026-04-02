/**
 * Temporal decay for memory search results.
 *
 * Applies exponential decay to search scores based on document age,
 * privileging recent memories over older ones. Evergreen knowledge
 * files (MEMORY.md, topic files under memory/) are exempt from decay.
 *
 * The decay formula is: score * e^(-λ * age)
 * where λ = ln(2) / halfLifeDays
 *
 * At exactly halfLifeDays, the multiplier is 0.5 — a 60-day-old memory
 * retains half its original score with a 60-day half-life.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

// ── Types ──────────────────────────────────────────────────────────────────

export interface TemporalDecayConfig {
  /** Whether temporal decay is active. Default: false */
  enabled: boolean;
  /** Number of days for score to halve. Default: 30 */
  halfLifeDays: number;
}

export const DEFAULT_TEMPORAL_DECAY_CONFIG: TemporalDecayConfig = {
  enabled: false,
  halfLifeDays: 30,
};

// ── Constants ──────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Matches dated memory files like memory/2026-04-02.md or
 * memory/episodic/2026-04-02.md. Captures year, month, day.
 */
const DATED_MEMORY_PATH_RE = /(?:^|\/)memory\/(?:[\w-]+\/)*(\d{4})-(\d{2})-(\d{2})\.md$/;

// ── Core Math ──────────────────────────────────────────────────────────────

/**
 * Convert half-life in days to the exponential decay constant λ.
 */
export function toDecayLambda(halfLifeDays: number): number {
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) {
    return 0;
  }
  return Math.LN2 / halfLifeDays;
}

/**
 * Calculate the decay multiplier for a given age and half-life.
 * Returns a value in (0, 1] where 1 means no decay (age 0).
 */
export function calculateTemporalDecayMultiplier(params: {
  ageInDays: number;
  halfLifeDays: number;
}): number {
  const lambda = toDecayLambda(params.halfLifeDays);
  const clampedAge = Math.max(0, params.ageInDays);
  if (lambda <= 0 || !Number.isFinite(clampedAge)) {
    return 1;
  }
  return Math.exp(-lambda * clampedAge);
}

/**
 * Apply temporal decay to a single score.
 */
export function applyTemporalDecayToScore(params: {
  score: number;
  ageInDays: number;
  halfLifeDays: number;
}): number {
  return params.score * calculateTemporalDecayMultiplier(params);
}

// ── Date Extraction ────────────────────────────────────────────────────────

/**
 * Extract a date from a memory file path like memory/episodic/2026-04-02.md.
 * Returns null if the path doesn't contain a parseable date.
 */
export function parseMemoryDateFromPath(filePath: string): Date | null {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  const match = DATED_MEMORY_PATH_RE.exec(normalized);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }

  const timestamp = Date.UTC(year, month - 1, day);
  const parsed = new Date(timestamp);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }

  return parsed;
}

/**
 * Check whether a path refers to an evergreen memory file that should
 * not decay. Evergreen files include MEMORY.md and non-dated files
 * under memory/ (e.g. memory/projects.md, memory/knowledge/entities.md).
 */
export function isEvergreenMemoryPath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized === 'MEMORY.md' || normalized === 'memory.md') {
    return true;
  }
  if (!normalized.startsWith('memory/')) {
    return false;
  }
  return !DATED_MEMORY_PATH_RE.test(normalized);
}

/**
 * Extract a timestamp for a search result. Tries in order:
 * 1. Parse date from file path (memory/episodic/2026-04-02.md)
 * 2. If the file is evergreen memory, return null (no decay)
 * 3. Fall back to file mtime if workspaceDir is provided
 */
export async function extractTimestamp(params: {
  filePath: string;
  source?: string;
  workspaceDir?: string;
}): Promise<Date | null> {
  const fromPath = parseMemoryDateFromPath(params.filePath);
  if (fromPath) {
    return fromPath;
  }

  // Evergreen memory files don't decay
  if (params.source === 'memory' && isEvergreenMemoryPath(params.filePath)) {
    return null;
  }

  if (!params.workspaceDir) {
    return null;
  }

  const absolutePath = path.isAbsolute(params.filePath)
    ? params.filePath
    : path.resolve(params.workspaceDir, params.filePath);

  try {
    const stat = await fs.stat(absolutePath);
    if (!Number.isFinite(stat.mtimeMs)) {
      return null;
    }
    return new Date(stat.mtimeMs);
  } catch {
    return null;
  }
}

// ── Pipeline Function ──────────────────────────────────────────────────────

/**
 * Apply temporal decay to an array of search results.
 *
 * Each result's score is multiplied by an exponential decay factor
 * based on the document's age. Evergreen memory files and results
 * without extractable timestamps are left unchanged.
 *
 * This is a post-processing step — call it after merging vector and
 * keyword results but before final ranking/truncation.
 */
export async function applyTemporalDecay<
  T extends { path: string; score: number; source: string },
>(params: {
  results: T[];
  config?: Partial<TemporalDecayConfig>;
  workspaceDir?: string;
  /** Override current time for testing */
  nowMs?: number;
}): Promise<T[]> {
  const config = { ...DEFAULT_TEMPORAL_DECAY_CONFIG, ...params.config };
  if (!config.enabled) {
    return [...params.results];
  }

  const nowMs = params.nowMs ?? Date.now();
  const timestampCache = new Map<string, Promise<Date | null>>();

  return Promise.all(
    params.results.map(async (entry) => {
      const cacheKey = `${entry.source}:${entry.path}`;
      let timestampPromise = timestampCache.get(cacheKey);
      if (!timestampPromise) {
        timestampPromise = extractTimestamp({
          filePath: entry.path,
          source: entry.source,
          workspaceDir: params.workspaceDir,
        });
        timestampCache.set(cacheKey, timestampPromise);
      }

      const timestamp = await timestampPromise;
      if (!timestamp) {
        return entry;
      }

      const ageMs = Math.max(0, nowMs - timestamp.getTime());
      const ageInDays = ageMs / DAY_MS;

      const decayedScore = applyTemporalDecayToScore({
        score: entry.score,
        ageInDays,
        halfLifeDays: config.halfLifeDays,
      });

      return { ...entry, score: decayedScore };
    }),
  );
}
