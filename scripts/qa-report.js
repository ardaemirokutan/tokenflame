#!/usr/bin/env node
// Dev tool, not shipped: drives a rendered report in headless Chromium (Playwright) the way a
// person would, and stops at the first thing that does not work.
//   node scripts/qa-report.js <report.html>
// At 1440x900 and at 390x844 (touch) it switches the tree tabs, zooms into a box and out with
// Escape, searches, toggles the box width and the theme, follows every "Show in graph", sorts the
// sessions table, downloads the share card (1200x630), walks the page with Tab, operates the chart
// with the keyboard, and checks that nothing sticks out of the viewport sideways. At 390px every
// control must also be a 44px touch target. Then it renders three odd reports from the same data
// (no requests, a single node, about 5000 nodes in one tree) and times the big chart.
// Exits 1 with one line on the first failure, and on any console error, page error, dialog,
// failed request or network request. Playwright is not a dependency of this repo: openBrowser().
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---- shared with scripts/shoot.js and scripts/record-demo.js ----------------------------------

/** Headless Chromium from a Playwright found in PLAYWRIGHT_PATH (the package directory) or under the global npm root. */
export async function openBrowser() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_PATH) candidates.push(process.env.PLAYWRIGHT_PATH);
  try {
    const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
    candidates.push(join(root, 'playwright'), join(root, '@playwright/test/node_modules/playwright'), join(root, '@playwright/mcp/node_modules/playwright'));
  } catch { /* no npm: PLAYWRIGHT_PATH is the only way */ }
  const require = createRequire(import.meta.url);
  let chromium;
  for (const dir of candidates) {
    try { ({ chromium } = require(dir)); break; } catch { /* try the next place */ }
  }
  if (!chromium) throw new Error(`Playwright not found. Looked in:\n  ${candidates.join('\n  ')}\nSet PLAYWRIGHT_PATH to the playwright package directory.`);
  try {
    return await chromium.launch();
  } catch (err) {
    // The installed browser build may not be the one this Playwright version asks for.
    const cache = join(homedir(), '.cache/ms-playwright');
    const builds = existsSync(cache) ? readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
    for (const build of builds) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const executablePath = join(cache, build, rel);
        if (existsSync(executablePath)) return chromium.launch({ executablePath });
      }
    }
    throw err;
  }
}

/** The ReportData embedded in a rendered report file. */
export function readData(file) {
  const m = readFileSync(file, 'utf8').match(/<script type="application\/json" id="tf-data">([\s\S]*?)<\/script>/);
  if (!m) throw new Error(`${file} has no tf-data block: not a tokenflame report`);
  return JSON.parse(m[1]) || {};
}

const ROOT_H = 30; // height of the root row, as in src/report/app.js
const kids = (node) => (Array.isArray(node.ch) ? node.ch : []);
const cost = (node) => Math.max(0, +node.v || 0);
const depthOf = (node) => kids(node).reduce((d, c) => Math.max(d, 1 + depthOf(c)), 0);

/**
 * Where the page draws a node when boxes are as wide as their cost: its span as a fraction of the
 * root, and its depth. Follows names down from the root and stops at the deepest one that exists,
 * like the page does. Mirrors the layout in src/report/app.js.
 */
export function locate(root, names) {
  let node = root, a = 0, b = 1, depth = 0;
  for (const name of names || []) {
    const total = Math.max(cost(node), kids(node).reduce((s, c) => s + cost(c), 0));
    let x = a, next = null;
    for (const c of kids(node)) {
      const w = total ? ((b - a) * cost(c)) / total : 0;
      if (String(c.n) === String(name)) { next = c; a = x; b = x + w; break; }
      x += w;
    }
    if (!next) break;
    node = next;
    depth++;
  }
  return { node, a, b, depth };
}

