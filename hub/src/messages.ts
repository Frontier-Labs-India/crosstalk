import { CLOSE_REVOKED, MAX_BODY_BYTES, type ClientFrame, type ErrCode, type HubFrame } from "../../protocol/frames";
import { isActive, isLinked } from "./auth";
import { audit, type Db } from "./db";
import { findSecret } from "../../protocol/secrets";
import type { Handler, HubCtx } from "./server";
import { envLimits, ownerRefusal, type Limits } from "./limits";

const MAX_TURNS = 20, RATE_MAX = 30, RATE_WINDOW_MS = 60_000, PURGE_AFTER_MS = 30 * 86_400_000;
export const HUB = "hub", MAX_ANNOUNCE_BYTES = 4096;
// An /ask conversation stays open for 7 days after the owner's last message; the peer may reply at most 3 times per owner turn.
export const ASK_OPEN_MS = 7 * 86_400_000;
const ASK_REPLIES = 3, ASK_RETRY_MS = 60_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// ULID: 48-bit ms time + 80-bit random, monotonic within the same ms.
let lastT = -1, lastR = 0n;
export function ulid(t: number): string {
  if (t === lastT) lastR += 1n;
  else {
    lastT = t;
    lastR = [...crypto.getRandomValues(new Uint8Array(10))].reduce((a, b) => (a << 8n) | BigInt(b), 0n);
  }
  let out = "";
  for (let i = 0, v = BigInt(t); i < 10; i++, v >>= 5n) out = CROCKFORD[Number(v & 31n)] + out;
  for (let i = 0, v = lastR; i < 16; i++, v >>= 5n) out = CROCKFORD[Number(v & 31n)] + out;
  return out;
}

type Row = { id: string; from_peer: string; to_peer: string; thread_id: string; turn: number; body: string; created_at: number };
type Thread = { id: string; a: string; b: string; turns: number; paused: number };
type Fail = { error: ErrCode; detail: string };

const result = (ref: string, r: Fail | { data: unknown }): HubFrame =>
  "error" in r ? { v: 1, t: "result", ref, ok: false, ...r } : { v: 1, t: "result", ref, ok: true, data: r.data };
const fail = (error: ErrCode, detail: string): Fail => ({ error, detail });

// A new message goes out behind any still waiting for the same recipient, so a full send buffer cannot reorder mail.
function deliver(ctx: HubCtx, m: Row): void { pushPending(ctx, m.to_peer); }

// Bun's send status: > 0 sent, -1 buffered (the send buffer is backing up), 0 dropped (buffer over its limit) or no socket.
function push(ctx: HubCtx, m: Row): number {
  const { db, conns } = ctx;
  const f: HubFrame = { v: 1, t: "msg", id: m.id, from: m.from_peer, thread: m.thread_id, turn: m.turn, body: m.body, created_at: m.created_at };
  const r = conns.raw ? conns.raw(m.to_peer, f) : conns.send(m.to_peer, f) ? 1 : 0;
  if (r !== 0) db.query("UPDATE messages SET delivered_at=? WHERE id=?").run(ctx.now(), m.id);
  return r;
}
// Pushes in order and stops at the first message that was buffered or dropped. A dropped one and everything after it
// (delivered in an earlier session too) is marked undelivered, so the socket's drain or the tick re-sends it, in order;
// the session drops duplicates by id.
function pushInOrder(ctx: HubCtx, peer: string, rows: Iterable<Row>): void {
  for (const m of rows) {
    const r = push(ctx, m);
    if (r > 0) continue;
    ctx.db.query(`UPDATE messages SET delivered_at=NULL WHERE to_peer=?1 AND acked_at IS NULL AND delivered_at IS NOT NULL
      AND (created_at>?2 OR (created_at=?2 AND id${r === 0 ? ">=" : ">"}?3))`).run(peer, m.created_at, m.id);
    return;
  }
}

