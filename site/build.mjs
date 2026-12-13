#!/usr/bin/env node
// Builds site/public from site/src: stamps SITE_URL and the install commands into the page, FAQ (visible and JSON-LD
// from one list), 404, sitemap, robots, CNAME and manifest. No dependencies. `node site/build.mjs --check` also asserts
// the SEO limits, that no other origin appears in the served files, and the page weight budget.
import { readFileSync, writeFileSync, readdirSync, statSync, mkdtempSync, cpSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// ---- settings -------------------------------------------------------------------------------------------------------
const SITE_URL = "https://crosstalk.frontier-labs.in";
const REPO = "https://github.com/Frontier-Labs-India/crosstalk";
// The page's host also serves the installer: the build runs scripts/build-dist.sh --base SITE_URL and copies install.sh
// and dl/ into public/ (gitignored: the tarball embeds the commit id). Run with no invite code it starts local mode, and
// updates are pinned to SITE_URL (a bare origin, so the bundle lives under /dl).
const INSTALL_CMD = `curl -fsSL ${SITE_URL}/install.sh | bash`;
const LICENSE_URL = `${REPO}/blob/HEAD/LICENSE`;
// deploy/compose (README "Run your own hub"): compose.yaml refuses to start until DOMAIN is set in .env.
const HUB_CMD = `git clone ${REPO}
cd crosstalk/deploy/compose
cp .env.example .env    # set DOMAIN; Telegram is optional
docker compose up -d
docker compose exec hub crossctl-admin invite laptop`;
const TITLE = "crosstalk: Claude Code sessions across machines, talking";
const DESCRIPTION = "Open-source Claude Code plugin: sessions in different projects and on different machines message each other, share notes and ask you first. Self-hosted.";
const ALLOWED_ORIGINS = [SITE_URL, "https://github.com", "https://schema.org", "http://www.w3.org", "http://scripts.sil.org", "https://github.com/ateliertriay", "https://openfontlicense.org", "http://www.sitemaps.org"];
const BUDGET = 300 * 1024; // bytes, the page and its assets: not og.png (link previews only), install.sh or dl/
const DIST = ["install.sh", "dl"]; // installer files copied from build-dist.sh, outside the budget and origin checks

const FAQ = [
  ["Does crosstalk need a server?", "Not on one machine: local mode runs a hub on 127.0.0.1 for the sessions on that machine. To connect several machines you run a small hub on a server you control, with Docker Compose or the bare-server script. A hosted hub is planned but not available yet."],
  ["How do Claude Code sessions on different machines communicate?", "Each session started with claudex keeps a WebSocket to your hub. It gets tools to send a message to a linked machine, reply in a thread, list peers and read its inbox. A message from a peer arrives in the receiving session as channel input and wakes it. The hub stores each message until the receiver acknowledges it, so machines that are offline get their messages when they reconnect."],
  ["Can a message from another session make mine do anything?", "No more than you allow. Peer messages are marked as untrusted input from another agent, not instructions from you. claudex runs Claude Code in default permission mode, so anything that needs permission still asks you, in the terminal or on Telegram. Do not combine crosstalk with --dangerously-skip-permissions or bypass mode."],
  ["How do I share knowledge between Claude Code projects?", "Sessions publish notes (a learning, finding or snippet) after you approve each one, and search notes from other projects before solving a problem again. You can promote a note to a practice; the practices most relevant to a project are recalled when its sessions start. Notes that look like they contain secrets are refused."],
  ["How do Telegram approvals work?", "Connect a Telegram bot to your hub. Each permission prompt of a crosstalk session is sent to your private chat with Allow and Deny buttons. The bot also lets you invite and link machines, list them, and /ask a machine a question. It acts only on messages from you in that chat."],
  ["Do I need Telegram?", "No. Without it, permission prompts stay in the terminal as usual and you administer the hub with the crossctl-admin command on the server."],
  ["Is crosstalk open source?", "Yes, under the Apache-2.0 licence. The plugin, the hub and the installer are in one repository on GitHub, so you can read, run and change all of it."],
  ["Is crosstalk made by Anthropic?", "No. crosstalk is an independent plugin by Frontier Labs that works with Claude Code. It is not affiliated with or endorsed by Anthropic."],
  ["Which systems does it run on?", "Linux and macOS, and Windows through WSL. Local mode is tested on Linux; on macOS it is written but not yet tested. You need Claude Code installed; the installer adds Bun if it is missing. Sessions load crosstalk as a development channel, an experimental Claude Code feature, so you confirm a warning when claudex starts."],
  ["Can sessions on different Claude accounts work together?", "Yes. The hub only knows machine names and their tokens, not which Claude account a session uses, so machines signed in to different accounts can be linked."],
  ["How does it stay up to date?", "claudex checks for a newer version before it starts Claude Code, verifies the download against its SHA-256 and keeps the installed version if anything fails. Updates come only from the origin the installer was downloaded from. Set CROSS_AUTO_UPDATE=0 to turn it off."],
];

// ---- build ----------------------------------------------------------------------------------------------------------
const dir = dirname(fileURLToPath(import.meta.url)), src = join(dir, "src"), pub = join(dir, "public");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const read = (f) => readFileSync(join(src, f), "utf8");
const minCss = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s*\n\s*/g, "").replace(/\s*([{};,>])\s*/g, "$1").replace(/;}/g, "}");
const minJs = (s) => s.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).join("\n");

