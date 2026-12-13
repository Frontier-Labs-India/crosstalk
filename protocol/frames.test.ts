import { expect, test } from "bun:test";
import { parseClientFrame, PEER_NAME, NOTE_TAG, MAX_NOTE_BYTES, MAX_TITLE, MAX_TAGS } from "./frames";

const bad = (raw: string) => expect((parseClientFrame(raw) as any).error).toBe("bad_frame");

test("parses a valid send frame", () => {
  const f = parseClientFrame(JSON.stringify({ v: 1, t: "send", ref: "r1", to: "bob", body: "hi" }));
  expect(f).toEqual({ v: 1, t: "send", ref: "r1", to: "bob", body: "hi" });
});
test("rejects v != 1", () => bad(JSON.stringify({ v: 2, t: "ack", id: "x" })));
test("rejects unknown t", () => bad(JSON.stringify({ v: 1, t: "nope" })));
test("rejects non-string body", () =>
  bad(JSON.stringify({ v: 1, t: "send", ref: "r", to: "bob", body: 5 })));
test("rejects invalid JSON", () => bad("{not json"));
test("PEER_NAME accepts authcha-api@vm2, rejects Bad Name and 64-char name", () => {
  expect(PEER_NAME.test("authcha-api@vm2")).toBe(true);
  expect(PEER_NAME.test("Bad Name")).toBe(false);
  expect(PEER_NAME.test("a".repeat(64))).toBe(false);
  expect(PEER_NAME.test("a".repeat(63))).toBe(true);
});
test("parses inbox, peers, perm_req, perm_verdict", () => {
  expect((parseClientFrame('{"v":1,"t":"inbox","ref":"r","limit":5}') as any).t).toBe("inbox");
  bad('{"v":1,"t":"inbox","ref":"r","limit":"5"}');
  expect((parseClientFrame('{"v":1,"t":"peers","ref":"r"}') as any).t).toBe("peers");
  expect((parseClientFrame('{"v":1,"t":"perm_req","request_id":"a","tool_name":"b","description":"c","input_preview":"d"}') as any).t).toBe("perm_req");
  expect((parseClientFrame('{"v":1,"t":"perm_verdict","request_id":"a","behavior":"allow"}') as any).t).toBe("perm_verdict");
});

test("parses each note frame", () => {
  const base = { v: 1, ref: "r", title: "t", body: "b", tags: ["a-1"] };
  for (const f of [
    { ...base, t: "note_publish", kind: "learning", visibility: "all" },
    { ...base, t: "note_publish", kind: "snippet" },
    { v: 1, t: "note_search", ref: "r", query: "q", kind: "finding", tags: ["x"], limit: 5 },
    { v: 1, t: "note_search", ref: "r", query: "q" },
    { v: 1, t: "note_get", ref: "r", id: "n1" },
    { ...base, t: "note_supersede", id: "n1", kind: "practice", visibility: "private" },
  ]) expect(parseClientFrame(JSON.stringify(f))).toEqual(f as any);
});
test("rejects bad kind/visibility/tags type", () => {
  const base = { v: 1, t: "note_publish", ref: "r", kind: "learning", title: "t", body: "b", tags: [] };
  bad(JSON.stringify({ ...base, kind: "rant" }));
  bad(JSON.stringify({ ...base, visibility: "public" }));
  bad(JSON.stringify({ ...base, tags: "a" }));
  bad(JSON.stringify({ ...base, tags: [1] }));
  bad(JSON.stringify({ ...base, title: 5 }));
  bad(JSON.stringify({ v: 1, t: "note_search", ref: "r", query: "q", kind: "x" }));
  bad(JSON.stringify({ v: 1, t: "note_search", ref: "r", query: "q", tags: "x" }));
  bad(JSON.stringify({ v: 1, t: "note_search", ref: "r", query: "q", limit: "5" }));
  bad(JSON.stringify({ v: 1, t: "note_get", ref: "r" }));
  bad(JSON.stringify({ ...base, t: "note_supersede" }));
});
test("note constants", () => {
  expect(NOTE_TAG.test("a")).toBe(true);
  expect(NOTE_TAG.test("-a")).toBe(false);
  expect(NOTE_TAG.test("A")).toBe(false);
  expect(NOTE_TAG.test("a".repeat(33))).toBe(false);
  expect([MAX_NOTE_BYTES, MAX_TITLE, MAX_TAGS]).toEqual([32768, 200, 10]);
});

