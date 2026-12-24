// Run with: node --test internal/web/shared_test.cjs
// The modules under static/shared/, which both pages load.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const i18nModule = import('./static/shared/i18n.mjs');
const langModule = import('./static/shared/lang.mjs');
const SHARED_DIR = `${__dirname}/static/shared`;

test('no Chinese or Japanese is written in the shared modules, nor an en dash or a middle dot other than ·', () => {
  const files = fs.readdirSync(SHARED_DIR);
  assert.deepEqual(files.sort(), ['i18n.mjs', 'lang.mjs']);
  for (const file of files) {
    const text = fs.readFileSync(`${SHARED_DIR}/${file}`, 'utf8');
    assert.doesNotMatch(text, /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/, file);
    assert.doesNotMatch(text.replace(/^\s*\/\/.*$/gm, ''), /[–•∙‧・]/, file);
  }
});

// ── The language in use and the lookup (i18n.mjs) ───────────────────────────

// Small made-up catalogues. 'only' is a key that one of them alone has.
const CATALOGUES = {
  'zh-Hant': { word: 'zh word', close: 'zh close', count: (n, unit) => `zh ${n} ${unit}`, only: 'zh only' },
  en: { word: 'en word', close: 'en close', count: (n, unit) => `en ${n} ${unit}` },
  ja: { word: 'ja word', close: 'ja close', count: (n, unit) => `ja ${n} ${unit}` },
};
const PROTOTYPE_NAMES = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'];
const fresh = async () => (await i18nModule).createI18n(CATALOGUES);
// An element of a page's markup: its attributes, and what was written into it.
const element = attrs => {
  const written = { text: null, attrs: {} };
  return {
    written,
    getAttributeNames: () => Object.keys(attrs),
    getAttribute: name => attrs[name],
    setAttribute(name, value) { written.attrs[name] = value; },
    set textContent(value) { written.text = value; },
  };
};
const rootOf = (...elements) => ({ querySelectorAll: () => elements });

test('the languages are the catalogues given, in their order, and zh-Hant is in use until another is set', async () => {
  const i18n = await fresh();
  assert.deepEqual(i18n.LANGUAGES, ['zh-Hant', 'en', 'ja']);
  assert.equal(i18n.language(), 'zh-Hant');
  assert.equal(i18n.t('word'), 'zh word');
  i18n.setLanguage('ja');
  assert.equal(i18n.language(), 'ja');
  assert.equal(i18n.t('word'), 'ja word');
});

test('a language with no catalogue is refused, also a name every object has, and changes nothing', async () => {
  const i18n = await fresh();
  i18n.setLanguage('en');
  for (const code of ['fr', ...PROTOTYPE_NAMES]) {
    assert.throws(() => i18n.setLanguage(code), new RegExp(`unknown interface language: ${code}`), code);
    assert.equal(i18n.language(), 'en', `a refused language changes nothing: ${code}`);
  }
});

test('a key the catalogue in use lacks throws, also a name every object has', async () => {
  const i18n = await fresh();
  for (const key of ['noSuchKey', ...PROTOTYPE_NAMES]) assert.throws(() => i18n.t(key), new RegExp(`no text for key "${key}"`), key);
  i18n.setLanguage('en');
  assert.throws(() => i18n.t('only'), /no text for key "only" in en/);
});

test('a key that is a function is called with the values given', async () => {
  const i18n = await fresh();
  assert.equal(i18n.t('count', 2, 'rows'), 'zh 2 rows');
  i18n.setLanguage('en');
  assert.equal(i18n.t('count', 0, 'files'), 'en 0 files');
});

test('hasText says whether the catalogue in use has the key, and a name every object has is no key', async () => {
  const i18n = await fresh();
  assert.equal(i18n.hasText('only'), true);
  assert.equal(i18n.hasText('noSuchKey'), false);
  assert.deepEqual(PROTOTYPE_NAMES.map(i18n.hasText), PROTOTYPE_NAMES.map(() => false));
  i18n.setLanguage('en');
  assert.equal(i18n.hasText('only'), false);
  assert.equal(i18n.hasText('word'), true);
});

