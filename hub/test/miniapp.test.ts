// Mini App initData check. Every fixture here is SYNTHETIC: signed locally with a made-up bot token by the documented
// algorithm (secret = HMAC_SHA256("WebAppData", bot token); hash = hex HMAC_SHA256(secret, sorted "k=v" lines)). The goldens
// were computed once outside this code (python hmac) and pinned, so the test does not only agree with itself. A golden
// captured from a real Telegram client (test-environment bot) is a later owner step (spec Phase 1 task 4); until then the
// `signature`-in-check-string question and URL decoding of real initData are proven only against our reading of the docs.
import { test, expect } from "bun:test";
import { openDb } from "../src/db";
import { checkInitData, consumeInitData, initDataKey, signInitData, INIT_MAX_AGE_S } from "../src/miniapp";

const BOT = "123456:synthetic-test-token-not-real"; // not a real token (and not token-shaped for the export scan)
const OWNER = 424242;
const KEY = initDataKey(BOT);
const AUTH = 1765000000;
const NOW = AUTH * 1000 + 5_000;
const USER = '{"id":424242,"first_name":"Owner","username":"owner_test","language_code":"en"}';
const FIELDS = { auth_date: String(AUTH), query_id: "AAHsyntheticQuery", user: USER };
const GOLDEN = "9f37c58b8989fd6c833f3538188bfed1382085c12486c7c3223cde31e3485946"; // python hmac over FIELDS
const GOLDEN_SIG = "c3189c7e17c7dc9e6ed16f8bc77e5109bb92387a58ac55afe7045c15ae381f14"; // FIELDS + signature
const enc = (o: Record<string, string>) => new URLSearchParams(o).toString();
const check = (raw: string, now = NOW, owner = OWNER) => checkInitData(raw, KEY, owner, now);

test("golden: the WebAppData key and the hash match an independent computation", () => {
  expect(KEY.toString("hex")).toBe("7283f1784259213935cea79990f0fb38415a9711cc08d1a4e9cdd002bbedfc5f");
  expect(new URLSearchParams(signInitData(FIELDS, BOT)).get("hash")).toBe(GOLDEN);
  expect(check(enc({ ...FIELDS, hash: GOLDEN }))).toEqual({ ok: true, userId: OWNER, authDate: AUTH, hash: GOLDEN });
});

test("golden: signature is part of the check-string (docs summary; a real capture settles it)", () => {
  const f = { ...FIELDS, signature: "c3ludGhldGljLXNpZ25hdHVyZQ" };
  expect(new URLSearchParams(signInitData(f, BOT)).get("hash")).toBe(GOLDEN_SIG);
  expect(check(enc({ ...f, hash: GOLDEN_SIG })).ok).toBe(true);
  expect(check(enc({ ...f, hash: GOLDEN }))).toMatchObject({ ok: false, reason: "bad_hash" });
});

test("reordered fields still pass; percent-encoding is decoded before the check", () => {
  expect(check(`hash=${GOLDEN}&user=${encodeURIComponent(USER)}&query_id=AAHsyntheticQuery&auth_date=${AUTH}`).ok).toBe(true);
});

test("wrong hash, a flipped byte in user, uppercase hex or a short hash: bad_hash / malformed, claimed id kept", () => {
  expect(check(enc({ ...FIELDS, hash: "0".repeat(64) }))).toEqual({ ok: false, reason: "bad_hash", userId: OWNER });
  expect(check(enc({ ...FIELDS, user: USER.replace("Owner", "Owndr"), hash: GOLDEN }))).toMatchObject({ ok: false, reason: "bad_hash" });
  expect(check(enc({ ...FIELDS, hash: GOLDEN.toUpperCase() }))).toMatchObject({ ok: false, reason: "malformed" });
  expect(check(enc({ ...FIELDS, hash: GOLDEN.slice(2) }))).toMatchObject({ ok: false, reason: "malformed" });
});