// ---- playbook records (Task 1) ----
import {
  parseHubFrame, checkShape, scanRecord, checkRecord, type NoteFields,
  MAX_FILES_BYTES, MAX_FILES, MAX_PREVIEW_BYTES, MAX_META_BYTES, MAX_RECORD_BYTES, MAX_SLOT, MAX_WHY,
} from "./frames";

const enc = (s: string) => new TextEncoder().encode(s).length;
const pb = { v: 1, t: "note_publish", ref: "r", title: "t", body: "b", tags: [] };
const decision = (o: Partial<NoteFields> = {}): NoteFields => ({
  kind: "decision", title: "session handling", body: "why we chose server sessions", tags: ["auth"], domain: "backend",
  slot: "backend/auth/session-handling",
  meta: { context: "login", choice: "server sessions", consequences: "sticky store", revisit_if: "we go stateless",
    alternatives: [{ option: "jwt", why: "revocation is hard" }], status: "accepted" },
  ...o,
});
const component = (meta: Record<string, unknown> = {}, o: Partial<NoteFields> = {}): NoteFields => ({
  kind: "component", title: "button", body: "a button", tags: [],
  meta: { stack: ["react"], files: [{ path: "Button.tsx", content: "export const B = 1;" }], usage: "<B/>", accessibility: "focus ring", ...meta },
  ...o,
});
const FIXTURES: NoteFields[] = [
  decision(),
  component(),
  { kind: "design-tokens", title: "palette", body: "primary palette", tags: [], domain: "frontend", slot: "frontend/design-tokens/primary",
    meta: { tokens: { colours: [{ name: "brand", value: "#0a5", role: "primary", contrast: 4.6 }], motion: { reduced_motion: "no motion", durations: { fast: "120ms" } }, spacing: [4, 8] } } },
  { kind: "pattern", title: "outbox", body: "transactional outbox", tags: [], domain: "backend",
    meta: { problem: "dual write", solution: "outbox table", code: "INSERT ...", when_not: "single store" } },
  { kind: "tool-choice", title: "bun", body: "runtime", tags: [], domain: "tooling",
    meta: { need: "runtime", choice: "bun", versions: "1.3", gotchas: "none yet", alternatives: ["node"], last_verified: "2026-12-01" } },
];
const err = (r: { error: string; detail: string } | null) => r && `${r.error}: ${r.detail}`;

test("parses note_publish with playbook fields", () => {
  const f = { ...pb, kind: "decision", domain: "backend", slot: "backend/a", meta: { choice: "x" }, parent: "4", why_better: "faster", evidence: "bench" };
  expect(parseClientFrame(JSON.stringify(f))).toEqual(f as any);
  for (const extra of [{ meta: [] }, { domain: "web" }, { slot: 5 }, { parent: 1 }, { why_better: 1 }, { meta: null }])
    bad(JSON.stringify({ ...f, ...extra }));
  expect((parseClientFrame(JSON.stringify({ ...pb, kind: "tool-choice" })) as any).kind).toBe("tool-choice");
});

