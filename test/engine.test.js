import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, CATS } from '../src/engine.js';
import { priceFor } from '../src/pricing.js';
import { TEST_PRICES, item, near, noon, part, randomThreads, request, thread } from './helpers/threads.js';

// TEST_PRICES per token: cache read 1e-6, 5 minute write 12.5e-6, 1 hour write 20e-6,
// uncached input 10e-6, output 50e-6.
const run = (requests, opts = {}, t = {}) => analyze([thread({ ...t, requests })], { prices: TEST_PRICES, ...opts });
const find = (a, cat, tool, target) =>
  a.items.find((it) => it.cat === cat && (tool === undefined || it.tool === tool) && (target === undefined || it.target === target));
const sumOf = (list, f) => list.reduce((s, x) => s + f(x), 0);
const t0 = noon(2);
const CART = '/home/dev/acme-shop/src/cart.js';

// ---------------------------------------------------------------------------------------------
// Invariants on randomised threads
// ---------------------------------------------------------------------------------------------

function expectedCost(req) {
  const u = req.usage;
  const p = priceFor(req.model, u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h);
  return (u.input * p.input + u.cacheRead * p.cacheRead + u.cacheWrite5m * p.cacheWrite5m + u.cacheWrite1h * p.cacheWrite1h + u.output * p.output) / 1e6;
}

function assertNoNegatives(value, path = 'analysis') {
  if (typeof value === 'number') assert.ok(Number.isFinite(value) && value >= 0, `${path} = ${value}`);
  else if (Array.isArray(value)) value.forEach((v, i) => assertNoNegatives(v, `${path}[${i}]`));
  else if (value && typeof value === 'object') for (const k in value) assertNoNegatives(value[k], `${path}.${k}`);
}

function checkInvariants(threads, opts = {}) {
  let counted = 0;
  const a = analyze(threads, {
    ...opts,
    onRequest(th, i, info) {
      // (c) the context holds exactly this request's prompt, nothing more, nothing less
      assert.ok(Math.abs(info.ctxTokens - info.promptTokens) <= 1e-9 * Math.max(1, info.promptTokens), `ctx ${info.ctxTokens} vs prompt ${info.promptTokens}`);
      if (!info.counted) return assert.equal(info.cost, 0);
      counted++;
      // (a) what the entries were charged is what the API charged for the request
      near(info.cost, expectedCost(th.requests[i]), `request ${i} of ${th.threadId}:`);
    },
  });
  // (b) one total, however it is sliced
  const total = a.totals.cost;
  assert.equal(a.totals.requests, counted);
  near(sumOf(a.threads, (t) => t.cost), total, 'threads:');
  near(sumOf(a.items, (it) => it.cost), total, 'items:');
  near(sumOf(a.days, (d) => d.cost), total, 'days:');
  near(sumOf(Object.values(a.totals.costByModel), (v) => v), total, 'models:');
  near(sumOf(Object.values(a.totals.costByCat), (v) => v), total, 'categories:');
  near(sumOf(Object.values(a.totals.costByKind), (v) => v), total, 'kinds:');
  for (const kind of ['fresh', 'carry', 'rebuild', 'output']) {
    near(sumOf(a.items, (it) => it.costByKind[kind]), a.totals.costByKind[kind], `items ${kind}:`);
    near(sumOf(a.days, (d) => d.costByKind[kind]), a.totals.costByKind[kind], `days ${kind}:`);
  }
  assert.equal(sumOf(a.days, (d) => d.requests), counted);
  assert.equal(sumOf(a.threads, (t) => t.requests), counted);
  for (const t of a.threads) {
    near(sumOf(t.turns, (turn) => turn.cost), t.cost, 'turns:');
    near(sumOf(Object.values(t.costByModel), (v) => v), t.cost, 'thread models:');
    assert.equal(sumOf(t.turns, (turn) => turn.requests), t.requests);
    for (const turn of t.turns) near(sumOf(Object.values(turn.costByCat), (v) => v), turn.cost, 'turn categories:');
  }
  for (const t of a.threads) {
    // One window rule for entry sizes: an entry's tokens count where the entry is first charged,
    // so turns, per-model rows and items of a thread agree category by category.
    const mine = a.items.filter((it) => it.sessionId === t.sessionId && it.threadId === t.threadId);
    for (const [cat] of CATS) {
      const inItems = sumOf(mine.filter((it) => it.cat === cat), (it) => it.tokens);
      near(sumOf(t.turns, (turn) => turn.tokensByCat[cat] ?? 0), inItems, `turn tokens of ${cat}:`);
      near(sumOf(t.byModel.filter((r) => r.cat === cat), (r) => r.tokens), inItems, `model tokens of ${cat}:`);
    }
    assert.equal(sumOf(t.byModel, (r) => r.n), sumOf(mine, (it) => it.n));
    // Each model is charged what the requests it served cost.
    for (const model of Object.keys(t.costByModel)) near(sumOf(t.byModel.filter((r) => r.model === model), (r) => r.cost), t.costByModel[model], `rows of ${model}:`);
    for (const r of t.byModel) near(sumOf(Object.values(r.costByKind), (v) => v), r.cost, 'model row kinds:');
  }
  for (const it of a.items) {
    near(sumOf(Object.values(it.costByKind), (v) => v), it.cost, 'item kinds:');
    assert.ok(it.staleCost <= it.costByKind.carry * (1 + 1e-9), 'stale cost is part of carry');
  }
  for (const g of a.dupes) assert.ok(g.copies >= 2 && g.wastedCost > 0);
  assert.ok(a.heavy.length <= 200);
  for (const o of a.heavy) assert.ok(o.tokens >= 2000 && o.cat !== 'baseline');
  for (let k = 1; k < a.heavy.length; k++) assert.ok(a.heavy[k - 1].cost >= a.heavy[k].cost);
  const big = a.oversized;
  assert.ok(big.savings <= big.cost * (1 + 1e-9) && big.staleSavings <= big.savings * (1 + 1e-9));
  near(sumOf(Object.values(big.byCat), (v) => v), big.savings, 'oversized by category:');
  assert.equal(big.top.length, Math.min(5, big.n));
  for (const o of big.top) assert.ok(o.tokens > 10_000 && ['file', 'shell', 'search', 'web', 'mcp', 'subagent', 'other'].includes(o.cat));
  const cats = new Set(CATS.map((c) => c[0]));
  for (const it of a.items) assert.ok(cats.has(it.cat), it.cat);
  // (d) nothing negative, nothing NaN
  assertNoNegatives(a);
  return a;
}

test('invariants hold on randomised threads', () => {
  let requests = 0;
  for (let seed = 1; seed <= 25; seed++) requests += checkInvariants(randomThreads(seed)).totals.requests;
  assert.ok(requests > 5000, `only ${requests} requests exercised`);
});

test('invariants hold inside a time window, and two halves add up to the whole', () => {
  for (let seed = 101; seed <= 110; seed++) {
    const threads = randomThreads(seed, 8);
    const stamps = threads.flatMap((t) => t.requests.map((r) => r.ts)).sort((a, b) => a - b);
    const mid = stamps[stamps.length >> 1];
    const all = checkInvariants(threads);
    const late = checkInvariants(threads, { since: mid });
    const early = checkInvariants(threads, { until: mid - 1 });
    assert.equal(early.totals.requests + late.totals.requests, all.totals.requests);
    near(early.totals.cost + late.totals.cost, all.totals.cost, 'halves:');
    assert.ok(late.totals.firstTs >= mid);
  }
});

