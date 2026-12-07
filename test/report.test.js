import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { embedJson, renderReport } from '../src/report.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sample = JSON.parse(read('./fixtures/report-data.sample.json'));
const appJs = read('../src/report/app.js');
const styleCss = read('../src/report/style.css');
const template = read('../src/report/template.html');

/** The raw text and the parsed value of the embedded data block. */
function dataBlock(html) {
  const m = html.match(/<script type="application\/json" id="tf-data">([\s\S]*?)<\/script>/);
  assert.ok(m, 'data block present');
  return { raw: m[1], value: JSON.parse(m[1]) };
}

test('renderReport returns one HTML document that contains the data', () => {
  const html = renderReport(sample);
  assert.match(html, /^<!doctype html>/);
  assert.equal(html.match(/<html[\s>]/g).length, 1);
  assert.ok(html.trimEnd().endsWith('</html>'));
  assert.deepEqual(dataBlock(html).value, sample);
  // Style and script are inlined, no placeholder is left behind.
  assert.ok(html.includes(styleCss));
  assert.ok(html.includes(appJs));
  assert.ok(!/__TF_(STYLE|APP|DATA)__/.test(html.replace(appJs, '').replace(styleCss, '')));
});

test('no data string can close the script tag or start markup', () => {
  const evil = structuredClone(sample);
  evil.trees[0].root.ch[0].n = '</script><script>alert(1)</script>';
  evil.trees[0].root.ch[1].n = '<img src=x onerror=alert(1)>';
  evil.sessions[0].title = '<!-- <script> \u2028 \u2029 ]]>';
  evil.warnings = ['</SCRIPT >', '$& $1 $` /*__TF_APP__*/ __TF_DATA__'];
  const html = renderReport(evil);
  const { raw, value } = dataBlock(html);
  assert.ok(!raw.includes('<'), 'no raw < inside the data block');
  assert.ok(!/[\u2028\u2029]/.test(raw), 'line separators are escaped');
  assert.ok(raw.includes('\\u003c/script>'));
  assert.deepEqual(value, evil, 'the data survives the escaping unchanged');
  // Exactly the four script tags of the template: theme, page strings, data, app.
  assert.equal(html.match(/<script[\s>]/g).length - appJs.split(/<script[\s>]/).length + 1, 4);
  assert.equal(html.split(appJs).length, 2, 'the app script appears once, the data did not inject a second copy');
});

test('embedJson escapes every < and both line separators', () => {
  assert.equal(embedJson({ a: '<b>\u2028\u2029' }), '{"a":"\\u003cb>\\u2028\\u2029"}');
  assert.equal(embedJson(undefined), 'null');
});

test('the sample data carries the injection probes the page must render as text', () => {
  const text = JSON.stringify(sample);
  assert.ok(text.includes('<img src=x onerror=alert(1)>'));
  assert.ok(text.includes('</script><script>alert(2)</script>'));
});

test('the document loads nothing from the network', () => {
  const html = renderReport(sample);
  const withoutData = html.replace(dataBlock(html).raw, '');
  assert.ok(!/\b(?:src|href|action|poster|data|srcset)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(withoutData), 'no remote src/href');
  assert.ok(!/<(?:link|img|iframe|object|embed|audio|video|source)\b/i.test(withoutData), 'no tag that fetches a resource');
  assert.ok(!/<script[^>]*\ssrc\s*=/i.test(withoutData), 'no external script');
  assert.ok(!/@import|url\(/i.test(styleCss), 'the stylesheet references no file and no font');
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|new Image|importScripts|import\s*\(/.test(appJs), 'the page script makes no request');
});

test('the template has a strict Content-Security-Policy', () => {
  const m = template.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(m, 'CSP meta tag present');
  const policy = Object.fromEntries(m[1].split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values.join(' ')]));
  assert.equal(policy['default-src'], "'none'");
  assert.equal(policy['script-src'], "'unsafe-inline'");
  assert.equal(policy['style-src'], "'unsafe-inline'");
  assert.equal(policy['img-src'], 'data: blob:');
  assert.equal(policy['base-uri'], "'none'");
  assert.ok(!/https?:|\*|unsafe-eval/.test(m[1]), 'no remote origin, wildcard or eval');
  assert.ok(template.indexOf(m[0]) < template.indexOf('<script'), 'the policy precedes every script');
});

