// Unit tests for schema handling, verification, grounding and the dashboard. No model or server needed.
import test from "node:test";
import assert from "node:assert/strict";
import { getDocumentProxy } from "unpdf";
import { strictify, unmapData } from "../lib/schemas.js";
import { validate } from "../lib/validate.js";
import { runChecks } from "../lib/checks.js";
import { computeCore } from "../lib/core.js";
import { buildLayout } from "../lib/layout.js";
import { groundData } from "../lib/ground.js";
import { buildDashboard } from "../lib/dashboard.js";
import { makePdf } from "./helpers/pdf.js";
import { CANNED } from "./helpers/mock-llm.js";
import { normalizeDate, normalizeData } from "../lib/normalize.js";
import { payeeName, deriveFacts } from "../lib/trends.js";
import { pageWindows, reviewReasons } from "../lib/extract.js";
import { readFileSync } from "node:fs";

const builtin = (id) => JSON.parse(readFileSync(new URL(`../schemas/${id}.json`, import.meta.url), "utf8"));

test("strictify: type arrays, validation keywords stripped, free-form maps become key/value arrays", () => {
  const s = strictify(builtin("invoice").schema);
  assert.deepEqual(s.properties.po_number.type, ["string", "null"]);
  assert.equal(s.properties.invoice_number.minLength, undefined);
  assert.equal(s.properties.dates.properties.issue_date.format, undefined);
  assert.equal(s.properties.document_type.const, undefined);
  assert.deepEqual(s.required.sort(), Object.keys(s.properties).sort());   // every property required for the model
  assert.equal(s.properties.extensions.type, "array");                     // {additionalProperties:{type:string}} -> [{key,value}]
  assert.deepEqual(s.properties.extensions.items.required, ["key", "value"]);
  const g = strictify(builtin("receipt").schema).properties.payment_method.properties.type;
  assert.ok(g.enum.includes("cash") && g.enum.includes(null));
});

test("unmapData turns [{key,value}] back into objects and keeps duplicate labels", () => {
  const schema = builtin("generic").schema;
  const out = unmapData(schema, { key_value_pairs: [{ key: "A", value: "1" }, { key: "A", value: "2" }, { key: "__proto__", value: "x" }], extracted_entities: [] });
  assert.deepEqual(out.key_value_pairs, { A: "1", A_: "2", ["__proto__"]: "x" });
  assert.equal(Object.getPrototypeOf(out.key_value_pairs), Object.prototype);
});

test("validate: required, enum, format and range", () => {
  const schema = builtin("invoice").schema;
  const bad = structuredClone(CANNED.invoice);
  bad.extensions = { tax_rate: "8%" };
  bad.invoice_number = null;
  bad.dates.issue_date = "05/01/2026";
  bad.totals.currency = "usd";
  bad.totals.subtotal = -5;
  const v = validate(schema, bad);
  assert.deepEqual(v.errors.map((e) => e.path), ["invoice_number"]);
  const warned = v.warnings.map((w) => w.path);
  for (const p of ["dates.issue_date", "totals.currency", "totals.subtotal"]) assert.ok(warned.includes(p), p);
  assert.deepEqual(validate(schema, Object.assign(structuredClone(CANNED.invoice), { extensions: { a: "b" } })), { errors: [], warnings: [] });
  const r = structuredClone(CANNED.receipt); r.payment_method.type = "bitcoin"; r.extensions = {};
  assert.match(validate(builtin("receipt").schema, r).errors[0].message, /not one of/);
});

test("arithmetic checks catch a misread digit but tolerate rounding", () => {
  const ok = structuredClone(CANNED.invoice);
  assert.deepEqual(runChecks("invoice", ok), []);
  const bad = structuredClone(ok); bad.totals.total_amount = 1926; // 1296 misread
  assert.match(runChecks("invoice", bad)[0].message, /total/i);
  const lines = structuredClone(ok); lines.line_items[0].amount = 90;
  assert.ok(runChecks("invoice", lines).some((w) => /line items add up/.test(w.message)));
  const rounding = structuredClone(ok); rounding.totals.total_amount = 1296.01;
  assert.deepEqual(runChecks("invoice", rounding), []);
  assert.deepEqual(runChecks("receipt", structuredClone(CANNED.receipt)), []);
  assert.deepEqual(runChecks("contract", {}), []);
});

