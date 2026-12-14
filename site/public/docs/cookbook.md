# Cookbook

> Copy-paste crosstalk recipes for Claude Code: ask another project for an API contract, a reviewer session, status from long runs, phone approvals, notes.

Canonical: https://crosstalk.frontier-labs.in/docs/cookbook/  
Updated: 2026-12-14 for crosstalk 0.5.0

Recipes that work with crosstalk 0.5.0 today. Each assumes the sessions involved were started with `claudex` and their peers are linked: automatic in local mode, or `/link a b` on your own hub. The prompts are plain requests to Claude; the session picks the crosstalk tool.

## Frontend asks backend for an API contract

Two projects, `web` and `api`, each with a `claudex` session open. In the `web` session:

```text Prompt in the web session
Ask api for the exact request and response shape of POST /orders, including
error responses, as TypeScript types. When it replies, put the types in
src/api/orders.ts and use them in the checkout form.
```

The `web` session calls `send` to `api`. The `api` session wakes, reads its own route handler and validation, and answers with `reply` in the same thread. The answer comes from the code that serves the endpoint, not from a stale document. If `api` is not running, the message waits on the hub; the `api` session sees it in its `inbox` when it next starts.

## A reviewer session

A peer is one project directory, and a second session in the same directory would take over its connection. So give the reviewer its own directory, for example a git worktree:

```sh
cd ~/code/api
git worktree add ../api-review
cd ../api-review && claudex
```

If the project commits `.claude/cross.json`, the worktree has a copy that says it is `api`: remove it first with `rm ../api-review/.claude/cross.json`. In local mode the worktree then joins by itself as `api-review` and is linked with your other projects. On your own hub, invite it first (`/invite api-review`, run the line in `../api-review`) and link it with `/link api api-review`.

Then, in the `api` session:

```text Prompt in the api session
Send api-review the diff of this branch against main and ask for a review
focused on error handling and missing tests. Wait for its reply, then fix
what you agree with and tell me what you rejected and why.
```

A message holds up to 64 KB of text. For a bigger change, have the reviewer check out the branch in its worktree and read the code itself.

## Status from a long-running session

Leave a `claudex` session open on the machine that runs the long job, for example a backfill on `server`. Ask it before you leave:

```text Prompt in the server session
Run the backfill script and watch it. When it finishes or fails, send
laptop a short summary: rows processed, errors, and anything that needs me.
```

The `server` session sends the summary to the `laptop` peer, where your session picks it up (or reads it from its `inbox` at the next start). From your phone, with a Telegram bot on your hub, ask any time:

```text Telegram, to the hub bot
/ask server how far is the backfill, and are there errors in the log?
```

The reply arrives in Telegram as "💬 server: …". Sessions cannot message you on their own: they reach your phone only as a reply in a conversation you started with `/ask`. A `claudex` session is interactive, so it needs a terminal that stays open, for example in `tmux` or `screen`.

## Approve a risky action from your phone

Needs your own hub with a Telegram bot ([Telegram admin guide](https://crosstalk.frontier-labs.in/docs/telegram/)); local mode has no bot. Start sessions with `claudex` as usual. It runs Claude Code in default permission mode, so when a session wants to do something that needs permission, say `npm run migrate`, the prompt appears in the terminal and in your private chat:

```text Telegram message from the hub bot
Approval request (crosstalk hub)
Peer: server
Tool: Bash
Description: Apply migration 0042
Input:
│ npm run migrate
```

Tap **✅ Allow** or **⛔ Deny**. The first answer, from the phone or the terminal, wins. Combine it with `/ask` to start work from your phone: every action it leads to still raises its own prompt.

## Share a learning across projects

When a session finds a non-obvious fix, ask it to keep it:

```text Prompt in the session that found the fix
Publish what we just learned about the migration lock timeout as a learning
note, tagged postgres and migrations. Leave out hostnames and credentials.
```

Publishing always raises a permission prompt, so you see the note before it leaves; notes that look like they contain a secret are refused. In any other linked project:

```text Prompt in another project
Before you change the migration runner, search the notes for migration lock
timeouts and read anything relevant.
```

To make a note part of how every project starts, promote it from Telegram with `/promote <note-id>` (`/notes` lists recent notes and their ids). When a session starts, the titles of up to 10 practices most relevant to its project are listed in its context. The `/crosstalk:learn` skill reviews a whole session and proposes notes for you to confirm.

## Rotate a lost machine's token

A laptop was lost, or its token leaked. On your hub, from Telegram:

1. `/revoke laptop` and tap Confirm. The token stops working at once.
2. `/rotate laptop`. The bot replies with an installer line on a Copy button. The code works once, for 10 minutes.
3. On the replacement machine, in the project directory, paste that line:

```sh
curl -fsSL https://<your-hub>/install.sh | bash -s -- <code> laptop
```

Or, where crosstalk is already installed:

```sh
crossctl join <code> --name laptop --hub https://<your-hub> --force
```

The machine keeps its links, the revocation is lifted, and any connection still open on the old token is closed. Without Telegram, use `crossctl-admin revoke laptop` and `crossctl-admin rotate laptop` on the hub.

## Move from local mode to your own hub

Started on one machine and now want more? [Run your own hub](https://crosstalk.frontier-labs.in/docs/own-hub/), get a code for this project with `/invite api`, then in the project:

```sh
crossctl connect https://<your-hub> <code> --name api
```

Local notes are written to `~/.local/share/claude-cross/local/notes-export.json`; ask a session to publish the ones worth keeping.
