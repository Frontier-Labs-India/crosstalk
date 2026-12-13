#!/usr/bin/env node
// Renders the share images, with Playwright's Chromium (the same setup as site/tools/render.mjs):
//   cards   (default) site/public/assets/cards/<page>.png for every site/docs page (its og:image) and
//           cookbook-<recipe id>.png for every ## recipe in site/docs/cookbook.md. 1200x630, from the page's front
//           matter and the recipe's title and first code block, in the site's colours and its bundled font only.
//   poster  docs/assets/demo/demo-poster.webp from demo-poster.png (the landing page's video poster).
// Deterministic: the same inputs and Chromium give the same bytes (no dates, no randomness, sorted inputs).
// Needs playwright: PLAYWRIGHT=/path/to/playwright/index.mjs, optionally CHROME_PATH.
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { frontMatter, slug } from "../site/md.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const docs = join(root, "site/docs"), out = join(root, "site/public/assets/cards");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unmd = (s) => s.replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*+([^*]+)\*+/g, "$1");

// Every card: { file, kicker, title, text, code?, path }
export function cards() {
  const list = [];
  for (const f of readdirSync(docs).filter((f) => f.endsWith(".md")).sort()) {
    const { meta, body } = frontMatter(readFileSync(join(docs, f), "utf8"));
    const name = f.replace(/\.md$/, ""), path = name === "index" ? "/docs/" : `/docs/${name}/`;
    list.push({ file: `${name}.png`, kicker: `crosstalk docs · ${meta.group}`, title: meta.h1 || meta.title, text: unmd(meta.description), path });
    if (name !== "cookbook") continue;
    for (const sec of body.split(/^## /m).slice(1)) {
      const title = sec.slice(0, sec.indexOf("\n")).trim();
      const code = /^```[^\n]*\n([\s\S]*?)\n```/m.exec(sec)?.[1] ?? "";
      const lines = code.split("\n");
      list.push({ file: `cookbook-${slug(title)}.png`, kicker: "crosstalk cookbook", title: unmd(title), code: lines.slice(0, 4).join("\n") + (lines.length > 4 ? "\n…" : ""), path: `${path}#${slug(title)}` });
    }
  }
  return list;
}

// inlined: a page set with setContent (about:blank) may not load file:// URLs
const font = `data:font/woff2;base64,${readFileSync(join(root, "site/public/assets/bricolage.woff2")).toString("base64")}`;
const LOGO = `<svg width="52" height="34" viewBox="0 0 34 22"><path d="M1 17C9 17 9 5 17 5s8 12 16 12" fill="none" stroke="#2f55e8" stroke-width="3.2" stroke-linecap="round"/><path d="M1 5c8 0 8 12 16 12S25 5 33 5" fill="none" stroke="#f0a202" stroke-width="3.2" stroke-linecap="round"/></svg>`;
export const html = (c) => `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@font-face{font-family:B;src:url(${font}) format("woff2");font-weight:200 800}
*{box-sizing:border-box;margin:0}
body{width:1200px;height:630px;background:#eef1f5;color:#121620;font-family:B;padding:60px 72px;position:relative;overflow:hidden;display:flex;flex-direction:column}
.top{display:flex;justify-content:space-between;align-items:center}
.brand{display:flex;align-items:center;gap:14px;font-weight:720;font-size:34px;letter-spacing:-.03em}
.kicker{font-size:24px;font-weight:600;color:#4a5263}
h1{font-size:${c.title.length > 34 ? 68 : 80}px;font-weight:800;letter-spacing:-.04em;line-height:1;margin-top:44px;max-width:1000px;text-wrap:balance}
p{font-size:30px;line-height:1.35;color:#4a5263;margin-top:26px;max-width:1000px;text-wrap:pretty}
pre{font:500 23px/1.45 B;background:#0f1522;color:#d6dce6;border-radius:14px;border-top:6px solid #2f55e8;padding:18px 24px;margin-top:30px;white-space:pre-wrap;max-height:212px;overflow:hidden}
.foot{margin-top:auto;display:flex;align-items:center;gap:22px;font-size:22px;font-weight:600;color:#4a5263}
.foot i{flex:1;height:6px;background:linear-gradient(90deg,#2f55e8,#f0a202);border-radius:3px}
</style></head><body>
<div class="top"><div class="brand">${LOGO}crosstalk</div><div class="kicker">${esc(c.kicker)}</div></div>
<h1>${esc(c.title)}</h1>
${c.code ? `<pre>${esc(c.code)}</pre>` : `<p>${esc(c.text)}</p>`}
<div class="foot"><i></i><span>crosstalk.frontier-labs.in${esc(c.path.replace(/#.*/, ""))}</span></div>
</body></html>`;

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox", "--font-render-hinting=none"] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  if (process.argv[2] === "poster") {
    const src = join(root, "docs/assets/demo/demo-poster.png");
    await page.setContent(`<img src="data:image/png;base64,${readFileSync(src).toString("base64")}">`);
    const b64 = await page.evaluate(async () => {
      const img = document.querySelector("img"); await img.decode();
      const c = Object.assign(document.createElement("canvas"), { width: img.naturalWidth, height: img.naturalHeight });
      c.getContext("2d").drawImage(img, 0, 0);
      return c.toDataURL("image/webp", 0.82).split(",")[1];
    });
    writeFileSync(src.replace(/\.png$/, ".webp"), Buffer.from(b64, "base64"));
    console.log("rendered docs/assets/demo/demo-poster.webp");
  } else {
    mkdirSync(out, { recursive: true });
    const list = cards();
    for (const c of list) {
      await page.setContent(html(c), { waitUntil: "load" });
      if (!(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check("80px B"); }))) throw new Error("font did not load");
      writeFileSync(join(out, c.file), await page.screenshot({ type: "png" }));
    }
    console.log(`rendered ${list.length} cards in site/public/assets/cards`);
  }
  await browser.close();
}
