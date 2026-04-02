# Architecture

This document is a technical walkthrough of how data moves through agent-memory-kit, what each component does, and where the integration boundaries sit. Read the README first if you are not yet familiar with the core concepts. The target audience is an engineer integrating the kit into an existing agent framework, or anyone who wants to understand the implementation well enough to extend or modify it. The writing assumes you are comfortable with TypeScript, understand what a regular expression is, and have some intuition about how LLM context windows work. Nothing in here requires a computer science degree, but the details matter and I try not to gloss over them.

## What the kit is and is not

The kit owns the entity index, the fast string-matching recall path, the active entity tracker, the recency cache, the learning feedback loop, and the subagent memory coordination layer.

It does not own your vector store, your file system layout conventions, your session tracking logic, or your LLM provider. Those are integration points that you supply.

The kit ships as a TypeScript library with a clean public API surface. The scripts in the repository are CLI wrappers around library functions, not core logic. If you are using the kit in a Node.js or Deno project, you import from the package and call the functions directly. If you are using the CLI scripts, they handle the wiring for you but the underlying behavior is identical.

The library has no required external services. It does not connect to a database, a message queue, a Redis instance, or any cloud storage API. Everything lives on the local file system.

This makes the kit straightforward to run, debug, and reason about. It also means the integration points with your framework are explicit and limited: the host framework calls the kit's library functions, the kit reads and writes files, and the host framework decides what to do with the results. There is no side channel, no background daemon, no event bus. If something is not working, you can trace it with ordinary file system tools and ordinary JavaScript debugging.

The kit does not implement vector search or BM25 keyword search engines directly. Those live in the host framework's database layer. What the kit does provide is the hybrid merge pipeline that combines raw vector and keyword results with configurable weights, applies temporal decay to privilege recent memories, and runs MMR diversity re-ranking to prevent near-duplicate results. It also provides a fast, cheap, rule-based string-matching layer that runs on every inbound message without requiring a round-trip to a vector database. If your framework does not use a vector store at all, the string-matching layer is still useful. If your framework already has very fast semantic search, the string-matching layer adds marginal value for entity recall but still brings the active entity tracking and recency context.

## The four data paths

Memory in this system moves along four distinct paths. Each path has different latency requirements, different owners, and different consequences for failure. Understanding which path a given operation belongs to matters because the error handling, retry logic, and performance expectations are different for each.

### The write path

The write path is where the agent creates new memory content during a session. The agent writes markdown files with YAML frontmatter in real time as things happen. A typical write might be an episodic log entry recording what occurred in the current session, a people profile update when a new contact is mentioned, a project note when a milestone is reached, or a decision record when a significant choice is made.

The agent writes the content and the frontmatter while the context is fresh, which is when memory encoding is most reliable. The host framework that runs the agent then indexes those files into whatever vector store it uses. The kit does not handle that embedding step. It assumes that when a file exists on disk with correct frontmatter, the indexer will pick it up before the next nightly rebuild.

If your framework does not use a vector store at all, you can skip the indexing step entirely and rely solely on the string-matching recall path, though this means semantic search will not be available as a fallback.

### The read path

The read path splits into two separate mechanisms that serve different purposes.

Active search is the case where the agent explicitly calls memory_search with a query string. That query goes to the host framework, which runs vector and BM25 keyword searches, then feeds the raw results into the kit's hybrid merge pipeline. The pipeline merges results with configurable weights (default 60% vector, 40% BM25), applies temporal decay with a configurable half-life, and runs MMR diversity re-ranking before returning the top results. The kit provides the merge, decay, and reranking logic; the host provides the actual search backends.

Passive recall is the case where an inbound message arrives and the system proactively surfaces relevant context without the agent asking for it. That is where the kit operates. The system runs fast string matching against the entity index, assembles matching entity summaries, optionally traverses one-hop related files, and injects the assembled block as a passive context addition to the system prompt. The budget for this block is configurable but defaults to 400 tokens.

The distinction between active and passive recall matters because passive recall runs on every inbound message, which means it must be fast and cheap. Active search can afford to be slower because it is triggered deliberately by the agent.

### The maintenance path

The maintenance path runs on cron schedules and touches no new content. This is an important constraint. The first version of this system had multiple concurrent writers that all wrote to the same files on different schedules with no coordination. The result was duplicates, conflicts, and endlessly growing files. A week of that setup produced episodic files with hundreds of duplicate entries, a MEMORY.md that was 10x larger than it needed to be, and project trackers that contradicted each other.

The fix was to separate content creation from content maintenance entirely. The agent writes content in real time. Crons exist only for cleanup, formatting, and structural hygiene. One writer per file. No cron creates new content.

Nightly at 9:30pm an episodic cleanup job deduplicates entries, fixes date formats to YYYY-MM-DD, adds missing priority emojis (red for critical, yellow for notable, green for info), and moves any files misplaced in the memory root to their correct subdirectories.

Nightly at 10:00pm the entity index builder runs as a pure deterministic script with no LLM involved. Also at 10:00pm the project dashboard refreshes, updating active.md with status changes from today's episodic file, marking completed items, and flagging items not updated in 7 or more days.

Weekly at 3:00am a deeper maintenance pass handles structural hygiene, compresses verbose MEMORY.md entries, removes duplicates, archives completed projects, and creates stub profiles for new contacts mentioned three or more times in the last week's episodic files. The weekly pass also verifies the index if you maintain a separate index document. Log what was done to memory/archive/maintenance-log.md.

### The subagent path

The subagent path coordinates memory between an orchestrator agent and its children. When a subagent spawns, the context engine injects the PSM persona file and a summary of the parent's active state into the child's context. When a subagent completes and wants to update its own persona file, any updates go into a staging area and go through a validation pipeline before the parent commits them to the live memory store.

This staged approach prevents subagents from corrupting memory. The parent maintains control. The staging directory, snapshot directory, and PSM directory are all integration points that the host framework configures.

## Entity index

The entity index is a JSON file generated by scanning every markdown file in the memory directory and in MEMORY.md at the workspace root. The scan extracts YAML frontmatter and builds six maps.

entities maps lowercase entity names to arrays of file paths where they appear. entityDisplayNames maps those same lowercase keys back to the original capitalization the agent used when writing the file. tags maps tag strings to file paths. summaries maps file paths to their summary text. priorities maps file paths to their priority string. related maps file paths to arrays of related file paths.

