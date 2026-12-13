import { loopbackRefusal } from "./listener";
import { CLOSE_REVOKED, CLOSE_SUPERSEDED, CLOSE_TOO_MANY, parseHubFrame, type ClientFrame, type HubFrame } from "./protocol/frames";

export type MsgFrame = Extract<HubFrame, { t: "msg" }>;
export type VerdictFrame = Extract<HubFrame, { t: "perm_verdict" }>;
export type ResultFrame = Extract<HubFrame, { t: "result" }>;
type Requestable = Extract<ClientFrame, { ref: string }>;
type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Pending = { frame: Requestable; sent: boolean; resolve(r: ResultFrame): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> };

const REQUEST_TIMEOUT_MS = 10_000, BACKOFF_MIN = 1000, BACKOFF_MAX = 30_000, SEEN_MAX = 500;

export class HubClient {
  private ws?: WebSocket;
  private stopped = false;
  private stopReason?: string;
  private backoff = BACKOFF_MIN;
  private timer?: ReturnType<typeof setTimeout>;
  private seen = new Set<string>();
  private pending = new Map<string, Pending>();
  private host: string;

  constructor(
    private cfg: { hub: string; token: string },
    private opts: { settleMs: number; onMsg(f: MsgFrame): void; onVerdict(f: VerdictFrame): void; onStop?(reason: string): void; onOpen?(): void; onHello?(caps: string[]): void },
  ) {
    try { this.host = new URL(cfg.hub).host; } catch { this.host = "hub"; }
  }

  /** Call only once the MCP session is ready to receive notifications. */
  start(): void {
    this.timer = setTimeout(() => this.connect(), this.opts.settleMs);
  }

  stop(reason = "stopped"): void {
    this.stopped = true;
    this.stopReason ??= reason;
    clearTimeout(this.timer);
    this.failPending(() => true, this.notConnected());
    this.ws?.close();
  }

  private notConnected = () => new Error(`not connected to hub${this.stopReason ? ` (${this.stopReason})` : ""}`);

  private failPending(which: (p: Pending) => boolean, err: Error): void {
    for (const [ref, p] of this.pending) if (which(p)) { clearTimeout(p.timer); this.pending.delete(ref); p.reject(err); }
  }

  // One stderr line per failed attempt; attempts are spaced by the backoff, so this is one line per step. Never includes the token.
  private retry(why: string): void {
    if (this.stopped) return;
    console.error(`cross: hub ${this.host} ${why}; retrying in ${this.backoff / 1000}s`);
    this.timer = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX);
  }

  private connect(): void {
    if (this.stopped) return;
    // A loopback hub (local mode) must be this user's own listener before the token goes anywhere.
    const refused = loopbackRefusal(this.cfg.hub);
    if (refused) return this.retry(`${refused}; token not sent`);
    let ws: WebSocket;
    try {
      // Token only in the Authorization header, never in the URL.
      ws = new WebSocket(this.cfg.hub, { headers: { Authorization: `Bearer ${this.cfg.token}` } } as any);
    } catch {
      return this.retry("connection failed");
    }
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = BACKOFF_MIN;
      for (const p of this.pending.values()) if (!p.sent) { p.sent = true; ws.send(JSON.stringify(p.frame)); }
      this.opts.onOpen?.();
    };
    ws.onmessage = (e) => { if (this.ws === ws && typeof e.data === "string") this.onFrame(e.data); };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      // Requests already sent lost their answer; unsent ones keep waiting for the next connection.
      this.failPending((p) => p.sent, new Error("hub connection closed"));
      if (e.code === CLOSE_SUPERSEDED || e.code === CLOSE_REVOKED) {
        const why = e.code === CLOSE_SUPERSEDED ? "superseded: another session connected as this peer" : "revoked: this peer's access was revoked";
        this.stopped = true;
        this.stopReason = why;
        this.failPending(() => true, this.notConnected());
        this.opts.onStop?.(why);
        return;
      }
      if (e.code === CLOSE_TOO_MANY) this.backoff = BACKOFF_MAX; // the hub caps sockets per address: no tight loop
      this.retry(`connection closed (code ${e.code})`);
    };
  }

  private onFrame(raw: string): void {
    const f = parseHubFrame(raw);
    if (!f) return;
    if (f.t === "result") {
      const p = this.pending.get(f.ref);
      if (!p) return;
      this.pending.delete(f.ref);
      clearTimeout(p.timer);
      p.resolve(f);
    } else if (f.t === "perm_verdict") {
      this.opts.onVerdict(f);
    } else if (f.t === "hello") {
      this.opts.onHello?.(f.caps); // the hub's capabilities; never a message
    } else if (this.seen.has(f.id)) {
      this.ack(f.id); // already handed off; the earlier ack may have been lost
    } else {
      this.seen.add(f.id);
      if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value!);
      this.opts.onMsg(f);
    }
  }

  /** Forget a message id whose hand-off failed, so a redelivery is surfaced again. */
  forget(id: string): void {
    this.seen.delete(id);
  }

  send(frame: ClientFrame): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  ack(id: string): void {
    this.send({ v: 1, t: "ack", id });
  }

  /** Sends now, or once the socket opens, within the 10 s budget. Rejects at once only if stopped. */
  request(frame: DistOmit<Requestable, "ref">): Promise<ResultFrame> {
    const ref = crypto.randomUUID();
    const full = { ...frame, ref } as Requestable;
    return new Promise((resolve, reject) => {
      if (this.stopped) return reject(this.notConnected());
      const timer = setTimeout(() => { this.pending.delete(ref); reject(new Error("hub request timed out")); }, REQUEST_TIMEOUT_MS);
      this.pending.set(ref, { frame: full, sent: this.send(full), resolve, reject, timer });
    });
  }
}