test("parses new frames", () => {
  for (const f of [
    { v: 1, t: "note_stage", ref: "r", records: [{ kind: "learning", title: "t", body: "b", tags: [] }, { kind: "pattern", title: "t", body: "b", tags: [], domain: "backend" }] },
    { v: 1, t: "note_commit", ref: "r", batch: "x", summary: "s" },
    { v: 1, t: "note_outcome", ref: "r", id: "3", outcome: "adopted" },
    { v: 1, t: "note_outcome", ref: "r", id: "3", outcome: "rejected", detail: "too slow" },
    { v: 1, t: "note_standards", ref: "r" },
    { v: 1, t: "note_standards", ref: "r", domain: "frontend", tags: ["react"], include_recommended: true },
    { v: 1, t: "note_slots", ref: "r" },
    { v: 1, t: "note_slots", ref: "r", domain: "data" },
    { v: 1, t: "note_get", ref: "r", id: "1", structured: true },
    { v: 1, t: "note_get", ref: "r", id: "1", file: 0 },
  ]) expect(parseClientFrame(JSON.stringify(f))).toEqual(f as any);
  bad(JSON.stringify({ v: 1, t: "note_commit", ref: "r", batch: "x" }));
  bad(JSON.stringify({ v: 1, t: "note_outcome", ref: "r", id: "3", outcome: "liked" }));
  bad(JSON.stringify({ v: 1, t: "note_get", ref: "r", id: "1", structured: "yes" }));
  bad(JSON.stringify({ v: 1, t: "note_get", ref: "r", id: "1", file: -1 }));
  bad(JSON.stringify({ v: 1, t: "note_get", ref: "r", id: "1", file: 1.5 }));
  bad(JSON.stringify({ v: 1, t: "note_stage", ref: "r", records: [{ kind: "learning", title: 1, body: "b", tags: [] }] }));
  bad(JSON.stringify({ v: 1, t: "note_stage", ref: "r", records: "x" }));
  bad(JSON.stringify({ v: 1, t: "note_standards", ref: "r", domain: "web" }));
  bad(JSON.stringify({ v: 1, t: "note_standards", ref: "r", include_recommended: "yes" }));
});

test("parseHubFrame accepts hello", () => {
  expect(parseHubFrame('{"v":1,"t":"hello","caps":["playbook"]}')).toEqual({ v: 1, t: "hello", caps: ["playbook"] });
  expect(parseHubFrame('{"v":1,"t":"hello","caps":"playbook"}')).toBeNull();
  expect(parseHubFrame('{"v":1,"t":"hello"}')).toBeNull();
});

test("checkRecord accepts one valid record per playbook kind", () => {
  for (const r of FIXTURES) expect(err(checkRecord(r, { versioned: false }))).toBeNull();
  expect(checkRecord({ kind: "learning", title: "t", body: "b", tags: [] }, { versioned: false })).toBeNull();
});

test("checkShape slot rules", () => {
  expect(checkShape(decision({ slot: "Frontend/x", domain: "frontend" }), { versioned: false })).toEqual({ error: "bad_frame", detail: "slot must be lowercase a-z0-9- segments joined by / (e.g. frontend/design-tokens/primary)" });
  expect(checkShape(decision({ slot: "backend/" + "a".repeat(MAX_SLOT - 7) }), { versioned: false })).toEqual({ error: "too_large", detail: "slot exceeds 64 characters" });
  expect(checkShape(decision({ slot: "backend/" + "a".repeat(MAX_SLOT - 8) }), { versioned: false })).toBeNull();
  expect(checkShape(decision({ slot: "backend" }), { versioned: false })?.error).toBe("bad_frame");
  expect(checkShape(decision({ domain: "frontend", slot: "backend/auth" }), { versioned: false })).toEqual({ error: "bad_frame", detail: "slot must start with its domain (frontend/)" });
  expect(checkShape(component({}, { slot: "frontend/buttons" }), { versioned: false })).toBeNull(); // component's domain defaults to frontend
  expect(checkShape(decision({ domain: undefined }), { versioned: false })?.detail).toBe("domain is required for decision");
});

