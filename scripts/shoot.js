#!/usr/bin/env node
// Dev tool, not shipped: screenshots a rendered report with headless Chromium (Playwright).
//   node scripts/shoot.js <report.html> <out-dir>
// Playwright is not a dependency of this repo: see openBrowser() in scripts/qa-report.js.
// Exits 1 on any console error, page error, dialog or network request: a report must be silent
// and self-contained.
import { mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openBrowser } from './qa-report.js';

const [file, outDir] = process.argv.slice(2);
if (!file || !outDir) {
  console.error('usage: node scripts/shoot.js <report.html> <out-dir>');
  process.exit(2);
}

const browser = await openBrowser();
const url = pathToFileURL(resolve(file)).href;
const problems = [];
mkdirSync(outDir, { recursive: true });
const shot = (name) => join(outDir, name);

async function open(viewport, deviceScaleFactor, mobile = false) {
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme: 'dark', isMobile: mobile, hasTouch: mobile, acceptDownloads: true });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('dialog', (d) => { problems.push(`dialog opened: ${d.message()}`); d.dismiss(); });
  page.on('request', (r) => { if (!/^(file|data|blob):/.test(r.url())) problems.push(`network request: ${r.url()}`); });
  await page.goto(url);
  await page.waitForTimeout(150);
  return page;
}

// Desktop: the first screen at 2x (the README picture), then the whole page and its sections at 1x.
let page = await open({ width: 1440, height: 900 }, 2);
await page.screenshot({ path: shot('desktop-fold.png') });
const hasGraph = await page.locator('#flame').isVisible();
if (hasGraph) {
  const box = await page.locator('#chart').boundingBox();
  await page.mouse.click(box.x + box.width * 0.12, box.y + 60);
  await page.waitForTimeout(450);
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height - 20);
  await page.waitForTimeout(100);
  await page.screenshot({ path: shot('desktop-zoom.png') });
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await page.waitForTimeout(450);
}
await page.click('#theme-btn');
await page.waitForTimeout(100);
await page.screenshot({ path: shot('desktop-light.png') });
await page.context().close();

page = await open({ width: 1440, height: 900 }, 1);
await page.click('#theme-btn');
await page.screenshot({ path: shot('desktop-light-full.png'), fullPage: true });
await page.context().close();

page = await open({ width: 1440, height: 900 }, 1);
await page.screenshot({ path: shot('desktop-full.png'), fullPage: true });
for (const id of ['fixes', 'trends', 'sessions-block']) {
  if (await page.locator('#' + id).isVisible()) await page.locator('#' + id).screenshot({ path: shot(`desktop-${id.replace('-block', '')}.png`) });
}
const [download] = await Promise.all([page.waitForEvent('download'), page.click('#share-btn')]);
await download.saveAs(shot('share-card.png'));
await page.context().close();

page = await open({ width: 390, height: 844 }, 2, true);
await page.screenshot({ path: shot('mobile-fold.png') });
await page.screenshot({ path: shot('mobile-full.png'), fullPage: true });
if (hasGraph) {
  // A tap zooms; the selection panel is the next thing under the chart.
  await page.evaluate(() => document.getElementById('crumbs').scrollIntoView());
  const box = await page.locator('#chart').boundingBox();
  await page.touchscreen.tap(box.x + box.width * 0.4, box.y + 60);
  await page.waitForTimeout(450);
  await page.screenshot({ path: shot('mobile-zoom.png') });
}
await page.context().close();
await browser.close();

if (problems.length) {
  console.error(`FAILED: ${problems.length} problem(s) while rendering ${file}\n  ${[...new Set(problems)].join('\n  ')}`);
  process.exit(1);
}
console.log(`ok: no console errors, no dialogs, no network requests. Screenshots in ${resolve(outDir)}:`);
for (const name of readdirSync(outDir).filter((n) => n.endsWith('.png')).sort()) console.log(`  ${join(resolve(outDir), name)}`);
