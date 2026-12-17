// Explore: a small report engine over the library. A query ("spec") picks a document type, what a row is (one per
// document, or one per row of a table inside the documents, e.g. statement transactions or meet results), columns,
// filters, an optional grouping with totals (and an optional second "split by" dimension, which makes a cross-table),
// and a sort. The same engine runs reports from the Explore tab, saved reports pinned to the home board, and questions
// asked in plain words (lib/ask.js turns a question into a spec; the numbers always come from here). profileSpec() gives
// the Explore overview: for the rows a spec selects, what every field holds (spread of numbers, most common values,
// date range, how often it's filled).
//
// Column paths: a field path inside the document's data ("totals.total_amount"), inside a table row when rows are table
// rows ("amount"), a document field seen from a table row ("doc:meet_name"), or a document-level column that every type
// has: "@date", "@sender", "@type", "@file", "@tags", "@added", "@total", "@currency", "@paid", "@summary".
import { HttpError } from "./schemas.js";
import { schemaToFields } from "../public/fields.js";
import { normalizeTags, matchesTags } from "./tags.js";
import { payeeName } from "./trends.js";

const round2 = (n) => Math.round(n * 100) / 100;
const MONEYISH = /(amount|total|balance|price|cost|fee|tax|payment|charge|subtotal|credit|debit|paid|due|premium|deductible|salary|wage|income|refund|interest|spend|tip)/i;
// …unless the name carries a unit or says it's a count or a ratio: total_kg, total_kwh, tax_rate, total_count, points_total
const NOT_MONEY = /(^|[_.\s-])(kg|kgs|lb|lbs|g|mg|oz|kwh|wh|km|mi|miles|cm|mm|pct|percent|percentage|count|qty|quantity|hours|hrs|minutes|mins|days|units|points|pts|score|rate|ratio|wilks|reps|sets)($|[_.\s-])/i;
export const isMoney = (path) => MONEYISH.test(path) && !NOT_MONEY.test(path);
export const OPS = ["eq", "ne", "contains", "gt", "gte", "lt", "lte", "empty", "notempty"];
export const FNS = ["sum", "avg", "median", "min", "max", "distinct", "count"];
export const BUCKETS = ["month", "quarter", "year"];
const MAX_ROWS = 5000, MAX_COLUMNS = 16, MAX_WHERE = 10, MAX_AGGS = 8, MAX_SPLIT = 12, MAX_PROFILE = 80;
export const DOC = "doc:"; // a document field, from a table row

export const SPECIAL = {
  "@date": { label: "Date", type: "date" },
  "@sender": { label: "From", type: "text" },
  "@type": { label: "Type", type: "text" },
  "@file": { label: "File", type: "text" },
  "@tags": { label: "Tags", type: "list" },
  "@added": { label: "Added", type: "date" },
  "@total": { label: "Total", type: "number", money: true },
  "@currency": { label: "Currency", type: "text" },
  "@paid": { label: "Paid", type: "boolean" },
  "@summary": { label: "AI summary", type: "text" },
};
const docDate = (m) => m.core?.date ?? m.core?.period_end ?? m.created.slice(0, 10);
function special(path, m) {
  switch (path) {
    case "@date": return docDate(m);
    case "@sender": return m.core?.vendor ?? null;
    case "@type": return m.schema_name ?? m.schema_id ?? null;
    case "@file": return m.filename;
    case "@tags": return m.tags ?? [];
    case "@added": return m.created.slice(0, 10);
    case "@total": return m.core?.total ?? null;
    case "@currency": return m.core?.currency ?? null;
    case "@paid": return m.core?.kind === "payable" ? !!m.paid : null;
    case "@summary": return m.summary?.headline ?? null;
  }
  return null;
}
const getPath = (obj, path) => {
  let v = obj;
  for (const k of path.split(".")) { if (v == null || typeof v !== "object" || Array.isArray(v)) return null; v = v[k]; }
  return v ?? null;
};
const label = (path) => {
  if (SPECIAL[path]) return SPECIAL[path].label;
  const parts = path.replace(DOC, "").split(".");
  const last = parts.pop().replace(/_/g, " ");
  const nice = last.charAt(0).toUpperCase() + last.slice(1);
  return parts.length ? `${nice} (${parts.map((p) => p.replace(/_/g, " ")).join(" › ")})` : nice;
};

// ------------------------------------------------------------------ catalogue: what can be shown for each type
function walkFields(fields, prefix, out) {
  for (const f of fields) {
    const p = prefix + f.key;
    if (["text", "number", "integer", "date", "boolean"].includes(f.type)) out.columns.push({ path: p, label: label(p), type: f.type === "integer" ? "number" : f.type, ...(f.type === "integer" ? { integer: true } : {}), ...(f.choices ? { choices: f.choices } : {}) });
    else if (f.type === "list") out.columns.push({ path: p, label: label(p), type: "list" });
    else if (f.type === "group") walkFields(f.fields ?? [], `${p}.`, out);
    else if (f.type === "map") out.maps.push(p);
    else if (f.type === "table") {
      const t = { columns: [], maps: [] };
      walkFields(f.fields ?? [], "", t);
      // a cleaned-up payee from a bank-style description ("DEBIT CARD PURCHASE - ACME 1234 NY" -> "Acme"), for grouping
      const desc = t.columns.find((c) => c.type === "text" && /^(description|memo|details|narrative|payee|merchant)$/i.test(c.path));
      if (desc) t.columns.push({ path: "@payee", label: "Payee (cleaned up)", type: "text", from: desc.path });
      if (t.columns.length) out.tables.push({ path: p, label: label(p), columns: t.columns });
    }
  }
}

