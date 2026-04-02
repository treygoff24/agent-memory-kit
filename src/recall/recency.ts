/**
 * recency.ts
 *
 * Tier 3: Inject recent episodic context across today + previous 2 days,
 * with strict decay caps per day.
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import type { RecallResult, RecencyConfig } from '../types.js';

export type { RecallResult, RecencyConfig } from '../types.js';

// ── types ──────────────────────────────────────────────────────────────────

type DaySpec = {
  offset: number;
  label: string;
  maxTokens: number;
  includeHandoff: boolean;
  includeFallbackEvent?: boolean;
};

type CachedDaySummary = {
  dateStr: string;
  mtimeMs: number | null;
  summary: string | null;
};

// ── constants ──────────────────────────────────────────────────────────────

const DEFAULT_RECENCY_TOKEN_BUDGET = 255;
const CHARS_PER_ESTIMATED_TOKEN = 3.5;
const FALLBACK_MEANINGFUL_LINES = 15;

const DAY_SPECS: DaySpec[] = [
  { offset: 0, label: 'Today', maxTokens: 150, includeHandoff: true },
  {
    offset: 1,
    label: 'Yesterday',
    maxTokens: 70,
    includeHandoff: true,
    includeFallbackEvent: true,
  },
  { offset: 2, label: '2d ago', maxTokens: 35, includeHandoff: false },
];

// ── private helpers ────────────────────────────────────────────────────────

function estimateTokens(text: string, charsPerToken: number = CHARS_PER_ESTIMATED_TOKEN): number {
  return Math.ceil(text.length / charsPerToken);
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function clampTextToTokenBudget(
  text: string,
  tokenBudget: number,
  charsPerToken: number = CHARS_PER_ESTIMATED_TOKEN,
): RecallResult | null {
  if (tokenBudget <= 0) {
    return null;
  }

  const estimatedTokens = estimateTokens(text, charsPerToken);
  if (estimatedTokens <= tokenBudget) {
    return { text, estimatedTokens };
  }

  const maxChars = Math.max(
    1,
    Math.floor(tokenBudget * charsPerToken) - 3,
  );
  const truncatedText = `${text.slice(0, maxChars)}...`;
  return {
    text: truncatedText,
    estimatedTokens: estimateTokens(truncatedText, charsPerToken),
  };
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripFrontmatter(content: string): string {
  const lines = content.split('\n');
  let startIdx = 0;
  if (lines[0] === '---') {
    const endIdx = lines.indexOf('---', 1);
    if (endIdx !== -1) startIdx = endIdx + 1;
  }
  return lines.slice(startIdx).join('\n').trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractSection(content: string, heading: string): string | null {
  const lines = content.split('\n');
  const headingRegex = new RegExp(
    `^##\\s*${escapeRegex(heading)}\\s*$`,
    'i',
  );

  let sectionStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headingRegex.test(lines[i].trim())) {
      sectionStart = i + 1;
      break;
    }
  }

  if (sectionStart === -1) {
    return null;
  }

  let sectionEnd = lines.length;
  for (let i = sectionStart; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^##\s+/.test(trimmed) || /^#\s+/.test(trimmed)) {
      sectionEnd = i;
      break;
    }
  }

  const sectionText = lines.slice(sectionStart, sectionEnd).join('\n').trim();
  return sectionText || null;
}

function extractLastSection(content: string, heading: string): string | null {
  const lines = content.split('\n');
  const headingRegex = new RegExp(
    `^##\\s*${escapeRegex(heading)}\\s*$`,
    'i',
  );

  const starts: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (headingRegex.test(lines[i].trim())) {
      starts.push(i + 1);
    }
  }

  if (starts.length === 0) {
    return null;
  }

  const sectionStart = starts[starts.length - 1] as number;
  let sectionEnd = lines.length;
  for (let i = sectionStart; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^##\s+/.test(trimmed) || /^#\s+/.test(trimmed)) {
      sectionEnd = i;
      break;
    }
  }

  const sectionText = lines
    .slice(sectionStart, sectionEnd)
    .join('\n')
    .trim();
  return sectionText || null;
}

function extractFirstSentence(text: string): string | null {
  const normalized = normalizeWhitespace(text);
  if (!normalized) {
    return null;
  }

  const sentenceMatch = normalized.match(/^(.+?[.!?](?=\s|$))/);
  if (sentenceMatch?.[1]) {
    return sentenceMatch[1].trim();
  }

  return normalized;
}

function extractFirstBulletOrParagraph(text: string): string | null {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const bulletMatch =
      line.match(/^[-*]\s+(.+)$/) ?? line.match(/^\d+[.)]\s+(.+)$/);
    if (bulletMatch?.[1]) {
      return (
        extractFirstSentence(bulletMatch[1]) ??
        normalizeWhitespace(bulletMatch[1])
      );
    }
  }

  if (lines.length > 0) {
    return extractFirstSentence(lines[0]) ?? normalizeWhitespace(lines[0]);
  }

  return null;
}

function fallbackExcerpt(
  content: string,
  maxMeaningfulLines: number,
): string | null {
  const meaningfulLines = content
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, maxMeaningfulLines);

  if (meaningfulLines.length === 0) {
    return null;
  }

  return normalizeWhitespace(meaningfulLines.join(' '));
}

function buildDaySummary(content: string, daySpec: DaySpec): string | null {
  const body = stripFrontmatter(content);
  const tldrSection = extractSection(body, 'TL;DR');
  const baseSummary = tldrSection
    ? normalizeWhitespace(tldrSection)
    : fallbackExcerpt(body, FALLBACK_MEANINGFUL_LINES);

  if (!baseSummary) {
    return null;
  }

  let summary = baseSummary;

  if (daySpec.includeHandoff) {
    const handoff = extractLastSection(body, 'Session Handoff');

    if (handoff) {
      if (daySpec.offset === 0) {
        summary = `${summary} **Last handoff:** ${normalizeWhitespace(handoff)}`;
      } else {
        const continuity = extractFirstSentence(handoff);
        if (continuity) {
          summary = `${summary} **Continuity:** ${continuity}`;
        }
      }
    } else if (daySpec.includeFallbackEvent) {
      const keyEvents = extractSection(body, 'Key Events');
      const continuityFromEvents = keyEvents
        ? extractFirstBulletOrParagraph(keyEvents)
        : null;
      if (continuityFromEvents) {
        summary = `${summary} **Continuity:** ${continuityFromEvents}`;
      }
    }
  }

  return summary;
}

function resolveBudget(tokenBudget?: number): number {
  const resolved = tokenBudget ?? DEFAULT_RECENCY_TOKEN_BUDGET;
  if (!Number.isFinite(resolved)) {
    return DEFAULT_RECENCY_TOKEN_BUDGET;
  }
  return Math.max(0, Math.floor(resolved));
}

function getDateForOffset(now: Date, offset: number): Date {
  const date = new Date(now);
  date.setDate(now.getDate() - offset);
  return date;
}

// ── cache ──────────────────────────────────────────────────────────────────

/**
 * RecencyContextCache manages in-memory caching of recent episodic summaries.
 * 
 * Usage:
 *   const cache = new RecencyContextCache('/path/to/workspace', { tokenBudget: 300 });
 *   await cache.refresh(); // Load summaries from disk
 *   const context = cache.getContext(); // Get cached context
 */
