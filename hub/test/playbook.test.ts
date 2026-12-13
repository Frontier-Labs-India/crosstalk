import { test, expect, afterEach, describe } from "bun:test";
import { openDb } from "../src/db";
import { enroll, newInvite, link, revoke } from "../src/auth";
import { startHub } from "../src/server";
import { scoreOf, standing, isStale, recallStandards, SCORE, type NoteRow, type OutcomeRow } from "../src/playbook";

const now = 1_700_000_000_000, day = 86_400_000;
const o = (outcome: OutcomeRow["outcome"], project: string, at = now): OutcomeRow => ({ outcome, project, at });
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);

describe("scores", () => {
  test("two projects adopted now -> score 1.5, projects 2", () => {
    expect(scoreOf([o("adopted", "a"), o("adopted", "b")], 0, "decision", null, now)).toEqual({ score: 1.5, projects: 2 });
  });
  test("one project through two peers -> projects 1, score 0.75", () => {
    expect(scoreOf([o("adopted", "a"), o("adopted", "a")], 0, "decision", null, now)).toEqual({ score: 0.75, projects: 1 });
  });
  test("implicit uses alone cap at 0.5 and never recommend", () => {
    expect(scoreOf([], 10_000, "decision", null, now)).toEqual({ score: SCORE.USE_WEIGHT * SCORE.USE_CAP, projects: 0 });
    expect(SCORE.USE_WEIGHT * SCORE.USE_CAP).toBe(0.5);
  });
  test("failures pull down", () => {
    const r = scoreOf([o("adopted", "a"), o("adopted", "b"), o("failed", "c"), o("failed", "d")], 0, "decision", null, now);
    expect(r.score).toBeCloseTo(0);
    expect(r.projects).toBe(2);
  });
  test("decay", () => {
    expect(scoreOf([o("adopted", "a", now - 90 * day), o("adopted", "b", now - 90 * day)], 0, "decision", null, now).score).toBeCloseTo(2 / 3);
  });
  test("modified counts half", () => {
    expect(scoreOf([o("modified", "a"), o("modified", "b")], 0, "decision", null, now).score).toBeCloseTo(4 / 3);
  });
  test("tool-choice freshness", () => {
    const two = [o("adopted", "a"), o("adopted", "b")];
    expect(scoreOf(two, 0, "tool-choice", { last_verified: ymd(now - 30 * day) }, now).score).toBeCloseTo(2.0);
    expect(scoreOf(two, 0, "tool-choice", { last_verified: ymd(now - 91 * day) }, now).score).toBeCloseTo(1.5);
    expect(scoreOf(two, 0, "decision", { last_verified: ymd(now - 30 * day) }, now).score).toBeCloseTo(1.5); // only tool-choice
  });
  test("asOf replays the past", () => {
    const past = [o("adopted", "a", now - day)];
    expect(scoreOf([...past, o("adopted", "b", now + day)], 0, "decision", null, now)).toEqual(scoreOf(past, 0, "decision", null, now));
    expect(scoreOf(past, 0, "decision", null, now).projects).toBe(1);
  });
  test("isStale", () => {
    const row = (x: Partial<NoteRow>) => ({ kind: "decision", tier: "standard", updated_at: now - 181 * day, meta: null, ...x }) as NoteRow;
    expect(isStale(row({}), null, now)).toBe(true);
    expect(isStale(row({}), now - 10 * day, now)).toBe(false);
    expect(isStale(row({ updated_at: now - 10 * day }), null, now)).toBe(false);
    const t = Date.parse("2026-12-13");
    expect(isStale(row({ kind: "tool-choice", updated_at: t, meta: JSON.stringify({ last_verified: "2026-06-01" }) }), t, t)).toBe(true);
    expect(isStale(row({ kind: "tool-choice", updated_at: t, meta: JSON.stringify({ last_verified: "2026-12-01" }) }), t, t)).toBe(false);
  });
});

