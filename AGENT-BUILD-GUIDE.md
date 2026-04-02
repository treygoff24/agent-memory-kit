# Agent build guide

This guide is for the person, or the agent, wiring `agent-memory-kit` into a real runtime. It assumes you
already know how to call your model, track sessions, and write files. What you need from this document is the
memory contract: what must exist on disk, what the package actually does, where to call it, what can go wrong,
and how to tell the difference between a weak integration and a solid one.

The package is intentionally narrow. It does not try to be your agent framework. It does not ship a vector
store, a scheduler, an LLM client, or a persistence layer beyond ordinary files. It gives you a fast recall
path built on entity matching, a lightweight recency layer, a few learning loops, and a careful subagent
writeback path. If you wire those parts into your harness in the right places, the agent feels like it
remembers. If you wire them in carelessly, the agent will surface irrelevant context, miss what matters, or
corrupt its own persona files.

That is the whole game here.

If you only read one section before coding, read the custom loop integration section. Everything else exists
to support that path.

## What the package gives you

At runtime, the package gives you six concrete capabilities.

First, it gives you an entity index builder. The builder scans markdown files, reads YAML frontmatter, and
emits a JSON structure that maps entity names to the files that talk about them. This is the read path's
lookup table.

Second, it gives you fast entity matching. `lookupEntities` compiles a boundary aware regex for every indexed
entity, scans the incoming message, and returns preformatted recall lines ranked by priority and match
density. That is the passive recall path.

Third, it gives you an active entity set. `ActiveEntitiesSet` tracks what has been discussed recently in the
live conversation and assigns each entity a decayed weight. That lets you prefer context tied to the current
thread of conversation instead of blindly pasting every match.

Fourth, it gives you dynamic assembly helpers. `computeEntityBudget` shrinks or preserves the recall budget
based on current context usage, and `selectEntities` filters recall results against the active entity weights.
That is how you avoid wasting precious prompt space when the conversation is already near the model limit.

Fifth, it gives you lightweight learning loops. `EntityDiscoveryManager` finds new candidate entities in
conversation. `RelevanceFeedbackTracker` records whether surfaced entities were actually used.
`LearningNudgeManager` returns short reminders when the agent has gone too long without a memory write or
repeated tool pattern.

Sixth, it gives you subagent helpers. `buildSubagentContext` assembles a child specific context block from a
persona file plus parent state. `commitStagedWrite` validates and commits a staged persona update. Together,
those functions let child agents inherit context and propose safe memory changes.

## What you still have to supply

You still own the parts that are specific to your harness.

You supply the workspace. The package expects a workspace root, a `memory` directory below it, and optionally
a `MEMORY.md` file at the workspace root. The package reads and writes ordinary files through Node's file
system APIs.

You supply the request lifecycle. The package does not know when a turn starts, when a model call happens, how
many tokens are already in the prompt, or what counts as the current session. You pass all of that in.

You supply the prompt placement. The package returns text blocks and data structures. You decide whether those
blocks go into the system prompt, the scratchpad, the developer prompt, a tool result, or a side channel in
your framework.

You supply semantic fallback if you want it. There is no embedding search, reranker, or hybrid retrieval built
into this package. The intended design is a very fast string match path first, with your own semantic search
used when string matching finds nothing, or when you want a second opinion.

You supply persistence for anything session scoped. The active entity set, learning nudge counters, and
relevance entries all live in memory unless you serialize or flush them yourself.

You supply review policy for discovered entities and staged writebacks. The package can stage them and
validate them. It does not make governance decisions for you.

## Before you write a line of integration code

There are four storage conventions you need to get right before runtime. If any of them are wrong, the package
still runs, but the quality drops so fast that it feels broken.

The first convention is workspace shape. The index builder looks for `memory` under the workspace root and for
`MEMORY.md` at the workspace root. The recency system looks specifically for `memory/episodic` and file names
of the form `YYYY-MM-DD.md`. If you put daily logs somewhere else, recency will quietly return nothing.

The second convention is frontmatter discipline. The index builder only indexes markdown files that begin with
frontmatter opening delimiters and have a closing frontmatter delimiter later in the file. A markdown file
without valid frontmatter is invisible to the index.

The third convention is entity naming discipline. Entity keys are stored lowercased in the index. Display
names preserve original casing. Matching is case insensitive, but if you use inconsistent naming such as `SEZ
Act` in one file and `The Act` in another, the package does not know those are the same concept. You need a
naming taxonomy.

The fourth convention is summary quality. `lookupEntities` returns the frontmatter summary, not the whole file
body. If your summary is vague, stale, or empty, the recall line will be vague, stale, or missing.

## Prerequisites and file conventions

### The minimum directory layout

This is the smallest directory layout that matches the code in this package and gives you useful results.

```text
workspace/
  MEMORY.md
  memory/
    entity-index.json
    episodic/
      2026-04-01.md
      2026-03-31.md
      2026-03-30.md
    knowledge/
      people/
        dana-chen.md
      orgs/
        specgate.md
    projects/
      sez-act.md
    agents/
      codex.md
      researcher.md
    staging/
      discovered-entities.jsonl
      rejected.jsonl
    snapshots/
```

Nothing in the code forces the `knowledge`, `projects`, or `agents` subdirectories. Those are conventions.
What is enforced is simpler. `buildEntityIndex` recursively walks `memory`, ignores hidden files and hidden
directories, and indexes `.md` files that have valid frontmatter. `getRecencyContext` and
`RecencyContextCache` read only from `memory/episodic`. `buildSubagentContext` and `commitStagedWrite` read
from whatever directories you pass in the config.

If you want predictable operations, keep to a stable layout anyway. The builder is flexible, but humans need
consistency more than the code does.

### The frontmatter schema the code actually uses

The shared interface for frontmatter lives in `src/types.ts`.

```ts
export interface MemoryFrontmatter {
  entities?: string[]
  tags?: string[]
  summary?: string
  priority?: string
  related?: string[]
  [key: string]: unknown
}
```

Those five named fields are the whole runtime contract for indexing. Everything else is ignored by the index
builder unless your own code reads it later.

`entities` is the most important field. It is an array of display names. Each item becomes a lowercase entity
key in the index, and the original string is preserved in `entityDisplayNames`. If this field is missing or
empty, the file can still contribute tags, summary, priority, and related links, but it will never match an
incoming message by entity lookup.

`tags` is a freeform array of labels. The builder records a `tag -> files` mapping in the index. The recall
pipeline in this package does not use those tags directly. They are there for your own tooling, dashboards,
index diagnostics, and any custom ranking layer you add later.

`summary` is the short text surfaced by `lookupEntities`. If the summary is missing, the recall line falls
back to a generic matched line that lists matched display names. You will still get recall, but it will be
weak.

`priority` is a string. The current lookup implementation recognizes `high`, `normal`, and `low` through a
lowercase comparison. Unknown values fall back to the same rank as `normal`.

`related` is an array of file paths. When a file is matched, the lookup function will try to surface summaries
from up to two related files, as long as there is still budget left.

The code does not validate this schema beyond type checks such as `Array.isArray` and `typeof fm.summary ===
'string'`. That means malformed values simply do not contribute to the index. The file will not crash
indexing, but it may silently lose fields.

### A complete frontmatter example

Use this style as your default. It matches the runtime contract and keeps file authors honest.

```yaml
---
entities:
  - Dana Chen
  - Specgate
  - SEZ Act
tags:
  - person
  - company
  - policy
summary: Dana Chen at Specgate is a live contact for SEZ Act outreach and
  already understands the policy basics.
priority: high
related:
  - memory/projects/sez-act.md
  - memory/knowledge/orgs/specgate.md
owner: outreach-team
last_reviewed: 2026-04-01
---
```

`owner` and `last_reviewed` are good examples of extra metadata that your team may want, but this package will
ignore them unless you build custom logic around them.

### What the built in YAML parser can and cannot handle

The zero dependency parser in `src/index/build-index.ts` is deliberately small. It handles simple key value
pairs, arrays expressed as repeated frontmatter lines, quoted strings, and multiline scalars introduced with
`|` or `>`.

It does not parse nested maps. It does not attempt full YAML compliance. If you need richer frontmatter, pass
a custom `parseYaml` function into `buildEntityIndex`.

This matters operationally because a frontmatter block can look human reasonable and still be partially
ignored by the default parser. If you are standardizing a team workflow, either keep the schema flat or use a
custom parser from the beginning.

### File path conventions for `related`

Use workspace relative paths and be consistent. The safest convention is to store `related` values exactly as
the index stores file paths, which means paths relative to the workspace root, such as `memory/projects/sez-
act.md`.

The code in `lookupEntities` has a fallback when resolving related file summaries. It first checks
`index.summaries[relFile]` and then checks `index.summaries['memory/' + relFile]`. That fallback exists
because some callers may store related values without the `memory/` prefix. You should not rely on that. Pick
one convention and keep it stable.

### Naming taxonomy for entities

The package will reward a clean naming taxonomy and punish a sloppy one. There is no alias table in core.

