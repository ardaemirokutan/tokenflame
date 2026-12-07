#!/usr/bin/env node
// Dev tool, not shipped: makes the README pictures from a rendered demo report (dark theme).
//   node bin/tokenflame.js --demo --no-open --out /tmp/tf/demo.html
//   node scripts/record-demo.js /tmp/tf/demo.html docs/assets
// Writes hero.png (1440x900 at 2x, above the fold), fixes.png (the first four findings, 1440 wide
// at 2x), share-card.png (the card the page itself downloads) and demo.gif (1200 px wide, about
// ten seconds: hover, two zooms, the selection panel, one "Show in graph").
// Needs Playwright (see openBrowser() in scripts/qa-report.js) and ffmpeg on the PATH.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boxPoint, locate, openBrowser, readData } from './qa-report.js';

const [file, outDir] = process.argv.slice(2);
if (!file || !outDir) {
  console.error('usage: node scripts/record-demo.js <report.html> <out-dir>');
  process.exit(2);
}
const FPS = 15, GIF_W = 1200, GIF_H = 760, GIF_LIMIT = 4 * 1024 * 1024;
const data = readData(file);
const url = pathToFileURL(resolve(file)).href;
const out = (name) => join(outDir, name);
mkdirSync(outDir, { recursive: true });
const browser = await openBrowser();

async function open(viewport, deviceScaleFactor) {
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme: 'dark', acceptDownloads: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => { throw e; });
  await page.goto(url);
  await page.waitForTimeout(200);
  return page;
}

// ---- stills -----------------------------------------------------------------------------------
let page = await open({ width: 1440, height: 900 }, 2);
await page.screenshot({ path: out('hero.png') });

const fixes = await page.evaluate(() => {
  const top = document.getElementById('fixes').getBoundingClientRect().top + scrollY;
  const items = document.querySelectorAll('#insights .insight');
  const last = items[Math.min(4, items.length) - 1];
  return last ? { top, bottom: last.getBoundingClientRect().bottom + scrollY } : null;
});
if (!fixes) throw new Error('the report has no findings: fixes.png cannot be made');
// The section's own top padding is 56px; half of it is enough air above the heading.
await page.screenshot({ path: out('fixes.png'), fullPage: true, clip: { x: 0, y: fixes.top + 28, width: 1440, height: fixes.bottom - fixes.top - 28 + 1 } });

const [download] = await Promise.all([page.waitForEvent('download'), page.click('#share-btn')]);
await download.saveAs(out('share-card.png'));
await page.context().close();

// ---- demo.gif ---------------------------------------------------------------------------------
page = await open({ width: GIF_W, height: GIF_H }, 1);
const cause = (data.trees || []).find((t) => t.id === 'cause');
if (!cause) throw new Error('the report has no "cause" tree: demo.gif cannot be made');
const root = cause.root;
const FILE = ['File reads & edits'], READ = ['File reads & edits', 'Read'];
for (const path of [FILE, READ]) {
  if (locate(root, path).depth !== path.length) throw new Error(`the demo data has no box "${path.join(' > ')}"`);
}
// The finding to follow: the cold-cache one when it can be shown in the graph, else the oversized
// tool results, else the first that has the button.
const insights = (data.insights || []).filter((x) => x && typeof x === 'object');
const canShow = (x) => (data.trees || []).some((t) => t.id === x.focus?.tree);
const finding = ['idle-rebuilds', 'heavy-results'].map((id) => insights.find((x) => x.id === id && canShow(x))).find(Boolean) || insights.find(canShow);
if (!finding) throw new Error('no finding has a "Show in graph" button');

// A drawn pointer and click ring, in the recording only: headless Chromium paints no cursor.
await page.evaluate(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const make = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
  const layer = make('svg', { width: 64, height: 64, viewBox: '-32 -32 64 64' });
  layer.style.cssText = 'position:fixed;left:-32px;top:-32px;z-index:2147483647;pointer-events:none;overflow:visible';
  const ring = make('circle', { r: 15, fill: 'rgba(255,255,255,.25)', stroke: '#fff', 'stroke-width': 2, visibility: 'hidden' });
  const arrow = make('path', { d: 'M0 0V17.5L4.6 13.4L7.9 20.9L10.6 19.7L7.4 12.4H13.4Z', fill: '#fff', stroke: '#16110e', 'stroke-width': 1.3, 'stroke-linejoin': 'round' });
  layer.append(ring, arrow);
  document.documentElement.append(layer);
  window.__pointer = (x, y, down) => {
    layer.style.transform = `translate(${x}px,${y}px)`;
    ring.setAttribute('visibility', down ? 'visible' : 'hidden');
  };
});

