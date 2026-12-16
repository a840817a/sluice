# Export

An Export packages a VOD channel's chosen Representations (one video, any number of audio)
into one regular MP4. Samples are copied, never re-encoded, and the muxer is pure Go, so the
image still needs no ffmpeg ([ADR-0011](../adr/0011-export-remuxes-in-pure-go.md)).

Start one with the 「匯出」 button on a running VOD channel's detail, or through the API:

```bash
curl -u admin:changeme -X POST http://localhost:8080/admin/api/channels/my-channel/exports \
  -H "Content-Type: application/json" \
  -d '{"video_rep": "video/avc1", "audio_reps": ["audio/und/mp4a.40.2"]}'
```

## Checking a selection first

`POST .../exports/preflight` takes the same body and always answers 200: whether it is
`eligible`, the `reasons` if not, the selectable `options`, the segments it lacks (`holes`),
`estimated_bytes` and the free space.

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

| Reason | When |
|---|---|
| `missing_key` | A KID, or an AES-128 key, the gateway does not hold. A KID that only a media segment's own sample group names is found while the job runs, and fails it with the same code |
| `passthrough_encrypted` | Encrypted DASH in key mode `passthrough` |
| `unsupported_scheme` | Any scheme but `cenc` and `cbcs`, and an init with more than one encrypted track, as the channel's own decryption refuses it |
| `hls_cenc` | Encrypted HLS fMP4 |
| `unsupported_codec` | A codec outside the list above, which the reason names; or a stream the Export would take that none of the segments read carries parameters for (video without SPS and PPS, audio without samples) |
| `codec_params_differ` | Codec parameters that differ from the previous Period's |
| `discontinuity_mismatch` | The selected Representations' discontinuities do not line up |
| `ts_sample_aes` | SAMPLE-AES and SAMPLE-AES-CTR, detected from the encrypted stream types in the programme map (0xdb, 0xcf, 0xc1, 0xc2) |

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
- One Export runs at a time and the rest queue. While one is active, restart, restore-to-live and
  a config update that restarts the channel are refused with 409.
- An Export that is queued or running when the gateway stops is marked `failed`
  (`gateway_restarted`) and its temp file removed, as is one a crash left behind at the next
  start.
