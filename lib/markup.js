// Web pages (.htm / .html / .xhtml) and XML files made into plain text for the model, as Office files are (lib/office/):
// the model reads what a person would see, at a fraction of the tokens raw markup costs. Scripts, styles, comments and hidden
// parts (e.g. the hidden XBRL header of an SEC filing) are dropped; headings, list items and table rows keep their shape.
// No dependencies, and nothing is fetched or executed: links, images, frames and scripts are never followed.
import { parseXml } from "./ehr/xml.js";

// ------------------------------------------------------------------ character references
const NAMED = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—",
  ndash: "–", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„", bull: "•", middot: "·", deg: "°",
  plusmn: "±", times: "×", divide: "÷", para: "¶", sect: "§", cent: "¢", pound: "£", euro: "€", yen: "¥", curren: "¤",
  frac12: "½", frac14: "¼", frac34: "¾", sup1: "¹", sup2: "²", sup3: "³", micro: "µ", laquo: "«", raquo: "»", lsaquo: "‹",
  rsaquo: "›", iexcl: "¡", iquest: "¿", shy: "", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", lrm: "", rlm: "",
  dagger: "†", Dagger: "‡", permil: "‰", prime: "′", Prime: "″", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", minus: "−", infin: "∞", check: "✓", szlig: "ß", aelig: "æ", AElig: "Æ",
  oslash: "ø", Oslash: "Ø", eth: "ð", ETH: "Ð", thorn: "þ", THORN: "Þ", ordf: "ª", ordm: "º", not: "¬", macr: "¯",
  acute: "´", cedil: "¸", uml: "¨", brvbar: "¦", oline: "‾", frasl: "⁄", hyphen: "‐", dash: "‐", Tab: " ", NewLine: "\n",
};
// accented letters: eacute, Agrave, ntilde, ccedil, ouml, aring ...
for (const [name, mark] of [["acute", "́"], ["grave", "̀"], ["circ", "̂"], ["uml", "̈"], ["tilde", "̃"], ["ring", "̊"], ["cedil", "̧"]]) {
  for (const l of "aeiouycnAEIOUYCN") {
    const ch = (l + mark).normalize("NFC");
    if (ch.length === 1) NAMED[l + name] ??= ch;
  }
}
const cp1252 = new TextDecoder("windows-1252");

/** Decodes &name; &#123; &#x1F; (numeric 128-159 as Windows-1252, as browsers do). Unknown names are left as they are. */
export function decodeEntities(s) {
  if (!s.includes("&")) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (m, e) => {
    if (e[0] !== "#") return NAMED[e] ?? m;
    const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    if (cp >= 0x80 && cp <= 0x9f) return cp1252.decode(Uint8Array.of(cp));
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
    return String.fromCodePoint(cp);
  });
}

// ------------------------------------------------------------------ HTML
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen", "basefont", "frame"]);
// contents never shown as text
const RAW_SKIP = new Set(["script", "style", "textarea", "xmp", "title", "noembed", "noframes"]); // raw text: ends only at its own end tag
const SKIP = new Set(["head", "template", "svg", "math", "object", "iframe", "canvas", "select", "datalist", "audio", "video", "map", "button"]);
const BLOCK = new Set([
  "address", "article", "aside", "blockquote", "body", "center", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset",
  "figcaption", "figure", "footer", "form", "header", "hgroup", "html", "legend", "main", "menu", "nav", "p", "pre", "section",
  "summary", "caption", "tbody", "thead", "tfoot", "option", "label",
]);
const HEADING = /^h([1-6])$/;
const isHidden = (attrs) => "hidden" in attrs || /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style ?? "");

/**
 * Reads one tag starting at `i` (src[i] === "<"): {name, attrs, close, selfClose, end} or null when it isn't a tag
 * (a stray "<" in text). Quoted values may contain ">". `memo` remembers where no ">" or closing quote is left, so a file
 * full of unfinished tags is still read in linear time.
 */