/** Types in the library (with documents) and the columns / tables each can show. `records` = full results by schema id. */
export function buildCatalog(schemas, metas, recordsByType = {}) {
  const counts = {};
  for (const m of metas) counts[m.schema_id] = (counts[m.schema_id] ?? 0) + 1;
  const out = [];
  for (const s of schemas) {
    if (!counts[s.id]) continue;
    const acc = { columns: [], maps: [], tables: [] };
    try { walkFields(schemaToFields(s.schema).fields, "", acc); } catch { /* an unusual schema: specials only */ }
    // free-form "label -> value" maps: offer the labels actually found on documents (e.g. a lab report's "Date Collected")
    for (const mp of acc.maps) {
      const seen = {};
      for (const r of recordsByType[s.id] ?? []) {
        const obj = getPath(r.data, mp);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
        for (const [k, v] of Object.entries(obj)) {
          if (v == null || typeof v === "object") continue;
          const x = (seen[k] ??= { n: 0, num: true });
          x.n++;
          if (typeof v !== "number") x.num = false;
        }
      }
      for (const [k, x] of Object.entries(seen).sort((a, b) => b[1].n - a[1].n).slice(0, 30)) {
        if (k.includes(".")) continue;
        acc.columns.push({ path: `${mp}.${k}`, label: `${k} (${mp.replace(/_/g, " ")})`, type: x.num ? "number" : "text" });
      }
    }
    for (const c of acc.columns) if (c.type === "number" && isMoney(c.path)) c.money = true;
    for (const t of acc.tables) for (const c of t.columns) if (c.type === "number" && isMoney(c.path)) c.money = true;
    const columns = acc.columns.filter((c) => c.path !== "document_type");
    // a table row can also show (filter, group by) the fields of the document it is on: the meet a lifter competed at,
    // the account a transaction is on
    for (const t of acc.tables) {
      for (const c of t.columns) c.scope = "row";
      t.columns.push(...columns.map((c) => ({ ...c, path: DOC + c.path, scope: "document" })));
    }
    for (const c of columns) c.scope = "document";
    out.push({ id: s.id, name: s.name, count: counts[s.id], core: s.core ?? null, columns, tables: acc.tables });
  }
  out.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { specials: Object.entries(SPECIAL).map(([path, x]) => ({ path, ...x, scope: "general" })), types: out };
}

// ------------------------------------------------------------------ validating a spec
const bad = (msg) => { throw new HttpError(400, msg); };
const isoish = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * Check a spec against the catalogue. strict: unknown columns are an error (a user's own report); lenient: they are
 * dropped with a warning (a spec a model wrote). Returns {spec, warnings}. Text the user typed (the text filter, condition
 * values) is kept exactly as typed, so the page can show it back without disturbing someone mid-word.
 */
export function sanitizeSpec(input, catalog, { strict = true } = {}) {
  if (!input || typeof input !== "object") bad("Expected a report definition");
  const warnings = [];
  const drop = (msg) => { if (strict) bad(msg); warnings.push(msg); };
  const type = input.type === "*" ? null : catalog.types.find((t) => t.id === input.type);
  if (input.type !== "*" && !type) bad(`No documents of type "${input.type}" in your library`);
  let table = null;
  if (input.source && input.source !== "documents") {
    table = type?.tables.find((t) => t.path === input.source);
    if (!table) drop(`"${input.source}" is not a table on ${type?.name ?? "these documents"}; showing documents instead`);
  }
  const cols = columnMap(catalog, type, table);
  const known = (p, what) => {
    if (typeof p === "string" && cols.has(p)) return true;
    drop(`Unknown ${what} "${p}"`);
    return false;
  };
  const spec = { type: input.type === "*" ? "*" : type.id, source: table ? table.path : "documents" };
  const columns = [...new Set(Array.isArray(input.columns) ? input.columns : [])].filter((p) => known(p, "column")).slice(0, MAX_COLUMNS);
  spec.columns = columns.length ? columns : defaultColumns(type, table);
  const f = input.filters ?? {};
  spec.filters = {};
  const tags = normalizeTags(f.tags ?? []);
  if (tags.length) { spec.filters.tags = tags; spec.filters.match = f.match === "all" ? "all" : "any"; }
  if (f.from) { if (isoish(f.from)) spec.filters.from = f.from; else drop(`Bad start date "${f.from}"`); }
  if (f.to) { if (isoish(f.to)) spec.filters.to = f.to; else drop(`Bad end date "${f.to}"`); }
  if (typeof f.text === "string" && f.text.trim()) spec.filters.text = f.text.slice(0, 200);
  const where = [];
  for (const w of (Array.isArray(f.where) ? f.where : []).slice(0, MAX_WHERE)) {
    if (!w || !known(w.path, "filter column")) continue;
    if (!OPS.includes(w.op)) { drop(`Unknown comparison "${w.op}"`); continue; }
    const needs = !["empty", "notempty"].includes(w.op);
    if (needs && (w.value == null || String(w.value).length > 200)) { drop(`Filter on "${w.path}" needs a value`); continue; }
    where.push({ path: w.path, op: w.op, ...(needs ? { value: String(w.value) } : {}) });
  }
  if (where.length) spec.filters.where = where;
  if (input.group?.by) {
    if (known(input.group.by, "group-by column")) {
      const g = { by: input.group.by };
      if (input.group.bucket && cols.get(g.by).type === "date") { if (BUCKETS.includes(input.group.bucket)) g.bucket = input.group.bucket; else drop(`Unknown period "${input.group.bucket}"`); }
      const split = input.group.split;
      if (split?.by && split.by !== g.by && known(split.by, "split-by column")) {
        g.split = { by: split.by, ...(split.count ? { count: true } : {}) };
        if (cols.get(split.by).type === "date") {
          const b = split.bucket === undefined ? "year" : split.bucket; // a date split each day would be far too wide
          if (b && BUCKETS.includes(b)) g.split.bucket = b; else if (b) drop(`Unknown period "${b}"`);
        }
      }
      g.aggs = [];
      for (const a of (Array.isArray(input.group.aggs) ? input.group.aggs : []).slice(0, MAX_AGGS)) {
        if (!a || !FNS.includes(a.fn)) { drop(`Unknown total "${a?.fn}"`); continue; }
        if (a.fn === "count") continue; // every group has a count
        if (!known(a.path, "total column")) continue;
        if (a.fn !== "distinct" && cols.get(a.path).type !== "number") { drop(`"${a.path}" is not a number, so it can't be totalled`); continue; }
        if (!g.aggs.some((x) => x.path === a.path && x.fn === a.fn)) g.aggs.push({ path: a.path, fn: a.fn });
      }
      spec.group = g;
    }
  }
  if (input.trend) spec.trend = sanitizeTrend(input.trend, cols, type, table, { known, drop });
  const sortKeys = !spec.group ? spec.columns : spec.group.split ? [spec.group.by, "total"] : [spec.group.by, "count", ...spec.group.aggs.map((a) => `${a.fn}:${a.path}`)];
  if (input.sort?.by && sortKeys.includes(input.sort.by)) spec.sort = { by: input.sort.by, dir: input.sort.dir === "asc" ? "asc" : "desc" };
  else if (input.sort?.by) drop(`Can't sort by "${input.sort.by}"`);
  return { spec, warnings };
}

// ------------------------------------------------------------------ trends: the same rows, over time
export const PERIODS = ["auto", "day", "week", "month", "quarter", "year"];
export const SHOW = ["value", "running", "change"];
const MAX_MEASURES = 4, MAX_SERIES = 4, MAX_PERIODS = 500;
/**
 * A trend: `date` (a date column; the row's own date by default), `bucket` (a period, or auto), a range (`last` N periods
 * of the data, or `from` / `to` on that date), up to 4 `measures` ({fn, path}: count, distinct, sum, avg, median, min,
 * max), an optional `split` (one line per value of a column, biggest 4 + Other), and `show` (value, running total, change).
 */
function sanitizeTrend(t, cols, type, table, { known, drop }) {
  if (typeof t !== "object") { drop("Bad trend definition"); return undefined; }
  const out = {};
  if (t.date && known(t.date, "date column")) {
    if (cols.get(t.date).type === "date") out.date = t.date; else drop(`"${t.date}" is not a date`);
  }
  // the row's own date: a table's date column, else the type's own date field (named "Meet date", not just "Date")
  const own = type?.core?.date, rowDate = table?.columns.find((c) => c.type === "date" && c.scope === "row")?.path;
  out.date ??= rowDate ?? (own && cols.has(table ? DOC + own : own) ? (table ? DOC + own : own) : "@date");
  if (t.bucket && !PERIODS.includes(t.bucket)) drop(`Unknown period "${t.bucket}"`);
  out.bucket = PERIODS.includes(t.bucket) ? t.bucket : "auto";
  if (t.last != null) { const n = Number(t.last); if (Number.isInteger(n) && n >= 1 && n <= 1000) out.last = n; else drop(`Bad number of periods "${t.last}"`); }
  for (const k of ["from", "to"]) if (t[k]) { if (isoish(t[k])) out[k] = t[k]; else drop(`Bad date "${t[k]}"`); }
  out.measures = [];
  for (const m of (Array.isArray(t.measures) ? t.measures : []).slice(0, MAX_MEASURES)) {
    if (!m || !FNS.includes(m.fn)) { drop(`Unknown measure "${m?.fn}"`); continue; }
    let x;
    if (m.fn === "count") x = { fn: "count" };
    else if (!known(m.path, "measure column")) continue;
    else if (m.fn !== "distinct" && cols.get(m.path).type !== "number") { drop(`"${m.path}" is not a number, so it can't be totalled`); continue; }
    else x = { fn: m.fn, path: m.path };
    if (!out.measures.some((y) => y.fn === x.fn && y.path === x.path)) out.measures.push(x);
  }
  if (!out.measures.length) out.measures.push({ fn: "count" });
  if (t.split && known(t.split, "split-by column")) { if (cols.get(t.split).type === "date") drop("Split by a category, not a date"); else out.split = t.split; }
  if (t.show && !SHOW.includes(t.show)) drop(`Unknown display "${t.show}"`);
  if (SHOW.includes(t.show) && t.show !== "value") out.show = t.show;
  return out;
}

const DAY_MS = 86400000;
const dayOf = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);
function periodKey(iso, b) {
  if (b === "day") return iso;
  if (b === "week") { const t = dayOf(iso); return isoOf(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY_MS); } // the Monday
  if (b === "month") return iso.slice(0, 7);
  if (b === "quarter") return `${iso.slice(0, 4)}-Q${Math.floor((+iso.slice(5, 7) - 1) / 3) + 1}`;
  return iso.slice(0, 4);
}
function periodStart(key, b) {
  if (b === "day" || b === "week") return key;
  if (b === "month") return `${key}-01`;
  if (b === "quarter") return `${key.slice(0, 4)}-${String((+key.slice(-1) - 1) * 3 + 1).padStart(2, "0")}-01`;
  return `${key}-01-01`;
}
function nextPeriod(key, b) {
  const start = periodStart(key, b);
  if (b === "day") return isoOf(dayOf(start) + DAY_MS);
  if (b === "week") return isoOf(dayOf(start) + 7 * DAY_MS);
  const y = +start.slice(0, 4), m = +start.slice(5, 7) - 1 + (b === "month" ? 1 : b === "quarter" ? 3 : 12);
  return periodKey(isoOf(Date.UTC(y, m, 1)), b);
}
const periodEnd = (key, b) => isoOf(dayOf(periodStart(nextPeriod(key, b), b)) - DAY_MS);
const PER_YEAR = { day: 365, week: 52, month: 12, quarter: 4, year: 1 };
const YEAR_LAG = { week: 52, month: 12, quarter: 4 };
/**
 * Flags the first and last period when the data only reaches part of them: it starts or stops more than about one
 * gap-between-dates short of the period's edge. Monthly bills from June to October: 2026 Q2 and Q4 are partial, Q3 whole,
 * and every month is whole (a bill mid-month isn't a partial month).
 */
