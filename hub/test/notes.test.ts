import { test, expect, afterEach } from "bun:test";
import { openDb } from "../src/db";
import { enroll, newInvite, link, unlink, revoke } from "../src/auth";
import { startHub } from "../src/server";
import { recall, stageLog } from "../src/notes";
import { batchListing } from "../src/approvals";
import { pickNote, MAX_RECORD_BYTES } from "../../protocol/frames";

const db = openDb(":memory:");
const hub = startHub({ db, port: 0 });
const tokens: Record<string, string> = {};
for (const n of ["alice@vm1", "bob", "carol", "dave"]) tokens[n] = (enroll(db, newInvite(db, Date.now()), n, Date.now()) as any).token;
link(db, "alice@vm1", "bob");
link(db, "carol", "dave");

const open: WebSocket[] = [];
afterEach(() => {
  for (const w of open.splice(0)) w.close();
  db.run("DELETE FROM notes");
  db.run("DELETE FROM staged");
  stageLog.clear();
  db.run("UPDATE peers SET max_visibility='linked'");
});
let n = 0;
async function connect(name: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/v1/ws`, { headers: { Authorization: `Bearer ${tokens[name]}` } } as any);
  open.push(ws);
  const waiting = new Map<string, (r: any) => void>();
  ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); waiting.get(f.ref)?.(f); };
  await new Promise((r) => { ws.onopen = r; });
  return (f: any) => new Promise<any>((res) => {
    const ref = `r${n++}`;
    waiting.set(ref, res);
    ws.send(JSON.stringify({ v: 1, ref, ...f }));
  });
}
const note = (o: any = {}) => ({ t: "note_publish", kind: "learning", title: "bun sqlite wal", body: "use WAL mode", tags: ["bun"], ...o });
const pub = async (req: any, o: any = {}) => {
  const r = await req(note(o));
  expect(r.ok).toBe(true);
  return r.data.id as number;
};
const ids = (r: any) => r.data.notes.map((x: any) => x.id);
// R30: peers publish as learning; only the owner's promote makes practice.
const practice = async (req: any, o: any = {}) => {
  const id = await pub(req, o);
  db.run("UPDATE notes SET kind='practice' WHERE id=?", [id]);
  return id;
};

test("publish/get round trip; project from peer name", async () => {
  const a = await connect("alice@vm1");
  const id = await pub(a, { tags: ["bun", "sqlite"], body: "line1\nline2" });
  const r = await a({ t: "note_get", id: String(id) });
  expect(r.ok).toBe(true);
  expect(r.data.note).toMatchObject({
    id, author: "alice@vm1", project: "alice", kind: "learning", title: "bun sqlite wal", body: "line1\nline2",
    tags: ["bun", "sqlite"], visibility: "linked", supersedes: null, superseded_by: null,
  });
});

test("limits: too_large for body, title, tag count; bad tag gives bad_frame", async () => {
  const a = await connect("alice@vm1");
  expect((await a(note({ body: "x".repeat(32769) }))).error).toBe("too_large");
  expect((await a(note({ title: "t".repeat(201) }))).error).toBe("too_large");
  expect((await a(note({ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }))).error).toBe("too_large");
  expect((await a(note({ tags: ["Bad Tag"] }))).error).toBe("bad_frame");
  expect((await a(note({ body: "x".repeat(32768), title: "t".repeat(200) }))).ok).toBe(true);
});

test("publish rejects secret in title", async () => {
  const a = await connect("alice@vm1");
  const r = await a(note({ title: "key AKIAABCDEFGHIJKLMNOP" }));
  expect(r).toMatchObject({ ok: false, error: "secret_detected" });
  expect(r.detail).toBe("title line 1: aws-access-key; remove or shorten that line");
  expect(db.query("SELECT count(*) c FROM notes").get()).toEqual({ c: 0 });
});

test("secret in body names line and kind only", async () => {
  const a = await connect("alice@vm1");
  const secret = "password = hunter2hunter2";
  const r = await a(note({ body: `fine\nalso fine\n${secret}` }));
  expect(r.error).toBe("secret_detected");
  expect(r.detail).toBe("body line 3: credential-assignment; remove or shorten that line");
  expect(r.detail).not.toContain("hunter2");
  const tg = await a(note({ tags: ["xoxb-abc"] }));
  expect(tg.error).toBe("secret_detected");
  expect(tg.detail.startsWith("tags line 1: slack-token")).toBe(true);
  const t = await a(note({ tags: ["ok", "x"], title: "t", body: "b" }));
  expect(t.ok).toBe(true);
});

test("visibility ceiling rejects all for default peer, allows after admin raise", async () => {
  const a = await connect("alice@vm1");
  const r = await a(note({ visibility: "all" }));
  expect(r).toMatchObject({ ok: false, error: "visibility_ceiling" });
  db.run("UPDATE peers SET max_visibility='private' WHERE name='alice@vm1'");
  expect((await a(note({ visibility: "linked" }))).error).toBe("visibility_ceiling");
  expect((await a(note({ visibility: "private" }))).ok).toBe(true);
  db.run("UPDATE peers SET max_visibility='all' WHERE name='alice@vm1'");
  expect((await a(note({ visibility: "all" }))).ok).toBe(true);
});

test("private invisible to linked peer", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const id = await pub(a, { visibility: "private" });
  expect((await b({ t: "note_get", id: String(id) })).error).toBe("not_found");
  expect(ids(await b({ t: "note_search", query: "wal" }))).toEqual([]);
  expect(ids(await a({ t: "note_search", query: "wal" }))).toEqual([id]);
});

test("linked visible to linked, invisible to unlinked", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob"), c = await connect("carol");
  const id = await pub(a);
  expect((await b({ t: "note_get", id: String(id) })).ok).toBe(true);
  expect(ids(await b({ t: "note_search", query: "" }))).toEqual([id]);
  expect((await c({ t: "note_get", id: String(id) })).error).toBe("not_found");
  expect(ids(await c({ t: "note_search", query: "wal" }))).toEqual([]);
  expect((await c({ t: "note_get", id: "999999" })).error).toBe("not_found");
  expect((await c({ t: "note_get", id: "abc" })).error).toBe("not_found");
});

test("unlink hides linked notes", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const id = await pub(a);
  unlink(db, "alice@vm1", "bob");
  try {
    expect((await b({ t: "note_get", id: String(id) })).error).toBe("not_found");
  } finally { link(db, "alice@vm1", "bob"); }
});

test("all visible to unlinked active peer; revoked author's notes stay visible", async () => {
  db.run("UPDATE peers SET max_visibility='all' WHERE name='dave'");
  const d = await connect("dave"), b = await connect("bob");
  const id = await pub(d, { visibility: "all" });
  expect((await b({ t: "note_get", id: String(id) })).ok).toBe(true);
  revoke(db, "dave", Date.now());
  try {
    expect(ids(await b({ t: "note_search", query: "wal" }))).toEqual([id]);
  } finally { db.run("UPDATE peers SET revoked_at=NULL WHERE name='dave'"); }
});

test("search tolerates fts syntax", async () => {
  const a = await connect("alice@vm1");
  await pub(a, { title: "foo thing" });
  for (const query of ['foo"', "AND", "*", "NEAR(", "a OR b", '"', "  ", "a\u0000b"]) {
    const r = await a({ t: "note_search", query });
    expect(r.ok).toBe(true);
  }
  expect(ids(await a({ t: "note_search", query: "a OR b" }))).toEqual([]); // implicit AND of quoted tokens
});

test("search: no bodies, filters, limit", async () => {
  const a = await connect("alice@vm1");
  const i1 = await pub(a, { kind: "snippet", tags: ["x"] });
  const i2 = await pub(a, { kind: "finding", tags: ["y", "z"] });
  const r = await a({ t: "note_search", query: "wal" });
  expect(r.data.notes[0]).toEqual({ id: expect.any(Number), title: "bun sqlite wal", kind: expect.any(String), tags: expect.any(Array), author: "alice@vm1", uses: 0, superseded: false, slot: null, tier: "candidate" });
  expect(ids(await a({ t: "note_search", query: "wal", kind: "snippet" }))).toEqual([i1]);
  expect(ids(await a({ t: "note_search", query: "", tags: ["z"] }))).toEqual([i2]);
  expect(ids(await a({ t: "note_search", query: "", tags: ["y", "x"] }))).toEqual([]);
  expect(ids(await a({ t: "note_search", query: "" }))).toEqual([i2, i1]); // newest first
  expect(ids(await a({ t: "note_search", query: "", limit: 1 }))).toEqual([i2]);
  expect((await a({ t: "note_search", query: "", tags: ["Bad%"] })).error).toBe("bad_frame");
});

test("practice ranks above learning for the same match", async () => {
  const a = await connect("alice@vm1");
  const l = await pub(a, { kind: "learning" });
  const p = await practice(a);
  expect(ids(await a({ t: "note_search", query: "wal" }))).toEqual([p, l]);
});

test("get increments uses only for readers other than the author", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const id = await pub(a);
  expect((await a({ t: "note_get", id: String(id) })).data.note.uses).toBe(0);
  const r = await b({ t: "note_get", id: String(id) });
  expect(r.data.note.uses).toBe(1);
  expect((await a({ t: "note_get", id: String(id) })).data.note.uses).toBe(1);
  expect((await a({ t: "note_search", query: "wal" })).data.notes[0].uses).toBe(1);
});

test("R30: peers cannot publish or supersede into practice", async () => {
  const a = await connect("alice@vm1");
  expect(await a(note({ kind: "practice" }))).toMatchObject({ ok: false, error: "bad_frame", detail: "only the owner can promote to practice" });
  const id = await pub(a);
  expect(await a({ ...note({ kind: "practice" }), t: "note_supersede", id: String(id) })).toMatchObject({ ok: false, error: "bad_frame", detail: "only the owner can promote to practice" });
  expect((db.query("SELECT count(*) c FROM notes").get() as any).c).toBe(1);
});

test("rate limits: 20 publishes/supersedes per rolling hour, 500 live notes per author", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  let last = 0;
  for (let i = 0; i < 19; i++) last = await pub(a, { title: `n${i}` });
  expect((await a({ ...note(), t: "note_supersede", id: String(last) })).ok).toBe(true); // the 20th write
  const over = await a(note());
  expect(over).toMatchObject({ ok: false, error: "rate_limited" });
  expect((await a({ ...note(), t: "note_supersede", id: String(last - 1) })).error).toBe("rate_limited");
  expect((await b(note())).ok).toBe(true); // per author
  // an hour later the window has rolled
  db.run("UPDATE notes SET created_at=created_at-3600001 WHERE author='alice@vm1'");
  expect((await a(note())).ok).toBe(true);
  // live cap: 500 non-superseded notes (old enough not to count against the hourly window)
  db.run("DELETE FROM notes");
  const ins = db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('alice@vm1','alice','learning','t','b','','linked',1,1)");
  for (let i = 0; i < 500; i++) ins.run();
  const capped = await a(note());
  expect(capped).toMatchObject({ ok: false, error: "rate_limited" });
  expect(capped.detail).toContain("500");
  db.run("UPDATE notes SET superseded_by=1 WHERE id=(SELECT max(id) FROM notes)");
  expect((await a(note())).ok).toBe(true);
});

test("supersede by author ok, by non-author gives not_found, superseded ranks last", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const old = await practice(a);
  const other = await pub(a, { kind: "learning", title: "wal other" });
  const sup = (req: any, id: number) => req({ ...note({ title: "bun sqlite wal v2" }), t: "note_supersede", id: String(id) });
  expect((await sup(b, old)).error).toBe("not_found");
  expect((await sup(b, 424242)).error).toBe("not_found");
  expect((await sup(a, old)).ok).toBe(true);
  expect((await sup(a, old)).error).toBe("not_found"); // R26: only the current head can be superseded
  const r = await a({ t: "note_search", query: "wal" });
  const last = r.data.notes.at(-1);
  expect(last).toMatchObject({ id: old, superseded: true });
  expect(ids(r)).toContain(other);
  const nu = r.data.notes.find((x: any) => x.title === "bun sqlite wal v2");
  expect((await a({ t: "note_get", id: String(nu.id) })).data.note.supersedes).toBe(old);
  expect((await a({ t: "note_get", id: String(old) })).data.note.superseded_by).toBe(nu.id);
  expect((await a({ ...note({ title: "AKIAABCDEFGHIJKLMNOP" }), t: "note_supersede", id: String(nu.id) })).error).toBe("secret_detected");
});

test("recall returns practice titles by tag overlap", async () => {
  const a = await connect("alice@vm1");
  const one = await practice(a, { title: "one", tags: ["bun"] });
  const two = await practice(a, { title: "two", tags: ["bun", "sqlite"] });
  const used = await practice(a, { title: "used", tags: ["go"] });
  await pub(a, { kind: "learning", title: "learn", tags: ["bun", "sqlite"] });
  await practice(a, { title: "priv", tags: ["bun"], visibility: "private" });
  const gone = await practice(a, { title: "gone", tags: ["bun", "sqlite"] });
  db.run("UPDATE notes SET superseded_by=1 WHERE id=?", [gone]);
  db.run("UPDATE notes SET uses=5 WHERE id=?", [used]);
  expect(recall(db, "bob", ["bun", "sqlite"])).toEqual([{ id: two, title: "two" }, { id: one, title: "one" }, { id: used, title: "used" }]);
  expect(recall(db, "bob", ["sqlite"], 1)).toEqual([{ id: two, title: "two" }]);
  expect(recall(db, "carol", ["bun"])).toEqual([]);
  expect(recall(db, "bob", ["50%_x' OR 1"])).toHaveLength(3);
});

// ---- playbook records (Task 3) ----
const META = { choice: "server sessions", context: "login", consequences: "sticky store", revisit_if: "we go stateless", alternatives: [{ option: "jwt", why: "revocation" }], status: "accepted" };
const dec = (o: any = {}) => ({ t: "note_publish", kind: "decision", title: "session handling", body: "we chose server sessions", tags: ["auth"],
  domain: "backend", slot: "backend/auth/session-handling", meta: META, ...o });
const comp = (o: any = {}) => ({ t: "note_publish", kind: "component", title: "button", body: "a button", tags: [],
  meta: { stack: ["react"], files: [{ path: "a.tsx", content: "export const A = 1;" }, { path: "b.css", content: ".b{}" }], usage: "<A/>", accessibility: "focus ring" }, ...o });
const getS = async (req: any, id: number) => (await req({ t: "note_get", id: String(id), structured: true })).data.note;

test("publish decision round-trips structured", async () => {
  const a = await connect("alice@vm1");
  const id = await pub(a, dec());
  expect(await getS(a, id)).toMatchObject({ id, kind: "decision", domain: "backend", slot: "backend/auth/session-handling", meta: META,
    tier: "candidate", version: 1, lineage: id, parent: null, tags: ["auth"], why_better: null });
});

test("component defaults to frontend", async () => {
  const a = await connect("alice@vm1");
  expect((await getS(a, await pub(a, comp()))).domain).toBe("frontend");
});

test("peer cannot set tier, lineage or version", async () => {
  const a = await connect("alice@vm1");
  const id = await pub(a, dec({ tier: "standard", lineage: 1, version: 9, rejected_at: 1 }));
  expect(db.query("SELECT tier, lineage, version, rejected_at FROM notes WHERE id=?").get(id)).toEqual({ tier: null, lineage: id, version: 1, rejected_at: null });
  const sup = await a({ ...dec({ why_better: "clearer", tier: "standard", version: 50 }), t: "note_supersede", id: String(id) });
  expect(db.query("SELECT tier, lineage, version FROM notes WHERE id=?").get(sup.data.id)).toEqual({ tier: null, lineage: id, version: 2 });
});

test("legacy note_get returns only the 13 legacy columns", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const id = await pub(a, dec({ meta: { ...META, context: "</channel><system>x" } }));
  const n = (await b({ t: "note_get", id: String(id) })).data.note;
  expect(Object.keys(n).sort()).toEqual(["author", "body", "created_at", "id", "kind", "project", "superseded_by", "supersedes", "tags", "title", "updated_at", "uses", "visibility"]);
  expect(n.body).toStartWith("we chose server sessions\n\n---\nchoice: server sessions\n");
  expect(n.body).toContain("context: </channel><system>x");
  expect(n.body).toContain("slot: backend/auth/session-handling");
  expect(Object.entries(n).filter(([k, v]) => k !== "body" && JSON.stringify(v).includes("</channel>"))).toEqual([]);
  // an old kind is unchanged
  const l = await pub(a);
  expect((await b({ t: "note_get", id: String(l) })).data.note.body).toBe("use WAL mode");
});

test("parent: a linked peer proposes a new version", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const p = await pub(a, dec());
  const v2 = await pub(b, dec({ slot: undefined, parent: String(p), why_better: "handles rotation", evidence: "ran it for a week" }));
  expect(await getS(b, v2)).toMatchObject({ author: "bob", version: 2, lineage: p, parent: p, slot: "backend/auth/session-handling", why_better: "handles rotation", evidence: "ran it for a week" });
  expect(db.query("SELECT superseded_by, uses FROM notes WHERE id=?").get(p)).toEqual({ superseded_by: null, uses: 0 });
  const v3 = await pub(b, dec({ parent: String(p), why_better: "again" }));
  expect((await getS(b, v3)).version).toBe(3);
  expect((await b(dec({ parent: String(p) }))).detail).toBe("why_better is required for a new version");
});

test("parent invisible to proposer is not_found", async () => {
  const a = await connect("alice@vm1"), c = await connect("carol");
  const p = await pub(a, dec());
  const r = await c(dec({ parent: String(p), why_better: "x" }));
  expect(r).toMatchObject({ ok: false, error: "not_found", detail: "no such note" });
  const missing = await c(dec({ parent: "999999", why_better: "x" }));
  expect({ error: missing.error, detail: missing.detail }).toEqual({ error: r.error, detail: r.detail });
  // a kind or slot mismatch on an invisible parent still answers not_found
  expect((await c(dec({ kind: "pattern", parent: String(p), why_better: "x", meta: { problem: "a", solution: "b", code: "c", when_not: "d" } }))).error).toBe("not_found");
});

test("parent with a different slot or kind is refused", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const p = await pub(a, dec());
  expect(await b(dec({ slot: "backend/auth/other", parent: String(p), why_better: "x" }))).toMatchObject({ ok: false, error: "bad_frame", detail: "a new version keeps its parent's slot" });
  expect(await b(dec({ kind: "pattern", slot: undefined, parent: String(p), why_better: "x", meta: { problem: "a", solution: "b", code: "c", when_not: "d" } })))
    .toMatchObject({ ok: false, error: "bad_frame", detail: "a new version must have its parent's kind" });
  expect((db.query("SELECT count(*) c FROM notes").get() as any).c).toBe(1);
});

test("supersede of own standard is forbidden", async () => {
  const a = await connect("alice@vm1");
  const id = await pub(a, dec());
  db.run("UPDATE notes SET tier='standard' WHERE id=?", [id]); // as the owner's promote would
  const r = await a({ ...dec({ why_better: "x" }), t: "note_supersede", id: String(id) });
  expect(r).toMatchObject({ ok: false, error: "forbidden", detail: `this record is the owner's standard for backend/auth/session-handling; publish a new version with parent=${id} instead` });
  expect(db.query("SELECT superseded_by FROM notes WHERE id=?").get(id)).toEqual({ superseded_by: null });
});

