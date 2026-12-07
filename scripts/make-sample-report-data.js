#!/usr/bin/env node
// Dev tool: writes test/fixtures/report-data.sample.json, a synthetic ReportData (docs/DATA-MODEL.md
// section 6) to develop the HTML report against. Everything here is invented; nothing comes from a
// real transcript. Output is deterministic: fixed seed, fixed clock.
import { writeFileSync } from 'node:fs';

let seed = 20261207;
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a, b) => a + rnd() * (b - a);
const int = (a, b) => Math.floor(between(a, b + 1));
// Skewed pick: early entries of a list are chosen far more often, like real file access.
const skewed = (arr) => arr[Math.min(arr.length - 1, Math.floor(arr.length * rnd() ** 2.2))];

const CATS = {
  baseline: 'System prompt & tool definitions',
  memory: 'Instructions & memory',
  user: 'Your prompts',
  file: 'File reads & edits',
  shell: 'Shell output',
  search: 'Search results',
  web: 'Web',
  mcp: 'MCP tools',
  subagent: 'Subagent reports',
  skill: 'Skills & commands',
  hook: 'Hooks & reminders',
  image: 'Images',
  other: 'Other tools',
  compact: 'Compaction summaries',
  unlogged: 'Unlogged context',
  thinking: 'Model thinking',
  text: 'Model replies',
  call: 'Tool calls written by the model',
};
const OUTPUT_CATS = new Set(['thinking', 'text', 'call']);

// [share of a turn's cost, chance the category shows up in a turn]
const CAT_MIX = {
  baseline: [0.09, 1], memory: [0.05, 1], user: [0.02, 1], file: [0.27, 0.95], shell: [0.14, 0.8],
  search: [0.05, 0.5], web: [0.04, 0.12], mcp: [0.08, 0.28], subagent: [0.06, 0.4], skill: [0.03, 0.12],
  hook: [0.02, 0.4], image: [0.03, 0.06], other: [0.01, 0.12], compact: [0.03, 0.08], unlogged: [0.03, 0.3],
  thinking: [0.07, 0.85], text: [0.04, 1], call: [0.06, 0.85],
};

const PROJECTS = [
  { path: '/home/dev/acme-shop', weight: 0.5, dirs: ['src/checkout', 'src/catalog', 'src/api/routes', 'test/checkout'] },
  { path: '/home/dev/acme-shop-mobile', weight: 0.25, dirs: ['app/screens', 'app/components', 'app/state'] },
  { path: '/home/dev/acme-billing', weight: 0.17, dirs: ['internal/invoice', 'internal/ledger', 'cmd/worker'] },
  { path: '/home/dev/acme-docs', weight: 0.08, dirs: ['guides', 'reference'] },
];
const FILE_NAMES = ['cart', 'payment-webhook', 'discounts', 'orders', 'search-index', 'inventory', 'session', 'tax-rules', 'shipping', 'refunds'];
const EXT = { '/home/dev/acme-shop': '.ts', '/home/dev/acme-shop-mobile': '.tsx', '/home/dev/acme-billing': '.go', '/home/dev/acme-docs': '.md' };
for (const p of PROJECTS) {
  // The lockfile comes first so the skewed pick makes it the classic oversized read.
  p.files = [`${p.path}/pnpm-lock.yaml`, `${p.path}/package.json`];
  for (const d of p.dirs) for (const f of FILE_NAMES) p.files.push(`${p.path}/${d}/${f}${EXT[p.path]}`);
}

