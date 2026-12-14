// bun test preload (bunfig.toml): every temp dir a test makes goes under one per-run root, removed when the run ends,
// so runs never leak cross-*/hubdb-*/hub-init-* dirs into /tmp (a tmpfs that filled up its inodes that way).
// os.tmpdir() reads TMPDIR on each call; children spawned with { ...process.env } inherit it too.
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mkdirSync(tmpdir(), { recursive: true }); // a TMPDIR given for the run may not exist yet
// A run that was killed (timeout, Ctrl-C, an agent stopped) never reaches afterAll: sweep roots of earlier runs that are
// older than 3 hours (a live run never lasts that long), and clean up on SIGINT/SIGTERM too.
const base = tmpdir();
try {
  for (const n of readdirSync(base)) {
    if (!n.startsWith("cross-test-run-")) continue;
    try { if (Date.now() - statSync(join(base, n)).mtimeMs > 3 * 3600_000) rmSync(join(base, n), { recursive: true, force: true }); } catch {}
  }
} catch {}
const root = mkdtempSync(join(base, "cross-test-run-"));
process.env.TMPDIR = root;
const clean = () => { try { rmSync(root, { recursive: true, force: true }); } catch {} };
afterAll(clean); // in a preload: once, after every file of the run
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { clean(); process.exit(130); });