test('a custom staleAfter and cpt keep the invariants', () => {
  checkInvariants(randomThreads(7), { staleAfter: 3, cpt: 2.5 });
});

// ---------------------------------------------------------------------------------------------
// Worked examples (numbers computed by hand in the comments)
// ---------------------------------------------------------------------------------------------

/** Three requests, one big file read in the middle. */
function bigFileThread() {
  return [
    // T = 10000, all written. The 350-char prompt is estimated at 350 / 3.5 = 100 tokens, so the
    // baseline is 9900. Fresh: 10000 x 12.5e-6 = 0.125. Output: 100 x 50e-6 = 0.005.
    request({
      ts: t0,
      turnTitle: 'Fix the checkout total',
      usage: { cacheWrite5m: 10_000, output: 100 },
      added: [item('user', 'prompt', '', 350)],
      outputs: [part('call', 40, 'Read', CART)],
    }),
    // T = 50100. delta = 50100 - 10000 - 100 = 40000 tokens, all of it the file (140000 chars).
    // Context: baseline 9900 | prompt 100 | call 100 | file 40000. The first 10000 are cache reads:
    // carry 0.0099 + 0.0001. The other 40100 are written: call 0.00125, file 0.5. Output 0.01.
    request({
      ts: t0 + 10_000,
      usage: { cacheRead: 10_000, cacheWrite5m: 40_100, output: 200 },
      added: [item('file', 'Read', CART, 140_000)],
      outputs: [part('text', 100)],
    }),
    // T = 50500. delta = 50500 - 50100 - 200 = 200 tokens for the 700-char prompt.
    // Cache reads 50100: baseline 0.0099, prompt 0.0001, call 0.0001, file 0.04.
    // Written 400: reply (200) 0.0025, new prompt (200) 0.0025. Output 50 x 50e-6 = 0.0025.
    request({
      ts: t0 + 20_000,
      turn: 1,
      turnTitle: 'Now add a test',
      usage: { cacheRead: 50_100, cacheWrite5m: 400, output: 50 },
      added: [item('user', 'prompt', '', 700)],
      outputs: [part('text', 50)],
    }),
  ];
}

test('worked example: a big file read is paid once fresh and then carried', () => {
  const a = run(bigFileThread());

  // Per request: 0.13, 0.52125, 0.0576.
  near(a.totals.cost, 0.70885);
  near(a.totals.costByKind.fresh, 0.125 + 0.50125 + 0.005);
  near(a.totals.costByKind.carry, 0.01 + 0.0501);
  near(a.totals.costByKind.output, 0.005 + 0.01 + 0.0025);
  assert.equal(a.totals.costByKind.rebuild, 0);
  assert.deepEqual(a.totals.tokens, { input: 0, cacheRead: 60_100, cacheWrite: 50_500, output: 350 });
  near(a.totals.cacheHitRate, 60_100 / 110_600);
  assert.equal(a.totals.requests, 3);
  assert.equal(a.totals.sessions, 1);
  assert.equal(a.totals.threads, 1);
  assert.equal(a.totals.firstTs, t0);
  assert.equal(a.totals.lastTs, t0 + 20_000);
  near(a.totals.costByModel['test-model'], 0.70885);

  const file = find(a, 'file');
  assert.deepEqual([file.tool, file.target, file.n, file.model], ['Read', CART, 1, 'test-model']);
  near(file.tokens, 40_000);
  near(file.costByKind.fresh, 0.5);
  near(file.costByKind.carry, 0.04);
  near(file.cost, 0.54);

  const baseline = find(a, 'baseline');
  assert.equal(baseline.tool, 'main');
  near(baseline.tokens, 9_900);
  near(baseline.costByKind.fresh, 0.12375);
  near(baseline.costByKind.carry, 0.0198);

  // The Read call: generated for 0.005, written once (0.00125), read from cache once (0.0001).
  const call = find(a, 'call');
  assert.deepEqual([call.tool, call.target], ['Read', CART]);
  near(call.tokens, 100);
  near(call.costByKind.output, 0.005);
  near(call.cost, 0.00635);

  // Both prompts share one aggregate: 100 + 200 tokens; 0.00125 + 2 x 0.0001 + 0.0025.
  const user = find(a, 'user');
  assert.equal(user.n, 2);
  near(user.tokens, 300);
  near(user.cost, 0.00395);

  const text = find(a, 'text');
  assert.equal(text.n, 2);
  near(text.tokens, 250);
  near(text.cost, 0.01 + 0.0025 + 0.0025);

  assert.equal(a.heavy.length, 1, 'only the file is over 2000 tokens (the baseline is not listed)');
  const [occ] = a.heavy;
  assert.deepEqual([occ.cat, occ.tool, occ.target, occ.rode, occ.ts], ['file', 'Read', CART, 2, t0 + 10_000]);
  near(occ.tokens, 40_000);
  near(occ.cost, 0.54);

  // The file is also the one oversized tool result. Trimmed to 2000 of its 40000 tokens it
  // would have saved (0.5 fresh + 0.04 carry) x (1 - 2000/40000) = 0.513.
  const big = a.oversized;
  assert.deepEqual([big.minTokens, big.trimTo, big.n, big.staleSavings], [10_000, 2_000, 1, 0]);
  near(big.cost, 0.54);
  near(big.savings, 0.513);
  near(big.byCat.file, 0.513);
  assert.deepEqual(big.top.map((o) => [o.cat, o.target, o.rode]), [['file', CART, 2]]);
  near(big.top[0].savings, 0.513);

  const [stat] = a.threads;
  near(stat.baselineTokens, 9_900);
  assert.equal(stat.peakContext, 50_500);
  near(stat.avgContext, (10_000 + 50_100 + 50_500) / 3);
  assert.equal(stat.compactions, 0);
  assert.equal(stat.turns.length, 2);
  const [first, second] = stat.turns;
  assert.deepEqual([first.idx, first.title, first.ts, first.requests], [0, 'Fix the checkout total', t0, 2]);
  assert.deepEqual([second.idx, second.title, second.ts, second.requests], [1, 'Now add a test', t0 + 20_000, 1]);
  near(first.cost, 0.13 + 0.52125);
  near(second.cost, 0.0576);
  near(first.costByCat.file, 0.5);
  near(second.costByCat.file, 0.04);
  near(first.kindsByCat.file.fresh, 0.5);
  near(second.kindsByCat.file.carry, 0.04);
  near(first.tokensByCat.file, 40_000);
  near(first.tokensByCat.baseline, 9_900);
  near(second.tokensByCat.user, 200);
  assert.equal(second.tokensByCat.file, 0, 'the file cost money in the second turn but added no tokens there');

  assert.equal(a.days.length, 1);
  assert.equal(a.days[0].day, '2026-11-02');
  assert.equal(a.days[0].requests, 3);
  near(a.days[0].cost, 0.70885);
  assert.deepEqual([a.rebuilds, a.dupes, a.limits, a.warnings], [[], [], [], []]);
});

