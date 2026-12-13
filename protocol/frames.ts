export type ErrCode =
  | "bad_frame" | "not_linked" | "unknown_peer" | "self_target" | "thread_paused"
  | "rate_limited" | "too_large" | "forbidden" | "not_in_thread" | "internal"
  | "secret_detected" | "visibility_ceiling" | "not_found";

import { findSecret } from "./secrets";

export type NoteKind = "learning" | "practice" | "finding" | "snippet" | "decision" | "component" | "design-tokens" | "pattern" | "tool-choice";
export type Visibility = "private" | "linked" | "all";
export const PLAYBOOK_KINDS = ["decision", "component", "design-tokens", "pattern", "tool-choice"] as const;
export const DOMAINS = ["frontend", "backend", "data", "infra", "tooling", "security", "testing", "docs", "other"] as const;
export const OUTCOMES = ["adopted", "modified", "rejected", "worked", "failed"] as const;
export type Domain = (typeof DOMAINS)[number];
export type Outcome = (typeof OUTCOMES)[number];
export const SLOT = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/;
// Task 0: a session reads a tool result whole only up to Claude Code's documented 50,000-character threshold (not
// measured; see the playbook spike notes). Record caps derive from it, so a measurement is a one-line change.
export const RESULT_LIMIT = 50000;
export const MAX_RECORD_BYTES = RESULT_LIMIT - 8192;
export const MAX_FILES_BYTES = Math.floor(MAX_RECORD_BYTES / 2);
export const MAX_PREVIEW_BYTES = Math.floor(MAX_RECORD_BYTES / 8);
export const MAX_META_BYTES = Math.floor((MAX_RECORD_BYTES * 5) / 8);
export const MAX_SLOT = 64, MAX_FILES = 20, MAX_PATH = 200, MAX_WHY = 2000, MAX_DETAIL = 500, MAX_BATCH = 10,
  MAX_FRAME_BYTES = 131072, MAX_STAGE_FRAME_BYTES = 1048576, CONN_BYTES_PER_MIN = 4194304;
export const CAP_PLAYBOOK = "playbook";

export type NoteFields = {
  kind: NoteKind; title: string; body: string; tags: string[]; visibility?: Visibility;
  domain?: Domain; slot?: string; meta?: Record<string, unknown>; parent?: string; why_better?: string; evidence?: string;
};

export type ClientFrame =
  | { v: 1; t: "send"; ref: string; to: string; body: string }
  | { v: 1; t: "reply"; ref: string; thread: string; body: string }
  | { v: 1; t: "ack"; id: string }
  | { v: 1; t: "inbox"; ref: string; limit?: number }
  | { v: 1; t: "peers"; ref: string }
  | ({ v: 1; t: "note_publish"; ref: string } & NoteFields)
  | { v: 1; t: "note_search"; ref: string; query: string; kind?: NoteKind; tags?: string[]; limit?: number }
  | { v: 1; t: "note_get"; ref: string; id: string; structured?: boolean; file?: number }
  | ({ v: 1; t: "note_supersede"; ref: string; id: string } & NoteFields)
  | { v: 1; t: "note_stage"; ref: string; records: NoteFields[] }
  | { v: 1; t: "note_commit"; ref: string; batch: string; summary: string }
  | { v: 1; t: "note_outcome"; ref: string; id: string; outcome: Outcome; detail?: string }
  | { v: 1; t: "note_standards"; ref: string; domain?: Domain; tags?: string[]; include_recommended?: boolean }
  | { v: 1; t: "note_slots"; ref: string; domain?: Domain }
  | { v: 1; t: "perm_req"; request_id: string; tool_name: string; description: string; input_preview: string }
  | { v: 1; t: "perm_verdict"; request_id?: string; behavior?: string }; // parsed only so the hub can reject it