function markIncomplete(periods, dated) {
  const days = [...new Set(dated.map((x) => x.d))].map(dayOf);
  if (days.length < 2) return;
  const gaps = days.slice(1).map((d, i) => (d - days[i]) / DAY_MS).sort((a, b) => a - b);
  const reach = median(gaps) * 1.5, first = periods[0], last = periods[periods.length - 1];
  if ((days[0] - dayOf(first.from)) / DAY_MS > reach) first.incomplete = true;
  if ((dayOf(last.to) - days[days.length - 1]) / DAY_MS > reach) last.incomplete = true;
}
const BUCKET_UP = { day: "week", week: "month", month: "quarter", quarter: "year" };
const periodCount = (from, to, b) => { let n = 1; for (let k = periodKey(from, b), end = periodKey(to, b); k !== end && n <= MAX_PERIODS; k = nextPeriod(k, b)) n++; return n; };
/**
 * "Automatic": the span of the data gives a starting period, then it moves up while most periods would be empty, so one
 * bill a month is charted per month and not as a value every fourth week. Only as far as months: past that, gaps read
 * fine, and rare events keep their timing. Nor into a single period, which would be no trend at all.
 */
function autoBucket(dated) {
  const from = dated[0].d, to = dated[dated.length - 1].d, days = (dayOf(to) - dayOf(from)) / DAY_MS;
  let b = days <= 45 ? "day" : days <= 200 ? "week" : days <= 5 * 366 ? "month" : days <= 15 * 366 ? "quarter" : "year";
  const used = (x) => new Set(dated.map((r) => periodKey(r.d, x))).size;
  while ((b === "day" || b === "week") && used(b) < periodCount(from, to, b) / 2 && used(BUCKET_UP[b]) > 1) b = BUCKET_UP[b];
  return b;
}

