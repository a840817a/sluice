# Monitoring

## Prometheus metrics

| Metric | Type | Labels | Description |
|--------|------|--------|-------------|
| `sluice_segments_fetched_total` | Counter | `channel`, `status` | Fetch attempts by result (`ok`, `error`, `decrypt_error`, `write_error`). A segment that arrives but fails validation counts under none |
| `sluice_segments_published_total` | Counter | `channel`, `media_type` | Segments published |
| `sluice_broker_queue_depth` | Gauge | `channel` | Current task queue depth |
| `sluice_segment_write_duration_seconds` | Histogram | — | Atomic write latency |
| `sluice_channel_disk_bytes` | Gauge | `channel`, `kind` | Bytes a configured channel holds; `kind` is `data` (under `data_dir`) or `exports` (under `export_dir`). Removed when the channel is deleted |
| `sluice_data_dir_free_bytes` | Gauge | — | Bytes an unprivileged process can still write on the filesystem under `data_dir`; kept as it was where unknown |
| `sluice_data_dir_total_bytes` | Gauge | — | Size of that filesystem; kept as it was where unknown |
| `sluice_data_dir_low_space_state` | Gauge | — | `0` ok, `1` below `store.low_space.warn`, `2` below `store.low_space.stop` and not yet back to twice it (ingest held) |
| `sluice_data_dir_low_space_threshold_bytes` | Gauge | `level` | The two levels, `level` being `warn` or `stop`; `0` for a level that is off |
| `sluice_channel_state` | Gauge | `channel`, `state` | For every configured channel, `1` on the state it is in and `0` on the others: `live`, `static_ingesting`, `transitioning`, `vod`, `vod_failed`, `stopped` (stopped by an operator) or `not_running` (enabled but without a runtime, as after a failed start). Read when scraped, so it is what the admin page shows |
| `sluice_channel_source_error` | Gauge | `channel` | `1` while the origin's manifest or playlist is failing (the status API's `progress.source_error`), else `0`; running channels only |
| `sluice_source_polls_total` | Counter | `channel`, `result` | Polls of the origin since the channel's runtime started; `result` is `ok` or `error`. A DASH poll is one manifest fetch; an HLS poll is one media playlist reload (a playlist with a key method the gateway cannot carry is an `error`), and a failed first discovery is an `error` too |
| `sluice_source_last_success_timestamp_seconds` | Gauge | `channel` | Unix time of the last successful poll since the runtime started; absent before the first |
| `sluice_channel_last_segment_timestamp_seconds` | Gauge | `channel` | Unix time of the status API's `progress.last_segment_at`; absent until a segment is stored |
| `sluice_segments_stored_total` | Counter | `channel` | The status API's `progress.segments_stored`: segments stored since the runtime started (a restarted channel counts the segments it finds on disk) |
| `sluice_segment_bytes_stored_total` | Counter | `channel` | The status API's `progress.bytes_stored` |
| `sluice_segments_dropped_total` | Counter | `channel` | The status API's `progress.segments_dropped`: segments the download queue abandoned, among them those of a live origin that rolled past while ingest was held |
| `sluice_withheld_segments` | Gauge | `channel` | Segments the withheld record holds for want of a content key; only for a DASH channel in key mode `decrypt` |
| `sluice_withheld_segments_dropped_total` | Counter | `channel` | Withheld segments the record dropped for being over its safety cap since the runtime started; same channels |
| `sluice_key_proxy_errors_total` | Counter | `channel` | Key requests answered `502` because the key server failed |
| `sluice_license_proxy_errors_total` | Counter | `channel`, `drm` | License requests that could not be forwarded (the license server unreachable, or its URL malformed); `drm` is `playready` or `widevine` |
| `sluice_key_warm_errors_total` | Counter | `channel` | Failures to fetch an HLS content key into the key cache during ingest |
| `sluice_exports_total` | Counter | `state` | Exports that ended, `state` being `completed`, `failed` or `canceled` |
| `sluice_exports_active` | Gauge | `state` | Exports now `queued` or `running`, of every channel |
| `sluice_http_requests_total` | Counter | `route`, `method`, `code` | Requests served. `route` is the router's pattern (`/v1/channels/{channelID}/manifest.mpd`), never the path, and `unmatched` for a request no route serves; a method that is not a standard HTTP one is `OTHER` |
| `sluice_http_request_duration_seconds` | Histogram | `route`, `method` | Time to serve a request, same labels |

Metrics are available at `GET /metrics` (no auth required; restrict via firewall in production).

Which series exist when: a channel that is **stopped** keeps `sluice_channel_state` (`stopped` at `1`) and `sluice_channel_disk_bytes`, and so does one that is `not_running`; the series that describe a runtime (queue depth, source error, polls, the two timestamps, stored, dropped and withheld) end with it, and begin again from zero when the channel starts. `sluice_segments_fetched_total`, `sluice_segments_published_total` and the error counters (`sluice_key_proxy_errors_total`, `sluice_license_proxy_errors_total`, `sluice_key_warm_errors_total`) are kept across a stop. When a channel is **deleted**, every series with its `channel` label is removed, from every metric in the table.

[`deploy/prometheus-alerts.example.yml`](../../deploy/prometheus-alerts.example.yml) is a set of example alert rules over these metrics: a channel in `vod_failed`, a source error that lasts, a live channel that stopped storing segments, a channel that is not running, low disk space, dropped and withheld segments, failed exports and key or license errors. The thresholds ("how long is stalled") belong to the rules, not to the gateway; copy the file and tune them.

## Structured logging

All logs are JSON via `log/slog` to stdout. Key log events:

- `watcher stopped, restarting` — a channel's watcher ended with an error, as when the source
  cannot be read while it starts; it is started again after the backoff the line gives
- `MPD poll failed`, `HLS playlist reload failed` — a later read of the source's manifest or
  playlist failed; the watcher reads it again at its next poll
- `fetch error` — a segment download failed; it is queued again, unless the origin answered 410,
  the segment is out of retries or past its deadline, or a full queue drops it for more urgent
  work
- `track is unanswered; fetching one of its segments at a time` — a request of that track got
  no byte for 5 s (see `fetch_workers` in [Configuration](configuration.md)); `track answers
  again` follows when one of its requests ends without error
- `segment validation failed` — the segment is not valid for its format (fMP4, MPEG-TS or
  WebVTT) and is dropped
- `segment write failed, requeueing` — disk error, segment will retry
