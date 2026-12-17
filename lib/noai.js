// Documents kept away from AI, and documents still waiting for it.
//
//   no_ai    the account asked that no model ever gets this document: not when it is added, and not later through a
//            summary, a question, search by meaning, "read again" or a type suggestion. Its text (the PDF's own, or what OCR
//            on this server read) is kept and searched like any other; values are typed in by hand. Every road to a model
//            checks the mark, and lib/llm.js refuses model calls made while such a document is being added (noModel).
//   unread   the model couldn't be reached (or failed), so the document was saved with its original and its text but no
//            values: {since, last, why, retry, offline, attempts, wanted}. lib/retry.js reads it once the model answers.
//
// Both have the classification method "none" until a model has read them: their values, if any, were typed by a person.
import { HttpError, isMapNode, baseType } from "./schemas.js";
import { computeCore, getPath } from "./core.js";

export const TEXT_ONLY = "text-only"; // schemas/text-only.json
export const NO_AI_MESSAGE = "This document is kept away from AI. Allow AI for it first (open the document › Allow AI).";

export const aiAllowed = (rec) => rec?.no_ai !== true;
export function assertAiAllowed(rec) {
  if (!aiAllowed(rec)) throw new HttpError(409, NO_AI_MESSAGE, "no_ai");
}

/** A document of this type with nothing filled in: null for values, [] for lists, {} for free-form maps. */
export function blankData(schema) {
  const walk = (node) => {
    if (node?.const !== undefined) return node.const;
    if (isMapNode(node)) return {};
    const t = baseType(node);
    if (t === "array") return [];
    if (t === "object") return Object.fromEntries(Object.entries(node.properties ?? {}).map(([k, v]) => [k, walk(v)]));
    return null;
  };
  return walk(schema);
}

/** Put the common values (sender, date, total…) where this type keeps them, into fields that are still empty. */
export function carryCore(def, data, core) {
  for (const [k, path] of Object.entries(def.core ?? {})) {
    if (k === "kind" || typeof path !== "string" || core?.[k] == null || getPath(data, path) != null) continue;
    const segs = path.split("."), last = segs.pop();
    let o = data;
    for (const s of segs) o = o && typeof o === "object" ? (o[s] ??= {}) : null;
    if (o && typeof o === "object" && !Array.isArray(o)) o[last] = core[k];
  }
  return data;
}

/** The record fields of a document of type `def` whose values no model read. */
export function blankFields(def, { rev, core = null } = {}) {
  const data = carryCore(def, blankData(def.schema), core);
  if (def.schema.properties?.document_type) data.document_type = def.schema.properties.document_type.const ?? def.id;
  return {
    schema_id: def.id, schema_name: def.name, ...(rev ? { schema_rev: rev } : {}), auto_detected: false,
    classification: { method: "none", type: def.id }, needs_review: false, review_reasons: [],
    validation: { errors: [], warnings: [] }, core: computeCore(def, data),
    grounding: { status: "unavailable", fields: {}, attempted: 0, found: 0, missing: [], reason: "No model read this document, so there are no values to point at on the page" },
    data,
  };
}
