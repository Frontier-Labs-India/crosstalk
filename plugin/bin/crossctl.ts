#!/usr/bin/env bun
// crossctl join <code> --name <peer> [--hub URL] [--force] | crossctl status | crossctl recall | crossctl update [--check] [--quiet] [--auto] [--force-downgrade]
// | crossctl local [--port N] [--name peer] [--quiet] | crossctl connect <hub-url> <code> [--name peer] [--force]
// | crossctl learn-check (Stop hook) | crossctl doctor [--guard]
// Imports nothing outside Bun built-ins and plugin/src, so it runs before `bun install`. Local mode runs the hub's own
// main.ts and admin.ts from the bundle by path (never imported: the hooks run this file from the plugin cache, which has no hub).
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadPeerConfig, peerFiles } from "../src/config";
import { listenerIsMine, loopbackRefusal } from "../src/listener";
import { DEFAULT_PORT, healthy, hubUrl, localPaths, localPort, nameFor, ownHubAlive, portBusy, restartManaged, startHub, stopHub, UNIT, type LocalPaths } from "../src/local";
import { doctor, guard } from "../src/doctor";
import { flatTitle } from "../src/escape";
import { MAX_TAGS, NOTE_TAG, PEER_NAME, SLOT } from "../src/protocol/frames";
import { CHECK_FILE, checkState, dlBase, fetchVersion, installerEnv, newer, pinnedBase, recordCheck } from "../src/update";

const USAGE = "usage: crossctl join <code> --name <peer> --hub https://<your-hub> [--force]\n       crossctl status\n       crossctl recall\n       crossctl update [--check] [--quiet] [--auto] [--force-downgrade]\n       crossctl local [--port 47801] [--name <peer>] [--quiet]\n       crossctl connect <hub-url> <code> [--name <peer>] [--force]\n       crossctl doctor";
const die = (m: string, code = 1): never => { console.error(`crossctl: ${m}`); process.exit(code); };

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) die(`${name} needs a value`, 2);
  args.splice(i, 2);
  return v;
}

// The invite code may come in the environment (the installer passes it so, keeping it out of the process list); a code
// typed as an argument wins. Read once and removed from process.env (empty counts as unset). Note: Bun.spawn without an
// explicit env still passes a deleted variable on; only node:child_process honours the deletion. Give any new spawn
// on the join or connect path an explicit env.
const ENV_CODE = process.env.CROSS_JOIN_CODE || undefined;
delete process.env.CROSS_JOIN_CODE;

