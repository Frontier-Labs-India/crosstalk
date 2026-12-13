// Owner commands, shared by the host CLI (admin.ts) and the Telegram bot (telegram.ts).
import { audit, type Db } from "./db";
import { announce, ownerAsk } from "./messages";
import { newInvite, link, unlink, revoke, isActive } from "./auth";
import { flat, previewOf } from "./approvals";
import { DOMAINS, MAX_RECORD_BYTES, MAX_SLOT, PEER_NAME, SLOT, isPlaybookKind } from "../../protocol/frames";
import { digest, isStale, lineDiff, renderRecord, standing, tierOf, type NoteRow, type Standing } from "./playbook";
import { envLimits, limitsFromEnv, ownerRefusal, statusText, type Limits } from "./limits";

// HUB_PUBLIC_URL: this hub's public https origin (a compose hub sets it from DOMAIN); invite lines point at its installer.
export const INSTALL_URL = `${process.env.HUB_PUBLIC_URL || "https://hub.authcha.cloud"}/install.sh`;
// HUB_INSTALLER_URL (hosted hubs, path tenancy): one shared installer, told which hub to join through CROSS_HUB_URL. Both
// URLs land unquoted in a shell line the owner pastes, so both are checked here (main.ts and admin.ts refuse to start on
// an error) and nothing but [A-Za-z0-9.-] hosts and [A-Za-z0-9._-] path segments can reach it (no ~: a glob operator under
// zsh's extendedglob). The installer needs a path ending in .sh; the hub may be a bare origin. Empty counts as unset.
// The total length keeps the line within Telegram's 256-character copy button with a 63-character name.
const SEG = "(/(?!\\.+(?:/|$))[A-Za-z0-9._-]+)";
const INSTALLER_RE = new RegExp(`^https://[A-Za-z0-9.-]+(:[0-9]+)?${SEG}*/[A-Za-z0-9._-]*[A-Za-z0-9_-]\\.sh$`), PUBLIC_RE = new RegExp(`^https://[A-Za-z0-9.-]+(:[0-9]+)?${SEG}*$`);
export function installerError(env: Record<string, string | undefined>): string | null {
  const inst = env.HUB_INSTALLER_URL || "", pub = env.HUB_PUBLIC_URL || "";
  if (!inst) return null;
  if (!INSTALLER_RE.test(inst)) return "HUB_INSTALLER_URL must be https://host[:port]/path/name.sh (letters, digits and . _ - only)";
  if (!PUBLIC_RE.test(pub)) return "HUB_PUBLIC_URL must be set with HUB_INSTALLER_URL, as https://host[:port][/path] (letters, digits and . _ - only, no trailing slash)";
  if (inst.length + pub.length > 120) return "HUB_INSTALLER_URL and HUB_PUBLIC_URL must be at most 120 characters together";
  return null;
}
const INSTALLER = !installerError(process.env) && process.env.HUB_INSTALLER_URL;
const INSTALL_CMD = INSTALLER ? `curl -fsSL ${INSTALLER} | CROSS_HUB_URL=${process.env.HUB_PUBLIC_URL} bash -s --` : `curl -fsSL ${INSTALL_URL} | bash -s --`;

export type Result = {
  text: string;
  confirm?: { action: string; args: string[] }; // destructive: run again with confirmed=true to execute
  value?: string; // machine-readable output (the bare code) for the CLI
  copy?: string; // the ready-to-paste installer line (the bot puts it on a Copy button)
  exit?: 1 | 2; // failure: 1 = refused, 2 = usage
  peers?: PeerRow[]; // /peers as data, for the bot's own view
  thread?: string; // /ask: the conversation the owner can continue
  // Bot view, at most 6: the bot sends only these (the last card carries any "<n> more" line); text still holds it all.
  cards?: { text: string; buttons: Button[][] }[];
};
// act: a command line the bot runs on a tap (through its armed b: buttons).
// disabled: shown greyed out with no callback data (a candidate card's Approve/Reject once one was tapped).
export type Button = { text: string; act: string; style?: "success" | "danger" | "primary"; disabled?: boolean };
export type PeerRow = { name: string; online: boolean; revoked: boolean; mv: string; links: string | null };
// limits: the hub's tenant limits for /status (default: read from this process's environment, as the hub does).
export type Opts = { actor?: "owner-cli" | "owner-tg"; confirmed?: boolean; online?: (peer: string) => boolean; limits?: Limits };