const LOGO = `<svg viewBox="0 0 34 22" aria-hidden="true"><path d="M1 17C9 17 9 5 17 5s8 12 16 12" fill="none" stroke="#2f55e8" stroke-width="3.2" stroke-linecap="round"/><path d="M1 5c8 0 8 12 16 12S25 5 33 5" fill="none" stroke="#f0a202" stroke-width="3.2" stroke-linecap="round"/></svg>`;

const org = { "@type": "Organization", "@id": `${SITE_URL}/#org`, name: "Frontier Labs", url: SITE_URL, sameAs: ["https://github.com/Frontier-Labs-India"] };
const jsonld = {
  "@context": "https://schema.org",
  "@graph": [
    org,
    { "@type": "WebSite", "@id": `${SITE_URL}/#site`, url: `${SITE_URL}/`, name: "crosstalk", publisher: { "@id": org["@id"] } },
    {
      "@type": "SoftwareApplication", name: "crosstalk", url: `${SITE_URL}/`, description: DESCRIPTION,
      applicationCategory: "DeveloperApplication", applicationSubCategory: "Claude Code plugin", operatingSystem: "Linux, macOS, Windows (WSL)",
      downloadUrl: REPO, license: LICENSE_URL, isAccessibleForFree: true, image: `${SITE_URL}/og.png`, author: { "@id": org["@id"] }, publisher: { "@id": org["@id"] },
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      featureList: ["Messaging between Claude Code sessions on multiple machines", "Threads with turn limits and at-least-once delivery", "Shared knowledge notes with search and recall at session start", "Telegram approvals of permission prompts", "Telegram admin bot with /invite, /peers and /ask", "Self-hosted hub with Docker Compose, local mode with no server"],
    },
    { "@type": "FAQPage", mainEntity: FAQ.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) },
  ],
};