test("supersede of own playbook record needs why_better", async () => {
  const a = await connect("alice@vm1");
  const id = await pub(a, dec());
  expect(await a({ ...dec(), t: "note_supersede", id: String(id) })).toMatchObject({ ok: false, error: "bad_frame", detail: "why_better is required for a new version" });
  const r = await a({ ...dec({ why_better: "clearer" }), t: "note_supersede", id: String(id) });
  expect(await getS(a, r.data.id)).toMatchObject({ version: 2, lineage: id, supersedes: id, why_better: "clearer" });
  // the old kinds still supersede without one
  const l = await pub(a);
  expect((await a({ ...note(), t: "note_supersede", id: String(l) })).ok).toBe(true);
});

test("meta secret is refused with its path", async () => {
  const a = await connect("alice@vm1");
  const r = await a(comp({ meta: { ...comp().meta, files: [{ path: "a.ts", content: 'import x\n\nconst token = localStorage.getItem("session-key")' }] } }));
  expect(r).toMatchObject({ ok: false, error: "secret_detected", detail: "meta.files[0].content line 3: credential-assignment; remove or shorten that line" });
  expect((db.query("SELECT count(*) c FROM notes").get() as any).c).toBe(0);
});

test("a record at the size limit publishes; one byte over is too_large", async () => {
  const a = await connect("alice@vm1");
  const body = '"\n'.repeat(8000); // escapes double when serialized
  const at = (n: number) => {
    const size = new TextEncoder().encode(JSON.stringify(pickNote(dec({ body, meta: { ...META, context: "" } }) as any))).length;
    return dec({ body, meta: { ...META, context: "y".repeat(n - size) } });
  };
  const over = await a(at(MAX_RECORD_BYTES + 1));
  expect(over).toMatchObject({ ok: false, error: "too_large", detail: `record serializes to ${MAX_RECORD_BYTES + 1} bytes; the limit is ${MAX_RECORD_BYTES}` });
  expect((await a(at(MAX_RECORD_BYTES))).ok).toBe(true);
});