test('the page script inserts data as text only', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|setAttribute\(\s*['"]on|DOMParser|srcdoc/.test(appJs));
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'app.js' }), 'app.js parses');
  assert.ok(!/<\/script/i.test(appJs), 'the script cannot end its own tag');
  assert.ok(!/<\/style/i.test(styleCss), 'the stylesheet cannot end its own tag');
});

test('design tokens are defined once, at the top of the stylesheet', () => {
  const rootEnd = styleCss.indexOf('}', styleCss.indexOf(':root {'));
  const tokens = styleCss.slice(0, rootEnd);
  for (const name of ['--font-ui', '--fs-2', '--s4', '--bg', '--text', '--accent', '--k-carry', '--cat-file']) assert.ok(tokens.includes(name + ':'), `${name} is a token`);
  // Outside the two token blocks no raw colour is allowed: everything goes through a custom property.
  const lightEnd = styleCss.indexOf('}', styleCss.indexOf(':root[data-theme="light"] {'));
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(styleCss.slice(lightEnd)), 'no hex colour below the token blocks');
});

test('renders with empty trees, zero requests and missing parts', () => {
  const empty = { ...sample, totals: { ...sample.totals, cost: 0, requests: 0 }, trees: [], insights: [], sessions: [], days: [], limits: [], warnings: [] };
  assert.deepEqual(dataBlock(renderReport(empty)).value, empty);
  for (const odd of [{}, { trees: [{ id: 'cause', label: 'x', root: { n: 'only', v: 0, t: 0, c: 'root', k: {} } }] }, null, undefined]) {
    const html = renderReport(odd);
    assert.deepEqual(dataBlock(html).value, odd ?? null);
    assert.ok(html.includes('id="empty"'), 'the empty-state block ships with every report');
  }
});

test('the sample fixture follows the ReportData contract', () => {
  assert.deepEqual(sample.trees.map((t) => t.id), ['cause', 'session', 'model']);
  let nodes = 0;
  const check = (node) => {
    nodes++;
    assert.equal(typeof node.n, 'string');
    assert.equal(typeof node.c, 'string');
    for (const kind of ['fresh', 'carry', 'rebuild', 'output']) assert.equal(typeof node.k[kind], 'number');
    if (!node.ch) return;
    assert.ok(node.ch.length <= 61, 'children are folded');
    assert.ok(Math.abs(node.ch.reduce((s, c) => s + c.v, 0) - node.v) < 1e-6, `children of ${node.n} add up to it`);
    for (let i = 1; i < node.ch.length; i++) if (!/^\(\d+ more\)$/.test(node.ch[i].n)) assert.ok(node.ch[i - 1].v >= node.ch[i].v, 'largest first');
    node.ch.forEach(check);
  };
  for (const tree of sample.trees) {
    check(tree.root);
    assert.ok(Math.abs(tree.root.v - sample.totals.cost) < 1e-6, `${tree.id} root equals the total cost`);
  }
  assert.ok(nodes > 600 && nodes < 3000, `a few hundred nodes per tree (${nodes} in total)`);
  assert.ok(sample.insights.length >= 6);
  for (let i = 1; i < sample.insights.length; i++) assert.ok(sample.insights[i - 1].savings >= sample.insights[i].savings);
  assert.equal(sample.sessions.length, 20);
  for (let i = 1; i < sample.sessions.length; i++) assert.ok(sample.sessions[i - 1].cost >= sample.sessions[i].cost);
  assert.equal(sample.days.length, 7);
  assert.ok(sample.limits.length > 10);
  assert.equal(Object.keys(sample.cats).length, 18);
  assert.ok(sample.totals.avoidableShare > 0 && sample.totals.avoidableShare <= 1);
  assert.equal(sample.meta.demo, true);
  // Fictional data only: every path lives under the made-up /home/dev/acme-* projects.
  for (const s of sample.sessions) assert.match(s.project, /^\/home\/dev\/acme-/);
});
