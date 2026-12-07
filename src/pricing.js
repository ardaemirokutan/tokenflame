// API list prices in USD per million tokens. Retrieved 2026-12-07 from the vendors' own pages:
//
// Anthropic
//   https://platform.claude.com/docs/en/about-claude/pricing  (model pricing table, cache multipliers,
//   long context pricing). Cache writes are 1.25x (5 minute) and 2x (1 hour) of base input on every row
//   of that table. Cache reads are 0.1x, except 0.025x on Fable/Mythos 5.1 and 5.2 and 0.05x on
//   Opus 5.5 and Sonnet 5.5.
//   Claude 3.x models are retired and no longer on that page; their prices come from the launch posts:
//   https://www.anthropic.com/news/claude-3-family (Opus 3 $15/$75, Sonnet 3 $3/$15, Haiku 3 $0.25/$1.25)
//   https://www.anthropic.com/news/claude-3-5-sonnet ($3/$15)
//   https://www.anthropic.com/news/3-5-models-and-computer-use (Haiku 3.5 $0.80/$4)
//   https://www.anthropic.com/news/claude-3-7-sonnet ($3/$15)
//
// OpenAI
//   https://developers.openai.com/api/docs/pricing  (standard tier, text tokens, short and long context)
//   Shut-down models are no longer on that page; their prices come from their model pages,
//   https://developers.openai.com/api/docs/models/<id>  (gpt-5-codex, gpt-5.1-codex, gpt-5.1-codex-max,
//   gpt-5.1-codex-mini, gpt-5.2-codex, codex-mini-latest, o1, o3-mini, o4-mini).
//   OpenAI has no cache-write surcharge, so cacheWrite5m = cacheWrite1h = input.
//
// Google (Gemini 4, used by the Antigravity CLI)
//   https://ai.google.dev/gemini-api/docs/pricing -> https://aistudio.google.com/docs/pricing (paid tier, standard;
//   output includes thinking; caching is implicit only, so cacheWrite5m = cacheWrite1h = input). The page shows no
//   date; read 2026-12-07. Argon is deprecated and bills at Carbon's rates from 2026-12-15 (same $4/$20 as listed).
//
// Google (Gemini 2.5 / 3.x, used by the Gemini CLI)
//   same page, read 2026-12-07, Standard paid tier, text/image/video rates. Only models with a flat published price
//   are listed. Not listed (priced as an unknown model): gemini-2.5-pro, gemini-2.5-flash and gemini-3-pro-preview,
//   which the page no longer shows, and gemini-3.8-flash / gemini-3.6-flash, whose price changes on 2027-01-01.
//
// Not modelled: batch discounts, fast mode, data-residency multipliers, per-search fees.

/**
 * @typedef {Object} Price
 * @property {number} input
 * @property {number} output
 * @property {number} cacheRead
 * @property {number} cacheWrite5m
 * @property {number} cacheWrite1h
 * @property {{above:number, input:number, output:number, cacheRead:number, cacheWrite5m:number, cacheWrite1h:number}} [long]
 *   Prices for a request whose prompt is larger than `above` tokens (the whole request pays them).
 */

/** Anthropic row: cache writes and reads derive from the base input price. */
function a(input, output, readMult = 0.1) {
  return { input, output, cacheRead: input * readMult, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2 };
}

/** OpenAI row. `cached` undefined = the price list gives no cached-input discount. */
function o(input, cached, output, long) {
  const p = { input, output, cacheRead: cached ?? input, cacheWrite5m: input, cacheWrite1h: input };
  if (long) p.long = { above: 272_000, ...o(long[0], long[1], long[2]) };
  return p;
}