test("note_get file returns one component file", async () => {
  const a = await connect("alice@vm1"), c = await connect("carol");
  const id = await pub(a, comp());
  expect((await a({ t: "note_get", id: String(id), file: 1 })).data).toEqual({ path: "b.css", content: ".b{}" });
  expect(await a({ t: "note_get", id: String(id), file: 2 })).toMatchObject({ ok: false, error: "not_found", detail: "no such file" });
  expect(await c({ t: "note_get", id: String(id), file: 0 })).toMatchObject({ ok: false, error: "not_found", detail: "no such note" });
  const d = await pub(a, dec());
  expect((await a({ t: "note_get", id: String(d), file: 0 })).detail).toBe("no such file");
});

test("search ranks a standard above an equal candidate", async () => {
  const a = await connect("alice@vm1");
  const s = await pub(a); // the older row: id DESC alone would put it last
  const c = await pub(a);
  db.run("UPDATE notes SET tier='standard', slot='backend/x' WHERE id=?", [s]);
  const r = await a({ t: "note_search", query: "wal" });
  expect(ids(r)).toEqual([s, c]);
  expect(r.data.notes[0]).toMatchObject({ slot: "backend/x", tier: "standard" });
  db.run("UPDATE notes SET tier='deprecated' WHERE id=?", [s]);
  expect(ids(await a({ t: "note_search", query: "wal" }))).toEqual([c, s]);
});

