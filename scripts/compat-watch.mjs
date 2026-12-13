#!/usr/bin/env node
// Docs-drift watcher (Bun or Node 18+, no dependencies): fetches the Claude Code pages crosstalk's channel contract
// rests on, keeps only the relevant parts, normalises and hashes them, and compares with docs/compat/baseline.json
// (sha256 per page and section, plus short facts). No page text goes into git: the full previous copy is kept in a cache
// outside it (--cache, an actions cache in CI) to diff against; without a cached copy the issue lists the changed sections.
//
//   compat-watch.mjs [--offline <dir>] [--baseline <file>] [--out <dir>] [--update-baseline]
//
// --offline <dir>   read <dir>/<page>.md instead of fetching (tests)
// --cache <dir>     full copies (default $COMPAT_CACHE, else ~/.cache/compat-watch)
// --out <dir>       write <dir>/changes.json ([{page, hash, title, bodyFile}]) and one issue body per changed page
// --update-baseline accept the current content as the new baseline (a human runs this after reading the issue)
// Prints one line per page. Exit 0 whether or not something changed, 2 on a fetch or usage error.
// Secrets-free: it reads public pages only and needs no token; opening issues is the workflow's job (GITHUB_TOKEN).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BODY_MAX = 60_000; // GitHub caps an issue body at 65,536 characters

// Changelog lines that touch the channel contract. A bare "channel" would also catch Slack/Claude Tag channel entries.
export const CHANGELOG_RE = /--channels|claude\/channel|development-channels|channelsEnabled|allowedChannelPlugins|permission relay|channel (server|plugin|notification)s?/i;

export const PAGES = [
  { page: "channels-reference", url: "https://code.claude.com/docs/en/channels-reference.md", select: (t) => t },
  { page: "changelog", url: "https://code.claude.com/docs/en/changelog.md", select: changelogLines },
];

// Short phrases the contract tests (plugin/test/channel-contract.test.ts) depend on; one going missing is called out.
export const FACTS = {
  "channels-reference": ["claude/channel", "claude/channel/permission", "notifications/claude/channel", "notifications/claude/channel/permission_request",
    "notifications/claude/channel/permission", "request_id", "tool_name", "input_preview", "behavior", "letters, digits, and underscores"],
  changelog: ["--channels", "permission relay"],
};

/** Line endings, the docs site's agent frontmatter and "Documentation Index" banner, trailing spaces, blank-line runs. */
export function normalise(text) {
  let t = text.replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "");
  t = t.replace(/^(>.*\n)*>.*Documentation Index.*\n(>.*\n)*/m, "");
  return t.split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** Matching changelog bullets, each prefixed with its release ("2.1.81: * Added ..."), newest first as on the page. */
export function changelogLines(text) {
  let version = "?";
  const out = [];
  for (const l of text.split("\n")) {
    const v = /^\*\*(\d+\.\d+\.\d+)\*\*$/.exec(l.trim()) ?? /^#+\s*(\d+\.\d+\.\d+)\b/.exec(l.trim());
    if (v) version = v[1];
    else if (CHANGELOG_RE.test(l)) out.push(`${version}: ${l.trim()}`);
  }
  return out.join("\n") + "\n";
}

