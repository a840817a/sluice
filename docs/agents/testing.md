# Testing procedures

Procedures too long for `AGENTS.md`. Each one exists because the obvious
approach gave a wrong answer here.

## Checking a multi-step refactor

Commit after each step. Before the first step, record three things, and diff
them after every step:

- the import graph: `go list -f '{{.ImportPath}} {{join .Imports " "}}' ./... | sort`
- the exported API: `for p in $(go list ./...); do go doc -all $p; done`
- the set of tests that ran, which catches a test whose subject a rename
  orphaned, so it silently stopped running:

```
go test ./... -count=1 -json | grep '"Action":"pass"' \
  | sed -E 's/.*"Package":"([^"]*)".*"Test":"([^"]*)".*/\1\t\2/' \
  | awk -F'\t' 'NF==2' | sort -u
```

`comm -23 before.txt after.txt` must print nothing. Keep the `awk NF==2`
filter: package-level events have no test name and carry a timestamp, so
without it every run reports phantom lost tests.

To show a refactor leaves HTTP responses unchanged, insert a body-recording
`ResponseWriter` at the top of each handler in an old worktree
(`git worktree add`) and in the new tree, run the httpapi tests twice in each,
normalise timestamps, origin ports and `/key/` IDs, and compare the union of
each side's runs. Polling tests capture ingest mid-way, so two runs of the
same code differ by about ten records; only a difference outside that noise
counts. `newFixture` gives its tests the router `NewGateway` builds
(`f.router`); `compress_test.go` and `middleware_test.go` each build a chi
router of their own.

A regex rename also rewrites alias declarations and embedded-field selectors,
and a blind `ingest.` → `dashingest.` replace turns `hlsingest.` into
`hlsdashingest.`. Let `go build` list the fallout, and run gofmt: renames leave
import order and field alignment unformatted.

## Looking at the admin UI

The admin UI sits behind a login page, and an agent's browser must not enter a
password. Serve `internal/web/static` with a small static server on another
port that also answers `GET /admin/api/channels` with a hand-written
`{id: {config, status}}` payload covering every channel mode, plus a
`progress.source_error` for the degraded state, then open `/admin/`.

The page does not render while `document.hidden` is true, which it is in a
background tab. If it stays on 「載入中…」, run on the page:

```js
Object.defineProperty(document, 'hidden', {configurable: true, get: () => false});
Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'visible'});
document.dispatchEvent(new Event('visibilitychange'));
```

and wait about three seconds for the next poll. Check states through the DOM
rather than screenshots, and find forms by id (`addForm`, `editForm`).

The channel forms follow `FIELDS` in `channel-form.mjs`. A new operator field
of the Go `Config` fails `'an edit sends every field of the channel back as it
was loaded'` until it is in that table, and the table's own test until
`channelFieldsTpl` has a control for it. One an edit has no say in goes in the
tests' `NOT_AN_EDITS`.

