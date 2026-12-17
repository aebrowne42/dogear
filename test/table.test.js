// CSV / TSV read as tables: the model matches columns once per layout, the rows are copied over exactly (lib/table.js).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockLlm } from "./helpers/mock-llm.js";
import {
  parseRecords, readTable, parseNumber, toIsoDate, dateOrder, tableTargets, cleanMapping, applyMapping, layoutSignature, mappingSchema, mappingPrompt,
} from "../lib/table.js";

const statement = JSON.parse(readFileSync(new URL("../schemas/statement.json", import.meta.url), "utf8"));

// A results sheet like the user's powerlifting files: meet details repeated on every row, a "DQ" in a whole-number column.
const MEET = {
  id: "meet-results", name: "Meet results", description: "Results sheet from a powerlifting meet",
  schema: {
    type: "object", required: ["meet_name", "meet_date"],
    properties: {
      meet_id: { type: "integer" }, meet_date: { type: "string", format: "date" }, meet_name: { type: "string" }, federation: { type: "string" },
      results: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string" }, sex: { type: "string" }, bodyweight_kg: { type: "number" }, best_squat_kg: { type: "number" }, total_kg: { type: "number" }, place: { type: "integer" } } },
      },
      extensions: { type: "object", additionalProperties: { type: "string" } },
    },
  },
};
const meetCsv = (id, name, lifters) =>
  "MeetID,Date,MeetName,Federation,Name,Sex,BodyweightKg,BestSquatKg,Bench4Kg,TotalKg,Place,Units\n" +
  lifters.map(([n, s, bw, sq, tot, pl]) => `${id},2016-10-29,"${name}",ExampleFed,"${n.replace(/"/g, `""`)}",${s},${bw},${sq},,${tot},${pl},kg`).join("\n") + "\n";
const LIFTERS = [["Anna Example Sample", "F", 60.3, 50.5, 141.5, 1], ["Dana Example", "F", 58.2, 140.5, 398.5, 1], ['Bob "Tank" Smith', "M", 110.2, "", 0, "DQ"]];

// ------------------------------------------------------------------ parsing

test("parseRecords: quoted delimiters, doubled quotes, line breaks inside quotes, CRLF, empty trailing field", () => {
  const recs = parseRecords('a,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n1,,\n', ",");
  assert.deepEqual(recs, [["a", "b", "c"], ["x, y", 'say "hi"', "two\nlines"], ["1", "", ""]]);
  assert.deepEqual(parseRecords("a;b\n1;2", ";"), [["a", "b"], ["1", "2"]], "no final newline");
});

test("readTable: finds the delimiter, skips title lines above the header, names blank and repeated columns", () => {
  const t = readTable("Account: Everyday Checking ****7788\nExported 2026-11-01\n\nDate;Description;Amount;Amount;\n2026-10-03;Payroll;1500,00;x;\n2026-10-09;Grocery Mart;-300,00;y;\n");
  assert.equal(t.delimiter, ";");
  assert.deepEqual(t.header, ["Date", "Description", "Amount", "Amount (2)", "Column 5"]);
  assert.equal(t.rows.length, 2);
  assert.deepEqual(t.preamble, ["Account: Everyday Checking ****7788", "Exported 2026-11-01"]);
  const tsv = readTable("Name\tScore\nAl\t3\nBo\t4\n", "text/tab-separated-values");
  assert.equal(tsv.delimiter, "\t");
  assert.equal(layoutSignature(["Name", " score "]), tsv.signature, "case and spacing don't change the layout");
});

test("readTable: prose, one column, data with no header and ragged rows are not tables", () => {
  assert.equal(readTable("Dear Sam,\nThanks for the visit, it was great.\nSee you soon."), null);
  assert.equal(readTable("apples\npears\nplums\n"), null);
  assert.equal(readTable("1,2,3\n4,5,6\n7,8,9\n"), null, "no header row");
  assert.equal(readTable("a,b,c\n1,2\n3\n4,5\n6,7,8\n"), null, "most rows don't fit the header");
});

