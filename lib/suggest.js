// "Suggest with AI" on the Schemas page: the account's model proposes a new document type (fields, keywords, which fields
// feed the dashboard) from a sample document and/or a plain-words description. Its answer is treated as a draft: repaired
// where it has one obvious repair (see toDefinition), with every repair reported, and handed on as the builder's field
// model and a ready-to-save definition. Nothing is saved until the user reviews it and presses Save.
import { chat, prepareInput, userContent, readingLimits, scanOptions } from "./extract.js";
import { scopeUser } from "./llm.js";
import { allSchemaIds, HttpError, ID_RE } from "./schemas.js";
import { fieldsToSchema, scalarPaths, slugKey } from "../public/fields.js";
import { cleanDefinition } from "./typecheck.js";

const PRIM = ["text", "number", "integer", "date", "boolean"];
const KINDS = ["receipt", "payable", "statement", "document"];
const DASH_KEYS = ["vendor", "date", "total", "currency", "number", "due_date", "ending_balance"];
const nullableStr = { type: ["string", "null"] };

// Strict structured output: every property required, nothing extra. Flat fields plus tables keeps it easy for a small model.
const SUGGESTION = {
  type: "object", additionalProperties: false, required: ["name", "description", "keywords", "kind", "fields", "dashboard"],
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    keywords: { type: "array", items: { type: "string" } },
    kind: { type: "string", enum: KINDS },
    fields: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["name", "type", "description", "required", "columns"],
        properties: {
          name: { type: "string" },
          type: { type: "string", enum: [...PRIM, "list", "table"] },
          description: { type: "string" },
          required: { type: "boolean" },
          columns: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["name", "type", "description"], properties: { name: { type: "string" }, type: { type: "string", enum: PRIM }, description: { type: "string" } } },
          },
        },
      },
    },
    dashboard: { type: "object", additionalProperties: false, required: DASH_KEYS, properties: Object.fromEntries(DASH_KEYS.map((k) => [k, nullableStr])) },
  },
};

const SYSTEM = [
  "You design data-extraction schemas for a document library. Propose the fields worth extracting from every document of this kind",
  "(not just the sample): identifiers, parties, dates, amounts, and any repeating rows.",
  "Rules: field names are short snake_case English (e.g. account_number_last_four, billing_period_start).",
  "Use 'date' for dates, 'number' for money and measurements, 'integer' for counts, 'boolean' for yes/no, 'text' otherwise.",
  "Use 'table' with columns for repeating rows such as line items, transactions or readings; 'list' for a plain list of words.",
  "Give 6 to 25 fields; each description says what the field holds in one short sentence. Mark required only what every such document has.",
  "kind: 'payable' for a bill or invoice someone must pay, 'receipt' for proof of a purchase already paid, 'statement' for an account statement",
  "with balances over a period, otherwise 'document'. keywords: 5-12 words or short phrases printed on such documents that identify the type.",
  "dashboard: the field name holding each of: vendor (the company or person that issued it), date (its main date), total (main money amount),",
  "currency (ISO code), number (its own reference number), due_date, ending_balance. Use one of your field names exactly, or null.",
  "Never include full account numbers or other secrets as fields; at most the last four digits.",
].join(" ");

const INSTRUCTIONS = "Dates as YYYY-MM-DD with a two-digit month and day. Amounts are plain numbers with no currency symbols or thousands separators, copied exactly as printed. currency is the ISO 4217 code if it is printed or clear from the symbol, otherwise null. Use null for anything not on the document. Show only the last four digits of any account or card number. Put useful details that have no dedicated field in extensions as short key/value pairs.";

const WANT = { vendor: ["text"], date: ["date"], total: ["number", "integer"], currency: ["text"], number: ["text", "integer"], due_date: ["date"], ending_balance: ["number", "integer"], period_start: ["date"], period_end: ["date"] };

// ---- repairs. A model's answer is a draft: a small model names three fields "date", calls a lease a bill, marks every
// field required and fills every dashboard slot with whatever is nearest. Each repair below is one such thing seen in
// real answers; what was repaired is reported (`notes`) so the person reviewing the type knows where to look.

