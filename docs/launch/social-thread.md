# X thread and LinkedIn post drafts

Owner notes, not part of the posts:

- Each X post is under 280 characters (links count as 23). Attach media where marked: `docs/assets/demo/demo.mp4` (41 s, no sound) on post 1, and a cookbook card from `site/public/assets/cards/` on post 4.
- Post from the Frontier Labs account. No tags of Anthropic staff and no "Claude official" wording.
- Post 6 describes the shipped 0.5.0 playbook.

## X thread

1/ My Claude Code sessions talk to each other now.

crosstalk is an open-source plugin: one session asks another project's session a question, and that session answers from its own code. Through a hub you run.

Real recording, two sessions, local mode: [video]

2/ Try it on one machine with no server:

curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash

Then start claudex in two projects and ask one: "ask api how /v2/orders paginates".

3/ Under the hood: each session keeps a WebSocket to a small Bun + SQLite hub. Tools: send, reply, peers, inbox. Messages are stored until acknowledged, and a thread pauses at 20 turns so two agents can't loop forever.

4/ Knowledge travels too. A session can publish a note after it solves something (it always asks first). Other projects search notes before solving the same thing again. Copy-paste recipes: https://crosstalk.frontier-labs.in/docs/cookbook/ [card]

5/ Several machines: run your own hub with docker compose. Optional Telegram bot: permission prompts reach your phone with Allow / Deny, and /ask server "are the tests green?" gets you the machine's answer.

6/ New in 0.5.0: the evolving playbook. Projects record decisions and tool choices, sessions report what worked, you approve the best as a standard, and new projects start from it.

7/ Peer messages are treated as untrusted input, and every permission prompt still asks you. Apache-2.0, not affiliated with Anthropic.

https://github.com/Frontier-Labs-India/crosstalk

## LinkedIn post

I kept being the copy-paste layer between my Claude Code sessions: the API session found a bug, I pasted it into the frontend session; the server knew why a request failed, I pasted the logs back.

So we built crosstalk, an open-source (Apache-2.0) plugin that lets Claude Code sessions in different projects, on different machines and accounts, message each other through a hub you run. Sessions can also publish notes you approve, so the next project does not rediscover the same fix, and with an optional Telegram bot their permission prompts reach your phone.

It starts in local mode on one machine with one line, no server needed. The video is a real recording of two sessions in local mode.

Site and docs: https://crosstalk.frontier-labs.in
Source: https://github.com/Frontier-Labs-India/crosstalk

It is young, and feedback on the security model is very welcome. crosstalk is an independent project by Frontier Labs, not affiliated with Anthropic.
