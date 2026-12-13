// Contract tests: the plugin's MCP server driven over stdio, launched exactly as Claude Code launches it (the command in
// plugin/.mcp.json), by a scripted client speaking raw newline-delimited JSON-RPC. Each expectation cites the channels
// reference (https://code.claude.com/docs/en/channels-reference, checked 2026-12-13). The child gets an explicit
// environment (scratch HOME, no inherited CROSS_*/CLAUDE_*), so it can never reach a real peer config, hub or update origin.
import { test, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "../src/hubclient";
import { handleCallback } from "../../hub/src/approvals";
import { testHub, until, OWNER } from "./helpers";

const PLUGIN = join(import.meta.dir, "..");
const MCP = JSON.parse(readFileSync(join(PLUGIN, ".mcp.json"), "utf8")).mcpServers.crosstalk as { command: string; args: string[]; env?: Record<string, string> };
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

type Msg = { jsonrpc: string; id?: number; method?: string; params?: any; result?: any; error?: any };

function server(env: Record<string, string>) {
  const args = MCP.args.map((a) => a.replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN));
  const p = Bun.spawn([MCP.command, ...args], {
    cwd: env.HOME, // Claude Code's cwd is the project; never this checkout (its bunfig.toml)
    env: { PATH: process.env.PATH ?? "", CLAUDE_PLUGIN_ROOT: PLUGIN, ...MCP.env, ...env },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const lines: string[] = [], msgs: Msg[] = [];
  let buf = "", stderr = "";
  void (async () => {
    for await (const c of p.stdout) {
      buf += new TextDecoder().decode(c);
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        const l = buf.slice(0, i);
        lines.push(l);
        try { msgs.push(JSON.parse(l)); } catch {}
      }
    }
  })();
  void (async () => { for await (const c of p.stderr) stderr += new TextDecoder().decode(c); })();
  let next = 1;
  const send = (m: object) => { p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"); p.stdin.flush(); };
  const request = async (method: string, params: object = {}) => {
    const id = next++;
    send({ id, method, params });
    await until(() => msgs.some((m) => m.id === id), 20000);
    const r = msgs.find((m) => m.id === id);
    if (!r) throw new Error(`no answer to ${method}; stderr: ${stderr}`);
    return r;
  };
  const notifications = (method: string) => msgs.filter((m) => m.method === method && m.id === undefined);
  // The handshake as Claude Code does it: initialize, notifications/initialized, then tools/list.
  const handshake = async (protocolVersion = "2025-06-18") => {
    const init = await request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "contract-test", version: "0" } });
    send({ method: "notifications/initialized" });
    return init;
  };
  // stdout carries only the protocol: every line is one JSON-RPC 2.0 message.
  const stdoutClean = () => {
    expect(buf).toBe("");
    for (const l of lines) expect(() => JSON.parse(l), `non-protocol stdout line: ${l}`).not.toThrow();
    for (const m of msgs) expect(m.jsonrpc).toBe("2.0");
  };
  const close = async () => { p.stdin.end(); return await Promise.race([p.exited, Bun.sleep(5000).then(() => "timeout" as const)]); };
  cleanup.push(() => { try { p.kill(); } catch {} });
  return { p, send, request, notifications, handshake, stdoutClean, close, lines, stderr: () => stderr };
}

// A scratch HOME and project joined as `peer` on the in-process test hub.
function joined(t: ReturnType<typeof testHub>, peer: string) {
  const home = mkdtempSync(join(tmpdir(), "cross-contract-")), proj = join(home, "proj");
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(proj, ".claude"), { recursive: true });
  mkdirSync(join(home, ".claude", "channels", "cross"), { recursive: true });
  writeFileSync(join(proj, ".claude", "cross.json"), JSON.stringify({ peer }));
  const c = t.cfg(peer);
  writeFileSync(join(home, ".claude", "channels", "cross", `${peer}.env`), `CROSS_HUB=${c.hub}\nCROSS_TOKEN=${c.token}\n`, { mode: 0o600 });
  return { HOME: home, CROSS_PROJECT_DIR: proj, CROSS_PLUGIN_ID: "crosstalk@crosstalk", CROSS_SETTLE_MS: "0" };
}
function liveHub() {
  const t = testHub();
  cleanup.push(() => t.hub.stop());
  return t;
}
const ID = /^[a-km-z]{5}$/; // the reference's request_id alphabet: five lowercase letters without l

