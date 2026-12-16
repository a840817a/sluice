# Contributing

Bug reports and pull requests are welcome. For anything larger than a fix,
open an issue first, so that the approach is agreed on before you write it.

A security problem goes through [SECURITY.md](SECURITY.md), not an issue.

## Reporting a bug

Say which version you run (the image tag or the commit), whether the source is
DASH or HLS, what you expected and what happened, with the log lines around it.
A manifest or playlist that shows the problem helps most. Remove tokens, keys
and private host names first.

## Making a change

You need Go (the version in `go.mod`), Node 24 and bash. There is no npm
install and no front-end build.

1. `make verify` must pass. It is what CI runs.
2. Give the change a test, and check that the test fails without the change.
   [`docs/agents/testing.md`](docs/agents/testing.md) describes the fixtures.
3. Use the terms of [`CONTEXT.md`](CONTEXT.md).
4. Before you change how something behaves, see whether an
   [ADR](docs/adr/) covers it, or the list of settled questions for the
   [gateway](docs/agents/settled-gateway.md) and the
   [pages](docs/agents/settled-ui.md).
5. When you add or update a dependency, run `make notices` and commit the
   result.

[`AGENTS.md`](AGENTS.md) has more on running the gateway by hand and on the
traps in its tests. It is written for coding agents, and is as useful to people.

Commit messages are `area: imperative summary`, then a body that says what was
wrong and why the change is right, wrapped at about 72 characters.

## Licence

Sluice is under the [Apache License 2.0](LICENSE). A contribution you submit
is under the same licence, as its section 5 says.