const COMMANDS = [
  'pnpm test --filter checkout', 'cat coverage/lcov.info', 'git diff main...HEAD', 'npx tsc --noEmit',
  'docker compose logs api --tail 400', 'pnpm install', 'git log --oneline -40', 'pnpm lint',
  'rg -n "applyDiscount" src', 'ls -la src/checkout', 'curl -s localhost:3000/health',
  // Untrusted text on purpose: the report must show this as text, never run it.
  '<img src=x onerror=alert(1)>',
  'git status', 'node scripts/seed-db.js --reset', 'pnpm build',
];
const TARGETS = {
  search: { Grep: ['applyDiscount', 'TODO|FIXME', 'useCart\\(', 'webhookSecret', 'class .*Repository'], Glob: ['**/*.spec.ts', 'src/**/*.ts', 'app/**/*.tsx'], LS: ['src', 'src/checkout'] },
  web: { WebFetch: ['https://docs.payments.example/webhooks/signatures', 'https://docs.payments.example/api/refunds', 'https://kb.acme.example/runbooks/checkout'], WebSearch: ['idempotency key retry best practice', 'react native flatlist performance'] },
  mcp: { playwright: ['browser_snapshot', 'browser_navigate', 'browser_click'], github: ['list_pull_requests', 'pull_request_read', 'search_code'], postgres: ['query'] },
  subagent: { Agent: ['Explore: map the checkout module', 'general-purpose: find every caller of applyDiscount', 'code-reviewer: review the working diff'] },
  skill: { Skill: ['frontend-design', 'commit', 'security-review'] },
  hook: { 'system-reminder': ['todo list reminder', 'file changed on disk'], 'PostToolUse hook': ['eslint --fix', 'prettier --check'] },
  image: { Read: ['screenshots/checkout-error.png', 'screenshots/cart-mobile.png'] },
  other: { TodoWrite: ['todo list'], NotebookEdit: ['analysis/funnel.ipynb'] },
  memory: { 'CLAUDE.md': ['project CLAUDE.md', 'user CLAUDE.md'], 'AGENTS.md': ['AGENTS.md'], 'skill listing': ['available skills'], 'MCP instructions': ['playwright', 'github'] },
  user: { prompt: [''] },
  baseline: { 'Claude Code': [''], 'Codex CLI': [''] },
  compact: { summary: [''] },
  unlogged: { unlogged: [''] },
  thinking: { thinking: [''] },
  text: { text: [''] },
};
const PROMPTS = [
  'Fix the flaky checkout test in cart.spec', 'Add retry with backoff to the payment webhook', 'Why is the search index rebuild so slow',
  'Migrate discounts to the new tax rules', 'Review my diff before I open the PR', 'Write a seed script for the staging database',
  'The cart badge shows the wrong count on Android', 'Refactor the order routes into a router module', 'Add an invoice PDF export to the worker',
  'Explain how refunds flow through the ledger', 'Update the runbook for checkout incidents', 'Find out why the build fails on CI only',
  'Add pagination to the orders screen', 'Remove the dead feature flag code', 'Upgrade the lockfile and fix what breaks',
  // Tries to close the data script tag; renderReport must escape it. Also carries a U+2028.
  'Rename </script><script>alert(2)</script> everywhere\u2028and tidy imports',
  'Speed up the inventory sync job', 'Add dark mode to the settings screen', 'Draft release notes from the last 30 commits', 'Make shipping estimates cacheable',
];
const TURN_TITLES = [
  'look at the failing test first', 'now apply the fix', 'run the whole suite', 'that broke the mobile build, check it', 'ok commit it',
  'also update the docs', 'why did that take so long', 'try the other approach', 'revert the last change', 'add a test for the edge case',
];

const DAY0 = Date.UTC(2026, 10, 30); // 2026-11-30
const DAY_MS = 86400000;
const UNIT = 10000; // costs are kept as integers of $0.0001 so that a parent is exactly the sum of its children
const zeroKinds = () => ({ fresh: 0, carry: 0, rebuild: 0, output: 0 });

function kindsFor(cat, units) {
  const k = zeroKinds();
  if (OUTPUT_CATS.has(cat)) {
    k.output = Math.round(units * between(0.45, 0.7));
    k.rebuild = Math.round(units * between(0.01, 0.04));
  } else {
    k.fresh = Math.round(units * (cat === 'baseline' ? 0.03 : between(0.06, 0.2)));
    k.rebuild = Math.round(units * between(0.03, 0.13));
  }
  k.carry = units - k.fresh - k.rebuild - k.output;
  return k;
}

