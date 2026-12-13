import { test, expect, afterAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { newInvite } from "../../hub/src/auth";
import { localPaths, nameFor, plistText, unitText } from "../src/local";
import { listenerIsMine } from "../src/listener";
import { testHub } from "./helpers";

const CROSSCTL = join(import.meta.dir, "..", "bin", "crossctl.ts");
const pids: number[] = [];
afterAll(() => { for (const p of pids) try { process.kill(p, "SIGTERM"); } catch {} });
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };

// A scratch HOME whose PATH has a systemctl stub: "fail" forces the on-demand start (as in a container without a user
// bus); "ok" plays systemd --user, starting the unit's ExecStart with its Environment and stopping it on disable --now.
function box(systemctl: "fail" | "ok") {
  const tmp = mkdtempSync(join(tmpdir(), "cross-local-"));
  const home = join(tmp, "home"), bin = join(tmp, "bin");
  for (const d of [home, bin]) mkdirSync(d);
  const unit = join(home, ".config", "systemd", "user", "crosstalk-local.service");
  writeFileSync(join(bin, "systemctl"), systemctl === "fail" ? "#!/bin/sh\nexit 1\n" : `#!/bin/bash
echo "$*" >> ${tmp}/systemctl.log
case "$*" in
  "--user restart crosstalk-local.service")
    eval "$(sed -n 's/^Environment=/export /p' ${unit})"; eval "set -- $(sed -n 's/^ExecStart=//p' ${unit})"
    cd "$HOME/.local/share/claude-cross/local" && nohup "$@" >/dev/null 2>&1 & ;;
  "--user disable --now crosstalk-local.service") kill "$(cat ${home}/.local/share/claude-cross/local/hub.pid)" ;;
esac
exit 0
`);
  chmodSync(join(bin, "systemctl"), 0o755);
  const proj = (name: string) => { const d = join(tmp, name); mkdirSync(d, { recursive: true }); return d; };
  const run = async (dir: string, ...args: string[]) => {
    const p = Bun.spawn(["bun", CROSSCTL, ...args], { cwd: home, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CROSS_PROJECT_DIR: dir, TG_BOT_TOKEN: "123:must-not-reach-the-local-hub", TG_OWNER_ID: "1" } });
    const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
    try { pids.push(Number(readFileSync(localPaths({ HOME: home }).pid, "utf8"))); } catch {}
    return { out: out + err, code };
  };
  return { tmp, home, unit, proj, run, paths: localPaths({ HOME: home }) };
}
const tokenOf = (home: string, peer: string) => /CROSS_TOKEN=(\S+)/.exec(readFileSync(join(home, ".claude", "channels", "cross", `${peer}.env`), "utf8"))![1]!;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("peer names come from the project directory and stay valid and off the reserved hub names", () => {
  expect(nameFor("/home/u/My Project!")).toBe("my-project");
  expect(nameFor("/srv/api")).toBe("api");
  expect(nameFor("/x/hub")).toBe("p-hub");
  expect(nameFor("/x/hub-tools")).toBe("p-hub-tools");
  expect(nameFor("/x/___")).toBe("project");
  expect(nameFor("/x/" + "a".repeat(80)).length).toBeLessThanOrEqual(56);
});

test("the service definitions run the hub with only its own environment (no TG_*), loopback port, private files", () => {
  const p = localPaths({ HOME: "/home/a b" });
  const u = unitText("/usr/bin/bun", "/home/a b/.local/share/claude-cross/hub/src/main.ts", p, 47801);
  expect(u).toContain('ExecStart="/usr/bin/bun" --no-env-file "/home/a b/.local/share/claude-cross/hub/src/main.ts"');
  expect(u).toContain('"HUB_PORT=47801"');
  expect(u).toContain('"HUB_DB=/home/a b/.local/share/claude-cross/local/hub.db"');
  expect(u).toContain("UMask=0077");
  expect(u).not.toContain("TG_");
  // exact directive syntax: WorkingDirectory= is never quoted (systemd does not unquote it); % escaped as %% everywhere
  const w = unitText("/opt/b%n/bun", "/m.ts", localPaths({ HOME: "/home/x%i" }), 47801);
  expect(w).toContain("\nWorkingDirectory=/home/x%%i/.local/share/claude-cross/local\n");
  expect(w).toContain('\nExecStart="/opt/b%%n/bun" --no-env-file "/m.ts"\n');
  expect(w).toContain('"HUB_DB=/home/x%%i/.local/share/claude-cross/local/hub.db"');
  const pl = plistText("/usr/bin/bun", "/m.ts", p, 47801);
  expect(pl).toContain("<key>HUB_PORT</key><string>47801</string>");
  expect(pl).not.toContain("TG_");
});

