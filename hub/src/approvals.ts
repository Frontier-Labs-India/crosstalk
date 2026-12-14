import type { Db } from "./db";
import { audit, kvGet, kvSet } from "./db";
import { isActive } from "./auth";
import type { Handler, Conns } from "./server";
import type { NoteFields } from "../../protocol/frames";
import { INVISIBLE } from "../../protocol/secrets";

export interface TelegramApi {
  send(text: string, approvalRowid: number, extra?: Keyboard): Promise<number>; // extra: rows under Allow/Deny
  edit(messageId: number, text: string, kb?: Keyboard): Promise<void>; // without kb the buttons are removed
  answerCallback(id: string, text: string): Promise<void>;
  // Plain text to the owner's chat; with a nonce it carries Confirm/Cancel, else kb if given; effect: message_effect_id.
  say?(text: string, confirmNonce?: string, kb?: Keyboard, effect?: string): Promise<number>;
}
// Message effects (sendMessage in the owner's private chat only): 🎉 and 👍.
export const EFFECT_PARTY = "5046509860389126442", EFFECT_THUMBS = "5107584321108051014";
// Inline keyboard rows: callback buttons, or (Bot API copy_text) a button that copies its text to the clipboard.
// style (Bot API 9.4) colours a button; older clients ignore it.
type Style = { style?: "success" | "danger" | "primary" };
// disabled (Bot API 10.3): a button that does nothing, used only for the outcome shown after a final tap.
export type Keyboard = (({ text: string; callback_data: string } | { text: string; copy_text: { text: string } } | { text: string; disabled: Record<string, never> }) & Style)[][];
// The keyboard after a final tap (verdict, confirm, Done, expiry): one disabled button naming the outcome. Display only:
// the nonce or approval is already consumed, and a disabled button carries no callback data at all.
export const outcome = (text: string): Keyboard => [[{ text, disabled: {} }]];
// message: the Telegram message whose button was tapped (TG_FAKE stdin lines carry it too).
export type Callback = { id: string; from: { id: number }; data: string; message?: { message_id: number; chat?: { id: number; type: string } } };

export const APPROVAL_TTL_MS = 1_800_000;

