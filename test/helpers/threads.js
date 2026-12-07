// Builders for synthetic Thread / Request / Item objects (docs/DATA-MODEL.md section 2).
// Everything here is made up: fictional project "acme-shop", user "dev".
import assert from 'node:assert/strict';

/** Round prices that keep hand arithmetic readable: USD per million tokens. */
export const TEST_PRICES = {
  'test-model': { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  'other-model': { input: 20, output: 100, cacheRead: 2, cacheWrite5m: 25, cacheWrite1h: 40 },
};

export const item = (cat, tool, target, chars, extra = {}) => ({ cat, tool, target, chars, ...extra });
export const part = (kind, chars, tool, target) => (kind === 'call' ? { kind, chars, tool, target } : { kind, chars });
export const usage = (u = {}) => ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, thinking: 0, ...u });

export function request(r = {}) {
  return { ts: 0, model: 'test-model', turn: 0, added: [], outputs: [], ...r, usage: usage(r.usage) };
}

export function thread(t = {}) {
  return {
    source: 'claude',
    project: '/home/dev/acme-shop',
    sessionId: 'session-1',
    threadId: 'main',
    isSubagent: false,
    agentType: null,
    title: 'Fix the checkout total',
    requests: [],
    ...t,
  };
}

/** Local noon on a day of November 2026, so day bucketing does not depend on the time zone. */
export const noon = (day) => new Date(2026, 10, day, 12, 0, 0).getTime();

/** Assert two numbers agree to a relative tolerance. */
export function near(actual, expected, message = '', rel = 1e-9) {
  const ok = Math.abs(actual - expected) <= rel * Math.max(Math.abs(actual), Math.abs(expected)) + 1e-15;
  assert.ok(ok, `${message} expected ${expected}, got ${actual}`);
}

/** Deterministic PRNG (mulberry32): returns a function giving floats in [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rand, max) => Math.floor(rand() * max);
const pick = (rand, list) => list[int(rand, list.length)];

const TOOLS = [
  ['file', 'Read', ['src/cart.js', 'src/checkout/total.js', 'package.json', 'dist/bundle.js']],
  ['shell', 'Bash', ['npm test', 'git status', 'git diff']],
  ['search', 'Grep', ['total', 'TODO']],
  ['web', 'WebFetch', ['https://example.com/docs/api']],
  ['mcp', 'tracker', ['get_issue']],
  ['hook', 'reminder', ['']],
  ['user', 'prompt', ['']],
];

/**
 * A random but self-consistent thread: every request's usage adds up to a prompt that really is
 * the previous prompt plus the previous response plus whatever was added (or a compaction, or a
 * shrink). Covers cache hits, misses, over-reads, model switches, exact token counts, duplicates,
 * sizeless items, missing output parts and unknown thinking counts.
 */
