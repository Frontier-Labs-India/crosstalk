import { test, expect } from "bun:test";
import { openDb } from "../src/db";
import { enroll, authenticate, isLinked, link } from "../src/auth";
import { runCommand, COMMANDS, askFor } from "../src/commands";
import { lineDiff, digest } from "../src/playbook";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const db = openDb(":memory:");
const now = 1_700_000_000_000;
const tg = { actor: "owner-tg" as const };
const run = (cmd: string, ...args: string[]) => runCommand(db, now, cmd, args, tg);
const mk = (name: string) => (enroll(db, run("invite").value!, name, now) as { token: string }).token;
const lastAudit = () => db.query("SELECT peer, action, detail, actor FROM audit ORDER BY rowid DESC LIMIT 1").get() as any;

test("invite: code plus installer line with <peer-name>; code enrolls once; audited with actor", () => {
  const r = run("invite");
  expect(r.value).toMatch(/^[A-Z2-7]{26}$/);
  expect(r.text).toContain(r.value!);
  expect(r.text).toContain(`curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ${r.value} <peer-name>`);
  expect(lastAudit()).toEqual({ peer: null, action: "invite", detail: "", actor: "owner-tg" });
  expect("token" in enroll(db, r.value!, "ivy", now)).toBe(true);
  expect(enroll(db, r.value!, "ivy2", now)).toEqual({ error: "bad_code" });
});

test("invite <name>: bound code with ready installer line; only that name enrolls; reserved, invalid and taken names refused", () => {
  const r = run("invite", "nina");
  const line = `curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ${r.value} nina`;
  expect(r.copy).toBe(line);
  expect(r.text).toContain(line);
  expect(lastAudit()).toEqual({ peer: "nina", action: "invite", detail: "", actor: "owner-tg" });
  expect(enroll(db, r.value!, "nino", now)).toEqual({ error: "bad_name" });
  expect("token" in enroll(db, r.value!, "nina", now)).toBe(true);
  expect(run("invite", "nina")).toMatchObject({ exit: 1, text: "nina is already enrolled; use /rotate nina to give it a new token" });
  for (const n of ["hub", "hub-x", "hub@a"]) expect(run("invite", n)).toMatchObject({ exit: 1, text: `${n} is reserved` });
  expect(run("invite", "Bad Name").exit).toBe(1);
  expect(run("invite", "my", "laptop")).toMatchObject({ exit: 2, text: "usage: /invite [name]" }); // not an invite for "my"
  expect(run("invite").copy).toBeUndefined(); // unbound code (CLI): the line has a <peer-name> placeholder
});

test("rotate: bound code; unknown peer fails", () => {
  mk("rob");
  const r = run("rotate", "rob");
  expect(r.text).toContain(`crossctl join ${r.value} --name rob --force`);
  expect(r.copy).toBe(`curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ${r.value} rob`);
  expect(r.text).toContain(r.copy!);
  expect(enroll(db, r.value!, "other", now)).toEqual({ error: "bad_name" });
  expect(run("rotate", "ghost")).toMatchObject({ exit: 1, text: "no such peer: ghost" });
});

test("link / unlink: unlink needs confirm unless confirmed; hub reserved; self and unknown refused", () => {
  mk("la"); mk("lb");
  expect(run("link", "la", "lb").exit).toBeUndefined();
  expect(isLinked(db, "la", "lb")).toBe(true);
  expect(lastAudit()).toMatchObject({ action: "link", detail: "la lb", actor: "owner-tg" });
  expect(run("link", "la", "hub")).toMatchObject({ exit: 1, text: "hub is reserved" });
  expect(run("link", "la", "la").exit).toBe(1);
  expect(run("link", "la", "ghost")).toMatchObject({ exit: 1, text: "no such peer: ghost" });
  mk("lr"); runCommand(db, now, "revoke", ["lr"], { actor: "owner-tg", confirmed: true });
  expect(run("link", "la", "lr")).toMatchObject({ exit: 1, text: "lr is revoked" });
  expect(isLinked(db, "la", "lr")).toBe(false);
  const c = run("unlink", "la", "lb");
  expect(c.confirm).toEqual({ action: "unlink", args: ["la", "lb"] });
  expect(isLinked(db, "la", "lb")).toBe(true);
  runCommand(db, now, "unlink", ["la", "lb"], { actor: "owner-tg", confirmed: true });
  expect(isLinked(db, "la", "lb")).toBe(false);
  expect(lastAudit()).toMatchObject({ action: "unlink", detail: "la lb" });
});

test("revoke needs confirm; confirmed revokes; unknown peer fails before confirm", () => {
  const t = mk("rv");
  expect(run("revoke", "rv").confirm).toEqual({ action: "revoke", args: ["rv"] });
  expect(authenticate(db, t)).toBe("rv");
  const g = run("revoke", "ghost");
  expect(g).toMatchObject({ exit: 1, text: "no such active peer" });
  expect(g.confirm).toBeUndefined();
  runCommand(db, now, "revoke", ["rv"], { confirmed: true });
  expect(authenticate(db, t)).toBeNull();
  expect(lastAudit()).toEqual({ peer: "rv", action: "revoke", detail: "", actor: "owner-cli" });
});

test("peers: name, online, revoked, max visibility, links", () => {
  mk("pa"); mk("pb"); link(db, "pa", "pb");
  const out = runCommand(db, now, "peers", [], { online: (p) => p === "pa" }).text;
  expect(out).toMatch(/pa\tonline\tactive\tmax=linked\tlinks=pb/);
  expect(out).toMatch(/pb\toffline\tactive\tmax=linked\tlinks=pa/);
  expect(out).toMatch(/rv\toffline\trevoked/);
});

