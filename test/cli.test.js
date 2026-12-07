import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main, parseArgs, parseWhen, defaultReportPath, writePrivate } from '../src/cli.js';
import { mkdtemp, readFile, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactThreads } from '../src/redact.js';
import { priceFor } from '../src/pricing.js';
import { renderSummary, cleanText, fmtMoney, fmtTokens, fmtPct } from '../src/term.js';

// The CLI picks its language from the locale; these tests check the English output.
process.env.LC_ALL = 'C';

test('parseArgs reads flags, values and = form', () => {
  assert.deepEqual(parseArgs(['--since', '30d', '--no-open', '--agent=codex', '-h']), {
    since: '30d', 'no-open': true, agent: 'codex', help: true,
  });
});

test('parseArgs rejects unknown options, missing values and bad agents', () => {
  assert.throws(() => parseArgs(['--nope']), /Unknown option/);
  assert.throws(() => parseArgs(['--since']), /needs a value/);
  assert.throws(() => parseArgs(['--out', '--redact']), /--out needs a value/, 'a flag is never taken as a value');
  assert.deepEqual(parseArgs(['--out=--odd.html', '--redact']), { out: '--odd.html', redact: true });
  assert.throws(() => parseArgs(['--redact=no']), /does not take a value/);
  assert.throws(() => parseArgs(['--agent', 'cursor']), /claude, codex, agy, gemini or all/);
  assert.throws(() => parseArgs(['report.html']), /Unexpected argument/);
});

