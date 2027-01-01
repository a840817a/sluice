# Settled decisions: the gateway

Choices that were made on purpose and are not in an ADR: refactors that were
studied and rejected, code that looks removable and is not, and behaviour that
was weighed against an alternative. What the gateway does is in `docs/guide/`;
this page says what was decided about it. The admin page and the player are in
[`settled-ui.md`](settled-ui.md).

In a review, do not raise an item listed here again without new evidence, such
as a reproduced bug or a real source that needs it. Change the entry when a
decision changes.

## Rejected refactors

The large ones are ADR-0014 (a shared ingest loop) and ADR-0015 (a generic
lifecycle controller). These are smaller:

| Proposal | Why not |
|---|---|
| Trim withheld records by what the index let go | Regresses Representations whose init was refused |
| One module for the live window | Decided against; each reader keeps its own rules. No reason was recorded |
| Let the ingest-time record win over `tfdt` | VOD timing would be less accurate |
| HLS planning as a pure step outside `enqueueNew` | It needs the watcher's shared lock between detecting and classifying, and would reopen ADR-0014 |
| Compare the codec parameters of Export's MPEG-TS by field | The byte comparison is enough unless `tsdemux` starts writing `btrt` |
| A `LetGo` check for HLS like the one DASH has | Not needed: a test with 130 segments showed so |
| Split `dashdecrypt/registry.go` | Decided against; no reason was recorded |
| Captured payloads, or a regular expression over Go source, to keep names equal in Go and JavaScript | `internal/httpapi/testdata/admin-names.json` is checked in and guarded by a Go test. Production code gets no list for it |

## Kept on purpose

Code that looks removable:

| What | Why it stays |
|---|---|
| `Manager.Stop`, `SetSpaceFunc`, `RefreshSpace` | Test helpers, without a production caller. An operator's stop is `Manager.StopChannel` |
| `SetOnVODReady`, `vodOutcome` | An optional observer, and a seam for tests |
| The history trimmer's walk when it starts | Files can be deleted by hand while a channel is stopped (ADR-0017) |
| The version guard in `hlsingest/state.go` | A file with another layout is discarded, not misread |
| `(syncErr, err)` in `channel/store.go` | A change that is written but may not survive a crash is not a failed change |
| Dropping an unreadable withheld entry with a warning | The AdaptationSet's decision must still load, or its next segments would be stored as ciphertext beside clear ones |
| The admin login's failure delay and log line | Slows down guessing |
| The copies of small helpers (`copyFile`, `seq`) in tests | Decided to leave them. No reason was recorded |

The reverse also holds: a runtime is always complete, because `Manager.start`
sets its source, progress, broker and lifecycle context. Do not add nil checks
for them as defensive code; tests use `completeRuntime` or `startForTest`.

## Channels and ingest

- A channel that is ingesting publishes each segment when it is stored, for a
  DASH source as for an HLS one; no track waits for another before it is
  published. Where tracks are listed from and to is decided by the manifest
  rules (ADR-0020).
- A Representation whose request has had no byte for 5 s is unanswered until
  one of its requests ends without error. A fetch worker takes another of its
  segments when none of its requests is in progress and the unanswered
  Representations together have fewer than `fetch_workers` - 1 (at least 1) in
  progress. The requests in progress when it becomes unanswered continue, and
  `segment_timeout` is unchanged. A fixed limit of one request per
  Representation was rejected: with 4 workers and two tracks it would leave 2
  workers unused. A request that ends without error is one whose whole body
  was read, whatever becomes of the segment afterwards.
- Until a Representation is unanswered, a fetch worker takes its segments as
  any other's. When `fetch_workers` of its requests are in progress by then
  and none gets a byte, they hold every worker until `segment_timeout` ends
  them. Starting the segments of a Representation that has had no
  request end without error one at a time was rejected: it would slow the
  start of every channel, and needs a record of which Representations have
  answered.
- Finite work is not dropped when the queue is full, and pending work drains
  before a VOD is published.
- When `channels.json` cannot be written, the configuration in memory does not
  change. The media checkpoint of a VOD transition ignores cancellation; the
  source checkpoint, which may fetch keys, is capped at 60 s. Persisting a live
  key is best effort.
- After a restart of a live channel a trick-mode track is taken for video until
  its first commit: nothing on disk says which tracks follow (ADR-0020).
- A static origin that turns live again is promoted by `superviseSource` only,
  when a run returns. A restored channel that waited once shows live until the
  re-read has listed the source.
- A restored DASH VOD without its origin MPD starts as VOD failed, and a retry
  reads the file again.
- The last start failure is kept in memory only and cleared by a working start
  or a delete. Every failed start is logged.
- A refused HLS segment followed by an accepted one closes up the timeline.
  Reserving its slot was rejected.
- The DRM switches default to off in the form and in the API.
- An HLS decrypt channel cannot be edited into a DASH one: recreate it.

