import { findSecret } from "../../protocol/secrets";
import { MAX_DETAIL, MAX_TAGS, isPlaybookKind, type ClientFrame, type Outcome } from "../../protocol/frames";
import type { Db } from "./db";
import type { Handler } from "./server";
import { badTags, noteId, notFound, reply, visibleTo } from "./notes";
import { flat } from "./approvals";

/** Every notes column. meta is the stored JSON text; tier NULL is a candidate (only commands.ts writes tier, R30). */
export type NoteRow = {
  id: number; author: string; project: string; kind: string; title: string; body: string; tags: string; visibility: string;
  supersedes: number | null; superseded_by: number | null; uses: number; created_at: number; updated_at: number;
  domain: string | null; slot: string | null; meta: string | null; tier: string | null; parent: number | null;
  lineage: number | null; version: number | null; why_better: string | null; evidence: string | null; rejected_at: number | null;
};

export type Tier = "standard" | "deprecated" | "recommended" | "candidate";
/** recommended is derived from signals at read time and never stored (Task 4 passes the standing in). */
export function tierOf(row: { tier: string | null }, s?: { recommended: boolean }): Tier {
  if (row.tier === "standard" || row.tier === "deprecated") return row.tier;
  return s?.recommended ? "recommended" : "candidate";
}

// key: value, nested values indented two spaces; list items are keyed [0], [1], ...; multi-line strings continue indented.
function lines(key: string, v: unknown, depth: number): string[] {
  const pad = "  ".repeat(depth);
  if (v === null || typeof v !== "object") {
    const [first, ...rest] = String(v).split("\n");
    return [`${pad}${key}: ${first}`, ...rest.map((l) => `${pad}  ${l}`)];
  }
  const entries = Array.isArray(v) ? v.map((x, i) => [`[${i}]`, x] as const) : Object.entries(v);
  return [`${pad}${key}:`, ...entries.flatMap(([k, x]) => lines(k, x, depth + 1))];
}

/** The body, then the structured fields as text: what a 0.4 plugin (which never gets raw meta) shows. Old kinds: the body. */
export function renderRecord(n: NoteRow): string {
  if (!isPlaybookKind(n.kind)) return n.body;
  let meta: Record<string, unknown> = {};
  try { meta = n.meta ? JSON.parse(n.meta) : {}; } catch {}
  const out = Object.entries(meta).flatMap(([k, v]) => lines(k, v, 0));
  for (const k of ["domain", "slot", "why_better", "evidence"] as const) if (n[k] !== null) out.push(...lines(k, n[k], 0));
  return `${n.body}\n\n---\n${out.join("\n")}`;
}

// ---- signals and the transparent score ----

/** Score constants, documented in the plan's Shared definitions and pinned by tests. */
export const SCORE = { POS: { adopted: 1, worked: 1, modified: 0.5 }, NEG: { rejected: 1, failed: 1 }, HALF_LIFE_DAYS: 90,
  FAIL_PENALTY: 0.5, USE_WEIGHT: 0.01, USE_CAP: 50, FRESH_BONUS: 0.5, FRESH_DAYS: 90,
  RECOMMEND_MIN_PROJECTS: 2, RECOMMEND_MIN_SCORE: 1.0, STALE_DAYS: 180 } as const;
const DAY = 86_400_000;
export const OUTCOMES_PER_HOUR = 30;

export type OutcomeRow = { outcome: Outcome; project: string; at: number };
export type Standing = { score: number; projects: number; recommended: boolean; counts: Record<Outcome, number>; reasons: string[]; lastPositiveAt: number | null };

