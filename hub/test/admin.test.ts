import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { enroll, isLinked, authenticate } from "../src/auth";

const dir = mkdtempSync(join(tmpdir(), "admin-"));
const path = join(dir, "hub.db");
const run = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/admin.ts"), ...args], { env: { ...process.env, HUB_DB: path } });
  return { out: p.stdout.toString().trim(), code: p.exitCode };
};

test("admin invite prints a code that enroll accepts", () => {
  const { out, code } = run("invite");
  expect(code).toBe(0);
  const db = openDb(path);
  expect("token" in enroll(db, out, "alice", Date.now())).toBe(true);
  expect(db.query("SELECT count(*) c FROM audit WHERE action='invite'").get()).toEqual({ c: 1 });
});

test("link, unlink, revoke, peers, thread resume write audit rows", () => {
  const db = openDb(path);
  const { token } = enroll(db, run("invite").out, "bob", Date.now()) as { token: string };
  db.run("INSERT INTO threads(id,a,b,turns,paused,created_at) VALUES('t1','alice','bob',20,1,0)");
  expect(run("link", "bob", "bob").code).toBe(1);
  expect(run("link", "bob", "ghost").code).toBe(1);
  expect(db.query("SELECT count(*) c FROM links").get()).toEqual({ c: 0 });
  run("link", "alice", "bob");
  expect(isLinked(db, "alice", "bob")).toBe(true);
  run("unlink", "alice", "bob");
  expect(isLinked(db, "alice", "bob")).toBe(false);
  expect(run("peers").out).toContain("bob");
  expect(run("thread", "resume", "t1").code).toBe(0);
  expect(db.query("SELECT paused, turns FROM threads WHERE id='t1'").get()).toEqual({ paused: 0, turns: 0 });
  run("revoke", "bob");
  expect(authenticate(db, token)).toBeNull();
  const actions = db.query("SELECT action FROM audit").all().map((r: any) => r.action);
  for (const a of ["link", "unlink", "peers", "thread_resume", "revoke"]) expect(actions).toContain(a);
});

test("unknown command exits nonzero", () => {
  expect(run("bogus").code).not.toBe(0);
});

test("rotate: bound code re-enrolls that peer with a new token, lifts revocation, keeps links; other names refused", () => {
  const db = openDb(path);
  const { token: old } = enroll(db, run("invite").out, "rita", Date.now()) as { token: string };
  run("link", "alice", "rita");
  run("revoke", "rita");
  expect(run("rotate", "ghost").code).toBe(1);
  const r = run("rotate", "rita");
  expect(r.code).toBe(0);
  expect(enroll(db, r.out, "alice", Date.now())).toEqual({ error: "bad_name" }); // bound to rita; code not burned
  const res = enroll(db, r.out, "rita", Date.now()) as { token: string };
  expect(authenticate(db, res.token)).toBe("rita");
  expect(authenticate(db, old)).toBeNull();
  expect(isLinked(db, "alice", "rita")).toBe(true);
  expect(enroll(db, r.out, "rita", Date.now())).toEqual({ error: "bad_code" }); // single use
  const actions = db.query("SELECT action FROM audit WHERE peer='rita'").all().map((x: any) => x.action);
  expect(actions).toContain("rotate");
  expect(actions).toContain("token_rotated");
  expect(enroll(db, run("invite").out, "rita", Date.now())).toEqual({ error: "name_taken" }); // normal invites still refuse
});

test("unpublish and note-visibility from the CLI run without a confirm step", () => {
  const db = openDb(path);
  const id = Number(db.query("INSERT INTO notes(author,kind,title,body,tags,visibility) VALUES('pam','learning','t','b','','private')").run().lastInsertRowid);
  expect(run("note-visibility", String(id), "all").code).toBe(0);
  expect(db.query("SELECT visibility FROM notes WHERE id=?").get(id)).toEqual({ visibility: "all" });
  expect(run("unpublish", String(id))).toEqual({ out: `unpublished note ${id}`, code: 0 });
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).toBeNull();
});

