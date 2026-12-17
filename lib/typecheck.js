// What makes a document type sound. Types come from three places (the builder, hand-written JSON, and a model's
// suggestion) and all of them go through here before they are saved:
//
//   cleanDefinition()  refuses what can't work (a field name with a dot in it, an empty list of allowed values, a
//                      pattern that isn't one) with a message that says where, and quietly repairs what has one obvious
//                      repair (a `required` entry for a field that doesn't exist, a dashboard mapping to a field that
//                      was removed), reporting each repair in `notes`.
//   lintDefinition()   advice, never refusals: what this type will and won't do as it stands ("no due date is mapped,
//                      so there are no overdue alerts"), shown in the builder while the type is edited.
import { HttpError, baseType, isMapNode } from "./schemas.js";
import { moneyTableInSchema } from "./roles.js";

export const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KINDS = ["receipt", "payable", "statement", "document"];
export const LIMITS = { fields: 300, name: 80, description: 500, instructions: 6000, keywords: 50, keyword: 80, choices: 200 };
// which kind of field each dashboard slot takes
export const CORE_TYPES = {
  title: ["text"], vendor: ["text"], number: ["text", "integer"], date: ["date"], due_date: ["date"], period_start: ["date"], period_end: ["date"],
  total: ["number", "integer"], ending_balance: ["number", "integer"], currency: ["text"],
};
const CORE_LABEL = { title: "Title", vendor: "Vendor / issuer", number: "Document number", date: "Main date", due_date: "Due date", period_start: "Period start", period_end: "Period end", total: "Total amount", ending_balance: "Ending balance", currency: "Currency code" };

const bad = (m) => { throw new HttpError(400, m); };
const primitive = (node) => {
  const t = baseType(node);
  if (t === "string") return node.format === "date" ? "date" : "text";
  return ["number", "integer", "boolean"].includes(t) ? t : null;
};

/** Every single-value field by dotted path (into groups, not into tables or maps): path -> text|number|integer|date|boolean. */
export function scalarFields(schema, prefix = "", out = new Map()) {
  for (const [k, node] of Object.entries(schema?.properties ?? {})) {
    const p = prefix + k, prim = primitive(node);
    if (prim) out.set(p, prim);
    else if (baseType(node) === "object" && !isMapNode(node)) scalarFields(node, `${p}.`, out);
  }
  return out;
}

function checkNode(node, path, count) {
  const t = baseType(node), where = path || "the type";
  if (++count.n > LIMITS.fields) bad(`A type can have at most ${LIMITS.fields} fields in all`);
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || !node.enum.length) bad(`${where}: the list of allowed values is empty`);
    if (node.enum.length > LIMITS.choices) bad(`${where}: at most ${LIMITS.choices} allowed values`);
    if (node.enum.some((x) => x !== null && !["string", "number", "boolean"].includes(typeof x))) bad(`${where}: allowed values must be plain values`);
  }
  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string" || node.pattern.length > 500) bad(`${where}: the pattern must be a short piece of text`);
    try { new RegExp(node.pattern); } catch { bad(`${where}: "${node.pattern}" is not a valid pattern`); }
  }
  if (t === "object" && !isMapNode(node)) {
    const props = node.properties ?? {};
    if (typeof props !== "object" || Array.isArray(props)) bad(`${where}: properties must be an object`);
    for (const [k, sub] of Object.entries(props)) {
      const p = path ? `${path}.${k}` : k;
      if (!KEY_RE.test(k)) bad(`The field name "${k}"${path ? ` in ${path}` : ""} can't be used: names start with a letter and use only letters, digits and _ (at most 64)`);
      if (k in Object.prototype) bad(`The field name "${k}"${path ? ` in ${path}` : ""} can't be used: pick another word`);
      checkNode(sub, p, count);
    }
  } else if (t === "array") checkNode(node.items ?? {}, `${path}[]`, count);
}

