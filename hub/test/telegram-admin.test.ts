import { test, expect, afterEach, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { enroll, newInvite, authenticate, isLinked, link, revoke } from "../src/auth";
import { kvGet } from "../src/db";
import { DIGEST_EVERY_MS, maybeDigest, EFFECT_PARTY, handleBotCallback, handleMessage, notifyAskReply, notifyJoin, pollTelegram, setBotProfile, setOwnerCommands, type BotApi, type BotCtx } from "../src/telegram";

const OWNER = 42;
const calls: any[] = [];
let mid = 5000;
// Like Telegram: every button has exactly one action (callback_data, url, copy_text or disabled).
const oneAction = (kb?: any[][]) => {
  for (const b of kb?.flat() ?? []) if (["callback_data", "url", "copy_text", "disabled"].filter((k) => k in b).length !== 1) throw new Error(`button with not exactly one action: ${JSON.stringify(b)}`);
};
const tg: BotApi = {
  async send(text, id, extra) { oneAction(extra); calls.push({ m: "send", text, id }); return 900 + id; },
  async edit(mid, text, kb) { oneAction(kb); calls.push({ m: "edit", mid, text, kb }); },
  async answerCallback(id, text) { calls.push({ m: "answer", id, text }); },
  async say(text, nonce, kb, effect) { oneAction(kb); calls.push({ m: "say", text, nonce, kb, effect, mid: ++mid }); return mid; },
  async typing() { calls.push({ m: "typing" }); },
  async draft() { calls.push({ m: "draft" }); },
};
const db = openDb(":memory:");
let clock = 1_700_000_000_000;
const closed: string[] = [];
const conns: any = { get: (p: string) => (p === "on" ? { close: () => closed.push(p) } : undefined), connId: () => undefined, send: () => false };
const ctx: BotCtx = { db, conns, tg, ownerId: OWNER, now: () => clock };
const token = (n: string) => (enroll(db, newInvite(db, clock), n, clock) as { token: string }).token;
// Each test starts past the one-per-sender-per-hour tg_ignored audit window.
afterEach(() => { calls.length = 0; db.run("DELETE FROM audit"); clock += 3_600_001; });

const msg = (text: string, o: any = {}) =>
  ({ message_id: 1, date: Math.floor(clock / 1000), text, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, ...o });
const says = () => calls.filter((c) => c.m === "say");
const audits = (a: string) => db.query("SELECT peer, detail FROM audit WHERE action=?").all(a) as any[];
const tap = (data: string, message_id: number, from = OWNER, c = ctx) =>
  handleBotCallback(c, { id: "cb", from: { id: from }, data, message: { message_id, chat: { id: OWNER, type: "private" } } });

test("owner /peers in private chat gets a plain-text reply, /cmd@Bot form works, audited as owner-tg", async () => {
  token("on");
  await handleMessage(ctx, msg("/peers@ClaudeCrossBot"));
  expect(says().length).toBe(1);
  expect(says()[0].text).toContain("\u{1F7E2} on \u00B7 links: none");
  expect(says()[0].nonce).toBeUndefined();
  expect(db.query("SELECT actor FROM audit WHERE action='peers'").get()).toEqual({ actor: "owner-tg" });
});

test("non-owner message ignored silently with audit (sender id only, no text)", async () => {
  await handleMessage(ctx, msg("/invite secretword", { from: { id: 7 }, chat: { id: 7, type: "private" } }));
  expect(calls).toEqual([]);
  expect(audits("tg_ignored")).toEqual([{ peer: null, detail: "from=7" }]);
  expect(JSON.stringify(db.query("SELECT * FROM audit").all())).not.toContain("secretword");
  expect(db.query("SELECT count(*) c FROM invites WHERE used_at IS NULL AND expires_at>?").get(clock)).toEqual({ c: 0 });
});

test("group chat from owner ignored", async () => {
  await handleMessage(ctx, msg("/peers", { chat: { id: -100, type: "group" } }));
  await handleMessage(ctx, msg("/peers", { chat: { id: OWNER, type: "supergroup" } }));
  await handleMessage(ctx, msg("/peers", { chat: { id: 9, type: "private" } }));
  expect(calls).toEqual([]);
  expect(audits("tg_ignored").length).toBe(1); // all from the owner's id: one row per hour
});

test("old message ignored", async () => {
  await handleMessage(ctx, msg("/peers", { date: Math.floor(clock / 1000) - 121 }));
  await handleMessage(ctx, msg("/peers", { date: undefined }));
  await handleMessage(ctx, msg("/peers", { date: Math.floor(clock / 1000) + 121 })); // future-dated
  expect(calls).toEqual([]);
  expect(audits("tg_ignored")).toEqual([{ peer: null, detail: "from=42 stale_or_edited" }]);
  await handleMessage(ctx, msg("/peers", { date: Math.floor(clock / 1000) - 119 }));
  expect(says().length).toBe(1);
});

test("edited message ignored", async () => {
  await handleMessage(ctx, msg("/peers", { edit_date: Math.floor(clock / 1000) }));
  expect(calls).toEqual([]);
  expect(audits("tg_ignored").length).toBe(1);
});

test("forwarded or via-bot owner messages ignored", async () => {
  await handleMessage(ctx, msg("/invite", { forward_origin: { type: "user" } }));
  await handleMessage(ctx, msg("/invite", { forward_date: 1 }));
  await handleMessage(ctx, msg("/invite", { via_bot: { id: 1 } }));
  expect(calls).toEqual([]);
  expect(audits("tg_ignored")).toEqual([{ peer: null, detail: "from=42 forwarded" }]);
  expect(audits("invite")).toEqual([]);
});

test("tg_ignored: one row per sender per hour; purge drops rows older than 7 days", async () => {
  const { purge } = await import("../src/messages");
  const stranger = (id: number) => handleMessage(ctx, msg("/peers", { from: { id }, chat: { id, type: "private" } }));
  await stranger(8); await stranger(8); await stranger(9);
  expect(audits("tg_ignored").length).toBe(2);
  clock += 3_600_001;
  await stranger(8);
  expect(audits("tg_ignored").length).toBe(3);
  clock += 7 * 86_400_000 - 1000;
  await stranger(10);
  purge(db, clock);
  // rows older than 7 days are gone; the from=8 row written 1 h later is just under 7 days old and stays
  expect(audits("tg_ignored")).toEqual([{ peer: null, detail: "from=8" }, { peer: null, detail: "from=10" }]);
});

test("destructive requests and refused commands are audited (no argument text)", async () => {
  token("dr");
  await handleMessage(ctx, msg("/revoke dr"));
  expect(db.query("SELECT peer, actor FROM audit WHERE action='revoke_requested'").all()).toEqual([{ peer: "dr", actor: "owner-tg" }]);
  await handleMessage(ctx, msg("/rotate ghost-secretish"));
  await handleMessage(ctx, msg("/bogus"));
  expect(db.query("SELECT detail, actor FROM audit WHERE action='cmd_refused'").all()).toEqual([
    { detail: "rotate", actor: "owner-tg" }, { detail: "unknown", actor: "owner-tg" },
  ]);
  expect(JSON.stringify(db.query("SELECT * FROM audit").all())).not.toContain("secretish");
});

test("/help groups every owner command once under a heading, with how buttons, answers and replies work", async () => {
  const { COMMANDS } = await import("../src/commands");
  await handleMessage(ctx, msg("/help"));
  const t = says()[0].text;
  for (const h of ["\u{1F5A5}\ufe0f Machines", "\u{1F4AC} Talk to machines", "\u{1F4DD} Notes", "\u{1F4DA} Playbook", "\u{1F4A1} Tips"]) expect(t).toContain(`\n${h}\n`);
  for (const c of COMMANDS) if (c.command !== "help") expect(t.split("\n").filter((l: string) => l.startsWith(`/${c.command} `) || l === `/${c.command}`).length).toBe(1);
  expect(t).not.toContain("/staged");
  expect(t).toContain("Reply to a machine's message");
  expect(t).toContain("Reply for the whole /ask conversation");
});

test("unknown command and plain text get help", async () => {
  await handleMessage(ctx, msg("/start"));
  await handleMessage(ctx, msg("hello"));
  expect(says().length).toBe(2);
  for (const s of says()) expect(s.text).toContain("/invite");
});

const COPY = (line: string) => [[{ text: "\u{1F4CB} Copy installer", copy_text: { text: line }, style: "success" }]];
const lineOf = (s: any) => /^curl -fsSL https:\/\/hub\.authcha\.cloud\/install\.sh \| bash -s -- [A-Z2-7]{26} \S+$/m.exec(s.text)![0];
const codeOf = (s: any) => /bash -s -- ([A-Z2-7]{26}) /.exec(s.text)![1]!;

test("/invite asks for the name; the owner's next plain message is the name; reply has the line as text and on a Copy button", async () => {
  await handleMessage(ctx, msg("/invite"));
  expect(says()[0].text).toContain("Name for the new machine?");
  expect(db.query("SELECT count(*) c FROM invites WHERE used_at IS NULL AND expires_at>?").get(clock)).toEqual({ c: 0 });
  clock += 9 * 60_000; // within the 10-minute window
  await handleMessage(ctx, msg("Laptop")); // phone keyboards capitalise: lowercased
  const s = says()[1];
  const line = lineOf(s);
  expect(line).toEndWith(" laptop");
  expect(s.kb).toEqual(COPY(line));
  expect(s.nonce).toBeUndefined();
  expect(enroll(db, codeOf(s), "other", clock)).toEqual({ error: "bad_name" }); // bound to the name
  expect("token" in enroll(db, codeOf(s), "laptop", clock)).toBe(true);
  await handleMessage(ctx, msg("desk")); // waiting ended with the answer: plain text is help again
  expect(says()[2].text).toContain("/invite");
});

test("/invite <name> skips the question; taken and reserved names refused with a hint", async () => {
  await handleMessage(ctx, msg("/invite direct1"));
  expect(says()[0].kb).toEqual(COPY(lineOf(says()[0])));
  token("taken1");
  await handleMessage(ctx, msg("/invite taken1"));
  expect(says()[1].text).toBe("taken1 is already enrolled; use /rotate taken1 to give it a new token");
  expect(says()[1].kb).toBeUndefined();
  await handleMessage(ctx, msg("/invite hub-x"));
  expect(says()[2].text).toBe("hub-x is reserved");
});

test("awaiting name: a bad name keeps waiting; any slash command cancels; it expires after 10 minutes", async () => {
  await handleMessage(ctx, msg("/invite"));
  await handleMessage(ctx, msg("my laptop"));
  expect(says()[1].text).toContain("invalid peer name");
  expect(says()[1].text).toContain("Send another answer");
  await handleMessage(ctx, msg("box1"));
  expect(says()[2].kb).toEqual(COPY(lineOf(says()[2])));
  calls.length = 0;
  await handleMessage(ctx, msg("/invite"));
  await handleMessage(ctx, msg("/peers"));
  await handleMessage(ctx, msg("box2"));
  expect(says()[2].text).toContain("/invite"); // help, no invite
  calls.length = 0;
  await handleMessage(ctx, msg("/invite"));
  clock += 600_001;
  await handleMessage(ctx, msg("box3"));
  expect(says()[1].text).toContain("/invite");
  expect(says()[1].kb[0][0].text).toBe("\u2795 Invite a machine or teammate"); // help with the menu, no invite
});

test("awaiting name: R25 gates still apply (stranger, group, forwarded, stale messages are not taken as the name)", async () => {
  await handleMessage(ctx, msg("/invite"));
  await handleMessage(ctx, msg("evil1", { from: { id: 7 }, chat: { id: 7, type: "private" } }));
  await handleMessage(ctx, msg("evil2", { chat: { id: -100, type: "group" } }));
  await handleMessage(ctx, msg("evil3", { forward_origin: { type: "user" } }));
  await handleMessage(ctx, msg("evil4", { date: Math.floor(clock / 1000) - 121 }));
  expect(says().length).toBe(1);
  expect(db.query("SELECT count(*) c FROM invites WHERE used_at IS NULL AND expires_at>?").get(clock)).toEqual({ c: 0 });
  await handleMessage(ctx, msg("good1"));
  expect(lineOf(says()[1])).toEndWith(" good1");
});

test("/rotate reply has the installer line on a Copy button", async () => {
  token("rot1");
  await handleMessage(ctx, msg("/rotate rot1"));
  const s = says()[0];
  expect(lineOf(s)).toEndWith(" rot1");
  expect(s.kb).toEqual(COPY(lineOf(s)));
});

// Join notices list every active peer, so each test gets its own database.
const fresh = () => {
  const jdb = openDb(":memory:");
  return { jdb, jc: { ...ctx, db: jdb }, jtok: (n: string) => enroll(jdb, newInvite(jdb, clock), n, clock) };
};

test("join notice: Link buttons for unlinked active peers, already-linked shown, revoked omitted; taps link and re-arm a fresh nonce", async () => {
  const { jdb, jc, jtok } = fresh();
  for (const n of ["ja", "jb", "jc", "jd"]) jtok(n);
  link(jdb, "jn", "jb"); // pre-existing link (jn enrolls below)
  jdb.run("UPDATE peers SET revoked_at=1 WHERE name='jd'");
  jtok("jn");
  await notifyJoin(jc, "jn", false);
  const s = says()[0];
  expect(s.text).toBe("\u2705 jn joined\nAlready linked: jb");
  expect(JSON.stringify(s)).not.toContain("token");
  const nonce = /^l:([A-Za-z0-9_-]{22}):0$/.exec(s.kb[0][0].callback_data)![1];
  expect(s.kb).toEqual([
    [{ text: "\u{1F517} Link with ja", callback_data: `l:${nonce}:0`, style: "success" }], [{ text: "\u{1F517} Link with jc", callback_data: `l:${nonce}:1`, style: "success" }],
    [{ text: "\u{1F517} Link with all", callback_data: `l:${nonce}:a`, style: "success" }, { text: "\u2714\ufe0f Done", callback_data: `l:${nonce}:d`, style: "primary" }]]);
  expect(s.effect).toBe(EFFECT_PARTY); // 🎉
  await tap(`l:${nonce}:0`, s.mid, 7, jc); // not the owner
  await tap(`l:${nonce}:0`, s.mid + 1, OWNER, jc); // another message
  expect(isLinked(jdb, "jn", "ja")).toBe(false);
  expect(calls.filter((c) => c.m === "answer").map((c) => c.text)).toEqual(["not allowed", "stale button"]);
  jtok("je"); // joins after the notice: never offered by it
  await tap(`l:${nonce}:0`, s.mid, OWNER, jc);
  expect(isLinked(jdb, "jn", "ja")).toBe(true);
  const e = calls.filter((c) => c.m === "edit").at(-1);
  expect(e.mid).toBe(s.mid);
  expect(e.text).toBe("\u2705 jn joined\nlinked jn <-> ja\nAlready linked: ja, jb");
  const n2 = /^l:([A-Za-z0-9_-]{22}):0$/.exec(e.kb[0][0].callback_data)![1];
  expect(n2).not.toBe(nonce);
  expect(e.kb[0][0].text).toBe("\u{1F517} Link with jc");
  expect(e.kb.length).toBe(2); // jc, then all/done: no button for je
  await tap(`l:${nonce}:1`, s.mid, OWNER, jc); // the old nonce was single use
  expect(calls.at(-1)).toMatchObject({ m: "answer", text: "unknown or expired" });
  await tap(`l:${n2}:d`, s.mid, OWNER, jc);
  const done = calls.filter((c) => c.m === "edit").at(-1);
  expect(done.kb).toEqual([[{ text: "\u2714\ufe0f Done", disabled: {} }]]);
  expect(isLinked(jdb, "jn", "jc")).toBe(false);
  expect(jdb.query("SELECT actor FROM audit WHERE action='link'").all()).toEqual([{ actor: "owner-tg" }]);
});

test("join notice: Link with all links every peer listed in the notice (not later joiners) and removes the buttons; rotation and no peers get no buttons", async () => {
  const { jdb, jc, jtok } = fresh();
  for (const n of ["ka", "kb", "kc", "kn"]) jtok(n);
  await notifyJoin(jc, "kn", false);
  const s = says()[0];
  const all = s.kb.at(-1)[0].callback_data;
  expect(s.kb.at(-1)[0].text).toBe("\u{1F517} Link with all");
  jtok("kz"); // joins after the notice
  await tap(all, s.mid, OWNER, jc);
  for (const n of ["ka", "kb", "kc"]) expect(isLinked(jdb, "kn", n)).toBe(true);
  expect(isLinked(jdb, "kn", "kz")).toBe(false);
  const e = calls.filter((c) => c.m === "edit").at(-1);
  expect(e.kb).toEqual([[{ text: "\u2714\ufe0f Done", disabled: {} }]]);
  expect(e.text).toContain("linked kn <-> kc");
  await tap(all, s.mid, OWNER, jc);
  expect(calls.at(-1)).toMatchObject({ m: "answer", text: "unknown or expired" });
  calls.length = 0;
  await notifyJoin(jc, "kn", true);
  expect(says()[0]).toMatchObject({ text: "\u{1F504} kn rejoined with a new token", kb: undefined });
  jdb.run("DELETE FROM peers");
  jtok("solo");
  await notifyJoin(jc, "solo", false);
  expect(says()[1]).toMatchObject({ text: "\u2705 solo joined\nNo other machines to link yet.", kb: undefined });
});

test("join notice: at most 8 Link buttons, 'Link with these 8' links only those; link nonces expire after 10 minutes", async () => {
  const { jdb, jc, jtok } = fresh();
  for (let i = 0; i < 10; i++) jtok(`m${i}`);
  jtok("mn");
  await notifyJoin(jc, "mn", false);
  const s = says()[0];
  expect(s.kb.length).toBe(9);
  expect(s.text).toContain("2 more: use /link mn <peer>");
  expect(s.kb.at(-1)[0].text).toBe("\u{1F517} Link with these 8");
  await tap(s.kb[0][0].callback_data, s.mid, OWNER, jc); // m0
  const e = calls.filter((c) => c.m === "edit").at(-1);
  expect(e.kb.length).toBe(8); // m1..m7 and the last row; m8, m9 stay off the buttons
  expect(e.kb.at(-1)[0].text).toBe("\u{1F517} Link with these 7");
  expect(e.text).toContain("2 more: use /link mn <peer>");
  await tap(e.kb.at(-1)[0].callback_data, s.mid, OWNER, jc);
  for (let i = 0; i < 8; i++) expect(isLinked(jdb, "mn", `m${i}`)).toBe(true);
  for (const n of ["m8", "m9"]) expect(isLinked(jdb, "mn", n)).toBe(false);
  calls.length = 0;
  await notifyJoin(jc, "m9", false);
  const s2 = says()[0];
  clock += 600_001;
  await tap(s2.kb[0][0].callback_data, s2.mid, OWNER, jc);
  expect(isLinked(jdb, "m9", "m0")).toBe(false);
  expect(calls.filter((c) => c.m === "edit").at(-1).kb).toEqual([[{ text: "\u231B Expired", disabled: {} }]]);
});

const inChat = (data: string, message_id: number, chat: any = { id: OWNER, type: "private" }, from = OWNER, c = ctx) =>
  handleBotCallback(c, { id: "cb", from: { id: from }, data, message: { message_id, chat } });
const answers = () => calls.filter((c) => c.m === "answer").map((c) => c.text);

// The callback data of the button labelled `label` on a keyboard; b:<nonce>:<index> for menu and machine buttons.
const btn = (kb: any, label: string) => kb.flat().find((b: any) => b.text === label)!.callback_data as string;
const lastEdit = (mid: number) => calls.filter((c) => c.m === "edit" && c.mid === mid).at(-1);

test("/start, /help and plain text show the menu; a typing action precedes command replies", async () => {
  for (const t of ["/start", "/help", "hi"]) await handleMessage(ctx, msg(t));
  for (const s of says()) {
    expect(s.text).toStartWith("\u{1F44B} crosstalk hub");
    expect(s.text).toContain("/invite");
    expect(s.kb.flat().map((b: any) => [b.text, b.style])).toEqual([["\u2795 Invite a machine or teammate", "primary"], ["\u{1F5A5}\ufe0f Machines", "primary"], ["\u{1F4DD} Notes", "primary"], ["\u2753 Help", "primary"], ["\u{1F4AC} Ask a machine", "primary"],
      ["\u{1F4DA} Standards", "primary"], ["\u{1F5F3}\ufe0f Candidates", "primary"]]);
    const nonce = /^b:([A-Za-z0-9_-]{22}):0$/.exec(s.kb[0][0].callback_data)![1];
    expect(s.kb.flat().map((b: any) => b.callback_data)).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `b:${nonce}:${i}`));
  }
  expect(calls[0]).toEqual({ m: "typing" });
});

