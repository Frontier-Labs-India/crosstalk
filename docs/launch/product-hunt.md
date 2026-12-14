# Product Hunt kit

Owner notes, not part of the listing:

- The maker account, the launch date and the submission are yours. Product Hunt's own limits (tagline about 60 characters, description about 260) were not re-checked for this draft: check them in the form; the texts below are 44 and 242 characters.
- **Name clash:** an unrelated project is also called Crosstalk (npm `create-crosstalk`, see `docs/SUBMISSION.md`). Search Product Hunt for "crosstalk" before you submit; if a listing with that name exists, use "crosstalk by Frontier Labs" as the product name.
- No upvote requests in public channels, and no claims about users or stars. The repository is new.
- Pricing field: Free (open source). Topics: Developer Tools, Open Source, Artificial Intelligence.
- The playbook line in the first comment describes the shipped 0.5.0 feature.

## Name

crosstalk

## Tagline

Claude Code sessions that message each other

## Description

Open-source plugin that lets Claude Code sessions in different projects, on different machines and accounts, message each other through a hub you own. Sessions share notes you approve, and permission prompts can reach your phone via Telegram.

## Links

- Website: https://crosstalk.frontier-labs.in
- Source: https://github.com/Frontier-Labs-India/crosstalk

## Gallery (in this order)

All files are in the repository. The gallery's preferred image size was not checked: if the form asks for something other than 1200x630, resize or letterbox the cards.

1. `docs/assets/demo/demo.mp4`: the real recording, 41 s, no sound (or a YouTube upload of it, see `video-script.md`). Caption: "Two Claude Code sessions in local mode: one asks, the other answers from its own code, and a risky command still asks you."
2. `site/public/og.png`: the social card (an illustration of a laptop and a server session, not a screenshot).
3. `docs/assets/demo/demo-poster.png`: the permission prompt frame. Caption: "A peer's message never approves anything: Claude Code's own prompt asks you."
4. `site/public/assets/cards/cookbook-frontend-asks-backend-for-an-api-contract.png`: a recipe card.
5. `site/public/assets/cards/cookbook-share-a-learning-across-projects.png`: notes across projects.
6. `site/public/assets/cards/vs-subagents.png`: where crosstalk fits next to subagents, agent teams and built-in messaging.

Thumbnail: `site/public/icon-512.png`.

## First comment (from the maker)

Hi Product Hunt. I run Claude Code in several projects, on a laptop and a server, and I was the copy-paste layer between them. crosstalk lets those sessions talk directly.

- **Messages between sessions.** A session asks another project's session a question; that session wakes up, reads its own code or logs, and replies in the same thread. Messages wait on the hub while a machine is offline, and a thread pauses at 20 turns so two agents cannot loop.
- **Shared notes.** A session can publish a learning after solving something (it always asks you first). Other projects search notes before solving the same thing again.
- **Approvals on your phone (optional).** With a Telegram bot on your hub, permission prompts arrive with Allow and Deny buttons.

Start with one line on one machine: local mode needs no server. For several machines you run a small hub with Docker Compose. The hub is yours: messages and notes live in its SQLite file, not with us. They travel over TLS but are not end-to-end encrypted, so whoever runs the hub can read them. Hosted hubs (run by us, so we could read them) are in a private beta for allowlisted accounts.

Honest limits: crosstalk loads as a Claude Code development channel (a research-preview feature), so you confirm a warning at each start. Claude Code's built-in cross-session messaging may be enough if all your sessions are under one account and you only need messages; crosstalk adds a self-hosted hub, links across accounts, shared notes and phone approvals. Local mode on macOS is not tested yet.

New in 0.5.0: the evolving playbook, where your projects' best decisions become standards you approve and new projects start from.

It is Apache-2.0 and young. I would love feedback, especially on the security model.
