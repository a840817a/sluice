// The login page's script: one function, which the page calls with the words of
// every language it was not sent in (language code, then data-t key, then text).
// The marker below is replaced by the rules of static/shared/lang.mjs. It all
// runs inside one try/catch.
(function (words) {
  try {
    /* lang.mjs */
    // Reading any of these can throw; that source then says nothing.
    let search = '', storage = null, languages = [];
    try { search = location.search; } catch (e) {}
    try { storage = localStorage; } catch (e) {}
    try { languages = navigator.languages; } catch (e) {}
    const language = languageForPage({ search, storage, languages });
    if (language === document.documentElement.lang) return;
    // Every text is collected before any is written, so that a missing one
    // leaves no page half in another language.
    const texts = words[language];
    const todo = Array.from(document.querySelectorAll('[data-t]'), element => {
      const key = element.getAttribute('data-t');
      if (!Object.hasOwn(texts, key)) throw new Error('no text for ' + key);
      return [element, texts[key]];
    });
    for (const [element, text] of todo) {
      if (element.tagName === 'TITLE') document.title = text;
      else element.textContent = text;
    }
    document.documentElement.lang = language;
  } catch (e) {}
})