test("menu buttons: owner only, on the very message in the owner's private chat, single use, re-armed on each tap", async () => {
  token("menu1");
  await handleMessage(ctx, msg("/start"));
  const s = says()[0];
  const machines = btn(s.kb, "\u{1F5A5}\ufe0f Machines");
  calls.length = 0;
  await inChat(machines, s.mid, undefined, 7);
  await inChat(machines, s.mid, { id: -100, type: "group" });
  await inChat(machines, s.mid, { id: 9, type: "private" });
  await handleBotCallback(ctx, { id: "cb", from: { id: OWNER }, data: machines, message: { message_id: s.mid } }); // no chat at all
  expect(answers()).toEqual(["not allowed", "not allowed", "not allowed", "not allowed"]);
  expect(audits("tg_callback_rejected").length).toBe(4);
  await inChat(machines, s.mid + 1); // another message
  expect(answers().at(-1)).toBe("stale button");
  await inChat("b:../../x:0", s.mid);
  expect(answers().at(-1)).toBe("unknown or expired");
  expect(says()).toEqual([]);
  await inChat(machines, s.mid);
  expect(says()[0].text).toContain("menu1");
  const e = lastEdit(s.mid); // same text, fresh buttons
  expect(e.text).toBe(s.text);
  expect(btn(e.kb, "\u{1F5A5}\ufe0f Machines")).not.toBe(machines);
  await inChat(machines, s.mid); // the old nonce was single use
  expect(answers().at(-1)).toBe("unknown or expired");
  expect(says().length).toBe(1);
  await inChat(btn(e.kb, "\u{1F4DD} Notes"), s.mid);
  expect(says()[1].text).toMatch(/^(Latest notes:|no notes yet)/);
  const e2 = lastEdit(s.mid);
  await inChat(btn(e2.kb, "\u2753 Help"), s.mid);
  expect(says()[2].kb[0][0].text).toBe("\u2795 Invite a machine or teammate");
  await inChat(btn(lastEdit(s.mid).kb, "\u2795 Invite a machine or teammate"), s.mid);
  expect(says()[3].text).toContain("Name for the new machine?");
  await handleMessage(ctx, msg("menu2"));
  expect(lineOf(says()[4])).toEndWith(" menu2");
  // after 10 minutes a tap drops the dead buttons and says so
  const live = btn(lastEdit(s.mid).kb, "\u2753 Help");
  clock += 600_001;
  await inChat(live, s.mid);
  expect(answers().at(-1)).toBe("expired; send the command again");
  expect(lastEdit(s.mid)).toMatchObject({ text: s.text, kb: [[{ text: "\u231B Expired", disabled: {} }]] });
  expect(says().length).toBe(5);
});

