// Claude Code transcripts (<config>/projects/<encoded-cwd>/<sessionId>.jsonl) -> Thread[].
// See docs/DATA-MODEL.md section 2. File order is the conversation order; timestamps are not monotonic.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { listFiles, oneLine, readJsonl, sigOf, toMs } from './common.js';

// A label cut from a long command or prompt must not keep the whole source string alive
// (V8 substrings point into their parent), so short labels are copied.
const short = (s, max) => Buffer.from(oneLine(s, max)).toString();

// shortcut: an image or document block counts as a flat 2,000 characters (about 600 tokens, the
// median measured for screenshots) because its pixel size is not logged; read the size from the
// image header if images ever dominate a report.
const IMAGE_CHARS = 2000;

const TOOL_CATS = new Map(
  Object.entries({
    read: 'file', edit: 'file', write: 'file', notebookedit: 'file', multiedit: 'file',
    bash: 'shell', bashoutput: 'shell', killshell: 'shell',
    grep: 'search', glob: 'search', ls: 'search', toolsearch: 'search',
    webfetch: 'web', websearch: 'web',
    agent: 'subagent', task: 'subagent',
    skill: 'skill',
  }),
);

/** Category, tool label and target of a tool call; its result gets the same three. */
function describeTool(name, input) {
  name = String(name ?? '');
  const inp = input && typeof input === 'object' ? input : {};
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__');
    return { cat: 'mcp', tool: server || 'mcp', target: rest.join('__') };
  }
  const cat = TOOL_CATS.get(name.toLowerCase()) ?? 'other';
  if (cat === 'file') return { cat, tool: name, target: String(inp.file_path ?? inp.notebook_path ?? inp.path ?? '') };
  const target = {
    shell: inp.command ?? inp.bash_id ?? inp.shell_id,
    search: inp.pattern ?? inp.query ?? inp.path,
    web: inp.url ?? inp.query,
    subagent: inp.subagent_type ?? inp.description,
    skill: inp.skill ?? inp.command,
  }[cat];
  return { cat, tool: name, target: short(target, 80) };
}

/** Length of a text field. A value that is not a string (a malformed record) holds no characters. */
const len = (v) => (typeof v === 'string' ? v.length : 0);

/** Text of a message content value: a string, or the text blocks of an array. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let s = '';
  for (const b of content) if (typeof b?.text === 'string') s += b.text;
  return s;
}

/** A prompt reduced to a label: system reminders and XML-like wrapper tags removed. */
function cleanTitle(text) {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .slice(0, 600)
    .replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>]*)?>/g, ' ');
}

/** The counters of a usage block, or null when one of them is not a finite non-negative number. */
function readUsage(u) {
  const cc = u.cache_creation || {};
  const counters = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, cc.ephemeral_5m_input_tokens, cc.ephemeral_1h_input_tokens, u.output_tokens, u.output_tokens_details?.thinking_tokens];
  if (!counters.every((v) => v == null || (Number.isFinite(v) && v >= 0))) return null;
  const [input, cacheRead, write, w5m, w1h, output, thinking] = counters.map((v) => v ?? 0);
  // Without the split (older versions) every cache write counts as 5 minute.
  return { input, cacheRead, cacheWrite5m: Math.max(w5m, write - w1h, 0), cacheWrite1h: w1h, output, thinking };
}

function newThread(sessionId, threadId, proj) {
  return {
    sessionId, threadId, proj,
    isSubagent: threadId !== 'main',
    agentType: '', desc: '', title: '', promptSig: '',
    requests: [], ids: [], byId: new Map(), calls: new Map(), pending: [],
    turn: -1, turnTitle: '', turnNamed: false, titled: false, promptPending: false, compacted: false,
  };
}

function add(t, cat, tool, target, chars, sig) {
  // parseFile counts the record as bad
  if (!Number.isFinite(chars) || typeof tool !== 'string' || typeof target !== 'string') throw new TypeError('item without a size or a label');
  const item = { cat, tool, target, chars };
  if (sig) item.sig = sig;
  t.pending.push(item);
}

/** One memory item per named part, sharing `chars` in proportion to the parts' own lengths. */
function addParts(t, chars, parts, fallback) {
  if (!parts.length) return add(t, 'memory', fallback, '', chars);
  const sum = parts.reduce((s, p) => s + p[2], 0);
  for (const [tool, target, w] of parts) add(t, 'memory', tool, target, Math.round(sum ? (chars * w) / sum : chars / parts.length));
}

