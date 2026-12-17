// .xlsx / .xlsm -> text. One block per visible sheet, one line per non-empty row, cells joined by " | ".
// Values are what Excel shows as data, not formulas: shared strings resolved, numbers cleaned of float noise, and
// date-formatted numbers turned into ISO dates (Excel stores a date as a day count, which a model cannot read).
import { decode } from "../ehr/xml.js";
import { elements, attr, prefixOf, firstText, relationships, makeSink } from "./util.js";
import { HttpError } from "../schemas.js";

const colIndex = (ref) => {
  let n = 0;
  for (const ch of /^[A-Za-z]+/.exec(ref ?? "")?.[0] ?? "") n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
  return n - 1;
};

// Built-in number formats that are dates/times (ECMA-376 18.8.30).
const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const isDateFormat = (code) => {
  // drop quoted text, escapes and every [bracket] (colours like [Magenta], locales like [$-409]) except elapsed time [h] [mm] [ss]
  const bare = code.replace(/"[^"]*"/g, "").replace(/\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi, "").replace(/\\./g, "");
  return /[dmyhs]/i.test(bare) && !/^general$/i.test(bare.trim());
};

const pad = (n, w = 2) => String(n).padStart(w, "0");
function serialToText(serial, date1904) {
  const days = Math.floor(serial), frac = serial - days;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : days < 61 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30); // 1900 leap-year bug
  const d = new Date(epoch + days * 86400000);
  const secs = Math.round(frac * 86400);
  const time = `${pad(Math.floor(secs / 3600) % 24)}:${pad(Math.floor(secs / 60) % 60)}:${pad(secs % 60)}`;
  const date = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (days === 0 && secs > 0) return time;
  return secs ? `${date} ${time}` : date;
}
const cleanNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? String(+n.toPrecision(15)) : decode(v);
};

function sharedStrings(zip) {
  const xml = zip.text("xl/sharedStrings.xml");
  if (!xml) return [];
  const out = [];
  const p = prefixOf(xml, "sst");
  for (const si of elements(xml, `${p}si`)) {
    const inner = si.inner.replace(/<([A-Za-z0-9_]+:)?rPh\b[\s\S]*?<\/([A-Za-z0-9_]+:)?rPh>/g, ""); // phonetic guides
    out.push([...elements(inner, `${p}t`)].map((t) => decode(t.inner)).join(""));
  }
  return out;
}

/** Per cell-format index: is it a date? */
function dateStyles(zip) {
  const xml = zip.text("xl/styles.xml");
  if (!xml) return [];
  const p = prefixOf(xml, "styleSheet");
  const custom = new Map();
  for (const f of elements(xml, `${p}numFmt`)) custom.set(Number(attr(f.attrs, "numFmtId")), attr(f.attrs, "formatCode") ?? "");
  const start = xml.indexOf(`<${p}cellXfs`);
  const end = start < 0 ? -1 : xml.indexOf(`</${p}cellXfs>`, start);
  if (end < 0) return [];
  return [...elements(xml.slice(start, end + 12), `${p}xf`)].map((x) => {
    const id = Number(attr(x.attrs, "numFmtId") ?? 0);
    return custom.has(id) ? isDateFormat(custom.get(id)) : BUILTIN_DATE_FMTS.has(id);
  });
}

/** @returns {{text:string, note:string}} */
export function xlsxToText(zip, { maxChars = 400_000 } = {}) {
  const wbXml = zip.text("xl/workbook.xml");
  if (!wbXml) throw new HttpError(422, "This is not a valid .xlsx file (no workbook found)");
  const date1904 = /<(?:[A-Za-z0-9_]+:)?workbookPr\b[^>]*\bdate1904\s*=\s*["'](?:1|true)["']/i.test(wbXml);
  const rels = relationships(zip, "xl/_rels/workbook.xml.rels", "xl");
  const wp = prefixOf(wbXml, "workbook");
  const sheets = [...elements(wbXml, `${wp}sheet`)].map((s) => {
    const rid = /(?:^|\s)[A-Za-z0-9_]+:id\s*=\s*"([^"]*)"/.exec(s.attrs)?.[1];
    return { name: attr(s.attrs, "name") ?? "Sheet", state: attr(s.attrs, "state") ?? "visible", part: rels.get(rid) };
  });
  const visible = sheets.filter((s) => s.state === "visible" && s.part && zip.has(s.part));
  if (!visible.length) throw new HttpError(422, "This workbook has no visible sheets to read");

  const strings = sharedStrings(zip), dateFmt = dateStyles(zip);
  const sink = makeSink(maxChars);
  let rowCount = 0;

  for (const sheet of visible) {
    const xml = zip.text(sheet.part);
    const p = prefixOf(xml, "worksheet");
    if (!sink.push(`## Sheet: ${sheet.name}`)) break;
    for (const row of elements(xml, `${p}row`)) {
      const cells = [];
      let col = -1;
      for (const c of elements(row.inner, `${p}c`)) {
        const ref = attr(c.attrs, "r");
        col = ref ? colIndex(ref) : col + 1;
        if (col < 0 || col > 16383) continue;
        const type = attr(c.attrs, "t") ?? "n";
        let value = "";
        if (type === "inlineStr") {
          value = [...elements(c.inner, `${p}t`)].map((t) => decode(t.inner)).join("");
        } else {
          const raw = firstText(c.inner, `${p}v`);
          if (raw === null || raw === "") value = "";
          else if (type === "s") value = strings[Number(raw)] ?? "";
          else if (type === "b") value = raw.trim() === "1" ? "TRUE" : "FALSE";
          else if (type === "str" || type === "e" || type === "d") value = raw;
          else value = dateFmt[Number(attr(c.attrs, "s") ?? 0)] && Number.isFinite(Number(raw)) ? serialToText(Number(raw), date1904) : cleanNumber(raw);
        }
        value = value.replace(/\s*[\r\n]+\s*/g, " ").trim();
        if (value) cells[col] = value;
      }
      if (!cells.length) continue;
      rowCount++;
      if (!sink.push(Array.from(cells, (v) => v ?? "").join(" | "))) break;
    }
    if (sink.full) break;
    sink.push("");
  }
  const hidden = sheets.length - visible.length;
  return {
    text: sink.toString().trim(),
    note: `spreadsheet read as text (${visible.length} sheet${visible.length === 1 ? "" : "s"}, ${rowCount} rows${hidden ? `; ${hidden} hidden sheet${hidden === 1 ? "" : "s"} skipped` : ""})`,
  };
}
