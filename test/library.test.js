// Unit tests for the library's pieces: the schema builder's field model, tags, password hashing, per-type trends.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { schemaToFields, fieldsToSchema, tryFields, fieldProblems, scalarPaths, slugKey } from "../public/fields.js";
import { normalizeTags, matchesTags, tagCounts, suggestTags, parseTagParam } from "../lib/tags.js";
import { hashPassword, verifyPassword, generatePassword, checkPasswordPolicy } from "../lib/users.js";
import { toDefinition } from "../lib/suggest.js";
import { numericFields, deriveFacts, dateFields } from "../lib/trends.js";
import { buildHome, sanitizeLayout, DEFAULT_LAYOUT } from "../lib/home.js";
import { buildDashboard } from "../lib/dashboard.js";

const BUILTIN = new URL("../schemas/", import.meta.url);

test("builder: every built-in schema opens in the builder and saves back unchanged (nothing it can't show is lost)", () => {
  for (const f of readdirSync(BUILTIN)) {
    const s = JSON.parse(readFileSync(new URL(f, BUILTIN), "utf8")).schema;
    const conv = tryFields(s);
    assert.ok(conv, f);
    assert.deepEqual(fieldsToSchema(conv.fields, conv.extra), s, f);
  }
});

test("builder: field types map to JSON Schema, and back", () => {
  const fields = [
    { key: "vendor", type: "text", description: "Who", required: true },
    { key: "status", type: "text", description: "", required: false, choices: ["open", "closed"] },
    { key: "when", type: "date", description: "", required: true },
    { key: "kwh", type: "number", description: "", required: false },
    { key: "pages", type: "integer", description: "", required: false },
    { key: "paid", type: "boolean", description: "", required: false },
    { key: "labels", type: "list", item: "text", description: "", required: false },
    { key: "rows", type: "table", description: "Readings", required: false, fields: [{ key: "on", type: "date", description: "", required: true }, { key: "value", type: "number", description: "", required: false }] },
    { key: "address", type: "group", description: "", required: false, fields: [{ key: "city", type: "text", description: "", required: false }] },
    { key: "extensions", type: "map", item: "text", description: "Other", required: false },
  ];
  const s = fieldsToSchema(fields);
  assert.deepEqual(s.required, ["vendor", "when"]);
  assert.deepEqual(s.properties.status, { type: "string", enum: ["open", "closed"] });
  assert.deepEqual(s.properties.when, { type: "string", format: "date" });
  assert.deepEqual(s.properties.labels, { type: "array", items: { type: "string" } });
  assert.deepEqual(s.properties.rows, { type: "array", description: "Readings", items: { type: "object", properties: { on: { type: "string", format: "date" }, value: { type: "number" } }, required: ["on"] } });
  assert.deepEqual(s.properties.extensions, { type: "object", additionalProperties: { type: "string" }, description: "Other" });
  assert.deepEqual(schemaToFields(s).fields, fields);
  assert.deepEqual(scalarPaths(fields).map((p) => p.path), ["vendor", "status", "when", "kwh", "pages", "paid", "address.city"]);
});

test("builder: rules it has no control for are kept; shapes it can't show become an editable raw field", () => {
  const s = { type: "object", properties: {
    code: { type: "string", pattern: "^[A-Z]{3}$", minLength: 3 },
    grid: { type: "array", items: { type: "array", items: { type: "string" } } },
  } };
  const { fields } = schemaToFields(s);
  assert.deepEqual(fields[0].extra, { pattern: "^[A-Z]{3}$", minLength: 3 });
  assert.equal(fields[1].type, "raw");
  assert.deepEqual(fieldsToSchema(fields), s);
});

test("builder: problems are reported in plain words", () => {
  assert.deepEqual(fieldProblems([]), ["The schema needs at least one field"]);
  const p = fieldProblems([{ key: "a b", type: "text" }, { key: "x", type: "text" }, { key: "x", type: "text" }, { key: "", type: "text" }, { key: "t", type: "table", fields: [] }]);
  assert.ok(p.some((x) => /letters, digits and _/.test(x)));
  assert.ok(p.some((x) => /used twice/.test(x)));
  assert.ok(p.some((x) => /has no name/.test(x)));
  assert.ok(p.some((x) => /t\. needs at least one field/.test(x)));
  assert.equal(slugKey("Account number (last 4)"), "account_number_last_4");
  assert.equal(slugKey("2nd reading"), "f_2nd_reading");
  assert.equal(slugKey("Café total"), "cafe_total");
});

