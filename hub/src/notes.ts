import { MAX_BATCH, MAX_TAGS, NOTE_TAG, checkRecord, checkShape, isPlaybookKind, pickNote, scanRecord, type ClientFrame, type ErrCode, type HubFrame, type NoteFields } from "../../protocol/frames";
import { APPROVAL_TTL_MS, batchListing, type ParentInfo } from "./approvals";
import type { Db } from "./db";
import type { Handler, HubCtx } from "./server";
import { renderRecord, standing, tierOf, type NoteRow } from "./playbook";

type Fail = { error: ErrCode; detail: string };
type Note = NoteRow;
/** What a 0.4 plugin's note_get gets: these 13 columns, with the structured fields rendered into body. */
export const LEGACY_COLS = "id,author,project,kind,title,body,tags,visibility,supersedes,superseded_by,uses,created_at,updated_at";
type NoteIn = NoteFields;

const LEVEL: Record<string, number> = { private: 0, linked: 1, all: 2 };
const fail = (error: ErrCode, detail: string): Fail => ({ error, detail });
export const reply = (ctx: HubCtx, peer: string, ref: string, r: Fail | { data: unknown }) =>
  void ctx.conns.send(peer, ("error" in r ? { v: 1, t: "result", ref, ok: false, ...r } : { v: 1, t: "result", ref, ok: true, data: r.data }) as HubFrame);
export const notFound = () => fail("not_found", "no such note");
export const badTags = (tags: string[]) => tags.find((t) => !NOTE_TAG.test(t));

// Visible: own notes, linked notes of peers linked to the author, and every 'all' note. Revoked authors' notes stay visible.
// Contract: the fragment refers to notes as alias `n` and to the peer as `?1`, so callers bind `params` first.
export const visibleTo = (_db: Db, peer: string) => ({
  sql: "(n.author=?1 OR n.visibility='all' OR (n.visibility='linked' AND EXISTS(SELECT 1 FROM links l WHERE l.a=n.author AND l.b=?1)))",
  params: [peer],
});

// Checks in order: kind (R30), limits, tag format, record shape and sizes, secrets (checkRecord), visibility ceiling.
function check(db: Db, peer: string, f: NoteIn, versioned: boolean): Fail | null {
  return checkRecord(f, { versioned }) ?? ceiling(db, peer, f);
}
function ceiling(db: Db, peer: string, f: NoteIn): Fail | null {
  const vis = f.visibility ?? "linked";
  const max = (db.query("SELECT max_visibility m FROM peers WHERE name=?").get(peer) as { m: string | null } | null)?.m ?? "linked";
  if (LEVEL[vis]! > (LEVEL[max] ?? 1)) return fail("visibility_ceiling", `your ceiling is ${max}; ask the owner to raise it`);
  return null;
}

// A new version of a record the proposer can see (it may be another author's). Visibility first, so a kind or slot
// mismatch never reveals an invisible record. The parent row is left untouched.
function parentLine(db: Db, peer: string, f: NoteIn): Fail | Line {
  if (f.parent === undefined) return { supersedes: null, parent: null, lineage: null };
  const v = visibleTo(db, peer);
  const p = db.query(`SELECT n.* FROM notes n WHERE n.id=?2 AND ${v.sql}`).get(...v.params, noteId(f.parent)) as Note | null;
  if (!p) return notFound();
  if (p.kind !== f.kind) return fail("bad_frame", "a new version must have its parent's kind");
  if ((f.slot !== undefined && f.slot !== p.slot) || (p.slot !== null && p.slot.split("/")[0] !== (f.domain ?? (f.kind === "component" ? "frontend" : null))))
    return fail("bad_frame", "a new version keeps its parent's slot");
  return { supersedes: null, parent: p.id, lineage: p.lineage ?? p.id, slot: p.slot };
}