/** @type {Object<string, Price>} Keys are model id prefixes. */
export const PRICES = {
  // Anthropic, current price list
  'claude-fable-5-2': a(8, 40, 0.025),
  'claude-mythos-5-2': a(8, 40, 0.025),
  'claude-fable-5-1': a(10, 50, 0.025),
  'claude-mythos-5-1': a(10, 50, 0.025),
  'claude-fable-5': a(10, 50),
  'claude-mythos-5': a(10, 50),
  'claude-opus-5-5': a(4, 20, 0.05),
  'claude-opus-5': a(5, 25),
  'claude-opus-4-8': a(5, 25),
  'claude-opus-4-7': a(5, 25),
  'claude-opus-4-6': a(5, 25),
  'claude-opus-4-5': a(5, 25),
  'claude-opus-4-1': a(15, 75),
  'claude-opus-4-0': a(15, 75),
  'claude-opus-4': a(15, 75),
  'claude-sonnet-5-5': a(2, 10, 0.05),
  'claude-sonnet-5': a(2, 10),
  'claude-sonnet-4-6': a(3, 15),
  'claude-sonnet-4-5': a(3, 15),
  'claude-sonnet-4-0': a(3, 15),
  'claude-sonnet-4': a(3, 15),
  'claude-haiku-5-5': { ...a(0.1, 0.5), long: { above: 100_000, ...a(0.5, 2.5) } },
  'claude-haiku-4-5': a(1, 5),
  // Anthropic, retired 3.x models (launch prices)
  'claude-3-7-sonnet': a(3, 15),
  'claude-3-5-sonnet': a(3, 15),
  'claude-3-5-haiku': a(0.8, 4),
  'claude-3-opus': a(15, 75),
  'claude-3-sonnet': a(3, 15),
  'claude-3-haiku': a(0.25, 1.25),

  // OpenAI, current price list (long-context rates apply above 272K input tokens)
  'gpt-6.2-astra': o(8, 0.4, 40, [16, 0.8, 60]),
  'gpt-6.2-sol': o(2, 0.1, 10, [4, 0.2, 15]),
  'gpt-6.1-sol': o(2, 0.1, 10, [4, 0.2, 15]),
  'gpt-6.1-terra': o(1, 0.05, 5, [2, 0.1, 7.5]),
  'gpt-6-astra': o(10, 1, 50, [20, 2, 75]),
  'gpt-6-sol': o(2, 0.2, 10, [4, 0.4, 15]),
  'gpt-6-luna': o(0.1, 0.01, 0.5, [0.2, 0.02, 0.75]),
  'gpt-5.6-sol': o(5, 0.5, 30, [10, 1, 45]),
  'gpt-5.6-terra': o(2, 0.2, 12, [4, 0.4, 18]),
  'gpt-5.6-luna': o(0.2, 0.02, 1.2, [0.4, 0.04, 1.8]),
  'gpt-5.5-pro': o(30, undefined, 180, [60, undefined, 270]),
  'gpt-5.5': o(5, 0.5, 30, [10, 1, 45]),
  'gpt-5.4-pro': o(30, undefined, 180, [60, undefined, 270]),
  'gpt-5.4-mini': o(0.75, 0.075, 4.5),
  'gpt-5.4-nano': o(0.2, 0.02, 1.25),
  'gpt-5.4': o(2.5, 0.25, 15, [5, 0.5, 22.5]),
  'gpt-5.3-codex': o(1.75, 0.175, 14),
  'gpt-5.2-pro': o(21, undefined, 168),
  'gpt-5.2-codex': o(1.75, 0.175, 14),
  'gpt-5.2': o(1.75, 0.175, 14),
  'gpt-5.1-codex-mini': o(0.25, 0.025, 2),
  'gpt-5.1-codex-max': o(1.25, 0.125, 10),
  'gpt-5.1-codex': o(1.25, 0.125, 10),
  'gpt-5.1': o(1.25, 0.125, 10),
  'gpt-5-codex': o(1.25, 0.125, 10),
  'gpt-5-mini': o(0.25, 0.025, 2),
  'gpt-5-nano': o(0.05, 0.005, 0.4),
  'gpt-5-pro': o(15, undefined, 120),
  'gpt-5': o(1.25, 0.125, 10),
  'gpt-4.1-mini': o(0.4, 0.1, 1.6),
  'gpt-4.1': o(2, 0.5, 8),
  'gpt-4o-mini': o(0.15, 0.075, 0.6),
  'gpt-4o': o(2.5, 1.25, 10),
  'o3-pro': o(20, undefined, 80),
  'o3-mini': o(1.1, 0.55, 4.4),
  'o3': o(2, 0.5, 8),
  'o4-mini': o(1.1, 0.275, 4.4),
  'o1': o(15, 7.5, 60),
  'codex-mini-latest': o(1.5, 0.375, 6),

  // Google Gemini 4
  'gemini-4-neon': o(3, 0.15, 15),
  'gemini-4-hydrogen': o(1.5, 0.075, 7.5),
  'gemini-4-argon': o(4, 0.2, 20),
  'gemini-4-carbon': o(4, 0.2, 20),

  // Google Gemini 2.5 / 3.x (the Pro price rises for prompts above 200k tokens)
  'gemini-3.1-pro-preview-customtools': { ...o(2, 0.2, 12), long: { above: 200_000, ...o(4, 0.4, 18) } },
  'gemini-3.1-pro': { ...o(2, 0.2, 12), long: { above: 200_000, ...o(4, 0.4, 18) } },
  'gemini-3-flash': o(0.5, 0.05, 3),
  'gemini-3.5-flash-lite': o(0.3, 0.03, 2.5),
  'gemini-3.1-flash-lite': o(0.25, 0.025, 1.5),
  'gemini-2.5-flash-lite': o(0.1, 0.01, 0.4),
};

