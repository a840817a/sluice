<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sluice-mark-dark.svg">
  <img src="docs/assets/sluice-mark.svg" alt="" width="56" height="56">
</picture>

# Sluice

A DASH and HLS live stream gateway that ingests from an origin, caches segments locally, rewrites manifests and playlists with gateway URLs, and serves playback-ready streams to clients. Supports live-to-VOD transitions, multi-CDN fallback, DRM license proxying, AES-128 key brokering, and multi-channel management.

## Features

- **DASH and HLS sources** — A channel ingests either an origin MPD or an HLS playlist, selected per channel with `source_type`
- **Live & VOD** — Serves dynamic (live) or static (VOD) output; auto-transitions when the origin ends
- **Multi-format ingestion** — DASH `SegmentTemplate`, `SegmentList`, and `SegmentBase`; HLS MPEG-TS, fMP4/CMAF, and WebVTT
- **No remuxing** — HLS segments are passed through byte-for-byte; `.ts` in, `.ts` out
- **Cross-protocol output** — Any clear fMP4 channel serves both `manifest.mpd` and `master.m3u8` from the same files on disk (see [Output formats](docs/guide/output.md))
- **AES-128 HLS** — Per-channel passthrough (ciphertext on disk, keys brokered by the gateway) or decrypt-on-ingest. Any other `EXT-X-KEY` method, such as `SAMPLE-AES`, is refused: the variant's segments are not stored and it reports a source error naming the method
- **CENC DASH** — Per-channel passthrough, or decrypt-on-ingest with operator-supplied content keys (see [DASH decrypt mode](docs/guide/dash-decrypt.md))
- **Sliding window** — With `history: window`, a configurable `timeShiftBufferDepth`; a safe-edge buffer behind the live edge in a DASH manifest
- **Multi-CDN fallback (DASH)** — Rotates through `<BaseURL>` elements on fetch failure with exponential backoff
- **DRM proxying** — Transparent reverse proxy for PlayReady and Widevine license requests
- **Admin API** — REST API + embedded SPA for channel CRUD and real-time health
- **Prometheus metrics** — Channel state, source errors, segment throughput, queue depth, write latency, request counts, with example alert rules
- **Export** — Package a VOD channel's chosen Representations into one regular MP4, without re-encoding (see [Export](docs/guide/export.md))
- **State persistence** — Channel state, HLS source description, segment timing, and AES keys survive restarts
- **Graceful shutdown** — In-flight HTTP requests get up to 10 s to end before ingest workers stop

The admin UI, the login page and the player speak Traditional Chinese, English and Japanese. They follow the browser's language (Chinese, Japanese, or English for anything else); the admin page has a switch beside its logout button, and the choice is remembered in that browser for the player too. `?lang=zh-Hant`, `?lang=en` or `?lang=ja` on a page's address picks one for that visit. The API, the logs and the guides are in English.

## Architecture

```
Origin (DASH MPD  |  HLS playlist)
        │
   [Watcher]  ← polls the manifest/playlist; DASH and HLS have
        │        separate watchers behind one channel.Source seam
        │ discovers new segments
   [Broker]   ← priority task queue (dedup + deadline)
        │
   [Fetcher Pool] ← parallel HTTP downloads, retry + fallback
        │
   [Processor] ← validate (MP4 boxes / TS sync bytes / WEBVTT),
        │         optionally AES-128 decrypt, write to disk atomically
        │
   [Channel Index] ← in-memory index of published segments
        │
   [Manifest Generator]  →  manifest.mpd
   [Playlist Generator]  →  master.m3u8 + media playlists
        │
   HTTP clients (browser players, CDN edges)
```

**Segment lifecycle:** Discovered → Fetching → Committed → Published → Expired

## Getting Started

### Run the published image

The gateway is distributed as a container image, so a host needs nothing
installed — no Go toolchain, no source checkout, no build step.

```bash
docker run -d --name sluice \
  -p 8080:8080 \
  -v "$PWD/data:/data" \
  -v "$PWD/exports:/exports" \
  -e SLUICE_ADMIN_PASSWORD=pick-something \
  ghcr.io/a840817a/sluice:latest
```

`SLUICE_ADMIN_PASSWORD` is required: the gateway refuses to start with its
built-in password on any address that is not loopback, because the admin API it
guards can create and delete channels. Rolling back is a tag, not a rebuild —
pin a release tag rather than `:latest` when that matters.

The image ships its own `/etc/sluice/config.yaml`, so no config file has to be
prepared. Everything else is optional tuning.

