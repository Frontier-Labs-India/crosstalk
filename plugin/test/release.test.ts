import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkBundle, mode, parseKeys, parseStatement, SKEW_MS, statementText, verifyRelease } from "../src/release";
import { keysFile, sigFile, sshsig, statement, testKey } from "./release-helpers";

const K1 = testKey(1), K2 = testKey(2), K3 = testKey(3);
const NOW = Date.parse("2026-12-13T00:00:00Z");
const pinned = keysFile([K1.entry()]);
// a verify call as install.sh makes it
const v = (sig: string | null, o: Partial<Parameters<typeof verifyRelease>[0]> = {}) =>
  verifyRelease({ keys: pinned, sig, tarballSha: "a".repeat(64), now: NOW, ...o });
const reason = (r: ReturnType<typeof verifyRelease>) => (r.ok ? "ok" : r.reason);

test("golden vectors: key id, canonical statement and signature bytes are fixed", () => {
  expect(K1.id).toBe("SHA256:fe85JkIjo8VPe+XqXJGH5Mau1EMFdK1OdKvJUFicyA8");
  const st = statement({ keyId: K1.id });
  expect(statementText(st)).toBe(
    "crosstalk-release-v1\nversion=0.4.4\ntarball-sha256=" + "a".repeat(64) + "\ninstaller-sha256=" + "b".repeat(64) +
    "\nsigned-at=2026-12-12T12:00:00Z\nkey-id=" + K1.id + "\nrevoked=\npromote=\n");
  expect(createHash("sha256").update(sigFile(st, K1)).digest("hex")).toBe("c28757f865376e8d4eabfad63a2f748255acd062dc667044e89a119ccd495def");
  expect(parseStatement(statementText(st))).toEqual(st);
});

test("the canonical statement is strict: any other spelling is malformed", () => {
  const t = statementText(statement({ keyId: K1.id, revoked: [K2.id] }));
  expect(parseStatement(t).revoked).toEqual([K2.id]);
  for (const bad of [t.replace(/\n$/, ""), t.replace("version=", "version = "), t + "extra=1\n", t.replace("\n", "\r\n"), t.replace("0.4.4", "v0.4.4"), t.replace("0.4.4", "0.04.4"), t.replace("0.4.4", "00.4.4"),
    t.replace("2026-12-12T12:00:00Z", "2026-12-12 12:00:00"), t.replace("revoked=", "revoked=,"), "crosstalk-release-v2" + t.slice(20)])
    expect(() => parseStatement(bad)).toThrow();
});

test("a good signature by a pinned key verifies; the result carries the statement", () => {
  const r = v(sigFile(statement({ keyId: K1.id }), K1));
  expect(r).toEqual({ ok: true, statement: statement({ keyId: K1.id }) });
});

test("tampering is refused: tarball, statement, wrong key, unknown key, truncated or garbled signature, other namespace", () => {
  const st = statement({ keyId: K1.id });
  const good = sigFile(st, K1);
  expect(reason(v(good, { tarballSha: "c".repeat(64) }))).toContain("tarball does not match");
  expect(reason(v(good.replace("version=0.4.4", "version=0.4.9")))).toContain("bad signature");
  expect(reason(v(statementText(st) + sshsig(statementText(st), K2)))).toContain("bad signature"); // signed by K2, claims K1
  expect(reason(v(sigFile(statement({ keyId: K2.id }), K2)))).toContain(`unknown key ${K2.id}`);
  const lines = good.split("\n");
  expect(reason(v(lines.slice(0, -3).join("\n") + "\n"))).toContain("malformed"); // END line gone
  expect(reason(v(good.replace(/\n[^\n]+\n-----END/, "\n-----END")))).toMatch(/malformed|bad signature/); // body truncated
  expect(reason(v(good.slice(0, good.length / 2)))).toMatch(/malformed/);
  expect(reason(v(statementText(st)))).toContain("malformed"); // statement without signature
  expect(reason(v(statementText(st) + sshsig(statementText(st), K1, "file")))).toContain("bad signature");
  expect(reason(v(good, { version: "0.4.5" }))).toContain("version.json does not match");
  expect(reason(v(good, { sha256: "d".repeat(64) }))).toContain("version.json does not match");
});

