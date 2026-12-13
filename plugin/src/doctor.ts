// crossctl doctor: plain-text health checks, exit 0 when nothing failed, 1 otherwise. "Newer than tested" is a note,
// never a failure. --guard is claudex's pre-launch check: silent inside the tested range, one stderr line when newer,
// exit 3 (claudex refuses) only when claude is older than the minimum; no usable `claude --version` never blocks.
// Bun built-ins and plugin/src only (crossctl runs before `bun install`). Never connects as the peer (R19).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadPeerConfig, peerFiles } from "./config";
import { listenerIsMine, listenerUids, loopbackRefusal } from "./listener";
import { healthy, localPaths, localPort } from "./local";
import { newer, OWN_VERSION, pinnedBase } from "./update";

// The minimum lives in plugin/tested-with.json; this is only the fallback for a missing or malformed file (a test keeps
// the two equal). 2.1.81: permission relay, which the Telegram approvals need (--channels itself arrived in 2.1.80).
export const MIN_CLAUDE = "2.1.81";
export const PLUGIN_ID = "crosstalk@crosstalk";
export type Tested = { min: string; testedLatest: string; testedOn: string };

/** plugin/tested-with.json (shipped in the bundle); a missing or malformed file falls back to the minimum alone. */
export function readTested(): Tested {
  try {
    const t = JSON.parse(readFileSync(new URL("../tested-with.json", import.meta.url), "utf8"))?.claudeCode;
    if ([t?.min, t?.testedLatest].every((v) => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v))) return { min: t.min, testedLatest: t.testedLatest, testedOn: String(t.testedOn ?? "") };
  } catch {}
  return { min: MIN_CLAUDE, testedLatest: MIN_CLAUDE, testedOn: "" };
}

/** x.y.z from `claude --version` ("2.1.346 (Claude Code)"), or null: not installed, failed, or unparseable. */
export function claudeVersion(): string | null {
  const r = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (r.error || r.status !== 0) return null;
  return /^\s*(\d+\.\d+\.\d+)\b/.exec(r.stdout ?? "")?.[1] ?? null;
}

export function versionState(v: string, t: Tested): "ok" | "newer" | "old" | "unknown" {
  if (!/^\d+\.\d+\.\d+$/.test(v)) return "unknown";
  if (newer(t.min, v)) return "old";
  return newer(v, t.testedLatest) ? "newer" : "ok";
}

const newerText = (v: string, t: Tested) => `${v} is newer than the latest tested (${t.testedLatest}): works so far; not yet verified`;
const oldText = (v: string, t: Tested) => `${v} is older than ${t.min}, the oldest Claude Code with channel permission relay; upgrade with: claude update`;

export function guard(): number {
  const v = claudeVersion();
  if (!v) return 0;
  const t = readTested(), s = versionState(v, t);
  if (s === "newer") console.error(`crosstalk: Claude Code ${newerText(v, t)}`);
  if (s !== "old") return 0;
  console.error(`crosstalk: Claude Code ${oldText(v, t)} (or start anyway with CROSS_SKIP_VERSION_CHECK=1 claudex)`);
  return 3;
}