The index is case-insensitive for matching but preserves the original capitalization for display. This design prevents a real problem: if the agent writes "specgate" in one file and "Specgate" in another, a case-sensitive index would treat them as separate entities. A case-insensitive index with original casing stored separately fixes this without losing the capitalization the agent preferred. When the entity is displayed to the agent or included in recall output, the original form is used. When matching against incoming text, the lowercase form is used.

The index also tracks tags separately from entities. An entity is a proper noun or acronym that refers to a specific thing, like a person, project, company, policy, or location. A tag is a categorical label like "policy" or "economic" that classifies a file without naming a specific entity. Tags are matched by the recall pipeline using the same string-matching approach as entities, but they are stored in a separate map so that the host framework can use them differently if needed, for example to filter search results by category.

### Frontmatter conventions

Here is what frontmatter looks like on a real file. This example is from a policy-related memory file.

```
---
entities:
  - SEZ Act
  - Eastland Arcadia
  - Foundation for Innovation
tags:
  - policy
  - economic
  - international
summary: The SEZ Act enables designated economic zones with tax incentives and regulatory relief for qualifying businesses. Eastland Arcadia has applied for zone designation under the Act.
priority: high
related:
  - memory/projects/active.md
  - memory/people/alex.md
---
```

The summary field is the text that gets included in recall results when the file matches an entity query. It should be a brief description of what this file is about, enough context for the agent to understand why this file was surfaced without having to read the full content.

The priority field controls sort order during entity lookup. Files marked high appear before normal-priority files, and normal before low.

The related field lists other memory files that are connected to this one, enabling one-hop traversal during recall. One-hop traversal means that when a file matches an entity query, the system can also include summaries from up to two files listed in its related field, within the remaining token budget.

### The index builder

The builder in build-index.ts runs a zero-dependency YAML parser that handles the key-value pairs, arrays, and quoted strings that this frontmatter convention uses. It does not handle anchors, aliases, complex nested structures, or multi-document YAML.

For frontmatter that uses those features you can inject a full parser via the parseYaml option on buildEntityIndex. The option accepts any function that takes a string and returns a Record<string, unknown>. If you use a parser like js-yaml in your integration, you would pass yaml.load to the builder.

The index builder skips files that have no frontmatter or where the frontmatter cannot be parsed. If the file is unreadable the builder skips it silently. These failures do not propagate. If one file in a directory fails to parse, the builder continues with the rest.

The builder is deterministic and fast. A workspace with a few hundred files rebuilds in milliseconds. A workspace with a few thousand files takes tens of milliseconds. The dominant cost is reading files from disk and parsing frontmatter.

The builder is called by a nightly cron script but can also be invoked on demand after a bulk write operation, which some integrations do as part of their write acknowledgment flow.

## The recall pipeline

When an inbound message arrives and the system needs to surface relevant memory without an explicit search query, the recall pipeline executes in six stages. Each stage is a separate component with a specific responsibility. Understanding the stages individually makes it easier to reason about performance, debug unexpected behavior, and decide where to customize for your integration.

### Stage 1: Index loading

The EntityIndexLoader reads entity-index.json synchronously on startup and builds the regex matchers for all entities. The loader optionally starts a 60-second polling watcher that reloads the index when the file's mtime changes.

This is useful in development or in integrations where the index is rebuilt frequently during a session. In production with a nightly rebuild schedule, the watcher may be unnecessary.

If the index file does not exist or cannot be parsed, the loader leaves the in-memory index as null. The recall pipeline detects this and falls back to the host framework's semantic search.

### Stage 2: Entity lookup

The lookupEntities function takes the incoming message text and runs fast string matching against every entity in the index.

Each entity has a regex pattern built with word-boundary awareness. The pattern uses \b word boundaries when the entity term starts and ends with word characters, and uses lookahead and lookbehind assertions for whitespace boundaries when it does not. This matters for entities like C++ and Node.js.

The word boundary \b matches between a word character and a non-word character. In "C++", the plus signs are non-word characters, so \b at the start and end would not match correctly because the characters before and after the "C" are not word boundaries in the expected way. The boundary-aware pattern uses (?<=\s|^) at the start and (?=\s|$) at the end in those cases, which correctly matches before and after whitespace or string boundaries.

The minimum entity length is two characters, which filters out single-character entity names that would match too frequently and produce noise.

The lookup tests the message against every entity pattern and collects matching file paths. If the same file matches multiple entities, all of those entity IDs are recorded for that file. This matters for the sort order in the next stage.

### Stage 3: Sorting and budgeting

The results get sorted first by priority, with high before normal before low. Within each priority band, files that matched more distinct entity names rank higher.

This means that if an incoming message mentions both "Eastland Arcadia" and "SEZ Act", and a file has both of those entities in its frontmatter, it ranks above a file that only mentions one of them.

The lookup then accumulates results within the token budget. For each selected file, it includes up to two related files pulled from the related field in frontmatter. Related summaries are included within the same budget, and if adding a related summary would exceed the budget, that related summary is skipped rather than causing an overrun.

If no entities match the message, the system signals that it should fall back to whatever semantic search the host framework provides.

### Stage 4: Active entity tracking

Every entity that appeared in the lookup results gets its weight reset to 1.0 at the current turn and its lastMentionTurn marker advances to the current turn.

Entities that were mentioned in earlier turns but not in this message decay according to the exponential formula described in the next section.

The set then prunes any entity whose weight has fallen below 0.05 and enforces the hard cap of 200 entities by evicting the lowest-weight entry when exceeded.

The host framework calls prune() on its own schedule, typically once per turn or once per message.

### Stage 5: Dynamic assembly

The computeEntityBudget function determines how much of the entity budget to actually spend given current context pressure.

Below 75 percent context usage the function returns the full maxEntityBudget. Between 75 and 90 percent usage it scales linearly down to 25 percent of maxEntityBudget. At 90 percent and above it returns the minimum, 25 percent.

The selectEntities function then takes the ranked entity results from stage three and the active weights map from stage four. It builds a list of results that match at least one entity in the active set, preferring those with higher weights, sorts by weight descending, and truncates at the computed budget.

The detectTopicShift function compares the entity IDs from the previous turn against the current turn's matched IDs. If three or more new entities appear that were not present in the previous turn, it returns true, signaling to the host that the conversation has moved to a new topic.

