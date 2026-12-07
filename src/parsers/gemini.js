// Gemini CLI parser: <dir>/<project>/chats/session-*.jsonl (and legacy session-*.json) -> Thread[]
// (docs/DATA-MODEL.md). Format read from the writer's source, google-gemini/gemini-cli at revision 8ba1fdb,
// packages/core/src/services/chatRecordingService.ts and chatRecordingTypes.ts; no real session was available.
//
// New sessions are JSONL, one record per line, replayed in order:
//   { sessionId, projectHash, startTime, kind, ... }  metadata        { $set: {...} }  metadata update
//   { id, type, content, ... }  a message; the same id again replaces it in place (tokens and tool results
//                               are added by re-writing the whole message)
//   { $patch: { id|updates, content, toolCalls:[{id,result}], removeIds, orderIds } }  amends messages
//   { $rewindTo: id }           drops that message and every later one
// Legacy sessions are one JSON object { sessionId, messages: [...] }. Resuming one copies it to a .jsonl
// beside it, so when both exist only the .jsonl is read. Subagents are chats/<parentSessionId>/<id>.jsonl.
// A message of type 'gemini' is one model call: model, tokens, content, thoughts, toolCalls [{id, name, args,
// result, status}]; tool results sit inside the call, so they enter the context before the next call.
// tokens {input, output, cached, thoughts, tool, total} come from the API's usage metadata:
// input = promptTokenCount already includes cached; output = candidatesTokenCount EXCLUDES thoughts (Google bills
// "output + thinking" together, ai.google.dev/gemini-api/docs/thinking#pricing), so Usage.output = output + thoughts.
// tool (tool-use prompt tokens of built-in grounding tools) is not added to any price class. No tokens = unmeasured.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { listFiles, oneLine, readJsonl, sigOf, toMs } from './common.js';

const str = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** Text of a PartListUnion (string, Part or Part[]), tool results included. */
function text(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(text).join('');
  if (!v || typeof v !== 'object') return '';
  if (typeof v.text === 'string') return v.text;
  const r = v.functionResponse?.response;
  if (r) return typeof r.output === 'string' ? r.output : JSON.stringify(r);
  return v.inlineData || v.fileData ? '' : JSON.stringify(v);
}

/** Category, tool label and target of a tool call. */
function classify(call) {
  const name = str(call?.name);
  const a = call?.args && typeof call.args === 'object' ? call.args : {};
  if (/^(read_file|write_file|replace|read_many_files)$/.test(name)) {
    return { cat: 'file', tool: name, target: str(a.file_path) || (Array.isArray(a.include) ? oneLine(a.include.join(',')) : '') };
  }
  if (name === 'run_shell_command') return { cat: 'shell', tool: name, target: oneLine(str(a.command)) };
  if (/^(glob|grep_search|list_directory)$/.test(name)) return { cat: 'search', tool: name, target: str(a.dir_path) || oneLine(str(a.pattern)) };
  if (name === 'google_web_search') return { cat: 'web', tool: name, target: oneLine(str(a.query)) };
  if (name === 'web_fetch') return { cat: 'web', tool: name, target: oneLine(str(a.prompt)) };
  if (name === 'activate_skill') return { cat: 'skill', tool: name, target: str(a.name) };
  const mcp = /^mcp_([^_]+)_(.+)$/.exec(name);
  if (mcp) return { cat: 'mcp', tool: mcp[1], target: mcp[2] };
  return { cat: 'other', tool: name || 'unknown', target: '' };
}

