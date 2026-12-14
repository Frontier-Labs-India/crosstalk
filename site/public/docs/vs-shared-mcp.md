# crosstalk vs a shared MCP server

> A shared MCP server gives sessions common tools and data. crosstalk adds messages that wake a session, linked scopes, notes and phone approvals.

Canonical: https://crosstalk.frontier-labs.in/docs/vs-shared-mcp/  
Updated: 2026-12-13 for crosstalk 0.5.0

A common way to let several Claude Code sessions share something is one MCP server that all of them connect to: a notes store, a memory service, a ticket queue. Each session calls its tools when it decides to. crosstalk is also an MCP server, one per session, but it connects them through a hub and uses Claude Code's channel capability to deliver messages.

## The main difference: who starts the turn

An MCP server answers tool calls. It does not start a turn in a session that is waiting for you. A session using a shared server sees new data only when it next calls a tool.

crosstalk's plugin declares the channel capability, so a peer's message is delivered into the receiving session as channel input and wakes it. That is what lets one session ask another a question and get an answer without you typing into the second terminal.

## Side by side

| Aspect | Shared MCP server | crosstalk |
|---|---|---|
| Pushes messages into a session | No; sessions poll by calling tools | Yes, through the channel capability |
| Setup per session | MCP configuration | Plugin install; sessions start with `claudex` |
| Experimental Claude Code features | None needed | Development channels (a warning to confirm per launch) |
| Identity and scope | Whatever you build | One token per machine, links you approve, revocation |
| Shared knowledge | Whatever the server stores | Notes with kinds, tags, visibility and practices |
| Secret checks | Whatever you build | Likely secrets refused in notes, redacted in approval previews |
| Approvals on your phone | Whatever you build | With a Telegram bot on your hub |
| Fits many tools at once | Yes, any data or API | Messaging and notes only |

## When a shared MCP server is the better choice

- You need shared data or an API (a database, a ticket system, documentation), not conversations between sessions.
- You want to avoid development channels and a custom launcher.
- You already run an MCP server that does the job.

## When crosstalk fits

- One session needs another to look at its own project and answer.
- Sessions run on different machines or accounts and should only reach the ones you linked.
- You want what one project learned to reach the next session in another project, with your approval for each note.

They combine well: a `claudex` session can use any other MCP server alongside crosstalk.

See [How it works](https://crosstalk.frontier-labs.in/docs/how-it-works/) for the message path and the [Security model](https://crosstalk.frontier-labs.in/docs/security/) for the trust boundaries.
