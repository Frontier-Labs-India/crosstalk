import { expect, test } from "bun:test";
import { parseClientFrame, PEER_NAME, NOTE_TAG, MAX_NOTE_BYTES, MAX_TITLE, MAX_TAGS } from "./frames";

const bad = (raw: string) => expect((parseClientFrame(raw) as any).error).toBe("bad_frame");

test("parses a valid send frame", () => {
  const f = parseClientFrame(JSON.stringify({ v: 1, t: "send", ref: "r1", to: "bob", body: "hi" }));
  expect(f).toEqual({ v: 1, t: "send", ref: "r1", to: "bob", body: "hi" });
});
test("rejects v != 1", () => bad(JSON.stringify({ v: 2, t: "ack", id: "x" })));
test("rejects unknown t", () => bad(JSON.stringify({ v: 1, t: "nope" })));
test("rejects non-string body", () =>
  bad(JSON.stringify({ v: 1, t: "send", ref: "r", to: "bob", body: 5 })));
test("rejects invalid JSON", () => bad("{not json"));
test("PEER_NAME accepts authcha-api@vm2, rejects Bad Name and 64-char name", () => {
  expect(PEER_NAME.test("authcha-api@vm2")).toBe(true);
  expect(PEER_NAME.test("Bad Name")).toBe(false);
  expect(PEER_NAME.test("a".repeat(64))).toBe(false);
  expect(PEER_NAME.test("a".repeat(63))).toBe(true);
});
test("parses inbox, peers, perm_req, perm_verdict", () => {
  expect((parseClientFrame('{"v":1,"t":"inbox","ref":"r","limit":5}') as any).t).toBe("inbox");
  bad('{"v":1,"t":"inbox","ref":"r","limit":"5"}');
  expect((parseClientFrame('{"v":1,"t":"peers","ref":"r"}') as any).t).toBe("peers");
  expect((parseClientFrame('{"v":1,"t":"perm_req","request_id":"a","tool_name":"b","description":"c","input_preview":"d"}') as any).t).toBe("perm_req");
  expect((parseClientFrame('{"v":1,"t":"perm_verdict","request_id":"a","behavior":"allow"}') as any).t).toBe("perm_verdict");
});

test("parses each note frame", () => {
  const base = { v: 1, ref: "r", title: "t", body: "b", tags: ["a-1"] };
  for (const f of [
    { ...base, t: "note_publish", kind: "learning", visibility: "all" },
    { ...base, t: "note_publish", kind: "snippet" },
    { v: 1, t: "note_search", ref: "r", query: "q", kind: "finding", tags: ["x"], limit: 5 },
    { v: 1, t: "note_search", ref: "r", query: "q" },
    { v: 1, t: "note_get", ref: "r", id: "n1" },
    { ...base, t: "note_supersede", id: "n1", kind: "practice", visibility: "private" },
  ]) expect(parseClientFrame(JSON.stringify(f))).toEqual(f as any);
});
test("rejects bad kind/visibility/tags type", () => {
  const base = { v: 1, t: "note_publish", ref: "r", kind: "learning", title: "t", body: "b", tags: [] };
  bad(JSON.stringify({ ...base, kind: "rant" }));
  bad(JSON.stringify({ ...base, visibility: "public" }));
  bad(JSON.stringify({ ...base, tags: "a" }));
  bad(JSON.stringify({ ...base, tags: [1] }));
  bad(JSON.stringify({ ...base, title: 5 }));
  bad(JSON.stringify({ v: 1, t: "note_search", ref: "r", query: "q", kind: "x" }));
  bad(JSON.stringify({ v: 1, t: "note_search", ref: "r", query: "q", tags: "x" }));
  bad(JSON.stringify({ v: 1, t: "note_search", ref: "r", query: "q", limit: "5" }));
  bad(JSON.stringify({ v: 1, t: "note_get", ref: "r" }));
  bad(JSON.stringify({ ...base, t: "note_supersede" }));
});
test("note constants", () => {
  expect(NOTE_TAG.test("a")).toBe(true);
  expect(NOTE_TAG.test("-a")).toBe(false);
  expect(NOTE_TAG.test("A")).toBe(false);
  expect(NOTE_TAG.test("a".repeat(33))).toBe(false);
  expect([MAX_NOTE_BYTES, MAX_TITLE, MAX_TAGS]).toEqual([32768, 200, 10]);
});
