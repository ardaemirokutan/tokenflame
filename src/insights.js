// Ranked findings (docs/DATA-MODEL.md section 6). Every `savings` is an estimate against a stated
// counterfactual. The four avoidable ones (idle-rebuilds, duplicates, heavy-results, stale-context)
// are kept disjoint so their sum never counts a dollar twice: cache re-writes belong to the rebuild
// insights, and stale carry already claimed by duplicates or oversized results is not claimed again.
import { buildTrees, catLabel, projectName, targetName } from './trees.js';

const usd = (n) => '$' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const tok = (n) =>
  n >= 999_500 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(n >= 99_950 ? 0 : 1) + 'k' : String(Math.round(n));
const pct = (x) => (x * 100).toFixed(x < 0.1 ? 1 : 0) + '%';
const gap = (sec) => (sec < 5400 ? Math.max(1, Math.round(sec / 60)) + ' min' : (sec / 3600).toFixed(1) + ' h');
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

function median(values) {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const itemName = (x) => [x.tool, targetName(x.target)].filter(Boolean).join(' ') || catLabel(x.cat);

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

const HEAVY_FIX = {
  shell: 'Pipe long command output through tail, head or a filter (grep, jq) so only the lines that matter enter the context.',
  file: 'Read a line range instead of a whole large or generated file.',
  other: 'Let a subagent digest large results and hand back a short summary.',
};

/**
 * @param {object} analysis  Result of analyze().
 * @param {object[]} [trees] Result of buildTrees(analysis), when the caller already has it.
 * @returns {object[]} Insight[] sorted by savings, largest first.
 */
export function buildInsights(analysis, trees = buildTrees(analysis)) {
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
  const rebuildInsight = (id, events, noun, why, counterfactual, fix, extraRows, focus) => {
    if (!events.length) return;
    const savings = sum(events, (r) => r.extraCost);
    const tokens = sum(events, (r) => r.tokens);
    const worst = events.reduce((a, b) => (b.extraCost > a.extraCost ? b : a));
    const dry = events.filter((r) => r.written === 0);
    const wet = events.length - dry.length;
    const dryTokens = sum(dry, (r) => r.tokens);
    const already = 'that were already in the conversation';
    push(
      id,
      savings,
      `${plural(events.length, noun)} ${!dry.length ? `re-wrote ${tok(tokens)} tokens` : wet ? `paid again for ${tok(tokens)} tokens` : `re-sent ${tok(tokens)} tokens uncached`} (${usd(savings)})`,
      (wet ? `${plural(wet, 'request')} found the prompt cache cold and paid the write price for ${tok(tokens - dryTokens)} tokens ${already}. ` : '') +
        (dry.length
          ? `${plural(dry.length, 'request')} paid the uncached input price for ${tok(dryTokens)} tokens ${already}. ` +
            `The logs show no cache write there, so the cause (${why}) is inferred, not measured. `
          : '') +
        `Estimate: ${counterfactual}, they would have cost ${usd(savings)} less.`,
      fix,
      [
        ...extraRows(events),
        { label: !dry.length ? 'Tokens re-written' : wet ? 'Tokens paid for again' : 'Tokens re-sent uncached', value: tok(tokens) },
        { label: 'Worst single event', value: `${tok(worst.tokens)} tokens after ${gap(worst.gapSec)} (${usd(worst.extraCost)})` },
        { label: 'Sessions affected', value: String(new Set(events.map((r) => r.sessionId)).size) },
      ],
      focus?.(events),
      'session',
    );
  };
  rebuildInsight(
    'idle-rebuilds',
    analysis.rebuilds.filter((r) => r.cause === 'idle'),
    'cold-cache resume',
    'the cache expired during the pause',
    'had these requests arrived while the cache was still warm',
    'Compact or clear before stepping away, or come back within the cache lifetime. A long break is a natural point to start a fresh session.',
    (events) => {
      const inSubagents = events.filter((r) => r.threadId !== 'main').length;
      return [
        { label: 'Cold-cache resumes', value: String(events.length) },
        { label: 'Median pause', value: gap(median(events.map((r) => r.gapSec))) },
        ...(inSubagents ? [{ label: 'Inside subagents (a slow step outlasted the cache)', value: String(inSubagents) }] : []),
      ];
    },
    worstSession,
  );
  rebuildInsight(
    'prefix-rebuilds',
    analysis.rebuilds.filter((r) => r.cause === 'prefix-change' || r.cause === 'model-switch'),
    'mid-session cache reset',
    'the model or the start of the prompt changed',
    'had the model and the tool list stayed the same',
    'Avoid switching models or connecting and disconnecting tool servers in the middle of a session; do it at the start, or start a new session.',
    (events) => [
      { label: 'Model switches', value: String(events.filter((r) => r.cause === 'model-switch').length) },
      { label: 'Prompt prefix changes', value: String(events.filter((r) => r.cause === 'prefix-change').length) },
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
      `${plural(extra, 'repeat')} of content already in the context cost ${usd(savings)}`,
      `${plural(dupes.length, 'piece')} of identical content entered a conversation more than once, ${plural(extra, 'extra copy', 'extra copies')} in total. ` +
        `Estimate: had every copy after the first been skipped, ${usd(savings)} would not have been spent (cache re-writes of the copies are counted under the rebuild findings).`,
      'Tell the agent to reuse what it has already read instead of reading it again, and to read only the changed range after an edit.',
      dupes.slice(0, 5).map((g) => ({
        label: itemName(g),
        value: `${g.copies} copies, ${tok(g.tokens / g.copies)} tokens each, ${usd(g.wastedCost)}`,
      })),
      [catLabel(top.cat), top.tool, targetName(top.target)],
    );
  }

  // Oversized results: one entry that could have been a fraction of its size.
  const big = analysis.oversized;
  if (big?.n) {
    const fixes = [...new Set(Object.entries(big.byCat).sort((a, b) => b[1] - a[1]).map(([cat]) => HEAVY_FIX[cat] ?? HEAVY_FIX.other))];
    const [top] = big.top;
    push(
      'heavy-results',
      big.savings,
      `${plural(big.n, 'tool result')} over ${tok(big.minTokens)} tokens cost ${usd(big.cost)} (${usd(big.savings)} avoidable)`,
      `Each of these results entered the context whole and was re-sent with every request while it was in the context. ` +
        `Estimate: had each been trimmed to ${tok(big.trimTo)} tokens, ${usd(big.savings)} would have been saved (duplicate copies and cache re-writes are counted under their own findings).`,
      fixes.join(' '),
      big.top.map((o) => ({
        label: itemName(o),
        value: `${tok(o.tokens)} tokens, carried ${plural(o.rode, 'request')}, ${usd(o.cost)}`,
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
      `Context older than ${staleAfter} requests cost ${usd(savings)} to keep re-sending`,
      `An estimated ${usd(staleAll)} of cache-read cost went to content that had been in the conversation for more than ${staleAfter} requests ` +
        `(system prompt, tool definitions and instruction files not counted: a clear loads them again)` +
        (claimed > 0 ? `; ${usd(claimed)} of that is already counted under duplicates and oversized results. ` : '. ') +
        `Estimate: had that old context been cleared or compacted at a task boundary, ${usd(savings)} would have been saved.`,
      'Run /clear between unrelated tasks and /compact with a focus instruction at milestones, so finished work stops riding along.',
      [
        ...cats.slice(0, 4).map(([cat, v]) => ({ label: catLabel(cat), value: usd(v) })),
        ...(longest ? [{ label: 'Longest conversation', value: plural(longest.requests, 'request') }] : []),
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
    const who = mains.length ? 'main session' : 'subagent run';
    const memory = costOf(items.filter((it) => it.cat === 'memory'));
    push(
      'baseline',
      0,
      `System prompt and tool definitions: ${tok(median(sizes))} tokens per ${mains.length ? 'session' : who}, ${usd(cost)} in total (${pct(cost / total)} of spend)`,
      `Before any work starts, a typical ${who} already holds ${tok(median(sizes))} tokens of system prompt and tool definitions, and they are re-sent with every request. ` +
        `Their size is an estimate (the part of the first request no logged item explains). No saving is claimed because the logs do not show which tools went unused.`,
      'Disable MCP servers and plugins you are not using and keep instruction files short; every token here is paid again on every request.',
      [
        { label: `Median baseline (${who}s)`, value: tok(median(sizes)) + ' tokens' },
        // A loop: a long history has more threads than a function call takes arguments.
        { label: 'Largest baseline', value: tok(sizes.reduce((a, b) => Math.max(a, b), 0)) + ' tokens' },
        { label: 'Lifetime cost', value: usd(cost) },
        { label: 'Share of spend', value: pct(cost / total) },
        { label: 'Instructions & memory cost', value: usd(memory) },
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
      `${plural(subs.length, 'subagent run')} paid ${usd(cost)} to load their own system prompt and tools`,
      `Every subagent starts with its own context: ${plural(subs.length, 'run')} carried a baseline of ${tok(median(subs.map((t) => t.baselineTokens)))} tokens (median), ` +
        `${pct(total > 0 ? cost / total : 0)} of spend. Informational: delegation also keeps large results out of the main context, so no saving is claimed.`,
      'Prefer fewer, larger delegations over many small ones, and keep agent definitions lean (few tools, short instructions).',
      [
        { label: 'Subagent runs', value: String(subs.length) },
        { label: 'Median subagent baseline', value: tok(median(subs.map((t) => t.baselineTokens))) + ' tokens' },
        { label: 'Baseline cost in subagents', value: usd(cost) },
        { label: 'Share of spend', value: pct(total > 0 ? cost / total : 0) },
        { label: 'All subagent cost', value: usd(sum(subs, (t) => t.cost)) },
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
      `Thinking is ${pct(share)} of output cost (${usd(thinkingOut)})`,
      `${usd(thinkingOut)} of the ${usd(totals.costByKind.output)} spent on output went to thinking tokens. Informational: how much of it was needed cannot be read from the logs.`,
      'Lower the reasoning effort for routine work and keep the high setting for hard problems.',
      [
        { label: 'Thinking output cost', value: usd(thinkingOut) },
        { label: 'Other output cost', value: usd(totals.costByKind.output - thinkingOut) },
        { label: 'Carrying past thinking', value: usd(sum(thinking, (it) => it.cost - it.costByKind.output)) },
      ],
      [catLabel('thinking')],
    );
  }

  return insights.sort((a, b) => b.savings - a.savings);
}
