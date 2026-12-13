// usage: what a hosted hub's sibling container runs (as the tenant's uid) for the control plane's usage page. Prints one
// JSON line {"dbBytes","walBytes","peers","maxPeers"}: numbers only, never a name, a message or a token. maxPeers is 0
// when no cap applies (a hosted hub always runs in tenant mode, so it always has one). Opens HUB_DB read-only (no default,
// never created or migrated) and refuses a symlinked database or WAL. Any failure: non-zero exit, nothing on stdout.
import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { limitsFromEnv } from "./limits";

/** Size of a regular file, 0 if it does not exist; a symlink or anything else is refused (lstat: never followed). */
export function fileBytes(path: string, mustExist: boolean): number {
  let st;
  try { st = lstatSync(path); } catch (e) { if (!mustExist && (e as NodeJS.ErrnoException).code === "ENOENT") return 0; throw e; }
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  return st.size;
}

if (import.meta.main) try {
  const path = process.env.HUB_DB;
  if (!path) throw new Error("HUB_DB is not set");
  const maxPeers = limitsFromEnv(process.env).maxPeers ?? 0;
  const dbBytes = fileBytes(path, true), walBytes = fileBytes(`${path}-wal`, false);
  fileBytes(`${path}-shm`, false);
  const db = new Database(path, { readonly: true });
  db.run("PRAGMA busy_timeout=5000");
  const { c } = db.query("SELECT count(*) c FROM peers WHERE revoked_at IS NULL AND name<>'hub'").get() as { c: number };
  db.close();
  console.log(JSON.stringify({ dbBytes, walBytes, peers: c, maxPeers }));
} catch (e) {
  console.error(`usage: ${(e as Error).message}`);
  process.exit(1);
}
