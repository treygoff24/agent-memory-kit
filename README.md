# agent-memory-kit

A memory system for AI agents that works the way agents actually need it to work. Not a database you query, not an extraction pipeline that burns tokens reconstructing facts from transcripts, but a simple mechanical system that surfaces what matters when it matters.

This thing has been running in production since January 2026 across more than 150 memory files. It was built from real usage, not theoretical requirements. The patterns here survived because they worked at 3am when the cron jobs collided and the context windows filled up and the agent needed to remember what the user said three sessions ago about the person they are about to email.

## The problem

Agents forget between turns. This is not news. What is news is how bad most solutions are.

Extraction pipelines like Mem0 and MemGPT run an LLM on every conversation to pull out "facts" and store them somewhere. This adds latency, burns tokens, and flattens nuance. A sentence like "Dana is cautious about political risk but interested in regulatory arbitrage" becomes "Dana: interested in regulatory arbitrage." The hedge, the qualification, the specific flavor of the relationship, all gone. The nuance was the whole point.

Knowledge graph systems like Zep build temporal graphs from conversations. Elegant in theory. In practice you end up running Neo4j to query a few hundred markdown files. A JSON index loads in microseconds. The graph database takes seconds to start. At the scale of a personal agent, the overhead is absurd.

Prompt engineering approaches ask the agent to remember things. This does not work. Agents are bad at predicting what will matter later. They archive things that turn out to be critical and hoard things that turn out to be noise.

The real issue underneath all these approaches is the same. They try to reconstruct memory from transcripts after the fact. But transcripts are lossy. The agent had full context when the conversation happened. That is when it should write things down.

## What this kit does instead

The agent writes structured notes during the conversation, when it has complete context. Every memory file gets YAML frontmatter with entities, tags, a summary, a priority level, and related files. A nightly process rebuilds a simple entity index from that frontmatter. At runtime, incoming messages get scanned for known entities using word boundary matching. Matches pull in the associated file summaries. Related files follow via the frontmatter links. If no entities match, the system falls back to whatever semantic search your framework already provides.

Memory quality comes from real time writing, not reconstruction. The agent writes things down as they happen because it knows what matters right now. Crons handle cleanup and maintenance. Content never comes from crons.

The kit has no external database dependencies. It reads markdown files with YAML frontmatter and builds an in memory index. It works with whatever embedding store your agent framework already uses. You can read the files with cat, edit them with vim, grep them, git them.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              RUNTIME REQUEST                                │
│                                                                             │
│  1. Incoming message text                                                   │
│  2. Scan for known entities via word boundary regex                         │
│  3. Pull matching file summaries from index                                 │
│  4. Follow related file links within budget                                 │
│  5. Merge with active entity weights (exponential decay)                    │
│  6. Scale budget dynamically based on context window pressure               │
│  7. Inject assembled context into system prompt                             │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                     HYBRID SEARCH (BM25 + Vector + Decay)                   │
│                                                                             │
│  Host provides vector similarity scores and BM25 keyword scores.            │
│  Kit merges with configurable weights (default 60% vector, 40% BM25).       │
│  Temporal decay: e^(-λ·age) with configurable half-life (default 60 days).  │
│  Evergreen knowledge files exempt from decay.                               │
│  MMR diversity re-ranking prevents near-duplicate results (λ=0.65).         │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                           ENTITY INDEX (JSON)                               │
│                                                                             │
│  Built nightly from frontmatter. Maps entity names to file paths,          │
│  stores display names for matching, tracks priorities and summaries.        │
│  Loads in microseconds, hot reloads every 60 seconds.                       │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                         MEMORY FILES (Markdown + YAML)                      │
│                                                                             │
│  memory/                                                                    │
│    episodic/      Daily session logs (today.md, yesterday.md, ...)         │
│    knowledge/     People, organizations, concepts                          │
│    projects/      Active work streams                                      │
│    agents/        PSM persona files for subagents                          │
│  MEMORY.md       Long term curated memory at workspace root                │
│                                                                             │
│  Each file has YAML frontmatter: entities, tags, summary, priority, related │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                            LEARNING FEEDBACK                                │
│                                                                             │
│  Entity discovery scans conversation for capitalized proper nouns and       │
│  acronyms. Promotes to index after 3+ mentions across 2+ sessions.          │
│  Relevance tracking scores which surfaced entities get referenced.          │
│  Nudge system prompts agent to write memory after 10 turns.                 │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Installation

