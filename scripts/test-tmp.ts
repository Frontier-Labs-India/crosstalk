// bun test preload (bunfig.toml): every temp dir a test makes goes under one per-run root, removed when the run ends,
// so runs never leak cross-*/hubdb-*/hub-init-* dirs into /tmp (a tmpfs that filled up its inodes that way).
// os.tmpdir() reads TMPDIR on each call; children spawned with { ...process.env } inherit it too.
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mkdirSync(tmpdir(), { recursive: true }); // a TMPDIR given for the run may not exist yet
const root = mkdtempSync(join(tmpdir(), "cross-test-run-"));
process.env.TMPDIR = root;
afterAll(() => rmSync(root, { recursive: true, force: true })); // in a preload: once, after every file of the run