### Stage 6: Recency context

The RecencyContextCache supplements the entity results with a summary of recent episodic activity. The cache reads the episodic files for today, yesterday, and two days ago.

For each day it extracts the TL;DR section if present, otherwise the first 15 meaningful lines as a fallback. For today and yesterday it appends the last session handoff if one exists. For yesterday specifically, if no handoff exists it falls back to the first key event bullet as a continuity anchor.

Token budgets per day are 150 for today, 70 for yesterday, and 35 for two days ago. The cache tracks file modification times and reloads only files that have changed since the last call to refresh().

### The assembled block

The assembled output from all six stages concatenates into a single passive recall block that the host framework injects into the system prompt. The block is plain text with markdown formatting. The host framework controls where in the system prompt it appears and what labels or framing text surround it.

## Active entity decay

The active entities set tracks which entities are currently relevant to the running conversation using exponential decay weighting. This is the mechanism that allows the system to know, at any point in a conversation, which entities from earlier in the session are still active versus which have faded from relevance.

When an entity is mentioned its weight resets to 1.0 and its lastMentionTurn marker advances to the current turn. Between mentions, the weight decays according to the formula weight equals 1.0 times decayRate raised to the power of currentTurn minus lastMentionTurn.

With the default decayRate of 0.9, an entity mentioned on turn 10 has weight 0.9 on turn 11, 0.81 on turn 12, 0.729 on turn 13, 0.656 on turn 14, and so on. By turn 30 the weight has decayed to approximately 0.04, which is below the default eviction threshold of 0.05.

An entity that was mentioned 30 turns ago but never since would likely be evicted on the next prune call, assuming the set is at or near capacity.

This decay curve means that an entity mentioned four turns ago has weight around 0.66, which is still quite high. An entity mentioned ten turns ago has weight around 0.35, which is moderate. An entity mentioned twenty turns ago has weight around 0.12, which is low.

The decay is exponential, so the difference between recent and slightly older mentions is smaller than the difference between slightly older and much older mentions.

### The eviction threshold

The eviction threshold is not a cliff. Entities below 0.05 are removed during prune(), but prune() is not called automatically on every turn.

The host framework decides when to invoke it based on the observed performance characteristics of the conversation. In short conversations, prune() might never be called and the full set of mentioned entities is maintained throughout. In long conversations, prune() might be called every few turns to keep the set small and the active entities meaningful.

There is a tradeoff here. Calling prune() frequently keeps the active set small and focused, but risks removing an entity that has decayed below the threshold but will be mentioned again soon. Calling it infrequently keeps more options available but makes the active set less discriminative.

### The hard cap

The hard cap of 200 entities is enforced differently. It is enforced immediately when mention() is called, before the weight is set for the newly mentioned entity.

If adding a new entity would exceed the cap, the system finds the entity with the lowest current decayed weight, excluding the one just mentioned, and removes it first. This ensures that the set never grows beyond the cap even when the host framework never calls prune().

### Serialization

The set is serializable. Call serialize() to get a plain object with the entity records and config. Pass that object to deserialize() to restore state.

When deserializing, the lastMentionTurn values are restored and decayed weights are recomputed from them rather than storing raw weights. This means that if you serialize the set at the end of a session and deserialize it at the start of the next session, the decay calculation resumes from the stored turn numbers.

If a session ends on turn 50 and the next session starts, the decayed weights will reflect the time that has passed since the last mention, whether that was 10 minutes or 10 hours.

There is an implicit assumption here that the session boundary is meaningful for decay. If you are running very short interactions where each message is a separate session, the decay might not have time to matter. If you are running long marathon sessions, the decay matters a great deal.

## Dynamic assembly

The computeEntityBudget function takes three arguments: the configured token budget (the total token budget for the recall block), the current token count (how many tokens the host framework estimates are currently used in the conversation context), and the maxEntityBudget (the upper bound on entity spending that the integration has configured).

### The scaling curve

Below 75 percent context usage the function returns the full maxEntityBudget. Between 75 and 90 percent usage it scales linearly from 100 percent of maxEntityBudget down to 25 percent of maxEntityBudget. At 90 percent usage and above it returns 25 percent of maxEntityBudget.

The linear interpolation is straightforward. If usage is at 75 percent, the fraction of the way through the scaling range is 0, and the factor is 1.0. If usage is at 90 percent, the fraction is 1.0, and the factor is 0.25. If usage is at 82.5 percent, which is halfway between 75 and 90, the factor is halfway between 1.0 and 0.25, which is 0.625, so the returned budget is 62.5 percent of maxEntityBudget.

The formula in code is t equals (usage minus 0.75) divided by 0.15, and factor equals 1.0 minus t times 0.75, which gives the same result.

### The intuition behind the curve

The intuition behind this curve is that when the conversation context is mostly empty, there is no cost to surfacing a lot of entity context. The agent has room and the information might be useful. As the context fills up, the cost of entity context grows because every token added displaces something else. The system progressively narrows what it surfaces. At near-capacity, the system surfaces only the highest-weight entities, typically just those mentioned in the last few turns.

### selectEntities

selectEntities takes the ranked entity results from the lookup phase and the active weights map built by the active entities set. It builds a list of results that match at least one entity in the active set, recording the maximum weight found for each result.

For results that carry a structured entityId from the lookup phase, it checks whether that ID is in the active set directly. For results that do not have a structured entityId, it falls back to a case-insensitive boundary match against the rendered result text, which is the markdown line including the file path and the summary.

This fallback handles cases where the recall result came from a related file traversal rather than a direct entity match. The list sorts by weight descending and then truncates at the computed budget. The function returns the selected results in their new sorted order.

### Topic shift detection

detectTopicShift compares the entity IDs from the previous turn against the current turn's matched IDs. It counts how many current IDs were not present in the previous set. If that count reaches the threshold, which defaults to 3, the function returns true.

The threshold of 3 was chosen because it is large enough to avoid spurious triggers from minor topic variations within a single conversation thread, but small enough to detect genuine topic changes like switching from discussing one project to another.

If the threshold were 1, any single new entity mention would trigger a topic shift, which would fire too often. If the threshold were 10, only major topic changes would trigger it.

The host framework uses this signal to decide whether to reset the active entities set, narrow it, or flag that the conversation has moved to a new topic.

## Recency context