```bash
npm install agent-memory-kit
```

You need Node.js 20 or later and TypeScript 5.0 or later. The kit has no runtime dependencies. It uses your agent framework's file system and vector store.

## Quick start

First, create a memory directory structure in your workspace.

```
memory/
  episodic/        # Daily session logs
  knowledge/       # People, places, concepts
  projects/        # Active work
  agents/          # Agent persona files (PSMs)
```

Add YAML frontmatter to your memory files. At minimum you need entities and a summary.

```yaml
---
entities:
  - Dana Chen
  - Specgate
tags:
  - project
  - outreach
summary: Initial outreach to Dana Chen at Specgate re SEZ Act advocacy
priority: high
related:
  - memory/projects/specgate-sez.md
---
```

Build the entity index.

```bash
npx tsx node_modules/agent-memory-kit/scripts/build-index.ts ./my-workspace
```

This scans your memory files and writes `memory/entity-index.json`. The index maps every entity to the files that mention it, stores display names for matching, and tracks priorities and summaries.

Wire up passive recall in your agent.

```typescript
import { EntityIndexLoader, lookupEntities } from 'agent-memory-kit/recall';

const loader = new EntityIndexLoader('./my-workspace/memory/entity-index.json');
loader.startWatcher(); // Hot reload every 60 seconds

// On each incoming message
const index = loader.getIndex();
if (!index) {
  // Index not loaded, fall back to semantic search
  return;
}
const matchers = loader.getMatchers();
const results = await lookupEntities({
  message: userMessage,
  index,
  matchers,
  maxResults: 8,
  tokenBudget: 400,
});

// Inject results into your system prompt
for (const result of results) {
  systemPrompt += result.text + '\n';
}
```

The `lookupEntities` function scans the message for known entities using word boundary regex matching. It returns file summaries ranked by priority (high beats normal beats low) and then by how many entities matched. Related files follow via the frontmatter links, up to two hops per matched file, all within the token budget.

Track which entities are active in the conversation using exponential decay weighting.

```typescript
import { ActiveEntitiesSet, selectEntities } from 'agent-memory-kit/recall';

const active = new ActiveEntitiesSet();

// When you detect entities in a turn
active.mention('Dana Chen', currentTurnNumber);

// Later, select which recalled entities to include based on weights
const selected = selectEntities({
  entityResults: results,
  activeWeights: new Map(active.getActive(currentTurnNumber).map(e => [e.entityId, e.weight])),
  budget: 300,
});
```

Active entities get weight 1.0 when mentioned. That weight decays by 0.9 per turn. An entity mentioned 5 turns ago has weight 0.59. One mentioned 10 turns ago has weight 0.35. The system evicts entities when their weight drops below 0.05 or when the hard cap of 200 tracked entities is exceeded.

Scale your entity budget dynamically as context windows fill.

```typescript
import { computeEntityBudget } from 'agent-memory-kit/recall';

const budget = computeEntityBudget({
  tokenBudget: 128000,           // Your model's context window
  currentTokenCount: 98000,      // Tokens used so far
  maxEntityBudget: 400,          // Max tokens for entity context
});
// At 76% usage: returns 400 (full budget)
// At 85% usage: returns ~200 (scaled down)
// At 90% usage: returns 100 (minimum 25% of max)
```

The budget scales linearly from full at 75% context usage down to 25% at 90% usage. This preserves space for the conversation itself when context gets tight.

