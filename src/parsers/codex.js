// Codex CLI rollout parser: <CODEX_HOME>/sessions/**/rollout-*.jsonl -> Thread[] (docs/DATA-MODEL.md).
//
// Layout learned from codex-cli 0.172 rollouts. Every line is { timestamp, type, payload }:
//   response_item       context items: message, reasoning, custom_tool_call(+_output), function_call(+_output), ...
//   token_usage_record  one per model response, written right after the response's items
//   event_msg           token_count (usage again, plus rate limits) is written after the tool outputs
// Older layouts have no token_usage_record; there token_count is the only usage marker.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listFiles, oneLine, readJsonl, sigOf, toMs } from './common.js';

// shortcut: an image costs tokens by resolution, not by the length of its base64. 2000 chars is
// the same flat guess the Claude parser uses; upgrade if rollouts ever state image token counts.
const IMAGE_CHARS = 2000;

const SHELL_TOOLS = /^(exec|shell|shell_command|local_shell|exec_command|write_stdin|unified_exec|container\.exec)$/;
const IGNORED_LINES = new Set(['session_meta', 'turn_context', 'world_state', 'response_item', 'event_msg', 'token_usage_record', 'compacted']);
const USAGE_KEYS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];

/** Text and image count of a content value: a string, an array of parts, or a wrapper object. */
function measure(content) {
  if (typeof content === 'string') return { text: content, images: 0 };
  if (Array.isArray(content)) {
    let text = '';
    let images = 0;
    for (const part of content) {
      if (typeof part === 'string') text += part;
      else if (typeof part?.text === 'string') text += part.text;
      else if (/image/.test(part?.type ?? '')) images++;
    }
    return { text, images };
  }
  if (content && typeof content === 'object') return measure(content.content ?? content.output ?? content.text ?? JSON.stringify(content));
  return { text: '', images: 0 };
}

const str = (v) => (typeof v === 'string' ? v : '');

/** First capture group that matched, or ''. */
function grab(text, re) {
  const m = re.exec(text);
  return (m && m.slice(1).find((g) => g !== undefined)) || '';
}

/** The shell command inside tool arguments: JSON ({command|cmd}) or a code-mode script (cmd:"..."). */
function commandOf(input) {
  let cmd;
  try {
    const args = JSON.parse(input);
    cmd = args.command ?? args.cmd;
    // ["bash", "-lc", "<script>"]: the script is the command.
    if (Array.isArray(cmd)) cmd = cmd.length === 3 && /^-\w+$/.test(cmd[1]) ? cmd[2] : cmd.join(' ');
  } catch {
    cmd = grab(input, /\bcmd\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/s);
  }
  return oneLine(typeof cmd === 'string' && cmd ? cmd : input);
}

/**
 * The first file a patch names. A quoted patch ('json' arguments, a code-mode 'script') writes a
 * backslash twice and may end the header line with an escaped line break; the patch itself does neither.
 */
