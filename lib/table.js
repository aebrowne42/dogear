// CSV / TSV files read as tables instead of by the model.
//
// A model "reading" a 200-row CSV has to write every value back out as JSON: slow, billed per output token, and it can
// skip rows. A table needs none of that. The model is asked once, per column layout and document type, which column
// feeds which field (a small answer). The rows are then copied over here, exactly, with numbers, dates and yes/no values
// converted to the field's type. The column matching is saved for the account, so every later file with the same header
// is read with no model call at all, and auto-detected uploads skip classification too. People can correct the matching
// by hand (the document viewer), which is saved the same way.
//
// Only files that really are tables take this path (one header row, a consistent number of columns), and only for types
// that hold rows (a top-level list of objects). Anything else is read by the model as before.
import { createHash } from "node:crypto";
import { baseType, isMapNode, HttpError } from "./schemas.js";
import { normalizeDate } from "./normalize.js";
import { getPrefs, setPref } from "./prefs.js";

export const TABLE_MIMES = new Set(["text/csv", "text/tab-separated-values"]);
const DELIMITERS = [",", "\t", ";", "|"];
const MAX_COLUMNS = 500;
const SAMPLE_RECORDS = 60;
const PRIMITIVES = new Set(["string", "number", "integer", "boolean"]);

// ------------------------------------------------------------------ parsing

/** RFC 4180 records: quoted fields may hold the delimiter, doubled quotes and line breaks. Stops after `limit` records. */
export function parseRecords(text, delim, limit = Infinity) {
  const rows = [];
  let row = [], i = 0;
  const n = text.length;
  while (i < n) {
    let field;
    if (text[i] === '"') {
      let j = i + 1, parts = "";
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) { parts += text.slice(j); j = n; break; } // unterminated: take the rest
        parts += text.slice(j, q);
        if (text[q + 1] === '"') { parts += '"'; j = q + 2; continue; }
        j = q + 1;
        break;
      }
      // anything between the closing quote and the next delimiter is kept as printed (lenient, like spreadsheet apps)
      let k = j;
      while (k < n && text[k] !== delim && text[k] !== "\n" && text[k] !== "\r") k++;
      field = parts + text.slice(j, k);
      i = k;
    } else {
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== "\n" && text[k] !== "\r") k++;
      field = text.slice(i, k);
      i = k;
    }
    row.push(field);
    if (i >= n) break;
    if (text[i] === delim) { i++; if (i >= n) row.push(""); continue; }
    // end of line
    if (text[i] === "\r" && text[i + 1] === "\n") i++;
    i++;
    rows.push(row);
    row = [];
    if (rows.length >= limit) return rows;
  }
  if (row.length) rows.push(row);
  return rows;
}

const blank = (r) => r.every((c) => c.trim() === "");
const looksNumeric = (s) => /^[-+($€£]?\s*[\d.,]+\)?%?$/.test(s.trim());

function modeOf(xs) {
  const counts = new Map();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = null, n = 0;
  for (const [k, c] of counts) if (c > n || (c === n && k > best)) { best = k; n = c; }
  return { value: best, count: n };
}

/** The delimiter whose records agree best on a column count (ties: more columns). */
function detectDelimiter(text, mime) {
  const sample = text.slice(0, 65536);
  let best = null;
  for (const d of DELIMITERS) {
    const recs = parseRecords(sample, d, SAMPLE_RECORDS).filter((r) => !blank(r));
    if (recs.length < 2) continue;
    const { value: cols, count } = modeOf(recs.map((r) => r.length));
    if (cols < 2) continue;
    const score = count / recs.length + (mime === "text/tab-separated-values" && d === "\t" ? 0.5 : 0);
    if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) < 1e-9 && cols > best.cols)) best = { d, score, cols };
  }
  return best && best.score >= 0.6 ? best : null;
}

/** Unique, non-empty column names: blanks become "Column 3", repeats become "Amount (2)". */
function cleanHeader(cells) {
  const seen = new Map();
  return cells.map((c, i) => {
    let name = c.replace(/\s+/g, " ").trim() || `Column ${i + 1}`;
    const key = name.toLowerCase();
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) name = `${name} (${n})`;
    return name;
  });
}

/**
 * The file as a table, or null when it isn't one (a single column, no header row, rows of very different lengths).
 * @returns {{delimiter:string, header:string[], rows:string[][], preamble:string[], ragged:number, signature:string} | null}
 */
