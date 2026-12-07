import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGemini } from '../src/parsers/gemini.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'gemini', 'tmp');
const res = await parseGemini({ dir: DIR, project: 'acme-shop' });
const legacy = res.threads.find((t) => t.sessionId.startsWith('aaaa1111'));
const main = res.threads.find((t) => t.sessionId.startsWith('bbbb2222') && !t.isSubagent);
const sub = res.threads.find((t) => t.isSubagent);
const label = ({ cat, tool, target }) => `${cat}|${tool}|${target}`;
const u = (input, cacheRead, output, thinking) => ({ input, cacheRead, cacheWrite5m: 0, cacheWrite1h: 0, output, thinking });

test('legacy JSON, JSONL and the nested subagent each give one thread', () => {
  assert.equal(res.threads.length, 3);
  assert.equal(legacy.source, 'gemini');
  assert.equal(legacy.title, 'Show the cart total code');
  assert.deepEqual([sub.threadId, sub.sessionId.startsWith('bbbb2222'), sub.project, sub.requests.length], ['sub-1', true, '/home/dev/acme-shop', 1]);
  assert.deepEqual([main.threadId, main.isSubagent, main.project], ['main', false, '/home/dev/acme-shop/src']);
});

test('tokens: input includes cached, thoughts are added to output and kept as thinking', () => {
  assert.deepEqual(legacy.requests.map((r) => r.usage), [u(9000, 0, 120, 0), u(600, 9000, 280, 80)]);
  assert.equal(legacy.requests[0].model, 'gemini-3-flash-preview');
  // prompt size = input + cacheRead = the API's promptTokenCount
  assert.deepEqual(main.requests.map((r) => r.usage.input + r.usage.cacheRead), [12000, 13500, 15000]);
});

test('amended and rewound messages are counted once, an absent tokens object is not a request', () => {
  // g1 is written twice (without, then with tokens) and patched: one request. g3 is rewound away. g4 has no tokens.
  assert.deepEqual(main.requests.map((r) => r.usage), [u(4000, 8000, 700, 500), u(1500, 12000, 150, 0), u(1000, 14000, 140, 20)]);
  assert.deepEqual(main.requests.map((r) => r.turn), [0, 0, 2]);
  assert.ok(res.warnings.some((w) => /1 responses removed by rewinds/.test(w)));
  assert.ok(res.warnings.some((w) => /1 responses without token counts/.test(w)));
});

test('tool results from a $patch and the unmeasured reply stay in the context', () => {
  assert.deepEqual(main.requests[1].added.map(label), ['file|read_file|/home/dev/acme-shop/src/cart.js']);
  assert.deepEqual(main.requests[2].added.map(label), ['user|prompt|', 'user|prompt|', 'other|gemini|(unmeasured reply)', 'shell|run_shell_command|npm test']);
  assert.deepEqual(main.requests[0].outputs.map((o) => o.kind), ['call']);
  assert.equal(main.requests[0].turnTitle, 'Fix the cart total rounding bug');
});

test('a bad line is counted and skipped; filters and missing dir are quiet', async () => {
  assert.ok(res.warnings.some((w) => /1 unreadable records/.test(w)));
  assert.equal(res.stats.badLines, 1);
  assert.equal((await parseGemini({ dir: DIR, project: 'nothing-like-this' })).threads.length, 0);
  assert.equal((await parseGemini({ dir: DIR, until: Date.parse('2026-12-01T12:00:00Z') })).threads.length, 1);
  const none = await parseGemini({ dir: join(DIR, 'missing') });
  assert.deepEqual([none.threads, none.warnings], [[], []]);
});

test('real CLI layout: project from .project_root, the session_context block is context not the title, a rewritten message is billed once', async () => {
  const { threads } = await parseGemini({ dir: DIR, project: 'acme-api' });
  assert.equal(threads.length, 1);
  const [t] = threads;
  assert.equal(t.project, '/home/dev/acme-api');
  assert.equal(t.title, 'Why does the invoice total round down?');
  assert.equal(t.requests.length, 2, 'g1 is logged twice with the same id');
  const [r1, r2] = t.requests;
  assert.deepEqual([r1.usage.input, r1.usage.cacheRead, r1.usage.output], [9000, 0, 100]);
  assert.deepEqual([r2.usage.input, r2.usage.cacheRead, r2.usage.output], [5300, 4000, 40]);
  assert.ok(r1.added.some((i) => i.cat === 'memory' && i.tool === 'session context'));
  assert.equal(r1.turn, 0);
});
