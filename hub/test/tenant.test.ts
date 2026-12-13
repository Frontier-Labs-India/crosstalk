// A hub started with tenant limits: the write gate, the peer cap, per-author note caps, the recipient queue cap and health.
import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { enroll, newInvite, link, revoke } from "../src/auth";
import { startHub } from "../src/server";
import { stageLog } from "../src/notes";
import { limitsFromEnv, dbUsed, type Limits } from "../src/limits";

const OFF = limitsFromEnv({});
const flag = join(mkdtempSync(join(tmpdir(), "tenant-")), "READONLY");
const limits: Limits = { ...OFF, tenant: true, readonlyFile: flag, maxPeers: 4, maxLiveNotes: 2, maxNoteBytesPerPeer: 4000, maxQueuedPerSender: 2 };
const db = openDb(":memory:");
const said: string[] = [];
const tg = { send: async () => 1, edit: async () => {}, answerCallback: async () => {}, say: async (t: string) => (said.push(t), 1) };
const hub = startHub({ db, port: 0, limits, telegram: tg, ownerId: 1 });
const tokens: Record<string, string> = {};
for (const n of ["alice", "bob", "erin"]) tokens[n] = (enroll(db, newInvite(db, Date.now()), n, Date.now()) as any).token;
link(db, "alice", "bob");
link(db, "erin", "bob");

const open: WebSocket[] = [];
afterEach(() => {
  for (const w of open.splice(0)) w.close();
  rmSync(flag, { force: true });
  limits.maxDbBytes = null;
  db.run("DELETE FROM notes"); db.run("DELETE FROM messages"); stageLog.clear();
});
let n = 0;
async function connect(name: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/v1/ws`, { headers: { Authorization: `Bearer ${tokens[name]}` } } as any);
  open.push(ws);
  const waiting = new Map<string, (r: any) => void>();
  ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); waiting.get(f.ref)?.(f); };
  await new Promise((r) => { ws.onopen = r; });
  return (f: any) => new Promise<any>((res) => { const ref = `r${n++}`; waiting.set(ref, res); ws.send(JSON.stringify({ v: 1, ref, ...f })); });
}
const note = (o: any = {}) => ({ t: "note_publish", kind: "learning", title: "t", body: "b", tags: ["x"], ...o });
const enrollHttp = async (code: string, name: string) => {
  const r = await fetch(`http://127.0.0.1:${hub.port}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, name }) });
  return { status: r.status, body: await r.json() as any };
};

test("health stays exactly {ok:true} in tenant mode, read-only too: nothing about usage leaks unauthenticated", async () => {
  writeFileSync(flag, "");
  const r = await fetch(`http://127.0.0.1:${hub.port}/v1/health`);
  expect(r.status).toBe(200);
  expect(await r.text()).toBe('{"ok":true}');
});

test("read-only (flag file, no restart): writes get a clear frame, reads and ack still work; removing the file thaws it", async () => {
  const a = await connect("alice");
  expect((await a(note())).ok).toBe(true);
  writeFileSync(flag, "");
  for (const f of [note(), { t: "send", to: "bob", body: "hi" }, { t: "note_stage", records: [note()] }]) {
    const r = await a(f);
    expect(r).toMatchObject({ ok: false, error: "forbidden" });
    expect(r.detail).toContain("read-only");
  }
  expect((await a({ t: "note_search", query: "" })).data.notes.length).toBe(1);
  expect((await a({ t: "inbox" })).ok).toBe(true);
  const e = await enrollHttp(newInvite(db, Date.now()), "carol");
  expect(e).toEqual({ status: 503, body: { error: "read_only" } });
  rmSync(flag);
  expect((await a(note())).ok).toBe(true);
});

test("storage cap: writes refused with a clear frame, reading and receiving still work, the owner is told once", async () => {
  const a = await connect("alice");
  const b = await connect("bob");
  const sent = await a({ t: "send", to: "bob", body: "before the cap" });
  expect(sent.ok).toBe(true);
  said.length = 0;
  limits.maxDbBytes = dbUsed(db);
  for (const f of [note(), { t: "send", to: "bob", body: "x" }, { t: "note_stage", records: [note()] }]) {
    const r = await a(f);
    expect(r).toMatchObject({ ok: false, error: "too_large" });
    expect(r.detail).toContain("storage is full");
  }
  expect(said.length).toBe(1);
  expect(said[0]).toContain("storage is full");
  const inbox = await b({ t: "inbox" });
  expect(inbox.data.map((m: any) => m.body)).toEqual(["before the cap"]);
  limits.maxDbBytes = null;
  expect((await a(note())).ok).toBe(true);
});

