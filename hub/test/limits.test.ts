import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, kvGet } from "../src/db";
import { enroll, newInvite } from "../src/auth";
import { limitsFromEnv, dbUsed, storageCheck, refuseWrite, statusText, tenantPurge, isReadOnly, trimToFit, ownerRefusal, type Limits } from "../src/limits";
import { ownerAsk } from "../src/messages";

const OFF = limitsFromEnv({});
const lim = (o: Partial<Limits>): Limits => ({ ...OFF, ...o });
const fakeTg = () => { const said: string[] = []; return { said, tg: { send: async () => 1, edit: async () => {}, answerCallback: async () => {}, say: async (t: string) => (said.push(t), 1) } }; };

test("tenant mode off and nothing set: no cap, no switch (the hub behaves as before)", () => {
  expect(OFF).toEqual({ tenant: false, readonly: false, readonlyFile: null, maxDbBytes: null, maxPeers: null, maxLiveNotes: null,
    maxNoteBytesPerPeer: null, maxQueuedPerSender: null, maxConnsPerIp: null, wsBackpressureBytes: null });
  expect(limitsFromEnv({ HUB_TENANT_MODE: "", HUB_MAX_PEERS: "", HUB_READONLY: "0" })).toEqual(OFF); // compose passes empty values
});

test("tenant mode supplies the documented defaults; a set variable wins; READONLY sits next to the database", () => {
  const l = limitsFromEnv({ HUB_TENANT_MODE: "1", HUB_DB: "/data/t1/hub.db", HUB_MAX_PEERS: "3" });
  expect(l).toEqual({ tenant: true, readonly: false, readonlyFile: "/data/t1/READONLY", maxDbBytes: 100 * 1024 * 1024, maxPeers: 3, maxLiveNotes: 200,
    maxNoteBytesPerPeer: 10 * 1024 * 1024, maxQueuedPerSender: 50, maxConnsPerIp: 10, wsBackpressureBytes: 1024 * 1024 });
  expect(limitsFromEnv({ HUB_MAX_DB_BYTES: "5000" }).maxDbBytes).toBe(5000); // honoured outside tenant mode too
});

test("a malformed value is refused, never read as no cap", () => {
  for (const env of [{ HUB_MAX_DB_BYTES: "100MB" }, { HUB_MAX_PEERS: "0" }, { HUB_MAX_PEERS: "-1" }, { HUB_MAX_PEERS: "1e3" }, { HUB_TENANT_MODE: "yes" }, { HUB_READONLY: "true" }])
    expect(() => limitsFromEnv(env)).toThrow();
});

test("read-only: by variable, or while the flag file exists (checked each time, no restart)", () => {
  expect(isReadOnly(undefined)).toBe(false);
  expect(isReadOnly(limitsFromEnv({ HUB_READONLY: "1" }))).toBe(true);
  const f = join(mkdtempSync(join(tmpdir(), "ro-")), "READONLY");
  const l = limitsFromEnv({ HUB_READONLY_FILE: f });
  expect(isReadOnly(l)).toBe(false);
  writeFileSync(f, "");
  expect(isReadOnly(l)).toBe(true);
  rmSync(f);
  expect(isReadOnly(l)).toBe(false);
});

test("refuseWrite: reads always pass; writes are refused while read-only or at the cap; no limits = no gate", () => {
  const db = openDb(":memory:");
  expect(refuseWrite({ db }, "note_publish")).toBeNull();
  const ro = { db, limits: lim({ readonly: true }) };
  for (const t of ["send", "reply", "note_publish", "note_supersede", "note_stage", "note_commit", "note_outcome", "perm_req"])
    expect(refuseWrite(ro, t)).toEqual({ error: "forbidden", detail: expect.stringContaining("read-only") });
  for (const t of ["ack", "inbox", "peers", "note_search", "note_get", "note_standards", "note_slots"]) expect(refuseWrite(ro, t)).toBeNull();
  const full = { db, limits: lim({ maxDbBytes: 1 }) };
  expect(refuseWrite(full, "send")).toEqual({ error: "too_large", detail: expect.stringContaining("storage is full") });
  expect(refuseWrite(full, "inbox")).toBeNull();
  expect(refuseWrite({ db, limits: lim({ maxDbBytes: 1e12 }) }, "send")).toBeNull();
});

test("storage alert: once at 80%, once at 100%, not again across a restart; re-armed when use drops back", () => {
  const path = join(mkdtempSync(join(tmpdir(), "alert-")), "hub.db");
  let db = openDb(path);
  const used = dbUsed(db);
  const { said, tg } = fakeTg();
  const at = (cap: number) => storageCheck({ db, tg, limits: lim({ maxDbBytes: cap }) });
  expect(at(used * 2).full).toBe(false);
  expect(said).toEqual([]);
  at(Math.ceil(used / 0.85)); at(Math.ceil(used / 0.85));
  expect(said.length).toBe(1);
  expect(said[0]).toMatch(/storage is at 8\d%/);
  expect(at(used).full).toBe(true); at(used);
  expect(said.length).toBe(2);
  expect(said[1]).toContain("storage is full");
  db.close(); db = openDb(path); // a restart remembers what the owner was told
  at(used);
  expect(said.length).toBe(2);
  at(used * 2); // back under 80%: re-armed
  expect(kvGet(db, "limits:storage_alert")).toBe("0");
  at(used);
  expect(said.length).toBe(3);
  expect(said.join("\n")).not.toMatch(/[a-z]+@|token/i); // numbers only
});

