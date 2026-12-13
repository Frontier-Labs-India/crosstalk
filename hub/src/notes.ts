import { MAX_NOTE_BYTES, MAX_TAGS, MAX_TITLE, NOTE_TAG, type ClientFrame, type ErrCode, type HubFrame } from "../../protocol/frames";
import { findSecret } from "../../protocol/secrets";
import type { Db } from "./db";
import type { Handler, HubCtx } from "./server";

type Fail = { error: ErrCode; detail: string };
type Note = {
  id: number; author: string; project: string; kind: string; title: string; body: string; tags: string; visibility: string;
  supersedes: number | null; superseded_by: number | null; uses: number; created_at: number; updated_at: number;
};
type NoteIn = Extract<ClientFrame, { t: "note_publish" | "note_supersede" }>;

const LEVEL: Record<string, number> = { private: 0, linked: 1, all: 2 };
const fail = (error: ErrCode, detail: string): Fail => ({ error, detail });
const reply = (ctx: HubCtx, peer: string, ref: string, r: Fail | { data: unknown }) =>
  void ctx.conns.send(peer, ("error" in r ? { v: 1, t: "result", ref, ok: false, ...r } : { v: 1, t: "result", ref, ok: true, data: r.data }) as HubFrame);
const notFound = () => fail("not_found", "no such note");
const badTags = (tags: string[]) => tags.find((t) => !NOTE_TAG.test(t));

// Visible: own notes, linked notes of peers linked to the author, and every 'all' note. Revoked authors' notes stay visible.
// Contract: the fragment refers to notes as alias `n` and to the peer as `?1`, so callers bind `params` first.
export const visibleTo = (_db: Db, peer: string) => ({
  sql: "(n.author=?1 OR n.visibility='all' OR (n.visibility='linked' AND EXISTS(SELECT 1 FROM links l WHERE l.a=n.author AND l.b=?1)))",
  params: [peer],
});

// Checks in order: kind (R30), limits, tag format, secrets, visibility ceiling.
function check(db: Db, peer: string, f: NoteIn): Fail | null {
  if (f.kind === "practice") return fail("bad_frame", "only the owner can promote to practice");
  if (Buffer.byteLength(f.body, "utf8") > MAX_NOTE_BYTES) return fail("too_large", `body exceeds ${MAX_NOTE_BYTES} bytes`);
  if ([...f.title].length > MAX_TITLE) return fail("too_large", `title exceeds ${MAX_TITLE} characters`);
  if (f.tags.length > MAX_TAGS) return fail("too_large", `more than ${MAX_TAGS} tags`);
  if (badTags(f.tags) !== undefined) return fail("bad_frame", "tags must match ^[a-z0-9][a-z0-9-]{0,31}$");
  for (const [field, text] of [["title", f.title], ["body", f.body], ["tags", f.tags.join("\n")]] as const) {
    const s = findSecret(text);
    if (s) return fail("secret_detected", `${field} line ${s.line}: ${s.kind}; remove or shorten that line`);
  }
  const vis = f.visibility ?? "linked";
  const max = (db.query("SELECT max_visibility m FROM peers WHERE name=?").get(peer) as { m: string | null } | null)?.m ?? "linked";
  if (LEVEL[vis]! > (LEVEL[max] ?? 1)) return fail("visibility_ceiling", `your ceiling is ${max}; ask the owner to raise it`);
  return null;
}

const insert = (ctx: HubCtx, peer: string, f: NoteIn, supersedes: number | null): number => {
  const t = ctx.now();
  return Number(ctx.db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,supersedes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(peer, peer.split("@")[0]!, f.kind, f.title, f.body, f.tags.join(" "), f.visibility ?? "linked", supersedes, t, t).lastInsertRowid);
};

// Abuse limits per author: writes (publish and supersede both insert a row) per rolling hour, and live notes. A supersede
// leaves the live count unchanged, so only publish checks the live cap.
const WRITES_PER_HOUR = 20, MAX_LIVE = 500;
function limited(ctx: HubCtx, peer: string, publish: boolean): Fail | null {
  const q = (sql: string, ...p: (string | number)[]) => (ctx.db.query(sql).get(...p) as { c: number }).c;
  if (q("SELECT count(*) c FROM notes WHERE author=? AND created_at>?", peer, ctx.now() - 3_600_000) >= WRITES_PER_HOUR)
    return fail("rate_limited", `${WRITES_PER_HOUR} notes per hour`);
  if (publish && q("SELECT count(*) c FROM notes WHERE author=? AND superseded_by IS NULL", peer) >= MAX_LIVE)
    return fail("rate_limited", `${MAX_LIVE} live notes; supersede an old one or ask the owner to unpublish some`);
  return null;
}

const noteId = (id: string) => (/^\d{1,15}$/.test(id) ? Number(id) : -1);