// Writes only named fields, so a frame's extra tier, lineage, version or rejected_at keys are ignored (R30).
// Call inside an .immediate() transaction: version is max + 1 within the lineage; a new lineage is rooted at the row itself.
type Line = { supersedes: number | null; parent: number | null; lineage: number | null; slot?: string | null };
const insert = (ctx: HubCtx, peer: string, f: NoteIn, l: Line): number => {
  const t = ctx.now();
  const pb = isPlaybookKind(f.kind);
  const version = l.lineage === null ? 1
    : (ctx.db.query("SELECT coalesce(max(coalesce(version,1)),0)+1 v FROM notes WHERE lineage=?1 OR id=?1").get(l.lineage) as { v: number }).v;
  const id = Number(ctx.db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,supersedes,created_at,updated_at,
      domain,slot,meta,parent,lineage,version,why_better,evidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    peer, peer.split("@")[0]!, f.kind, f.title, f.body, f.tags.join(" "), f.visibility ?? "linked", l.supersedes, t, t,
    pb ? f.domain ?? (f.kind === "component" ? "frontend" : null) : null, pb ? (l.slot !== undefined ? l.slot : f.slot ?? null) : null,
    pb && f.meta ? JSON.stringify(f.meta) : null, l.parent, l.lineage, version, pb ? f.why_better ?? null : null, pb ? f.evidence ?? null : null,
  ).lastInsertRowid);
  if (l.lineage === null) ctx.db.query("UPDATE notes SET lineage=id WHERE id=?").run(id);
  return id;
};

// Abuse limits per author: writes (publish and supersede both insert a row) per rolling hour, and live notes. A supersede
// leaves the live count unchanged, so only publish checks the live cap.
const WRITES_PER_HOUR = 20, MAX_LIVE = 500;
// Tenant limits may lower the live cap and add a cap on the bytes an author stores (superseded versions included, since a
// supersede keeps the old row).
// n: rows about to be written (a batch counts one write per record); recs: those records, for the byte cap.
const B = (c: string) => `coalesce(length(CAST(${c} AS BLOB)),0)`;
const recBytes = (r: NoteIn) => Buffer.byteLength(r.title + r.body + r.tags.join(" ") + (r.meta ? JSON.stringify(r.meta) : "") + (r.why_better ?? "") + (r.evidence ?? ""));
function limited(ctx: HubCtx, peer: string, publish: boolean, n = 1, recs: NoteIn[] = []): Fail | null {
  const q = (sql: string, ...p: (string | number)[]) => (ctx.db.query(sql).get(...p) as { c: number }).c;
  if (q("SELECT count(*) c FROM notes WHERE author=? AND created_at>?", peer, ctx.now() - 3_600_000) + n > WRITES_PER_HOUR)
    return fail("rate_limited", `${WRITES_PER_HOUR} notes per hour`);
  const maxLive = ctx.limits?.maxLiveNotes ?? MAX_LIVE;
  if (publish && q("SELECT count(*) c FROM notes WHERE author=? AND superseded_by IS NULL", peer) + n > maxLive)
    return fail("rate_limited", `${maxLive} live notes; supersede an old one or ask the owner to unpublish some`);
  const cap = ctx.limits?.maxNoteBytesPerPeer;
  if (cap != null) {
    const used = q(`SELECT coalesce(sum(${["title", "body", "tags", "meta", "why_better", "evidence"].map(B).join("+")}),0) c FROM notes WHERE author=?`, peer);
    if (used + recs.reduce((s, r) => s + recBytes(r), 0) > cap)
      return fail("too_large", `your notes use ${used} of ${cap} bytes on this hub; ask the owner to unpublish old ones`);
  }
  return null;
}

export const noteId = (id: string) => (/^\d{1,15}$/.test(id) ? Number(id) : -1);

const note_publish: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_publish" }>;
  const { db } = ctx;
  const err = check(db, peer, f, f.parent !== undefined);
  if (err) return reply(ctx, peer, f.ref, err);
  const out = db.transaction((): Fail | number => {
    const line = parentLine(db, peer, f);
    if ("error" in line) return line;
    return limited(ctx, peer, true, 1, [f]) ?? insert(ctx, peer, f, line);
  }).immediate();
  reply(ctx, peer, f.ref, typeof out === "number" ? { data: { id: out } } : out);
};