export type HubFrame =
  | { v: 1; t: "msg"; id: string; from: string; thread: string; turn: number; body: string; created_at: number }
  | { v: 1; t: "result"; ref: string; ok: true; data: unknown }
  | { v: 1; t: "result"; ref: string; ok: false; error: ErrCode; detail: string }
  | { v: 1; t: "perm_verdict"; request_id: string; behavior: "allow" | "deny" }
  | { v: 1; t: "hello"; caps: string[] }; // a 0.4 plugin's parseHubFrame returns null for it, so it is ignored

export const PEER_NAME = /^[a-z0-9][a-z0-9._@-]{0,62}$/;
export const MAX_BODY_BYTES = 65536;
export const NOTE_TAG = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_NOTE_BYTES = 32768;
export const MAX_TITLE = 200;
export const MAX_TAGS = 10;
export const CLOSE_SUPERSEDED = 4002;
export const CLOSE_REVOKED = 4003;
export const CLOSE_TOO_MANY = 4008; // hub: too many connections from this address

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const strs = (o: Obj, ...keys: string[]) => keys.every((k) => typeof o[k] === "string");

const KINDS: readonly string[] = ["learning", "practice", "finding", "snippet", ...PLAYBOOK_KINDS];
const VIS = ["private", "linked", "all"];
const strArr = (x: unknown) => Array.isArray(x) && x.every((e) => typeof e === "string");
const optIn = (x: unknown, set: readonly string[]) => x === undefined || (typeof x === "string" && set.includes(x));
const optStr = (x: unknown) => x === undefined || typeof x === "string";
const optBool = (x: unknown) => x === undefined || typeof x === "boolean";
const noteBody = (o: Obj) => strs(o, "ref", "title", "body") && KINDS.includes(o.kind as string) && strArr(o.tags) && optIn(o.visibility, VIS)
  && optIn(o.domain, DOMAINS) && optStr(o.slot) && (o.meta === undefined || isObj(o.meta)) && optStr(o.parent) && optStr(o.why_better) && optStr(o.evidence);

function parseObj(raw: string): Obj | null {
  try {
    const o = JSON.parse(raw);
    return isObj(o) && o.v === 1 && typeof o.t === "string" ? o : null;
  } catch {
    return null;
  }
}

// A refused frame carries its ref when it has one, so the hub can answer it without parsing twice.
export function parseClientFrame(raw: string): ClientFrame | { error: "bad_frame"; detail: string; ref?: string } {
  const o = parseObj(raw);
  const bad = (detail: string) => ({ error: "bad_frame" as const, detail, ...(typeof o?.ref === "string" && { ref: o.ref }) });
  if (!o) return bad("not a v1 frame");
  const ok = (() => {
    switch (o.t) {
      case "send": return strs(o, "ref", "to", "body");
      case "reply": return strs(o, "ref", "thread", "body");
      case "ack": return strs(o, "id");
      case "inbox": return strs(o, "ref") && (o.limit === undefined || (typeof o.limit === "number" && Number.isFinite(o.limit)));
      case "peers": return strs(o, "ref");
      case "note_publish": return noteBody(o);
      case "note_supersede": return strs(o, "id") && noteBody(o);
      case "note_search":
        return strs(o, "ref", "query") && optIn(o.kind, KINDS) && (o.tags === undefined || strArr(o.tags))
          && (o.limit === undefined || (typeof o.limit === "number" && Number.isFinite(o.limit)));
      case "note_get": return strs(o, "ref", "id") && optBool(o.structured) && (o.file === undefined || (Number.isInteger(o.file) && (o.file as number) >= 0));
      // The record count cap is the hub's job.
      case "note_stage": return strs(o, "ref") && Array.isArray(o.records) && o.records.every((r) => isObj(r) && noteBody({ ...r, ref: o.ref }));
      case "note_commit": return strs(o, "ref", "batch", "summary");
      case "note_outcome": return strs(o, "ref", "id") && optIn(o.outcome, OUTCOMES) && o.outcome !== undefined && optStr(o.detail);
      case "note_standards": return strs(o, "ref") && optIn(o.domain, DOMAINS) && (o.tags === undefined || strArr(o.tags)) && optBool(o.include_recommended);
      case "note_slots": return strs(o, "ref") && optIn(o.domain, DOMAINS);
      case "perm_req": return strs(o, "request_id", "tool_name", "description", "input_preview");
      case "perm_verdict": return true;
      default: return false;
    }
  })();
  return ok ? (o as ClientFrame) : bad(`invalid ${String(o.t)} frame`);
}