`admin_test.cjs` imports the DOM-free modules (`format.mjs`, `item-view.mjs`,
`channel-form.mjs`, `channel-actions.mjs`, `dashboard.mjs`,
`export-drawer.mjs`, `track-names.mjs`, `i18n.mjs` and the shared
`lang.mjs`) natively. The poll
loop runs on a fake clock and a fetch the test controls, and the Export
drawer on a `readSelection` the test edits. Code that touches the DOM runs
through `domHarness(file, {document, imports})` (the harness and `fakeEl` live in
`internal/web/domharness.cjs`, which `admin_test.cjs` and `player_test.cjs`
both use), which binds each import line
to the namespace given for its path and throws when one is missing. Do not fake a
module as `globalThis` or replace a function inside one; give a fake document
or a fake import instead. `itemView`, `exportRowView` and `trackRowView`
return plain refs, so the test `'every ref a view writes exists in its
template: item, export row and track row'` ties the refs a view writes to
`index.html`, and `'renderItems draws an item on the real templates, Exports rows
included'` clones the channel, track row and export row templates from it, so a
ref the applier reads or writes that a template lacks fails there.
The words are in `static/admin/js/i18n/` and `static/player/i18n/` (zh-Hant, en,
ja). Tests run in zh-Hant unless they call `setLanguage`; new text needs a key
in all three catalogues, or the same-keys tests fail. The lookup and the choice
of language are in `static/shared/` (`i18n.mjs`, `lang.mjs`), which both pages
load; `shared_test.cjs` tests their rules, and `admin_test.cjs` and
`player_test.cjs` what each page does with them.
A channel is an item: a row and a detail in one element (`.ch-item`).
What a row holds in each state, the warning count, the sentence of
a 需要處理 row, the history and Export rules and the sort order are pure
functions of the view, tested in tables (`'a row holds, for each state...'` and
those after it). Opening, sorting and the column header run through
`rowsPage()`: `items.js` and `main.js` on one fake document with the real
templates, where a click target is `{ closest }` answering for `button` or `a`.
A test loads `main.js` with `loadMain(document, globals, replaced)`. Its table
`mainDefaults()` has an entry for each import of `main.js`. The test passes,
keyed by import specifier, the names it replaces. A replacement wrapped in
`whole()` is passed as it is, which is how `rowsPage()` passes the real
`items.js` and its caller's `api`. `'the stand-ins loadMain starts from match
what main.js imports and reads, name for name'` compares the table with
`main.js`'s source: it fails for a specifier or a name `main.js` reads that
the table lacks, for a specifier in the table that `main.js` does not import,
and for a name that `main.js` does not read in an entry whose specifier is not
listed in `MAIN_REAL`.
The filter runs through `filteredList()`: `items.js` alone, driven by
`renderItems`, `filterBy` and `sortBy`.
The fake DOM has no layout, so what only CSS decides (the sentence that goes
while a row is open, the columns, the phone's two lines) is checked in
headless Chrome driven over `--remote-debugging-port`, against a stub that
serves `internal/web/static` and answers `/admin/api/*`, at 1280, 390 and 320
wide: page height, no sideways scroll, a header column on its row's cell, and
the 更多 menu inside the viewport.
The export harness reads the row template and element ids from `index.html`,
and throws for an id the page does not declare.

`internal/httpapi/testdata/admin-names.json` lists the names the admin API and
the admin UI share: Channel modes, actions, Export states, reason, failure and
error codes, and the JSON fields of the types the UI's calls reach.
`TestAdminNames` owns it: it derives the list from the Go code and fails, with
a diff, when the file differs. After a rename or a new name, make the admin UI
handle it, then refresh the file with
`go test ./internal/httpapi -run TestAdminNames -update`. `admin_test.cjs`
reads that file instead of Go source, and fails for a name the UI has no
label, class or action for; an error code the UI deliberately has no text for
goes in its `NO_TEXT` table with the reason. The file's `types` also hold the
JSON field names of every request and answer, and test data that stands for Go
data goes through `named(type, value)` in that test: a fixture with a field Go
does not have, or code under test that reads one, fails. The entry points that
take Go data are wrapped once where the test binds them (`checkedNamespace`,
`DOM_ENTRIES`, the fake `api` of each DOM helper), so a new fixture passed to
one of them is checked without more work; wrap a new entry point the same way.
A name the UI itself adds to Go's data goes in `UI_ONLY` with the reason, and
fails the test once nothing uses it. Only names are checked, not values.

The login page is not part of these modules: its template is in
`internal/httpapi/adminauth.go`, and its inline script is
`internal/web/loginscript.js`, into which `web.LoginScript` puts the text of
`static/shared/lang.mjs` less its `export` keywords. `login_test.cjs` builds
the script the same way and runs it on a fake page.

## Looking at the player

`make verify` runs the Node front-end tests as well as the Go checks and the
deploy settings test. For a
focused run, use `node --test internal/web/player_test.cjs`. Playback tests
import `static/player/playback.mjs` and exercise its complete lifecycle through
`createPlayback`, with controllable media and clock adapters. They must not
extract lifecycle functions from HTML or replace the recovery implementation.
After adding a test, break the protected behavior, confirm it fails, and restore.
Quality preference rules are tested through `createQuality` in
`static/player/quality.mjs`, with the fake `Player` and a Map-backed storage.
Track preference rules are tested the same way through `createTrackPreference`
in `static/player/trackpref.mjs` (`prefHarness`); what playback adds (when a
load ends, the order with quality, the events) goes through `createPlayback`.
A track role's row is in `static/player/roles.mjs`; a new role needs a row there
and, for the row's `word`, that key in the three catalogues.
The hand-check stub below must serve every `.mjs` under `/player-assets/player/`
and `/player-assets/shared/`.
It serves the page as it is on disk, so the page loads its files by their
plain URLs: the versioned URLs and the preloads exist only in a gateway.

`player_test.cjs` fakes Shaka with `Player`. For audio tests
`avStream(player)` makes it keep audio tracks and variants as one model, as
Shaka 5.3.7 does: a load starts on the preferred language and an audio switch
keeps the playing height. Set `ignoresPreferredAudio` to test the correction
made after a load, and `audioResetsHeight` for a Shaka that drops the height.
For what playback waits for on a slow link, `player.request(type, request)`
runs the request filters and `player.download('downloadcompleted' |
'downloadfailed', fields)` reports its end, with the fields on the event
itself as Shaka 5.3.7 has them; set `video.buffered` with `timeRanges([a, b])`.

The page script is `static/player/page.js`. Page tests load all of it with
`pageHarness` in `player_test.cjs`, which builds the fake document from
`player.html`'s own `<body>` (an id the markup lacks throws), gives the page a
fake playback (events go in through the `onEvent` it was given, and the calls it
received are read back; a test that passes `real: true` gets the real
`playback.mjs` on a fake Shaka),
the real `taps.mjs`, `keys.mjs`, `timeline.mjs`, `menufit.mjs` and
`controls.mjs`, and a clock the test moves.
The fake's `timeline()` reports only numbers the test set (the fake Shaka's
`range`, the video, the live flag of the last state event); the bar's rules are
`timeline.mjs`'s and have their own table test. Its `toggle()` and `goLive()`
return what the test set in `pg.playback.did`; what a press on the play control
or the Live button does is tested through `createPlayback`. Start-up is the
page's own: the health fetch is answered and `DOMContentLoaded` is dispatched.
Send DOM events with `fire` and read the DOM. Do not cut functions out of
`page.js` or compare its text; a test that needs a page function by name means
the behaviour is not observable at the page's edge.

