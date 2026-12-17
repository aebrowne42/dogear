// The Explore engine on its own: a meet-results type (document fields + a results table), the overview (field
// profiles), document fields seen from table rows, more kinds of totals, and cross-tables.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalog, sanitizeSpec, runSpec, profileSpec } from "../lib/explore.js";

const schema = {
  id: "meet", name: "Meet results", core: { kind: "document", vendor: "federation", date: "meet_date" },
  schema: { type: "object", properties: {
    meet_name: { type: "string" }, meet_date: { type: "string", format: "date" }, federation: { type: "string" }, sanctioned: { type: "boolean" },
    results: { type: "array", items: { type: "object", properties: {
      athlete_name: { type: "string" }, sex: { type: "string" }, division: { type: "string" }, age: { type: "integer" },
      bodyweight_kg: { type: "number" }, total_kg: { type: "number" }, place: { type: "integer" } } } },
  } },
};
const meets = [
  { id: "m1", date: "2023-03-04", fed: "USPA", sanctioned: true, rows: [["Ann", "F", "Open", 24, 60, 400, 1], ["Bea", "F", "Open", 31, 63, 380, 2], ["Cal", "M", "Open", 28, 90, 700, 1], ["Dan", "M", "Junior", 19, 82, 610, 1]] },
  { id: "m2", date: "2023-09-10", fed: "IPF", sanctioned: true, rows: [["Eve", "F", "Junior", 20, 57, 350, 1], ["Cal", "M", "Open", 29, 91, 720, 1], ["Fay", "F", "Open", 35, 72, null, null]] },
  { id: "m3", date: "2024-05-01", fed: "uspa", sanctioned: false, rows: [["Gus", "M", "Masters", 52, 100, 600, 1], ["Ann", "F", "Open", 25, 61, 420, 1]] },
];
const metas = meets.map((m) => ({ id: m.id, schema_id: "meet", schema_name: "Meet results", filename: `${m.id}.csv`, created: "2025-01-01T00:00:00Z", core: { date: m.date, vendor: m.fed }, tags: [] }));
const records = Object.fromEntries(meets.map((m) => [m.id, { data: {
  meet_name: `Meet ${m.id}`, meet_date: m.date, federation: m.fed, sanctioned: m.sanctioned,
  results: m.rows.map(([athlete_name, sex, division, age, bodyweight_kg, total_kg, place]) => ({ athlete_name, sex, division, age, bodyweight_kg, total_kg, place })),
} }]));
const catalog = buildCatalog([schema], metas, { meet: Object.values(records) });
const run = (spec) => runSpec(sanitizeSpec(spec, catalog).spec, catalog, metas, records);
const profile = (spec) => profileSpec(sanitizeSpec(spec, catalog).spec, catalog, metas, records);

test("a table row can use its document's fields: filter and group lifters by federation", () => {
  const t = catalog.types[0].tables[0];
  assert.ok(t.columns.some((c) => c.path === "doc:federation" && c.scope === "document"));
  const r = run({ type: "meet", source: "results", columns: ["athlete_name", "doc:federation"], filters: { where: [{ path: "doc:federation", op: "eq", value: "USPA" }] } });
  assert.equal(r.total_rows, 6, "USPA and uspa merge, case-insensitively");
  const g = run({ type: "meet", source: "results", group: { by: "doc:federation", aggs: [{ path: "total_kg", fn: "max" }] } });
  assert.deepEqual(g.rows.map((x) => x.values), [["USPA", 6, 720 - 20], ["IPF", 3, 720]].map(([a, b, c]) => [a, b, a === "USPA" ? 700 : c]));
});

test("totals: median, distinct (on any column), and the footer is computed over every row", () => {
  const r = run({ type: "meet", source: "results", group: { by: "sex", aggs: [{ path: "total_kg", fn: "median" }, { path: "athlete_name", fn: "distinct" }, { path: "total_kg", fn: "avg" }] } });
  const f = r.rows.find((x) => x.values[0] === "F"), m = r.rows.find((x) => x.values[0] === "M");
  assert.deepEqual(f.values, ["F", 5, 390, 4, 387.5]); // Ann twice; Fay has no total
  assert.deepEqual(m.values, ["M", 4, 655, 3, 657.5]); // Cal twice
  assert.deepEqual(r.totals, [null, 9, 510, 7, 522.5]);
  assert.match(r.columns[3].label, /^Distinct athlete name/);
  assert.equal(sanitizeSpec({ type: "meet", source: "results", group: { by: "sex", aggs: [{ path: "athlete_name", fn: "sum" }] } }, catalog, { strict: false }).warnings.length, 1, "text can't be summed");
});