// peers: how many leading args are peer names (validated against PEER_NAME up front).
// ask: the bot's question when the command comes without arguments (the owner's next message answers it).
const SPEC: Record<string, { n: number; usage: string; description: string; peers?: number; ask?: string }> = {
  invite: { n: 0, usage: "/invite [name]", description: "Installer line for a new machine (asks its name)", peers: 1,
    ask: "\u{1F5A5}\ufe0f Name for the new machine? (e.g. laptop, api-server; lowercase letters, digits, - . _ @)" },
  rotate: { n: 1, usage: "/rotate <peer>", description: "One-time code giving a peer a new token", peers: 1,
    ask: "\u{1F501} Which machine gets a new token? Tap one, or send its name." },
  link: { n: 2, usage: "/link <a> <b>", description: "Let two peers message each other", peers: 2,
    ask: "\u{1F517} Which machine do you want to link? Tap one, or send two names (e.g. laptop api-server)." },
  unlink: { n: 2, usage: "/unlink <a> <b>", description: "Remove a link (asks to confirm)", peers: 2,
    ask: "\u2702\ufe0f Which two machines should be unlinked? Send both names (e.g. laptop api-server)." },
  revoke: { n: 1, usage: "/revoke <peer>", description: "Disable a peer's token (asks to confirm)", peers: 1,
    ask: "\u26D4 Which machine should be revoked? Tap one, or send its name." },
  ask: { n: 2, usage: "/ask <peer> <text>", description: "Ask a machine's session to do something; its reply comes here", peers: 1,
    ask: "\u{1F4AC} Which machine? Tap one, or send its name and your message (e.g. laptop run the tests)." },
  peers: { n: 0, usage: "/peers", description: "List peers: online, revoked, visibility, links" },
  notes: { n: 0, usage: "/notes", description: "List the latest notes" },
  resume: { n: 1, usage: "/resume <thread>", description: "Resume a paused thread", ask: "\u25B6\ufe0f Which thread? Send its id." },
  announce: { n: 1, usage: "/announce <text>", description: "Message every active peer", ask: "\u{1F4E3} What should every machine hear? Send the text." },
  promote: { n: 1, usage: "/promote <note-id> [slot]", description: "Promote a note: practice, or the standard for its slot", ask: "\u2B50 Which note? Send its id (see /notes)." },
  deprecate: { n: 1, usage: "/deprecate <note-id>", description: "Deprecate a record (asks to confirm)", ask: "\u{1F5D1}\ufe0f Which record should be deprecated? Send its id (see /standards)." },
  reject: { n: 1, usage: "/reject <note-id>", description: "Reject a candidate", ask: "\u26D4 Which candidate should be rejected? Send its id (see /candidates)." },
  slot: { n: 2, usage: "/slot <note-id> <domain/name>", description: "Assign a record's slot", ask: "\u{1F3F7}\ufe0f Which record and slot? Send e.g. 12 frontend/design-tokens/primary." },
  slot_rename: { n: 2, usage: "/slot_rename <old> <new>", description: "Rename or merge a slot", ask: "\u{1F3F7}\ufe0f Which slot, and its new name? Send e.g. frontend/btn frontend/button." },
  standards: { n: 0, usage: "/standards [domain]", description: "Browse the standards by domain" },
  candidates: { n: 0, usage: "/candidates", description: "Recommended records and proposed versions to approve" },
  show: { n: 1, usage: "/show <note-id>", description: "Read a record with its lineage", ask: "\u{1F4D6} Which record? Send its id." },
  diff: { n: 1, usage: "/diff <note-id> [other-id]", description: "Diff a record against its earlier version or the standard", ask: "\u{1F50D} Which record? Send its id." },
  digest: { n: 0, usage: "/digest", description: "The weekly digest, now" },
  status: { n: 0, usage: "/status", description: "Storage used, machines, read-only and tenant mode" },
  staged: { n: 3, usage: "/staged <peer> <batch> <n>", description: "Read one record of a machine's staged batch in full (the Show buttons on a batch approval)", peers: 1 },
  visibility: { n: 2, usage: "/visibility <peer> <private|linked|all>", description: "Set a peer's max note visibility", peers: 1,
    ask: "\u{1F441}\ufe0f Which machine and level? Send e.g. laptop linked (private, linked or all)." },
  unpublish: { n: 1, usage: "/unpublish <note-id>", description: "Delete a note (asks to confirm)", ask: "\u{1F5D1}\ufe0f Which note should be deleted? Send its id (see /notes)." },
  // Telegram command names allow only a-z, 0-9 and _; "note-visibility" is accepted too (see runCommand).
  note_visibility: { n: 2, usage: "/note_visibility <note-id> <private|linked|all>", description: "Set one note's visibility (ignores ceilings)",
    ask: "\u{1F441}\ufe0f Which note and level? Send e.g. 12 private (private, linked or all)." },
  help: { n: 0, usage: "/help", description: "Show the commands" },
};
// The bot's command menu: every command but staged (the batch card's Show buttons run it).
export const COMMANDS = Object.entries(SPEC).filter(([c]) => c !== "staged").map(([command, s]) => ({ command, description: s.description }));
export const usage = (cmd: string) => `${SPEC[cmd]!.usage} - ${SPEC[cmd]!.description}`;
const spec = (cmd: string) => (Object.hasOwn(SPEC, cmd.replaceAll("-", "_")) ? SPEC[cmd.replaceAll("-", "_")] : undefined);
export const isCommand = (cmd: string) => !!spec(cmd);
export const askFor = (cmd: string) => spec(cmd)?.ask;
const HELP = "crosstalk hub commands:\n" + Object.values(SPEC).map((s) => `${s.usage} - ${s.description}`).join("\n");
const VIS = ["private", "linked", "all"];

