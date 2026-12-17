// The type system: what may be saved (lib/typecheck.js), what a model's suggestion is turned into (lib/suggest.js), and
// how documents follow a type that changes (lib/retype.js). Pure: no model, no server.
import test from "node:test";
import assert from "node:assert/strict";
import { cleanDefinition, lintDefinition, typeSimilarity, scalarFields } from "../lib/typecheck.js";
import { toDefinition, nameFromDescription, tidyName, tidyDescription } from "../lib/suggest.js";
import { applyRenames, renamePath, cleanRenames, coerceToSchema, recheckRecord } from "../lib/retype.js";
import { schemaRev } from "../lib/schemas.js";
import { catalogLine } from "../lib/extract.js";

const BILL = () => ({ id: "power-bill", name: "Power bill", description: "Monthly electricity bills from the utility.", keywords: ["kWh", "amount due"],
  core: { kind: "payable", vendor: "utility", date: "bill_date", total: "amount_due", due_date: "due_date", currency: "currency" },
  schema: { type: "object", required: ["utility", "amount_due"], properties: {
    utility: { type: "string", description: "Who sent it." }, bill_date: { type: "string", format: "date", description: "Date of the bill." }, due_date: { type: ["string", "null"], format: "date", description: "Pay by." },
    amount_due: { type: "number", description: "What to pay." }, currency: { type: ["string", "null"], description: "ISO code." }, kwh_used: { type: ["integer", "null"], description: "Usage." },
    charges: { type: "array", items: { type: "object", properties: { description: { type: "string" }, amount: { type: "number" } } } },
    extensions: { type: "object", additionalProperties: { type: "string" } } } } });
const msg = (fn) => { try { fn(); return null; } catch (e) { return e.status === 400 ? e.message : `threw ${e.message}`; } };