/** Viewport point in the middle of a node's box, while the chart is zoomed to `zoom` ([] = not zoomed). */
export async function boxPoint(page, root, path, zoom = []) {
  await page.locator('#chart').scrollIntoViewIfNeeded();
  const box = await page.locator('#chart').boundingBox();
  const z = locate(root, zoom), n = locate(root, path);
  const rowH = (box.height - ROOT_H) / (depthOf(root) || 1);
  const x = box.x + (((n.a + n.b) / 2 - z.a) / (z.b - z.a || 1)) * box.width;
  return { x: Math.min(box.x + box.width - 2, Math.max(box.x + 2, x)), y: box.y + (n.depth ? ROOT_H + (n.depth - 0.5) * rowH : ROOT_H / 2) };
}

// ---- the checks -------------------------------------------------------------------------------

const VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900, touch: false },
  { name: '390x844', width: 390, height: 844, touch: true },
];
const SMALL = { fresh: 0, carry: 0, rebuild: 0, output: 0 };

class Failure extends Error {}
const must = (ok, message) => { if (!ok) throw new Failure(message); };
const same = (got, want, what) => must(got === want, `${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);

async function openReport(browser, file, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: 'dark', isMobile: vp.touch, hasTouch: vp.touch, acceptDownloads: true });
  // Every string the page draws on a canvas, so label rules can be checked.
  await context.addInitScript(() => {
    window.__drawn = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) { window.__drawn.push(String(text)); return fillText.call(this, text, ...rest); };
  });
  const page = await context.newPage();
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('dialog', (d) => { problems.push(`dialog opened: ${d.message()}`); d.dismiss(); });
  page.on('request', (r) => { if (!/^(file|data|blob):/.test(r.url())) problems.push(`network request: ${r.url()}`); });
  // A download ends its blob: request with ERR_ABORTED; that one is expected.
  page.on('requestfailed', (r) => { if (!r.url().startsWith('blob:')) problems.push(`failed request: ${r.url()} (${r.failure()?.errorText})`); });
  await page.goto(pathToFileURL(resolve(file)).href);
  await page.waitForTimeout(150);
  return { page, problems };
}

/** Runs the named steps in order; a step fails by throwing, or by leaving a console/page/request problem behind. */
async function run(where, problems, steps) {
  for (const [name, fn] of steps) {
    try {
      await fn();
      must(!problems.length, problems[0]);
    } catch (err) {
      throw new Failure(`[${where}] ${name}: ${err.message.split('\n')[0]}`);
    }
  }
}

const crumbs = (page) => page.locator('#crumbs button').allTextContents();
const panelName = (page) => page.locator('#panel .panel-name').textContent();
const settle = (page) => page.waitForTimeout(320); // a zoom animates for 220 ms
const snapshot = (page) => page.evaluate(() => { window.__img = document.getElementById('chart').toDataURL(); });
const changed = (page) => page.evaluate(() => document.getElementById('chart').toDataURL() !== window.__img);

async function shareCard(page) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#share-btn')]);
  const png = readFileSync(await download.path());
  must(png.subarray(1, 4).toString() === 'PNG', 'the share card is not a PNG');
  same(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, '1200x630', 'share card size');
  return download;
}

async function noSidewaysOverflow(page) {
  const found = await page.evaluate(() => {
    for (const d of document.querySelectorAll('details')) d.open = true;
    const vw = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > vw) return `the page scrolls sideways: ${document.documentElement.scrollWidth}px of content in a ${vw}px viewport`;
    for (const e of document.body.querySelectorAll('*')) {
      if (e.closest('[hidden], .sr-only, .skip') || !e.getClientRects().length) continue;
      const r = e.getBoundingClientRect();
      if (r.left >= -0.5 && r.right <= vw + 0.5) continue;
      // Fine when a scroll box that is itself on screen clips it (the tables scroll sideways).
      let clipped = false;
      for (let p = e.parentElement; p && p !== document.body && !clipped; p = p.parentElement) {
        const pr = p.getBoundingClientRect();
        clipped = getComputedStyle(p).overflowX !== 'visible' && pr.left >= -0.5 && pr.right <= vw + 0.5;
      }
      if (!clipped) return `<${e.tagName.toLowerCase()} id="${e.id}" class="${e.className}"> spans ${Math.round(r.left)}..${Math.round(r.right)}px in a ${vw}px viewport`;
    }
    return '';
  });
  must(!found, found);
}

async function touchTargets(page) {
  const small = await page.evaluate(() => {
    for (const d of document.querySelectorAll('details')) d.open = true;
    for (const e of document.querySelectorAll('button, input, summary, select, a[href]')) {
      if (e.closest('[hidden], .skip') || !e.getClientRects().length) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) return `<${e.tagName.toLowerCase()} id="${e.id}" class="${e.className}"> "${e.textContent.trim().slice(0, 30)}" is ${Math.round(r.width)}x${Math.round(r.height)}px, under 44px`;
    }
    return '';
  });
  must(!small, small);
}

/** Tab until focus comes back to where it started; returns every element that took focus. */
async function tabThrough(page) {
  const stops = [], seen = new Set();
  for (let i = 0; i < 400; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return null;
      const st = getComputedStyle(e), r = e.getBoundingClientRect();
      return {
        index: [...document.querySelectorAll('*')].indexOf(e),
        what: `<${e.tagName.toLowerCase()} id="${e.id}" class="${e.className}"> "${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 30)}"`,
        id: e.id,
        skip: e.classList.contains('skip'),
        ring: e.matches(':focus-visible') && st.outlineStyle !== 'none' && parseFloat(st.outlineWidth) >= 1,
        onScreen: r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
      };
    });
    if (!stop) continue; // past the last element focus leaves the page; the next Tab enters it at the top
    if (seen.has(stop.index)) return stops;
    seen.add(stop.index);
    must(stop.ring, `${stop.what} takes keyboard focus without a visible focus ring`);
    must(stop.onScreen, `${stop.what} takes keyboard focus while off screen`);
    stops.push(stop);
  }
  throw new Failure('Tab never comes back to where it started: focus is trapped, or the page has over 400 stops');
}

/** Text drawn on the chart must be whole, or shortened in a way that still says something. */
async function labelRules(page, where) {
  const drawn = await page.evaluate(() => window.__drawn.splice(0));
  for (const s of drawn) {
    must(!s.startsWith('…') || s.startsWith('…/'), `${where}: label "${s}" starts in the middle of a name`);
    must(!s.endsWith('…') || s.length >= 6, `${where}: label "${s}" is a fragment`);
    must(!/^[<$\d]/.test(s) || !s.includes('…') || /[a-z]{3}/i.test(s), `${where}: figure "${s}" is cut off`);
  }
  return drawn.length;
}

/**
 * The name the page shows for a node. Trees keep English names; a report in another language shows
 * the root and category boxes in that language (see nodeName in src/report/app.js).
 */
function namer(file, data) {
  const m = readFileSync(file, 'utf8').match(/<script type="application\/json" id="tf-i18n">([\s\S]*?)<\/script>/);
  const all = m ? JSON.parse(m[1]) || {} : {};
  const en = all.en || {}, d = all[data.meta?.lang];
  if (!d || d === en) return (node) => String(node.n);
  return (node) =>
    node.c === 'root' && node.n === en['node.total'] ? d['node.total']
    : node.c !== 'root' && node.n === en['cat.' + node.c] ? d['cat.' + node.c]
    : String(node.n);
}

/** Everything the task list asks for, on a full report. */
async function exercise(browser, file, data, vp) {
  const { page, problems } = await openReport(browser, file, vp);
  const show = namer(file, data);
  const trees = (data.trees || []).filter((t) => t && t.root);
  const root = trees[0]?.root;
  const first = root && kids(root)[0];
  const press = async (path, zoom) => { const p = await boxPoint(page, root, path, zoom); await (vp.touch ? page.touchscreen.tap(p.x, p.y) : page.mouse.click(p.x, p.y)); };
  const tabs = page.locator('#tabs .tab');
  const stats = {};

  await run(vp.name, problems, [
    ['load', async () => {
      must(await page.locator('#flame').isVisible(), 'the flame graph section is not visible');
      must(first, 'the report has no tree with children to exercise');
    }],
    ['tree tabs', async () => {
      same(await tabs.count(), trees.length, 'number of tree tabs');
      for (let i = trees.length - 1; i >= 0; i--) {
        await page.evaluate(() => { window.__drawn.length = 0; });
        await tabs.nth(i).click();
        same((await tabs.evaluateAll((all) => all.map((b) => b.getAttribute('aria-pressed')))).indexOf('true'), i, `pressed tab after choosing "${trees[i].label}"`);
        same((await crumbs(page)).join(' > '), show(trees[i].root), `zoom path of tree "${trees[i].id}"`);
        same(await panelName(page), show(trees[i].root), `selection panel of tree "${trees[i].id}"`);
        must(await labelRules(page, `tree "${trees[i].id}"`) > 0, `tree "${trees[i].id}" drew no label at all`);
      }
    }],
    ['zoom in with a click, out with Escape', async () => {
      await press([first.n]);
      same((await crumbs(page)).join(' > '), `${show(root)} > ${show(first)}`, 'zoom path after clicking the first box');
      same(await page.locator('#crumbs [aria-current]').textContent(), show(first), 'current level of the zoom path');
      same(await panelName(page), show(first), 'selection panel after the click');
      await settle(page);
      await labelRules(page, `zoomed into "${first.n}"`);
      await page.keyboard.press('Escape');
      same((await crumbs(page)).length, 1, 'zoom path length after Escape');
      await settle(page);
    }],
    ['search', async () => {
      // The page searches the names it shows, so the word comes from the shown name.
      const tr = data.meta?.lang === 'tr';
      const word = show(first).split(/\s+/)[0].toLocaleLowerCase(tr ? 'tr' : 'en');
      await page.fill('#search', word);
      const info = await page.locator('#search-info').textContent();
      const hit = tr ? /^[\d.]+ kutu eşleşti, toplam maliyet içindeki payı: \S+$/ : /^[\d,]+ box(es)? match, together \S+ of the cost$/;
      must(hit.test(info), `searching "${word}" reported "${info}"`);
      await page.fill('#search', 'zz-no-such-name-zz');
      same(await page.locator('#search-info').textContent(), tr ? 'Eşleşen kutu yok' : 'No box matches', 'search without a hit');
      await page.focus('#search');
      await page.keyboard.press('Escape');
      same(await page.inputValue('#search'), '', 'search field after Escape');
      same(await page.locator('#search-info').textContent(), '', 'search status after Escape');
    }],
    ['width: cost / tokens', async () => {
      await snapshot(page);
      await page.click('#w-tokens');
      same(await page.getAttribute('#w-tokens', 'aria-pressed'), 'true', 'Tokens pressed');
      same(await page.getAttribute('#w-cost', 'aria-pressed'), 'false', 'Cost pressed');
      must(await changed(page), 'the chart did not change when the width switched to tokens');
      await labelRules(page, 'token widths');
      await page.click('#w-cost');
      same(await page.getAttribute('#w-cost', 'aria-pressed'), 'true', 'Cost pressed again');
      must(!(await changed(page)), 'the chart did not return to the same picture when the width switched back to cost');
    }],
    ['show in graph, every insight', async () => {
      const insights = (data.insights || []).filter((x) => x && typeof x === 'object');
      same(await page.locator('#insights .insight').count(), insights.length, 'number of findings');
      stats.shown = 0;
      for (const [n, ins] of insights.entries()) {
        const button = page.locator('#insights .insight').nth(n).locator('.save button'); // the finding's only button: Show in graph
        const ti = trees.findIndex((t) => t.id === ins.focus?.tree);
        same(await button.count(), ti < 0 ? 0 : 1, `"Show in graph" buttons on finding ${n + 1} (${ins.id})`);
        if (ti < 0) continue;
        await button.click();
        const target = locate(trees[ti].root, ins.focus.path);
        const what = `finding ${n + 1} (${ins.id}, focus ${JSON.stringify(ins.focus.path)})`;
        same((await tabs.evaluateAll((all) => all.map((b) => b.getAttribute('aria-pressed')))).indexOf('true'), ti, `${what}: pressed tab`);
        same(await page.locator('#crumbs [aria-current]').textContent(), show(target.node), `${what}: box the chart zoomed to`);
        same((await crumbs(page)).length, target.depth + 1, `${what}: length of the zoom path`);
        same(await panelName(page), show(target.node), `${what}: selection panel`);
        // The page scrolls to the chart smoothly: wait until it has stopped, then the chart must be on screen.
        await page.waitForFunction(() => {
          const r = document.getElementById('chart').getBoundingClientRect(), still = window.__y === scrollY;
          window.__y = scrollY;
          return still && r.top >= 0 && r.bottom <= innerHeight + 1;
        }, null, { polling: 120, timeout: 5000 }).catch(() => { throw new Failure(`${what}: the chart did not scroll into view`); });
        same(await page.evaluate(() => document.activeElement?.id), 'chart', `${what}: focused element`);
        stats.shown++;
      }
      await tabs.first().click();
      await page.click('#reset');
      same((await crumbs(page)).length, 1, 'zoom path length after Reset');
      await settle(page);
    }],
    ['theme', async () => {
      const before = await page.evaluate(() => document.documentElement.dataset.theme);
      const label = await page.locator('#theme-btn').textContent();
      await snapshot(page);
      await page.click('#theme-btn');
      must((await page.evaluate(() => document.documentElement.dataset.theme)) !== before, 'the theme did not switch');
      must((await page.locator('#theme-btn').textContent()) !== label, 'the theme button kept its label');
      must(await changed(page), 'the chart kept its colours when the theme switched');
      await page.click('#theme-btn');
      same(await page.evaluate(() => document.documentElement.dataset.theme), before, 'theme after switching back');
      must(!(await changed(page)), 'the chart did not return to the same picture when the theme switched back');
    }],
    ['sort the sessions table', async () => {
      const value = (s) => { const m = s.replace(/[$,<]/g, '').match(/^([\d.]+)([kMB]?)/); return m ? m[1] * ({ k: 1e3, M: 1e6, B: 1e9 }[m[2]] || 1) : NaN; };
      const sorts = page.locator('#sessions .sort');
      must(await sorts.count() >= 3, 'the sessions table has fewer than three sortable columns');
      for (let i = 0; i < await sorts.count(); i++) {
        const name = (await sorts.nth(i).textContent()).trim();
        const column = await sorts.nth(i).evaluate((b) => b.closest('th').cellIndex + 1);
        for (const dir of ['descending', 'ascending']) {
          await sorts.nth(i).click();
          // "Cost" starts out sorted descending, so its first click flips it.
          if ((await sorts.nth(i).evaluate((b) => b.closest('th').getAttribute('aria-sort'))) !== dir) await sorts.nth(i).click();
          same(await page.locator('#sessions th[aria-sort]').count(), 1, `columns marked as sorted after sorting by ${name}`);
          const values = (await page.locator(`#sessions tbody td:nth-child(${column})`).allTextContents()).map(value);
          must(values.length > 0 && values.every(Number.isFinite), `column ${name} has cells that are not numbers`);
          must(values.every((v, k) => !k || (dir === 'descending' ? values[k - 1] >= v : values[k - 1] <= v)), `column ${name} is not in ${dir} order: ${values.join(', ')}`);
        }
      }
    }],
    ['share card', async () => { await shareCard(page); }],
    ['keyboard: Tab through the page', async () => {
      const stops = await tabThrough(page);
      stats.stops = stops.length;
      must(stops.length >= 10, `Tab reached only ${stops.length} elements`);
      for (const id of ['theme-btn', 'share-btn', 'w-tokens', 'search', 'reset', 'chart']) must(stops.some((s) => s.id === id), `Tab never reaches #${id}`);
      must(stops.some((s) => s.skip), 'Tab never reaches the "Skip to the flame graph" link');
    }],
    ['keyboard: operate the chart', async () => {
      await page.focus('#chart');
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      same(await panelName(page), show(first), 'selection after ArrowDown from the root');
      same((await crumbs(page)).length, 1, 'zoom path length after moving the selection');
      await page.keyboard.press('Enter');
      same(await page.locator('#crumbs [aria-current]').textContent(), show(first), 'zoom after Enter');
      await page.keyboard.press('Escape');
      same((await crumbs(page)).length, 1, 'zoom path length after Escape');
      if (kids(root)[1]) {
        await page.keyboard.press('ArrowRight');
        same(await panelName(page), show(kids(root)[1]), 'selection after ArrowRight');
        await page.keyboard.press('ArrowLeft');
        same(await panelName(page), show(first), 'selection after ArrowLeft');
      }
      await page.keyboard.press('ArrowUp');
      same(await panelName(page), show(root), 'selection after ArrowUp');
      await settle(page);
    }],
    ['nothing overflows sideways', () => noSidewaysOverflow(page)],
    ...(vp.touch ? [['44px touch targets', () => touchTargets(page)]] : []),
  ]);
  await page.context().close();
  return `${trees.length} trees, ${stats.shown} of ${(data.insights || []).length} findings shown in the graph, ${stats.stops} tab stops`;
}

