// A small .xlsx writer: typed cells (numbers, dates, money, yes/no, text), a bold frozen header row with filters, an
// optional bold totals row, and column widths that fit the content. Shared: the browser builds workbooks for Explore and
// Compare, the server builds the library export. No dependencies, no DOM, no Node APIs.
//
// Never writes formulas: every value is stored as data, so a document's text can't turn into a spreadsheet formula.
//
//   buildXlsx([{ name, columns: [{ label, type, currency }], rows: [[...]], totals: [...] }], { deflate }) -> Uint8Array
//   column types: "text" | "number" | "integer" | "money" | "date" | "boolean"   (anything else is text)
//   `deflate(bytes) -> bytes` (raw DEFLATE) shrinks the file; without it parts are stored uncompressed (still valid).

const enc = new TextEncoder();
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP container (no zip64; files here are far below 4 GB). */
function zip(files, deflate) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data);
    let body = f.data, method = 0;
    if (deflate) { const d = deflate(f.data); if (d.length < f.data.length) { body = d; method = 8; } }
    const local = new Uint8Array(30 + name.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true); lv.setUint16(12, dosDate, true); lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true); lv.setUint32(22, f.data.length, true); lv.setUint16(26, name.length, true); lv.setUint16(28, 0, true);
    local.set(name, 30);
    const cen = new Uint8Array(46 + name.length), cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true); cv.setUint16(14, dosDate, true); cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true); cv.setUint32(24, f.data.length, true); cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
    cen.set(name, 46);
    chunks.push(local, body); central.push(cen);
    offset += local.length + body.length;
  }
  const cenSize = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, cenSize, true); ev.setUint32(16, offset, true);
  const all = [...chunks, ...central, end];
  const out = new Uint8Array(all.reduce((a, c) => a + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

// ------------------------------------------------------------------ cells
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const esc = (s) => String(s).replace(BAD_XML, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const colName = (i) => { let s = ""; for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** "2026-03-31" -> Excel's day number (1900 system), or null when it isn't a real calendar date. */
export function dateSerial(iso) {
  const m = ISO_DATE.exec(iso ?? "");
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[1] < 1901) return null;
  return (t - Date.UTC(1899, 11, 30)) / 86400000;
}
const KNOWN_CURRENCIES = (() => { try { return new Set(Intl.supportedValuesOf("currency")); } catch { return null; } })();
function currencyFormat(cur) {
  let sym = null, digits = 2;
  if (!cur || (KNOWN_CURRENCIES && !KNOWN_CURRENCIES.has(cur))) return "#,##0.00"; // "UNK" and the like: a plain amount
  try {
    const f = new Intl.NumberFormat("en-US", { style: "currency", currency: cur });
    sym = f.formatToParts(1).find((p) => p.type === "currency")?.value ?? null;
    digits = f.resolvedOptions().maximumFractionDigits;
  } catch { /* not a currency code */ }
  const body = digits ? `#,##0.${"0".repeat(digits)}` : "#,##0";
  if (!sym) return body;
  const q = `"${sym.replace(/"/g, "")}"`;
  return `${q}${body};-${q}${body}`;
}

/** Style registry: one cellXfs entry per (number format, bold) pair actually used. */
function styles() {
  const fmts = new Map(), xfs = [{ fmt: 0, bold: false }], index = new Map([["0|0", 0]]);
  const fmtId = (code) => {
    if (code == null) return 0;
    if (typeof code === "number") return code; // built-in
    if (!fmts.has(code)) fmts.set(code, 164 + fmts.size);
    return fmts.get(code);
  };
  return {
    style(code, bold = false) {
      const id = fmtId(code), key = `${id}|${bold ? 1 : 0}`;
      if (!index.has(key)) { index.set(key, xfs.length); xfs.push({ fmt: id, bold }); }
      return index.get(key);
    },
    xml() {
      const numFmts = [...fmts].map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${esc(code)}"/>`).join("");
      return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
        + (fmts.size ? `<numFmts count="${fmts.size}">${numFmts}</numFmts>` : "")
        + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>`
        + `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>`
        + `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>`
        + `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
        + `<cellXfs count="${xfs.length}">${xfs.map((x) => `<xf numFmtId="${x.fmt}" fontId="${x.bold ? 1 : 0}" fillId="0" borderId="0" xfId="0"${x.fmt ? ' applyNumberFormat="1"' : ""}${x.bold ? ' applyFont="1"' : ""}/>`).join("")}</cellXfs>`
        + `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
    },
  };
}

const MAX_TEXT = 32767; // Excel's limit per cell
function cellXml(ref, v, col, st, bold) {
  if (v == null || v === "") return "";
  const type = col.type;
  if (typeof v === "boolean" || (type === "boolean" && (v === 0 || v === 1))) return `<c r="${ref}" t="b"${bold ? ` s="${st.style(null, true)}"` : ""}><v>${v ? 1 : 0}</v></c>`;
  if (typeof v === "number" && Number.isFinite(v)) {
    const code = type === "money" ? currencyFormat(col.currency) : type === "integer" ? 3 : type === "date" ? null : null;
    const s = code != null || bold ? st.style(code, bold) : 0;
    return `<c r="${ref}"${s ? ` s="${s}"` : ""}><v>${+v.toPrecision(15)}</v></c>`; // Excel keeps 15 significant digits
  }
  if (type === "date" && typeof v === "string") {
    const n = dateSerial(v);
    if (n != null) return `<c r="${ref}" s="${st.style("yyyy-mm-dd", bold)}"><v>${n}</v></c>`;
  }
  if ((type === "number" || type === "money" || type === "integer") && typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    return cellXml(ref, Number(v), col, st, bold);
  }
  let text = Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v);
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT - 1) + "…";
  const space = /^\s|\s$|\n/.test(text) ? ' xml:space="preserve"' : "";
  return `<c r="${ref}" t="inlineStr"${bold ? ` s="${st.style(null, true)}"` : ""}><is><t${space}>${esc(text)}</t></is></c>`;
}

function displayLength(v, col) {
  if (v == null) return 0;
  if (col.type === "date") return 10;
  if (typeof v === "number") return col.type === "money" ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }).format(v).length + 2 : String(v).length;
  const s = Array.isArray(v) ? v.join(", ") : String(v);
  return Math.max(...s.split("\n").map((l) => l.length));
}

function sheetXml(sheet, st, first) {
  const cols = sheet.columns, rows = sheet.rows ?? [];
  const n = Math.max(1, cols.length);
  const lastCol = colName(n - 1), dataEnd = rows.length + 1;
  const widths = cols.map((c, i) => {
    let w = String(c.label ?? "").length + 2;
    for (const r of rows.slice(0, 2000)) w = Math.max(w, displayLength(r[i], c) + 1);
    if (sheet.totals) w = Math.max(w, displayLength(sheet.totals[i], c) + 1);
    return Math.min(60, Math.max(8, w)) + 0.7;
  });
  const out = [];
  out.push(`<row r="1">${cols.map((c, i) => cellXml(`${colName(i)}1`, c.label ?? "", { type: "text" }, st, true)).join("")}</row>`);
  rows.forEach((r, k) => {
    const cells = cols.map((c, i) => cellXml(`${colName(i)}${k + 2}`, r[i], c, st, false)).join("");
    out.push(`<row r="${k + 2}">${cells}</row>`);
  });
  if (sheet.totals) {
    const rn = rows.length + 2;
    out.push(`<row r="${rn}">${cols.map((c, i) => cellXml(`${colName(i)}${rn}`, sheet.totals[i], c, st, true)).join("")}</row>`);
  }
  const lastRow = rows.length + 1 + (sheet.totals ? 1 : 0);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<dimension ref="A1:${lastCol}${lastRow}"/>`
    + `<sheetViews><sheetView workbookViewId="0"${first ? ' tabSelected="1"' : ""}><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>`
    + `<sheetFormatPr defaultRowHeight="15"/>`
    + `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w.toFixed(1)}" customWidth="1"/>`).join("")}</cols>`
    + `<sheetData>${out.join("")}</sheetData>`
    + (rows.length ? `<autoFilter ref="A1:${lastCol}${dataEnd}"/>` : "")
    + `</worksheet>`;
}

/** Excel's sheet-name rules: 1-31 characters, none of []:*?/\, not starting or ending with an apostrophe, unique. */
function sheetNames(sheets) {
  const used = new Set();
  return sheets.map((s, i) => {
    let base = String(s.name ?? "").replace(/[[\]:*?/\\\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/^'+|'+$/g, "") || `Sheet${i + 1}`;
    base = base.slice(0, 31);
    let name = base, k = 2;
    while (used.has(name.toLowerCase())) { const suf = ` (${k++})`; name = base.slice(0, 31 - suf.length) + suf; }
    used.add(name.toLowerCase());
    return name;
  });
}

export function buildXlsx(sheets, { deflate } = {}) {
  if (!Array.isArray(sheets) || !sheets.length) throw new Error("A workbook needs at least one sheet");
  const st = styles();
  const names = sheetNames(sheets);
  const sheetParts = sheets.map((s, i) => sheetXml(s, st, i === 0));
  const defined = sheets.map((s, i) => (s.rows?.length ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${esc(names[i].replace(/'/g, "''"))}'!$A$1:$${colName(Math.max(1, s.columns.length) - 1)}$${s.rows.length + 1}</definedName>` : "")).join("");
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<workbookPr/><bookViews><workbookView activeTab="0"/></bookViews>`
    + `<sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>`
    + (defined ? `<definedNames>${defined}</definedNames>` : "")
    + `</workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
    + `<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
    + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
    + names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")
    + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
  const files = [
    { name: "[Content_Types].xml", data: enc.encode(types) },
    { name: "_rels/.rels", data: enc.encode(rootRels) },
    { name: "xl/workbook.xml", data: enc.encode(workbook) },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode(wbRels) },
    ...sheetParts.map((x, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(x) })),
    { name: "xl/styles.xml", data: enc.encode(st.xml()) }, // last: every sheet has registered its styles by now
  ];
  return zip(files, deflate);
}

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
