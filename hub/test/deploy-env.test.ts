// Tenant limits reach the hub on every documented deployment path.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LIMIT_VARS } from "../src/limits";

test("compose passes every tenant limit variable through, empty meaning unset; the bare-server admin wrapper reads them", () => {
  const compose = readFileSync(join(import.meta.dir, "../../deploy/compose/compose.yaml"), "utf8");
  const admin = readFileSync(join(import.meta.dir, "../../deploy/crossctl-admin"), "utf8");
  expect(LIMIT_VARS.length).toBe(10);
  for (const v of LIMIT_VARS) {
    expect(compose).toContain(`${v}: \${${v}:-}`);
    expect(admin).toContain(v.startsWith("HUB_MAX_") ? "HUB_MAX_" : v);
  }
});

// Runs the real wrapper with its paths pointed at a scratch hub.env and `sudo … env` replaced by an argv print.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
function wrapperArgs(hubEnv: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "admin-"));
  const src = readFileSync(join(import.meta.dir, "../../deploy/crossctl-admin"), "utf8");
  const s = src.replaceAll("/etc/claude-cross/hub.env", join(dir, "hub.env")).replace("cd /opt/claude-cross-hub", `cd ${dir}`)
    .replace("exec sudo -u claude-cross env ", "printf '%s\\n' ");
  expect(s).not.toBe(src);
  writeFileSync(join(dir, "hub.env"), hubEnv);
  writeFileSync(join(dir, "w.sh"), s);
  const p = Bun.spawnSync(["bash", join(dir, "w.sh"), "status"]);
  expect(p.exitCode).toBe(0);
  return p.stdout.toString().trim().split("\n");
}

test("crossctl-admin passes the running hub's limit variables from hub.env (plain or quoted), and nothing else", () => {
  const all = LIMIT_VARS.map((v, i) => `${v}=${v === "HUB_READONLY_FILE" ? "/data/READONLY" : v.startsWith("HUB_MAX") || v.startsWith("HUB_WS") ? 100 + i : 1}`);
  const args = wrapperArgs(["TG_BOT_TOKEN=123:secret", "HUB_DB=/var/lib/claude-cross/hub.db", ...all, ""].join("\n"));
  for (const line of all) expect(args).toContain(line);
  expect(args.join("\n")).not.toContain("TG_BOT_TOKEN");
  expect(args.at(-1)).toBe("status");
  const q = wrapperArgs(['HUB_MAX_DB_BYTES="5000"', "HUB_MAX_PEERS='3'", "HUB_TENANT_MODE=1 # on", 'HUB_READONLY_FILE="/x y"', "# HUB_READONLY=1", ""].join("\n"));
  expect(q).toContain("HUB_MAX_DB_BYTES=5000");
  expect(q).toContain("HUB_MAX_PEERS=3");
  expect(q.join("\n")).not.toMatch(/HUB_TENANT_MODE|HUB_READONLY/); // inline comments, spaces and commented lines are not passed (documented)
});