test("systemd accepts the generated unit (systemd-analyze verify, where available)", () => {
  if (!Bun.which("systemd-analyze")) return; // skipped: no systemd here
  const tmp = mkdtempSync(join(tmpdir(), "cross-unit-"));
  const home = join(tmp, "h me"); // a space in the path too
  const p = localPaths({ HOME: home });
  mkdirSync(p.dir, { recursive: true });
  writeFileSync(join(tmp, "m.ts"), "");
  const unit = join(tmp, "crosstalk-local.service");
  writeFileSync(unit, unitText(process.execPath, join(tmp, "m.ts"), p, 47801));
  // system scope: the same unit-file syntax checks, and it needs no user manager (--user fails without one)
  const r = Bun.spawnSync(["systemd-analyze", "verify", unit]);
  // only findings about OUR unit count: on a CI runner the analyser also warns about the host's own units
  const out = (r.stdout.toString() + r.stderr.toString()).split("\n").filter((l) => l.includes("crosstalk-local.service") || l.includes(unit)).join("\n");
  expect(out).toBe("");
});

const asNobody = (code: string) => Bun.spawn(["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", process.execPath, "-e", code], { cwd: "/", stdout: "pipe", stderr: "pipe" });
const canDropToNobody = process.getuid?.() === 0 && !!Bun.which("setpriv");
async function foreignListener(port: number) {
  // Listens as another OS user and prints every Authorization header it is sent.
  const p = asNobody(`Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch(r) { console.log("AUTH " + (r.headers.get("authorization") ?? "-")); return Response.json({ ok: true }); } }); console.log("up");`);
  const reader = p.stdout.getReader();
  let buf = "";
  while (!buf.includes("up\n")) { const r = await reader.read(); if (r.done) break; buf += new TextDecoder().decode(r.value); }
  return { p, reader, buf: () => buf, more: async (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { const r = await Promise.race([reader.read(), Bun.sleep(end - Date.now()).then(() => null)]); if (!r || r.done) break; buf += new TextDecoder().decode(r.value); } return buf; } };
}

test("listenerIsMine: a listener of this user is ours; another user's, or none, is not", async () => {
  const mine = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  try { expect(listenerIsMine(mine.port)).toBe(true); } finally { mine.stop(true); }
  expect(listenerIsMine(freePort())).toBe(false);
  if (!canDropToNobody) return;
  const port = freePort(), f = await foreignListener(port);
  try { expect(listenerIsMine(port)).toBe(false); } finally { f.p.kill(); }
});

test("a foreign listener on the local hub's port never gets a token: the plugin refuses and backs off, crossctl local refuses", async () => {
  if (!canDropToNobody) return;
  const { HubClient } = await import("../src/hubclient");
  const port = freePort(), f = await foreignListener(port);
  const errs: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errs.push(a.join(" "));
  const c = new HubClient({ hub: `ws://127.0.0.1:${port}/v1/ws`, token: "tok_must_not_leave_123456789" }, { settleMs: 0, onMsg() {}, onVerdict() {} });
  try {
    c.start();
    const seen = await f.more(1500);
    expect(seen).not.toContain("tok_must_not_leave");
    expect(seen).not.toContain("AUTH ");
    expect(errs.join("\n")).toContain(`port ${port} on 127.0.0.1 is held by another user's program; token not sent; retrying in 1s`);
    // crossctl local: the same refusal, before any join
    const b = box("fail");
    const r = await b.run(b.proj("p"), "local", "--port", String(port));
    expect(r.code).toBe(3);
    expect(r.out).toContain("in use by another program");
    expect(f.buf()).not.toContain("AUTH Bearer");
  } finally { c.stop(); console.error = orig; f.p.kill(); }
}, 20_000);

