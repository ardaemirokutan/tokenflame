import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDemoClaude, writeDemoClaude } from '../scripts/make-demo-data.js';
import { analyze } from '../src/engine.js';
import { parseClaude } from '../src/parsers/claude.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude');
const parsed = parseClaude({ dir: join(FIX, 'projects') });
const thread = async (session, id = 'main') => (await parsed).threads.find((t) => t.sessionId.startsWith(session) && t.threadId === id);
const label = (items) => items.map((i) => [i.cat, i.tool, i.target]);
const promptSize = (r) => r.usage.input + r.usage.cacheRead + r.usage.cacheWrite5m + r.usage.cacheWrite1h;

test('block lines sharing a message id become one request', async () => {
  const t = await thread('1111');
  assert.equal(t.requests.length, 5);
  const [r0, r1] = t.requests;
  assert.equal(r0.ts, Date.parse('2026-11-30T09:00:05.000Z'));
  assert.equal(r0.model, 'claude-opus-5-5');
  assert.deepEqual(r0.usage, { input: 4, cacheRead: 0, cacheWrite5m: 200, cacheWrite1h: 800, output: 120, thinking: 50 });
  // The Bash call is logged after the Read result but belongs to the same API call.
  assert.deepEqual(r0.outputs, [
    { kind: 'thinking', chars: 40 },
    { kind: 'text', chars: 30 },
    { kind: 'call', tool: 'Read', target: '/home/dev/acme-shop/src/cart/totals.ts', chars: 54 },
    { kind: 'call', tool: 'Bash', target: 'npm test -- --run test/cart.test.ts', chars: 87 },
  ]);
  assert.deepEqual(label(r1.added), [
    ['file', 'Read', '/home/dev/acme-shop/src/cart/totals.ts'],
    ['shell', 'Bash', 'npm test -- --run test/cart.test.ts'],
  ]);
  assert.equal(r1.added[1].chars, '1 failed, 3 passed'.length);
});

test('tool results map to categories and carry a signature', async () => {
  const r2 = (await thread('1111')).requests[2];
  assert.deepEqual(label(r2.added), [
    ['search', 'Grep', 'roundCents'],
    ['mcp', 'github', 'list_issues'],
    ['web', 'WebFetch', 'https://docs.example.com/rounding'],
    ['subagent', 'Agent', 'Explore'],
    ['skill', 'Skill', 'review'],
    ['skill', 'Skill', 'review'], // the skill body that follows the call
    ['other', 'TodoWrite', ''],
    ['other', 'unknown', ''], // result whose call was never logged
    ['image', 'unknown', ''],
  ]);
  assert.equal(r2.added[5].chars, 'Review the diff for risky changes.'.length);
  for (const item of r2.added.slice(0, 8)) assert.match(item.sig, /^\d+:[0-9a-z]+$/);
  assert.equal(r2.added[8].sig, undefined);
  assert.ok(r2.added[8].chars > 0);
  const calls = (await thread('1111')).requests[1].outputs;
  assert.deepEqual(calls.map((c) => [c.kind, c.tool, c.target]), [
    ['call', 'Grep', 'roundCents'],
    ['call', 'github', 'list_issues'],
    ['call', 'WebFetch', 'https://docs.example.com/rounding'],
    ['call', 'Agent', 'Explore'],
    ['call', 'Skill', 'review'],
    ['call', 'TodoWrite', ''],
  ]);
});

test('attachments are sized from what was rendered into the context', async () => {
  const r0 = (await thread('1111')).requests[0];
  assert.deepEqual(r0.added, [
    { cat: 'hook', tool: 'SessionStart', target: 'SessionStart:startup', chars: 79 },
    // 79 rendered characters shared 30:10 between the two instruction files
    { cat: 'memory', tool: 'CLAUDE.md', target: '/home/dev/acme-shop/CLAUDE.md', chars: 59 },
    { cat: 'memory', tool: 'rules.md', target: '/home/dev/.claude/rules.md', chars: 20 },
    { cat: 'memory', tool: 'skill listing', target: '', chars: 59 },
    { cat: 'memory', tool: 'MCP instructions', target: 'github', chars: 61 },
    { cat: 'memory', tool: 'MCP instructions', target: 'postgres', chars: 19 },
    { cat: 'user', tool: 'prompt', target: '', chars: 31 },
  ]);
  // The PreToolUse hook line has no `rendered` field: nothing reached the model, so no item.
  assert.ok(!r0.added.some((i) => i.tool === 'PreToolUse'));
});

