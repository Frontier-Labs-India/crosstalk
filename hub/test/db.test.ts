import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";

// Schema of the first deployed hub (b9ad65d), which the live database still has.
const OLD = `
CREATE TABLE peers(name TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_at INT, revoked_at INT);
CREATE TABLE invites(code_hash TEXT PRIMARY KEY, expires_at INT, used_at INT);
CREATE TABLE links(a TEXT, b TEXT, PRIMARY KEY(a,b));
CREATE TABLE threads(id TEXT PRIMARY KEY, a TEXT, b TEXT, turns INT, paused INT DEFAULT 0, created_at INT);
CREATE TABLE messages(id TEXT PRIMARY KEY, from_peer TEXT, to_peer TEXT, thread_id TEXT, turn INT, body TEXT,
  created_at INT, delivered_at INT, acked_at INT, answered_at INT);
CREATE TABLE approvals(id INTEGER PRIMARY KEY, request_id TEXT, peer TEXT, tool_name TEXT, description TEXT,
  input_preview TEXT, created_at INT, expires_at INT, verdict TEXT, tg_message_id INT, conn_id TEXT);
CREATE TABLE audit(ts INT, peer TEXT, action TEXT, detail TEXT);`;

const oldDb = (rows: boolean) => {
  const path = join(mkdtempSync(join(tmpdir(), "hubdb-")), "hub.db");
  const d = new Database(path);
  d.exec(OLD);
  if (rows) {
    for (const i of [1, 2, 3]) d.run(`INSERT INTO approvals(id,request_id,peer,verdict,tg_message_id,conn_id) VALUES(${i},'r${i}','alice','allow',${900 + i},'c')`);
    d.run("DELETE FROM approvals WHERE id=3");
    d.run("INSERT INTO invites(code_hash,expires_at) VALUES('h',1)");
  }
  d.close();
  return path;
};
const sqlOf = (db: Database) => (db.query("SELECT sql FROM sqlite_master WHERE name='approvals'").get() as any).sql as string;

test("old schema with rows: approvals rebuilt with AUTOINCREMENT, rows kept, ids never reused; invites gain peer; rerun is a no-op", () => {
  const path = oldDb(true);
  openDb(path).close();
  const db = openDb(path); // second start: nothing to do
  expect(sqlOf(db)).toContain("AUTOINCREMENT");
  expect(db.query("SELECT id, request_id, tg_message_id, verdict FROM approvals ORDER BY id").all()).toEqual([
    { id: 1, request_id: "r1", tg_message_id: 901, verdict: "allow" },
    { id: 2, request_id: "r2", tg_message_id: 902, verdict: "allow" },
  ]);
  expect(db.query("SELECT code_hash, peer FROM invites").all()).toEqual([{ code_hash: "h", peer: null }]);
  db.run("DELETE FROM approvals WHERE id=2");
  const id = db.query("INSERT INTO approvals(request_id) VALUES('n')").run().lastInsertRowid;
  expect(Number(id)).toBe(3);
  expect(db.query("SELECT name FROM sqlite_master WHERE name='approvals_old'").get()).toBeNull();
});

test("old schema, empty tables: migrated once, and a fresh database needs no migration", () => {
  const db = openDb(oldDb(false));
  expect(sqlOf(db)).toContain("AUTOINCREMENT");
  const fresh = openDb(":memory:");
  expect(sqlOf(fresh)).toContain("AUTOINCREMENT");
  expect((fresh.query("PRAGMA table_info(invites)").all() as any[]).map((c) => c.name)).toContain("peer");
});

