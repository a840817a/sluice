// The admin page's interface language: the catalogues, the one in use, and the
// lookup. Text is looked up where it is used, never when a module loads, so
// that the page can choose the language before it draws anything.
import zhHant from './i18n/zh-Hant.mjs';
import en from './i18n/en.mjs';
import ja from './i18n/ja.mjs';
import { createI18n } from '../../shared/i18n.mjs';

export const { LANGUAGES, language, setLanguage, t, hasText, inEveryLanguage, fillTexts } =
  createI18n({ 'zh-Hant': zhHant, en, ja });