Inject recent episodic context from daily files.

```typescript
import { RecencyContextCache, getRecencyContext } from 'agent-memory-kit/recall';

const cache = new RecencyContextCache('./my-workspace', { tokenBudget: 255 });
await cache.refresh();
const recencyContext = cache.getContext();

// Or one-shot async
const context = await getRecencyContext('./my-workspace');
```

The recency system reads today, yesterday, and 2 days ago with token budgets of 150, 70, and 35 respectively. It extracts TL;DR sections and session handoff notes, truncating each day to its budget.

Collect relevance feedback to improve recall over time.

```typescript
import { RelevanceFeedbackTracker } from 'agent-memory-kit/learning';

const feedback = new RelevanceFeedbackTracker({ logPath: './logs/relevance.jsonl' });

// When you surface entities in context
feedback.recordSurfaced(['Dana Chen', 'Specgate']);

// When the model references a surfaced entity in its response
feedback.recordReferenced(['Dana Chen']);

// Periodically flush to disk
feedback.flushLog();

// Get scores to inform future selection
const score = feedback.getScore('Specgate'); // 0.0 to 1.0, defaults to 0.5 for unknown
```

A score of 0.3 means the entity surfaces often but rarely gets referenced. A score of 0.9 means it surfaces rarely but always gets used when it does. Use these scores to tune what gets prioritized.

## How entity lookup works

The entity lookup engine builds word boundary regex patterns for each entity in the index. For an entity like "Dana Chen", it constructs a pattern that matches the full name or either token individually, but only at word boundaries. This prevents "Dan" from matching inside "candidate" or "Dana" from matching inside "Banana".

The regex construction handles non word characters like accented letters or punctuation by using whitespace and string boundaries instead of \b. An entity like "Café Munich" gets pattern `(?<=\s|^)Café Munich(?=\s|$)` rather than `\bCafé Munich\b` because the é is not a word character in the ASCII sense.

Minimum entity length is 2 characters. Single character entities are too noisy. The matchers are built once when the index loads and reused for every lookup. Building the regex map takes a few milliseconds even for thousands of entities.

When a message comes in, the system tests it against every entity matcher. Files that contain matching entities get collected, deduplicated, and ranked. Ranking sorts by priority first where high beats normal beats low, then by how many distinct entities matched the message. A file mentioning 5 matched entities ranks above one mentioning 2, all else equal.

Related files follow via the frontmatter `related` field, up to 2 per matched file. Related file summaries get included within the remaining token budget. This provides one hop of graph traversal without the complexity of an actual graph database.

## How recency context works

The recency system pulls context from daily episodic files for today, yesterday, and 2 days ago. Each day gets a fixed token budget that reflects how much weight recent events should carry. Today gets 150 tokens, yesterday gets 70, and 2 days ago gets 35. These budgets decay because recent events matter more than older ones.

For each day, the system extracts the TL;DR section if present. If no TL;DR exists, it falls back to the first 15 meaningful lines after stripping frontmatter. For today and yesterday, it also looks for a Session Handoff section and appends either the full handoff text (today) or just the first sentence (yesterday). If no handoff exists for yesterday, it tries to extract the first bullet or paragraph from a Key Events section.

The cache tracks file modification times. When you call `refresh()`, it checks each day's file and only reloads if the mtime changed. This makes refresh nearly free when nothing has been written. The cache stores the built summaries so `getContext()` returns instantly.

Budget enforcement is strict. If a day's summary exceeds its per day budget, it gets truncated with an ellipsis. If the combined text exceeds the total budget, the system truncates from the end, meaning older days get cut first. This ensures today's context is always preserved when possible.

## Entity discovery

The kit discovers new entity candidates from conversation using rule based pattern matching, not semantic extraction. It looks for capitalized multi word proper nouns like "Eastland Arcadia" or "Foundation for Innovation" and all caps acronyms of 3 or more characters like "DFC" or "SEZ".