The RecencyContextCache manages the three-day episodic summary tier. This is the tier that keeps the agent aware of recent activity without requiring it to search for it.

The cache does not assume any particular episodic file naming convention beyond YYYY-MM-DD.md in the memory/episodic subdirectory. The host framework can place episodic files anywhere as long as they follow this naming pattern and live within the workspace directory passed to the cache constructor.

### Initial load and refresh

On first construction the cache is empty. The host calls refresh() to load summaries from disk. The refresh is idempotent and can be called multiple times without side effects.

Subsequent calls reload only files whose modification time has changed since the last refresh, so the cost of refresh() after the first call is typically just three stat() calls to check modification times. Only if a file has changed does it read and parse the content.

### getContext and budget allocation

getContext() iterates over the three day specs in order, today first. For each day it checks whether the cached file's modification time matches what was last read. If the file has not changed since the last refresh, the cached summary is used without disk I/O. If the file has changed, it reads the new content, rebuilds the summary, and updates the cache.

The function accumulates day summaries within the token budget, prioritizing today, then yesterday, then two days ago. The function returns null if no summaries are available, which happens when none of the episodic files exist yet. This is expected in a brand-new workspace.

### Summary extraction

buildDaySummary is the core extraction logic. It strips the frontmatter from the file content, then searches for a TL;DR section under a heading matching the label. The heading regex matches "## Today" and "## Today:" with or without trailing punctuation, and similarly for "## Yesterday" and "## 2d ago".

If a TL;DR section exists, the content between that heading and the next heading is extracted and normalized with whitespace collapsed to single spaces. If no TL;DR section exists, the function falls back to the first 15 non-empty lines as a rough content summary. The fallback is crude but better than returning nothing.

### Handoff and continuity

For days that have includeHandoff set to true, the function appends the last occurrence of a Session Handoff section. Finding the last handoff rather than the first is intentional. In episodic files, the last handoff contains the state that was handed off to the next session, which is more relevant than earlier handoffs.

For today, the handoff text is appended directly as "Last handoff:" followed by the content. For yesterday, if a handoff exists it is appended as "Continuity:" with the first sentence only, as a lightweight anchor that tells the agent where the previous session left off without being verbose.

If yesterday has no handoff section but has a Key Events section, the function extracts the first bullet point or paragraph from that section as the continuity anchor instead.

This design prioritizes explicit handoff notes while gracefully falling back to inferred continuity from what was logged in key events.

## The learning feedback loop

The learning module watches conversation text over time and feeds signals back into entity selection and memory hygiene. It does not modify the entity index directly. It stages qualified candidates for review, tracks relevance scores, and emits nudge prompts, leaving the actual index update and skill creation decisions to the agent or the host framework. The loop is closed by the host framework, not by the kit itself.

### Entity discovery

Entity discovery runs as a rule-based scanner over each turn's text. It is deliberately not a semantic model. Semantic models are expensive, require API calls, and can hallucinate entity names. Rule-based matching is fast, deterministic, and explainable.

The scanner looks for two patterns that indicate proper nouns or specific designations. Multi-word proper nouns matching sequences like "Eastland Arcadia" or "Foundation for Innovation" are detected with a regex that allows lowercase connector words like for, of, and, and the in the middle but not at the boundaries. This means "Eastland Arcadia and Foundation for Innovation" does not collapse into a single entity, which would be wrong. The regex also does not match sequences that start or end with lowercase connectors.

Single-word all-caps acronyms three or more characters long, like DFC or SEZ, are detected separately with a different regex that requires at least three characters.

The scanner filters out a hardcoded list of common English words like The, This, That, What, When, Where, How, and hundreds of others that would match the capitalization pattern but are not proper nouns. It also filters out a list of common technical acronyms like URL, API, HTML, JSON, HTTP, HTTPS, AWS, GCP, SQL, DOM, and many more. These lists are not exhaustive but cover the common false positives that would otherwise dominate.

### Source tracking and qualification

An entity candidate is tracked across sessions and turns. It accumulates a turn count and a set of session IDs where it appeared. Source tracking is critical here. The discovery manager distinguishes between mentions in actual conversation turns and mentions that appeared only in tool output.

Tool output mentions are tracked internally for context but they do not count toward qualification. An entity that only ever appears in tool output, never in what the agent actually said or was told by a human, does not belong in the index.

The distinction matters because tool output is often boilerplate that mentions entity names without them being the focus of the conversation. "The file at memory/projects/active.md was updated" is tool output. "We should work on Eastland Arcadia" is conversation.

A candidate becomes eligible for the index when it has appeared in three or more turns across two or more sessions, and at least one of those appearances was in a conversation turn. All-caps acronyms qualify with a single conversation appearance, because an acronym that the agent or human used even once is worth surfacing.

When a candidate qualifies, it flushes to a staging JSONL file for review before the host framework incorporates it into the entity index. This staging step is intentional. It prevents a one-off mention from polluting the index and allows the host or a human to review what the discovery system found before it becomes active.

### Discovery caps and eviction

The discovery manager enforces three caps.

The live candidate set caps at 1000 entries. When that limit is reached, the oldest candidate by firstSeen timestamp is evicted before a new one is added. This is FIFO eviction, not LRU. The age-based eviction means that a candidate that appeared recently but has not yet qualified stays in the set longer than an older candidate with the same appearance count. This was a deliberate choice to avoid evicting candidates that are still being actively discovered.

The flushed names set caps at 2000 entries to prevent unbounded growth of the staging log file. When that limit is reached, the flushed names set is cleared entirely. This is safe because flushed names are already on disk in the staging file, and the host framework's review process can re-qualify them if needed.

Stale candidates that have been around for more than 24 hours with fewer than two turns are evicted during each scan, which keeps the candidate set focused on entities that are actively appearing rather than noise from a one-time mention weeks ago.

### Relevance feedback

Relevance feedback tracks how often surfaced entities are actually referenced by the model later. When the recall pipeline surfaces an entity in context, the tracker records a surfaced event. When the model later produces output that references that entity, the host framework calls recordReferenced with the entity IDs from that output.

The score is referenced count divided by surfaced count. An entity that surfaces often but is never referenced scores low. An entity that surfaces rarely but always gets referenced when it does scores high. An entity that was never surfaced but the model reached for independently scores 1.0, because the recalcScore function treats referenced-but-never-surfaced as a signal that the model found it valuable on its own.

