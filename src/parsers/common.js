// Shared helpers for transcript parsers. Parsers keep sizes and labels, never contents.
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Stream a JSONL file as parsed objects. Bad lines are counted in `stats` and skipped.
 * @param {string} file
 * @param {{lines:number, badLines:number}} stats
 */
export async function* readJsonl(file, stats) {
  // Split on "\n" only. node:readline also breaks on U+2028/U+2029, which JSON allows raw
  // inside strings, so it would cut such records into unparseable fragments.
  const parse = (line) => {
    if (!line.trim()) return undefined;
    stats.lines++;
    try {
      const obj = JSON.parse(line);
      return obj && typeof obj === 'object' ? obj : undefined;
    } catch {
      stats.badLines++;
      return undefined;
    }
  };
  // A record can span many chunks (an embedded image is megabytes on one line). Keep the
  // pieces and join once per record, so only the new chunk is ever searched for a line end.
  let pending = [];
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    let start = 0;
    for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
      const tail = chunk.slice(start, nl);
      const obj = parse(pending.length ? pending.join('') + tail : tail);
      pending = [];
      if (obj) yield obj;
      start = nl + 1;
    }
    if (start < chunk.length) pending.push(chunk.slice(start));
  }
  const last = parse(pending.join(''));
  if (last) yield last;
}

/**
 * Recursively list files under `dir` with the given extension.
 * Files whose mtime is older than `sinceMs` cannot contain requests in the window and are skipped.
 * A missing directory yields an empty list. A directory that exists but cannot be read is
 * reported in `warnings` (when given), so an incomplete scan does not pass for a complete one.
 * @returns {Promise<{path:string, mtimeMs:number, size:number}[]>}
 */
export async function listFiles(dir, { ext = '.jsonl', sinceMs, warnings } = {}) {
  const out = [];
  async function walk(d) {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch (e) {
      if (e?.code !== 'ENOENT' && warnings) warnings.push(`Could not read ${d}: ${e?.code ?? e?.message}`);
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.endsWith(ext)) {
        let s;
        try {
          s = await stat(p);
        } catch {
          continue;
        }
        if (sinceMs && s.mtimeMs < sinceMs) continue;
        out.push({ path: p, mtimeMs: s.mtimeMs, size: s.size });
      }
    }
  }
  await walk(dir);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Content signature: length plus FNV-1a of the whole text. Same sig = same content for our purposes. */
export function sigOf(str) {
  const s = String(str);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return s.length + ':' + (h >>> 0).toString(36);
}

/** Collapse whitespace and cut to `max` characters. */
export function oneLine(str, max = 80) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Parse an ISO timestamp or epoch number to epoch ms; NaN-safe (returns 0 when unusable). */
export function toMs(ts) {
  if (typeof ts === 'number') return ts > 1e12 ? ts : ts * 1000;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : 0;
}
