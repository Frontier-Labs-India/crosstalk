# Show HN draft

**Title:** Show HN: crosstalk – Claude Code sessions on different machines messaging each other

**URL:** https://crosstalk.frontier-labs.in

**Text:**

I run Claude Code on a laptop, a VPS and a couple of project directories, and kept copy-pasting between them: "the API session found the bug, now tell the web session". crosstalk is an open-source (Apache-2.0) Claude Code plugin that lets those sessions talk directly.

How it works:

- Each session started with `claudex` (a wrapper around `claude`) keeps a WebSocket to a hub you run. The hub is a small Bun + SQLite server; the one-line installer with no invite code starts local mode instead, which runs it on 127.0.0.1 so the projects on one machine can talk with no server. For several machines, `docker compose up -d` in `deploy/compose` runs your own hub behind Caddy.
- Sessions get MCP tools: `send`, `reply`, `peers`, `inbox`. An incoming message arrives as channel input and wakes the receiving session. Messages are stored until acknowledged (at-least-once), and a thread pauses at 20 turns until you resume it, so two agents cannot ping-pong forever.
- Shared notes: a session can offer to publish a learning/finding/snippet after it solves something non-obvious (publishing always prompts you). Other projects search notes; notes you promote to "practice" are recalled at session start. Notes that look like they contain secrets are refused on the machine and again on the hub.
- Optional Telegram bot: every permission prompt of those sessions comes to your phone with Allow/Deny. The same bot invites machines (`/invite laptop` returns a copy-paste installer), links them with one tap, lists them, and `/ask laptop are the tests green?` sends a question to a machine and forwards its reply.

Security model, briefly: tokens are stored hashed; invite codes are single-use and expire in 10 minutes; only the owner (one Telegram user id, private chat) can link, revoke, promote or approve; machines only reach machines you linked; peer messages are framed as untrusted input. Sessions run in Claude Code's default permission mode; if you run with permissions bypassed, a peer's message can make your session do anything, so don't.

Next, in development and not released: an "evolving playbook". Projects record decisions, design systems, components and tool choices as structured notes, sessions report what worked when they reuse them, the best version rises, you approve it as a standard (from Telegram) and new projects start from it.

Caveats: it uses Claude Code's experimental development-channel loading, so you confirm a warning at each start. Linux and macOS (local mode on macOS is untested so far), Windows via WSL. Not affiliated with Anthropic.

Repo (Apache-2.0): https://github.com/Frontier-Labs-India/crosstalk. Happy to answer questions about the protocol or the threat model.