test("local mode without systemd: started on demand on 127.0.0.1 only; each project joins as its own peer, linked with the others; they message each other", async () => {
  const b = box("fail"), port = freePort();
  const a = b.proj("Alpha"), bb = b.proj("beta");
  const r1 = await b.run(a, "local", "--port", String(port));
  expect(r1.code, r1.out).toBe(0);
  expect(r1.out).toContain(`local hub on 127.0.0.1:${port} (started on demand`);
  expect(r1.out).toContain("joined as alpha");
  expect(JSON.parse(readFileSync(join(a, ".claude", "cross.json"), "utf8"))).toEqual({ peer: "alpha" });
  expect(readFileSync(join(b.home, ".claude", "channels", "cross", "alpha.env"), "utf8")).toContain(`CROSS_HUB=ws://127.0.0.1:${port}/v1/ws\n`);
  expect(r1.out).not.toContain(tokenOf(b.home, "alpha"));
  expect(JSON.parse(readFileSync(b.paths.conf, "utf8"))).toEqual({ port });
  const pid = Number(readFileSync(b.paths.pid, "utf8"));
  expect(alive(pid)).toBe(true);
  // the database and its directory are private to this user
  expect((Bun.spawnSync(["stat", "-c", "%a", b.paths.dir, b.paths.db]).stdout.toString().trim())).toBe("700\n600");
  // the user's TG_* never reach the local hub
  expect(readFileSync(b.paths.log, "utf8")).toContain("Telegram is off");

  // not reachable off-box: the hub listens on loopback only
  const ext = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (ext) expect(await fetch(`http://${ext}:${port}/v1/health`, { signal: AbortSignal.timeout(1000) }).then(() => "open", () => "closed")).toBe("closed");

  // the second project (default port: the stored one) joins and is linked with the first
  const r2 = await b.run(bb, "local", "--quiet");
  expect(r2.code, r2.out).toBe(0);
  expect(r2.out).not.toContain("local hub on"); // already running: not started again
  expect(r2.out).toContain("joined as beta");
  expect(r2.out).toContain("linked with alpha");
  expect(Number(readFileSync(b.paths.pid, "utf8"))).toBe(pid);
  // again in the same project: nothing to do, nothing printed with --quiet
  expect(await b.run(bb, "local", "--quiet")).toEqual({ out: "", code: 0 });
  // a name already used by another directory gets a suffix; never a replaced token
  const other = b.proj("elsewhere/beta");
  const r3 = await b.run(other, "local", "--quiet");
  expect(r3.out).toContain("joined as beta-2");
  // never a directory that is not this user's own, or that everyone can write (/tmp): no peer, no cross.json written
  const shared = b.proj("shared");
  chmodSync(shared, 0o1777);
  const r6 = await b.run(shared, "local", "--quiet");
  expect(r6.code).toBe(0);
  expect(r6.out).toContain(`local mode: not joining ${shared}`);
  expect(existsSync(join(shared, ".claude"))).toBe(false);
  // the port is fixed once chosen
  const r4 = await b.run(bb, "local", "--port", String(port + 1));
  expect(r4.code).toBe(1);
  expect(r4.out).toContain(`already runs on port ${port}`);

  // alpha -> beta over the hub
  const ws = (peer: string) => new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { Authorization: `Bearer ${tokenOf(b.home, peer)}` } } as any);
  const wa = ws("alpha"), wb = ws("beta");
  await Promise.all([wa, wb].map((w) => new Promise((res, rej) => { w.onopen = res; w.onerror = rej; })));
  const got = new Promise<any>((res) => { wb.onmessage = (e) => { const f = JSON.parse(String(e.data)); if (f.t === "msg") res(f); }; });
  wa.send(JSON.stringify({ v: 1, t: "send", ref: "r1", to: "beta", body: "hello from alpha" }));
  expect(await got).toMatchObject({ from: "alpha", body: "hello from alpha" });
  wa.close(); wb.close();

  // a hub killed (machine restart, no service manager) is started again on the next run, as claudex does
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(50);
  const r5 = await b.run(bb, "local", "--quiet");
  expect(r5.code, r5.out).toBe(0);
  expect(r5.out).toContain("local hub on");
  expect(alive(Number(readFileSync(b.paths.pid, "utf8")))).toBe(true);
}, 60_000);

