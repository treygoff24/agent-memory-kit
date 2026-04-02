/**
 * subagent-writeback.ts
 *
 * D2: Staged learning writeback when subagents complete.
 * Validates and commits PSM updates from staging area to the live PSM file.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { WritebackConfig, WritebackResult } from '../types.js';

export type { WritebackConfig, WritebackResult } from '../types.js';

// ── hasStagedWrite ─────────────────────────────────────────────────────────

/** Strict ID pattern: alphanumeric, hyphens, underscores only. */
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Validate and resolve a staging/PSM path, ensuring it stays within the base directory.
 * Returns null if the path escapes the base directory or IDs are malformed.
 */
function safePath(baseDir: string, filename: string): string | null {
  const resolved = path.resolve(baseDir, filename);
  const resolvedBase = path.resolve(baseDir);
  if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
    return null;
  }
  return resolved;
}

/**
 * Validate that agentId and sessionId are safe for path construction.
 */
function validateIds(agentId: string, sessionId: string): boolean {
  return SAFE_ID_RE.test(agentId) && /^[A-Za-z0-9_:.-]+$/.test(sessionId);
}

/**
 * Check if a subagent wrote to its PSM staging area during the session.
 * Staging file: <stagingDir>/<agentId>-<sessionId>.md
 */
export function hasStagedWrite(
  stagingDir: string,
  agentId: string,
  sessionId: string,
): boolean {
  if (!validateIds(agentId, sessionId)) return false;
  const stagingPath = safePath(stagingDir, `${agentId}-${sessionId}.md`);
  if (!stagingPath) return false;
  try {
    return fs.existsSync(stagingPath);
  } catch {
    return false;
  }
}

// ── validateStagedWrite ────────────────────────────────────────────────────

/**
 * Validate a staged write before committing to the PSM file.
 *
 * Checks:
 * 1. YAML frontmatter delimiters exist (--- at start, --- somewhere after)
 * 2. File size delta is within maxDeltaBytes
 * 3. No injection patterns (system:, assistant:, user: role markers, <<< boundaries)
 */
export function validateStagedWrite(params: {
  stagingPath: string;
  currentPsmPath: string;
  maxDeltaBytes: number;
}): { valid: boolean; reason?: string } {
  const { stagingPath, currentPsmPath, maxDeltaBytes } = params;

  // Read the staged file
  let stagedContent: string;
  try {
    stagedContent = fs.readFileSync(stagingPath, 'utf8');
  } catch {
    return { valid: false, reason: 'staged file could not be read' };
  }

  // Check 1: YAML frontmatter — must start with --- and have a closing ---
  const hasFrontmatter = checkFrontmatter(stagedContent);
  if (!hasFrontmatter) {
    return {
      valid: false,
      reason: 'missing or invalid YAML frontmatter (--- delimiters required)',
    };
  }

  // Check 2: Size delta
  const stagedSize = Buffer.byteLength(stagedContent, 'utf8');
  let currentSize = 0;
  try {
    const currentContent = fs.readFileSync(currentPsmPath, 'utf8');
    currentSize = Buffer.byteLength(currentContent, 'utf8');
  } catch {
    // If no current PSM, treat current size as 0
    currentSize = 0;
  }
  const delta = Math.abs(stagedSize - currentSize);
  if (delta > maxDeltaBytes) {
    return {
      valid: false,
      reason: `size delta ${delta} bytes exceeds maxDeltaBytes ${maxDeltaBytes}`,
    };
  }

  // Check 3: Injection patterns
  const injectionReason = checkInjectionPatterns(stagedContent);
  if (injectionReason) {
    return { valid: false, reason: injectionReason };
  }

  return { valid: true };
}

// ── snapshotPsm ────────────────────────────────────────────────────────────

/**
 * Snapshot the current PSM file before committing a new write.
 * Copy to <snapshotDir>/<agentId>-<timestamp>.md.
 * Creates snapshotDir if needed.
 * Returns snapshot path, or null if PSM file doesn't exist.
 */
export function snapshotPsm(
  psmPath: string,
  snapshotDir: string,
): string | null {
  // Check PSM exists
  if (!fs.existsSync(psmPath)) return null;

  // Create snapshot dir if needed
  fs.mkdirSync(snapshotDir, { recursive: true });

  const baseName = path.basename(psmPath, '.md');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapFile = `${baseName}-${timestamp}.md`;
  const snapPath = path.join(snapshotDir, snapFile);

  fs.copyFileSync(psmPath, snapPath);
  return snapPath;
}

// ── commitStagedWrite ──────────────────────────────────────────────────────

/**
 * Commit a validated staged write to the PSM file.
 *
 * Flow:
 * 1. Check staged file exists
 * 2. Validate it
 * 3. If invalid, log rejection and return
 * 4. Snapshot current PSM
 * 5. Copy staged file over PSM file
 * 6. Return committed: true
 */
