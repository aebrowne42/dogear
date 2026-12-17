// Validates extracted data against the schema as authored (required fields, types, enums, ranges, formats),
// because the model only sees a relaxed version of it. Errors = the data is structurally wrong or incomplete;
// warnings = it parsed but looks suspicious (bad format, out of range).
import { baseType, isMapNode } from "./schemas.js";

export const isoDate = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
};
const FORMATS = {
  date: isoDate,
  "date-time": (s) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !Number.isNaN(Date.parse(s)),
  email: (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s),
};

const typeOk = (t, v) =>
  t === "string" ? typeof v === "string"
  : t === "number" ? typeof v === "number" && Number.isFinite(v)
  : t === "integer" ? Number.isInteger(v)
  : t === "boolean" ? typeof v === "boolean"
  : t === "array" ? Array.isArray(v)
  : t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v)
  : true;

export function validate(schema, data) {
  const errors = [], warnings = [];
  const err = (path, message) => errors.push({ path, message });
  const warn = (path, message) => warnings.push({ path, message });

  function walk(node, v, path) {
    const t = baseType(node);
    if (!typeOk(t, v)) return err(path, `expected ${t}, got ${Array.isArray(v) ? "array" : typeof v}`);
    if (Array.isArray(node.enum) && !node.enum.includes(v)) err(path, `"${v}" is not one of: ${node.enum.join(", ")}`);
    if (typeof v === "number") {
      if (node.minimum !== undefined && v < node.minimum) warn(path, `${v} is below the minimum ${node.minimum}`);
      if (node.maximum !== undefined && v > node.maximum) warn(path, `${v} is above the maximum ${node.maximum}`);
    } else if (typeof v === "string") {
      if (node.minLength !== undefined && v.length < node.minLength) warn(path, `shorter than ${node.minLength} characters`);
      if (node.maxLength !== undefined && v.length > node.maxLength) warn(path, `longer than ${node.maxLength} characters`);
      if (node.pattern) {
        let re = null;
        try { re = new RegExp(node.pattern); } catch { /* bad pattern in a custom schema: ignore */ }
        if (re && !re.test(v)) warn(path, `"${v}" does not match the expected pattern`);
      }
      if (node.format && FORMATS[node.format] && !FORMATS[node.format](v)) warn(path, `"${v}" is not a valid ${node.format}`);
    } else if (Array.isArray(v)) {
      if (node.items) v.forEach((x, i) => { if (x !== null) walk(node.items, x, `${path}[${i}]`); });
    } else if (v && typeof v === "object") {
      if (isMapNode(node)) {
        for (const [k, x] of Object.entries(v)) if (x !== null) walk(node.additionalProperties, x, `${path}.${k}`);
      } else {
        for (const k of node.required ?? []) {
          if (v[k] === null || v[k] === undefined || v[k] === "") err(`${path}.${k}`, "required value is missing");
        }
        for (const [k, sub] of Object.entries(node.properties ?? {})) if (v[k] != null) walk(sub, v[k], `${path}.${k}`);
      }
    }
  }
  walk(schema, data, "$");
  const trim = (list) => list.map((e) => ({ ...e, path: e.path.replace(/^\$\.?/, "") }));
  return { errors: trim(errors), warnings: trim(warnings) };
}