function pickTool(cat, project, source) {
  if (cat === 'file') {
    const tool = source === 'codex' ? (rnd() < 0.7 ? 'read_file' : 'apply_patch') : rnd() < 0.62 ? 'Read' : rnd() < 0.66 ? 'Edit' : 'Write';
    return [tool, skewed(project.files)];
  }
  if (cat === 'shell') return [source === 'codex' ? 'exec_command' : 'Bash', skewed(COMMANDS)];
  if (cat === 'call') {
    const tool = ['Write', 'Edit', 'Bash', 'Agent'][Math.floor(rnd() ** 1.6 * 4)];
    return [tool, tool === 'Bash' ? skewed(COMMANDS) : tool === 'Agent' ? skewed(TARGETS.subagent.Agent) : skewed(project.files)];
  }
  if (cat === 'baseline') return [source === 'codex' ? 'Codex CLI' : 'Claude Code', ''];
  const tools = Object.keys(TARGETS[cat]);
  const tool = skewed(tools);
  return [tool, skewed(TARGETS[cat][tool])];
}

// One atom = one (thread, turn, category, tool, target) slice of cost. Every tree, table and total
// below is an aggregation of the same atoms, so the numbers agree with each other like the real pipeline's.
const atoms = [];
const sessions = [];
for (let s = 0; s < 20; s++) {
  let r = rnd();
  const project = PROJECTS.find((p) => (r -= p.weight) < 0) || PROJECTS[0];
  const source = s % 5 === 3 ? 'codex' : 'claude';
  const mainModel = source === 'codex' ? 'gpt-6.2-codex' : rnd() < 0.65 ? 'claude-opus-5-5' : 'claude-sonnet-5';
  const day = s % 7;
  const firstTs = DAY0 + day * DAY_MS + int(13, 21) * 3600000 + int(0, 59) * 60000;
  const size = Math.exp(between(0.6, 3.6)); // dollars: a few small sessions, a couple of very long ones
  const subagents = source === 'codex' ? 0 : [0, 0, 1, 1, 2, 3][int(0, 5)];
  const session = {
    project: project.path, sessionId: `sess-${(s + 1).toString().padStart(2, '0')}-${Math.floor(rnd() * 0xffffff).toString(16).padStart(6, '0')}`,
    title: PROMPTS[s], source, firstTs, lastTs: firstTs + Math.round(size * between(4, 9)) * 60000, day,
    requests: 0, subagents, models: new Set([mainModel]), peakContext: Math.round(Math.min(940000, 38000 + size * between(6000, 16000))),
  };
  sessions.push(session);
  const threads = [{ id: 'main', label: 'main', agentType: null, model: mainModel, turns: int(2, 4), scale: 1 }];
  for (let a = 0; a < subagents; a++) {
    const agentType = ['Explore', 'general-purpose', 'code-reviewer'][int(0, 2)];
    threads.push({ id: `agent-${a + 1}`, label: `agent: ${agentType}`, agentType, model: rnd() < 0.7 ? 'claude-haiku-5' : mainModel, turns: 1, scale: between(0.05, 0.22) });
  }
  for (const th of threads) {
    session.models.add(th.model);
    for (let turn = 0; turn < th.turns; turn++) {
      const turnTitle = turn === 0 ? session.title : TURN_TITLES[int(0, TURN_TITLES.length - 1)];
      const turnCost = (size * th.scale * between(0.5, 1.5)) / th.turns;
      session.requests += int(6, 38);
      for (const [cat, [share, chance]] of Object.entries(CAT_MIX)) {
        if (rnd() > chance) continue;
        if (cat === 'subagent' && (subagents === 0 || th.agentType)) continue;
        if (th.agentType && ['compact', 'image', 'skill', 'web'].includes(cat)) continue;
        const pieces = cat === 'file' ? int(2, 4) : cat === 'shell' || cat === 'call' ? int(1, 3) : cat === 'search' || cat === 'mcp' ? int(1, 2) : 1;
        for (let p = 0; p < pieces; p++) {
          const [tool, target] = pickTool(cat, project, source);
          const heavy = /pnpm-lock|lcov\.info|browser_snapshot/.test(target) ? 3.2 : 1;
          const units = Math.max(1, Math.round((turnCost * share * heavy * Math.exp(between(-0.9, 0.9)) * UNIT) / pieces));
          atoms.push({
            project: project.path, session, thread: th, turn, turnTitle, cat, tool, target, model: th.model,
            units, k: kindsFor(cat, units), tokens: Math.round((units / UNIT) * between(9000, 60000)), n: int(1, 4),
          });
        }
      }
    }
  }
}

