import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPeerConfig } from "../src/config";

test("loadPeerConfig reads cross.json then the peer env file, names missing files", () => {
  const home = mkdtempSync(join(tmpdir(), "cross-home-")), proj = mkdtempSync(join(tmpdir(), "cross-proj-"));
  const env = { HOME: home, CROSS_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: "/nope", PWD: "/nope" };
  expect(() => loadPeerConfig(env)).toThrow(join(proj, ".claude", "cross.json"));
  mkdirSync(join(proj, ".claude"));
  writeFileSync(join(proj, ".claude", "cross.json"), JSON.stringify({ peer: "../evil" }));
  expect(() => loadPeerConfig(env)).toThrow("invalid peer");
  writeFileSync(join(proj, ".claude", "cross.json"), JSON.stringify({ peer: "alice" }));
  const envFile = join(home, ".claude", "channels", "cross", "alice.env");
  expect(() => loadPeerConfig(env)).toThrow(envFile);
  mkdirSync(join(home, ".claude", "channels", "cross"), { recursive: true });
  writeFileSync(envFile, "CROSS_HUB=https://h/v1/ws\nCROSS_TOKEN=tok=en\n");
  expect(() => loadPeerConfig(env)).toThrow("must start with ws:// or wss://");
  writeFileSync(envFile, "# c\nCROSS_HUB=wss://h/v1/ws\nCROSS_TOKEN=tok=en\n");
  expect(loadPeerConfig(env)).toEqual({ peer: "alice", hub: "wss://h/v1/ws", token: "tok=en" });
  expect(loadPeerConfig({ HOME: home, CLAUDE_PROJECT_DIR: proj, PWD: "/nope" }).peer).toBe("alice");
  expect(loadPeerConfig({ HOME: home, PWD: proj }).peer).toBe("alice");
});
