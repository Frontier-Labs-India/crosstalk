import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { afterAll } from "bun:test";
import { join } from "node:path";

// The wizard runs from a scratch copy of scripts/ + deploy/compose/ with every outside command stubbed on PATH
// (docker, curl, tailscale, cloudflared, systemctl, crontab, getent, ip, id): no network, no real docker, no host state.
const ROOT = join(import.meta.dir, "..");
// fake secrets, assembled at runtime so no secret-shaped literal sits in the repo
const TG = "1234567890:" + "Ab_-".repeat(9);
const DUCK = ["0123abcd", "4567", "89ab", "cdef", "0123456789ab"].join("-");
const CFTOK = "eyJ" + "Q".repeat(60);

const STUBS: Record<string, string> = {
  docker: `log docker "$@"
case "$1" in
  ps) case "$*" in *ancestor*) v="\${STUB_DOCKER_OTHERS:-}" ;; *) v="\${STUB_DOCKER_PS:-}" ;; esac; [ -z "$v" ] || echo "$v" ;;
  compose) case "$*" in *"crossctl-admin invite"*) echo INVITECODE42; echo "On the new machine, in the project directory:" >&2
      echo "curl -fsSL https://example/install.sh | bash -s -- INVITECODE42 \${@: -1}" >&2 ;; esac ;;
esac`,
  curl: `log curl "$@"
case "$*" in
  *" -K -"*) cat >> "$STUB_LOG/curl-K.stdin"; printf '%s' "\${STUB_DUCK_REPLY:-OK}" ;;
  *ipsource*) echo "\${STUB_IP:-1.2.3.4}" ;;
  *) exit "\${STUB_HEALTH_RC:-0}" ;;
esac`,
  tailscale: `log tailscale "$@"
[ "$1 $2" = "status --json" ] && printf '%s\\n' "$STUB_TS_JSON"; exit 0`,
  cloudflared: `log cloudflared "$@"
echo "INF |  https://quick-test-abc.trycloudflare.com  |" >&2`,
  systemctl: `log systemctl "$@"
[ "$1" = is-active ] && exit "\${STUB_SYSTEMD_ACTIVE:-3}"; exit 0`,
  crontab: `log crontab "$@"
if [ "$1" = -l ]; then cat "$STUB_LOG/crontab" 2>/dev/null; else cat > "$STUB_LOG/crontab"; fi`,
  getent: `echo "\${STUB_RESOLVE:-1.2.3.4} STREAM $2"`,
  ip: `echo "1.1.1.1 via 10.0.0.1 dev eth0 src \${STUB_SRC:-1.2.3.4} uid 0"`,
  id: `[ "$1" = -u ] && echo "\${STUB_UID:-0}" || /usr/bin/id "$@"`,
};

// State dirs live under the home directory: as root the wizard refuses a state dir with a group/other-writable
// ancestor, which /tmp is. Removed after the run.
const SAFE = mkdtempSync(join(homedir(), ".hub-init-test-"));
afterAll(() => require("node:fs").rmSync(SAFE, { recursive: true, force: true }));
const REAL_ROOT = process.getuid?.() === 0;

function fixture(omit: string[] = []) {
  const tmp = mkdtempSync(join(tmpdir(), "hub-init-"));
  const root = join(tmp, "repo"), bin = join(tmp, "bin"), log = join(tmp, "log");
  for (const d of [join(root, "scripts"), join(root, "deploy/compose"), bin, log, join(tmp, "systemd")]) mkdirSync(d, { recursive: true });
  copyFileSync(join(ROOT, "scripts/crosstalk-hub-init"), join(root, "scripts/crosstalk-hub-init"));
  chmodSync(join(root, "scripts/crosstalk-hub-init"), 0o755);
  for (const f of readdirSync(join(ROOT, "deploy/compose"))) if (f !== ".env") copyFileSync(join(ROOT, "deploy/compose", f), join(root, "deploy/compose", f));
  for (const [name, body] of Object.entries(STUBS)) {
    if (omit.includes(name)) continue;
    writeFileSync(join(bin, name), `#!/bin/bash\nlog() { printf '%s\\n' "$*" >> "$STUB_LOG/calls"; }\n${body}\n`, { mode: 0o755 });
  }
  return { tmp, root, log, state: join(mkdtempSync(join(SAFE, "s-")), "state"), env: join(root, "deploy/compose/.env") };
}
type F = ReturnType<typeof fixture>;

