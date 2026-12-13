import { expect, test } from "bun:test";
import { convert, frontMatter, inline } from "./md.mjs";

test("inline: code spans are escaped and untouched by other markup", () => {
  expect(inline("run `a *b* <c>` and **bold** *it* [x](/docs/)")).toBe(
    'run <code>a *b* &lt;c&gt;</code> and <strong>bold</strong> <em>it</em> <a href="/docs/">x</a>');
  expect(inline("a <your-hub> & b")).toBe("a &lt;your-hub&gt; &amp; b");
  expect(() => inline("[x](javascript:alert(1))")).toThrow("link scheme");
  expect(inline("![a b](/badges/x.svg 148x20)")).toBe('<img src="/badges/x.svg" alt="a b" width="148" height="20">');
});

test("blocks: headings, lists, tables with | in code, fences, callouts", () => {
  const { html, headings, sections } = convert([
    "## Set it up", "", "Text one", "continues.", "", "1. First", "2. Second `x`", "",
    "| Command | Args |", "|---|---|", "| `/visibility` | `<private|linked|all>` |", "",
    "```sh", "echo <hi>", "```", "", "> [!WARNING]", "> Careful.", "", "### Why?", "- a", "- b",
  ].join("\n"));
  expect(headings).toEqual([{ level: 2, id: "set-it-up", text: "Set it up" }, { level: 3, id: "why", text: "Why?" }]);
  expect(html).toContain("<p>Text one continues.</p>");
  expect(html).toContain("<ol><li>First</li><li>Second <code>x</code></li></ol>");
  expect(html).toContain("<td><code>&lt;private|linked|all&gt;</code></td>");
  expect(html).toContain('<pre tabindex="0"><code id="code-1">echo &lt;hi&gt;</code></pre>');
  expect(html).toContain('<aside class="callout warning" role="note"><p><strong>Warning.</strong> Careful.</p></aside>');
  expect(sections[0].steps).toEqual(["First", "Second x"]);
  expect(sections[1].text).toBe("a b");
  expect(() => convert("```sh\nopen")).toThrow("unclosed");
});

test("front matter", () => {
  expect(frontMatter("---\ntitle: A: b\norder: 2\n---\nbody").meta).toEqual({ title: "A: b", order: "2" });
});
