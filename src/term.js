// Terminal summary of a ReportData object. Reads only what docs/DATA-MODEL.md section 6 defines.
import { translator } from './i18n/index.js';

const locale = (lang) => (lang === 'tr' ? 'tr-TR' : 'en-US');

export function fmtMoney(n, lang = 'en') {
  const v = Number(n) || 0;
  return '$' + v.toLocaleString(locale(lang), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtTokens(n, lang = 'en') {
  const v = Number(n) || 0;
  const dec = (s) => (lang === 'tr' ? s.replace('.', ',') : s);
  if (v >= 1e9) return dec((v / 1e9).toFixed(2)) + 'B';
  if (v >= 1e6) return dec((v / 1e6).toFixed(1)) + 'M';
  if (v >= 1e3) return dec((v / 1e3).toFixed(1)) + 'k';
  return String(Math.round(v));
}

export function fmtPct(share, lang = 'en') {
  const p = (Number(share) || 0) * 100;
  return translator(lang)('pct', { v: p > 0 && p < 1 ? '<1' : String(Math.round(p)) });
}

/** Transcript text (model names, paths in notes) must not be able to drive the terminal. */
export function cleanText(s) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

// Local calendar dates, the same days the report groups by.
function period(meta, t, lang) {
  const day = (ms) => {
    const d = new Date(ms);
    const [y, m, dd] = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')];
    return lang === 'tr' ? `${dd}.${m}.${y}` : `${y}-${m}-${dd}`;
  };
  const span =
    meta.since != null && meta.until != null ? t('term.range', { from: day(meta.since), to: day(meta.until) })
    : meta.since != null ? t('term.since', { from: day(meta.since) })
    : meta.until != null ? t('term.until', { to: day(meta.until) })
    : null;
  return meta.demo ? (span ? t('term.demoSpan', { span }) : t('term.demo')) : span ?? t('term.all');
}

/**
 * @param {object} data ReportData
 * @param {{color?: boolean, width?: number, top?: number}} [opts]
 * @returns {string}
 */
export function renderSummary(data, { color = false, width = 80, top = 6 } = {}) {
  const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  const bold = paint('1'), dim = paint('2'), flame = paint('38;5;208'), warm = paint('38;5;214');
  const lang = data.meta?.lang === 'tr' ? 'tr' : 'en';
  const tr = translator(lang);
  const money = (n) => fmtMoney(n, lang), pctOf = (n) => fmtPct(n, lang);
  const t = data.totals;
  const tokens = t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite + t.tokens.output;
  const lines = [];

  lines.push('');
  lines.push(`  ${flame(bold('tokenflame'))}  ${dim(`${period(data.meta, tr, lang)} · ${cleanText(data.meta.sources.join(' + ')) || tr('term.noSources')}`)}`);
  lines.push('');
  lines.push(
    `  ${bold(money(t.cost))} ${dim(tr('term.apiEq'))}   ${bold(fmtTokens(tokens, lang))} ${dim(tr('term.tokens'))}   ` +
      `${bold(t.requests.toLocaleString(locale(lang)))} ${dim(tr('term.requests'))}   ${bold(t.sessions)} ${dim(tr('term.sessions'))}`
  );
  const carry = t.cost ? t.costByKind.carry / t.cost : 0;
  const est = dim(tr('term.est'));
  lines.push(
    '  ' + tr('term.carry', { pct: warm(pctOf(carry)), est, hit: pctOf(t.cacheHitRate) }) +
      (t.avoidableCost > 0 ? tr('term.avoid', { pct: warm(pctOf(t.avoidableShare)), est }) : '')
  );

  const cats = Object.entries(t.costByCat ?? {})
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, top);
  if (cats.length) {
    lines.push('');
    lines.push(`  ${bold(tr('term.where'))}`);
    const barW = Math.max(10, Math.min(28, (width || 80) - 54));
    for (const [id, cost] of cats) {
      const share = t.cost ? cost / t.cost : 0;
      const fill = Math.max(1, Math.round(share * barW));
      const bar = flame('█'.repeat(fill)) + dim('░'.repeat(barW - fill));
      const label = cleanText(data.cats?.[id]?.label ?? id);
      lines.push(`  ${bar} ${pctOf(share).padStart(4)}  ${money(cost).padStart(10)}  ${label}`);
    }
  }

  const fixes = (data.insights ?? []).filter((i) => i.savings > 0).slice(0, 3);
  if (fixes.length) {
    lines.push('');
    lines.push(`  ${bold(tr('term.fix'))} ${dim(tr('term.fixEst'))}`);
    fixes.forEach((ins, i) => {
      lines.push(`  ${i + 1}. ${warm(money(ins.savings).padStart(8))}  ${cleanText(ins.title)}`);
      lines.push(`     ${dim(cleanText(ins.fix))}`);
    });
  }

  if (data.warnings?.length) {
    lines.push('');
    lines.push(dim('  ' + tr('term.notes', { n: data.warnings.length, text: cleanText(data.warnings[0]) })));
  }
  return lines.join('\n');
}