// Bot state (pending questions, confirms, buttons) lives in kv as JSON under "tg:<kind>:<key>", each entry with its own
// expiry, so a restart keeps it; purge (hourly and at startup) drops expired rows. Single use and message binding are
// unchanged: an entry is only stored once its bot message id is known, and deleted before its action runs.
export const store = <T extends { expires: number }>(kind: string) => ({
  get: (db: Db, k: string | number): T | undefined => { const v = kvGet(db, `tg:${kind}:${k}`); return v === null ? undefined : JSON.parse(v); },
  set: (db: Db, k: string | number, v: T) => kvSet(db, `tg:${kind}:${k}`, JSON.stringify(v)),
  delete: (db: Db, k: string | number) => void db.query("DELETE FROM kv WHERE key=?").run(`tg:${kind}:${k}`),
});
export const newNonce = () => crypto.getRandomValues(new Uint8Array(16)).toBase64({ alphabet: "base64url", omitPadding: true });
// Menu and command buttons: b:<nonce>:<index>, the index into the message's buttons, whose act is a command line.
// keep: read-only buttons on another keyboard (a batch card's Show buttons), not re-armed or edited on a tap.
export const BTN_TTL_MS = 600_000;
type Btn = { text: string; act: string; style?: "success" | "danger" | "primary"; disabled?: boolean };
type Armed = { text: string; rows: Btn[][]; mid: number; ttl?: number; expires: number; keep?: boolean; used?: number[] };
export const armed = store<Armed>("b");
// The keyboard under a fresh nonce; save(mid) stores the state once the message it is on is known.
export function arm(ctx: { db: Db; now: () => number }, text: string, rows: Btn[][], ttl = BTN_TTL_MS, keep = false): { kb?: Keyboard; save?: (mid: number) => void } {
  if (!rows.length) return {};
  const nonce = newNonce();
  let i = 0;
  return { save: (mid) => armed.set(ctx.db, nonce, { text, rows, mid, ttl, expires: ctx.now() + ttl, ...(keep && { keep }) }),
    // A disabled button still takes its index, so the buttons after it keep theirs.
    kb: rows.map((r) => r.map((b) => (i++, b.disabled ? { text: b.text, disabled: {} } : { text: b.text, callback_data: `b:${nonce}:${i - 1}`, ...(b.style && { style: b.style }) }))) };
}
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "..." : s);
const INVIS = INVISIBLE; // zero-width, soft hyphen, bidi and other invisible format characters (protocol/secrets.ts)
const CTRL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/g;
// Strip bidi/zero-width; control chars (incl. \r \n) -> space so peer text cannot forge lines.
export const flat = (s: string, n: number) => cut(s.replace(INVIS, "").replace(CTRL, " "), n);
const MAX_PENDING = 5, PREVIEW_MAX = 1000, TEXT_MAX = 4000;
const GOOD_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Keeps newlines (rendered prefixed); other control chars -> space.
export const previewOf = (s: string) => s.replace(INVIS, "").replace(/\r\n?|\u2028|\u2029|\u0085/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ");

// Every peer-controlled line of the preview is prefixed, so none can start with a hub label.
// Returns the preview as displayed (stored too) and the full text, capped at 4000 chars.
function render(peer: string, tool: string, desc: string, raw: string): { shown: string; text: string } {
  for (let limit = PREVIEW_MAX; ; ) {
    const n = raw.length - limit;
    const shown = raw.slice(0, limit) + (n > 0 ? `\n\u2026[truncated, ${n} more chars]` : "");
    const text = `\u{1F510} Approval request (crosstalk hub)\nPeer: ${peer}\nTool: ${tool}\nDescription: ${desc}\nInput:\n` +
      shown.split("\n").map((l) => "\u2502 " + l).join("\n");
    if (text.length <= TEXT_MAX || limit === 0) return { shown, text };
    limit = Math.max(0, limit - (text.length - TEXT_MAX));
  }
}

// The listing of a staged batch, rendered once at stage time and stored with it: the same text on the Telegram card, in
// stage_notes's summary and in the terminal prompt (publish_notes repeats it), so the commit requires exactly what the
// owner saw. Per record, every field that changes what is published or whom it affects: kind, domain, visibility, title,
// slot, tags, a parent (the record it would replace, with its title and author), file paths and a preview link, sizes,
// and the first body line. Every line is "│ "-prefixed and peer text is flattened, so no record can forge another's line.
// The last line is a hash of the stored records. The parent's title is another project's text and reaches the session in
// stage_notes's summary, so its "<" becomes "‹" (R21): it can never open or close a tag there.
const bytes = (s: string) => new TextEncoder().encode(s).length;
export type ParentInfo = { id: number; title: string; author: string; slot: string | null };
export function batchListing(records: NoteFields[], parents: (ParentInfo | null)[] = []): string {
  const lines = records.flatMap((r, i) => {
    const files = Array.isArray(r.meta?.files) ? (r.meta!.files as { path?: unknown; content?: unknown }[]) : [];
    const first = r.body.split("\n").find((l) => l.trim()) ?? "";
    const p = parents[i];
    const links = [files.length ? `files: ${flat(files.map((f) => String(f?.path ?? "")).join(", "), 100)}` : "",
      typeof r.meta?.preview === "string" && /^\s*https:\/\//.test(r.meta.preview) ? `preview ${flat(r.meta.preview, 80)}` : ""].filter(Boolean);
    return [`${i + 1}. [${r.kind} \u00B7 ${r.domain ?? "-"} \u00B7 ${r.visibility ?? "linked"}] ${flat(r.title, 80)}`,
      `   slot ${r.slot ? flat(r.slot, 64) : p?.slot ? `${flat(p.slot, 64)} (inherited)` : "none"} \u00B7 tags ${r.tags.length ? flat(r.tags.join(" "), 120) : "none"}`,
      ...(p ? [`   \u21BB new version of #${p.id} "${flat(p.title, 60).replace(/</g, "\u2039")}" (another project's title) by ${flat(p.author, 63)} (replaces it if you approve it later)`] : []),
      ...(links.length ? [`   ${links.join(" \u00B7 ")}`] : []),
      `   ${bytes(r.body)} B body \u00B7 ${files.reduce((n, f) => n + bytes(String(f?.content ?? "")), 0)} B files \u00B7 ${r.meta ? bytes(JSON.stringify(r.meta)) : 0} B meta`,
      `   ${flat(first, 100)}`];
  });
  const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
  return [...lines, `sha256 ${hash}`].map((l) => "\u2502 " + l).join("\n");
}
// A card goes out in parts on line boundaries, each at most TEXT_MAX, the last with the buttons. Every part starts with
// "Peer: <peer> · Batch: <id> · part k/n", so the Allow/Deny part names what it approves even when two peers' cards
// interleave in the chat.
function parts(text: string, peer: string, batch: string): string[] {
  const head = (k: number, n: number) => `Peer: ${peer} \u00B7 Batch: ${batch.slice(0, 8)} \u00B7 part ${k}/${n}`;
  const room = TEXT_MAX - head(99, 99).length - 1;
  const out: string[] = [];
  let cur = "";
  for (const l of text.split("\n")) {
    if (cur && cur.length + 1 + l.length > room) { out.push(cur); cur = l; } else cur = cur ? `${cur}\n${l}` : l;
  }
  out.push(cur);
  return out.map((p, k) => `${head(k + 1, out.length)}\n${p}`);
}
// Only this exact tool name gets a batch card; any other name (an other server's publish_notes too) renders as usual.
export const PUBLISH_NOTES_TOOL = "mcp__plugin_crosstalk_crosstalk__publish_notes";

// Peer-supplied fields are sent as plain text (no parse_mode), so they cannot inject markup.
export const permReq: Handler = async (ctx, peer, f) => {
  if (f.t !== "perm_req") return;
  const { db, tg } = ctx;
  const connId = ctx.conns.connId(peer);
  const t = ctx.now();
  if (!tg || !connId) return void audit(db, t, peer, "perm_req_dropped", "no telegram");
  const tool = flat(f.tool_name, 200), raw = previewOf(f.input_preview);
  let desc = flat(f.description, 500);
  const rid = f.request_id;
  if (!GOOD_ID.test(rid)) return void audit(db, t, peer, "perm_req_bad_id", flat(rid, 40));
  const q = (sql: string, ...p: any[]) => db.query(sql).get(...p) as { id: number; conn_id: string } | null;
  let { shown, text } = render(peer, tool, desc, raw);
  let show: Btn[][] = [], batch = "";
  if (f.tool_name === PUBLISH_NOTES_TOOL) {
    // R27: the card is rendered from this peer's single staged batch, never from the prompt's own text.
    const st = db.query("SELECT id, records FROM staged WHERE peer=? AND expires_at>?").get(peer, t) as { id: string; records: string } | null;
    if (!st) return void audit(db, t, peer, "perm_req_dropped", "no staged batch");
    const { records: recs, listing } = JSON.parse(st.records) as { records: NoteFields[]; listing: string };
    shown = listing;
    batch = st.id;
    desc = `batch ${st.id}`;
    // Show: one button per record, reading it in full from this very batch (owner-only, bound to the card message).
    const btns = recs.map((_, i) => ({ text: `\u{1F50D} ${i + 1}`, act: `staged ${peer} ${st.id} ${i + 1}`, style: "primary" as const }));
    show = Array.from({ length: Math.ceil(btns.length / 5) }, (_, k) => btns.slice(k * 5, k * 5 + 5));
    text = `\u{1F510} Approval request (crosstalk hub)\nPeer: ${peer}\nTool: publish_notes\nBatch: ${st.id} (${recs.length} records; one Allow publishes all ${recs.length})\n${shown}`;
  }
  // The same undecided prompt again: from this connection a duplicate; from a newer one (the plugin re-sends pending
  // prompts after a reconnect) it moves to that connection, so the open Telegram message stays the only one.
  // Matching on the shown content too means a reused request_id can never inherit a different prompt's approval.
  const open = q("SELECT id, conn_id FROM approvals WHERE peer=? AND request_id=? AND tool_name=? AND description=? AND input_preview=? AND verdict IS NULL AND expires_at>? ORDER BY id DESC",
    peer, rid, tool, desc, shown, t);
  if (open?.conn_id === connId) return void audit(db, t, peer, "perm_req_duplicate", rid);
  if (open) {
    db.query("UPDATE approvals SET conn_id=? WHERE id=?").run(connId, open.id);
    return void audit(db, t, peer, "perm_req_rebound", `${rid} #${open.id}`);
  }
  if ((db.query("SELECT count(*) c FROM approvals WHERE conn_id=? AND request_id=? AND verdict IS NULL AND expires_at>?").get(connId, rid, t) as { c: number }).c)
    return void audit(db, t, peer, "perm_req_duplicate", rid);
  if ((db.query("SELECT count(*) c FROM approvals WHERE conn_id=? AND verdict IS NULL AND expires_at>?").get(connId, t) as { c: number }).c >= MAX_PENDING)
    return void audit(db, t, peer, "perm_req_over_limit", rid);
  const id = Number(db.query(
    "INSERT INTO approvals(request_id,peer,tool_name,description,input_preview,created_at,expires_at,conn_id) VALUES(?,?,?,?,?,?,?,?)",
  ).run(rid, peer, tool, desc, shown, t, t + APPROVAL_TTL_MS, connId).lastInsertRowid);
  // A new card (not a duplicate or a rebound prompt) keeps its batch alive as long as the approval.
  if (batch) db.query("UPDATE staged SET expires_at=? WHERE peer=? AND id=?").run(t + APPROVAL_TTL_MS, peer, batch);
  let mid: number;
  const a = arm(ctx, text, show, APPROVAL_TTL_MS, true);
  try {
    const ps = batch ? parts(text, peer, batch) : [text];
    if (ps.length > 1 && !tg.say) throw new Error("this Telegram client cannot send a card in parts"); // never drop parts
    for (const p of ps.slice(0, -1)) await tg.say!(p);
    mid = await tg.send(ps.at(-1)!, id, a.kb);
    a.save?.(mid);
  } catch (e) {
    // Terminal prompt is still live; the row must not hold a MAX_PENDING slot. A later re-send gets a fresh row.
    db.query("UPDATE approvals SET verdict='send_failed' WHERE id=?").run(id);
    audit(db, t, peer, "perm_req_send_failed", `#${id} ${flat(String((e as Error)?.message ?? e), 200)}`);
    return void console.error("telegram send:", (e as Error)?.message);
  }
  db.query("UPDATE approvals SET tg_message_id=? WHERE id=?").run(mid, id);
};

type Row = { id: number; request_id: string; peer: string; conn_id: string | null; expires_at: number; verdict: string | null; tg_message_id: number | null; tool_name: string };

export async function handleCallback(db: Db, conns: Conns, tg: TelegramApi, cb: Callback, ownerId: number, now: number): Promise<void> {
  if (cb.from?.id !== ownerId) {
    audit(db, now, null, "tg_callback_rejected", `from=${cb.from?.id}`);
    return tg.answerCallback(cb.id, "not allowed");
  }
  const m = /^([ad]):(\d{1,15})$/.exec(cb.data ?? "");
  const row = m ? (db.query("SELECT * FROM approvals WHERE id=?").get(Number(m[2])) as Row | null) : null;
  if (!m || !row) return tg.answerCallback(cb.id, "unknown request");
  // The tap must come from the very message this approval was sent as, never a stale or forwarded button.
  if (row.tg_message_id == null || cb.message?.message_id !== row.tg_message_id) {
    audit(db, now, row.peer, "tg_callback_stale", `#${row.id} msg=${cb.message?.message_id}`);
    return tg.answerCallback(cb.id, "stale button");
  }
  // Atomic claim: only the first click wins.
  const claim = (v: string) => db.query("UPDATE approvals SET verdict=? WHERE id=? AND verdict IS NULL").run(v, row.id).changes === 1;
  const icon: Record<string, string> = { ALLOWED: "\u2705", DENIED: "\u26D4", EXPIRED: "\u231B", "SESSION OFFLINE": "\u{1F4F4}" };
  const finish = async (answer: string, status: string) => {
    const label = `${icon[status]} ${status[0]}${status.slice(1).toLowerCase()}`;
    if (row.tg_message_id != null) try { await tg.edit(row.tg_message_id, `${icon[status]} ${row.peer} / ${cut(row.tool_name, 200)}: ${status}`, outcome(label)); } catch (e) { console.error("tg edit:", (e as Error).message); }
    await tg.answerCallback(cb.id, answer);
  };
  if (row.verdict !== null) return tg.answerCallback(cb.id, "already decided");
  if (now > row.expires_at) return claim("expired") ? finish("expired", "EXPIRED") : tg.answerCallback(cb.id, "already decided");
  const behavior = m[1] === "a" ? "allow" : "deny";
  // R13: deliver only to the very connection that asked.
  if (!row.conn_id || !isActive(db, row.peer) || conns.connId(row.peer) !== row.conn_id) return claim("offline") ? finish("session offline", "SESSION OFFLINE") : tg.answerCallback(cb.id, "already decided");
  if (!claim(behavior)) return tg.answerCallback(cb.id, "already decided");
  audit(db, now, row.peer, "perm_verdict", `${behavior} #${row.id}`);
  if (!conns.send(row.peer, { v: 1, t: "perm_verdict", request_id: row.request_id, behavior })) {
    db.query("UPDATE approvals SET verdict='offline' WHERE id=?").run(row.id);
    return finish("session offline", "SESSION OFFLINE");
  }
  await finish(behavior === "allow" ? "allowed" : "denied", behavior === "allow" ? "ALLOWED" : "DENIED");
  // Effects ride only on new messages: a short 👍 follow-up, after the verdict is stored and delivered.
  // Fire and forget: a slow Telegram must not hold up the next update.
  if (behavior === "allow") tg.say?.(`\u{1F44D} ${row.peer} / ${cut(row.tool_name, 200)}: allowed`, undefined, undefined, EFFECT_THUMBS)?.catch((e) => console.error("tg say:", (e as Error).message));
}