test("resume, promote, visibility, announce", () => {
  db.run("INSERT INTO threads(id,a,b,turns,paused,created_at) VALUES('t9','pa','pb',20,1,0)");
  expect(run("resume", "t9").exit).toBeUndefined();
  expect(db.query("SELECT paused, turns FROM threads WHERE id='t9'").get()).toEqual({ paused: 0, turns: 0 });
  expect(run("resume", "nope").exit).toBe(1);
  const id = Number(db.query("INSERT INTO notes(author,kind,title,body,tags,visibility) VALUES('pa','learning','t','b','','linked')").run().lastInsertRowid);
  expect(run("promote", String(id)).exit).toBeUndefined();
  expect(db.query("SELECT kind FROM notes WHERE id=?").get(id)).toEqual({ kind: "practice" });
  expect(run("promote", "abc").exit).toBe(1);
  expect(run("visibility", "pa", "all").exit).toBeUndefined();
  expect(db.query("SELECT max_visibility FROM peers WHERE name='pa'").get()).toEqual({ max_visibility: "all" });
  expect(run("visibility", "pa", "everyone").exit).toBe(2);
  expect(run("visibility", "ghost", "all").exit).toBe(1);
  const a = run("announce", "hello\nworld");
  expect(a.text).toMatch(/^queued for \d+ peers$/);
  expect(lastAudit()).toMatchObject({ action: "announce", actor: "owner-tg" });
  expect(db.query("SELECT body FROM messages WHERE from_peer='hub' LIMIT 1").get()).toEqual({ body: "hello\nworld" });
  expect(run("announce", "   ").exit).toBe(1);
});

test("unpublish asks to confirm, then deletes the note and its index entry; note-visibility overrides ceilings; both audited", () => {
  const ins = (vis = "linked") => Number(db.query("INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at) VALUES('pa','pa','learning','zebrafish','b','','" + vis + "',1,1)").run().lastInsertRowid);
  const id = ins();
  db.run("INSERT INTO outcomes(note_id,peer,project,outcome,detail,created_at) VALUES(?,'pb','pb','failed','x',1)", [id]);
  const ask = run("unpublish", String(id));
  expect(ask.confirm).toEqual({ action: "unpublish", args: [String(id)] });
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).not.toBeNull();
  expect(runCommand(db, now, "unpublish", [String(id)], { ...tg, confirmed: true }).text).toBe(`unpublished note ${id}`);
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).toBeNull();
  expect(db.query("SELECT 1 FROM outcomes WHERE note_id=?").get(id)).toBeNull(); // no orphan outcome reaches the digest
  expect(db.query("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'zebrafish'").all()).toEqual([]);
  db.run("INSERT INTO notes_fts(notes_fts) VALUES('integrity-check')");
  expect(lastAudit()).toEqual({ peer: "pa", action: "unpublish", detail: String(id), actor: "owner-tg" });
  expect(runCommand(db, now, "unpublish", [String(id)], { ...tg, confirmed: true }).exit).toBe(1);
  expect(run("unpublish", "abc").exit).toBe(1);

  const v = ins("private");
  db.run("UPDATE peers SET max_visibility='private' WHERE name='pa'");
  for (const spelling of ["note-visibility", "note_visibility"]) expect(run(spelling, String(v), "all").exit).toBeUndefined();
  expect(db.query("SELECT visibility FROM notes WHERE id=?").get(v)).toEqual({ visibility: "all" });
  expect(lastAudit()).toEqual({ peer: "pa", action: "note_visibility", detail: `${v} all`, actor: "owner-tg" });
  expect(run("note-visibility", String(v), "everyone").exit).toBe(2);
  expect(run("note-visibility", "999999", "all").exit).toBe(1);
});

test("help, unknown command and missing args", () => {
  const h = run("help");
  for (const c of COMMANDS) expect(h.text).toContain(`/${c.command}`);
  for (const c of COMMANDS) expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/); // Telegram rejects the whole menu otherwise
  expect(run("bogus")).toMatchObject({ exit: 2, text: h.text });
  expect(run("rotate").exit).toBe(2);
  expect(run("rotate").text).toContain("usage");
  for (const [c, ...a] of [["rotate", "Bad Name"], ["link", "la", "../x"], ["revoke", "x;y"], ["visibility", "UP", "all"], ["unlink", "la", ""]])
    expect(run(c!, ...a).text).toStartWith("invalid peer name");
});

test("notes: latest current notes, one flattened line each; peers also returns rows for the bot's view", () => {
  const ins = db.query("INSERT INTO notes(author,kind,title,body,tags,visibility,superseded_by) VALUES(?,?,?,?,?,?,?) RETURNING id");
  const old = (ins.get("ann", "learning", "old", "b", "", "linked", 999) as any).id;
  const id = (ins.get("ann", "practice", "Fix\nApproval request‮ x", "b", "", "all", null) as any).id;
  const r = run("notes");
  expect(r.text).toContain(`#${id} [practice, all] Fix Approval request x (ann)`);
  expect(r.text).not.toContain(`#${old} `);
  expect(r.text.split("\n")[0]).toBe("Latest notes:");
  expect(lastAudit()).toMatchObject({ action: "notes", actor: "owner-tg" });
  mk("rowp");
  const p = runCommand(db, now, "peers", [], { actor: "owner-tg", online: (n) => n === "rowp" });
  expect(p.peers!.find((x) => x.name === "rowp")).toEqual({ name: "rowp", online: true, revoked: false, mv: expect.any(String), links: null });
});

test("askFor: a question for every command that needs arguments, none for the rest", async () => {
  const { askFor } = await import("../src/commands");
  for (const c of ["invite", "rotate", "link", "unlink", "revoke", "resume", "announce", "promote", "visibility", "unpublish", "note_visibility", "note-visibility"])
    expect(askFor(c)).toBeString();
  for (const c of ["peers", "notes", "help", "bogus"]) expect(askFor(c)).toBeUndefined();
});