test("computeCore normalises the common fields from any schema's core map", () => {
  const core = computeCore(builtin("invoice"), CANNED.invoice);
  assert.deepEqual({ ...core }, { kind: "payable", title: null, vendor: "Acme Industrial Supply LLC", number: "INV-1042", date: "2026-01-05", due_date: "2026-02-04", period_start: null, period_end: null, total: 1296, ending_balance: null, currency: "USD" });
  const stmt = computeCore(builtin("statement"), CANNED.statement);
  assert.equal(stmt.ending_balance, 3105.5); assert.equal(stmt.date, "2026-10-31");
  assert.equal(computeCore({ id: "x" }, {}), null);
  const odd = computeCore(builtin("receipt"), { merchant_name: "  ", transaction_date: "yesterday", totals: { total_amount: "12", currency: "dollars" } });
  assert.deepEqual([odd.vendor, odd.date, odd.total, odd.currency], [null, null, null, null]);
});

// ---- grounding, against a real PDF text layer
const page = (items) => makePdf([items]);
const layoutOf = async (buf) => buildLayout(await getDocumentProxy(new Uint8Array(buf)));

test("grounding: finds amounts, written dates and phrases; rects are page fractions", async () => {
  const layout = await layoutOf(page([
    { text: "Acme Industrial Supply LLC", x: 54, y: 740, size: 16 },
    { text: "Invoice Date: January 5, 2026", x: 54, y: 700 },
    { text: "Due Date: 02/04/2026", x: 54, y: 680 },
    { text: "Subtotal", x: 360, y: 400 }, { text: "1,200.00", x: 460, y: 400 },
    { text: "Total Due $1,296.00", x: 360, y: 380 },
  ]));
  const g = groundData({ issuer: { name: "Acme Industrial Supply LLC" }, dates: { issue_date: "2026-01-05", due_date: "2026-02-04" }, totals: { subtotal: 1200, total_amount: 1296 }, ghost: "Not On The Page" }, layout);
  assert.equal(g.status, "ok");
  assert.deepEqual(Object.keys(g.fields).sort(), ["dates.due_date", "dates.issue_date", "issuer.name", "totals.subtotal", "totals.total_amount"]);
  assert.deepEqual(g.missing, ["ghost"]);
  for (const f of Object.values(g.fields)) {
    assert.equal(f.page, 1);
    const [x, y, w, h] = f.rect;
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.001 && y + h <= 1.001, JSON.stringify(f));
  }
  // y grows downward: the subtotal (y=400/792 from the bottom) sits lower on the page than the invoice date
  assert.ok(g.fields["totals.subtotal"].rect[1] > g.fields["dates.issue_date"].rect[1]);
  // the amount's box covers just the number, to the right of the "Subtotal" label
  assert.ok(g.fields["totals.subtotal"].rect[0] > 0.7);
});

test("grounding: equal amounts map to different places (line item vs subtotal vs total)", async () => {
  const layout = await layoutOf(page([
    { text: "Widget", x: 54, y: 500 }, { text: "1,000.00", x: 460, y: 500 },
    { text: "Subtotal", x: 360, y: 400 }, { text: "1,000.00", x: 460, y: 400 },
    { text: "Total", x: 360, y: 380 }, { text: "1,000.00", x: 460, y: 380 },
  ]));
  const g = groundData({ totals: { subtotal: 1000, total_amount: 1000 }, line_items: [{ description: "Widget", amount: 1000 }] }, layout);
  const ys = [g.fields["line_items[0].amount"], g.fields["totals.subtotal"], g.fields["totals.total_amount"]].map((f) => f.rect[1]);
  assert.equal(new Set(ys).size, 3);
  assert.ok(ys[0] < ys[1] && ys[1] < ys[2], `top-to-bottom order expected, got ${ys}`);
});

test("grounding: small integers (quantities) are not matched to random digits; no layout means unavailable", async () => {
  const layout = await layoutOf(page([{ text: "Invoice 2 of 5", x: 54, y: 700 }, { text: "Total 12.50", x: 54, y: 680 }]));
  const g = groundData({ quantity: 2, total: 12.5 }, layout);
  assert.deepEqual(Object.keys(g.fields), ["total"]);
  assert.equal(g.attempted, 1);
  assert.equal(groundData({ a: 1 }, null).status, "unavailable");
  assert.equal(groundData({ a: 1 }, []).status, "unavailable");
});

test("grounding: IDs match whole tokens, not fragments inside longer numbers", async () => {
  const layout = await layoutOf(page([{ text: "Ref 11042 and INV-1042", x: 54, y: 700 }]));
  const g = groundData({ number: "INV-1042", other: "1042" }, layout);
  assert.ok(g.fields.number);
  assert.equal(g.fields.other, undefined, "1042 only appears inside 11042 and INV-1042");
});