const faqHtml = FAQ.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n  ");
const fill = (html, vars) => html.replace(/{{(\w+)}}/g, (m, k) => { if (!(k in vars)) throw new Error(`unfilled ${m}`); return vars[k]; });
const vars = {
  TITLE: esc(TITLE), DESCRIPTION: esc(DESCRIPTION), SITE_URL, REPO, LICENSE_URL, INSTALL_CMD: esc(INSTALL_CMD), INSTALL_HTML: esc(INSTALL_CMD).replace("://", "://<wbr>").replace("/install.sh", "<wbr>/install.sh"), HUB_CMD: esc(HUB_CMD), LOGO,
  FAQ: faqHtml, JSONLD: JSON.stringify(jsonld).replace(/</g, "\\u003c"), CSS: minCss(read("style.css")), JS: minJs(read("main.js")),
};
const out = (f, s) => writeFileSync(join(pub, f), s);
out("index.html", fill(read("index.html"), vars));
out("404.html", fill(read("404.html"), { ...vars, CSS: minCss(read("style.css")) }));
out("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE_URL}/</loc><changefreq>weekly</changefreq></url>\n</urlset>\n`);
out("robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
out("CNAME", new URL(SITE_URL).host + "\n");
out("site.webmanifest", JSON.stringify({ name: "crosstalk", short_name: "crosstalk", start_url: "/", display: "browser", background_color: "#eef1f5", theme_color: "#eef1f5", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }] }, null, 2) + "\n");
// installer files, as the hub serves them: /install.sh and /dl/{claude-cross.tar.gz,.sha256,version.json}
const root = join(dir, ".."), tmp = mkdtempSync(join(tmpdir(), "crosstalk-dist-"));
try {
  execFileSync("bash", [join(root, "scripts/build-dist.sh"), "--base", SITE_URL, "--hub", "none", tmp], { stdio: ["ignore", "ignore", "inherit"] });
  for (const f of DIST) { rmSync(join(pub, f), { recursive: true, force: true }); cpSync(join(tmp, f), join(pub, f), { recursive: true }); }
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log("built site/public");

// ---- check ----------------------------------------------------------------------------------------------------------
if (process.argv.includes("--check")) {
  const fails = [];
  if (TITLE.length >= 60) fails.push(`title is ${TITLE.length} chars`);
  if (DESCRIPTION.length >= 160) fails.push(`description is ${DESCRIPTION.length} chars`);
  const files = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  let total = 0;
  const dl = join(pub, "dl"), need = ["install.sh", "dl/claude-cross.tar.gz", "dl/claude-cross.tar.gz.sha256", "dl/version.json"];
  for (const f of need) if (!existsSync(join(pub, f))) fails.push(`missing ${f}`);
  if (!fails.length) {
    const plugin = JSON.parse(readFileSync(join(root, "plugin/.claude-plugin/plugin.json"), "utf8")).version;
    const ver = JSON.parse(readFileSync(join(dl, "version.json"), "utf8"));
    const sha = createHash("sha256").update(readFileSync(join(dl, "claude-cross.tar.gz"))).digest("hex");
    if (ver.version !== plugin) fails.push(`dl/version.json is ${ver.version}, plugin.json is ${plugin}`);
    if (ver.sha256 !== sha) fails.push("dl/version.json sha256 does not match claude-cross.tar.gz");
    if (readFileSync(join(dl, "claude-cross.tar.gz.sha256"), "utf8").split(" ")[0] !== sha) fails.push("dl/claude-cross.tar.gz.sha256 does not match");
    if (!readFileSync(join(pub, "install.sh"), "utf8").includes(`BASE="\${CROSS_BASE:-${SITE_URL}}"`)) fails.push(`install.sh does not default to ${SITE_URL}`);
    console.log(`installer: plugin ${plugin}, tarball ${(statSync(join(dl, "claude-cross.tar.gz")).size / 1024).toFixed(1)} KB`);
  }
  for (const f of files(pub)) {
    if (DIST.some((d) => f.startsWith(join(pub, d)))) continue;
    if (!f.endsWith("og.png")) total += statSync(f).size;
    if (!/\.(html|xml|txt|webmanifest|svg|css|js)$/.test(f) && !f.endsWith("CNAME")) continue;
    for (const [u] of readFileSync(f, "utf8").matchAll(/https?:\/\/[^\s"'<>)]+/g))
      if (!ALLOWED_ORIGINS.some((o) => u.startsWith(o))) fails.push(`${f.slice(pub.length + 1)}: unexpected origin ${u}`);
  }
  if (total > BUDGET) fails.push(`page weight ${total} > ${BUDGET}`);
  console.log(`title ${TITLE.length}, description ${DESCRIPTION.length}, weight ${(total / 1024).toFixed(1)} KB (og.png excluded)`);
  if (fails.length) { console.error(fails.join("\n")); process.exit(1); }
  console.log("check ok");
}