const frames = mkdtempSync(join(tmpdir(), 'tokenflame-demo-'));
let count = 0, at = { x: GIF_W - 150, y: GIF_H - 90 };
const frame = async (repeat = 1) => {
  const png = await page.screenshot();
  for (let i = 0; i < repeat; i++) writeFileSync(join(frames, `f${String(count++).padStart(4, '0')}.png`), png);
};
const hold = (seconds) => frame(Math.round(seconds * FPS));
const point = async (x, y, down = false) => {
  at = { x, y };
  await page.mouse.move(x, y);
  await page.evaluate(([px, py, d]) => window.__pointer(px, py, d), [x, y, down]);
};
const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);
const glide = async (to, seconds) => {
  const from = at, n = Math.max(1, Math.round(seconds * FPS));
  for (let i = 1; i <= n; i++) {
    await point(from.x + (to.x - from.x) * ease(i / n), from.y + (to.y - from.y) * ease(i / n));
    await frame();
  }
};
const click = async () => {
  await point(at.x, at.y, true);
  await frame(2);
  await page.mouse.click(at.x, at.y);
  await point(at.x, at.y);
};
/** Frames taken as fast as they come while the page animates on its own clock (zoom, smooth scroll). */
const watch = async (n) => { for (let i = 0; i < n; i++) await frame(); };
const scrollPage = async (y, seconds) => {
  const from = await page.evaluate(() => scrollY), n = Math.round(seconds * FPS);
  for (let i = 1; i <= n; i++) {
    await page.evaluate((top) => scrollTo(0, top), from + (y - from) * ease(i / n));
    await frame();
  }
};

await point(at.x, at.y);
await hold(0.7); // the page as loaded
// Over the two widest boxes: the tooltip follows.
await glide(await boxPoint(page, root, [root.ch[0].n]), 0.6);
await hold(0.6);
await glide(await boxPoint(page, root, FILE), 0.55);
await hold(0.45);
// Zoom into "File reads & edits", then into Read.
await click();
await watch(6);
await point(at.x + 1, at.y); // the box under the pointer changed: refresh the tooltip
await hold(0.4);
await glide(await boxPoint(page, root, READ, FILE), 0.5);
await hold(0.3);
await click();
await watch(6);
// Out of the chart, so the tooltip goes and the selection panel has the stage.
const panel = await page.locator('#panel').boundingBox();
await glide({ x: panel.x + 60, y: panel.y + panel.height + 28 }, 0.5);
await hold(1.1);
// Down to the findings, and "Show in graph" on one of them.
const card = page.locator('#insights .insight').nth(insights.indexOf(finding));
const cardTop = await card.evaluate((e) => e.getBoundingClientRect().top + scrollY);
await scrollPage(Math.max(0, cardTop - GIF_H * 0.42), 0.7);
const button = await card.locator('button', { hasText: 'Show in graph' }).boundingBox();
await glide({ x: button.x + button.width / 2, y: button.y + button.height / 2 }, 0.5);
await hold(0.4);
await click();
await watch(9); // the page scrolls back up to the chart, zoomed to the finding's box
await page.waitForTimeout(500);
await hold(1.3);
await page.context().close();
await browser.close();

// Two passes: a palette made for these frames, then the GIF. No dithering: flat UI colours stay
// flat and compress far better.
const gif = out('demo.gif');
try {
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(frames, 'f%04d.png'),
    '-vf', 'split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', gif]);
} finally {
  rmSync(frames, { recursive: true, force: true });
}

const size = (name) => statSync(out(name)).size;
console.log(`demo.gif: ${count} frames at ${FPS} fps = ${(count / FPS).toFixed(1)} s, ${GIF_W}x${GIF_H}, ends on "Show in graph" of finding ${insights.indexOf(finding) + 1} (${finding.id})`);
for (const name of ['hero.png', 'fixes.png', 'share-card.png', 'demo.gif']) console.log(`  ${out(name)}  ${(size(name) / 1024).toFixed(0)} KB`);
if (size('demo.gif') > GIF_LIMIT) {
  console.error(`FAILED: demo.gif is ${(size('demo.gif') / 1048576).toFixed(2)} MB, the limit is 4 MB`);
  process.exit(1);
}
