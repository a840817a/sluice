# Settled decisions: the admin page and the player

Choices about wording, layout and behaviour that were made on purpose, many of
them after a prototype. Read this before proposing a change to the interface or
its text, and do not raise an item again without new evidence. The gateway side
is in [`settled-gateway.md`](settled-gateway.md); how to look at the pages is in
[`testing.md`](testing.md).

## The mark

- The mark is a square with rounded corners and two slots, one from the right
  edge and one from the left, which leave the shape of an S. On a grid of 24
  the corners have radius 6, the three bars are 6 high and the slots 3
  (`markPath` in the tests named below). It is `--accent` (`#38bdf8`) on a
  dark ground and `#0284c7` on a light one, and has no plate behind it.
- The admin page's top bar and the login form draw it at 28 px beside the name
  `SLUICE` in the mono font.
- The admin page, the login form and the player declare it as their icon with
  two links: a PNG of 32 px in `#38bdf8`, then an SVG that is `#0284c7`, and
  `#38bdf8` under `prefers-color-scheme: dark`. Both are `data:` URLs; the
  gateway has no route for `/favicon.ico`. The landing page does not show the
  mark, and its one icon link is the empty one (`data:,`). Tests:
  `TestPagesDeclareTheMarkAsTheirIcon` in `internal/web`,
  `TestLoginPageDeclaresTheMarkAsItsIcon` and
  `TestLandingPageDeclaresAnEmptyIcon` in `internal/httpapi`.
- `README.md` shows the mark from `docs/assets/`, one file for each colour
  scheme.

## Words

The interface is in Traditional Chinese, English and Japanese. The Chinese is
the source the other two are translated from, and no native reader has checked
the Japanese. These terms are fixed:

| zh-Hant | English | 日本語 | Meaning |
|---|---|---|---|
| 解密金鑰, 金鑰 for short | Decryption key, key for short | 復号キー, キー for short | Content key. The input format stays `kid:key` |
| 軌道 (影像軌, 音軌) | Track (video track, audio track) | トラック (映像トラック, 音声トラック) | Representation |
| 軌道群組 | Track group | トラックグループ | AdaptationSet |
| 時段 | Period | ピリオド | Period |
| 片段, 片段編號 | Segment, segment number | セグメント, セグメント番号 | Segment, segment number |
| 直播視窗 | Live window | ライブウィンドウ | Live window |
| 歷史保留, 保留多少歷史 | History, How much history to keep | 履歴の保持, 履歴の保持量 | History |
| 轉成 VOD, 還原成直播 | Convert to VOD, Restore to live | VOD に変換, ライブに戻す | Transition to VOD, restore to live |
| 新增, 儲存 | Add, Save | 追加, 保存 | Add something; save an edit |
| 重試 | Retry | 再試行 | The action on a channel whose VOD failed |
| 啟動失敗, 重啟失敗 | Start failed, Restart failed | 起動失敗, 再起動失敗 | A start that failed; a restart that failed |
| 停止 | Stop | 停止 | Take a running channel offline; asks first |
| 已停止 | Stopped | 停止済み | Stopped by the operator |
| 未執行 | Not running | 未稼働 | Not running, for any reason (the group and the pill) |
| 異常, 需要處理 | Problem, Needs attention | 異常, 要対応 | The tag; the group |
| 中止 | Abort | 中止 | Stop a running Export; asks first |
| 取消 | Cancel | キャンセル | Only closes a drawer or a dialog |

- `gateway` is lower case. "Export" and 技術細節 stay as they are. Whatever the
  Chinese interface writes in Latin letters (gateway, Export, VOD, DASH, HLS,
  KID, DRM, URL, KiB/MiB/GiB, Mbps, fps) is written the same in English and
  Japanese. So Japanese keeps "Export" where the Chinese writes "Export", and
  writes エクスポート where the Chinese writes 匯出.
- An error is one line in the page's language, with the server's own words
  smaller under 技術細節. Codes without a text of their own, such as
  `internal`, stay so.
- The text about a VOD does not mention its source: a DASH decrypt VOD can still
  fetch from it.

## Admin page