test("status: storage, machines, read-only and tenant mode, with caps when set", () => {
  const db = openDb(":memory:");
  enroll(db, newInvite(db, Date.now()), "alice", Date.now());
  expect(statusText(db, OFF)).toMatch(/^Storage: [\d.]+ MB \(no cap\)\nMachines: 1\nRead-only: no\nTenant mode: off$/);
  expect(statusText(db, lim({ tenant: true, maxDbBytes: 100 * 1024 * 1024, maxPeers: 10, readonly: true })))
    .toMatch(/^Storage: [\d.]+ MB of 100\.0 MB \(\d+%\)\nMachines: 1 of 10\nRead-only: yes\nTenant mode: on$/);
});

test("tenant purge: spent invites, audit over 90 days, empty threads over 30 days; live rows stay", () => {
  const db = openDb(":memory:");
  const now = 1_000 * 86_400_000;
  newInvite(db, now - 2 * 86_400_000); newInvite(db, now); // expired a day ago / live
  db.query("INSERT INTO audit(ts,peer,action) VALUES(?,?,?),(?,?,?)").run(now - 91 * 86_400_000, "a", "old", now - 89 * 86_400_000, "a", "recent");
  db.query("INSERT INTO threads(id,a,b,turns,created_at) VALUES('t-old','a','b',1,?),('t-msg','a','b',1,?),('t-new','a','b',1,?)").run(now - 31 * 86_400_000, now - 31 * 86_400_000, now);
  db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES('m','a','b','t-msg',1,'x',?)").run(now - 31 * 86_400_000);
  tenantPurge(db, now);
  expect((db.query("SELECT count(*) c FROM invites").get() as any).c).toBe(1);
  expect(db.query("SELECT action FROM audit").all()).toEqual([{ action: "recent" }]);
  expect(db.query("SELECT id FROM threads ORDER BY id").all()).toEqual([{ id: "t-msg" }, { id: "t-new" }]);
});

test("alert edges: hovering between 70% and 80% does not repeat it; a failed send is retried after the back-off", async () => {
  const db = openDb(":memory:");
  const used = dbUsed(db);
  const { said, tg } = fakeTg();
  let clock = 0;
  const at = (pct: number, t: any = tg) => storageCheck({ db, tg: t, now: () => (clock += 61_000), limits: lim({ maxDbBytes: Math.ceil(used / pct) }) });
  at(0.85); at(0.75); at(0.85);
  expect(said.length).toBe(1);
  at(0.5); at(0.85);
  expect(said.length).toBe(2);
  at(0.5);
  const down = { ...tg, say: async () => { throw new Error("telegram down"); } };
  at(0.85, down);
  await Bun.sleep(0);
  at(0.85);
  expect(said.length).toBe(3);
});

const fill = (db: any, n: number, acked: boolean, body = "z".repeat(4000)) => {
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,1,?,?,?)");
  db.transaction(() => { for (let i = 0; i < n; i++) ins.run(`${acked ? "a" : "u"}${i}`, "a", "b", "t", body, i, acked ? i : null); })();
};
test("trim under storage pressure: oldest read mail and peer audit noise go, until use is under 80%; unread mail and owner audit stay", () => {
  const db = openDb(":memory:");
  fill(db, 50, false);
  db.query("INSERT INTO audit(ts,peer,action) VALUES(1,'a','perm_req_duplicate'),(1,'a','perm_verdict_rejected'),(1,null,'revoke')").run();
  const base = dbUsed(db);
  fill(db, 300, true);
  const cap = Math.ceil((dbUsed(db) + base) / 2 / 0.8); // trimming about half the read mail gets under 80%
  expect(trimToFit(db, cap)).toBeGreaterThan(0);
  expect(dbUsed(db)).toBeLessThan(cap * 0.8);
  expect((db.query("SELECT count(*) c FROM messages WHERE acked_at IS NULL").get() as any).c).toBe(50);
  const left = db.query("SELECT id FROM messages WHERE acked_at IS NOT NULL ORDER BY acked_at").all() as any[];
  expect(left.length).toBeGreaterThan(0);
  expect(left[0].id).not.toBe("a0"); // the oldest went first
  expect(db.query("SELECT action FROM audit WHERE action='revoke'").all().length).toBe(1);
  expect(trimToFit(db, 1)).toBeGreaterThanOrEqual(0); // nothing trimmable left: stops, never loops
  expect((db.query("SELECT count(*) c FROM messages WHERE acked_at IS NULL").get() as any).c).toBe(50);
});

