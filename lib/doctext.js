// The readable text of each document, for "Ask your documents" (lib/retrieve.js finds passages, lib/answer.js answers
// from them). Kept outside the record, in data/text/<id>.json: the text of each page split into passages small enough to
// show a model, and, for PDFs and scans, where each word sits on its page, so a quoted sentence can be boxed on the page.
//
// Built when a document is saved, from what reading it already had in hand (the PDF text layer, OCR words, the text of
// an Office / web / text file, a CSV's rows): no extra model call. Documents saved before this existed are indexed from
// their stored original (lib/indexer.js). Deleted with the document (lib/store.js). Ownership is the record's: callers
// only ever look up ids from the user's own result list.
import { readFile, writeFile, stat } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { TEXT_DIR } from "./paths.js";
import { readTable, TABLE_MIMES } from "./table.js";
import { indexText, fileSig, noteTextWrite } from "./textindex.js";

export const TEXT_VERSION = 1;
const MAX_CHARS = 3_000_000;          // per document; a huge export is indexed up to here and marked truncated
export const PASSAGE = { target: 800, max: 1100, overlap: 160 };
const UUID_RE = /^[0-9a-f-]{36}$/;
const fileOf = (id) => {
  if (!UUID_RE.test(id)) throw new Error("Bad id");
  return new URL(`${id}.json`, TEXT_DIR);
};

// ------------------------------------------------------------------ text from what reading had
/** OCR or text-layer boxes of one page as lines of text: a new line where the next box sits lower than this one. */
export function layoutText(items) {
  let out = "", lastY = null, lastH = 0;
  for (const it of items) {
    const s = String(it.s ?? "").trim();
    if (!s) continue;
    const hgt = it.y1 - it.y0;
    if (lastY != null) out += it.y0 > lastY + Math.max(lastH, hgt) * 0.6 ? "\n" : " ";
    out += s;
    lastY = it.y0; lastH = hgt;
  }
  return out;
}

