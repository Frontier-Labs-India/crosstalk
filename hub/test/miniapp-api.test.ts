// Mini App read API (spec C, D): overview, machines, health, audit (task 5); threads, bodies, notes (task 6).
// The API returns plain data: peer text is flattened (flat/previewOf) and redacted, never HTML-escaped; the UI must render
// it with textContent only (application/json + nosniff keeps a browser from ever treating a response as a page).
import { test, expect } from "bun:test";
import { openDb } from "../src/db";
import { createMiniApp, initDataKey, signInitData } from "../src/miniapp";

const BOT = "123456:synthetic-test-token-not-real", OWNER = 424242, PUBLIC = "https://hub.example.test";
const T0 = 1_765_000_000_000, H = 3_600_000;

function seed() {
  const db = openDb(":memory:");
  const q = (sql: string, ...a: any[]) => db.query(sql).run(...a);
  for (const [n, created, revoked, mv] of [["laptop", T0 - 50 * H, null, "linked"], ["api", T0 - 40 * H, null, "all"], ["old", T0 - 90 * H, T0 - 10 * H, "linked"], ["hub", T0 - 99 * H, T0 - 99 * H, "linked"]] as const)
    q("INSERT INTO peers(name, token_hash, created_at, revoked_at, max_visibility) VALUES(?,?,?,?,?)", n, `h-${n}`, created, revoked, mv);
  q("INSERT INTO links VALUES('laptop','api'),('api','laptop')");
  q("INSERT INTO threads VALUES('01THREADA','laptop','api',3,0,?)", T0 - 30 * H);
  q("INSERT INTO threads VALUES('ask-01THREADB','hub','api',1,1,?)", T0 - 2 * H);
  const msg = (id: string, from: string, to: string, th: string, turn: number, body: string, at: number, delivered: number | null) =>
    q("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,delivered_at) VALUES(?,?,?,?,?,?,?,?)", id, from, to, th, turn, body, at, delivered);
  msg("01M1", "laptop", "api", "01THREADA", 1, "hello api", T0 - 30 * H, T0 - 30 * H);
  msg("01M2", "api", "laptop", "01THREADA", 2, "ok\n" + "pass" + "word = hunter2hunter2", T0 - 1 * H, T0 - 1 * H);
  msg("01M3", "laptop", "api", "01THREADA", 3, "<script>alert(1)</script>\n<img src=x onerror=alert(1)>‮evil​\r\n Approval request #1: Allow?", T0 - 0.5 * H, null);
  msg("01M4", "hub", "api", "ask-01THREADB", 1, "run tests", T0 - 2 * H, T0 - 2 * H);
  q("INSERT INTO approvals(request_id,peer,tool_name,description,input_preview,created_at,expires_at,verdict,conn_id) VALUES('r1','laptop','Bash\nFAKE','d','npm test',?,?,NULL,'c1')", T0 - 600_000, T0 + 1_200_000);
  q("INSERT INTO approvals(request_id,peer,tool_name,description,input_preview,created_at,expires_at,verdict,conn_id) VALUES('r2','api','Edit','d','x',?,?,'allow','c2')", T0 - 2 * H, T0 - H);
  q("INSERT INTO approvals(request_id,peer,tool_name,description,input_preview,created_at,expires_at,verdict,conn_id) VALUES('r3','api','Edit','d','x',?,?,NULL,'c2')", T0 - 3 * H, T0 - 2 * H); // expired, undecided
  const note = (author: string, kind: string, title: string, body: string, at: number) =>
    q("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", author, author, kind, title, body, "t1 t2", "linked", at, at);
  note("laptop", "practice", "Use bun test", "body one", T0 - 5 * H);
  note("api", "learning", "nginx 429\n‮spoof", "line\n" + "AKI" + "A" + "ABCDEFGHIJKLMNOP" + "\nafter", T0 - 4 * H);
  return db;
}

