// Rows of track roles. tracks.mjs reads these fields:
//   role    the string isForced() compares with 'forced'
//   from    strings rowOf() compares with a role or kind of a track, trimmed and lower-cased
//   word    the catalogue key of the interface's word for the role
//   stems   strings mentions() looks for in a track's label
//   whole   strings mentions() looks for in a label as whole words
//   also    further strings mentions() looks for, by interface language
//   quiet   the lists ('text' subtitles, 'audio') for which wordsOf() skips the role
export const ROLES = [
  { role: 'caption', from: ['caption', 'captions'], stems: ['caption'], whole: ['cc'], word: 'roleCaption', also: { ja: ['キャプション'] } },
  { role: 'commentary', from: ['commentary'], stems: ['commentary'], word: 'roleCommentary', also: { 'zh-Hant': ['解说', '解説', '評論'], ja: ['解説', '解說', '解说'] } },
  { role: 'description', from: ['description'], stems: ['description', 'descriptive', 'described'], word: 'roleDescription', also: { ja: ['音声ガイド', '解説'] } },
  { role: 'dub', from: ['dub'], stems: ['dub'], word: 'roleDub', also: { ja: ['吹替'] } },
  { role: 'forced', from: ['forced', 'forced-subtitle', 'forced_subtitle'], stems: ['forced'], word: 'roleForced', quiet: ['text'] },
  { role: 'subtitle', from: ['subtitle', 'subtitles'], quiet: ['text'] },
  { role: 'main', from: ['main'], quiet: ['text', 'audio'] },
  { role: 'alternate', from: ['alternate'], quiet: ['audio'] },
];