/** A prompt starts a turn. The first typed prompt names it; an image or a slash command only until then. */
function startTurn(t, title, placeholder = false) {
  if (!t.promptPending) {
    t.turn++;
    t.turnTitle = '';
    t.promptPending = true;
    t.turnNamed = false;
  }
  const label = short(title, 80);
  if (!label || t.turnNamed) return;
  t.turnNamed = !placeholder;
  t.turnTitle = short(label, 60);
  if (!t.titled) {
    t.title = label;
    t.titled = !placeholder;
  }
}

// Everything logged since the last response was summarised away, so it is not in the new context.
function compact(t) {
  t.pending = [];
  t.compacted = true;
}

/**
 * User-role text that is not a tool result: a typed prompt, a slash command, a message from
 * another agent, or something the harness injected. `src` is the line (or a queued command).
 */
function addText(t, src, text, chars = text.length) {
  if (typeof text !== 'string') throw new TypeError('text that is not a string'); // parseFile counts the record as bad
  const call = src.sourceToolUseID && t.calls.get(src.sourceToolUseID);
  if (call) return add(t, call.cat, call.tool, call.target, chars, sigOf(text)); // skill body following a Skill call
  const kind = src.origin?.kind;
  const lead = /^\s*<([a-z]+(?:-[a-z]+)+)[\s>]/.exec(text)?.[1];
  if (lead?.startsWith('command-')) {
    const name = /<command-name>\s*([^<\s]+)/.exec(text)?.[1] ?? '';
    if (!src.isMeta) startTurn(t, name, true);
    return add(t, 'skill', 'command', name, chars);
  }
  if (kind === 'peer') return add(t, 'subagent', 'agent message', short(src.origin.name, 80), chars);
  const prompt =
    kind === 'coordinator' ||
    (!src.isMeta && !lead && (!kind || kind === 'human') && src.promptSource !== 'system' && !text.startsWith('[Request interrupted'));
  if (!prompt) return add(t, 'hook', lead ?? kind ?? (src.isMeta ? 'meta' : 'notice'), '', chars);
  if (t.isSubagent && !t.promptSig) t.promptSig = sigOf(text);
  startTurn(t, cleanTitle(text));
  add(t, 'user', t.isSubagent ? 'task prompt' : 'prompt', '', chars);
}

function addToolResult(t, block) {
  const d = t.calls.get(block.tool_use_id) ?? { cat: 'other', tool: 'unknown', target: '' };
  let text = '';
  let images = 0;
  if (typeof block.content === 'string') text = block.content;
  else if (Array.isArray(block.content)) {
    for (const x of block.content) {
      if (x?.type === 'image' || x?.type === 'document') images++;
      else {
        const s = x?.text ?? x?.tool_name;
        if (typeof s === 'string') text += s;
      }
    }
  }
  if (text || !images) add(t, d.cat, d.tool, d.target, text.length, text && sigOf(text));
  for (; images > 0; images--) add(t, 'image', d.tool, d.target, IMAGE_CHARS);
}

function onUser(t, o) {
  if (o.isCompactSummary) return compact(t); // the engine sizes the summary itself
  const c = o.message?.content;
  const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
  let images = 0;
  for (const b of blocks) {
    if (b?.type === 'tool_result') addToolResult(t, b);
    else if (b?.type === 'text' && b.text) addText(t, o, b.text);
    else if (b?.type === 'image' || b?.type === 'document') images++;
  }
  if (images && !o.isMeta) startTurn(t, '[image]', true);
  for (; images > 0; images--) add(t, 'image', 'pasted', '', IMAGE_CHARS);
}

function onAttachment(t, o) {
  const a = o.attachment;
  let chars = 0;
  for (const r of o.rendered ?? o.renderedInHumanTurn ?? []) chars += textOf(r?.content).length;
  if (!a || !chars) return; // logged for the transcript only: nothing was rendered into the context
  const path = String(a.path ?? a.filename ?? '');
  switch (a.type) {
    case 'instructions':
      return addParts(
        t,
        chars,
        (a.files ?? []).map((f) => [basename(String(f?.path ?? '')) || 'instructions', String(f?.path ?? ''), f?.content?.length ?? 0]),
        'instructions',
      );
    case 'mcp_instructions_delta':
      return addParts(t, chars, (a.addedNames ?? []).map((n, i) => ['MCP instructions', String(n), a.addedBlocks?.[i]?.length ?? 0]), 'MCP instructions');
    case 'nested_memory':
      return add(t, 'memory', basename(path) || 'memory', path, chars);
    case 'skill_listing':
      return add(t, 'memory', 'skill listing', '', chars);
    case 'agent_listing_delta':
      return add(t, 'memory', 'agent listing', '', chars);
    case 'deferred_tools_delta':
      return add(t, 'memory', 'tool listing', '', chars);
    case 'queued_command':
      return addText(t, a, textOf(a.prompt), chars);
    case 'file':
      return add(t, 'file', '@file', path, chars);
    default:
      return add(t, 'hook', String(a.hookEvent ?? a.type ?? 'attachment'), String(a.hookName ?? path), chars);
  }
}

