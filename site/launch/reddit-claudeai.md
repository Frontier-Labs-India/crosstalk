# r/ClaudeAI draft

**Title:** I made my Claude Code sessions talk to each other, across projects and machines (open source, self-hosted)

**Body:**

If you run Claude Code in more than one place (laptop + server, or several repos), you have probably been the human message bus between them. crosstalk is an open-source (Apache-2.0) plugin that removes that step.

What it does:

- **Messaging between sessions.** The session on my laptop can ask the session on my server "why does /orders return 500?", and the server's session reads its own logs and replies in the same thread. Messages queue while a machine is offline.
- **Shared notes across projects.** When a session solves something non-obvious it offers to publish a short note (it always asks first). Other projects search those notes before re-solving the same thing; notes I promote show up automatically when a session starts.
- **Approvals on Telegram (optional).** Permission prompts from those sessions come to my phone with Allow / Deny buttons. I can also `/ask` a machine a question from the chat and get its reply.

Start in local mode: the one-line installer with no invite code runs a hub on 127.0.0.1, and sessions in your projects on that machine can talk, no server, domain or Telegram. For several machines you run the hub yourself (Docker Compose with automatic HTTPS, about five minutes). A hosted hub may come later.

What I'm building next (not released yet): an "evolving playbook". Projects record decisions, design systems, components and tool choices; sessions report what worked; the best version rises, you approve it as a standard from your phone, and new projects start from it.

Things to know before trying it:

- Sessions start with `claudex`, which loads the plugin as an experimental development channel; you confirm a warning each time.
- It relies on default permission mode for the approval guarantee. Don't use it with `--dangerously-skip-permissions`.
- Sessions on the same machine and OS user trust each other; isolation is between machines.

Install: `curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash`
Site: https://crosstalk.frontier-labs.in · Repo: https://github.com/Frontier-Labs-India/crosstalk

Apache-2.0. Independent project, not affiliated with Anthropic. Feedback on the security model is very welcome.
