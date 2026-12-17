// Correcting what was read, by hand: the user's edited data replaces the extraction, and everything derived from it is
// recomputed exactly as after a model run (schema checks, arithmetic checks, the dashboard's core values, the review
// flag). The first reading is kept (`original_data`) so it can be restored, and every save is logged (`edits`).
//
// Highlights: for PDFs with a text layer, values are located on the page again (cheap), so an added line item gets one too.
// Otherwise (scans, photos: OCR would be slow) highlights are kept for the values that did not change.
import { validate } from "./validate.js";
import { runChecks } from "./checks.js";
import { computeCore } from "./core.js";
import { normalizeData } from "./normalize.js";
import { groundData } from "./ground.js";
import { prepareInput, reviewReasons } from "./extract.js";
import { readSource } from "./store.js";
import { HttpError } from "./schemas.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_LOG = 50;

/** Every leaf value by path, in the grounding's path style: "totals.total", "line_items[2].amount". */
export function leafMap(v, path = "", out = new Map()) {
  if (Array.isArray(v)) { v.forEach((x, i) => leafMap(x, `${path}[${i}]`, out)); if (!v.length && path) out.set(path, "[]"); return out; }
  if (v && typeof v === "object") { for (const [k, x] of Object.entries(v)) leafMap(x, path ? `${path}.${k}` : k, out); return out; }
  if (path) out.set(path, v === undefined ? null : v);
  return out;
}

/** Paths whose value differs (added, removed or changed). */
export function changedPaths(before, after) {
  const a = leafMap(before), b = leafMap(after), out = [];
  for (const [p, v] of b) if (!a.has(p) ? v != null : a.get(p) !== v) out.push(p);
  for (const [p, v] of a) if (!b.has(p) && v != null) out.push(p);
  return out;
}

/** Type or allowed-value errors the user introduced (a missing required value is allowed: it is shown, not refused). */
function typeErrors(v) {
  return v.errors.filter((e) => /^expected |is not one of/.test(e.message));
}

async function regroundText(rec, data) {
  if (rec.source?.mime !== "application/pdf") return null;
  try {
    const input = await prepareInput(await readSource(rec.id), "application/pdf", { first: 0 });
    if (!input.layout) return null;
    const g = groundData(data, input.layout);
    return g.status === "ok" ? { ...g, source: "text" } : null;
  } catch { return null; }
}

function carryGrounding(old, before, after) {
  if (old?.status !== "ok") return old;
  const a = leafMap(before), b = leafMap(after);
  const same = (p) => b.has(p) && a.get(p) === b.get(p);
  const fields = Object.fromEntries(Object.entries(old.fields ?? {}).filter(([p]) => same(p)));
  const missing = (old.missing ?? []).filter(same);
  return { ...old, fields, missing, found: Object.keys(fields).length, attempted: Object.keys(fields).length + missing.length };
}

/**
 * The patch to store for an edit: data, validation, core, grounding, review state, edit log, original reading.
 * @param def the record's schema definition; @param user who edited; @param opts.reviewed mark it reviewed too
 */
export async function editPatch(rec, input, def, user, { reviewed } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "The data must be a JSON object");
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_BYTES) throw new HttpError(413, "That is too much data for one document");
  if (rec.classification?.method === "parser") throw new HttpError(400, "Healthcare files are parsed exactly from the file and can't be edited");
  const data = structuredClone(input);
  normalizeData(def.schema, data);
  if (def.schema.properties?.document_type) data.document_type = def.schema.properties.document_type.const ?? def.id;

  const v = validate(def.schema, data);
  const bad = typeErrors(v);
  if (bad.length) throw new HttpError(400, `Some values have the wrong kind: ${bad.slice(0, 5).map((e) => `${e.path || "the document"} ${e.message}`).join("; ")}`);
  const changed = changedPaths(rec.data, data);
  if (!changed.length) throw new HttpError(400, "Nothing changed");

  const checkWarnings = runChecks(def, data).map((w) => ({ ...w, check: true }));
  const notes = (rec.validation?.warnings ?? []).filter((w) => !w.path && !w.check); // document-level notes ("only the first N characters...")
  const reasons = reviewReasons(rec.classification, v, checkWarnings, rec.reading);
  const grounding = (await regroundText(rec, data)) ?? carryGrounding(rec.grounding, rec.data, data);
  const entry = { at: new Date().toISOString(), by: user.username ?? user.id, changed: changed.slice(0, 40), count: changed.length };
  return {
    data, core: computeCore(def, data), grounding,
    validation: { errors: v.errors, warnings: [...v.warnings, ...checkWarnings, ...notes] },
    needs_review: reasons.length > 0, review_reasons: reasons,
    ...(reviewed === true ? { reviewed: true } : {}),
    // the first reading, kept once; a document no model has read has none to go back to
    ...(rec.classification?.method === "none" ? {} : { original_data: rec.original_data ?? rec.data }),
    ...(rec.unread ? { unread: { ...rec.unread, retry: false } } : {}), // filled in by hand: not read over without being asked
    edits: [...(rec.edits ?? []), entry].slice(-MAX_LOG),
  };
}

/** Back to what was first read (the edit log keeps a record of the revert). */
export async function revertPatch(rec, def, user) {
  if (!rec.original_data) throw new HttpError(400, "This document hasn't been edited");
  const p = await editPatch({ ...rec, original_data: undefined }, rec.original_data, def, user).catch((e) => {
    if (e.message === "Nothing changed") return null;
    throw e;
  });
  const entry = { at: new Date().toISOString(), by: user.username ?? user.id, reverted: true };
  return { ...(p ?? { data: rec.original_data }), original_data: undefined, edits: [...(rec.edits ?? []), entry].slice(-MAX_LOG) };
}
