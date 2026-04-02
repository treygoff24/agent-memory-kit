/**
 * build-index.ts
 *
 * Entity index builder - scans markdown files with YAML frontmatter
 * and builds a searchable entity index.
 * 
 * This module provides the core logic; consumers can use the script
 * in scripts/build-index.ts for CLI usage.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { EntityIndex } from '../types.js';

export type { EntityIndex } from '../types.js';

// ── YAML Frontmatter Parser (zero-dependency) ───────────────────────────────

/**
 * Simple YAML parser for frontmatter.
 * Handles basic key-value pairs, arrays, and multi-line strings.
 * This is a minimal implementation - for complex YAML, consumers can
 * inject their own parser via parseFrontmatter option.
 */
function parseYamlSimple(yamlStr: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlStr.split('\n');
  let currentKey: string | null = null;
  let currentArray: string[] | null = null;
  let inMultiline = false;
  let multilineValue: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    // Check for array items
    const arrayMatch = line.match(/^\s*[-]\s+(.+)$/);
    if (arrayMatch && currentArray !== null) {
      currentArray.push(arrayMatch[1].trim());
      continue;
    }

    // Check for key-value pairs
    const kvMatch = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
    if (kvMatch) {
      // Flush previous multiline if any
      if (inMultiline && currentKey) {
        result[currentKey] = multilineValue.join('\n').trim();
        inMultiline = false;
        multilineValue = [];
      }

      const key = kvMatch[1];
      let value = kvMatch[2].trim();

      // Handle quoted strings
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }

      // Check if this starts an array (empty value or explicit [])
      if (value === '' || value === '[]') {
        currentKey = key;
        currentArray = [];
        result[key] = currentArray;
      } else if (value === '|' || value === '>') {
        // Multiline string
        currentKey = key;
        inMultiline = true;
        multilineValue = [];
      } else {
        currentKey = key;
        currentArray = null;
        result[key] = value;
      }
      continue;
    }

    // Multiline content
    if (inMultiline && currentKey) {
      multilineValue.push(line);
    }
  }

  // Flush final multiline if any
  if (inMultiline && currentKey) {
    result[currentKey] = multilineValue.join('\n').trim();
  }

  return result;
}

/**
 * Parse YAML frontmatter from markdown content.
 * Returns null if no valid frontmatter is found.
 */
export function parseFrontmatter(
  content: string, 
  parseYaml: (yaml: string) => Record<string, unknown> = parseYamlSimple
): Record<string, unknown> | null {
  if (!content.startsWith('---')) return null;
  const endIdx = content.indexOf('\n---', 3);
  if (endIdx === -1) return null;
  try {
    return parseYaml(content.slice(4, endIdx));
  } catch {
    return null;
  }
}

// ── Index Builder ───────────────────────────────────────────────────────────

export interface BuildIndexOptions {
  /** Custom YAML parser (defaults to built-in simple parser) */
  parseYaml?: (yaml: string) => Record<string, unknown>;
  /** Additional directories to scan */
  additionalDirs?: string[];
  /** Additional files to include */
  additionalFiles?: string[];
}

/**
 * Build an entity index from a workspace directory.
 * 
 * Scans memory/ subdirectory and MEMORY.md for files with YAML frontmatter,
 * extracting entities, tags, summaries, priorities, and related files.
 */
export async function buildEntityIndex(
  workspaceDir: string, 
  options: BuildIndexOptions = {}
): Promise<EntityIndex> {
  const { parseYaml = parseYamlSimple, additionalDirs = [], additionalFiles = [] } = options;
  
  const memoryDir = path.join(workspaceDir, 'memory');
  const memoryMdPath = path.join(workspaceDir, 'MEMORY.md');
  
  const index: EntityIndex = {
    entities: {},
    entityDisplayNames: {},
    tags: {},
    summaries: {},
    priorities: {},
    related: {},
    buildTime: new Date().toISOString(),
    fileCount: 0,
  };

  const files: string[] = [];
  
  function walk(dir: string) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md')) files.push(full);
    }
  }
  
  walk(memoryDir);
  for (const dir of additionalDirs) {
    walk(dir);
  }
  
  if (fs.existsSync(memoryMdPath)) files.push(memoryMdPath);
  for (const file of additionalFiles) {
    if (fs.existsSync(file)) files.push(file);
  }

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const fm = parseFrontmatter(content, parseYaml);
    if (!fm) continue;
    const relPath = path.relative(workspaceDir, filePath);
    index.fileCount++;

    const entities = Array.isArray(fm.entities) ? (fm.entities as string[]) : [];
    for (const entity of entities) {
      const key = entity.toLowerCase();
      if (!index.entities[key]) index.entities[key] = [];
      if (!index.entities[key].includes(relPath)) index.entities[key].push(relPath);
      if (!index.entityDisplayNames[key]) index.entityDisplayNames[key] = entity;
    }

    const tags = Array.isArray(fm.tags) ? (fm.tags as string[]) : [];
    for (const tag of tags) {
      if (!index.tags[tag]) index.tags[tag] = [];
      if (!index.tags[tag].includes(relPath)) index.tags[tag].push(relPath);
    }

    if (typeof fm.summary === 'string') index.summaries[relPath] = fm.summary;
    if (typeof fm.priority === 'string') index.priorities[relPath] = fm.priority;
    const related = Array.isArray(fm.related) ? (fm.related as string[]) : [];
    if (related.length > 0) index.related[relPath] = related;
  }
  
  return index;
}

/**
 * Write the entity index to a JSON file atomically.
 */
export function writeEntityIndex(indexPath: string, index: EntityIndex): void {
  const tmpPath = indexPath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(index, null, 2));
  fs.renameSync(tmpPath, indexPath);
}