function run(f: F, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) {
  const r = Bun.spawnSync(["bash", join(f.root, "scripts/crosstalk-hub-init"), "--state-dir", f.state, "--ip-source", "https://ipsource.test/", ...args], {
    stdin: new TextEncoder().encode(opts.input ?? ""),
    env: {
      PATH: `${join(f.tmp, "bin")}:/usr/local/bin:/usr/bin:/bin`, HOME: f.tmp, STUB_LOG: f.log, SYSTEMD_DIR: join(f.tmp, "systemd"),
      CROSSTALK_HEALTH_SLEEP: "0", CROSSTALK_HEALTH_TRIES: "1", CROSSTALK_TUNNEL_WAIT: "5", ...opts.env,
    },
  });
  const out = r.stdout.toString() + r.stderr.toString();
  return { code: r.exitCode, out, calls: existsSync(join(f.log, "calls")) ? readFileSync(join(f.log, "calls"), "utf8") : "" };
}
const p_calls = (f: F) => (existsSync(join(f.log, "calls")) ? readFileSync(join(f.log, "calls"), "utf8") : "");
const read = (p: string) => readFileSync(p, "utf8");
const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);
const TS_JSON = (certs = '["box.tail1234.ts.net"]', state = "Running") =>
  `{\n  "BackendState": "${state}",\n  "Self": {\n    "HostName": "box",\n    "DNSName": "box.tail1234.ts.net.",\n    "TailscaleIPs": ["100.101.102.103"]\n  },\n  "CertDomains": ${certs},\n  "Peer": {\n    "x": { "DNSName": "other.tail1234.ts.net." }\n  }\n}`;

test("argument validation rejects bad input before touching anything", () => {
  const f = fixture();
  for (const args of [
    ["--bogus"], ["--target", "heroku"], ["--target"], ["--target", "sslip", "--domain", "x.example.com"],
    ["--target", "tailscale", "--domain", "x"], ["--target", "sslip", "--funnel"], ["--target", "sslip", "--machine", "Bad Name"],
    ["--target", "sslip", "--owner-id", "abc"], ["--target", "tunnel", "--http-port", "8080"], ["--target", "sslip", "--https-port", "0.0.0.0:443"],
    ["--target", "sslip", "--project", "../x"], ["--target", "tunnel", "--https-port", "127.0.0.1:1"],
    ["--target", "sslip", "--state-dir", "rel/dir"], ["--target", "sslip", "--state-dir", "/tmp/a b"], [],
  ]) {
    const r = run(f, args);
    expect(r.code, `${args.join(" ")}: ${r.out}`).toBe(2);
  }
  expect(run(f, []).out).toContain("--target is required");
  expect(existsSync(f.env) || existsSync(f.state)).toBe(false);
  expect(run(f, ["--help"]).code).toBe(0);
});

test("refuses private, CGNAT, loopback and reserved addresses and points to tunnel/tailscale", () => {
  const f = fixture();
  for (const ip of ["10.1.2.3", "192.168.1.10", "172.16.5.4", "172.31.255.1", "100.64.0.1", "100.127.1.1", "127.0.0.1", "169.254.1.1", "0.1.2.3", "203.0.113.5", "198.51.100.7", "192.0.2.1", "224.0.0.1", "240.1.1.1"]) {
    const r = run(f, ["--target", "sslip", "--ip", ip]);
    expect(r.code, `${ip}: ${r.out}`).toBe(4);
    expect(r.out).toContain("--target tunnel");
  }
  for (const ip of ["1.2.3", "256.1.1.1", "01.2.3.4", "a.b.c.d"]) expect(run(f, ["--target", "sslip", "--ip", ip]).code, ip).toBe(2);
  // detected through the configurable source: a CGNAT answer is refused too
  const r = run(f, ["--target", "sslip"], { env: { STUB_IP: "100.100.1.1" } });
  expect(r.code).toBe(4);
  expect(r.out).toContain("https://ipsource.test/");
  expect(r.out).toContain("CGNAT");
  expect(existsSync(f.env)).toBe(false);
  expect(r.calls).not.toContain("compose up");
  // public neighbours of the refused ranges pass
  for (const ip of ["172.32.0.1", "100.128.0.1", "11.0.0.1", "8.8.8.8"]) expect(run(fixture(), ["--target", "sslip", "--ip", ip, "--dry-run"]).code, ip).toBe(0);
});

