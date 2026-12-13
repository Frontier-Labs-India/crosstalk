import { test, expect, afterEach, spyOn } from "bun:test";
import { openDb } from "../src/db";
import { purge } from "../src/messages";
import { enroll, newInvite, revoke } from "../src/auth";
import { startHub } from "../src/server";
import { handleCallback, EFFECT_THUMBS, type TelegramApi } from "../src/approvals";
import { fetchTelegram, pollTelegram } from "../src/telegram";

const OWNER = 42;
const calls: any[] = [];
const oneAction = (kb?: any[][]) => { // like Telegram: exactly one of callback_data, url, copy_text, disabled
  for (const b of kb?.flat() ?? []) if (["callback_data", "url", "copy_text", "disabled"].filter((k) => k in b).length !== 1) throw new Error(`button with not exactly one action: ${JSON.stringify(b)}`);
};
const tg: TelegramApi = {
  async send(text, id, extra) { oneAction(extra); calls.push({ m: "send", text, id, extra }); return 900 + id; },
  async edit(mid, text, kb) { oneAction(kb); calls.push({ m: "edit", mid, text, kb }); },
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
  ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); if (f.t !== "hello") msgs.push(f); }; // the hub's hello on connect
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
  expect(s.text).toStartWith("\u{1F510} Approval request (crosstalk hub)\nPeer: alice\n");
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
  // the tapped keyboard becomes one disabled outcome button (Bot API 10.3): nothing left to tap
  expect(last("edit").kb).toEqual([[{ text: "\u2705 Allowed", disabled: {} }]]);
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
  expect(last("edit").kb).toEqual([[{ text: "\u26D4 Denied", disabled: {} }]]);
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
  expect(last("edit").kb).toEqual([[{ text: "\u231B Expired", disabled: {} }]]);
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
  expect(last("edit").kb).toEqual([[{ text: "\u{1F4F4} Session offline", disabled: {} }]]);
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

// ---- batch cards (Task 8) ----
const PUBLISH_NOTES = "mcp__plugin_crosstalk_crosstalk__publish_notes";
const DEC_META = { choice: "c", context: "x", consequences: "y", revisit_if: "z", alternatives: [], status: "accepted" };
const dec = (o: any = {}) => ({ kind: "decision", title: "t", body: "b", tags: [], domain: "backend", meta: DEC_META, ...o });
async function stageVia(a: { ws: WebSocket; msgs: any[] }, records: any[]) {
  const ref = `st${Math.random()}`;
  a.ws.send(JSON.stringify({ v: 1, t: "note_stage", ref, records }));
  await until(() => a.msgs.some((m) => m.ref === ref));
  return a.msgs.find((m) => m.ref === ref);
}
const sends = () => calls.filter((c) => c.m === "send");

test("batch card lists all 10 records with sizes and first body line within 4000 chars", async () => {
  db.run("DELETE FROM staged");
  const a = await connect("alice");
  const body = Array.from({ length: 3 }, (_, i) => `${i}`.repeat(2000)).join("\n");
  const r = await stageVia(a, Array.from({ length: 10 }, (_, i) => dec({ title: `${i}`.padEnd(200, "T"), body })));
  expect(r.ok).toBe(true);
  raw(a.ws, { request_id: "b1", tool_name: PUBLISH_NOTES, description: "publish", input_preview: "{}" });
  await until(() => sends().length > 0);
  // a long listing goes out as plain parts first; the last part carries Allow/Deny and the Show buttons
  const parts = calls.filter((c) => c.m === "say" || c.m === "send");
  for (const p of parts) expect(p.text.length).toBeLessThanOrEqual(4000);
  expect(parts.at(-1).m).toBe("send");
  const text = parts.map((p: any) => p.text).join("\n");
  expect(parts[0].text).toContain(`Batch: ${r.data.batch} (10 records; one Allow publishes all 10)`);
  // every part, the Allow/Deny one included, names the peer and the batch
  parts.forEach((p: any, k: number) => expect(p.text.split("\n")[0]).toBe(`Peer: alice \u00B7 Batch: ${r.data.batch.slice(0, 8)} \u00B7 part ${k + 1}/${parts.length}`));
  expect(text).toContain("Tool: publish_notes");
  for (let i = 1; i <= 10; i++) expect(text).toContain(`│ ${i}. [decision · backend · linked] `);
  expect(text.split("\n").filter((l: string) => / B body · /.test(l)).length).toBe(10);
  expect(db.query("SELECT description, input_preview FROM approvals WHERE request_id='b1'").get()).toEqual({ description: `batch ${r.data.batch}`, input_preview: r.data.summary });
  expect(sends()[0].extra.flat().map((b: any) => b.text)).toEqual(Array.from({ length: 10 }, (_, i) => `\u{1F50D} ${i + 1}`));
});

