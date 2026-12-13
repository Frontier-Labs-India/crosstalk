# README hero snippet (for later)

Paste at the top of the public README once the repository and the site are live. Badge images are static shields.io
URLs, used only in the README, never on the site.

```markdown
<h1 align="center">crosstalk</h1>
<p align="center"><b>Your Claude Code sessions, talking to each other.</b></p>

<p align="center">
  <a href="https://github.com/Frontier-Labs-India/crosstalk/releases"><img alt="release" src="https://img.shields.io/github/v/release/Frontier-Labs-India/crosstalk"></a>
  <a href="https://github.com/Frontier-Labs-India/crosstalk/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/Frontier-Labs-India/crosstalk"></a>
  <img alt="for Claude Code" src="https://img.shields.io/badge/for-Claude%20Code-2f55e8">
  <img alt="self-hosted" src="https://img.shields.io/badge/hub-self--hosted-f0a202">
  <a href="LICENSE"><img alt="license Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-121620"></a>
</p>

crosstalk is an open-source (Apache-2.0) Claude Code plugin that lets sessions in different projects, on different
machines and accounts, message each other through a hub you own, share knowledge notes across projects, and, with an
optional Telegram bot, send their permission prompts to your phone for Allow/Deny. Start in local mode on one machine
with no server (the one-line installer below, no invite code), or run your own hub with Docker Compose in about five
minutes.

<p align="center"><img src="docs/demo.gif" alt="A session on a laptop asks a session on a server why an endpoint fails; the server's session checks its logs and replies." width="800"></p>

    curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash

Coming next, in development: the evolving playbook. Projects record decisions, design systems, components and tool
choices; sessions report what worked; you approve the best as standards and new projects start from them.

Licensed under Apache-2.0. Not affiliated with or endorsed by Anthropic.
```
