// Flame graph trees built from an Analysis (docs/DATA-MODEL.md section 6).
// Values live on the leaves; every parent is the sum of its children.
import { CATS } from './engine.js';

const LABELS = Object.fromEntries(CATS);
const CAUSE_LIMIT = 40;
const SESSION_LIMIT = 60;
const THREAD_LIMIT = 40;
const TURN_LIMIT = 80;
const NAME_MAX = 60;

export const catLabel = (id) => LABELS[id] ?? id;

const cut = (s, max = NAME_MAX) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

/** Short display name of a target: file paths keep their last two segments. */
export function targetName(target) {
  const t = String(target ?? '');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return cut(t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''));
  if (/[/\\]/.test(t) && !/\s/.test(t)) return cut(t.split(/[/\\]+/).filter(Boolean).slice(-2).join('/'));
  return cut(t);
}

/** Name of a project node in the session tree. */
export const projectName = (project) => targetName(project) || '(no project)';

function localDay(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const blank = (n, c, d) => ({ n, c, d, v: 0, t: 0, x: 0, k: { fresh: 0, carry: 0, rebuild: 0, output: 0 }, kids: null, fold: 0 });

function child(parent, key, n, c, d) {
  parent.kids ??= new Map();
  let node = parent.kids.get(key);
  if (!node) parent.kids.set(key, (node = blank(n, c, d)));
  return node;
}

function addTo(node, v, t, k, x = 0) {
  node.v += v;
  node.t += t;
  node.x += x;
  node.k.fresh += k.fresh;
  node.k.carry += k.carry;
  node.k.rebuild += k.rebuild;
  node.k.output += k.output;
}

/**
 * Turn the working tree into contract Nodes: children largest first, at most `limits[depth]`
 * of them (the smallest are folded into a last '(N more)' node), parents summed from children.
 */
function finish(node, limits, withCount, depth = 0) {
  let kids = node.kids ? [...node.kids.values()] : [];
  // A single unnamed child adds a level without information: the parent takes its place.
  while (kids.length === 1 && kids[0].n === '') {
    const only = kids[0];
    if (!only.kids) {
      addTo(node, only.v, only.t, only.k, only.x);
      kids = [];
    } else kids = [...only.kids.values()];
  }
  const out = { n: node.n, v: node.v, t: node.t, c: node.c, k: node.k };
  if (kids.length) {
    const ch = kids
      .map((kid) => finish(kid.n === '' ? { ...kid, n: '(other)' } : kid, limits, withCount, depth + 1))
      .sort((a, b) => a.fold - b.fold || b.v - a.v);
    const limit = limits[depth] ?? Infinity;
    if (ch.length > limit) {
      const rest = ch.splice(limit - 1);
      const more = blank(`(${rest.length} more)`, node.c, `${rest.length} smaller entries`);
      for (const r of rest) addTo(more, r.v, r.t, r.k, r.x ?? 0);
      const folded = { n: more.n, v: more.v, t: more.t, c: more.c, k: more.k, d: more.d, fold: 1 };
      if (withCount && more.x) folded.x = more.x;
      ch.push(folded);
    }
    const sum = blank();
    for (const c of ch) addTo(sum, c.v, c.t, c.k, c.x ?? 0);
    out.v = sum.v;
    out.t = sum.t;
    out.k = sum.k;
    node.x = sum.x;
    out.ch = ch;
  }
  if (withCount && node.x) out.x = node.x;
  if (node.d) out.d = node.d;
  out.fold = node.fold;
  return out;
}

/** Drop the working `fold` marker from the finished tree. */
function strip(node) {
  delete node.fold;
  if (node.ch) node.ch.forEach(strip);
  return node;
}

function causeTree(analysis) {
  const root = blank('Total', 'root');
  for (const it of analysis.items) {
    const cat = child(root, it.cat, catLabel(it.cat), it.cat);
    const tool = child(cat, it.tool, it.tool, it.cat);
    const name = targetName(it.target);
    const target = child(tool, it.target, name, it.cat, name !== it.target ? it.target : undefined);
    addTo(target, it.cost, it.tokens, it.costByKind, it.n);
  }
  return strip(finish(root, [CAUSE_LIMIT, CAUSE_LIMIT, CAUSE_LIMIT], true));
}

function sessionTree(analysis) {
  const sessionKey = (th) => th.source + '\u0001' + th.sessionId;
  const bySession = new Map();
  for (const th of analysis.threads) {
    let s = bySession.get(sessionKey(th));
    if (!s) bySession.set(sessionKey(th), (s = { cost: 0, firstTs: th.firstTs, title: '' }));
    s.cost += th.cost;
    if (th.firstTs < s.firstTs) s.firstTs = th.firstTs;
    if (!th.isSubagent || !s.title) s.title = th.title || s.title;
  }
  const shown = new Set(
    [...bySession.entries()]
      .sort((a, b) => b[1].cost - a[1].cost)
      .slice(0, SESSION_LIMIT)
      .map((e) => e[0]),
  );

  const root = blank('Total', 'root');
  const folded = new Map();
  for (const th of analysis.threads) {
    const name = projectName(th.project);
    const project = child(root, th.project, name, 'root', name !== th.project ? th.project : undefined);
    const key = sessionKey(th);
    if (!shown.has(key)) {
      const more = child(project, '\u0000more', '', 'root');
      more.fold = 1;
      let ids = folded.get(more);
      if (!ids) folded.set(more, (ids = new Set()));
      ids.add(key);
      more.n = `(${ids.size} more)`;
      more.d = `${ids.size} smaller sessions`;
      for (const turn of th.turns) for (const cat in turn.costByCat) addTo(more, turn.costByCat[cat], turn.tokensByCat[cat], turn.kindsByCat[cat]);
      continue;
    }
    const s = bySession.get(key);
    const session = child(project, key, `${cut(s.title || th.sessionId, 47)} · ${localDay(s.firstTs)}`, 'root', `session ${th.sessionId}`);
    const thread = child(session, th.threadId, th.isSubagent ? `agent: ${th.agentType ?? 'subagent'}` : 'main', 'root');
    for (const turn of th.turns) {
      const t = child(thread, turn.idx, cut(`#${turn.idx + 1} ${turn.title}`.trim()), 'root');
      for (const cat in turn.costByCat) {
        addTo(child(t, cat, catLabel(cat), cat), turn.costByCat[cat], turn.tokensByCat[cat], turn.kindsByCat[cat]);
      }
    }
  }
  return strip(finish(root, [CAUSE_LIMIT, Infinity, THREAD_LIMIT, TURN_LIMIT], false));
}

function modelTree(analysis) {
  const root = blank('Total', 'root');
  // Per-thread rows by serving model, not analysis.items: an item's model is only the one that first
  // added it, and a model's subtree must be what the requests it served cost (totals.costByModel).
  for (const th of analysis.threads) {
    const who = th.isSubagent ? `subagent: ${th.agentType ?? 'unknown'}` : 'main';
    for (const r of th.byModel ?? []) {
      const model = child(root, r.model, r.model || '(unknown model)', 'root');
      addTo(child(child(model, who, who, 'root'), r.cat, catLabel(r.cat), r.cat), r.cost, r.tokens, r.costByKind, r.n);
    }
  }
  return strip(finish(root, [CAUSE_LIMIT, CAUSE_LIMIT], true));
}

/**
 * The three trees of the report.
 * @returns {{id:string, label:string, root:object}[]}
 */
export function buildTrees(analysis) {
  return [
    { id: 'cause', label: 'What filled the context', root: causeTree(analysis) },
    { id: 'session', label: 'Sessions and turns', root: sessionTree(analysis) },
    { id: 'model', label: 'Models and agents', root: modelTree(analysis) },
  ];
}