test("dry run prints every action and changes nothing", () => {
  for (const args of [
    ["--target", "sslip", "--ip", "1.2.3.4"],
    ["--target", "duckdns", "--domain", "myhub", "--duckdns-token", "-"],
    ["--target", "tunnel"],
    ["--target", "tunnel", "--domain", "hub.example.com", "--tunnel-token", "-"],
    ["--target", "tailscale", "--funnel"],
  ]) {
    const f = fixture();
    const r = run(f, [...args, "--dry-run"], { input: args.includes("--duckdns-token") ? DUCK + "\n" : CFTOK + "\n", env: { STUB_TS_JSON: TS_JSON() } });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("+ write " + f.env);
    expect(r.out).toContain("+ docker compose up -d --build --wait");
    expect(r.out).toContain("+ docker compose exec -T hub crossctl-admin invite laptop");
    expect(r.out).toContain("(dry run: nothing was changed)");
    expect(existsSync(f.env)).toBe(false);
    expect(existsSync(f.state)).toBe(false);
    expect(readdirSync(join(f.tmp, "systemd"))).toEqual([]);
    expect(r.calls).not.toMatch(/docker compose|systemctl (enable|daemon)|tailscale (serve|funnel)|cloudflared|crontab -$| -K /m);
    expect(r.out).not.toContain(DUCK);
    expect(r.out).not.toContain(CFTOK);
  }
});

test("sslip: writes a 0600 .env for <ip-with-dashes>.sslip.io, starts compose and ends with the invite", () => {
  const f = fixture();
  const r = run(f, ["--target", "sslip", "--ip", "1.2.3.4", "--machine", "work", "--print-invite"]);
  expect(r.code, r.out).toBe(0);
  const env = read(f.env);
  expect(mode(f.env)).toBe("600");
  for (const l of ["TRUSTED_PROXIES=\n", "CROSSTALK_TARGET=sslip", "COMPOSE_PROJECT_NAME=crosstalk", "COMPOSE_FILE=compose.yaml\n", "DOMAIN=1-2-3-4.sslip.io",
    "PUBLIC_URL=https://1-2-3-4.sslip.io\n", "HTTP_PORT=80", "HTTPS_PORT=443", "TG_BOT_TOKEN=\n"]) expect(env).toContain(l);
  expect(r.calls).toContain("docker compose up -d --build --wait");
  expect(r.calls).toContain("docker compose exec -T hub crossctl-admin invite work");
  expect(r.out).toContain("Hub is up at https://1-2-3-4.sslip.io");
  expect(r.out).toContain("crossctl connect https://<new-hub>");
  expect(r.out).toContain("VACUUM INTO");
  expect(r.out).toContain("@BotFather");
  // the invite and its installer line come last
  expect(r.out.trimEnd().split("\n").slice(-2).join("\n")).toContain("bash -s -- INVITECODE42 work");
  // --no-invite (cloud-init) prints the command instead of minting
  const n = run(fixture(), ["--target", "sslip", "--ip", "1.2.3.4", "--no-invite"]);
  expect(n.calls).not.toContain("invite");
  expect(n.out).toContain("crossctl-admin invite laptop");
});

test("sslip test mode: tls internal and loopback ports put the port in PUBLIC_URL", () => {
  const f = fixture();
  const r = run(f, ["--target", "sslip", "--ip", "1.2.3.4", "--tls-internal", "--http-port", "127.0.0.1:18080", "--https-port", "127.0.0.1:18443", "--project", "smoke"]);
  expect(r.code, r.out).toBe(0);
  const env = read(f.env);
  for (const l of ["CADDY_TLS=tls internal", "PUBLIC_URL=https://1-2-3-4.sslip.io:18443", "HTTP_PORT=127.0.0.1:18080", "COMPOSE_PROJECT_NAME=smoke"]) expect(env).toContain(l);
  expect(r.calls).toContain("--resolve 1-2-3-4.sslip.io:18443:127.0.0.1");
});

