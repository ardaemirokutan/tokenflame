import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCodex } from '../src/parsers/codex.js';
import { buildDemoCodex } from '../scripts/make-demo-codex.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIX = join(ROOT, 'test', 'fixtures', 'codex');
const MODERN = join(FIX, 'modern', 'sessions');
const LEGACY = join(FIX, 'legacy', 'sessions');
const MAIN = '11111111-1111-4111-8111-111111111111';
const REVIEW_PARENT = '22222222-2222-4222-8222-222222222222';
const REVIEWER = '33333333-3333-4333-8333-333333333333';

const modern = await parseCodex({ dir: MODERN });
const legacy = await parseCodex({ dir: LEGACY });
const main = modern.threads.find((t) => t.sessionId === MAIN);
const old = legacy.threads[0];
const label = ({ cat, tool, target }) => `${cat}|${tool}|${target}`;
const promptSize = (u) => u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h;

test('one request per model response, with thread identity from session_meta', () => {
  assert.equal(modern.threads.length, 2);
  assert.equal(main.requests.length, 7);
  assert.deepEqual(
    { ...main, requests: undefined },
    { source: 'codex', project: '/home/dev/acme-shop', sessionId: MAIN, threadId: 'main', isSubagent: false, agentType: null, title: 'Fix the cart total rounding bug', requests: undefined },
  );
  assert.deepEqual(modern.stats, { files: 3, lines: 61, badLines: 1, requests: 8 });
  assert.ok(main.requests.every((r, i, all) => i === 0 || r.ts > all[i - 1].ts));
  assert.equal(main.requests[0].ts, Date.parse('2026-12-01T10:00:13.000Z'));
});

test('usage: cached and cache-written tokens are taken out of input', () => {
  assert.deepEqual(main.requests[0].usage, { input: 10000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 120, thinking: 80 });
  // input_tokens 10400 = 9984 read from cache + 256 written to it + 160 uncached
  assert.deepEqual(main.requests[1].usage, { input: 160, cacheRead: 9984, cacheWrite5m: 256, cacheWrite1h: 0, output: 90, thinking: 0 });
  assert.equal(promptSize(main.requests[1].usage), 10400);
  // the per-request sums equal the last cumulative total in the file
  const sum = main.requests.reduce((a, r) => ({ prompt: a.prompt + promptSize(r.usage), read: a.read + r.usage.cacheRead, out: a.out + r.usage.output, think: a.think + r.usage.thinking }), { prompt: 0, read: 0, out: 0, think: 0 });
  assert.deepEqual(sum, { prompt: 76500, read: 52352, out: 630, think: 230 });
});

test('reasoning: inside output when the log says so, added when it is not', () => {
  assert.deepEqual([main.requests[5].usage.output, main.requests[5].usage.thinking], [200, 150]);
  // no flag, total = input + output + reasoning: reasoning was counted outside output_tokens
  assert.deepEqual(old.requests[0].usage, { input: 5000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 250, thinking: 200 });
  // last_usage_includes_reasoning: false
  assert.deepEqual([old.requests[2].usage.output, old.requests[2].usage.thinking], [100, 60]);
});

test('context items: instructions, prompt and tool outputs by category', () => {
  // the system prompt, tool definitions and tool lists are left to the baseline
  assert.deepEqual(main.requests[0].added.map(label), ['memory|host_skills|', 'memory|permissions|', 'memory|AGENTS.md|', 'hook|environment|', 'user|prompt|']);
  assert.deepEqual(
    main.requests.slice(1).map((r) => r.added.map(label)),
    [
      ['shell|exec_command|rg -n "roundTotal" src'],
      ['file|apply_patch|src/cart.js'],
      ['mcp|acme_docs|search'],
      ['web|web__run|js round to two decimals'],
      ['image|view_image|docs/cart.png'],
      ['shell|exec_command|rg -n "roundTotal" src', 'user|prompt|'],
    ],
  );
  const [first, , , , image, again] = main.requests.slice(1).map((r) => r.added[0]);
  assert.equal(first.chars, 'Script completed\nWall time 0.2 seconds\nOutput:\n'.length + 'src/cart.js:12:function roundTotal(total) {\n'.length);
  assert.equal(first.sig, again.sig, 'same output after a different wall time is the same content');
  assert.equal(image.chars, 2000);
  assert.equal(image.sig, undefined);
});

