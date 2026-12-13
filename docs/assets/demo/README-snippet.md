# Demo embed lines

## README.md

GitHub does not play a `<video>` tag that points at a file in the repo, so the poster image links to the MP4:

```markdown
[![Two Claude Code sessions in local mode. web asks api how /v2/orders paginates, and api answers from its own code. Then api's own permission prompt asks before it resets its dev database.](docs/assets/demo/demo-poster.png)](docs/assets/demo/demo.mp4)
```

To play it inline instead, use the GIF (1.3 MB):

```markdown
[![Two Claude Code sessions talking through crosstalk in local mode](docs/assets/demo/demo.gif)](docs/assets/demo/demo.mp4)
```

Caption, if one is wanted: *A real recording of two `claudex` sessions on one machine in local mode, with no Telegram. Idle gaps over 2 s are shortened.*

## Landing page (site/)

First copy `demo.mp4`, `demo.webm` and `demo-poster.png` into `site/public/assets/demo/`. Then:

```html
<video controls muted playsinline preload="none" poster="/assets/demo/demo-poster.png" width="956" height="986"
       aria-label="Two Claude Code sessions in local mode: web asks api a question and api answers from its own files, then api asks its own user before running a risky command">
  <source src="/assets/demo/demo.webm" type="video/webm">
  <source src="/assets/demo/demo.mp4" type="video/mp4">
</video>
```

Leave the phone (Telegram Allow/Deny) picture labelled as an illustration. The recording runs in local mode, which has no Telegram.