// Both walk messages_to_order, so rows stream one at a time from the head of the queue (no sort of the backlog).
export const QUEUED_SQL = "SELECT * FROM messages INDEXED BY messages_to_order WHERE to_peer=? AND acked_at IS NULL ORDER BY created_at, id";
export const PENDING_SQL = "SELECT * FROM messages INDEXED BY messages_to_order WHERE to_peer=? AND delivered_at IS NULL AND acked_at IS NULL ORDER BY created_at, id";

export function deliverQueued(ctx: HubCtx, peer: string): void {
  if (!isActive(ctx.db, peer)) { ctx.conns.get(peer)?.close(CLOSE_REVOKED, "revoked"); return; }
  pushInOrder(ctx, peer, ctx.db.query(QUEUED_SQL).iterate(peer) as IterableIterator<Row>);
}

// Undelivered, unacked mail for one connected, active recipient (a revoked one is closed, never pushed to).
export function pushPending(ctx: HubCtx, peer: string): void {
  if (!ctx.conns.get(peer)) return;
  if (!isActive(ctx.db, peer)) { ctx.conns.get(peer)?.close(CLOSE_REVOKED, "revoked"); return; }
  pushInOrder(ctx, peer, ctx.db.query(PENDING_SQL).iterate(peer) as IterableIterator<Row>);
}

// R23: push every undelivered, unacked message whose recipient is connected.
// Bodies are loaded only for connected recipients, so mail queued for offline machines is never held in memory here.
export function pushUndelivered(ctx: HubCtx): void {
  const to = ctx.db.query("SELECT DISTINCT to_peer p FROM messages WHERE delivered_at IS NULL AND acked_at IS NULL").all() as { p: string }[];
  for (const { p } of to) pushPending(ctx, p);
}

// Owner announcement from the reserved sender "hub" (R22e/R24): one message per active peer, bypassing links,
// on a fresh thread with no threads row, so a reply gets not_in_thread. Returns the recipient count.
export function announce(db: Db, text: string, now: number, actor: string | null = null): number {
  if (!text.trim()) throw new Error("announcement is empty");
  if (Buffer.byteLength(text, "utf8") > MAX_ANNOUNCE_BYTES) throw new Error(`announcement exceeds ${MAX_ANNOUNCE_BYTES} bytes`);
  return db.transaction(() => {
    const thread = `announce-${ulid(now)}`;
    const names = db.query("SELECT name FROM peers WHERE revoked_at IS NULL AND name<>'hub' ORDER BY name").all() as { name: string }[];
    for (const { name } of names)
      db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES(?,?,?,?,?,?,?)").run(ulid(now), HUB, name, thread, 1, text, now);
    audit(db, now, null, "announce", `${names.length} peers`, actor);
    return names.length;
  })();
}

// Owner /ask (via the R25-gated bot): a message from the reserved sender "hub" on a thread "ask-<ulid>" whose row has
// a='hub', so the peer may reply on it (and only on it) without a link; that reply is the only way peer text reaches the
// owner (see reply). With thread, continues that conversation. Returns the thread, or why nothing was sent.
// limits: from Telegram (actor owner-tg) it is gated like runCommand (read-only, storage cap) and the hub's unread share
// per recipient applies to the owner too, so a tenant's own bot cannot grow a machine's queue without bound.
export function ownerAsk(db: Db, now: number, peer: string, text: string, thread?: string, actor = "owner-tg", limits: Limits | undefined = envLimits()): string | { thread: string } {
  if (actor === "owner-tg") {
    const why = ownerRefusal(db, "ask", limits);
    if (why) return why;
    const max = limits?.maxQueuedPerSender;
    if (max != null && (db.query("SELECT count(*) c FROM messages WHERE to_peer=? AND from_peer=? AND acked_at IS NULL").get(peer, HUB) as { c: number }).c >= max)
      return `${peer} has not read your earlier messages yet; try again later`;
  }
  if (!text.trim()) return "the message is empty";
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return `too long (at most ${MAX_BODY_BYTES} bytes)`;
  const s = findSecret(text);
  if (s) return `line ${s.line} looks like a secret (${s.kind}); not sent`;
  if (peer === HUB || !isActive(db, peer)) return `no such active machine: ${peer}`;
  return db.transaction(() => {
    let turn = 1;
    if (thread) {
      const th = db.query("SELECT * FROM threads WHERE id=?").get(thread) as Thread | null;
      if (!th || th.a !== HUB || th.b !== peer) return "that conversation has ended; start a new one with /ask";
      if (th.paused || th.turns >= MAX_TURNS) {
        db.query("UPDATE threads SET paused=1 WHERE id=?").run(thread);
        return `this conversation reached ${MAX_TURNS} turns; /resume ${thread} to continue it`;
      }
      turn = th.turns + 1;
      db.query("UPDATE threads SET turns=? WHERE id=?").run(turn, thread);
    } else {
      thread = `ask-${ulid(now)}`;
      db.query("INSERT INTO threads(id,a,b,turns,paused,created_at) VALUES(?,?,?,1,0,?)").run(thread, HUB, peer, now);
    }
    db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES(?,?,?,?,?,?,?)").run(ulid(now), HUB, peer, thread, turn, text, now);
    audit(db, now, peer, "ask", thread, actor); // never the text
    return { thread };
  })();
}

