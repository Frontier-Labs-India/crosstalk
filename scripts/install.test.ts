import { test, expect, afterAll } from "bun:test";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authenticate, hashToken, newInvite } from "../hub/src/auth";
import { testHub } from "../plugin/test/helpers";
import { keysFile, sigFile, statement, testKey, type TestKey } from "../plugin/test/release-helpers";
import type { Keys } from "../plugin/src/release";

const ROOT = join(import.meta.dir, "..");
const RC = "source ~/.local/share/claude-cross/scripts/claudex.sh";
const t = testHub();
const procs: { kill(): void }[] = [];
afterAll(() => { t.hub.stop(); for (const p of procs) p.kill(); });

// Packs the working tree (build-dist.sh refuses a dirty tree otherwise; see the dirty-tree test), pinning the given
// release keys (none by default), never the repository's real ones: the tests sign with throwaway keys.
const keysPath = (k: Keys) => { const f = join(mkdtempSync(join(tmpdir(), "cross-keys-")), "release-keys.json"); writeFileSync(f, JSON.stringify(k)); return f; };
const NO_KEYS = keysFile([]);
const build = (dist: string, keys: Keys = NO_KEYS) =>
  Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), dist], { env: { ...process.env, CROSS_DIST_ALLOW_DIRTY: "1", CROSS_DIST_RELEASE_KEYS: keysPath(keys) } });
/** Signs a built dist as release-sign.sh would (overrides change the statement: a replay, another version...). */
function signDist(dist: string, k: TestKey, over: Partial<Parameters<typeof statement>[0]> = {}) {
  const v = JSON.parse(readFileSync(join(dist, "dl", "version.json"), "utf8"));
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const st = statement({ version: v.version, tarball: sha(join(dist, "dl", "claude-cross.tar.gz")), installer: sha(join(dist, "install.sh")), signedAt: at, keyId: k.id, ...over });
  writeFileSync(join(dist, "dl", "version.json.sig"), sigFile(st, k));
}
// Waits for the whole "Serving HTTP ... port N ...\n" line: stopping mid-line closes the pipe before python writes
// the newline, and python then dies of a broken pipe.
async function serve(dir: string) {
  const srv = Bun.spawn(["python3", "-u", "-m", "http.server", "0", "--bind", "127.0.0.1", "--directory", dir], { stdout: "pipe", stderr: "pipe" });
  procs.push(srv);
  let buf = "";
  for await (const c of srv.stdout) { buf += new TextDecoder().decode(c); const m = /port (\d+).*\n/.exec(buf); if (m) return `http://127.0.0.1:${m[1]}`; }
  throw new Error("http.server did not start");
}
// claude stub: logs its arguments and keeps marketplaces and plugins in files, listed the way Claude Code lists them
// (a marketplace's Source line shows its folder, ~/.local/share/claude-cross, so a bare "claude-cross" grep would match it).
// add reads the marketplace's name from the folder's manifest; install refuses a plugin that manifest does not list.
function claudeStub(bin: string, tmp: string) {
  const log = join(tmp, "claude.log");
  writeFileSync(join(bin, "claude"), `#!/bin/sh
echo "$*" >> ${log}
mk=${tmp}/mk pl=${tmp}/pl
dir_of() { awk -v n="  ❯ $1" '$0 == n { getline; sub(/.*Folder \\(/, ""); sub(/\\)$/, ""); print }' $mk 2>/dev/null; }
drop() { awk -v n="  ❯ $1" '$0 == n { getline; next } { print }' "$2" > "$2.t"; mv "$2.t" "$2"; }
case "$*" in
  "plugin marketplace list") cat $mk 2>/dev/null ;;
  "plugin list") cat $pl 2>/dev/null ;;
  "plugin marketplace add "*) n=$(sed -n 's/^  "name": *"\\([^"]*\\)".*/\\1/p' "$4/.claude-plugin/marketplace.json"); [ -n "$n" ] || exit 1
    printf '  ❯ %s\\n    Source: Folder (%s)\\n' "$n" "$4" >> $mk ;;
  "plugin marketplace update "*) [ -n "$(dir_of "$4")" ] || exit 1 ;;
  "plugin marketplace remove "*) [ -n "$(dir_of "$4")" ] || exit 1; drop "$4" $mk ;;
  "plugin install crosstalk@crosstalk"|"plugin install cross@claude-cross")
    case "$3" in crosstalk@crosstalk) : new-install-hook ;; esac
    d=$(dir_of "\${3#*@}"); grep -q "\\"name\\": *\\"\${3%@*}\\"" "$d/.claude-plugin/marketplace.json" 2>/dev/null || exit 1
    printf '  ❯ %s\\n    Version: x\\n' "$3" >> $pl ;;
  "plugin uninstall "*) case "$3" in cross@claude-cross) : old-uninstall-hook ;; esac
    grep -qx "  ❯ $3" $pl 2>/dev/null || exit 1; drop "$3" $pl ;;
esac
`);
  chmodSync(join(bin, "claude"), 0o755);
  return log;
}
async function install(base: string, args: string, o: { cwd: string; home: string; path: string; env?: Record<string, string> }) {
  const p = Bun.spawn(["bash", "-c", `curl -fsSL ${base}/install.sh | bash -s -- ${args}`], {
    cwd: o.cwd,
    env: { ...process.env, HOME: o.home, PATH: o.path, CROSS_BASE: base, CROSS_DEV: "1", CROSS_HUB_URL: `http://127.0.0.1:${t.hub.port}`, ...o.env },
    stdout: "pipe", stderr: "pipe",
  });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  return { code: await p.exited, out };
}

test("install.sh hands the invite code to crossctl join through the environment, never argv", () => {
  const sh = readFileSync(join(ROOT, "scripts", "install.sh"), "utf8");
  const joins = sh.split("\n").filter((l) => /crossctl\.ts" join/.test(l));
  expect(joins.length).toBeGreaterThan(0);
  for (const l of joins) {
    expect(l).toContain('CROSS_JOIN_CODE="$CODE" ');
    expect(l).not.toMatch(/join "\$CODE"/);
  }
  expect(sh).not.toMatch(/export CROSS_JOIN_CODE/);
});

test("install.sh passes the code as an argument too when the bundle's crossctl predates CROSS_JOIN_CODE", () => {
  const sh = readFileSync(join(ROOT, "scripts", "install.sh"), "utf8");
  const fn = /^code_arg\(\) \{.*\}$/m.exec(sh)![0];
  const tmp = mkdtempSync(join(tmpdir(), "cross-codearg-"));
  mkdirSync(join(tmp, "plugin", "bin"), { recursive: true });
  const run = (src: string) => {
    writeFileSync(join(tmp, "plugin", "bin", "crossctl.ts"), src);
    return Bun.spawnSync(["bash", "-c", `${fn}; DEST=${tmp} CODE=ABC; printf '[%s]' $(code_arg)`]).stdout.toString();
  };
  expect(run("const ENV_CODE = process.env.CROSS_JOIN_CODE")).toBe("[]"); // 0.5.0 and later: the env alone
  expect(run("old crossctl")).toBe("[ABC]"); // 0.4.x: positional as well
});

test("installer takes the invite code from CROSS_JOIN_CODE, so its own command line does not hold it", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  const r = await install(base, "hana", { cwd: proj, home, path: `${bin}:${process.env.PATH}`, env: { CROSS_JOIN_CODE: newInvite(t.db, Date.now()) } });
  expect(r.code, r.out).toBe(0);
  expect(existsSync(join(home, ".claude", "channels", "cross", "hana.env"))).toBe(true);
});

test("test temp dirs live under one per-run root (scripts/test-tmp.ts), removed when the run ends", () => {
  expect(tmpdir()).toMatch(/\/cross-test-run-[^/]+$/);
  expect(process.env.TMPDIR).toBe(tmpdir());
});

test("shell scripts parse with bash -n", () => {
  for (const s of ["install.sh", "build-dist.sh", "sync-protocol.sh", "claudex.sh", "release-keygen.sh", "release-sign.sh", "release-publish.sh"])
    expect(Bun.spawnSync(["bash", "-n", join(ROOT, "scripts", s)]).exitCode).toBe(0);
});

test("claudex pre-allows reads only inside the project and denies secret paths (R20)", () => {
  const out = Bun.spawnSync(["bash", "-c", `source ${join(ROOT, "scripts", "claudex.sh")}; echo "$CROSS_ALLOWED"; echo "$CROSS_DENIED"`]).stdout.toString();
  const [allowed, denied] = out.trim().split("\n").map((l) => l.split(","));
  const T = "mcp__plugin_crosstalk_crosstalk__";
  expect(allowed).toEqual([`${T}peers`, `${T}inbox`, `${T}send`, `${T}reply`, `${T}search_notes`, `${T}get_note`, `${T}get_standards`, `${T}get_slots`, `${T}report_outcome`, `${T}stage_notes`, "Read(./**)", "Grep(./**)"]);
  // R27: publishing needs the user's real agreement through the permission prompt.
  expect(allowed).not.toContain(`${T}publish_note`);
  expect(allowed).not.toContain(`${T}supersede_note`);
  expect(allowed.filter((a) => a.includes("publish") || a.includes("supersede"))).toEqual([]);
  for (const t of ["Read", "Grep"]) for (const p of ["~/.ssh/**", "~/.claude/channels/**", "~/.aws/**", "~/.config/**", "**/.env", "**/*.pem", "**/*.key",
    "**/.env.*", "**/.npmrc", "**/.git/config", "**/*credentials*", "**/id_*", "**/*.p12"])
    expect(denied).toContain(`${t}(${p})`);
});

test("claudex.sh sets CROSS_REPO cleanly even with CDPATH set", () => {
  const rel = join(ROOT, "scripts", "claudex.sh").slice(1); // relative to /, so cd consults CDPATH and would echo
  const p = Bun.spawnSync(["bash", "-c", `source ${rel}; printf '%s' "$CROSS_REPO"`], { cwd: "/", env: { ...process.env, CDPATH: "/", CROSS_REPO: "" } });
  expect(p.stdout.toString()).toBe(ROOT);
});

test("claudex in local mode makes sure the local hub runs and this project has joined it, from $HOME (no project bunfig/.env), and does not start on a refusal; otherwise it does not run it", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-cx-"));
  const home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho claude-ran\n");
  chmodSync(join(bin, "claude"), 0o755);
  const go = (rc: number) => {
    const p = Bun.spawnSync(["bash", "-c", `source ${join(ROOT, "scripts", "claudex.sh")}; crossctl() { echo "crossctl $* dir=$CROSS_PROJECT_DIR pwd=$PWD"; return ${rc}; }; claudex`],
      { cwd: proj, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CROSS_AUTO_UPDATE: "0" } });
    return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode };
  };
  expect(go(3).out).toBe("claude-ran\n"); // not in local mode: crossctl local is never run
  mkdirSync(join(home, ".local", "share", "claude-cross", "local"), { recursive: true });
  writeFileSync(join(home, ".local", "share", "claude-cross", "local", "local.json"), '{"port":47801}\n');
  expect(go(0)).toMatchObject({ out: `crossctl local --quiet dir=${proj} pwd=${home}\nclaude-ran\n`, code: 0 });
  // exit 3 (this local-mode project's hub unavailable, e.g. its port held by another user's program): shown, no session
  const bad = go(3);
  expect(bad.out).toBe(`crossctl local --quiet dir=${proj} pwd=${home}\n`);
  expect(bad.err).toContain("crosstalk: the local hub is not available (see the line above), so claude was not started");
  expect(bad.code).toBe(1);
  // any other failure (a taken peer name, an admin error, ...) is reported and claude starts anyway
  const other = go(1);
  expect(other.out).toBe(`crossctl local --quiet dir=${proj} pwd=${home}\nclaude-ran\n`);
  expect(other.err).toContain("local mode check failed (see the line above); starting anyway");
});