test("duplicate key, missing hash / auth_date / user, junk: malformed", () => {
  const raw = signInitData(FIELDS, BOT);
  expect(check(raw + "&query_id=again")).toMatchObject({ ok: false, reason: "malformed" });
  expect(check(raw + "&hash=" + GOLDEN)).toMatchObject({ ok: false, reason: "malformed" });
  for (const k of ["hash", "auth_date", "user"]) {
    const p = new URLSearchParams(raw); p.delete(k);
    expect(check(p.toString())).toMatchObject({ ok: false, reason: "malformed" });
  }
  for (const junk of ["", "x", "%zz", "hash=&user=&auth_date="]) expect(check(junk)).toMatchObject({ ok: false, reason: "malformed" });
  expect(check(signInitData({ ...FIELDS, auth_date: "1765000000.5" }, BOT))).toMatchObject({ ok: false, reason: "malformed" });
  expect(check(signInitData({ ...FIELDS, user: "not json" }, BOT))).toMatchObject({ ok: false, reason: "malformed", userId: "?" });
});

test("over 4096 bytes is refused before any parse", () => {
  const big = signInitData({ ...FIELDS, start_param: "a".repeat(4096) }, BOT);
  expect(big.length).toBeGreaterThan(4096);
  expect(check(big)).toEqual({ ok: false, reason: "malformed", userId: "?" });
});

test("freshness: 300 s old passes, 301 s is stale; 30 s ahead passes, 31 s is future", () => {
  const raw = signInitData(FIELDS, BOT);
  expect(INIT_MAX_AGE_S).toBe(300);
  expect(check(raw, (AUTH + 300) * 1000).ok).toBe(true);
  expect(check(raw, (AUTH + 301) * 1000)).toMatchObject({ ok: false, reason: "stale" });
  expect(check(raw, (AUTH - 30) * 1000).ok).toBe(true);
  expect(check(raw, (AUTH - 31) * 1000)).toMatchObject({ ok: false, reason: "future" });
});

test("owner check: another user id, a string id, a fractional id or no id is not_owner (validly signed)", () => {
  expect(check(signInitData({ ...FIELDS, user: '{"id":777}' }, BOT))).toEqual({ ok: false, reason: "not_owner", userId: 777 });
  expect(check(signInitData({ ...FIELDS, user: '{"id":"424242"}' }, BOT))).toEqual({ ok: false, reason: "not_owner", userId: "?" });
  expect(check(signInitData({ ...FIELDS, user: '{"id":424242.5}' }, BOT))).toEqual({ ok: false, reason: "not_owner", userId: "?" });
  expect(check(signInitData({ ...FIELDS, user: '{"first_name":"x"}' }, BOT))).toMatchObject({ ok: false, reason: "not_owner" });
  expect(check(signInitData(FIELDS, BOT), NOW, 1)).toMatchObject({ ok: false, reason: "not_owner", userId: OWNER });
});

test("a different bot token's signature never passes", () => {
  expect(check(signInitData(FIELDS, "654321:other-synthetic-token"))).toMatchObject({ ok: false, reason: "bad_hash" });
});

test("app_seen: one initData is consumed once; rows expire 330 s after auth_date", () => {
  const db = openDb(":memory:");
  expect(consumeInitData(db, GOLDEN, AUTH)).toBe(true);
  expect(consumeInitData(db, GOLDEN, AUTH)).toBe(false);
  const row = db.query("SELECT hash_hash, expires_at FROM app_seen").get() as { hash_hash: string; expires_at: number };
  expect(row.hash_hash).not.toBe(GOLDEN); // stored hashed
  expect(row.expires_at).toBe((AUTH + 330) * 1000);
});

// ---- sessions (B1 step 6, B2) ----
import { authSession, createMiniApp, purgeApp, SESSION_IDLE_MS, SESSION_MAX_MS, MAX_SESSIONS } from "../src/miniapp";

