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

- **A shared DASH/HLS ingest loop** (ADR-0014) and **a generic lifecycle
  controller** (ADR-0015) were studied again on 2026-12-06 and rejected again.
  So were the smaller helpers ADR-0014 could suggest (a shared broker offer,
  HTTP status text, first-poll handling): their semantics differ, and mapping
  to `StatusError` would show DASH source URLs in the admin page.
- **Trimming withheld records by what the index let go.** It would regress
  Representations whose init was refused.
- **One module for the live window.** The window rules stay with each reader.
- **Letting the ingest-time record win over `tfdt`.** VOD timing would be less
  accurate.
- **HLS planning as a pure step outside `enqueueNew`.** It needs the watcher's
  shared lock between detecting and classifying, and would reopen ADR-0014.
- **Comparing Export's MPEG-TS codec parameters by field.** The checks stay
  byte comparisons, unless `tsdemux` starts writing `btrt`.
- **A `LetGo` check for HLS like the one DASH has.** HLS does not need it; a
  test with 130 segments showed so.
- **Splitting `dashdecrypt/registry.go`.**
- **Captured payloads, or a regular expression over Go source, to keep names
  equal in Go and JavaScript.** `internal/httpapi/testdata/admin-names.json` is
  checked in and guarded by a Go test; production code gets no list for it.

## Kept on purpose

- `Manager.Stop`, `SetSpaceFunc` and `RefreshSpace` have no production caller:
  they are test helpers. An operator's stop is `Manager.StopChannel`.
- `SetOnVODReady` is an optional observer, and `vodOutcome` a seam for tests.
- The history trimmer walks the directory when it starts: the walk covers files
  deleted by hand while the channel was stopped (ADR-0017).
- The version guard in `hlsingest/state.go`, the `(syncErr, err)` results and
  the atomic writers in the stores, and dropping an unreadable withheld entry
  with a warning.
- The admin login's failure delay and log line.
- A runtime is always complete: `Manager.start` sets its source, progress,
  broker and lifecycle context, so nothing nil-checks them. Do not add such
  checks as defensive code; tests use `completeRuntime` or `startForTest`.

## Channels and ingest

- Finite work is not dropped when the queue is full, and pending work drains
  before a VOD is published.
- When `channels.json` cannot be written, the configuration in memory does not
  change. The fsync of a media checkpoint cannot be cancelled and is capped at
  60 s. Persisting a live key is best effort.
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
- A Period has one `presentationTimeOffset` anchor. Audio and video set it and
  text follows it.
- The live cut after a hole (`liveCutWait`) waits per audio or video
  AdaptationSet, not per Representation. Text does not hold it, and neither
  does a Representation without timing. A hole that fills late stays as it is.
- Audio and video start together, after a wait of at most 10 s, for DASH
  manifests only.
- A dynamic manifest lists a track that has nothing stored with an empty
  `SegmentTimeline`, although dash.js 5.3.0 refuses it, and leaves the
  Representation out when a sibling in its set is stored.
- MPEG-TS VODs are not cut to where the tracks overlap. An HLS VOD whose
  default audio is short ends with it when no other audio was ever chosen.
- A channel configuration is served for a Period only when every served audio
  Representation has one: otherwise Shaka's default choice moves to another
  track, such as a commentary. `CHANNELS` in the HLS master follows the same
  all-or-none rule over every rendition listed, which is stricter than Shaka.
  `local.mpd` applies the rule to what it writes, so it can differ from the
  served manifest.
- An HLS audio `NAME` from a DASH source is the first Label, trimmed, or the
  language when the Label cannot be quoted (`hlsdesc.QuotableName`). Only the
  first Label is tried, and names are not made unique.
- The HLS master lists the default audio first, because Shaka starts on the
  first one listed.
- `EssentialProperty` is carried, except for the `urlparam` schemes. No
  AdaptationSet id is written, so players do not link trick-play tracks.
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
- FairPlay and SAMPLE-AES, failover between the CDNs of an HLS source, and
  fetching ClearKey keys.
- A `state` field in the channel status, which comes with webhooks.
- One resolver for public channel requests, which comes with access control for
  playback.
