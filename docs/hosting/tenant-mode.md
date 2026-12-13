# Tenant mode: one small hub among many

`HUB_TENANT_MODE=1` makes the hub safe to run as one of many small hubs on one host (hosted hubs, phase 0). It turns on
caps the hub enforces itself and tightens defaults. Without it, and with none of the variables below set, the hub
behaves exactly as before. A variable that is set always applies, in tenant mode or not; tenant mode fills in the
defaults for the ones left unset. A malformed value (not a positive whole number, or a switch other than `0`/`1`)
stops the hub at start, so a typo never silently turns a cap off. Empty counts as unset. The compose deployment
(`deploy/compose`) passes every variable below from `.env` into the hub; on a bare server put them in
`/etc/claude-cross/hub.env` (the hub service and `crossctl-admin` both read it; for `crossctl-admin status` write each
value plain or in one pair of quotes, with no inline comment).

| Variable | Tenant default | What it caps |
|---|---|---|
| `HUB_MAX_DB_BYTES` | 104857600 (100 MiB) | Bytes stored in `hub.db` (pages in use, so space freed by a purge counts as free). At the cap, writes are refused. |
| `HUB_MAX_PEERS` | 10 | Active machines. A new name, or a rotation that lifts a revocation, gets `peer_limit` at enrolment; the invite code is not burned. Rotating an active machine always works. |
| `HUB_MAX_LIVE_NOTES` | 200 | Live notes per author (the built-in cap is 500). |
| `HUB_MAX_NOTE_BYTES_PER_PEER` | 10485760 (10 MiB) | Bytes of notes per author, superseded versions included. |
| `HUB_MAX_QUEUED_PER_SENDER` | 50 | Unread messages from one machine to another; all senders together may queue 4x that for one recipient, so one noisy sender cannot block the others. |
| `HUB_MAX_CONNS_PER_IP` | 10 | Live WebSockets per client address (built-in 20). Each machine has one socket at a time: a new one replaces the old. |
| `HUB_WS_BACKPRESSURE_BYTES` | 1048576 (1 MiB) | Send buffer per socket; a push beyond it is retried by the hub's 10-second tick. |
| `HUB_READONLY` | 0 | `1` puts the hub in read-only maintenance mode: no new content (see below). |
| `HUB_READONLY_FILE` | `READONLY` next to `HUB_DB` | An absolute path; while this file exists, the hub is read-only. Checked on every write, so creating or removing it needs no restart. If the hub cannot see the file (no permission on its directory), it is not read-only. |

Unchanged in tenant mode: 30 messages per minute per machine, 20 note writes per hour, 10 staged batches per hour,
4 MiB of frames per minute per machine, frame and body size limits, auth, origin checks and every security rule.

## At the storage cap and in read-only mode

Writes from sessions (send, reply, notes, staging and committing batches, outcomes, permission prompts) get an error
result whose detail says why: `too_large` with "this hub's storage is full" at the cap, `forbidden` with "this hub is
read-only for maintenance" while read-only. Reading still works: inbox, peers, note search and get, standards, slots, and
acknowledging messages (which is what lets delivered mail be purged). Queued messages are still delivered. A
permission prompt that is refused stays in the session's terminal. Read-only mode also refuses enrolment
(`503 {"error":"read_only"}`). Read-only means no new content, not a frozen file: acknowledgements, read counters on
notes, the hourly purge and trims, bot state and the audit rows of owner viewing commands still write.

With a small send buffer (`HUB_WS_BACKPRESSURE_BYTES`), a machine with a long backlog gets its mail in order as the
buffer drains: the hub stops pushing once the buffer backs up and resumes when it empties (or on the 10-second tick).
A reply to the session's own request that the buffer cannot take closes the connection (code 1013): the session's
requests in flight fail at once ("hub connection closed") instead of hanging, and it reconnects. The caller has to
retry; retrying a `send` or `reply` whose original the hub had already stored delivers a second copy.

Owner commands from Telegram are gated too, since on a hosted hub the owner is the tenant: viewing commands (`/peers`,
`/notes`, `/status`, `/show`, ...) always work; while read-only nothing else does; at the storage cap the commands that
add rows (`/ask`, `/announce`, `/invite`, `/link`) are refused, and freeing ones (`/revoke`, `/unlink`, `/unpublish`,
`/rotate`) still work. `/ask` also counts against the unread share per recipient. `crossctl-admin` on the host is the
operator's break-glass and is never gated.