const PUBLIC = "https://hub.example.test";
const mkApp = (t0 = NOW) => {
  const db = openDb(":memory:");
  const clock = { t: t0 };
  const app = createMiniApp({ db, now: () => clock.t, key: KEY, ownerId: OWNER, publicUrl: PUBLIC });
  return { db, clock, app };
};
const req = (method: string, path: string, init: { body?: string; token?: string; headers?: Record<string, string> } = {}) =>
  new Request(`http://127.0.0.1${path}`, { method, body: init.body, headers: { host: "hub.example.test", ...(method !== "GET" && { origin: PUBLIC, "content-type": "application/json" }),
    ...(init.token && { authorization: `Bearer ${init.token}` }), ...init.headers } });
const fresh = (t: number, extra: Record<string, string> = {}) => signInitData({ ...FIELDS, auth_date: String(Math.floor(t / 1000)), ...extra }, BOT);
const login = async (app: ReturnType<typeof mkApp>["app"], init: string) => (await app.handle(req("POST", "/v1/app/session", { body: JSON.stringify({ init_data: init }) })))!;

test("session: valid initData mints one opaque token (stored hashed); the same initData again is a uniform 401", async () => {
  const { db, app, clock } = mkApp();
  const init = fresh(clock.t);
  const r = await login(app, init);
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  const j = (await r.json()) as { token: string; expires_in: number; idle_timeout: number };
  expect(j.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(j).toMatchObject({ expires_in: SESSION_MAX_MS / 1000, idle_timeout: SESSION_IDLE_MS / 1000 });
  const rows = db.query("SELECT token_hash FROM app_sessions").all() as { token_hash: string }[];
  expect(rows.length).toBe(1);
  expect(rows[0]!.token_hash).not.toBe(j.token);
  expect(authSession(db, req("GET", "/x", { token: j.token }), clock.t)).toBe(rows[0]!.token_hash);
  const again = await login(app, init);
  expect(again.status).toBe(401);
  expect(await again.text()).toBe('{"error":"unauthorized"}');
});

test("every refusal is the same 401 bytes; one app_auth_refused row per reason per hour, never the initData", async () => {
  const { db, app, clock } = mkApp();
  const bodies = new Set<string>();
  const good = fresh(clock.t);
  const tries = [
    "not json", JSON.stringify({}), JSON.stringify({ init_data: 5 }), JSON.stringify({ init_data: "x".repeat(4097) }),
    JSON.stringify({ init_data: good.replace(/hash=[0-9a-f]{4}/, "hash=0000") }),
    JSON.stringify({ init_data: fresh(clock.t, { user: '{"id":777}' }) }),
    JSON.stringify({ init_data: fresh(clock.t - 301_000) }),
    JSON.stringify({ init_data: fresh(clock.t - 302_000) }),
  ];
  for (const body of tries) {
    const r = (await app.handle(req("POST", "/v1/app/session", { body })))!;
    expect(r.status).toBe(401);
    bodies.add(await r.text());
  }
  expect([...bodies]).toEqual(['{"error":"unauthorized"}']);
  const rows = () => db.query("SELECT detail FROM audit WHERE action='app_auth_refused' ORDER BY rowid").all().map((r: any) => r.detail);
  expect(rows()).toEqual(["reason=malformed user=?", "reason=bad_hash user=424242", "reason=not_owner user=777", "reason=stale user=424242"]);
  clock.t += 3_600_000;
  await login(app, "junk");
  expect(rows().length).toBe(5);
  const all = JSON.stringify(db.query("SELECT * FROM audit").all());
  expect(all).not.toContain(new URLSearchParams(good).get("hash")!.slice(4));
  expect(all).not.toContain("query_id");
});

test("idle timeout 15 min slides with use; absolute 4 h; an expired token stays dead", async () => {
  const { db, app, clock } = mkApp();
  const t0 = clock.t;
  const { token } = (await (await login(app, fresh(clock.t))).json()) as { token: string };
  const ok = () => authSession(db, req("GET", "/x", { token }), clock.t) !== null;
  while (clock.t + SESSION_IDLE_MS - 1000 < t0 + SESSION_MAX_MS) { clock.t += SESSION_IDLE_MS - 1000; expect(ok()).toBe(true); }
  clock.t = t0 + SESSION_MAX_MS; // used a moment ago, but 4 h old
  expect(ok()).toBe(false);
  expect(db.query("SELECT count(*) c FROM app_sessions").get()).toEqual({ c: 0 });
  const b = (await (await login(app, fresh(clock.t))).json()) as { token: string };
  clock.t += SESSION_IDLE_MS; // idle exactly 15 min
  expect(authSession(db, req("GET", "/x", { token: b.token }), clock.t)).toBeNull();
  clock.t -= 1; // never revived
  expect(authSession(db, req("GET", "/x", { token: b.token }), clock.t)).toBeNull();
});

test("bearer parsing: no header, other schemes, junk tokens and a token in the query are refused", async () => {
  const { db, app, clock } = mkApp();
  const { token } = (await (await login(app, fresh(clock.t))).json()) as { token: string };
  for (const h of [{}, { authorization: `Basic ${token}` }, { authorization: `Bearer  ${token}` }, { authorization: "Bearer x" }, { authorization: `bearer ${token}` }])
    expect(authSession(db, new Request(`http://h/x?token=${token}`, { headers: h }), clock.t)).toBeNull();
});

test(`at most ${MAX_SESSIONS} live sessions: the 6th ends the oldest`, async () => {
  const { db, app, clock } = mkApp();
  const toks: string[] = [];
  for (let i = 0; i < MAX_SESSIONS + 1; i++) {
    clock.t += 1000;
    toks.push(((await (await login(app, fresh(clock.t, { query_id: `q${i}` }))).json()) as { token: string }).token);
  }
  const live = toks.map((t) => authSession(db, req("GET", "/x", { token: t }), clock.t) !== null);
  expect(live).toEqual([false, true, true, true, true, true]);
});

test("DELETE session ends this one; DELETE sessions ends all; both need the bearer", async () => {
  const { db, app, clock } = mkApp();
  const a = ((await (await login(app, fresh(clock.t, { query_id: "a" }))).json()) as { token: string }).token;
  const b = ((await (await login(app, fresh(clock.t, { query_id: "b" }))).json()) as { token: string }).token;
  const c = ((await (await login(app, fresh(clock.t, { query_id: "c" }))).json()) as { token: string }).token;
  expect((await app.handle(req("DELETE", "/v1/app/session")))!.status).toBe(401);
  expect((await app.handle(req("DELETE", "/v1/app/session", { token: a })))!.status).toBe(200);
  const live = (t: string) => authSession(db, req("GET", "/x", { token: t }), clock.t) !== null;
  expect([live(a), live(b), live(c)]).toEqual([false, true, true]);
  expect((await app.handle(req("DELETE", "/v1/app/sessions", { token: a })))!.status).toBe(401);
  expect((await app.handle(req("DELETE", "/v1/app/sessions", { token: b })))!.status).toBe(200);
  expect([live(b), live(c)]).toEqual([false, false]);
  expect(db.query("SELECT action, actor FROM audit WHERE action LIKE 'app_session%' ORDER BY rowid").all()).toEqual([
    { action: "app_session_start", actor: "owner-miniapp" }, { action: "app_session_start", actor: "owner-miniapp" },
    { action: "app_session_start", actor: "owner-miniapp" }, { action: "app_session_end", actor: "owner-miniapp" },
    { action: "app_sessions_end_all", actor: "owner-miniapp" }]);
});

test("purgeApp drops expired app_seen rows and dead sessions only", async () => {
  const { db, app, clock } = mkApp();
  await login(app, fresh(clock.t));
  expect(db.query("SELECT count(*) c FROM app_seen").get()).toEqual({ c: 1 });
  purgeApp(db, clock.t);
  expect(db.query("SELECT (SELECT count(*) FROM app_seen) + (SELECT count(*) FROM app_sessions) c").get()).toEqual({ c: 2 });
  purgeApp(db, clock.t + SESSION_IDLE_MS + 1);
  expect(db.query("SELECT (SELECT count(*) FROM app_seen) + (SELECT count(*) FROM app_sessions) c").get()).toEqual({ c: 0 });
  db.query("INSERT INTO audit(ts,action,detail) VALUES(?,'app_auth_refused','reason=x'),(?,'app_auth_refused','reason=y'),(?,'app_session_start','')").run(clock.t - 8 * 86_400_000, clock.t, clock.t - 8 * 86_400_000);
  purgeApp(db, clock.t);
  expect(db.query("SELECT detail FROM audit WHERE action='app_auth_refused'").all()).toEqual([{ detail: "reason=y" }]);
  expect(db.query("SELECT count(*) c FROM audit WHERE action='app_session_start'").get()).toEqual({ c: 2 }); // owner rows are kept
});

test("M4: the refusal throttle is per reason and claimed id, so junk cannot hide another sender's refusal", async () => {
  const { db, app, clock } = mkApp();
  const n = () => (db.query("SELECT count(*) c FROM audit WHERE action='app_auth_refused'").get() as { c: number }).c;
  for (let i = 0; i < 5; i++) await login(app, "junk"); // malformed, user=?
  expect(n()).toBe(1);
  await login(app, fresh(clock.t, { user: '{"id":777}' }));
  await login(app, fresh(clock.t, { user: '{"id":778}' }));
  await login(app, fresh(clock.t, { user: '{"id":778}' }));
  expect(n()).toBe(3);
  for (let i = 0; i < 400; i++) await login(app, fresh(clock.t, { user: `{"id":${1000 + i}}` }));
  expect(n()).toBe(403); // not_owner needs a Telegram-signed string: never capped (R-M1; the cap is tested there)
  clock.t += 3_600_000;
  await login(app, fresh(clock.t, { user: '{"id":777}' }));
  expect(n()).toBe(404);
});

test("R-M1: the 200/h cap applies only to refusals that never passed the HMAC; HMAC-verified refusals are always logged; one summary row an hour", async () => {
  const { db, app, clock } = mkApp();
  const rows = (a = "app_auth_refused") => (db.query("SELECT count(*) c FROM audit WHERE action=?").get(a) as { c: number }).c;
  const bad = (id: number) => fresh(clock.t, { user: `{"id":${id}}` }).replace(/hash=[0-9a-f]{4}/, "hash=0000");
  for (let i = 0; i < 300; i++) await login(app, bad(5000 + i)); // bad_hash, 300 claimed ids
  expect(rows()).toBe(200);
  await login(app, fresh(clock.t, { user: '{"id":777}' })); // not_owner: HMAC-verified
  const stolen = fresh(clock.t);
  expect((await login(app, stolen)).status).toBe(200);
  await login(app, stolen); // replay of the owner's string
  await login(app, fresh(clock.t - 400_000)); // stale owner string
  expect(rows()).toBe(203);
  expect(db.query("SELECT detail FROM audit WHERE action='app_auth_refused' ORDER BY rowid DESC LIMIT 3").all().map((r: any) => r.detail))
    .toEqual(["reason=stale user=424242", "reason=replay user=424242", "reason=not_owner user=777"]);
  await login(app, stolen); // the same replay again within the hour: deduped
  expect(rows()).toBe(203);
  clock.t += 3_600_000;
  await login(app, "junk");
  expect(db.query("SELECT detail FROM audit WHERE action='app_auth_refused_suppressed'").all()).toEqual([{ detail: "n=100" }]);
  expect(rows()).toBe(204);
});