test('outputs: thinking, text and tool calls', () => {
  assert.deepEqual(main.requests[0].outputs, [
    { kind: 'thinking', chars: 30 },
    { kind: 'call', tool: 'exec_command', target: 'rg -n "roundTotal" src', chars: 71 },
  ]);
  assert.deepEqual(main.requests[1].outputs.map((o) => [o.kind, o.tool, o.target]), [['text', undefined, undefined], ['call', 'apply_patch', 'src/cart.js']]);
  assert.deepEqual(main.requests[2].outputs.map((o) => [o.kind, o.tool, o.target]), [['call', 'acme_docs', 'search']]);
  assert.deepEqual(main.requests[6].outputs, [{ kind: 'text', chars: 'Added test/cart.test.js.'.length }]);
});

test('rate limits are captured; a repeated token_count updates them without adding a request', () => {
  assert.deepEqual(main.requests[0].limit, { primaryPct: 11, primaryWindowMin: 300, secondaryPct: 40, secondaryWindowMin: 10080 });
  assert.deepEqual(main.requests[1].limit, { primaryPct: 13, primaryWindowMin: 300, secondaryPct: 41, secondaryWindowMin: 10080 });
  assert.deepEqual(main.requests.map((r) => r.limit.primaryPct), [11, 13, 13, 14, 14, 15, 16]);
  assert.deepEqual(old.requests[0].limit, { primaryPct: 6, primaryWindowMin: 299 });
  assert.equal(old.requests[1].limit, undefined);
});