test("owner from Telegram on a hosted hub: viewing always; read-only freezes the rest; at the cap only growing commands are refused", () => {
  const db = openDb(":memory:");
  const ro = lim({ readonly: true }), full = lim({ maxDbBytes: 1 });
  for (const c of ["peers", "notes", "status", "show", "help"]) { expect(ownerRefusal(db, c, ro)).toBeNull(); expect(ownerRefusal(db, c, full)).toBeNull(); }
  for (const c of ["revoke", "unpublish", "ask", "announce", "invite", "promote"]) expect(ownerRefusal(db, c, ro)).toContain("read-only");
  for (const c of ["ask", "announce", "invite", "link"]) expect(ownerRefusal(db, c, full)).toContain("storage is full");
  for (const c of ["revoke", "unpublish", "unlink", "rotate"]) expect(ownerRefusal(db, c, full)).toBeNull();
  expect(ownerRefusal(db, "announce", undefined)).toBeNull();
  // ownerAsk is called directly by the bot (reply-to continuations): gated there too, and capped like a sender
  enroll(db, newInvite(db, Date.now()), "bob", Date.now());
  expect(ownerAsk(db, Date.now(), "bob", "hi", undefined, "owner-tg", ro)).toContain("read-only");
  const cap1 = lim({ maxQueuedPerSender: 1 });
  expect(ownerAsk(db, Date.now(), "bob", "one", undefined, "owner-tg", cap1)).toHaveProperty("thread");
  expect(ownerAsk(db, Date.now(), "bob", "two", undefined, "owner-tg", cap1)).toContain("not read your earlier messages");
  expect(ownerAsk(db, Date.now(), "bob", "two", undefined, "owner-cli", ro)).toHaveProperty("thread"); // the host CLI is break-glass
});

test("trim never deletes audit rows unless asked (the hourly owner path), keeps 7 days of them and leaves a summary row", () => {
  const db = openDb(":memory:");
  const now = 1_000 * 86_400_000, old = now - 8 * 86_400_000, recent = now - 86_400_000;
  const ins = db.query("INSERT INTO audit(ts,peer,action,detail) VALUES(?,?,?,?)");
  const pad = "p".repeat(2000);
  db.transaction(() => {
    for (let i = 0; i < 200; i++) ins.run(old + i, "mallory", "perm_req_duplicate", pad);
    for (const a of ["perm_verdict_rejected", "tg_ignored", "perm_req_bad_id", "perm_req_over_limit", "perm_req_duplicate"]) ins.run(recent, "mallory", a, pad);
    ins.run(old, null, "revoke", "");
  })();
  const cap = Math.ceil(dbUsed(db) / 0.85);
  expect(trimToFit(db, cap, now)).toBe(0); // a peer-triggered trim: audit untouched
  expect((db.query("SELECT count(*) c FROM audit").get() as any).c).toBe(206);
  expect(trimToFit(db, cap, now, true)).toBeGreaterThan(0);
  const left = db.query("SELECT action, ts FROM audit WHERE ts>=? ORDER BY action").all(now - 7 * 86_400_000) as any[];
  expect(left.map((r) => r.action)).toEqual(["audit_trimmed", "perm_req_bad_id", "perm_req_duplicate", "perm_req_over_limit", "perm_verdict_rejected", "tg_ignored"]);
  expect(db.query("SELECT 1 FROM audit WHERE action='revoke'").get()).toBeTruthy(); // owner actions are never trimmed
  const sum = db.query("SELECT peer, detail FROM audit WHERE action='audit_trimmed'").get() as any;
  expect(sum.peer).toBeNull();
  expect(sum.detail).toMatch(new RegExp(`^n=\\d+ oldest=${old}$`));
});

test("trim keeps read mail younger than the /ask window (7 days), so rate, reply and ask counters never lose their rows", () => {
  const db = openDb(":memory:");
  const now = 1_000 * 86_400_000;
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,1,?,?,?)");
  db.transaction(() => { for (let i = 0; i < 100; i++) ins.run(`r${i}`, "a", "b", "t", "z".repeat(4000), now - 6 * 86_400_000, now); })();
  expect(trimToFit(db, 1, now)).toBe(0);
  expect((db.query("SELECT count(*) c FROM messages").get() as any).c).toBe(100);
});

test("alert retry backs off: after a failed send, no new attempt for a minute", async () => {
  const db = openDb(":memory:");
  const used = dbUsed(db);
  let t = 5_000_000, tries = 0;
  const tg = { send: async () => 1, edit: async () => {}, answerCallback: async () => {}, say: async () => { tries++; throw new Error("down"); } };
  const at = () => storageCheck({ db, tg, now: () => t, limits: lim({ maxDbBytes: used }) });
  at(); await Bun.sleep(0);
  at(); at();
  expect(tries).toBe(1);
  t += 61_000; at(); await Bun.sleep(0);
  expect(tries).toBe(2);
});

test("HUB_READONLY_FILE must be absolute (a relative one would depend on the working directory)", () => {
  expect(() => limitsFromEnv({ HUB_READONLY_FILE: "READONLY" })).toThrow(/absolute/);
  expect(limitsFromEnv({ HUB_READONLY_FILE: "/data/READONLY" }).readonlyFile).toBe("/data/READONLY");
});
