// Writes the synthetic Claude Code sessions under demo/claude/projects (the data behind `--demo`).
// Everything is invented: two fictional projects, seeded random lorem filler, a fixed base date.
// Running it twice gives byte-identical files. Usage: node scripts/make-demo-data.js
//
// The files use the on-disk layout and line shapes the parser reads, with only the fields it
// needs. Usage numbers follow from the content: a prompt is the previous prompt plus the previous
// output plus whatever was logged in between, and a cache hit reads exactly the previous prompt.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = Date.UTC(2026, 10, 30); // 2026-11-30T00:00Z
const MIN = 60_000;
const DAY = 86_400_000;
const CPT = 3; // characters per token used to turn text sizes into usage numbers
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
// The system prompt and tool definitions are never written to a transcript; they only show up in
// the token counts of the first request, which is how the report measures the baseline.
const MAIN_BASE = 30_000;
const AGENT_BASE = { Explore: 9_000, 'general-purpose': 14_000 };

// events: [request index, kind, arg]. idle: minutes away before turn k. phases: [request index,
// context size to reach by then]; the session is compacted between phases. first: opening prompt.
const SESSIONS = [
  // (a) marathon: 640 small steps, context climbs to ~170k, one long break at a large context
  { project: 'acme-shop', day: 0, start: 8 * 60 + 40, model: OPUS, ttl: '1h', turns: 46, reqs: 640, peak: 170_000, think: 0.35, idle: { 31: 65 },
    first: 'Split the checkout form into smaller components and keep every test green along the way.',
    events: [[60, 'agent', 'Explore'], [210, 'agent', 'general-purpose'], [380, 'agent', 'Explore'], [520, 'agent', 'Explore']] },
  // (b) a 40k-token generated file read at the start, the lock file read six times
  { project: 'acme-shop', day: 1, start: 9 * 60 + 15, model: OPUS, ttl: '1h', turns: 18, reqs: 240, peak: 160_000, think: 0.3, idle: { 10: 80 },
    first: 'Check the generated schema for the order type and wire up the new fields.',
    events: [[3, 'schema'], [14, 'lock'], [55, 'lock'], [75, 'agent', 'Explore'], [100, 'lock'], [120, 'agent', 'general-purpose'], [140, 'lock'], [185, 'lock'], [205, 'agent', 'Explore'], [225, 'lock']] },
  // (c) a 35k-token test log early on, short cache TTL, two coffee breaks
  { project: 'acme-shop', day: 2, start: 10 * 60 + 5, model: SONNET, ttl: '5m', turns: 20, reqs: 260, peak: 115_000, think: 0.4, idle: { 6: 12, 14: 25 },
    first: 'Run the whole suite and fix whatever is red.',
    events: [[5, 'npmtest'], [80, 'agent', 'Explore'], [180, 'agent', 'general-purpose']] },
  // (g) two compactions
  { project: 'acme-api', day: 2, start: 14 * 60 + 20, model: OPUS, ttl: '1h', turns: 24, reqs: 300, think: 0.45, phases: [[110, 96_000], [225, 108_000], [300, 64_000]],
    first: 'Add cursor pagination to the orders listing, then move invoices over to it.',
    events: [[40, 'agent', 'general-purpose'], [150, 'agent', 'Explore'], [250, 'agent', 'Explore']] },
  // (e) chatty MCP servers
  { project: 'acme-shop', day: 3, start: 9 * 60 + 30, model: SONNET, ttl: '5m', turns: 12, reqs: 150, peak: 92_000, think: 0.4, idle: { 4: 9, 9: 47 }, mcp: ['github', 'postgres'],
    first: 'Check the open issues about discounts and fix the one with the most reports.',
    events: [[20, 'agent', 'Explore'], [70, 'agent', 'Explore'], [110, 'agent', 'general-purpose']] },
  { project: 'acme-shop', day: 3, start: 20 * 60 + 10, model: SONNET, ttl: '1h', turns: 9, reqs: 110, peak: 85_000, think: 0.4, idle: { 5: 13 * 60 }, mcp: ['playwright'],
    first: 'Open the checkout page in the browser and find out why the pay button stays disabled.',
    events: [[15, 'agent', 'Explore'], [60, 'agent', 'general-purpose']] },
  { project: 'acme-api', day: 4, start: 11 * 60, model: HAIKU, ttl: '5m', turns: 10, reqs: 120, peak: 88_000, think: 0.3, idle: { 7: 18 }, mcp: ['postgres'],
    events: [[25, 'agent', 'Explore'], [85, 'agent', 'Explore']] },
  { project: 'acme-shop', day: 4, start: 15 * 60 + 45, model: SONNET, ttl: '1h', turns: 8, reqs: 95, peak: 80_000, think: 0.4, mcp: ['github'],
    events: [[10, 'agent', 'general-purpose'], [50, 'agent', 'Explore']] },
  { project: 'acme-api', day: 5, start: 9 * 60 + 50, model: OPUS, ttl: '1h', turns: 12, reqs: 140, peak: 98_000, think: 0.5, mcp: ['github', 'playwright', 'postgres'],
    events: [[30, 'agent', 'Explore'], [90, 'agent', 'general-purpose']] },
  { project: 'acme-shop', day: 5, start: 16 * 60 + 5, model: SONNET, ttl: '1h', turns: 7, reqs: 80, peak: 74_000, think: 0.4, mcp: ['playwright'], events: [[35, 'agent', 'Explore']] },
  { project: 'acme-api', day: 6, start: 10 * 60 + 25, model: HAIKU, ttl: '5m', turns: 6, reqs: 60, peak: 66_000, think: 0.3, events: [] },
  { project: 'acme-api', day: 6, start: 13 * 60 + 40, model: SONNET, ttl: '1h', turns: 6, reqs: 70, peak: 72_000, think: 0.4, mcp: ['github'], events: [[22, 'agent', 'general-purpose']] },
];