test("/peers: status dots, Rotate/Link/Revoke for active machines only, single use and bound to the message; revoke goes through confirm", async () => {
  const { jdb, jc, jtok } = fresh();
  for (const n of ["on", "pa", "pb", "gone"]) jtok(n);
  link(jdb, "pa", "pb");
  jdb.run("UPDATE peers SET revoked_at=1 WHERE name='gone'");
  await handleMessage(jc, msg("/peers"));
  const s = says()[0];
  expect(s.text).toContain("\u{1F534} gone (revoked)");
  expect(s.text).toContain("\u{1F7E2} on \u00B7 links: none");
  expect(s.text).toContain("\u26AA pa \u00B7 links: pb \u00B7 notes: ");
  const nonce = /^b:([A-Za-z0-9_-]{22}):0$/.exec(s.kb[0][0].callback_data)![1];
  expect(s.kb.map((r: any) => r.map((b: any) => [b.text, b.callback_data, b.style]))[1]).toEqual([
    ["\u{1F501} Rotate pa", `b:${nonce}:3`, "primary"], ["\u{1F517} Link pa", `b:${nonce}:4`, "success"], ["\u26D4 Revoke pa", `b:${nonce}:5`, "danger"]]);
  expect(s.kb.length).toBe(4); // no buttons for the revoked machine, then the invite button
  expect(s.kb.at(-1)).toEqual([{ text: "\u2795 Invite a machine or teammate", callback_data: `b:${nonce}:9`, style: "primary" }]);
  // gates: stranger, other chat, other message, bad index
  await inChat(`b:${nonce}:5`, s.mid, undefined, 7, jc);
  await inChat(`b:${nonce}:5`, s.mid, { id: -100, type: "group" }, OWNER, jc);
  await inChat(`b:${nonce}:5`, s.mid + 1, undefined, OWNER, jc);
  await inChat(`b:${nonce}:99`, s.mid, undefined, OWNER, jc);
  expect(answers()).toEqual(["not allowed", "not allowed", "stale button", "unknown or expired"]);
  expect(says().length).toBe(1);
  // rotate: installer line with a Copy button, waiting for the machine; a replay of the same tap mints nothing
  await inChat(`b:${nonce}:3`, s.mid, undefined, OWNER, jc);
  const r = says()[1];
  expect(lineOf(r)).toEndWith(" pa");
  expect(r.text).toEndWith("\u23F3 Waiting for pa to rejoin\u2026");
  await inChat(`b:${nonce}:3`, s.mid, undefined, OWNER, jc);
  expect(answers().at(-1)).toBe("unknown or expired");
  expect(says().length).toBe(2);
  // link (from the re-armed list): a picker of the machines pa is not linked with yet
  await inChat(btn(lastEdit(s.mid).kb, "\u{1F517} Link pa"), s.mid, undefined, OWNER, jc);
  const l = says()[2];
  expect(l.text).toBe("\u{1F517} Link pa with\u2026\nAlready linked: pb");
  expect(l.kb[0][0].text).toBe("\u{1F517} Link with on");
  await tap(l.kb[0][0].callback_data, l.mid, OWNER, jc);
  expect(isLinked(jdb, "pa", "on")).toBe(true);
  // revoke: the existing confirm flow, single use and bound to its own message
  await inChat(btn(lastEdit(s.mid).kb, "\u26D4 Revoke pa"), s.mid, undefined, OWNER, jc);
  const v = says()[3];
  expect(v.text).toBe("Revoke pa? Its token stops working immediately.");
  expect(v.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(jdb.query("SELECT revoked_at FROM peers WHERE name='pa'").get()).toEqual({ revoked_at: null });
  await tap(`c:${v.nonce}`, s.mid, OWNER, jc); // the list's message, not the confirm's
  expect(answers().at(-1)).toBe("stale button");
  await tap(`c:${v.nonce}`, v.mid, OWNER, jc);
  expect(jdb.query("SELECT revoked_at FROM peers WHERE name='pa'").get()).not.toEqual({ revoked_at: null });
  await tap(`c:${v.nonce}`, v.mid, OWNER, jc);
  expect(answers().at(-1)).toBe("unknown or expired");
  // the buttons expire after 10 minutes
  clock += 600_001;
  await inChat(btn(lastEdit(s.mid).kb, "\u{1F501} Rotate on"), s.mid, undefined, OWNER, jc);
  expect(answers().at(-1)).toBe("expired; send the command again");
  expect(says().length).toBe(4);
});

test("/peers: at most 8 machines get buttons; no machines offers an Invite button", async () => {
  const { jdb, jc, jtok } = fresh();
  await handleMessage(jc, msg("/peers"));
  expect(says()[0]).toMatchObject({ text: "No machines yet. Invite your first one:", kb: [[{ text: "\u2795 Invite a machine or teammate" }]] });
  for (let i = 0; i < 10; i++) jtok(`q${i}`);
  await handleMessage(jc, msg("/peers"));
  expect(says()[1].kb.length).toBe(9); // 8 machines, then the invite button
  expect(says()[1].text).toContain("2 more: use /rotate, /link or /revoke with a name");
  jdb.close();
});

test("Invite a machine or teammate (menu and /peers) runs the invite flow: name question, then the installer line on a Copy button; owner-only", async () => {
  const { jc, jtok } = fresh();
  jtok("ta");
  for (const start of ["/start", "/peers"]) {
    calls.length = 0;
    await handleMessage(jc, msg(start));
    const s = says()[0];
    expect(s.kb.flat().filter((x: any) => x.text.includes("Invite")).length).toBe(1); // one invite button, not two
    const b = btn(s.kb, "\u2795 Invite a machine or teammate");
    await inChat(b, s.mid, undefined, 7, jc); // a stranger
    await inChat(b, s.mid, { id: -100, type: "group" }, OWNER, jc);
    expect(answers()).toEqual(["not allowed", "not allowed"]);
    expect(says().length).toBe(1);
    await inChat(b, s.mid, undefined, OWNER, jc);
    expect(says()[1].text).toContain("Name for the new machine?");
    await handleMessage(jc, msg(start === "/start" ? "mate1" : "mate2"));
    expect(says()[2].kb[0][0]).toMatchObject({ text: "\u{1F4CB} Copy installer", copy_text: { text: expect.stringContaining(start === "/start" ? " mate1" : " mate2") } });
  }
});

test("bare commands ask instead of printing usage: pickers for rotate/revoke/link, questions for the rest; answers keep their case only where it matters", async () => {
  const { jdb, jc, jtok } = fresh();
  for (const n of ["ba", "bb"]) jtok(n);
  await handleMessage(jc, msg("/rotate"));
  const s = says()[0];
  expect(s.text).toContain("Which machine gets a new token?");
  expect(s.kb.map((r: any) => r[0].text)).toEqual(["\u{1F501} ba", "\u{1F501} bb"]);
  await inChat(s.kb[1][0].callback_data, s.mid, undefined, OWNER, jc);
  expect(lineOf(says()[1])).toEndWith(" bb");
  await handleMessage(jc, msg("ba")); // the tap ended the wait: plain text is help again
  expect(says()[2].kb[0][0].text).toBe("\u2795 Invite a machine or teammate");
  await handleMessage(jc, msg("/revoke"));
  expect(says()[3].kb[0][0]).toMatchObject({ text: "\u26D4 ba", style: "danger" });
  await handleMessage(jc, msg("Ba")); // answered by name, lowercased: confirm flow
  expect(says()[4]).toMatchObject({ text: "Revoke ba? Its token stops working immediately.", nonce: expect.any(String) });
  await handleMessage(jc, msg("/link"));
  expect(says()[5].kb[0][0]).toMatchObject({ text: "\u{1F517} ba", style: "success" });
  await handleMessage(jc, msg("BA bb"));
  expect(says()[6].text).toBe("linked ba <-> bb");
  await handleMessage(jc, msg("/unlink"));
  expect(says()[7].text).toContain("Which two machines should be unlinked?");
  expect(says()[7].kb).toBeUndefined();
  await handleMessage(jc, msg("ba bb"));
  expect(says()[8].nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  await handleMessage(jc, msg("/announce"));
  expect(says()[9].text).toContain("What should every machine hear?");
  await handleMessage(jc, msg("Deploy at 5 PM\nThanks"));
  expect(says()[10].text).toBe("queued for 2 peers");
  expect((jdb.query("SELECT body FROM messages ORDER BY id DESC LIMIT 1").get() as any).body).toContain("Deploy at 5 PM\nThanks");
  await handleMessage(jc, msg("/note-visibility")); // the dash form waits like the underscore one
  expect(says()[11].text).toContain("Which note and level?");
  await handleMessage(jc, msg("999 private"));
  expect(says()[12].text).toContain("no such note"); // two arguments reached the command
  calls.length = 0;
  await handleMessage(jc, msg("/promote"));
  await handleMessage(jc, msg("x1"));
  expect(says()[1].text).toContain("Send another answer");
});

test("rotate progress: the installer message turns into rejoined, with no Copy button", async () => {
  token("rp1");
  await handleMessage(ctx, msg("/rotate rp1"));
  const s = says()[0];
  await notifyJoin(ctx, "rp1", true);
  const e = calls.find((c) => c.m === "edit");
  expect(e).toEqual({ m: "edit", mid: s.mid, text: s.text.replace("\u23F3 Waiting for rp1 to rejoin\u2026", "\u{1F504} rp1 rejoined"), kb: undefined });
  expect(says()[1].text).toBe("\u{1F504} rp1 rejoined with a new token");
  calls.length = 0;
  await notifyJoin(ctx, "rp1", true); // once only
  expect(calls.some((c) => c.m === "edit")).toBe(false);
});

test("revoke requires confirm; confirm by owner executes; cancel and expired nonce do not; non-owner confirm ignored; confirm on a different message id ignored", async () => {
  const t = token("victim");
  const ask = async () => {
    calls.length = 0;
    await handleMessage(ctx, msg("/revoke victim"));
    const s = says()[0];
    expect(s.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    return s as { nonce: string; mid: number };
  };
  let s = await ask();
  expect(authenticate(db, t)).toBe("victim");
  // non-owner tap: rejected, nonce not consumed
  await tap(`c:${s.nonce}`, s.mid, 7);
  expect(calls.at(-1)).toEqual({ m: "answer", id: "cb", text: "not allowed" });
  // tap from another message: stale, not consumed
  await tap(`c:${s.nonce}`, s.mid + 1);
  expect(calls.at(-1).text).toBe("stale button");
  expect(authenticate(db, t)).toBe("victim");
  // cancel consumes
  await tap(`x:${s.nonce}`, s.mid);
  expect(calls.find((c) => c.m === "edit")).toMatchObject({ mid: s.mid, text: "Cancelled.", kb: [[{ text: "\u2716\ufe0f Cancelled", disabled: {} }]] });
  await tap(`c:${s.nonce}`, s.mid);
  expect(calls.at(-1).text).toBe("unknown or expired");
  expect(authenticate(db, t)).toBe("victim");
  // expired
  s = await ask();
  clock += 120_001;
  await tap(`c:${s.nonce}`, s.mid);
  expect(authenticate(db, t)).toBe("victim");
  expect(calls.find((c) => c.m === "edit").text).toContain("Expired");
  expect(calls.find((c) => c.m === "edit").kb).toEqual([[{ text: "\u231B Expired", disabled: {} }]]);
  // owner confirm on the right message executes, once
  s = await ask();
  await tap(`c:${s.nonce}`, s.mid);
  expect(authenticate(db, t)).toBeNull();
  expect(calls.find((c) => c.m === "edit")).toMatchObject({ mid: s.mid, text: "revoked victim", kb: [[{ text: "\u2705 Confirmed", disabled: {} }]] });
  expect(db.query("SELECT actor FROM audit WHERE action='revoke' AND peer='victim'").get()).toEqual({ actor: "owner-tg" });
  await tap(`c:${s.nonce}`, s.mid);
  expect(calls.at(-1).text).toBe("unknown or expired");
});

test("unpublish requires confirm in Telegram", async () => {
  const id = Number(db.query("INSERT INTO notes(author,kind,title,body,tags,visibility) VALUES('x','learning','t','b','','linked')").run().lastInsertRowid);
  await handleMessage(ctx, msg(`/unpublish ${id}`));
  const s = says()[0];
  expect(s.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).not.toBeNull();
  await tap(`c:${s.nonce}`, s.mid);
  expect(db.query("SELECT 1 FROM notes WHERE id=?").get(id)).toBeNull();
  expect(calls.find((c) => c.m === "edit")).toMatchObject({ mid: s.mid, text: `unpublished note ${id}` });
  calls.length = 0;
  const v = Number(db.query("INSERT INTO notes(author,kind,title,body,tags,visibility) VALUES('x','learning','t','b','','linked')").run().lastInsertRowid);
  await handleMessage(ctx, msg(`/note_visibility ${v} private`));
  expect(says()[0].text).toBe(`note ${v} visibility: private`);
});

test("unlink requires confirm; revoke of a live peer closes its socket", async () => {
  token("u1"); token("u2"); link(db, "u1", "u2");
  await handleMessage(ctx, msg("/unlink u1 u2"));
  const s = says()[0];
  expect(isLinked(db, "u1", "u2")).toBe(true);
  await tap(`c:${s.nonce}`, s.mid);
  expect(isLinked(db, "u1", "u2")).toBe(false);
  calls.length = 0;
  await handleMessage(ctx, msg("/revoke on"));
  const r = says()[0];
  await tap(`c:${r.nonce}`, r.mid);
  expect(closed).toEqual(["on"]);
});

test("a:/d: callbacks still go to approvals; malformed c: data is unknown", async () => {
  await tap("a:999", 1);
  expect(calls.at(-1).text).toBe("unknown request");
  await tap("c:../../x", 1);
  expect(calls.at(-1).text).toBe("unknown or expired");
});

test("replies capped at 4000 chars", async () => {
  for (let i = 0; i < 200; i++) db.run(`INSERT INTO peers(name,token_hash,created_at) VALUES('bulk-peer-name-${i}','h${i}',0)`);
  await handleMessage(ctx, msg("/peers"));
  expect(says()[0].text.length).toBeLessThanOrEqual(4000);
});

const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(10); };

test("pollTelegram asks for messages too and routes message / edited_message to onMessage", async () => {
  const bodies: any[] = [];
  const got: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (_u: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return Response.json({ ok: true, result: [{ update_id: 1, message: { text: "m" } }, { update_id: 2, edited_message: { text: "e", edit_date: 1 } }] });
    await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  }) as any);
  const stop = pollTelegram("T", () => {}, 5, (m) => void got.push(m));
  await until(() => bodies.length >= 2);
  stop(); f.mockRestore();
  expect(bodies[0].allowed_updates).toEqual(["callback_query", "message"]);
  expect(got.map((m) => m.text)).toEqual(["m", "e"]);
});

