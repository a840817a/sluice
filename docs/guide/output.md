# Output formats and VOD

Output follows the source, except that fMP4 can be served as either protocol:

| Source | `manifest.mpd` | `master.m3u8` |
|--------|----------------|---------------|
| DASH, clear fMP4 | ✅ | ✅ |
| DASH, encrypted | ✅ | ❌ (HLS DRM signalling is out of scope) |
| DASH, decrypt mode, every AdaptationSet decrypted | ✅ | ✅ |
| HLS, fMP4/CMAF | ✅ | ✅ |
| HLS, MPEG-TS | ❌ (would require remuxing) | ✅ |

## DASH from an fMP4 HLS source

The DASH manifest of an fMP4 HLS source lists each audio language, or other audio the source names, as an AdaptationSet with its language, its name and its number of channels, the source's default first and with role `main`. The number of channels is left out of a Period unless the source's `CHANNELS` gives a plain count for all the audio in it (`16/JOC` counts objects, so it does not). The same audio offered in several audio groups is one AdaptationSet when its codec and channels are the same too.

While such a source is live, the manifest says when the presentation began (`availabilityStartTime`), which a DASH player needs to find the live edge and an HLS playlist does not say. The gateway measures it once, from what the playlist ends with when it is read, and keeps it in the channel's `hls-source.json`, so it is the same on every request and after a restart. The first manifest of a source with separate audio therefore waits until audio and video can both be listed, for at most 10 s after their playlists were first read. Each time the origin starts over, the Period that follows starts when that was measured to have happened.

## Trick-play and image tracks

A DASH source's track made for fast forward and rewind (an `EssentialProperty` of scheme `http://dashif.org/guidelines/trickmode`) is stored like the others. `manifest.mpd` lists it with that property, so that a player does not take it for a quality to play; `master.m3u8`, which has no such mark, leaves it out.

A DASH source's image tracks (an AdaptationSet with `contentType="image"` or an `image/*` MIME type, the thumbnails of a seek bar) are not carried: the gateway fetches none of their tiles, stores none, and no manifest names them. It logs one line at the start of the channel when the source has any.

## What `health` says

A channel's `health` endpoint advertises both its primary and, where available, its alternate manifest URL.

Its `drm` field (`playready`, `widevine`) names the DRM systems the channel's served manifests
signal right now. A system is `true` when its switch is on and an AdaptationSet or Representation
that `manifest.mpd` lists right now carries its ContentProtection or the common `mp4protection` one.
A period the manifest leaves out, such as one a hole in the segment numbers cut off, does not count.

A clear source, a decrypt-mode channel's decrypted content, an HLS source and a channel that serves
nothing yet report neither, whatever the switches say; the switches themselves are
`enable_playready` and `enable_widevine` in the channel config.

The player page configures a license server only for the systems reported, so a clear live channel
plays in a browser without that DRM system. It reads `health` again before each recovery reload,
which picks up a live channel that has become protected.

## Live → VOD transition

When the origin ends, the gateway transitions the channel to VOD. This is not optional and is the same for both protocols: a DASH origin signals the end by changing from `type=dynamic` to `type=static`, an HLS one by every polled playlist reaching `#EXT-X-ENDLIST`. The gateway then:

1. Ingests whatever the final manifest still names
2. Rebuilds the channel index as an unbounded full history, from the segments on disk
3. Switches manifest output to a static (VOD) MPD / a terminated playlist
4. Sets `is_vod: true` in `channels.json`

On restart, channels with `is_vod: true` are restored as VOD directly — no re-ingestion needed.

### What a VOD serves, and `vod_warnings`

What is stored and left out of a VOD stays on disk, in `local.*` and in an [Export](export.md). The channel
status says what was left out, in `vod_warnings`. The lines are recomputed whenever the VOD is
published again (after withheld segments are fetched or an AdaptationSet is converted) and when
it is restored, so storing what was missing clears the line that named it. A line about a step of
the VOD transition that failed (a checkpoint, a file that was not written) is not kept when the
channel is started again, by a gateway restart or by restarting the channel: starting it does not
repeat the step.

**Up to the first hole.** A VOD serves one run of consecutive segment numbers (the oldest run) of
each rendition, so a hole in its stored audio or video ends playback there. There is one warning
for the DASH manifest and one per HLS playlist (renditions that end at the same place share a
line), each naming how far into the VOD it ends and the period. Two kinds of hole are not
reported: one in text or in a trick-play track, which does not shorten the served audio or video
(that track is served cut to its own run), and one in a Representation or rendition that carries
no timing, which says nothing of where playback ends.