test("AI suggestion: statement kind needs an ending balance; ids are unique and valid", () => {
  const out = { name: "!!!", description: "x", keywords: [], kind: "statement",
    fields: [{ name: "Bank", type: "text", description: "", required: true, columns: [] }, { name: "Closing balance", type: "number", description: "", required: false, columns: [] }, { name: "Period end", type: "date", description: "", required: false, columns: [] }],
    dashboard: { vendor: "bank", date: "period_end", total: null, currency: null, number: null, due_date: null, ending_balance: "closing_balance" } };
  const { definition } = toDefinition(out, new Set(["new-document-type"]));
  assert.equal(definition.id, "custom-type");
  assert.equal(definition.name, "!!!");
  // a statement is given what its checks and charts need when the model left it out: a currency, the period's start, an opening balance
  assert.deepEqual(definition.core, { kind: "statement", vendor: "bank", date: "period_end", ending_balance: "closing_balance", currency: "currency", period_start: "period_start", period_end: "period_end" });
  assert.deepEqual(Object.keys(definition.schema.properties), ["bank", "closing_balance", "period_end", "currency", "period_start", "starting_balance", "extensions"]);
  // the balance is found by its name even when the model's own mapping left it out...
  assert.equal(toDefinition({ ...out, dashboard: { ...out.dashboard, ending_balance: null } }).definition.core.ending_balance, "closing_balance");
  // ...and with no balance at all it is not a statement
  const noBal = toDefinition({ ...out, name: "Bank letter", fields: out.fields.filter((f) => f.name !== "Closing balance"), dashboard: { ...out.dashboard, ending_balance: null } }, new Set(["bank-letter"])).definition;
  assert.equal(noBal.core.kind, "document");
  assert.equal(noBal.id, "bank-letter-2");
  assert.throws(() => toDefinition({ ...out, fields: [] }), /did not suggest any fields/);
});

test("tags: tidy, case-insensitive, bounded; matching any/all; counts; suggestions tell two accounts apart", () => {
  assert.deepEqual(normalizeTags([" Checking ", "checking", "Tax\nes", "a,b", ""]), ["Checking", "Tax es", "a b"]);
  assert.throws(() => normalizeTags("x"), /array/);
  assert.throws(() => normalizeTags([1]), /array of strings/);
  assert.deepEqual(parseTagParam(" a, ,B "), ["a", "B"]);
  const r = { tags: ["Checking", "2026"] };
  assert.ok(matchesTags(r, ["checking"]));
  assert.ok(matchesTags(r, ["savings", "2026"]));
  assert.ok(!matchesTags(r, ["savings", "2026"], "all"));
  assert.ok(matchesTags(r, []));
  assert.ok(!matchesTags({}, ["x"]));
  assert.deepEqual(tagCounts([{ tags: ["Work"] }, { tags: ["work", "Home"] }, { tags: ["Work"] }]), [{ tag: "Work", count: 3 }, { tag: "Home", count: 1 }]);

  const stmt = (last4, tags = []) => ({ tags, core: { kind: "statement", vendor: "Meridian Bank, N.A.", date: "2026-05-31" }, facts: { statement: { last4 } } });
  assert.deepEqual(suggestTags(stmt("1234")), ["Meridian Bank …1234", "Meridian Bank", "2026"]);
  assert.deepEqual(suggestTags(stmt("9876")), ["Meridian Bank …9876", "Meridian Bank", "2026"]);
  assert.deepEqual(suggestTags(stmt("1234", ["meridian bank …1234"])), ["Meridian Bank", "2026"]); // already applied
  assert.deepEqual(suggestTags(stmt("1234"), ["MERIDIAN BANK"]), ["Meridian Bank …1234", "MERIDIAN BANK", "2026"]); // existing spelling wins
  assert.deepEqual(suggestTags({ core: { kind: "receipt", vendor: "Blue Door Bistro", date: "2026-10-28" } }), ["Blue Door Bistro", "2026"]);
  assert.deepEqual(suggestTags({}), []);
});

