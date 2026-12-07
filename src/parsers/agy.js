// Antigravity CLI (`agy`) parser: <dir>/<sessionId>/.system_generated/logs/transcript_full.jsonl -> Thread[]
// (docs/DATA-MODEL.md).
//
// Layout measured on agy logs. One JSON object per step: { step_index, source, type, status, created_at, content }.
//   USER_INPUT         the prompt, wrapped in <USER_REQUEST>, plus metadata blocks
//   PLANNER_RESPONSE   one model call: model, input_tokens, cache_read_tokens, output_tokens, thinking (text),
//                      content (reply text), tool_calls [{name, args}]
//   GENERIC            the result of one tool call; they follow the response, in the order of its tool_calls
// input_tokens does NOT contain cache_read_tokens: the next response's cache_read_tokens equals the previous
// input + cache_read (+1), so prompt size = input + cache_read. The log has no thinking token count and no cwd.
// transcript.jsonl, transcript_full.jsonl and logs/chunks/ hold the same steps; one source per session is read.
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { oneLine, readJsonl, sigOf, toMs } from './common.js';

const LOGS = join('.system_generated', 'logs');
const FILE_TOOLS = /^(read_file|view_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|edit_file)$/;
const SHELL_TOOLS = /^(run_command|command_status|send_command_input)$/;
const SEARCH_TOOLS = /^(grep_search|find_by_name|list_dir)$/;
const WEB_TOOLS = /^(search_web|read_url_content|browser_.*)$/;

const str = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** Category, tool label and target of a tool call. */
function classify(call) {
  const name = str(call?.name);
  const args = call?.args && typeof call.args === 'object' ? call.args : {};
  const path = str(args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.SearchPath);
  if (FILE_TOOLS.test(name)) return { cat: 'file', tool: name, target: path };
  if (SHELL_TOOLS.test(name)) return { cat: 'shell', tool: name, target: oneLine(str(args.CommandLine)) };
  if (SEARCH_TOOLS.test(name)) return { cat: 'search', tool: name, target: path || oneLine(str(args.Query ?? args.Pattern)) };
  if (WEB_TOOLS.test(name)) return { cat: 'web', tool: name, target: oneLine(str(args.query ?? args.Url ?? args.url)) };
  return { cat: 'other', tool: name || 'unknown', target: '' };
}

/** The step files of one session: one source only, the most complete first. */
async function stepFiles(logs) {
  for (const name of ['transcript_full', 'transcript']) {
    try {
      await stat(join(logs, `${name}.jsonl`));
      return [join(logs, `${name}.jsonl`)];
    } catch {}
  }
  for (const name of ['transcript_full', 'transcript']) {
    try {
      const chunks = (await readdir(join(logs, 'chunks', name))).filter((f) => f.endsWith('.jsonl')).sort();
      if (chunks.length) return chunks.map((f) => join(logs, 'chunks', name, f));
    } catch {}
  }
  return [];
}

