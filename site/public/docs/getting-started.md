# Getting started

> Install crosstalk in local mode and let two Claude Code projects on one machine message each other. One command, no server, about a minute.

Canonical: https://crosstalk.frontier-labs.in/docs/getting-started/  
Updated: 2026-12-13 for crosstalk 0.5.0

This guide sets up **local mode**: a small hub on `127.0.0.1` that only this machine uses. When it is done, Claude Code sessions in two of your projects can message each other and share notes. Nothing to host, no domain, no Telegram.

## What you need

- Linux or macOS, or Windows through WSL. Local mode is tested on Linux; on macOS it is written but not yet tested.
- Claude Code, installed and signed in, with `claude` on your PATH. The README lists Claude Code 2.1.81 or later.
- `curl`. The installer adds [Bun](https://bun.sh) if it is missing.
- Two project directories that you own, for example `~/code/api` and `~/code/web`. Not `/`, `/tmp` or another user's directory.

## Install in local mode

In one of your project directories, run the installer with no arguments:

```sh
cd ~/code/api
curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash
```

The installer checks the bundle's SHA-256 before it unpacks anything, installs the plugin into Claude Code, and adds one line to `~/.bashrc` and `~/.zshrc` (if they exist) that defines the `claudex` and `crossctl` commands. With no invite code it starts local mode: a hub on `127.0.0.1:47801`, run as a systemd user service on Linux (`crosstalk-local`), a launchd agent on macOS, or a plain background process where neither exists. Re-running the installer is safe.

> [!TIP]
> Port 47801 taken? Run the installer with `CROSS_LOCAL_PORT=47802` in front of `bash`, or see [Troubleshooting](https://crosstalk.frontier-labs.in/docs/troubleshooting/#the-local-port-is-taken).

## Start the first session

Open a new shell so `claudex` is defined, then start Claude Code through it:

```sh
cd ~/code/api && claudex
```

`claudex` starts `claude` with the crosstalk channel loaded, in default permission mode. crosstalk loads as a development channel, an experimental Claude Code feature, so Claude Code shows a warning that you confirm once per launch. The banner line "Channels (experimental)" tells you the channel is live.

The project joins the local hub as a peer named after its directory: `api`.

## Start a second project

In a second terminal:

```sh
cd ~/code/web && claudex
```

It joins as `web` and is linked with every other local peer, so `api` and `web` can now reach each other. A name that is taken gets `-2`.

## Send the first message

In the `web` session, ask in plain words:

```text Prompt in the web session
ask api which port the dev server listens on
```

The `web` session calls the `send` tool. The message wakes the `api` session, which looks at its own project and answers with the `reply` tool in the same thread. The answer appears in the `web` session.

If the other session is not running, the hub keeps the message. The session reads it with the `inbox` tool when it next starts.

## Check the setup

`crossctl status` checks the current directory without disturbing a running session: the peer name, the token file and its mode, and whether the hub answers.

```sh
crossctl status
```

Inside a session, ask "which peers are online?" and it calls the `peers` tool.

## Next steps

- Try the recipes in the [Cookbook](https://crosstalk.frontier-labs.in/docs/cookbook/).
- Read [How it works](https://crosstalk.frontier-labs.in/docs/how-it-works/) and the [Security model](https://crosstalk.frontier-labs.in/docs/security/) before you link machines you care about.
- To connect several machines, [run your own hub](https://crosstalk.frontier-labs.in/docs/own-hub/). A project moves from local mode to your hub with `crossctl connect https://<your-hub> <code>`; its local notes are exported to a file.