export function readTable(text, mime = "text/csv") {
  const det = detectDelimiter(text, mime);
  if (!det) return null;
  const records = parseRecords(text, det.d);
  const width = det.cols;
  if (width > MAX_COLUMNS) return null;
  // the header is the first full-width row that is mostly filled in and mostly words (a few export tools put title or
  // account lines above it; those are kept as the preamble)
  let h = -1;
  for (let i = 0; i < Math.min(records.length, 30); i++) {
    const r = records[i];
    if (r.length !== width) continue;
    const filled = r.filter((c) => c.trim()).length;
    if (filled < Math.ceil(width * 0.8)) continue;
    if (r.filter((c) => c.trim() && looksNumeric(c)).length > filled / 2) return null; // data with no header row
    h = i;
    break;
  }
  if (h < 0) return null;
  const header = cleanHeader(records[h]);
  const rows = [];
  let ragged = 0;
  for (const r of records.slice(h + 1)) {
    if (blank(r)) continue;
    if (r.length > width) {
      if (r.slice(width).some((c) => c.trim())) ragged++;
      rows.push(r.slice(0, width));
    } else {
      if (r.length < width) ragged++;
      rows.push(r.length < width ? [...r, ...Array(width - r.length).fill("")] : r);
    }
  }
  if (!rows.length || ragged > rows.length * 0.1) return null;
  const preamble = records.slice(0, h).filter((r) => !blank(r)).map((r) => r.filter((c) => c.trim()).join(" ").trim());
  return { delimiter: det.d, header, rows, preamble, ragged, signature: layoutSignature(header) };
}

/** Same columns (names and order, ignoring case and spacing) = same signature. */
export const layoutSignature = (header) =>
  createHash("sha256").update(JSON.stringify(header.map((c) => c.toLowerCase().replace(/\s+/g, " ").trim()))).digest("hex").slice(0, 16);

export const schemaHash = (schema) => createHash("sha256").update(JSON.stringify(schema)).digest("hex").slice(0, 16);

// ------------------------------------------------------------------ what a type can receive

/**
 * The fields a table can fill: `document` fields (one value per file, e.g. "meet_date" or "issuer.name") and, per
 * top-level list of objects, `rows` fields ("results[].athlete_name"). Nested objects are flattened with dots; lists
 * and key/value maps inside them are not column targets.
 */
export function tableTargets(schema) {
  const document = [], lists = {};
  const leaves = (node, prefix, out, depth) => {
    for (const [k, v] of Object.entries(node?.properties ?? {})) {
      const t = baseType(v), path = prefix ? `${prefix}.${k}` : k;
      if (PRIMITIVES.has(t)) { if (v.const === undefined) out.push({ path, type: t, node: v }); }
      else if (t === "object" && !isMapNode(v) && depth < 4) leaves(v, path, out, depth + 1);
    }
  };
  for (const [k, v] of Object.entries(schema?.properties ?? {})) {
    const t = baseType(v);
    if (k === "document_type") continue;
    if (t === "array" && baseType(v.items) === "object" && v.items.properties) {
      const fields = [];
      leaves(v.items, "", fields, 1);
      if (fields.length) lists[k] = { description: v.description ?? "", fields: fields.map((f) => ({ ...f, target: `${k}[].${f.path}`, list: k })) };
    } else if (PRIMITIVES.has(t)) {
      if (v.const === undefined) document.push({ path: k, type: t, node: v, target: k });
    } else if (t === "object" && !isMapNode(v)) {
      const fs = [];
      leaves(v, k, fs, 1);
      document.push(...fs.map((f) => ({ ...f, target: f.path })));
    }
  }
  return { document, lists };
}

/** Every target by name, with where it goes. */
function targetIndex(targets) {
  const m = new Map();
  for (const f of targets.document) m.set(f.target, { ...f, scope: "document" });
  for (const [list, l] of Object.entries(targets.lists)) for (const f of l.fields) m.set(f.target, { ...f, scope: "row", list });
  return m;
}

const TYPE_WORDS = { string: "text", number: "number", integer: "whole number", boolean: "yes/no" };
const typeWord = (f) => (f.node?.format === "date" ? "date" : f.node?.enum ? `one of: ${f.node.enum.filter((x) => x != null).join(", ")}` : TYPE_WORDS[f.type]);

/**
 * Check a column matching against the table and the type: unknown columns and fields dropped, each column used once,
 * row fields from one list only (the one most columns go to). Returns {fits, rows_into, columns}.
 */