function onAssistant(t, o, g) {
  const m = o.message;
  const usage = m?.usage && readUsage(m.usage);
  if (!usage) return void g.stats.badLines++;
  const used = usage.input + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h + usage.output;
  if (!used) return; // synthetic message (API error placeholder), not an API call
  const id = m.id || o.requestId || o.uuid;
  let r = t.byId.get(id);
  if (!r) {
    r = { ts: toMs(o.timestamp), model: String(m.model || 'unknown'), turn: Math.max(t.turn, 0), turnTitle: t.turnTitle, usage, added: t.pending, outputs: [] };
    if (t.compacted) r.compacted = true;
    t.pending = [];
    t.compacted = t.promptPending = false;
    if (id) t.byId.set(id, r);
    t.requests.push(r);
    t.ids.push(id);
  } else {
    // Old versions log a partial usage on the first block lines; the largest value is the final one.
    // The two cache-write counters are one amount split in two and move together: a maximum of each
    // would add an inferred split (all 5 minute) to a stated one. On a tie the pair with 1 hour
    // writes wins: an inferred split has none.
    const u = r.usage;
    const gain = usage.cacheWrite5m + usage.cacheWrite1h - u.cacheWrite5m - u.cacheWrite1h || usage.cacheWrite1h - u.cacheWrite1h;
    const { cacheWrite5m, cacheWrite1h } = gain > 0 ? usage : u;
    for (const k in usage) if (usage[k] > u[k]) u[k] = usage[k];
    Object.assign(u, { cacheWrite5m, cacheWrite1h });
  }
  for (const b of Array.isArray(m.content) ? m.content : []) {
    if (b?.type === 'text') r.outputs.push({ kind: 'text', chars: len(b.text) });
    else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') {
      // Thinking text is usually withheld; the signature that is carried instead grows with it.
      r.outputs.push({ kind: 'thinking', chars: len(b.thinking) || len(b.signature) || len(b.data) });
    } else if (b?.type === 'tool_use' || b?.type === 'server_tool_use') {
      const d = describeTool(b.name, b.input);
      t.calls.set(b.id, d);
      if (d.cat === 'subagent' && typeof b.input?.prompt === 'string') g.agentCalls.set(sigOf(b.input.prompt), String(b.input.subagent_type ?? ''));
      r.outputs.push({ kind: 'call', tool: d.tool, target: d.target, chars: JSON.stringify(b.input ?? {}).length });
    }
  }
}

