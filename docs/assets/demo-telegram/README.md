# Telegram demo: owner's steps

This kit records a real phone video of crosstalk's Telegram side. `run.sh` starts a private scratch hub on this machine with a **throwaway bot**. It enrols two real `claudex` sessions as peers `web` and `api`, then types the scripted prompts into them. Your terminal tells you when to act on the phone. The kit never reads or changes your real hub's files, database or service. Your real bot stays untouched **only if the bot file holds a throwaway bot**. Starting the scratch hub on your real bot's token would steal that bot's updates, approval taps included. The kit tries to stop that: it refuses a bot already named "crosstalk", asks you to retype the bot's username, and stops the scratch hub within about half a second if Telegram reports a second poller. Those checks limit the damage; they cannot prevent it.

The raw take runs a few minutes, because the phone sits idle while the sessions work. After cutting, about 45 seconds are left:

1. You send `/start` and the bot's menu appears.
2. `web` asks `api` a question. You send `/peers` and both show 🟢.
3. `web` asks `api` to run `sh scripts/reset-db.sh`. A 🔐 approval card arrives. You tap **Allow** and the script runs.
4. You send `/invite`, reply `laptop`, and the **📋 Copy installer** button appears.

The playbook scene (staging a record, then `/candidates`) is left out. A real session does not stage records the same way every time, so it cannot be scripted reliably.

## 1. Prepare (once)

1. **Make a throwaway bot.** In Telegram, open @BotFather, send `/newbot`, and pick any name and username (for example `ct_demo_<something>_bot`). Copy the token. Do **not** use your real crosstalk bot, and do not copy your hub's env file. When the scratch hub starts, it renames the bot to "crosstalk" and sets its menu and description. The kit refuses a bot that is already named "crosstalk", since that usually means your real hub's bot. The exception is the demo bot you confirmed on an earlier run: its username is kept in `~/.crosstalk-demo/known-bot`, so re-takes need no flag. `--reuse-bot` exists for the rare remaining case.
2. **Get your numeric Telegram id**, for example from @userinfobot.
3. **Write both into a private file** on the machine where you run `claudex`. Use an editor, not `echo` or a heredoc, so the token stays out of your shell history:

   ```sh
   mkdir -p -m 700 ~/.crosstalk-demo
   (umask 077; touch ~/.crosstalk-demo/bot.env); chmod 600 ~/.crosstalk-demo/bot.env
   nano ~/.crosstalk-demo/bot.env
   ```

   Put in two lines:

   ```text
   TG_BOT_TOKEN=<token from BotFather>
   TG_OWNER_ID=<your numeric id>
   ```

   The file may hold only these two lines and comments, and its directory must be yours and private (mode 700). To keep your id in another 0600 file, leave it out here and pass `--owner-file <path>`. The scripts never print the token or the id. `run.sh` reads the file once, checks those bytes, and writes them to a 0600 copy in the 0700 scratch directory. bun loads that copy into the hub's environment, so neither value appears in a command line, a log or the repository. The copy is deleted as soon as the hub has started, because bun has already read it and a re-take never restarts the hub.
4. **Check the machine has** bun, tmux and curl, crosstalk 0.5.x installed (`~/.local/share/claude-cross`), and a logged-in Claude Code. If `~/.claude/channels/cross/web.env` or `api.env` already exists (real peers with those names), the script refuses to run, so rename or move them first.
5. **Rehearse.** This starts nothing and reads no file:

   ```sh
   bash docs/assets/demo-telegram/run.sh --rehearse
   ```
6. **Dry run with real sessions, without the bot** (recommended once). It starts the scratch hub with Telegram replaced by the hub's fake mode, plus the two real `claudex` sessions, and runs the whole director:

   ```sh
   bash docs/assets/demo-telegram/run.sh --fake-telegram
   ```

   In a second terminal, attach to the sessions with the command the script prints, but without `-r`. At `TAP ALLOW NOW`, the approval card shows up as a JSON line in `<dir>/hub.log`. Press `1` in the `api` pane to allow, or wait for the timeout to check that the request gets denied. At the owner cues, just press Enter. Then run `cleanup.sh`. This dry run checks the session dialogs, the screen markers the director waits for, and the deny-on-timeout. None of these could be tested without your Claude Code login.

## 2. Phone settings for a clean recording