Use one canonical display name per distinct person, organization, product, project, law, place, or recurring
concept. Put that exact string in every file that refers to the same entity. If you need aliases, either
duplicate them into the `entities` array as separate canonical entries, or maintain your own alias expansion
before indexing.

For people, use the most specific stable name your team actually says out loud. `Dana Chen` is better than
`Dana` because the matcher splits display names into tokens and will also build terms for individual tokens of
length two or more. A file indexed only under `Dana` will match every `Dana`. A file indexed under `Dana Chen`
can still match `Dana`, but its canonical name is clearer.

For organizations, use the public name unless your agents consistently use a shorter stable form. `Foundation
for Innovation` is better than switching between `Foundation`, `FFI`, and `Innovation Foundation` across
files.

For projects, prefer the exact project name rather than an internal folder slug. `SEZ Act Outreach` is better
than `sez-outreach` in the `entities` array, though the filename can still be `sez-outreach.md`.

For laws or concepts, capitalize them the way humans in your domain do. The all caps acronym path in entity
discovery is strong, but an indexed entity does not have to be all caps.

## The entity index in detail

### What `buildEntityIndex` scans

`buildEntityIndex` takes a workspace directory and optional builder options.

```ts
export interface BuildIndexOptions {
  parseYaml?: (yaml: string) => Record<string, unknown>
  additionalDirs?: string[]
  additionalFiles?: string[]
}
```

The function walks the workspace's `memory` directory recursively. It skips hidden entries. It includes
markdown files whose names end in `.md`.

After scanning `memory`, it also includes `MEMORY.md` from the workspace root if that file exists.

After that, it adds any `additionalDirs` and `additionalFiles` you pass. Those are useful when your harness
keeps some memories outside the standard workspace, or when you want to pull in generated notes, shared
corpora, or migration files during a transition.

Only files with valid frontmatter count toward `fileCount` and only those files contribute entities, tags,
summaries, priorities, and related links. A plain markdown note with no frontmatter is invisible to the index.

### The JSON shape it produces

The output type is `EntityIndex`.

```ts
export interface EntityIndex {
  entities: Record<string, string[]>
  entityDisplayNames: Record<string, string>
  tags: Record<string, string[]>
  summaries: Record<string, string>
  priorities: Record<string, string>
  related: Record<string, string[]>
  buildTime: string
  fileCount: number
}
```

A realistic index file looks like this.

```json
{
  "entities": {
    "dana chen": [
      "memory/knowledge/people/dana-chen.md",
      "memory/projects/sez-act.md"
    ],
    "specgate": [
      "memory/knowledge/orgs/specgate.md",
      "memory/projects/sez-act.md"
    ]
  },
  "entityDisplayNames": {
    "dana chen": "Dana Chen",
    "specgate": "Specgate"
  },
  "tags": {
    "person": ["memory/knowledge/people/dana-chen.md"],
    "company": ["memory/knowledge/orgs/specgate.md"],
    "policy": ["memory/projects/sez-act.md"]
  },
  "summaries": {
    "memory/knowledge/people/dana-chen.md": "Dana Chen is a Specgate contact tied to SEZ Act outreach.",
    "memory/knowledge/orgs/specgate.md": "Specgate is a company active in the SEZ Act coalition.",
    "memory/projects/sez-act.md": "SEZ Act outreach is the active policy campaign involving Dana Chen and Specgate."
  },
  "priorities": {
    "memory/knowledge/people/dana-chen.md": "high",
    "memory/knowledge/orgs/specgate.md": "normal",
    "memory/projects/sez-act.md": "high"
  },
  "related": {
    "memory/knowledge/people/dana-chen.md": [
      "memory/knowledge/orgs/specgate.md",
      "memory/projects/sez-act.md"
    ]
  },
  "buildTime": "2026-04-01T23:00:00.000Z",
  "fileCount": 3
}
```

The important thing to notice is that `entities` uses lowercase keys, while `entityDisplayNames` preserves the
original display name. Matching runs against lowercase keys plus the display name plus the display name's
whitespace separated tokens.

### How matcher construction works

`buildMatchers` loops through the entity keys in the index and creates one regex per key. The implementation
does a few subtle things worth knowing.

It skips entity keys shorter than two characters. One letter entities are ignored.

It builds terms from the lowercase key, the display name if present, and each whitespace separated token in
the display name whose trimmed length is at least two characters. That means `Dana Chen` becomes match terms
for the lowercase key, the display name, `Dana`, and `Chen`.

It uses boundary aware matching. When a term starts and ends with a word character, the regex uses word
boundaries. When a term starts or ends with non word characters, it falls back to whitespace or string
boundaries. This is why terms with punctuation still have a chance to match, though the behavior is still
fundamentally regex based and not language aware.

The regex uses case insensitive matching.

The practical implication is simple. Multi word entities are powerful, but single token matches can broaden
recall more than you expect. If you have a common surname, a short product name, or an overloaded acronym,
expect more hits unless your summaries and priorities are disciplined.

### How `lookupEntities` ranks results

`lookupEntities` does not read the full file bodies. It works entirely from the index.

For each matched entity, it collects all files tied to that entity. If a file is matched by several entities
in the same message, the file keeps all of those matched entity ids and display names.

The function then sorts matched files by two criteria.

The first criterion is priority. The current order is `high`, then `normal`, then `low`. Unknown priority
strings behave like `normal`.

The second criterion is the number of distinct matched entity ids for that file. A file tied to two entities
mentioned in the message outranks a file tied to only one.

The function then takes at most `maxResults` primary files, formats each into a markdown line, and stops when
the token budget would be exceeded. The token estimate is `Math.ceil(line.length / 3.5)`.

After each primary file, the function tries to add up to two related file summaries. Those related lines
consume the same token budget.

A primary recall line looks like this.

```text
- **memory/projects/sez-act.md** (Dana Chen, Specgate): SEZ Act outreach is the active policy campaign involving Dana Chen and Specgate.
```

A related recall line looks like this.

```text
  -> related: **memory/knowledge/orgs/specgate.md**: Specgate is a company active in the SEZ Act coalition.
```

The package emits markdown styled text. If your harness wants plain text, XML, or structured JSON, transform
the lines before prompt injection or fork the renderer.

### Index rebuild strategies that work in practice

You have three sane rebuild strategies.

The first strategy is scheduled rebuild. Rebuild the index on a cron, on a heartbeat, or on agent startup.
This is enough if memory files change only a few times an hour.

The second strategy is event driven rebuild. Every time your harness writes a memory file, queue a rebuild.
This keeps recall fresh but can be noisy if you write many files in bursts.

The third strategy is hybrid. Rebuild immediately after memory writes that matter, and also run a periodic
safety rebuild in case something was missed.

If you want the process to pick up a rebuilt index without restart, create an `EntityIndexLoader` once and
call `startWatcher()`. The watcher checks mtime every sixty seconds and reloads when it changes.

### A small rebuild script you can own

The repo includes `scripts/build-index.ts`, but the package exports the builder functions from the root, so
most integrators are better off owning a tiny local rebuild script.

```ts
import path from 'node:path'
import { buildEntityIndex, writeEntityIndex } from 'agent-memory-kit'

async function main(): Promise<void> {
  const workspaceDir = process.argv[2] ?? process.cwd()
  const outputPath = path.join(workspaceDir, 'memory', 'entity-index.json')

  const index = await buildEntityIndex(workspaceDir)
  writeEntityIndex(outputPath, index)

  console.log('files:', index.fileCount)
  console.log('entities:', Object.keys(index.entities).length)
  console.log('output:', outputPath)
}

void main()
```

That is enough for local development, CI, or a post write hook.

## The recall pipeline from first byte to prompt block

A good integration understands the recall pipeline as a sequence of small, separate decisions.

The inbound message arrives. You already know the current session id, the current turn number, and roughly how
many tokens are already committed to your prompt.

You load or reuse the current `EntityIndexLoader`. If the loader has never successfully loaded an index file,
`getIndex()` returns `null` and `getMatchers()` returns an empty map. That is a valid state. Your harness
needs to treat it as a recall miss, not as a crash.

You call `lookupEntities` with the incoming message, the current index, the matchers, a hard ceiling on
primary results, and a token budget. If no entities match, you get an empty array.

For each matched result that has an `entityId`, you call `active.mention` with the current turn. This
refreshes the active entity weight to `1.0` for that turn.

You ask the active set for its current weighted view by calling `getActive(currentTurn)`. That gives you
decayed weights for recently mentioned entities.

You compute the entity budget for this request by calling `computeEntityBudget`. If your conversation is still
far from the context limit, the function returns `maxEntityBudget`. If the conversation is near ninety percent
full, the function drops the recall budget to twenty five percent of the max.

You pass the lookup results, the active weights map, and the dynamic budget into `selectEntities`. That
function keeps only the results whose entity id is still active, sorts them by active weight, and truncates
them to budget.

You refresh your recency cache when needed and ask it for a recency block. The recency layer reads today,
yesterday, and two days ago from `memory/episodic`, extracts summaries, and clamps each day to a fixed cap.

You assemble the final recall block. Usually that means the recency block first, then the selected entity
lines, with your own framing text around them.