To check the player by hand, serve a stub rather than a gateway: answer
`/player/{id}` with `internal/web/static/player.html`,
`/player-assets/*` from `internal/web/static/` (that includes
`/player-assets/player/page.js`, which the page loads), and
`/v1/channels/{id}/health` with `{"manifest_url": ..., "drm": {"playready":
false, "widevine": false}}` pointing at an HLS stream from ffmpeg (`-f lavfi
-i testsrc2` plus `anullsrc`, since a browser plays a `sine` tone out loud; add
`-re` and `-hls_flags delete_segments` for a live one). For a channel that does
not exist, answer as the gateway does: 200 with `"running": false` and a
`manifest_url` that returns 404, not a 404 health. `page.js` imports
its lifecycle module as `./playback.mjs`, next to it; serve `page.js` and the
`.mjs` files with a JavaScript MIME type.
Use the controls to check pause/play, seek, Live position and quality selection.
The page uses an ES module, so its lifecycle functions are not window globals.
For recovery checks, the stub can insert a test-only button and capture the
constructed Shaka Player before the page module runs; have the button dispatch a
critical Shaka error. Use a VOD fixture with two qualities to verify that position,
paused state and the selected quality survive the real unload/load path.
For cleanup, navigate away during a pending load and check that no later load or
retry appears. The deterministic tests cover disposal at each async stage.

