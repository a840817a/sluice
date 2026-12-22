// Which language the admin page speaks. Pure rules, no DOM: the page gives it the
// address's query, what the browser kept, and the browser's languages.

// The one preference the admin page writes and the player only reads.
export const STORAGE_KEY = 'sluice.lang';
const CODES = { 'zh-hant': 'zh-Hant', en: 'en', ja: 'ja' };

// A value that names one of the three languages, in its own spelling, or null.
function exact(value) {
  return typeof value === 'string' ? CODES[value.trim().toLowerCase()] || null : null;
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
