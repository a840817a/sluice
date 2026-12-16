# Deployment

How to start the published image is in the [README](../../README.md#getting-started).
Settings are in [Configuration](configuration.md), and what the disk needs in
[Storage](storage.md). The files this page names are described in
[`deploy/README.md`](../../deploy/README.md).

## Podman

```bash
./deploy/install-quadlet.sh          # or: ./deploy/install-quadlet.sh 0.1.1
```

Installs [`deploy/sluice.container`](../../deploy/sluice.container) as a systemd
service and starts it. It detects rootful versus rootless and applies what each
one needs — the group-write bit, the `keep-id` mapping, the SELinux relabel —
because each of those was got wrong at least once while this was built.

It stops and tells you where to put a password rather than inventing one, since
a generated password is one nobody recorded.

To try the image without systemd:

```bash
podman run -d --name sluice -p 8080:8080 \
  -v "$PWD/data:/data:Z" \
  -e SLUICE_ADMIN_PASSWORD=pick-something \
  --health-cmd '["/sluice","-config","/etc/sluice/config.yaml","-healthcheck"]' \
  ghcr.io/a840817a/sluice:latest
```

Verified on Podman 5.8.2, rootful and rootless, with SELinux enforcing.

- Rootless needs `UserNS=keep-id:uid=65532,gid=65532` for the bind mount. The
  data directory then stays owned by you and is writable inside.
- **Rootful** needs `chmod 0775` on the data directory instead: the container
  runs as uid 65532 group 0, and a root-owned `0755` directory is not writable.
- On SELinux the mount needs `:Z` — it is denied without it.
- **Podman does not read the image's `HEALTHCHECK`.** The Quadlet unit declares
  `HealthCmd=` itself; a plain `podman run` needs `--health-cmd` in JSON-array
  form, because a plain string is passed to `/bin/sh -c` and this image has no
  shell.
- Rootless cannot bind ports below 1024, so `addr: ":443"` needs a proxy, a port
  mapping, or `net.ipv4.ip_unprivileged_port_start`.

## Docker on Linux

The container runs as uid 65532, while a bind-mounted `./data` belongs to you.
Set `SLUICE_UID=$(id -u)` — `make up` does it for you. Docker Desktop on macOS
maps ownership and does not need this.