test("parseNumber, toIsoDate, dateOrder: what spreadsheets print", () => {
  for (const [s, n] of [["1,234.50", 1234.5], ["$1,234.50", 1234.5], ["(12.00)", -12], ["12.5-", -12.5], ["1.234,5", 1234.5], ["3,5", 3.5], ["+7", 7], ["-0.5", -0.5], ["45%", 45], ["USD 10", 10], ["1 234", 1234]]) {
    assert.equal(parseNumber(s), n, s);
  }
  for (const s of ["DQ", "12abc", "1,23,4", ""]) assert.ok(Number.isNaN(parseNumber(s)), s);
  assert.equal(toIsoDate("2016-10-29"), "2016-10-29");
  assert.equal(toIsoDate("2016/1/5"), "2016-01-05");
  assert.equal(toIsoDate("2016-10-29T10:00:00Z"), "2016-10-29");
  assert.equal(toIsoDate("Oct 29, 2016"), "2016-10-29");
  assert.equal(toIsoDate("29-Oct-2016"), "2016-10-29");
  assert.equal(toIsoDate("September 3 2016"), "2016-09-03");
  assert.equal(toIsoDate("05/04/2026"), null, "ambiguous on its own");
  assert.equal(toIsoDate("05/04/2026", "mdy"), "2026-05-04");
  assert.equal(toIsoDate("05/04/2026", "dmy"), "2026-04-05");
  assert.equal(toIsoDate("02/30/2026", "mdy"), null, "not a real day");
  assert.equal(dateOrder(["05/04/2026", "13/04/2026"]), "dmy");
  assert.equal(dateOrder(["05/04/2026", "04/13/26"]), "mdy");
  assert.equal(dateOrder(["05/04/2026"]), null);
});

// ------------------------------------------------------------------ matching and copying

test("tableTargets: file-level fields (nested flattened), row fields per list; constants and maps are not targets", () => {
  const t = tableTargets(statement.schema);
  assert.ok(t.document.some((f) => f.target === "institution_name"));
  assert.ok(!t.document.some((f) => f.target === "document_type"));
  assert.deepEqual(Object.keys(t.lists), ["line_items"]);
  assert.deepEqual(t.lists.line_items.fields.map((f) => f.target), ["line_items[].date", "line_items[].description", "line_items[].category", "line_items[].amount", "line_items[].balance"]);
  const inv = tableTargets(JSON.parse(readFileSync(new URL("../schemas/invoice.json", import.meta.url), "utf8")).schema);
  assert.ok(inv.document.some((f) => f.target === "issuer.name"));
  const s = mappingSchema(["A", "B"], t);
  assert.deepEqual(s.properties.columns.items.properties.column.enum, ["A", "B"]);
});

test("cleanMapping: unknown columns and fields dropped, a column used once, row fields from one list only", () => {
  const targets = tableTargets(MEET.schema);
  targets.lists.other = { description: "", fields: [{ target: "other[].x", path: "x", type: "string", list: "other" }] };
  const m = cleanMapping({ fits: true, columns: [
    { column: "Name", target: "results[].name" }, { column: "Name", target: "results[].sex" }, { column: "Nope", target: "results[].sex" },
    { column: "Sex", target: "results[].bogus" }, { column: "Sex", target: "results[].sex", negate: true }, { column: "Units", target: "other[].x" },
    { column: "MeetName", target: "meet_name" },
  ] }, ["Name", "Sex", "Units", "MeetName"], targets);
  assert.equal(m.rows_into, "results");
  assert.deepEqual(m.columns, [{ column: "Name", target: "results[].name" }, { column: "Sex", target: "results[].sex" }, { column: "MeetName", target: "meet_name" }], "negate only applies to numbers");
  assert.equal(cleanMapping({ fits: true, columns: [{ column: "MeetName", target: "meet_name" }] }, ["MeetName"], targets).fits, false, "no row fields = doesn't fit");
});

