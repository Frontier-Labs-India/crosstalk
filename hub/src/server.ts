import type { ServerWebSocket } from "bun";
import { CAP_PLAYBOOK, CLOSE_REVOKED, CLOSE_SUPERSEDED, CLOSE_TOO_MANY, CONN_BYTES_PER_MIN, MAX_FRAME_BYTES, MAX_STAGE_FRAME_BYTES, MAX_TAGS, NOTE_TAG, parseClientFrame, type ClientFrame, type ErrCode, type HubFrame } from "../../protocol/frames";
import { audit, type Db } from "./db";
import { authenticate, enroll, isActive } from "./auth";
import { deliverQueued, messageHandlers, pushPending, pushUndelivered, retryAsks } from "./messages";
import { permReq, type TelegramApi } from "./approvals";
import { noteHandlers, recall, stageLog } from "./notes";
import { playbookHandlers, recallStandards } from "./playbook";
import { isReadOnly, refuseWrite, storageCheck, trimToFit, type Limits } from "./limits";
import { createMiniApp, type MiniAppConfig } from "./miniapp";

type WsData = { peer: string; connId: string; ip: string; counted?: boolean };
// Bytes a peer sent in the current and the previous minute window: the byte budget. Kept per peer, so a reconnect
// does not reset it.
type Rate = { start: number; cur: number; prev: number };
type Sock = ServerWebSocket<WsData>;

export type Conns = {
  get(peer: string): Sock | undefined;
  connId(peer: string): string | undefined;
  send(peer: string, frame: HubFrame): boolean; // a frame the send buffer drops closes the socket (see sendOrClose)
  raw?(peer: string, frame: HubFrame): number; // message pushes: Bun's status, so the caller can stop and retry in order
};
/** Sends a frame; if the send buffer drops it (Bun returns 0), closes the socket (1013): the session's in-flight requests
 * then fail at once ("hub connection closed") and it reconnects, rather than wait for a result that never comes. The
 * caller must retry; a retried send or reply whose original was stored creates a second message. */
export function sendOrClose(s: { send(d: string): number; close(code?: number, reason?: string): void }, frame: HubFrame): number {
  const r = s.send(JSON.stringify(frame));
  if (r === 0) s.close(1013, "send buffer full; reconnect");
  return r;
}
// onAskReply: a peer's reply on an owner /ask thread, for the bot to forward.
export type HubCtx = { db: Db; conns: Conns; now: () => number; tg?: TelegramApi; ownerId?: number; onAskReply?: (peer: string, thread: string, body: string, id: string) => unknown;
  limits?: Limits }; // undefined: no tenant limits (the built-in caps only)
export type Handler = (ctx: HubCtx, peer: string, frame: ClientFrame) => void | Promise<void>;

export const handlers: Partial<Record<ClientFrame["t"], Handler>> = { ...messageHandlers, ...noteHandlers, ...playbookHandlers, perm_req: permReq };
export const onConnect: ((ctx: HubCtx, peer: string) => void)[] = [deliverQueued];

const errFrame = (ref: string, error: ErrCode, detail: string): HubFrame => ({ v: 1, t: "result", ref, ok: false, error, detail });
const json = (o: unknown, status = 200) => Response.json(o, { status });
const MAX_ENROLL_BYTES = 4096;
const STAGE_PREFIX = /^\{"v":1,"t":"note_stage"[,}]/;
// Sliding-window estimate of the bytes received in the last minute: the previous window weighted by its overlap, plus
// the current one. Counts every frame, refused ones included, so a flood stays refused.
function overBudget(rates: Map<string, Rate>, peer: string, size: number, t: number): boolean {
  let r = rates.get(peer);
  if (!r) rates.set(peer, (r = { start: t, cur: 0, prev: 0 }));
  const windows = Math.floor((t - r.start) / 60_000);
  if (windows > 0) { r.prev = windows === 1 ? r.cur : 0; r.cur = 0; r.start += windows * 60_000; }
  r.cur += size;
  return r.prev * (1 - (t - r.start) / 60_000) + r.cur > CONN_BYTES_PER_MIN;
}
const bearerPeer = (db: Db, req: Request): string | null => {
  const m = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "");
  return m ? authenticate(db, m[1]!) : null;
};
export const PUSH_INTERVAL_MS = 10_000;
/** Backstop behind nginx's limit_conn: live sockets per remote address. */
export const MAX_CONNS_PER_IP = 20;
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
/** nginx's X-Real-IP counts only when the socket itself is local (the hub listens on loopback behind nginx), or from any
 * socket with trustProxy (HUB_TRUST_PROXY=1: a compose hub, reachable only from its Caddy on a private network). */
export const clientIp = (sock: string, realIp: string | null, trustProxy = false): string => ((trustProxy || LOOPBACK.test(sock)) && realIp) || sock;