/** Baseline 20000, one prompt, then a third request that may miss the cache. */
function pausedThread({ gapSec, model = 'test-model', ttl = '5m', third = {} }) {
  const w = (n) => (ttl === '1h' ? { cacheWrite1h: n } : { cacheWrite5m: n });
  return [
    request({ ts: t0, usage: { ...w(20_000), output: 100 }, outputs: [part('text', 10)] }),
    // delta = 21000 - 20000 - 100 = 900 tokens for 3150 chars.
    request({ ts: t0 + 60_000, usage: { cacheRead: 20_000, ...w(1_000), output: 100 }, added: [item('user', 'prompt', '', 3_150)], outputs: [part('text', 10)] }),
    // T = 21100 = 21000 + 100: nothing new but the previous reply. Context:
    // baseline 20000 | reply 100 | prompt 900 | reply 100 (first time sent).
    request({ ts: t0 + 60_000 + gapSec * 1000, model, usage: { ...w(21_100), ...third } }),
  ];
}

test('worked example: an idle gap rebuilds the cache', () => {
  // Nothing is read from the cache. The 21000 tokens that were already there are written again:
  // 21000 x 12.5e-6 = 0.2625 instead of 21000 x 1e-6, so the extra is 21000 x 11.5e-6 = 0.2415.
  // 21000 > max(2000, 10% of 21000); the gap of 1000 s is longer than the 5 minute cache lifetime.
  const a = run(pausedThread({ gapSec: 1000 }));
  assert.equal(a.rebuilds.length, 1);
  const [ev] = a.rebuilds;
  assert.deepEqual([ev.cause, ev.gapSec, ev.ts, ev.threadId, ev.sessionId], ['idle', 1000, t0 + 1_060_000, 'main', 'session-1']);
  near(ev.tokens, 21_000);
  near(ev.extraCost, 0.2415);
  near(a.totals.costByKind.rebuild, 0.2625);
  near(find(a, 'baseline').costByKind.rebuild, 0.25);
  near(find(a, 'user').costByKind.rebuild, 900 * 12.5e-6);
  // The second reply is new in that request: fresh, not rebuild.
  near(find(a, 'text').costByKind.fresh, 2 * 100 * 12.5e-6);
  near(find(a, 'text').costByKind.rebuild, 100 * 12.5e-6);
});

test('rebuild causes: prefix change, model switch, one hour cache lifetime', () => {
  const cause = (o) => run(pausedThread(o)).rebuilds.map((r) => r.cause);
  assert.deepEqual(cause({ gapSec: 100 }), ['prefix-change']);
  assert.deepEqual(cause({ gapSec: 301 }), ['idle']);
  assert.deepEqual(cause({ gapSec: 1000, ttl: '1h' }), ['prefix-change'], 'a 1 hour cache survives a 1000 s pause');
  assert.deepEqual(cause({ gapSec: 4000, ttl: '1h' }), ['idle']);
  assert.deepEqual(cause({ gapSec: 4000, model: 'other-model' }), ['model-switch'], 'a model switch explains the miss before idleness does');

  // other-model: write 25e-6, read 2e-6 -> 21000 x 23e-6. One hour writes: 21000 x (20 - 1)e-6.
  near(run(pausedThread({ gapSec: 10, model: 'other-model' })).rebuilds[0].extraCost, 0.483);
  near(run(pausedThread({ gapSec: 4000, ttl: '1h' })).rebuilds[0].extraCost, 0.399);
});

test('a small cache shortfall is charged as rebuild but is not an event', () => {
  // 19500 read, 1600 written: 1500 old tokens re-written, below max(2000, 2100).
  const a = run(pausedThread({ gapSec: 1000, third: { cacheRead: 19_500, cacheWrite5m: 1_600 } }));
  assert.deepEqual(a.rebuilds, []);
  near(a.totals.costByKind.rebuild, 1_500 * 12.5e-6);
  near(find(a, 'baseline').costByKind.rebuild, 500 * 12.5e-6);
});

test('uncached input (no cache writes, as with Codex) counts as rebuild at the input price', () => {
  // 21000 old tokens billed at 10e-6 instead of 1e-6: extra 21000 x 9e-6 = 0.189.
  const a = run(pausedThread({ gapSec: 1000, third: { cacheWrite5m: 0, input: 21_100 } }));
  near(a.rebuilds[0].extraCost, 0.189);
  near(a.totals.costByKind.rebuild, 0.21);
});

test('a rebuild event states how many of its tokens were billed as cache writes', () => {
  const written = (third) => run(pausedThread({ gapSec: 1000, third })).rebuilds.map((r) => [r.tokens, r.written]);
  assert.deepEqual(written({}), [[21_000, 21_000]]);
  // Context: baseline 20000 | reply 100 | prompt 900 | new reply 100. The first 10000 are written, the rest is uncached input.
  assert.deepEqual(written({ cacheWrite5m: 10_000, input: 11_100 }), [[21_000, 10_000]]);
  // No cache write in the record at all (Codex): everything rebuilt was billed as uncached input.
  assert.deepEqual(written({ cacheWrite5m: 0, input: 21_100 }), [[21_000, 0]]);
});

function compactedThread(third) {
  return [
    // Prompt of 350 chars = 100 tokens, baseline 29900.
    request({ ts: t0, usage: { cacheWrite5m: 30_000, output: 1_000 }, added: [item('user', 'prompt', '', 350)], outputs: [part('text', 10)] }),
    // delta = 100000 - 30000 - 1000 = 69000 tokens for the log file (241500 chars).
    request({ ts: t0 + 10_000, usage: { cacheRead: 30_000, cacheWrite5m: 70_000, output: 500 }, added: [item('file', 'Read', '/home/dev/acme-shop/logs/build.log', 241_500)], outputs: [part('text', 10)] }),
    // T = 35000 < 60% of 100000: a compaction. Context becomes baseline 29900 | summary | prompt,
    // with the 700-char prompt estimated at 200 tokens and the summary taking the rest: 4900.
    request({ ts: t0 + 20_000, turn: 1, added: [item('user', 'prompt', '', 700)], outputs: [part('text', 10)], ...third }),
    // T = 35300 = 35000 + 300: only the previous reply is new.
    request({ ts: t0 + 30_000, turn: 1, usage: { cacheRead: 35_000, cacheWrite5m: 300 } }),
  ];
}

test('worked example: a compaction resets the context to baseline, summary and new items', () => {
  const a = run(compactedThread({ usage: { cacheRead: 29_900, cacheWrite5m: 5_100, output: 300 } }));
  assert.equal(a.threads[0].compactions, 1);
  assert.deepEqual(a.rebuilds, [], 'the baseline stayed cached');

  const summary = find(a, 'compact');
  near(summary.tokens, 4_900);
  near(summary.costByKind.fresh, 4_900 * 12.5e-6);
  near(summary.costByKind.carry, 4_900 * 1e-6);

  // The file was written once (69000 x 12.5e-6) and never carried: the compaction dropped it.
  const file = find(a, 'file');
  near(file.costByKind.fresh, 0.8625);
  assert.equal(file.costByKind.carry, 0);

  // Baseline: written once, then read in requests 1, 2 and 3.
  near(find(a, 'baseline').costByKind.carry, 3 * 29_900 * 1e-6);
  // Request 2: 29900 x 1e-6 + 5100 x 12.5e-6 + 300 x 50e-6. Request 3: 35000 x 1e-6 + 300 x 12.5e-6.
  const turn = a.threads[0].turns[1];
  near(turn.cost, 0.0299 + 0.06375 + 0.015 + 0.035 + 0.00375);
  near(turn.costByCat.compact, 4_900 * 12.5e-6 + 4_900 * 1e-6);
  near(turn.tokensByCat.compact, 4_900);
});

