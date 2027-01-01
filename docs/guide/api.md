# API

## Public endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/` | Landing page |
| `GET` | `/healthz` | Health check |
| `GET` | `/metrics` | Prometheus metrics |
| `GET` | `/player/{channelID}` | Standalone browser player (no auth) |
| `GET` | `/player-assets/*` | The player page's scripts and styles, and the bundled Shaka player |
| `GET` | `/v1/channels/{channelID}/manifest.mpd` | DASH manifest (rewritten) |
| `GET` | `/v1/channels/{channelID}/master.m3u8` | HLS multivariant playlist |
| `GET` | `/v1/channels/{channelID}/media/{repID}.m3u8` | HLS media playlist for one representation |
| `GET` | `/v1/channels/{channelID}/key/{keyID}` | AES-128 key proxy (passthrough HLS channels) |
| `GET` | `/v1/channels/{channelID}/health` | Channel segment state (JSON), see [What `health` says](output.md#what-health-says) |
| `GET` | `/v1/channels/{channelID}/segments/{periodID}/{repID}/{segFile}` | Media segment (`.m4s`, `.ts`, `.vtt`); the period and representation are encoded as in [ADR-0005](../adr/0005-segment-urls-name-their-period.md) |
| `GET` | `/v1/channels/{channelID}/init/{periodID}/{repID}.mp4` | Init segment (fMP4 only). With `enable_playready` on, the licence URL in its PlayReady `pssh` is the gateway's, as in the manifest; the stored file keeps the origin's |
| `POST` | `/v1/channels/{channelID}/license/playready` | PlayReady license proxy |
| `POST` | `/v1/channels/{channelID}/license/widevine` | Widevine license proxy |

Endpoints that do not apply to a channel return 404 — see [Output formats](output.md). `health` is
the exception: it answers 200 for any channel ID, with `running: false` when the channel is not
running or does not exist. CORS is enabled on every public endpoint except `/`, `/healthz` and `/metrics`.

`keyID` is the gateway's own identifier for a key server URI (a SHA-256 of it), resolved through a registry of URIs seen in that channel's own playlists. The key server URL is never accepted as a request parameter, which would turn the gateway into an open proxy.

## Admin endpoints (login required)

A browser logs in at `/admin/login`; the session lasts 7 days and ends when the
gateway restarts. Scripts can skip the login page and send HTTP Basic
credentials instead (`curl -u`), as in the examples below.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/admin/login` | Login page (no login required) |
| `POST` | `/admin/login` | Sign in: starts this browser's session (no login required) |
| `GET` | `/admin/admin.css` | The login page's stylesheet (no login required) |
| `POST` | `/admin/logout` | End this browser's session |
| `GET` | `/admin/` | Admin SPA |
| `GET` | `/admin/api/channels` | List all channels |
| `POST` | `/admin/api/channels` | Create channel |
| `PUT` | `/admin/api/channels/{channelID}` | Update channel config. A stopped channel stores the new config and stays stopped |
| `DELETE` | `/admin/api/channels/{channelID}` | Stop and remove channel. Its data stays in `{data_dir}/{channelID}/` (a channel later created with the same explicit `id` resumes from it); `?purge=true` removes that data too, except Exports |
| `GET` | `/admin/api/channels/{channelID}/status` | Real-time ingest progress, per-track breakdown, representation status and disk use |
| `POST` | `/admin/api/channels/{channelID}/restart` | Stop and start a channel with its stored config (forces a re-scan and reconnect). On a stopped channel it starts it and stores `enabled: true`, so the channel comes back at the next gateway start; if the start fails the channel stays enabled but not running |
| `POST` | `/admin/api/channels/{channelID}/stop` | Take a running channel offline: ingest, retention and refetch end and every `/v1/` endpoint but `health` answers 404, while its settings and files stay. Stores `enabled: false`, so it stays down across a gateway restart (ADR-0018). 409 `channel_not_running` if it is not running, `wrong_mode` while it is transitioning to VOD, `export_active` while an Export is queued or running |
| `POST` | `/admin/api/channels/{channelID}/transition-to-vod` | Trigger live→VOD transition |
| `POST` | `/admin/api/channels/{channelID}/restore-to-live` | Bring a VOD channel back to live ingest |
| `POST` | `/admin/api/channels/{channelID}/keys` | Add content keys for new KIDs to a DASH decrypt channel |
| `POST` | `/admin/api/channels/{channelID}/exports/preflight` | Say whether a selection can be exported, its options, holes and estimated size |
| `POST` | `/admin/api/channels/{channelID}/exports` | Queue an Export (202; 409 with reasons; 507 when only disk space is short) |
| `GET` | `/admin/api/disk` | Free and total space of the filesystem under `data_dir`, the low-space state, the gateway's history default, the bytes the gateway's directories hold, and the directories that belong to no channel |
| `GET` | `/admin/api/exports` | List Exports, newest first; `?channel=` limits them to one channel |
| `GET` | `/admin/api/exports/{exportID}` | One Export |
| `POST` | `/admin/api/exports/{exportID}/cancel` | Cancel a queued or running Export |
| `DELETE` | `/admin/api/exports/{exportID}` | Delete an ended Export and its file (409 while it is active) |
| `GET` | `/admin/api/exports/{exportID}/file` | Download a completed Export; supports `Range` |

### Answers

A successful request answers JSON:

| Request | Status | Body |
|---|---|---|
| Create | 201 | `id`, `title` |
| Update, restart | 200 | `id`, `restarted`, and `restart_fields` when a changed field is what restarted the channel |
| Stop, restore to live | 200 | `id`, `status` (`stopped`, `live`) |
| Transition to VOD | 202 | `id`, `status` (`transitioning`) |
| Add keys | 200 | `added_kids` |
| Start or cancel an Export | 202 | [The Export](export.md#the-export-in-the-api) |
| Delete a channel or an Export | 204 | None |

`GET /admin/api/channels` answers an object keyed by channel ID. Each entry has the channel's
`config` (without its content keys), its `status`, and `restart_fields`, the settings an edit would
restart it to apply. `.../{channelID}/status` answers the `status` part alone.

A refused request answers `{"error": "...", "code": "..."}`: `error` is for people and `code` is
stable for scripts. `field` (and `item`, its position in a list) names the setting at fault, and a
refused Export adds `reasons` and `holes`. A change sent by a web page of another origin (host or
port) is refused with a plain-text 403.

## Create a channel

```bash
curl -u admin:changeme -X POST http://localhost:8080/admin/api/channels \
  -H "Content-Type: application/json" \
  -d '{
    "id": "my-channel",
    "source_url": "https://origin.example.com/live/stream.mpd"
  }'