## DASH and HLS output

- A level's own SegmentTemplate, SegmentList or SegmentBase is never replaced
  by another kind inherited from above, which differs from Shaka in mixed
  cases. SegmentList and SegmentBase inherit only the timescale and the
  presentation time offset.
- A Period has one `presentationTimeOffset` anchor. Audio and video set it, and
  subtitles and trick-mode tracks follow it. The anchor is not earlier than
  the media time 0 of the stored Representation with the smallest offset, a
  subtitle's included. When that leaves all the audio and video a VOD's DASH
  manifest lists of a Period before its start, the VOD's manifests are served
  as they are and a VOD warning names the Period.
- What a manifest leaves out so that a player can play through is ADR-0020. A
  hole that fills after a player has passed it stays as it is: Shaka skips that
  one segment.
- A dynamic manifest lists a track that has nothing stored with an empty
  `SegmentTimeline`, although dash.js 5.3.0 refuses it, and leaves the
  Representation out when a sibling in its set is stored.
- An HLS VOD whose default audio is short ends with it for a viewer who never
  chose another audio.
- An existing `local.mpd` changes only when its VOD is published again.
- A channel configuration is served for a Period only when every served audio
  Representation has one: otherwise Shaka's default choice moves to another
  track, such as a commentary. `CHANNELS` in the HLS master of a DASH source
  follows the same all-or-none rule over every rendition listed, which is
  stricter than Shaka; an HLS source's renditions keep the `CHANNELS` they
  were discovered with.
  `local.mpd` applies the rule to what it writes, so it can differ from the
  served manifest.
- An HLS audio `NAME` from a DASH source is the first Label, trimmed, or the
  language when the Label cannot be quoted (`hlsdesc.QuotableName`). Only the
  first Label is tried, and names are not made unique.
- The HLS master lists the default audio first, because Shaka starts on the
  first one listed.
- `EssentialProperty` is carried, except for the `urlparam` and `pattern`
  schemes, which are about requests to the origin. No AdaptationSet id is
  written, so players do not link trick-play tracks.
- The PlayReady `pssh` of the manifest and of the served init are rewritten
  alike, because dash.js compares them byte by byte: never change only one. The
  `pssh` in media segments (`moof`) is not rewritten.

## Decryption and Export

- A brief 404 while a conversion swaps its files in is accepted.
- A DASH decrypt VOD can still fetch withheld segments when it starts, so do
  not write that a VOD never contacts its source.
- A stored AAC track's last frame decoding to 768 samples is not a defect.
- The download is a plain link. `Runner.File` fails an Export only when its file
  does not exist.
- Exports made before they had their own directory are not migrated; there is an
  upgrade note. The free-space figure covers `data_dir` only.

## Viewers on slow links

- Text responses (pages and their scripts, MPDs, playlists, JSON) are sent
  with gzip to a client that accepts it, by one middleware. Media, keys and
  the export download are not. Precompressing the static files was rejected:
  a browser fetches each once per version.
- A stored media file is given up when the client takes less than one write
  (32 KiB) in 30 s, not when the whole file takes longer than 30 s. Other
  responses keep the 30 s limit, and the export download has none.

## Pages and their files

- A page is fetched again on every visit and names its own files by URLs that
  carry the version of their content (`/admin/~<version>/…`,
  `/player-assets/~<version>/player/…`), which a browser keeps for good. The
  admin and the player page have a version each; a vendor file keeps the
  version in its name. ETags alone were measured and rejected: every file
  still costs a request on each visit.
- An old version in a URL still gets the current file, to be asked for again:
  a page left open across an upgrade keeps working.
- A mount serves the files of its site's bundle, of `shared/` and of
  `vendor/`, and answers 404 for any other embedded file: `/player-assets/`
  for the admin's files and the player's page, `/admin/` for the player's.
- A page preloads every module among its own files. A test follows the
  imports, so a module that nothing imports fails it.

## Metrics

- Beyond ADR-0019: `/metrics` is public, and there is no Grafana dashboard.
- The collector holds a function, not the Manager (see "What deadcode should
  print" in [`testing.md`](testing.md)).
- Withheld series exist only for DASH decrypt channels, and Export metrics have
  no channel label.
- A request whose handler panics is logged and counted as a 500. A status that
  was already sent stays with the client.

## Waiting for a real source or a later feature

Not rejected, and not worth building yet:

- A DASH source whose audio and video media clocks differ, which costs its VOD
  segments at both ends; media time that goes back inside a Period; a
  `presentationTimeOffset` that moves with the live window.
- `$Bandwidth$` in a DASH template.
- FairPlay, SAMPLE-AES and failover between CDNs (ADR-0002), ClearKey key
  fetching (ADR-0010).
- A `state` field in the channel status, which comes with webhooks.
- One resolver for public channel requests, which comes with access control for
  playback.