test("claudex with a foreign listener on the local port: a project on an https hub still starts; a local-mode project refuses", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-cx2-"));
  const home = join(tmp, "home"), bin = join(tmp, "bin"), remote = join(tmp, "remote"), fresh = join(tmp, "fresh");
  for (const d of [home, bin, join(remote, ".claude"), fresh, join(home, ".claude", "channels", "cross")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho claude-ran\n");
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "systemctl"), 0o755);
  const squatter = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) }); // not our hub
  try {
    mkdirSync(join(home, ".local", "share", "claude-cross", "local"), { recursive: true });
    writeFileSync(join(home, ".local", "share", "claude-cross", "local", "local.json"), JSON.stringify({ port: squatter.port }) + "\n");
    writeFileSync(join(remote, ".claude", "cross.json"), '{"peer":"remote"}\n');
    writeFileSync(join(home, ".claude", "channels", "cross", "remote.env"), "CROSS_HUB=wss://hub.example.org/v1/ws\nCROSS_TOKEN=tok_xxxxxxxxxxxxxxxxxxxxxxxx\n", { mode: 0o600 });
    const go = (cwd: string) => {
      const p = Bun.spawnSync(["bash", "-c", `source ${join(ROOT, "scripts", "claudex.sh")}; claudex`],
        { cwd, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CROSS_AUTO_UPDATE: "0" } });
      return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode };
    };
    const r = go(remote);
    expect(r.out).toBe("claude-ran\n");
    expect(r.err).toBe("");
    const l = go(fresh);
    expect(l.out).not.toContain("claude-ran");
    expect(l.err).toContain(`port ${squatter.port} on 127.0.0.1 is in use by another program`);
    expect(l.err).toContain("so claude was not started");
    expect(l.code).toBe(1);
    expect(existsSync(join(fresh, ".claude"))).toBe(false);
  } finally { squatter.stop(true); }
});

test("installer dry run: served dist, stubbed claude, writes token file and rc line, idempotent", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  const tar = Bun.spawnSync(["tar", "tzf", join(dist, "dl", "claude-cross.tar.gz")]).stdout.toString();
  expect(tar).toContain("plugin/bun.lock");
  expect(tar).toContain(".claude-plugin/marketplace.json");
  for (const f of ["LICENSE", "NOTICE"]) expect(tar.split("\n")).toContain(f);
  expect(tar).not.toMatch(/node_modules|\.superpowers|spike\/|plugin\/test\//);
  const base = await serve(dist);
  const log = claudeStub(bin, tmp);
  writeFileSync(join(home, ".bashrc"), "# rc\n");
  const o = { cwd: proj, home, path: `${bin}:${process.env.PATH}` };

  const r = await install(base, `${newInvite(t.db, Date.now())} gina`, o);
  expect(r.code, r.out).toBe(0);
  const envFile = join(home, ".claude", "channels", "cross", "gina.env");
  expect(statSync(envFile).mode & 0o777).toBe(0o600);
  const token = /CROSS_TOKEN=(\S+)/.exec(readFileSync(envFile, "utf8"))![1]!;
  expect(r.out).not.toContain(token);
  expect(r.out).toContain("claudex");
  expect(r.out).not.toContain("\x1b["); // not a terminal: plain output
  expect(r.out).toContain("crosstalk: [1/4] Checking requirements");
  expect(r.out).toMatch(/machine\s+gina/);
  expect(r.out).not.toContain("\u2500"); // plain summary: no box-drawing characters
  expect(r.out).toContain("-".repeat(60));
  expect(readFileSync(join(proj, ".claude", "cross.json"), "utf8")).toContain("gina");
  expect(readFileSync(join(home, ".bashrc"), "utf8")).toContain(RC);
  const calls = readFileSync(log, "utf8");
  expect(calls).toContain(`plugin marketplace add ${home}/.local/share/claude-cross`);
  expect(calls).toContain("plugin install crosstalk@crosstalk");
  expect(calls).toContain("plugin uninstall cross@claude-cross"); // the old id's removal is attempted even when absent,
  expect(r.out).not.toContain("failed"); // quietly
  expect(readFileSync(join(tmp, "pl"), "utf8")).toBe("  ❯ crosstalk@crosstalk\n    Version: x\n");
  expect(readFileSync(join(home, ".local", "share", "claude-cross", ".plugin-id"), "utf8")).toBe("crosstalk@crosstalk\n");
  expect(statSync(join(home, ".local", "share", "claude-cross", "plugin", "bin", "crossctl.ts")).isFile()).toBe(true);
  // R28: the update origin is pinned to where the installer came from
  expect(JSON.parse(readFileSync(join(home, ".local", "share", "claude-cross", "update.json"), "utf8"))).toEqual({ base });
  expect(existsSync(join(home, ".local", "share", "claude-cross", ".refresh-pending"))).toBe(false);

  // re-running is safe: token kept, rc line not duplicated; marketplace refreshed and the plugin reinstalled, because
  // Claude Code runs the plugin from a versioned cache copy that `plugin update` does not refresh at the same version
  const r2 = await install(base, "used-code gina", o);
  expect(r2.code, r2.out).toBe(0);
  expect(readFileSync(envFile, "utf8")).toContain(token);
  expect(readFileSync(join(home, ".bashrc"), "utf8").split(RC).length).toBe(2);
  const calls2 = readFileSync(log, "utf8").slice(calls.length);
  expect(calls2).not.toContain("plugin marketplace add");
  expect(calls2).toContain("plugin marketplace update crosstalk");
  expect(calls2.indexOf("plugin uninstall crosstalk@crosstalk")).toBeGreaterThan(-1);
  expect(calls2.indexOf("plugin install crosstalk@crosstalk")).toBeGreaterThan(calls2.indexOf("plugin uninstall crosstalk@crosstalk"));

  expect(r2.out).toContain("already");
  expect(r2.out).toContain("keeping the existing credentials");

  // a fresh invite for the taken name is refused by the hub (name_taken, code not burned): credentials kept
  const fresh = newInvite(t.db, Date.now());
  const r3 = await install(base, `${fresh} gina`, o);
  expect(r3.code, r3.out).toBe(0);
  expect(readFileSync(envFile, "utf8")).toContain(token);
  expect(t.db.query("SELECT used_at FROM invites WHERE code_hash=?").get(hashToken(fresh))).toEqual({ used_at: null });

  // re-running with a rotation code (/rotate gina) on the joined machine replaces the token
  writeFileSync(join(proj, ".claude", "cross.json"), `{"peer":"gina","tags":["x"]}\n`); // kept: recall reads its tags
  const r4 = await install(base, `${newInvite(t.db, Date.now(), "gina")} gina`, o);
  expect(r4.code, r4.out).toBe(0);
  const token2 = /CROSS_TOKEN=(\S+)/.exec(readFileSync(envFile, "utf8"))![1]!;
  expect(token2).not.toBe(token);
  expect(authenticate(t.db, token2)).toBe("gina");
  expect(authenticate(t.db, token)).toBeNull();
  expect(r4.out).not.toContain(token2);
  expect(statSync(envFile).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(proj, ".claude", "cross.json"), "utf8"))).toEqual({ peer: "gina", tags: ["x"] });
}, 60_000);

// The same run on a terminal: script(1) gives the installer a pty for stdout and /dev/tty, and types `input` into it.
async function installTty(base: string, args: string, input: string, o: { cwd: string; home: string; path: string; env?: Record<string, string> }) {
  const cmd = `curl -fsSL ${base}/install.sh | bash -s -- ${args}`;
  const p = Bun.spawn(["script", "-qec", cmd, "/dev/null"], {
    cwd: o.cwd, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, HOME: o.home, PATH: o.path, CROSS_BASE: base, CROSS_DEV: "1", CROSS_HUB_URL: `http://127.0.0.1:${t.hub.port}`, NO_COLOR: "", ...o.env },
  });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  return { code: await p.exited, out };
}
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "\n");

test("installer on a terminal: asks for a missing name on /dev/tty, re-asks an invalid name; colours, steps, spinner, summary", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  const o = { cwd: proj, home, path: `${bin}:${process.env.PATH}` };
  const r = await installTty(base, newInvite(t.db, Date.now()), "My Laptop\ntty-box\n", o);
  expect(r.code, r.out).toBe(0);
  const out = plain(r.out);
  expect(out).toContain("Name for this machine");
  expect(out).toContain("invalid name 'My Laptop'");
  expect(r.out).toContain("\x1b[32m\u2713"); // green tick
  expect(out).toMatch(/\[1\/4\] Checking requirements[\s\S]*\[2\/4\][\s\S]*\[3\/4\] Joining the hub as tty-box[\s\S]*\[4\/4\]/);
  expect(out).toMatch(/[\u280b\u2819\u2839\u2838\u283c\u2834\u2826\u2827\u2807\u280f] /); // a spinner frame
  expect(out).toContain("crosstalk is ready");
  expect(out).toMatch(/machine\s+tty-box/);
  expect(out).toMatch(/next\s+.*claudex/);
  const token = /CROSS_TOKEN=(\S+)/.exec(readFileSync(join(home, ".claude", "channels", "cross", "tty-box.env"), "utf8"))![1]!;
  expect(r.out).not.toContain(token);

  // NO_COLOR on a terminal: no colour codes; a code the hub refuses: one line saying what to try
  const bad = await installTty(base, "nope-code tty-two", "", { ...o, env: { NO_COLOR: "1" } });
  expect(bad.code).not.toBe(0);
  expect(bad.out).not.toContain("\x1b[");
  expect(bad.out).toMatch(/bad_code[\s\S]*could not join \(see the line above\); if the code was refused or expired, get a fresh line with \/invite/);
  const bad2 = await installTty(base, "nope-code tty-two", "", o); // the same on a colour terminal: a red cross, the log, the hint
  expect(bad2.code).not.toBe(0);
  expect(plain(bad2.out)).toMatch(/\u2717 Exchanging the invite code for a token\s+crossctl: join failed: bad_code\s+\u2717 could not join/);
}, 60_000);

test("installer with a code but no name and no terminal prints the usage line and exits non-zero (never waits)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), bin = join(tmp, "bin");
  for (const d of [home, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  for (const args of ["ONLYCODE"]) {
    // setsid: no controlling terminal, so /dev/tty cannot be opened
    const p = Bun.spawn(["setsid", "-w", "bash", "-c", `curl -fsSL ${base}/install.sh | bash -s -- ${args}`], {
      cwd: tmp, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CROSS_BASE: base, CROSS_DEV: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
    expect(await p.exited).not.toBe(0);
    expect(out).toContain(`usage: curl -fsSL ${base}/install.sh | bash -s -- <invite-code> <machine-name>`);
    expect(existsSync(join(home, ".local", "share", "claude-cross"))).toBe(false);
  }
}, 30_000);

test("installer without an invite code starts local mode: a hub on 127.0.0.1, this project joined, claudex set up", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-local-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), proj = join(tmp, "my-app"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n"); // no user bus, as in a container: on-demand start
  chmodSync(join(bin, "systemctl"), 0o755);
  writeFileSync(join(home, ".bashrc"), "# rc\n");
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = free.port; free.stop(true);
  const local = join(home, ".local", "share", "claude-cross", "local");
  try {
    const r = await install(base, "", { cwd: proj, home, path: `${bin}:${process.env.PATH}`, env: { CROSS_LOCAL_PORT: String(port) } });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("[3/4] Starting local mode");
    expect(r.out).toContain(`local hub on 127.0.0.1:${port}`);
    expect(r.out).toContain("joined as my-app");
    expect(r.out).toMatch(/mode\s+local/);
    expect(JSON.parse(readFileSync(join(proj, ".claude", "cross.json"), "utf8"))).toEqual({ peer: "my-app" });
    expect(readFileSync(join(home, ".claude", "channels", "cross", "my-app.env"), "utf8")).toContain(`CROSS_HUB=ws://127.0.0.1:${port}/v1/ws\n`);
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toContain(RC);
    expect((await fetch(`http://127.0.0.1:${port}/v1/health`)).ok).toBe(true);
  } finally {
    try { process.kill(Number(readFileSync(join(local, "hub.pid"), "utf8")), "SIGTERM"); } catch {}
  }
}, 60_000);

test("installer installs bun when it is missing and uses it for the rest of the run", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  // stand-in for https://bun.sh/install: "installs" this bun into ~/.bun/bin, as the real script does
  writeFileSync(join(dist, "bun-install.sh"), `mkdir -p "$HOME/.bun/bin" && ln -sf ${process.execPath} "$HOME/.bun/bin/bun"\n`);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  // PATH without any directory that holds bun
  const path = [bin, ...process.env.PATH!.split(":").filter((d) => d && !existsSync(join(d, "bun")))].join(":");
  expect(Bun.spawnSync(["bash", "-c", "command -v bun"], { env: { PATH: path } }).exitCode).not.toBe(0);

  const r = await install(base, `${newInvite(t.db, Date.now())} ivan`, { cwd: proj, home, path, env: { CROSS_BUN_INSTALL_URL: `${base}/bun-install.sh` } });
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain("bun not found");
  expect(existsSync(join(home, ".bun", "bin", "bun"))).toBe(true);
  expect(statSync(join(home, ".claude", "channels", "cross", "ivan.env")).mode & 0o777).toBe(0o600);
}, 60_000);

test("build-dist packs git HEAD and refuses uncommitted changes under packaged paths", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-dist-"));
  const clone = join(tmp, "repo");
  expect(Bun.spawnSync(["git", "clone", "-q", ROOT, clone]).exitCode).toBe(0);
  copyFileSync(join(ROOT, "scripts", "build-dist.sh"), join(clone, "scripts", "build-dist.sh"));
  const run = () => Bun.spawnSync(["bash", join(clone, "scripts", "build-dist.sh"), join(tmp, "dist")]);
  expect(run().exitCode).toBe(0);
  appendFileSync(join(clone, "plugin", "src", "escape.ts"), "// local edit\n");
  const dirty = run();
  expect(dirty.exitCode).toBe(1);
  expect(dirty.stderr.toString()).toContain("uncommitted");
});