test("checkShape caps", () => {
  const files = (total: number) => [{ path: "a", content: "x".repeat(total - 1) }, { path: "b", content: "é".slice(0, 0) + "y" }];
  expect(checkShape(component({ files: files(MAX_FILES_BYTES) }), { versioned: false })).toBeNull();
  expect(checkShape(component({ files: files(MAX_FILES_BYTES + 1) }), { versioned: false })).toEqual({ error: "too_large", detail: `files exceed ${MAX_FILES_BYTES} bytes` });
  expect(checkShape(component({ files: Array.from({ length: MAX_FILES + 1 }, (_, i) => ({ path: `f${i}`, content: "" })) }), { versioned: false })).toEqual({ error: "too_large", detail: `more than ${MAX_FILES} files` });
  expect(checkShape(component({ files: [{ path: "p".repeat(201), content: "" }] }), { versioned: false })?.detail).toBe("meta.files[0].path exceeds 200 characters");
  expect(checkShape(component({ preview: "<b>" + "x".repeat(MAX_PREVIEW_BYTES - 3) }), { versioned: false })).toBeNull();
  expect(checkShape(component({ preview: "x".repeat(MAX_PREVIEW_BYTES + 1) }), { versioned: false })).toEqual({ error: "too_large", detail: `preview exceeds ${MAX_PREVIEW_BYTES} bytes` });
  expect(checkShape(component({ preview: "http://x.test/a.png" }), { versioned: false })).toEqual({ error: "bad_frame", detail: "preview URL must be https" });
  expect(checkShape(component({ preview: "javascript:alert(1)" }), { versioned: false })?.detail).toBe("preview URL must be https");
  expect(checkShape(component({ preview: "https://x.test/a.png" }), { versioned: false })).toBeNull();
  // meta over its cap: a decision whose context alone is big (files have their own, smaller cap)
  const base = decision();
  const metaLen = (ctx: string) => enc(JSON.stringify({ ...base.meta, context: ctx }));
  const fill = "x".repeat(MAX_META_BYTES + 1 - metaLen(""));
  expect(metaLen(fill)).toBe(MAX_META_BYTES + 1);
  expect(checkShape(decision({ meta: { ...base.meta, context: fill } }), { versioned: false })).toEqual({ error: "too_large", detail: `meta exceeds ${MAX_META_BYTES} bytes` });
  expect(checkShape(decision({ meta: { ...base.meta, context: fill.slice(1) } }), { versioned: false })).toBeNull();
});

test("checkShape: whole record serialized size, with quotes and newlines expanding", () => {
  // body and meta within their own caps, but escaping pushes the serialized record over MAX_RECORD_BYTES
  const recordLen = (r: NoteFields) => enc(JSON.stringify(r));
  const body = '"\n'.repeat(8000); // 16000 bytes raw, 32000 serialized
  const at = (n: number) => {
    const r = decision({ body });
    const pad = n - recordLen({ ...r, meta: { ...r.meta, context: "" } });
    return decision({ body, meta: { ...decision().meta, context: "y".repeat(pad) } });
  };
  expect(recordLen(at(MAX_RECORD_BYTES))).toBe(MAX_RECORD_BYTES);
  expect(checkShape(at(MAX_RECORD_BYTES), { versioned: false })).toBeNull();
  expect(checkShape(at(MAX_RECORD_BYTES + 1), { versioned: false })).toEqual({ error: "too_large", detail: `record serializes to ${MAX_RECORD_BYTES + 1} bytes; the limit is ${MAX_RECORD_BYTES}` });
  // extra keys a peer adds (tier, lineage, ...) do not count and are not part of the record
  expect(checkShape({ ...at(MAX_RECORD_BYTES), tier: "standard", lineage: 1 } as any, { versioned: false })).toBeNull();
  // legacy kinds keep 0.4 behaviour: a full body of quotes is fine
  expect(checkShape({ kind: "learning", title: "t", body: '"'.repeat(32768), tags: [] }, { versioned: false })).toBeNull();
});