export class RecencyContextCache {
  private workspaceDir: string;
  private config: Required<RecencyConfig>;
  private cache: Map<number, CachedDaySummary> = new Map();
  private refreshPromise: Promise<void> | null = null;

  constructor(workspaceDir: string, config: RecencyConfig = {}) {
    this.workspaceDir = workspaceDir;
    this.config = {
      tokenBudget: config.tokenBudget ?? DEFAULT_RECENCY_TOKEN_BUDGET,
      charsPerToken: config.charsPerToken ?? CHARS_PER_ESTIMATED_TOKEN,
    };
  }

  getContext(options: {
    now?: Date;
    tokenBudget?: number;
  } = {}): RecallResult | null {
    const now = options.now ?? new Date();
    const tokenBudget = resolveBudget(options.tokenBudget ?? this.config.tokenBudget);

    if (tokenBudget <= 0) {
      return null;
    }

    const dayLines: string[] = [];
    let remainingBudget = tokenBudget;

    for (const daySpec of DAY_SPECS) {
      if (remainingBudget <= 0) {
        break;
      }

      const dateStr = formatLocalDate(getDateForOffset(now, daySpec.offset));
      const cached = this.cache.get(daySpec.offset);
      if (!cached || cached.dateStr !== dateStr || !cached.summary) {
        continue;
      }

      const line = `**${daySpec.label} (${dateStr}):** ${cached.summary}`;
      const perDayBudget = Math.min(daySpec.maxTokens, remainingBudget);
      const clampedDay = clampTextToTokenBudget(line, perDayBudget, this.config.charsPerToken);

      if (!clampedDay) {
        continue;
      }

      dayLines.push(clampedDay.text);
      remainingBudget -= clampedDay.estimatedTokens;
    }

    if (dayLines.length === 0) {
      return null;
    }

    const combined = dayLines.join('\n');
    return clampTextToTokenBudget(combined, tokenBudget, this.config.charsPerToken);
  }

