// Attribution engine: Thread[] -> Analysis. Method and shapes are in docs/DATA-MODEL.md, sections 4 and 5.
import { PRICES, priceFor } from './pricing.js';

/** Category ids and labels in display order (docs/DATA-MODEL.md section 3). */
export const CATS = [
  ['baseline', 'System prompt & tool definitions'],
  ['memory', 'Instructions & memory'],
  ['user', 'Your prompts'],
  ['file', 'File reads & edits'],
  ['shell', 'Shell output'],
  ['search', 'Search results'],
  ['web', 'Web'],
  ['mcp', 'MCP tools'],
  ['subagent', 'Subagent reports'],
  ['skill', 'Skills & commands'],
  ['hook', 'Hooks & reminders'],
  ['image', 'Images'],
  ['other', 'Other tools'],
  ['compact', 'Compaction summaries'],
  ['unlogged', 'Unlogged context'],
  ['thinking', 'Model thinking'],
  ['text', 'Model replies'],
  ['call', 'Tool calls written by the model'],
];

const CAT_ID = CATS.map((c) => c[0]);
// No prototype: an item whose category is 'constructor' or '__proto__' must not find an inherited property.
const CAT_INDEX = Object.assign(Object.create(null), Object.fromEntries(CAT_ID.map((id, i) => [id, i])));
const NCAT = CATS.length;
const C_BASELINE = CAT_INDEX.baseline;
const C_MEMORY = CAT_INDEX.memory;
const C_OTHER = CAT_INDEX.other;
const C_COMPACT = CAT_INDEX.compact;
const C_UNLOGGED = CAT_INDEX.unlogged;
const C_THINKING = CAT_INDEX.thinking;
const C_TEXT = CAT_INDEX.text;
const C_CALL = CAT_INDEX.call;

const HEAVY_MIN_TOKENS = 2000;
// Repeats of small content (a 20-token "file updated" confirmation) are noise, not a finding:
// a duplicate group is reported only when at least one copy is this large.
const DUPE_MIN_TOKENS = 500;
const HEAVY_KEEP = 200;
// Oversized tool results: one entry above OVERSIZED_TOKENS that could have been trimmed to TRIM_TO.
const OVERSIZED_TOKENS = 10_000;
const TRIM_TO = 2_000;
const IS_RESULT = CAT_ID.map((id) => ['file', 'shell', 'search', 'web', 'mcp', 'subagent', 'other'].includes(id));
const MAX_TOKENS_PER_CHAR = 1 / 1.2;
const DEFAULT_CPT = 3.5;
const MIN_RATIOS_FOR_OWN_CPT = 5;

const kinds = () => ({ fresh: 0, carry: 0, rebuild: 0, output: 0 });
const promptOf = (u) => (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite5m || 0) + (u.cacheWrite1h || 0);
const isCompaction = (req, T, prevT) => req.compacted === true || (T < 0.6 * prevT && prevT > 20000);
const pad2 = (n) => (n < 10 ? '0' + n : '' + n);

