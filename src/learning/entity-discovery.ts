/**
 * entity-discovery.ts
 *
 * C4: Entity Discovery — scans conversation for potential new entities
 * that could be added to the index after qualification.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { DiscoveredEntity, DiscoveredEntityJSON, DiscoveryConfig } from '../types.js';

export type { DiscoveredEntity, DiscoveredEntityJSON, DiscoveryConfig } from '../types.js';

// ── constants ──────────────────────────────────────────────────────────────

/** Common English words which look capitalised but aren't proper nouns. */
const COMMON_WORDS = new Set([
  'The', 'This', 'That', 'What', 'When', 'Where', 'How', 'Then', 'Also',
  'With', 'From', 'Have', 'Been', 'Will', 'They', 'Their', 'There',
  'These', 'Those', 'Some', 'Such', 'Very', 'Just', 'More', 'Most',
  'Over', 'Into', 'About', 'After', 'Before', 'Between', 'Through',
  'Under', 'While', 'Which', 'Would', 'Could', 'Should', 'Other',
  'Its', 'Your', 'Our', 'His', 'Her', 'All', 'Any', 'But', 'For',
  'And', 'Are', 'Was', 'Not', 'Has', 'Can', 'May', 'New', 'Now',
  'Each', 'Both', 'Many', 'Much', 'Here',
  // Additional common words that appear capitalized at sentence starts
  'Something', 'Another', 'Every', 'First', 'Last', 'Next', 'Still',
  'Back', 'Even', 'Only', 'Good', 'Right', 'Long', 'High', 'Like',
  'Just', 'Make', 'Sure', 'Well', 'Need', 'Want', 'Know', 'Think',
  'Work', 'Help', 'Keep', 'Take', 'Give', 'Look', 'Find', 'Tell',
  'Try', 'Use', 'Get', 'Set', 'Run', 'Let', 'Put', 'Say', 'See',
  'Come', 'Go', 'Done', 'Made', 'Got', 'Had', 'Did', 'Does', 'Do',
  'Yes', 'No', 'So', 'If', 'Up', 'Down', 'Out', 'Off', 'On',
  'Same', 'Real', 'Full', 'Best', 'Hard', 'Part', 'Open', 'Close',
  'Old', 'Big', 'Small', 'End', 'Start', 'Top', 'Left', 'Less',
  'Already', 'Always', 'Never', 'Sometimes', 'Often', 'Usually',
  'Today', 'Tomorrow', 'Yesterday', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday', 'Sunday',
  'January', 'February', 'March', 'April', 'June', 'July',
  'August', 'September', 'October', 'November', 'December',
  'However', 'Therefore', 'Although', 'Because', 'Perhaps', 'Maybe',
  'Instead', 'Rather', 'Either', 'Neither', 'Whether', 'Though',
  'Please', 'Thanks', 'Sorry', 'Great', 'Important', 'Possible',
]);

/** Common acronyms that are NOT entities. */
const COMMON_ACRONYMS = new Set([
  'URL', 'API', 'CSS', 'HTML', 'JSON', 'HTTP', 'HTTPS', 'README',
  'TODO', 'FIXME', 'NOTE', 'AWS', 'GCP', 'IBM',
  'PDT', 'CDT', 'EST', 'CST', 'PST', 'UTC', 'GMT',
  'USD', 'EUR', 'GBP', 'JPY', 'CAD',
  'RGB', 'HSL', 'SVG', 'PNG', 'JPG', 'JPEG', 'GIF', 'PDF', 'CSV',
  'CLI', 'GUI', 'CPU', 'GPU', 'RAM', 'SSD', 'USB', 'HDD',
  'DOM', 'SQL', 'XML', 'YAML', 'TOML',
  'NPM', 'NPX', 'NVM', 'SSH', 'FTP', 'DNS', 'TCP', 'UDP', 'TLS',
  'SSL', 'VPN', 'LAN', 'WAN', 'MAC', 'IDE', 'CMS', 'ORM',
  'REST', 'CRUD', 'CORS', 'WASM', 'EOL', 'EOF',
  'ISO', 'FAQ', 'ETA', 'TBD', 'WIP', 'ASAP', 'FYI',
  'LLM', 'NLP', 'GPT', 'AGI', 'ASI', 'RLHF',
  'MPL', 'MIT', 'BSD', 'GPL',
]);