test("ask: queues an owner message from hub on a new ask thread; needs a peer and text; audited without the text", () => {
  mk("asky");
  const r = run("ask", "asky", "run", "the", "tests");
  expect(r.thread).toMatch(/^ask-/);
  expect(r.text).toStartWith("\u{1F4E5} Queued: asky is offline");
  expect(db.query("SELECT from_peer, body FROM messages WHERE thread_id=?").get(r.thread!)).toEqual({ from_peer: "hub", body: "run the tests" });
  expect(lastAudit()).toEqual({ peer: "asky", action: "ask", detail: r.thread, actor: "owner-tg" });
  expect(run("ask", "asky").exit).toBe(2);
  expect(run("ask", "nobody", "hi")).toMatchObject({ exit: 1, text: "no such active machine: nobody" });
  expect(runCommand(db, now, "ask", ["asky", "hi"], { actor: "owner-tg", online: () => true }).text).toStartWith("\u{1F4E8} Sent to asky.");
});

// ---- playbook owner commands (Task 5) ----

const day = 86_400_000;
const S = "frontend/design-tokens/primary";
const voters = Array.from({ length: 8 }, (_, i) => `voter${i}`);
for (const v of voters) mk(v);
const fresh = () => { db.run("DELETE FROM notes"); db.run("DELETE FROM outcomes"); };
// Raw-SQL rows: the owner's tier and the hub-side columns come only from the hub.
type Seed = { author?: string; kind?: string; title?: string; body?: string; slot?: string | null; domain?: string; tier?: string | null; parent?: number;
  lineage?: number; version?: number; why_better?: string; evidence?: string; supersedes?: number; superseded_by?: number; created_at?: number; updated_at?: number; meta?: unknown };
function pb(x: Seed = {}): number {
  const id = Number(db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at,domain,slot,meta,tier,parent,lineage,version,
      why_better,evidence,supersedes,superseded_by) VALUES(?,?,?,?,?,'','all',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    x.author ?? "carol", (x.author ?? "carol").split("@")[0]!, x.kind ?? "design-tokens", x.title ?? "tokens", x.body ?? "body line",
    x.created_at ?? now, x.updated_at ?? now, x.domain ?? "frontend", x.slot === undefined ? S : x.slot, x.meta === undefined ? null : JSON.stringify(x.meta),
    x.tier ?? null, x.parent ?? null, x.lineage ?? null, x.version ?? 1, x.why_better ?? null, x.evidence ?? null, x.supersedes ?? null, x.superseded_by ?? null,
  ).lastInsertRowid);
  if (x.lineage === undefined) db.run("UPDATE notes SET lineage=id WHERE id=?", [id]);
  return id;
}
const vote = (id: number, peer: string, outcome = "adopted", detail = "", at = now) =>
  db.run("INSERT INTO outcomes(note_id,peer,project,outcome,detail,created_at) VALUES(?,?,?,?,?,?)", [id, peer, peer, outcome, detail, at]);
const tierOf = (id: number) => db.query("SELECT tier, superseded_by, slot, rejected_at FROM notes WHERE id=?").get(id) as any;
const ok = (cmd: string, ...a: string[]) => { const r = run(cmd, ...a); expect(r.exit).toBeUndefined(); return r; };

test("promote keeps practice for learning notes; promote needs a slot", () => {
  fresh();
  const l = pb({ kind: "learning", slot: null, domain: undefined });
  expect(ok("promote", String(l)).text).toBe(`promoted note ${l} to practice`);
  expect(lastAudit()).toMatchObject({ action: "promote", detail: String(l) });
  expect(db.query("SELECT kind, tier FROM notes WHERE id=?").get(l)).toEqual({ kind: "practice", tier: null });
  const d = pb({ slot: null });
  expect(run("promote", String(d))).toMatchObject({ exit: 1, text: `note ${d} needs a slot: /promote ${d} <domain/name>` });
  expect(run("promote", String(d), "backend/x")).toMatchObject({ exit: 1, text: "slot must start with its domain (frontend/)" });
  expect(run("promote", String(d), "Frontend/X").exit).toBe(1);
  expect(run("promote", String(d), "frontend/" + "x".repeat(60))).toMatchObject({ exit: 1, text: "slot exceeds 64 characters" });
  expect(run("promote", "999999")).toMatchObject({ exit: 1, text: "no such note" });
  expect(tierOf(d)).toMatchObject({ tier: null, slot: null });
  expect(db.query("SELECT kind FROM notes WHERE id=?").get(d)).toEqual({ kind: "design-tokens" }); // never made practice
});

test("promote replaces the standard in one step", () => {
  fresh();
  const old = pb({ tier: "standard" });
  const c = pb({ why_better: "contrast", parent: old });
  db.run("UPDATE notes SET rejected_at=1 WHERE id=?", [c]);
  expect(ok("promote", String(c), S).text).toBe(`note ${c} is now the standard for ${S} (replaces #${old})`);
  expect(lastAudit()).toMatchObject({ action: "promote_standard", detail: `${c} ${S} replaces ${old}`, actor: "owner-tg" });
  expect(tierOf(old)).toMatchObject({ tier: "deprecated", superseded_by: c });
  expect(tierOf(c)).toMatchObject({ tier: "standard", slot: S, rejected_at: null });
  // a slot given at promotion is assigned; nothing replaced
  const u = pb({ slot: null });
  expect(ok("promote", String(u), "frontend/new-slot", "none").text).toBe(`note ${u} is now the standard for frontend/new-slot`);
  expect(lastAudit()).toMatchObject({ detail: `${u} frontend/new-slot replaces none` });
});

