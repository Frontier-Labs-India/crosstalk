import { PEER_NAME } from "../../protocol/frames";
import type { Db } from "./db";

export const hashToken = (t: string): string => new Bun.CryptoHasher("sha256").update(t).digest("hex");

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export const newToken = (): string => rand(32).toBase64({ alphabet: "base64url", omitPadding: true });

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(b: Uint8Array): string {
  let bits = 0, v = 0, out = "";
  for (const x of b) {
    v = (v << 8) | x; bits += 8;
    while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return bits ? out + B32[(v << (5 - bits)) & 31] : out;
}

export const INVITE_TTL_MS = 600_000;

// With peer: kind "rotate" enrolls only that existing name and replaces its token; kind "join" enrolls only that new
// name (never an existing peer, so a stale bound invite cannot take over a name enrolled since).
export function newInvite(db: Db, now: number, peer: string | null = null, kind: "rotate" | "join" = "rotate"): string {
  const code = base32(rand(16));
  db.query("INSERT INTO invites(code_hash,expires_at,peer,kind) VALUES(?,?,?,?)").run(hashToken(code), now + INVITE_TTL_MS, peer, kind);
  return code;
}

// maxPeers (tenant limits): a new name, or a rotation that lifts a revocation, is refused once that many peers are active.
// Checked after the code inside the transaction, so a refusal rolls back and does not burn the code.
export function enroll(db: Db, code: string, name: string, now: number, maxPeers?: number):
  { token: string; rotated: boolean } | { error: "bad_code" | "bad_name" | "name_taken" | "peer_limit" } {
  const token = newToken();
  // one transaction, code checked first so junk codes can't probe names;
  // any failure after a valid code rolls back so the code is not burned
  class BadCode {}
  class Fail { constructor(public error: "bad_name" | "name_taken" | "peer_limit") {} }
  const full = () => maxPeers !== undefined
    && (db.query("SELECT count(*) c FROM peers WHERE revoked_at IS NULL AND name<>'hub'").get() as { c: number }).c >= maxPeers;
  const tx = db.transaction((): { token: string; rotated: boolean } => {
    const inv = db.query("UPDATE invites SET used_at=? WHERE code_hash=? AND used_at IS NULL AND expires_at>=? RETURNING peer, kind")
      .get(now, hashToken(code), now) as { peer: string | null; kind: string | null } | null;
    if (!inv) throw new BadCode();
    if (!PEER_NAME.test(name) || name === "hub") throw new Fail("bad_name");
    if (inv.peer !== null && name !== inv.peer) throw new Fail("bad_name");
    if (inv.peer !== null && inv.kind !== "join") {
      // Rotation: new token for the bound name; links kept, a revocation lifted.
      if (db.query("SELECT 1 FROM peers WHERE name=? AND revoked_at IS NOT NULL").get(name) && full()) throw new Fail("peer_limit");
      if (db.query("UPDATE peers SET token_hash=?, revoked_at=NULL WHERE name=?").run(hashToken(token), name).changes !== 1) throw new BadCode();
      db.query("INSERT INTO audit(ts,peer,action,detail) VALUES(?,?,?,?)").run(now, name, "token_rotated", "");
      return { token, rotated: true };
    }
    // New names hub-, hub@, hub., hub_ are reserved too: they could pass for the hub's announcements (R24). Checked
    // after rotation, so a peer that already has such a name can still rotate its token.
    if (/^hub[-@._]/.test(name)) throw new Fail("bad_name");
    if (db.query("SELECT 1 FROM peers WHERE name=?").get(name)) throw new Fail("name_taken");
    if (full()) throw new Fail("peer_limit");
    db.query("INSERT INTO peers(name,token_hash,created_at) VALUES(?,?,?)").run(name, hashToken(token), now);
    return { token, rotated: false };
  });
  try { return tx(); } catch (e) {
    if (e instanceof Fail) return { error: e.error };
    if (e instanceof BadCode) return { error: "bad_code" };
    throw e;
  }
}

export function authenticate(db: Db, token: string): string | null {
  const r = db.query("SELECT name FROM peers WHERE token_hash=? AND revoked_at IS NULL AND name<>'hub'").get(hashToken(token)) as { name: string } | null;
  return r?.name ?? null;
}

export const isLinked = (db: Db, a: string, b: string): boolean =>
  !!db.query("SELECT 1 FROM links WHERE a=? AND b=?").get(a, b);

export function link(db: Db, a: string, b: string) {
  db.transaction(() => {
    for (const [x, y] of [[a, b], [b, a]]) db.query("INSERT OR IGNORE INTO links(a,b) VALUES(?,?)").run(x!, y!);
  })();
}

export const unlink = (db: Db, a: string, b: string) =>
  void db.query("DELETE FROM links WHERE (a=?1 AND b=?2) OR (a=?2 AND b=?1)").run(a, b);

// A revocation also spends the peer's pending bound codes, so a rotation code issued earlier cannot lift it later.
export const revoke = (db: Db, name: string, now: number) =>
  db.transaction(() => {
    db.query("UPDATE invites SET used_at=? WHERE peer=? AND used_at IS NULL").run(now, name);
    return db.query("UPDATE peers SET revoked_at=? WHERE name=? AND revoked_at IS NULL").run(now, name).changes === 1;
  }).immediate();

export const isActive = (db: Db, peer: string): boolean =>
  !!db.query("SELECT 1 FROM peers WHERE name=? AND revoked_at IS NULL AND name<>'hub'").get(peer);