const metaObj = (meta: unknown): Record<string, unknown> | null => {
  if (typeof meta === "string") { try { meta = JSON.parse(meta); } catch { return null; } }
  return typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : null;
};
const lastVerified = (meta: unknown): number | null => {
  const v = metaObj(meta)?.last_verified;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** w = 0.5^(age/half-life); p = sum POS*w, n = sum NEG*w; B = sum over projects with a positive outcome of that project's
 * largest w; score = B*(p+1)/(p+n+2) - FAIL_PENALTY*n + USE_WEIGHT*min(uses, USE_CAP) + tool-choice freshness. Outcomes
 * after asOf are ignored. */
export function scoreOf(o: OutcomeRow[], uses: number, kind: string, meta: unknown, asOf: number): { score: number; projects: number } {
  let p = 0, n = 0;
  const best = new Map<string, number>();
  for (const x of o) {
    if (x.at > asOf) continue;
    const w = 0.5 ** ((asOf - x.at) / DAY / SCORE.HALF_LIFE_DAYS);
    const pos = (SCORE.POS as Record<string, number>)[x.outcome] ?? 0, neg = (SCORE.NEG as Record<string, number>)[x.outcome] ?? 0;
    p += pos * w;
    n += neg * w;
    if (pos > 0) best.set(x.project, Math.max(best.get(x.project) ?? 0, w));
  }
  const B = [...best.values()].reduce((a, b) => a + b, 0);
  const lv = kind === "tool-choice" ? lastVerified(meta) : null;
  const age = lv === null ? null : (asOf - lv) / DAY;
  const fresh = age !== null && age >= -1 && age <= SCORE.FRESH_DAYS ? SCORE.FRESH_BONUS : 0; // -1: a date a day ahead (time zones)
  return { score: (B * (p + 1)) / (p + n + 2) - SCORE.FAIL_PENALTY * n + SCORE.USE_WEIGHT * Math.min(uses, SCORE.USE_CAP) + fresh, projects: best.size };
}

/** Score and derived tier per id, from outcomes created by asOf. Outcomes from the author's project or from revoked peers
 * never count. recommended also needs a live, unrejected candidate (tier NULL). reasons (latest 3 non-empty details) and
 * counts are for the owner's views only: never send them to a peer. */
export function standing(db: Db, ids: number[], now: number, asOf = now): Map<number, Standing> {
  const json = JSON.stringify(ids);
  const notes = db.query("SELECT id, kind, meta, uses, tier, rejected_at, superseded_by FROM notes WHERE id IN (SELECT value FROM json_each(?))").all(json) as
    Pick<NoteRow, "id" | "kind" | "meta" | "uses" | "tier" | "rejected_at" | "superseded_by">[];
  const outs = db.query(`SELECT o.note_id id, o.outcome, o.project, o.detail, o.created_at at FROM outcomes o
    JOIN notes n ON n.id=o.note_id JOIN peers p ON p.name=o.peer AND p.revoked_at IS NULL
    WHERE o.note_id IN (SELECT value FROM json_each(?1)) AND o.created_at<=?2 AND o.project IS NOT n.project AND o.peer IS NOT n.author
    ORDER BY o.created_at DESC, o.rowid DESC`).all(json, asOf) as (OutcomeRow & { id: number; detail: string | null })[];
  const by = new Map<number, typeof outs>();
  for (const x of outs) by.set(x.id, [...(by.get(x.id) ?? []), x]);
  const out = new Map<number, Standing>();
  for (const r of notes) {
    const o = by.get(r.id) ?? [];
    const { score, projects } = scoreOf(o, r.uses ?? 0, r.kind, r.meta, asOf);
    const counts = { adopted: 0, modified: 0, rejected: 0, worked: 0, failed: 0 } as Record<Outcome, number>;
    for (const x of o) counts[x.outcome]++;
    const pos = o.filter((x) => x.outcome in SCORE.POS);
    out.set(r.id, {
      score, projects, counts,
      recommended: r.tier === null && r.rejected_at === null && r.superseded_by === null
        && projects >= SCORE.RECOMMEND_MIN_PROJECTS && score >= SCORE.RECOMMEND_MIN_SCORE,
      reasons: o.filter((x) => x.detail?.trim()).slice(0, 3).map((x) => x.detail!),
      lastPositiveAt: pos.length ? pos[0]!.at : null,
    });
  }
  return out;
}

/** Stale: a standard with neither an update nor a positive outcome for STALE_DAYS, or a tool-choice not verified for that long. */
export function isStale(row: Pick<NoteRow, "kind" | "tier" | "updated_at" | "meta">, lastPositiveAt: number | null, now: number): boolean {
  const old = (t: number) => now - t > SCORE.STALE_DAYS * DAY;
  const lv = row.kind === "tool-choice" ? lastVerified(row.meta) : null;
  if (lv !== null && old(lv)) return true;
  return row.tier === "standard" && old(Math.max(row.updated_at ?? 0, lastPositiveAt ?? 0));
}

// ---- peer handlers ----

const TAGS_DETAIL = "tags must match ^[a-z0-9][a-z0-9-]{0,31}$";
const tagFilter = `NOT EXISTS(SELECT 1 FROM json_each(?3) j WHERE instr(' '||n.tags||' ', ' '||j.value||' ')=0)`;

// Checks in order: reason, length, secret scan (all before any lookup), visibility, author's project, hourly rate.
const note_outcome: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_outcome" }>;
  const r = (x: Parameters<typeof reply>[3]) => reply(ctx, peer, f.ref, x);
  const detail = f.detail ?? "";
  if ((f.outcome === "modified" || f.outcome === "rejected") && !detail.trim()) return r({ error: "bad_frame", detail: "modified and rejected need a reason (detail)" });
  if ([...detail].length > MAX_DETAIL) return r({ error: "too_large", detail: `detail exceeds ${MAX_DETAIL} characters` });
  const s = findSecret(detail);
  if (s) return r({ error: "secret_detected", detail: `detail line ${s.line}: ${s.kind}; remove or shorten that line` });
  const { db } = ctx;
  const out = db.transaction(() => {
    const v = visibleTo(db, peer);
    const n = db.query(`SELECT n.id, n.author, n.project, n.kind FROM notes n WHERE n.id=?2 AND ${v.sql}`).get(...v.params, noteId(f.id)) as
      Pick<NoteRow, "id" | "author" | "project" | "kind"> | null;
    if (!n) return notFound();
    if (!isPlaybookKind(n.kind)) return { error: "bad_frame" as const, detail: "outcomes are only for decision, component, design-tokens, pattern and tool-choice records" };
    const project = peer.split("@")[0]!;
    if (project === (n.project ?? n.author.split("@")[0])) return { error: "forbidden" as const, detail: "outcomes on your own project's records do not count" };
    const t = ctx.now();
    // A re-vote updates a row without adding one, so the hourly count alone would not bound writes.
    if (db.query("SELECT 1 FROM outcomes WHERE note_id=? AND peer=? AND created_at>?").get(n.id, peer, t - 60_000))
      return { error: "rate_limited" as const, detail: "one outcome per record per minute" };
    if ((db.query("SELECT count(*) c FROM outcomes WHERE peer=? AND created_at>?").get(peer, t - 3_600_000) as { c: number }).c >= OUTCOMES_PER_HOUR)
      return { error: "rate_limited" as const, detail: `${OUTCOMES_PER_HOUR} outcomes per hour` };
    db.query(`INSERT INTO outcomes(note_id,peer,project,outcome,detail,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(note_id,peer)
      DO UPDATE SET outcome=excluded.outcome, detail=excluded.detail, project=excluded.project, created_at=excluded.created_at`)
      .run(n.id, peer, project, f.outcome, detail || null, t);
    return { data: { id: n.id, outcome: f.outcome } };
  }).immediate();
  r(out);
};

