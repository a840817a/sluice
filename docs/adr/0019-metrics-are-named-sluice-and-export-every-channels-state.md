# Metrics are named `sluice_` and export every channel's state

The gateway's metrics kept the `mpd_` prefix after the project was renamed, and said nothing about what the admin page shows an operator as needing attention: a channel whose VOD transition failed, one that is not running, one whose origin keeps failing, one that has stopped storing segments. Alerting on those meant polling the status API. As of 2026-12-13 `/metrics` covers them and the names are `sluice_`.

The metric names use `sluice_` and no other prefix. The nine `mpd_` metrics were renamed with their types, labels and meaning unchanged, and the old names are not kept as aliases: nothing was deployed under them (ADR-0012), and an alias is a second series for every dashboard to choose between.

State is exported for every configured channel, running or not. `sluice_channel_state{channel,state}` is `1` on the one state the channel is in and `0` on the others, where the state is the channel's mode while it runs, `stopped` when an operator stopped it and `not_running` when it is enabled and has no runtime (ADR-0018). The gateway reads it when scraped, from the manager's own state, rather than setting a gauge at each transition: there are many places a mode or a runtime changes, and a transition that is missed would leave a series that disagrees with the admin page for good. The series that describe a runtime (source error, polls, the two timestamps, segments stored and dropped, the withheld record) are made from the running channels at the same moment, so they end with the runtime, as ADR-0018 says.

Request metrics are labelled by the route pattern the router matched, `/v1/channels/{channelID}/segments/{periodID}/{repID}/{segFile}`, and never by the path, a channel or anything else a client chooses. A request that matches no route is `unmatched`, and a method that is not a standard HTTP one is `OTHER`, so the number of series is bounded by the routes the gateway has. Per-channel traffic is not counted: the segment and playlist routes are the ones a CDN edge or a crowd of viewers hits, and a series per channel and route would grow with the channels.

Thresholds for "stalled" live in alert rules, not in the gateway. How long a live channel may go without a segment depends on its origin's segment length and how its operator wants to be told, so the gateway exports when the last segment and the last successful poll happened, and `deploy/prometheus-alerts.example.yml` shows rules that turn them into alerts.

## Consequences

- A dashboard or rule written against `mpd_` names must be rewritten. The README's table lists every metric, and a test fails when the table, the exported names and the metrics the example rules use disagree.
- A counter that mirrors a status field (`sluice_segments_stored_total`, `sluice_segments_dropped_total`, `sluice_segment_bytes_stored_total`) is the status number, so it starts again from zero when the channel's runtime does; Prometheus reads that as a counter reset. The polls counter and the withheld drop counter do the same.
- The error counters kept by the code that fails (key proxy, license proxy, key warming) are removed when their channel is deleted, with `metrics.ForgetChannel`. A metric added later with a `channel` label either is read from the manager when scraped or is added there.
- `sluice_segments_fetched_total` and `sluice_segments_published_total` still keep a deleted channel's series until the gateway restarts; they were not changed here.
