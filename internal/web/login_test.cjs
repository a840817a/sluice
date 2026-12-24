// Run with: node --test internal/web/login_test.cjs
// The login page's script, built as web.LoginScript() builds it (loginscript.js
// with the rules of lang.mjs in place of its marker) and run on a fake page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const langModule = import('./static/shared/lang.mjs');

const GLUE = fs.readFileSync(`${__dirname}/loginscript.js`, 'utf8');
const RULES = fs.readFileSync(`${__dirname}/static/shared/lang.mjs`, 'utf8');
const MARKER = '/* lang.mjs */';
const SCRIPT = GLUE.replace(MARKER, () => RULES.replace(/^export /gm, ''));

// Made-up words. The page is sent in zh-Hant with the "sent" texts; the script
// is given the words of the others.
const KEYS = ['title', 'heading', 'name', 'button'];
const TAGS = { title: 'TITLE', heading: 'H1', name: 'LABEL', button: 'BUTTON' };
const sent = key => `sent ${key}`;
const wordsOf = code => Object.fromEntries(KEYS.map(key => [key, `${code} ${key}`]));
const WORDS = { en: wordsOf('en'), ja: wordsOf('ja') };

const throwingStorage = { getItem() { throw new Error('blocked'); } };
const storing = value => ({ getItem: key => (key === 'sluice.lang' ? value : 'other') });
// A global whose property cannot be read.
const unreadable = name => Object.defineProperty({}, name, { get() { throw new Error(`no ${name}`); } });

// Run the script on a fake page, called as the page calls it. storage:
// undefined = no localStorage, null = nothing stored, 'throws' = one that
// throws, 'unreadable' = reading localStorage itself throws. search, storage
// and languages reach the script as given, undefined too; left out, they are
// '', null and [].
function run(options = {}) {
  const { words = WORDS, failSearch = false, failLanguages = false, failQuery = false, extra = [] } = options;
  const given = (name, otherwise) => (name in options ? options[name] : otherwise);
  const search = given('search', ''), storage = given('storage', null), languages = given('languages', []);
  const els = KEYS.map(key => ({ tagName: TAGS[key], textContent: sent(key), attrs: { 'data-t': key } })).concat(extra);
  for (const el of els) el.getAttribute = name => (name in el.attrs ? el.attrs[name] : null);
  const document = {
    title: sent('title'),
    documentElement: { lang: 'zh-Hant' },
    querySelectorAll(selector) {
      if (failQuery) throw new Error('no selector engine');
      assert.equal(selector, '[data-t]');
      return els.filter(el => 'data-t' in el.attrs);
    },
  };
  const location = failSearch ? unreadable('search') : { search };
  const navigator = failLanguages ? unreadable('languages') : { languages };
  const globals = { document, location, navigator };
  if (storage === 'unreadable') Object.defineProperty(globals, 'localStorage', { get() { throw new Error('denied'); } });
  else globals.localStorage = storage === undefined ? undefined : storage === 'throws' ? throwingStorage : storing(storage);
  // `with` leaves each global to be read when the script reads it, throwing or not.
  new Function('globals', `with (globals) { ${SCRIPT}(${JSON.stringify(words)}); }`)(globals);
  return { document, els };
}

const assertAsSent = ({ document, els }, message) => {
  assert.equal(document.documentElement.lang, 'zh-Hant', message);
  assert.equal(document.title, sent('title'), message);
  assert.deepEqual(els.slice(0, KEYS.length).map(el => el.textContent), KEYS.map(sent), message);
};

test('the login page script picks the language as lang.mjs does, in every case of the picking table', async () => {
  const { languageForPage } = await langModule;
  const cases = [
    ['?lang=ja', 'en', ['zh-TW']], ['?x=1', 'en', ['zh-TW']], ['', null, ['zh-TW']],
    ['?lang=EN', null, ['ja']], ['?lang=Ja', null, ['zh']], ['?lang=zh-hant', null, ['ja']], ['?lang=ZH-HANT', null, ['en']],
    ['?lang=%20en%20', null, ['ja']], ['?lang=fr', 'en', ['ja']], ['?lang=zh', 'xx', ['ja']], ['?lang=', '', ['ja']],
    ['?lang=bad', 'bad', ['ja']], ['', 'ja', ['zh-TW']], ['', 'EN', ['zh-TW']], ['', ' zh-Hant ', ['ja']],
    ['', null, ['zh-CN']], ['', null, ['zh']], ['', null, ['zh_TW']], ['', null, ['fr', 'ja']], ['', null, ['fr-CA', 'en-GB', 'ja']],
    ['', null, ['ja-JP', 'zh-TW']], ['', null, ['EN-us']], ['', null, ['fr']], ['', null, []], ['', null, undefined], [undefined, null, undefined],
    ['?lang=ja', 'throws', ['zh-TW']], ['', 'throws', ['zh-TW']], ['', 'throws', ['fr']], ['?x=1', 'throws', ['ja']],
    ['', undefined, ['ja']], ['', undefined, ['fr']], ['?lang=en&lang=ja', null, ['zh']],
    ['?lang=constructor', null, ['ja']], ['?lang=__proto__', 'en', ['ja']], ['', 'constructor', ['zh-TW']], ['', 'toString', ['ja']],
  ];
  for (const [search, stored, languages] of cases) {
    const storage = stored === 'throws' ? throwingStorage : stored === undefined ? null : storing(stored);
    const want = languageForPage({ search, storage, languages });
    const { document } = run({ search, storage: stored, languages });
    assert.equal(document.documentElement.lang, want, JSON.stringify({ search, stored, languages }));
  }
});