const note_supersede: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_supersede" }>;
  const { db } = ctx;
  const err = check(db, peer, f, isPlaybookKind(f.kind));
  if (err) return reply(ctx, peer, f.ref, err);
  const old = noteId(f.id);
  const out = db.transaction((): Fail | number => {
    const row = db.query("SELECT id, kind, tier, slot, lineage FROM notes WHERE id=? AND author=? AND superseded_by IS NULL").get(old, peer) as
      Pick<Note, "id" | "kind" | "tier" | "slot" | "lineage"> | null;
    if (!row) return notFound();
    // R30: a standard changes only through the owner; an improvement enters as a new version (parent) for the owner to approve.
    if (row.tier === "standard") return fail("forbidden", `this record is the owner's standard for ${row.slot}; publish a new version with parent=${row.id} instead`);
    // Like a parent: a lineage stays one kind in one slot, so a supersede cannot move a record into another slot (squatting)
    // or in or out of the playbook kinds. The old kinds may still change among themselves, as in 0.4.
    if ((isPlaybookKind(row.kind) || isPlaybookKind(f.kind)) && row.kind !== f.kind) return fail("bad_frame", "a supersede keeps the record's kind");
    if (isPlaybookKind(f.kind) && ((f.slot !== undefined && f.slot !== row.slot)
      || (row.slot !== null && row.slot.split("/")[0] !== (f.domain ?? (f.kind === "component" ? "frontend" : null)))))
      return fail("bad_frame", "a supersede keeps the record's slot");
    const lim = limited(ctx, peer, false, 1, [f]);
    if (lim) return lim;
    // A supersede names no parent: f.parent is ignored here (the old row is the predecessor).
    const id = insert(ctx, peer, f, { supersedes: old, parent: null, lineage: row.lineage ?? row.id, slot: row.slot });
    db.query("UPDATE notes SET superseded_by=?, updated_at=? WHERE id=?").run(id, ctx.now(), old);
    // The owner's rejection follows the author's own chain, so superseding cannot put a rejected record back in /candidates.
    db.query("UPDATE notes SET rejected_at=(SELECT rejected_at FROM notes WHERE id=?) WHERE id=?").run(old, id);
    return id;
  }).immediate();
  reply(ctx, peer, f.ref, typeof out === "number" ? { data: { id: out } } : out);
};

const quote = (q: string) => q.replaceAll("\u0000", "").split(/\s+/).filter(Boolean).map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");

const note_search: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_search" }>;
  const tags = f.tags ?? [];
  if (tags.length > MAX_TAGS) return reply(ctx, peer, f.ref, fail("bad_frame", `at most ${MAX_TAGS} tags`));
  if (badTags(tags) !== undefined) return reply(ctx, peer, f.ref, fail("bad_frame", "tags must match ^[a-z0-9][a-z0-9-]{0,31}$"));
  const limit = Math.min(20, Math.max(1, Math.trunc(f.limit ?? 10)));
  const v = visibleTo(ctx.db, peer);
  const match = quote(f.query);
  // ?1 peer, ?2 match, ?3 kind, ?4 tags json, ?5 limit
  const where = `${v.sql} AND (?3 IS NULL OR n.kind=?3)
    AND NOT EXISTS(SELECT 1 FROM json_each(?4) j WHERE instr(' '||n.tags||' ', ' '||j.value||' ')=0)`;
  const sql = match
    ? `SELECT n.* FROM notes_fts JOIN notes n ON n.id=notes_fts.rowid WHERE notes_fts MATCH ?2 AND ${where}
       ORDER BY n.superseded_by IS NOT NULL,
         bm25(notes_fts) - (n.kind='practice')*2 - min(n.uses,50)*0.05 - (n.tier IS 'standard')*3 + (n.tier IS 'deprecated')*3, n.id DESC LIMIT ?5`
    : `SELECT n.* FROM notes n WHERE ?2='' AND ${where} ORDER BY n.superseded_by IS NOT NULL, n.created_at DESC, n.id DESC LIMIT ?5`;
  const rows = ctx.db.query(sql).all(...v.params, match, f.kind ?? null, JSON.stringify(tags), limit) as Note[];
  const notes = rows.map((n) => ({ id: n.id, title: n.title, kind: n.kind, tags: splitTags(n.tags), author: n.author, uses: n.uses, superseded: n.superseded_by !== null, slot: n.slot, tier: tierOf(n) }));
  reply(ctx, peer, f.ref, { data: { notes } });
};

