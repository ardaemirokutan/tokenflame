import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

test('rate limits are captured; a repeated token_count adds no request and leaves the earlier snapshot alone', () => {
  assert.deepEqual(main.requests[0].limit, { primaryPct: 11, primaryWindowMin: 300, secondaryPct: 40, secondaryWindowMin: 10080 });
  // The repeat (13%) was logged three seconds after this request: it is not this request's reading.
  assert.deepEqual(main.requests[1].limit, { primaryPct: 12, primaryWindowMin: 300, secondaryPct: 40, secondaryWindowMin: 10080 });
  assert.deepEqual(main.requests.map((r) => r.limit.primaryPct), [11, 12, 13, 14, 14, 15, 16]);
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

// --- Review findings. Rollouts below are written to a scratch directory: synthetic lines only. ---

/** Write `files` ({ name: [record, ...] }) as rollouts under a scratch sessions folder and parse it. */
async function rollouts(files, run = (dir) => parseCodex({ dir })) {
  const root = await mkdtemp(join(tmpdir(), 'tokenflame-codex-'));
  const dir = join(root, 'sessions');
  try {
    for (const [name, lines] of Object.entries(files)) {
      const path = join(dir, ...name.split('/')) + '.jsonl';
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    }
    return await run(dir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const SHOP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const at = (sec) => new Date(Date.UTC(2026, 11, 2, 9, 0, sec)).toISOString();
const rec = (sec, type, payload) => ({ timestamp: at(sec), type, payload });
const meta = (sec, id = SHOP) => rec(sec, 'session_meta', { session_id: id, id, cwd: '/home/dev/acme-shop', model: 'gpt-6.2-codex' });
const user = (sec, ...texts) =>
  rec(sec, 'response_item', {
    type: 'message',
    role: 'user',
    content: texts.map((text) => ({ type: 'input_text', text })),
    internal_chat_message_metadata_passthrough: { content_item_kinds: texts.map(() => 'user.text') },
  });
const say = (sec, text) => rec(sec, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (sec, id, cmd) => rec(sec, 'response_item', { type: 'function_call', name: 'shell', call_id: id, arguments: JSON.stringify({ command: cmd }) });
const result = (sec, id, text) => rec(sec, 'response_item', { type: 'function_call_output', call_id: id, output: text });
const raw = (input, cached = 0, output = 10) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const usage = (sec, id, input, cached, output) => rec(sec, 'token_usage_record', { response_id: id, usage: raw(input, cached, output) });
const limits = (sec, pct, total) =>
  rec(sec, 'event_msg', { type: 'token_count', info: total ? { total_token_usage: total } : null, rate_limits: { primary: { used_percent: pct, window_minutes: 300 } } });
const cannotLock = process.platform === 'win32' || process.getuid?.() === 0;

test('a response repeated in a second rollout of the same session is billed once', async () => {
  const first = [meta(0), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'resp_a', 5000, 0, 10)];
  const resumed = [...first, user(4, 'Now add a test'), say(5, 'Added.'), usage(6, 'resp_b', 5200, 4992, 12)];
  // Another session may reuse an id (synthetic data does): it is a different response.
  const other = [meta(0, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), user(1, 'Add a health endpoint'), say(2, 'Added.'), usage(3, 'resp_a', 4000, 0, 8)];
  const { threads, stats } = await rollouts({ '2026/12/02/rollout-1': first, '2026/12/02/rollout-2': resumed, '2026/12/02/rollout-3': other });
  assert.deepEqual(threads.map((t) => [t.title, t.requests.length]), [['Fix the cart total rounding bug', 2], ['Add a health endpoint', 1]]);
  assert.equal(stats.requests, 3);
  assert.equal(threads.reduce((a, t) => a + t.requests.reduce((b, r) => b + promptSize(r.usage), 0), 0), 5000 + 5200 + 4000);
});

test('cached tokens beyond the input do not inflate the prompt, and the record is reported', async () => {
  const { threads, warnings } = await rollouts({ 'rollout-1': [meta(0), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'resp_a', 10, 15, 4)] });
  assert.deepEqual(threads[0].requests[0].usage, { input: 0, cacheRead: 10, cacheWrite5m: 0, cacheWrite1h: 0, output: 4, thinking: 0 });
  assert.deepEqual(warnings, ['codex: 1 usage records with more cached than input tokens were capped']);
});

test('an all-zero usage record is not a request and keeps what was pending', async () => {
  const empty = [meta(0), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'resp_a', 0, 0, 0)];
  const none = await rollouts({ 'rollout-1': empty });
  assert.deepEqual(none.threads, []);
  assert.deepEqual(none.warnings.slice(0, 1), ['codex: 1 of 1 session files have no token usage and were skipped']);

  const then = [meta(0), rec(1, 'compacted', { message: 'Summary.' }), user(2, 'Fix the cart total rounding bug'), usage(3, 'resp_a', 0, 0, 0), say(4, 'Looking.'), usage(5, 'resp_b', 5000, 0, 10)];
  const { threads } = await rollouts({ 'rollout-1': then });
  assert.equal(threads[0].requests.length, 1);
  const [r] = threads[0].requests;
  assert.deepEqual([r.added.map(label), r.turn, r.turnTitle, r.compacted, r.usage.input], [['user|prompt|'], 0, 'Fix the cart total rounding bug', true, 5000]);
});

test('a user message is one turn, however many text parts it has', async () => {
  const lines = [meta(0), user(1, 'Fix the cart total', 'and round to cents'), say(2, 'Looking.'), usage(3, 'resp_a', 5000, 0, 10), user(4, 'Now add a test'), say(5, 'Added.'), usage(6, 'resp_b', 5200, 4992, 12)];
  const { threads } = await rollouts({ 'rollout-1': lines });
  assert.equal(threads[0].title, 'Fix the cart total');
  assert.deepEqual(threads[0].requests.map((r) => [r.turn, r.turnTitle]), [[0, 'Fix the cart total'], [1, 'Now add a test']]);
  assert.deepEqual(threads[0].requests[0].added.map(label), ['user|prompt|', 'user|prompt|']);
});

test('what was logged before a compaction marker is not new context, a prompt still starts its turn', async () => {
  const lines = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    call(2, 'call_1', 'ls'),
    usage(3, 'resp_a', 5000, 0, 10),
    result(4, 'call_1', 'cart.js'), // summarised away with the rest
    rec(5, 'compacted', { message: 'Summary.' }),
    user(6, 'Carry on'),
    call(7, 'call_2', 'cat cart.js'),
    usage(8, 'resp_b', 900, 0, 10),
    result(9, 'call_2', 'function roundTotal() {}'),
    limits(10, 20, raw(5900, 0, 20)), // closes the response, as newer layouts do
    user(11, 'One more thing'), // typed before the automatic compaction that precedes its response
    rec(12, 'event_msg', { type: 'context_compacted' }),
    say(13, 'Done.'),
    usage(14, 'resp_c', 700, 0, 5),
  ];
  const { threads } = await rollouts({ 'rollout-1': lines });
  assert.deepEqual(threads[0].requests.map((r) => [r.added.map(label), r.turn, r.turnTitle, r.compacted === true]), [
    [['user|prompt|'], 0, 'Fix the cart total rounding bug', false],
    [['user|prompt|'], 1, 'Carry on', true],
    [['user|prompt|'], 2, 'One more thing', true],
  ]);
});

test('a tool result logged between two calls of one response does not split it', async () => {
  const lines = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    call(2, 'call_1', 'ls'),
    result(3, 'call_1', 'cart.js'),
    call(4, 'call_2', 'cat cart.js'),
    usage(5, 'resp_a', 5000, 0, 10),
    result(6, 'call_2', 'function roundTotal() {}'),
    say(7, 'Done.'),
    usage(8, 'resp_b', 5100, 4992, 5),
  ];
  const { threads, warnings } = await rollouts({ 'rollout-1': lines });
  assert.deepEqual(warnings, []);
  assert.deepEqual(threads[0].requests.map((r) => [r.added.map(label), r.outputs.map((o) => o.target ?? o.kind)]), [
    [['user|prompt|'], ['ls', 'cat cart.js']],
    [['shell|shell|ls', 'shell|shell|cat cart.js'], ['text']],
  ]);
});

test('apply_patch targets keep Windows paths, however the patch is quoted', async () => {
  const patch = (path) => `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch`;
  const custom = (sec, name, input) => rec(sec, 'response_item', { type: 'custom_tool_call', name, call_id: `call_${sec}`, input });
  const lines = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    custom(2, 'apply_patch', patch('C:\\work\\new\\cart.js')), // the patch itself
    rec(3, 'response_item', { type: 'function_call', name: 'apply_patch', call_id: 'call_3', arguments: JSON.stringify({ input: patch('C:\\work\\new\\totals.js') }) }),
    custom(4, 'exec', 'text(await tools.apply_patch(`' + patch('C:\\\\work\\\\new\\\\tax.js') + '`))'), // a script writes a backslash twice
    custom(5, 'exec', 'text(await tools.apply_patch("*** Begin Patch\\n*** Delete File: C:\\\\work\\\\new\\\\old.js\\n*** End Patch"))'),
    custom(6, 'apply_patch', patch('src/cart.js')),
    usage(7, 'resp_a', 5000, 0, 10),
  ];
  const { threads } = await rollouts({ 'rollout-1': lines });
  assert.deepEqual(threads[0].requests[0].outputs.map((o) => o.target), ['C:\\work\\new\\cart.js', 'C:\\work\\new\\totals.js', 'C:\\work\\new\\tax.js', 'C:\\work\\new\\old.js', 'src/cart.js']);
});