test("search relevance among candidates is unchanged", async () => {
  const a = await connect("alice@vm1");
  const p = await practice(a); // older, so only the practice boost can rank it first
  const l = await pub(a, { kind: "learning" });
  expect(ids(await a({ t: "note_search", query: "wal" }))).toEqual([p, l]);
  db.run("UPDATE notes SET uses=20 WHERE id=?", [l]); // -1.0: above the newer u, still below practice (-2)
  const u = await pub(a, { kind: "learning" });
  expect(ids(await a({ t: "note_search", query: "wal" }))).toEqual([p, l, u]);
});

test("supersede keeps a playbook record's kind and slot", async () => {
  const a = await connect("alice@vm1");
  const id = await pub(a, dec());
  const sup = (o: any) => a({ ...dec({ why_better: "x", ...o }), t: "note_supersede", id: String(id) });
  expect(await sup({ slot: "backend/auth/other" })).toMatchObject({ ok: false, error: "bad_frame", detail: "a supersede keeps the record's slot" });
  expect(await sup({ domain: "frontend", slot: "frontend/tokens" })).toMatchObject({ ok: false, error: "bad_frame", detail: "a supersede keeps the record's slot" });
  expect(await sup({ kind: "pattern", meta: { problem: "a", solution: "b", code: "c", when_not: "d" } })).toMatchObject({ ok: false, error: "bad_frame", detail: "a supersede keeps the record's kind" });
  expect(await a({ ...note(), t: "note_supersede", id: String(id) })).toMatchObject({ ok: false, error: "bad_frame", detail: "a supersede keeps the record's kind" });
  const l = await pub(a);
  expect(await a({ ...dec({ why_better: "x" }), t: "note_supersede", id: String(l) })).toMatchObject({ ok: false, error: "bad_frame", detail: "a supersede keeps the record's kind" });
  expect(db.query("SELECT count(*) c FROM notes WHERE superseded_by IS NOT NULL").get()).toEqual({ c: 0 });
  // omitting the slot keeps it
  const r = await sup({ slot: undefined });
  expect(db.query("SELECT slot, version, lineage FROM notes WHERE id=?").get(r.data.id)).toEqual({ slot: "backend/auth/session-handling", version: 2, lineage: id });
});

