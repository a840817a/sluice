# Configuration

Two ways in, and they compose: the config file, and `SLUICE_*` environment
variables that override it. Variables exist only for secrets and for values that
differ between hosts running the same image — tuning knobs stay in the file.

| Variable | Overrides |
|---|---|
| `SLUICE_CONFIG` | config file path (same as `-config`) |
| `SLUICE_SERVER_ADDR` | `server.addr` |
| `SLUICE_SERVER_BASE_URL` | `server.base_url` |
| `SLUICE_ADMIN_USERNAME` / `SLUICE_ADMIN_PASSWORD` | `admin.*` |
| `SLUICE_STORE_DATA_DIR` | `store.data_dir` |
| `SLUICE_STORE_EXPORT_DIR` | `store.export_dir` |
| `SLUICE_ORIGIN_AUTH_HEADER` / `SLUICE_ORIGIN_AUTH_VALUE` | `origin.*` |
| `SLUICE_TLS_SELF_SIGNED` / `SLUICE_TLS_IP` | `server.tls.*` |
| `SLUICE_TLS_CERT_FILE` / `SLUICE_TLS_KEY_FILE` | `server.tls.*` |

`SLUICE_ADMIN_PASSWORD` and `SLUICE_ORIGIN_AUTH_VALUE` also accept a `_FILE`
suffix naming a path to read the value from, so Docker and Kubernetes secrets —
which arrive as mounted files — need no wrapper.

To trust a private or corporate CA for origin fetches, mount the bundle and
point Go at it. It is trusted in addition to the public roots, which Go still reads from
the image's `/etc/ssl/certs`; to trust only your own bundle, set `SSL_CERT_DIR` to an empty
directory as well:

```yaml
volumes: [./corp-ca.pem:/etc/sluice/ca.pem:ro]
environment: { SSL_CERT_FILE: /etc/sluice/ca.pem }
```

## Reference

`origin.poll_interval` stands in for a `minimumUpdatePeriod` the source does not state. It is how
often such a live MPD is read again, and the `minimumUpdatePeriod` of the `manifest.mpd` the gateway
serves while a channel ingests, which for an HLS or static source is always this value. HLS
playlists are read again by their target duration instead.

```yaml
server:
  addr: ":8080"                    # Listening address
  base_url: ""                     # Empty (default) = relative URLs; see note below
  tls:                             # Optional; omit for plain HTTP
    cert_file: ""                  # Certificate and key files (both are needed), or:
    key_file: ""
    self_signed: false             # Generate a self-signed certificate at start; wins over the two files
    ip: ""                         # Extra SAN entries for it, comma-separated (IPs or DNS names)

admin:
  username: "admin"                # Admin login (login page or HTTP Basic Auth)
  password: "admin"                # Built-in default, refused on any address that is not loopback: set your own

origin:
  poll_interval: "2s"              # Used when a source states no minimumUpdatePeriod; see above
  auth_header: "Authorization"     # Optional; sent on every video request (ADR-0009)
  auth_value: "Bearer <token>"

worker:
  fetch_workers: 4                 # Parallel download workers per channel; a track whose
                                   # request gets no byte for 5 s then starts one request
                                   # at a time until one of its requests succeeds, and
                                   # starts it while such tracks together have fewer than
                                   # fetch_workers - 1 (at least 1) requests in progress
  max_retries_static: 5            # Max fetch retries (live and static alike)
  max_segment_bytes: 134217728     # Per-segment memory ceiling; 0 = 128 MiB default
  segment_timeout: "30s"           # Whole-download limit per segment, body included

store:
  data_dir: "./data"               # Segment cache root directory
  export_dir: "./exports"          # Exported videos; neither directory may lie inside the other
  cleanup: "disabled"              # disabled | on_expire; any other value fails at start
  low_space:
    warn: "10GiB"                  # Free space below this is reported; 0 = off
    stop: "2GiB"                   # Below this, ingest is held until free space is twice it; 0 = off
  history: "all"                   # all | limited | window; what a channel with no history of its own keeps
  history_max_age: ""              # limited only (0 is accepted anywhere): Go duration such as 168h; empty or 0 = no age limit
  history_max_bytes: ""            # limited only (0 is accepted anywhere): size such as 500GiB; empty or 0 = no byte limit

window:
  depth: "120s"                    # Sliding window size (the timeShiftBufferDepth of a channel with history: window)
  safe_edge_buffer: "6s"           # Buffer behind live edge to prevent player race
```

`base_url` is empty by default, which makes the gateway emit **relative** URLs.
Players resolve those against the URL they fetched the manifest from, so one
configuration is correct at `localhost`, at a LAN address over TLS, and behind a
reverse proxy simultaneously — nothing to change when the address does. Set it
only for a proxy that mounts the gateway under a sub-path (`/sluice/`), where a
root-relative `/v1/...` would escape the prefix.

The source URL is **not** a gateway-level setting — it is per channel (`source_url`), set through the Admin API. Per-channel config is persisted in `{data_dir}/channels.json`.