Unknown entities default to 0.5, which is the neutral midpoint. This default matters because it means an entity that has only been surfaced once but not yet referenced is treated as equally likely to be relevant as irrelevant, rather than being treated as irrelevant immediately.

The tracker caps at 500 entries. When that limit is reached, the entry with the oldest lastUpdated timestamp is evicted before a new entry is added. The eviction strategy is LRU based on lastUpdated, not lastReferenced. This means that an entity that was surfaced and referenced recently will survive longer than one that was surfaced a long time ago and never referenced.

The tracker appends mutations to a JSONL log file on flush, creating the parent directory if needed. The log is append-only and contains action type, entity ID, and timestamp for each mutation. The host framework can use this log for auditing or for rebuilding state if needed.

### Learning nudges

Learning nudges emit gentle prompts when the agent has been working for a while without writing to memory or without using an existing skill. The nudge manager tracks turns and tool calls per session. Each session maintains independent counters.

After 10 turns without a memory write, which is configurable via turnThreshold, the manager emits the text "Consider: any important facts or decisions from this conversation worth saving to memory?" After 20 tool calls without a skill invocation, also configurable via toolThreshold, it emits "Consider: would a reusable skill help with this type of task?"

The counters reset when the respective action occurs. A memory write resets the turns-since-memory-write counter to zero. A skill invocation resets the tool-calls-since-skill-use counter to zero.

Nudges are suggestions, not requirements. The host framework decides whether and how to surface them to the agent. Some integrations display them as system messages. Others log them and surface them during heartbeat checks. The kit does not enforce any particular delivery mechanism.

The nudge manager caps at 1000 sessions. When that limit is reached, it evicts the session with the oldest lastTouched timestamp before adding a new entry. This LRU-style eviction ensures that active sessions are maintained while sessions that ended days ago are cleaned up. The cap of 1000 sessions is generous enough that most integrations will never hit it.

## Subagent support

The subagent module handles two concerns that arise when an agent framework uses hierarchical agents: injecting the right context when a subagent spawns, and safely committing any memory updates the subagent wrote during its session.

The module is designed around the assumption that subagents are untrusted from a memory-integrity standpoint. They can produce useful work, but they should not be able to corrupt the memory store without review.

### Context injection

buildSubagentContext assembles the context block for a newly spawned subagent. It starts by extracting the agent ID from the child session key using a format-aware parser.

The parser handles keys like "agent:codex:subagent:uuid" where the second segment after the agent: prefix is the agent ID. It also handles keys like "agent:gemini:discord:channel:123" where the second segment is the agent ID. For keys with no colons, it uses the whole string as the agent ID. For keys with an unknown format, it uses the first segment.

The parser validates that the extracted ID contains only alphanumeric characters, hyphens, and underscores, returning null for any malformed key that could enable path traversal. This validation is belt-and-suspenders: the agent ID should already be validated by the framework that created the session key, but checking again prevents a whole class of path traversal vulnerabilities if the framework has a bug.

With the validated agent ID, the function loads the PSM persona file from memory/agents/<agentId>.md if it exists. The PSM file contains instructions that define the subagent's role, personality, and constraints. It is distinct from the parent context section. The PSM is what the subagent is. The parent context is what the subagent needs to know about the current situation.

The function then builds a parent context section containing the active project name, the top entities from the parent's active set ranked by relevance to the task description, the current task description, and the task's position in the graph if this is part of an autonomous plan. The selectRelevantEntities helper prefers entities whose names appear in the task description, so if the parent is working on a task that mentions "Specgate", the Specgate entity ranks higher in the list passed to the subagent even if other entities have higher decay weights. If the task description does not mention any entity from the active set, the helper falls back to returning the top entities by decay weight.

The function combines the PSM and parent context with budget enforcement. The PSM takes priority. If the PSM alone exceeds the budget, it is truncated to fit. The parent context fills whatever remainder is available, and is also truncated if needed. This design reflects the observation that a subagent without its PSM is operating without identity, while a subagent without parent context is operating without situational awareness. Identity matters more, so it gets the budget first. The function returns the combined string or null if nothing is available to inject.

### Staged writeback

The staged writeback pipeline validates and commits PSM updates that a subagent wrote during its session. When a subagent wants to update its own PSM file, it writes to a staging location rather than directly to the live file.

The staging file is named <agentId>-<sessionId>.md and lives under the staging directory. The session ID is included in the filename so that multiple subagent sessions for the same agent can stage writes concurrently without colliding. The session ID is validated to allow only colons, periods, hyphens, and alphanumerics, which prevents path traversal through the filename itself.

The commitStagedWrite function runs the staged file through three validation checks.

First, it verifies that the file contains valid YAML frontmatter with an opening --- on the first non-empty line and a closing --- somewhere after. A file without frontmatter is rejected.

Second, it computes the byte-size delta between the staged content and the current live file and rejects writes where the delta exceeds maxDeltaBytes, which defaults to 2048. This prevents a subagent from writing an arbitrarily large file that could consume disk space or encode malicious content.

Third, it scans the content for prompt injection patterns. The function normalizes the content to NFKC Unicode form before checking, which collapses common Unicode tricks like fullwidth characters that are sometimes used to evade naive pattern matching. It checks for role markers like "system:" and "assistant:" at the start of a line, which would be an attempt to override the subagent's instructions. It checks for injection boundary markers like <<< and >>>, [INST] and [/INST], <|im_start|> and <|im_end|>, and </s>, which are used by various LLM providers to delimit messages. It checks for HTML comment injections containing role markers. If any of these checks fail, the function logs the rejection to a rejected.jsonl file in the staging directory and returns without modifying the live file.

Before committing a valid write, the function calls snapshotPsm to back up the current live PSM file to the snapshot directory. Snapshots are named with a timestamp so that multiple snapshots can coexist and the host can choose how long to retain them. The timestamp format replaces colons and periods with hyphens to produce a valid filename. If the live PSM file does not exist yet, snapshotPsm returns null and the commit proceeds without a backup. The commit itself copies the staged file over the live PSM file using the file system's copy operation. If the staging file does not exist, validation fails before any write occurs.

rejectStagedWrite is available for cases where the host framework wants to explicitly reject a staged write with a custom reason, rather than letting the standard validation rules decide. It logs the rejection to the same rejected.jsonl file and leaves the staging artifact in place as a quarantine record. Leaving the artifact is useful for debugging and for auditing what the subagent attempted to write.

