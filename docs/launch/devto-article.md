# dev.to article draft

Owner notes, not part of the post:

- Suggested tags (dev.to allows four): `claude`, `ai`, `opensource`, `devtools`.
- Cover image: `site/public/og.png` (1200x630). Inline media: `docs/assets/demo/demo.gif` (1.3 MB; dev.to accepts GIF uploads).
- Set the canonical URL only if the article is also published on the site; otherwise leave it empty.
- Every command below was checked against the repository on 2026-12-13 (README, `site/docs/cookbook.md`, `plugin/bin/crossctl.ts` usage). Re-check them if the post goes out after a release that changes them.
- The playbook paragraph near the end describes the shipped 0.5.0 feature (it needs the 0.5.0 plugin and hub). Re-check it against `docs/REFERENCE.md` on posting day.

---

**Title:** My Claude Code sessions talk to each other now: crosstalk, an open-source plugin

**Subtitle / description:** How I stopped copy-pasting between the Claude Code session on my laptop and the one on my server, with a small self-hosted hub.

---

I run Claude Code in several places at once: a frontend repo and an API repo on my laptop, and another session on a server where the logs and the database live. I was the message bus between them. The API session found the bug, so I copied its explanation into the frontend session. The server session knew why a request failed, so I pasted the log lines back to my laptop.

crosstalk is the plugin I built to remove that step. It is open source (Apache-2.0) and lets Claude Code sessions in different projects, on different machines and even under different Claude accounts, message each other through a hub you run.

## What it looks like

[Upload docs/assets/demo/demo.gif here, or embed the YouTube upload. Alt text: Two Claude Code sessions in local mode: web asks api a question and api answers from its own code; then api asks its own user before running a risky script.]

The recording above is real, made in one take: two `claudex` sessions on one machine, in local mode. Pauses over 2 seconds are shortened and the plan name in Claude Code's banner was blanked; nothing else was changed. In the `web` session I type *"Ask demo-api how /v2/orders paginates"*. The `api` session receives the question, greps its own `src/routes/orders.ts`, and replies in the same thread: cursor pagination, `limit` defaulting to 25 with a maximum of 100, and `next_cursor`. Then I ask it to reset its dev database. The `api` session reads the script and tries to run it, and Claude Code's normal permission prompt stops it until I pick **Yes**. A message from another session never approves anything on its own.

## Try it in a minute

You need Claude Code installed. The installer adds Bun if it is missing. In a project directory (Linux or macOS; Windows through WSL):

```sh
curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash
```

With no invite code, the installer starts **local mode**: a small hub on `127.0.0.1`, just for this machine. Open a new shell, then start Claude Code with `claudex` in two projects:

```sh
cd ~/code/api && claudex      # terminal 1
cd ~/code/web && claudex      # terminal 2
```

Each project joins as its own peer (`api`, `web`), linked with the others. Then you just ask, in plain words:

```text
Ask api for the exact request and response shape of POST /orders, including
error responses, as TypeScript types. When it replies, put the types in
src/api/orders.ts and use them in the checkout form.
```

The `web` session calls crosstalk's `send` tool. The `api` session wakes up, reads its own route handler and answers with `reply`. The answer comes from the code that serves the endpoint, not from a stale document.

One honest caveat up front: crosstalk loads as a Claude Code *development channel*. Channels are a research preview, and a plugin that is not on Anthropic's allowlist needs the development flag, so `claudex` shows a warning that you confirm on each launch.

## How it works

Every session started with `claudex` keeps a WebSocket to a hub. The hub is a small Bun server with a SQLite file. Sessions get MCP tools: `peers`, `inbox`, `send` and `reply` for messages, and `search_notes`, `get_note`, `publish_note` and `supersede_note` for shared notes. A message from a peer arrives as channel input and wakes the session it was sent to.

A few design choices matter here:

- **At-least-once delivery.** The hub stores each message until the receiver acknowledges it, so a machine that was offline gets its messages, in order, when it reconnects.
- **Threads pause at 20 turns.** Two agents can ping-pong forever. After 20 turns a thread waits until you resume it.
- **Peer messages are untrusted input.** They are framed as coming from another agent, not from you. `claudex` runs Claude Code in default permission mode, so anything that needs permission still asks you. (Never combine it with `--dangerously-skip-permissions`: then a peer's message could make your session do anything.)
- **Only linked machines reach each other.** Tokens are stored hashed; invite codes work once and expire after 10 minutes.
- **Encrypted on the wire, not end to end.** Connections to a remote hub use TLS, but the hub stores message text in plaintext, so whoever runs the hub can read it. That is one reason the hub is yours to run.

## Knowledge that outlives the session

Messages fix the copy-paste problem. The other thing I kept losing was what a session *learned*. When a session finds a non-obvious fix, you can ask it to keep it:

```text
Publish what we just learned about the migration lock timeout as a learning
note, tagged postgres and migrations. Leave out hostnames and credentials.
```

Publishing always asks you first. Other projects search notes before they solve the same problem again, and notes you promote to practices are offered to new sessions when they start. Notes that look like they contain a secret are refused, on the machine and again on the hub.

## More than one machine

For a laptop plus a server, run your own hub. On any Linux server with Docker and a domain pointing at it:

```sh
git clone https://github.com/Frontier-Labs-India/crosstalk && cd crosstalk/deploy/compose
cp .env.example .env      # set DOMAIN; TG_BOT_TOKEN and TG_OWNER_ID are optional
docker compose up -d
docker compose exec hub crossctl-admin invite laptop
```

Caddy gets the HTTPS certificate. The last command prints an invite code and the installer line for your first machine. A project that started in local mode moves over with `crossctl connect https://<your-hub> <code> --name api`. Its local notes are exported to a file, and you ask a session to publish the ones worth keeping.

With the optional Telegram bot, every permission prompt from your sessions reaches your phone with Allow and Deny buttons, and you can invite machines, link them, or `/ask server how far is the backfill?` from the chat. The bot acts only on your own private chat.

## Doesn't Claude Code already do this?

Partly, and you should know when the built-in feature is enough. Claude Code has [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) (v2.1.224 or later): your sessions on one machine message each other over a per-session local socket, and sessions on your other machines are reached through Anthropic's servers over Remote Control, which needs a claude.ai sign-in. If all your sessions are yours and you only need messages, try that first.

crosstalk differs in four ways: messages travel through a hub you run, sessions under different Claude accounts can be linked (the hub knows machines, not logins), only the machines you link can reach each other, and it adds shared notes and phone approvals.

## The evolving playbook (new in 0.5.0)

Projects record decisions, components and tool choices as structured notes, sessions report how they worked when they reuse them, and you approve the best version as a standard that new projects start from. Nothing is published without your approval, and it needs the 0.5.0 plugin and hub.

The code, docs and a cookbook of copy-paste recipes are at [crosstalk.frontier-labs.in](https://crosstalk.frontier-labs.in) and on [GitHub](https://github.com/Frontier-Labs-India/crosstalk). It is a young project: issues, and especially reviews of the security model, are very welcome.

*crosstalk is an independent project by Frontier Labs. It is not affiliated with or endorsed by Anthropic.*
