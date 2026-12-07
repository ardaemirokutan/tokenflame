import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { LANGS, detectLang, translator } from './i18n/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const VALUE_FLAGS = new Set(['since', 'until', 'project', 'agent', 'out', 'claude-dir', 'codex-dir', 'agy-dir', 'gemini-dir', 'lang']);
const BOOL_FLAGS = new Set(['all', 'open', 'no-open', 'json', 'findings', 'redact', 'demo', 'help', 'version']);
const EN = translator('en');

/** Parse argv into an options object. Throws an Error with a user-facing message on bad input. */
export function parseArgs(argv, t = EN) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '-h') a = '--help';
    if (a === '-v') a = '--version';
    if (!a.startsWith('--')) throw new Error(t('cli.err.unexpected', { arg: a }));
    let [name, value] = a.slice(2).split(/=(.*)/s);
    if (BOOL_FLAGS.has(name)) {
      if (value !== undefined) throw new Error(t('cli.err.noValue', { name }));
      o[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      if (value === undefined) {
        value = argv[++i];
        // "--out --redact" must not swallow the next flag as a file name (that would silently
        // switch redaction off). A value that really starts with dashes can be given as --out=VALUE.
        if (value === undefined || value.startsWith('-')) throw new Error(t('cli.err.needsValue', { name }));
      }
      if (value === '') throw new Error(t('cli.err.needsValue', { name }));
      o[name] = value;
    } else {
      throw new Error(t('cli.err.unknown', { name }));
    }
  }
  if (o.agent && !['claude', 'codex', 'agy', 'gemini', 'all'].includes(o.agent)) {
    throw new Error(t('cli.err.agent', { value: o.agent }));
  }
  if (o.lang && !LANGS.includes(o.lang)) throw new Error(t('cli.err.lang', { value: o.lang }));
  return o;
}

/**
 * Turn "7d", "24h", "2w", "30m" or a date into epoch ms.
 * A bare date (2026-12-01) means that day in local time, the same days the report groups by:
 * its first millisecond, or its last one when `end` is set.
 */