test("cross-table: group by one column, split by another; cells are the first total or a count", () => {
  const c = run({ type: "meet", source: "results", group: { by: "division", split: { by: "sex" }, aggs: [] } });
  assert.deepEqual(c.columns.map((x) => x.label), ["Division", "F", "M", "All"]);
  assert.deepEqual(c.rows.find((x) => x.values[0] === "Open").values, ["Open", 4, 2, 6]);
  assert.deepEqual(c.rows.find((x) => x.values[0] === "Masters").values, ["Masters", null, 1, 1]);
  assert.deepEqual(c.totals, [null, 5, 4, 9]);
  assert.equal(c.pivot.measure, "Rows");
  assert.equal(c.rows[0].values[0], "Open", "biggest group first");
  const avg = run({ type: "meet", source: "results", group: { by: "doc:federation", split: { by: "doc:meet_date" }, aggs: [{ path: "total_kg", fn: "avg" }] } });
  assert.deepEqual(avg.columns.map((x) => x.label), ["Federation", "2023", "2024", "All"], "a date split goes by year");
  assert.deepEqual(avg.rows.find((x) => x.values[0] === "USPA").values, ["USPA", 522.5, 510, 518.33]);
  assert.equal(avg.columns[1].money, false);
  // sort keys for a cross-table: the group column or the "All" column
  assert.equal(run({ type: "meet", source: "results", group: { by: "division", split: { by: "sex" }, aggs: [] }, sort: { by: "total", dir: "asc" } }).rows[0].values[0], "Masters");
  assert.throws(() => sanitizeSpec({ type: "meet", source: "results", group: { by: "division", split: { by: "sex" }, aggs: [] }, sort: { by: "count" } }, catalog), /sort/);
});

test("overview: row counts, number spread, common values, dates, and document fields counted once per document", () => {
  const p = profile({ type: "meet", source: "results" });
  assert.equal(p.rows, 9); assert.equal(p.documents, 3);
  assert.equal(p.from, "2023-03-04"); assert.equal(p.to, "2024-05-01");
  const by = Object.fromEntries(p.fields.map((f) => [f.path, f]));
  assert.equal(by.total_kg.filled, 8); assert.equal(by.total_kg.of, 9);
  assert.equal(by.total_kg.number.min, 350); assert.equal(by.total_kg.number.max, 720); assert.equal(by.total_kg.number.median, 510);
  assert.equal(by.total_kg.number.bins.reduce((s, b) => s + b.count, 0), 8, "every number lands in a bin");
  assert.ok(by.total_kg.number.bins.every((b, i, a) => i === 0 || b.lo === a[i - 1].hi), "bins are contiguous");
  assert.deepEqual(by.place.number.bins.map((b) => [b.lo, b.count]), [[1, 7], [2, 1]], "small whole numbers get a bar each");
  assert.deepEqual(by.sex.text.top, [{ value: "F", count: 5 }, { value: "M", count: 4 }]);
  assert.equal(by["doc:federation"].of, 3, "a document field is counted per document, not per lifter");
  assert.deepEqual(by["doc:federation"].text.top, [{ value: "USPA", count: 2 }, { value: "IPF", count: 1 }]);
  assert.deepEqual(by["doc:sanctioned"].boolean, { yes: 2, no: 1 });
  assert.equal(by["doc:meet_date"].date.bucket, "month");
  assert.equal(by["doc:meet_date"].date.bins.length, 15, "months without meets are shown as gaps");

  // filters apply to the overview; on documents, the general columns that repeat a field of the type are left out
  const d = profile({ type: "meet", filters: { where: [{ path: "federation", op: "eq", value: "uspa" }] } });
  assert.equal(d.documents, 2);
  assert.ok(!d.fields.some((f) => f.path === "@date" || f.path === "@sender"), "meet_date and federation already say it");
  assert.deepEqual(d.tables, [{ path: "results", label: "Results", rows: 6, documents: 2, columns: 7 }]);
});

test("conditions still being typed don't empty the result; typed text is kept exactly", () => {
  const spec = { type: "meet", source: "results", filters: { text: "an ", where: [{ path: "total_kg", op: "gte", value: "" }] } };
  const { spec: clean } = sanitizeSpec(spec, catalog);
  assert.equal(clean.filters.text, "an ", "not trimmed: the page shows it back while someone types");
  assert.equal(run(spec).total_rows, 3, "Ann ×2 and Dan (the text is matched trimmed); the empty condition passes");
});

