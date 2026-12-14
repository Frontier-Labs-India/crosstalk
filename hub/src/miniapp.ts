// Owner dashboard as a Telegram Mini App: the hub side (docs/superpowers/specs/2026-12-13-crosstalk-miniapp-design.md).
// Off unless HUB_MINIAPP=1 (main.ts). Owner-only by Telegram initData (B1), then a short-lived bearer session (B2).
// Escaping contract: the API returns plain data. Peer-controlled strings are flattened (flat: one line, bidi and zero-width
// removed) or normalized (previewOf: multi-line) and secret-redacted here, but never HTML-escaped. The UI must put them in
// the DOM with textContent only (no innerHTML, no markdown); responses are application/json with nosniff, never a page.
import { createHmac, timingSafeEqual } from "node:crypto";
import { audit, type Db } from "./db";
import { hashToken, newToken } from "./auth";
import { flat, previewOf } from "./approvals";
import { findSecret, redactSecrets } from "../../protocol/secrets";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ---- initData (B1) ----

export const INIT_MAX_BYTES = 4096, INIT_MAX_AGE_S = 300, INIT_MAX_SKEW_S = 30, SEEN_EXTRA_S = 30;
export type RefuseReason = "malformed" | "bad_hash" | "stale" | "future" | "not_owner" | "replay";
export type InitCheck = { ok: true; userId: number; authDate: number; hash: string } | { ok: false; reason: RefuseReason; userId: number | "?" };

/** secret_key = HMAC_SHA256(key "WebAppData", message bot token); computed once at start (main.ts). */
export const initDataKey = (botToken: string): Buffer => createHmac("sha256", "WebAppData").update(botToken).digest();
// Every field except hash, sorted by key, "key=value" joined by "\n" (values decoded). signature stays in (docs summary).
const checkString = (fields: [string, string][]) =>
  fields.filter(([k]) => k !== "hash").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");
const sign = (fields: [string, string][], key: Buffer) => createHmac("sha256", key).update(checkString(fields)).digest();

/** Fixture builder (tests, and the later Playwright stub): signs fields the way Telegram does and returns the query string. */
export function signInitData(fields: Record<string, string>, botToken: string): string {
  const e = Object.entries(fields);
  return new URLSearchParams([...e, ["hash", sign(e, initDataKey(botToken)).toString("hex")]]).toString();
}

const claimedId = (user: string | undefined): number | "?" => {
  try { const id = JSON.parse(user ?? "")?.id; return Number.isSafeInteger(id) ? id : "?"; } catch { return "?"; }
};

/** Pure check of Telegram.WebApp.initData: shape, HMAC (constant time), freshness, owner. Replay is consumeInitData's. */
export function checkInitData(raw: string, key: Buffer, ownerId: number, nowMs: number): InitCheck {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > INIT_MAX_BYTES) return { ok: false, reason: "malformed", userId: "?" };
  const fields = [...new URLSearchParams(raw)];
  const m = new Map(fields);
  const userId = claimedId(m.get("user")); // attacker text before the HMAC: only ever logged as a safe integer or "?"
  const bad = (reason: RefuseReason, id = userId): InitCheck => ({ ok: false, reason, userId: id });
  const hash = m.get("hash"), auth = m.get("auth_date");
  if (m.size !== fields.length || !hash || !/^[0-9a-f]{64}$/.test(hash) || !auth || !/^[0-9]{1,12}$/.test(auth) || !m.has("user")) return bad("malformed");
  if (!timingSafeEqual(sign(fields, key), Buffer.from(hash, "hex"))) return bad("bad_hash");
  const authDate = Number(auth), nowS = nowMs / 1000;
  if (nowS - authDate > INIT_MAX_AGE_S) return bad("stale");
  if (authDate - nowS > INIT_MAX_SKEW_S) return bad("future");
  let user: any;
  try { user = JSON.parse(m.get("user")!); } catch { return bad("malformed"); }
  // Number compare only: a string "424242" is not the owner.
  if (typeof user?.id !== "number" || user.id !== ownerId) return bad("not_owner");
  return { ok: true, userId: ownerId, authDate, hash };
}

