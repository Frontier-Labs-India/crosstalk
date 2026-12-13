// Release signatures: verifies an update against the release keys pinned in plugin/release-keys.json before
// install.sh unpacks it. Node/Bun built-ins only and no imports from this repo: build-dist.sh embeds this file in the
// one-line installer, which runs it with bun before anything from the downloaded bundle runs.
//
// version.json.sig = a canonical statement, then an SSHSIG envelope (`ssh-keygen -Y sign -n crosstalk-release`) over
// exactly the statement's bytes. Statement (LF line ends, this order, nothing else):
//   crosstalk-release-v1
//   version=<x.y.z>              the bundle's plugin version
//   tarball-sha256=<hex>         sha256 of dl/claude-cross.tar.gz
//   installer-sha256=<hex>       sha256 of the top-level install.sh served beside it
//   signed-at=<YYYY-MM-DDTHH:MM:SSZ>
//   key-id=SHA256:<base64>       the signing key's OpenSSH fingerprint (ssh-keygen -l)
//   revoked=<key-id,...>         keys this release revokes (may be empty)
//   promote=<key-id>             the key this release makes the active one (may be empty)
// version.json stays {"version","sha256"}, so older clients keep parsing it; they ignore the .sig.
// docs/RELEASING.md has the owner's side; scripts/release-sign.sh writes the file.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const NAMESPACE = "crosstalk-release";
// Missing signature: refused by every build that pins at least one key (no warn window: a strippable .sig protects
// nothing). A build pinning no key (a checkout before the owner's first key) checks the sha256 alone, as before.
// Clients from before this file (0.4.3 and older) verify nothing: their first signed update is unsigned trust.
/** How far in the future signed-at may lie (a machine's clock running behind the owner's). */
export const SKEW_MS = 24 * 3_600_000;

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const CANON = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/; // no leading zeros: one spelling per version
const SHA = /^[0-9a-f]{64}$/;
const KEY_ID = /^SHA256:[A-Za-z0-9+/]{43}$/;
const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** a > b, both strict x.y.z; anything malformed is never newer. */
export function newer(a: string, b: string): boolean {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

/** maxVersion: the highest version the key may sign (a retired key). Version-based, not time-based: signed-at is the
 * signer's own claim, so a leaked key could backdate past any time limit, but it cannot sign above maxVersion. */
export type Key = { id: string; publicKey: string; validFrom: string; maxVersion?: string };
export type Keys = { keys: Key[]; next: Key | null; revoked: string[] };
export type Statement = { version: string; tarball: string; installer: string; signedAt: string; keyId: string; revoked: string[]; promote: string };

/** OpenSSH's SHA256 fingerprint of a public key blob, as ssh-keygen -l prints it. */
export const fingerprint = (blob: Buffer): string => `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;

// SSH wire format: uint32 length, then bytes
function reader(b: Buffer) {
  let off = 0;
  const take = (n: number) => { if (off + n > b.length) throw new Error("truncated"); const v = b.subarray(off, off + n); off += n; return v; };
  return { take, str: () => take(take(4).readUInt32BE(0)), done: () => off === b.length };
}

/** "ssh-ed25519 <base64> [comment]" to its key blob; throws on anything else. */
function sshPubBlob(line: string): Buffer {
  const m = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})( [^\n]*)?$/.exec(line);
  if (!m) throw new Error("not an ssh-ed25519 public key");
  const blob = Buffer.from(m[1]!, "base64"), r = reader(blob);
  if (r.str().toString() !== "ssh-ed25519" || r.str().length !== 32 || !r.done()) throw new Error("not an ssh-ed25519 public key");
  return blob;
}

function parseKey(k: unknown, where: string): Key {
  const o = k as Key;
  if (!o || typeof o !== "object" || typeof o.publicKey !== "string" || typeof o.id !== "string" || typeof o.validFrom !== "string" || !DATE.test(o.validFrom)
    || (o.maxVersion !== undefined && (typeof o.maxVersion !== "string" || !CANON.test(o.maxVersion)))
    || Object.keys(o).some((f) => !["id", "publicKey", "validFrom", "maxVersion"].includes(f)))
    throw new Error(`${where}: needs id, publicKey, validFrom (YYYY-MM-DDTHH:MM:SSZ) and optional maxVersion (x.y.z), nothing else`);
  if (fingerprint(sshPubBlob(o.publicKey)) !== o.id) throw new Error(`${where}: id is not the fingerprint of its publicKey`);
  return { id: o.id, publicKey: o.publicKey, validFrom: o.validFrom, ...(o.maxVersion ? { maxVersion: o.maxVersion } : {}) };
}

/** plugin/release-keys.json: { keys: Key[], next: Key | null, revoked: key-id[] }. Throws a one-line reason. */
export function parseKeys(text: string): Keys {
  const o = JSON.parse(text);
  if (!o || !Array.isArray(o.keys) || !("next" in o) || !Array.isArray(o.revoked) || !o.revoked.every((r: unknown) => typeof r === "string" && KEY_ID.test(r)))
    throw new Error("release-keys.json needs keys (array), next (key or null) and revoked (array of key ids)");
  return { keys: o.keys.map((k: unknown, i: number) => parseKey(k, `keys[${i}]`)), next: o.next === null ? null : parseKey(o.next, "next"), revoked: o.revoked };
}

export const statementText = (s: Statement): string =>
  `crosstalk-release-v1\nversion=${s.version}\ntarball-sha256=${s.tarball}\ninstaller-sha256=${s.installer}\nsigned-at=${s.signedAt}\nkey-id=${s.keyId}\nrevoked=${s.revoked.join(",")}\npromote=${s.promote}\n`;

/** Strict: the text must be exactly the canonical spelling of what it parses to. */
export function parseStatement(text: string): Statement {
  const m = /^crosstalk-release-v1\nversion=(.*)\ntarball-sha256=(.*)\ninstaller-sha256=(.*)\nsigned-at=(.*)\nkey-id=(.*)\nrevoked=(.*)\npromote=(.*)\n$/.exec(text);
  if (!m) throw new Error("malformed statement");
  const [, version, tarball, installer, signedAt, keyId, rev, promote] = m as unknown as string[];
  const revoked = rev ? rev.split(",") : [];
  if (!CANON.test(version!) || !SHA.test(tarball!) || !SHA.test(installer!) || !DATE.test(signedAt!) || isNaN(Date.parse(signedAt!)) || !KEY_ID.test(keyId!)
    || !revoked.every((r) => KEY_ID.test(r)) || (promote !== "" && !KEY_ID.test(promote!)))
    throw new Error("malformed statement");
  return { version: version!, tarball: tarball!, installer: installer!, signedAt: signedAt!, keyId: keyId!, revoked, promote: promote! };
}

const BEGIN = "-----BEGIN SSH SIGNATURE-----\n", END = "\n-----END SSH SIGNATURE-----\n";
/** version.json.sig into the statement (with its parsed form) and the armored signature's bytes. Throws if malformed. */
export function splitSig(file: string): { text: string; statement: Statement; sig: Buffer } {
  const i = file.indexOf(BEGIN);
  if (i < 0 || !file.endsWith(END)) throw new Error("malformed");
  const body = file.slice(i + BEGIN.length, file.length - END.length);
  if (!/^[A-Za-z0-9+/=\n]+$/.test(body)) throw new Error("malformed");
  const text = file.slice(0, i);
  return { text, statement: parseStatement(text), sig: Buffer.from(body.replace(/\n/g, ""), "base64") };
}

/** An SSHSIG (PROTOCOL.sshsig) over message by exactly this ed25519 key blob, in our namespace. Malformed: false.
 * Throws only if this runtime cannot do ed25519 at all (an old bun), so that is reported as such, not as a bad signature. */
export function verifySshsig(message: string, sig: Buffer, blob: Buffer): boolean {
  let signed: Buffer, raw: Buffer, pubRaw: Buffer;
  try {
    const r = reader(sig);
    if (r.take(6).toString() !== "SSHSIG" || r.take(4).readUInt32BE(0) !== 1) return false;
    const pub = r.str(), ns = r.str().toString(), reserved = r.str(), alg = r.str().toString(), s = reader(r.str());
    if (!r.done() || !pub.equals(blob) || ns !== NAMESPACE || reserved.length || (alg !== "sha512" && alg !== "sha256")) return false;
    if (s.str().toString() !== "ssh-ed25519") return false;
    raw = s.str();
    if (raw.length !== 64 || !s.done()) return false;
    const str = (b: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
    signed = Buffer.concat([Buffer.from("SSHSIG"), str(Buffer.from(ns)), str(reserved), str(Buffer.from(alg)), str(createHash(alg).update(message).digest())]);
    const pk = reader(blob); pk.str(); pubRaw = pk.str();
  } catch { return false; }
  try {
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pubRaw]), format: "der", type: "spki" });
    return verify(null, signed, key, raw);
  } catch (e) { throw new Error(`this bun cannot check ed25519 signatures (${(e as Error).message}); upgrade bun (tested with 1.4.5)`); }
}

/** unpinned: no keys at all (a build from a checkout without keys), the sha256 alone as before; else every release
 * must be signed. */
export const mode = (keys: Keys): "unpinned" | "enforce" => (!keys.keys.length && !keys.next ? "unpinned" : "enforce");

export type VerifyInput = {
  keys: Keys | string; sig: string | null; tarballSha: string;
  installed?: string;     // version installed now: an older signed version is refused (rollback)
  version?: string; sha256?: string; // what version.json said: must agree with the signed statement
  allowDowngrade?: boolean; fpr?: string; now?: number;
};
export type VerifyResult = { ok: true; statement?: Statement } | { ok: false; reason: string };

export function verifyRelease(o: VerifyInput): VerifyResult {
  const no = (reason: string): VerifyResult => ({ ok: false, reason });
  let keys: Keys;
  try { keys = typeof o.keys === "string" ? parseKeys(o.keys) : o.keys; } catch (e) { return no(`the pinned release-keys.json is invalid (${(e as Error).message})`); }
  const m = mode(keys);
  if (!o.sig) {
    if (o.fpr) return no("the release is not signed (no version.json.sig at the origin), and CROSS_RELEASE_KEY_FPR asks for a signed one");
    if (m === "unpinned") return { ok: true };
    return no("the release is not signed (no version.json.sig at the origin)");
  }
  if (m === "unpinned") return o.fpr ? no("no release keys are pinned to check CROSS_RELEASE_KEY_FPR against") : { ok: true };
  let p: ReturnType<typeof splitSig>;
  try { p = splitSig(o.sig); } catch { return no("malformed signature file (version.json.sig)"); }
  const st = p.statement;
  const key = keys.keys.find((k) => k.id === st.keyId) ?? (keys.next?.id === st.keyId && st.promote === st.keyId ? keys.next : undefined);
  if (!key) return no(keys.next?.id === st.keyId ? `signed by the next key ${st.keyId} without promoting it` : `signed by unknown key ${st.keyId}`);
  if (o.fpr && o.fpr !== st.keyId) return no(`signed by ${st.keyId}, not by CROSS_RELEASE_KEY_FPR=${o.fpr}`);
  if (keys.revoked.includes(st.keyId) || st.revoked.includes(st.keyId)) return no(`signing key ${st.keyId} is revoked`);
  try {
    if (!verifySshsig(p.text, p.sig, sshPubBlob(key.publicKey))) return no(`bad signature (version.json.sig does not verify with key ${st.keyId})`);
  } catch (e) { return no((e as Error).message); }
  const at = Date.parse(st.signedAt), now = o.now ?? Date.now();
  if (at > now + SKEW_MS) return no(`signed at ${st.signedAt}, in the future: check this machine's clock`);
  if (at < Date.parse(key.validFrom)) return no(`signed at ${st.signedAt}, before its key's valid-from ${key.validFrom}`);
  if (key.maxVersion && newer(st.version, key.maxVersion)) return no(`key ${st.keyId} is retired: it may sign up to maxVersion ${key.maxVersion}, not ${st.version}`);
  if (st.tarball !== o.tarballSha) return no("the tarball does not match the signed manifest");
  if ((o.version && o.version !== st.version) || (o.sha256 && o.sha256 !== st.tarball)) return no("version.json does not match the signed manifest");
  if (o.installed && newer(o.installed, st.version) && !o.allowDowngrade)
    return no(`refusing to downgrade ${o.installed} → ${st.version} (an old release replayed?); crossctl update --force-downgrade installs it on purpose`);
  return { ok: true, statement: st };
}

