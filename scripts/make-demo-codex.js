// Writes the synthetic Codex sessions under demo/codex/sessions (the data behind `--demo`).
// Everything is invented: a fictional project, seeded random filler, a fixed base date.
// Running it twice gives byte-identical files. Usage: node scripts/make-demo-codex.js
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = Date.UTC(2026, 10, 30); // 2026-11-30T00:00Z
const DAY = 86_400_000;
const PROJECT = '/home/dev/acme-api';
// The newest Codex model with a published price in src/pricing.js, so the demo runs without a pricing note.
const MODEL = 'gpt-5.3-codex';
// The system prompt and tool definitions are not spelled out in the files; their size only
// shows up in the token counts, which is how the report measures the baseline.
const BASELINE_TOKENS = 11_400;
const CACHE_IDLE_MS = 600_000; // a pause longer than this loses the prompt cache
const PRIMARY_CAPACITY = 3_600_000; // made-up "work units" in one 5 hour window
const SECONDARY_CAPACITY = PRIMARY_CAPACITY * 6;

const SESSIONS = [
  {
    seed: 1101,
    day: 1,
    startMin: 9 * 60 + 12,
    primaryStart: 2,
    secondaryStart: 14,
    focus: ['src/routes/orders.js', 'src/services/pagination.js', 'src/lib/cursor.js', 'test/orders.test.js', 'test/helpers/factory.js', 'src/db/queries/orders.js', 'src/routes/invoices.js', 'test/invoices.test.js', 'docs/api.md'],
    turns: [
      { prompt: 'The orders pagination test fails about one run in five on CI. Find the cause and fix it.', responses: 34, bigLogAt: 2 },
      { prompt: 'Run the suite a few more times and confirm nothing else depends on insertion order.', responses: 20 },
      { prompt: 'Add a regression test for two orders that share the same created_at.', responses: 20 },
      { prompt: 'CI is green. Apply the same cursor fix to the invoices listing.', responses: 26, pauseMin: 47 },
      { prompt: 'Update docs/api.md: describe the cursor parameter and mark page as deprecated.', responses: 12 },
      { prompt: 'Write the pull request description.', responses: 4 },
    ],
  },
  {
    seed: 2202,
    day: 2,
    startMin: 14 * 60 + 3,
    primaryStart: 6,
    secondaryStart: 33,
    focus: ['src/middleware/rateLimit.js', 'src/middleware/auth.js', 'src/app.js', 'src/config.js', 'src/lib/redis.js', 'test/rateLimit.test.js', 'src/routes/public.js', 'README.md'],
    turns: [
      { prompt: 'Add rate limiting to the public routes: 60 requests per minute per API key, answer 429 with Retry-After.', responses: 28 },
      { prompt: 'Use the Redis client we already have instead of an in-memory map.', responses: 20 },
      { prompt: 'Write tests for the limiter, including the window rollover.', responses: 16, pauseMin: 14 },
      { prompt: 'Document the new environment variables in README and validate them in config.', responses: 8 },
    ],
  },
  {
    seed: 3303,
    day: 3,
    startMin: 10 * 60 + 41,
    primaryStart: 0,
    secondaryStart: 49,
    focus: ['src/routes/customers.js', 'src/services/summary.js', 'src/db/queries/invoices.js', 'src/db/pool.js', 'migrations/0042_invoice_customer_idx.js', 'test/customers.test.js', 'docs/performance.md'],
    turns: [
      { prompt: 'GET /customers/:id/summary takes over two seconds in staging. Find out where the time goes.', responses: 20 },
      { prompt: 'Batch the per-invoice queries into one and add an index migration.', responses: 16 },
      { prompt: 'Add a short note to docs/performance.md with the before and after timings.', responses: 8, pauseMin: 26 },
    ],
  },
];

