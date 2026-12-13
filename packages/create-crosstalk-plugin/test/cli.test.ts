import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_ORIGIN, parseArgs, run } from "../index.js";

const SCRIPT = "#!/usr/bin/env bash\necho installer\n";

// Every side effect stubbed: no network, no processes, files only in a real temp dir that run() must remove.
function deps(over: Record<string, unknown> = {}) {
  const log: string[] = [], calls = { fetch: [] as string[], spawn: [] as string[][], ask: 0, tmp: "" };
  const real = { tmp: () => require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "ct-test-")) };
  const d = {
    fetch: async (url: string) => { calls.fetch.push(url); return new Response(SCRIPT, { status: 200 }); },
    which: (n: string) => ["claude", "bash", "curl", "bun"].includes(n),
    isTTY: () => false,
    ask: async () => { calls.ask++; return "y"; },
    tmp: () => (calls.tmp = real.tmp()),
    write: (f: string, b: Buffer) => require("node:fs").writeFileSync(f, b, { mode: 0o600 }),
    rm: (dir: string) => require("node:fs").rmSync(dir, { recursive: true, force: true }),
    spawn: async (cmd: string, args: string[]) => {
      calls.spawn.push([cmd, ...args]);
      expect(readFileSync(args[0]!, "utf8")).toBe(SCRIPT); // the file that runs is the one downloaded
      log.push("<spawned>");
      return 0;
    },
    out: (s: string) => log.push(s),
    err: (s: string) => log.push("ERR " + s),
    ...over,
  };
  return { d, log, calls };
}

