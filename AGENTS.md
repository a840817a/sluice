# AGENTS.md

Sluice is a DASH/HLS gateway written in Go. Domain terms are defined in
`CONTEXT.md`; use them, and read `docs/adr/` before changing anything an ADR
covers. The repository directory is still named `mpd` (the project's old name);
`internal/mpd` keeps its name because it parses the DASH MPD format.

## Verifying a change

- `make verify` runs what CI runs: the Node front-end tests, build, vet, gofmt,
  `go test -race`, `scripts/test-deploy-settings.sh` and the check of
  `THIRD_PARTY_NOTICES.txt` (`make notices` rewrites it). All must pass. The
  race suite takes about a minute, mostly `internal/httpapi`'s end-to-end tests.
  Repeated race runs need `-timeout`: `internal/channel` takes ~45 s a pass.
- Measure coverage with `-coverpkg=./...`. Plain `go test -cover` credits each
  package only with its own tests, and reports well-tested packages such as
  `internal/channel` as uncovered.
- `go run golang.org/x/vuln/cmd/govulncheck@latest ./...` checks
  vulnerabilities; `go run golang.org/x/tools/cmd/deadcode@latest ./cmd/...`
  lists three test helpers only (`docs/agents/testing.md`). No other linter.

## Writing tests

- After a new test passes, break the code it protects and confirm the test
  fails, then restore. Several tests in this repo passed against broken code.
- Tests of `manifest.Generate` or `hlsout` must put published segments in the
  index. An empty index passes against output no player can play.
- The parser numbers AdaptationSets by position, not by the MPD's `id`
  attribute: the first one is `"0"` in an index fixture, whatever the XML says.
- Under the default config the live and VOD indexes hold the same segments (a
  VOD leaves out what its audio or its video holds alone at either end), so
  reading the wrong one cannot fail an end-to-end test unless it sets `history: window` and
  ingests >120 segments per representation. Prefer a table test in `channel`.
- Media fixtures are in `testdata/cenc` (encrypted, with a `clear/` variant),
  `testdata/ts` (MPEG-TS export references) and `testdata/tracks` (silent
  streams with several audio and subtitle languages); each README has the
  commands. How to compare against them: `docs/agents/testing.md`, "Media
  fixtures". A wrong key decrypts without error, so compare with `clear/`.
- A channel reports VOD before the transition writes its local playlists, so a
  test that hashes the whole channel directory right after VOD races them.
- A live DASH manifest may list less than is stored, even one track: `waitServedSets`.
- Front-end logic is tested with `node --test`: the admin UI in
  `internal/web/admin_test.cjs`, the player in `internal/web/player_test.cjs`.
  Both import the `.mjs` modules. The admin tests' contract checks and the
  player's fake Shaka `Player` are described in `docs/agents/testing.md`.
- Refactor, admin UI and player checks, a Stop race: `docs/agents/testing.md`.

## Running the gateway by hand

- `go run ./cmd/gateway` runs a binary from the Go build cache, so
  `pkill -f cmd/gateway` misses it and a stale process keeps the port. Stop it
  by port (`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`), and confirm a restarted
  gateway bound the port before trusting any result that depends on the restart.
- The admin UI is embedded with `go:embed`: rebuild and restart after editing it.
- With the built-in admin password the gateway only listens on loopback, so
  use `addr: "127.0.0.1:<port>"`.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `a840817a/sluice`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles, each label string equal to its name. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/`; see `docs/agents/domain.md`. Before proposing a refactor, a behaviour change or UI text, read `docs/agents/settled-gateway.md` and `docs/agents/settled-ui.md`: what they list is decided. Operator docs: one page per topic in `docs/guide/`, linked from `README.md`.
