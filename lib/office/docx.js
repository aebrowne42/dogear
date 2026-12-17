// .docx / .docm -> text: paragraphs as lines, tables as rows of " | "-joined cells, plus headers, footers and footnotes
// (letterheads and legal footers live there). Deleted tracked changes and comments are not included.
import { parseXml } from "../ehr/xml.js";
import { HttpError } from "../schemas.js";
import { makeSink } from "./util.js";

const kids = (n, name) => n.children.filter((c) => c.name === name);
const textOf = (n) => n.content.filter((c) => typeof c === "string").join("");

// Containers whose children are real content (inline or block level).
const PASS_THROUGH = new Set(["hyperlink", "ins", "moveTo", "smartTag", "fldSimple", "sdt", "sdtContent", "customXml", "body", "txbxContent", "Choice"]);

/** Text boxes sit inside drawings; return the paragraphs of every text box under `node`. */
function textBoxes(node, out = []) {
  for (const c of node.children) {
    if (c.name === "txbxContent") out.push(...blocks(c));
    else if (c.name !== "Fallback") textBoxes(c, out); // Fallback repeats the Choice branch
  }
  return out;
}

function paragraph(p) {
  let s = "";
  const run = (r) => {
    for (const c of r.children) {
      if (c.name === "t") s += textOf(c);
      else if (c.name === "tab") s += "\t";
      else if (c.name === "br" || c.name === "cr") s += "\n";
      else if (c.name === "noBreakHyphen") s += "-";
      else if (c.name === "drawing" || c.name === "pict" || c.name === "AlternateContent") {
        const boxes = textBoxes(c);
        if (boxes.length) s += ` ${boxes.join(" ")} `;
      }
    }
  };
  const walk = (node) => {
    for (const c of node.children) {
      if (c.name === "r") run(c);
      else if (PASS_THROUGH.has(c.name)) walk(c);
    }
  };
  walk(p);
  return s.replace(/[ \t]+\n/g, "\n").trim();
}

/** Block-level content (paragraphs and tables) of a node, as an array of text lines. */
function blocks(node) {
  const out = [];
  for (const c of node.children) {
    if (c.name === "p") {
      const t = paragraph(c);
      if (t) out.push(t);
    } else if (c.name === "tbl") {
      for (const tr of kids(c, "tr")) {
        const cells = kids(tr, "tc").map((tc) => blocks(tc).join(" ").replace(/\s+/g, " ").trim());
        if (cells.some(Boolean)) out.push(cells.join(" | "));
      }
    } else if (PASS_THROUGH.has(c.name)) out.push(...blocks(c));
  }
  return out;
}

const parse = (zip, name) => {
  const xml = zip.text(name);
  return xml ? parseXml(xml, 200, { keepSpace: true }) : null;
};

/** @returns {{text:string, note:string}} */
export function docxToText(zip, { maxChars = 400_000 } = {}) {
  const doc = parse(zip, "word/document.xml");
  if (!doc) throw new HttpError(422, "This is not a valid .docx file (no document body found)");
  const sink = makeSink(maxChars);
  const seen = new Set();
  const section = (label, lines) => {
    const fresh = lines.filter((l) => !seen.has(l));
    fresh.forEach((l) => seen.add(l));
    if (!fresh.length) return;
    if (label) sink.push(`[${label}]`);
    for (const l of fresh) if (!sink.push(l)) return;
  };
  const named = (re) => zip.names.filter((n) => re.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  // Headers first (letterhead), then the body, then footers and notes.
  for (const n of named(/^word\/header\d*\.xml$/)) section("Header", blocks(parse(zip, n) ?? { children: [] }));
  const body = blocks(doc);
  section("", body);
  for (const n of named(/^word\/footer\d*\.xml$/)) section("Footer", blocks(parse(zip, n) ?? { children: [] }));
  for (const n of ["word/footnotes.xml", "word/endnotes.xml"]) {
    const x = parse(zip, n);
    if (!x) continue;
    // separators and continuation notes (ids -1/0) are empty anyway; just read every note's paragraphs
    section(n.includes("foot") ? "Footnotes" : "Endnotes", x.children.flatMap((note) => blocks(note)));
  }
  return { text: sink.toString().trim(), note: `Word document read as text (${body.length} paragraphs and table rows)` };
}