test("promote sets kind=practice; peer set max-visibility; both audited; bad input refused", () => {
  const db = openDb(path);
  enroll(db, run("invite").out, "pam", Date.now());
  const id = Number(db.query("INSERT INTO notes(author,kind,title,body,tags,visibility) VALUES('pam','learning','t','b','','linked')").run().lastInsertRowid);
  expect(run("promote", String(id)).code).toBe(0);
  expect(db.query("SELECT kind FROM notes WHERE id=?").get(id)).toEqual({ kind: "practice" });
  expect(run("promote", "999999").code).toBe(1);
  expect(run("peer", "set", "pam", "max-visibility", "all").code).toBe(0);
  expect(db.query("SELECT max_visibility FROM peers WHERE name='pam'").get()).toEqual({ max_visibility: "all" });
  expect(run("peer", "set", "pam", "max-visibility", "everyone").code).not.toBe(0);
  expect(run("peer", "set", "ghost", "max-visibility", "all").code).toBe(1);
  expect(db.query("SELECT max_visibility FROM peers WHERE name='pam'").get()).toEqual({ max_visibility: "all" });
  const rows = db.query("SELECT action, detail FROM audit WHERE action IN ('promote','max_visibility')").all();
  expect(rows).toEqual([{ action: "promote", detail: String(id) }, { action: "max_visibility", detail: "pam all" }]);
});

test("admin invite <name> prints the bare code on stdout and the installer line for this hub (HUB_PUBLIC_URL) on stderr", () => {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/admin.ts"), "invite", "pub1"], { env: { ...process.env, HUB_DB: path, HUB_PUBLIC_URL: "https://hub.example.org" } });
  const code = p.stdout.toString().trim();
  expect(code).toMatch(/^[A-Z2-7]{26}$/);
  expect(p.stderr.toString()).toContain(`curl -fsSL https://hub.example.org/install.sh | bash -s -- ${code} pub1`);
  const q = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/admin.ts"), "invite", "pub2"], { env: { ...process.env, HUB_DB: path, HUB_PUBLIC_URL: "" } });
  expect(q.stderr.toString()).toContain("curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ");
});

test("admin promote, deprecate and standards work headless", () => {
  const db = openDb(path);
  const ins = db.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,domain,slot,created_at,updated_at)
    VALUES('pam','pam','decision','sessions','b','','all','backend',?,1,1) RETURNING id`);
  const old = (ins.get("backend/auth") as any).id, next = (ins.get(null) as any).id;
  expect(run("promote", String(old))).toEqual({ out: `note ${old} is now the standard for backend/auth`, code: 0 });
  expect(run("promote", String(next), "backend/auth", "none").code).toBe(1); // the expected standard changed
  expect(run("promote", String(next), "backend/auth", String(old))).toEqual({ out: `note ${next} is now the standard for backend/auth (replaces #${old})`, code: 0 });
  expect(run("standards", "backend").out).toContain(`#${next} backend/auth: sessions`);
  expect(run("standards").out).toContain("backend (1)");
  expect(run("deprecate", String(next))).toEqual({ out: `deprecated note ${next}; slot backend/auth has no standard until you approve one`, code: 0 }); // no confirm step
  expect(db.query("SELECT tier FROM notes WHERE id=?").get(next)).toEqual({ tier: "deprecated" });
  expect(run("slot-rename", "backend/auth", "backend/session").code).toBe(0);
  expect(run("digest").code).toBe(0);
  const actions = db.query("SELECT action, actor FROM audit WHERE action IN ('promote_standard','deprecate','slot_rename')").all();
  expect(actions).toEqual([{ action: "promote_standard", actor: "owner-cli" }, { action: "promote_standard", actor: "owner-cli" }, { action: "deprecate", actor: "owner-cli" }, { action: "slot_rename", actor: "owner-cli" }]);
});