// Regex for multi-word capitalized entities: "Eastland Arcadia", "Foundation for Innovation"
// Matches sequences starting and ending with a capitalized word, with optional
// lowercase connector words (for, of, the, in, at, a, an) in between.
// Deliberately excludes 'and' so "Eastland Arcadia and Foundation for Innovation"
// doesn't collapse into a single entity.
const MULTI_WORD_RE = /\b[A-Z][a-z]+(?:(?:\s+(?:for|of|the|in|at|a|an))?\s+[A-Z][a-z]+)+\b/g;

// Regex for single-word all-caps acronyms, 3+ chars: "DFC", "SEZ"
const ACRONYM_RE = /\b[A-Z][A-Z0-9]{2,}\b/g;

// ── constants ──────────────────────────────────────────────────────────────

const MAX_CANDIDATES = 1000;
const MAX_FLUSHED = 2000;
const STALE_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours in ms

// ── EntityDiscoveryManager ─────────────────────────────────────────────────

/**
 * EntityDiscoveryManager tracks potential new entities discovered in conversation.
 * 
 * Entities are qualified based on:
 * - (a) turnCount >= 3 AND sessionsSeenIn.size >= 2 AND source includes conversation
 * - OR (b) Is an all-caps acronym (3+ chars) AND source includes conversation
 */
export class EntityDiscoveryManager {
  private candidates: Map<string, DiscoveredEntity> = new Map();
  private flushedQualifiedNames: Set<string> = new Set();
  private stagingPath: string;

  constructor(config: DiscoveryConfig) {
    this.stagingPath = config.stagingPath;
  }

  /**
   * Evict stale candidates: older than 24 hours AND with turnCount < 2.
   */
  private evictStale(): void {
    const now = Date.now();
    for (const [name, entity] of this.candidates) {
      const age = now - new Date(entity.firstSeen).getTime();
      if (age > STALE_AGE_MS && entity.turnCount < 2) {
        this.candidates.delete(name);
      }
    }
  }

  /**
   * Evict oldest candidates when MAX_CANDIDATES exceeded.
   */
  private evictOldestIfNeeded(): void {
    if (this.candidates.size <= MAX_CANDIDATES) return;

    // Sort by firstSeen timestamp (oldest first)
    const sorted = Array.from(this.candidates.entries()).sort(
      (a, b) => new Date(a[1].firstSeen).getTime() - new Date(b[1].firstSeen).getTime(),
    );

    // Remove oldest until we're under the limit
    const toRemove = this.candidates.size - MAX_CANDIDATES;
    for (let i = 0; i < toRemove; i++) {
      this.candidates.delete(sorted[i][0]);
    }
  }

  /**
   * Enforce MAX_FLUSHED cap on flushedQualifiedNames set.
   */
  private evictFlushedIfNeeded(): void {
    if (this.flushedQualifiedNames.size <= MAX_FLUSHED) return;
    // All qualified names have already been flushed to disk, so safe to clear
    this.flushedQualifiedNames.clear();
  }

