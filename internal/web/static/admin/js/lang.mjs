// Which language the admin page speaks. Pure rules, no DOM: the page gives it the
// address's query, what the browser kept, and the browser's languages.

// The one preference the admin page writes and the player only reads.
export const STORAGE_KEY = 'sluice.lang';
const CODES = { 'zh-hant': 'zh-Hant', en: 'en', ja: 'ja' };

// A value that names one of the three languages, in its own spelling, or null.
// Only CODES' own entries count: "constructor" names no language.
function exact(value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return Object.hasOwn(CODES, key) ? CODES[key] : null;
}

// What the browser's own languages say: the first one that is Chinese
// (Simplified too), Japanese or English decides; none of them means English.
function fromBrowser(languages) {
  for (const tag of Array.isArray(languages) ? languages : []) {
    const base = String(tag).trim().toLowerCase().split(/[-_]/)[0];
    if (base === 'zh') return 'zh-Hant';
    if (base === 'ja') return 'ja';
    if (base === 'en') return 'en';
  }
  return 'en';
}

// A valid ?lang= value, else the stored preference, else the browser's
// languages. An invalid query or stored value is ignored.
export function pickLanguage({ query, stored, browser } = {}) {
  return exact(query) || exact(stored) || fromBrowser(browser);
}

// pickLanguage for a page: search is location.search, storage is
// localStorage or null (reading it may throw, and then nothing is stored),
// languages is navigator.languages.
export function languageForPage({ search, storage, languages }) {
  let query = null, stored = null;
  try { query = new URLSearchParams(search || '').get('lang'); } catch (_) { /* no query */ }
  try { stored = storage ? storage.getItem(STORAGE_KEY) : null; } catch (_) { /* no preference */ }
  return pickLanguage({ query, stored, browser: languages ? [...languages] : [] });
}

// What choosing a language in the switch does. current is the language the
// page is in, href its address, stored whether the choice was written to the
// browser's storage (the caller writes it only for another language). Another
// language reloads the page from an address with no ?lang=, which would win
// over what was just stored; when the write failed the choice rides in the
// address instead. Other parameters and the hash stay. The result is
// { action: 'close' } (nothing to do but close the menu), { action: 'reload' }
// (the address stays the same; a hash alone would not reload it) or
// { action: 'go', url }.
export function switchTo({ chosen, current, href, stored }) {
  if (chosen === current) return { action: 'close' };
  const hashAt = href.indexOf('#');
  const hash = hashAt < 0 ? '' : href.slice(hashAt);
  const head = hashAt < 0 ? href : href.slice(0, hashAt);
  const queryAt = head.indexOf('?');
  const path = queryAt < 0 ? head : head.slice(0, queryAt);
  const query = (queryAt < 0 ? '' : head.slice(queryAt + 1)).split('&').filter(part => part && !new URLSearchParams(part).has('lang'));
  if (!stored) query.push(`lang=${encodeURIComponent(chosen)}`);
  const url = path + (query.length ? `?${query.join('&')}` : '') + hash;
  return url === href ? { action: 'reload' } : { action: 'go', url };
}
