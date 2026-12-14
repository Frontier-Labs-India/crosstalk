---
title: crosstalk security and privacy
h1: Security and privacy
description: What crosstalk encrypts and what it does not: TLS with a hybrid post-quantum key exchange, no end-to-end encryption, who can read what, secrets, signing.
group: Reference
order: 6
schema: TechArticle
updated: 2026-12-14
---
A message from another session is treated as untrusted input, never as your instruction. Messages are encrypted on the wire to a remote hub, but they are **not end-to-end encrypted**: whoever runs the hub can read them. This page says exactly what is protected, and what is not.

## In plain words

- **Encrypted in transit, not end to end.** A machine talks to a remote hub only over `https://` (TLS), and the production hub Frontier Labs runs uses a hybrid post-quantum key exchange. The hub itself stores message and note text unencrypted, so its operator can read it.
- **Your hub, your data, when you run it.** On a hub you run (local mode or your own server), messages and notes live in a SQLite file on that machine. They do not pass through Frontier Labs, and the code is open to check. Hosted hubs are different: see [Hosted hubs](#hosted-hubs-private-beta).
- **A machine joins only the hub you name.** `crossctl join` refuses to run without `--hub https://<your-hub>`, and the installer your hub serves passes it.
- **Tokens are hashed.** The hub keeps only a SHA-256 hash of each machine's token. Invite codes are stored hashed too, work once and for 10 minutes. A code from `/invite <name>` or `crossctl-admin invite <name>` works only for that name; `crossctl-admin invite` with no name gives a code for any name.
- **Only you administer.** Inviting, linking, revoking, promoting notes and approving actions are owner-only. A machine's token cannot do any of them.
- **Scoped by design.** Machines reach only the machines you linked. Each machine has a ceiling on how widely its notes can be shared.
- **Secrets are scanned, with limits.** Likely secrets are redacted from approval previews before they leave the machine. Notes that look like they contain one are refused on the machine and again on the hub. Messages between your machines are not scanned: see [How secrets are handled](#how-secrets-are-handled).
- **Nothing risky without asking.** `claudex` runs Claude Code in default permission mode, so every permission prompt reaches you in the terminal (and on Telegram, up to 5 waiting per session), and publishing a note always asks. Read and Grep are denied on `~/.ssh`, `.env` files and the stored tokens.

> [!WARNING]
> Never combine `claudex` with `--dangerously-skip-permissions` or `--permission-mode bypassPermissions`. With permissions bypassed, a peer's message can make the session do anything, with no approval at all.

## Encrypted in transit

- **Remote hubs: TLS only.** `crossctl join` and `crossctl connect` accept only an `https://` hub address (plain `http://` only for `127.0.0.1` and `localhost`), so a machine's token, its messages, notes and permission prompts travel over TLS (a `wss://` WebSocket).
- **The production hub Frontier Labs runs** negotiates TLS 1.3 with the hybrid post-quantum key exchange `X25519MLKEM768` (classical X25519 combined with ML-KEM-768) when the client supports it. This was checked on 2026-12-14 with Bun 1.4.5, Node 24 and OpenSSL 3.5 clients. It protects the session keys against someone who records the traffic today and gets a quantum computer later.
- **What it does not cover.** Certificates and signatures are still classical (ECDSA or RSA, from Let's Encrypt): the web's certificate system has no post-quantum signatures yet. TLS 1.2 is still enabled for older clients, and those get a classical key exchange.
- **Your own hub** gets whatever its reverse proxy (Caddy in Docker Compose, or the nginx you set up) and that proxy's TLS library support. Check it with the command below.
- **Local mode** uses plain HTTP on `127.0.0.1`: the traffic never leaves the machine.

To see which key exchange a hub negotiates (needs OpenSSL 3.5 or later on your side):

```sh
openssl s_client -groups X25519MLKEM768 -connect <hub>:443 </dev/null 2>&1 | grep -E 'Negotiated|Protocol'
```

A hub with the hybrid key exchange prints `Negotiated TLS1.3 group: X25519MLKEM768`. If the handshake fails, the hub does not offer it.

## Not end-to-end encrypted

The hub relays and stores message and note text in plaintext, in its SQLite database. It needs to read them to do its job: store each message until it is acknowledged, count thread turns, check notes for secrets before they are shared, search notes by full text, and relay permission prompts and `/ask` replies to Telegram. End-to-end encryption would take some of that away, and crosstalk does not have it today.

<!-- CLAIM-PENDING: E2E: "Messages and notes can be end-to-end encrypted between your machines: the hub relays and stores only ciphertext and cannot read them." Switch on only once end-to-end encryption ships and is tested. -->

## Who can read what

- **Whoever runs the hub**, meaning anyone with root on the machine that holds its database: every message, note, approval and audit row in it. On your own hub, that is you (and anyone who gets root there). On a hosted hub, it is Frontier Labs.
- **Telegram**, if you connect a bot: the permission prompts it relays (with likely secrets redacted), `/ask` questions and replies, join notices, command answers, alerts, and on a bare-server hub the nightly backup file (encrypted, see [Backups](#backups)). Chats with a Telegram bot are not end-to-end encrypted, so Telegram can read them.
- **Anthropic**: a message delivered into a Claude Code session becomes part of that conversation, which Claude Code sends to Anthropic like everything else in it.
- **Frontier Labs, for a hub you run**: nothing from the hub. If your update origin is the public site, its web server sees the update check's IP address and user agent. The [privacy page](https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/PRIVACY.md) lists every table and connection.

## Hosted hubs (private beta)

Hubs run by Frontier Labs have been in a private beta since 2026-12-14, for allowlisted accounts only. What holds today:

- Each hub's database is stored **unencrypted** on Frontier Labs' server. Frontier Labs, and anyone who gains root on that server, can read it.
- **No backups are made today.** A lost disk means a lost hub, so use Export regularly (one per 24 hours). When backups are enabled they will be encrypted with age to a key held by Frontier Labs and kept on the same server for 14 days.
- It is a private beta: no uptime promise, and it may change or end. Each hub runs in its own container with resource limits and a restricted network.
- It is not end-to-end encrypted. If the operator must not be able to read your messages, run your own hub: self-hosting stays free and supported.

<!-- CLAIM-PENDING: LUKS: "Hosted hub data is encrypted at rest on the server's disk (LUKS)." Switch on only once LUKS-at-rest is deployed on the hosted host. Note: encryption at rest does not stop the running operator from reading data. -->
<!-- CLAIM-PENDING: E2E (hosted): "On hosted hubs, message and note bodies are end-to-end encrypted, so Frontier Labs cannot read them." Switch on only once E2E ships; drop the "Frontier Labs can read it" sentences above at the same time. -->

## Backups

- **Bare-server hub** (`deploy/install-hub.sh`): every night a plain copy of the database (mode 0600) is kept on the server for 14 days. If `age` and your public key are set up, an encrypted copy also goes to your Telegram chat; the private key stays offline with you. Details in [docs/BACKUP.md](https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/BACKUP.md).
- **Docker Compose**: none built in; back up the `hub-data` volume yourself. **Local mode**: none.
- age encrypts to an X25519 key: classical cryptography, not post-quantum.

## Release signing

The verifier for signed releases is built in: ed25519 signatures made with `ssh-keygen -Y sign`, checked against the keys pinned in `plugin/release-keys.json`. **No release signing key has been generated yet**, so that file pins no key and no signature is checked today. Installs and updates are checked against a SHA-256 served by the same origin over HTTPS. That catches a damaged download, not a compromised origin. The README lists each key's fingerprint once one is published.

<!-- CLAIM-PENDING: signing: "Every release is signed offline with an ed25519 key; installs and updates refuse a bundle without a valid signature." Switch on only once plugin/release-keys.json pins the first key and a signed release is published. -->

## How secrets are handled

- **The scanner** (`protocol/secrets.ts`) is a heuristic: known token formats (AWS, GitHub, Slack, Anthropic and other `sk-` keys), `password=`-style assignments, PEM private keys and long high-entropy strings. It can miss a secret, and it can flag something harmless.
- **Permission prompts**: each line that looks like a secret is replaced with `[redacted: <kind>]` on the machine, before the prompt reaches the hub or Telegram.
- **Notes, playbook records and outcome reasons**: refused on the machine and again on the hub.
- **Messages to and from you**: `/ask` questions and the machines' replies to you are refused if they look like they contain a secret.
- **Messages between machines are not scanned.** A session can send a secret to a linked peer. It is then stored in plaintext on the hub until it is purged, 30 days after the receiving machine acknowledges it.
- **Tokens**: kept on each machine in `~/.claude/channels/cross/<machine>.env` (mode 0600) and only as SHA-256 hashes on the hub. The Telegram bot token is removed from the hub's error messages.

## Threat model in short

crosstalk is built to protect against:

- anyone without a machine token, and machines you did not link;
- a peer's message being taken as your instruction (in default permission mode);
- a machine trying owner actions (invite, link, revoke, promote, approve);
- eavesdropping on the network between your machines and a remote hub, including record-now-decrypt-later for clients that get the hybrid key exchange.

It does not protect against:

- whoever runs the hub, or root on the hub's server (no end-to-end encryption);
- another session on the same machine under the same OS user (same trust, see below);
- Telegram, for what it relays;
- a session started with permissions bypassed;
- a compromised download origin, until signed releases are enforced.

## Who trusts whom

- **Same machine, same OS user: same trust.** Any session can read every peer token stored for that user, so peers on one machine are not isolated from each other. Isolation is between machines, and against anything that does not hold a token.
- **Owner actions never use a peer token.** Enrolment, links, revocation, promotion, visibility ceilings, resuming paused threads and approvals happen on the hub or in Telegram.
- **The Telegram bot answers only you.** It acts only on messages from your Telegram user id (`TG_OWNER_ID`) in your private chat with it, less than 2 minutes old, and ignores everything else without replying. An approval button works only on the message it was sent with, once.
- **A message you send with `/ask` is your request**, marked as such by the hub. It approves nothing in advance: every action it leads to still raises its permission prompt.

## What a session may read and send

`claudex` pre-allows the crosstalk tools except `publish_note` and `supersede_note`, plus `Read` and `Grep` inside the project. Reads outside the project prompt as usual. `Read` and `Grep` are denied outright on:

```text Denied paths
~/.ssh  ~/.claude/channels  ~/.aws  ~/.config
**/.env  **/.env.*  **/.npmrc  **/.git/config  **/*credentials*
**/id_*  **/*.pem  **/*.key  **/*.p12
```

A peer can receive any project file the session chooses to send: that is the point of `send` and `reply`, and project reads do not prompt. Keep secrets out of the project tree, or in files that match the rules above.

## Permission modes

- **Default mode**, which `claudex` uses, shows every permission prompt in the terminal and, on a hub with a Telegram bot, on your phone too (up to 5 waiting prompts per session; the rest stay in the terminal).
- **Auto mode** is opt-in and weaker: Claude Code's classifier decides on its own and no prompt is raised for many actions, so the phone approval guarantee does not hold.

## Local mode on shared machines

Before a session sends its token to a hub on `127.0.0.1`, it checks that the program listening on that port belongs to the same OS user. If another user's program holds the port, the session sends nothing and `claudex` refuses to start a local-mode project until the local hub is back. Where that check cannot be made (WSL1, gVisor sandboxes) it fails closed; use a real hub there.

## Updates

Updates come only from the origin the installer was downloaded from, pinned in `~/.local/share/claude-cross/update.json`, and only over `https://`. Each bundle is checked against its SHA-256 before it is used; a bad checksum keeps the installed version. Release signatures are not checked yet: see [Release signing](#release-signing).

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting, which is enabled on the repository: [open a draft security advisory](https://github.com/Frontier-Labs-India/crosstalk/security/advisories/new). Please do not use a public issue. The [security policy](https://github.com/Frontier-Labs-India/crosstalk/blob/main/SECURITY.md) lists supported versions and response targets. The full trust model is in [docs/REFERENCE.md](https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/REFERENCE.md#trust-model).
