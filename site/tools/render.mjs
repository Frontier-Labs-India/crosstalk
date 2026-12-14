#!/usr/bin/env node
// Renders site/public/og.png (1200x630, from site/src/og.html) and the PNG icons (from site/public/favicon.svg) with
// Playwright's Chromium, and favicon.ico (a 32x32 PNG in an ICO wrapper). Optional: `shots` also writes review
// screenshots of a running preview to $SHOTS (default ./shots). Needs playwright: PLAYWRIGHT=/path/to/playwright/index.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright");
const site = join(dirname(fileURLToPath(import.meta.url)), ".."), pub = join(site, "public");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] });

if (process.argv[2] === "shots") {
  const url = process.argv[3] ?? "http://127.0.0.1:8090/", outDir = process.env.SHOTS ?? "shots";
  mkdirSync(outDir, { recursive: true });
  for (const [name, opts] of [["desktop-light", { viewport: { width: 1366, height: 900 }, colorScheme: "light" }],
    ["desktop-dark", { viewport: { width: 1366, height: 900 }, colorScheme: "dark" }],
    ["mobile-light", { viewport: { width: 390, height: 844 }, colorScheme: "light", deviceScaleFactor: 2 }],
    ["mobile-dark", { viewport: { width: 390, height: 844 }, colorScheme: "dark", deviceScaleFactor: 2 }],
    ["desktop-reduced", { viewport: { width: 1366, height: 900 }, colorScheme: "light", reducedMotion: "reduce" }]]) {
    const p = await browser.newPage(opts);
    await p.goto(url);
    // scroll through so every scene plays, then let the last finish
    for (let y = 0; y < 12000; y += 600) { await p.mouse.wheel(0, 600); await p.waitForTimeout(250); }
    await p.waitForTimeout(8000);
    await p.screenshot({ path: join(outDir, `${name}.png`), fullPage: true });
    await p.close();
  }
} else {
  const og = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await og.goto(pathToFileURL(join(site, "src/og.html")).href);
  await og.evaluate(() => document.fonts.ready);
  await og.screenshot({ path: join(pub, "og.png") });
  const svg = readFileSync(join(pub, "favicon.svg"), "utf8");
  const icon = async (size) => {
    const p = await browser.newPage({ viewport: { width: size, height: size } });
    await p.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    const b = await p.screenshot({ omitBackground: true }); await p.close(); return b;
  };
  writeFileSync(join(pub, "apple-touch-icon.png"), await icon(180));
  writeFileSync(join(pub, "icon-192.png"), await icon(192));
  writeFileSync(join(pub, "icon-512.png"), await icon(512));
  const png = await icon(32), h = Buffer.alloc(22);
  h.writeUInt16LE(1, 2); h.writeUInt16LE(1, 4); h[6] = 32; h[7] = 32; h.writeUInt16LE(1, 10); h.writeUInt16LE(32, 12);
  h.writeUInt32LE(png.length, 14); h.writeUInt32LE(22, 18);
  writeFileSync(join(pub, "favicon.ico"), Buffer.concat([h, png]));
  console.log("rendered og.png and icons");
}
await browser.close();