const splitTags = (s: string) => s.split(" ").filter(Boolean);

// Missing and invisible give the same answer, so ids cannot be probed.
// structured: every column, meta parsed. file: one component file (for records too big for one tool result), not a use.
// Neither: exactly LEGACY_COLS with the structured fields rendered into body, so a 0.4 plugin never gets raw meta.
const note_get: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_get" }>;
  const { db } = ctx;
  if (f.file !== undefined) {
    const v = visibleTo(db, peer);
    const row = db.query(`SELECT n.kind, n.meta FROM notes n WHERE n.id=?2 AND ${v.sql}`).get(...v.params, noteId(f.id)) as Pick<Note, "kind" | "meta"> | null;
    if (!row) return reply(ctx, peer, f.ref, notFound());
    let file: unknown;
    try { file = row.kind === "component" && row.meta ? JSON.parse(row.meta).files?.[f.file] : undefined; } catch {}
    if (!file) return reply(ctx, peer, f.ref, fail("not_found", "no such file"));
    const { path, content } = file as { path: string; content: string };
    return reply(ctx, peer, f.ref, { data: { path, content } });
  }
  const n = db.transaction(() => {
    const v = visibleTo(db, peer);
    const row = db.query(`SELECT n.* FROM notes n WHERE n.id=?2 AND ${v.sql}`).get(...v.params, noteId(f.id)) as Note | null;
    // An author re-reading their own note is not a use.
    if (row && row.author !== peer) db.query("UPDATE notes SET uses=uses+1 WHERE id=?").run(row.id), row.uses++;
    return row;
  }).immediate();
  if (!n) return reply(ctx, peer, f.ref, notFound());
  if (f.structured) {
    let meta: unknown = null;
    try { meta = n.meta ? JSON.parse(n.meta) : null; } catch {}
    // Only the derived tier leaves standing: counts and reasons are for the owner's views.
    return reply(ctx, peer, f.ref, { data: { note: { ...n, tags: splitTags(n.tags), meta, tier: tierOf(n, standing(db, [n.id], ctx.now()).get(n.id)) } } });
  }
  const legacy: Record<string, unknown> = {};
  for (const c of LEGACY_COLS.split(",")) legacy[c] = n[c as keyof Note];
  reply(ctx, peer, f.ref, { data: { note: { ...legacy, body: renderRecord(n), tags: splitTags(n.tags) } } });
};

// ---- batched publishing: one staged batch per peer, bound to the approval card (R27) ----

const STAGES_PER_HOUR = 10;
// ponytail: in-memory, resets on restart; persist if abused.
export const stageLog = new Map<string, number[]>();
const at = (i: number, f: Fail): Fail => ({ error: f.error, detail: `records[${i}].${f.detail}` });