export function randomThread(rand, o = {}) {
  const source = o.source ?? (rand() < 0.25 ? 'codex' : 'claude');
  const models = o.models ?? (source === 'codex' ? ['gpt-6.2-sol', 'gpt-6.2-astra'] : ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'mystery-model-9']);
  let model = pick(rand, models);
  const oneHour = rand() < 0.5;
  const count = o.requests ?? 3 + int(rand, 70);
  let ts = o.start ?? noon(1 + int(rand, 20)) + int(rand, 3_600_000);
  let T = 0;
  let prevOut = 0;
  let turn = 0;
  const seen = [];
  const requests = [];

  const randomItem = () => {
    if (seen.length && rand() < 0.12) return { ...pick(rand, seen) };
    const [cat, tool, targets] = pick(rand, TOOLS);
    const chars = rand() < 0.05 ? 0 : 20 + int(rand, rand() < 0.2 ? 60_000 : 4_000);
    const it = item(cat, tool, pick(rand, targets), chars, { sig: `${chars}:${int(rand, 1e9).toString(36)}` });
    if (rand() < 0.1) it.tokens = 1 + int(rand, 3_000);
    seen.push(it);
    return it;
  };
  const trueTokens = (it) => it.tokens ?? Math.round(it.chars / (1 + rand() * 5));

  for (let i = 0; i < count; i++) {
    const added = [];
    let compacted;
    let nextT;
    if (i === 0) {
      added.push(item('user', 'prompt', '', 40 + int(rand, 2_000)));
      if (rand() < 0.6) added.push(item('memory', 'CLAUDE.md', '/home/dev/acme-shop/CLAUDE.md', 500 + int(rand, 20_000)));
      // Now and then the first prompt is smaller than its logged items suggest.
      nextT = rand() < 0.1 ? 100 + int(rand, 300) : 3_000 + int(rand, 30_000) + added.reduce((s, it) => s + Math.round(it.chars / 3.5), 0);
    } else if (T > 25_000 && rand() < 0.04) {
      nextT = Math.floor(T * (0.1 + rand() * 0.3));
      if (rand() < 0.5) compacted = true;
      if (rand() < 0.5) added.push(item('user', 'prompt', '', 40 + int(rand, 2_000)));
    } else if (rand() < 0.04) {
      nextT = Math.max(0, T + prevOut - 1 - int(rand, Math.min(Math.floor(T * 0.3) + 1, 5_000)));
      if (rand() < 0.5) added.push(randomItem());
    } else {
      const items = int(rand, 4);
      let tokens = rand() < 0.2 ? int(rand, 500) : 0;
      for (let k = 0; k < items; k++) {
        const it = randomItem();
        added.push(it);
        tokens += trueTokens(it);
      }
      nextT = T + prevOut + tokens;
    }

    if (i > 0 && rand() < 0.03) model = pick(rand, models);
    ts += rand() < 0.85 ? 2_000 + int(rand, 88_000) : rand() < 0.66 ? 301_000 + int(rand, 3_000_000) : 3_700_000 + int(rand, 16_000_000);
    if (i > 0 && rand() < 0.2) turn++;

    const roll = rand();
    const read = Math.min(nextT, roll < 0.85 ? Math.max(0, T - int(rand, 6)) : roll < 0.95 ? (rand() < 0.5 ? 0 : int(rand, T + 1)) : T + int(rand, prevOut + 1));
    const uncached = source === 'codex' ? nextT - read : Math.min(int(rand, 20), nextT - read);
    const write = nextT - read - uncached;
    const write1h = rand() < 0.05 ? Math.floor(write / 2) : oneHour ? write : 0;

    const output = rand() < 0.05 ? 0 : 1 + int(rand, 3_000);
    const outputs = [];
    if (rand() < 0.5) outputs.push(part('thinking', int(rand, 4_000)));
    if (rand() < 0.6) outputs.push(part('text', int(rand, 3_000)));
    if (rand() < 0.7) outputs.push(part('call', 20 + int(rand, 2_000), pick(rand, ['Read', 'Bash', 'Edit']), pick(rand, ['src/cart.js', 'npm test'])));

    const req = request({
      ts,
      model,
      turn,
      added,
      outputs,
      usage: { input: uncached, cacheRead: read, cacheWrite5m: write - write1h, cacheWrite1h: write1h, output, thinking: rand() < 0.4 ? int(rand, output + 1) : 0 },
    });
    if (i === 0 || turn !== requests[i - 1].turn) req.turnTitle = `Task ${turn + 1}: adjust the checkout`;
    if (compacted) req.compacted = true;
    if (source === 'codex' && rand() < 0.3) req.limit = { primaryPct: int(rand, 100), primaryWindowMin: 300, secondaryPct: int(rand, 100), secondaryWindowMin: 10_080 };
    requests.push(req);
    T = nextT;
    prevOut = output;
  }

  return thread({
    source,
    sessionId: o.sessionId ?? 'session-' + int(rand, 6),
    threadId: o.threadId ?? 'main',
    isSubagent: o.isSubagent ?? false,
    agentType: o.agentType ?? null,
    project: o.project ?? pick(rand, ['/home/dev/acme-shop', '/home/dev/acme-docs']),
    requests,
  });
}

/** A mixed set of main and subagent threads. */
export function randomThreads(seed, count = 12) {
  const rand = rng(seed);
  const threads = [];
  for (let k = 0; k < count; k++) {
    const sub = rand() < 0.4;
    threads.push(
      randomThread(rand, sub ? { isSubagent: true, threadId: 'agent-' + k, agentType: pick(rand, ['Explore', 'general-purpose', null]) } : { sessionId: 'session-' + k }),
    );
  }
  return threads;
}