/** What a series of per-period values says: latest vs before and a year earlier, highs and lows, the overall direction. */
function summarize(values, periods, bucket, today, { flow = false, overall = null } = {}) {
  const pts = values.map((v, i) => [i, v]).filter(([, v]) => v != null);
  if (!pts.length) return null;
  const at = (i) => ({ period: periods[i].key, value: values[i] });
  const [li, lv] = pts[pts.length - 1];
  const pct = (now, was) => (was ? Math.round(((now - was) / Math.abs(was)) * 1000) / 10 : null);
  // A total grows with how much of the period has data, so a period the data only partly reaches can't be compared with
  // a whole one. An average doesn't have that problem.
  const fair = (i) => !flow || !periods[i].incomplete;
  const whole = pts.filter(([i]) => fair(i)), use = whole.length ? whole : pts;
  const out = { latest: at(li), periods_with_values: pts.length, periods_compared: use.length, left_out: pts.length - use.length };
  if (li > 0 && values[li - 1] != null && fair(li) && fair(li - 1)) out.previous = { ...at(li - 1), change: round2(lv - values[li - 1]), change_pct: pct(lv, values[li - 1]) };
  const lag = YEAR_LAG[bucket];
  if (lag && li - lag >= 0 && values[li - lag] != null && fair(li) && fair(li - lag)) out.year_ago = { ...at(li - lag), change: round2(lv - values[li - lag]), change_pct: pct(lv, values[li - lag]) };
  let hi = use[0], lo = use[0];
  for (const p of use) { if (p[1] > hi[1]) hi = p; if (p[1] < lo[1]) lo = p; }
  out.high = at(hi[0]); out.low = at(lo[0]);
  out.mean = round2(use.reduce((s, p) => s + p[1], 0) / use.length); // per period: only means something for counts and totals
  if (overall) out.overall = overall; // an average or median of every row: never an average of the periods' averages
  if (use.length >= 4) { // least squares over the period index: how much it moves per year, and how steadily
    const n = use.length, mx = use.reduce((s, p) => s + p[0], 0) / n, my = out.mean;
    let sxy = 0, sxx = 0, syy = 0;
    for (const [x, y] of use) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
    const slope = sxx ? sxy / sxx : 0, r2 = sxx && syy ? (sxy * sxy) / (sxx * syy) : 0;
    out.trend = { per_year: round2(slope * PER_YEAR[bucket]), per_period: round2(slope), fit: Math.round(r2 * 100) / 100, direction: r2 < 0.3 || !slope ? "none" : slope > 0 ? "up" : "down" };
  }
  const last = periods[li];
  if (today >= last.from && today <= last.to) out.partial = true; // the period isn't over yet
  return out;
}

/** Run a sanitized spec that has a `trend`: the rows it selects, counted or totalled per period. */
export function trendSpec(spec, catalog, metas, records, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const t = spec.trend ?? { date: "@date", bucket: "auto", measures: [{ fn: "count" }] };
  const { table, kept, val, info, currency, docCount } = selectRows(spec, catalog, metas, records);
  let dated = [], undated = 0;
  for (const r of kept) {
    const v = val(r, t.date);
    const d = typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
    if (!d) { undated++; continue; }
    if ((t.from && d < t.from) || (t.to && d > t.to)) continue;
    dated.push({ r, d });
  }
  const base = { spec, matched: kept.length, undated, documents: docCount, currency, date_label: info(t.date).label };
  const measureInfo = t.measures.map((m) => ({
    ...m, key: `${m.fn}:${m.path ?? ""}`,
    label: m.fn === "count" ? (table ? "Rows" : "Documents") : fnLabel(m.fn, info(m.path).label),
    money: !["count", "distinct"].includes(m.fn) && !!info(m.path).money,
    integer: ["count", "distinct"].includes(m.fn),
  }));
  if (!dated.length) return { ...base, bucket: t.bucket === "auto" ? "month" : t.bucket, auto: t.bucket === "auto", periods: [], dated: 0, measures: measureInfo.map((m) => ({ ...m, all: [], series: [], summary: null })), split: null };

  dated.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  let bucket = t.bucket === "auto" ? autoBucket(dated) : t.bucket;
  const span = (b) => periodCount(dated[0].d, dated[dated.length - 1].d, b);
  let coarser = false;
  while (BUCKET_UP[bucket] && span(bucket) > MAX_PERIODS) { bucket = BUCKET_UP[bucket]; coarser = true; } // 20 years by day would be 7,000 points
  let keys = [];
  for (let k = periodKey(dated[0].d, bucket), end = periodKey(dated[dated.length - 1].d, bucket); ; k = nextPeriod(k, bucket)) { keys.push(k); if (k === end) break; }
  if (t.last && keys.length > t.last) { // the latest N periods of the data
    keys = keys.slice(-t.last);
    const start = periodStart(keys[0], bucket);
    dated = dated.filter((x) => x.d >= start);
  }
  const periods = keys.map((key) => ({ key, from: periodStart(key, bucket), to: periodEnd(key, bucket) }));
  const index = new Map(keys.map((k, i) => [k, i]));
  const byPeriod = keys.map(() => []);
  for (const x of dated) byPeriod[index.get(periodKey(x.d, bucket))].push(x.r);
  periods.forEach((p, i) => { p.rows = byPeriod[i].length; });
  markIncomplete(periods, dated);

  // split: one line per value, the biggest 4, the rest as Other
  let split = null, seriesRows = null;
  if (t.split) {
    const groups = [...groupRows(dated.map((x) => x.r), t.split, null, val, info).values()].sort((a, b) => b.rows.length - a.rows.length || cmp(a.name, b.name));
    const shown = groups.slice(0, MAX_SERIES), rest = groups.slice(MAX_SERIES);
    const sets = shown.map((g) => ({ name: g.name == null ? "(none)" : typeof g.name === "boolean" ? (g.name ? "Yes" : "No") : String(g.name), value: g.key, rows: new Set(g.rows) }));
    if (rest.length) sets.push({ name: `Other (${rest.length})`, other: true, rows: new Set(rest.flatMap((g) => g.rows)) });
    seriesRows = sets.map((st) => byPeriod.map((rs) => rs.filter((r) => st.rows.has(r))));
    split = { path: t.split, label: info(t.split).label, series: sets.map((st) => ({ name: st.name, value: st.value ?? null, other: !!st.other, rows: st.rows.size })) };
  }
  const zeroIfEmpty = (fn) => ["count", "sum", "distinct"].includes(fn);
  const cell = (rs, m) => (rs.length ? aggregate(rs, m, val) : zeroIfEmpty(m.fn) ? 0 : null);
  const allRows = dated.map((x) => x.r);
  const measures = measureInfo.map((m) => {
    const all = byPeriod.map((rs) => cell(rs, m));
    const typical = m.fn === "avg" || m.fn === "median"; // a typical row: its value doesn't add up across rows or periods
    const whole = typical ? aggregate(allRows, m, val) : null;
    const overall = whole == null ? null : { value: whole, n: numbers(allRows, val, m.path).length };
    const totals = typical ? { label: fnLabel("sum", info(m.path).label), values: byPeriod.map((rs) => (rs.length ? aggregate(rs, { fn: "sum", path: m.path }, val) : null)) } : null;
    return { ...m, all, ...(totals ? { totals } : {}), series: seriesRows ? seriesRows.map((sr, i) => ({ name: split.series[i].name, values: sr.map((rs) => cell(rs, m)) })) : [],
      summary: summarize(all, periods, bucket, today, { flow: zeroIfEmpty(m.fn), overall }) };
  });
  return { ...base, bucket, auto: t.bucket === "auto", coarser, periods, dated: dated.length, measures, split };
}