// ---- dashboard
const meta = (o) => ({ created: "2026-10-01T00:00:00Z", filename: "f.pdf", schema_name: "Receipt", schema_id: "receipt", ...o, core: o.core && { kind: "receipt", vendor: null, number: null, date: null, due_date: null, total: null, currency: "USD", ...o.core } });
const TODAY = "2026-11-15";

test("dashboard: monthly totals, windowing, undated and out-of-window documents", () => {
  const d = buildDashboard([
    meta({ id: "a", core: { vendor: "Shell", date: "2026-11-02", total: 50 } }),
    meta({ id: "b", core: { vendor: "Shell", date: "2026-11-10", total: 25.5 } }),
    meta({ id: "c", core: { vendor: "Costco", date: "2026-09-20", total: 100 } }),
    meta({ id: "d", core: { vendor: "Old", date: "2020-01-01", total: 999 } }),
    meta({ id: "e", core: { vendor: "NoDate", total: 10 } }),
  ], { today: TODAY, months: 3 });
  assert.deepEqual(d.monthly.map((m) => [m.month, m.total, m.count]), [["2026-09", 100, 1], ["2026-10", 0, 0], ["2026-11", 75.5, 2]]);
  assert.equal(d.totals.in_window, 175.5);
  assert.equal(d.totals.this_month, 75.5);
  assert.equal(d.totals.last_month, 0);
  assert.equal(d.totals.change_vs_last_month, null);
  assert.deepEqual(d.totals.undated, { count: 1, total: 10 });
  assert.deepEqual(d.totals.outside_window, { count: 1, total: 999 });
});

test("dashboard: never mixes currencies; most common is the default", () => {
  const docs = [
    meta({ id: "1", core: { date: "2026-11-01", total: 10, currency: "USD" } }),
    meta({ id: "2", core: { date: "2026-11-02", total: 20, currency: "USD" } }),
    meta({ id: "3", core: { date: "2026-11-03", total: 500, currency: "EUR" } }),
    meta({ id: "4", core: { date: "2026-11-03", total: 7 , currency: null } }),
  ];
  const usd = buildDashboard(docs, { today: TODAY });
  assert.equal(usd.currency, "USD"); assert.equal(usd.totals.this_month, 30);
  assert.deepEqual(usd.currencies, ["USD", "EUR", "UNK"]);
  assert.equal(buildDashboard(docs, { today: TODAY, currency: "EUR" }).totals.this_month, 500);
  assert.equal(buildDashboard(docs, { today: TODAY, currency: "UNK" }).totals.this_month, 7);
  assert.equal(buildDashboard(docs, { today: TODAY, currency: "JPY" }).currency, "USD"); // unknown currency falls back
});

test("dashboard: duplicates counted once; vendor spellings merged; statements never count as spend", () => {
  const d = buildDashboard([
    meta({ id: "1", created: "2026-11-01T00:00:00Z", core: { vendor: "ACME Inc.", number: "1", date: "2026-11-01", total: 100 } }),
    meta({ id: "2", created: "2026-11-02T00:00:00Z", core: { vendor: "Acme", number: "1", date: "2026-11-01", total: 100 } }),
    meta({ id: "3", created: "2026-11-03T00:00:00Z", core: { vendor: "Acme", number: "2", date: "2026-11-05", total: 50 } }),
    meta({ id: "4", schema_id: "statement", core: { kind: "statement", vendor: "Bank", date: "2026-11-01", period_end: "2026-10-31", ending_balance: 999, total: null } }),
  ], { today: TODAY });
  assert.equal(d.totals.duplicates_ignored, 1);
  assert.equal(d.totals.in_window, 150);
  assert.deepEqual(d.vendors.map((v) => [v.vendor, v.count, v.total]), [["ACME Inc.", 2, 150]].map(([, c, t]) => [d.vendors[0].vendor, c, t]));
  assert.equal(d.vendors.length, 1);
  assert.deepEqual(d.statements.map((x) => [x.institution, x.ending_balance]), [["Bank", 999]]);
});