test("re-running is idempotent and does not ask; an unknown existing hub is never reconfigured by surprise", () => {
  const f = fixture();
  const args = ["--target", "sslip", "--ip", "1.2.3.4", "--telegram-token", "-", "--owner-id", "42"];
  expect(run(f, args, { input: TG + "\n" }).code).toBe(0);
  const first = read(f.env);
  // second run: the project's containers exist; the token is kept from .env without being given again
  const r = run(f, ["--target", "sslip", "--ip", "1.2.3.4"], { env: { STUB_DOCKER_PS: "abc123" } });
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain("Re-applying the existing sslip setup");
  expect(r.out).toContain("unchanged " + f.env);
  expect(read(f.env)).toBe(first);
  expect(first).toContain("TG_OWNER_ID=42");

  // same project but another target: asks, and without a terminal or --yes refuses
  const t = run(f, ["--target", "tunnel"], { env: { STUB_DOCKER_PS: "abc123" } });
  expect(t.code).toBe(3);
  expect(read(f.env)).toBe(first);

  // hub containers of another compose project
  const o = run(fixture(), ["--target", "sslip", "--ip", "1.2.3.4"], { env: { STUB_DOCKER_OTHERS: "other" } });
  expect(o.code).toBe(3);
  expect(o.out).toContain("hub containers of compose project(s): other");
  // another hub appearing since the owner agreed: asks again
  expect(run(f, ["--target", "sslip", "--ip", "1.2.3.4"], { env: { STUB_DOCKER_PS: "abc123", STUB_SYSTEMD_ACTIVE: "0" } }).code).toBe(3);

  // the bare-server systemd hub
  const g = fixture();
  const s = run(g, ["--target", "sslip", "--ip", "1.2.3.4"], { env: { STUB_SYSTEMD_ACTIVE: "0" } });
  expect(s.code).toBe(3);
  expect(s.out).toContain("claude-cross-hub");
  expect(existsSync(g.env)).toBe(false);
  expect(run(g, ["--target", "sslip", "--ip", "1.2.3.4", "--yes"], { env: { STUB_SYSTEMD_ACTIVE: "0" } }).code).toBe(0);
  // once agreed next to that hub, re-runs of the same target do not ask again; a further hub does
  expect(run(g, ["--target", "sslip", "--ip", "1.2.3.4"], { env: { STUB_DOCKER_PS: "abc", STUB_SYSTEMD_ACTIVE: "0" } }).code).toBe(0);
  expect(run(g, ["--target", "sslip", "--ip", "1.2.3.4"], { env: { STUB_DOCKER_PS: "abc", STUB_SYSTEMD_ACTIVE: "0", STUB_DOCKER_OTHERS: "x" } }).code).toBe(3);

  // a second project in the same checkout would take over its one .env: refused even with --yes, .env untouched
  for (const extra of [[], ["--yes"]]) {
    const p = run(f, ["--target", "sslip", "--ip", "1.2.3.4", "--project", "hub2", ...extra]);
    expect(p.code, p.out).toBe(3);
    expect(p.out).toContain("one checkout runs one hub");
    expect(p.out).not.toContain("--project NAME");
    expect(read(f.env)).toBe(first);
  }
  expect(p_calls(f)).not.toContain("-p hub2");

  // a hand-written .env (README flow): refused, then backed up with --yes
  const h = fixture();
  writeFileSync(h.env, "DOMAIN=hub.example.com\n");
  expect(run(h, ["--target", "sslip", "--ip", "1.2.3.4"]).code).toBe(3);
  expect(run(h, ["--target", "sslip", "--ip", "1.2.3.4", "--yes"]).code).toBe(0);
  expect(read(join(h.state, "compose.env.bak"))).toBe("DOMAIN=hub.example.com\n");
});

