#!/usr/bin/env tsx
/**
 * build-index.ts - CLI script for building entity indices
 * 
 * Usage:
 *   npx tsx scripts/build-index.ts [workspace-dir] [--output path]
 * 
 * If workspace-dir is not specified, uses current directory.
 * Output defaults to memory/entity-index.json in the workspace.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { buildEntityIndex, writeEntityIndex } from '../src/index/build-index.js';

interface CliOptions {
  workspaceDir: string;
  outputPath?: string;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    workspaceDir: process.cwd(),
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--output' || arg === '-o') {
      options.outputPath = args[++i];
    } else if (!arg.startsWith('-')) {
      options.workspaceDir = arg;
    }
    i++;
  }

  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  
  // Validate workspace exists
  if (!fs.existsSync(options.workspaceDir)) {
    console.error(`Error: Workspace directory does not exist: ${options.workspaceDir}`);
    process.exit(1);
  }

  // Build the index
  console.log(`Building entity index from: ${options.workspaceDir}`);
  const index = await buildEntityIndex(options.workspaceDir);

  // Determine output path
  const outputPath = options.outputPath ?? 
    path.join(options.workspaceDir, 'memory', 'entity-index.json');

  // Ensure output directory exists
  const outputDir = path.dirname(outputPath);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // Write the index
  writeEntityIndex(outputPath, index);

  console.log(`Built entity index: ${index.fileCount} files, ${Object.keys(index.entities).length} entities, ${Object.keys(index.tags).length} tags`);
  console.log(`Output: ${outputPath}`);
}

main().catch((err) => {
  console.error('Error building index:', err);
  process.exit(1);
});