test('inEveryLanguage gives the text in use first, then the others in their order, and throws for a key one of them lacks', async () => {
  const i18n = await fresh();
  for (const code of i18n.LANGUAGES) {
    i18n.setLanguage(code);
    const order = [code, ...i18n.LANGUAGES.filter(other => other !== code)];
    assert.deepEqual(i18n.inEveryLanguage('word'), order.map(c => CATALOGUES[c].word), code);
    assert.throws(() => i18n.inEveryLanguage('noSuchKey'), /noSuchKey/);
  }
  i18n.setLanguage('zh-Hant');
  assert.throws(() => i18n.inEveryLanguage('only'), /no text for key "only" in en/);
});

test('fillTexts writes the words in use for data-t and for data-t-<attribute>, and throws for a key with no text', async () => {
  const i18n = await fresh();
  i18n.setLanguage('en');
  const both = element({ 'data-t': 'word', 'data-t-aria-label': 'close', class: 'word' });
  const titled = element({ 'data-t-title': 'word' });
  i18n.fillTexts(rootOf(both, titled));
  assert.deepEqual(both.written, { text: 'en word', attrs: { 'aria-label': 'en close' } });
  assert.deepEqual(titled.written, { text: null, attrs: { title: 'en word' } });
  assert.throws(() => i18n.fillTexts(rootOf(element({ 'data-t': 'noSuchKey' }))), /noSuchKey/);
  assert.throws(() => i18n.fillTexts(rootOf(element({ 'data-t-title': 'noSuchKey' }))), /noSuchKey/);
});

test('each result of createI18n has its own language in use', async () => {
  const one = await fresh(), other = await fresh();
  one.setLanguage('en');
  assert.deepEqual([one.language(), other.language()], ['en', 'zh-Hant']);
  other.setLanguage('ja');
  assert.deepEqual([one.t('word'), other.t('word')], ['en word', 'ja word']);
});

// ── Which language a page speaks (lang.mjs) ─────────────────────────────────

test('the language is a valid ?lang=, else the stored preference, else the first Chinese, Japanese or English of the browser, else English', async () => {
  const { pickLanguage, languageForPage, STORAGE_KEY } = await langModule;
  const pick = (query, stored, browser) => pickLanguage({ query, stored, browser });
  assert.equal(STORAGE_KEY, 'sluice.lang');
  // The query beats the stored preference, and that beats the browser.
  assert.equal(pick('ja', 'en', ['zh-TW']), 'ja');
  assert.equal(pick(undefined, 'en', ['zh-TW']), 'en');
  assert.equal(pick(null, null, ['zh-TW']), 'zh-Hant');
  // Any case; the three codes only.
  assert.deepEqual(['EN', 'Ja', 'zh-hant', 'ZH-HANT', ' en '].map(q => pick(q, null, ['ja'])), ['en', 'ja', 'zh-Hant', 'zh-Hant', 'en']);
  // An invalid query or stored value is ignored, not an error and not a stop.
  assert.equal(pick('fr', 'en', ['ja']), 'en');
  assert.equal(pick('zh', 'xx', ['ja']), 'ja');
  assert.equal(pick('', '', ['ja']), 'ja');
  assert.equal(pick(5, {}, ['ja']), 'ja');
  // A name every object answers to is no language either: the page would not start.
  assert.deepEqual(['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'].map(q => pick(q, null, ['ja'])), ['ja', 'ja', 'ja', 'ja', 'ja']);
  assert.equal(pick(null, 'constructor', ['zh-TW']), 'zh-Hant');
  assert.equal(pick('__proto__', 'en', ['ja']), 'en');
  // The browser: the first language that is Chinese, Japanese or English decides.
  assert.equal(pick(null, null, ['zh-CN']), 'zh-Hant', 'Simplified Chinese reads Traditional');
  assert.equal(pick(null, null, ['zh']), 'zh-Hant');
  assert.equal(pick(null, null, ['fr', 'ja']), 'ja');
  assert.equal(pick(null, null, ['fr-CA', 'en-GB', 'ja']), 'en');
  assert.equal(pick(null, null, ['ja-JP', 'zh-TW']), 'ja');
  assert.equal(pick(null, null, ['fr']), 'en');
  assert.equal(pick(null, null, []), 'en');
  assert.equal(pick(null, null, undefined), 'en');
  assert.equal(pick(), 'en');
  // For a page: the address, a storage that answers, one that throws, none.
  const store = value => ({ getItem: key => (key === 'sluice.lang' ? value : 'other') });
  const throwing = { getItem() { throw new Error('blocked'); } };
  assert.equal(languageForPage({ search: '?lang=ja', storage: store('en'), languages: ['zh-TW'] }), 'ja');
  assert.equal(languageForPage({ search: '?x=1', storage: store('en'), languages: ['zh-TW'] }), 'en');
  assert.equal(languageForPage({ search: '', storage: store(null), languages: ['ja'] }), 'ja');
  assert.equal(languageForPage({ search: '?lang=bad', storage: store('bad'), languages: ['ja'] }), 'ja');
  assert.equal(languageForPage({ search: '', storage: throwing, languages: ['zh-TW'] }), 'zh-Hant');
  assert.equal(languageForPage({ search: '', storage: null, languages: ['fr'] }), 'en');
  assert.equal(languageForPage({ search: undefined, storage: undefined, languages: undefined }), 'en');
});