test("secrets never reach output or any command line", () => {
  const f = fixture();
  const r = run(f, ["--target", "duckdns", "--domain", "myhub.duckdns.org", "--telegram-token", "-", "--owner-id", "7"], {
    input: TG + "\n", env: { DUCKDNS_TOKEN: DUCK },
  });
  expect(r.code, r.out).toBe(0);
  for (const s of [TG, DUCK]) {
    expect(r.out).not.toContain(s);
    expect(r.calls).not.toContain(s);
  }
  expect(read(f.env)).toContain("TG_BOT_TOKEN=" + TG);
  expect(read(join(f.log, "curl-K.stdin"))).toContain("token=" + DUCK); // the token travels on curl's stdin only
  // a token passed as a flag value (discouraged) is still never echoed, nor stored in a unit file
  const g = fixture();
  const t = run(g, ["--target", "tunnel", "--domain", "hub.example.com", "--tunnel-token", CFTOK, "--dry-run"]);
  expect(t.code, t.out).toBe(0);
  expect(t.out).not.toContain(CFTOK);
  expect(t.out).toContain("TUNNEL_TOKEN=***");
  const u = run(g, ["--target", "tunnel", "--domain", "hub.example.com"], { env: { TUNNEL_TOKEN: CFTOK } });
  expect(u.code, u.out).toBe(0);
  expect(u.out + u.calls).not.toContain(CFTOK);
  expect(read(join(g.tmp, "systemd/crosstalk-cloudflared.service"))).not.toContain(CFTOK);
});

test("duckdns: token file 0600, updater 0700, systemd timer as root or crontab otherwise, DNS wait", () => {
  const f = fixture();
  const r = run(f, ["--target", "duckdns", "--domain", "MyHub", "--duckdns-token", "-"], { input: DUCK + "\n" });
  expect(r.code, r.out).toBe(0);
  expect(mode(f.state)).toBe("700");
  expect(mode(join(f.state, "duckdns.env"))).toBe("600");
  expect(read(join(f.state, "duckdns.env"))).toBe(`DUCKDNS_DOMAIN=myhub\nDUCKDNS_TOKEN=${DUCK}\n`);
  expect(mode(join(f.state, "duckdns-update.sh"))).toBe("700");
  expect(read(join(f.state, "duckdns-update.sh"))).toContain("curl -fsS4 --max-time 30 -K -");
  expect(read(join(f.log, "curl-K.stdin"))).toContain("domains=myhub&token=" + DUCK + "&ip=1.2.3.4");
  expect(read(f.env)).toContain("DOMAIN=myhub.duckdns.org");
  expect(read(join(f.tmp, "systemd/crosstalk-duckdns.timer"))).toContain("OnUnitActiveSec=5min");
  expect(read(join(f.tmp, "systemd/crosstalk-duckdns.service"))).toContain(`ExecStart=${f.state}/duckdns-update.sh`);
  expect(r.calls).toContain("systemctl enable --now crosstalk-duckdns.timer");

  // not root: a crontab line, added once however often the wizard runs (token reused from the state file)
  const g = fixture();
  for (let i = 0; i < 2; i++) expect(run(g, ["--target", "duckdns", "--domain", "myhub"], { env: { STUB_UID: "1000", DUCKDNS_TOKEN: DUCK } }).code).toBe(0);
  const cron = read(join(g.log, "crontab")).trim().split("\n");
  expect(cron).toEqual([`*/5 * * * * ${g.state}/duckdns-update.sh >/dev/null 2>&1 # crosstalk-duckdns`]);
  expect(readdirSync(join(g.tmp, "systemd"))).toEqual([]);

  // DuckDNS says KO; DNS never catches up; a malformed token
  expect(run(fixture(), ["--target", "duckdns", "--domain", "myhub"], { env: { DUCKDNS_TOKEN: DUCK, STUB_DUCK_REPLY: "KO" } }).code).toBe(1);
  const d = run(fixture(), ["--target", "duckdns", "--domain", "myhub"], { env: { DUCKDNS_TOKEN: DUCK, STUB_RESOLVE: "9.9.9.9", CROSSTALK_DNS_TIMEOUT: "0" } });
  expect(d.code).toBe(1);
  expect(d.out).toContain("resolves to '9.9.9.9'");
  expect(run(fixture(), ["--target", "duckdns", "--domain", "myhub"], { env: { DUCKDNS_TOKEN: "nope" } }).code).toBe(2);
  expect(run(fixture(), ["--target", "duckdns", "--domain", "my_hub"], { env: { DUCKDNS_TOKEN: DUCK } }).code).toBe(2);
});