const MAIN_MIX = [['read', 30], ['edit', 24], ['bash', 24], ['grep', 13], ['write', 5], ['web', 2]];
const AGENT_MIX = { Explore: [['read', 50], ['grep', 40], ['glob', 10]], 'general-purpose': [['read', 40], ['grep', 25], ['bash', 30], ['glob', 5]] };

const WORDS = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat'.split(' ');
const FILES = {
  'acme-shop': ['src/cart/CartPage.tsx', 'src/cart/useCart.ts', 'src/cart/totals.ts', 'src/checkout/CheckoutForm.tsx', 'src/checkout/discounts.ts', 'src/checkout/payment.ts', 'src/catalog/ProductGrid.tsx', 'src/catalog/filters.ts', 'src/lib/money.ts', 'src/lib/api.ts', 'src/app/routes.tsx', 'test/cart.test.ts', 'test/checkout.test.ts', 'test/discounts.test.ts', 'docs/checkout.md'],
  'acme-api': ['src/routes/orders.js', 'src/routes/invoices.js', 'src/services/pagination.js', 'src/services/rateLimiter.js', 'src/lib/cursor.js', 'src/db/queries/orders.js', 'src/db/migrate.js', 'src/middleware/auth.js', 'test/orders.test.js', 'test/invoices.test.js', 'test/rateLimiter.test.js', 'docs/api.md'],
};
const PROMPTS = {
  'acme-shop': ['Add a discount code field to the checkout form and apply it to the order total.', 'The cart total is off by one cent for some baskets. Find out why and fix it.', 'Move the price formatting into src/lib/money.ts and use it everywhere.', 'Write tests for the discount rules, including stacked codes.', 'The product grid re-renders on every keystroke in the filter box. Make it stop.', 'Run the whole suite and fix whatever is red.', 'Add a free shipping threshold and show the remaining amount in the cart.', 'Clean up the checkout form: split it into smaller components.', 'Update docs/checkout.md to match the new flow.', 'Check the generated schema for the order type and wire up the new fields.', 'Why is the lock file changing on every install? Look into it.', 'Make the payment step retry once on a network error.', 'Review the diff and point out anything risky before I open the pull request.', 'Write the pull request description.'],
  'acme-api': ['Add cursor pagination to the orders listing.', 'The rate limiter lets bursts through after a restart. Find the bug.', 'Write a migration that adds an index on orders.created_at.', 'The invoices test is flaky on CI. Make it deterministic.', 'Add request ids to every log line in the auth middleware.', 'Document the new cursor parameter in docs/api.md.', 'Profile the orders query and remove the N+1.', 'Return a 429 with a Retry-After header from the rate limiter.', 'Refactor the pagination service so invoices can reuse it.', 'Run the suite and fix the failures.', 'Check open issues for anything related to pagination.', 'Summarise what changed today.'],
};
const COMMANDS = ['npm run lint', 'npm run typecheck', 'git status --short', 'git diff --stat', 'npx vitest run test/cart.test.ts', 'ls src', 'git log --oneline -8', 'npx prettier --check src', 'node scripts/seed.js --dry-run', 'curl -s localhost:3000/health'];
const PATTERNS = ['formatPrice', 'applyDiscount', 'TODO', 'export function', 'orderTotal', 'rateLimit', 'createOrder', 'nextCursor'];
const TASKS = {
  Explore: ['Map the discount flow', 'Find every caller of formatPrice', 'Locate the pagination helpers', 'List the tests that touch the cart', 'Trace how an order is created', 'Find where rate limits are configured'],
  'general-purpose': ['Audit error handling in the payment step', 'Compare the two pagination implementations', 'Check the migration scripts for ordering bugs', 'Review the auth middleware for missing checks'],
};
const MCP = {
  github: [['list_issues', { repo: 'acme/shop', state: 'open' }], ['get_pull_request', { repo: 'acme/shop', number: 42 }], ['search_code', { query: 'applyDiscount repo:acme/shop' }]],
  playwright: [['browser_snapshot', {}], ['browser_navigate', { url: 'http://localhost:3000/checkout' }], ['browser_click', { element: 'Place order button' }]],
  postgres: [['query', { sql: 'select status, count(*) from orders group by status' }], ['list_tables', { schema: 'public' }]],
};