test("local mode refuses a port another program holds", async () => {
  const b = box("fail");
  const squatter = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) }); // even one answering /v1/health
  try {
    const r = await b.run(b.proj("p"), "local", "--port", String(squatter.port));
    expect(r.code).toBe(3); // this project would use local mode: claudex refuses to start on 3
    expect(r.out).toContain(`port ${squatter.port} on 127.0.0.1 is in use by another program`);
    expect(existsSync(b.paths.conf)).toBe(false);
  } finally { squatter.stop(true); }
});

test("local mode with systemd --user: writes and starts the unit; connect moves the project to a real hub, exports notes and turns local mode off", async () => {
  const b = box("ok"), port = freePort();
  const a = b.proj("alpha"), c = b.proj("gamma");
  const r = await b.run(a, "local", "--port", String(port));
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain("(systemd user service)");
  expect(readFileSync(b.unit, "utf8")).toContain(`"HUB_PORT=${port}"`);
  expect(readFileSync(join(b.tmp, "systemctl.log"), "utf8")).toBe("--user show-environment\n--user daemon-reload\n--user enable crosstalk-local.service\n--user restart crosstalk-local.service\n");
  expect((await b.run(c, "local", "--quiet")).out).toContain("linked with alpha");
  const pid = Number(readFileSync(b.paths.pid, "utf8"));
  const db = new Database(b.paths.db);
  db.run("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('alpha','p','learning','t1','b1','',  'linked',1,1)");
  db.close();

  // the real hub: an invite bound to the name the owner chose
  const real = testHub();
  try {
    const code = newInvite(real.db, Date.now(), "laptop", "join");
    const m = await b.run(a, "connect", `http://127.0.0.1:${real.hub.port}`, code, "--name", "laptop");
    expect(m.code, m.out).toBe(0);
    expect(readFileSync(join(b.home, ".claude", "channels", "cross", "laptop.env"), "utf8")).toContain(`CROSS_HUB=ws://127.0.0.1:${real.hub.port}/v1/ws\n`);
    expect(JSON.parse(readFileSync(join(a, ".claude", "cross.json"), "utf8"))).toEqual({ peer: "laptop" });
    expect(JSON.parse(readFileSync(join(b.paths.dir, "notes-export.json"), "utf8"))).toMatchObject([{ author: "alpha", title: "t1", body: "b1" }]);
    expect(m.out).toContain("local mode is off");
    expect(m.out).toContain("other projects were on the local hub as gamma");
    expect(existsSync(b.paths.conf)).toBe(false);
    expect(existsSync(b.unit)).toBe(false);
    for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(50);
    expect(alive(pid)).toBe(false);
    expect(existsSync(b.paths.db)).toBe(true); // kept
  } finally { real.hub.stop(); }
}, 60_000);

test("connect keeps a token for another hub unless --force", async () => {
  const b = box("fail");
  const a = b.proj("delta");
  const real = testHub();
  try {
    expect((await b.run(a, "connect", `http://127.0.0.1:${real.hub.port}`, newInvite(real.db, Date.now()), "--name", "delta")).code).toBe(0);
    const r = await b.run(a, "connect", `http://127.0.0.1:${real.hub.port}`, newInvite(real.db, Date.now(), "delta"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("pass --force");
  } finally { real.hub.stop(); }
});