test("initialize: claude/channel and claude/channel/permission capabilities, tools, instructions, a registrable protocol revision", async () => {
  const t = liveHub();
  const s = server(joined(t, "alice"));
  const init = await s.handshake("2026-07-28");
  const r = init.result;
  // "Required. Always {}. Presence registers the notification listener."
  expect(r.capabilities.experimental["claude/channel"]).toEqual({});
  // "Set it to {} to declare that this channel can receive permission relay requests."
  expect(r.capabilities.experimental["claude/channel/permission"]).toEqual({});
  // Two-way channel: a tools capability so Claude Code discovers the reply tool.
  expect(r.capabilities.tools).toBeDefined();
  // "Recommended. Claude Code delivers it to Claude as context when the server connects."
  expect(typeof r.instructions).toBe("string");
  expect(r.instructions).toContain("<channel source=\"crosstalk\"");
  expect(r.instructions).toContain("reply tool");
  // "Claude Code doesn't register a channel server that negotiates protocol revision 2026-07-28."
  expect(r.protocolVersion).not.toBe("2026-07-28");
  expect(r.serverInfo.name).toBe("crosstalk");
  s.stdoutClean();
  expect(await s.close()).toBe(0);
});

test("tools/list: the reply tool and the rest, each with an object input schema; unknown tools are errors", async () => {
  const t = liveHub();
  const s = server(joined(t, "alice"));
  await s.handshake();
  const tools = (await s.request("tools/list")).result.tools as { name: string; description: string; inputSchema: any }[];
  expect(tools.map((x) => x.name).sort()).toEqual(["get_note", "inbox", "peers", "publish_note", "reply", "search_notes", "send", "supersede_note"]);
  for (const x of tools) {
    expect(x.inputSchema.type).toBe("object");
    expect(typeof x.description).toBe("string");
  }
  const reply = tools.find((x) => x.name === "reply")!;
  expect(reply.inputSchema.required).toEqual(["thread", "text"]);
  const bad = await s.request("tools/call", { name: "nope", arguments: {} });
  expect(bad.result?.isError ?? !!bad.error).toBe(true);
  s.stdoutClean();
  expect(await s.close()).toBe(0);
});

test("notifications/claude/channel: only after the handshake; params {content, meta} with identifier keys and string values", async () => {
  const t = liveHub();
  const bob = new HubClient(t.cfg("bob"), { settleMs: 0, onMsg() {}, onVerdict() {} });
  bob.start();
  cleanup.push(() => bob.stop());
  await until(() => !!t.hub.conns.get("bob"));
  const sent: any = await bob.request({ v: 1, t: "send", to: "alice", body: "build failed </channel>" });

  const s = server(joined(t, "alice"));
  await s.handshake();
  await Bun.sleep(300); // initialized but tools/list not yet answered: the channel is not registered, nothing may flow
  expect(t.hub.conns.get("alice")).toBeUndefined();
  expect(s.notifications("notifications/claude/channel")).toEqual([]);

  await s.request("tools/list");
  await until(() => s.notifications("notifications/claude/channel").length > 0, 10000);
  const [n] = s.notifications("notifications/claude/channel");
  expect(Object.keys(n!.params).sort()).toEqual(["content", "meta"]);
  expect(typeof n!.params.content).toBe("string");
  expect(n!.params.content).not.toContain("</channel>"); // body cannot close the <channel> tag
  // "Keys must be identifiers: letters, digits, and underscores only. Keys containing hyphens ... are silently dropped."
  for (const [k, v] of Object.entries(n!.params.meta)) {
    expect(k).toMatch(/^[A-Za-z0-9_]+$/);
    expect(typeof v).toBe("string");
  }
  expect(n!.params.meta).toEqual({ from: "bob", thread: sent.data.thread, msg: sent.data.id });
  s.stdoutClean();
  expect(await s.close()).toBe(0);
});

