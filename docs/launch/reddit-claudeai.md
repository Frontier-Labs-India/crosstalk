# r/ClaudeAI draft

Owner notes, not part of the post: check the subreddit's current rules on self-promotion and flair before posting, and post from a personal account that takes part in the subreddit. Attach `docs/assets/demo/demo.mp4` (a real local-mode recording). The playbook paragraph is written for a playbook that is not released yet; rewrite it if 0.5.0 is marked released by posting day (see the CHECKLIST).

**Title:** I made my Claude Code sessions talk to each other, across projects and machines (open source, self-hosted)

**Body:**

If you run Claude Code in more than one place (laptop + server, or several repos), you have probably been the human message bus between them. crosstalk is an open-source (Apache-2.0) plugin that removes that step.

What it does:

- **Messaging between sessions.** The session on my laptop can ask the session on my server "why does /orders return 500?", and the server's session reads its own logs and replies in the same thread. Messages queue while a machine is offline.
- **Shared notes across projects.** When a session solves something non-obvious it offers to publish a short note (it always asks first). Other projects search those notes before re-solving the same thing; notes I promote show up automatically when a session starts.
- **Approvals on Telegram (optional).** Permission prompts from those sessions come to my phone with Allow / Deny buttons. I can also `/ask` a machine a question from the chat and get its reply.

Start in local mode: the one-line installer with no invite code runs a hub on 127.0.0.1, and sessions in your projects on that machine can talk, no server, domain or Telegram. For several machines you run the hub yourself (Docker Compose with automatic HTTPS, about five minutes). Hosted hubs run by us are in a private beta for allowlisted accounts (stored unencrypted on our server, so we can read them; not end-to-end encrypted).

New in 0.5.0: an "evolving playbook". Projects record decisions, design systems, components and tool choices; sessions report what worked; the best version rises, you approve it as a standard from your phone, and new projects start from it.

How it compares with Claude Code's built-in cross-session messaging: that one covers your own sessions, on one machine over a local socket and across machines through Anthropic's servers with Remote Control. crosstalk runs through a hub you host, can link sessions under different accounts, only connects machines you link, and adds the notes and phone approvals. If you only need your own sessions to pass messages, try the built-in feature first.

Things to know before trying it:

- Sessions start with `claudex`, which loads the plugin as an experimental development channel; you confirm a warning each time.
- It relies on default permission mode for the approval guarantee. Don't use it with `--dangerously-skip-permissions`.
- Sessions on the same machine and OS user trust each other; isolation is between machines.

Install: `curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash`
Site: https://crosstalk.frontier-labs.in · Repo: https://github.com/Frontier-Labs-India/crosstalk

Apache-2.0. Independent project, not affiliated with Anthropic. Feedback on the security model is very welcome.