/** A report that is empty or odd must still load and survive the basic gestures. */
async function survive(browser, file, vp, expectGraph) {
  const { page, problems } = await openReport(browser, file, vp);
  await run(vp.name, problems, [
    ['load', async () => {
      same(await page.locator('#flame').isVisible(), expectGraph, 'flame graph visible');
      same(await page.locator('#empty').isVisible(), !expectGraph, 'empty-state message visible');
    }],
    ['theme', async () => { await page.click('#theme-btn'); await page.click('#theme-btn'); }],
    ['share card', async () => { await shareCard(page); }],
    ['chart gestures', async () => {
      if (!expectGraph) return;
      const box = await page.locator('#chart').boundingBox();
      for (const y of [12, box.height / 2, box.height - 8]) { await page.mouse.click(box.x + box.width * 0.3, box.y + y); await settle(page); }
      await page.fill('#search', 'e');
      await page.click('#w-tokens');
      await page.click('#w-cost');
      await page.focus('#chart');
      for (const key of ['Home', 'ArrowDown', 'ArrowDown', 'ArrowRight', 'Enter', 'ArrowLeft', 'ArrowUp', 'Escape', 'Escape']) await page.keyboard.press(key);
      await page.click('#reset');
      await settle(page);
      await labelRules(page, 'odd report');
    }],
    ['keyboard: Tab through the page', async () => { must((await tabThrough(page)).length >= 2, 'Tab reaches fewer than two elements'); }],
    ['nothing overflows sideways', () => noSidewaysOverflow(page)],
  ]);
  return page;
}