function columnMap(catalog, type, table) {
  const cols = new Map();
  for (const c of catalog.specials) cols.set(c.path, c);
  for (const c of (table ? table.columns : type?.columns ?? [])) cols.set(c.path, c);
  return cols;
}

function defaultColumns(type, table) {
  if (table) {
    const row = table.columns.filter((c) => c.scope !== "document");
    return row.slice(0, 6).map((c) => c.path);
  }
  const cols = ["@date", "@sender"];
  if (!type) return [...cols, "@type", "@total", "@tags"];
  return [...cols, ...type.columns.filter((c) => c.type === "number").slice(0, 3).map((c) => c.path), "@tags"];
}

// ------------------------------------------------------------------ choosing the rows
const bucketOf = (iso, b) => {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}/.test(iso)) return null;
  if (b === "month") return iso.slice(0, 7);
  if (b === "year") return iso.slice(0, 4);
  return `${iso.slice(0, 4)}-Q${Math.floor((Number(iso.slice(5, 7)) - 1) / 3) + 1}`;
};
const asText = (v) => (Array.isArray(v) ? v.join(", ") : v == null ? "" : String(v));
function test(v, w) {
  if (w.op === "empty") return v == null || v === "" || (Array.isArray(v) && !v.length);
  if (w.op === "notempty") return !(v == null || v === "" || (Array.isArray(v) && !v.length));
  if (v == null) return w.op === "ne";
  const q = w.value.trim();
  if (Array.isArray(v)) { // a list (tags): eq = has it, ne = hasn't, contains = any item contains
    const items = v.map((x) => String(x).toLowerCase()), ql = q.toLowerCase();
    if (w.op === "eq") return items.includes(ql);
    if (w.op === "ne") return !items.includes(ql);
    if (w.op === "contains") return items.some((x) => x.includes(ql));
    return false;
  }
  if (typeof v === "number") {
    if (w.op === "contains") return String(v).includes(q);
    if (q === "") return true; // a condition still being typed doesn't hide everything
    const n = Number(q);
    if (!Number.isFinite(n)) return false;
    return { eq: v === n, ne: v !== n, gt: v > n, gte: v >= n, lt: v < n, lte: v <= n }[w.op];
  }
  if (typeof v === "boolean") {
    const b = /^(true|yes|1|paid)$/i.test(q);
    return w.op === "eq" ? v === b : w.op === "ne" ? v !== b : false;
  }
  const a = String(v).toLowerCase(), b = q.toLowerCase();
  if (w.op === "contains") return a.includes(b);
  if (w.op === "eq") return a === b;
  if (w.op === "ne") return a !== b;
  if (b === "") return true;
  return { gt: a > b, gte: a >= b, lt: a < b, lte: a <= b }[w.op]; // dates and text compare as text (ISO dates sort right)
}