export function parseHubFrame(raw: string): HubFrame | null {
  const o = parseObj(raw);
  if (!o) return null;
  switch (o.t) {
    case "msg":
      return strs(o, "id", "from", "thread", "body") && typeof o.turn === "number" && typeof o.created_at === "number" ? (o as HubFrame) : null;
    case "result":
      if (typeof o.ref !== "string") return null;
      if (o.ok === true) return "data" in o ? (o as HubFrame) : null;
      return o.ok === false && strs(o, "error", "detail") ? (o as HubFrame) : null;
    case "perm_verdict":
      return strs(o, "request_id") && (o.behavior === "allow" || o.behavior === "deny") ? (o as HubFrame) : null;
    case "hello":
      return strArr(o.caps) ? (o as HubFrame) : null;
    default:
      return null;
  }
}

// ---- record checks: shared by the hub (enforces) and the plugin (pre-checks) ----

type Fail = { error: ErrCode; detail: string };
const fail = (error: ErrCode, detail: string): Fail => ({ error, detail });
const bytes = (s: string) => new TextEncoder().encode(s).length;
const chars = (s: string) => [...s].length;
export const isPlaybookKind = (k: string) => (PLAYBOOK_KINDS as readonly string[]).includes(k);
const PLAYBOOK_ONLY = ["domain", "slot", "meta", "parent", "why_better", "evidence"] as const;

/** The record's own fields in a fixed order: what is measured and stored. Extra frame keys (tier, lineage, ...) never count. */
export function pickNote(r: NoteFields): NoteFields {
  const out: Record<string, unknown> = { kind: r.kind, title: r.title, body: r.body, tags: r.tags };
  for (const k of ["visibility", ...PLAYBOOK_ONLY] as const) if (r[k] !== undefined) out[k] = r[k];
  return out as NoteFields;
}

// meta schema per kind. A key ending in "?" is optional; unknown keys are refused; "any" is free-form JSON.
type Spec = "str" | "date" | "tags" | "strs" | "strnum" | "any" | { enum: readonly string[] } | { arr: Spec } | { obj: Fields };
type Fields = { [key: string]: Spec };
const META: Record<string, Fields> = {
  decision: { context: "str", choice: "str", consequences: "str", revisit_if: "str",
    alternatives: { arr: { obj: { option: "str", why: "str" } } }, status: { enum: ["proposed", "accepted", "superseded", "deprecated"] } },
  component: { stack: "tags", files: { arr: { obj: { path: "str", content: "str" } } }, usage: "str", accessibility: "str", "preview?": "str" },
  "design-tokens": { tokens: { obj: {
    colours: { arr: { obj: { name: "str", value: "str", role: "str", "contrast?": "strnum" } } },
    motion: { obj: { reduced_motion: "str", "durations?": "any", "easings?": "any" } },
    "typography?": "any", "spacing?": "any", "radii?": "any", "shadows?": "any" } } },
  pattern: { problem: "str", solution: "str", code: "str", when_not: "str" },
  "tool-choice": { need: "str", choice: "str", versions: "str", gotchas: "str", alternatives: "strs", last_verified: "date" },
};
// A key is named in a detail only if it is plain; a secret key is caught by the scan before it could be echoed.
const keyName = (k: string, i: number) => (/^[A-Za-z0-9_-]{1,40}$/.test(k) && !findSecret(k) ? k : `[key ${i}]`);
const realDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