test('a compaction that rewrites the baseline is a rebuild event with cause compaction', () => {
  // Everything is written: the 29900 baseline tokens were already there. Extra 29900 x 11.5e-6.
  const a = run(compactedThread({ usage: { cacheWrite5m: 35_000, output: 300 } }));
  assert.equal(a.rebuilds.length, 1);
  assert.equal(a.rebuilds[0].cause, 'compaction');
  near(a.rebuilds[0].tokens, 29_900);
  near(a.rebuilds[0].extraCost, 0.34385);
});

test('an explicit compaction flag resets the context even when it barely shrinks', () => {
  // T = 90000 is above the 60% threshold, the flag decides. Summary = 90000 - 29900 - 200.
  const a = run(compactedThread({ compacted: true, usage: { cacheRead: 29_900, cacheWrite5m: 60_100, output: 300 } }).slice(0, 3));
  assert.equal(a.threads[0].compactions, 1);
  near(find(a, 'compact').tokens, 59_900);
});

test('worked example: reading the same file twice', () => {
  const read = () => item('file', 'Read', CART, 35_000, { sig: '35000:abc' });
  const a = run([
    request({ ts: t0, usage: { cacheWrite5m: 10_000, output: 100 }, outputs: [part('call', 30, 'Read', CART)] }),
    // delta = 20100 - 10000 - 100 = 10000 tokens: first copy. Fresh 0.125.
    request({ ts: t0 + 1_000, usage: { cacheRead: 10_000, cacheWrite5m: 10_100, output: 100 }, added: [read()], outputs: [part('call', 30, 'Read', CART)] }),
    // delta = 30200 - 20100 - 100 = 10000 tokens: second copy. Fresh 0.125; first copy carried 0.01.
    request({ ts: t0 + 2_000, usage: { cacheRead: 20_100, cacheWrite5m: 10_100, output: 100 }, added: [read()], outputs: [part('text', 30)] }),
    // Both copies carried: 0.01 each.
    request({ ts: t0 + 3_000, usage: { cacheRead: 30_200, cacheWrite5m: 100 } }),
  ]);

  assert.equal(a.dupes.length, 1);
  const [g] = a.dupes;
  assert.deepEqual([g.cat, g.tool, g.target, g.copies, g.threadId], ['file', 'Read', CART, 2, 'main']);
  near(g.tokens, 20_000);
  near(g.wastedCost, 0.125 + 0.01); // the second copy's whole life
  assert.equal(g.rebuildCost, 0);

  const file = find(a, 'file');
  assert.equal(file.n, 2);
  near(file.tokens, 20_000);
  near(file.cost, 0.145 + 0.135);

  assert.deepEqual(a.heavy.map((o) => o.rode), [3, 2]);
  near(a.heavy[0].cost, 0.145);
  near(a.heavy[1].cost, 0.135);
  assert.equal(a.oversized.n, 0, 'exactly 10000 tokens is not over the threshold');
});

test('oversized tool results are counted exactly, however crowded the heavy list is', () => {
  // 250 reminders of 30000 tokens each (fresh 0.375 apiece) fill all 200 places of `heavy`.
  const reqs = [request({ ts: t0, usage: { cacheWrite5m: 1_000 } })];
  let T = 1_000;
  const push = (added, tokens) => {
    reqs.push(request({ ts: t0 + reqs.length * 1_000, usage: { cacheRead: T, cacheWrite5m: tokens }, added }));
    T += tokens;
  };
  for (let i = 0; i < 250; i++) push([item('hook', 'reminder', 'note ' + i, 105_000)], 30_000);
  // Then three tool results of 20000 tokens each (70000 chars), the last two identical.
  const read = () => item('file', 'Read', CART, 70_000, { sig: '70000:abc' });
  push([item('shell', 'Bash', 'npm test', 70_000)], 20_000); // fresh 0.25, carried 3 times: 0.31
  push([read()], 20_000); // fresh 0.25, carried twice: 0.29
  push([read()], 20_000); // a duplicate copy: counted under duplicates, not here
  push([], 0);
  const a = run(reqs);

  assert.equal(a.heavy.length, 200);
  assert.ok(a.heavy.every((o) => o.cat === 'hook'), 'the tool results did not make the list');
  // (0.31 + 0.29) x (1 - 2000/20000)
  const big = a.oversized;
  assert.equal(big.n, 2);
  near(big.cost, 0.6);
  near(big.savings, 0.54);
  near(big.byCat.shell, 0.279);
  near(big.byCat.file, 0.261);
  assert.deepEqual(big.top.map((o) => [o.cat, o.rode]), [['shell', 4], ['file', 3]]);
  near(a.dupes[0].wastedCost, 0.27);
});

test('the same content after a compaction is not a duplicate', () => {
  const read = () => item('file', 'Read', CART, 35_000, { sig: '35000:abc' });
  const a = run([
    request({ ts: t0, usage: { cacheWrite5m: 30_000 } }),
    request({ ts: t0 + 1_000, usage: { cacheRead: 30_000, cacheWrite5m: 10_000 }, added: [read()] }),
    request({ ts: t0 + 2_000, compacted: true, usage: { cacheRead: 30_000, cacheWrite5m: 12_000 }, added: [read()] }),
  ]);
  assert.deepEqual(a.dupes, []);
});

test('content read again after trimming evicted its only copy is not a duplicate', () => {
  const read = () => item('file', 'Read', CART, 17_500, { sig: '17500:abc' });
  const thenAgain = (shrunk) =>
    run([
      request({ ts: t0, usage: { cacheWrite5m: 10_000 } }),
      // delta = 5000 tokens: the file.
      request({ ts: t0 + 1_000, usage: { cacheRead: 10_000, cacheWrite5m: 5_000 }, added: [read()] }),
      // The context shrinks (too little for a compaction): the oldest entry after the baseline goes first.
      request({ ts: t0 + 2_000, usage: { cacheRead: shrunk } }),
      request({ ts: t0 + 3_000, usage: { cacheRead: shrunk, cacheWrite5m: 5_000 }, added: [read()] }),
    ]);
  // 15000 -> 10000: all 5000 tokens of the file are gone, so the second read repeats nothing.
  assert.deepEqual(thenAgain(10_000).dupes, []);
  // 15000 -> 12000: 2000 tokens of the first copy are still there, the second read is a repeat.
  assert.deepEqual(thenAgain(12_000).dupes.map((g) => [g.target, g.copies, g.tokens]), [[CART, 2, 10_000]]);
});

