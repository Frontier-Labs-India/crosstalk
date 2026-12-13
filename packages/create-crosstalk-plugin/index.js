// create-crosstalk-plugin: checks for claude and bun, then downloads and runs the official crosstalk installer.
// It never pipes a download into a shell: the script is saved to a private temp file, its URL, size and SHA-256 are
// printed with the exact command, and it runs only after a "y" on a terminal or with --yes.
// Node built-ins only (no dependencies). Every side effect goes through `deps`, so the tests stub the network.
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants as osc, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";

export const DEFAULT_ORIGIN = "https://crosstalk.frontier-labs.in";
const MAX_BYTES = 1024 * 1024; // the installer is ~20 KiB; anything near this is not it

export const USAGE = `usage: npx create-crosstalk-plugin [--yes] [--hub https://<your-hub>] [<invite-code> <machine-name>]

  no arguments            local mode: a hub on 127.0.0.1 for the projects on this machine
  <code> <name>           join a hub with an invite code (use --hub with your hub's address)
  --hub https://<host>    download the installer your own hub serves (<host>/install.sh)
                          instead of ${DEFAULT_ORIGIN}/install.sh
  --yes, -y               do not ask before running the installer (needed without a terminal)

Run it in the project directory you want to connect. The installer is printed before it runs.`;

/** https://host[:port] only: no path, query, credentials or plain http. Returns the origin or null. */
export function checkOrigin(s) {
  return /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(s) ? s : null;
}

/** { yes, help, origin, args } or { error }. Everything that is not an option is forwarded to the installer. */
export function parseArgs(argv) {
  const out = { yes: false, help: false, origin: DEFAULT_ORIGIN, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--hub" || a.startsWith("--hub=")) {
      const v = a === "--hub" ? argv[++i] : a.slice(6);
      const o = checkOrigin((v ?? "").replace(/\/+$/, ""));
      if (!o) return { error: `--hub needs an https origin such as https://hub.example.com (got '${v ?? ""}')` };
      out.origin = o;
    } else if (a.startsWith("-")) return { error: `unknown option ${a}` };
    else out.args.push(a);
  }
  if (out.args.length > 2) return { error: "at most two arguments: <invite-code> <machine-name>" };
  return out;
}

/** Is an executable `name` on PATH? */
export function onPath(name, env = process.env) {
  for (const dir of (env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, name), constants.X_OK); return true; } catch {}
  }
  return false;
}

const shq = (s) => (/^[A-Za-z0-9._@\/:=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export const realDeps = {
  fetch: (url, init) => fetch(url, init),
  which: (name) => onPath(name),
  isTTY: () => !!(process.stdin.isTTY && process.stdout.isTTY),
  ask: (q) => new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => { rl.close(); res(a); });
  }),
  tmp: () => mkdtempSync(join(tmpdir(), "crosstalk-install-")),
  write: (file, data) => writeFileSync(file, data, { mode: 0o600 }),
  rm: (dir) => rmSync(dir, { recursive: true, force: true }),
  // stdio inherited: the installer talks to the user directly and reads the terminal for the machine name.
  // Ctrl-C reaches the installer through the terminal; this process ignores it meanwhile, so run() still removes the
  // temp dir once the installer has stopped.
  spawn: (cmd, args) => new Promise((res) => {
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const done = (code) => { process.off("SIGINT", ignore); res(code); };
    const p = nodeSpawn(cmd, args, { stdio: "inherit" });
    p.on("error", () => done(127));
    p.on("exit", (code, sig) => done(code ?? 128 + (osc.signals[sig] ?? 0)));
  }),
  out: (s) => process.stdout.write(s + "\n"),
  err: (s) => process.stderr.write(s + "\n"),
};

/** Runs the whole flow; resolves to the process exit code. */
export async function run(argv, deps = realDeps) {
  const { out, err } = deps;
  const p = parseArgs(argv);
  if (p.error) { err(`create-crosstalk-plugin: ${p.error}`); err(USAGE); return 2; }
  if (p.help) { out(USAGE); return 0; }

  if (!deps.which("claude")) { err("create-crosstalk-plugin: 'claude' (Claude Code) is not on PATH; install it first: https://code.claude.com/docs/en/quickstart"); return 1; }
  for (const tool of ["bash", "curl"]) {
    if (!deps.which(tool)) { err(`create-crosstalk-plugin: '${tool}' is required by the installer; install it with your package manager`); return 1; }
  }
  out("create-crosstalk-plugin: Claude Code found");
  if (deps.which("bun")) out("create-crosstalk-plugin: bun found");
  else out("create-crosstalk-plugin: bun not found; the installer will install it with the official script from https://bun.sh/install");

  const url = `${p.origin}/install.sh`;
  if (!p.yes && !deps.isTTY()) {
    err(`create-crosstalk-plugin: not on a terminal, so there is no one to confirm; re-run with --yes to run ${url}`);
    return 1;
  }

  out(`create-crosstalk-plugin: downloading the installer from ${url}`);
  let body, final;
  try {
    const res = await deps.fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
    final = res.url || url;
    // Same origin only: what you review (the printed URL) is where the script came from.
    if (!final.startsWith("https://") || new URL(final).origin !== p.origin) {
      err(`create-crosstalk-plugin: the download was redirected to ${final}, away from ${p.origin}; not running it`);
      return 1;
    }
    if (!res.ok) { err(`create-crosstalk-plugin: download failed: HTTP ${res.status} from ${final}`); return 1; }
    if (Number(res.headers?.get?.("content-length") ?? 0) > MAX_BYTES) { err(`create-crosstalk-plugin: ${final} is too large to be the installer; not running it`); return 1; }
    body = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    err(`create-crosstalk-plugin: download failed: ${e && e.message ? e.message : e}`);
    return 1;
  }
  if (body.length === 0 || body.length > MAX_BYTES || !body.subarray(0, 2).equals(Buffer.from("#!"))) {
    err(`create-crosstalk-plugin: ${final} did not return a shell script; not running it`);
    return 1;
  }

  const dir = deps.tmp();
  try {
    const file = join(dir, "install.sh");
    deps.write(file, body);
    const sha = createHash("sha256").update(body).digest("hex");
    const cmd = ["bash", file, ...p.args];
    out("");
    out(`  installer  ${final}`);
    out(`  saved to   ${file} (${body.length} bytes)`);
    out(`  sha256     ${sha}`);
    out(`  command    ${cmd.map(shq).join(" ")}`);
    out(`  read it    curl -fsSL ${final} | less`);
    out("");
    if (!p.yes) {
      const a = (await deps.ask("Run this installer now? [y/N] ")).trim().toLowerCase();
      if (a !== "y" && a !== "yes") { out("create-crosstalk-plugin: not run; nothing was installed"); return 1; }
    }
    return await deps.spawn(cmd[0], cmd.slice(1));
  } finally {
    deps.rm(dir);
  }
}