/** `required` entries that name no field are dropped, at every level (a field was removed and its tick stayed behind). */
function pruneRequired(node, path, notes) {
  if (!node || typeof node !== "object") return node;
  const t = baseType(node);
  if (t === "array") return { ...node, items: pruneRequired(node.items, `${path}[]`, notes) };
  if (t !== "object" || isMapNode(node)) return node;
  const props = Object.fromEntries(Object.entries(node.properties ?? {}).map(([k, v]) => [k, pruneRequired(v, path ? `${path}.${k}` : k, notes)]));
  const out = { ...node, properties: props };
  if (node.required !== undefined) {
    const req = (Array.isArray(node.required) ? node.required : []).filter((k) => typeof k === "string");
    const keep = [...new Set(req.filter((k) => Object.hasOwn(props, k)))];
    const gone = req.filter((k) => !Object.hasOwn(props, k));
    if (gone.length) notes.push(`${gone.map((k) => `"${k}"`).join(", ")} ${gone.length > 1 ? "were" : "was"} marked required${path ? ` in ${path}` : ""} but ${gone.length > 1 ? "are" : "is"} not a field: dropped`);
    if (keep.length) out.required = keep; else delete out.required;
  }
  return out;
}

const text = (v, max, what) => {
  if (v == null) return "";
  if (typeof v !== "string") bad(`${what} must be text`);
  if (v.length > max) bad(`${what} is too long (at most ${max.toLocaleString("en-US")} characters)`);
  return v;
};

/**
 * A definition as it will be stored, or a 400 saying what is wrong and where.
 * @returns {{def: object, notes: string[]}}  `notes`: what was repaired on the way
 */
export function cleanDefinition(input) {
  const notes = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("Body must be a JSON object");
  if (!input.name || typeof input.name !== "string" || !input.name.trim()) bad("name is required");
  if (input.schema?.type !== "object") bad('schema.type must be "object"');
  const name = text(input.name.trim(), LIMITS.name, "The name");
  checkNode(input.schema, "", { n: 0 });
  const schema = pruneRequired(input.schema, "", notes);
  if (!Object.keys(schema.properties ?? {}).length) bad("A type needs at least one field");
  const def = { id: input.id, name, description: text(input.description, LIMITS.description, "The description").trim(), instructions: text(input.instructions, LIMITS.instructions, "The instructions").trim() };

  if (input.keywords !== undefined) {
    if (!Array.isArray(input.keywords) || input.keywords.some((k) => typeof k !== "string" || k.length > LIMITS.keyword)) bad(`keywords must be a list of short pieces of text (at most ${LIMITS.keyword} characters each)`);
    const seen = new Set();
    def.keywords = input.keywords.map((k) => k.trim()).filter((k) => k && !seen.has(k.toLowerCase()) && seen.add(k.toLowerCase()));
    if (def.keywords.length > LIMITS.keywords) bad(`At most ${LIMITS.keywords} keywords`);
  }

  if (input.core !== undefined) {
    const c = input.core;
    if (!c || typeof c !== "object" || Array.isArray(c)) bad("core must be an object");
    if (c.kind !== undefined && !KINDS.includes(c.kind)) bad(`core.kind must be one of ${KINDS.join(", ")}`);
    const fields = scalarFields(schema), core = { kind: c.kind ?? "document" };
    for (const [k, v] of Object.entries(c)) {
      if (k === "kind" || v == null || v === "") continue;
      if (!CORE_TYPES[k]) bad(`core.${k} is not something the dashboard reads (it reads ${Object.keys(CORE_TYPES).join(", ")})`);
      if (typeof v !== "string" || !/^[A-Za-z0-9_.]+$/.test(v)) bad(`core.${k} must be a dotted field path such as "totals.total_amount"`);
      const type = fields.get(v);
      // a mapping to a field that is gone, or of the wrong sort, would silently read nothing: cleared, and said so
      if (!type) notes.push(`${CORE_LABEL[k]} was set to "${v}", which is not a single-value field of this type any more: cleared`);
      else if (!CORE_TYPES[k].includes(type)) notes.push(`${CORE_LABEL[k]} was set to "${v}", which is a ${type} field (it needs ${CORE_TYPES[k].join(" or ")}): cleared`);
      else core[k] = v;
    }
    def.core = core;
  }

  if (input.chunk === false) def.chunk = false; // a statement type that should never be read a second time in windows
  else if (input.chunk != null) {
    const c = input.chunk, arr = schema.properties?.[c?.array];
    if (!c || typeof c !== "object" || !arr || baseType(arr) !== "array") bad("chunk.array must name a top-level array property of the schema");
    if (!Number.isInteger(c.max_chars) || c.max_chars < 1000 || c.max_chars > 20000) bad("chunk.max_chars must be a whole number from 1000 to 20000");
    def.chunk = { array: c.array, max_chars: c.max_chars };
  }
  def.schema = schema;
  return { def, notes };
}