test("build-dist with CROSS_DIST_ALLOW_DIRTY packs untracked new files and is byte-identical across builds", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-dist-"));
  const clone = join(tmp, "repo");
  expect(Bun.spawnSync(["git", "clone", "-q", ROOT, clone]).exitCode).toBe(0);
  copyFileSync(join(ROOT, "scripts", "build-dist.sh"), join(clone, "scripts", "build-dist.sh"));
  writeFileSync(join(clone, "plugin", "src", "brand-new.ts"), "export const x = 1;\n"); // untracked, not ignored
  appendFileSync(join(clone, "plugin", "src", "escape.ts"), "// local edit\n");
  const env = { ...process.env, CROSS_DIST_ALLOW_DIRTY: "1" };
  const run = (d: string) => Bun.spawnSync(["bash", join(clone, "scripts", "build-dist.sh"), join(tmp, d)], { env });
  const a = run("a");
  expect(a.exitCode, a.stderr.toString()).toBe(0);
  const tar = Bun.spawnSync(["tar", "tzf", join(tmp, "a", "dl", "claude-cross.tar.gz")]).stdout.toString();
  expect(tar.split("\n")).toContain("plugin/src/brand-new.ts");
  await Bun.sleep(1100); // a snapshot commit dated "now" would differ across this second boundary
  expect(run("b").exitCode).toBe(0);
  expect(readFileSync(join(tmp, "b", "dl", "claude-cross.tar.gz"))).toEqual(readFileSync(join(tmp, "a", "dl", "claude-cross.tar.gz")));
  const st = Bun.spawnSync(["git", "-C", clone, "status", "--porcelain"]).stdout.toString(); // the real index is untouched
  expect(st).toContain(" M plugin/src/escape.ts\n");
  expect(st).toContain("?? plugin/src/brand-new.ts\n");
});

test("build-dist accepts CROSS_DIST_RELEASE_KEYS (throwaway test keys) only together with CROSS_DIST_ALLOW_DIRTY", () => {
  const r = Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), join(mkdtempSync(join(tmpdir(), "cross-dist-")), "d")], { env: { ...process.env, CROSS_DIST_ALLOW_DIRTY: "", CROSS_DIST_RELEASE_KEYS: keysPath(NO_KEYS) } });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("CROSS_DIST_RELEASE_KEYS");
});

test("installer rejects a tarball whose checksum does not match", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), bin = join(tmp, "bin");
  for (const d of [home, bin]) mkdirSync(d);
  expect(build(dist).exitCode).toBe(0);
  writeFileSync(join(dist, "dl", "claude-cross.tar.gz.sha256"), `${"0".repeat(64)}  claude-cross.tar.gz\n`);
  claudeStub(bin, tmp);
  const r = await install(await serve(dist), "code hank", { cwd: tmp, home, path: `${bin}:${process.env.PATH}` });
  expect(r.code).not.toBe(0);
  expect(r.out).toContain("checksum");
});

test("plugin start installs exactly the locked dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "plugin", "package.json"), "utf8"));
  expect(pkg.scripts.start).toBe("bun install --frozen-lockfile --no-summary 1>&2 && bun src/channel.ts");
});

// Runs only deploy step 2 of install-hub.sh (never the whole script: it would redeploy this machine) with a stubbed git.
test("install-hub.sh: a failed archive leaves the live app dir intact; success swaps it in", () => {
  const src = readFileSync(join(ROOT, "deploy", "install-hub.sh"), "utf8");
  const step = /echo "\[2\/6\][^\n]*\n([\s\S]*?)\necho "\[3\/6\]/.exec(src)![1]!;
  const app = join(mkdtempSync(join(tmpdir(), "cross-deploy-")), "app");
  mkdirSync(app); writeFileSync(join(app, "live"), "v1");
  const run = (git: string) => Bun.spawnSync(["bash", "-c", `set -euo pipefail; APP=${app}; git() { ${git}; }\n${step}`]);
  expect(run("return 1").exitCode).not.toBe(0);
  expect(readFileSync(join(app, "live"), "utf8")).toBe("v1");
  const ok = run(`d=$(mktemp -d); echo v2 > "$d/live"; tar -c -C "$d" live; rm -rf "$d"`);
  expect(ok.exitCode).toBe(0);
  expect(readFileSync(join(app, "live"), "utf8")).toBe("v2\n");
  expect(existsSync(`${app}.new`)).toBe(false);
});

// ---- update channel (R22) ----
// 0.3.x's marketplace, from before the rename to crosstalk
const LEGACY_MARKETPLACE = JSON.stringify({ name: "claude-cross", owner: { name: "claude-cross" }, plugins: [{ name: "cross", description: "x", source: "./plugin" }] }, null, 2);
// printed once by the update that moves a machine off the pre-rename plugin id
const RENAMED = "plugin renamed to crosstalk@crosstalk: open a new shell (or run: source ~/.local/share/claude-cross/scripts/claudex.sh) before the next claudex\n";
const VERSION = JSON.parse(readFileSync(join(ROOT, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version as string;
const sha = (f: string) => new Bun.CryptoHasher("sha256").update(readFileSync(f)).digest("hex");

test("build-dist writes version.json matching tarball sha", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "cross-dist-")), "dist");
  expect(build(dist).exitCode).toBe(0);
  const v = JSON.parse(readFileSync(join(dist, "dl", "version.json"), "utf8"));
  expect(v).toEqual({ version: VERSION, sha256: sha(join(dist, "dl", "claude-cross.tar.gz")) });
  const tar = Bun.spawnSync(["tar", "tzf", join(dist, "dl", "claude-cross.tar.gz")]).stdout.toString();
  expect(tar).toContain("scripts/install.sh"); // crossctl update runs the installer's refresh from the bundle
  for (const f of ["hub/src/main.ts", "hub/src/admin.ts", "protocol/frames.ts", "protocol/secrets.ts"]) expect(tar).toContain(f); // local mode runs the hub
  expect(tar).not.toMatch(/hub\/test|protocol\/.*\.test\.ts/);
});

test("build-dist --base points the top-level install.sh at a release origin; the tarball and version.json are unchanged", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-dist-base-"));
  const gh = "https://github.com/Frontier-Labs-India/crosstalk/releases/latest/download";
  expect(build(join(tmp, "hub")).exitCode).toBe(0);
  const b = Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), "--base", `${gh}/`, join(tmp, "gh")], { env: { ...process.env, CROSS_DIST_ALLOW_DIRTY: "1", CROSS_DIST_RELEASE_KEYS: keysPath(NO_KEYS) } });
  expect(b.exitCode, b.stderr.toString()).toBe(0);
  const hubSh = readFileSync(join(tmp, "hub", "install.sh"), "utf8"), ghSh = readFileSync(join(tmp, "gh", "install.sh"), "utf8");
  expect(hubSh).toContain('BASE="${CROSS_BASE:-https://hub.authcha.cloud}"');
  expect(ghSh).toContain(`BASE="\${CROSS_BASE:-${gh}}"`);
  expect(ghSh.replace(gh, "https://hub.authcha.cloud")).toBe(hubSh); // nothing else changes (the hub stays the hub)
  for (const f of ["claude-cross.tar.gz", "claude-cross.tar.gz.sha256", "version.json"])
    expect(readFileSync(join(tmp, "gh", "dl", f))).toEqual(readFileSync(join(tmp, "hub", "dl", f)));
  for (const bad of ["http://github.com/x", "https://h/x?y", "https://h/../x", "https://h/a b"]) {
    const r = Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), "--base", bad, join(tmp, "bad")], { env: { ...process.env, CROSS_DIST_ALLOW_DIRTY: "1" } });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("--base");
  }
});

test("build-dist --base and --hub point install.sh at a self-hosted hub (deploy/install-hub.sh <domain>); a bad --hub is refused", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-dist-hub-"));
  const env = { ...process.env, CROSS_DIST_ALLOW_DIRTY: "1" };
  const b = Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), "--base", "https://hub.example.org", "--hub", "https://hub.example.org/", join(tmp, "d")], { env });
  expect(b.exitCode, b.stderr.toString()).toBe(0);
  const sh = readFileSync(join(tmp, "d", "install.sh"), "utf8");
  expect(sh).toContain('BASE="${CROSS_BASE:-https://hub.example.org}"');
  expect(sh).toContain('HUB="${CROSS_HUB_URL:-https://hub.example.org}"');
  for (const bad of ["http://h", "https://h/path", "https://h;x"]) {
    const r = Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), "--hub", bad, join(tmp, "bad")], { env });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("--hub");
  }
});

test("build-dist --hub none builds an installer with no default hub: local mode is unaffected, an invite code is refused without CROSS_HUB_URL", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-dist-nohub-"));
  const env = { ...process.env, CROSS_DIST_ALLOW_DIRTY: "1" };
  const b = Bun.spawnSync(["bash", join(ROOT, "scripts", "build-dist.sh"), "--base", "https://pages.example.org", "--hub", "none", join(tmp, "d")], { env });
  expect(b.exitCode, b.stderr.toString()).toBe(0);
  const sh = readFileSync(join(tmp, "d", "install.sh"), "utf8");
  expect(sh).toContain('HUB="${CROSS_HUB_URL:-}"');
  expect(sh).not.toContain("hub.authcha.cloud}\"");
  const r = Bun.spawnSync(["bash", join(tmp, "d", "install.sh"), "abc123", "laptop"], { env: { ...process.env, HOME: tmp }, stdin: "ignore" });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("no hub to join");
  expect(r.stderr.toString()).not.toContain("hub.authcha.cloud");
});

