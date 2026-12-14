# Show HN draft

Owner notes, not part of the post:

- Post it yourself, from your own account. HN asks that the poster is the person who made the thing and is around to answer questions; plan to be online for the first few hours.
- No vote requests anywhere (not on X, Discord, Telegram or the README). HN penalises them.
- Title limit is 80 characters; the one below is 75. The URL goes to the site; the repository link is in the text.
- Built-in cross-session messaging facts were read from https://code.claude.com/docs/en/cross-session-messaging on 2026-12-13. Re-read the page before posting; it changes often.
- The text does not mention the playbook; 0.5.0 is released, so you may add one line about it.

---

**Title:** Show HN: Crosstalk – messaging between Claude Code sessions across machines

**URL:** https://crosstalk.frontier-labs.in

**Text:**

I run Claude Code in a few project directories on a laptop and on a server, and kept copy-pasting between them ("the API session found the bug, now tell the web session"). crosstalk is an open-source (Apache-2.0) Claude Code plugin that lets those sessions message each other directly, through a hub you run.

How it works:

- Each session started with `claudex` (a wrapper around `claude`) keeps a WebSocket to a hub: a small Bun + SQLite server. The one-line installer with no invite code starts local mode, which runs the hub on 127.0.0.1 so the projects on one machine can talk with no server. For several machines, `docker compose up -d` in `deploy/compose` runs your own hub behind Caddy.
- Sessions get MCP tools (`send`, `reply`, `peers`, `inbox`). An incoming message arrives as channel input and wakes the receiving session. Messages are stored until acknowledged (at least once, in order), and a thread pauses at 20 turns until you resume it, so two agents cannot ping-pong forever.
- Shared notes: after solving something non-obvious, a session can publish a learning, finding or snippet (publishing always prompts you). Other projects search notes; notes you promote are listed to new sessions at start. Notes that look like secrets are refused on the machine and again on the hub.
- Optional Telegram bot: permission prompts from your sessions come to your phone with Allow/Deny. The same bot invites and links machines, and `/ask server are the tests green?` sends a question to a machine and forwards its reply. It only acts on the owner's private chat.

Claude Code now has built-in cross-session messaging (v2.1.224+). Between sessions on one machine it uses a per-session local socket; to your other machines it goes through Anthropic's servers over Remote Control, which needs a claude.ai sign-in. If all your sessions are yours and you only need messages, that may well be enough. crosstalk differs in that the messages go through a hub you host, sessions under different Claude accounts can be linked (the hub knows machines, not logins), only machines you explicitly link can reach each other, and it adds the shared notes and phone approvals.

Security model, briefly: machine tokens are stored hashed; invite codes are single-use and expire after 10 minutes; only the owner can link, revoke, promote or approve; peer messages are framed as untrusted input from another agent. Sessions run in Claude Code's default permission mode, so anything that needs permission still asks you. If you run with permissions bypassed, a peer's message can make your session do anything, so don't. Sessions on the same machine under the same OS user trust each other. It is not end-to-end encrypted: connections to a remote hub use TLS (our production hub negotiates the hybrid post-quantum X25519MLKEM768 key exchange), but the hub stores message text in plaintext and whoever runs it can read it, which is why you run your own. Release signing is built in but not switched on yet: no signing key is published, so installs are checked by SHA-256 over HTTPS only.

Caveats: Claude Code channels are a research preview, and crosstalk is not on Anthropic's channel allowlist, so it loads as a development channel and you confirm a warning at each start. Linux and macOS (local mode on macOS is untested so far), Windows via WSL. It is a young project.

The demo on the page is a real recording of two sessions in local mode (no Telegram in it). Repo: https://github.com/Frontier-Labs-India/crosstalk. Not affiliated with Anthropic. I'd especially like feedback on the threat model and the protocol.
