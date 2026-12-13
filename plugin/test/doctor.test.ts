// crossctl doctor and claudex's version guard, against a stubbed `claude` on PATH and the in-process test hub.
import { test, expect, afterAll } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testHub } from "./helpers";
import { MIN_CLAUDE, versionState } from "../src/doctor";

const ROOT = join(import.meta.dir, "..", "..");
const CROSSCTL = join(ROOT, "plugin", "bin", "crossctl.ts");
const TESTED = JSON.parse(readFileSync(join(ROOT, "plugin", "tested-with.json"), "utf8")).claudeCode as { min: string; testedLatest: string; testedOn: string };
const bump = (v: string) => v.replace(/\d+$/, (n) => String(Number(n) + 1));
const NEWER = bump(TESTED.testedLatest), OLD = "2.1.80";
const t = testHub();
const tmps: string[] = [];
const scratch = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmps.push(d); return d; };
afterAll(() => { t.hub.stop(); for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

// A scratch HOME, project and bin whose `claude --version` prints `version` (or `raw`), else "claude-ran".
function box(version: string | null, raw?: string) {
  const tmp = scratch("cross-doc-");
  const home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  if (version !== null || raw) {
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nif [ "$1" = --version ]; then echo '${raw ?? `${version} (Claude Code)`}'; else echo claude-ran; fi\n`);
    chmodSync(join(bin, "claude"), 0o755);
  }
  // PATH: the stub dir, then bun's dir and the system dirs only (never a real claude from ~/.local/bin)
  const path = `${bin}:${join(process.execPath, "..")}:/usr/bin:/bin`;
  return { tmp, home, proj, bin, path };
}
function join_(b: ReturnType<typeof box>, peer: string, hub = t.cfg(peer).hub, mode = 0o600) {
  mkdirSync(join(b.proj, ".claude"), { recursive: true });
  writeFileSync(join(b.proj, ".claude", "cross.json"), JSON.stringify({ peer }));
  const dir = join(b.home, ".claude", "channels", "cross");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${peer}.env`), `CROSS_HUB=${hub}\nCROSS_TOKEN=${t.cfg(peer).token}\n`);
  chmodSync(join(dir, `${peer}.env`), mode);
}
// async: the test hub runs in this process and must keep answering while crossctl probes it
async function run(b: ReturnType<typeof box>, ...args: string[]) {
  const p = Bun.spawn([process.execPath, "--no-env-file", CROSSCTL, ...args],
    { cwd: b.proj, env: { HOME: b.home, PATH: b.path, CROSS_PROJECT_DIR: b.proj }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  return { out, err, code };
}
function claudex(b: ReturnType<typeof box>, env: Record<string, string> = {}) {
  const p = Bun.spawnSync(["bash", "-c", `source ${join(ROOT, "scripts", "claudex.sh")}; claudex`],
    { cwd: b.proj, env: { HOME: b.home, PATH: b.path, CROSS_AUTO_UPDATE: "0", ...env } });
  return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode };
}

test("versionState: ok inside [min, testedLatest], newer above, old below min; malformed is unknown", () => {
  const tw = { min: "2.1.81", testedLatest: "2.1.346", testedOn: "x" };
  expect(versionState("2.1.81", tw)).toBe("ok");
  expect(versionState("2.1.346", tw)).toBe("ok");
  expect(versionState("2.1.347", tw)).toBe("newer");
  expect(versionState("3.0.0", tw)).toBe("newer");
  expect(versionState("2.1.80", tw)).toBe("old");
  expect(versionState("2.0.999", tw)).toBe("old");
  expect(versionState("junk", tw)).toBe("unknown");
});

test("tested-with.json: min is 2.1.81 (permission relay) and equals the code's fallback; testedLatest and testedOn are set", () => {
  expect(TESTED.min).toBe("2.1.81");
  expect(MIN_CLAUDE).toBe(TESTED.min);
  expect(TESTED.testedLatest).toMatch(/^\d+\.\d+\.\d+$/);
  expect(TESTED.testedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

test("doctor --guard: silent when tested, one line when newer, exit 3 with the upgrade hint when too old, silent without a usable claude", async () => {
  expect(await run(box(TESTED.testedLatest), "doctor", "--guard")).toEqual({ out: "", err: "", code: 0 });
  const n = await run(box(NEWER), "doctor", "--guard");
  expect(n.code).toBe(0);
  expect(n.out).toBe("");
  expect(n.err).toBe(`crosstalk: Claude Code ${NEWER} is newer than the latest tested (${TESTED.testedLatest}): works so far; not yet verified\n`);
  const o = await run(box(OLD), "doctor", "--guard");
  expect(o.code).toBe(3);
  expect(o.err.trim().split("\n").length).toBe(1);
  expect(o.err).toContain(`Claude Code ${OLD} is older than ${TESTED.min}`);
  expect(o.err).toContain("claude update");
  expect(o.err).toContain("CROSS_SKIP_VERSION_CHECK=1");
  expect(await run(box(null), "doctor", "--guard")).toEqual({ out: "", err: "", code: 0 });
  expect(await run(box(null, "claude-ran"), "doctor", "--guard")).toEqual({ out: "", err: "", code: 0 });
});

test("claudex: starts on tested and newer (one line), refuses too old unless CROSS_SKIP_VERSION_CHECK=1", async () => {
  expect(claudex(box(TESTED.testedLatest))).toEqual({ out: "claude-ran\n", err: "", code: 0 });
  const n = claudex(box(NEWER));
  expect(n.out).toBe("claude-ran\n");
  expect(n.err).toContain("works so far; not yet verified");
  expect(n.code).toBe(0);
  const o = box(OLD);
  const r = claudex(o);
  expect(r.out).toBe("");
  expect(r.err).toContain(`older than ${TESTED.min}`);
  expect(r.code).toBe(1);
  expect(claudex(o, { CROSS_SKIP_VERSION_CHECK: "1" })).toEqual({ out: "claude-ran\n", err: "", code: 0 });
  // claude's own --version output unparseable (an old stub, a wrapper): never blocks
  expect(claudex(box(null, "claude-ran")).out).toBe("claude-ran\n");
});

test("doctor: all ok on a joined project with a reachable hub (exit 0), and plain lines", async () => {
  const b = box(TESTED.testedLatest);
  join_(b, "alice");
  const r = await run(b, "doctor");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`ok    claude: ${TESTED.testedLatest}`);
  expect(r.out).toContain(`ok    bun: ${Bun.version}`);
  expect(r.out).toMatch(/ok    plugin: crosstalk@crosstalk \d+\.\d+\.\d+/);
  expect(r.out).toContain("ok    credentials:");
  expect(r.out).toContain("ok    hub: reachable");
  expect(r.out).not.toContain("FAIL");
  expect(r.out).not.toContain("\x1b[");
  expect(r.out).not.toContain(t.cfg("alice").token);
});

test("doctor: newer than tested is a note, never a failure", async () => {
  const b = box(NEWER);
  join_(b, "alice");
  const r = await run(b, "doctor");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`note  claude: ${NEWER} is newer than the latest tested (${TESTED.testedLatest}): works so far; not yet verified`);
});

test("doctor: too old, missing claude, loose token file mode and an unreachable hub each fail (exit 1)", async () => {
  const o = box(OLD);
  join_(o, "alice");
  const r = await run(o, "doctor");
  expect(r.code).toBe(1);
  expect(r.out).toContain(`FAIL  claude: ${OLD} is older than ${TESTED.min}`);
  expect(r.out).toContain("claude update");

  const m = box(null);
  join_(m, "alice");
  const mr = await run(m, "doctor");
  expect(mr.code).toBe(1);
  expect(mr.out).toContain("FAIL  claude: not found");

  const p = box(TESTED.testedLatest);
  join_(p, "alice", undefined, 0o644);
  const pr = await run(p, "doctor");
  expect(pr.code).toBe(1);
  expect(pr.out).toMatch(/FAIL  credentials: .*alice\.env mode 0644/);

  const u = box(TESTED.testedLatest);
  join_(u, "alice", "wss://unreachable.invalid/v1/ws");
  const ur = await run(u, "doctor");
  expect(ur.code).toBe(1);
  expect(ur.out).toContain("FAIL  hub: unreachable");
});

test("doctor: not joined is a note; local mode checks the listener; an install's update origin and plugin id are shown", async () => {
  const b = box(TESTED.testedLatest);
  const r = await run(b, "doctor");
  expect(r.code).toBe(0);
  expect(r.out).toContain("note  hub: this directory is not joined");
  expect(r.out).toContain("note  update origin: none (not an installed bundle)");

  // local mode on the test hub's port: a listener this user owns, answering /v1/health
  const dest = join(b.home, ".local", "share", "claude-cross");
  mkdirSync(join(dest, "local"), { recursive: true });
  writeFileSync(join(dest, "local", "local.json"), JSON.stringify({ port: t.hub.port }));
  writeFileSync(join(dest, "update.json"), JSON.stringify({ base: "https://hub.example.org" }));
  writeFileSync(join(dest, ".plugin-id"), "crosstalk@crosstalk\n");
  const l = await run(b, "doctor");
  expect(l.out).toContain(`ok    local hub: 127.0.0.1:${t.hub.port} (yours, healthy)`);
  expect(l.out).toContain("ok    update origin: https://hub.example.org");
  expect(l.out).toContain("(registered as crosstalk@crosstalk)");
  expect(l.code).toBe(0);

  writeFileSync(join(dest, "update.json"), JSON.stringify({ base: "http://evil.example" }));
  writeFileSync(join(dest, "local", "local.json"), JSON.stringify({ port: 1 }));
  const bad = await run(b, "doctor");
  expect(bad.out).toContain("FAIL  update origin:");
  expect(bad.out).toContain("note  local hub: 127.0.0.1:1 not running");
  expect(bad.code).toBe(1);
});

test("doctor: a project on the local hub while it is down is a note (claudex starts it), not a failure", async () => {
  const b = box(TESTED.testedLatest);
  join_(b, "alice", "ws://127.0.0.1:1/v1/ws");
  const dest = join(b.home, ".local", "share", "claude-cross", "local");
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "local.json"), JSON.stringify({ port: 1 }));
  const r = await run(b, "doctor");
  expect(r.out).toContain("note  hub: the local hub (127.0.0.1:1) is not running; claudex starts it when needed");
  expect(r.out).not.toContain("FAIL");
  expect(r.out).not.toContain("local hub: 127.0.0.1:1 not running"); // said once, under hub
  expect(r.code).toBe(0);
});

test("doctor: a broken .claude/cross.json is a FAIL with the reason, not 'not joined'", async () => {
  const b = box(TESTED.testedLatest);
  mkdirSync(join(b.proj, ".claude"));
  writeFileSync(join(b.proj, ".claude", "cross.json"), "{not json");
  const r = await run(b, "doctor");
  expect(r.out).toContain("FAIL  hub: cross: invalid JSON in");
  expect(r.out).not.toContain("not joined");
  expect(r.code).toBe(1);
});

test("update-tested-with.sh bumps testedLatest and testedOn, keeps min, refuses a bad version", async () => {
  const f = join(scratch("cross-tw-"), "tested-with.json");
  writeFileSync(f, JSON.stringify({ claudeCode: { min: "2.1.81", testedLatest: "2.1.1", testedOn: "2000-01-01" } }));
  const sh = (v: string) => Bun.spawnSync(["bash", join(ROOT, "scripts", "update-tested-with.sh"), v, f]);
  expect(sh("2.1.400").exitCode).toBe(0);
  const j = JSON.parse(readFileSync(f, "utf8")).claudeCode;
  expect(j).toEqual({ min: "2.1.81", testedLatest: "2.1.400", testedOn: new Date().toISOString().slice(0, 10) });
  const bad = sh("2.1.400; rm -rf /");
  expect(bad.exitCode).toBe(2);
  expect(JSON.parse(readFileSync(f, "utf8")).claudeCode.testedLatest).toBe("2.1.400");
});