const ITEM = (n: NoteRow, tier: string) => ({ id: n.id, slot: n.slot, kind: n.kind, title: n.title, tier, author: n.author, version: n.version, updated_at: n.updated_at });

// Visible standards; with include_recommended, also recommended records in slots that hold no standard anywhere on the hub
// (that check is deliberately unscoped: a slot whose standard the caller cannot see is still taken). Detail never leaves.
const note_standards: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_standards" }>;
  const tags = f.tags ?? [];
  if (tags.length > MAX_TAGS) return reply(ctx, peer, f.ref, { error: "bad_frame", detail: `at most ${MAX_TAGS} tags` });
  if (badTags(tags) !== undefined) return reply(ctx, peer, f.ref, { error: "bad_frame", detail: TAGS_DETAIL });
  const { db } = ctx;
  const v = visibleTo(db, peer);
  const where = `${v.sql} AND n.superseded_by IS NULL AND (?2 IS NULL OR n.domain=?2) AND ${tagFilter}`;
  const p = [...v.params, f.domain ?? null, JSON.stringify(tags)];
  const items = (db.query(`SELECT n.* FROM notes n WHERE n.tier='standard' AND ${where} ORDER BY n.slot, n.id LIMIT 50`).all(...p) as NoteRow[])
    .map((n) => ITEM(n, "standard"));
  if (f.include_recommended && items.length < 50) {
    // ponytail: scores the newest 1000 candidates per call; precompute if a hub ever holds far more.
    const cands = db.query(`SELECT n.id, n.slot, n.kind, n.title, n.author, n.version, n.updated_at FROM notes n WHERE n.tier IS NULL AND n.rejected_at IS NULL AND n.slot IS NOT NULL AND ${where}
      AND NOT EXISTS(SELECT 1 FROM notes s WHERE s.slot=n.slot AND s.tier='standard') ORDER BY n.id DESC LIMIT 1000`).all(...p) as NoteRow[];
    const st = standing(db, cands.map((n) => n.id), ctx.now());
    items.push(...cands.filter((n) => st.get(n.id)?.recommended).sort((a, b) => st.get(b.id)!.score - st.get(a.id)!.score)
      .slice(0, 50 - items.length).map((n) => ITEM(n, "recommended, not approved")));
  }
  reply(ctx, peer, f.ref, { data: { items } });
};

