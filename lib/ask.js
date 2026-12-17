// Ask the library a question in plain words. The model never sees the documents and never does arithmetic: it only turns
// the question into an Explore report (lib/explore.js) from a description of what the library contains. The server then
// checks that report against the catalogue and runs it, so every number shown is computed from the stored data, and the
// user sees exactly how the question was read (and can adjust it).
import { chat } from "./extract.js";
import { OPS, FNS, BUCKETS, PERIODS, SHOW, sanitizeSpec } from "./explore.js";
import { HttpError } from "./schemas.js";

const nullable = (t) => ({ type: [t, "null"] });
export const QUERY_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["title", "type", "source", "columns", "filters", "group", "sort"],
  properties: {
    title: { type: "string", description: "A short title for the result, e.g. 'Spending by payee, 2026'" },
    type: { type: "string", description: "A document type id from the catalogue, or * for every type" },
    source: { type: "string", description: "'documents' for one row per document, or a table path to get one row per table row" },
    columns: { type: "array", items: { type: "string" } },
    filters: {
      type: "object", additionalProperties: false, required: ["tags", "from", "to", "text", "where"],
      properties: {
        tags: { type: "array", items: { type: "string" } },
        from: nullable("string"), to: nullable("string"), text: nullable("string"),
        where: { type: "array", items: { type: "object", additionalProperties: false, required: ["path", "op", "value"],
          properties: { path: { type: "string" }, op: { type: "string", enum: OPS }, value: nullable("string") } } },
      },
    },
    group: {
      type: "object", additionalProperties: false, required: ["by", "bucket", "split", "aggs"],
      properties: {
        by: nullable("string"), bucket: { type: ["string", "null"], enum: [...BUCKETS, null] },
        split: { type: ["string", "null"], description: "A second column for a cross-table (rows = by, columns = split), or null" },
        aggs: { type: "array", items: { type: "object", additionalProperties: false, required: ["path", "fn"], properties: { path: { type: "string" }, fn: { type: "string", enum: FNS } } } },
      },
    },
    sort: { type: "object", additionalProperties: false, required: ["by", "dir"], properties: { by: nullable("string"), dir: { type: "string", enum: ["asc", "desc"] } } },
  },
};

const SYSTEM = `You turn a question about a personal document library into a report definition (JSON). You do not answer the question yourself: the report is run on the real data and shown to the user.

How reports work:
- "type": one document type id from the catalogue, or "*" for all documents (then only @ columns exist).
- "source": "documents" = one row per document. A table path (e.g. "line_items") = one row per row of that table inside the documents, e.g. each transaction on bank statements or each item on receipts. Use a table when the question is about transactions, items, payees or merchants.
- Columns are paths from the catalogue for that type (or that table). On a table, the document's own fields are also columns, as doc:<path> (e.g. doc:meet_name, the meet a result row belongs to). Plus document columns: @date (date of the document), @sender (who it is from), @type, @file, @tags, @added, @total, @currency, @paid, @summary (a one-line AI summary, when one was made).
- filters.from / filters.to: YYYY-MM-DD, inclusive, on the row's date (a table's date column, else the document date). Today is {TODAY}; "this year" means {YEAR}-01-01 to {TODAY}, "last month" means the whole previous calendar month.
- filters.where: conditions. op is one of eq, ne, contains, gt, gte, lt, lte, empty, notempty; value is text (numbers as text). Use contains for names (payees, merchants, senders) since printed names vary.
- filters.tags: only when the question names a tag from the tag list.
- group: to total or count per something. group.by is a column; bucket (month, quarter, year) only for a date column. aggs: [{path, fn}] with fn sum, avg, median, min or max on number columns, or distinct (how many different values) on any column. Every group is also counted. With no grouping, set group.by to null, split to null and aggs to [].
- group.split: a second column, to compare two things at once as a cross-table, e.g. count by division split by sex, or spending by category split by year (a date split is by year). The cells hold the first agg, or a count if there is none. Usually null.
- sort.by: with a group, the group column, "count" or "<fn>:<path>" (e.g. "sum:amount"); without, one of the columns. Use null for the default order.
- On bank statements, money out is usually a negative amount (or category "debit"); money in is positive (category "credit").

Use only ids and paths that appear in the catalogue. Prefer few columns.

Example: "How much did I spend at each merchant on my statements this year?" ->
{"title":"Spending by payee, this year","type":"statement","source":"line_items","columns":["date","description","amount"],"filters":{"tags":[],"from":"{YEAR}-01-01","to":"{TODAY}","text":null,"where":[{"path":"amount","op":"lt","value":"0"}]},"group":{"by":"description","bucket":null,"split":null,"aggs":[{"path":"amount","fn":"sum"}]},"sort":{"by":"sum:amount","dir":"asc"}}

Example: "What was my balance each month?" ->
{"title":"Ending balance by month","type":"statement","source":"documents","columns":["@date","@sender","ending_balance"],"filters":{"tags":[],"from":null,"to":null,"text":null,"where":[]},"group":{"by":"@date","bucket":"month","split":null,"aggs":[{"path":"ending_balance","fn":"max"}]},"sort":{"by":"@date","dir":"asc"}}`;