test("applyMapping: rows copied exactly, types converted, bad values left empty with one warning, constants kept, file fields from repeated columns", () => {
  const table = readTable(meetCsv(7, "Springfield Open", LIFTERS));
  const mapping = cleanMapping({ fits: true, columns: [
    ["MeetID", "meet_id"], ["Date", "meet_date"], ["MeetName", "meet_name"], ["Federation", "federation"], ["Name", "results[].name"], ["Sex", "results[].sex"],
    ["BodyweightKg", "results[].bodyweight_kg"], ["BestSquatKg", "results[].best_squat_kg"], ["TotalKg", "results[].total_kg"], ["Place", "results[].place"],
  ].map(([column, target]) => ({ column, target })) }, table.header, tableTargets(MEET.schema));
  const r = applyMapping(MEET, table, mapping);
  assert.deepEqual({ ...r.data, results: undefined }, { meet_id: 7, meet_date: "2016-10-29", meet_name: "Springfield Open", federation: "ExampleFed", results: undefined, extensions: { Units: "kg" } });
  assert.deepEqual(r.data.results[2], { name: 'Bob "Tank" Smith', sex: "M", bodyweight_kg: 110.2, best_squat_kg: null, total_kg: 0, place: null });
  assert.equal(r.data.results.length, 3);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].path, "results[].place");
  assert.match(r.warnings[0].message, /^1 value could not be read as whole numbers and was left empty \(e\.g\. "DQ"\)\. To keep them, make this field text\.$/);
  assert.deepEqual(r.info.unused_columns, ["Bench4Kg"]);
  assert.deepEqual(r.info.kept_columns, ["Units"]);

  const mixed = readTable("MeetName,Name\nA,x\nB,y\n");
  const m2 = applyMapping(MEET, mixed, { rows_into: "results", columns: [{ column: "MeetName", target: "meet_name" }, { column: "Name", target: "results[].name" }] });
  assert.equal(m2.data.meet_name, "A");
  assert.match(m2.warnings[0].message, /"MeetName" is not the same on every row \(2 different values\); the first one was used/);
});

test("applyMapping (bank export): Debit/Credit columns feed one signed amount, enum matched by case, day-first dates worked out per column", () => {
  const table = readTable("Date,Details,Debit,Credit,Type,Balance\n03/10/2026,Payroll,,1500.00,CREDIT,2450.00\n15/10/2026,Pacific Power,544.50,,Debit,1905.50\n");
  const mapping = { rows_into: "line_items", columns: [
    { column: "Date", target: "line_items[].date" }, { column: "Details", target: "line_items[].description" }, { column: "Debit", target: "line_items[].amount", negate: true },
    { column: "Credit", target: "line_items[].amount" }, { column: "Type", target: "line_items[].category" }, { column: "Balance", target: "line_items[].balance" },
  ] };
  const r = applyMapping(statement, table, mapping);
  assert.deepEqual(r.data.line_items, [
    { date: "2026-10-03", description: "Payroll", category: "credit", amount: 1500, balance: 2450 },
    { date: "2026-10-15", description: "Pacific Power", category: "debit", amount: -544.5, balance: 1905.5 },
  ]);
  assert.equal(r.data.document_type, "statement", "the type's constant is filled in");
  assert.deepEqual(r.warnings, []);
});

test("mappingPrompt: lists the fields and every column with samples, marks repeated values", () => {
  const table = readTable(meetCsv(7, "Springfield Open", LIFTERS));
  const p = mappingPrompt(MEET, table, tableTargets(MEET.schema));
  assert.match(p, /- results\[\]\.place \(whole number\)/);
  assert.match(p, /- "MeetName": "Springfield Open"  \[same on every row\]/);
  assert.match(p, /- "Bench4Kg": \(always empty\)/);
});

// ------------------------------------------------------------------ end to end

let mock, server, base, dataDir, cookie = "";
const ADMIN = { username: "admin", password: "correct horse battery staple" };

