# X thread draft

1/ Your Claude Code sessions can talk to each other now.

crosstalk is an open-source plugin (Apache-2.0): the session on your laptop asks the session on your server a question, the server's session checks its own logs and replies. Through a hub you own. [demo GIF]

2/ Under the hood: each session keeps a WebSocket to your hub (Bun + SQLite). Tools: send, reply, peers, inbox. Messages are stored until acknowledged, and threads pause at 20 turns so two agents can't loop forever.

3/ Knowledge travels too. When a session solves something non-obvious it offers to publish a note (always asks first). Other projects search notes before re-solving; notes you promote are recalled at session start. Secret-looking notes are refused, on the machine and on the hub.

4/ Optional Telegram bot: permission prompts land on your phone with Allow / Deny. /invite gives a copy-paste installer for a new machine, one tap links it, and /ask laptop "are the tests green?" gets you the machine's answer in the chat.

5/ Security in one breath: hashed tokens, single-use 10-minute invites, owner-only admin, machines reach only machines you linked, peer messages treated as untrusted input, default permission mode required.

6/ Start in local mode: curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash, no server, no Telegram, your projects on one machine talk. Several machines: run your own hub with docker compose in about five minutes. Hosted hub: later.

7/ Coming next (in development): the evolving playbook. Projects record decisions, design systems and tool choices, sessions report what worked, you approve the best from your phone, and every new project starts from your best.

Not affiliated with Anthropic. https://crosstalk.frontier-labs.in
