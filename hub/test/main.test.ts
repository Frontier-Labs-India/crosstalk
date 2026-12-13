import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { newInvite } from "../src/auth";

const MAIN = join(import.meta.dir, "../src/main.ts");
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
const env = (extra: Record<string, string>) => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("TG_")) e[k] = v;
  return { ...e, ...extra };
};

test("hub runs without Telegram: health, enroll and a connected session work; a permission prompt stays in the terminal (audited as dropped)", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "notg-")), "hub.db");
  const port = freePort();
  // compose passes empty values for unset .env lines: empty counts as absent
  const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: path, HUB_PORT: String(port), TG_BOT_TOKEN: "", TG_OWNER_ID: "" }), stdout: "pipe", stderr: "pipe" });
  try {
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) { try { ok = (await fetch(`http://127.0.0.1:${port}/v1/health`)).ok; } catch { await Bun.sleep(100); } }
    expect(ok).toBe(true);
    const d = openDb(path);
    const code = newInvite(d, Date.now());
    const { token } = (await (await fetch(`http://127.0.0.1:${port}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, name: "solo" }) })).json()) as { token: string };
    expect(token).toBeString();
    const w = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { Authorization: `Bearer ${token}` } } as any);
    await new Promise((res, rej) => { w.onopen = res; w.onerror = rej; });
    w.send(JSON.stringify({ v: 1, t: "perm_req", request_id: "r1", tool_name: "Bash", description: "ls", input_preview: "ls" }));
    let row: unknown = null;
    for (let i = 0; i < 50 && !row; i++) { await Bun.sleep(50); row = d.query("SELECT detail FROM audit WHERE peer='solo' AND action='perm_req_dropped'").get(); }
    expect(row).toEqual({ detail: "no telegram" });
    w.close(); d.close();
  } finally { p.kill(); }
  expect(await new Response(p.stderr).text()).toContain("Telegram is off");
});

test("half a Telegram configuration is refused, never silently run without the owner's approvals", async () => {
  for (const extra of [{ TG_BOT_TOKEN: "123:abc" }, { TG_OWNER_ID: "42" }]) {
    const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: ":memory:", HUB_PORT: String(freePort()), ...extra }), stdout: "ignore", stderr: "pipe" });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toMatch(/TG_BOT_TOKEN and TG_OWNER_ID/);
  }
});

test("tenant mode: a malformed limit stops the hub at start; HUB_READONLY=1 serves health unchanged and refuses enroll", async () => {
  const bad = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: ":memory:", HUB_PORT: String(freePort()), HUB_TENANT_MODE: "1", HUB_MAX_DB_BYTES: "100MB" }), stdout: "ignore", stderr: "pipe" });
  expect(await bad.exited).toBe(1);
  expect(await new Response(bad.stderr).text()).toContain("HUB_MAX_DB_BYTES must be a positive whole number");
  const path = join(mkdtempSync(join(tmpdir(), "tenant-")), "hub.db");
  const port = freePort();
  const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: path, HUB_PORT: String(port), HUB_TENANT_MODE: "1", HUB_READONLY: "1" }), stdout: "pipe", stderr: "pipe" });
  try {
    let r: Response | null = null;
    for (let i = 0; i < 50 && !r; i++) { try { r = await fetch(`http://127.0.0.1:${port}/v1/health`); } catch { await Bun.sleep(100); } }
    expect(await r!.text()).toBe('{"ok":true}');
    const d = openDb(path);
    const res = await fetch(`http://127.0.0.1:${port}/v1/enroll`, { method: "POST", body: JSON.stringify({ code: newInvite(d, Date.now()), name: "t1" }) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "read_only" });
    d.close();
  } finally { p.kill(); }
});

test("malformed HUB_INSTALLER_URL stops the hub", async () => {
  for (const extra of [{ HUB_INSTALLER_URL: "https://x.example/install.sh;id", HUB_PUBLIC_URL: "https://hub.example/t/abc" },
    { HUB_INSTALLER_URL: "https://x.example/install.sh" }, { HUB_INSTALLER_URL: "https://x.example/install.sh", HUB_PUBLIC_URL: "https://hub.example/t/a b" }]) {
    const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: ":memory:", HUB_PORT: String(freePort()), ...extra }), stdout: "ignore", stderr: "pipe" });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toMatch(/HUB_(INSTALLER|PUBLIC)_URL must be/);
  }
  // and admin.ts (what a sibling runs for invites) refuses to print a line too
  const path = join(mkdtempSync(join(tmpdir(), "inst-")), "hub.db");
  const a = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/admin.ts"), "invite", "x1"], { env: env({ HUB_DB: path, HUB_INSTALLER_URL: "https://x.example/install.sh" }) });
  expect(a.exitCode).toBe(1);
  expect(a.stdout.toString()).toBe("");
  expect(a.stderr.toString()).toMatch(/HUB_PUBLIC_URL must be/);
});

test("a valid HUB_INSTALLER_URL with a path HUB_PUBLIC_URL starts the hub", async () => {
  const port = freePort();
  const p = Bun.spawn([process.execPath, MAIN], { env: env({ HUB_DB: ":memory:", HUB_PORT: String(port), HUB_INSTALLER_URL: "https://crosstalk.frontier-labs.in/install.sh", HUB_PUBLIC_URL: "https://hub.frontier-labs.in/t/abcdefghijklmnopqrst" }), stdout: "ignore", stderr: "pipe" });
  try {
    let r: Response | null = null;
    for (let i = 0; i < 50 && !r; i++) { try { r = await fetch(`http://127.0.0.1:${port}/v1/health`); } catch { await Bun.sleep(100); } }
    expect(await r!.text()).toBe('{"ok":true}');
  } finally { p.kill(); }
});
