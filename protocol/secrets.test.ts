import { expect, test } from "bun:test";
import { findSecret } from "./secrets";

// built by concatenation so this file never contains a scannable literal
const pos: Record<string, string> = {
  pem: "-----BEGIN " + "RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
  aws: "AKI" + "A" + "ABCDEFGHIJKLMNOP",
  github: "gh" + "p_" + "a".repeat(36),
  slack: "xox" + "b-123-abc",
  anthropic: "sk-" + "ant-" + "abcdefghij0123456789",
  openai: "sk-" + "A1b2C3d4".repeat(4),
  assign: "pass" + "word = hunter2hunter2",
  assignKey: "API_" + "KEY: abcdefgh12",
  entropy: "q8Zr3KpL0vXw9TnB5mYc7HdF2gJs6AeU1oIy4RtN",
};
for (const [k, v] of Object.entries(pos))
  test(`detects ${k}`, () => expect(findSecret(`ok\n${v}`)?.line).toBe(k === "pem" ? 2 : 2));

test("pem reports line of the header", () => expect(findSecret("a\nb\n" + pos.pem)).toEqual({ line: 3, kind: "pem-private-key" }));

test("negatives", () => {
  expect(findSecret("a94a8fe5ccb19ba61c4c0873d391e987982fbbd3")).toBeNull(); // git sha
  expect(findSecret("550e8400-e29b-41d4-a716-446655440000")).toBeNull(); // uuid
  expect(findSecret("pneumonoultramicroscopicsilicovolcanoconiosis")).toBeNull();
  expect(findSecret("token: short")).toBeNull();
  expect(findSecret("")).toBeNull();
});

test("detects secrets in any field", () => {
  const join = (title: string, body: string, tags: string[]) => [title, body, tags.join(" ")].join("\n");
  expect(findSecret(join(pos.aws, "b", []))?.line).toBe(1);
  expect(findSecret(join("t", "b", [pos.entropy]))?.line).toBe(3);
});

test("reports line number without echoing the secret", () => {
  const r = findSecret("x\n" + pos.github)!;
  expect(Object.keys(r).sort()).toEqual(["kind", "line"]);
  expect(JSON.stringify(r)).not.toContain("aaaa");
});

import { redactSecrets } from "./secrets";
test("redactSecrets: every pattern's line becomes [redacted: <kind>], other lines kept; no secret leaves", () => {
  for (const [k, v] of Object.entries(pos)) {
    if (k === "pem") continue;
    const out = redactSecrets(`before\nx ${v} y\nafter`);
    expect(out).toBe(`before\n[redacted: ${findSecret(v)!.kind}]\nafter`);
    expect(out).not.toContain(v);
  }
  expect(redactSecrets("plain\ntext")).toBe("plain\ntext");
  expect(redactSecrets("")).toBe("");
});

test("redactSecrets: a PEM block goes whole (BEGIN to END, short last line included); an unterminated one to the end", () => {
  const block = "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nshort+tail==\n-----END PRIVATE KEY-----";
  expect(redactSecrets(`a\n${block}\nb`)).toBe("a\n[redacted: pem-private-key]\nb");
  expect(redactSecrets(`a\n${block.split("\n").slice(0, 3).join("\n")}\nstill key?`)).toBe("a\n[redacted: pem-private-key]");
});

// Review M2/M3 (2026-12-14). Built by concatenation, as above.
const ZW = ["​", "⁠", "⁡", "⁢", "⁣", "⁤", "﻿", "­", "᠎", "͏", "؜", "‍", "‮", "⁦"];
test("invisible characters cannot split a secret: findSecret and redactSecrets match on the normalized line", () => {
  const key = "AKI" + "A" + "ABCDEFGHIJKLMNOP";
  for (const z of ZW) {
    const split = key.slice(0, 6) + z + key.slice(6);
    expect([z.codePointAt(0), findSecret(`ok\n${split}`)?.kind]).toEqual([z.codePointAt(0), "aws-access-key"]);
    expect(redactSecrets(`ok\nx ${split}\nend`)).toBe("ok\n[redacted: aws-access-key]\nend");
  }
  expect(redactSecrets("a⁠b﻿c")).toBe("abc"); // the display text is the normalized one
});