test('copies added after opts.until are not counted in a duplicate group', () => {
  const read = () => item('file', 'Read', CART, 3_500, { sig: '3500:abc' });
  const reqs = [request({ ts: t0, usage: { cacheWrite5m: 10_000 } })];
  // Three copies of 1000 tokens, one second apart.
  for (let i = 1; i <= 3; i++) reqs.push(request({ ts: t0 + i * 1_000, usage: { cacheRead: 9_000 + i * 1_000, cacheWrite5m: 1_000 }, added: [read()] }));
  assert.deepEqual(run(reqs).dupes.map((g) => [g.copies, g.tokens, g.maxTokens]), [[3, 3_000, 1_000]]);
  // The window ends between the second and the third copy: two copies existed by then.
  const cut = run(reqs, { until: t0 + 2_500 });
  assert.deepEqual(cut.dupes.map((g) => [g.copies, g.tokens, g.maxTokens]), [[2, 2_000, 1_000]]);
  near(cut.dupes[0].wastedCost, 1_000 * 12.5e-6);
  // It ends before the second copy: nothing was repeated yet.
  assert.deepEqual(run(reqs, { until: t0 + 1_500 }).dupes, []);
});

test('the first copy of a duplicate group respects opts.until like the later ones', () => {
  const read = () => item('file', 'Read', CART, 3_500, { sig: '3500:abc' });
  // File order is the conversation order, timestamps are not monotonic: the first copy is logged at
  // second 3, the second copy at second 2.
  const reqs = [
    request({ ts: t0, usage: { cacheWrite5m: 10_000 } }),
    request({ ts: t0 + 3_000, usage: { cacheRead: 10_000, cacheWrite5m: 1_000 }, added: [read()] }),
    request({ ts: t0 + 2_000, usage: { cacheRead: 11_000, cacheWrite5m: 1_000 }, added: [read()] }),
  ];
  assert.deepEqual(run(reqs).dupes.map((g) => [g.copies, g.tokens, g.maxTokens]), [[2, 2_000, 1_000]]);
  // The window ends at second 2: only the copy logged then existed, and one copy repeats nothing.
  assert.deepEqual(run(reqs, { until: t0 + 2_000 }).dupes, []);
});

test('repeated content is a duplicate group only when one copy is at least 500 tokens', () => {
  // An Edit confirmation (40 chars) and a test log arrive together, twice. `scale` is the tokens
  // per char the two deltas measure: delta = (40 + logChars) x scale.
  const twice = (logChars, scales = [0.5, 0.5]) => {
    const reqs = [request({ ts: t0, usage: { cacheWrite5m: 10_000 } })];
    let T = 10_000;
    for (const scale of scales) {
      const delta = (40 + logChars) * scale;
      reqs.push(request({ ts: t0 + reqs.length * 1_000, usage: { cacheRead: T, cacheWrite5m: delta }, added: [item('file', 'Edit', CART, 40, { sig: '40:ok' }), item('shell', 'Bash', 'npm test', logChars, { sig: logChars + ':log' })] }));
      T += delta;
    }
    reqs.push(request({ ts: t0 + reqs.length * 1_000, usage: { cacheRead: T } }));
    return run(reqs);
  };

  // 1000 chars at 0.5 tokens per char: two copies of 500 tokens. The confirmations are 20 tokens
  // each: repeated, but too small to be a finding.
  const a = twice(1_000);
  assert.deepEqual(a.dupes.map((g) => [g.cat, g.tool, g.target, g.copies, g.tokens, g.maxTokens]), [['shell', 'Bash', 'npm test', 2, 1_000, 500]]);
  // The second log: written once (500 x 12.5e-6), read once from the cache (500 x 1e-6).
  near(a.dupes[0].wastedCost, 0.00625 + 0.0005);
  assert.equal(find(a, 'file', 'Edit').n, 2, 'the confirmations are still counted as context');
  near(find(a, 'file', 'Edit').tokens, 40);

  // 998 chars: two copies of 499 tokens, one token short.
  assert.deepEqual(twice(998).dupes, []);

  // One large copy is enough: the first delta measures the log at 250 tokens, the second at 500.
  const uneven = twice(1_000, [0.25, 0.5]);
  assert.deepEqual(uneven.dupes.map((g) => [g.copies, g.tokens, g.maxTokens]), [[2, 750, 500]]);
});

/** Four requests one second apart; the window boundary falls between the second and the third. */
function windowThread() {
  return [
    request({ ts: t0, usage: { cacheWrite5m: 10_000, output: 100 }, outputs: [part('text', 10)] }),
    request({ ts: t0 + 1_000, usage: { cacheRead: 10_000, cacheWrite5m: 40_100, output: 200 }, added: [item('file', 'Read', CART, 140_000)], outputs: [part('text', 10)] }),
    request({ ts: t0 + 2_000, turn: 1, turnTitle: 'Second task', usage: { cacheRead: 50_100, cacheWrite5m: 400, output: 50 }, added: [item('user', 'prompt', '', 700)], outputs: [part('text', 10)] }),
    request({ ts: t0 + 3_000, turn: 1, usage: { cacheRead: 50_500, cacheWrite5m: 50 } }),
  ];
}

test('worked example: a window that excludes the first half of a thread', () => {
  const a = run(windowThread(), { since: t0 + 1_500 });

  // Request 2: 50100 x 1e-6 + 400 x 12.5e-6 + 50 x 50e-6 = 0.0576.
  // Request 3: 50500 x 1e-6 + 50 x 12.5e-6 = 0.051125.
  assert.equal(a.totals.requests, 2);
  near(a.totals.cost, 0.108725);
  assert.deepEqual(a.totals.tokens, { input: 0, cacheRead: 100_600, cacheWrite: 450, output: 50 });
  assert.equal(a.totals.firstTs, t0 + 2_000);

  // The file was added before the window. The engine still knows it is in the context and
  // charges its carry (2 x 40000 x 1e-6), but none of the fresh cost paid before the window.
  const file = find(a, 'file');
  assert.equal(file.costByKind.fresh, 0);
  near(file.costByKind.carry, 0.08);
  near(file.tokens, 40_000);
  near(find(a, 'baseline').cost, 0.02);
  near(a.threads[0].baselineTokens, 10_000);
  assert.equal(a.threads[0].requests, 2);
  assert.equal(a.threads[0].peakContext, 50_550);
  assert.deepEqual(a.threads[0].turns.map((t) => [t.idx, t.title, t.requests]), [[1, 'Second task', 2]]);
  assert.equal(a.heavy[0].rode, 2);

  // The other half: 0.13 + 0.52125. Together they are the whole thread.
  const early = run(windowThread(), { until: t0 + 1_500 });
  near(early.totals.cost, 0.65125);
  near(find(early, 'file').costByKind.fresh, 0.5);
  assert.equal(find(early, 'file').costByKind.carry, 0);
  near(run(windowThread()).totals.cost, 0.65125 + 0.108725);
});