test('turns advance on real prompts only', async () => {
  const t = await thread('1111');
  assert.equal(t.title, 'Fix the cart total rounding bug');
  assert.deepEqual(t.requests.map((r) => r.turn), [0, 0, 0, 1, 2]);
  assert.deepEqual(t.requests.map((r) => r.turnTitle), [
    'Fix the cart total rounding bug',
    'Fix the cart total rounding bug',
    'Fix the cart total rounding bug',
    'Now add a test for negative totals', // tags and the system reminder are stripped, one line
    'Continue with the changelog',
  ]);
  // A reminder, a typed prompt with an image, and a prompt queued while the model was working.
  assert.deepEqual(label(t.requests[3].added), [
    ['hook', 'system-reminder', ''],
    ['hook', 'system-reminder', ''],
    ['user', 'prompt', ''],
    ['image', 'pasted', ''],
    ['user', 'prompt', ''],
  ]);
  const workflow = await thread('3333', 'w1');
  assert.deepEqual(workflow.requests.map((r) => r.turn), [0, 1]);
  assert.equal((await thread('6666')).title, '[image]');
});

test('a compaction marker flags the next request and drops what was summarised', async () => {
  const t = await thread('1111');
  assert.deepEqual(t.requests.map((r) => r.compacted === true), [false, false, false, false, true]);
  // The /compact command and the summary itself are not items; what was attached afterwards is.
  assert.deepEqual(label(t.requests[4].added), [
    ['memory', 'CLAUDE.md', '/home/dev/acme-shop/src/CLAUDE.md'],
    ['user', 'prompt', ''],
  ]);
});

test('bad lines, unknown types and synthetic messages are skipped', async () => {
  const { stats, warnings } = await parsed;
  assert.deepEqual(stats, { files: 6, lines: 67, badLines: 2, requests: 17 });
  assert.deepEqual(warnings, ['Claude Code: 2 unreadable lines skipped']);
  const t = await thread('1111');
  assert.ok(t.requests.every((r) => r.model !== '<synthetic>'));
  // Older versions repeat a partial usage on early block lines; the final numbers win.
  assert.equal(t.requests[2].usage.output, 25);
  assert.equal(t.requests[2].usage.thinking, 10);
});

test('cache writes are split into 5 minute and 1 hour', async () => {
  const u = (await thread('1111')).requests.map((r) => [r.usage.cacheWrite5m, r.usage.cacheWrite1h]);
  assert.deepEqual(u.slice(0, 3), [
    [200, 800],
    [300, 0], // no split logged: everything counts as 5 minute
    [0, 250],
  ]);
});

test('inline sidechain lines become their own threads', async () => {
  const all = (await parsed).threads.filter((t) => t.sessionId.startsWith('2222'));
  assert.deepEqual(all.map((t) => t.threadId).sort(), ['abc123', 'main', 'sidechain-1']);
  const main = await thread('2222');
  assert.equal(main.requests.length, 2);
  assert.deepEqual(label(main.requests[1].added), [
    ['subagent', 'Task', 'Explore'],
    ['subagent', 'Task', 'general-purpose'],
  ]);
  const side = await thread('2222', 'sidechain-1');
  assert.equal(side.isSubagent, true);
  assert.equal(side.agentType, 'Explore'); // recovered from the parent's Task call
  assert.equal(side.title, 'Find all usages of formatPrice.');
  assert.deepEqual(side.requests.map((r) => label(r.added)), [[['user', 'task prompt', '']], [['search', 'Grep', 'formatPrice']]]);
  const named = await thread('2222', 'abc123');
  assert.equal(named.agentType, 'general-purpose');
  assert.equal(named.requests.length, 1);
});

test('subagent files are threads of their session, described by the meta file', async () => {
  const main = await thread('3333');
  assert.equal(main.isSubagent, false);
  assert.equal(main.agentType, null);
  const agent = await thread('3333', 'a1b2c3');
  assert.equal(agent.sessionId, '33333333-3333-4333-8333-333333333333');
  assert.equal(agent.isSubagent, true);
  assert.equal(agent.agentType, 'general-purpose');
  assert.equal(agent.title, 'Audit rate limiter');
  assert.equal(agent.project, '/home/dev/acme-api'); // not the worktree the agent ran in
  assert.deepEqual(label(agent.requests[0].added), [
    ['user', 'task prompt', ''],
    ['hook', 'SubagentStart', 'SubagentStart'],
  ]);
  const workflow = await thread('3333', 'w1');
  assert.equal(workflow.agentType, 'unknown'); // no meta file and no Agent call to learn it from
  assert.equal(workflow.title, 'Summarise the open pull requests.');
});