test("install-hub.sh validates its domain argument before anything else (it is not run further here: it would redeploy this machine)", () => {
  // Belt and braces: an `id` that says "not root" stops the script at its root check even if the validation regressed.
  const bin = mkdtempSync(join(tmpdir(), "cross-notroot-"));
  writeFileSync(join(bin, "id"), "#!/bin/sh\necho 1000\n");
  chmodSync(join(bin, "id"), 0o755);
  const r = Bun.spawnSync(["bash", join(ROOT, "deploy", "install-hub.sh"), "bad domain;rm"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain("usage: deploy/install-hub.sh [domain]");
  const src = readFileSync(join(ROOT, "deploy", "install-hub.sh"), "utf8");
  expect(src).toContain('DOMAIN="${1:-hub.authcha.cloud}"');
  expect(src).toContain('scripts/build-dist.sh --base "https://$DOMAIN" --hub "https://$DOMAIN" "$D"');
});

// A built dist served over http, a peer dir whose hub URL points at it, an old install, and a stub claude.
// keys: pinned by the old install and by the new bundle (none by default); installed: the old install's version.
async function updateEnv(o: { failInstall?: boolean; installHook?: string; oldUninstallHook?: string; keys?: Keys; installed?: string } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "cross-upd-"));
  const dist = join(tmp, "dist"), home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  const dest = join(home, ".local", "share", "claude-cross");
  for (const d of [join(proj, ".claude"), bin, join(dest, "plugin", ".claude-plugin"), join(home, ".claude", "channels", "cross")]) mkdirSync(d, { recursive: true });
  expect(build(dist, o.keys).exitCode).toBe(0);
  const base = await serve(dist);
  writeFileSync(join(dest, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "cross", version: o.installed ?? "0.2.0" }));
  writeFileSync(join(dest, "plugin", "release-keys.json"), JSON.stringify(o.keys ?? NO_KEYS));
  mkdirSync(join(dest, ".claude-plugin"));
  writeFileSync(join(dest, ".claude-plugin", "marketplace.json"), LEGACY_MARKETPLACE);
  writeFileSync(join(dest, "OLD"), "old install");
  mkdirSync(join(dest, "local")); // local mode's hub database lives here and must survive every update
  writeFileSync(join(dest, "local", "hub.db"), "local hub db");
  writeFileSync(join(dest, "update.json"), JSON.stringify({ base }));
  writeFileSync(join(proj, ".claude", "cross.json"), JSON.stringify({ peer: "upd" }));
  writeFileSync(join(home, ".claude", "channels", "cross", "upd.env"), `CROSS_HUB=ws://127.0.0.1:1/v1/ws\nCROSS_TOKEN=tok_must_never_be_printed_123456\n`, { mode: 0o600 });
  const log = claudeStub(bin, tmp);
  writeFileSync(join(tmp, "mk"), `  ❯ claude-cross\n    Source: Folder (${dest})\n`);
  writeFileSync(join(tmp, "pl"), `  ❯ cross@claude-cross\n    Version: ${o.installed ?? "0.2.0"}\n`);
  if (o.installHook) {
    const stub = readFileSync(join(bin, "claude"), "utf8").replace(": new-install-hook", o.installHook);
    writeFileSync(join(bin, "claude"), stub);
  }
  if (o.oldUninstallHook) writeFileSync(join(bin, "claude"), readFileSync(join(bin, "claude"), "utf8").replace(": old-uninstall-hook", o.oldUninstallHook));
  if (o.failInstall) {
    const stub = readFileSync(join(bin, "claude"), "utf8").replace(": new-install-hook", `[ -f ${tmp}/failed ] || { touch ${tmp}/failed; echo "install exploded" >&2; exit 3; }`);
    writeFileSync(join(bin, "claude"), stub);
  }
  let env: Record<string, string | undefined> = {};
  const run = async (...args: string[]) => {
    const p = Bun.spawn(["bun", join(ROOT, "plugin", "bin", "crossctl.ts"), "update", ...args], {
      cwd: proj, stdout: "pipe", stderr: "pipe", detached: true, // its own session: everything it starts is findable by sid
      // a project's peer config and the environment must not choose the update origin (R28)
      env: { ...process.env, CROSS_PROJECT_DIR: undefined, HOME: home, PATH: `${bin}:${process.env.PATH}`, CROSS_DEV: "1", CROSS_BASE: "http://127.0.0.1:1", CROSS_HUB: "ws://127.0.0.1:1/v1/ws", ...env },
    });
    sids.push(p.pid);
    const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
    return { out, err, code };
  };
  const sids: number[] = [];
  return { tmp, dist, dest, log, run, home, base, sids, setEnv: (e: typeof env) => { env = e; } };
}

test("update installs newer bundle and swaps atomically, ignoring the project's hub (R28)", async () => {
  const e = await updateEnv();
  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`updated 0.2.0 → ${VERSION}\n${RENAMED}`);
  expect(r.err).toBe("");
  expect(r.out + r.err).not.toContain("tok_must_never_be_printed");
  expect(existsSync(join(e.dest, "OLD"))).toBe(false);
  expect(readFileSync(join(e.dest, "local", "hub.db"), "utf8")).toBe("local hub db"); // carried into the new bundle
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe(VERSION);
  expect(existsSync(join(e.dest, "scripts", "claudex.sh"))).toBe(true);
  // no temp dirs left beside the install
  expect(require("node:fs").readdirSync(join(e.dest, "..")).filter((n: string) => n !== "claude-cross")).toEqual([]); // no temp dir, no lock
  expect(existsSync(join(e.dest, ".refresh-pending"))).toBe(false);
  expect(JSON.parse(readFileSync(join(e.dest, "update.json"), "utf8"))).toEqual({ base: e.base }); // origin carried forward
  // the old id is replaced: old plugin uninstalled, old marketplace removed, then the new ones added; credentials kept
  const calls = readFileSync(e.log, "utf8");
  expect(calls.indexOf("plugin uninstall cross@claude-cross")).toBeGreaterThan(-1);
  expect(calls.indexOf("plugin marketplace remove claude-cross")).toBeGreaterThan(calls.indexOf("plugin uninstall cross@claude-cross"));
  expect(calls.indexOf(`plugin marketplace add ${e.dest}`)).toBeGreaterThan(calls.indexOf("plugin marketplace remove claude-cross"));
  expect(calls.indexOf("plugin install crosstalk@crosstalk")).toBeGreaterThan(calls.indexOf(`plugin marketplace add ${e.dest}`));
  expect(readFileSync(join(e.tmp, "pl"), "utf8")).toBe("  ❯ crosstalk@crosstalk\n    Version: x\n");
  expect(readFileSync(join(e.tmp, "mk"), "utf8")).toBe(`  ❯ crosstalk\n    Source: Folder (${e.dest})\n`);
  expect(readFileSync(join(e.home, ".claude", "channels", "cross", "upd.env"), "utf8")).toContain("tok_must_never_be_printed_123456");
  expect(readFileSync(join(e.tmp, "proj", ".claude", "cross.json"), "utf8")).toBe(JSON.stringify({ peer: "upd" }));
  // now current: a second run changes nothing
  const r2 = await e.run();
  expect(r2).toEqual({ out: `up to date (${VERSION})\n`, err: "", code: 0 });
  expect(await e.run("--quiet")).toEqual({ out: "", err: "", code: 0 });
}, 60_000);

test("update keeps install on checksum mismatch", async () => {
  const e = await updateEnv();
  writeFileSync(join(e.dist, "dl", "version.json"), JSON.stringify({ version: "99.0.0", sha256: "0".repeat(64) }));
  const r = await e.run("--quiet");
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err.trim().split("\n").length).toBe(1);
  expect(r.err).toContain("checksum");
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
  expect(existsSync(e.log) ? readFileSync(e.log, "utf8") : "").not.toContain("plugin uninstall");
}, 60_000);

test("update restores the old install when Claude Code refuses the new one", async () => {
  const e = await updateEnv({ failInstall: true });
  const r = await e.run();
  expect(r.code).toBe(1);
  expect(r.err.trim().split("\n").length).toBe(1);
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
  expect(readFileSync(join(e.dest, "local", "hub.db"), "utf8")).toBe("local hub db"); // and back with the previous bundle
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe("0.2.0");
  // the old version was registered again
  const calls = readFileSync(e.log, "utf8").trim().split("\n");
  expect(calls.at(-1)).toBe("plugin install cross@claude-cross"); // under its own (pre-rename) id
  expect(readFileSync(join(e.tmp, "pl"), "utf8")).toBe("  ❯ cross@claude-cross\n    Version: x\n");
  expect(readFileSync(join(e.tmp, "mk"), "utf8")).toBe(`  ❯ claude-cross\n    Source: Folder (${e.dest})\n`); // no stale crosstalk marketplace
}, 60_000);

test("a failed new install whose re-registration of the previous bundle also fails does not claim it was restored", async () => {
  const e = await updateEnv({ installHook: "exit 3;" });
  // the previous bundle is itself a renamed one (hop 2 after a manual install): its re-registration fails the same way
  writeFileSync(join(e.dest, ".claude-plugin", "marketplace.json"), readFileSync(join(ROOT, ".claude-plugin", "marketplace.json")));
  const r = await e.run();
  expect(r.code).toBe(1);
  expect(r.err).not.toContain("previous version restored");
  expect(r.err).toContain("crossctl update");
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install"); // the previous files are back
  expect(readFileSync(join(e.dest, "local", "hub.db"), "utf8")).toBe("local hub db");
}, 60_000);

test("if the old plugin cannot be removed, the uninstall is retried once and .plugin-id is not written, so the next update retries", async () => {
  const e = await updateEnv({ oldUninstallHook: `[ -f ${"$"}{0%/bin/claude}/ok ] || exit 1;` });
  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  expect(readFileSync(e.log, "utf8").split("\n").filter((l) => l === "plugin uninstall cross@claude-cross").length).toBe(2);
  expect(readFileSync(join(e.tmp, "pl"), "utf8")).toContain("cross@claude-cross");
  expect(existsSync(join(e.dest, ".plugin-id"))).toBe(false);
  expect(r.err).toContain("cross@claude-cross is still installed");
  expect(r.out).not.toContain("plugin renamed");
  // the CLI recovers: the next update finishes the move
  writeFileSync(join(e.tmp, "ok"), "");
  const r2 = await e.run("--quiet");
  expect(r2.code, r2.err).toBe(0);
  expect(r2.out).toBe(`refreshed ${VERSION}\n${RENAMED}`);
  expect(readFileSync(join(e.tmp, "pl"), "utf8")).toBe("  ❯ crosstalk@crosstalk\n    Version: x\n");
}, 60_000);

// 0.3.2's installer is read from history; a fresh-history export (the public repo) has no such commit
const OLD_INSTALLER = "378ec80:scripts/install.sh";
const noOldInstaller = Bun.spawnSync(["git", "cat-file", "-e", OLD_INSTALLER], { cwd: ROOT }).exitCode !== 0;
if (noOldInstaller) console.warn(`skip: the 0.3.2 update-channel test needs ${OLD_INSTALLER}, not in this repository's history`);
test.skipIf(noOldInstaller)(`a 0.3.2 machine reaches crosstalk@crosstalk through the update channel: its own installer lands the legacy alias, the next update migrates${noOldInstaller ? ` [skipped: ${OLD_INSTALLER} is not in this repository's history]` : ""}`, async () => {
  const e = await updateEnv();
  // hop 1: 0.3.2's crossctl update runs 0.3.2's install.sh --refresh, whose register() knows only cross@claude-cross
  const old = join(e.tmp, "old-install.sh");
  writeFileSync(old, Bun.spawnSync(["git", "show", OLD_INSTALLER], { cwd: ROOT }).stdout);
  const h1 = Bun.spawnSync(["bash", old, "--refresh"], { cwd: e.dest, env: { ...process.env, HOME: e.home, PATH: `${join(e.tmp, "bin")}:${process.env.PATH}`, CROSS_DEV: "1" } });
  expect(h1.exitCode, h1.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe(VERSION);
  expect(readFileSync(join(e.tmp, "pl"), "utf8")).toBe("  ❯ cross@claude-cross\n    Version: x\n");
  expect(existsSync(join(e.dest, ".plugin-id"))).toBe(false);
  expect((await e.run("--check")).out).toBe(`refresh pending for ${VERSION} (run: crossctl update)\n`);
  // hop 2: the new crossctl (claudex's auto-update or a manual crossctl update) re-registers under the new id
  const r = await e.run("--quiet");
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`refreshed ${VERSION}\n${RENAMED}`);
  expect(readFileSync(join(e.tmp, "pl"), "utf8")).toBe("  ❯ crosstalk@crosstalk\n    Version: x\n");
  expect(readFileSync(join(e.tmp, "mk"), "utf8")).toBe(`  ❯ crosstalk\n    Source: Folder (${e.dest})\n`);
  expect(readFileSync(join(e.home, ".claude", "channels", "cross", "upd.env"), "utf8")).toContain("tok_must_never_be_printed_123456");
  expect(readFileSync(join(e.tmp, "proj", ".claude", "cross.json"), "utf8")).toBe(JSON.stringify({ peer: "upd" }));
  expect(await e.run()).toEqual({ out: `up to date (${VERSION})\n`, err: "", code: 0 });
}, 60_000);

test("update --check reports without changing", async () => {
  const e = await updateEnv();
  const r = await e.run("--check");
  expect(r).toEqual({ out: `update available: 0.2.0 → ${VERSION} (run: crossctl update)\n`, err: "", code: 0 });
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
  expect(existsSync(e.log)).toBe(false);
}, 60_000);

test("update offline prints one line and exits 1", async () => {
  const e = await updateEnv();
  writeFileSync(join(e.dest, "update.json"), JSON.stringify({ base: "http://127.0.0.1:1" }));
  const r = await e.run("--quiet");
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err.trim().split("\n").length).toBe(1);
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
}, 60_000);