// First match wins. Size words come before 'codex' and 'gpt' so a small model is never priced as a flagship.
const FAMILIES = [
  [/fable/, 'claude-fable-5-2'],
  [/mythos/, 'claude-mythos-5-2'],
  [/opus/, 'claude-opus-5-5'],
  [/sonnet/, 'claude-sonnet-5-5'],
  [/haiku/, 'claude-haiku-5-5'],
  [/claude/, 'claude-sonnet-5-5'],
  [/astra/, 'gpt-6.2-astra'],
  [/sol\b/, 'gpt-6.2-sol'],
  [/terra/, 'gpt-6.1-terra'],
  [/luna/, 'gpt-6-luna'],
  [/nano/, 'gpt-5.4-nano'],
  [/mini/, 'gpt-5.4-mini'],
  [/(^|-)pro(-|$)/, 'gpt-5.5-pro'],
  [/codex/, 'gpt-5.3-codex'],
  [/^o\d/, 'o3'],
  [/gpt/, 'gpt-6.2-sol'],
];
const DEFAULT_MODEL = 'claude-sonnet-5-5';

// A table key prices an id only when nothing but decoration follows it, in any number and order:
//   -20250929  -2025-08-07  @20251101   date stamps
//   -latest  -preview                   release aliases
//   -low -medium -high -xhigh           reasoning-effort tags (Antigravity CLI logs them in the model id; same price)
//   -v1  :0                             provider version tags (Bedrock writes '-v1:0')
//   [1m]                                context-window tag (no other bracketed word counts)
// Anything else is another model: 'claude-opus-4-9' is not Opus 4, 'gpt-5.5-mini' is not gpt-5.5,
// 'gpt-5.4-codex-unlisted' is not gpt-5.4. Such an id is priced by its family and reported as unknown.
const DECORATION = /^(?:[-@]\d{8}|-\d{4}-\d\d-\d\d|-latest|-preview|-v\d+|:\d+|\[1m\]|-(?:low|medium|high|xhigh))*$/;

const resolved = new Map();

/** @returns {{key:string, known:boolean}} */
function resolve(model, table) {
  const cacheable = table === PRICES;
  const hit = cacheable && resolved.get(model);
  if (hit) return hit;
  const lower = String(model ?? '').toLowerCase();
  // Drop provider prefixes such as 'us.anthropic.' or 'openai/'.
  const id = /(claude|gpt|codex|\bo\d)[^\s/]*/.exec(lower)?.[0] ?? lower;
  let key = '';
  for (const k of Object.keys(table)) {
    if (k.length > key.length && id.startsWith(k) && DECORATION.test(id.slice(k.length))) key = k;
  }
  let out;
  if (key) out = { key, known: true };
  else {
    const fam = FAMILIES.find(([re, k]) => re.test(id) && table[k]);
    out = { key: fam ? fam[1] : table[DEFAULT_MODEL] ? DEFAULT_MODEL : Object.keys(table)[0], known: false };
  }
  if (cacheable) resolved.set(model, out);
  return out;
}

/**
 * Price of a model. Longest-prefix match on the id, then the model family, then a default.
 * `known` is false for the two fallbacks; `pricedAs` is the table key that was used.
 * @param {string} model
 * @param {number} [promptTokens] Prompt size of the request; selects long-context prices where a model has them.
 * @param {Object<string, Price>} [table]
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite5m:number, cacheWrite1h:number, known:boolean, pricedAs:string}}
 */
export function priceFor(model, promptTokens = 0, table = PRICES) {
  const { key, known } = resolve(model, table);
  const base = table[key];
  const p = base.long && promptTokens > base.long.above ? base.long : base;
  return {
    input: p.input,
    output: p.output,
    cacheRead: p.cacheRead,
    cacheWrite5m: p.cacheWrite5m,
    cacheWrite1h: p.cacheWrite1h,
    known,
    pricedAs: key,
  };
}