You inject the block into the model prompt.

After the model replies, you record which surfaced entities were actually referenced, update nudge counters,
and possibly scan the conversation for new candidate entities.

That is the whole cycle.

## Integration with a custom agent loop

This is the canonical integration. Every other harness can be reduced to this one.

### Step 1: bootstrap memory services once per process

Create one loader, one active entity set per live conversation, one recency cache for the workspace, and
whatever learning managers you want.

```ts
import path from 'node:path'
import {
  ActiveEntitiesSet,
  EntityDiscoveryManager,
  EntityIndexLoader,
  LearningNudgeManager,
  RecencyContextCache,
  RelevanceFeedbackTracker,
} from 'agent-memory-kit'

const workspaceDir = '/abs/path/to/workspace'
const indexPath = path.join(workspaceDir, 'memory', 'entity-index.json')

const loader = new EntityIndexLoader(indexPath)
loader.startWatcher()

const recency = new RecencyContextCache(workspaceDir, {
  tokenBudget: 255,
  charsPerToken: 3.5,
})

const discovery = new EntityDiscoveryManager({
  stagingPath: path.join(workspaceDir, 'memory', 'staging', 'discovered-entities.jsonl'),
})

const nudges = new LearningNudgeManager({
  turnThreshold: 10,
  toolThreshold: 20,
})

const feedback = new RelevanceFeedbackTracker({
  logPath: path.join(workspaceDir, 'memory', 'staging', 'relevance.jsonl'),
})
```

The active entity set is conversation scoped, not process scoped. Create one `ActiveEntitiesSet` per live
thread, chat, or run.

```ts
const activeBySession = new Map<string, ActiveEntitiesSet>()

function getActiveSet(sessionId: string): ActiveEntitiesSet {
  let active = activeBySession.get(sessionId)
  if (!active) {
    active = new ActiveEntitiesSet({
      maxEntities: 200,
      decayRate: 0.9,
      evictionThreshold: 0.05,
    })
    activeBySession.set(sessionId, active)
  }
  return active
}
```

### Step 2: refresh recency before the request if needed

The recency cache is cheap enough to refresh at request start in many systems because it avoids re reading
unchanged files through mtime checks.

```ts
await recency.refresh()
```

If your throughput is high, refresh on a timer or when the cache is cold. The important point is that you do
not call `getRecencyContext` on every request if you can reuse the cache.

### Step 3: run entity lookup on the incoming message

Use the current index if available. If the index is missing, skip recall without drama.

```ts
import { lookupEntities } from 'agent-memory-kit'

async function lookupForTurn(message: string) {
  const index = loader.getIndex()
  if (!index) {
    return []
  }

  return lookupEntities({
    message,
    index,
    matchers: loader.getMatchers(),
    maxResults: 8,
    tokenBudget: 500,
  })
}
```

### Step 4: update active entities

Mention every matched primary entity. Related lines return an empty entity id and should not drive the active
set.

```ts
function updateActiveEntities(
  sessionId: string,
  turnNumber: number,
  results: Array<{ entityId?: string }>,
): void {
  const active = getActiveSet(sessionId)

  for (const result of results) {
    if (result.entityId) {
      active.mention(result.entityId, turnNumber)
    }
  }

  active.prune(turnNumber)
}
```

### Step 5: compute the dynamic recall budget

Use your best estimate of current prompt occupancy. If you do not have a true tokenizer in the hot path, a
conservative estimate is still better than ignoring prompt pressure.

```ts
import { computeEntityBudget } from 'agent-memory-kit'

function getEntityBudget(currentTokenCount: number): number {
  return computeEntityBudget({
    tokenBudget: 128000,
    currentTokenCount,
    maxEntityBudget: 400,
  })
}
```

The scaling rule is fixed in source. Full budget below seventy five percent usage. Minimum budget at ninety
percent usage. Linear interpolation in between. The minimum is twenty five percent of the max entity budget.

### Step 6: select only the results that still matter now

This is where the active entity set pays for itself.

```ts
import { selectEntities } from 'agent-memory-kit'

function selectForPrompt(
  sessionId: string,
  turnNumber: number,
  results: Array<{ text: string; estimatedTokens: number; entityId?: string }>,
  budget: number,
) {
  const active = getActiveSet(sessionId)
  const activeWeights = new Map(
    active.getActive(turnNumber).map((entry) => [entry.entityId, entry.weight]),
  )

  return selectEntities({
    entityResults: results,
    activeWeights,
    budget,
  })
}
```

A subtle point matters here. `selectEntities` only returns results tied to currently active entities. If your
message matched an entity that you chose not to mention into the active set, it may not survive selection. The
usual pattern is to mention every primary matched entity immediately after lookup.

### Step 7: assemble the final memory block

Keep this block explicit. Do not just dump lines into the prompt without a clear boundary.

```ts
function buildMemoryBlock(params: {
  recencyText: string | null
  entityLines: string[]
}): string {
  const parts: string[] = []

  if (params.recencyText) {
    parts.push('Recent continuity:')
    parts.push(params.recencyText)
  }

  if (params.entityLines.length > 0) {
    parts.push('Relevant memory files:')
    parts.push(params.entityLines.join('\n'))
  }

  if (parts.length === 0) {
    return ''
  }

  return parts.join('\n\n')
}
```

Then feed it into your prompt builder.

```ts
const recencyResult = recency.getContext()
const memoryBlock = buildMemoryBlock({
  recencyText: recencyResult?.text ?? null,
  entityLines: selectedResults.map((result) => result.text),
})
```

### Step 8: record feedback after the model responds

Record what you surfaced before the call, and what the model actually used after the call.

```ts
function detectReferencedEntities(
  responseText: string,
  surfacedEntityIds: string[],
): string[] {
  const lower = responseText.toLowerCase()
  return surfacedEntityIds.filter((entityId) => lower.includes(entityId.toLowerCase()))
}

const surfacedEntityIds = selectedResults
  .map((result) => result.entityId)
  .filter((entityId): entityId is string => Boolean(entityId))

feedback.recordSurfaced(surfacedEntityIds)

const referencedEntityIds = detectReferencedEntities(modelResponse, surfacedEntityIds)
feedback.recordReferenced(referencedEntityIds)
feedback.flushLog()
```

This naive reference detector is enough to wire the loop. You can replace it later with your own parser,
entity matcher, or reasoning step.

### Step 9: wire in discovery and nudges

Scan user messages and model replies for new entities. Keep known entities as the lowercase index keys because
that is what the package stores.

```ts
function scanDiscovery(
  text: string,
  sessionId: string,
  isToolOutput: boolean,
): void {
  const index = loader.getIndex()
  const knownEntities = new Set(Object.keys(index?.entities ?? {}))

  discovery.scanForNewEntities({
    text,
    sessionId,
    knownEntities,
    isToolOutput,
  })

  discovery.flushToStaging()
}
```

Update nudges on the events your harness already understands.

```ts
function maybeGetNudges(sessionId: string): string[] {
  const messages: string[] = []

  const memoryNudge = nudges.recordTurn(sessionId)
  if (memoryNudge) {
    messages.push(memoryNudge)
  }

  return messages
}

function onToolCall(sessionId: string): string | null {
  return nudges.recordToolCall(sessionId)
}

function onMemoryWrite(sessionId: string): void {
  nudges.resetMemoryWriteCounter(sessionId)
}

function onSkillUse(sessionId: string): void {
  nudges.resetSkillUseCounter(sessionId)
}
```

### A complete custom loop example

This is a full example that actually ties the pieces together.