```

`source_url` holds the source URL for both protocols — for an HLS channel it is the playlist URL.
`id` is 1 to 64 letters, digits, `_` and `-`; left out, the gateway makes one up. A new channel
always starts: `enabled` is ignored in a create.

Optional fields:

| Field | Description |
|-------|-------------|
| `title` | Display name in the admin UI |
| `source_type` | `dash` (default) or `hls` |
| `key_mode` | `passthrough` (default) or `decrypt`. Set at creation only; an edit that names a different mode is rejected with 400. For DASH, see [DASH decrypt mode](dash-decrypt.md) |
| `content_keys` | `["<32 hex KID>:<32 hex key>", …]`; DASH with `key_mode` `decrypt` only, at least one, one per KID. Admin responses show `content_key_ids` instead of the keys. An edit never changes them; add more with `POST /admin/api/channels/{id}/keys` and `{"content_keys":[…]}` (409 if a KID is already stored, nothing is added) |
| `playready_license_url`, `widevine_license_url` | License servers |
| `enable_playready`, `enable_widevine` | Whether the served manifest keeps that system's ContentProtection and the gateway proxies its licence requests. Both default to false, in a create and in an edit that leaves them out; the admin form's boxes start unticked, and it hints under a licence URL whose box is unticked (the URL is saved all the same) |
| `fetch_headers` | `[{"name":…,"value":…}]` injected into every video request: manifest, playlist, segment, init and AES key |
| `license_headers` | Same shape, injected into DRM license proxy requests |
| `forward_client_ip` | Pass `X-Forwarded-For` to the license server |
| `history` | `all`, `limited` or `window`; left out or empty inherits the gateway's `store` history block (see [Bounded history](storage.md#bounded-history)) |
| `history_max_age`, `history_max_bytes` | The limits of `limited`, as `168h` and `500GiB`; `limited` needs at least one that is not `0`, and a limit other than `0` with another mode is refused. `0` or empty = no limit |

## Channel status

Which request answers with the `status` object is under [Answers](#answers). Its fields:

| Field | What it holds |
|-------|---------------|
| `id`, `source_url` | The channel and its source |
| `running`, `stopped` | Whether it runs, and whether the operator stopped it: see [Stopped channels](#stopped-channels) |
| `mode` | `live`, `static_ingesting`, `transitioning`, `vod` or `vod_failed`; empty for a channel that is not running |
| `periods` | Per period, the number of segments `published`, `committed` and `expired` |
| `progress` | See [Ingest progress](#ingest-progress); absent when the channel is not running |
| `tracks` | The per-representation breakdown; absent until the first segment is indexed |
| `source_status` | What the source says of its end: `origin_type` (`dynamic` or `static`) for DASH; for HLS, `ended_targets` of `poll_targets` playlists have ended |
| `vod_warnings` | See [What a VOD serves](output.md#what-a-vod-serves-and-vod_warnings) |
| `decrypt_warnings` | See [Warnings](dash-decrypt.md#warnings) |
| `export` | The channel's most recent Export: see [The Export in the API](export.md#the-export-in-the-api) |
| `disk`, `ingest_hold` | See [Disk use](#disk-use) |
| `start_failure` | See [A failed start](#a-failed-start) |
| `history` | The history the channel runs under: see [Bounded history](storage.md#bounded-history) |
| `actions` | What the gateway would accept for the channel now, of `restart`, `stop`, `transition_to_vod`, `restore_to_live`, `export` and `add_keys` |

## Stopped channels

`stop` ends a channel's runtime and keeps everything else: its configuration
stays in `channels.json` with `enabled: false`, its files stay on disk, it is
still listed, and its disk use is still reported. Nothing runs for it, so there
is no cleanup, trim, refetch or conversion, and the public endpoints answer as
for a channel that does not exist (the player page says the channel was not
found or has stopped). Its status has `running: false` and `stopped: true`;
`actions` offers `restart`, which starts it. A channel that is not running but
has `stopped: false` failed to start, or was never started this run. Editing a
stopped channel stores the new settings and does not start it. An Export of it
is refused, content keys are stored without starting it, and `restore-to-live`
or a restart start it.

## Ingest progress

Both `GET /admin/api/channels` and `.../{channelID}/status` carry a `progress` object
per running channel. Four of its fields have semantics that are easy to misread:

| Field | Meaning |
|-------|---------|
| `segments_stored` | Cumulative segments written **since the gateway last started this channel**. Not since creation: counters are not persisted, and a restart re-seeds this from what the disk rebuild restored. |
| `total_segments` / `total_known` | Only set for a bounded source (static MPD, HLS VOD). A live channel reports `total_known: false` and a `total_segments` of 0 — it has no total, so no percentage should be derived. `total_capped: true` means the value is a *floor* (origin enumeration hit an internal cap), and `eta_seconds` is withheld. |
| `segments_failed` | Failed **attempts**. Most are retried and succeed, so a segment that needed three tries adds three here and still arrives. |
| `segments_dropped` | Work genuinely abandoned — expired, evicted under queue pressure, or out of retries. This, not `segments_failed`, is what explains a gap between `segments_stored` and `total_segments`. |

`source_error` is a live condition and clears on the next successful poll. An
HLS channel keeps one per variant: it shows the most recent, and clears only
when no variant is failing.
`last_segment_error` is sticky, so a polling UI cannot miss it.

`tracks` gives the per-representation breakdown (codec, bitrate, resolution,
language, and segment counts). It is driven by the index rather than the manifest,
so a representation dropped by the origin still appears while its segments are on disk.

## Disk use

Both `GET /admin/api/channels` and `.../{channelID}/status` carry a `disk` object
for every configured channel, running or not: `data_bytes` is the length of every
file in the channel's directory under `data_dir`, and `export_bytes` the length of
every file in its directory under `export_dir`. It is left out until the gateway has walked the
two once, which it does when it starts. Unlike `bytes_stored`, which counts
what the channel has written since it last started, it counts what is on disk.

The gateway walks every directory under `data_dir` and `export_dir` at start and then every hour,
and walks one channel's again after a purge, when an Export ends or is
deleted, when a DASH decryption conversion or a VOD transition ends, and after a pass
of a `limited` history that deleted segments. In between,
the figure follows the media segments it writes and removes. Files other than media
segments that change in between (an `init.mp4`, sidecars, playlists) are counted by the
next walk, and a segment written while its directory is being walked may be counted
twice or not at all until then.

`GET /admin/api/disk` answers:

```json
{
  "free_bytes": 52428800000,
  "total_bytes": 250059350016,
  "used_bytes": 1048576,
  "leftovers": [{"name": "old-channel", "data_bytes": 0, "export_bytes": 1048576}],
  "low_space": {
    "state": "held",
    "warn_bytes": 10737418240,
    "stop_bytes": 2147483648,
    "resume_at_bytes": 4294967296,
    "since": "2026-12-08T10:15:00Z"
  },
  "history_default": {"history": "all", "history_max_age": "", "history_max_bytes": ""},
  "cleanup": "disabled"
}
```

`free_bytes` is what an unprivileged process may still write, and `free_bytes` and
`total_bytes` are left out where the platform cannot say (they are read on each
request). `used_bytes` adds up every walked directory, Exports included,
while the space is that of the filesystem under `data_dir`: with `export_dir` on another disk, part
of `used_bytes` is not on the disk `free_bytes` describes. `leftovers` lists the
directories under either that are not a configured channel's, such as the Exports a deleted channel left behind, sorted by name.

`low_space` says where the free space stands against the two levels of
[Low free space](storage.md#low-free-space): `state` is `ok`, `warn` or `held`, and `since` (when
the state began) is left out while it is `ok`. A level that is off reports `0`, and
`resume_at_bytes` (twice `stop_bytes`) is then `0` too. `history_default` is the
`store` history block of [Bounded history](storage.md#bounded-history) as the config spells it,
and `cleanup` is `store.cleanup` (`disabled` when the config leaves it out).

While a channel's ingest is held, its status (in both `GET /admin/api/channels` and
`.../{channelID}/status`) has an `ingest_hold` object, and has none otherwise. Its
`mode` is unchanged, and a channel in `transitioning`, `vod` or `vod_failed` never has one:

```json
"ingest_hold": {"reason": "low_disk_space", "since": "2026-12-08T10:15:00Z",
                "free_bytes": 1932735283, "resume_at_bytes": 4294967296}