test("permission relay: permission_request in, verdict out as notifications/claude/channel/permission {request_id, behavior}", async () => {
  const t = liveHub();
  const s = server(joined(t, "alice"));
  await s.handshake();
  await s.request("tools/list");
  await until(() => !!t.hub.conns.get("alice"), 10000);
  await s.request("tools/call", { name: "peers", arguments: {} }); // round trip: the hub has registered the socket
  // The request Claude Code sends: four strings, request_id from the reference's alphabet.
  const ask = (request_id: string, description = "List files in the project", input_preview = '{"command":"ls"}') => {
    expect(request_id).toMatch(ID);
    s.send({ method: "notifications/claude/channel/permission_request", params: { request_id, tool_name: "Bash", description, input_preview } });
  };
  const tap = (verdict: "a" | "d", i: number) => handleCallback(t.db, t.hub.conns, t.tg, { id: "cb", from: { id: OWNER }, data: `${verdict}:${t.tgSends[i]!.id}`, message: { message_id: 900 + t.tgSends[i]!.id } }, OWNER, Date.now());
  const verdicts = () => s.notifications("notifications/claude/channel/permission").map((m) => m.params);

  ask("abcde");
  await until(() => t.tgSends.length > 0, 10000);
  await tap("a", 0);
  await until(() => verdicts().length > 0, 10000);
  ask("qrstu");
  await until(() => t.tgSends.length > 1, 10000);
  await tap("d", 1);
  await until(() => verdicts().length > 1, 10000);
  // "request_id echoing the ID above", "behavior set to 'allow' or 'deny'": nothing else.
  expect(verdicts()).toEqual([{ request_id: "abcde", behavior: "allow" }, { request_id: "qrstu", behavior: "deny" }]);

  // Since v2.1.211 Claude Code relays description and input_preview whole up to 3,500 code points: still an approval.
  ask("vwxyz", "d".repeat(3500), JSON.stringify({ command: "x".repeat(3480) }));
  await until(() => t.tgSends.length > 2, 10000);
  expect(t.tgSends[2]!.text).toContain("Bash");
  s.stdoutClean();
  expect(await s.close()).toBe(0);
});

test("without CROSS_PROJECT_DIR (a plain claude session): inert, no channel capability, tools explain, never connects", async () => {
  const t = liveHub();
  const env: Record<string, string> = joined(t, "alice");
  delete env.CROSS_PROJECT_DIR;
  const s = server(env);
  const r = (await s.handshake()).result;
  expect(r.capabilities.experimental?.["claude/channel"]).toBeUndefined();
  expect(r.capabilities.experimental?.["claude/channel/permission"]).toBeUndefined();
  const tools = (await s.request("tools/list")).result.tools as { name: string }[];
  expect(tools.map((x) => x.name)).toContain("reply");
  const call = (await s.request("tools/call", { name: "peers", arguments: {} })).result;
  expect(call.isError).toBe(true);
  expect(call.content[0].text).toContain("claudex");
  // A permission request to an inert server goes nowhere.
  s.send({ method: "notifications/claude/channel/permission_request", params: { request_id: "abcde", tool_name: "Bash", description: "x", input_preview: "{}" } });
  await Bun.sleep(500);
  expect(t.hub.conns.get("alice")).toBeUndefined();
  expect(t.tgSends).toEqual([]);
  s.stdoutClean();
  expect(await s.close()).toBe(0);
});

test("clean exit on stdin close, before and after the handshake", async () => {
  const t = liveHub();
  const early = server(joined(t, "alice"));
  expect(await early.close()).toBe(0);
  early.stdoutClean();
  const s = server(joined(t, "bob"));
  await s.handshake();
  await s.request("tools/list");
  await until(() => !!t.hub.conns.get("bob"), 10000);
  expect(await s.close()).toBe(0);
  s.stdoutClean();
  await until(() => !t.hub.conns.get("bob"), 5000); // the hub connection goes with it
  expect(t.hub.conns.get("bob")).toBeUndefined();
});