```ts
import path from 'node:path'
import {
  ActiveEntitiesSet,
  EntityDiscoveryManager,
  EntityIndexLoader,
  LearningNudgeManager,
  RecencyContextCache,
  RelevanceFeedbackTracker,
  computeEntityBudget,
  lookupEntities,
  selectEntities,
} from 'agent-memory-kit'

interface TurnInput {
  sessionId: string
  turnNumber: number
  userMessage: string
  currentTokenCount: number
}

interface PreparedTurn {
  memoryBlock: string
  surfacedEntityIds: string[]
  nudges: string[]
}

class MemoryRuntime {
  private loader: EntityIndexLoader
  private recency: RecencyContextCache
  private discovery: EntityDiscoveryManager
  private nudges: LearningNudgeManager
  private feedback: RelevanceFeedbackTracker
  private activeBySession = new Map<string, ActiveEntitiesSet>()

  constructor(private readonly workspaceDir: string) {
    this.loader = new EntityIndexLoader(
      path.join(workspaceDir, 'memory', 'entity-index.json'),
    )
    this.loader.startWatcher()

    this.recency = new RecencyContextCache(workspaceDir, {
      tokenBudget: 255,
      charsPerToken: 3.5,
    })

    this.discovery = new EntityDiscoveryManager({
      stagingPath: path.join(workspaceDir, 'memory', 'staging', 'discovered-entities.jsonl'),
    })

    this.nudges = new LearningNudgeManager({
      turnThreshold: 10,
      toolThreshold: 20,
    })

    this.feedback = new RelevanceFeedbackTracker({
      logPath: path.join(workspaceDir, 'memory', 'staging', 'relevance.jsonl'),
    })
  }

  private active(sessionId: string): ActiveEntitiesSet {
    let active = this.activeBySession.get(sessionId)
    if (!active) {
      active = new ActiveEntitiesSet({
        maxEntities: 200,
        decayRate: 0.9,
        evictionThreshold: 0.05,
      })
      this.activeBySession.set(sessionId, active)
    }
    return active
  }

  async prepareTurn(input: TurnInput): Promise<PreparedTurn> {
    await this.recency.refresh()

    const index = this.loader.getIndex()
    const results = index
      ? await lookupEntities({
          message: input.userMessage,
          index,
          matchers: this.loader.getMatchers(),
          maxResults: 8,
          tokenBudget: 500,
        })
      : []

    const active = this.active(input.sessionId)
    for (const result of results) {
      if (result.entityId) {
        active.mention(result.entityId, input.turnNumber)
      }
    }
    active.prune(input.turnNumber)

    const activeWeights = new Map(
      active.getActive(input.turnNumber).map((entry) => [entry.entityId, entry.weight]),
    )

    const entityBudget = computeEntityBudget({
      tokenBudget: 128000,
      currentTokenCount: input.currentTokenCount,
      maxEntityBudget: 400,
    })

    const selected = selectEntities({
      entityResults: results,
      activeWeights,
      budget: entityBudget,
    })

    const recencyText = this.recency.getContext()?.text
    const entityText = selected.map((result) => result.text).join('\n')

    const memoryParts: string[] = []
    if (recencyText) {
      memoryParts.push('Recent continuity:\n' + recencyText)
    }
    if (entityText) {
      memoryParts.push('Relevant memory files:\n' + entityText)
    }

    const surfacedEntityIds = selected
      .map((result) => result.entityId)
      .filter((entityId): entityId is string => Boolean(entityId))

    this.feedback.recordSurfaced(surfacedEntityIds)

    this.discovery.scanForNewEntities({
      text: input.userMessage,
      sessionId: input.sessionId,
      knownEntities: new Set(Object.keys(index?.entities ?? {})),
      isToolOutput: false,
    })
    this.discovery.flushToStaging()

    const nudges: string[] = []
    const memoryNudge = this.nudges.recordTurn(input.sessionId)
    if (memoryNudge) {
      nudges.push(memoryNudge)
    }

    return {
      memoryBlock: memoryParts.join('\n\n'),
      surfacedEntityIds,
      nudges,
    }
  }

  completeTurn(sessionId: string, responseText: string, surfacedEntityIds: string[]): void {
    const lower = responseText.toLowerCase()
    const referencedEntityIds = surfacedEntityIds.filter((entityId) => {
      return lower.includes(entityId.toLowerCase())
    })

    this.feedback.recordReferenced(referencedEntityIds)
    this.feedback.flushLog()

    this.discovery.scanForNewEntities({
      text: responseText,
      sessionId,
      knownEntities: new Set(Object.keys(this.loader.getIndex()?.entities ?? {})),
      isToolOutput: false,
    })
    this.discovery.flushToStaging()
  }

  recordToolCall(sessionId: string): string | null {
    return this.nudges.recordToolCall(sessionId)
  }

  recordMemoryWrite(sessionId: string): void {
    this.nudges.resetMemoryWriteCounter(sessionId)
  }

  recordSkillUse(sessionId: string): void {
    this.nudges.resetSkillUseCounter(sessionId)
  }
}
```

If you copy one example from this guide, copy that one.

## Integration with LangChain and LangGraph

LangChain and LangGraph do not need a special memory plugin for this package. The cleanest pattern is to run
recall before the model node and store the resulting text in graph state.

### LangChain LCEL pattern

Keep memory lookup outside the prompt template and pass the assembled block in as a variable.

```ts
import path from 'node:path'
import { ChatPromptTemplate } from '@langchain/core/prompts'
import { ChatOpenAI } from '@langchain/openai'
import {
  ActiveEntitiesSet,
  EntityIndexLoader,
  RecencyContextCache,
  computeEntityBudget,
  lookupEntities,
  selectEntities,
} from 'agent-memory-kit'

const workspaceDir = '/abs/path/to/workspace'
const loader = new EntityIndexLoader(path.join(workspaceDir, 'memory', 'entity-index.json'))
const recency = new RecencyContextCache(workspaceDir)
const active = new ActiveEntitiesSet()
const model = new ChatOpenAI({ model: 'gpt-4o-mini', temperature: 0 })

const prompt = ChatPromptTemplate.fromMessages([
  ['system', 'Use the memory block only when it is relevant.\n\n{memoryContext}'],
  ['human', '{input}'],
])

async function invokeWithMemory(input: string, turnNumber: number, currentTokenCount: number) {
  await recency.refresh()

  const index = loader.getIndex()
  const rawResults = index
    ? await lookupEntities({
        message: input,
        index,
        matchers: loader.getMatchers(),
        maxResults: 8,
        tokenBudget: 500,
      })
    : []

  for (const result of rawResults) {
    if (result.entityId) {
      active.mention(result.entityId, turnNumber)
    }
  }

  const budget = computeEntityBudget({
    tokenBudget: 128000,
    currentTokenCount,
    maxEntityBudget: 400,
  })

  const activeWeights = new Map(
    active.getActive(turnNumber).map((entry) => [entry.entityId, entry.weight]),
  )

  const selected = selectEntities({
    entityResults: rawResults,
    activeWeights,
    budget,
  })

  const parts: string[] = []
  const recencyText = recency.getContext()?.text
  if (recencyText) {
    parts.push('Recent continuity:\n' + recencyText)
  }
  if (selected.length > 0) {
    parts.push('Relevant memory files:\n' + selected.map((item) => item.text).join('\n'))
  }

  const chain = prompt.pipe(model)
  return chain.invoke({
    input,
    memoryContext: parts.join('\n\n'),
  })
}
```

That gives you LangChain without hiding recall behind an abstraction you do not control.

### LangGraph state node pattern

In LangGraph, make recall a node that writes `memoryContext` into state. The model node then consumes it.

```ts
import path from 'node:path'
import { ChatPromptTemplate } from '@langchain/core/prompts'
import { ChatOpenAI } from '@langchain/openai'
import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import {
  ActiveEntitiesSet,
  EntityIndexLoader,
  RecencyContextCache,
  computeEntityBudget,
  lookupEntities,
  selectEntities,
} from 'agent-memory-kit'

const GraphState = Annotation.Root({
  input: Annotation<string>(),
  turnNumber: Annotation<number>(),
  currentTokenCount: Annotation<number>(),
  memoryContext: Annotation<string>(),
  response: Annotation<string>(),
})

const workspaceDir = '/abs/path/to/workspace'
const loader = new EntityIndexLoader(path.join(workspaceDir, 'memory', 'entity-index.json'))
const recency = new RecencyContextCache(workspaceDir)
const active = new ActiveEntitiesSet()
const model = new ChatOpenAI({ model: 'gpt-4o-mini', temperature: 0 })
const prompt = ChatPromptTemplate.fromMessages([
  ['system', 'Use the memory block only when it helps.\n\n{memoryContext}'],
  ['human', '{input}'],
])

const recallNode = async (state: typeof GraphState.State) => {
  await recency.refresh()

  const index = loader.getIndex()
  const rawResults = index
    ? await lookupEntities({
        message: state.input,
        index,
        matchers: loader.getMatchers(),
        maxResults: 8,
        tokenBudget: 500,
      })
    : []

  for (const result of rawResults) {
    if (result.entityId) {
      active.mention(result.entityId, state.turnNumber)
    }
  }

  const activeWeights = new Map(
    active.getActive(state.turnNumber).map((entry) => [entry.entityId, entry.weight]),
  )

  const selected = selectEntities({
    entityResults: rawResults,
    activeWeights,
    budget: computeEntityBudget({
      tokenBudget: 128000,
      currentTokenCount: state.currentTokenCount,
      maxEntityBudget: 400,
    }),
  })

  const parts: string[] = []
  const recencyText = recency.getContext()?.text
  if (recencyText) {
    parts.push('Recent continuity:\n' + recencyText)
  }
  if (selected.length > 0) {
    parts.push('Relevant memory files:\n' + selected.map((item) => item.text).join('\n'))
  }

  return {
    memoryContext: parts.join('\n\n'),
  }
}

const respondNode = async (state: typeof GraphState.State) => {
  const chain = prompt.pipe(model)
  const reply = await chain.invoke({
    input: state.input,
    memoryContext: state.memoryContext,
  })

  return {
    response: typeof reply.content === 'string' ? reply.content : String(reply.content),
  }
}

const graph = new StateGraph(GraphState)
  .addNode('recall', recallNode)
  .addNode('respond', respondNode)
  .addEdge(START, 'recall')
  .addEdge('recall', 'respond')
  .addEdge('respond', END)
  .compile()
```

That pattern is stable because the package stays outside the graph runtime. It is just a node.

## Integration with AutoGen and AG2