/** Marks an initData used; false if it already was (replay). Kept until 30 s past its freshness window. */
export const consumeInitData = (db: Db, hash: string, authDate: number): boolean =>
  db.query("INSERT OR IGNORE INTO app_seen(hash_hash, expires_at) VALUES(?,?)").run(hashToken(hash), (authDate + INIT_MAX_AGE_S + SEEN_EXTRA_S) * 1000).changes === 1;

// ---- sessions (B1 step 6, B2) ----

export const SESSION_IDLE_MS = 15 * 60_000, SESSION_MAX_MS = 4 * 3_600_000, MAX_SESSIONS = 5, REFUSAL_AUDIT_MS = 3_600_000, REFUSAL_ROWS_PER_HOUR = 200;
export const BODY_VIEWS_PER_MIN = 30;
const ACTOR = "owner-miniapp";

/** One initData -> at most one session: the replay mark, the session row and the eviction of the oldest beyond
 * MAX_SESSIONS are one transaction. Returns the opaque token (only its sha256 is stored), or null on replay. */
export function createSession(db: Db, hash: string, authDate: number, now: number): string | null {
  return db.transaction(() => {
    if (!consumeInitData(db, hash, authDate)) return null;
    const token = newToken();
    db.query("INSERT INTO app_sessions(token_hash, created_at, last_seen, expires_at) VALUES(?,?,?,?)").run(hashToken(token), now, now, now + SESSION_MAX_MS);
    db.query("DELETE FROM app_sessions WHERE token_hash NOT IN (SELECT token_hash FROM app_sessions ORDER BY created_at DESC, rowid DESC LIMIT ?)").run(MAX_SESSIONS);
    return token;
  }).immediate();
}

/** Bearer middleware: the session's token hash, or null. A live session's idle clock restarts; a dead one is deleted. */
export function authSession(db: Db, req: Request, now: number): string | null {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const th = hashToken(m[1]!);
  const s = db.query("SELECT last_seen, expires_at FROM app_sessions WHERE token_hash=?").get(th) as { last_seen: number; expires_at: number } | null;
  if (!s) return null;
  if (now - s.last_seen >= SESSION_IDLE_MS || now >= s.expires_at) return void db.query("DELETE FROM app_sessions WHERE token_hash=?").run(th), null;
  db.query("UPDATE app_sessions SET last_seen=? WHERE token_hash=?").run(now, th);
  return th;
}

/** Hourly (main.ts): replay marks past their window, sessions idle or past their 4 hours, refusal rows older than 7 days.
 * (Health has started_at, not an uptime: a field that ticks every second would make every poll a 200.) */
export function purgeApp(db: Db, now: number) {
  db.query("DELETE FROM app_seen WHERE expires_at<?").run(now);
  db.query("DELETE FROM app_sessions WHERE expires_at<=? OR last_seen<=?").run(now, now - SESSION_IDLE_MS);
  // Stranger-triggered, like tg_ignored. The suppressed-count rows are not refusals themselves: health's refusals_24h
  // (REFUSALS) deliberately leaves them out, so a flood counts once per logged row, not twice.
  db.query("DELETE FROM audit WHERE action IN ('app_auth_refused','app_auth_refused_suppressed') AND ts<?").run(now - 7 * 86_400_000);
}

// ---- HTTP ----

/** HUB_MINIAPP=1 needs a real bot (an empty token would make the HMAC key public, as under TG_FAKE without one) and an
 * exact https origin in HUB_PUBLIC_URL (commands.ts silently defaults it, which would point the Origin rule and the menu
 * button at another hub). Any other non-empty value of HUB_MINIAPP is a typo, refused rather than read as off. */