test("cross-table cells can count even when there are totals; far-out values are left out of the picture only when rare", () => {
  const c = run({ type: "meet", source: "results", group: { by: "division", split: { by: "sex", count: true }, aggs: [{ path: "total_kg", fn: "avg" }] } });
  assert.equal(c.pivot.fn, "count");
  assert.deepEqual(c.rows.find((x) => x.values[0] === "Open").values, ["Open", 4, 2, 6]);
  // 100 ordinary values and one typo: the typo is not drawn, but counted in min/max
  const rows = Array.from({ length: 100 }, (_, i) => ({ total_kg: 300 + i }));
  const recs = { t1: { data: { meet_name: "x", meet_date: "2024-01-01", federation: "X", results: [...rows, { total_kg: 662513 }] } } };
  const ms = [{ ...metas[0], id: "t1" }];
  const p = profileSpec(sanitizeSpec({ type: "meet", source: "results" }, catalog).spec, catalog, ms, recs);
  const t = p.fields.find((f) => f.path === "total_kg").number;
  assert.equal(t.max, 662513);
  assert.deepEqual(t.outside, { below: 0, above: 1 });
  assert.ok(t.bins[t.bins.length - 1].hi < 1000, "the bars cover the ordinary values");
  // a fifth of the values far out (rent among coffees) is the data, not a typo: all drawn
  const many = { t1: { data: { ...recs.t1.data, results: [...rows, ...Array.from({ length: 20 }, () => ({ total_kg: 90000 }))] } } };
  const q = profileSpec(sanitizeSpec({ type: "meet", source: "results" }, catalog).spec, catalog, ms, many).fields.find((f) => f.path === "total_kg").number;
  assert.equal(q.outside, undefined);
  assert.equal(q.bins.reduce((s, b) => s + b.count, 0), 120);
});

// ------------------------------------------------------------------ trends over the same rows
import { trendSpec } from "../lib/explore.js";
const trend = (spec, today = "2025-06-01") => trendSpec(sanitizeSpec(spec, catalog).spec, catalog, metas, records, { today });

test("trend: rows per period on a date column, gaps filled, the period picked from the span", () => {
  const t = trend({ type: "meet", source: "results", trend: { measures: [{ fn: "count" }, { fn: "avg", path: "total_kg" }] } });
  assert.equal(t.bucket, "month", "14 months of data: by month");
  assert.equal(t.spec.trend.date, "doc:meet_date", "a table without its own date uses the document's");
  assert.equal(t.periods.length, 15);
  assert.equal(t.periods[0].key, "2023-03"); assert.equal(t.periods[0].to, "2023-03-31");
  const [count, avg] = t.measures;
  assert.deepEqual(count.all.filter(Boolean), [4, 3, 2]);
  assert.equal(count.all[1], 0, "a month without meets counts 0");
  assert.equal(avg.all[1], null, "…and has no average");
  assert.deepEqual(avg.all.filter((v) => v != null), [522.5, 535, 510]);
  assert.deepEqual(count.summary.high, { period: "2023-03", value: 4 });
  assert.equal(count.summary.latest.period, "2024-05");
  assert.equal(count.summary.year_ago.period, "2023-05");
  const y = trend({ type: "meet", source: "results", trend: { bucket: "year", measures: [{ fn: "distinct", path: "athlete_name" }] } });
  assert.deepEqual(y.periods.map((p) => p.key), ["2023", "2024"]);
  assert.deepEqual(y.measures[0].all, [6, 2]);
  assert.equal(y.measures[0].label, "Distinct athlete name");
});

