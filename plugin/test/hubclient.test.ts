import { test, expect, afterEach, beforeEach, spyOn } from "bun:test";
import { HubClient } from "../src/hubclient";
import { startHub } from "../../hub/src/server";
import { revoke } from "../../hub/src/auth";
import { testHub, until } from "./helpers";

const clients: HubClient[] = [];
let errLog: ReturnType<typeof spyOn>;
const logged = () => JSON.stringify(errLog.mock.calls);
beforeEach(() => { errLog = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { for (const c of clients.splice(0)) c.stop(); errLog.mockRestore(); });
function client(cfg: any, extra: Partial<ConstructorParameters<typeof HubClient>[1]> = {}) {
  const msgs: any[] = [];
  const c = new HubClient(cfg, { settleMs: 0, onMsg: (f) => void msgs.push(f), onVerdict: () => {}, ...extra });
  clients.push(c);
  c.start();
  return { c, msgs };
}
const sendFrame = (c: HubClient, to: string, body: string) => c.request({ v: 1, t: "send", to, body });

test("hubclient dedupes a redelivered id", async () => {
  const { hub, cfg } = testHub();
  const a = client(cfg("alice")), b = client(cfg("bob"));
  await until(() => !!hub.conns.get("alice") && !!hub.conns.get("bob"));
  const r: any = await sendFrame(b.c, "alice", "hi");
  expect(r.ok).toBe(true);
  await until(() => a.msgs.length > 0);
  const m = a.msgs[0];
  hub.conns.send("alice", m); // redelivery of the same id
  hub.conns.send("alice", { ...m, id: "OTHER" });
  await until(() => a.msgs.length > 1);
  await Bun.sleep(50);
  expect(a.msgs.map((x) => x.id)).toEqual([r.data.id, "OTHER"]);
  hub.stop();
});

test("redelivers unacked after hub restart", async () => {
  const { db, hub, cfg } = testHub();
  const a = client(cfg("alice")), b = client(cfg("bob"));
  await until(() => !!hub.conns.get("alice") && !!hub.conns.get("bob"));
  const r: any = await sendFrame(b.c, "alice", "before restart");
  await until(() => a.msgs.length > 0);
  const port = hub.port;
  hub.stop(); // stop before alice acks
  const hub2 = startHub({ db, port });
  await until(() => !!hub2.conns.get("alice"), 5000);
  // The hub redelivered the unacked message; the client dropped the duplicate and acked it.
  await until(() => (db.query("SELECT acked_at FROM messages WHERE id=?").get(r.data.id) as any).acked_at != null);
  expect((db.query("SELECT acked_at FROM messages WHERE id=?").get(r.data.id) as any).acked_at).not.toBeNull();
  expect(a.msgs.length).toBe(1);
  await until(() => !!hub2.conns.get("bob"), 5000);
  const r2: any = await sendFrame(b.c, "alice", "after restart");
  await until(() => a.msgs.length > 1);
  await Bun.sleep(50);
  expect(a.msgs.map((x) => x.id)).toEqual([r.data.id, r2.data.id]);
  expect(logged()).toContain("retrying in 1s");
  expect(logged()).not.toContain(cfg("alice").token);
  hub2.stop();
});

test("stops reconnecting on 4002", async () => {
  const { hub, cfg, tokens } = testHub();
  const reasons: string[] = [];
  client(cfg("alice"), { onStop: (r) => void reasons.push(r) });
  await until(() => !!hub.conns.get("alice"));
  const other = new WebSocket(cfg("alice").hub, { headers: { Authorization: `Bearer ${tokens.alice}` } } as any);
  await new Promise((r) => (other.onopen = r));
  const otherId = hub.conns.connId("alice");
  await until(() => reasons.length > 0);
  expect(reasons[0]).toContain("superseded");
  await Bun.sleep(1500);
  expect(hub.conns.connId("alice")).toBe(otherId!);
  other.close();
  hub.stop();
});

test("stops reconnecting on 4003 (revoked)", async () => {
  const { db, hub, cfg } = testHub();
  const reasons: string[] = [];
  const a = client(cfg("alice"), { onStop: (r) => void reasons.push(r) });
  await until(() => !!hub.conns.get("alice"));
  revoke(db, "alice", Date.now());
  await expect(a.c.request({ v: 1, t: "peers" })).rejects.toThrow();
  await until(() => reasons.length > 0);
  expect(reasons[0]).toContain("revoked");
  await Bun.sleep(1300);
  expect(logged()).not.toContain("retrying");
  await expect(a.c.request({ v: 1, t: "peers" })).rejects.toThrow("not connected to hub (revoked");
  hub.stop();
});

test("request made during the settle window succeeds after connect", async () => {
  const { hub, cfg } = testHub();
  const c = new HubClient(cfg("alice"), { settleMs: 150, onMsg() {}, onVerdict() {} });
  clients.push(c);
  c.start();
  const r: any = await c.request({ v: 1, t: "peers" });
  expect(r).toMatchObject({ ok: true, data: [{ name: "bob", online: false }] });
  hub.stop();
});

test("request rejects at once when stopped", async () => {
  const c = new HubClient({ hub: "ws://127.0.0.1:1/v1/ws", token: "x" }, { settleMs: 0, onMsg() {}, onVerdict() {} });
  c.stop();
  await expect(c.request({ v: 1, t: "peers" })).rejects.toThrow("not connected");
});

test("a throwing WebSocket constructor is treated as a close and retried", async () => {
  const c = new HubClient({ hub: "ws://bad host/", token: "SECRET" }, { settleMs: 0, onMsg() {}, onVerdict() {} });
  clients.push(c);
  c.start();
  await until(() => logged().includes("retrying"));
  expect(logged()).toContain("retrying in 1s");
  expect(logged()).not.toContain("SECRET");
});

test("4008 (too many connections from this address) backs off to the maximum instead of retrying at once", async () => {
  const { db, cfg } = testHub();
  const capped = startHub({ db, port: 0, maxConnsPerIp: 0 });
  client({ ...cfg("alice"), hub: `ws://127.0.0.1:${capped.port}/v1/ws` });
  await until(() => logged().includes("retrying"));
  expect(logged()).toContain("code 4008");
  expect(logged()).toContain("retrying in 30s");
  capped.stop();
});

test("hello is never surfaced as a message and reaches onHello", async () => {
  const { hub, cfg } = testHub();
  const caps: string[][] = [];
  const a = client(cfg("alice"), { onHello: (c: string[]) => void caps.push(c) });
  await until(() => !!hub.conns.get("alice"));
  hub.conns.send("alice", { v: 1, t: "hello", caps: ["playbook"] } as any);
  hub.conns.send("alice", { v: 1, t: "msg", id: "m1", from: "bob", thread: "t", turn: 1, body: "hi", created_at: 1 });
  await until(() => a.msgs.length > 0);
  await Bun.sleep(50);
  expect(a.msgs.map((m) => m.id)).toEqual(["m1"]);
  expect(caps).toEqual([["playbook"], ["playbook"]]); // the hub's own hello on connect, then the one sent here
  hub.stop();
});