test('a thread entirely outside the window is left out', () => {
  const a = run(windowThread(), { since: t0 + 60_000 });
  assert.deepEqual([a.threads, a.items, a.days], [[], [], []]);
  assert.deepEqual([a.totals.cost, a.totals.requests, a.totals.threads, a.totals.sessions, a.totals.firstTs, a.totals.cacheHitRate], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(analyze([]).totals.requests, 0);
});

// ---------------------------------------------------------------------------------------------
// Sizing rules
// ---------------------------------------------------------------------------------------------

const baselineOnly = () => request({ ts: t0, usage: { cacheWrite5m: 5_000 } });

test('an item cannot be denser than 1.2 chars per token; the rest is unlogged', () => {
  // delta = 1000 tokens but only 120 chars were logged: 100 tokens for the item, 900 unlogged.
  const a = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 1_000 }, added: [item('shell', 'Bash', 'npm test', 120)] })]);
  near(find(a, 'shell').tokens, 100);
  near(find(a, 'unlogged').tokens, 900);
  near(find(a, 'unlogged').cost, 900 * 12.5e-6);
});

test('growth with no logged item is unlogged', () => {
  const a = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 250 } })]);
  near(find(a, 'unlogged').tokens, 250);
});

test('exact token counts are used as stated; the rest of the delta is split by chars', () => {
  // delta 1000: the MCP result states 400 tokens, the file (2100 chars) gets the other 600.
  const a = run([
    baselineOnly(),
    request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 1_000 }, added: [item('mcp', 'tracker', 'get_issue', 10, { tokens: 400 }), item('file', 'Read', CART, 2_100)] }),
  ]);
  near(find(a, 'mcp').tokens, 400);
  near(find(a, 'file').tokens, 600);
  assert.equal(find(a, 'unlogged'), undefined);
});

test('exact token counts larger than the delta are scaled down to it', () => {
  const a = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 300 }, added: [item('mcp', 'tracker', 'get_issue', 10, { tokens: 400 }), item('mcp', 'tracker', 'list', 10, { tokens: 200 })] })]);
  near(find(a, 'mcp', 'tracker', 'get_issue').tokens, 200);
  near(find(a, 'mcp', 'tracker', 'list').tokens, 100);
});

test('items without any size share the delta equally', () => {
  const a = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 3_000 }, added: [item('image', 'paste', 'a.png', 0), item('image', 'paste', 'b.png', 0)] })]);
  near(find(a, 'image', 'paste', 'a.png').tokens, 1_500);
  near(find(a, 'image', 'paste', 'b.png').tokens, 1_500);
});

test('an empty tool result takes no tokens; growth it cannot explain is unlogged', () => {
  // A Bash result of zero characters next to a delta of 3900 tokens: the result is known to be empty.
  const a = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 3_900 }, added: [item('shell', 'Bash', 'true', 0)] })]);
  assert.equal(find(a, 'shell'), undefined);
  near(find(a, 'unlogged').tokens, 3_900);
  // Next to an image (no size information) the image takes the delta, the empty result still nothing.
  const b = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 3_900 }, added: [item('shell', 'Bash', 'true', 0), item('image', 'paste', 'a.png', 0)] })]);
  assert.equal(find(b, 'shell'), undefined);
  near(find(b, 'image').tokens, 3_900);
  assert.equal(find(b, 'unlogged'), undefined);
});

test('request 0: logged items larger than the prompt are scaled to fit, baseline 0', () => {
  // 7000 chars would be 2000 tokens, but the whole prompt is 500.
  const a = run([request({ ts: t0, usage: { cacheWrite5m: 500 }, added: [item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 7_000)] })]);
  near(find(a, 'memory').tokens, 500);
  assert.equal(find(a, 'baseline'), undefined);
  assert.equal(a.threads[0].baselineTokens, 0);
});

test('request 0 uses the thread\'s own chars-per-token ratio once five deltas are available', () => {
  // Every later delta is 100 tokens for 500 chars: 5 chars per token.
  const build = (n) => {
    const reqs = [request({ ts: t0, usage: { cacheWrite5m: 10_000 }, added: [item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 5_000)] })];
    for (let i = 1; i <= n; i++) reqs.push(request({ ts: t0 + i * 1_000, usage: { cacheRead: 10_000 + (i - 1) * 100, cacheWrite5m: 100 }, added: [item('user', 'prompt', '', 500)] }));
    return reqs;
  };
  near(run(build(5)).threads[0].baselineTokens, 10_000 - 5_000 / 5);
  near(run(build(4)).threads[0].baselineTokens, 10_000 - 5_000 / 3.5, 'four deltas are not enough: default 3.5');
  near(run(build(4), { cpt: 4 }).threads[0].baselineTokens, 10_000 - 5_000 / 4, 'opts.cpt replaces the default');
});

test('the measured chars-per-token ratio is used as measured, however sparse the text', () => {
  // Five later deltas of 100 tokens for 2000 chars: 20 chars per token, so a 200-char first item is 10 tokens.
  const reqs = [request({ ts: t0, usage: { cacheWrite5m: 10_000 }, added: [item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 200)] })];
  for (let i = 1; i <= 5; i++) reqs.push(request({ ts: t0 + i * 1_000, usage: { cacheRead: 10_000 + (i - 1) * 100, cacheWrite5m: 100 }, added: [item('shell', 'Bash', 'npm test', 2_000)] }));
  const a = run(reqs);
  near(find(a, 'memory').tokens, 10);
  near(a.threads[0].baselineTokens, 9_990);
});

test('worked example: the measured ratio is the median of the later deltas, dense deltas left out', () => {
  // Request 0: a prompt of 10000 tokens with a 6000-char CLAUDE.md logged. Then one item per request:
  //   chars  tokens  chars per token
  //     800     500  1.6
  //     400     200  2
  //     500     200  2.5
  //    1000     200  5
  //     800     200  4
  //     120    1000  0.12: denser than 1.2 chars per token, so most of it is unlogged content
  // The last delta says nothing about the text, it is left out. Median of the other five: 2.5.
  // (Their mean is 3.02, all chars over all tokens 2.69, with the dense delta the median is 2.25.)
  const deltas = [[800, 500], [400, 200], [500, 200], [1_000, 200], [800, 200], [120, 1_000]];
  const build = (list) => {
    const reqs = [request({ ts: t0, usage: { cacheWrite5m: 10_000 }, added: [item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 6_000)] })];
    let T = 10_000;
    for (const [chars, tokens] of list) {
      reqs.push(request({ ts: t0 + reqs.length * 1_000, usage: { cacheRead: T, cacheWrite5m: tokens }, added: [item('shell', 'Bash', 'npm test', chars)] }));
      T += tokens;
    }
    return reqs;
  };
  const a = run(build(deltas));
  // CLAUDE.md: 6000 / 2.5 = 2400 tokens. Baseline: 10000 - 2400 = 7600.
  near(find(a, 'memory').tokens, 2_400);
  near(a.threads[0].baselineTokens, 7_600);
  near(find(a, 'baseline').tokens, 7_600);
  // The later items keep their measured sizes: 500 + 4 x 200, plus 120 / 1.2 = 100 of the dense
  // delta; its other 900 tokens are unlogged.
  near(find(a, 'shell').tokens, 1_400);
  near(find(a, 'unlogged').tokens, 900);

  // With only four usable deltas (the dense one does not count) the default applies:
  // 6000 / 3.5 = 1714.29 tokens, baseline 8285.71.
  const few = run(build([...deltas.slice(0, 4), deltas[5]]));
  near(find(few, 'memory').tokens, 6_000 / 3.5);
  near(few.threads[0].baselineTokens, 10_000 - 6_000 / 3.5);
});