Common English words and technical acronyms are filtered out. Things like "The", "Monday", "URL", and "API" get skipped. The filter is a fixed set, not an LLM call.

Candidates get promoted to the index after 3 or more mentions across 2 or more sessions, and only if they appeared in actual conversation turns, not tool output. All caps acronyms qualify immediately if seen in conversation.

```typescript
import { EntityDiscoveryManager } from 'agent-memory-kit/learning';

const discovery = new EntityDiscoveryManager({
  stagingPath: './memory/staging/discovered-entities.jsonl'
});

const newEntities = discovery.scanForNewEntities({
  text: userMessage,
  sessionId: currentSessionId,
  knownEntities: new Set(Object.keys(index.entities)),
  isToolOutput: false,
});

// Check if a candidate qualifies
if (discovery.isQualified('Eastland Arcadia')) {
  discovery.flushToStaging(); // Writes to JSONL for review
}
```

The discovery manager caps live candidates at 1000 and evicts the oldest when full. Stale candidates with fewer than 2 mentions after 24 hours get removed. Qualified entity names that have been flushed are tracked up to 2000 to avoid duplicate writes.

## Topic shift detection

The dynamic assembly module includes a topic shift detector that identifies when the conversation has moved to a new subject. This matters because a topic shift usually means the old context is no longer relevant and should be deprioritized.

The detector compares the set of entities mentioned in the current turn against the set from the previous turn. If 3 or more new entities appear that were not present before, the system flags a topic shift. The threshold of 3 prevents false positives from incidental name drops while catching genuine context changes.

You can use topic shift detection to trigger active entity pruning, clear cached context that assumed the old topic, or signal to higher level orchestration that the agent might need different tools or skills. The function is pure and side effect free, returning a boolean.

```typescript
import { detectTopicShift } from 'agent-memory-kit/recall';

const shifted = detectTopicShift({
  previousEntityIds: new Set(['Dana Chen', 'Specgate', 'SEZ Act']),
  currentEntityIds: new Set(['Weather', 'Weekend', 'Plans', 'Family']),
  threshold: 3,
});
// Returns true because 4 new entities appeared
```

## Learning nudges

The nudge system tracks how long since the agent wrote to memory or used a skill, and prompts appropriately.

```typescript
import { LearningNudgeManager } from 'agent-memory-kit/learning';

const nudges = new LearningNudgeManager({
  turnThreshold: 10,    // Nudge after 10 turns without memory write
  toolThreshold: 20,    // Nudge after 20 tool calls without skill use
});

// On each turn
const memoryNudge = nudges.recordTurn(sessionId);
if (memoryNudge) {
  // Returns: "Consider: any important facts or decisions from this conversation worth saving to memory?"
}

// On each tool call
const skillNudge = nudges.recordToolCall(sessionId);
if (skillNudge) {
  // Returns: "Consider: would a reusable skill help with this type of task?"
}

// Reset counters when the agent takes action
nudges.resetMemoryWriteCounter(sessionId);
nudges.resetSkillUseCounter(sessionId);
```

The defaults nudge every 10 turns for memory and every 20 tool calls for skills. The manager tracks up to 1000 sessions and evicts the least recently touched when full.

## Subagent context

When spawning subagents, you can inject parent context and persona files safely.

```typescript
import { buildSubagentContext, extractAgentId } from 'agent-memory-kit/subagent';

const agentId = extractAgentId('agent:codex:subagent:abc123'); // Returns 'codex'

const context = buildSubagentContext({
  config: {
    psmDir: './memory/agents',
    budgetTokens: 3000,
  },
  childSessionKey: 'agent:codex:subagent:abc123',
  parentContext: {
    activeProject: 'SEZ Act Outreach',
    activeEntityNames: ['Dana Chen', 'Specgate', 'Eastland Arcadia'],
    taskDescription: 'Draft initial outreach email to Dana Chen',
    taskGraphPosition: 'Phase 1: Initial Contact',
  },
});
```