/** After unpacking a signed bundle: it must pin the key it was signed by (or the one it promotes) and carry every
 * revocation, the statement's and those pinned before, so the chain of trust continues; and it must be the version its
 * signature names. A reason, or null. */
export function checkBundle(st: Statement, keys: Keys | string, bundleVersion: string, pinned?: Keys | string): string | null {
  let k: Keys, was: Keys | undefined;
  try { k = typeof keys === "string" ? parseKeys(keys) : keys; } catch (e) { return `the new bundle's release-keys.json is invalid (${(e as Error).message})`; }
  try { was = typeof pinned === "string" ? parseKeys(pinned) : pinned; } catch (e) { return `the pinned release-keys.json is invalid (${(e as Error).message})`; }
  if (bundleVersion !== st.version) return `the bundle is version ${bundleVersion}, its signature says ${st.version}`;
  const carry = st.promote || st.keyId;
  if (!k.keys.some((x) => x.id === carry)) return `the new bundle does not pin ${carry}, the key its signature hands trust to`;
  for (const r of [...st.revoked, ...(was?.revoked ?? [])])
    if (!k.revoked.includes(r) || k.keys.some((x) => x.id === r) || k.next?.id === r) return `the new bundle does not carry the revocation of ${r}`;
  return null;
}

// CLI, for install.sh:
//   bun release.ts verify --keys F --tarball F [--sig F] [--installed V] [--version V] [--sha256 H] [--allow-downgrade] [--fpr ID]
//   bun release.ts check-bundle --keys F --sig F --bundle DIR
// verify prints "signature verified: ..." on stdout only for a verified signature (install.sh then runs check-bundle),
// nothing when no key is pinned. Refusal: one "crosstalk: not installing: ..." line on stderr, exit 1.
if (import.meta.main) {
  const [cmd, ...a] = process.argv.slice(2);
  const opt = (n: string) => { const i = a.indexOf(n); return i < 0 ? undefined : a[i + 1]; };
  const read = (f: string | undefined) => (f ? readFileSync(f, "utf8") : null);
  const refuse = (r: string): never => { console.error(`crosstalk: not installing: ${r}; the current version is kept`); process.exit(1); };
  try {
    if (cmd === "verify") {
      const fpr = process.env.CROSS_RELEASE_KEY_FPR || opt("--fpr");
      const r = verifyRelease({
        keys: read(opt("--keys"))!, sig: read(opt("--sig")), tarballSha: createHash("sha256").update(readFileSync(opt("--tarball")!)).digest("hex"),
        installed: opt("--installed"), version: opt("--version"), sha256: opt("--sha256"), allowDowngrade: a.includes("--allow-downgrade"), fpr,
      });
      if (!r.ok) refuse(r.reason);
      else if (r.statement) console.log(`signature verified: ${r.statement.version} signed by ${r.statement.keyId} at ${r.statement.signedAt}`);
    } else if (cmd === "check-bundle") {
      const dir = opt("--bundle")!, st = splitSig(read(opt("--sig"))!).statement;
      const why = checkBundle(st, readFileSync(join(dir, "plugin", "release-keys.json"), "utf8"), JSON.parse(readFileSync(join(dir, "plugin", ".claude-plugin", "plugin.json"), "utf8")).version, read(opt("--keys")) ?? undefined);
      if (why) refuse(why);
    } else { console.error("usage: release.ts verify|check-bundle ..."); process.exit(2); }
  } catch (e) { refuse((e as Error).message); }
}