Taps, held keys and picture-in-picture need real input events. Drive a headless
Chrome over `--remote-debugging-port`: `Emulation.setTouchEmulationEnabled` with
`Input.dispatchTouchEvent` gives the tap, click and double-click sequence a
phone sends, and `Input.dispatchKeyEvent` takes `modifiers` and `autoRepeat`.
Tap two to five times at 120 to 300 ms apart, with the controls shown and
hidden, in the middle of the screen and low enough to land on the bars. The
iOS Simulator's Safari opens the stub at `127.0.0.1` and shows what an iPhone
does differently, such as its native fullscreen. Leaving that fullscreen pauses
the video, and the order of events depends on how: ✕ sends `pause`, then
`webkitendfullscreen` a few ms later, then a second `pause` about 400 ms on; a
swipe down sends `webkitendfullscreen` first and `pause` about 250 ms on. Check
both, and that a pause made inside fullscreen is still a pause after leaving.
In the simulator a tap on hidden controls only shows them, so tap the page's
fullscreen button within three seconds of a load or while the video is paused.

To time a start, poll until `video.currentTime` advances. `playing` is no
measure: Shaka buffers by setting the playback rate to 0, so `playing` fires
within milliseconds whatever the buffering goal.

Picture-in-picture and fullscreen need a real user gesture: press the key or
click the button through the browser tool, then script the rest. The built-in
browser pane never enters fullscreen, and the PiP window's own ✕ is outside
the page, so fake a close as `video.pause()` next to
`document.exitPictureInPicture()`.

What a change to the player page or to a manifest needs in a real player:

- A change to when the player page reloads (`static/player/standstill.mjs`,
  `recoverStall` in `playback.mjs`) needs a run in a real Chrome with a live
  source that stops for a minute and comes back. Shaka holds the rate at 0
  without a `waiting` event there and plays on by itself, and a reload plays
  the last seconds again; the fake `Player` shows neither. It also needs a run
  on a link slower than the stream that drops for 5, 15 and 45 s (a TCP proxy
  that limits the total rate and holds everything during an outage): there
  the page must show the spinner for every second the picture stands, and
  load the channel once. Run it once more with the link dropping before the
  first picture: the start still waits for `play()` then, and for Shaka's
  stall and connection timeouts `downloadfailed` reports 7001 (aborted) and
  1010, not the 1003 of the error that follows. A change to a limit on a
  segment needs a run on a link under a fifth of the bitrate, where one
  segment takes longer than 30 s.
- ffmpeg's DASH muxer can end an audio track with a segment of one or two
  frames (0.03 s; seen for an audio shorter than the video muxed with it).
  Player-test a change to where an audio runs out (`audioEnd` in
  `static/player/supply.mjs`) with such a track and with one whose last
  segment is whole.
- A change to what a manifest names needs a player run with two
  Representations in one AdaptationSet, one of them never stored. The unit
  tests of the empty SegmentTimeline used one Representation per set, and a
  second video Representation named that way was a variant Shaka 5.3.7 chose:
  no picture, no error. A dynamic manifest now leaves it out beside a listed
  sibling (`TestDynamicManifestLeavesOutAnUnstoredSibling`).
- A VOD whose offsets put every segment its manifest lists of the audio and
  the video before the Period's start loads in Shaka 5.3.7 with a seek range
  and empty segment lists: Shaka requests nothing and raises no error. The
  page asks `supply.playsNothing()` after a load; the tests build such a
  stream with `listsNothing`.

## Checking a built gateway end to end

Run the gateway on its own port with a scratch `data_dir` and `export_dir`; restarting it on
the same `data_dir` exercises the rebuild path. It serves `/player/{id}`
itself, so no stub is needed here.

- DASH origins: ffmpeg's DASH muxer (SegmentTemplate; add `-use_timeline 0`
  or `-single_file 1` for the other addressing forms) and Bento4 `mp4dash`
  (on-demand profile for SegmentBase). Serve them with a Go `http.FileServer`:
  python's `http.server` ignores Range, which SegmentBase needs.
- HLS AES-128 sources: ffmpeg `-hls_key_info_file`. Decrypt sources: the
  `testdata/cenc` fixtures.