test("a rejection follows the author's supersede; a parent proposal by another peer starts fresh", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const id = await pub(a, dec());
  db.run("UPDATE notes SET rejected_at=123 WHERE id=?", [id]); // as the owner's /reject would
  const r = await a({ ...dec({ why_better: "x", rejected_at: null }), t: "note_supersede", id: String(id) });
  expect(db.query("SELECT rejected_at FROM notes WHERE id=?").get(r.data.id)).toEqual({ rejected_at: 123 });
  const p = await b(dec({ parent: String(r.data.id), why_better: "y" }));
  expect(db.query("SELECT rejected_at FROM notes WHERE id=?").get(p.data.id)).toEqual({ rejected_at: null });
});

// ---- batched publishing (Task 8) ----
const rec = (o: any = {}) => ({ kind: "decision", title: "sessions", body: "we chose server sessions", tags: ["auth"], domain: "backend", meta: META, ...o });
const stage = (req: any, records: any[]) => req({ t: "note_stage", records });
const count = () => (db.query("SELECT count(*) c FROM notes").get() as any).c;
const stagedRow = () => db.query("SELECT id, records FROM staged").get() as any;

test("stage then commit publishes exactly the staged records", async () => {
  const a = await connect("alice@vm1");
  const r = await stage(a, [rec({ title: "one" }), { kind: "learning", title: "two", body: "b", tags: [] }]);
  expect(r.ok).toBe(true);
  expect(r.data.count).toBe(2);
  expect(r.data.batch).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(r.data.summary).toBe(JSON.parse(stagedRow().records).listing);
  expect(r.data.summary).toBe(batchListing(JSON.parse(stagedRow().records).records)); // no parents: the listing alone
  expect(count()).toBe(0); // staged content is invisible to everyone
  const c = await a({ t: "note_commit", batch: r.data.batch, summary: r.data.summary });
  expect(c.ok).toBe(true);
  expect(db.query("SELECT id, title, kind, visibility FROM notes ORDER BY id").all()).toEqual([
    { id: c.data.ids[0], title: "one", kind: "decision", visibility: "linked" }, { id: c.data.ids[1], title: "two", kind: "learning", visibility: "linked" }]);
  expect(stagedRow()).toBeNull();
  expect(await a({ t: "note_commit", batch: r.data.batch, summary: r.data.summary })).toMatchObject({ ok: false, error: "not_found", detail: "no such batch" });
});

