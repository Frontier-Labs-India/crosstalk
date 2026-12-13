// scripts/compat-watch.mjs in --offline mode against small fixtures, and the workflow that runs it.
import { test, expect, afterAll } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore: plain .mjs
import { changelogLines, issueBody, normalise, sections } from "../../scripts/compat-watch.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(ROOT, "scripts", "compat-watch.mjs");
const FIX = join(import.meta.dir, "fixtures", "compat");
const tmps: string[] = [];
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const d = mkdtempSync(join(tmpdir(), "compat-watch-"));
  tmps.push(d);
  cpSync(FIX, join(d, "pages"), { recursive: true });
  return { d, pages: join(d, "pages"), baseline: join(d, "compat", "baseline.json"), out: join(d, "out"), cache: join(d, "cache") };
}
const watch = (s: ReturnType<typeof setup>, ...extra: string[]) => {
  const p = Bun.spawnSync([process.execPath, SCRIPT, "--offline", s.pages, "--baseline", s.baseline, "--cache", s.cache, ...extra]);
  return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode };
};
const changes = (s: ReturnType<typeof setup>) => JSON.parse(readFileSync(join(s.out, "changes.json"), "utf8"));

test("normalise drops the agent frontmatter and the Documentation Index banner; sections ignore # lines inside fences", () => {
  const n = normalise(readFileSync(join(FIX, "channels-reference.md"), "utf8"));
  expect(n.startsWith("# Channels reference\n")).toBe(true);
  expect(n).not.toContain("Documentation Index");
  expect(n).not.toContain("instructions:");
  expect(Object.keys(sections(n))).toEqual(["Channels reference", "Server options", "Notification format", "Relay"]);
});

test("changelogLines keeps only channel-contract entries, tagged with their release; Slack channel lines are not", () => {
  const l = changelogLines(normalise(readFileSync(join(FIX, "changelog.md"), "utf8")));
  expect(l.trim().split("\n")).toEqual(["9.9.2: * Fixture: `--channels` gains permission relay", "9.9.1: * Fixture: `--channels` first appears"]);
});

test("unchanged pages: no changes; a changed section: one change with a unified diff, its section and a hash title", () => {
  const s = setup();
  expect(watch(s, "--update-baseline").code).toBe(0);
  const r = watch(s, "--out", s.out);
  expect(r.code).toBe(0);
  expect(r.out).toBe("channels-reference: unchanged\nchangelog: unchanged\n");
  expect(changes(s)).toEqual([]);

  const f = join(s.pages, "channels-reference.md");
  writeFileSync(f, readFileSync(f, "utf8").replace("carries content and meta;", "carries content, meta and ts;"));
  // a release with nothing channel-related does not count as a change
  const c = join(s.pages, "changelog.md");
  writeFileSync(c, readFileSync(c, "utf8").replace("**9.9.3**", "**9.9.4**\n\n* Fixed a typo in /help\n\n**9.9.3**"));
  watch(s, "--out", s.out);
  const [ch, ...rest] = changes(s);
  expect(rest).toEqual([]);
  expect(ch.page).toBe("channels-reference");
  expect(ch.title).toBe(`compat-watch: channels-reference changed (${ch.hash})`);
  expect(ch.hash).toMatch(/^[0-9a-f]{12}$/);
  const body = readFileSync(ch.bodyFile, "utf8");
  expect(body).toContain("\n-Method notifications/claude/channel carries content and meta;");
  expect(body).toContain("\n+Method notifications/claude/channel carries content, meta and ts;");
  expect(body).not.toContain("no longer found");
  expect(body).toContain("changed sections: `Notification format`");
  expect(body).toContain("--update-baseline");
  expect(require("node:fs").readdirSync(tmpdir()).filter((f: string) => f.startsWith("compat-") && !f.startsWith("compat-watch-") && !f.startsWith("compat-run-"))).toEqual([]); // the diff's scratch dir is removed

  // a new channel entry in the changelog
  writeFileSync(c, readFileSync(c, "utf8").replace("* Fixed a typo in /help", "* Fixed `--channels` dropping meta keys"));
  watch(s, "--out", s.out);
  expect(changes(s).map((x: any) => x.page)).toEqual(["channels-reference", "changelog"]);
  // the cache keeps only the baseline's copy and the current one per page
  expect(readdirSync(s.cache).filter((x) => x.startsWith("channels-reference.")).length).toBe(2);
  // accepting the baseline makes both quiet again
  watch(s, "--update-baseline");
  watch(s, "--out", s.out);
  expect(changes(s)).toEqual([]);
});