test("tunnel: quick tunnel URL becomes the hub's domain, loopback only; named tunnel token in a 0600 env file", () => {
  const f = fixture();
  const r = run(f, ["--target", "tunnel"]);
  expect(r.code, r.out).toBe(0);
  const env = read(f.env);
  for (const l of ["DOMAIN=quick-test-abc.trycloudflare.com", "PUBLIC_URL=https://quick-test-abc.trycloudflare.com\n",
    "COMPOSE_FILE=compose.yaml:compose.loopback.yaml", "LOOPBACK_PORT=47880\n", "HTTP_PORT=\n", "HTTPS_PORT=\n", "CLIENT_IP_HEADER=CF-Connecting-IP", "TRUSTED_PROXIES=private_ranges"]) expect(env).toContain(l);
  expect(r.calls).toContain("cloudflared tunnel --no-autoupdate --url http://127.0.0.1:47880");
  expect(r.out).toContain("URL changes whenever cloudflared restarts");
  expect(mode(join(f.state, "cloudflared-quick.log"))).toBe("600");

  const g = fixture();
  const n = run(g, ["--target", "tunnel", "--domain", "hub.example.com", "--tunnel-token", "-"], { input: CFTOK + "\n" });
  expect(n.code, n.out).toBe(0);
  expect(read(join(g.state, "cloudflared.env"))).toBe(`TUNNEL_TOKEN=${CFTOK}\n`);
  expect(mode(join(g.state, "cloudflared.env"))).toBe("600");
  const unit = read(join(g.tmp, "systemd/crosstalk-cloudflared.service"));
  expect(unit).toContain(`EnvironmentFile=${g.state}/cloudflared.env`);
  expect(unit).toContain("tunnel --no-autoupdate run");
  expect(n.calls).toContain("systemctl enable --now crosstalk-cloudflared.service");
  expect(read(g.env)).toContain("PUBLIC_URL=https://hub.example.com\n");
  expect(n.out).toContain("hub.example.com  ->  service HTTP  127.0.0.1:47880");
  // re-run keeps the named tunnel without asking for anything again
  expect(run(g, ["--target", "tunnel"], { env: { STUB_DOCKER_PS: "abc" } }).code).toBe(0);
  expect(read(g.env)).toContain("DOMAIN=hub.example.com");

  expect(run(fixture(["cloudflared"]), ["--target", "tunnel"]).code).toBe(5);
  expect(run(fixture(), ["--target", "tunnel", "--domain", "hub.example.com"]).code).toBe(2); // no token
});

test("tailscale: HTTPS on the tailnet name through tailscale serve (or funnel), Caddy on loopback", () => {
  const f = fixture();
  const r = run(f, ["--target", "tailscale"], { env: { STUB_TS_JSON: TS_JSON() } });
  expect(r.code, r.out).toBe(0);
  const env = read(f.env);
  for (const l of ["DOMAIN=box.tail1234.ts.net\n", "PUBLIC_URL=https://box.tail1234.ts.net\n", "COMPOSE_FILE=compose.yaml:compose.loopback.yaml",
    "LOOPBACK_PORT=47880\n", "CLIENT_IP_HEADER=X-Forwarded-For"]) expect(env).toContain(l);
  expect(r.calls).toContain("tailscale serve --bg http://127.0.0.1:47880");
  expect(r.calls).not.toContain("funnel");
  expect(r.out).toContain("Only machines on your tailnet");

  const g = fixture();
  const fu = run(g, ["--target", "tailscale", "--funnel"], { env: { STUB_TS_JSON: TS_JSON() } });
  expect(fu.code, fu.out).toBe(0);
  expect(fu.calls).toContain("tailscale funnel --bg http://127.0.0.1:47880");

  const nc = run(fixture(), ["--target", "tailscale"], { env: { STUB_TS_JSON: TS_JSON("null") } });
  expect(nc.code).toBe(5);
  expect(nc.out).toContain("HTTPS Certificates");
  expect(run(fixture(), ["--target", "tailscale"], { env: { STUB_TS_JSON: TS_JSON(undefined, "Stopped") } }).code).toBe(5);
  expect(run(fixture(["tailscale"]), ["--target", "tailscale"]).code).toBe(5);
});