test("dashboard: payments (overdue / due soon / later), paid hidden; review queue honours 'reviewed'", () => {
  const inv = (id, due, extra = {}) => meta({ id, schema_id: "invoice", ...extra, core: { kind: "payable", vendor: `V${id}`, number: id, date: "2026-11-01", due_date: due, total: 10 } });
  const d = buildDashboard([
    inv("late", "2026-11-10"), inv("today", "2026-11-15"), inv("soon", "2026-12-15"), inv("later", "2026-12-16"),
    inv("paid", "2026-11-01", { paid: true }), inv("nodue", null),
    meta({ id: "r1", needs_review: true, review_reasons: ["x"], classification: { routed_to_generic: true, type: "invoice" } }),
    meta({ id: "r2", needs_review: true, reviewed: true }),
  ], { today: TODAY });
  assert.deepEqual(d.payments.overdue.map((p) => [p.id, p.days_until_due]), [["late", -5]]);
  assert.deepEqual(d.payments.due_soon.map((p) => [p.id, p.days_until_due]), [["today", 0], ["soon", 30]]);
  assert.equal(d.payments.later, 1);
  assert.deepEqual(d.review.map((r) => [r.id, r.suggested]), [["r1", "invoice"]]);
  assert.equal(d.totals.needs_review, 1);
});

test("dashboard: empty input is fine", () => {
  const d = buildDashboard([], { today: TODAY });
  assert.equal(d.currency, null); assert.equal(d.monthly.length, 12); assert.equal(d.totals.documents, 0);
});

// ---- date repair, statement category, generic schema
const decoded = (id) => unmapData(builtin(id).schema, structuredClone(CANNED[id])); // what the pipeline holds after decoding the model's key/value arrays
test("normalizeDate pads year-first dates and leaves ambiguous or unrelated text alone", () => {
  assert.equal(normalizeDate("2026-05-4"), "2026-05-04");
  assert.equal(normalizeDate("2026-5-4"), "2026-05-04");
  assert.equal(normalizeDate("2026/5/04"), "2026-05-04");
  assert.equal(normalizeDate(" 2026.12.9 "), "2026-12-09");
  assert.equal(normalizeDate("2026-05-04"), "2026-05-04");
  for (const keep of ["05/04/2026", "4 May 2026", "May 4", "2026-05", "20260504", "2026-5-4T10:00"]) assert.equal(normalizeDate(keep), keep);
  assert.equal(normalizeDate("2026-02-30"), "2026-02-30", "padding only: an impossible date is for the validator to report");
});

test("normalizeData repairs every format:date value (nested, arrays, maps) and nothing else; the reported statement error is gone", () => {
  const schema = builtin("statement").schema;
  const data = decoded("statement");
  data.line_items[0] = { date: "2026-05-4", description: "2026-5-4 is also a description", category: "debit", amount: -5, balance: null };
  data.period_start = "2026-5-1";
  const before = validate(schema, data);
  assert.ok(before.warnings.some((w) => w.path === "line_items[0].date" && /not a valid date/.test(w.message)), "the unpadded date is reported as invalid");
  normalizeData(schema, data);
  assert.equal(data.line_items[0].date, "2026-05-04");
  assert.equal(data.period_start, "2026-05-01");
  assert.equal(data.line_items[0].description, "2026-5-4 is also a description", "free text is not a date field");
  assert.deepEqual(validate(schema, data).warnings, []);
  const inv = structuredClone(CANNED.invoice); inv.dates.issue_date = "2026-1-5";
  normalizeData(builtin("invoice").schema, inv);
  assert.equal(inv.dates.issue_date, "2026-01-05");
  assert.equal(normalizeData(schema, { line_items: null }).line_items, null);
});

test("statement schema: line items carry a credit/debit category that is enforced and nullable for the model", () => {
  const schema = builtin("statement").schema;
  const item = schema.properties.line_items.items.properties.category;
  assert.deepEqual(item.enum, ["credit", "debit"]);
  const strict = strictify(schema).properties.line_items.items.properties.category;
  assert.deepEqual(strict.type, ["string", "null"]); assert.deepEqual(strict.enum, ["credit", "debit", null]);
  assert.deepEqual(validate(schema, decoded("statement")).errors, []);
  const bad = decoded("statement"); bad.line_items[1].category = "withdrawal";
  assert.match(validate(schema, bad).errors[0].message, /not one of: credit, debit/);
  const none = decoded("statement"); none.line_items[1].category = null;
  assert.deepEqual(validate(schema, none).errors, []);
});

