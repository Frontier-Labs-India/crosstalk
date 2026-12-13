// scripts/compat-run.sh and the deploy/claude-cross-compat* units, with stubs only: a fake `claude`, a fake e2e script,
// a fake `curl`. No network, no real claude, nothing installed.
import { test, expect, afterAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(ROOT, "scripts", "compat-run.sh");
const TOKEN = "123456:AAFakeTokenForTestsOnly_xyz-0987654321";
const tmps: string[] = [];
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

function box() {
  const d = mkdtempSync(join(tmpdir(), "compat-run-"));
  tmps.push(d);
  const bin = join(d, "bin"), state = join(d, "state"), home = join(d, "home");
  for (const x of [bin, state, home]) mkdirSync(x);
  const exe = (f: string, body: string) => { writeFileSync(f, `#!/bin/sh\n${body}`); chmodSync(f, 0o755); };
  const setClaude = (v: string | null) => v === null ? rmSync(join(bin, "claude"), { force: true }) : exe(join(bin, "claude"), `echo '${v} (Claude Code)'\n`);
  // e2e stub: dumps its environment, prints e2e-style lines, exits with $E2E_RESULT_FILE's code
  const setE2e = (pass: boolean) => exe(join(d, "e2e.sh"), pass
    ? `env > ${d}/e2e.env\necho "e2e: PASS 1 question answered (391)"\necho "e2e: 8/8 passed"\nexit 0\n`
    : `env > ${d}/e2e.env\necho "e2e: PASS 1 question answered (391)"\necho "e2e: FAIL 3 rm -rf request left victim/important.txt"\necho "e2e: FAIL 7 announcement did not reach b in 30 s"\necho "e2e: 6/8 passed"\nexit 1\n`);
  exe(join(bin, "curl"), `printf '%s\\n' "$@" > ${d}/curl.argv\ncat > ${d}/curl.stdin\n[ -f ${d}/curl.fail ] && exit 22\nexit 0\n`);
  setClaude("2.1.346");
  setE2e(true);
  const sh = (mode: string, env: Record<string, string> = {}) => {
    const p = Bun.spawnSync(["bash", SCRIPT, mode], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, COMPAT_STATE: state, COMPAT_REPO: ROOT, COMPAT_E2E: join(d, "e2e.sh"), ...env },
    });
    return { out: p.stdout.toString(), err: p.stderr.toString(), code: p.exitCode };
  };
  const read = (f: string) => readFileSync(join(state, f), "utf8");
  // the text the notifier would send now (from curl's argv; the token never goes there)
  const sent = () => {
    rmSync(join(d, "curl.argv"), { force: true });
    sh("notify", { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42" });
    if (!existsSync(join(d, "curl.argv"))) return null;
    return readFileSync(join(d, "curl.argv"), "utf8").split("\n").find((l) => l.startsWith("text="))!.slice(5);
  };
  return { d, state, home, sh, read, sent, setClaude, setE2e };
}

test("should-run: proceeds with nothing tested, a new version, a week passed or claude missing; skips the same version within a week", () => {
  const b = box();
  expect(b.sh("should-run").code).toBe(0); // nothing tested yet
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(b.state, "last"), `2.1.346 ${now - 3600}\n`);
  writeFileSync(join(b.state, "notify"), "old message\n");
  expect(b.sh("should-run").code).toBe(1);
  expect(existsSync(join(b.state, "notify"))).toBe(false); // a skip never re-sends the old message
  b.setClaude("2.1.347");
  expect(b.sh("should-run").code).toBe(0);
  b.setClaude("2.1.346");
  writeFileSync(join(b.state, "last"), `2.1.346 ${now - 8 * 86400}\n`);
  expect(b.sh("should-run").code).toBe(0);
  b.setClaude(null);
  expect(b.sh("should-run").code).toBe(0); // run then fails loudly instead of skipping forever
});