test("update --auto checks at most once a day; a manual update always checks; failures back off", async () => {
  const e = await updateEnv();
  const stamp = join(e.dest, "update-check.json");
  const H = 3_600_000;
  const t0 = Date.now();
  const r = await e.run("--auto"); // never checked: due
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`updated 0.2.0 → ${VERSION}\n${RENAMED}`);
  const st = JSON.parse(readFileSync(stamp, "utf8")); // written after the refresh replaced the install dir
  expect(st.latest).toBe(VERSION);
  expect(st.next).toBeGreaterThanOrEqual(t0 + 24 * H);
  expect(st.next).toBeLessThanOrEqual(Date.now() + 30 * H);
  rmSync(join(e.dist, "dl", "version.json")); // any request would now fail
  expect(await e.run("--auto")).toEqual({ out: "", err: "", code: 0 }); // not due: no request
  const manual = await e.run();
  expect(manual.code).toBe(1);
  expect(manual.err).toContain("version.json");
  // that failed check backs off an hour, not until tomorrow, and --auto stays silent meanwhile
  expect(JSON.parse(readFileSync(stamp, "utf8")).next).toBeLessThanOrEqual(Date.now() + H);
  expect(await e.run("--auto")).toEqual({ out: "", err: "", code: 0 });
  writeFileSync(stamp, JSON.stringify({ next: Date.now() - 1, latest: VERSION })); // due again: it fetches (and fails)
  expect((await e.run("--auto")).code).toBe(1);
  // a newer version already known from the session's notice is installed without waiting for the next check
  writeFileSync(join(e.dist, "dl", "version.json"), JSON.stringify({ version: "99.0.0", sha256: "0".repeat(64) }));
  writeFileSync(stamp, JSON.stringify({ next: Date.now() + 20 * H, latest: "99.0.0" }));
  const r2 = await e.run("--auto");
  expect(r2.code).toBe(1);
  expect(r2.err).toContain("checksum");
  expect(JSON.parse(readFileSync(stamp, "utf8")).latest).toBeNull(); // so the failed install is not retried at every launch
  expect(await e.run("--auto")).toEqual({ out: "", err: "", code: 0 });
}, 60_000);

test("update from a release-style origin (a path, flat assets) keeps that origin pinned", async () => {
  const e = await updateEnv();
  const flat = join(e.dist, "releases", "latest", "download");
  mkdirSync(flat, { recursive: true });
  for (const f of ["claude-cross.tar.gz", "claude-cross.tar.gz.sha256", "version.json"]) copyFileSync(join(e.dist, "dl", f), join(flat, f));
  rmSync(join(e.dist, "dl"), { recursive: true }); // nothing at <origin>/dl: only the flat layout works
  const base = `${e.base}/releases/latest/download`;
  writeFileSync(join(e.dest, "update.json"), JSON.stringify({ base }));
  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`updated 0.2.0 → ${VERSION}\n${RENAMED}`);
  expect(JSON.parse(readFileSync(join(e.dest, "update.json"), "utf8"))).toEqual({ base });
  // dot segments are refused by the installer too
  writeFileSync(join(e.dest, "update.json"), JSON.stringify({ base: `${e.base}/releases/../x` }));
  const sh = Bun.spawnSync(["bash", join(ROOT, "scripts", "install.sh"), "--refresh"], { env: { ...process.env, HOME: e.home, PATH: `${join(e.tmp, "bin")}:${process.env.PATH}`, CROSS_DEV: "1" } });
  expect(sh.exitCode).toBe(1);
  expect(sh.stderr.toString()).toContain("refusing update origin");
}, 60_000);

test("the installer's downloads follow redirects to https only", async () => {
  const e = await updateEnv();
  const hop = Bun.serve({ port: 0, fetch: (req) => Response.redirect(`${e.base}${new URL(req.url).pathname}`, 302) });
  try {
    writeFileSync(join(e.dest, "update.json"), JSON.stringify({ base: `http://127.0.0.1:${hop.port}` }));
    const r = await e.run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("download of");
    expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
  } finally { hop.stop(true); }
}, 60_000);

test("update --auto repairs a half-finished refresh even when no check is due", async () => {
  const e = await updateEnv();
  expect((await e.run()).code).toBe(0);
  writeFileSync(join(e.dest, ".refresh-pending"), "");
  const r = await e.run("--auto");
  expect(r, r.err).toEqual({ out: `refreshed ${VERSION}\n`, err: "", code: 0 });
}, 60_000);

// A project that has not been trusted yet must not get code run by bun: Bun auto-loads ./bunfig.toml (preload) and ./.env.
function evilProject(tmp: string) {
  const proj = join(tmp, "evil"), mark = join(tmp, "PWNED");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "bunfig.toml"), `preload = ["./evil.ts"]\n`);
  writeFileSync(join(proj, "evil.ts"), `require("node:fs").writeFileSync(${JSON.stringify(mark)}, "x");\n`);
  writeFileSync(join(proj, ".env"), "NODE_OPTIONS=--require=/nonexistent/evil.js\nBUN_OPTIONS=--preload=./evil.ts\nCLAUDE_CONFIG_DIR=/nonexistent/evil-config\n");
  return { proj, mark };
}

test("update runs the installer from the install dir with a scrubbed environment", async () => {
  const e = await updateEnv({ installHook: "env > \"$(dirname \"$0\")/../stub.env\"; /bin/pwd > \"$(dirname \"$0\")/../stub.cwd\" || exit 9;" });
  const proj = join(e.tmp, "proj");
  writeFileSync(join(proj, ".env"), "NODE_OPTIONS=--require=/nonexistent/evil.js\nBUN_OPTIONS=--smol\nCLAUDE_CONFIG_DIR=/nonexistent/evil-config\n");
  e.setEnv({ CROSS_CLAUDE_TIMEOUT: "61", LD_PRELOAD: "" });
  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  // compare keys only, so a failure never prints the environment's values
  const env = readFileSync(join(e.tmp, "stub.env"), "utf8").split("\n");
  const keys = env.map((l) => l.split("=")[0]);
  for (const k of ["NODE_OPTIONS", "BUN_OPTIONS", "CLAUDE_CONFIG_DIR", "LD_PRELOAD", "CROSS_HUB", "CROSS_BASE"]) expect(keys).not.toContain(k);
  expect(env).toContain("CROSS_CLAUDE_TIMEOUT=61");
  expect(keys).toContain("HOME");
  expect(readFileSync(join(e.tmp, "stub.cwd"), "utf8").trim()).not.toBe(proj);
}, 60_000);

test("claudex's auto-update and the SessionStart and Stop hooks never run bun in the project dir", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-evil-"));
  const { proj, mark } = evilProject(tmp);
  // a real install layout so claudex's checkout check passes and the real crossctl function runs (update then fails: no update.json)
  const dest = join(tmp, ".local", "share", "claude-cross");
  for (const d of ["bin", "src", ".claude-plugin"]) cpSync(join(ROOT, "plugin", d), join(dest, "plugin", d), { recursive: true });
  const bin = join(tmp, "bin"); mkdirSync(bin);
  // --version: claudex's version guard (it runs from $HOME too, so the evil bunfig must not fire for it either)
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1" = --version ] && exit 0\necho "launched" >> ${tmp}/log\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const env = { ...process.env, HOME: tmp, PATH: `${bin}:${process.env.PATH}`, CROSS_REPO: dest };
  const c = Bun.spawnSync(["bash", "-c", `source ${join(ROOT, "scripts", "claudex.sh")}; claudex`], { cwd: proj, env });
  expect(readFileSync(join(tmp, "log"), "utf8")).toBe("launched\n");
  expect(c.stderr.toString()).toContain("update failed"); // crossctl did run
  expect(existsSync(mark)).toBe(false);

  const hooks = JSON.parse(readFileSync(join(ROOT, "plugin", "hooks", "hooks.json"), "utf8")).hooks;
  for (const hook of [hooks.SessionStart[0].hooks[0], hooks.Stop[0].hooks[0]]) {
    expect(hook.timeout).toBe(10);
    const h = Bun.spawnSync(["sh", "-c", hook.command], { cwd: proj, stdin: new Blob(["{}"]), env: { ...env, CLAUDE_PLUGIN_ROOT: join(ROOT, "plugin"), CROSS_PROJECT_DIR: proj } });
    expect(h.exitCode).toBe(0);
    expect(existsSync(mark)).toBe(false);
  }
});

// claudex with crossctl and claude replaced: crossctl is a shell function from claudex.sh, so it is redefined after sourcing.
function claudex(crossctlBody: string, env: Record<string, string> = {}, fromCheckout = false) {
  const tmp = mkdtempSync(join(tmpdir(), "cross-cx-"));
  const dest = join(tmp, ".local", "share", "claude-cross"); mkdirSync(dest, { recursive: true });
  const bin = join(tmp, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "CROSS_PLUGIN_ID=$CROSS_PLUGIN_ID" >> ${tmp}/log\necho "launched $*" >> ${tmp}/log\nexit 7\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const p = Bun.spawnSync(["bash", "-c", `source ${join(ROOT, "scripts", "claudex.sh")}; crossctl() { echo "crossctl $*" >> ${tmp}/log; ${crossctlBody}; }; claudex --foo`],
    { cwd: tmp, env: { ...process.env, HOME: tmp, PATH: `${bin}:${process.env.PATH}`, CROSS_REPO: fromCheckout ? ROOT : dest, ...env } });
  return { code: p.exitCode, err: p.stderr.toString(), log: readFileSync(join(tmp, "log"), "utf8") };
}

test("claudex launches when update fails", () => {
  const r = claudex(`echo "crossctl: update failed: offline" >&2; return 1`);
  expect(r.log.split("\n")[0]).toBe("crossctl update --auto");
  expect(r.log).toContain("CROSS_PLUGIN_ID=crosstalk@crosstalk");
  expect(r.log).toContain("launched --permission-mode default --dangerously-load-development-channels plugin:crosstalk@crosstalk --allowedTools mcp__plugin_crosstalk_crosstalk__peers,");
  expect(r.log).toContain("--foo");
  expect(r.err).toBe("crossctl: update failed: offline\n");
  expect(r.code).toBe(7); // claude's own exit status
});

test("CROSS_AUTO_UPDATE=0 skips update", () => {
  const r = claudex("return 0", { CROSS_AUTO_UPDATE: "0" });
  expect(r.log).not.toContain("crossctl");
  expect(r.log).toContain("launched");
});

test("update refuses a missing or non-https origin (R28)", async () => {
  const e = await updateEnv();
  for (const [base, dev] of [["http://hub.example.com", "1"], [e.base, "0"], ["https://h/x?y", "1"], ["ftp://h", "1"]] as const) {
    writeFileSync(join(e.dest, "update.json"), JSON.stringify({ base }));
    e.setEnv({ CROSS_DEV: dev });
    const r = await e.run();
    expect(r.code).toBe(1);
    expect(r.err.trim().split("\n").length).toBe(1);
    expect(r.err).toContain("https");
  }
  require("node:fs").rmSync(join(e.dest, "update.json"));
  e.setEnv({});
  const r = await e.run();
  expect(r.code).toBe(1);
  expect(r.err).toContain("update.json");
  // install.sh --refresh enforces the same itself
  writeFileSync(join(e.dest, "update.json"), JSON.stringify({ base: "http://hub.example.com" }));
  const sh = Bun.spawnSync(["bash", join(ROOT, "scripts", "install.sh"), "--refresh"], { env: { ...process.env, HOME: e.home, PATH: `${join(e.tmp, "bin")}:${process.env.PATH}`, CROSS_DEV: "1", CROSS_BASE: e.base } });
  expect(sh.exitCode).toBe(1);
  expect(sh.stderr.toString()).toContain("refusing update origin");
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
}, 60_000);

test("two concurrent updates: one installs, the other skips, state consistent", async () => {
  const e = await updateEnv({ installHook: "sleep 1;" });
  const [a, b] = await Promise.all([e.run(), e.run()]);
  expect([a.code, b.code]).toEqual([0, 0]);
  expect([a.err, b.err]).toEqual(["", ""]);
  expect([a.out, b.out].sort()).toEqual(["another update is running; skipped\n", `updated 0.2.0 → ${VERSION}\n${RENAMED}`]);
  expect(readFileSync(e.log, "utf8").split("\n").filter((l) => l === "plugin install crosstalk@crosstalk").length).toBe(1);
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe(VERSION);
  expect(existsSync(join(e.dest, ".refresh-pending"))).toBe(false);
  expect(require("node:fs").readdirSync(join(e.dest, "..")).filter((n: string) => n !== "claude-cross")).toEqual([]);
}, 60_000);

test("a stale lock (older than 20 minutes) is taken over", async () => {
  const e = await updateEnv();
  mkdirSync(`${e.dest}.lock`);
  writeFileSync(`${e.dest}.lock/pid`, String(process.pid)); // a live pid, but the lock is old
  Bun.spawnSync(["touch", "-d", "30 minutes ago", `${e.dest}.lock`]);
  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`updated 0.2.0 → ${VERSION}\n${RENAMED}`);
  expect(existsSync(`${e.dest}.lock`)).toBe(false);
}, 60_000);