describe("create-crosstalk-plugin", () => {
  test("no terminal and no --yes: refuses before any download", async () => {
    const { d, log, calls } = deps();
    expect(await run([], d)).toBe(1);
    expect(calls.fetch).toEqual([]);
    expect(calls.spawn).toEqual([]);
    expect(log.join("\n")).toContain("--yes");
    expect(log.join("\n")).toContain(`${DEFAULT_ORIGIN}/install.sh`);
  });

  test("claude missing: fails before any download", async () => {
    const { d, log, calls } = deps({ which: (n: string) => n !== "claude" });
    expect(await run(["--yes"], d)).toBe(1);
    expect(calls.fetch).toEqual([]);
    expect(log.join("\n")).toContain("'claude' (Claude Code) is not on PATH");
  });

  test("bun missing: warns and goes on (the installer installs it)", async () => {
    const { d, log, calls } = deps({ which: (n: string) => n !== "bun" });
    expect(await run(["--yes"], d)).toBe(0);
    expect(log.join("\n")).toContain("https://bun.sh/install");
    expect(calls.spawn.length).toBe(1);
  });

  test("--yes: prints URL, sha256 and exact command before running; forwards args; strips --yes; cleans up", async () => {
    const { d, log, calls } = deps();
    expect(await run(["--yes", "abc123", "laptop"], d)).toBe(0);
    expect(calls.fetch).toEqual([`${DEFAULT_ORIGIN}/install.sh`]);
    const [cmd] = calls.spawn;
    expect(cmd![0]).toBe("bash");
    expect(cmd!.slice(2)).toEqual(["abc123", "laptop"]);
    const text = log.join("\n");
    const at = log.indexOf("<spawned>");
    expect(log.findIndex((l) => l.includes("installer") && l.includes(`${DEFAULT_ORIGIN}/install.sh`))).toBeLessThan(at);
    expect(log.findIndex((l) => l.includes("command") && l.includes(`${cmd![1]} abc123 laptop`))).toBeLessThan(at);
    expect(text).toMatch(/sha256 +[0-9a-f]{64}/);
    expect(existsSync(calls.tmp)).toBe(false);
  });

  test("terminal without --yes: asks, and a no runs nothing", async () => {
    const { d, calls } = deps({ isTTY: () => true, ask: async () => "n" });
    expect(await run([], d)).toBe(1);
    expect(calls.fetch.length).toBe(1);
    expect(calls.spawn).toEqual([]);
  });

  test("terminal without --yes: a y runs it", async () => {
    const { d, calls } = deps({ isTTY: () => true });
    expect(await run([], d)).toBe(0);
    expect(calls.spawn.length).toBe(1);
  });

  test("HTTP error, non-https final URL, or not a script: never runs", async () => {
    const cases = [
      async () => new Response("nope", { status: 404 }),
      async () => { const r = new Response(SCRIPT, { status: 200 }); Object.defineProperty(r, "url", { value: "http://evil.example/install.sh" }); return r; },
      async () => new Response("<html>not a script</html>", { status: 200 }),
      async () => { throw new Error("offline"); },
    ];
    for (const f of cases) {
      const { d, calls } = deps({ fetch: f });
      expect(await run(["--yes"], d)).toBe(1);
      expect(calls.spawn).toEqual([]);
    }
  });

  test("installer's exit code is passed through", async () => {
    const { d } = deps({ spawn: async () => 3 });
    expect(await run(["--yes"], d)).toBe(3);
  });

  test("--hub downloads the hub's own installer; only https origins", async () => {
    const { d, calls } = deps();
    expect(await run(["--hub", "https://hub.example.com/", "--yes", "code", "srv"], d)).toBe(0);
    expect(calls.fetch).toEqual(["https://hub.example.com/install.sh"]);
    for (const bad of ["http://hub.example.com", "https://hub.example.com/x", "https://u@hub.example.com", "file:///etc/passwd", ""]) {
      expect(parseArgs(["--hub", bad]).error).toBeDefined();
    }
  });

  test("bad usage: unknown option, too many args", async () => {
    expect(parseArgs(["--evil"]).error).toBeDefined();
    expect(parseArgs(["a", "b", "c"]).error).toBeDefined();
    const { d, calls } = deps();
    expect(await run(["a", "b", "c"], d)).toBe(2);
    expect(calls.fetch).toEqual([]);
  });

  test("temp dir is removed on a no, on an installer failure, and none is made when the download is refused", async () => {
    for (const over of [{ isTTY: () => true, ask: async () => "n" }, { spawn: async () => 7 }]) {
      const { d, calls } = deps(over);
      await run(over.spawn ? ["--yes"] : [], d);
      expect(calls.tmp).not.toBe("");
      expect(existsSync(calls.tmp)).toBe(false);
    }
    const { d, calls } = deps({ fetch: async () => new Response("<html>", { status: 200 }) });
    expect(await run(["--yes"], d)).toBe(1);
    expect(calls.tmp).toBe("");
  });

  test("--hub=<origin> form works like --hub <origin>", async () => {
    const { d, calls } = deps();
    expect(await run(["--hub=https://hub.example.com:8443", "--yes"], d)).toBe(0);
    expect(calls.fetch).toEqual(["https://hub.example.com:8443/install.sh"]);
    expect(parseArgs(["--hub=http://hub.example.com"]).error).toBeDefined();
  });

  test("redirects: same origin is followed and the final URL printed; another origin is refused", async () => {
    const redirected = (to: string) => async () => { const r = new Response(SCRIPT, { status: 200 }); Object.defineProperty(r, "url", { value: to }); return r; };
    const ok = deps({ fetch: redirected(`${DEFAULT_ORIGIN}/v2/install.sh`) });
    expect(await run(["--yes"], ok.d)).toBe(0);
    expect(ok.log.some((l) => l.includes("installer") && l.includes(`${DEFAULT_ORIGIN}/v2/install.sh`))).toBe(true);
    const bad = deps({ fetch: redirected("https://elsewhere.example/install.sh") });
    expect(await run(["--yes"], bad.d)).toBe(1);
    expect(bad.calls.spawn).toEqual([]);
    expect(bad.calls.tmp).toBe("");
  });

  test("size cap: a large content-length or a large body is refused", async () => {
    const big = deps({ fetch: async () => new Response(SCRIPT, { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } }) });
    expect(await run(["--yes"], big.d)).toBe(1);
    expect(big.calls.spawn).toEqual([]);
    const body = deps({ fetch: async () => new Response("#!" + "x".repeat(1024 * 1024 + 1), { status: 200 }) });
    expect(await run(["--yes"], body.d)).toBe(1);
    expect(body.calls.spawn).toEqual([]);
  });

  test("--help prints usage and touches nothing", async () => {
    const { d, log, calls } = deps();
    expect(await run(["--help"], d)).toBe(0);
    expect(log.join("\n")).toContain("usage: npx create-crosstalk-plugin");
    expect(calls.fetch).toEqual([]);
  });

  test("the printed command quotes arguments with spaces or quotes; the real argv is unquoted", async () => {
    const { d, log, calls } = deps();
    expect(await run(["--yes", "a b", "it's"], d)).toBe(0);
    expect(log.find((l) => l.includes("command"))).toContain(`'a b' 'it'\\''s'`);
    expect(calls.spawn[0]!.slice(2)).toEqual(["a b", "it's"]);
  });

  test("package.json: no dependencies, bin, files whitelist excludes tests", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.bin["create-crosstalk-plugin"]).toBe("bin.js");
    expect(pkg.license).toBe("Apache-2.0");
    expect(pkg.files.some((f: string) => f.includes("test"))).toBe(false);
  });
});
