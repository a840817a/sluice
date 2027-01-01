# Deployment

How to start the published image is in the [README](../../README.md#getting-started).
Settings are in [Configuration](configuration.md), and what the disk needs in
[Storage](storage.md). What a browser, a CDN or a proxy in front of the gateway may keep is at
the [end of this page](#what-a-browser-or-a-cdn-may-keep). The files this page names are described in
[`deploy/README.md`](../../deploy/README.md).

## Podman

```bash
./deploy/install-quadlet.sh          # or: ./deploy/install-quadlet.sh 0.5.0
```

Installs [`deploy/sluice.container`](../../deploy/sluice.container) as a systemd
service and starts it. It detects rootful versus rootless and applies what each
one needs — the group-write bit, the `keep-id` mapping, the SELinux relabel —
because each of those was got wrong at least once while this was built.

It stops and tells you where to put a password rather than inventing one, since
a generated password is one nobody recorded.

To try the image without systemd:

```bash
mkdir -p data exports
podman run -d --name sluice -p 8080:8080 \
  -v "$PWD/data:/data:Z" \
  -v "$PWD/exports:/exports:Z" \
  -e SLUICE_ADMIN_PASSWORD=pick-something \
  --health-cmd '["/sluice","-config","/etc/sluice/config.yaml","-healthcheck"]' \
  ghcr.io/a840817a/sluice:latest
```

Verified on Podman 5.8.2, rootful and rootless, with SELinux enforcing.

- Rootless needs `UserNS=keep-id:uid=65532,gid=65532` for the bind mounts. The
  data and export directories then stay owned by you and are writable inside.
- **Rootful** needs `chmod 0775` on both directories instead: the container
  runs as uid 65532 group 0, and a root-owned `0755` directory is not writable.
- On SELinux the mount needs `:Z` — it is denied without it.
- **Podman does not read the image's `HEALTHCHECK`.** The Quadlet unit declares
  `HealthCmd=` itself; a plain `podman run` needs `--health-cmd` in JSON-array
  form, because a plain string is passed to `/bin/sh -c` and this image has no
  shell.
- Rootless cannot bind ports below 1024, so `addr: ":443"` needs a proxy, a port
  mapping, or `net.ipv4.ip_unprivileged_port_start`.

## Volumes

| In the container | Holds | compose (`.env`) | `bootstrap.sh` |
|---|---|---|---|
| `/data` | Segments and channel state | `DATA_MOUNT`, default `./data` | `SLUICE_DATA_DIR`, default `$SLUICE_DIR/data` |
| `/exports` | Exported videos | `EXPORT_MOUNT`, default `./exports` | `SLUICE_EXPORT_DIR`, default `$SLUICE_DIR/exports` |

`install-quadlet.sh` uses `$SLUICE_DIR/data` and `$SLUICE_DIR/exports`. `$SLUICE_DIR` is also where
both scripts keep the `.env`. Set it in the environment of the first run; a later run keeps the
installed one unless it is set again. It defaults to `$HOME/sluice`, and to `/srv/sluice` for
`bootstrap.sh` under rootful Podman.

The two directories may be on different disks, but neither may lie inside the other. The gateway
refuses to start when it cannot write to one of them.

## Docker on Linux

The container runs as uid 65532, while a bind-mounted `./data` or `./exports`
belongs to you.
Set `SLUICE_UID=$(id -u)` — `make up` does it for you. Docker Desktop on macOS
maps ownership and does not need this.

`compose.yaml` passes that value as the container's user. With `docker run`, create the two
directories first (Docker makes a missing one owned by root) and add `--user "$(id -u):0"`.

## What a browser or a CDN may keep

| Response | `Cache-Control` |
|---|---|
| The admin and player pages | `no-cache`: asked for again on every visit, answered `304` when unchanged |
| A page's own scripts and styles, by the URL the page names (`/player-assets/~<version>/…`, `/admin/~<version>/…`) | `max-age=31536000, immutable` (`public` for the player) |
| The same files by a URL without the version | `no-cache` |
| The bundled Shaka player | `public, max-age=31536000, immutable` |
| Media and init segments | `public, max-age=3600` |
| MPDs and playlists | `no-cache` |
| An AES-128 key (`/key/{keyID}`) | `no-store` |

Pages, scripts, MPDs, playlists and JSON are sent with `Content-Encoding: gzip`
to a client that accepts it, and carry `Vary: Accept-Encoding`. A live HLS
playlist of a channel that keeps its whole history lists every segment and is
fetched every few seconds: a day of 6 s segments is about 840 KB as it is and
40 KB compressed.

A viewer on a link slower than the stream is not cut off while it keeps taking
data: a media response ends only when the client takes nothing for 30 s. A
proxy in front of the gateway has to allow the same, or its own limit on a
response decides.