export function cleanMapping(raw, header, targets) {
  const idx = targetIndex(targets), cols = new Set(header), used = new Set();
  let columns = [];
  for (const c of Array.isArray(raw?.columns) ? raw.columns : []) {
    if (!c || !cols.has(c.column) || used.has(c.column) || !idx.has(c.target)) continue;
    const t = idx.get(c.target);
    used.add(c.column);
    columns.push({ column: c.column, target: c.target, ...(c.negate === true && (t.type === "number" || t.type === "integer") ? { negate: true } : {}) });
  }
  const lists = modeOf(columns.map((c) => idx.get(c.target)).filter((t) => t.scope === "row").map((t) => t.list));
  const rowsInto = lists.count ? lists.value : null;
  columns = columns.filter((c) => { const t = idx.get(c.target); return t.scope === "document" || t.list === rowsInto; });
  return { fits: raw?.fits !== false && !!rowsInto, rows_into: rowsInto, columns };
}

// ------------------------------------------------------------------ asking the model (once per layout)

export const MAPPING_SYSTEM =
  "You match the columns of a spreadsheet (CSV) to the fields of a document type, so that the rows can be copied into it " +
  "exactly by a program. You only say which column goes where; you never copy values.";

const clip = (s, n = 40) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Per column: a few distinct sample values, and whether every row holds the same value. */
export function describeColumns(table, samples = 5) {
  return table.header.map((name, i) => {
    const vals = [];
    let first = null, same = true, filled = 0;
    for (const r of table.rows) {
      const v = r[i].trim();
      if (!v) continue;
      filled++;
      if (first === null) first = v; else if (v !== first) same = false;
      if (vals.length < samples && !vals.includes(v)) vals.push(v);
    }
    return { name, samples: vals.map((v) => clip(v)), filled, constant: filled === table.rows.length && same && table.rows.length > 1 };
  });
}

export function mappingPrompt(def, table, targets) {
  const fieldLine = (f, name) => `- ${name} (${typeWord(f)})${f.node?.description ? `: ${f.node.description}` : ""}`;
  const lines = [`Document type: ${def.name}${def.description ? ` (${def.description})` : ""}`, ""];
  if (targets.document.length) {
    lines.push("Fields for the file as a whole (one value per file). Use a column here only when it repeats the same value on every row:");
    for (const f of targets.document) lines.push(fieldLine(f, f.target));
    lines.push("");
  }
  for (const [list, l] of Object.entries(targets.lists)) {
    lines.push(`Fields for each row of the list "${list}"${l.description ? ` (${l.description})` : ""}:`);
    for (const f of l.fields) lines.push(fieldLine(f, f.target));
    lines.push("");
  }
  lines.push(`The spreadsheet has ${table.rows.length} rows. Its columns, with sample values:`);
  for (const c of describeColumns(table)) {
    lines.push(`- "${c.name}": ${c.samples.length ? c.samples.map((v) => JSON.stringify(v)).join(", ") : "(always empty)"}${c.constant ? "  [same on every row]" : ""}`);
  }
  if (table.preamble.length) lines.push("", `Lines above the header: ${table.preamble.slice(0, 5).map((p) => JSON.stringify(clip(p, 120))).join("; ")}`);
  lines.push("",
    "Rules:",
    "- One entry per column that clearly holds a field's value. Leave out columns that match no field.",
    "- Row fields must all come from ONE list: the list whose rows are what this spreadsheet's rows are.",
    "- Two columns may feed one field only when they hold the same thing split in two (e.g. Debit and Credit for one amount); the first one filled in on a row is used.",
    "- negate: true only to flip a number's sign (e.g. an unsigned Debit column for an amount where money out is negative). Otherwise false.",
    "- fits: false when the rows are not the kind of record any list of this type holds.");
  return lines.join("\n");
}

export function mappingSchema(header, targets) {
  const all = [...targets.document.map((f) => f.target), ...Object.values(targets.lists).flatMap((l) => l.fields.map((f) => f.target))];
  return {
    type: "object", additionalProperties: false, required: ["fits", "columns"],
    properties: {
      fits: { type: "boolean", description: "Whether the rows fit one of this type's lists" },
      columns: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["column", "target", "negate"],
          properties: { column: { type: "string", enum: header }, target: { type: "string", enum: all }, negate: { type: "boolean" } },
        },
      },
    },
  };
}

// ------------------------------------------------------------------ saved matchings (per account, in prefs)

const PREF_KEY = "table_mappings";
const MAX_SAVED = 300;
const canSave = (user) => user?.id && !user.system;

