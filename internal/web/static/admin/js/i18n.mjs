// The admin page's interface language: the catalogues, the one in use, and the
// lookup. Text is looked up where it is used, never when a module loads, so
// that the page can choose the language before it draws anything.
import zhHant from './i18n/zh-Hant.mjs';
import en from './i18n/en.mjs';
import ja from './i18n/ja.mjs';

const CATALOGUES = { 'zh-Hant': zhHant, en, ja };
export const LANGUAGES = Object.keys(CATALOGUES);
export const DEFAULT_LANGUAGE = 'zh-Hant';

let current = DEFAULT_LANGUAGE;

export function language() {
  return current;
}

export function setLanguage(code) {
  if (!Object.hasOwn(CATALOGUES, code)) throw new Error(`unknown interface language: ${code}`);
  current = code;
}

// The text for key in the language in use. A key is a string, or a function
// of the values the sentence takes. A key the catalogue lacks throws.
export function t(key, ...args) {
  const catalogue = CATALOGUES[current];
  if (!Object.hasOwn(catalogue, key)) throw new Error(`no text for key "${key}" in ${current}`);
  const text = catalogue[key];
  return typeof text === 'function' ? text(...args) : text;
}

// Whether the catalogue in use has a text for key: for a key built from a code
// that the catalogue may not know (t would throw).
export function hasText(key) {
  return Object.hasOwn(CATALOGUES[current], key);
}

// The texts for key in every language, the one in use first. What a stream
// writes in its own labels does not follow the interface language.
export function inEveryLanguage(key) {
  return [current, ...LANGUAGES.filter(code => code !== current)].map(code => {
    if (!Object.hasOwn(CATALOGUES[code], key)) throw new Error(`no text for key "${key}" in ${code}`);
    return CATALOGUES[code][key];
  });
}

// The page's markup carries keys: data-t="key" for an element's text and
// data-t-<attribute>="key" for an attribute that holds text (aria-label,
// title ...). This writes the words of the language in use into root.
export function fillTexts(root) {
  for (const el of root.querySelectorAll('*')) {
    for (const name of el.getAttributeNames()) {
      if (name === 'data-t') el.textContent = t(el.getAttribute(name));
      else if (name.startsWith('data-t-')) el.setAttribute(name.slice('data-t-'.length), t(el.getAttribute(name)));
    }
  }
}
