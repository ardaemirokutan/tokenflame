// --redact: replace paths, commands and prompt text with placeholders so a report can be shared.
// Placeholders are consistent inside one run and salted per run, so they cannot be matched
// against a dictionary of guessed paths or correlated between two reports.
import { randomBytes } from 'node:crypto';
import { extname } from 'node:path';

function makeTagger(salt) {
  const seen = new Map();
  return (text) => {
    const key = String(text);
    let tag = seen.get(key);
    if (!tag) {
      let h = 0x811c9dc5;
      for (const ch of salt + key) {
        h ^= ch.codePointAt(0);
        h = Math.imul(h, 0x01000193);
      }
      tag = (h >>> 0).toString(16).padStart(8, '0').slice(0, 6);
      seen.set(key, tag);
    }
    return tag;
  };
}

// Tool and category names stay (they are needed to read the report); what they were pointed at goes.
function redactTarget(cat, target, tag) {
  if (!target) return target;
  if (cat === 'file') {
    const ext = extname(target);
    return `file-${tag(target)}${/^\.\w{1,8}$/.test(ext) ? ext : ''}`;
  }
  if (cat === 'mcp') return target; // the MCP tool name, needed to read the report
  return `${cat}-${tag(target)}`;
}

/**
 * @param {object[]} threads Thread[] as in docs/DATA-MODEL.md
 * @param {string} [salt] fixed salt for tests
 * @returns {object[]} new Thread objects; the input is not modified
 */
export function redactThreads(threads, salt = randomBytes(8).toString('hex')) {
  const tag = makeTagger(salt);
  return threads.map((th) => ({
    ...th,
    project: `project-${tag(th.project)}`,
    sessionId: `session-${tag(th.sessionId)}`,
    title: `session ${tag(th.sessionId)}`,
    requests: th.requests.map((r) => ({
      ...r,
      turnTitle: r.turnTitle === undefined ? undefined : '',
      added: r.added.map((it) => ({ ...it, target: redactTarget(it.cat, it.target, tag) })),
      outputs: r.outputs.map((o) => (o.target ? { ...o, target: redactTarget(o.kind === 'call' && /^(Read|Edit|Write|NotebookEdit|MultiEdit|apply_patch)$/.test(o.tool ?? '') ? 'file' : 'call', o.target, tag) } : o)),
    })),
  }));
}
