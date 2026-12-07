// End to end: the real CLI, run in process on the bundled demo data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.js';
import { near } from './helpers/threads.js';

// The CLI picks its language from the locale; these tests check the English output.
process.env.LC_ALL = 'C';

const KINDS = ['fresh', 'carry', 'rebuild', 'output'];

/** Run the CLI with streams that collect what is written. */
async function cli(...argv) {
  let out = '';
  let err = '';
  const code = await main(argv, { out: { write: (s) => (out += s) }, err: { write: (s) => (err += s) } });
  return { code, out, err };
}

async function json(...argv) {
  const r = await cli(...argv, '--json');
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
}

const demo = json('--demo');
const byId = (data, id) => data.insights.find((i) => i.id === id) ?? assert.fail(`no insight '${id}'`);

/** Every parent's cost, tokens and kinds are the sums of its children, all the way down. */
function checkSums(node, path = node.n) {
  if (!node.ch) return 1;
  const sum = (f) => node.ch.reduce((s, c) => s + f(c), 0);
  near(sum((c) => c.v), node.v, `v of ${path}:`);
  near(sum((c) => c.t), node.t, `t of ${path}:`);
  for (const k of KINDS) near(sum((c) => c.k[k]), node.k[k], `k.${k} of ${path}:`);
  return 1 + node.ch.reduce((s, c) => s + checkSums(c, `${path} > ${c.n}`), 0);
}

test('--demo --json: totals, trees and insights are consistent', async () => {
  const d = await demo;
  assert.ok(d.totals.cost > 0);
  assert.deepEqual(d.trees.map((t) => t.id), ['cause', 'session', 'model']);
  for (const tree of d.trees) {
    near(tree.root.v, d.totals.cost, `${tree.id} root:`, 1e-6);
    assert.ok(checkSums(tree.root) > 50, `${tree.id} tree is nearly empty`);
  }
  assert.ok(d.insights.length >= 4);
  for (let i = 1; i < d.insights.length; i++) assert.ok(d.insights[i - 1].savings >= d.insights[i].savings, 'insights are sorted by savings');
  assert.ok(d.totals.avoidableShare >= 0 && d.totals.avoidableShare <= 1);
  assert.deepEqual(d.warnings, []);
  assert.deepEqual(d.meta.sources, ['claude', 'codex']);
  assert.equal(d.meta.demo, true);
});

test('--demo --json: the findings the demo was built to show are there', async () => {
  const d = await demo;
  const idle = byId(d, 'idle-rebuilds').evidence.find((e) => e.label === 'Cold-cache resumes');
  assert.ok(Number(idle.value) >= 8, `${idle.value} cold-cache resumes`);

  const dupes = byId(d, 'duplicates').evidence;
  const lock = dupes.find((e) => e.label.includes('package-lock.json'));
  assert.match(lock.value, /^6 copies, /);
  assert.deepEqual(dupes.filter((e) => e.label.startsWith('Edit ')), [], 'tiny Edit confirmations are not a finding');

  assert.ok(byId(d, 'heavy-results').evidence.some((e) => e.label.includes('schema.ts')));
});

test('--demo --json: the trees agree on tokens, and the model tree charges each model what it served', async () => {
  const d = await demo;
  const [cause, session, model] = d.trees.map((t) => t.root);
  near(session.t, cause.t, 'session tree tokens:', 1e-6);
  near(model.t, cause.t, 'model tree tokens:', 1e-6);
  const models = Object.keys(d.totals.costByModel);
  assert.deepEqual(model.ch.map((c) => c.n).sort(), models.slice().sort());
  for (const node of model.ch) near(node.v, d.totals.costByModel[node.n], `${node.n}:`, 1e-6);
});

test('--demo --json: the idle finding points at a session node of the session tree', async () => {
  for (const d of [await demo, await json('--demo', '--redact')]) {
    const { focus } = byId(d, 'idle-rebuilds');
    assert.equal(focus.tree, 'session');
    assert.equal(focus.path.length, 2, 'project, then session');
    let node = d.trees.find((t) => t.id === 'session').root;
    for (const name of focus.path) node = node.ch.find((c) => c.n === name) ?? assert.fail(`no node '${name}'`);
    assert.match(node.d, /^session /);
  }
});

test('--demo --redact --json: no project name, path, file name or command is left', async () => {
  const r = await cli('--demo', '--redact', '--json');
  assert.equal(r.code, 0, r.err);
  const d = JSON.parse(r.out);
  assert.equal(d.meta.redacted, true);
  near(d.totals.cost, (await demo).totals.cost, 'redaction changes no number:');
  // 'acme' is also the name of an MCP server in the Codex demo (acme_docs).
  for (const secret of ['acme', '/home/dev', 'package-lock', 'schema.ts', 'npm test']) assert.ok(!r.out.includes(secret), `'${secret}' is in the redacted output`);
});

test('--demo --no-open --out: one HTML file, readable by its owner only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenflame-e2e-'));
  try {
    const file = join(dir, 'report.html');
    const r = await cli('--demo', '--no-open', '--out', file);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes(file), 'the summary names the report file');
    const html = await readFile(file, 'utf8');
    assert.match(html, /^<!doctype html/i);
    // The demo logs a 10080-minute secondary window, but report data carries no window length:
    // the chart must not call every secondary window weekly.
    assert.ok(!/weekly window/i.test(html), 'the report calls a window weekly');
    assert.ok(html.includes('long window'), 'the report has no name for the secondary window');
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('--since with a value that is not a time exits 2 with a message', async () => {
  const r = await cli('--since', 'nonsense');
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.match(r.err, /Cannot read "nonsense" as a time/);
});

test('--agent claude on the demo leaves the Codex sessions out', async () => {
  const d = await json('--demo', '--agent', 'claude');
  assert.deepEqual(d.meta.sources, ['claude']);
  assert.ok(d.totals.cost > 0 && d.totals.cost < (await demo).totals.cost);
});

test('--demo --since and --until cut the demo period (2026-11-30 to 2026-12-06) at a local midnight', async () => {
  const full = (await demo).totals;
  // A bare date is a local day: --since from its first millisecond, --until to its last.
  const late = (await json('--demo', '--since', '2026-12-03')).totals;
  const early = (await json('--demo', '--until', '2026-12-02')).totals;
  assert.ok(late.cost > 0 && late.cost < full.cost, `since: ${late.cost} of ${full.cost}`);
  assert.ok(early.cost > 0 && early.cost < full.cost, `until: ${early.cost} of ${full.cost}`);
  const midnight = new Date(2026, 11, 3).getTime();
  assert.ok(late.firstTs >= midnight && early.lastTs < midnight);
  // The two windows share no request and miss none.
  assert.equal(early.requests + late.requests, full.requests);
  near(early.cost + late.cost, full.cost, 'the two halves:');
});
