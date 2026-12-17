// The visual schema builder's field model, and conversion to and from JSON Schema. Shared: the browser imports it for the
// Schemas page, and the server imports it to turn AI-suggested fields into a schema. No DOM, no Node APIs.
//
// A field: { key, type, description, required, choices?, item?, fields?, nullable?, extra?, itemExtra? }
//   type: text | number | integer | date | boolean   (single values; text may have `choices`)
//         list  (several values of type `item`)      table (rows; each row has `fields`)
//         group (one object with `fields`)            map   (free-form label -> value pairs of type `item`)
//         raw   (any JSON Schema node the builder can't show, e.g. an array of arrays; kept verbatim in `raw`)
// Anything in the JSON Schema that the builder has no control for (pattern, minimum, const, ...) is kept in `extra` /
// `itemExtra` and written back unchanged, so opening a schema in the builder and saving it never loses rules.

export const PRIMITIVE_TYPES = ["text", "number", "integer", "date", "boolean"];
export const FIELD_TYPES = [...PRIMITIVE_TYPES, "list", "table", "group", "map", "raw"];
export const TYPE_LABELS = {
  text: "Text", number: "Number", integer: "Whole number", date: "Date", boolean: "Yes / no",
  list: "List of values", table: "Table (rows)", group: "Group of fields", map: "Other details (label → value)", raw: "Advanced (JSON)",
};

const JSON_TYPE = { text: "string", date: "string", number: "number", integer: "integer", boolean: "boolean" };
const baseType = (n) => (Array.isArray(n?.type) ? n.type.find((t) => t !== "null") : n?.type);
const isNullable = (n) => Array.isArray(n?.type) && n.type.includes("null");
const omit = (o, keys) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !keys.includes(k)));
const nonEmpty = (o) => (o && Object.keys(o).length ? o : undefined);

