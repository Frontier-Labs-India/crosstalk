// Update channel (R22). Bun built-ins only: crossctl imports this before `bun install` has run.
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** This plugin's version, from plugin.json (the single source). */
export const OWN_VERSION: string = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version;

/** a > b, both strict x.y.z; anything malformed is never newer. */
export function newer(a: string, b: string): boolean {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

/** Where an origin keeps version.json and the bundle: <origin>/dl for a bare origin (the hub's layout), the URL itself when
 * it has a path (a GitHub release's latest/download, whose assets are flat). install.sh's refresh() does the same. */
export const dlBase = (base: string): string => (/^https?:\/\/[^/]+$/.test(base) ? `${base}/dl` : base);

/** <dl>/version.json, validated; null on any failure. Public file: never sends the token. */
export async function fetchVersion(base: string, timeoutMs = 3000): Promise<{ version: string; sha256: string } | null> {
  try {
    const res = await fetch(`${dlBase(base)}/version.json`, { signal: AbortSignal.timeout(timeoutMs) });
    // a release origin redirects (GitHub to its object store): the final hop must keep the pinned origin's scheme
    if (!res.ok || new URL(res.url).protocol !== new URL(base).protocol) return null;
    const v = (await res.json()) as { version?: unknown; sha256?: unknown };
    if (typeof v.version !== "string" || !SEMVER.test(v.version) || typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.sha256)) return null;
    return { version: v.version, sha256: v.sha256 };
  } catch { return null; }
}

/** Latest version at the installer-pinned origin (R28), the same one crossctl update installs from; null without one.
 * Fetches only when a check is due (see checkState); otherwise answers with the last check's result. */
export async function fetchLatest(env: Record<string, string | undefined> = process.env, timeoutMs = 3000): Promise<string | null> {
  const dir = join(env.HOME || homedir(), ".local", "share", "claude-cross"), file = join(dir, CHECK_FILE);
  const st = checkState(file);
  if (!st.due) return st.latest;
  let base: string;
  try { base = pinnedBase(join(dir, "update.json"), env); } catch { return null; }
  const latest = (await fetchVersion(base, timeoutMs))?.version ?? null;
  recordCheck(file, latest);
  return latest;
}

// Automatic checks (claudex's launch-time update, the session's update notice) hit the origin at most once a day: the
// next due time is rolled once per check, 24 h plus 0-6 h of jitter after a success so machines spread out, 1 h after a
// failure. A manual `crossctl update` always checks. The file lives in the install dir, which a refresh replaces, so
// crossctl records again after the installer has run.
export const CHECK_FILE = "update-check.json";
const HOUR = 3_600_000;

/** due: no valid record, its time has come, or it lies implausibly far ahead (clock moved back). */
export function checkState(file: string, now = Date.now()): { due: boolean; latest: string | null } {
  try {
    const { next, latest } = JSON.parse(readFileSync(file, "utf8"));
    if (typeof next === "number" && next > now && next <= now + 30 * HOUR) return { due: false, latest: typeof latest === "string" && SEMVER.test(latest) ? latest : null };
  } catch {}
  return { due: true, latest: null };
}

/** latest null: the check (or the update it led to) failed. Best effort: an unwritable file only means the next check is due. */
export function recordCheck(file: string, latest: string | null, now = Date.now(), rand = Math.random): void {
  const next = now + (latest ? 24 * HOUR + Math.floor(rand() * 6 * HOUR) : HOUR);
  try {
    writeFileSync(`${file}.${process.pid}`, JSON.stringify({ next, latest }));
    renameSync(`${file}.${process.pid}`, file);
  } catch {}
}

/** R28: the update origin pinned by the installer: https://host[:port] plus optional plain path segments (no dot segments,
 * query, fragment or trailing slash); http only for loopback with CROSS_DEV=1. Throws a one-line reason. */
export function pinnedBase(file: string, env: Record<string, string | undefined> = process.env): string {
  let base: unknown;
  try { base = JSON.parse(readFileSync(file, "utf8"))?.base; } catch { throw new Error(`no update origin in ${file}; re-run the installer`); }
  if (typeof base !== "string") throw new Error(`no update origin in ${file}; re-run the installer`);
  if (/^https:\/\/[A-Za-z0-9.-]+(:\d+)?((\/(?!\.+(\/|$))[A-Za-z0-9._~-]+)*)$/.test(base)) return base;
  if (env.CROSS_DEV === "1" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?((\/(?!\.+(\/|$))[A-Za-z0-9._~-]+)*)$/.test(base)) return base;
  throw new Error(`refusing update origin ${JSON.stringify(base)}: must be https://host[/path]`);
}

// What install.sh --refresh (and the claude it runs) may inherit: an allowlist, so loader hooks such as NODE_OPTIONS,
// BUN_OPTIONS or LD_PRELOAD never reach them. Bun has already merged the cwd's .env files into process.env and the
// origin of a value is lost, so a key named in any ./.env* file counts as project-set and is dropped: CLAUDE_CONFIG_DIR
// and the rest pass only when set by the user's own environment. PATH and HOME are always kept (both are needed); the
// crossctl() shell function runs bun with --no-env-file, and claudex's auto-update runs it from $HOME, so there no project
// .env is loaded at all.
const KEEP_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|XDG_[A-Z_]+|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|SSL_CERT_(FILE|DIR)|CURL_CA_BUNDLE|CLAUDE_CONFIG_DIR|CROSS_DEV|CROSS_CLAUDE_TIMEOUT)$/;
export function installerEnv(env: Record<string, string | undefined>, cwd: string): Record<string, string> {
  const fromDotenv = new Set<string>();
  let files: string[] = [];
  try { files = readdirSync(cwd).filter((f) => f.startsWith(".env")); } catch {}
  for (const f of files) {
    try {
      for (const l of readFileSync(join(cwd, f), "utf8").split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l);
        if (m) fromDotenv.add(m[1]!);
      }
    } catch {}
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && KEEP_ENV.test(k) && (k === "PATH" || k === "HOME" || !fromDotenv.has(k))) out[k] = v;
  return out;
}