test("issue body: the diff fence outlasts any backtick run in the diff, and long diffs are cut below GitHub's limit", () => {
  const b = issueBody({ page: "p", url: "u", hash: "h", changed: ["S"], diff: "+````\n+x\n" });
  expect(b).toContain("`````diff\n+````\n+x\n`````");
  const big = issueBody({ page: "p", url: "u", hash: "h", changed: [], diff: "+x\n".repeat(40000) });
  expect(big.length).toBeLessThan(65536);
  expect(big).toContain("diff cut");
});

test("no cache: the first run with a matching baseline just records; a change without a cached copy lists sections; lost facts are called out", () => {
  const s = setup();
  watch(s, "--update-baseline");
  rmSync(s.cache, { recursive: true });
  watch(s, "--out", s.out);
  expect(changes(s)).toEqual([]);
  expect(readdirSync(s.cache).sort()).toHaveLength(2); // recorded
  rmSync(s.cache, { recursive: true });
  const f = join(s.pages, "channels-reference.md");
  writeFileSync(f, readFileSync(f, "utf8").replace("with behavior.", "with outcome."));
  watch(s, "--out", s.out);
  const [ch] = changes(s);
  const body = readFileSync(ch.bodyFile, "utf8");
  expect(body).toContain("no cached copy of the baseline version");
  expect(body).toContain("changed sections: `Relay`");
  expect(body).toContain("no longer found:** `behavior`");
});

test("a missing offline page is an error (exit 2), not a silent pass", () => {
  const s = setup();
  rmSync(join(s.pages, "changelog.md"));
  const r = watch(s);
  expect(r.code).toBe(2);
  expect(r.err).toContain("compat-watch:");
});

test("the committed baseline holds hashes and short facts only, no page text", () => {
  const b = JSON.parse(readFileSync(join(ROOT, "docs", "compat", "baseline.json"), "utf8"));
  expect(existsSync(join(ROOT, "docs", "compat", "baseline"))).toBe(false);
  for (const page of ["channels-reference", "changelog"]) {
    expect(b.pages[page].hash).toMatch(/^[0-9a-f]{64}$/);
    for (const h of Object.values(b.pages[page].sections)) expect(h).toMatch(/^[0-9a-f]{64}$/);
    for (const f of b.pages[page].facts) expect(f.length).toBeLessThan(60);
  }
  expect(readFileSync(join(ROOT, "docs", "compat", "baseline.json"), "utf8").length).toBeLessThan(6000);
});

const wf = (name: string) => {
  const raw = readFileSync(join(ROOT, ".github", "workflows", name), "utf8");
  return { raw, y: Bun.YAML.parse(raw) as any };
};
const steps = (y: any) => Object.values(y.jobs).flatMap((j: any) => j.steps);

for (const name of ["compat-watch.yml", "ci.yml"]) test(`${name}: actions pinned to full commit SHAs, bun 1.4.5, no untrusted expressions in run steps`, () => {
  const { y } = wf(name);
  for (const s of steps(y)) {
    if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    if (s.uses?.startsWith("oven-sh/setup-bun@")) expect(s.with["bun-version"]).toBe("1.4.5");
    if (s.run) expect(s.run).not.toContain("${{");
    if (s.uses?.startsWith("actions/checkout@")) expect(s.with["persist-credentials"]).toBe(false);
  }
});

test("compat-watch.yml: weekly + manual, issues write / contents read only, dedupes by hash, uses body files, never merges", () => {
  const { y, raw } = wf("compat-watch.yml");
  expect(y.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* [0-6]$/);
  expect("workflow_dispatch" in y.on).toBe(true);
  expect(y.permissions).toEqual({ issues: "write", contents: "read" });
  const run = steps(y).map((s: any) => s.run ?? "").join("\n");
  expect(run).toMatch(/scripts\/compat-watch\.mjs .*--out/);
  expect(run).toContain("--search");
  expect(run).toContain("--body-file");
  expect(run).toContain("--cache");
  expect(steps(y).some((s: any) => s.uses?.startsWith("actions/cache@"))).toBe(true);
  expect(raw).not.toMatch(/gh pr |secrets\./);
});
