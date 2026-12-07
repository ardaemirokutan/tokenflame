import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, CATS } from '../src/engine.js';
import { buildTrees, catLabel, targetName } from '../src/trees.js';
import { TEST_PRICES, item, near, noon, part, randomThreads, request, thread } from './helpers/threads.js';

const t0 = noon(2);
const KINDS = ['fresh', 'carry', 'rebuild', 'output'];
const names = (node) => (node.ch ?? []).map((c) => c.n);
const at = (node, ...path) => path.reduce((n, name) => n.ch.find((c) => c.n === name) ?? assert.fail(`no node '${name}' under '${n.n}'`), node);

/** Every node is well formed; every parent equals the sum of its children; children are largest first. */
function checkNode(node, parentCat) {
  assert.equal(typeof node.n, 'string');
  assert.ok(node.n.length > 0 && node.n.length <= 60, `name '${node.n}'`);
  for (const v of [node.v, node.t, ...KINDS.map((k) => node.k[k])]) assert.ok(Number.isFinite(v) && v >= 0);
  near(KINDS.reduce((s, k) => s + node.k[k], 0), node.v, `kinds of '${node.n}':`);
  assert.ok(node.c === 'root' || CATS.some((c) => c[0] === node.c), `colour '${node.c}'`);
  if (parentCat && parentCat !== 'root') assert.equal(node.c, parentCat, 'a node below a category keeps its colour');
  for (const key of Object.keys(node)) assert.ok(['n', 'v', 't', 'c', 'k', 'x', 'd', 'ch'].includes(key), `unexpected key ${key}`);
  if (!node.ch) return 1;
  assert.ok(node.ch.length > 0);
  near(node.ch.reduce((s, c) => s + c.v, 0), node.v, `v of '${node.n}':`);
  near(node.ch.reduce((s, c) => s + c.t, 0), node.t, `t of '${node.n}':`);
  for (const k of KINDS) near(node.ch.reduce((s, c) => s + c.k[k], 0), node.k[k], `${k} of '${node.n}':`);
  if (node.x !== undefined) assert.equal(node.ch.reduce((s, c) => s + (c.x ?? 0), 0), node.x);
  const real = node.ch.filter((c) => !/^\(\d+ more\)$/.test(c.n));
  for (let i = 1; i < real.length; i++) assert.ok(real[i - 1].v >= real[i].v, `children of '${node.n}' are sorted`);
  return 1 + node.ch.reduce((s, c) => s + checkNode(c, node.c), 0);
}

test('three trees; parents are the sums of their children on randomised data', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const a = analyze(randomThreads(seed));
    const trees = buildTrees(a);
    assert.deepEqual(trees.map((t) => [t.id, t.label]), [
      ['cause', 'What filled the context'],
      ['session', 'Sessions and turns'],
      ['model', 'Models and agents'],
    ]);
    for (const tree of trees) {
      assert.equal(tree.root.c, 'root');
      assert.ok(checkNode(tree.root) > 10);
      near(tree.root.v, a.totals.cost, `${tree.id} root:`);
      for (const k of KINDS) near(tree.root.k[k], a.totals.costByKind[k], `${tree.id} root ${k}:`);
    }
    const itemTokens = a.items.reduce((s, it) => s + it.tokens, 0);
    near(trees[0].root.t, itemTokens);
    near(trees[2].root.t, itemTokens);
    assert.equal(trees[0].root.x, a.items.reduce((s, it) => s + it.n, 0));
    checkModels(a, trees[2].root);
  }
});

/** Each model's subtree is what the requests that model served cost. */
function checkModels(a, root) {
  const models = Object.keys(a.totals.costByModel);
  assert.deepEqual(names(root).sort(), models.slice().sort());
  for (const model of models) near(at(root, model).v, a.totals.costByModel[model], `subtree of ${model}:`);
}

