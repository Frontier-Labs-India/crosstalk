import { INVISIBLE } from "./protocol/secrets";

const INVIS = INVISIBLE; // the shared invisible-character set (protocol/secrets.ts)

// R17: peer text must not be able to open or close any tag in Claude's context.
export const escapeBody = (s: string): string => s.replace(INVIS, "").replace(/&/g, "&amp;").replace(/</g, "&lt;");

// Meta values become tag attributes: keep a safe charset only.
export const safeMeta = (s: string): string => s.replace(/[^A-Za-z0-9_.@:-]/g, "_").slice(0, 64);

// Note titles are shown on one line: line breaks and tabs become one space, then control, bidi and zero-width
// characters are removed and repeated spaces collapsed, so a title can never start a fake line.
export const flatTitle = (s: string): string =>
  escapeBody(s.replace(/[\t\n\r\u2028\u2029]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(INVIS, "").replace(/ {2,}/g, " "));

/** Every string and every object key through escapeBody, at any depth (structured records from other projects). */
export const escapeDeep = (x: unknown): unknown => {
  if (typeof x === "string") return escapeBody(x);
  if (Array.isArray(x)) return x.map(escapeDeep);
  if (typeof x === "object" && x !== null) return Object.fromEntries(Object.entries(x).map(([k, v]) => [escapeBody(k), escapeDeep(v)]));
  return x;
};

// A pushed channel message is also shown to the user as is, so entities would show raw (&lt;). Instead "<" becomes
// "‹" (U+2039): it still cannot open or close a tag (R17), and nothing needs decoding, so "&" stays as typed.
export const channelText = (s: string): string => s.replace(INVIS, "").replace(/</g, "\u2039");
