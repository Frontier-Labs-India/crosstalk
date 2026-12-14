import { arm, armed, handleCallback, newNonce, outcome, previewOf, store, EFFECT_PARTY, EFFECT_THUMBS, BTN_TTL_MS, type Callback, type Keyboard, type TelegramApi } from "./approvals";
import { audit, kvGet, kvSet, type Db } from "./db";
import { digest } from "./playbook";
import type { Conns } from "./server";
import { askFor, askSent, COMMANDS, isCommand, runCommand, usage, type Button, type PeerRow } from "./commands";
import { ackAsk, ASK_OPEN_MS, ownerAsk, pushUndelivered } from "./messages";
import { isLinked } from "./auth";
import { CLOSE_REVOKED } from "../../protocol/frames";

export { EFFECT_PARTY, EFFECT_THUMBS };
// say: plain text to the owner's chat (no parse_mode). typing: best-effort "typing…" chat action. draft: best-effort
// sendMessageDraft with empty text, Telegram's own "Thinking…" placeholder (a 30 s preview, gone once the bot sends).
export interface BotApi extends TelegramApi { say(text: string, confirmNonce?: string, kb?: Keyboard, effect?: string): Promise<number>; typing?(): Promise<void>; draft?(): Promise<void>; }

// Never put the URL (which contains the token) in an error or log line.
// Every call is bounded so a hung request cannot stall approvals or the poll loop.
async function call(token: string, method: string, body: unknown, signal: AbortSignal = AbortSignal.timeout(15_000)): Promise<any> {
  let r: Response;
  try {
    r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
    });
  } catch (e) {
    throw new Error(`telegram ${method}: ${String((e as Error)?.message ?? e).split(token).join("<redacted>")}`);
  }
  const j: any = await r.json().catch(() => null);
  if (!r.ok || !j?.ok) throw Object.assign(new Error(`telegram ${method}: http ${r.status}`), { status: r.status });
  return j.result;
}

// Styles, effects and disabled outcome buttons are cosmetic: a 400 on a message carrying any is retried once without them
// (disabled buttons dropped, emptied rows dropped, no reply_markup if nothing is left, which removes an edited message's
// keyboard), so an approval, invite or confirm is never lost to them. Anything else is not retried (no double send).
const plain = (b: any) => {
  const kb = b.reply_markup?.inline_keyboard.map((r: any[]) => r.filter((x) => !x.disabled).map(({ style, ...x }) => x)).filter((r: any[]) => r.length);
  return { ...b, message_effect_id: undefined, reply_markup: kb?.length ? { inline_keyboard: kb } : undefined };
};
const cosmetic = (b: any) => b.message_effect_id !== undefined || !!b.reply_markup?.inline_keyboard.flat().some((x: any) => x.style || x.disabled);
// R25: never a link preview, so Telegram never fetches a URL a peer chose.
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
const send400 = (token: string, method: string, body: any) =>
  call(token, method, body).catch((e) => { if (e.status !== 400 || !cosmetic(body)) throw e; return call(token, method, plain(body)); });

export function fetchTelegram(token: string, ownerId: number): BotApi {
  return {
    async say(text, nonce, kb, effect) {
      // Every confirm guards a destructive action, so Confirm is red.
      if (nonce) kb = [[{ text: "\u2705 Confirm", callback_data: `c:${nonce}`, style: "danger" }, { text: "\u2716\ufe0f Cancel", callback_data: `x:${nonce}`, style: "primary" }]];
      const r = await send400(token, "sendMessage", { chat_id: ownerId, ...NO_PREVIEW, text, ...(kb && { reply_markup: { inline_keyboard: kb } }), ...(effect && { message_effect_id: effect }) });
      return r.message_id as number;
    },
    async send(text, id, extra) {
      const r = await send400(token, "sendMessage", {
        chat_id: ownerId, ...NO_PREVIEW, text,
        reply_markup: { inline_keyboard: [[{ text: "\u2705 Allow", callback_data: `a:${id}`, style: "success" }, { text: "\u26D4 Deny", callback_data: `d:${id}`, style: "danger" }], ...(extra ?? [])] },
      });
      return r.message_id as number;
    },
    async typing() { await call(token, "sendChatAction", { chat_id: ownerId, action: "typing" }); },
    // Never carries text: the draft method has no link_preview_options, so peer text stays on sendMessage (R25).
    async draft() { await call(token, "sendMessageDraft", { chat_id: ownerId, draft_id: 1 + Math.floor(Math.random() * 2 ** 31), text: "" }); },
    async edit(messageId, text, kb) {
      await send400(token, "editMessageText", { chat_id: ownerId, ...NO_PREVIEW, message_id: messageId, text, ...(kb && { reply_markup: { inline_keyboard: kb } }) });
    },
    async answerCallback(id, text) { await call(token, "answerCallbackQuery", { callback_query_id: id, text }); },
  };
}