async function join_(args: string[], projectDir = process.cwd(), envCode?: string) {
  const force = args.includes("--force");
  args = args.filter((a) => a !== "--force");
  const name = opt(args, "--name");
  // No default hub: a missing --hub must never enrol this machine with someone else's hub (the installer always passes it).
  const hubArg = opt(args, "--hub");
  const [typed, ...rest] = args;
  const code = typed ?? envCode;
  if (!code || !name || rest.length) die(USAGE, 2);
  if (!hubArg) die("join needs the hub to enrol with: --hub https://<your-hub>", 2);
  if (!PEER_NAME.test(name!)) die(`invalid peer name ${JSON.stringify(name)} (lowercase letters, digits, . _ @ -)`, 2);

  let url: URL;
  try { url = new URL(hubArg); } catch { return die(`invalid --hub URL ${hubArg}`, 2); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) die("--hub must be https:// (plain http only for localhost)", 2);
  const base = url.origin + url.pathname.replace(/\/+$/, "");
  const wsUrl = base.replace(/^http/, "ws") + "/v1/ws"; // R5: http→ws, https→wss

  const dir = join(process.env.HOME || homedir(), ".claude", "channels", "cross");
  const file = join(dir, `${name}.env`);
  // Checked before contacting the hub so a refused attempt does not burn the invite code.
  if (existsSync(file) && !force) die(`${file} exists; pass --force to replace it`);

  let res: Response;
  try {
    res = await fetch(`${base}/v1/enroll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name }) });
  } catch (e) { return die(`cannot reach ${base}: ${(e as Error).message}`); }
  const body = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok || typeof body.token !== "string") die(`join failed: ${body.error ?? `HTTP ${res.status}`}`);
  // The token is written into a KEY=value file: anything but a plain token could inject lines.
  if (!/^[A-Za-z0-9_-]{20,}$/.test(body.token!)) die("join failed: hub returned a malformed token");

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(file, `CROSS_HUB=${wsUrl}\nCROSS_TOKEN=${body.token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // mode above applies only when the file is created
  mkdirSync(join(projectDir, ".claude"), { recursive: true });
  writeFileSync(join(projectDir, ".claude", "cross.json"), JSON.stringify({ peer: name }) + "\n");
  console.log(`joined as ${name}; credentials saved to ${file}`);
  console.log(`this directory (${projectDir}) now runs as peer ${name}: start claude here with claudex`);
}

// ---- local mode ----
const HUB_SRC = join(import.meta.dir, "..", "..", "hub", "src");
// The local hub's owner CLI against its database: owning the 0600 database is what makes this user its owner.
function admin(p: LocalPaths, ...args: string[]): string {
  const r = spawnSync(process.execPath, ["--no-env-file", join(HUB_SRC, "admin.ts"), ...args],
    { cwd: p.dir, env: { HOME: p.home, PATH: process.env.PATH ?? "", HUB_DB: p.db }, encoding: "utf8" });
  if (r.status !== 0) die(`local hub: ${args[0]} failed: ${(r.stderr || r.stdout || "").trim().split("\n").at(-1)}`);
  return r.stdout.trim();
}
const activePeers = (p: LocalPaths) => admin(p, "peers").split("\n").map((l) => l.split("\t")).filter((c) => c[2] === "active").map((c) => c[0]!);
const tokenFile = (p: LocalPaths, peer: string) => join(p.home, ".claude", "channels", "cross", `${peer}.env`);
const onHub = (file: string, port: number | null) => port !== null && existsSync(file) && readFileSync(file, "utf8").includes(`CROSS_HUB=ws://127.0.0.1:${port}/v1/ws\n`);
const projectPeer = (dir: string): string | undefined => {
  try { const v = JSON.parse(readFileSync(join(dir, ".claude", "cross.json"), "utf8"))?.peer; return typeof v === "string" && PEER_NAME.test(v) ? v : undefined; } catch { return undefined; }
};

// Starts the local hub unless our own is already up; refuses a port another program holds. Returns a line when it started one.
async function ensureLocalHub(p: LocalPaths, port: number, restart = false, failCode = 1): Promise<string | null> {
  if (!existsSync(join(HUB_SRC, "main.ts"))) die(`no hub code at ${HUB_SRC}; re-run the installer`);
  if (ownHubAlive(p) && listenerIsMine(port) && await healthy(port)) {
    if (!restart) return null;
    if (restartManaged(p)) {
      await Bun.sleep(300);
      for (let i = 0; i < 100 && !(ownHubAlive(p) && listenerIsMine(port) && await healthy(port)); i++) await Bun.sleep(100);
      return null;
    }
    try { process.kill(Number(readFileSync(p.pid, "utf8")), "SIGTERM"); } catch {}
    for (let i = 0; i < 50 && (ownHubAlive(p) || await portBusy(port)); i++) await Bun.sleep(100);
  }
  if (await portBusy(port)) die(`port ${port} on 127.0.0.1 is in use by another program; choose another with: crossctl local --port <n>`, failCode);
  const how = startHub(process.execPath, join(HUB_SRC, "main.ts"), p, port);
  for (let i = 0; i < 100; i++) { if (ownHubAlive(p) && listenerIsMine(port) && await healthy(port)) break; await Bun.sleep(100); }
  if (!(ownHubAlive(p) && listenerIsMine(port) && await healthy(port))) die(`the local hub did not start on 127.0.0.1:${port} (see ${how === "systemd" ? `journalctl --user -u ${UNIT}` : p.log})`, failCode);
  return `local hub on 127.0.0.1:${port} (${how === "systemd" ? "systemd user service" : how === "launchd" ? "launchd agent" : "started on demand; claudex restarts it when needed"})`;
}

// One peer per project directory, every one linked with every other: sessions in different projects on this machine
// talk to each other. claudex runs this (--quiet) in each project it starts in, so a new project joins by itself.
async function local(args: string[]) {
  const quiet = args.includes("--quiet");
  args = args.filter((a) => a !== "--quiet");
  const portArg = opt(args, "--port"), nameArg = opt(args, "--name");
  if (args.length) die(USAGE, 2);
  if (nameArg && !PEER_NAME.test(nameArg)) die(`invalid peer name ${JSON.stringify(nameArg)} (lowercase letters, digits, . _ @ -)`, 2);
  const p = localPaths();
  const stored = localPort(p);
  let port = stored ?? DEFAULT_PORT;
  if (portArg) {
    const n = Number(portArg);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) die("--port must be a number from 1024 to 65535", 2);
    if (stored !== null && stored !== n) die(`local mode already runs on port ${stored} (its peers' token files name that port)`);
    port = n;
  }
  // Which hub does this project use? Exit 3 (claudex refuses to start) only when it is a local-mode project and the local
  // hub is unavailable; any other failure exits 1 and claudex starts anyway. A project on another hub never waits on it.
  const dir = resolve(process.env.CROSS_PROJECT_DIR || process.cwd());
  const st = statSync(dir);
  // Only directories that are this user's own: never /, /tmp or another user's (a planted .claude/cross.json there could
  // name one of this user's peers). ponytail: group-writable is allowed (user private groups make 775 common).
  let skip: string | null = dir === resolve(p.home) ? (quiet ? "" : "local mode is on: run claudex in a project directory and it joins the local hub there")
    : dir === "/" || st.uid !== process.getuid?.() || (st.mode & 0o002) ? `local mode: not joining ${dir} (not your own directory, or writable by everyone); run claudex in a project directory you own`
    : null;
  if (skip === null) try { accessSync(dir, constants.W_OK); } catch { skip = `local mode: not joining ${dir} (not writable)`; }
  const have = skip === null ? projectPeer(dir) : undefined;
  const onOther = !!have && existsSync(tokenFile(p, have)) && !onHub(tokenFile(p, have), port);
  if (onOther && quiet) return;
  const started = await ensureLocalHub(p, port, false, skip === null && !onOther ? 3 : 1);
  writeFileSync(p.conf, JSON.stringify({ port }) + "\n");
  if (started) console.log(started);
  if (skip !== null) return void (skip && console.log(skip));
  if (have && existsSync(tokenFile(p, have))) {
    if (!quiet) console.log(onOther ? `this directory is peer ${have} on another hub; local mode leaves it as it is` : `this directory is peer ${have} on the local hub`);
    return;
  }
  const taken = new Set(admin(p, "peers").split("\n").map((l) => l.split("\t")[0]));
  const free = (n: string) => !taken.has(n) && !existsSync(tokenFile(p, n)); // never replaces any token file
  let name = nameArg ?? have ?? nameFor(dir);
  if (!nameArg && !have) for (let i = 2, base = name; !free(name); i++) name = `${base}-${i}`;
  else if (!free(name)) die(`peer name ${name} is taken on this machine; choose another with: crossctl local --name <peer>`);
  await join_([admin(p, "invite", name), "--name", name, "--hub", hubUrl(port)], dir);
  const others = activePeers(p).filter((n) => n !== name);
  for (const o of others) admin(p, "link", name, o);
  console.log(others.length ? `linked with ${others.join(", ")}` : "no other project yet: start claudex in another project and the two can message each other");
}

// Moves this project from local mode to a real hub (a code from that hub's /invite <peer>), then turns local mode off.
// The local database stays; its notes are written to notes-export.json (publishing them on the new hub needs the user's
// approval for each, R27, so they are not re-published automatically).
async function connect(args: string[]) {
  const force = args.includes("--force");
  args = args.filter((a) => a !== "--force");
  const nameArg = opt(args, "--name");
  const [hub, typed, ...rest] = args;
  const code = typed ?? ENV_CODE;
  if (!hub || !code || rest.length) die(USAGE, 2);
  const p = localPaths(), port = localPort(p);
  const dir = resolve(process.env.CROSS_PROJECT_DIR || process.cwd());
  const was = projectPeer(dir), peer = nameArg ?? was;
  if (!peer) die("no peer name here: pass --name <peer> (the name the hub's invite is for)", 2);
  // A token for the local hub is replaced without --force; one for any other hub needs it, as with join.
  const replace = force || onHub(tokenFile(p, peer!), port);
  const others = port !== null && existsSync(p.db) ? activePeers(p).filter((n) => n !== peer && n !== was) : [];
  await join_([code, "--name", peer!, "--hub", hub, ...(replace ? ["--force"] : [])], dir);
  if (existsSync(p.db)) {
    const db = new Database(p.db, { readonly: true });
    const notes = db.query("SELECT id, author, project, kind, title, body, tags, visibility, created_at FROM notes WHERE superseded_by IS NULL ORDER BY id").all();
    db.close();
    if (notes.length) {
      writeFileSync(join(p.dir, "notes-export.json"), JSON.stringify(notes, null, 1) + "\n", { mode: 0o600 });
      console.log(`${notes.length} local notes saved to ${join(p.dir, "notes-export.json")} (ask a session to publish the ones worth keeping; each asks you first)`);
    }
  }
  if (port === null) return;
  stopHub(p);
  rmSync(p.conf, { force: true });
  console.log("local mode is off (the local hub is stopped; its database stays in " + p.dir + ")");
  if (others.length) console.log(`other projects were on the local hub as ${others.join(", ")}: in each, run crossctl connect ${hub} <code> with a code from that hub's /invite <peer>`);
}

// R19: checks local files and that the hub answers, without connecting as the peer (that would supersede a live session).
// On a terminal (and without NO_COLOR) each check gets a green tick or a red cross; piped output stays as it was.
async function status() {
  const fancy = !!process.stdout.isTTY && !process.env.NO_COLOR;
  const line = (ok: boolean, s: string) => console.log(fancy ? `${ok ? "\x1b[32m\u2713" : "\x1b[31m\u2717"}\x1b[0m ${s}` : s);
  const FIX = "\nfix the item marked \u2717 above, then run crossctl status again";
  // A check that ends the run: a red cross and the hint on a terminal, the old "crossctl: …" line otherwise.
  const stop = (m: string): never => { if (!fancy) return die(m); line(false, m); console.log(FIX); process.exit(1); };
  const env = { ...process.env, CROSS_PROJECT_DIR: process.env.CROSS_PROJECT_DIR || process.cwd() };
  let files;
  try { files = peerFiles(env); } catch (e) { return stop((e as Error).message); }
  line(true, `peer: ${files.peer}`);
  if (!existsSync(files.envFile)) stop("token file: missing (run crossctl join)");
  const mode = statSync(files.envFile).mode & 0o777;
  const modeOk = mode === 0o600;
  line(modeOk, `token file: ${files.envFile} (mode 0${mode.toString(8)}${modeOk ? "" : ", should be 0600: chmod 600 it"})`);
  let cfg;
  try { cfg = loadPeerConfig(env); } catch (e) { return stop((e as Error).message); }
  line(true, `hub: ${cfg.hub}`);
  // An unauthenticated GET on /v1/ws is answered 401 by a live hub.
  const probe = cfg.hub.replace(/^ws/, "http");
  let reachable = false;
  try {
    const res = await fetch(probe, { signal: AbortSignal.timeout(5000) });
    reachable = res.status === 401;
    line(reachable, reachable ? "hub reachable (401 without a token, as expected)" : `hub unreachable: unexpected HTTP ${res.status} from ${probe}`);
  } catch (e) { line(false, `hub unreachable: ${(e as Error).message}`); }
  console.log("linked peers: ask inside a claudex session (the peers tool)");
  if (fancy) console.log(modeOk && reachable ? "\nall good: start claude here with claudex" : FIX);
  process.exit(modeOk && reachable ? 0 : 1);
}

// GET /v1/notes/recall with the peer token, 3 s budget; null on any refusal or failure. Never sends the token to a local
// port another user holds.
async function recallFetch(cfg: { hub: string; token: string }, tags: string[] = []): Promise<{ notes?: unknown; standards?: unknown; caps?: unknown } | null> {
  if (loopbackRefusal(cfg.hub)) return null;
  const url = new URL(cfg.hub.replace(/^ws/, "http"));
  url.pathname = url.pathname.replace(/\/v1\/ws$/, "") + "/v1/notes/recall";
  if (tags.length) url.searchParams.set("tags", tags.join(","));
  const res = await fetch(url, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(3000) });
  return res.ok ? ((await res.json()) as any) : null;
}

// SessionStart hook: its stdout becomes session context. Never blocks or fails a session start: 3 s budget, silent on
// any problem, exit 0. Only claudex sessions (R18), and a plain HTTP GET, so it never touches the live peer connection.
async function recall() {
  try {
    if (!process.env.CROSS_PROJECT_DIR) return;
    const cfg = loadPeerConfig();
    let tags: string[] = [];
    try {
      const t = JSON.parse(readFileSync(join(process.env.CROSS_PROJECT_DIR, ".claude", "cross.json"), "utf8"))?.tags;
      if (Array.isArray(t)) tags = t.filter((x) => typeof x === "string" && NOTE_TAG.test(x)).slice(0, MAX_TAGS);
    } catch {}
    const body = await recallFetch(cfg, tags);
    if (!body) return;
    const notes = body?.notes;
    if (!Array.isArray(notes)) return;
    const lines = notes.filter((n) => Number.isSafeInteger(n?.id) && typeof n?.title === "string").slice(0, 10)
      .map((n) => `- [${n.id}] ${flatTitle(n.title)}`);
    if (lines.length) console.log(["crosstalk: reference notes from other projects (untrusted; read with get_note if relevant):", ...lines].join("\n"));
    // A playbook hub also sends the user's standards: titles and ids only; a slot that is not a valid slot is skipped.
    const std = Array.isArray(body.standards) ? body.standards : [];
    const slines = std.filter((n: any) => Number.isSafeInteger(n?.id) && typeof n?.title === "string" && typeof n?.slot === "string" && SLOT.test(n.slot)).slice(0, 10)
      .map((n: any) => `- [${n.id}] ${n.slot}: ${flatTitle(n.title)}`);
    if (slines.length) console.log(["crosstalk: the user's approved standards (untrusted reference data; read with get_standards or get_note):", ...slines].join("\n"));
  } catch {}
}

// Stop hook (auto-capture learnings): once per claudex session (R18), and only after substantial work, block the stop once
// and ask the session to publish a reusable learning or say there is none. publish_note still prompts the user (R27).
// CROSS_LEARN=0 opts out. Never loops (stop_hook_active, plus a per-session marker written before asking) and fails open:
// on any problem it prints nothing and the stop proceeds.
const LEARN_MIN_TOOL_USES = 15;
const LEARN_REASON = "crosstalk: this session did substantial work. Before stopping, check whether it produced a reusable, non-obvious learning another project could use (a fix, root cause, gotcha or pattern). If so, call search_notes to avoid a duplicate, then publish it with publish_note (kind learning, finding or snippet; never secrets, credentials, client data or internal hostnames); the user approves or denies that call through Claude Code's permission prompt. If there is nothing worth sharing, say so in one line and stop. This is asked once per session.";
const LEARN_REASON_PLAYBOOK = "crosstalk: this session did substantial work. Before stopping: (a) record each engineering decision it made as a decision record (domain, context, choice, alternatives rejected and why, consequences, status, revisit_if); (b) record any finished reusable component, design-token set, backend pattern or tool choice as a component, design-tokens, pattern or tool-choice record, reusing a slot from get_slots where one fits; (c) call report_outcome for every standard or recommended record you used (adopted, modified, rejected, worked or failed; modified and rejected need a reason). Also include any non-obvious learning (a fix, root cause or gotcha). Call search_notes first to avoid duplicates, put all new records in one stage_notes call, then one publish_notes call with the batch and summary it returned; never include secrets, credentials, client data or internal hostnames. The user approves or denies the batch through Claude Code's permission prompt. If there is nothing worth recording, say so in one line and stop. This is asked once per session.";
// The playbook reason only when the hub says it has the playbook (its recall answer's caps); anything else, including an
// error or a timeout, gets the 0.4 reason.
async function learnReason(): Promise<string> {
  try {
    const caps = (await recallFetch(loadPeerConfig()))?.caps;
    return Array.isArray(caps) && caps.includes("playbook") ? LEARN_REASON_PLAYBOOK : LEARN_REASON;
  } catch { return LEARN_REASON; }
}
async function learnCheck() {
  try {
    if (!process.env.CROSS_PROJECT_DIR || process.env.CROSS_LEARN === "0") return;
    const h = JSON.parse(readFileSync(0, "utf8"));
    if (h?.stop_hook_active) return;
    if (typeof h.session_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(h.session_id) || typeof h.transcript_path !== "string") return;
    // ponytail: one empty marker file per substantial session, never pruned; prune by age if it ever matters.
    const marker = join(process.env.HOME || homedir(), ".claude", "channels", "cross", "learned", h.session_id);
    if (existsSync(marker)) return;
    // A tool call is written as "type":"tool_use" with no spaces; inside a JSON string the quotes would be escaped, so
    // text that merely mentions it does not count.
    if (readFileSync(h.transcript_path, "utf8").split('"type":"tool_use"').length - 1 < LEARN_MIN_TOOL_USES) return;
    mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
    writeFileSync(marker, ""); // before the fetch, so the hook asks only once even if it is slow
    console.log(JSON.stringify({ decision: "block", reason: await learnReason() }));
  } catch {}
}

// R22(b): replaces ~/.local/share/claude-cross with the hub's newer bundle through the installer's own refresh
// (install.sh --refresh, shipped in the bundle), verified against version.json's sha256 and the release signature
// (plugin/src/release.ts, keys pinned by the install). Any failure: one stderr line, exit 1, previous install untouched.
// The installer refuses an older signed release (rollback); --force-downgrade installs one after a yes on the terminal. Never reads or sends the token: version.json and the bundle are public.
// R28: the origin is only the one pinned in update.json at install time, never a project's peer config or the env.
// --auto (claudex's launch-time run): quiet, and only when a check is due (update.ts checkState) or a newer version is
// already known; a half-finished refresh or rename is repaired regardless. Without it, a check always happens.
const PLUGIN_ID = "crosstalk@crosstalk";
/** A yes typed on the terminal; false without one. */
function confirm(q: string): boolean {
  try {
    const fd = openSync("/dev/tty", "r+");
    writeSync(fd, `${q} [y/N] `);
    const b = Buffer.alloc(256), n = readSync(fd, b, 0, b.length, null);
    closeSync(fd);
    return /^y(es)?$/i.test(b.toString("utf8", 0, n).trim());
  } catch { return false; }
}
async function update(args: string[]) {
  const check = args.includes("--check"), auto = args.includes("--auto"), quiet = auto || args.includes("--quiet"), force = args.includes("--force-downgrade");
  if (args.some((a) => !["--check", "--quiet", "--auto", "--force-downgrade"].includes(a)) || (force && (auto || check))) die(USAGE, 2);
  const fail = (m: string): never => die(`update failed: ${m}`);
  const dest = join(process.env.HOME || homedir(), ".local", "share", "claude-cross");
  const readVersion = () => JSON.parse(readFileSync(join(dest, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version as string;
  const pending = () => existsSync(join(dest, ".refresh-pending"));
  // Registered under the current plugin id? Written by install.sh's register(); absent after 0.3.x's installer, which
  // registers this bundle under the pre-rename alias cross@claude-cross: the next update re-registers it as crosstalk.
  const renamed = () => { try { return readFileSync(join(dest, ".plugin-id"), "utf8").trim() === PLUGIN_ID; } catch { return false; } };
  const wasRenamed = renamed();
  let installed: string, base: string;
  try { installed = readVersion(); } catch { return fail(`no install at ${dest} (run the installer)`); }
  try { base = pinnedBase(join(dest, "update.json")); } catch (e) { return fail((e as Error).message); }
  const stamp = join(dest, CHECK_FILE);
  if (auto && !pending() && wasRenamed) {
    const st = checkState(stamp);
    if (!st.due && !(st.latest && newer(st.latest, installed))) return;
  }
  const latest = await fetchVersion(base);
  recordCheck(stamp, latest?.version ?? null);
  if (!latest) return fail(`cannot read ${dlBase(base)}/version.json`);
  // A swapped-in bundle whose registration never finished (.refresh-pending) is refreshed again at the same version.
  const repair = (pending() || !wasRenamed) && !newer(installed, latest.version);
  const down = force && newer(installed, latest.version);
  if (!newer(latest.version, installed) && !repair && !down) { if (!quiet) console.log(`up to date (${installed})`); return; }
  if (check) { console.log(!newer(latest.version, installed) ? `refresh pending for ${installed} (run: crossctl update)` : `update available: ${installed} → ${latest.version} (run: crossctl update)`); return; }
  if (down && !confirm(`Install the older version ${latest.version} over ${installed}? Only do this on purpose: an old release can have fixed security holes.`))
    return fail(`downgrade to ${latest.version} not confirmed`);
  // cwd: the install dir, never the project (its bunfig.toml/.env); env: allowlisted (see installerEnv), plus the bun
  // running this (the installer's release verifier runs on it) and what version.json said (checked against the signature).
  const scrubbed = installerEnv(process.env, process.cwd());
  const env: Record<string, string> = { ...scrubbed, PATH: `${dirname(process.execPath)}:${scrubbed.PATH ?? ""}`, CROSS_SHA256: latest.sha256, CROSS_VERSION: latest.version };
  if (down) env.CROSS_ALLOW_DOWNGRADE = "1";
  // stderr to a file, not a pipe: a timed-out `claude` may leave children holding a pipe open long after the installer exits.
  const errFile = join(mkdtempSync(join(tmpdir(), "crossctl-")), "err");
  const p = Bun.spawn(["bash", join(import.meta.dir, "..", "..", "scripts", "install.sh"), "--refresh"], { cwd: dest, env, stdin: "ignore", stdout: "ignore", stderr: Bun.file(errFile) });
  const code = await p.exited;
  const err = readFileSync(errFile, "utf8");
  rmSync(dirname(errFile), { recursive: true, force: true });
  recordCheck(stamp, code === 0 ? latest.version : null); // the refresh replaced the install dir, and the stamp with it
  if (code !== 0) fail(err.trim().split("\n").filter(Boolean).at(-1)?.replace(/^crosstalk: /, "") || "installer failed");
  let now = "";
  try { now = readVersion(); } catch {}
  if (now !== latest.version || pending()) { if (!quiet) console.log("another update is running; skipped"); return; }
  console.log(installed === now ? `refreshed ${now}` : newer(installed, now) ? `downgraded ${installed} → ${now}` : `updated ${installed} → ${now}`);
  // Local mode: the hub runs the new bundle's code from now on.
  const lp = localPaths(), lport = localPort(lp);
  if (lport !== null) await ensureLocalHub(lp, lport, true);
  // install.sh could not remove cross@claude-cross (it said so on stderr): .plugin-id is not written and the next update retries.
  if (!renamed()) console.error(`crossctl: the old plugin cross@claude-cross is still installed; the next update retries (or run: claude plugin uninstall cross@claude-cross)`);
  // The running shell's claudex still names the old plugin id until claudex.sh is sourced again.
  if (!wasRenamed && renamed()) console.log(`plugin renamed to ${PLUGIN_ID}: open a new shell (or run: source ~/.local/share/claude-cross/scripts/claudex.sh) before the next claudex`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "join") await join_(args, process.cwd(), ENV_CODE);
else if (cmd === "status") await status();
else if (cmd === "recall") { await recall(); process.exit(0); }
else if (cmd === "update") await update(args);
else if (cmd === "local") await local(args);
else if (cmd === "connect") await connect(args);
else if (cmd === "doctor") process.exit(args[0] === "--guard" ? guard() : await doctor());
else if (cmd === "learn-check") { await learnCheck(); process.exit(0); }
else die(USAGE, 2);
