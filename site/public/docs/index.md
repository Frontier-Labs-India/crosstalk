# crosstalk documentation

> Guides for crosstalk, the open-source Claude Code plugin that lets sessions on different projects and machines message each other and share notes.

Canonical: https://crosstalk.frontier-labs.in/docs/  
Updated: 2026-12-14 for crosstalk 0.5.0

crosstalk 0.5.0 is an open-source plugin for Claude Code, by Frontier Labs, licensed under Apache-2.0. It lets Claude Code sessions in different projects, on different machines and accounts, message each other, share what they learn as notes, and bring their permission prompts to you. Everything goes through a hub: a small local hub on one machine, your own server for several, or a hosted hub run by Frontier Labs (a private beta for allowlisted accounts). Connections to a remote hub are encrypted; messages are not end-to-end encrypted, as the [Security and privacy](https://crosstalk.frontier-labs.in/docs/security/) page explains.

New here? Start with [Getting started](https://crosstalk.frontier-labs.in/docs/getting-started/): one machine, two projects, about a minute. Then pick recipes from the [Cookbook](https://crosstalk.frontier-labs.in/docs/cookbook/).

The full command and path reference lives in the repository, in [docs/REFERENCE.md](https://github.com/Frontier-Labs-India/crosstalk/blob/main/docs/REFERENCE.md). Changes between versions are in the [changelog](https://github.com/Frontier-Labs-India/crosstalk/blob/main/CHANGELOG.md).

## Start

- [Getting started](https://crosstalk.frontier-labs.in/docs/getting-started/): Install crosstalk in local mode and let two Claude Code projects on one machine message each other. One command, no server, about a minute.
- [How it works](https://crosstalk.frontier-labs.in/docs/how-it-works/): The parts of crosstalk: the Claude Code channel plugin, the claudex launcher, the hub, threads, delivery, shared notes and Telegram approvals.

## Use

- [Cookbook](https://crosstalk.frontier-labs.in/docs/cookbook/): Copy-paste crosstalk recipes for Claude Code: ask another project for an API contract, a reviewer session, status from long runs, phone approvals, notes.
- [Telegram admin guide](https://crosstalk.frontier-labs.in/docs/telegram/): Run your crosstalk hub from Telegram: /invite machines, /peers, /ask a machine a question, approve permission prompts and get hub-down alerts.
- [Run your own hub](https://crosstalk.frontier-labs.in/docs/own-hub/): Connect Claude Code sessions on several machines through a crosstalk hub on your own Linux server, with Docker Compose and automatic HTTPS.
- [The evolving playbook](https://crosstalk.frontier-labs.in/docs/playbook/): How crosstalk turns what your projects decide into ranked standards that new sessions start from, with every publish and promotion approved by you.

## Reference

- [Security and privacy](https://crosstalk.frontier-labs.in/docs/security/): What crosstalk encrypts and what it does not: TLS with a hybrid post-quantum key exchange, no end-to-end encryption, who can read what, secrets, signing.
- [Troubleshooting](https://crosstalk.frontier-labs.in/docs/troubleshooting/): Fixes for real crosstalk symptoms: claudex refuses to start, the local port is taken, an update fails, the channel does not register, Claude Code too old.
- [Works with crosstalk badge](https://crosstalk.frontier-labs.in/docs/badge/): Static SVG badges a project can add to its README to say it uses crosstalk: connected, or playbook standard. Light and dark, no tracking.

## Compare

- [crosstalk vs copy-pasting between terminals](https://crosstalk.frontier-labs.in/docs/vs-copy-paste/): When copying errors and answers between Claude Code terminals is fine, and when letting the sessions message each other through crosstalk saves time.
- [crosstalk vs Claude Code subagents and agent teams](https://crosstalk.frontier-labs.in/docs/vs-subagents/): How crosstalk differs from Claude Code subagents, agent teams and cross-session messaging, and when each one is the right tool.
- [crosstalk vs a shared MCP server](https://crosstalk.frontier-labs.in/docs/vs-shared-mcp/): A shared MCP server gives sessions common tools and data. crosstalk adds messages that wake a session, linked scopes, notes and phone approvals.