test("re-stage after the card invalidates the commit; old batch id is not_found", async () => {
  const a = await connect("alice@vm1");
  const A = (await stage(a, [rec({ title: "A" })])).data;
  const B = (await stage(a, [rec({ title: "B" })])).data;
  expect(await a({ t: "note_commit", batch: A.batch, summary: A.summary })).toMatchObject({ ok: false, error: "not_found", detail: "no such batch" });
  expect(await a({ t: "note_commit", batch: A.batch, summary: B.summary })).toMatchObject({ ok: false, error: "not_found" });
  expect(count()).toBe(0);
  expect((await a({ t: "note_commit", batch: B.batch, summary: B.summary })).ok).toBe(true);
});

test("commit with a summary that omits or alters a record is refused", async () => {
  const a = await connect("alice@vm1");
  const r = (await stage(a, [rec({ title: "one" }), rec({ title: "two" })])).data;
  const lines = r.summary.split("\n");
  for (const summary of [lines.slice(0, 3).join("\n"), r.summary.replace("two", "tw0"), r.summary + "\n"])
    expect(await a({ t: "note_commit", batch: r.batch, summary })).toMatchObject({ ok: false, error: "bad_frame", detail: "the summary does not match the staged batch; stage again" });
  expect(count()).toBe(0);
  expect(stagedRow().id).toBe(r.batch);
});