/** root > 10 > 10 > 10 > 4 = 5111 boxes, each level largest first with a long tail, like real data. */
function bigTree() {
  const cats = ['file', 'shell', 'baseline', 'memory', 'thinking', 'call', 'mcp', 'search', 'subagent', 'text'];
  const fans = [10, 10, 10, 4];
  let count = 0;
  const make = (depth, name, v, c) => {
    count++;
    const node = { n: name, v, t: v * 40000, c, k: { fresh: v * 0.15, carry: v * 0.7, rebuild: v * 0.05, output: v * 0.1 } };
    if (depth < fans.length) {
      const weights = Array.from({ length: fans[depth] }, (_, i) => 1 / (i + 1));
      const sum = weights.reduce((s, w) => s + w, 0);
      node.ch = weights.map((w, i) => make(depth + 1, [`Category ${i + 1}`, `tool-${i + 1}`, `src/module-${i + 1}/handler-${count}.ts`, `part ${i + 1}`][depth], (v * w) / sum, depth ? c : cats[i]));
    }
    return node;
  };
  const root = make(0, 'Total', 100, 'root');
  return { tree: { id: 'cause', label: 'What filled the context', root }, count };
}

/** Times full redraws of the chart at every zoom level, and the frames of an animated zoom. */
function timeChart(page) {
  return page.evaluate(async () => {
    const chart = document.getElementById('chart'), g = chart.getContext('2d');
    const key = (k) => chart.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    const redraws = [], frames = [];
    for (let level = 0; level < 5; level++) {
      for (let i = 0; i < 6; i++) {
        const t = performance.now();
        document.getElementById(i % 2 ? 'w-cost' : 'w-tokens').click(); // one full synchronous redraw
        g.getImageData(0, 0, 1, 1); // the pixels, not only the drawing calls
        redraws.push(performance.now() - t);
      }
      // Select the first child and zoom into it: 220 ms of animation, one redraw per frame.
      key('ArrowDown');
      key('Enter');
      let last = performance.now();
      const end = last + 300;
      while (last < end) {
        const now = await new Promise((done) => requestAnimationFrame(() => { g.getImageData(0, 0, 1, 1); done(performance.now()); }));
        frames.push(now - last);
        last = now;
      }
      await wait(50);
    }
    const round = (v) => Math.round(v * 10) / 10;
    const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
    return { redrawMedian: round(median(redraws)), redrawMax: round(Math.max(...redraws)), frameMedian: round(median(frames)), frameMax: round(Math.max(...frames)), redraws: redraws.length, frames: frames.length };
  });
}