- Only an fMP4 HLS source gets DASH output; a TS HLS channel answers 404 for
  `manifest.mpd`. To check cross output, make the origin with
  `-hls_segment_type fmp4` and point a `shaka.Player` on `/player/<id>` at
  `/v1/channels/<id>/manifest.mpd`. Its audio renditions become one
  AdaptationSet per content (`hlsAudioSets` in `presentation`), which all share the
  index's AdaptationSet ID: group them by that function, not by the ID.
- Shaka 5.3.7 starts on the first audio listed, not on the one with role
  `main` or `DEFAULT=YES`: its default `preferredAudio` accepts any track of
  at most two channels or no stated count, so it never looks for the main
  one. Test the starting language with a source whose default is not first.
- Test a new form of manifest in the real player, not only against the fake
  one. Use dash.js as a second reader: ffprobe is often built without a DASH
  demuxer and then calls any `.mpd` invalid.
- Shaka 5.3.7 never takes up an AdaptationSet or Representation that first
  appears on a refresh of a Period it has loaded. An exception inside a manifest
  refresh arrives as an `error` event without a `code`: log `detail.message`
  and `detail.stack`.
- Subtitles: `mp4dash` writes only a sidecar `.vtt`, so a segmented `wvtt`
  track has to be built by hand. Shaka 5 has no `setTextTrackVisibility`;
  check `video.textTracks[i].activeCues` instead.
- Audio and video in step: a playing Shaka keeps the
  `presentationTimeOffset` of each track as it loaded them, and shifts a
  refreshed timeline by any change, so what a manifest does to the two
  tracks shows only in a fresh load. Load again for every sample, and compare
  at one `currentTime` the picture with the audio segment reference
  (`stream.segmentIndex`); buffered ranges look the same in step or out.
  Make the picture name its segment (ffmpeg `geq` luma per segment, read from
  a canvas) and keep the audio silent.

## Reproducing a race in channel Stop

"Stop mid-ingest, then assert no segment file appears" passes even when Stop
does not wait for its goroutines: segment fetches observe cancellation, and the
window after it is microseconds. `TestStopLeavesNoWritesBehind` is kept only as
an upper bound.

What reproduces a non-draining Stop is work that does not observe the channel's
context. `TestStopCancelsInFlightKeyFetch` (`internal/channel/drain_test.go`)
is the pattern: an origin whose key handler blocks until its request is
cancelled, a passthrough channel, Stop once the key request arrives, and an
assertion that cancellation arrives well inside the fetch timeout.

When changing Stop, enumerate every `go` statement in `internal/channel`:
each goroutine must be counted in the runtime's WaitGroup, and Stop must
release the manager lock before waiting, or every HTTP handler stalls.

## Media fixtures

- CENC fixtures in `testdata/cenc` come from Bento4 (its README has the
  commands). Decrypt tests must compare against the `clear/` variant, because
  a wrong key decrypts without error.
- MPEG-TS export fixtures are in `testdata/ts` (commands in its README).
  Compare an export with `ref.mp4` by access units after dropping
  parameter-set NALs, or by decoded frames: `framemd5 -c copy` packets differ
  because ffmpeg keeps SPS/PPS in band. Two-input ffmpeg refs get a one-tick
  first audio sample; use a muxed ref.
- Streams with several audio languages and subtitle tracks (DASH with `wvtt`
  and `stpp`, HLS with WebVTT renditions; silent, cue `EN 3` at 3 s) are in
  `testdata/tracks` (`generate.sh` and its README). ffmpeg and Bento4 cannot
  write the text tracks, so `testdata/tracks/gen` does.

## What deadcode should print

`go run golang.org/x/tools/cmd/deadcode@latest ./cmd/...` lists
`Manager.Stop`, `Manager.SetSpaceFunc` and `Manager.RefreshSpace`, which only
tests call, and nothing else. An empty list is not a clean result: the tool
counts every exported method of a type as used once that type is part of a
value converted to an interface (a struct holding the `*Manager`, registered
as a `prometheus.Collector`, did this). Keep the Manager out of such a type by
holding a function value, as `channelCollector` does, and compare the list
with the one on `main` after a change that registers or passes a new type.