export function commitStagedWrite(params: {
  config: WritebackConfig;
  agentId: string;
  sessionId: string;
}): WritebackResult {
  const { config, agentId, sessionId } = params;

  if (!validateIds(agentId, sessionId)) {
    return { committed: false, reason: `invalid agent/session id` };
  }

  const stagingPath = safePath(config.stagingDir, `${agentId}-${sessionId}.md`);
  const psmPath = safePath(config.psmDir, `${agentId}.md`);

  if (!stagingPath || !psmPath) {
    return { committed: false, reason: 'path traversal blocked' };
  }

  // 1. Check staged file exists
  if (!fs.existsSync(stagingPath)) {
    return {
      committed: false,
      reason: `staged file not found: ${stagingPath}`,
    };
  }

  // 2. Validate
  const validation = validateStagedWrite({
    stagingPath,
    currentPsmPath: psmPath,
    maxDeltaBytes: config.maxDeltaBytes,
  });

  if (!validation.valid) {
    // 3. Log rejection
    logRejection({
      stagingDir: config.stagingDir,
      agentId,
      sessionId,
      reason: validation.reason ?? 'validation failed',
    });
    return {
      committed: false,
      reason: validation.reason,
      stagingPath,
    };
  }

  // 4. Snapshot current PSM (best-effort)
  snapshotPsm(psmPath, config.snapshotDir);

  // 5. Copy staged file over PSM file
  fs.mkdirSync(config.psmDir, { recursive: true });
  fs.copyFileSync(stagingPath, psmPath);

  return { committed: true, stagingPath };
}

// ── rejectStagedWrite ──────────────────────────────────────────────────────

/**
 * Reject a staged write without committing it.
 * The staging artifact is left in place as a quarantine record and the reason
 * is appended to rejected.jsonl for auditability.
 */
export function rejectStagedWrite(params: {
  config: WritebackConfig;
  agentId: string;
  sessionId: string;
  reason: string;
}): WritebackResult {
  const { config, agentId, sessionId, reason } = params;
  const stagingPath = path.join(config.stagingDir, `${agentId}-${sessionId}.md`);

  logRejection({
    stagingDir: config.stagingDir,
    agentId,
    sessionId,
    reason,
  });

  return {
    committed: false,
    reason,
    stagingPath: fs.existsSync(stagingPath) ? stagingPath : undefined,
  };
}

// ── logRejection ───────────────────────────────────────────────────────────

/**
 * Log a rejected write for audit purposes.
 * Appends a JSONL line to <stagingDir>/rejected.jsonl.
 */
export function logRejection(params: {
  stagingDir: string;
  agentId: string;
  sessionId: string;
  reason: string;
}): void {
  const { stagingDir, agentId, sessionId, reason } = params;

  const entry = {
    timestamp: new Date().toISOString(),
    agentId,
    sessionId,
    reason,
  };

  const rejectedPath = safePath(stagingDir, 'rejected.jsonl');
  if (!rejectedPath) return; // silently skip if path is unsafe
  const line = JSON.stringify(entry) + '\n';

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.appendFileSync(rejectedPath, line, 'utf8');
  } catch {
    // Best-effort logging; don't throw
  }
}

// ── internal helpers ───────────────────────────────────────────────────────

/**
 * Check that the file has valid YAML frontmatter structure.
 * Must start with --- (allowing optional BOM/whitespace) and have a closing ---.
 */
function checkFrontmatter(content: string): boolean {
  const lines = content.split('\n');
  // First non-empty line must be ---
  let firstContentLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.length > 0) {
      firstContentLine = i;
      break;
    }
  }
  if (firstContentLine === -1) return false;
  if (lines[firstContentLine].trim() !== '---') return false;

  // Must have a closing --- after the opening one
  for (let i = firstContentLine + 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return true;
  }
  return false;
}

/**
 * Check for prompt injection patterns.
 * Returns a reason string if found, or null if clean.
 *
 * Threat model: catches common prompt injection delimiters used by
 * major LLM providers and chat formatting conventions. Does NOT attempt
 * to catch Unicode homoglyph attacks (out of scope for text-based validation)
 * or base64-encoded payloads.
 */
function checkInjectionPatterns(content: string): string | null {
  // Normalize to NFKC to collapse common Unicode tricks (e.g., fullwidth chars)
  const normalized = content.normalize('NFKC');

  // Role markers: lines that start with "system:", "assistant:", "user:" (case-insensitive)
  const rolePattern = /^(system|assistant|user)\s*:/im;
  if (rolePattern.test(normalized)) {
    return 'injection pattern detected: role marker (system/assistant/user)';
  }

  // Injection boundary markers
  const boundaryPatterns = ['<<<', '>>>', '[INST]', '[/INST]', '<｜end▁of▁sentence｜>', '<|im_start|>', '<|im_end|>', '</s>'];
  for (const pattern of boundaryPatterns) {
    if (normalized.includes(pattern)) {
      return `injection pattern detected: boundary marker "${pattern}"`;
    }
  }

  // HTML comment injections
  if (/<!--\s*(system|assistant|user)\s*:/i.test(normalized)) {
    return 'injection pattern detected: HTML comment with role marker';
  }

  return null;
}
