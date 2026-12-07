# tokenflame
Flame graph of where an AI coding agent's tokens went (Claude Code, Codex CLI). Public open-source repo.

- Commands: `npm test` (node --test), `node bin/tokenflame.js --demo --no-open --out /tmp/tf.html`.
- After changing the report, the engine or the demo data: `node scripts/qa-report.js /tmp/tf.html` (headless browser QA), then refresh the published visuals with `node scripts/record-demo.js /tmp/tf.html docs/assets` and `node bin/tokenflame.js --demo --no-open --out docs/index.html && chmod 644 docs/index.html`. Playwright is a global dev tool, not a dependency.
- Contract between modules: `docs/DATA-MODEL.md`. Read it before touching parsers, engine or report. Change the contract only together with every module that uses it.
- Layout: `src/parsers/` (transcripts -> Thread[]), `src/engine.js` (attribution), `src/trees.js`, `src/insights.js`, `src/reportdata.js`, `src/report.js` + `src/report/` (single-file HTML), `src/cli.js`, `scripts/` (dev only), `demo/` (synthetic data).
- Hard rules:
  - Zero runtime dependencies. Plain ESM JavaScript, Node >= 20, no build step.
  - Nothing from a real transcript may enter the repo: no real paths, prompts, usernames, hostnames. Fixtures and demo data are synthetic (fictional project "acme-shop", user "dev").
  - The tool never sends data anywhere. No network calls at runtime. The HTML report loads nothing external (no CDN, no web fonts).
  - Every number shown to the user is either measured (from usage fields) or labeled as an estimate.
  - English for code, comments and docs. UI text lives in `src/i18n/` (en is the default, tr must have every key: test/i18n.test.js). No emoji.