before(async () => {
  mock = await startMockLlm();
  dataDir = mkdtempSync(join(tmpdir(), "dogear-table-"));
  const port = 39000 + Math.floor(Math.random() * 900);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LLM_URL: mock.url, RATE_LIMIT_PER_HOUR: "3", ADMIN_USERNAME: ADMIN.username, ADMIN_PASSWORD: ADMIN.password },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (d) => String(d).includes("http://") && resolve());
    server.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
  cookie = await signIn(ADMIN.username, ADMIN.password);
});
after(async () => {
  server?.kill();
  await mock?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const j = async (path, opts = {}, as = cookie) => {
  const res = await fetch(base + path, { ...opts, headers: { ...(opts.headers ?? {}), ...(as ? { Cookie: as } : {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, headers: res.headers };
};
const post = (path, body, method = "POST", as = cookie) => j(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) }, as);
async function signIn(username, password) {
  const res = await post("/api/auth/login", { username, password }, "POST", "");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}
async function finish(job, as = cookie) {
  for (let i = 0; i < 100 && ["queued", "running"].includes(job.status); i++) {
    await new Promise((r) => setTimeout(r, 50));
    job = (await j("/api/jobs/" + job.id, {}, as)).body;
  }
  assert.equal(job.status, "done", job.error);
  return (await j("/api/results/" + job.result_id, {}, as)).body;
}
async function submit(filename, text, schema = "auto", as = cookie) {
  const q = new URLSearchParams({ schema, filename });
  return j("/api/jobs?" + q, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from(text) }, as);
}
async function upload(filename, text, schema = "auto", as = cookie) {
  const job = await submit(filename, text, schema, as);
  assert.equal(job.status, 202, JSON.stringify(job.body));
  return finish(job.body, as);
}
const callsSince = (n) => mock.calls.slice(n).map((c) => c.name);

test("a CSV under a custom type: one small model call matches the columns; the next file like it uses no model at all, even auto-detected", async () => {
  assert.equal((await post("/api/schemas/meet-results", MEET, "PUT")).status, 200);
  let n = mock.calls.length;
  const first = await upload("meet-7.csv", meetCsv(7, "Springfield Open", LIFTERS), "meet-results");
  assert.deepEqual(callsSince(n), ["table_mapping"], "no extraction call: the rows are copied");
  assert.equal(first.schema_id, "meet-results");
  assert.equal(first.data.meet_name, "Springfield Open");
  assert.equal(first.data.results.length, 3);
  assert.equal(first.data.results[1].best_squat_kg, 140.5);
  assert.equal(first.table.rows, 3);
  assert.equal(first.table.mapping_source, "model");
  assert.ok(first.table.mapping.some((c) => c.column === "Place" && c.target === "results[].place"));
  assert.match(first.note, /read as a table \(3 rows\): columns matched by the model and saved/);
  assert.ok(first.validation.warnings.some((w) => w.path === "results[].place" && /"DQ"/.test(w.message)));
  assert.ok(!first.validation.warnings.some((w) => /characters of this document were sent/.test(w.message)));
  assert.match(first.grounding.reason, /Tables are copied cell by cell/);

  n = mock.calls.length;
  const second = await upload("meet-8.csv", meetCsv(8, "Thanksgiving Classic", LIFTERS.slice(0, 2)), "meet-results");
  assert.deepEqual(callsSince(n), [], "same layout: no model call");
  assert.equal(second.data.meet_id, 8);
  assert.equal(second.table.mapping_source, "saved");
  assert.match(second.note, /saved column matching, no model used/);

  n = mock.calls.length;
  const auto = await upload("meet-9.csv", meetCsv(9, "Riverside Meet", LIFTERS.slice(0, 1)));
  assert.deepEqual(callsSince(n), [], "auto-detected from the saved layout: no classification either");
  assert.equal(auto.schema_id, "meet-results");
  assert.equal(auto.auto_detected, true);
  assert.equal(auto.classification.method, "table");
});

test("the Table view: rows as in the file and the matching; a hand-made matching is checked, saved and re-reads with no model", async () => {
  const r = await upload("meet-10.csv", meetCsv(10, "Spring Open", LIFTERS), "meet-results");
  const t = (await j(`/api/results/${r.id}/table`)).body;
  assert.equal(t.total_rows, 3);
  assert.deepEqual(t.rows[0].slice(4, 6), ["Anna Example Sample", "F"]);
  assert.ok(t.targets.some((x) => x.target === "results[].place" && x.scope === "row" && x.type === "integer"));
  assert.ok(t.targets.some((x) => x.target === "meet_name" && x.scope === "document"));

  // the person decides the Units column is the federation and Place should not be used
  const columns = t.mapping.filter((c) => c.column !== "Place" && c.column !== "Federation").concat([{ column: "Units", target: "federation" }]);
  assert.equal((await post(`/api/results/${r.id}/table`, { columns: [...columns, { column: "Nope", target: "meet_name" }] }, "PUT")).status, 400);
  assert.equal((await post(`/api/results/${r.id}/table`, { columns: [{ column: "MeetName", target: "meet_name" }] }, "PUT")).status, 400, "needs a row field");
  const n = mock.calls.length;
  const job = await post(`/api/results/${r.id}/table`, { columns }, "PUT");
  assert.equal(job.status, 202);
  const again = await finish(job.body);
  assert.deepEqual(callsSince(n), []);
  assert.equal(again.id, r.id);
  assert.equal(again.data.federation, "kg");
  assert.equal(again.data.results[0].place, null);
  assert.equal(again.table.mapping_source, "you");
  // and the next upload like it uses the person's matching
  const next = await upload("meet-11.csv", meetCsv(11, "Fall Open", LIFTERS), "meet-results");
  assert.equal(next.table.mapping_source, "you");
  assert.equal(next.data.federation, "kg");

  // "match again with AI" forgets it and asks the model once more
  const m = mock.calls.length;
  const re = await finish((await post(`/api/results/${r.id}/reclassify?schema=meet-results&remap=1`)).body);
  assert.deepEqual(callsSince(m), ["table_mapping"]);
  assert.equal(re.table.mapping_source, "model");
  assert.equal(re.data.federation, "ExampleFed");
});

test("a CSV whose type holds no rows, or that isn't a table, is read by the model as before", async () => {
  const notes = { id: "plain-note", name: "Plain note", description: "x", schema: { type: "object", properties: { title: { type: "string" } } } };
  assert.equal((await post("/api/schemas/plain-note", notes, "PUT")).status, 200);
  let n = mock.calls.length;
  await submit("note.csv", "title,body\nHello,World\n", "plain-note"); // the mock has no canned answer for this type
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(callsSince(n), ["plain-note"], "straight to the model, no column matching");

  n = mock.calls.length;
  const prose = await upload("letter.csv", "Dear Sam, thanks for everything.\nSee you soon.\n", "generic");
  assert.deepEqual(callsSince(n), ["generic"]);
  assert.equal(prose.table, undefined);
});

test("a bank CSV auto-detected as a statement: classified once, then copied; the statement checks still run", async () => {
  const csv = "Date,Description,Amount,Balance\n2026-10-03,Payroll deposit,1500.00,3950.00\n2026-10-09,Grocery Mart,-300.00,3650.00\n2026-10-15,Pacific Power utility,-544.50,3105.50\n";
  const n = mock.calls.length;
  const r = await upload("checking.csv", "Statement Period 2026-10\n" + csv);
  assert.deepEqual(callsSince(n), ["classification", "table_mapping"]);
  assert.equal(r.schema_id, "statement");
  assert.equal(r.data.line_items.length, 3);
  assert.equal(r.data.line_items[2].amount, -544.5);
  assert.equal(r.data.line_items[2].balance, 3105.5);
  assert.equal(r.classification.method, "auto");
});

test("documents that need no model give their place in the hourly upload limit back", async () => {
  const made = await post("/api/users", { username: "lifter", role: "user" });
  assert.equal(made.status, 201);
  const pw = "a long enough passphrase";
  const first = await post("/api/auth/password", { current_password: made.body.password, new_password: pw }, "POST", await signIn("lifter", made.body.password));
  assert.equal(first.status, 200);
  const as = await signIn("lifter", pw);
  assert.equal((await post("/api/schemas/lifter-meets", { ...MEET, id: "lifter-meets" }, "PUT", as)).status, 200);
  // limit is 3 per hour: one upload asks the model (column matching), the next six don't and are not counted
  await upload("m1.csv", meetCsv(1, "A", LIFTERS), "lifter-meets", as);
  for (let i = 2; i <= 7; i++) await upload(`m${i}.csv`, meetCsv(i, "B", LIFTERS), "lifter-meets", as);
  await upload("a.txt", "Possibly a bill, maybe not", "generic", as);
  await upload("b.txt", "Possibly a bill, maybe not", "generic", as);
  // the three model reads used the hour's allowance: the next upload is taken, and waits for a free reading
  const over = await submit("c.txt", "Possibly a bill, maybe not", "generic", as);
  assert.equal(over.status, 202);
  await new Promise((r) => setTimeout(r, 300));
  const waiting = (await j("/api/jobs/" + over.body.id, {}, as)).body;
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.waiting?.reason, "hourly_limit");
  assert.ok(Date.parse(waiting.waiting.until) > Date.now() + 50 * 60_000, "about an hour from the first reading");
  assert.ok((await j("/api/jobs", {}, as)).body.some((x) => x.id === over.body.id), "listed with the account's jobs");
});
