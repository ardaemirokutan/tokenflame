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
  let rest = '';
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
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const line of parts) {
      const obj = parse(line);
      if (obj) yield obj;
    }
  }
  const last = parse(rest);
  if (last) yield last;
}

/**
 * Recursively list files under `dir` with the given extension.
 * Files whose mtime is older than `sinceMs` cannot contain requests in the window and are skipped.
 * A missing directory yields an empty list.
 * @returns {Promise<{path:string, mtimeMs:number, size:number}[]>}
 */
export async function listFiles(dir, { ext = '.jsonl', sinceMs } = {}) {
  const out = [];
  async function walk(d) {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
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

/** Content signature: length plus FNV-1a of the head and tail. Same sig = same content for our purposes. */
export function sigOf(str) {
  const s = String(str);
  const sample = s.length <= 1024 ? s : s.slice(0, 512) + s.slice(-512);
  let h = 0x811c9dc5;
  for (let i = 0; i < sample.length; i++) {
    h ^= sample.charCodeAt(i);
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
