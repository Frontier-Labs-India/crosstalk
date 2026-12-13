// A small markdown converter for site/docs/*.md, enough for the docs and nothing more: front matter (key: value lines
// between --- fences), ## and ### headings with ids, paragraphs, flat - and 1. lists, pipe tables, fenced code (with a
// Copy button), > [!NOTE] / [!TIP] / [!WARNING] callouts, and inline `code`, **bold**, *italic*, [links](url) and
// ![images](/same-site/path WxH).
// Anything else is text, escaped. Returns the HTML plus the parts build.mjs turns into the table of contents and JSON-LD.

export const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const slug = (s) => s.toLowerCase().replace(/`/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// Inline markup. Code spans are cut out first so nothing inside them is touched.
export function inline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = esc(s)
    // ![alt](/local/path WxH): a same-site image with its size, so it cannot shift the layout
    .replace(/!\[([^\]]*)\]\((\/[^)\s]+) (\d+)x(\d+)\)/g, '<img src="$2" alt="$1" width="$3" height="$4">')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => { if (!/^(https?:\/\/|\/|#)/.test(u)) throw new Error(`link scheme not allowed: ${u}`); return `<a href="${u}">${t}</a>`; })
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
}
// Plain text of inline markup, for JSON-LD and search snippets.
export const plain = (s) => s.replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*+([^*]+)\*+/g, "$1");

// Splits a table row on | outside code spans (cells hold things like `<private|linked|all>`).
function cells(line) {
  const out = []; let cur = "", code = false;
  for (const ch of line.trim().replace(/^\||\|$/g, "")) {
    if (ch === "`") code = !code;
    if (ch === "|" && !code) { out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  return [...out, cur.trim()];
}

export function frontMatter(src) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(src);
  if (!m) throw new Error("no front matter");
  const meta = Object.fromEntries(m[1].split("\n").map((l) => { const i = l.indexOf(":"); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
  return { meta, body: src.slice(m[0].length) };
}

export function convert(body) {
  const lines = body.replace(/\r/g, "").split("\n");
  const html = [], headings = [], sections = [];
  let i = 0, codeN = 0, sec = null;
  const text = (t) => { if (sec) sec.text.push(plain(t)); };
  const isBlockStart = (l) => /^(#{1,3} |```|> |[-*] |\d+\. |\|)/.test(l) || l.trim() === "";
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = /^(#{2,3}) (.+)$/.exec(l))) {
      const level = m[1].length, id = slug(m[2]);
      if (headings.some((h) => h.id === id)) throw new Error(`duplicate heading id ${id}`);
      headings.push({ level, id, text: plain(m[2]) });
      sec = { level, id, title: plain(m[2]), text: [], steps: [] }; sections.push(sec);
      html.push(`<h${level} id="${id}"><a class="anchor" href="#${id}">${inline(m[2])}</a></h${level}>`);
      i++; continue;
    }
    if (/^# /.test(l)) throw new Error("use the front matter title, not a # heading");
    if ((m = /^```(\S*)\s*(.*)$/.exec(l))) {
      const body = []; i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++]);
      if (i >= lines.length) throw new Error("unclosed code fence");
      i++;
      const id = `code-${++codeN}`, lang = m[1] || "text", label = m[2] || { sh: "Shell", text: "Text" }[lang] || lang;
      text(body.join("\n"));
      html.push(`<div class="code${lang === "sh" ? " sh" : ""}"><div class="code-bar"><span>${esc(label)}</span><button type="button" class="copy mini" data-copy="${id}">Copy</button></div><pre tabindex="0"><code id="${id}">${esc(body.join("\n"))}</code></pre></div>`);
      continue;
    }
    if (/^> /.test(l)) {
      const q = [];
      while (i < lines.length && /^>( |$)/.test(lines[i])) q.push(lines[i++].replace(/^> ?/, ""));
      const kind = (/^\[!(NOTE|TIP|WARNING)\]$/.exec(q[0]) || [])[1];
      if (kind) q.shift();
      const k = (kind || "NOTE").toLowerCase(), name = { note: "Note", tip: "Tip", warning: "Warning" }[k];
      text(q.join(" "));
      html.push(`<aside class="callout ${k}" role="note"><p><strong>${name}.</strong> ${q.map(inline).join(" ")}</p></aside>`);
      continue;
    }
    if (/^([-*]|\d+\.) /.test(l)) {
      const ordered = /^\d/.test(l), items = [];
      while (i < lines.length && (/^([-*]|\d+\.) /.test(lines[i]) || (/^ {2,}\S/.test(lines[i]) && items.length))) {
        if (/^ {2,}\S/.test(lines[i])) items[items.length - 1] += " " + lines[i].trim();
        else items.push(lines[i].replace(/^([-*]|\d+\.) /, ""));
        i++;
      }
      for (const it of items) text(it);
      if (sec && ordered) sec.steps.push(...items.map(plain));
      const tag = ordered ? "ol" : "ul";
      html.push(`<${tag}>${items.map((it) => `<li>${inline(it)}</li>`).join("")}</${tag}>`);
      continue;
    }
    if (/^\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(cells(lines[i++]));
      if (rows.length < 2 || !rows[1].every((c) => /^:?-+:?$/.test(c))) throw new Error(`bad table near: ${l}`);
      const [head, , ...rest] = rows;
      for (const r of rest) text(r.join(" "));
      html.push(`<div class="table" tabindex="0"><table><thead><tr>${head.map((c) => `<th scope="col">${inline(c)}</th>`).join("")}</tr></thead><tbody>${rest.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    const p = [];
    while (i < lines.length && (p.length === 0 || !isBlockStart(lines[i]))) p.push(lines[i++]);
    text(p.join(" "));
    html.push(`<p>${inline(p.join(" "))}</p>`);
  }
  return { html: html.join("\n"), headings, sections: sections.map((s) => ({ ...s, text: s.text.join(" ").replace(/\s+/g, " ").trim() })) };
}
