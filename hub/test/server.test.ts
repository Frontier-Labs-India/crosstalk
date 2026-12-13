import { test, expect, afterEach, spyOn } from "bun:test";
import { openDb } from "../src/db";
import { enroll, newInvite, revoke } from "../src/auth";
import { startHub, handlers, MAX_CONNS_PER_IP, clientIp } from "../src/server";
import { CLOSE_SUPERSEDED, CLOSE_TOO_MANY } from "../../protocol/frames";

const db = openDb(":memory:");
const hub = startHub({ db, port: 0 });
const base = `127.0.0.1:${hub.port}`;
const open: WebSocket[] = [];
afterEach(() => { for (const w of open.splice(0)) w.close(); });

const mkPeer = (name: string) => (enroll(db, newInvite(db, Date.now()), name, Date.now()) as { token: string }).token;
const ws = (url: string, headers?: Record<string, string>) => {
  const w = new WebSocket(url, { headers } as any);
  open.push(w);
  return w;
};
const outcome = (w: WebSocket) => new Promise<string>((res) => {
  w.onopen = () => res("open");
  w.onerror = () => res("error");
  w.onclose = () => res("closed");
});
// The next frame after the hub's hello (sent on every connect).
const next = (w: WebSocket) => new Promise<any>((res) => {
  const on = (e: MessageEvent) => { const f = JSON.parse(String(e.data)); if (f.t === "hello") return; w.removeEventListener("message", on); res(f); };
  w.addEventListener("message", on);
});
const status = async (headers: Record<string, string>, path = "/v1/ws") =>
  (await fetch(`http://${base}${path}`, { headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13", ...headers } })).status;

test("upgrade without bearer -> 401", async () => { expect(await status({})).toBe(401); });
test("token in query only -> 401", async () => {
  const t = mkPeer("q1");
  expect(await status({}, `/v1/ws?token=${t}`)).toBe(401);
});
test("Origin header -> 403", async () => {
  const t = mkPeer("o1");
  expect(await status({ Authorization: `Bearer ${t}`, Origin: "http://evil" })).toBe(403);
});
test("revoked token -> 401", async () => {
  const t = mkPeer("r1");
  revoke(db, "r1", Date.now());
  expect(await status({ Authorization: `Bearer ${t}` })).toBe(401);
});
test("second connection supersedes first with 4002", async () => {
  const t = mkPeer("s1");
  const a = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(a);
  const closed = new Promise<number>((r) => { a.onclose = (e) => r(e.code); });
  const b = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  expect(await outcome(b)).toBe("open");
  expect(await closed).toBe(CLOSE_SUPERSEDED);
  expect(hub.conns.get("s1")).toBeDefined();
});
test("bad JSON -> bad_frame, stays open", async () => {
  const t = mkPeer("b1");
  const origPeers = handlers.peers;
  handlers.peers = undefined;
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(w);
  const p = next(w);
  w.send("{nope");
  const r = await p;
  expect(r).toMatchObject({ t: "result", ok: false, error: "bad_frame" });
  const p2 = next(w);
  w.send(JSON.stringify({ v: 1, t: "peers", ref: "x1" }));
  try {
    expect(await p2).toMatchObject({ ref: "x1", ok: false, error: "bad_frame", detail: "unsupported" });
  } finally { handlers.peers = origPeers; }
});
test("perm_verdict from peer -> forbidden + audit", async () => {
  const t = mkPeer("p1");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(w);
  const p = next(w);
  w.send(JSON.stringify({ v: 1, t: "perm_verdict", request_id: "r", behavior: "allow" }));
  expect(await p).toMatchObject({ t: "result", ok: false, error: "forbidden" });
  const row = db.query("SELECT peer, action FROM audit WHERE action='perm_verdict_rejected'").get() as any;
  expect(row.peer).toBe("p1");
});
test("enroll round trip then upgrade", async () => {
  const code = newInvite(db, Date.now());
  const r = await fetch(`http://${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, name: "e1" }) });
  expect(r.status).toBe(200);
  const { token } = (await r.json()) as { token: string };
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${token}` });
  expect(await outcome(w)).toBe("open");
  const bad = await fetch(`http://${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, name: "e2" }) });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as any).error).toBe("bad_code");
  const junk = await fetch(`http://${base}/v1/enroll`, { method: "POST", body: "zzz" });
  expect(junk.status).toBe(400);
});

test("oversized enroll body without Content-Length -> 400", async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("x".repeat(8000))); c.close(); } });
  const r = await fetch(`http://${base}/v1/enroll`, { method: "POST", body, duplex: "half" } as any);
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toBe("too_large");
});
test("bad bearer shapes and empty Origin", async () => {
  const t = mkPeer("h1");
  expect(await status({ Authorization: `bearer ${t}` })).toBe(401);
  expect(await status({ Authorization: "Bearer" })).toBe(401);
  expect(await status({ Authorization: `Bearer ${t}`, Origin: "" })).toBe(403);
});
test("handler throw -> internal result; refless unhandled -> ref ''", async () => {
  const t = mkPeer("h2");
  const orig = handlers.peers;
  const origAck = handlers.ack;
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    handlers.peers = () => { throw new Error("boom"); };
    const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
    await outcome(w);
    let p = next(w);
    w.send(JSON.stringify({ v: 1, t: "peers", ref: "z" }));
    expect(await p).toMatchObject({ ref: "z", ok: false, error: "internal" });
    expect(spy).toHaveBeenCalled();
    handlers.peers = undefined;
    handlers.ack = undefined;
    p = next(w);
    w.send(JSON.stringify({ v: 1, t: "ack", id: "m" }));
    expect(await p).toMatchObject({ ref: "", error: "bad_frame", detail: "unsupported" });
  } finally {
    handlers.peers = orig;
    handlers.ack = origAck;
    spy.mockRestore();
  }
});