- Turn on Do Not Disturb or Focus, and allow no exceptions.
- Hide notification previews. Close other chats so no badge counters show.
- Turn off predictive text (the keyboard's suggestion strip). Otherwise it can show personal words while you type `/start` or `laptop`. Tapping the bot's menu buttons avoids the keyboard. Type nothing in any chat but the bot's.
- Use the built-in screen recorder (iPhone: Control Centre; Android: Quick Settings > Screen record) with the microphone **off**.
- Pick one theme, light or dark, and keep it. Set Telegram to English, with the default text size.
- Open the throwaway bot's chat. Clear the chat history so the recording starts empty.
- Charge the phone to more than 50% so no low-battery banner appears. The status bar is cropped off later anyway.

## 3. Record

```sh
bash docs/assets/demo-telegram/run.sh
```

1. The script checks the bot file. It shows the bot's @username, and you type the username again to confirm it is the throwaway bot.
2. It starts the scratch hub (`127.0.0.1`, port 47996 or the next free one, in `/var/tmp/ct-demo-tg-<random>`). It enrols `web` and `api` with Telegram off, so no "joined" messages reach your phone, then restarts the hub with Telegram on. Then it starts the two sessions. This takes about a minute.
3. Then the cues appear on the terminal in yellow bars, with a beep:
   - `START THE PHONE SCREEN RECORDING NOW`: press Enter when you are recording.
   - `ON THE PHONE: open @… and send /start`: press Enter once the menu shows.
   - The script types the question into `web`. Then `ON THE PHONE: send /peers`: press Enter when 🟢 web and 🟢 api show.
   - The script asks `api` to reset its database. When the card is on your phone you see **`TAP ALLOW NOW`**. You have 60 seconds (`--allow-timeout N` changes this). If you do not tap in time, the script denies the request in the terminal.
   - `ON THE PHONE: send /invite, reply laptop`: tap **📋 Copy installer**, then press Enter.
   - `CUT`: stop the phone recording.

To watch the sessions while you record, run `tmux -S /var/tmp/ct-demo-tg-<random>/tmux.sock attach -r -t demo` in a second terminal. The script prints the exact command.

To re-take one scene, run `bash docs/assets/demo-telegram/run.sh --step a` (or `b`, `c`, `d`). It reuses the running hub and sessions. If the hub reports that Telegram refused polling (409), another program is polling that bot, maybe your real hub. The script stops the scratch hub within about half a second, and the next cue says STOPPED.

The `/invite` line on the phone shows `http://127.0.0.1:<port>/install.sh` and a one-time code. The code works only on this scratch hub, and dies with it.

**If something goes wrong:**

- The bot does not answer `/start`: `TG_OWNER_ID` is probably not your id. The bot ignores everyone else and does not reply. Check the id with @userinfobot, run `cleanup.sh`, fix the file and start again.
- Nothing happens after the question: look at the sessions with the tmux command, and at `<dir>/hub.log`.

## 4. Stop and clean up

```sh
bash docs/assets/demo-telegram/cleanup.sh
```

This stops the scratch hub and the tmux sessions, removes the two peer files it created and the two demo transcripts, and deletes the scratch directory.

Claude Code itself keeps a few traces in your real `~/.claude` that `cleanup.sh` does not touch, because live sessions rewrite those files:

- trust entries for the two demo project paths in `~/.claude.json`;
- the scripted prompts in `~/.claude/history.jsonl`.

They hold no token. Remove them by hand if you like. The sessions run with `CROSS_LEARN=0`, so the plugin's end-of-session "learn" prompt never starts unscripted work during the take. Afterwards you can delete the throwaway bot in @BotFather (`/deletebot`) and `~/.crosstalk-demo/bot.env`.

## 5. Move the video

Copy the recording from the phone to a computer (AirDrop, USB or a cloud drive). Then copy it to wherever you run `post.sh`, for example into a private folder in your home: `ssh <you>@<your-server> 'mkdir -m 700 ~/telegram-take'`, then `scp take.mp4 <you>@<your-server>:telegram-take/`. Keep it out of the repository and out of shared folders such as `/tmp`.

## 6. Post-production

Needs ffmpeg (`apt install ffmpeg`, `brew install ffmpeg`, or set `FFMPEG=/path/to/ffmpeg`).

1. Find the crop and blur boxes on one frame. Red boxes show what will be blurred:

   ```sh
   bash docs/assets/demo-telegram/post.sh take.mp4 --preset iphone --preview 5 --out ~/telegram-take/out
   ```

   The presets assume a portrait screen recording. `iphone` crops off the top 6.5% (status bar) and the bottom 4% (home bar), then blurs the chat header (bot avatar and name, top 8.5%). `android` crops 4.5% at the top and 4% at the bottom, then blurs the top 7.5%. To adjust, measure a box on the preview in pixels and divide by the image width or height. Then pass `--crop X,Y,W,H` (on the original frame) and `--blur X,Y,W,H` (on the cropped frame, and you can give it more than once) instead of the preset, or after it to add boxes. Example: `--blur 0.2,0.55,0.8,0.05` blurs a strip in the lower middle. For codes and names (the `/invite` line, a code you typed), use `--fill X,Y,W,H` instead. It draws a solid black box, because blurred text in a known font can sometimes be read back.
2. Render. `--trim START,END` keeps a range, in seconds. Repeat it to keep each scene and cut the waits between them. The times in `captions.srt` are placeholders that follow the cue order and are counted on the cut result, so edit them to fit your take, or leave the file out:

   ```sh
   bash docs/assets/demo-telegram/post.sh take.mp4 --preset iphone --trim 2,10 --trim 31,42 --trim 70,88 --trim 95,105 \
     --captions docs/assets/demo-telegram/captions.srt --poster-at 20 --out ~/telegram-take/out
   ```

   This writes into `--out`. If the folder exists, it must be yours, already mode 700, not a symlink and not reached through one; `post.sh` refuses it otherwise and never changes its mode. A folder that does not exist yet is created with mode 700. Without `--out`, every run makes a new private folder (`/var/tmp/telegram-demo-XXXXXX`) and prints its path. The files are written under temporary names and renamed into place once all four are done: `telegram-demo.mp4` (H.264, faststart), `telegram-demo.webm`, `telegram-demo.gif` (1.5 MB at most) and `telegram-demo-poster.png`. The output has no audio and no metadata: GPS and location tags, make, model and creation time are all dropped. The same input and options always give the same files. The script refuses to write over its input. If `--poster-at` falls past the end of the cut clip, it stops with an error.
3. **Check for leaks before you publish anything:**

   ```sh
   bash docs/assets/demo-telegram/post.sh --check ~/telegram-take/out/telegram-demo.mp4
   ```

   It prints the tags and streams. It fails on any tag outside a short allowlist, or on an allowed tag whose value has the wrong form. The allowlist is: brand fields of their usual form, `handler_name: VideoHandler`, a bare `Lavf`/`Lavc` encoder and a plain duration. It also fails on anything but a single video stream, and on XMP in an MP4 or MOV. It also writes contact sheets, one frame per second, into a fresh temporary directory (never into the repository) and prints the path. Open every sheet and look for names, phone numbers, other chats, notification banners and codes. A banner shorter than a second can fall between frames, so also watch the MP4 once at full size. Run `--check` on the WebM, the GIF and the poster too.

   `--check` sees only what ffmpeg shows. It cannot see PNG text chunks, unknown MP4 boxes or bytes appended after the media data. It is reliable for the files `post.sh` writes, which are re-encoded and carry none of these. So publish only `post.sh` outputs, never the phone's file or one edited elsewhere.
4. To put the result in the README and on the landing page, see `site-snippet.md`.

## What the scripts refuse

- `run.sh` refuses a bot file that is missing, is a symlink, is not yours, is not mode 0600, lives under `/etc` (including `/etc/claude-cross`), or holds any line other than the two settings and comments. It also refuses the crosstalk default ports, a second setup while one is running, and existing `web`/`api` peer files.
- The hub starts with a clean environment and its database in the scratch directory, listens on `127.0.0.1` only, and has `HUB_PUBLIC_URL` set to localhost. It talks to Telegram by long polling, which is outbound only, so it needs no webhook and no open port.
- `cleanup.sh` acts only on a `ct-demo-tg-*` directory directly inside `/var/tmp` or `/tmp` (no deeper) that is yours and private, and reached through no symlink. It kills only a process whose command line runs the hub and whose environment carries this run's database and marker. It deletes only `web.env`/`api.env` files that point at this run's port, and it never follows symlinks.
- `bash docs/assets/demo-telegram/test.sh` checks these guards with the hub's fake Telegram mode, a fake `getMe` on loopback and fake sessions. It needs no bot, no phone and no network. It does not cover:
  - real Telegram: polling, the approval card, the 409 watchdog against a real second poller;
  - real `claudex` sessions (`--fake-telegram` is for those);
  - macOS.

  Without ffmpeg it skips the post.sh checks and says so in its last line.
