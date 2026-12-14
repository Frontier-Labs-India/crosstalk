# Launch checklist

Order of operations for the crosstalk launch content in this folder. Nothing in this folder has been posted, published, submitted or sent. Every step marked **Owner** needs your own account, consent or judgement and must not be done by an agent.

## The kit

| File | What it is |
|---|---|
| `devto-article.md` | dev.to article, about 1,100 words, commands checked against the repository |
| `video-script.md` | YouTube / Loom title, description, chapters and narration matched to `docs/assets/demo/demo.mp4` |
| `product-hunt.md` | Tagline, description, gallery list and the maker's first comment |
| `show-hn.md` | Show HN title and text, including the comparison with Claude Code's built-in cross-session messaging |
| `social-thread.md` | X thread (7 posts, each under 280 characters) and a LinkedIn post |
| `reddit-claudeai.md` | r/ClaudeAI post |

Shareable media in the repository: the demo (`docs/assets/demo/`: MP4, WebM, GIF, PNG and WebP posters), the social card `site/public/og.png`, one share card per docs page and per cookbook recipe (`site/public/assets/cards/`, made by `scripts/render-share.mjs`), and the "Works with crosstalk" badges (`docs/assets/badges/`, explained at `/docs/badge/`).

## 0. Before anything goes out

1. **Release status: settled.** 0.5.0 is released and live on the hub, the plugin and the site (2026-12-13). The CHANGELOG, README and `llms.txt` agree. Re-check the playbook wording in the drafts against `docs/REFERENCE.md` on posting day. The badge page (`site/docs/badge.md`) and the README badge section still say the playbook badge waits for 0.5.0: update them.
2. **Owner: check the name.** An unrelated project is also called Crosstalk (`create-crosstalk` on npm, noted in `docs/SUBMISSION.md`). Search Product Hunt, dev.to and HN for it, and use "crosstalk by Frontier Labs" wherever a clash could confuse people.
3. Re-read https://code.claude.com/docs/en/cross-session-messaging. The Show HN, Reddit, dev.to and Product Hunt texts describe it as read on 2026-12-13 (v2.1.224+, a local socket on one machine, Anthropic's servers through Remote Control across machines, a claude.ai sign-in for other machines). Update the drafts if it has changed.

## 1. Make the URLs in the drafts real

Several drafts link to files that exist only after the next public export and site push:

- `https://crosstalk.frontier-labs.in/assets/demo/demo-poster.webp` and the demo video on the landing page
- `https://crosstalk.frontier-labs.in/badges/crosstalk-*.svg` and `https://crosstalk.frontier-labs.in/docs/badge/`
- `https://crosstalk.frontier-labs.in/assets/cards/*.png` (each docs page's `og:image`)
- the README's demo poster, GIF and badge section on the public repository

Steps:

1. Merge this branch to master. Run `bun test` and `bun site/build.mjs --check`.
2. Sync the public repository with the usual export flow (it scans for private data first). **Owner approval** if this is a new outward action under your standing rules.
3. Site: from a clean checkout of the public repository, `bun site/build.mjs`, copy `site/public/.` into the crosstalk-site clone (keep `CNAME`, `.nojekyll`), commit as Frontier Labs, push.
4. Check each URL above returns 200, and that the landing page video plays.
5. **Owner:** paste a docs URL (for example `/docs/cookbook/`) into a private post preview on X or LinkedIn and confirm the share card shows.
6. **Owner (still pending from the launch):** upload `docs/assets/social-preview.png` in the public repository's settings.

## 2. Listings that do not need an audience

1. **Owner:** get crosstalk listed on Glama (needed for `punkpeye/awesome-mcp-servers`), then add its badge or link to the README.
2. **Owner:** open the low-friction awesome-list PRs from the awesome-list kit (kept in the dev repository's internal docs, not in the public export): TensorBlock first, then ai-for-developers (optional), then punkpeye once the Glama backlink exists. One list per PR, from your own GitHub account.
3. **Owner (optional): record the real Telegram demo** with the kit in `docs/assets/demo-telegram/`. Make a throwaway bot in @BotFather and put its token and your numeric id in `~/.crosstalk-demo/bot.env` (mode 0600). Rehearse with `run.sh --rehearse`, then film your phone while `run.sh` runs and follow the cues on the terminal (`TAP ALLOW NOW`). Clean up with `cleanup.sh`, process the clip with `post.sh`, and check it with `post.sh --check`. The kit's `README.md` has every step, and `site-snippet.md` has the README and landing page wiring with the honest caption. Until then, keep the site's phone picture labelled as an illustration.
4. **Owner:** upload the demo to YouTube (`video-script.md` has the title, description and chapters). The dev.to and Product Hunt pages can then embed it.

## 3. Posting (all Owner)

Suggested order, one main channel per day so you can answer comments:

1. **dev.to article** (`devto-article.md`). Upload the GIF or the YouTube link rather than hotlinking the site.
2. **Show HN** (`show-hn.md`) on a weekday, when you can stay for the first few hours. Link the site; the repository link is in the text.
3. **X thread and LinkedIn** (`social-thread.md`) the same day as Show HN or the day after, with the video attached natively.
4. **r/ClaudeAI** (`reddit-claudeai.md`) a day later, after reading the subreddit's current self-promotion rules.
5. **Product Hunt** (`product-hunt.md`) on its own day, with the gallery prepared in advance.
6. **hesreallyhim/awesome-claude-code** on or after 2026-12-27 (14 days after the first commit), through the web issue form, written by you (the list refuses machine-written recommendations).

## Rules for every post

- No vote or star requests in public channels (HN and Product Hunt penalise them).
- No numbers you cannot show: no user counts, no star counts, no testimonials. The repository is new.
- Say "independent project by Frontier Labs, not affiliated with Anthropic" wherever Claude or Claude Code is named prominently.
- The demo is local mode with no Telegram. Never caption it as a Telegram approval. The phone pictures on the site are illustrations.
- Never post the hub address of your own server, invite codes, tokens or screenshots of the Telegram admin chat.

## After launch

- Answer issues and Discussions; note recurring questions for the FAQ and the cookbook.
- When a docs page changes, re-run `PLAYWRIGHT=… node scripts/render-share.mjs` so its card matches (`bun site/build.mjs --check` fails if a card is missing, not if it is stale).
- Revisit the "later" lists in the awesome-list kit once the repository has some history and outside use.