// ------------------------------------------------------------------ advice
const words = (s) => new Set(String(s ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
/** How alike two types look to auto-detect, 0..1: their names, then the words of their keywords and descriptions. */
export function typeSimilarity(a, b) {
  const na = [...words(a.name)].filter((w) => !["schema", "type", "copy", "document"].includes(w)), nb = [...words(b.name)].filter((w) => !["schema", "type", "copy", "document"].includes(w));
  if (na.length && nb.length && (na.every((w) => nb.includes(w)) || nb.every((w) => na.includes(w)))) return 1;
  const wa = words(`${(a.keywords ?? []).join(" ")} ${a.description ?? ""}`), wb = words(`${(b.keywords ?? []).join(" ")} ${b.description ?? ""}`);
  if (wa.size < 4 || wb.size < 4) return 0;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.min(wa.size, wb.size);
}

const SECRET = /(^|_)(account|card|routing|bank_account)_(number|no|num)$|(^|_)(iban|ssn|social_security(_number)?|passport(_number)?|tax_id)$/i;

/**
 * Advice for a type as it stands. `others`: the account's other types that auto-detect may pick (to notice look-alikes).
 * `detect`: whether auto-detect may pick this one.
 * @returns {Array<{level: "warn"|"tip", message: string, about?: string}>}  warn = something won't work; tip = could be better
 */
export function lintDefinition(def, { others = [], detect = true } = {}) {
  const out = [];
  const warn = (message, about) => out.push({ level: "warn", message, ...(about ? { about } : {}) });
  const tip = (message, about) => out.push({ level: "tip", message, ...(about ? { about } : {}) });
  const schema = def.schema ?? {}, core = def.core ?? {}, kind = core.kind ?? "document";
  const fields = scalarFields(schema), top = Object.entries(schema.properties ?? {});
  const mapped = (k) => !!core[k] && CORE_TYPES[k]?.includes(fields.get(core[k]));

  // --- being found by auto-detect
  if (detect && !String(def.description ?? "").trim()) warn("No description. Auto-detect reads the description to decide whether a document is of this type: one sentence saying what these documents are makes the difference.", "description");
  else if (detect && String(def.description).trim().split(/\s+/).length < 4) tip("The description is very short. Auto-detect decides from it: say what these documents are and who sends them.", "description");
  if (detect && !(def.keywords ?? []).length) tip("No keywords. A few words that are printed on these documents (“Statement period”, “Amount due”) back up auto-detect when the model wavers.", "keywords");
  for (const o of others) {
    if (o.id === def.id) continue;
    if (detect && typeSimilarity(def, o) >= 0.75) warn(`This looks a lot like “${o.name}”. Auto-detect will waver between the two and flag documents as unsure: turn auto-detect off for the one you don't want picked.`, "detect");
  }

  // --- the dashboard mapping
  for (const [k, v] of Object.entries(core)) {
    if (k === "kind" || !v || !CORE_TYPES[k]) continue;
    if (!fields.has(v)) warn(`${CORE_LABEL[k]} is set to “${v}”, which is not a field of this type.`, "mapping");
    else if (!CORE_TYPES[k].includes(fields.get(v))) warn(`${CORE_LABEL[k]} is set to “${v}”, a ${fields.get(v)} field; it needs ${CORE_TYPES[k].join(" or ")}.`, "mapping");
  }
  if (!mapped("vendor")) tip("No vendor / issuer is set. Series (“the next one looks late”), “who sends you documents” and matching bills to payments all go by it.", "mapping");
  if (!mapped("date") && !mapped("period_end")) tip("No main date is set. Documents are then dated by when they were added, in trends and everywhere else.", "mapping");
  if (kind === "payable") {
    if (!mapped("total")) warn("A bill needs a total: without one it doesn't count in Spend, Unpaid or the payment matching.", "mapping");
    if (!mapped("due_date")) tip("No due date is set, so these bills never show under Coming up and are never called overdue.", "mapping");
  }
  if (kind === "receipt" && !mapped("total")) warn("A receipt needs a total: without one it doesn't count in Spend.", "mapping");
  if (kind === "statement") {
    if (!mapped("ending_balance")) warn("A statement needs an ending balance: it is what the balance charts and the closing-balance check use.", "mapping");
    if (!mapped("period_start") || !mapped("period_end")) tip("Set the period start and end: they are how a missing month is noticed and how payments are looked for.", "mapping");
    const table = moneyTableInSchema(schema);
    if (!table) warn("No table of transactions was recognised (a Table with an amount column, or deposit and withdrawal columns, and a date or a description). Statement trends and the checks for missing transactions need one.", "fields");
    else {
      const cols = Object.keys(schema.properties[table].items?.properties ?? {});
      if (!cols.some((c) => /balance/i.test(c))) tip(`The “${table}” table has no running balance column. Add one if these statements print a balance on every row: it shows exactly where a transaction was skipped.`, "fields");
      if (!cols.some((c) => /^(category|type|direction|transaction_type)$/i.test(c)) && !cols.some((c) => /^(debit|withdrawal)/i.test(c))) tip(`The “${table}” table has no column saying money in or out. Statements that print amounts without a minus sign need one: a text column named “category”, limited to the values credit and debit.`, "fields");
    }
    if (!top.some(([k, n]) => /^(starting|opening|beginning|previous|prior)_balance$/i.test(k) && ["number", "integer"].includes(baseType(n)))) tip("No opening balance field (e.g. “opening_balance”). With one, transactions lost at the very start of a statement are noticed too.", "fields");
  } else if (core.ending_balance) tip("An ending balance is only used on account statements; on this kind it is ignored.", "mapping");
  if (kind !== "document" && !mapped("currency")) tip("No currency is set, so these documents are taken to be in the currency most of your others are in. Add a text field “currency” and set it here if they can be in another one.", "mapping");

  // --- the fields themselves
  let total = 0, undescribed = 0, required = 0;
  const walk = (node, depth) => {
    const req = new Set(node.required ?? []);
    for (const [k, sub] of Object.entries(node.properties ?? {})) {
      total++;
      if (req.has(k) && depth === 0) required++;
      if (!sub.description && k !== "extensions" && k !== "document_type") undescribed++;
      const t = baseType(sub);
      if (t === "object" && !isMapNode(sub)) { if (!Object.keys(sub.properties ?? {}).length) warn(`The group “${k}” has no fields in it.`, "fields"); walk(sub, depth + 1); }
      if (t === "array" && baseType(sub.items) === "object") {
        const n = Object.keys(sub.items.properties ?? {}).length;
        if (!n) warn(`The table “${k}” has no columns.`, "fields");
        if (n > 14) tip(`The table “${k}” has ${n} columns. Every column is written out for every row: long tables get slow and costly, and small models start skipping rows.`, "fields");
        walk(sub.items, depth + 1);
      }
      if (SECRET.test(k) && primitive(sub) === "text" && !/last/i.test(k)) tip(`“${k}” may hold a full number that is better not kept. A field with only its last four digits keeps documents apart just as well.`, "fields");
    }
  };
  walk(schema, 0);
  if (total > 45) tip(`${total} fields. Every field is asked for on every document: reading gets slower and, with a paid provider, dearer. Fields that are rarely filled can go in “extensions” instead.`, "fields");
  if (required > 8) tip(`${required} required fields. A document missing any one of them is sent to Review: mark required only what every such document really has.`, "fields");
  if (total >= 4 && undescribed / total > 0.5) tip("Most fields have no description. One short sentence each (“The amount to pay, after tax”) is what tells the model which number is which.", "fields");
  if (!Object.hasOwn(schema.properties ?? {}, "extensions")) tip("No “extensions” field. Adding one (type: Other details) gives the model somewhere to put what has no field of its own, and shows you which fields are worth adding.", "fields");
  return out;
}
