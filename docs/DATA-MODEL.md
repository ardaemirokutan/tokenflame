# tokenflame data model and attribution method

This file is the contract between the modules. Parsers produce `Thread[]`. The engine turns
`Thread[]` into an `Analysis`. `reportdata.js` turns an `Analysis` into `ReportData`. The HTML
report and the terminal summary only read `ReportData`.

```
transcripts --parsers--> Thread[] --engine--> Analysis --reportdata--> ReportData --> HTML / terminal / JSON
```

All token counts are numbers (fractions allowed internally, round only for display).
All costs are USD at public API list prices ("API-equivalent cost"). On a subscription nobody
pays this amount, but it is the best public proxy for how fast a limit burns.

## 1. Why a flame graph of *context*, not of calls

An agent re-sends its whole conversation on every API request. A 40k-token file that was read
in request 3 of a 300-request session is not paid once: it is written to the prompt cache once
and then read from the cache 297 more times. Most of what a session costs is this *carry*.
tokenflame therefore charges every request's input tokens to the things that were sitting in
the context at that moment, and adds the result up per thing.

## 2. Normalized input: `Thread`

A `Thread` is one model context: the main conversation of a session, or one subagent run.
Subagents have their own context and their own baseline, so they are separate threads.

```js
/**
 * @typedef {Object} Thread
 * @property {'claude'|'codex'|'agy'|'gemini'} source
 * @property {string} project        Display name of the project (working directory path).
 * @property {string} sessionId      Session the thread belongs to.
 * @property {string} threadId       'main', or the subagent id.
 * @property {boolean} isSubagent
 * @property {string|null} agentType Subagent type ('Explore', 'general-purpose', ...), null for main.
 * @property {string} title          Short human label: first user prompt, max 80 chars, one line.
 * @property {Request[]} requests    Chronological. Exactly one entry per API call (deduplicated).
 */

/**
 * @typedef {Object} Request   One API call.
 * @property {number} ts       Epoch milliseconds (time the response was logged).
 * @property {string} model    Model id as logged, e.g. 'claude-opus-5-5', 'gpt-6.2-codex'.
 * @property {number} turn     0-based index of the user prompt this request serves. Tool-result
 *                             round trips keep the same turn. Increases on a real user prompt.
 * @property {string} [turnTitle] First 60 chars of that user prompt (only needed on the first
 *                             request of a turn).
 * @property {Usage} usage
 * @property {Item[]} added    Context items appended since the previous request of this thread,
 *                             in order: user prompt, tool results, attachments. For request 0
 *                             this is everything logged before the first response.
 * @property {OutPart[]} outputs What the model produced in this request.
 * @property {boolean} [compacted] True when an explicit compaction boundary precedes this request.
 * @property {Limit} [limit]   Rate-limit snapshot logged with this request (Codex only today).
 * @property {boolean} [inherited] True when this API call is billed in another thread that shares
 *                             the history (a fork or a resumed copy). The engine walks it to know
 *                             the context but never counts it.
 */

/**
 * @typedef {Object} Usage     Prompt size = input + cacheRead + cacheWrite5m + cacheWrite1h.
 * @property {number} input        Uncached input tokens.
 * @property {number} cacheRead    Tokens read from the prompt cache.
 * @property {number} cacheWrite5m Tokens written to the cache with a 5 minute TTL.
 * @property {number} cacheWrite1h Tokens written to the cache with a 1 hour TTL.
 * @property {number} output       Output tokens, thinking included.
 * @property {number} thinking     Thinking/reasoning tokens inside `output` (0 when unknown).
 */

/**
 * @typedef {Object} Item      Something that entered the context.
 * @property {string} cat      Category id, see section 3.
 * @property {string} tool     Tool or kind: 'Read', 'Bash', a MCP server name, 'CLAUDE.md', 'prompt'.
 * @property {string} target   What it was about: file path, first 80 chars of the command, URL,
 *                             MCP tool name. '' when there is nothing sensible.
 * @property {number} chars    Size of the content in characters (used only to split measured
 *                             tokens between items that arrived together).
 * @property {number} [tokens] Exact token count when the transcript states it.
 * @property {string} [sig]    Content signature (length + cheap hash). Two items with the same
 *                             sig in one thread carry identical content.
 */

/**
 * @typedef {Object} OutPart
 * @property {'thinking'|'text'|'call'} kind
 * @property {string} [tool]   For 'call': the tool name.
 * @property {string} [target] For 'call': file path / command head, like Item.target.
 * @property {number} chars
 */

/**
 * @typedef {Object} Limit
 * @property {number} primaryPct     Short window used percent (0-100).
 * @property {number} primaryWindowMin
 * @property {number} [secondaryPct] Long window used percent (a week on current plans; read the length from secondaryWindowMin).
 * @property {number} [secondaryWindowMin]
 */
```