test('project comes from cwd, else from the folder name, and can be filtered', async () => {
  assert.equal((await thread('1111')).project, '/home/dev/acme-shop');
  assert.equal((await thread('6666')).project, '/home/dev/acme/docs'); // no cwd logged: lossy decode
  const { threads } = await parseClaude({ dir: join(FIX, 'projects'), project: 'ACME-API' });
  assert.deepEqual(threads.map((t) => t.threadId).sort(), ['a1b2c3', 'main', 'w1']);
  assert.ok(threads.every((t) => t.project === '/home/dev/acme-api'));
});

test('a resumed session that repeats earlier lines counts every API call once', async () => {
  const { threads, stats } = await parseClaude({ dir: join(FIX, 'resume', 'projects') });
  assert.equal(stats.files, 2);
  assert.equal(stats.requests, 3);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].sessionId, '55555555-5555-4555-8555-555555555555');
  assert.deepEqual(threads[0].requests.map((r) => r.turn), [0, 1, 2]);
});

test('a forked session keeps its inherited history as context without billing it twice', async () => {
  const S = '88888888-8888-4888-8888-888888888888';
  const line = (o) => JSON.stringify({ cwd: '/home/dev/acme-shop', ...o });
  const user = (ts, sessionId, content) => line({ type: 'user', timestamp: ts, sessionId, message: { role: 'user', content } });
  const reply = (ts, sessionId, id, content, [input, write, read, output]) =>
    line({ type: 'assistant', timestamp: ts, sessionId, message: { id, model: 'claude-opus-5-5', role: 'assistant', content, usage: { input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output } } });
  const shared = [
    user('2026-12-05T10:00:00.000Z', S, 'Fix the rounding in the cart'),
    reply('2026-12-05T10:00:04.000Z', S, 'msg_f1', [{ type: 'tool_use', id: 'toolu_f1', name: 'Read', input: { file_path: '/home/dev/acme-shop/src/cart/totals.ts' } }], [5, 10000, 0, 50]),
    user('2026-12-05T10:00:05.000Z', S, [{ type: 'tool_result', tool_use_id: 'toolu_f1', content: 'x'.repeat(35000) }]),
    reply('2026-12-05T10:00:09.000Z', S, 'msg_f2', [{ type: 'text', text: 'Found it.' }], [5, 10050, 10005, 20]),
  ];
  const branch = (sessionId, min, id) => [
    ...shared,
    user(`2026-12-05T10:0${min}:00.000Z`, sessionId, 'Go on'),
    reply(`2026-12-05T10:0${min}:05.000Z`, sessionId, id, [{ type: 'text', text: 'Done.' }], [5, 40, 20060, 10]),
  ];
  const root = await mkdtemp(join(tmpdir(), 'tokenflame-fork-'));
  try {
    const dir = join(root, 'projects', '-home-dev-acme-shop');
    await mkdir(dir, { recursive: true });
    const A = '99999999-9999-4999-8999-999999999991';
    const B = '99999999-9999-4999-8999-999999999992';
    await writeFile(join(dir, `${A}.jsonl`), branch(A, 5, 'msg_a3').join('\n') + '\n');
    await writeFile(join(dir, `${B}.jsonl`), branch(B, 2, 'msg_b3').join('\n') + '\n');
    const { threads, stats } = await parseClaude({ dir: join(root, 'projects') });
    assert.equal(stats.requests, 4); // msg_f1, msg_f2 once, plus one request per branch
    const a = analyze(threads, {});
    assert.equal(a.totals.requests, 4);
    const [ta, tb] = [A, B].map((s) => a.threads.find((t) => t.sessionId === s));
    assert.equal(tb.requests, 1);
    // The fork starts with the shared history in its context: same baseline, and the file read rides along.
    assert.ok(Math.abs(tb.baselineTokens - ta.baselineTokens) < 1, `fork baseline ${tb.baselineTokens} vs ${ta.baselineTokens}`);
    const fileCost = a.items.filter((it) => it.sessionId === tb.sessionId && it.cat === 'file').reduce((s, it) => s + it.cost, 0);
    assert.ok(fileCost > 0.4 * tb.cost, `file share ${fileCost} of ${tb.cost}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the default directory honours CLAUDE_CONFIG_DIR, including a comma separated list', async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = `${FIX}, ${join(FIX, 'resume')}`;
  try {
    const { threads } = await parseClaude();
    assert.equal(threads.length, 9);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test('the demo generator is deterministic and the parser finds what it reports', async () => {
  const demo = buildDemoClaude();
  assert.deepEqual(buildDemoClaude().files, demo.files);
  assert.ok(demo.bytes < 6_000_000, `demo is ${demo.bytes} bytes`);
  assert.ok(demo.requests >= 2500 && demo.requests <= 4000, `demo has ${demo.requests} requests`);
  assert.equal(demo.threads.filter((t) => t.isSubagent).length, 25);
  assert.equal(demo.idleGaps, 8);
  assert.equal(demo.compactions, 2);

  const root = await mkdtemp(join(tmpdir(), 'tokenflame-demo-'));
  try {
    writeDemoClaude(root);
    const { threads, stats, warnings } = await parseClaude({ dir: join(root, 'projects') });
    assert.deepEqual(warnings, []);
    assert.equal(stats.badLines, 0);
    assert.equal(stats.requests, demo.requests);
    const key = (t) => `${t.sessionId} ${t.threadId} ${t.isSubagent} ${t.agentType} ${t.project} ${t.requests.length ?? t.requests}`;
    assert.deepEqual(threads.map(key).sort(), demo.threads.map(key).sort());

    let compacted = 0;
    let coldStarts = 0;
    for (const t of threads) {
      const want = demo.threads.find((d) => d.sessionId === t.sessionId && d.threadId === t.threadId);
      assert.equal(Math.max(...t.requests.map(promptSize)), want.peak);
      t.requests.forEach((r, i) => {
        if (r.compacted) compacted++;
        if (!i) return;
        const prev = t.requests[i - 1];
        if (r.usage.cacheRead === 0) coldStarts++;
        else if (!r.compacted) assert.equal(r.usage.cacheRead, promptSize(prev)); // a cache hit reads the previous prompt
        // The prompt grows by the previous output plus exactly what was logged in between.
        const logged = r.added.reduce((s, item) => s + Math.ceil(item.chars / 3), 0);
        if (!r.compacted) assert.equal(promptSize(r) - promptSize(prev) - prev.usage.output, logged);
      });
    }
    assert.equal(compacted, 2);
    assert.equal(coldStarts, 8);
    assert.ok(threads.some((t) => t.requests.length >= 600 && Math.max(...t.requests.map(promptSize)) > 165_000));

    const later = await parseClaude({ dir: join(root, 'projects'), since: Date.now() + 60_000 });
    assert.equal(later.threads.length, 0);
    assert.equal(later.warnings.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- Review findings. Everything below is written to a scratch directory: synthetic lines only. ---

/** Write `files` ({ 'relative/path.jsonl': [record, ...] }) under a scratch root and hand the root to `run`. */
async function scratch(files, run) {
  const root = await mkdtemp(join(tmpdir(), 'tokenflame-claude-'));
  try {
    for (const [rel, lines] of Object.entries(files)) {
      const path = join(root, ...rel.split('/'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const at = (sec) => new Date(Date.UTC(2026, 10, 30, 9, 0, sec)).toISOString();
const ask = (sec, text, cwd = '/home/dev/acme-shop') => ({ type: 'user', timestamp: at(sec), cwd, message: { role: 'user', content: text } });
const reply = (sec, id, usage, cwd = '/home/dev/acme-shop') => ({
  type: 'assistant',
  timestamp: at(sec),
  cwd,
  message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], usage },
});
const use = (u = {}) => ({ input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 20, ...u });
const SHOP = 'projects/-home-dev-acme-shop';
const API = 'projects/-home-dev-acme-api';
// Permission bits mean nothing to root or on Windows, so an unreadable path cannot be staged there.
const cannotLock = process.platform === 'win32' || process.getuid?.() === 0;

test('a malformed record is counted and skipped, the other records and sessions survive', async () => {
  const files = {
    [`${SHOP}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl`]: [
      ask(1, 'Fix the cart total rounding bug'),
      // `files` must be a list, and a text block must hold text.
      { type: 'attachment', timestamp: at(2), attachment: { type: 'instructions', files: {} }, rendered: [{ content: 'Keep money in integer cents.' }] },
      { type: 'user', timestamp: at(3), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 42 }] } },
      reply(4, 'msg_m1', use()),
    ],
    [`${API}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl`]: [ask(5, 'Add a health endpoint', '/home/dev/acme-api'), reply(6, 'msg_m2', use(), '/home/dev/acme-api')],
  };
  await scratch(files, async (root) => {
    const { threads, stats, warnings } = await parseClaude({ dir: join(root, 'projects') });
    assert.deepEqual(threads.map((t) => t.project), ['/home/dev/acme-shop', '/home/dev/acme-api']);
    assert.equal(stats.badLines, 2);
    assert.deepEqual(warnings, ['Claude Code: 2 unreadable lines skipped']);
    assert.deepEqual(label(threads[0].requests[0].added), [['user', 'prompt', '']]);
    for (const t of threads) for (const r of t.requests) for (const item of r.added) assert.ok(Number.isFinite(item.chars), 'every item has a size');
  });
});

test('a file or a directory that cannot be read is one warning, the rest is parsed', { skip: cannotLock }, async () => {
  const files = {
    [`${SHOP}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl`]: [ask(1, 'Fix the cart total rounding bug'), reply(2, 'msg_u1', use())],
    [`${SHOP}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jsonl`]: [ask(3, 'Locked file'), reply(4, 'msg_u2', use())],
    [`${API}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl`]: [ask(5, 'Locked directory', '/home/dev/acme-api'), reply(6, 'msg_u3', use(), '/home/dev/acme-api')],
  };
  await scratch(files, async (root) => {
    const lockedFile = join(root, ...SHOP.split('/'), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc.jsonl');
    const lockedDir = join(root, ...API.split('/'));
    await chmod(lockedFile, 0o000);
    await chmod(lockedDir, 0o000);
    try {
      const { threads, warnings } = await parseClaude({ dir: join(root, 'projects') });
      assert.deepEqual(threads.map((t) => t.title), ['Fix the cart total rounding bug']);
      assert.deepEqual(warnings, [`Could not read ${lockedDir}: EACCES`, 'Claude Code: 1 transcript files could not be read']);
    } finally {
      await chmod(lockedDir, 0o755);
    }
  });
});

test('usage counters that are not finite non-negative numbers never enter arithmetic', async () => {
  const lines = [
    ask(1, 'Fix the cart total rounding bug'),
    reply(2, 'msg_n1', use({ input_tokens: '10', output_tokens: 1 })),
    reply(3, 'msg_n2', use({ cache_read_input_tokens: -5 })),
    reply(4, 'msg_n3', use({ cache_creation: { ephemeral_1h_input_tokens: '800' } })),
    reply(5, 'msg_n4', use()),
  ];
  // 1e999 is valid JSON and parses to Infinity.
  const big = JSON.stringify(reply(6, 'msg_n5', use())).replace('"output_tokens":20', '"output_tokens":1e999');
  await scratch({}, async (root) => {
    const path = join(root, ...SHOP.split('/'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n' + big + '\n');
    const { threads, stats, warnings } = await parseClaude({ dir: join(root, 'projects') });
    assert.equal(threads.length, 1);
    assert.deepEqual(threads[0].requests.map((r) => r.usage), [{ input: 5, cacheRead: 1000, cacheWrite5m: 0, cacheWrite1h: 0, output: 20, thinking: 0 }]);
    assert.equal(stats.badLines, 4);
    assert.deepEqual(warnings, ['Claude Code: 4 unreadable lines skipped']);
  });
});

test('a later usage block that states the 5m/1h split replaces the inferred one', async () => {
  const inferred = use({ cache_creation_input_tokens: 1000, output_tokens: 1 });
  const stated = use({ cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 800 }, output_tokens: 30 });
  const lines = [
    ask(1, 'Fix the cart total rounding bug'),
    reply(2, 'msg_s1', inferred),
    reply(2, 'msg_s1', stated),
    ask(3, 'And the other way round'),
    reply(4, 'msg_s2', stated),
    reply(4, 'msg_s2', inferred),
  ];
  await scratch({ [`${SHOP}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl`]: lines }, async (root) => {
    const { threads } = await parseClaude({ dir: join(root, 'projects') });
    const want = { input: 5, cacheRead: 1000, cacheWrite5m: 200, cacheWrite1h: 800, output: 30, thinking: 0 };
    assert.deepEqual(threads[0].requests.map((r) => r.usage), [want, want]);
  });
});

test('the project filter is applied before request ids are marked as seen', async () => {
  // The same two API calls logged under two project folders; the copy in acme-api reaches further.
  const shop = [ask(1, 'Fix the cart total rounding bug'), reply(2, 'msg_p1', use()), ask(3, 'Now add a test'), reply(4, 'msg_p2', use())];
  const api = [...shop, ask(5, 'Add a health endpoint', '/home/dev/acme-api'), reply(6, 'msg_p3', use(), '/home/dev/acme-api')];
  const files = { [`${SHOP}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl`]: shop, [`${API}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl`]: api };
  await scratch(files, async (root) => {
    const { threads, stats } = await parseClaude({ dir: join(root, 'projects'), project: 'acme-shop' });
    assert.deepEqual(threads.map((t) => [t.project, t.requests.length]), [['/home/dev/acme-shop', 2]]);
    assert.equal(stats.requests, 2);
    // Without a filter the copy that reaches furthest keeps every call, once.
    const all = await parseClaude({ dir: join(root, 'projects') });
    assert.deepEqual(all.threads.map((t) => t.requests.length), [3]);
  });
});

test('the subagent layout is detected below the scanned root, not anywhere in its path', async () => {
  // An archive kept in a folder that happens to be called "subagents".
  const session = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = `subagents/${SHOP}`;
  const files = {
    [`${dir}/${session}.jsonl`]: [ask(1, 'Fix the cart total rounding bug'), reply(2, 'msg_l1', use())],
    [`${dir}/${session}/subagents/agent-a1.jsonl`]: [ask(3, 'Find all usages of formatPrice.'), reply(4, 'msg_l2', use())],
    [`${dir}/${session}/subagents/workflows/run-1/journal.jsonl`]: [{ type: 'started', agentId: 'a1' }], // bookkeeping, not a transcript
  };
  await scratch(files, async (root) => {
    const { threads, stats } = await parseClaude({ dir: join(root, 'subagents', 'projects') });
    assert.deepEqual(threads.map((t) => [t.sessionId, t.threadId, t.project]), [[session, 'main', '/home/dev/acme-shop'], [session, 'a1', '/home/dev/acme-shop']]);
    assert.equal(stats.files, 2);
  });
});

test('malformed records between valid ones: every valid request is returned with its usage, every size is a number', async () => {
  // fixtures/claude/malformed: four ordinary API calls with odd records around and inside them. Text that is an
  // object or a list, content that is not a list, a tool call without input, a message that is a string, and
  // three values (a cwd, an agent id, the kind of a harness note) that cannot even be turned into a string.
  const { threads, stats, warnings } = await parseClaude({ dir: join(FIX, 'malformed', 'projects') });
  assert.deepEqual(threads.map((t) => [t.project, t.threadId, t.title]), [['/home/dev/acme-shop', 'main', 'Fix the cart total rounding bug']]);
  const { requests } = threads[0];
  assert.deepEqual(requests.map((r) => [r.usage.input, r.usage.cacheRead, r.usage.output]), [[5, 1000, 20], [6, 1100, 30], [7, 1200, 40], [8, 1300, 50]]);
  // A text that is not a string holds no characters.
  assert.deepEqual(requests.map((r) => r.outputs.map((o) => [o.kind, o.chars])), [
    [['thinking', 0], ['text', 0], ['text', 0], ['call', 2]],
    [],
    [['call', 4], ['text', 6]],
    [['text', 9]],
  ]);
  assert.deepEqual(requests.map((r) => r.added.map((i) => [i.cat, i.tool, i.chars])), [
    [['user', 'prompt', 31]],
    [['file', 'Read', 23]],
    [['user', 'prompt', 14]],
    [['shell', 'Bash', 0]],
  ]);
  for (const r of requests) for (const x of [...r.added, ...r.outputs.filter((o) => o.kind === 'call')]) assert.deepEqual([typeof x.tool, typeof x.target], ['string', 'string']);
  assert.equal(stats.badLines, 5);
  assert.deepEqual(warnings, ['Claude Code: 5 unreadable lines skipped']);
});