const FILES = [...new Set(SESSIONS.flatMap((s) => s.focus)), 'src/lib/logger.js', 'src/services/billing.js', 'src/routes/health.js', 'package.json'];
const NOUNS = ['order', 'invoice', 'customer', 'payment', 'cursor', 'page', 'session', 'token', 'limit', 'window', 'refund', 'ledger', 'account', 'webhook'];
const VERBS = ['load', 'fetch', 'list', 'build', 'validate', 'serialize', 'paginate', 'resolve', 'count', 'merge', 'update', 'check'];
const CASES = ['by cursor', 'with the default limit', 'when the table is empty', 'after a refund', 'for a new account', 'past the last page', 'with equal timestamps'];
const SUBJECTS = ['The cursor encoder', 'The orders route', 'The limiter', 'The invoices query', 'The test helper', 'The pagination service', 'The migration', 'The config loader', 'The summary endpoint', 'The retry wrapper'];
const PREDICATES = ['now sorts by created_at and id', 'no longer depends on insertion order', 'returns a stable next cursor', 'is covered by a regression test', 'reads its limits from config', 'uses one query instead of one per row', 'rejects malformed cursors with a 400', 'keeps the old parameter as a deprecated alias', 'logs the request id on every failure', 'was left unchanged'];
const TAILS = ['so repeated runs give the same pages', 'which removes the race seen on CI', 'and the existing callers keep working', 'as described in docs/api.md', 'with no change to the response shape', 'and the suite passes locally'];
const QUERIES = ['keyset pagination tie breaker created_at id', 'node test runner run tests serially', 'redis fixed window rate limit lua', 'http 429 retry-after header format', 'postgres composite index order by two columns'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
const int = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const hex = (rng, n) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join('');
const uuid = (rng) => [8, 4, 4, 4, 12].map((n) => hex(rng, n)).join('-');

function prose(rng, chars) {
  let out = '';
  while (out.length < chars) out += `${pick(rng, SUBJECTS)} ${pick(rng, PREDICATES)}, ${pick(rng, TAILS)}. `;
  return out.trim();
}

function codeLine(rng) {
  const n = pick(rng, NOUNS);
  const m = pick(rng, NOUNS);
  const v = pick(rng, VERBS);
  return pick(rng, [
    `  const ${n} = await ${m}Repo.${v}${cap(n)}(${m}Id, { limit, cursor });`,
    `  if (!${n}) throw new HttpError(404, '${n} not found');`,
    `  logger.debug('${v} ${n}', { ${m}Id, requestId: req.id });`,
    `  const ${n}s = rows.map((row) => ${v}${cap(n)}(row));`,
    `  res.set('X-${cap(n)}-Count', String(${n}s.length));`,
    `  return { ${n}, next: encodeCursor(${n}.createdAt, ${n}.id) };`,
    `  assert.equal(${v}${cap(n)}(${m}).status, 'ok');`,
    `  // ${v} the ${n} before the ${m} is written`,
  ]);
}

/** Lines of a project file. The same path and version always give the same lines. */
function fileLines(path, version) {
  const rng = mulberry32(hash(path));
  const lines = [];
  if (path.endsWith('.md')) {
    for (let s = int(rng, 4, 7); s > 0; s--) lines.push(`## ${cap(pick(rng, NOUNS))} ${pick(rng, VERBS)}`, '', prose(rng, int(rng, 180, 420)), '');
  } else {
    lines.push(`// ${path}`, "'use strict';", '');
    for (let f = int(rng, 4, 8); f > 0; f--) {
      lines.push(`async function ${pick(rng, VERBS)}${cap(pick(rng, NOUNS))}(req, res) {`);
      for (let i = int(rng, 3, 7); i > 0; i--) lines.push(codeLine(rng));
      lines.push('}', '');
    }
  }
  // Each patch rewrites a few lines, so a file read again after an edit is no longer identical.
  for (let v = 1; v <= version; v++) {
    const edit = mulberry32(hash(path) + v);
    for (let k = 0; k < 3; k++) lines[int(edit, 3, lines.length - 1)] = codeLine(edit);
  }
  return lines;
}

function testLog(rng, tests, { verbose = false, failRate = 0.04 } = {}) {
  const out = ['> acme-api@2.14.0 test', verbose ? '> node --test --test-reporter=tap -- --verbose' : '> node --test', ''];
  let failed = 0;
  for (let i = 1; i <= tests; i++) {
    if (verbose) {
      for (let k = int(rng, 3, 8); k > 0; k--) {
        out.push(`DEBUG ${pick(rng, ['db.pool', 'http', 'cache', 'queue'])} ${pick(rng, VERBS)} ${pick(rng, NOUNS)} id=${int(rng, 1000, 9999)} conn=${int(rng, 1, 12)} ms=${(rng() * 40).toFixed(1)}`);
      }
    }
    const fail = rng() < failRate;
    out.push(`${fail ? 'not ok' : 'ok'} ${i} - ${pick(rng, NOUNS)}s > ${pick(rng, VERBS)}s ${pick(rng, NOUNS)}s ${pick(rng, CASES)} (${(rng() * 60).toFixed(1)} ms)`);
    if (!fail) continue;
    failed++;
    out.push('  ---', "  error: 'Expected values to be strictly deep-equal'", "  code: 'ERR_ASSERTION'", '  stack: |-');
    for (let k = int(rng, 3, 6); k > 0; k--) out.push(`    at ${pick(rng, VERBS)}${cap(pick(rng, NOUNS))} (${PROJECT}/${pick(rng, FILES)}:${int(rng, 8, 240)}:${int(rng, 3, 40)})`);
    out.push('  ...');
  }
  out.push('', `# tests ${tests}`, `# pass ${tests - failed}`, `# fail ${failed}`);
  return out.join('\n');
}

const execScript = (cmd) => `text((await tools.exec_command({cmd:\`${cmd}\`})).output)`;

/** One tool step: the script the model writes, what comes back, and how long it runs. */
function toolStep(rng, spec, versions, kind) {
  const path = pick(rng, spec.focus);
  const lines = fileLines(path, versions.get(path) ?? 0);
  switch (kind) {
    case 'read': {
      if (rng() < 0.7) return { script: execScript(`cat ${path}`), output: lines.join('\n'), ms: int(rng, 60, 240) };
      const from = int(rng, 1, Math.max(1, lines.length - 30));
      return { script: execScript(`sed -n '${from},${from + 34}p' ${path}`), output: lines.slice(from - 1, from + 34).join('\n'), ms: int(rng, 60, 240) };
    }
    case 'search': {
      const pattern = pick(rng, NOUNS) + pick(rng, ['Id', 'Repo', 'Cursor', 'Limit']);
      const hits = Array.from({ length: int(rng, 5, 20) }, () => `${pick(rng, FILES)}:${int(rng, 4, 260)}:${codeLine(rng).trim()}`);
      return { script: execScript(`rg -n "${pattern}" src test`), output: hits.join('\n'), ms: int(rng, 80, 400) };
    }
    case 'test':
      return { script: execScript('npm test 2>&1 | tail -n 40'), output: testLog(rng, int(rng, 14, 28)), ms: int(rng, 9000, 24000) };
    case 'biglog':
      return { script: execScript('npm test -- --verbose 2>&1'), output: testLog(rng, 180, { verbose: true, failRate: 0.06 }), ms: int(rng, 31000, 44000) };
    case 'patch': {
      versions.set(path, (versions.get(path) ?? 0) + 1);
      const at = int(rng, 3, lines.length - 4);
      const body = [`*** Begin Patch`, `*** Update File: ${path}`, '@@', ` ${lines[at - 1]}`, `-${lines[at]}`];
      for (let k = int(rng, 2, 7); k > 0; k--) body.push(`+${codeLine(rng)}`);
      body.push(` ${lines[at + 1]}`, '*** End Patch');
      return { script: `text(await tools.apply_patch(\`${body.join('\n')}\`))`, output: `Success. Updated the following files:\nM ${path}\n`, ms: int(rng, 40, 160) };
    }
    case 'git': {
      const changed = [...versions.keys()];
      if (rng() < 0.5 || !changed.length) return { script: execScript('git status --short'), output: changed.map((p) => ` M ${p}`).join('\n') || '(clean)', ms: int(rng, 50, 180) };
      const diff = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -${int(rng, 4, 90)},7 +${int(rng, 4, 90)},11 @@`];
      for (let k = int(rng, 10, 28); k > 0; k--) diff.push(pick(rng, ['+', '-', ' ', ' ']) + codeLine(rng));
      return { script: execScript(`git diff -- ${path}`), output: diff.join('\n'), ms: int(rng, 60, 220) };
    }
    case 'web': {
      const q = pick(rng, QUERIES);
      const results = Array.from({ length: 5 }, (_, i) => `[${i + 1}] ${cap(q)} (${i + 1})\nhttps://docs.example.com/${q.split(' ').slice(0, 3).join('-')}/${i + 1}\n${prose(rng, int(rng, 160, 320))}`);
      return { script: `text(await tools.web__run({search_query:[{q:"${q}"}],response_length:"short"}))`, output: results.join('\n\n'), ms: int(rng, 900, 2600) };
    }
    default: {
      const q = `${pick(rng, NOUNS)} ${pick(rng, VERBS)} guidelines`;
      return { script: `text(await tools.mcp__acme_docs__search({query:"${q}"}))`, output: `# ${cap(q)}\n\n${prose(rng, int(rng, 700, 1500))}`, ms: int(rng, 300, 1200) };
    }
  }
}

const STEP_KINDS = [['read', 38], ['search', 17], ['test', 11], ['patch', 15], ['git', 9], ['web', 5], ['mcp', 5]];
function pickKind(rng) {
  let roll = rng() * 100;
  for (const [kind, weight] of STEP_KINDS) if ((roll -= weight) < 0) return kind;
  return 'read';
}

function buildSession(spec) {
  const rng = mulberry32(spec.seed);
  const sessionId = uuid(rng);
  let t = BASE + spec.day * DAY + spec.startMin * 60_000 + int(rng, 0, 59_000);
  const startedAt = t;
  const lines = [];
  const emit = (type, payload) => lines.push(JSON.stringify({ timestamp: new Date(t).toISOString(), ordinal: lines.length, type, payload }));
  const message = (role, parts, extra = {}) =>
    emit('response_item', {
      type: 'message',
      role,
      content: parts.map(([, text]) => ({ type: role === 'assistant' ? 'output_text' : 'input_text', text })),
      internal_chat_message_metadata_passthrough: { content_item_kinds: parts.map(([kind]) => kind) },
      ...extra,
    });

  // Token model: the prompt of a request is the previous prompt, plus the previous output,
  // plus whatever entered the context since.
  const total = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  let pending = 0;
  let prevPrompt = 0;
  let prevOut = 0;
  let lastResponseAt = 0;
  let units = 0;
  let requests = 0;
  let limit = null;
  const enters = (chars) => {
    pending += Math.ceil(chars / (3 + rng() * 0.5));
  };
  const context = (role, parts) => {
    message(role, parts);
    for (const [kind, text] of parts) if (kind !== 'model.base_instructions') enters(text.length);
  };

  /** One model response: optional reasoning and commentary, then a tool call or the final answer. */
  const respond = (turnId, { step, answer }) => {
    const idle = lastResponseAt > 0 && t - lastResponseAt > CACHE_IDLE_MS;
    const prompt = (requests ? prevPrompt + prevOut : BASELINE_TOKENS) + pending;
    pending = 0;
    const cached = !requests || idle ? 0 : (Math.floor(prevPrompt / 128) - int(rng, 0, 1)) * 128;
    const reasoning = rng() < (answer ? 0.8 : 0.55) ? int(rng, 30, answer ? 900 : 480) : 0;
    const commentary = step && rng() < 0.12 ? prose(rng, int(rng, 70, 160)) : '';
    const visible = commentary.length + (step ? step.script.length : answer.length);
    const out = Math.ceil(visible / 3.3) + 9 + reasoning;
    t += 1200 + out * 22 + int(rng, 0, 1500);

    if (reasoning) emit('response_item', { type: 'reasoning', id: `rs_${hex(rng, 24)}`, summary: [], encrypted_content: hex(rng, int(rng, 90, 260)) });
    if (commentary) message('assistant', [['unknown', commentary]], { phase: 'commentary' });
    const callId = `call_${hex(rng, 24)}`;
    if (step) emit('response_item', { type: 'custom_tool_call', id: `ctc_${hex(rng, 24)}`, status: 'completed', call_id: callId, name: 'exec', input: step.script });
    else message('assistant', [['unknown', answer]], { phase: 'final_answer' });

    const usage = { input_tokens: prompt, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: reasoning, total_tokens: prompt + out };
    for (const k of Object.keys(total)) total[k] += usage[k];
    t += int(rng, 4, 30);
    emit('token_usage_record', { turn_id: turnId, response_id: `resp_${hex(rng, 32)}`, usage, thread_token_usage: { ...total } });

    if (step) {
      t += step.ms;
      const header = `Script completed\nWall time ${(step.ms / 1000).toFixed(1)} seconds\nOutput:\n`;
      emit('response_item', { type: 'custom_tool_call_output', id: `ctco_${hex(rng, 24)}`, call_id: callId, output: [{ type: 'input_text', text: header }, { type: 'input_text', text: step.output }] });
      enters(header.length + step.output.length);
    }

    units += prompt - cached + cached * 0.1 + out * 4;
    limit = {
      primaryPct: Math.min(100, Math.floor(spec.primaryStart + (units / PRIMARY_CAPACITY) * 100)),
      primaryWindowMin: 300,
      secondaryPct: Math.min(100, Math.floor(spec.secondaryStart + (units / SECONDARY_CAPACITY) * 100)),
      secondaryWindowMin: 10080,
    };
    t += int(rng, 2, 6);
    emit('event_msg', {
      type: 'token_count',
      info: { total_token_usage: { ...total }, last_token_usage: usage, last_usage_includes_reasoning: true, model_context_window: 272000 },
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: limit.primaryPct, window_minutes: 300, resets_at: Math.floor(startedAt / 1000) + 240 * 60 },
        secondary: { used_percent: limit.secondaryPct, window_minutes: 10080, resets_at: (BASE + 7 * DAY) / 1000 },
        plan_type: 'plus',
      },
    });
    prevPrompt = prompt;
    prevOut = out;
    lastResponseAt = t;
    requests++;
  };

  emit('session_meta', {
    session_id: sessionId,
    id: sessionId,
    timestamp: new Date(t).toISOString(),
    cwd: PROJECT,
    originator: 'codex_cli',
    cli_version: '0.172.0',
    source: 'cli',
    thread_source: 'user',
    model_provider: 'openai',
    base_instructions: { text: 'Synthetic placeholder for the system prompt.', provenance: { type: 'model', model: MODEL } },
  });
  emit('response_item', { type: 'additional_tools', id: `at_${hex(rng, 24)}`, role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec', description: 'Synthetic placeholder for the tool definitions.' }] }] });
  message('developer', [['model.base_instructions', 'Synthetic placeholder for the system prompt.']]);
  context('developer', [
    ['host_skills.instructions', `Available skills:\n${prose(rng, 1500)}`],
    ['permissions.instructions', `Sandbox: workspace-write. Network: restricted.\n${prose(rng, 240)}`],
    ['collaboration_mode.instructions', prose(rng, 700)],
  ]);
  context('user', [
    ['agents_md.instructions', `# AGENTS.md instructions for ${PROJECT}\n\n${prose(rng, 2300)}`],
    ['environments.environment_context', `<environment_context>\n  <cwd>${PROJECT}</cwd>\n  <shell>bash</shell>\n  <current_date>${new Date(t).toISOString().slice(0, 10)}</current_date>\n</environment_context>`],
  ]);

  const versions = new Map();
  for (const turn of spec.turns) {
    t += turn.pauseMin ? turn.pauseMin * 60_000 : requests ? int(rng, 35_000, 280_000) : 0;
    const turnId = uuid(rng);
    emit('event_msg', { type: 'task_started', turn_id: turnId, started_at: Math.floor(t / 1000), model_context_window: 272000 });
    emit('turn_context', { turn_id: turnId, cwd: PROJECT, approval_policy: 'on-request', model: MODEL, effort: 'medium', summary: 'none' });
    context('user', [['user.text', turn.prompt]]);
    for (let i = 0; i < turn.responses - 1; i++) {
      respond(turnId, { step: toolStep(rng, spec, versions, i === turn.bigLogAt ? 'biglog' : pickKind(rng)) });
    }
    respond(turnId, { answer: prose(rng, int(rng, 450, 1300)) });
    emit('event_msg', { type: 'task_complete', turn_id: turnId, completed_at: Math.floor(t / 1000) });
  }

  const stamp = new Date(startedAt).toISOString().slice(0, 19).replace(/:/g, '-');
  return {
    path: `sessions/${stamp.slice(0, 4)}/${stamp.slice(5, 7)}/${stamp.slice(8, 10)}/rollout-${stamp}-${sessionId}.jsonl`,
    content: lines.join('\n') + '\n',
    summary: { sessionId, title: spec.turns[0].prompt, turns: spec.turns.length, requests, total, limit },
  };
}

/**
 * @returns {{files: {path:string, content:string}[], sessions: {sessionId:string, title:string, turns:number, requests:number, total:object, limit:object}[]}}
 * `path` is relative to demo/codex. `sessions` states what a parser should find in each file.
 */
export function buildDemoCodex() {
  const built = SESSIONS.map(buildSession);
  return { files: built.map(({ path, content }) => ({ path, content })), sessions: built.map((b) => b.summary) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'demo', 'codex');
  rmSync(root, { recursive: true, force: true });
  const { files, sessions } = buildDemoCodex();
  let bytes = 0;
  for (const f of files) {
    mkdirSync(dirname(join(root, f.path)), { recursive: true });
    writeFileSync(join(root, f.path), f.content);
    bytes += Buffer.byteLength(f.content);
  }
  console.log(`wrote ${files.length} sessions, ${sessions.reduce((a, s) => a + s.requests, 0)} responses, ${bytes} bytes to ${root}`);
}