test("automatic period: follows how often the data appears, not only how long it spans", () => {
  const bills = (dates) => {
    const ms = dates.map((date, i) => ({ id: `b${i}`, schema_id: "bill", schema_name: "Bill", filename: `b${i}.pdf`, created: "2026-01-01T00:00:00Z", core: { date }, tags: [] }));
    const recs = Object.fromEntries(ms.map((m, i) => [m.id, { data: { bill_date: m.core.date, kwh: 100 * (i + 1) } }]));
    const type = { id: "bill", name: "Bill", core: { kind: "document", date: "bill_date" }, schema: { type: "object", properties: { bill_date: { type: "string", format: "date" }, kwh: { type: "number" } } } };
    const cat = buildCatalog([type], ms, { bill: Object.values(recs) });
    return (bucket) => trendSpec(sanitizeSpec({ type: "bill", source: "documents", trend: { ...(bucket ? { bucket } : {}), measures: [{ fn: "avg", path: "kwh" }] } }, cat).spec, cat, ms, recs, { today: "2026-11-08" });
  };
  const monthly = bills(["2026-05-15", "2026-06-16", "2026-07-16", "2026-08-17", "2026-09-16", "2026-10-15"]);
  const auto = monthly();
  assert.equal(auto.bucket, "month", "six monthly bills over 153 days: per month, though the span alone says weeks");
  assert.equal(auto.auto, true);
  assert.deepEqual(auto.measures[0].all, [100, 200, 300, 400, 500, 600], "one bill per period: the average is the bill's own value");
  const weekly = monthly("week");
  assert.equal(weekly.bucket, "week", "choosing a period is respected");
  assert.equal(weekly.periods.length, 23);
  const every7 = Array.from({ length: 20 }, (_, i) => new Date(Date.UTC(2026, 0, 5 + i * 7)).toISOString().slice(0, 10));
  assert.equal(bills(every7)().bucket, "week", "weekly data stays weekly");
  const daily = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  assert.equal(bills(daily)().bucket, "day", "daily data stays daily");
  assert.equal(bills(["2026-03-02", "2026-03-12"])().bucket, "week", "two dates in one month aren't merged into a single point");
});

test("totals and averages over a longer period: each is computed from the rows, and partial periods aren't compared", () => {
  const dates = [["2026-06-16", 855], ["2026-07-16", 832], ["2026-08-17", 931], ["2026-09-16", 891], ["2026-10-15", 760]];
  const ms = dates.map(([date], i) => ({ id: `e${i}`, schema_id: "bill", schema_name: "Bill", filename: `e${i}.pdf`, created: "2026-01-01T00:00:00Z", core: { date }, tags: [] }));
  const recs = Object.fromEntries(ms.map((m, i) => [m.id, { data: { bill_date: m.core.date, kwh: dates[i][1] } }]));
  const type = { id: "bill", name: "Bill", core: { kind: "document", date: "bill_date" }, schema: { type: "object", properties: { bill_date: { type: "string", format: "date" }, kwh: { type: "number" } } } };
  const cat = buildCatalog([type], ms, { bill: Object.values(recs) });
  const go = (fn, bucket) => trendSpec(sanitizeSpec({ type: "bill", source: "documents", trend: { bucket, measures: [{ fn, path: "kwh" }] } }, cat).spec, cat, ms, recs, { today: "2026-11-08" });

  const avg = go("avg", "quarter");
  assert.deepEqual(avg.measures[0].all, [855, 884.67, 760], "the average bill in each quarter");
  assert.deepEqual(avg.measures[0].totals.values, [855, 2654, 760], "those same bills added up");
  assert.deepEqual(avg.periods.map((p) => p.rows), [1, 3, 1]);
  assert.deepEqual(avg.measures[0].summary.overall, { value: 853.8, n: 5 }, "of the five bills, not of the three quarterly averages (833.22)");
  assert.equal(avg.measures[0].summary.previous.change_pct, -14.1, "an average can still be compared across partial periods");

  const sum = go("sum", "quarter");
  assert.deepEqual(sum.measures[0].all, [855, 2654, 760]);
  assert.deepEqual(sum.periods.map((p) => !!p.incomplete), [true, false, true], "June to October reaches only part of Q2 and Q4");
  const s = sum.measures[0].summary;
  assert.deepEqual([s.periods_compared, s.left_out, s.high.period, s.high.value, s.mean], [1, 2, "2026-Q3", 2654, 2654], "the only whole quarter");
  assert.equal(s.previous, undefined, "a partial quarter's total isn't compared with a whole one");

  const month = go("sum", "month");
  assert.ok(month.periods.every((p) => !p.incomplete), "a bill mid-month is a whole month");
  assert.equal(month.measures[0].summary.left_out, 0);
  assert.equal(month.measures[0].summary.mean, 853.8);
  assert.equal(month.measures[0].summary.previous.period, "2026-09");
});