const addKinds = (a, b) => { for (const key in b) a[key] += b[key]; return a; };
const money = (units) => units / UNIT;
const kindsOut = (k) => ({ fresh: money(k.fresh), carry: money(k.carry), rebuild: money(k.rebuild), output: money(k.output) });
const dateLabel = (ts) => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Build a Node tree from the atoms. `levels` maps an atom to [name, category, detail] per depth. */
function buildTree(rootName, levels, maxChildren = 40) {
  const root = { n: rootName, c: 'root', units: 0, t: 0, k: zeroKinds(), x: 0, kids: new Map() };
  for (const a of atoms) {
    let node = root;
    const path = levels(a).filter(Boolean);
    for (let depth = 0; ; depth++) {
      node.units += a.units; node.t += a.tokens; node.x += a.n; addKinds(node.k, a.k);
      if (depth === path.length) break;
      const [name, c, d] = path[depth];
      if (!node.kids.has(name)) node.kids.set(name, { n: name, c: c || node.c, d, units: 0, t: 0, k: zeroKinds(), x: 0, kids: new Map() });
      node = node.kids.get(name);
    }
  }
  const finish = (node) => {
    const out = { n: node.n, v: money(node.units), t: node.t, c: node.c, k: kindsOut(node.k) };
    if (node.x > 1) out.x = node.x;
    if (node.d) out.d = node.d;
    let kids = [...node.kids.values()].sort((a, b) => b.units - a.units);
    if (kids.length > maxChildren) {
      const rest = kids.slice(maxChildren);
      const fold = { n: `(${rest.length} more)`, c: node.c, units: 0, t: 0, k: zeroKinds(), x: 0, kids: new Map() };
      for (const r of rest) { fold.units += r.units; fold.t += r.t; fold.x += r.x; addKinds(fold.k, r.k); }
      kids = [...kids.slice(0, maxChildren), fold];
    }
    if (kids.length) out.ch = kids.map(finish);
    return out;
  };
  return finish(root);
}

const sessionName = (s) => `${dateLabel(s.firstTs)}  ${s.title}`;
const trees = [
  {
    id: 'cause', label: 'What filled the context',
    root: buildTree('All context', (a) => [
      [CATS[a.cat], a.cat],
      [a.tool, a.cat],
      a.target && [a.target, a.cat, `${a.tool} result, carried in ${a.session.source === 'codex' ? 'Codex CLI' : 'Claude Code'} sessions`],
    ]),
  },
  {
    id: 'session', label: 'Sessions and turns',
    root: buildTree('All sessions', (a) => [
      [a.project, 'root'],
      [sessionName(a.session), 'root', `${a.session.requests} requests, peak context ${Math.round(a.session.peakContext / 1000)}k tokens`],
      [a.thread.label, 'root', a.thread.agentType ? `Subagent of type ${a.thread.agentType}, model ${a.thread.model}` : `Main conversation, model ${a.thread.model}`],
      [`#${a.turn + 1} ${a.turnTitle}`, 'root'],
      [CATS[a.cat], a.cat],
    ], 60),
  },
  {
    id: 'model', label: 'Models and agents',
    root: buildTree('All models', (a) => [
      [a.model, 'root'],
      [a.thread.agentType ? `subagent: ${a.thread.agentType}` : 'main', 'root'],
      [CATS[a.cat], a.cat],
    ]),
  },
];