- Channels are rows with a detail panel, in three groups, not cards. A row
  carries 播放 or 啟動, plus 重啟 or 重試 where something needs attention. 匯出 is
  in the detail, and an ordinary row shows only the number of warnings. Several
  rows may be open.
- Sorting is frozen between clicks, absent on phones, and reset on reload.
- The admin page picks its language as the player does: a valid `?lang=`, else
  this browser's `sluice.lang`, else the browser's languages.
- The language switch is a globe button beside 登出 in the top bar (the globe
  alone on phones); each language is named in its own spelling (繁體中文,
  English, 日本語), and choosing one reloads the page and stores it under
  `sluice.lang`, which the player reads too.
- The login page is sent in Traditional Chinese and a script shows it in the
  language the admin page would pick; it has no switch.
- A detail takes the row's whole width: what the channel does now and its
  buttons on the left, its lists (keys, Exports, tracks) on the right, and one
  column from 1100 px down. An Export is one line, except on phones.
- In the code the root is an "item", the visible line a "row" and the panel the
  "detail".
- Dark only. The year shows only when it is not this year, and a missing value
  is —.
- Progress numbers are not announced to screen readers. Losing and regaining the
  connection are, once each.
- On phones, a row's buttons are 36 px high with 44 px to hit, and the other
  buttons are at least 44 px high.
- A row's progress bar lies under its words, as wide as their cell, and on a
  phone at least 96 px. Beside the words it shrank to 24 px.
- The add drawer keeps its draft when closed. Checkboxes stay checkboxes, and a
  field with two options is a segmented control. There is no validation in the
  browser.
- The history select preselects what the gateway default amounts to. It offers
  「依 gateway 預設」 only while the page does not know the default.
- With an HLS source the license headers are hidden and the stored ones kept.
- `overlay.js` owns drawers and dialogs. The page behind is `inert`, and Escape
  or a click on the backdrop closes only the top one. The Export drawer opens
  with the focus on its close button, not on the video select, where Enter
  started an Export.
- After a delete that left files behind (`purge_incomplete`) the dialog shows the
  message and a single 關閉. A channel that is not running has no 播放 link.
- A missing template element throws instead of drawing nothing.

## Player page

- The player's language (zh-Hant, en, ja) is a valid `?lang=`, else this
  browser's `sluice.lang` preference, else the first Chinese, Japanese or
  English of `navigator.languages` (none: English). It has no switch.
- The page creates the Shaka player, gives it to `playback.mjs` and calls no
  method of it. Rules live in `quality.mjs`, `timeline.mjs`, `trackpref.mjs`,
  `tracks.mjs` with `roles.mjs`, `standstill.mjs`, `supply.mjs`,
  `linkwatch.mjs` and `controls.mjs`.
- Quality is one state: automatic, or one height. A saved height the channel
  does not offer at its first load is dropped; a height chosen that the tracks
  do not offer keeps the preference and selects nothing. The menu is rebuilt
  only when the heights on offer change, so that it keeps the focus.
- Subtitles are off by default, even with `DEFAULT` or `FORCED`. There is one
  preference for all channels, by language and role, and `c` may borrow a track
  for one visit. An audio change made by Shaka is reverted when the viewer has
  chosen an audio the channel has; with no audio chosen, or one the channel
  lacks, the stream plays its own audio.
- Selecting a text track and then none at load (`primeText`) works around HLS
  text in Shaka 5.3.7. It is not dead code.
- The digit keys seek on live channels too. Shift with ← or → moves 60 s; J, L,
  the buttons and taps move 10 s, and so does the Media Session except on live.
- The controls hide 3 s after playback starts. They are disabled until a channel
  has loaded and after a fatal error, except for mute, volume and fullscreen.
- After a source outage the page waits with the spinner and does not reload: a
  reload plays the last seconds again. A source that lists nothing more of the
  audio while it goes on listing the video, or the reverse, is waited for in
  the same way. When playback has stood for the patience on a live stream with
  no more than a second of the video or of the audio buffered ahead, and that
  track's list goes on only after a hole, the page seeks to where the lists go
  on, without a toast. When it stands again with no such hole ahead, the page
  reloads. The patience is `PATIENCE_MS` in `standstill.mjs` (8 s, 16 s, 30
  s). The last two sentences are about a stream that `recoveryOptions` in
  `playback.mjs` keeps at its place; for one it sends to the live edge, as it
  does within 10 s of the edge and outside the seek range, `recoverStall`
  tries a seek to the live edge once (`toEdge`) and otherwise reloads.