export function miniappError(env: Record<string, string | undefined>): string | null {
  const v = env.HUB_MINIAPP || "0";
  if (v === "0") return null;
  if (v !== "1") return "HUB_MINIAPP must be 1 (on) or 0 / unset (off)";
  if (!env.TG_BOT_TOKEN || !Number.isSafeInteger(Number(env.TG_OWNER_ID)) || Number(env.TG_OWNER_ID) <= 0) return "HUB_MINIAPP=1 needs TG_BOT_TOKEN and TG_OWNER_ID";
  const pub = env.HUB_PUBLIC_URL || "";
  let origin = "";
  try { const u = new URL(pub); if (u.protocol === "https:") origin = u.origin; } catch {}
  if (!origin || origin !== pub) return "HUB_MINIAPP=1 needs HUB_PUBLIC_URL set to this hub's https origin (https://host[:port], no path, no trailing slash)";
  return null;
}

// tgLastOk: when the bot's getUpdates last succeeded (telegram.ts pollStats), for health.
export type MiniAppConfig = { key: Buffer; ownerId: number; publicUrl: string; tgLastOk?: () => number | null };
export type MiniAppOpts = MiniAppConfig & { db: Db; now: () => number; online?: (peer: string) => boolean; startedAt?: number };
const API_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
export const apiJson = (o: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(o, { status, headers: { ...API_HEADERS, ...extra } });
const UNAUTHORIZED = () => apiJson({ error: "unauthorized" }, 401);
const FORBIDDEN = () => apiJson({ error: "forbidden" }, 403);
// B4. script-src pins Telegram's bridge script by exact path (CSP path matching ignores the ?65 query). No inline script or style anywhere, so no 'unsafe-inline' and no nonces. frame-ancestors: Telegram Web frames the
// app from web.telegram.org (native clients load it top-level, where it does not apply). No X-Frame-Options (no allowlist).
export const CSP = "default-src 'none'; script-src 'self' https://telegram.org/js/telegram-web-app.js; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org; require-trusted-types-for 'script'; trusted-types 'none'";
export const PAGE_HEADERS = { "content-security-policy": CSP, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()", "cross-origin-opener-policy": "same-origin" };
// Placeholder until the Phase 3 build (hub/app-dist) exists: a static shell with no script and no data.
const PLACEHOLDER = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  "<title>crosstalk</title></head><body><p>crosstalk dashboard: not built yet.</p></body></html>";
const STATIC: Record<string, { body: string; type: string; cache: string }> = {
  "/app/": { body: PLACEHOLDER, type: "text/html; charset=utf-8", cache: "no-cache" },
};
const ETAG_OK = (tag: string) => new Response(null, { status: 304, headers: { ...API_HEADERS, etag: tag } });
/** GET answers carry an ETag (sha1 of the body); If-None-Match with it gives a bodyless 304. With no-store the browser
 * keeps nothing, so the app sends the last tag itself. Only ever computed after the bearer check. */
function getJson(req: Request, o: unknown): Response {
  const body = JSON.stringify(o), tag = `"${new Bun.CryptoHasher("sha1").update(body).digest("hex")}"`;
  if (req.headers.get("if-none-match") === tag) return ETAG_OK(tag);
  return new Response(body, { headers: { ...API_HEADERS, "content-type": "application/json;charset=utf-8", etag: tag } });
}
const NOT_FOUND = () => apiJson({ error: "not_found" }, 404);
const BAD = () => apiJson({ error: "bad_request" }, 400);
export const PAGE = 50;
const CURSOR = /^[1-9][0-9]{0,15}$/, NAME = /^[A-Za-z0-9._@-]{1,64}$/, ID = /^[A-Za-z0-9_-]{1,64}$/;
// Keyset paging, newest first: rows carry r (rowid); one extra row tells whether there is a next page.
function page<T extends { r: number }>(rows: T[], map: (x: T) => unknown) {
  return { items: rows.slice(0, PAGE).map(map), next_cursor: rows.length > PAGE ? String(rows[PAGE - 1]!.r) : null };
}
const cursorOf = (url: URL): number | null | false => { const c = url.searchParams.get("cursor"); return c === null ? null : CURSOR.test(c) ? Number(c) : false; };
// Hub version for health: the plugin manifest shipped beside the hub (the root package.json has no version); null if absent.
const VERSION: string | null = (() => {
  try { const v = JSON.parse(readFileSync(join(import.meta.dir, "../../plugin/.claude-plugin/plugin.json"), "utf8")).version; return typeof v === "string" ? v : null; } catch { return null; }
})();
const DAY = 86_400_000;
// Audit actions that are refusals (health: refusals in 24 h).
const REFUSALS = ["app_auth_refused", "cmd_refused", "perm_verdict_rejected", "tg_callback_rejected", "tg_ignored"];
type MachineRow = { name: string; created_at: number; revoked_at: number | null; max_visibility: string; links: string | null; last_message_at: number | null;
  messages_in_24h: number; messages_out_24h: number; notes: number; approvals_pending: number };
const MACHINES = `SELECT p.name, p.created_at, p.revoked_at, p.max_visibility,
  (SELECT group_concat(b, ',') FROM (SELECT b FROM links WHERE a=p.name ORDER BY b)) links,
  (SELECT max(created_at) FROM messages WHERE from_peer=p.name) last_message_at,
  (SELECT count(*) FROM messages WHERE to_peer=p.name AND created_at>?1) messages_in_24h,
  (SELECT count(*) FROM messages WHERE from_peer=p.name AND created_at>?1) messages_out_24h,
  (SELECT count(*) FROM notes WHERE author=p.name AND superseded_by IS NULL) notes,
  (SELECT count(*) FROM approvals WHERE peer=p.name AND verdict IS NULL AND expires_at>?2) approvals_pending
  FROM peers p WHERE p.name<>'hub'`;
type ThreadRow = { r: number; id: string; a: string; b: string; turns: number; paused: number; created_at: number; last_at: number | null; messages: number };
const THREADS = `SELECT t.rowid r, t.id, t.a, t.b, t.turns, t.paused, t.created_at,
  (SELECT max(created_at) FROM messages WHERE thread_id=t.id) last_at, (SELECT count(*) FROM messages WHERE thread_id=t.id) messages FROM threads t`;
const threadOut = ({ r: _, paused, ...t }: ThreadRow) => ({ ...t, paused: !!paused });
export const BODY_MAX_BYTES = 16_384;
/** previewOf turns controls into spaces and \r, U+2028 into line breaks, which can split a key the raw check sees whole.
 * The kind of the first raw line that holds a secret the display redaction does not fully cover, or null; the caller then
 * drops the whole text. Fail-safe: a raw line whose display form keeps any unredacted part counts as exposed. */
function exposed(raw: string): string | null {
  for (const l of raw.split("\n")) {
    const hit = findSecret(l);
    if (hit && redactSecrets(previewOf(l)).split("\n").some((x) => !x.startsWith("[redacted: "))) return hit.kind;
  }
  return null;
}
/** Peer text for display: normalized (previewOf), then redacted (so a zero-width-split secret is caught), then capped at
 * 16 KB on a character boundary; the full text stays on the machines. */
function shown(raw: string) {
  const norm = previewOf(raw);
  let red = redactSecrets(norm);
  const leak = exposed(raw);
  if (leak) red = `[redacted: ${leak}]`;
  const buf = Buffer.from(red);
  let body = red;
  if (buf.length > BODY_MAX_BYTES) {
    let end = BODY_MAX_BYTES;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--; // never split a UTF-8 sequence
    body = buf.subarray(0, end).toString("utf8");
  }
  return { body, redacted: red !== norm, truncated_bytes: buf.length - Buffer.byteLength(body) };
}
// Raw text as well as the normalized one: see shown().
const anySecret = (s: string, withEntropy = true) => findSecret(s, withEntropy) ?? findSecret(previewOf(s), withEntropy);
const hasSecret = (...texts: (string | null)[]) => anySecret(texts.map((t) => t ?? "").join("\n")) !== null;
type NoteRow = { r: number; author: string; project: string | null; kind: string; title: string; body: string; tags: string | null; visibility: string;
  created_at: number; updated_at: number; superseded_by: number | null; tier: string | null; slot: string | null };
const NOTES = "SELECT id r, author, project, kind, title, body, tags, visibility, created_at, updated_at, superseded_by, tier, slot FROM notes";
// One-line peer text: normalized, redacted per line, then flattened (the same order as bodies, so an invisible split or a
// line break inside a title cannot carry a secret past the redaction).
const line = (s: string | null, n: number) => {
  const leak = exposed(s ?? "");
  return flat(leak ? `[redacted: ${leak}]` : redactSecrets(previewOf(s ?? "")), n);
};
// Tags are checked whole, as stored and joined without separators (patterns only: concatenated words look random), so a
// secret split across tags is caught; any hit replaces the whole list with one marker.
function tagsOut(raw: string | null): { tags: string[]; hit: boolean } {
  const list = (raw ?? "").split(" ").filter(Boolean);
  const hit = anySecret(raw ?? "") ?? anySecret(list.join(""), false);
  return hit ? { tags: [`[redacted: ${hit.kind}]`], hit: true } : { tags: list.map((t) => line(t, 64)), hit: false };
}
function noteOut(n: NoteRow) {
  const t = tagsOut(n.tags);
  return { id: n.r, author: n.author, project: line(n.project, 64), kind: line(n.kind, 32), title: line(n.title, 200), tags: t.tags, visibility: n.visibility,
    created_at: n.created_at, updated_at: n.updated_at, superseded_by: n.superseded_by, tier: n.tier, slot: n.slot === null ? null : line(n.slot, 64),
    has_secret: t.hit || hasSecret(n.title, n.body, n.project, n.slot) };
}
const KIND = /^[a-z_]{1,32}$/, NOTE_ID = /^[1-9][0-9]{0,15}$/;
const isJson = (ct: string | null) => (ct ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";

export function createMiniApp(o: MiniAppOpts) {
  const { db, now } = o;
  // At most one audit row per reason per hour, so a stranger cannot flood the table; the reason and the claimed id only.
  // Keyed by reason and claimed id, so junk under one id cannot hide another sender's refusal; at most REFUSAL_ROWS_PER_HOUR
  // rows an hour in all, so varying the claimed id cannot flood the table either.
  // The global cap covers only refusals anyone can mint (no valid HMAC: malformed, bad_hash). Refusals of a Telegram-signed
  // string (stale, future, not_owner, replay: e.g. a stolen owner initData) are always logged, deduped per key per hour.
  // Rows dropped by the cap are counted and written as one app_auth_refused_suppressed row when the hour rolls over.
  const refusedAt = new Map<string, number>();
  let hourStart = -Infinity, hourRows = 0, suppressed = 0;
  const refuse = (reason: RefuseReason, userId: number | "?") => {
    const t = now(), k = `${reason}:${userId}`;
    if (t - hourStart >= REFUSAL_AUDIT_MS) {
      if (suppressed) audit(db, t, null, "app_auth_refused_suppressed", `n=${suppressed}`);
      hourStart = t; hourRows = 0; suppressed = 0;
      for (const [x, at] of refusedAt) if (t - at >= REFUSAL_AUDIT_MS) refusedAt.delete(x);
    }
    if (t - (refusedAt.get(k) ?? -Infinity) < REFUSAL_AUDIT_MS) return UNAUTHORIZED();
    const unsigned = reason === "malformed" || reason === "bad_hash";
    if (unsigned && hourRows >= REFUSAL_ROWS_PER_HOUR) { suppressed++; return UNAUTHORIZED(); }
    refusedAt.set(k, t);
    if (unsigned) hourRows++;
    audit(db, t, null, "app_auth_refused", `reason=${reason} user=${userId}`);
    return UNAUTHORIZED();
  };

  async function session(req: Request): Promise<Response> {
    let init: unknown;
    try {
      const buf = await req.arrayBuffer();
      if (buf.byteLength > INIT_MAX_BYTES) return refuse("malformed", "?");
      init = JSON.parse(new TextDecoder().decode(buf))?.init_data;
    } catch { return refuse("malformed", "?"); }
    if (typeof init !== "string") return refuse("malformed", "?");
    const t = now();
    const c = checkInitData(init, o.key, o.ownerId, t);
    if (!c.ok) return refuse(c.reason, c.userId);
    const token = createSession(db, c.hash, c.authDate, t);
    if (!token) return refuse("replay", c.userId);
    audit(db, t, null, "app_session_start", "", ACTOR);
    return apiJson({ token, expires_in: SESSION_MAX_MS / 1000, idle_timeout: SESSION_IDLE_MS / 1000 });
  }

  const pub = new URL(o.publicUrl), appOrigin = pub.origin, appPort = pub.port || "443";
  // Host is the public host, with the public port or with none (nginx's $host drops the port); never another port.
  const hostOk = (h: string) => { const m = /^([^:]+)(?::([0-9]+))?$/.exec(h.toLowerCase()); return !!m && m[1] === pub.hostname && (m[2] === undefined || m[2] === appPort); };

  const online = o.online ?? (() => false), startedAt = o.startedAt ?? now();
  const machineOut = ({ links, ...m }: MachineRow) => ({ name: m.name, online: !m.revoked_at && online(m.name), revoked: !!m.revoked_at, ...m, links: links ? links.split(",") : [] });
  const machines = (name?: string) => (db.query(MACHINES + (name ? " AND p.name=?3" : "") + " ORDER BY p.name").all(now() - DAY, now(), ...(name ? [name] : [])) as MachineRow[]).map(machineOut);
  const count = (sql: string, ...a: any[]) => (db.query(sql).get(...a) as { c: number }).c;

  function overview() {
    const t = now();
    const active = db.query("SELECT name FROM peers WHERE revoked_at IS NULL AND name<>'hub'").all() as { name: string }[];
    return {
      machines: { online: active.filter((p) => online(p.name)).length, total: active.length },
      approvals_pending: count("SELECT count(*) c FROM approvals WHERE verdict IS NULL AND expires_at>?", t),
      threads_active_24h: count("SELECT count(DISTINCT thread_id) c FROM messages WHERE created_at>?", t - DAY),
      owner_replies_pending: count("SELECT count(*) c FROM messages WHERE to_peer='hub' AND acked_at IS NULL"),
      notes: count("SELECT count(*) c FROM notes WHERE superseded_by IS NULL"),
      health: { ok: true, undelivered: count("SELECT count(*) c FROM messages WHERE delivered_at IS NULL AND to_peer<>'hub'") },
      approvals: (db.query("SELECT id, peer, tool_name, created_at, expires_at FROM approvals WHERE verdict IS NULL AND expires_at>? ORDER BY id LIMIT 3").all(t) as any[])
        .map((a) => ({ id: a.id, peer: a.peer, tool: flat(a.tool_name ?? "", 64), created_at: a.created_at, expires_at: a.expires_at })),
      threads: (db.query(THREADS + " ORDER BY coalesce(last_at, t.created_at) DESC, t.rowid DESC LIMIT 5").all() as ThreadRow[]).map(threadOut),
    };
  }

  function health() {
    const t = now();
    const q = db.query("SELECT count(*) c, min(created_at) oldest FROM messages WHERE delivered_at IS NULL AND to_peer<>'hub'").get() as { c: number; oldest: number | null };
    const verdicts = db.query("SELECT coalesce(verdict, CASE WHEN expires_at>?1 THEN 'pending' ELSE 'expired' END) v, count(*) c FROM approvals WHERE created_at>?2 GROUP BY v")
      .all(t, t - DAY) as { v: string; c: number }[];
    const pc = (p: string) => Object.values(db.query(`PRAGMA ${p}`).get() as Record<string, number>)[0]!;
    return { ok: true, started_at: startedAt, version: VERSION, db_bytes: pc("page_count") * pc("page_size"),
      undelivered: q.c, oldest_undelivered_at: q.oldest, telegram_last_poll_at: o.tgLastOk?.() ?? null,
      approvals_24h: Object.fromEntries(verdicts.map((x) => [flat(x.v, 32), x.c])),
      refusals_24h: count(`SELECT count(*) c FROM audit WHERE ts>? AND action IN (${REFUSALS.map(() => "?").join(",")})`, t - DAY, ...REFUSALS) };
  }

  function auditPage(cursor: number | null) {
    const rows = db.query("SELECT rowid r, ts, actor, peer, action, detail FROM audit WHERE (?1 IS NULL OR rowid<?1) ORDER BY rowid DESC LIMIT ?2").all(cursor, PAGE + 1) as any[];
    return page(rows, (x) => ({ id: x.r, ts: x.ts, actor: x.actor, peer: x.peer, action: x.action, detail: flat(x.detail ?? "", 200) }));
  }

  // has_secret per message, computed once: bodies never change after insert, and a thread view is polled every few seconds.
  const secretFlag = new Map<string, boolean>();
  const secretOf = (id: string, body: string | null) => {
    let v = secretFlag.get(id);
    if (v === undefined) { if (secretFlag.size >= 10_000) secretFlag.clear(); secretFlag.set(id, (v = hasSecret(body))); } // ponytail: crude cap, an LRU if it ever matters
    return v;
  };
  function threadView(id: string) {
    const t = db.query(THREADS + " WHERE t.id=?").get(id) as ThreadRow | null;
    if (!t) return null;
    // A thread is bounded by its turn limit; 200 rows is a backstop, the newest kept.
    const ms = db.query(`SELECT * FROM (SELECT rowid r, id, from_peer, to_peer, turn, created_at, delivered_at, acked_at, answered_at, body FROM messages
      WHERE thread_id=? ORDER BY created_at DESC, rowid DESC LIMIT 200) ORDER BY created_at, r`).all(id) as any[];
    return { thread: threadOut(t), messages: ms.map((m) => ({ id: m.id, from: m.from_peer, to: m.to_peer, turn: m.turn, created_at: m.created_at, delivered_at: m.delivered_at,
      acked_at: m.acked_at, answered_at: m.answered_at, bytes: Buffer.byteLength(m.body ?? ""), has_secret: secretOf(m.id, m.body) })) };
  }

  // Spec G: at most BODY_VIEWS_PER_MIN body views a minute per session (sliding window, in memory). Only a valid session
  // reaches it, so it cannot lock anyone out, and it touches no other endpoint.
  const views = new Map<string, number[]>();
  function viewBudget(th: string): number { // 0: allowed (and counted); else seconds to wait
    const t = now(), w = (views.get(th) ?? []).filter((x) => t - x < 60_000);
    if (views.size > 100) for (const [k, v] of views) if (!v.some((x) => t - x < 60_000)) views.delete(k);
    if (w.length >= BODY_VIEWS_PER_MIN) return views.set(th, w), Math.max(1, Math.ceil((w[0]! + 60_000 - t) / 1000));
    w.push(t); views.set(th, w);
    return 0;
  }

  // Tap-to-show (owner decision 3): one body, redacted; the view is audited (message id only) before the answer leaves.
  function body(id: string, th: string): Response {
    const m = ID.test(id) ? db.query("SELECT id, from_peer, to_peer, body FROM messages WHERE id=?").get(id) as { id: string; from_peer: string; to_peer: string; body: string } | null : null;
    if (!m) return NOT_FOUND();
    const wait = viewBudget(th);
    if (wait) return apiJson({ error: "slow_down" }, 429, { "retry-after": String(wait) });
    audit(db, now(), m.from_peer, "app_body_view", `id=${m.id}`, ACTOR);
    return apiJson({ id: m.id, from: m.from_peer, to: m.to_peer, ...shown(m.body ?? "") });
  }

  // Read routes: GET only, after the bearer check. GETs change nothing (the session's idle clock aside).
  function read(req: Request, url: URL, th: string): Response {
    const parts = url.pathname.slice("/v1/app/".length).split("/");
    const cursor = cursorOf(url);
    if (cursor === false) return BAD();
    const [a, b] = parts;
    if (parts.length === 1 && a === "overview") return getJson(req, overview());
    if (parts.length === 1 && a === "health") return getJson(req, health());
    if (parts.length === 1 && a === "audit") return getJson(req, auditPage(cursor));
    if (parts.length === 1 && a === "machines") return getJson(req, { items: machines() });
    if (parts.length === 1 && a === "threads") {
      const peer = url.searchParams.get("peer");
      if (peer !== null && !NAME.test(peer)) return BAD();
      return getJson(req, page(db.query(THREADS + " WHERE (?1 IS NULL OR t.a=?1 OR t.b=?1) AND (?2 IS NULL OR t.rowid<?2) ORDER BY t.rowid DESC LIMIT ?3").all(peer, cursor, PAGE + 1) as ThreadRow[], threadOut));
    }
    if (parts.length === 2 && a === "threads") { const v = ID.test(b!) ? threadView(b!) : null; return v ? getJson(req, v) : NOT_FOUND(); }
    if (parts.length === 3 && a === "messages" && parts[2] === "body") return body(b!, th);
    if (parts.length === 1 && a === "notes") {
      const kind = url.searchParams.get("kind");
      if (kind !== null && !KIND.test(kind)) return BAD();
      return getJson(req, page(db.query(NOTES + " WHERE (?1 IS NULL OR kind=?1) AND (?2 IS NULL OR id<?2) ORDER BY id DESC LIMIT ?3").all(kind, cursor, PAGE + 1) as NoteRow[], noteOut));
    }
    if (parts.length === 2 && a === "notes") {
      const n = NOTE_ID.test(b!) ? db.query(NOTES + " WHERE id=?").get(Number(b)) as NoteRow | null : null;
      return n ? getJson(req, { ...noteOut(n), ...shown(n.body ?? "") }) : NOT_FOUND();
    }
    if (parts.length === 2 && a === "machines") {
      const m = NAME.test(b!) && b !== "hub" ? machines(b) : [];
      return m.length ? getJson(req, m[0]) : NOT_FOUND();
    }
    return NOT_FOUND();
  }

  /** A response for /app/* and /v1/app/*, or null: the caller's plain 404 (wrong host, unknown file). */
  async function handle(req: Request): Promise<Response | null> {
    // Canonical host only: the alias (and any other Host) gets the same 404 as a hub without the Mini App.
    if (!hostOk(req.headers.get("host") ?? "")) return null;
    const url = new URL(req.url), path = url.pathname;
    if (path.startsWith("/app/")) { // static, from a fixed map: never a directory listing, never a file outside it
      const f = req.method === "GET" ? STATIC[path] : undefined;
      return f ? new Response(f.body, { headers: { ...PAGE_HEADERS, "content-type": f.type, "cache-control": f.cache } }) : null;
    }
    // B3, before anything else under /v1/app/: one origin, no CORS, no cross-site writes.
    const origin = req.headers.get("origin"), site = req.headers.get("sec-fetch-site");
    if (req.method === "OPTIONS" || (origin !== null && origin !== appOrigin) || (site !== null && site !== "same-origin")) return FORBIDDEN();
    if (req.method !== "GET" && (origin !== appOrigin || !isJson(req.headers.get("content-type")))) return FORBIDDEN();
    if (path === "/v1/app/session" && req.method === "POST") return session(req);
    const th = authSession(db, req, now());
    if (!th) return UNAUTHORIZED();
    if (path === "/v1/app/session" && req.method === "DELETE") {
      db.query("DELETE FROM app_sessions WHERE token_hash=?").run(th);
      audit(db, now(), null, "app_session_end", "", ACTOR);
      return apiJson({ ok: true });
    }
    if (path === "/v1/app/sessions" && req.method === "DELETE") {
      db.query("DELETE FROM app_sessions").run();
      audit(db, now(), null, "app_sessions_end_all", "", ACTOR);
      return apiJson({ ok: true });
    }
    if (req.method === "GET") return read(req, url, th);
    return NOT_FOUND();
  }
  return { handle };
}
