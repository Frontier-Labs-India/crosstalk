const INVIS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

// R17: peer text must not be able to open or close any tag in Claude's context.
export const escapeBody = (s: string): string => s.replace(INVIS, "").replace(/&/g, "&amp;").replace(/</g, "&lt;");

// Meta values become tag attributes: keep a safe charset only.
export const safeMeta = (s: string): string => s.replace(/[^A-Za-z0-9_.@:-]/g, "_").slice(0, 64);

// Note titles are shown on one line: line breaks and tabs become one space, then control, bidi and zero-width
// characters are removed and repeated spaces collapsed, so a title can never start a fake line.
export const flatTitle = (s: string): string =>
  escapeBody(s.replace(/[\t\n\r\u2028\u2029]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").replace(/ {2,}/g, " "));