class Fail extends Error { constructor(m: string, public exit: 1 | 2 = 1) { super(m); } }
const noteId = (id: string) => (/^\d{1,15}$/.test(id) ? Number(id) : -1);

// ---- playbook helpers (owner views see every record; peer text is flattened or │-prefixed, never parsed) ----
const getNote = (db: Db, id: string) => db.query("SELECT * FROM notes WHERE id=?").get(noteId(id)) as NoteRow | null;
const byId = (db: Db, id: number | null) => (id === null ? null : (db.query("SELECT * FROM notes WHERE id=?").get(id) as NoteRow | null));
const standardOf = (db: Db, slot: string) => db.query("SELECT * FROM notes WHERE slot=? AND tier='standard'").get(slot) as NoteRow | null;
function playbookNote(db: Db, id: string, verb: string): NoteRow {
  const n = getNote(db, id);
  if (!n) throw new Fail("no such note");
  if (!isPlaybookKind(n.kind)) throw new Fail(`note ${n.id} is a ${n.kind}; only decision, component, design-tokens, pattern and tool-choice records can be ${verb}`);
  return n;
}
// The checkShape slot rules, for a slot the owner types. domain null: any domain.
function slotCheck(slot: string, domain: string | null, domainMsg: string) {
  if ([...slot].length > MAX_SLOT) throw new Fail(`slot exceeds ${MAX_SLOT} characters`);
  if (!SLOT.test(slot)) throw new Fail("slot must be lowercase a-z0-9- segments joined by / (e.g. frontend/design-tokens/primary)");
  if (domain !== null && slot.split("/")[0] !== domain) throw new Fail(domainMsg);
}
const earlier = (db: Db, n: NoteRow) => byId(db, n.parent) ?? byId(db, n.supersedes);
// What /diff compares with by default: the parent if it still exists, else the slot's standard, else the superseded row.
function diffTarget(db: Db, n: NoteRow): NoteRow | null {
  const std = n.slot ? standardOf(db, n.slot) : null;
  return byId(db, n.parent) ?? (std && std.id !== n.id ? std : null) ?? byId(db, n.supersedes);
}
// Peer text as a quoted block: bidi and zero-width stripped, line breaks normalised, every line "│ "-prefixed, capped.
// The cap applies to the prefixed output, so many short lines cannot triple the size.
function block(s: string, max: number): string {
  const out: string[] = [];
  let len = 0;
  for (const l of previewOf(s).split("\n")) {
    const line = `\u2502 ${l}`;
    if (len + line.length + 1 > max) { out.push("\u2502 \u2026"); break; }
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n");
}
// Long lineages show their latest LINEAGE_MAX versions.
const LINEAGE_MAX = 10;
const lastVersions = <T>(lin: T[]): { shown: T[]; earlier: string } =>
  ({ shown: lin.slice(-LINEAGE_MAX), earlier: lin.length > LINEAGE_MAX ? `\u2026 ${lin.length - LINEAGE_MAX} earlier` : "" });
const rows4 = <T>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / 4) }, (_, i) => xs.slice(i * 4, i * 4 + 4));