test('inside a time window the three trees agree on tokens, and every model subtree on its cost', () => {
  let switches = 0;
  for (let seed = 201; seed <= 210; seed++) {
    const threads = randomThreads(seed, 8);
    switches += threads.reduce((s, th) => s + th.requests.filter((r, i) => i > 0 && r.model !== th.requests[i - 1].model).length, 0);
    const stamps = threads.flatMap((t) => t.requests.map((r) => r.ts)).sort((a, b) => a - b);
    const mid = stamps[stamps.length >> 1];
    for (const opts of [{ since: mid }, { until: mid - 1 }, { since: stamps[stamps.length >> 2], until: mid }]) {
      const a = analyze(threads, opts);
      const [cause, session, model] = buildTrees(a).map((t) => t.root);
      const itemTokens = a.items.reduce((s, it) => s + it.tokens, 0);
      for (const root of [cause, session, model]) {
        checkNode(root);
        near(root.v, a.totals.cost);
        near(root.t, itemTokens, 'tokens:');
      }
      assert.equal(model.x, cause.x);
      checkModels(a, model);
    }
  }
  assert.ok(switches > 20, `only ${switches} model switches exercised`);
});

test('worked example: a window that holds only carried context shows its tokens in all three trees', () => {
  // 100 tokens enter before the window. The one request inside it reads them from the cache: 100 x 1e-6.
  const reqs = [request({ ts: t0, usage: { cacheWrite5m: 100 } }), request({ ts: t0 + 10_000, usage: { cacheRead: 100 } })];
  const a = analyze([thread({ requests: reqs })], { prices: TEST_PRICES, since: t0 + 5_000 });
  const roots = buildTrees(a).map((t) => t.root);
  assert.deepEqual(roots.map((r) => r.t), [100, 100, 100]);
  for (const r of roots) near(r.v, 0.0001);
});

test('worked example: a thread that switches model charges each model for its own requests', () => {
  const a = analyze(
    [
      thread({
        requests: [
          // test-model writes a 10000-token baseline: 10000 x 12.5e-6 = 0.125.
          request({ ts: t0, usage: { cacheWrite5m: 10_000 } }),
          // other-model reads it (10000 x 2e-6 = 0.02) and writes a 400-token result (400 x 25e-6 = 0.01).
          request({ ts: t0 + 1_000, model: 'other-model', usage: { cacheRead: 10_000, cacheWrite5m: 400 }, added: [item('shell', 'Bash', 'npm test', 1_400)] }),
        ],
      }),
    ],
    { prices: TEST_PRICES },
  );
  const model = buildTrees(a)[2].root;
  checkNode(model);
  checkModels(a, model);
  near(at(model, 'test-model').v, 0.125);
  near(at(model, 'other-model').v, 0.03);
  // The baseline was added under test-model; carrying it is paid by the model that carried it.
  const carried = at(model, 'other-model', 'main', 'System prompt & tool definitions');
  near(carried.k.carry, 0.02);
  assert.deepEqual([carried.t, carried.x], [0, undefined], 'its size is counted once, where it was first sent');
  near(at(model, 'test-model', 'main', 'System prompt & tool definitions').t, 10_000);
  near(at(model, 'other-model', 'main', 'Shell output').k.fresh, 0.01);
});

test('an empty analysis gives three bare roots', () => {
  for (const tree of buildTrees(analyze([]))) assert.deepEqual(tree.root, { n: 'Total', v: 0, t: 0, c: 'root', k: { fresh: 0, carry: 0, rebuild: 0, output: 0 } });
});

test('target names: last two path segments for files, the rest cut short', () => {
  assert.equal(targetName('/home/dev/acme-shop/src/checkout/total.js'), 'checkout/total.js');
  assert.equal(targetName('C:\\Users\\dev\\acme-shop\\src\\cart.js'), 'src/cart.js');
  assert.equal(targetName('cart.js'), 'cart.js');
  assert.equal(targetName('npm test -- --watch src/cart.test.js'), 'npm test -- --watch src/cart.test.js');
  assert.equal(targetName('https://example.com/docs/api'), 'example.com/docs/api');
  assert.equal(targetName('x'.repeat(200)).length, 60);
  assert.equal(targetName(''), '');
  assert.equal(catLabel('shell'), 'Shell output');
});