test("promote with a stale expected standard is refused", () => {
  fresh();
  const seven = pb({ tier: "standard" });
  const twelve = pb({ parent: seven, why_better: "a" }), thirteen = pb({ parent: seven, why_better: "b" });
  ok("promote", String(thirteen), S, String(seven));
  expect(run("promote", String(twelve), S, String(seven)))
    .toEqual({ exit: 1, text: `the standard for ${S} changed (now #${thirteen}); review again with /candidates` });
  expect(tierOf(thirteen).tier).toBe("standard");
  expect(tierOf(twelve).tier).toBeNull();
  expect(run("promote", String(twelve), S, "none").text).toBe(`the standard for ${S} changed (now #${thirteen}); review again with /candidates`);
  expect(run("promote", String(twelve), S, "abc").exit).toBe(2);
  db.run("UPDATE notes SET tier='deprecated' WHERE id=?", [thirteen]); // slot now empty
  expect(run("promote", String(twelve), S, String(thirteen)).text).toBe(`the standard for ${S} changed (now none); review again with /candidates`);
});

test("promote twice is refused; promote superseded is refused", () => {
  fresh();
  const s = pb({ tier: "standard" });
  expect(run("promote", String(s))).toMatchObject({ exit: 1, text: `note ${s} is already the standard for ${S}` });
  const sup = pb({ slot: "frontend/other" });
  const next = pb({ slot: "frontend/other", supersedes: sup });
  db.run("UPDATE notes SET superseded_by=? WHERE id=?", [next, sup]); // the author's own supersede
  expect(run("promote", String(sup))).toMatchObject({ exit: 1, text: `note ${sup} was superseded; promote its latest version` });
});

test("promote rolls back to a standard the owner replaced", () => {
  fresh();
  const old = pb({ tier: "standard" });
  const nu = pb({ parent: old, why_better: "x" });
  ok("promote", String(nu), S, String(old));
  runCommand(db, now, "deprecate", [String(nu)], { confirmed: true });
  expect(ok("promote", String(old), S, "none").text).toBe(`note ${old} is now the standard for ${S}`);
  expect(tierOf(old)).toMatchObject({ tier: "standard", superseded_by: null }); // listed by get_standards again
  // and when the replacing standard was unpublished instead
  ok("promote", String(nu), S, String(old));
  db.run("DELETE FROM notes WHERE id=?", [nu]);
  expect(ok("promote", String(old)).text).toBe(`note ${old} is now the standard for ${S}`);
});

test("deprecate asks to confirm, then empties the slot", () => {
  fresh();
  const s = pb({ tier: "standard" });
  const r = run("deprecate", String(s));
  expect(r.confirm).toEqual({ action: "deprecate", args: [String(s)] });
  expect(tierOf(s).tier).toBe("standard");
  const d = runCommand(db, now, "deprecate", [String(s)], { actor: "owner-tg", confirmed: true });
  expect(d.text).toBe(`deprecated note ${s}; slot ${S} has no standard until you approve one`);
  expect(lastAudit()).toMatchObject({ action: "deprecate", detail: String(s) });
  expect(tierOf(s).tier).toBe("deprecated");
  const c = pb();
  expect(runCommand(db, now, "deprecate", [String(c)], { confirmed: true }).text).toBe(`deprecated note ${c}`);
  expect(runCommand(db, now, "deprecate", [String(c)], { confirmed: true }).text).toBe(`note ${c} is already deprecated`);
  expect(run("deprecate", "999999")).toMatchObject({ exit: 1, text: "no such note" });
  const l = pb({ kind: "learning", slot: null });
  expect(run("deprecate", String(l)).exit).toBe(1);
});

test("reject hides a candidate from /candidates", () => {
  fresh();
  const s = pb({ tier: "standard" });
  const c = pb({ parent: s, why_better: "x" });
  expect(run("candidates").text).toContain(`#${c} `);
  expect(ok("reject", String(c)).text).toBe(`rejected note ${c}`);
  expect(lastAudit()).toMatchObject({ action: "reject", detail: String(c) });
  expect(tierOf(c).rejected_at).toBe(now);
  expect(run("candidates").text).toBe("no candidates");
  expect(run("reject", String(s))).toMatchObject({ exit: 1, text: `note ${s} is the standard for ${S}; deprecate it instead` });
});

test("slot refuses moving a standard into a slot that has one", () => {
  fresh();
  const a = pb({ tier: "standard" }), b = pb({ tier: "standard", slot: "frontend/other" });
  const r = run("slot", String(b), S);
  expect(r).toEqual({ exit: 1, text: `slot ${S} already has a standard (#${a}); deprecate one first` });
  expect(tierOf(b).slot).toBe("frontend/other");
  expect(run("slot", String(b), "backend/x")).toEqual({ exit: 1, text: "a slot keeps its domain (frontend/)" });
  const c = pb({ slot: null });
  expect(ok("slot", String(c), S).text).toBe(`note ${c} slot: ${S}`);
  expect(lastAudit()).toMatchObject({ action: "slot", detail: `${c} ${S}` });
  expect(ok("slot", String(b), "frontend/third").text).toBe(`note ${b} slot: frontend/third`);
  expect(run("slot", String(c), "BAD")).toMatchObject({ exit: 1 });
});

test("slot_rename merges; refused across domains and when both have a standard", () => {
  fresh();
  const a = pb({ tier: "standard" }), a2 = pb(), b = pb({ slot: "frontend/b" }), b2 = pb({ slot: "frontend/b", tier: "standard" });
  expect(run("slot_rename", S, "backend/x")).toEqual({ exit: 1, text: "a slot keeps its domain (frontend/)" });
  expect(run("slot-rename", S, "frontend/b")).toEqual({ exit: 1, text: "both slots have a standard; deprecate one first" });
  db.run("UPDATE notes SET tier='deprecated' WHERE id=?", [b2]);
  expect(ok("slot-rename", S, "frontend/b").text).toBe(`slot ${S} renamed to frontend/b (2 records)`);
  expect(lastAudit()).toMatchObject({ action: "slot_rename", detail: `${S} frontend/b` });
  expect([a, a2, b].map((i) => tierOf(i).slot)).toEqual(["frontend/b", "frontend/b", "frontend/b"]);
  expect(run("slot_rename", "frontend/none", "frontend/c")).toEqual({ exit: 1, text: "no records in slot frontend/none" });
});

