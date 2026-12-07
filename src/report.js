// Renders ReportData (docs/DATA-MODEL.md section 6) into one self-contained HTML document.
import { readFileSync } from 'node:fs';

const part = (name) => readFileSync(new URL(`./report/${name}`, import.meta.url), 'utf8');
let parts;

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
  return parts.html
    .replace('/*__TF_STYLE__*/', () => parts.css)
    .replace('/*__TF_APP__*/', () => parts.js)
    .replace('__TF_DATA__', () => embedJson(reportData));
}
