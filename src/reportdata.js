// Analysis -> ReportData, the only thing the HTML report and the terminal summary read
// (docs/DATA-MODEL.md section 6).
import { CATS } from './engine.js';
import { buildInsights } from './insights.js';
import { buildTrees } from './trees.js';
import { translator } from './i18n/index.js';

// Insights whose counterfactuals do not overlap; only these add up to the avoidable total.
const AVOIDABLE = new Set(['idle-rebuilds', 'duplicates', 'heavy-results', 'stale-context']);
const MAX_SESSIONS = 200;

export const PRICE_NOTE =
  'Dollar figures are API-equivalent cost at public list prices; on a subscription you do not pay this amount, but it shows how fast a limit burns.';

function sessionRows(threads) {
  const rows = new Map();
  const modelCost = new Map();
  for (const th of threads) {
    const key = th.source + '\u0001' + th.sessionId;
    let row = rows.get(key);
    if (!row) {
      row = {
        project: th.project,
        sessionId: th.sessionId,
        title: '',
        source: th.source,
        firstTs: th.firstTs,
        lastTs: th.lastTs,
        requests: 0,
        cost: 0,
        peakContext: 0,
        subagents: 0,
        models: [],
      };
      rows.set(key, row);
      modelCost.set(row, Object.create(null)); // keyed by model id (transcript text): no inherited names
    }
    if (!th.isSubagent || !row.title) row.title = th.title || row.title;
    if (!th.isSubagent) row.project = th.project;
    row.firstTs = Math.min(row.firstTs, th.firstTs);
    row.lastTs = Math.max(row.lastTs, th.lastTs);
    row.requests += th.requests;
    row.cost += th.cost;
    row.peakContext = Math.max(row.peakContext, th.peakContext);
    if (th.isSubagent) row.subagents++;
    const costs = modelCost.get(row);
    for (const model in th.costByModel) costs[model] = (costs[model] ?? 0) + th.costByModel[model];
  }
  for (const [row, costs] of modelCost) row.models = Object.keys(costs).sort((a, b) => costs[b] - costs[a]);
  return [...rows.values()].sort((a, b) => b.cost - a.cost).slice(0, MAX_SESSIONS);
}

/**
 * @param {object} analysis  Result of analyze().
 * @param {object} [meta]    Meta fields known to the caller (version, since, until, redacted, demo, lang, ...).
 *                           meta.lang ('en' or 'tr') picks the language of insights, category and tree labels.
 * @returns {object} ReportData
 */
export function buildReportData(analysis, meta = {}) {
  const lang = meta.lang ?? 'en';
  const t = translator(lang);
  const trees = buildTrees(analysis);
  const insights = buildInsights(analysis, trees, lang);
  const total = analysis.totals.cost;
  const avoidableCost = Math.min(
    total,
    insights.reduce((s, i) => (AVOIDABLE.has(i.id) ? s + i.savings : s), 0),
  );
  return {
    meta: {
      tool: 'tokenflame',
      version: '',
      generatedAt: new Date().toISOString(),
      sources: [...new Set(analysis.threads.map((t) => t.source))].sort(),
      since: null,
      until: null,
      redacted: false,
      demo: false,
      priceNote: PRICE_NOTE,
      ...meta,
      lang,
    },
    totals: { ...analysis.totals, avoidableCost, avoidableShare: total > 0 ? avoidableCost / total : 0 },
    // Node names stay as src/trees.js writes them: insight focus paths point at them.
    trees: trees.map((tree) => ({ ...tree, label: t('tree.' + tree.id) })),
    insights,
    sessions: sessionRows(analysis.threads),
    days: analysis.days,
    limits: analysis.limits,
    cats: Object.fromEntries(CATS.map(([id]) => [id, { label: t('cat.' + id) }])),
    warnings: analysis.warnings,
  };
}