The system extracts the agent ID from session keys like `agent:codex:subagent:abc123` and loads the corresponding PSM file from the persona directory. It validates that the resolved path stays within the PSM directory to prevent traversal attacks. Agent IDs must match `/^[A-Za-z0-9_-]+$/`.

Parent context includes active project, relevant entities (selected by matching against the task description), current task, and position in the task graph. When budget is tight, PSM identity takes priority over parent context.

## Subagent writeback

Subagents can stage writes to their PSM files, which get validated and committed after completion.

```typescript
import { commitStagedWrite, validateStagedWrite, snapshotPsm } from 'agent-memory-kit/subagent';

const result = commitStagedWrite({
  config: {
    psmDir: './memory/agents',
    stagingDir: './memory/staging',
    snapshotDir: './memory/snapshots',
    maxDeltaBytes: 2048,
  },
  agentId: 'codex',
  sessionId: 'abc123',
});

if (result.committed) {
  console.log('Write committed successfully');
} else {
  console.log('Write rejected:', result.reason);
}
```

Validation checks for valid YAML frontmatter, ensures the size delta is within the configured limit (default 2048 bytes), and scans for injection patterns like role markers (`system:`, `assistant:`, `user:`) and boundary delimiters (`<<<`, `[INST]`, `<|im_start|>`). The system snapshots the current PSM file before overwriting. Rejected writes get logged to `rejected.jsonl` with timestamps and reasons.

## Hybrid search with BM25, temporal decay, and MMR

The search module provides the scoring and post-processing layer for memory search. Your host framework handles the actual vector and keyword queries; this module combines their results with configurable weights, applies temporal decay to privilege recent memories, and runs MMR diversity re-ranking to prevent near-duplicate results from dominating.

The algorithms here are extracted from OpenClaw's internal memory search, where they run with a 60/40 vector/BM25 split, 60-day temporal decay half-life, and MMR lambda of 0.65.

```typescript
import {
  mergeHybridResults,
  bm25RankToScore,
  buildFtsQuery,
  scoreKeywordResults,
} from 'agent-memory-kit/search';

// Step 1: Host runs vector search (your embedding store)
const vectorResults = await myVectorStore.search(query, { limit: 48 });

// Step 2: Host runs keyword search (your FTS engine)
const ftsQuery = buildFtsQuery(query); // '"BM25" AND "temporal" AND "decay"'
const rawKeywordResults = await myFtsEngine.search(ftsQuery);
const keywordResults = scoreKeywordResults(rawKeywordResults); // default: 'sqlite'
// Or for other engines: scoreKeywordResults(rawResults, 'relevance')

// Step 3: Merge with the full pipeline
const results = await mergeHybridResults({
  vector: vectorResults,
  keyword: keywordResults,
  config: {
    vectorWeight: 0.6,
    textWeight: 0.4,
    temporalDecay: { enabled: true, halfLifeDays: 60 },
    mmr: { enabled: true, lambda: 0.65 },
    workspaceDir: './my-workspace',
  },
});
```

### BM25 score normalization

Different FTS engines use different scoring conventions. SQLite FTS5's `bm25()` returns negative values where more negative means more relevant. Elasticsearch returns positive relevance scores. Some engines return ordinal ranks. The `bm25RankToScore()` function normalizes all of these into a consistent [0, 1) range suitable for weighted combination with vector similarity scores.

The `rankType` parameter declares the convention your engine uses:

```typescript
import { bm25RankToScore } from 'agent-memory-kit/search';

// SQLite FTS5 (default) — negative values, more negative = more relevant
bm25RankToScore(-5.2)              // => 0.839  (highly relevant)
bm25RankToScore(-0.5)              // => 0.333  (moderate relevance)
bm25RankToScore(0)                 // => 0.0    (no relevance)

// Ordinal rank — 0 = best match, higher = worse
bm25RankToScore(0, 'ordinal')      // => 1.0    (top result)
bm25RankToScore(10, 'ordinal')     // => 0.091  (low rank)

// Raw relevance score — higher = better
bm25RankToScore(50, 'relevance')   // => 0.980  (highly relevant)
bm25RankToScore(0.5, 'relevance')  // => 0.333  (moderate)
```

