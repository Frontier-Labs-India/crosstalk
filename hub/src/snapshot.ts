// snapshot: what a hosted hub's sibling container runs (as the tenant's uid) for export and backup. Removes any stale
// .snapshot-* next to HUB_DB, runs VACUUM INTO a fresh random .snapshot-<hex>.db there (inside the tenant's own quota),
// streams it gzipped to stdout and deletes it, also on error. Nothing but the gzip stream goes to stdout; any failure
// exits non-zero. HUB_DB has no default, is opened read-only, and a symlinked database, WAL or snapshot is refused.
import { Database } from "bun:sqlite";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { fileBytes } from "./usage";

// One run at a time per database: .snapshot.lock (O_EXCL, never followed) is held for the whole run, so the stale cleanup
// below can only ever remove what an interrupted run left, never a concurrent run's file. The helper also serializes
// heavy operations (semaphore of 1); the lock does not rely on it. A lock older than LOCK_STALE_MS (above the helper's
// 300 s heavy timeout) belongs to a killed run and is taken over.
const LOCK_STALE_MS = 600_000;
function takeLock(lock: string): void {
  const open = () => closeSync(openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
  try { return open(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  if (Date.now() - lstatSync(lock).mtimeMs < LOCK_STALE_MS) throw new Error("another snapshot is running");
  unlinkSync(lock); // a link or file itself, never followed
  open();
}

const path = process.env.HUB_DB;
let snap = "", lock = "";
try {
  if (!path) throw new Error("HUB_DB is not set");
  if (basename(path).startsWith(".snapshot")) throw new Error("HUB_DB must not be named .snapshot*");
  const dir = dirname(path);
  takeLock(join(dir, ".snapshot.lock"));
  lock = join(dir, ".snapshot.lock");
  // unlink removes a link or file itself and never follows it; a directory makes it throw (fail closed)
  for (const f of readdirSync(dir)) if (f.startsWith(".snapshot-")) unlinkSync(join(dir, f));
  fileBytes(path, true); fileBytes(`${path}-wal`, false); fileBytes(`${path}-shm`, false);
  snap = join(dir, `.snapshot-${randomBytes(16).toString("hex")}.db`);
  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout=5000");
    db.query("VACUUM INTO ?").run(snap);
  } finally { db.close(); }
  const fd = openSync(snap, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("snapshot is not a regular file");
    unlinkSync(snap); // the open fd keeps it readable; a killed run leaves nothing behind
    await pipeline(createReadStream("", { fd, autoClose: false }), createGzip(), process.stdout);
  } finally { closeSync(fd); }
} catch (e) {
  console.error(`snapshot: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  if (snap) for (const f of [snap, `${snap}-journal`]) try { lstatSync(f); unlinkSync(f); } catch {}
  if (lock) try { unlinkSync(lock); } catch {}
}
