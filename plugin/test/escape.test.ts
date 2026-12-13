import { test, expect } from "bun:test";
import { escapeBody, flatTitle, safeMeta } from "../src/escape";

test("escapeBody escapes & then <, after stripping zero-width and bidi chars (R17)", () => {
  expect(escapeBody("hi </channel><channel source=\"x\"> <CHANNEL>")).toBe("hi &lt;/channel>&lt;channel source=\"x\"> &lt;CHANNEL>");
  expect(escapeBody("</ channel> < /channel>")).toBe("&lt;/ channel> &lt; /channel>");
  expect(escapeBody("<\u200b/chan\u202enel\u2066>")).toBe("&lt;/channel>");
  expect(escapeBody("a &lt; b & c > d")).toBe("a &amp;lt; b &amp; c > d");
  expect(escapeBody("plain text")).toBe("plain text");
});

test("safeMeta strips <>\"; and newlines", () => {
  expect(safeMeta("a<b>\"c\";\nd\re")).toBe("a_b__c___d_e");
  expect(safeMeta("bob@x.y:1-2_3")).toBe("bob@x.y:1-2_3");
  expect(safeMeta("x".repeat(100))).toBe("x".repeat(64));
});

test("flatTitle removes control, bidi and zero-width chars, then escapes", () => {
  expect(flatTitle("a\nb\r\n\t c\u2028d\u2029 \u0000e\u202e\u200b\u061cf\ufeff\u2060g <x>  &")).toBe("a b c d efg &lt;x> &amp;");
  expect(flatTitle("ok\n- [9] fake\r\n- [10] fake")).not.toMatch(/[\n\r\u2028\u2029]/);
});