**Only what has something stored.** A Representation the source declared that never had a segment
stored (a rendition whose every request failed, a subtitle track that never arrived) is left out of
the DASH manifest and the HLS master playlist. `vod_warnings` names each one, with the size of a
video and the language of audio or text when the source states one. A Representation stored in one
period and missing from another is not named.

> `video Representation "2" (320x180) has no stored segment: the VOD does not offer it`

**Where both audio and video play.** A VOD plays each period from where its audio and its video
have both started to where the first of the two ends, each taken as its longest track. What is
stored outside that is not served, because a player does not start where only one of them is, and
stalls where one ends before the other. Subtitles and trick-play tracks have no say in where a
period starts or ends.

> `video stored for 16s after the audio ends, in period "p0", is not served: the VOD ends where the first of them does`

**Shorter tracks:**

- A second audio track that is shorter than the others is offered to its own end, and a player that
  plays it can stop there until another is selected. The DASH manifest leaves out one that
  misses more than 10 s, at its start or at its end, of what the others of its AdaptationSet
  cover, because there a player picks by itself.

  > `audio Representation "a1" ends 30s before period "p0" does: with this track a player can stop there`
- A video quality that misses more than 10 s at the start or the end of a period is left out of the
  DASH manifest and the HLS master playlist while another covers the period, because players pick a
  quality by themselves.

  > `video Representation "v1" ends 24s before period "p0" does: left out of the VOD`
- One segment left over at either end, or a track that ends within half a segment of the others, is
  not reported.

The VOD of an HLS source in MPEG-TS is not cut to where its tracks overlap, because they do not say
where they are beside one another.

**A period that plays nothing.** A period starts no earlier than the `presentationTimeOffset`
values its source declared allow. When those offsets put all the audio and video the DASH manifest
lists of a period before its start (audio and video that declare an offset of 100 s while their
media starts at 0, beside a subtitle track that declares none), a player presents none of that
audio and video: the gateway's player page requests no segment and shows its spinner. The
files stay on disk.

> `DASH manifest plays nothing of period "p0": the offsets the source declared put all the audio and video it lists before the period's start`

### How much history it covers

How much history the VOD covers is decided long before the transition, by the channel's `history` (default `all`) and, for `window`, `store.cleanup`: the rebuild can only find what is still on disk, so a `limited` channel's VOD starts where its trim left it.

### Undoing and forcing a transition

To undo a transition that fired on an origin hiccup, `POST .../restore-to-live` ("Restore to live" in the admin UI). Nothing is deleted by the restore itself, and the channel goes back to live ingest under its history (a `limited` one trims, and a `window` one under `on_expire` deletes what lies beyond its window, see [Bounded history](storage.md#bounded-history)), and the automatic transition is suppressed until the origin delivers a new segment — otherwise the still-finished origin would send it straight back to VOD.

To manually trigger (e.g., when the origin doesn't signal end-of-stream):

```bash
curl -u admin:changeme -X POST \
  http://localhost:8080/admin/api/channels/my-channel/transition-to-vod
```

## What a browser or a CDN may keep

| Response | `Cache-Control` |
|---|---|
| The admin and player pages | `no-cache`: asked for again on every visit, answered `304` when unchanged |
| A page's own scripts and styles, by the URL the page names (`/player-assets/~<version>/…`, `/admin/~<version>/…`) | `max-age=31536000, immutable` (`public` for the player) |
| The same files by a URL without the version | `no-cache` |
| The bundled Shaka player | `public, max-age=31536000, immutable` |
| Media and init segments | `public, max-age=3600` |
| MPDs and playlists | `no-cache` |

Pages, scripts, MPDs, playlists and JSON are sent with `Content-Encoding: gzip`
to a client that accepts it, and carry `Vary: Accept-Encoding`. A live HLS
playlist of a channel that keeps its whole history lists every segment and is
fetched every few seconds: a day of 6 s segments is about 840 KB as it is and
40 KB compressed.

A viewer on a link slower than the stream is not cut off while it keeps taking
data: a media response ends only when the client takes nothing for 30 s. A
proxy in front of the gateway has to allow the same, or its own limit on a
response decides.
