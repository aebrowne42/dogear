// "Things to try": ideas for the home board, made from what this library actually holds. Each idea is a ready-made report,
// trend, question or widget. It is checked by running it first (an idea with nothing to show is left out), and it comes
// with a peek at its answer, so it reads as something found in your documents rather than a feature list.
// Pure: metadata, the Explore catalogue and the records in, JSON out. No model is used.
import { createHash } from "node:crypto";
import { sanitizeSpec, runSpec, trendSpec, profileSpec } from "./explore.js";

const idOf = (...parts) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
// numbers that identify or count rather than measure: not worth ranking or charting
const ID_LIKE = /(^|[._\s-])(id|ids|number|no|num|zip|postal|code|phone|year|age|place|rank|count|index|page|row|line|qty|quantity|last_?four|last4)$/i;
// labels that identify one document or row: grouping by them gives one group per document
const ID_TEXT = /(^|[._\s-])(id|number|no|num|code|ref|reference|auth_?code|last_?four|last4|account_number|routing_number|iban|swift_bic|tax_id|email|phone|address)$/i;
// rates and unit prices don't add up: never totalled
const NOT_ADDITIVE = /rate|percent|price|per_|average|avg|ratio/i;
const BEST_NUMBER = /(^|[._])(total|total_amount|amount|ending_balance|balance|total_kg|score|wilks|usage|kwh)$/i;
const GOOD_NUMBER = /total|amount|balance|score|wilks|cost|usage|spend|kwh|pm2/i;
const GOOD_NAME = /athlete|person|merchant|vendor|payee|sender|description|title|station|location|category|name/i;
const SPEND = new Set(["receipt", "payable"]);

