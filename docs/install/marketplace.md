# Installing crosstalk from the plugin marketplace

The repository is also a Claude Code plugin marketplace: `.claude-plugin/marketplace.json` at the root lists the
plugin in `plugin/`. This page says what that gives you, what it does not, and how to close the gap.

**Short version:** the marketplace installs the plugin, but the plugin does nothing on its own. To actually use
crosstalk, run the one-line installer (or `npx create-crosstalk-plugin`, see [npx.md](npx.md)). If you already added
the marketplace, remove it first:

```sh
claude plugin marketplace remove crosstalk        # only if you added it; this also uninstalls the plugin
curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash
```

## The commands

From a shell:

```sh
claude plugin marketplace add Frontier-Labs-India/crosstalk
claude plugin install crosstalk@crosstalk
```

or in one step (Claude Code 2.1.292 or later):

```sh
claude plugin install crosstalk --marketplace Frontier-Labs-India/crosstalk
```

or inside Claude Code (2.1.275 or later):

```
/plugin install crosstalk --marketplace Frontier-Labs-India/crosstalk
```

A local checkout works the same way: `claude plugin marketplace add /path/to/crosstalk`.

Install `crosstalk`, not `cross`. The marketplace still lists `cross`, the plugin's name before 0.4.0, so machines
on 0.3.x can update; installing both gives you two copies of the same plugin.

### What was checked

On 2026-12-13, with Claude Code 2.1.346, in a scratch `HOME` and `CLAUDE_CONFIG_DIR`:

| Check | Result |
|---|---|
| `claude plugin marketplace add Frontier-Labs-India/crosstalk` (public repo, commit `3b6e87f`, plugin 0.4.3) | added, `Source: GitHub (Frontier-Labs-India/crosstalk)` |
| `claude plugin install crosstalk@crosstalk` | installed, version 0.4.3, enabled |
| `claude plugin install crosstalk --marketplace Frontier-Labs-India/crosstalk` | added and installed in one step |
| `claude plugin marketplace add <local checkout>` then install | installed, read from `<checkout>/plugin` |
| `claude plugin validate --strict ./plugin` and `claude plugin validate --strict .` | both pass (output in [../SUBMISSION.md](../SUBMISSION.md#claude-plugin-validate-output)) |
| The installed MCP server, started by hand as Claude Code would without `claudex` | runs `bun install --frozen-lockfile` (npm registry), then answers `initialize` with tools only (no channel capability) and lists the tools; no hub connection |
| The SessionStart and Stop hooks, run by hand without `claudex` | print nothing, exit 0 |

The server and hooks were run by hand, not inside an interactive Claude Code session.

## What you get from the marketplace alone

- The plugin files in Claude Code's plugin cache, enabled for every session: an MCP server named `crosstalk`, two
  hooks (SessionStart and Stop) and the `crosstalk:learn` skill.
- In a plain `claude` session, all of them are **inert**. The MCP server and the hooks act only when
  `CROSS_PROJECT_DIR` is set, and only the `claudex` launcher sets it. The server still starts (so Claude Code does not
  mark it failed): it lists its tools, and each one answers *"crosstalk is only active in sessions started with
  claudex"*. It opens no hub connection and registers no channel; the only network use is the `bun install` on first start
  (below).
- The MCP server needs **Bun**. Its command is `bun`, so without Bun on `PATH` the `crosstalk` server cannot start (not
  tried: every check above had Bun installed).
  With Bun, its first start runs `bun install --frozen-lockfile` in the plugin folder (downloading
  its two direct dependencies (`@modelcontextprotocol/sdk`, `zod`) and their transitive packages, 95 in all, pinned by `bun.lock`, from the npm registry).

## What is still missing without the installer

| Missing | Why it matters | What the installer does |
|---|---|---|
| **Bun** | The MCP server and hooks run on Bun. | Installs it with the official script (`https://bun.sh/install`) if it is not on `PATH`. |
| **The `claudex` launcher** | Only `claudex` starts a session where crosstalk is active. It sets `CROSS_PROJECT_DIR`, starts Claude Code in `default` permission mode, pre-allows the read crosstalk tools plus `send` and `reply` (never `publish_note` or `supersede_note`), denies Read and Grep on secret paths, and loads the plugin as a channel. | Adds `source ~/.local/share/claude-cross/scripts/claudex.sh` to `~/.bashrc` and `~/.zshrc`. |
| **The development-channel flag** | crosstalk is not on Anthropic's channel allowlist yet, so `--channels plugin:crosstalk@crosstalk` would not register it. `claudex` passes `--dangerously-load-development-channels plugin:crosstalk@crosstalk`, and Claude Code asks you to confirm that once per launch. | Comes with `claudex`. |
| **A hub and a token** | Sessions talk through a hub. Each machine needs `.claude/cross.json` in the project and a token in `~/.claude/channels/cross/<peer>.env`. | With no invite code: **local mode**, a hub on `127.0.0.1` for this machine (`crossctl local`). With a code: joins your hub (`crossctl join`). |
| **`crossctl`** | Status, local mode, joining, moving to a hub, updates. | Defined by the same `claudex.sh`. |
| **Updates** | Marketplace installs do not auto-update by default, and the plugin's own update check needs the origin the installer records. | Records the origin in `~/.local/share/claude-cross/update.json`; `claudex` checks it about once a day (hourly retries after a failure) and installs a verified bundle. |
| **A verified bundle** | The installer checks the bundle's SHA-256 before unpacking it. The marketplace clones the repository's default branch instead. | Downloads, verifies, unpacks to `~/.local/share/claude-cross`, and registers that folder as the `crosstalk` marketplace. |

### Why remove the marketplace before running the installer

If a marketplace called `crosstalk` already exists, the installer refreshes it instead of replacing it. The plugin then
keeps loading from the GitHub clone while `claudex` and `crossctl` run from the installer's verified bundle, and the two
can drift apart. `claude plugin marketplace remove crosstalk` uninstalls the plugin with it; the installer then
registers its own folder (checked: afterwards `claude plugin marketplace list` shows
`Source: Folder (~/.local/share/claude-cross)`).

## Without the installer at all (untested, not supported)

If you cannot run the installer, the marketplace clone contains everything it would set up. With Bun installed:

```sh
source "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/marketplaces/crosstalk/scripts/claudex.sh"
crossctl local                                   # or: crossctl join <code> --name <machine> --hub https://<your-hub>
claudex
```

Caveats: the clone is replaced whenever Claude Code refreshes the marketplace, so add that `source` line to your shell
rc yourself and expect it to follow the repository's default branch; nothing is checksum-verified; `crossctl update`
refuses to run (there is no recorded update origin). This path was checked only as far as sourcing `claudex.sh` from
the clone and running `crossctl` (it prints its usage); local mode and joining were not exercised this way.
