# DASH decrypt mode

A DASH channel created with `key_mode: "decrypt"` and `content_keys` (see
[Create a channel](api.md#create-a-channel)) stores as clear media what it has the keys for.
Segments are decrypted in place, with no remux.

## What is decrypted

The gateway decides per Period and AdaptationSet. It stores the init as a clear one and
decrypts each segment when both hold:

- the scheme is `cenc` or `cbcs` (`cens` and `cbc1` are not supported), and
- every Representation's `tenc` KID, and every KID in its init's `seig` sample groups, has
  a content key.

The served manifest then drops that AdaptationSet's `ContentProtection`. Any other
AdaptationSet stays encrypted.

A wrong key cannot be detected: its segments decrypt to garbage, not to an error.

## Adding a key later

`POST /admin/api/channels/{id}/keys` adds keys for new KIDs. Keys that complete an
AdaptationSet already stored encrypted convert it to clear in the background, live or VOD.

- An AdaptationSet is converted only once every Representation the MPD lists for it has its
  init stored: one whose init could not be fetched keeps it encrypted until that init is
  stored and its key held.
- A converted AdaptationSet's segment and init URLs carry `?c=1`, so no cache serves the old
  ciphertext. A player that loaded it encrypted must reload.
- An AdaptationSet stored encrypted whose stored segments rotate to a KID with no key is not
  converted when the key in its init arrives: it stays encrypted and its `missing_key`
  warning names the rotation KID. It is tried again when that KID's key is added, or at the
  next start.
- A conversion whose directory swap is stuck halfway blocks the channel's next start until
  you resolve it by hand; the error names both directories.

## Key rotation and withheld segments

Key rotation through `seig` sample groups is supported: each sample is decrypted with the
key of the KID its group names, so every KID a track rotates to needs a key.

A segment whose own sample group rotates to a KID with no key cannot be stored, because its
AdaptationSet is already clear. It is **withheld** (not served), and the KID is listed in a
`missing_key` warning.

**The record.** Each withheld segment is recorded in the AdaptationSet's `decrypt.json` under
`withheld`, per Representation: its segment number, its MPD time and duration, its byte range
where only a SegmentBase index gives one, and the KIDs it lacks (never a key). So the warning
survives a restart. The record is written about once a second, less often as it grows (up to
every 30 seconds for a record of 15 MB), and when the channel stops. A crash loses what
changed since the last write, so a segment withheld then is not fetched into the VOD.

**When the key is added**, the KID leaves the warning at once and the channel fetches the
withheld segments again:

| Channel | How it fetches them |
|---|---|
| Live | On its next poll, those its MPD still lists; the rest once it is VOD, as a VOD does |
| Static ingesting | By enumerating its MPD once more |
| VOD | Once for each recorded segment whose KIDs all have keys. The request is rebuilt from the record and the origin MPD that described its period (`origin.mpd`, or the period's saved copy), however long ago that MPD's live window closed |
| Stopped | Not until its next start, which the key does not trigger: a static MPD is enumerated again, a live channel fetches what its MPD still lists, and once it is VOD it fetches the rest as above |

The VOD then serves them, its saved `manifest.mpd` and local playlists are rewritten, and only
then do they leave `decrypt.json`. Nothing else is fetched: a segment the origin failed to
serve while the channel ingested, or one it listed later, is never asked for, so the VOD grows
by its withheld segments only. A recorded segment the origin fails to serve stays recorded
(with no warning, since the key is held) and is tried again at the next start of the VOD,
and each time a content key is added to the channel.

**What else takes a segment off the record:**

- A live poll stores it after all.
- On a channel with `history: window` and `on_expire` cleanup, its media time (its `tfdt`,
  recorded with it) falls behind the window the channel keeps of its period, or the channel
  has let go of the whole period. There the record holds at most as many segments per
  Representation as its index does, and a VOD of such a channel fetches only withheld segments
  that adjoin, by media time, what it publishes of their period; those of a period it publishes
  nothing of stay recorded but are not fetched.
- On a `limited` channel, the trim has let go of the media time it covers. A VOD of such a
  channel fetches every withheld segment still recorded.

## Warnings

The channel status lists `decrypt_warnings`, each with a `kind`:

| `kind` | Meaning |
|---|---|
| `missing_key` | No key for a KID |
| `unsupported_scheme` | A scheme other than `cenc` and `cbcs` |
| `malformed` | An init or segment could not be read |
| `key_unmatched` | A key no init or segment seen so far uses. A key used only by later segments' `seig` groups is listed until one of them decrypts |
| `conversion_failed` | Converting a stored AdaptationSet to clear failed |
| `hls_closed` | An AdaptationSet is still encrypted, so the channel is not served as HLS |

## Limits to know about

- **Restarting a VOD.** A DASH VOD restarts from the `origin.mpd` its transition saved, never
  from `manifest.mpd`. One whose `origin.mpd` is missing or unreadable comes back VOD failed,
  with the reason in `vod_warnings`, and serves no manifest; retrying the VOD transition reads
  `origin.mpd` again. `manifest.mpd` is still written at the transition, for you to take as it
  is.
- **A Representation that joins late without its key.** A Representation that joins an
  AdaptationSet already stored clear, with a KID that has no key (or a scheme that cannot be
  decrypted), is not stored: its init is refused, none of its segments are stored, and it gets a
  `missing_key` (or `unsupported_scheme`) warning. It is hidden until then: the DASH manifest
  and the HLS master playlist leave it out, also after a restart.
  - When its key is added, a live channel that is still polling its origin fetches its init and
    the segments the origin lists again right away; the Representation then appears and the
    warning clears.
  - A live or static-ingest channel that fetches nothing more (a stalled stream, or a static MPD
    already enumerated) tries again only when it is restarted while still ingesting.
  - The segments dropped while its init was refused for want of the key are recorded as
    withheld, so a channel that is already VOD fetches its init and those segments once, as for
    other withheld segments.
- **Text at the live edge.** A text (or unknown media type) AdaptationSet's segment withheld at
  the live edge may, once fetched into the VOD, publish one more segment of it than the A/V
  barrier had let through while live.
- **Players checked.** Playback was checked in Chromium with dash.js 4.7.4 and hls.js 1.5.17:
  `cbcs` with every key, and `cenc` converted after a key was added, over DASH and HLS,
  including `?c=1` URLs. Whether Safari/AVFoundation accepts the `free` boxes inside `traf` is
  untested.