test("generic schema: comprehensive, nothing required at any level, valid for the model and for old-shaped results", () => {
  const def = builtin("generic");
  const props = Object.keys(def.schema.properties);
  for (const k of ["document_kind", "issuer", "recipient", "parties", "dates", "amounts", "identifiers", "sections", "tables", "action_items", "signatories", "reference_number", "extensions"]) assert.ok(props.includes(k), k);
  // it takes any document, so nothing it lacks is an error: no amount, no signatory's name, not even a title
  const blank = decoded("generic");
  Object.assign(blank, { title: null, summary: null, amounts: [{ label: "Fee", amount: null, currency: null }], signatories: [{ name: null, role: null, date: null }], dates: [{ label: "Due", date: null }], parties: [{ name: null, role: "tenant" }] });
  assert.deepEqual(validate(def.schema, blank), { errors: [], warnings: [] });
  assert.deepEqual(validate(def.schema, {}), { errors: [], warnings: [] });
  assert.deepEqual(reviewReasons({ method: "manual", type: "generic", confidence: 1 }, validate(def.schema, blank), []), []);
  const strict = strictify(def.schema);
  assert.deepEqual(strict.required.sort(), Object.keys(strict.properties).sort());
  assert.equal(strict.properties.tables.items.properties.rows.items.type, "array", "table rows are arrays of cells");
  assert.deepEqual(validate(def.schema, decoded("generic")), { errors: [], warnings: [] });
  const old = { document_type: "generic", title: "T", summary: "S", key_value_pairs: { a: "b" }, extracted_entities: [] }; // shape from before the expansion
  assert.deepEqual(validate(def.schema, old), { errors: [], warnings: [] });
  const bad = decoded("generic"); bad.document_kind = "poem"; bad.dates = [{ label: "x", date: "soon" }];
  assert.match(validate(def.schema, bad).errors[0].message, /not one of/);
  assert.ok(validate(def.schema, bad).warnings.some((w) => w.path === "dates[0].date"));
  const round = unmapData(def.schema, structuredClone({ ...CANNED.generic, extensions: [{ key: "k", value: "v" }] }));
  assert.deepEqual(round.extensions, { k: "v" }); assert.deepEqual(round.key_value_pairs, { "Hearing Date": "2026-05-12", Clerk: "Maria Alvarez" });
  assert.equal(computeCore(def, CANNED.generic).vendor, "City Clerk");
});

// ---- trend analytics
test("payeeName: drops the transaction-type prefix and cuts at store numbers", () => {
  const cases = {
    "Debit Card Purchase - GREEN'S #4410 SPRINGFIELD, OH": "GREEN'S",
    "Debit Card Purchase - CORNER K # 08114 SPRINGFIELD, OH US": "CORNER K",
    "Deposit from ACME WIDGETS Payroll Credit": "ACME WIDGETS Payroll",
    "Withdrawal to 101 Goal Savings XXXXXXX1234": "101 Goal Savings",
    "Check Deposit (Mobile)": "Check Deposit (Mobile)",
    "ACH Withdrawal NETFLIX.COM": "NETFLIX.COM",
    "7-ELEVEN 1234": "7-ELEVEN",
    "Withdrawal from Pacific Power & Light 8005551212": "Pacific Power & Light",
    "Purchase AT&T & Sons Hardware Supply Co": "AT&T & Sons Hardware",
    "Debit Card Purchase - TOM & #5": "TOM",
    "": "Unknown",
  };
  for (const [from, to] of Object.entries(cases)) assert.equal(payeeName(from), to, from);
});

test("deriveFacts (statement): direction from category, else sign; balance rows skipped; unpadded dates repaired", () => {
  const rec = (items) => ({ schema_id: "statement", data: { period_end: "2026-05-31", account_last_four: "1234", account_name: "Checking", line_items: items } });
  const f = deriveFacts(rec([
    { date: "2026-05-4", description: "Debit Card Purchase - FRESHWAY 70001 SPRINGFIELD", category: "debit", amount: 45 },   // unsigned amount + category
    { date: "2026-05-05", description: "Deposit from ACME Payroll", category: "credit", amount: 100 },
    { date: "2026-05-06", description: "Refund", category: null, amount: 12.5 },                                         // no category: positive = in
    { date: "2026-05-07", description: "ATM", category: null, amount: -20 },                                            // no category: negative = out
    { date: "2026-05-07", description: "Odd", category: "credit", amount: -30 },                                        // category wins over a stray sign
    { date: "2026-05-01", description: "Opening Balance", category: "credit", amount: 1875.4 },
    { date: "not a date", description: "Fee", category: "debit", amount: 3 },                                           // falls back to the period end
    { date: "2026-05-08", description: "Zero", category: "debit", amount: 0 },
  ])).statement;
  assert.deepEqual(f.txns.map((t) => [t.d, t.a, t.p]), [
    ["2026-05-04", -45, "FRESHWAY"], ["2026-05-05", 100, "ACME Payroll"], ["2026-05-06", 12.5, "Refund"], ["2026-05-07", -20, "ATM"], ["2026-05-07", 30, "Odd"], ["2026-05-31", -3, "Fee"],
  ]);
  assert.equal(f.last4, "1234");
  assert.equal(deriveFacts({ schema_id: "invoice", data: {} }), null);
  assert.equal(deriveFacts({ schema_id: "statement" }), null);
  const r = deriveFacts({ schema_id: "receipt", data: { line_items: [{ amount: 5, category: " Groceries " }, { amount: 2, category: null }, { amount: -1, category: "x" }, { amount: "3" }] } }).receipt;
  assert.deepEqual(r.items, [{ c: "groceries", a: 5 }, { c: null, a: 2 }]);
});