test("poll offset persisted: a restart resumes after the last handled update and does not re-run it", async () => {
  const d = openDb(":memory:");
  const handled: any[] = [], offsets: number[] = [];
  const ups = [{ update_id: 10, message: { text: "/invite" } }, { update_id: 11, callback_query: { id: "c", from: { id: 1 }, data: "a:1" } }];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (_u: any, init: any) => {
    const off = JSON.parse(init.body).offset;
    offsets.push(off);
    const res = ups.filter((u) => u.update_id >= off); // Telegram semantics: confirm everything below offset
    if (res.length) return Response.json({ ok: true, result: res });
    await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  }) as any);
  let stop = pollTelegram("T", (cb) => void handled.push(cb.data), 5, (m) => void handled.push(m.text), d);
  await until(() => offsets.length >= 2);
  stop();
  expect(offsets).toEqual([0, 12]);
  expect(handled).toEqual(["/invite", "a:1"]);
  offsets.length = 0;
  stop = pollTelegram("T", (cb) => void handled.push(cb.data), 5, (m) => void handled.push(m.text), d);
  await until(() => offsets.length >= 1);
  stop(); f.mockRestore();
  expect(offsets[0]).toBe(12);
  expect(handled).toEqual(["/invite", "a:1"]);
});

test("poll offset: a message's update id is persisted before its command runs, a callback's after", async () => {
  const d = openDb(":memory:");
  const seen: any[] = [];
  const ups = [{ update_id: 20, message: { text: "/announce hi" } }, { update_id: 21, callback_query: { id: "c", data: "a:1" } }];
  let first = true;
  const f = spyOn(globalThis, "fetch").mockImplementation((async (_u: any, init: any) => {
    const off = JSON.parse(init.body).offset;
    const res = ups.filter((u) => u.update_id >= off);
    if (res.length && first) { first = false; return Response.json({ ok: true, result: res }); }
    await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  }) as any);
  const kv = () => (d.query("SELECT value FROM kv WHERE key='tg_last_update_id'").get() as any)?.value ?? null;
  // The message handler never finishes: the hub "crashes" while running /announce.
  const stop = pollTelegram("T", (cb) => void seen.push(["cb", cb.data, kv()]), 5, (m) => { seen.push(["msg", m.text, kv()]); return new Promise(() => {}); }, d);
  await until(() => seen.length >= 1);
  stop(); f.mockRestore();
  expect(seen).toEqual([["msg", "/announce hi", "20"]]);
  expect(kv()).toBe("20"); // a restart resumes at 21: the handled /announce is not replayed
});

test("poll offset: a callback's update id is persisted only after it is handled", async () => {
  const d = openDb(":memory:");
  const seen: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (_u: any, init: any) => {
    if (JSON.parse(init.body).offset === 0) return Response.json({ ok: true, result: [{ update_id: 30, callback_query: { id: "c", data: "a:1" } }] });
    await new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  }) as any);
  const kv = () => (d.query("SELECT value FROM kv WHERE key='tg_last_update_id'").get() as any)?.value ?? null;
  const stop = pollTelegram("T", () => void seen.push(kv()), 5, () => {}, d);
  await until(() => kv() === "30");
  stop(); f.mockRestore();
  expect(seen).toEqual([null]);
});