test('the login page script: a source that cannot be read says nothing, and the others still decide', () => {
  const lang = options => run(options).document.documentElement.lang;
  assert.equal(lang({ storage: 'unreadable', search: '?lang=ja', languages: ['en'] }), 'ja');
  assert.equal(lang({ storage: 'unreadable', languages: ['ja'] }), 'ja');
  assert.equal(lang({ failSearch: true, storage: 'ja', languages: ['en'] }), 'ja');
  assert.equal(lang({ failSearch: true, languages: ['ja'] }), 'ja');
  assert.equal(lang({ failLanguages: true, search: '?lang=ja' }), 'ja');
  assert.equal(lang({ failLanguages: true, storage: 'ja' }), 'ja');
  assert.equal(lang({ failLanguages: true }), 'en');
});

test('the login page script leaves the page alone for zh-Hant, and replaces every carrying text, the title and lang for en and ja', () => {
  assertAsSent(run({ search: '?lang=zh-Hant', languages: ['en'] }));
  // Its own language is not written over, whatever the words hold.
  assertAsSent(run({ search: '?lang=zh-Hant', words: { ...WORDS, 'zh-Hant': wordsOf('zh') } }));
  for (const code of ['en', 'ja']) {
    const bare = { tagName: 'SPAN', textContent: 'as it was', attrs: {} };
    const { document, els } = run({ search: `?lang=${code}`, languages: ['zh-TW'], extra: [bare] });
    assert.equal(document.documentElement.lang, code);
    assert.equal(document.title, WORDS[code].title);
    // The title element's text is set through document.title, not on the element.
    assert.equal(els[0].textContent, sent('title'));
    for (const [i, key] of KEYS.entries()) if (key !== 'title') assert.equal(els[i].textContent, WORDS[code][key], `${code}: ${key}`);
    assert.equal(bare.textContent, 'as it was', 'an element without data-t is left alone');
  }
});

test('the login page script leaves the whole page as sent when a key or a language is missing, or the page cannot be searched', () => {
  const lacking = { en: { ...WORDS.en } };
  delete lacking.en.button; // the last element's, after others that have a text
  assertAsSent(run({ search: '?lang=en', words: lacking }), 'a missing key');
  const unknown = { tagName: 'SPAN', textContent: 'as it was', attrs: { 'data-t': 'constructor' } };
  const named = run({ search: '?lang=en', extra: [unknown] });
  assertAsSent(named, 'a name every object has');
  assert.equal(unknown.textContent, 'as it was');
  assertAsSent(run({ search: '?lang=ja', words: { en: WORDS.en } }), 'a missing language');
  assertAsSent(run({ search: '?lang=en', failQuery: true }), 'a throwing querySelectorAll');
});

test('the login page script writes nothing, looks up no form field, and its whole body is one try/catch', () => {
  assert.doesNotMatch(SCRIPT, /setItem|removeItem|cookie|focus|getElementById|\.value\b|querySelector\(/);
  const code = GLUE.replace(/^\s*\/\/.*$/gm, '').trim();
  const head = code.match(/^\(function \(words\) \{\s*try \{/);
  assert.ok(head, 'the function starts with the try');
  // Find the brace that closes that try: only its catch and the function's end follow.
  let depth = 1, at = head[0].length;
  for (; at < code.length && depth; at++) depth += code[at] === '{' ? 1 : code[at] === '}' ? -1 : 0;
  assert.match(code.slice(at), /^ catch \(e\) \{\}\s*\}\)$/);
});

test('the login page script has exactly one place for the rules', () => {
  assert.equal(GLUE.split(MARKER).length, 2);
});