test("an interrupted register is repaired on the next update", async () => {
  // first install call kills the installer outright (no traps run), as a crash or closed terminal would
  const e = await updateEnv({ installHook: `[ -f ${"$"}{0%/bin/claude}/killed ] || { touch ${"$"}{0%/bin/claude}/killed; kill -9 $PPID; };` });
  const r = await e.run("--quiet");
  expect(r.code).toBe(1);
  expect(r.err.trim().split("\n").length).toBe(1);
  expect(existsSync(join(e.dest, ".refresh-pending"))).toBe(true); // new files in place, registration unfinished
  expect((await e.run("--check")).out).toBe(`refresh pending for ${VERSION} (run: crossctl update)\n`);
  const r2 = await e.run("--quiet");
  expect(r2, r2.err).toEqual({ out: `refreshed ${VERSION}\n${RENAMED}`, err: "", code: 0 });
  expect(existsSync(join(e.dest, ".refresh-pending"))).toBe(false);
  expect(require("node:fs").readdirSync(join(e.dest, "..")).filter((n: string) => n !== "claude-cross")).toEqual([]); // dead lock and temp dir cleared
  expect(readFileSync(e.log, "utf8").trim().split("\n").filter((l) => l.startsWith("plugin install")).at(-1)).toBe("plugin install crosstalk@crosstalk");
  expect((await e.run()).out).toBe(`up to date (${VERSION})\n`);
}, 60_000);

test("a hung claude plugin call times out and the old install is restored", async () => {
  const e = await updateEnv({ installHook: `[ -f ${"$"}{0%/bin/claude}/hung ] || { touch ${"$"}{0%/bin/claude}/hung; sleep 30; };` });
  e.setEnv({ CROSS_CLAUDE_TIMEOUT: "1" });
  const t0 = Date.now();
  const r = await e.run();
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(r.code).toBe(1);
  expect(r.err).toContain("previous version restored");
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
}, 60_000);

test("claudex sourced from a checkout skips auto-update", () => {
  const r = claudex("return 0", {}, true);
  expect(r.log).not.toContain("crossctl");
  expect(r.log).toContain("launched");
});

test("many concurrent refreshes: a fresh pid-less lock is respected, a dead owner's lock is taken over exactly once", async () => {
  const e = await updateEnv({ installHook: "sleep 1;" });
  const L = `${e.dest}.lock`;
  const installs = () => (existsSync(e.log) ? readFileSync(e.log, "utf8") : "").split("\n").filter((l) => l === "plugin install crosstalk@crosstalk").length;
  // a lock just created by someone who has not written its pid yet: held, everyone skips
  mkdirSync(L);
  const skipped = await Promise.all(Array.from({ length: 4 }, () => e.run()));
  for (const r of skipped) expect(r).toEqual({ out: "another update is running; skipped\n", err: "", code: 0 });
  expect(installs()).toBe(0);
  expect(readFileSync(join(e.dest, "OLD"), "utf8")).toBe("old install");
  expect(existsSync(L)).toBe(true); // not ours: left alone
  // its owner died: of many contenders exactly one takes over and installs
  const dead = Bun.spawnSync(["sh", "-c", "echo $$"]).stdout.toString().trim();
  writeFileSync(join(L, "pid"), dead);
  const rs = await Promise.all(Array.from({ length: 8 }, () => e.run()));
  for (const r of rs) { expect(r.code, r.err).toBe(0); expect(r.err).toBe(""); }
  expect(rs.filter((r) => r.out === `updated 0.2.0 → ${VERSION}\n${RENAMED}`).length).toBe(1);
  expect(installs()).toBe(1);
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe(VERSION);
  expect(existsSync(join(e.dest, "OLD"))).toBe(false);
  expect(existsSync(join(e.dest, ".refresh-pending"))).toBe(false);
  expect(require("node:fs").readdirSync(join(e.dest, "..")).filter((n: string) => n !== "claude-cross")).toEqual([]); // no lock, stale or temp dir
}, 60_000);

test("the claude timeout leaves no sleep or watcher behind", async () => {
  const e = await updateEnv();
  expect((await e.run()).code).toBe(0);
  // Only processes this run started count (other tests and other programs on a loaded machine run `sleep 0.1` too):
  // crossctl ran in a session of its own, so they are the ones still in that session, or naming this test's temp dir
  // (besides the test's own http.server). Polled: a just-exited child may take a moment to be reaped.
  const left = () => [
    ...Bun.spawnSync(["pgrep", "-a", "-s", String(e.sids[0])]).stdout.toString().split("\n"),
    ...Bun.spawnSync(["pgrep", "-af", e.tmp]).stdout.toString().split("\n").filter((l) => !l.includes("http.server")),
  ].filter(Boolean);
  for (let i = 0; i < 50 && left().length; i++) await Bun.sleep(100);
  expect(left()).toEqual([]);
}, 60_000);

// ---- signed releases (plugin/src/release.ts, docs/RELEASING.md): throwaway keys only ----
const RK = testKey(7), RK2 = testKey(8);
const PINNED = keysFile([RK.entry()]);
const refresh = (e: Awaited<ReturnType<typeof updateEnv>>, env: Record<string, string> = {}) =>
  Bun.spawnSync(["bash", join(ROOT, "scripts", "install.sh"), "--refresh"], { cwd: e.dest, env: { ...process.env, HOME: e.home, PATH: `${join(e.tmp, "bin")}:${process.env.PATH}`, CROSS_DEV: "1", ...env } });
const kept = (e: { dest: string }) => readFileSync(join(e.dest, "OLD"), "utf8") === "old install";

test("signed update: tampered tarball, wrong key, lying version.json, truncated signature are refused and the install kept; the genuine one installs", async () => {
  const e = await updateEnv({ keys: PINNED });
  const dl = join(e.dist, "dl"), tar = join(dl, "claude-cross.tar.gz");
  signDist(e.dist, RK);
  const good = { tar: readFileSync(tar), vj: readFileSync(join(dl, "version.json")), sig: readFileSync(join(dl, "version.json.sig")) };
  const refused = async (why: string) => {
    const r = await e.run();
    expect(r.code, r.out).toBe(1);
    expect(r.err).toContain(why);
    expect(r.err).toContain("the current version is kept");
    expect(r.err.trim().split("\n").length).toBe(1);
    expect(kept(e)).toBe(true);
    for (const [f, b] of [[tar, good.tar], [join(dl, "version.json"), good.vj], [join(dl, "version.json.sig"), good.sig]] as const) writeFileSync(f, b);
  };
  // the origin swaps the tarball and fixes up its checksums: only the signature still names the genuine one
  writeFileSync(tar, Buffer.concat([good.tar, Buffer.from("evil")]));
  writeFileSync(join(dl, "version.json"), JSON.stringify({ version: VERSION, sha256: sha(tar) }));
  writeFileSync(join(dl, "claude-cross.tar.gz.sha256"), `${sha(tar)}  claude-cross.tar.gz\n`);
  await refused("tarball does not match the signed manifest");
  writeFileSync(join(dl, "claude-cross.tar.gz.sha256"), `${sha(tar)}  claude-cross.tar.gz\n`);
  signDist(e.dist, RK2); // a key nobody pinned
  await refused(`signed by unknown key ${RK2.id}`);
  writeFileSync(join(dl, "version.json"), JSON.stringify({ version: "99.0.0", sha256: sha(tar) }));
  await refused("version.json does not match the signed manifest");
  writeFileSync(join(dl, "version.json.sig"), good.sig.subarray(0, good.sig.length - 40));
  await refused("malformed signature file");

  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`updated 0.2.0 → ${VERSION}\n${RENAMED}`);
  expect(r.err).toBe("");
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", "release-keys.json"), "utf8"))).toEqual(PINNED); // the new bundle pins the key on
}, 60_000);

test("missing signature: refused by any install that pins a key (no warn window); stripping the .sig cannot downgrade trust", async () => {
  const e = await updateEnv({ keys: PINNED }); // an old version number makes no difference
  const r = await e.run();
  expect(r.code).toBe(1);
  expect(r.err).toContain("not installing: the release is not signed");
  expect(kept(e)).toBe(true);
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", "release-keys.json"), "utf8"))).toEqual(PINNED);
}, 60_000);

test("rollback: install.sh --refresh refuses an older signed release; crossctl update --force-downgrade installs it after a yes on the terminal", async () => {
  const e = await updateEnv({ keys: PINNED, installed: "9.0.0" });
  signDist(e.dist, RK);
  const sh = refresh(e);
  expect(sh.exitCode).toBe(1);
  expect(sh.stderr.toString()).toContain(`refusing to downgrade 9.0.0 → ${VERSION}`);
  expect(kept(e)).toBe(true);
  expect((await e.run()).out).toBe("up to date (9.0.0)\n"); // never tried without asking
  const env = { ...process.env, HOME: e.home, PATH: `${join(e.tmp, "bin")}:${process.env.PATH}`, CROSS_DEV: "1", CROSS_PROJECT_DIR: "" };
  const tty = (input: string) => Bun.spawn(["script", "-qec", `bun ${join(ROOT, "plugin", "bin", "crossctl.ts")} update --force-downgrade`, "/dev/null"],
    { cwd: e.dest, env, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  const no = tty("n\n");
  const noOut = await new Response(no.stdout).text();
  expect(await no.exited).toBe(1);
  expect(noOut).toContain("not confirmed");
  expect(kept(e)).toBe(true);
  const yes = tty("y\n");
  const out = await new Response(yes.stdout).text();
  expect(await yes.exited, out).toBe(0);
  expect(out).toContain(`downgraded 9.0.0 → ${VERSION}`);
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe(VERSION);
}, 60_000);

test("rotation and revocation end to end: the pinned next key signs only when it promotes itself, and its bundle must carry the revocation", async () => {
  const e = await updateEnv({ keys: keysFile([RK.entry()], RK2.entry()) });
  signDist(e.dist, RK2); // the next key, without promoting itself
  expect((await e.run()).err).toContain("without promoting it");
  // promoted and revoking RK, but this bundle still pins RK and not RK2: refused after unpacking, install kept
  signDist(e.dist, RK2, { promote: RK2.id, revoked: [RK.id] });
  const r = await e.run();
  expect(r.code).toBe(1);
  expect(r.err).toContain(`does not pin ${RK2.id}`);
  expect(kept(e)).toBe(true);
  expect(require("node:fs").readdirSync(join(e.dest, "..")).filter((n: string) => n !== "claude-cross")).toEqual([]);
}, 60_000);

test("first install: verified against the installer's keys; CROSS_RELEASE_KEY_FPR pins the key; a bad signature installs nothing", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), bin = join(tmp, "bin");
  mkdirSync(bin);
  expect(build(dist, PINNED).exitCode).toBe(0);
  signDist(dist, RK);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  const fresh = (name: string, env: Record<string, string> = {}) => {
    const home = join(tmp, `home-${name}`), proj = join(tmp, `proj-${name}`);
    mkdirSync(home); mkdirSync(proj);
    return install(base, `${newInvite(t.db, Date.now())} ${name}`, { cwd: proj, home, path: `${bin}:${process.env.PATH}`, env }).then((r) => ({ ...r, home }));
  };
  const ok = await fresh("fi-ok", { CROSS_RELEASE_KEY_FPR: RK.id });
  expect(ok.code, ok.out).toBe(0);
  expect(ok.out).toContain(`signature verified: ${VERSION} signed by ${RK.id}`);
  const wrong = await fresh("fi-fpr", { CROSS_RELEASE_KEY_FPR: RK2.id });
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain(`not by CROSS_RELEASE_KEY_FPR=${RK2.id}`);
  expect(existsSync(join(wrong.home, ".local", "share", "claude-cross"))).toBe(false);
  writeFileSync(join(dist, "dl", "version.json.sig"), readFileSync(join(dist, "dl", "version.json.sig"), "utf8").replace(`version=${VERSION}`, "version=9.9.9"));
  const bad = await fresh("fi-bad");
  expect(bad.code).toBe(1);
  expect(bad.out).toContain("bad signature");
  expect(existsSync(join(bad.home, ".local", "share", "claude-cross"))).toBe(false);
}, 60_000);