test("enroll with a rotation code closes the socket still open on the old token", async () => {
  const t = mkPeer("rot1");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  expect(await outcome(w)).toBe("open");
  const closed = new Promise<number>((r) => { w.onclose = (e) => r(e.code); });
  const r = await fetch(`http://${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code: newInvite(db, Date.now(), "rot1"), name: "rot1" }) });
  expect(r.status).toBe(200);
  expect(await closed).toBe(CLOSE_SUPERSEDED);
});

import { link } from "../src/auth";
import { announce } from "../src/messages";
const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://${base}${path}`, { headers });
const publish = (author: string, title: string, tags: string) =>
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(author, author, "practice", title, "b", tags, "all", 1, 1);

test("recall: 200 with token, 401 without or revoked, 403 with Origin", async () => {
  const t = mkPeer("rc1");
  publish("rc1", "use bun", "bun");
  const ok = await get("/v1/notes/recall?tags=bun,BAD!,", { Authorization: `Bearer ${t}` });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as any).notes).toEqual([{ id: expect.any(Number), title: "use bun" }]);
  expect((await get("/v1/notes/recall")).status).toBe(401);
  expect((await get("/v1/notes/recall", { Authorization: `Bearer ${t}`, Origin: "http://x" })).status).toBe(403);
  const t2 = mkPeer("rc2");
  revoke(db, "rc2", Date.now());
  expect((await get("/v1/notes/recall", { Authorization: `Bearer ${t2}` })).status).toBe(401);
});
test("hello frame announces the playbook cap on connect", async () => {
  const t = mkPeer("hello1");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  const first = new Promise<any>((res) => { w.addEventListener("message", (e) => res(JSON.parse(String(e.data))), { once: true }); w.addEventListener("error", () => res("error")); });
  expect(await first).toEqual({ v: 1, t: "hello", caps: ["playbook"] });
});
test("recall returns standards and caps alongside practice notes", async () => {
  const t = mkPeer("rc4");
  publish("rc4", "use bun practice", "bun");
  const id = Number(db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at,domain,slot,tier)
    VALUES('rc4','rc4','decision','bun everywhere','b','bun','all',1,1,'tooling','tooling/runtime','standard')`).run().lastInsertRowid);
  const r = (await (await get("/v1/notes/recall?tags=bun", { Authorization: `Bearer ${t}` })).json()) as any;
  expect(r.caps).toEqual(["playbook"]);
  expect(r.notes.map((n: any) => n.title)).toContain("use bun practice");
  expect(r.standards).toContainEqual({ id, slot: "tooling/runtime", title: "bun everywhere" });
});
test("recall does not supersede live socket", async () => {
  const t = mkPeer("rc3");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(w);
  let closed = false;
  w.onclose = () => { closed = true; };
  expect((await get("/v1/notes/recall", { Authorization: `Bearer ${t}` })).status).toBe(200);
  await new Promise((r) => setTimeout(r, 50));
  expect(closed).toBe(false);
  expect(hub.conns.get("rc3")).toBeDefined();
});
test("announce reaches connected peer on tick, not before", async () => {
  const t = mkPeer("an1");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(w);
  const p = next(w);
  expect(announce(db, "hello all", Date.now())).toBeGreaterThan(0);
  hub.tick();
  expect(await p).toMatchObject({ t: "msg", from: "hub", body: "hello all", turn: 1 });
});
test("announce queued for offline peer delivered on connect; reply -> not_in_thread; no oversize", async () => {
  const t = mkPeer("an2");
  announce(db, "later", Date.now());
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  const p = next(w);
  await outcome(w);
  const m = await p;
  expect(m).toMatchObject({ from: "hub", body: "later" });
  expect(m.thread).toStartWith("announce-");
  const p2 = next(w);
  w.send(JSON.stringify({ v: 1, t: "reply", ref: "q", thread: m.thread, body: "hi" }));
  expect(await p2).toMatchObject({ ok: false, error: "not_in_thread" });
  expect(() => announce(db, "x".repeat(4097), Date.now())).toThrow();
});
test("cannot enroll or link or send to hub", async () => {
  expect(enroll(db, newInvite(db, Date.now()), "hub", Date.now())).toEqual({ error: "bad_name" });
  const t = mkPeer("hl1");
  link(db, "hl1", "hub");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(w);
  const p = next(w);
  w.send(JSON.stringify({ v: 1, t: "send", ref: "s", to: "hub", body: "x" }));
  expect(await p).toMatchObject({ ok: false, error: "not_linked" });
});
test("announce: no frame before tick, one on tick, not re-pushed by a later tick; ack by recipient works", async () => {
  const t = mkPeer("an3");
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${t}` });
  await outcome(w);
  const got: any[] = [];
  w.addEventListener("message", (e) => { const f = JSON.parse(String(e.data)); if (f.t !== "hello") got.push(f); });
  announce(db, "ping", Date.now());
  await Bun.sleep(50);
  expect(got).toEqual([]);
  hub.tick();
  await Bun.sleep(50);
  expect(got.filter((m) => m.t === "msg" && m.to !== "x")).toHaveLength(1);
  hub.tick();
  await Bun.sleep(50);
  expect(got).toHaveLength(1);
  w.send(JSON.stringify({ v: 1, t: "ack", id: got[0].id }));
  await Bun.sleep(50);
  expect((db.query("SELECT acked_at FROM messages WHERE id=?").get(got[0].id) as any).acked_at).toBeGreaterThan(0);
});
test("announce excludes a peer named hub and rejects blank text", () => {
  db.run("INSERT INTO peers(name,token_hash,created_at) VALUES('hub','hubhash',1)");
  announce(db, "x", Date.now());
  expect(db.query("SELECT count(*) c FROM messages WHERE to_peer='hub'").get()).toEqual({ c: 0 });
  expect(() => announce(db, "", Date.now())).toThrow("announcement is empty");
  expect(() => announce(db, " \n\t", Date.now())).toThrow("announcement is empty");
});

