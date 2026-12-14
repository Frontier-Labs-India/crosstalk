// Shared secret check (hub enforces, plugin pre-checks). Pure, no deps. Never returns the matched text.
const PATTERNS: [string, RegExp][] = [
  ["aws-access-key", /AKIA[0-9A-Z]{16}/],
  ["github-token", /gh[pousr]_[A-Za-z0-9]{36,}/],
  ["slack-token", /xox[baprs]-/],
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  // Not after a letter or digit ("task-<md5>", "risk-…") and with a digit inside (so "sk-learn" run into words is not a key).
  ["api-key", /(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{32,}/],
  // An optional closing quote lets JSON / YAML keys ("password": "…") match too. A value that is only a mask or a
  // placeholder (********, xxxxxxxx, <redacted>, ${VAR}, process.env.X) is not a secret.
  ["credential-assignment", /(password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*(?!["']?(?:[*x\u2022]+|<[A-Za-z _.-]*>|\$\{[^}]*\}|process\.env\.\w+)["']?(?:[\s,;)}\]]|$))\S{8,}/i],
  ["stripe-key", /\b[sr]k_live_[A-Za-z0-9]{16,}/],
  ["google-api-key", /AIza[0-9A-Za-z_-]{35}/],
  ["gitlab-token", /glpat-[A-Za-z0-9_-]{20,}/],
  ["npm-token", /npm_[A-Za-z0-9]{36}/],
  // An HTTP bearer credential: 8+ token characters with a digit (so prose like "Bearer authentication" stays quiet).
  ["bearer-token", /\bBearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{8,}/i],
  // 32+ hex digits assigned to a key word (key: <hex>, HMAC_KEY=<hex>). A bare hex run, or one merely near such a word
  // ("token refresh fix in <sha>"), is not flagged: git ids and digests are everywhere.
  ["hex-key", /(?:key|secret|token|signature|hmac)["']?\s*[:=]\s*["']?[0-9a-f]{32,}(?![0-9a-z])/i],
];
// Invisible characters, removed before matching and (hub approvals.ts flat/previewOf, plugin escape.ts) before display, so
// none can split a secret or hide text: format (Cf) and default-ignorable code points, variation selectors (incl. the
// supplement), tag characters, Hangul fillers, the combining grapheme joiner. One set for every copy. Combining marks (Mn)
// are not in it: they are real text in many scripts; the matching skeleton drops them instead.
// Global flag: use with .replace only (a .test() on it would be stateful).
export const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Variation_Selector}\u034f\u115f\u1160\u3164\uffa0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
// What patterns run on: compatibility forms folded (fullwidth, ligatures), combining marks and invisible characters
// dropped. A second pass runs on its printable-ASCII letters only (an emoji or other symbol between token characters).
// C0 controls except tab, DEL and C1 controls are dropped too, so none can sit inside a token.
const CONTROLS = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;
const skeleton = (l: string) => l.normalize("NFKD").replace(/\p{Mn}/gu, "").replace(INVISIBLE, "").replace(CONTROLS, "").normalize("NFKC");
// Joined form, for the pattern checks only: every non-ASCII character is folded (fullwidth to ASCII) or, if it folds to
// nothing printable (CJK, emoji, other-script letters), deleted, so a token with such a character inside comes back whole.
// Whitespace of any kind (tab, NBSP, U+3000, U+202F) becomes one ASCII space, so words never merge; controls are dropped.
const folds = new Map<string, string>(); // per code point; bounded by the distinct characters seen
const fold = (c: string) => {
  let f = folds.get(c);
  if (f === undefined) { f = /^\s+$/.test(c) || /^\s+$/.test(skeleton(c)) ? " " : skeleton(c).replace(/[^\x21-\x7e]/g, ""); if (folds.size < 65_536) folds.set(c, f); }
  return f;
};
const joined = (l: string) => [...l].map((c) => (c === "\t" ? " " : c <= "\x7f" ? c : fold(c))).join("").replace(/[^\x20-\x7e]/g, "");
// Spaced form, for the entropy check only: symbols and junk dropped; tabs, Unicode spaces and other-script letters or digits
// become one space, so they separate tokens instead of gluing fragments into something that looks random.
const asciiOnly = (l: string) => l.replace(/[^\x20-\x7e\t\p{Zs}\p{L}\p{N}]/gu, "").replace(/[^\x20-\x7e]+/g, " ");
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;

function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let h = 0;
  for (const k of n.values()) h -= (k / s.length) * Math.log2(k / s.length);
  return h;
}

// The kind of secret one line holds, or null (the PEM header is the caller's: it spans lines).
function lineSecret(raw: string, withEntropy = true): string | null {
  if (!raw) return null;
  // Printable ASCII and tabs (most lines): nothing to fold, strip or join.
  const PLAIN = /^[\x20-\x7e\t]*$/, plain = PLAIN.test(raw), sk = plain ? raw : skeleton(raw);
  // A skeleton that is already plain ASCII (accents, fullwidth, controls only) has nothing left to join or space out.
  const done = plain || PLAIN.test(sk);
  const forPatterns = done ? [sk] : [sk, joined(raw)], forEntropy = done ? [sk] : [sk, asciiOnly(sk)];
  for (const l of forPatterns) {
    if (PEM.test(l)) return "pem-private-key";
    for (const [kind, re] of PATTERNS) if (re.test(l)) return kind;
  }
  if (withEntropy) for (const l of forEntropy) for (const tok of l.match(/[A-Za-z0-9+/=_-]{40,}/g) ?? [])
    if (entropy(tok) >= 4.0) return "high-entropy-token";
  return null;
}

// withEntropy false: patterns only, for text joined from fragments (tags without separators), where ordinary words
// concatenated would look random.
export function findSecret(text: string, withEntropy = true): { line: number; kind: string } | null {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kind = lineSecret(lines[i], withEntropy);
    if (kind) return { line: i + 1, kind };
  }
  return null;
}

const PEM_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
/** Display-only redaction (the owner dashboard): invisible characters removed (INVISIBLE), then every line findSecret
 * would flag becomes "[redacted: <kind>]"; a PEM private key goes whole, BEGIN through END (to the end of the text if
 * unterminated), as one marker. */
export function redactSecrets(text: string): string {
  const out: string[] = [];
  let pem = false;
  for (const l of text.replace(INVISIBLE, "").split("\n")) {
    const sk = skeleton(l);
    if (pem) { if (PEM_END.test(sk)) pem = false; continue; }
    if (PEM.test(sk)) { out.push("[redacted: pem-private-key]"); pem = !PEM_END.test(sk.slice(sk.search(PEM) + 1)); continue; }
    const kind = lineSecret(l);
    out.push(kind ? `[redacted: ${kind}]` : l);
  }
  return out.join("\n");
}