test("setBotProfile sets the bot's name, description and short description, each best effort, never logging the token", async () => {
  const TOKEN = "123456:SECRET-bot-token";
  const sent: any[] = [], logged: string[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    const m = String(u).split("/").at(-1);
    sent.push({ m, b: JSON.parse(init.body) });
    if (m === "setMyName") return Response.json({ ok: false, error_code: 429 }, { status: 429 }); // rate-limited across restarts
    if (m === "setMyDescription") throw new Error(`connect failed: https://api.telegram.org/bot${TOKEN}/setMyDescription`);
    return Response.json({ ok: true, result: true });
  }) as any);
  await setBotProfile(TOKEN, (m) => logged.push(m)); // resolves even though two calls failed
  f.mockRestore();
  expect(sent.map((x) => x.m).sort()).toEqual(["setMyDescription", "setMyName", "setMyShortDescription"]);
  expect(sent.find((x) => x.m === "setMyName").b).toEqual({ name: "crosstalk" });
  const d = sent.find((x) => x.m === "setMyDescription").b.description, sd = sent.find((x) => x.m === "setMyShortDescription").b.short_description;
  expect(d).toBe(sd);
  expect(sd.length).toBeGreaterThan(20);
  expect(sd.length).toBeLessThanOrEqual(120); // Telegram's limit for the short description
  expect(sd).not.toContain("\n");
  expect(logged.length).toBe(2);
  expect(logged.join("\n")).not.toContain("SECRET");
  expect(logged.join("\n")).toContain("setMyName");
});

const NP = { link_preview_options: { is_disabled: true } };
test("setOwnerCommands scopes the command list to the owner's chat; say sends plain text with confirm buttons", async () => {
  const sent: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    sent.push({ m: String(u).split("/").at(-1), b: JSON.parse(init.body) });
    return Response.json({ ok: true, result: { message_id: 77 } });
  }) as any);
  await setOwnerCommands("T", OWNER);
  const { fetchTelegram } = await import("../src/telegram");
  const api = fetchTelegram("T", OWNER);
  expect(await api.say("hi", "N")).toBe(77);
  await api.say("plain");
  await api.say("line", undefined, [[{ text: "Copy", copy_text: { text: "curl x" } }]]);
  await api.edit(5, "e", [[{ text: "L", callback_data: "l:n:0" }]]);
  await api.edit(5, "e2");
  await api.send("req", 3);
  f.mockRestore();
  expect(sent[6].b.reply_markup).toEqual({ inline_keyboard: [[
    { text: "\u2705 Allow", callback_data: "a:3", style: "success" }, { text: "\u26D4 Deny", callback_data: "d:3", style: "danger" }]] });
  expect(sent[3].b).toEqual({ chat_id: OWNER, ...NP, text: "line", reply_markup: { inline_keyboard: [[{ text: "Copy", copy_text: { text: "curl x" } }]] } });
  expect(sent[4].b).toEqual({ chat_id: OWNER, ...NP, message_id: 5, text: "e", reply_markup: { inline_keyboard: [[{ text: "L", callback_data: "l:n:0" }]] } });
  expect(sent[5].b).toEqual({ chat_id: OWNER, ...NP, message_id: 5, text: "e2" });
  for (const x of sent) expect(x.b.parse_mode).toBeUndefined();
  // R25: Telegram never fetches a link preview of a URL a peer chose
  for (const x of sent.filter((x) => x.m === "sendMessage" || x.m === "editMessageText")) expect(x.b.link_preview_options).toEqual({ is_disabled: true });
  expect(sent[0].m).toBe("setMyCommands");
  expect(sent[0].b.scope).toEqual({ type: "chat", chat_id: OWNER });
  expect(sent[0].b.commands.map((c: any) => c.command)).toContain("revoke");
  expect(sent[0].b.commands.map((c: any) => c.command)).not.toContain("staged"); // the batch card's Show buttons only
  expect(sent[1].b).toEqual({ chat_id: OWNER, ...NP, text: "hi", reply_markup: { inline_keyboard: [[
    { text: "\u2705 Confirm", callback_data: "c:N", style: "danger" }, { text: "\u2716\ufe0f Cancel", callback_data: "x:N", style: "primary" }]] } });
  expect(sent[2].b).toEqual({ chat_id: OWNER, ...NP, text: "plain" });
});

test("say with an effect sends message_effect_id; a 400 for it is retried once without; other failures are not retried; typing is a chat action", async () => {
  const { fetchTelegram, EFFECT_PARTY, EFFECT_THUMBS } = await import("../src/telegram");
  expect([EFFECT_PARTY, EFFECT_THUMBS]).toEqual(["5046509860389126442", "5107584321108051014"]);
  const sent: any[] = [];
  let fail: number | null = 400;
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    const b = JSON.parse(init.body);
    sent.push({ m: String(u).split("/").at(-1), b });
    if (b.message_effect_id && fail) return Response.json({ ok: false, description: "EFFECT_ID_INVALID" }, { status: fail });
    return Response.json({ ok: true, result: { message_id: 78 } });
  }) as any);
  const api = fetchTelegram("T", OWNER);
  expect(await api.say("party", undefined, undefined, EFFECT_PARTY)).toBe(78);
  expect(sent.map((x) => x.b)).toEqual([
    { chat_id: OWNER, ...NP, text: "party", message_effect_id: EFFECT_PARTY }, { chat_id: OWNER, ...NP, text: "party" }]);
  sent.length = 0; fail = 500;
  await expect(api.say("x", undefined, undefined, EFFECT_THUMBS)).rejects.toThrow("http 500");
  expect(sent.length).toBe(1);
  sent.length = 0; fail = null;
  await api.say("ok", undefined, undefined, EFFECT_THUMBS);
  expect(sent.length).toBe(1);
  await api.typing!();
  f.mockRestore();
  expect(sent[1]).toEqual({ m: "sendChatAction", b: { chat_id: OWNER, action: "typing" } });
});

test("a 400 on a styled keyboard or an effect is retried once without style and effect; approvals, keyboards and edits still deliver", async () => {
  const { fetchTelegram, EFFECT_PARTY } = await import("../src/telegram");
  const sent: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    const b = JSON.parse(init.body);
    sent.push({ m: String(u).split("/").at(-1), b });
    const styled = JSON.stringify(b.reply_markup ?? {}).includes('"style"');
    if (styled || b.message_effect_id || b.text === "plain400") return Response.json({ ok: false }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: 79 } });
  }) as any);
  const api = fetchTelegram("T", OWNER);
  expect(await api.send("req", 4)).toBe(79);
  expect(sent[1].b.reply_markup).toEqual({ inline_keyboard: [[{ text: "\u2705 Allow", callback_data: "a:4" }, { text: "\u26D4 Deny", callback_data: "d:4" }]] });
  expect(await api.say("kb", undefined, [[{ text: "C", copy_text: { text: "x" }, style: "success" }]], EFFECT_PARTY)).toBe(79);
  expect(sent[3].b).toEqual({ chat_id: OWNER, ...NP, text: "kb", reply_markup: { inline_keyboard: [[{ text: "C", copy_text: { text: "x" } }]] } });
  expect(await api.say("confirm?", "N")).toBe(79);
  expect(sent[5].b.reply_markup.inline_keyboard[0][0]).toEqual({ text: "\u2705 Confirm", callback_data: "c:N" });
  await api.edit(5, "e", [[{ text: "L", callback_data: "l:n:0", style: "success" }]]);
  expect(sent[7]).toEqual({ m: "editMessageText", b: { chat_id: OWNER, ...NP, message_id: 5, text: "e", reply_markup: { inline_keyboard: [[{ text: "L", callback_data: "l:n:0" }]] } } });
  sent.length = 0;
  await expect(api.say("plain400")).rejects.toThrow("http 400"); // nothing cosmetic to strip: no retry
  f.mockRestore();
  expect(sent.length).toBe(1);
});

test("a 400 on a keyboard with a disabled outcome button is retried once without it (the keyboard goes); other buttons stay", async () => {
  const { fetchTelegram } = await import("../src/telegram");
  const sent: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    const b = JSON.parse(init.body);
    sent.push({ m: String(u).split("/").at(-1), b });
    if (JSON.stringify(b.reply_markup ?? {}).includes('"disabled"')) return Response.json({ ok: false }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: 80 } });
  }) as any);
  const api = fetchTelegram("T", OWNER);
  await api.edit(5, "done", [[{ text: "\u2705 Allowed", disabled: {} }]]);
  expect(sent.map((s) => s.m)).toEqual(["editMessageText", "editMessageText"]);
  expect(sent[1].b).toEqual({ chat_id: OWNER, ...NP, message_id: 5, text: "done" }); // no reply_markup: Telegram removes the keyboard
  sent.length = 0;
  await api.edit(6, "mixed", [[{ text: "x", disabled: {} }, { text: "L", callback_data: "l:n:0", style: "success" }], [{ text: "y", disabled: {} }]]);
  expect(sent[1].b.reply_markup).toEqual({ inline_keyboard: [[{ text: "L", callback_data: "l:n:0" }]] });
  f.mockRestore();
});

test("the outcome button is display only: a confirm whose edit fails is still single use", async () => {
  token("ed1");
  await handleMessage(ctx, msg("/revoke ed1"));
  const s = says()[0];
  const err = spyOn(console, "error").mockImplementation(() => {});
  const failing: BotCtx = { ...ctx, tg: { ...tg, async edit() { throw new Error("telegram editMessageText: http 400"); } } };
  await tap(`x:${s.nonce}`, s.mid, OWNER, failing);
  await tap(`c:${s.nonce}`, s.mid, OWNER, failing);
  err.mockRestore();
  expect(answers()).toEqual(["ok", "unknown or expired"]);
  expect(db.query("SELECT revoked_at FROM peers WHERE name='ed1'").get()).toEqual({ revoked_at: null });
});

test("a confirmed command that no longer applies shows Not done, not Confirmed", async () => {
  token("nd1");
  await handleMessage(ctx, msg("/revoke nd1"));
  const s = says()[0];
  revoke(db, "nd1", clock); // revoked out of band (crossctl-admin) before the tap
  await tap(`c:${s.nonce}`, s.mid);
  expect(calls.find((c) => c.m === "edit").kb).toEqual([[{ text: "\u26A0\ufe0f Not done", disabled: {} }]]);
});

test("link and confirm taps also need the owner's private chat", async () => {
  token("cc1");
  await handleMessage(ctx, msg("/revoke cc1"));
  const s = says()[0];
  for (const chat of [undefined, { id: -100, type: "group" }])
    await handleBotCallback(ctx, { id: "cb", from: { id: OWNER }, data: `c:${s.nonce}`, message: { message_id: s.mid, ...(chat && { chat }) } });
  expect(answers()).toEqual(["not allowed", "not allowed"]);
  expect(db.query("SELECT revoked_at FROM peers WHERE name='cc1'").get()).toEqual({ revoked_at: null });
  await tap(`c:${s.nonce}`, s.mid);
  expect(db.query("SELECT revoked_at FROM peers WHERE name='cc1'").get()).not.toEqual({ revoked_at: null });
});