  async refresh(options: { now?: Date } = {}): Promise<void> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    let promise: Promise<void>;
    promise = this.refreshInternal(options).finally(() => {
      if (this.refreshPromise === promise) {
        this.refreshPromise = null;
      }
    });
    this.refreshPromise = promise;
    return promise;
  }

  private async refreshInternal(options: { now?: Date } = {}): Promise<void> {
    const now = options.now ?? new Date();

    for (const daySpec of DAY_SPECS) {
      const dateStr = formatLocalDate(getDateForOffset(now, daySpec.offset));
      const episodicPath = path.join(
        this.workspaceDir,
        'memory',
        'episodic',
        `${dateStr}.md`,
      );

      let stat: Awaited<ReturnType<typeof fsp.stat>> | null = null;
      try {
        stat = await fsp.stat(episodicPath);
      } catch {
        this.cache.set(daySpec.offset, {
          dateStr,
          mtimeMs: null,
          summary: null,
        });
        continue;
      }

      const cached = this.cache.get(daySpec.offset);
      if (
        cached &&
        cached.dateStr === dateStr &&
        cached.mtimeMs === stat.mtimeMs
      ) {
        continue;
      }

      try {
        const content = await fsp.readFile(episodicPath, 'utf8');
        const summary = buildDaySummary(content, daySpec);
        this.cache.set(daySpec.offset, {
          dateStr,
          mtimeMs: stat.mtimeMs,
          summary,
        });
      } catch {
        this.cache.set(daySpec.offset, {
          dateStr,
          mtimeMs: stat.mtimeMs,
          summary: null,
        });
      }
    }
  }
}

// ── public API ─────────────────────────────────────────────────────────────

/**
 * Tier 3: Inject recent episodic context across today + previous 2 days,
 * with strict decay caps per day.
 *
 * This helper performs a one-shot async refresh and is appropriate outside the
 * request-critical path. The engine hot path should use RecencyContextCache.
 */
export async function getRecencyContext(
  workspaceDir: string,
  options: {
    now?: Date;
    tokenBudget?: number;
  } = {},
): Promise<RecallResult | null> {
  const cache = new RecencyContextCache(workspaceDir, { tokenBudget: options.tokenBudget });
  await cache.refresh({ now: options.now });
  return cache.getContext(options);
}