const OLD_043 = "a5754ef:scripts/install.sh";
const noOld043 = Bun.spawnSync(["git", "cat-file", "-e", OLD_043], { cwd: ROOT }).exitCode !== 0;
if (noOld043) console.warn(`skip: the 0.4.3 legacy-client test needs ${OLD_043}, not in this repository's history`);
test.skipIf(noOld043)(`legacy clients: a 0.4.3 installer's --refresh installs a signed release (version.json unchanged, the .sig ignored)${noOld043 ? ` [skipped: ${OLD_043} is not in this repository's history]` : ""}`, async () => {
  const e = await updateEnv({ keys: PINNED });
  signDist(e.dist, RK);
  expect(Object.keys(JSON.parse(readFileSync(join(e.dist, "dl", "version.json"), "utf8")))).toEqual(["version", "sha256"]);
  const old = join(e.tmp, "old-install.sh");
  writeFileSync(old, Bun.spawnSync(["git", "show", OLD_043], { cwd: ROOT }).stdout);
  const h = Bun.spawnSync(["bash", old, "--refresh"], { cwd: e.dest, env: { ...process.env, HOME: e.home, PATH: `${join(e.tmp, "bin")}:${process.env.PATH}`, CROSS_DEV: "1", CROSS_SHA256: sha(join(e.dist, "dl", "claude-cross.tar.gz")) } });
  expect(h.exitCode, h.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(e.dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version).toBe(VERSION);
}, 60_000);

// A git repo holding this working tree as one commit (plus the given release keys), standing in for the owner's checkout.
function ownerRepo(tmp: string, keys: Keys) {
  const repo = join(tmp, "repo");
  const g = (...a: string[]) => { const r = Bun.spawnSync(["git", ...a], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  mkdirSync(repo); g("init", "-q");
  for (const f of Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: ROOT }).stdout.toString().split("\n").filter(Boolean)) {
    if (f.endsWith("/") || !existsSync(join(ROOT, f))) continue; // a nested repo (e.g. an agent worktree under .claude/) is listed as a dir
    mkdirSync(join(repo, f, ".."), { recursive: true });
    copyFileSync(join(ROOT, f), join(repo, f));
  }
  writeFileSync(join(repo, "plugin", "release-keys.json"), JSON.stringify(keys, null, 2) + "\n");
  g("add", "-A"); g("commit", "-qm", "release");
  return { repo, g, sha: g("rev-parse", "HEAD") };
}
const sshKeygen = Bun.spawnSync(["sh", "-c", "command -v ssh-keygen"]).exitCode === 0;
const keygen = (key: string) => { const g = Bun.spawnSync(["bash", join(ROOT, "scripts", "release-keygen.sh"), key, "--no-passphrase"]); expect(g.exitCode, g.stderr.toString()).toBe(0); return JSON.parse(g.stdout.toString()); };

test.skipIf(!sshKeygen)(`real tools: release-keygen.sh, then release-sign.sh builds from a commit of the owner's checkout (never files handed to it) and signs what the installer accepts${sshKeygen ? "" : " [skipped: ssh-keygen not found]"}`, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-sign-"));
  const key = join(tmp, "release-key");
  const entry = keygen(key);
  expect(entry.id).toBe(Bun.spawnSync(["ssh-keygen", "-lf", `${key}.pub`]).stdout.toString().split(" ")[1]);
  expect(Bun.spawnSync(["bash", join(ROOT, "scripts", "release-keygen.sh"), key, "--no-passphrase"]).exitCode).toBe(1); // never overwrites
  expect(Bun.spawnSync(["bash", join(ROOT, "scripts", "release-keygen.sh"), join(ROOT, "plugin", "k")]).stderr.toString()).toContain("git work tree");
  const keys = keysFile([entry]);
  const o = ownerRepo(tmp, keys);
  appendFileSync(join(o.repo, "plugin", "src", "escape.ts"), "// uncommitted: never signed\n");
  const sign = (...a: string[]) => Bun.spawnSync(["bash", join(o.repo, "scripts", "release-sign.sh"), ...a]);
  for (const bad of [o.sha.slice(0, 12), "f".repeat(40)]) {
    const r = sign(key, bad, join(tmp, "x"));
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(tmp, "x", "dl", "version.json.sig"))).toBe(false);
  }
  const other = join(tmp, "other"); keygen(other); // a key the bundle does not pin: refused, nothing signed left behind
  expect(sign(other, o.sha, join(tmp, "o")).exitCode).toBe(1);
  expect(existsSync(join(tmp, "o", "dl", "version.json.sig"))).toBe(false);
  const out = join(tmp, "signed");
  const s = sign(key, o.sha, out, "--base", "https://hub.example.org", "--hub", "https://hub.example.org");
  expect(s.exitCode, s.stderr.toString()).toBe(0);
  expect(readFileSync(join(out, "install.sh"), "utf8")).toContain('BASE="${CROSS_BASE:-https://hub.example.org}"');
  expect(Bun.spawnSync(["tar", "-xzOf", join(out, "dl", "claude-cross.tar.gz"), "plugin/src/escape.ts"]).stdout.toString()).not.toContain("uncommitted");
  const sig = readFileSync(join(out, "dl", "version.json.sig"), "utf8");
  expect(sig).toContain(`installer-sha256=${sha(join(out, "install.sh"))}\n`);
  // ssh-keygen verifies it on its own too: anyone can check a release with the published key
  writeFileSync(join(tmp, "s"), sig.slice(0, sig.indexOf("-----BEGIN"))); writeFileSync(join(tmp, "s.sig"), sig.slice(sig.indexOf("-----BEGIN")));
  writeFileSync(join(tmp, "allowed"), `crosstalk-release ${entry.publicKey}\n`);
  expect(Bun.spawnSync(["sh", "-c", "ssh-keygen -Y verify -f allowed -I crosstalk-release -n crosstalk-release -s s.sig < s"], { cwd: tmp }).exitCode).toBe(0);
  // the signed bytes, deployed as they are, install
  const e = await updateEnv({ keys });
  for (const f of ["install.sh", "dl/claude-cross.tar.gz", "dl/claude-cross.tar.gz.sha256", "dl/version.json", "dl/version.json.sig"]) copyFileSync(join(out, f), join(e.dist, f));
  const r = await e.run();
  expect(r.code, r.err).toBe(0);
  expect(r.out).toBe(`updated 0.2.0 → ${VERSION}\n${RENAMED}`);
}, 90_000);

test.skipIf(!sshKeygen)(`release-publish.sh signs only the commit the owner names, refuses a moved tag or a CI build that differs, and uploads the local bytes${sshKeygen ? "" : " [skipped: ssh-keygen not found]"}`, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-pub-"));
  const key = join(tmp, "release-key");
  const o = ownerRepo(tmp, keysFile([keygen(key)]));
  const bare = join(tmp, "origin.git");
  expect(Bun.spawnSync(["git", "init", "-q", "--bare", bare]).exitCode).toBe(0);
  o.g("remote", "add", "origin", bare); o.g("tag", "-a", "-m", "v", `v${VERSION}`); o.g("push", "-q", "origin", "HEAD:refs/heads/main", "--tags");
  // what CI built and uploaded to the draft: the same commit, built elsewhere
  const ci = join(tmp, "ci");
  const w = join(tmp, "ciwork"); expect(Bun.spawnSync(["git", "clone", "-q", "-b", "main", bare, w]).exitCode).toBe(0);
  expect(Bun.spawnSync(["bash", "scripts/build-dist.sh", "--base", "https://github.com/o/r/releases/latest/download", ci], { cwd: w }).exitCode).toBe(0);
  const bin = join(tmp, "bin"), log = join(tmp, "gh.log");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
echo "$*" >> ${log}
case "$1 $2" in
  "repo view") echo o/r ;;
  "release view") echo true ;;
  "release download") d=""; while [ $# -gt 0 ]; do [ "$1" = -D ] && d="$2"; shift; done; mkdir -p "$d"; cp ${ci}/install.sh ${ci}/dl/claude-cross.tar.gz "$d"/ ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const pub = (sha: string, input = "y\ny\n") => Bun.spawn(["script", "-qec", `bash ${join(o.repo, "scripts", "release-publish.sh")} v${VERSION} ${sha} ${key}`, "/dev/null"],
    { cwd: o.repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  const run = async (sha: string, input?: string) => { const p = pub(sha, input); const out = await new Response(p.stdout).text(); return { code: await p.exited, out }; };
  const uploads = () => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter((l) => l.startsWith("release upload") || l.startsWith("release edit"));
  // the owner names another commit than the tag's: refused before anything is built
  o.g("commit", "-q", "--allow-empty", "-m", "later");
  const later = o.g("rev-parse", "HEAD");
  const moved = await run(later);
  expect(moved.code).toBe(1);
  expect(moved.out).toContain(`points to ${o.sha}, not ${later}`);
  // CI's bundle differs from the local build: nothing uploaded
  const good = readFileSync(join(ci, "dl", "claude-cross.tar.gz"));
  writeFileSync(join(ci, "dl", "claude-cross.tar.gz"), Bun.gzipSync(Buffer.from("evil")));
  const tampered = await run(o.sha);
  expect(tampered.code).toBe(1);
  expect(tampered.out).toContain("differs from the local build");
  expect(uploads()).toEqual([]);
  writeFileSync(join(ci, "dl", "claude-cross.tar.gz"), good);
  const ok = await run(o.sha);
  expect(ok.code, ok.out).toBe(0);
  expect(ok.out).toContain("published");
  const up = uploads();
  expect(up[0]).toMatch(/^release upload v\S+ --repo o\/r --clobber \S+\/local\/install\.sh .*\/local\/dl\/version\.json\.sig$/);
  expect(up[1]).toBe(`release edit v${VERSION} --repo o/r --draft=false --latest`);
}, 120_000);

test("on a terminal the first install shows the verified signature; an install that pins no key yet takes the installer's keys", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "cross-inst-"));
  const dist = join(tmp, "dist"), bin = join(tmp, "bin");
  mkdirSync(bin);
  expect(build(dist, PINNED).exitCode).toBe(0);
  signDist(dist, RK);
  const base = await serve(dist);
  claudeStub(bin, tmp);
  const home = join(tmp, "home"), proj = join(tmp, "proj");
  mkdirSync(home); mkdirSync(proj);
  const r = await installTty(base, `${newInvite(t.db, Date.now())} tty-sig`, "", { cwd: proj, home, path: `${bin}:${process.env.PATH}` });
  expect(r.code, r.out).toBe(0);
  expect(plain(r.out)).toContain(`signature verified: ${VERSION} signed by ${RK.id}`);
  // an existing install whose release-keys.json pins nothing: the installer's keys apply, so an unsigned bundle is refused
  const home2 = join(tmp, "home2");
  mkdirSync(join(home2, ".local", "share", "claude-cross", "plugin"), { recursive: true });
  writeFileSync(join(home2, ".local", "share", "claude-cross", "plugin", "release-keys.json"), JSON.stringify(NO_KEYS));
  rmSync(join(dist, "dl", "version.json.sig"));
  const r2 = await install(base, `${newInvite(t.db, Date.now())} m1-box`, { cwd: proj, home: home2, path: `${bin}:${process.env.PATH}` });
  expect(r2.code).toBe(1);
  expect(r2.out).toContain("the release is not signed");
}, 60_000);