function readTag(src, i, memo) {
  if (memo.gt < i && memo.gt !== -1) memo.gt = src.indexOf(">", i);
  if (memo.gt === -1) return null; // no ">" anywhere after this point: no more tags
  let j = i + 1;
  const close = src[j] === "/";
  if (close) j++;
  const n0 = j;
  while (j < src.length && /[A-Za-z0-9:_.-]/.test(src[j])) j++;
  if (j === n0 || !/[A-Za-z]/.test(src[n0])) return null;
  const name = src.slice(n0, j).toLowerCase();
  const attrs = {};
  let selfClose = false;
  for (;;) {
    while (j < src.length && /\s/.test(src[j])) j++;
    if (j >= src.length) return null;
    if (src[j] === ">") { j++; break; }
    if (src[j] === "/" ) { j++; if (src[j] === ">") { selfClose = true; j++; break; } continue; }
    const a0 = j;
    while (j < src.length && !/[\s=>]/.test(src[j]) && !(src[j] === "/" && src[j + 1] === ">")) j++;
    const key = src.slice(a0, j).toLowerCase();
    while (j < src.length && /\s/.test(src[j])) j++;
    let val = "";
    if (src[j] === "=") {
      j++;
      while (j < src.length && /\s/.test(src[j])) j++;
      const q = src[j];
      if (q === '"' || q === "'") {
        if (j >= memo.noQuote[q]) return null;
        const e = src.indexOf(q, j + 1);
        if (e < 0) { memo.noQuote[q] = j; return null; }
        val = src.slice(j + 1, e); j = e + 1;
      } else {
        const v0 = j;
        while (j < src.length && !/[\s>]/.test(src[j])) j++;
        val = src.slice(v0, j);
      }
    }
    if (key && !(key in attrs)) attrs[key] = decodeEntities(val);
    if (j === a0) j++; // never stall
  }
  return { name, attrs, close, selfClose, end: j };
}

/**
 * Cells of one data row as a line. A "$" cell is joined to the number after it and a ")" or "%" cell to the one before
 * (financial tables put them in cells of their own). `dropEmpty`: the table's empty cells are spacing (merged cells or uneven
 * rows), not blanks; in a regular grid an empty cell is kept, since it is a value that is missing.
 */
function rowText(cells, dropEmpty) {
  const c = cells.map((x) => x.replace(/\s+/g, " ").trim());
  for (let k = 0; k < c.length; k++) {
    if (c[k] && /^[$€£¥]$/.test(c[k])) { const n = c.findIndex((x, m) => m > k && x); if (n > 0) { c[n] = c[k] + c[n]; c[k] = null; } }
    else if (c[k] && /^(\)|%|\)%|%\))$/.test(c[k])) { let p = k - 1; while (p >= 0 && !c[p]) p--; if (p >= 0) { c[p] += c[k]; c[k] = null; } }
  }
  const kept = c.filter((x) => x !== null); // cells merged into a neighbour are gone, not gaps
  while (kept.length && !kept[kept.length - 1]) kept.pop();
  if (!kept.some(Boolean)) return "";
  return (dropEmpty ? kept.filter(Boolean) : kept).join(" | ");
}