test("missing signature: refused by any build that pins a key (no warn window); a build pinning no key checks the sha256 alone; CROSS_RELEASE_KEY_FPR always requires one", () => {
  expect(mode(pinned)).toBe("enforce");
  expect(mode(keysFile([], K2.entry()))).toBe("enforce");
  expect(mode(keysFile([]))).toBe("unpinned");
  expect(reason(v(null))).toContain("not signed");
  expect(reason(v(null, { keys: keysFile([], K2.entry()) }))).toContain("not signed");
  expect(v(null, { keys: keysFile([]) })).toEqual({ ok: true });
  expect(v(sigFile(statement({ keyId: K1.id }), K1), { keys: keysFile([]) })).toEqual({ ok: true }); // nothing to check it with
  expect(reason(v(null, { fpr: K1.id }))).toContain("CROSS_RELEASE_KEY_FPR");
  expect(reason(v(null, { keys: keysFile([]), fpr: K1.id }))).toContain("CROSS_RELEASE_KEY_FPR");
});

test("CROSS_RELEASE_KEY_FPR pins the signing key", () => {
  const good = sigFile(statement({ keyId: K1.id }), K1);
  expect(v(good, { fpr: K1.id }).ok).toBe(true);
  expect(reason(v(good, { fpr: K2.id }))).toContain("CROSS_RELEASE_KEY_FPR");
});

test("rollback: an older signed release is refused unless the downgrade is explicit; the same version is a refresh", () => {
  const old = sigFile(statement({ keyId: K1.id, version: "0.4.4" }), K1);
  expect(reason(v(old, { installed: "0.5.0" }))).toContain("downgrade");
  expect(v(old, { installed: "0.5.0", allowDowngrade: true }).ok).toBe(true);
  expect(v(old, { installed: "0.4.4" }).ok).toBe(true);
  expect(v(old, { installed: "0.4.3" }).ok).toBe(true);
});

test("signed-at: tolerated up to SKEW_MS in the future, refused beyond it or before its key's valid-from", () => {
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  expect(v(sigFile(statement({ keyId: K1.id, signedAt: at(NOW + SKEW_MS - 60_000) }), K1)).ok).toBe(true);
  expect(reason(v(sigFile(statement({ keyId: K1.id, signedAt: at(NOW + SKEW_MS + 60_000) }), K1)))).toContain("clock");
  const later = keysFile([K1.entry("2026-06-01T00:00:00Z")]);
  expect(reason(v(sigFile(statement({ keyId: K1.id, signedAt: "2026-03-01T00:00:00Z" }), K1), { keys: later }))).toContain("valid-from");
  expect(v(sigFile(statement({ keyId: K1.id, signedAt: "2026-10-01T00:00:00Z" }), K1), { keys: later }).ok).toBe(true);
});

test("a retired key (maxVersion) cannot sign above its limit, whatever signed-at it writes: backdating does not help", () => {
  const retired = keysFile([K1.entry("2026-01-01T00:00:00Z", "0.5.0"), K2.entry()]);
  expect(v(sigFile(statement({ keyId: K1.id, version: "0.5.0" }), K1), { keys: retired }).ok).toBe(true);
  expect(v(sigFile(statement({ keyId: K1.id, version: "0.4.9" }), K1), { keys: retired }).ok).toBe(true);
  for (const signedAt of ["2026-01-02T00:00:00Z", "2026-12-12T12:00:00Z"]) // backdated to its heyday, or current
    expect(reason(v(sigFile(statement({ keyId: K1.id, version: "0.5.1", signedAt }), K1), { keys: retired, now: Date.parse("2030-01-01T00:00:00Z") }))).toContain("maxVersion 0.5.0");
  expect(reason(v(sigFile(statement({ keyId: K1.id, version: "1.0.0" }), K1), { keys: retired }))).toContain("retired");
  expect(v(sigFile(statement({ keyId: K2.id, version: "1.0.0" }), K2), { keys: retired }).ok).toBe(true);
});