// Checks in order, cheapest first: stages per hour, record count, every record's shape and sizes, every record's secret
// scan, then the visibility ceiling and parent visibility. The first failure fails the whole batch.
const note_stage: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_stage" }>;
  const { db } = ctx;
  const t = ctx.now();
  const log = (stageLog.get(peer) ?? []).filter((x) => x > t - 3_600_000);
  stageLog.set(peer, log);
  if (log.length >= STAGES_PER_HOUR) return reply(ctx, peer, f.ref, fail("rate_limited", `${STAGES_PER_HOUR} batches per hour`));
  if (f.records.length < 1 || f.records.length > MAX_BATCH) return reply(ctx, peer, f.ref, fail("too_large", `a batch has 1 to ${MAX_BATCH} records`));
  // Only the record's own fields are kept, so extra tier, lineage, version or rejected_at keys never reach the store (R30).
  const recs = f.records.map((r) => pickNote(r));
  const err = (() => {
    for (const [i, r] of recs.entries()) { const e = checkShape(r, { versioned: r.parent !== undefined }); if (e) return at(i, e); }
    for (const [i, r] of recs.entries()) { const e = scanRecord(r); if (e) return at(i, e); }
    for (const [i, r] of recs.entries()) { const e = ceiling(db, peer, r) ?? parentErr(db, peer, r); if (e) return at(i, e); }
    return null;
  })();
  if (err) return reply(ctx, peer, f.ref, err);
  for (const r of recs) {
    r.visibility ??= "linked";
    if (r.kind === "component") r.domain ??= "frontend";
  }
  // The record a parent names, as the owner will see it on the card (it is visible to this peer: checked above).
  const parents = recs.map((r) => r.parent === undefined ? null
    : db.query("SELECT id, title, author, slot FROM notes WHERE id=?").get(noteId(r.parent)) as ParentInfo | null);
  const listing = batchListing(recs, parents);
  const id = crypto.getRandomValues(new Uint8Array(16)).toBase64({ alphabet: "base64url", omitPadding: true });
  db.query(`INSERT INTO staged(peer,id,records,created_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(peer)
    DO UPDATE SET id=excluded.id, records=excluded.records, created_at=excluded.created_at, expires_at=excluded.expires_at`)
    .run(peer, id, JSON.stringify({ records: recs, listing }), t, t + APPROVAL_TTL_MS);
  stageLog.set(peer, [...log, t]); // only an accepted stage counts, so fixing a refused batch never locks a session out
  reply(ctx, peer, f.ref, { data: { batch: id, count: recs.length, summary: listing } });
};
const parentErr = (db: Db, peer: string, r: NoteIn): Fail | null => { const l = parentLine(db, peer, r); return "error" in l ? l : null; };

// Publishes the peer's only staged batch, and only when the batch id and the listing are the ones the owner was shown.
const note_commit: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_commit" }>;
  const { db } = ctx;
  const out = db.transaction((): Fail | number[] => {
    const row = db.query("SELECT id, records, expires_at FROM staged WHERE peer=?").get(peer) as { id: string; records: string; expires_at: number } | null;
    if (!row || row.expires_at < ctx.now() || row.id !== f.batch) return fail("not_found", "no such batch");
    const { records: recs, listing } = JSON.parse(row.records) as { records: NoteFields[]; listing: string };
    if (f.summary !== listing) return fail("bad_frame", "the summary does not match the staged batch; stage again");
    const lines: Line[] = [];
    for (const [i, r] of recs.entries()) {
      const e = ceiling(db, peer, r);
      if (e) return at(i, e);
      const l = parentLine(db, peer, r);
      if ("error" in l) return at(i, l);
      lines.push(l);
    }
    const lim = limited(ctx, peer, true, recs.length, recs);
    if (lim) return lim;
    const ids = recs.map((r, i) => insert(ctx, peer, r, lines[i]!));
    db.query("DELETE FROM staged WHERE peer=?").run(peer);
    return ids;
  }).immediate();
  reply(ctx, peer, f.ref, Array.isArray(out) ? { data: { ids: out } } : out);
};

export const noteHandlers = { note_publish, note_supersede, note_search, note_get, note_stage, note_commit };

// Only call for an authenticated, active peer: visibility is checked here, identity and revocation are not.
// Practice notes for a session start: most shared tags first, then most used; superseded ones never.
export function recall(db: Db, peer: string, tags: string[], limit = 10): { id: number; title: string }[] {
  const v = visibleTo(db, peer);
  return db.query(`SELECT n.id, n.title FROM notes n WHERE n.kind='practice' AND n.superseded_by IS NULL AND ${v.sql}
    ORDER BY (SELECT count(*) FROM json_each(?2) j WHERE instr(' '||n.tags||' ', ' '||j.value||' ')>0) DESC, n.uses DESC, n.id DESC
    LIMIT ?3`).all(...v.params, JSON.stringify(tags), limit) as { id: number; title: string }[];
}
