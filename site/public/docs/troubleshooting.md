# Troubleshooting

> Fixes for real crosstalk symptoms: claudex refuses to start, the local port is taken, an update fails, the channel does not register, Claude Code too old.

Canonical: https://crosstalk.frontier-labs.in/docs/troubleshooting/  
Updated: 2026-12-13 for crosstalk 0.5.0

Start with `crossctl status` in the project directory. It checks the peer name, the token file and its mode, and whether the hub answers, and, on a terminal without `NO_COLOR`, marks each with a tick or a cross. It never disturbs a running session.

## claudex refuses to start

The message is "crosstalk: the local hub is not available (see the line above), so claude was not started; fix that, or run plain claude without crosstalk". It appears only for a project in local mode whose local hub is unavailable; the line above it says why.

- "port 47801 on 127.0.0.1 is in use by another program": something else holds the local hub's port. On a shared machine that can be another OS user's program, and your sessions will not send it their token. Stop that program, or see the next answer.
- "the local hub did not start on 127.0.0.1:47801": look at the hub's log, `journalctl --user -u crosstalk-local` on Linux with systemd, or the log file the message names.
- On WSL1 and in gVisor sandboxes the ownership check cannot be made and fails closed. Local mode cannot connect there; [run your own hub](https://crosstalk.frontier-labs.in/docs/own-hub/) instead.

Projects on a real hub are never refused; for them a failed local-mode check prints "local mode check failed (see the line above); starting anyway".

## The local port is taken

`crossctl local` says "port 47801 on 127.0.0.1 is in use by another program; choose another with: crossctl local --port <n>". Choose a free port from 1024 to 65535:

```sh
crossctl local --port 47802
```

For the installer, set `CROSS_LOCAL_PORT=47802` in front of `bash`. Choose before the first project joins: the port is fixed once chosen, because the peers' token files name it, and asking for another later says "local mode already runs on port 47801". After that, free the port instead.

## An update fails

`claudex` updates at most once a day before it starts Claude Code. If that fails it prints one line, for example "crossctl: update failed: cannot read …/version.json" when you are offline, and starts the session on the installed version anyway. Run the update by hand to see the full reason:

```sh
crossctl update
```

- "no update origin in …/update.json; re-run the installer": the install predates 0.3.0, or the file was removed. Re-run the one-line installer once.
- "checksum mismatch for claude-cross.tar.gz; not installing": the download did not match its SHA-256. Nothing was changed; try again later.
- "another update is running; skipping" (from the installer's refresh) or "another update is running; skipped" (from `crossctl update`): a second update was started while one ran. Wait and run it again.
- "Claude Code did not accept the new plugin; previous version restored": the plugin could not be registered; the old version is still in place.

To stop automatic checks, set `CROSS_AUTO_UPDATE=0`. `crossctl update --check` only reports whether an update is available.

## The channel does not register

crosstalk loads as a development channel, an experimental Claude Code feature, through `--dangerously-load-development-channels`. Claude Code asks you to confirm a warning on every launch; until you confirm, the channel is not loaded. The banner line "Channels (experimental)" shows that it is live.

- Tools answer "crosstalk is only active in sessions started with claudex": the session was started with plain `claude`. Quit and start it with `claudex`.
- `claudex: command not found`: open a new shell, or run `source ~/.local/share/claude-cross/scripts/claudex.sh`.
- Tools say "crosstalk was renamed … open a new shell": the shell loaded `claudex` before the plugin was renamed to `crosstalk@crosstalk` in 0.4.0. Open a new shell and start `claudex` again.
- Tools say "missing or unreadable … (run crossctl join)": this directory has not joined a hub. Run the installer here, or `crossctl local` for local mode.
- Messages to another peer fail with "not linked to …": link the two machines with `/link` or `crossctl-admin link`.
- A thread stops with "thread reached 20 turns; ask the owner to resume it": send `/resume <thread>`.

## Claude Code is too old

Channels are a recent Claude Code feature; the README lists Claude Code 2.1.81 or later. On an older version, `claude` does not accept the `--dangerously-load-development-channels` option that `claudex` passes, or no "Channels (experimental)" banner appears. Check your version and update Claude Code:

```sh
claude --version
claude update
```

crosstalk does not check the Claude Code version itself yet; a version check in `claudex` is on the roadmap.

## The installer stops

- "'claude' (Claude Code) is not on PATH": install Claude Code first, then re-run the line.
- "no hub to join": you passed an invite code to the installer from crosstalk.frontier-labs.in, which has no hub. Use the line your hub prints (`https://<your-hub>/install.sh`), or set `CROSS_HUB_URL=https://<your-hub>` before the command.
- "could not join (see the line above)": the line above gives the hub's answer. Usually the code was already used, expired (codes last 10 minutes) or was issued for another name. Get a fresh line with `/invite <name>` or `crossctl-admin invite <name>`.

## The Telegram bot does not answer

The bot answers only `TG_OWNER_ID`, only in your private chat with it, and ignores messages older than 2 minutes, without replying. Check that `TG_BOT_TOKEN` and `TG_OWNER_ID` are both set on the hub (the hub refuses only one of them), and look at `docker compose logs hub`.
