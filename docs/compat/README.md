# Keeping up with Claude Code

Channels are a research preview: Anthropic says the flag syntax and protocol contract may change. Four pieces catch a
breaking release early and tell users which versions are tested.

| Piece | Where | Runs |
|---|---|---|
| Contract tests | `plugin/test/channel-contract.test.ts` | every push (`.github/workflows/ci.yml`) |
| Docs-drift watcher | `scripts/compat-watch.mjs`, `.github/workflows/compat-watch.yml`, baseline in this folder | weekly on GitHub + on demand |
| Version matrix | `scripts/compat-run.sh`, `deploy/claude-cross-compat*.{service,timer}` | on the VPS: daily look, e2e on a new version and at least weekly |
| Runtime guard | `crossctl doctor`, the version line in `scripts/claudex.sh`, `plugin/tested-with.json` | on every machine |

## Contract tests

They start the plugin's MCP server with the command in `plugin/.mcp.json`, as Claude Code does, and drive it with a
scripted JSON-RPC client over stdio. They check what the
[channels reference](https://code.claude.com/docs/en/channels-reference) asks for: the `experimental['claude/channel']`
and `experimental['claude/channel/permission']` capabilities, the `notifications/claude/channel` `{content, meta}` shape
(meta keys are identifiers, values are strings), the permission request in and the `{request_id, behavior}` verdict out,
the tools list, the instructions string, a protocol revision other than `2026-07-28`, inert behaviour without
`CROSS_PROJECT_DIR`, stdout carrying only the protocol, and a clean exit when stdin closes.

The design also mentions "tools list changes". That does not apply: the plugin's tool list is fixed, and it never sends
`notifications/tools/list_changed`.

## Docs-drift watcher

`compat-watch.mjs` fetches the `.md` versions of the channels reference and the changelog. It drops the site's
frontmatter and banner, keeps the whole reference and only the changelog lines about channels (`--channels`,
`claude/channel`, permission relay, `channelsEnabled`, `allowedChannelPlugins`, ...), hashes them per section and
compares the result with `baseline.json`.

**No Anthropic text in git:** `baseline.json` holds only sha256 hashes, per page and per section (by heading), plus a
few short phrases the contract tests rely on (`notifications/claude/channel`, `request_id`, ...). The full previous copy
of each page lives in a cache outside git:

- in CI, an actions cache (`~/.cache/compat-watch`);
- elsewhere, `--cache <dir>` or `$COMPAT_CACHE`. On the VPS, `/var/lib/claude-cross-compat/docs-cache` fits.

When the hash changes and the cache still holds the baseline's copy, the issue carries a unified diff. Without a cached
copy it lists the changed sections and any phrase that disappeared. A first run with an empty cache and a matching
baseline just records the copy.

When a page changed, the workflow opens one issue per page. The title carries the first 12 characters of the hash, so the
same change is never reported twice.

**What to do with an issue:** read the diff against the contract tests, fix the plugin if needed, then accept the new
baseline in a reviewed commit:

```
bun scripts/compat-watch.mjs --update-baseline
git add docs/compat && git commit -m "compat: accept docs baseline"
```

**Secrets-free by design:** the pages are public, so the workflow has no secrets. It opens issues with the job's own
`GITHUB_TOKEN`, limited to `issues: write` and `contents: read`. The page text reaches `gh` only through files
(`--body-file`), never through `${{ }}` expressions. Responses over 8 MB are refused, and, the docs cannot inject into the shell. Actions are pinned to full
commit SHAs and checkout keeps no credentials. Nothing is pushed or merged automatically. A Telegram alert from GitHub
would need the bot token as a repo secret, so it is left out: GitHub's issue notifications cover it, and the VPS timer
below does the Telegram part.

Offline run (tests): `bun scripts/compat-watch.mjs --offline <dir-with-channels-reference.md-and-changelog.md> --baseline <file> --cache <dir> --out <dir>`.

## Version matrix on the VPS

`claude-cross-compat.timer` fires daily. The service's `ExecCondition` (`compat-run.sh should-run`) lets it run only
when one of these holds:

- `claude --version` differs from the version in `/var/lib/claude-cross-compat/last`;
- that run is a week old;
- nothing was tested yet;
- claude is missing (the run then fails loudly instead of skipping forever).

The run executes `scripts/e2e.sh` against the live CLI and writes these files to `/var/lib/claude-cross-compat/`:

| File | Contents |
|---|---|
| `last` | version and time; written after a failure too, so a failing version is retried weekly, not daily |
| `last-run.json` | `{version, result, passed, date}` |
| `tested-with.json` | the shape of `plugin/tested-with.json`; `testedLatest` moves only on a pass |
| `e2e.log` | the full output, mode 0600 |

The owner hears about a run through the hub bot only when it fails (with the numbers of the failing e2e steps), when a run did not finish, or when a version passes
for the first time ("tested with Claude Code 2.1.350").

**Why two units:** the e2e run starts real Claude sessions, and those have Bash. They must never be able to read the bot
token. So `claude-cross-compat.service` has no `EnvironmentFile` and drops `TG_*` before e2e anyway.
`claude-cross-compat-notify.service`, started by `OnSuccess=`/`OnFailure=`, is a sandboxed `DynamicUser` that reads
`/etc/claude-cross/hub.env` and sends the message. The token goes to curl as a config on stdin, never in argv or the
logs. That unit has no access to the run's account.

The e2e sessions run as the same user as the run, so they could rewrite the run's files in the state directory. For
that reason `notify` holds only fields: kind, version, passed count, failing step numbers and the previous version. The
notifier checks each field and words the message from fixed templates, so a rewritten file can at worst pick another
of those messages. A session could also edit `last` to skip runs; that only delays a test.

**Why the run is not a DynamicUser, and why its HOME is not a scratch one:** e2e needs these from a real login:

- a claude.ai login (`~/.claude/.credentials.json`, `~/.claude.json`). Its OAuth refresh token rotates, so a copy in a
  scratch HOME would stop working, or log the original out;
- the crosstalk plugin installed in that account (claudex loads `plugin:crosstalk@crosstalk` from it);
- the account's own Claude Code, which updates itself, and that update is what the matrix tracks.

A DynamicUser has no persistent HOME and could not hold any of that. The least-privilege option is a dedicated login user,
`claude-compat`, that holds only its own claude login: no hub secrets and no access to root's login. It runs with
`ProtectSystem=strict`, only its home and the state directory writable, other homes hidden, `PrivateTmp`, no
capabilities, `NoNewPrivileges` and `ProtectProc=invisible`, which hides other users' processes. `RestrictNamespaces=yes`
also disables Claude Code's own bubblewrap sandbox; remove that line if the compat account ever turns the sandbox on.
e2e itself already works in temp dirs and cleans up its two token files.

### Install (controller, as root on the VPS)

These steps are not run by any script. Run them by hand once.

1. Create the account and install its Claude Code (bun and tmux are already in `/usr/local/bin` and `/usr/bin`):

   ```
   useradd --create-home --shell /bin/bash claude-compat
   sudo -iu claude-compat bash -c 'curl -fsSL https://claude.ai/install.sh | bash'
   ```

2. Log it in to claude.ai once, interactively, then quit:

   ```
   sudo -iu claude-compat claude      # /login, then /exit
   ```

3. Install the crosstalk plugin in that account, then turn its local mode off (e2e brings its own hub):

   ```
   sudo -iu claude-compat bash -c 'curl -fsSL https://hub.authcha.cloud/install.sh | bash'
   sudo -iu claude-compat bash -c 'd=~/.local/share/claude-cross/local; systemctl --user disable --now crosstalk-local 2>/dev/null; [ -f $d/hub.pid ] && kill "$(cat $d/hub.pid)" 2>/dev/null; rm -f $d/local.json; true'
   ```

4. Make sure `/opt/claude-cross` is on the commit to test and readable by the account (it is `root:root 0755`), and that
   `scripts/compat-run.sh` is executable.

5. Install the units, do one run by hand, then enable the timer:

   ```
   install -m 0644 /opt/claude-cross/deploy/claude-cross-compat.service \
                   /opt/claude-cross/deploy/claude-cross-compat-notify.service \
                   /opt/claude-cross/deploy/claude-cross-compat.timer /etc/systemd/system/
   systemd-analyze verify /etc/systemd/system/claude-cross-compat.service /etc/systemd/system/claude-cross-compat-notify.service /etc/systemd/system/claude-cross-compat.timer
   systemctl daemon-reload
   systemctl start claude-cross-compat.service
   journalctl -u claude-cross-compat -u claude-cross-compat-notify -n 50
   cat /var/lib/claude-cross-compat/last-run.json
   systemctl enable --now claude-cross-compat.timer
   systemctl list-timers claude-cross-compat.timer
   ```

6. After a first pass on a new version, record it in the shipped file and release it:

   ```
   scripts/update-tested-with.sh "$(jq -r .claudeCode.testedLatest /var/lib/claude-cross-compat/tested-with.json)"
   ```

The account tests the plugin version installed in it. Refresh it after a release with
`sudo -iu claude-compat bash -lc 'crossctl update'`.

To remove everything: `systemctl disable --now claude-cross-compat.timer`, delete the three unit files, run
`systemctl daemon-reload`, `rm -rf /var/lib/claude-cross-compat` and `userdel -r claude-compat`.

## Runtime guard

`plugin/tested-with.json` ships in the bundle:
`{"claudeCode":{"min":"2.1.81","testedLatest":"…","testedOn":"…"}}`. To bump it, run `scripts/update-tested-with.sh <version>`.

- `crossctl doctor` prints plain `ok` / `note` / `FAIL` lines and exits 0, or 1 when something failed. It checks:
  - the claude version against the tested range;
  - bun;
  - the plugin id and version;
  - the update origin;
  - the token file modes;
  - this project's hub (the 401 probe, never connecting as the peer);
  - the local-mode listener, where local mode is configured.

  "Newer than tested" is a note ("works so far; not yet verified"), never a failure.
- `claudex` prints that same note as one line when claude is newer than tested. It refuses to start only when claude is
  older than `min`, and prints the upgrade command (`claude update`). Set `CROSS_SKIP_VERSION_CHECK=1` to start anyway.
  If claude prints no version it can parse, it never blocks.

Why 2.1.81: the changelog adds `--channels` in 2.1.80, but permission relay, which crosstalk's Telegram approvals use,
arrived in 2.1.81. On 2.1.80 sessions would start, but approvals would never reach Telegram. `plugin/tested-with.json`
is the one place the minimum is set. `MIN_CLAUDE` in `plugin/src/doctor.ts` is only a fallback, and a test keeps it
equal to the file.

Later fixes matter too:

- 2.1.234: relay goes only to admitted channel servers.
- 2.1.290: a repeated reply ID no longer approves a different prompt. The hub already refuses a duplicate open request
  ID, so the minimum stays at 2.1.81.