test("onEnroll hook: called after a successful enroll (rotated flag), not on failure; a throwing hook does not break enroll", async () => {
  const d = openDb(":memory:");
  const seen: [string, boolean][] = [];
  const h = startHub({ db: d, port: 0, onEnroll: (p, r) => { seen.push([p, r]); throw new Error("tg down"); } });
  const post = (code: string, name: string) => fetch(`http://127.0.0.1:${h.port}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, name }) });
  const err = spyOn(console, "error").mockImplementation(() => {});
  const r = await post(newInvite(d, Date.now()), "hk");
  expect(Object.keys(await r.json())).toEqual(["token"]);
  expect((await post("BADCODE", "hk2")).status).toBe(400);
  expect((await post(newInvite(d, Date.now(), "hk"), "hk")).status).toBe(200);
  await Bun.sleep(10);
  err.mockRestore();
  h.stop();
  expect(seen).toEqual([["hk", false], ["hk", true]]);
});

test("GET /v1/health: unauthenticated, exactly {\"ok\":true}; other methods 404", async () => {
  const r = await fetch(`http://${base}/v1/health`);
  expect(r.status).toBe(200);
  expect(await r.text()).toBe('{"ok":true}');
  expect((await fetch(`http://${base}/v1/health`, { method: "POST" })).status).toBe(404);
});

test("per-IP cap: extras from one address (X-Real-IP behind loopback) close with 4008; others, reconnects and freed slots are fine", async () => {
  expect(MAX_CONNS_PER_IP).toBe(20);
  const d = openDb(":memory:");
  const h = startHub({ db: d, port: 0, maxConnsPerIp: 2 });
  const tok = (n: string) => (enroll(d, newInvite(d, Date.now()), n, Date.now()) as { token: string }).token;
  const url = `ws://127.0.0.1:${h.port}/v1/ws`;
  const code = (w: WebSocket) => new Promise<number>((r) => w.addEventListener("close", (e) => r(e.code), { once: true }));
  const ta = tok("ca");
  const a = ws(url, { Authorization: `Bearer ${ta}`, "X-Real-IP": "10.0.0.1" });
  const b = ws(url, { Authorization: `Bearer ${tok("cb")}`, "X-Real-IP": "10.0.0.1" });
  expect([await outcome(a), await outcome(b)]).toEqual(["open", "open"]);
  const tc = tok("cc");
  const c = ws(url, { Authorization: `Bearer ${tc}`, "X-Real-IP": "10.0.0.1" });
  expect(await code(c)).toBe(CLOSE_TOO_MANY);
  expect(h.conns.get("cc")).toBeUndefined();
  expect(h.conns.get("ca")).toBeDefined(); // the refused socket kicked nobody
  const other = ws(url, { Authorization: `Bearer ${tok("cd")}`, "X-Real-IP": "10.0.0.2" });
  expect(await outcome(other)).toBe("open");
  // a reconnect of a live peer from the same address supersedes, not refused
  const aClosed = code(a);
  const a2 = ws(url, { Authorization: `Bearer ${ta}`, "X-Real-IP": "10.0.0.1" });
  expect(await outcome(a2)).toBe("open");
  expect(await aClosed).toBe(CLOSE_SUPERSEDED);
  // a freed slot is reusable
  const bClosed = code(b);
  b.close();
  await bClosed;
  await Bun.sleep(20);
  const c2 = ws(url, { Authorization: `Bearer ${tc}`, "X-Real-IP": "10.0.0.1" });
  expect(await outcome(c2)).toBe("open");
  for (const w of open.splice(0)) w.close();
  h.stop();
});

test("clientIp: X-Real-IP only from a loopback peer; otherwise the socket address", () => {
  expect(clientIp("127.0.0.1", "10.0.0.1")).toBe("10.0.0.1");
  expect(clientIp("::1", "10.0.0.1")).toBe("10.0.0.1");
  expect(clientIp("::ffff:127.0.0.1", "10.0.0.1")).toBe("10.0.0.1");
  expect(clientIp("127.0.0.1", null)).toBe("127.0.0.1");
  expect(clientIp("203.0.113.7", "10.0.0.1")).toBe("203.0.113.7");
  expect(clientIp("::ffff:203.0.113.7", "127.0.0.1")).toBe("::ffff:203.0.113.7");
  expect(clientIp("1270.0.0.1", "10.0.0.1")).toBe("1270.0.0.1");
  // HUB_TRUST_PROXY (compose: the hub is reachable only from Caddy on a private network): X-Real-IP from any socket
  expect(clientIp("172.18.0.2", "203.0.113.7", true)).toBe("203.0.113.7");
  expect(clientIp("172.18.0.2", null, true)).toBe("172.18.0.2");
});

// ---- frame caps and byte rate (Task 3) ----
const collect = (w: WebSocket) => { const got: any[] = []; w.addEventListener("message", (e) => { const f = JSON.parse(String(e.data)); if (f.t !== "hello") got.push(f); }); return got; };
const until = async (f: () => boolean, ms = 5000) => { for (let i = 0; i < ms / 10 && !f(); i++) await Bun.sleep(10); };
const stage = (ref: string, n: number) => JSON.stringify({ v: 1, t: "note_stage", ref, records: [{ kind: "learning", title: "t", body: "x".repeat(n), tags: [] }] });

test("non-stage frame over 131072 bytes is too_large", async () => {
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${mkPeer("fc1")}` });
  await outcome(w);
  const got = collect(w);
  w.send(JSON.stringify({ v: 1, t: "send", ref: "big", to: "nobody", body: "x".repeat(131072) }));
  w.send(JSON.stringify({ v: 1, t: "peers", ref: "small" }));
  await until(() => got.length >= 2);
  expect(got[0]).toMatchObject({ ref: "", ok: false, error: "too_large", detail: "frame exceeds 131072 bytes" }); // refused unparsed, so no ref
  expect(got[1]).toMatchObject({ ref: "small", ok: true });
});

test("note_stage frame of 900 KB passes the size gate", async () => {
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${mkPeer("fc2")}` });
  await outcome(w);
  const got = collect(w);
  w.send(stage("s1", 900_000));
  await until(() => got.length >= 1);
  expect(got[0].ref).toBe("s1");
  expect(got[0].detail).not.toBe("frame exceeds 131072 bytes"); // the handler answered: the frame passed the gate
  expect(got[0].detail).toBe("records[0].body exceeds 32768 bytes");
});

