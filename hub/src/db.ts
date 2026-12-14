import { Database } from "bun:sqlite";

export type Db = Database;

// Playbook record columns. tier: NULL is a candidate, else 'standard' or 'deprecated'; only commands.ts writes it (R30).
const PLAYBOOK_COLS: [string, string][] = [["domain", "TEXT"], ["slot", "TEXT"], ["meta", "TEXT"], ["tier", "TEXT"], ["parent", "INT"],
  ["lineage", "INT"], ["version", "INT DEFAULT 1"], ["why_better", "TEXT"], ["evidence", "TEXT"], ["rejected_at", "INT"]];

// AUTOINCREMENT: a purged approval's id is never reused, so an old Telegram button cannot name a newer request.
const APPROVALS = `id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, peer TEXT, tool_name TEXT, description TEXT,
  input_preview TEXT, created_at INT, expires_at INT, verdict TEXT, tg_message_id INT, conn_id TEXT`;
const APPROVAL_COLS = "id,request_id,peer,tool_name,description,input_preview,created_at,expires_at,verdict,tg_message_id,conn_id";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS peers(name TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_at INT, revoked_at INT,
  max_visibility TEXT DEFAULT 'linked');
-- kind: with peer set, 'rotate' (re-enrolls that existing peer) or 'join' (enrolls only that new name).
CREATE TABLE IF NOT EXISTS invites(code_hash TEXT PRIMARY KEY, expires_at INT, used_at INT, peer TEXT, kind TEXT DEFAULT 'rotate');
CREATE TABLE IF NOT EXISTS links(a TEXT, b TEXT, PRIMARY KEY(a,b));
CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, a TEXT, b TEXT, turns INT, paused INT DEFAULT 0, created_at INT);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, from_peer TEXT, to_peer TEXT, thread_id TEXT, turn INT, body TEXT,
  created_at INT, delivered_at INT, acked_at INT, answered_at INT);
CREATE TABLE IF NOT EXISTS approvals(${APPROVALS});
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit(ts INT, peer TEXT, action TEXT, detail TEXT, actor TEXT);
CREATE INDEX IF NOT EXISTS messages_to ON messages(to_peer, acked_at);
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_peer, created_at);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
-- A recipient's mail in delivery order, so a push streams from the head of the queue instead of sorting every body.
CREATE INDEX IF NOT EXISTS messages_to_order ON messages(to_peer, created_at, id);
CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT, project TEXT, kind TEXT, title TEXT, body TEXT,
  tags TEXT, visibility TEXT, supersedes INT, superseded_by INT, uses INT DEFAULT 0, created_at INT, updated_at INT,
  ${PLAYBOOK_COLS.map(([c, t]) => `${c} ${t}`).join(", ")});
CREATE INDEX IF NOT EXISTS notes_author ON notes(author, created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(title, body, tags, content='notes', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid,title,body,tags) VALUES(new.id,new.title,new.body,new.tags);
END;
CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts,rowid,title,body,tags) VALUES('delete',old.id,old.title,old.body,old.tags);
END;
CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE OF title,body,tags ON notes BEGIN
  INSERT INTO notes_fts(notes_fts,rowid,title,body,tags) VALUES('delete',old.id,old.title,old.body,old.tags);
  INSERT INTO notes_fts(rowid,title,body,tags) VALUES(new.id,new.title,new.body,new.tags);