### Temporal decay

Memory search should privilege recent information. A meeting note from yesterday matters more than one from three months ago, even if the older note has higher vector similarity. Temporal decay applies an exponential multiplier to scores based on document age.

The formula is `score × e^(-λ × age)` where `λ = ln(2) / halfLifeDays`. With a 60-day half-life, a 60-day-old memory retains 50% of its original score. A 120-day-old memory retains 25%.

Evergreen knowledge files are exempt from decay. `MEMORY.md` at the workspace root and non-dated files under `memory/` (like `memory/knowledge/entities.md` or `memory/projects/active.md`) keep their full scores regardless of age. Dated files like `memory/episodic/2026-04-02.md` have their age extracted from the filename. Other files fall back to filesystem modification time.

```typescript
import {
  applyTemporalDecay,
  calculateTemporalDecayMultiplier,
  isEvergreenMemoryPath,
} from 'agent-memory-kit/search';

// Check if a path is evergreen (no decay)
isEvergreenMemoryPath('MEMORY.md');                    // true
isEvergreenMemoryPath('memory/knowledge/people.md');   // true
isEvergreenMemoryPath('memory/episodic/2026-04-02.md'); // false

// Calculate decay multiplier directly
calculateTemporalDecayMultiplier({ ageInDays: 60, halfLifeDays: 60 }); // => 0.5
calculateTemporalDecayMultiplier({ ageInDays: 0, halfLifeDays: 60 });  // => 1.0

// Apply to search results
const decayed = await applyTemporalDecay({
  results: searchResults,
  config: { enabled: true, halfLifeDays: 60 },
  workspaceDir: './my-workspace',
});
```

### MMR diversity re-ranking

Dense embeddings have a specific failure mode: near-duplicate chunks from the same file can dominate the top results because they all score similarly. MMR (Maximal Marginal Relevance) fixes this by iteratively selecting results that balance relevance with diversity.

At each step, the algorithm picks the result that maximizes `λ × relevance - (1-λ) × max_similarity_to_already_selected`. Lambda of 0.65 means the system values relevance (65%) over diversity (35%), penalizing results too similar to already-selected ones without being so aggressive that it includes irrelevant files.

Similarity is computed using Jaccard on tokenized text, with support for CJK character unigrams and bigrams.

```typescript
import { mmrRerank, textSimilarity } from 'agent-memory-kit/search';

// Check text similarity directly
textSimilarity('the SEZ Act enables zones', 'SEZ Act zone enablement'); // ~0.29

// Re-rank any scored items for diversity
const diverse = mmrRerank(items, { enabled: true, lambda: 0.65 });
```

### Query building

`buildFtsQuery` converts natural language into FTS5 MATCH syntax. Each word token gets quoted and joined with AND. Returns null for empty or punctuation-only input.

```typescript
import { buildFtsQuery } from 'agent-memory-kit/search';

buildFtsQuery('BM25 temporal decay');  // '"BM25" AND "temporal" AND "decay"'
buildFtsQuery('!!!');                  // null
```

### Search configuration reference

**HybridMergeConfig** controls the full merge pipeline.

```typescript
interface HybridMergeConfig {
  vectorWeight: number;                    // Weight for vector scores (e.g. 0.6)
  textWeight: number;                      // Weight for BM25 scores (e.g. 0.4)
  workspaceDir?: string;                   // For temporal decay file-age lookups
  temporalDecay?: Partial<TemporalDecayConfig>;
  mmr?: Partial<MMRConfig>;
  nowMs?: number;                          // Override time for testing
}
```

**TemporalDecayConfig** controls score decay by age.