**On Linux?** The container runs as uid 65532 and has to write to the two directories — see
[Docker on Linux](docs/guide/deployment.md#docker-on-linux).

**Using Podman?** That command needs different flags there — see
[Podman](docs/guide/deployment.md#podman). For a service rather than a one-off container,
`./deploy/install-quadlet.sh` installs and starts it.

Images are published for `linux/amd64` and `linux/arm64` under one tag; the
right one is selected for you.

### Run with compose

```bash
cp .env.example .env      # then set SLUICE_ADMIN_PASSWORD — it starts empty
make up                   # http://localhost:8080
make logs
make down
```

For DRM playback from a phone or another machine, HTTPS is required: EME needs a
secure context, and `http://<LAN-IP>` is not one while `http://localhost` is.

```bash
make up-tls               # detects this host's address, self-signed cert
```

The browser will warn — the certificate is self-signed and that is inherent.
What it will *not* do is fail with a name mismatch, which cannot be clicked
through: the certificate covers `localhost`, both loopback addresses, this
host's LAN address and the container's own.

### Build from source

Needed only to develop the gateway; running it does not require this.

```bash
go build -o sluice ./cmd/gateway
cp config.yaml.example config.yaml
./sluice -config config.yaml
```

### Add a channel

Open `http://localhost:8080/admin/` and log in, or use the Admin API. Channels are added at
runtime; no restart is required.

```bash
curl -u admin:pick-something -X POST http://localhost:8080/admin/api/channels \
  -H "Content-Type: application/json" \
  -d '{"id": "my-channel", "source_url": "https://origin.example.com/live/stream.mpd"}'
```

The channel then plays at `http://localhost:8080/player/my-channel`. Every field is in
[Create a channel](docs/guide/api.md#create-a-channel).

**Before leaving it running:** by default nothing is ever deleted, so a live channel fills the
disk in time. [Storage](docs/guide/storage.md) says how to bound it.

## Documentation

| For | Read |
|---|---|
| Settings, environment variables, secrets, private CAs | [Configuration](docs/guide/configuration.md) |
| Podman, systemd, Docker on Linux, caching in browsers and CDNs | [Deployment](docs/guide/deployment.md), [`deploy/`](deploy/README.md) |
| Disk growth, history limits, low free space, files on disk | [Storage](docs/guide/storage.md) |
| Which sources give DASH and HLS, what happens when a live stream ends | [Output formats and VOD](docs/guide/output.md) |
| Endpoints, channel fields, status fields | [API](docs/guide/api.md) |
| Content keys and key rotation | [DASH decrypt mode](docs/guide/dash-decrypt.md) |
| Saving a VOD as one MP4 | [Export](docs/guide/export.md) |
| Metrics, alert rules, logs | [Monitoring](docs/guide/monitoring.md) |
| Changes to mind when updating | [Upgrade notes](docs/guide/upgrading.md) |
| Terms, and why things are as they are | [`CONTEXT.md`](CONTEXT.md), [`docs/adr/`](docs/adr/) |

## Security

- Admin endpoints require a login: a session cookie from `/admin/login`
  (HttpOnly, SameSite=Strict, Secure when the gateway serves TLS itself) or
  HTTP Basic credentials. Admin requests that change state are refused when
  their `Origin` is another host or port. A failed login is logged with the client
  address and answered after a one-second delay
- The gateway **refuses to start** with the built-in `admin` password on any
  address that is not loopback. Distributing an image means nobody is forced to
  look at `admin.password` before running it, so the check is made at startup
  instead. Loopback is exempt, so local development is unaffected
- `source_url` is validated to allow only `http://` and `https://` schemes
- DRM license requests are forwarded with configurable auth headers; client IP forwarding is opt-in
- The AES-128 key proxy resolves only key URIs seen in the channel's own playlists, never a URL supplied by the caller
- In passthrough mode the content key is cached on the gateway disk (`keys.json`, mode 0600) so playback survives the key server going away. Content stays encrypted over the wire and to the CDN, but is no longer protected at rest on the gateway — use `decrypt` mode only where storing cleartext is acceptable

## Development

```bash
# What CI runs: the Node front-end tests, build, vet, gofmt, the race-enabled Go tests,
# the deploy settings test and the third-party notices check
make verify

# Images (ENGINE=podman for Podman)
make image
make image-multiarch

# Run all tests
go test ./...

# Run tests for a specific package
go test ./internal/httpapi/...
go test ./internal/index/...
go test ./internal/queue/...
```

## Dependencies

| Package | Purpose |
|---------|---------|
| `github.com/go-chi/chi/v5` | HTTP router |
| `github.com/unki2aut/go-mpd`, `github.com/unki2aut/go-xsd-types` | MPD XML parsing and marshaling |
| `github.com/abema/go-mp4` | MP4 box parsing (PTS extraction, validation) |
| `github.com/asticode/go-astits`, `github.com/bluenviron/mediacommon/v2` | MPEG-TS demuxing and codec parsing, for Export only (`internal/tsdemux`, ADR-0011) |
| `github.com/prometheus/client_golang` | Prometheus metrics |
| `github.com/google/uuid` | Channel and Export identifiers |
| `go.yaml.in/yaml/v4` | Configuration file parsing |

HLS playlist parsing and generation are implemented in-tree (`internal/hlssrc`, `internal/hlsout`) with no third-party dependency.

## Contributing

Bug reports and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report a security problem privately, as [SECURITY.md](SECURITY.md) says.

## License

[Apache License 2.0](LICENSE). The licenses of the software that Sluice contains are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt); the container image has both under `/licenses`.