test("cloud templates: Fly keeps one machine on a volume with a health check; Oracle cloud-init runs the wizard without an invite", () => {
  const fly = Bun.TOML.parse(read(join(ROOT, "deploy/fly/fly.toml"))) as any;
  expect(fly.build.dockerfile).toBe("deploy/fly/Dockerfile");
  expect(fly.mounts.destination).toBe("/data");
  expect(fly.http_service).toMatchObject({ internal_port: 8080, force_https: true, auto_stop_machines: "off", min_machines_running: 1 });
  expect(fly.http_service.checks[0].path).toBe("/v1/health");
  expect(fly.env.DOMAIN).toBe(`${fly.app}.fly.dev`);
  for (const f of ["deploy/fly/Dockerfile", "deploy/fly/start.sh", "deploy/fly/crossctl-admin", "deploy/compose/Caddyfile.loopback"]) expect(existsSync(join(ROOT, f)), f).toBe(true);

  const ci = read(join(ROOT, "deploy/oracle/cloud-init.yaml"));
  expect(ci.startsWith("#cloud-config\n")).toBe(true);
  const y = Bun.YAML.parse(ci) as any;
  expect(y.packages).toEqual(expect.arrayContaining(["docker.io", "docker-compose-v2", "git"]));
  expect(y.runcmd.at(-1)).toEqual(["/opt/crosstalk/scripts/crosstalk-hub-init", "--target", "sslip", "--yes", "--no-invite"]);
  expect(ci).not.toMatch(/token\s*[:=]\s*\S/i);
});