const more: Record<string, [string, string]> = {
  jsonPassword: ['{"pass' + 'word": "hunter2xyz"}', "credential-assignment"],
  jsonToken: ["'to" + "ken': 'abcdef123456'", "credential-assignment"],
  jsonSecret: ['"sec' + 'ret":"s3cr3tvalue"', "credential-assignment"],
  jsonApiKey: ['"api' + '_key" : "k-1234567890"', "credential-assignment"],
  bearer: ["Authorization: Bea" + "rer abc123de", "bearer-token"],
  bearerLong: ["curl -H 'Bea" + "rer eyJhbGciOi.J9x.y8Z'", "bearer-token"],
  hexKey: ["signing key: " + "0123456789abcdef".repeat(2), "hex-key"],
  hexKeyAssign: ["HMAC_" + "KEY=" + "a1b2c3d4e5f60718".repeat(4), "hex-key"],
  stripe: ["sk_" + "live_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "stripe-key"],
  google: ["AI" + "za" + "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "google-api-key"],
  gitlab: ["gl" + "pat-" + "a1B2c3D4e5F6g7H8i9J0", "gitlab-token"],
  npm: ["np" + "m_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8", "npm-token"],
};
for (const [k, [v, kind]] of Object.entries(more)) test(`detects ${k}`, () => {
  expect(findSecret(`x\n${v}`)).toEqual({ line: 2, kind });
  expect(redactSecrets(v)).toBe(`[redacted: ${kind}]`);
});

test("new patterns stay quiet on ordinary text", () => {
  for (const s of [
    "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3", // git sha alone
    "commit a94a8fe5ccb19ba61c4c0873d391e987982fbbd3 fixes the layout",
    "sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", // a digest, no key word near it
    "Bearer authentication is described in RFC 6750", "use a Bearer token here", "headers: { Authorization: `Bearer ${token}` }",
    '{"password": ""}', '"token": null', '"tokens": 12', '{"secret_name": "prod"}', "the api key is in the vault",
    "sk_test_ is the test prefix", "npm_config_cache", "AIza", "glpat-",
  ]) expect([s, findSecret(s)]).toEqual([s, null]);
});

// Review hook (2026-12-14, second pass): Unicode tricks between token characters. Matching runs on a skeleton
// (NFKD, combining marks and invisible characters removed, NFKC), then on its printable-ASCII-only form.
import { INVISIBLE } from "./secrets";
const AWS = "AKI" + "A" + "ABCDEFGHIJKLMNOP";
const spread = (s: string, sep: string) => [...s].join(sep);
const tricks: Record<string, string> = {
  vs16: spread(AWS, "️"), hangulFiller: spread(AWS, "ㅤ"), halfwidthFiller: spread(AWS, "ﾠ"), zwj: spread(AWS, "‍"),
  tagChars: spread(AWS, "\u{E0041}"), vsSupplement: spread(AWS, "\u{E0100}"), combining: spread(AWS, "́"), cgj: spread(AWS, "͏"),
  fullwidth: [...AWS].map((c) => String.fromCodePoint(c.codePointAt(0)! + 0xfee0)).join(""),
  emojiBetween: AWS.slice(0, 8) + "\u{1F600}" + AWS.slice(8),
  mixed: "ＡK‍I\u{E0020}A" + spread("ABCDEFGHIJKLMNOP", "̈"),
};
for (const [k, v] of Object.entries(tricks)) test(`a token spread with ${k} is still detected and redacted`, () => {
  expect(findSecret(`x\n${v} tail`)).toEqual({ line: 2, kind: "aws-access-key" });
  expect(redactSecrets(`x\nkey ${v}\ny`)).toBe("x\n[redacted: aws-access-key]\ny");
});

test("INVISIBLE is one Unicode-property set: format, default-ignorable, variation selectors, tags, Hangul fillers; never combining marks", () => {
  for (const c of ["­", "͏", "؜", "ᅟ", "ᅠ", "᠎", "​", "‍", "‮", "⁠", "⁦", "ㅤ", "️", "﻿", "ﾠ", "\u{E0001}", "\u{E0041}", "\u{E0100}", "\u{E01EF}"])
    expect([c.codePointAt(0), c.replace(INVISIBLE, "")]).toEqual([c.codePointAt(0), ""]);
  // Combining marks are real text in many scripts (Devanagari matras, Arabic vowels): kept for display, stripped only for matching.
  const hindi = "नमस्ते दुनिया";
  expect(hindi.replace(INVISIBLE, "")).toBe(hindi);
  expect(redactSecrets(`${hindi}\ncafé`)).toBe(`${hindi}\ncafé`);
  expect(findSecret(hindi)).toBeNull();
});

test("the skeleton passes add no false positives on ordinary multilingual text", () => {
  for (const s of ["नमस्ते world, the build passed in 12s", "résumé café naïve １２３",
    "你好世界 deploy done", "\u{1F600}\u{1F44D} ship it", "\u{1F468}‍\u{1F469}‍\u{1F467} family"])
    expect([s, findSecret(s)]).toEqual([s, null]);
});

test("findSecret(text, false) skips the entropy heuristic (for joined fragments)", () => {
  const ent = "q8Zr3KpL0vXw9TnB5mYc7HdF2gJs6AeU1oIy4RtN";
  expect(findSecret(ent)?.kind).toBe("high-entropy-token");
  expect(findSecret(ent, false)).toBeNull();
  expect(findSecret(AWS, false)?.kind).toBe("aws-access-key");
});

// Re-review (2026-12-14): false positives in the shared check refuse ordinary traffic on the live hub.
const SHA = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3", MD5 = "9e107d9d372bb6826bd81d3542a419d6";
const SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", HEX32 = "0123456789abcdef".repeat(2);
test("R-I1: hex near a key word is not a secret without a key/value separator", () => {
  for (const s of [`Fixed the token refresh bug in ${SHA}`, `KeyError in ${SHA}`, `keyboard layout fix ${MD5}`, `cache key: sha256 ${SHA256}`,
    `signature verified for ${SHA256}`, `tokenizer vocab file md5 ${MD5}`, `secret scanning: ignored ${SHA}`, `token fix landed: ${SHA}`])
    expect([s, findSecret(s)]).toEqual([s, null]);
  expect(findSecret("to" + `ken=${HEX32}`)?.kind).toMatch(/credential-assignment|hex-key/);
  expect(findSecret('"api' + `_key": "${HEX32}"`)?.kind).toMatch(/credential-assignment|hex-key/);
  expect(findSecret("signing " + `key: ${HEX32}`)?.kind).toBe("hex-key");
});

test("R-I2: tabs and non-Latin letters are separators in the second pass, not glue for the entropy check", () => {
  for (const s of [`100644 blob ${SHA}\tsrc/components/Button.tsx`, `${SHA}\t${SHA}\tREADME.md`, "a1b2c3\td4e5f6\tg7h8i9\tj0k1l2\tm3n4o5\tp6q7r8\ts9t0u1",
    "修复了getUserProfile和updateAccountSettings在Node20下的兼容问题X9",
    "исправленparseConfigFileиloadEnvironmentVarsвv2"])
    expect([s, findSecret(s)]).toEqual([s, null]);
});

test("R-M3: masked or placeholder values are not refused; real values still are", () => {
  for (const s of ['"pass' + 'word": "********"', '"pass' + 'word": "<redacted>"', '"api' + '_key": process.env.API_KEY', "to" + "ken: ${GITHUB_TOKEN}",
    "pass" + "word = xxxxxxxxxx", "sec" + "ret: '<your secret here>',", "api" + "_key=${API_KEY};"])
    expect([s, findSecret(s)]).toEqual([s, null]);
  for (const s of ['"pass' + 'word": "hunter2xyz"', '"pass' + 'word": "****ab12cd"', "to" + "ken: ${A}abcdefgh12345", "api" + "_key=sk_abcdefgh123"])
    expect([s, findSecret(s)?.kind]).toEqual([s, "credential-assignment"]);
});

// Hook (2026-12-14, third pass): control characters inside a token, and non-ASCII characters (incl. NBSP) inside a token.
test("a token with a control character inside (NUL, ESC, DEL, other C0/C1) is detected and redacted", () => {
  for (const c of ["\x00", "\x01", "\x08", "\x0b", "\x1b", "\x1f", "\x7f", "\x85", "\x9f"]) {
    const v = AWS.slice(0, 7) + c + AWS.slice(7);
    expect([c.charCodeAt(0), findSecret(`x\n${v}`)?.kind]).toEqual([c.charCodeAt(0), "aws-access-key"]);
    expect(redactSecrets(`ok\n${v}`)).toBe("ok\n[redacted: aws-access-key]");
  }
});

test("a token with a CJK or Cyrillic letter inside is joined back for the pattern checks; any whitespace (NBSP, U+3000, U+202F, tab) separates", () => {
  const sk = "sk-" + "A1b2C3d4".repeat(4);
  for (const c of ["\u4e2d", "\u0416", "\u{1F511}"]) {
    for (const v of [AWS.slice(0, 9) + c + AWS.slice(9), sk.slice(0, 12) + c + sk.slice(12)])
      expect([c.codePointAt(0), v.slice(0, 3), findSecret(`x ${v} y`)?.kind]).toEqual([c.codePointAt(0), v.slice(0, 3), v.startsWith("AKIA") ? "aws-access-key" : "api-key"]);
  }
  // Owner ruling (re-review 2, R2-M1): whitespace of any kind is a separator, like an ASCII space (spec D, accepted limit).
  for (const c of ["\u00a0", "\u3000", "\u202f", "\t", " "]) expect([c.codePointAt(0), findSecret(`x ${AWS.slice(0, 9)}${c}${AWS.slice(9)} \u00e9`)]).toEqual([c.codePointAt(0), null]);
  expect(findSecret("the api key: see the vault docs")).toBeNull();
});

test("R2-M1: no word merging: sk-learn in Chinese text, NBSP-spaced prose with 'token :', a TSV row with one accented cell", () => {
  for (const s of ["sk-learn\u662fPython\u7684\u673a\u5668\u5b66\u4e60\u5e93\u652f\u6301classification\u548cregression\u548cclustering",
    "\u4f7f\u7528sk-learn\u3000\u8bad\u7ec3\u3000classification\u3000regression\u3000clustering\u3000models",
    "sk-learn\u00a0is\u00a0a\u00a0library\u00a0for\u00a0classification\u00a0regression\u00a0clustering",
    "Le\u00a0token\u00a0:\u00a0voir\u00a0la\u00a0documentation\u00a0interne",
    "risk-\tAssessmentFrameworkForCompliance\tDocumentation\t\u00e9t\u00e9", "task-9e107d9d372bb6826bd81d3542a419d6 done"])
    expect([s, findSecret(s)]).toEqual([s, null]);
});

test("R2-M3: only a word-like placeholder is exempt; a value in angle brackets is still a secret", () => {
  for (const s of ["api" + "_key: <redacted>", "sec" + "ret: <your secret here>", "to" + "ken=<API_KEY>"]) expect([s, findSecret(s)]).toEqual([s, null]);
  expect(findSecret("api" + "_key: <Zq8r3KpL0vXw9TnB>")?.kind).toBe("credential-assignment");
});