The package is TypeScript. AutoGen and AG2 are Python ecosystems. The clean integration is a process boundary,
not a rewrite.

Use a tiny Node bridge that returns a ready to inject memory block as JSON. Call that bridge from Python
before sending the user message to the agent.

### A minimal Node bridge

This bridge uses only Node built ins plus `agent-memory-kit`.

```ts
import path from 'node:path'
import { stdin, stdout } from 'node:process'
import {
  ActiveEntitiesSet,
  EntityIndexLoader,
  RecencyContextCache,
  computeEntityBudget,
  lookupEntities,
  selectEntities,
} from 'agent-memory-kit'

interface BridgeRequest {
  workspaceDir: string
  sessionId: string
  turnNumber: number
  message: string
  currentTokenCount: number
}

interface BridgeResponse {
  memoryBlock: string
  surfacedEntityIds: string[]
}

const activeBySession = new Map<string, ActiveEntitiesSet>()
const loaderByWorkspace = new Map<string, EntityIndexLoader>()
const recencyByWorkspace = new Map<string, RecencyContextCache>()

function getLoader(workspaceDir: string): EntityIndexLoader {
  let loader = loaderByWorkspace.get(workspaceDir)
  if (!loader) {
    loader = new EntityIndexLoader(path.join(workspaceDir, 'memory', 'entity-index.json'))
    loaderByWorkspace.set(workspaceDir, loader)
  }
  return loader
}

function getRecency(workspaceDir: string): RecencyContextCache {
  let cache = recencyByWorkspace.get(workspaceDir)
  if (!cache) {
    cache = new RecencyContextCache(workspaceDir)
    recencyByWorkspace.set(workspaceDir, cache)
  }
  return cache
}

function getActive(sessionId: string): ActiveEntitiesSet {
  let active = activeBySession.get(sessionId)
  if (!active) {
    active = new ActiveEntitiesSet()
    activeBySession.set(sessionId, active)
  }
  return active
}

async function handleRequest(req: BridgeRequest): Promise<BridgeResponse> {
  const loader = getLoader(req.workspaceDir)
  const recency = getRecency(req.workspaceDir)
  const active = getActive(req.sessionId)

  await recency.refresh()

  const index = loader.getIndex()
  const rawResults = index
    ? await lookupEntities({
        message: req.message,
        index,
        matchers: loader.getMatchers(),
        maxResults: 8,
        tokenBudget: 500,
      })
    : []

  for (const result of rawResults) {
    if (result.entityId) {
      active.mention(result.entityId, req.turnNumber)
    }
  }

  const activeWeights = new Map(
    active.getActive(req.turnNumber).map((entry) => [entry.entityId, entry.weight]),
  )

  const selected = selectEntities({
    entityResults: rawResults,
    activeWeights,
    budget: computeEntityBudget({
      tokenBudget: 128000,
      currentTokenCount: req.currentTokenCount,
      maxEntityBudget: 400,
    }),
  })

  const parts: string[] = []
  const recencyText = recency.getContext()?.text
  if (recencyText) {
    parts.push('Recent continuity:\n' + recencyText)
  }
  if (selected.length > 0) {
    parts.push('Relevant memory files:\n' + selected.map((item) => item.text).join('\n'))
  }

  return {
    memoryBlock: parts.join('\n\n'),
    surfacedEntityIds: selected
      .map((item) => item.entityId)
      .filter((entityId): entityId is string => Boolean(entityId)),
  }
}

async function main(): Promise<void> {
  const chunks: Buffer[] = []

  for await (const chunk of stdin) {
    chunks.push(Buffer.from(chunk))
  }

  const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as BridgeRequest
  const result = await handleRequest(req)
  stdout.write(JSON.stringify(result))
}

void main()
```

Compile that once into your Python project, or ship it as a sibling service.

### AG2 hook integration

AG2 exposes a `process_message_before_send` hook. That is a clean place to prepend the memory block.

```python
import json
import subprocess
from typing import Any, Union
from autogen import Agent, ConversableAgent, LLMConfig

WORKSPACE_DIR = '/abs/path/to/workspace'
BRIDGE_CMD = ['node', './dist/memory-bridge.js']

class TurnCounter:
    def __init__(self) -> None:
        self.turn_by_session: dict[str, int] = {}

    def next_turn(self, session_id: str) -> int:
        turn = self.turn_by_session.get(session_id, 0) + 1
        self.turn_by_session[session_id] = turn
        return turn

turns = TurnCounter()


def build_memory_block(session_id: str, message_text: str) -> str:
    payload = {
        'workspaceDir': WORKSPACE_DIR,
        'sessionId': session_id,
        'turnNumber': turns.next_turn(session_id),
        'message': message_text,
        'currentTokenCount': 0,
    }

    proc = subprocess.run(
        BRIDGE_CMD,
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    data = json.loads(proc.stdout)
    return data['memoryBlock']


llm_config = LLMConfig({'model': 'gpt-5-nano', 'api_type': 'openai'})
assistant = ConversableAgent(name='assistant', llm_config=llm_config)
user_proxy = ConversableAgent(name='user_proxy', llm_config=False)


def inject_memory(
    sender: ConversableAgent,
    message: Union[dict[str, Any], str],
    recipient: Agent,
    silent: bool,
) -> Union[dict[str, Any], str]:
    if isinstance(message, dict):
        content = str(message.get('content', ''))
        memory_block = build_memory_block(sender.name, content)
        if memory_block:
            message['content'] = memory_block + '\n\nUser message:\n' + content
        return message

    memory_block = build_memory_block(sender.name, str(message))
    if memory_block:
        return memory_block + '\n\nUser message:\n' + str(message)
    return message


assistant.register_hook('process_message_before_send', inject_memory)
```

That keeps the TypeScript memory engine on its own side of the process boundary and keeps the AG2 code simple.

### AutoGen 0.2 style integration

If you are on AutoGen 0.2, the same bridge pattern works with a registered reply path or with a wrapper around
the message you send into the agent. The point is not the exact hook name. The point is to call the bridge
before the model sees the user message.

The common mistake is trying to replicate the package in Python. Do not do that unless you actually want two
memory systems to maintain.

## Integration with CrewAI

CrewAI works best when memory retrieval is a tool or a task preprocessor. A tool is the cleaner default
because it lets the agent decide when to pull memory, while still grounding the tool output in a deterministic
bridge.

### A CrewAI tool that calls the Node bridge

```python
import json
import subprocess
from typing import Type
from crewai import Agent, Crew, Process, Task
from crewai.tools import BaseTool
from pydantic import BaseModel, Field

WORKSPACE_DIR = '/abs/path/to/workspace'
BRIDGE_CMD = ['node', './dist/memory-bridge.js']

class RecallInput(BaseModel):
    session_id: str = Field(..., description='Stable session id for the conversation')
    turn_number: int = Field(..., description='Current turn number')
    message: str = Field(..., description='Incoming user message or task text')
    current_token_count: int = Field(0, description='Estimated prompt occupancy')

class RecallMemoryTool(BaseTool):
    name: str = 'recall_memory'
    description: str = 'Returns recent continuity and matched memory file summaries'
    args_schema: Type[BaseModel] = RecallInput

    def _run(
        self,
        session_id: str,
        turn_number: int,
        message: str,
        current_token_count: int = 0,
    ) -> str:
        payload = {
            'workspaceDir': WORKSPACE_DIR,
            'sessionId': session_id,
            'turnNumber': turn_number,
            'message': message,
            'currentTokenCount': current_token_count,
        }
        proc = subprocess.run(
            BRIDGE_CMD,
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            check=True,
        )
        data = json.loads(proc.stdout)
        return data['memoryBlock']

recall_tool = RecallMemoryTool()

researcher = Agent(
    role='Researcher',
    goal='Answer accurately while using memory when it helps',
    backstory='A careful research agent that can consult deterministic memory context.',
    tools=[recall_tool],
    verbose=True,
)

research_task = Task(
    description=(
        'Before answering, call recall_memory with session_id set to crew-demo, '
        'turn_number set to 1, and message set to the user request. '
        'Use the returned memory block if it is relevant.'
    ),
    expected_output='A grounded answer that uses relevant memory context when available.',
    agent=researcher,
)

crew = Crew(
    agents=[researcher],
    tasks=[research_task],
    process=Process.sequential,
    verbose=True,
)
```

That is the minimal version. In a production CrewAI system you would often hide the bridge call in a task
preprocessor so the agent sees the memory block in the task context, not as an explicit tool choice.

### When to prefer a task preprocessor over a tool

If every request should always include memory, build the memory block outside CrewAI and place it directly in
the task description or task context. If only some requests benefit from memory, a tool is better.

The package itself does not care which choice you make. It only needs a place in the flow where the message
text is known before the model call.

## Integration with OpenClaw

OpenClaw is the most natural fit because the surrounding ecosystem already uses markdown memory files, daily
notes, long term memory files, and child agents.

The native integration pattern is straightforward.

At session startup, create an `EntityIndexLoader` for `workspace/memory/entity-index.json`, a
`RecencyContextCache` for the workspace root, and one `ActiveEntitiesSet` per session key.

