// A full send buffer (tenant mode: HUB_WS_BACKPRESSURE_BYTES) never loses mail or breaks its order, and never drops a
// result frame silently.
import { test, expect } from "bun:test";
import { openDb } from "../src/db";
import { deliverQueued, pushUndelivered } from "../src/messages";
import { sendOrClose } from "../src/server";

function setup(statuses: number[]) {
  const db = openDb(":memory:");
  db.query("INSERT INTO peers(name,token_hash,created_at) VALUES('bob','h',1)").run();
  const ins = db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,delivered_at) VALUES(?,?,?,?,1,?,?,?)");
  for (const [i, d] of [[1, 5], [2, 5], [3, null], [4, null]] as const) ins.run(`m${i}`, "a", "bob", "t", "x", i, d); // m1, m2 delivered before, never acked
  const sent: string[] = [];
  const conns = { get: () => ({ close() {} }) as any, connId: () => "c", send: () => true,
    raw: (_p: string, f: any) => { sent.push(f.id); return statuses.shift() ?? 1; } };
  const ctx = { db, conns, now: () => 100 } as any;
  const state = () => db.query("SELECT id, delivered_at d FROM messages ORDER BY id").all();
  return { ctx, sent, state };
}

test("a send buffer that fills stops the push in order; the rest wait (not delivered) and go out in order on the next push", () => {
  const { ctx, sent, state } = setup([1, -1]);
  deliverQueued(ctx, "bob");
  expect(sent).toEqual(["m1", "m2"]); // -1: m2 is buffered (it will arrive), nothing after it is pushed
  expect(state()).toEqual([{ id: "m1", d: 100 }, { id: "m2", d: 100 }, { id: "m3", d: null }, { id: "m4", d: null }]);
  pushUndelivered(ctx); // drain or the tick
  expect(sent).toEqual(["m1", "m2", "m3", "m4"]);
  expect(state().every((r: any) => r.d === 100)).toBe(true);
});

test("a dropped push (0) marks that message and every later one, even ones delivered in an earlier session, for re-sending", () => {
  const { ctx, sent, state } = setup([0]);
  deliverQueued(ctx, "bob");
  expect(sent).toEqual(["m1"]);
  expect(state().every((r: any) => r.d === null)).toBe(true); // m1 and m2 were delivered before: re-sent, not lost until the next reconnect
  pushUndelivered(ctx);
  expect(sent).toEqual(["m1", "m1", "m2", "m3", "m4"]);
});

test("a result frame the buffer drops closes the socket (the session reconnects) instead of vanishing", () => {
  let closed: number | null = null;
  const sock = (r: number) => ({ send: () => r, close: (c: number) => { closed = c; } }) as any;
  expect(sendOrClose(sock(10), { v: 1, t: "result", ref: "r", ok: true, data: null })).toBe(10);
  expect(closed).toBeNull();
  expect(sendOrClose(sock(-1), { v: 1, t: "result", ref: "r", ok: true, data: null })).toBe(-1);
  expect(closed).toBeNull();
  expect(sendOrClose(sock(0), { v: 1, t: "result", ref: "r", ok: true, data: null })).toBe(0);
  expect(closed).toBe(1013);
});

test("the queued and pending scans walk an index in order: no sort of message bodies before the first push", async () => {
  const { QUEUED_SQL, PENDING_SQL } = await import("../src/messages");
  const db = openDb(":memory:");
  for (const sql of [QUEUED_SQL, PENDING_SQL]) {
    const plan = (db.query(`EXPLAIN QUERY PLAN ${sql}`).all("bob") as { detail: string }[]).map((r) => r.detail).join(" | ");
    expect(plan).toContain("messages_to_order");
    expect(plan).not.toContain("TEMP B-TREE");
  }
});
