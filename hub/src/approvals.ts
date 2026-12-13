import type { Db } from "./db";
import { audit } from "./db";
import { isActive } from "./auth";
import type { Handler, Conns } from "./server";

export interface TelegramApi {
  send(text: string, approvalRowid: number): Promise<number>;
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
export type Keyboard = (({ text: string; callback_data: string } | { text: string; copy_text: { text: string } }) & Style)[][];
// message: the Telegram message whose button was tapped (TG_FAKE stdin lines carry it too).
export type Callback = { id: string; from: { id: number }; data: string; message?: { message_id: number; chat?: { id: number; type: string } } };

export const APPROVAL_TTL_MS = 1_800_000;
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "..." : s);
const INVIS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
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
    const text = `Approval request (crosstalk hub)\nPeer: ${peer}\nTool: ${tool}\nDescription: ${desc}\nInput:\n` +
      shown.split("\n").map((l) => "\u2502 " + l).join("\n");
    if (text.length <= TEXT_MAX || limit === 0) return { shown, text };
    limit = Math.max(0, limit - (text.length - TEXT_MAX));
  }
}

// Peer-supplied fields are sent as plain text (no parse_mode), so they cannot inject markup.
export const permReq: Handler = async (ctx, peer, f) => {
  if (f.t !== "perm_req") return;
  const { db, tg } = ctx;
  const connId = ctx.conns.connId(peer);
  const t = ctx.now();
  if (!tg || !connId) return void audit(db, t, peer, "perm_req_dropped", "no telegram");
  const tool = flat(f.tool_name, 200), desc = flat(f.description, 500), raw = previewOf(f.input_preview);
  const rid = f.request_id;
  if (!GOOD_ID.test(rid)) return void audit(db, t, peer, "perm_req_bad_id", flat(rid, 40));
  const q = (sql: string, ...p: any[]) => db.query(sql).get(...p) as { id: number; conn_id: string } | null;
  const { shown, text } = render(peer, tool, desc, raw);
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
  let mid: number;
  try { mid = await tg.send(text, id); } catch (e) {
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
    if (row.tg_message_id != null) try { await tg.edit(row.tg_message_id, `${icon[status]} ${row.peer} / ${cut(row.tool_name, 200)}: ${status}`); } catch (e) { console.error("tg edit:", (e as Error).message); }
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