test('parseWhen handles relative spans and dates', () => {
  const now = Date.UTC(2026, 11, 7, 12);
  assert.equal(parseWhen('7d', now), now - 7 * 86400e3);
  assert.equal(parseWhen('24h', now), now - 86400e3);
  assert.equal(parseWhen('2w', now), now - 14 * 86400e3);
  assert.equal(parseWhen('2026-12-01T00:00:00Z', now), Date.UTC(2026, 11, 1));
  // A bare date is a local calendar day: its first millisecond, or its last when it ends a period.
  assert.equal(parseWhen('2026-12-01', now), new Date(2026, 11, 1).getTime());
  assert.equal(parseWhen('2026-12-01', now, { end: true }), new Date(2026, 11, 2).getTime() - 1);
  assert.throws(() => parseWhen('soon', now), /Cannot read/);
  assert.throws(() => parseWhen('2026-13-01', now), /Cannot read/, 'a date that rolls over is rejected');
  assert.throws(() => parseWhen('2026-02-30', now, { end: true }), /Cannot read/);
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

test('redactThreads hides everything the transcript defines, keeps product names, never merges two texts', () => {
  const input = [thread(), { ...thread(), sessionId: 's2', project: '/home/dev/acme-api', agentType: 'my-private-agent', isSubagent: true, threadId: 'abc123' }];
  input[0].requests[0].added.push({ cat: 'memory', tool: 'team-rules.md', target: '/home/dev/acme-shop/team-rules.md', chars: 10, sig: '10:abc' });
  input[0].requests[0].model = 'acme-internal-model';
  input[0].requests[0].outputs.push({ kind: 'call', tool: 'acme_tracker', target: 'create_ticket', chars: 5 });
  input[1].requests[0].model = 'claude-sonnet-5-5-acme-proxy';
  const [out, sub] = redactThreads(input);
  const text = JSON.stringify([out, sub]);
  for (const secret of ['acme', 'cart.ts', 'npm test', 'checkout', 'team-rules', 'github', 'search_issues', 'my-private-agent', 'create_ticket', '10:abc']) {
    assert.ok(!text.includes(secret), secret);
  }
  const [prompt, file, shell, mcp, memory] = out.requests[0].added;
  assert.equal(prompt.tool, 'prompt');
  assert.equal(prompt.target, '');
  assert.equal(file.tool, 'Read', 'product tool names stay');
  assert.match(file.target, /^file-\d+\.ts$/);
  assert.equal(shell.tool, 'Bash');
  assert.match(shell.target, /^shell-\d+$/);
  assert.match(mcp.tool, /^label-\d+$/);
  assert.match(mcp.target, /^mcp-\d+$/);
  assert.match(memory.tool, /^label-\d+$/);
  input[0].requests[0].outputs.push({ kind: 'call', tool: 'github', target: 'search_issues', chars: 5 });
  assert.equal(redactThreads(input)[0].requests[0].outputs.at(-1).tool, redactThreads(input)[0].requests[0].added[3].tool, 'a custom tool has one placeholder on its call and its result');
  assert.ok(!out.requests[0].model.includes('acme') && !out.requests[0].model.includes('internal'), 'an unlisted model id is replaced by the public key it is priced as');
  assert.ok(sub.requests[0].model === 'claude-sonnet-5-5' || /^model-\d+$/.test(sub.requests[0].model), 'a private suffix on a known model id is dropped');
  assert.equal(out.requests[0].outputs[0].target, file.target, 'same path gives the same placeholder');
  assert.equal(out.requests[0].turnTitle, '');
  assert.notEqual(out.project, sub.project);
  assert.notEqual(out.sessionId, sub.sessionId);
  assert.match(sub.agentType, /^agent-\d+$/);
  assert.equal(out.agentType, null);
  assert.equal(input[0].project, '/home/dev/acme-shop', 'input untouched');
});

test('redaction placeholders are collision-free for many distinct inputs', () => {
  const many = Array.from({ length: 5000 }, (_, i) => ({ ...thread(), sessionId: 'id' + i, requests: [] }));
  assert.equal(new Set(redactThreads(many).map((t) => t.sessionId)).size, 5000);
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
  assert.match(out, /70% of spend was context carried over from earlier requests \(estimate\)/);
  assert.match(out, /about 23% looks avoidable \(estimate\)/);
  assert.match(out, /40%\s+\$40\.00\s+System prompt & tool definitions/);
  assert.match(out, /1\.\s+\$9\.80\s+8 cold-cache resumes/);
  assert.ok(!out.includes('Informational'));
  assert.ok(!out.includes('hook'), 'zero-cost categories are hidden');
});

test('default report path is private to the user, never the shared temp directory', () => {
  assert.equal(defaultReportPath({ XDG_CACHE_HOME: '/x/cache' }, 'linux'), join('/x/cache', 'tokenflame', 'report.html'));
  const p = defaultReportPath({}, 'linux');
  assert.match(p, /\.cache[\\/]tokenflame[\\/]report\.html$/);
  assert.ok(!p.startsWith('/tmp'));
});

test('writePrivate replaces a symlink instead of following it and never keeps loose permissions', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf-test-'));
  const victim = join(dir, 'victim.txt');
  const report = join(dir, 'report.html');
  await writeFile(victim, 'untouched');
  await symlink(victim, report);
  await writePrivate(report, 'new report');
  assert.equal(await readFile(victim, 'utf8'), 'untouched');
  assert.equal(await readFile(report, 'utf8'), 'new report');
  await chmod(report, 0o644);
  await writePrivate(report, 'again');
  assert.equal((await stat(report)).mode & 0o777, 0o600);
});

test('terminal output strips control characters from transcript text', () => {
  assert.equal(cleanText('bad\x1b[2Jname\u0007'), 'bad [2Jname ');
});

test('redaction never changes what a request costs: a model is replaced by the key it is priced as', () => {
  for (const id of ['claude-opus-9', 'claude-sonnet-5-5-acme-proxy', 'totally-unknown-model', 'gpt-5.3-codex']) {
    const t = thread();
    t.requests[0].model = id;
    const redacted = redactThreads([t])[0].requests[0].model;
    const before = priceFor(id), after = priceFor(redacted);
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']) assert.equal(after[k], before[k], `${id} ${k}`);
  }
});

test('--findings prints a small JSON with totals and findings, no trees', async () => {
  let out = '';
  const io = { out: { write: (s) => (out += s) }, err: { write: () => {} } };
  assert.equal(await main(['--demo', '--findings'], io), 0);
  const data = JSON.parse(out);
  assert.deepEqual(Object.keys(data).sort(), ['cats', 'insights', 'meta', 'totals', 'warnings']);
  assert.ok(data.insights.length >= 4 && data.totals.cost > 0);
  assert.ok(out.length < 40000, `findings output stays small (${out.length} bytes)`);
});