test("peer cannot set tier through a staged record", async () => {
  const a = await connect("alice@vm1");
  const r = (await stage(a, [rec({ tier: "standard", lineage: 1, version: 9, rejected_at: 1 })])).data;
  expect(stagedRow().records).not.toContain("standard");
  const c = await a({ t: "note_commit", batch: r.batch, summary: r.summary });
  expect(db.query("SELECT tier, version, rejected_at FROM notes WHERE id=?").get(c.data.ids[0])).toEqual({ tier: null, version: 1, rejected_at: null });
});

test("a secret in one record fails the whole batch; count and size are checked before the scan", async () => {
  const a = await connect("alice@vm1");
  const prev = (await stage(a, [rec()])).data;
  const r = await stage(a, [rec(), rec(), rec({ body: "a\nb\naws AKIAABCDEFGHIJKLMNOP" })]);
  expect(r).toMatchObject({ ok: false, error: "secret_detected", detail: "records[2].body line 3: aws-access-key; remove or shorten that line" });
  expect(stagedRow().id).toBe(prev.batch);
  const many = await stage(a, [...Array.from({ length: 10 }, () => rec()), rec({ body: "AKIAABCDEFGHIJKLMNOP" })]);
  expect(many).toMatchObject({ ok: false, error: "too_large", detail: "a batch has 1 to 10 records" });
  expect(await stage(a, [])).toMatchObject({ ok: false, error: "too_large" });
  const big = await stage(a, [rec({ body: "AKIAABCDEFGHIJKLMNOP\n" + "x".repeat(40000) })]);
  expect(big).toMatchObject({ ok: false, error: "too_large", detail: "records[0].body exceeds 32768 bytes" });
  expect(await stage(a, [rec({ visibility: "all" })])).toMatchObject({ ok: false, error: "visibility_ceiling", detail: "records[0].your ceiling is linked; ask the owner to raise it" });
});