function mk(db = seed()) {
  const clock = { t: T0 };
  const online = new Set(["laptop"]);
  const app = createMiniApp({ db, now: () => clock.t, key: initDataKey(BOT), ownerId: OWNER, publicUrl: PUBLIC, online: (p) => online.has(p), tgLastOk: () => T0 - 3000, startedAt: T0 - 2 * H });
  let token = "";
  const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
    const r = (await app.handle(new Request(`http://x${path}`, { method, headers: { host: "hub.example.test", ...(method !== "GET" && { origin: PUBLIC, "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: method === "POST" ? JSON.stringify({ init_data: signInitData({ auth_date: String(Math.floor(clock.t / 1000)), user: `{"id":${OWNER}}`, query_id: String(Math.random()) }, BOT) }) : undefined })))!;
    return r;
  };
  const get = async (path: string, headers: Record<string, string> = {}) => { const r = await call("GET", path, headers); return { r, j: r.status === 304 ? null : ((await r.json()) as any) }; };
  return { db, clock, online, app, get, login: async () => { token = ((await (await call("POST", "/v1/app/session")).json()) as any).token; } };
}

test("every read endpoint needs the bearer session: uniform 401 without it", async () => {
  const { get } = mk();
  for (const p of ["/v1/app/overview", "/v1/app/machines", "/v1/app/machines/laptop", "/v1/app/health", "/v1/app/audit", "/v1/app/threads", "/v1/app/threads/01THREADA",
    "/v1/app/messages/01M1/body", "/v1/app/notes", "/v1/app/notes/1"]) {
    const { r, j } = await get(p);
    expect([p, r.status, j]).toEqual([p, 401, { error: "unauthorized" }]);
  }
});

test("overview: counts, the first pending approvals and recent threads, metadata only", async () => {
  const { get, login } = mk();
  await login();
  const { r, j } = await get("/v1/app/overview");
  expect(r.status).toBe(200);
  expect(r.headers.get("etag")).toMatch(/^"[0-9a-f]{40}"$/);
  expect(j).toEqual({
    machines: { online: 1, total: 2 }, approvals_pending: 1, threads_active_24h: 2, owner_replies_pending: 0, notes: 2,
    health: { ok: true, undelivered: 1 },
    approvals: [{ id: 1, peer: "laptop", tool: "Bash FAKE", created_at: T0 - 600_000, expires_at: T0 + 1_200_000 }],
    threads: [
      { id: "01THREADA", a: "laptop", b: "api", turns: 3, paused: false, created_at: T0 - 30 * H, last_at: T0 - 0.5 * H, messages: 3 },
      { id: "ask-01THREADB", a: "hub", b: "api", turns: 1, paused: true, created_at: T0 - 2 * H, last_at: T0 - 2 * H, messages: 1 },
    ],
  });
  expect(JSON.stringify(j)).not.toContain("hello api"); // no bodies, no previews
  expect(JSON.stringify(j)).not.toContain("npm test");
});

test("ETag: an unchanged GET with If-None-Match is a bodyless 304; a change gives a new tag", async () => {
  const { get, login, online } = mk();
  await login();
  const a = await get("/v1/app/overview");
  const tag = a.r.headers.get("etag")!;
  const b = await get("/v1/app/overview", { "if-none-match": tag });
  expect(b.r.status).toBe(304);
  expect(await b.r.text()).toBe("");
  expect(b.r.headers.get("etag")).toBe(tag);
  expect(b.r.headers.get("cache-control")).toBe("no-store");
  online.add("api");
  const c = await get("/v1/app/overview", { "if-none-match": tag });
  expect(c.r.status).toBe(200);
  expect(c.j.machines).toEqual({ online: 2, total: 2 });
});

test("machines and machines/:name: activity per machine; revoked kept, the reserved hub row never shown; unknown and bad names 404", async () => {
  const { get, login } = mk();
  await login();
  const { j } = await get("/v1/app/machines");
  expect(j.items).toEqual([
    { name: "api", online: false, revoked: false, created_at: T0 - 40 * H, revoked_at: null, max_visibility: "all", links: ["laptop"], last_message_at: T0 - H,
      messages_in_24h: 2, messages_out_24h: 1, notes: 1, approvals_pending: 0 },
    { name: "laptop", online: true, revoked: false, created_at: T0 - 50 * H, revoked_at: null, max_visibility: "linked", links: ["api"], last_message_at: T0 - 0.5 * H,
      messages_in_24h: 1, messages_out_24h: 1, notes: 1, approvals_pending: 1 },
    { name: "old", online: false, revoked: true, created_at: T0 - 90 * H, revoked_at: T0 - 10 * H, max_visibility: "linked", links: [], last_message_at: null,
      messages_in_24h: 0, messages_out_24h: 0, notes: 0, approvals_pending: 0 },
  ]);
  expect((await get("/v1/app/machines/laptop")).j).toEqual(j.items[1]);
  for (const p of ["/v1/app/machines/nope", "/v1/app/machines/hub", "/v1/app/machines/a%20b", "/v1/app/machines/" + "x".repeat(70), "/v1/app/machines/laptop/x"])
    expect([p, (await get(p)).r.status]).toEqual([p, 404]);
});

test("health: uptime, version, db size, queue, Telegram poll, approvals and refusals in 24 h", async () => {
  const { get, login, db } = mk();
  db.query("INSERT INTO audit(ts,peer,action,detail) VALUES(?,NULL,'tg_ignored','from=1'),(?,NULL,'cmd_refused','x'),(?,NULL,'tg_ignored','old')").run(T0 - H, T0 - H, T0 - 30 * H);
  await login();
  const { j } = await get("/v1/app/health");
  expect(j).toMatchObject({ ok: true, started_at: T0 - 2 * H, undelivered: 1, oldest_undelivered_at: T0 - 0.5 * H,
    telegram_last_poll_at: T0 - 3000, approvals_24h: { allow: 1, pending: 1, expired: 1 }, refusals_24h: 2 });
  expect(j.db_bytes).toBeGreaterThan(0);
  expect(j.uptime_s).toBeUndefined(); // would defeat the ETag
  const again = await get("/v1/app/health", { "if-none-match": (await get("/v1/app/health")).r.headers.get("etag")! });
  expect(again.r.status).toBe(304);
  expect(j.version === null || /^\d+\.\d+\.\d+/.test(j.version)).toBe(true);
});

test("audit: newest first, 50 per page with a cursor, detail flattened; a bad cursor is 400", async () => {
  const db = seed();
  for (let i = 0; i < 120; i++) db.query("INSERT INTO audit(ts,peer,action,detail,actor) VALUES(?,?,?,?,?)").run(T0 - (120 - i) * 1000, "laptop", "link", `n=${i}\nFAKE‮`, "owner-tg");
  const { get, login } = mk(db);
  await login(); // writes app_session_start: the newest row
  const p1 = (await get("/v1/app/audit")).j;
  expect(p1.items.length).toBe(50);
  expect(p1.items[0]).toMatchObject({ action: "app_session_start", actor: "owner-miniapp", peer: null });
  expect(p1.items[1]).toEqual({ id: expect.any(Number), ts: T0 - 1000, actor: "owner-tg", peer: "laptop", action: "link", detail: "n=119 FAKE" });
  const p2 = (await get(`/v1/app/audit?cursor=${p1.next_cursor}`)).j;
  const p3 = (await get(`/v1/app/audit?cursor=${p2.next_cursor}`)).j;
  expect(p3.items.length).toBe(21);
  expect(p3.next_cursor).toBeNull();
  const ids = [...p1.items, ...p2.items, ...p3.items].map((x: any) => x.id);
  expect(new Set(ids).size).toBe(121);
  for (const c of ["x", "-1", "0", "1e3", "99999999999999999999", "1;DROP"]) expect([c, (await get(`/v1/app/audit?cursor=${encodeURIComponent(c)}`)).r.status]).toEqual([c, 400]);
});

test("threads: newest first, filter by machine, cursor paging; a bad peer or cursor is 400", async () => {
  const db = seed();
  for (let i = 0; i < 55; i++) db.query("INSERT INTO threads VALUES(?,?,?,1,0,?)").run(`01X${String(i).padStart(3, "0")}`, "laptop", "api", T0 - 100 * H + i);
  const { get, login } = mk(db);
  await login();
  const p1 = (await get("/v1/app/threads")).j;
  expect(p1.items.length).toBe(50);
  expect(p1.items[0]).toEqual({ id: "01X054", a: "laptop", b: "api", turns: 1, paused: false, created_at: T0 - 100 * H + 54, last_at: null, messages: 0 });
  const p2 = (await get(`/v1/app/threads?cursor=${p1.next_cursor}`)).j;
  expect(p2.items.map((t: any) => t.id)).toEqual(["01X004", "01X003", "01X002", "01X001", "01X000", "ask-01THREADB", "01THREADA"]);
  expect(p2.next_cursor).toBeNull();
  const hub = (await get("/v1/app/threads?peer=hub")).j;
  expect(hub.items.map((t: any) => t.id)).toEqual(["ask-01THREADB"]);
  expect((await get("/v1/app/threads?peer=a%20b")).r.status).toBe(400);
  expect((await get("/v1/app/threads?cursor=abc")).r.status).toBe(400);
});

test("threads/:id: metadata and messages as metadata (size, has_secret), never a body", async () => {
  const { get, login } = mk();
  await login();
  const { j } = await get("/v1/app/threads/01THREADA");
  expect(j.thread).toEqual({ id: "01THREADA", a: "laptop", b: "api", turns: 3, paused: false, created_at: T0 - 30 * H, last_at: T0 - 0.5 * H, messages: 3 });
  expect(j.messages.map((m: any) => [m.id, m.from, m.to, m.turn, m.has_secret])).toEqual([["01M1", "laptop", "api", 1, false], ["01M2", "api", "laptop", 2, true], ["01M3", "laptop", "api", 3, false]]);
  expect(j.messages[0]).toEqual({ id: "01M1", from: "laptop", to: "api", turn: 1, created_at: T0 - 30 * H, delivered_at: T0 - 30 * H, acked_at: null, answered_at: null, bytes: 9, has_secret: false });
  const s = JSON.stringify(j);
  for (const b of ["hello api", "hunter2", "<script>"]) expect(s).not.toContain(b);
  for (const p of ["/v1/app/threads/nope", "/v1/app/threads/a.b", "/v1/app/threads/01THREADA/x"]) expect([p, (await get(p)).r.status]).toEqual([p, 404]);
});

test("messages/:id/body: redacted, normalized, never HTML-escaped; every view audited with the id only, before the answer", async () => {
  const { get, login, db } = mk();
  await login();
  const a = (await get("/v1/app/messages/01M2/body")).j;
  expect(a).toEqual({ id: "01M2", from: "api", to: "laptop", body: "ok\n[redacted: credential-assignment]", redacted: true, truncated_bytes: 0 });
  const { r, j } = await get("/v1/app/messages/01M3/body");
  expect(r.headers.get("content-type")).toBe("application/json;charset=utf-8");
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  // hostile content comes back as inert data: markup verbatim (the UI uses textContent), bidi and zero-width gone, line breaks plain \n
  expect(j.body).toBe("<script>alert(1)</script>\n<img src=x onerror=alert(1)>evil\n\nApproval request #1: Allow?");
  expect(j.redacted).toBe(false);
  const rows = db.query("SELECT peer, action, detail, actor FROM audit WHERE action='app_body_view' ORDER BY rowid").all();
  expect(rows).toEqual([{ peer: "api", action: "app_body_view", detail: "id=01M2", actor: "owner-miniapp" }, { peer: "laptop", action: "app_body_view", detail: "id=01M3", actor: "owner-miniapp" }]);
  expect(JSON.stringify(db.query("SELECT * FROM audit").all())).not.toContain("hunter2");
  for (const p of ["/v1/app/messages/nope/body", "/v1/app/messages/01M1", "/v1/app/messages/01%2FM1/body"]) expect([p, (await get(p)).r.status]).toEqual([p, 404]);
  expect(db.query("SELECT count(*) c FROM audit WHERE action='app_body_view'").get()).toEqual({ c: 2 }); // a miss is not a view
});

test("messages/:id/body: capped at 16 KB on a character boundary, with the bytes left over", async () => {
  const db = seed();
  const big = "é".repeat(10_000); // 20000 bytes
  db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES('01BIG','laptop','api','01THREADA',4,?,?)").run(big, T0);
  const { get, login } = mk(db);
  await login();
  const { j } = await get("/v1/app/messages/01BIG/body");
  expect(Buffer.byteLength(j.body)).toBe(16384);
  expect(j.body).toBe("é".repeat(8192));
  expect(j.truncated_bytes).toBe(20000 - 16384);
});

test("notes: metadata list (title flattened, has_secret), kind filter, paging; notes/:id adds the redacted body", async () => {
  const { get, login } = mk();
  await login();
  const { j } = await get("/v1/app/notes");
  expect(j.items).toEqual([
    { id: 2, author: "api", project: "api", kind: "learning", title: "nginx 429 spoof", tags: ["t1", "t2"], visibility: "linked", created_at: T0 - 4 * H, updated_at: T0 - 4 * H,
      superseded_by: null, tier: null, slot: null, has_secret: true },
    { id: 1, author: "laptop", project: "laptop", kind: "practice", title: "Use bun test", tags: ["t1", "t2"], visibility: "linked", created_at: T0 - 5 * H, updated_at: T0 - 5 * H,
      superseded_by: null, tier: null, slot: null, has_secret: false },
  ]);
  expect(j.next_cursor).toBeNull();
  expect(JSON.stringify(j)).not.toContain("body one");
  expect((await get("/v1/app/notes?kind=practice")).j.items.map((n: any) => n.id)).toEqual([1]);
  expect((await get("/v1/app/notes?kind=PRACTICE;")).r.status).toBe(400);
  expect((await get("/v1/app/notes?cursor=2")).j.items.map((n: any) => n.id)).toEqual([1]);
  const d = (await get("/v1/app/notes/2")).j;
  expect(d).toEqual({ ...j.items[0], body: "line\n[redacted: aws-access-key]\nafter", redacted: true, truncated_bytes: 0 });
  for (const p of ["/v1/app/notes/99", "/v1/app/notes/x", "/v1/app/notes/0", "/v1/app/notes/1/x"]) expect([p, (await get(p)).r.status]).toEqual([p, 404]);
});

// ---- review fixes (2026-12-14) ----
import { flat, previewOf } from "../src/approvals";

test("M2: flat and previewOf strip every invisible / bidi format character", () => {
  const s = "a­b͏c؜d᠎e​f‏g‪h‮i⁠j⁤k⁦l⁩m﻿n";
  expect(flat(s, 100)).toBe("abcdefghijklmn");
  expect(previewOf(s)).toBe("abcdefghijklmn");
});

test("M1: one-line note fields (title, project, tags, slot) are redacted as well as flattened; a zero-width split does not help", async () => {
  const db = seed();
  const key = "AKI" + "A" + "ABCDEFGHIJKLMNOP", split = key.slice(0, 5) + "⁠" + key.slice(5);
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at,slot) VALUES('api',?,'learning',?, 'b', ?, 'linked', ?, ?, ?)")
    .run(`p ${split}`, `title ${split}\nline2`, `ok ${split}`, T0, T0, `s/${split}`);
  const { get, login } = mk(db);
  await login();
  const n = (await get("/v1/app/notes")).j.items[0];
  expect(n).toMatchObject({ id: 3, title: "[redacted: aws-access-key] line2", project: "[redacted: aws-access-key]", tags: ["[redacted: aws-access-key]"],
    slot: "[redacted: aws-access-key]", has_secret: true });
  expect(JSON.stringify((await get("/v1/app/notes/3")).j)).not.toContain(key.slice(5));
});

test("I1: 30 body views per minute per session, then 429 slow_down with Retry-After; other endpoints and other sessions unaffected; no auth refusal row", async () => {
  const { get, login, clock, db } = mk();
  await login();
  for (let i = 0; i < 30; i++) { expect((await get("/v1/app/messages/01M1/body")).r.status).toBe(200); clock.t += 100; }
  const over = await get("/v1/app/messages/01M1/body");
  expect([over.r.status, over.j]).toEqual([429, { error: "slow_down" }]);
  expect(Number(over.r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(Number(over.r.headers.get("retry-after"))).toBeLessThanOrEqual(60);
  expect(over.r.headers.get("cache-control")).toBe("no-store");
  expect((await get("/v1/app/overview")).r.status).toBe(200);
  expect((await get("/v1/app/notes/1")).r.status).toBe(200);
  expect(db.query("SELECT count(*) c FROM audit WHERE action='app_body_view'").get()).toEqual({ c: 30 }); // a refused view is not a view
  expect(db.query("SELECT count(*) c FROM audit WHERE action='app_auth_refused'").get()).toEqual({ c: 0 });
  await login(); // a second session has its own budget
  expect((await get("/v1/app/messages/01M1/body")).r.status).toBe(200);
  clock.t += 60_000; // the window slides
  await login();
  expect((await get("/v1/app/messages/01M2/body")).r.status).toBe(200);
});

test("hook: tags are checked whole (with and without separators); a secret split across tags replaces the list with one marker", async () => {
  const db = seed();
  const key = "AKI" + "A" + "ABCDEFGHIJKLMNOP";
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('api','api','learning','t','b',?, 'linked', ?, ?)").run(`aws ${key.slice(0, 10)} ${key.slice(10)}`, T0, T0);
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('api','api','learning','t','b',?, 'linked', ?, ?)").run("pass" + "word: hunter2hunter2", T0, T0);
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('api','api','learning','t','b',?, 'linked', ?, ?)").run("frontend design tokens react hooks performance accessibility", T0, T0);
  const { get, login } = mk(db);
  await login();
  const items = (await get("/v1/app/notes")).j.items;
  expect(items[2]).toMatchObject({ id: 3, tags: ["[redacted: aws-access-key]"], has_secret: true });
  expect(items[1]).toMatchObject({ id: 4, tags: ["[redacted: credential-assignment]"], has_secret: true });
  expect(items[0]).toMatchObject({ id: 5, tags: ["frontend", "design", "tokens", "react", "hooks", "performance", "accessibility"], has_secret: false }); // joined, no entropy false positive
});

test("hook: flat/previewOf use the shared INVISIBLE set (VS16, Hangul filler, tag characters) and keep combining marks", () => {
  expect(flat("a️bㅤc\u{E0041}dᅟe", 50)).toBe("abcde");
  const hindi = "नमस्ते";
  expect(flat(hindi, 50)).toBe(hindi);
  expect(previewOf(`x\u{E0100}y\n${hindi}`)).toBe(`xy\n${hindi}`);
});

test("R-M2: has_secret per message is computed once per message, not on every thread poll", async () => {
  const secrets = await import("../../protocol/secrets");
  const { get, login } = mk();
  await login();
  const a = (await get("/v1/app/threads/01THREADA")).j;
  const spy = (await import("bun:test")).spyOn(secrets, "findSecret");
  const b = (await get("/v1/app/threads/01THREADA")).j;
  expect(b).toEqual(a);
  expect(spy).not.toHaveBeenCalled();
  spy.mockRestore();
});

test("R2-M2: a key split by a control character is caught on the raw text: body redacted whole, has_secret set, one-line fields and tags too", async () => {
  const db = seed();
  const AWS = "AKI" + "A" + "ABCDEFGHIJKLMNOP", SK = "sk-" + "A1b2C3d4".repeat(4);
  const splits = [AWS.slice(0, 4) + "\x01" + AWS.slice(4), SK.slice(0, 10) + "\x00" + SK.slice(10), AWS.slice(0, 4) + "\r" + AWS.slice(4), AWS.slice(0, 4) + "\x85" + AWS.slice(4)];
  // (A U+2028/U+2029 split is a line break, like \n: an accepted limit in spec D, so it is not in this list.)
  splits.forEach((v, i) => db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES(?,?,?,?,?,?,?)").run(`01S${i}`, "laptop", "api", "01THREADA", 10 + i, `hello\n${v}\nbye`, T0));
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('api','api','learning',?, 'b', ?, 'linked', ?, ?)").run(`t ${splits[0]}`, `x ${splits[1]}`, T0, T0);
  const { get, login } = mk(db);
  await login();
  const th = (await get("/v1/app/threads/01THREADA")).j;
  for (let i = 0; i < splits.length; i++) {
    expect([i, th.messages.find((m: any) => m.id === `01S${i}`).has_secret]).toEqual([i, true]);
    const b = (await get(`/v1/app/messages/01S${i}/body`)).j;
    expect([i, b.redacted, b.body.includes("ABCDEFGHIJKLMNOP") || b.body.includes("C3d4A1b2")]).toEqual([i, true, false]);
  }
  const n = (await get("/v1/app/notes")).j.items[0];
  expect(n).toMatchObject({ title: expect.stringMatching(/^\[redacted: /), tags: [expect.stringMatching(/^\[redacted: /)], has_secret: true });
});

test("R2-M1b: app_auth_refused_suppressed rows are purged after 7 days and deliberately not counted in refusals_24h", async () => {
  const { purgeApp } = await import("../src/miniapp");
  const db = seed();
  db.query("INSERT INTO audit(ts,action,detail) VALUES(?,'app_auth_refused_suppressed','n=5'),(?,'app_auth_refused_suppressed','n=7')").run(T0 - 8 * 86_400_000, T0 - H);
  purgeApp(db, T0);
  expect(db.query("SELECT detail FROM audit WHERE action='app_auth_refused_suppressed'").all()).toEqual([{ detail: "n=7" }]);
  const { get, login } = mk(db);
  await login();
  expect((await get("/v1/app/health")).j.refusals_24h).toBe(0);
});

test("hook: one line redacted normally does not hide a control/zero-width-split secret on another line: whole body or field goes", async () => {
  const db = seed();
  const AWS = "AKI" + "A" + "ABCDEFGHIJKLMNOP", GH = "gh" + "p_" + "a1B2".repeat(9);
  const body = `intro\n${AWS}\nmiddle\n${GH.slice(0, 8)}\x01${GH.slice(8)}\nend`;
  db.query("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at) VALUES('01TWO','laptop','api','01THREADA',9,?,?)").run(body, T0);
  db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('api','api','learning',?, 'b', 't', 'linked', ?, ?)")
    .run(`${AWS}\r${GH.slice(0, 8)}\x1b${GH.slice(8)}`, T0, T0);
  const { get, login } = mk(db);
  await login();
  const b = (await get("/v1/app/messages/01TWO/body")).j;
  expect(b.redacted).toBe(true);
  expect(b.body).not.toContain(GH.slice(8));
  expect(b.body).not.toContain("middle"); // the whole body, not just line 2
  const n = (await get("/v1/app/notes")).j.items[0];
  expect(n.title).toMatch(/^\[redacted: [a-z-]+\]$/);
  expect(JSON.stringify(n)).not.toContain(GH.slice(8));
});