## Fixtures and flakes

- `TestEveryAdminRouteIsGuarded` walks the router, so a new admin route is
  checked without being listed; one that is meant to answer without the login
  goes into `openAdminRoutes` in `internal/httpapi/admin_routes_test.go`.
- A channel test gets its runtime from `completeRuntime`
  (`internal/channel/manager_test_helpers_test.go`; options replace the one
  piece the test is about) or, for the real thing, from `startForTest`. Do not
  hand-build an `ingestPipeline`: production code does not nil-check a
  runtime's source, counters, broker or lifecycle context, so a half-made
  runtime panics.
- The DASH origin fixtures (`startClearDASHOrigin` and friends) exist twice, in
  `internal/httpapi` and `cmd/gateway`, because test files cannot be imported.
  A wire-format change must update both.
- Segments publish out of order. After waiting for a playlist, request a
  segment it actually lists (`firstSegmentFile`), never a fixed number.
  Segment N being served says nothing about the ones before it: wait for each
  segment you assert. To reproduce such a flake, build `go test -race -c` and
  run 16 copies of the one test at once; a lone run rarely fails.
- A live DASH manifest can list less than the index holds. When one track is
  stored past a hole in its numbers before another has a segment there (audio
  1 and 3 before any video, say), the manifest lists what it would without
  the segments after the hole, so that no player loads it with a track
  missing. Once more than 10 s is listed after the hole (`liveCutWait`) it
  starts after the hole and leaves out the track that is behind, until that
  track gets there (`TestServedLiveCutWhileOneTrackIsAhead` in
  `internal/manifest`). So wait on the manifest for what the test needs, and
  never index a live manifest's sets from one read: `waitServedSets` waits
  for the number the test needs. `liveAudioVideoOrigin`'s `held` forces the
  order (`TestDASHLiveManifestWaitsForATrackBehindAHole`).
- A channel's VOD index publishes as a finished recording
  (`index.PublishFinished`): each period from where its audio and its video
  have both started to where the first of them ends, each as long as its
  longest track; MPEG-TS is published whole (`placed`). The index a channel
  ingests into, also when rebuilt at a restart, publishes what is committed
  to it (`index.PublishImmediately`;
  `TestIndexPublishesByTheChannelsSourceAndMode` in `internal/channel`).
  `Commit` publishes nothing under `PublishFinished`:
  call `PublishStored` once everything is committed, as `publishRebuiltVOD`
  does after a rebuild (`unevenVOD` in `internal/presentation`).
- What ends a VOD for a player is its shortest selected track: Shaka 5.3.7
  stalls for good at the end of one that stops more than its buffering goal
  (10 s by default, 30 s on the player page) before the others, and picks a
  video quality, and an audio of one AdaptationSet, by itself. So a VOD does
  not offer one of those that misses more than 10 s of a period
  (`shortAlternatives` in `internal/presentation`). Player-test
  a change there with two audio tracks and two qualities of unequal length.
- A manifest that lists as live (a live channel, and a live source that
  ended, until its VOD) lists nothing of a period while only its audio or
  only its video holds a segment, for the first 10 s stored, and then lists
  both from where the later starts (`startTogether`). A fixture that stores
  one track alone gets an empty manifest: store more than 10 s of it, or
  both tracks (`TestServedAudioAndVideoStartTogether`). A track that starts
  later is not listed until the other holds a segment there too, or it
  holds more than 10 s itself. Both waits end at once for a period when a
  later period holds a segment of a Representation that does not follow:
  the period then lists what is stored.
- Time passing does not move an origin's window. An HLS source queues a
  missing segment again when it follows a stored one and the origin's
  playlist still lists it, also after a held pool dropped the expired task.
  A test that means "these segments left the window" must move the origin's
  head and wait until the gateway has read the new listing (the hold tests
  count listings per head with `listed`), not sleep past the window length.
- `http.FileServer` redirects `/admin/index.html` to `/admin/`; request the
  directory in router tests.
