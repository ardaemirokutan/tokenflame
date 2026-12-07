// Ranked findings (docs/DATA-MODEL.md section 6). Every `savings` is an estimate against a stated
// counterfactual. The four avoidable ones (idle-rebuilds, duplicates, heavy-results, stale-context)
// are kept disjoint so their sum never counts a dollar twice: cache re-writes belong to the rebuild
// insights, and stale carry already claimed by duplicates or oversized results is not claimed again.
// Texts come from src/i18n; focus paths keep the tree's own (English) node names.
import { buildTrees, catLabel, projectName, targetName } from './trees.js';
import { translator } from './i18n/index.js';

const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

/** Number formatters and the lookup for one language. English output is unchanged from before i18n. */
function wording(lang) {
  const t = translator(lang);
  const dec = lang === 'tr' ? (s) => s.replace('.', ',') : (s) => s;
  const usd =
    lang === 'tr'
      ? (n) => '$' + n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : (n) => '$' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const tok = (n) =>
    n >= 999_500 ? dec((n / 1e6).toFixed(1)) + 'M' : n >= 1000 ? dec((n / 1000).toFixed(n >= 99_950 ? 0 : 1)) + 'k' : String(Math.round(n));
  const pct = (x) => t('pct', { v: dec((x * 100).toFixed(x < 0.1 ? 1 : 0)) });
  const gap = (sec) => (sec < 5400 ? t('gap.min', { n: Math.max(1, Math.round(sec / 60)) }) : t('gap.h', { n: dec((sec / 3600).toFixed(1)) }));
  const cat = (id) => t('cat.' + id);
  return { t, usd, tok, pct, gap, cat, plural: (n, key) => t(key, { n }) };
}

function median(values) {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}


/** Longest prefix of `names` that exists in the tree, so a focus never points at a folded node. */
function resolve(root, names) {
  const path = [];
  let node = root;
  for (const name of names) {
    node = node?.ch?.find((c) => c.n === name);
    if (!node) break;
    path.push(name);
  }
  return path;
}

/**
 * @param {object} analysis  Result of analyze().
 * @param {object[]} [trees] Result of buildTrees(analysis), when the caller already has it.
 * @param {string} [lang]    'en' or 'tr': the language of title, detail, fix and evidence.
 * @returns {object[]} Insight[] sorted by savings, largest first.
 */
