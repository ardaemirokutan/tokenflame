// Renders ReportData (docs/DATA-MODEL.md section 6) into one self-contained HTML document.
import { readFileSync } from 'node:fs';
import { DICTS } from './i18n/index.js';

const part = (name) => readFileSync(new URL(`./report/${name}`, import.meta.url), 'utf8');
let parts;

// The page's own strings in every language, so it can switch without reloading.
const PAGE_KEY = /^(r|cat|tree|node)\.|^(pct|cli\.priceNote)$/;
const pageStrings = () =>
  Object.fromEntries(Object.entries(DICTS).map(([lang, d]) => [lang, Object.fromEntries(Object.entries(d).filter(([k]) => PAGE_KEY.test(k)))]));

/**
 * JSON for a <script type="application/json"> block. Data strings are untrusted (paths, commands,
 * prompt snippets): with every '<' escaped none of them can close the script tag or open a comment.
 * U+2028/2029 are escaped because older JavaScript parsers treat them as line breaks.
 */
export function embedJson(data) {
  return JSON.stringify(data ?? null)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * @param {object} reportData ReportData
 * @returns {string} HTML document that loads nothing from the network
 */
export function renderReport(reportData) {
  parts ??= { html: part('template.html'), css: part('style.css'), js: part('app.js') };
  // Function replacers: a '$&' inside the CSS, the script or the data must not be read as a pattern.
  // The data goes in last so that nothing inside it is ever searched for a placeholder.
  // Without JavaScript the page cannot switch language, so these two are written in the data's language.
  const lang = DICTS[reportData?.meta?.lang] ? reportData.meta.lang : 'en';
  return parts.html
    .replace('<html lang="en">', () => `<html lang="${lang}">`)
    .replace('__TF_NOSCRIPT__', () => DICTS[lang]['r.noscript'])
    .replace('/*__TF_STYLE__*/', () => parts.css)
    .replace('/*__TF_APP__*/', () => parts.js)
    .replace('__TF_I18N__', () => embedJson(pageStrings()))
    .replace('__TF_DATA__', () => embedJson(reportData));
}
