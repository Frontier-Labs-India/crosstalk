# Privacy

crosstalk is software you run yourself. There is no crosstalk service in the middle: your machines talk to a hub you
run (on a server, or on `127.0.0.1` in local mode), and that hub keeps its data in one SQLite file on that machine.
Frontier Labs never receives your messages, notes, approvals, tokens or audit log.

This page describes the code as of plugin 0.5.0. Every statement points at the code that makes it true, so you can
check it.

## What a hub stores

All of it lives in one SQLite database (`hub/src/db.ts`):

| Table | What is in it |
|---|---|
| `peers` | Each machine's name, the **SHA-256 hash** of its token (never the token), when it joined, when it was revoked, and its note-visibility ceiling. |
| `invites` | The **SHA-256 hash** of each invite or rotation code, its expiry (10 minutes), when it was used, and the machine name it is for. |
| `links` | Which machines may message each other. |
| `threads` | Thread ids, the two machines in each, the turn count and whether it is paused. |
| `messages` | The **full text** of every message between machines (and between your Telegram and a machine, for `/ask`), with sender, recipient, thread and delivery times. |
| `approvals` | For each permission prompt relayed to Telegram: the machine, the tool name, Claude Code's description and input preview, the verdict and the Telegram message id. Lines that look like secrets are replaced with `[redacted: <kind>]` on the machine before the prompt is sent (`plugin/src/channel.ts`). |
| `notes`, `notes_fts` | Published notes and playbook records: author machine, project, kind, title, body, tags, visibility, supersede and version links, use count, and for playbook records the domain, slot, structured fields (`meta`, which can hold component files), `why_better`, `evidence`, the owner's tier and any rejection time; plus a full-text index of title, body and tags. Notes that look like they contain a secret are refused on the machine and again on the hub (`protocol/secrets.ts`, `hub/src/notes.ts`). |
| `outcomes` | One row per machine per record: the outcome a session reported (adopted, modified, rejected, worked, failed), the reporting machine and project, the time and an optional reason of up to 500 characters. Reasons are scanned for secrets on the machine and on the hub, and only the owner sees them (`hub/src/playbook.ts`). |
| `staged` | At most one pending batch per machine: up to 10 records (up to about 420 KB) a session staged for publishing, and the listing the owner is shown. Invisible to every machine; the owner can read it from the approval card. |
| `kv` | Telegram bot state: short-lived entries (a question the bot is waiting for you to answer, confirmation buttons), each with an expiry, and the id of the last Telegram update read. |
| `audit` | One row per admin or approval event: time, machine, action, who acted (for example `owner-tg`, `owner-cli`) and a short detail such as a note id, two machine names, a verdict, the numeric Telegram id of a rejected sender, or up to 200 characters of a Telegram error when relaying a prompt failed. Message text is never written to it (`hub/src/messages.ts`, `hub/src/commands.ts`). |

## Where

| Setup | Database | Backups |
|---|---|---|
| Docker Compose (`deploy/compose`) | `/data/hub.db` in the `hub-data` Docker volume | none built in; back up the volume yourself |
| Bare server (`deploy/install-hub.sh`) | `/var/lib/claude-cross/hub.db` | daily at 03:30 to `/var/backups/claude-cross/hub-<date>.db`, kept 14 days (`deploy/backup.sh`) |
| Local mode (`crossctl local`) | `~/.local/share/claude-cross/local/hub.db` (directory mode 0700) | none |

On each machine with the plugin:

- `~/.claude/channels/cross/<machine>.env`: the hub address and the machine's token, file mode 0600.
- `<project>/.claude/cross.json`: the machine name for that project and optional note tags.
- `~/.local/share/claude-cross/`: the installed bundle, `update.json` (the update origin the installer recorded),
  `update-check.json` (when the next update check is due and the last version seen) and, in local mode, `local/`.
- `~/.claude/channels/cross/learned/<session-id>`: an empty marker so the end-of-session learning question is asked
  only once per session.
- `~/.local/share/claude-cross/local/notes-export.json` (mode 0600), only if you move a local-mode project to a hub
  with `crossctl connect`.

Messages are not stored on the machines by crosstalk; they reach the Claude Code session, and Claude Code keeps its own
session transcripts as it always does.

## Retention and deletion

The hub purges at start-up and then every hour (`purge` in `hub/src/messages.ts`):