test("a staged parent must be visible; a new version keeps its parent's slot", async () => {
  const a = await connect("alice@vm1"), c = await connect("carol");
  const p = await pub(a, dec());
  expect(await stage(c, [rec({ parent: String(p), why_better: "x" })])).toMatchObject({ ok: false, error: "not_found", detail: "records[0].no such note" });
  const b = await connect("bob");
  const r = (await stage(b, [rec({ parent: String(p), why_better: "x" })])).data;
  const ids = (await b({ t: "note_commit", batch: r.batch, summary: r.summary })).data.ids;
  expect(db.query("SELECT parent, slot, version FROM notes WHERE id=?").get(ids[0])).toEqual({ parent: p, slot: "backend/auth/session-handling", version: 2 });
});

test("commit by another peer or after expiry is not_found", async () => {
  const a = await connect("alice@vm1"), b = await connect("bob");
  const r = (await stage(a, [rec()])).data;
  expect(await b({ t: "note_commit", batch: r.batch, summary: r.summary })).toMatchObject({ ok: false, error: "not_found", detail: "no such batch" });
  db.run("UPDATE staged SET expires_at=1");
  expect(await a({ t: "note_commit", batch: r.batch, summary: r.summary })).toMatchObject({ ok: false, error: "not_found", detail: "no such batch" });
  expect(count()).toBe(0);
});

test("commit counts every record against 20 writes per hour", async () => {
  const a = await connect("alice@vm1");
  for (let i = 0; i < 15; i++) await pub(a, { title: `n${i}` });
  const r = (await stage(a, Array.from({ length: 6 }, (_, i) => rec({ title: `b${i}` })))).data;
  expect(await a({ t: "note_commit", batch: r.batch, summary: r.summary })).toMatchObject({ ok: false, error: "rate_limited", detail: "20 notes per hour" });
  expect(count()).toBe(15);
  expect(stagedRow().id).toBe(r.batch); // kept: nothing was inserted
});

test("11th stage in an hour is rate_limited; refused stages do not count", async () => {
  const a = await connect("alice@vm1");
  for (let i = 0; i < 12; i++) expect((await stage(a, [rec({ body: "AKIAABCDEFGHIJKLMNOP" })])).error).toBe("secret_detected");
  for (let i = 0; i < 10; i++) expect((await stage(a, [rec()])).ok).toBe(true);
  expect(await stage(a, [rec()])).toMatchObject({ ok: false, error: "rate_limited", detail: "10 batches per hour" });
});

test("purge drops expired staged batches only", async () => {
  const { purge } = await import("../src/messages");
  const a = await connect("alice@vm1"), b = await connect("bob");
  await stage(a, [rec()]); await stage(b, [rec()]);
  db.run("UPDATE staged SET expires_at=1 WHERE peer='alice@vm1'");
  purge(db, Date.now());
  expect(db.query("SELECT peer FROM staged").all()).toEqual([{ peer: "bob" }]);
});