/** The rows a spec selects (filters applied), and how to read a column off a row. */
function selectRows(spec, catalog, metas, records) {
  const type = spec.type === "*" ? null : catalog.types.find((t) => t.id === spec.type);
  const table = spec.source !== "documents" ? type?.tables.find((t) => t.path === spec.source) : null;
  const colInfo = columnMap(catalog, type, table);
  const f = spec.filters ?? {};
  const text = f.text?.trim().toLowerCase();
  let docs = metas.filter((m) => (spec.type === "*" || m.schema_id === spec.type) && matchesTags(m, f.tags ?? [], f.match ?? "any"));
  if (text && !table) docs = docs.filter((m) => (m.search ?? "").includes(text) || m.filename.toLowerCase().includes(text));

  // one entry per row: {m, item}
  const rows = [];
  for (const m of docs) {
    const data = records[m.id]?.data;
    if (table) {
      const items = getPath(data, table.path);
      if (Array.isArray(items)) for (const item of items) if (item && typeof item === "object") rows.push({ m, item });
    } else rows.push({ m, item: null });
  }
  const payeeFrom = table?.columns.find((c) => c.path === "@payee")?.from;
  const tableDate = table?.columns.find((c) => c.type === "date" && c.scope === "row")?.path;
  const val = (r, p) => {
    if (p === "@payee" && payeeFrom) { const d = r.item?.[payeeFrom]; return typeof d === "string" ? payeeName(d) || d : null; }
    if (p.startsWith("@")) return special(p, r.m);
    if (p.startsWith(DOC)) return getPath(records[r.m.id]?.data, p.slice(DOC.length));
    return getPath(table ? r.item : records[r.m.id]?.data, p);
  };
  const dateOf = (r) => (tableDate ? val(r, tableDate) ?? docDate(r.m) : docDate(r.m));
  const kept = rows.filter((r) => {
    const d = dateOf(r);
    if (f.from && !(d >= f.from)) return false;
    if (f.to && !(d <= f.to)) return false;
    for (const w of f.where ?? []) if (!test(val(r, w.path), w)) return false;
    if (text && table && !Object.values(r.item).some((v) => asText(v).toLowerCase().includes(text))) return false;
    return true;
  });
  const curs = {};
  for (const r of kept) if (r.m.core?.currency) curs[r.m.core.currency] = (curs[r.m.core.currency] ?? 0) + 1;
  const currency = Object.entries(curs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const info = (p) => colInfo.get(p) ?? { path: p, label: label(p), type: "text" };
  return { type, table, kept, val, dateOf, info, currency, docCount: new Set(kept.map((r) => r.m.id)).size };
}

const numbers = (rs, val, path) => {
  const xs = [];
  const seen = path.startsWith(DOC) || path.startsWith("@") ? new Set() : null; // a document's own value, seen from its table rows, counts once
  for (const r of rs) {
    if (seen) { if (seen.has(r.m.id)) continue; seen.add(r.m.id); }
    const x = val(r, path);
    if (typeof x === "number" && Number.isFinite(x)) xs.push(x);
  }
  return xs;
};
const median = (sorted) => (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
const textKey = (v) => (typeof v === "string" ? v.trim().toLowerCase() : String(v));
function aggregate(rs, a, val) {
  if (a.fn === "count") return rs.length;
  if (a.fn === "distinct") {
    const seen = new Set();
    for (const r of rs) { const v = val(r, a.path); for (const x of Array.isArray(v) ? v : [v]) if (x != null && x !== "") seen.add(textKey(x)); }
    return seen.size;
  }
  const xs = numbers(rs, val, a.path);
  if (!xs.length) return null;
  if (a.fn === "sum") return round2(xs.reduce((s, x) => s + x, 0));
  if (a.fn === "avg") return round2(xs.reduce((s, x) => s + x, 0) / xs.length);
  if (a.fn === "median") return round2(median(xs.sort((x, y) => x - y)));
  return a.fn === "min" ? xs.reduce((m, x) => (x < m ? x : m)) : xs.reduce((m, x) => (x > m ? x : m));
}
export const FN_WORD = { sum: "Total", avg: "Average", median: "Median", min: "Lowest", max: "Highest", distinct: "Distinct", count: "Count" };
/** "Total" + "Total amount (totals)" is "Total amount (totals)", not "Total total amount (totals)". */
export const fnLabel = (fn, label) => (fn === "sum" && /^total\b/i.test(label) ? label : `${FN_WORD[fn]} ${label.toLowerCase()}`);

/** Group rows by a column (a date column by period). A list (tags) puts a row in a group per item. Keys merge case-insensitively. */
function groupRows(rows, by, bucket, val, info) {
  const groups = new Map();
  const isText = info(by).type === "text";
  for (const r of rows) {
    const v = val(r, by);
    const keys = Array.isArray(v) ? (v.length ? v : [null]) : [bucket ? bucketOf(v, bucket) : v];
    for (let k of keys) {
      if (typeof k === "string") k = k.trim();
      const id = k == null || k === "" ? "\u0000none" : typeof k === "string" && !bucket && isText ? k.toLowerCase() : String(k);
      let grp = groups.get(id);
      if (!grp) groups.set(id, (grp = { id, key: k == null || k === "" ? null : k, names: {}, rows: [], docs: new Set() }));
      if (typeof k === "string") grp.names[k] = (grp.names[k] ?? 0) + 1;
      grp.rows.push(r); grp.docs.add(r.m.id);
    }
  }
  for (const g of groups.values()) g.name = typeof g.key === "string" && !bucket ? Object.entries(g.names).sort((a, b) => b[1] - a[1])[0][0] : g.key;
  return groups;
}

// ------------------------------------------------------------------ running a spec
/**
 * Run a sanitized spec. `metas` = the user's results (list metadata, already scoped by any outer tag filter);
 * `records` = id -> full record for the documents of the spec's type (only needed for data fields).
 */
export function runSpec(spec, catalog, metas, records) {
  const { table, kept, val, info, currency, docCount } = selectRows(spec, catalog, metas, records);
  const col = (p, extra = {}) => ({ key: p, label: info(p).label, type: info(p).type, money: !!info(p).money, ...extra });
  const base = { spec, documents: docCount, currency, matched: kept.length };

  if (!spec.group) {
    const columns = spec.columns.map((p) => col(p));
    const out = kept.map((r) => ({ doc: r.m.id, values: spec.columns.map((p) => { const v = val(r, p); return Array.isArray(v) ? v.join(", ") : typeof v === "object" && v !== null ? JSON.stringify(v) : v; }) }));
    const si = spec.sort ? spec.columns.indexOf(spec.sort.by) : spec.columns.findIndex((p) => info(p).type === "date");
    const dir = spec.sort ? (spec.sort.dir === "asc" ? 1 : -1) : -1;
    if (si >= 0) out.sort((a, b) => (a.values[si] == null) - (b.values[si] == null) || cmp(a.values[si], b.values[si]) * dir);
    const totals = columns.map((c, i) => (c.type === "number" ? round2(out.reduce((s, r) => s + (typeof r.values[i] === "number" ? r.values[i] : 0), 0)) : null));
    return { ...base, columns, rows: out.slice(0, MAX_ROWS), total_rows: out.length, truncated: out.length > MAX_ROWS, totals, grouped: false };
  }

  const g = spec.group;
  const groups = [...groupRows(kept, g.by, g.bucket, val, info).values()];
  const byCol = col(g.by, { label: g.bucket ? `${info(g.by).label} (${g.bucket})` : info(g.by).label, type: g.bucket ? "period" : info(g.by).type, money: false });
  const aggLabel = (a) => fnLabel(a.fn, info(a.path).label);
  const aggMoney = (a) => !!info(a.path).money && !["distinct", "count"].includes(a.fn);
  // empty values go last whichever way it is sorted (highest first would otherwise put them on top)
  const order = (out, sortIdx, dir) => out.sort((a, b) => (a.values[0] == null) - (b.values[0] == null) || (a.values[sortIdx] == null) - (b.values[sortIdx] == null) || cmp(a.values[sortIdx], b.values[sortIdx]) * dir || cmp(a.values[0], b.values[0]));

  if (g.split) {
    // a cross-table: one row per group, one column per value of the split column, each cell the first total (or a count)
    const measure = (!g.split.count && g.aggs[0]) || { fn: "count" };
    const splits = [...groupRows(kept, g.split.by, g.split.bucket, val, info).values()];
    if (g.split.bucket) splits.sort((a, b) => (a.key == null) - (b.key == null) || cmp(a.key, b.key));
    else splits.sort((a, b) => b.rows.length - a.rows.length || cmp(a.name, b.name));
    let shown = splits, rest = [];
    if (splits.length > MAX_SPLIT) {
      // keep the biggest (for periods, the latest); the rest go into "Other"
      shown = g.split.bucket ? splits.slice(-MAX_SPLIT + 1) : splits.slice(0, MAX_SPLIT - 1);
      const keep = new Set(shown);
      rest = splits.filter((s) => !keep.has(s));
    }
    const splitCol = (s) => ({ key: `split:${s.id}`, label: s.name == null ? "(none)" : typeof s.name === "boolean" ? (s.name ? "Yes" : "No") : String(s.name), type: "number", money: measure.fn !== "count" && aggMoney(measure), split: s.name ?? null });
    const columns = [byCol, ...shown.map(splitCol),
      ...(rest.length ? [{ key: "split:\u0000other", label: `Other (${rest.length})`, type: "number", money: measure.fn !== "count" && aggMoney(measure), other: true }] : []),
      { key: "total", label: "All", type: "number", money: measure.fn !== "count" && aggMoney(measure) }];
    const ids = shown.map((s) => s.id), restIds = new Set(rest.map((s) => s.id));
    const splitIdOf = new Map(); // row -> split ids (a list column can put a row in several)
    for (const s of splits) for (const r of s.rows) { let a = splitIdOf.get(r); if (!a) splitIdOf.set(r, (a = [])); a.push(s.id); }
    const cellsFor = (rows) => {
      const byId = new Map();
      for (const r of rows) for (const id of splitIdOf.get(r) ?? []) { const k = restIds.has(id) ? "\u0000other" : id; let a = byId.get(k); if (!a) byId.set(k, (a = [])); a.push(r); }
      const cell = (rs) => (rs?.length ? aggregate(rs, measure, val) : null);
      return [...ids.map((id) => cell(byId.get(id))), ...(rest.length ? [cell(byId.get("\u0000other"))] : []), cell(rows)];
    };
    let out = groups.map((grp) => ({ docs: [...grp.docs].slice(0, 200), size: grp.rows.length, values: [grp.name, ...cellsFor(grp.rows)] }));
    if (spec.sort || g.bucket) {
      const sortIdx = spec.sort?.by === "total" ? columns.length - 1 : 0;
      out = order(out, sortIdx, spec.sort ? (spec.sort.dir === "asc" ? 1 : -1) : 1);
    } else out.sort((a, b) => (a.values[0] == null) - (b.values[0] == null) || b.size - a.size || cmp(a.values[0], b.values[0])); // biggest groups first
    for (const row of out) delete row.size;
    const totals = [null, ...cellsFor(kept)];
    return { ...base, columns, rows: out.slice(0, MAX_ROWS), total_rows: out.length, truncated: out.length > MAX_ROWS, totals, grouped: true,
      pivot: { measure: measure.fn === "count" ? (table ? "Rows" : "Documents") : aggLabel(measure), fn: measure.fn, by: g.by, split: g.split.by, bucket: g.split.bucket ?? null } };
  }

  const columns = [byCol,
    { key: "count", label: table ? "Rows" : "Documents", type: "number", money: false },
    ...g.aggs.map((a) => ({ key: `${a.fn}:${a.path}`, label: aggLabel(a), type: "number", money: aggMoney(a) }))];
  let out = groups.map((grp) => ({ docs: [...grp.docs].slice(0, 200), values: [grp.name, grp.rows.length, ...g.aggs.map((a) => aggregate(grp.rows, a, val))] }));
  const sortIdx = spec.sort ? columns.findIndex((c) => c.key === spec.sort.by) : g.bucket ? 0 : 1;
  const dir = spec.sort ? (spec.sort.dir === "asc" ? 1 : -1) : g.bucket ? 1 : -1;
  out = order(out, sortIdx, dir);
  // the footer: the same totals over every row (a sum of sums, but a true average / median / count of the whole set)
  const totals = columns.map((c, i) => (i === 0 ? null : c.key === "count" ? kept.length : aggregate(kept, g.aggs[i - 2], val)));
  return { ...base, columns, rows: out.slice(0, MAX_ROWS), total_rows: out.length, truncated: out.length > MAX_ROWS, totals, grouped: true };
}
function cmp(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a), String(b));
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }); // far faster than localeCompare per pair