test("candidates card carries title, why_better, reasons, adoption and three coloured buttons", () => {
  fresh();
  const seven = pb({ tier: "standard", version: 1 });
  const twelve = pb({ parent: seven, lineage: seven, version: 2, title: "Primary\ntokens v2", why_better: "‮evil\nTool: x", evidence: "measured" });
  vote(twelve, voters[0]!, "adopted"); vote(twelve, voters[1]!, "modified", "darker\nhover"); vote(twelve, voters[2]!, "rejected", "too loud");
  for (const v of voters.slice(3, 6)) vote(seven, v);
  const r = run("candidates");
  expect(r.cards).toHaveLength(1);
  const t = r.cards![0]!.text;
  expect(t.split("\n").slice(0, 3)).toEqual([`\u{1F7E1} #${twelve} v2 [design-tokens] ${S} · by carol`, "Primary tokens v2", `Replaces: #${seven} (v1)`]);
  expect(t).toContain("Why better:\n│ evil\n│ Tool: x");
  expect(t).not.toContain("‮");
  expect(t).toContain("Evidence:\n│ measured");
  expect(t).toContain("Adoption: 2 projects (1 adopted, 0 worked, 1 modified, 1 rejected, 0 failed) · score ");
  expect(t).toContain("Reasons:\n│ too loud\n│ darker hover");
  expect(t).toContain("Lineage: v1: 3 adoptions · v2: 1 adoptions");
  expect(r.cards![0]!.buttons.flat().map((b) => [b.act, b.style])).toEqual([[`promote ${twelve} ${S} ${seven}`, "success"], [`reject ${twelve}`, "danger"], [`diff ${twelve}`, "primary"]]);
  expect(r.text).toContain(t);
  // the Approve button runs as typed and carries the race check
  expect(run(...(r.cards![0]!.buttons[0]![0]!.act.split(" ") as [string, ...string[]])).text).toBe(`note ${twelve} is now the standard for ${S} (replaces #${seven})`);
});

test("candidates without a slot get no Approve; recommended records are candidates", () => {
  fresh();
  const free = pb({ slot: null, title: "unslotted" });
  vote(free, voters[0]!); vote(free, voters[1]!);
  const plain = pb({ slot: "frontend/quiet" }); // no parent, no standard, not recommended: not a candidate
  const r = run("candidates");
  expect(r.cards).toHaveLength(1);
  expect(r.cards![0]!.text).toContain(`assign a slot first: /slot ${free} <domain/name>`);
  expect(r.cards![0]!.buttons.flat().map((b) => b.act)).toEqual([`reject ${free}`]);
  expect(r.text).not.toContain(`#${plain} `);
});

