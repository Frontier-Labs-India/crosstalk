#!/usr/bin/env node
// Builds site/public from site/src and site/docs: stamps SITE_URL and the install commands into the home page, FAQ
// (visible and JSON-LD from one list), the docs pages (site/docs/*.md through site/md.mjs), 404, sitemap, robots,
// llms.txt, llms-full.txt, .well-known/security.txt, CNAME and manifest. Optional verification tags and analytics come
// from site/config.json (null = off). No dependencies. `bun site/build.mjs --check` also asserts the SEO limits, links,
// JSON-LD, that no other origin appears in the served files, that no page loads anything from another origin unless
// config.json says so, and the page weight budget.
import { readFileSync, writeFileSync, readdirSync, statSync, mkdtempSync, mkdirSync, cpSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { convert, esc, frontMatter, inline } from "./md.mjs";

// ---- settings -------------------------------------------------------------------------------------------------------
const SITE_URL = "https://crosstalk.frontier-labs.in";
const REPO = "https://github.com/Frontier-Labs-India/crosstalk";
const BRANCH = "main"; // the public repository's branch (scripts/export-public.sh), for edit and blob links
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
const HOME_UPDATED = "2026-12-14"; // lastmod of / in the sitemap: change it with the page
const SECURITY_EXPIRES = "2027-12-13T00:00:00.000Z"; // security.txt Expires; --check fails once it is under 30 days away
// Origins allowed to appear as text (links, schema ids) in served files. Loading anything from them is checked apart.
const ALLOWED_ORIGINS = [SITE_URL, "https://github.com", "https://schema.org", "http://www.w3.org", "http://scripts.sil.org", "https://openfontlicense.org", "http://www.sitemaps.org", "https://code.claude.com/docs/", "https://bun.sh", "https://llmstxt.org"];
const BUDGET = 300 * 1024; // bytes per page: the HTML and everything it loads, not og.png (link previews only)
const DIST = ["install.sh", "dl"]; // installer files copied from build-dist.sh, outside the budget and origin checks
// Files copied from the repo into public/ at build time (gitignored there; one copy in git): [from, to]
const COPY = [["docs/assets/demo/demo.mp4", "assets/demo/demo.mp4"], ["docs/assets/demo/demo.webm", "assets/demo/demo.webm"], ["docs/assets/demo/demo-poster.webp", "assets/demo/demo-poster.webp"], ["docs/assets/badges", "badges"]];
const GROUPS = ["Start", "Use", "Reference", "Compare"]; // docs side nav, in this order

const dir = dirname(fileURLToPath(import.meta.url)), src = join(dir, "src"), pub = join(dir, "public"), docsDir = join(dir, "docs"), root = join(dir, "..");
const json = (f) => JSON.parse(readFileSync(join(root, f), "utf8"));
const VERSION = json("plugin/.claude-plugin/plugin.json").version;
// A numeric literal from a `const` (or `export const`) declaration in the product's source, alone or in a comma list
// (`const A = 1, NAME = 1_000;`); an expression throws. Most facts the site states come from here, so they cannot drift
// from the code; CI's `git diff --exit-code` on site/public after a rebuild catches a constant that changed.
export function constant(file, name) {
  const m = new RegExp(`(?:^|\\n)[ \\t]*(?:export[ \\t]+)?const[ \\t]+(?:[^;]*?[,\\s])?${name}[ \\t]*=[ \\t]*([0-9_]+)[ \\t]*[,;]`).exec(readFileSync(join(root, file), "utf8"));
  if (!m) throw new Error(`${file}: no numeric constant ${name}`);
  return Number(m[1].replace(/_/g, ""));
}
// Tenant-mode defaults from hub/src/limits.ts NUMS rows (["HUB_MAX_PEERS", "maxPeers", 10] or `100 * MB`).
function tenantDefault(env) {
  const m = new RegExp(`\\["${env}",\\s*"\\w+",\\s*([0-9_]+)(\\s*\\*\\s*MB)?\\s*\\]`).exec(readFileSync(join(root, "hub/src/limits.ts"), "utf8"));
  if (!m) throw new Error(`hub/src/limits.ts: no NUMS row ${env}`);
  return Number(m[1].replace(/_/g, "")) * (m[2] ? 1024 * 1024 : 1);
}
// Tool names of one `const LIST = [ { name: "x", ... }, ... ];` array in plugin/src/channel.ts.
function tools(list) {
  const src = readFileSync(join(root, "plugin/src/channel.ts"), "utf8"), i = src.indexOf(`const ${list} = [`);
  if (i < 0) throw new Error(`plugin/src/channel.ts: no ${list}`);
  const names = [...src.slice(i, src.indexOf("\n];", i)).matchAll(/^\s*\{ name: "(\w+)"/gm)].map((x) => x[1]);
  if (!names.length) throw new Error(`plugin/src/channel.ts: ${list} has no tools`);
  return names;
}
// Tools claudex pre-allows (scripts/claudex.sh CROSS_ALLOWED); every other crosstalk tool asks the user each time.
const preAllowed = [...readFileSync(join(root, "scripts/claudex.sh"), "utf8").matchAll(/mcp__plugin_crosstalk_crosstalk__(\w+)/g)].map((x) => x[1]);
const CODE = {
  turns: constant("hub/src/messages.ts", "MAX_TURNS"),
  inviteMinutes: constant("hub/src/auth.ts", "INVITE_TTL_MS") / 60_000,
  localPort: constant("plugin/src/local.ts", "DEFAULT_PORT"),
  pendingApprovals: constant("hub/src/approvals.ts", "MAX_PENDING"),
  approvalMinutes: constant("hub/src/approvals.ts", "APPROVAL_TTL_MS") / 60_000,
  claude: json("plugin/tested-with.json").claudeCode,
  license: json("package.json").license,
  releaseKeys: json("plugin/release-keys.json").keys.length,
  maxBatch: constant("protocol/frames.ts", "MAX_BATCH"),
  maxLiveNotes: constant("hub/src/notes.ts", "MAX_LIVE"),
  hostedPeers: tenantDefault("HUB_MAX_PEERS"), hostedMb: tenantDefault("HUB_MAX_DB_BYTES") / 1024 / 1024, hostedLiveNotes: tenantDefault("HUB_MAX_LIVE_NOTES"),
  tools: tools("TOOLS"), playbookTools: tools("PLAYBOOK_TOOLS"),
};
CODE.asks = [...CODE.tools, ...CODE.playbookTools].filter((t) => !preAllowed.includes(t));
// Markdown for agents: root-relative links become absolute, so a twin read on its own still resolves.
const absLinks = (md) => md.replace(/\]\(\//g, `](${SITE_URL}/`).replace(/href="\//g, `href="${SITE_URL}/`);
const list = (a) => a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`;

const FAQ = [
  ["What is crosstalk?", `crosstalk is a free, open-source (${CODE.license}) plugin for Claude Code, by Frontier Labs. It lets Claude Code sessions in different projects, on different machines and under different Claude accounts, message each other, share notes and a playbook of decisions, and bring their permission prompts to you, through a hub you choose: local mode on one machine, your own server, or a hosted hub in private beta. Version ${VERSION}.`],
  ["Does crosstalk need a server?", "Not on one machine: local mode runs a hub on 127.0.0.1 for the sessions on that machine. To connect several machines you run a small hub on a server you control, with Docker Compose or the bare-server script. Hosted hubs run by Frontier Labs are in a private beta for allowlisted accounts; their data is stored unencrypted on Frontier Labs' server, which can read it."],
  // CLAIM-PENDING: LUKS/E2E: change the hosted-hub sentence above once encryption at rest or end-to-end encryption ships.
  ["Can Frontier Labs host my hub?", "Only in a private beta for now. Hosted hubs give each allowlisted GitHub account its own private hub, run by Frontier Labs, so there is no server to set up. The beta has no backups and no uptime promise, and it may change or end; export your hub regularly. The hub's data is stored unencrypted and Frontier Labs can read it. If that matters, run your own hub: self-hosting stays free."],
  // CLAIM-PENDING: LUKS/E2E/backups: change the answer above once hosted encryption at rest, end-to-end encryption or backups ship.
  ["What is new in crosstalk 0.5.0?", "The evolving playbook. Sessions record decisions, components, design tokens, patterns and tool choices as structured records, report how reused records worked, and the best-ranked version of each rises. You approve it as the standard, from Telegram or the hub's command line, and new projects start from your standards. It needs an updated hub; nothing is published without your approval."],
  ["Is crosstalk end-to-end encrypted?", "No. Connections to a remote hub use TLS (the production hub Frontier Labs runs adds a hybrid post-quantum key exchange), but the hub stores message and note text unencrypted, so whoever runs the hub can read it. Telegram, if you connect a bot, sees the prompts and replies it relays. The security page has the details."],
  ["How do Claude Code sessions on different machines communicate?", "Each session started with claudex keeps a WebSocket to your hub. It gets tools to send a message to a linked machine, reply in a thread, list peers and read its inbox. A message from a peer arrives in the receiving session as channel input and wakes it. The hub stores each message until the receiver acknowledges it, so machines that are offline get their messages when they reconnect."],
  ["Can a message from another session make mine do anything?", "No more than you allow. Peer messages are marked as untrusted input from another agent, not instructions from you. claudex runs Claude Code in default permission mode, so anything that needs permission still asks you, in the terminal or on Telegram. Do not combine crosstalk with --dangerously-skip-permissions or bypass mode."],
  ["How do I share knowledge between Claude Code projects?", "Sessions publish notes (a learning, finding or snippet) after you approve each one, and search notes from other projects before solving a problem again. You can promote a note to a practice; the practices most relevant to a project are recalled when its sessions start. Notes that look like they contain secrets are refused."],
  ["How do Telegram approvals work?", "Connect a Telegram bot to your hub. Each permission prompt of a crosstalk session is sent to your private chat with Allow and Deny buttons. The bot also lets you invite and link machines, list them, and /ask a machine a question. It acts only on messages from you in that chat."],
  ["How is crosstalk different from Claude Code's built-in cross-session messaging?", "Claude Code can message your other sessions itself: over a local socket on one machine, and through Anthropic's servers with Remote Control between your machines. crosstalk sends messages through a hub you run, links sessions under different Claude accounts, lets only the machines you link reach each other, and adds shared notes and approvals on your phone. If all your sessions are yours and you need only messages, the built-in feature may be enough."],
  ["Do I need Telegram?", "No. Without it, permission prompts stay in the terminal as usual and you administer the hub with the crossctl-admin command on the server."],
  ["Is crosstalk open source?", `Yes, under the ${CODE.license} licence. The plugin, the hub and the installer are in one repository on GitHub, so you can read, run and change all of it.`],
  ["Is crosstalk made by Anthropic?", "No. crosstalk is an independent plugin by Frontier Labs that works with Claude Code. It is not affiliated with or endorsed by Anthropic."],
  ["Which systems does it run on?", `Linux and macOS, and Windows through WSL. Local mode is tested on Linux; on macOS it is written but not yet tested. You need Claude Code ${CODE.claude.min} or later; the installer adds Bun if it is missing. Sessions load crosstalk as a development channel, an experimental Claude Code feature, so you confirm a warning when claudex starts.`],
  ["Can sessions on different Claude accounts work together?", "Yes. The hub only knows machine names and their tokens, not which Claude account a session uses, so machines signed in to different accounts can be linked."],
  ["How does it stay up to date?", "claudex checks for a newer version before it starts Claude Code, verifies the download against its SHA-256 and keeps the installed version if anything fails. Updates come only from the origin the installer was downloaded from. Set CROSS_AUTO_UPDATE=0 to turn it off."],
  ["Are crosstalk releases signed?", CODE.releaseKeys ? "Yes. Installs and updates refuse a bundle without a valid signature from a pinned release key." : "Not yet. The signature check is built in, but no release signing key is published, so no signature is checked today. Installs and updates are checked against a SHA-256 served over HTTPS by the same origin: that catches a damaged download, not a compromised origin."],
];

// The three ways to run a hub, side by side (home page table and its Markdown twin). Header row first.
const COMPARE = [
  ["Feature", "Local mode", "Your own hub", "Hosted hub (private beta)"],
  ["Machines", "One", "As many as you link", `Up to ${CODE.hostedPeers} machines, ${CODE.hostedMb} MB`], // hosted hubs run in tenant mode (hub/src/limits.ts defaults)
  ["Where the hub runs", "127.0.0.1 on this machine", "Your server: Docker Compose with a domain, or a Debian/Ubuntu script", "A server Frontier Labs runs, one private hub per account"],
  ["Who can read what the hub stores", "Whoever can read files on this machine", "Whoever has root on your server", "Frontier Labs: stored unencrypted"],
  ["Backups", "None", "Nightly with the bare-server script; with Compose, your own", "None yet: export regularly"],
  ["Phone approvals (Telegram)", "No", "Optional, with your own bot", "Optional, with your own bot"],
  ["Who can use it", "Anyone", "Anyone", "Allowlisted GitHub accounts"],
  // CLAIM-PENDING: LUKS/E2E/backups: update the hosted column once hosted encryption at rest, end-to-end encryption or backups ship.
];
const mdTable = ([head, ...rows]) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const htmlTable = ([head, ...rows]) => `<div class="table" tabindex="0" role="region" aria-label="Compare the ways to run a hub"><table><thead><tr>${head.map((h, i) => `<th scope="col">${i ? esc(h) : `<span class="vh">${esc(h)}</span>`}</th>`).join("")}</tr></thead><tbody>${rows.map(([h, ...r]) => `<tr><th scope="row">${esc(h)}</th>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;

// robots.txt: the docs of an open-source project, open to search engines, AI search and answer engines, assistants
// fetching a page for a user, and model training. The named agents get the same rules; they are listed so the policy is
// explicit (a named group replaces the * group for that agent). /dl/ holds only the installer bundle.
const BOTS = ["Googlebot", "Bingbot", "DuckDuckBot", "Applebot", "OAI-SearchBot", "ChatGPT-User", "GPTBot", "Claude-SearchBot", "Claude-User", "ClaudeBot", "PerplexityBot", "Perplexity-User", "Google-Extended", "Applebot-Extended", "DuckAssistBot", "Amazonbot", "MistralAI-User", "CCBot"];
const robots = () => `# Public docs of an open-source project: search, AI answers, AI assistants and model training are welcome.\n# Markdown: ${SITE_URL}/llms.txt, ${SITE_URL}/llms-full.txt, and <page>.md for every docs page.\n${["*", ...BOTS].map((b) => `User-agent: ${b}`).join("\n")}\nAllow: /\nDisallow: /dl/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`;

// facts.json: the facts an agent most often needs, from the code and manifests (CODE, VERSION), not typed by hand.
function factsJson(pages) {
  return {
    name: "crosstalk", description: DESCRIPTION, url: `${SITE_URL}/`, version: VERSION, license: CODE.license, publisher: "Frontier Labs",
    affiliation: "Independent; works with Claude Code, not affiliated with or endorsed by Anthropic",
    repository: REPO, changelog: `${REPO}/blob/${BRANCH}/CHANGELOG.md`,
    install: {
      command: INSTALL_CMD, platforms: ["Linux", "macOS (local mode not yet tested)", "Windows through WSL"],
      requires: { claudeCode: `${CODE.claude.min} or later`, claudeCodeTestedLatest: CODE.claude.testedLatest, testedOn: CODE.claude.testedOn, bun: "installed by the installer if missing" },
      localMode: { when: "the installer runs with no invite code", hub: `127.0.0.1:${CODE.localPort}`, transport: "plain HTTP that never leaves the machine" },
      ownHub: { command: HUB_CMD, docs: `${SITE_URL}/docs/own-hub/` },
      sessionTools: CODE.tools, playbookTools: CODE.playbookTools, toolsThatAlwaysAsk: CODE.asks,
    launcher: "claudex (starts Claude Code with crosstalk loaded, in default permission mode)",
    },
    limits: { threadTurnsBeforePause: CODE.turns, inviteCodeMinutes: CODE.inviteMinutes, telegramApprovalsWaitingPerSession: CODE.pendingApprovals, telegramApprovalCardMinutes: CODE.approvalMinutes, recordsPerPublishBatch: CODE.maxBatch, liveNotesPerAuthor: CODE.maxLiveNotes },
    security: {
      inTransit: "TLS to remote hubs; the production hub Frontier Labs runs negotiates the hybrid post-quantum key exchange X25519MLKEM768 (certificates are classical)",
      endToEndEncryption: false, hubOperatorCanReadMessages: true, machineTokens: "stored as SHA-256 hashes",
      releaseSignaturesEnforced: CODE.releaseKeys > 0, updateIntegrity: "SHA-256 from the same HTTPS origin",
      docs: `${SITE_URL}/docs/security/`,
    },
    // CLAIM-PENDING: LUKS/E2E/backups: change these once hosted encryption at rest, end-to-end encryption or backups ship.
    hostedHubs: { status: "private beta", access: "allowlisted GitHub accounts", operator: "Frontier Labs", encryptedAtRest: false, endToEndEncryption: false, backups: false, uptimeGuarantee: false, limits: { machines: CODE.hostedPeers, storageMb: CODE.hostedMb, liveNotesPerAuthor: CODE.hostedLiveNotes } },
    docs: pages.map((p) => ({ title: p.h1, url: SITE_URL + p.path, markdown: SITE_URL + p.md, updated: p.meta.updated })),
    machineReadable: { llms: `${SITE_URL}/llms.txt`, llmsFull: `${SITE_URL}/llms-full.txt`, sitemap: `${SITE_URL}/sitemap.xml`, homeMarkdown: `${SITE_URL}/index.md` },
  };
}

// ---- shared pieces --------------------------------------------------------------------------------------------------
const read = (f) => unpending(readFileSync(join(src, f), "utf8"));
// <!-- CLAIM-PENDING: ... --> marks a claim to switch on once a feature ships; never served (docs report: .superpowers/sdd)
const unpending = (s) => s.replace(/[ \t]*<!-- CLAIM-PENDING:[\s\S]*?-->[ \t]*\n?/g, "");
const minCss = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s*\n\s*/g, "").replace(/\s*([{};,>])\s*/g, "$1").replace(/;}/g, "}");
const minJs = (s) => s.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//")).join("\n");
const fill = (html, vars) => html.replace(/{{(\w+)}}/g, (m, k) => { if (!(k in vars)) throw new Error(`unfilled ${m}`); return vars[k]; });
const ld = (o) => JSON.stringify(o).replace(/</g, "\\u003c");

const LOGO = `<svg viewBox="0 0 34 22" aria-hidden="true"><path d="M1 17C9 17 9 5 17 5s8 12 16 12" fill="none" stroke="#2f55e8" stroke-width="3.2" stroke-linecap="round"/><path d="M1 5c8 0 8 12 16 12S25 5 33 5" fill="none" stroke="#f0a202" stroke-width="3.2" stroke-linecap="round"/></svg>`;
const org = { "@type": "Organization", "@id": `${SITE_URL}/#org`, name: "Frontier Labs", url: SITE_URL, sameAs: ["https://github.com/Frontier-Labs-India"] };
const site = { "@type": "WebSite", "@id": `${SITE_URL}/#site`, url: `${SITE_URL}/`, name: "crosstalk", publisher: { "@id": org["@id"] } };
const app = { "@type": "SoftwareApplication", "@id": `${SITE_URL}/#app`, name: "crosstalk", softwareVersion: VERSION, url: `${SITE_URL}/` };

// config.json: optional search-console verification tags and one analytics script, all off (null) by default.
export function extraHead(cfg) {
  const out = [];
  if (cfg.googleSiteVerification) out.push(`<meta name="google-site-verification" content="${esc(String(cfg.googleSiteVerification))}">`);
  if (cfg.bingSiteVerification) out.push(`<meta name="msvalidate.01" content="${esc(String(cfg.bingSiteVerification))}">`);
  if (cfg.analyticsSrc) {
    const u = new URL(cfg.analyticsSrc);
    if (u.protocol !== "https:") throw new Error("config.json analyticsSrc must be https://");
    const attrs = Object.entries(cfg.analyticsAttributes ?? {}).map(([k, v]) => {
      if (!/^data-[a-z0-9-]+$/.test(k)) throw new Error(`config.json analyticsAttributes: ${k} is not a data-* attribute`);
      return ` ${k}="${esc(String(v))}"`;
    }).join("");
    out.push(`<script defer src="${esc(u.href)}"${attrs}></script>`);
  }
  return out.join("\n");
}

// image: a 1200x630 share card (docs pages: site/public/assets/cards/<page>.png, made by scripts/render-share.mjs)
function head({ title, description, path, md, type = "article", jsonld, robots, cfg, image = "/og.png", imageAlt = "Two Claude Code terminals, on a laptop and a server, exchanging a message through a crosstalk hub." }) {
  const url = SITE_URL + path;
  return [
    `<meta charset="utf-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${esc(title)}</title>`, `<meta name="description" content="${esc(description)}">`,
    robots ? `<meta name="robots" content="${robots}">` : `<link rel="canonical" href="${url}">`,
    md ? `<link rel="alternate" type="text/markdown" href="${md}" title="This page as Markdown">` : "",
    `<meta name="color-scheme" content="light dark">`,
    `<meta name="theme-color" content="#eef1f5" media="(prefers-color-scheme: light)">`, `<meta name="theme-color" content="#141a2b" media="(prefers-color-scheme: dark)">`,
    `<meta property="og:type" content="${type}">`, `<meta property="og:site_name" content="crosstalk">`,
    `<meta property="og:title" content="${esc(title)}">`, `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${url}">`, `<meta property="og:image" content="${SITE_URL}${image}">`,
    `<meta property="og:image:width" content="1200">`, `<meta property="og:image:height" content="630">`,
    `<meta property="og:image:alt" content="${esc(imageAlt)}">`,
    `<meta name="twitter:card" content="summary_large_image">`, `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`, `<meta name="twitter:image" content="${SITE_URL}${image}">`, `<meta name="twitter:image:alt" content="${esc(imageAlt)}">`,
    `<link rel="icon" href="/favicon.ico" sizes="32x32">`, `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`, `<link rel="manifest" href="/site.webmanifest">`,
    `<link rel="preload" href="/assets/bricolage.woff2" as="font" type="font/woff2" crossorigin>`,
    `<style>${minCss(read("base.css") + read("docs.css"))}</style>`,
    jsonld ? `<script type="application/ld+json">${ld(jsonld)}</script>` : "",
    extraHead(cfg),
  ].filter(Boolean).join("\n");
}

const top = (current) => `<header class="top wrap">
  <a class="brand" href="/" aria-label="crosstalk home">${LOGO}<span>crosstalk</span></a>
  <nav aria-label="Main">
    <a class="keep" href="/docs/"${current === "/docs/" ? ' aria-current="page"' : ""}>Docs</a>
    <a href="/docs/getting-started/"${current === "/docs/getting-started/" ? ' aria-current="page"' : ""}>Getting started</a>
    <a href="/docs/cookbook/"${current === "/docs/cookbook/" ? ' aria-current="page"' : ""}>Cookbook</a>
    <a href="/docs/troubleshooting/"${current === "/docs/troubleshooting/" ? ' aria-current="page"' : ""}>Troubleshooting</a>
    <a class="gh" href="${REPO}">GitHub</a>
  </nav>
</header>`;

const FOOT = `<footer class="foot wrap">
  <p class="brand">${LOGO}<span>crosstalk</span></p>
  <nav class="foot-nav" aria-label="Footer"><a href="/docs/">Docs</a><a href="/docs/getting-started/">Getting started</a><a href="/docs/cookbook/">Cookbook</a><a href="/docs/troubleshooting/">Troubleshooting</a><a href="/docs/security/">Security and privacy</a><a href="${REPO}/blob/${BRANCH}/CHANGELOG.md">Changelog</a><a href="${REPO}/blob/${BRANCH}/SECURITY.md">Report a vulnerability</a><a href="${REPO}">GitHub</a></nav>
  <p>A plugin for Claude Code, by Frontier Labs. Open source under the Apache-2.0 licence: <a href="${REPO}">source on GitHub</a>, <a href="${LICENSE_URL}">LICENSE</a>.</p>
  <p class="legal">Claude and Claude Code are products of Anthropic. crosstalk is an independent project and is not affiliated with or endorsed by Anthropic.</p>
</footer>`;

// ---- docs -----------------------------------------------------------------------------------------------------------
function loadDocs() {
  const pages = readdirSync(docsDir).filter((f) => f.endsWith(".md")).map((file) => {
    const { meta, body: raw } = frontMatter(readFileSync(join(docsDir, file), "utf8"));
    const body = unpending(raw);
    for (const k of ["title", "description", "group", "order", "schema", "updated"]) if (!meta[k]) throw new Error(`${file}: no ${k}`);
    if (!GROUPS.includes(meta.group)) throw new Error(`${file}: group ${meta.group}`);
    const name = file.replace(/\.md$/, "");
    return { file, name, body, meta, order: +meta.order, path: name === "index" ? "/docs/" : `/docs/${name}/`, md: `/docs/${name}.md`, h1: meta.h1 || meta.title, ...convert(body) };
  });
  return pages.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // ties by name: the readdir order differs between machines
}

const DATE = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function docJsonLd(p, pages) {
  const url = SITE_URL + p.path;
  const crumbs = [["crosstalk", `${SITE_URL}/`], ["Docs", `${SITE_URL}/docs/`], ...(p.name === "index" ? [] : [[p.h1, url]])];
  const base = { name: p.h1, headline: p.h1, description: p.meta.description, url, inLanguage: "en", dateModified: p.meta.updated, author: { "@id": org["@id"] }, publisher: { "@id": org["@id"] }, isPartOf: { "@id": site["@id"] }, about: { "@id": app["@id"] } };
  // HowTo steps are the h2 sections the front matter lists in `steps`; FAQ entries are every h2 section.
  const wanted = p.meta.steps?.split(",").map((x) => x.trim());
  const steps = p.sections.filter((s) => s.level === 2 && (!wanted || wanted.includes(s.id)));
  if (wanted && steps.length !== wanted.length) throw new Error(`${p.file}: steps names a missing section`);
  const main = {
    TechArticle: () => ({ "@type": "TechArticle", ...base }),
    HowTo: () => ({ "@type": "HowTo", ...base, step: steps.map((s, i) => ({ "@type": "HowToStep", position: i + 1, name: s.title, url: `${url}#${s.id}`, text: s.text.slice(0, 600) })) }),
    FAQPage: () => ({ "@type": "FAQPage", ...base, mainEntity: steps.map((s) => ({ "@type": "Question", name: s.title, acceptedAnswer: { "@type": "Answer", text: s.text } })) }),
    CollectionPage: () => ({ "@type": "CollectionPage", ...base, hasPart: pages.filter((q) => q !== p).map((q) => ({ "@type": "TechArticle", name: q.h1, url: SITE_URL + q.path })) }),
  }[p.meta.schema];
  if (!main) throw new Error(`${p.file}: schema ${p.meta.schema}`);
  return { "@context": "https://schema.org", "@graph": [org, site, app, main(), { "@type": "BreadcrumbList", itemListElement: crumbs.map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) }] };
}

function renderDoc(p, i, pages, cfg) {
  const side = GROUPS.map((g) => `<h2>${g}</h2><ul>${pages.filter((q) => q.meta.group === g).map((q) => `<li><a href="${q.path}"${q === p ? ' aria-current="page"' : ""}>${esc(q.name === "index" ? "Overview" : q.h1.replace(/^crosstalk /, ""))}</a></li>`).join("")}</ul>`).join("\n");
  const tocH = p.headings.filter((h) => h.level === 2);
  const toc = tocH.length >= 3 ? `<nav class="toc" aria-label="On this page"><h2>On this page</h2><ul>${tocH.map((h) => `<li><a href="#${h.id}">${esc(h.text)}</a></li>`).join("")}</ul></nav>` : "";
  const crumbs = `<ol><li><a href="/">crosstalk</a></li>${p.name === "index" ? `<li aria-current="page">Docs</li>` : `<li><a href="/docs/">Docs</a></li><li aria-current="page">${esc(p.h1)}</li>`}</ol>`;
  const prev = pages[i - 1], next = pages[i + 1];
  const pager = `<nav class="pager" aria-label="Previous and next">${prev ? `<a class="prev" href="${prev.path}" rel="prev"><span>Previous</span>${esc(prev.h1)}</a>` : ""}${next ? `<a class="next" href="${next.path}" rel="next"><span>Next</span>${esc(next.h1)}</a>` : ""}</nav>`;
  let content = p.html;
  if (p.name === "index") content += GROUPS.map((g) => `<h2 id="${g.toLowerCase()}">${g}</h2><ul class="cards">${pages.filter((q) => q.meta.group === g && q !== p).map((q) => `<li><a href="${q.path}"><b>${esc(q.h1)}</b><span>${esc(q.meta.description)}</span></a></li>`).join("")}</ul>`).join("\n");
  // The summary under the h1 is the meta description: one source for what the page claims to cover.
  return fill(read("doc.html"), {
    HEAD: head({ title: p.meta.title, description: p.meta.description, path: p.path, md: p.md, type: p.name === "index" ? "website" : "article", jsonld: docJsonLd(p, pages), cfg, image: `/assets/cards/${p.name}.png`, imageAlt: `crosstalk docs: ${p.h1}` }),
    TOP: top(p.path), TOC_CLASS: toc ? " toc-on" : "", SIDE: side, CRUMBS: crumbs, H1: esc(p.h1), SUMMARY: inline(p.meta.description),
    CONTENT: content, PAGER: pager, TOC: toc, UPDATED: p.meta.updated, UPDATED_TEXT: DATE(p.meta.updated), VERSION,
    EDIT: `${REPO}/edit/${BRANCH}/site/docs/${p.file}`, FOOT, JS: minJs(read("copy.js")),
  });
}

// ---- every served file, as { path: content } -------------------------------------------------------------------------
export function render(cfg) {
  const files = {};
  const homeLd = {
    "@context": "https://schema.org",
    "@graph": [
      org, site,
      {
        ...app, description: DESCRIPTION,
        applicationCategory: "DeveloperApplication", applicationSubCategory: "Claude Code plugin", operatingSystem: "Linux, macOS, Windows (WSL)",
        downloadUrl: REPO, license: LICENSE_URL, isAccessibleForFree: true, image: `${SITE_URL}/og.png`, author: { "@id": org["@id"] }, publisher: { "@id": org["@id"] },
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        softwareRequirements: `Claude Code ${CODE.claude.min} or later`, releaseNotes: `${REPO}/blob/${BRANCH}/CHANGELOG.md`,
        featureList: ["Messaging between Claude Code sessions on multiple machines", `Threads that pause at ${CODE.turns} turns, at-least-once delivery`, "Shared knowledge notes with search and recall at session start", "Evolving playbook: ranked decisions, components and design tokens, approved as standards", "Telegram approvals of permission prompts", "Telegram admin bot with /invite, /peers and /ask", "Self-hosted hub with Docker Compose, local mode with no server"],
      },
      { "@type": "FAQPage", mainEntity: FAQ.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) },
    ],
  };
  files["index.html"] = fill(read("index.html"), {
    TITLE: esc(TITLE), DESCRIPTION: esc(DESCRIPTION), SITE_URL, REPO, LICENSE_URL, INSTALL_CMD: esc(INSTALL_CMD), INSTALL_HTML: esc(INSTALL_CMD).replace("://", "://<wbr>").replace("/install.sh", "<wbr>/install.sh"), HUB_CMD: esc(HUB_CMD), LOGO, COMPARE: htmlTable(COMPARE),
    FAQ: FAQ.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n  "), JSONLD: ld(homeLd),
    CSS: minCss(read("base.css") + read("style.css")), JS: minJs(read("copy.js") + read("main.js")), EXTRA_HEAD: extraHead(cfg), FOOT,
  });
  files["404.html"] = fill(read("404.html"), { HEAD: head({ title: "Page not found | crosstalk", description: "This page does not exist. The crosstalk docs explain how to install, use and troubleshoot it.", path: "/404.html", robots: "noindex", type: "website", cfg }), TOP: top(""), FOOT });

  const pages = loadDocs();
  pages.forEach((p, i) => { files[p.path.slice(1) + "index.html"] = renderDoc(p, i, pages, cfg); });

  const urls = [[`${SITE_URL}/`, HOME_UPDATED], ...pages.map((p) => [SITE_URL + p.path, p.meta.updated])];
  files["sitemap.xml"] = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(([u, d]) => `  <url><loc>${u}</loc><lastmod>${d}</lastmod></url>`).join("\n")}\n</urlset>\n`;
  files["robots.txt"] = robots();
  files["CNAME"] = new URL(SITE_URL).host + "\n";
  files[".nojekyll"] = ""; // GitHub Pages: serve .well-known as is
  files["site.webmanifest"] = JSON.stringify({ name: "crosstalk", short_name: "crosstalk", start_url: "/", id: "/", scope: "/", description: DESCRIPTION, display: "browser", background_color: "#eef1f5", theme_color: "#eef1f5", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }] }, null, 2) + "\n";
  files[".well-known/security.txt"] = `Contact: ${REPO}/security/advisories/new\nExpires: ${SECURITY_EXPIRES}\nPreferred-Languages: en\nCanonical: ${SITE_URL}/.well-known/security.txt\nPolicy: ${REPO}/blob/${BRANCH}/SECURITY.md\n`;

  // llms.txt (https://llmstxt.org): what crosstalk is, the facts that matter, and the docs as markdown-friendly links.
  const facts = [
    `Version ${VERSION}, Apache-2.0, by Frontier Labs. Source: ${REPO}`,
    "A plugin for Claude Code (not made or endorsed by Anthropic). Sessions start with the claudex launcher, which loads crosstalk as a development channel (an experimental Claude Code feature; a warning to confirm per launch) in default permission mode.",
    `Install: ${INSTALL_CMD} (Linux, macOS, Windows through WSL; needs Claude Code ${CODE.claude.min} or later; installs Bun if missing). With no invite code it starts local mode: a hub on 127.0.0.1:${CODE.localPort} for the projects on that machine.`,
    "Several machines: run your own hub (Docker Compose behind Caddy with automatic HTTPS, or deploy/install-hub.sh on Debian/Ubuntu). Messages and notes stay in its SQLite database.",
    `Session tools: ${list(CODE.tools)}; on a 0.5.0 playbook hub also ${list(CODE.playbookTools)}. ${list(CODE.asks)} always ask the user.`,
    `Messages are stored until acknowledged (at least once, in order); a thread pauses at ${CODE.turns} turns until the owner resumes it. Peers reach only peers the owner linked.`,
    `Notes: learning, finding or snippet, with private/linked/all visibility; the owner promotes notes to practices; a new session gets the titles of up to 10 relevant practices as untrusted reference. Likely secrets are refused. At most ${CODE.maxLiveNotes} live notes per author (${CODE.hostedLiveNotes} on hosted hubs).`,
    `Optional Telegram bot on the hub: permission prompts with Allow/Deny, /invite, /peers, /ask, /link, /rotate, /revoke and more; acts only on the owner's private chat. Up to ${CODE.pendingApprovals} approvals per session wait on Telegram at once (more stay in the terminal); a Telegram approval card expires after ${CODE.approvalMinutes} minutes, and the terminal prompt still works.`,
    "Peer messages are untrusted input. Never combine claudex with --dangerously-skip-permissions or bypassPermissions.",
    "Evolving playbook (0.5.0): sessions record decisions, components, design tokens, patterns and tool choices; the owner approves each batch and promotes the best to per-slot standards that new sessions start from. Hosted hubs run by Frontier Labs: private beta for allowlisted GitHub accounts only, one private hub per account, no backups, no uptime promise.",
    // CLAIM-PENDING: LUKS/E2E: update the next fact once hosted encryption at rest or end-to-end encryption ships.
    `Security: TLS to remote hubs (the production hub negotiates the hybrid post-quantum key exchange X25519MLKEM768; certificates are classical). Not end-to-end encrypted: the hub stores message and note text unencrypted and its operator can read it. Tokens are stored as SHA-256 hashes; invite codes are single-use and expire in ${CODE.inviteMinutes} minutes. ${CODE.releaseKeys ? "Releases are signed and checked against pinned keys." : "Release signatures are built in but not enforced yet: no signing key is published."} Details: ${SITE_URL}/docs/security/`,
    `Machine-readable facts: ${SITE_URL}/facts.json. Every docs page has a Markdown twin: add .md to its path without the trailing slash (for example ${SITE_URL}/docs/security.md).`,
  ];
  const docLinks = pages.map((p) => `- [${p.h1}](${SITE_URL}${p.path}): ${p.meta.description} ([Markdown](${SITE_URL}${p.md}))`);
  files["llms.txt"] = `# crosstalk\n\n> ${DESCRIPTION}\n\n## Key facts\n\n${facts.map((f) => `- ${f}`).join("\n")}\n\n## Docs\n\n${docLinks.join("\n")}\n\n## Optional\n\n- [Full docs in one file](${SITE_URL}/llms-full.txt)\n- [Facts as JSON](${SITE_URL}/facts.json)\n- [Summary as Markdown](${SITE_URL}/index.md)\n- [Command and path reference](${REPO}/blob/${BRANCH}/docs/REFERENCE.md)\n- [Changelog](${REPO}/blob/${BRANCH}/CHANGELOG.md)\n- [Security policy](${REPO}/blob/${BRANCH}/SECURITY.md)\n`;
  files["llms-full.txt"] = `# crosstalk documentation\n\n> ${DESCRIPTION}\n\n${facts.map((f) => `- ${f}`).join("\n")}\n\n` +
    pages.map((p) => `---\n\n# ${p.h1}\n\nSource: ${SITE_URL}${p.path}\n\n${p.meta.description}\n\n${absLinks(p.body.trim())}\n`).join("\n");
  // Markdown twins: the same text as each page, for agents and answer engines (linked as rel="alternate").
  const cardsMd = GROUPS.map((g) => `## ${g}\n\n${pages.filter((q) => q.meta.group === g && q.name !== "index").map((q) => `- [${q.h1}](${SITE_URL}${q.path}): ${q.meta.description}`).join("\n")}`).join("\n\n");
  for (const p of pages) files[p.md.slice(1)] = absLinks(`# ${p.h1}\n\n> ${p.meta.description}\n\nCanonical: ${SITE_URL}${p.path}  \nUpdated: ${p.meta.updated} for crosstalk ${VERSION}\n\n${p.body.trim()}\n${p.name === "index" ? `\n${cardsMd}\n` : ""}`);
  files["index.md"] = `# crosstalk\n\n> ${DESCRIPTION}\n\nCanonical: ${SITE_URL}/  \nUpdated: ${HOME_UPDATED} for crosstalk ${VERSION}\n\n## Key facts\n\n${facts.map((f) => `- ${f}`).join("\n")}\n\n## Start\n\nOne machine, local mode:\n\n\`\`\`sh\n${INSTALL_CMD}\nclaudex\n\`\`\`\n\nYour own hub:\n\n\`\`\`sh\n${HUB_CMD}\n\`\`\`\n\n## Compare the ways to run a hub\n\n${mdTable(COMPARE)}\n\n## Questions\n\n${FAQ.map(([q, a]) => `### ${q}\n\n${a}`).join("\n\n")}\n\n## Docs\n\n${docLinks.join("\n")}\n`;
  files["facts.json"] = JSON.stringify(factsJson(pages), null, 2) + "\n";
  return files;
}

