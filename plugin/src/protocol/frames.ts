export type ErrCode =
  | "bad_frame" | "not_linked" | "unknown_peer" | "self_target" | "thread_paused"
  | "rate_limited" | "too_large" | "forbidden" | "not_in_thread" | "internal"
  | "secret_detected" | "visibility_ceiling" | "not_found";

export type NoteKind = "learning" | "practice" | "finding" | "snippet";
export type Visibility = "private" | "linked" | "all";

export type ClientFrame =
  | { v: 1; t: "send"; ref: string; to: string; body: string }
  | { v: 1; t: "reply"; ref: string; thread: string; body: string }
  | { v: 1; t: "ack"; id: string }
  | { v: 1; t: "inbox"; ref: string; limit?: number }
  | { v: 1; t: "peers"; ref: string }
  | { v: 1; t: "note_publish"; ref: string; kind: NoteKind; title: string; body: string; tags: string[]; visibility?: Visibility }
  | { v: 1; t: "note_search"; ref: string; query: string; kind?: NoteKind; tags?: string[]; limit?: number }
  | { v: 1; t: "note_get"; ref: string; id: string }
  | { v: 1; t: "note_supersede"; ref: string; id: string; kind: NoteKind; title: string; body: string; tags: string[]; visibility?: Visibility }
  | { v: 1; t: "perm_req"; request_id: string; tool_name: string; description: string; input_preview: string }
  | { v: 1; t: "perm_verdict"; request_id?: string; behavior?: string }; // parsed only so the hub can reject it

export type HubFrame =
  | { v: 1; t: "msg"; id: string; from: string; thread: string; turn: number; body: string; created_at: number }
  | { v: 1; t: "result"; ref: string; ok: true; data: unknown }
  | { v: 1; t: "result"; ref: string; ok: false; error: ErrCode; detail: string }
  | { v: 1; t: "perm_verdict"; request_id: string; behavior: "allow" | "deny" };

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

const KINDS = ["learning", "practice", "finding", "snippet"];
const VIS = ["private", "linked", "all"];
const strArr = (x: unknown) => Array.isArray(x) && x.every((e) => typeof e === "string");
const optIn = (x: unknown, set: string[]) => x === undefined || (typeof x === "string" && set.includes(x));
const noteBody = (o: Obj) => strs(o, "ref", "title", "body") && KINDS.includes(o.kind as string) && strArr(o.tags) && optIn(o.visibility, VIS);

function parseObj(raw: string): Obj | null {
  try {
    const o = JSON.parse(raw);
    return isObj(o) && o.v === 1 && typeof o.t === "string" ? o : null;
  } catch {
    return null;
  }
}

export function parseClientFrame(raw: string): ClientFrame | { error: "bad_frame"; detail: string } {
  const bad = (detail: string) => ({ error: "bad_frame" as const, detail });
  const o = parseObj(raw);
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
      case "note_get": return strs(o, "ref", "id");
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
    default:
      return null;
  }
}
