// Tenant limits: one small hub among many on a shared host (hosted hubs, phase 0). Off by default: with HUB_TENANT_MODE unset
// and no HUB_MAX_* / HUB_READONLY* variables, every field is null or false and the hub behaves exactly as before.
// HUB_TENANT_MODE=1 supplies the defaults below for every variable left unset; a variable that is set always wins.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { audit, kvGet, kvSet, type Db } from "./db";
import { ASK_OPEN_MS } from "./messages";
import type { ErrCode } from "../../protocol/frames";
import type { TelegramApi } from "./approvals";

export type Limits = {
  tenant: boolean;
  maxDbBytes: number | null; // stored bytes; writes refused at or above it
  maxPeers: number | null; // active (unrevoked) machines
  maxLiveNotes: number | null; // per author; replaces the built-in 500
  maxNoteBytesPerPeer: number | null; // per author, superseded versions included
  maxQueuedPerSender: number | null; // unacked messages from one sender to one recipient; 4x that from all senders together
  maxConnsPerIp: number | null; // replaces the built-in 20
  wsBackpressureBytes: number | null; // per socket send buffer; beyond it a push is retried by the tick
  readonly: boolean;
  readonlyFile: string | null; // its existence freezes the hub, checked on every write
};

const MB = 1024 * 1024, DAY = 86_400_000;
// [env name, field, tenant-mode default]
const NUMS: [string, keyof Limits, number][] = [
  ["HUB_MAX_DB_BYTES", "maxDbBytes", 100 * MB],
  ["HUB_MAX_PEERS", "maxPeers", 10],
  ["HUB_MAX_LIVE_NOTES", "maxLiveNotes", 200],
  ["HUB_MAX_NOTE_BYTES_PER_PEER", "maxNoteBytesPerPeer", 10 * MB],
  ["HUB_MAX_QUEUED_PER_SENDER", "maxQueuedPerSender", 50],
  ["HUB_MAX_CONNS_PER_IP", "maxConnsPerIp", 10],
  ["HUB_WS_BACKPRESSURE_BYTES", "wsBackpressureBytes", MB],
];

/** Every variable limitsFromEnv reads (compose passes each through; a test checks it). */
export const LIMIT_VARS = ["HUB_TENANT_MODE", "HUB_READONLY", "HUB_READONLY_FILE", ...NUMS.map(([k]) => k)];

/** Throws on a malformed value, so a typo can never silently turn a cap off. Empty counts as unset (compose passes them). */
export function limitsFromEnv(env: Record<string, string | undefined>): Limits {
  const flag = (k: string) => {
    const v = env[k] || "0";
    if (v !== "0" && v !== "1") throw new Error(`${k} must be 0 or 1`);
    return v === "1";
  };
  const tenant = flag("HUB_TENANT_MODE");
  if (env.HUB_READONLY_FILE && !env.HUB_READONLY_FILE.startsWith("/")) throw new Error("HUB_READONLY_FILE must be an absolute path");
  const l = { tenant, readonly: flag("HUB_READONLY"), readonlyFile: env.HUB_READONLY_FILE || null } as Limits;
  for (const [k, field, def] of NUMS) {
    const v = env[k];
    if (!v) { (l as any)[field] = tenant ? def : null; continue; }
    if (!/^[1-9]\d{0,14}$/.test(v)) throw new Error(`${k} must be a positive whole number`);
    (l as any)[field] = Number(v);
  }
  // A tenant's control plane freezes it by creating READONLY next to its database.
  if (tenant && !l.readonlyFile) l.readonlyFile = join(dirname(env.HUB_DB || "/var/lib/claude-cross/hub.db"), "READONLY");
  return l;
}

export const isReadOnly = (l?: Limits): boolean => !!l && (l.readonly || (!!l.readonlyFile && existsSync(l.readonlyFile)));

/** Bytes in use: pages minus the free list, so space freed by a purge counts as free again (SQLite reuses it before growing). */
export function dbUsed(db: Db): number {
  const g = (p: string) => Object.values(db.query(`PRAGMA ${p}`).get() as Record<string, number>)[0]!;
  return (g("page_count") - g("freelist_count")) * g("page_size");
}