test("passwords: scrypt hashes verify, are salted, and the policy refuses short, repetitive or username-based ones", async () => {
  const h1 = await hashPassword("correct horse battery");
  const h2 = await hashPassword("correct horse battery");
  assert.notEqual(h1, h2);
  assert.ok(await verifyPassword("correct horse battery", h1));
  assert.ok(!(await verifyPassword("correct horse batterY", h1)));
  assert.ok(!(await verifyPassword("x", "not-a-hash")));
  assert.throws(() => checkPasswordPolicy("short"), /at least 12/);
  assert.throws(() => checkPasswordPolicy("abababababababab"), /repetitive/);
  assert.throws(() => checkPasswordPolicy("my name is robin!", "Robin"), /username/);
  assert.doesNotThrow(() => checkPasswordPolicy("plenty long and varied"));
  const g = generatePassword();
  assert.match(g, /^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){3}$/);
  assert.doesNotThrow(() => checkPasswordPolicy(g));
  assert.doesNotMatch(g, /[0O1lI]/); // nothing easy to misread
});

test("numbers on any document type are kept as facts; bills of a custom type count as invoices", () => {
  assert.deepEqual(numericFields({ a: 1, b: { c: 2.5, d: "x" }, rows: [{ n: 5 }], e: null, f: Infinity }), { a: 1, "b.c": 2.5 });
  assert.equal(numericFields({ a: "1" }), null);
  const bill = (id, date, kwh, amount, created = `${date}T12:00:00Z`) => ({
    id, created, schema_id: "electric", schema_name: "Electric bill", tags: [],
    core: { kind: "payable", vendor: "Acme Power", date, total: amount, currency: "USD" }, facts: deriveFacts({ schema_id: "electric", data: { kwh, amount_due: amount, readings: [{ v: 1 }] } }),
  });
  const metas = [bill("a", "2026-08-03", 400, 60), bill("b", "2026-09-02", 420, 63), bill("c", "2026-09-20", 10, 2), bill("d", "2026-10-01", 380, 57)];
  const nodate = { id: "e", created: "2026-10-15T00:00:00Z", schema_id: "electric", schema_name: "Electric bill", core: { kind: "payable", vendor: null, date: null, total: null }, facts: null };
  const d = buildDashboard([...metas, nodate], { months: 6, today: "2026-10-20" });
  // the same bills count as invoices too (kind payable)
  assert.equal(d.trends.invoices.kpis.outstanding, 182);
  assert.equal(d.trends.invoices.kpis.overdue, 0);
});

test("date facts: calendar dates outside tables, unpadded ones repaired, anything else ignored", () => {
  assert.deepEqual(dateFields({ policy: { expiration_date: "2027-1-5", number: "2026-01-01x" }, issued: "2026-02-30", rows: [{ date: "2026-01-01" }], note: "May 4" }),
    { "policy.expiration_date": "2027-01-05" });
  assert.equal(dateFields({ a: 1 }), null);
  assert.deepEqual(deriveFacts({ schema_id: "x", data: { renewal_date: "2026-12-01" } }).dates, { renewal_date: "2026-12-01" });
});

test("home: upcoming dates from any type, paid bills dropped, past-only fields ignored; type colours follow the type", () => {
  const today = "2026-11-03";
  const meta = (id, schema_id, extra) => ({ id, schema_id, schema_name: schema_id, filename: `${id}.pdf`, created: "2026-11-01T00:00:00Z", ...extra });
  const all = [
    meta("pol", "insurance", { core: { kind: "document", vendor: "Acme Insurance", date: "2025-12-01" }, facts: { dates: { "policy.expiration_date": "2026-12-01", issue_date: "2026-11-10" } } }),
    meta("bill", "invoice", { core: { kind: "payable", vendor: "Power Co", due_date: "2026-10-30", total: 80, currency: "USD" }, facts: { dates: { due_date: "2026-10-30" } } }),
    meta("paid", "invoice", { paid: true, core: { kind: "payable", vendor: "Water Co", due_date: "2026-11-10", total: 20, currency: "USD" } }),
    meta("old", "letter", { core: { kind: "document", date: "2026-01-01" }, facts: { dates: { follow_up_date: "2026-09-01" } } }),
    ...Array.from({ length: 3 }, (_, i) => meta(`s${i}`, "statement", { core: { kind: "statement", vendor: "Bank", period_end: `2026-0${i + 1}-28` }, facts: { numbers: { ending_balance: 100 * (i + 1) } } })),
  ];
  const layout = sanitizeLayout([...DEFAULT_LAYOUT, { id: "summary", type: "summary" }, { id: "activity", type: "activity" }, { id: "b", type: "metric", options: { schema_id: "statement", field: "ending_balance", agg: "latest" } }]);
  const out = buildHome(all, all, layout, { months: 12, today });
  const up = out.data.upcoming;
  assert.deepEqual(up.items.map((x) => [x.id, x.field, x.days, x.kind]), [["bill", "due_date", -4, "payment"], ["pol", "policy.expiration_date", 28, "date"]]);
  assert.equal(up.overdue, 1);
  assert.equal(out.data.summary.coming_up, 1);
  assert.equal(out.data.b.value, 300);
  assert.deepEqual(out.data.b.previous, { value: 200, date: "2026-02-28" });
  // the statement keeps slot 0 even when a filter leaves only other types
  const slotOf = (o, k) => o.data.activity.series.find((s) => s.key === k)?.slot;
  assert.equal(slotOf(out, "statement"), 0);
  const onlyInvoices = buildHome(all.filter((m) => m.schema_id === "invoice"), all, layout, { months: 12, today });
  assert.equal(slotOf(onlyInvoices, "invoice"), 1);
});