test("storage cap with real data: a write at the cap trims old read mail and goes through; with only unread mail left it is refused", async () => {
  const a = await connect("alice");
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,1,?,?,?)");
  db.transaction(() => { for (let i = 0; i < 200; i++) ins.run(`old${i}`, "bob", "alice", "t", "z".repeat(4000), i, i); })();
  limits.maxDbBytes = dbUsed(db);
  expect((await a(note())).ok).toBe(true);
  expect((db.query("SELECT count(*) c FROM messages").get() as any).c).toBeLessThan(200);
  expect(dbUsed(db)).toBeLessThan(limits.maxDbBytes);
  db.run("DELETE FROM messages");
  db.transaction(() => { for (let i = 0; i < 100; i++) ins.run(`new${i}`, "bob", "alice", "t", "z".repeat(4000), i, null); })();
  limits.maxDbBytes = dbUsed(db);
  expect(await a(note())).toMatchObject({ ok: false, error: "too_large" });
  expect((db.query("SELECT count(*) c FROM messages").get() as any).c).toBe(100); // unread mail is never trimmed
});

// Read mail older than the /ask window: what a trim may delete.
const fillOld = (n: number) => {
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,1,?,?,?)");
  const t = Date.now() - 8 * 86_400_000;
  db.transaction(() => { for (let i = 0; i < n; i++) ins.run(`fill${i}`, "erin", "bob", "fill", "z".repeat(4000), t + i, t + i); })();
};
test("after a trim the 30 messages a minute limit still holds", async () => {
  const a = await connect("alice");
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,1,'x',?,?)");
  for (let i = 0; i < 30; i++) ins.run(`rate${i}`, "alice", "bob", "rt", Date.now() - 1000, 1); // read long "ago" (first by acked_at), but sent inside the minute
  fillOld(200);
  limits.maxDbBytes = dbUsed(db);
  const r = await a({ t: "send", to: "bob", body: "31st" });
  expect(r).toMatchObject({ ok: false, error: "rate_limited" });
  expect(r.detail).toContain("30 messages");
  expect((db.query("SELECT count(*) c FROM messages WHERE id LIKE 'fill%'").get() as any).c).toBeLessThan(200); // the trim ran
});

test("after a trim a thread at turn 19 still pauses at 20 (turns live on the thread row)", async () => {
  const a = await connect("alice");
  const b = await connect("bob");
  const sent = await a({ t: "send", to: "bob", body: "start" });
  const thread = sent.data.thread;
  db.query("UPDATE messages SET acked_at=?, created_at=? WHERE thread_id=?").run(1, 1, thread); // its rows become trimmable
  db.query("UPDATE threads SET turns=19 WHERE id=?").run(thread);
  fillOld(200);
  limits.maxDbBytes = dbUsed(db);
  expect((await b({ t: "reply", thread, body: "turn 20" })).ok).toBe(true);
  expect(db.query("SELECT 1 FROM messages WHERE body='start'").get()).toBeNull(); // trimmed
  limits.maxDbBytes = null;
  expect(await a({ t: "reply", thread, body: "turn 21" })).toMatchObject({ ok: false, error: "thread_paused" });
});

test("after a trim an open /ask thread still takes the machine's reply", async () => {
  const { ownerAsk } = await import("../src/messages");
  const r = ownerAsk(db, Date.now(), "bob", "please run the tests", undefined, "owner-cli") as { thread: string };
  db.query("UPDATE messages SET acked_at=1 WHERE thread_id=?").run(r.thread); // bob has read it (first in line by acked_at)
  const b = await connect("bob");
  fillOld(200);
  limits.maxDbBytes = dbUsed(db);
  expect((await b({ t: "reply", thread: r.thread, body: "tests pass" })).ok).toBe(true);
});