function patchTarget(input, quoted) {
  if (!quoted) return grab(input, /\*\*\* (?:Update|Add|Delete) File: ([^\n]+)/).trim();
  // Only a double quote ends a JSON string: an apostrophe or a backtick there is part of the path.
  const header = quoted === 'json' ? /\*\*\* (?:Update|Add|Delete) File: ((?:\\\\|[^\n\\"])+)/ : /\*\*\* (?:Update|Add|Delete) File: ((?:\\\\|[^\n\\"'`])+)/;
  return grab(input, header).replace(/\\\\/g, '\\').trim();
}

/**
 * What a tool call was about: the category its result belongs to, a tool label and a target.
 * @param {string} name tool name as logged
 * @param {string} input raw argument text
 */
function classifyTool(name, input) {
  // Code mode: the model writes a script for the `exec` tool that calls the real tools as tools.<name>(...).
  const inner = name === 'exec' && /\btools\.([\w$]+)\s*\(/.exec(input);
  if (inner) name = inner[1];
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { cat: 'mcp', tool: mcp[1], target: mcp[2] };
  const path = () => grab(input, /\b(?:file_path|path)["']?\s*:\s*["'`]([^"'`]+)/);
  if (name === 'apply_patch') return { cat: 'file', tool: name, target: patchTarget(input, inner ? 'script' : /^\s*\{/.test(input) && 'json') };
  if (name === 'read_file') return { cat: 'file', tool: name, target: path() };
  if (SHELL_TOOLS.test(name)) return { cat: 'shell', tool: name, target: commandOf(input) };
  if (/^web/.test(name)) return { cat: 'web', tool: name, target: oneLine(grab(input, /\b(?:q|query|url)["']?\s*:\s*["'`]([^"'`]+)/)) };
  if (name === 'view_image') return { cat: 'image', tool: name, target: path() };
  if (name === 'list_dir' || name === 'grep_files') return { cat: 'search', tool: name, target: path() };
  return { cat: 'other', tool: name, target: '' };
}

/**
 * Label for one part of a user/developer message, or null when it belongs to the baseline.
 * A real prompt also returns `prompt`: its text without wrapper blocks, for titles.
 * @param {string} role
 * @param {string} [kind] content_item_kinds entry, e.g. 'user.text', 'agents_md.instructions'
 * @param {object} [prov] provenance of the part
 * @param {string} text
 */
function classifyMessage(role, kind, prov, text) {
  if (typeof kind !== 'string') kind = '';
  // The system prompt and tool lists are what the engine calls the baseline; parsers do not itemise it.
  if (kind === 'model.base_instructions' || kind.startsWith('tools.')) return null;
  if (prov?.hook === true) return { cat: 'hook', tool: 'hook', target: '' };
  if (kind.startsWith('agents_md.')) return { cat: 'memory', tool: 'AGENTS.md', target: '' };
  if (kind.startsWith('environments.')) return { cat: 'hook', tool: 'environment', target: '' };
  if (kind !== 'user.text') {
    if (kind.includes('.')) return { cat: 'memory', tool: kind.split('.')[0], target: '' };
    // Older layouts carry no kind: tell harness blocks from prompts by role and wrapper tag.
    if (role !== 'user') return { cat: 'memory', tool: 'instructions', target: '' };
    if (/^\s*# AGENTS\.md/.test(text)) return { cat: 'memory', tool: 'AGENTS.md', target: '' };
  }
  const tag = /^\s*<([\w-]+)>/.exec(text)?.[1];
  const prompt = text.replace(/^(?:\s*<([\w-]+)>[\s\S]*?<\/\1>)+\s*/, '');
  if (tag && !prompt) return /instructions/.test(tag) ? { cat: 'memory', tool: 'AGENTS.md', target: '' } : { cat: 'hook', tool: tag, target: '' };
  return { cat: 'user', tool: 'prompt', target: '', prompt };
}

/** Raw OpenAI usage -> contract Usage. OpenAI's input_tokens already contains the cached tokens. */
function toUsage(raw, includesReasoning, tally) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const prompt = n(raw.input_tokens);
  // The cached parts are inside input_tokens: a record that says otherwise is capped, not added up.
  const cacheRead = Math.min(n(raw.cached_input_tokens), prompt);
  const cacheWrite5m = Math.min(n(raw.cache_write_input_tokens), prompt - cacheRead);
  if (n(raw.cached_input_tokens) + n(raw.cache_write_input_tokens) > prompt) tally.overCached++;
  const out = n(raw.output_tokens);
  const thinking = n(raw.reasoning_output_tokens);
  // Reasoning is part of output_tokens unless the log says otherwise or the numbers rule it out.
  let inside = includesReasoning;
  if (typeof inside !== 'boolean') inside = !(thinking > 0 && n(raw.total_tokens) === prompt + out + thinking);
  if (thinking > out) inside = false;
  return {
    input: prompt - cacheRead - cacheWrite5m,
    cacheRead,
    cacheWrite5m,
    cacheWrite1h: 0,
    output: inside ? out : out + thinking,
    thinking,
  };
}

/** Usage added since `prev` (cumulative totals), or null when nothing changed. */
function usageDelta(total, prev) {
  const d = {};
  let changed = false;
  for (const k of USAGE_KEYS) {
    d[k] = (total[k] ?? 0) - (prev?.[k] ?? 0);
    if (d[k] !== 0) changed = true;
  }
  return changed ? d : null;
}

function toLimit(rl) {
  if (!Number.isFinite(rl?.primary?.used_percent)) return undefined;
  const minutes = (w) => (Number.isFinite(w?.window_minutes) ? w.window_minutes : 0);
  const limit = { primaryPct: rl.primary.used_percent, primaryWindowMin: minutes(rl.primary) };
  if (Number.isFinite(rl.secondary?.used_percent)) {
    limit.secondaryPct = rl.secondary.used_percent;
    limit.secondaryWindowMin = minutes(rl.secondary);
  }
  return limit;
}

/**
 * Parse one rollout file into a Thread, or null when it holds no usage.
 * @param {string} file
 * @param {{lines:number, badLines:number}} stats
 * @param {{noUsage:number, overCached:number, unknown:Map<string,number>, ids:Map<object,string>}} tally
 */
async function parseFile(file, stats, tally) {
  let meta = null;
  let cwd = '';
  let model = '';
  let title = '';
  let includesReasoning; // last_usage_includes_reasoning, sticky once seen
  let prevTotal = null; // last cumulative usage, to recognise repeated token_count events
  let turn = -1;
  let compactNext = false;
  let noUsage = 0;
  const calls = new Map(); // call_id -> label of the call, for its output
  const prompts = new Map(); // prompt item -> turn title
  const seenResponses = new Set();
  const requests = [];
  const open = (added) => ({ added, outputs: [], own: new Set(), raw: null, id: '', ts: 0, model: '', limit: undefined, compacted: false });
  let cur = open([]);
  let nextAdded = []; // items logged after the open response started: they belong to the next request
  let split = false; // one of them is not the result of a call the open response made

  // What was logged before a compaction marker is inside the summary now. A prompt stays: it starts the
  // turn that the next request serves.
  const kept = (items) => items.filter((it) => it.cat === 'user');
  const close = () => {
    const usage = cur.raw && toUsage(cur.raw, includesReasoning, tally);
    if (usage && Object.values(usage).some(Boolean)) {
      const req = { ts: cur.ts, model: cur.model || 'unknown', turn: 0, usage, added: cur.added, outputs: cur.outputs };
      for (const it of cur.added) {
        if (!prompts.has(it)) continue;
        turn++;
        req.turnTitle = prompts.get(it);
      }
      req.turn = Math.max(0, turn);
      if (cur.compacted) req.compacted = true;
      if (cur.limit) req.limit = cur.limit;
      if (cur.id) tally.ids.set(req, cur.id);
      requests.push(req);
      cur = open(nextAdded);
    } else {
      // A response that never got a usage record (interrupted), or an all-zero one: not an API call.
      // What was sent to it is still in the context (unless a compaction marker followed), and so is a
      // compaction or rate-limit update before it.
      if (cur.outputs.length) noUsage++;
      cur = { ...open((compactNext ? kept(cur.added) : cur.added).concat(nextAdded)), limit: cur.limit, compacted: cur.compacted };
    }
    cur.compacted ||= compactNext;
    compactNext = false;
    nextAdded = [];
    split = false;
  };
  const addItem = (item, own) => {
    if (cur.raw || cur.outputs.length) {
      nextAdded.push(item);
      if (!own) split = true;
    } else cur.added.push(item);
    return item;
  };
  /** Text becomes one item, every image its own. Returns the text item, if any. `own`: see `split`. */
  const addContent = (label, { text, images }, imageLabel = label, own = false) => {
    for (; images > 0; images--) addItem({ ...imageLabel, cat: 'image', chars: IMAGE_CHARS }, own);
    // The wall time in the exec header changes between two runs that print the same thing.
    return text ? addItem({ ...label, chars: text.length, sig: sigOf(text.replace(/Wall time [\d.]+ seconds/, '')) }, own) : null;
  };
  const addOutput = (part) => {
    // A usage marker always precedes the next response, so anything logged after it starts a new one.
    // Before the marker a message ends the response; the result of one of its own calls does not,
    // because the next call of the same response can be logged after that result. A compaction marker
    // ends it too: what the model writes after the marker is a new response.
    if (cur.raw || split || compactNext) close();
    cur.outputs.push(part);
  };
  const setUsage = (raw, ts) => {
    cur.raw = raw;
    cur.ts = ts;
    cur.model = model;
  };
  const markCompaction = () => {
    if (cur.raw || cur.outputs.length) {
      compactNext = true;
      nextAdded = kept(nextAdded);
    } else {
      cur.compacted = true;
      cur.added = kept(cur.added);
    }
  };
  const unknown = (type) => tally.unknown.set(type, (tally.unknown.get(type) ?? 0) + 1);
  const isSubagent = () => meta?.thread_source === 'subagent' || Boolean(meta?.parent_thread_id);

  for await (const line of readJsonl(file, stats)) {
    try {
      const p = line.payload && typeof line.payload === 'object' ? line.payload : {};
      const ts = toMs(line.timestamp);
      switch (line.type) {
        case 'session_meta':
          meta ??= p;
          cwd ||= str(p.cwd);
          model ||= str(p.model) || str(p.base_instructions?.provenance?.model);
          break;
        case 'turn_context':
          model = str(p.model) || str(p.collaboration_mode?.settings?.model) || model;
          cwd ||= str(p.cwd);
          break;
        case 'compacted':
          markCompaction();
          break;
        case 'token_usage_record':
          if (!p.usage || seenResponses.has(p.response_id)) break;
          // An all-zero record is not a response (see close): it does not claim the id, so the real
          // record for that response is still billed and, while the response is open, replaces it.
          if (p.response_id && Object.values(toUsage(p.usage, includesReasoning, { overCached: 0 })).some(Boolean)) seenResponses.add(p.response_id);
          if (cur.raw && !(cur.id && cur.id === p.response_id)) close();
          setUsage(p.usage, ts);
          cur.id = str(p.response_id);
          if (p.thread_token_usage) prevTotal = p.thread_token_usage;
          break;
        case 'event_msg': {
          if (p.type === 'context_compacted') markCompaction();
          if (p.type !== 'token_count') break;
          const info = p.info && typeof p.info === 'object' ? p.info : {};
          if (typeof info.last_usage_includes_reasoning === 'boolean') includesReasoning = info.last_usage_includes_reasoning;
          let raw = info.last_token_usage ?? null;
          if (info.total_token_usage) {
            // An unchanged total repeats a response that is already counted (or only updates the rate limits).
            const delta = usageDelta(info.total_token_usage, prevTotal);
            prevTotal = info.total_token_usage;
            raw = delta && (raw ?? delta);
          }
          if (raw && !cur.raw) setUsage(raw, ts);
          const limit = toLimit(p.rate_limits);
          // A snapshot logged on its own waits for the next request: stamped with an earlier request's
          // time it would show a later reading as if it had been taken then.
          if (limit) cur.limit = limit;
          if (cur.raw) close();
          break;
        }
        case 'response_item':
          switch (p.type) {
            case 'message': {
              if (p.role === 'assistant') {
                addOutput({ kind: 'text', chars: measure(p.content).text.length });
                break;
              }
              const extra = p.internal_chat_message_metadata_passthrough ?? {};
              let first = null; // the message's first prompt item: one message is one turn, however many parts
              let said = '';
              (Array.isArray(p.content) ? p.content : [p.content]).forEach((part, i) => {
                const size = measure([part]);
                const found = classifyMessage(p.role, extra.content_item_kinds?.[i], extra.content_item_metadata?.[i]?.provenance, size.text);
                if (!found) return;
                const { prompt, ...label } = found;
                if (prompt !== undefined && isSubagent()) label.tool = 'task prompt';
                const item = addContent(label, size, { tool: 'pasted', target: '' });
                if (!item || prompt === undefined) return;
                first ??= item;
                said ||= oneLine(prompt);
              });
              if (first) {
                title ||= said;
                prompts.set(first, oneLine(said, 60));
              }
              break;
            }
            case 'reasoning': {
              const visible = measure(p.summary).text.length + measure(p.content).text.length;
              // Hidden reasoning is logged encrypted as base64: about 3 bytes per 4 characters.
              addOutput({ kind: 'thinking', chars: visible || Math.round(str(p.encrypted_content).length * 0.75) });
              break;
            }
            case 'custom_tool_call':
            case 'function_call':
            case 'local_shell_call':
            case 'web_search_call': {
              const args = p.input ?? p.arguments ?? p.action ?? '';
              const input = typeof args === 'string' ? args : JSON.stringify(args);
              const label = classifyTool(typeof p.name === 'string' ? p.name : p.type.replace(/_call$/, ''), input);
              addOutput({ kind: 'call', tool: label.tool, target: label.target, chars: input.length });
              if (p.call_id) {
                calls.set(p.call_id, label);
                cur.own.add(p.call_id);
              }
              break;
            }
            case 'custom_tool_call_output':
            case 'function_call_output':
              addContent(calls.get(p.call_id) ?? { cat: 'other', tool: 'unknown', target: '' }, measure(p.output), undefined, cur.own.has(p.call_id));
              break;
            case 'additional_tools': // tool definitions: baseline
              break;
            case 'compaction':
              markCompaction();
              break;
            default:
              unknown(`response_item/${p.type}`);
          }
          break;
        default:
          if (!IGNORED_LINES.has(line.type)) unknown(String(line.type));
      }
    } catch {
      stats.badLines++; // a field of the wrong shape: this record is skipped, the file goes on
    }
  }
  close();
  if (!requests.length) return null;
  tally.noUsage += noUsage;

  const sub = meta?.source?.subagent;
  const ownId = str(meta?.id) || /([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1] || file; // an id that is not a string is no id
  return {
    source: 'codex',
    project: cwd || '(unknown)',
    // A subagent logs its parent's session id, which keeps it in the same session as the parent.
    sessionId: str(meta?.session_id) || (isSubagent() ? str(meta.parent_thread_id) : '') || ownId,
    threadId: isSubagent() ? ownId : 'main',
    isSubagent: isSubagent(),
    agentType: !isSubagent() ? null : typeof sub === 'string' ? sub : (sub && Object.keys(sub)[0]) || 'subagent',
    title: title || '(no prompt)',
    requests,
  };
}

/**
 * @param {{dir?:string, since?:number, until?:number, project?:string}} [opts]
 * @returns {Promise<{threads:object[], warnings:string[], stats:{files:number, lines:number, badLines:number, requests:number}}>}
 */
export async function parseCodex({ dir, since, until, project } = {}) {
  dir ??= join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  const stats = { files: 0, lines: 0, badLines: 0, requests: 0 };
  const tally = { noUsage: 0, overCached: 0, unknown: new Map(), ids: new Map() };
  const warnings = [];
  const threads = [];
  let noUsageFiles = 0;
  let unreadable = 0;
  const want = project?.toLowerCase();

  for (const file of await listFiles(dir, { sinceMs: since, warnings })) {
    stats.files++;
    let thread;
    try {
      thread = await parseFile(file.path, stats, tally);
    } catch {
      unreadable++;
      continue;
    }
    if (!thread) {
      noUsageFiles++;
      continue;
    }
    if (want && !thread.project.toLowerCase().includes(want)) continue;
    if (until && thread.requests[0].ts > until) continue;
    threads.push(thread);
  }

  // A copied or resumed rollout repeats responses that are already billed. As in the Claude parser the
  // thread that reaches furthest bills them and the other copies keep them as `inherited` (context
  // only), so a response of a session counts once. When two end at the same time the longer history
  // does: a plain resume stays one thread.
  const seen = new Set();
  for (const t of [...threads].sort((a, b) => b.requests.at(-1).ts - a.requests.at(-1).ts || b.requests.length - a.requests.length)) {
    t.requests = t.requests.map((r) => {
      const key = tally.ids.has(r) && JSON.stringify([t.sessionId, tally.ids.get(r)]); // a pair, so no two can collide
      return !key || (!seen.has(key) && seen.add(key)) ? r : { ...r, inherited: true };
    });
    stats.requests += t.requests.filter((r) => !r.inherited).length;
  }

  if (noUsageFiles) warnings.push(`codex: ${noUsageFiles} of ${stats.files} session files have no token usage and were skipped`);
  if (stats.badLines) warnings.push(`codex: ${stats.badLines} unreadable lines were skipped`);
  if (tally.noUsage) warnings.push(`codex: ${tally.noUsage} responses without a usage record were skipped`);
  if (tally.overCached) warnings.push(`codex: ${tally.overCached} usage records with more cached than input tokens were capped`);
  if (tally.unknown.size) {
    const total = [...tally.unknown.values()].reduce((a, b) => a + b, 0);
    warnings.push(`codex: ${total} records of unknown type were skipped (${[...tally.unknown.keys()].sort().slice(0, 8).join(', ')})`);
  }
  if (unreadable) warnings.push(`codex: ${unreadable} session files could not be read`);
  return { threads: threads.filter((t) => t.requests.some((r) => !r.inherited)), warnings, stats };
}
