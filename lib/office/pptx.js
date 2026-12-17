// .pptx -> text, one block per slide in presentation order. Speaker notes and images are not read.
import { parseXml } from "../ehr/xml.js";
import { HttpError } from "../schemas.js";
import { elements, prefixOf, relationships, makeSink } from "./util.js";

const kids = (n, name) => n.children.filter((c) => c.name === name);
const textOf = (n) => n.content.filter((c) => typeof c === "string").join("");

function paragraph(p) {
  let s = "";
  for (const c of p.children) {
    if (c.name === "r" || c.name === "fld") for (const t of kids(c, "t")) s += textOf(t);
    else if (c.name === "br") s += "\n";
  }
  return s.trim();
}

/** Every paragraph and table on a slide, in document order. */
function slideLines(node, out = []) {
  for (const c of node.children) {
    if (c.name === "p") {
      const t = paragraph(c);
      if (t) out.push(t);
    } else if (c.name === "tbl") {
      for (const tr of kids(c, "tr")) {
        const cells = kids(tr, "tc").map((tc) => slideLines(tc, []).join(" ").trim());
        if (cells.some(Boolean)) out.push(cells.join(" | "));
      }
    } else slideLines(c, out);
  }
  return out;
}

/** @returns {{text:string, note:string}} */
export function pptxToText(zip, { maxChars = 400_000 } = {}) {
  const pres = zip.text("ppt/presentation.xml");
  if (!pres) throw new HttpError(422, "This is not a valid .pptx file (no presentation found)");
  const rels = relationships(zip, "ppt/_rels/presentation.xml.rels", "ppt");
  const p = prefixOf(pres, "presentation");
  const parts = [...elements(pres, `${p}sldId`)]
    .map((s) => rels.get(/(?:^|\s)[A-Za-z0-9_]+:id\s*=\s*"([^"]*)"/.exec(s.attrs)?.[1]))
    .filter((n) => n && zip.has(n));
  const sink = makeSink(maxChars);
  parts.forEach((part, i) => {
    const lines = slideLines(parseXml(zip.text(part), 200, { keepSpace: true }));
    if (sink.push(`## Slide ${i + 1}`)) { for (const l of lines) if (!sink.push(l)) break; sink.push(""); }
  });
  return { text: sink.toString().trim(), note: `presentation read as text (${parts.length} slide${parts.length === 1 ? "" : "s"})` };
}
