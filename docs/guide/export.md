# Export

An Export packages a VOD channel's chosen Representations (one video, any number of audio)
into one regular MP4. Samples are copied, never re-encoded, and the muxer is pure Go, so the
image still needs no ffmpeg ([ADR-0011](../adr/0011-export-remuxes-in-pure-go.md)).

Start one with the "Export" button on a running VOD channel's detail, or through the API:

```bash
curl -u admin:changeme -X POST http://localhost:8080/admin/api/channels/my-channel/exports \
  -H "Content-Type: application/json" \
  -d '{"video_rep": "video/avc1", "audio_reps": ["audio/und/mp4a.40.2"]}'
```

## Checking a selection first

`POST .../exports/preflight` takes the same body and answers 200 whether or not the selection can
be exported. The answer says whether it is `eligible`, the `reasons` if not, the selectable
`options`, the segments it lacks (`holes`), `estimated_bytes` and the free space.

- An empty body evaluates the default selection: the highest quality video and the preferred
  audio.
- `period_id` limits the file to one Period; without it all Periods are joined.
- A selection whose only problem is missing segments has `overridable: true`; start it with
  `"allow_holes": true` to skip them.

## What is eligible

| Stored as | Eligible |
|---|---|
| Clear fMP4 (DASH, or HLS fMP4/CMAF) | Yes |
| DASH CENC (`cenc`) or CBCS (`cbcs`) ciphertext, channel in `decrypt` key mode | Yes, when the gateway holds every key (below) |
| HLS MPEG-TS, clear or AES-128 | Yes, with the codecs below |
| Other encrypted media | No; the reasons are under [Why an Export is refused](#why-an-export-is-refused) |

Whether a Representation is encrypted is judged from the stored init, so a directory the
gateway already converted exports as it is.

### Encrypted DASH

A `decrypt` channel can still hold ciphertext on disk, for example because the keys were added
after the asset went VOD ([ADR-0010](../adr/0010-decrypted-dash-adaptation-sets-are-rewritten-in-place.md)).
It exports once the gateway holds every key the chosen AdaptationSets need, including those a
key rotation names in the init's sample groups.

The Export decrypts in memory while it writes the file: the stored files are never modified, the
origin is never contacted, and the file has plain `avc1`/`mp4a` sample entries with no `sinf`,
`pssh` or `senc`.

### Muxed fMP4

A muxed fMP4 Representation (one init with an audio and a video trak, as some HLS fMP4
Representations have) is a video option that also carries audio. Choosing it brings its first
audio track; choosing a separate audio Representation as well replaces that track, and further
embedded audio tracks are ignored. `included` in the preflight lists the tracks the file will
hold.

### MPEG-TS

The demuxer serves Export only; ingest and playback still never parse TS (ADR-0011).

- **Codecs.** H.264 and H.265 video; AAC, MP3, AC-3 and E-AC-3 audio. The streams each Period's
  first segment lists decide, and anything else (MPEG-2 or MPEG-4 video, DTS, AAC-LATM, AC-3
  carried as DVB private data, and so on) is refused.
- **What a Representation holds** is read from its stored segments, because every HLS
  Representation is "video" to the index, audio-only ones included: the streams that the first
  segment of its first Period lists, each described by the first of that Period's first eight
  segments that carries its codec parameters.
- **What the preflight reads.** At most the first eight segments of each Period it judges,
  because a TS stream carries its codec parameters in every segment rather than in an init. A
  change later inside a Period is past what it reads: the preflight still reports the Export
  eligible, and the job fails as `codec_params_differ` while it indexes the segments, before it
  writes any of the file.
- **Embedded audio.** A muxed Representation brings its first audio stream, as with fMP4. An
  unsupported embedded audio stream stops the export only when it would be taken: a separate
  audio Representation replaces it.
- **Timing.** The real PTS and DTS of the bitstream are used (33-bit wraps are unwrapped). What
  follows an `EXT-X-DISCONTINUITY` is joined to what came before it as a new Period is, aligned
  by ordinal across the selected Representations.
- **AES-128.** Ciphertext of a `passthrough` channel is decrypted in memory with the keys the
  gateway stored in `keys.json`, never by asking the key server. Only TS can be AES-128
  ciphertext on disk: ingest validates fMP4 segments as they come, so encrypted fMP4 never
  reaches the disk.
- **Missing records.** A TS segment the index never recorded (no sidecar entry, so no key or
  time) counts as a missing segment.

## Why an Export is refused

A refused start answers 409 with the code `export_rejected` and lists why in `reasons`, and the
missing segments in `holes`. It answers 507 instead when disk space is the only reason. The preflight
lists the same `reasons`. Each has a `code`, and where they apply a `detail` for people, the `rep_id`
and the `period_id`.

| Reason | When |
|---|---|
| `channel_not_running` | The channel is stopped, or failed to start |
| `not_vod` | The channel is not in VOD mode |
| `rep_unknown` | No Representation has that ID, or it is of the other kind: an audio one as `video_rep`, or a video one in `audio_reps` |
| `rep_ambiguous` | The same Representation ID appears in more than one AdaptationSet |
| `rep_missing_in_period` | A selected Representation has no segments in a Period the file would hold, or its init there is not stored or cannot be read. Every Period of the channel counts unless `period_id` names one |
| `missing_key` | A KID, or an AES-128 key, the gateway does not hold. A KID that only a media segment's own sample group names is found while the job runs, and fails it with the same code |
| `passthrough_encrypted` | Encrypted DASH in key mode `passthrough` |
| `unsupported_scheme` | Any scheme but `cenc` and `cbcs`, and an init with more than one encrypted track, as the channel's own decryption refuses it |
| `hls_cenc` | Encrypted HLS fMP4 |
| `unsupported_codec` | A codec outside the list above, which the reason names; or a stream the Export would take that none of the segments read carries parameters for (video without SPS and PPS, audio without samples) |
| `codec_params_differ` | Codec parameters that differ from the previous Period's |
| `discontinuity_mismatch` | The selected Representations' discontinuities do not line up |
| `ts_sample_aes` | SAMPLE-AES and SAMPLE-AES-CTR, detected from the encrypted stream types in the programme map (0xdb, 0xcf, 0xc1, 0xc2) |
| `holes` | Segments are missing between the first and the last one known. The only reason `"allow_holes": true` lifts |
| `disk_insufficient` | The filesystem under `export_dir` has less free than the estimated size (the exact one, once the job has worked it out) plus 2 % and 64 MiB |

The selection is checked again when the job starts, so an Export that was queued can still fail with
one of these.

## The Export in the API

Starting, cancelling, reading and listing Exports all answer with this object, and a channel's
status carries its latest one, in any state, as `export`.

| Field | Meaning |
|---|---|
| `id`, `channel_id` | The Export, and the channel it was made from |
| `state` | `queued`, `running`, `completed`, `failed` or `canceled` |
| `selection` | What was asked for: `video_rep`, `audio_reps`, `period_id`, `allow_holes` |
| `filename` | The file's name, on disk and as a download |
| `estimated_bytes`, `size_bytes` | The estimate made at the start, and the file's size once it is completed |
| `created_at`, `started_at`, `finished_at` | Times in UTC; the last two are left out until they happen |
| `progress` | `done_bytes` and `total_bytes`, only while it runs |
| `error` | Why it `failed`: `code`, `detail`, and `reasons` when the selection could no longer be exported |
| `orphaned` | `true` when the channel was deleted |

Besides the reasons above, `error.code` can be:

| Code | When |
|---|---|
| `gateway_restarted` | The gateway stopped or crashed while the Export was queued or running |
| `channel_stopped` | The channel stopped while the Export ran |
| `disk_full` | The disk filled up while the file was written |
| `file_missing` | The Export had completed, and its file is gone from `export_dir` |
| `timeline_regression` | A stored decode time runs back past the start of the sample before it |
| `malformed_media` | The stored media cannot be parsed, or has timing or sizes the file cannot hold |
| `io_error` | Any other failure to read or write a file |
| `internal` | A fault of the gateway |

## What the file does not say

Subtitles are not exported. Content missing before the first or after the last known segment
cannot be detected, so the file can be shorter than the original.

## Files and jobs

- Files live in `{export_dir}/{channelID}/` (`store.export_dir`, default `./exports`) next to
  their metadata (`{id}.json`), are created `0600`, and hold clear media.
- A file is named `{title}-{first 8 characters of the Export ID}.mp4`, on disk and as a
  download: `晚間新聞-3f2b8c1e.mp4`. Characters a filesystem may refuse, such as `/` and `:`, become
  `_`, and a long title is cut. A channel without a title gives its ID instead. Renaming the
  channel later does not rename the file.
- Files are kept until deleted, and deleting a channel does not remove them, with or without its
  data: the admin page lists
  the Exports of removed channels so they can be deleted.
- One Export runs at a time and the rest queue. While one is active, restart, stop, restore-to-live and
  a config update that restarts the channel are refused with 409.
- A gateway that is told to stop gives its HTTP requests up to 10 s to end, and Exports go on
  meanwhile. One still queued or running after that is marked `failed` (`gateway_restarted`) and
  its temp file removed, as is one a crash left behind at the next start.