/** A CSV's rows as readable lines ("Name: Ann · Sex: F · Total: 400"), so a passage of rows makes sense on its own. */
export function tableText(table) {
  const lines = [...(table.preamble ?? [])];
  let size = 0;
  for (const row of table.rows) {
    const line = table.header.map((h, i) => (row[i] != null && String(row[i]).trim() !== "" ? `${h}: ${String(row[i]).trim()}` : null)).filter(Boolean).join(" · ");
    if (!line) continue;
    size += line.length + 1;
    if (size > MAX_CHARS) break;
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * The text of a document from the prepared input of lib/extract.js (and, for scans and photos, the OCR result). Pages are
 * numbered from 1 for PDFs and images; other files are one "page" numbered 0 (no page to show). Null: nothing readable.
 */
export function documentText(input, located = null, mime = "") {
  if (!input) return null;
  const layout = input.layout ?? located?.layout ?? null;
  let pages = [], kind = input.kind, note = null;
  if (input.kind === "pdf-text" && Array.isArray(input.pages)) pages = input.pages.map((t, i) => ({ n: i + 1, text: String(t ?? "") }));
  else if (input.kind === "pdf-scan" || input.kind === "image") {
    if (layout?.length) pages = layout.map((p) => ({ n: p.n, text: layoutText(p.items ?? []) }));
    else note = located?.error ? `no text: ${located.error}` : "no text: a scan or photo without OCR";
  } else if (typeof input.text === "string") {
    const table = TABLE_MIMES.has(mime) ? readTable(input.text, mime) : null;
    if (table?.rows.length) { pages = [{ n: 0, text: tableText(table) }]; kind = "table"; }
    else pages = [{ n: 0, text: input.text }];
  }
  pages = pages.map((p) => ({ n: p.n, text: clean(p.text) })).filter((p) => p.text);
  let total = 0, truncated = false;
  pages = pages.filter((p) => { if (total >= MAX_CHARS) { truncated = true; return false; } total += p.text.length; return true; });
  return { kind, pages, layout: layout && (kind === "pdf-text" || kind === "pdf-scan" || kind === "image") ? compactLayout(layout) : null, truncated, note };
}
const clean = (t) => String(t ?? "").replace(/\r\n?/g, "\n").replace(/[\t\f\v  ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
const r4 = (x) => Math.round(x * 10000) / 10000;
/** Word boxes, compact: [text, x0, y0, x1, y1] as page fractions. */
const compactLayout = (layout) => layout.map((p) => ({ n: p.n, items: (p.items ?? []).filter((it) => String(it.s ?? "").trim()).map((it) => [String(it.s), r4(it.x0), r4(it.y0), r4(it.x1), r4(it.y1)]) }));

// ------------------------------------------------------------------ passages
/** Split text into [start, end) spans at a separator (offsets into `text`). */
function spans(text, re, base = 0) {
  const out = [];
  let last = 0, m;
  re.lastIndex = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push([base + last, base + m.index]);
    last = m.index + m[0].length;
    if (!m[0].length) re.lastIndex++;
  }
  if (last < text.length) out.push([base + last, base + text.length]);
  return out;
}
/** Lines; a line too long for one passage by sentences; a sentence too long, at word breaks. */
function units(text, max) {
  const out = [];
  for (const [a, b] of spans(text, /\n+/g)) {
    if (b - a <= max) { out.push([a, b]); continue; }
    for (const [c, d] of spans(text.slice(a, b), /(?<=[.!?;:])\s+/g, a)) {
      if (d - c <= max) { out.push([c, d]); continue; }
      let s = c;
      while (d - s > max) {
        let cutAt = text.lastIndexOf(" ", s + max);
        if (cutAt <= s + max / 2) cutAt = s + max;
        out.push([s, cutAt]);
        s = cutAt + (text[cutAt] === " " ? 1 : 0);
      }
      if (d > s) out.push([s, d]);
    }
  }
  return out;
}

/**
 * Passages of about `target` characters (never over `max`), made of whole lines or sentences, within one page (so every
 * passage has one page to point at), each starting with the last ~`overlap` characters of the one before, so an answer
 * that straddles a break is still found whole in one of them.
 */
export function chunkPages(pages, { target = PASSAGE.target, max = PASSAGE.max, overlap = PASSAGE.overlap } = {}) {
  const out = [];
  for (const p of pages) {
    const text = p.text;
    const us = units(text, max);
    let i = 0;
    while (i < us.length) {
      const first = i;
      let end = us[i][1];
      i++;
      while (i < us.length && us[i][1] - us[first][0] <= max && end - us[first][0] < target) { end = us[i][1]; i++; }
      out.push({ i: out.length, page: p.n, start: us[first][0], end, text: text.slice(us[first][0], end) });
      if (i >= us.length) break;
      // step back over whole units for the overlap, but always move forward
      // (only when the next passage can still take the next new line: otherwise it would just repeat the overlap)
      let back = i;
      while (back - 1 > first && us[i - 1][1] - us[back - 1][0] <= overlap) back--;
      if (back < i && back > first && us[i][1] - us[back][0] <= max) i = back;
    }
  }
  return out;
}

// ------------------------------------------------------------------ storage
/** Write a document's text index. `doc` is documentText()'s result. Returns a short summary. */
export async function saveText(id, owner, doc, { mime = null } = {}) {
  const pages = doc?.pages ?? [];
  const passages = chunkPages(pages);
  const out = {
    v: TEXT_VERSION, id, owner, mime, kind: doc?.kind ?? null, indexed: new Date().toISOString(),
    chars: pages.reduce((s, p) => s + p.text.length, 0), truncated: !!doc?.truncated, note: doc?.note ?? null,
    pages: pages.map((p) => ({ n: p.n, chars: p.text.length })), passages, layout: doc?.layout ?? null,
  };
  const f = fileOf(id), tmp = new URL(`${id}.${process.pid}.${Date.now()}.tmp`, TEXT_DIR);
  await writeFile(tmp, JSON.stringify(out));
  await replaceFile(tmp, f);
  indexText(id, fileSig(await stat(f)), TEXT_VERSION, passages); // the search index (lib/textindex.js)
  await noteTextWrite();
  return { passages: passages.length, chars: out.chars, note: out.note };
}
export async function readText(id) {
  try { return JSON.parse(await readFile(fileOf(id), "utf8")); } catch { return null; }
}
/** The text of each page of a stored scan or PDF, in order, put together again from its word boxes: [{n, text}]. */
export const pageTexts = (stored) => (stored?.layout ?? []).map((p) => ({ n: p.n, text: layoutText((p.items ?? []).map(([s, x0, y0, x1, y1]) => ({ s, x0, y0, x1, y1 }))) }));
/** mtime+size of the text file, or null when the document has none. */
export async function textSig(id) {
  try { const st = await stat(fileOf(id)); return `${st.mtimeMs}:${st.size}`; } catch { return null; }
}
