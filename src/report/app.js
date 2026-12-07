// tokenflame report page. Reads ReportData (docs/DATA-MODEL.md section 6) from #tf-data.
// Every string in the data is untrusted (paths, commands, prompt snippets): text reaches the page
// only through textContent, append() of strings, and canvas fillText. Never as markup.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const D = JSON.parse($('tf-data').textContent) || {};
  const totals = D.totals || {};
  const meta = D.meta || {};
  const cats = D.cats || {};
  // Page strings for every language (src/i18n), embedded next to the data.
  let I18N = {};
  try { I18N = JSON.parse($('tf-i18n').textContent) || {}; } catch { /* a page without strings shows the keys' English fallbacks */ }
  let lang = I18N[meta.lang] ? meta.lang : 'en';
  const fillIn = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s);
  const tpl = (key, l = lang) => (I18N[l] || {})[key] || (I18N.en || {})[key] || '';
  const L = (key, vars) => fillIn((vars && vars.n === 1 && (I18N[lang] || {})[key + '#1']) || tpl(key) || key, vars);
  let KINDS = [];
  const SOURCES = { claude: 'Claude Code', codex: 'Codex CLI', agy: 'Antigravity CLI', gemini: 'Gemini CLI' };
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  // ---- small helpers -------------------------------------------------------------------------
  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const k in props) {
      if (k === 'class') e.className = props[k];
      else if (k === 'text') e.textContent = props[k];
      else if (k.startsWith('on')) e[k] = props[k];
      else e.setAttribute(k, props[k]);
    }
    for (const kid of kids) if (kid != null && kid !== false) e.append(kid);
    return e;
  }
  const svg = (tag, attrs) => {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  };
  const num = (v) => (Number.isFinite(+v) ? +v : 0);
  const str = (v) => (v == null ? '' : String(v));
  const share = (a, b) => (b > 0 ? num(a) / b : 0);
  let nf0, nf2, dShort, dLong, dTime, dWeek;
  /** Number and date formats of the chosen language. */
  function setLocale() {
    const loc = lang === 'tr' ? 'tr-TR' : 'en-US';
    nf0 = new Intl.NumberFormat(loc, { maximumFractionDigits: 0 });
    nf2 = new Intl.NumberFormat(loc, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fmt = (opts) => new Intl.DateTimeFormat(lang === 'tr' ? 'tr' : 'en', opts);
    dShort = fmt({ month: 'short', day: 'numeric' });
    dLong = fmt({ month: 'short', day: 'numeric', year: 'numeric' });
    dTime = fmt({ month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    dWeek = fmt({ weekday: 'short' });
    KINDS = ['fresh', 'carry', 'rebuild', 'output'].map((id) => [id, L('r.kind.' + id), L('r.kind.' + id + '.what')]);
  }
  const dec = (s) => (lang === 'tr' ? s.replace('.', ',') : s);
  const usd = (v) => {
    v = num(v);
    if (v > 0 && v < 0.005) return '<$' + nf2.format(0.01);
    return '$' + (v >= 1000 ? nf0 : nf2).format(v);
  };
  const tok = (v) => {
    v = num(v);
    if (v >= 1e9) return dec((v / 1e9).toFixed(2)) + 'B';
    if (v >= 1e6) return dec((v / 1e6).toFixed(1)) + 'M';
    if (v >= 1e4) return Math.round(v / 1e3) + 'k';
    if (v >= 1e3) return dec((v / 1e3).toFixed(1)) + 'k';
    return String(Math.round(v));
  };
  const pct = (f) => {
    f = num(f) * 100;
    if (!f) return L('pct', { v: 0 });
    if (f > 0 && f < 0.05) return '<' + L('pct', { v: dec('0.1') });
    return L('pct', { v: dec(f < 10 ? f.toFixed(1) : f.toFixed(0)) });
  };
  const date = (f, ts) => (Number.isFinite(ts) && ts > 0 ? f.format(new Date(ts)) : '');
  const kindsLine = (k) => {
    const sum = KINDS.reduce((s, [id]) => s + num(k?.[id]), 0);
    return KINDS.filter(([id]) => num(k?.[id]) > 0).map(([id, label]) => L('r.kindItem', { label: label.toLocaleLowerCase(lang), pct: pct(share(k[id], sum)) })).join(', ');
  };
  const kbar = (k, cls = '') => {
    const bar = el('div', { class: 'kbar ' + cls, role: 'img', 'aria-label': L('r.costByKind', { line: kindsLine(k) }) });
    for (const [id] of KINDS) {
      if (!(num(k?.[id]) > 0)) continue;
      const seg = el('i', { class: 'k-' + id });
      seg.style.flex = num(k[id]) + ' 1 0px';
      bar.append(seg);
    }
    return bar;
  };
  const dl = (rows, cls = '') => el('dl', { class: cls }, ...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
  const est = () => el('span', { class: 'est', text: L('r.estimate') });
  const catName = (c) => (tpl('cat.' + c) ? L('cat.' + c) : str(cats[c]?.label || c));
  const cap = (s) => s.charAt(0).toLocaleUpperCase(lang) + s.slice(1);

  // Tree node names are written by src/trees.js in English and insight focus paths point at them,
  // so the data keeps them; the page shows the structural ones (categories, 'Total', '(3 more)',
  // 'main', ...) in the chosen language. Names that came from transcripts are never touched.
  const patterns = new Map();
  function relabel(s, keys) {
    if (lang === 'en') return s;
    for (const key of keys) {
      if (!patterns.has(key)) {
        const parts = tpl(key, 'en').split(/\{(\w+)\}/);
        const rx = new RegExp('^' + parts.map((p, i) => (i % 2 ? '(.+)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('') + '$');
        patterns.set(key, [parts, rx]);
      }
      const [parts, rx] = patterns.get(key);
      const m = rx.exec(s);
      if (!m) continue;
      const vars = {};
      parts.forEach((p, i) => { if (i % 2) vars[p] = m[(i + 1) / 2]; });
      return L(key, vars);
    }
    return s;
  }
  function nodeName(t, r) {
    const d = r.d, n = str(d.n), c = str(d.c);
    if (lang === 'en') return n;
    if (!r.depth) return relabel(n, ['node.total']);
    if (c !== 'root' && tpl('cat.' + c, 'en') === n) return L('cat.' + c);
    const keys = ['node.more', 'node.other'];
    if (t.id === 'session' && r.depth === 1) keys.push('node.noProject');
    if (t.id === 'session' && r.depth === 3) keys.push('node.main', 'node.agent');
    if (t.id === 'model' && r.depth === 1) keys.push('node.unknownModel');
    if (t.id === 'model' && r.depth === 2) keys.push('node.main', 'node.subagent');
    return relabel(n, keys);
  }
  const nodeDetail = (r) => relabel(str(r.d.d), ['node.smallerEntries', 'node.smallerSessions', 'node.session']);

  // ---- colours (read from the CSS tokens, so the canvas follows the theme) --------------------
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const rgb = (hex) => (/^#[0-9a-f]{6}$/i.test(hex) ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) : [128, 128, 128]);
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const css = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
  const lum = (c) => {
    const [r, g, b] = c.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  let pal;
  function loadPalette() {
    pal = { base: {}, paint: new Map(), well: rgb(cssVar('--well')), dark: rgb(cssVar('--box-ink-dark')), light: rgb(cssVar('--box-ink-light')), dim: rgb(cssVar('--text-dim')) };
  }
  function catBase(c) {
    if (!pal.base[c]) {
      const v = /^[a-z0-9-]+$/i.test(c) ? cssVar('--cat-' + c) : '';
      pal.base[c] = rgb(v || cssVar('--cat-other'));
    }
    return pal.base[c];
  }
  /** Fill and label ink for a box. state: 0 normal, 1 filtered out, 2 ancestor of the zoomed box. */
  function paint(c, level, state, odd) {
    const key = c + '|' + level + '|' + state + '|' + odd;
    let p = pal.paint.get(key);
    if (!p) {
      // Deeper levels step toward the background; every other sibling steps a little more,
      // so neighbours of one category stay distinguishable.
      let fill = mix(catBase(c), pal.well, Math.min(level, 4) * 0.1 + (odd ? 0.07 : 0));
      if (state) fill = mix(fill, pal.well, state === 1 ? 0.76 : 0.45);
      const l = lum(fill);
      // Whichever ink contrasts more with the fill; one of the two always clears 4.5:1.
      const ink = state === 1 ? pal.dim : (l + 0.05) / (lum(pal.dark) + 0.05) >= (lum(pal.light) + 0.05) / (l + 0.05) ? pal.dark : pal.light;
      p = { fill: css(fill), ink: css(ink) };
      pal.paint.set(key, p);
    }
    return p;
  }

  // ---- header --------------------------------------------------------------------------------
  const firstTs = meta.since ?? totals.firstTs, lastTs = meta.until ?? totals.lastTs;
  const totalTokens = ['input', 'cacheRead', 'cacheWrite', 'output'].reduce((s, k) => s + num(totals.tokens?.[k]), 0);
  const carryShare = share(totals.costByKind?.carry, num(totals.cost));
  const hasData = num(totals.requests) > 0;
  let periodText = '';

  function renderHeader() {
    periodText = !date(dLong, lastTs) ? '' : date(dLong, firstTs) === date(dLong, lastTs) || !date(dLong, firstTs) ? date(dLong, lastTs) : L('r.range', { from: date(dShort, firstTs), to: date(dLong, lastTs) });
    $('period').textContent = periodText;
    $('sources').textContent = (meta.sources || []).map((s) => SOURCES[s] || str(s)).join(', ');
    $('badges').replaceChildren(
      meta.demo ? el('span', { class: 'badge', text: L('r.demo'), title: L('r.demoTitle') }) : '',
      meta.redacted ? el('span', { class: 'badge', text: L('r.redacted'), title: L('r.redactedTitle') }) : '');
    $('f-cost').textContent = usd(totals.cost);
    $('f-tokens').textContent = tok(totalTokens);
    $('f-carry').textContent = pct(carryShare);
    $('f-avoid').textContent = pct(totals.avoidableShare);
    if (hasData) {
      $('kinds-bar').replaceWith(Object.assign(kbar(totals.costByKind, 'kbar-wide'), { id: 'kinds-bar' }));
      const sum = KINDS.reduce((s, [id]) => s + num(totals.costByKind?.[id]), 0);
      $('kinds-legend').replaceChildren();
      $('days-legend').replaceChildren();
      for (const [id, label, what] of KINDS) {
        $('kinds-legend').append(el('li', {}, el('span', { class: 'sw k-' + id }), el('span', {}, el('b', { text: `${label} ${pct(share(totals.costByKind?.[id], sum))}` }), el('span', { class: 'what', text: ' ' + what }))));
        $('days-legend').append(el('li', {}, el('span', { class: 'sw k-' + id }), label));
      }
    } else {
      $('kinds-bar').hidden = true;
    }
    // The CLI writes the note in the report's language; other languages use their own copy.
    $('price-note').textContent = lang === meta.lang || !tpl('cli.priceNote') ? str(meta.priceNote) : L('cli.priceNote');
    if (D.warnings?.length) {
      const w = $('warnings');
      w.hidden = false;
      w.querySelector('summary').textContent = L('r.warnings', { n: D.warnings.length });
      w.querySelector('ul').replaceChildren(...D.warnings.map((t) => el('li', { text: str(t) })));
    }
    const gen = meta.generatedAt ? date(dTime, Date.parse(meta.generatedAt)) : '';
    $('foot-gen').textContent = L(gen ? 'r.generatedOn' : 'r.generated', { tool: str(meta.tool) || 'tokenflame', version: str(meta.version), date: gen });
  }

  // ---- tooltip (shared by the graph and the small charts) --------------------------------------
  const tip = $('tip');
  function showTip(kids, x, y) {
    tip.replaceChildren(...kids);
    tip.hidden = false;
    moveTip(x, y);
  }
  function moveTip(x, y) {
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let left = x + 14, top = y + 18;
    if (left + w > innerWidth - 8) left = Math.max(8, x - w - 14);
    if (top + h > innerHeight - 8) top = Math.max(8, y - h - 12);
    tip.style.transform = `translate(${Math.round(left)}px,${Math.round(top)}px)`;
  }
  const hideTip = () => { tip.hidden = true; };
  /** Hover and keyboard focus both open the tooltip of a small chart mark. */
  function tipOn(target, build) {
    target.addEventListener('pointerenter', (e) => showTip(build(), e.clientX, e.clientY));
    target.addEventListener('pointermove', (e) => moveTip(e.clientX, e.clientY));
    target.addEventListener('pointerleave', hideTip);
    target.addEventListener('focus', () => { const r = target.getBoundingClientRect(); showTip(build(), r.left + r.width / 2, r.top + r.height / 2); });
    target.addEventListener('blur', hideTip);
  }

  // ---- trees: flatten once, lay out as fractions of the root for both width modes --------------
  const trees = (Array.isArray(D.trees) ? D.trees : []).filter((t) => t && t.root && typeof t.root === 'object').map((t) => {
    const nodes = [];
    let maxDepth = 0;
    (function walk(d, p, depth, v0, v1, t0, t1, level, odd) {
      const r = { d, p, depth, v0, v1, t0, t1, level, odd, end: 0 };
      const i = nodes.push(r) - 1;
      maxDepth = Math.max(maxDepth, depth);
      const ch = (Array.isArray(d.ch) ? d.ch : []).filter((c) => c && typeof c === 'object');
      const pos = (c, key) => Math.max(0, num(c[key]));
      // A parent should equal the sum of its children; if the data disagrees, children still fit.
      const dv = Math.max(pos(d, 'v'), ch.reduce((s, c) => s + pos(c, 'v'), 0));
      const dt = Math.max(pos(d, 't'), ch.reduce((s, c) => s + pos(c, 't'), 0));
      let cv = v0, ct = t0, n = 0;
      for (const c of ch) {
        const wv = dv ? ((v1 - v0) * pos(c, 'v')) / dv : 0, wt = dt ? ((t1 - t0) * pos(c, 't')) / dt : 0;
        walk(c, i, depth + 1, cv, cv + wv, ct, ct + wt, str(c.c) === str(d.c) ? level + 1 : 0, n++ % 2);
        cv += wv;
        ct += wt;
      }
      r.end = nodes.length;
    })(t.root, -1, 0, 0, 1, 0, 1, 0, 0);
    return { id: str(t.id), label: str(t.label || t.id), nodes, maxDepth, zoom: 0, sel: 0, match: null, fixes: new Map() };
  });
  /** Follow node names down from the root; stops at the deepest name that exists. */
  function resolve(t, path) {
    let i = 0;
    for (const name of Array.isArray(path) ? path : []) {
      let c = i + 1, found = -1;
      while (c < t.nodes[i].end) {
        if (str(t.nodes[c].d.n) === str(name)) { found = c; break; }
        c = t.nodes[c].end;
      }
      if (found < 0) break;
      i = found;
    }
    return i;
  }
  // The CLI embeds the findings in every language; other producers give one list in meta.lang.
  let insights = [];
  function loadInsights() {
    const list = D.insightsByLang?.[lang] ?? D.insights;
    insights = (Array.isArray(list) ? list : []).filter((x) => x && typeof x === 'object');
    for (const t of trees) t.fixes = new Map();
    for (const ins of insights) {
      const t = trees.find((x) => x.id === ins.focus?.tree);
      const i = t ? resolve(t, ins.focus.path) : 0;
      if (i > 0) t.fixes.set(i, [...(t.fixes.get(i) || []), ins]);
    }
  }

  // ---- flame graph ---------------------------------------------------------------------------
  const S = { ti: 0, mode: 'v', q: '', hl: '', hover: -1 };
  const canvas = $('chart'), ctx = canvas.getContext('2d'), hoverBox = $('hover-box'), selBox = $('sel-box');
  const ROOT_H = 30, LINE_H = 16;
  let view = { a: 0, b: 1 }, anim = 0, cw = 0, chh = 0, rowH = 0, dpr = 1, fontName = '', fontVal = '';
  const T = () => trees[S.ti];
  const lo = (r) => (S.mode === 'v' ? r.v0 : r.t0);
  const hi = (r) => (S.mode === 'v' ? r.v1 : r.t1);
  const val = (r) => num(S.mode === 'v' ? r.d.v : r.d.t);
  const yOf = (depth) => (depth ? ROOT_H + (depth - 1) * rowH : 0);
  const hOf = (depth) => (depth ? rowH : ROOT_H);
  const inSub = (t, i, root) => i >= root && i < t.nodes[root].end;
  const pathOf = (t, i) => { const out = []; for (; i >= 0; i = t.nodes[i].p) out.unshift(i); return out; };

  function resize() {
    const t = T();
    if (!t) return;
    dpr = window.devicePixelRatio || 1;
    cw = canvas.clientWidth;
    const target = innerWidth < 720 ? 330 : 400;
    rowH = t.maxDepth ? Math.round(Math.min(92, Math.max(26, (target - ROOT_H) / t.maxDepth))) : 0;
    chh = ROOT_H + t.maxDepth * rowH;
    canvas.style.height = chh + 'px';
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(chh * dpr);
    const family = cssVar('--font-figure');
    fontName = `600 12.5px ${family}`;
    fontVal = `400 11.5px ${family}`;
    draw();
  }

  const widths = new Map();
  function textW(s, fid) {
    const key = fid + s;
    let w = widths.get(key);
    if (w === undefined) {
      if (widths.size > 30000) widths.clear();
      w = ctx.measureText(s).width;
      widths.set(key, w);
    }
    return w;
  }
  const isPath = (s) => s.includes('/') && !s.includes(' ');
  /** Shorten a label to fit, or return '' when what is left would say nothing. A path loses whole
   *  leading folders first, so the file name stays readable. Whatever is cut after that is cut at
   *  the end and keeps at least five characters: never a tail like "…a.ts". */
  function fit(s, maxW, fid) {
    if (textW(s, fid) <= maxW) return s;
    if (isPath(s)) {
      for (let i = s.indexOf('/'); i >= 0 && i < s.length - 1; i = s.indexOf('/', i + 1)) {
        if (textW('…' + s.slice(i), fid) <= maxW) return '…' + s.slice(i);
      }
      s = s.slice(s.lastIndexOf('/') + 1);
      if (textW(s, fid) <= maxW) return s;
    }
    const cut = (n) => s.slice(0, n).trimEnd() + '…';
    let a = 0, b = s.length - 1;
    while (a < b) {
      const mid = (a + b + 1) >> 1;
      if (textW(cut(mid), fid) <= maxW) a = mid; else b = mid - 1;
    }
    return cut(a).length > 5 ? cut(a) : '';
  }

  /** A box name broken at spaces onto at most `max` lines; the last line is shortened if needed. */
  function nameLines(s, maxW, max) {
    const words = isPath(s) ? [s] : s.split(' ');
    const lines = [];
    let i = 0;
    while (i < words.length && lines.length < max - 1) {
      let n = i;
      while (n < words.length && textW(words.slice(i, n + 1).join(' '), 'n') <= maxW) n++;
      if (n === i) break;
      lines.push(words.slice(i, n).join(' '));
      i = n;
    }
    if (i < words.length) {
      const rest = fit(words.slice(i).join(' '), maxW, 'n');
      // Nothing readable left for the last line: one shortened line, never a first half that looks whole.
      if (!rest) { const one = lines.length ? fit(s, maxW, 'n') : ''; return one ? [one] : []; }
      lines.push(rest);
    }
    return lines;
  }

  function draw() {
    const t = T();
    if (!t || !cw) return;
    const N = t.nodes, span = view.b - view.a || 1, zoomDepth = N[t.zoom].depth;
    const rootVal = val(N[0]), filtering = S.q || S.hl, hot = cssVar('--hot');
    const snap = (x) => Math.round(x * dpr) / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, chh);
    ctx.textBaseline = 'middle';
    for (let i = 0; i < N.length;) {
      const r = N[i];
      let x0 = ((lo(r) - view.a) / span) * cw, x1 = ((hi(r) - view.a) / span) * cw;
      // Off screen or thinner than a hairline: skip the whole subtree, it cannot be wider.
      if (x1 <= 0 || x0 >= cw || x1 - x0 < 0.4) { i = r.end; continue; }
      const state = filtering && !t.match[i] ? 1 : r.depth < zoomDepth ? 2 : 0;
      i++;
      x0 = snap(Math.max(0, x0));
      x1 = snap(Math.min(cw, x1));
      const w = Math.max(1 / dpr, x1 - x0 - (x1 - x0 > 3 ? 1 : 0));
      const y = yOf(r.depth), h = hOf(r.depth) - 1;
      const p = paint(str(r.d.c), r.level, state, r.odd);
      ctx.fillStyle = p.fill;
      ctx.fillRect(x0, y, w, h);
      if (S.q && !state && w >= 6) { ctx.strokeStyle = hot; ctx.lineWidth = 2; ctx.strokeRect(x0 + 1, y + 1, w - 2, h - 2); }
      if (w < 44) continue;
      const two = h >= 40 && w >= 72;
      ctx.fillStyle = p.ink;
      ctx.font = fontName;
      const lines = nameLines(nodeName(t, r), w - 14, Math.max(1, Math.min(3, Math.floor((h - 6) / LINE_H) - (two ? 1 : 0))));
      let ty = y + h / 2 + 0.5 - ((lines.length + (two ? 1 : 0) - 1) * LINE_H) / 2;
      for (const line of lines) { ctx.fillText(line, x0 + 7, ty); ty += LINE_H; }
      if (two) {
        ctx.font = fontVal;
        const v = val(r), amount = S.mode === 'v' ? usd(v) : L('r.sizeTokens', { tok: tok(v) });
        // A number is shown whole or not at all: a cut-off figure reads as a different figure.
        const line = [`${amount}   ${pct(share(v, rootVal))}`, amount].find((s) => textW(s, 'v') <= w - 14);
        if (line) ctx.fillText(line, x0 + 7, ty + 1);
      }
    }
    placeBox(selBox, t.sel);
    placeBox(hoverBox, S.hover);
  }

  function placeBox(box, i) {
    const r = i >= 0 ? T().nodes[i] : null;
    const span = view.b - view.a || 1;
    const x0 = r ? ((lo(r) - view.a) / span) * cw : 0, x1 = r ? ((hi(r) - view.a) / span) * cw : 0;
    box.hidden = !r || x1 <= 0 || x0 >= cw || hi(r) <= lo(r) || (box === selBox && i === 0);
    if (box.hidden) return;
    const left = Math.max(0, x0), w = Math.max(3, Math.min(cw, x1) - left);
    box.style.transform = `translate(${canvas.offsetLeft + Math.min(left, cw - w)}px,${canvas.offsetTop + yOf(r.depth)}px)`;
    box.style.width = w + 'px';
    box.style.height = hOf(r.depth) - 1 + 'px';
  }

  function hit(x, y) {
    const t = T(), N = t.nodes;
    const depth = y < ROOT_H ? 0 : 1 + Math.floor((y - ROOT_H) / (rowH || 1));
    if (x < 0 || x >= cw || y < 0 || depth > t.maxDepth) return -1;
    const f = view.a + (x / cw) * (view.b - view.a);
    let i = 0;
    while (N[i].depth < depth) {
      let c = i + 1, found = -1;
      while (c < N[i].end) {
        if (f >= lo(N[c]) && f < hi(N[c])) { found = c; break; }
        c = N[c].end;
      }
      if (found < 0) return -1;
      i = found;
    }
    return i;
  }

  function setView(a, b, animate) {
    cancelAnimationFrame(anim);
    if (!animate || reduceMotion.matches) { view = { a, b }; draw(); return; }
    const from = view, start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 220), e = 1 - (1 - k) ** 3;
      view = { a: from.a + (a - from.a) * e, b: from.b + (b - from.b) * e };
      draw();
      if (k < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }

  function zoomTo(i, animate = true) {
    const t = T(), r = t.nodes[i];
    if (!r || hi(r) <= lo(r)) return;
    t.zoom = i;
    if (!inSub(t, t.sel, i) && !inSub(t, i, t.sel)) t.sel = i;
    renderCrumbs();
    renderTop();
    renderPanel();
    setView(lo(r), hi(r), animate);
  }

  function select(i) {
    const t = T(), d = t.nodes[i].d;
    t.sel = i;
    renderPanel();
    placeBox(selBox, i);
    $('live').textContent = L('r.live', { name: nodeName(t, t.nodes[i]), usd: usd(d.v), pct: pct(share(d.v, num(t.nodes[0].d.v))) });
  }

  function refilter() {
    const t = T(), N = t.nodes;
    t.match = new Uint8Array(N.length);
    let count = 0, sum = 0;
    for (let i = 0; i < N.length; i++) {
      const d = N[i].d;
      if ((!S.q || nodeName(t, N[i]).toLocaleLowerCase(lang).includes(S.q)) && (!S.hl || str(d.c) === S.hl)) { t.match[i] = 1; count++; }
    }
    // Combined share counts a matching box once, not again for the matching boxes inside it.
    for (let i = 0; i < N.length;) {
      if (t.match[i]) { sum += val(N[i]); i = N[i].end; } else i++;
    }
    const unit = L(S.mode === 'v' ? 'r.unitCost' : 'r.unitTokens');
    $('search-info').textContent = !(S.q || S.hl) ? '' : count ? L('r.matches', { n: count === 1 ? 1 : nf0.format(count), pct: pct(share(sum, val(N[0]))), unit }) : L('r.noMatch');
    draw();
  }

  function nodeTip(i) {
    const t = T(), r = t.nodes[i], d = r.d;
    const rows = [[L('r.cost'), usd(d.v)], [L('r.shareTotal'), pct(share(d.v, num(t.nodes[0].d.v)))]];
    if (r.p >= 0) rows.push([L('r.shareParent'), pct(share(d.v, num(t.nodes[r.p].d.v)))]);
    rows.push([L('r.sizeInContext'), L('r.sizeTokens', { tok: tok(d.t) })]);
    if (num(d.x) > 0) rows.push([L('r.occurrences'), nf0.format(num(d.x))]);
    return [el('h4', { text: nodeName(t, r) }), dl(rows), kbar(d.k), el('p', { class: 'kline', text: kindsLine(d.k) })];
  }

  function renderCrumbs() {
    const t = T(), path = pathOf(t, t.zoom), kids = [];
    path.forEach((i, n) => {
      if (n) kids.push(el('span', { 'aria-hidden': 'true', text: '›' }));
      const last = n === path.length - 1;
      kids.push(el('button', { type: 'button', text: nodeName(t, t.nodes[i]), title: nodeName(t, t.nodes[i]), ...(last && { 'aria-current': 'true' }), onclick: () => zoomTo(i) }));
    });
    $('crumbs').replaceChildren(...kids);
  }

  function renderPanel() {
    const t = T(), r = t.nodes[t.sel], d = r.d, rootV = num(t.nodes[0].d.v);
    const trail = pathOf(t, t.sel).slice(1, -1).map((i) => nodeName(t, t.nodes[i]));
    const catLabel = cats[d.c] ? catName(str(d.c)) : '';
    const rows = [[L('r.cost'), usd(d.v)], [L('r.shareTotal'), pct(share(d.v, rootV))]];
    if (r.p >= 0) rows.push([L('r.shareParent'), pct(share(d.v, num(t.nodes[r.p].d.v)))]);
    rows.push([L('r.sizeInContext'), L('r.sizeTokens', { tok: tok(d.t) })]);
    if (num(d.x) > 0) rows.push([L('r.occurrences'), nf0.format(num(d.x))]);
    if (catLabel && catLabel !== nodeName(t, r)) rows.push([L('r.category'), catLabel]);
    const stats = dl(rows, 'stats');
    stats.children[0].className = 'stat-main-label';
    stats.children[1].className = 'stat-main';
    const sum = KINDS.reduce((s, [id]) => s + num(d.k?.[id]), 0);
    const krows = el('div', { class: 'krows' });
    for (const [id, label] of KINDS) {
      krows.append(el('i', { class: 'sw k-' + id }), el('span', { text: label }), el('b', { text: usd(d.k?.[id]) }), el('em', { text: pct(share(d.k?.[id], sum)) }));
    }
    const kids = [
      el('h3', { class: 'panel-name', text: nodeName(t, r) }),
      trail.length ? el('p', { class: 'panel-path', text: trail.join(' › ') }) : null,
      stats, kbar(d.k), krows,
      d.d ? el('p', { class: 'panel-detail', text: nodeDetail(r) }) : null,
    ];
    for (const ins of t.fixes.get(t.sel) || []) {
      kids.push(el('div', { class: 'panel-fix' },
        el('h4', { text: L('r.relatedFix') }),
        el('strong', { text: str(ins.title) }),
        el('p', { text: str(ins.fix) }),
        num(ins.savings) > 0 ? el('p', { class: 'saves' }, L('r.wouldSave', { usd: usd(ins.savings), pct: pct(ins.savingsShare) }) + ' ', est()) : null));
    }
    $('panel').replaceChildren(...kids.filter(Boolean));
  }

  function renderLegend() {
    const t = T(), N = t.nodes, sums = {};
    for (let i = 0; i < N.length; i++) if (N[i].end === i + 1) sums[str(N[i].d.c)] = (sums[str(N[i].d.c)] || 0) + num(N[i].d.v);
    const rootV = num(N[0].d.v);
    const ids = [...Object.keys(cats), ...Object.keys(sums)].filter((c, n, all) => c !== 'root' && sums[c] > 0 && all.indexOf(c) === n);
    if (!ids.includes(S.hl)) S.hl = '';
    $('legend-wrap').hidden = !ids.length;
    $('legend').replaceChildren(...ids.map((c) => {
      const sw = el('span', { class: 'sw' });
      sw.style.background = css(catBase(c));
      return el('button', {
        type: 'button', class: 'lg', 'aria-pressed': String(S.hl === c), title: L('r.highlight'),
        onclick: () => { S.hl = S.hl === c ? '' : c; renderLegend(); refilter(); },
      }, sw, catName(c), el('small', { text: pct(share(sums[c], rootV)) }));
    }));
  }

  function renderTop() {
    const t = T(), N = t.nodes, rootV = num(N[0].d.v), leaves = [];
    for (let i = t.zoom; i < N[t.zoom].end; i++) if (N[i].end === i + 1) leaves.push(i);
    leaves.sort((a, b) => num(N[b].d.v) - num(N[a].d.v));
    $('top-table').tBodies[0].replaceChildren(...leaves.slice(0, 30).map((i, n) => el('tr', {},
      el('td', { class: 'num dim', text: String(n + 1) }),
      el('td', { class: 'item' }, nodeName(t, N[i]), el('small', { text: pathOf(t, i).slice(1, -1).map((j) => nodeName(t, N[j])).join(' › ') })),
      el('td', { class: 'num', text: usd(N[i].d.v) }),
      el('td', { class: 'num', text: pct(share(N[i].d.v, rootV)) }),
      el('td', {}, el('button', { type: 'button', class: 'link-btn', text: L('r.show'), 'aria-label': L('r.showIn', { name: nodeName(t, N[i]) }), onclick: () => { select(i); toGraph(); } })))));
  }

  function toGraph() {
    $('flame').scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'start' });
    canvas.focus({ preventScroll: true });
  }

  function setTree(i) {
    S.ti = i;
    S.hover = -1;
    [...$('tabs').children].forEach((b, n) => b.setAttribute('aria-pressed', String(n === i)));
    const t = T(), z = t.nodes[t.zoom];
    view = { a: lo(z), b: hi(z) };
    renderLegend();
    renderCrumbs();
    renderTop();
    renderPanel();
    refilter();
    resize();
  }

  function setMode(mode) {
    S.mode = mode;
    $('w-cost').setAttribute('aria-pressed', String(mode === 'v'));
    $('w-tokens').setAttribute('aria-pressed', String(mode === 't'));
    const t = T();
    if (hi(t.nodes[t.zoom]) <= lo(t.nodes[t.zoom])) t.zoom = 0;
    view = { a: lo(t.nodes[t.zoom]), b: hi(t.nodes[t.zoom]) };
    renderCrumbs();
    refilter();
  }

  function moveSelection(key) {
    const t = T(), N = t.nodes, r = N[t.sel];
    let j = -1;
    if (key === 'Home') j = 0;
    else if (key === 'ArrowUp') j = r.p;
    else if (key === 'ArrowDown') j = t.sel + 1 < r.end ? t.sel + 1 : -1;
    else if (key === 'ArrowRight') j = r.p >= 0 && r.end < N[r.p].end ? r.end : -1;
    else if (key === 'ArrowLeft' && r.p >= 0) for (let c = r.p + 1; c !== t.sel; c = N[c].end) j = c;
    if (j < 0) return;
    select(j);
    // Keep the selection on screen: it must be inside the zoomed box or one of its ancestors.
    if (!inSub(t, j, t.zoom) && !inSub(t, t.zoom, j)) zoomTo(Math.max(0, N[j].p));
  }

  function showInGraph(ins) {
    const ti = trees.findIndex((t) => t.id === ins.focus?.tree);
    if (ti < 0) return;
    setTree(ti);
    const i = resolve(trees[ti], ins.focus.path);
    select(i);
    zoomTo(i, false);
    toGraph();
  }

  // ---- what to fix ---------------------------------------------------------------------------
  function renderInsights() {
    $('fixes').hidden = !insights.length;
    const maxShare = Math.max(1e-9, ...insights.map((x) => num(x.savingsShare)));
    $('insights').replaceChildren(...insights.map((ins, n) => {
      const sev = ['high', 'medium', 'low'].includes(ins.severity) ? ins.severity : 'low';
      const bar = el('i');
      bar.style.width = Math.round((100 * num(ins.savingsShare)) / maxShare) + '%';
      const evidence = (Array.isArray(ins.evidence) ? ins.evidence : []).slice(0, 6);
      const canShow = trees.some((t) => t.id === ins.focus?.tree);
      return el('li', { class: 'insight' },
        el('div', { class: 'rank', 'aria-hidden': 'true', text: String(n + 1) }),
        el('div', { class: 'insight-body' },
          el('div', { class: 'sev sev-' + sev }, el('i'), el('i'), el('i'), el('span', { text: L('r.sev.' + sev) })),
          el('h3', { text: str(ins.title) }),
          el('p', { text: str(ins.detail) }),
          el('p', { class: 'fix-line' }, el('b', { text: L('r.fix') }), str(ins.fix))),
        el('table', { class: 'evidence' }, el('tbody', {}, ...evidence.map((row) => el('tr', {}, el('th', { scope: 'row', text: str(row?.label) }), el('td', { text: str(row?.value) }))))),
        el('div', { class: 'save' },
          num(ins.savings) > 0 ? el('b', { text: usd(ins.savings) }) : el('b', { text: L('r.noSaving') }),
          num(ins.savings) > 0 ? el('small', {}, L('r.ofCost', { pct: pct(ins.savingsShare) }) + ' ', est()) : el('small', { text: L('r.forInfo') }),
          el('div', { class: 'save-bar', 'aria-hidden': 'true' }, bar),
          canShow ? el('button', { type: 'button', class: 'btn', text: L('r.showInGraph'), onclick: () => showInGraph(ins) }) : null));
    }));
  }

  // ---- cost per day --------------------------------------------------------------------------
  function renderDays() {
    const days = (Array.isArray(D.days) ? D.days : []).filter((d) => d && typeof d === 'object');
    $('days-block').hidden = !days.length;
    const max = Math.max(1e-9, ...days.map((d) => num(d.cost)));
    const every = Math.ceil(days.length / 10);
    $('days').replaceChildren(...days.map((d, n) => {
      const day = new Date(str(d.day) + 'T12:00:00');
      const label = Number.isNaN(day.getTime()) ? str(d.day) : `${dWeek.format(day)} ${day.getDate()}`;
      const bar = el('div', { class: 'day-bar' });
      bar.style.height = Math.max(2, Math.round((170 * num(d.cost)) / max)) + 'px';
      for (const [id] of KINDS) {
        if (!(num(d.costByKind?.[id]) > 0)) continue;
        const seg = el('i', { class: 'k-' + id });
        seg.style.flex = num(d.costByKind[id]) + ' 1 0px';
        bar.append(seg);
      }
      const col = el('div', { class: 'day', tabindex: '0', role: 'img', 'aria-label': L('r.dayLabel', { label, usd: usd(d.cost), n: nf0.format(num(d.requests)), kinds: kindsLine(d.costByKind) }) },
        days.length <= 14 ? el('span', { class: 'day-val', text: '$' + nf0.format(num(d.cost)) }) : null,
        bar,
        el('span', { class: 'day-name', text: n % every ? '\u00a0' : label }));
      tipOn(col, () => [el('h4', { text: Number.isNaN(day.getTime()) ? label : dLong.format(day) }), dl([[L('r.cost'), usd(d.cost)], [L('r.requests'), nf0.format(num(d.requests))]]), kbar(d.costByKind), el('p', { class: 'kline', text: kindsLine(d.costByKind) })]);
      return col;
    }));
  }

  // ---- rate limit ----------------------------------------------------------------------------
  // The secondary window is not always a week. A limit point carries no window length today
  // (docs/DATA-MODEL.md section 5); when one does, the window is named by it.
  function longWindow(p) {
    const m = p && p.secondaryWindowMin;
    if (!Number.isFinite(m) || m <= 0) return L('r.longWindow');
    return m % 1440 === 0 ? L('r.window.day', { n: m / 1440 }) : m % 60 === 0 ? L('r.window.hour', { n: m / 60 }) : L('r.window.minute', { n: m });
  }
  function renderLimits() {
    const pts = (Array.isArray(D.limits) ? D.limits : []).filter((p) => p && Number.isFinite(p.ts) && Number.isFinite(p.primaryPct)).sort((a, b) => a.ts - b.ts);
    $('limits-block').hidden = pts.length < 2;
    if (pts.length < 2) return;
    const W = Math.max(260, $('limits').clientWidth), H = 222, PL = 38, R = 8, top = 8, B = 24;
    const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts;
    const X = (ts) => PL + ((ts - t0) / (t1 - t0 || 1)) * (W - PL - R);
    const Y = (p) => top + (1 - Math.min(100, Math.max(0, p)) / 100) * (H - top - B);
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': L('r.limitsLabel', { from: date(dShort, t0), to: date(dShort, t1) }) });
    const text = (x, y, anchor, content) => { const e = svg('text', { class: 'ln-text', x, y, 'text-anchor': anchor }); e.textContent = content; s.append(e); };
    for (const g of [0, 50, 100]) {
      s.append(svg('line', { class: 'ln-grid', x1: PL, x2: W - R, y1: Y(g), y2: Y(g) }));
      text(PL - 7, Y(g) + 4, 'end', L('pct', { v: g }));
    }
    const tick = new Date(t0);
    tick.setHours(24, 0, 0, 0);
    const every = Math.ceil((t1 - t0) / 864e5 / Math.max(2, Math.floor(W / 90)));
    for (let n = 0; tick.getTime() < t1; tick.setDate(tick.getDate() + 1), n++) {
      if (n % every === 0 && X(tick.getTime()) < W - R - 20) text(X(tick.getTime()), H - 6, 'middle', dShort.format(tick));
    }
    const legend = [];
    [...new Set(pts.map((p) => str(p.source)))].forEach((source, si) => {
      const mine = pts.filter((p) => str(p.source) === source);
      for (const [key, n] of [['primaryPct', 1], ['secondaryPct', 2]]) {
        const seg = mine.filter((p) => Number.isFinite(p[key]));
        if (seg.length < 2) continue;
        const label = n === 1 ? L('r.shortWindow') : longWindow(seg[seg.length - 1]);
        const line = svg('polyline', { class: `ln-line ln-${n}`, points: seg.map((p) => `${X(p.ts).toFixed(1)},${Y(p[key]).toFixed(1)}`).join(' ') });
        if (si) line.setAttribute('stroke-dasharray', '5 4');
        s.append(line);
        legend.push(el('li', {}, el('i', { class: `ll-${n}${si ? ' ll-dash' : ''}` }), `${SOURCES[source] || source}, ${label}`));
      }
    });
    const cursor = svg('line', { class: 'ln-cursor', y1: top, y2: H - B, visibility: 'hidden' });
    s.append(cursor);
    s.addEventListener('pointermove', (e) => {
      const box = s.getBoundingClientRect();
      const ts = t0 + ((((e.clientX - box.left) * W) / box.width - PL) / (W - PL - R)) * (t1 - t0);
      const p = pts.reduce((best, q) => (Math.abs(q.ts - ts) < Math.abs(best.ts - ts) ? q : best));
      cursor.setAttribute('x1', X(p.ts));
      cursor.setAttribute('x2', X(p.ts));
      cursor.setAttribute('visibility', 'visible');
      const rows = [[L('r.shortWindowCap'), pct(p.primaryPct / 100)]];
      if (Number.isFinite(p.secondaryPct)) rows.push([cap(longWindow(p)), pct(p.secondaryPct / 100)]);
      showTip([el('h4', { text: `${date(dTime, p.ts)}, ${SOURCES[p.source] || str(p.source)}` }), dl(rows)], e.clientX, e.clientY);
    });
    s.addEventListener('pointerleave', () => { cursor.setAttribute('visibility', 'hidden'); hideTip(); });
    $('limits').replaceChildren(s);
    $('limits-legend').replaceChildren(...legend);
  }

  // ---- sessions table ------------------------------------------------------------------------
  const sort = { key: 'cost', dir: -1, all: false };
  function renderSessions() {
    const rows = (Array.isArray(D.sessions) ? D.sessions : []).filter((s) => s && typeof s === 'object');
    $('sessions-block').hidden = !rows.length;
    rows.sort((a, b) => (num(a[sort.key]) - num(b[sort.key])) * sort.dir);
    const max = Math.max(1e-9, ...rows.map((s) => num(s.cost)));
    for (const b of document.querySelectorAll('.sort')) {
      const on = b.dataset.sort === sort.key;
      if (on) b.closest('th').setAttribute('aria-sort', sort.dir < 0 ? 'descending' : 'ascending'); else b.closest('th').removeAttribute('aria-sort');
    }
    $('sessions').tBodies[0].replaceChildren(...rows.slice(0, sort.all ? rows.length : 25).map((s) => {
      const mins = Math.round((num(s.lastTs) - num(s.firstTs)) / 60000);
      const cost = el('td', { class: 'num bar-cell', text: usd(s.cost) });
      cost.style.setProperty('--w', Math.round((100 * num(s.cost)) / max) + '%');
      return el('tr', {},
        el('td', { class: 'path', text: str(s.project) }),
        el('td', { class: 'item' }, str(s.title), el('small', { text: SOURCES[s.source] || str(s.source) })),
        el('td', { class: 'num dim' }, date(dTime, num(s.firstTs)), mins > 0 ? el('small', { text: mins >= 60 ? L('r.hm', { h: Math.floor(mins / 60), m: mins % 60 }) : L('r.m', { m: mins }) }) : null),
        el('td', { class: 'num', text: nf0.format(num(s.requests)) }),
        cost,
        el('td', { class: 'num', text: tok(s.peakContext) }),
        el('td', { class: 'num', text: num(s.subagents) ? String(num(s.subagents)) : '' }),
        el('td', { class: 'dim', text: (Array.isArray(s.models) ? s.models : []).map(str).join(', ') }));
    }));
    $('sessions-more').hidden = sort.all || rows.length <= 25;
    $('sessions-more').textContent = L('r.showAll', { n: rows.length });
  }
  for (const b of document.querySelectorAll('.sort')) {
    b.onclick = () => {
      sort.dir = sort.key === b.dataset.sort ? -sort.dir : -1;
      sort.key = b.dataset.sort;
      renderSessions();
    };
  }
  $('sessions-more').onclick = () => { sort.all = true; renderSessions(); };

  // ---- share card: aggregate numbers and category labels only, never a path or a prompt --------
  function drawCard() {
    const c = el('canvas', { width: 1200, height: 630 }), g = c.getContext('2d');
    const family = cssVar('--font-figure');
    // Text that is too wide gets smaller type. Nothing on the card is ever cut off.
    // shortcut: stops at 12px, where a category label of about 60 characters still fits; wrap onto
    // two lines if labels ever get longer than that.
    const sizeFor = (text, size, weight, maxW) => {
      for (;;) {
        g.font = `${weight} ${size}px ${family}`;
        if (!maxW || size <= 12 || g.measureText(text).width <= maxW) return size;
        size--;
      }
    };
    const put = (text, x, y, size, color, weight = 600, align = 'left', maxW = 0) => {
      sizeFor(text, size, weight, maxW);
      g.fillStyle = cssVar(color);
      g.textAlign = align;
      g.fillText(text, x, y);
      return g.measureText(text).width;
    };
    g.fillStyle = cssVar('--bg');
    g.fillRect(0, 0, 1200, 630);
    [[0, 0, 26, '--flame-1'], [0, 8.5, 16, '--flame-2'], [17.5, 8.5, 8.5, '--flame-3'], [0, 17, 9, '--flame-2'], [10.5, 17, 5.5, '--flame-3']].forEach(([x, y, w, color]) => {
      g.fillStyle = cssVar(color);
      g.fillRect(64 + x * 1.7, 50 + y * 1.7, w * 1.7, 7 * 1.7);
    });
    put('tokenflame', 124, 84, 36, '--text', 700);
    put(periodText, 1136, 84, 24, '--text-dim', 500, 'right');
    put(usd(totals.cost), 60, 262, 124, '--text', 700, 'left', 590);
    put(L('r.card.cost'), 64, 306, 25, '--text-dim', 500, 'left', 590);
    let x = 64;
    for (const [value, label] of [[tok(totalTokens), L('r.card.tokens')], [pct(carryShare), L('r.card.carry')], [pct(totals.avoidableShare), L('r.card.avoid')]]) {
      x += Math.max(put(value, x, 420, 50, '--text', 700), put(label, x, 452, 19, '--text-dim', 500)) + 44;
    }
    const cause = trees.find((t) => t.id === 'cause');
    const causeTotal = cause ? num(cause.nodes[0].d.v) : 0;
    const topCauses = cause ? cause.nodes.filter((r) => r.depth === 1).sort((a, b) => num(b.d.v) - num(a.d.v)).slice(0, 3) : [];
    if (topCauses.length) put(L('r.card.where'), 690, 176, 22, '--text-dim', 500);
    // The category label, never the node name: a name could be a path or a prompt.
    const causeLabel = (r) => catName(str(r.d.c));
    // One type size for the three labels: the largest at which the longest still fits beside its share.
    g.font = `700 27px ${family}`;
    const labelRoom = 446 - 20 - g.measureText('100%').width;
    const labelSize = Math.min(27, ...topCauses.map((r) => sizeFor(causeLabel(r), 27, 600, labelRoom)));
    topCauses.forEach((r, n) => {
      const y = 200 + n * 88;
      put(pct(share(r.d.v, causeTotal)), 1136, y + 28, 27, '--text', 700, 'right');
      put(causeLabel(r), 690, y + 28, labelSize, '--text', 600);
      g.fillStyle = cssVar('--line');
      g.fillRect(690, y + 42, 446, 16);
      g.fillStyle = css(catBase(str(r.d.c)));
      g.fillRect(690, y + 42, Math.max(4, 446 * share(r.d.v, num(topCauses[0].d.v))), 16);
    });
    const sum = KINDS.reduce((s, [id]) => s + num(totals.costByKind?.[id]), 0);
    let bx = 64, lx = 64;
    for (const [id, label] of KINDS) {
      const part = share(totals.costByKind?.[id], sum);
      g.fillStyle = cssVar('--k-' + id);
      g.fillRect(bx, 496, Math.max(0, 1072 * part - 3), 12);
      g.fillRect(lx, 524, 12, 12);
      bx += 1072 * part;
      lx += 20 + put(L('r.kindItem', { label: label.toLocaleLowerCase(lang), pct: pct(part) }), lx + 20, 536, 19, '--text-dim', 500) + 28;
    }
    put('github.com/ardaemirokutan/tokenflame', 64, 592, 24, '--text', 600);
    return c;
  }
  $('share-btn').onclick = () => {
    drawCard().toBlob((blob) => {
      const a = el('a', { href: URL.createObjectURL(blob), download: 'tokenflame-card.png' });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }, 'image/png');
  };

  // ---- theme ---------------------------------------------------------------------------------
  function setTheme(name) {
    document.documentElement.dataset.theme = name;
    $('theme-btn').textContent = L(name === 'dark' ? 'r.themeLight' : 'r.themeDark');
    loadPalette();
    if (T()) { renderLegend(); draw(); }
  }
  let themeChosen = false;
  $('theme-btn').onclick = () => { themeChosen = true; setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); };
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', (e) => { if (!themeChosen) setTheme(e.matches ? 'light' : 'dark'); });

  // ---- language: every text on the page is drawn again, nothing is reloaded --------------------
  function setLang(l) {
    lang = l;
    setLocale();
    document.documentElement.lang = l;
    for (const e of document.querySelectorAll('[data-i18n]')) e.textContent = L(e.dataset.i18n);
    for (const e of document.querySelectorAll('[data-i18n-attr]')) {
      for (const pair of e.dataset.i18nAttr.split(',')) { const [attr, key] = pair.split(':'); e.setAttribute(attr, L(key)); }
    }
    for (const b of ['en', 'tr']) $('lang-' + b).setAttribute('aria-pressed', String(b === l));
    $('theme-btn').textContent = L(document.documentElement.dataset.theme === 'dark' ? 'r.themeLight' : 'r.themeDark');
    renderHeader();
    loadInsights();
    if (hasData) {
      renderInsights();
      renderDays();
      renderLimits();
      renderSessions();
    }
    if (!$('flame').hidden) {
      [...$('tabs').children].forEach((b, i) => { b.textContent = tpl('tree.' + trees[i].id) ? L('tree.' + trees[i].id) : trees[i].label; });
      renderLegend();
      renderCrumbs();
      renderTop();
      renderPanel();
      refilter();
    }
  }
  for (const b of ['en', 'tr']) $('lang-' + b).onclick = () => setLang(b);

  // ---- wiring --------------------------------------------------------------------------------
  loadPalette();
  $('empty').hidden = hasData;
  $('flame').hidden = !hasData || !trees.length;
  for (const id of ['fixes', 'trends', 'sessions-block']) if (!hasData) $(id).hidden = true;
  if (!$('flame').hidden) trees.forEach((t, i) => $('tabs').append(el('button', { type: 'button', class: 'tab', 'aria-pressed': 'false', onclick: () => setTree(i) })));
  setLocale();
  loadInsights();
  if ($('flame').hidden) setLang(lang);
  else {
    if (innerWidth < 720) $('legend-wrap').open = false;
    $('w-cost').onclick = () => setMode('v');
    $('w-tokens').onclick = () => setMode('t');
    $('search').addEventListener('input', (e) => { S.q = e.target.value.trim().toLocaleLowerCase(lang); refilter(); });
    $('reset').onclick = () => {
      S.q = S.hl = '';
      $('search').value = '';
      T().sel = 0;
      renderLegend();
      refilter();
      zoomTo(0);
    };
    canvas.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      const i = hit(e.offsetX, e.offsetY);
      if (i !== S.hover) {
        S.hover = i;
        placeBox(hoverBox, i);
        canvas.style.cursor = i < 0 ? 'default' : 'pointer';
        if (i >= 0) showTip(nodeTip(i), e.clientX, e.clientY);
      }
      if (i < 0) hideTip(); else moveTip(e.clientX, e.clientY);
    });
    canvas.addEventListener('pointerleave', () => { S.hover = -1; placeBox(hoverBox, -1); hideTip(); });
    canvas.addEventListener('click', (e) => {
      const i = hit(e.offsetX, e.offsetY);
      if (i < 0) return;
      select(i);
      zoomTo(i);
    });
    canvas.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') zoomTo(T().sel);
      else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) moveSelection(e.key);
      else return;
      e.preventDefault();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (document.activeElement === $('search') && S.q) { $('search').value = S.q = ''; refilter(); return; }
      const t = T();
      if (t.zoom) zoomTo(t.nodes[t.zoom].p);
    });
    let queued = 0;
    const onResize = () => { cancelAnimationFrame(queued); queued = requestAnimationFrame(() => { resize(); renderLimits(); }); };
    addEventListener('resize', onResize);
    new ResizeObserver(onResize).observe($('chart-wrap'));
    setTree(0);
    setLang(lang);
  }
})();
