// The language switch in the top bar: a button that opens a menu with each
// language in its own spelling. Choosing another language stores the choice
// where the player reads it too (STORAGE_KEY) and loads the page again; the
// words of the page are written once, at start-up (main.js), so a language
// cannot change under a page that is already drawn. The menu opens and closes
// as the row's "more" menu does (menu.js); this file only fills it and acts on
// a choice.

import { LANGUAGES, inEveryLanguage, language, t } from './i18n.mjs';
import { STORAGE_KEY, switchTo } from '../../shared/lang.mjs';

export function initLanguageSwitch() {
  const button = document.getElementById('langBtn');
  const menu = document.getElementById('langMenu');
  const label = document.getElementById('langName');
  if (!button || !menu) return;
  const current = language();
  // inEveryLanguage puts the language in use first; the menu keeps the
  // catalogues' own order.
  const own = [current, ...LANGUAGES.filter(code => code !== current)];
  const names = Object.fromEntries(inEveryLanguage('languageName').map((name, i) => [own[i], name]));
  label.textContent = names[current];
  button.setAttribute('aria-label', t('interfaceLanguageIs', names[current]));
  menu.replaceChildren();
  for (const code of LANGUAGES) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item';
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', code === current ? 'true' : 'false');
    item.setAttribute('lang', code);
    item.dataset.lang = code;
    item.textContent = names[code];
    menu.append(item);
  }
  // menu.js has already closed the menu by the time this runs.
  menu.addEventListener('click', e => {
    const item = e.target.closest && e.target.closest('[role="menuitemradio"]');
    if (item) choose(item.dataset.lang);
  });
}

function choose(code) {
  let stored = false;
  if (code !== language()) {
    try { localStorage.setItem(STORAGE_KEY, code); stored = true; } catch (_) { /* the address carries it */ }
  }
  const todo = switchTo({ chosen: code, current: language(), href: location.href, stored });
  if (todo.action === 'go') location.assign(todo.url);
  else if (todo.action === 'reload') location.reload();
}