test("insights: late and missing recurring documents, unusual values, new senders, spending vs usual", async () => {
  const { buildInsights } = await import("../lib/insights.js");
  const today = "2026-11-20";
  const stmt = (mo, bal, last4 = "1111") => ({ id: `s${mo}${last4}`, schema_id: "statement", schema_name: "Statement", filename: `${mo}.pdf`, created: `2026-${mo}-02T00:00:00Z`,
    core: { kind: "statement", vendor: "Bank", period_end: `2026-${mo}-28`, ending_balance: bal, currency: "USD" }, facts: { statement: { last4 }, numbers: { ending_balance: bal } } });
  const metas = [
    // monthly, Jan..Sep with May missing, Mar unusual; the next (Oct) is late by Nov 20
    ...["01", "02", "03", "04", "06", "07", "08", "09"].map((mo) => stmt(mo, mo === "03" ? 9000 : 1000 + Number(mo) * 10)),
    // an all-accounts statement (no number) for July of another account: covers that account's July
    ...["01", "02", "03", "04", "05", "06", "08"].map((mo) => stmt(mo, 500, "2222")), { ...stmt("07", 500, ""), facts: { statement: { last4: null }, numbers: { ending_balance: 500 } } },
    { id: "new", schema_id: "receipt", schema_name: "Receipt", filename: "r.pdf", created: "2026-11-10T00:00:00Z", core: { kind: "receipt", vendor: "Brand New Shop", date: "2026-11-09", total: 20, currency: "USD" } },
    ...["05", "06", "07", "08", "09", "10"].map((mo) => ({ id: `p${mo}`, schema_id: "receipt", schema_name: "Receipt", filename: `p${mo}.pdf`, created: `2026-${mo}-05T00:00:00Z`,
      core: { kind: "receipt", vendor: "Grocer", date: `2026-${mo}-05`, total: mo === "10" ? 300 : 100, currency: "USD" } })),
  ];
  const { items } = buildInsights(metas, { today });
  const kinds = (k) => items.filter((x) => x.kind === k);
  assert.ok(kinds("late").some((x) => x.title.includes("…1111")), items.map((x) => x.title).join(" | "));
  assert.deepEqual(kinds("gap").map((x) => x.title), ["Missing Bank …1111 statement"]); // …2222's July is covered by the unnumbered one
  assert.match(kinds("gap")[0].detail, /May 2026/);
  assert.ok(kinds("unusual").some((x) => x.doc_ids[0] === "s031111"));
  assert.ok(kinds("new_sender").some((x) => x.title.includes("Brand New Shop")));
  assert.ok(!kinds("new_sender").some((x) => x.title.includes("Grocer")), "not new: it has history");
  assert.match(kinds("spend")[0].title, /October 2026 spending was 200% above usual/);
  // dismissing hides it and counts it
  const again = buildInsights(metas, { today, dismissed: [kinds("gap")[0].id] });
  assert.equal(again.dismissed, 1);
  assert.ok(!again.items.some((x) => x.kind === "gap"));
});
