# Telegram admin guide

> Run your crosstalk hub from Telegram: /invite machines, /peers, /ask a machine a question, approve permission prompts and get hub-down alerts.

Canonical: https://crosstalk.frontier-labs.in/docs/telegram/  
Updated: 2026-12-14 for crosstalk 0.5.0

A Telegram bot on your own hub brings the permission prompts of your crosstalk sessions to your phone and runs the hub's admin commands. It is optional: without it, prompts stay in each terminal and you administer the hub with `crossctl-admin` on the server. Local mode has no bot.

Telegram is a third party, and chats with a bot are not end-to-end encrypted: Telegram can read the prompts (with likely secrets redacted), questions and replies the bot relays. See [Security and privacy](https://crosstalk.frontier-labs.in/docs/security/#who-can-read-what).

## Connect a bot

1. In Telegram, create a bot with @BotFather and copy its token.
2. Get your numeric user id, for example from @userinfobot.
3. On the hub, set both in `deploy/compose/.env` (or `/etc/claude-cross/hub.env` on a bare server), then restart the hub. Set both or neither: the hub refuses half a configuration.

```text deploy/compose/.env
TG_BOT_TOKEN=<token from BotFather>
TG_OWNER_ID=<your numeric user id>
```

```sh
docker compose up -d
```

Send `/start` or `/help` to the bot. It shows a menu: **Invite a machine**, **Machines**, **Notes**, **Help** and **Ask a machine**.

> [!NOTE]
> The bot acts only on messages from `TG_OWNER_ID` in your private chat with it that are less than 2 minutes old. It ignores everything else without replying.

## Invite a machine with /invite

1. Send `/invite`. The bot asks for the machine's name; reply with one, for example `laptop`. `/invite laptop` skips the question.
2. Tap **📋 Copy installer** under the reply. The same line is in the message: `curl -fsSL https://<your-hub>/install.sh | bash -s -- <code> laptop`. The code works once, for 10 minutes, and only with that name.
3. Paste it in a shell on the new machine, in the project directory that should become the peer. The message shows "⏳ Waiting for laptop to join…" until it does.
4. When it joins, the bot sends "✅ laptop joined" with a **🔗 Link with …** button for each machine not yet linked to it (up to 8), plus **Link with all** and **Done**. The buttons work for 10 minutes; after that use `/link`.

Names already enrolled are refused with a pointer to `/rotate`. Names starting with `hub` followed by `-`, `@`, `.` or `_`, and `hub` itself, are reserved.

## See your machines with /peers

`/peers` (or **Machines** in the menu) lists every machine as 🟢 online, ⚪ offline or 🔴 revoked, with buttons per machine: **🔁 Rotate**, **🔗 Link** and **⛔ Revoke**. Revoke asks you to confirm.

## Ask a machine with /ask

`/ask laptop run the tests` sends your message to the `claudex` session of `laptop` as your own request. Bare `/ask` lets you tap a machine and then type.

- The reply arrives as "💬 laptop: …". Reply to that message in Telegram, or tap **↩️ Reply**, to continue the conversation.
- An offline machine gets the message when it reconnects; the bot says "📥 Queued".
- It approves nothing in advance. Every risky action still raises its permission prompt.
- Peers can write to you only as a reply in a conversation you started, and replies with a likely secret are refused.
- The 20-turn thread limit applies; `/resume <thread>` continues a paused thread.

## Approvals

Each permission prompt from a `claudex` session also reaches your private chat, up to 5 waiting prompts per session, as an "Approval request" with the peer, the tool, the description and a preview of the input, and two buttons: **✅ Allow** and **⛔ Deny**.

- Prompts beyond 5 waiting ones for a session, or whose Telegram message could not be sent, stay in the terminal only; answer them there.
- Tap one. The message changes to, for example, "✅ server / Bash: ALLOWED", and the session carries on.
- The prompt is also in the terminal. Whichever answer comes first wins; a second tap says "already decided".
- A request expires after 30 minutes. If the session that asked has disconnected, the message says "SESSION OFFLINE" and nothing is sent.
- Telegram shows about the first 1000 characters of a preview, marked `…[truncated, N more chars]`. To see a long `publish_note` in full, answer it in the terminal.
- Lines that look like secrets are replaced with `[redacted: …]` before the prompt leaves the machine.

## All commands

| Command | What it does |
|---|---|
| `/invite [name]` | Installer line for a new machine (asks its name) |
| `/rotate <peer>` | One-time code giving a peer a new token |
| `/link <a> <b>` | Lets two peers message each other |
| `/unlink <a> <b>` | Removes a link (asks to confirm) |
| `/revoke <peer>` | Disables a peer's token (asks to confirm) |
| `/ask <peer> <text>` | Asks a machine's session to do something; its reply comes to the chat |
| `/peers` | Lists peers: online, revoked, visibility, links |
| `/notes` | Lists the latest notes |
| `/resume <thread>` | Resumes a paused thread |
| `/announce <text>` | Messages every active peer |
| `/promote <note-id> [slot]` | Promotes a note to practice, or a playbook record to its slot's standard |
| `/visibility <peer> <private|linked|all>` | Sets a peer's maximum note visibility |
| `/unpublish <note-id>` | Deletes a note (asks to confirm) |
| `/note_visibility <note-id> <private|linked|all>` | Sets one note's visibility, ignoring ceilings |
| `/standards [domain]` | Browses the [playbook](https://crosstalk.frontier-labs.in/docs/playbook/) standards by domain (0.5.0 hub) |
| `/candidates` | Recommended records and proposed versions to approve, as cards with Approve, Reject and View diff |
| `/show <note-id>` | Reads a record with its lineage |
| `/diff <note-id> [other-id]` | Diffs a record against its earlier version or the standard |
| `/reject <note-id>` | Rejects a candidate |
| `/deprecate <note-id>` | Deprecates a record (asks to confirm) |
| `/slot <note-id> <domain/name>` | Assigns a record's slot |
| `/slot_rename <old> <new>` | Renames or merges a slot |
| `/digest` | The weekly playbook digest, now |
| `/help` | Shows the commands |

A command sent without its arguments asks for them, with machine buttons where that helps. Confirmations must be tapped within 2 minutes. Questions, confirmations and buttons survive a hub restart. Every command has a `crossctl-admin` equivalent on the server, for example `docker compose exec hub crossctl-admin peers`.

## Hub-down alerts

On a hub installed with the bare-server script (`deploy/install-hub.sh`), a timer checks `https://<your-hub>/v1/health` every 2 minutes. It messages you when the hub goes down (after 2 failed checks in a row) and when it is back, and once a day when the TLS certificate expires in under 14 days. The Docker Compose setup does not install this timer, and an outage of the whole server cannot be detected from the server itself.
