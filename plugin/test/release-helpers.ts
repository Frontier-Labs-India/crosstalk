// Throwaway release keys and an SSHSIG writer for tests: the same envelope `ssh-keygen -Y sign` makes, from a fixed
// seed so signatures are deterministic (ed25519) and usable as golden vectors. Never used outside tests.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { fingerprint, NAMESPACE, statementText, type Key, type Keys, type Statement } from "../src/release";

const str = (b: Buffer | string) => { const v = Buffer.from(b); const n = Buffer.alloc(4); n.writeUInt32BE(v.length); return Buffer.concat([n, v]); };

export function testKey(seed: number) {
  const priv: KeyObject = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]), format: "der", type: "pkcs8" });
  const raw = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(12);
  const blob = Buffer.concat([str("ssh-ed25519"), str(raw)]);
  const publicKey = `ssh-ed25519 ${blob.toString("base64")} test-${seed}`;
  const id = fingerprint(blob);
  const entry = (validFrom = "2026-01-01T00:00:00Z", maxVersion?: string): Key => ({ id, publicKey, validFrom, ...(maxVersion ? { maxVersion } : {}) });
  return { priv, blob, publicKey, id, entry };
}
export type TestKey = ReturnType<typeof testKey>;

/** An armored SSHSIG over message, as ssh-keygen -Y sign -n crosstalk-release writes it. */
export function sshsig(message: string, k: TestKey, namespace = NAMESPACE): string {
  const h = createHash("sha512").update(message).digest();
  const signed = Buffer.concat([Buffer.from("SSHSIG"), str(namespace), str(""), str("sha512"), str(h)]);
  const sig = Buffer.concat([str("ssh-ed25519"), str(sign(null, signed, k.priv))]);
  const ver = Buffer.alloc(4); ver.writeUInt32BE(1);
  const b64 = Buffer.concat([Buffer.from("SSHSIG"), ver, str(k.blob), str(namespace), str(""), str("sha512"), str(sig)]).toString("base64");
  return `-----BEGIN SSH SIGNATURE-----\n${b64.match(/.{1,70}/g)!.join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

export const statement = (o: Partial<Statement> & { keyId: string }): Statement => ({
  version: "0.4.4", tarball: "a".repeat(64), installer: "b".repeat(64), signedAt: "2026-12-12T12:00:00Z", revoked: [], promote: "", ...o,
});
/** version.json.sig: the statement, then its signature by k. */
export const sigFile = (st: Statement, k: TestKey) => statementText(st) + sshsig(statementText(st), k);
export const keysFile = (keys: Key[], next: Key | null = null, revoked: string[] = []): Keys => ({ keys, next, revoked });
