# tokenflame

**A flame graph of where your AI coding agent's tokens went.**

[![ci](https://github.com/ardaemirokutan/tokenflame/actions/workflows/ci.yml/badge.svg)](https://github.com/ardaemirokutan/tokenflame/actions/workflows/ci.yml)
![license: MIT](https://img.shields.io/badge/license-MIT-blue)
![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)
![node: 20+](https://img.shields.io/badge/node-20%2B-339933)

Your Claude Code or Codex limit ran out again and you cannot tell why. Usage trackers show how
much you spent. tokenflame shows what you spent it on: which file reads, command outputs, MCP
servers, instruction files and idle pauses filled the context window, and what each one cost
over the whole session.

![tokenflame report: a flame graph of context cost with a ranked list of fixes](docs/assets/demo.gif)

```
npx github:ardaemirokutan/tokenflame
```

No install, no account, no API key. It reads the transcript files your agent already keeps on
disk, writes one HTML file and opens it. Nothing leaves your machine.

No transcripts on this computer? `npx github:ardaemirokutan/tokenflame --demo` builds the report
from bundled synthetic data, or open the [live demo](https://ardaemirokutan.github.io/tokenflame/).

## Use it from inside Claude Code

This repository is also a Claude Code plugin. Install it from your shell:

```
claude plugin marketplace add ardaemirokutan/tokenflame
claude plugin install tokenflame@tokenflame
```

Inside a session, the same two commands start with `/plugin` instead of `claude plugin`.

The plugin adds one skill: ask "why did my limit run out?" or type `/tokenflame:tokenflame`, and
Claude runs tokenflame on your transcripts, explains the biggest costs in plain language and offers
fixes, asking before it changes anything. Claude reads the findings summary (totals and the ranked
list), so that summary becomes part of your conversation; the tool itself still makes no network
requests.

## Why a flame graph of context

An agent re-sends its whole conversation with every request. So a file it read once is not paid
for once.

Take a 40,000-token generated file that the agent reads in request 3 of a 300-request session.
It is written to the prompt cache once, at 1.25 times the input price. Then it is read back from
the cache on each of the 297 requests that follow, at a tenth of the input price each time:

```
40,000 x 1.25          =     50,000   written once
40,000 x 0.1 x 297     =  1,188,000   carried along
                          ---------
                          1,238,000   input-token equivalents
```

That one read cost as much as sending the file 31 times at full price. Nothing in a usage total
tells you this happened. In a flame graph it is the widest box on the screen.

tokenflame replays every session request by request, keeps track of what was in the context at
that moment, and charges each request's tokens to the things that were sitting there. Add it up
and you get a picture of what your limit was really spent on.

## What you get

**A flame graph with three views.** Width is cost. Click to zoom, search by name, switch between
cost and token width.

- *What filled the context*: category, then tool, then the file, command or MCP tool.
- *Sessions and turns*: project, session, main thread or subagent, the turn, then category.
- *Models and agents*: model, main thread or subagent type, then category.

Every box splits its cost four ways: **fresh** (sent for the first time), **carried** (already
in the context, read from the cache again), **rebuilt** (already in the context but written to
the cache again after a miss) and **output**.

**A ranked list of what to fix**, each with the evidence and an estimate of what it would have
saved:

![The "What to fix" list with estimated savings](docs/assets/fixes.png)

| Finding | What it means |
|---|---|
| Cold-cache resumes | You came back after the prompt cache expired and the whole context was written again at the write price. |
| Stale context | Old content kept riding along long after the task it belonged to. |
| Oversized results | Single tool results of 10k+ tokens (a test log, a generated file) that then travelled with every request. |
| Duplicates | Identical content entered the same conversation more than once. |
| Cache rebuilds | The front of the context changed mid-session (model switch, tools connected or removed) and the cache had to be rebuilt. |
| Baseline | What every request carries before you type anything: system prompt, tool definitions, instruction and memory files. |
| Subagent overhead | What your subagents paid to load their own system prompt and tools. |
| Thinking | The share of output spent on thinking tokens. |

**A terminal summary** for a quick look:

```
  tokenflame  demo data · claude + codex

  $51.87 API-equivalent   230.0M tokens   3,078 requests   15 sessions
  69% of spend was context carried over from earlier requests (estimate) · cache hit rate 99% · about 29% looks avoidable (estimate)

  Where it went
  ███████░░░░░░░░░░░░░░░░░░░  27%      $13.92  System prompt & tool definitions
  █████░░░░░░░░░░░░░░░░░░░░░  18%       $9.28  File reads & edits
  ███░░░░░░░░░░░░░░░░░░░░░░░  13%       $6.70  Instructions & memory
  ███░░░░░░░░░░░░░░░░░░░░░░░  12%       $6.09  Model thinking
  ███░░░░░░░░░░░░░░░░░░░░░░░  10%       $5.45  Tool calls written by the model
  ██░░░░░░░░░░░░░░░░░░░░░░░░   9%       $4.65  Shell output

  What to fix (estimated savings)
  1.    $7.44  Context older than 100 requests cost $7.44 to keep re-sending
  2.    $3.53  11 cold-cache resumes paid again for 942k tokens ($3.53)
  3.    $3.39  3 tool results over 10.0k tokens cost $4.13 ($3.39 avoidable)
```

**A share card.** One button in the report renders a 1200x630 image with aggregate numbers only
(no paths, no prompts).

<img src="docs/assets/share-card.png" alt="Share card with headline numbers and the top three cost categories" width="600">

## Supported agents

| Agent | Reads | Notes |
|---|---|---|
| Claude Code | `~/.claude/projects` (honours `CLAUDE_CONFIG_DIR`) | Main sessions, subagents and workflow agents. 5-minute and 1-hour cache writes are priced separately. |
| Codex CLI | `~/.codex/sessions` (honours `CODEX_HOME`) | Also plots the rate-limit percentages Codex logs with every response. |
| Antigravity CLI (`agy`, Gemini) | `~/.gemini/antigravity-cli/brain` | The log has no working directory (the project is guessed from the first file touched) and no thinking token count. |
| Gemini CLI (`gemini`) | `~/.gemini/tmp` (`<project>/chats`) | JSONL sessions (patches and rewinds applied; responses removed by a rewind are not counted) and legacy JSON files, plus subagents. Thinking tokens are priced as output. The log has no working directory (guessed from the first file touched). Written from the CLI's source; not yet checked on a real session. |

Other agents that keep local transcripts with per-request usage can be added with one parser
file. See [Adding an agent](#adding-an-agent).

## Options

```
tokenflame [options]

  --since <when>      Start of the period: 7d, 24h, 2w or a date like 2026-12-01 (default: 7d)
  --until <when>      End of the period, same formats (default: now)
  --all               Analyse everything on disk
  --project <text>    Only projects whose path contains <text>
  --agent <name>      claude, codex, agy, gemini or all (default: all)
  --out <file>        Where to write the HTML report (default: ~/.cache/tokenflame/report.html)
  --open              Open the report in your default browser without asking
  --no-open           Do not open the report and do not ask
  --lang <en|tr>      Language of the report and summary (default: from your system locale)
  --json              Print the report data as JSON instead of writing HTML
  --findings          Print only totals and findings as JSON (small; made for scripts and agents)
  --redact            Replace file paths, commands and prompt text with placeholders
  --demo              Run on the bundled synthetic data
  --claude-dir <dir>  Claude Code projects directory
  --codex-dir <dir>   Codex sessions directory
  --agy-dir <dir>     Antigravity CLI sessions directory
  --gemini-dir <dir>  Gemini CLI sessions directory
```

Requires Node.js 20 or newer. There are no dependencies to install.

To keep it around instead of running it through npx:

```
git clone https://github.com/ardaemirokutan/tokenflame
cd tokenflame
node bin/tokenflame.js --since 30d
```

## How the numbers are made

tokenflame separates what it measured from what it estimated, and the report marks the
estimates.

**Measured.** Every API request in a transcript logs its token usage by price class: uncached
input, cache read, cache write and output. tokenflame multiplies those by the public API list
price of the model that served the request. Per-request totals, session totals and the grand
total are exact arithmetic on logged numbers.

**Measured, then split.** How much one thing added to the context is also measured: it is the
growth of the prompt between two consecutive requests, minus the previous response. When several
things arrived together (two tool results in one step), that measured growth is divided between
them by size.

**Estimated.** Which request-level cost belongs to which thing in the context follows from the
position of each thing in the prompt, because the cache covers a prefix. This is a model of what
the API did. The savings in the fix list are counterfactuals ("the same session with this result
trimmed to 2,000 tokens") and are always labelled as estimates.

**About the dollar figures.** They are API-equivalent cost: your tokens at list prices. If you
are on a subscription you do not pay that amount. Vendors do not publish the formula behind
subscription limits, so tokenflame does not claim to predict your limit. API-equivalent cost is
the closest public measure of how fast you are using it up, and the proportions are what matter:
a box twice as wide burned about twice as much.

The full method is written down in [docs/DATA-MODEL.md](docs/DATA-MODEL.md).

## Privacy

- tokenflame makes no network requests. There is no telemetry. The report loads nothing from the
  internet: no CDN, no fonts, and a Content-Security-Policy that forbids it.
- It keeps sizes and labels, never contents. The report holds file paths, the first 80 characters
  of commands and the first words of your prompts, so you can recognise what you are looking at.
- The report is written to a directory only you can read.
- `--redact` replaces paths, commands and prompt text with placeholders before anything is
  written, so the report or the JSON can be shared. The share card never contains them.

## Adding an agent

A parser turns one agent's transcripts into a list of `Thread` objects: for every API request,
the usage numbers and the sizes of what entered the context since the previous request. That is
the whole interface; the attribution engine, the trees, the findings and the report work on
`Thread[]` and do not know which agent the data came from.

1. Read [docs/DATA-MODEL.md](docs/DATA-MODEL.md), sections 2 and 3.
2. Add `src/parsers/<agent>.js` next to `claude.js` and `codex.js`.
3. Add fixtures with made-up content under `test/fixtures/<agent>/` and a test.
4. Register it in `src/cli.js`.

Fixtures and demo data must be synthetic. Please do not put anything from a real transcript in
an issue or a pull request; `--redact --json` output is safe to attach.

## Development

```
npm test                                   # node --test, no dependencies
node bin/tokenflame.js --demo --no-open    # build the demo report
node scripts/make-demo-data.js             # regenerate the synthetic Claude Code demo data
node scripts/make-demo-codex.js            # regenerate the synthetic Codex demo data
```

## FAQ

**Is this what I am being charged?** On API billing, the total should be close to your bill for
the same requests. On a subscription, no: see "About the dollar figures" above.

**Why is "System prompt & tool definitions" so large?** Because it is sent with every request.
Thirty thousand tokens of tool definitions are cheap once and expensive three thousand times.
Disconnecting MCP servers you are not using is often the cheapest fix there is.

**The report says a lot of my spend is "carried". Is that waste?** Not by itself. Context is
what lets the agent work. The findings single out the carried context that bought you nothing:
copies, oversized results, and content that stayed long after its task was done.

**My numbers differ from another usage tool.** Check the period and the price table first.
tokenflame counts every API request once (Claude Code writes one line per content block, all
repeating the same usage), includes subagents, and prices 1-hour cache writes at their own rate.

**Does it work on Windows?** It is plain Node.js and the tests run on Windows, macOS and Linux
in CI.

## License

MIT