// Checks return a failure or null.
function limits(body: string): Fail | null {
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) return fail("too_large", `body exceeds ${MAX_BODY_BYTES} bytes`);
  return null;
}
// Tenant limits: unread mail is capped per (sender, recipient), so one noisy sender fills only its own share, and per
// recipient at QUEUE_SENDERS shares as a backstop no single sender can reach; an offline machine's queue (loaded whole on
// its reconnect) stays bounded in memory and storage. The detail carries no counts (nothing about other senders' mail).
const QUEUE_SENDERS = 4;
function queueFull(ctx: HubCtx, from: string, to: string): Fail | null {
  const max = ctx.limits?.maxQueuedPerSender;
  if (max == null) return null;
  const q = (sql: string, ...p: string[]) => (ctx.db.query(sql).get(...p) as { c: number }).c;
  if (q("SELECT count(*) c FROM messages WHERE to_peer=? AND from_peer=? AND acked_at IS NULL", to, from) >= max)
    return fail("rate_limited", `${to} has not read your earlier messages yet; your unread limit for it is reached, try again later`);
  if (q("SELECT count(*) c FROM messages WHERE to_peer=? AND acked_at IS NULL", to) >= max * QUEUE_SENDERS)
    return fail("rate_limited", `${to} has too many unread messages waiting; try again later`);
  return null;
}
function rateLimited(ctx: HubCtx, peer: string): Fail | null {
  const n = (ctx.db.query("SELECT count(*) c FROM messages WHERE from_peer=? AND created_at>?").get(peer, ctx.now() - RATE_WINDOW_MS) as { c: number }).c;
  return n >= RATE_MAX ? fail("rate_limited", "30 messages per 60s") : null;
}

const insertMsg = (ctx: HubCtx, from: string, to: string, thread: string, turn: number, body: string): Row => {
  const created_at = ctx.now();
  const m: Row = { id: ulid(created_at), from_peer: from, to_peer: to, thread_id: thread, turn, body, created_at };
  ctx.db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(m.id, from, to, thread, turn, body, created_at);
  return m;
};

// One answer for unknown, revoked and unlinked targets so names cannot be enumerated.
function notLinked(ctx: HubCtx, from: string, to: string): Fail | null {
  if (to === HUB || !isLinked(ctx.db, from, to)) return fail("not_linked", `not linked to ${to}`);
  if (isActive(ctx.db, to)) return null;
  ctx.conns.get(to)?.close(CLOSE_REVOKED, "revoked");
  return fail("not_linked", `not linked to ${to}`);
}