async function oddReports(browser, data) {
  const { renderReport } = await import('../src/report.js');
  const dir = mkdtempSync(join(tmpdir(), 'tokenflame-qa-'));
  const write = (name, reportData) => { const file = join(dir, name + '.html'); writeFileSync(file, renderReport(reportData)); return file; };
  const none = { ...data, totals: { ...data.totals, cost: 0, requests: 0, sessions: 0, costByKind: SMALL, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, avoidableCost: 0, avoidableShare: 0 }, trees: [], insights: [], sessions: [], days: [], limits: [], warnings: [] };
  const one = { ...data, trees: [{ id: 'cause', label: 'What filled the context', root: { n: 'Total', v: +data.totals?.cost || 1, t: 1000, c: 'root', k: data.totals?.costByKind || SMALL } }], insights: [] };
  const big = bigTree();
  const lines = [];
  try {
    for (const vp of VIEWPORTS) {
      for (const [name, reportData, graph] of [['no requests', none, false], ['one node', one, true], [`${big.count} nodes`, { ...data, trees: [big.tree], insights: [] }, true]]) {
        const where = { ...vp, name: `${name}, ${vp.name}` };
        const page = await survive(browser, write(name.replace(/\W+/g, '-'), reportData), where, graph);
        if (reportData.trees[0] === big.tree) {
          const t = await timeChart(page);
          lines.push(`${name} at ${vp.name}: full redraw ${t.redrawMedian} ms median, ${t.redrawMax} ms worst of ${t.redraws}; animated zoom ${t.frameMedian} ms per frame median, ${t.frameMax} ms worst of ${t.frames}`);
          must(t.redrawMax < 100 && t.frameMax < 100, `[${where.name}] chart speed: a frame took ${Math.max(t.redrawMax, t.frameMax)} ms, the limit is 100 ms`);
        }
        await page.context().close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return lines;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/qa-report.js <report.html>');
    process.exit(2);
  }
  const browser = await openBrowser();
  try {
    const data = readData(file);
    for (const vp of VIEWPORTS) console.log(`ok ${vp.name}: ${await exercise(browser, file, data, vp)}`);
    const lines = await oddReports(browser, data);
    console.log('ok odd reports (no requests, one node, big tree) at both sizes: no errors');
    for (const line of lines) console.log(`  ${line}`);
  } catch (err) {
    console.error(`FAILED ${file} ${err instanceof Failure ? err.message : err.stack}`);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}
