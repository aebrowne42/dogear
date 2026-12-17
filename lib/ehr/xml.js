// Minimal, safe XML parser for clinical documents (C-CDA). No dependencies.
// Safety: DOCTYPE/DTDs are skipped and custom entities are never expanded (no XXE / billion-laughs);
// only the five predefined entities and numeric character references are decoded. Nesting depth is capped.
import { bad } from "./util.js";

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const decode = (s) => s.includes("&")
  ? s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] !== "#") return ENT[e] ?? m;
      const cp = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return ""; }
    })
  : s;

const stripNs = (n) => n.slice(n.indexOf(":") + 1);
const START = /<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/**
 * Returns the root element: {name, attrs, children[], content[]}; `content` mixes strings and child elements in order.
 * Whitespace-only text between tags is dropped unless `keepSpace` (Word stores real spaces as <w:t> </w:t> runs).
 * Namespace prefixes are dropped from names ("cda:id" -> "id") unless `keepPrefixes` (then xmlns declarations stay as attrs).
 */
export function parseXml(src, maxDepth = 200, { keepSpace = false, keepPrefixes = false } = {}) {
  const nm = keepPrefixes ? (x) => x : stripNs;
  const root = { name: "#root", attrs: {}, children: [], content: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  let i = 0;
  const n = src.length;
  const fail = () => { throw bad("Malformed XML document"); };

  while (i < n) {
    const lt = src.indexOf("<", i);
    const end = lt < 0 ? n : lt;
    if (end > i) {
      const t = src.slice(i, end);
      if (stack.length > 1 && (keepSpace ? t : t.trim())) top().content.push(decode(t));
    }
    if (lt < 0) break;

    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      if (e < 0) fail();
      i = e + 3;
    } else if (src.startsWith("<![CDATA[", lt)) {
      const e = src.indexOf("]]>", lt + 9);
      if (e < 0) fail();
      if (stack.length > 1) top().content.push(src.slice(lt + 9, e));
      i = e + 3;
    } else if (src.startsWith("<?", lt)) {
      const e = src.indexOf("?>", lt + 2);
      if (e < 0) fail();
      i = e + 2;
    } else if (src.startsWith("<!", lt)) {
      let depth = 0, j = lt + 2;
      for (; j < n; j++) {
        const c = src[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
      }
      if (j >= n) fail();
      i = j + 1;
    } else if (src[lt + 1] === "/") {
      const e = src.indexOf(">", lt);
      if (e < 0 || stack.length < 2) fail();
      if (nm(src.slice(lt + 2, e).trim()) !== top().name) fail();
      stack.pop();
      i = e + 1;
    } else {
      START.lastIndex = lt;
      const m = START.exec(src);
      if (!m) fail();
      const attrs = {};
      for (const a of m[2].matchAll(ATTR)) attrs[nm(a[1])] = decode(a[2] ?? a[3] ?? "");
      const node = { name: nm(m[1]), attrs, children: [], content: [] };
      top().children.push(node);
      top().content.push(node);
      if (!m[3]) {
        if (stack.length > maxDepth) throw bad("XML is nested too deeply");
        stack.push(node);
      }
      i = START.lastIndex;
    }
  }
  if (stack.length !== 1) fail();
  const el = root.children[0];
  if (!el) fail();
  return el;
}

export const child = (n, name) => n?.children.find((c) => c.name === name);
export const kids = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
export const path = (n, ...names) => names.reduce((cur, nm) => child(cur, nm), n);

const BLOCK = new Set(["paragraph", "br", "tr", "item", "list", "table", "caption", "thead", "tbody", "p", "div"]);
/** Flattened text of a node (used for CDA narrative blocks); block elements become line breaks, cells tab-separated. */
export function textOf(n) {
  if (!n) return "";
  const parts = [];
  const walk = (node) => {
    for (const c of node.content) {
      if (typeof c === "string") { parts.push(c); continue; }
      if (c.name === "td" || c.name === "th") parts.push("\t");
      walk(c);
      if (BLOCK.has(c.name)) parts.push("\n");
    }
  };
  walk(n);
  return parts.join("").replace(/[ \t]*\n[ \t]*/g, "\n").replace(/[ ]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
