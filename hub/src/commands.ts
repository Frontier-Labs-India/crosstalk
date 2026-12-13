// Owner commands, shared by the host CLI (admin.ts) and the Telegram bot (telegram.ts).
import { audit, type Db } from "./db";
import { announce, ownerAsk } from "./messages";
import { newInvite, link, unlink, revoke, isActive } from "./auth";
import { flat } from "./approvals";
import { PEER_NAME } from "../../protocol/frames";

// HUB_PUBLIC_URL: this hub's public https origin (a compose hub sets it from DOMAIN); invite lines point at its installer.
export const INSTALL_URL = `${process.env.HUB_PUBLIC_URL || "https://hub.authcha.cloud"}/install.sh`;

export type Result = {
  text: string;
  confirm?: { action: string; args: string[] }; // destructive: run again with confirmed=true to execute
  value?: string; // machine-readable output (the bare code) for the CLI
  copy?: string; // the ready-to-paste installer line (the bot puts it on a Copy button)
  exit?: 1 | 2; // failure: 1 = refused, 2 = usage
  peers?: PeerRow[]; // /peers as data, for the bot's own view
  thread?: string; // /ask: the conversation the owner can continue
};
export type PeerRow = { name: string; online: boolean; revoked: boolean; mv: string; links: string | null };
export type Opts = { actor?: "owner-cli" | "owner-tg"; confirmed?: boolean; online?: (peer: string) => boolean };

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
  promote: { n: 1, usage: "/promote <note-id>", description: "Promote a note to practice", ask: "\u2B50 Which note? Send its id (see /notes)." },
  visibility: { n: 2, usage: "/visibility <peer> <private|linked|all>", description: "Set a peer's max note visibility", peers: 1,
    ask: "\u{1F441}\ufe0f Which machine and level? Send e.g. laptop linked (private, linked or all)." },
  unpublish: { n: 1, usage: "/unpublish <note-id>", description: "Delete a note (asks to confirm)", ask: "\u{1F5D1}\ufe0f Which note should be deleted? Send its id (see /notes)." },
  // Telegram command names allow only a-z, 0-9 and _; "note-visibility" is accepted too (see runCommand).
  note_visibility: { n: 2, usage: "/note_visibility <note-id> <private|linked|all>", description: "Set one note's visibility (ignores ceilings)",
    ask: "\u{1F441}\ufe0f Which note and level? Send e.g. 12 private (private, linked or all)." },
  help: { n: 0, usage: "/help", description: "Show the commands" },
};
export const COMMANDS = Object.entries(SPEC).map(([command, s]) => ({ command, description: s.description }));
const spec = (cmd: string) => (Object.hasOwn(SPEC, cmd.replaceAll("-", "_")) ? SPEC[cmd.replaceAll("-", "_")] : undefined);
export const isCommand = (cmd: string) => !!spec(cmd);
export const askFor = (cmd: string) => spec(cmd)?.ask;
const HELP = "crosstalk hub commands:\n" + Object.values(SPEC).map((s) => `${s.usage} - ${s.description}`).join("\n");
const VIS = ["private", "linked", "all"];

class Fail extends Error { constructor(m: string, public exit: 1 | 2 = 1) { super(m); } }
const noteId = (id: string) => (/^\d{1,15}$/.test(id) ? Number(id) : -1);
const installLine = (code: string, name: string) => `curl -fsSL ${INSTALL_URL} | bash -s -- ${code} ${name}`;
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
          return { value: code, text: `Invite code (single use, expires in 10 minutes):\n${code}\n\nOn the new machine:\ncurl -fsSL ${INSTALL_URL} | bash -s -- ${code} <peer-name>` };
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
        const r = ownerAsk(db, now, a, args.slice(1).join(" "), undefined, actor);
        if (typeof r === "string") throw new Fail(r);
        return { thread: r.thread, text: askSent(a, !!opts.online?.(a)) };
      }
      case "announce": {
        let n: number;
        try { n = announce(db, args.join(" "), now, actor); } catch (e) { throw new Fail((e as Error).message); }
        return { text: `queued for ${n} peers` };
      }
      case "promote":
        if (db.query("UPDATE notes SET kind='practice', updated_at=? WHERE id=?").run(now, Number(a)).changes !== 1) throw new Fail("no such note");
        log(null, "promote", a);
        return { text: `promoted note ${a} to practice` };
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
        db.query("DELETE FROM notes WHERE id=?").run(noteId(a));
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