test("single-container start: a client-IP header is trusted only behind a declared proxy", () => {
  // stubs: id (not root), caddy records what it would trust, crosstalk-hub exits at once
  const tmp = mkdtempSync(join(tmpdir(), "hub-start-")), bin = join(tmp, "bin");
  mkdirSync(bin);
  const stub = (n: string, body: string) => writeFileSync(join(bin, n), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub("id", 'echo 1000');
  stub("caddy", `echo "header=\${CLIENT_IP_HEADER:-} trusted=\${TRUSTED_PROXIES:-}" > "${tmp}/caddy.env"`);
  stub("crosstalk-hub", "exit 0");
  const start = (env: Record<string, string>) => {
    const r = Bun.spawnSync(["bash", join(ROOT, "deploy/fly/start.sh")], { env: { PATH: `${bin}:/usr/bin:/bin`, ...env } });
    return { code: r.exitCode, err: r.stderr.toString(), caddy: existsSync(join(tmp, "caddy.env")) ? read(join(tmp, "caddy.env")).trim() : "" };
  };
  // a header with no declared proxy: refused before anything runs
  const half = start({ CLIENT_IP_HEADER: "X-Forwarded-For" });
  expect(half.code).toBe(1);
  expect(half.err).toContain("TRUSTED_PROXIES");
  expect(half.caddy).toBe("");
  // nothing declared, no known platform: no header is trusted (a spoofed one is ignored)
  expect(start({}).caddy).toBe("header= trusted=");
  // Railway detected: X-Forwarded-For (strict, right to left) from private ranges
  expect(start({ RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app" }).caddy).toBe("header=X-Forwarded-For trusted=private_ranges");
  // Fly: fly.toml declares both
  expect(start({ CLIENT_IP_HEADER: "Fly-Client-IP", TRUSTED_PROXIES: "private_ranges" }).caddy).toBe("header=Fly-Client-IP trusted=private_ranges");
  // the image itself never sets a header
  expect(read(join(ROOT, "deploy/fly/Dockerfile"))).not.toContain("CLIENT_IP_HEADER");
  // without TRUSTED_PROXIES the Caddyfile trusts only a documentation address no peer has
  expect(read(join(ROOT, "deploy/compose/Caddyfile.loopback"))).toContain("trusted_proxies static {$TRUSTED_PROXIES:192.0.2.255/32}");
});

test("loopback override pins its own 127.0.0.1 mapping, whatever HTTP_PORT says", () => {
  const y = Bun.YAML.parse(read(join(ROOT, "deploy/compose/compose.loopback.yaml")).replace("!override", "")) as any;
  expect(y.services.caddy.ports).toEqual(["127.0.0.1:${LOOPBACK_PORT:-47880}:80"]);
  expect(read(join(ROOT, "deploy/compose/compose.loopback.yaml"))).toContain("ports: !override");
  const r = run(fixture(), ["--target", "tunnel", "--http-port", "127.0.0.1:39001"]);
  expect(r.code, r.out).toBe(0);
});

test("invites: only to a terminal unless --print-invite, never after a failed health check", () => {
  const f = fixture();
  const r = run(f, ["--target", "sslip", "--ip", "1.2.3.4"]);
  expect(r.code, r.out).toBe(0);
  expect(r.calls).not.toContain("crossctl-admin invite");
  expect(r.out).toContain("Output is not a terminal, so no invite was minted");
  const h = run(fixture(), ["--target", "sslip", "--ip", "1.2.3.4", "--print-invite"], { env: { STUB_HEALTH_RC: "7" } });
  expect(h.code, h.out).toBe(0);
  expect(h.calls).not.toContain("crossctl-admin invite");
  expect(h.out).toContain("No invite minted while the hub does not answer");
});

test("a live but unrelated pid never makes a stale quick-tunnel URL reused", () => {
  const f = fixture();
  mkdirSync(f.state, { mode: 0o700 });
  writeFileSync(join(f.state, "cloudflared-quick.pid"), `${process.pid}\n`); // alive, but bun, not cloudflared
  writeFileSync(join(f.state, "cloudflared-quick.log"), "https://old-dead.trycloudflare.com\n");
  const r = run(f, ["--target", "tunnel"]);
  expect(r.code, r.out).toBe(0);
  expect(r.out).not.toContain("already running");
  expect(read(f.env)).toContain("DOMAIN=quick-test-abc.trycloudflare.com");
});

test("as root the state dir, its ancestors and its contents must be root's own and not writable by others", () => {
  const fs = require("node:fs");
  const duck = (f: F, state: string, env: Record<string, string> = {}) =>
    run(f, ["--target", "duckdns", "--domain", "myhub", "--state-dir", state], { env: { DUCKDNS_TOKEN: DUCK, ...env } });
  const refused = (r: { code: number | null; out: string }, what: string) => {
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain(what);
    expect(r.calls).not.toContain("compose up");
  };
  // an ancestor writable by others, sticky or not (/tmp)
  const f = fixture();
  refused(duck(f, join(f.tmp, "st")), "writable by group or others");
  const open = join(SAFE, "open-" + Math.random().toString(36).slice(2));
  fs.mkdirSync(open, { mode: 0o755 }); fs.chmodSync(open, 0o777);
  refused(duck(f, join(open, "st")), "writable by group or others");
  // a symlink as the state dir
  const real = join(SAFE, "real-" + Math.random().toString(36).slice(2)), link = real + "-link";
  fs.mkdirSync(real, { mode: 0o700 }); fs.symlinkSync(real, link);
  refused(duck(f, link), "is a symlink");
  // the state dir itself writable by others; a file inside writable by others; a link inside
  const g = fixture();
  fs.mkdirSync(g.state, { mode: 0o700 }); fs.chmodSync(g.state, 0o733);
  refused(duck(g, g.state), "writable by group or others");
  fs.chmodSync(g.state, 0o700);
  fs.writeFileSync(join(g.state, "duckdns-update.sh"), "#!/bin/sh\n", { mode: 0o666 }); fs.chmodSync(join(g.state, "duckdns-update.sh"), 0o666);
  refused(duck(g, g.state), "duckdns-update.sh");
  fs.rmSync(join(g.state, "duckdns-update.sh")); fs.symlinkSync("/etc/hostname", join(g.state, "duckdns.env"));
  refused(duck(g, g.state), "duckdns.env");
  fs.rmSync(join(g.state, "duckdns.env"));
  expect(duck(fixture(), g.state).code).toBe(0); // clean again: accepted
  if (REAL_ROOT) {
    // not root-owned: the dir itself, or a file inside
    const h = fixture();
    fs.mkdirSync(h.state, { mode: 0o700 }); fs.chownSync(h.state, 1000, 1000);
    refused(duck(h, h.state), "not owned by root");
    fs.chownSync(h.state, 0, 0);
    fs.writeFileSync(join(h.state, "cloudflared.env"), "", { mode: 0o600 }); fs.chownSync(join(h.state, "cloudflared.env"), 1000, 1000);
    refused(duck(h, h.state), "cloudflared.env");
  }
  // not root: the user's own dir works; a symlink is still refused
  const u = fixture();
  expect(duck(u, u.state, { STUB_UID: "1000" }).code).toBe(0);
  refused(duck(fixture(), link, { STUB_UID: "1000" }), "is a symlink");
});