// ---- build ----------------------------------------------------------------------------------------------------------
const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const built = render(config);
for (const [f, s] of Object.entries(built)) { mkdirSync(dirname(join(pub, f)), { recursive: true }); writeFileSync(join(pub, f), s); }
for (const [from, to] of COPY) { mkdirSync(dirname(join(pub, to)), { recursive: true }); cpSync(join(root, from), join(pub, to), { recursive: true }); }
// installer files, as the hub serves them: /install.sh and /dl/{claude-cross.tar.gz,.sha256,version.json}
const tmp = mkdtempSync(join(tmpdir(), "crosstalk-dist-"));
try {
  execFileSync("bash", [join(root, "scripts/build-dist.sh"), "--base", SITE_URL, "--hub", "none", tmp], { stdio: ["ignore", "ignore", "inherit"] });
  for (const f of DIST) { rmSync(join(pub, f), { recursive: true, force: true }); cpSync(join(tmp, f), join(pub, f), { recursive: true }); }
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log(`built site/public (${Object.keys(built).filter((f) => f.endsWith(".html")).length} pages)`);

// ---- check ----------------------------------------------------------------------------------------------------------
// Resources a page loads (not links it offers): script/img/iframe/source/video/audio/embed src and srcset, video poster, stylesheet,
// preload, icon and manifest links, and url() in inline CSS.
export function loads(html) {
  const out = [];
  for (const [tag] of html.matchAll(/<(script|img|iframe|source|video|audio|embed|track)\b[^>]*>/gi))
    for (const [, , v] of tag.matchAll(/\s(src|srcset|poster)="([^"]*)"/gi)) out.push(...v.split(",").map((s) => s.trim().split(/\s+/)[0]));
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi))
    if (/\srel="[^"]*\b(stylesheet|preload|modulepreload|prefetch|preconnect|dns-prefetch|icon|apple-touch-icon|manifest)\b/i.test(tag)) out.push(/\shref="([^"]*)"/i.exec(tag)?.[1] ?? "");
  for (const [style] of html.matchAll(/<style[^>]*>[\s\S]*?<\/style>/gi)) for (const [, u] of style.matchAll(/url\(\s*["']?([^"')]+)/g)) out.push(u);
  return out.filter((u) => u !== undefined);
}
// A <video preload="none"> fetches its sources only when the visitor presses play: they count for the origin checks,
// not for the page weight (its poster does count).
export const eager = (html) => html.replace(/(<video\b[^>]*\spreload="none"[^>]*>)([\s\S]*?)(<\/video>)/gi, (m, a, b, c) => a + b.replace(/<source\b[^>]*>/gi, "") + c);
const external = (u) => !(u.startsWith("/") && !u.startsWith("//")) && !u.startsWith("data:") && !u.startsWith("#");

if (process.argv.includes("--check")) {
  const fails = [], fail = (m) => fails.push(m);
  const files = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  const rel = (f) => f.slice(pub.length + 1);
  const all = files(pub).filter((f) => !DIST.some((d) => f.startsWith(join(pub, d))));
  const htmls = all.filter((f) => f.endsWith(".html"));
  const pages = loadDocs();

  // installer
  const dl = join(pub, "dl"), need = ["install.sh", "dl/claude-cross.tar.gz", "dl/claude-cross.tar.gz.sha256", "dl/version.json"];
  for (const f of need) if (!existsSync(join(pub, f))) fail(`missing ${f}`);
  if (!fails.length) {
    const ver = JSON.parse(readFileSync(join(dl, "version.json"), "utf8"));
    const sha = createHash("sha256").update(readFileSync(join(dl, "claude-cross.tar.gz"))).digest("hex");
    if (ver.version !== VERSION) fail(`dl/version.json is ${ver.version}, plugin.json is ${VERSION}`);
    if (ver.sha256 !== sha) fail("dl/version.json sha256 does not match claude-cross.tar.gz");
    if (readFileSync(join(dl, "claude-cross.tar.gz.sha256"), "utf8").split(" ")[0] !== sha) fail("dl/claude-cross.tar.gz.sha256 does not match");
    if (!readFileSync(join(pub, "install.sh"), "utf8").includes(`BASE="\${CROSS_BASE:-${SITE_URL}}"`)) fail(`install.sh does not default to ${SITE_URL}`);
    console.log(`installer: plugin ${VERSION}, tarball ${(statSync(join(dl, "claude-cross.tar.gz")).size / 1024).toFixed(1)} KB`);
  }

  // pages: count, titles, descriptions, canonicals, social tags, JSON-LD
  const indexable = htmls.filter((f) => !f.endsWith("404.html"));
  const expected = 1 + pages.length;
  if (indexable.length !== expected) fail(`${indexable.length} indexable pages, expected ${expected} (home + ${pages.length} docs)`);
  if (pages.length < 11) fail(`only ${pages.length} docs pages`);
  const seen = { title: new Map(), description: new Map() };
  const ids = new Map(); // html file -> set of ids
  for (const f of htmls) {
    const h = readFileSync(f, "utf8"), r = rel(f);
    ids.set(r, new Set([...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
    const title = /<title>([^<]*)<\/title>/.exec(h)?.[1], desc = /<meta name="description" content="([^"]*)"/.exec(h)?.[1];
    if (!title) fail(`${r}: no title`); else if (title.length >= 60) fail(`${r}: title is ${title.length} chars`);
    if (!desc) fail(`${r}: no description`); else if (desc.length >= 160) fail(`${r}: description is ${desc.length} chars`);
    for (const [k, v] of [["title", title], ["description", desc]]) { if (seen[k].has(v)) fail(`${r}: same ${k} as ${seen[k].get(v)}`); seen[k].set(v, r); }
    if (!/<html lang="en">/.test(h)) fail(`${r}: no lang`);
    if ((h.match(/<h1[\s>]/g) || []).length !== 1) fail(`${r}: needs exactly one h1`);
    for (const [, j] of h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) { try { JSON.parse(j); } catch (e) { fail(`${r}: JSON-LD does not parse: ${e.message}`); } }
    if (r === "404.html") { if (!/noindex/.test(h)) fail("404.html: not noindex"); if (!h.includes('href="/docs/"')) fail("404.html: no link to the docs"); continue; }
    const url = `${SITE_URL}/${r.replace(/index\.html$/, "")}`;
    if (!h.includes(`<link rel="canonical" href="${url}">`)) fail(`${r}: canonical is not ${url}`);
    for (const t of ['property="og:title"', 'property="og:description"', `property="og:url" content="${url}"`, 'property="og:image"', 'name="twitter:card"', 'name="twitter:title"', 'name="twitter:description"'])
      if (!h.includes(t)) fail(`${r}: no ${t}`);
    if (!/application\/ld\+json/.test(h)) fail(`${r}: no JSON-LD`);
    if (r.startsWith("docs/")) {
      for (const [what, re] of [["breadcrumb", /"BreadcrumbList"/], ["edit link", /Edit this page on GitHub/], ["pager", /class="pager"/], ["side nav", /id="docs-nav"/]]) if (!re.test(h)) fail(`${r}: no ${what}`);
      if (/```|\]\(/.test(h.replace(/<pre[\s\S]*?<\/pre>/g, ""))) fail(`${r}: unconverted markdown`);
    }
  }
  // share cards: one per docs page (its og:image) and one per cookbook recipe, 1200x630 PNG
  const pngSize = (f) => { const b = readFileSync(f); return b.toString("latin1", 1, 4) === "PNG" ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null; };
  const cookbook = pages.find((p) => p.name === "cookbook");
  const cardFiles = [...pages.map((p) => `${p.name}.png`), ...(cookbook?.sections.filter((s) => s.level === 2).map((s) => `cookbook-${s.id}.png`) ?? [])];
  for (const c of cardFiles) {
    const f = join(pub, "assets/cards", c);
    if (!existsSync(f)) { fail(`missing share card assets/cards/${c}: run scripts/render-share.mjs`); continue; }
    if (String(pngSize(f)) !== "1200,630") fail(`assets/cards/${c} is not a 1200x630 PNG`);
  }
  for (const p of pages) if (!readFileSync(join(pub, p.path.slice(1), "index.html"), "utf8").includes(`<meta property="og:image" content="${SITE_URL}/assets/cards/${p.name}.png">`)) fail(`${p.path}: og:image is not its card`);

  // the home page links to the docs from its nav and footer
  const home = readFileSync(join(pub, "index.html"), "utf8");
  if (!/<nav aria-label="Main">[\s\S]*?href="\/docs\/"[\s\S]*?<\/nav>/.test(home)) fail("index.html: nav does not link to /docs/");
  if (!/<footer[\s\S]*?href="\/docs\/cookbook\/"[\s\S]*?<\/footer>/.test(home)) fail("index.html: footer does not link to the docs");

  // sitemap covers every indexable page, each with a lastmod
  const sitemap = readFileSync(join(pub, "sitemap.xml"), "utf8");
  const locs = [...sitemap.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod><\/url>/g)].map((m) => m[1]);
  for (const f of indexable) { const u = `${SITE_URL}/${rel(f).replace(/index\.html$/, "")}`; if (!locs.includes(u)) fail(`sitemap.xml: no ${u} with a lastmod`); }
  if (locs.length !== indexable.length) fail(`sitemap.xml: ${locs.length} entries for ${indexable.length} pages`);

  // internal links and fragments resolve
  for (const f of htmls) {
    const h = readFileSync(f, "utf8"), r = rel(f);
    for (const [, href] of h.matchAll(/\shref="([^"]+)"/g)) {
      let [path, frag] = href.split("#");
      if (href.startsWith(SITE_URL)) path = path.slice(SITE_URL.length) || "/";
      else if (/^[a-z]+:/i.test(href) || href.startsWith("//")) continue;
      const target = !path ? r : path.endsWith("/") ? `${path.slice(1)}index.html` : path.slice(1);
      if (!existsSync(join(pub, target))) { fail(`${r}: broken link ${href}`); continue; }
      if (frag && target.endsWith(".html") && !ids.get(target)?.has(frag)) fail(`${r}: no #${frag} in ${target}`);
    }
  }

  // llms.txt, llms-full.txt, security.txt
  const txt = (f) => (existsSync(join(pub, f)) ? readFileSync(join(pub, f), "utf8") : (fail(`missing ${f}`), ""));
  const llms = txt("llms.txt"), full = txt("llms-full.txt"), sec = txt(".well-known/security.txt");
  if (!llms.startsWith("# crosstalk\n\n> ")) fail("llms.txt: no title and summary");
  for (const p of pages) { if (!llms.includes(SITE_URL + p.path)) fail(`llms.txt: no link to ${p.path}`); if (!full.includes(`# ${p.h1}\n`)) fail(`llms-full.txt: no ${p.h1}`); }
  for (const k of ["Contact: https://github.com/Frontier-Labs-India/crosstalk/security/advisories/new", "Expires: ", "Preferred-Languages: en", `Canonical: ${SITE_URL}/.well-known/security.txt`]) if (!sec.includes(k)) fail(`security.txt: no ${k}`);
  // Markdown twins, facts.json, robots.txt
  for (const p of pages) {
    const md = txt(p.md.slice(1));
    if (!md.startsWith(`# ${p.h1}\n`) || md.includes("CLAIM-PENDING")) fail(`${p.md}: not the page's Markdown twin`);
    if (!readFileSync(join(pub, p.path.slice(1), "index.html"), "utf8").includes(`<link rel="alternate" type="text/markdown" href="${p.md}"`)) fail(`${p.path}: no rel=alternate to ${p.md}`);
  }
  if (!txt("index.md").startsWith("# crosstalk\n") || !home.includes('<link rel="alternate" type="text/markdown" href="/index.md"')) fail("index.md: missing or not linked from the home page");
  try {
    const fj = JSON.parse(txt("facts.json"));
    if (fj.version !== VERSION || fj.install?.command !== INSTALL_CMD || fj.security?.endToEndEncryption !== false || fj.docs?.length !== pages.length) fail("facts.json: version, install, security or docs out of step");
  } catch (e) { fail(`facts.json does not parse: ${e.message}`); }
  const rob = txt("robots.txt");
  for (const k of ["User-agent: *", "Allow: /", `Sitemap: ${SITE_URL}/sitemap.xml`, "User-agent: OAI-SearchBot", "User-agent: Claude-SearchBot", "User-agent: PerplexityBot"]) if (!rob.includes(k)) fail(`robots.txt: no ${k}`);
  if (/^Disallow: \/\s*$/m.test(rob)) fail("robots.txt: disallows the whole site");
  if (Date.parse(SECURITY_EXPIRES) - Date.now() < 30 * 86400e3) fail(`security.txt expires ${SECURITY_EXPIRES}: move SECURITY_EXPIRES a year out`);

  // origins named anywhere in served text files (placeholders such as https://<your-hub> are not origins)
  const allowed = [...ALLOWED_ORIGINS, ...(config.analyticsSrc ? [new URL(config.analyticsSrc).origin] : [])];
  for (const f of all) {
    if (!/\.(html|xml|txt|webmanifest|svg|css|js|md|json)$/.test(f) && !f.endsWith("CNAME")) continue;
    if (readFileSync(f, "utf8").includes("CLAIM-PENDING")) fail(`${rel(f)}: serves a CLAIM-PENDING marker`);
    for (const [u] of readFileSync(f, "utf8").matchAll(/https?:\/\/[^\s"'<>)\]]+/g))
      if (!/^https?:\/\/(<|&lt;|\\u003c|`)/.test(u) && !allowed.some((o) => u.startsWith(o))) fail(`${rel(f)}: unexpected origin ${u}`);
  }

  // zero external requests with this config.json; with every option set, every page carries the tags and nothing else
  const noConfig = { googleSiteVerification: null, bingSiteVerification: null, analyticsSrc: null, analyticsAttributes: null };
  const sample = { googleSiteVerification: "g-token", bingSiteVerification: "b-token", analyticsSrc: "https://stats.example.org/script.js", analyticsAttributes: { "data-domain": "crosstalk.frontier-labs.in" } };
  const renderedPages = (cfg) => Object.entries(render(cfg)).filter(([f]) => f.endsWith(".html"));
  for (const [f, h] of renderedPages(noConfig)) { const ext = loads(h).filter(external); if (ext.length) fail(`${f}: loads ${ext.join(", ")} with no config`); }
  for (const [f, h] of renderedPages(sample)) {
    for (const t of ['<meta name="google-site-verification" content="g-token">', '<meta name="msvalidate.01" content="b-token">', '<script defer src="https://stats.example.org/script.js" data-domain="crosstalk.frontier-labs.in"></script>'])
      if (!h.includes(t)) fail(`${f}: config option missing: ${t}`);
    const ext = loads(h).filter(external);
    if (ext.length !== 1 || ext[0] !== sample.analyticsSrc) fail(`${f}: with the sample config loads ${ext.join(", ")}`);
  }
  for (const f of htmls) { const ext = loads(readFileSync(f, "utf8")).filter(external).filter((u) => u !== config.analyticsSrc); if (ext.length) fail(`${rel(f)}: loads ${ext.join(", ")}`); }

  // weight per page: the HTML plus everything it loads from this site (og.png is for link previews only)
  let heaviest = ["", 0];
  for (const f of htmls) {
    const h = readFileSync(f, "utf8");
    for (const u of loads(h).filter((u) => !external(u) && u.startsWith("/"))) if (!existsSync(join(pub, u))) fail(`${rel(f)}: loads missing ${u}`);
    const w = statSync(f).size + [...new Set(loads(eager(h)).filter((u) => !external(u) && u.startsWith("/")))].reduce((n, u) => n + (existsSync(join(pub, u)) ? statSync(join(pub, u)).size : 0), 0);
    if (w > BUDGET) fail(`${rel(f)}: page weight ${w} > ${BUDGET}`);
    if (w > heaviest[1]) heaviest = [rel(f), w];
  }
  console.log(`${htmls.length} pages (${pages.length} docs), sitemap ${locs.length} URLs, heaviest ${heaviest[0]} ${(heaviest[1] / 1024).toFixed(1)} KB`);
  if (fails.length) { console.error(fails.join("\n")); process.exit(1); }
  console.log("check ok");
}
