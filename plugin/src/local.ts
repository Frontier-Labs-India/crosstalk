// Local mode: the same hub, bound to 127.0.0.1 on this machine, run as a user service (systemd --user on Linux, launchd
// on macOS, untested) or, where neither is available (containers, WSL without systemd), started on demand by claudex.
// Its database is under ~/.local/share/claude-cross/local/ (install.sh carries that directory across updates).
// No Telegram (TG_* never reach it), no TLS (loopback only): approvals stay as Claude Code's own permission prompts.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 47801;
export const UNIT = "crosstalk-local";
export const LABEL = "in.frontier-labs.crosstalk-local";

export function localPaths(env: Record<string, string | undefined> = process.env) {
  const home = env.HOME || homedir();
  const dir = join(home, ".local", "share", "claude-cross", "local");
  return {
    home, dir, db: join(dir, "hub.db"), conf: join(dir, "local.json"), pid: join(dir, "hub.pid"), log: join(dir, "hub.log"),
    unit: join(home, ".config", "systemd", "user", `${UNIT}.service`),
    plist: join(home, "Library", "LaunchAgents", `${LABEL}.plist`),
  };
}
export type LocalPaths = ReturnType<typeof localPaths>;

/** The port local mode is on, or null when local mode is off. */
export function localPort(p: LocalPaths): number | null {
  try { const n = JSON.parse(readFileSync(p.conf, "utf8"))?.port; return Number.isInteger(n) && n > 0 && n < 65536 ? n : null; } catch { return null; }
}
export const hubUrl = (port: number) => `http://127.0.0.1:${port}`;

// The hub writes its pid (HUB_PID_FILE); a live pid there means the hub on the port is ours, not another program's.
export function ownHubAlive(p: LocalPaths): boolean {
  try { process.kill(Number(readFileSync(p.pid, "utf8")), 0); return true; } catch { return false; }
}
export async function healthy(port: number): Promise<boolean> {
  try { return (await fetch(`${hubUrl(port)}/v1/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
}
export async function portBusy(port: number): Promise<boolean> {
  try { const s = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }); s.end(); return true; } catch { return false; }
}

// Only what the hub needs: never the user's shell environment (a TG_BOT_TOKEN there must not turn a local hub into a bot).
export function hubEnv(p: LocalPaths, port: number): Record<string, string> {
  return { HOME: p.home, PATH: process.env.PATH ?? "/usr/bin:/bin", HUB_DB: p.db, HUB_PORT: String(port), HUB_PID_FILE: p.pid };
}

// systemd: % starts a specifier everywhere (%%), and ExecStart/Environment words are quoted; WorkingDirectory= is never
// unquoted by systemd (a quoted path is "not absolute"), so it takes the bare path.
const pct = (s: string) => s.replace(/%/g, "%%");
const q = (s: string) => `"${pct(s).replace(/["\\]/g, "\\$&")}"`;
const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function unitText(bun: string, main: string, p: LocalPaths, port: number): string {
  const env = Object.entries(hubEnv(p, port)).map(([k, v]) => q(`${k}=${v}`)).join(" ");
  return `[Unit]
Description=crosstalk local hub (127.0.0.1:${port} only)

[Service]
ExecStart=${q(bun)} --no-env-file ${q(main)}
WorkingDirectory=${pct(p.dir)}
Environment=${env}
UMask=0077
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
}
export function plistText(bun: string, main: string, p: LocalPaths, port: number): string {
  const env = Object.entries(hubEnv(p, port)).map(([k, v]) => `<key>${x(k)}</key><string>${x(v)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${x(bun)}</string><string>--no-env-file</string><string>${x(main)}</string></array>
<key>EnvironmentVariables</key><dict>${env}</dict>
<key>WorkingDirectory</key><string>${x(p.dir)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>Umask</key><integer>63</integer>
<key>StandardErrorPath</key><string>${x(p.log)}</string>
</dict></plist>
`;
}

const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const systemdUser = () => process.platform === "linux" && run("systemctl", ["--user", "show-environment"]);

/** Starts the local hub; returns how it runs. The caller has checked the port is free or already ours. */
export function startHub(bun: string, main: string, p: LocalPaths, port: number): "systemd" | "launchd" | "on demand" {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  chmodSync(p.dir, 0o700);
  if (systemdUser()) {
    mkdirSync(join(p.unit, ".."), { recursive: true });
    writeFileSync(p.unit, unitText(bun, main, p, port));
    if (run("systemctl", ["--user", "daemon-reload"]) && run("systemctl", ["--user", "enable", `${UNIT}.service`]) && run("systemctl", ["--user", "restart", `${UNIT}.service`])) return "systemd";
  } else if (process.platform === "darwin") { // ponytail: written, not yet run on a Mac
    mkdirSync(join(p.plist, ".."), { recursive: true });
    writeFileSync(p.plist, plistText(bun, main, p, port));
    const dom = `gui/${process.getuid?.()}`;
    run("launchctl", ["bootout", dom, p.plist]);
    if (run("launchctl", ["bootstrap", dom, p.plist])) return "launchd";
  }
  // On demand: a detached hub that outlives this process; claudex starts it again when it is not running.
  const log = openSync(p.log, "a", 0o600);
  const old = process.umask(0o077); // inherited by the hub: hub.db and its WAL private, as with the units' UMask
  try { spawn(bun, ["--no-env-file", main], { cwd: p.dir, env: hubEnv(p, port), detached: true, stdio: ["ignore", log, log] }).unref(); } finally { process.umask(old); }
  return "on demand";
}

/** Restarts the hub through its service manager (a SIGTERM alone races KeepAlive/Restart=); false when it has none. */
export function restartManaged(p: LocalPaths): boolean {
  if (existsSync(p.unit)) return run("systemctl", ["--user", "restart", `${UNIT}.service`]);
  if (existsSync(p.plist)) return run("launchctl", ["kickstart", "-k", `gui/${process.getuid?.()}/${LABEL}`]);
  return false;
}

/** Stops the local hub and removes its service definition (the database stays). */
export function stopHub(p: LocalPaths) {
  if (existsSync(p.unit)) {
    run("systemctl", ["--user", "disable", "--now", `${UNIT}.service`]);
    rmSync(p.unit, { force: true });
    run("systemctl", ["--user", "daemon-reload"]);
  }
  if (existsSync(p.plist)) { run("launchctl", ["bootout", `gui/${process.getuid?.()}`, p.plist]); rmSync(p.plist, { force: true }); }
  // ponytail: trusts the pid file (a reused pid after a crash would get the SIGTERM); check /proc/<pid>/cmdline if it bites.
  if (ownHubAlive(p)) try { process.kill(Number(readFileSync(p.pid, "utf8")), "SIGTERM"); } catch {}
}

/** A peer name for a project directory: its basename, made to fit PEER_NAME and kept off the reserved hub names. */
export function nameFor(dir: string): string {
  let n = (dir.split("/").filter(Boolean).at(-1) ?? "").toLowerCase().replace(/[^a-z0-9._@-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 56).replace(/-+$/, "");
  if (!n) n = "project";
  if (n === "hub" || /^hub[-@._]/.test(n)) n = `p-${n}`;
  return n;
}