/** mulberry32: a small seeded generator, so the output never depends on the clock or Math.random. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tok = (s) => Math.ceil(s.length / CPT);
const pick = (R, list) => list[(R() * list.length) | 0];
const hex = (R, n) => Array.from({ length: n }, () => ((R() * 16) | 0).toString(16)).join('');

/** Lorem text worth exactly `tokens` tokens. */
function filler(R, tokens) {
  const n = Math.round(tokens) * CPT;
  let s = '';
  while (s.length < n) s += pick(R, WORDS) + (R() < 0.1 ? '\n' : ' ');
  return s.slice(0, n);
}

function weighted(R, mix) {
  let x = R() * mix.reduce((s, m) => s + m[1], 0);
  for (const [kind, w] of mix) if ((x -= w) < 0) return kind;
  return mix[0][0];
}

/** Cut `total` requests into `parts` turns of at least two requests each. */
function split(R, total, parts) {
  const out = Array.from({ length: parts }, () => 2);
  for (let left = total - 2 * parts; left > 0; left--) out[(R() * parts) | 0]++;
  return out;
}

function buildDemo() {
  const T = rng(20261130);
  // Shared texts: the same listing is injected into every session, the same file is read again.
  const TEXT = {
    hook: filler(T, 300), tools: filler(T, 2000), agents: filler(T, 800), skills: filler(T, 6000), claudeMd: filler(T, 1200),
    mcp: { github: filler(T, 2100), playwright: filler(T, 1800), postgres: filler(T, 1100) },
    schema: filler(T, 40_000), lock: filler(T, 5000), testlog: filler(T, 35_000),
  };
  const files = [];
  const threads = [];
  let seq = 0;
  let idleGaps = 0;
  let compactions = 0;

  function thread(o) {
    return { ...o, ttlMs: o.ttl === '1h' ? 60 * MIN : 5 * MIN, lines: [], now: o.start, n: 0, ctx: o.base, pending: 0, cached: 0, last: 0, peak: 0 };
  }
  function put(th, type, body) {
    th.lines.push(JSON.stringify({ type, timestamp: new Date(th.now).toISOString(), ...(th.lines.length ? {} : th.head), ...body }));
  }
  function say(th, text) {
    put(th, 'user', { message: { content: text } });
    th.pending += tok(text);
  }
  function attach(th, attachment, body, renderedRole = 'system') {
    const content = `<system-reminder>\n${body}\n</system-reminder>`;
    put(th, 'attachment', { attachment, rendered: [{ content }], renderedRole });
    th.pending += tok(content);
  }
  function result(th, id, text) {
    put(th, 'user', { message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
    th.pending += tok(text);
  }

  /** One API call. Returns the id of its tool call, if any. */
  function respond(th, { thinking = 0, text = '', call }) {
    const R = th.R;
    th.now += Math.round(th.pace * (1500 + R() * 9000) + thinking * 15);
    const prompt = th.ctx + th.pending;
    const hit = th.n > 0 && th.now - th.last <= th.ttlMs;
    if (th.n > 0 && !hit) idleGaps++;
    const read = hit ? th.cached : 0;
    const input = Math.min(prompt - read, 1 + ((R() * 9) | 0));
    const write = prompt - read - input;
    const content = [];
    if (thinking) content.push({ type: 'thinking', thinking: '', signature: hex(R, 8 + (thinking >> 4)) });
    if (text) content.push({ type: 'text', text });
    let id;
    if (call) {
      id = 'toolu_demo' + (++seq).toString(36).padStart(5, '0');
      content.push({ type: 'tool_use', id, name: call.name, input: call.input });
    }
    const output = thinking + tok(text) + (call ? tok(JSON.stringify(call.input)) : 0);
    const message = {
      id: 'msg_demo' + (++seq).toString(36).padStart(5, '0'),
      model: th.model,
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: write,
        cache_read_input_tokens: read,
        output_tokens: output,
        output_tokens_details: { thinking_tokens: thinking },
        cache_creation: { ephemeral_5m_input_tokens: th.ttl === '5m' ? write : 0, ephemeral_1h_input_tokens: th.ttl === '1h' ? write : 0 },
      },
    };
    // Claude Code writes one line per content block; a sixth of the multi-block responses keep that shape.
    if (content.length > 1 && R() < 0.17) for (const b of content) put(th, 'assistant', { message: { ...message, content: [b] } });
    else put(th, 'assistant', { message: { ...message, content } });
    th.peak = Math.max(th.peak, prompt);
    th.cached = prompt;
    th.ctx = prompt + output;
    th.pending = 0;
    th.last = th.now;
    th.n++;
    return id;
  }

  /** Listings and instructions the harness injects at the start of a session and after a compaction. */
  function memory(th) {
    attach(th, { type: 'hook_success', hookName: 'SessionStart:startup', hookEvent: 'SessionStart' }, TEXT.hook);
    attach(th, { type: 'deferred_tools_delta' }, TEXT.tools);
    attach(th, { type: 'agent_listing_delta' }, TEXT.agents);
    for (const name of Object.keys(TEXT.mcp)) attach(th, { type: 'mcp_instructions_delta', addedNames: [name] }, TEXT.mcp[name]);
    attach(th, { type: 'skill_listing', skillCount: 64 }, TEXT.skills);
    attach(th, { type: 'instructions', files: [{ path: `${th.cwd}/CLAUDE.md`, type: 'Project' }] }, TEXT.claudeMd, 'user');
  }

  function compact(th) {
    const summary = 'This session is being continued from a previous conversation. Summary: ' + filler(th.R, 4200);
    put(th, 'system', { subtype: 'compact_boundary' });
    put(th, 'user', { isCompactSummary: true, message: { content: summary } });
    th.ctx = th.base + tok(summary);
    th.pending = 0;
    th.cached = th.base; // the system prompt and tools are still cached, everything after them is new
    compactions++;
    memory(th);
  }

  /** One tool round trip, sized so the context reaches `peak` at request `until`. */
  function step(th, mix, think, [until, peak], ev) {
    const R = th.R;
    const need = (peak - th.ctx - th.pending) / Math.max(1, until - th.n);
    const size = (mult, cap) => Math.round(Math.min(cap, Math.max(12, (need - 100) * mult * (0.35 + 1.3 * R()))));
    const thinking = R() < think ? Math.round(30 + R() * R() * 380) : 0;
    const text = R() < 0.25 ? filler(R, 8 + R() * 24) : '';
    const path = `${th.cwd}/${pick(R, FILES[th.project])}`;
    const kind = ev ? ev[1] : weighted(R, mix);
    if (kind === 'agent') return spawn(th, ev[2], thinking);
    let call;
    let out;
    let wait = 300 + R() * 2500;
    if (kind === 'schema') [call, out] = [{ name: 'Read', input: { file_path: `${th.cwd}/src/generated/schema.ts` } }, TEXT.schema];
    else if (kind === 'lock') [call, out] = [{ name: 'Read', input: { file_path: `${th.cwd}/package-lock.json` } }, TEXT.lock];
    else if (kind === 'npmtest') [call, out, wait] = [{ name: 'Bash', input: { command: 'npm test' } }, TEXT.testlog, 48_000];
    else if (kind === 'read') [call, out] = [{ name: 'Read', input: { file_path: path } }, filler(R, size(2.2, 6000))];
    else if (kind === 'edit') [call, out] = [{ name: 'Edit', input: { file_path: path, old_string: filler(R, 12 + R() * 33), new_string: filler(R, 15 + R() * 45) } }, `The file ${path} has been updated.`];
    else if (kind === 'bash') [call, out] = [{ name: 'Bash', input: { command: pick(R, COMMANDS) } }, filler(R, size(1.2, 4000))];
    else if (kind === 'grep') [call, out] = [{ name: 'Grep', input: { pattern: pick(R, PATTERNS), path: 'src' } }, filler(R, size(1, 2500))];
    else if (kind === 'glob') [call, out] = [{ name: 'Glob', input: { pattern: pick(R, ['src/**/*.ts', 'test/**/*.test.*', 'src/**/index.*']) } }, filler(R, size(0.5, 800))];
    else if (kind === 'write') [call, out] = [{ name: 'Write', input: { file_path: path, content: filler(R, 120 + R() * 360) } }, `File created successfully at: ${path}`];
    else if (kind === 'web') [call, out] = [{ name: 'WebFetch', input: { url: 'https://docs.example.com/guides/' + pick(R, WORDS), prompt: 'Summarise the relevant section' } }, filler(R, size(2.5, 5000))];
    else {
      const server = pick(R, th.mcp);
      const [tool, input] = pick(R, MCP[server]);
      [call, out] = [{ name: `mcp__${server}__${tool}`, input }, filler(R, 800 + R() * 2700)];
    }
    const id = respond(th, { thinking, text, call });
    th.now += Math.round(wait);
    result(th, id, out);
  }

  /** The parent calls Agent; the subagent runs in its own file and its report comes back as the result. */
  function spawn(parent, type, thinking) {
    const R = parent.R;
    const agentId = 'a' + hex(R, 16);
    const description = pick(R, TASKS[type]);
    const prompt = `${description}. Report file paths and a short summary. ` + filler(R, 90 + R() * 160);
    const callId = respond(parent, { thinking, call: { name: 'Agent', input: { description, prompt, subagent_type: type } } });
    const th = thread({
      R, project: parent.project, cwd: parent.cwd, model: type === 'Explore' ? HAIKU : SONNET, ttl: '5m', base: AGENT_BASE[type], start: parent.now + 400, pace: 0.4,
      head: { sessionId: parent.head.sessionId, cwd: parent.cwd, isSidechain: true, agentId },
    });
    say(th, prompt);
    attach(th, { type: 'hook_additional_context', hookName: 'SubagentStart', hookEvent: 'SubagentStart' }, filler(R, 110));
    const n = 12 + ((R() * 22) | 0);
    const peak = th.base + 4000 + R() * 8000;
    while (th.n < n - 1) step(th, AGENT_MIX[type], 0.25, [n, peak]);
    const report = filler(R, 250 + R() * 600);
    respond(th, { text: report });
    parent.now = th.now + 500;
    result(parent, callId, report);
    const path = `${parent.dir}/${parent.head.sessionId}/subagents/agent-${agentId}`;
    files.push({ path: path + '.jsonl', content: th.lines.join('\n') + '\n' }, { path: path + '.meta.json', content: JSON.stringify({ agentType: type, description }) + '\n' });
    threads.push({ sessionId: parent.head.sessionId, threadId: agentId, isSubagent: true, agentType: type, project: parent.cwd, model: th.model, requests: th.n, peak: th.peak });
  }

  SESSIONS.forEach((spec, idx) => {
    const R = rng(7000 + idx * 131);
    const cwd = '/home/dev/' + spec.project;
    const sessionId = `${hex(R, 8)}-${hex(R, 4)}-4${hex(R, 3)}-a${hex(R, 3)}-${hex(R, 12)}`;
    const th = thread({
      R, project: spec.project, cwd, dir: 'projects/' + cwd.replace(/[^a-zA-Z0-9]/g, '-'), model: spec.model, ttl: spec.ttl, base: MAIN_BASE,
      start: BASE + spec.day * DAY + spec.start * MIN, pace: 1, mcp: spec.mcp, head: { sessionId, cwd },
    });
    const mix = spec.mcp ? [...MAIN_MIX, ['mcp', 9]] : MAIN_MIX;
    const phases = spec.phases ?? [[spec.reqs, spec.peak]];
    const events = [...spec.events];
    const prompts = PROMPTS[spec.project];
    let phase = 0;
    memory(th);
    split(R, spec.reqs, spec.turns).forEach((count, k) => {
      if (k) th.now += Math.round(spec.idle?.[k] ? spec.idle[k] * MIN : 20_000 + R() * (spec.ttl === '5m' ? 180_000 : 600_000));
      if (th.n >= phases[phase][0] && phase < phases.length - 1) {
        compact(th);
        phase++;
      }
      say(th, (!k && spec.first) || prompts[(idx * 5 + k) % prompts.length]);
      for (let i = 1; i < count; i++) step(th, mix, spec.think, phases[phase], events.length && events[0][0] <= th.n ? events.shift() : null);
      respond(th, { thinking: R() < spec.think ? Math.round(40 + R() * 300) : 0, text: filler(R, 50 + R() * 200) });
    });
    files.push({ path: `${th.dir}/${sessionId}.jsonl`, content: th.lines.join('\n') + '\n' });
    threads.push({ sessionId, threadId: 'main', isSubagent: false, agentType: null, project: cwd, model: spec.model, requests: th.n, peak: th.peak });
  });

  return { files, threads, requests: threads.reduce((s, t) => s + t.requests, 0), idleGaps, compactions, bytes: files.reduce((s, f) => s + Buffer.byteLength(f.content), 0) };
}

/**
 * Build the demo in memory.
 * @returns {{files: {path:string, content:string}[], threads: {sessionId:string, threadId:string, isSubagent:boolean, agentType:(string|null), project:string, model:string, requests:number, peak:number}[], requests:number, idleGaps:number, compactions:number, bytes:number}}
 * `path` is relative to demo/claude. `threads` states what a parser should find.
 */
export function buildDemoClaude() {
  return buildDemo();
}

/** Replace `root` with a fresh copy of the demo and return the same summary as buildDemoClaude(). */
export function writeDemoClaude(root) {
  const demo = buildDemo();
  rmSync(root, { recursive: true, force: true });
  for (const f of demo.files) {
    mkdirSync(dirname(join(root, f.path)), { recursive: true });
    writeFileSync(join(root, f.path), f.content);
  }
  return demo;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'demo', 'claude');
  const d = writeDemoClaude(root);
  const sub = d.threads.filter((t) => t.isSubagent).length;
  console.log(`wrote ${d.threads.length - sub} sessions, ${sub} subagent threads, ${d.requests} requests, ${d.idleGaps} idle gaps, ${d.compactions} compactions, ${d.bytes} bytes to ${root}`);
}
