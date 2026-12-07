import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, CATS } from '../src/engine.js';
import { buildInsights } from '../src/insights.js';
import { buildReportData, PRICE_NOTE } from '../src/reportdata.js';
import { buildTrees } from '../src/trees.js';
import { TEST_PRICES, item, near, noon, part, randomThreads, request, thread } from './helpers/threads.js';

const t0 = noon(2);
const CART = '/home/dev/acme-shop/src/cart.js';
const kinds = (k = {}) => ({ fresh: 0, carry: 0, rebuild: 0, output: 0, ...k });
const byId = (insights, id) => insights.find((i) => i.id === id);
const row = (insight, label) => insight.evidence.find((e) => e.label === label)?.value;

const mkThread = (t) => ({ source: 'claude', project: '/home/dev/acme-shop', sessionId: 's1', threadId: 'main', isSubagent: false, agentType: null, title: 'Fix the checkout total', requests: 100, cost: 0, costByKind: kinds(), baselineTokens: 0, peakContext: 0, avgContext: 0, firstTs: t0, lastTs: t0, compactions: 0, costByModel: {}, turns: [], ...t });
const mkItem = (cat, tool, target, costByKind, extra = {}) => {
  const k = kinds(costByKind);
  return { project: '/home/dev/acme-shop', sessionId: 's1', threadId: 'main', isSubagent: false, agentType: null, model: 'test-model', cat, tool, target, n: 1, tokens: 1000, cost: k.fresh + k.carry + k.rebuild + k.output, costByKind: k, staleCost: 0, ...extra };
};
const mkHeavy = (cat, tool, target, tokens, costByKind, extra = {}) => {
  const k = kinds(costByKind);
  return { project: '/home/dev/acme-shop', sessionId: 's1', threadId: 'main', cat, tool, target, tokens, rode: 120, cost: k.fresh + k.carry + k.rebuild + k.output, costByKind: k, ts: t0, ...extra };
};
const mkRebuild = (cause, gapSec, tokens, extraCost, sessionId = 's1') => ({ project: '/home/dev/acme-shop', sessionId, threadId: 'main', ts: t0, cause, gapSec, tokens, extraCost });

