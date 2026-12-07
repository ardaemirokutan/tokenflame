---
name: tokenflame
description: Find out why a Claude Code or Codex usage limit ran out and where the tokens went. Use when the user asks why their usage limit or quota ran out, where their tokens went, what is filling the context window, why Claude Code is so expensive this week, or how to make sessions cheaper. Runs the local tokenflame analyzer on the transcripts on disk, explains the biggest costs in plain language and offers concrete fixes.
argument-hint: "[period such as 30d, or a project name]"
allowed-tools: Bash(npx -y github:ardaemirokutan/tokenflame#v0.4.1 --findings*)
---

# tokenflame

tokenflame reads the transcripts that Claude Code, Codex CLI, Gemini CLI and Antigravity CLI (agy) keep on this machine and works out
what filled the context and what it cost. It needs Node 20 or later. npx downloads tokenflame from GitHub on the first run; the analysis itself
makes no network requests.

The user's request, if they typed one: $ARGUMENTS

## 1. Run the analysis

```
npx -y github:ardaemirokutan/tokenflame#v0.4.1 --findings
```

- Keep `--findings` first. Add the flags below after it.
- The default period is the last 7 days. If the user named a period, pass `--since <when>` (`24h`,
  `30d`, `2w`, or a date such as `2026-12-01`), or `--all` for everything on disk.
- If the user named a project, pass `--project <text>` (matches part of the project path). For one
  agent only, pass `--agent claude` or `--agent codex`.
- The output is one small JSON object: `meta`, `totals`, `insights` (sorted by estimated savings),
  `cats`, `warnings`.
- If it prints "No agent activity found", tell the user nothing was found in that period, offer to
  run again with `--all`, and stop. If `node` is missing or older than 20, say so and stop.

## 2. Write the full report

Run the same command with `--no-open` in place of `--findings`, keeping the period and project flags.
It writes one HTML file and prints its path on the `Report:` line and a `file://` link below it
(default `~/.cache/tokenflame/report.html`). Tell the user that path.

Then ask the user, in their language, whether to open the report in their browser. If they say yes,
run the same command again with `--open` in place of `--no-open` (it opens the system's default
browser and does not ask again). If that prints that no browser could be opened (a headless machine
or an SSH session), give them the `file://` link to open themselves. If they say no, leave it.

Add `--lang tr` when the user writes in Turkish, so the report and its findings are in Turkish.

## 3. Explain what you found

Start with the headline, from `totals`:

- `cost`: the total in dollars. It is API-equivalent (tokens at public API list prices), not what a
  subscriber pays. On a subscription, describe it as a measure of how fast the limit is used up.
- `costByKind.carry` divided by `cost`: the share that was carried context, meaning content already
  in the conversation that was sent again with every request. It is an estimate.
- `avoidableShare`: the share that looks avoidable. It is an estimate too. Say so for both.

Then give the first three entries of `insights`, in order. For each one: what happened, in one plain
sentence; its numbers, from `title`, `detail` and one or two `evidence` rows; and the estimated
saving (`savings` in dollars, `savingsShare` of the total).

- Every saving is an estimate of what a different habit would have cost. Call it an estimate each
  time. A finding with `savings` 0 is informational: no saving is claimed for it.
- Say which period and how many sessions the numbers cover. Round dollars to cents and shares to
  whole percents. Use only numbers that are in the JSON. Pass on anything in `warnings`.
- Explain a term the first time you use it. Example: the prompt cache makes a conversation cheap to
  send again for a short time; after a long pause it expires and the whole context is paid for again.
- If the user asks about the session they are in right now, add that `/context` shows the live
  context window. tokenflame shows what the context cost over time.

## 4. Offer fixes

Offer the fix for each finding you presented, by its `id`:

- `idle-rebuilds`: a habit. Run `/compact` or `/clear` before a break, or start a fresh session
  after one.
- `stale-context`: run `/clear` between unrelated tasks, and `/compact` when a task is finished.
- `heavy-results`: propose a short rule for the project's `CLAUDE.md`, such as:
  "Pipe long command output through `tail` or `grep` so that only the lines that matter are printed.
  Read large or generated files by line range, not whole."
  Adapt it to the commands and files in the evidence. Show the exact text and ask before you write it.
- `duplicates`: propose a rule the same way, such as: "Do not read a file again if it has not changed
  since you last read it. After an edit, read only the changed range."
- `baseline`: list the MCP servers and plugins that are connected (`claude mcp list`,
  `claude plugin list`) and ask which ones the user does not use. Explain how to turn one off: for a
  server, `/mcp`, select it, Disable; for a plugin, the Installed tab of `/plugin`, or
  `claude plugin disable <name>`. Long instruction files count here too. Change nothing yourself
  unless the user asks.
- `subagent-overhead`: every subagent loads its own system prompt and tools. Suggest fewer, larger
  delegations instead of many small ones, and short agent definitions with few tools.
- `thinking`: suggest a lower effort setting (`/effort`) for routine work, and the high setting only
  for hard problems.
- Any other `id`: pass on the finding's own `fix` text.

## Rules

- Answer in the user's language.
- Ask before you edit any file, setting, MCP server or plugin. Show the exact change first.
- Everything stays on this machine. Never put the findings, file paths, prompts or the report into a
  web request, an issue, a gist, a message or any tool that sends data elsewhere. If the user wants
  to share a report, `--redact` replaces paths, commands and prompt text with placeholders.
