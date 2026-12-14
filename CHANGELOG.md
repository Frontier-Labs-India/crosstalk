# Changelog

All notable changes to crosstalk are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). A version is the plugin version in `plugin/.claude-plugin/plugin.json`; dates are UTC. Each change is listed under the first version bump whose commit contains it in git history. Some versions (0.3.2, 0.4.1) were bumped on a branch and reached the default branch only together with the next one.

## [Unreleased]

### Added

- Telegram: after a tap that settles something (Allow/Deny, Confirm/Cancel, Done, an expired button), the keyboard becomes one disabled button naming the outcome (Bot API 10.3), and a candidate card's Approve and Reject turn disabled once either is carried out (a refused one leaves the card usable); refused by Telegram, the keyboard is removed as before.
- Telegram: an `/ask` to an online machine shows Telegram's "Thinking…" placeholder (`sendMessageDraft`) until the reply arrives or 30 seconds pass.
- Telegram: the menu's invite button reads **➕ Invite a machine or teammate** and also appears under `/peers`, running the usual invite flow.
- A kit for a real Telegram demo recording (`docs/assets/demo-telegram/`). `run.sh` starts a scratch hub on 127.0.0.1 with a throwaway bot read once from a 0600 file (a bot already named "crosstalk", likely a real hub's, is refused unless `--reuse-bot`), enrols `web` and `api` through the hub's invite and join path, starts two real `claudex` sessions in tmux, and directs the take with on-terminal cues. A request nobody taps is denied after a timeout. `run.sh --rehearse` starts nothing. `cleanup.sh` acts only on what the run created. `post.sh` uses ffmpeg to trim, crop, blur (iPhone and Android presets) or fill, add captions and strip metadata, and writes MP4, WebM, GIF and a poster. Its leak check fails on any tag outside a short allowlist and on any stream but one video stream. `test.sh` covers the guards with the hub's fake Telegram mode. The recording itself has not been made yet.
- The real demo recording in the README (poster linking to the MP4, GIF on request) and under the landing page hero (click-to-play WebM/MP4 with a WebP poster, no layout shift).
- "Works with crosstalk" badges: static SVGs for light and dark backgrounds (`docs/assets/badges`, served at `/badges/`), a docs page and a README section.
- A 1200x630 share card per docs page (its `og:image` and `twitter:image`) and per cookbook recipe, rendered by `scripts/render-share.mjs`.
- Launch drafts in `docs/launch` (dev.to, video script, Product Hunt, Show HN, X/LinkedIn, r/ClaudeAI) and a checklist of the owner's steps. Nothing was posted.
- Hub tenant mode (`HUB_TENANT_MODE=1`) for running many small hubs on one host: the hub enforces a storage cap (`HUB_MAX_DB_BYTES`, 100 MiB by default) and caps on machines, live notes and note bytes per author, unread messages per sender, and connections per address, each set by an environment variable (see `docs/hosting/tenant-mode.md`). At a cap a session gets a clear error and can still read and receive; nothing is dropped silently. Under storage pressure the hub trims read messages older than 7 days, and its hourly run also trims peer audit rows older than 7 days, leaving a summary row. Unread mail and notes are never trimmed. Owner commands from Telegram are gated too (in read-only mode only viewing commands work; at the cap /ask, /announce, /invite and /link are refused); `crossctl-admin` is not. The owner is told on Telegram once at 80% and once at 100% storage. Tenant mode also purges spent invites, old audit rows and empty threads. Without tenant mode and these variables the hub behaves as before.
- Read-only maintenance mode: `HUB_READONLY=1`, or a flag file (`HUB_READONLY_FILE`, by default `READONLY` next to the database in tenant mode) that takes effect without a restart. New content and enrolment are refused; health, reads, acks and owner viewing commands keep working (owner commands that change something work only from `crossctl-admin`).
- `/status` (Telegram) and `crossctl-admin status`: storage used, machines, read-only and tenant mode.
- `HUB_INSTALLER_URL`: invite and rotate lines can point at a shared installer and name the hub with `CROSS_HUB_URL`, for hubs served under a path (`HUB_PUBLIC_URL` may then carry one). Malformed values stop the hub. Unset or empty, invite lines are byte-identical to before.
- `hub/src/usage.ts` (database and WAL sizes, active machines and the cap, as one JSON line of numbers) and `hub/src/snapshot.ts` (a consistent gzipped copy of the database on stdout), read-only tools for an operator running many hubs.

### Changed

- Docs: a security and privacy section in the README and a rewritten `/docs/security/` page say what is encrypted (TLS to remote hubs; the production hub negotiates the hybrid post-quantum key exchange `X25519MLKEM768`) and what is not (no end-to-end encryption: the hub operator can read messages and notes), the hosted hubs' private-beta status and storage, backups, and that release signatures are not enforced yet because no signing key is pinned. The README and the install step no longer say releases are signed.
- Telegram `/help` groups the commands by topic and ends with tips that match how the bot behaves; the internal `/staged` is no longer in the bot's command menu.
- Telegram approval cards start with a 🔐 heading; Cancel and the record buttons are blue.
- `bun site/build.mjs --check` counts video posters, fails on missing local assets or share cards, and leaves `preload="none"` video sources out of the page weight.
- The hub reads queued message bodies only for connected recipients, and hands a reconnecting machine its backlog row by row instead of loading it whole into the hub's memory.
- When a machine's send buffer backs up, the hub pauses its mail and resumes in order once the buffer drains, instead of dropping messages until the next reconnect; a reply the buffer cannot take closes the connection, so the request fails at once ("hub connection closed") instead of hanging and the session reconnects; the caller retries, and a retried `send` or `reply` whose original was stored delivers a second copy.
- Docker Compose passes the tenant limit variables from `.env`, and the bare-server `crossctl-admin` reads them from `hub.env`.

## [0.5.0] - 2026-12-13

### Added

- The evolving playbook (needs an updated hub; a 0.5.0 plugin on an older hub keeps the 0.4 behaviour):
  - Structured records: `decision`, `component`, `design-tokens`, `pattern` and `tool-choice`, with a domain, a slot and kind-specific fields. A session improves a record by publishing its own new version with a reason.
  - `report_outcome`: sessions say how a standard or recommended record worked. Outcomes from other projects rank records with a transparent score; records ranked by at least two projects are shown as "recommended, not approved", only when asked.
  - Owner commands, in `crossctl-admin` and Telegram: promote a record to its slot's standard, deprecate, reject, assign and rename slots, list standards and candidates, show, diff and a weekly digest. Telegram cards have Approve, Reject and View diff buttons.
  - Session tools `get_standards`, `get_slots`, `report_outcome`, `stage_notes` and `publish_notes`; session start lists the user's standards.
  - Batched publishing: one approval for up to 10 records, on a card the hub renders from the staged batch, showing every field that changes what is published (slot, tags, the record a new version would replace) with a button to read each record in full.
  - The end-of-session prompt and `/crosstalk:learn` ask for decisions, components and outcomes on a playbook hub.

### Changed

- `get_note` labels every record with its tier, author, version and date as untrusted reference data.
- A message pushed into a session shows `<` as `‹` instead of `&lt;`, so it reads normally and still cannot open or close a tag.
- The installer passes the invite code to `crossctl join` in the `CROSS_JOIN_CODE` environment variable, so that call does not carry it on its command line. The installer also takes the code from `CROSS_JOIN_CODE` (`curl … | CROSS_JOIN_CODE=<code> bash -s -- <machine>`), which keeps it off its own command line too; the usual one-line form still holds it there during the install. A typed code still works.

## [0.4.4]

### Added

- Signed releases: an ed25519 signature over each release (`dl/version.json.sig`), checked by the installer, `crossctl update`, claudex auto-update and `--refresh` before anything is unpacked. A build that pins a key refuses a missing or bad signature, a revoked or retired key, a rollback (`crossctl update --force-downgrade` installs an older release after a yes on the terminal) and a version.json that disagrees with the signed statement. No key is pinned in this release, so updates behave as before until the owner pins one; see `docs/RELEASING.md`.
- Tests keep their temporary files in one per-run directory that is removed at the end, and two flaky installer tests are fixed.

### Changed

- `crossctl join` has no default hub: without `--hub` it refuses instead of enrolling with a hub Frontier Labs runs. The installer, local mode and `crossctl connect` always pass the hub, so they are unaffected.

## [0.4.3] - 2026-12-13

### Added

- Released under the Apache-2.0 licence, with a `NOTICE` file and licence, author, homepage and repository metadata in the plugin and package manifests.
- `deploy/compose`: Docker Compose setup with the hub (pinned Bun, non-root, read-only root filesystem) behind Caddy with automatic HTTPS and a healthcheck. The hub serves the installer for its own URL.

### Changed

- `claudex` refuses to start only for a project in local mode whose local hub is unavailable, and says why. Projects on another hub, and other local-mode errors, start as before.

### Security

- A session sends its token to a hub on `127.0.0.1` only if the program listening on that port belongs to the same OS user. Where this cannot be checked (WSL1, gVisor) local mode fails closed.

## [0.4.2] - 2026-12-13

### Added

- Local mode: with no invite code the installer starts a hub on `127.0.0.1` for this machine (a systemd user service on Linux, a launchd agent on macOS, untested, or a background process that `claudex` restarts). Each project directory joins as its own peer, linked with the others. `crossctl local` does the same by hand.
- `crossctl connect <hub-url> <code>` moves a project from local mode to a real hub and exports its local notes.
- Telegram is optional on the hub: without `TG_BOT_TOKEN` and `TG_OWNER_ID` it runs without a bot, and half a configuration is refused. `HUB_PUBLIC_URL` sets the URL in invite lines.
- A release workflow that builds the installer for a GitHub Release origin on a version tag.

### Changed

- Automatic update checks run at most once a day, with jitter; a failed check backs off for an hour.

### Security

- The bare-server nginx configuration limits concurrent connections per IP on `/install.sh`, `/dl/` and `/v1/ws`.

## [0.4.1] - 2026-12-13

### Changed

- The hub caps live WebSocket connections per remote address (close code 4008), and the plugin backs off when it hits the cap.
- User-visible texts say crosstalk, and the hub sets the Telegram bot's name and description when it starts.
- The plugin stays inert, with tools that explain what to do, unless `claudex` loaded the plugin id it runs as.

### Fixed

- The installer retries removing the old plugin id when the first attempt fails.

## [0.4.0] - 2026-12-13

### Changed

- Renamed to crosstalk: the plugin is `crosstalk@crosstalk` (was `cross@claude-cross`). The installer and the update channel migrate existing machines; tokens, `.claude/cross.json` and the `claudex` and `crossctl` commands are unchanged.
- `/ask` conversations close 7 days after your last message.
- Linking refuses a revoked peer.

## [0.3.2] - 2026-12-13

### Added

- `/ask <peer> <text>` in Telegram sends your message to a machine's session as your request; its reply comes back to the chat.
- `/v1/health` on the hub, and a timer (installed by `deploy/install-hub.sh`) that alerts you on Telegram when the hub goes down or comes back, and when its certificate is about to expire.
- After a session with substantial work, a Stop hook asks it once to publish a reusable learning (`CROSS_LEARN=0` turns it off).

### Changed

- Bot questions, confirmations and buttons are kept in the hub database, so a hub restart keeps them.
- Telegram menu and machine buttons are single use and bound to their message; every admin tap must come from the owner's private chat.
- `crossctl status` shows a red cross and a hint on a check that stops it.

## [0.3.1] - 2026-12-13

### Added

- Easier pairing: `/invite` asks for the machine's name and replies with a Copy installer button; after a machine joins, one tap links it with the others.
- Re-running the installer with a rotation code replaces the machine's token.
- Telegram bot menu, `/peers` with online status and per-machine buttons, `/notes`, and commands that ask for missing arguments.
- The installer shows numbered steps, a spinner and a summary on a terminal, and asks for a missing code or name.
- `crossctl status` shows a tick or a cross per check on a terminal.
- Owner commands to unpublish a note and override a note's visibility.

### Security

- Pinned update origin: updates come only from the origin the installer was downloaded from, over `https://`, with bounded downloads and a lock.
- Lines of a permission prompt that look like secrets are redacted before the prompt leaves the machine.
- Limits on note publishing per author, and reserved `hub` names.

## [0.3.0] - 2026-12-12

### Added

- Update channel: `version.json` on the hub, `crossctl update`, automatic updates from `claudex`, and a notice in running sessions when a newer version is available.
- Shared knowledge notes: `publish_note`, `search_notes`, `get_note` and `supersede_note`, with visibility, a secret check on the machine and on the hub, and recall of owner-promoted practices at session start. A `learn` skill proposes notes from a session.
- Owner administration through the Telegram bot, and announcements from the hub to every peer.

### Security

- Publishing a note always asks for permission.

## [0.2.0] - 2026-12-12

### Added

- `crossctl-admin rotate <peer>` issues a one-time code that gives a peer a new token; using it closes any connection still open on the old token.

### Fixed

- Re-running the installer refreshes the marketplace and reinstalls the plugin.
- Pending permission prompts are sent again on every reconnect; inbox bodies are capped and escaped.
- Telegram approval taps are bound to the message they were sent with.

### Security

- A wider list of secret paths that `claudex` denies to Read and Grep.

## [0.1.0] - 2026-12-12

### Added

- First version: the hub (peers, single-use invites, links, an authenticated WebSocket server, messaging with threads, turn limits and redelivery, Telegram approvals of permission prompts, the `crossctl-admin` CLI), the channel plugin for Claude Code, the `claudex` launcher, `crossctl join` and `crossctl status`, and a one-line installer served by the hub.