async function savedList(user) {
  if (!canSave(user)) return [];
  const v = (await getPrefs(user.id))[PREF_KEY];
  return Array.isArray(v) ? v : [];
}

/** The saved matching for this layout and type, if it still applies to the type as it is now. */
export async function savedMapping(user, schemaId, signature, def) {
  const e = (await savedList(user)).find((x) => x.schema_id === schemaId && x.signature === signature);
  if (!e) return null;
  if (e.schema_hash === schemaHash(def.schema)) return e;
  // The type was edited since. A matching the person made by hand is kept while every field it uses still exists;
  // one the model made is asked for again, so new fields get matched too.
  if (e.source !== "you") return null;
  const idx = targetIndex(tableTargets(def.schema));
  return e.columns.every((c) => idx.has(c.target)) ? e : null;
}

/** Most recently saved matching for this layout, whatever the type (for auto-detected uploads). */
export async function savedLayout(user, signature) {
  return (await savedList(user)).find((x) => x.signature === signature && x.fits) ?? null;
}

export async function saveMapping(user, entry) {
  if (!canSave(user)) return;
  const rest = (await savedList(user)).filter((x) => !(x.schema_id === entry.schema_id && x.signature === entry.signature));
  await setPref(user.id, PREF_KEY, [{ ...entry, saved: new Date().toISOString() }, ...rest].slice(0, MAX_SAVED));
}

export async function forgetMapping(user, schemaId, signature) {
  if (!canSave(user)) return;
  const list = await savedList(user);
  const rest = list.filter((x) => !(x.schema_id === schemaId && x.signature === signature));
  if (rest.length !== list.length) await setPref(user.id, PREF_KEY, rest.length ? rest : null);
}

// ------------------------------------------------------------------ copying the rows

const EMPTY = new Set(["", "-", "—", "–", "n/a", "na", "null", "none", "nil", "#n/a"]);
const isEmpty = (s) => EMPTY.has(s.trim().toLowerCase());

/** "$1,234.50", "(12.00)", "1.234,5 €", "12-", "+3", "45%" -> numbers; anything else NaN. */
export function parseNumber(raw) {
  let s = raw.trim().replace(/^[A-Z]{3}\s+|\s+[A-Z]{3}$/g, "").replace(/[\s $€£¥₹%]/g, "");
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/^[\d.,]+-$/.test(s)) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); } else if (s.startsWith("+")) s = s.slice(1);
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  else if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d+,\d+$/.test(s)) s = s.replace(",", ".");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return NaN;
  const n = Number(s);
  return neg ? -n : n;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
/** "Oct", "October", "Sept" -> 10 / 10 / 9; anything else undefined. */
const monthOf = (name) => { const k = name.toLowerCase(); return MONTHS[k.slice(0, 4)] ?? MONTHS[k.slice(0, 3)]; };
const pad2 = (n) => String(n).padStart(2, "0");
const year4 = (y) => (y.length === 2 ? (Number(y) < 70 ? 2000 : 1900) + Number(y) : Number(y));
const validYmd = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
const ymd = (y, m, d) => (validYmd(y, m, d) ? `${y}-${pad2(m)}-${pad2(d)}` : null);
const NUMERIC_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/;

/** Whether a column's 05/04/2026-style dates are day-first or month-first, judged from all its values; null = can't tell. */
export function dateOrder(values) {
  let dayFirst = false, monthFirst = false;
  for (const v of values) {
    const m = NUMERIC_DATE.exec(v.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) dayFirst = true;
    if (Number(m[2]) > 12) monthFirst = true;
  }
  return dayFirst && !monthFirst ? "dmy" : monthFirst && !dayFirst ? "mdy" : null;
}

