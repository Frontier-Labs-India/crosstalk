import { test, expect, afterAll, beforeEach } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";

// deploy/backup.sh, backup-upload.sh and restore-backup.sh in a scratch dir. PATH is a farm of symlinks to the few
// system tools the scripts need plus stubs (age, sqlite3, sleep, systemctl) and a curl shim that records argv, env and
// stdin before handing the config to the real curl, which talks to a fake Telegram here.
const D = import.meta.dir;
const TOKEN = "123456:SECRET-bot-token-value_abcdefghij";
const tmp = mkdtempSync(join(tmpdir(), "backup-"));
afterAll(() => { srv.stop(true); rmSync(tmp, { recursive: true, force: true }); });

type Got = { method: string; chat: string; text?: string; caption?: string; doc?: Uint8Array; name?: string };
let got: Got[] = [];
let failDocs = 0; // sendDocument attempts still to fail
const srv = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    const m = new URL(req.url).pathname.match(/^\/bot(.+)\/(sendDocument|sendMessage)$/);
    if (!m || m[1] !== TOKEN) return new Response("nf", { status: 404 });
    const f = await req.formData();
    if (m[2] === "sendDocument" && failDocs > 0) {
      failDocs--;
      return Response.json({ ok: false, error_code: 500, description: `Internal: bad bot${TOKEN} "x"\u0007` }, { status: 500 });
    }
    const doc = f.get("document") as File | null;
    got.push({ method: m[2], chat: String(f.get("chat_id")), text: f.get("text")?.toString(), caption: f.get("caption")?.toString(),
      doc: doc ? new Uint8Array(await doc.arrayBuffer()) : undefined, name: doc?.name });
    return Response.json({ ok: true, result: {} });
  },
});

function sh(path: string, body: string) { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755); }
function which(t: string) { return Bun.spawnSync(["bash", "-c", `command -v ${t}`]).stdout.toString().trim(); }
const TOOLS = ["bash", "sh", "gzip", "gunzip", "find", "chmod", "mv", "rm", "date", "stat", "numfmt", "sha256sum", "tr", "sed",
  "cat", "tail", "sort", "head", "awk", "grep", "mktemp", "realpath", "dirname", "basename", "install", "cp", "chown", "id", "tee", "env", "printf"];
const REAL_AGE = which("age"), REAL_KEYGEN = which("age-keygen"), REAL_SQLITE = which("sqlite3");

// One scratch world per test: farm (system tools), stubs, logs, backup dir, db.
let w: { root: string; farm: string; stubs: string; logs: string; dir: string; db: string; pub: string };
beforeEach(() => {
  got = []; failDocs = 0;
  const root = mkdtempSync(join(tmp, "w-"));
  w = { root, farm: join(root, "farm"), stubs: join(root, "stubs"), logs: join(root, "logs"), dir: join(root, "backups"), db: join(root, "hub.db"), pub: join(root, "backup.pub") };
  for (const d of [w.farm, w.stubs, w.logs, w.dir]) mkdirSync(d);
  for (const t of TOOLS) symlinkSync(which(t), join(w.farm, t));
  writeFileSync(w.db, "SQLITE-DB-CONTENT ".repeat(50));
  writeFileSync(w.pub, "age1examplerecipient\n");
  const L = w.logs;
  sh(join(w.stubs, "curl"), `echo "$*" >> ${L}/curl.argv; env >> ${L}/curl.env; tee -a ${L}/curl.stdin | /usr/bin/curl "$@"`);
  // encrypt: "AGE:" + stdin to -o; decrypt (-d -i id -- src): strip it
  sh(join(w.stubs, "age"), `[ "$1" != --version ] || { echo "\${STUB_AGE_VERSION-1.2.1}"; exit 0; }
echo "$*" >> ${L}/age.argv; env >> ${L}/age.env
if [ "$1" = -d ]; then tail -c +5 "\${@: -1}"; else out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done; { printf AGE:; cat; } > "$out"; fi`);
  sh(join(w.stubs, "sqlite3"), `echo "$*" >> ${L}/sqlite3.argv
case "$2" in .backup*) cp "$1" "\${2#.backup }" ;; PRAGMA*) echo "\${STUB_INTEGRITY:-ok}" ;; esac`);
  sh(join(w.stubs, "sleep"), `echo "$*" >> ${L}/sleep.log`);
  sh(join(w.stubs, "systemctl"), `echo "$*" >> ${L}/systemctl.argv
case "$*" in "show -p ActiveState --value "*) echo "\${STUB_STATE:-inactive}" ;; "show -p Job --value "*) echo "\${STUB_JOB:-}" ;; *) exit 1 ;; esac`);
});

