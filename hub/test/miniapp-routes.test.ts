// Mini App routing in server.ts (spec A, B3, B4) and the security regression suite: every pre-existing peer path answers
// byte-for-byte the same (status, headers except date, body) whether HUB_MINIAPP is off or on, on any Host.
import { test, expect, afterAll } from "bun:test";
import { openDb, type Db } from "../src/db";
import { enroll, newInvite } from "../src/auth";
import { startHub } from "../src/server";
import { initDataKey, miniappError, signInitData } from "../src/miniapp";

const BOT = "123456:synthetic-test-token-not-real", OWNER = 424242, PUBLIC = "https://hub.example.test";
const mk = (miniapp: boolean) => {
  const db = openDb(":memory:");
  const hub = startHub({ db, port: 0, ...(miniapp && { miniapp: { key: initDataKey(BOT), ownerId: OWNER, publicUrl: PUBLIC } }) });
  const token = (enroll(db, newInvite(db, Date.now()), "p1", Date.now()) as { token: string }).token;
  return { db, hub, token, base: `http://127.0.0.1:${hub.port}` };
};
const off = mk(false), on = mk(true);
afterAll(() => { off.hub.stop(); on.hub.stop(); });

type Snap = { status: number; headers: Record<string, string>; body: string };
const snap = async (h: { base: string; token: string }, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Snap> => {
  const hd = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace("$TOKEN", h.token)]));
  const r = await fetch(h.base + path, { method, headers: hd, body, redirect: "manual" });
  const out: Record<string, string> = {};
  r.headers.forEach((v, k) => { if (k !== "date") out[k] = v; });
  return { status: r.status, headers: out, body: await r.text() };
};

const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" };
const HOSTS: Record<string, string>[] = [{}, { Host: "hub.example.test" }, { Host: "alias.example.test" }];
const VARIANTS: Record<string, string>[] = [{}, { Origin: PUBLIC }, { Origin: "https://evil.example" }, { Authorization: "Bearer $TOKEN" },
  { Authorization: "Bearer $TOKEN", Origin: PUBLIC }, { Authorization: "Bearer nope" }];
const OLD: [string, string, Record<string, string>?, string?][] = [
  ["GET", "/v1/health"], ["POST", "/v1/health"], ["POST", "/v1/enroll", {}, "{}"], ["POST", "/v1/enroll", {}, "not json"], ["GET", "/v1/enroll"],
  ["GET", "/v1/notes/recall?tags=a"], ["GET", "/v1/ws"], ["GET", "/v1/ws", UPGRADE], ["GET", "/"], ["GET", "/app"], ["GET", "/v1/app"],
  ["GET", "/v1/apps/x"], ["GET", "/install.sh"], ["OPTIONS", "/v1/ws"], ["GET", "/appx/"], ["GET", "/x/app/"],
];
// Pinned against the hub before the Mini App existed (same requests, flag absent): status and body per path.
const PINNED: Record<string, [number, string]> = {
  "GET /v1/health": [200, '{"ok":true}'], "POST /v1/health": [404, "not found"], "POST /v1/enroll": [400, '{"error":"bad_request"}'],
  "GET /v1/enroll": [404, "not found"], "GET /": [404, "not found"], "GET /app": [404, "not found"], "GET /v1/app": [404, "not found"],
  "GET /v1/apps/x": [404, "not found"], "GET /install.sh": [404, "not found"], "GET /appx/": [404, "not found"], "GET /x/app/": [404, "not found"],
};

test("old peer paths: identical with the Mini App off and on, for every Host, Origin and bearer variant; pinned to the pre-Mini-App answers", async () => {
  let n = 0;
  for (const [method, path, extra, body] of OLD) for (const host of HOSTS) for (const v of VARIANTS) {
    const hd = { ...host, ...v, ...extra };
    if (extra === UPGRADE && v.Authorization === "Bearer $TOKEN" && !v.Origin) continue; // a real upgrade (server.test.ts covers it)
    const a = await snap(off, method, path, hd, body), b = await snap(on, method, path, hd, body);
    expect({ path, hd, ...b }).toEqual({ path, hd, ...a });
    expect(a.headers["access-control-allow-origin"]).toBeUndefined();
    const pin = PINNED[`${method} ${path}`];
    if (pin) expect([a.status, a.body]).toEqual(pin);
    if (path.startsWith("/v1/ws") || path.startsWith("/v1/notes/recall")) {
      if (hd.Origin) expect([a.status, a.body]).toEqual([403, "forbidden"]); // the existing rule, our own app origin included
      else if (!hd.Authorization?.includes("nope") && hd.Authorization && path === "/v1/notes/recall?tags=a") expect(a.status).toBe(200);
      else if (!hd.Authorization || hd.Authorization.includes("nope")) expect([a.status, a.body]).toEqual([401, "unauthorized"]);
    }
    n++;
  }
  expect(n).toBe(OLD.length * HOSTS.length * VARIANTS.length - HOSTS.length);
}, 30_000);