/** Parse one session into a Thread, or null when it holds no usage. */
async function parseSession(files, sessionId, stats, tally) {
  let turn = -1;
  let title = '';
  let turnTitle;
  let project = '';
  let added = [];
  let results = []; // labels of the tool calls whose results have not arrived yet
  const requests = [];

  for (const file of files) {
    for await (const line of readJsonl(file, stats)) {
      try {
        const ts = toMs(line.created_at);
        switch (line.type) {
          case 'USER_INPUT': {
            const text = str(line.content);
            const prompt = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(text)?.[1] ?? text;
            turn++;
            turnTitle = oneLine(prompt, 60);
            title ||= oneLine(prompt, 80);
            added.push({ cat: 'user', tool: 'prompt', target: '', chars: prompt.length, sig: sigOf(prompt) });
            // Metadata blocks (time, settings) around the request are harness text.
            if (text.length > prompt.length) added.push({ cat: 'hook', tool: 'metadata', target: '', chars: text.length - prompt.length });
            break;
          }
          case 'PLANNER_RESPONSE': {
            const calls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
            const labels = calls.map(classify);
            results = labels;
            if (!project) {
              // The log names no working directory: the first absolute file a tool touched outside agy's own folder stands in.
              const p = calls.map((c) => str(c?.args?.Path)).find((x) => x.startsWith('/') && !x.includes('/.gemini/'));
              if (p) project = dirname(p);
            }
            const usage = { input: num(line.input_tokens), cacheRead: num(line.cache_read_tokens), cacheWrite5m: 0, cacheWrite1h: 0, output: num(line.output_tokens), thinking: 0 };
            if (!usage.input && !usage.cacheRead && !usage.output) {
              tally.noUsage++;
              break;
            }
            const outputs = [];
            if (str(line.thinking)) outputs.push({ kind: 'thinking', chars: line.thinking.length });
            if (str(line.content)) outputs.push({ kind: 'text', chars: line.content.length });
            for (const [i, c] of calls.entries()) outputs.push({ kind: 'call', tool: labels[i].tool, target: labels[i].target, chars: JSON.stringify(c?.args ?? {}).length });
            const req = { ts, model: str(line.model) || 'unknown', turn: Math.max(0, turn), usage, added, outputs };
            if (turnTitle !== undefined) req.turnTitle = turnTitle;
            turnTitle = undefined;
            added = [];
            requests.push(req);
            break;
          }
          case 'GENERIC': {
            const text = str(line.content);
            const label = results.shift() ?? { cat: 'other', tool: 'unknown', target: '' };
            // The Created At / Completed At header differs between two identical results.
            added.push({ ...label, chars: text.length, sig: sigOf(text.replace(/^(?:Created|Completed) At:.*\n?/gm, '')) });
            break;
          }
          default:
            tally.unknown++;
        }
      } catch {
        stats.badLines++; // a field of the wrong shape: this step is skipped, the file goes on
      }
    }
  }
  if (!requests.length) return null;
  return { source: 'agy', project: project || '(unknown)', sessionId, threadId: 'main', isSubagent: false, agentType: null, title: title || '(no prompt)', requests };
}

/**
 * @param {{dir?:string, since?:number, until?:number, project?:string}} [opts]
 * @returns {Promise<{threads:object[], warnings:string[], stats:{files:number, lines:number, badLines:number, requests:number}}>}
 */
export async function parseAgy({ dir, since, until, project } = {}) {
  dir ??= join(homedir(), '.gemini', 'antigravity-cli', 'brain');
  const stats = { files: 0, lines: 0, badLines: 0, requests: 0 };
  const tally = { noUsage: 0, unknown: 0 };
  const warnings = [];
  const threads = [];
  let unreadable = 0;
  const want = project?.toLowerCase();

  let sessions = [];
  try {
    sessions = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (e) {
    if (e?.code !== 'ENOENT') warnings.push(`Could not read ${dir}: ${e?.code ?? e?.message}`);
  }
  for (const id of sessions) {
    let files;
    try {
      files = await stepFiles(join(dir, id, LOGS));
      // A session whose newest file is older than the window cannot hold requests in it.
      if (since && files.length && Math.max(...(await Promise.all(files.map(async (f) => (await stat(f)).mtimeMs)))) < since) continue;
    } catch {
      unreadable++;
      continue;
    }
    if (!files.length) continue;
    stats.files += files.length;
    let thread;
    try {
      thread = await parseSession(files, id, stats, tally);
    } catch {
      unreadable++;
      continue;
    }
    if (!thread) continue;
    if (want && !thread.project.toLowerCase().includes(want)) continue;
    if (until && thread.requests[0].ts > until) continue;
    stats.requests += thread.requests.length;
    threads.push(thread);
  }

  if (stats.badLines) warnings.push(`agy: ${stats.badLines} unreadable lines were skipped`);
  if (tally.noUsage) warnings.push(`agy: ${tally.noUsage} responses without token counts were skipped`);
  if (tally.unknown) warnings.push(`agy: ${tally.unknown} steps of unknown type were skipped`);
  if (unreadable) warnings.push(`agy: ${unreadable} sessions could not be read`);
  return { threads, warnings, stats };
}
