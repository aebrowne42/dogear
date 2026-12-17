// Keeping documents in step with their type. A type is never finished: a suggested one gets a field renamed, a mapping
// fixed, a column added. None of that may strand what was already read.
//
//   recheckType()   after a type is saved, every document of that type is brought in line with it, with no model call:
//                   renamed fields are moved (so the values follow the name), values whose field changed kind are
//                   converted where that is unambiguous ("12.50" -> 12.5), and everything derived is made again as
//                   after a reading: schema checks, arithmetic checks, the dashboard's values, the review flag, the
//                   type's name. Without this a corrected dashboard mapping only took effect on documents read later.
//   schemaRev()     a fingerprint of what a reading depends on (fields, instructions, windowing). Stored with each
//                   reading, so a type can say "12 documents were read with an older version" and offer to read those
//                   again (a model call each; lib/jobs.js). Renames and mapping changes alone don't make a document old.
//   typeUsage()     how a type is doing on the documents read with it: how often each field is filled, required fields
//                   that are often missing, and labels that keep turning up in "extensions" (candidates for a field).
import { validate } from "./validate.js";
import { runChecks } from "./checks.js";
import { computeCore } from "./core.js";
import { normalizeData, normalizeDate } from "./normalize.js";
import { reviewReasons } from "./extract.js";
import { baseType, isMapNode, schemaRev } from "./schemas.js";
import { listResults, readRecordsShared, updateResult } from "./store.js";
import { parseNumber } from "./table.js";
import { isoDate } from "./validate.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ------------------------------------------------------------------ renames
// A rename is {from: [...segments], to: [...segments]} for a field (at the top, or inside groups; `from` may also be a
// label inside a free-form map, e.g. ["extensions", "Meter No."]), or {table: [...segments], from: "column", to: "column"}.
const SEG = (x) => typeof x === "string" && x.length > 0 && x.length <= 200 && !(x in Object.prototype);
export function cleanRenames(input) {
  const out = [];
  for (const r of Array.isArray(input) ? input.slice(0, 200) : []) {
    if (!isObj(r)) continue;
    if (Array.isArray(r.table) && r.table.length && r.table.length <= 6 && r.table.every(SEG) && SEG(r.from) && SEG(r.to) && r.from !== r.to) out.push({ table: r.table, from: r.from, to: r.to });
    else if (Array.isArray(r.from) && Array.isArray(r.to) && r.from.length && r.to.length && r.from.length <= 6 && r.to.length <= 6 && r.from.every(SEG) && r.to.every(SEG) && r.from.join("\0") !== r.to.join("\0")) out.push({ from: r.from, to: r.to });
  }
  return out;
}
const at = (obj, segs) => segs.reduce((o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined), obj);
const empty = (v) => v == null || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);

/** Move values along the renames, in place. A value is never moved onto one that is already there. Returns how many moved. */
export function applyRenames(data, renames) {
  if (!isObj(data)) return 0;
  let moved = 0;
  for (const r of renames) {
    if (r.table) {
      const rows = at(data, r.table);
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!isObj(row) || !Object.hasOwn(row, r.from)) continue;
        if (empty(row[r.to])) { row[r.to] = row[r.from]; moved++; }
        delete row[r.from];
      }
      continue;
    }
    const parent = at(data, r.from.slice(0, -1)), key = r.from[r.from.length - 1];
    if (!isObj(parent) || !Object.hasOwn(parent, key)) continue;
    let target = data;
    for (const k of r.to.slice(0, -1)) { if (!isObj(target[k])) { if (target[k] != null) { target = null; break; } target[k] = {}; } target = target[k]; }
    if (!target) continue; // something that isn't a group is in the way: left where it is
    const last = r.to[r.to.length - 1];
    if (empty(target[last])) { target[last] = parent[key]; moved++; }
    delete parent[key];
  }
  return moved;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The same renames applied to a path as the page writes it ("totals.total", "line_items[2].amount"). */
export function renamePath(path, renames) {
  let p = String(path ?? "");
  for (const r of renames) {
    if (r.table) p = p.replace(new RegExp(`^(${esc(r.table.join("."))}\\[\\d+\\]\\.)${esc(r.from)}(?=$|[.\\[])`), `$1${r.to}`);
    else { const from = r.from.join("."); if (p === from || p.startsWith(`${from}.`) || p.startsWith(`${from}[`)) p = r.to.join(".") + p.slice(from.length); }
  }
  return p;
}