/** A date written any common way -> YYYY-MM-DD; null when it can't be read for certain. */
export function toIsoDate(raw, order) {
  const s = raw.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T ])/.exec(s);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = NUMERIC_DATE.exec(s);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === b) return ymd(year4(m[3]), a, b);
    if (!order) return null;
    return order === "dmy" ? ymd(year4(m[3]), b, a) : ymd(year4(m[3]), a, b);
  }
  m = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([A-Za-z]{3,9})\.?,?[ -](\d{4})$/.exec(s); // 29 Oct 2016, 29-Oct-2016
  if (m && monthOf(m[2])) return ymd(Number(m[3]), monthOf(m[2]), Number(m[1]));
  m = /^([A-Za-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(s); // Oct 29, 2016
  if (m && monthOf(m[1])) return ymd(Number(m[3]), monthOf(m[1]), Number(m[2]));
  return null;
}

const TRUE = new Set(["true", "yes", "y", "1", "x", "✓", "t"]), FALSE = new Set(["false", "no", "n", "0", "f"]);

/** One cell -> the field's type. {value} when it reads cleanly (null for an empty cell), {bad: true} otherwise. */
function convert(f, raw, { negate = false, order = null } = {}) {
  if (raw == null || isEmpty(raw)) return { value: null };
  const s = raw.trim();
  if (f.type === "number" || f.type === "integer") {
    let n = parseNumber(s);
    if (!Number.isFinite(n) || (f.type === "integer" && !Number.isInteger(n))) return { bad: true };
    if (negate) n = -n;
    return { value: n === 0 ? 0 : n };
  }
  if (f.type === "boolean") {
    const k = s.toLowerCase();
    return TRUE.has(k) ? { value: true } : FALSE.has(k) ? { value: false } : { bad: true };
  }
  if (f.node?.format === "date") {
    const d = toIsoDate(s, order);
    return d ? { value: d } : { value: normalizeDate(s), unsure: true }; // kept as printed; the validator flags it
  }
  if (Array.isArray(f.node?.enum)) {
    const hit = f.node.enum.find((e) => typeof e === "string" && e.toLowerCase() === s.toLowerCase());
    return { value: hit ?? s };
  }
  return { value: s };
}

/** An empty instance of a schema node: objects with every field, null values, empty lists and maps. */
export function skeleton(node) {
  const t = baseType(node);
  if (isMapNode(node)) return {};
  if (t === "object") return Object.fromEntries(Object.entries(node.properties ?? {}).map(([k, v]) => [k, skeleton(v)]));
  if (t === "array") return [];
  return node?.const !== undefined ? node.const : null;
}

function setPath(obj, path, value) {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = value;
}

const quoteList = (xs) => xs.map((x) => `"${clip(x, 24)}"`).join(", ");
const KIND_WORDS = { number: "numbers", integer: "whole numbers", boolean: "yes/no values" };

/**
 * Fill the type from the table with a matching. Returns {data, warnings, info}: warnings are for values that could not be
 * converted (left empty, never guessed) and for file-level fields whose column changes between rows.
 */
export function applyMapping(def, table, mapping) {
  const targets = tableTargets(def.schema), idx = targetIndex(targets);
  const col = new Map(table.header.map((c, i) => [c, i]));
  const data = skeleton(def.schema);
  const warnings = [];
  const byTarget = new Map();
  for (const c of mapping.columns) {
    if (!col.has(c.column) || !idx.has(c.target)) continue;
    if (!byTarget.has(c.target)) byTarget.set(c.target, []);
    byTarget.get(c.target).push({ i: col.get(c.column), negate: !!c.negate, column: c.column });
  }
  const orders = new Map(); // column index -> date order, worked out once per date column
  const orderOf = (i) => {
    if (!orders.has(i)) orders.set(i, dateOrder(table.rows.map((r) => r[i])));
    return orders.get(i);
  };
  const problems = new Map(); // target -> {bad, unsure, samples, filled}
  const note = (target, kind, raw) => {
    const p = problems.get(target) ?? { bad: 0, unsure: 0, samples: [] };
    p[kind]++;
    if (p.samples.length < 3 && !p.samples.includes(raw.trim())) p.samples.push(raw.trim());
    problems.set(target, p);
  };
  const cell = (target, row) => {
    const f = idx.get(target);
    for (const src of byTarget.get(target)) {
      const raw = row[src.i];
      if (raw == null || isEmpty(raw)) continue;
      const r = convert(f, raw, { negate: src.negate, order: f.node?.format === "date" ? orderOf(src.i) : null });
      if (r.bad) { note(target, "bad", raw); return null; }
      if (r.unsure) note(target, "unsure", raw);
      return r.value;
    }
    return null;
  };

  // file-level fields: the column's value (the same on every row, or the first one with a note)
  for (const [target, srcs] of byTarget) {
    const f = idx.get(target);
    if (f.scope !== "document") continue;
    const seen = new Set();
    let value = null;
    for (const row of table.rows) {
      const v = cell(target, row);
      if (v == null) continue;
      if (value == null) value = v;
      seen.add(JSON.stringify(v));
    }
    setPath(data, f.path, value);
    if (seen.size > 1) warnings.push({ path: f.path, message: `"${srcs[0].column}" is not the same on every row (${seen.size} different values); the first one was used` });
  }

  // rows
  const list = mapping.rows_into;
  const rowTargets = [...byTarget.keys()].filter((t) => idx.get(t).scope === "row" && idx.get(t).list === list);
  const itemNode = def.schema.properties[list].items;
  const extraKey = Object.entries(itemNode.properties ?? {}).find(([, v]) => isMapNode(v) && baseType(v.additionalProperties) === "string")?.[0];
  const docExtraKey = Object.entries(def.schema.properties ?? {}).find(([, v]) => isMapNode(v) && baseType(v.additionalProperties) === "string")?.[0];
  const mappedCols = new Set(mapping.columns.map((c) => c.column));
  const unmapped = table.header.map((c, i) => ({ c, i })).filter(({ c }) => !mappedCols.has(c));
  const described = new Map(describeColumns(table, 1).map((d) => [d.name, d]));
  const keptForFile = docExtraKey ? unmapped.filter(({ c }) => described.get(c).constant) : [];
  const keptPerRow = extraKey ? unmapped.filter(({ c }) => !keptForFile.some((k) => k.c === c)) : [];
  for (const { c, i } of keptForFile) data[docExtraKey][c] = table.rows[0][i].trim();

  const rows = [];
  for (const r of table.rows) {
    const item = skeleton(itemNode);
    for (const t of rowTargets) setPath(item, idx.get(t).path, cell(t, r));
    for (const { c, i } of keptPerRow) if (!isEmpty(r[i] ?? "")) item[extraKey][c] = r[i].trim();
    rows.push(item);
  }
  data[list] = rows;

  for (const [target, p] of problems) {
    const f = idx.get(target), path = f.scope === "row" ? target : f.path;
    if (p.bad) {
      warnings.push({ path, message: `${p.bad} value${p.bad === 1 ? "" : "s"} could not be read as ${KIND_WORDS[f.type] ?? f.type} and ${p.bad === 1 ? "was" : "were"} left empty (e.g. ${quoteList(p.samples)}).${f.type === "integer" || f.type === "number" ? " To keep them, make this field text." : ""}` });
    }
    if (p.unsure) warnings.push({ path, message: `${p.unsure} date${p.unsure === 1 ? "" : "s"} could be read either day-first or month-first and ${p.unsure === 1 ? "was" : "were"} left as printed (e.g. ${quoteList(p.samples)})` });
  }
  if (table.ragged) warnings.push({ path: list, message: `${table.ragged} row${table.ragged === 1 ? " has" : "s have"} a different number of columns than the header; check ${table.ragged === 1 ? "it" : "them"} against the original` });

  return {
    data, warnings,
    info: {
      rows: rows.length, columns: table.header.length, rows_into: list,
      unused_columns: unmapped.filter(({ c }) => !keptForFile.some((k) => k.c === c) && !keptPerRow.some((k) => k.c === c)).map(({ c }) => c),
      kept_columns: [...keptForFile, ...keptPerRow].map(({ c }) => c),
    },
  };
}

/** For the viewer and the matching editor: every field a column can go to, labelled. */
export function targetChoices(schema) {
  const t = tableTargets(schema);
  return [
    ...t.document.map((f) => ({ target: f.target, scope: "document", type: f.type, format: f.node?.format ?? null, description: f.node?.description ?? "" })),
    ...Object.entries(t.lists).flatMap(([list, l]) => l.fields.map((f) => ({ target: f.target, scope: "row", list, type: f.type, format: f.node?.format ?? null, description: f.node?.description ?? "" }))),
  ];
}

/** Whether a type can take rows at all. */
export const takesRows = (def) => def.id !== "generic" && Object.keys(tableTargets(def.schema).lists).length > 0;

/** Throws a 400 unless `columns` is a usable hand-made matching for this table and type. */
export function checkHandMapping(columns, header, def) {
  if (!Array.isArray(columns) || columns.length > MAX_COLUMNS) throw new HttpError(400, "columns must be a list of {column, target, negate}");
  for (const c of columns) {
    if (!c || typeof c.column !== "string" || typeof c.target !== "string") throw new HttpError(400, "Each column needs a column name and a target field");
  }
  const clean = cleanMapping({ fits: true, columns }, header, tableTargets(def.schema));
  if (clean.columns.length !== columns.length) throw new HttpError(400, "Some columns or fields don't exist, a column is used twice, or row fields come from more than one list");
  if (!clean.rows_into) throw new HttpError(400, "Match at least one column to a row field");
  return clean;
}
