import { openDb } from "../../hub/src/db";
import { enroll, newInvite, link } from "../../hub/src/auth";
import { startHub } from "../../hub/src/server";
import type { TelegramApi } from "../../hub/src/approvals";

export const OWNER = 42;
export const until = async (f: () => boolean, ms = 3000) => { for (let i = 0; i < ms / 10 && !f(); i++) await Bun.sleep(10); };

// A hub with alice<->bob linked and a fake Telegram that records sends.
export function testHub() {
  const db = openDb(":memory:");
  const tgSends: { text: string; id: number }[] = [];
  const tg: TelegramApi = {
    async send(text, id) { tgSends.push({ text, id }); return 900 + id; },
    async edit() {},
    async answerCallback() {},
  };
  const hub = startHub({ db, port: 0, telegram: tg, ownerId: OWNER });
  const tokens: Record<string, string> = {};
  for (const n of ["alice", "bob"]) tokens[n] = (enroll(db, newInvite(db, Date.now()), n, Date.now()) as any).token;
  link(db, "alice", "bob");
  const cfg = (peer: string) => ({ peer, hub: `ws://127.0.0.1:${hub.port}/v1/ws`, token: tokens[peer]! });
  return { db, hub, tg, tgSends, tokens, cfg };
}