// Names that only repeat the kind of the field say nothing about what it holds.
const BARE = new Set(["text", "string", "integer", "boolean", "table", "list", "field", "value", "data", "item", "items", "column", "array", "object"]);
const BARE_IF_REPEATED = new Set(["date", "number", "amount", "name"]);
const FILLER = new Set(["the", "a", "an", "and", "or", "was", "is", "are", "were", "be", "been", "this", "these", "those", "its", "it", "any", "each", "all",
  "details", "detailed", "detail", "list", "breakdown", "information", "field", "holds", "value", "s"]);
const BOUNDARY = new Set(["of", "for", "on", "by", "before", "after", "during", "over", "from", "to", "in", "at", "with", "listed", "that", "which", "who", "as", "per", "when", "if", "where", "printed", "shown"]);
const OWNER = new Set(["employee", "customer", "account", "document", "user", "person", "company", "tenant", "patient", "member"]);
/**
 * "The start date of the pay period." -> "start_date"; "The date by which payment is due." -> "date_payment_due": the
 * first telling words of what a field is said to hold, up to where the sentence turns to something else.
 */
export function nameFromDescription(description) {
  const words = String(description ?? "").toLowerCase().replace(/[’']s\b/g, "").match(/[a-z0-9]+/g) ?? [];
  const out = [];
  for (const w of words) {
    if (BOUNDARY.has(w)) { if (out.length >= 2) break; continue; }
    if (!FILLER.has(w)) out.push(w);
    if (out.length === 6) break;
  }
  if (out.length > 3 && OWNER.has(out[0])) out.shift(); // whose it is comes first and says least
  return slugKey(out.slice(0, 5).join("_"));
}

/** A type's name as a person would write it: "utility_bill_schema" -> "Utility bill". */
export function tidyName(raw) {
  const t = String(raw ?? "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().replace(/\s*\b(json\s+)?(schema|template|document\s+type|data\s+model)$/i, "").trim().slice(0, 60);
  if (!t) return "";
  return /[A-Z]/.test(t) && /[a-z]/.test(t) && !/^[a-z]/.test(t) ? t : t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}
/** What auto-detect will read: "Schema for extracting data from utility bills." -> "Utility bills." */
export function tidyDescription(raw) {
  const t = String(raw ?? "").trim().replace(/\s+/g, " ")
    .replace(/^(this\s+is\s+)?(an?\s+|the\s+)?(json\s+)?(schema|template|data\s+model)\s+(is\s+)?(used\s+)?(for|to|that|which)\s+(extract(s|ing)?|captur(e|es|ing)|pars(e|es|ing)|represent(s|ing)?|describ(e|es|ing)|stor(e|es|ing))?\s*(the\s+)?(structured\s+)?(data|information|fields|details)?\s*(from|of|for|in|about)?\s*/i, "");
  return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 300);
}

// Which field plays a dashboard part, judged from its name, when the model's own answer is missing or doesn't hold up.
const ROLE = {
  vendor: [/^(vendor|issuer|merchant|payee|supplier|seller|biller|provider|employer|landlord)(_name)?$/, /^(company|business|bank|institution|store|clinic|utility|organization|organisation|sender|lender|insurer|carrier|federation|school)(_name)?$/, /(vendor|issuer|merchant|company|bank|institution|provider|employer)_name$/],
  date: [/^(date|document_date|issue_date|issued_date|invoice_date|bill_date|statement_date|transaction_date|purchase_date|receipt_date|order_date|agreement_date|effective_date|pay_date|payment_date)$/, /^(main_)?date(_|$)/, /_date$/],
  due_date: [/^(due_date|payment_due_date|pay_by_date|date_due)$/, /(^|_)due(_|$)/],
  total: [/^(total|total_amount|amount_due|total_due|total_amount_due|balance_due|grand_total|invoice_total|net_pay|amount_paid|total_paid)$/, /^total_/, /(amount|balance|total)_due/, /(^|_)total($|_)/],
  currency: [/^currency(_code)?$/, /currency/],
  number: [/^(invoice|bill|receipt|document|statement|order|reference|confirmation|policy|claim|case|ticket|contract|transaction|check|cheque)_(number|no|num|id)$/, /^(number|reference|reference_number|document_id|id)$/, /_(number|no|id|ref|reference)$/],
  ending_balance: [/^(ending|closing|new|final|current|statement|account)_balance$/, /^balance$/, /^balance_(at_)?(end|close)/, /(ending|closing|new)_balance/],
  period_start: [/^(statement_|billing_|pay_)?period_(start|begin|from)(_date)?$/, /^(start|from|begin)_date$/, /period.*(start|begin|from)|(start|begin).*period/],
  period_end: [/^(statement_|billing_|pay_)?period_(end|to|through)(_date)?$/, /^(end|to|through|closing)_date$/, /period.*(end|through)|end.*period/],
};
// a slot the model filled with a field whose name says it is something else is worse than an empty slot
const PLAUSIBLE = {
  number: /(number|_no$|_num$|_id$|^id$|ref|code|invoice|order|policy|claim|ticket|case)/,
  due_date: /due|pay_by|deadline|expir/,
  ending_balance: /(^|_)(ending|closing|new|final|current|statement|account|available|total)_balance$|^balance$|balance_(at_)?(end|close)|^(closing|ending)_/,
  total: /total|amount|due|balance|price|cost|pay|rent|fee|sum|charge|premium|paid|value|net|gross/,
  currency: /currenc/,
};
const guess = (k, scalars, taken) => {
  for (const re of ROLE[k]) for (const [path, type] of scalars) if (WANT[k].includes(type) && !taken.has(path) && re.test(path.split(".").pop())) return path;
  return null;
};
const BILL_WORDS = /\b(bill|bills|billing|invoice|invoices|amount due|payment due|balance due|pay by|statement of account|remit|premium notice|tuition)\b/i;
const AMOUNT_COL = /^(amount|amt|transaction_amount|net_amount|value|total)$|_amount$/i, DIR_COL = /^(category|type|direction|transaction_type|debit|credit|withdrawal|deposit|withdrawals|deposits)(_amount)?$/i;

/** Turn the model's answer into the builder's fields and a complete definition. Exported for tests. */
export function toDefinition(out, taken = new Set()) {
  const notes = [];
  const raw = (Array.isArray(out?.fields) ? out.fields : []).filter((f) => f && typeof f.name === "string").slice(0, 40);
  // names that say nothing ("date" three times, "table"): made from what the field is said to hold
  const seenName = {};
  for (const f of raw) { const k = slugKey(f.name); seenName[k] = (seenName[k] ?? 0) + 1; }
  let renamed = 0;
  const used = new Set();
  const uniq = (rawName, fallback, description) => {
    let base = slugKey(rawName);
    if (!base || BARE.has(base) || (BARE_IF_REPEATED.has(base) && seenName[base] > 1)) {
      const made = nameFromDescription(description);
      if (made && !BARE.has(made)) { base = made; renamed++; }
    }
    base ||= fallback;
    let k = base, i = 2;
    while (used.has(k) || k in Object.prototype) k = `${base}_${i++}`;
    used.add(k);
    return k;
  };
  const fields = [];
  for (const f of raw) {
    const description = String(f.description ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (slugKey(f.name) === "extensions") continue;
    const key = uniq(f.name, "field", description);
    if (f.type === "table") {
      const colUsed = new Set();
      const cols = (Array.isArray(f.columns) ? f.columns : []).filter((c) => c && typeof c.name === "string").slice(0, 20).map((c) => {
        const cd = String(c.description ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
        let base = slugKey(c.name);
        if (!base || BARE.has(base)) base = nameFromDescription(cd) || "value";
        let k = base, i = 2;
        while (colUsed.has(k) || k in Object.prototype) k = `${base}_${i++}`;
        colUsed.add(k);
        return { key: k, type: PRIM.includes(c.type) ? c.type : "text", description: cd, required: false };
      });
      fields.push(cols.length ? { key, type: "table", description, required: false, fields: cols } : { key, type: "list", item: "text", description, required: false });
    } else if (f.type === "list") {
      fields.push({ key, type: "list", item: "text", description, required: false });
    } else {
      fields.push({ key, type: PRIM.includes(f.type) ? f.type : "text", description, required: !!f.required });
    }
  }
  if (!fields.length) throw new HttpError(502, "The model did not suggest any fields; try again or describe the document in more words");
  if (renamed) notes.push(`The model named ${renamed} field${renamed === 1 ? "" : "s"} only by ${renamed === 1 ? "its" : "their"} kind (“date”, “number”); ${renamed === 1 ? "its name was" : "their names were"} made from ${renamed === 1 ? "its description" : "their descriptions"}. Check that they read well.`);

  // ---- the dashboard mapping: the model's answer where it holds up, else what the field names say
  const scalarMap = () => new Map(scalarPaths(fields).map((p) => [p.path, p.type]));
  let scalars = scalarMap();
  let kind = KINDS.includes(out.kind) ? out.kind : "document";
  const core = {}, takenPaths = new Set();
  const dash = out.dashboard && typeof out.dashboard === "object" ? out.dashboard : {};
  for (const k of DASH_KEYS) {
    const path = typeof dash[k] === "string" ? slugKey(dash[k]) : null;
    if (path && WANT[k].includes(scalars.get(path)) && !takenPaths.has(path) && (!PLAUSIBLE[k] || PLAUSIBLE[k].test(path))) { core[k] = path; takenPaths.add(path); }
  }
  for (const k of DASH_KEYS) if (!core[k]) { const g = guess(k, scalars, takenPaths); if (g) { core[k] = g; takenPaths.add(g); } }

  // ---- is it really the kind the model says? A wrong kind does harm: a lease read as a bill is "unpaid" for ever.
  const about = `${out.name ?? ""} ${out.description ?? ""} ${(Array.isArray(out.keywords) ? out.keywords : []).join(" ")}`.replace(/_/g, " ");
  const hasTable = fields.some((f) => f.type === "table" && f.fields.some((c) => c.type === "date" || /desc|memo|payee|detail/.test(c.key)));
  const said = kind;
  // a statement: a closing balance, or a table of dated or described rows on something that calls itself a statement.
  // (An "earnings statement" has neither.) What it then still lacks is added below.
  if (kind === "statement" && !(core.ending_balance || (hasTable && /\bstatements?\b/i.test(about)))) kind = core.total && core.due_date ? "payable" : "document";
  if (kind === "payable" && !(core.total && (core.due_date || BILL_WORDS.test(about)))) kind = "document";
  if (kind === "receipt" && !core.total) kind = "document";
  if (kind !== said) notes.push(`The model called this ${said === "statement" ? "an account statement" : said === "payable" ? "a bill to pay" : "a receipt"}, but it has ${said === "statement" ? "no closing balance and no table of transactions" : said === "payable" ? "nothing that says a payment is due" : "no total"}: set to “${kind === "payable" ? "Bill or invoice" : "Other document"}”. Change it under Dashboard & trends if that is wrong.`);
  if (kind !== "statement") delete core.ending_balance;
  if (kind === "statement") { delete core.total; delete core.due_date; }
  if (kind === "document") { delete core.due_date; }

  // ---- what its kind needs to work, added when no field plays the part
  const added = [];
  const addField = (key, type, description, extra = {}) => { let k = key, i = 2; while (used.has(k)) k = `${key}_${i++}`; used.add(k); fields.push({ key: k, type, description, required: false, ...extra }); added.push(k); return k; };
  if (kind !== "document" && !core.currency) core.currency = addField("currency", "text", "The currency of the amounts, as its three-letter ISO code (USD, EUR).");
  if (kind === "statement") {
    const table = fields.find((f) => f.type === "table" && f.fields.some((c) => c.type === "date" || /desc|memo|payee|detail/.test(c.key)));
    const has = (re) => !!table && table.fields.some((c) => re.test(c.key));
    const addCol = (key, type, description, extra = {}) => { table.fields.push({ key, type, description, required: false, ...extra }); added.push(`${table.key}.${key}`); };
    // (a statement with no table of rows at all, e.g. a yearly summary of balances, is left without one)
    if (table && !table.fields.some((c) => ["number", "integer"].includes(c.type) && AMOUNT_COL.test(c.key)) && !(has(/^(debit|withdrawal)/) && has(/^(credit|deposit)/))) addCol("amount", "number", "The amount of the transaction, signed as the statement shows it.");
    if (table && !has(DIR_COL)) addCol("category", "text", "credit = money in, debit = money out, as the statement shows it.", { choices: ["credit", "debit"], nullable: true });
    scalars = scalarMap();
    if (!guess("period_start", scalars, new Set())) addField("period_start", "date", "The first day of the period the statement covers.");
    if (!guess("period_end", scalars, new Set())) addField("period_end", "date", "The last day of the period the statement covers.");
    if (!fields.some((f) => ["number", "integer"].includes(f.type) && /^(starting|opening|beginning|previous|prior)_balance$/.test(f.key))) addField("starting_balance", "number", "The balance at the start of the period.");
    if (!core.ending_balance) core.ending_balance = addField("ending_balance", "number", "The balance at the end of the period (closing or new balance).");
    scalars = scalarMap();
    core.period_start = guess("period_start", scalars, new Set()) ?? undefined;
    core.period_end = guess("period_end", scalars, new Set()) ?? core.date;
    core.date ??= core.period_end;
    if (!core.period_start) delete core.period_start;
  }
  if (added.length) notes.push(`Added what ${kind === "statement" ? "an account statement" : kind === "payable" ? "a bill" : "a receipt"} needs for its checks and charts: ${added.join(", ")}.`);

  // ---- "required": a small model ticks everything, and every document missing one value then goes to Review
  const req = fields.filter((f) => f.required);
  if (req.length > Math.max(4, Math.floor(fields.length * 0.4))) {
    const keep = new Set([core.vendor, core.date, core.total, core.ending_balance].filter(Boolean));
    for (const f of fields) f.required = keep.has(f.key);
    notes.push(`The model marked ${req.length} of ${fields.length} fields required. A document missing any required value is sent to Review, so only ${[...keep].join(", ") || "none"} ${keep.size === 1 ? "is" : "are"} kept required; tick others if every such document really has them.`);
  }
  fields.push({ key: "extensions", type: "map", item: "text", description: "Anything else worth keeping that has no dedicated field.", required: false });

  // ---- is it an answer about THIS document at all? A model out of its depth hands back a type called "Document" for
  // "payable, receipt, statement and general documents": the instructions' own words, whatever the sample was.
  const slotNamed = fields.filter((f) => DASH_KEYS.includes(f.key) && !added.includes(f.key)).length;
  const kindWords = ["payable", "receipt", "statement", "invoice", "bill"].filter((w) => new RegExp(`\\b${w}s?\\b`, "i").test(String(out.description ?? ""))).length;
  const poor = /^(documents?|general documents?|generic documents?|untitled|schema|new document type)?$/i.test(tidyName(out.name)) || kindWords >= 3;
  if (poor) notes.unshift("This suggestion looks generic: it describes documents in general, not this kind of document. Try again with a description in your own words, or with a stronger model (Settings › AI provider), before relying on it.");
  else if (slotNamed >= 4) notes.push(`${slotNamed} fields are named after the dashboard's own parts (vendor, date, total, number…). They work, but a name that says what it is on these documents (statement_date, bank_name) reads better: rename them here and the values follow.`);

  const name = tidyName(out.name) || "New document type";
  let id = slugKey(name).replace(/_/g, "-").slice(0, 50) || "custom-type", base = id, i = 2;
  if (!ID_RE.test(id)) id = base = "custom-type";
  while (taken.has(id)) id = `${base}-${i++}`;
  const keywords = [...new Set((Array.isArray(out.keywords) ? out.keywords : []).filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim().toLowerCase().slice(0, 80)))].slice(0, 15);
  return {
    fields, notes, quality: poor ? "poor" : renamed > raw.length / 2 ? "repaired" : "ok",
    definition: {
      id, name, description: tidyDescription(out.description) || `Documents like “${name}”.`, instructions: INSTRUCTIONS,
      keywords, core: { kind, ...Object.fromEntries(Object.entries(core).filter(([, v]) => v)) }, schema: fieldsToSchema(fields),
    },
  };
}

/**
 * @param description plain words from the user (optional if a sample is given)
 * @param sample      {buf, mime} of an example document (optional if a description is given)
 */
export async function suggestSchema({ description, sample }) {
  const desc = typeof description === "string" ? description.trim().slice(0, 2000) : "";
  if (!desc && !sample) throw new HttpError(400, "Describe the document type, or give a sample document");
  let content;
  if (sample) {
    const input = await prepareInput(sample.buf, sample.mime, scanOptions(await readingLimits(scopeUser()?.id))) // the first pages say what kind it is;
    const lead = `Design a schema for documents like this sample.${desc ? ` The user says: ${desc}` : ""}`;
    content = userContent({ ...input, text: input.text?.slice(0, 12000) }, lead);
  } else {
    content = `Design a schema for this kind of document. The user describes it as: ${desc}`;
  }
  const out = await chat(SYSTEM, content, SUGGESTION, "schema_suggestion");
  const made = toDefinition(out, new Set([...(await allSchemaIds()), "auto"]));
  // what is handed on is what would be saved: through the same checks as any type (lib/typecheck.js)
  const { def, notes } = cleanDefinition(made.definition);
  return { fields: made.fields, definition: def, notes: [...made.notes, ...notes], quality: made.quality };
}