Under storage pressure (use at or above 80% of the cap, checked every 10 seconds and on a refused write) the hub deletes
the oldest messages that were already read (acknowledged) and are older than 7 days (the longest window any limit
reads: the /ask window; the send rate looks back a minute, thread turns are counted on the thread itself) until use is
back under 80%. Only the hourly maintenance run, never a session's request, may also drop peer-triggered audit rows
(`perm_req_*`, `perm_verdict_rejected`, `tg_ignored`) older than 7 days, and it leaves one `audit_trimmed` row with the
count and the oldest timestamp. When unread mail or notes take most of the space, getting back under 80% may not be
possible: the trim then removes every eligible read message, and each further one once it is 7 days old. Unread mail,
notes and owner audit rows are never
deleted, so inbox history gets shorter on a busy hub, and a hub full of unread mail or notes stays refused until the
owner frees space.

`GET /v1/health` stays `{"ok":true}` in every state: it is unauthenticated and says nothing about usage.

## Usage and alerts

- `/status` in the owner's Telegram chat and `crossctl-admin status` show storage used against the cap, active machines
  against the cap, read-only and tenant mode. Numbers only, no peer content.
- With Telegram configured, the owner gets one message when storage reaches 80% and one at 100%. The level last told
  is kept in the database, so a restart does not repeat it; dropping under 70% re-arms both. A send that fails is
  tried again on the next check.

## Retention

Every hub drops acknowledged messages after 30 days, expired bot state and stale batches. Tenant mode also drops
invites expired over a day ago, audit rows older than 90 days, and conversation threads with no messages left after
30 days (a reply on such a thread gets `not_in_thread`).

## Invite lines for a hub behind a shared installer

By default an invite line points at the hub's own installer: `curl -fsSL <HUB_PUBLIC_URL>/install.sh | bash -s -- <code>
<name>`. A hub that is one of many under one hostname, each served under its own path (`https://<host>/<path>`, with the
proxy stripping the prefix), serves no installer of its own. For such a hub set:

| Variable | Example | Effect |
|---|---|---|
| `HUB_INSTALLER_URL` | `https://<host>/install.sh` | Invite and rotate lines (`/invite`, `/rotate`, `crossctl-admin invite` and `rotate`) become `curl -fsSL <HUB_INSTALLER_URL> \| CROSS_HUB_URL=<HUB_PUBLIC_URL> bash -s -- <code> <name>`. |
| `HUB_PUBLIC_URL` | `https://<host>/<path>` | Required with `HUB_INSTALLER_URL`, and may then carry a path (no trailing slash). |

`HUB_INSTALLER_URL` must be `https://host[:port]/path/name.sh`, and `HUB_PUBLIC_URL` `https://host[:port][/path]`, with
only letters, digits and `. _ -` in the host and path (no `..` segments), at most 120 characters together (the line
must fit Telegram's copy button). Anything else stops the hub at start, and `crossctl-admin` refuses to print a line.
Unset or empty, invite lines are exactly as before.

## Usage and snapshot tools

Two read-only tools ship with the hub for an operator that runs them next to a hub, as the hub's own user, with the
hub's environment (`HUB_DB` is required; neither has a default database path):

- `bun hub/src/usage.ts` prints one JSON line, `{"dbBytes":..,"walBytes":..,"peers":..,"maxPeers":..}`: the database
  and WAL file sizes, active machines, and the machine cap (`0` when no cap applies). Numbers only, never names, messages
  or tokens.
- `bun hub/src/snapshot.ts` writes a consistent copy of the database (`VACUUM INTO` a random `.snapshot-*` file next to
  it, deleted as soon as it is open), gzipped, to stdout. It first removes any `.snapshot-*` left by an interrupted run.
  One run at a time: a second one fails while `.snapshot.lock` is held (a lock older than 10 minutes is taken over).
  On any failure it exits non-zero.

Both refuse a database, WAL or shared-memory file that is a symlink, and open the database read-only.

## Not covered here

Memory and CPU caps come from the container (planned: 64 MB, 0.25 CPU). Measured with Bun 1.4.5: an idle hub is about
38 MB resident, and a machine reconnecting to 100-200 queued 64 KiB messages peaks around 60 MB. 64 MB leaves almost no
room; 128 MB is the safer container limit. The hub has no feature that
reads host files or runs commands for peers; `HUB_PID_FILE` is for local mode only and is not set in a container.