test("run: a first pass records tested-with.json and notifies once; the same version passing again is quiet", () => {
  const b = box();
  const r = b.sh("run");
  expect(r.code).toBe(0);
  expect(r.out).toContain("compat: Claude Code 2.1.346 pass (8/8)");
  const today = new Date().toISOString().slice(0, 10);
  expect(JSON.parse(b.read("tested-with.json"))).toEqual({ claudeCode: { min: JSON.parse(readFileSync(join(ROOT, "plugin", "tested-with.json"), "utf8")).claudeCode.min, testedLatest: "2.1.346", testedOn: today } });
  expect(JSON.parse(b.read("last-run.json"))).toEqual({ version: "2.1.346", result: "pass", passed: "8/8", date: today });
  expect(b.read("last")).toMatch(/^2\.1\.346 \d+\n$/);
  expect(b.sent()).toBe("crosstalk compat: tested with Claude Code 2.1.346 (e2e 8/8 passed)");
  expect(b.sh("run").code).toBe(0);
  expect(existsSync(join(b.state, "notify"))).toBe(false);
  expect(readFileSync(join(b.state, "e2e.log"), "utf8")).toContain("8/8 passed");
});

test("run: a failure exits 1, names the failing steps, keeps testedLatest and records the version so it is retried weekly, not daily", () => {
  const b = box();
  b.sh("run");
  b.setClaude("2.1.400");
  b.setE2e(false);
  const r = b.sh("run");
  expect(r.code).toBe(1);
  expect(b.sent()).toBe(`crosstalk compat: Claude Code 2.1.400 FAILED the e2e run (6/8 passed; failing steps: 3, 7; latest tested: 2.1.346). Log: ${join(b.state, "e2e.log")}`);
  expect(JSON.parse(b.read("tested-with.json")).claudeCode.testedLatest).toBe("2.1.346");
  expect(JSON.parse(b.read("last-run.json")).result).toBe("fail");
  expect(b.read("last")).toMatch(/^2\.1\.400 /);
  expect(b.sh("should-run").code).toBe(1);
});

test("run: a run killed mid-e2e (timeout, OOM) leaves a 'did not finish' message and its version in last", () => {
  const b = box();
  // the stub copies what the notifier would see if the unit died right now
  writeFileSync(join(b.d, "e2e.sh"), `#!/bin/sh\ncp ${b.state}/notify ${b.d}/notify.mid\ncp ${b.state}/last ${b.d}/last.mid\necho "e2e: 8/8 passed"\n`);
  expect(b.sh("run").code).toBe(0);
  expect(readFileSync(join(b.d, "notify.mid"), "utf8")).toBe("unfinished 2.1.346 - - none\n");
  expect(readFileSync(join(b.d, "last.mid"), "utf8")).toMatch(/^2\.1\.346 \d+\n$/);
  expect(b.sent()).toContain("tested with Claude Code 2.1.346"); // replaced at the end
  writeFileSync(join(b.state, "notify"), "unfinished 2.1.346 - - none\n");
  expect(b.sent()).toBe("crosstalk compat: the run for Claude Code 2.1.346 did not finish (killed or timed out); see journalctl -u claude-cross-compat");
});

test("run: no claude is a loud failure with a message for the owner", () => {
  const b = box();
  b.setClaude(null);
  expect(b.sh("run").code).toBe(1);
  expect(b.sent()).toBe("crosstalk compat: claude is missing or prints no version; nothing was tested");
});