test("partial arguments: /link <one> opens the link picker, /visibility <peer> offers the levels", async () => {
  const { jdb, jc, jtok } = fresh();
  for (const n of ["va", "vb"]) jtok(n);
  await handleMessage(jc, msg("/link va"));
  const l = says()[0];
  expect(l.text).toBe("\u{1F517} Link va with\u2026");
  await tap(l.kb[0][0].callback_data, l.mid, OWNER, jc);
  expect(isLinked(jdb, "va", "vb")).toBe(true);
  await handleMessage(jc, msg("/visibility vb"));
  const v = says()[1];
  expect(v.text).toContain("vb");
  expect(v.kb.flat().map((b: any) => b.text)).toEqual(["\u{1F512} private", "\u{1F517} linked", "\u{1F30D} all"]);
  await tap(btn(v.kb, "\u{1F30D} all"), v.mid, OWNER, jc);
  expect(says()[2].text).toBe("vb max visibility: all");
  await handleMessage(jc, msg("/link ghost")); // not an active machine: usage as before
  expect(says()[3].text).toBe("usage: /link <a> <b>");
});

test("TG_FAKE main: stdin message lines are routed as owner messages; fake sends print message_id, keyboards and Copy buttons; enroll notice and link taps work", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "fakebot-")), "hub.db");
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = free.port; free.stop(true);
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { ...process.env, TG_FAKE: "1", TG_OWNER_ID: String(OWNER), HUB_DB: path, HUB_PORT: String(port) }, stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const reader = p.stdout.getReader();
  let buf = "";
  const next = async (): Promise<any> => {
    const end = Date.now() + 5000;
    while (!buf.includes("\n") && Date.now() < end) {
      const r = await Promise.race([reader.read(), Bun.sleep(5000).then(() => ({ done: true, value: undefined }))]);
      if (r.done) break;
      buf += new TextDecoder().decode(r.value);
    }
    const i = buf.indexOf("\n");
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    return JSON.parse(line);
  };
  const send = (o: unknown) => { p.stdin.write(JSON.stringify(o) + "\n"); p.stdin.flush(); };
  const owner = (text: string) => send({ message: { message_id: 2, date: Math.floor(Date.now() / 1000), text, from: { id: OWNER }, chat: { id: OWNER, type: "private" } } });
  const enrollHttp = async (code: string, name: string) => {
    for (let i = 0; i < 50; i++) {
      try { return await (await fetch(`http://127.0.0.1:${port}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, name }) })).json(); } catch { await Bun.sleep(100); }
    }
  };
  try {
    send({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), text: "/peers", from: { id: 7 }, chat: { id: 7, type: "private" } } });
    owner("/invite");
    expect(await next()).toMatchObject({ type: "say", message_id: expect.any(Number), text: expect.stringContaining("Name for the new machine?") });
    owner("fa");
    const inv = await next();
    expect(inv.text).toContain("install.sh | bash -s -- ");
    const line = inv.keyboard[0][0].copy_text.text;
    expect(line).toEndWith(" fa");
    expect(inv.text).toContain(line);
    expect(inv.text).toEndWith("\u23F3 Waiting for fa to join\u2026");
    expect(Object.keys(await enrollHttp(line.split(" ").at(-2), "fa"))).toEqual(["token"]);
    const e = await next(); // the installer message turns from waiting into joined, without its Copy button
    expect(e).toEqual({ type: "edit", messageId: inv.message_id, text: inv.text.replace("\u23F3 Waiting for fa to join\u2026", "\u2705 fa joined") });
    expect(await next()).toMatchObject({ type: "say", text: "\u2705 fa joined\nNo other machines to link yet.", effect: "5046509860389126442" });
    owner("/invite fb");
    const code = (await next()).keyboard[0][0].copy_text.text.split(" ").at(-2);
    await enrollHttp(code, "fb");
    expect((await next()).type).toBe("edit");
    const j = await next();
    expect(j.text).toBe("\u2705 fb joined");
    expect(JSON.stringify(j)).not.toContain("token");
    send({ id: "cb1", from: { id: OWNER }, data: j.keyboard[0][0].callback_data, message: { message_id: j.message_id, chat: { id: OWNER, type: "private" } } });
    expect(await next()).toMatchObject({ type: "edit", messageId: j.message_id, text: "\u2705 fb joined\nlinked fb <-> fa\nAlready linked: fa" });
    expect(await next()).toMatchObject({ type: "answer", id: "cb1", text: "ok" });
  } finally { p.kill(); }
  const d = openDb(path);
  expect(d.query("SELECT detail FROM audit WHERE action='tg_ignored'").all()).toEqual([{ detail: "from=7" }]);
  expect(d.query("SELECT count(*) c FROM links").get()).toEqual({ c: 2 });
  d.close();
});

test("restart persistence: confirm, menu, link buttons and the awaited answer survive a restart; still single use", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "tgp-")), "hub.db");
  const d1 = openDb(file);
  const c1: BotCtx = { ...ctx, db: d1 };
  const tok = (n: string) => enroll(d1, newInvite(d1, clock), n, clock);
  tok("pa"); tok("pb");
  await handleMessage(c1, msg("/revoke pa"));
  const confirm = says().at(-1);
  await handleMessage(c1, msg("/start"));
  const menu = says().at(-1);
  await notifyJoin(c1, "pb", false);
  const join_ = says().at(-1);
  await handleMessage(c1, msg("/invite")); // now awaiting the name
  d1.close();
  calls.length = 0;
  // A fresh module instance: nothing kept in memory, only the database.
  const fresh = await import("../src/telegram.ts?restart");
  const d2 = openDb(file);
  const c2: BotCtx = { ...ctx, db: d2 };
  const tap2 = (data: string, message_id: number) =>
    fresh.handleBotCallback(c2, { id: "cb", from: { id: OWNER }, data, message: { message_id, chat: { id: OWNER, type: "private" } } });
  await fresh.handleMessage(c2, msg("newbox"));
  expect(says().at(-1).text).toContain("curl -fsSL https://hub.authcha.cloud/install.sh | bash -s -- ");
  await tap2(`c:${confirm.nonce}`, confirm.mid);
  expect(d2.query("SELECT revoked_at FROM peers WHERE name='pa'").get()).not.toEqual({ revoked_at: null });
  await tap2(`c:${confirm.nonce}`, confirm.mid);
  expect(calls.at(-1)).toEqual({ m: "answer", id: "cb", text: "unknown or expired" });
  await tap2(menu.kb[0][1].callback_data, menu.mid); // Machines
  expect(calls.some((c) => c.m === "say" && c.text.startsWith("\u{1F5A5}️ Machines"))).toBe(true);
  await tap2(menu.kb[0][1].callback_data, menu.mid);
  expect(calls.at(-1).text).toBe("unknown or expired");
  const linkAll = join_.kb.at(-1)[0].callback_data;
  expect(linkAll).toMatch(/^l:.*:a$/);
  await tap2(linkAll, join_.mid);
  expect(isLinked(d2, "pb", "pa")).toBe(false); // pa was revoked meanwhile: re-validated, not linked
  await tap2(linkAll, join_.mid);
  expect(calls.at(-1).text).toBe("unknown or expired");
  d2.close();
});

test("the fake Telegram refuses a button with no action or two", () => {
  expect(() => oneAction([[{ text: "x" }]])).toThrow("not exactly one action");
  expect(() => oneAction([[{ text: "x", callback_data: "a", disabled: {} }]])).toThrow("not exactly one action");
  expect(() => oneAction([[{ text: "x", disabled: {} }, { text: "y", copy_text: { text: "z" } }]])).not.toThrow();
});

test("purge drops expired bot state from kv, keeps live state and other keys", async () => {
  const { purge } = await import("../src/messages");
  await handleMessage(ctx, msg("/start"));
  const keys = () => (db.query("SELECT key FROM kv WHERE key LIKE 'tg:%'").all() as any[]).length;
  expect(keys()).toBeGreaterThan(0);
  purge(db, clock);
  expect(keys()).toBeGreaterThan(0);
  purge(db, clock + 600_001);
  expect(keys()).toBe(0);
});

test("/ask to an online machine shows a Thinking draft after the Sent notice (sendMessageDraft); offline, a reply or a failed draft send none or change nothing", async () => {
  const { jdb, jc, jtok } = fresh();
  jtok("on"); jtok("off");
  await handleMessage(jc, msg("/ask on run it"));
  expect(calls.filter((c) => c.m !== "typing").map((c) => c.m)).toEqual(["say", "draft"]);
  calls.length = 0;
  await handleMessage(jc, msg("/ask off run it"));
  expect(calls.some((c) => c.m === "draft")).toBe(false);
  const failing: BotCtx = { ...jc, tg: { ...tg, async draft() { throw new Error("telegram sendMessageDraft: http 400"); } } };
  await handleMessage(failing, msg("/ask on again"));
  expect(fromHub(jdb, "on").length).toBe(2);
  expect(says().at(-1).text).toStartWith("\u{1F4E8} Sent to on.");
});

test("draft: sendMessageDraft with empty text (Telegram's Thinking placeholder), a non-zero draft id, the owner's chat only", async () => {
  const { fetchTelegram } = await import("../src/telegram");
  const sent: any[] = [];
  const f = spyOn(globalThis, "fetch").mockImplementation((async (u: any, init: any) => {
    sent.push({ m: String(u).split("/").at(-1), b: JSON.parse(init.body) });
    return Response.json({ ok: true, result: true });
  }) as any);
  await fetchTelegram("T", OWNER).draft!();
  f.mockRestore();
  expect(sent.length).toBe(1);
  expect(sent[0].m).toBe("sendMessageDraft");
  expect(sent[0].b).toEqual({ chat_id: OWNER, draft_id: expect.any(Number), text: "" });
  expect(Number.isSafeInteger(sent[0].b.draft_id) && sent[0].b.draft_id > 0).toBe(true);
});

const fromHub = (d: any, peer: string) => d.query("SELECT thread_id t, turn, body FROM messages WHERE from_peer='hub' AND to_peer=? ORDER BY rowid").all(peer) as any[];

test("/ask: bare offers a machine picker, a tap asks for the text, the answer goes to that machine; online says sent, offline queued", async () => {
  const { jdb, jc, jtok } = fresh();
  jtok("on"); jtok("off"); jtok("gone");
  revoke(jdb, "gone", clock);
  await handleMessage(jc, msg("/ask"));
  const s = says()[0];
  expect(s.text).toContain("Which machine?");
  expect(s.kb.map((r: any) => r[0].text)).toEqual(["\u{1F4AC} off", "\u{1F4AC} on"]); // active machines only
  await inChat(btn(s.kb, "\u{1F4AC} on"), s.mid, undefined, OWNER, jc);
  expect(says()[1].text).toStartWith("\u{1F4AC} What should on do?");
  await handleMessage(jc, msg("Run the tests\nand report"));
  expect(fromHub(jdb, "on")).toEqual([{ t: expect.stringMatching(/^ask-/), turn: 1, body: "Run the tests\nand report" }]);
  expect(says()[2].text).toStartWith("\u{1F4E8} Sent to on.");
  await handleMessage(jc, msg("/ask off fix\nit"));
  expect(fromHub(jdb, "off")[0].body).toBe("fix\nit");
  expect(says()[3].text).toStartWith("\u{1F4E5} Queued: off is offline");
  await handleMessage(jc, msg("/ask"));
  await handleMessage(jc, msg("Off check disk")); // typed answer: name (lowercased) then text
  expect(fromHub(jdb, "off")[1].body).toBe("check disk");
  await handleMessage(jc, msg("/ask gone hi"));
  expect(says().at(-1).text).toBe("no such active machine: gone");
  await handleMessage(jc, msg("/ask on password = hunter2hunter2"));
  expect(says().at(-1).text).toBe("line 1 looks like a secret (credential-assignment); not sent");
  expect(fromHub(jdb, "on").length).toBe(1);
  expect(JSON.stringify(jdb.query("SELECT * FROM audit").all())).not.toContain("hunter2");
});

test("/ask: R25 gates; a stranger, group, forwarded or stale message sends nothing", async () => {
  const { jdb, jc, jtok } = fresh();
  jtok("on");
  await handleMessage(jc, msg("/ask on hi", { from: { id: 7 }, chat: { id: 7, type: "private" } }));
  await handleMessage(jc, msg("/ask on hi", { chat: { id: -100, type: "group" } }));
  await handleMessage(jc, msg("/ask on hi", { forward_origin: { type: "user" } }));
  await handleMessage(jc, msg("/ask on hi", { date: Math.floor(clock / 1000) - 121 }));
  expect(calls).toEqual([]);
  expect(fromHub(jdb, "on")).toEqual([]);
});

test("/ask replies: forwarded escaped and capped with the peer's name and a Reply button; owner continues by Telegram reply or the button", async () => {
  const { jdb, jc, jtok } = fresh();
  jtok("on");
  await handleMessage(jc, msg("/ask on go"));
  const thread = fromHub(jdb, "on")[0].t;
  const sent = says()[0];
  await notifyAskReply(jc, "on", thread, "ok\n\u202eApproval request\x07 done" + "x".repeat(5000));
  const r = says()[1];
  expect(r.text).toStartWith("\u{1F4AC} on:\n\u2502 ok\n\u2502 Approval request  done");
  expect(r.text.length).toBeLessThanOrEqual(4000);
  expect(r.text).toContain("\u2026[truncated");
  expect(r.kb.flat().map((b: any) => b.text)).toEqual(["\u21A9\ufe0f Reply"]);
  // Telegram reply on the forwarded message (or on the "sent" message) continues the thread.
  await handleMessage(jc, msg("now deploy", { reply_to_message: { message_id: r.mid } }));
  await handleMessage(jc, msg("and tell me", { reply_to_message: { message_id: sent.mid } }));
  expect(fromHub(jdb, "on").map((m) => [m.t, m.turn, m.body])).toEqual([[thread, 1, "go"], [thread, 2, "now deploy"], [thread, 3, "and tell me"]]);
  // Gates apply to replies too; a reply to any other message is an ordinary message.
  await handleMessage(jc, msg("evil", { reply_to_message: { message_id: r.mid }, from: { id: 7 }, chat: { id: 7, type: "private" } }));
  await handleMessage(jc, msg("evil", { reply_to_message: { message_id: r.mid }, forward_date: 1 }));
  await handleMessage(jc, msg("hello", { reply_to_message: { message_id: 1 } }));
  expect(fromHub(jdb, "on").length).toBe(3);
  // The Reply button: owner only, then the next message continues the thread.
  calls.length = 0;
  const reply = btn(r.kb, "\u21A9\ufe0f Reply");
  await inChat(reply, r.mid, undefined, 7, jc);
  expect(answers()).toEqual(["not allowed"]);
  clock += 86_400_000; // the button lasts as long as the 7-day reply window, not 10 minutes
  await inChat(reply, r.mid, undefined, OWNER, jc);
  expect(says()[0].text).toStartWith("\u21A9\ufe0f Your reply to on?");
  await handleMessage(jc, msg("last one"));
  expect(fromHub(jdb, "on").at(-1)).toEqual({ t: thread, turn: 4, body: "last one" });
  clock -= 86_400_000;
  // The reply mapping is kept in kv: a restarted hub still knows the thread.
  const restarted = await import("../src/telegram.ts?restart2");
  await restarted.handleMessage(jc, msg("after restart", { reply_to_message: { message_id: r.mid } }));
  expect(fromHub(jdb, "on").at(-1)).toEqual({ t: thread, turn: 5, body: "after restart" });
});

test("/ask forward: acked only once Telegram took it; a failed forward is audited and stays unacked for the retry", async () => {
  const { jdb, jc, jtok } = fresh();
  jtok("on");
  await handleMessage(jc, msg("/ask on go"));
  const thread = fromHub(jdb, "on")[0].t;
  const id = (n: number) => { jdb.run("INSERT INTO messages(id,from_peer,to_peer,thread_id,turn,body,created_at,delivered_at) VALUES(?,?,?,?,?,?,?,?)", [`m${n}`, "on", "hub", thread, 2, "r", clock, clock]); return `m${n}`; };
  const acked = (m: string) => (jdb.query("SELECT acked_at FROM messages WHERE id=?").get(m) as any).acked_at;
  await notifyAskReply(jc, "on", thread, "r", id(1));
  expect(acked("m1")).toBe(clock);
  const failing: BotCtx = { ...jc, tg: { ...tg, say: async () => { throw new Error("telegram down"); } } };
  const err = spyOn(console, "error").mockImplementation(() => {});
  await notifyAskReply(failing, "on", thread, "r", id(2));
  err.mockRestore();
  expect(acked("m2")).toBeNull();
  expect(jdb.query("SELECT peer, detail FROM audit WHERE action='ask_forward_failed'").get()).toEqual({ peer: "on", detail: thread });
});

// ---- playbook views (Task 7) ----
const pbdb = () => {
  const { jdb, jc } = fresh();
  const ins = (x: any = {}) => {
    const id = Number(jdb.query(`INSERT INTO notes(author,project,kind,title,body,tags,visibility,created_at,updated_at,domain,slot,tier,parent,why_better)
      VALUES('carol','carol','decision',?,'body','','all',?,?,?,?,?,?,?)`).run(x.title ?? "sessions", clock, clock, x.domain ?? "backend", x.slot === undefined ? "backend/auth" : x.slot,
      x.tier ?? null, x.parent ?? null, x.why ?? null).lastInsertRowid);
    jdb.run("UPDATE notes SET lineage=id WHERE id=?", [id]);
    return id;
  };
  return { jdb, jc, ins };
};

test("/standards without a domain offers domain buttons; a tap lists standards with Show buttons", async () => {
  const { jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  await handleMessage(jc, msg("/standards"));
  const s = says()[0];
  expect(s.kb.flat().map((b: any) => [b.text, b.style])).toEqual([["\u{1F4DA} backend (1)", "primary"]]);
  await inChat(btn(s.kb, "\u{1F4DA} backend (1)"), s.mid, undefined, OWNER, jc);
  const l = says()[1];
  expect(l.text).toContain(`\u{1F7E2} #${std} backend/auth: sessions`);
  await inChat(btn(l.kb, `\u{1F4D6} #${std}`), l.mid, undefined, OWNER, jc);
  expect(says()[2].text).toStartWith(`#${std} v1 [decision] backend/auth \u00B7 standard`);
});

test("/candidates sends one card per candidate with Approve, Reject and View diff", async () => {
  const { jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  const a = ins({ parent: std, why: "faster" }), b = ins({ parent: std, why: "smaller" });
  await handleMessage(jc, msg("/candidates"));
  expect(says().length).toBe(2); // the cards only, no extra plain reply
  for (const [i, id] of [[0, b], [1, a]]) {
    expect(says()[i].text).toStartWith(`\u{1F7E1} #${id} `);
    expect(says()[i].kb.flat().map((x: any) => [x.text, x.style])).toEqual([["\u2705 Approve", "success"], ["\u26D4 Reject", "danger"], ["\u{1F50D} View diff", "primary"]]);
  }
});

test("Approve tap promotes; the card's Approve and Reject turn disabled, View diff keeps working at its index", async () => {
  const { jdb, jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  const c = ins({ parent: std, why: "x" });
  await handleMessage(jc, msg("/candidates"));
  const card = says()[0];
  await inChat(btn(card.kb, "\u2705 Approve"), card.mid, undefined, OWNER, jc);
  expect(says()[1].text).toBe(`note ${c} is now the standard for backend/auth (replaces #${std})`);
  expect(jdb.query("SELECT actor FROM audit WHERE action='promote_standard'").get()).toEqual({ actor: "owner-tg" });
  const e = lastEdit(card.mid);
  const n = /^b:([A-Za-z0-9_-]{22}):2$/.exec(e.kb[0][2].callback_data)![1];
  expect(e.kb).toEqual([[{ text: "\u2705 Approve", disabled: {} }, { text: "\u26D4 Reject", disabled: {} }, { text: "\u{1F50D} View diff", callback_data: `b:${n}:2`, style: "primary" }]]);
  await inChat(`b:${n}:0`, card.mid, undefined, OWNER, jc); // even a forged tap on the disabled slot runs nothing
  expect(answers().at(-1)).toBe("already done");
  expect(says().length).toBe(2);
  await inChat(`b:${n}:2`, card.mid, undefined, OWNER, jc);
  expect(says()[2].text).toStartWith(`diff #${std} \u2192 #${c}`);
  expect(lastEdit(card.mid).kb[0][0]).toEqual({ text: "\u2705 Approve", disabled: {} }); // stays disabled on re-arm
});

test("Approve on a stale card is refused after another approval", async () => {
  const { jdb, jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  ins({ parent: std, why: "a" }); ins({ parent: std, why: "b" });
  await handleMessage(jc, msg("/candidates"));
  const [one, two] = says() as [any, any];
  await inChat(btn(one.kb, "\u2705 Approve"), one.mid, undefined, OWNER, jc);
  await inChat(btn(two.kb, "\u2705 Approve"), two.mid, undefined, OWNER, jc);
  expect(says()[3].text).toContain("changed (now #");
  expect((jdb.query("SELECT count(*) c FROM notes WHERE tier='standard'").get() as any).c).toBe(1);
  // refused: the card stays usable under a fresh nonce, so the owner can retry (Reject here); the tapped nonce is spent
  const e = lastEdit(two.mid);
  expect(e.kb[0].map((x: any) => [x.text, x.style, !!x.callback_data])).toEqual([["\u2705 Approve", "success", true], ["\u26D4 Reject", "danger", true], ["\u{1F50D} View diff", "primary", true]]);
  await inChat(btn(two.kb, "\u2705 Approve"), two.mid, undefined, OWNER, jc);
  expect(answers().at(-1)).toBe("unknown or expired");
  await inChat(btn(e.kb, "\u26D4 Reject"), two.mid, undefined, OWNER, jc);
  expect(says().at(-1).text).toMatch(/^rejected note \d+$/);
  expect(lastEdit(two.mid).kb[0].slice(0, 2)).toEqual([{ text: "\u2705 Approve", disabled: {} }, { text: "\u26D4 Reject", disabled: {} }]);
});

test("Reject and View diff taps", async () => {
  const { jdb, jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  const c = ins({ parent: std, why: "x" });
  await handleMessage(jc, msg("/candidates"));
  const card = says()[0];
  await inChat(btn(card.kb, "\u{1F50D} View diff"), card.mid, undefined, OWNER, jc);
  expect(says()[1].text).toStartWith(`diff #${std} \u2192 #${c}`);
  await inChat(btn(lastEdit(card.mid).kb, "\u26D4 Reject"), card.mid, undefined, OWNER, jc);
  expect(says()[2].text).toBe(`rejected note ${c}`);
  expect((jdb.query("SELECT rejected_at FROM notes WHERE id=?").get(c) as any).rejected_at).toBe(clock);
});

test("Deprecate from show asks for a red Confirm", async () => {
  const { jdb, jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  await handleMessage(jc, msg(`/show ${std}`));
  const s = says()[0];
  await inChat(btn(s.kb, "\u{1F5D1}\uFE0F Deprecate"), s.mid, undefined, OWNER, jc);
  const c = says()[1];
  expect(c.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect((jdb.query("SELECT tier FROM notes WHERE id=?").get(std) as any).tier).toBe("standard");
  await tap(`c:${c.nonce}`, c.mid, OWNER, jc);
  expect(lastEdit(c.mid).text).toBe(`deprecated note ${std}; slot backend/auth has no standard until you approve one`);
  expect((jdb.query("SELECT tier FROM notes WHERE id=?").get(std) as any).tier).toBe("deprecated");
});

test("card taps from a non-owner are rejected", async () => {
  const { jdb, jc, ins } = pbdb();
  const std = ins({ tier: "standard" });
  ins({ parent: std, why: "x" });
  await handleMessage(jc, msg("/candidates"));
  const card = says()[0];
  await inChat(btn(card.kb, "\u2705 Approve"), card.mid, undefined, 7, jc);
  await inChat(btn(card.kb, "\u2705 Approve"), card.mid, { id: -100, type: "group" }, OWNER, jc);
  expect(answers()).toEqual(["not allowed", "not allowed"]);
  expect((jdb.query("SELECT count(*) c FROM notes WHERE tier='standard'").get() as any).c).toBe(1);
  expect((jdb.query("SELECT tier FROM notes WHERE id=?").get(std) as any).tier).toBe("standard");
});

test("bare /promote, /slot and /slot_rename take two-word answers", async () => {
  const { jdb, jc, ins } = pbdb();
  const n = ins({ slot: null });
  await handleMessage(jc, msg("/promote"));
  await handleMessage(jc, msg(`${n} Backend/Session`));
  expect(says()[1].text).toBe(`note ${n} is now the standard for backend/session`);
  const m = ins({ slot: null });
  await handleMessage(jc, msg("/slot"));
  await handleMessage(jc, msg(`${m} backend/other`));
  expect(says()[3].text).toBe(`note ${m} slot: backend/other`);
  await handleMessage(jc, msg("/slot_rename"));
  await handleMessage(jc, msg("backend/other backend/renamed"));
  expect(says()[5].text).toBe("slot backend/other renamed to backend/renamed (1 records)");
  expect((jdb.query("SELECT slot FROM notes WHERE id=?").get(m) as any).slot).toBe("backend/renamed");
});

test("a reply over 4000 characters is split on line boundaries; buttons ride on the last part", async () => {
  const { jc, ins } = pbdb();
  for (let i = 0; i < 120; i++) ins({ tier: "standard", domain: "data", slot: `data/s${String(i).padStart(3, "0")}`, title: "t".repeat(60) + i });
  await handleMessage(jc, msg("/standards data"));
  const parts = says();
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) expect(p.text.length).toBeLessThanOrEqual(4000);
  expect(parts.slice(0, -1).every((p: any) => p.kb === undefined)).toBe(true);
  expect(parts.at(-1).kb.flat().length).toBe(8);
  expect(parts.map((p: any) => p.text).join("\n").split("\n").filter((l: string) => l.startsWith("\u{1F7E2}")).length).toBe(120);
});

test("maybeDigest initialises, waits a week, sends once, and retries after a Telegram failure", async () => {
  const { jdb, jc, ins } = pbdb();
  const c = { ...jc, now: () => clock };
  await maybeDigest(c);
  expect(says()).toEqual([]);
  const start = Number(kvGet(jdb, "digest_last"));
  expect(start).toBe(clock);
  clock += 1;
  ins({ title: "fresh one" }); // a new candidate, created after digest_last
  await maybeDigest(c);
  clock += DIGEST_EVERY_MS - 2;
  await maybeDigest(c);
  expect(says()).toEqual([]);
  clock += 1;
  const failing = { ...c, tg: { ...tg, say: async () => { throw new Error("telegram down"); } } };
  await expect(maybeDigest(failing)).rejects.toThrow("telegram down");
  // the unsent parts are kept and sent first at the next check; the digest is not recomputed (no repeats)
  expect(JSON.parse(kvGet(jdb, "digest_pending")!)).toHaveLength(1);
  expect(Number(kvGet(jdb, "digest_last"))).toBe(clock);
  await maybeDigest(c);
  expect(says().length).toBe(1);
  expect(says()[0].text).toStartWith("\u{1F4C8} crosstalk weekly digest");
  expect(says()[0].text).toContain("fresh one");
  expect(JSON.parse(kvGet(jdb, "digest_pending")!)).toEqual([]);
  expect(Number(kvGet(jdb, "digest_last"))).toBe(clock);
  await maybeDigest(c);
  expect(says().length).toBe(1);
  clock += DIGEST_EVERY_MS; // nothing new: advances silently
  await maybeDigest(c);
  expect(says().length).toBe(1);
  expect(Number(kvGet(jdb, "digest_last"))).toBe(clock);
});

test("a batch card's Show button reads the record once, keeps the card's keyboard, and is owner-only and message-bound", async () => {
  const { arm } = await import("../src/approvals");
  const { jdb, jc } = fresh();
  enroll(jdb, newInvite(jdb, clock), "stg", clock);
  jdb.run("INSERT INTO staged(peer,id,records,created_at,expires_at) VALUES('stg','B9',?,?,?)",
    [JSON.stringify({ records: [{ kind: "learning", title: "full title", body: "whole body", tags: [] }], listing: "x" }), clock, clock + 1_800_000]);
  const a = arm(jc, "card", [[{ text: "\u{1F50D} 1", act: "staged stg B9 1" }]], 1_800_000, true);
  a.save!(777);
  const data = a.kb![0]![0]!.callback_data as string;
  await inChat(data, 777, undefined, 7, jc);
  await inChat(data, 778, undefined, OWNER, jc);
  expect(answers()).toEqual(["not allowed", "stale button"]);
  await inChat(data, 777, undefined, OWNER, jc);
  await inChat(data, 777, undefined, OWNER, jc); // single use per button: a second tap sends nothing
  expect(says().map((s: any) => s.text.split("\n")[0])).toEqual(["\u{1F50D} stg, batch B9, record 1 of 1"]);
  expect(answers().at(-1)).toBe("already shown above");
  expect(calls.filter((c) => c.m === "edit")).toEqual([]); // Allow/Deny stay on the card
});

test("splitReply cuts an over-long line on code points with │ continuations", async () => {
  const { splitReply } = await import("../src/telegram");
  const line = "\u{1F600}".repeat(3000); // 6000 UTF-16 units
  const parts = splitReply(line);
  expect(parts.length).toBe(2);
  for (const p of parts) {
    expect(p.length).toBeLessThanOrEqual(4000);
    expect(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(p)).toBe(false); // no lone surrogate at a cut
  }
  expect(parts[1]).toStartWith("\u2502 ");
  expect(parts.join("").replace("\u2502 ", "")).toBe(line);
});

test("a multi-part digest that fails half way never repeats the parts already sent", async () => {
  const { jdb, jc } = pbdb();
  const c = { ...jc, now: () => clock };
  jdb.run("INSERT INTO kv(key,value) VALUES('digest_last', ?)", [String(clock)]);
  jdb.run("INSERT INTO kv(key,value) VALUES('digest_pending', ?)", [JSON.stringify(["part one", "part two", "part three"])]);
  let n = 0;
  const flaky = { ...c, tg: { ...tg, say: async (text: string) => { if (++n === 2) throw new Error("down"); return tg.say(text); } } };
  await expect(maybeDigest(flaky)).rejects.toThrow("down");
  expect(JSON.parse(kvGet(jdb, "digest_pending")!)).toEqual(["part two", "part three"]);
  await maybeDigest(c); // within the week: only the pending parts go out
  expect(says().map((x: any) => x.text)).toEqual(["part one", "part two", "part three"]);
  expect(JSON.parse(kvGet(jdb, "digest_pending")!)).toEqual([]);
});