/** A compact description of what the library holds, for the prompt. */
export function describeCatalog(catalog, tags) {
  const lines = [];
  for (const t of catalog.types) {
    lines.push(`type "${t.id}" (${t.name}, ${t.count} documents)`);
    lines.push(`  columns: ${t.columns.slice(0, 40).map((c) => `${c.path}:${c.type}`).join(", ") || "(none)"}`);
    for (const tb of t.tables) lines.push(`  table "${tb.path}": ${tb.columns.filter((c) => c.scope !== "document").map((c) => `${c.path}:${c.type}`).join(", ")} (and doc:<column> for the columns above)`);
  }
  lines.push(`tags: ${tags.length ? tags.slice(0, 60).map((t) => t.tag).join(", ") : "(none)"}`);
  return lines.join("\n");
}

export async function askLibrary(question, { catalog, tags, today = new Date().toISOString().slice(0, 10) }) {
  const q = String(question ?? "").trim();
  if (q.length < 3) throw new HttpError(400, "Type a question");
  if (q.length > 500) throw new HttpError(400, "Keep the question under 500 characters");
  if (!catalog.types.length) throw new HttpError(400, "Your library is empty: add documents first");
  const system = SYSTEM.replaceAll("{TODAY}", today).replaceAll("{YEAR}", today.slice(0, 4));
  const raw = await chat(system, `Catalogue:\n${describeCatalog(catalog, tags)}\n\nQuestion: ${q}`, QUERY_SCHEMA, "explore_query");
  // a model may name a type by its display name, or a table by its label: map those back before checking
  const t = catalog.types.find((x) => x.id === raw.type) ?? catalog.types.find((x) => x.name.toLowerCase() === String(raw.type).toLowerCase());
  if (t) raw.type = t.id;
  if (raw.type !== "*" && !t) raw.type = catalog.types[0].id;
  if (raw.group && !raw.group.by) raw.group = null;
  if (raw.group) raw.group.split = raw.group.split ? { by: raw.group.split } : null;
  if (raw.sort && !raw.sort.by) raw.sort = null;
  if (raw.filters) for (const k of ["from", "to", "text"]) if (raw.filters[k] == null) delete raw.filters[k];
  const { spec, warnings } = sanitizeSpec(raw, catalog, { strict: false });
  return { question: q, title: typeof raw.title === "string" ? raw.title.slice(0, 120) : q, spec, warnings };
}

// ------------------------------------------------------------------ questions about change over time (the Trends tab)
const WHERE = { type: "array", items: { type: "object", additionalProperties: false, required: ["path", "op", "value"],
  properties: { path: { type: "string" }, op: { type: "string", enum: OPS }, value: nullable("string") } } };
export const TREND_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["title", "type", "source", "filters", "date", "bucket", "last", "from", "to", "measures", "split", "show"],
  properties: {
    title: { type: "string", description: "A short title, e.g. 'Grocery spending per month'" },
    type: { type: "string", description: "A document type id from the catalogue, or * for every type" },
    source: { type: "string", description: "'documents' for one row per document, or a table path for one row per table row" },
    filters: { type: "object", additionalProperties: false, required: ["tags", "text", "where"],
      properties: { tags: { type: "array", items: { type: "string" } }, text: nullable("string"), where: WHERE } },
    date: { type: ["string", "null"], description: "The date column that places a row in time; null for the row's own date" },
    bucket: { type: "string", enum: PERIODS },
    last: { type: ["integer", "null"], description: "Only the latest N periods of the data, or null for all" },
    from: nullable("string"), to: nullable("string"),
    measures: { type: "array", items: { type: "object", additionalProperties: false, required: ["fn", "path"],
      properties: { fn: { type: "string", enum: FNS }, path: nullable("string") } } },
    split: { type: ["string", "null"], description: "A category column: one line per value, or null" },
    show: { type: "string", enum: SHOW },
  },
};