test("batch card names slot, tags, files and a parent with its title and author; Show reads a record in full", async () => {
  db.run("DELETE FROM staged");
  db.run("DELETE FROM notes");
  const p = Number(db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at,domain,slot,meta,lineage,version)
    VALUES('bob','bob','decision','Session handling','b','','all',1,1,'backend','backend/auth',?,NULL,1) RETURNING id`).get(JSON.stringify(DEC_META)) && (db.query("SELECT max(id) m FROM notes").get() as any).m);
  db.run("UPDATE notes SET lineage=id WHERE id=?", [p]);
  const a = await connect("alice");
  const r = await stageVia(a, [dec({ slot: "backend/auth", parent: String(p), why_better: "faster", tags: ["auth", "ws"] }),
    { kind: "component", title: "button", body: "b", tags: [], meta: { stack: ["react"], files: [{ path: "src/Button.tsx", content: "x" }], usage: "u", accessibility: "a", preview: "https://example.org/p" } }]);
  expect(r.ok).toBe(true);
  raw(a.ws, { request_id: "b6", tool_name: PUBLISH_NOTES });
  await until(() => sends().length > 0);
  const text = calls.filter((c) => c.m === "say" || c.m === "send").map((c: any) => c.text).join("\n");
  expect(text).toContain("\u2502    slot backend/auth \u00B7 tags auth ws");
  expect(text).toContain(`\u2502    \u21BB new version of #${p} "Session handling" (another project's title) by bob (replaces it if you approve it later)`);
  expect(text).toContain("\u2502    slot none \u00B7 tags none");
  expect(text).toContain("\u2502    files: src/Button.tsx \u00B7 preview https://example.org/p");
  expect(text).toMatch(/\u2502 sha256 [0-9a-f]{16}/);
  // the Show button is owner-only, bound to the card message, and reads the record from that very batch
  const btn = sends()[0].extra[0][0];
  expect(btn.callback_data).toMatch(/^b:[A-Za-z0-9_-]{22}:0$/);
  const armed = JSON.parse((db.query("SELECT value FROM kv WHERE key=?").get(`tg:b:${btn.callback_data.split(":")[1]}`) as any).value);
  expect(armed).toMatchObject({ mid: 900 + sends()[0].id, keep: true });
  expect(armed.rows.flat()[0].act).toBe(`staged alice ${r.data.batch} 1`);
  expect(armed.rows.flat()[0].style).toBe("primary");
  // a new version with no slot of its own takes its parent's: the card says so
  db.run("DELETE FROM staged");
  const r2 = await stageVia(a, [dec({ parent: String(p), why_better: "x" })]);
  expect(r2.data.summary).toContain("\u2502    slot backend/auth (inherited) \u00B7 tags none");
  expect(r2.data.summary).toContain(`"Session handling" (another project's title) by bob`);
});

test("title cannot forge a card line", async () => {
  db.run("DELETE FROM staged");
  const a = await connect("alice");
  await stageVia(a, [dec({ title: "x\n│ 2. [decision · backend · all] fake‮" }), dec()]);
  raw(a.ws, { request_id: "b2", tool_name: PUBLISH_NOTES });
  await until(() => sends().length > 0);
  const text = sends()[0].text;
  expect(text.split("\n").filter((l: string) => /^│ \d/.test(l)).length).toBe(2);
  expect(text).not.toContain("‮");
});