// Frames that only read (note_get bumps a counter in place; ack marks a row read and is what makes mail purgeable).
// Every other frame is a write: refused while read-only or at the storage cap. perm_req included: the prompt stays in the
// session's terminal.
const READS = new Set(["ack", "inbox", "peers", "note_search", "note_get", "note_standards", "note_slots"]);

type Ctx = { db: Db; limits?: Limits; tg?: TelegramApi; now?: () => number };
export function refuseWrite(ctx: Ctx, t: string): { error: ErrCode; detail: string } | null {
  const l = ctx.limits;
  if (!l || READS.has(t)) return null;
  if (isReadOnly(l)) return { error: "forbidden", detail: "this hub is read-only for maintenance; reading and receiving still work" };
  // A peer-triggered trim: read mail only, never audit rows.
  if (l.maxDbBytes !== null && storageCheck(ctx).full && (trimToFit(ctx.db, l.maxDbBytes), dbUsed(ctx.db) >= l.maxDbBytes))
    return { error: "too_large", detail: "this hub's storage is full; the owner can free space (crossctl-admin status, /status)" };
  return null;
}

// Peer-triggered audit rows, droppable under storage pressure only after AUDIT_KEEP_MS (owner actions are never dropped).
const NOISE = "(action LIKE 'perm\\_req\\_%' ESCAPE '\\' OR action IN ('perm_verdict_rejected','tg_ignored'))";
const AUDIT_KEEP_MS = 7 * DAY;
/** Under storage pressure (use at or above 80% of the cap), deletes the oldest read (acked) messages in batches until use is
 * back under 80%. Only messages sent before the longest window any counter reads (the 7-day /ask window; the send rate
 * looks back 60 s, and thread turns live on the thread row) are eligible, so no limit can be reset by a trim. Unread mail
 * and notes are never touched. withAudit (the hourly owner path only, never one a peer triggers): also peer-triggered audit
 * rows older than 7 days, leaving one audit_trimmed row with the count and the oldest timestamp. Returns rows deleted. */
export function trimToFit(db: Db, cap: number, now = Date.now(), withAudit = false): number {
  let n = 0;
  const before = now - ASK_OPEN_MS;
  while (dbUsed(db) >= cap * 0.8) {
    const d = db.query("DELETE FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE acked_at IS NOT NULL AND created_at<? ORDER BY acked_at LIMIT 200)").run(before).changes;
    if (!d) break;
    n += d;
  }
  if (withAudit && dbUsed(db) >= cap * 0.8) {
    const where = `${NOISE} AND ts<?`, cut = now - AUDIT_KEEP_MS;
    const { c, oldest } = db.query(`SELECT count(*) c, min(ts) oldest FROM audit WHERE ${where}`).get(cut) as { c: number; oldest: number | null };
    let a = 0;
    while (a < c && dbUsed(db) >= cap * 0.8) {
      const d = db.query(`DELETE FROM audit WHERE rowid IN (SELECT rowid FROM audit WHERE ${where} ORDER BY ts LIMIT 200)`).run(cut).changes;
      if (!d) break;
      a += d;
    }
    if (a) audit(db, now, null, "audit_trimmed", `n=${a} oldest=${oldest}`);
    n += a;
  }
  return n;
}

// Owner commands from Telegram (on a hosted hub the owner is the tenant): viewing always works; while read-only nothing
// else does; at the storage cap the commands that add rows are refused (freeing ones like /revoke and /unpublish work).
// crossctl-admin (actor owner-cli) is the host operator's break-glass and is never gated.
const OWNER_READS = new Set(["help", "peers", "notes", "standards", "candidates", "show", "diff", "digest", "status", "staged"]);
const OWNER_GROWS = new Set(["ask", "announce", "invite", "link"]);
export function ownerRefusal(db: Db, cmd: string, l?: Limits): string | null {
  if (!l || OWNER_READS.has(cmd)) return null;
  if (isReadOnly(l)) return "this hub is read-only for maintenance; only viewing commands work";
  if (l.maxDbBytes !== null && OWNER_GROWS.has(cmd) && dbUsed(db) >= l.maxDbBytes)
    return "this hub's storage is full; free space first (/unpublish old notes, /revoke unused machines)";
  return null;
}
/** The hub's limits from this process's environment; undefined when malformed (main refuses to start then anyway). */
export const envLimits = (): Limits | undefined => { try { return limitsFromEnv(process.env); } catch { return undefined; } };

