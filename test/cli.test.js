import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, parseWhen, defaultReportPath } from '../src/cli.js';
import { redactThreads } from '../src/redact.js';
import { renderSummary, fmtMoney, fmtTokens, fmtPct } from '../src/term.js';

test('parseArgs reads flags, values and = form', () => {
  assert.deepEqual(parseArgs(['--since', '30d', '--no-open', '--agent=codex', '-h']), {
    since: '30d', 'no-open': true, agent: 'codex', help: true,
  });
});

test('parseArgs rejects unknown options, missing values and bad agents', () => {
  assert.throws(() => parseArgs(['--nope']), /Unknown option/);
  assert.throws(() => parseArgs(['--since']), /needs a value/);
  assert.throws(() => parseArgs(['--agent', 'cursor']), /claude, codex or all/);
  assert.throws(() => parseArgs(['report.html']), /Unexpected argument/);
});

test('parseWhen handles relative spans and dates', () => {
  const now = Date.UTC(2026, 11, 7, 12);
  assert.equal(parseWhen('7d', now), now - 7 * 86400e3);
  assert.equal(parseWhen('24h', now), now - 86400e3);
  assert.equal(parseWhen('2w', now), now - 14 * 86400e3);
  assert.equal(parseWhen('2026-12-01T00:00:00Z', now), Date.UTC(2026, 11, 1));
  assert.throws(() => parseWhen('soon', now), /Cannot read/);
});

const thread = () => ({
  source: 'claude', project: '/home/dev/acme-shop', sessionId: 's1', threadId: 'main', isSubagent: false,
  agentType: null, title: 'fix the checkout bug',
  requests: [{
    ts: 1, model: 'claude-sonnet-5-5', turn: 0, turnTitle: 'fix the checkout bug',
    usage: { input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1, thinking: 0 },
    added: [
      { cat: 'user', tool: 'prompt', target: '', chars: 20 },
      { cat: 'file', tool: 'Read', target: '/home/dev/acme-shop/src/cart.ts', chars: 900 },
      { cat: 'shell', tool: 'Bash', target: 'npm test -- cart', chars: 400 },
      { cat: 'mcp', tool: 'github', target: 'search_issues', chars: 50 },
    ],
    outputs: [{ kind: 'call', tool: 'Write', target: '/home/dev/acme-shop/src/cart.ts', chars: 300 }, { kind: 'text', chars: 10 }],
  }],
});

test('redactThreads hides paths, commands and prompts, keeps structure, is consistent', () => {
  const input = [thread()];
  const [out] = redactThreads(input, 'salt');
  const text = JSON.stringify(out);
  for (const secret of ['acme-shop', 'cart.ts', 'npm test', 'checkout']) assert.ok(!text.includes(secret), secret);
  const [prompt, file, shell, mcp] = out.requests[0].added;
  assert.equal(prompt.target, '');
  assert.match(file.target, /^file-[0-9a-f]{6}\.ts$/);
  assert.match(shell.target, /^shell-[0-9a-f]{6}$/);
  assert.equal(mcp.target, 'search_issues');
  assert.equal(out.requests[0].outputs[0].target, file.target, 'same path gives the same placeholder');
  assert.equal(out.requests[0].turnTitle, '');
  assert.equal(input[0].project, '/home/dev/acme-shop', 'input untouched');
  assert.notEqual(redactThreads(input, 'other')[0].project, out.project, 'salt changes placeholders');
});

test('formatters', () => {
  assert.equal(fmtMoney(1234.5), '$1,234.50');
  assert.equal(fmtTokens(412.6e6), '412.6M');
  assert.equal(fmtTokens(950), '950');
  assert.equal(fmtPct(0.004), '<1%');
  assert.equal(fmtPct(0.714), '71%');
});

test('renderSummary shows the headline, top categories and fixes without colour codes', () => {
  const data = {
    meta: { demo: true, sources: ['claude'], since: null, until: null, generatedAt: '2026-12-07T00:00:00Z' },
    totals: {
      cost: 100, costByKind: { fresh: 10, carry: 70, rebuild: 5, output: 15 },
      tokens: { input: 1e3, cacheRead: 9e6, cacheWrite: 5e5, output: 2e5 },
      requests: 1200, sessions: 4, cacheHitRate: 0.94, avoidableCost: 23, avoidableShare: 0.23,
      costByCat: { baseline: 40, file: 30, shell: 20, text: 10, hook: 0 },
    },
    cats: { baseline: { label: 'System prompt & tool definitions' }, file: { label: 'File reads & edits' } },
    insights: [
      { title: '8 cold-cache resumes re-wrote 1.1M tokens', fix: 'Compact before a break.', savings: 9.8 },
      { title: 'Informational', fix: 'x', savings: 0 },
    ],
    warnings: [],
  };
  const out = renderSummary(data);
  assert.ok(!out.includes('\x1b['));
  assert.match(out, /\$100\.00 API-equivalent/);
  assert.match(out, /70% of spend was context carried/);
  assert.match(out, /about 23% looks avoidable \(estimate\)/);
  assert.match(out, /40%\s+\$40\.00\s+System prompt & tool definitions/);
  assert.match(out, /1\.\s+\$9\.80\s+8 cold-cache resumes/);
  assert.ok(!out.includes('Informational'));
  assert.ok(!out.includes('hook'), 'zero-cost categories are hidden');
});

test('default report path is private to the user, never the shared temp directory', () => {
  assert.equal(defaultReportPath({ XDG_CACHE_HOME: '/x/cache' }, 'linux'), '/x/cache/tokenflame/report.html');
  const p = defaultReportPath({}, 'linux');
  assert.match(p, /\.cache[\\/]tokenflame[\\/]report\.html$/);
  assert.ok(!p.startsWith('/tmp'));
});