function localDay(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function median(values) {
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function addKinds(into, fresh, carry, rebuild, output) {
  into.fresh += fresh;
  into.carry += carry;
  into.rebuild += rebuild;
  into.output += output;
}

/**
 * Attribute every counted request's tokens and cost to the entries sitting in the context.
 *
 * Beyond docs/DATA-MODEL.md section 5 the result carries a few additive fields:
 * - TurnStat.kindsByCat / tokensByCat: the session tree needs kinds and tokens per category.
 * - ThreadStat.byModel: rows { model, cat, n, tokens, cost, costByKind } for the model tree. Cost goes
 *   to the model that served the request; ItemAgg.model only names the model that first added an item.
 * - RebuildEvent.written: the part of `tokens` billed at the cache-write price. 0 means the request
 *   logged no cache write: everything rebuilt was billed as uncached input.
 * - One window rule for sizes: an entry's tokens count (ItemAgg.tokens, tokensByCat, byModel) when
 *   the entry is charged inside the window, on the turn and model of the first request that charges it.
 * - DupeGroup.staleCost / rebuildCost: the parts of wastedCost that other insights also see.
 *   DupeGroup.tokens is the summed size of all copies, DupeGroup.maxTokens the largest copy.
 *   Groups whose largest copy is under 500 tokens are not reported.
 * - staleCost (ItemAgg, DupeGroup) and oversized.staleSavings count only context a /clear or
 *   /compact removes: baseline and memory entries are always 0, they are loaded again right after.
 * - Analysis.staleAfter: the threshold that was used.
 * - Analysis.oversized: exact totals over every tool result above 10000 tokens that is not a
 *   duplicate copy, with the saving had it been trimmed to 2000 tokens. `heavy` cannot serve for
 *   this: its 200 places go to whatever is most expensive, which is mostly not tool results.
 *
 * @param {object[]} threads  Thread[] as produced by the parsers.
 * @param {object} [opts]
 * @param {object|function} [opts.prices]  Price table like PRICES, or a function (model, promptTokens) -> price.
 * @param {number} [opts.cpt]         Chars per token for unmeasured items (default 3.5).
 * @param {number} [opts.since]       Count only requests with ts >= since (epoch ms).
 * @param {number} [opts.until]       Count only requests with ts <= until.
 *   Requests marked `inherited` are never counted; like requests outside the window they only update the context.
 * @param {number} [opts.staleAfter]  Requests after which carry counts as stale (default 100).
 * @param {function} [opts.onRequest] Test hook, called per request with
 *   (thread, index, { counted, promptTokens, ctxTokens, cost }).
 */
export function analyze(threads, opts = {}) {
  const staleAfter = opts.staleAfter ?? 100;
  const since = opts.since ?? -Infinity;
  const until = opts.until ?? Infinity;
  const fallbackCpt = opts.cpt > 0 ? opts.cpt : DEFAULT_CPT;
  const priceOf =
    typeof opts.prices === 'function' ? opts.prices : (model, prompt) => priceFor(model, prompt, opts.prices ?? PRICES);
  const onRequest = opts.onRequest;

  const totals = {
    cost: 0,
    costByKind: kinds(),
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    requests: 0,
    sessions: 0,
    threads: 0,
    subagentThreads: 0,
    cacheHitRate: 0,
    firstTs: 0,
    lastTs: 0,
    costByModel: {},
    costByCat: {},
  };
  const oversized = { minTokens: OVERSIZED_TOKENS, trimTo: TRIM_TO, n: 0, cost: 0, savings: 0, staleSavings: 0, byCat: {}, top: [] };
  const analysis = { totals, threads: [], items: [], heavy: [], dupes: [], rebuilds: [], days: [], limits: [], warnings: [], staleAfter, oversized };
  const days = new Map();
  const sessions = new Set();
  const unknownModels = new Map();
  // Keyed by model id, which is transcript text: a Map, so 'constructor' or '__proto__' are ordinary keys.
  const costByModel = new Map();
  // Reused per turn: cost by (category, kind) and tokens added by category.
  const turnKinds = new Float64Array(NCAT * 4);
  const turnTok = new Float64Array(NCAT);

  function walk(thread) {
    const reqs = thread.requests ?? [];
    if (!reqs.length) return;
    const project = thread.project ?? '';
    const sessionId = thread.sessionId ?? '';
    const threadId = thread.threadId ?? 'main';
    const isSubagent = !!thread.isSubagent;
    const agentType = thread.agentType ?? null;

    // Pre-pass: array capacity, cache lifetime in use, the thread's own chars-per-token ratio.
    let capacity = 1;
    let writes1h = false;
    const ratios = [];
    for (let i = 0, pT = 0, pOut = 0; i < reqs.length; i++) {
      const r = reqs[i];
      const T = promptOf(r.usage);
      const added = r.added ?? [];
      capacity += added.length + (r.outputs?.length ?? 0) + 4;
      if (r.usage.cacheWrite1h > 0) writes1h = true;
      if (i > 0 && !isCompaction(r, T, pT)) {
        let chars = 0;
        let exact = 0;
        for (const it of added) {
          if (it.tokens > 0) exact += it.tokens;
          else chars += it.chars || 0;
        }
        const tokens = T - pT - pOut - exact;
        // A delta denser than the cap also holds unlogged content and would skew the ratio.
        if (chars > 0 && tokens > 0 && chars / tokens >= 1.2) ratios.push(chars / tokens);
      }
      pT = T;
      pOut = r.usage.output || 0;
    }
    const cpt = ratios.length >= MIN_RATIOS_FOR_OWN_CPT ? median(ratios) : fallbackCpt;
    const estPerChar = 1 / cpt;
    const ttlSec = writes1h ? 3600 : 300;

    // One row per context entry. `slot` is the context: entry ids in prompt order.
    const eCat = new Uint8Array(capacity);
    const eAgg = new Int32Array(capacity);
    const eBorn = new Int32Array(capacity);
    const eCount = new Int32Array(capacity);
    const eRode = new Int32Array(capacity);
    const eDupe = new Int32Array(capacity).fill(-1);
    const eTok = new Float64Array(capacity); // size when added
    const eSize = new Float64Array(capacity); // size now (context editing can shrink it)
    const eTs = new Float64Array(capacity);
    const eFresh = new Float64Array(capacity);
    const eCarry = new Float64Array(capacity);
    const eRebuild = new Float64Array(capacity);
    const eOut = new Float64Array(capacity);
    const eStale = new Float64Array(capacity);
    const eBooked = new Uint8Array(capacity); // 1 once the entry's size has been counted (first charge in the window)
    const slot = new Int32Array(capacity);
    let nE = 0;
    let n = 0;

    const aggs = [];
    const aggIndex = new Map();
    const sigs = new Map();
    const groups = [];
    const byModel = new Map(); // model id -> { cost, kinds, tok, n }, the last three per category

    // Per-request state read by add().
    let i = 0;
    let req = reqs[0];
    let counted = false;
    let batchStart = 0;
    let mk = null; // byModel row of the model serving the current request

    /** Create a context entry (or merge it into its twin from the same batch). Returns the entry id, -1 if empty. */
    const add = (cat, tool, target, size, sig, toCtx) => {
      if (!(size > 0) && cat !== C_BASELINE) return -1;
      const key = cat + '\u0001' + tool + '\u0001' + target;
      let agg = aggIndex.get(key);
      if (agg === undefined) {
        agg = aggs.length;
        aggIndex.set(key, agg);
        aggs.push({ cat: CAT_ID[cat], tool, target, model: req.model, item: null });
      }
      let dupe = -1;
      let first;
      if (sig) {
        first = sigs.get(sig);
        // Copies that context trimming evicted completely are gone: reading the content again is no repeat.
        if (first && !first.entries.some((x) => eSize[x] > 0)) first = undefined;
        // A copy made after the window ended did not exist yet at the cutoff: the first one included.
        const inTime = req.ts <= until ? 1 : 0;
        if (!first) sigs.set(sig, (first = { copies: inTime, tokens: size * inTime, group: -1, entries: [] }));
        else {
          if (first.group < 0) {
            first.group = groups.length;
            groups.push({ cat: CAT_ID[cat], tool, target, copies: first.copies, tokens: first.tokens, maxTokens: first.tokens, wastedCost: 0, staleCost: 0, rebuildCost: 0 });
          }
          dupe = first.group;
          if (inTime) {
            groups[dupe].copies++;
            groups[dupe].tokens += size;
            if (size > groups[dupe].maxTokens) groups[dupe].maxTokens = size;
          }
        }
      }
      // Small neighbours with the same label from the same batch behave as one entry in every
      // result (same aggregate, same age, never 'heavy'), so keep them as one row.
      if (nE > batchStart && dupe < 0 && size < HEAVY_MIN_TOKENS) {
        const p = nE - 1;
        if (eAgg[p] === agg && eDupe[p] < 0 && (eCount[p] > 1 || eTok[p] < HEAVY_MIN_TOKENS)) {
          eTok[p] += size;
          eSize[p] += size;
          eCount[p]++;
          if (first) first.entries.push(p);
          return p;
        }
      }
      const e = nE++;
      eCat[e] = cat;
      eAgg[e] = agg;
      eBorn[e] = i;
      eCount[e] = 1;
      eTok[e] = size;
      eSize[e] = size;
      eTs[e] = req.ts;
      eDupe[e] = dupe;
      if (first) first.entries.push(e);
      if (toCtx) slot[n++] = e;
      return e;
    };

    /** Count an entry's size once: on the turn and the model of the first request that charges it. */
    const book = (e) => {
      eBooked[e] = 1;
      turnTok[eCat[e]] += eTok[e];
      mk.tok[eCat[e]] += eTok[e];
      mk.n[eCat[e]] += eCount[e];
    };

    const addItem = (it, size) =>
      add(CAT_INDEX[it.cat] ?? C_OTHER, it.tool ?? '', it.target ?? '', size, it.sig, true);

    /** Estimated size of the logged items when there is no delta to measure them with. */
    const estimate = (added) => {
      let est = 0;
      for (const it of added) est += it.tokens > 0 ? it.tokens : (it.chars || 0) * estPerChar;
      return est;
    };
    const addEstimated = (added, scale) => {
      for (const it of added) addItem(it, (it.tokens > 0 ? it.tokens : (it.chars || 0) * estPerChar) * scale);
    };

    /** Context editing: take `amount` tokens out of the oldest entries after the baseline. */
    const trim = (amount) => {
      let k = 1;
      while (k < n && amount > 0) {
        const e = slot[k];
        if (eSize[e] <= amount) {
          amount -= eSize[e];
          eSize[e] = 0;
          k++;
        } else {
          eSize[e] -= amount;
          amount = 0;
        }
      }
      if (k > 1) {
        slot.copyWithin(1, k, n);
        n -= k - 1;
      }
      if (amount > 0) eSize[slot[0]] = Math.max(0, eSize[slot[0]] - amount);
    };

    const stat = {
      source: thread.source,
      project,
      sessionId,
      threadId,
      isSubagent,
      agentType,
      title: thread.title ?? '',
      requests: 0,
      cost: 0,
      costByKind: kinds(),
      baselineTokens: 0,
      peakContext: 0,
      avgContext: 0,
      firstTs: 0,
      lastTs: 0,
      compactions: 0,
      costByModel: {},
      turns: [],
    };
    let contextSum = 0;
    let turn = null;
    let titleTurn = -1;
    let title = '';

    const flushTurn = () => {
      if (!turn) return;
      for (let c = 0; c < NCAT; c++) {
        const f = turnKinds[c * 4];
        const ca = turnKinds[c * 4 + 1];
        const rb = turnKinds[c * 4 + 2];
        const o = turnKinds[c * 4 + 3];
        const cost = f + ca + rb + o;
        if (!(cost > 0) && !(turnTok[c] > 0)) continue;
        const id = CAT_ID[c];
        turn.cost += cost;
        turn.costByCat[id] = cost;
        turn.kindsByCat[id] = { fresh: f, carry: ca, rebuild: rb, output: o };
        turn.tokensByCat[id] = turnTok[c];
        totals.costByCat[id] = (totals.costByCat[id] ?? 0) + cost;
      }
      stat.turns.push(turn);
      turn = null;
    };

    let prevT = 0;
    let prevOut = 0;
    let prevTs = 0;
    let prevModel = '';
    let outStart = 0;
    let outEnd = 0;

    for (i = 0; i < reqs.length; i++) {
      req = reqs[i];
      const u = req.usage;
      const T = promptOf(u);
      const added = req.added ?? [];
      counted = !req.inherited && req.ts >= since && req.ts <= until;
      if (counted && !(mk = byModel.get(req.model))) {
        byModel.set(req.model, (mk = { cost: 0, kinds: new Float64Array(NCAT * 4), tok: new Float64Array(NCAT), n: new Float64Array(NCAT) }));
      }
      const turnIdx = req.turn ?? 0;
      if (req.turnTitle) {
        titleTurn = turnIdx;
        title = req.turnTitle;
      }
      if (counted && (!turn || turn.idx !== turnIdx)) {
        flushTurn();
        turnKinds.fill(0);
        turnTok.fill(0);
        turn = {
          idx: turnIdx,
          title: titleTurn === turnIdx ? title : '',
          ts: req.ts,
          requests: 0,
          cost: 0,
          costByCat: {},
          kindsByCat: {},
          tokensByCat: {},
        };
      }

      // 1. Bring the context up to date: what is in the prompt of this request, and how big is each part.
      let compaction = false;
      let newFrom = outStart; // entry ids from here on are sent for the first time
      batchStart = nE;
      if (i === 0) {
        newFrom = 0;
        const est = estimate(added);
        const scale = est > T ? T / est : 1;
        const baseline = Math.max(0, T - est * scale);
        stat.baselineTokens = baseline;
        add(C_BASELINE, isSubagent ? (agentType ? 'subagent: ' + agentType : 'subagent') : 'main', '', baseline, undefined, true);
        batchStart = nE; // nothing merges into the baseline
        addEstimated(added, scale);
      } else if ((compaction = isCompaction(req, T, prevT))) {
        newFrom = nE;
        const base = slot[0];
        eSize[base] = Math.min(eSize[base], T);
        n = 1;
        sigs.clear(); // re-reading a file after a compaction is not a duplicate
        const room = T - eSize[base];
        const est = estimate(added);
        const scale = est > room ? room / est : 1;
        add(C_COMPACT, 'summary', '', room - est * scale, undefined, true);
        addEstimated(added, scale);
      } else {
        for (let e = outStart; e < outEnd; e++) slot[n++] = e;
        const delta = T - prevT - prevOut;
        if (delta >= 0) {
          let exact = 0;
          let chars = 0;
          let loose = 0;
          for (const it of added) {
            if (it.tokens > 0) exact += it.tokens;
            else {
              chars += it.chars || 0;
              if (it.cat === 'image') loose++;
            }
          }
          const exactScale = exact > delta ? delta / exact : 1;
          const rest = delta - exact * exactScale;
          const perChar = chars > 0 ? Math.min(rest / chars, MAX_TOKENS_PER_CHAR) : 0;
          // Images have no size information and share the delta equally. Any other item of zero
          // chars is known to be empty: it gets nothing, the growth it cannot explain is unlogged.
          const each = chars > 0 || loose === 0 ? 0 : rest / loose;
          for (const it of added) {
            addItem(it, it.tokens > 0 ? it.tokens * exactScale : chars > 0 ? (it.chars || 0) * perChar : it.cat === 'image' ? each : 0);
          }
          const unlogged = each > 0 ? 0 : rest - chars * perChar;
          if (unlogged > 1e-9) add(C_UNLOGGED, '', '', unlogged, undefined, true);
        } else {
          // The context shrank: something old was dropped. New items cannot be measured, so
          // estimate them and take the difference out of the oldest entries.
          const est = estimate(added);
          const scale = est > T ? T / est : 1;
          trim(est * scale - delta);
          addEstimated(added, scale);
        }
      }

      // 2. Price the prompt by position: cache read prefix, then cache write, then uncached input.
      let reqFresh = 0;
      let reqCarry = 0;
      let reqRebuild = 0;
      let reqOut = 0;
      let pO = 0;
      let ctxTokens = 0;
      if (counted) {
        const price = priceOf(req.model, T);
        if (!price.known && !unknownModels.has(req.model)) unknownModels.set(req.model, price.pricedAs);
        const w5 = u.cacheWrite5m || 0;
        const w1 = u.cacheWrite1h || 0;
        const readEnd = u.cacheRead || 0;
        const writeEnd = readEnd + w5 + w1;
        const pR = price.cacheRead / 1e6;
        const pI = price.input / 1e6;
        const pW = w5 + w1 > 0 ? (w5 * price.cacheWrite5m + w1 * price.cacheWrite1h) / (w5 + w1) / 1e6 : pI;
        pO = price.output / 1e6;
        let pos = 0;
        let rebuilt = 0;
        let written = 0;
        let extra = 0;
        const mKinds = mk.kinds;
        for (let k = 0; k < n; k++) {
          const e = slot[k];
          const size = eSize[e];
          const end = pos + size;
          const inRead = end <= readEnd ? size : pos >= readEnd ? 0 : readEnd - pos;
          const after = size - inRead;
          const inWrite = after <= 0 ? 0 : end <= writeEnd ? after : pos >= writeEnd ? 0 : writeEnd - (pos > readEnd ? pos : readEnd);
          const inInput = after > inWrite ? after - inWrite : 0;
          pos = end;
          eRode[e]++;
          const col = eCat[e] * 4;
          if (e >= newFrom) {
            const c = inRead * pR + inWrite * pW + inInput * pI;
            eFresh[e] += c;
            reqFresh += c;
            turnKinds[col] += c;
            mKinds[col] += c;
          } else {
            const c = inRead * pR;
            eCarry[e] += c;
            reqCarry += c;
            turnKinds[col + 1] += c;
            mKinds[col + 1] += c;
            if (i - eBorn[e] > staleAfter) eStale[e] += c;
            if (after > 0) {
              const c2 = inWrite * pW + inInput * pI;
              eRebuild[e] += c2;
              reqRebuild += c2;
              turnKinds[col + 2] += c2;
              mKinds[col + 2] += c2;
              rebuilt += after;
              written += inWrite;
              extra += inWrite * (pW - pR) + inInput * (pI - pR);
            }
          }
          if (!eBooked[e] && eFresh[e] + eCarry[e] + eRebuild[e] > 0) book(e);
        }
        ctxTokens = pos;
        if (i > 0 && rebuilt > Math.max(2000, 0.1 * prevT)) {
          const gapSec = (req.ts - prevTs) / 1000;
          analysis.rebuilds.push({
            project,
            sessionId,
            threadId,
            ts: req.ts,
            cause: compaction ? 'compaction' : req.model !== prevModel ? 'model-switch' : gapSec > ttlSec ? 'idle' : 'prefix-change',
            gapSec,
            tokens: rebuilt,
            written,
            extraCost: Math.max(0, extra),
          });
        }
        if (compaction) stat.compactions++;
      } else if (onRequest) {
        for (let k = 0; k < n; k++) ctxTokens += eSize[slot[k]];
      }

      // 3. The response: thinking tokens are exact, the rest of the output is split by chars.
      outStart = batchStart = nE;
      const outTok = u.output || 0;
      if (outTok > 0) {
        const parts = req.outputs ?? [];
        let thChars = 0;
        let nTh = 0;
        let otherChars = 0;
        let nOther = 0;
        for (const p of parts) {
          if (p.kind === 'thinking') {
            thChars += p.chars || 0;
            nTh++;
          } else {
            otherChars += p.chars || 0;
            nOther++;
          }
        }
        const th = Math.min(u.thinking || 0, outTok);
        const thKnown = th > 0;
        const rest = outTok - th;
        // Without a thinking count, thinking parts are sized by chars like everything else.
        const restChars = thKnown ? otherChars : otherChars + thChars;
        const restN = thKnown ? nOther : nOther + nTh;
        const emit = (cat, tool, target, tok) => {
          const e = add(cat, tool, target, tok, undefined, false);
          if (e < 0 || !counted) return;
          const c = tok * pO;
          eOut[e] += c;
          reqOut += c;
          turnKinds[cat * 4 + 3] += c;
          mk.kinds[cat * 4 + 3] += c;
          if (c > 0) {
            // Parts of one response can share an entry, so each part counts its own size here.
            eBooked[e] = 1;
            turnTok[cat] += tok;
            mk.tok[cat] += tok;
            mk.n[cat]++;
          }
        };
        if (thKnown && nTh === 0) emit(C_THINKING, '', '', th);
        for (const p of parts) {
          const chars = p.chars || 0;
          if (p.kind === 'thinking' && thKnown) emit(C_THINKING, '', '', thChars > 0 ? (th * chars) / thChars : th / nTh);
          else {
            const tok = restChars > 0 ? (rest * chars) / restChars : rest / restN;
            if (p.kind === 'thinking') emit(C_THINKING, '', '', tok);
            else if (p.kind === 'call') emit(C_CALL, p.tool ?? '', p.target ?? '', tok);
            else emit(C_TEXT, '', '', tok);
          }
        }
        if (restN === 0 && rest > 0) emit(C_TEXT, '', '', rest);
      }
      outEnd = nE;

      // 4. Totals for this request.
      const cost = reqFresh + reqCarry + reqRebuild + reqOut;
      if (counted) {
        turn.requests++;
        stat.requests++;
        stat.cost += cost;
        addKinds(stat.costByKind, reqFresh, reqCarry, reqRebuild, reqOut);
        mk.cost += cost;
        if (T > stat.peakContext) stat.peakContext = T;
        contextSum += T;
        // Earliest and latest, not first and last: a transcript is not always in time order.
        if (stat.requests === 1 || req.ts < stat.firstTs) stat.firstTs = req.ts;
        if (stat.requests === 1 || req.ts > stat.lastTs) stat.lastTs = req.ts;
        totals.tokens.input += u.input || 0;
        totals.tokens.cacheRead += u.cacheRead || 0;
        totals.tokens.cacheWrite += (u.cacheWrite5m || 0) + (u.cacheWrite1h || 0);
        totals.tokens.output += outTok;
        const dayKey = localDay(req.ts);
        let day = days.get(dayKey);
        if (!day) days.set(dayKey, (day = { day: dayKey, cost: 0, costByKind: kinds(), requests: 0 }));
        day.cost += cost;
        day.requests++;
        addKinds(day.costByKind, reqFresh, reqCarry, reqRebuild, reqOut);
        if (req.limit) {
          analysis.limits.push({
            ts: req.ts,
            source: thread.source,
            primaryPct: req.limit.primaryPct,
            secondaryPct: req.limit.secondaryPct,
          });
        }
      }
      if (onRequest) onRequest(thread, i, { counted, promptTokens: T, ctxTokens, cost });

      prevT = T;
      prevOut = outTok;
      prevTs = req.ts;
      prevModel = req.model;
    }
    flushTurn();
    if (!stat.requests) return;

    // Roll the entries up into per-thread aggregates, duplicate groups and heavy candidates.
    for (let e = 0; e < nE; e++) {
      const cost = eFresh[e] + eCarry[e] + eRebuild[e] + eOut[e];
      if (!(cost > 0)) continue;
      const agg = aggs[eAgg[e]];
      let item = agg.item;
      if (!item) {
        item = agg.item = {
          project,
          sessionId,
          threadId,
          isSubagent,
          agentType,
          model: agg.model,
          cat: agg.cat,
          tool: agg.tool,
          target: agg.target,
          n: 0,
          tokens: 0,
          cost: 0,
          costByKind: kinds(),
          staleCost: 0,
        };
        analysis.items.push(item);
      }
      const stale = eCat[e] === C_BASELINE || eCat[e] === C_MEMORY ? 0 : eStale[e];
      item.n += eCount[e];
      item.tokens += eTok[e];
      item.cost += cost;
      addKinds(item.costByKind, eFresh[e], eCarry[e], eRebuild[e], eOut[e]);
      item.staleCost += stale;
      const dupe = eDupe[e];
      if (dupe >= 0) {
        groups[dupe].wastedCost += cost;
        groups[dupe].staleCost += stale;
        groups[dupe].rebuildCost += eRebuild[e];
      }
      if (eCount[e] !== 1 || eTok[e] < HEAVY_MIN_TOKENS || eCat[e] === C_BASELINE) continue;
      const occurrence = {
        project,
        sessionId,
        threadId,
        cat: agg.cat,
        tool: agg.tool,
        target: agg.target,
        tokens: eTok[e],
        rode: eRode[e],
        cost,
        costByKind: { fresh: eFresh[e], carry: eCarry[e], rebuild: eRebuild[e], output: eOut[e] },
        ts: eTs[e],
      };
      analysis.heavy.push(occurrence);
      if (eTok[e] > OVERSIZED_TOKENS && IS_RESULT[eCat[e]] && dupe < 0) {
        // Cache re-writes are left out: the rebuild events already account for them.
        const avoidable = 1 - TRIM_TO / eTok[e];
        const savings = (eFresh[e] + eCarry[e]) * avoidable;
        oversized.n++;
        oversized.cost += cost;
        oversized.savings += savings;
        oversized.staleSavings += stale * avoidable;
        oversized.byCat[agg.cat] = (oversized.byCat[agg.cat] ?? 0) + savings;
        const top = oversized.top;
        if (top.length < 5 || savings > top[top.length - 1].savings) {
          top.push({ ...occurrence, savings });
          top.sort((a, b) => b.savings - a.savings);
          if (top.length > 5) top.length = 5;
        }
      }
    }
    for (const g of groups) if (g.copies > 1 && g.wastedCost > 0 && g.maxTokens >= DUPE_MIN_TOKENS) analysis.dupes.push({ project, sessionId, threadId, ...g });
    if (analysis.heavy.length > HEAVY_KEEP * 10) keepHeaviest(analysis.heavy);

    stat.avgContext = contextSum / stat.requests;
    analysis.threads.push(stat);
    sessions.add(thread.source + '\u0001' + sessionId);
    totals.cost += stat.cost;
    addKinds(totals.costByKind, stat.costByKind.fresh, stat.costByKind.carry, stat.costByKind.rebuild, stat.costByKind.output);
    totals.requests += stat.requests;
    totals.threads++;
    if (isSubagent) totals.subagentThreads++;
    if (totals.threads === 1 || stat.firstTs < totals.firstTs) totals.firstTs = stat.firstTs;
    if (totals.threads === 1 || stat.lastTs > totals.lastTs) totals.lastTs = stat.lastTs;
    // Object.fromEntries defines own properties, so no model id can reach an inherited one.
    stat.costByModel = Object.fromEntries([...byModel].map(([model, m]) => [model, m.cost]));
    stat.byModel = [];
    for (const [model, m] of byModel) {
      costByModel.set(model, (costByModel.get(model) ?? 0) + m.cost);
      for (let c = 0; c < NCAT; c++) {
        const costByKind = { fresh: m.kinds[c * 4], carry: m.kinds[c * 4 + 1], rebuild: m.kinds[c * 4 + 2], output: m.kinds[c * 4 + 3] };
        const cost = costByKind.fresh + costByKind.carry + costByKind.rebuild + costByKind.output;
        if (cost > 0) stat.byModel.push({ model, cat: CAT_ID[c], n: m.n[c], tokens: m.tok[c], cost, costByKind });
      }
    }
  }

  for (const thread of threads ?? []) walk(thread);

  totals.sessions = sessions.size;
  totals.costByModel = Object.fromEntries(costByModel);
  const prompt = totals.tokens.input + totals.tokens.cacheRead + totals.tokens.cacheWrite;
  totals.cacheHitRate = prompt > 0 ? totals.tokens.cacheRead / prompt : 0;
  keepHeaviest(analysis.heavy);
  analysis.dupes.sort((a, b) => b.wastedCost - a.wastedCost);
  analysis.rebuilds.sort((a, b) => a.ts - b.ts);
  analysis.limits.sort((a, b) => a.ts - b.ts);
  analysis.days = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  for (const [model, pricedAs] of unknownModels) analysis.warnings.push(`unknown model '${model}' priced as ${pricedAs}`);
  return analysis;
}

function keepHeaviest(heavy) {
  heavy.sort((a, b) => b.cost - a.cost);
  if (heavy.length > HEAVY_KEEP) heavy.length = HEAVY_KEEP;
}
