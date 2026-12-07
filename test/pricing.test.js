import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRICES, priceFor } from '../src/pricing.js';

const fields = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'];
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `expected ${b}, got ${a}`);

test('every table row is complete and sane', () => {
  for (const [id, p] of Object.entries(PRICES)) {
    for (const tier of [p, p.long].filter(Boolean)) {
      for (const f of fields) assert.ok(tier[f] > 0 && Number.isFinite(tier[f]), `${id}.${f}`);
      assert.ok(tier.cacheRead <= tier.input, `${id}: a cache read is never dearer than input`);
      assert.ok(tier.output >= tier.input, `${id}: output is never cheaper than input`);
    }
    if (p.long) assert.ok(p.long.above > 0 && p.long.input > p.input, `${id}: long-context tier costs more`);
  }
});

test('Anthropic cache writes are 1.25x (5 minutes) and 2x (1 hour) of input', () => {
  for (const [id, p] of Object.entries(PRICES)) {
    if (!id.startsWith('claude')) continue;
    for (const tier of [p, p.long].filter(Boolean)) {
      near(tier.cacheWrite5m, tier.input * 1.25);
      near(tier.cacheWrite1h, tier.input * 2);
    }
  }
});

test('OpenAI models have no cache-write surcharge', () => {
  for (const [id, p] of Object.entries(PRICES)) {
    if (id.startsWith('claude')) continue;
    assert.equal(p.cacheWrite5m, p.input, id);
    assert.equal(p.cacheWrite1h, p.input, id);
  }
});