export async function doctor(env: Record<string, string | undefined> = process.env): Promise<number> {
  let failed = false;
  const line = (kind: "ok" | "note" | "FAIL", s: string) => { if (kind === "FAIL") failed = true; console.log(`${kind.padEnd(4)}  ${s}`); };
  const home = env.HOME || homedir();

  const t = readTested(), v = claudeVersion();
  if (!v) line("FAIL", `claude: not found or no version (install Claude Code ${t.min} or later)`);
  else {
    const s = versionState(v, t);
    if (s === "old") line("FAIL", `claude: ${oldText(v, t)}`);
    else if (s === "newer") line("note", `claude: ${newerText(v, t)}`);
    else line("ok", `claude: ${v} (tested range ${t.min} to ${t.testedLatest}${t.testedOn ? `, last tested ${t.testedOn}` : ""})`);
  }
  line("ok", `bun: ${Bun.version} (${process.execPath})`);

  const dest = join(home, ".local", "share", "claude-cross");
  const installed = existsSync(join(dest, "plugin"));
  let reg = "";
  try { reg = readFileSync(join(dest, ".plugin-id"), "utf8").trim(); } catch {}
  line("ok", `plugin: ${PLUGIN_ID} ${OWN_VERSION}${reg ? ` (registered as ${reg})` : ""}`);
  if (installed && reg !== PLUGIN_ID) line("note", "plugin: the install is registered under the old id cross@claude-cross; run crossctl update");

  if (!existsSync(join(dest, "update.json"))) line("note", "update origin: none (not an installed bundle)");
  else try { line("ok", `update origin: ${pinnedBase(join(dest, "update.json"), env)}`); } catch (e) { line("FAIL", `update origin: ${(e as Error).message}`); }

  // Every peer token file is 0600 in a 0700 directory (crossctl join writes them so).
  const cdir = join(home, ".claude", "channels", "cross");
  if (!existsSync(cdir)) line("note", "credentials: none yet (crossctl join, or claudex in local mode)");
  else {
    const bad: string[] = [];
    const dmode = statSync(cdir).mode & 0o777;
    if (dmode !== 0o700) bad.push(`${cdir} mode 0${dmode.toString(8)}`);
    const files = readdirSync(cdir).filter((f) => f.endsWith(".env"));
    for (const f of files) { const m = statSync(join(cdir, f)).mode & 0o777; if (m !== 0o600) bad.push(`${join(cdir, f)} mode 0${m.toString(8)}`); }
    if (bad.length) line("FAIL", `credentials: ${bad.join(", ")} (should be 0700 for the directory, 0600 for files: chmod them)`);
    else line("ok", `credentials: ${files.length} token file(s) in ${cdir}, modes 0600/0700`);
  }

  // This project's hub: the unauthenticated GET on /v1/ws a live hub answers 401 (as crossctl status does).
  const penv = { ...env, CROSS_PROJECT_DIR: env.CROSS_PROJECT_DIR || process.cwd() };
  let cfg: { hub: string } | null = null;
  try { peerFiles(penv); try { cfg = loadPeerConfig(penv); } catch (e) { line("FAIL", `hub: ${(e as Error).message}`); } }
  catch (e) {
    // only a missing .claude/cross.json means "not joined"; a broken one is a problem to fix
    const m = (e as Error).message;
    if (m.includes("missing or unreadable")) line("note", `hub: this directory is not joined (${penv.CROSS_PROJECT_DIR})`);
    else line("FAIL", `hub: ${m}`);
  }
  const lp = localPaths(env), port = localPort(lp);
  let localNoted = false;
  if (cfg) {
    const refusal = loopbackRefusal(cfg.hub);
    if (refusal && port !== null && cfg.hub === `ws://127.0.0.1:${port}/v1/ws` && listenerUids(port)?.length === 0)
      { line("note", `hub: the local hub (127.0.0.1:${port}) is not running; claudex starts it when needed`); localNoted = true; }
    else if (refusal) line("FAIL", `hub: ${cfg.hub}: ${refusal}`);
    else try {
      const res = await fetch(cfg.hub.replace(/^ws/, "http"), { signal: AbortSignal.timeout(5000) });
      if (res.status === 401) line("ok", `hub: reachable at ${cfg.hub}`);
      else line("FAIL", `hub: unreachable: unexpected HTTP ${res.status} from ${cfg.hub}`);
    } catch (e) { line("FAIL", `hub: unreachable at ${cfg.hub}: ${(e as Error).message}`); }
  }

  // Local mode: the listener on its port must be this user's own hub; nothing listening is fine (claudex starts it).
  if (port !== null) {
    const uids = listenerUids(port);
    if (uids && uids.length === 0) { if (!localNoted) line("note", `local hub: 127.0.0.1:${port} not running (claudex starts it when needed)`); }
    else if (!listenerIsMine(port)) line("FAIL", `local hub: port ${port} on 127.0.0.1 is held by another user's program (choose another: crossctl local --port <n>)`);
    else if (await healthy(port)) line("ok", `local hub: 127.0.0.1:${port} (yours, healthy)`);
    else line("FAIL", `local hub: 127.0.0.1:${port} is yours but does not answer /v1/health`);
  }
  return failed ? 1 : 0;
}