/** "Account number (last 4)" -> "account_number_last_4" */
export function slugKey(label) {
  const k = String(label ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
  return /^[0-9]/.test(k) ? `f_${k}` : k;
}
export const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// ------------------------------------------------------------------ fields -> JSON Schema
function primitiveNode(type, extra) {
  const node = { ...(extra ?? {}), type: JSON_TYPE[type] ?? "string" };
  if (type === "date") node.format = "date";
  return node;
}

function fieldNode(f) {
  if (f.type === "raw") return structuredClone(f.raw ?? { type: "string" });
  let node;
  switch (f.type) {
    case "list": node = { type: "array", items: primitiveNode(f.item ?? "text", f.itemExtra) }; break;
    case "map": node = { type: "object", additionalProperties: primitiveNode(f.item ?? "text", f.itemExtra) }; break;
    case "table": node = { type: "array", items: { ...(f.itemExtra ?? {}), ...fieldsToSchema(f.fields ?? []) } }; break;
    case "group": node = fieldsToSchema(f.fields ?? []); break;
    default: node = primitiveNode(f.type);
  }
  node = { ...(f.extra ?? {}), ...node };
  if (f.type === "text" && f.choices?.length) node.enum = [...f.choices];
  if (f.nullable) node.type = [node.type, "null"];
  if (f.description?.trim()) node.description = f.description.trim();
  return node;
}

/** Field list -> a JSON Schema object node. `extra` = keywords to keep on the object itself. */
export function fieldsToSchema(fields, extra) {
  const properties = {}, required = [];
  for (const f of fields) {
    properties[f.key] = fieldNode(f);
    if (f.required) required.push(f.key);
  }
  return { ...(extra ?? {}), type: "object", properties, ...(required.length ? { required } : {}) };
}

// ------------------------------------------------------------------ JSON Schema -> fields
class Unrepresentable extends Error {}

function primitiveOf(node) {
  const t = baseType(node);
  if (t === "string") return node.format === "date" ? "date" : "text";
  if (t === "number" || t === "integer" || t === "boolean") return t;
  return null;
}
const primitiveExtra = (node) => nonEmpty(omit(node, ["type", ...(node.format === "date" ? ["format"] : [])]));

function nodeToField(key, node, required) {
  if (!node || typeof node !== "object") throw new Unrepresentable(key);
  const t = baseType(node);
  const f = { key, type: null, description: node.description ?? "", required: !!required };
  if (isNullable(node)) f.nullable = true;
  const consumed = ["type", "description"];
  const prim = primitiveOf(node);
  if (prim) {
    f.type = prim;
    if (prim === "date") consumed.push("format");
    if (prim === "text" && Array.isArray(node.enum) && node.enum.every((x) => typeof x === "string")) { f.choices = [...node.enum]; consumed.push("enum"); }
  } else if (t === "array") {
    const items = node.items ?? {}, ip = primitiveOf(items);
    consumed.push("items");
    if (ip) { f.type = "list"; f.item = ip; f.itemExtra = primitiveExtra(items); }
    else if (baseType(items) === "object" && !items.additionalProperties) {
      f.type = "table";
      const sub = schemaToFields(items, true);
      f.fields = sub.fields; f.itemExtra = sub.extra;
    } else throw new Unrepresentable(key);
  } else if (t === "object") {
    const ap = node.additionalProperties;
    if (!node.properties && ap && typeof ap === "object") {
      const ip = primitiveOf(ap);
      if (!ip) throw new Unrepresentable(key);
      f.type = "map"; f.item = ip; f.itemExtra = primitiveExtra(ap);
      consumed.push("additionalProperties");
    } else {
      f.type = "group";
      const sub = schemaToFields(node, true);
      f.fields = sub.fields;
      f.extra = nonEmpty(omit(sub.extra, ["description"])); // object-level keywords other than properties/required
      return withExtra(f, node, null);
    }
  } else throw new Unrepresentable(key);
  return withExtra(f, node, consumed);
}

function withExtra(f, node, consumed) {
  if (consumed) { const e = nonEmpty(omit(node, consumed)); if (e) f.extra = e; }
  if (!f.extra) delete f.extra;
  if (!f.itemExtra) delete f.itemExtra;
  return f;
}

/**
 * JSON Schema object -> {fields, extra}. Throws if some part can't be shown in the builder (an array of arrays, a map of
 * objects, ...); `tryFields` returns null instead.
 */
export function schemaToFields(schema, _nested = false) {
  if (baseType(schema) !== "object") throw new Unrepresentable("root");
  const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = Object.entries(schema.properties ?? {}).map(([k, v]) => {
    try { return nodeToField(k, v, req.has(k)); }
    catch (e) {
      if (!(e instanceof Unrepresentable) || !v || typeof v !== "object") throw e;
      return { key: k, type: "raw", description: v.description ?? "", required: req.has(k), raw: v }; // shown as JSON, saved verbatim
    }
  });
  const extra = nonEmpty(omit(schema, ["type", "properties", "required"]));
  return { fields, extra };
}
export function tryFields(schema) {
  try { return schemaToFields(schema); } catch (e) { if (e instanceof Unrepresentable) return null; throw e; }
}

// ------------------------------------------------------------------ checks and helpers for the builder
/** Problems with a field list, as readable strings (empty = fine). */
export function fieldProblems(fields, where = "") {
  const out = [], seen = new Set();
  if (!fields.length) out.push(`${where || "The schema"} needs at least one field`);
  for (const f of fields) {
    const name = `${where}${f.key || "(unnamed)"}`;
    if (!f.key) out.push(`A field${where ? ` in ${where.slice(0, -1)}` : ""} has no name`);
    else if (!KEY_RE.test(f.key)) out.push(`"${name}": names may use letters, digits and _ only`);
    if (f.key && seen.has(f.key)) out.push(`"${name}" is used twice`);
    seen.add(f.key);
    if (!FIELD_TYPES.includes(f.type)) out.push(`"${name}" has no type`);
    if (f.type === "table" || f.type === "group") out.push(...fieldProblems(f.fields ?? [], `${name}.`));
  }
  return out;
}

/** Dotted paths of every single-value field (descending into groups, not tables), for the dashboard mapping. */
export function scalarPaths(fields, prefix = "") {
  const out = [];
  for (const f of fields) {
    const p = prefix + f.key;
    if (PRIMITIVE_TYPES.includes(f.type)) out.push({ path: p, type: f.type, description: f.description });
    else if (f.type === "group") out.push(...scalarPaths(f.fields ?? [], `${p}.`));
  }
  return out;
}