test('a small negative delta removes tokens from the oldest entries after the baseline', () => {
  const a = run([
    request({ ts: t0, usage: { cacheWrite5m: 10_000, output: 100 }, outputs: [part('text', 10)] }),
    // delta = 15100 - 10000 - 100 = 5000 tokens of file.
    request({ ts: t0 + 1_000, usage: { cacheRead: 10_000, cacheWrite5m: 5_100, output: 100 }, added: [item('file', 'Read', CART, 17_500)], outputs: [part('text', 10)] }),
    // T = 13200 but 15100 + 100 was expected: 2000 tokens were dropped. The first reply (100)
    // goes, the file loses 1900. Context: baseline 10000 | file 3100 | second reply 100.
    // Read 10000 (baseline); the file is old and written again: 3100 x 12.5e-6.
    request({ ts: t0 + 2_000, usage: { cacheRead: 10_000, cacheWrite5m: 3_200 } }),
  ]);
  const file = find(a, 'file');
  near(file.tokens, 5_000, 'the aggregate keeps the size the item had when it was added');
  near(file.costByKind.fresh, 5_000 * 12.5e-6);
  near(file.costByKind.rebuild, 3_100 * 12.5e-6);
  // First reply: output 0.005, fresh 0.00125, then gone. Second: output 0.005, fresh 0.00125.
  near(find(a, 'text').cost, 2 * (0.005 + 0.00125));
  assert.deepEqual(a.rebuilds.map((r) => [r.cause, Math.round(r.tokens)]), [['prefix-change', 3_100]]);
});

test('new items next to a shrinking context are estimated, the drop grows accordingly', () => {
  // T falls from 10000 to 9000 while a 350-char prompt (100 tokens) arrives: 1100 were dropped.
  const a = run([
    request({ ts: t0, usage: { cacheWrite5m: 5_000 } }),
    request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 5_000 }, added: [item('file', 'Read', CART, 17_500)] }),
    request({ ts: t0 + 2_000, usage: { cacheRead: 5_000, cacheWrite5m: 4_000 }, added: [item('user', 'prompt', '', 350)] }),
  ]);
  near(find(a, 'user').tokens, 100);
  near(find(a, 'file').costByKind.rebuild, 3_900 * 12.5e-6);
});

test('stale cost is carry paid more than staleAfter requests after the entry was added', () => {
  const still = (i, T) => request({ ts: t0 + i * 1_000, usage: { cacheRead: T } });
  const a = run(
    [
      // CLAUDE.md: 3500 chars = 1000 tokens of the first prompt, the baseline is the other 9000.
      request({ ts: t0, usage: { cacheWrite5m: 10_000 }, added: [item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 3_500)] }),
      // The file (1000 tokens) arrives with request 1 and is carried by requests 2, 3 and 4.
      request({ ts: t0 + 1_000, usage: { cacheRead: 10_000, cacheWrite5m: 1_000 }, added: [item('file', 'Read', CART, 3_500)] }),
      still(2, 11_000),
      still(3, 11_000),
      still(4, 11_000),
    ],
    { staleAfter: 2 },
  );
  const file = find(a, 'file');
  near(file.costByKind.carry, 3 * 1_000 * 1e-6);
  near(file.staleCost, 1_000 * 1e-6, 'only request 4 is more than 2 requests after request 1');
  assert.equal(find(a, 'baseline').staleCost, 0, 'the baseline is never stale');
  // CLAUDE.md is carried by requests 1 to 4, two of them more than 2 requests after request 0.
  // It is not stale either: a clear loads it again.
  near(find(a, 'memory').costByKind.carry, 4 * 1_000 * 1e-6);
  assert.equal(find(a, 'memory').staleCost, 0, 'instruction files are never stale');
  assert.equal(a.staleAfter, 2);
});

// ---------------------------------------------------------------------------------------------
// Output attribution
// ---------------------------------------------------------------------------------------------

const outputs = (u, parts) => run([request({ ts: t0, usage: { cacheWrite5m: 1_000, ...u }, outputs: parts })]);

test('output: thinking tokens are exact, the rest is split by chars', () => {
  // 1000 output tokens, 400 of them thinking. Reply 100 chars and call 300 chars share 600.
  const a = outputs({ output: 1_000, thinking: 400 }, [part('thinking', 50), part('text', 100), part('call', 300, 'Edit', CART)]);
  near(find(a, 'thinking').tokens, 400);
  near(find(a, 'thinking').costByKind.output, 400 * 50e-6);
  near(find(a, 'text').tokens, 150);
  near(find(a, 'call').tokens, 450);
  assert.deepEqual([find(a, 'call').tool, find(a, 'call').target], ['Edit', CART]);
  near(a.totals.costByKind.output, 0.05);
});

test('output: stated thinking without a logged thinking block still becomes a thinking entry', () => {
  const a = outputs({ output: 1_000, thinking: 400 }, [part('text', 100)]);
  near(find(a, 'thinking').tokens, 400);
  near(find(a, 'text').tokens, 600);
});

test('output: without a thinking count, thinking blocks are sized by chars like the rest', () => {
  const a = outputs({ output: 1_000 }, [part('thinking', 300), part('text', 100)]);
  near(find(a, 'thinking').tokens, 750);
  near(find(a, 'text').tokens, 250);
});

test('output: tokens with no logged part are a reply', () => {
  const a = outputs({ output: 500 }, []);
  near(find(a, 'text').costByKind.output, 0.025);
  const b = outputs({ output: 500, thinking: 500 }, []);
  near(find(b, 'thinking').costByKind.output, 0.025);
  assert.equal(find(b, 'text'), undefined);
});

// ---------------------------------------------------------------------------------------------
// Bookkeeping
// ---------------------------------------------------------------------------------------------

test('small neighbours with the same label are kept as one entry without changing any number', () => {
  const reminder = () => item('hook', 'reminder', '', 350);
  const a = run([baselineOnly(), request({ ts: t0 + 1_000, usage: { cacheRead: 5_000, cacheWrite5m: 200 }, added: [reminder(), reminder()] }), request({ ts: t0 + 2_000, usage: { cacheRead: 5_200 } })]);
  const hook = find(a, 'hook');
  assert.equal(hook.n, 2);
  near(hook.tokens, 200);
  near(hook.cost, 200 * 12.5e-6 + 200 * 1e-6);
});

