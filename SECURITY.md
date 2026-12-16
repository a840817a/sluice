# Security policy

## Reporting a vulnerability

Please do not open a public issue. Report it privately with
[**Report a vulnerability**](https://github.com/a840817a/sluice/security/advisories/new)
on the repository's Security tab.

Say which version you run (the image tag or the commit), how the gateway is
configured, and how to reproduce the problem. Leave out real content keys,
passwords and origin addresses.

This is a project maintained in spare time, so there is no promised response
time.

## Supported versions

Fixes go into the latest release only.

## What the gateway protects, and what it does not

[Security](README.md#security) in the README says how the admin login, the
license proxy and the stored keys work. These points are by design, so they
are not vulnerabilities in themselves:

- Only `/admin` needs a login. The player pages, manifests, playlists,
  segments, AES-128 keys, license proxy, channel health, `/healthz` and
  `/metrics` do not. Put your own access control in front of the gateway when
  viewers must be limited.
- In `decrypt` mode the segments are stored and served in the clear.
- In `passthrough` mode the AES-128 keys are kept on the gateway's disk.