const TREND_SYSTEM = `You turn a question about how something in a personal document library changes over time into a trend definition (JSON). You do not answer the question yourself: the trend is computed from the real data and charted for the user.

How trends work:
- "type": one document type id from the catalogue, or "*" for all documents (then only @ columns exist).
- "source": "documents" = one row per document; a table path (e.g. "line_items", "results") = one row per row of that table, e.g. each transaction or each lifter's result. Use a table when the question is about transactions, items, payees, people or results.
- Columns are paths from the catalogue for that type (or that table). On a table, the document's own fields are columns too, as doc:<path>. Document columns every type has: @date, @sender, @type, @tags, @total, @currency.
- "date": the date column that places each row in time; null means the row's own date (a table's date column, else the document date).
- "bucket": day, week, month, quarter, year, or auto (picks from the span of the data). Use what the question says ("monthly", "per year"); otherwise auto.
- "last": only the latest N periods of the data (e.g. 12 with month for "the last year"); null for all. "from"/"to": YYYY-MM-DD on that date, or null. Today is {TODAY}.
- "measures": 1 to 4 things to chart per period: {fn:"count", path:null} counts rows; distinct counts different values of a column; sum, avg, median, min, max need a number column.
- "split": a category column to draw one line per value (the biggest 4, the rest as Other), e.g. per payee, per sex, per category. null when not asked for.
- "show": value (default), running (a running total, for "so far" / "cumulative"), or change (difference from the previous period).
- filters.where: conditions (op eq, ne, contains, gt, gte, lt, lte, empty, notempty; value as text). Use contains for names. On bank statements money out is a negative amount.

Use only ids and paths that appear in the catalogue.

Example: "How has my grocery spending changed month to month?" ->
{"title":"Grocery spending per month","type":"statement","source":"line_items","filters":{"tags":[],"text":null,"where":[{"path":"@payee","op":"contains","value":"grocery"},{"path":"amount","op":"lt","value":"0"}]},"date":null,"bucket":"month","last":null,"from":null,"to":null,"measures":[{"fn":"sum","path":"amount"}],"split":null,"show":"value"}

Example: "Are lifters getting stronger each year, men vs women?" ->
{"title":"Average total by year, by sex","type":"powerlifting","source":"results","filters":{"tags":[],"text":null,"where":[]},"date":null,"bucket":"year","last":null,"from":null,"to":null,"measures":[{"fn":"avg","path":"total_kg"},{"fn":"count","path":null}],"split":"sex","show":"value"}`;

export async function askTrend(question, { catalog, tags, today = new Date().toISOString().slice(0, 10) }) {
  const q = String(question ?? "").trim();
  if (q.length < 3) throw new HttpError(400, "Type a question");
  if (q.length > 500) throw new HttpError(400, "Keep the question under 500 characters");
  if (!catalog.types.length) throw new HttpError(400, "Your library is empty: add documents first");
  const system = TREND_SYSTEM.replaceAll("{TODAY}", today);
  const raw = await chat(system, `Catalogue:\n${describeCatalog(catalog, tags)}\n\nQuestion: ${q}`, TREND_SCHEMA, "trend_query");
  const t = catalog.types.find((x) => x.id === raw.type) ?? catalog.types.find((x) => x.name.toLowerCase() === String(raw.type).toLowerCase());
  if (t) raw.type = t.id;
  if (raw.type !== "*" && !t) raw.type = catalog.types[0].id;
  const filters = { tags: raw.filters?.tags ?? [], where: raw.filters?.where ?? [], ...(raw.filters?.text ? { text: raw.filters.text } : {}) };
  const trend = { date: raw.date || undefined, bucket: raw.bucket, last: raw.last ?? undefined, from: raw.from || undefined, to: raw.to || undefined,
    measures: (raw.measures ?? []).map((m) => (m.fn === "count" ? { fn: "count" } : m)), split: raw.split || undefined, show: raw.show };
  const { spec, warnings } = sanitizeSpec({ type: raw.type, source: raw.source, filters, trend }, catalog, { strict: false });
  return { question: q, title: typeof raw.title === "string" ? raw.title.slice(0, 120) : q, spec, warnings };
}