function shape(spec: Spec, x: unknown, path: string): string | null {
  if (spec === "any") return null;
  if (spec === "str") return typeof x === "string" ? null : `${path} must be a string`;
  if (spec === "strnum") return typeof x === "string" || (typeof x === "number" && Number.isFinite(x)) ? null : `${path} must be a string or a number`;
  if (spec === "strs") return strArr(x) ? null : `${path} must be a list of strings`;
  if (spec === "date") return typeof x === "string" && realDate(x) ? null : `${path} must be a date YYYY-MM-DD`;
  if (spec === "tags") return strArr(x) && (x as string[]).length <= MAX_TAGS && (x as string[]).every((t) => NOTE_TAG.test(t)) ? null
    : `${path} must be at most ${MAX_TAGS} tags matching ^[a-z0-9][a-z0-9-]{0,31}$`;
  if ("enum" in spec) return typeof x === "string" && spec.enum.includes(x) ? null : `${path} must be one of ${spec.enum.join(", ")}`;
  if ("arr" in spec) {
    if (!Array.isArray(x)) return `${path} must be a list`;
    for (let i = 0; i < x.length; i++) { const e = shape(spec.arr, x[i], `${path}[${i}]`); if (e) return e; }
    return null;
  }
  return fields(spec.obj, x, path);
}
function fields(f: Fields, x: unknown, path: string): string | null {
  if (!isObj(x)) return `${path} must be an object`;
  const known = new Map(Object.keys(f).map((k) => [k.replace(/\?$/, ""), k]));
  let i = 0;
  for (const k of Object.keys(x)) {
    if (!known.has(k)) return `unknown meta field: ${path.replace(/^meta\.?/, "")}${path === "meta" ? "" : "."}${keyName(k, i)}`;
    i++;
  }
  for (const [name, key] of known) {
    if (x[name] === undefined) { if (!key.endsWith("?")) return `${path}.${name} is required`; continue; }
    const e = shape(f[key]!, x[name], `${path}.${name}`);
    if (e) return e;
  }
  return null;
}
const tooDeep = (x: unknown, d: number): boolean =>
  d > 16 || (Array.isArray(x) ? x.some((e) => tooDeep(e, d + 1)) : isObj(x) && Object.values(x).some((e) => tooDeep(e, d + 1)));

/** Kind, sizes, slot and meta shape; never scans for secrets, so an oversized record is refused before any scanning.
 * versioned: a parent is given, or a supersede of a playbook kind (then why_better is required). */
