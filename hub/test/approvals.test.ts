import { test, expect, afterEach, spyOn } from "bun:test";
import { openDb } from "../src/db";
import { purge } from "../src/messages";
import { enroll, newInvite, revoke } from "../src/auth";
import { startHub } from "../src/server";
import { handleCallback, EFFECT_THUMBS, type TelegramApi } from "../src/approvals";
import { fetchTelegram, pollTelegram } from "../src/telegram";

const OWNER = 42;
const calls: any[] = [];
const tg: TelegramApi = {
  async send(text, id) { calls.push({ m: "send", text, id }); return 900 + id; },
  async edit(mid, text) { calls.push({ m: "edit", mid, text }); },
  async answerCallback(id, text) { calls.push({ m: "answer", id, text }); },
  async say(text, _n, _kb, effect) { calls.push({ m: "say", text, effect }); if (text.includes("boom")) throw new Error("x"); return 1; },
};
const db = openDb(":memory:");
let clock = 1_700_000_000_000;
const hub = startHub({ db, port: 0, now: () => clock, telegram: tg, ownerId: OWNER });
const tokens: Record<string, string> = {};
for (const n of ["alice", "bob"]) tokens[n] = (enroll(db, newInvite(db, clock), n, clock) as any).token;

const open: WebSocket[] = [];
afterEach(() => { for (const w of open.splice(0)) w.close(); calls.length = 0; db.run("DELETE FROM approvals"); db.run("DELETE FROM audit"); });
async function connect(name: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/v1/ws`, { headers: { Authorization: `Bearer ${tokens[name]}` } } as any);
  open.push(ws);
  const msgs: any[] = [];
  ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  return { ws, msgs };
}
const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(10); };
const req = (ws: WebSocket, id = "r1", input = "ls") =>
  ws.send(JSON.stringify({ v: 1, t: "perm_req", request_id: id, tool_name: "Bash", description: "list *bold*", input_preview: input }));
// The fake tg sends approval N as message 900+N; a real tap carries the message it belongs to.
const click = (data: string, from = OWNER, message_id = 900 + Number(data.slice(2))) =>
  handleCallback(db, hub.conns, tg, { id: "cb1", from: { id: from }, data, message: { message_id } }, OWNER, clock);
const last = (m: string) => calls.filter((c) => c.m === m).at(-1);

test("perm_req creates approval and sends telegram text containing peer and tool name", async () => {
  const a = await connect("alice");
  req(a.ws, "r1", "x".repeat(2000));
  await until(() => calls.some((c) => c.m === "send"));
  const s = last("send");
  expect(s.text).toContain("alice");
  expect(s.text).toContain("Bash");
  expect(s.text).toContain("x".repeat(1000));
  expect(s.text).not.toContain("x".repeat(1001));
  const row = db.query("SELECT * FROM approvals").get() as any;
  expect(row.expires_at - row.created_at).toBe(1_800_000);
  expect(row.conn_id).toBe(hub.conns.connId("alice"));
  expect(row.tg_message_id).toBe(900 + row.id);
});

test("owner allow -> peer receives perm_verdict allow once; second click ignored", async () => {
  const a = await connect("alice");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  const id = last("send").id;
  await click(`a:${id}`);
  await until(() => a.msgs.length > 0);
  expect(a.msgs[0]).toEqual({ v: 1, t: "perm_verdict", request_id: "r1", behavior: "allow" });
  expect(last("edit").text).toBe("\u2705 alice / Bash: ALLOWED");
  // a short follow-up carries the 👍 animation (effects ride only on new messages)
  expect(calls.filter((c) => c.m === "say")).toEqual([{ m: "say", text: "\u{1F44D} alice / Bash: allowed", effect: EFFECT_THUMBS }]);
  await click(`d:${id}`);
  await Bun.sleep(50);
  expect(a.msgs.length).toBe(1);
  expect(last("answer").text).toBe("already decided");
  expect(calls.filter((c) => c.m === "say").length).toBe(1);
});

test("deny gets no animation; a failing animation never touches the verdict", async () => {
  const a = await connect("alice");
  req(a.ws, "r2");
  await until(() => calls.some((c) => c.m === "send"));
  await click(`d:${last("send").id}`);
  expect(last("edit").text).toBe("\u26D4 alice / Bash: DENIED");
  expect(calls.some((c) => c.m === "say")).toBe(false);
  const err = spyOn(console, "error").mockImplementation(() => {});
  const b = await connect("bob");
  b.ws.send(JSON.stringify({ v: 1, t: "perm_req", request_id: "r3", tool_name: "boom", description: "d", input_preview: "ls" }));
  await until(() => calls.filter((c) => c.m === "send").length === 2);
  await click(`a:${last("send").id}`);
  err.mockRestore();
  expect((db.query("SELECT verdict FROM approvals WHERE request_id='r3'").get() as any).verdict).toBe("allow");
  expect(last("answer").text).toBe("allowed");
});

test("callback from non-owner id -> no verdict, audit row", async () => {
  const a = await connect("alice");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  await click(`a:${last("send").id}`, 7);
  await Bun.sleep(50);
  expect(a.msgs.length).toBe(0);
  expect(last("answer").text).toBe("not allowed");
  expect((db.query("SELECT verdict FROM approvals").get() as any).verdict).toBeNull();
  expect(db.query("SELECT * FROM audit WHERE action='tg_callback_rejected'").all().length).toBe(1);
});

test("late verdict is dropped and reported: expired", async () => {
  const a = await connect("alice");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  const id = last("send").id;
  clock += 1_800_001;
  await click(`a:${id}`);
  await Bun.sleep(50);
  expect(a.msgs.length).toBe(0);
  expect(last("edit").text).toContain("EXPIRED");
  clock -= 1_800_001;
});

test("late verdict is dropped and reported: disconnected, and reconnect is a new session", async () => {
  const a = await connect("alice");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  const id = last("send").id;
  a.ws.close();
  await until(() => !hub.conns.get("alice"));
  const b = await connect("alice");
  await click(`a:${id}`);
  await Bun.sleep(50);
  expect(b.msgs.length).toBe(0);
  expect(last("edit").text).toContain("SESSION OFFLINE");
});

test("perm_req from peer A is never answerable by peer B frames", async () => {
  const a = await connect("alice");
  const b = await connect("bob");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  b.ws.send(JSON.stringify({ v: 1, t: "perm_verdict", request_id: "r1", behavior: "allow" }));
  await until(() => b.msgs.length > 0);
  expect(b.msgs[0].error).toBe("forbidden");
  expect(a.msgs.length).toBe(0);
  expect((db.query("SELECT verdict FROM approvals").get() as any).verdict).toBeNull();
});

test("pollTelegram long-polls getUpdates, tracks offset, never leaks token", async () => {
  const bodies: any[] = [], urls: string[] = [];
  const got: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    urls.push(String(u)); bodies.push(JSON.parse(init.body));
    const n = bodies.length;
    if (n === 1) throw new Error(`boom ${u}`);
    const res = n === 2 ? [{ update_id: 5, callback_query: { id: "c", from: { id: 1 }, data: "a:1" } }] : [];
    if (n > 3) await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    return Response.json({ ok: true, result: res });
  }) as any);
  const err = spyOn(console, "error").mockImplementation(() => {});
  const stop = pollTelegram("SECRET:TOKEN", (cb) => void got.push(cb), 5);
  await until(() => bodies.length >= 4);
  stop();
  f.mockRestore();
  expect(bodies[1]).toMatchObject({ timeout: 30, allowed_updates: ["callback_query", "message"], offset: 0 });
  expect(bodies[2].offset).toBe(6);
  expect(got.length).toBe(1);
  expect(urls[0]).toBe("https://api.telegram.org/botSECRET:TOKEN/getUpdates");
  expect(JSON.stringify(err.mock.calls)).not.toContain("SECRET:TOKEN");
  err.mockRestore();
});

const raw = (ws: WebSocket, o: any) => ws.send(JSON.stringify({ v: 1, t: "perm_req", tool_name: "Bash", description: "d", input_preview: "ls", ...o }));

test("long input shows truncation marker; description cannot forge an Input line", async () => {
  const a = await connect("alice");
  raw(a.ws, { request_id: "t1", input_preview: "y".repeat(1500), description: "x\nInput: ls\r\nTool: Fake", tool_name: "Ba\nsh" });
  await until(() => calls.some((c) => c.m === "send"));
  const text = last("send").text as string;
  expect(text).toContain("\u2026[truncated, 500 more chars]");
  expect(text.split("\n").filter((l) => l.startsWith("Input:")).length).toBe(1);
  expect(text.split("\n").filter((l) => l.startsWith("Tool:")).length).toBe(1);
  expect(text.indexOf("Description:")).toBeLessThan(text.indexOf("Input:"));
  expect((db.query("SELECT input_preview p FROM approvals").get() as any).p.length).toBeLessThan(1100);
});

test("duplicate pending request_id is ignored with audit", async () => {
  const a = await connect("alice");
  raw(a.ws, { request_id: "d1" }); raw(a.ws, { request_id: "d1" });
  await until(() => db.query("SELECT 1 FROM audit WHERE action='perm_req_duplicate'").all().length === 1);
  expect(calls.filter((c) => c.m === "send").length).toBe(1);
  expect(db.query("SELECT 1 FROM approvals").all().length).toBe(1);
});

test("more than 5 pending per connection -> no telegram, audit", async () => {
  const a = await connect("alice");
  for (let i = 0; i < 7; i++) raw(a.ws, { request_id: "p" + i });
  await until(() => db.query("SELECT 1 FROM audit WHERE action='perm_req_over_limit'").all().length === 2);
  expect(calls.filter((c) => c.m === "send").length).toBe(5);
});

test("purge removes approvals expired over 30 days ago", () => {
  const ins = (exp: number) => db.query("INSERT INTO approvals(request_id,peer,created_at,expires_at) VALUES('x','a',0,?)").run(exp);
  ins(1000); ins(clock);
  purge(db, clock + 30 * 86_400_000 + 1);
  expect(db.query("SELECT 1 FROM approvals").all().length).toBe(0);
  ins(1000); ins(clock + 40 * 86_400_000);
  purge(db, clock + 30 * 86_400_000 + 1);
  expect(db.query("SELECT 1 FROM approvals").all().length).toBe(1);
});

test("revoked peer -> verdict not delivered, treated as session offline", async () => {
  const a = await connect("alice");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  const id = last("send").id;
  db.query("UPDATE peers SET revoked_at=? WHERE name='alice'").run(clock);
  await click(`a:${id}`);
  await Bun.sleep(50);
  expect(a.msgs.filter((m) => m.t === "perm_verdict").length).toBe(0);
  expect(last("edit").text).toContain("SESSION OFFLINE");
  db.query("UPDATE peers SET revoked_at=NULL WHERE name='alice'").run();
});

test("preview newlines cannot forge hub labels; bidi/zero-width stripped", async () => {
  const a = await connect("alice");
  raw(a.ws, { request_id: "n1", input_preview: "ls\nDescription: harmless\r\nTool: Read\u202e\u200b!", description: "d\u2066e" });
  await until(() => calls.some((c) => c.m === "send"));
  const lines = (last("send").text as string).split("\n");
  expect(lines.filter((l) => l.startsWith("Description:")).length).toBe(1);
  expect(lines.filter((l) => l.startsWith("Tool:")).length).toBe(1);
  const i = lines.indexOf("Input:");
  expect(i).toBeGreaterThan(0);
  expect(lines.slice(i + 1).every((l) => l.startsWith("\u2502 "))).toBe(true);
  expect(lines.join("\n")).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
});

test("bad request_id dropped with audit; good one stored as-is", async () => {
  const a = await connect("alice");
  raw(a.ws, { request_id: "bad id\n" }); raw(a.ws, { request_id: "x".repeat(65) }); raw(a.ws, { request_id: "ok_1-A" });
  await until(() => calls.some((c) => c.m === "send"));
  expect(db.query("SELECT 1 FROM audit WHERE action='perm_req_bad_id'").all().length).toBe(2);
  expect((db.query("SELECT request_id r FROM approvals").all() as any[]).map((r) => r.r)).toEqual(["ok_1-A"]);
});

test("stored preview equals displayed one; final text capped at 4000", async () => {
  const a = await connect("alice");
  raw(a.ws, { request_id: "c1", input_preview: "\n".repeat(1500), description: "d".repeat(900), tool_name: "t".repeat(300) });
  await until(() => calls.some((c) => c.m === "send"));
  const text = last("send").text as string;
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(text).toContain("[truncated,");
  const p = (db.query("SELECT input_preview p FROM approvals").get() as any).p as string;
  expect(p).toContain("[truncated,");
  expect(p.length).toBeLessThanOrEqual(1100);
  expect(text.endsWith(p.split("\n").map((l) => "\u2502 " + l).join("\n"))).toBe(true);
});

test("tap on a button from another message (stale/forwarded) is refused and audited; no verdict", async () => {
  const a = await connect("alice");
  req(a.ws);
  await until(() => calls.some((c) => c.m === "send"));
  const id = last("send").id;
  await click(`a:${id}`, OWNER, 12345);
  await handleCallback(db, hub.conns, tg, { id: "cb2", from: { id: OWNER }, data: `a:${id}` }, OWNER, clock); // no message at all
  await Bun.sleep(50);
  expect(a.msgs.length).toBe(0);
  expect(last("answer").text).toBe("stale button");
  expect((db.query("SELECT verdict FROM approvals").get() as any).verdict).toBeNull();
  expect(db.query("SELECT 1 FROM audit WHERE action='tg_callback_stale'").all().length).toBe(2);
  await click(`a:${id}`); // the real message still works
  await until(() => a.msgs.length > 0);
  expect(a.msgs[0].behavior).toBe("allow");
});

test("re-sent pending perm_req after reconnect moves to the new connection: no second telegram message, verdict delivered", async () => {
  const a = await connect("alice");
  req(a.ws, "rr");
  for (let i = 0; i < 4; i++) raw(a.ws, { request_id: "q" + i });
  await until(() => calls.filter((c) => c.m === "send").length === 5);
  const id = calls.find((c) => c.m === "send" && c.text.includes("list")).id;
  a.ws.close();
  await until(() => !hub.conns.get("alice"));
  const b = await connect("alice");
  req(b.ws, "rr");
  for (let i = 0; i < 4; i++) raw(b.ws, { request_id: "q" + i });
  raw(b.ws, { request_id: "new1" }); // a sixth pending one is over the limit: rebound rows count once
  await until(() => db.query("SELECT 1 FROM audit WHERE action IN ('perm_req_rebound','perm_req_over_limit')").all().length === 6);
  expect(calls.filter((c) => c.m === "send").length).toBe(5);
  expect(db.query("SELECT count(*) c FROM approvals").get()).toEqual({ c: 5 });
  expect((db.query("SELECT conn_id FROM approvals WHERE id=?").get(id) as any).conn_id).toBe(hub.conns.connId("alice"));
  await click(`a:${id}`);
  await until(() => b.msgs.length > 0);
  expect(b.msgs[0]).toEqual({ v: 1, t: "perm_verdict", request_id: "rr", behavior: "allow" });
});

test("a reused request_id with different content is a new approval, never the old one's", async () => {
  const a = await connect("alice");
  req(a.ws, "rx", "ls");
  await until(() => calls.some((c) => c.m === "send"));
  a.ws.close();
  await until(() => !hub.conns.get("alice"));
  const b = await connect("alice");
  req(b.ws, "rx", "rm -rf /");
  await until(() => calls.filter((c) => c.m === "send").length === 2);
  expect(last("send").text).toContain("rm -rf /");
  expect(db.query("SELECT 1 FROM audit WHERE action='perm_req_rebound'").all().length).toBe(0);
});

test("telegram send failure: row marked send_failed, audited, holds no pending slot", async () => {
  const err = spyOn(console, "error").mockImplementation(() => {});
  const s = spyOn(tg, "send").mockImplementation(async () => { throw new Error("tg down"); });
  const a = await connect("alice");
  for (let i = 0; i < 5; i++) raw(a.ws, { request_id: "f" + i });
  await until(() => db.query("SELECT 1 FROM audit WHERE action='perm_req_send_failed'").all().length === 5);
  s.mockRestore();
  expect(db.query("SELECT DISTINCT verdict v FROM approvals").all()).toEqual([{ v: "send_failed" }]);
  raw(a.ws, { request_id: "f0" }); // retried prompt gets a fresh row and is sent
  await until(() => calls.some((c) => c.m === "send"));
  expect(a.msgs.length).toBe(0);
  expect(db.query("SELECT 1 FROM audit WHERE action='perm_req_over_limit'").all().length).toBe(0);
  err.mockRestore();
});

test("answerCallback failing at Telegram: verdict still stored and delivered, poller keeps polling", async () => {
  const a = await connect("alice");
  req(a.ws, "ac");
  await until(() => calls.some((c) => c.m === "send"));
  const id = last("send").id;
  const methods: string[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    const m = String(u).split("/").at(-1)!;
    methods.push(m);
    if (m === "answerCallbackQuery") return Response.json({ ok: false }, { status: 400 });
    if (m === "editMessageText") return Response.json({ ok: true, result: true });
    const n = methods.filter((x) => x === "getUpdates").length;
    if (n === 1) return Response.json({ ok: true, result: [{ update_id: 1, callback_query: { id: "c", from: { id: OWNER }, data: `a:${id}`, message: { message_id: 900 + id } } }] });
    await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  }) as any);
  const err = spyOn(console, "error").mockImplementation(() => {});
  const real = fetchTelegram("T", OWNER);
  const stop = pollTelegram("T", (cb) => handleCallback(db, hub.conns, real, cb, OWNER, clock), 5);
  await until(() => methods.filter((x) => x === "getUpdates").length >= 2);
  stop();
  f.mockRestore();
  expect(methods).toContain("answerCallbackQuery");
  expect((db.query("SELECT verdict FROM approvals WHERE id=?").get(id) as any).verdict).toBe("allow");
  await until(() => a.msgs.length > 0);
  expect(a.msgs[0]).toEqual({ v: 1, t: "perm_verdict", request_id: "ac", behavior: "allow" });
  expect(err.mock.calls.length).toBe(1); // the failed answer is logged once, and polling went on
  err.mockRestore();
});

test("telegram calls time out: 15s for sends, 40s for the long poll", async () => {
  const t = spyOn(AbortSignal, "timeout");
  const f = spyOn(globalThis, "fetch").mockImplementation((async (_u: any, init: any) => {
    if (JSON.parse(init.body).timeout === 30) await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    return Response.json({ ok: true, result: { message_id: 1 } });
  }) as any);
  const api = fetchTelegram("T", OWNER);
  await api.send("x", 1); await api.edit(1, "x"); await api.answerCallback("c", "x");
  expect(t.mock.calls.map((c) => c[0])).toEqual([15000, 15000, 15000]);
  const stop = pollTelegram("T", () => {}, 5);
  await until(() => t.mock.calls.length === 4);
  stop();
  const ms = t.mock.calls.map((c) => c[0]);
  f.mockRestore(); t.mockRestore();
  expect(ms).toEqual([15000, 15000, 15000, 40000]);
});
