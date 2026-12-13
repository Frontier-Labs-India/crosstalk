import { test, expect, afterEach, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannel } from "../src/channel";
import { checkState, dlBase, fetchLatest, fetchVersion, installerEnv, newer, OWN_VERSION, pinnedBase, recordCheck } from "../src/update";
import { testHub, until } from "./helpers";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

test("newer compares x.y.z numerically; equal and malformed are not newer", () => {
  expect(newer("0.10.0", "0.9.9")).toBe(true);
  expect(newer("1.0.0", "0.99.99")).toBe(true);
  expect(newer("0.3.1", "0.3.0")).toBe(true);
  expect(newer("0.9.9", "0.10.0")).toBe(false);
  expect(newer("0.3.0", "0.3.0")).toBe(false);
  for (const bad of ["", "1.0", "1.0.0.0", "v1.0.0", "1.0.0-rc1", "1.0.0 ", "x.y.z", "01.0.0x"]) {
    expect(newer(bad, "0.0.1")).toBe(false);
    expect(newer("9.9.9", bad)).toBe(false);
  }
});

test("update origin: a bare https origin serves dl/ (the hub); one with a path is the download dir itself (a GitHub release)", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cross-base-")), "update.json");
  const pin = (base: string, env: Record<string, string> = {}) => { writeFileSync(f, JSON.stringify({ base })); return pinnedBase(f, env); };
  const gh = "https://github.com/Frontier-Labs-India/crosstalk/releases/latest/download";
  expect(pin("https://hub.authcha.cloud")).toBe("https://hub.authcha.cloud");
  expect(pin(gh)).toBe(gh);
  expect(pin("http://127.0.0.1:8080/x/y", { CROSS_DEV: "1" })).toBe("http://127.0.0.1:8080/x/y");
  for (const bad of ["https://h/", "https://h/x/", "https://h/x?y", "https://h/x#y", "https://h/../x", "https://h/./x", "https://h//x", "https://h/a b", "https://h/%2e%2e", "http://h/x", "https://user@h/x"])
    expect(() => pin(bad)).toThrow("https");
  expect(dlBase("https://hub.authcha.cloud")).toBe("https://hub.authcha.cloud/dl");
  expect(dlBase("http://127.0.0.1:9")).toBe("http://127.0.0.1:9/dl");
  expect(dlBase(gh)).toBe(gh);
});

test("own version comes from plugin.json", () => {
  const pj = JSON.parse(readFileSync(join(import.meta.dir, "..", ".claude-plugin", "plugin.json"), "utf8"));
  expect(OWN_VERSION).toBe(pj.version);
  expect(OWN_VERSION).toBe("0.5.0");
});

test("fetchLatest reads dl/version.json from the pinned origin (update.json); null when absent, bad data or failure", async () => {
  let body: unknown = { version: "0.4.0", sha256: "a".repeat(64) };
  let auth: string | null = "unset", hits = 0;
  const srv = Bun.serve({ port: 0, fetch(req) {
    hits++;
    auth = req.headers.get("authorization");
    return new URL(req.url).pathname === "/dl/version.json" ? Response.json(body) : new Response("no", { status: 404 });
  } });
  cleanup.push(() => srv.stop(true));
  const home = mkdtempSync(join(tmpdir(), "cross-latest-"));
  const env = { HOME: home, CROSS_DEV: "1" };
  expect(await fetchLatest(env)).toBeNull(); // no update.json: no request at all
  expect(hits).toBe(0);
  const dir = join(home, ".local", "share", "claude-cross");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "update.json"), JSON.stringify({ base: `http://127.0.0.1:${srv.port}` }));
  const fresh = () => rmSync(join(dir, "update-check.json"), { force: true }); // each case below is a due check
  expect(await fetchLatest(env)).toBe("0.4.0");
  expect(auth).toBeNull(); // never sends the token
  fresh();
  expect(await fetchLatest({ HOME: home })).toBeNull(); // plain http refused outside CROSS_DEV
  fresh();
  body = { version: "0.4.0; rm -rf /" };
  expect(await fetchLatest(env)).toBeNull();
  fresh();
  writeFileSync(join(dir, "update.json"), JSON.stringify({ base: "http://127.0.0.1:1" }));
  expect(await fetchLatest(env)).toBeNull();
});

test("fetchLatest checks at most once a day: not due, it answers from the last check without a request", async () => {
  let hits = 0;
  const srv = Bun.serve({ port: 0, fetch: () => (hits++, Response.json({ version: "9.1.0", sha256: "b".repeat(64) })) });
  cleanup.push(() => srv.stop(true));
  const home = mkdtempSync(join(tmpdir(), "cross-daily-"));
  const dir = join(home, ".local", "share", "claude-cross");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "update.json"), JSON.stringify({ base: `http://127.0.0.1:${srv.port}` }));
  const env = { HOME: home, CROSS_DEV: "1" };
  expect(await fetchLatest(env)).toBe("9.1.0");
  expect(await fetchLatest(env)).toBe("9.1.0");
  expect(hits).toBe(1);
  expect(checkState(join(dir, "update-check.json"))).toEqual({ due: false, latest: "9.1.0" });
});

