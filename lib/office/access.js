// .mdb / .accdb (Microsoft Access) -> text: every user table as a header row plus its first rows. Queries, forms,
// reports and macros are not read; linked tables are skipped (their data lives elsewhere). Reading is done by
// mdb-reader, a pure-JavaScript Jet/ACE reader, so nothing is executed and no Access install is needed.
import MDBReader from "mdb-reader";
import { HttpError } from "../schemas.js";
import { makeSink } from "./util.js";

const MAX_ROWS_PER_TABLE = 200;
const MAX_TABLES = 60;

const pad = (n) => String(n).padStart(2, "0");
function cell(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return "";
    const d = `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
    const t = `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`;
    return t === "00:00:00" ? d : `${d} ${t}`;
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `[binary ${v.length} bytes]`;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "object") return JSON.stringify(v); // e.g. attachment / multi-value fields
  return String(v).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/** @returns {{text:string, note:string}} */
export function accessToText(buf, { maxChars = 400_000 } = {}) {
  let db;
  try {
    db = new MDBReader(buf);
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/password|encrypt|decrypt/i.test(msg)) throw new HttpError(422, "This Access database is password-protected or encrypted; remove the password and upload it again");
    throw new HttpError(422, `Could not read this Access database (${msg})`);
  }
  const names = db.getTableNames();
  if (!names.length) throw new HttpError(422, "This Access database has no tables");
  const sink = makeSink(maxChars);
  let tables = 0, rowsRead = 0, empty = 0;
  const problems = [];
  for (const name of names.slice(0, MAX_TABLES)) {
    try {
      const t = db.getTable(name);
      if (t.rowCount === 0) { empty++; continue; } // a header row with nothing under it is noise for the model
      const cols = t.getColumnNames();
      const rows = t.getData({ rowLimit: MAX_ROWS_PER_TABLE });
      if (!sink.push(`## Table: ${name} (${t.rowCount} row${t.rowCount === 1 ? "" : "s"})`)) break;
      sink.push(cols.join(" | "));
      for (const r of rows) if (!sink.push(cols.map((c) => cell(r[c])).join(" | "))) break;
      if (t.rowCount > rows.length) sink.push(`[… ${t.rowCount - rows.length} more rows not read]`);
      sink.push("");
      tables++; rowsRead += rows.length;
    } catch (e) {
      problems.push(name);
      console.warn(`Access table "${name}" could not be read:`, e?.message ?? e);
    }
    if (sink.full) break;
  }
  if (!tables) throw new HttpError(422, empty && !problems.length ? "Every table in this Access database is empty" : "No table in this Access database could be read");
  const extra = [names.length > MAX_TABLES ? `only the first ${MAX_TABLES} of ${names.length} tables` : null, empty ? `${empty} empty table${empty === 1 ? "" : "s"} skipped` : null, problems.length ? `${problems.length} unreadable table${problems.length === 1 ? "" : "s"} skipped` : null].filter(Boolean);
  return {
    text: sink.toString().trim(),
    note: `Access database read as text (${tables} table${tables === 1 ? "" : "s"}, first ${MAX_ROWS_PER_TABLE} rows each, ${rowsRead} rows shown${extra.length ? `; ${extra.join("; ")}` : ""})`,
  };
}
