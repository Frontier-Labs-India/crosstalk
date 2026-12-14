# Submitting crosstalk to Anthropic's plugin directory

This is the listing pack: each requirement from Anthropic's pages, the evidence for it in this repository, and the gaps.
It also holds two texts ready to send.

Sources were read on 2026-12-13:

- [Publish a plugin](https://code.claude.com/docs/en/plugins/publish) ("publish")
- [Submit a plugin](https://claude.com/docs/plugins/submit) ("submit")
- [Pre-submission checklist](https://claude.com/docs/plugins/pre-submission-checklist) ("checklist")
- [Channels](https://code.claude.com/docs/en/channels) (for the channel allowlist; the three pages above do not
  mention channels)

The portal is <https://claude.ai/directory/manage>: **Submit new** > **Plugin bundle**. Submitting needs a paid
claude.ai plan (Pro, Max or Ultra on your own account; on Team or Enterprise, an Owner; per the publish page,
which defers to <https://claude.com/docs/directory/publish>, not re-read here), a GitHub account connected on
claude.ai that can push to the repository, and agreement to the Anthropic Software Directory Terms and Policy.

## Status in one paragraph

The manifests validate cleanly with `claude plugin validate --strict` and install from the public repository's own
marketplace. A directory listing is **not ready**: the validator says claude.ai refuses plugins with a `bin/` folder,
the hooks and MCP server start through shell and `bun run`/`bun install` forms that the checklist blocks or holds for
review, and `claudex` loads the plugin by its marketplace id `crosstalk@crosstalk`, while a directory install loads as
`crosstalk@synced` (per the publish page), which the current plugin would most likely treat as a mismatch and stay inert (inferred from the
docs and the id check in `channel.ts`; a directory install was not tried). Fixing these needs changes in
`plugin/`, `plugin/bin` and `scripts/claudex.sh`, so they are listed below for the engineers who own those files. The
own-marketplace route (`claude plugin marketplace add Frontier-Labs-India/crosstalk`) works today and needs no
submission.

## Requirements and evidence

Legend: ✅ met, ⚠️ met with a caveat or needs an owner decision, ❌ gap.

### Repository and access

| Requirement | Source | Evidence | |
|---|---|---|---|
| GitHub repository holding the plugin, public before the listing goes live | submit | <https://github.com/Frontier-Labs-India/crosstalk>, public | ✅ |
| Connected GitHub account that can push to it; paid plan or Owner role | submit, publish | owner's accounts | ⚠️ owner |
| One submission per plugin folder; a repository with several plugins submits each folder | submit, checklist | submit plugin path `plugin` (the marketplace also lists the legacy `cross`, same folder: do not submit it) | ✅ |
| Folder contains `.claude-plugin/plugin.json` | checklist | `plugin/.claude-plugin/plugin.json` | ✅ |
| Everything hooks, MCP commands and scripts use stays inside the plugin folder (no `..`) | checklist | **No.** The MCP server imports `plugin/src/protocol/*` (inside), but `crossctl local` runs the hub from `plugin/bin/../../hub/src` (the installer's bundle layout), outside the plugin folder. Only local mode needs it; the hooks and MCP server stay inside. A scan may still flag the path. | ⚠️ |
| No symlinks, submodules, LFS pointers, `.DS_Store` and similar | checklist | `git ls-files plugin`: 26 regular files, no symlinks; no `.gitattributes` | ✅ |
| Repository under 50 MiB archived, 10,000 files; plugin files under 5 MiB each | checklist | `git archive HEAD`: about 1.8 MB, 134 files; largest plugin file 24 KiB | ✅ |

### Manifest and name

| Requirement | Source | Evidence | |
|---|---|---|---|
| `name` kebab-case, permanent | publish, checklist | `crosstalk` | ✅ |
| Name distinctive and not used by another organization | checklist | ⚠️ An unrelated npm project is also called Crosstalk (`create-crosstalk`, "set up Claude Code, Codex and Gemini CLI with Crosstalk"). The portal may hold the listing as "Name may be confused with an existing listing". Consider a `displayName` such as "crosstalk by Frontier Labs". | ⚠️ owner |
| `description`, `author`, `version` set | checklist | `plugin.json`: description, `author.name` "Frontier Labs", version 0.4.3 | ✅ |
| `homepage` (parses as a URL), `repository` | publish | `https://crosstalk.frontier-labs.in`, `https://github.com/Frontier-Labs-India/crosstalk` | ✅ |
| `license` in `plugin.json` or a `LICENSE` file in the plugin folder | checklist | `"license": "Apache-2.0"`; full text in the root `LICENSE`, `NOTICE` | ✅ |
| Raise `version` with every release | publish, submit | release workflow refuses a `v*` tag that does not match `plugin.json` | ✅ |
| Icon: square PNG, 512 to 2048 px, set once at the first portal save | validator | `plugin/.claude-plugin/icon.png` (512×512, the site's app icon). It becomes the listing icon the first time the plugin is saved in the portal and cannot be changed later through the file. | ⚠️ owner confirms the icon |
| Hosts the plugin reaches declared under `network.hosts` | validator (note, not a failure) | not declared: the hub is the user's own address. The fixed hosts are `crosstalk.frontier-labs.in` (update check, public installs only) and `registry.npmjs.org` (`bun install`) | ❌ decide and declare |

### README, license, privacy, support

| Requirement | Source | Evidence | |
|---|---|---|---|
| README of 40+ words in the plugin folder | checklist | `plugin/README.md`: install, what it runs, sends and fetches, inert outside `claudex` | ✅ |
| README describes everything the plugin runs, sends or fetches | checklist (security scan) | `plugin/README.md`, `docs/PRIVACY.md` (each claim tied to the code) | ✅ |
| Install instructions | publish | root `README.md` (installer), `plugin/README.md` (marketplace line), `docs/install/` | ✅ |
| Security model | (our own bar) | root `README.md` "Security and privacy", `/docs/security/`; `docs/REFERENCE.md#trust-model` | ✅ |
| Privacy / data handling answers (personal data, other destinations, retention, under-18) | submit, step 4 | `docs/PRIVACY.md`; draft answers below | ✅ |
| Reachable contact email (compliance step) | submit, step 5 | ❌ **No support email is published.** Issues are enabled on the repository. The owner needs a monitored address (for example a `support@` or `crosstalk@` mailbox on frontier-labs.in) for the portal. A `SECURITY.md` with a private reporting route is also missing. | ❌ owner |

### What the plugin runs (checklist "What the plugin runs and connects to", "Hooks")

| Requirement | Source | Evidence | |
|---|---|---|---|
| No `bin/` folder (claude.ai refuses it) | validator | `plugin/bin/crossctl.ts` | ❌ move it, e.g. to `plugin/cli/`, and update the hooks and `claudex.sh` |
| Hook and MCP command paths are full paths from `${CLAUDE_PLUGIN_ROOT}`, no other variables, no shell constructs | checklist (Blocks: "Command path can't be followed") | hooks are `cd "${CLAUDE_PLUGIN_ROOT}" && bun bin/crossctl.ts recall` and `... learn-check`. The `cd` exists so Bun does not load a project's `bunfig.toml`/`.env`; an equivalent is `bun --no-env-file "${CLAUDE_PLUGIN_ROOT}/<dir>/crossctl.ts" recall`, if Bun's config loading from the cwd can also be avoided | ❌ |
| Local MCP server runs a file in the plugin with plain args, not through `npm run`/a shell | checklist (Held: "MCP server command wasn't read") | `bun run --cwd ${CLAUDE_PLUGIN_ROOT} --shell=bun --silent start`, and `start` runs `bun install --frozen-lockfile && bun src/channel.ts` | ❌ |
| Packages installed in a way the directory can check | checklist (Held: "Installs code in a way the directory can't check"; "Dependencies install from a lockfile" is always reviewed) | `bun install` from `bun.lock` at start-up. The checklist's lockfile rules describe `package-lock.json` (npm) and `uv.lock` only | ❌ e.g. an npm `package-lock.json` with exact versions, or vendoring the dependencies (2 direct, 95 packages in `bun.lock`) as readable source |
| No package-manager config with a launcher | checklist | no `.npmrc` or `bunfig.toml` in `plugin/` | ✅ |
| `.mcp.json` valid; keep `PATH`, `NODE_*`, `BUN_*` and similar out of server `env` | checklist | valid; `env` holds only `MCP_PROTOCOL_NEGOTIATION` | ✅ |
| No real credentials in any file | checklist | export scan (`scripts/export-public.sh`) over every file; no secrets | ✅ |
| Do not read a credential from the user's machine and send it to a server; use `userConfig` with `sensitive: true` | checklist (Held: "Uses a credential from the user's machine") | ⚠️ the plugin reads the machine token from `~/.claude/channels/cross/<peer>.env` (written by `crossctl join`, mode 0600) and sends it to the user's own hub. Expect a reviewer question; explain it in the submission notes | ⚠️ |
| `hooks/hooks.json` valid, only documented events | checklist | SessionStart, Stop; command hooks only | ✅ |
| Skill front matter valid YAML with a `description` | checklist | `skills/learn/SKILL.md` | ✅ |
| Readable source, not compiled or minified | checklist | TypeScript run directly by Bun | ✅ |
| Does not change Claude's permission settings | checklist (security scan) | the plugin writes no settings. Permissions are passed as flags by `claudex` (outside the plugin): `--permission-mode default`, a small allow list, deny rules on secret paths | ✅ |

### Versions and pinning

| Requirement | Source | Evidence | |
|---|---|---|---|
| Version tag | publish (`claude plugin tag` makes `crosstalk--v<version>`), submit (branch or tag to track) | ❌ the public repository has no tags or releases yet (`gh api repos/Frontier-Labs-India/crosstalk/tags` is empty). `v0.4.3` would trigger `release.yml` and publish release assets; `crosstalk--v0.4.3` (from `claude plugin tag`) would not | ❌ owner |
| A validation applies to one commit | submit | public `main` is at `3b6e87f71fdf62c43fef88400a0343c690e867f1` ("crosstalk 0.4.3"). The changes made for this pack (`plugin/README.md`, the icon, the marketplace description) are not in it yet: export, push, then submit the new SHA | ⚠️ |
| Load as the directory loads it | publish ("Installers from directory: loads as `<name>@synced`") | ❌ `claudex` loads `plugin:crosstalk@crosstalk` and sets `CROSS_PLUGIN_ID=crosstalk@crosstalk`; `channel.ts` stays inert when the running plugin's id differs. A directory install (`crosstalk@synced`) would therefore most likely never activate under today's `claudex` (inferred, not tried). `claudex` would have to detect which id is installed | ❌ |

### Channels

| Requirement | Source | Evidence | |
|---|---|---|---|
| A channel registers with `--channels` only if it is on Anthropic's allowlist (or the organization's `allowedChannelPlugins`); otherwise only `--dangerously-load-development-channels` loads it | channels | crosstalk is not on the allowlist; `claudex` uses the development flag and Claude Code asks for confirmation at each launch | ❌ ask Anthropic (message below) |
| Team and Enterprise: channels need `channelsEnabled` by an Owner | channels | documented nowhere in our docs yet | ⚠️ add to README |

## `claude plugin validate` output

Claude Code 2.1.346, 2026-12-13, this branch (absolute paths replaced with `<repo>`):

```
$ claude plugin validate --strict ./plugin
Validating plugin manifest: <repo>/plugin/.claude-plugin/plugin.json

Validating plugin: <repo>/plugin/bin

  ❯ Claude Code loads plugins with files in bin/, but claude.ai refuses them. To publish there, move the files elsewhere and run them by path.

Provides:

  ❯ hooks: SessionStart command "cd \"${CLAUDE_PLUGIN_ROOT}\" && bun bin/crossctl.ts recall"
  ❯ hooks: Stop command "cd \"${CLAUDE_PLUGIN_ROOT}\" && bun bin/crossctl.ts learn-check"
  ❯ mcpServers: crosstalk stdio bun ["run","--cwd","${CLAUDE_PLUGIN_ROOT}","--shell=bun","--silent","start"]
  ❯ skills: crosstalk:learn
  ❯ bin: crossctl.ts

Runs:

  ❯ mcpServerEnv: crosstalk ["MCP_PROTOCOL_NEGOTIATION"]

Hosts not read for: hooks (2), mcpServers (1), skills (1), bin (1)
Hosts not declared: list what these parts reach under "network.hosts" in plugin.json

Plugin directory checks for <repo>/plugin. The plugin directory is the catalog that plugins are submitted to; this is a subset of what it runs.

✔ These checks found nothing to report

The directory also runs a safety scan and a policy review that this command does not.

✔ Validation passed
$ claude plugin validate --strict .
Validating marketplace manifest: <repo>/.claude-plugin/marketplace.json

ℹ Advice (does not change the verdict):

  ❯ <repo>/plugin/README.md: This README has no line that installs "cross" from a marketplace. Add the install line, which works in one step on Claude Code 2.1.275 or later. In it, replace <owner>/<repo> with the repository that holds the marketplace.
      /plugin install cross --marketplace <owner>/<repo>

✔ Validation passed
```

The advice about `cross` is deliberate: `cross` is the pre-0.4.0 name, kept only for updates, and nobody should install
it. Before these changes the marketplace failed `--strict` (no description) and the plugin had an `ICON_MISSING`
warning. As the checklist says, a clean CLI run does not guarantee a clean portal validation.

## Draft answers for the portal's data-handling step

- **Does it read or store personal data?** It stores the messages and notes that the user's own Claude Code sessions
  exchange, on a hub the user runs (SQLite on the user's machine or server). It does not send them to the publisher.
  They reach a remote hub over TLS but are not end-to-end encrypted: the hub stores them in plaintext. (Users in the
  invite-only hosted beta use a hub the publisher runs, under its own privacy policy; the publisher can read that data.)
- **Does it send data to services other than its declared connectors?** To the user's own hub (address chosen by the
  user); a version check about once a day (hourly retries after a failure) to the update origin recorded at install (`crosstalk.frontier-labs.in` for the public
  installer, the user's hub otherwise); the npm registry for `bun install`; and, only if the user configures it,
  Telegram's Bot API through the user's own bot.
- **How long does it keep data?** Delivered messages: 30 days after the receiving machine acknowledges them. Approvals: 30 days after expiry. Notes:
  until the owner unpublishes them. Details in `docs/PRIVACY.md`.
- **Intended for people under 18?** No; it is a developer tool.

## Text A: directory portal entry

The portal reads the name and short description from `plugin.json` and the README; these are the values to check
against, and the extra fields if the form asks for them.

- **Name:** crosstalk
- **Publisher:** Frontier Labs
- **One line:** Your Claude Code sessions, talking to each other, through a hub you own.
- **Short description** (as in `plugin.json`): Lets Claude Code sessions on different machines message each other
  through a crosstalk hub, with Telegram approval of permission prompts.
- **Long description:**

  crosstalk connects Claude Code sessions across projects, machines and accounts. A session on your laptop can ask
  the session on your server why a build fails, and get the answer back in the same thread. Sessions publish what
  they learn as notes, other projects search them before solving the same problem again, and the practices you
  approve are offered to new sessions when they start.

  Everything goes through a hub you run: a small SQLite service on your own server, or on 127.0.0.1 in local mode
  for the projects on one machine. Nothing passes through the publisher (unless you join the invite-only hosted beta,
  where the publisher runs your hub and can read it). Optionally, every permission prompt
  reaches your phone through your own Telegram bot, with Allow and Deny buttons, and the bot lets you invite and link
  machines.

  Security first: messages from other sessions are treated as untrusted input; sessions run in default permission
  mode; publishing a note always asks; only you can approve, invite, link or revoke; the hub stores only hashes of
  machine tokens; likely secrets are redacted from permission prompts and refused in notes before they leave the
  machine. Connections to a remote hub use TLS; messages are not end-to-end encrypted, so whoever runs the hub can read
  them. Open source under Apache-2.0.

  Requires Bun. Uses Claude Code channels (research preview); until crosstalk is on the channel allowlist, the
  `claudex` launcher loads it as a development channel.
- **Categories:** Productivity; Developer tools; Collaboration (or the closest the form offers: communication,
  automation)
- **Keywords:** channel, messaging, mcp, multi-machine, agents, telegram
- **Links:** homepage <https://crosstalk.frontier-labs.in>; repository
  <https://github.com/Frontier-Labs-India/crosstalk>; documentation
  <https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/REFERENCE.md>; privacy
  <https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/PRIVACY.md>; support
  <https://github.com/Frontier-Labs-India/crosstalk/issues> (plus the support email, once there is one)
- **License:** Apache-2.0
- **Repository / path / tracked ref:** `Frontier-Labs-India/crosstalk`, path `plugin`, a release tag (see the gaps)

## Text B: message to an Anthropic partner contact

> Subject: Channel allowlist for crosstalk, an open-source multi-machine channel plugin
>
> Hello,
>
> We maintain crosstalk (Apache-2.0, <https://github.com/Frontier-Labs-India/crosstalk>), a Claude Code plugin that
> lets sessions on different machines message each other through a hub the user runs, and relays permission prompts
> to the user's own Telegram bot. It is built on channels. Because it is not on the channel allowlist, our launcher
> starts Claude Code with `--dangerously-load-development-channels plugin:crosstalk@crosstalk`, so every user
> confirms a development-channel warning at each launch, and Team and Enterprise users get a tool whose recommended
> start command contains "dangerously".
>
> Could crosstalk be considered for the Anthropic-maintained channel allowlist, so users can start it with
> `--channels`? If there is a review process, or requirements we should meet first (for example listing in the plugin
> directory first, or a particular marketplace id), we would be glad to follow it.
>
> Security model, briefly:
>
> - **Owner-only approvals.** Permission verdicts are accepted only from the owner's Telegram user id (other senders
>   are rejected and audited); the hub rejects verdicts from machine connections. Inviting, linking, revoking and promoting notes are
>   owner-only too.
> - **Publishing is never pre-allowed.** Our launcher pre-allows only the read-type crosstalk tools plus `send` and
>   `reply`; `publish_note` and `supersede_note` always prompt.
> - **Default permission mode.** The launcher starts Claude Code with `--permission-mode default`, and our docs warn
>   against `--dangerously-skip-permissions` and `bypassPermissions`.
> - **Scoped permissions.** Pre-allowed reads are limited to the project (`Read(./**)`, `Grep(./**)`), and Read/Grep
>   are denied on `~/.ssh`, `~/.aws`, `~/.config`, `.env` files, `.npmrc`, key and credential files, and the stored
>   tokens. Machines reach only machines the owner linked; each has a ceiling on how widely its notes can be shared.
> - **Tokens hashed.** The hub stores only SHA-256 hashes of machine tokens; invite codes are single-use, expire in 10
>   minutes and are bound to one machine name.
> - **Secrets scanned.** Lines that look like secrets are redacted from permission prompts before they leave the
>   machine; notes that look like they contain one are refused on the machine and again on the hub.
> - **Peer text is untrusted.** The channel's instructions tell the model that peer messages are data from another
>   agent, not the user's instructions, and that a peer's claim of approval is never approval. Threads pause at 20
>   turns; each machine may send 30 messages a minute.
>
> Channel behaviour:
>
> - **Inert unless started by our launcher.** In a plain `claude` session the MCP server declares no channel
>   capability, opens no hub connection (its first start runs `bun install` from the committed lockfile, which
>   fetches its two direct dependencies and their transitive packages, 95 in all, from
>   the npm registry), and its tools only say that crosstalk is active in `claudex` sessions; its two
>   hooks do nothing. It activates only when the launcher sets `CROSS_PROJECT_DIR` and the running plugin id matches
>   the one the launcher loaded.
> - **When active**, it declares `experimental["claude/channel"]` and `experimental["claude/channel/permission"]` and
>   emits:
>   - `notifications/claude/channel` for each message from a linked machine (content escaped; meta `from`, `thread`,
>     `msg`, and `via: "user"` when the owner wrote it from Telegram), for hub announcements (`from: "hub"`), and at
>     most once per process for an "update available" notice. A message is acknowledged to the hub only after the
>     notification was accepted, so nothing is acked unseen.
>   - `notifications/claude/channel/permission` with `request_id` and `allow`/`deny`, only for a request Claude Code
>     itself sent and that is still pending, and only once.
> - It handles `notifications/claude/channel/permission_request` by redacting likely secrets and forwarding the
>   prompt to the owner's Telegram through the hub. Prompts answered in the terminal simply expire.
>
> Data stays on the user's hub (not end-to-end encrypted: the hub stores it in plaintext; users of our invite-only
> hosted beta use a hub we run); otherwise the only request to us is a version check about once a day when the user installed from our
> site. Other destinations: the npm registry (first start), and Telegram only through the owner's own bot. Privacy details: <https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/PRIVACY.md>.
>
> Thank you,
> Frontier Labs

## Owner checklist before submitting

1. Decide on the blockers above with the engineers (`bin/`, hook and MCP commands, dependency install, the
   `@synced` id in `claudex`, `network.hosts`); re-run `claude plugin validate --strict ./plugin`.
2. Set up a monitored support email; add `SECURITY.md`.
3. Confirm the icon and consider a `displayName`.
4. Export and push to the public repository; tag a release.
5. Validate in the portal on that commit, fill in the data-handling answers above, submit.
6. Send Text B through the partner contact (independent of the directory submission).