The host framework owns the review decision. It calls hasStagedWrite to detect whether a subagent left staged content, calls commitStagedWrite or rejectStagedWrite based on its review, and handles whatever review interface it wants to provide. The kit does not implement the review UI or the approval workflow.

## The search module

The search module provides the hybrid merge pipeline that combines vector similarity scores with BM25 keyword scores, applies temporal decay to privilege recent memories, and runs MMR diversity re-ranking to prevent near-duplicate results from dominating. This is the same pipeline that has been running in production since January 2026.

The module is harness-agnostic. It does not implement vector search or keyword search. It assumes the host framework already has those capabilities and provides the post-processing layer that turns raw search results into ranked, deduplicated, diversity-aware output.

### Why hybrid search matters

Pure vector search has a specific failure mode. If you search for "Specgate" and there is a file literally called specgate.md with the word "Specgate" in its title, vector search sometimes ranks it below a semantically similar but less exact match. Dense embeddings operate in a continuous similarity space where "Specgate" and "specification enforcement" are close together. Keyword search catches exact mentions instantly. You need both.

The production configuration uses 60% vector similarity and 40% BM25 keyword matching. This gives vector search enough weight to surface semantically relevant results while ensuring exact keyword matches always appear.

### BM25 score normalization

Different FTS engines use different scoring conventions. SQLite FTS5's bm25() function returns negative values where more negative means more relevant. Elasticsearch returns positive relevance scores. Some engines return ordinal ranks where 0 is best.

The bm25RankToScore function normalizes all of these into a consistent [0, 1) range via an explicit rankType parameter. In sqlite mode (the default), negative values are treated as relevance and normalized via |rank| / (1 + |rank|), while non-negative values return 0 (no relevance). In ordinal mode, the function normalizes via 1 / (1 + rank). In relevance mode, it normalizes via score / (1 + score). The explicit parameter prevents the ambiguity where a rank of 0 could mean either "top result" (ordinal) or "no match" (sqlite) — the caller declares their engine's convention.

The buildFtsQuery function converts natural language queries into FTS5 MATCH syntax by extracting word-like tokens and quoting them with AND conjunction. It handles Unicode word characters and returns null for empty or punctuation-only input.

### Temporal decay

Memory search should privilege recent information. A meeting note from yesterday matters more than one from three months ago, even if the older note has higher vector similarity. Temporal decay applies an exponential multiplier to scores based on document age.

The decay formula is score multiplied by e raised to the power of negative lambda times age, where lambda equals the natural log of 2 divided by halfLifeDays. This means that at exactly halfLifeDays, the multiplier is 0.5. With a 60-day half-life, a 60-day-old memory retains half its original score. A 120-day-old memory retains 25%.

The system determines document age through three mechanisms tried in order. First, it parses the date from the file path for dated memory files like memory/episodic/2026-04-02.md. Second, it checks whether the file is an evergreen memory file that should not decay at all. Third, it falls back to the file system modification time if a workspace directory is provided.

Evergreen files include MEMORY.md at the workspace root and any non-dated file under the memory directory. These are knowledge files that represent current truth rather than historical events. A file like memory/knowledge/entities.md or memory/projects/active.md should not be penalized for being old because its content is actively maintained and represents the current state of the world.

The decay is applied after the weighted merge of vector and keyword scores but before the final ranking. This ordering matters because it ensures that the decay operates on the combined relevance signal rather than on individual components.

### MMR diversity re-ranking

Dense embeddings produce a specific failure mode in search results. When a file has multiple chunks indexed, those chunks often have very similar embeddings because they come from the same document about the same topic. Without diversity re-ranking, the top 8 results might include 3 or 4 chunks from the same file, which wastes the result budget on redundant information.

MMR (Maximal Marginal Relevance) fixes this by iteratively selecting results that balance relevance with diversity. The algorithm starts with the highest-scoring result. For each subsequent selection, it picks the result that maximizes lambda times relevance minus (1 minus lambda) times the maximum similarity to any already-selected result.

Similarity between results is computed using Jaccard similarity on tokenized text. The tokenizer extracts Unicode word tokens (including accented characters like café and próspera) and handles CJK text by producing both character unigrams and adjacent character bigrams. The bigrams are only produced from characters that are actually adjacent in the original text, which prevents spurious cross-boundary pairs in mixed-script content.

The MMR implementation uses an incremental maxSim cache for O(N²) total similarity comparisons. When an item is selected, each remaining candidate's cached max similarity is updated by comparing only against the newly selected item. This avoids the naïve O(N³) approach of recomputing max similarity against all selected items on every iteration. Score normalization uses a loop-based min/max rather than spread operators to avoid stack overflow on large result sets.

The production configuration uses lambda 0.65, which means the system values relevance (65%) over diversity (35%). This penalizes results too similar to already-selected ones without being so aggressive that it includes irrelevant files just for variety.

Scores are normalized to [0, 1] before MMR computation so that the relevance and similarity components are on comparable scales. The original scores are preserved as tiebreakers when MMR scores are equal.

### The merge pipeline

The mergeHybridResults function orchestrates the full pipeline in five steps.

First, it deduplicates by chunk ID. Results that appear in both the vector and keyword sets get scores from both. Results in only one set get zero for the other component.

Second, it computes the weighted combined score as vectorWeight times vectorScore plus textWeight times textScore.

Third, it applies temporal decay if enabled, multiplying each score by the exponential decay factor based on document age.

Fourth, it sorts by the decayed score in descending order.

Fifth, if MMR is enabled, it re-ranks the sorted results for diversity. The re-ranking preserves the score ordering as a baseline but may promote lower-scored results that are more diverse than higher-scored near-duplicates.

The host framework typically takes the top N results from this pipeline and either returns them to the agent via the memory_search tool or injects them as context.

## Error handling philosophy

The library fails open rather than failing closed. Entity index load failure returns null, and the host falls back to semantic search. File read failure returns null and skips that file. Frontmatter parse failure returns null and skips that file. Missing frontmatter fields return undefined and skip that field, leaving other fields intact. Path traversal attempts return null and block the operation. Invalid agent or session IDs return false and block the operation. Only the CLI wrapper scripts exit with non-zero codes. Library functions return null, false, or empty arrays on failure and never throw.

