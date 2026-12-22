// How a track is named for the operator: its quality, its language and its
// codec. Pure rules, no DOM. The quality and language rules are the player's
// (player/quality.mjs and player/tracks.mjs), written out here because the
// two pages are served and cached separately; admin_test.cjs imports both and
// fails if they name a language differently.

import { t, language as interfaceLanguage } from './i18n.mjs';

/** A video's height as the player labels it, "1080p"; '' when it has none. */
export function qualityName(height) {
  return Number(height) > 0 ? `${height}p` : '';
}

// A language tag as BCP 47 writes it: HLS playlists come back as zh-HANT.
function canonical(language) {
  const parts = String(language || '').trim().split(/[-_]/).filter(Boolean);
  return parts.map((part, i) => {
    if (i === 0) return part.toLowerCase();
    if (part.length === 4) return part[0].toUpperCase() + part.slice(1).toLowerCase();
    if (part.length === 2 || part.length === 3 && /^\d+$/.test(part)) return part.toUpperCase();
    return part.toLowerCase();
  }).join('-');
}

/** Whether a language tag says nothing: missing, blank or "und". */
export function languageUnknown(language) {
  const base = canonical(language).split('-')[0];
  return !base || base === 'und';
}

// What language `code` is called in the language `locale`, or null when Intl
// cannot say (throwing, or handing the code back).
function nameIn(locale, code) {
  try {
    const name = new Intl.DisplayNames([locale], { type: 'language' }).of(code);
    return name && name.toLowerCase() !== code.toLowerCase() ? name : null;
  } catch (_) {
    return null;
  }
}

/** A language tag in the interface language; the catalogue's word for a missing or unknown one, the tag itself when Intl has no name. */
export function languageName(language) {
  if (languageUnknown(language)) return t('unknownLanguage');
  return nameIn(interfaceLanguage(), canonical(language)) || String(language).trim();
}

// A sample entry's four-character code (the part before any dot) and the
// name people know it by.
const CODEC_NAMES = {
  avc1: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', av01: 'AV1', vp09: 'VP9',
  mp4a: 'AAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', opus: 'Opus',
};

/** A codec as people name it; a code the table lacks stays as the server wrote it. */
export function codecName(codec) {
  const raw = typeof codec === 'string' ? codec.trim() : '';
  if (!raw) return '';
  return CODEC_NAMES[raw.split('.')[0].toLowerCase()] || raw;
}