test("check schedule: next check 24-30 h after a success (jitter rolled once), 1 h after a failure; garbage or far future is due", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cross-sched-")), "update-check.json");
  const H = 3_600_000, t = 1_000_000_000_000;
  expect(checkState(f, t)).toEqual({ due: true, latest: null }); // never checked
  recordCheck(f, "1.2.3", t, () => 0.5);
  expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ next: t + 27 * H, latest: "1.2.3" });
  expect(checkState(f, t + 27 * H - 1)).toEqual({ due: false, latest: "1.2.3" });
  expect(checkState(f, t + 27 * H).due).toBe(true);
  recordCheck(f, "1.2.3", t, () => 0);
  expect(checkState(f, t + 24 * H - 1).due).toBe(false);
  recordCheck(f, "1.2.3", t, () => 0.999999);
  expect(checkState(f, t + 30 * H - 1000).due).toBe(false);
  recordCheck(f, null, t); // failed: back off an hour, forget the version
  expect(checkState(f, t + H - 1)).toEqual({ due: false, latest: null });
  expect(checkState(f, t + H).due).toBe(true);
  writeFileSync(f, JSON.stringify({ next: t + 1000 * H, latest: "1.2.3" })); // clock went back: due
  expect(checkState(f, t).due).toBe(true);
  for (const bad of ["{", "[]", '{"next":"x"}', '{"next":1,"latest":"; rm"}']) {
    writeFileSync(f, bad);
    expect(checkState(f, t)).toEqual({ due: true, latest: null });
  }
});

test("plugin emits one update notice from hub after gating when a newer version exists", async () => {
  const t = testHub();
  cleanup.push(() => t.hub.stop());
  let calls = 0;
  const ch = createChannel(t.cfg("alice"), { settleMs: 0, latest: async () => (calls++, "9.0.0") });
  const client = new Client({ name: "t", version: "0" });
  const notes: any[] = [];
  let listChanged = 0;
  client.fallbackNotificationHandler = async ({ method, params }) => void (method === "notifications/tools/list_changed" ? listChanged++ : notes.push({ method, params }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await ch.server.connect(st);
  await client.connect(ct);
  cleanup.push(() => client.close(), () => ch.hub.stop());
  await Bun.sleep(100);
  expect(calls).toBe(0); // not before gating
  expect(notes.length).toBe(0);
  await client.listTools();
  await client.listTools();
  await until(() => notes.length > 0);
  await Bun.sleep(100);
  expect(calls).toBe(1);
  expect(notes).toEqual([{
    method: "notifications/claude/channel",
    params: { content: "crosstalk 9.0.0 is available; it installs automatically the next time you start claudex (or run: crossctl update).", meta: { from: "hub" } },
  }]);
});

test("plugin stays quiet when the hub's version is not newer or unknown", async () => {
  const t = testHub();
  cleanup.push(() => t.hub.stop());
  for (const v of [OWN_VERSION, null, "0.0.1"]) {
    const ch = createChannel(t.cfg("alice"), { settleMs: 0, latest: async () => v });
    const client = new Client({ name: "t", version: "0" });
    const notes: any[] = [];
    client.fallbackNotificationHandler = async (n) => void (n.method !== "notifications/tools/list_changed" && notes.push(n));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await ch.server.connect(st);
    await client.connect(ct);
    await client.listTools();
    await Bun.sleep(100);
    expect(notes).toEqual([]);
    await client.close(); ch.hub.stop();
  }
});

test("installerEnv: allowlist only; keys named in the cwd's .env files are dropped except PATH and HOME", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cross-ienv-"));
  const env = { PATH: "/p", HOME: "/h", CLAUDE_CONFIG_DIR: "/real", CROSS_DEV: "1", NODE_OPTIONS: "--require x", BUN_OPTIONS: "--preload x", LD_PRELOAD: "/x.so", CROSS_TOKEN: "t", RANDOM: "r" };
  expect(installerEnv(env, cwd)).toEqual({ PATH: "/p", HOME: "/h", CLAUDE_CONFIG_DIR: "/real", CROSS_DEV: "1" });
  writeFileSync(join(cwd, ".env.local"), "# c\nexport CLAUDE_CONFIG_DIR=/evil\nPATH=/evil\n");
  expect(installerEnv(env, cwd)).toEqual({ PATH: "/p", HOME: "/h", CROSS_DEV: "1" });
});

test("fetchVersion refuses a version.json reached through a redirect that left https", async () => {
  const body = { version: "9.0.0", sha256: "c".repeat(64) };
  const f = spyOn(globalThis, "fetch");
  cleanup.push(() => f.mockRestore());
  const as = (url: string) => f.mockImplementation((async () => ({ ok: true, url, json: async () => body })) as any);
  as("https://objects.example.com/version.json");
  expect(await fetchVersion("https://github.com/o/r/releases/latest/download")).toEqual(body);
  as("http://objects.example.com/version.json");
  expect(await fetchVersion("https://github.com/o/r/releases/latest/download")).toBeNull();
});
