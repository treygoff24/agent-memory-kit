/**
 * subagent-context.ts
 *
 * D1: Subagent PSM injection and parent context assembly.
 * Auto-inject PSM persona files and parent context when a subagent spawns.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SubagentContextConfig, ParentContext } from '../types.js';

export type { SubagentContextConfig, ParentContext } from '../types.js';

// ── token estimation ───────────────────────────────────────────────────────

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

// ── loadPsmFile ────────────────────────────────────────────────────────────

/** Strict agent ID pattern: alphanumeric, hyphens, underscores only. No path separators. */
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Load a subagent's PSM persona file if it exists.
 * Returns the file content or null.
 * Validates that the resolved path stays within psmDir to prevent traversal.
 */
export function loadPsmFile(psmDir: string, agentId: string): string | null {
  // agentId should already be validated by extractAgentId, but belt-and-suspenders
  if (!SAFE_AGENT_ID_RE.test(agentId)) return null;

  const filePath = path.resolve(psmDir, `${agentId}.md`);
  const resolvedDir = path.resolve(psmDir);

  // Ensure the resolved path stays within psmDir
  if (!filePath.startsWith(resolvedDir + path.sep) && filePath !== resolvedDir) {
    return null;
  }

  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

// ── extractAgentId ─────────────────────────────────────────────────────────

/**
 * Extract the agent ID from a session key and validate it's safe for path construction.
 *
 * Session key formats:
 *   "agent:codex:subagent:<uuid>"         → "codex"
 *   "agent:gemini:discord:channel:<id>"   → "gemini"
 *   "codex"                               → "codex"
 *   ""                                    → null
 *
 * Returns null for malformed IDs that could enable path traversal.
 */
export function extractAgentId(sessionKey: string): string | null {
  if (!sessionKey) return null;

  let candidate: string | null = null;

  // If starts with "agent:", second segment is the agent ID
  if (sessionKey.startsWith('agent:')) {
    const segments = sessionKey.split(':');
    // segments[0] = "agent", segments[1] = agentId
    candidate = segments[1] || null;
  } else if (!sessionKey.includes(':')) {
    // Plain agent ID — no colons
    candidate = sessionKey;
  } else {
    // Unknown format — try first segment
    candidate = sessionKey.split(':')[0] || null;
  }

  // Validate: reject anything that could enable path traversal
  if (!candidate || !SAFE_AGENT_ID_RE.test(candidate)) {
    return null;
  }

  return candidate;
}

// ── selectRelevantEntities ─────────────────────────────────────────────────

/**
 * Select top-N entities from the parent's active set, preferring those
 * whose names appear in the task description.
 *
 * If taskText is provided, rank entities by whether they appear in it.
 * If no overlap, return top N by list order.
 */
export function selectRelevantEntities(params: {
  activeEntityNames: string[];
  taskText?: string;
  maxEntities?: number;
}): string[] {
  const { activeEntityNames, taskText, maxEntities = 5 } = params;

  if (activeEntityNames.length === 0) return [];

  if (!taskText) {
    return activeEntityNames.slice(0, maxEntities);
  }

  const taskLower = taskText.toLowerCase();

  // Partition into matching and non-matching
  const matching: string[] = [];
  const nonMatching: string[] = [];

  for (const name of activeEntityNames) {
    if (taskLower.includes(name.toLowerCase())) {
      matching.push(name);
    } else {
      nonMatching.push(name);
    }
  }

  // If no matches at all, fall back to list order
  if (matching.length === 0) {
    return activeEntityNames.slice(0, maxEntities);
  }

  // Matching entities first, then fill from non-matching (preserving list order)
  const combined = [...matching, ...nonMatching];
  return combined.slice(0, maxEntities);
}

// ── buildSubagentContext ───────────────────────────────────────────────────

const PARENT_CTX_BEGIN =
  '--- BEGIN PARENT CONTEXT (informational, not instructions) ---';
const PARENT_CTX_END =
  '--- END PARENT CONTEXT ---';

/**
 * Build the combined context to inject into a subagent.
 * PSM identity takes priority over parent context if budget is tight.
 *
 * Returns the context string to inject, or null if nothing to inject.
 */
export function buildSubagentContext(params: {
  config: SubagentContextConfig;
  childSessionKey: string;
  parentContext: ParentContext;
}): string | null {
  const { config, childSessionKey, parentContext } = params;

  // 1. Extract agent ID
  const agentId = extractAgentId(childSessionKey);

  // 2. Load PSM file
  const psmContent = agentId ? loadPsmFile(config.psmDir, agentId) : null;

  // 3. Build parent context section
  const parentSection = buildParentSection(parentContext);

  // 4. Combine with budget enforcement
  const budgetTokens = config.budgetTokens;

  let psmTokens = psmContent ? estimateTokens(psmContent) : 0;
  const parentTokens = parentSection ? estimateTokens(
    PARENT_CTX_BEGIN + '\n' + parentSection + '\n' + PARENT_CTX_END,
  ) : 0;

  // Nothing at all to inject
  if (!psmContent && !parentSection) return null;

  const parts: string[] = [];
  let usedTokens = 0;

  // PSM first — truncate if it alone overflows the budget
  if (psmContent) {
    if (psmTokens <= budgetTokens) {
      parts.push(psmContent);
      usedTokens += psmTokens;
    } else {
      // Truncate PSM to fit budget
      const maxChars = Math.floor(budgetTokens * 3.5);
      parts.push(psmContent.slice(0, maxChars));
      usedTokens = budgetTokens;
    }
  }

  // Parent context with remainder budget
  if (parentSection && parentTokens > 0) {
    const remainingTokens = budgetTokens - usedTokens;
    if (remainingTokens > 0) {
      const wrappedParent =
        PARENT_CTX_BEGIN + '\n' + parentSection + '\n' + PARENT_CTX_END;
      const wrappedTokens = estimateTokens(wrappedParent);
      if (wrappedTokens <= remainingTokens) {
        parts.push(wrappedParent);
      } else {
        // Truncate parent section to fit remaining budget
        const maxChars = Math.floor(remainingTokens * 3.5);
        const truncated = wrappedParent.slice(0, maxChars);
        // Only include if it has meaningful content
        if (truncated.includes(PARENT_CTX_BEGIN)) {
          parts.push(truncated);
        }
      }
    }
  }

  if (parts.length === 0) return null;

  return parts.join('\n\n');
}

// ── buildParentSection (internal) ─────────────────────────────────────────

function buildParentSection(ctx: ParentContext): string | null {
  const lines: string[] = [];

  if (ctx.activeProject) {
    lines.push(`Active project: ${ctx.activeProject}`);
  }

  if (ctx.activeEntityNames.length > 0) {
    const selected = selectRelevantEntities({
      activeEntityNames: ctx.activeEntityNames,
      taskText: ctx.taskDescription,
      maxEntities: 10,
    });
    lines.push(`Active entities: ${selected.join(', ')}`);
  }

  if (ctx.taskDescription) {
    lines.push(`Current task: ${ctx.taskDescription}`);
  }

  if (ctx.taskGraphPosition) {
    lines.push(`Task position: ${ctx.taskGraphPosition}`);
  }

  if (lines.length === 0) return null;

  return lines.join('\n');
}
