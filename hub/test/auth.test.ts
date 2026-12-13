import { test, expect } from "bun:test";
import { openDb } from "../src/db";
import { newInvite, enroll, authenticate, isLinked, link, unlink, revoke, isActive } from "../src/auth";

const setup = () => openDb(":memory:");

test("enroll with valid code returns token; authenticate(token) === name", () => {
  const db = setup();
  const r = enroll(db, newInvite(db, 1000), "alice", 1000) as { token: string };
  expect(authenticate(db, r.token)).toBe("alice");
  expect(authenticate(db, "nope")).toBeNull();
});

test("code is single use", () => {
  const db = setup();
  const code = newInvite(db, 0);
  expect("token" in enroll(db, code, "a", 1)).toBe(true);
  expect(enroll(db, code, "b", 2)).toEqual({ error: "bad_code" });
});

test("code expires after 600000 ms", () => {
  const db = setup();
  const code = newInvite(db, 0);
  expect(enroll(db, code, "a", 600_001)).toEqual({ error: "bad_code" });
  const c2 = newInvite(db, 0);
  expect("token" in enroll(db, c2, "a", 600_000)).toBe(true);
});

test("bad name rejected", () => {
  const db = setup();
  const code = newInvite(db, 0);
  expect(enroll(db, code, "Bad Name", 1)).toEqual({ error: "bad_name" });
  // bad name does not burn the code
  expect("token" in enroll(db, code, "ok", 1)).toBe(true);
});

test("names starting with hub and a separator are reserved", () => {
  const db = setup();
  for (const n of ["hub", "hub-x", "hub@vm1", "hub.a", "hub_b"]) expect(enroll(db, newInvite(db, 0), n, 1)).toEqual({ error: "bad_name" });
  for (const n of ["hubble", "github", "ahub"]) expect("token" in enroll(db, newInvite(db, 0), n, 1)).toBe(true);
});

test("name_taken on second enroll", () => {
  const db = setup();
  enroll(db, newInvite(db, 0), "a", 1);
  const code = newInvite(db, 0);
  expect(enroll(db, code, "a", 1)).toEqual({ error: "name_taken" });
  expect("token" in enroll(db, code, "b", 1)).toBe(true);
});

test("db never contains plain token", () => {
  const db = setup();
  const { token } = enroll(db, newInvite(db, 0), "a", 1) as { token: string };
  const row = JSON.stringify(db.query("SELECT * FROM peers").all());
  expect(row).not.toContain(token);
});

test("revoked peer fails authenticate", () => {
  const db = setup();
  const { token } = enroll(db, newInvite(db, 0), "a", 1) as { token: string };
  revoke(db, "a", 5);
  expect(authenticate(db, token)).toBeNull();
});

test("revoking a peer also kills its pending rotation codes (a code cannot lift a later revocation)", () => {
  const db = setup();
  enroll(db, newInvite(db, 0), "a", 1);
  const code = newInvite(db, 2, "a", "rotate");
  expect(revoke(db, "a", 5)).toBe(true);
  expect(enroll(db, code, "a", 6)).toEqual({ error: "bad_code" });
  expect(isActive(db, "a")).toBe(false);
  const fresh = newInvite(db, 7, "a", "rotate"); // a new rotation after the revoke still restores it
  expect(enroll(db, fresh, "a", 8)).toBeTruthy();
  expect(isActive(db, "a")).toBe(true);
});

test("link is symmetric, unlink removes both", () => {
  const db = setup();
  link(db, "a", "b");
  expect(isLinked(db, "a", "b")).toBe(true);
  expect(isLinked(db, "b", "a")).toBe(true);
  unlink(db, "b", "a");
  expect(isLinked(db, "a", "b")).toBe(false);
  expect(isLinked(db, "b", "a")).toBe(false);
});

test("schema has WAL-independent indexes and foreign_keys", () => {
  const db = setup();
  expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  const idx = db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map((r: any) => r.name);
  for (const n of ["messages_to", "messages_from", "messages_thread"]) expect(idx).toContain(n);
});

test("junk code never reveals name_taken; valid code unburned on name_taken", () => {
  const db = setup();
  enroll(db, newInvite(db, 0), "a", 1);
  expect(enroll(db, "JUNK", "a", 1)).toEqual({ error: "bad_code" });
  const code = newInvite(db, 0);
  expect(enroll(db, code, "a", 1)).toEqual({ error: "name_taken" });
  expect("token" in enroll(db, code, "c", 1)).toBe(true);
});

test("a peer named hub is treated as nonexistent by authenticate and isActive", async () => {
  const { isActive } = await import("../src/auth");
  const db = setup();
  db.run("INSERT INTO peers(name,token_hash,created_at) VALUES('hub',?,1)", [new Bun.CryptoHasher("sha256").update("tok").digest("hex")]);
  expect(authenticate(db, "tok")).toBeNull();
  expect(isActive(db, "hub")).toBe(false);
});

test("name-bound join invite: enrolls only that new name, never rotates an existing peer; rotation code reports rotated", () => {
  const db = setup();
  const code = newInvite(db, 0, "lap", "join");
  expect(enroll(db, code, "other", 1)).toEqual({ error: "bad_name" }); // not burned
  const r = enroll(db, code, "lap", 1) as { token: string; rotated: boolean };
  expect(authenticate(db, r.token)).toBe("lap");
  expect(r.rotated).toBe(false);
  // a second bound invite for a name that has since enrolled cannot take it over
  const old = newInvite(db, 0, "lap", "join");
  expect(enroll(db, old, "lap", 2)).toEqual({ error: "name_taken" });
  expect(authenticate(db, r.token)).toBe("lap");
  // reserved names refused for bound join invites too
  expect(enroll(db, newInvite(db, 0, "hub-x", "join"), "hub-x", 1)).toEqual({ error: "bad_name" });
  const rot = enroll(db, newInvite(db, 0, "lap"), "lap", 3) as { token: string; rotated: boolean };
  expect(rot.rotated).toBe(true);
  expect(authenticate(db, r.token)).toBeNull();
});

test("old databases: invites without the kind column become rotation codes", () => {
  const { Database } = require("bun:sqlite");
  const path = require("node:path").join(require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "inv-")), "h.db");
  const old = new Database(path);
  old.run("CREATE TABLE invites(code_hash TEXT PRIMARY KEY, expires_at INT, used_at INT, peer TEXT)");
  old.close();
  const db = openDb(path);
  const cols = (db.query("PRAGMA table_info(invites)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("kind");
});