test("rotation: the next key signs only with an explicit promotion; a promotion by the current key moves trust to the new key", () => {
  const withNext = keysFile([K1.entry()], K2.entry());
  expect(reason(v(sigFile(statement({ keyId: K2.id }), K2), { keys: withNext }))).toContain("without promoting");
  const emergency = statement({ keyId: K2.id, promote: K2.id, revoked: [K1.id] });
  expect(v(sigFile(emergency, K2), { keys: withNext }).ok).toBe(true);
  // its bundle must make K2 the active key and carry K1's revocation
  expect(checkBundle(emergency, keysFile([K2.entry()], K3.entry(), [K1.id]), "0.4.4")).toBeNull();
  expect(checkBundle(emergency, keysFile([K1.entry()], K2.entry()), "0.4.4")).toContain(K2.id);
  expect(checkBundle(emergency, keysFile([K2.entry()]), "0.4.4")).toContain("revocation");
  expect(checkBundle(emergency, keysFile([K1.entry(), K2.entry()], null, [K1.id]), "0.4.4")).toContain("revocation");
  // planned: K1 signs a release that promotes K2; clients on that release then accept K2 only
  const planned = statement({ keyId: K1.id, promote: K2.id });
  expect(v(sigFile(planned, K1)).ok).toBe(true);
  expect(checkBundle(planned, keysFile([K1.entry()]), "0.4.4")).toContain(K2.id);
  const after = keysFile([K2.entry()]);
  expect(checkBundle(planned, after, "0.4.4")).toBeNull();
  expect(v(sigFile(statement({ keyId: K2.id }), K2), { keys: after }).ok).toBe(true);
  expect(reason(v(sigFile(statement({ keyId: K1.id }), K1), { keys: after }))).toContain("unknown key");
  // without a promotion the bundle must keep pinning its signer, and its version must be the signed one
  expect(checkBundle(statement({ keyId: K1.id }), keysFile([K3.entry()]), "0.4.4")).toContain(K1.id);
  expect(checkBundle(statement({ keyId: K1.id }), pinned, "0.4.5")).toContain("0.4.5");
});

test("revocation: a revoked key is refused whether the pin or the manifest revokes it", () => {
  expect(reason(v(sigFile(statement({ keyId: K1.id }), K1), { keys: keysFile([K1.entry()], null, [K1.id]) }))).toContain("revoked");
  expect(reason(v(sigFile(statement({ keyId: K1.id, revoked: [K1.id] }), K1)))).toContain("revoked");
  // the manifest revoking another key is fine, and that key is refused once its bundle is installed
  const st = statement({ keyId: K1.id, revoked: [K2.id] });
  expect(v(sigFile(st, K1), { keys: keysFile([K1.entry(), K2.entry()]) }).ok).toBe(true);
  expect(checkBundle(st, keysFile([K1.entry()], null, [K2.id]), "0.4.4")).toBeNull();
  // revocations pinned earlier are carried too: a signed bundle cannot quietly re-list a revoked key
  const was = keysFile([K1.entry()], K3.entry(), [K2.id]);
  expect(checkBundle(statement({ keyId: K1.id }), keysFile([K1.entry()], K3.entry(), [K2.id]), "0.4.4", was)).toBeNull();
  expect(checkBundle(statement({ keyId: K1.id }), keysFile([K1.entry()], K3.entry()), "0.4.4", was)).toContain(`revocation of ${K2.id}`);
  expect(checkBundle(statement({ keyId: K1.id }), keysFile([K1.entry()], K2.entry(), [K2.id]), "0.4.4", was)).toContain(`revocation of ${K2.id}`);
});

test("release-keys.json is validated: id must be the key's fingerprint, ed25519 only, dates well-formed", () => {
  const ok = { keys: [K1.entry()], next: null, revoked: [] };
  expect(parseKeys(JSON.stringify(ok))).toEqual(ok);
  for (const bad of [
    { ...ok, keys: [{ ...K1.entry(), id: K2.id }] },
    { ...ok, keys: [{ ...K1.entry(), publicKey: "ssh-rsa AAAAB3NzaC1yc2E= x" }] },
    { ...ok, keys: [{ ...K1.entry(), validFrom: "yesterday" }] },
    { ...ok, keys: [{ ...K1.entry(), maxVersion: "0.5" }] },
    { ...ok, keys: [{ ...K1.entry(), notAfter: "2027-01-01T00:00:00Z" }] }, // replaced by maxVersion: refused, not ignored
    { ...ok, revoked: ["nope"] },
    { keys: [K1.entry()] },
  ]) expect(() => parseKeys(JSON.stringify(bad))).toThrow();
  expect(reason(v(sigFile(statement({ keyId: K1.id }), K1), { keys: "not json" as never }))).toContain("release-keys.json");
});

test("the shipped release-keys.json parses, and every pinned fingerprint is printed in the README", () => {
  const root = join(import.meta.dir, "..", "..");
  const keys = parseKeys(readFileSync(join(root, "plugin", "release-keys.json"), "utf8"));
  const readme = readFileSync(join(root, "README.md"), "utf8");
  for (const k of [...keys.keys, ...(keys.next ? [keys.next] : [])]) expect(readme).toContain(k.id);
});