```

`free_bytes` is the last reading of the free space.

The admin page shows both: each channel's detail has a "Disk usage" line ("Measuring" until the
first walk ends) with "Channel data" and, when the channel holds Export bytes, "Export", the page
head shows "Disk used" and "Disk free"
("Unknown" when the call fails or the host cannot say), and "Data left by deleted channels" lists the
leftovers. It offers no way to delete them.

Below `store.low_space.warn` the page also shows a notice under its head: "Low disk space"
with the free space and the level, and during a hold "Not enough disk space", in the error tone,
saying ingest is held for every channel, that stored content still plays, that nothing
is deleted, and at what free space ingest resumes. Each held channel's detail carries
"Ingest paused: low disk space" with the time the hold began, keeps its mode badge, and is not
counted under "Problem" or listed under "Needs attention". The notice is hidden when the disk
call fails.

## A failed start

A channel whose last start failed has a `start_failure` object in the same two status
responses, and has none otherwise: `message` is the start's error (the text the admin API
answered the failed request with, after `start error: `; at boot, the one in the log) and
`at` when it happened. It stays until a start of the channel works or the channel is
deleted, so an operator's stop does not clear it; the gateway keeps it in memory only, and
a restart of the gateway forgets it unless that boot's own start fails again. The admin
page counts it in the row's "N warnings" and shows "Last start failed" with the time and the
message in the channel's detail; the channel stays under "Not running".
