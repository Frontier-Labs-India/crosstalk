// crossctl-admin: break-glass host CLI over commands.ts (the owner's Telegram bot runs the same commands).
import { openDb } from "./db";
import { installerError, runCommand } from "./commands";

const USAGE = "usage: admin invite [peer]|rotate peer|link a b|unlink a b|revoke peer|peers|notes|thread resume id|announce text|ask peer text|promote note-id|unpublish note-id|note-visibility note-id private|linked|all|peer set peer max-visibility private|linked|all|promote note-id [slot]|deprecate note-id|reject note-id|slot note-id slot|slot-rename old new|standards [domain]|candidates|show note-id|diff note-id [other-id]|digest|status";
let [cmd = "", ...args] = process.argv.slice(2);
// Existing argument forms: "thread resume <id>" and "peer set <p> max-visibility <v>".
if (cmd === "thread") {
  if (args[0] !== "resume") { console.error(USAGE); process.exit(2); }
  [cmd, args] = ["resume", args.slice(1)];
} else if (cmd === "peer") {
  if (args[0] !== "set" || args[2] !== "max-visibility") { console.error(USAGE); process.exit(2); }
  [cmd, args] = ["visibility", [args[1]!, args[3]!].filter((x) => x !== undefined)];
} else if (cmd === "help" || cmd === "resume" || cmd === "visibility") { console.error(USAGE); process.exit(2); }

const installerBad = installerError(process.env); // never print an install line built from a malformed URL
if (installerBad) { console.error(installerBad); process.exit(1); }
const db = openDb(process.env.HUB_DB ?? "hub.db");
// The CLI is the owner at the host shell: destructive commands run without a confirm step.
const r = runCommand(db, Date.now(), cmd, args, { actor: "owner-cli", confirmed: true });
if (r.exit) { console.error(r.exit === 2 ? USAGE : r.text); process.exit(r.exit); }
console.log(r.value ?? r.text);
// stdout stays the bare code for scripts; the installer line goes to stderr for the owner.
if (r.value && (cmd === "invite" || cmd === "rotate")) console.error(r.copy ? `On the new machine, in the project directory:\n${r.copy}` : r.text);
