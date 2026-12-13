import { test, expect } from "bun:test";
import { openDb } from "../src/db";
import { enroll, authenticate, isLinked, link } from "../src/auth";
import { runCommand, COMMANDS } from "../src/commands";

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
  const ask = run("unpublish", String(id));
  expect(ask.confirm).toEqual({ action: "unpublish", args: [String(id)] });
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).not.toBeNull();
  expect(runCommand(db, now, "unpublish", [String(id)], { ...tg, confirmed: true }).text).toBe(`unpublished note ${id}`);
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).toBeNull();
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