- The spinner follows the playhead: it shows once playback that is meant to
  play has stood for 1 s, whatever the video reports, and goes when the
  playhead moves. Its line of text is empty except while a load is being
  retried, when the playing audio of a VOD has run out, and while a live
  stream waits for its source (正在等待直播內容…): from the first look at the
  standstill that finds nothing more listed, until a look finds more, the
  playhead moves or the viewer pauses. A look that finds a segment request
  still owed leaves the line as it is: empty when it was empty, the
  sentence when it had the sentence.
- While a segment is on its way, or the server gives no answer, and less is
  buffered ahead than playback waits for (2 s on a live stream, on a VOD the
  10 s or 0.5 s of the bullet on what a VOD waits for), the page waits with
  the spinner and neither reloads nor gives up: a reload shows a black picture
  and throws away what has arrived. A request that has not ended after ten
  minutes is forgotten (`linkwatch.mjs`). When a segment request got no answer
  after Shaka's own attempts (its critical errors 1002 and 1003), the stream
  is asked for again on the delays of `STREAM_RETRY_MS` in `playback.mjs` (1
  s, then 2 s). Only a standstill that the network does not explain is
  reloaded. The requests counted here are those Shaka makes with its segment
  request type: a request for a manifest or a playlist is not counted while it
  is on its way, when it fails or when it is answered (`playback.mjs`). With
  the server out of reach and no segment request made meanwhile, a live stream
  that stands where its lists end shows the sentence of a stream waiting for
  its source, by the rule above.
- Choosing an audio other than the playing one on an HLS VOD whose load ended
  more than 10 s before its longest playlist loads the stream again at the
  same place, without a toast.
- A VOD waits for 10 s ahead before it plays on, on a slow link too. While
  its playing audio is buffered to where that audio runs out
  (`supply.audioEnd`), it waits for 0.5 s instead.
- One segment may take as long as the link needs: the page sets no limit on a
  request, and the gateway none on a client that keeps taking data (either
  alone changes nothing). Shaka's limits of 5 s without data and 10 s without
  an answer stay.
- When the first load of a page ends in an error of Shaka's, the page shows
  one of five sentences by the error's kind (`loadFailure`), without a retry
  button for Shaka errors 6000, 6001, 6002 and 6012. A reload whose load
  fails is tried again, and after six attempts the page shows a sentence of
  its own (`gaveUp`).
- A stream that is not live and is loaded, at the start or by a reload, with a
  playing variant (the video and audio Shaka plays together) whose audio and
  video lists hold no segment fails at once
  with 這部影片沒有可以播放的內容。, without a retry button, and is not
  reloaded. Shaka requests nothing of such a stream and reports no error, so
  the page would reload it for good. A live stream is not asked this.
- Menus stay inside the player and scroll. They may cover the progress bar, and
  are fitted on open and on resize only.
- `zh-Hans` and `zh-Hant` match by their base language when a subtitle preference
  is applied. The menu does not repeat a role that the label already names in
  the interface's language or in English; after a label in another language
  the role follows. Chinese and Japanese each read the other's form of 解說.
- The Live button of a paused live channel also starts playback, from the edge.
  While playing at the edge it does nothing.
- While the stream reloads, the play control says what the reload will end in,
  and a press changes that: the last press decides whether it plays.
- An ended VOD turns the play button into 重播. The colours over the video stay
  apart from the admin page's.

## Tests of the front end

- Plain `node --test` with the hand-written DOM in
  `internal/web/domharness.cjs`. jsdom was rejected, to add no npm packages
  for it.
- `page.js` stays one file.
- The admin tests' two tables of sample sentences, `SENTENCES` (zh-Hant) and
  `SAY` (English and Japanese), stay two tables: fewer than half of the
  sentences take the same sample values in every language.
