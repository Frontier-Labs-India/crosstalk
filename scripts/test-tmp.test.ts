// the preload (scripts/test-tmp.ts) must leave no temp root behind: normal end, SIGTERM, and a stale root of a killed run
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots = (d: string) => readdirSync(d).filter((n) => n.startsWith("cross-test-run-"));
function sandbox() { const d = mkdtempSync(join(tmpdir(), "tmp-preload-")); mkdirSync(join(d, "t")); return d; }
const run = (d: string, extra: string[] = []) => Bun.spawn(["bun", "test", ...extra, join(d, "t/x.test.ts")], { env: { ...process.env, TMPDIR: d }, stdout: "pipe", stderr: "pipe", cwd: join(import.meta.dir, "..") });

test("a finished run removes its root", async () => {
  const d = sandbox();
  await Bun.write(join(d, "t/x.test.ts"), 'import {test} from "bun:test"; import {mkdtempSync} from "node:fs"; import {tmpdir} from "node:os"; import {join} from "node:path"; test("x",()=>{mkdtempSync(join(tmpdir(),"leak-"))})');
  expect(await run(d).exited).toBe(0);
  expect(roots(d)).toEqual([]);
  rmSync(d, { recursive: true, force: true });
});

test("a stale root of a killed run (older than 3 h) is swept, a fresh one is kept", async () => {
  const d = sandbox();
  await Bun.write(join(d, "t/x.test.ts"), 'import {test} from "bun:test"; test("x",()=>{})');
  const old = join(d, "cross-test-run-OLD"), fresh = join(d, "cross-test-run-FRESH");
  mkdirSync(old); mkdirSync(fresh);
  const t = new Date(Date.now() - 4 * 3600_000); utimesSync(old, t, t);
  expect(await run(d).exited).toBe(0);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  rmSync(d, { recursive: true, force: true });
});

test("SIGTERM removes the root of the run", async () => {
  const d = sandbox();
  await Bun.write(join(d, "t/x.test.ts"), 'import {test} from "bun:test"; test("slow",async()=>{await Bun.sleep(20000)},30000)');
  const p = run(d);
  for (let i = 0; i < 100 && roots(d).length === 0; i++) await Bun.sleep(100);
  expect(roots(d).length).toBe(1);
  p.kill("SIGTERM"); await p.exited;
  expect(roots(d)).toEqual([]);
  rmSync(d, { recursive: true, force: true });
});
