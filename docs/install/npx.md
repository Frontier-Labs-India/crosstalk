# Installing crosstalk with npx

For people who already have Node and would rather type an `npx` command than a `curl | bash` line.
`npx create-crosstalk-plugin` is a thin wrapper around the official installer: it adds checks and a confirmation, and
the installer does the actual work.

> Not published yet. Until the owner publishes it (see [publish-npm.md](publish-npm.md)), use
> `curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash`.

## Use

In the project directory you want to connect:

```sh
npx create-crosstalk-plugin                    # local mode: a hub on 127.0.0.1 for this machine's projects
npx create-crosstalk-plugin --hub https://hub.example.com <invite-code> <machine-name>
```

An invite code only works with the hub that issued it, so pass that hub with `--hub`. The installer is then the one
your hub serves (`https://hub.example.com/install.sh`), which enrols with and takes updates from your hub. Without
`--hub`, an invite code is refused by the public installer before anything is installed.

On a machine with no terminal (CI, provisioning scripts), add `--yes`. Without a terminal and without `--yes` it stops
before downloading anything.

## What it runs, exactly

```
create-crosstalk-plugin: Claude Code found
create-crosstalk-plugin: bun found
create-crosstalk-plugin: downloading the installer from https://crosstalk.frontier-labs.in/install.sh

  installer  https://crosstalk.frontier-labs.in/install.sh
  saved to   /tmp/crosstalk-install-XXXXXX/install.sh (17585 bytes)
  sha256     f6c35a5f...
  command    bash /tmp/crosstalk-install-XXXXXX/install.sh
  read it    curl -fsSL https://crosstalk.frontier-labs.in/install.sh | less

Run this installer now? [y/N]
```

1. `claude`, `bash` and `curl` must be on `PATH`, or it stops. A missing `bun` is only reported: the installer
   installs it with the official script from `https://bun.sh/install`.
2. The installer is saved to a private temp file (mode 0600), never piped into a shell. A download that fails, ends
   at a non-https address, or is not a shell script is not run.
3. It runs the installer with your arguments, in the current directory, then deletes the temp file and exits with the
   installer's exit code.

The SHA-256 is printed so you can compare it with the file you read; the wrapper does not pin it, because the installer
changes with each release. The installer verifies the plugin bundle's own SHA-256 before unpacking it.

The output above is from a real run of the packed package (`npm pack`, then `npm exec --package=<tarball>`) in a
scratch home directory on 2026-12-13.

## What you end up with

The same as the one-line installer: the plugin registered with Claude Code from a verified bundle in
`~/.local/share/claude-cross`, Bun, local mode or a joined hub, and the `claudex` command in `~/.bashrc` and
`~/.zshrc`. Open a new shell and run `claudex` in the project.

## Source and tests

`packages/create-crosstalk-plugin/` in the repository: `index.js` (all logic, Node built-ins only), `bin.js` (the
command), `test/cli.test.ts` (run by `bun test` at the repository root, network and processes stubbed). The
published package contains only `bin.js`, `index.js`, `README.md`, `LICENSE` and `package.json`.

Why not `create-crosstalk`: that npm name belongs to an unrelated project, also called Crosstalk.