test('a standalone rate-limit update is not stamped with an earlier request', async () => {
  const total = raw(5000, 0, 10);
  const lines = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    say(2, 'Looking.'),
    usage(3, 'resp_a', 5000, 0, 10),
    limits(4, 20, total),
    limits(3600, 55, total), // an hour later, nothing new was billed
    user(3601, 'Now add a test'),
    say(3602, 'Added.'),
    usage(3603, 'resp_b', 5200, 4992, 12),
    limits(7200, 70, { ...total, input_tokens: 10200, output_tokens: 22, total_tokens: 10222 }), // closes resp_b with its own snapshot
    limits(9000, 90, { ...total, input_tokens: 10200, output_tokens: 22, total_tokens: 10222 }), // no later request: nowhere to put it
  ];
  const { threads } = await rollouts({ 'rollout-1': lines });
  assert.deepEqual(threads[0].requests.map((r) => [r.ts, r.limit.primaryPct]), [[Date.parse(at(3)), 20], [Date.parse(at(3603)), 70]]);

  // The update waits for the next request and is used when that one logs no snapshot of its own.
  const { threads: bare } = await rollouts({ 'rollout-1': lines.slice(0, 9) });
  assert.deepEqual(bare[0].requests.map((r) => r.limit.primaryPct), [20, 55]);
});

