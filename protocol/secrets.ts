// Shared secret check (hub enforces, plugin pre-checks). Pure, no deps. Never returns the matched text.
const PATTERNS: [string, RegExp][] = [
  ["aws-access-key", /AKIA[0-9A-Z]{16}/],
  ["github-token", /gh[pousr]_[A-Za-z0-9]{36,}/],
  ["slack-token", /xox[baprs]-/],
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["api-key", /sk-[A-Za-z0-9]{32,}/],
  ["credential-assignment", /(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{8,}/i],
];
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;

function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let h = 0;
  for (const k of n.values()) h -= (k / s.length) * Math.log2(k / s.length);
  return h;
}

export function findSecret(text: string): { line: number; kind: string } | null {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (PEM.test(l)) return { line: i + 1, kind: "pem-private-key" };
    for (const [kind, re] of PATTERNS) if (re.test(l)) return { line: i + 1, kind };
    for (const tok of l.match(/[A-Za-z0-9+/=_-]{40,}/g) ?? [])
      if (entropy(tok) >= 4.0) return { line: i + 1, kind: "high-entropy-token" };
  }
  return null;
}
