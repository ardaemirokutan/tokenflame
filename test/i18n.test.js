import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DICTS, detectLang, translator } from '../src/i18n/index.js';
import { main, openCommand, parseArgs } from '../src/cli.js';
import { renderSummary } from '../src/term.js';

process.env.LC_ALL = 'C';
const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('every English key exists in Turkish, with the same placeholders', () => {
  const { en, tr } = DICTS;
  // '#1' keys are the English singular; Turkish has one form after a number.
  const missing = Object.keys(en).filter((k) => !k.endsWith('#1') && !(k in tr));
  assert.deepEqual(missing, [], 'keys missing in tr.js');
  assert.deepEqual(Object.keys(tr).filter((k) => !(k in en)), [], 'keys only in tr.js');
  for (const k of Object.keys(tr)) assert.deepEqual(placeholders(tr[k]), placeholders(en[k]), `placeholders of ${k}`);
  for (const [lang, d] of Object.entries(DICTS)) {
    for (const [k, v] of Object.entries(d)) assert.ok(!/\p{Extended_Pictographic}/u.test(v), `emoji in ${lang} ${k}`);
  }
});

test('detectLang: POSIX variables first, then the runtime locale, English otherwise', () => {
  assert.equal(detectLang({ LANG: 'tr_TR.UTF-8' }, 'en-US'), 'tr');
  assert.equal(detectLang({ LC_ALL: 'C', LANG: 'tr_TR.UTF-8' }, 'tr-TR'), 'en', 'LC_ALL wins');
  assert.equal(detectLang({ LC_MESSAGES: 'tr_TR' }, 'en-US'), 'tr');
  assert.equal(detectLang({}, 'tr-TR'), 'tr');
  assert.equal(detectLang({}, 'en-GB'), 'en');
  assert.equal(detectLang({ LANG: 'tt_RU' }, 'tr-TR'), 'en', 'a code that only starts with t is not Turkish');
});

test('translator fills placeholders and picks the singular only where a language has one', () => {
  assert.equal(translator('en')('n.request', { n: 1 }), '1 request');
  assert.equal(translator('en')('n.request', { n: 2 }), '2 requests');
  assert.equal(translator('tr')('n.request', { n: 1 }), '1 istek');
  assert.equal(translator('xx')('n.request', { n: 3 }), '3 requests', 'unknown language falls back to English');
});

test('--lang tr: Turkish summary with Turkish number formats, English stays the default', async () => {
  let out = '';
  const io = { out: { write: (s) => (out += s) }, err: { write: () => {} } };
  assert.equal(await main(['--demo', '--findings', '--lang', 'tr'], io), 0);
  const tr = JSON.parse(out);
  assert.equal(tr.meta.lang, 'tr');
  assert.equal(tr.cats.baseline.label, 'Sistem promptu ve araç tanımları');
  const summary = renderSummary(tr);
  assert.match(summary, /\$51,87 API karşılığı/);
  assert.match(summary, /Nereye gitti/);
  assert.match(summary, /%27\s+\$13,92\s+Sistem promptu/);
  out = '';
  assert.equal(await main(['--demo', '--findings'], io), 0);
  assert.equal(JSON.parse(out).meta.lang, 'en');
  assert.throws(() => parseArgs(['--lang', 'de']), /--lang must be en or tr/);
});

test('the HTML report carries the findings in both languages; --json does not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokenflame-i18n-'));
  try {
    const file = join(dir, 'r.html');
    const io = { out: { write: () => {} }, err: { write: () => {} } };
    assert.equal(await main(['--demo', '--no-open', '--lang', 'tr', '--out', file], io), 0);
    const html = await readFile(file, 'utf8');
    assert.match(html, /^<!doctype html>\s*<html lang="tr">/i);
    const data = JSON.parse(html.match(/<script type="application\/json" id="tf-data">(.*?)<\/script>/s)[1]);
    assert.deepEqual(Object.keys(data.insightsByLang), ['en', 'tr']);
    assert.deepEqual(data.insightsByLang.en.map((i) => i.id), data.insightsByLang.tr.map((i) => i.id));
    assert.deepEqual(data.insightsByLang.en.map((i) => i.focus), data.insightsByLang.tr.map((i) => i.focus), 'focus paths do not depend on the language');
    assert.notEqual(data.insightsByLang.en[0].title, data.insightsByLang.tr[0].title);
    const strings = JSON.parse(html.match(/<script type="application\/json" id="tf-i18n">(.*?)<\/script>/s)[1]);
    assert.ok(strings.tr['r.fixesH'] && strings.en['r.fixesH']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('openCommand opens a file in the default browser without a shell', () => {
  assert.deepEqual(openCommand('/x/a b&c.html', 'linux'), ['xdg-open', ['/x/a b&c.html']]);
  assert.deepEqual(openCommand('/x/r.html', 'darwin'), ['open', ['/x/r.html']]);
  const [cmd, args] = openCommand('C:\\Users\\A B\\r,1.html', 'win32');
  assert.equal(cmd, 'rundll32.exe');
  assert.equal(args[0], 'url.dll,FileProtocolHandler');
  assert.match(args[1], /^file:\/\/\/.*%20/, 'a file URL: no space for Windows argument quoting to wrap');
});