END;
-- One outcome per peer per record (the latest wins); one open staged batch per peer.
CREATE TABLE IF NOT EXISTS outcomes(note_id INT, peer TEXT, project TEXT, outcome TEXT, detail TEXT, created_at INT, PRIMARY KEY(note_id, peer));
CREATE INDEX IF NOT EXISTS outcomes_peer ON outcomes(peer, created_at);
CREATE TABLE IF NOT EXISTS staged(peer TEXT PRIMARY KEY, id TEXT, records TEXT, created_at INT, expires_at INT);
-- Mini App (miniapp.ts): sha256 of each initData hash already used (one initData mints at most one session), and the
-- sessions, by sha256 of their token. Times in ms.
CREATE TABLE IF NOT EXISTS app_seen(hash_hash TEXT PRIMARY KEY, expires_at INT);
CREATE TABLE IF NOT EXISTS app_sessions(token_hash TEXT PRIMARY KEY, created_at INT, last_seen INT, expires_at INT);
`;

// Run after the notes ALTERs: these index columns an older database gains only there.
const POST_SCHEMA = `
CREATE UNIQUE INDEX IF NOT EXISTS notes_standard_slot ON notes(slot) WHERE tier='standard';
CREATE INDEX IF NOT EXISTS notes_lineage ON notes(lineage);
CREATE INDEX IF NOT EXISTS notes_slot ON notes(slot);
`;

// Lineage of rows that predate it: a root has no predecessor or a dangling one (left by /unpublish); version is depth + 1.
// A row on no chain from a root (a cycle, never written by the hub) becomes its own root.
const BACKFILL = `
WITH RECURSIVE chain(id, root, depth) AS (
  SELECT id, id, 0 FROM notes WHERE supersedes IS NULL OR supersedes NOT IN (SELECT id FROM notes)
  UNION ALL
  SELECT n.id, c.root, c.depth + 1 FROM notes n JOIN chain c ON n.supersedes = c.id
)
UPDATE notes SET lineage = chain.root, version = chain.depth + 1 FROM chain WHERE chain.id = notes.id AND notes.lineage IS NULL;
UPDATE notes SET lineage = id, version = 1 WHERE lineage IS NULL;
`;

export function openDb(path: string): Db {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA synchronous=NORMAL");
  db.run("PRAGMA busy_timeout=5000");
  db.run("PRAGMA foreign_keys=ON");
  migrate(db);
  return db;
}

// Schema plus idempotent upgrades of a database created by an older hub; run on every start, all-or-nothing.
function migrate(db: Db) {
  db.transaction(() => {
    db.exec(SCHEMA);
    const peerCols = (db.query("PRAGMA table_info(peers)").all() as { name: string }[]).map((c) => c.name);
    if (!peerCols.includes("max_visibility")) db.run("ALTER TABLE peers ADD COLUMN max_visibility TEXT DEFAULT 'linked'");
    const cols = (db.query("PRAGMA table_info(invites)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("peer")) db.run("ALTER TABLE invites ADD COLUMN peer TEXT");
    if (!cols.includes("kind")) db.run("ALTER TABLE invites ADD COLUMN kind TEXT DEFAULT 'rotate'"); // older bound codes were rotations
    const auditCols = (db.query("PRAGMA table_info(audit)").all() as { name: string }[]).map((c) => c.name);
    if (!auditCols.includes("actor")) db.run("ALTER TABLE audit ADD COLUMN actor TEXT");
    const noteCols = (db.query("PRAGMA table_info(notes)").all() as { name: string }[]).map((c) => c.name);
    for (const [c, t] of PLAYBOOK_COLS) if (!noteCols.includes(c)) db.run(`ALTER TABLE notes ADD COLUMN ${c} ${t}`);
    db.exec(POST_SCHEMA);
    db.exec(BACKFILL);
    // R24: "hub" is the reserved announcement sender; a peer that predates the reservation loses its token.
    const now = Date.now();
    if (db.query("UPDATE peers SET revoked_at=? WHERE name='hub' AND revoked_at IS NULL").run(now).changes) audit(db, now, "hub", "hub_reserved_revoked");
    const { sql } = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as { sql: string };
    if (!/AUTOINCREMENT/i.test(sql)) {
      db.run("ALTER TABLE approvals RENAME TO approvals_old");
      db.run(`CREATE TABLE approvals(${APPROVALS})`);
      db.run(`INSERT INTO approvals(${APPROVAL_COLS}) SELECT ${APPROVAL_COLS} FROM approvals_old`);
      db.run("DROP TABLE approvals_old");
    }
  }).immediate();
}

// actor: who ran an owner command ("owner-cli" or "owner-tg"); null for hub and peer events.
export const audit = (db: Db, now: number, peer: string | null, action: string, detail = "", actor: string | null = null) =>
  db.query("INSERT INTO audit(ts,peer,action,detail,actor) VALUES(?,?,?,?,?)").run(now, peer, action, detail, actor);

export const kvGet = (db: Db, key: string): string | null =>
  (db.query("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | null)?.value ?? null;
export const kvSet = (db: Db, key: string, value: string) =>
  void db.query("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