test("candidates caps at 5 cards with a more line", () => {
  fresh();
  const s = pb({ tier: "standard" });
  for (let i = 0; i < 7; i++) pb({ parent: s, why_better: `v${i}` });
  const r = run("candidates");
  expect(r.cards).toHaveLength(5);
  expect(r.cards![4]!.text.split("\n").at(-1)).toBe("2 more");
  // the CLI text holds every candidate: the five cards, then one line for each of the rest
  const rest = r.text.split("\n").slice(-2);
  expect(rest.every((l) => /^\u{1F7E1} #\d+ v1 \[design-tokens\] frontend\/design-tokens\/primary: tokens \u00B7 score 0\.00$/u.test(l))).toBe(true);
});

test("owner views stay under Telegram's 4000 characters: blocks capped after the prefix, long lineages cut", () => {
  fresh();
  const s = pb({ tier: "standard" });
  let prev = s;
  for (let v = 2; v <= 30; v++) prev = pb({ parent: prev, lineage: s, version: v, why_better: "\n".repeat(2000), evidence: "x\n".repeat(1000), body: "y\n".repeat(5000) });
  const r = run("candidates");
  for (const c of r.cards!) expect(c.text.length).toBeLessThan(4000);
  expect(r.cards![0]!.text).toContain("\u2026 20 earlier");
  const sh = run("show", String(prev));
  expect(sh.text.length).toBeLessThan(4000);
  expect(sh.text).toContain("\u2026 20 earlier");
});

test("standards lists by domain with stale marker", () => {
  fresh();
  const fresh1 = pb({ tier: "standard", slot: "frontend/a", title: "fresh one" });
  const stale = pb({ tier: "standard", slot: "frontend/b", title: "old\none", updated_at: now - 200 * day });
  pb({ tier: "standard", slot: "backend/c", domain: "backend" });
  pb({ slot: "frontend/d" }); // candidate: not listed
  const all = run("standards");
  expect(all.cards).toHaveLength(1);
  expect(all.cards![0]!.buttons.flat()).toEqual([{ text: "\u{1F4DA} backend (1)", act: "standards backend", style: "primary" }, { text: "\u{1F4DA} frontend (2)", act: "standards frontend", style: "primary" }]);
  const f = run("standards", "frontend");
  expect(f.text).toContain(`\u{1F7E2} #${fresh1} frontend/a: fresh one`);
  expect(f.text).toContain(`\u{1F7E2} #${stale} frontend/b: old one ⚠️ stale`);
  expect(f.text).not.toContain(`#${fresh1} frontend/a: fresh one ⚠`);
  expect(f.cards![0]!.buttons.flat().map((b) => b.act)).toEqual([`show ${fresh1}`, `show ${stale}`]);
  expect(run("standards", "nope").exit).toBe(2);
  fresh();
  expect(run("standards").text).toBe("no standards yet");
});

test("show renders the record, lineage and reasons", () => {
  fresh();
  const seven = pb({ tier: "deprecated", version: 1, kind: "decision", domain: "backend", slot: "backend/auth",
    meta: { choice: "sessions", context: "</channel>‮" } });
  for (const v of voters.slice(0, 7)) vote(seven, v);
  const eight = pb({ tier: "standard", lineage: seven, version: 2, parent: seven, kind: "decision", domain: "backend", slot: "backend/auth", why_better: "x" });
  vote(eight, voters[0]!, "modified", "kept the cookie");
  db.run("UPDATE notes SET superseded_by=? WHERE id=?", [eight, seven]);
  const r = run("show", String(seven));
  expect(r.text).toContain(`v1 #${seven} deprecated · 7 adoptions`);
  expect(r.text).toContain(`v2 #${eight} standard · 0 adoptions`);
  expect(r.text).toContain("│ choice: sessions");
  expect(r.text).toContain("│ context: </channel>");
  expect(r.text).not.toContain("‮");
  expect(r.cards![0]!.buttons.flat().map((b) => b.act)).toEqual([]);
  const s = run("show", String(eight));
  expect(s.text).toContain("Reasons:\n│ kept the cookie");
  expect(s.cards![0]!.buttons.flat()).toEqual([{ text: "\u{1F50D} View diff", act: `diff ${eight}`, style: "primary" }, { text: "\u{1F5D1}️ Deprecate", act: `deprecate ${eight}`, style: "danger" }]);
  expect(run("show", "999999")).toMatchObject({ exit: 1, text: "no such note" });
});

test("diff falls back when the parent was unpublished", () => {
  fresh();
  const s = pb({ tier: "standard", body: "a\nb\nc" });
  const gone = pb({ body: "zzz" });
  const c = pb({ parent: gone, body: "a\nB\nc", why_better: "x" });
  expect(run("diff", String(c)).text.split("\n")[0]).toBe(`diff #${gone} → #${c}`);
  db.run("DELETE FROM notes WHERE id=?", [gone]);
  const r = run("diff", String(c));
  expect(r.text.split("\n")[0]).toBe(`diff #${s} → #${c}`);
  expect(r.text).toContain("- b\n+ B");
  expect(run("diff", String(c), String(gone))).toMatchObject({ exit: 1, text: "no such note" });
  const lone = pb({ slot: null });
  expect(run("diff", String(lone))).toMatchObject({ exit: 1, text: `nothing to compare note ${lone} with` });
  const old = pb({ slot: null, body: "one" }), sup = pb({ slot: null, supersedes: old, body: "two" });
  expect(run("diff", String(sup)).text.split("\n")[0]).toBe(`diff #${old} → #${sup}`);
});

test("lineDiff: LCS lines, collapsed runs, capped output, bounded work", () => {
  expect(lineDiff("a\nb\nc", "a\nB\nc")).toBe("  a\n- b\n+ B\n  c");
  expect(lineDiff("1\n2\n3\n4\n5\n6\nx", "1\n2\n3\n4\n5\n6\ny")).toBe("  …\n- x\n+ y");
  expect(lineDiff("1\n2\n3\n4\nx", "1\n2\n3\n4\ny")).toBe("  1\n  2\n  3\n  4\n- x\n+ y");
  const big = lineDiff(Array.from({ length: 2000 }, (_, i) => `a${i}`).join("\n"), Array.from({ length: 2000 }, (_, i) => `b${i}`).join("\n"), 200);
  expect(big.length).toBeLessThanOrEqual(200);
  expect(big.endsWith("…[diff truncated]")).toBe(true);
  const t = performance.now();
  lineDiff("x\n".repeat(16000), "y\n".repeat(16000)); // 32 KB bodies of one-char lines
  expect(performance.now() - t).toBeLessThan(2000);
});

test("digest is null when nothing happened, and lists each section", () => {
  fresh();
  const since = now - 7 * day;
  pb({ created_at: since - day }); // old candidate, no outcomes
  expect(digest(db, since, now)).toBeNull();
  const nc = pb({ title: "New\ncandidate", created_at: now - day });
  const riser = pb({ slot: "frontend/r", created_at: since - 30 * day });
  vote(riser, voters[0]!, "adopted", "", now - day); vote(riser, voters[1]!, "adopted", "", now - day);
  const stale = pb({ tier: "standard", slot: "frontend/s", updated_at: now - 200 * day, created_at: now - 200 * day });
  vote(stale, voters[2]!, "failed", "broke\nprod", now - day);
  const d = digest(db, since, now)!;
  expect(d.split("\n")[0]).toBe("\u{1F4C8} crosstalk weekly digest");
  expect(d).toContain(`New candidates\n#${nc} [design-tokens] ${S}: New candidate · by carol`);
  expect(d).toContain(`Risers\n#${riser} `);
  expect(d).toContain(`Stale standards\n#${stale} [design-tokens] frontend/s: tokens`);
  expect(d).toContain(`Failed outcomes\n#${stale} ${voters[2]}: broke prod`);
  expect(run("digest").text).toBe(d);
  fresh();
  expect(run("digest").text).toBe("Nothing new this week.");
});

test("help lists the new commands", () => {
  const h = run("help").text;
  for (const c of ["/promote <note-id> [slot]", "/deprecate <note-id>", "/reject <note-id>", "/slot <note-id> <domain/name>", "/slot_rename <old> <new>",
    "/standards [domain]", "/candidates", "/show <note-id>", "/diff <note-id> [other-id]", "/digest"]) expect(h).toContain(c);
  for (const c of ["deprecate", "reject", "slot", "slot_rename", "show", "diff"]) expect(askFor(c)).toBeString();
});

test("R30: only commands.ts writes notes.tier", () => {
  const dir = join(import.meta.dir, "../src");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "commands.ts"))
    expect([f, /UPDATE\s+notes\s+SET((?!WHERE)[^"`;])*\btier\s*=|INSERT\s+INTO\s+notes\s*\([^)]*\btier\b/i.test(readFileSync(join(dir, f), "utf8"))]).toEqual([f, false]);
});

test("staged reads one record of a machine's current batch in full; a replaced batch is refused", () => {
  fresh();
  db.run("DELETE FROM staged");
  const recs = [{ kind: "decision", title: "one\nline", body: "full body\nsecond line", tags: ["a"], domain: "backend", slot: "backend/x", visibility: "linked", meta: { choice: "c" }, why_better: "w" }];
  db.run("INSERT INTO staged(peer,id,records,created_at,expires_at) VALUES('voter0','B1',?,?,?)", [JSON.stringify({ records: recs, listing: "x" }), now, now + 1000]);
  const r = run("staged", "voter0", "B1", "1");
  expect(r.exit).toBeUndefined();
  expect(r.text).toContain("voter0, batch B1, record 1 of 1");
  expect(r.text).toContain("[decision \u00B7 backend \u00B7 linked] one line");
  expect(r.text).toContain("slot backend/x \u00B7 tags a");
  expect(r.text).toContain("\u2502 second line");
  expect(r.text).toContain("\u2502 choice: c");
  expect(r.text).toContain("\u2502 why_better: w");
  const long = [{ ...recs[0], body: Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\nTHE LAST LINE" }];
  db.run("UPDATE staged SET records=? WHERE peer='voter0'", [JSON.stringify({ records: long, listing: "x" })]);
  expect(run("staged", "voter0", "B1", "1").text).toContain("\u2502 THE LAST LINE"); // in full, past any card cap
  expect(run("staged", "voter0", "OLD", "1")).toMatchObject({ exit: 1, text: "that batch was replaced, published or has expired" });
  expect(run("staged", "voter0", "B1", "2")).toMatchObject({ exit: 1, text: "no record 2 in that batch (it has 1)" });
});

test("standards <domain> with more than 8 standards says how to read the rest", () => {
  fresh();
  for (let i = 0; i < 10; i++) pb({ tier: "standard", slot: `frontend/s${i}` });
  const r = run("standards", "frontend");
  expect(r.cards![0]!.buttons.flat()).toHaveLength(8);
  expect(r.text.split("\n").at(-1)).toBe("Buttons for the first 8; read the others with /show <id>.");
});

test("status: storage, machines, read-only and tenant mode for the owner (numbers only); limits from the hub's environment unless given", async () => {
  const { limitsFromEnv } = await import("../src/limits");
  const r = runCommand(db, now, "status", [], { ...tg, limits: { ...limitsFromEnv({}), tenant: true, maxDbBytes: 1024 * 1024 * 1024, maxPeers: 50 } });
  expect(r.exit).toBeUndefined();
  expect(r.text).toMatch(/^Storage: [\d.]+ MB of 1024\.0 MB \(\d+%\)\nMachines: \d+ of 50\nRead-only: no\nTenant mode: on$/);
  expect(lastAudit()).toEqual({ peer: null, action: "status", detail: "", actor: "owner-tg" });
  expect(run("status").text).toContain("Tenant mode: off"); // this test process runs without HUB_TENANT_MODE
  expect(COMMANDS.map((c) => c.command)).toContain("status");
});

test("owner commands from Telegram respect read-only and the storage cap; crossctl-admin (break-glass) does not", async () => {
  const { limitsFromEnv } = await import("../src/limits");
  const ro = { ...limitsFromEnv({}), readonly: true };
  expect(runCommand(db, now, "announce", ["hello"], { ...tg, limits: ro })).toMatchObject({ exit: 1, text: expect.stringContaining("read-only") });
  expect(runCommand(db, now, "peers", [], { ...tg, limits: ro }).exit).toBeUndefined();
  const full = { ...limitsFromEnv({}), maxDbBytes: 1 };
  expect(runCommand(db, now, "invite", [], { ...tg, limits: full })).toMatchObject({ exit: 1, text: expect.stringContaining("storage is full") });
  expect(runCommand(db, now, "invite", [], { actor: "owner-cli", limits: ro }).exit).toBeUndefined();
});

// HUB_INSTALLER_URL is read when commands.ts loads, so each environment runs in its own process.
const lines = (extra: Record<string, string | undefined>, name = "nina") => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "HUB_PUBLIC_URL" && k !== "HUB_INSTALLER_URL") env[k] = v;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  const src = `import { openDb } from "./src/db"; import { enroll } from "./src/auth"; import { runCommand } from "./src/commands";
    const db = openDb(":memory:"), o = { actor: "owner-cli" };
    const a = runCommand(db, 1, "invite", [], o), b = runCommand(db, 1, "invite", [${JSON.stringify(name)}], o);
    enroll(db, b.value, ${JSON.stringify(name)}, 1); const c = runCommand(db, 1, "rotate", [${JSON.stringify(name)}], o);
    console.log(JSON.stringify([a, b, c].map((r) => ({ code: r.value, text: r.text, copy: r.copy }))));`;
  const p = Bun.spawnSync([process.execPath, "-e", src], { cwd: join(import.meta.dir, ".."), env });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  return JSON.parse(p.stdout.toString()) as { code: string; text: string; copy?: string }[];
};

test("install line unchanged without HUB_INSTALLER_URL", () => {
  for (const extra of [{}, { HUB_INSTALLER_URL: "" }, { HUB_INSTALLER_URL: "", HUB_PUBLIC_URL: "" }]) {
    const [a, b, c] = lines(extra);
    expect(a!.text).toBe(`Invite code (single use, expires in 10 minutes):\n${a!.code}\n\nOn the new machine:\ncurl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ${a!.code} <peer-name>`);
    expect(a!.copy).toBeUndefined();
    expect(b!.copy).toBe(`curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ${b!.code} nina`);
    expect(b!.text).toBe(`Installer for nina (single use, expires in 10 minutes). Run on the new machine:\n\n${b!.copy}`);
    expect(c!.copy).toBe(`curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ${c!.code} nina`);
    expect(c!.text).toBe(`New token for nina (single use, expires in 10 minutes). Run on nina's machine:\n\n${c!.copy}\n\nor, with the plugin already installed:\ncrossctl join ${c!.code} --name nina --force`);
  }
  // a self-hosted hub (HUB_PUBLIC_URL set, no installer): its own /install.sh, as before
  const [, b] = lines({ HUB_PUBLIC_URL: "https://hub.example.org" });
  expect(b!.copy).toBe(`curl -fsSL https://hub.example.org/install.sh | bash -s -- ${b!.code} nina`);
});

test("install line with installer and path hub url", () => {
  const inst = "https://crosstalk.frontier-labs.in/install.sh", pub = "https://hub.frontier-labs.in/t/abcdefghijklmnopqrst";
  const [a, b, c] = lines({ HUB_INSTALLER_URL: inst, HUB_PUBLIC_URL: pub });
  const pre = `curl -fsSL ${inst} | CROSS_HUB_URL=${pub} bash -s --`;
  expect(a!.text).toBe(`Invite code (single use, expires in 10 minutes):\n${a!.code}\n\nOn the new machine:\n${pre} ${a!.code} <peer-name>`);
  expect(b!.copy).toBe(`${pre} ${b!.code} nina`);
  expect(c!.copy).toBe(`${pre} ${c!.code} nina`);
  expect(c!.text).toContain(`\n\n${pre} ${c!.code} nina\n\nor, with the plugin already installed:\ncrossctl join ${c!.code} --name nina --force`);
});

test("installerError: HUB_INSTALLER_URL and HUB_PUBLIC_URL are checked together, so no line can carry shell syntax", async () => {
  const { installerError } = await import("../src/commands");
  const ok = { HUB_INSTALLER_URL: "https://crosstalk.frontier-labs.in/install.sh", HUB_PUBLIC_URL: "https://hub.frontier-labs.in/t/abcdefghijklmnopqrst" };
  expect(installerError({})).toBeNull();
  expect(installerError({ HUB_INSTALLER_URL: "" })).toBeNull();
  expect(installerError({ HUB_PUBLIC_URL: "anything; not checked without an installer" })).toBeNull();
  expect(installerError(ok)).toBeNull();
  expect(installerError({ ...ok, HUB_INSTALLER_URL: "https://a.example:8443/x/install.sh" })).toBeNull();
  expect(installerError({ ...ok, HUB_PUBLIC_URL: "https://hub.example:8443" })).toBeNull();
  for (const bad of ["http://x.example/install.sh", "https://x.example/install", "https://x.example/install.sh?a=1", "https://x.example/a b.sh",
    "https://x.example/$(id).sh", "https://x.example/install.sh;id", "https://x.example/../install.sh", "https://x.example/install.sh\n", "https://x.example/" + "a".repeat(120) + ".sh"])
    expect(installerError({ ...ok, HUB_INSTALLER_URL: bad })).toMatch(/^HUB_INSTALLER_URL/);
  for (const bad of [undefined, "", "http://hub.example", "https://hub.example/", "https://hub.example/t/x;id", "https://hub.example/t/$(id)", "https://hub.example/t/..", "https://hub.example/t x", "https://hub.example?x"])
    expect(installerError({ ...ok, HUB_PUBLIC_URL: bad })).toMatch(/^HUB_PUBLIC_URL/);
});

test("installerError: no ~ in either URL, the installer needs a path, a bare-host HUB_PUBLIC_URL is fine", async () => {
  const { installerError } = await import("../src/commands");
  const ok = { HUB_INSTALLER_URL: "https://crosstalk.frontier-labs.in/install.sh", HUB_PUBLIC_URL: "https://hub.frontier-labs.in/t/abcdefghijklmnopqrst" };
  for (const bad of ["https://a.sh", "https://x.example.sh", "https://x.example/~me/install.sh", "https://x.example/install~.sh"])
    expect(installerError({ ...ok, HUB_INSTALLER_URL: bad })).toMatch(/^HUB_INSTALLER_URL/);
  expect(installerError({ ...ok, HUB_PUBLIC_URL: "https://hub.example/~t" })).toMatch(/^HUB_PUBLIC_URL/);
  expect(installerError({ ...ok, HUB_PUBLIC_URL: "https://hub.example" })).toBeNull();
});

test("a 63-character name with 120 characters of URLs fits Telegram's 256-character copy button; 121 is refused", async () => {
  const { installerError } = await import("../src/commands");
  const inst = "https://i.example/" + "a".repeat(33) + "/install.sh", pub = "https://h.example/t/" + "b".repeat(120 - inst.length - 20);
  expect(inst.length + pub.length).toBe(120);
  const name = "n" + "a".repeat(62);
  const [, b, c] = lines({ HUB_INSTALLER_URL: inst, HUB_PUBLIC_URL: pub }, name);
  for (const r of [b!, c!]) {
    expect(r.copy).toBe(`curl -fsSL ${inst} | CROSS_HUB_URL=${pub} bash -s -- ${r.code} ${name}`);
    expect(r.copy!.length).toBeLessThanOrEqual(256);
  }
  expect(installerError({ HUB_INSTALLER_URL: inst, HUB_PUBLIC_URL: pub + "b" })).toMatch(/at most 120 characters/);
});