test('choosing a language: the same one only closes the menu; another reloads the page from an address with no ?lang=, keeping the other parameters and the hash; a failed write puts the choice in the address', async () => {
  const { switchTo, languageForPage } = await langModule;
  const href = 'http://gw.test:8080/admin/';
  // The language the page is in: nothing to do but close the menu.
  assert.deepEqual(switchTo({ chosen: 'en', current: 'en', href, stored: true }), { action: 'close' });
  assert.deepEqual(switchTo({ chosen: 'ja', current: 'ja', href: `${href}?lang=ja`, stored: false }), { action: 'close' });
  // Another one, written: a ?lang= in the address would win over the stored choice, so it goes; nothing else does.
  assert.deepEqual(switchTo({ chosen: 'ja', current: 'en', href: `${href}?lang=en`, stored: true }), { action: 'go', url: href });
  assert.deepEqual(switchTo({ chosen: 'ja', current: 'en', href: `${href}?x=1&lang=en&y=a%20b#top`, stored: true }), { action: 'go', url: `${href}?x=1&y=a%20b#top` });
  assert.deepEqual(switchTo({ chosen: 'zh-Hant', current: 'en', href: `${href}?lang=en&lang=ja#a`, stored: true }), { action: 'go', url: `${href}#a` });
  // A parameter that only contains the name stays, and one named lang without a value goes.
  assert.deepEqual(switchTo({ chosen: 'en', current: 'ja', href: `${href}?xlang=1&lang`, stored: true }), { action: 'go', url: `${href}?xlang=1` });
  // The address does not change: it is loaded again (a hash alone would not do it).
  assert.deepEqual(switchTo({ chosen: 'en', current: 'ja', href, stored: true }), { action: 'reload' });
  assert.deepEqual(switchTo({ chosen: 'en', current: 'ja', href: `${href}?x=1#top`, stored: true }), { action: 'reload' });
  // The write failed: the choice rides in the address, replacing a ?lang= that was there.
  assert.deepEqual(switchTo({ chosen: 'ja', current: 'en', href, stored: false }), { action: 'go', url: `${href}?lang=ja` });
  assert.deepEqual(switchTo({ chosen: 'ja', current: 'en', href: `${href}?x=1&lang=en#h`, stored: false }), { action: 'go', url: `${href}?x=1&lang=ja#h` });
  assert.deepEqual(switchTo({ chosen: 'zh-Hant', current: 'ja', href: `${href}?lang=ja`, stored: false }), { action: 'go', url: `${href}?lang=zh-Hant` });
  // What the address says is a language the page then picks (the same rules as at start-up).
  for (const code of ['zh-Hant', 'en', 'ja']) {
    const { url } = switchTo({ chosen: code, current: 'x', href: `${href}?x=1`, stored: false });
    assert.equal(languageForPage({ search: url.slice(url.indexOf('?')), storage: null, languages: ['fr'] }), code);
  }
});