// Built-in: peers may never submit verdicts.
handlers.perm_verdict = (ctx, peer) => {
  audit(ctx.db, ctx.now(), peer, "perm_verdict_rejected");
  ctx.conns.send(peer, errFrame("", "forbidden", "peers cannot submit verdicts"));
};

// onEnroll: told after each successful enroll; fire-and-forget, so a failing notice never costs the machine its token.
export function startHub(opts: { db: Db; port: number; hostname?: string; now?: () => number; pushIntervalMs?: number; telegram?: TelegramApi; ownerId?: number;
  onEnroll?: (peer: string, rotated: boolean) => unknown; onAskReply?: HubCtx["onAskReply"]; maxConnsPerIp?: number; trustProxy?: boolean; limits?: Limits;
  miniapp?: MiniAppConfig }) { // the owner dashboard (HUB_MINIAPP=1); absent: /app/ and /v1/app/ are the plain 404
  const { db } = opts;
  const now = opts.now ?? Date.now;
  const map = new Map<string, Sock>();
  const perIp = new Map<string, number>();
  const rates = new Map<string, Rate>();
  const { limits } = opts;
  const maxPerIp = opts.maxConnsPerIp ?? limits?.maxConnsPerIp ?? MAX_CONNS_PER_IP;
  const conns: Conns = {
    get: (p) => map.get(p),
    connId: (p) => map.get(p)?.data.connId,
    send(p, frame) {
      const s = map.get(p);
      return !!s && sendOrClose(s, frame) !== 0;
    },
    raw: (p, frame) => map.get(p)?.send(JSON.stringify(frame)) ?? 0,
  };
  const ctx: HubCtx = { db, conns, now, tg: opts.telegram, ownerId: opts.ownerId, onAskReply: opts.onAskReply, limits };
  const app = opts.miniapp && createMiniApp({ db, now, online: (p) => map.has(p), startedAt: now(), ...opts.miniapp });

  // R23: queued rows (e.g. admin announcements written by another process) reach live sessions without IPC.
  const tick = () => {
    try { pushUndelivered(ctx); retryAsks(ctx); } catch (e) { console.error("tick", e); }
    for (const [p, r] of rates) if (now() - r.start >= 120_000) rates.delete(p); // idle two windows: nothing left to weigh
    for (const [p, l] of stageLog) if (!l.some((x) => x > now() - 3_600_000)) stageLog.delete(p); // no stage in the last hour
    if (limits?.maxDbBytes != null) try { // alerts without a write; trims read mail and audit noise under pressure
      if (storageCheck(ctx).used >= limits.maxDbBytes * 0.8) trimToFit(db, limits.maxDbBytes, now()); // read mail only
    } catch (e) { console.error("storage check", e); }
  };
  const timer = setInterval(tick, opts.pushIntervalMs ?? PUSH_INTERVAL_MS);

  const server = Bun.serve<WsData>({
    port: opts.port,
    hostname: opts.hostname ?? "127.0.0.1",
    development: false,
    maxRequestBodySize: 16384,
    error: () => new Response("internal", { status: 500 }),
    async fetch(req, srv) {
      const url = new URL(req.url);
      // Before every existing route; a null answer (wrong host, unknown file) falls through to the plain 404 below.
      if (app && (url.pathname.startsWith("/app/") || url.pathname.startsWith("/v1/app/"))) { const r = await app.handle(req); if (r) return r; }
      // Liveness for the alert timer: nothing else (no version, no counts).
      if (url.pathname === "/v1/health" && req.method === "GET") return json({ ok: true });
      if (url.pathname === "/v1/enroll" && req.method === "POST") {
        let b: any;
        try {
          const buf = await req.arrayBuffer();
          if (buf.byteLength > MAX_ENROLL_BYTES) return json({ error: "too_large" }, 400);
          b = JSON.parse(new TextDecoder().decode(buf));
        } catch { return json({ error: "bad_request" }, 400); }
        if (typeof b?.code !== "string" || typeof b?.name !== "string") return json({ error: "bad_request" }, 400);
        if (isReadOnly(limits)) return json({ error: "read_only" }, 503);
        const r = enroll(db, b.code, b.name, now(), limits?.maxPeers ?? undefined);
        if ("error" in r) return json({ error: r.error }, 400);
        map.get(b.name)?.close(CLOSE_SUPERSEDED, "token rotated"); // only a rotation can find a live socket here
        const { onEnroll } = opts;
        if (onEnroll) Promise.resolve().then(() => onEnroll(b.name, r.rotated)).catch((e) => console.error("onEnroll:", (e as Error)?.message));
        return json({ token: r.token });
      }
      if (url.pathname === "/v1/notes/recall" && req.method === "GET") {
        // Plain HTTP: never upgrades and never touches conns, so it cannot supersede a live session.
        if (req.headers.has("origin")) return new Response("forbidden", { status: 403 });
        const peer = bearerPeer(db, req);
        if (!peer) return new Response("unauthorized", { status: 401 });
        const tags = (url.searchParams.get("tags") ?? "").split(",").filter((t) => NOTE_TAG.test(t)).slice(0, MAX_TAGS);
        return json({ notes: recall(db, peer, tags), standards: recallStandards(db, peer, tags), caps: [CAP_PLAYBOOK] });
      }
      if (url.pathname === "/v1/ws") {
        if (req.headers.has("origin")) return new Response("forbidden", { status: 403 });
        const peer = bearerPeer(db, req);
        if (!peer) return new Response("unauthorized", { status: 401 });
        const ip = clientIp(srv.requestIP(req)?.address ?? "", req.headers.get("x-real-ip"), opts.trustProxy);
        if (srv.upgrade(req, { data: { peer, connId: crypto.randomUUID(), ip } })) return;
        return new Response("upgrade failed", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      maxPayloadLength: MAX_STAGE_FRAME_BYTES, // only note_stage may use it; every other type is held to MAX_FRAME_BYTES below
      idleTimeout: 120,
      sendPings: true,
      // Tenant mode: a slow reader's send buffer stays small; a push beyond it is dropped and retried by the tick (R23).
      ...(limits?.wsBackpressureBytes != null && { backpressureLimit: limits.wsBackpressureBytes }),
      open(ws) {
        const { peer, ip } = ws.data;
        const old = map.get(peer);
        const n = perIp.get(ip) ?? 0;
        // Refused before it can supersede anyone; a reconnect replacing this peer's socket from the same address is net zero.
        if (n >= maxPerIp && old?.data.ip !== ip) return void ws.close(CLOSE_TOO_MANY, "too many connections from this address");
        perIp.set(ip, n + 1);
        ws.data.counted = true;
        map.set(peer, ws);
        old?.close(CLOSE_SUPERSEDED, "superseded");
        ws.send(JSON.stringify({ v: 1, t: "hello", caps: [CAP_PLAYBOOK] } satisfies HubFrame)); // before any queued message
        for (const f of onConnect) try { f(ctx, peer); } catch (e) { console.error("onConnect", e); }
      },
      async message(ws, raw) {
        const { peer } = ws.data;
        if (map.get(peer) !== ws) return; // superseded socket
        if (!isActive(db, peer)) return void ws.close(CLOSE_REVOKED, "revoked");
        const text = typeof raw === "string" ? raw : null;
        const size = text === null ? raw.byteLength : Buffer.byteLength(text, "utf8");
        if (overBudget(rates, peer, size, now())) return void sendOrClose(ws, errFrame("", "rate_limited", "too much data; slow down"));
        // Only note_stage may exceed MAX_FRAME_BYTES. Checked on the prefix the plugin writes, so an oversized frame of any
        // other type is refused without a parse.
        if (size > MAX_FRAME_BYTES && !(text !== null && STAGE_PREFIX.test(text.slice(0, 64))))
          return void sendOrClose(ws, errFrame("", "too_large", `frame exceeds ${MAX_FRAME_BYTES} bytes`));
        const f = text === null ? ({ error: "bad_frame", detail: "binary" } as const) : parseClientFrame(text);
        if ("error" in f) return void sendOrClose(ws, errFrame(("ref" in f && f.ref) || "", "bad_frame", f.detail));
        const refused = refuseWrite(ctx, f.t);
        if (refused) return void sendOrClose(ws, errFrame("ref" in f ? f.ref : "", refused.error, refused.detail));
        const h = handlers[f.t];
        if (!h) {
          sendOrClose(ws, errFrame("ref" in f ? f.ref : "", "bad_frame", "unsupported"));
          return;
        }
        try { await h(ctx, peer, f); } catch (e) {
          console.error("handler", f.t, e);
          if ("ref" in f) sendOrClose(ws, errFrame(f.ref, "internal", "internal error"));
        }
      },
      drain(ws) { // the send buffer emptied: mail held back by a full buffer goes out now, in order
        if (map.get(ws.data.peer) === ws) try { pushPending(ctx, ws.data.peer); } catch (e) { console.error("drain", e); }
      },
      close(ws) {
        if (map.get(ws.data.peer) === ws) map.delete(ws.data.peer);
        if (ws.data.counted) { const n = perIp.get(ws.data.ip)! - 1; if (n > 0) perIp.set(ws.data.ip, n); else perIp.delete(ws.data.ip); }
      },
    },
  });

  return { port: server.port as number, conns, tick, stop: () => { clearInterval(timer); void server.stop(true); } };
}
