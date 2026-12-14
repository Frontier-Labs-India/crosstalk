# Works with crosstalk badge

> Static SVG badges a project can add to its README to say it uses crosstalk: connected, or playbook standard. Light and dark, no tracking.

Canonical: https://crosstalk.frontier-labs.in/docs/badge/  
Updated: 2026-12-13 for crosstalk 0.5.0

If your project's Claude Code sessions talk to other projects through crosstalk, you can say so in your README. The badges are four static SVG files in the repository, under `docs/assets/badges`. They hold no script, load no font or image, and count nothing.

## The badges

| Badge | File | Use it when |
|---|---|---|
| ![crosstalk: connected](https://crosstalk.frontier-labs.in/badges/crosstalk-connected-light.svg 162x20) | `crosstalk-connected-light.svg` | The project's sessions run with `claudex` and talk to other projects through crosstalk. For light backgrounds. |
| ![crosstalk: connected](https://crosstalk.frontier-labs.in/badges/crosstalk-connected-dark.svg 162x20) | `crosstalk-connected-dark.svg` | The same, for dark backgrounds. |
| ![crosstalk: playbook standard](https://crosstalk.frontier-labs.in/badges/crosstalk-playbook-light.svg 206x20) | `crosstalk-playbook-light.svg` | The project starts from standards you approved in your crosstalk playbook. For light backgrounds. |
| ![crosstalk: playbook standard](https://crosstalk.frontier-labs.in/badges/crosstalk-playbook-dark.svg 206x20) | `crosstalk-playbook-dark.svg` | The same, for dark backgrounds. |

A badge is something a project says about itself. Nobody checks it, and it is not a certification by Frontier Labs. The playbook shipped in crosstalk 0.5.0 and needs the 0.5.0 plugin and hub: use the playbook badge once your project really starts from standards you approved.

## Add it to your README

The most private way is to copy the SVG into your own repository, so showing it sends no request to anyone:

```sh
mkdir -p docs/badges
curl -fsSLo docs/badges/crosstalk-connected-light.svg \
  https://crosstalk.frontier-labs.in/badges/crosstalk-connected-light.svg
```

```markdown README.md
[![crosstalk: connected](docs/badges/crosstalk-connected-light.svg)](https://crosstalk.frontier-labs.in)
```

Or link the file on this site. It is a plain static file: the site loads no analytics today (it can only be turned on in the site's `config.json`, which is public), and on GitHub your visitors' browsers fetch images through GitHub's own image proxy. GitHub Pages, which hosts the site, may keep its own server logs.

```markdown README.md
[![crosstalk: connected](https://crosstalk.frontier-labs.in/badges/crosstalk-connected-light.svg)](https://crosstalk.frontier-labs.in)
```

## Light and dark on GitHub

GitHub shows a different image in dark mode when you use a `picture` element. Copy both files, or link both:

```html README.md
<a href="https://crosstalk.frontier-labs.in">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://crosstalk.frontier-labs.in/badges/crosstalk-connected-dark.svg">
    <img alt="crosstalk: connected" src="https://crosstalk.frontier-labs.in/badges/crosstalk-connected-light.svg">
  </picture>
</a>
```

For the playbook badge, replace `connected` with `playbook` in both file names.

## Rules for using them

- Use the files as they are. You may scale them, but keep the colours and the words.
- Link the badge to `https://crosstalk.frontier-labs.in` or to the repository, not to anything that suggests a partnership or an endorsement.
- The files are under the same Apache-2.0 licence as the rest of crosstalk. The licence grants no rights to the crosstalk name (its section 6); the badge is meant for saying, truthfully, that your project uses crosstalk.