// The bot's command menu, shown only in the owner's private chat.
export const setOwnerCommands = (token: string, ownerId: number) =>
  call(token, "setMyCommands", { commands: COMMANDS, scope: { type: "chat", chat_id: ownerId } });

// The bot's public profile, set on every start. Best effort: each call on its own (setMyName is rate-limited across
// restarts), failures only logged; call() never puts the token in an error.
export const BOT_NAME = "crosstalk";
export const BOT_ABOUT = "Connects your Claude Code sessions across machines and brings their permission prompts to you here.";
export const setBotProfile = (token: string, log: (m: string) => void = console.error) => Promise.all([
  call(token, "setMyName", { name: BOT_NAME }),
  call(token, "setMyDescription", { description: BOT_ABOUT }),
  call(token, "setMyShortDescription", { short_description: BOT_ABOUT }),
].map((p) => p.catch((e) => log((e as Error).message))));

// Long-poll loop; returns a stop function. Edited messages go to onMessage too, which drops them.
// lastOk: when getUpdates last succeeded (the dashboard's health view); in memory only.
export const pollStats = { lastOk: null as number | null };
// With db, the last handled update_id is kept in kv, so a restart neither replays handled commands nor
// skips updates (e.g. approval taps) that arrived while the hub was down.
export function pollTelegram(token: string, onCallback: (cb: Callback) => Promise<void> | void, backoffMs = 1000,
  onMessage?: (m: any) => Promise<void> | void, db?: Db): () => void {
  const ac = new AbortController();
  (async () => {
    const last = db ? Number(kvGet(db, "tg_last_update_id") ?? NaN) : NaN;
    let offset = Number.isSafeInteger(last) ? last + 1 : 0, delay = backoffMs;
    while (!ac.signal.aborted) {
      try {
        const ups: any[] = await call(token, "getUpdates", { timeout: 30, offset, allowed_updates: ["callback_query", "message"] },
          AbortSignal.any([ac.signal, AbortSignal.timeout(40_000)]));
        delay = backoffMs;
        pollStats.lastOk = Date.now();
        for (const u of ups) {
          offset = Math.max(offset, u.update_id + 1);
          const m = u.message ?? u.edited_message;
          // Owner commands are marked handled before they run, so a crash mid-command never replays it (an /announce
          // twice); a callback (approval tap) only after, so one that arrived while the hub went down is not lost.
          if (u.callback_query) {
            try { await onCallback(u.callback_query); } catch (e) { console.error("callback:", (e as Error).message); }
            if (db) kvSet(db, "tg_last_update_id", String(u.update_id));
          } else {
            if (db) kvSet(db, "tg_last_update_id", String(u.update_id));
            if (m && onMessage) try { await onMessage(m); } catch (e) { console.error("message:", (e as Error).message); }
          }
        }
      } catch (e) {
        if (ac.signal.aborted) return;
        console.error((e as Error).message);
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 60_000);
      }
    }
  })();
  return () => ac.abort();
}