/** "## " headings outside code fences split the text into sections; a "# comment" in a fenced block is not a heading. */
export function sections(text) {
  const out = {};
  let head = "(top)", buf = [], fence = null;
  const flush = () => { if (buf.join("").trim()) out[head] = sha(buf.join("\n")); };
  for (const l of text.split("\n")) {
    const f = /^\s*(`{3,}|~{3,})/.exec(l);
    if (f && (fence === null || f[1][0] === fence[0] && f[1].length >= fence.length)) fence = fence === null ? f[1] : null;
    if (fence === null && !f && /^#{1,3} /.test(l)) { flush(); head = l.replace(/^#+ /, ""); buf = []; }
    buf.push(l);
  }
  flush();
  return out;
}

export const sha = (s) => createHash("sha256").update(s).digest("hex");

function unifiedDiff(a, b, page) {
  const d = mkdtempSync(join(tmpdir(), "compat-"));
  writeFileSync(join(d, "a"), a);
  writeFileSync(join(d, "b"), b);
  const r = spawnSync("diff", ["-u", "--label", `baseline/${page}`, "--label", `current/${page}`, join(d, "a"), join(d, "b")], { encoding: "utf8" });
  rmSync(d, { recursive: true, force: true });
  return r.stdout || "(diff unavailable)\n";
}

/** The issue body: what changed, the diff in a fence no line of it can close, how to accept. Capped below GitHub's limit. */
export function issueBody(c) {
  let diff = c.diff ?? "(no cached copy of the baseline version on this runner: compare the changed sections with the page)\n";
  if (diff.length > BODY_MAX - 3000) diff = diff.slice(0, BODY_MAX - 3000) + `\n... (diff cut; ${c.diff.length} characters in all)\n`;
  const longest = Math.max(0, ...(diff.match(/`+/g) ?? []).map((s) => s.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [
    `The relevant part of ${c.url} changed since the committed baseline (\`docs/compat/baseline.json\`).`,
    "",
    `- page: \`${c.page}\``,
    `- new hash: \`${c.hash}\``,
    `- changed sections: ${c.changed.length ? c.changed.map((s) => `\`${s.replace(/`/g, "'")}\``).join(", ") : "(whole page)"}`,
    ...(c.missing?.length ? [`- **facts the contract tests rely on, no longer found:** ${c.missing.map((f) => `\`${f}\``).join(", ")}`] : []),
    "",
    "Read the diff against the channel contract (plugin/test/channel-contract.test.ts), fix what needs fixing, then accept the new baseline in a reviewed commit: `bun scripts/compat-watch.mjs --update-baseline`. Nothing is merged automatically.",
    "",
    `${fence}diff`,
    diff.trimEnd(),
    fence,
    "",
  ].join("\n");
}

const MAX_BYTES = 8 * 1024 * 1024; // the changelog page is about 1.6 MB

async function fetchPage(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { "user-agent": "compat-watch" } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error(`${url}: larger than ${MAX_BYTES} bytes`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error(`${url}: larger than ${MAX_BYTES} bytes`);
  return text;
}

export async function run(args) {
  const opt = (n) => { const i = args.indexOf(n); if (i < 0) return undefined; const v = args[i + 1]; if (!v || v.startsWith("--")) throw new Error(`${n} needs a value`); return v; };
  const offline = opt("--offline"), out = opt("--out"), update = args.includes("--update-baseline");
  const baselineFile = opt("--baseline") ?? join(ROOT, "docs", "compat", "baseline.json");
  // Full copies live only here, never in git: <cache>/<page>.<sha256>.txt, kept for the baseline's hash and the latest.
  const cache = opt("--cache") ?? process.env.COMPAT_CACHE ?? join(process.env.HOME || tmpdir(), ".cache", "compat-watch");
  let baseline = { pages: {} };
  try { baseline = JSON.parse(readFileSync(baselineFile, "utf8")); } catch {}
  const changes = [], next = { note: "sha256 of the normalised relevant text, per page and per section, and short facts the contract tests rely on. No page text is kept in git; full copies are cached outside it. Update with: bun scripts/compat-watch.mjs --update-baseline", pages: {} };
  mkdirSync(cache, { recursive: true });
  for (const p of PAGES) {
    const raw = offline ? readFileSync(join(offline, `${p.page}.md`), "utf8") : await fetchPage(p.url);
    const text = p.select(normalise(raw)), hash = sha(text), secs = sections(text);
    const old = baseline.pages?.[p.page];
    const facts = old?.facts ?? FACTS[p.page] ?? [];
    const missing = facts.filter((f) => !text.includes(f));
    next.pages[p.page] = { url: p.url, hash, sections: secs, facts: FACTS[p.page] ?? facts };
    const copy = (h) => join(cache, `${p.page}.${h}.txt`);
    writeFileSync(copy(hash), text);
    for (const f of readdirSync(cache)) // prune: keep the baseline's copy and the current one
      if (f.startsWith(`${p.page}.`) && f !== `${p.page}.${hash}.txt` && (update || f !== `${p.page}.${old?.hash}.txt`)) rmSync(join(cache, f), { force: true });
    if (update) { console.log(`${p.page}: baseline updated`); continue; }
    if (old?.hash === hash) { console.log(`${p.page}: unchanged`); continue; }
    if (!old) { console.log(`${p.page}: no baseline yet (run --update-baseline)`); continue; }
    let oldText = null;
    try { oldText = readFileSync(copy(old.hash), "utf8"); } catch {}
    const keys = new Set([...Object.keys(old.sections ?? {}), ...Object.keys(secs)]);
    const changed = [...keys].filter((k) => old.sections?.[k] !== secs[k]);
    console.log(`${p.page}: changed (${hash.slice(0, 12)})${missing.length ? `, facts missing: ${missing.length}` : ""}`);
    changes.push({ page: p.page, url: p.url, hash: hash.slice(0, 12), changed, missing,
      diff: oldText === null ? null : unifiedDiff(oldText, text, p.page) });
  }
  if (update) { mkdirSync(dirname(baselineFile), { recursive: true }); writeFileSync(baselineFile, JSON.stringify(next, null, 2) + "\n"); }
  if (out) {
    mkdirSync(out, { recursive: true });
    const list = changes.map((c) => {
      const bodyFile = join(out, `${c.page}.md`);
      writeFileSync(bodyFile, issueBody(c));
      return { page: c.page, hash: c.hash, title: `compat-watch: ${c.page} changed (${c.hash})`, bodyFile };
    });
    writeFileSync(join(out, "changes.json"), JSON.stringify(list, null, 2) + "\n");
  }
  return changes;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2)).catch((e) => { console.error(`compat-watch: ${e.message}`); process.exit(2); });
}