/** "Athlete name" -> "athletes", "From" -> "senders", "Description" -> "items". */
function nouns(label) {
  let w = said(label).toLowerCase().replace(/\s+(name|id)$/, "").trim();
  if (w === "from") w = "sender";
  if (w === "description") w = "item";
  if (/s$/.test(w)) return w;
  return /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`;
}
const lower = (label) => label.charAt(0).toLowerCase() + label.slice(1);
/** A field's label for a sentence: "Total amount (totals)" -> "total amount"; units and acronyms kept ("PM2.5"). */
const said = (label) => {
  const m = label.match(/^(.*?)\s*\((.*)\)$/);
  // "Name (recipient)" says who: "recipient name"; "Total amount (totals)" is clear without it
  const t = !m ? label : !m[1].includes(" ") && !/^total$/i.test(m[1]) ? `${m[2]} ${m[1].toLowerCase()}` : m[1];
  return /^[A-Z0-9.]+\b/.test(t) && !/^[A-Z][a-z]/.test(t) ? t : lower(t);
};
/** "Total amount" totalled is still "Total amount", not "Total total amount". */
const measured = (fn, label) => (fn === "sum" ? (/^total\b/i.test(said(label)) ? said(label).replace(/^t/, "T") : `Total ${said(label)}`) : `${fn === "avg" ? "Average" : "Highest"} ${said(label)}`);
/** A type name as people read it ("air_quality_sensor_readings" -> "Air quality sensor readings", "Contract / Agreement" -> "Contract"). */
export const prettyType = (name) => { const t = String(name).split(" / ")[0].replace(/[_-]+/g, " ").trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
const plural = (n, w) => `${n.toLocaleString("en-US")} ${w}${n === 1 ? "" : "s"}`;
/** "12 powerlifting meet results documents", "1 generic document" (not "generic document document"). */
const docsOf = (n, tName) => (/document$/i.test(tName) ? plural(n, tName.toLowerCase()) : plural(n, `${tName.toLowerCase()} document`));

/** What one set of rows (a type's documents, or one table inside them) offers: numbers to measure, names, categories. */
function shapeOf(prof, table, core) {
  const own = prof.fields.filter((f) => (table ? f.scope === "row" : f.scope !== "row"));
  // on table rows, the document's own categories count too (the station a reading came from, a meet's federation)
  const docLevel = table ? prof.fields.filter((f) => f.scope === "document") : [];
  const enough = (f) => f.filled >= Math.max(3, f.of * 0.6);
  const bare = (f) => f.path.replace(/^@/, "");
  const rankNum = (f) => (f.path === core?.total || f.path === "@total" ? 4 : BEST_NUMBER.test(f.path) ? 3 : GOOD_NUMBER.test(f.path) ? 2 : NOT_ADDITIVE.test(f.path) ? 0 : 1);
  const nums = own.filter((f) => f.type === "number" && f.number && enough(f) && f.number.max > f.number.min && !ID_LIKE.test(bare(f)))
    .sort((a, b) => rankNum(b) - rankNum(a)); // stable: otherwise in the type's own order
  const texts = own.filter((f) => f.type === "text" && f.text && enough(f) && !f.text.long && !ID_TEXT.test(bare(f)) && !["@file", "@currency", "@type"].includes(f.path));
  const isCat = (f) => f.type === "text" && f.text && f.filled >= Math.max(2, f.of * 0.6) && !f.text.long && !ID_TEXT.test(bare(f).replace(/^doc:/, "")) && !/currency|time|date|status/i.test(f.path) && f.text.distinct >= 2 && f.text.distinct <= 12 && f.text.top[0].count < f.filled * 0.9;
  const cats = [...texts.filter(isCat), ...docLevel.filter(isCat)].filter((f) => f.path.replace(/^doc:/, "") !== core?.vendor);
  const names = texts.filter((f) => (f.path === core?.vendor ? f.text.distinct >= 3 : f.text.distinct >= 4 && f.text.distinct >= f.filled * 0.25))
    .sort((a, b) => (b.path === core?.vendor) - (a.path === core?.vendor) || GOOD_NAME.test(b.path) - GOOD_NAME.test(a.path));
  return { nums, cats, names };
}

// questions about what documents say, by what kind of document they are (Ask your documents). The score: documents
// mostly made of words rank higher than ones mostly made of numbers, which get better ideas above.
const QUESTIONS = [
  [/contract|lease|agreement|rental/i, (n) => `When does my ${n} end, and how can it be cancelled?`, 68],
  [/insur|policy|coverage/i, () => "What does my policy cover, and when does it renew?", 68],
  [/chat|transcript|call|email|letter|correspondence|message/i, (n) => `What was promised in my ${n}, and what still needs a follow-up?`, 66],
  [/medical|lab|visit|health|clinic|prescription|doctor/i, () => "What did the doctor recommend, and is anything due for a follow-up?", 66],
  [/warrant|manual|receipt/i, () => "Which purchases have a warranty or a return window?", 46],
  [/invoice|bill/i, () => "Which bills mention late fees, and how much are they?", 46],
  [/statement|bank|account/i, () => "Were there any fees or interest charges on my statements?", 46],
];

/**
 * metas: the documents in scope; catalog/records: from the Explore context; layout: the user's board (to skip a number it
 * already follows); opts.digest: whether a digest is set up; opts.tags: tag counts; dismissed: idea ids hidden by the user.
 */
export function buildIdeas(metas, catalog, records, { layout = [], digest = false, tags = [], dismissed = [], numberFields = {}, today } = {}) {
  const out = [];
  const add = (x) => out.push({ ...x, id: idOf(x.kind, x.type ?? "", x.key ?? "") });
  const run = (input, fn) => {
    try { const { spec } = sanitizeSpec(input, catalog, { strict: false }); return { spec, res: fn(spec, catalog, metas, records, ...(fn === trendSpec && today ? [{ today }] : [])) }; }
    catch { return null; }
  };
  const following = new Set(layout.filter((w) => w.type === "metric").map((w) => `${w.options?.schema_id}|${w.options?.field}`));
  const named = (rows) => rows.filter((x) => x.values[0] != null && x.values[0] !== "" && x.values[2] != null);

  for (const type of catalog.types) {
    const tName = prettyType(type.name), kind = type.core?.kind ?? null;
    const ofType = metas.filter((m) => m.schema_id === type.id), docsOfType = ofType.length;
    if (!docsOfType) continue;
    // money is never added up across currencies: money ideas keep to the type's main one, and say what they left out
    const curs = {};
    for (const m of ofType) if (m.core?.currency) curs[m.core.currency] = (curs[m.core.currency] ?? 0) + 1;
    const [mainCur, others] = (() => { const e = Object.entries(curs).sort((a, b) => b[1] - a[1]); return [e[0]?.[0] ?? null, e.slice(1).reduce((n, [, c]) => n + c, 0)]; })();
    for (const table of [null, ...(type.id === "generic" ? [] : type.tables)]) { // the catch-all type's tables hold anything at all
      const base = { type: type.id, source: table ? table.path : "documents" };
      const prof = run(base, profileSpec)?.res;
      if (!prof || prof.rows < 3) continue;
      const { nums, cats, names } = shapeOf(prof, table, type.core);
      // what an idea's answer is made from (after its own filters)
      const whereOf = (res) => (table ? `${plural(res.matched, "row")} of ${lower(table.label)} in ${docsOf(res.documents, tName)}` : docsOf(res.documents, tName));
      const num = nums[0], money = !!num?.money, additive = money && !NOT_ADDITIVE.test(num?.path ?? "");
      const fn = additive ? "sum" : "max";
      const one = money && others ? { filters: { where: [{ path: "@currency", op: "eq", value: mainCur }] } } : {}; // only the main currency
      const left = money && others ? ` In ${mainCur} only: ${docsOf(others, tName)} in other currencies left out.` : "";

      // 1. rank: who / what is at the top
      const name = names[0];
      if (name && num) {
        const r = run({ ...base, ...one, columns: [], group: { by: name.path, aggs: [{ fn, path: num.path }] }, sort: { by: `${fn}:${num.path}`, dir: "desc" } }, runSpec);
        const rows = named(r?.res.rows ?? []);
        if (rows.length >= 3) {
          const spend = additive && SPEND.has(kind);
          add({ kind: "rank", type: type.id, key: `${base.source}|${name.path}|${num.path}`, score: spend ? 86 : 82, view: "explore", spec: r.spec,
            title: spend ? `Where the money goes on ${nouns(tName.toLowerCase())}, by ${name.path === type.core?.vendor ? "sender" : nouns(name.label).replace(/ies$/, "y").replace(/s$/, "")}`
              : additive ? `Biggest ${nouns(name.label)} by ${said(num.label)}` : `Rank ${nouns(name.label)} by ${said(num.label)}`,
            why: `From ${whereOf(r.res)}.${left}`, money, currency: r.res.currency,
            peek: { label: additive ? "Most" : "Top", items: rows.slice(0, 3).map((x) => ({ name: String(x.values[0]), value: x.values[2] })) } });
        }
      }
      // 2. compare: the same number across a category with at least two groups of several rows
      const cat = cats.find((c) => c.path !== name?.path);
      if (cat && num) {
        const cfn = additive ? "sum" : "avg";
        const r = run({ ...base, ...one, columns: [], group: { by: cat.path, aggs: [{ fn: cfn, path: num.path }] }, sort: { by: `${cfn}:${num.path}`, dir: "desc" } }, runSpec);
        const rows = named(r?.res.rows ?? []);
        if (rows.length >= 2 && rows.filter((x) => x.values[1] >= 2).length >= 2) {
          add({ kind: "compare", type: type.id, key: `${base.source}|${cat.path}|${num.path}`, score: 74, view: "explore", spec: r.spec,
            title: `${measured(cfn, num.label)}${money ? ` on ${nouns(tName.toLowerCase())}` : ""} by ${said(cat.label)}`, why: `Across ${whereOf(r.res)}.${left}`, money, currency: r.res.currency,
            peek: { label: "Highest", items: [rows[0], rows[rows.length - 1]].map((x) => ({ name: String(x.values[0]), value: x.values[2] })), low_last: true } });
        }
      }
      // 3. over time, by month: only a measured number (counting documents per month is what the board already shows), only
      //    when the dates spread over several months, and money only off the documents (their line items would say it twice)
      if (num && !(money && table)) {
        const measure = { fn: additive ? "sum" : "avg", path: num.path };
        const t = run({ ...base, ...one, columns: [], trend: { bucket: "month", measures: [measure] } }, trendSpec);
        const summary = t?.res.measures?.[0]?.summary;
        if (summary && summary.periods_with_values >= 3) {
          const periods = t.res.periods;
          add({ kind: "trend", type: type.id, key: `${base.source}|${measure.fn}|${measure.path}`, score: money ? 84 : 76, view: "trends", spec: t.spec,
            title: `${measured(measure.fn, num.label)}${money ? ` on ${nouns(tName.toLowerCase())}` : ""} by month`,
            why: `${plural(summary.periods_with_values, "month")} of ${table ? lower(table.label) : nouns(tName.toLowerCase())}, ${periods[0].key} to ${periods[periods.length - 1].key}.${left}`,
            money: t.res.measures[0].money, currency: t.res.currency,
            peek: { latest: summary.latest, high: summary.high, low: summary.low, trend: summary.trend ?? null } });
          // 4. follow a number on the documents themselves (a balance, a meter reading), not a bill's total: that adds up instead
          if (!table && !SPEND.has(kind) && !num.path.startsWith("@") && (numberFields[type.id] ?? []).includes(num.path) && !following.has(`${type.id}|${num.path}`)) {
            add({ kind: "follow", type: type.id, key: num.path, score: 64, view: "widget",
              widget: { type: "metric", size: "half", options: { schema_id: type.id, field: num.path, agg: "latest", chart: "line" } },
              title: `Follow ${said(num.label)} on your board`, why: `The latest from each new ${tName.toLowerCase()} document, with a line over time.`,
              money, currency: t.res.currency, peek: { latest: summary.latest } });
          }
        }
      }
      // 5. a big table nothing above used: worth seeing whole
      if (table && prof.rows >= 20 && !out.some((x) => x.type === type.id && x.key?.startsWith(`${table.path}|`))) {
        add({ kind: "table", type: type.id, key: `${table.path}|all`, score: 56, view: "explore", spec: { ...base, columns: [], filters: {} }, overview: true,
          title: `All ${plural(prof.rows, lower(table.label).replace(/s$/, ""))} in one table`, why: `From ${docsOf(prof.documents, tName)}: what each column holds, its spread and most common values. Filter and sort from there.` });
      }
    }
    // 6. ask what the documents say
    const q = QUESTIONS.find(([re]) => re.test(`${type.id} ${type.name}`));
    if (q) {
      add({ kind: "ask", type: type.id, key: "q", score: q[2], view: "ask",
        question: q[1](tName.toLowerCase()), filter: { type: type.id }, title: q[1](tName.toLowerCase()),
        why: `Answered from the text of your ${docsOf(docsOfType, tName)}, quoting the passages.` });
    }
  }

  // the library as a whole
  const n = metas.length;
  if (n && !out.some((x) => x.kind === "ask" && !x.filter)) {
    add({ kind: "ask", key: "deadlines", score: n >= 5 ? 58 : 40, view: "ask", question: "What deadlines or things to do are in my documents?",
      title: "What deadlines or things to do are in my documents?", why: "Asks across everything, and shows the passages it found." });
  }
  const tagged = tags.filter((t) => t.count >= 2);
  if (tagged.length >= 2) {
    add({ kind: "compare_tags", key: tagged.slice(0, 2).map((t) => t.tag).join(","), score: 52, view: "compare", tags: tagged.slice(0, 2).map((t) => t.tag),
      title: `Compare “${tagged[0].tag}” with “${tagged[1].tag}”`, why: "The same numbers side by side, one column per tag." });
  } else if (n >= 8 && !tags.length) {
    add({ kind: "tags", key: "start", score: 34, view: "library",
      title: "Tag documents to compare them", why: "A tag per account, person or project lets every chart and report be narrowed to it, or compared side by side." });
  }
  if (!digest && n >= 5) {
    add({ kind: "digest", key: "setup", score: 32, view: "settings",
      title: "Get a weekly digest", why: "What arrived, what is due and what changed, by email or push, on the day you choose." });
  }
  if (n >= 10) {
    add({ kind: "export", key: "xlsx", score: 26, view: "export",
      title: "Download everything as a spreadsheet", why: `One sheet per document type and one per table inside them: ${plural(n, "document")} in Excel.` });
  }
  if (n < 5) {
    add({ kind: "upload", key: "start", score: 95, view: "library",
      title: "Add a few more documents of one kind", why: "Three or more statements, bills, results or readings of the same kind unlock rankings, comparisons and charts over time here." });
  }

  // best first, but varied: each further idea about the same type, or of the same kind, counts for less
  const gone = new Set(dismissed);
  const pool = out.filter((x) => !gone.has(x.id));
  const ordered = [], perType = {}, perKind = {};
  const worth = (x) => x.score - 22 * (x.type ? perType[x.type] ?? 0 : 0) - 8 * (perKind[x.kind] ?? 0);
  while (pool.length) {
    let best = 0;
    for (let i = 1; i < pool.length; i++) if (worth(pool[i]) > worth(pool[best])) best = i;
    const [x] = pool.splice(best, 1);
    if (x.type) perType[x.type] = (perType[x.type] ?? 0) + 1;
    perKind[x.kind] = (perKind[x.kind] ?? 0) + 1;
    ordered.push(x);
  }
  for (const x of ordered) delete x.score;
  return { items: ordered, dismissed: out.length - ordered.length };
}
