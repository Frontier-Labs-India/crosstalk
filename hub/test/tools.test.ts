// usage.ts and snapshot.ts: the read-only tools a hosted hub's sibling containers run against the tenant's database.
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { openDb } from "../src/db";
import { enroll, newInvite, revoke } from "../src/auth";
import { announce } from "../src/messages";

const tool = (name: string, env: Record<string, string>) => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("HUB_") && !k.startsWith("TG_")) e[k] = v;
  return Bun.spawnSync([process.execPath, join(import.meta.dir, `../src/${name}.ts`)], { env: { ...e, ...env }, stdout: "pipe", stderr: "pipe" });
};
const dir = () => mkdtempSync(join(tmpdir(), "tools-"));

/** A hub db with active, revoked and hub peers, a message body and tokens (all of which usage must never print). */
function seeded() {
  const d = dir(), path = join(d, "hub.db"), db = openDb(path);
  const tokens = ["ann", "bob", "cy"].map((n) => (enroll(db, newInvite(db, 1), n, 1) as { token: string }).token);
  revoke(db, "cy", 2);
  announce(db, "SECRET-BODY-very-private", 3);
  return { d, path, db, tokens };
}

test("usage prints numbers only and counts active peers", () => {
  const { d, path, db, tokens } = seeded();
  const r = tool("usage", { HUB_DB: path, HUB_TENANT_MODE: "1" });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  const out = r.stdout.toString();
  expect(out.endsWith("\n") && out.trim().split("\n").length === 1).toBe(true);
  const u = JSON.parse(out);
  expect(Object.keys(u)).toEqual(["dbBytes", "walBytes", "peers", "maxPeers"]);
  for (const v of Object.values(u)) expect(Number.isSafeInteger(v)).toBe(true);
  expect(u).toMatchObject({ peers: 2, maxPeers: 10 }); // ann and bob; cy is revoked; the hub row never counts
  expect(u.dbBytes).toBe(Bun.file(path).size);
  expect(u.walBytes).toBe(existsSync(path + "-wal") ? Bun.file(path + "-wal").size : 0);
  const all = out + r.stderr.toString();
  for (const s of ["SECRET-BODY", "ann", "bob", ...tokens]) expect(all).not.toContain(s);
  expect(tool("usage", { HUB_DB: path, HUB_MAX_PEERS: "3" }).stdout.toString()).toContain('"maxPeers":3');
  // outside tenant mode with no cap: 0 means "no cap", so the line stays numbers only
  expect(JSON.parse(tool("usage", { HUB_DB: path }).stdout.toString()).maxPeers).toBe(0);
  // read only: nothing written to the database
  const before = db.query("SELECT count(*) c FROM audit").get();
  tool("usage", { HUB_DB: path });
  expect(db.query("SELECT count(*) c FROM audit").get()).toEqual(before);
  db.close();
  void d;
});

test("usage refuses a missing HUB_DB, a missing file, a symlink and malformed limits, with nothing on stdout", () => {
  const { d, path } = seeded();
  const link = join(d, "link.db");
  symlinkSync(path, link);
  for (const env of [{}, { HUB_DB: join(d, "absent.db") }, { HUB_DB: link }, { HUB_DB: path, HUB_MAX_PEERS: "ten" }]) {
    const r = tool("usage", env as Record<string, string>);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout.toString()).toBe("");
  }
  expect(existsSync(join(d, "absent.db"))).toBe(false); // never created
});

test("snapshot streams a valid gzipped db and leaves no snapshot file", () => {
  const d = dir(), path = join(d, "hub.db");
  const w = openDb(path);
  w.run("PRAGMA wal_autocheckpoint=0"); // keep rows in the WAL: the snapshot must include them
  w.run("CREATE TABLE blob_t(b BLOB)");
  const ins = w.query("INSERT INTO blob_t VALUES (?)");
  for (let i = 0; i < 48; i++) ins.run(randomBytes(64 * 1024)); // ~3 MB, incompressible: catches truncated stdout
  enroll(w, newInvite(w, 1), "ann", 1);
  expect(Bun.file(path + "-wal").size).toBeGreaterThan(1_000_000);
  const r = tool("snapshot", { HUB_DB: path });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  const out = join(dir(), "snap.db");
  writeFileSync(out, gunzipSync(r.stdout));
  const s = new Database(out, { readonly: true });
  expect(s.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(s.query("SELECT count(*) c FROM blob_t").get()).toEqual({ c: 48 });
  expect(s.query("SELECT name FROM peers WHERE name='ann'").get()).toEqual({ name: "ann" });
  s.close();
  expect(readdirSync(d).filter((f) => f.startsWith(".snapshot-"))).toEqual([]);
  w.close();
});

test("snapshot removes a stale snapshot first", () => {
  const d = dir(), path = join(d, "hub.db");
  openDb(path).close();
  const outside = join(dir(), "victim");
  writeFileSync(outside, "keep");
  writeFileSync(join(d, ".snapshot-stale.db"), "x".repeat(1000));
  writeFileSync(join(d, ".snapshot-stale.db-journal"), "x");
  symlinkSync(outside, join(d, ".snapshot-link.db")); // removed as a link, never followed
  const r = tool("snapshot", { HUB_DB: path });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  expect(readdirSync(d).filter((f) => f.startsWith(".snapshot-"))).toEqual([]);
  expect(Bun.file(outside).size).toBe(4);
  expect(gunzipSync(r.stdout).subarray(0, 16).toString()).toBe("SQLite format 3\0");
});

test("snapshot failure: non-zero exit, nothing on stdout, no snapshot file left", () => {
  const d = dir();
  writeFileSync(join(d, "hub.db"), "not a database at all, just text that is long enough to have a header".repeat(20));
  const link = join(d, "link.db");
  symlinkSync(join(d, "hub.db"), link);
  for (const env of [{}, { HUB_DB: join(d, "hub.db") }, { HUB_DB: link }, { HUB_DB: join(d, "absent.db") }]) {
    const r = tool("snapshot", env as Record<string, string>);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout.length).toBe(0);
    expect(readdirSync(d).filter((f) => f.startsWith(".snapshot-"))).toEqual([]);
  }
  expect(existsSync(join(d, "absent.db"))).toBe(false);
});

test("snapshot lock: a concurrent run fails cleanly without deleting the other run's file; a stale lock is taken over", () => {
  const d = dir(), path = join(d, "hub.db");
  openDb(path).close();
  writeFileSync(join(d, ".snapshot.lock"), "");
  writeFileSync(join(d, ".snapshot-inprogress.db"), "other run");
  const r = tool("snapshot", { HUB_DB: path });
  expect(r.exitCode).not.toBe(0);
  expect(r.stdout.length).toBe(0);
  expect(r.stderr.toString()).toContain("another snapshot is running");
  expect(existsSync(join(d, ".snapshot-inprogress.db"))).toBe(true);
  expect(existsSync(join(d, ".snapshot.lock"))).toBe(true); // not ours: left alone
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(d, ".snapshot.lock"), old, old); // older than any run can take: stale
  const s = tool("snapshot", { HUB_DB: path });
  expect(s.exitCode, s.stderr.toString()).toBe(0);
  expect(gunzipSync(s.stdout).subarray(0, 16).toString()).toBe("SQLite format 3\0");
  expect(readdirSync(d).filter((f) => f.startsWith(".snapshot"))).toEqual([]);
});