This is a deliberate design choice that prioritizes availability over strict validation. In a long-running agent session, an unhandled exception from a memory module would be catastrophic. Returning null and continuing is unpleasant but survivable. The agent can still function, just without that particular memory feature.

There are some errors that the kit does propagate rather than swallow. Type errors from TypeScript, which are caught at compile time rather than runtime, are not error handling. Logic errors that represent programmer mistakes rather than runtime conditions are also not caught. The kit assumes that the host framework is written correctly and that runtime errors come from external conditions like missing files or malformed input, not from bugs in the kit itself.

## Performance characteristics

Entity index build is O(n) in the number of files. A workspace with a few hundred files takes a few milliseconds. A workspace with a few thousand files takes tens of milliseconds. The build does not use any LLM or external service. It is purely deterministic file processing. The dominant cost is reading files from disk and parsing YAML frontmatter.

Entity lookup is O(m times k) where m is message length and k is the number of entities in the index. With a few hundred entities and a message of a few hundred characters, this is sub-millisecond on modern hardware. The pre-built matchers mean the regex compilation cost is paid once per index reload rather than once per lookup. The message is tested against all entity patterns in a single pass over the entity map.

Active entities update is O(1) for a mention, and O(e log e) for getActive where e is the number of tracked entities. The default cap of 200 means that getActive sorts at most 200 entries, which is negligible in practice. The mention operation is constant time map insertion with a conditional deletion if the cap is exceeded, which requires finding the minimum-weight entity in the map, an O(e) operation.

Relevance feedback operations are O(1) for recording surfaced or referenced events. The getLeastRelevant sort is O(r log r) where r is the number of tracked entries, capped at 500. The cap keeps this bounded. The log flush is O(p) where p is the number of pending mutations, which is typically small.

Memory footprint is bounded by design. The entity index holds all mappings in memory. A few hundred files with a few hundred entities is comfortably under 1 MB. The active entities set is capped at 200 entries, each storing a string ID, a weight, and a turn number, which is a few kilobytes at most. The recency cache holds three day summaries, each typically a few hundred bytes. The relevance tracker is capped at 500 entries, each storing counters and a score. Subagent staging uses the file system and does not accumulate in memory.

Thread safety comes from having no shared mutable state across instances. Each component instance maintains its own state. Multiple agents in the same process can each have their own instances of the same component class without interfering with each other, as long as they have their own directory paths and configuration. The kit does not use any module-level globals or singletons.

File system operations use atomic writes (write to a temp file, then rename over the target). The rename operation is atomic on most file systems for files on the same volume. The kit does not provide distributed locking. Coordinate that at the application level if you run multi-process deployments where multiple processes might write to the same files.

## Configuration reference

Every component has sensible defaults and accepts configuration overrides. The defaults are listed here so you know what you are getting if you do not pass a particular option. All configuration objects are optional unless noted as required.

Entity index loading: indexPath is required. startWatcher() enables 60-second polling reload. Without the watcher the index is loaded once at construction and never updated until you call load() explicitly or restart the process. In most integrations, the watcher is unnecessary if the index is rebuilt on a fixed schedule and the loader is instantiated fresh each time the process starts.

Active entities: maxEntities defaults to 200, decayRate defaults to 0.9, evictionThreshold defaults to 0.05. Changing decayRate to 0.95 would make entities persist significantly longer, which might suit longer conversations where mentions are spaced further apart. Setting evictionThreshold to 0.1 would evict entities more aggressively, keeping only the most recently mentioned. Setting it to 0.01 would allow entities to persist even when they have decayed substantially.

Dynamic assembly: tokenBudget, currentTokenCount, and maxEntityBudget are passed per-call at invocation time, not stored in the component. The scaling constants SCALE_START_USAGE (0.75), SCALE_END_USAGE (0.90), and MIN_BUDGET_FRACTION (0.25) are not currently configurable without a code change. If you need different scaling behavior, you can implement your own computeEntityBudget function using the same interface and swap it in.

Recency context: tokenBudget defaults to 255 total across all three days, charsPerToken defaults to 3.5. The charsPerToken value is used to estimate token count from text length. If your model uses a different tokenizer, adjust this value. A model with higher-than-average tokens-per-character should use a lower charsPerToken value to avoid overestimating.

Entity discovery: stagingPath is required. The caps (1000 live candidates, 2000 flushed names, 24-hour stale eviction window) are not configurable without a code change. If you need different caps, the relevant constants are defined at the top of entity-discovery.ts.

Relevance feedback: logPath is required. The cap of 500 entries is not configurable without a code change. The constant MAX_ENTRIES is at the top of relevance-feedback.ts.

Learning nudges: turnThreshold defaults to 10, toolThreshold defaults to 20. These thresholds determine how quickly the system prompts the agent to maintain memory hygiene. Shorter thresholds produce more frequent nudges, which may be appropriate if the agent tends to forget memory writes. Longer thresholds produce fewer nudges, which may be appropriate if the agent is disciplined about memory writes.

Subagent context: psmDir is required, budgetTokens defaults to 3000. If your subagents have very short context windows, lower budgetTokens to ensure the PSM fits. If you want more parent context included, raise it. The budget applies to the combined PSM plus parent context, not to each separately.

Subagent writeback: psmDir, stagingDir, and snapshotDir are required, maxDeltaBytes defaults to 2048. If your PSM files are typically larger, raise maxDeltaBytes. If you want tighter control over file sizes, lower it. The delta is the absolute difference between staged and current file sizes, not the new size.

## Integration overview

The kit is designed to integrate with your existing agent framework, not replace it. You bring the parts that are specific to your setup, and the kit provides the parts that are specific to memory management.

You provide the vector store and keyword search engine. The kit assumes these exist and provides the hybrid merge pipeline that combines their results. It will fall back to semantic search when string matching finds nothing.

You provide the file system for memory storage. The kit assumes a directory structure with a memory/ subdirectory containing markdown files with YAML frontmatter. It does not enforce a particular directory layout beyond what the entity index scanner expects, which is a memory/ directory at the workspace root and a MEMORY.md file in the workspace root.

You provide the session management for tracking turns. The kit needs to know the current turn number to compute active entity decay. It does not track sessions internally. The host framework passes turn numbers to the active entities set and uses them to compute weights.

You provide the LLM provider for the agent itself. The kit does not call the LLM. It prepares data structures and text blocks that the host framework can inject into prompts.

