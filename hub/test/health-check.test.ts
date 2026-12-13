import { test, expect, afterAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// deploy/health-check.sh against local fakes: the health URL and Telegram on one HTTP server, the certificate on a TLS
// server with a short-lived self-signed cert, and a curl shim on PATH that logs every argv.
const SCRIPT = join(import.meta.dir, "..", "..", "deploy", "health-check.sh");
const TOKEN = "123456:SECRET-bot-token-value";
const tmp = mkdtempSync(join(tmpdir(), "health-"));
let healthy = true, tgUp = true;
const sent: string[] = [];
const srv = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/v1/health") return healthy ? Response.json({ ok: true }) : new Response("bad gateway", { status: 502 });
    if (u.pathname === `/bot${TOKEN}/sendMessage` && req.method === "POST") {
      if (!tgUp) return new Response("down", { status: 500 });
      const f = new URLSearchParams(await req.text());
      sent.push(`${f.get("chat_id")}|${f.get("text")}`);
      return Response.json({ ok: true });
    }
    return new Response("nf", { status: 404 });
  },
});
// A certificate valid for `days`, served over TLS for openssl s_client.
function tlsServer(days: number) {
  const key = join(tmp, `k${days}.pem`), crt = join(tmp, `c${days}.pem`);
  const p = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", String(days), "-subj", "/CN=localhost"]);
  if (p.exitCode !== 0) throw new Error("openssl req failed");
  return Bun.serve({ port: 0, hostname: "127.0.0.1", tls: { key: Bun.file(key), cert: Bun.file(crt) }, fetch: () => new Response("ok") });
}
const soon = tlsServer(5), later = tlsServer(90);
afterAll(() => { srv.stop(true); soon.stop(true); later.stop(true); rmSync(tmp, { recursive: true, force: true }); });

const bin = join(tmp, "bin"), argv = join(tmp, "argv.log");
mkdirSync(bin);
writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$*" >> ${argv}\nexec /usr/bin/curl "$@"\n`);
chmodSync(join(bin, "curl"), 0o755);

async function run(state: string, certPort: number) {
  const p = Bun.spawn(["bash", SCRIPT], {
    env: { PATH: `${bin}:${process.env.PATH}`, TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42", STATE_DIRECTORY: state,
      HEALTH_URL: `http://127.0.0.1:${srv.port}/v1/health`, TG_API: `http://127.0.0.1:${srv.port}`, CERT_HOST: "127.0.0.1", CERT_PORT: String(certPort) },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  expect(out + err).not.toContain(TOKEN);
  return code;
}

test("down only after 2 failures in a row, once; up once when it recovers; a valid cert says nothing", async () => {
  const st = mkdtempSync(join(tmp, "s-"));
  sent.length = 0;
  healthy = true;
  expect(await run(st, later.port)).toBe(0);
  expect(sent).toEqual([]); // first run, healthy: no "back up" notice
  healthy = false;
  await run(st, later.port);
  expect(sent).toEqual([]);
  await run(st, later.port);
  expect(sent.length).toBe(1);
  expect(sent[0]).toStartWith("42|\u{1F534} crosstalk hub is down");
  await run(st, later.port);
  expect(sent.length).toBe(1);
  healthy = true;
  await run(st, later.port);
  await run(st, later.port);
  expect(sent.slice(1)).toEqual(["42|✅ crosstalk hub is back up."]);
  expect(readFileSync(argv, "utf8")).not.toContain(TOKEN); // never on a command line (ps shows argv)
});

test("a failed Telegram send keeps the old state, so the alert is retried on the next run", async () => {
  const st = mkdtempSync(join(tmp, "s-"));
  sent.length = 0;
  healthy = false; tgUp = false;
  await run(st, later.port);
  await run(st, later.port);
  expect(sent).toEqual([]);
  tgUp = true;
  await run(st, later.port);
  expect(sent.length).toBe(1);
  healthy = true;
});

test("certificate expiring in under 14 days: one alert a day; no alert when the TLS fetch fails", async () => {
  const st = mkdtempSync(join(tmp, "s-"));
  sent.length = 0;
  await run(st, soon.port);
  await run(st, soon.port);
  expect(sent.length).toBe(1);
  expect(sent[0]).toMatch(/^42\|⚠️ TLS certificate for 127\.0\.0\.1 expires in [45] days/);
  expect(existsSync(join(st, "cert_day"))).toBe(true);
  const st2 = mkdtempSync(join(tmp, "s-"));
  await run(st2, 1); // nothing listens on port 1
  expect(sent.length).toBe(1);
});

test("a garbled fails file counts as 0 and never wedges the alerts", async () => {
  const st = mkdtempSync(join(tmp, "s-"));
  sent.length = 0;
  writeFileSync(join(st, "fails"), "x\n");
  healthy = false;
  expect(await run(st, later.port)).toBe(0);
  await run(st, later.port);
  expect(sent.length).toBe(1);
  healthy = true;
});

test("health unit: own dynamic user, no access to the hub's data or backups", () => {
  const u = readFileSync(join(import.meta.dir, "..", "..", "deploy", "claude-cross-health.service"), "utf8");
  expect(u).toContain("\nDynamicUser=yes\n");
  expect(u).not.toMatch(/^(User|Group)=/m);
  expect(u).toContain("\nStateDirectory=claude-cross-health\n");
  expect(u).toMatch(/^InaccessiblePaths=-\/var\/lib\/claude-cross -\/var\/backups\/claude-cross$/m);
});

test("without Telegram (it is optional) the check has nobody to alert: one journal line, exit 0", () => {
  const p = Bun.spawnSync(["bash", SCRIPT], { env: { PATH: process.env.PATH } });
  expect(p.exitCode).toBe(0);
  expect(p.stdout.toString() + p.stderr.toString()).toBe("health-check: no Telegram configured (TG_BOT_TOKEN, TG_OWNER_ID); no alerts\n");
});