/** @returns {{text: string, note: string, title: string|null}} */
export function htmlToText(html) {
  const src = html.replace(/^\uFEFF/, "");
  const lower = src.toLowerCase();
  let title = null, pre = 0;
  // Text goes into a context: the document, or the table cell being filled. A cell's lines are placed when its row ends:
  // as one "a | b | c" line for a data row, or line by line when the table is only page layout.
  const newCtx = () => ({ lines: [], cur: "", prefix: "", nested: false });
  const ctxs = [newCtx()];
  const ctx = () => ctxs[ctxs.length - 1];
  const skip = []; // [{name, depth}] containers whose content is not shown
  const lists = []; // [{ordered, n}]
  const tables = []; // [{rows: [], row: cell[]|null, cell: index into ctxs | null, irregular}] (placed when the table ends)

  const breakLine = () => {
    const c = ctx();
    const t = pre ? c.cur.replace(/\s+$/, "") : c.cur.replace(/[ \t]+/g, " ").trim();
    if (t) c.lines.push(c.prefix + t);
    c.cur = ""; c.prefix = "";
  };
  const blank = () => { const c = ctx(); if (c.lines.length && c.lines[c.lines.length - 1] !== "") c.lines.push(""); };
  const paragraph = () => { breakLine(); blank(); };
  const write = (t) => {
    if (!t) return;
    const c = ctx();
    if (pre) {
      t.split(/\r?\n/).forEach((p, k) => { if (k) { c.lines.push(c.prefix + c.cur.replace(/\s+$/, "")); c.cur = ""; c.prefix = ""; } c.cur += p; });
      return;
    }
    c.cur += t.replace(/\s+/g, " ");
  };
  const finishCtx = () => {
    breakLine();
    const c = ctxs.pop();
    while (c.lines.length && c.lines[c.lines.length - 1] === "") c.lines.pop();
    return c;
  };
  const closeCell = (t) => {
    if (t.cell === null) return;
    while (ctxs.length - 1 > t.cell) { const extra = finishCtx(); ctx().lines.push(...extra.lines); ctx().nested ||= extra.nested; }
    const c = finishCtx();
    t.row.push({ lines: c.lines, filled: c.lines.filter((l) => l.trim()), nested: c.nested });
    t.cell = null;
  };
  const openCell = (t, attrs) => {
    closeCell(t);
    t.row ??= [];
    if (Number(attrs.colspan) > 1 || Number(attrs.rowspan) > 1) t.irregular = true;
    ctxs.push(newCtx()); t.cell = ctxs.length - 1;
  };
  const closeRow = (t) => {
    closeCell(t);
    const row = t.row;
    t.row = null;
    const filled = (row ?? []).filter((x) => x.filled.length);
    if (!filled.length) return;
    if (filled.length >= 2 && row.every((x) => x.filled.length <= 3 && !x.nested)) t.rows.push({ cells: row.map((x) => x.filled.join(" ")) });
    else t.rows.push({ layout: filled }); // page layout, not data: the cells' own lines
  };
  const closeTable = (t) => {
    closeRow(t);
    const data = t.rows.filter((r) => r.cells);
    const dropEmpty = t.irregular || new Set(data.map((r) => r.cells.length)).size > 1;
    breakLine();
    const c = ctx();
    for (const r of t.rows) {
      if (r.cells) { const line = rowText(r.cells, dropEmpty); if (line) c.lines.push(line); continue; }
      for (const x of r.layout) { blank(); c.lines.push(...x.lines); }
      blank();
    }
  };

  let i = 0;
  const n = src.length;
  const memo = { gt: -2, noQuote: { '"': Infinity, "'": Infinity } };
  while (i < n) {
    const lt = src.indexOf("<", i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i && !skip.length) write(decodeEntities(src.slice(i, textEnd)));
    if (lt < 0) break;
    i = lt;
    if (src.startsWith("<!--", i)) { const e = src.indexOf("-->", i + 4); i = e < 0 ? n : e + 3; continue; }
    if (src.startsWith("<![CDATA[", i)) {
      const e = src.indexOf("]]>", i + 9);
      if (!skip.length) write(src.slice(i + 9, e < 0 ? n : e));
      i = e < 0 ? n : e + 3; continue;
    }
    if (src.startsWith("<!", i) || src.startsWith("<?", i)) { const e = src.indexOf(">", i); i = e < 0 ? n : e + 1; continue; } // doctype, Word's <![if ...]>
    const tag = readTag(src, i, memo);
    if (!tag) { if (!skip.length) write("<"); i += 1; continue; }
    i = tag.end;
    const { name, attrs } = tag;

    // raw-text elements: skip to their end tag (their content may contain "<")
    if (!tag.close && RAW_SKIP.has(name)) {
      const e = lower.indexOf(`</${name}`, i);
      const body = src.slice(i, e < 0 ? n : e);
      if (name === "title" && title === null) title = decodeEntities(body).replace(/\s+/g, " ").trim() || null;
      const gt = e < 0 ? -1 : src.indexOf(">", e);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    // inside a skipped container: only track its nesting
    if (skip.length) {
      const top = skip[skip.length - 1];
      if (name === top.name && !VOID.has(name)) { if (tag.close) { if (--top.depth === 0) skip.pop(); } else if (!tag.selfClose) top.depth++; }
      else if (top.name === "head" && name === "body" && !tag.close) skip.pop(); // a missing </head>
      continue;
    }
    if (!tag.close && !VOID.has(name) && !tag.selfClose && (SKIP.has(name) || isHidden(attrs))) { skip.push({ name, depth: 1 }); continue; }

    const h = HEADING.exec(name);
    if (h) { paragraph(); if (!tag.close) ctx().prefix = `${"#".repeat(Number(h[1]))} `; continue; }
    switch (name) {
      case "br":
        if (pre) { const c = ctx(); c.lines.push(c.prefix + c.cur); c.cur = ""; c.prefix = ""; } else breakLine();
        continue;
      case "hr": paragraph(); ctx().lines.push("---", ""); continue;
      case "img": { const alt = (attrs.alt ?? "").replace(/\s+/g, " ").trim(); if (alt) write(` [image: ${alt}] `); continue; }
      case "input": continue; // form fields: no visible text worth reading
      case "pre": breakLine(); pre = Math.max(0, pre + (tag.close ? -1 : 1)); continue;
      case "ul": case "ol":
        breakLine();
        if (tag.close) lists.pop(); else lists.push({ ordered: name === "ol", n: Number(attrs.start) || 1 });
        continue;
      case "li": {
        breakLine();
        if (tag.close) continue;
        const l = lists[lists.length - 1];
        ctx().prefix = `${"  ".repeat(Math.max(0, lists.length - 1))}${l?.ordered ? `${l.n++}.` : "-"} `;
        continue;
      }
      case "table":
        if (tag.close) { const t = tables.pop(); if (t) closeTable(t); paragraph(); }
        else { paragraph(); if (ctxs.length > 1) ctx().nested = true; tables.push({ rows: [], row: null, cell: null, irregular: false }); }
        continue;
      case "tr": { const t = tables[tables.length - 1]; if (!t) { breakLine(); continue; } closeRow(t); if (!tag.close) t.row = []; continue; }
      case "td": case "th": {
        const t = tables[tables.length - 1];
        if (!t) { if (!tag.close) write(" "); continue; }
        if (tag.close) closeCell(t); else openCell(t, attrs);
        continue;
      }
      default:
        if (BLOCK.has(name)) { if (name === "p" || name === "blockquote" || name === "section" || name === "article") paragraph(); else breakLine(); }
    }
  }
  while (tables.length) closeTable(tables.pop());
  while (ctxs.length > 1) { const extra = finishCtx(); ctx().lines.push(...extra.lines); }
  breakLine();
  let text = ctx().lines.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  if (title && !text.slice(0, 500).includes(title)) text = `${title}\n\n${text}`.trim();
  return { text, title, note: `web page read as text${title ? ` (“${title.slice(0, 80)}”)` : ""}` };
}

// ------------------------------------------------------------------ XML
const NOISE_ATTR = /^(xmlns(:.*)?|xsi:schemaLocation|xsi:noNamespaceSchemaLocation|xml:space)$/;
const MAX_INDENT = 12;

/**
 * Any other XML as an outline: one line per element, `name (attr=value): text`, children indented under their parent.
 * An element mixing its own text with child elements (prose with <em>, <b> ...) is one line of its whole text.
 * Namespace declarations and schema locations are left out. An XHTML page is read as a web page.
 * @returns {{text: string, note: string}}; when the XML can't be parsed, its raw text with a note saying so
 */
export function xmlToText(xml) {
  const src = xml.replace(/^﻿/, "");
  let root;
  try { root = parseXml(src, 400, { keepPrefixes: true }); }
  catch (e) { return { text: src.trim(), note: `XML read as raw text (${e.message?.replace(/\.$/, "") || "it could not be parsed"})` }; }
  if (root.name.replace(/^.*:/, "").toLowerCase() === "html") {
    const page = htmlToText(src);
    return { text: page.text, note: page.note.replace("web page", "XHTML page") };
  }
  const lines = [];
  const total = (node) => 1 + node.children.reduce((a, c) => a + total(c), 0);
  const clean = (t) => t.replace(/\s+/g, " ").trim();
  const allText = (node) => node.content.map((c) => (typeof c === "string" ? c : ` ${allText(c)} `)).join("");
  const walk = (node, depth) => {
    const pad = "  ".repeat(Math.min(depth, MAX_INDENT));
    const attrs = Object.entries(node.attrs).filter(([k]) => !NOISE_ATTR.test(k)).map(([k, v]) => `${k}=${clean(v)}`);
    const head = `${node.name}${attrs.length ? ` (${attrs.join(", ")})` : ""}`;
    const mixed = node.children.length && node.content.some((c) => typeof c === "string" && c.trim());
    if (!node.children.length || mixed) {
      const text = clean(mixed ? allText(node) : node.content.join(" "));
      if (text) lines.push(`${pad}${head}: ${text}`);
      else if (attrs.length) lines.push(`${pad}${head}`);
      return;
    }
    lines.push(`${pad}${head}`);
    for (const c of node.content) {
      if (typeof c === "string") { const t = clean(c); if (t) lines.push(`${pad}  ${t}`); }
      else walk(c, depth + 1);
    }
  };
  walk(root, 0);
  return { text: lines.join("\n"), note: `XML read as an outline (root <${root.name}>, ${total(root).toLocaleString("en-US")} elements)` };
}