test("byte rate over 4 MiB per minute is rate_limited without parsing", async () => {
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${mkPeer("fc3")}` });
  await outcome(w);
  const got = collect(w);
  for (let i = 0; i < 5; i++) w.send(stage(`s${i}`, 900_000));
  await until(() => got.length >= 5);
  w.send(JSON.stringify({ v: 1, t: "peers", ref: "p" }));
  await until(() => got.length >= 6);
  expect(got.slice(0, 4).map((f) => f.error)).not.toContain("rate_limited");
  expect(got[4]).toMatchObject({ ref: "", ok: false, error: "rate_limited", detail: "too much data; slow down" });
  expect(got[5]).toMatchObject({ ref: "", ok: false, error: "rate_limited" });
});

test("byte budget is per peer: a reconnect stays limited; it frees once the window passes", async () => {
  let clock = 1_000_000;
  const h = startHub({ db, port: 0, now: () => clock });
  const t = mkPeer("fc4");
  const conn = async () => { const w = ws(`ws://127.0.0.1:${h.port}/v1/ws`, { Authorization: `Bearer ${t}` }); await outcome(w); return { w, got: collect(w) }; };
  try {
    let c = await conn();
    for (let i = 0; i < 5; i++) c.w.send(stage(`s${i}`, 900_000));
    await until(() => c.got.length >= 5);
    expect(c.got[4].error).toBe("rate_limited");
    c.w.close();
    c = await conn(); // a reconnect does not reset the budget
    c.w.send(JSON.stringify({ v: 1, t: "peers", ref: "p1" }));
    await until(() => c.got.length >= 1);
    expect(c.got[0]).toMatchObject({ ref: "", error: "rate_limited" });
    clock += 90_000; // next window, half way: prev (about 4.6 MB) weighs half
    c.w.send(JSON.stringify({ v: 1, t: "peers", ref: "p2" }));
    await until(() => c.got.length >= 2);
    expect(c.got[1]).toMatchObject({ ref: "p2", ok: true });
    clock += 120_000; // two windows later the peer's entry is dropped on tick
    h.tick();
    c.w.send(JSON.stringify({ v: 1, t: "peers", ref: "p3" }));
    await until(() => c.got.length >= 3);
    expect(c.got[2]).toMatchObject({ ref: "p3", ok: true });
  } finally { h.stop(); }
});

test("an oversized non-stage frame is refused before parsing; a malformed frame is parsed once", async () => {
  const w = ws(`ws://${base}/v1/ws`, { Authorization: `Bearer ${mkPeer("fc5")}` });
  await outcome(w);
  const got = collect(w);
  const parse = spyOn(JSON, "parse");
  try {
    w.send(JSON.stringify({ v: 1, t: "send", ref: "big", to: "x", body: "y".repeat(200_000) }));
    await until(() => got.length >= 1);
    expect(got[0]).toMatchObject({ ref: "", error: "too_large", detail: "frame exceeds 131072 bytes" });
    const big = parse.mock.calls.filter((c) => typeof c[0] === "string" && c[0].length > 100_000).length;
    expect(big).toBe(0);
    parse.mockClear();
    w.send('{"v":1,"t":"send","ref":"m1","to":5,"body":"' + "z".repeat(1000) + '"}');
    await until(() => got.length >= 2);
    expect(got[1]).toMatchObject({ ref: "m1", error: "bad_frame" });
    expect(parse.mock.calls.filter((c) => typeof c[0] === "string" && c[0].includes("zzzz")).length).toBe(1);
  } finally { parse.mockRestore(); }
});