// Schema at 5311ca8, which the live database has now (approvals already AUTOINCREMENT, invites.peer present).
const V1 = `
CREATE TABLE peers(name TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_at INT, revoked_at INT);
CREATE TABLE invites(code_hash TEXT PRIMARY KEY, expires_at INT, used_at INT, peer TEXT);
CREATE TABLE links(a TEXT, b TEXT, PRIMARY KEY(a,b));
CREATE TABLE threads(id TEXT PRIMARY KEY, a TEXT, b TEXT, turns INT, paused INT DEFAULT 0, created_at INT);
CREATE TABLE messages(id TEXT PRIMARY KEY, from_peer TEXT, to_peer TEXT, thread_id TEXT, turn INT, body TEXT,
  created_at INT, delivered_at INT, acked_at INT, answered_at INT);
CREATE TABLE approvals(id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, peer TEXT, tool_name TEXT, description TEXT,
  input_preview TEXT, created_at INT, expires_at INT, verdict TEXT, tg_message_id INT, conn_id TEXT);
CREATE TABLE audit(ts INT, peer TEXT, action TEXT, detail TEXT);
CREATE INDEX messages_to ON messages(to_peer, acked_at);
CREATE INDEX messages_from ON messages(from_peer, created_at);
CREATE INDEX messages_thread ON messages(thread_id);`;

test("5311ca8 schema with rows: peers gain max_visibility='linked', notes + fts work, rerun is a no-op", () => {
  const path = join(mkdtempSync(join(tmpdir(), "hubdb-")), "hub.db");
  const d = new Database(path);
  d.exec(V1);
  d.run("INSERT INTO peers(name,token_hash,created_at) VALUES('alice','h1',1),('bob','h2',2)");
  d.run("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES('m1','alice','bob','t1',1,'hi',1)");
  d.close();
  openDb(path).close();
  const db = openDb(path);
  expect(db.query("SELECT name, max_visibility FROM peers ORDER BY name").all()).toEqual([
    { name: "alice", max_visibility: "linked" }, { name: "bob", max_visibility: "linked" },
  ]);
  expect(db.query("SELECT body FROM messages").all()).toEqual([{ body: "hi" }]);
  db.run("INSERT INTO peers(name,token_hash) VALUES('carol','h3')");
  expect(db.query("SELECT max_visibility FROM peers WHERE name='carol'").get()).toEqual({ max_visibility: "linked" });
  db.run("INSERT INTO notes(author,title,body,tags) VALUES('alice','wal mode','use it','bun')");
  expect(db.query("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'wal'").all()).toEqual([{ rowid: 1 }]);
  db.run("UPDATE notes SET title='journal' WHERE id=1");
  expect(db.query("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'wal'").all()).toEqual([]);
  db.run("DELETE FROM notes");
  expect(db.query("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'journal'").all()).toEqual([]);
  db.close();
  const again = openDb(path);
  expect((again.query("PRAGMA table_info(peers)").all() as any[]).filter((c) => c.name === "max_visibility")).toHaveLength(1);
});

test("5311ca8 schema: audit gains actor, kv table added; a peer named hub is revoked once with an audit row; rerun is a no-op", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "hubdb-")), "hub.db");
  const d = new Database(path);
  d.exec(V1);
  d.run("INSERT INTO peers(name,token_hash,created_at) VALUES('hub','hh',1),('alice','h1',1)");
  d.run("INSERT INTO audit(ts,peer,action,detail) VALUES(1,null,'invite','')");
  d.close();
  openDb(path).close();
  const db = openDb(path);
  expect(db.query("SELECT name FROM peers WHERE revoked_at IS NOT NULL").all()).toEqual([{ name: "hub" }]);
  expect(db.query("SELECT peer, action FROM audit WHERE action='hub_reserved_revoked'").all()).toEqual([{ peer: "hub", action: "hub_reserved_revoked" }]);
  expect(db.query("SELECT actor FROM audit WHERE action='invite'").get()).toEqual({ actor: null });
  expect((db.query("PRAGMA table_info(audit)").all() as any[]).filter((c) => c.name === "actor")).toHaveLength(1);
  const { kvGet, kvSet } = await import("../src/db");
  expect(kvGet(db, "tg_last_update_id")).toBeNull();
  kvSet(db, "tg_last_update_id", "5"); kvSet(db, "tg_last_update_id", "6");
  db.close();
  expect(kvGet(openDb(path), "tg_last_update_id")).toBe("6");
});