test('a session folder that cannot be read is reported', { skip: cannotLock }, async () => {
  const good = [meta(0), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'resp_a', 5000, 0, 10)];
  await rollouts({ '2026/12/02/rollout-1': good, '2026/12/03/rollout-2': good }, async (dir) => {
    const locked = join(dir, '2026', '12', '03');
    await chmod(locked, 0o000);
    try {
      const { threads, warnings } = await parseCodex({ dir });
      assert.equal(threads.length, 1);
      assert.deepEqual(warnings, [`Could not read ${locked}: EACCES`]);
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test('malformed records between valid ones: every valid request is returned with its usage, every size is a number', async () => {
  // fixtures/codex/malformed: two ordinary responses with odd records around and inside them. Text and
  // encrypted reasoning that are not strings, a call without arguments, usage that is a string, a cut-off
  // last line, and session ids and three type fields that cannot even be turned into a string.
  const { threads, stats, warnings } = await parseCodex({ dir: join(FIX, 'malformed', 'sessions') });
  // The ids in session_meta are unusable: the one in the file name stands in.
  assert.deepEqual(threads.map((t) => [t.project, t.title, t.sessionId, t.threadId]), [['/home/dev/acme-api', 'Add a health endpoint', '88888888-8888-4888-8888-888888888888', 'main']]);
  const { requests } = threads[0];
  assert.deepEqual(requests.map((r) => r.usage), [
    { input: 5000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 10, thinking: 0 },
    { input: 208, cacheRead: 4992, cacheWrite5m: 0, cacheWrite1h: 0, output: 12, thinking: 0 },
  ]);
  // A text that is not a string holds no characters.
  assert.deepEqual(requests.map((r) => r.outputs.map((o) => [o.kind, o.chars])), [[['thinking', 0], ['thinking', 0], ['text', 8], ['call', 0]], [['text', 6]]]);
  assert.deepEqual(requests.map((r) => r.added.map((i) => [label(i), i.chars])), [[['user|prompt|', 21]], [['shell|shell|', 2], ['user|prompt|', 14]]]);
  assert.equal(stats.badLines, 4);
  assert.deepEqual(warnings, ['codex: 4 unreadable lines were skipped']);
});

test('session and response ids that differ only in where the space is are different responses', async () => {
  const one = [meta(0, 's one'), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'two', 5000, 0, 10)];
  const two = [meta(0, 's'), user(1, 'Add a health endpoint'), say(2, 'Added.'), usage(3, 'one two', 4000, 0, 8)];
  const { threads, stats } = await rollouts({ 'rollout-1': one, 'rollout-2': two });
  assert.deepEqual(threads.map((t) => [t.sessionId, t.requests.length]), [['s one', 1], ['s', 1]]);
  assert.equal(stats.requests, 2);
});

test('an all-zero usage record does not reserve its response id: the real record for that id is billed', async () => {
  const billed = async (lines) => {
    const { threads, warnings } = await rollouts({ 'rollout-1': lines });
    assert.equal(threads.length, 1);
    return [threads[0].requests.map((r) => [r.usage.input, r.outputs.map((o) => o.kind), r.added.map(label)]), warnings];
  };
  const want = [[[5000, ['text'], ['user|prompt|']]], []];
  // The real record follows the empty one directly: it replaces it, the response keeps its output.
  assert.deepEqual(await billed([meta(0), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'resp_a', 0, 0, 0), usage(4, 'resp_a', 5000, 0, 10)]), want);
  // The empty record comes first, the output and the real record later.
  assert.deepEqual(await billed([meta(0), user(1, 'Fix the cart total rounding bug'), usage(2, 'resp_a', 0, 0, 0), say(3, 'Looking.'), usage(4, 'resp_a', 5000, 0, 10)]), want);
});

test('a JSON-wrapped apply_patch keeps a Windows path that contains an apostrophe', async () => {
  const patch = "*** Begin Patch\n*** Update File: C:\\work\\O'Brien.js\n@@\n-old\n+new\n*** End Patch";
  const lines = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    rec(2, 'response_item', { type: 'function_call', name: 'apply_patch', call_id: 'call_2', arguments: JSON.stringify({ input: patch }) }),
    usage(3, 'resp_a', 5000, 0, 10),
  ];
  const { threads } = await rollouts({ 'rollout-1': lines });
  assert.deepEqual(threads[0].requests[0].outputs.map((o) => o.target), ["C:\\work\\O'Brien.js"]);
});

test('two rollouts of a resumed session that end at the same time are one thread: the longer history keeps the shared requests', async () => {
  const first = [meta(0), user(1, 'Fix the cart total rounding bug'), say(2, 'Looking.'), usage(3, 'resp_a', 5000, 0, 10)];
  // The resumed copy carries on within the same second, so both files end on the same timestamp.
  const resumed = [...first, user(3, 'Now add a test'), say(3, 'Added.'), usage(3, 'resp_b', 5200, 4992, 12)];
  const { threads, stats } = await rollouts({ '2026/12/02/rollout-1': first, '2026/12/02/rollout-2': resumed });
  assert.deepEqual(threads.map((t) => [t.title, t.requests.length]), [['Fix the cart total rounding bug', 2]]);
  assert.equal(stats.requests, 2);
});

test('a compaction marker ends a response that is still open before new output is accepted', async () => {
  // An interrupted response (a call and its result, no usage record), the marker, then the next response.
  const interrupted = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    call(2, 'call_1', 'ls'),
    result(3, 'call_1', 'cart.js'),
    rec(4, 'compacted', { message: 'Summary.' }),
    say(5, 'Carrying on.'),
    usage(6, 'resp_b', 900, 0, 10),
  ];
  const a = await rollouts({ 'rollout-1': interrupted });
  assert.deepEqual(a.threads[0].requests.map((r) => [r.added.map(label), r.outputs.map((o) => o.kind), r.compacted === true]), [[['user|prompt|'], ['text'], true]]);
  assert.deepEqual(a.warnings, ['codex: 1 responses without a usage record were skipped']);

  // An all-zero usage record between the tool result and the marker: the result is inside the summary all the same.
  const zero = [
    meta(0),
    user(1, 'Fix the cart total rounding bug'),
    call(2, 'call_1', 'ls'),
    usage(3, 'resp_a', 5000, 0, 10),
    result(4, 'call_1', 'cart.js'),
    usage(5, 'resp_z', 0, 0, 0),
    rec(6, 'compacted', { message: 'Summary.' }),
    say(7, 'Done.'),
    usage(8, 'resp_b', 900, 0, 10),
  ];
  const b = await rollouts({ 'rollout-1': zero });
  assert.deepEqual(b.threads[0].requests.map((r) => [r.added.map(label), r.compacted === true]), [[['user|prompt|'], false], [[], true]]);
});
