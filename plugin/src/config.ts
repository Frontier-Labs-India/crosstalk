import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PEER_NAME } from "./protocol/frames";

export type PeerConfig = { peer: string; hub: string; token: string };

function read(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { throw new Error(`cross: missing or unreadable ${path} (run crossctl join)`); }
}

/** This directory's peer name (from .claude/cross.json) and the path of its token file. */
export function peerFiles(env: Record<string, string | undefined> = process.env): { peer: string; envFile: string } {
  const dir = env.CROSS_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || env.PWD || process.cwd();
  const cross = join(dir, ".claude", "cross.json");
  let peer: unknown;
  try { peer = JSON.parse(read(cross))?.peer; } catch (e) {
    throw (e as Error).message.startsWith("cross:") ? e : new Error(`cross: invalid JSON in ${cross}`);
  }
  // The name becomes part of a file path: validate before using it.
  if (typeof peer !== "string" || !PEER_NAME.test(peer)) throw new Error(`cross: invalid peer in ${cross}`);
  return { peer, envFile: join(env.HOME || homedir(), ".claude", "channels", "cross", `${peer}.env`) };
}

export function loadPeerConfig(env: Record<string, string | undefined> = process.env): PeerConfig {
  const { peer, envFile } = peerFiles(env);
  const vals: Record<string, string> = {};
  for (const line of read(envFile).split(/\r?\n/)) {
    const m = /^\s*(CROSS_HUB|CROSS_TOKEN)=(.*)$/.exec(line);
    if (m) vals[m[1]!] = m[2]!.trim();
  }
  if (!vals.CROSS_HUB || !vals.CROSS_TOKEN) throw new Error(`cross: CROSS_HUB and CROSS_TOKEN required in ${envFile}`);
  if (!/^wss?:\/\//.test(vals.CROSS_HUB)) throw new Error(`cross: CROSS_HUB in ${envFile} must start with ws:// or wss://`);
  return { peer, hub: vals.CROSS_HUB, token: vals.CROSS_TOKEN };
}
