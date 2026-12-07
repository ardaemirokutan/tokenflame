// Terminal summary of a ReportData object. Reads only what docs/DATA-MODEL.md section 6 defines.

export function fmtMoney(n) {
  const v = Number(n) || 0;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
  return String(Math.round(v));
}

export function fmtPct(share) {
  const p = (Number(share) || 0) * 100;
  return (p > 0 && p < 1 ? '<1' : String(Math.round(p))) + '%';
}

/** Transcript text (model names, paths in notes) must not be able to drive the terminal. */
export function cleanText(s) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

// Local calendar dates, the same days the report groups by.
function period(meta) {
  const day = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const span =
    meta.since != null && meta.until != null ? `${day(meta.since)} to ${day(meta.until)}`
    : meta.since != null ? `since ${day(meta.since)}`
    : meta.until != null ? `until ${day(meta.until)}`
    : 'all history';
  return meta.demo ? (span === 'all history' ? 'demo data' : `demo data, ${span}`) : span;
}

/**
 * @param {object} data ReportData
 * @param {{color?: boolean, width?: number, top?: number}} [opts]
 * @returns {string}
 */
export function renderSummary(data, { color = false, width = 80, top = 6 } = {}) {
  const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  const bold = paint('1'), dim = paint('2'), flame = paint('38;5;208'), warm = paint('38;5;214');
  const t = data.totals;
  const tokens = t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite + t.tokens.output;
  const lines = [];

  lines.push('');
  lines.push(`  ${flame(bold('tokenflame'))}  ${dim(`${period(data.meta)} · ${cleanText(data.meta.sources.join(' + ')) || 'no sources'}`)}`);
  lines.push('');
  lines.push(
    `  ${bold(fmtMoney(t.cost))} ${dim('API-equivalent')}   ${bold(fmtTokens(tokens))} ${dim('tokens')}   ` +
      `${bold(t.requests.toLocaleString('en-US'))} ${dim('requests')}   ${bold(t.sessions)} ${dim('sessions')}`
  );
  const carry = t.cost ? t.costByKind.carry / t.cost : 0;
  lines.push(
    `  ${warm(fmtPct(carry))} of spend was context carried over from earlier requests ${dim('(estimate)')} · cache hit rate ${fmtPct(t.cacheHitRate)}` +
      (t.avoidableCost > 0 ? ` · about ${warm(fmtPct(t.avoidableShare))} looks avoidable ${dim('(estimate)')}` : '')
  );

  const cats = Object.entries(t.costByCat ?? {})
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, top);
  if (cats.length) {
    lines.push('');
    lines.push(`  ${bold('Where it went')}`);
    const barW = Math.max(10, Math.min(28, (width || 80) - 54));
    for (const [id, cost] of cats) {
      const share = t.cost ? cost / t.cost : 0;
      const fill = Math.max(1, Math.round(share * barW));
      const bar = flame('█'.repeat(fill)) + dim('░'.repeat(barW - fill));
      const label = cleanText(data.cats?.[id]?.label ?? id);
      lines.push(`  ${bar} ${fmtPct(share).padStart(4)}  ${fmtMoney(cost).padStart(10)}  ${label}`);
    }
  }

  const fixes = (data.insights ?? []).filter((i) => i.savings > 0).slice(0, 3);
  if (fixes.length) {
    lines.push('');
    lines.push(`  ${bold('What to fix')} ${dim('(estimated savings)')}`);
    fixes.forEach((ins, i) => {
      lines.push(`  ${i + 1}. ${warm(fmtMoney(ins.savings).padStart(8))}  ${cleanText(ins.title)}`);
      lines.push(`     ${dim(cleanText(ins.fix))}`);
    });
  }

  if (data.warnings?.length) {
    lines.push('');
    lines.push(dim(`  ${data.warnings.length} note${data.warnings.length > 1 ? 's' : ''}, first: ${cleanText(data.warnings[0])}`));
  }
  return lines.join('\n');
}