// ------------------------------------------------------------------ values whose field changed kind
const YES = /^(yes|y|true|1|x|✓)$/i, NO = /^(no|n|false|0)$/i;
function convert(node, v) {
  const t = baseType(node);
  if (v == null) return v;
  if ((t === "number" || t === "integer") && typeof v === "string") { const n = parseNumber(v); return Number.isFinite(n) && (t === "number" || Number.isInteger(n)) ? n : v; }
  if (t === "integer" && typeof v === "number" && !Number.isInteger(v) && Math.abs(v - Math.round(v)) < 1e-9) return Math.round(v);
  if (t === "string" && (typeof v === "number" || typeof v === "boolean")) return String(v);
  if (t === "string" && node.format === "date" && typeof v === "string") { const d = normalizeDate(v); return isoDate(d) ? d : v; }
  if (t === "boolean" && typeof v === "string") return YES.test(v.trim()) ? true : NO.test(v.trim()) ? false : v;
  if (t === "array" && !Array.isArray(v) && typeof v !== "object") return [convert(node.items ?? {}, v)]; // one value where a list is now expected
  return v;
}
/** Bring values to the kind their field now has, where that can only mean one thing. In place; returns how many changed. */
export function coerceToSchema(schema, data) {
  let n = 0;
  const walk = (node, v) => {
    if (!node || v == null) return v;
    const t = baseType(node);
    if (t === "object" && isObj(v)) {
      if (isMapNode(node)) { for (const k of Object.keys(v)) v[k] = walk(node.additionalProperties, v[k]); return v; }
      for (const [k, sub] of Object.entries(node.properties ?? {})) if (Object.hasOwn(v, k)) v[k] = walk(sub, v[k]);
      return v;
    }
    if (t === "array" && Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = walk(node.items, v[i]); return v; }
    const next = convert(node, v);
    if (next !== v) n++;
    return next;
  };
  walk(schema, data);
  return n;
}

// ------------------------------------------------------------------ after a type is saved
const GROUNDING_NOTE = /was not found in the document text|OCR did not find this value/;

/** One document brought in line with its type: the fields to store, or null when nothing changes. Pure. */
export function recheckRecord(rec, def, { renames = [], previousRev = null } = {}) {
  if (!isObj(rec.data) || rec.classification?.method === "parser") return null;
  const data = structuredClone(rec.data);
  const moved = applyRenames(data, renames);
  const converted = coerceToSchema(def.schema, data);
  normalizeData(def.schema, data);
  if (def.schema.properties?.document_type) data.document_type = def.schema.properties.document_type.const ?? def.id;
  const v = validate(def.schema, data);
  const checkWarnings = runChecks(def, data).map((w) => ({ ...w, check: true }));
  // kept from the reading: notes about the document as a whole, what copying a table's cells reported, and values the
  // page didn't show (their paths follow a rename)
  const kept = (rec.validation?.warnings ?? []).filter((w) => !w.check && (!w.path || w.table || w.parts || GROUNDING_NOTE.test(w.message ?? ""))).map((w) => (w.path ? { ...w, path: renamePath(w.path, renames) } : w));
  const reasons = reviewReasons(rec.classification, v, checkWarnings, rec.reading);
  const next = {
    data, core: computeCore(def, data), schema_name: def.name,
    validation: { errors: v.errors, warnings: [...v.warnings, ...checkWarnings, ...kept] },
    needs_review: reasons.length > 0, review_reasons: reasons,
    // a reading from before versions were kept was made with the type as it was until now
    schema_rev: rec.schema_rev ?? previousRev ?? schemaRev(def),
  };
  if (renames.length) {
    if (rec.grounding?.fields) next.grounding = { ...rec.grounding, fields: Object.fromEntries(Object.entries(rec.grounding.fields).map(([p, x]) => [renamePath(p, renames), x])), missing: (rec.grounding.missing ?? []).map((p) => renamePath(p, renames)) };
    if (isObj(rec.original_data)) { const o = structuredClone(rec.original_data); applyRenames(o, renames); next.original_data = o; } // "put back the original reading" still fits the type
  }
  const same = Object.entries(next).every(([k, x]) => JSON.stringify(x) === JSON.stringify(rec[k]));
  return same ? null : { patch: next, moved, converted };
}

/**
 * Bring every document of a type in line with it (see the top of this file). `previous`: the definition it replaces.
 * @returns {{documents, changed, moved, converted, stale, review}}  stale: read with an older version of the fields
 */
