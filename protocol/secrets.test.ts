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