async function parseFile(path, root, g) {
  const name = basename(path, '.jsonl');
  const parts = path.split(sep);
  // Only a `subagents` folder below the scanned root is the subagent layout: the root may sit under one.
  const sub = relative(root, path).split(sep).includes('subagents') ? parts.lastIndexOf('subagents') : -1;
  const agentId = /^agent-(.+)$/.exec(name)?.[1];
  if (sub > 0 && !agentId) return; // workflow journals and other bookkeeping next to agent transcripts
  g.stats.files++;

  const folder = agentId && sub > 1 ? parts.slice(0, sub - 1).join(sep) : dirname(path);
  let proj = g.projects.get(folder);
  if (!proj) g.projects.set(folder, (proj = { enc: basename(folder), cwd: '', firstCwd: '' }));

  const own = newThread(agentId ? (sub > 1 ? parts[sub - 1] : '') : name, agentId ?? 'main', proj);
  const threads = [own];
  if (agentId) {
    try {
      const meta = JSON.parse(await readFile(path.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
      own.agentType = String(meta.agentType ?? '');
      own.desc = short(meta.description, 80);
    } catch {
      // No sidecar (older versions): the type is recovered from the parent's Agent call if possible.
    }
  }
  const side = new Map();
  const sideByUuid = new Map();

  for await (const o of readJsonl(path, g.stats)) {
    const type = o.type;
    if (type !== 'assistant' && type !== 'user' && type !== 'attachment' && type !== 'system') continue;
    try {
      if (o.cwd && !proj.cwd) {
        // The folder name is the encoded start directory; a later `cd` or a worktree must not rename the project.
        if (String(o.cwd).replace(/[^a-zA-Z0-9]/g, '-') === proj.enc) proj.cwd = String(o.cwd);
        else if (!agentId && !proj.firstCwd) proj.firstCwd = String(o.cwd);
      }
      let t = own;
      if (agentId) {
        if (!t.sessionId && o.sessionId) t.sessionId = String(o.sessionId);
      } else if (o.isSidechain) {
        // Older versions wrote subagent messages inline. Without an agent id the parent chain tells runs apart.
        let key = o.agentId;
        if (!key) {
          key = sideByUuid.get(o.parentUuid) ?? `sidechain-${side.size + 1}`;
          if (o.uuid) sideByUuid.set(o.uuid, key);
        }
        t = side.get(key);
        if (!t) {
          side.set(key, (t = newThread(name, String(key), proj)));
          threads.push(t);
        }
      }
      if (type === 'assistant') onAssistant(t, o, g);
      else if (type === 'user') onUser(t, o);
      else if (type === 'attachment') onAttachment(t, o);
      else if (o.subtype === 'compact_boundary') compact(t);
    } catch {
      g.stats.badLines++; // a field of the wrong shape: this record is skipped, the file goes on
    }
  }
  for (const t of threads) {
    t.byId = t.calls = t.pending = null;
    if (t.requests.length) g.threads.push(t);
  }
}

function defaultDirs() {
  const env = process.env.CLAUDE_CONFIG_DIR;
  const roots = env ? env.split(',').map((s) => s.trim()).filter(Boolean) : [join(homedir(), '.claude'), join(homedir(), '.config', 'claude')];
  return roots.map((r) => join(r, 'projects'));
}

/**
 * Parse Claude Code transcripts into threads.
 * @param {{dir?: string|string[], since?: number, until?: number, project?: string}} [opts]
 *   `since` skips files last written before it. `until` cannot rule a file out by its mtime, so it
 *   is accepted and left to the engine.
 * @returns {Promise<{threads: object[], warnings: string[], stats: {files:number, lines:number, badLines:number, requests:number}}>}
 *   `threads` are `Thread` objects as defined in docs/DATA-MODEL.md, ordered by their first request.
 */
export async function parseClaude({ dir, since, project } = {}) {
  const stats = { files: 0, lines: 0, badLines: 0, requests: 0 };
  const warnings = [];
  const g = { stats, threads: [], projects: new Map(), agentCalls: new Map() };
  const roots = dir ? [].concat(dir) : defaultDirs();
  let unreadable = 0;
  for (const root of roots) {
    for (const file of await listFiles(root, { sinceMs: since, warnings })) {
      try {
        await parseFile(file.path, root, g);
      } catch {
        unreadable++;
      }
    }
  }
  if (!stats.files) warnings.push(`No Claude Code transcripts found in ${roots.join(', ')}`);
  if (stats.badLines) warnings.push(`Claude Code: ${stats.badLines} unreadable lines skipped`);
  if (unreadable) warnings.push(`Claude Code: ${unreadable} transcript files could not be read`);

  // A resumed session repeats its history in a new file. The thread that reaches furthest keeps the
  // shared requests, so a plain resume collapses into one complete thread and each API call counts once.
  // shortcut: a fork (two files continuing differently) leaves one of them without its history, which
  // the engine then books as baseline; keeping the shared prefix for context needs a Request the engine
  // walks but does not bill (a contract change), worth it if forks turn out to be common.
  g.threads.sort((a, b) => b.requests.at(-1).ts - a.requests.at(-1).ts);
  const seen = new Set();
  const needle = project ? String(project).toLowerCase() : '';
  const threads = [];
  for (const t of g.threads) {
    const proj = t.proj.cwd || t.proj.firstCwd || t.proj.enc.replace(/-/g, '/');
    if (needle && !proj.toLowerCase().includes(needle)) continue; // before its ids are marked: an excluded copy must not claim them
    const requests = t.requests.filter((_, i) => !t.ids[i] || (!seen.has(t.ids[i]) && seen.add(t.ids[i])));
    if (!requests.length) continue;
    stats.requests += requests.length;
    threads.push({
      source: 'claude',
      project: proj,
      sessionId: t.sessionId || t.threadId,
      threadId: t.threadId,
      isSubagent: t.isSubagent,
      agentType: t.isSubagent ? t.agentType || g.agentCalls.get(t.promptSig) || 'unknown' : null,
      title: (t.isSubagent && t.desc) || t.title || '(no prompt)',
      requests,
    });
  }
  threads.sort((a, b) => a.requests[0].ts - b.requests[0].ts);
  return { threads, warnings, stats };
}