Parser rules:

- Stream files line by line. Never keep message contents, only lengths, signatures and short labels.
- Tolerate unknown line types and unknown fields. A bad line is counted and skipped, never fatal.
- A thread that repeats requests of another (fork, resume) keeps them, marked `inherited`, so its
  context is complete. The thread that reaches furthest bills them. A thread with nothing but
  inherited requests is dropped.
- One `Request` per API call. Claude Code writes one JSONL line per content block, all sharing
  `message.id` and repeating the same `usage`; merge them. Skip synthetic messages with zero usage.
- Parse a thread completely even when only part of it is inside the requested time window.
  The engine needs the whole thread to know what was in the context; it applies the window.

Parser module API:

```js
// src/parsers/claude.js
export async function parseClaude({ dir, since, until, project }) // -> { threads, warnings, stats }
// src/parsers/codex.js
export async function parseCodex({ dir, since, until, project })  // -> { threads, warnings, stats }
// dir: root to scan (default ~/.claude/projects and ~/.codex/sessions; honour CLAUDE_CONFIG_DIR / CODEX_HOME)
// since/until: epoch ms or undefined. Used only to skip files that cannot contain requests in the window (mtime).
// project: optional case-insensitive substring filter on the project path.
// stats: { files, lines, badLines, requests }
```

## 3. Categories

| id | label | what goes in |
|---|---|---|
| `baseline` | System prompt & tool definitions | Part of the first request that no logged item explains. Created by the engine, never by parsers. |
| `memory` | Instructions & memory | CLAUDE.md / AGENTS.md, memory files, skill listings, MCP server instructions |
| `user` | Your prompts | What the human typed; the task prompt of a subagent |
| `file` | File reads & edits | Results of Read, Edit, Write, NotebookEdit, apply_patch |
| `shell` | Shell output | Bash / exec results |
| `search` | Search results | Grep, Glob, LS, tool search |
| `web` | Web | WebFetch, WebSearch |
| `mcp` | MCP tools | Results of `mcp__server__tool`: `tool` = server, `target` = tool name |
| `subagent` | Subagent reports | Result of an Agent/Task call as seen by the parent |
| `skill` | Skills & commands | Skill bodies, slash-command expansions |
| `hook` | Hooks & reminders | Hook output, system reminders, other harness attachments |
| `image` | Images | Pasted or read images |
| `other` | Other tools | Tool results that fit nowhere else |
| `compact` | Compaction summaries | Created by the engine after a compaction |
| `unlogged` | Unlogged context | Context growth no logged item explains. Created by the engine. |
| `thinking` | Model thinking | Output |
| `text` | Model replies | Output |
| `call` | Tool calls written by the model | Output: tool-call arguments (a Write call carries the whole file) |

## 4. Attribution method (engine)

Walk each thread request by request, keeping `ctx`: the ordered list of entries currently in
the context, each with a token size. `T(i)` is the prompt size of request `i`.

**Sizing new content (measured, not guessed).** For `i > 0`, the tokens of everything that was
added between two requests is `delta = T(i) - T(i-1) - output(i-1)` (the previous response is
appended to the context too). `delta` is split between the items in `added` in proportion to
`chars` (or `tokens` when exact). The scale factor is capped (an item cannot be denser than
1.2 chars/token); what is left goes to an `unlogged` entry. The previous request's `outputs`
become context entries sized from `output(i-1)` (thinking exact, the rest by chars).

