// Small helpers shared by the Office readers.
import { decode } from "../ehr/xml.js";

/**
 * Walk the non-nested elements named `tag` (e.g. <row>, <c>, <si>) without building a DOM, so a spreadsheet with a
 * million cells costs time, not memory. Plain indexOf scanning: linear, no regex backtracking on hostile input.
 * Yields {attrs, inner}: the raw attribute text and the raw inner XML. `tag` may include a namespace prefix.
 */
export function* elements(xml, tag) {
  const open = `<${tag}`, close = `</${tag}>`;
  let i = 0;
  while ((i = xml.indexOf(open, i)) >= 0) {
    const next = xml.charCodeAt(i + open.length);
    if (!(next === 32 || next === 62 || next === 47 || next === 9 || next === 10 || next === 13)) { i += open.length; continue; } // <row vs <rowBreaks
    const gt = xml.indexOf(">", i);
    if (gt < 0) return;
    if (xml.charCodeAt(gt - 1) === 47) { // <tag .../>
      yield { attrs: xml.slice(i + open.length, gt - 1), inner: "" };
      i = gt + 1;
      continue;
    }
    const end = xml.indexOf(close, gt);
    if (end < 0) return;
    yield { attrs: xml.slice(i + open.length, gt), inner: xml.slice(gt + 1, end) };
    i = end + close.length;
  }
}

/** Value of attribute `name` in a raw attribute string, entity-decoded; undefined if absent. */
export function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\:]/g, "\\$&")}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decode(m[1] ?? m[2]) : undefined;
}

/** The namespace prefix ("x:" or "") the document uses for its elements, read from its root element. */
export const prefixOf = (xml, root) => {
  const m = new RegExp(`<([A-Za-z0-9_]+:)?${root}[\\s>]`).exec(xml);
  return m?.[1] ?? "";
};

/** Text of the first <tag>…</tag> inside `xml` (entities decoded), or null. */
export function firstText(xml, tag) {
  for (const e of elements(xml, tag)) return decode(e.inner);
  return null;
}

/** Resolve a relationship Target against the directory of the part that owns it. */
export function resolvePart(baseDir, target) {
  const parts = target.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/** Map relationship Id -> resolved part name, from e.g. xl/_rels/workbook.xml.rels (owner dir "xl"). */
export function relationships(zip, relsPath, ownerDir) {
  const xml = zip.text(relsPath);
  const out = new Map();
  if (!xml) return out;
  for (const r of elements(xml, "Relationship")) {
    const id = attr(r.attrs, "Id"), target = attr(r.attrs, "Target");
    if (id && target && attr(r.attrs, "TargetMode") !== "External") out.set(id, resolvePart(ownerDir, target));
  }
  return out;
}

/** Appends lines to a buffer until a character budget is spent. */
export function makeSink(maxChars) {
  const lines = [];
  let size = 0, full = false;
  return {
    get full() { return full; },
    push(line) {
      if (full) return false;
      if (size + line.length + 1 > maxChars) { full = true; lines.push("[… the rest of this file was not read: it is very large]"); return false; }
      lines.push(line); size += line.length + 1;
      return true;
    },
    toString: () => lines.join("\n"),
  };
}