function candidateCard(db: Db, n: NoteRow, st: Standing, now: number): { text: string; buttons: Button[][] } {
  const cur = n.slot ? standardOf(db, n.slot) : null;
  const c = st.counts;
  const lines = [`\u{1F7E1} #${n.id} v${n.version ?? 1} [${n.kind}] ${n.slot ?? "no slot"} \u00B7 by ${flat(n.author, 63)}`, flat(n.title, 120)];
  if (cur) lines.push(`Replaces: #${cur.id} (v${cur.version ?? 1})`);
  if (n.why_better) lines.push("Why better:", block(n.why_better, 600));
  if (n.evidence) lines.push("Evidence:", block(n.evidence, 600));
  lines.push(`Adoption: ${st.projects} projects (${c.adopted} adopted, ${c.worked} worked, ${c.modified} modified, ${c.rejected} rejected, ${c.failed} failed) \u00B7 score ${st.score.toFixed(2)}`);
  if (st.reasons.length) lines.push("Reasons:", ...st.reasons.map((r) => `\u2502 ${flat(r, 200)}`));
  const lin = db.query("SELECT id, version FROM notes WHERE lineage=? ORDER BY version, id").all(n.lineage ?? n.id) as { id: number; version: number | null }[];
  if (lin.length > 1) {
    const ls = standing(db, lin.map((r) => r.id), now);
    const { shown, earlier } = lastVersions(lin);
    lines.push("Lineage: " + [...(earlier ? [earlier] : []), ...shown.map((r) => `v${r.version ?? 1}: ${ls.get(r.id)!.counts.adopted} adoptions`)].join(" \u00B7 "));
  }
  if (!n.slot) lines.push(`assign a slot first: /slot ${n.id} <domain/name>`);
  const buttons: Button[] = [];
  // Approve carries the standard it expects to replace: promote refuses if the slot changed since this card was made.
  if (n.slot) buttons.push({ text: "\u2705 Approve", act: `promote ${n.id} ${n.slot} ${cur?.id ?? "none"}`, style: "success" });
  buttons.push({ text: "\u26D4 Reject", act: `reject ${n.id}`, style: "danger" });
  if (diffTarget(db, n)) buttons.push({ text: "\u{1F50D} View diff", act: `diff ${n.id}`, style: "primary" });
  return { text: lines.join("\n"), buttons: [buttons] };
}
const installLine = (code: string, name: string) => `${INSTALL_CMD} ${code} ${name}`;
const exists = (db: Db, n: string) => !!db.query("SELECT 1 FROM peers WHERE name=?").get(n);
export const askSent = (peer: string, online: boolean) => (online
  ? `\u{1F4E8} Sent to ${peer}. Its reply will appear here; reply to this message to add more.`
  : `\u{1F4E5} Queued: ${peer} is offline and gets it when it reconnects. Reply to this message to add more.`);

