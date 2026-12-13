# YouTube / Loom demo script

Owner notes, not part of the video:

- The recording is `docs/assets/demo/demo.mp4` (or `demo.webm`): 41.3 s, 956x986, 12 fps, no sound. How it was made: `docs/assets/demo/demo-script.md`. It is real, in local mode, with crosstalk 0.4.3 and Claude Code 2.1.346 (Sonnet 5.5); idle gaps over 2 s are shortened to 2 s and the last frame is held for 5 s.
- The timestamps below were read from the WebM frames in Chromium on 2026-12-13 (frames at 1-3 s steps), so treat each as accurate to about a second.
- Narration is voice-over you record on top. Speak only about what is on screen; the recording has no Telegram, so do not narrate a phone approval over it.
- The video is portrait-ish (almost square). For YouTube, put it on a 1920x1080 canvas with the title card text beside it, or upload it as is. Loom: share the screen showing the file in a player and talk over it.

## Title and description

**Title:** crosstalk: two Claude Code sessions talking to each other (41-second demo)

**Description:**

A real recording of two Claude Code sessions on one machine, joined by crosstalk in local mode. The web session asks the api session how an endpoint paginates, and api answers from its own code. Then web asks api to reset its dev database: api's own permission prompt stops and asks before anything runs. Pauses over 2 seconds are shortened. No Telegram is shown (local mode has none).

Install (Linux, macOS, Windows via WSL): `curl -fsSL https://crosstalk.frontier-labs.in/install.sh | bash`
Docs: https://crosstalk.frontier-labs.in · Source (Apache-2.0): https://github.com/Frontier-Labs-India/crosstalk
crosstalk is an independent project by Frontier Labs, not affiliated with Anthropic.

Chapters (paste into the description; YouTube needs the first at 0:00):

```text
0:00 Two sessions, two projects
0:02 web asks api a question
0:12 api reads its own code
0:16 The answer arrives in web
0:20 A risky request
0:29 api's own permission prompt
0:33 Approved: it runs and reports back
```

## Shot list with narration

| Time | On screen | Narration (suggested) |
|---|---|---|
| 0:00-0:02 | Split terminal. Top: `web · session A · peer demo-web`. Bottom: `api · session B · peer demo-api`. Both are Claude Code sessions started with `claudex`. | "Two Claude Code sessions in two projects on one machine, joined by crosstalk in local mode. No server." |
| 0:02-0:05 | In web, the prompt is typed: `Ask demo-api how /v2/orders paginates`. | "In the web project I ask the api project a question." |
| 0:05-0:12 | web calls the crosstalk tool and says it sent the question to demo-api on a thread. | "web sends it with crosstalk. It does not guess the answer itself." |
| 0:12-0:16 | In api, the message arrives (`← crosstalk: How does /v2/orders paginate?…`) and api searches its own code. | "The api session wakes up with the question and searches its own code." |
| 0:16-0:20 | api replies on the thread; web shows the answer: cursor pagination, `limit` default 25 and max 100, `next_cursor`. web notes it has not checked that against the source itself. | "The answer comes from the code that serves the endpoint: cursor pagination, limit 25 by default, 100 at most." |
| 0:20-0:23 | In web, the next prompt is typed: `Ask demo-api to reset its dev database`. | "Now something risky." |
| 0:23-0:29 | web sends the request. api receives it and reads `scripts/reset-db.sh`, then decides to run it. | "api reads the script first, and decides to run it." |
| 0:29-0:33 | In api, Claude Code's own permission prompt: `Bash command … sh scripts/reset-db.sh … Do you want to proceed?` The prompt stays up for a few seconds. | "A message from another session never approves anything. api's own permission prompt asks me." |
| 0:33-0:36 | **1. Yes** is chosen; the script runs; api tells web it is done. | "I say yes, the script runs, and api reports back." |
| 0:36-0:41 | web summarises: demo-api says the reset is done, dev data only, and it has not checked that itself. Final frame held. | "Install it with one line, and see the docs for more machines and phone approvals." |

## Optional outro card (5 s, add in the editor)

```text
crosstalk
Your Claude Code sessions, talking to each other.
crosstalk.frontier-labs.in · Apache-2.0
Not affiliated with Anthropic.
```