const send: Handler = (ctx, peer, f) => {
  const { to, body, ref } = f as Extract<ClientFrame, { t: "send" }>;
  const { db } = ctx;
  const err = limits(body)
    ?? (to === peer ? fail("self_target", "cannot message yourself") : null)
    ?? notLinked(ctx, peer, to)
    ?? rateLimited(ctx, peer)
    ?? queueFull(ctx, peer, to);
  if (err) return void ctx.conns.send(peer, result(ref, err));
  const m = db.transaction(() => {
    const t = ctx.now(), thread = ulid(t);
    db.query("INSERT INTO threads(id,a,b,turns,paused,created_at) VALUES(?,?,?,1,0,?)").run(thread, peer, to, t);
    return insertMsg(ctx, peer, to, thread, 1, body);
  })();
  ctx.conns.send(peer, result(ref, { data: { id: m.id, thread: m.thread_id } }));
  deliver(ctx, m);
};

const reply: Handler = (ctx, peer, f) => {
  const { thread, body, ref } = f as Extract<ClientFrame, { t: "reply" }>;
  const { db } = ctx;
  const out = db.transaction((): Fail | Row => {
    const bad = limits(body);
    if (bad) return bad;
    const th = db.query("SELECT * FROM threads WHERE id=?").get(thread) as Thread | null;
    if (!th || (th.a !== peer && th.b !== peer)) return fail("not_in_thread", "not a participant of this thread");
    const other = th.a === peer ? th.b : th.a;
    const toOwner = other === HUB; // an owner /ask thread (only ownerAsk creates threads with hub)
    const nl = toOwner ? null : notLinked(ctx, peer, other); // same rule as send: an unlink or revoke ends the conversation (R11)
    if (nl) return nl;
    if (toOwner) {
      const own = db.query("SELECT rowid r, created_at t FROM messages WHERE thread_id=? AND from_peer=? ORDER BY rowid DESC LIMIT 1").get(thread, HUB) as { r: number; t: number } | null;
      if (!own || own.t < ctx.now() - ASK_OPEN_MS) return fail("not_in_thread", "this conversation has closed; the owner can start a new one");
      const n = (db.query("SELECT count(*) c FROM messages WHERE thread_id=? AND from_peer=? AND rowid>?").get(thread, peer, own.r) as { c: number }).c;
      if (n >= ASK_REPLIES) return fail("rate_limited", `${ASK_REPLIES} replies since the owner's last message; wait for the owner`);
    }
    const sec = toOwner ? findSecret(body) : null; // notes and approvals get the same check before reaching Telegram
    if (sec) return fail("secret_detected", `line ${sec.line}: ${sec.kind}; remove or shorten that line`);
    const rl = rateLimited(ctx, peer) ?? (toOwner ? null : queueFull(ctx, peer, other));
    if (rl) return rl;
    if (th.paused || th.turns >= MAX_TURNS) {
      db.query("UPDATE threads SET paused=1 WHERE id=?").run(thread);
      return fail("thread_paused", "thread reached 20 turns; ask the owner to resume it");
    }
    const m = insertMsg(ctx, peer, other, thread, th.turns + 1, body);
    if (toOwner) db.query("UPDATE messages SET delivered_at=? WHERE id=?").run(m.created_at, m.id); // handed to the bot below; acked once Telegram took it
    db.query("UPDATE threads SET turns=turns+1 WHERE id=?").run(thread);
    db.query("UPDATE messages SET answered_at=? WHERE thread_id=? AND to_peer=? AND answered_at IS NULL").run(m.created_at, thread, peer);
    return m;
  })();
  if ("error" in out) return void ctx.conns.send(peer, result(ref, out));
  ctx.conns.send(peer, result(ref, { data: { id: out.id, thread, turn: out.turn } }));
  if (out.to_peer !== HUB) return deliver(ctx, out);
  tellOwner(ctx, out);
};

