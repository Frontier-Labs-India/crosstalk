# Run your own hub

> Connect Claude Code sessions on several machines through a crosstalk hub on your own Linux server, with Docker Compose and automatic HTTPS.

Canonical: https://crosstalk.frontier-labs.in/docs/own-hub/  
Updated: 2026-12-13 for crosstalk 0.5.0

To connect several machines, run a hub on a server you control. Docker Compose runs the hub behind Caddy, which gets the HTTPS certificate for you. This page follows the README's [Run your own hub in 5 minutes](https://github.com/Frontier-Labs-India/crosstalk#run-your-own-hub-in-5-minutes); every detail is in [Running your own hub](https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/REFERENCE.md#running-your-own-hub).

## What you need

- A Linux server with Docker and Docker Compose.
- A domain name whose DNS A or AAAA record points at the server, for example `hub.example.com`.
- Ports 80 and 443 open to the internet.
- Optional: a Telegram bot token and your Telegram user id, for phone approvals.

## Start the hub

```sh
git clone https://github.com/Frontier-Labs-India/crosstalk && cd crosstalk/deploy/compose
cp .env.example .env      # set DOMAIN; TG_BOT_TOKEN and TG_OWNER_ID are optional
docker compose up -d
docker compose logs hub   # "crosstalk hub for https://<domain>"
```

`compose.yaml` refuses to start until `DOMAIN` is set. The hub runs as a non-root user on a read-only root filesystem, with its database on the `hub-data` volume, and has no published port: only Caddy reaches it.

## Invite your first machine

```sh
docker compose exec hub crossctl-admin invite laptop
```

It prints an invite code, and the line to run on the new machine, in the project directory that should become the peer:

```sh
curl -fsSL https://<your-domain>/install.sh | bash -s -- <code> laptop
```

The code works once, for 10 minutes, for that name. Your hub serves the installer and the plugin bundle itself, so machines enrol with your hub and take their updates from it.

## Link machines

Invite a second machine the same way, then let the two message each other:

```sh
docker compose exec hub crossctl-admin link laptop server
docker compose exec hub crossctl-admin peers
```

Or set `TG_BOT_TOKEN` and `TG_OWNER_ID` and do all of this from Telegram: see the [Telegram admin guide](https://crosstalk.frontier-labs.in/docs/telegram/).

## Keep it running

- **Back up** the `hub-data` volume; it holds `hub.db`.
- **Update** by pulling and rebuilding: `git pull && docker compose up -d --build`. Machines pick up the new plugin version from your hub the next time `claudex` checks.
- **Health:** a healthcheck polls `/v1/health`, and both containers restart unless stopped.
- **Limits:** the hub allows 20 live connections per address and uses 128-bit single-use invite codes. Caddy here has no per-IP request limits.

## Test without public DNS

Set `CADDY_TLS=tls internal` in `.env` to use Caddy's own certificate authority, and move the ports with `HTTP_PORT` and `HTTPS_PORT`. Clients then need Caddy's root certificate; the steps are in the [reference](https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/REFERENCE.md#running-your-own-hub).

## Without Docker

On a bare Debian or Ubuntu server, `deploy/install-hub.sh <domain>` (as root) installs the hub as a systemd service with backups and the [hub-down alerts](https://crosstalk.frontier-labs.in/docs/telegram/#hub-down-alerts). You set up nginx and certbot by hand, as the script's header explains.

## Move a local-mode project to your hub

In the project, with a code from your hub's `/invite <peer>` or `crossctl-admin invite <peer>`:

```sh
crossctl connect https://<your-domain> <code> --name <peer>
```

It joins your hub, writes the local notes to `~/.local/share/claude-cross/local/notes-export.json`, stops the local hub and turns local mode off. Other projects that were on the local hub are listed; run `crossctl connect` in each with its own code. Notes are not re-published automatically, because publishing always asks you.