test('a model or a category named like an inherited property is counted like any other', () => {
  // Per thread: 1000 x 10e-6, then 1000 x 1e-6 + 350 x 10e-6 for an item of 1225 chars (350 tokens).
  const reqs = (model) => [
    request({ ts: t0, model, usage: { input: 1_000 } }),
    request({ ts: t0 + 1_000, model, usage: { cacheRead: 1_000, input: 350 }, added: [item('constructor', 'toString', '__proto__', 1_225)] }),
  ];
  const models = ['__proto__', 'constructor', 'test-model'];
  const a = analyze(models.map((model) => thread({ sessionId: 'session-' + model, requests: reqs(model) })), { prices: TEST_PRICES });
  assert.deepEqual(Object.keys(a.totals.costByModel).sort(), models);
  for (const model of models) near(a.totals.costByModel[model], 0.0145, `${model}:`);
  near(a.totals.cost, 3 * 0.0145);
  for (const [k, t] of a.threads.entries()) {
    assert.deepEqual(Object.keys(t.costByModel), [models[k]]);
    near(t.costByModel[models[k]], 0.0145);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(a.totals.costByModel)), a.totals.costByModel, 'the JSON output keeps every model');
  assert.deepEqual(a.warnings, ["unknown model '__proto__' priced as test-model", "unknown model 'constructor' priced as test-model"]);
  // The category is unknown, so the item is filed under other; tool and target are kept as text.
  const odd = a.items.filter((it) => it.tool === 'toString');
  assert.deepEqual(odd.map((it) => [it.cat, it.target, it.model]), models.map((model) => ['other', '__proto__', model]));
  for (const it of odd) near(it.tokens, 350);
  near(a.totals.costByCat.other, 3 * 0.0035);
});

test('first and last timestamps are the earliest and latest request, whatever the file order', () => {
  // Logged in the order 12:01, 12:00.
  const a = run([request({ ts: t0 + 60_000, usage: { input: 1_000 } }), request({ ts: t0, usage: { cacheRead: 1_000, input: 10 } })]);
  assert.deepEqual([a.threads[0].firstTs, a.threads[0].lastTs], [t0, t0 + 60_000]);
  assert.deepEqual([a.totals.firstTs, a.totals.lastTs], [t0, t0 + 60_000]);
});

test('unknown models are priced as their fallback and reported once', () => {
  const reqs = [request({ ts: t0, model: 'mystery-model-9', usage: { input: 1_000_000 } }), request({ ts: t0 + 1_000, model: 'mystery-model-9', usage: { cacheRead: 1_000_000 } })];
  const a = analyze([thread({ requests: reqs })]);
  assert.deepEqual(a.warnings, ["unknown model 'mystery-model-9' priced as claude-sonnet-5-5"]);
  near(a.totals.cost, 2 + 0.1);
});

test('long-context prices are applied per request', () => {
  // Haiku 5.5: $0.10 per million input up to 100k prompt tokens, $0.50 above.
  const a = analyze([thread({ requests: [request({ ts: t0, model: 'claude-haiku-5-5', usage: { input: 100_000 } }), request({ ts: t0 + 1_000, model: 'claude-haiku-5-5', usage: { input: 200_000 } })] })]);
  near(a.totals.cost, 0.01 + 0.1);
  assert.deepEqual(a.warnings, []);
});

test('a price function can replace the table', () => {
  const a = analyze([thread({ requests: [request({ ts: t0, usage: { input: 1_000 } })] })], {
    prices: () => ({ input: 1000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, known: true, pricedAs: 'flat' }),
  });
  near(a.totals.cost, 1);
});

test('days are local calendar days; limits are listed in time order', () => {
  const limit = (pct) => ({ primaryPct: pct, primaryWindowMin: 300, secondaryPct: pct / 2, secondaryWindowMin: 10_080 });
  const a = analyze(
    [
      thread({ source: 'codex', sessionId: 'b', requests: [request({ ts: noon(4), usage: { input: 1_000 }, limit: limit(40) })] }),
      thread({ source: 'codex', sessionId: 'a', requests: [request({ ts: noon(3), usage: { input: 2_000 }, limit: limit(10) }), request({ ts: noon(5), usage: { input: 2_000, cacheRead: 0 } })] }),
    ],
    { prices: TEST_PRICES },
  );
  assert.deepEqual(a.days.map((d) => [d.day, d.requests]), [['2026-11-03', 1], ['2026-11-04', 1], ['2026-11-05', 1]]);
  near(a.days[0].cost, 0.02);
  assert.deepEqual(a.limits, [
    { ts: noon(3), source: 'codex', primaryPct: 10, secondaryPct: 5 },
    { ts: noon(4), source: 'codex', primaryPct: 40, secondaryPct: 20 },
  ]);
  assert.equal(a.totals.sessions, 2);
});

test('subagent threads are separate contexts with their own baseline', () => {
  const main = thread({ requests: [request({ ts: t0, usage: { cacheWrite5m: 20_000 } })] });
  const sub = thread({ threadId: 'agent-1', isSubagent: true, agentType: 'Explore', title: 'Find the tax code', requests: [request({ ts: t0 + 1_000, usage: { cacheWrite5m: 8_000 } })] });
  const a = analyze([main, sub], { prices: TEST_PRICES });
  assert.deepEqual([a.totals.threads, a.totals.subagentThreads, a.totals.sessions], [2, 1, 1]);
  assert.deepEqual(a.items.map((it) => [it.threadId, it.cat, it.tool, it.isSubagent, it.agentType, it.tokens]), [
    ['main', 'baseline', 'main', false, null, 20_000],
    ['agent-1', 'baseline', 'subagent: Explore', true, 'Explore', 8_000],
  ]);
  assert.deepEqual(a.threads.map((t) => [t.threadId, t.isSubagent, t.agentType, t.title, t.baselineTokens]), [
    ['main', false, null, 'Fix the checkout total', 20_000],
    ['agent-1', true, 'Explore', 'Find the tax code', 8_000],
  ]);
});

test('unknown categories are filed under other; missing arrays are tolerated', () => {
  const a = run([{ ts: t0, model: 'test-model', turn: 0, usage: { input: 0, cacheRead: 0, cacheWrite5m: 1_000, cacheWrite1h: 0, output: 10, thinking: 0 } }, request({ ts: t0 + 1_000, usage: { cacheRead: 1_000, cacheWrite5m: 110 }, added: [item('telepathy', 'Mind', 'x', 350)] })]);
  near(find(a, 'other', 'Mind').tokens, 100);
  near(find(a, 'text').tokens, 10);
});

// ---------------------------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------------------------

test('3000 requests with 6000 context entries analyse in well under 5 seconds', () => {
  const reqs = [];
  let T = 20_000;
  for (let i = 0; i < 3000; i++) {
    // Every request adds one 300-token tool result and one 200-token call, each a separate entry.
    const prev = T;
    if (i > 0) T += 200 + 300;
    reqs.push(
      request({
        ts: t0 + i * 5_000,
        turn: i >> 4,
        usage: i === 0 ? { cacheWrite1h: T, output: 200 } : { cacheRead: prev, cacheWrite1h: T - prev, output: 200 },
        added: i === 0 ? [] : [item('shell', 'Bash', 'npm test -- case ' + i, 1_050)],
        outputs: [part('call', 100, 'Bash', 'npm test -- case ' + i)],
      }),
    );
  }
  let peak = 0;
  const started = performance.now();
  const a = analyze([thread({ requests: reqs })], { onRequest: (th, i, info) => (peak = Math.max(peak, info.ctxTokens)) });
  const ms = performance.now() - started;
  assert.equal(a.totals.requests, 3000);
  assert.equal(a.items.length, 1 + 3000 + 2999, 'one baseline, 3000 calls, 2999 results: about 6000 context entries');
  near(peak, T);
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
  console.log(`      engine: 3000 requests x 6000 entries in ${ms.toFixed(0)} ms`);
});
