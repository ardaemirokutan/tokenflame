// --redact: replace everything a transcript defines (paths, commands, prompt text, MCP server
// and tool names, custom agent, skill and model names) with numbered placeholders, so a report
// can be shared. Numbers are handed out in order of appearance: they carry no information about
// the text they stand for and two different texts never share a placeholder.
import { extname } from 'node:path';
import { PRICES, priceFor } from './pricing.js';

// Names that come from the agent products themselves, not from the user's setup. Anything else
// that would appear as a label is replaced.
const PUBLIC_LABELS = new Set([
  // Claude Code tools
  'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Bash', 'bash', 'BashOutput', 'KillShell',
  'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill', 'ToolSearch', 'TodoWrite',
  'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'Monitor', 'TaskStop', 'TaskOutput', 'SendMessage',
  'SendUserFile', 'Workflow', 'StructuredOutput', 'SubagentHandback', 'CronCreate', 'CronDelete', 'CronList',
  'PushNotification',
  // Codex tools
  'exec', 'exec_command', 'apply_patch', 'shell', 'local_shell', 'view_image', 'web__run', 'web_search',
  'write_stdin', 'update_plan',
  // labels the parsers and the engine create
  'prompt', 'task prompt', 'pasted', 'instructions', 'hook', 'environment', 'unknown', 'AGENTS.md', 'CLAUDE.md',
  'MCP instructions', 'agent listing', 'skill listing', 'tool listing', '@file', 'agent message', 'command',
  'baseline', 'compaction summary', 'session context', 'collaboration_mode', 'host_skills', 'permissions',
  // harness events and reminders
  'SessionStart', 'SubagentStart', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'system-reminder',
  'task-notification', 'diagnostics', 'date', 'model', 'meta', 'notice',
]);
const PUBLIC_AGENT_TYPES = new Set(['Explore', 'Plan', 'general-purpose', 'workflow', 'review', 'unknown', 'fork']);
const FILE_TOOLS = /^(Read|Edit|Write|MultiEdit|NotebookEdit|NotebookRead|apply_patch|@file)$/;

function makeNumberer() {
  const byKind = new Map();
  return (kind, text) => {
    let seen = byKind.get(kind);
    if (!seen) byKind.set(kind, (seen = new Map()));
    const key = String(text);
    let n = seen.get(key);
    if (!n) seen.set(key, (n = seen.size + 1));
    return `${kind}-${n}`;
  };
}

/**
 * @param {object[]} threads Thread[] as in docs/DATA-MODEL.md
 * @returns {object[]} new Thread objects; the input is not modified
 */
export function redactThreads(threads) {
  const num = makeNumberer();
  // One numbering for every label, so a custom tool reads the same on its call and on its result.
  const label = (text) => (!text || PUBLIC_LABELS.has(text) ? text : num('label', text));
  const target = (cat, tool, text) => {
    if (!text) return text;
    if (cat === 'file' || FILE_TOOLS.test(tool ?? '')) {
      const ext = extname(text.replace(/\\/g, '/'));
      return num('file', text) + (/^\.\w{1,8}$/.test(ext) ? ext : '');
    }
    return num(cat, text);
  };
  // Never keep the logged model string: prices match by prefix, so even a known id can carry a
  // private suffix. Replace it with the public table key it is priced as, which keeps every
  // total identical with and without --redact.
  const model = (id) => {
    const key = priceFor(id).pricedAs;
    return Object.hasOwn(PRICES, key) ? key : num('model', id);
  };

  return threads.map((th) => ({
    ...th,
    project: num('project', th.project),
    sessionId: num('session', th.sessionId),
    threadId: th.threadId === 'main' ? 'main' : num('thread', th.threadId),
    agentType: th.agentType == null || PUBLIC_AGENT_TYPES.has(th.agentType) ? th.agentType : num('agent', th.agentType),
    title: num('session', th.sessionId).replace('-', ' '),
    requests: th.requests.map((r) => ({
      ...r,
      model: model(r.model),
      turnTitle: r.turnTitle === undefined ? undefined : '',
      added: r.added.map((it) => {
        const out = { ...it, tool: label(it.tool), target: target(it.cat, it.tool, it.target) };
        delete out.sig; // derived from the content; the engine has not run yet, so keep an opaque stand-in
        if (it.sig) out.sig = num('sig', it.sig);
        return out;
      }),
      outputs: r.outputs.map((o) => ({
        ...o,
        ...(o.tool === undefined ? {} : { tool: label(o.tool) }),
        ...(o.target ? { target: target('call', o.tool, o.target) } : {}),
      })),
    })),
  }));
}