// Slots over visible, live, unrejected, undeprecated records: the slot's standard (if visible) and how many records use it.
const note_slots: Handler = (ctx, peer, frame) => {
  const f = frame as Extract<ClientFrame, { t: "note_slots" }>;
  const v = visibleTo(ctx.db, peer);
  const slots = ctx.db.query(`SELECT n.slot, max(CASE WHEN n.tier='standard' THEN n.id END) standard, count(*) records FROM notes n
    WHERE n.slot IS NOT NULL AND n.superseded_by IS NULL AND n.rejected_at IS NULL AND n.tier IS NOT 'deprecated' AND (?2 IS NULL OR n.domain=?2) AND ${v.sql}
    GROUP BY n.slot ORDER BY standard IS NULL, records DESC, n.slot LIMIT 100`).all(...v.params, f.domain ?? null);
  reply(ctx, peer, f.ref, { data: { slots } });
};

export const playbookHandlers = { note_outcome, note_standards, note_slots };

// Only call for an authenticated, active peer. Standards for a session start: titles and ids only, most shared tags first.
export function recallStandards(db: Db, peer: string, tags: string[], limit = 10): { id: number; slot: string; title: string }[] {
  const v = visibleTo(db, peer);
  return db.query(`SELECT n.id, n.slot, n.title FROM notes n WHERE n.tier='standard' AND n.superseded_by IS NULL AND ${v.sql}
    ORDER BY (SELECT count(*) FROM json_each(?2) j WHERE instr(' '||n.tags||' ', ' '||j.value||' ')>0) DESC, n.uses DESC, n.id DESC
    LIMIT ?3`).all(...v.params, JSON.stringify(tags), limit) as { id: number; slot: string; title: string }[];
}

// ---- owner views: diff and digest ----

// ponytail: the LCS table is capped at this many cells; past it the changed middle shows as all removed, then all added.
const DIFF_CELLS = 4_000_000;