// Owner administration through the bot (R25).
export type BotCtx = { db: Db; conns: Conns; tg: BotApi; ownerId: number; now: () => number };
const MAX_AGE_S = 120, CONFIRM_TTL_MS = 120_000, REPLY_MAX = 4000, IGNORE_AUDIT_MS = 3_600_000;
const ignoredAt = new Map<number | string, number>(); // sender id -> last tg_ignored audit
const cap = (s: string) => (s.length > REPLY_MAX ? s.slice(0, REPLY_MAX - 2) + "\n\u2026" : s);
// Bot state lives in kv (store, in approvals.ts).
// Pending confirmations. mid is the bot message the buttons are on.
const pending = store<{ action: string; args: string[]; mid: number; expires: number }>("c");
// A bare command that needs arguments (and "/invite" without a name) asks a question; the owner's next plain message
// (through the same gates) is the answer. Owner id -> command and expiry.
const ASK_TTL_MS = 600_000;
// args: what is already known (/ask: the machine; "thread": the /ask conversation and its machine).
type Wait = { cmd: string; args?: string[]; expires: number };
const awaiting = store<Wait>("await");
const TWO_ARGS = ["link", "unlink", "visibility", "note_visibility", "promote", "slot", "slot_rename"];
const ASK_TAIL = "\nSend it as a message, or any /command to cancel.";
const copyKb = (line: string): Keyboard => [[{ text: "\u{1F4CB} Copy installer", copy_text: { text: line }, style: "success" }]];
// The invite flow (name question, then the installer line on a Copy button, to run or forward to a teammate); first on
// the menu, last on /peers so the machine buttons keep their indices.
const INVITE: Btn = { text: "\u2795 Invite a machine or teammate", act: "invite", style: "primary" };
const MENU: Btn[][] = [
  [INVITE, { text: "\u{1F5A5}\ufe0f Machines", act: "peers", style: "primary" }],
  [{ text: "\u{1F4DD} Notes", act: "notes", style: "primary" }, { text: "\u2753 Help", act: "help", style: "primary" }],
  [{ text: "\u{1F4AC} Ask a machine", act: "ask", style: "primary" }],
  [{ text: "\u{1F4DA} Standards", act: "standards", style: "primary" }, { text: "\u{1F5F3}\ufe0f Candidates", act: "candidates", style: "primary" }],
];
const HELLO = "\u{1F44B} crosstalk hub. Tap a button, or send a command:\n";
// /start and /help on Telegram: the commands by topic (usage lines from the command table), then how the bot behaves.
const HELP_GROUPS: [string, string[]][] = [
  ["\u{1F5A5}\ufe0f Machines", ["invite", "peers", "rotate", "link", "unlink", "visibility", "revoke", "status"]],
  ["\u{1F4AC} Talk to machines", ["ask", "announce", "resume"]],
  ["\u{1F4DD} Notes", ["notes", "note_visibility", "unpublish"]],
  ["\u{1F4DA} Playbook", ["standards", "candidates", "show", "diff", "promote", "reject", "deprecate", "slot", "slot_rename", "digest"]],
];
const TG_HELP = HELP_GROUPS.map(([h, cs]) => `\n${h}\n${cs.map(usage).join("\n")}`).join("\n") +
  "\n\n\u{1F4A1} Tips\nA command without its arguments asks for them (with machine buttons where it can).\n" +
  "Reply to a machine's message to continue an /ask conversation.\nRevoke, unlink, deprecate and unpublish ask you to confirm.\n" +
  "Buttons work only for you, in this chat: menus for 10 minutes, Confirm for 2, Allow/Deny for 30, an /ask message's Reply for the whole /ask conversation. A tapped approval or confirm shows its outcome.";
// Installer messages wait for their machine: the "waiting" line turns into "joined" on enroll (peer -> message).
const joining = store<{ mid: number; text: string; expires: number }>("join");
const waitLine = (peer: string, rotate: boolean) => `\u23F3 Waiting for ${peer} to ${rotate ? "rejoin" : "join"}\u2026`;

// Only the owner, in their own private chat, with a fresh unedited message. Anything else is dropped silently
// (no reply, so strangers learn nothing) and audited with the sender id only, never the text.
export async function handleMessage(ctx: BotCtx, m: any): Promise<void> {
  const { db, ownerId } = ctx;
  const t = ctx.now();
  const from = typeof m?.from?.id === "number" ? m.from.id : "?";
  const ignore = (why = "") => {
    // At most one row per sender per hour, so a stranger cannot flood the audit table.
    if (t - (ignoredAt.get(from) ?? -Infinity) < IGNORE_AUDIT_MS) return;
    if (ignoredAt.size > 10_000) for (const [k, v] of ignoredAt) if (t - v >= IGNORE_AUDIT_MS) ignoredAt.delete(k);
    ignoredAt.set(from, t);
    audit(db, t, null, "tg_ignored", `from=${from}${why && " " + why}`);
  };
  if (from !== ownerId || m?.chat?.type !== "private" || m?.chat?.id !== ownerId) return ignore();
  if (m.forward_origin !== undefined || m.forward_date !== undefined || m.via_bot !== undefined) return ignore("forwarded");
  if (m.edit_date !== undefined || typeof m.date !== "number" || Math.abs(t / 1000 - m.date) > MAX_AGE_S) return ignore("stale_or_edited");
  const text = typeof m.text === "string" ? m.text.trim() : "";
  const head = text.split(/\s/, 1)[0]!;
  let cmd = text.startsWith("/") ? head.slice(1).split("@")[0]!.toLowerCase().replaceAll("-", "_") : "help"; // "/cmd@BotName" works
  if (cmd === "start") cmd = "help";
  const rest = text.slice(head.length).trim();
  // A Telegram reply to a bot message of an /ask conversation continues it (a slash command is still a command).
  const rt = m.reply_to_message?.message_id;
  const conv = !text.startsWith("/") && typeof rt === "number" ? asks.get(db, rt) : undefined;
  if (conv && t <= conv.expires) return askMore(ctx, conv.thread, conv.peer, text);
  let args = cmd === "announce" ? (rest ? [rest] : []) : cmd === "ask" ? nameAndText(rest) : rest.split(/\s+/).filter(Boolean); // free text keeps newlines
  const w = awaiting.get(db, ownerId);
  const answer = !text.startsWith("/") && w !== undefined && t <= w.expires ? w : undefined; // a slash command cancels
  // Names and levels are lowercased (phone keyboards capitalise the first letter); free text and thread ids are not.
  // Only two-argument commands are split, so "my laptop" is one (refused) name, never an invite for "my".
  if (answer?.cmd === "thread") return askMore(ctx, answer.args![0]!, answer.args![1]!, text);
  if (answer) {
    cmd = answer.cmd;
    const v = cmd === "announce" || cmd === "resume" ? text : text.toLowerCase();
    args = answer.args ? [...answer.args, text] : cmd === "ask" ? nameAndText(text, true) : TWO_ARGS.includes(cmd) ? v.split(/\s+/) : [v];
  }
  await command(ctx, cmd, args, answer);
}

