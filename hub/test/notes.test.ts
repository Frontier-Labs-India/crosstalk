import { test, expect, afterEach } from "bun:test";
import { openDb } from "../src/db";
import { enroll, newInvite, link, unlink, revoke } from "../src/auth";
import { startHub } from "../src/server";
import { recall } from "../src/notes";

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
  expect(r.data.notes[0]).toEqual({ id: expect.any(Number), title: "bun sqlite wal", kind: expect.any(String), tags: expect.any(Array), author: "alice@vm1", uses: 0, superseded: false });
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
