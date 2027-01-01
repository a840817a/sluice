# Upgrade notes

## From 0.4.0 to 0.5.0

Replace the image and restart. 0.5.0 starts on the data directory and the `config.yaml` of 0.4.0:
in a test with DASH and HLS channels that were live, VOD and stopped, each kept its state and
served the segments it had stored, byte for byte. No setting, environment variable, route, API
field or metric was renamed or removed.

What answers differently:

- `sluice_segments_published_total`, and `published` in a channel's status: 0.4.0 published a
  segment of a live DASH source, and counted it, when it had passed the A/V barrier. 0.5.0 has no
  barrier and does both when the segment is committed.
- `/player-assets/*` answers 404 for a file of the admin page and for `player.html`. 0.4.0 served
  them there, without a login.
- The admin page and the player page name their own scripts and styles by a URL with a version in it
  (`/player-assets/~<version>/…`, `/admin/~<version>/…`), and pages, scripts, MPDs, playlists and
  JSON are sent with `Content-Encoding: gzip` to a client that accepts it. What a proxy or a CDN in
  front may keep:
  [deployment](deployment.md#what-a-browser-or-a-cdn-may-keep).
- The license proxy leaves out the license server's `Access-Control-Allow-Origin`,
  `Access-Control-Allow-Methods` and `Access-Control-Allow-Headers`; the gateway's own are sent.
- A trick-play track has no say in where a Period of a VOD starts or ends, and a subtitle or
  trick-play track that runs past the audio and video does not lengthen the Period a manifest
  states ([output](output.md)). A VOD of a source with such tracks can start, end or state its
  duration elsewhere than it did under 0.4.0.

## From 0.3.0 or earlier to 0.4.0

**Start 0.4.0 with an empty data directory, and create the channels again.** It does not read what
an earlier release stored, and it does not convert it: a channel has lost its source address, a DASH
VOD ends in `vod_failed`, and an AES-128 HLS VOD is listed but does not play. Keep the old directory
if you may go back to 0.3.0.

Names changed as well, and the old ones are not read. An old name in `config.yaml` or in the
environment is ignored **without a warning**, so a request header for the origin is no longer sent
until it is renamed.

| Where | 0.3.0 | 0.4.0 |
|---|---|---|
| `config.yaml` | `upstream:` | `origin:` |
| `config.yaml` | `live_usefulness_ttl` | Gone |
| Environment | `SLUICE_UPSTREAM_AUTH_HEADER`, `SLUICE_UPSTREAM_AUTH_VALUE` | `SLUICE_ORIGIN_AUTH_HEADER`, `SLUICE_ORIGIN_AUTH_VALUE` |
| Admin API, channel | `mpd_url` | `source_url` |
| Admin API, channel | `hls_key_mode` | `key_mode` |
| Admin API, channel | `keep_all_segments` | `history` (see [Bounded history](storage.md#bounded-history)) |
| Metrics | `mpd_…` | `sluice_…` (see [Monitoring](monitoring.md)) |

Two more things differ from 0.3.0:

- Exports are new, and a container needs a second volume for them, at `/exports`. Re-run
  `bootstrap.sh` or `install-quadlet.sh`, or `make up`, and it is there. A read-only container
  without it refuses to start, and one that is not read-only loses its Exports when it is removed.
- A new channel signals no DRM system unless asked for: `enable_playready` and `enable_widevine`
  are off when a request leaves them out. They were on.

## From an image of `main` built before 0.4.0

These are for a gateway that ran a `sha-…` image or a build of its own, between 0.3.0 and 0.4.0.

- Exports have a directory of their own, `store.export_dir`: `/exports` in the image, `./exports`
  otherwise. They were in `{data_dir}/{channelID}/exports/`.
  - A container needs a second volume at `/exports`. Re-run `bootstrap.sh` or
    `install-quadlet.sh`, or `make up`, and it is there. A read-only container without it refuses
    to start, and one that is not read-only loses its Exports when it is removed.
  - Earlier Exports are no longer listed. Their files stay where they are, count as the channel's
    data, and go when the channel is deleted with its data. To keep one listed, stop the gateway, move
    its `.mp4` and `.json` to `{export_dir}/{channelID}/`, and rename the `.mp4` to the `filename`
    in the `.json`.
- A `channels.json` that still has `keep_all_segments: false` for a channel no longer
  gets the sliding window: the key is ignored, without a warning, and the channel keeps
  everything until it is edited to `history: window` (or the gateway's `store.history` is
  set to `window`). A `true` needs no change.
- New channels signal no DRM system unless asked for: a create request that leaves
  out `enable_playready` / `enable_widevine` now gets them off (it got them on), and the
  admin form's boxes start unticked. So does an edit that leaves them out, which turned
  them on before. Existing channels are unchanged: one stored with the switches on keeps
  them, and a `channels.json` entry written before the switches existed, which names
  neither, keeps both on.
- The first restart of a `window` channel under `store.cleanup: on_expire` deletes the
  segment files it finds beyond the newest 120 per Representation, such as those an earlier
  run under `all` left, when the channel stores its next segment. A Representation the
  restart could not read (its init or segment timing missing) is left alone.