export function buildInsights(analysis, trees = buildTrees(analysis), lang = 'en') {
  const { t, usd, tok, pct, gap, cat, plural } = wording(lang);
  const itemName = (x) => [x.tool, targetName(x.target)].filter(Boolean).join(' ') || cat(x.cat);
  const { totals, items, threads } = analysis;
  const total = totals.cost;
  const rootOf = (id) => trees.find((t) => t.id === id)?.root;
  const insights = [];
  const push = (id, savings, title, detail, fix, evidence, focusNames, tree = 'cause') => {
    const savingsShare = total > 0 ? savings / total : 0;
    const insight = {
      id,
      severity: savingsShare >= 0.1 ? 'high' : savingsShare >= 0.03 ? 'medium' : 'low',
      title,
      detail,
      fix,
      savings,
      savingsShare,
      evidence: evidence.slice(0, 6),
    };
    const path = focusNames ? resolve(rootOf(tree), focusNames) : [];
    if (path.length) insight.focus = { tree, path };
    insights.push(insight);
  };

  /** Where the session tree shows the session that lost the most to these events: project, then session. */
  const worstSession = (events) => {
    const lost = new Map();
    const key = (r) => r.project + '\u0001' + r.sessionId;
    let worst = events[0];
    for (const r of events) {
      lost.set(key(r), (lost.get(key(r)) ?? 0) + r.extraCost);
      if (lost.get(key(r)) > lost.get(key(worst))) worst = r;
    }
    // A path is made of names and leads to the first node of each name. Where that is another
    // project, give up; where it is another session, stop at the project.
    const project = projectName(worst.project);
    const home = rootOf('session')?.ch?.find((c) => c.n === project);
    if (!home || (home.d !== undefined && home.d !== worst.project)) return undefined;
    const node = home.ch?.find((c) => c.d === `session ${worst.sessionId}`);
    return [project, node && home.ch.find((c) => c.n === node.n) === node ? node.n : undefined];
  };

  // Cache rebuilds: the conversation was billed at write/uncached price again. The price class is
  // measured. Why the cache missed is not: with a cache write in the record a cold cache is the
  // plain reading, without one (RebuildEvent.written === 0, as with Codex) the cause is only inferred.
  const rebuildInsight = (id, events, extraRows, focus) => {
    if (!events.length) return;
    const savings = sum(events, (r) => r.extraCost);
    const tokens = sum(events, (r) => r.tokens);
    const worst = events.reduce((a, b) => (b.extraCost > a.extraCost ? b : a));
    const dry = events.filter((r) => r.written === 0);
    const wet = events.length - dry.length;
    const dryTokens = sum(dry, (r) => r.tokens);
    const kind = id === 'idle-rebuilds' ? 'idle' : 'prefix';
    const how = !dry.length ? 'rewrote' : wet ? 'paidAgain' : 'resent';
    push(
      id,
      savings,
      t('rb.title', { what: plural(events.length, kind + '.noun'), verb: t('rb.' + how, { tok: tok(tokens) }), usd: usd(savings) }),
      (wet ? t('rb.wet', { req: plural(wet, 'n.request'), tok: tok(tokens - dryTokens) }) : '') +
        (dry.length ? t('rb.dry', { req: plural(dry.length, 'n.request'), tok: tok(dryTokens), why: t(kind + '.why') }) : '') +
        t('rb.estimate', { cf: t(kind + '.cf'), usd: usd(savings) }),
      t(kind + '.fix'),
      [
        ...extraRows(events),
        { label: t('rb.ev.' + (how === 'rewrote' ? 'rewritten' : how)), value: tok(tokens) },
        { label: t('rb.ev.worst'), value: t('rb.ev.worstValue', { tok: tok(worst.tokens), gap: gap(worst.gapSec), usd: usd(worst.extraCost) }) },
        { label: t('rb.ev.sessions'), value: String(new Set(events.map((r) => r.sessionId)).size) },
      ],
      focus?.(events),
      'session',
    );
  };
  rebuildInsight(
    'idle-rebuilds',
    analysis.rebuilds.filter((r) => r.cause === 'idle'),
    (events) => {
      const inSubagents = events.filter((r) => r.threadId !== 'main').length;
      return [
        { label: t('idle.ev.count'), value: String(events.length) },
        { label: t('idle.ev.median'), value: gap(median(events.map((r) => r.gapSec))) },
        ...(inSubagents ? [{ label: t('idle.ev.sub'), value: String(inSubagents) }] : []),
      ];
    },
    worstSession,
  );
  rebuildInsight(
    'prefix-rebuilds',
    analysis.rebuilds.filter((r) => r.cause === 'prefix-change' || r.cause === 'model-switch'),
    (events) => [
      { label: t('prefix.ev.models'), value: String(events.filter((r) => r.cause === 'model-switch').length) },
      { label: t('prefix.ev.prefix'), value: String(events.filter((r) => r.cause === 'prefix-change').length) },
    ],
  );

  // Duplicates: identical content added again.
  if (analysis.dupes.length) {
    const dupes = analysis.dupes;
    const savings = sum(dupes, (g) => g.wastedCost - (g.rebuildCost ?? 0));
    const extra = sum(dupes, (g) => g.copies - 1);
    const top = dupes[0];
    push(
      'duplicates',
      savings,
      t('dup.title', { repeats: plural(extra, 'dup.repeats'), usd: usd(savings) }),
      t('dup.detail', { pieces: plural(dupes.length, 'dup.pieces'), copies: plural(extra, 'dup.copies'), usd: usd(savings) }),
      t('dup.fix'),
      dupes.slice(0, 5).map((g) => ({
        label: itemName(g),
        value: t('dup.ev', { n: g.copies, tok: tok(g.tokens / g.copies), usd: usd(g.wastedCost) }),
      })),
      [catLabel(top.cat), top.tool, targetName(top.target)],
    );
  }

  // Oversized results: one entry that could have been a fraction of its size.
  const big = analysis.oversized;
  if (big?.n) {
    const fixes = [...new Set(Object.entries(big.byCat).sort((a, b) => b[1] - a[1]).map(([c]) => t('heavy.fix.' + (['shell', 'file'].includes(c) ? c : 'other'))))];
    const [top] = big.top;
    push(
      'heavy-results',
      big.savings,
      t('heavy.title', { results: plural(big.n, 'heavy.results'), min: tok(big.minTokens), cost: usd(big.cost), usd: usd(big.savings) }),
      t('heavy.detail', { trim: tok(big.trimTo), usd: usd(big.savings) }),
      fixes.join(' '),
      big.top.map((o) => ({
        label: itemName(o),
        value: t('heavy.ev', { tok: tok(o.tokens), req: plural(o.rode, 'n.request'), usd: usd(o.cost) }),
      })),
      [catLabel(top.cat), top.tool, targetName(top.target)],
    );
  }

  // Stale context: carry paid long after the content was added. The system prompt and the
  // instruction files are left out: a clear or a compaction loads them again, so nothing is saved.
  const staleAfter = analysis.staleAfter ?? 100;
  const staleByCat = new Map();
  for (const it of items) {
    if (it.staleCost > 0 && it.cat !== 'baseline' && it.cat !== 'memory') staleByCat.set(it.cat, (staleByCat.get(it.cat) ?? 0) + it.staleCost);
  }
  const staleAll = sum([...staleByCat.values()], (v) => v);
  if (staleAll > 0) {
    const claimed = (big?.staleSavings ?? 0) + sum(analysis.dupes, (g) => g.staleCost ?? 0);
    const savings = Math.max(0, staleAll - claimed);
    const cats = [...staleByCat.entries()].sort((a, b) => b[1] - a[1]);
    const longest = threads.reduce((a, b) => (b.requests > a.requests ? b : a), threads[0]);
    push(
      'stale-context',
      savings,
      t('stale.title', { n: staleAfter, usd: usd(savings) }),
      t('stale.detail', { all: usd(staleAll), n: staleAfter }) +
        (claimed > 0 ? t('stale.claimed', { usd: usd(claimed) }) : t('stale.stop')) +
        t('stale.estimate', { usd: usd(savings) }),
      t('stale.fix'),
      [
        ...cats.slice(0, 4).map(([c, v]) => ({ label: cat(c), value: usd(v) })),
        ...(longest ? [{ label: t('stale.ev.longest'), value: plural(longest.requests, 'n.request') }] : []),
      ],
      [catLabel(cats[0][0])],
    );
  }

  // Informational: what every request carries before any work starts.
  const costOf = (list) => sum(list, (it) => it.cost);
  const baseline = items.filter((it) => it.cat === 'baseline');
  if (costOf(baseline) > 0) {
    const cost = costOf(baseline);
    const mains = threads.filter((t) => !t.isSubagent).map((t) => t.baselineTokens);
    const sizes = mains.length ? mains : threads.map((t) => t.baselineTokens);
    // A window or a log can hold subagent runs only (a Codex review logs no usage in its parent).
    const who = mains.length ? 'main' : 'sub';
    const memory = costOf(items.filter((it) => it.cat === 'memory'));
    push(
      'baseline',
      0,
      t('base.title', { tok: tok(median(sizes)), per: t('base.per.' + who), usd: usd(cost), pct: pct(cost / total) }),
      t('base.detail', { who: t('base.who.' + who), tok: tok(median(sizes)) }),
      t('base.fix'),
      [
        { label: t('base.ev.median.' + who), value: t('n.tokens', { tok: tok(median(sizes)) }) },
        // A loop: a long history has more threads than a function call takes arguments.
        { label: t('base.ev.largest'), value: t('n.tokens', { tok: tok(sizes.reduce((a, b) => Math.max(a, b), 0)) }) },
        { label: t('base.ev.lifetime'), value: usd(cost) },
        { label: t('ev.share'), value: pct(cost / total) },
        { label: t('base.ev.memory'), value: usd(memory) },
      ],
      [catLabel('baseline')],
    );
  }

  if (totals.subagentThreads > 0) {
    const subs = threads.filter((t) => t.isSubagent);
    const cost = costOf(baseline.filter((it) => it.isSubagent)); // every price class, cache re-writes included
    push(
      'subagent-overhead',
      0,
      t('sub.title', { runs: plural(subs.length, 'sub.runs'), usd: usd(cost) }),
      t('sub.detail', { runs: plural(subs.length, 'sub.run'), tok: tok(median(subs.map((th) => th.baselineTokens))), pct: pct(total > 0 ? cost / total : 0) }),
      t('sub.fix'),
      [
        { label: t('sub.ev.runs'), value: String(subs.length) },
        { label: t('sub.ev.median'), value: t('n.tokens', { tok: tok(median(subs.map((th) => th.baselineTokens))) }) },
        { label: t('sub.ev.cost'), value: usd(cost) },
        { label: t('ev.share'), value: pct(total > 0 ? cost / total : 0) },
        { label: t('sub.ev.all'), value: usd(sum(subs, (th) => th.cost)) },
      ],
      [catLabel('baseline')],
    );
  }

  const thinking = items.filter((it) => it.cat === 'thinking');
  const thinkingOut = sum(thinking, (it) => it.costByKind.output);
  if (thinkingOut > 0) {
    const share = thinkingOut / totals.costByKind.output;
    push(
      'thinking',
      0,
      t('think.title', { pct: pct(share), usd: usd(thinkingOut) }),
      t('think.detail', { usd: usd(thinkingOut), out: usd(totals.costByKind.output) }),
      t('think.fix'),
      [
        { label: t('think.ev.out'), value: usd(thinkingOut) },
        { label: t('think.ev.other'), value: usd(totals.costByKind.output - thinkingOut) },
        { label: t('think.ev.carry'), value: usd(sum(thinking, (it) => it.cost - it.costByKind.output)) },
      ],
      [catLabel('thinking')],
    );
  }

  return insights.sort((a, b) => b.savings - a.savings);
}