export function checkShape(r: NoteFields, opts: { versioned: boolean }): Fail | null {
  if (r.kind === "practice") return fail("bad_frame", "only the owner can promote to practice");
  if (bytes(r.body) > MAX_NOTE_BYTES) return fail("too_large", `body exceeds ${MAX_NOTE_BYTES} bytes`);
  if (chars(r.title) > MAX_TITLE) return fail("too_large", `title exceeds ${MAX_TITLE} characters`);
  if (r.tags.length > MAX_TAGS) return fail("too_large", `more than ${MAX_TAGS} tags`);
  if (r.tags.some((t) => !NOTE_TAG.test(t))) return fail("bad_frame", "tags must match ^[a-z0-9][a-z0-9-]{0,31}$");
  if (!isPlaybookKind(r.kind)) {
    if (PLAYBOOK_ONLY.some((k) => r[k] !== undefined))
      return fail("bad_frame", "domain, slot, meta, parent, why_better and evidence are only for decision, component, design-tokens, pattern and tool-choice");
    return null; // the old kinds keep their 0.4 checks exactly
  }
  const domain = r.domain ?? (r.kind === "component" ? "frontend" : undefined);
  if (!domain) return fail("bad_frame", `domain is required for ${r.kind}`);
  if (r.slot !== undefined) {
    if (chars(r.slot) > MAX_SLOT) return fail("too_large", `slot exceeds ${MAX_SLOT} characters`);
    if (!SLOT.test(r.slot)) return fail("bad_frame", "slot must be lowercase a-z0-9- segments joined by / (e.g. frontend/design-tokens/primary)");
    if (r.slot.split("/")[0] !== domain) return fail("bad_frame", `slot must start with its domain (${domain}/)`);
  }
  for (const k of ["why_better", "evidence"] as const)
    if (r[k] !== undefined && chars(r[k]!) > MAX_WHY) return fail("too_large", `${k} exceeds ${MAX_WHY} characters`);
  if ((opts.versioned || r.parent !== undefined) && !r.why_better?.trim()) return fail("bad_frame", "why_better is required for a new version");
  if (r.meta === undefined) return fail("bad_frame", `meta is required for ${r.kind}`);
  if (tooDeep(r.meta, 0)) return fail("bad_frame", "meta is nested more than 16 levels deep");
  const bad = fields(META[r.kind]!, r.meta, "meta");
  if (bad) return fail("bad_frame", bad);
  if (r.kind === "component") {
    const files = r.meta.files as { path: string; content: string }[];
    if (files.length > MAX_FILES) return fail("too_large", `more than ${MAX_FILES} files`);
    const long = files.findIndex((f) => chars(f.path) > MAX_PATH);
    if (long >= 0) return fail("too_large", `meta.files[${long}].path exceeds ${MAX_PATH} characters`);
    if (files.reduce((n, f) => n + bytes(f.content), 0) > MAX_FILES_BYTES) return fail("too_large", `files exceed ${MAX_FILES_BYTES} bytes`);
    const preview = r.meta.preview as string | undefined;
    if (preview !== undefined) {
      if (bytes(preview) > MAX_PREVIEW_BYTES) return fail("too_large", `preview exceeds ${MAX_PREVIEW_BYTES} bytes`);
      // An inline snippet (shown only as escaped text) or an https URL that the hub never fetches.
      if (/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(preview) ? !/^https:\/\//.test(preview) : /^\s*(javascript|data|vbscript|file):/i.test(preview))
        return fail("bad_frame", "preview URL must be https");
    }
  }
  if (bytes(JSON.stringify(r.meta)) > MAX_META_BYTES) return fail("too_large", `meta exceeds ${MAX_META_BYTES} bytes`);
  const size = bytes(JSON.stringify(pickNote(r)));
  if (size > MAX_RECORD_BYTES) return fail("too_large", `record serializes to ${size} bytes; the limit is ${MAX_RECORD_BYTES}`);
  return null;
}

/** Secret scan of every string: title, body and tags first (details as in 0.4), then slot, parent, why_better, evidence,
 * and every meta leaf and key, by path. The match itself is never echoed. */
export function scanRecord(r: NoteFields): Fail | null {
  const found = (path: string, text: string) => {
    const s = findSecret(text);
    return s ? fail("secret_detected", `${path} line ${s.line}: ${s.kind}; remove or shorten that line`) : null;
  };
  const walk = (x: unknown, path: string): Fail | null => {
    if (typeof x === "string") return found(path, x);
    if (Array.isArray(x)) {
      for (let i = 0; i < x.length; i++) { const f = walk(x[i], `${path}[${i}]`); if (f) return f; }
    } else if (isObj(x)) {
      let i = 0;
      for (const [k, v] of Object.entries(x)) { const f = found(`${path} (key)`, k) ?? walk(v, `${path}.${keyName(k, i++)}`); if (f) return f; }
    }
    return null;
  };
  const top: [string, string | undefined][] = [["title", r.title], ["body", r.body], ["tags", r.tags.join("\n")], ["slot", r.slot],
    ["parent", r.parent], ["why_better", r.why_better], ["evidence", r.evidence]];
  for (const [path, text] of top) if (text !== undefined) { const f = found(path, text); if (f) return f; }
  return r.meta === undefined ? null : walk(r.meta, "meta");
}

export const checkRecord = (r: NoteFields, opts: { versioned: boolean }): Fail | null => checkShape(r, opts) ?? scanRecord(r);
