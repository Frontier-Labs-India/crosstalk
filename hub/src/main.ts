import { rmSync, writeFileSync } from "node:fs";
import { openDb } from "./db";
import { startHub } from "./server";
import { purge } from "./messages";
import { limitsFromEnv, tenantPurge, trimToFit, type Limits } from "./limits";
import type { Callback } from "./approvals";
import { installerError } from "./commands";
import { initDataKey, miniappError, purgeApp } from "./miniapp";
import { fetchTelegram, handleBotCallback, handleMessage, maybeDigest, notifyAskReply, notifyJoin, pollStats, pollTelegram, setBotProfile, setOwnerCommands, type BotApi, type BotCtx } from "./telegram";

const env = process.env;
const fake = env.TG_FAKE === "1";
// Telegram is optional: with neither TG_BOT_TOKEN nor TG_OWNER_ID (empty counts as unset, as compose passes them) the hub
// runs without a bot, permission prompts stay in each session's terminal and the owner administers with crossctl-admin.
// Half a configuration is refused: a bot without its owner id (R25) or an owner id without a bot is a mistake.
const botToken = env.TG_BOT_TOKEN || "";
const telegramOn = fake || !!botToken || !!env.TG_OWNER_ID;
const ownerId = Number(env.TG_OWNER_ID);
if (telegramOn && (!Number.isSafeInteger(ownerId) || ownerId <= 0 || (!fake && !botToken))) {
  console.error("Telegram needs both TG_BOT_TOKEN and TG_OWNER_ID (numeric Telegram user id); leave both unset to run without Telegram");
  process.exit(1);
}

// Tenant limits (HUB_TENANT_MODE, HUB_MAX_*, HUB_READONLY*): a malformed value stops the hub rather than run without a cap.
let limits: Limits;
try { limits = limitsFromEnv(env); } catch (e) { console.error((e as Error).message); process.exit(1); }
// HUB_INSTALLER_URL (with HUB_PUBLIC_URL): a malformed value stops the hub rather than print a broken or unsafe install line.
const installerBad = installerError(env);
if (installerBad) { console.error(installerBad); process.exit(1); }
// HUB_MINIAPP=1 (owner dashboard): refused at start without a real bot and an https HUB_PUBLIC_URL origin.
const miniBad = miniappError(env);
if (miniBad) { console.error(miniBad); process.exit(1); }
const miniapp = env.HUB_MINIAPP === "1" ? { key: initDataKey(botToken), ownerId, publicUrl: env.HUB_PUBLIC_URL!, tgLastOk: () => pollStats.lastOk } : undefined;
const anyLimit = limits.tenant || limits.readonly || !!limits.readonlyFile || Object.values(limits).some((v) => typeof v === "number");

const db = openDb(env.HUB_DB ?? "/var/lib/claude-cross/hub.db");
const out = (o: unknown) => console.log(JSON.stringify(o));
// Test-only: approvals and bot replies (with any keyboard and message effect) as JSON lines on stdout; callbacks (lines with "data") and
// {"message":{…}} updates as JSON lines on stdin.
let fakeMid = 1_000_000;
const fakeTg: BotApi = {
  async say(text, nonce, keyboard, effect) { const message_id = ++fakeMid; out({ type: "say", message_id, text, ...(nonce ? { confirm: nonce } : keyboard && { keyboard }), ...(effect && { effect }) }); return message_id; },
  async send(text, id, extra) { out({ type: "approval", id, message_id: id, text, ...(extra && { keyboard: extra }) }); return id; },
  async edit(messageId, text, keyboard) { out({ type: "edit", messageId, text, ...(keyboard && { keyboard }) }); },
  async answerCallback(id, text) { out({ type: "answer", id, text }); },
};
const tg = fake ? fakeTg : fetchTelegram(botToken, ownerId);
// A successful enroll tells the owner, with one-tap Link buttons; a peer's reply on an /ask thread is forwarded to the owner
// (ctx is set before any request can arrive).
// HUB_HOST: the listen address, 127.0.0.1 unless set (a compose hub listens on its private network, behind Caddy).
const hub = startHub({ db, port: Number(env.HUB_PORT || 47800), hostname: env.HUB_HOST || "127.0.0.1", trustProxy: env.HUB_TRUST_PROXY === "1", ...(anyLimit && { limits }), ...(miniapp && { miniapp }), ...(telegramOn && { telegram: tg, ownerId,
  onEnroll: (peer: string, rotated: boolean) => notifyJoin(ctx, peer, rotated),
  onAskReply: (peer: string, thread: string, body: string, id: string) => notifyAskReply(ctx, peer, thread, body, id) }) });
const ctx: BotCtx = { db, conns: hub.conns, tg, ownerId, now: Date.now };
const onCb = (cb: Callback) => handleBotCallback(ctx, cb);
const onMsg = (m: unknown) => handleMessage(ctx, m);

let stopPoll = () => {};
if (!telegramOn) {
  console.error("Telegram is off: permission prompts stay in each session's terminal; administer the hub with crossctl-admin");
} else if (fake) {
  (async () => {
    let buf = "";
    for await (const chunk of Bun.stdin.stream()) {
      buf += new TextDecoder().decode(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const o = JSON.parse(line);
          await ("data" in o ? onCb(o) : onMsg(o.message ?? o.edited_message));
        } catch (e) { console.error("fake update:", (e as Error).message); }
      }
    }
  })();
} else {
  stopPoll = pollTelegram(botToken, onCb, 1000, onMsg, db);
  setOwnerCommands(botToken, ownerId).catch((e) => console.error("setMyCommands:", (e as Error).message));
  void setBotProfile(botToken);
}

// HUB_PID_FILE (local mode): written once the port is bound, so crossctl can tell its own hub from another program.
const pidFile = env.HUB_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid), { mode: 0o600 });

// The weekly digest goes to the owner's Telegram; checked at start and hourly, never fatal.
const digestCheck = () => { if (telegramOn) maybeDigest(ctx).catch((e) => console.error("digest:", (e as Error).message)); };
// Never fatal: a failing purge (e.g. a full disk) must not stop the hub.
const purgeAll = () => {
  try {
    purge(db, Date.now());
    purgeApp(db, Date.now());
    if (limits.tenant) tenantPurge(db, Date.now());
    // The only trim that may drop audit rows (peer-triggered ones older than 7 days, summarised): hourly, never on a peer's frame.
    if (limits.maxDbBytes !== null) trimToFit(db, limits.maxDbBytes, Date.now(), true);
  } catch (e) { console.error("purge:", (e as Error).message); }
};
purgeAll(); // drops bot state that expired while the hub was down
digestCheck();
const timer = setInterval(() => { purgeAll(); digestCheck(); }, 3_600_000);
process.on("SIGTERM", () => { clearInterval(timer); stopPoll(); hub.stop(); db.close(); if (pidFile) rmSync(pidFile, { force: true }); process.exit(0); });