// ------------------------------------------------------------------ the overview: what each field holds
const tidy = (x) => Number(x.toFixed(10));
function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}
function binsFor(xs, allInt) {
  const n = xs.length, min = xs[0], max = xs[n - 1];
  if (min === max) return [{ lo: min, hi: max, count: n }];
  if (allInt && max - min < 25) { // one bar per whole number: ages, places, counts
    const bins = Array.from({ length: max - min + 1 }, (_, i) => ({ lo: min + i, hi: min + i + 1, count: 0 }));
    for (const x of xs) bins[x - min].count++;
    return bins;
  }
  let step = niceStep((max - min) / 14);
  if (allInt) step = Math.max(1, Math.round(step));
  const start = tidy(Math.floor(min / step) * step), nb = Math.floor((max - start) / step) + 1;
  const bins = Array.from({ length: nb }, (_, i) => ({ lo: tidy(start + i * step), hi: tidy(start + (i + 1) * step), count: 0 }));
  for (const x of xs) bins[Math.min(nb - 1, Math.floor((x - start) / step))].count++;
  return bins;
}
function numberStats(xs, integer) {
  xs.sort((a, b) => a - b);
  const n = xs.length, min = xs[0], max = xs[n - 1], sum = xs.reduce((s, x) => s + x, 0);
  const q = (p) => { const i = (n - 1) * p, lo = Math.floor(i); return xs[lo] + (xs[Math.min(lo + 1, n - 1)] - xs[lo]) * (i - lo); };
  const allInt = integer || xs.every(Number.isInteger);
  // a few far-out values (a typo of 662,513 among Wilks scores around 300, one rent payment among coffees) would squash
  // every other bar into one: draw the bulk, and say how many were left out of the picture
  const p25 = q(0.25), p75 = q(0.75), iqr = p75 - p25;
  let drawn = xs, below = 0, above = 0;
  if (iqr > 0) {
    const lo = p25 - 3 * iqr, hi = p75 + 3 * iqr;
    below = xs.findIndex((x) => x >= lo); above = n - 1 - xs.findLastIndex((x) => x <= hi);
    // only when they are rare: on a bank statement the rent and the salary are far out too, and they are the point
    if (below + above > Math.max(1, n * 0.02)) below = above = 0;
    else if (below + above) drawn = xs.slice(below, n - above);
  }
  return { min, max, sum: round2(sum), mean: round2(sum / n), median: round2(q(0.5)), p25: round2(p25), p75: round2(p75), integer: allInt,
    bins: binsFor(drawn, allInt), ...(below + above ? { outside: { below, above } } : {}), negative: xs.filter((x) => x < 0).length };
}
function textStats(vals) {
  const m = new Map();
  for (const v of vals) {
    const k = textKey(v);
    let e = m.get(k);
    if (!e) m.set(k, (e = { names: {}, count: 0 }));
    e.count++; e.names[v] = (e.names[v] ?? 0) + 1;
  }
  const all = [...m.values()].map((e) => ({ value: Object.entries(e.names).sort((a, b) => b[1] - a[1])[0][0], count: e.count })).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)); // not localeCompare: 20,000 names
  const top = all.slice(0, 8);
  const unique = all.length > 12 && all.length >= vals.length * 0.85;
  return { distinct: all.length, top, others: vals.length - top.reduce((s, x) => s + x.count, 0), unique,
    ...(unique ? { samples: all.slice(0, 4).map((x) => x.value) } : {}),
    long: vals.reduce((s, v) => s + String(v).length, 0) / vals.length > 60 };
}
function dateStats(vals) {
  const ds = vals.filter((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)).map((v) => v.slice(0, 10)).sort();
  if (!ds.length) return null;
  const min = ds[0], max = ds[ds.length - 1];
  const months = (Number(max.slice(0, 4)) - Number(min.slice(0, 4))) * 12 + Number(max.slice(5, 7)) - Number(min.slice(5, 7));
  const bucket = months === 0 ? "day" : months <= 36 ? "month" : "year";
  const keyOf = (d) => (bucket === "day" ? d : bucket === "month" ? d.slice(0, 7) : d.slice(0, 4));
  const counts = new Map();
  for (const d of ds) counts.set(keyOf(d), (counts.get(keyOf(d)) ?? 0) + 1);
  const bins = [];
  if (bucket === "day") for (let d = Number(min.slice(8, 10)); d <= Number(max.slice(8, 10)); d++) { const k = `${min.slice(0, 8)}${String(d).padStart(2, "0")}`; bins.push({ key: k, count: counts.get(k) ?? 0 }); }
  else if (bucket === "month") for (let y = Number(min.slice(0, 4)), mo = Number(min.slice(5, 7)); y * 12 + mo <= Number(max.slice(0, 4)) * 12 + Number(max.slice(5, 7)); mo === 12 ? (y++, mo = 1) : mo++) { const k = `${y}-${String(mo).padStart(2, "0")}`; bins.push({ key: k, count: counts.get(k) ?? 0 }); }
  else for (let y = Number(min.slice(0, 4)); y <= Number(max.slice(0, 4)); y++) bins.push({ key: String(y), count: counts.get(String(y)) ?? 0 });
  return { min, max, bucket, bins, invalid: vals.length - ds.length };
}