/** Replay the records of one session file into { meta, messages } the way the CLI's own loader does. */
function replay(records, tally) {
  let meta = {};
  const msgs = new Map();
  const drop = (id) => {
    if (msgs.get(id)?.tokens) tally.removed++;
    msgs.delete(id);
  };
  const patch = (p) => {
    const m = msgs.get(p?.id);
    if (!m) return;
    if (p.content !== undefined) m.content = p.content;
    if (Array.isArray(p.toolCalls) && Array.isArray(m.toolCalls)) {
      for (const t of p.toolCalls) {
        const c = m.toolCalls.find((x) => x?.id === t?.id);
        if (c && 'result' in t) c.result = t.result;
      }
    }
  };
  for (const r of records) {
    try {
      if (typeof r.$rewindTo === 'string') {
        const ids = [...msgs.keys()];
        const at = ids.indexOf(r.$rewindTo);
        for (const id of at === -1 ? ids : ids.slice(at)) drop(id); // an unknown id empties the list, as in the CLI
      } else if (r.$patch && typeof r.$patch === 'object') {
        const p = r.$patch;
        if (typeof p.id === 'string') patch(p);
        for (const u of Array.isArray(p.updates) ? p.updates : []) patch(u);
        for (const id of Array.isArray(p.removeIds) ? p.removeIds : []) drop(id);
        if (Array.isArray(p.orderIds)) {
          const ordered = p.orderIds.filter((id) => msgs.has(id));
          const rest = [...msgs.keys()].filter((id) => !ordered.includes(id));
          const all = new Map(msgs);
          msgs.clear();
          for (const id of [...rest, ...ordered]) msgs.set(id, all.get(id));
        }
      } else if (r.$set && typeof r.$set === 'object') {
        const { messages, ...rest } = r.$set;
        if (Array.isArray(messages)) {
          msgs.clear();
          for (const m of messages) if (typeof m?.id === 'string') msgs.set(m.id, m);
        }
        meta = { ...meta, ...rest };
      } else if (typeof r.id === 'string') {
        msgs.set(r.id, r);
      } else if (typeof r.sessionId === 'string') {
        meta = { ...meta, ...r };
      } else {
        tally.unknown++;
      }
    } catch {
      tally.bad++;
    }
  }
  return { meta, messages: [...msgs.values()] };
}

/** One session (or one subagent run) into a Thread, or null when no call has usage. */
function buildThread({ meta, messages }, { sessionId, threadId, isSubagent, projectRoot }, tally) {
  let turn = -1;
  let title = '';
  let turnTitle;
  let project = projectRoot || (isSubagent && Array.isArray(meta.directories) ? str(meta.directories[0]) : '');
  let added = [];
  const requests = [];

  for (const m of messages) {
    try {
      const ts = toMs(m.timestamp);
      if (m.type === 'user') {
        const prompt = text(m.content);
        // The CLI opens every session with its own environment block as a user message: context, not a prompt.
        if (prompt.trimStart().startsWith('<session_context>')) {
          added.push({ cat: 'memory', tool: 'session context', target: '', chars: prompt.length, sig: sigOf(prompt) });
          continue;
        }
        turn++;
        turnTitle = oneLine(prompt, 60);
        title ||= oneLine(prompt, 80);
        added.push({ cat: 'user', tool: 'prompt', target: '', chars: prompt.length, sig: sigOf(prompt) });
        continue;
      }
      if (m.type !== 'gemini') continue; // info / error / warning lines are the CLI's own, never sent to the model
      const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      const labels = calls.map(classify);
      if (!project) {
        // No working directory is logged: the first absolute path a tool touched stands in.
        const p = calls.map((c) => str(c?.args?.file_path) || str(c?.args?.dir_path)).find((x) => x.startsWith('/') && !x.includes('/.gemini/'));
        if (p) project = calls.some((c) => c?.args?.dir_path === p) ? p : dirname(p);
      }
      const reply = text(m.content);
      const t = m.tokens && typeof m.tokens === 'object' ? m.tokens : {};
      const cached = num(t.cached);
      const total = num(t.input);
      const usage = {
        input: Math.max(0, total - cached), // input already includes cached
        cacheRead: Math.min(cached, total),
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        output: num(t.output) + num(t.thoughts), // thoughts are billed as output but not counted in it
        thinking: num(t.thoughts),
      };
      const results = calls.flatMap((c, i) => (c?.result == null ? [] : [{ ...labels[i], text: text(c.result) }]));
      if (!usage.input && !usage.cacheRead && !usage.output) {
        // Unmeasured: no request, but the reply and tool results are still in the next request's context.
        tally.noUsage++;
        if (reply) added.push({ cat: 'other', tool: 'gemini', target: '(unmeasured reply)', chars: reply.length, sig: sigOf(reply) });
      } else {
        const outputs = [];
        const thought = (Array.isArray(m.thoughts) ? m.thoughts : []).reduce((n, x) => n + str(x?.subject).length + str(x?.description).length, 0);
        if (thought) outputs.push({ kind: 'thinking', chars: thought });
        if (reply) outputs.push({ kind: 'text', chars: reply.length });
        for (const [i, c] of calls.entries()) outputs.push({ kind: 'call', tool: labels[i].tool, target: labels[i].target, chars: JSON.stringify(c?.args ?? {}).length });
        const req = { ts, model: str(m.model) || 'unknown', turn: Math.max(0, turn), usage, added, outputs };
        if (turnTitle !== undefined) req.turnTitle = turnTitle;
        turnTitle = undefined;
        added = [];
        requests.push(req);
      }
      for (const r of results) added.push({ cat: r.cat, tool: r.tool, target: r.target, chars: r.text.length, sig: sigOf(r.text) });
    } catch {
      tally.bad++; // a field of the wrong shape: this message is skipped, the session goes on
    }
  }
  if (!requests.length) return null;
  return { source: 'gemini', project: project || '(unknown)', sessionId, threadId, isSubagent, agentType: null, title: title || '(no prompt)', requests };
}

