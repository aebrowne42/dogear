// Tidies cosmetic slips in what the model returned, before it is validated, so they do not show up as errors.
// Only unambiguous repairs live here: if the model's value could mean two things it is left alone and the validator
// reports it. This never changes a value's meaning.
import { baseType, isMapNode } from "./schemas.js";

const pad2 = (n) => String(n).padStart(2, "0");

/**
 * Year-first dates with unpadded parts become ISO: "2026-5-4" / "2026/05/4" / "2026.5.04" -> "2026-05-04".
 * (The model reads "May 4" off a statement and writes the day as printed.) Anything else, including day-first or
 * month-first forms such as "05/04/2026" that are ambiguous, is returned unchanged.
 */
export function normalizeDate(s) {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s.trim());
  return m ? `${m[1]}-${pad2(m[2])}-${pad2(m[3])}` : s;
}

/**
 * Walk `data` alongside the schema it was extracted for and repair values in place. Returns `data`.
 * Currently: every `format: "date"` string.
 */
export function normalizeData(schema, data) {
  const walk = (node, v) => {
    if (!node || v == null) return v;
    const t = baseType(node);
    if (t === "string") return typeof v === "string" && node.format === "date" ? normalizeDate(v) : v;
    if (t === "array" && Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = walk(node.items, v[i]);
    } else if (t === "object" && typeof v === "object" && !Array.isArray(v)) {
      if (isMapNode(node)) {
        for (const k of Object.keys(v)) v[k] = walk(node.additionalProperties, v[k]);
      } else {
        for (const k of Object.keys(node.properties ?? {})) if (k in v) v[k] = walk(node.properties[k], v[k]);
      }
    }
    return v;
  };
  walk(schema, data);
  return data;
}