// Runs an owner command for a message or a button tap and replies. Every path ends the wait for an answer.
// Resolves to the command's exit code where a refusal is replied as plain text (a refused promote or reject), else undefined.
async function command(ctx: BotCtx, cmd: string, args: string[], answer?: Wait): Promise<number | undefined> {
  const { db, ownerId, tg } = ctx;
  const t = ctx.now();
  awaiting.delete(db, ownerId);
  const ask = askFor(cmd);
  if (ask && !args.length) {
    awaiting.set(db, ownerId, { cmd, expires: t + ASK_TTL_MS });
    const pick = PICK[cmd];
    return void await sayButtons(ctx, ask + ASK_TAIL, pick ? activePeers(ctx).slice(0, BTN_MAX).map((p) => [{ text: `${pick.icon} ${p}`, act: `${pick.act} ${p}`, style: pick.style }]) : []);
  }
  if (cmd === "ask" && args.length === 1 && activePeers(ctx).includes(args[0]!)) {
    awaiting.set(db, ownerId, { cmd, args, expires: t + ASK_TTL_MS });
    return void await tg.say(`\u{1F4AC} What should ${args[0]} do?${ASK_TAIL}`);
  }
  // One name where two are needed: offer the rest as buttons (only for an active machine; anything else gets usage).
  if (args.length === 1 && (cmd === "link" || cmd === "visibility") && activePeers(ctx).includes(args[0]!)) {
    const p = args[0]!;
    if (cmd === "link") return linkPicker(ctx, p, `\u{1F517} Link ${p} with\u2026`);
    return void await sayButtons(ctx, `\u{1F441}\ufe0f Max note visibility for ${p}?`, [[["\u{1F512}", "private"], ["\u{1F517}", "linked"], ["\u{1F30D}", "all"]]
      .map(([i, v]) => ({ text: `${i} ${v}`, act: `visibility ${p} ${v}`, style: "primary" as const }))]);
  }
  tg.typing?.().catch(() => {});
  const r = runCommand(db, t, cmd, args, { actor: "owner-tg", online: (p) => !!ctx.conns.get(p) });
  if (answer && r.exit) {
    awaiting.set(db, ownerId, answer); // a bad answer: keep waiting until the original deadline
    return void await tg.say(cap(`${r.text}\nSend another answer, or any /command to cancel.`));
  }
  if (r.peers) return peersView(ctx, r.peers);
  if (r.thread) return askSaid(ctx, r.thread, args[0]!, r.text);
  if (r.copy) {
    const peer = args[0]!, text = cap(`${r.text}\n\n${waitLine(peer, cmd === "rotate")}`);
    const mid = await tg.say(text, undefined, copyKb(r.copy));
    return joining.set(db, peer, { mid, text, expires: t + ASK_TTL_MS });
  }
  if (cmd === "help" || !isCommand(cmd)) return void await sayButtons(ctx, cap(HELLO + TG_HELP), MENU);
  // Cards (candidates, standards, show): only the cards are sent, each split if long, buttons on its last part.
  if (r.cards) { for (const c of r.cards) await sayLong(ctx, c.text, c.buttons); return; }
  if (!r.confirm) { await sayLong(ctx, r.text, []); return r.exit; }
  const nonce = newNonce();
  const mid = await tg.say(cap(r.text), nonce);
  pending.set(db, nonce, { ...r.confirm, mid, expires: t + CONFIRM_TTL_MS });
}