  /**
   * Scan a turn's text for potential new entities not in the current index.
   * Returns newly discovered entity names (first time seen this scan).
   */
  scanForNewEntities(params: {
    text: string;
    sessionId: string;
    knownEntities: Set<string>;
    isToolOutput: boolean;
  }): string[] {
    const { text, sessionId, knownEntities, isToolOutput } = params;
    const source: 'conversation' | 'tool_output' = isToolOutput ? 'tool_output' : 'conversation';

    const rawMatches = new Set<string>();

    // Multi-word capitalized proper nouns
    const multiWordMatches = text.matchAll(MULTI_WORD_RE);
    for (const m of multiWordMatches) {
      rawMatches.add(m[0]);
    }

    // Single-word all-caps acronyms
    const acronymMatches = text.matchAll(ACRONYM_RE);
    for (const m of acronymMatches) {
      rawMatches.add(m[0]);
    }

    const newlyDiscovered: string[] = [];

    for (const name of rawMatches) {
      // Skip common English words (covers single-word checks)
      if (COMMON_WORDS.has(name)) continue;

      // Skip common technical/non-entity acronyms
      if (COMMON_ACRONYMS.has(name)) continue;

      // Skip if already in the known entity index
      if (knownEntities.has(name)) continue;

      const existing = this.candidates.get(name);

      if (!existing) {
        // First time we've seen this entity
        const entity: DiscoveredEntity = {
          name,
          firstSeenSession: sessionId,
          sessionsSeenIn: new Set([sessionId]),
          turnCount: 1,
          source,
          firstSeen: new Date().toISOString(),
        };
        this.candidates.set(name, entity);
        newlyDiscovered.push(name);
        // Enforce MAX_CANDIDATES cap after adding
        this.evictOldestIfNeeded();
      } else {
        // Update existing candidate
        existing.turnCount += 1;
        existing.sessionsSeenIn.add(sessionId);
        // Upgrade source: once seen in conversation, always 'conversation'
        if (!isToolOutput) {
          existing.source = 'conversation';
        }
      }
    }

    // Evict stale candidates at end of scan
    this.evictStale();

    return newlyDiscovered;
  }

  /**
   * Check if a candidate entity passes the quality filter for index inclusion.
   *
   * Qualifies if:
   *   (a) turnCount >= 3 AND sessionsSeenIn.size >= 2, AND source includes conversation
   *   OR
   *   (b) Is an all-caps acronym (3+ chars) AND source includes conversation
   */
  isQualified(entityName: string): boolean {
    const entity = this.candidates.get(entityName);
    if (!entity) return false;

    // Tool-output-only entities never qualify
    if (entity.source === 'tool_output') return false;

    // Strong pattern: all-caps acronym 3+ chars
    if (/^[A-Z][A-Z0-9]{2,}$/.test(entityName)) {
      return true;
    }

    // Standard filter: 3+ turns across 2+ sessions
    return entity.turnCount >= 3 && entity.sessionsSeenIn.size >= 2;
  }

  /**
   * Get all qualified entities ready for index inclusion.
   */
  getQualifiedEntities(): DiscoveredEntity[] {
    const result: DiscoveredEntity[] = [];
    for (const [name] of this.candidates) {
      if (this.isQualified(name)) {
        result.push(this.candidates.get(name)!);
      }
    }
    return result;
  }

  /**
   * Flush qualified entities to the staging JSONL file. Creates dir if needed.
   */
  flushToStaging(): void {
    const qualified = this.getQualifiedEntities().filter(
      (entity) => !this.flushedQualifiedNames.has(entity.name),
    );
    if (qualified.length === 0) return;

    const dir = path.dirname(this.stagingPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const lines = qualified.map((e) => {
      const serializable: DiscoveredEntityJSON = {
        name: e.name,
        firstSeenSession: e.firstSeenSession,
        sessionsSeenIn: Array.from(e.sessionsSeenIn),
        turnCount: e.turnCount,
        source: e.source,
        firstSeen: e.firstSeen,
      };
      return JSON.stringify(serializable);
    });

    fs.appendFileSync(this.stagingPath, lines.join('\n') + '\n', 'utf-8');
    for (const entity of qualified) {
      this.flushedQualifiedNames.add(entity.name);
    }
    // Enforce MAX_FLUSHED cap after adding
    this.evictFlushedIfNeeded();
  }

  /** Clear all candidates */
  clear(): void {
    this.candidates.clear();
    this.flushedQualifiedNames.clear();
  }

  /** Get candidate count */
  get size(): number {
    return this.candidates.size;
  }
}