const total = atoms.reduce((sum, a) => sum + a.units, 0);
const totalKinds = atoms.reduce((k, a) => addKinds(k, a.k), zeroKinds());
const sumBy = (keyOf) => {
  const m = {};
  for (const a of atoms) m[keyOf(a)] = (m[keyOf(a)] || 0) + a.units;
  return Object.fromEntries(Object.entries(m).sort((x, y) => y[1] - x[1]).map(([key, units]) => [key, money(units)]));
};
const costByCat = sumBy((a) => a.cat);
const costOf = (filter) => atoms.filter(filter).reduce((sum, a) => sum + a.units, 0);

const days = [];
for (let d = 0; d < 7; d++) {
  const mine = atoms.filter((a) => a.session.day === d);
  days.push({
    day: new Date(DAY0 + d * DAY_MS).toISOString().slice(0, 10),
    cost: money(mine.reduce((sum, a) => sum + a.units, 0)),
    costByKind: kindsOut(mine.reduce((k, a) => addKinds(k, a.k), zeroKinds())),
    requests: sessions.filter((s) => s.day === d).reduce((sum, s) => sum + s.requests, 0),
  });
}

const sessionRows = sessions.map((s) => ({
  project: s.project, sessionId: s.sessionId, title: s.title, source: s.source, firstTs: s.firstTs, lastTs: s.lastTs,
  requests: s.requests, cost: money(costOf((a) => a.session === s)), peakContext: s.peakContext, subagents: s.subagents, models: [...s.models],
})).sort((a, b) => b.cost - a.cost);

// Rate-limit snapshots: a short window that fills and resets, and a weekly window that climbs.
const limits = [];
let primary = 4, secondary = 11;
for (let i = 0; i < 64; i++) {
  const ts = DAY0 + 13 * 3600000 + Math.round(i * 2.55 * 3600000);
  const hour = new Date(ts).getUTCHours();
  const active = hour >= 7 && hour <= 22;
  primary = active ? Math.min(100, primary + between(6, 31)) : 0;
  if (primary >= 100 || rnd() < 0.18) primary = active ? between(2, 12) : 0;
  secondary = Math.min(97, secondary + (active ? between(0.6, 2.6) : 0));
  limits.push({ ts, source: 'codex', primaryPct: Math.round(primary * 10) / 10, secondaryPct: Math.round(secondary * 10) / 10 });
}