/** A hand-built Analysis with a total of $100, so shares read as percentages. */
function sample() {
  return {
    totals: { cost: 100, costByKind: { fresh: 20, carry: 50, rebuild: 10, output: 20 }, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, requests: 520, sessions: 2, threads: 3, subagentThreads: 1, cacheHitRate: 0.9, firstTs: t0, lastTs: t0, costByModel: {}, costByCat: {} },
    threads: [
      mkThread({ baselineTokens: 30_000, requests: 400, cost: 80 }),
      mkThread({ sessionId: 's2', baselineTokens: 20_000, requests: 100, cost: 15 }),
      mkThread({ threadId: 'agent-1', isSubagent: true, agentType: 'Explore', baselineTokens: 8_000, requests: 20, cost: 5 }),
    ],
    items: [
      mkItem('baseline', 'main', '', { fresh: 2, carry: 10 }, { tokens: 30_000 }),
      mkItem('baseline', 'main', '', { fresh: 1, carry: 5 }, { sessionId: 's2', tokens: 20_000 }),
      mkItem('baseline', 'subagent: Explore', '', { fresh: 0.5, carry: 1 }, { threadId: 'agent-1', isSubagent: true, agentType: 'Explore', tokens: 8_000 }),
      mkItem('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', { fresh: 0.5, carry: 1.5 }),
      mkItem('file', 'Read', CART, { fresh: 4, carry: 14, rebuild: 2 }, { staleCost: 6, n: 5, tokens: 60_000 }),
      mkItem('shell', 'Bash', 'npm test', { fresh: 1, carry: 7, rebuild: 2 }, { staleCost: 3, tokens: 40_000 }),
      mkItem('thinking', '', '', { output: 8, fresh: 0.5, carry: 0.5 }),
      mkItem('text', '', '', { output: 12 }),
    ],
    heavy: [mkHeavy('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 50_000, { carry: 2 }), mkHeavy('shell', 'Bash', 'npm test', 40_000, { fresh: 0.5, carry: 4.5, rebuild: 1 })],
    // One 40k shell result: (0.5 fresh + 4.5 carry) x (1 - 2000/40000) = 4.75 avoidable,
    // and of its 1.0 stale carry, 1.0 x 0.95 = 0.95 is part of that.
    oversized: { minTokens: 10_000, trimTo: 2_000, n: 1, cost: 6, savings: 4.75, staleSavings: 0.95, byCat: { shell: 4.75 }, top: [mkHeavy('shell', 'Bash', 'npm test', 40_000, { fresh: 0.5, carry: 4.5, rebuild: 1 }, { savings: 4.75 })] },
    dupes: [{ project: '/home/dev/acme-shop', sessionId: 's1', threadId: 'main', cat: 'file', tool: 'Read', target: CART, copies: 3, tokens: 30_000, wastedCost: 2.5, staleCost: 0.4, rebuildCost: 0.5 }],
    rebuilds: [
      mkRebuild('idle', 600, 400_000, 4),
      mkRebuild('idle', 1_200, 500_000, 5, 's2'),
      mkRebuild('idle', 7_200, 300_000, 3),
      mkRebuild('model-switch', 30, 150_000, 2),
      mkRebuild('prefix-change', 20, 100_000, 1.5),
      mkRebuild('compaction', 20, 50_000, 0.5), // a compaction is nobody's mistake: not an insight
    ],
    days: [],
    limits: [],
    warnings: [],
    staleAfter: 100,
  };
}

test('insights are sorted by savings and carry their number in the title', () => {
  const insights = buildInsights(sample());
  assert.deepEqual(insights.map((i) => i.id), ['idle-rebuilds', 'stale-context', 'heavy-results', 'prefix-rebuilds', 'duplicates', 'baseline', 'subagent-overhead', 'thinking']);
  assert.deepEqual(insights.map((i) => i.title), [
    '3 cold-cache resumes re-wrote 1.2M tokens ($12.00)',
    'Context older than 100 requests cost $7.65 to keep re-sending',
    '1 tool result over 10.0k tokens cost $6.00 ($4.75 avoidable)',
    '2 mid-session cache resets re-wrote 250k tokens ($3.50)',
    '2 repeats of content already in the context cost $2.00',
    'System prompt and tool definitions: 25.0k tokens per session, $19.50 in total (20% of spend)',
    '1 subagent run paid $1.50 to load their own system prompt and tools',
    'Thinking is 40% of output cost ($8.00)',
  ]);
  for (const i of insights) {
    near(i.savingsShare, i.savings / 100);
    assert.ok(i.evidence.length >= 1 && i.evidence.length <= 6);
    for (const e of i.evidence) assert.ok(typeof e.label === 'string' && typeof e.value === 'string' && e.label && e.value);
    assert.ok(i.detail.length > 40 && i.fix.length > 20);
    if (i.savings > 0) assert.match(i.detail, /Estimate: /, `${i.id} states its counterfactual as an estimate`);
  }
});

test('savings follow the stated counterfactuals', () => {
  const insights = buildInsights(sample());
  // Idle: 4 + 5 + 3. Prefix: model switch 2 + prefix change 1.5; the compaction event is left out.
  near(byId(insights, 'idle-rebuilds').savings, 12);
  near(byId(insights, 'prefix-rebuilds').savings, 3.5);
  // Duplicates: wasted 2.5 minus the 0.5 of it that was cache re-writes (owned by the rebuild insights).
  near(byId(insights, 'duplicates').savings, 2);
  // Oversized: as counted by the engine.
  near(byId(insights, 'heavy-results').savings, 4.75);
  // Stale: 6 + 3 = 9, minus what the two insights above already claim:
  // 0.95 for the shell result and 0.4 for the duplicate copies.
  near(byId(insights, 'stale-context').savings, 9 - 0.95 - 0.4);
  for (const id of ['baseline', 'subagent-overhead', 'thinking']) assert.equal(byId(insights, id).savings, 0);
});

test('severity: high from 10% of spend, medium from 3%, else low', () => {
  const insights = buildInsights(sample());
  assert.deepEqual(insights.map((i) => i.severity), ['high', 'medium', 'medium', 'medium', 'low', 'low', 'low', 'low']);
  const a = sample();
  a.rebuilds = [mkRebuild('idle', 600, 1_000, 10), mkRebuild('prefix-change', 5, 1_000, 3), mkRebuild('prefix-change', 5, 1_000, 0)];
  const again = buildInsights(a);
  assert.equal(byId(again, 'idle-rebuilds').severity, 'high', 'exactly 10%');
  assert.equal(byId(again, 'prefix-rebuilds').severity, 'medium', 'exactly 3%');
});

test('evidence rows', () => {
  const insights = buildInsights(sample());
  const idle = byId(insights, 'idle-rebuilds');
  assert.equal(row(idle, 'Cold-cache resumes'), '3');
  assert.equal(row(idle, 'Median pause'), '20 min');
  assert.equal(row(idle, 'Tokens re-written'), '1.2M');
  assert.equal(row(idle, 'Worst single event'), '500k tokens after 20 min ($5.00)');
  assert.equal(row(idle, 'Sessions affected'), '2');
  assert.equal(row(idle, 'Inside subagents (a slow step outlasted the cache)'), undefined);
  const withSub = sample();
  withSub.rebuilds[0].threadId = 'agent-1';
  assert.equal(row(byId(buildInsights(withSub), 'idle-rebuilds'), 'Inside subagents (a slow step outlasted the cache)'), '1');
  assert.equal(byId(buildInsights(withSub), 'idle-rebuilds').evidence.length, 6);
  const prefix = byId(insights, 'prefix-rebuilds');
  assert.equal(row(prefix, 'Model switches'), '1');
  assert.equal(row(prefix, 'Prompt prefix changes'), '1');
  assert.equal(row(byId(insights, 'duplicates'), 'Read src/cart.js'), '3 copies, 10.0k tokens each, $2.50');
  assert.equal(row(byId(insights, 'heavy-results'), 'Bash npm test'), '40.0k tokens, carried 120 requests, $6.00');
  assert.equal(byId(insights, 'heavy-results').evidence.length, 1);
  const stale = byId(insights, 'stale-context');
  assert.equal(row(stale, 'File reads & edits'), '$6.00');
  assert.equal(row(stale, 'Shell output'), '$3.00');
  assert.equal(row(stale, 'Longest conversation'), '400 requests');
  const baseline = byId(insights, 'baseline');
  assert.equal(row(baseline, 'Median baseline (main sessions)'), '25.0k tokens');
  assert.equal(row(baseline, 'Largest baseline'), '30.0k tokens');
  assert.equal(row(baseline, 'Lifetime cost'), '$19.50');
  assert.equal(row(baseline, 'Instructions & memory cost'), '$2.00');
  const sub = byId(insights, 'subagent-overhead');
  assert.equal(row(sub, 'Median subagent baseline'), '8.0k tokens');
  assert.equal(row(sub, 'All subagent cost'), '$5.00');
  const thinking = byId(insights, 'thinking');
  assert.equal(row(thinking, 'Other output cost'), '$12.00');
  assert.equal(row(thinking, 'Carrying past thinking'), '$1.00');
});

test('the fix for oversized results depends on what they are', () => {
  assert.match(byId(buildInsights(sample()), 'heavy-results').fix, /^Pipe long command output through tail/);
  const a = sample();
  a.oversized = { minTokens: 10_000, trimTo: 2_000, n: 2, cost: 10, savings: 9.7, staleSavings: 0, byCat: { web: 0.9, file: 8.8 }, top: [mkHeavy('file', 'Read', '/home/dev/acme-shop/dist/bundle.js', 90_000, { carry: 9 }, { savings: 8.8 }), mkHeavy('web', 'WebFetch', 'https://example.com/docs/api', 30_000, { carry: 1 }, { savings: 0.9 })] };
  const fix = byId(buildInsights(a), 'heavy-results').fix;
  assert.match(fix, /^Read a line range instead of a whole large or generated file\. Let a subagent digest/);
});

test('focus paths point at real nodes of the cause tree', () => {
  const a = sample();
  const trees = buildTrees(a);
  const insights = buildInsights(a, trees);
  assert.deepEqual(byId(insights, 'duplicates').focus, { tree: 'cause', path: ['File reads & edits', 'Read', 'src/cart.js'] });
  assert.deepEqual(byId(insights, 'heavy-results').focus, { tree: 'cause', path: ['Shell output', 'Bash', 'npm test'] });
  assert.deepEqual(byId(insights, 'stale-context').focus, { tree: 'cause', path: ['File reads & edits'] });
  assert.deepEqual(byId(insights, 'baseline').focus, { tree: 'cause', path: ['System prompt & tool definitions'] });
  assert.deepEqual(byId(insights, 'thinking').focus, { tree: 'cause', path: ['Model thinking'] });
  assert.equal(byId(insights, 'prefix-rebuilds').focus, undefined, 'a rebuild is a price class, not a node of the cause tree');

  // A target that is not in the tree (folded away) shortens the path instead of breaking it.
  a.oversized.top[0].target = 'npm run lint';
  assert.deepEqual(byId(buildInsights(a), 'heavy-results').focus.path, ['Shell output', 'Bash']);
});

test('idle rebuilds focus on the session that lost the most to them, as the session tree names it', () => {
  // Idle rebuilds in sample(): session s1 lost 4 + 3, session s2 lost 5.
  const a = sample();
  a.threads[1].title = 'Write the changelog';
  const focusOf = (analysis) => {
    const trees = buildTrees(analysis);
    const { focus } = byId(buildInsights(analysis, trees), 'idle-rebuilds');
    if (!focus) return focus;
    // Every name of the path is a node of the tree it points into.
    let node = trees.find((t) => t.id === focus.tree).root;
    for (const name of focus.path) node = node.ch.find((c) => c.n === name) ?? assert.fail(`no node '${name}'`);
    return { ...focus, d: node.d };
  };
  assert.deepEqual(focusOf(a), { tree: 'session', path: ['dev/acme-shop', 'Fix the checkout total · 2026-11-02'], d: 'session s1' });

  // One event makes s2 the larger loser: 5 + 3 against 4 + 3.
  a.rebuilds.push(mkRebuild('idle', 900, 100_000, 3, 's2'));
  assert.deepEqual(focusOf(a), { tree: 'session', path: ['dev/acme-shop', 'Write the changelog · 2026-11-02'], d: 'session s2' });

  // Two sessions of one project with the same title and day share a name. The path can only say
  // which one when the wanted session comes first; otherwise it stops at the project.
  a.threads[1].title = a.threads[0].title;
  assert.deepEqual(focusOf(a), { tree: 'session', path: ['dev/acme-shop'], d: '/home/dev/acme-shop' });

  // Events of a session the tree does not show (no thread in the window) give no focus at all.
  const gone = sample();
  gone.rebuilds = [mkRebuild('idle', 600, 400_000, 4, 's9')];
  gone.rebuilds[0].project = '/home/dev/acme-docs';
  assert.equal(focusOf(gone), undefined);

  // Two projects that shorten to the same name: the path leads to the first one, so there is a
  // focus only when the session lives there.
  const twins = sample();
  twins.threads[1].project = '/home/old/dev/acme-shop';
  twins.rebuilds = [mkRebuild('idle', 600, 400_000, 4, 's2')];
  twins.rebuilds[0].project = '/home/old/dev/acme-shop';
  assert.equal(focusOf(twins), undefined);
  twins.rebuilds[0] = mkRebuild('idle', 600, 400_000, 4, 's1');
  assert.deepEqual(focusOf(twins), { tree: 'session', path: ['dev/acme-shop', 'Fix the checkout total · 2026-11-02'], d: 'session s1' });
});

test('rebuild findings name the price class that was measured, and call the cause inferred without a cache write', () => {
  // Hand-built events carry no `written`: the engine's default reading, cache writes.
  const plain = byId(buildInsights(sample()), 'idle-rebuilds');
  assert.equal(plain.title, '3 cold-cache resumes re-wrote 1.2M tokens ($12.00)');
  assert.match(plain.detail, /^3 requests found the prompt cache cold and paid the write price for 1\.2M tokens that were already in the conversation\. Estimate: /);
  assert.doesNotMatch(plain.detail, /inferred|uncached/);
  assert.equal(row(plain, 'Tokens re-written'), '1.2M');

  // A Codex record has no cache write: the tokens were billed as uncached input, nothing was written.
  const codex = sample();
  for (const r of codex.rebuilds) r.written = 0;
  const idle = byId(buildInsights(codex), 'idle-rebuilds');
  assert.equal(idle.title, '3 cold-cache resumes re-sent 1.2M tokens uncached ($12.00)');
  assert.match(idle.detail, /^3 requests paid the uncached input price for 1\.2M tokens that were already in the conversation\. The logs show no cache write there, so the cause \(the cache expired during the pause\) is inferred, not measured\. Estimate: /);
  assert.doesNotMatch(idle.title + idle.detail + JSON.stringify(idle.evidence), /re-wr|write price|found the prompt cache cold/);
  assert.equal(row(idle, 'Tokens re-sent uncached'), '1.2M');
  const prefix = byId(buildInsights(codex), 'prefix-rebuilds');
  assert.equal(prefix.title, '2 mid-session cache resets re-sent 250k tokens uncached ($3.50)');
  assert.match(prefix.detail, /so the cause \(the model or the start of the prompt changed\) is inferred, not measured\./);

  // Mixed: the two classes are told apart, 400k tokens without a cache write and 800k with one.
  const mixed = sample();
  mixed.rebuilds[0].written = 0;
  const both = byId(buildInsights(mixed), 'idle-rebuilds');
  assert.equal(both.title, '3 cold-cache resumes paid again for 1.2M tokens ($12.00)');
  assert.match(both.detail, /^2 requests found the prompt cache cold and paid the write price for 800k tokens that were already in the conversation\. 1 request paid the uncached input price for 400k tokens that were already in the conversation\. The logs show no cache write there, so the cause \(the cache expired during the pause\) is inferred, not measured\. Estimate: /);
  assert.equal(row(both, 'Tokens paid for again'), '1.2M');
});

test('end to end: a rebuild without any cache write (Codex) is worded as uncached input', () => {
  // The idle thread of engine.test.js with the third request billed as plain input: extra 21000 x 9e-6.
  const a = analyze(
    [
      thread({
        source: 'codex',
        requests: [
          request({ ts: t0, usage: { input: 20_000, output: 100 }, outputs: [part('text', 10)] }),
          request({ ts: t0 + 60_000, usage: { cacheRead: 20_000, input: 1_000, output: 100 }, added: [item('user', 'prompt', '', 3_150)], outputs: [part('text', 10)] }),
          request({ ts: t0 + 1_060_000, usage: { input: 21_100 } }),
        ],
      }),
    ],
    { prices: TEST_PRICES },
  );
  const [top] = buildInsights(a);
  assert.equal(top.title, '1 cold-cache resume re-sent 21.0k tokens uncached ($0.19)');
  near(top.savings, 0.189);
  assert.match(top.detail, /^1 request paid the uncached input price for 21\.0k tokens .* is inferred, not measured\./);
});

test('oversized results: carried while they were in the context, not with every later request', () => {
  const heavy = byId(buildInsights(sample()), 'heavy-results');
  assert.match(heavy.detail, /^Each of these results entered the context whole and was re-sent with every request while it was in the context\. Estimate: /);
  assert.doesNotMatch(heavy.detail, /every later request/);
});

test('subagent baseline cost counts every price class, cache re-writes included', () => {
  const a = sample();
  // The subagent baseline is written again after a pause: 0.25 on top of 0.5 fresh and 1 carried.
  a.items[2].costByKind.rebuild = 0.25;
  a.items[2].cost += 0.25;
  const sub = byId(buildInsights(a), 'subagent-overhead');
  assert.equal(row(sub, 'Baseline cost in subagents'), '$1.75');
  assert.equal(sub.title, '1 subagent run paid $1.75 to load their own system prompt and tools');
  assert.equal(row(sub, 'Share of spend'), '1.8%');
});

test('the largest baseline is found in a history of 300000 threads', () => {
  // Spreading that many sizes into Math.max() overflows the call stack.
  const a = sample();
  a.threads = Array.from({ length: 300_000 }, (_, i) => mkThread({ sessionId: 's' + i, baselineTokens: i === 123_456 ? 45_000 : 20_000, requests: 1 }));
  a.rebuilds = [];
  const baseline = byId(buildInsights(a, buildTrees(sample())), 'baseline');
  assert.equal(row(baseline, 'Largest baseline'), '45.0k tokens');
  assert.equal(row(baseline, 'Median baseline (main sessions)'), '20.0k tokens');
});

test('nothing to report means no insight', () => {
  assert.deepEqual(buildInsights(analyze([])), []);
  const a = sample();
  Object.assign(a, { rebuilds: [], dupes: [], heavy: [], oversized: { ...a.oversized, n: 0, top: [] } });
  a.items.forEach((it) => (it.staleCost = 0));
  a.totals.subagentThreads = 0;
  assert.deepEqual(buildInsights(a).map((i) => i.id), ['baseline', 'thinking']);
});

test('end to end: an idle gap found by the engine becomes the top insight', () => {
  // Same thread as the idle example in engine.test.js: 21000 tokens re-written, extra 0.2415.
  const a = analyze(
    [
      thread({
        requests: [
          request({ ts: t0, usage: { cacheWrite5m: 20_000, output: 100 }, outputs: [part('text', 10)] }),
          request({ ts: t0 + 60_000, usage: { cacheRead: 20_000, cacheWrite5m: 1_000, output: 100 }, added: [item('user', 'prompt', '', 3_150)], outputs: [part('text', 10)] }),
          request({ ts: t0 + 1_060_000, usage: { cacheWrite5m: 21_100 } }),
        ],
      }),
    ],
    { prices: TEST_PRICES },
  );
  const rd = buildReportData(a, { version: '9.9.9' });
  const [top] = rd.insights;
  assert.equal(top.id, 'idle-rebuilds');
  assert.equal(top.title, '1 cold-cache resume re-wrote 21.0k tokens ($0.24)');
  near(top.savings, 0.2415);
  assert.equal(top.severity, 'high');
  assert.equal(row(top, 'Median pause'), '17 min');
  near(rd.totals.avoidableCost, 0.2415);
  near(rd.totals.avoidableShare, 0.2415 / a.totals.cost);
});

test('stale context leaves out the system prompt and instruction files, and says it is an estimate', () => {
  const a = sample();
  a.items[0].staleCost = 5; // baseline
  a.items[3].staleCost = 1; // CLAUDE.md
  const stale = byId(buildInsights(a), 'stale-context');
  near(stale.savings, 9 - 0.95 - 0.4);
  assert.match(stale.detail, /^An estimated \$9\.00 of cache-read cost .* instruction files not counted.*; \$1\.35 of that is already counted under duplicates and oversized results\. Estimate: had that old context been cleared or compacted at a task boundary, \$7\.65 would have been saved\.$/);
  assert.equal(row(stale, 'Instructions & memory'), undefined);
  assert.equal(row(stale, 'System prompt & tool definitions'), undefined);
});

test('worked example: the four avoidable findings never claim the same dollar', () => {
  // One conversation, 5 minute cache, no output. "Stale" here means more than 2 requests old.
  //   request 0  writes 10000: CLAUDE.md (3500 chars = 1000 tokens) and a baseline of 9000
  //   request 1  adds a 20000-token test log (oversized)
  //   request 2  adds a 1000-token file
  //   request 3  adds the same file again (duplicate)
  //   request 4  adds a 400-token reminder
  //   requests 5, 6 and 8 add nothing and read everything from the cache
  //   request 7  comes after a 1000 s pause and writes all 32400 tokens again
  const read = () => item('file', 'Read', CART, 3_500, { sig: '3500:abc' });
  const sec = (s) => t0 + s * 1_000;
  const a = analyze(
    [
      thread({
        requests: [
          request({ ts: sec(0), usage: { cacheWrite5m: 10_000 }, added: [item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 3_500)] }),
          request({ ts: sec(1), usage: { cacheRead: 10_000, cacheWrite5m: 20_000 }, added: [item('shell', 'Bash', 'npm test', 70_000)] }),
          request({ ts: sec(2), usage: { cacheRead: 30_000, cacheWrite5m: 1_000 }, added: [read()] }),
          request({ ts: sec(3), usage: { cacheRead: 31_000, cacheWrite5m: 1_000 }, added: [read()] }),
          request({ ts: sec(4), usage: { cacheRead: 32_000, cacheWrite5m: 400 }, added: [item('hook', 'reminder', '', 1_400)] }),
          request({ ts: sec(5), usage: { cacheRead: 32_400 } }),
          request({ ts: sec(6), usage: { cacheRead: 32_400 } }),
          request({ ts: sec(1_006), usage: { cacheWrite5m: 32_400 } }),
          request({ ts: sec(1_007), usage: { cacheRead: 32_400 } }),
        ],
      }),
    ],
    { prices: TEST_PRICES, staleAfter: 2 },
  );
  const rd = buildReportData(a);
  const savings = (id) => byId(rd.insights, id).savings;

  // Idle: request 7 pays 12.5e-6 instead of 1e-6 for 32400 tokens. Only that premium is claimed,
  // and it is 'rebuild' cost, which none of the other three findings touch.
  near(savings('idle-rebuilds'), 32_400 * 11.5e-6); // 0.3726
  near(a.totals.costByKind.rebuild, 32_400 * 12.5e-6); // 0.405

  // Oversized: the log was written once (0.25) and read from the cache by requests 2-6 and 8
  // (6 x 0.02). Trimmed to 2000 tokens, 90% of that goes: (0.25 + 0.12) x 0.9.
  near(savings('heavy-results'), 0.333);
  // Duplicates: the second copy of the file, written once (0.0125) and read by requests 4, 5, 6
  // and 8 (4 x 0.001). Its re-write in request 7 belongs to the idle finding.
  near(savings('duplicates'), 0.0165);

  // Stale cache reads, per entry (requests more than 2 after the one that added it):
  //   log         requests 4, 5, 6, 8   4 x 0.02   = 0.08    90% of it already under oversized
  //   file        requests 5, 6, 8      3 x 0.001  = 0.003
  //   second copy requests 6, 8         2 x 0.001  = 0.002   already under duplicates
  //   reminder    request 8             1 x 0.0004 = 0.0004
  //   CLAUDE.md   requests 3, 4, 5, 6, 8: 0.005, and the baseline: not counted, a clear reloads them
  const staleOf = (cat) => a.items.find((it) => it.cat === cat).staleCost;
  near(staleOf('shell'), 0.08);
  near(staleOf('file'), 0.005);
  near(staleOf('hook'), 0.0004);
  assert.deepEqual([staleOf('memory'), staleOf('baseline')], [0, 0]);
  near(a.oversized.staleSavings, 0.072);
  near(a.dupes[0].staleCost, 0.002);
  // What is left for the stale finding: 0.008 of the log, the first file copy, the reminder.
  near(savings('stale-context'), 0.008 + 0.003 + 0.0004);
  // Every stale dollar is claimed exactly once.
  near(savings('stale-context') + a.oversized.staleSavings + a.dupes[0].staleCost, 0.0854);

  near(rd.totals.avoidableCost, 0.3726 + 0.333 + 0.0165 + 0.0114);
  // The rest of the bill is what no finding claims:
  //   baseline and CLAUDE.md, written once and read 7 times        10000 x (12.5 + 7) e-6 = 0.195
  //   the cache-read price request 7 would have paid anyway        32400 x 1e-6           = 0.0324
  //   the log's remaining 10% (0.037) minus its stale part (0.008)                          0.029
  //   the first file copy: 0.0125 + 5 x 0.001 - 0.003 stale                                 0.0145
  //   the reminder: 0.005 + 3 x 0.0004 - 0.0004 stale                                       0.0058
  near(a.totals.cost, 0.7335 + 0.195 + 0.0324 + 0.029 + 0.0145 + 0.0058); // 1.0102
  assert.deepEqual(rd.insights.slice(0, 4).map((i) => i.id), ['idle-rebuilds', 'heavy-results', 'duplicates', 'stale-context']);
  assert.equal(byId(rd.insights, 'stale-context').title, 'Context older than 2 requests cost $0.01 to keep re-sending');
});

// ---------------------------------------------------------------------------------------------
// Report data
// ---------------------------------------------------------------------------------------------

test('report data: avoidable cost is the sum of the four disjoint insights, capped at the total', () => {
  const rd = buildReportData(sample());
  near(rd.totals.avoidableCost, 12 + 2 + 4.75 + 7.65);
  near(rd.totals.avoidableShare, 0.264);
  assert.equal(rd.totals.cost, 100);

  const tiny = sample();
  tiny.totals.cost = 5;
  const capped = buildReportData(tiny);
  assert.equal(capped.totals.avoidableCost, 5);
  assert.equal(capped.totals.avoidableShare, 1);

  const empty = buildReportData(analyze([]));
  assert.deepEqual([empty.totals.avoidableCost, empty.totals.avoidableShare, empty.insights, empty.sessions], [0, 0, [], []]);
});

test('report data: meta defaults, categories in contract order', () => {
  const rd = buildReportData(sample(), { version: '1.2.3', since: t0, redacted: true, generatedAt: '2026-12-07T00:00:00.000Z' });
  assert.deepEqual(rd.meta, { tool: 'tokenflame', version: '1.2.3', generatedAt: '2026-12-07T00:00:00.000Z', sources: ['claude'], since: t0, until: null, redacted: true, demo: false, priceNote: PRICE_NOTE, lang: 'en' });
  assert.match(buildReportData(sample()).meta.generatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(Object.keys(rd.cats), CATS.map((c) => c[0]));
  assert.deepEqual(Object.keys(rd.cats).slice(0, 4), ['baseline', 'memory', 'user', 'file']);
  assert.deepEqual(rd.cats.shell, { label: 'Shell output' });
  assert.equal(Object.keys(rd.cats).length, 18);
});

test('report data: one row per session, most expensive first', () => {
  const main = thread({ sessionId: 'a', title: 'Fix the checkout total', requests: [request({ ts: t0, usage: { cacheWrite5m: 20_000, output: 10 } }), request({ ts: t0 + 5_000, model: 'other-model', usage: { cacheRead: 20_000, cacheWrite5m: 10 } })] });
  const sub = thread({ sessionId: 'a', threadId: 'agent-1', isSubagent: true, agentType: 'Explore', title: 'Find the tax code', requests: [request({ ts: t0 + 9_000, model: 'other-model', usage: { cacheWrite5m: 30_000 } })] });
  const other = thread({ sessionId: 'b', source: 'codex', project: '/home/dev/acme-docs', title: 'Write the changelog', requests: [request({ ts: t0 + 1_000, usage: { input: 1_000 } })] });
  const a = analyze([sub, other, main], { prices: TEST_PRICES });
  const rd = buildReportData(a);
  assert.deepEqual(rd.meta.sources, ['claude', 'codex']);
  assert.deepEqual(rd.sessions.map((s) => s.sessionId), ['a', 'b']);
  const [s] = rd.sessions;
  // other-model: 30000 x 25e-6 = 0.75 in the subagent plus 20000 x 2e-6 + 10 x 25e-6 in main; test-model 0.2505.
  assert.deepEqual(
    { ...s, cost: 0 },
    { project: '/home/dev/acme-shop', sessionId: 'a', title: 'Fix the checkout total', source: 'claude', firstTs: t0, lastTs: t0 + 9_000, requests: 3, cost: 0, peakContext: 30_000, subagents: 1, models: ['other-model', 'test-model'] },
  );
  near(s.cost, 0.2505 + 0.04025 + 0.75);
  assert.deepEqual([rd.sessions[1].title, rd.sessions[1].source, rd.sessions[1].subagents, rd.sessions[1].models], ['Write the changelog', 'codex', 0, ['test-model']]);
});

test('report data: models named like inherited properties get their row, their tree node and survive JSON', () => {
  const models = ['__proto__', 'constructor', 'test-model'];
  // 3000, 2000 and 1000 input tokens, all priced as test-model (10e-6 per token).
  const reqs = models.map((model, k) => request({ ts: t0 + k * 1_000, model, usage: { input: (3 - k) * 1_000 } }));
  const rd = buildReportData(analyze([thread({ requests: reqs })], { prices: TEST_PRICES }));
  assert.deepEqual(rd.sessions[0].models, models, 'most expensive first');
  const json = JSON.parse(JSON.stringify(rd));
  assert.deepEqual(json, rd);
  assert.deepEqual(Object.keys(json.totals.costByModel), models);
  const tree = rd.trees.find((t) => t.id === 'model').root;
  assert.deepEqual(tree.ch.map((c) => c.n), models);
  for (const [k, model] of models.entries()) {
    near(json.totals.costByModel[model], (3 - k) * 0.01, `${model} in totals:`);
    near(tree.ch[k].v, (3 - k) * 0.01, `${model} in the model tree:`);
  }
});

test('a session with subagent threads only (a Codex review run) gets a row, a tree node and fitting words', () => {
  // The parent of a Codex review logs no usage, so the session arrives as subagent threads alone.
  const sub = (o) => thread({ source: 'codex', project: '/home/dev/acme-api', sessionId: 'review-1', isSubagent: true, ...o });
  const review = sub({ threadId: 'r1', agentType: 'review', title: 'Review the diff against main', requests: [request({ ts: t0, turnTitle: 'Review the diff against main', usage: { input: 8_000, output: 30 } })] });
  const tests = sub({ threadId: 'r2', agentType: null, title: 'Check the tests', requests: [request({ ts: t0 + 60_000, usage: { input: 6_000 } })] });
  const main = thread({ sessionId: 'a', requests: [request({ ts: t0 + 1_000, usage: { cacheWrite5m: 20_000 } })] });

  const rd = buildReportData(analyze([review, tests, main], { prices: TEST_PRICES }));
  assert.deepEqual(JSON.parse(JSON.stringify(rd)), rd, 'no undefined, NaN or Infinity anywhere');
  assert.deepEqual([rd.totals.sessions, rd.totals.threads, rd.totals.subagentThreads, rd.totals.requests], [2, 3, 2, 3]);
  // Main session: 20000 x 12.5e-6 = 0.25. Review: 8000 x 10e-6 + 30 x 50e-6 = 0.0815, and 6000 x 10e-6 = 0.06.
  assert.deepEqual(rd.sessions.map((s) => s.sessionId), ['a', 'review-1']);
  const s = rd.sessions[1];
  assert.deepEqual(
    { ...s, cost: 0 },
    { project: '/home/dev/acme-api', sessionId: 'review-1', title: 'Review the diff against main', source: 'codex', firstTs: t0, lastTs: t0 + 60_000, requests: 2, cost: 0, peakContext: 8_000, subagents: 2, models: ['test-model'] },
  );
  near(s.cost, 0.1415);

  const project = rd.trees.find((t) => t.id === 'session').root.ch.find((n) => n.n === 'dev/acme-api');
  near(project.v, 0.1415);
  assert.deepEqual(project.ch.map((n) => n.n), ['Review the diff against main · 2026-11-02']);
  assert.deepEqual(project.ch[0].ch.map((n) => [n.n, n.ch[0].n]), [['agent: review', '#1 Review the diff against main'], ['agent: subagent', '#1']]);

  // Next to a real main session the baseline finding describes the main sessions.
  assert.equal(row(byId(rd.insights, 'baseline'), 'Median baseline (main sessions)'), '20.0k tokens');

  // Without any, it must not speak of main sessions. Baselines 8000 and 6000: median 7000,
  // cost 0.08 + 0.06 of 0.1415 in total.
  const only = buildReportData(analyze([review, tests], { prices: TEST_PRICES }));
  assert.deepEqual(JSON.parse(JSON.stringify(only)), only);
  assert.deepEqual([only.totals.sessions, only.sessions.length, only.sessions[0].subagents], [1, 1, 2]);
  const baseline = byId(only.insights, 'baseline');
  assert.equal(baseline.title, 'System prompt and tool definitions: 7.0k tokens per subagent run, $0.14 in total (99% of spend)');
  assert.match(baseline.detail, /a typical subagent run already holds 7\.0k tokens/);
  assert.equal(row(baseline, 'Median baseline (subagent runs)'), '7.0k tokens');
  assert.equal(row(byId(only.insights, 'subagent-overhead'), 'Subagent runs'), '2');
  assert.doesNotMatch(JSON.stringify(only.insights), /main session|NaN|undefined/);
});

test('report data from randomised threads is complete, consistent and plain JSON', () => {
  let idleFocus = 0;
  for (let seed = 1; seed <= 8; seed++) {
    const a = analyze(randomThreads(seed, 16));
    const rd = buildReportData(a, { version: '0.1.0', generatedAt: '2026-12-07T00:00:00.000Z' });
    assert.deepEqual(Object.keys(rd), ['meta', 'totals', 'trees', 'insights', 'sessions', 'days', 'limits', 'cats', 'warnings']);
    assert.deepEqual(JSON.parse(JSON.stringify(rd)), rd, 'no undefined, NaN or Infinity anywhere');

    assert.ok(rd.totals.avoidableCost >= 0 && rd.totals.avoidableCost <= rd.totals.cost);
    near(rd.totals.avoidableShare, rd.totals.avoidableCost / rd.totals.cost);
    assert.equal(rd.trees.length, 3);
    for (const tree of rd.trees) near(tree.root.v, a.totals.cost);

    const ids = rd.insights.map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length);
    const cause = rd.trees[0].root;
    for (let k = 0; k < rd.insights.length; k++) {
      const i = rd.insights[k];
      if (k > 0) assert.ok(rd.insights[k - 1].savings >= i.savings);
      assert.ok(i.savings >= 0 && i.savings <= a.totals.cost * (1 + 1e-9), `${i.id} saves ${i.savings} of ${a.totals.cost}`);
      assert.equal(i.severity, i.savingsShare >= 0.1 ? 'high' : i.savingsShare >= 0.03 ? 'medium' : 'low');
      assert.ok(i.evidence.length <= 6);
      assert.doesNotMatch(i.title + i.detail + i.evidence.map((e) => e.value).join(' '), /NaN|undefined|Infinity/);
      if (i.focus) {
        assert.equal(i.focus.tree, i.id === 'idle-rebuilds' ? 'session' : 'cause');
        assert.ok(i.focus.path.length > 0);
        let node = i.focus.tree === 'cause' ? cause : rd.trees[1].root;
        for (const name of i.focus.path) node = node.ch.find((c) => c.n === name) ?? assert.fail(`${i.id}: no node '${name}'`);
      }
      if (i.id === 'idle-rebuilds') idleFocus += i.focus?.path.length === 2 ? 1 : 0;
    }

    near(rd.sessions.reduce((s, r) => s + r.cost, 0), a.totals.cost, 'sessions:');
    assert.equal(rd.sessions.reduce((s, r) => s + r.requests, 0), a.totals.requests);
    assert.equal(rd.sessions.length, a.totals.sessions);
    assert.equal(rd.sessions.reduce((s, r) => s + r.subagents, 0), a.totals.subagentThreads);
    for (let k = 1; k < rd.sessions.length; k++) assert.ok(rd.sessions[k - 1].cost >= rd.sessions[k].cost);
    assert.equal(rd.days, a.days);
    assert.equal(rd.limits, a.limits);
    assert.deepEqual(rd.warnings, a.warnings);
  }
  assert.ok(idleFocus >= 4, `the idle finding pointed at a session node in only ${idleFocus} of 8 reports`);
});

test('the session list stops at 200 rows', () => {
  const threads = [];
  for (let s = 0; s < 230; s++) threads.push(thread({ sessionId: 'session-' + s, requests: [request({ ts: t0 + s, usage: { input: 100 + s } })] }));
  const rd = buildReportData(analyze(threads, { prices: TEST_PRICES }));
  assert.equal(rd.sessions.length, 200);
  assert.equal(rd.sessions[0].sessionId, 'session-229');
  assert.equal(rd.totals.sessions, 230);
});