function smallAnalysis() {
  const main = thread({
    requests: [
      request({ ts: t0, turnTitle: 'Fix the checkout total', usage: { cacheWrite5m: 10_000, output: 100, thinking: 40 }, added: [item('user', 'prompt', '', 350)], outputs: [part('thinking', 10), part('call', 40, 'Read', '/home/dev/acme-shop/src/cart.js')] }),
      request({ ts: t0 + 10_000, usage: { cacheRead: 10_000, cacheWrite5m: 40_100, output: 200 }, added: [item('file', 'Read', '/home/dev/acme-shop/src/cart.js', 140_000)], outputs: [part('text', 100)] }),
      request({ ts: t0 + 20_000, turn: 1, turnTitle: 'Now add a test', usage: { cacheRead: 50_100, cacheWrite5m: 400, output: 50 }, added: [item('shell', 'Bash', 'npm test', 700)], outputs: [part('text', 50)] }),
    ],
  });
  const sub = thread({ threadId: 'agent-7', isSubagent: true, agentType: 'Explore', model: 'other-model', title: 'Find the tax code', requests: [request({ ts: t0 + 5_000, model: 'other-model', usage: { cacheWrite5m: 8_000, output: 100 }, outputs: [part('text', 10)] })] });
  return analyze([main, sub], { prices: TEST_PRICES });
}

test('cause tree: category > tool > target with human names', () => {
  const a = smallAnalysis();
  const [cause] = buildTrees(a);
  assert.equal(cause.root.n, 'Total');
  assert.ok(names(cause.root).includes('File reads & edits'));

  const file = at(cause.root, 'File reads & edits', 'Read', 'src/cart.js');
  assert.deepEqual([file.c, file.x, file.d], ['file', 1, '/home/dev/acme-shop/src/cart.js']);
  near(file.v, 0.54);
  near(file.t, 40_000);
  near(file.k.carry, 0.04);
  assert.equal(file.ch, undefined);

  const shell = at(cause.root, 'Shell output', 'Bash', 'npm test');
  assert.equal(shell.d, undefined, 'no detail when the name is already the full target');

  // Baselines have a tool (which context) but no target; thinking has neither.
  const baseline = at(cause.root, 'System prompt & tool definitions');
  assert.deepEqual(names(baseline).sort(), ['main', 'subagent: Explore']);
  assert.equal(at(baseline, 'main').ch, undefined);
  assert.equal(at(cause.root, 'Model thinking').ch, undefined);
  assert.equal(at(cause.root, 'Model thinking').c, 'thinking');
  near(at(cause.root, 'Model thinking').t, 40);
  assert.deepEqual(names(at(cause.root, 'Tool calls written by the model')), ['Read']);
});

test('session tree: project > session > thread > turn > category', () => {
  const a = smallAnalysis();
  const session = buildTrees(a)[1];
  const project = at(session.root, 'dev/acme-shop');
  assert.equal(project.d, '/home/dev/acme-shop');
  assert.deepEqual(names(project), ['Fix the checkout total · 2026-11-02']);
  const s = project.ch[0];
  assert.equal(s.d, 'session session-1');
  assert.deepEqual(names(s), ['main', 'agent: Explore']);
  const main = at(s, 'main');
  assert.deepEqual(names(main), ['#1 Fix the checkout total', '#2 Now add a test']);
  const turn = at(main, '#1 Fix the checkout total');
  assert.equal(turn.c, 'root');
  near(turn.v, a.threads[0].turns[0].cost);
  const file = at(turn, 'File reads & edits');
  assert.equal(file.c, 'file');
  near(file.v, 0.5);
  near(file.t, 40_000);
  near(file.k.fresh, 0.5);
  near(at(main, '#2 Now add a test', 'File reads & edits').k.carry, 0.04);
  near(at(s, 'agent: Explore').v, a.threads[1].cost);
  assert.equal(session.root.x, undefined, 'no occurrence counts in the session tree');
});

