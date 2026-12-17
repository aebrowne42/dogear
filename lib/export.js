// The library as an Excel workbook: an overview of every document, one sheet per document type with all of its fields,
// and one sheet per table inside the documents (e.g. every statement transaction), each row saying which document it
// came from. Money columns get the currency's format when the column has a single currency; otherwise the amount stays a
// plain number next to a Currency column, so nothing is shown in the wrong currency.
import { deflateRawSync } from "node:zlib";
import { buildXlsx } from "../public/xlsx.js";
import { payeeName } from "./trends.js";

const docDate = (m) => m.core?.date ?? m.core?.period_end ?? m.created.slice(0, 10);
const getPath = (obj, path) => {
  let v = obj;
  for (const k of path.split(".")) { if (v == null || typeof v !== "object" || Array.isArray(v)) return null; v = v[k]; }
  return v ?? null;
};
const cell = (v) => (v == null ? null : Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? JSON.stringify(x) : x)).join(", ") : typeof v === "object" ? JSON.stringify(v) : v);
const onlyCurrency = (docs) => {
  const c = new Set(docs.map((m) => m.core?.currency).filter(Boolean));
  return c.size === 1 ? [...c][0] : null;
};
const typeOf = (col, cur) => (col.type === "number" ? (col.money && cur ? "money" : "number") : col.type === "date" ? "date" : col.type === "boolean" ? "boolean" : "text");

/** "Type - Table" within Excel's 31 characters, shortening the type name before the table's name. */
function tableSheetName(type, table) {
  const full = `${type} - ${table}`;
  if (full.length <= 31) return full;
  const room = 31 - table.length - 3;
  return room >= 4 ? `${type.slice(0, room - 1)}… - ${table}` : table.slice(0, 31);
}

/** @param metas the documents to export (list metadata); @param records id -> full record; @param catalog from buildCatalog */
export function libraryWorkbook(metas, records, catalog) {
  const sheets = [];
  const docs = [...metas].sort((a, b) => (a.schema_name ?? "").localeCompare(b.schema_name ?? "") || docDate(b).localeCompare(docDate(a)));
  const cur = onlyCurrency(docs);
  sheets.push({
    name: "Documents",
    columns: [
      { label: "File", type: "text" }, { label: "Type", type: "text" }, { label: "Date", type: "date" }, { label: "From", type: "text" },
      { label: "Total", type: cur ? "money" : "number", currency: cur }, { label: "Ending balance", type: cur ? "money" : "number", currency: cur },
      { label: "Currency", type: "text" }, { label: "Due date", type: "date" }, { label: "Paid", type: "boolean" }, { label: "Tags", type: "text" },
      { label: "Added", type: "date" }, { label: "Needs review", type: "boolean" }, { label: "AI summary", type: "text" },
    ],
    rows: docs.map((m) => [m.filename, m.schema_name, docDate(m), m.core?.vendor, m.core?.total, m.core?.ending_balance, m.core?.currency,
      m.core?.due_date, m.core?.kind === "payable" ? !!m.paid : null, (m.tags ?? []).join(", "), m.created.slice(0, 10), !!(m.needs_review && !m.reviewed),
      m.summary ? `${m.summary.headline}${m.summary.summary ? ` — ${m.summary.summary}` : ""}` : null]),
  });

  for (const t of catalog.types) {
    const mine = docs.filter((m) => m.schema_id === t.id && records[m.id]);
    if (!mine.length) continue;
    const tcur = onlyCurrency(mine);
    const lead = [{ label: "File", type: "text" }, { label: "Date", type: "date" }, { label: "From", type: "text" }, { label: "Tags", type: "text" }];
    const cols = t.columns.filter((c) => mine.some((m) => getPath(records[m.id].data, c.path) != null)); // skip fields no document has
    sheets.push({
      name: t.name,
      columns: [...lead, ...cols.map((c) => ({ label: c.label, type: typeOf(c, tcur), currency: tcur }))],
      rows: mine.map((m) => [m.filename, docDate(m), m.core?.vendor, (m.tags ?? []).join(", "), ...cols.map((c) => cell(getPath(records[m.id].data, c.path)))]),
    });
    for (const tb of t.tables) {
      const rows = [];
      const payeeFrom = tb.columns.find((c) => c.path === "@payee")?.from;
      const tcols = tb.columns.filter((c) => !c.path.startsWith("@") && c.scope !== "document");
      for (const m of mine) {
        const items = getPath(records[m.id].data, tb.path);
        if (!Array.isArray(items)) continue;
        for (const it of items) {
          if (!it || typeof it !== "object") continue;
          rows.push([m.filename, docDate(m), m.core?.vendor, ...tcols.map((c) => cell(getPath(it, c.path))), ...(payeeFrom ? [typeof it[payeeFrom] === "string" ? payeeName(it[payeeFrom]) : null] : [])]);
        }
      }
      if (!rows.length) continue;
      sheets.push({
        name: tableSheetName(t.name, tb.label),
        columns: [{ label: "File", type: "text" }, { label: "Document date", type: "date" }, { label: "From", type: "text" },
          ...tcols.map((c) => ({ label: c.label, type: typeOf(c, tcur), currency: tcur })), ...(payeeFrom ? [{ label: "Payee (cleaned up)", type: "text" }] : [])],
        rows,
      });
    }
  }
  return Buffer.from(buildXlsx(sheets, { deflate: (b) => deflateRawSync(b) }));
}