/** LCS line diff: "- " removed, "+ " added, "  " kept; kept runs over 4 lines collapse to "  …"; capped at max chars. */
export function lineDiff(a: string, b: string, max = 3500): string {
  const x = a.split("\n"), y = b.split("\n");
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const xs = x.slice(pre, x.length - suf), ys = y.slice(pre, y.length - suf);
  const ops: [string, string][] = x.slice(0, pre).map((l) => ["  ", l]);
  const n = xs.length, m = ys.length;
  if (n * m > DIFF_CELLS) {
    ops.push(...xs.map((l) => ["- ", l] as [string, string]), ...ys.map((l) => ["+ ", l] as [string, string]));
  } else {
    // L[i][j]: LCS length of xs[i..] and ys[j..], flattened.
    const L = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        L[i * (m + 1) + j] = xs[i] === ys[j] ? L[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(L[(i + 1) * (m + 1) + j]!, L[i * (m + 1) + j + 1]!);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && xs[i] === ys[j]) { ops.push(["  ", xs[i]!]); i++; j++; }
      else if (j >= m || (i < n && L[(i + 1) * (m + 1) + j]! >= L[i * (m + 1) + j + 1]!)) ops.push(["- ", xs[i++]!]);
      else ops.push(["+ ", ys[j++]!]);
    }
  }
  ops.push(...x.slice(x.length - suf).map((l) => ["  ", l] as [string, string]));
  const out: string[] = [];
  for (let k = 0; k < ops.length;) {
    let e = k;
    while (e < ops.length && ops[e]![0] === "  ") e++;
    if (e - k > 4) { out.push("  \u2026"); k = e; continue; }
    if (e === k) e++; // a change line
    for (; k < e; k++) out.push(ops[k]![0] + ops[k]![1]);
  }
  let text = out.join("\n");
  if (text.length > max) {
    const end = "\u2026[diff truncated]";
    const cut = text.slice(0, max - end.length - 1);
    text = cut.slice(0, Math.max(0, cut.lastIndexOf("\n"))) + "\n" + end;
  }
  return text;
}

const SECTION_MAX = 10;
const line = (n: NoteRow) => `#${n.id} [${n.kind}] ${n.slot ?? "no slot"}: ${flat(n.title, 80)}`;

/** The weekly digest: new candidates, risers, stale standards, failed outcomes. null when every section is empty. */
export function digest(db: Db, since: number, now: number): string | null {
  const live = "tier IS NULL AND rejected_at IS NULL AND superseded_by IS NULL AND kind IN ('decision','component','design-tokens','pattern','tool-choice')";
  const newer = db.query(`SELECT * FROM notes WHERE ${live} AND created_at>? ORDER BY id DESC LIMIT ?`).all(since, SECTION_MAX) as NoteRow[];
  // Risers are approximate: an outcome upsert keeps only each peer's latest outcome, so the state at `since` is a replay of
  // today's rows, not a snapshot. Candidates with an outcome since then are the only ones that can have risen.
  const touched = db.query(`SELECT * FROM notes WHERE ${live} AND id IN (SELECT note_id FROM outcomes WHERE created_at>?)`).all(since) as NoteRow[];
  const ids = touched.map((n) => n.id);
  const nowS = standing(db, ids, now), thenS = standing(db, ids, now, since);
  const risers = touched.filter((n) => nowS.get(n.id)!.recommended && !thenS.get(n.id)!.recommended)
    .sort((a, b) => nowS.get(b.id)!.score - nowS.get(a.id)!.score).slice(0, SECTION_MAX);
  const stds = db.query("SELECT * FROM notes WHERE tier='standard' ORDER BY slot").all() as NoteRow[];
  const stdS = standing(db, stds.map((n) => n.id), now);
  const stale = stds.filter((n) => isStale(n, stdS.get(n.id)?.lastPositiveAt ?? null, now)).slice(0, SECTION_MAX);
  const failed = db.query("SELECT note_id, project, detail FROM outcomes WHERE outcome='failed' AND created_at>? ORDER BY created_at DESC LIMIT ?")
    .all(since, SECTION_MAX) as { note_id: number; project: string; detail: string | null }[];
  const sections: [string, string[]][] = [
    ["New candidates", newer.map((n) => `${line(n)} \u00B7 by ${flat(n.author, 63)}`)],
    ["Risers", risers.map((n) => `${line(n)} \u00B7 score ${nowS.get(n.id)!.score.toFixed(2)}`)],
    ["Stale standards", stale.map(line)],
    ["Failed outcomes", failed.map((o) => `#${o.note_id} ${flat(o.project, 63)}: ${flat(o.detail ?? "", 100)}`)],
  ];
  const parts = sections.filter(([, l]) => l.length).map(([h, l]) => `${h}\n${l.join("\n")}`);
  return parts.length ? `\u{1F4C8} crosstalk weekly digest\n\n${parts.join("\n\n")}` : null;
}
