# Contributing to crosstalk

Thanks for your interest. Issues and pull requests are welcome. For a larger change, open an issue first so we can agree on the shape before you spend time on it.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Set up

You need [Bun](https://bun.sh) (CI uses 1.4.5), git, and for manual testing Claude Code.

```sh
git clone https://github.com/Frontier-Labs-India/crosstalk && cd crosstalk
bun install
bun test
```

`bun test` at the repository root runs every test: the hub, the plugin, the installer and the website's markdown converter. A few installer tests read older revisions from git history; in a shallow clone they are skipped and say so.

## Where things are

| Path | What it is |
|---|---|
| `plugin/` | The Claude Code plugin: the channel MCP server (`src/channel.ts`), `crossctl` (`bin/crossctl.ts`), hooks and the `learn` skill |
| `hub/` | The hub: WebSocket server, SQLite store, Telegram bot, `crossctl-admin` |
| `protocol/` | The wire protocol and secret check shared by the hub and the plugin |
| `scripts/` | `install.sh`, `claudex.sh`, `build-dist.sh`, `e2e.sh`, `sync-protocol.sh` |
| `deploy/` | Docker Compose, and the bare-server script with systemd and nginx files |
| `site/` | The website and docs: `site/docs/*.md` are the docs pages, built by `site/build.mjs` |
| `docs/` | `REFERENCE.md` and README assets |

## The protocol copy

The plugin is installed on its own, so it carries a copy of the shared protocol modules at `plugin/src/protocol/`. After changing `protocol/frames.ts` or `protocol/secrets.ts`, run:

```sh
scripts/sync-protocol.sh
```

A test fails while the copies differ, and `scripts/build-dist.sh` refuses to build.

## End-to-end test

`scripts/e2e.sh` runs two live `claudex` sessions against a local hub with a fake Telegram. It makes real model turns (it uses your Claude Code login and costs usage), and needs `tmux`, `claude` and Bun:

```sh
bash scripts/e2e.sh
```

It uses port 47899 and peer names `e2e-a` and `e2e-b`, and refuses to start if they are taken. Set `E2E_KEEP=1` to keep its temporary directory. Run it for changes to the plugin, the hub's message path or approvals; CI does not run it.

## Website and docs

Docs pages are markdown in `site/docs/`. After editing them or anything in `site/`, rebuild and check:

```sh
bun site/build.mjs --check
```

The check verifies titles, descriptions, links, JSON-LD, the sitemap and that no page loads anything from another origin. Commit the regenerated `site/public/` files with your change. Docs must describe what the code on the default branch does today; anything not yet released belongs on the roadmap, marked as such.

## Code style

- TypeScript, strict, running on Bun. Prefer Bun and Node built-ins; do not add a dependency for what a few lines can do.
- Keep changes small and focused. Match the style of the file you are in.
- Comments explain why, not what. User-facing texts are plain and say what to do next.
- Every change in behaviour comes with a test that fails without it.
- Never log or print tokens, invite codes or other secrets, and never write them into tests or docs.

## Commits and pull requests

- One logical change per commit, with a subject line that says what changed, for example `hub: refuse links to a revoked peer`. A prefix naming the area (`hub:`, `plugin:`, `installer:`, `site:`, `docs:`) helps.
- Run `bun test` before you push, and `bun site/build.mjs --check` if you touched `site/`.
- Fill in the pull request template: what changed, why, and how you tested it.
- Update the README, `docs/REFERENCE.md`, `site/docs/` and `CHANGELOG.md` (under Unreleased) when behaviour changes.
- No sign-off is required: the project does not use a DCO or a CLA. By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), as the licence's section 5 describes.