export async function recheckType(user, def, { previous = null, renames = [] } = {}) {
  const metas = (await listResults(user)).filter((m) => m.schema_id === def.id);
  const records = await readRecordsShared(metas);
  const rev = schemaRev(def), previousRev = previous ? schemaRev(previous) : null;
  const out = { documents: metas.length, changed: 0, moved: 0, converted: 0, stale: 0, review: 0 };
  let k = 0;
  for (const m of metas) {
    const rec = records[m.id];
    if (!rec) continue;
    const r = recheckRecord(rec, def, { renames, previousRev });
    let now = rec;
    if (r) {
      now = await updateResult(m.id, user, (cur) => (recheckRecord(cur, def, { renames, previousRev })?.patch ?? {})); // on the record as it is now, under its lock
      out.changed++; out.moved += r.moved; out.converted += r.converted;
    }
    if ((now.schema_rev ?? rev) !== rev && !["parser", "none"].includes(now.classification?.method)) out.stale++;
    if (now.needs_review && !now.reviewed) out.review++;
    if (++k % 25 === 0) await new Promise((res) => setImmediate(res));
  }
  return out;
}

// ------------------------------------------------------------------ how a type is doing
const kindOf = (values) => {
  const vs = values.filter((x) => x != null && x !== "");
  if (!vs.length) return "text";
  if (vs.every((x) => typeof x === "number" || (typeof x === "string" && /^[-+($€£]?\s*[\d.,]+\s*\)?%?$/.test(x.trim()) && Number.isFinite(parseNumber(x))))) return "number";
  if (vs.every((x) => typeof x === "string" && isoDate(normalizeDate(x)))) return "date";
  if (vs.every((x) => typeof x === "boolean" || (typeof x === "string" && (YES.test(x.trim()) || NO.test(x.trim())) && !/^[01]$/.test(x.trim())))) return "boolean";
  return "text";
};
const labelKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * @returns {{documents, stale, corrected, review, fields: Array<{path, filled, required}>, never: string[], often_missing: string[],
 *   extras: Array<{map, label, count, type, examples}>}}
 */
export async function typeUsage(user, def, { rev = schemaRev(def) } = {}) {
  // `rev`: the version documents are compared with. For a draft being edited that is the type as SAVED: unsaved
  // changes don't make every document "read with an older version".
  const metas = (await listResults(user)).filter((m) => m.schema_id === def.id);
  // how the type does at being READ: documents filled in by hand (kept away from AI, or still waiting for it) don't say
  const records = Object.values(await readRecordsShared(metas)).filter((r) => isObj(r.data) && r.classification?.method !== "none");
  const n = records.length;
  const fields = [], maps = [];
  const walk = (node, prefix) => {
    const req = new Set(node.required ?? []);
    for (const [k, sub] of Object.entries(node.properties ?? {})) {
      if (k === "document_type") continue;
      const path = [...prefix, k];
      if (isMapNode(sub)) { maps.push(path); continue; }
      if (baseType(sub) === "object") { walk(sub, path); continue; }
      fields.push({ segs: path, path: path.join("."), required: req.has(k), filled: 0 });
    }
  };
  walk(def.schema ?? {}, []);
  const extras = new Map(); // map path + label (case and punctuation folded) -> {map, labels, count, values}
  for (const r of records) {
    for (const f of fields) if (!empty(at(r.data, f.segs))) f.filled++;
    for (const mp of maps) {
      const obj = at(r.data, mp);
      if (!isObj(obj)) continue;
      for (const [label, v] of Object.entries(obj)) {
        if (empty(v) || typeof v === "object" || !labelKey(label)) continue;
        const key = `${mp.join(".")}\0${labelKey(label)}`;
        const e = extras.get(key) ?? { map: mp, labels: {}, count: 0, values: [] };
        e.labels[label] = (e.labels[label] ?? 0) + 1; e.count++;
        if (e.values.length < 40) e.values.push(v);
        extras.set(key, e);
      }
    }
  }
  const have = new Set(fields.map((f) => labelKey(f.segs[f.segs.length - 1])));
  return {
    documents: n,
    stale: records.filter((r) => (r.schema_rev ?? rev) !== rev && r.classification?.method !== "parser").length,
    corrected: records.filter((r) => r.original_data).length,
    review: records.filter((r) => r.needs_review && !r.reviewed).length,
    fields: fields.map(({ path, filled, required }) => ({ path, filled, required })),
    never: n >= 5 ? fields.filter((f) => !f.filled).map((f) => f.path) : [],
    often_missing: n >= 5 ? fields.filter((f) => f.required && f.filled / n < 0.7).map((f) => f.path) : [],
    // a label seen on at least 3 documents and a third of them, that isn't a field already: worth a field of its own
    extras: [...extras.values()].filter((e) => e.count >= 3 && e.count / n >= 0.34 && !have.has(labelKey(Object.keys(e.labels)[0])))
      .sort((a, b) => b.count - a.count).slice(0, 12)
      .map((e) => ({ map: e.map, labels: Object.keys(e.labels).sort((a, b) => e.labels[b] - e.labels[a]), count: e.count, type: kindOf(e.values), examples: [...new Set(e.values.map(String))].slice(0, 3) })),
  };
}