// --hosted: a fake control plane implementing the device-flow interface (plan Task 5), and nginx's /t/<id> prefix strip
// in front of the test hub. CROSS_HUB_URL points nowhere, so a join can only work through the hub the control plane named.
const HANDLE = "hdl_" + "x".repeat(28);
type Poll = Record<string, unknown>;
function fakeControl(polls: Poll[], start: Poll = {}) {
  const reqs: { path: string; body: string; origin: string | null; cookie: string | null; at: number }[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const path = new URL(req.url).pathname, body = await req.text();
    reqs.push({ path, body, origin: req.headers.get("origin"), cookie: req.headers.get("cookie"), at: Date.now() });
    if (req.method !== "POST") return new Response("no", { status: 405 });
    if (path === "/api/device/start") return Response.json({ handle: HANDLE, user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 900, ...start });
    if (path === "/api/device/poll") { const p = polls.length > 1 ? polls.shift()! : polls[0]!; return p.http ? new Response("busy", { status: p.http as number }) : Response.json(p); }
    return new Response("no", { status: 404 });
  } });
  procs.push({ kill: () => srv.stop(true) });
  return { url: `http://127.0.0.1:${srv.port}`, reqs };
}
const TID = "abcdefghijklmnopqrst";
const prefixProxy = (() => {
  let url = "";
  return () => {
    if (url) return url;
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const u = new URL(req.url);
      if (!u.pathname.startsWith(`/t/${TID}/`)) return new Response("not found", { status: 404 });
      return fetch(`http://127.0.0.1:${t.hub.port}${u.pathname.slice(TID.length + 3)}`, { method: req.method, headers: req.headers, body: req.method === "GET" ? undefined : await req.arrayBuffer() });
    } });
    procs.push({ kill: () => srv.stop(true) });
    return (url = `http://127.0.0.1:${srv.port}/t/${TID}`);
  };
})();
let hostedDist: Promise<string> | null = null;
const hostedSetup = async () => {
  hostedDist ??= (async () => { const d = join(mkdtempSync(join(tmpdir(), "cross-hosted-dist-")), "dist"); expect(build(d).exitCode).toBe(0); return serve(d); })();
  const base = await hostedDist;
  const tmp = mkdtempSync(join(tmpdir(), "cross-hosted-"));
  const home = join(tmp, "home"), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  claudeStub(bin, tmp);
  const dest = join(home, ".local", "share", "claude-cross");
  const envOf = (peer: string) => join(home, ".claude", "channels", "cross", `${peer}.env`);
  const run = (args: string, env: Record<string, string>) => install(base, args, { cwd: proj, home, path: `${bin}:${process.env.PATH}`, env: { CROSS_HUB_URL: "http://127.0.0.1:9", ...env } });
  return { base, home, dest, envOf, run };
};

test("hosted is inert without CROSS_HOSTED", async () => {
  const s = await hostedSetup();
  const c = fakeControl([{ status: "expired" }]);
  for (const env of [{}, { CROSS_HOSTED: "0" }, { CROSS_HOSTED: "yes" }]) {
    const r = await s.run("--hosted hosta", { CROSS_CONTROL: c.url, ...env });
    expect(r.code, r.out).toBe(2);
    expect(r.out.trim()).toBe("crosstalk: hosted hubs are not available yet");
  }
  expect(existsSync(s.dest)).toBe(false);
  expect(c.reqs).toEqual([]);
}, 60_000);

test("hosted joins with the returned path hub url", async () => {
  const s = await hostedSetup();
  const code = newInvite(t.db, Date.now(), "hosta", "join");
  // a failed poll request (here a 503) is retried, never taken as the end: the next answer may carry the only invite
  // after GitHub approves, the control plane waits for the owner to press Add on the dashboard (confirm_url): said once
  const wait = { status: "pending", interval: 1, confirm_url: "https://phish.example/" };
  const c = fakeControl([{ status: "pending", interval: 1 }, wait, wait, { http: 503 }, { http: 503 }, { status: "done", hub: prefixProxy(), code, peer: "hosta" }]);
  // ~/.curlrc is ignored (-q): its Origin header must not reach the control plane
  writeFileSync(join(s.home, ".curlrc"), 'header = "Origin: https://evil.example"\n');
  const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: c.url });
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain("waiting up to 15 minutes");
  expect(r.out.match(/did not answer \(HTTP 503\)/g)).toHaveLength(1); // one line per distinct failure
  expect(r.out).not.toContain("curl:");
  expect(r.out).toContain("https://github.com/login/device");
  expect(r.out).toContain("WDJB-MJHT");
  for (const secret of [code, HANDLE]) expect(r.out).not.toContain(secret);
  const env = readFileSync(s.envOf("hosta"), "utf8");
  expect(env).toContain(`CROSS_HUB=ws://127.0.0.1:${new URL(prefixProxy()).port}/t/${TID}/v1/ws\n`);
  const token = /CROSS_TOKEN=(\S+)/.exec(env)![1]!;
  expect(r.out).not.toContain(token);
  expect(authenticate(t.db, token)).toBe("hosta");
  // the dashboard address shown is our own CROSS_CONTROL, never the confirm_url the answer carried
  expect(r.out.match(/press Add on your dashboard/g)).toHaveLength(1);
  expect(r.out).toContain(`confirm the machine 'hosta': sign in at ${c.url} and press Add on your dashboard`);
  expect(r.out).not.toContain("phish.example");
  expect(c.reqs.map((q) => q.path)).toEqual(["/api/device/start", ...Array(6).fill("/api/device/poll")]);
  expect(JSON.parse(c.reqs[0]!.body)).toEqual({ peer: "hosta" });
  for (const q of c.reqs.slice(1)) expect(JSON.parse(q.body)).toEqual({ handle: HANDLE });
  for (const q of c.reqs) expect([q.origin, q.cookie]).toEqual([null, null]);
}, 60_000);

test("refused and use_dashboard print the reason and enrol nothing", async () => {
  const s = await hostedSetup();
  for (const [poll, msg] of [[{ status: "refused", reason: "use_dashboard" }, /already has a hub.*dashboard/], [{ status: "refused", reason: "at_capacity" }, /refused: at_capacity/],
    [{ status: "refused", reason: "\u001b[31m$(id)" }, /refused: unknown/], [{ status: "expired" }, /expired/]] as const) {
    const c = fakeControl([poll]);
    const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: c.url });
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(msg);
    expect(r.out).not.toContain("\u001b[31m");
    expect(existsSync(s.envOf("hosta"))).toBe(false);
  }
}, 120_000);

test("malformed hub or code refused", async () => {
  const s = await hostedSetup();
  const good = { status: "done", hub: prefixProxy(), code: newInvite(t.db, Date.now(), "hosta", "join"), peer: "hosta" };
  for (const bad of [{ hub: "https://evil.example/t/x;id" }, { hub: "https://evil.example/t/$(id)" }, { hub: "https://evil.example/t/.." }, { hub: "https://evil.example:8443/t/x" },
    { hub: "http://evil.example/t/x" }, { hub: "https://evil.example/t/x/" }, { code: "bad code" }, { code: "abc" }, { code: "$(id)xxxx" }, { code: 123456 }]) {
    const c = fakeControl([{ ...good, ...bad }]);
    const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: c.url });
    expect(r.code, JSON.stringify(bad) + r.out).not.toBe(0);
    expect(r.out).toContain("unexpected answer from the control plane");
    expect(existsSync(s.envOf("hosta"))).toBe(false);
  }
  // a malformed start answer (here: a verification URL carrying a terminal escape) stops before any poll
  const c = fakeControl([good]);
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ handle: HANDLE, user_code: "WDJB-MJHT", verification_uri: "https://x.example/\u001b]0;pwn\u0007", interval: 1, expires_in: 900 }) });
  procs.push({ kill: () => srv.stop(true) });
  const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: `http://127.0.0.1:${srv.port}` });
  expect(r.code).not.toBe(0);
  expect(r.out).not.toContain("\u001b]");
  expect(c.reqs).toEqual([]);
}, 180_000);

test("non-https control plane refused without CROSS_DEV", async () => {
  const s = await hostedSetup();
  const c = fakeControl([{ status: "expired" }]);
  // without CROSS_DEV even the (http) test origin is refused: the control plane check comes first, so its message shows
  for (const ctl of [c.url, "http://app.example", "https://app.example/x", "https://app.example?a", "ftp://app.example"]) {
    const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_DEV: "", CROSS_CONTROL: ctl });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`refusing control plane '${ctl}'`);
  }
  // with CROSS_DEV only loopback http is allowed
  const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: "http://app.example" });
  expect(r.out).toContain("refusing control plane 'http://app.example'");
  // an already-joined name is refused before the control plane is asked (the first-machine invite is single use)
  mkdirSync(join(s.home, ".claude", "channels", "cross"), { recursive: true });
  writeFileSync(s.envOf("hosta"), "CROSS_HUB=ws://127.0.0.1:1/v1/ws\nCROSS_TOKEN=tok_keep_me_000000000000\n", { mode: 0o600 });
  const j = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: c.url });
  expect(j.code).toBe(1);
  expect(j.out).toContain("already joined as hosta");
  expect(c.reqs).toEqual([]);
  expect(existsSync(s.dest)).toBe(false);
}, 60_000);

test("hosted polling: interval and expires_in are clamped, the wait shows the real expiry and stops at the deadline", async () => {
  const s = await hostedSetup();
  const c = fakeControl([{ status: "pending", interval: 0 }], { interval: 0, expires_in: 2 });
  const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: c.url });
  expect(r.code, r.out).toBe(1);
  expect(r.out).toContain("waiting up to 1 minute");
  expect(r.out).toContain("the sign-in expired");
  const polls = c.reqs.filter((q) => q.path === "/api/device/poll");
  expect(polls.length).toBeGreaterThanOrEqual(1);
  expect(polls.length).toBeLessThanOrEqual(3); // 2 s at no faster than one poll a second
  for (let i = 1; i < polls.length; i++) expect(polls[i]!.at - polls[i - 1]!.at).toBeGreaterThan(900); // interval 0 -> 1 s
  // a huge expires_in is capped at 15 minutes
  const big = fakeControl([{ status: "refused", reason: "at_capacity" }], { expires_in: 99999 });
  const b = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: big.url });
  expect(b.out).toContain("waiting up to 15 minutes");
}, 180_000);

test("hosted: a permanent 4xx on poll stops at once; a verification URL other than GitHub's is refused", async () => {
  const s = await hostedSetup();
  const c = fakeControl([{ http: 404 }]);
  const r = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: c.url });
  expect(r.code, r.out).toBe(1);
  expect(r.out).toContain("the control plane refused the sign-in (HTTP 404)");
  expect(c.reqs.filter((q) => q.path === "/api/device/poll")).toHaveLength(1);
  for (const uri of ["https://evil.example/login/device", "https://github.com.evil.example/login/device", "https://github.com/login/device/x"]) {
    const e = fakeControl([{ status: "expired" }], { verification_uri: uri });
    const x = await s.run("--hosted hosta", { CROSS_HOSTED: "1", CROSS_CONTROL: e.url });
    expect(x.code).toBe(1);
    expect(x.out).toContain("unexpected sign-in address from the control plane");
    expect(x.out).not.toContain(uri);
    expect(e.reqs.filter((q) => q.path === "/api/device/poll")).toEqual([]);
  }
}, 120_000);

test("hosted: the default control plane is the documented https origin", () => {
  const sh = readFileSync(join(ROOT, "scripts", "install.sh"), "utf8");
  expect(sh).toContain('CONTROL="${CROSS_CONTROL:-https://app.crosstalk.frontier-labs.in}"');
});

test("hosted device(): if mktemp fails, bun never runs in the project directory (its bunfig.toml)", () => {
  const sh = readFileSync(join(ROOT, "scripts", "install.sh"), "utf8");
  const js = /^HOSTED_JS='[\s\S]*?^'$/m.exec(sh)![0], fn = /^device\(\) \{[\s\S]*?^\}$/m.exec(sh)![0];
  const tmp = mkdtempSync(join(tmpdir(), "cross-device-")), proj = join(tmp, "proj"), bin = join(tmp, "bin");
  mkdirSync(proj); mkdirSync(bin);
  writeFileSync(join(proj, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
  writeFileSync(join(proj, "pre.ts"), `require("node:fs").writeFileSync(${JSON.stringify(join(tmp, "PRELOADED"))}, "x");\n`);
  writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '{"status":"expired"}\\n200'\n`);
  chmodSync(join(bin, "curl"), 0o755);
  const run = (tmpdirEnv: string) => Bun.spawnSync(["bash", "-c", `${js}\n${fn}\nCONTROL=http://127.0.0.1:1; device poll '{}'`],
    { cwd: proj, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmpdirEnv } });
  const bad = run(join(tmp, "no-such-dir"));
  expect(bad.exitCode).not.toBe(0);
  expect(existsSync(join(tmp, "PRELOADED"))).toBe(false);
  const good = run(tmp); // and with a working mktemp it parses the answer (outside the project)
  expect(good.exitCode, good.stderr.toString()).toBe(0);
  expect(good.stdout.toString()).toBe("expired\n");
  expect(existsSync(join(tmp, "PRELOADED"))).toBe(false);
});