const note_publish: Handler = (ctx, peer, frame) => {
  const f = frame as NoteIn;
  const err = check(ctx.db, peer, f);
  if (err) return reply(ctx, peer, f.ref, err);
  const out = ctx.db.transaction((): Fail | number => limited(ctx, peer, true) ?? insert(ctx, peer, f, null)).immediate();
  reply(ctx, peer, f.ref, typeof out === "number" ? { data: { id: out } } : out);
};

const note_supersede: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_supersede" }>;
  const { db } = ctx;
  const err = check(db, peer, f);
  if (err) return reply(ctx, peer, f.ref, err);
  const old = noteId(f.id);
  const out = db.transaction((): Fail | number => {
    if (!db.query("SELECT 1 FROM notes WHERE id=? AND author=? AND superseded_by IS NULL").get(old, peer)) return notFound();
    const lim = limited(ctx, peer, false);
    if (lim) return lim;
    const id = insert(ctx, peer, f, old);
    db.query("UPDATE notes SET superseded_by=?, updated_at=? WHERE id=?").run(id, ctx.now(), old);
    return id;
  }).immediate();
  reply(ctx, peer, f.ref, typeof out === "number" ? { data: { id: out } } : out);
};

const quote = (q: string) => q.replaceAll("\u0000", "").split(/\s+/).filter(Boolean).map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");

const note_search: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_search" }>;
  const tags = f.tags ?? [];
  if (badTags(tags) !== undefined) return reply(ctx, peer, f.ref, fail("bad_frame", "tags must match ^[a-z0-9][a-z0-9-]{0,31}$"));
  const limit = Math.min(20, Math.max(1, Math.trunc(f.limit ?? 10)));
  const v = visibleTo(ctx.db, peer);
  const match = quote(f.query);
  // ?1 peer, ?2 match, ?3 kind, ?4 tags json, ?5 limit
  const where = `${v.sql} AND (?3 IS NULL OR n.kind=?3)
    AND NOT EXISTS(SELECT 1 FROM json_each(?4) j WHERE instr(' '||n.tags||' ', ' '||j.value||' ')=0)`;
  const sql = match
    ? `SELECT n.* FROM notes_fts JOIN notes n ON n.id=notes_fts.rowid WHERE notes_fts MATCH ?2 AND ${where}
       ORDER BY n.superseded_by IS NOT NULL, bm25(notes_fts) - (n.kind='practice')*2 - min(n.uses,50)*0.05, n.id DESC LIMIT ?5`
    : `SELECT n.* FROM notes n WHERE ?2='' AND ${where} ORDER BY n.superseded_by IS NOT NULL, n.created_at DESC, n.id DESC LIMIT ?5`;
  const rows = ctx.db.query(sql).all(...v.params, match, f.kind ?? null, JSON.stringify(tags), limit) as Note[];
  const notes = rows.map((n) => ({ id: n.id, title: n.title, kind: n.kind, tags: splitTags(n.tags), author: n.author, uses: n.uses, superseded: n.superseded_by !== null }));
  reply(ctx, peer, f.ref, { data: { notes } });
};

const splitTags = (s: string) => s.split(" ").filter(Boolean);

// Missing and invisible give the same answer, so ids cannot be probed.
const note_get: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_get" }>;
  const { db } = ctx;
  const n = db.transaction(() => {
    const v = visibleTo(db, peer);
    const row = db.query(`SELECT n.* FROM notes n WHERE n.id=?2 AND ${v.sql}`).get(...v.params, noteId(f.id)) as Note | null;
    // An author re-reading their own note is not a use.
    if (row && row.author !== peer) db.query("UPDATE notes SET uses=uses+1 WHERE id=?").run(row.id), row.uses++;
    return row;
  }).immediate();
  if (!n) return reply(ctx, peer, f.ref, notFound());
  reply(ctx, peer, f.ref, { data: { note: { ...n, tags: splitTags(n.tags) } } });
};

export const noteHandlers = { note_publish, note_supersede, note_search, note_get };

// Only call for an authenticated, active peer: visibility is checked here, identity and revocation are not.
// Practice notes for a session start: most shared tags first, then most used; superseded ones never.
export function recall(db: Db, peer: string, tags: string[], limit = 10): { id: number; title: string }[] {
  const v = visibleTo(db, peer);
  return db.query(`SELECT n.id, n.title FROM notes n WHERE n.kind='practice' AND n.superseded_by IS NULL AND ${v.sql}
    ORDER BY (SELECT count(*) FROM json_each(?2) j WHERE instr(' '||n.tags||' ', ' '||j.value||' ')>0) DESC, n.uses DESC, n.id DESC
    LIMIT ?3`).all(...v.params, JSON.stringify(tags), limit) as { id: number; title: string }[];
}