export function parseWhen(text, now = Date.now(), { end = false, t = EN } = {}) {
  const span = /^(\d+(?:\.\d+)?)([mhdw])$/.exec(text);
  if (span) return now - Number(span[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[span[2]];
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (day) {
    const [y, mo, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const start = new Date(2000, 0, 1);
    start.setFullYear(y, mo - 1, d); // setFullYear takes the year literally (no 99 -> 1999)
    // A date that rolls over (month 13, day 31 of a short month) is a typo, not another date.
    if (start.getFullYear() === y && start.getMonth() === mo - 1 && start.getDate() === d) {
      if (!end) return start.getTime();
      const next = new Date(start);
      next.setDate(d + 1);
      return next.getTime() - 1;
    }
  } else {
    const t = Date.parse(text);
    if (Number.isFinite(t)) return t;
  }
  throw new Error(t('cli.err.when', { text }));
}

// The report holds file paths and prompt snippets, so the default location is private to the
// user (not the shared temp directory) and the file is created readable by the owner only.
export function defaultReportPath(env = process.env, platform = process.platform) {
  const base = env.XDG_CACHE_HOME || (platform === 'win32' && env.LOCALAPPDATA) || join(homedir(), '.cache');
  return join(base, 'tokenflame', 'report.html');
}

// Write through a fresh owner-only file and rename it into place: an existing file's looser
// permissions are not kept, and a symlink at the destination is replaced instead of followed.
export async function writePrivate(file, text) {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tf-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** Can a browser window appear on this screen? Not on a headless Linux box, in CI or over SSH. */
function hasDesktop(env = process.env, platform = process.platform) {
  if (env.CI || env.SSH_CONNECTION) return false;
  return platform !== 'linux' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * The system's opener for a file in the default browser. No shell on any platform: the target is one
 * argument, so characters like & in it are inert. On Windows, explorer.exe would read a comma in the
 * path as a switch separator; url.dll's FileProtocolHandler takes the file URL (spaces as %20) as is.
 */
export function openCommand(file, platform = process.platform) {
  if (platform === 'darwin') return ['open', [file]];
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', pathToFileURL(file).href]];
  return ['xdg-open', [file]];
}

/** Start the opener; resolves true once it is running, false if it could not start. Never waits for it. */
function openInBrowser(file) {
  const [cmd, args] = openCommand(file);
  return new Promise((done) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.once('error', () => done(false));
      child.once('spawn', () => {
        child.unref();
        done(true);
      });
    } catch {
      done(false);
    }
  });
}

/** Ask a yes/no question; Enter means yes. */
async function ask(question, yes, input, output) {
  const rl = createInterface({ input, output });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === '' || yes.split('|').includes(answer);
  } finally {
    rl.close();
  }
}

export async function main(argv, io = { out: process.stdout, err: process.stderr, in: process.stdin }) {
  // The language is needed for the first error message, before the rest of argv is checked.
  const langArg = argv.map((a, i) => (a === '--lang' ? argv[i + 1] : a.startsWith('--lang=') ? a.slice(7) : null)).findLast(Boolean);
  const lang = LANGS.includes(langArg) ? langArg : detectLang();
  const t = translator(lang);
  let opts;
  try {
    opts = parseArgs(argv, t);
  } catch (e) {
    io.err.write(`${e.message}\n\n${t('cli.err.seeHelp')}\n`);
    return 2;
  }
  if (opts.help) {
    io.out.write(t('cli.help') + '\n');
    return 0;
  }
  const version = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version;
  if (opts.version) {
    io.out.write(version + '\n');
    return 0;
  }

  // The bundled demo data has fixed dates, so it gets no implicit window; explicit bounds still apply.
  const now = Date.now();
  let since, until;
  try {
    since = opts.all ? undefined : opts.since ? parseWhen(opts.since, now, { t }) : opts.demo ? undefined : parseWhen('7d', now);
    until = opts.until ? parseWhen(opts.until, now, { end: true, t }) : opts.demo ? undefined : now;
  } catch (e) {
    io.err.write(e.message + '\n');
    return 2;
  }

  const want = opts.agent ?? 'all';
  const claudeDir = opts.demo ? join(ROOT, 'demo', 'claude', 'projects') : opts['claude-dir'];
  const codexDir = opts.demo ? join(ROOT, 'demo', 'codex', 'sessions') : opts['codex-dir'];
  const agyDir = opts.demo ? join(ROOT, 'demo', 'agy', 'brain') : opts['agy-dir'];
  const geminiDir = opts.demo ? join(ROOT, 'demo', 'gemini', 'tmp') : opts['gemini-dir'];
  const filter = { since, until, project: opts.project };

  const jobs = [];
  if (want === 'all' || want === 'claude') jobs.push(['claude', () => import('./parsers/claude.js').then((m) => m.parseClaude({ dir: claudeDir, ...filter }))]);
  if (want === 'all' || want === 'codex') jobs.push(['codex', () => import('./parsers/codex.js').then((m) => m.parseCodex({ dir: codexDir, ...filter }))]);
  if (want === 'all' || want === 'agy') jobs.push(['agy', () => import('./parsers/agy.js').then((m) => m.parseAgy({ dir: agyDir, ...filter }))]);

  if (want === 'all' || want === 'gemini') jobs.push(['gemini', () => import('./parsers/gemini.js').then((m) => m.parseGemini({ dir: geminiDir, ...filter }))]);

  let threads = [];
  let notes = [];
  const sources = [];
  const results = await Promise.all(jobs.map(([name, run]) => run().then((r) => [name, r], (e) => [name, e])));
  for (const [name, r] of results) {
    if (r instanceof Error) {
      notes.push(t('cli.note.unreadable', { name, message: r.message }));
      continue;
    }
    if (r.threads.length) sources.push(name);
    threads = threads.concat(r.threads);
    notes.push(...r.warnings);
  }

  if (opts.redact) {
    const { redactThreads } = await import('./redact.js');
    threads = redactThreads(threads);
  }

  const { analyze } = await import('./engine.js');
  const analysis = analyze(threads, { since, until });
  notes = [...new Set([...notes, ...(analysis.warnings ?? [])])];
  // Notes can quote file paths and model names, so under --redact only their number is shown.
  if (opts.redact && notes.length) notes = [t('cli.note.hidden', { n: notes.length })];

  if (!analysis.totals.requests) {
    io.err.write(`${t(since ? 'cli.none.period' : 'cli.none')}\n${t('cli.none.looked')}\n${t('cli.none.try')}\n`);
    const { cleanText } = await import('./term.js');
    for (const w of notes.slice(0, 5)) io.err.write(`  ${t('cli.none.note', { text: cleanText(w) })}\n`);
    return 1;
  }

  const { buildReportData } = await import('./reportdata.js');
  const data = buildReportData(analysis, {
    tool: 'tokenflame',
    version,
    generatedAt: new Date(now).toISOString(),
    sources,
    since: since ?? null,
    until: until ?? null,
    redacted: Boolean(opts.redact),
    demo: Boolean(opts.demo),
    lang,
    priceNote: t('cli.priceNote'),
  });
  data.warnings = notes;

  if (opts.findings) {
    const { meta, totals, insights, cats } = data;
    io.out.write(JSON.stringify({ meta, totals, insights, cats, warnings: data.warnings }) + '\n');
    return 0;
  }
  if (opts.json) {
    io.out.write(JSON.stringify(data) + '\n');
    return 0;
  }

  // The page can switch language, so it carries the findings in every language (HTML only, not --json).
  const { buildInsights } = await import('./insights.js');
  const { renderReport } = await import('./report.js');
  const file = resolve(opts.out ?? defaultReportPath());
  const insightsByLang = Object.fromEntries(LANGS.map((l) => [l, l === lang ? data.insights : buildInsights(analysis, data.trees, l)]));
  await writePrivate(file, renderReport({ ...data, insightsByLang }));

  const { renderSummary } = await import('./term.js');
  const tty = Boolean(io.out.isTTY);
  const color = tty && !process.env.NO_COLOR;
  io.out.write(renderSummary(data, { color, width: io.out.columns }) + '\n');
  const url = pathToFileURL(file).href;
  // OSC 8: terminals that support it make the text a clickable link; others ignore the escape codes.
  const link = (text) => (tty ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text);
  io.out.write(`\n  ${t('cli.report', { file: link(file) })}\n  ${t('cli.link', { url: link(url) })}\n\n`);

  // Ask only where someone can answer and a browser can appear; scripts and agents are never blocked.
  const input = io.in ?? process.stdin;
  let open = Boolean(opts.open) && !opts['no-open'];
  if (!open && !opts.open && !opts['no-open'] && tty && input.isTTY && hasDesktop()) {
    open = await ask(`  ${t('cli.ask')}`, t('cli.yes'), input, io.out);
  }
  if (open) io.out.write(`  ${(await openInBrowser(file)) ? t('cli.opening') : t('cli.openFailed')}\n\n`);
  return 0;
}
