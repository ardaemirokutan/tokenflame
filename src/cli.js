import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `tokenflame - a flame graph of where your AI coding agent's tokens went

Usage
  tokenflame [options]

Options
  --since <when>      Start of the period: 7d, 24h, 2w or a date like 2026-12-01 (default: 7d)
  --until <when>      End of the period, same formats (default: now)
  --all               Analyse everything on disk
  --project <text>    Only projects whose path contains <text>
  --agent <name>      claude, codex or all (default: all)
  --out <file>        Where to write the HTML report (default: ~/.cache/tokenflame/report.html)
  --no-open           Do not open the report in the browser
  --json              Print the report data as JSON instead of writing HTML
  --redact            Replace file paths, commands and prompt text with placeholders
  --demo              Run on the bundled synthetic data
  --claude-dir <dir>  Claude Code projects directory (default: ~/.claude/projects)
  --codex-dir <dir>   Codex sessions directory (default: ~/.codex/sessions)
  -v, --version       Print the version
  -h, --help          Print this help

Everything runs locally. tokenflame reads transcript files and writes one HTML file.
It never sends anything anywhere.`;

const VALUE_FLAGS = new Set(['since', 'until', 'project', 'agent', 'out', 'claude-dir', 'codex-dir']);
const BOOL_FLAGS = new Set(['all', 'no-open', 'json', 'redact', 'demo', 'help', 'version']);

/** Parse argv into an options object. Throws an Error with a user-facing message on bad input. */
export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '-h') a = '--help';
    if (a === '-v') a = '--version';
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    let [name, value] = a.slice(2).split(/=(.*)/s);
    if (BOOL_FLAGS.has(name)) {
      o[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      if (value === undefined) value = argv[++i];
      if (value === undefined) throw new Error(`--${name} needs a value`);
      o[name] = value;
    } else {
      throw new Error(`Unknown option: --${name}`);
    }
  }
  if (o.agent && !['claude', 'codex', 'all'].includes(o.agent)) {
    throw new Error(`--agent must be claude, codex or all (got ${o.agent})`);
  }
  return o;
}

/** Turn "7d", "24h", "2w", "30m" or a date string into epoch ms. `now` is injectable for tests. */
export function parseWhen(text, now = Date.now()) {
  const m = /^(\d+(?:\.\d+)?)([mhdw])$/.exec(text);
  if (m) return now - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2]];
  const t = Date.parse(text);
  if (Number.isFinite(t)) return t;
  throw new Error(`Cannot read "${text}" as a time. Use 7d, 24h, 2w or a date like 2026-12-01.`);
}

// The report holds file paths and prompt snippets, so the default location is private to the
// user (not the shared temp directory) and the file is created readable by the owner only.
export function defaultReportPath(env = process.env, platform = process.platform) {
  const base = env.XDG_CACHE_HOME || (platform === 'win32' && env.LOCALAPPDATA) || join(homedir(), '.cache');
  return join(base, 'tokenflame', 'report.html');
}

function openInBrowser(file) {
  const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  if (headlessLinux || process.env.CI || process.env.SSH_CONNECTION) return false;
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [file]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', file]]
    : ['xdg-open', [file]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function main(argv, io = { out: process.stdout, err: process.stderr }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    io.err.write(`${e.message}\n\nRun tokenflame --help for the options.\n`);
    return 2;
  }
  if (opts.help) {
    io.out.write(HELP + '\n');
    return 0;
  }
  const version = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version;
  if (opts.version) {
    io.out.write(version + '\n');
    return 0;
  }

  let since, until;
  try {
    until = opts.until ? parseWhen(opts.until) : undefined;
    since = opts.all || opts.demo ? undefined : parseWhen(opts.since ?? '7d');
  } catch (e) {
    io.err.write(e.message + '\n');
    return 2;
  }

  const want = opts.agent ?? 'all';
  const claudeDir = opts.demo ? join(ROOT, 'demo', 'claude', 'projects') : opts['claude-dir'];
  const codexDir = opts.demo ? join(ROOT, 'demo', 'codex', 'sessions') : opts['codex-dir'];
  const filter = { since, until, project: opts.project };

  const jobs = [];
  if (want !== 'codex') jobs.push(['claude', () => import('./parsers/claude.js').then((m) => m.parseClaude({ dir: claudeDir, ...filter }))]);
  if (want !== 'claude') jobs.push(['codex', () => import('./parsers/codex.js').then((m) => m.parseCodex({ dir: codexDir, ...filter }))]);

  let threads = [];
  const warnings = [];
  const sources = [];
  const results = await Promise.all(jobs.map(([name, run]) => run().then((r) => [name, r], (e) => [name, e])));
  for (const [name, r] of results) {
    if (r instanceof Error) {
      warnings.push(`Could not read ${name} transcripts: ${r.message}`);
      continue;
    }
    if (r.threads.length) sources.push(name);
    threads = threads.concat(r.threads);
    warnings.push(...r.warnings);
  }

  if (opts.redact) {
    const { redactThreads } = await import('./redact.js');
    threads = redactThreads(threads);
  }

  const { analyze } = await import('./engine.js');
  const analysis = analyze(threads, { since, until });

  if (!analysis.totals.requests) {
    io.err.write(
      'No agent activity found' + (since ? ' in this period' : '') + '.\n' +
      'tokenflame looked for Claude Code transcripts in ~/.claude/projects and Codex sessions in ~/.codex/sessions.\n' +
      'Try --all for the whole history, --claude-dir / --codex-dir for another location, or --demo to see a sample report.\n'
    );
    for (const w of warnings.slice(0, 5)) io.err.write(`  note: ${w}\n`);
    return 1;
  }

  const { buildReportData } = await import('./reportdata.js');
  const data = buildReportData(analysis, {
    tool: 'tokenflame',
    version,
    generatedAt: new Date().toISOString(),
    sources,
    since: since ?? null,
    until: until ?? null,
    redacted: Boolean(opts.redact),
    demo: Boolean(opts.demo),
    priceNote:
      'Dollar figures are API-equivalent: tokens priced at public API list prices. On a subscription you do not pay this amount, but it tracks how fast you use up your limit.',
  });
  const notes = [...new Set([...(data.warnings ?? []), ...warnings])];
  // Parser notes can quote file paths, so a redacted report only says how many there were.
  data.warnings = opts.redact && notes.length ? [`${notes.length} note${notes.length > 1 ? 's' : ''} hidden by --redact`] : notes;

  if (opts.json) {
    io.out.write(JSON.stringify(data) + '\n');
    return 0;
  }

  const { renderReport } = await import('./report.js');
  const file = resolve(opts.out ?? defaultReportPath());
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, renderReport(data), { mode: 0o600 });

  const { renderSummary } = await import('./term.js');
  const color = Boolean(io.out.isTTY) && !process.env.NO_COLOR;
  io.out.write(renderSummary(data, { color, width: io.out.columns }) + '\n');
  const opened = !opts['no-open'] && openInBrowser(file);
  io.out.write(`\n  Report: ${file}${opened ? '  (opening in your browser)' : ''}\n\n`);
  return 0;
}