// Fire and forget: a slow or failing Telegram must not hold up the peer. Unacked forwards are retried by retryAsks.
function tellOwner(ctx: HubCtx, m: Row): void {
  const tell = ctx.onAskReply;
  if (tell) Promise.resolve().then(() => tell(m.from_peer, m.thread_id, m.body, m.id)).catch((e) => console.error("onAskReply:", (e as Error)?.message));
}
// From the hub tick: peer replies to the owner that Telegram has not taken yet, handed over at least 60 s ago (so one still
// in flight is not sent twice), from an open conversation.
export function retryAsks(ctx: HubCtx): void {
  if (!ctx.onAskReply) return;
  const t = ctx.now();
  const rows = ctx.db.query("SELECT * FROM messages WHERE to_peer=? AND acked_at IS NULL AND delivered_at<? AND created_at>? ORDER BY created_at, id")
    .all(HUB, t - ASK_RETRY_MS, t - ASK_OPEN_MS) as Row[];
  for (const m of rows) {
    ctx.db.query("UPDATE messages SET delivered_at=? WHERE id=?").run(t, m.id);
    tellOwner(ctx, m);
  }
}
export const ackAsk = (db: Db, id: string, now: number) => void db.query("UPDATE messages SET acked_at=? WHERE id=? AND to_peer=? AND acked_at IS NULL").run(now, id, HUB);

// Ack frames carry no ref, so a bad ack (unknown id, not the recipient, already acked) is a silent no-op.
const ack: Handler = (ctx, peer, f) => {
  ctx.db.query("UPDATE messages SET acked_at=? WHERE id=? AND to_peer=? AND acked_at IS NULL").run(ctx.now(), (f as Extract<ClientFrame, { t: "ack" }>).id, peer);
};

const inbox: Handler = (ctx, peer, f) => {
  const { ref, limit } = f as Extract<ClientFrame, { t: "inbox" }>;
  const n = Math.min(50, Math.max(1, Math.trunc(limit ?? 20)));
  const rows = ctx.db.query("SELECT * FROM messages WHERE from_peer=?1 OR to_peer=?1 ORDER BY created_at DESC, id DESC LIMIT ?2").all(peer, n) as
    (Row & { delivered_at: number | null; acked_at: number | null; answered_at: number | null })[];
  const data = rows.map((r) => ({
    id: r.id, from: r.from_peer, to: r.to_peer, thread: r.thread_id, turn: r.turn, body: r.body, created_at: r.created_at,
    state: r.answered_at ? "answered" : r.acked_at ? "acked" : r.delivered_at ? "delivered" : "queued",
  }));
  ctx.conns.send(peer, result(ref, { data }));
};

const peers: Handler = (ctx, peer, f) => {
  const rows = ctx.db.query("SELECT l.b name FROM links l JOIN peers p ON p.name=l.b AND p.revoked_at IS NULL WHERE l.a=? ORDER BY l.b").all(peer) as { name: string }[];
  ctx.conns.send(peer, result((f as Extract<ClientFrame, { t: "peers" }>).ref, { data: rows.map((r) => ({ name: r.name, online: !!ctx.conns.get(r.name) })) }));
};

export const messageHandlers = { send, reply, ack, inbox, peers };

export const purge = (db: Db, now: number): number => {
  db.query("DELETE FROM approvals WHERE expires_at<?").run(now - PURGE_AFTER_MS);
  db.query("DELETE FROM audit WHERE action='tg_ignored' AND ts<?").run(now - 7 * 86_400_000);
  db.query("DELETE FROM kv WHERE key LIKE 'tg:%' AND json_extract(value,'$.expires')<?").run(now); // expired bot state
  db.query("DELETE FROM staged WHERE expires_at<?").run(now); // batches nobody approved in time
  // Undeliverable mail: unacked, over 7 days old, to a peer revoked over 7 days ago (a rotation within 7 days lifts the
  // revocation and the peer still gets it).
  db.query(`DELETE FROM messages WHERE acked_at IS NULL AND created_at<?1
    AND to_peer IN (SELECT name FROM peers WHERE revoked_at IS NOT NULL AND revoked_at<?1)`).run(now - 7 * 86_400_000);
  db.query("DELETE FROM messages WHERE to_peer=? AND acked_at IS NULL AND created_at<?").run(HUB, now - PURGE_AFTER_MS); // forwards that never got through
  return db.query("DELETE FROM messages WHERE acked_at IS NOT NULL AND acked_at<?").run(now - PURGE_AFTER_MS).changes;
};