const usd = (units) => `$${money(units).toFixed(2)}`;
const pct = (units) => `${((100 * units) / total).toFixed(1)}%`;
const top = sessionRows[0];
const topSession = sessions.find((s) => s.sessionId === top.sessionId);
const lockfile = `${PROJECTS[0].path}/pnpm-lock.yaml`;
const lockUnits = costOf((a) => a.target === lockfile && a.tool === 'Read');
const lcovUnits = costOf((a) => a.target === 'cat coverage/lcov.info');
const snapshotUnits = costOf((a) => a.target === 'browser_snapshot');
const heavyUnits = Math.round((lockUnits + lcovUnits + snapshotUnits) * 0.8);
const idleUnits = Math.round(totalKinds.rebuild * 0.62);
const prefixUnits = Math.round(totalKinds.rebuild * 0.17);
const staleUnits = Math.round(costOf((a) => a.session === topSession) * 0.31);
const dupeUnits = Math.round(costOf((a) => a.cat === 'file' && a.n > 2) * 0.24);
const baselineUnits = Math.round(costByCat.baseline * UNIT);
const subagentUnits = costOf((a) => a.thread.agentType);
const thinkingUnits = Math.round(costByCat.thinking * UNIT);
const insight = (id, severity, title, detail, fix, savings, evidence, focus) => ({
  id, severity, title, detail, fix, savings: money(savings), savingsShare: savings / total, evidence, ...(focus && { focus }),
});
const insights = [
  insight('heavy-results', 'high', `3 large tool results cost ${usd(lockUnits + lcovUnits + snapshotUnits)} to carry around`,
    'A lockfile read, a coverage dump and browser snapshots stayed in the context for hundreds of requests. Each later request paid to read them from the cache again.',
    'Read lockfiles and coverage reports with a filter (rg, head, jq) instead of whole. Ask for a browser snapshot only of the element you need.',
    heavyUnits, [
      { label: 'pnpm-lock.yaml (Read)', value: usd(lockUnits) },
      { label: 'cat coverage/lcov.info', value: usd(lcovUnits) },
      { label: 'playwright browser_snapshot', value: usd(snapshotUnits) },
      { label: 'Largest single result', value: '61.4k tokens' },
    ], { tree: 'cause', path: [CATS.file, 'Read', lockfile] }),
  insight('stale-context', 'high', `${usd(staleUnits)} went to context that was more than 100 requests old`,
    `The longest session kept everything it had read since the first prompt. By the end, ${pct(staleUnits)} of the period's cost was old tool output riding along.`,
    'Start a new session when the task changes, or run /compact once a subtask is finished.',
    staleUnits, [
      { label: 'Session', value: top.title },
      { label: 'Requests', value: String(top.requests) },
      { label: 'Peak context', value: `${Math.round(top.peakContext / 1000)}k tokens` },
      { label: 'Compactions', value: '0' },
    ], { tree: 'session', path: [top.project, sessionName(topSession), 'main'] }),
  insight('idle-rebuilds', 'medium', `41 breaks longer than the cache lifetime cost ${usd(idleUnits)}`,
    'After a pause the prompt cache had expired, so the next request wrote the whole context to the cache again at the write price.',
    'After a long break, start a fresh session instead of continuing a large one, or compact first so there is less to rewrite.',
    idleUnits, [
      { label: 'Rebuilds after a pause', value: '41' },
      { label: 'Median pause', value: '23 min' },
      { label: 'Largest rebuild', value: '412k tokens' },
      { label: 'Cache lifetime in use', value: '5 min' },
    ]),
  insight('duplicates', 'medium', `The same files were read again ${usd(dupeUnits)} worth`,
    'Identical file contents entered one conversation two or more times. Every copy after the first is carried at full size.',
    'Tell the agent which files are already in context, and prefer an edit over a second full read after a small change.',
    dupeUnits, [
      { label: 'Duplicate groups', value: '27' },
      { label: 'Most repeated', value: 'src/checkout/cart.ts (6 copies)' },
      { label: 'Tokens in extra copies', value: '318k' },
    ], { tree: 'cause', path: [CATS.file, 'Read', `${PROJECTS[0].path}/src/checkout/cart.ts`] }),
  insight('baseline', 'medium', `System prompt and tool definitions cost ${usd(baselineUnits)} (${pct(baselineUnits)})`,
    'Every request starts with the system prompt and the definitions of every enabled tool. Three MCP servers add tool definitions to each request whether or not they are used.',
    'Disable MCP servers a project does not use. Their tool definitions are sent with every request.',
    Math.round(baselineUnits * 0.3), [
      { label: 'Baseline per request', value: '21.8k tokens' },
      { label: 'MCP servers enabled', value: '3' },
      { label: 'MCP tools called', value: '7 of 54' },
    ], { tree: 'cause', path: [CATS.baseline] }),
  insight('subagent-overhead', 'low', `Subagents cost ${usd(subagentUnits)}, mostly their own startup context`,
    'Each subagent starts with its own system prompt and instructions before doing any work. Short subagent runs are dominated by that fixed part.',
    'Use a subagent for searches that would otherwise flood the main context; for a one-file question, read the file directly.',
    Math.round(subagentUnits * 0.25), [
      { label: 'Subagent runs', value: String(sessions.reduce((sum, s) => sum + s.subagents, 0)) },
      { label: 'Median run', value: '9 requests' },
    ], { tree: 'model', path: ['claude-haiku-5', 'subagent: Explore'] }),
  insight('prefix-rebuilds', 'low', `The cache prefix changed 12 times mid-session: ${usd(prefixUnits)}`,
    'Something near the start of the context changed between two requests, so the cache could not be reused from that point on.',
    'Avoid switching models or toggling MCP servers in the middle of a session.',
    prefixUnits, [
      { label: 'Prefix changes', value: '12' },
      { label: 'After a model switch', value: '5' },
    ], { tree: 'session', path: [top.project, sessionName(topSession), 'main', '#99 turn folded away'] }),
  insight('thinking', 'low', `Model thinking cost ${usd(thinkingUnits)} (${pct(thinkingUnits)})`,
    'Thinking is billed as output and then carried as context like everything else. This is informational: nothing here looks wasteful.',
    'No action needed. Lower the thinking budget only for routine edits.',
    0, [{ label: 'Share of output cost', value: `${((100 * thinkingUnits) / Math.max(1, totalKinds.output)).toFixed(0)}%` }],
    { tree: 'cause', path: [CATS.thinking] }),
].sort((a, b) => b.savings - a.savings);