On each inbound message, run `lookupEntities` against the current message text, mention matched entities into
the active set, compute the dynamic budget from the current prompt occupancy, select the active subset, and
prepend the resulting memory block to the prompt that goes to the model.

When daily memory files are written under `memory/episodic`, refresh the recency cache or rely on the next
`refresh()` call to pick up the new mtime.

When a child agent spawns, call `buildSubagentContext` with the child session key and parent context. Pass the
returned string into the child's initial context if one exists.

When a child agent stages a persona update, let the parent call `hasStagedWrite`, then either
`commitStagedWrite` or `rejectStagedWrite` after review.

### A native helper module

The code below is plain TypeScript. It does not depend on OpenClaw internals. That is deliberate. It gives you
a stable helper you can call from whatever hook surface your OpenClaw deployment exposes.

```ts
import path from 'node:path'
import {
  ActiveEntitiesSet,
  EntityIndexLoader,
  ParentContext,
  RecencyContextCache,
  buildSubagentContext,
  commitStagedWrite,
  computeEntityBudget,
  hasStagedWrite,
  lookupEntities,
  rejectStagedWrite,
  selectEntities,
} from 'agent-memory-kit'

export class OpenClawMemoryAdapter {
  private loader: EntityIndexLoader
  private recency: RecencyContextCache
  private activeBySession = new Map<string, ActiveEntitiesSet>()

  constructor(private readonly workspaceDir: string) {
    this.loader = new EntityIndexLoader(
      path.join(workspaceDir, 'memory', 'entity-index.json'),
    )
    this.loader.startWatcher()
    this.recency = new RecencyContextCache(workspaceDir)
  }

  private active(sessionKey: string): ActiveEntitiesSet {
    let active = this.activeBySession.get(sessionKey)
    if (!active) {
      active = new ActiveEntitiesSet()
      this.activeBySession.set(sessionKey, active)
    }
    return active
  }

  async buildPromptMemory(params: {
    sessionKey: string
    turnNumber: number
    message: string
    currentTokenCount: number
  }): Promise<string> {
    await this.recency.refresh()

    const index = this.loader.getIndex()
    const rawResults = index
      ? await lookupEntities({
          message: params.message,
          index,
          matchers: this.loader.getMatchers(),
          maxResults: 8,
          tokenBudget: 500,
        })
      : []

    const active = this.active(params.sessionKey)
    for (const result of rawResults) {
      if (result.entityId) {
        active.mention(result.entityId, params.turnNumber)
      }
    }

    const selected = selectEntities({
      entityResults: rawResults,
      activeWeights: new Map(
        active.getActive(params.turnNumber).map((entry) => [entry.entityId, entry.weight]),
      ),
      budget: computeEntityBudget({
        tokenBudget: 128000,
        currentTokenCount: params.currentTokenCount,
        maxEntityBudget: 400,
      }),
    })

    const parts: string[] = []
    const recencyText = this.recency.getContext()?.text
    if (recencyText) {
      parts.push('Recent continuity:\n' + recencyText)
    }
    if (selected.length > 0) {
      parts.push('Relevant memory files:\n' + selected.map((item) => item.text).join('\n'))
    }

    return parts.join('\n\n')
  }

  buildChildContext(childSessionKey: string, parentContext: ParentContext): string | null {
    return buildSubagentContext({
      config: {
        psmDir: path.join(this.workspaceDir, 'memory', 'agents'),
        budgetTokens: 3000,
      },
      childSessionKey,
      parentContext,
    })
  }

  finalizeChildWrite(agentId: string, sessionId: string, approve: boolean): void {
    const config = {
      psmDir: path.join(this.workspaceDir, 'memory', 'agents'),
      stagingDir: path.join(this.workspaceDir, 'memory', 'staging'),
      snapshotDir: path.join(this.workspaceDir, 'memory', 'snapshots'),
      maxDeltaBytes: 2048,
    }

    if (!hasStagedWrite(config.stagingDir, agentId, sessionId)) {
      return
    }

    if (approve) {
      commitStagedWrite({ config, agentId, sessionId })
      return
    }

    rejectStagedWrite({
      config,
      agentId,
      sessionId,
      reason: 'rejected by parent review',
    })
  }
}
```

The point of this helper is not that OpenClaw requires exactly this shape. The point is that a native
integration should still isolate memory logic in one place.

## Configuration reference

This section documents the real runtime behavior, not just the comments. A few comments in the source mention
defaults that are not applied at runtime. Those cases are called out explicitly.

### `RecencyConfig`

`tokenBudget` defaults to `255` in `RecencyContextCache` and in `getRecencyContext` when you do not pass a
value. This is the total budget for all three days combined, not a per day budget.

`charsPerToken` defaults to `3.5`. The package uses it for all token estimates inside the recency cache. Lower
it if your target model packs fewer characters per token than average. Raise it if your tokenization is more
efficient.

Bad values are sanitized. If the resolved token budget is not finite, the code falls back to `255`. If the
final resolved budget is below zero, it is clamped to zero.

### `ActiveEntitiesConfig`

`maxEntities` defaults to `200`. When the set exceeds this size after a new mention, the code evicts the
lowest weight entity other than the one just mentioned.

`decayRate` defaults to `0.9`. Weight is computed as `decayRate` raised to the number of turns since last
mention. With the default, an entity still has weight about `0.35` after ten turns and about `0.05` after
twenty nine turns.

`evictionThreshold` defaults to `0.05`. The `prune` call removes entities below this threshold.

Bad values are not validated. If you pass a decay rate greater than `1`, weights grow instead of decay. If you
pass a negative threshold, `prune` will keep almost everything. If you pass `maxEntities` as `0`, the set will
still temporarily accept a mentioned entity and then evict around it in odd ways. Treat these fields as values
that need upstream validation.

### `DiscoveryConfig`

`stagingPath` is required. There is no runtime default.

The implementation also has fixed constants that you cannot configure through the public API. Live candidates
are capped at `1000`. Flushed names are capped at `2000`. Stale candidates older than twenty four hours with
fewer than two mentions are evicted.

If `stagingPath` points to a directory that does not exist, the package creates it on flush.

### `NudgeConfig`

`turnThreshold` defaults to `10`.

`toolThreshold` defaults to `20`.

When the turn threshold is reached, `recordTurn` resets the counter to zero and returns the memory nudge text.
When the tool threshold is reached, `recordToolCall` resets the tool counter and returns the skill nudge text.

Bad values are not guarded. A threshold of `0` produces a nudge on every call. A negative threshold does the
same. Validate upstream.

### `RelevanceConfig`

`logPath` is required. There is no runtime default.

The tracker holds up to `500` relevance entries in memory. When full, it evicts the least recently updated
entry before adding a new one.

Unknown entities return a neutral score of `0.5`. Known entities with zero surfaced count and positive
referenced count are assigned `1.0`, which the code treats as a strong relevance signal.

If `logPath` points to a missing directory, `flushLog` creates it.

### `SubagentContextConfig`

The interface requires two fields.

```ts
export interface SubagentContextConfig {
  psmDir: string
  budgetTokens: number
}
```

The comments in `src/types.ts` mention a default budget of `3000`, but the actual `buildSubagentContext`
implementation does not apply a default. Pass `budgetTokens` explicitly every time.

`psmDir` must be an absolute or resolvable path to the directory containing persona files such as `codex.md`
or `researcher.md`.

If `budgetTokens` is smaller than the persona file alone, the code truncates the persona content to fit and
drops parent context entirely.

### `WritebackConfig`

The interface requires four fields.

```ts
export interface WritebackConfig {
  psmDir: string
  stagingDir: string
  snapshotDir: string
  maxDeltaBytes: number
}
```

Again, the comment mentions a default `2048`, but the runtime does not fill it in. Pass `maxDeltaBytes`
explicitly.

`psmDir` points to the live persona file directory. `stagingDir` points to pending child writes. `snapshotDir`
holds backups. `maxDeltaBytes` is the absolute size difference allowed between the staged file and the current
persona file.

If `maxDeltaBytes` is too small, almost every meaningful persona update will be rejected. If it is too large,
you lose one of the simplest safeguards against prompt stuffed writebacks.

### `BuildIndexOptions`

`parseYaml` lets you replace the built in minimal parser. Use this if you want full YAML support.

`additionalDirs` and `additionalFiles` extend the scan set beyond `workspace/memory` and root `MEMORY.md`.

Bad paths are ignored quietly because the builder checks `fs.existsSync` before walking or adding them.

### `EntityIndexLoader`

This class takes only `indexPath` in its constructor. There is no config object.

`load()` is synchronous and updates the in memory index, matcher map, and stored mtime when parsing succeeds.

`startWatcher()` sets up an async sixty second interval that checks file mtime. If the file disappeared or
cannot be parsed, the previous in memory index stays in place.

This is good behavior in production. It means a bad rebuild does not wipe out working recall inside a long
lived process.

## The recency system in detail

The recency layer is small but surprisingly opinionated.

It looks only at three days. Offset zero is today, offset one is yesterday, and offset two is two days ago.

