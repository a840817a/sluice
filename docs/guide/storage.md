# Storage

What the gateway keeps on disk, how to bound it, and what happens when space runs low.

## Disk grows without limit by default

`store.cleanup` defaults to `disabled` and `store.history` to `all`: segments are
never deleted. On a bind mount you can see that happening. In a **named volume you cannot** — it grows
inside the engine's storage until the host disk fills and unrelated services
start failing. A live channel running for days makes this a matter of when.

The bind mount at `./data` is the default for exactly this reason. If you switch
to a named volume (`DATA_MOUNT=sluice-data`), watch it:

```bash
docker system df -v | grep sluice-data
```

`history` is what bounds the growth: see [Bounded history](#bounded-history).
`cleanup: on_expire` deletes a segment when it leaves the live window, and only
for a channel whose history is `window`. For `all` it deletes nothing, and
`limited` deletes by its own limits whatever `cleanup` says. Note the volume also
holds AES-128 content keys, so it is not merely a disposable cache.

To see the use from the gateway, read `GET /admin/api/disk` or the
`sluice_channel_disk_bytes` and `sluice_data_dir_free_bytes` metrics (see
[Disk use](api.md#disk-use)). When free space runs low the gateway warns and then holds
ingest rather than let writes fail (see [Low free space](#low-free-space)).

## Low free space

The gateway reads the free space of the filesystem under `data_dir` at start and
every 30 seconds, and acts on two levels, `store.low_space.warn` (default `10GiB`)
and `store.low_space.stop` (default `2GiB`). A size is an integer followed by `B`,
`KiB`, `MiB`, `GiB` or `TiB`, or `0`, which turns that level off. A size that does
not parse, or a `warn` that is not larger than `stop` while both are on, fails at
start with an error naming the key.

- **Below `warn`:** the gateway only says so: a log line, `low_space.state` `"warn"`
  in `GET /admin/api/disk`, and the metric `sluice_data_dir_low_space_state`.
- **Below `stop`:** every channel that ingests (mode `live` or `static_ingesting`)
  stops fetching and writing segments. A fetch already under way finishes. The
  channel keeps its mode and shows an `ingest_hold` in its status. A static source
  loses nothing: its remaining segments are fetched once the hold ends, and a
  channel whose origin ends meanwhile becomes VOD only then. A live source goes on
  moving: a segment that leaves the origin's window while the channel is held is not
  fetched, and is counted in `segments_dropped` (it is not a `segments_failed`),
  so the channel has a gap where the hold was.
- **Resuming:** the hold ends when free space is back to **twice** `stop`, so a disk
  hovering at the level does not start and stop ingest on every reading. A channel
  created, restarted or restored to live during a hold is held from its first task,
  and a gateway that starts below `stop` holds its channels before they write a
  segment.
  A filesystem smaller than twice `stop` (4 GiB with the default) can never leave a
  hold by itself: the gateway logs a warning at start-up, and `stop` should be
  lowered or the filesystem enlarged.
- **What keeps working:** everything stored plays as before and `/healthz` still
  answers 200. No admin action is refused. A manual transition to VOD completes,
  and writes what the channel had already queued. VOD channels, the fetch of
  withheld segments into a VOD (key rotation) and Exports are not held. Small
  files (sidecars, `decrypt.json`, `hls-source.json`, saved manifests) are still
  written.
- **Nothing is deleted** because space is low. Freeing room is up to the operator.
  A `limited` history (see [Bounded history](#bounded-history)) is a separate thing:
  its limits do not read free space and a hold does not stop them.
- If the platform cannot report free space the hold never engages. A failed reading
  leaves the state as it was, and is logged once per run of failed readings: as a
  warning that low-space protection is off until the space can be read, or, during
  a hold, that ingest stays held. With `warn` and `stop` both 0 nothing is logged.

## Bounded history

`history` says how much of a channel's past stays on disk and is served. A channel
sets it with `history`, `history_max_age` and `history_max_bytes`; the same three keys
under `store` are the default of every channel that sets no `history` of its own.
Such a channel inherits the whole block, limits included, and a channel that sets
`history` uses only the limits it sets itself. A `PUT` that leaves `history` out sets it
back to inheriting.

- **`all`** (the default): keeps every segment, whatever `store.cleanup` says. A channel
  whose origin ends becomes a VOD of everything stored.
- **`limited`**: keeps everything within the limits and deletes the oldest segments
  beyond them, as below. `store.cleanup` does not matter to it.
- **`window`**: serves only the live window (`window.depth`). With
  `store.cleanup: on_expire` a segment that leaves the window is deleted; with `disabled`
  it stays on disk, no longer served, and a VOD transition finds it again.

`history_max_age` is a Go duration such as `168h`; there is no day unit, so `7d` is
refused. `history_max_bytes` is a size in the style of `low_space`: an integer followed
by `B`, `KiB`, `MiB`, `GiB` or `TiB`, such as `500GiB`. `limited` needs at least one.
`0` (`0s` for the age) or an empty value means no such limit, and a limit under another
mode is refused so that a mistyped mode cannot hide it. A bad value in `config.yaml`
fails at start with an error naming the key (`store.history_max_age: invalid duration
"7d" ...`); through the Admin API it is a 400 whose field is `history`,
`history_max_age` or `history_max_bytes` and whose code is `invalid_value`, `required`
(`limited` with no limit) or `not_applicable` (a limit with another mode). `store.history`
is read when the gateway starts, so a changed default reaches an inheriting channel at
the gateway's next start.

**What `limited` deletes, and when.** Each Live channel is checked a minute after it
starts and every minute after that. Within each Representation the oldest segments go,
as a run by segment number, so a trim never leaves a hole in the middle. A segment goes
when either limit says so:

- **Age:** the media newer than it in the same Representation (and in the channel's newer
  periods) adds up to `history_max_age` or more. Each Representation is counted by its own
  segment durations, back from its own newest segment, not by one clock shared by the
  tracks.
- **Bytes:** the channel's `disk.data_bytes` (see [Disk use](api.md#disk-use); every file in
  its directory under `data_dir`, less the decrypt conversion's staging directory) is over
  `history_max_bytes`. That figure is the last walk of the directory, moved by every segment
  stored and deleted since (a walk takes off what was deleted while it ran). The byte limit
  waits for a new walk when the channel starts, and after files were removed without being
  counted, as the decrypt conversion's swap does; a channel with no walk yet is not trimmed
  by bytes.

A Representation always keeps its newest `window.depth` plus `window.safe_edge_buffer`
of media (126 s by default), so a limit shorter than that acts as that window, and the
gateway logs a warning at start. A file modified less than `history_max_age` ago (or
less than that live window ago, if longer) is kept, and so is every segment after it in
its Representation: files copied or restored into the directory stay until their
modification time ages. For the byte limit the guard is the live window alone.

**What it never deletes.** The live window. Any channel that is not Live (static
ingesting, transitioning, VOD, VOD failed), and a DASH channel before it has accepted an
MPD. A period the origin still lists keeps its `init.mp4`, its `segments.jsonl` and its
newest segment in each Representation, and so does one it omits whose newest segment
is no older than the oldest listed period's (an MPD from a lagging edge may omit the
current period); any other period the origin no longer lists is removed whole: its
segments, inits, sidecars and then its empty directories. Nothing else in the
channel directory is touched: `origin.mpd` (the channel's and each period's),
`decrypt.json`, `keys.json`, `hls-source.json` and the VOD's files stay.

A `limited` channel is served as an `all` one is: the DASH manifest advertises a 24-hour
time-shift depth and the HLS playlists list everything stored. The manifest lists only
segments still stored, and a player that asks for an earlier one gets a 404. A restart does not fetch a
trimmed segment again, and raising a limit brings nothing back. The VOD of a `limited`
channel holds what the trim left.

**Changing it.** A change to `history`, `history_max_age` or `history_max_bytes` restarts
a running channel, except a VOD. The values are compared as parsed, so `60m` and `1h`, or
inheriting and writing the default out, are no change. The admin page's channel form
has no inherit choice: a new channel starts on the option the gateway default amounts to
(its limits filled in), and the edit form of an inheriting channel shows the history it
runs under; saving sends it explicitly, so the channel then keeps its own setting and no
longer follows a later change of the default. Only while the page does not know the
default yet does the select offer "Use the gateway default", which sends no `history`. The form
asks for confirmation before a change that deletes. Restoring a VOD to live starts a new
run of the channel, so a restored `limited` channel starts trimming, and a restored
`window` one under `on_expire` starts deleting what lies beyond its window.

**Looking at it.** Each channel's status (`GET /admin/api/channels` and
`.../{channelID}/status`) has a `history` object for every configured channel, the
history it runs under, inherited or not:

```json
"history": {"mode": "limited", "max_age_seconds": 604800, "max_bytes": 536870912000,
            "trimmed_files": 1200, "trimmed_bytes": 1258291200,
            "last_trimmed_at": "2026-12-09T03:00:00Z"}
```

`max_age_seconds` and `max_bytes` are left out when there is no such limit. For a running
channel whose history is `limited`, the trim fields count since the channel last started
and are left out while zero. `over_limit: true` means the channel is over
`history_max_bytes` by more than lies outside its live window, which is never trimmed (the
figure also counts files that are not segments, such as inits and playlists). `GET
/admin/api/disk` has `history_default`, the gateway's `store` block as written
(`history`, `history_max_age`, `history_max_bytes`). The log says what happened:

- `channel history`, at each start of a channel: the mode, the limits and whether they are
  inherited.
- `trimmed history`, for each pass that deleted: `files`, `bytes`, `periods_removed` and the
  `rule` (`age`, `bytes` or `age+bytes`).
- `history is over history_max_bytes, and what is over lies inside the live window`, once
  each time `over_limit` begins; `history trim failed`; and
  `history_max_age is shorter than the live window span; the span applies instead`.
- `channel's stored history does not parse; it keeps all its history until the setting is
  fixed`: a hand-edited `channels.json` value that does not parse runs as `all`.

`.tmp-*` files, the leftovers of a write that was killed, are removed from each
Representation directory whenever a channel starts and in the rebuild of a VOD
transition; nothing outside Representation directories is swept.

## Disk layout

```
{data_dir}/
├── channels.json                              # Persistent channel configs
└── {channelID}/
    ├── origin.mpd                             # Last origin MPD (DASH); a VOD restarts from it
    ├── manifest.mpd                           # VOD manifest written at transition (never read back)
    ├── local.mpd | local.m3u8, local_N.m3u8   # VOD playlists with relative URLs (+ local_key_*.key)
    ├── hls-source.json                        # HLS variants + key registry (HLS only)
    ├── keys.json                              # Cached AES-128 keys (HLS, 0600)
    ├── .decrypt-staging/                      # Only while stored media is converted to clear (DASH decrypt)
    └── periods/
        └── {periodID}/
            ├── origin.mpd                     # The origin MPD that described this period (DASH)
            └── {mediaType}_{asID}/            # e.g. video_0, audio_1, text_2
                ├── decrypt.json               # Decrypt state and withheld segments (DASH decrypt only)
                └── {repID}/
                    ├── init.mp4               # Init segment (fMP4 only)
                    ├── segments.jsonl         # Per-segment timing/key sidecar
                    └── {segNo}.m4s            # Media segments (.m4s | .ts | .vtt)
```

Exports are not in there. They have a directory of their own, `store.export_dir` (default
`./exports`), which can be on another disk (see [Export](export.md#files-and-jobs)):

```
{export_dir}/
└── {channelID}/
    ├── {title}-{first 8 characters of the Export ID}.mp4
    └── {exportID}.json                        # What the Export is and how it ended
```

Low free space, above, is about the filesystem under `data_dir` only. An Export checks the
filesystem under `export_dir` before it starts.

`{periodID}` and `{repID}` are written as is when they consist only of letters, digits,
`.`, `_` and `-`. Any other ID — including the empty ID of a DASH period with no `id`
attribute — is written `~` followed by the ID in unpadded base64url, so an origin ID can
neither vanish from the path nor lead outside the data directory (ADR-0006).

The sidecar exists because MPEG-TS carries no container timing: an HLS index cannot be
rebuilt from the segment files alone, so segment durations, discontinuities, and key
material are recorded alongside them.