test("a document's own amount, seen from its table rows, counts once however many rows it has", () => {
  const ms = [["a", 100, 3], ["b", 50, 2]].map(([id, total]) => ({ id, schema_id: "inv", schema_name: "Inv", filename: `${id}.pdf`, created: "2026-01-01T00:00:00Z", core: { date: "2026-03-10", total }, tags: [] }));
  const recs = { a: { data: { inv_date: "2026-03-10", amount_due: 100, lines: [{ qty: 1 }, { qty: 2 }, { qty: 3 }] } }, b: { data: { inv_date: "2026-03-10", amount_due: 50, lines: [{ qty: 4 }, { qty: 5 }] } } };
  const type = { id: "inv", name: "Inv", core: { kind: "document", date: "inv_date" }, schema: { type: "object", properties: { inv_date: { type: "string", format: "date" }, amount_due: { type: "number" }, lines: { type: "array", items: { type: "object", properties: { qty: { type: "number" } } } } } } };
  const cat = buildCatalog([type], ms, { inv: Object.values(recs) });
  const go = (fn, path) => trendSpec(sanitizeSpec({ type: "inv", source: "lines", trend: { bucket: "month", measures: [{ fn, path }] } }, cat).spec, cat, ms, recs, { today: "2026-11-08" }).measures[0].all;
  assert.deepEqual(go("sum", "doc:amount_due"), [150], "not 100 three times plus 50 twice");
  assert.deepEqual(go("avg", "doc:amount_due"), [75]);
  assert.deepEqual(go("sum", "@total"), [150]);
  assert.deepEqual(go("sum", "qty"), [15], "a row's own value still adds up per row");
  const g = runSpec(sanitizeSpec({ type: "inv", source: "lines", group: { by: "@file", aggs: [{ path: "doc:amount_due", fn: "sum" }] } }, cat).spec, cat, ms, recs);
  assert.deepEqual(g.totals[g.totals.length - 1], 150, "Explore's footer too");
});

test("trend: split into one line per value; weeks start on Monday; the latest N periods; a range on the date", () => {
  const t = trend({ type: "meet", source: "results", trend: { bucket: "year", split: "sex", measures: [{ fn: "max", path: "total_kg" }] } });
  assert.deepEqual(t.split.series.map((x) => [x.name, x.rows]), [["F", 5], ["M", 4]]);
  assert.deepEqual(t.measures[0].series.map((x) => x.values), [[400, 420], [720, 600]]);
  assert.deepEqual(t.measures[0].all, [720, 600]);
  const w = trend({ type: "meet", source: "results", trend: { bucket: "week" } });
  assert.equal(w.periods[0].key, "2023-02-27", "Saturday 4 March 2023 is in the week of Monday 27 February");
  assert.equal(w.periods[0].to, "2023-03-05");
  const last = trend({ type: "meet", source: "results", trend: { bucket: "month", last: 7 } });
  assert.deepEqual(last.periods.map((p) => p.key), ["2023-11", "2023-12", "2024-01", "2024-02", "2024-03", "2024-04", "2024-05"]);
  assert.equal(last.dated, 2);
  const range = trend({ type: "meet", source: "results", trend: { bucket: "year", from: "2023-06-01" } });
  assert.equal(range.dated, 5);
  // day by day over 20 years would be thousands of points: it moves up to a coarser period
  const days = trend({ type: "meet", source: "results", trend: { bucket: "day" } });
  assert.equal(days.bucket, "day");
  assert.ok(days.periods.length <= 500);
});

test("trend: overall direction, and the definition is checked like a report's", () => {
  // invented yearly values: 10, 20, 30, 40 -> up 10 a year, a perfect fit
  const ms = [1, 2, 3, 4].map((i) => ({ ...metas[0], id: `y${i}`, core: { date: `${2020 + i}-06-01`, vendor: "X" } }));
  const recs = Object.fromEntries(ms.map((m, i) => [m.id, { data: { meet_date: m.core.date, federation: "X", results: Array.from({ length: (i + 1) * 10 }, () => ({ total_kg: 1 })) } }]));
  const t = trendSpec(sanitizeSpec({ type: "meet", source: "results", trend: { bucket: "year" } }, catalog).spec, catalog, ms, recs, { today: "2024-07-01" });
  assert.deepEqual(t.measures[0].summary.trend, { per_year: 10, per_period: 10, fit: 1, direction: "up" });
  assert.equal(t.measures[0].summary.partial, true, "2024 isn't over");
  assert.equal(t.measures[0].summary.previous.change_pct, 33.3);
  for (const bad of [{ bucket: "fortnight" }, { date: "athlete_name" }, { measures: [{ fn: "sum", path: "sex" }] }, { split: "doc:meet_date" }, { last: 0 }]) {
    assert.throws(() => sanitizeSpec({ type: "meet", source: "results", trend: bad }, catalog), /./, JSON.stringify(bad));
  }
});