// Menu and per-machine buttons (/peers, and the pickers of a bare /rotate, /revoke, /link): b:<nonce>:<index>, the index
// into the message's buttons, whose act is a command line ("peers", "rotate laptop") or "pick <peer>" (link picker).
// Like the link buttons: bound to the bot message, single use, and each tap re-arms the message under a fresh nonce so
// it stays usable. Destructive acts go on to the confirm flow. Kept 10 minutes.
const BTN_MAX = 8;
type Btn = Button;
const PICK: Record<string, { act: string; icon: string; style: Btn["style"] }> = {
  ask: { act: "ask", icon: "\u{1F4AC}", style: "primary" },
  rotate: { act: "rotate", icon: "\u{1F501}", style: "primary" }, link: { act: "pick", icon: "\u{1F517}", style: "success" }, revoke: { act: "revoke", icon: "\u26D4", style: "danger" },
};
const activePeers = (ctx: BotCtx) =>
  (ctx.db.query("SELECT name FROM peers WHERE revoked_at IS NULL AND name<>'hub' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

// The keyboard under a fresh nonce; save(mid) stores the state once the message it is on is known. ttl: the Reply button
// of an /ask conversation lives as long as the conversation.
async function sayButtons(ctx: BotCtx, text: string, rows: Btn[][], ttl?: number): Promise<number> {
  const v = arm(ctx, text, rows, ttl);
  const mid = await ctx.tg.say(text, undefined, v.kb); // if this throws, nothing is stored
  v.save?.(mid);
  return mid;
}

// Long replies go out as several messages, split on line boundaries; a line longer than one message is cut and its
// continuations "│ "-prefixed, so no part starts with unprefixed peer text. The buttons go on the last part.
export function splitReply(text: string, max = REPLY_MAX): string[] {
  // Cut on code points, so an emoji is never split into a lone surrogate (which Telegram refuses).
  const cutAt = (l: string, from: number, n: number) => { let e = Math.min(l.length, from + n); if (e < l.length && /[\uD800-\uDBFF]/.test(l[e - 1]!)) e--; return e; };
  const lines = text.split("\n").flatMap((l) => {
    if (l.length <= max) return [l];
    let e = cutAt(l, 0, max);
    const out = [l.slice(0, e)];
    while (e < l.length) { const s = e; e = cutAt(l, s, max - 2); out.push("\u2502 " + l.slice(s, e)); }
    return out;
  });
  const parts: string[] = [];
  let cur = "";
  for (const l of lines) {
    if (cur && cur.length + 1 + l.length > max) { parts.push(cur); cur = l; } else cur = cur ? `${cur}\n${l}` : l;
  }
  return [...parts, cur];
}
async function sayLong(ctx: BotCtx, text: string, rows: Btn[][]): Promise<void> {
  const parts = splitReply(text);
  for (const p of parts.slice(0, -1)) await ctx.tg.say(p);
  await sayButtons(ctx, parts.at(-1)!, rows);
}

// The weekly digest, checked hourly. The first check only starts the clock (the first digest comes a week after the
// upgrade); digest_last advances only once Telegram took the message, so a failure is retried at the next check.
export const DIGEST_EVERY_MS = 7 * 86_400_000;
// A digest is split once and its parts queued in kv (digest_pending); each part leaves the queue only after Telegram took
// it, so a failure half way resends only the rest, never a part already delivered.
export async function maybeDigest(ctx: BotCtx): Promise<void> {
  const { db } = ctx;
  const now = ctx.now(), last = Number(kvGet(db, "digest_last") ?? NaN);
  const pending = () => JSON.parse(kvGet(db, "digest_pending") ?? "[]") as string[];
  if (!Number.isFinite(last)) return kvSet(db, "digest_last", String(now));
  if (!pending().length && now - last >= DIGEST_EVERY_MS) {
    const text = digest(db, last, now);
    kvSet(db, "digest_pending", JSON.stringify(text ? splitReply(text) : []));
    kvSet(db, "digest_last", String(now));
  }
  for (let q = pending(); q.length; q = pending()) {
    await ctx.tg.say(q[0]!);
    kvSet(db, "digest_pending", JSON.stringify(q.slice(1)));
  }
}

// /peers: status dots and, for up to 8 active machines, Rotate / Link / Revoke.
async function peersView(ctx: BotCtx, rows: PeerRow[]): Promise<void> {
  if (!rows.length) return void await sayButtons(ctx, "No machines yet. Invite your first one:", [[INVITE]]);
  const lines = rows.map((p) => `${p.revoked ? "\u{1F534}" : p.online ? "\u{1F7E2}" : "\u26AA"} ${p.name}${p.revoked ? " (revoked)" : ""} \u00B7 links: ${p.links?.replaceAll(",", ", ") ?? "none"} \u00B7 notes: ${p.mv}`);
  const active = rows.filter((p) => !p.revoked && p.name !== "hub").map((p) => p.name);
  if (active.length > BTN_MAX) lines.push(`${active.length - BTN_MAX} more: use /rotate, /link or /revoke with a name`);
  await sayButtons(ctx, cap(`\u{1F5A5}\ufe0f Machines (${rows.length})  \u{1F7E2} online \u26AA offline \u{1F534} revoked\n\n${lines.join("\n")}`),
    active.slice(0, BTN_MAX).map((p) => [
      { text: `\u{1F501} Rotate ${p}`, act: `rotate ${p}`, style: "primary" },
      { text: `\u{1F517} Link ${p}`, act: `pick ${p}`, style: "success" },
      { text: `\u26D4 Revoke ${p}`, act: `revoke ${p}`, style: "danger" }]).concat([[INVITE]]));
}

async function buttonTap(ctx: BotCtx, cb: Callback): Promise<void> {
  const { db, tg } = ctx;
  const t = ctx.now();
  const m = /^b:([A-Za-z0-9_-]{22}):(\d{1,3})$/.exec(cb.data);
  const s = m ? armed.get(db, m[1]!) : undefined;
  const btn = m && s?.rows.flat()[Number(m[2])];
  if (!m || !s || !btn) return tg.answerCallback(cb.id, "unknown or expired");
  if (cb.message?.message_id !== s.mid) {
    audit(db, t, null, "tg_callback_stale", `button msg=${cb.message?.message_id}`);
    return tg.answerCallback(cb.id, "stale button");
  }
  if (btn.disabled) return tg.answerCallback(cb.id, "already done");
  // keep: read-only buttons on another keyboard (the Show buttons of a batch approval): never re-armed or edited, so
  // the message keeps its Allow/Deny; still owner-only and bound to that message.
  if (s.keep) {
    if (t > s.expires) return tg.answerCallback(cb.id, "expired");
    // Each read-only button works once per card, so repeated taps cannot flood the chat with a long record.
    const i = Number(m[2]);
    if (s.used?.includes(i)) return tg.answerCallback(cb.id, "already shown above");
    armed.set(db, m[1]!, { ...s, used: [...(s.used ?? []), i] });
    await tg.answerCallback(cb.id, "ok");
    const [cmd, ...args] = btn.act.split(" ");
    return void await command(ctx, cmd!, args);
  }
  armed.delete(db, m[1]!); // single use
  if (t > s.expires) {
    try { await tg.edit(s.mid, s.text, outcome("\u231B Expired")); } catch (e) { console.error("tg edit:", (e as Error).message); } // drop the dead buttons
    return tg.answerCallback(cb.id, "expired; send the command again");
  }
  const [cmd, ...args] = btn.act.split(" ");
  const rearm = async (rows: Btn[][]) => { // under a fresh nonce
    const v = arm(ctx, s.text, rows, s.ttl);
    v.save?.(s.mid);
    try { await tg.edit(s.mid, s.text, v.kb); } catch (e) { console.error("tg edit:", (e as Error).message); }
  };
  // A candidate card's Approve or Reject settles it. The tapped nonce is already spent; the card is re-armed only after
  // the command ran: done, Approve and Reject turn disabled (View diff stays); refused (or failed), the card comes back
  // as it was, so the owner can retry. The command re-validates either way.
  const settles = (a: string) => /^(promote|reject) /.test(a);
  if (settles(btn.act)) {
    await tg.answerCallback(cb.id, "ok");
    let exit: number | undefined = 1;
    try { exit = await command(ctx, cmd!, args); } finally {
      await rearm(exit ? s.rows : s.rows.map((r) => r.map((b) => (settles(b.act) ? { ...b, disabled: true } : b))));
    }
    return;
  }
  await rearm(s.rows);
  await tg.answerCallback(cb.id, "ok");
  if (cmd === "pick") { awaiting.delete(db, ctx.ownerId); return linkPicker(ctx, args[0]!, `\u{1F517} Link ${args[0]} with\u2026`); }
  if (cmd === "reply") { // args: thread, peer
    awaiting.set(db, ctx.ownerId, { cmd: "thread", args, expires: t + ASK_TTL_MS });
    return void await tg.say(`\u21A9\ufe0f Your reply to ${args[1]}?${ASK_TAIL}`);
  }
  await command(ctx, cmd!, args); // revoke lands in the confirm flow; rotate re-validates the name
}

// One-tap linking (after a join, or from /peers). Each tap consumes its nonce (single use, bound to the bot message) and
// the message is re-rendered with the peers still unlinked under a fresh nonce. Buttons only ever offer the peers listed
// when the message was sent (offered, at most 8), never later joiners. Kept 10 minutes.
const LINK_TTL_MS = 600_000, LINK_MAX = 8;
type LinkBase = { peer: string; header: string; log: string[]; offered?: string[]; more?: number };
type LinkState = LinkBase & { targets: string[]; mid: number; expires: number };
const links = store<LinkState>("l");

function activeOthers(ctx: BotCtx, peer: string) {
  const names = activePeers(ctx).filter((n) => n !== peer);
  return { todo: names.filter((n) => !isLinked(ctx.db, peer, n)), linked: names.filter((n) => isLinked(ctx.db, peer, n)) };
}

// The link message text and, unless final or nothing is left to link, its buttons under a fresh nonce (save as in arm).
function joinView(ctx: BotCtx, s: LinkBase, final = false, note = ""): { text: string; kb?: Keyboard; save?: (mid: number) => void } {
  const { todo: all, linked } = activeOthers(ctx, s.peer);
  if (!s.offered) [s.offered, s.more] = [all.slice(0, LINK_MAX), Math.max(0, all.length - LINK_MAX)]; // snapshot at send time
  const todo = all.filter((n) => s.offered!.includes(n));
  const lines = [s.header, ...s.log];
  if (linked.length) lines.push(`Already linked: ${linked.join(", ")}`);
  if (!todo.length && !linked.length) lines.push("No other machines to link yet.");
  if (note) lines.push(note);
  if (s.more) lines.push(`${s.more} more: use /link ${s.peer} <peer>`);
  if (final || !todo.length) return { text: cap(lines.join("\n")) };
  const targets = todo;
  const nonce = newNonce();
  return {
    text: cap(lines.join("\n")), save: (mid) => links.set(ctx.db, nonce, { ...s, targets, mid, expires: ctx.now() + LINK_TTL_MS }),
    kb: [...targets.map((p, i) => [{ text: `\u{1F517} Link with ${p}`, callback_data: `l:${nonce}:${i}`, style: "success" as const }]),
      [{ text: s.more ? `\u{1F517} Link with these ${targets.length}` : "\u{1F517} Link with all", callback_data: `l:${nonce}:a`, style: "success" },
        { text: "\u2714\ufe0f Done", callback_data: `l:${nonce}:d`, style: "primary" }]],
  };
}

async function linkPicker(ctx: BotCtx, peer: string, header: string, effect?: string): Promise<void> {
  const v = joinView(ctx, { peer, header, log: [] });
  const mid = await ctx.tg.say(v.text, undefined, v.kb, effect); // if this throws, nothing is stored
  v.save?.(mid);
}

// Called after a successful enroll. Never carries a token. The installer message's "waiting" line becomes "joined";
// a new machine gets a 🎉 notice with Link buttons; a rotation keeps its links, so it gets no buttons.
export async function notifyJoin(ctx: BotCtx, peer: string, rotated: boolean): Promise<void> {
  const w = joining.get(ctx.db, peer);
  joining.delete(ctx.db, peer);
  const done = rotated ? `\u{1F504} ${peer} rejoined` : `\u2705 ${peer} joined`;
  if (w && w.expires >= ctx.now()) try { await ctx.tg.edit(w.mid, w.text.replace(waitLine(peer, rotated), done)); } catch (e) { console.error("tg edit:", (e as Error).message); }
  if (rotated) return void await ctx.tg.say(`\u{1F504} ${peer} rejoined with a new token`);
  await linkPicker(ctx, peer, done, EFFECT_PARTY);
}

async function linkTap(ctx: BotCtx, cb: Callback): Promise<void> {
  const { db, tg } = ctx;
  const t = ctx.now();
  const m = /^l:([A-Za-z0-9_-]{22}):(\d|a|d)$/.exec(cb.data);
  const s = m ? links.get(db, m[1]!) : undefined;
  if (!m || !s) return tg.answerCallback(cb.id, "unknown or expired");
  if (cb.message?.message_id !== s.mid) {
    audit(db, t, null, "tg_callback_stale", `link msg=${cb.message?.message_id}`);
    return tg.answerCallback(cb.id, "stale button");
  }
  links.delete(db, m[1]!); // single use
  const doLink = (b: string) => s.log.push(runCommand(db, t, "link", [s.peer, b], { actor: "owner-tg" }).text); // re-validates
  let v;
  if (t > s.expires) v = joinView(ctx, s, true, "Buttons expired; use /link.");
  else if (m[2] === "d") v = joinView(ctx, s, true);
  else if (m[2] === "a") { for (const b of s.targets) doLink(b); v = joinView(ctx, s, true); }
  else {
    const b = s.targets[Number(m[2])];
    if (b) doLink(b);
    v = joinView(ctx, s);
  }
  v.save?.(s.mid);
  // Nothing left to tap (Done, Link with all, the last link, expiry): the keyboard becomes its outcome.
  const kb = v.kb ?? outcome(t > s.expires ? "\u231B Expired" : "\u2714\ufe0f Done");
  try { await tg.edit(s.mid, v.text, kb); } catch (e) { console.error("tg edit:", (e as Error).message); }
  await tg.answerCallback(cb.id, "ok");
}

// /ask conversations (R25 like every command). The bot messages of one (the "sent" notice and each forwarded reply)
// map to its thread for a week, so a Telegram reply on any of them continues it.
const ASK_CONV_MS = ASK_OPEN_MS, ASK_SHOW_MAX = 3500;
const asks = store<{ thread: string; peer: string; expires: number }>("ask");
// "/ask laptop run it\nnow": the machine, then the text as typed. A typed answer's name is lowercased like other answers.
function nameAndText(s: string, lower = false): string[] {
  const i = s.search(/\s/), name = i < 0 ? s : s.slice(0, i);
  return [lower ? name.toLowerCase() : name, i < 0 ? "" : s.slice(i).trim()].filter(Boolean);
}
// A peer's reply arrives whole over its socket (there is nothing to stream), so for an online machine the bot only shows
// Telegram's "Thinking…" draft under the Sent notice; fire and forget, any failure ignored.
async function askSaid(ctx: BotCtx, thread: string, peer: string, text: string): Promise<void> {
  try { pushUndelivered(ctx); } catch (e) { console.error("push:", (e as Error).message); } // now, not at the next 10 s tick
  const mid = await ctx.tg.say(text);
  asks.set(ctx.db, mid, { thread, peer, expires: ctx.now() + ASK_CONV_MS });
  if (ctx.conns.get(peer)) ctx.tg.draft?.().catch(() => {});
}
async function askMore(ctx: BotCtx, thread: string, peer: string, text: string): Promise<void> {
  awaiting.delete(ctx.db, ctx.ownerId);
  const r = ownerAsk(ctx.db, ctx.now(), peer, text, thread);
  if (typeof r === "string") return void await ctx.tg.say(r);
  await askSaid(ctx, thread, peer, askSent(peer, !!ctx.conns.get(peer)));
}

// A peer's reply on an /ask thread (the only peer text the hub forwards to the owner): plain text, every line prefixed so
// none can pass for a hub line, invisible and control characters removed, capped; marked with the peer's enrolled name.
// id: the stored reply, acked once Telegram took it; a failure is audited and the hub tick retries it.
export async function notifyAskReply(ctx: BotCtx, peer: string, thread: string, body: string, id?: string): Promise<void> {
  const b = previewOf(body), n = b.length - ASK_SHOW_MAX;
  const shown = b.slice(0, ASK_SHOW_MAX) + (n > 0 ? `\n\u2026[truncated, ${n} more chars]` : "");
  let mid: number;
  try {
    mid = await sayButtons(ctx, cap(`\u{1F4AC} ${peer}:\n` + shown.split("\n").map((l) => "\u2502 " + l).join("\n")),
      [[{ text: "\u21A9\ufe0f Reply", act: `reply ${thread} ${peer}`, style: "primary" }]], ASK_CONV_MS);
  } catch (e) {
    audit(ctx.db, ctx.now(), peer, "ask_forward_failed", thread);
    return void console.error("ask forward:", (e as Error).message);
  }
  if (id) ackAsk(ctx.db, id, ctx.now());
  asks.set(ctx.db, mid, { thread, peer, expires: ctx.now() + ASK_CONV_MS });
}

// c:/x: confirm, l: link, b: menu and per-machine buttons; everything else is an approval verdict (a:/d:).
// All of them only from the owner, on a message in the owner's private chat.
export async function handleBotCallback(ctx: BotCtx, cb: Callback): Promise<void> {
  const { db, tg, ownerId } = ctx;
  const t = ctx.now();
  if (!/^[cxlb]:/.test(cb.data ?? "")) return handleCallback(db, ctx.conns, tg, cb, ownerId, t);
  const chat = cb.message?.chat;
  if (cb.from?.id !== ownerId || chat?.type !== "private" || chat.id !== ownerId) {
    audit(db, t, null, "tg_callback_rejected", `from=${cb.from?.id}`);
    return tg.answerCallback(cb.id, "not allowed");
  }
  if (cb.data.startsWith("l:")) return linkTap(ctx, cb);
  if (cb.data.startsWith("b:")) return buttonTap(ctx, cb);
  const m = /^([cx]):([A-Za-z0-9_-]{22})$/.exec(cb.data);
  const p = m ? pending.get(db, m[2]!) : undefined;
  if (!m || !p) return tg.answerCallback(cb.id, "unknown or expired");
  // Same discipline as approvals: the tap must come from the very message the buttons were sent on.
  if (cb.message?.message_id !== p.mid) {
    audit(db, t, null, "tg_callback_stale", `confirm msg=${cb.message?.message_id}`);
    return tg.answerCallback(cb.id, "stale button");
  }
  pending.delete(db, m[2]!); // single use
  let text: string, label = "\u2705 Confirmed";
  if (t > p.expires || m[1] === "x") {
    const what = t > p.expires ? "expired" : "cancelled";
    audit(db, t, null, "tg_confirm", `${what} ${p.action}`, "owner-tg");
    text = what === "expired" ? "Expired; nothing was done." : "Cancelled.";
    label = what === "expired" ? "\u231B Expired" : "\u2716\ufe0f Cancelled";
  } else {
    const r = runCommand(db, t, p.action, p.args, { actor: "owner-tg", confirmed: true }); // re-validates current state
    text = r.text;
    if (r.exit) label = "\u26A0\ufe0f Not done";
    if (p.action === "revoke" && !r.exit) ctx.conns.get(p.args[0]!)?.close(CLOSE_REVOKED, "revoked");
  }
  try { await tg.edit(p.mid, cap(text), outcome(label)); } catch (e) { console.error("tg edit:", (e as Error).message); }
  await tg.answerCallback(cb.id, "ok");
}