test("checkShape field rules", () => {
  expect(checkShape({ kind: "learning", title: "t", body: "b", tags: [], meta: {} }, { versioned: false })).toEqual({ error: "bad_frame", detail: "domain, slot, meta, parent, why_better and evidence are only for decision, component, design-tokens, pattern and tool-choice" });
  expect(checkShape({ kind: "finding", title: "t", body: "b", tags: [], parent: "1" }, { versioned: false })?.error).toBe("bad_frame");
  expect(checkShape(decision({ meta: { ...decision().meta, foo: 1 } }), { versioned: false })).toEqual({ error: "bad_frame", detail: "unknown meta field: foo" });
  expect(checkShape(decision({ meta: undefined }), { versioned: false })?.detail).toBe("meta is required for decision");
  expect(checkShape(decision({ meta: { ...decision().meta, status: "maybe" } }), { versioned: false })?.detail).toBe("meta.status must be one of proposed, accepted, superseded, deprecated");
  expect(checkShape(decision({ meta: { ...decision().meta, alternatives: [{ option: "a" }] } }), { versioned: false })?.detail).toBe("meta.alternatives[0].why is required");
  const { choice: _c, ...noChoice } = decision().meta as any;
  expect(checkShape(decision({ meta: noChoice }), { versioned: false })?.detail).toBe("meta.choice is required");
  const tc = FIXTURES[4]!;
  expect(checkShape({ ...tc, meta: { ...tc.meta, last_verified: "2026-13-01" } }, { versioned: false })).toEqual({ error: "bad_frame", detail: "meta.last_verified must be a date YYYY-MM-DD" });
  expect(checkShape({ ...tc, meta: { ...tc.meta, last_verified: "2026-02-30" } }, { versioned: false })?.detail).toBe("meta.last_verified must be a date YYYY-MM-DD");
  expect(checkShape(component({ stack: ["React"] }), { versioned: false })?.error).toBe("bad_frame");
  const dt = FIXTURES[2]!;
  expect(checkShape({ ...dt, meta: { tokens: { colours: [], motion: {} } } }, { versioned: false })?.detail).toBe("meta.tokens.motion.reduced_motion is required");
  expect(checkShape({ ...dt, meta: { tokens: { colours: [], motion: { reduced_motion: "x" }, fonts: {} } } }, { versioned: false })?.detail).toBe("unknown meta field: tokens.fonts");
  expect(checkShape(decision(), { versioned: true })).toEqual({ error: "bad_frame", detail: "why_better is required for a new version" });
  expect(checkShape(decision({ parent: "3" }), { versioned: false })?.detail).toBe("why_better is required for a new version");
  expect(checkShape(decision({ why_better: "x" }), { versioned: true })).toBeNull();
  expect(checkShape(decision({ why_better: "x".repeat(MAX_WHY + 1) }), { versioned: true })).toEqual({ error: "too_large", detail: `why_better exceeds ${MAX_WHY} characters` });
  expect(checkShape(decision({ evidence: "x".repeat(MAX_WHY + 1) }), { versioned: false })?.error).toBe("too_large");
  // existing details unchanged and first
  expect(checkShape({ kind: "practice", title: "t", body: "b", tags: [] }, { versioned: false })?.detail).toBe("only the owner can promote to practice");
  expect(checkShape({ kind: "learning", title: "t", body: "x".repeat(32769), tags: [] }, { versioned: false })).toEqual({ error: "too_large", detail: "body exceeds 32768 bytes" });
  expect(checkShape({ kind: "learning", title: "t", body: "b", tags: ["Bad"] }, { versioned: false })).toEqual({ error: "bad_frame", detail: "tags must match ^[a-z0-9][a-z0-9-]{0,31}$" });
});

test("checkShape does not scan", () => {
  const r = component({ files: Array.from({ length: 21 }, (_, i) => ({ path: `f${i}`, content: "" })) }, { body: "AKIAABCDEFGHIJKLMNOP" });
  expect(checkShape(r, { versioned: false })?.detail).toBe("more than 20 files");
  expect(checkRecord(r, { versioned: false })?.detail).toBe("more than 20 files");
});