const avoidableUnits = Math.min(total, heavyUnits + staleUnits + idleUnits + dupeUnits);
// Raw usage sums implied by the kinds at rough list prices; only their order of magnitude matters here.
const tokens = {
  input: Math.round((totalKinds.fresh / UNIT) * 0.25 / 5e-6),
  cacheRead: Math.round(totalKinds.carry / UNIT / 0.5e-6),
  cacheWrite: Math.round(((totalKinds.fresh / UNIT) * 0.75 + totalKinds.rebuild / UNIT) / 6.25e-6),
  output: Math.round(totalKinds.output / UNIT / 25e-6),
};

const data = {
  meta: {
    tool: 'tokenflame', version: '0.1.0', generatedAt: '2026-12-07T06:00:00.000Z', sources: ['claude', 'codex'],
    // Noon to noon, so the period reads Nov 30 to Dec 7 in every time zone.
    since: DAY0 + DAY_MS / 2, until: DAY0 + 7.5 * DAY_MS, redacted: false, demo: true,
    priceNote: 'Dollar figures are API-equivalent cost at public list prices. On a subscription you do not pay this amount, but it tracks how fast a limit burns.',
  },
  totals: {
    cost: money(total), costByKind: kindsOut(totalKinds), tokens,
    requests: sessions.reduce((sum, s) => sum + s.requests, 0), sessions: sessions.length,
    threads: sessions.reduce((sum, s) => sum + 1 + s.subagents, 0), subagentThreads: sessions.reduce((sum, s) => sum + s.subagents, 0),
    cacheHitRate: tokens.cacheRead / (tokens.input + tokens.cacheRead + tokens.cacheWrite),
    firstTs: Math.min(...sessions.map((s) => s.firstTs)), lastTs: Math.max(...sessions.map((s) => s.lastTs)),
    costByModel: sumBy((a) => a.model), costByCat,
    avoidableCost: money(avoidableUnits), avoidableShare: avoidableUnits / total,
  },
  trees, insights, sessions: sessionRows, days, limits,
  cats: Object.fromEntries(Object.entries(CATS).map(([id, label]) => [id, { label }])),
  warnings: [
    "unknown model 'gpt-6.2-codex' priced as gpt-6.2",
    '3 unreadable lines were skipped in 2 transcript files',
  ],
};

const out = new URL('../test/fixtures/report-data.sample.json', import.meta.url);
writeFileSync(out, JSON.stringify(data) + '\n');
const count = (n) => 1 + (n.ch || []).reduce((sum, c) => sum + count(c), 0);
console.log(`wrote ${out.pathname}: $${data.totals.cost.toFixed(2)}, ${atoms.length} atoms, nodes per tree: ${trees.map((t) => `${t.id} ${count(t.root)}`).join(', ')}`);
