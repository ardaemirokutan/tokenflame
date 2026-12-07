import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgy } from '../src/parsers/agy.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'agy', 'brain');
const res = await parseAgy({ dir: DIR });
const a = res.threads.find((t) => t.sessionId.startsWith('aaaaaaaa'));
const b = res.threads.find((t) => t.sessionId.startsWith('bbbbbbbb'));
const label = ({ cat, tool, target }) => `${cat}|${tool}|${target}`;

test('one thread per session, one source per session (chunks and copies are not added up)', () => {
  assert.equal(res.threads.length, 2);
  assert.equal(a.requests.length, 3);
  assert.equal(b.requests.length, 2); // only chunk files: read in order, joined
  assert.deepEqual(res.stats, { files: 3, lines: 14, badLines: 1, requests: 5 });
  assert.deepEqual({ ...a, requests: undefined }, { source: 'agy', project: '/home/dev/acme-shop/src', sessionId: a.sessionId, threadId: 'main', isSubagent: false, agentType: null, title: 'Fix the cart total rounding bug', requests: undefined });
});

test('usage: input_tokens excludes cache_read_tokens, prompt size grows between responses', () => {
  assert.deepEqual(a.requests[0].usage, { input: 10000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 300, thinking: 0 });
  const size = (r) => r.usage.input + r.usage.cacheRead;
  assert.deepEqual(a.requests.map(size), [10000, 12501, 12801]);
  assert.equal(a.requests[0].model, 'gemini-4-neon-medium');
  assert.equal(b.requests[0].model, 'gemini-4-hydrogen-low');
});

test('tool results are matched to their calls in order and categorised', () => {
  assert.deepEqual(a.requests[1].added.map(label), [
    'file|read_file|/home/dev/acme-shop/src/cart.js',
    'shell|run_command|npm test',
    'search|grep_search|/home/dev/acme-shop/src',
    'web|search_web|js rounding money', // an error result still sits in the context
  ]);
  assert.deepEqual(a.requests[2].added.map(label), ['file|write_file|/home/dev/acme-shop/src/cart.js']);
  assert.deepEqual(b.requests[1].added.map(label), ['other|mystery_tool|']);
});

test('prompt, metadata and outputs', () => {
  assert.deepEqual(a.requests[0].added.map(label), ['user|prompt|', 'hook|metadata|']);
  assert.equal(a.requests[0].turnTitle, 'Fix the cart total rounding bug');
  assert.deepEqual(a.requests[0].outputs.map((o) => o.kind), ['thinking', 'call', 'call', 'call', 'call']);
  assert.deepEqual(a.requests[2].outputs.map((o) => o.kind), ['text']);
});

test('a bad line is counted and skipped; filters and missing dir are quiet', async () => {
  assert.ok(res.warnings.some((w) => /1 unreadable lines/.test(w)));
  assert.equal((await parseAgy({ dir: DIR, project: 'nothing-like-this' })).threads.length, 0);
  assert.equal((await parseAgy({ dir: DIR, until: Date.parse('2026-12-01T12:00:00Z') })).threads.length, 1);
  const none = await parseAgy({ dir: join(DIR, 'missing') });
  assert.deepEqual(none.threads, []);
  assert.deepEqual(none.warnings, []);
});