Each day has a hard cap before the overall cap is applied. Today can use up to `150` tokens. Yesterday can use
up to `70`. Two days ago can use up to `35`.

The code reads files from `memory/episodic/YYYY-MM-DD.md` using local date formatting. It does not use UTC
calendar boundaries for filenames.

After loading a daily file, it strips frontmatter if present. Then it tries to summarize the body.

For all three days, the first choice is the `TL;DR` section if one exists. If there is no `TL;DR` section, the
code falls back to the first fifteen non empty lines joined into one normalized excerpt.

For today and yesterday, the code also tries to add continuity from the last `Session Handoff` section. Today
gets the whole normalized handoff text appended under the label `Last handoff:`. Yesterday gets only the first
sentence appended under the label `Continuity:`.

If yesterday has no `Session Handoff`, the code falls back to the first bullet or paragraph from the `Key
Events` section and uses that as the continuity line.

Two days ago does not include handoff continuity at all.

This means a well structured episodic file should look like this.

```md
---
entities:
  - SEZ Act
tags:
  - daily
summary: Daily working log for SEZ Act outreach.
priority: normal
---

## TL;DR

Advanced outreach with Dana Chen, rebuilt the entity index, and opened a
new thread on committee timing.

## Key Events

1. Drafted the next SEZ Act outreach memo.
2. Rebuilt `memory/entity-index.json` after updating project files.
3. Noted that Dana Chen can introduce the team to Specgate policy staff.

## Session Handoff

Tomorrow start with the committee timing question, then send the draft to
Dana Chen after one more legal review.
```

If you do not give the recency layer a `TL;DR` and `Session Handoff`, it still works, but it becomes a blunt
excerpt engine instead of a clean continuity system.

## The learning system in detail

### Entity discovery

`EntityDiscoveryManager` is conservative on purpose.

It scans text for two patterns. The first is multi word capitalized names such as `Eastland Arcadia` or
`Foundation for Innovation`. The second is all caps acronyms of length three or more such as `DFC` or `SEZ`.

It filters out a large hardcoded set of common English words and common technical acronyms. That is why `API`,
`HTML`, and `Monday` do not become entity candidates.

It also tracks source. If an entity has only ever appeared in tool output, it does not qualify.

A regular entity qualifies only when it has appeared in at least three turns across at least two sessions and
has appeared in conversation, not just tool output.

An all caps acronym qualifies immediately once it has appeared in conversation.

Qualified entities can be flushed to the staging file as JSONL. Each line looks like this.

```json
{"name":"SEZ","firstSeenSession":"session-123","sessionsSeenIn":["session-123"],"turnCount":1,"source":"conversation","firstSeen":"2026-04-01T23:00:00.000Z"}
```

That staging file is meant for review or for your own promotion workflow. This package does not automatically
add discovered entities into markdown files or rebuild the index.

### Relevance feedback

`RelevanceFeedbackTracker` is the lightest possible signal loop.

Call `recordSurfaced` with the entity ids you injected into the prompt. Call `recordReferenced` with the
subset the model actually used.

The tracker's score is `referencedCount / surfacedCount` when surfaced count is positive.

This is not a ranking model. It is a rough quality signal. That is fine. The real value is in monitoring. If a
group of entities sits near zero for a long time, either the summaries are weak, the entities are too broad,
or your prompt assembly is surfacing context that the model does not need.

### Learning nudges

The nudge manager returns one of two fixed strings.

The memory nudge asks whether important facts or decisions from the conversation are worth saving to memory.

The skill nudge asks whether a reusable skill would help with the type of task the agent has been doing.

The package does not decide where to show these nudges. In most harnesses, append them to the developer or
system prompt on the next turn, or expose them as an internal reminder event. Do not surface them directly to
end users.

## Subagent integration in detail

The subagent path has two halves: context propagation before the child runs, and writeback after the child
finishes.

### Context propagation

`extractAgentId` turns a session key into an agent id. It understands three patterns. A session key starting
with `agent:` uses the second segment as the id. A plain string with no colon is treated as the whole id. Any
other colon containing string falls back to its first segment.

The extracted id must match the safe pattern of letters, numbers, underscores, and hyphens. Anything else
returns `null`.

`loadPsmFile` then resolves `psmDir/<agentId>.md`, validates that the final path stays within `psmDir`, and
returns the file content or `null`.

`buildSubagentContext` combines that persona file with a parent context section wrapped between a `BEGIN
PARENT CONTEXT` line and an `END PARENT CONTEXT` line. Persona content is always preferred over parent context
when budget is tight.

The parent context section can include four fields: active project, active entities, current task, and task
position.

`selectRelevantEntities` ranks active entity names by whether they appear in the task text. If none match, it
falls back to original order. The helper's default max is five, but `buildParentSection` actually asks for up
to ten entities.

A practical integration looks like this.

```ts
import path from 'node:path'
import { buildSubagentContext, ParentContext } from 'agent-memory-kit'

const parentContext: ParentContext = {
  activeProject: 'SEZ Act outreach',
  activeEntityNames: ['Dana Chen', 'Specgate', 'SEZ Act', 'Foundation for Innovation'],
  taskDescription: 'Draft a tight summary for Dana Chen on committee timing',
  taskGraphPosition: 'phase 2 of 4',
}

const childContext = buildSubagentContext({
  config: {
    psmDir: path.join(workspaceDir, 'memory', 'agents'),
    budgetTokens: 3000,
  },
  childSessionKey: 'agent:researcher:subagent:abc123',
  parentContext,
})
```

If the returned value is `null`, there was nothing meaningful to inject. That is not an error.

### Staged writeback

The writeback path is more security sensitive.

A child writes its proposed persona update to `<stagingDir>/<agentId>-<sessionId>.md`.

The parent checks for the staged file with `hasStagedWrite`.

If a staged file exists, the parent can call `validateStagedWrite` directly, or jump to `commitStagedWrite`,
which validates internally.

Validation has three checks.

The first check is frontmatter structure. The staged file must have a first non empty line of `---` and a
closing `---` later in the file.

The second check is size delta. The absolute byte difference between the staged file and the current persona
file must be less than or equal to `maxDeltaBytes`.

The third check is injection markers. The validator rejects role markers such as `system:`, `assistant:`, and
`user:` at line start, several common instruction boundary markers, and HTML comments containing role markers.

If validation passes, `commitStagedWrite` snapshots the current persona file into the snapshot directory using
a timestamped filename, then copies the staged file over the live persona file.

If validation fails, `commitStagedWrite` logs the rejection to `rejected.jsonl` and returns `{ committed:
false }` with a reason.

A full pattern looks like this.

```ts
import path from 'node:path'
import {
  commitStagedWrite,
  hasStagedWrite,
  rejectStagedWrite,
  validateStagedWrite,
} from 'agent-memory-kit'

const config = {
  psmDir: path.join(workspaceDir, 'memory', 'agents'),
  stagingDir: path.join(workspaceDir, 'memory', 'staging'),
  snapshotDir: path.join(workspaceDir, 'memory', 'snapshots'),
  maxDeltaBytes: 2048,
}

function finalizeWrite(agentId: string, sessionId: string, approve: boolean): void {
  if (!hasStagedWrite(config.stagingDir, agentId, sessionId)) {
    return
  }

  const stagingPath = path.join(config.stagingDir, agentId + '-' + sessionId + '.md')
  const currentPsmPath = path.join(config.psmDir, agentId + '.md')

  const validation = validateStagedWrite({
    stagingPath,
    currentPsmPath,
    maxDeltaBytes: config.maxDeltaBytes,
  })

  if (!validation.valid) {
    rejectStagedWrite({
      config,
      agentId,
      sessionId,
      reason: validation.reason ?? 'validation failed',
    })
    return
  }

  if (!approve) {
    rejectStagedWrite({
      config,
      agentId,
      sessionId,
      reason: 'rejected by reviewer',
    })
    return
  }

  commitStagedWrite({ config, agentId, sessionId })
}
```

One more operational note matters. `commitStagedWrite` can still throw on ordinary file system failures
because snapshot and copy operations are not wrapped in a broad catch. Treat validation failures as returned
results, and file system failures as exceptions.

## Tuning guide

You do not tune this package by changing everything at once. Start with the budget knobs, then the decay
knobs, then your file authoring discipline.

### For an 8K context window

In a small context window, aggressive recall can crowd out the real conversation. Start with an entity lookup
token budget around `250` to `350`, a max entity budget around `120` to `180`, and the default recency budget
or slightly less.

Also consider a more aggressive active set. A decay rate of `0.85` and an eviction threshold of `0.08` keep
the conversation focused on the last few turns.

In a tiny window, summary quality matters more than quantity. One crisp summary beats four vague ones.

### For a 128K context window

This is the easiest range. The defaults are already sensible.

An entity lookup budget around `400` to `700` and a max entity budget around `300` to `500` usually work well.
Keep the default decay rate at `0.9` unless your conversations are unusually long.

Use the dynamic budget function exactly as written. This is the context size where its scaling curve makes
intuitive sense.

### For a 1M context window

The trap in a huge window is getting lazy and pasting too much. Do not do that. Large windows still benefit
from selective recall because the model's attention is not free.