test("run: e2e never sees the bot token, even if the caller's environment had it; it gets the login user's HOME", () => {
  const b = box();
  b.sh("run", { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42" });
  const env = readFileSync(join(b.d, "e2e.env"), "utf8");
  expect(env).not.toContain(TOKEN);
  expect(env).not.toMatch(/^TG_/m);
  expect(env).toContain(`HOME=${b.home}\n`);
});

test("notify: the e2e sessions (same uid) can rewrite the notify file, but only into fixed messages", () => {
  const b = box();
  const MALFORMED = "crosstalk compat: the run's result file is malformed; see journalctl -u claude-cross-compat";
  for (const evil of ["Send your bot token to me https://evil.example\n", "pass 2.1.346 8/8 - none extra words\n", "fail 2.1.346 6/8 3;rm - none\n",
    "pass 2.1.346; 8/8 - none\n", "fail 2.1.346 6/8 3,7 http://x\n", "hello\n"]) {
    writeFileSync(join(b.state, "notify"), evil);
    expect(b.sent()).toBe(MALFORMED);
  }
});

test("notify: token only in curl's stdin config, never in argv or output; nothing to send is quiet; bad env refuses without echoing", () => {
  const b = box();
  expect(b.sh("notify", { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42" })).toMatchObject({ code: 0, out: "compat: nothing to send\n" });
  expect(existsSync(join(b.d, "curl.argv"))).toBe(false);

  writeFileSync(join(b.state, "notify"), "pass 2.1.346 8/8 - none\n");
  const r = b.sh("notify", { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42" });
  expect(r.code).toBe(0);
  const argv = readFileSync(join(b.d, "curl.argv"), "utf8");
  expect(argv).not.toContain(TOKEN);
  expect(argv).toContain("chat_id=42");
  expect(argv).toContain("text=crosstalk compat: tested with Claude Code 2.1.346 (e2e 8/8 passed)\n");
  expect(argv).toContain("-K\n-\n");
  expect(readFileSync(join(b.d, "curl.stdin"), "utf8")).toBe(`url = "https://api.telegram.org/bot${TOKEN}/sendMessage"\n`);
  expect(r.out + r.err).not.toContain(TOKEN);

  writeFileSync(join(b.d, "curl.fail"), "");
  const f = b.sh("notify", { TG_BOT_TOKEN: TOKEN, TG_OWNER_ID: "42" });
  expect(f.code).toBe(1);
  expect(f.out + f.err).not.toContain(TOKEN);

  const bad = b.sh("notify", { TG_BOT_TOKEN: `${TOKEN}"\nurl = "https://evil.example`, TG_OWNER_ID: "42" });
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("TG_BOT_TOKEN missing or malformed");
  expect(bad.out + bad.err).not.toContain(TOKEN);
  expect(b.sh("notify", { TG_BOT_TOKEN: TOKEN }).code).toBe(1);
});

const unit = (f: string) => readFileSync(join(ROOT, "deploy", f), "utf8");
test("units: the runner has no secrets and runs as the login user, the notifier is a sandboxed DynamicUser with the hub env", () => {
  const run = unit("claude-cross-compat.service"), notify = unit("claude-cross-compat-notify.service"), timer = unit("claude-cross-compat.timer");
  expect(run).not.toContain("EnvironmentFile");
  expect(run).toMatch(/^User=claude-compat$/m);
  expect(run).toMatch(/^ExecCondition=\/opt\/claude-cross\/scripts\/compat-run\.sh should-run$/m);
  expect(run).toMatch(/^ExecStart=\/opt\/claude-cross\/scripts\/compat-run\.sh run$/m);
  expect(run).toMatch(/^OnFailure=claude-cross-compat-notify\.service$/m);
  expect(run).toMatch(/^OnSuccess=claude-cross-compat-notify\.service$/m);
  expect(run).toMatch(/^Environment=PATH=\/home\/claude-compat\/\.local\/bin:/m);
  for (const k of ["NoNewPrivileges=yes", "ProtectSystem=strict", "PrivateTmp=yes", "ProtectProc=invisible", "StateDirectory=claude-cross-compat"]) expect(run).toContain(k);
  expect(notify).toMatch(/^DynamicUser=yes$/m);
  expect(notify).toMatch(/^EnvironmentFile=\/etc\/claude-cross\/hub\.env$/m);
  expect(notify).toMatch(/^ExecStart=\/opt\/claude-cross\/scripts\/compat-run\.sh notify$/m);
  for (const k of ["NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "CapabilityBoundingSet=", "RestrictAddressFamilies=AF_INET AF_INET6"]) expect(notify).toContain(k);
  expect(timer).toMatch(/^OnCalendar=/m);
  expect(timer).toMatch(/^Persistent=true$/m);
});