**Request 0.** Logged items are estimated at `chars / cpt` (`cpt` = 3.5 by default, or the
thread's own measured ratio when at least 5 later deltas are available). The rest of `T(0)`
is the `baseline` entry.

**Context that shrinks.** If `compacted` is set, or `T(i) < 0.6 * T(i-1)` with `T(i-1) > 20000`,
it is a compaction: `ctx` is reset to `[baseline, compact summary, ...added]`. A small negative
`delta` (context editing dropped old tool results or thinking) removes tokens from the oldest
non-baseline entries.

**Pricing a request.** Positions decide the price, because the cache covers a prefix:
the first `cacheRead` tokens of `ctx` are billed at the cache-read price, the next
`cacheWrite*` tokens at the cache-write price (5m and 1h weighted), the last `input` tokens at
the input price. Each entry's share is recorded under one of four *kinds*:

| kind | meaning |
|---|---|
| `fresh` | first time this entry is sent (write or uncached price) |
| `carry` | entry was already in the context and is read from the cache |
| `rebuild` | entry was already in the context but is billed at write/uncached price again (cache miss) |
| `output` | generating it (output price), attributed to this request's `outputs` |

**Cache rebuild events.** When the already-present entries billed at write/uncached price exceed
`max(2000, 10% of T(i-1))` tokens, record a `RebuildEvent` with a cause:
`compaction`; `model-switch` (model differs from the previous request); `idle` (gap to the
previous request longer than the cache TTL in use: 3600 s if the thread writes 1h cache
entries, else 300 s); otherwise `prefix-change`. `extraCost` = rebuilt tokens x (write price -
read price).

**Time window.** `opts.since` / `opts.until` restrict which requests are *counted*. Requests
outside the window still update `ctx`. So do `inherited` requests, which are never counted.

Everything derived from positions and deltas is a model of what the API did, not a statement
from the API. The totals per request (tokens and cost by price class) are exact; the split of
those totals between entries is an estimate. The report says so.

## 5. Engine output: `Analysis`

```js
// src/engine.js
export function analyze(threads, opts) // -> Analysis
// opts: { prices?, cpt?: number, since?: number, until?: number, staleAfter?: number (default 100) }

/**
 * @typedef {Object} Analysis
 * @property {Totals} totals
 * @property {ThreadStat[]} threads
 * @property {ItemAgg[]} items        Per thread, merged by (cat, tool, target).
 * @property {Occurrence[]} heavy     Single context entries with the highest lifetime cost (max 200).
 * @property {DupeGroup[]} dupes      Identical content (same sig) present 2+ times in one thread.
 *                                    Groups whose largest copy is under 500 tokens are left out.
 * @property {RebuildEvent[]} rebuilds
 * @property {DayStat[]} days
 * @property {LimitPoint[]} limits    Rate-limit snapshots in time order (may be empty).
 * @property {string[]} warnings      e.g. "unknown model 'x' priced as claude-sonnet"
 */

/** @typedef {{fresh:number, carry:number, rebuild:number, output:number}} Kinds */

/**
 * @typedef {Object} Totals
 * @property {number} cost
 * @property {Kinds} costByKind
 * @property {{input:number, cacheRead:number, cacheWrite:number, output:number}} tokens   Raw usage sums.
 * @property {number} requests
 * @property {number} sessions
 * @property {number} threads
 * @property {number} subagentThreads
 * @property {number} cacheHitRate   cacheRead / (input + cacheRead + cacheWrite)
 * @property {number} firstTs
 * @property {number} lastTs
 * @property {Object<string, number>} costByModel
 * @property {Object<string, number>} costByCat
 */

/**
 * @typedef {Object} ThreadStat
 * @property {'claude'|'codex'|'agy'|'gemini'} source
 * @property {string} project
 * @property {string} sessionId
 * @property {string} threadId
 * @property {boolean} isSubagent
 * @property {string|null} agentType
 * @property {string} title
 * @property {number} requests          Counted requests (inside the window).
 * @property {number} cost
 * @property {Kinds} costByKind
 * @property {number} baselineTokens
 * @property {number} peakContext       Largest T(i).
 * @property {number} avgContext
 * @property {number} firstTs
 * @property {number} lastTs
 * @property {number} compactions
 * @property {Object<string, number>} costByModel
 * @property {TurnStat[]} turns
 */

/** @typedef {{idx:number, title:string, ts:number, requests:number, cost:number, costByCat:Object<string,number>}} TurnStat */

/**
 * @typedef {Object} ItemAgg
 * @property {string} project
 * @property {string} sessionId
 * @property {string} threadId
 * @property {boolean} isSubagent
 * @property {string|null} agentType
 * @property {string} model      Model of the request that first added it.
 * @property {string} cat
 * @property {string} tool
 * @property {string} target
 * @property {number} n          Occurrences.
 * @property {number} tokens     Sum of the sizes of the occurrences.
 * @property {number} cost       Lifetime cost (all kinds).
 * @property {Kinds} costByKind
 * @property {number} staleCost  Part of `carry` paid more than `staleAfter` requests after the entry was added.
 *                               Always 0 for baseline and memory entries: clearing the context loads them again.
 */

/**
 * @typedef {Object} Occurrence   One context entry.
 * @property {string} project
 * @property {string} sessionId
 * @property {string} threadId
 * @property {string} cat
 * @property {string} tool
 * @property {string} target
 * @property {number} tokens
 * @property {number} rode       Requests it was carried through.
 * @property {number} cost
 * @property {Kinds} costByKind
 * @property {number} ts
 */

/** @typedef {{project:string, sessionId:string, threadId:string, cat:string, tool:string, target:string, copies:number, tokens:number, wastedCost:number}} DupeGroup
 *  wastedCost = lifetime cost of every copy after the first. */

/** @typedef {{project:string, sessionId:string, threadId:string, ts:number, cause:'idle'|'compaction'|'model-switch'|'prefix-change', gapSec:number, tokens:number, extraCost:number}} RebuildEvent */

// Additive fields the engine also emits (see the header comment of src/engine.js):
// ThreadStat.byModel (cost rows per serving model, used by the model tree), RebuildEvent.written
// (tokens of the rebuild that were billed as cache writes; 0 means uncached input only),
// DupeGroup.maxTokens (size of the largest copy).

/** @typedef {{day:string, cost:number, costByKind:Kinds, requests:number}} DayStat   day = 'YYYY-MM-DD' local time */

/** @typedef {{ts:number, source:string, primaryPct:number, secondaryPct:(number|undefined)}} LimitPoint */
```

Pricing lives in `src/pricing.js`:

```js
export const PRICES            // { [modelIdPrefix]: { input, output, cacheRead, cacheWrite5m, cacheWrite1h } } USD per million tokens
export function priceFor(model) // -> { input, output, cacheRead, cacheWrite5m, cacheWrite1h, known: boolean, pricedAs: string }
```

Longest-prefix match on the model id. Unknown models fall back to their family, then to a
default, and produce a warning. Prices must come from the vendors' published price lists, with
the source URL and date in a comment.

## 6. Report data: `ReportData`

```js
// src/reportdata.js
export function buildReportData(analysis, meta) // -> ReportData
// src/trees.js
export function buildTrees(analysis)            // -> Tree[]
// src/insights.js
export function buildInsights(analysis)         // -> Insight[]
// src/report.js
export function renderReport(reportData)        // -> string (one self-contained HTML document)

/**
 * @typedef {Object} ReportData
 * @property {Meta} meta
 * @property {Totals & {avoidableCost:number, avoidableShare:number}} totals
 * @property {Tree[]} trees
 * @property {Insight[]} insights      Sorted by savings, largest first.
 * @property {SessionRow[]} sessions   Sorted by cost, largest first (max 200).
 * @property {DayStat[]} days
 * @property {LimitPoint[]} limits
 * @property {Object<string, {label:string}>} cats   Category id -> label (section 3 order).
 * @property {string[]} warnings
 * @property {Object<string, Insight[]>} [insightsByLang]  HTML report only (not --json/--findings):
 *                                     the same insights in every language, so the page can switch
 *                                     language without reloading. Same order and focus paths.
 */

/**
 * @typedef {Object} Meta
 * @property {string} tool         'tokenflame'
 * @property {string} version
 * @property {string} generatedAt  ISO time
 * @property {string[]} sources    e.g. ['claude', 'codex']
 * @property {number|null} since   epoch ms
 * @property {number|null} until
 * @property {boolean} redacted
 * @property {boolean} demo
 * @property {string} priceNote    One sentence on what the dollar figures mean.
 * @property {'en'|'tr'} lang      Language of insight texts, category and tree labels (default 'en').
 */

/**
 * @typedef {Object} Tree
 * @property {string} id      'cause' | 'session' | 'model'
 * @property {string} label   'What filled the context' | 'Sessions and turns' | 'Models and agents'
 * @property {Node} root
 */

/**
 * @typedef {Object} Node
 * @property {string} n      Name shown in the box.
 * @property {number} v      Cost (USD). A parent's v equals the sum of its children.
 * @property {number} t      Tokens (size-weighted, for the token view; sum of children).
 * @property {string} c      Category id used for the colour ('root' for the root, the parent's
 *                           category when the node itself has none).
 * @property {Kinds} k       Cost split by kind.
 * @property {number} [x]    Occurrence count, when meaningful.
 * @property {string} [d]    One-line detail for the side panel.
 * @property {Node[]} [ch]   Children, largest first.
 */
```

Trees:

- `cause`: root > category > tool > target. Keep at most 40 children per node; fold the rest
  into one node named `(N more)`.
- `session`: root > project > session (`title`, date) > thread (`main` or `agent: <type>`) >
  turn (`#12 <turnTitle>`) > category. At most 60 sessions, 80 turns per thread, rest folded.
- `model`: root > model > `main` / `subagent: <type>` > category.

```js
/**
 * @typedef {Object} Insight
 * @property {string} id         Stable id: 'idle-rebuilds' | 'baseline' | 'duplicates' | 'heavy-results'
 *                               | 'stale-context' | 'subagent-overhead' | 'thinking' | 'prefix-rebuilds' | ...
 * @property {'high'|'medium'|'low'} severity
 * @property {string} title      One line with the number in it.
 * @property {string} detail     Two or three sentences: what happened, measured.
 * @property {string} fix        What to do about it, concrete.
 * @property {number} savings    Estimated avoidable cost (USD). 0 when the insight is informational.
 * @property {number} savingsShare  savings / totals.cost
 * @property {{label:string, value:string}[]} evidence   Up to 6 rows shown in a table.
 * @property {{tree:string, path:string[]}} [focus]   Node to zoom to: names from the root's child down.
 */

/** @typedef {{project:string, sessionId:string, title:string, source:string, firstTs:number, lastTs:number, requests:number, cost:number, peakContext:number, subagents:number, models:string[]}} SessionRow */
```

Language (`meta.lang`, `--lang`): strings live in `src/i18n/<lang>.js`. Tree node names are
not translated in the data, because insight focus paths point at them; the page shows the
structural ones (categories, `Total`, `(N more)`, `main`, ...) in the chosen language. Warnings
from parsers and the engine stay in English.

`totals.avoidableCost` is the sum of `savings` over insights whose counterfactuals do not
overlap (`idle-rebuilds`, `duplicates`, `heavy-results`, `stale-context`), capped at the total.

## 7. Privacy

Reports contain file paths, command heads and the first words of prompts. `--redact` replaces
paths and prompt text with stable placeholders (`file-3f2a.ts`, `prompt #12`) before
`ReportData` is built, so a redacted report or JSON is safe to share. The share card uses
aggregate numbers only.