const alertRetryAt = new WeakMap<Db, number>(); // per database: no Telegram attempt before this time after a failure
const ALERT_KEY = "limits:storage_alert"; // the last level the owner was told about: 0, 80 or 100
const mb = (n: number) => (n / MB).toFixed(1);
/** Storage use against the cap; tells the owner once when use reaches 80% and once at 100%, re-armed only once use drops
 * under 70% (so hovering around a threshold cannot repeat it). A failed send is retried on the next check. */
export function storageCheck(ctx: Ctx): { used: number; cap: number; full: boolean } {
  const cap = ctx.limits?.maxDbBytes ?? Infinity;
  const used = dbUsed(ctx.db);
  const told = Number(kvGet(ctx.db, ALERT_KEY) ?? 0);
  const raw = used >= cap ? 100 : used >= cap * 0.8 ? 80 : 0;
  const level = raw < told && used >= cap * 0.7 ? told : raw;
  const t = (ctx.now ?? Date.now)();
  if (level > told && t < (alertRetryAt.get(ctx.db) ?? 0)) return { used, cap, full: used >= cap }; // a failed send backs off for a minute
  if (level !== told) {
    kvSet(ctx.db, ALERT_KEY, String(level));
    if (level > told) {
      const text = level === 100
        ? `\u{1F6D1} Hub storage is full: ${mb(used)} MB of ${mb(cap)} MB. New messages and notes are refused until space is freed (/unpublish old notes; delivered messages are purged after 30 days).`
        : `⚠️ Hub storage is at ${Math.floor((used / cap) * 100)}%: ${mb(used)} MB of ${mb(cap)} MB.`;
      console.error(`storage ${level}%: ${used} of ${cap} bytes`); // numbers only
      ctx.tg?.say?.(text)?.catch((e) => {
        console.error("storage alert:", (e as Error)?.message);
        alertRetryAt.set(ctx.db, t + 60_000);
        try { kvSet(ctx.db, ALERT_KEY, String(told)); } catch {} // not told: tried again after the back-off
      });
    }
  }
  return { used, cap, full: used >= cap };
}

/** The owner's /status (Telegram and crossctl-admin): numbers and switches only, no peer content. */
export function statusText(db: Db, l: Limits): string {
  const used = dbUsed(db);
  const peers = (db.query("SELECT count(*) c FROM peers WHERE revoked_at IS NULL AND name<>'hub'").get() as { c: number }).c;
  return [
    `Storage: ${mb(used)} MB` + (l.maxDbBytes !== null ? ` of ${mb(l.maxDbBytes)} MB (${Math.floor((used / l.maxDbBytes) * 100)}%)` : " (no cap)"),
    `Machines: ${peers}` + (l.maxPeers !== null ? ` of ${l.maxPeers}` : ""),
    `Read-only: ${isReadOnly(l) ? "yes" : "no"}`,
    `Tenant mode: ${l.tenant ? "on" : "off"}`,
  ].join("\n");
}

/** Extra retention in tenant mode, on top of purge(): spent invites, old audit rows and threads with no messages left. */
export function tenantPurge(db: Db, now: number): void {
  db.query("DELETE FROM invites WHERE expires_at<?").run(now - DAY);
  db.query("DELETE FROM audit WHERE ts<?").run(now - 90 * DAY);
  db.query("DELETE FROM threads WHERE created_at<? AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.thread_id=threads.id)").run(now - 30 * DAY);
}