const stmt = (id, o) => ({
  id, created: o.created ?? "2026-10-01T00:00:00Z", filename: `${id}.pdf`, schema_id: "statement", schema_name: "Statement",
  core: { kind: "statement", vendor: "Bank", date: o.end, period_start: o.start, period_end: o.end, ending_balance: o.balance ?? 1000, currency: o.cur ?? "USD", title: null, number: null, due_date: null, total: null },
  facts: { statement: { last4: o.last4 ?? "1111", name: null, txns: o.txns } },
});
const T = (d, a, p) => ({ d, a, p });

test("trends (statements): money in/out per month, averages skip the partial current month, gaps called out", () => {
  const d = buildDashboard([
    stmt("jan", { start: "2026-01-01", end: "2026-01-31", balance: 100, txns: [T("2026-01-03", 1000, "Pay"), T("2026-01-05", -400, "Rent")] }),
    stmt("mar", { start: "2026-03-01", end: "2026-03-31", balance: 300, txns: [T("2026-03-03", 1000, "Pay"), T("2026-03-05", -500, "Rent"), T("2026-03-09", -100, "Shop")] }),
    stmt("nov", { start: "2026-11-01", end: "2026-11-10", balance: 50, txns: [T("2026-11-02", 10, "Tiny")] }),
  ], { today: "2026-11-15", months: 12 }).trends.statements;
  const by = Object.fromEntries(d.monthly.map((r) => [r.month, r]));
  assert.deepEqual([by["2026-01"].inflow, by["2026-01"].outflow, by["2026-01"].net], [1000, 400, 600]);
  assert.deepEqual([by["2026-03"].inflow, by["2026-03"].outflow, by["2026-03"].count], [1000, 600, 3]);
  assert.equal(by["2026-02"].count, 0);
  assert.equal(d.kpis.months_with_data, 2, "November is partial and ignored for the averages");
  assert.deepEqual([d.kpis.avg_in, d.kpis.avg_out, d.kpis.avg_net, d.kpis.savings_rate], [1000, 500, 500, 50]);
  assert.deepEqual(d.gaps, [{ account: "Bank …1111", months: ["2026-02", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"] }], "between the first and last statement, every month without one");
  const line = d.balances.series[0];
  assert.deepEqual([line.points[0], line.points[1], line.points[2]].map((v) => v ?? null), [null, 100, null], "window starts Dec 2025: Jan is index 1");
  assert.equal(line.points[d.monthly.findIndex((r) => r.month === "2026-03")], 300);
});

test("trends (statements): duplicates and overlapping statements count once; accounts keep their colour; currencies stay apart", () => {
  const a = stmt("a", { start: "2026-05-01", end: "2026-05-31", created: "2026-06-01T00:00:00Z", txns: [T("2026-05-04", -10, "Cafe"), T("2026-05-04", -10, "Cafe")] });
  const dupe = stmt("a2", { start: "2026-05-01", end: "2026-05-31", created: "2026-06-02T00:00:00Z", txns: [T("2026-05-04", -10, "Cafe"), T("2026-05-04", -10, "Cafe")] });
  const overlap = stmt("b", { start: "2026-05-15", end: "2026-06-14", end2: 0, balance: 900, created: "2026-06-03T00:00:00Z", txns: [T("2026-05-04", -10, "Cafe"), T("2026-05-20", -7, "Bus")] });
  const savings = stmt("c", { start: "2026-05-01", end: "2026-05-31", last4: "2222", balance: 5000, txns: [] });
  const euro = stmt("e", { start: "2026-05-01", end: "2026-05-31", last4: "3333", cur: "EUR", balance: 77, txns: [T("2026-05-04", -1, "Kiosk")] });
  const d = buildDashboard([a, dupe, overlap, savings, euro], { today: "2026-11-15", months: 12 });
  const t = d.trends.statements;
  assert.equal(t.count, 3, "a2 is a duplicate of a (same account and period); EUR excluded");
  const may = t.monthly.find((r) => r.month === "2026-05");
  assert.equal(may.outflow, 27, "two cafes inside one statement stay; the cafe repeated in overlapping statement b is ignored; bus counts");
  assert.equal(t.overlapping_transactions_ignored, 1);
  assert.deepEqual(t.balances.series.map((s) => [s.label, s.color]), [["Bank …1111", 0], ["Bank …2222", 1]]);
  const eur = buildDashboard([a, dupe, overlap, savings, euro], { today: "2026-11-15", currency: "EUR" });
  assert.equal(eur.currency, "EUR"); assert.equal(eur.trends.statements.count, 1);
  assert.deepEqual(eur.trends.statements.balances.series.map((s) => [s.label, s.color]), [["Bank …3333", 2]], "colour follows the account, not its row in the filtered list");
  assert.deepEqual(d.currencies, ["USD", "EUR"], "statements add their currency to the filter");
  assert.equal(d.statements.length, 3, "latest balance per account, not per institution");
});

test("trends (statements): top payees, income sources and recurring charges", () => {
  const months = ["2026-06", "2026-07", "2026-08", "2026-09"];
  const txns = months.flatMap((m, i) => [
    T(`${m}-01`, -1500, "LANDLORD LLC"), T(`${m}-02`, -15.49, "NETFLIX.COM"), T(`${m}-03`, 2000, "ACME PAYROLL"),
    T(`${m}-04`, -(20 + i * 40), "GROCERY MART"), T(`${m}-18`, -(20 + i * 40), "GROCERY MART"), // twice a month and uneven: not recurring
    T(`${m}-09`, [-900, -300, -20, -500][i], "GYM"),                                             // once a month but all over the place: not recurring
  ]);
  const t = buildDashboard([stmt("s", { start: "2026-06-01", end: "2026-09-30", txns })], { today: "2026-11-15", months: 12 }).trends.statements;
  assert.deepEqual(t.payees.slice(0, 2).map((p) => [p.payee, p.total]), [["LANDLORD LLC", 6000], ["GYM", 1720]]);
  assert.deepEqual(t.sources.map((p) => [p.payee, p.total, p.months]), [["ACME PAYROLL", 8000, 4]]);
  assert.deepEqual(t.recurring.map((r) => [r.payee, r.typical, r.months]), [["LANDLORD LLC", 1500, 4], ["NETFLIX.COM", 15.49, 4]]);
});

test("trends (receipts): monthly spend, categories, merchants compare complete months; no receipts means null", () => {
  const rc = (id, vendor, date, total, items) => ({ id, created: "2026-10-01T00:00:00Z", filename: `${id}.pdf`, schema_id: "receipt", schema_name: "Receipt",
    core: { kind: "receipt", vendor, date, total, currency: "USD", title: null, number: id, due_date: null }, facts: { receipt: { items } } });
  const docs = [
    rc("1", "Shell", "2026-07-02", 50, [{ c: "fuel", a: 50 }]), rc("2", "Shell", "2026-08-02", 50, [{ c: "fuel", a: 50 }]), rc("3", "Shell", "2026-09-02", 100, [{ c: "fuel", a: 100 }]),
    rc("4", "Shell", "2026-10-02", 100, [{ c: "fuel", a: 100 }]), rc("5", "Cafe", "2026-10-03", 10, [{ c: null, a: 10 }]),
    rc("6", "Shell", "2026-11-05", 5, []),                                         // current month: partial, left out of the comparison
  ];
  const d = buildDashboard(docs, { today: "2026-11-15", months: 12 });
  const t = d.trends.receipts;
  assert.equal(t.in_window, 6); assert.equal(t.kpis.total, 315);
  assert.deepEqual(t.monthly.slice(-5).map((r) => [r.month, r.total, r.count, r.average]), [["2026-07", 50, 1, 50], ["2026-08", 50, 1, 50], ["2026-09", 100, 1, 100], ["2026-10", 110, 2, 55], ["2026-11", 5, 1, 5]]);
  assert.equal(t.window_half, 3);
  const shell = t.merchants.find((m) => m.vendor === "Shell");
  assert.deepEqual([shell.recent, shell.prior, shell.change_pct], [250, 50, 400], "Aug+Sep+Oct = 250 vs May+Jun+Jul = 50; November (partial) is left out");
  assert.equal(t.kpis.largest.total, 100);
  assert.deepEqual(t.categories.map((c) => [c.category, c.total]), [["fuel", 300], ["uncategorised", 10]]);
  assert.equal(t.itemised_receipts, 5);
  const plain = buildDashboard([rc("9", "Cafe", "2026-10-03", 10, [{ c: null, a: 10 }])], { today: "2026-11-15" }).trends.receipts;
  assert.deepEqual(plain.categories, [], "everything uncategorised: no one-bar chart");
  assert.equal(buildDashboard([], { today: "2026-11-15" }).trends.receipts, null);
  assert.equal(buildDashboard([], { today: "2026-11-15" }).trends.statements, null);
});

// ---- missing-transaction check and long-table windows
const rows = (spec, start = 1000) => { let bal = start; return spec.map(([date, desc, amt, cat]) => ({ date, description: desc, category: cat ?? null, amount: amt, balance: (bal = Math.round((bal + (cat === "debit" ? -Math.abs(amt) : cat === "credit" ? Math.abs(amt) : amt)) * 100) / 100) })); };
const GOOD = [["2026-03-01", "Pay", 500], ["2026-03-02", "Rent", -300], ["2026-03-03", "Food", -20.5], ["2026-03-04", "Gas", -40], ["2026-03-05", "Refund", 12.25]];

test("statement check: a dropped row breaks the running balance and is reported where it happened", () => {
  assert.deepEqual(runChecks("statement", { line_items: rows(GOOD) }), []);
  const dropped = rows(GOOD); dropped.splice(2, 1); // the model skipped "Food"
  const w = runChecks("statement", { line_items: dropped });
  assert.equal(w.length, 1);
  assert.equal(w[0].path, "line_items[2]"); assert.equal(w[0].missing, true);
  assert.match(w[0].message, /transactions may be missing before it/); assert.match(w[0].message, /"Gas \(2026-03-04\)"/);
  const many = rows(GOOD); many.splice(1, 1); many.splice(2, 1); // Rent and Gas both skipped: two places where the balance jumps
  assert.match(runChecks("statement", { line_items: many })[0].message, /2 places like this in total/);
});

test("statement check: direction comes from the category; rows without balances, unsigned amounts and tiny rounding are fine", () => {
  const unsigned = rows([["2026-03-01", "Pay", 500, "credit"], ["2026-03-02", "Rent", 300, "debit"], ["2026-03-03", "Food", 20.5, "debit"]]); // amounts printed without signs
  assert.deepEqual(runChecks("statement", { line_items: unsigned }), []);
  const noBalance = rows(GOOD).map((x) => ({ ...x, balance: null }));
  assert.deepEqual(runChecks("statement", { line_items: noBalance }), [], "nothing to compare, nothing claimed");
  const gap = rows(GOOD); gap[2].balance = null; gap.splice(3, 1);
  assert.deepEqual(runChecks("statement", { line_items: gap }), [], "a row without a balance restarts the chain instead of guessing");
  const rounding = rows(GOOD); rounding[3].balance += 0.01;
  assert.deepEqual(runChecks("statement", { line_items: rounding }), []);
  assert.deepEqual(runChecks("statement", {}), []); assert.deepEqual(runChecks("statement", { line_items: null }), []);
});

test("a missing-rows warning gets its own review reason", () => {
  const miss = [{ missing: true, check: true, message: "x" }], sums = [{ check: true, message: "y" }];
  assert.match(reviewReasons({}, { errors: [] }, miss)[0], /Transactions may be missing/);
  assert.deepEqual(reviewReasons({}, { errors: [] }, sums), ["The numbers on this document do not add up"]);
  assert.equal(reviewReasons({}, { errors: [] }, [...miss, ...sums]).length, 2);
});

test("pageWindows: page-aligned, within budget, an oversize page gets its own window", () => {
  const pages = ["a".repeat(1000), "b".repeat(1000), "c".repeat(1000), "d".repeat(5000), "e".repeat(10)];
  assert.deepEqual(pageWindows(pages, 2500), [{ from: 0, to: 1, chars: 2000 }, { from: 2, to: 2, chars: 1000 }, { from: 3, to: 3, chars: 5000 }, { from: 4, to: 4, chars: 10 }]);
  assert.deepEqual(pageWindows(pages, 100000).length, 1);
  assert.deepEqual(pageWindows([], 1000), []);
});