// ---- over the WebSocket ----
const db = openDb(":memory:");
const hub = startHub({ db, port: 0 });
const tokens: Record<string, string> = {};
for (const n of ["alice@vm1", "alice@vm2", "bob", "carol", "dave"]) tokens[n] = (enroll(db, newInvite(db, Date.now()), n, Date.now()) as any).token;
link(db, "alice@vm1", "bob");
link(db, "alice@vm1", "dave");
link(db, "alice@vm2", "alice@vm1");
link(db, "carol", "dave");

const open: WebSocket[] = [];
afterEach(() => {
  for (const w of open.splice(0)) w.close();
  db.run("DELETE FROM notes");
  db.run("DELETE FROM outcomes");
  db.run("UPDATE peers SET max_visibility='linked'");
});
let n = 0;
async function connect(name: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/v1/ws`, { headers: { Authorization: `Bearer ${tokens[name]}` } } as any);
  open.push(ws);
  const waiting = new Map<string, (r: any) => void>();
  ws.onmessage = (e) => { const f = JSON.parse(String(e.data)); waiting.get(f.ref)?.(f); };
  await new Promise((r) => { ws.onopen = r; });
  return (f: any) => new Promise<any>((res) => {
    const ref = `r${n++}`;
    waiting.set(ref, res);
    ws.send(JSON.stringify({ v: 1, ref, ...f }));
  });
}

const A = "frontend/design-tokens/primary", B = "frontend/button/primary";
// Raw-SQL rows: the owner's tier and hub-side columns cannot come from a peer frame.
function seed(author: string, x: { kind?: string; slot?: string | null; domain?: string; tier?: string | null; visibility?: string; tags?: string; title?: string; created_at?: number; updated_at?: number } = {}): number {
  const t = Date.now();
  const id = Number(db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at,domain,slot,meta,tier,version)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(author, author.split("@")[0]!, x.kind ?? "design-tokens", x.title ?? "tokens", "b", x.tags ?? "",
    x.visibility ?? "all", x.created_at ?? t, x.updated_at ?? t, x.domain ?? "frontend", x.slot === undefined ? A : x.slot, null, x.tier ?? null).lastInsertRowid);
  db.run("UPDATE notes SET lineage=id WHERE id=?", [id]);
  return id;
}
const vote = (id: number, peer: string, outcome = "adopted", at = Date.now()) =>
  db.run("INSERT INTO outcomes(note_id,peer,project,outcome,detail,created_at) VALUES(?,?,?,?,?,?)", [id, peer, peer.split("@")[0]!, outcome, "", at]);
const rows = (id: number) => db.query("SELECT peer, outcome, detail FROM outcomes WHERE note_id=?").all(id);

test("outcome stored once per peer, latest wins", async () => {
  const b = await connect("bob");
  const id = seed("alice@vm1", { visibility: "linked" });
  expect(await b({ t: "note_outcome", id: String(id), outcome: "adopted" })).toMatchObject({ ok: true, data: { id, outcome: "adopted" } });
  // a re-vote within a minute is refused (each write is a BEGIN IMMEDIATE through a pre-allowed tool)
  expect(await b({ t: "note_outcome", id: String(id), outcome: "worked" })).toMatchObject({ ok: false, error: "rate_limited", detail: "one outcome per record per minute" });
  db.run("UPDATE outcomes SET created_at=created_at-60001");
  expect(await b({ t: "note_outcome", id: String(id), outcome: "failed", detail: "broke the build" })).toMatchObject({ ok: true, data: { id, outcome: "failed" } });
  expect(rows(id)).toEqual([{ peer: "bob", outcome: "failed", detail: "broke the build" }]);
});

test("outcomes are only for playbook records; invisible ones stay not_found", async () => {
  const b = await connect("bob");
  const l = seed("alice@vm1", { kind: "learning", slot: null, visibility: "linked" });
  expect(await b({ t: "note_outcome", id: String(l), outcome: "adopted" }))
    .toMatchObject({ ok: false, error: "bad_frame", detail: "outcomes are only for decision, component, design-tokens, pattern and tool-choice records" });
  const hidden = seed("carol", { kind: "learning", slot: null, visibility: "linked" });
  expect((await b({ t: "note_outcome", id: String(hidden), outcome: "adopted" })).error).toBe("not_found");
  expect(rows(l)).toEqual([]);
});

test("more than 10 tags is refused by get_standards and search", async () => {
  const b = await connect("bob");
  const tags = Array.from({ length: 11 }, (_, i) => `t${i}`);
  expect(await b({ t: "note_standards", tags })).toMatchObject({ ok: false, error: "bad_frame", detail: "at most 10 tags" });
  expect(await b({ t: "note_search", query: "x", tags })).toMatchObject({ ok: false, error: "bad_frame", detail: "at most 10 tags" });
});

test("standing never counts a raw outcome from the author's own project", () => {
  const id = seed("alice@vm1");
  db.run("INSERT INTO outcomes(note_id,peer,project,outcome,detail,created_at) VALUES(?,?,?,?,?,?)", [id, "alice@vm2", "alice", "adopted", "", Date.now()]);
  vote(id, "bob");
  expect(standing(db, [id], Date.now()).get(id)).toMatchObject({ projects: 1, counts: { adopted: 1 } });
});

test("outcome from the author's project is forbidden", async () => {
  const a2 = await connect("alice@vm2");
  const id = seed("alice@vm1", { visibility: "linked" });
  expect(await a2({ t: "note_outcome", id: String(id), outcome: "adopted" }))
    .toMatchObject({ ok: false, error: "forbidden", detail: "outcomes on your own project's records do not count" });
  expect(rows(id)).toEqual([]);
  expect(standing(db, [id], Date.now()).get(id)!.score).toBe(0);
});

test("outcome on an invisible record is not_found like a missing id", async () => {
  const c = await connect("carol");
  const id = seed("alice@vm1", { visibility: "linked" });
  const r = await c({ t: "note_outcome", id: String(id), outcome: "adopted" });
  expect(r).toMatchObject({ ok: false, error: "not_found", detail: "no such note" });
  const missing = await c({ t: "note_outcome", id: "999999", outcome: "adopted" });
  expect({ error: missing.error, detail: missing.detail }).toEqual({ error: r.error, detail: r.detail });
  expect(rows(id)).toEqual([]);
});

test("rejected without detail is refused; detail too long; detail secret", async () => {
  const b = await connect("bob");
  const id = seed("alice@vm1", { visibility: "linked" });
  for (const outcome of ["rejected", "modified"])
    expect(await b({ t: "note_outcome", id: String(id), outcome, detail: "  " }))
      .toMatchObject({ ok: false, error: "bad_frame", detail: "modified and rejected need a reason (detail)" });
  expect(await b({ t: "note_outcome", id: String(id), outcome: "rejected", detail: "x".repeat(501) }))
    .toMatchObject({ ok: false, error: "too_large", detail: "detail exceeds 500 characters" });
  expect((await b({ t: "note_outcome", id: String(id), outcome: "rejected", detail: "é".repeat(500) })).ok).toBe(true); // characters, not bytes
  expect(await b({ t: "note_outcome", id: String(id), outcome: "worked", detail: "AKIAABCDEFGHIJKLMNOP" }))
    .toMatchObject({ ok: false, error: "secret_detected", detail: "detail line 1: aws-access-key; remove or shorten that line" });
  // the frame checks run before the visibility check
  expect((await b({ t: "note_outcome", id: "999999", outcome: "rejected" })).error).toBe("bad_frame");
});

test("31st outcome in an hour is rate_limited", async () => {
  const b = await connect("bob");
  const ids = Array.from({ length: 31 }, () => seed("alice@vm1", { visibility: "linked", slot: null }));
  for (const id of ids.slice(0, 30)) expect((await b({ t: "note_outcome", id: String(id), outcome: "adopted" })).ok).toBe(true);
  expect(await b({ t: "note_outcome", id: String(ids[30]), outcome: "adopted" })).toMatchObject({ ok: false, error: "rate_limited", detail: "30 outcomes per hour" });
  expect(rows(ids[30]!)).toEqual([]);
  db.run("UPDATE outcomes SET created_at=created_at-3600001");
  expect((await b({ t: "note_outcome", id: String(ids[30]), outcome: "adopted" })).ok).toBe(true);
});

test("peer frames cannot set tier through an outcome; outcome detail is never returned to peers", async () => {
  const b = await connect("bob");
  const id = seed("alice@vm1", { visibility: "all", tier: "standard" });
  const r = await b({ t: "note_outcome", id: String(id), outcome: "modified", detail: "needed a dark variant", tier: "deprecated" });
  expect(r.data).toEqual({ id, outcome: "modified" });
  expect(db.query("SELECT tier FROM notes WHERE id=?").get(id)).toEqual({ tier: "standard" });
  const got = await b({ t: "note_get", id: String(id), structured: true });
  expect(JSON.stringify(got)).not.toContain("dark variant");
  const st = await b({ t: "note_standards" });
  expect(JSON.stringify(st)).not.toContain("dark variant");
});

test("structured note_get carries the recommended tier from standing", async () => {
  const b = await connect("bob");
  const id = seed("carol");
  vote(id, "bob"); vote(id, "dave");
  expect((await b({ t: "note_get", id: String(id), structured: true })).data.note.tier).toBe("recommended");
  db.run("UPDATE notes SET rejected_at=1 WHERE id=?", [id]); // a rejected record is never recommended
  expect((await b({ t: "note_get", id: String(id), structured: true })).data.note.tier).toBe("candidate");
});

test("get_standards excludes recommended unless asked", async () => {
  const b = await connect("bob");
  const std = seed("alice@vm1", { tier: "standard", title: "A standard" });
  const recA = seed("carol", { title: "A rec" });
  const recB = seed("carol", { slot: B, title: "B rec" });
  for (const id of [recA, recB]) { vote(id, "bob"); vote(id, "dave"); }
  const def = await b({ t: "note_standards" });
  expect(def.data.items).toEqual([{ id: std, slot: A, kind: "design-tokens", title: "A standard", tier: "standard", author: "alice@vm1", version: 1, updated_at: expect.any(Number) }]);
  const inc = await b({ t: "note_standards", include_recommended: true });
  expect(inc.data.items.map((x: any) => [x.id, x.tier])).toEqual([[std, "standard"], [recB, "recommended, not approved"]]);
  // the standard in slot A need not be visible to the caller: the slot is still taken
  db.run("UPDATE notes SET visibility='private' WHERE id=?", [std]);
  expect((await b({ t: "note_standards", include_recommended: true })).data.items.map((x: any) => x.id)).toEqual([recB]);
});

test("get_standards honours visibility, domain and tags", async () => {
  const b = await connect("bob");
  const hidden = seed("carol", { tier: "standard", visibility: "linked", slot: "frontend/a", tags: "x y" });
  const back = seed("carol", { tier: "standard", domain: "backend", slot: "backend/b", tags: "x" });
  const front = seed("carol", { tier: "standard", slot: "frontend/c", tags: "x y" });
  const deprecated = seed("carol", { tier: "deprecated", slot: "frontend/d", tags: "x y" });
  const ids = async (f: any) => (await b({ t: "note_standards", ...f })).data.items.map((x: any) => x.id).sort();
  expect(await ids({})).toEqual([back, front].sort());
  expect(await ids({ domain: "frontend" })).toEqual([front]);
  expect(await ids({ tags: ["x", "y"] })).toEqual([front]);
  expect(await ids({ tags: ["x"] })).toEqual([back, front].sort());
  expect((await b({ t: "note_standards", tags: ["Bad!"] })).error).toBe("bad_frame");
  for (const f of [{}, { domain: "frontend" }, { tags: ["x", "y"] }]) {
    const got = await ids(f);
    expect(got).not.toContain(hidden);
    expect(got).not.toContain(deprecated);
  }
});

test("invisible standards and recommended records stay hidden", async () => {
  const b = await connect("bob");
  const std = seed("carol", { tier: "standard", visibility: "linked" });
  seed("carol", { slot: A });
  expect((await b({ t: "note_slots" })).data.slots).toEqual([{ slot: A, standard: null, records: 1 }]);
  const rec = seed("carol", { slot: B, visibility: "linked" });
  vote(rec, "bob"); vote(rec, "dave");
  expect((await b({ t: "note_standards", include_recommended: true })).data.items).toEqual([]);
  expect(std).toBeGreaterThan(0);
});

test("get_slots lists visible slots, standards first", async () => {
  const b = await connect("bob");
  seed("carol", { slot: "frontend/z" }); seed("carol", { slot: "frontend/z" });
  const std = seed("carol", { slot: A, tier: "standard" });
  seed("carol", { slot: "frontend/hidden", visibility: "linked" });
  seed("carol", { slot: "backend/x", domain: "backend" });
  expect((await b({ t: "note_slots" })).data.slots).toEqual([
    { slot: A, standard: std, records: 1 }, { slot: "frontend/z", standard: null, records: 2 }, { slot: "backend/x", standard: null, records: 1 }]);
  expect((await b({ t: "note_slots", domain: "backend" })).data.slots).toEqual([{ slot: "backend/x", standard: null, records: 1 }]);
});

test("slot squatting through real publishes leaves the standard first", async () => {
  const META = { tokens: { colours: [{ name: "brand", value: "#123456", role: "primary" }], motion: { reduced_motion: "none" } } };
  const c = await connect("carol"), d = await connect("dave");
  db.run("UPDATE peers SET max_visibility='all' WHERE name='carol'");
  const std = seed("alice@vm1", { tier: "standard" });
  const pub = (slot: string) => c({ t: "note_publish", kind: "design-tokens", title: "squat", body: "b", tags: [], domain: "frontend", slot, meta: META, visibility: "all" });
  for (let i = 0; i < 12; i++) expect((await pub(`frontend/s${i}`)).ok).toBe(true);
  for (let i = 0; i < 3; i++) expect((await pub(A)).ok).toBe(true);
  expect(db.query("SELECT tier, superseded_by FROM notes WHERE id=?").get(std)).toEqual({ tier: "standard", superseded_by: null });
  const slots = (await d({ t: "note_slots" })).data.slots;
  expect(slots[0]).toEqual({ slot: A, standard: std, records: 4 });
  expect(slots).toHaveLength(13);
});

test("recallStandards: visible standards by shared tags", () => {
  const one = seed("carol", { tier: "standard", slot: "frontend/a", tags: "bun", title: "one" });
  const two = seed("carol", { tier: "standard", slot: "frontend/b", tags: "bun sqlite", title: "two" });
  seed("carol", { tier: "standard", slot: "frontend/c", tags: "bun", visibility: "linked" });
  seed("carol", { slot: "frontend/d", tags: "bun" });
  expect(recallStandards(db, "bob", ["bun", "sqlite"])).toEqual([{ id: two, slot: "frontend/b", title: "two" }, { id: one, slot: "frontend/a", title: "one" }]);
  expect(recallStandards(db, "bob", [], 1)).toHaveLength(1);
});

// Last: the revoke persists.
test("revoked peer's outcomes stop counting", () => {
  const id = seed("alice@vm1", { visibility: "linked" });
  vote(id, "bob"); vote(id, "dave");
  expect(standing(db, [id], Date.now()).get(id)).toMatchObject({ recommended: true, projects: 2 });
  revoke(db, "dave", Date.now());
  expect(standing(db, [id], Date.now()).get(id)).toMatchObject({ recommended: false, projects: 1 });
});
