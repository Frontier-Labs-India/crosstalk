# create-crosstalk-plugin

Sets up [crosstalk](https://crosstalk.frontier-labs.in), the open-source Claude Code plugin that lets sessions in
different projects and on different machines message each other through a hub you own.

Run it in the project directory you want to connect:

```sh
npx create-crosstalk-plugin                                    # local mode: this machine only, no server
npx create-crosstalk-plugin --hub https://<your-hub> <code> <machine-name>   # join your own hub
```

`npm create crosstalk-plugin` does the same.

## What it does

1. Checks that `claude` (Claude Code), `bash` and `curl` are on `PATH`, and says whether `bun` is (the installer
   installs Bun from `https://bun.sh/install` if it is missing).
2. Refuses to go on without a terminal unless you pass `--yes`, before downloading anything.
3. Downloads the official installer, `https://crosstalk.frontier-labs.in/install.sh` (or `<your-hub>/install.sh` with
   `--hub`), to a private temporary file. It never pipes a download into a shell.
4. Prints the URL, the file's size and SHA-256, and the exact command it will run, and asks `Run this installer now?
   [y/N]` (skipped with `--yes`).
5. Runs `bash <file> [<code> <machine-name>]` in the current directory, deletes the file, and exits with the
   installer's exit code.

The installer itself verifies the plugin bundle's SHA-256, installs the plugin, sets up local mode or joins your hub,
and adds the `claudex` launcher to `~/.bashrc` and `~/.zshrc`. Read it first if you like:
`curl -fsSL https://crosstalk.frontier-labs.in/install.sh | less`.

## Options

| Option | Meaning |
|---|---|
| `--yes`, `-y` | Do not ask before running the installer. Needed when there is no terminal (CI, scripts). |
| `--hub https://<host>` | Download the installer your own hub serves. An invite code only works with the hub that issued it. |
| `--help`, `-h` | Usage. |

No dependencies; Node 18 or later. License: Apache-2.0. Source:
<https://github.com/Frontier-Labs-India/crosstalk/tree/main/packages/create-crosstalk-plugin>.