test("peer cap: a new machine is refused at the cap (the code is not burned); a rotation of an active one still works", async () => {
  const code = newInvite(db, Date.now());
  expect((await enrollHttp(code, "carol")).status).toBe(200); // 4 of 4
  const extra = newInvite(db, Date.now());
  expect(await enrollHttp(extra, "dave")).toEqual({ status: 400, body: { error: "peer_limit" } });
  expect(db.query("SELECT used_at FROM invites WHERE used_at IS NULL").all().length).toBeGreaterThan(0);
  const rot = await enrollHttp(newInvite(db, Date.now(), "carol"), "carol");
  expect(rot.status).toBe(200);
  revoke(db, "carol", Date.now());
  expect((await enrollHttp(extra, "dave")).status).toBe(200); // the unburned code works once there is room
  expect(await enrollHttp(newInvite(db, Date.now(), "carol"), "carol")).toEqual({ status: 400, body: { error: "peer_limit" } }); // reviving a revoked one counts
  revoke(db, "dave", Date.now());
});

test("per-author caps: live notes and stored note bytes (superseded versions count)", async () => {
  const a = await connect("alice");
  const one = await a(note());
  expect((await a(note())).ok).toBe(true);
  const r = await a(note());
  expect(r).toMatchObject({ ok: false, error: "rate_limited" });
  expect(r.detail).toContain("2 live notes");
  db.run("DELETE FROM notes");
  const big = "y".repeat(1500);
  const first = await a(note({ body: big }));
  expect((await a({ t: "note_supersede", id: String(first.data.id), kind: "learning", title: "t", body: big, tags: ["x"] })).ok).toBe(true);
  const over = await a({ t: "note_supersede", id: String(first.data.id + 1), kind: "learning", title: "t", body: big, tags: ["x"] });
  expect(over).toMatchObject({ ok: false, error: "too_large" });
  expect(over.detail).toMatch(/notes use .* of .* on this hub/);
  void one;
});

test("unread cap per sender: one sender filling its share cannot block another; no counts in the error; an ack frees that sender's share", async () => {
  const a = await connect("alice");
  const e = await connect("erin");
  const ids = [];
  for (const body of ["1", "2"]) { const r = await a({ t: "send", to: "bob", body }); expect(r.ok).toBe(true); ids.push(r.data.id); }
  const r = await a({ t: "send", to: "bob", body: "3" });
  expect(r).toMatchObject({ ok: false, error: "rate_limited" });
  expect(r.detail).toContain("unread");
  expect(r.detail).not.toMatch(/\d/); // neither the recipient's count nor anyone else's
  expect((await e({ t: "send", to: "bob", body: "from erin" })).ok).toBe(true); // alice's share is hers alone
  expect((await e({ t: "send", to: "bob", body: "erin 2" })).ok).toBe(true);
  expect((await e({ t: "send", to: "bob", body: "erin 3" })).ok).toBe(false); // erin at her share too
  const b = await connect("bob");
  const bws = open.at(-1)!;
  bws.send(JSON.stringify({ v: 1, t: "ack", id: ids[0] })); // bob reads one of alice's
  await b({ t: "inbox" }); // frames are handled in order: the ack is in
  expect((await a({ t: "send", to: "bob", body: "4" })).ok).toBe(true);
  expect((await a({ t: "send", to: "bob", body: "5" })).ok).toBe(false);
  expect((await e({ t: "send", to: "bob", body: "erin 4" })).ok).toBe(false); // alice's ack freed only alice's share
});

test("unread cap per recipient: a backstop at 4x the per-sender share, reachable only by several senders together", async () => {
  const now = Date.now();
  for (let i = 0; i < 8; i++) db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES(?,?,?,?,1,'x',?)").run(`q${i}`, `other${i}`, "bob", `t${i}`, now - 120_000);
  const e = await connect("erin");
  const r = await e({ t: "send", to: "bob", body: "x" });
  expect(r).toMatchObject({ ok: false, error: "rate_limited" });
  expect(r.detail).not.toMatch(/\d/);
});

test("bounded memory: the tick drops stage-rate entries with no stage in the last hour", () => {
  stageLog.set("ghost", [Date.now() - 3_700_000]);
  stageLog.set("recent", [Date.now()]);
  hub.tick();
  expect(stageLog.has("ghost")).toBe(false);
  expect(stageLog.has("recent")).toBe(true);
});