export function runCommand(db: Db, now: number, cmd: string, args: string[], opts: Opts = {}): Result {
  const actor = opts.actor ?? "owner-cli";
  const log = (peer: string | null, action: string, detail = "") => audit(db, now, peer, action, detail, actor);
  const sp = spec(cmd);
  cmd = cmd.replaceAll("-", "_");
  if (!sp) { log(null, "cmd_refused", "unknown"); return { text: HELP, exit: 2 }; }
  try {
    if (actor === "owner-tg") { const why = ownerRefusal(db, cmd, opts.limits ?? envLimits()); if (why) throw new Fail(why); }
    if (args.length < sp.n) throw new Fail(`usage: ${sp.usage}`, 2);
    for (const n of args.slice(0, sp.peers ?? 0))
      if (!PEER_NAME.test(n)) throw new Fail(`invalid peer name (allowed: lowercase letters, digits and . _ @ -, up to 63 chars)`);
    const [a = "", b = ""] = args;
    const pair = () => {
      if (a === "hub" || b === "hub") throw new Fail("hub is reserved");
      if (a === b) throw new Fail("cannot link a peer to itself");
      for (const n of [a, b]) if (!exists(db, n)) throw new Fail(`no such peer: ${n}`);
    };
    switch (cmd) {
      case "help":
        log(null, "help");
        return { text: HELP };
      case "invite": {
        if (args.length > 1) throw new Fail(`usage: ${sp.usage}`, 2);
        if (!a) {
          const code = newInvite(db, now);
          log(null, "invite");
          return { value: code, text: `Invite code (single use, expires in 10 minutes):\n${code}\n\nOn the new machine:\n${installLine(code, "<peer-name>")}` };
        }
        if (a === "hub" || /^hub[-@._]/.test(a)) throw new Fail(`${a} is reserved`); // R24
        if (exists(db, a)) throw new Fail(`${a} is already enrolled; use /rotate ${a} to give it a new token`);
        const code = newInvite(db, now, a, "join");
        log(a, "invite");
        const copy = installLine(code, a);
        return { value: code, copy, text: `Installer for ${a} (single use, expires in 10 minutes). Run on the new machine:\n\n${copy}` };
      }
      case "rotate": {
        // One-time code that re-enrolls this existing peer with a new token.
        if (!exists(db, a)) throw new Fail(`no such peer: ${a}`);
        const code = newInvite(db, now, a);
        log(a, "rotate");
        const copy = installLine(code, a);
        return { value: code, copy, text: `New token for ${a} (single use, expires in 10 minutes). Run on ${a}'s machine:\n\n${copy}\n\nor, with the plugin already installed:\ncrossctl join ${code} --name ${a} --force` };
      }
      case "link":
        pair();
        for (const n of [a, b]) if (!isActive(db, n)) throw new Fail(`${n} is revoked`);
        link(db, a, b);
        log(null, "link", `${a} ${b}`);
        return { text: `linked ${a} <-> ${b}` };
      case "unlink":
        pair();
        if (!opts.confirmed) return log(null, "unlink_requested", `${a} ${b}`), { text: `Unlink ${a} and ${b}? They will no longer be able to message each other.`, confirm: { action: "unlink", args: [a, b] } };
        unlink(db, a, b);
        log(null, "unlink", `${a} ${b}`);
        return { text: `unlinked ${a} ${b}` };
      case "revoke":
        if (!isActive(db, a)) throw new Fail("no such active peer");
        if (!opts.confirmed) return log(a, "revoke_requested"), { text: `Revoke ${a}? Its token stops working immediately.`, confirm: { action: "revoke", args: [a] } };
        if (!revoke(db, a, now)) throw new Fail("no such active peer");
        log(a, "revoke");
        return { text: `revoked ${a}` };
      case "peers": {
        const rows = db.query(`SELECT name, revoked_at, max_visibility mv,
          (SELECT group_concat(b, ',') FROM (SELECT b FROM links WHERE a=p.name ORDER BY b)) links FROM peers p ORDER BY name`).all() as
          { name: string; revoked_at: number | null; mv: string; links: string | null }[];
        log(null, "peers");
        const on = (n: string) => (opts.online ? (opts.online(n) ? "online" : "offline") : "-");
        return {
          text: rows.map((p) => `${p.name}\t${on(p.name)}\t${p.revoked_at ? "revoked" : "active"}\tmax=${p.mv}\tlinks=${p.links ?? "-"}`).join("\n") || "no peers",
          peers: rows.map((p) => ({ name: p.name, online: !!opts.online?.(p.name), revoked: !!p.revoked_at, mv: p.mv, links: p.links })),
        };
      }
      case "notes": {
        // Titles and authors are peer-controlled: flattened to one line each (plain text, no parse_mode anywhere).
        const rows = db.query("SELECT id, author, kind, visibility v, title FROM notes WHERE superseded_by IS NULL ORDER BY id DESC LIMIT 10").all() as
          { id: number; author: string; kind: string; v: string; title: string }[];
        log(null, "notes");
        return { text: rows.length ? "Latest notes:\n" + rows.map((n) => `#${n.id} [${n.kind}, ${n.v}] ${flat(n.title ?? "", 80)} (${flat(n.author ?? "", 63)})`).join("\n") : "no notes yet" };
      }
      case "resume":
        // Clears the pause and the turn counter so the 20-turn limit restarts (R7).
        if (db.query("UPDATE threads SET paused=0, turns=0 WHERE id=?").run(a).changes !== 1) throw new Fail("no such thread");
        log(null, "thread_resume", a);
        return { text: `resumed thread ${a}` };
      case "ask": {
        const r = ownerAsk(db, now, a, args.slice(1).join(" "), undefined, actor, opts.limits ?? envLimits());
        if (typeof r === "string") throw new Fail(r);
        return { thread: r.thread, text: askSent(a, !!opts.online?.(a)) };
      }
      case "announce": {
        let n: number;
        try { n = announce(db, args.join(" "), now, actor); } catch (e) { throw new Fail((e as Error).message); }
        return { text: `queued for ${n} peers` };
      }
      case "promote": {
        const pre = getNote(db, a);
        if (!pre) throw new Fail("no such note");
        if (!isPlaybookKind(pre.kind)) {
          if (db.query("UPDATE notes SET kind='practice', updated_at=? WHERE id=?").run(now, pre.id).changes !== 1) throw new Fail("no such note");
          log(null, "promote", a);
          return { text: `promoted note ${a} to practice` };
        }
        const expect = args[2];
        if (expect !== undefined && expect !== "none" && noteId(expect) < 0) throw new Fail(`usage: ${sp.usage}`, 2);
        // One BEGIN IMMEDIATE transaction: the checks and both writes see the same slot, so two approvals racing for one slot
        // cannot both win, and the expected standard (an Approve button's) is compared with the current one. A Fail rolls back.
        return db.transaction((): Result => {
          const n = getNote(db, a);
          if (!n) throw new Fail("no such note");
          // Superseded by its author: promote the latest version. Replaced by an earlier promote (no row supersedes it): a
          // rollback, allowed; promote clears superseded_by so the standard is listed again.
          if (db.query("SELECT 1 FROM notes WHERE supersedes=?").get(n.id)) throw new Fail(`note ${n.id} was superseded; promote its latest version`);
          if (n.tier === "standard") throw new Fail(`note ${n.id} is already the standard for ${n.slot}`);
          const slot = args[1] ?? n.slot;
          if (!slot) throw new Fail(`note ${n.id} needs a slot: /promote ${n.id} <domain/name>`);
          slotCheck(slot, n.domain, `slot must start with its domain (${n.domain}/)`);
          const cur = standardOf(db, slot);
          if (expect !== undefined && (expect === "none" ? cur !== null : cur?.id !== noteId(expect)))
            throw new Fail(`the standard for ${slot} changed (now ${cur ? `#${cur.id}` : "none"}); review again with /candidates`);
          if (cur) db.query("UPDATE notes SET tier='deprecated', superseded_by=?, updated_at=? WHERE id=?").run(n.id, now, cur.id);
          db.query("UPDATE notes SET tier='standard', slot=?, rejected_at=NULL, superseded_by=NULL, updated_at=? WHERE id=?").run(slot, now, n.id);
          log(n.author, "promote_standard", `${n.id} ${slot} replaces ${cur?.id ?? "none"}`);
          return { text: `note ${n.id} is now the standard for ${slot}${cur ? ` (replaces #${cur.id})` : ""}` };
        }).immediate();
      }
      case "deprecate": {
        const n = playbookNote(db, a, "deprecated");
        if (n.tier === "deprecated") throw new Fail(`note ${n.id} is already deprecated`);
        if (!opts.confirmed) return log(n.author, "deprecate_requested", a), { text: `Deprecate note ${n.id}${n.tier === "standard" ? ` (the standard for ${n.slot})` : ""}? ${flat(n.title, 80)}`, confirm: { action: "deprecate", args: [a] } };
        db.query("UPDATE notes SET tier='deprecated', updated_at=? WHERE id=?").run(now, n.id);
        log(n.author, "deprecate", a);
        return { text: n.tier === "standard" ? `deprecated note ${n.id}; slot ${n.slot} has no standard until you approve one` : `deprecated note ${n.id}` };
      }
      case "reject": {
        // Not a tier: a rejected record drops out of /candidates and recommended; a later promote clears it.
        const n = playbookNote(db, a, "rejected");
        if (n.tier === "standard") throw new Fail(`note ${n.id} is the standard for ${n.slot}; deprecate it instead`);
        db.query("UPDATE notes SET rejected_at=?, updated_at=? WHERE id=?").run(now, now, n.id);
        log(n.author, "reject", a);
        return { text: `rejected note ${n.id}` };
      }
      case "slot":
        return db.transaction((): Result => {
          const n = playbookNote(db, a, "given a slot");
          slotCheck(b, n.domain, `a slot keeps its domain (${n.domain}/)`);
          const cur = standardOf(db, b);
          // Checked before the UPDATE, so the one-standard-per-slot index never raises a raw UNIQUE error.
          if (n.tier === "standard" && cur && cur.id !== n.id) throw new Fail(`slot ${b} already has a standard (#${cur.id}); deprecate one first`);
          db.query("UPDATE notes SET slot=?, updated_at=? WHERE id=?").run(b, now, n.id);
          log(n.author, "slot", `${n.id} ${b}`);
          return { text: `note ${n.id} slot: ${b}` };
        }).immediate();
      case "slot_rename":
        return db.transaction((): Result => {
          slotCheck(a, null, "");
          slotCheck(b, a.split("/")[0]!, `a slot keeps its domain (${a.split("/")[0]}/)`);
          if (a !== b && standardOf(db, a) && standardOf(db, b)) throw new Fail("both slots have a standard; deprecate one first");
          const moved = db.query("UPDATE notes SET slot=?, updated_at=? WHERE slot=?").run(b, now, a).changes;
          if (!moved) throw new Fail(`no records in slot ${a}`);
          log(null, "slot_rename", `${a} ${b}`);
          return { text: `slot ${a} renamed to ${b} (${moved} records)` };
        }).immediate();
      case "standards": {
        log(null, "standards", a);
        if (!a) {
          const rows = db.query("SELECT domain, count(*) c FROM notes WHERE tier='standard' GROUP BY domain ORDER BY domain").all() as { domain: string; c: number }[];
          if (!rows.length) return { text: "no standards yet" };
          const text = "Standards by domain:\n" + rows.map((r) => `\u{1F4DA} ${r.domain} (${r.c})`).join("\n");
          return { text, cards: [{ text, buttons: rows4(rows.map((r) => ({ text: `\u{1F4DA} ${r.domain} (${r.c})`, act: `standards ${r.domain}`, style: "primary" as const }))) }] };
        }
        if (!(DOMAINS as readonly string[]).includes(a)) throw new Fail(`usage: ${sp.usage} (${DOMAINS.join(", ")})`, 2);
        const rows = db.query("SELECT * FROM notes WHERE tier='standard' AND domain=? ORDER BY slot").all(a) as NoteRow[];
        if (!rows.length) return { text: `no ${a} standards yet` };
        const st = standing(db, rows.map((r) => r.id), now);
        const text = `Standards: ${a}\n` + rows.map((r) => `\u{1F7E2} #${r.id} ${r.slot}: ${flat(r.title, 80)}${isStale(r, st.get(r.id)!.lastPositiveAt, now) ? " \u26A0\uFE0F stale" : ""}`).join("\n");
        const all = rows.length > 8 ? `${text}\nButtons for the first 8; read the others with /show <id>.` : text;
        return { text: all, cards: [{ text: all, buttons: rows4(rows.slice(0, 8).map((r) => ({ text: `\u{1F4D6} #${r.id}`, act: `show ${r.id}`, style: "primary" as const }))) }] };
      }
      case "candidates": {
        log(null, "candidates");
        // Recommended records and proposals (a new version of a record, or a record in a slot that has a standard), live and
        // neither rejected nor tiered. ponytail: scores every live candidate per call; page it if a hub grows past thousands.
        const rows = db.query(`SELECT * FROM notes n WHERE n.tier IS NULL AND n.rejected_at IS NULL AND n.superseded_by IS NULL
          AND n.kind IN ('decision','component','design-tokens','pattern','tool-choice')`).all() as NoteRow[];
        const st = standing(db, rows.map((r) => r.id), now);
        const list = rows.filter((r) => st.get(r.id)!.recommended || r.parent !== null || (r.slot !== null && standardOf(db, r.slot)))
          .sort((x, y) => st.get(y.id)!.score - st.get(x.id)!.score || y.id - x.id);
        if (!list.length) return { text: "no candidates" };
        const cards = list.slice(0, 5).map((r) => candidateCard(db, r, st.get(r.id)!, now));
        if (list.length > 5) cards[4]!.text += `\n${list.length - 5} more`;
        // The CLI text holds every candidate: the cards, then one line each for the rest.
        const rest = list.slice(5).map((r) => `\u{1F7E1} #${r.id} v${r.version ?? 1} [${r.kind}] ${r.slot ?? "no slot"}: ${flat(r.title, 80)} \u00B7 score ${st.get(r.id)!.score.toFixed(2)}`);
        return { text: [cards.map((c) => c.text).join("\n\n"), ...rest].join("\n"), cards };
      }
      case "show": {
        const n = getNote(db, a);
        if (!n) throw new Fail("no such note");
        log(n.author, "show", a);
        const lin = db.query("SELECT * FROM notes WHERE lineage=? ORDER BY version, id").all(n.lineage ?? n.id) as NoteRow[];
        const st = standing(db, [...new Set([n.id, ...lin.map((r) => r.id)])], now);
        const s0 = st.get(n.id)!;
        const lines = [`#${n.id} v${n.version ?? 1} [${n.kind}] ${n.slot ?? "no slot"} \u00B7 ${tierOf(n, s0)} \u00B7 by ${flat(n.author, 63)}`, flat(n.title, 120),
          block(renderRecord(n), 3000)];
        const lv = lastVersions(lin);
        if (lin.length > 1) lines.push("Lineage:", ...(lv.earlier ? [lv.earlier] : []), ...lv.shown.map((r) => `v${r.version ?? 1} #${r.id} ${tierOf(r, st.get(r.id))} \u00B7 ${st.get(r.id)!.counts.adopted} adoptions`));
        if (s0.reasons.length) lines.push("Reasons:", ...s0.reasons.map((r) => `\u2502 ${flat(r, 200)}`));
        const buttons: Button[] = [];
        if (earlier(db, n)) buttons.push({ text: "\u{1F50D} View diff", act: `diff ${n.id}`, style: "primary" });
        if (n.tier === "standard") buttons.push({ text: "\u{1F5D1}\uFE0F Deprecate", act: `deprecate ${n.id}`, style: "danger" });
        const text = lines.join("\n");
        return { text, cards: [{ text, buttons: buttons.length ? [buttons] : [] }] };
      }
      case "diff": {
        const n = getNote(db, a);
        if (!n) throw new Fail("no such note");
        const o = b ? getNote(db, b) : diffTarget(db, n);
        if (!o) throw new Fail(b ? "no such note" : `nothing to compare note ${n.id} with`);
        log(n.author, "diff", `${n.id} ${o.id}`);
        // Both sides through previewOf, so no peer line break or bidi survives; every line is prefixed by lineDiff.
        const side = (r: NoteRow) => previewOf(`title: ${r.title}\n${renderRecord(r)}`);
        return { text: `diff #${o.id} \u2192 #${n.id}\n${lineDiff(side(o), side(n))}` };
      }
      case "staged": {
        // What a batch approval would publish, in full: only from that peer's current batch, and only under the batch id the
        // card was made for, so a Show button never reads a re-staged batch.
        const row = db.query("SELECT id, records FROM staged WHERE peer=? AND expires_at>?").get(a, now) as { id: string; records: string } | null;
        if (!row || row.id !== b) throw new Fail("that batch was replaced, published or has expired");
        const recs = (JSON.parse(row.records) as { records: Record<string, any>[] }).records;
        const i = Number(args[2]), r = Number.isInteger(i) ? recs[i - 1] : undefined;
        if (!r) throw new Fail(`no record ${args[2]} in that batch (it has ${recs.length})`);
        log(a, "staged", `${b} ${i}`);
        const pseudo = { kind: r.kind, body: r.body, meta: r.meta ? JSON.stringify(r.meta) : null, domain: r.domain ?? null, slot: r.slot ?? null,
          why_better: r.why_better ?? null, evidence: r.evidence ?? null } as NoteRow;
        const text = [`\u{1F50D} ${a}, batch ${b}, record ${i} of ${recs.length}`,
          `[${r.kind} \u00B7 ${r.domain ?? "-"} \u00B7 ${r.visibility ?? "linked"}] ${flat(String(r.title), 200)}`,
          `slot ${r.slot ?? "none"} \u00B7 tags ${(r.tags as string[]).length ? flat((r.tags as string[]).join(" "), 400) : "none"}${r.parent !== undefined ? ` \u00B7 new version of #${flat(String(r.parent), 20)}` : ""}`,
          block(renderRecord(pseudo), 4 * MAX_RECORD_BYTES)].join("\n"); // the whole record: the bot splits it into messages
        return { text };
      }
      case "status": {
        let l: Limits;
        try { l = opts.limits ?? limitsFromEnv(process.env); } catch (e) { throw new Fail((e as Error).message); }
        log(null, "status");
        return { text: statusText(db, l) };
      }
      case "digest": {
        log(null, "digest");
        return { text: digest(db, now - 7 * 86_400_000, now) ?? "Nothing new this week." };
      }
      case "visibility":
        if (!VIS.includes(b)) throw new Fail(`usage: ${sp.usage}`, 2);
        if (db.query("UPDATE peers SET max_visibility=? WHERE name=?").run(b, a).changes !== 1) throw new Fail(`no such peer: ${a}`);
        log(a, "max_visibility", `${a} ${b}`);
        return { text: `${a} max visibility: ${b}` };
      case "unpublish": {
        // The FTS delete trigger drops the index entry. Supersede links to it are left dangling on purpose: the note it
        // replaced stays superseded rather than silently becoming current again.
        const n = db.query("SELECT author FROM notes WHERE id=?").get(noteId(a)) as { author: string } | null;
        if (!n) throw new Fail("no such note");
        if (!opts.confirmed) return log(n.author, "unpublish_requested", a), { text: `Unpublish note ${a} by ${n.author}? It is deleted for everyone.`, confirm: { action: "unpublish", args: [a] } };
        db.transaction(() => {
          db.query("DELETE FROM notes WHERE id=?").run(noteId(a));
          db.query("DELETE FROM outcomes WHERE note_id=?").run(noteId(a));
        }).immediate();
        log(n.author, "unpublish", a);
        return { text: `unpublished note ${a}` };
      }
      case "note_visibility": {
        if (!VIS.includes(b)) throw new Fail(`usage: ${sp.usage}`, 2);
        const n = db.query("UPDATE notes SET visibility=?, updated_at=? WHERE id=? RETURNING author").get(b, now, noteId(a)) as { author: string } | null;
        if (!n) throw new Fail("no such note");
        log(n.author, "note_visibility", `${a} ${b}`);
        return { text: `note ${a} visibility: ${b}` };
      }
    }
    return { text: HELP, exit: 2 };
  } catch (e) {
    if (e instanceof Fail) { log(null, "cmd_refused", cmd); return { text: e.message, exit: e.exit }; } // no argument text
    throw e;
  }
}
