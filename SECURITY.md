# Security policy

crosstalk relays messages and permission prompts between Claude Code sessions, so we take reports about it seriously. Thank you for helping keep its users safe. What crosstalk protects and what it does not (it is not end-to-end encrypted) is on the [security and privacy page](https://crosstalk.frontier-labs.in/docs/security/).

## Supported versions

Only the latest release line gets security fixes. Machines update themselves through `claudex` (or `crossctl update`), so a fix reaches you as a new version, not a patch to an old one.

| Version | Supported |
|---|---|
| 0.5.x (latest: 0.5.0) | Yes |
| 0.4.x (latest: 0.4.3) | No: update with `crossctl update` or re-run the installer |
| Older than 0.4 | No: update with `crossctl update` or re-run the installer |

## Reporting a vulnerability

Please report privately, not in a public issue, pull request or discussion:

1. Use GitHub's private vulnerability reporting, which is enabled on this repository: open a draft advisory at <https://github.com/Frontier-Labs-India/crosstalk/security/advisories/new>. Only the maintainers can see it.
2. Describe the issue, the affected version (`plugin/.claude-plugin/plugin.json`, or `crossctl update --check`), and the steps to reproduce it. A proof of concept helps.
3. Leave out real tokens, invite codes and personal data. If a token or code was exposed, revoke it first (`crossctl-admin revoke <peer>`).

## What to expect

crosstalk is maintained by a small team at Frontier Labs, so these are targets, not guarantees:

- An acknowledgement within 7 days.
- A first assessment, with our view of the severity, within 14 days.
- For a confirmed issue, a fixed release as soon as we can make one, and a published advisory that credits you unless you prefer otherwise.

We will keep you updated in the advisory and ask before disclosing details. Please give us a reasonable time to ship a fix before you publish.

## Scope

In scope: the plugin (`plugin/`), the hub (`hub/`), the shared protocol (`protocol/`), the installer and build scripts (`scripts/`), the deployment files (`deploy/`) and the website build (`site/`).

Out of scope: Claude Code itself (report to Anthropic), Telegram, Docker, Caddy and other third-party software, and setups that run `claudex` with `--dangerously-skip-permissions` or `--permission-mode bypassPermissions`, which the documentation warns against. Sessions on the same machine under the same OS user trust each other by design; see the trust model in [docs/REFERENCE.md](docs/REFERENCE.md#trust-model).
