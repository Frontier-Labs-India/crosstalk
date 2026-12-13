import { test, expect, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { enroll, newInvite, revoke, link, unlink } from "../src/auth";
import { startHub } from "../src/server";
import { announce, ASK_OPEN_MS, ownerAsk, purge } from "../src/messages";
import { CLOSE_REVOKED } from "../../protocol/frames";

const dir = mkdtempSync(join(tmpdir(), "cross-"));
const dbPath = join(dir, "hub.db");
const db = openDb(dbPath);
let clock = 1_700_000_000_000;
const asked: any[] = [];
const hub = startHub({ db, port: 0, now: () => clock, onAskReply: (peer, thread, body, id) => void asked.push({ peer, thread, body, id }) });
const tokens: Record<string, string> = {};
for (const n of ["alice", "bob", "carol"]) tokens[n] = (enroll(db, newInvite(db, clock), n, clock) as any).token;
link(db, "alice", "bob");

type C = { ws: WebSocket; msgs: any[]; closed: Promise<number>; req(f: any): Promise<any>; msg(): Promise<any>; raw(f: any): void };
const open: WebSocket[] = [];
afterEach(() => { for (const w of open.splice(0)) w.close(); db.run("DELETE FROM messages"); db.run("DELETE FROM threads"); });
let n = 0;
async function connect(name: string): Promise<C> {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/v1/ws`, { headers: { Authorization: `Bearer ${tokens[name]}` } } as any);
  open.push(ws);
  const msgs: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  const results = new Map<string, (r: any) => void>();
  const early = new Map<string, any>();
  ws.onmessage = (e) => {
    const f = JSON.parse(String(e.data));
    if (f.t === "msg") { const w = waiters.shift(); w ? w(f) : msgs.push(f); return; }
    const w = results.get(f.ref);
    w ? w(f) : early.set(f.ref, f);
  };
  const closed = new Promise<number>((r) => { ws.onclose = (e) => r(e.code); });
  await new Promise((r) => { ws.onopen = r; });
  return {
    ws, msgs, closed,
    raw: (f) => ws.send(JSON.stringify({ v: 1, ...f })),
    req: (f) => new Promise((res) => {
      const ref = `r${n++}`;
      results.set(ref, res);
      if (early.has(ref)) res(early.get(ref));
      ws.send(JSON.stringify({ v: 1, ref, ...f }));
    }),
    msg: () => new Promise((res) => { const m = msgs.shift(); m ? res(m) : waiters.push(res); }),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 50));

test("round trip: alice send, bob gets msg with from alice, bob reply, alice gets it", async () => {
  const a = await connect("alice"), b = await connect("bob");
  const r = await a.req({ t: "send", to: "bob", body: "hi" });
  expect(r.ok).toBe(true);
  const m = await b.msg();
  expect(m).toMatchObject({ t: "msg", from: "alice", body: "hi", turn: 1, id: r.data.id, thread: r.data.thread });
  const r2 = await b.req({ t: "reply", thread: m.thread, body: "yo" });
  expect(r2.ok).toBe(true);
  expect(await a.msg()).toMatchObject({ from: "bob", body: "yo", turn: 2, thread: m.thread });
});

test("sender field in payload is ignored", async () => {
  const a = await connect("alice"), b = await connect("bob");
  await a.req({ t: "send", to: "bob", body: "x", from: "mallory" });
  expect((await b.msg()).from).toBe("alice");
});

test("offline queue: send while bob disconnected, delivered on connect", async () => {
  const a = await connect("alice");
  await a.req({ t: "send", to: "bob", body: "later" });
  const b = await connect("bob");
  expect((await b.msg()).body).toBe("later");
});

test("redelivers unacked on reconnect, not acked ones", async () => {
  const a = await connect("alice");
  let b = await connect("bob");
  const r1 = await a.req({ t: "send", to: "bob", body: "one" });
  const r2 = await a.req({ t: "send", to: "bob", body: "two" });
  await b.msg(); await b.msg();
  b.raw({ t: "ack", id: r1.data.id });
  await tick();
  b.ws.close(); await b.closed;
  b = await connect("bob");
  expect((await b.msg()).id).toBe(r2.data.id);
  await tick();
  expect(b.msgs.length).toBe(0);
});

test("ack only by recipient and only once", async () => {
  const a = await connect("alice"), b = await connect("bob");
  const r = await a.req({ t: "send", to: "bob", body: "k" });
  await b.msg();
  a.raw({ t: "ack", id: r.data.id });
  await tick();
  expect((db.query("SELECT acked_at FROM messages WHERE id=?").get(r.data.id) as any).acked_at).toBeNull();
  b.raw({ t: "ack", id: r.data.id }); await tick();
  const t1 = (db.query("SELECT acked_at FROM messages WHERE id=?").get(r.data.id) as any).acked_at;
  expect(t1).toBe(clock);
  clock += 5; b.raw({ t: "ack", id: r.data.id }); await tick();
  expect((db.query("SELECT acked_at FROM messages WHERE id=?").get(r.data.id) as any).acked_at).toBe(t1);
});

test("rejects self and unknown targets", async () => {
  const a = await connect("alice");
  expect(await a.req({ t: "send", to: "alice", body: "x" })).toMatchObject({ ok: false, error: "self_target" });
  expect(await a.req({ t: "send", to: "nobody", body: "x" })).toMatchObject({ ok: false, error: "not_linked" });
});

test("not_linked when no link", async () => {
  const a = await connect("alice");
  expect(await a.req({ t: "send", to: "carol", body: "x" })).toMatchObject({ ok: false, error: "not_linked" });
});

test("size limit counts utf8 bytes", async () => {
  const a = await connect("alice");
  expect(await a.req({ t: "send", to: "bob", body: "€".repeat(21846) })).toMatchObject({ ok: false, error: "too_large" });
  expect((await a.req({ t: "send", to: "bob", body: "a".repeat(65536) })).ok).toBe(true);
});

test("rate limit: 31st send within 60s -> rate_limited; allowed again after now += 60001", async () => {
  clock += 100_000;
  const a = await connect("alice");
  for (let i = 0; i < 30; i++) expect((await a.req({ t: "send", to: "bob", body: "x" })).ok).toBe(true);
  expect(await a.req({ t: "send", to: "bob", body: "x" })).toMatchObject({ ok: false, error: "rate_limited" });
  clock += 60001;
  expect((await a.req({ t: "send", to: "bob", body: "x" })).ok).toBe(true);
});

test("thread pauses at reply 20; admin thread resume re-enables", async () => {
  clock += 100_000;
  const a = await connect("alice"), b = await connect("bob");
  const { data } = await a.req({ t: "send", to: "bob", body: "s" });
  for (let i = 1; i <= 19; i++) {
    const who = i % 2 ? b : a;
    expect((await who.req({ t: "reply", thread: data.thread, body: `r${i}` })).ok).toBe(true);
  }
  expect(await a.req({ t: "reply", thread: data.thread, body: "r20" })).toMatchObject({ ok: false, error: "thread_paused" });
  expect(await b.req({ t: "reply", thread: data.thread, body: "again" })).toMatchObject({ error: "thread_paused" });
  const p = Bun.spawnSync(["bun", join(import.meta.dir, "../src/admin.ts"), "thread", "resume", data.thread], { env: { ...process.env, HUB_DB: dbPath } });
  expect(p.exitCode).toBe(0);
  expect((await a.req({ t: "reply", thread: data.thread, body: "back" })).ok).toBe(true);
});

test("reply check order: oversized reply to paused thread -> too_large", async () => {
  const a = await connect("alice");
  const { data } = await a.req({ t: "send", to: "bob", body: "s" });
  db.run("UPDATE threads SET paused=1 WHERE id=?", [data.thread]);
  expect(await a.req({ t: "reply", thread: data.thread, body: "a".repeat(65537) })).toMatchObject({ error: "too_large" });
  expect(await a.req({ t: "reply", thread: data.thread, body: "ok" })).toMatchObject({ error: "thread_paused" });
});

test("outsider reply -> not_in_thread", async () => {
  const a = await connect("alice"), c = await connect("carol");
  const { data } = await a.req({ t: "send", to: "bob", body: "s" });
  expect(await c.req({ t: "reply", thread: data.thread, body: "x" })).toMatchObject({ ok: false, error: "not_in_thread" });
  expect(await c.req({ t: "reply", thread: "nope", body: "x" })).toMatchObject({ error: "not_in_thread" });
});

test("inbox shows answered after reply; limit clamped; peers lists linked with online", async () => {
  clock += 100_000;
  const a = await connect("alice"), b = await connect("bob");
  const { data } = await a.req({ t: "send", to: "bob", body: "q" });
  await b.msg();
  let inbox = await b.req({ t: "inbox", limit: 1 });
  expect(inbox.data).toHaveLength(1);
  expect(inbox.data[0]).toMatchObject({ id: data.id, state: "delivered" });
  await b.req({ t: "reply", thread: data.thread, body: "a" });
  inbox = await b.req({ t: "inbox" });
  expect(inbox.data.find((m: any) => m.id === data.id).state).toBe("answered");
  expect((await b.req({ t: "inbox", limit: -5 })).data).toHaveLength(1);
  const ps = await a.req({ t: "peers" });
  expect(ps.data).toEqual([{ name: "bob", online: true }]);
});

test("inbox state queued for offline recipient", async () => {
  clock += 100_000;
  const a = await connect("alice");
  const { data } = await a.req({ t: "send", to: "bob", body: "off" });
  const row = (await a.req({ t: "inbox" })).data.find((m: any) => m.id === data.id);
  expect(row.state).toBe("queued");
});

test("revoked peer cannot send", async () => {
  const c = await connect("carol");
  link(db, "carol", "bob");
  revoke(db, "carol", clock);
  const before = (db.query("SELECT count(*) c FROM messages").get() as any).c;
  c.raw({ t: "send", ref: "z", to: "bob", body: "x" });
  expect(await c.closed).toBe(CLOSE_REVOKED);
  expect((db.query("SELECT count(*) c FROM messages").get() as any).c).toBe(before);
});

test("revoked peer gets nothing", async () => {
  tokens.dave = (enroll(db, newInvite(db, clock), "dave", clock) as any).token;
  link(db, "alice", "dave");
  const a = await connect("alice"), d = await connect("dave");
  revoke(db, "dave", clock);
  const r = await a.req({ t: "send", to: "dave", body: "x" });
  expect(r).toMatchObject({ ok: false, error: "not_linked" });
  expect(await d.closed).toBe(CLOSE_REVOKED);
  expect(d.msgs.length).toBe(0);
  expect((db.query("SELECT count(*) c FROM messages").get() as any).c).toBe(0);
});

test("purge removes acked > 30 days only", () => {
  const day = 86_400_000, now = 10 * 30 * day;
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,?,?,?,?)");
  ins.run("old", "a", "b", "t", 1, "x", 0, now - 31 * day);
  ins.run("recent", "a", "b", "t", 1, "x", 0, now - 29 * day);
  ins.run("unacked", "a", "b", "t", 1, "x", 0, null);
  purge(db, now);
  const ids = (db.query("SELECT id FROM messages WHERE id IN ('old','recent','unacked') ORDER BY id").all() as any[]).map((r) => r.id);
  expect(ids).toEqual(["recent", "unacked"]);
});

test("purge removes unacked messages to peers revoked over 7 days ago, if older than 7 days", () => {
  const day = 86_400_000, now = 100 * day;
  for (const [n, rev] of [["rv-old", now - 8 * day], ["rv-new", now - 1 * day], ["live", null]] as const)
    db.query("INSERT OR REPLACE INTO peers(name,token_hash,created_at,revoked_at) VALUES(?,?,0,?)").run(n, `h-${n}`, rev);
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,acked_at) VALUES(?,?,?,?,?,?,?,NULL)");
  ins.run("p-gone", "a", "rv-old", "t", 1, "x", now - 8 * day);
  ins.run("p-young", "a", "rv-old", "t", 1, "x", now - 6 * day);
  ins.run("p-recentrevoke", "a", "rv-new", "t", 1, "x", now - 8 * day);
  ins.run("p-live", "a", "live", "t", 1, "x", now - 60 * day);
  purge(db, now);
  const ids = (db.query("SELECT id FROM messages WHERE id LIKE 'p-%' ORDER BY id").all() as any[]).map((r) => r.id);
  expect(ids).toEqual(["p-live", "p-recentrevoke", "p-young"]);
});

test("reply after unlink -> not_linked, nothing stored, thread unchanged", async () => {
  tokens.erin = (enroll(db, newInvite(db, clock), "erin", clock) as any).token;
  link(db, "erin", "bob");
  const c = await connect("erin"), b = await connect("bob");
  const r = await c.req({ t: "send", to: "bob", body: "hi" });
  const m = await b.msg();
  unlink(db, "erin", "bob");
  expect(await b.req({ t: "reply", thread: m.thread, body: "yo" })).toMatchObject({ ok: false, error: "not_linked" });
  expect(await c.req({ t: "reply", thread: r.data.thread, body: "again" })).toMatchObject({ ok: false, error: "not_linked" });
  expect((db.query("SELECT count(*) c FROM messages").get() as any).c).toBe(1);
  expect(db.query("SELECT turns FROM threads WHERE id=?").get(m.thread)).toEqual({ turns: 1 });
  expect(c.msgs.length).toBe(0);
});

test("/ask: owner message from hub on an ask thread; only that peer may reply, no link needed; reply goes to the owner, acked", async () => {
  clock += 100_000;
  asked.length = 0;
  tokens.fred = (enroll(db, newInvite(db, clock), "fred", clock) as any).token;
  const c = await connect("fred"), a = await connect("alice");
  const r = ownerAsk(db, clock, "fred", "fix the build");
  if (typeof r === "string") throw new Error(r);
  expect(r.thread).toMatch(/^ask-[0-9A-Z]{26}$/);
  hub.tick();
  const m = await c.msg();
  expect(m).toMatchObject({ from: "hub", thread: r.thread, turn: 1, body: "fix the build" });
  expect(db.query("SELECT actor, peer, detail FROM audit WHERE action='ask'").get()).toEqual({ actor: "owner-tg", peer: "fred", detail: r.thread });
  // Another peer cannot reply on it; fred cannot start a thread with hub.
  expect(await a.req({ t: "reply", thread: r.thread, body: "me too" })).toMatchObject({ ok: false, error: "not_in_thread" });
  expect(await c.req({ t: "send", to: "hub", body: "hi owner" })).toMatchObject({ ok: false, error: "not_linked" });
  // A likely secret never reaches the owner.
  expect(await c.req({ t: "reply", thread: r.thread, body: "here: AKIAABCDEFGHIJKLMNOP" })).toMatchObject({ ok: false, error: "secret_detected" });
  expect(asked).toEqual([]);
  const done = await c.req({ t: "reply", thread: r.thread, body: "done" });
  expect(done).toMatchObject({ ok: true, data: { turn: 2 } });
  await tick();
  expect(asked).toEqual([{ peer: "fred", thread: r.thread, body: "done", id: done.data.id }]);
  // Handed to the bot (delivered); acked only when the bot says Telegram took it.
  expect(db.query("SELECT to_peer, delivered_at IS NOT NULL d, acked_at FROM messages WHERE id=?").get(done.data.id)).toEqual({ to_peer: "hub", d: 1, acked_at: null });
  // The owner continues the same thread.
  const r2 = ownerAsk(db, clock, "fred", "thanks, now the tests", r.thread);
  expect(r2).toEqual({ thread: r.thread });
  hub.tick();
  expect(await c.msg()).toMatchObject({ from: "hub", thread: r.thread, turn: 3 });
  // At most 3 peer replies per owner turn.
  for (const b of ["a", "b", "c"]) expect((await c.req({ t: "reply", thread: r.thread, body: b })).ok).toBe(true);
  expect(await c.req({ t: "reply", thread: r.thread, body: "d" })).toMatchObject({ ok: false, error: "rate_limited", detail: "3 replies since the owner's last message; wait for the owner" });
  // The thread closes 7 days after the owner's last message.
  ownerAsk(db, clock, "fred", "one more", r.thread);
  clock += ASK_OPEN_MS + 1;
  expect(await c.req({ t: "reply", thread: r.thread, body: "late" })).toMatchObject({ ok: false, error: "not_in_thread" });
});

test("/ask forward retry: an unacked reply to the owner is handed to the bot again on a later tick (after 60 s), not while in flight", async () => {
  clock += 100_000;
  asked.length = 0;
  const r = ownerAsk(db, clock, "fred", "status?") as { thread: string };
  const c = await connect("fred");
  const done = await c.req({ t: "reply", thread: r.thread, body: "fine" });
  await tick();
  expect(asked.length).toBe(1);
  hub.tick();
  await tick();
  expect(asked.length).toBe(1); // in flight: not resent
  clock += 60_001;
  hub.tick();
  await tick();
  expect(asked.map((a) => a.id)).toEqual([done.data.id, done.data.id]);
  db.run("UPDATE messages SET acked_at=? WHERE id=?", [clock, done.data.id]);
  clock += 60_001;
  hub.tick();
  await tick();
  expect(asked.length).toBe(2);
});


test("/ask refusals: inactive or reserved peer, empty, secret, oversized, wrong thread; replies to announcements stay refused", async () => {
  clock += 100_000;
  expect(ownerAsk(db, clock, "ghost", "x")).toBe("no such active machine: ghost");
  expect(ownerAsk(db, clock, "hub", "x")).toBe("no such active machine: hub");
  expect(ownerAsk(db, clock, "fred", "  ")).toBe("the message is empty");
  expect(ownerAsk(db, clock, "fred", "a\npassword = hunter2hunter2")).toBe("line 2 looks like a secret (credential-assignment); not sent");
  expect(ownerAsk(db, clock, "fred", "a".repeat(65537))).toMatch(/^too long/);
  const r = ownerAsk(db, clock, "fred", "x") as { thread: string };
  expect(ownerAsk(db, clock, "bob", "x", r.thread)).toBe("that conversation has ended; start a new one with /ask");
  expect(ownerAsk(db, clock, "fred", "x", "nope")).toBe("that conversation has ended; start a new one with /ask");
  db.run("UPDATE threads SET turns=20 WHERE id=?", [r.thread]);
  expect(ownerAsk(db, clock, "fred", "x", r.thread)).toBe(`this conversation reached 20 turns; /resume ${r.thread} to continue it`);
  announce(db, "hello all", clock);
  const c = await connect("fred");
  const an = db.query("SELECT thread_id FROM messages WHERE to_peer='fred' AND thread_id LIKE 'announce-%'").get() as { thread_id: string };
  expect(await c.req({ t: "reply", thread: an.thread_id, body: "hi" })).toMatchObject({ ok: false, error: "not_in_thread" });
});