/**
 * @param {{dir?:string, since?:number, until?:number, project?:string}} [opts]
 * @returns {Promise<{threads:object[], warnings:string[], stats:{files:number, lines:number, badLines:number, requests:number}}>}
 */
export async function parseGemini({ dir, since, until, project } = {}) {
  dir ??= join(homedir(), '.gemini', 'tmp');
  const stats = { files: 0, lines: 0, badLines: 0, requests: 0 };
  const tally = { noUsage: 0, unknown: 0, removed: 0, bad: 0 };
  const warnings = [];
  const threads = [];
  let unreadable = 0;
  const want = project?.toLowerCase();
  // Newer Gemini CLI versions name the folder after the project and write its path to .project_root.
  const roots = new Map();
  const projectRootOf = async (folder) => {
    if (!roots.has(folder)) roots.set(folder, await readFile(join(folder, '.project_root'), 'utf8').then((t) => t.trim(), () => ''));
    return roots.get(folder);
  };

  const all = [...(await listFiles(dir, { ext: '.jsonl', sinceMs: since, warnings })), ...(await listFiles(dir, { ext: '.json', sinceMs: since, warnings }))];
  const have = new Set(all.map((f) => f.path));
  for (const { path } of all.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    // <project>/chats/session-*.json(l), or <project>/chats/<parentSessionId>/<id>.jsonl for a subagent.
    const parts = relative(dir, path).split(sep);
    const at = parts.lastIndexOf('chats');
    const below = at === -1 ? [] : parts.slice(at + 1);
    const nested = below.length === 2;
    if (!((below.length === 1 && basename(path).startsWith('session-')) || (nested && path.endsWith('.jsonl')))) continue;
    if (path.endsWith('.json') && have.has(path + 'l')) continue; // migrated copy, read once
    stats.files++;
    try {
      let session;
      if (path.endsWith('.jsonl')) {
        const records = [];
        for await (const r of readJsonl(path, stats)) records.push(r);
        session = replay(records, tally);
      } else {
        const conv = JSON.parse(await readFile(path, 'utf8'));
        session = { meta: conv, messages: (Array.isArray(conv?.messages) ? conv.messages : []).filter((m) => typeof m?.id === 'string') };
      }
      const isSubagent = nested || session.meta.kind === 'subagent';
      const id = basename(path).replace(/\.jsonl?$/, '');
      const projectRoot = at > 0 ? await projectRootOf(join(dir, ...parts.slice(0, at))) : '';
      const thread = buildThread(
        session,
        { sessionId: nested ? below[0] : str(session.meta.sessionId) || id, threadId: isSubagent ? str(session.meta.sessionId) || id : 'main', isSubagent, projectRoot },
        tally,
      );
      if (!thread) continue;
      if (want && !thread.project.toLowerCase().includes(want)) continue;
      if (until && thread.requests[0].ts > until) continue;
      stats.requests += thread.requests.length;
      threads.push(thread);
    } catch {
      unreadable++;
    }
  }

  if (stats.badLines || tally.bad) warnings.push(`gemini: ${stats.badLines + tally.bad} unreadable records were skipped`);
  if (tally.noUsage) warnings.push(`gemini: ${tally.noUsage} responses without token counts were not counted as requests`);
  if (tally.removed) warnings.push(`gemini: ${tally.removed} responses removed by rewinds were not counted`);
  if (tally.unknown) warnings.push(`gemini: ${tally.unknown} records of unknown type were skipped`);
  if (unreadable) warnings.push(`gemini: ${unreadable} sessions could not be read`);
  return { threads, warnings, stats };
}