test('turns, turn titles and model follow the prompts and turn_context', () => {
  assert.deepEqual(main.requests.map((r) => r.turn), [0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(main.requests.map((r) => r.turnTitle), ['Fix the cart total rounding bug', undefined, undefined, undefined, undefined, undefined, 'Now add a test for it']);
  assert.deepEqual(main.requests.map((r) => r.model), [...Array(6).fill('gpt-6.2-codex'), 'gpt-6.2-mini']);
});

test('a file with no usage gives no thread; bad lines and unknown records are counted, not fatal', () => {
  assert.equal(modern.threads.some((t) => t.sessionId === REVIEW_PARENT && !t.isSubagent), false);
  assert.deepEqual(modern.warnings, [
    'codex: 1 of 3 session files have no token usage and were skipped',
    'codex: 1 unreadable lines were skipped',
    'codex: 1 responses without a usage record were skipped',
    'codex: 2 records of unknown type were skipped (mystery_line, response_item/ghost_snapshot)',
  ]);
});

test('a subagent thread keeps its parent session id', () => {
  const sub = modern.threads.find((t) => t.isSubagent);
  assert.deepEqual(
    { ...sub, requests: undefined },
    { source: 'codex', project: '/home/dev/acme-api', sessionId: REVIEW_PARENT, threadId: REVIEWER, isSubagent: true, agentType: 'review', title: 'Review the diff against main', requests: undefined },
  );
  assert.deepEqual(sub.requests[0].usage, { input: 4288, cacheRead: 3712, cacheWrite5m: 0, cacheWrite1h: 0, output: 30, thinking: 0 });
  assert.deepEqual(sub.requests[0].added.map(label), ['user|task prompt|']);
  assert.equal(sub.requests[0].turnTitle, 'Review the diff against main');
});

test('older layout: token_count only, function calls, wrapper tags', () => {
  assert.deepEqual(legacy.warnings, []);
  assert.equal(old.sessionId, '44444444-4444-4444-8444-444444444444');
  assert.equal(old.title, 'Why is the cart total wrong?');
  assert.equal(old.requests.length, 5);
  assert.deepEqual(old.requests[0].added.map(label), ['memory|AGENTS.md|', 'hook|environment_context|', 'user|prompt|']);
  assert.deepEqual(old.requests[0].outputs, [
    { kind: 'thinking', chars: '**Looking at the cart**'.length },
    { kind: 'call', tool: 'shell', target: 'cat src/cart.js', chars: 76 },
  ]);
  assert.deepEqual(old.requests.slice(1).map((r) => r.added.map(label)), [['shell|shell|cat src/cart.js'], ['shell|local_shell|npm test'], ['other|update_plan|'], ['user|prompt|']]);
  // only the running total was logged for the second response: usage is the difference
  assert.deepEqual(old.requests[1].usage, { input: 436, cacheRead: 4864, cacheWrite5m: 0, cacheWrite1h: 0, output: 30, thinking: 0 });
  assert.deepEqual(old.requests.map((r) => r.turn), [0, 0, 0, 0, 1]);
  assert.deepEqual(old.requests.map((r) => Boolean(r.compacted)), [false, false, false, false, true]);
  assert.equal(old.requests.reduce((a, r) => a + promptSize(r.usage), 0), 22200);
});

test('filters: project substring, since (file mtime), until; missing directory', async () => {
  const api = await parseCodex({ dir: MODERN, project: 'ACME-API' });
  assert.deepEqual(api.threads.map((t) => t.project), ['/home/dev/acme-api']);
  assert.equal(api.stats.requests, 1);
  assert.equal((await parseCodex({ dir: MODERN, until: Date.parse('2026-12-01T10:30:00Z') })).threads.length, 1);
  assert.equal((await parseCodex({ dir: MODERN, until: Date.parse('2026-11-01T00:00:00Z') })).threads.length, 0);
  assert.deepEqual((await parseCodex({ dir: MODERN, since: Date.now() + 86_400_000 })).stats, { files: 0, lines: 0, badLines: 0, requests: 0 });
  assert.deepEqual(await parseCodex({ dir: join(FIX, 'does-not-exist') }), { threads: [], warnings: [], stats: { files: 0, lines: 0, badLines: 0, requests: 0 } });
});

test('default directory is $CODEX_HOME/sessions', async () => {
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(FIX, 'legacy');
  try {
    assert.equal((await parseCodex()).threads[0].sessionId, '44444444-4444-4444-8444-444444444444');
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test('demo: the generator is deterministic, matches the files on disk and parses to its own numbers', async () => {
  const demo = buildDemoCodex();
  assert.deepEqual(buildDemoCodex(), demo);
  for (const f of demo.files) assert.equal(readFileSync(join(ROOT, 'demo', 'codex', f.path), 'utf8'), f.content, `${f.path} is stale: run node scripts/make-demo-codex.js`);
  assert.ok(demo.files.reduce((a, f) => a + Buffer.byteLength(f.content), 0) < 1_000_000);

  const { threads, warnings, stats } = await parseCodex({ dir: join(ROOT, 'demo', 'codex', 'sessions') });
  assert.deepEqual(warnings, []);
  assert.deepEqual(stats, { files: 3, lines: stats.lines, badLines: 0, requests: demo.sessions.reduce((a, s) => a + s.requests, 0) });
  assert.equal(threads.length, 3);
  for (const th of threads) {
    const want = demo.sessions.find((s) => s.sessionId === th.sessionId);
    assert.equal(th.project, '/home/dev/acme-api');
    assert.ok(want.title.startsWith(th.title.replace(/…$/, '')));
    assert.ok(th.requests.length >= 40 && th.requests.length <= 150);
    assert.equal(th.requests.length, want.requests);
    assert.equal(th.requests.at(-1).turn + 1, want.turns);
    assert.ok(th.requests.every((r) => r.model === 'gpt-5.3-codex' && r.outputs.length > 0));
    const sum = th.requests.reduce((a, r) => ({ prompt: a.prompt + promptSize(r.usage), read: a.read + r.usage.cacheRead, out: a.out + r.usage.output, think: a.think + r.usage.thinking }), { prompt: 0, read: 0, out: 0, think: 0 });
    assert.deepEqual(sum, { prompt: want.total.input_tokens, read: want.total.cached_input_tokens, out: want.total.output_tokens, think: want.total.reasoning_output_tokens });
    assert.deepEqual(th.requests.at(-1).limit, want.limit);
    const pcts = th.requests.map((r) => r.limit.primaryPct);
    assert.ok(pcts.every((p, i) => i === 0 || p >= pcts[i - 1]) && pcts.at(-1) > pcts[0], 'the short-window percentage climbs');
  }
  // the session about the flaky test carries one very large test log from early on
  const big = threads[0].requests.slice(0, 6).flatMap((r) => r.added).filter((it) => it.chars > 40_000);
  assert.deepEqual(big.map(label), ['shell|exec_command|npm test -- --verbose 2>&1']);
});
