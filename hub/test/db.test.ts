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

// Schema at 154fa1e (the base of the playbook work): every current table, notes with FTS and its triggers.
const CURRENT = `
CREATE TABLE peers(name TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_at INT, revoked_at INT,
  max_visibility TEXT DEFAULT 'linked');
CREATE TABLE invites(code_hash TEXT PRIMARY KEY, expires_at INT, used_at INT, peer TEXT, kind TEXT DEFAULT 'rotate');
CREATE TABLE links(a TEXT, b TEXT, PRIMARY KEY(a,b));
CREATE TABLE threads(id TEXT PRIMARY KEY, a TEXT, b TEXT, turns INT, paused INT DEFAULT 0, created_at INT);
CREATE TABLE messages(id TEXT PRIMARY KEY, from_peer TEXT, to_peer TEXT, thread_id TEXT, turn INT, body TEXT,
  created_at INT, delivered_at INT, acked_at INT, answered_at INT);
CREATE TABLE approvals(id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, peer TEXT, tool_name TEXT, description TEXT,
  input_preview TEXT, created_at INT, expires_at INT, verdict TEXT, tg_message_id INT, conn_id TEXT);
CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE audit(ts INT, peer TEXT, action TEXT, detail TEXT, actor TEXT);
CREATE INDEX messages_to ON messages(to_peer, acked_at);
CREATE INDEX messages_from ON messages(from_peer, created_at);
CREATE INDEX messages_thread ON messages(thread_id);
CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT, project TEXT, kind TEXT, title TEXT, body TEXT,
  tags TEXT, visibility TEXT, supersedes INT, superseded_by INT, uses INT DEFAULT 0, created_at INT, updated_at INT);
CREATE INDEX notes_author ON notes(author, created_at);
CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tags, content='notes', content_rowid='id');
CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid,title,body,tags) VALUES(new.id,new.title,new.body,new.tags);
END;
CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts,rowid,title,body,tags) VALUES('delete',old.id,old.title,old.body,old.tags);
END;
CREATE TRIGGER notes_au AFTER UPDATE OF title,body,tags ON notes BEGIN
  INSERT INTO notes_fts(notes_fts,rowid,title,body,tags) VALUES('delete',old.id,old.title,old.body,old.tags);
  INSERT INTO notes_fts(rowid,title,body,tags) VALUES(new.id,new.title,new.body,new.tags);
END;`;

const currentDb = () => {
  const path = join(mkdtempSync(join(tmpdir(), "hubdb-")), "hub.db");
  const d = new Database(path);
  d.exec(CURRENT);
  const ins = d.query(`INSERT INTO notes(id,author,project,kind,title,body,tags,visibility,supersedes,superseded_by,created_at,updated_at)
    VALUES(?,'alice','alice',?,?,?,'bun','linked',?,?,1,1)`);
  ins.run(1, "practice", "wal mode", "use wal", null, null);
  ins.run(2, "learning", "v1", "first", null, 3);
  ins.run(3, "learning", "v2", "second", 2, 4);
  ins.run(4, "learning", "v3", "third", 3, null);
  ins.run(5, "learning", "orphan", "after unpublish", 99, null); // its predecessor was unpublished
  d.close();
  return path;
};
const dump = (db: Database) => ({ rows: db.query("SELECT * FROM notes ORDER BY id").all(), cols: db.query("PRAGMA table_info(notes)").all() });

test("populated current schema migrates once; rerun is a no-op", () => {
  const path = currentDb();
  const OLD_COLS = "SELECT id,author,project,kind,title,body,tags,visibility,supersedes,superseded_by,uses,created_at,updated_at FROM notes ORDER BY id";
  const raw = new Database(path);
  const original = raw.query(OLD_COLS).all();
  raw.close();
  const first = openDb(path);
  expect(first.query(OLD_COLS).all()).toEqual(original); // the migration changes no existing value
  const before = dump(first);
  first.close();
  const db = openDb(path);
  expect(db.query("SELECT id, lineage, version FROM notes ORDER BY id").values()).toEqual([[1, 1, 1], [2, 2, 1], [3, 2, 2], [4, 2, 3], [5, 5, 1]]);
  expect(db.query("SELECT count(*) c FROM notes WHERE tier IS NOT NULL OR rejected_at IS NOT NULL OR meta IS NOT NULL").get()).toEqual({ c: 0 });
  expect(dump(db)).toEqual(before);
  expect(db.query("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'wal'").all()).toEqual([{ rowid: 1 }]);
  db.run("INSERT INTO notes(author,title,body,tags) VALUES('bob','journal','fresh row','x')");
  expect(db.query("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'journal'").all()).toEqual([{ rowid: 6 }]);
  expect((db.query("SELECT version FROM notes WHERE id=6").get() as any).version).toBe(1);
});

test("fresh database has outcomes, staged and the playbook indexes", () => {
  const db = openDb(":memory:");
  const names = (db.query("SELECT name FROM sqlite_master").all() as { name: string }[]).map((r) => r.name);
  for (const n of ["outcomes", "outcomes_peer", "staged", "notes_standard_slot", "notes_lineage", "notes_slot"]) expect(names).toContain(n);
  const cols = (db.query("PRAGMA table_info(notes)").all() as { name: string }[]).map((c) => c.name);
  for (const c of ["domain", "slot", "meta", "tier", "parent", "lineage", "version", "why_better", "evidence", "rejected_at"]) expect(cols).toContain(c);
});

test("one standard per slot is a constraint", () => {
  const db = openDb(":memory:");
  const ins = db.query("INSERT INTO notes(author,kind,title,body,tags,slot,tier) VALUES('a','decision','t','b','',?,?)");
  ins.run("frontend/x", "standard");
  ins.run("frontend/x", null);
  expect(() => ins.run("frontend/x", "standard")).toThrow(/UNIQUE constraint failed/);
  db.run("UPDATE notes SET tier='deprecated' WHERE tier='standard'");
  expect(() => ins.run("frontend/x", "standard")).not.toThrow();
  expect(() => ins.run("frontend/y", "standard")).not.toThrow();
});