The kit provides hybrid search merging with BM25 score normalization, temporal decay, and MMR diversity re-ranking. This is the post-processing layer that turns raw vector and keyword results into ranked, deduplicated, diversity-aware output.

The kit provides entity index building and loading. The build process scans files and produces the JSON index. The loader reads the index and provides pre-built regex matchers for the recall pipeline.

The kit provides fast string matching for known entities. This is the core of the passive recall path. It is significantly faster than vector search and costs nothing in API calls.

The kit provides active entity tracking with decay. This gives the system a memory of what was recently discussed in the current conversation, independent of what is stored in files.

The kit provides dynamic context assembly. This adapts how much entity context to surface based on how full the context window is.

The kit provides recency context extraction. This gives the system a lightweight view of what happened in recent sessions.

The kit provides relevance feedback tracking. This records whether surfaced entities were actually useful, feeding signals back into entity selection.

The kit provides entity discovery from conversation. This surfaces new entities that are worth adding to the index without requiring the agent to do it manually.

The kit provides learning nudges for memory hygiene. This reminds the agent to write to memory when it has been working for a while without doing so.

The kit provides subagent context injection and staged writeback. This manages memory coordination between parent and child agents.

### A typical request lifecycle

Here is how the components work together in a typical request cycle.

An inbound message arrives from a user. The host framework receives it and prepares to generate a response. Before doing so, it calls the passive recall path. The host framework creates an EntityIndexLoader if it does not have one, or uses the existing one. It gets the current index and matchers. It calls lookupEntities with the message text, the index, the matchers, and a token budget. The lookup returns matching entity summaries sorted by priority and match count.

The host framework maintains an ActiveEntitiesSet across the conversation. For each message, after lookup runs, it calls mention() on the set for each entity that appeared in the lookup results. It also calls prune() periodically to remove decayed entities. It calls getActive() to get the current ranked list of entities with their weights.

The host framework calls computeEntityBudget with the current token count and the max entity budget. It calls selectEntities with the lookup results, the active weights map, and the computed budget. It gets back the filtered and sorted entity results.

The host framework has a RecencyContextCache. It calls refresh() at the start of each request if enough time has passed or if the cache is cold. It calls getContext() to get the assembled recency block. It combines the selected entity results and the recency block into a single passive recall text block.

The host framework injects the passive recall block into the system prompt alongside whatever other context it normally provides. It also calls recordSurfaced() on the RelevanceFeedbackTracker with the entity IDs that were included in the block.

The agent generates a response. The host framework checks whether the response references any of the surfaced entities and calls recordReferenced() on the RelevanceFeedbackTracker for those entity IDs.

If the agent writes a memory file, the host framework calls resetMemoryWriteCounter() on the LearningNudgeManager for the current session.

If the agent invokes a skill, the host framework calls resetSkillUseCounter() on the LearningNudgeManager for the current session.

Periodically, the host framework calls recordTurn() and recordToolCall() on the LearningNudgeManager to update the nudge counters. If a nudge is returned, the host framework decides how to surface it to the agent.

At the end of the session or at any review point, the host framework checks hasStagedWrite() for any subagents that ran during the session. For each staged write, it reviews the content and calls commitStagedWrite() or rejectStagedWrite().

This is one possible integration pattern. The kit does not require this exact sequence. The components are independent enough that you can use some and not others, reorder steps, and substitute your own logic for any part of the cycle.

### Type exports

All public types export from the package root. You can import them directly from 'agent-memory-kit'.

The recall module exports lookupEntities, buildMatchers, EntityIndexLoader, ActiveEntitiesSet, computeEntityBudget, selectEntities, detectTopicShift, RecencyContextCache, and getRecencyContext.

The search module exports mergeHybridResults, buildFtsQuery, bm25RankToScore, scoreKeywordResults, applyTemporalDecay, calculateTemporalDecayMultiplier, applyTemporalDecayToScore, toDecayLambda, parseMemoryDateFromPath, isEvergreenMemoryPath, extractTimestamp, mmrRerank, applyMMRToHybridResults, computeMMRScore, tokenize, jaccardSimilarity, and textSimilarity.

The learning module exports EntityDiscoveryManager, LearningNudgeManager, and RelevanceFeedbackTracker.

The index module exports parseFrontmatter, buildEntityIndex, and writeEntityIndex.

The subagent module exports loadPsmFile, extractAgentId, selectRelevantEntities, buildSubagentContext, hasStagedWrite, validateStagedWrite, snapshotPsm, commitStagedWrite, rejectStagedWrite, and logRejection.

Module-specific exports are also available if you prefer to import from a specific subpath like 'agent-memory-kit/recall' or 'agent-memory-kit/learning'.

### Known limits and edge cases

There are some behaviors that might surprise you if you are not aware of them.

The entity index stores entity names as lowercase keys. If you write an entity name in a unusual Unicode form, like a fullwidth letter that normalizes to an ASCII letter, the index will store the fullwidth version, but the lookup regex uses the stored form directly. If the message uses the ASCII form, it will not match. This is a known limitation of the boundary-aware regex approach. Normalizing all entity names and message text to a consistent form before indexing and matching would fix this, but that normalization is not currently implemented.

The active entities set is not automatically persisted. If the process restarts, the active set is cleared. You can serialize it and deserialize it to restore state, but you need to do that explicitly in your integration. There is no automatic persistence layer.

The recency cache reads from the file system on refresh. If your episodic files are very large, the read and parse cost could be significant. The cache mitigates this by tracking modification times and only re-reading files that have changed, but the initial refresh and any refresh after a file change will read the full file content.

Entity discovery is conservative. It requires at least three conversation mentions across at least two sessions before an entity qualifies. This means that genuinely new entities that come up only once or twice will never be discovered. This is a design choice that prioritizes index quality over recall. You can lower the qualification thresholds in the source if you want more aggressive discovery.

The learning nudges do not track what kind of memory write happened. If the agent writes a trivial update like adding a single word to a file, the nudge counter still resets. There is no quality assessment of the memory write.

The staged writeback validation checks for known injection patterns but does not attempt to catch all possible prompt injection techniques. Unicode homoglyph attacks, base64-encoded payloads, and novel injection delimiters from new LLM providers are not caught by the current validation. The threat model is limited to the patterns that were known at the time of writing.