test("flag off: /app/ and /v1/app/ are the plain 404 on every host and method", async () => {
  for (const host of HOSTS) for (const [m, p] of [["GET", "/app/"], ["GET", "/app/index.html"], ["POST", "/v1/app/session"], ["GET", "/v1/app/overview"], ["OPTIONS", "/v1/app/session"]] as const) {
    const s = await snap(off, m, p, { ...host, Origin: PUBLIC, "Content-Type": "application/json" }, m === "POST" ? "{}" : undefined);
    expect([s.status, s.body, s.headers["content-type"]]).toEqual([404, "not found", "text/plain;charset=utf-8"]);
  }
});

const H = { Host: "hub.example.test" };
const W = { ...H, Origin: PUBLIC, "Content-Type": "application/json" }; // what the app's own fetch sends on a write
const NOW_S = () => String(Math.floor(Date.now() / 1000));
const initData = (q = "q") => signInitData({ auth_date: NOW_S(), query_id: q, user: `{"id":${OWNER}}` }, BOT);
const loginOn = async (q = "q") => ((await (await fetch(on.base + "/v1/app/session", { method: "POST", headers: W, body: JSON.stringify({ init_data: initData(q) }) })).json()) as { token: string }).token;

test("/v1/app/ Origin and content-type rules (B3): foreign Origin, cross-site fetch, OPTIONS, writes without our Origin or JSON are 403", async () => {
  const t = await loginOn("rules");
  const cases: [string, string, Record<string, string>, number][] = [
    ["GET", "/v1/app/overview", { ...H, Origin: "https://evil.example" }, 403],
    ["GET", "/v1/app/overview", { ...H, Origin: "null" }, 403],
    ["GET", "/v1/app/overview", { ...H, Origin: "http://hub.example.test" }, 403],
    ["GET", "/v1/app/overview", { ...H, "Sec-Fetch-Site": "cross-site" }, 403],
    ["GET", "/v1/app/overview", { ...H, "Sec-Fetch-Site": "same-site" }, 403],
    ["OPTIONS", "/v1/app/session", { ...W, "Access-Control-Request-Method": "POST" }, 403],
    ["POST", "/v1/app/session", { ...H, "Content-Type": "application/json" }, 403], // no Origin
    ["POST", "/v1/app/session", { ...H, Origin: PUBLIC, "Content-Type": "text/plain" }, 403],
    ["POST", "/v1/app/session", { ...H, Origin: PUBLIC }, 403],
    ["POST", "/v1/app/session", { ...H, Origin: PUBLIC, "Content-Type": "application/x-www-form-urlencoded" }, 403],
    ["DELETE", "/v1/app/session", { ...H, Origin: PUBLIC, Authorization: `Bearer ${t}` }, 403],
    ["DELETE", "/v1/app/sessions", { ...H, "Content-Type": "application/json", Authorization: `Bearer ${t}` }, 403],
    ["PUT", "/v1/app/session", { ...H, "Content-Type": "application/json", Authorization: `Bearer ${t}` }, 403],
    ["POST", "/v1/app/session", { ...W, "Content-Type": "application/json; charset=utf-8" }, 401], // passes the rule, junk body
    ["POST", "/v1/app/session", { ...W, "Sec-Fetch-Site": "same-origin" }, 401],
    ["GET", "/v1/app/overview", { ...H, Origin: PUBLIC, "Sec-Fetch-Site": "same-origin" }, 401],
  ];
  for (const [m, p, hd, want] of cases) {
    const s = await snap(on, m, p, hd, m === "POST" ? "{}" : undefined);
    expect({ m, p, hd, status: s.status }).toEqual({ m, p, hd, status: want });
    expect(s.body).toBe(want === 403 ? '{"error":"forbidden"}' : '{"error":"unauthorized"}');
    expect(s.headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/json;charset=utf-8" });
    expect(s.headers["access-control-allow-origin"]).toBeUndefined();
  }
  // the session survived all of it (a refused DELETE ended nothing)
  expect((await snap(on, "DELETE", "/v1/app/session", { ...W, Authorization: `Bearer ${t}` })).status).toBe(200);
});

test("canonical host only: the alias and any other Host get the plain 404 for /app/ and /v1/app/", async () => {
  for (const host of [{}, { Host: "alias.example.test" }, { Host: "hub.example.test.evil" }, { Host: "hub.example.test:8443" }])
    for (const [m, p] of [["GET", "/app/"], ["POST", "/v1/app/session"], ["GET", "/v1/app/overview"], ["OPTIONS", "/v1/app/session"]]) {
      const s = await snap(on, m!, p!, { ...host, Origin: PUBLIC, "Content-Type": "application/json" }, m === "POST" ? JSON.stringify({ init_data: initData("h") }) : undefined);
      expect([m, p, host, s.status, s.body, s.headers["content-type"]]).toEqual([m, p, host, 404, "not found", "text/plain;charset=utf-8"]);
    }
  expect((await snap(on, "GET", "/app/", { Host: "HUB.example.TEST" })).status).toBe(200); // Host is case-insensitive
});

test("/app/ static: exact CSP and security headers, no-cache; unknown files, other methods and traversal are the plain 404", async () => {
  const s = await snap(on, "GET", "/app/", H);
  expect(s.status).toBe(200);
  expect(s.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self' https://telegram.org/js/telegram-web-app.js; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org; require-trusted-types-for 'script'; trusted-types 'none'");
  expect(s.headers).toMatchObject({ "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "cache-control": "no-cache",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()", "cross-origin-opener-policy": "same-origin", "content-type": "text/html; charset=utf-8" });
  expect(s.headers["x-frame-options"]).toBeUndefined();
  expect(s.headers["access-control-allow-origin"]).toBeUndefined();
  expect(s.body).not.toMatch(/<script|<style|style=|\son[a-z]+=/i); // nothing inline
  expect((await snap(on, "GET", "/app/?tgWebAppData=x", { ...H, Origin: "https://web.telegram.org", "Sec-Fetch-Site": "cross-site" })).status).toBe(200); // framed by Telegram Web
  for (const [m, p] of [["GET", "/app/index.html"], ["GET", "/app/..%2fv1%2fhealth"], ["GET", "/app//"], ["GET", "/app/.env"],
    ["POST", "/app/"], ["DELETE", "/app/"], ["GET", "/app/%00"]]) {
    const r = await snap(on, m!, p!, { ...W });
    expect([m, p, r.status, r.body]).toEqual([m, p, 404, "not found"]);
  }
});

test("over HTTP: session, bearer, end; GETs change nothing; no log line or audit row carries initData or a token", async () => {
  const logs: string[] = [];
  const orig = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  try {
    const init = initData("http");
    const r = await fetch(on.base + "/v1/app/session", { method: "POST", headers: W, body: JSON.stringify({ init_data: init }) });
    expect(r.status).toBe(200);
    const { token } = (await r.json()) as { token: string };
    const again = await fetch(on.base + "/v1/app/session", { method: "POST", headers: W, body: JSON.stringify({ init_data: init }) });
    expect([again.status, await again.text()]).toEqual([401, '{"error":"unauthorized"}']);
    const before = on.db.query("SELECT * FROM app_sessions ORDER BY rowid").all().map((x: any) => x.token_hash);
    for (const p of ["/v1/app/session", "/v1/app/sessions", "/v1/app/nope"]) expect((await snap(on, "GET", p, { ...H, Authorization: `Bearer ${token}` })).status).toBe(404);
    expect(on.db.query("SELECT * FROM app_sessions ORDER BY rowid").all().map((x: any) => x.token_hash)).toEqual(before);
    expect((await snap(on, "DELETE", "/v1/app/session", { ...W, Authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await snap(on, "DELETE", "/v1/app/session", { ...W, Authorization: `Bearer ${token}` })).status).toBe(401);
    const hash = new URLSearchParams(init).get("hash")!;
    const dump = JSON.stringify(on.db.query("SELECT * FROM audit").all()) + JSON.stringify(on.db.query("SELECT * FROM kv").all()) + logs.join("\n");
    for (const s of [token, hash, init, "query_id", "auth_date"]) expect(dump).not.toContain(s);
  } finally { [console.log, console.error, console.warn] = orig; }
});

test("miniappError: off unless exactly 1; on needs a real bot, an owner id and an exact https origin", () => {
  const ok = { HUB_MINIAPP: "1", TG_BOT_TOKEN: BOT, TG_OWNER_ID: "42", HUB_PUBLIC_URL: PUBLIC };
  expect(miniappError({})).toBeNull();
  expect(miniappError({ HUB_MINIAPP: "0" })).toBeNull();
  expect(miniappError({ HUB_MINIAPP: "" })).toBeNull();
  expect(miniappError(ok)).toBeNull();
  expect(miniappError({ ...ok, HUB_PUBLIC_URL: "https://hub.example.test:8443" })).toBeNull();
  expect(miniappError({ ...ok, HUB_MINIAPP: "true" })).toMatch(/must be 1/);
  expect(miniappError({ ...ok, TG_BOT_TOKEN: "" })).toMatch(/TG_BOT_TOKEN and TG_OWNER_ID/);
  expect(miniappError({ ...ok, TG_OWNER_ID: "x" })).toMatch(/TG_BOT_TOKEN and TG_OWNER_ID/);
  for (const u of [undefined, "", "http://hub.example.test", "https://hub.example.test/", "https://hub.example.test/t/1", "https://Hub.example.test",
    "https://hub.example.test:443", "hub.example.test", "https://user@hub.example.test", "https://hub.example.test?x"])
    expect([u, miniappError({ ...ok, HUB_PUBLIC_URL: u })]).toEqual([u, expect.stringMatching(/https origin/)]);
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const MAIN = join(import.meta.dir, "../src/main.ts");
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
const env = (extra: Record<string, string>) => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("TG_") && !k.startsWith("HUB_")) e[k] = v;
  return { ...e, ...extra };
};

test("main.ts: HUB_MINIAPP=1 refuses to start without an https HUB_PUBLIC_URL; with one (fake Telegram) it serves the app on that host only", async () => {
  for (const pub of ["", "http://hub.example.test"]) {
    const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: ":memory:", HUB_PORT: String(freePort()), TG_FAKE: "1", TG_BOT_TOKEN: BOT, TG_OWNER_ID: String(OWNER), HUB_MINIAPP: "1", HUB_PUBLIC_URL: pub }), stdin: "pipe", stdout: "ignore", stderr: "pipe" });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toContain("HUB_PUBLIC_URL");
  }
  const port = freePort();
  const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: join(mkdtempSync(join(tmpdir(), "miniapp-")), "hub.db"), HUB_PORT: String(port), TG_FAKE: "1", TG_BOT_TOKEN: BOT, TG_OWNER_ID: String(OWNER), HUB_MINIAPP: "1", HUB_PUBLIC_URL: PUBLIC }), stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  try {
    let r: Response | null = null;
    for (let i = 0; i < 50 && !r; i++) { try { r = await fetch(`http://127.0.0.1:${port}/app/`, { headers: H }); } catch { await Bun.sleep(100); } }
    expect(r!.status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/app/`)).status).toBe(404);
    const s = await fetch(`http://127.0.0.1:${port}/v1/app/session`, { method: "POST", headers: W, body: JSON.stringify({ init_data: initData("main") }) });
    expect(s.status).toBe(200);
  } finally { p.kill(); await p.exited; }
}, 30_000);

test("M6: a HUB_PUBLIC_URL with a non-default port matches Host with that port or none (nginx $host drops it); a default-port URL accepts :443", async () => {
  const db = openDb(":memory:");
  const hub = startHub({ db, port: 0, miniapp: { key: initDataKey(BOT), ownerId: OWNER, publicUrl: "https://hub.example.test:8443" } });
  try {
    const st = async (host: string) => (await fetch(`http://127.0.0.1:${hub.port}/app/`, { headers: { Host: host } })).status;
    expect([await st("hub.example.test:8443"), await st("hub.example.test"), await st("HUB.example.test:8443")]).toEqual([200, 200, 200]);
    expect([await st("hub.example.test:9443"), await st("hub.example.test:443"), await st("alias.example.test:8443"), await st("hub.example.test:")]).toEqual([404, 404, 404, 404]);
  } finally { hub.stop(); }
  expect((await snap(on, "GET", "/app/", { Host: "hub.example.test:443" })).status).toBe(200);
  expect((await snap(on, "GET", "/app/", { Host: "hub.example.test:80" })).status).toBe(404);
});
