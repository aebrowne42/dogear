// Shared helpers for the EHR parsers.
import { HttpError } from "../schemas.js";

export const bad = (msg) => new HttpError(422, msg);

/** HL7/CDA/X12 timestamp (YYYY[MM[DD[HH[MM[SS[.S]]]]]][+-ZZZZ]) -> ISO-8601 style; unrecognised input is returned as-is. */
export function hl7Date(s) {
  if (typeof s !== "string") return s;
  const m = /^(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\.\d+)?([+-]\d{4})?$/.exec(s.trim());
  if (!m) return s;
  const [, y, mo, d, h, mi, sec, frac, tz] = m;
  let out = y;
  if (mo) out += `-${mo}`;
  if (d) out += `-${d}`;
  if (h) out += `T${h}`;
  if (mi) out += `:${mi}`;
  if (sec) out += `:${sec}${frac ?? ""}`;
  if (tz && h) out += `${tz.slice(0, 3)}:${tz.slice(3)}`;
  return out;
}

const isEmpty = (v) =>
  v == null || v === "" || (Array.isArray(v) && v.length === 0) ||
  (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);

/** Recursively drop null / empty-string / empty-array / empty-object values. */
export function compact(v) {
  if (Array.isArray(v)) return v.map(compact).filter((x) => !isEmpty(x));
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const c = compact(x);
      if (!isEmpty(c)) out[k] = c;
    }
    return out;
  }
  return v;
}