test("saving a type: what can't work is refused with a message that says where", () => {
  assert.deepEqual(cleanDefinition(BILL()).notes, []);
  const withField = (key, node = { type: "string" }) => { const d = BILL(); d.schema.properties[key] = node; return d; };
  assert.match(msg(() => cleanDefinition(withField("amount.due"))), /field name "amount\.due" can't be used/);
  assert.match(msg(() => cleanDefinition(withField("Amount Due"))), /can't be used/);
  assert.match(msg(() => cleanDefinition(withField("constructor"))), /"constructor" can't be used: pick another word/);
  assert.match(msg(() => cleanDefinition(withField("9lives"))), /start with a letter/);
  assert.match(msg(() => cleanDefinition(withField("status", { type: "string", enum: [] }))), /status: the list of allowed values is empty/);
  assert.match(msg(() => cleanDefinition(withField("code", { type: "string", pattern: "([a-z" }))), /code: "\(\[a-z" is not a valid pattern/);
  const nested = BILL(); nested.schema.properties.charges.items.properties["unit price"] = { type: "number" };
  assert.match(msg(() => cleanDefinition(nested)), /"unit price" in charges\[\] can't be used/);
  assert.match(msg(() => cleanDefinition({ ...BILL(), schema: { type: "object", properties: {} } })), /at least one field/);
  assert.match(msg(() => cleanDefinition({ ...BILL(), name: "x".repeat(81) })), /name is too long/);
  assert.match(msg(() => cleanDefinition({ ...BILL(), instructions: "x".repeat(6001) })), /instructions is too long/);
  assert.match(msg(() => cleanDefinition({ ...BILL(), core: { kind: "payable", colour: "utility" } })), /core\.colour is not something the dashboard reads/);
  assert.match(msg(() => cleanDefinition({ ...BILL(), core: { kind: "loan" } })), /core\.kind must be one of/);
  const many = BILL(); for (let i = 0; i < 301; i++) many.schema.properties[`f${i}`] = { type: "string" };
  assert.match(msg(() => cleanDefinition(many)), /at most 300 fields/);
});

test("saving a type: what has one obvious repair is repaired, and said", () => {
  const d = BILL();
  d.schema.required.push("gone_field"); d.schema.properties.charges.items.required = ["amount", "nope"];
  d.core.vendor = "supplier";            // a field that was removed
  d.core.total = "bill_date";            // a date where a number is needed
  d.keywords = [" kWh ", "kwh", "", "Amount due"];
  const { def, notes } = cleanDefinition(d);
  assert.deepEqual(def.schema.required, ["utility", "amount_due"]);
  assert.deepEqual(def.schema.properties.charges.items.required, ["amount"]);
  assert.deepEqual(def.core, { kind: "payable", date: "bill_date", due_date: "due_date", currency: "currency" });
  assert.deepEqual(def.keywords, ["kWh", "Amount due"]);
  assert.equal(notes.length, 4);
  assert.match(notes.join(" | "), /"gone_field" was marked required but is not a field/);
  assert.match(notes.join(" | "), /Vendor \/ issuer was set to "supplier", which is not a single-value field of this type any more: cleared/);
  assert.match(notes.join(" | "), /Total amount was set to "bill_date", which is a date field \(it needs number or integer\): cleared/);
  assert.deepEqual([...scalarFields({ properties: { a: { type: "string" }, g: { type: "object", properties: { n: { type: "number" } } }, rows: { type: "array", items: {} }, m: { type: "object", additionalProperties: { type: "string" } } } })], [["a", "text"], ["g.n", "number"]]);
});

test("advice: what a type will and won't do as it stands", () => {
  const says = (def, opts) => lintDefinition(def, opts).map((a) => `${a.level}: ${a.message}`).join("\n");
  assert.equal(says(BILL()), "", "a sound type gets no advice");
  const bare = { id: "x", name: "X", description: "", core: { kind: "payable" }, schema: { type: "object", properties: { a: { type: "string" }, account_number: { type: "string" } } } };
  const b = says(bare);
  for (const re of [/warn: No description\. Auto-detect reads/, /warn: A bill needs a total/, /tip: No due date is set/, /tip: No vendor/, /tip: No main date/, /tip: No currency/, /“account_number” may hold a full number/, /tip: No “extensions” field/]) assert.match(b, re);
  assert.doesNotMatch(says(bare, { detect: false }), /Auto-detect reads/, "switched off for auto-detect: its description doesn't matter");
  // a statement without what its checks need
  const stmt = { id: "s", name: "Bank statement", description: "Monthly statements from the bank.", keywords: ["statement period"], core: { kind: "statement", vendor: "bank", date: "end" },
    schema: { type: "object", properties: { bank: { type: "string", description: "b" }, end: { type: "string", format: "date", description: "e" }, notes: { type: "array", items: { type: "object", properties: {} } }, extensions: { type: "object", additionalProperties: { type: "string" } } } } };
  const s1 = says(stmt);
  for (const re of [/warn: A statement needs an ending balance/, /warn: No table of transactions was recognised/, /warn: The table “notes” has no columns/, /tip: No opening balance field/, /tip: Set the period start and end/]) assert.match(s1, re);
  stmt.schema.properties.rows = { type: "array", items: { type: "object", properties: { date: { type: "string" }, description: { type: "string" }, amount: { type: "number" } } } };
  const s2 = says(stmt);
  assert.doesNotMatch(s2, /No table of transactions/);
  assert.match(s2, /“rows” table has no running balance column/); assert.match(s2, /no column saying money in or out/);
  // look-alikes: auto-detect would waver between them
  const twin = { id: "invoice-schema", name: "Invoice schema", description: "Invoices from vendors.", keywords: [] };
  assert.equal(typeSimilarity(twin, { id: "invoice", name: "Invoice" }), 1);
  assert.match(says({ ...BILL(), name: "Invoice schema" }, { others: [{ id: "invoice", name: "Invoice", description: "Vendor invoices and bills that request payment" }] }), /warn: This looks a lot like “Invoice”/);
  assert.equal(typeSimilarity({ name: "Power bill" }, { name: "Résumé" }), 0);
  // too much of a good thing
  const big = BILL(); for (let i = 0; i < 50; i++) big.schema.properties[`f${i}`] = { type: "string" }; big.schema.required = Object.keys(big.schema.properties).slice(0, 12);
  assert.match(says(big), /60 fields\. Every field is asked for on every document/); assert.match(says(big), /12 required fields/); assert.match(says(big), /Most fields have no description/);
});

test("auto-detect is told each type's name and typical words, not only its id", () => {
  assert.equal(catalogLine({ id: "power-bill", name: "Power bill", description: "Monthly electricity bills.", keywords: ["kWh", "amount due"] }), "- power-bill: Monthly electricity bills. Typical words: kWh, amount due.");
  assert.equal(catalogLine({ id: "ub-2", name: "Water bill", description: "" }), "- ub-2 (Water bill): Documents of the kind “Water bill”");
});

// ---- suggestions. The answers below are what a small local model really gave for test documents (shortened).
const F = (name, type, description = "", required = true, columns = []) => ({ name, type, description, required, columns });
const C = (name, type) => ({ name, type, description: "" });

test("names: made from what a field is said to hold; a type's name and description as a person would write them", () => {
  assert.deepEqual(["The start date of the pay period.", "The date by which payment is due.", "The total amount deducted from gross pay.", "The employee's accrued Paid Time Off balance.",
    "Details of monthly energy consumption over the billing period.", "The customer's name listed on the account.", "", "The."].map(nameFromDescription),
  ["start_date", "date_payment_due", "total_amount_deducted", "accrued_paid_time_off_balance", "monthly_energy_consumption", "customer_name", "", ""]);
  assert.deepEqual(["utility_bill_schema", "earnings-statement schema", "W-2 Form", "HOA dues", "invoice JSON schema", "  "].map(tidyName), ["Utility bill", "Earnings statement", "W 2 Form", "HOA dues", "Invoice", ""]);
  assert.equal(tidyDescription("Schema for extracting data from utility bills and invoices."), "Utility bills and invoices.");
  assert.equal(tidyDescription("A schema to capture employee earnings statements"), "Employee earnings statements");
  assert.equal(tidyDescription("Monthly water meter reading card."), "Monthly water meter reading card.");
});

test("a suggestion with fields named only by their kind is given names, a sound kind, and few required fields", () => {
  const stub = { name: "earnings_statement_schema", description: "Schema for extracting data from employee earnings statements.", keywords: ["earnings statement", "payroll"], kind: "statement",
    fields: [F("vendor", "text", "The company or person that issued the statement."), F("date", "date", "The start date of the pay period."), F("date", "date", "The end date of the pay period."), F("date", "date", "The date the payment was issued."),
      F("number", "number", "The total gross earnings for the period."), F("number", "number", "The net amount paid to the employee."), F("number", "number", "The employee's accrued Paid Time Off balance."),
      F("table", "table", "Details of individual earnings and deductions.", true, [C("earning_type", "text"), C("rate", "number"), C("amount", "number")]), F("list", "list", "List of direct deposit account details.", false)],
    dashboard: { vendor: "company_name", date: "pay_period_start", total: "net_pay", currency: "text", number: "reference_number", due_date: null, ending_balance: "pto_balance" } };
  const r = toDefinition(stub);
  assert.deepEqual(r.fields.map((f) => f.key), ["vendor", "start_date", "end_date", "date_payment_issued", "total_gross_earnings", "net_amount_paid", "accrued_paid_time_off_balance", "individual_earnings_deductions", "direct_deposit_account", "extensions"]);
  assert.deepEqual([r.definition.name, r.definition.id, r.definition.description], ["Earnings statement", "earnings-statement", "Employee earnings statements."]);
  assert.equal(r.definition.core.kind, "document", "a pay stub is not an account statement: no closing balance, no transactions");
  assert.equal(r.definition.core.ending_balance, undefined, "a PTO balance is not the document's ending balance");
  assert.deepEqual(r.definition.schema.required, ["vendor", "date_payment_issued", "total_gross_earnings"]);
  assert.equal(r.quality, "repaired");
  assert.match(r.notes.join(" | "), /named 8 fields only by their kind/); assert.match(r.notes.join(" | "), /called this an account statement/); assert.match(r.notes.join(" | "), /marked 7 of 9 fields required/);
  assert.deepEqual(cleanDefinition(r.definition).notes, [], "and what comes out can be saved as it is");
});

test("a suggested kind that would do harm is corrected; a dashboard slot is never filled with something that isn't it", () => {
  const lease = { name: "residential_lease_agreement", description: "Schema for extracting data from residential lease agreements.", keywords: ["lease agreement", "landlord tenant"], kind: "payable",
    fields: [F("vendor", "text", "Landlord."), F("agreement_date", "date"), F("property_address", "text", "", false), F("lease_start_date", "date", "", false), F("monthly_rent", "number"), F("security_deposit", "number", "", false), F("currency", "text", "", false)],
    dashboard: { vendor: "vendor", date: "agreement_date", total: "monthly_rent", currency: "currency", number: "property_address", due_date: "lease_start_date", ending_balance: "security_deposit" } };
  const r = toDefinition(lease);
  assert.deepEqual(r.definition.core, { kind: "document", vendor: "vendor", date: "agreement_date", total: "monthly_rent", currency: "currency" });
  assert.match(r.notes.join(" | "), /called this a bill to pay, but it has nothing that says a payment is due/);
  // a real bill stays one, with the mapping worked out from the names when the model's own doesn't hold up
  const bill = toDefinition({ name: "Vet bill", description: "Veterinary bills.", keywords: [], kind: "payable",
    fields: [F("clinic_name", "text"), F("invoice_number", "text", "", false), F("invoice_date", "date"), F("payment_due_date", "date", "", false), F("total_amount", "number")],
    dashboard: { vendor: "the clinic", date: null, total: "total", currency: null, number: null, due_date: null, ending_balance: null } });
  assert.deepEqual(bill.definition.core, { kind: "payable", vendor: "clinic_name", date: "invoice_date", total: "total_amount", number: "invoice_number", due_date: "payment_due_date", currency: "currency" });
  assert.match(bill.notes.join(" | "), /Added what a bill needs for its checks and charts: currency/);
});

test("a suggested statement is given what its checks need: amount and direction columns, balances, the period", () => {
  const visa = { name: "credit_card_statement_schema", description: "Schema for extracting data from credit card statements.", keywords: ["Account Summary"], kind: "statement",
    fields: [F("vendor", "text"), F("date", "date"), F("total", "number"), F("currency", "text"), F("due_date", "date"), F("transaction_table", "table", "", true, [C("transaction_date", "date"), C("description", "text")])],
    dashboard: { vendor: "vendor", date: "date", total: "total", currency: "currency", number: null, due_date: "due_date", ending_balance: "total" } };
  const r = toDefinition(visa);
  assert.equal(r.definition.core.kind, "statement");
  assert.deepEqual(r.fields.find((f) => f.key === "transaction_table").fields.map((c) => c.key), ["transaction_date", "description", "amount", "category"]);
  assert.deepEqual(r.definition.schema.properties.transaction_table.items.properties.category.enum, ["credit", "debit"]);
  assert.deepEqual(r.definition.core, { kind: "statement", vendor: "vendor", date: "date", currency: "currency", ending_balance: "ending_balance", period_start: "period_start", period_end: "period_end" });
  assert.match(r.notes.join(" | "), /Added what an account statement needs.*transaction_table\.amount, transaction_table\.category, period_start, period_end, starting_balance, ending_balance/);
  assert.deepEqual(lintDefinition(cleanDefinition(r.definition).def).filter((a) => a.level === "warn"), [], "nothing about it won't work");
});

test("a suggestion that only repeats the dashboard's words is called generic; hostile names can't get through", () => {
  const echo = { name: "document", description: "Payable, receipt, statement, and general documents.", keywords: [], kind: "document",
    fields: ["vendor", "date", "total", "currency", "number", "due_date", "ending_balance"].map((n) => F(n, n === "date" || n === "due_date" ? "date" : ["total", "ending_balance"].includes(n) ? "number" : "text")), dashboard: {} };
  const r = toDefinition(echo);
  assert.equal(r.quality, "poor"); assert.match(r.notes[0], /looks generic/);
  const odd = toDefinition({ name: "Odd", description: "Odd things.", keywords: [], kind: "document", dashboard: {},
    fields: [F("__proto__", "text", "x"), F("constructor", "text", "y"), F("Amount (USD)", "number", "z"), F("Ünïcode Nämé", "text"), F("extensions", "text"), F("", "text", ""), F("123 go", "text")] });
  assert.deepEqual(odd.fields.map((f) => f.key), ["proto", "constructor_2", "amount_usd", "unicode_name", "field", "f_123_go", "extensions"]);
  assert.deepEqual(cleanDefinition(odd.definition).notes, []);
});

// ---- documents follow a type that changes
test("renames: values move with a renamed field, column, group or a label made into a field; nothing is overwritten", () => {
  const data = { vendor_name: "Acme", totals: { amt: 12 }, line_items: [{ price: 1, qty: 2 }, { price: 3 }], extensions: { "Meter No.": "55123", Other: "x" }, kept: "already here", old: "loses" };
  const renames = cleanRenames([{ from: ["vendor_name"], to: ["company"] }, { from: ["totals"], to: ["amounts"] }, { from: ["amounts", "amt"], to: ["amounts", "total"] }, { table: ["line_items"], from: "price", to: "unit_price" },
    { from: ["extensions", "Meter No."], to: ["meter_number"] }, { from: ["old"], to: ["kept"] }, { from: ["__proto__"], to: ["x"] }, { from: ["a"], to: ["a"] }, "junk"]);
  assert.equal(renames.length, 6);
  assert.equal(applyRenames(data, renames), 6);
  assert.deepEqual(data, { amounts: { total: 12 }, line_items: [{ qty: 2, unit_price: 1 }, { unit_price: 3 }], extensions: { Other: "x" }, kept: "already here", company: "Acme", meter_number: "55123" });
  assert.deepEqual(["vendor_name", "totals.amt", "line_items[1].price", "line_items[1].qty", "other"].map((p) => renamePath(p, renames)), ["company", "amounts.total", "line_items[1].unit_price", "line_items[1].qty", "other"]);
});

test("values whose field changed kind are converted when that can only mean one thing", () => {
  const schema = { type: "object", properties: { n: { type: "number" }, i: { type: "integer" }, t: { type: "string" }, d: { type: "string", format: "date" }, b: { type: "boolean" }, l: { type: "array", items: { type: "string" } },
    rows: { type: "array", items: { type: "object", properties: { amount: { type: "number" } } } }, bad: { type: "number" } } };
  const data = { n: "$1,234.50", i: "12", t: 42, d: "2026-5-4", b: "Yes", l: "one", rows: [{ amount: "(12.00)" }, { amount: 3 }], bad: "about twelve" };
  assert.equal(coerceToSchema(schema, data), 7);
  assert.deepEqual(data, { n: 1234.5, i: 12, t: "42", d: "2026-05-04", b: true, l: ["one"], rows: [{ amount: -12 }, { amount: 3 }], bad: "about twelve" });
});

test("after a type changes, a document is brought in line without a model: values moved, dashboard values and checks made again", () => {
  const before = BILL(), rec = { id: "r1", schema_id: "power-bill", schema_name: "Old name", classification: { method: "manual", confidence: 1 }, needs_review: false, review_reasons: [],
    data: { utility: "Acme Power", bill_date: "2026-10-01", due_date: "2026-10-20", amount_due: "61.20", currency: "USD", kwh_used: 412, charges: [], extensions: { "Meter No.": "55123" } },
    core: { kind: "payable", vendor: null, total: null }, validation: { errors: [], warnings: [{ path: "", message: "Only the first 300,000 characters of this document were sent to the model" }, { path: "utility", message: "This value was not found in the document text; check it against the source" }] },
    grounding: { status: "ok", fields: { utility: { page: 1 } }, missing: ["kwh_used"] } };
  // the type: utility -> company, a meter_number field, the mapping fixed
  const def = BILL(); def.name = "Electric bill";
  def.schema.properties = { company: def.schema.properties.utility, ...Object.fromEntries(Object.entries(def.schema.properties).filter(([k]) => k !== "utility")), meter_number: { type: ["string", "null"] } };
  def.schema.required = ["company", "amount_due"]; def.core.vendor = "company";
  const r = recheckRecord(rec, def, { renames: [{ from: ["utility"], to: ["company"] }, { from: ["extensions", "Meter No."], to: ["meter_number"] }], previousRev: schemaRev(before) });
  assert.deepEqual([r.moved, r.converted], [2, 1]);
  const p = r.patch;
  assert.deepEqual([p.data.company, p.data.utility, p.data.meter_number, p.data.amount_due, p.data.extensions], ["Acme Power", undefined, "55123", 61.2, {}]);
  assert.deepEqual([p.core.vendor, p.core.total, p.core.due_date, p.schema_name], ["Acme Power", 61.2, "2026-10-20", "Electric bill"]);
  assert.deepEqual(p.validation.errors, []);
  assert.deepEqual(p.validation.warnings.map((w) => w.path), ["", "company"], "notes from the reading are kept, on the field's new name");
  assert.deepEqual([Object.keys(p.grounding.fields), p.grounding.missing], [["company"], ["kwh_used"]], "highlights follow the rename");
  assert.equal(p.schema_rev, schemaRev(before), "it was read with the type as it was: now it shows as read with an older version");
  assert.notEqual(schemaRev(def), schemaRev(before));
  // again, with nothing to do: no write
  assert.equal(recheckRecord({ ...rec, ...p }, def, {}), null);
  // a required value that is now missing sends it to review; healthcare files are never touched
  const strict = structuredClone(def); strict.schema.required.push("kwh_used");
  const r2 = recheckRecord({ ...rec, ...p, data: { ...p.data, kwh_used: null } }, strict, {});
  assert.equal(r2.patch.needs_review, true); assert.match(r2.patch.review_reasons[0], /1 required value missing/);
  assert.equal(recheckRecord({ ...rec, classification: { method: "parser" } }, def, {}), null);
  // only the name of the type or its mapping changed: the fingerprint of what a reading depends on is the same
  assert.equal(schemaRev({ ...before, name: "Other", core: { kind: "document" }, keywords: [] }), schemaRev(before));
});
