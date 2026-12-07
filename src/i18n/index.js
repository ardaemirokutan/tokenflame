// One dictionary per language and a tiny lookup. No dependency, no plural engine: a key ending in
// '#1' is used instead of the plain key when vars.n is 1 and the language has one.
import en from './en.js';
import tr from './tr.js';

export const DICTS = { en, tr };
export const LANGS = Object.keys(DICTS);

/**
 * Language from the environment: the first set of LC_ALL, LC_MESSAGES, LANG (POSIX order), else the
 * runtime locale (what Windows and macOS report). Turkish when it starts with "tr", otherwise English.
 */
export function detectLang(env = process.env, locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  const posix = env.LC_ALL || env.LC_MESSAGES || env.LANG;
  return /^tr([_.@-]|$)/i.test(posix || locale || '') ? 'tr' : 'en';
}

/** Fill {name} placeholders; an unknown placeholder is left as it is. */
export const fill = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s);

/** @returns {(key: string, vars?: object) => string} */
export function translator(lang = 'en') {
  const d = DICTS[lang] ?? en;
  return (key, vars) => {
    const s = (vars?.n === 1 && d[key + '#1']) || d[key] || (vars?.n === 1 && en[key + '#1']) || en[key] || key;
    return fill(s, vars);
  };
}
