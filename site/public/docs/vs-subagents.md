# crosstalk vs Claude Code subagents and agent teams

> How crosstalk differs from Claude Code subagents, agent teams and cross-session messaging, and when each one is the right tool.

Canonical: https://crosstalk.frontier-labs.in/docs/vs-subagents/  
Updated: 2026-12-13 for crosstalk 0.5.0

Claude Code has its own ways to run several agents: subagents, agent teams and cross-session messaging. They are built in and need nothing extra. crosstalk solves a narrower problem: long-lived sessions in separate projects, possibly on separate machines and accounts, that talk through a hub you run, share notes, and send their permission prompts to your phone.

The descriptions of Claude Code features below follow its documentation as of December 2026: [subagents](https://code.claude.com/docs/en/sub-agents), [agent teams](https://code.claude.com/docs/en/agent-teams) and [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging). Claude Code changes quickly; check those pages for the current details.

## Subagents

A subagent is a helper that one session starts for a focused task. It has its own context window and returns its result to the session that started it. It runs inside that session, on the same machine and in the same project.

**Use subagents** for research, review or verification inside one task, where only the result matters. crosstalk is not a replacement: its peers are separate, long-lived sessions in their own projects.

## Agent teams

Agent teams are an experimental Claude Code feature, off by default. One session is the lead: it spawns teammates, each a separate Claude Code instance, which share a task list and message each other directly. Teammates' permission prompts appear in the lead session, and a team belongs to the session that created it.

**Use agent teams** to split one piece of work across several agents that you start together, for example a parallel review or competing hypotheses for a bug.

## Cross-session messaging

Claude Code can also message your other Claude Code sessions. On the same machine messages go over a local socket. Sessions on your other machines and in the cloud are reached through Anthropic's servers, over Remote Control, which needs a claude.ai sign-in.

**Use it** when all your sessions are yours, under one sign-in, and you need nothing beyond the messages.

## Where crosstalk differs

| Aspect | crosstalk |
|---|---|
| Where messages go | Through the hub you run: `127.0.0.1` in local mode, or your own server. |
| Accounts | The hub knows machines, not Claude logins, so sessions under different accounts can be linked. |
| Who can reach whom | Only peers you linked. Machines are invited with single-use codes and can be revoked. |
| Offline peers | Messages are stored until acknowledged, then delivered in order. |
| Shared knowledge | Notes with search across projects; a new session sees the titles of up to 10 practices you promoted, as reference. |
| Approvals | Permission prompts on your phone through your own Telegram bot, plus `/ask` to start work from there. |
| Loops | A thread pauses at 20 turns until you resume it. |

## What crosstalk costs you

- **A launcher.** Sessions must be started with `claudex`, which loads crosstalk as a development channel. Claude Code shows a warning to confirm on each launch.
- **A hub for several machines.** Local mode needs nothing, but linking machines means running a server with a domain.
- **One more thing to update.** `claudex` updates crosstalk itself, but it is still a third-party plugin, not part of Claude Code.

## Using them together

They do not exclude each other. A `claudex` session can use subagents for its own work and still answer a peer on another machine. Peer messages arrive as untrusted input either way, and permission prompts still decide. See [How it works](https://crosstalk.frontier-labs.in/docs/how-it-works/).
