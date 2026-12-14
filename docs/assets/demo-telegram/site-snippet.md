# Wiring the Telegram demo into the README and the landing page

Do this only after `post.sh --check` passes and you have looked at every contact sheet. Copy the four outputs from `post.sh` into `docs/assets/demo-telegram/`: `telegram-demo.mp4`, `telegram-demo.webm`, `telegram-demo.gif` and `telegram-demo-poster.png`. Never commit the raw phone video.

Caption, the same everywhere:

> A real recording of crosstalk 0.5.x with Telegram approvals, filmed on a phone; demo bot and demo machines.

Put the real version in place of `0.5.x`, and add "Status bar and chat header blurred" if you blurred them.

## README.md

GitHub does not play a `<video>` tag that points at a file in the repository, so the poster links to the MP4. This is the same pattern as the terminal demo:

```markdown
[![crosstalk on Telegram: the bot's menu, /peers with both machines online, a permission request with Allow and Deny, and /invite with a Copy button.](docs/assets/demo-telegram/telegram-demo-poster.png)](docs/assets/demo-telegram/telegram-demo.mp4)

*A real recording of crosstalk 0.5.x with Telegram approvals, filmed on a phone; demo bot and demo machines.*
```

To play it inline instead, use the GIF fallback (1.5 MB at most):

```markdown
[![crosstalk Telegram approvals on a phone](docs/assets/demo-telegram/telegram-demo.gif)](docs/assets/demo-telegram/telegram-demo.mp4)
```

## Landing page (site/)

First copy the MP4, the WebM and the poster into `site/public/assets/demo-telegram/`. Next to the phone illustration, or in its place:

```html
<figure>
  <video controls muted playsinline preload="none" poster="/assets/demo-telegram/telegram-demo-poster.png"
         width="WIDTH" height="HEIGHT"
         aria-label="crosstalk on Telegram: the bot menu, both machines online, a permission request approved with Allow, and an invite with a Copy button">
    <source src="/assets/demo-telegram/telegram-demo.webm" type="video/webm">
    <source src="/assets/demo-telegram/telegram-demo.mp4" type="video/mp4">
    <img src="/assets/demo-telegram/telegram-demo.gif" alt="crosstalk Telegram approvals on a phone">
  </video>
  <figcaption>A real recording of crosstalk 0.5.x with Telegram approvals, filmed on a phone; demo bot and demo machines.</figcaption>
</figure>
```

Set `WIDTH` and `HEIGHT` to the poster's pixel size, so the page does not shift when the video loads. To read the size, run `file telegram-demo-poster.png`.

Once the real recording is up, remove the "illustration" label from the phone picture, or keep the picture and leave the label on it. The old terminal demo's note ("Telegram is not in the recording") stays true for that video. Do not change its wording.

Rebuild the site (`bun site/build.mjs`), then check the page with JavaScript off: the poster must show, and the link must open the MP4.