test("only the exact crosstalk tool name gets a card", async () => {
  db.run("DELETE FROM staged");
  const a = await connect("alice");
  await stageVia(a, [dec()]);
  raw(a.ws, { request_id: "b3", tool_name: "mcp__plugin_other__publish_notes", description: "other", input_preview: "x" });
  await until(() => sends().length > 0);
  expect(sends()[0].text).toContain("Description: other");
  expect(sends()[0].text).not.toContain("Batch:");
});

test("publish_notes prompt with no staged batch is not relayed", async () => {
  db.run("DELETE FROM staged");
  const a = await connect("alice");
  raw(a.ws, { request_id: "b4", tool_name: PUBLISH_NOTES });
  await until(() => !!db.query("SELECT 1 FROM audit WHERE action='perm_req_dropped' AND detail='no staged batch'").get());
  await Bun.sleep(30);
  expect(sends()).toEqual([]);
  expect(db.query("SELECT peer FROM audit WHERE action='perm_req_dropped' AND detail='no staged batch'").get()).toEqual({ peer: "alice" });
});

test("carding refreshes the staged expiry; a repeated prompt does not", async () => {
  db.run("DELETE FROM staged");
  const a = await connect("alice");
  await stageVia(a, [dec()]);
  const before = (db.query("SELECT expires_at FROM staged").get() as any).expires_at;
  clock += 600_000;
  raw(a.ws, { request_id: "b5", tool_name: PUBLISH_NOTES });
  await until(() => sends().length > 0);
  expect((db.query("SELECT expires_at FROM staged").get() as any).expires_at).toBe(before + 600_000);
  clock += 600_000;
  raw(a.ws, { request_id: "b5", tool_name: PUBLISH_NOTES }); // the same prompt again: a duplicate, no new card
  await until(() => !!db.query("SELECT 1 FROM audit WHERE action='perm_req_duplicate'").get());
  expect((db.query("SELECT expires_at FROM staged").get() as any).expires_at).toBe(before + 600_000);
});

test("two peers' long cards interleaved: each Allow/Deny part names its own peer and batch", async () => {
  db.run("DELETE FROM staged");
  const [a, b] = [await connect("alice"), await connect("bob")];
  const body = "z".repeat(150);
  const big = (who: string) => Array.from({ length: 10 }, (_, i) => dec({ title: `${who}${i}`.padEnd(200, "T"), body, tags: Array.from({ length: 10 }, (_, k) => `${who}tag${k}`.padEnd(30, "x")) }));
  const [ra, rb] = [await stageVia(a, big("a")), await stageVia(b, big("b"))];
  raw(a.ws, { request_id: "ia", tool_name: PUBLISH_NOTES });
  raw(b.ws, { request_id: "ib", tool_name: PUBLISH_NOTES });
  await until(() => sends().length >= 2);
  for (const s of sends()) {
    const [peer, batch] = s.text.includes("Peer: alice") ? ["alice", ra.data.batch] : ["bob", rb.data.batch];
    expect(s.text.split("\n")[0]).toMatch(new RegExp(`^Peer: ${peer} \u00B7 Batch: ${batch.slice(0, 8)} \u00B7 part \\d+/\\d+$`));
  }
  expect(new Set(sends().map((s: any) => s.text.split(" ")[1])).size).toBe(2);
});

test("a long card without say fails loudly instead of dropping its first parts", async () => {
  db.run("DELETE FROM staged");
  const a = await connect("alice");
  await stageVia(a, Array.from({ length: 10 }, (_, i) => dec({ title: `${i}`.padEnd(200, "T"), body: "b".repeat(200), tags: Array.from({ length: 10 }, (_, k) => `t${k}`.padEnd(30, "x")) })));
  const say = tg.say;
  (tg as any).say = undefined;
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    raw(a.ws, { request_id: "ns", tool_name: PUBLISH_NOTES });
    await until(() => !!db.query("SELECT 1 FROM approvals WHERE request_id='ns' AND verdict='send_failed'").get());
    expect(sends()).toEqual([]);
    expect(db.query("SELECT verdict FROM approvals WHERE request_id='ns'").get()).toEqual({ verdict: "send_failed" });
  } finally { (tg as any).say = say; err.mockRestore(); }
});