Raise the lookup budget and max entity budget carefully, but still prefer dense summaries over giant recall
blocks. Something like a `1000` token raw lookup budget and a `600` to `1000` active selection budget is
usually more than enough.

You can also slow decay a little, perhaps `0.93` to `0.96`, if your tasks naturally revisit entities after
many turns.

### For coding agents

Coding agents benefit from precise project and person recall, but too much background detail is noise. Keep
summaries factual and action oriented. Prefer files about repositories, services, incidents, and maintainers
over broad narrative files.

Use moderate decay so the active set follows the current bug, repo, or service. If the agent jumps between
tasks often, a slightly higher threshold can help old context fall out faster.

### For research agents

Research agents revisit entities after longer gaps. Use a slightly slower decay rate and higher max entity
cap. They also benefit from strong recency continuity because open threads often span days.

Discovery is especially valuable here because new organizations, laws, and people appear constantly.

### For conversational assistants

Conversational agents care most about people, ongoing projects, and recent continuity. Keep recency healthy,
keep summaries human readable, and do not let the entity taxonomy explode into tiny fragments.

A conversational assistant usually wants stricter promotion rules for new entities. The default discovery
thresholds are a good fit.

### Budget tuning heuristics that actually help

If the memory block often looks useful to you but the model ignores it, the problem is usually formatting or
prompt placement, not the index.

If the memory block looks noisy before the model call, the problem is often entity naming, weak summaries, or
too large a lookup budget.

If the memory block misses things you expected, the problem is often stale index data, missing frontmatter, or
inconsistent entity naming.

## Failure modes and debugging

### Stale index

Symptom: a newly written file never shows up in recall.

Cause: the index was not rebuilt, the loader never reloaded it, or the file had no valid frontmatter and
therefore never entered the index.

Fix: rebuild the index, confirm `buildTime` changed, confirm `fileCount` includes the new file, and if you use
a long lived process either restart it or let the loader watcher detect the new mtime.

A good first check is to open `memory/entity-index.json` and search for the expected file path and entity key.

### Missing or broken frontmatter

Symptom: a markdown file exists in `memory`, but the index ignores it.

Cause: the file does not start with `---`, does not have a closing `---`, or the relevant frontmatter fields
are malformed.

Fix: validate the first lines of the file. Keep the schema flat unless you are using a custom parser. Make
sure `entities` and `tags` are arrays, not comma separated strings.

### Entity explosion

Symptom: lots of irrelevant recalls for ordinary names, short tokens, or concepts that appear everywhere.

Cause: your entity taxonomy is too broad, or the display names produce single token matches that are common in
your domain.

Fix: use more specific canonical names, split ambiguous files, lower the raw lookup budget, or add your own
alias handling outside core. Also inspect whether a noisy entity has too many files attached to it.

### Budget exhaustion

Symptom: recall results exist, but very few or none survive into the final prompt block on long conversations.

Cause: `computeEntityBudget` is correctly shrinking the active budget because prompt occupancy is high, or the
raw lookup lines are too verbose for the available budget.

Fix: shorten summaries, lower the raw lookup budget so fewer lines are considered, or move some other prompt
material out of the hot path. In a very crowded prompt, memory should lose to the active conversation.

### Weak recency continuity

Symptom: recency returns empty output or ugly excerpts.

Cause: missing `memory/episodic` files, bad filenames, no `TL;DR` section, or no `Session Handoff` section.

Fix: standardize daily files. Use local date filenames. Add `TL;DR` and `Session Handoff` sections every day.

### Writeback rejections

Symptom: child persona updates keep getting rejected.

Cause: invalid frontmatter, an over strict `maxDeltaBytes`, or blocked injection markers in the staged file.

Fix: inspect `rejected.jsonl`, run `validateStagedWrite` directly during debugging, and compare staged size to
current persona size. If the write is legitimate, raise `maxDeltaBytes` to a value that reflects real persona
change sizes.

### Platform specific staging filename issues

Symptom: writeback works on macOS or Linux and fails on Windows.

Cause: the staging file name includes the raw `sessionId`, and the current validation pattern allows colons.
Colons are legal in many session ids but not in Windows filenames.

Fix: normalize session ids before using the writeback path if you need full cross platform support, or keep
the whole subsystem on a POSIX environment. This is a real edge case in the current implementation.

### Silent loss of fields during indexing

Symptom: a file is indexed, but tags or related links are missing.

Cause: the built in parser did not understand the frontmatter shape.

Fix: flatten the schema or supply a custom YAML parser through `BuildIndexOptions.parseYaml`.

## Testing strategy

A memory system should be tested like infrastructure, not like marketing. You want file level tests, request
lifecycle tests, and outcome metrics.

### Unit tests worth writing immediately

Start with index construction tests. Given a workspace fixture, build the index and assert on `fileCount`,
entity keys, summaries, priorities, and related links.

Add lookup tests. Given a small synthetic index, assert that `lookupEntities` returns the expected files in
the expected order and respects the token budget.

Add active entity tests. Mention entities at known turns, then assert on the weights returned by `getActive`,
on `prune`, and on hard cap behavior.

Add recency tests. Create episodic fixtures with and without `TL;DR`, `Session Handoff`, and `Key Events`,
then assert on the final recency text.

Add discovery tests. Feed in candidate names across sessions and assert that qualification happens exactly
when it should, and never for tool output only candidates.

Add writeback tests. Check acceptance for clean staged writes and rejection for missing frontmatter, oversized
deltas, and blocked injection markers.

### Integration tests that catch real regressions

Simulate a full request.

Create a workspace fixture with a built index and three episodic files. Send a user message that should match
two entities. Confirm that the final memory block contains the right recency line and the right entity lines.
Then feed a response that mentions one surfaced entity and confirm the relevance score moves in the right
direction.

Simulate a memory write followed by an index rebuild. Confirm that the new file becomes discoverable without
changing anything else.

Simulate a child session. Build child context, stage a persona write, validate it, commit it, and confirm a
snapshot exists.

### Metrics that tell you whether the integration is healthy

Track recall hit rate. This is the fraction of turns where entity lookup finds at least one match.

Track surfaced to referenced ratio. If surfaced entities are rarely referenced, your selection is noisy.

Track average memory block size. If it grows over time, prompt quality can quietly decay.

Track discovery promotion rate. If it is zero for months, your taxonomy may be too rigid or your conversations
may not have enough repeated novelty. If it is very high, your filter may be too permissive.

Track writeback rejection reasons. A flood of size delta rejections points to bad thresholds. A flood of
injection rejections may point to a child agent that is stuffing system shaped text into persona files.

### What good looks like

Good recall feels boring. The right file shows up when it should. The model uses the surfaced context often
enough that you can measure it. The memory block stays small. Daily continuity feels coherent. New entities
show up in staging once they are clearly real. Child persona updates are rare, reviewable, and mostly clean.

Bad recall feels loud. Too many lines. Too little signal. Random names from old threads. Missing files that
you know exist. Child writebacks that feel unsafe.

If you are unsure which state you are in, sample ten real turns. Read the memory block before the model call.
You can usually tell in five minutes whether the system is helping or just taking up space.

## A practical rollout plan

If you are bringing this into an existing agent, do not enable everything on day one.

First, ship index building, loading, and passive recall. Confirm that the memory block is sane.

Second, add active entities and dynamic assembly. Confirm that long running conversations stay focused.

Third, add recency. Confirm that daily continuity improves without flooding the prompt.

Fourth, add relevance feedback. Watch the surfaced versus referenced ratio for a week.

Fifth, add discovery staging. Review staged entities before promoting any of them.

Sixth, add subagent context and then staged writeback only after you trust your review flow.

This order matters because each layer builds on the last one, and it keeps your debugging surface small.

## Appendix: exact public exports

At the package root, the library exports the shared types plus the most important runtime functions and
classes.

The recall exports are `lookupEntities`, `buildMatchers`, `escapeRegex`, `EntityIndexLoader`,
`ActiveEntitiesSet`, `computeEntityBudget`, `selectEntities`, `detectTopicShift`, `RecencyContextCache`, and
`getRecencyContext`.

The learning exports are `EntityDiscoveryManager`, `LearningNudgeManager`, and `RelevanceFeedbackTracker`.

The index exports are `parseFrontmatter`, `buildEntityIndex`, and `writeEntityIndex`.

The subagent exports are `loadPsmFile`, `extractAgentId`, `selectRelevantEntities`, `buildSubagentContext`,
`hasStagedWrite`, `validateStagedWrite`, `snapshotPsm`, `commitStagedWrite`, `rejectStagedWrite`, and
`logRejection`.

Those are the pieces you need. Everything else is your harness.

## Final advice

Treat this package as a deterministic memory kernel, not as magic.

If you feed it disciplined files, clean entity names, short truthful summaries, and good hook placement, it
will make your agent feel grounded.

If you feed it messy files and vague metadata, it will surface that mess with great confidence.

The good news is that this is one of the few memory systems where the fixes are legible. You can open the
markdown file, improve the summary, rebuild the index, and immediately feel the difference.