```typescript
interface TemporalDecayConfig {
  enabled: boolean;      // Default: false
  halfLifeDays: number;  // Default: 30
}
```

**MMRConfig** controls diversity re-ranking.

```typescript
interface MMRConfig {
  enabled: boolean;  // Default: false
  lambda: number;    // Default: 0.7 (0 = max diversity, 1 = max relevance)
}
```

## How the index builder works

The index builder scans your workspace for markdown files with YAML frontmatter. It extracts entities, tags, summaries, priorities, and related file links from each file and builds a single JSON index that maps everything together.

The YAML parser is intentionally minimal. It handles key value pairs, arrays, and multiline strings using the pipe or greater than syntax. It does not support advanced YAML features like anchors, aliases, or complex nesting. If you need full YAML support, you can inject a custom parser via the `parseYaml` option.

The builder walks the memory directory recursively, skipping hidden files and non markdown files. It also checks for a MEMORY.md file at the workspace root. All file paths in the index are relative to the workspace root, which keeps the index portable and the paths readable.

Index building is fast. A workspace with 150 files builds in under 100 milliseconds. The resulting JSON file is typically 50 to 200 kilobytes depending on how many entities you track. The index loads in a few milliseconds and hot reloads every 60 seconds when the watcher is enabled.

Atomic writes prevent corruption. The builder writes to a temporary file and renames it over the target, so a crash during write leaves either the old index or the new index, never a partial file.

## Configuration reference

The kit exports configuration types for each module. Here are the defaults and options.

**EntityIndexLoader** takes a path to the index JSON file. No config object, just the path string. Call `startWatcher()` to enable hot reload every 60 seconds.

**ActiveEntitiesConfig** controls the active entity tracker.

```typescript
interface ActiveEntitiesConfig {
  maxEntities?: number;      // Default: 200, hard cap on tracked entities
  decayRate?: number;        // Default: 0.9, multiplier per turn
  evictionThreshold?: number; // Default: 0.05, weight below which entities are removed
}
```

Weight formula is `1.0 * decayRate^(currentTurn - lastMentionTurn)`. With defaults, an entity mentioned 10 turns ago has weight 0.35, and one mentioned 29 turns ago hits the eviction threshold.

**RecencyConfig** controls the recency context cache.

```typescript
interface RecencyConfig {
  tokenBudget?: number;      // Default: 255, total tokens for recency context
  charsPerToken?: number;    // Default: 3.5, for token estimation
}
```

The per day budgets are fixed at 150 for today, 70 for yesterday, 35 for 2 days ago. These come out of the total budget.

**DiscoveryConfig** for entity discovery.

```typescript
interface DiscoveryConfig {
  stagingPath: string;  // Required: path to JSONL file for qualified entities
}
```

Discovery uses fixed thresholds: 3 mentions across 2 sessions for regular entities, immediate qualification for all caps acronyms. Live candidate cap is 1000, flushed name cap is 2000, stale eviction after 24 hours.

**NudgeConfig** for learning nudges.

```typescript
interface NudgeConfig {
  turnThreshold?: number;   // Default: 10, turns before memory nudge
  toolThreshold?: number;   // Default: 20, tool calls before skill nudge
}
```

**RelevanceConfig** for relevance feedback.

```typescript
interface RelevanceConfig {
  logPath: string;  // Required: path to JSONL log file
}
```

Relevance entries are capped at 500. Unknown entities return score 0.5. The score is `referencedCount / surfacedCount`.

**SubagentContextConfig** for subagent context injection.

```typescript
interface SubagentContextConfig {
  psmDir: string;       // Required: path to PSM/persona directory
  budgetTokens: number; // Required: token budget for context injection
}
```

**WritebackConfig** for subagent writeback.

```typescript
interface WritebackConfig {
  psmDir: string;          // Required: path to PSM directory
  stagingDir: string;      // Required: path to staging directory
  snapshotDir: string;     // Required: path to snapshot directory
  maxDeltaBytes: number;   // Default: 2048, max size change allowed
}
```

