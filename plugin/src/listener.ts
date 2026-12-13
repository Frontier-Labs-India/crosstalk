// Is the TCP listener on this local port owned by this OS user? Checked before a token is sent to a loopback hub, so on a
// shared machine another user's program holding the port (while our local hub is down) never receives it.
// Linux/WSL: the uid column of the LISTEN rows in /proc/net/tcp and tcp6. Elsewhere (macOS): lsof, which without
// privileges lists only this user's sockets. Fails closed: no listener found, or no way to look, counts as not ours.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

export function listenerUids(port: number): number[] | null {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const uids: number[] = [];
  let procOk = false;
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try { text = readFileSync(f, "utf8"); procOk = true; } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      // sl local_address rem_address st ... uid: any address on this port counts (a wildcard listener serves 127.0.0.1 too)
      if (c[3] === "0A" && c[1]?.endsWith(`:${hex}`)) uids.push(Number(c[7]));
    }
  }
  if (procOk) return uids;
  const r = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fu"], { encoding: "utf8" });
  if (r.error) return null;
  return (r.stdout ?? "").split("\n").filter((l) => /^u\d+$/.test(l)).map((l) => Number(l.slice(1)));
}

export function listenerIsMine(port: number): boolean {
  const uids = listenerUids(port), me = process.getuid?.();
  return me !== undefined && !!uids && uids.length > 0 && uids.every((u) => u === me);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** For a loopback hub URL: null when the listener is this user's (or the hub is not local), else why the token is withheld. */
export function loopbackRefusal(hubUrl: string): string | null {
  let u: URL;
  try { u = new URL(hubUrl); } catch { return null; }
  if (!LOOPBACK.has(u.hostname)) return null;
  const port = Number(u.port || (u.protocol === "wss:" ? 443 : 80));
  if (listenerIsMine(port)) return null;
  return listenerUids(port)?.length === 0 ? `not running (nothing listens on port ${port})` : `port ${port} on 127.0.0.1 is held by another user's program`;
}