test('model tree: model > main or subagent type > category', () => {
  const a = smallAnalysis();
  const model = buildTrees(a)[2];
  assert.deepEqual(names(model.root), ['test-model', 'other-model']);
  assert.deepEqual(names(at(model.root, 'test-model')), ['main']);
  assert.deepEqual(names(at(model.root, 'other-model')), ['subagent: Explore']);
  near(at(model.root, 'test-model').v, a.threads[0].cost);
  const cat = at(model.root, 'other-model', 'subagent: Explore', 'System prompt & tool definitions');
  assert.equal(cat.c, 'baseline');
  near(cat.t, 8_000);
});

test('cause tree keeps at most 40 children per node and folds the rest', () => {
  // 100 different files, each read once, sizes 100..10000 tokens.
  const reqs = [request({ ts: t0, usage: { cacheWrite5m: 1_000 } })];
  let T = 1_000;
  for (let i = 1; i <= 100; i++) {
    reqs.push(request({ ts: t0 + i * 1_000, usage: { cacheRead: T, cacheWrite5m: i * 100 }, added: [item('file', 'Read', `/home/dev/acme-shop/src/module${i}/index.js`, i * 350)] }));
    T += i * 100;
  }
  const a = analyze([thread({ requests: reqs })], { prices: TEST_PRICES });
  const [cause] = buildTrees(a);
  const read = at(cause.root, 'File reads & edits', 'Read');
  assert.equal(read.ch.length, 40);
  assert.equal(read.x, 100);
  const more = read.ch[39];
  assert.deepEqual([more.n, more.c, more.x, more.d, more.ch], ['(61 more)', 'file', 61, '61 smaller entries', undefined]);
  assert.ok(read.ch.slice(0, 39).every((c) => c.v >= more.v / 61), 'the folded ones are the smallest');
  checkNode(cause.root);
  near(cause.root.v, a.totals.cost);
});

test('session tree keeps 60 sessions and 80 turns per thread, the rest folded', () => {
  const threads = [];
  for (let s = 0; s < 70; s++) {
    // Session s costs more the higher s is; session 69 has 100 one-request turns.
    const turns = s === 69 ? 100 : 1;
    const reqs = [];
    for (let i = 0; i < turns; i++) reqs.push(request({ ts: t0 + s * 60_000 + i * 1_000, turn: i, turnTitle: `Step ${i + 1}`, usage: i === 0 ? { input: 1_000 * (s + 1) } : { cacheRead: 1_000 * (s + 1), input: i } }));
    threads.push(thread({ sessionId: 'session-' + s, title: 'Job ' + s, project: s % 2 ? '/home/dev/acme-shop' : '/home/dev/acme-docs', requests: reqs }));
  }
  const a = analyze(threads, { prices: TEST_PRICES });
  const session = buildTrees(a)[1];
  checkNode(session.root);
  near(session.root.v, a.totals.cost);
  const sessions = session.root.ch.flatMap((p) => p.ch);
  assert.equal(sessions.filter((n) => !n.n.startsWith('(')).length, 60);
  // The ten cheapest sessions (0..9) are folded, five per project, and sit last.
  for (const project of session.root.ch) {
    const last = project.ch[project.ch.length - 1];
    assert.deepEqual([last.n, last.d, last.ch], ['(5 more)', '5 smaller sessions', undefined]);
  }
  const big = at(session.root, 'dev/acme-shop', 'Job 69 · 2026-11-02', 'main');
  assert.equal(big.ch.length, 80);
  assert.equal(big.ch[79].n, '(21 more)');
});