## Design philosophy

Markdown files are the right abstraction. At the scale of a personal agent, meaning hundreds of files rather than millions, flat markdown with good metadata is faster, more debuggable, and more resilient than any database. You can inspect it with standard tools. You can version it with git. You can fix it by hand when something goes wrong.

Deterministic beats clever. The entity index builder is pure script, zero LLM calls. It extracts frontmatter, builds mappings, writes JSON. No extraction prompts. No fact synthesis. No summarization. The quality comes from the agent writing good frontmatter in the moment, not from post hoc reconstruction.

Explicit beats implicit. Entities are declared in frontmatter, not inferred from text. This feels like more work up front. It is less work than debugging wrong inferences later. The 30 seconds spent adding frontmatter saves minutes of figuring out why something did not surface when it should have.

Fail open, not closed. If the entity index fails to load, the system continues with semantic fallback. If a file lacks frontmatter, it gets skipped. If a frontmatter field is malformed, it gets ignored. The system degrades gracefully rather than failing hard.

Production is the only test that matters. Synthetic benchmarks do not tell you what breaks at 3am when four cron jobs race to write the same file. This kit was built in production, with real usage, real failures, and real fixes. The patterns that survived are the ones that worked under load.

## What this kit does not do

Compaction is intentionally out of scope. Compaction requires tight integration with your agent framework's context window management. The kit provides the building blocks, dynamic budget scaling, active entity tracking, but your framework handles the actual compaction logic.

Vector storage is not included. The kit assumes you have an existing embedding store. It provides the entity index and recall logic. You provide the vector search for semantic fallback.

Session transcript indexing was tested extensively and showed zero measurable benefit for our workloads. Well structured memory files capture everything important. Session transcripts are noisy and redundant. The kit keeps the door open for this but does not include it by default.

## Production history

This system has been running continuously since January 2026. The workspace it manages contains over 150 memory files spanning daily episodic logs, knowledge about people and organizations, project documentation, and agent persona files. The entity index tracks hundreds of named entities. The relevance feedback system has logged thousands of surface and reference events.

The patterns here were discovered through failure. The first version had four different cron jobs writing to the same files with no coordination. The result was duplicates, conflicts, and endlessly growing files that nobody pruned. The fix was simple: content comes from the agent writing in real time. Crons exist only for cleanup, formatting, and structural maintenance. One writer per file.

Numeric importance scores sounded good in theory. In practice agents assigned 0.7 to everything. Three discrete levels, high, normal, and low, get used accurately because they mean something concrete. High means this is critical. Normal means this is notable. Low means this is informational.

The entity discovery system went through several iterations before landing on rule based matching. Semantic extraction was too slow and too noisy. LLM based discovery burned tokens for little gain. Simple pattern matching with good filters turned out to be exactly what was needed.

The entity cap of 200 active entities came from observing memory usage patterns. Without a cap, long running sessions would accumulate thousands of entities, most of which were noise from early in the conversation. The exponential decay naturally prunes entities that stop being mentioned, but the hard cap prevents pathological cases where everything gets mentioned once and nothing decays fast enough.

The budget scaling thresholds of 75% and 90% came from watching context windows fill in practice. Below 75%, there is usually plenty of room for entity context. Above 90%, every token matters. The linear interpolation between these points gives a smooth ramp down that does not surprise the agent with sudden context loss.

The relevance feedback cap of 500 entries prevents unbounded growth in the tracking map. In practice, the least relevant entities are the ones that get evicted when the cap is hit, which is exactly what you want. Entities that never get referenced naturally fall out of the tracking set.

The 24 hour stale eviction for discovered entity candidates prevents the candidate pool from accumulating abandoned names. A name mentioned once in a passing reference and never again should not linger forever. The 24 hour window is long enough to catch genuine entities that appear across multiple sessions but short enough to keep the pool clean.

## License

MIT