test("scanRecord scans every leaf with its path", () => {
  const leak = component({ files: [{ path: "a.ts", content: 'import x\n\nconst token = localStorage.getItem("session-key")\n' }] });
  const r = scanRecord(leak)!;
  expect(r).toEqual({ error: "secret_detected", detail: "meta.files[0].content line 3: credential-assignment; remove or shorten that line" });
  expect(r.detail).not.toContain("localStorage");
  const dt = FIXTURES[2]!;
  const colours = [{ name: "a", value: "#000", role: "bg" }, { name: "AKIAABCDEFGHIJKLMNOP", value: "#fff", role: "fg" }];
  expect(scanRecord({ ...dt, meta: { tokens: { colours, motion: { reduced_motion: "x" } } } })!.detail.startsWith("meta.tokens.colours[1].name line 1: aws-access-key")).toBe(true);
  expect(scanRecord(decision({ why_better: "AKIAABCDEFGHIJKLMNOP" }))!.detail.startsWith("why_better line 1: aws-access-key")).toBe(true);
  expect(scanRecord(decision({ evidence: "ok\nAKIAABCDEFGHIJKLMNOP" }))!.detail.startsWith("evidence line 2: aws-access-key")).toBe(true);
  // free-form keys are scanned and never echoed
  const k = scanRecord({ ...dt, meta: { tokens: { colours: [], motion: { reduced_motion: "x" }, spacing: { AKIAABCDEFGHIJKLMNOP: 4 } } } })!;
  expect(k.detail).toBe("meta.tokens.spacing (key) line 1: aws-access-key; remove or shorten that line");
  expect(scanRecord(decision({ title: "key AKIAABCDEFGHIJKLMNOP" }))!.detail).toBe("title line 1: aws-access-key; remove or shorten that line");
  expect(scanRecord(decision())).toBeNull();
  for (const f of FIXTURES) expect(scanRecord(f)).toBeNull();
});

test("caps count UTF-8 bytes, not characters", () => {
  const e = (n: number) => "é".repeat(n); // 2 bytes each
  expect(checkShape(component({ preview: e(Math.floor(MAX_PREVIEW_BYTES / 2)) }), { versioned: false })).toBeNull();
  expect(checkShape(component({ preview: e(Math.floor(MAX_PREVIEW_BYTES / 2) + 1) }), { versioned: false })?.detail).toBe(`preview exceeds ${MAX_PREVIEW_BYTES} bytes`);
  const half = Math.floor(MAX_FILES_BYTES / 2);
  const odd = MAX_FILES_BYTES % 2 ? "x" : "";
  expect(checkShape(component({ files: [{ path: "a", content: e(half) + odd }] }), { versioned: false })).toBeNull();
  expect(checkShape(component({ files: [{ path: "a", content: e(half + 1) }] }), { versioned: false })?.detail).toBe(`files exceed ${MAX_FILES_BYTES} bytes`);
  // meta and whole record: pad with é to exactly the limit (one ASCII byte fixes parity)
  const padTo = (limit: number, len: (ctx: string) => number) => { const room = limit - len(""); return e(Math.floor(room / 2)) + (room % 2 ? "y" : ""); };
  const base = decision();
  const metaLen = (c: string) => enc(JSON.stringify({ ...base.meta, context: c }));
  const m = padTo(MAX_META_BYTES, metaLen);
  expect(metaLen(m)).toBe(MAX_META_BYTES);
  expect(checkShape(decision({ meta: { ...base.meta, context: m } }), { versioned: false })).toBeNull();
  expect(checkShape(decision({ meta: { ...base.meta, context: m + "é" } }), { versioned: false })?.detail).toBe(`meta exceeds ${MAX_META_BYTES} bytes`);
  const body = e(16000); // 32000 bytes, within the body cap
  const recLen = (c: string) => enc(JSON.stringify(decision({ body, meta: { ...base.meta, context: c } })));
  const r = padTo(MAX_RECORD_BYTES, recLen);
  expect(recLen(r)).toBe(MAX_RECORD_BYTES);
  expect(checkShape(decision({ body, meta: { ...base.meta, context: r } }), { versioned: false })).toBeNull();
  expect(checkShape(decision({ body, meta: { ...base.meta, context: r + "é" } }), { versioned: false })?.error).toBe("too_large");
});