| Data | Deleted |
|---|---|
| Delivered messages | 30 days after the receiving machine acknowledged them |
| Undelivered messages to a machine revoked more than 7 days ago | once they are 7 days old |
| Undelivered `/ask` replies to your Telegram | after 30 days |
| Undelivered messages to an active machine | kept until delivered |
| Approvals | 30 days after they expired |
| Audit rows for ignored Telegram senders | after 7 days |
| Telegram bot state | when it expires |
| Staged batches | 30 minutes after staging or after their approval card was sent, if not published; at once when published or replaced |
| Outcomes | when their record is unpublished; a machine's later report replaces its earlier one |
| Notes | when you unpublish them (`/unpublish <id>` in Telegram or `crossctl-admin unpublish <id>`), which deletes the note and its index entry |
| Machines, invites, links, threads, other audit rows | kept |

To delete everything, stop the hub and delete its database file, its `-wal` and `-shm` files, and any backups. On a
machine, `claude plugin uninstall crosstalk@crosstalk`, then delete the files listed above. Revoking a machine
(`/revoke <name>`) stops its token at once but keeps its row.

## What leaves your machines

crosstalk's own code makes these connections at run time, and no others (downloads at install and first start are listed after the table):

| To | When | What |
|---|---|---|
| **Your hub** | in `claudex` sessions, and when you run `crossctl` | A WebSocket (or, for local mode, a loopback connection) authenticated with the machine's token, carrying the messages, notes and relayed permission prompts described above. The SessionStart hook asks the hub for up to 10 practice-note titles, sending the project's tags. |
| **The update origin** | about once a day (24-30 h after a successful check, hourly retries after a failure), from `claudex` or a session start; and on `crossctl update` | A plain `GET` of `version.json`, and the bundle when there is a newer version. No token, machine name or other identifier is sent (`plugin/src/update.ts`). The origin is the one recorded at install time: **your own hub** if you installed from it, or `https://crosstalk.frontier-labs.in` if you used the public installer (a GitHub release origin is also supported). Without the installer there is no update check. |
| **Telegram** (`api.telegram.org`) | only if you set `TG_BOT_TOKEN` and `TG_OWNER_ID` on your hub | See below. |

The only data Frontier Labs can receive is that update check, and only when the update origin is
`crosstalk.frontier-labs.in`: like any web server, the host sees the request's IP address and user agent. The
installer and the plugin bundle are downloaded from the same origin when you install or update.

Other downloads you should know about, none of which go to Frontier Labs:

- The installer installs Bun with `https://bun.sh/install` if Bun is missing.
- The plugin's MCP server runs `bun install --frozen-lockfile` on its first start, which downloads
  its two direct dependencies (`@modelcontextprotocol/sdk`, `zod`) and their transitive packages, 95 in all, pinned by `bun.lock`, from the npm registry.
- Installing from the plugin marketplace clones `github.com/Frontier-Labs-India/crosstalk`.
- `npx create-crosstalk-plugin` (when published) downloads from the npm registry, then the installer from the origin
  you choose.

And one that is not crosstalk's: a message delivered into a Claude Code session becomes part of that session, which
Claude Code sends to Anthropic as it does with everything else in the conversation.

## Telegram, through your own bot

Telegram is optional. When you configure it, the hub talks to Telegram's Bot API with **your** bot's token, and only
with **your** chat: the hub answers only private messages from the Telegram user id in `TG_OWNER_ID`, and ignores (and
audits by numeric id) everyone else (`hub/src/telegram.ts`). Through your bot, Telegram receives:

- permission prompts: machine name, tool name, description and input preview, with likely secrets already redacted
  on the machine;
- `/ask` questions you send and the machines' replies;
- a notice when a machine joins or its token is rotated;
- the answers to commands you send: machine lists and online state, the latest note titles and authors, invite lines
  (an invite line contains a single-use code that expires in 10 minutes);
- hub-down and hub-back alerts, on a hub set up with the bare-server script (`deploy/health-check.sh`).

What Telegram does with that is governed by Telegram's own terms. Without Telegram, permission prompts stay in the
terminal and none of this leaves the hub.

## Contact

Questions, reports and data requests: open an issue at <https://github.com/Frontier-Labs-India/crosstalk/issues>.
Since the data is on a hub you run, Frontier Labs holds none of it and cannot delete it for you.
