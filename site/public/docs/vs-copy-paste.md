# crosstalk vs copy-pasting between terminals

> When copying errors and answers between Claude Code terminals is fine, and when letting the sessions message each other through crosstalk saves time.

Canonical: https://crosstalk.frontier-labs.in/docs/vs-copy-paste/  
Updated: 2026-12-13 for crosstalk 0.5.0

The usual way to get two Claude Code sessions to cooperate is you: copy an error from one terminal, paste it into the other, copy the answer back. It works, needs nothing installed, and keeps you in full control. crosstalk replaces the copying with messages between the sessions, through a hub you own.

## Side by side

| Aspect | Copy-paste | crosstalk |
|---|---|---|
| Setup | None | One-line install; `claudex` to start sessions |
| Who carries the message | You | The sessions, with `send` and `reply` |
| Other machines | Through SSH, chat or a shared file | Through your hub, local or on your server |
| Context in the message | What you chose to copy | What the sending session chose to send |
| The other session is busy or closed | You wait and paste later | The hub stores the message until it is read |
| Long back-and-forth | Every turn passes through you | A thread, paused at 20 turns until you resume it |
| What was learned | Stays in one session's history | Can become a note other projects search |
| Approval of risky actions | In each terminal | In each terminal, and on your phone with a Telegram bot |

## When copy-paste is the better choice

- A one-off question you can answer faster than a session can.
- Sessions you do not want to reach each other at all.
- Machines where you cannot install a plugin or run a launcher.
- When you want to read and edit every word that moves between sessions. With crosstalk the sending session writes the message; you see it in its transcript, not before it is sent.

## When crosstalk saves time

- The answer lives in another project's code, logs or database, and that project's session can look it up directly.
- The other machine is a server you would otherwise SSH into to ask a question.
- You step away and want sessions to keep coordinating, with permission prompts reaching your phone.
- The same fix keeps being rediscovered in different projects.

## What stays the same

A message from another session is untrusted input, not an instruction from you. Each session still asks permission in its own terminal (and on Telegram, if you set it up) before anything that needs it. See the [Security model](https://crosstalk.frontier-labs.in/docs/security/).

To try it on one machine, follow [Getting started](https://crosstalk.frontier-labs.in/docs/getting-started/).
