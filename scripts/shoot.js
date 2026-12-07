#!/usr/bin/env node
// Dev tool, not shipped: screenshots a rendered report with headless Chromium (Playwright).
//   node scripts/shoot.js <report.html> <out-dir>
// Playwright is not a dependency of this repo. It is loaded from PLAYWRIGHT_PATH (the package
// directory) or from the global npm root. Exits 1 on any console error, page error, dialog or
// network request: a report must be silent and self-contained.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [file, outDir] = process.argv.slice(2);
if (!file || !outDir) {
  console.error('usage: node scripts/shoot.js <report.html> <out-dir>');
  process.exit(2);
}

function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_PATH) candidates.push(process.env.PLAYWRIGHT_PATH);
  try {
    const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
    candidates.push(join(root, 'playwright'), join(root, '@playwright/test/node_modules/playwright'), join(root, '@playwright/mcp/node_modules/playwright'));
  } catch { /* no npm: PLAYWRIGHT_PATH is the only way */ }
  const require = createRequire(import.meta.url);
  for (const dir of candidates) {
    try { return require(dir); } catch { /* try the next place */ }
  }
  throw new Error(`Playwright not found. Looked in:\n  ${candidates.join('\n  ')}\nSet PLAYWRIGHT_PATH to the playwright package directory.`);
}

async function launch(chromium) {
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

const { chromium } = loadPlaywright();
const browser = await launch(chromium);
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
await page.context().close();
await browser.close();

if (problems.length) {
  console.error(`FAILED: ${problems.length} problem(s) while rendering ${file}\n  ${[...new Set(problems)].join('\n  ')}`);
  process.exit(1);
}
console.log(`ok: no console errors, no dialogs, no network requests. Screenshots in ${resolve(outDir)}:`);
for (const name of readdirSync(outDir).filter((n) => n.endsWith('.png')).sort()) console.log(`  ${join(resolve(outDir), name)}`);
