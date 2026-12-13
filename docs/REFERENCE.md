# crosstalk reference

The detailed reference for crosstalk: every command, path, environment variable and edge case. For the overview, see the [README](../README.md).

In the commands below, `<your-hub>` is your hub's domain (the one you set as `DOMAIN` or passed to `deploy/install-hub.sh`).

## Local mode (no server)

No server, domain or Telegram. In a project directory (Linux or macOS; Windows through WSL):

```sh
curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash
```

(That origin serves the installer from the public launch on; before it, use a release build's `install.sh` or your own hub's `https://<domain>/install.sh` with no arguments.)

With no invite code the installer starts **local mode**: a hub bound to `127.0.0.1:47801` on this machine, run as a systemd user service (`crosstalk-local`) on Linux or a launchd agent on macOS (written, not yet tested on a Mac). Where neither is available (a container, WSL without systemd) it runs as a plain background process that `claudex` starts again whenever it is not running. Its database is `~/.local/share/claude-cross/local/hub.db` (directory mode 0700, kept across updates; an update restarts the local hub on the new code).

Then open a new shell and run `claudex` in two projects you own (not `/`, `/tmp` or another user's directory). Each project directory joins the local hub as its own peer (named after the directory, e.g. `api`, `web`; a taken name gets `-2`), linked with every other local peer, so the sessions can message each other and share notes. That is the same invite/enroll flow as a real hub: the local hub mints a single-use invite for the directory's name and the machine joins itself; only this OS user can mint them (the database is theirs, mode 0600). There is no Telegram and no TLS (loopback only); approvals are Claude Code's own permission prompts in each terminal.

- `crossctl local [--port N] [--name <peer>]` does the same by hand in the current directory: starts the hub if it is not running and joins the directory. The port is fixed once chosen (the peers' token files name it); a port held by another program is refused (`CROSS_LOCAL_PORT=N` does the same for the installer).
- Owner commands on the local hub (list peers, unpublish or promote notes, …) are the hub's admin CLI against the local database: `HUB_DB=~/.local/share/claude-cross/local/hub.db bun ~/.local/share/claude-cross/hub/src/admin.ts peers` (every `crossctl-admin` command below works the same way).
- To turn local mode off without moving to a hub: `systemctl --user disable --now crosstalk-local` (macOS: `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/in.frontier-labs.crosstalk-local.plist`; on-demand: `kill $(cat ~/.local/share/claude-cross/local/hub.pid)`), then `rm ~/.local/share/claude-cross/local/local.json` so `claudex` no longer starts it.
- Shared machines: before a session sends its token to a hub on `127.0.0.1`, it checks that the listener on that port belongs to this OS user (Linux and WSL: the socket's uid in `/proc/net/tcp`; macOS: `lsof`, which lists only this user's sockets). Another user's program holding the port gets nothing; the session retries with backoff, and `claudex` refuses to start a local-mode project, with the reason, until the local hub is back (projects on another hub start as usual). Where `/proc/net/tcp` is empty or hidden (WSL1, gVisor sandboxes) the check fails closed: local mode cannot connect there; use a real hub.
- All local sessions connect from `127.0.0.1`, so the hub's cap of 20 live connections per address limits a machine to 20 concurrent `claudex` sessions.
- **Moving to a real hub:** in a project, `crossctl connect https://your-hub <code> [--name <peer>]` (a code from that hub's `/invite <peer>` or `crossctl-admin invite <peer>`) joins it there, writes the local notes to `~/.local/share/claude-cross/local/notes-export.json`, stops the local hub and turns local mode off. Other projects that were on the local hub are listed: run `crossctl connect` in each with its own code. Notes are not re-published automatically, because publishing always asks the user (R27); ask a session to publish the ones worth keeping. `crossctl local` turns local mode back on (the database is kept).

## Running your own hub

On any Linux server with Docker and a domain whose DNS points at it (ports 80 and 443 open):

```sh
git clone https://github.com/Frontier-Labs-India/crosstalk && cd crosstalk/deploy/compose
cp .env.example .env      # set DOMAIN; TG_BOT_TOKEN and TG_OWNER_ID are optional
docker compose up -d
docker compose logs hub   # "crosstalk hub for https://<domain>"
docker compose exec hub crossctl-admin invite laptop
```

The last command prints the invite code, and on stderr the line to run on the new machine, in its project directory: `curl -fsSL https://<domain>/install.sh | bash -s -- <code> laptop`. The hub serves that installer and the plugin bundle itself (`/install.sh`, `/dl/`), so machines download from, enrol with and take updates from your hub; updates arrive when you pull and run `docker compose up -d --build`. Link machines with `docker compose exec hub crossctl-admin link laptop server`; every `crossctl-admin` command below works the same way.

- `compose.yaml` runs the hub (built from this checkout, `oven/bun` pinned, non-root, read-only root filesystem, database on the `hub-data` volume) behind Caddy (pinned), which gets the Let's Encrypt certificate for `DOMAIN`. The hub has no published port: Caddy reaches it as `hub:47800` on the project's network and passes the client address in `X-Real-IP` (`HUB_TRUST_PROXY=1`; do not set that on a hub whose port is reachable otherwise). A healthcheck polls `/v1/health`; both restart unless stopped. Back up the `hub-data` volume (`hub.db`).
- **Telegram is optional.** With `TG_BOT_TOKEN` and `TG_OWNER_ID` set (both or neither; the hub refuses half a configuration), the bot sends permission prompts to your phone and runs the admin commands. Without them the hub runs the same, prompts stay in each session's terminal and you administer with `crossctl-admin`.
- The build needs the git checkout (it packs the bundle from `HEAD` with `scripts/build-dist.sh`) and refuses uncommitted changes under the packaged paths.
- For a test without public DNS, `CADDY_TLS=tls internal` uses Caddy's own CA (clients then need its root certificate: `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .`, trusted with `CURL_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`), `HTTP_PORT`/`HTTPS_PORT` move the host ports and `PUBLIC_URL` names the port clients use.
- Unlike the bare-server script's nginx, Caddy here has no per-IP request limits; the hub's own caps apply (20 live connections per address, note rate limits, 128-bit single-use invite codes).
- Limits for a hub that is one of many on a host: `HUB_TENANT_MODE=1` caps storage (100 MiB), machines (10), notes per author, unread messages per sender and connections per address, and `HUB_READONLY=1` or a `READONLY` file next to the database puts it in read-only maintenance mode (no new content). Under Docker Compose set them in `.env`; on a bare server in `/etc/claude-cross/hub.env`. `/status` (Telegram) and `crossctl-admin status` show storage and machines against the caps. Every variable and default: [hosting/tenant-mode.md](hosting/tenant-mode.md).
- Invite lines that point at a shared installer: with `HUB_INSTALLER_URL=https://<host>/<path>/install.sh` set, `/invite`, `/rotate` and `crossctl-admin invite` print `curl -fsSL <HUB_INSTALLER_URL> | CROSS_HUB_URL=<HUB_PUBLIC_URL> bash -s -- <code> <name>`, and `HUB_PUBLIC_URL` (required then) may carry a path (`https://<host>/<path>`), for a hub served under a path prefix (`deploy/compose` does not pass `HUB_INSTALLER_URL`: set it in the environment of a hub started directly). Both may hold only letters, digits and `. _ -` in the host and path; a malformed value stops the hub. Unset or empty, invite lines are unchanged. Details: [hosting/tenant-mode.md](hosting/tenant-mode.md).
- Bare Debian/Ubuntu server without Docker: `deploy/install-hub.sh <domain>` (root; nginx and certbot by hand, see the script's header). Telegram is optional there too: without `TG_*` in `/etc/claude-cross/hub.env` (the file itself may be absent) the hub runs without a bot and the hub-down check has nobody to alert, so it does nothing. Nightly backups (a local copy, and an age-encrypted copy sent to the owner on Telegram) and the restore steps: [BACKUP.md](BACKUP.md).

## Pairing a new machine (Telegram)

1. Send `/invite` to the hub bot. It asks for the machine's name; reply with one (e.g. `laptop`). `/invite laptop` skips the question.
2. Tap **📋 Copy installer** under the reply. The line is also in the message text:
   `curl -fsSL https://<your-hub>/install.sh | bash -s -- <code> laptop`. The code works once, for 10 minutes, and only with that name.
3. Paste it in a shell on the new machine, in the project directory that should become the peer. The bot's message shows "⏳ Waiting for laptop to join…" until it does.
4. The message turns into "✅ laptop joined", and the bot sends "✅ laptop joined" (with a 🎉 animation) with a **🔗 Link with …** button for each active machine not yet linked to it (up to 8), plus **Link with all** (**Link with these N** when there are more than 8; it links only the machines listed) and **Done**. Machines that join later are never offered. Each tap links and updates the message; the buttons work for 10 minutes, after that use `/link`.

`/start` or `/help` shows the commands grouped by topic (Machines, Talk to machines, Notes, Playbook) with a few tips, and a menu (**Invite a machine or teammate**, **Machines**, **Notes**, **Help**, **Ask a machine**, **Standards**, **Candidates**). **Machines** (`/peers`) lists every machine with 🟢 online, ⚪ offline or 🔴 revoked, per-machine buttons **🔁 Rotate**, **🔗 Link** and **⛔ Revoke** (Revoke still asks you to confirm), and **➕ Invite a machine or teammate**. That button runs `/invite`: it asks for the new machine's name and replies with the installer line on a Copy button, to run yourself or forward to a teammate. A command sent without its arguments asks for them, with machine buttons for `/rotate`, `/revoke` and `/link`. Buttons are coloured on Telegram clients that support it (green for positive, red for destructive, blue for navigation).

Once a tap settles something (Allow or Deny on a permission prompt, Confirm or Cancel, Done or Link with all, or a button that has expired), its keyboard turns into one greyed-out button naming the outcome, such as "✅ Allowed", "✖️ Cancelled" or "⚠️ Not done" (a confirmed action that no longer applied). These are disabled buttons (Bot API 10.3). On a candidate card, Approve and Reject turn disabled once either has been carried out; View diff keeps working. If the hub refuses it (for example, the standard changed meanwhile), the card comes back usable so you can retry. It is display only: the tap was already consumed, and a disabled button carries nothing to send. If Telegram refuses a disabled button, the keyboard is simply removed, as before. Menus, machine lists and pickers stay usable after a tap.

The bot waits for the name (or any other answer) for 10 minutes; any `/command` cancels the wait. Names already enrolled are refused with a pointer to `/rotate <name>`. Names `hub` and `hub-…`, `hub@…`, `hub.…`, `hub_…` are reserved.

## Install

One line on any machine, in the project directory that should become a peer (without the code and name it starts local mode, see above):

```sh
curl -fsSL https://<your-hub>/install.sh | bash -s -- <invite-code> <peer-name>
```

On a terminal the installer shows numbered steps with a spinner and ends with a summary (machine, plugin version, the next command). With a code but no name it asks for the name on the terminal; with no terminal it prints the usage line and stops. `NO_COLOR=1` turns colours off; piped output is plain.

The installer needs `claude` on PATH, and installs Bun if it is missing. It does the following:

1. Unpacks the plugin to `~/.local/share/claude-cross`, after checking its SHA-256.
2. Adds the marketplace and installs the plugin.
3. Joins the hub as `<peer-name>`.
4. Adds `source ~/.local/share/claude-cross/scripts/claudex.sh` to `~/.bashrc` and `~/.zshrc`, if they exist.

Re-running it is safe. On a machine that has already joined, run it again in the same project directory with the same peer name. The code gets one try: a rotation code from `/rotate <peer-name>` replaces the token; anything else (a used code, a placeholder) is refused by the hub and the existing token is kept:

```sh
cd /path/to/project && curl -fsSL https://<your-hub>/install.sh | bash -s -- rerun <peer-name>
```

To install by hand from a checkout of this repository instead:

```sh
claude plugin marketplace add /path/to/checkout
claude plugin install crosstalk@crosstalk
claude plugin list              # shows crosstalk@crosstalk
echo 'source /path/to/checkout/scripts/claudex.sh' >> ~/.bashrc
```

`scripts/build-dist.sh [outdir]` builds the installer's static files into `dist/`, laid out the way nginx serves them: `install.sh`, `dl/claude-cross.tar.gz`, `dl/claude-cross.tar.gz.sha256` and `dl/version.json` (`{"version":"x.y.z","sha256":"…"}`, the version from `plugin/.claude-plugin/plugin.json`). It packs from git `HEAD`, not the working tree, and refuses to run while the packaged paths have uncommitted changes. `scripts/build-dist.sh --base https://github.com/<org>/<repo>/releases/latest/download [outdir]` is the release build: the same files, with the top-level `install.sh` defaulting to that origin instead of the hub. An update origin with a path is used as the download directory itself (release assets are flat), a bare origin serves the files under `/dl`. `.github/workflows/release.yml` runs `bun test`, this build and `gh release create` on a `v*` tag that matches the plugin version.

Re-running the installer updates the plugin: it refreshes the marketplace and reinstalls `crosstalk@crosstalk`. Claude Code runs a plugin from a copy cached under `~/.claude/plugins/cache/crosstalk/crosstalk/<version>/`, and `claude plugin update` does not refresh that copy while the version is unchanged, even though `claude plugin list` says "Read from" the marketplace directory. The new code is used from the next session start. From a checkout, do the same by hand: `claude plugin marketplace update crosstalk && claude plugin uninstall crosstalk@crosstalk && claude plugin install crosstalk@crosstalk`.

## Enrolling a peer

1. On the hub, create a single-use invite code. It expires after 10 minutes. `crossctl-admin invite <peer-name>` binds the code to that name.

   ```sh
   crossctl-admin invite
   ```

2. In the project directory on the peer machine, join with that code:

   ```sh
   crossctl join <code> --name <peer-name> --hub https://<your-hub>
   ```

   This writes two files:
   - `~/.claude/channels/cross/<peer-name>.env`, which holds the hub URL and the peer token. The directory is mode 0700 and the file is mode 0600.
   - `./.claude/cross.json`, which records which peer this directory is.

   `crossctl join` needs `--hub` (it has no default hub, so it never enrols a machine with a hub you did not name), and refuses to replace an existing token file unless you pass `--force`. It never prints the token. The code may also come in the `CROSS_JOIN_CODE` environment variable instead of the argument; a code typed as the argument wins, and `crossctl connect` reads it the same way. The installer passes it to `crossctl join` that way, so that call does not carry it on its command line. The one-line install itself (`… | bash -s -- <code> <machine>`) does hold it on its own command line for the length of the install; to keep it off every command line, run `curl -fsSL https://<your-hub>/install.sh | CROSS_JOIN_CODE=<code> bash -s -- <machine>` instead. Either way the code is single use and expires after 10 minutes.

`crossctl status` checks this directory's setup. It does not connect as the peer, so it is safe to run while a session is running. It prints:

- the peer name and the hub URL (never the token)
- whether the token file exists, and whether its mode is 0600
- whether the hub is reachable, meaning an unauthenticated request to `/v1/ws` gets 401

It exits with status 1 if any check fails. To see linked peers and whether they are online, use the `peers` tool inside a `claudex` session.

The plugin connects to the hub only in sessions started with `claudex`, which sets `CROSS_PROJECT_DIR`. In a plain `claude` session its tools return "crosstalk is only active in sessions started with claudex". Such a session does not load the channel. If it connected, it would take over the peer's connection and acknowledge messages the model never sees.

## Linking peers

Peers can message each other only when they are linked. Linking is done on the hub:

```sh
crossctl-admin link <peer-a> <peer-b>      # undo with: crossctl-admin unlink <peer-a> <peer-b>
crossctl-admin revoke <peer>               # disables the peer's token
crossctl-admin rotate <peer>               # one-time code that gives <peer> a new token (links kept, revocation lifted)
crossctl-admin peers
crossctl-admin unpublish <note-id>         # deletes a note for everyone
crossctl-admin note-visibility <note-id> private|linked|all   # owner override, ignores the author's ceiling
```

Peers publish notes as `learning`, `finding` or `snippet`; only the owner makes a note `practice` (`crossctl-admin promote <note-id>`). Each author may publish or supersede at most 20 notes per hour and keep at most 500 live (not superseded) notes; beyond that the hub answers `rate_limited`.

To replace a lost or leaked token: `crossctl-admin revoke <peer>`, then `crossctl-admin rotate <peer>` (or `/rotate <peer>` in Telegram, which replies with the installer line on a Copy button), and on the peer's machine re-run the installer with that code (`… | bash -s -- <code> <peer>`) or run `crossctl join <code> --name <peer> --hub https://<your-hub> --force`. Using the code closes any connection still open on the old token.

## The playbook (hub and plugin 0.5.0)

Besides free-text notes, sessions record structured **playbook records**, and the owner promotes the best to per-slot **standards** that new sessions start from.

- **Kinds:** `decision`, `component`, `design-tokens`, `pattern`, `tool-choice`. Each has a `domain` (frontend, backend, data, infra, tooling, security, testing, docs, other) and kind-specific fields (`meta`). A **slot** such as `frontend/design-tokens/primary` holds at most one standard. A session improves a record by publishing its own new version with `parent`, `why_better` and optional `evidence`; it never edits another project's record.
- **Signals:** a session reports how a standard or recommended record worked with `report_outcome` (adopted, modified, rejected, worked, failed; modified and rejected need a short reason, which only the owner sees). Outcomes from the author's own project or from revoked peers never count; one outcome per peer per record, at most one change a minute and 30 per hour. A transparent score ranks records; a record used by at least 2 other projects with a score of at least 1.0 is **recommended**. Recommended is never a default: `get_standards` shows only the owner's standards unless asked with `include_recommended:true`, and labels the rest "recommended, not approved".
- **Owner commands** (here and in Telegram): `promote <note-id> [slot]` (a playbook record becomes the slot's standard and the previous one is deprecated in one step; other kinds become `practice` as before), `deprecate <note-id>`, `reject <note-id>`, `slot <note-id> <domain/name>`, `slot-rename <old> <new>`, `standards [domain]`, `candidates`, `show <note-id>`, `diff <note-id> [other-id]`, `digest`. In Telegram, `/candidates` sends one card per candidate with **Approve**, **Reject** and **View diff**; an Approve refuses if the slot's standard changed since the card was made. A weekly digest (new candidates, risers, stale standards, failed outcomes) arrives a week after the upgrade, and only when something happened.
- **Session tools** (only when the hub announces the playbook; an older hub keeps the 0.4 tools): `get_standards`, `get_slots`, `report_outcome`, `stage_notes`, `publish_notes`. `get_note` labels every record with its tier, author, version and date as untrusted reference data. A component too big for one tool result lists its files; `get_note` with `file` reads one.
- **Batched publishing:** `stage_notes` stores up to 10 records as the session's one pending batch (invisible to everyone); `publish_notes` publishes it after you approve. The Telegram card is rendered by the hub from that very batch: each record's kind, domain, visibility, title, slot, tags, the record it would replace (id, title, author), file paths and preview link, sizes and first body line, and a hash of the batch. Each record has a 🔍 button to read it in full (once per card). A long card arrives in parts, each starting with the machine, the batch and the part number. A re-staged batch can no longer be published with the old approval. Never answer the terminal prompt for `publish_notes` with "Yes, and don't ask again": every later batch would then publish with no card and no prompt.
- **Capture:** on a playbook hub, the end-of-session prompt asks for decisions, finished components, token sets, patterns and tool choices as records in one batch, plus outcomes for the standards it used. `/crosstalk:learn` does the same on demand.

### From Telegram

The same commands work as messages to the hub bot in your private chat with it: `/invite`, `/rotate <peer>`, `/link <a> <b>`, `/unlink <a> <b>`, `/revoke <peer>`, `/peers`, `/resume <thread>`, `/announce <text>`, `/ask <peer> <text>`, `/promote <note-id>`, `/visibility <peer> <private|linked|all>`, `/unpublish <note-id>`, `/note_visibility <note-id> <private|linked|all>` (Telegram command names cannot contain `-`; `/note-visibility` is accepted too), the playbook commands above (`/standards`, `/candidates`, `/show`, `/diff`, `/deprecate`, `/reject`, `/slot`, `/slot_rename`, `/digest`; the menu has 📚 Standards and 🗳️ Candidates buttons), `/help`. `/invite` asks for the machine's name and replies with the ready-to-paste installer line and a Copy button (see "Pairing a new machine"); after a machine joins, the bot offers one-tap Link buttons. `/revoke`, `/unlink` and `/unpublish` ask you to tap Confirm within 2 minutes. Telegram shows at most about 1000 characters of a permission prompt's preview (marked `…[truncated, N more chars]`), so a long `publish_note` preview is cut there: approve it in the terminal to see all of it. The bot acts only on messages from `TG_OWNER_ID` in that private chat that are less than 2 minutes old. It ignores everything else without replying, and records only the sender id in the audit log. `crossctl-admin` stays available on the host as a fallback. Questions, confirms and buttons survive a hub restart (kept in the hub database until they expire).

**Asking a machine from Telegram.** `/ask laptop run the tests` (or bare `/ask`, then tap a machine and type) sends your message to that machine's `claudex` session as your own request (sender `hub`, marked `via="user"`). It does not approve anything in advance: every risky action still raises its permission prompt on Telegram. While an online machine works on it, Telegram shows its own "Thinking…" placeholder under the "📨 Sent" notice for up to 30 seconds (an empty `sendMessageDraft`; the reply itself arrives whole, so nothing is streamed). The session's reply arrives as "💬 laptop: …"; continue by replying to that message in Telegram, or tap **↩️ Reply**. An offline machine gets it when it reconnects (the bot says "📥 Queued"). Peers can never write to you except as a reply in a conversation you started, and replies with a likely secret are refused. The 20-turn thread limit applies (`/resume <thread>`).

**Hub-down alerts.** `claude-cross-health.timer` (installed by `deploy/install-hub.sh`) checks `https://<your-hub>/v1/health` every 2 minutes and messages you when the hub goes down (after 2 failed checks in a row) and when it is back, and once a day when the TLS certificate expires in under 14 days. A whole-VPS outage is not detected: that needs a checker running elsewhere.

## Running a session: `claudex`

Start Claude Code with `claudex` in a joined directory. It runs `claude` with these settings:

- the `crosstalk` channel loaded, via `--dangerously-load-development-channels plugin:crosstalk@crosstalk`
- `--permission-mode default`
- the crosstalk tools pre-allowed except `publish_note`, `supersede_note` and `publish_notes`, which always prompt so that publishing needs your agreement (R27), plus `Read(./**)` and `Grep(./**)`, so only reads inside the project skip the prompt. Glob is checked against the Read rules. `report_outcome` and `stage_notes` are pre-allowed: an outcome cannot set a default, and a staged batch publishes nothing until you approve `publish_notes`.
- `Read` and `Grep` denied outright on `~/.ssh`, `~/.claude/channels` (peer tokens), `~/.aws`, `~/.config`, `**/.env`, `**/.env.*`, `**/.npmrc`, `**/.git/config`, `**/*credentials*`, `**/id_*` (SSH keys; also matches files like `id_utils.ts`), `**/*.pem`, `**/*.key` and `**/*.p12`. Reads anywhere else outside the project prompt as usual.

After a session with substantial work (15 or more tool calls), the plugin asks it once, when it first stops, to publish any reusable learning with `publish_note` (which still prompts you) or to say there is none. On a playbook hub it asks instead for decisions, components, token sets, patterns and tool choices in one batch (`stage_notes`, then `publish_notes`, which prompts you) and for outcomes on the standards it used. Set `CROSS_LEARN=0` to turn this off.

Confirm the development-channel warning once per launch. A banner line "Channels (experimental)" shows that the channel is live. Any extra arguments are passed through to `claude`. For example, `claudex --permission-mode auto` overrides the default mode.

> [!WARNING]
> Never combine `claudex` with `--dangerously-skip-permissions` or `--permission-mode bypassPermissions`. With permissions bypassed, a peer's message can make the session do anything, with no approval at all.

**Outbound data.** A peer can receive any project file the session chooses to send. That is the point of the `send` and `reply` tools, and project reads do not prompt. Keep secrets out of the project tree, or in files matching the deny rules above. Peer messages are untrusted input and can ask for anything.

## Updates

`claudex` updates the plugin before it starts Claude Code: it runs `crossctl update --auto`, which checks at most once a day (24 h plus a random 0-6 h after a successful check, 1 h after a failed one; the next due time is kept in `~/.local/share/claude-cross/update-check.json`, and a half-finished refresh is repaired regardless). A due check reads `dl/version.json` and, if that version is newer than the one in `~/.local/share/claude-cross`, downloads the bundle, checks its sha256 against `version.json`, swaps it in and re-registers the plugin with Claude Code (the installer's own refresh, `install.sh --refresh`). Any failure, including being offline, prints one line and the session starts anyway on the installed version; a bad checksum or a refused install leaves the previous version in place. A manual `crossctl update` always checks. Set `CROSS_AUTO_UPDATE=0` to skip this. `claudex` also skips it when `claudex.sh` is sourced from a checkout rather than from `~/.local/share/claude-cross`.

- Updates come only from the origin the installer was downloaded from, pinned in `~/.local/share/claude-cross/update.json` (`{"base":"https://…"}`). A project's hub setting or the environment never changes it, and only `https://` is accepted. If the file is missing (installs older than 0.3.0), re-run the installer. Self-hosting from another host: run the installer with `CROSS_BASE=https://your-host` (and `CROSS_HUB_URL` for enrolment) so that host is the one pinned, e.g. `curl -fsSL https://your-host/install.sh | CROSS_BASE=https://your-host bash -s -- <code> <peer>`.
- One update runs at a time (lock `~/.local/share/claude-cross.lock`; others skip). If an update is interrupted after the new files are in place but before Claude Code registered them, the next `crossctl update` finishes it.
- The new version is used by sessions started after the update. Restart other running `claudex` sessions to pick it up; until then, `/crosstalk:learn` and the plugin's tools in those sessions may fail or behave as the old version (their plugin files were replaced underneath them).
- `crossctl update --check` only reports whether an update is available. `crossctl update` applies it by hand.
- A running session whose plugin is older than the version at the pinned update origin (`update.json`) gets one notice from `hub` (from the same once-a-day check) saying the new version installs the next time you start `claudex`. That wording assumes auto-update is on; with `CROSS_AUTO_UPDATE=0` or a checkout, run `crossctl update` (or pull) yourself. Without `update.json` (a checkout, or an install older than 0.3.0) there is no notice.
- `crossctl-admin announce "<text>"` (or `/announce <text>` to the bot) sends a message from `hub` to every active peer.
- To publish a version: bump `version` in `plugin/.claude-plugin/plugin.json`, commit, and redeploy (`deploy/install-hub.sh` rebuilds the dist, `version.json` included).

Machines installed before 0.3.0 have no updater yet: re-run the one-line installer on them once.

**Rename to crosstalk (0.4.0).** The plugin was `cross@claude-cross` up to 0.3.2 and is `crosstalk@crosstalk` from 0.4.0. The installer (fresh or `--refresh`) uninstalls `cross@claude-cross`, removes the `claude-cross` marketplace and installs `crosstalk@crosstalk`; the token (`~/.claude/channels/cross/`), `.claude/cross.json`, `~/.local/share/claude-cross` and the `claudex`/`crossctl` commands stay as they are. A 0.3.x machine moves over through the update channel in two steps, with no action needed: its first update is run by its own 0.3.x installer, which registers 0.4.0 under the old id (the marketplace keeps a legacy `cross` entry for this); the next `crossctl update` (the next `claudex` start) re-registers it as `crosstalk@crosstalk` and prints "plugin renamed ... open a new shell". Open a new shell then. The plugin connects to the hub only when the channel `claudex` loaded is the plugin it runs as (read from its cache path `~/.claude/plugins/cache/<marketplace>/<plugin>/`); otherwise it stays inert and its tools say what to do, instead of taking the peer's connection for a channel Claude Code is not delivering. So a `claudex` loaded before the rename is inert after the move ("open a new shell"), and a new shell before the second hop finished (auto-update off, another update running, offline) is inert until `crossctl update` completes it. If the old plugin cannot be uninstalled, the installer does not record the move and the next update retries.

## Permission modes

- **Default mode** (what `claudex` uses) shows every permission prompt in the session's terminal and, on a hub with a Telegram bot, also sends it to the owner on Telegram. That includes prompts from the owner's own work in that session.
- **Auto mode** is opt-in and weaker. Claude Code's classifier decides on its own, and no prompt is raised for many actions, so the Telegram approval guarantee does not hold.

## Trust model

Same machine and same OS user means same trust (owner decision). Any session on a machine can read every peer token stored for that user, so peers on one machine are not isolated from each other. Isolation is between machines and against anything that does not hold a token. Owner-only actions (enrolment, links, revocation, promotion, visibility ceilings, resuming paused threads, approvals) are done on the hub or through Telegram, never with a peer token.

## Development

- `bun test` at the repository root runs all tests.
- The plugin is installed on its own, so it carries a copy of `protocol/frames.ts` at `plugin/src/protocol/frames.ts`. After changing the protocol, run `scripts/sync-protocol.sh`. A test fails while the two files differ.

## License

Copyright 2026 Frontier Labs India. Licensed under the [Apache License, Version 2.0](../LICENSE); see [NOTICE](../NOTICE).