/** One field over a set of rows: how often it's filled and what it holds. */
function fieldProfile(c, rows, val, scope) {
  const vals = [];
  for (const r of rows) {
    const v = val(r, c.path);
    if (Array.isArray(v) ? v.length : v != null && v !== "" && typeof v !== "object") vals.push(v);
  }
  const out = { path: c.path, label: c.label, type: c.type, money: !!c.money, scope, of: rows.length, filled: vals.length };
  if (!vals.length) return out;
  if (c.type === "number") {
    const xs = vals.filter((v) => typeof v === "number" && Number.isFinite(v));
    if (xs.length) out.number = numberStats(xs, c.integer);
  } else if (c.type === "date") out.date = dateStats(vals);
  else if (c.type === "boolean") out.boolean = { yes: vals.filter((v) => v === true).length, no: vals.filter((v) => v === false).length };
  else if (c.type === "list") out.text = textStats(vals.flat().filter((x) => x != null && x !== "").map(String));
  else out.text = textStats(vals.map(String));
  return out;
}

/**
 * The overview of the rows a spec selects (columns, grouping and sort are ignored): row and document counts, then a
 * profile of every field. On table rows, the document's own fields are profiled once per document, not once per row.
 */
export function profileSpec(spec, catalog, metas, records) {
  const { type, table, kept, val, dateOf, currency, docCount } = selectRows(spec, catalog, metas, records);
  const dates = kept.map(dateOf).filter((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
  const out = { spec, rows: kept.length, documents: docCount, currency, from: dates[0] ?? null, to: dates[dates.length - 1] ?? null, fields: [], empty: [], tables: [] };
  const core = type?.core ?? {};
  const own = new Set(type?.columns.map((c) => c.path) ?? []);
  const plan = [];
  if (table) {
    for (const c of table.columns) plan.push({ c, scope: c.scope === "document" ? "document" : "row" });
  } else {
    // the general columns, unless the type's own field is the same thing (a meet's date is already "Meet date")
    const general = [["@date", core.date], ["@sender", core.vendor], ["@total", core.total], ["@tags"], ["@paid"], ["@currency", core.currency]];
    if (!type) general.splice(2, 0, ["@type"]);
    for (const [p, same] of general) if (!(same && own.has(same))) plan.push({ c: catalog.specials.find((s) => s.path === p), scope: "general" });
    for (const c of type?.columns ?? []) plan.push({ c, scope: "document" });
  }
  // a document field seen from table rows is counted once per document
  const perDoc = [];
  if (table) { const seen = new Set(); for (const r of kept) if (!seen.has(r.m.id)) { seen.add(r.m.id); perDoc.push({ m: r.m, item: null }); } }
  for (const { c, scope } of plan.slice(0, MAX_PROFILE)) {
    const p = fieldProfile(c, table && scope === "document" ? perDoc : kept, val, scope);
    if (p.filled) out.fields.push(p);
    else if (!(c.path === "@paid" || c.path === "@currency" || c.path === "@tags" || c.path === "@total")) out.empty.push(c.label);
  }
  // in document mode: the tables inside these documents, with how many rows they hold
  if (!table && type) {
    for (const t of type.tables) {
      let n = 0, docs = 0;
      for (const r of kept) { const items = getPath(records[r.m.id]?.data, t.path); if (Array.isArray(items) && items.length) { n += items.length; docs++; } }
      out.tables.push({ path: t.path, label: t.label, rows: n, documents: docs, columns: t.columns.filter((c) => c.scope === "row").length });
    }
  }
  return out;
}

// ------------------------------------------------------------------ saved reports
export function sanitizeReports(list, catalog) {
  if (!Array.isArray(list)) bad("Expected a list of reports");
  if (list.length > 50) bad("At most 50 saved reports");
  const ids = new Set();
  return list.map((r) => {
    const id = typeof r?.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(r.id) ? r.id : bad("A report has a bad id");
    if (ids.has(id)) bad("Duplicate report id");
    ids.add(id);
    const name = typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 80) : bad("Give the report a name");
    // a saved report may name a type that has no documents right now (all deleted): keep it as it is
    let spec = r.spec;
    if (catalog.types.some((t) => t.id === spec?.type) || spec?.type === "*") spec = sanitizeSpec(spec, catalog).spec;
    else if (!spec || typeof spec !== "object" || JSON.stringify(spec).length > 20000) bad("Bad report definition");
    return { id, name, spec };
  });
}