test('published prices of the models in everyday use', () => {
  // [model, input, output, cacheRead, cacheWrite5m, cacheWrite1h] as printed on the price lists.
  const rows = [
    ['claude-fable-5-2', 8, 40, 0.2, 10, 16],
    ['claude-fable-5-1', 10, 50, 0.25, 12.5, 20],
    ['claude-fable-5', 10, 50, 1, 12.5, 20],
    ['claude-opus-5-5', 4, 20, 0.2, 5, 8],
    ['claude-opus-5', 5, 25, 0.5, 6.25, 10],
    ['claude-opus-4-8', 5, 25, 0.5, 6.25, 10],
    ['claude-opus-4-1', 15, 75, 1.5, 18.75, 30],
    ['claude-sonnet-5-5', 2, 10, 0.1, 2.5, 4],
    ['claude-sonnet-5', 2, 10, 0.2, 2.5, 4],
    ['claude-sonnet-4-6', 3, 15, 0.3, 3.75, 6],
    ['claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125, 0.2],
    ['claude-haiku-4-5', 1, 5, 0.1, 1.25, 2],
    ['claude-3-5-haiku-20241022', 0.8, 4, 0.08, 1, 1.6],
    ['gpt-6.2-astra', 8, 40, 0.4, 8, 8],
    ['gpt-6.2-sol', 2, 10, 0.1, 2, 2],
    ['gpt-6.1-terra', 1, 5, 0.05, 1, 1],
    ['gpt-5.3-codex', 1.75, 14, 0.175, 1.75, 1.75],
    ['gpt-5', 1.25, 10, 0.125, 1.25, 1.25],
    ['o3', 2, 8, 0.5, 2, 2],
  ];
  for (const [model, ...expected] of rows) {
    const p = priceFor(model);
    assert.equal(p.known, true, model);
    fields.forEach((f, i) => near(p[f], expected[i]));
  }
});

test('long-context prices apply above the published threshold only', () => {
  assert.equal(priceFor('claude-haiku-5-5', 100_000).input, 0.1);
  const long = priceFor('claude-haiku-5-5', 100_001);
  assert.deepEqual([long.input, long.output, long.cacheRead, long.cacheWrite5m, long.cacheWrite1h], [0.5, 2.5, 0.05, 0.625, 1]);
  assert.equal(priceFor('gpt-6.2-sol', 272_000).input, 2);
  const sol = priceFor('gpt-6.2-sol', 300_000);
  assert.deepEqual([sol.input, sol.cacheRead, sol.output, sol.cacheWrite5m], [4, 0.2, 15, 4]);
  assert.equal(priceFor('claude-opus-5-5', 900_000).input, 4, 'no long-context premium on Opus');
});

test('longest prefix wins and ignores date stamps, context tags and provider prefixes', () => {
  const cases = {
    'claude-opus-4-1-20250805': 'claude-opus-4-1',
    'claude-opus-4-20250514': 'claude-opus-4',
    'claude-opus-4-5-20251101': 'claude-opus-4-5',
    'claude-opus-5-5[1m]': 'claude-opus-5-5',
    'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
    'claude-3-7-sonnet-20250219': 'claude-3-7-sonnet',
    'claude-3-5-sonnet-latest': 'claude-3-5-sonnet',
    'us.anthropic.claude-sonnet-4-5-20250929-v1:0': 'claude-sonnet-4-5',
    'claude-opus-4-5@20251101': 'claude-opus-4-5',
    'gpt-5.1-codex-mini': 'gpt-5.1-codex-mini',
    'gpt-5.1-codex-max': 'gpt-5.1-codex-max',
    'gpt-5.2-codex': 'gpt-5.2-codex',
    'gpt-5-codex': 'gpt-5-codex',
    'gpt-5-2025-08-07': 'gpt-5',
    'openai/gpt-6.2-sol': 'gpt-6.2-sol',
    'o1-preview': 'o1',
    'CLAUDE-OPUS-5-5': 'claude-opus-5-5',
  };
  for (const [model, key] of Object.entries(cases)) {
    const p = priceFor(model);
    assert.equal(p.pricedAs, key, model);
    assert.equal(p.known, true, model);
    assert.equal(p.input, PRICES[key].input, model);
  }
});

test('unknown ids fall back to their family, then to a default, and say so', () => {
  const cases = {
    'claude-opus-9': 'claude-opus-5-5',
    'claude-opus-4-9': 'claude-opus-5-5', // a version not on the list is not priced as Opus 4 ($15)
    'claude-sonnet-6-20270101': 'claude-sonnet-5-5',
    sonnet: 'claude-sonnet-5-5',
    haiku: 'claude-haiku-5-5',
    'claude-fable-6': 'claude-fable-5-2',
    'claude-mythos-preview': 'claude-mythos-5-2',
    'claude-next': 'claude-sonnet-5-5',
    'gpt-7-astra': 'gpt-6.2-astra',
    'gpt-6.3-sol': 'gpt-6.2-sol',
    'gpt-5.5-mini': 'gpt-5.4-mini', // a small model is never priced as its flagship
    'gpt-5.9-nano': 'gpt-5.4-nano',
    'gpt-9-codex-x': 'gpt-5.3-codex',
    'o5': 'o3',
    'gpt-7': 'gpt-6.2-sol',
    'totally-unknown': 'claude-sonnet-5-5',
    '': 'claude-sonnet-5-5',
  };
  for (const [model, key] of Object.entries(cases)) {
    const p = priceFor(model);
    assert.equal(p.pricedAs, key, model);
    assert.equal(p.known, false, model);
    assert.equal(p.input, PRICES[key].input, model);
  }
  assert.equal(priceFor(undefined).known, false);
});

test('a table key followed by an unrecognised suffix is a different model: priced by family, reported unknown', () => {
  const cases = {
    'gpt-5.4-codex-unlisted': 'gpt-5.3-codex', // not gpt-5.4 with decoration
    'gpt-5.4-unlisted': 'gpt-6.2-sol',
    'claude-opus-5-5-turbo': 'claude-opus-5-5',
    'claude-haiku-4-5-20251001-custom': 'claude-haiku-5-5',
    'claude-sonnet-4-5-202509': 'claude-sonnet-5-5', // not a whole date stamp
    'o3-deep-research': 'o3',
  };
  for (const [model, key] of Object.entries(cases)) {
    const p = priceFor(model);
    assert.equal(p.known, false, model);
    assert.equal(p.pricedAs, key, model);
  }
});

test('date stamps, release aliases, version tags and context tags after a table key stay known', () => {
  const cases = {
    'claude-sonnet-4-5-20250929': 'claude-sonnet-4-5',
    'claude-sonnet-4-5-latest': 'claude-sonnet-4-5',
    'claude-sonnet-4-5[1m]': 'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929[1m]': 'claude-sonnet-4-5',
    'claude-sonnet-4-5@20250929': 'claude-sonnet-4-5',
    'anthropic.claude-sonnet-4-5-20250929-v1:0': 'claude-sonnet-4-5',
    'gpt-4o-2024-08-06': 'gpt-4o',
    'o1-preview-2024-09-12': 'o1',
  };
  for (const [model, key] of Object.entries(cases)) {
    const p = priceFor(model);
    assert.equal(p.known, true, model);
    assert.equal(p.pricedAs, key, model);
  }
});

test('a custom table can replace the built-in one', () => {
  const table = { 'test-model': { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 } };
  assert.deepEqual(priceFor('test-model-20260101', 0, table), { ...table['test-model'], known: true, pricedAs: 'test-model' });
  assert.deepEqual(priceFor('something-else', 0, table), { ...table['test-model'], known: false, pricedAs: 'test-model' });
});

test('only a documented context tag in brackets is decoration: any other bracketed word is another model', () => {
  const cases = {
    'gpt-5.4[private]': 'gpt-6.2-sol',
    'claude-opus-5-5[beta]': 'claude-opus-5-5',
    'claude-sonnet-4-5[1m][internal]': 'claude-sonnet-5-5',
  };
  for (const [model, key] of Object.entries(cases)) {
    const p = priceFor(model);
    assert.equal(p.known, false, model);
    assert.equal(p.pricedAs, key, model);
  }
  assert.equal(priceFor('claude-opus-5-5[1M]').known, true, 'the tag is matched whatever its case');
});

test('an effort tag after a Gemini model id keeps its published price', () => {
  for (const id of ['gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-argon-xhigh']) {
    const p = priceFor(id);
    assert.equal(p.known, true, id);
    assert.ok(p.pricedAs.startsWith('gemini-4-'), id);
  }
  assert.equal(priceFor('gemini-4-neon-private').known, false);
});

test('Gemini 2.5 / 3.x models carry their published prices; unlisted ones are unknown', () => {
  const p = priceFor('gemini-3.1-pro-preview', 100_000);
  assert.deepEqual([p.known, p.input, p.output, p.cacheRead], [true, 2, 12, 0.2]);
  assert.equal(priceFor('gemini-3.1-pro-preview', 250_000).input, 4, 'prompts above 200k pay the long rate');
  assert.equal(priceFor('gemini-3-flash-preview').input, 0.5);
  assert.equal(priceFor('gemini-3.1-pro-preview-customtools').known, true);
  assert.equal(priceFor('gemini-2.5-pro').known, false);
});
