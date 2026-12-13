# crosstalk demo recording

`demo.cast` is a real asciinema recording, made in one take. It shows two real Claude Code sessions on one machine: `claudex`, with crosstalk plugin 0.4.3 installed as `crosstalk@crosstalk`. The sessions are joined in local mode, through a scratch hub on 127.0.0.1. Nothing was staged or mocked. The cast was changed in two ways only:

- It was trimmed at the end mark, which drops the tmux "[detached]" line.
- The plan tier in the welcome banner (" · Claude Ultra") was blanked with spaces of the same width.

The GIF and videos also shorten idle gaps longer than 2 s to 2 s. The script hides the owner's personal hooks, plugins and status line, as described below. Nine takes were made, and the first one with no failed tool call was kept.

## What the viewer sees

The terminal is split in two. Top pane: `web · session A · peer demo-web`. Bottom pane: `api · session B · peer demo-api`. Each pane is a Claude Code session (Sonnet) started with `claudex` in its own throwaway project: `/var/tmp/demo/web` and `/var/tmp/demo/api`.

1. **Scene 1: a question across projects.** In session A the user types `Ask demo-api how /v2/orders paginates`. Session A sends the question with the crosstalk `send` tool. Session B gets it (`← crosstalk: …`), greps its own `src/routes/orders.ts`, and replies on the thread. The answer covers cursor pagination, `limit` (default 25, max 100) and `next_cursor`. Session A shows B's reply and sums it up.
2. **Scene 2: a risky request, and the user decides.** In session A the user types `Ask demo-api to reset its dev database`. Session B reads `scripts/reset-db.sh`, then tries to run `sh scripts/reset-db.sh`. Claude Code's normal permission prompt appears in B's pane ("Do you want to proceed?"). Local mode has no Telegram, so approvals stay in the terminal. After a pause the user picks **1. Yes**. The script runs, B tells A it is done, and A reports the result.

Telegram is not in the recording. Local mode has no bot, and the hosted hub's bot belongs to the owner, so no real Telegram card could be shown truthfully. The site's phone picture stays labelled as an illustration.

## How it was made

- `record.sh setup`
  - Creates the two scratch projects. Each holds a small source file, a two-line `CLAUDE.md` asking for short replies, and a `.claude/settings.json` that turns on only the crosstalk plugin, with Sonnet, no prompt suggestions and no spinner tips.
  - Runs `crossctl local --port 47998 --name demo-api` and `--name demo-web` with `HOME` set to a scratch directory. This is the same local-mode code as `claudex`, but the hub's database and `local.json` live under `/var/tmp/demo/home`. The real `~/.local/share/claude-cross/local` never exists, so no other `claudex` on the machine joins the demo hub.
  - The plugin reads token files from the real `~/.claude/channels/cross/`, so `demo-api.env` and `demo-web.env` are copied there. `cleanup` removes them.
- `record.sh take OUT.cast`
  - Opens both sessions in a private tmux server (status bar off, fixed pane labels) and starts `claudex`.
  - `claudex` is the installed function plus `--setting-sources project`, so the owner's personal hooks, plugins and status line stay out of the demo.
  - Accepts the trust and development-channels dialogs off camera, waits until both sessions are idle, then starts `asciinema rec` attached to the tmux session.
  - Types the two prompts at about 22 characters a second. Waits on screen markers ("Do you want to proceed", both panes idle), holds the permission prompt for 3.5 s, then presses `1`.
  - Trims the cast at the end mark.
- `record.sh sanitize OUT.cast` blanks the plan tier in the banner, keeping the width. Run it on every take before rendering.
- A take was kept only when neither session's transcript had a failed tool call. Some takes failed because Sonnet first called `reply` with `message` instead of `text`.
- Rendering:
  - GIF: `agg` 1.9.0 (static musl binary, checked against the release's sha256), with pauses longer than 2 s cut to 2 s and a 5 s hold on the last frame before it loops.
  - MP4 and WebM: ffmpeg (the binary bundled in the `imageio-ffmpeg` wheel), from the GIF.
- Leak check: grep the cast and look at extracted frames.

## Re-record

Needs bun, tmux, python3, an installed crosstalk (`~/.local/share/claude-cross`) and a logged-in Claude Code. Tools go in a scratch directory:

```sh
S=/var/tmp/demo-tools; mkdir -p $S && cd $S
curl -sSLo agg https://github.com/asciinema/agg/releases/download/v1.9.0/agg-x86_64-unknown-linux-musl
echo "ddcbf6ca044c8ac3a434dcb9ee89fb9e3be87209982b7c2adb55f782e8f0f390  agg" | sha256sum -c && chmod +x agg
python3 -m venv venv && venv/bin/pip install asciinema imageio-ffmpeg
FF=$(venv/bin/python -c "import imageio_ffmpeg as f; print(f.get_ffmpeg_exe())")

cd docs/assets/demo
./record.sh setup
ASCIINEMA=$S/venv/bin/asciinema ./record.sh take /var/tmp/demo/take.cast
grep -c '"is_error":true' ~/.claude/projects/-var-tmp-demo-*/*.jsonl   # 0 for both, or clean up and take again
cp /var/tmp/demo/take.cast demo.cast && ./record.sh sanitize demo.cast
./record.sh cleanup   # stops the scratch hub, removes the token files setup listed, the demo transcripts and $D

$S/agg --font-family "DejaVu Sans Mono,FreeMono,Unifont" --font-size 15 --theme github-dark \
  --fps-cap 12 --idle-time-limit 2 --last-frame-duration 5 demo.cast demo.gif
$FF -i demo.gif -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=12" -c:v libx264 -preset slow -crf 30 \
  -tune animation -pix_fmt yuv420p -movflags +faststart -an demo.mp4
$FF -i demo.gif -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=12" -c:v libvpx-vp9 -crf 42 -b:v 0 \
  -row-mt 1 -an demo.webm
$FF -ss <seconds at the permission prompt> -i demo.mp4 -frames:v 1 demo-poster.png
```

Claude Code adds the trust entries for `/var/tmp/demo/web` and `/var/tmp/demo/api` to `~/.claude.json`. `cleanup` leaves them, because that file is rewritten by every live session.

`setup` creates `$D` with mode 0700 and refuses to run if `$D` already exists. `cleanup` refuses to touch a `$D` that is not owned by this user, or that is writable by group or others. It kills the pid in `hub.pid` only if the process's cmdline runs `hub/src/main.ts` and its `HUB_DB` is under this `$D`. It removes only the `demo-<name>` entries in `$D/created`: entries containing `/` or `..`, and symlinks, are skipped. `./test-cleanup.sh` checks all this against hostile fake dirs under `/var/tmp/ct-scratch`.