const DAY = "2026-12-13";
async function run(script: string, args: string[] = [], env: Record<string, string> = {}, opts: { noAge?: boolean; realAge?: boolean } = {}) {
  if (opts.noAge) rmSync(join(w.stubs, "age"));
  if (opts.realAge) {
    rmSync(join(w.stubs, "age")); rmSync(join(w.stubs, "sqlite3"));
    symlinkSync(REAL_AGE, join(w.farm, "age")); symlinkSync(REAL_SQLITE, join(w.farm, "sqlite3"));
  }
  // async: the fake Telegram lives in this process and must keep serving while the script runs
  const p = Bun.spawn(["bash", join(D, script), ...args], {
    cwd: w.root, stdout: "pipe", stderr: "pipe",
    env: { PATH: `${w.stubs}:${w.farm}`, BACKUP_DIR: w.dir, BACKUP_DB: w.db, BACKUP_PUB: w.pub, BACKUP_DATE: DAY,
      TG_API: `http://127.0.0.1:${srv.port}`, BACKUP_TG_DELAY: "1", ...env },
  });
  const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  return { code, out, err };
}
const TG = { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42" };
const log = (n: string) => existsSync(join(w.logs, n)) ? readFileSync(join(w.logs, n), "utf8") : "";
const enc = () => join(w.dir, `hub-${DAY}.db.gz.age`);
// The token must never be in any argv, any child's environment, or anything printed.
function noLeak(...outs: { out: string; err: string }[]) {
  for (const o of outs) expect(o.out + o.err).not.toContain(TOKEN);
  for (const f of ["curl.argv", "curl.env", "age.argv", "age.env", "sqlite3.argv", "sleep.log"]) expect(log(f)).not.toContain(TOKEN);
  expect(log("curl.env")).not.toContain("TG_BOT_TOKEN");
}

test("scripts parse with bash -n and are executable", async () => {
  for (const s of ["backup.sh", "backup-upload.sh", "restore-backup.sh"]) {
    expect(Bun.spawnSync(["bash", "-n", join(D, s)]).exitCode).toBe(0);
    expect(statSync(join(D, s)).mode & 0o111).toBe(0o111);
  }
});

test("install-hub.sh installs the upload unit and the timer points at it", async () => {
  const ih = readFileSync(join(D, "install-hub.sh"), "utf8");
  expect(ih).toContain("deploy/claude-cross-backup-upload.service");
  // root never chmods in the claude-cross-writable backup dir (a planted symlink would be followed); backup.sh fixes
  // its own files as claude-cross instead
  expect(ih).not.toContain("-exec chmod");
  expect(ih).not.toMatch(/^\s*chmod[^\n]*\/var\/backups/m);
  expect(readFileSync(join(D, "backup.sh"), "utf8")).toContain("-type f -user \"$(id -u)\" -perm /077 -exec chmod 0600 {} +");
  expect(readFileSync(join(D, "claude-cross-backup.timer"), "utf8")).toContain("Unit=claude-cross-backup-upload.service");
  const up = readFileSync(join(D, "claude-cross-backup-upload.service"), "utf8");
  for (const l of ["Requires=claude-cross-backup.service", "After=claude-cross-backup.service", "DynamicUser=yes", "EnvironmentFile=-/etc/claude-cross/hub.env"]) expect(up).toContain(l);
  const bk = readFileSync(join(D, "claude-cross-backup.service"), "utf8");
  expect(bk).toContain("User=claude-cross");
  expect(bk).not.toContain("EnvironmentFile"); // the db user never gets the token
  expect(bk).toContain("TemporaryFileSystem=/etc/claude-cross:ro"); // hub.env hidden, only backup.pub mounted in
  expect(bk).toContain("BindReadOnlyPaths=-/etc/claude-cross/backup.pub");
  expect(bk).toContain("PrivatePIDs=yes"); // cannot read the hub's /proc/<pid>/environ (same uid)
  // a failed local backup still reaches the owner: the upload unit would not run (Requires=)
  expect(bk).toContain("OnFailure=claude-cross-backup-alert.service");
  const al = readFileSync(join(D, "claude-cross-backup-alert.service"), "utf8");
  for (const l of ["DynamicUser=yes", "EnvironmentFile=-/etc/claude-cross/hub.env", "ExecStart=/opt/claude-cross-hub/deploy/backup-upload.sh --backup-failed", "InaccessiblePaths=-/var/lib/claude-cross -/var/backups/claude-cross"]) expect(al).toContain(l);
  expect(ih).toContain("deploy/claude-cross-backup-alert.service");
  // test knobs from hub.env are never honoured by the units that hold the token
  for (const u of [up, al]) expect(u).toMatch(/UnsetEnvironment=.*TG_API.*BACKUP_DIR/);
  expect(up).toContain("BindReadOnlyPaths=-/etc/claude-cross/backup.pub"); // to tell "no key" (quiet) from "backup missing" (alert)
});

test("success: plain + encrypted copy, sent as a document with date, size, sha256 and the restore line", async () => {
  const b = await run("backup.sh");
  expect(b.code).toBe(0);
  expect(statSync(join(w.dir, `hub-${DAY}.db`)).mode & 0o777).toBe(0o600);
  expect(statSync(enc()).mode & 0o777).toBe(0o640);
  expect(log("age.argv")).toBe(`-R ${w.pub} -o ${enc()}.tmp\n`);
  const blob = readFileSync(enc());
  expect(blob.subarray(0, 4).toString()).toBe("AGE:");
  expect(gunzipSync(blob.subarray(4)).toString()).toBe(readFileSync(w.db, "utf8"));

  const u = await run("backup-upload.sh", [], TG);
  expect(u.code).toBe(0);
  expect(got.length).toBe(1);
  const g = got[0];
  expect(g.method).toBe("sendDocument");
  expect(g.chat).toBe("42");
  expect(g.name).toBe(`hub-${DAY}.db.gz.age`);
  expect(Buffer.from(g.doc!).equals(blob)).toBe(true);
  const sum = createHash("sha256").update(blob).digest("hex");
  expect(g.caption).toContain(DAY);
  expect(g.caption).toContain(`sha256 ${sum}`);
  expect(g.caption).toMatch(/size \d/);
  expect(g.caption).toContain(`age -d -i backup.key hub-${DAY}.db.gz.age | gunzip > hub.db`);
  expect(u.out).toContain(`sent hub-${DAY}.db.gz.age`);
  expect(log("curl.argv").trim()).toBe("-K -");
  expect(log("curl.stdin")).toContain(`/bot${TOKEN}/sendDocument`); // only on stdin
  noLeak(b, u);
});

test("TG_* absent: one log line, exit 0, nothing sent", async () => {
  await run("backup.sh");
  const u = await run("backup-upload.sh");
  expect(u.code).toBe(0);
  expect(u.out.trim().split("\n")).toEqual(["backup-upload: no Telegram configured (TG_BOT_TOKEN, TG_OWNER_ID); nothing sent"]);
  expect(log("curl.argv")).toBe("");
});

test("backup.pub absent: plain backup only, the uploader skips cleanly", async () => {
  rmSync(w.pub);
  const b = await run("backup.sh");
  expect(b.code).toBe(0);
  expect(b.out).toContain("no recipient key");
  expect(existsSync(join(w.dir, `hub-${DAY}.db`))).toBe(true);
  expect(existsSync(enc())).toBe(false);
  const u = await run("backup-upload.sh", [], TG);
  expect(u.code).toBe(0);
  expect(u.out).toContain("no recipient key");
  expect(got).toEqual([]);
  expect(log("curl.argv")).toBe("");
});

test("TG configured, key and age present, but no fresh encrypted file: alert and exit 1 (an old file is not resent)", async () => {
  writeFileSync(join(w.dir, "hub-2026-12-11.db.gz.age"), "AGE:old");
  Bun.spawnSync(["touch", "-d", "2 days ago", join(w.dir, "hub-2026-12-11.db.gz.age")]);
  const u = await run("backup-upload.sh", [], TG);
  expect(u.code).toBe(1);
  expect(got.map((g) => g.method)).toEqual(["sendMessage"]);
  expect(got[0].text).toContain("no fresh encrypted backup");
  noLeak(u);
});

test("the uploader sends the newest fresh file even when the day rolled over between the two units", async () => {
  await run("backup.sh"); // writes hub-2026-12-13...
  const u = await run("backup-upload.sh", [], { ...TG, BACKUP_DATE: "2026-12-14" });
  expect(u.code).toBe(0);
  expect(got[0].name).toBe(`hub-${DAY}.db.gz.age`);
  expect(got[0].caption).toContain(`hub backup ${DAY}`);
});

test("TG configured but age missing: the uploader stays quiet, exit 0", async () => {
  const u = await run("backup-upload.sh", [], TG, { noAge: true });
  expect(u.code).toBe(0);
  expect(u.out).toContain("age is not installed");
  expect(got).toEqual([]);
});

test("--backup-failed (OnFailure of the backup unit): a plain alert, no file; quiet without TG", async () => {
  await run("backup.sh");
  const a = await run("backup-upload.sh", ["--backup-failed"], TG);
  expect(a.code).toBe(0);
  expect(got.map((g) => g.method)).toEqual(["sendMessage"]);
  expect(got[0].text).toContain("local backup failed");
  expect(got[0].text).toContain("journalctl -u claude-cross-backup");
  noLeak(a);
  got = [];
  const q = await run("backup-upload.sh", ["--backup-failed"]);
  expect(q.code).toBe(0);
  expect(got).toEqual([]);
});

const notRoot = process.getuid?.() === 0 ? test.skip : test;
notRoot("an unreadable backup.pub is reported, plain backup kept", async () => {
  chmodSync(w.pub, 0);
  const b = await run("backup.sh");
  expect(b.code).toBe(0);
  expect(b.out).toContain("unreadable");
  expect(existsSync(enc())).toBe(false);
});

test("restore without --install never moves the file through a planted symlink", async () => {
  await run("backup.sh");
  writeFileSync(join(w.root, "id.key"), "AGE-SECRET-KEY-1STUB\n");
  const out = mkdtempSync(join(w.root, "out-")), trapdir = mkdtempSync(join(w.root, "trap-"));
  symlinkSync(trapdir, join(out, `hub-${DAY}.db`));
  const r = await run("restore-backup.sh", [enc(), join(w.root, "id.key"), out]);
  expect(r.code).toBe(0);
  expect(readdirSync(trapdir)).toEqual([]);
  expect(lstatSync(join(out, `hub-${DAY}.db`)).isFile()).toBe(true);
});

test("age missing: plain backup only, clear message", async () => {
  const b = await run("backup.sh", [], {}, { noAge: true });
  expect(b.code).toBe(0);
  expect(b.out).toContain("age is not installed");
  expect(existsSync(join(w.dir, `hub-${DAY}.db`))).toBe(true);
  expect(existsSync(enc())).toBe(false);
});

test("retention: dated files over 14 days go, hand-made snapshots stay", async () => {
  const old = ["hub-2020-01-01.db", "hub-2020-01-01.db.gz.age", "hub-2026-11-28.db.gz.age"], keep = ["hub-pre-0.3.0.db", "hub-2026-11-30.db.gz.age"];
  for (const f of [...old, ...keep]) { writeFileSync(join(w.dir, f), "x"); Bun.spawnSync(["touch", "-d", "30 days ago", join(w.dir, f)]); }
  Bun.spawnSync(["touch", "-d", "15 days ago", join(w.dir, "hub-2026-11-28.db.gz.age")]);
  Bun.spawnSync(["touch", "-d", "13 days ago", join(w.dir, "hub-2026-11-30.db.gz.age")]);
  expect((await run("backup.sh")).code).toBe(0);
  const left = readdirSync(w.dir);
  for (const f of old) expect(left).not.toContain(f);
  for (const f of keep) expect(left).toContain(f);
});

test("oversize: no document, a plain alert with the size, local copy kept, exit 1", async () => {
  await run("backup.sh");
  const u = await run("backup-upload.sh", [], { ...TG, BACKUP_TG_MAX_BYTES: "10" });
  expect(u.code).toBe(1);
  expect(got.length).toBe(1);
  expect(got[0].method).toBe("sendMessage");
  expect(got[0].text).toMatch(/too large for Telegram \(\d+(\.\d+)?[KMG]?B\)/);
  expect(existsSync(enc())).toBe(true);
  noLeak(u);
});

test("upload failure: retries with growing backoff, scrubbed error, alert, exit 1", async () => {
  await run("backup.sh");
  failDocs = 99;
  const u = await run("backup-upload.sh", [], { ...TG, BACKUP_TG_TRIES: "3" });
  expect(u.code).toBe(1);
  expect(log("curl.argv").trim().split("\n").length).toBe(4); // 3 documents + 1 alert
  expect(log("sleep.log")).toBe("1\n2\n");
  expect(got.map((g) => g.method)).toEqual(["sendMessage"]);
  expect(got[0].text).toContain("could not be sent after 3 attempts");
  expect(u.err).toContain("telegram sendDocument failed: Internal: bad bot[redacted]");
  expect(u.err).not.toContain("\u0007");
  expect(existsSync(enc())).toBe(true);
  noLeak(u);
});

test("transient failure: a later attempt succeeds, exit 0", async () => {
  await run("backup.sh");
  failDocs = 2;
  const u = await run("backup-upload.sh", [], TG);
  expect(u.code).toBe(0);
  expect(got.map((g) => g.method)).toEqual(["sendDocument"]);
  noLeak(u);
});

test("malformed TG_OWNER_ID or token: nothing sent, exit 1, token not echoed", async () => {
  await run("backup.sh");
  const a = await run("backup-upload.sh", [], { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: '42"\nurl = "http://evil' });
  const bad = 'x"\nurl="http://evil';
  const b = await run("backup-upload.sh", [], { TG_BOT_TOKEN: bad, TG_OWNER_ID: "42" });
  expect([a.code, b.code]).toEqual([1, 1]);
  expect(b.out + b.err).not.toContain(bad);
  expect(log("curl.argv")).toBe("");
  noLeak(a);
});

test("restore: integrity failure installs and leaves nothing", async () => {
  await run("backup.sh");
  const out = join(w.root, "out"); mkdirSync(out);
  writeFileSync(join(w.root, "id.key"), "AGE-SECRET-KEY-1STUB\n");
  const r = await run("restore-backup.sh", [enc(), join(w.root, "id.key"), out], { STUB_INTEGRITY: "*** in database main ***\nPage 2 is never used" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("integrity check failed");
  expect(readdirSync(out)).toEqual([]);
  expect(r.out + r.err).not.toContain("AGE-SECRET-KEY");
});

test("restore: refuses the live hub.db's directory without --install, and --install while the hub runs", async () => {
  await run("backup.sh");
  const live = join(w.root, "live"); mkdirSync(live);
  writeFileSync(join(w.root, "id.key"), "AGE-SECRET-KEY-1STUB\n");
  const env = { RESTORE_LIVE_DB: join(live, "hub.db") };
  const a = await run("restore-backup.sh", [enc(), join(w.root, "id.key"), live], env);
  expect(a.code).toBe(1);
  expect(a.err).toContain("holds the live hub.db");
  const b = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key")], { ...env, STUB_STATE: "active" });
  expect(b.code).toBe(1);
  expect(b.err).toContain("is not stopped");
  // a crash loop (Restart=always) is "activating", not active: still refused; so is a queued start job
  const c = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key")], { ...env, STUB_STATE: "activating" });
  expect(c.code).toBe(1);
  expect(c.err).toContain("is not stopped");
  const j = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key")], { ...env, STUB_JOB: "1234" });
  expect(j.code).toBe(1);
  expect(j.err).toContain("has a pending job");
  expect(readdirSync(live)).toEqual([]);
});

test("restore --install: refuses a symlink at hub.db, -wal or -shm, and writes nothing through it", async () => {
  await run("backup.sh");
  writeFileSync(join(w.root, "id.key"), "AGE-SECRET-KEY-1STUB\n");
  const me = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
  for (const suffix of ["", "-wal", "-shm"]) {
    const live = mkdtempSync(join(w.root, "live-"));
    const L = join(live, "hub.db"), victim = join(w.root, `victim${suffix}`);
    writeFileSync(victim, "precious");
    if (suffix) writeFileSync(L, "old");
    symlinkSync(victim, L + suffix);
    const r = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key")], { RESTORE_LIVE_DB: L, RESTORE_OWNER: me });
    expect(r.code).toBe(1);
    expect(r.err).toContain("is a symlink");
    expect(readFileSync(victim, "utf8")).toBe("precious");
    if (suffix) expect(readFileSync(L, "utf8")).toBe("old");
  }
});

test("backup.sh tightens its own older plaintext copies to 0600, leaves symlinks alone", async () => {
  const old = join(w.dir, "hub-2026-12-01.db"), target = join(w.root, "elsewhere");
  writeFileSync(old, "x"); chmodSync(old, 0o644);
  writeFileSync(target, "y"); chmodSync(target, 0o644);
  symlinkSync(target, join(w.dir, "hub-link.db"));
  expect((await run("backup.sh")).code).toBe(0);
  expect(statSync(old).mode & 0o777).toBe(0o600);
  expect(statSync(target).mode & 0o777).toBe(0o644);
});

test("restore --install: stages only in a root-only dir it owns; a writable target-dir is refused before decrypting", async () => {
  await run("backup.sh");
  writeFileSync(join(w.root, "id.key"), "AGE-SECRET-KEY-1STUB\n");
  const me = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
  const live = mkdtempSync(join(w.root, "live-")), L = join(live, "hub.db");
  writeFileSync(L, "old");
  const open = mkdtempSync(join(w.root, "open-")); chmodSync(open, 0o1777);
  const r = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key"), open], { RESTORE_LIVE_DB: L, RESTORE_OWNER: me });
  expect(r.code).toBe(1);
  expect(r.err).toContain("must be owned by you and writable by nobody else");
  expect(readdirSync(open)).toEqual([]);
  expect(log("age.argv")).not.toContain("-d"); // refused before decrypting
  expect(readFileSync(L, "utf8")).toBe("old");
  if (process.getuid?.() === 0) { // a dir owned by someone else
    const other = mkdtempSync(join(w.root, "other-")); chmodSync(other, 0o755);
    Bun.spawnSync(["chown", "nobody", other]);
    const o = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key"), other], { RESTORE_LIVE_DB: L, RESTORE_OWNER: me });
    expect(o.code).toBe(1);
    expect(o.err).toContain("must be owned by you");
  }
  // a safe dir: works, and leaves no staging dir behind
  const safe = mkdtempSync(join(w.root, "safe-")); chmodSync(safe, 0o700);
  const ok = await run("restore-backup.sh", ["--install", enc(), join(w.root, "id.key"), safe], { RESTORE_LIVE_DB: L, RESTORE_OWNER: me });
  expect(ok.code).toBe(0);
  expect(readdirSync(safe)).toEqual([]);
  expect(statSync(L).mode & 0o777).toBe(0o600);
  expect(lstatSync(L).isSymbolicLink()).toBe(false);
});

// Recipient-agnostic encryption (docs/BACKUP.md "Post-quantum backups"): any recipient string, PQ claimed only when
// every recipient is age1pq1... AND age >= 1.3.0; mixed kinds and PQ on an old age are refused before anything is written.
const PQ = "age1pq1" + "q".repeat(60);
test("backup: classical recipient is used and labelled not post-quantum", async () => {
  const b = await run("backup.sh");
  expect(b.code).toBe(0);
  expect(b.out).toContain("encryption: classical (X25519, ssh or plugin recipient; not post-quantum), age 1.2.1");
  expect(b.out).not.toMatch(/encryption: post-quantum/);
});
test("backup: a PQ recipient on age 1.2.1 is refused (plain copy only); on v1.3.0 it is used and called post-quantum", async () => {
  writeFileSync(w.pub, `# owner, 2026-12\n${PQ}\n`);
  const old = await run("backup.sh");
  expect(old.code).toBe(0);
  expect(old.out).toContain("needs age >= 1.3.0");
  expect(existsSync(enc())).toBe(false);
  expect(log("age.argv")).toBe("");
  expect(existsSync(join(w.dir, `hub-${DAY}.db`))).toBe(true);
  for (const v of ["", "(devel)", "v1.3.0-rc.1"]) { // unknown versions never count as PQ-capable
    const u = await run("backup.sh", [], { STUB_AGE_VERSION: v });
    expect(u.out).toContain("of unknown version");
    expect(existsSync(enc())).toBe(false);
  }
  const b = await run("backup.sh", [], { STUB_AGE_VERSION: "v1.3.0" });
  expect(b.code).toBe(0);
  expect(b.out).toContain("encryption: post-quantum hybrid (ML-KEM-768 + X25519), age 1.3.0");
  expect(log("age.argv")).toBe(`-R ${w.pub} -o ${enc()}.tmp\n`);
});
test("backup: mixed PQ and classical recipients are refused even on a new age", async () => {
  writeFileSync(w.pub, `${PQ}\nage1examplerecipient\n`);
  const b = await run("backup.sh", [], { STUB_AGE_VERSION: "1.4.2" });
  expect(b.out).toContain("mixes post-quantum");
  expect(existsSync(enc())).toBe(false);
  writeFileSync(w.pub, "# only a comment\n");
  expect((await run("backup.sh")).out).toContain("no recipient in");
});
test("restore: a PQ file or PQ identity on an old age stops before decrypting, with the reason", async () => {
  const out = join(w.root, "out"); mkdirSync(out);
  const pqFile = join(w.root, "hub-2026-12-14.db.gz.age");
  writeFileSync(pqFile, "age-encryption.org/v1\n-> mlkem768x25519 abc\nZm9v\n--- mac\nbinary");
  writeFileSync(join(w.root, "id.key"), "AGE-SECRET-KEY-1STUB\n");
  const r = await run("restore-backup.sh", [pqFile, join(w.root, "id.key"), out]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("decrypting needs age >= 1.3.0");
  expect(log("age.argv")).toBe("");
  // an identity file holding the old X25519 key and a new PQ key: classical files need age >= 1.3 too (1.2 cannot parse it)
  await run("backup.sh");
  writeFileSync(join(w.root, "both.key"), "AGE-SECRET-KEY-1OLDSTUB\nAGE-SECRET-KEY-PQ-1NEWSTUB\n");
  const r2 = await run("restore-backup.sh", [enc(), join(w.root, "both.key"), out]);
  expect(r2.code).toBe(1);
  const r3 = await run("restore-backup.sh", [enc(), join(w.root, "both.key"), out], { STUB_AGE_VERSION: "v1.3.0" });
  expect(r3.code, r3.err).toBe(0);
  expect(r3.out).toContain("integrity ok");
});

const realAge = REAL_AGE && REAL_KEYGEN && REAL_SQLITE ? test : test.skip;
realAge("round trip with a real age keypair and sqlite3, then --install (owner, 0600, old WAL kept with the old db)", async () => {
  const key = join(w.root, "owner.key");
  expect(Bun.spawnSync([REAL_KEYGEN, "-o", key]).exitCode).toBe(0);
  writeFileSync(w.pub, Bun.spawnSync([REAL_KEYGEN, "-y", key]).stdout);
  rmSync(w.db);
  expect(Bun.spawnSync([REAL_SQLITE, w.db, "create table t(x); insert into t values ('hello');"]).exitCode).toBe(0);
  const b = await run("backup.sh", [], {}, { realAge: true });
  expect(b.code).toBe(0);
  expect(readFileSync(enc()).subarray(0, 21).toString()).toBe("age-encryption.org/v1");

  const out = join(w.root, "out"); mkdirSync(out);
  const r = await run("restore-backup.sh", [enc(), key, out]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("integrity ok");
  const restored = join(out, `hub-${DAY}.db`);
  expect(Bun.spawnSync([REAL_SQLITE, restored, "select x from t"]).stdout.toString().trim()).toBe("hello");
  expect(statSync(restored).mode & 0o777).toBe(0o600);
  expect(readdirSync(out)).toEqual([`hub-${DAY}.db`]);

  // wrong key: fails, nothing written
  const other = join(w.root, "other.key"); Bun.spawnSync([REAL_KEYGEN, "-o", other]);
  const out2 = join(w.root, "out2"); mkdirSync(out2);
  const bad = await run("restore-backup.sh", [enc(), other, out2]);
  expect(bad.code).toBe(1);
  expect(readdirSync(out2)).toEqual([]);

  // key rotation: a backup made to a new key restores with one identity file holding old and new keys, and so do the
  // old backups (the mixed old/new set stays restorable)
  const nkey = join(w.root, "new.key");
  Bun.spawnSync([REAL_KEYGEN, "-o", nkey]);
  writeFileSync(w.pub, Bun.spawnSync([REAL_KEYGEN, "-y", nkey]).stdout);
  const oldEnc = join(w.root, "old.db.gz.age"); writeFileSync(oldEnc, readFileSync(enc()));
  expect((await run("backup.sh", [], { BACKUP_DATE: "2026-12-14" }, { realAge: false })).code).toBe(0);
  const both = join(w.root, "both.key"); writeFileSync(both, readFileSync(key, "utf8") + readFileSync(nkey, "utf8"));
  for (const f of [oldEnc, join(w.dir, "hub-2026-12-14.db.gz.age")]) {
    const o = mkdtempSync(join(w.root, "rot-"));
    const rr = await run("restore-backup.sh", [f, both, o]);
    expect(rr.code, rr.err).toBe(0);
    expect(rr.out).toContain("encrypted to: X25519");
  }

  const live = join(w.root, "live"); mkdirSync(live);
  const L = join(live, "hub.db");
  writeFileSync(L, "old"); writeFileSync(`${L}-wal`, "committed"); writeFileSync(`${L}-shm`, "index");
  const me = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
  const i = await run("restore-backup.sh", ["--install", enc(), key, out], { RESTORE_LIVE_DB: L, RESTORE_OWNER: me });
  expect(i.code).toBe(0);
  expect(log("systemctl.argv")).toBe("show -p ActiveState --value claude-cross-hub\nshow -p Job --value claude-cross-hub\n");
  expect(statSync(L).mode & 0o777).toBe(0o600);
  expect(existsSync(`${L}-wal`) || existsSync(`${L}-shm`)).toBe(false);
  // the old db keeps its WAL and SHM under matching names (SQLite pairs <db>-wal with <db>), so it stays a full rollback
  const kept = readdirSync(live).filter((f) => /^hub\.db\.before-restore-[0-9T.]+$/.test(f));
  expect(kept.length).toBe(1);
  expect(readFileSync(join(live, kept[0]), "utf8")).toBe("old");
  expect(readFileSync(join(live, `${kept[0]}-wal`), "utf8")).toBe("committed");
  expect(readFileSync(join(live, `${kept[0]}-shm`), "utf8")).toBe("index");
  // a second --install keeps the first kept copy too
  const i2 = await run("restore-backup.sh", ["--install", enc(), key, out], { RESTORE_LIVE_DB: L, RESTORE_OWNER: me });
  expect(i2.code).toBe(0);
  expect(readFileSync(join(live, kept[0]), "utf8")).toBe("old");
  expect(readdirSync(live).filter((f) => /^hub\.db\.before-restore-[0-9T.]+$/.test(f)).length).toBe(2);
  expect(Bun.spawnSync([REAL_SQLITE, L, "select x from t"]).stdout.toString().trim()).toBe("hello");
  const keyText = readFileSync(key, "utf8").match(/AGE-SECRET-KEY-\S+/)![0];
  for (const o of [b, r, bad, i]) expect(o.out + o.err).not.toContain(keyText);
});
