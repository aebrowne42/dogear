// The home page: a board of widgets each user arranges for themselves. Works for every document type (custom ones too):
// what is in the library, what arrived when, what is coming up (due, expiry, renewal dates found on any document),
// and any number the user chooses to follow (a balance, a meter reading, a premium...). Money widgets are optional.
//
// sanitizeLayout() is the only gate for what a user may save; buildHome() is pure (metadata in, JSON out).
import { HttpError } from "./schemas.js";
import { isMoney } from "./explore.js";
import { buildDashboard } from "./dashboard.js";
import { normalizeTags, matchesTags, tagCounts } from "./tags.js";
import { buildInsights } from "./insights.js";
import { buildDigest } from "./digest.js";
import { reconcile } from "./reconcile.js";

const round2 = (n) => Math.round(n * 100) / 100;
const monthOf = (iso) => iso.slice(0, 7);
const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const vendorKey = (v) => v.toLowerCase().replace(/&/g, " and ").replace(/\b(inc|llc|ltd|corp|co|company|corporation|pbc)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();
/** The date a document is "about": its own date, else the end of its period, else when it was added. */
const docDate = (m) => m.core?.date ?? m.core?.period_end ?? m.created.slice(0, 10);

// ------------------------------------------------------------------ the widget catalogue
const AGGS = ["latest", "sum", "average", "min", "max", "count"];
export const WIDGETS = {
  ideas: { sizes: ["full"], options: { limit: [3, 6, 9, 12] } },
  summary: { sizes: ["full"] },
  insights: { options: { limit: [3, 5, 8, 12] } },
  report: { options: { view: ["table", "chart"] } },
  trend: {},
  digest: { options: { days: [7, 14, 30] } },
  activity: { options: { split: ["type", "none"], basis: ["document", "added"] } },
  upcoming: { options: { days: [14, 30, 60, 90, 180, 365] } },
  types: {},
  senders: { options: { limit: [5, 8, 12, 20] } },
  tags: {},
  recent: { options: { limit: [5, 8, 12, 20] } },
  review: {},
  metric: { options: { agg: AGGS, chart: ["line", "columns", "none"], format: ["auto", "money", "number"], match: ["any", "all"] } },
  spend: {},
  vendors: {},
  balances: {},
};
const SIZES = ["half", "full"];
const MAX_WIDGETS = 24;

// What the board starts with: things to do, not counts. Ideas made from the library itself, what needs attention, what is
// coming up. The counting widgets (at a glance, documents over time, by type, senders) are in the gallery.
export const DEFAULT_LAYOUT = [
  { id: "ideas", type: "ideas", size: "full", options: { limit: 6 } },
  { id: "insights", type: "insights", size: "full", options: { limit: 5 } },
  { id: "upcoming", type: "upcoming", size: "half", options: { days: 60 } },
  { id: "review", type: "review", size: "half" },
  { id: "recent", type: "recent", size: "full", options: { limit: 8 } },
];

const bad = (msg) => { throw new HttpError(400, msg); };
const str = (v, max, what) => {
  if (v == null || v === "") return undefined;
  if (typeof v !== "string") bad(`${what} must be text`);
  const t = v.trim();
  if (t.length > max) bad(`${what} is too long (max ${max})`);
  return t || undefined;
};

/** Validate and normalise a layout a user wants to save. Unknown keys are dropped; anything malformed is a 400. */
export function sanitizeLayout(input) {
  const list = Array.isArray(input) ? input : Array.isArray(input?.widgets) ? input.widgets : bad("Expected a list of widgets");
  if (list.length > MAX_WIDGETS) bad(`At most ${MAX_WIDGETS} widgets`);
  const ids = new Set();
  return list.map((w, i) => {
    if (!w || typeof w !== "object") bad(`Widget ${i + 1} is not an object`);
    const spec = WIDGETS[w.type] ?? bad(`Unknown widget type "${w.type}"`);
    const id = typeof w.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(w.id) ? w.id : bad(`Widget ${i + 1} has a bad id`);
    if (ids.has(id)) bad(`Duplicate widget id "${id}"`);
    ids.add(id);
    const sizes = spec.sizes ?? SIZES;
    const size = sizes.includes(w.size) ? w.size : sizes[0];
    const out = { id, type: w.type, size };
    const title = str(w.title, 60, "Title");
    if (title) out.title = title;
    const o = w.options && typeof w.options === "object" ? w.options : {};
    const opts = {};
    for (const [k, allowed] of Object.entries(spec.options ?? {})) {
      if (o[k] == null) continue;
      if (!allowed.includes(o[k])) bad(`Widget "${id}": ${k} must be one of ${allowed.join(", ")}`);
      opts[k] = o[k];
    }
    if (w.type === "metric") {
      opts.schema_id = str(o.schema_id, 64, "Document type") ?? bad("Pick a document type for this number");
      opts.agg ??= "latest";
      if (opts.agg !== "count") opts.field = str(o.field, 200, "Field") ?? bad("Pick which number to follow");
      const tags = normalizeTags(o.tags ?? []);
      if (tags.length) opts.tags = tags;
    }
    if (w.type === "trend") opts.trend_id = typeof o.trend_id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(o.trend_id) ? o.trend_id : bad("Pick a saved trend");
    if (w.type === "report") opts.report_id = typeof o.report_id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(o.report_id) ? o.report_id : bad("Pick a saved report");
    if (Object.keys(opts).length) out.options = opts;
    return out;
  });
}

// ------------------------------------------------------------------ widget data
const MONEYISH = { test: isMoney }; // a money-sounding name without a unit (total_amount yes, total_kg no)
// Dates worth a reminder, by field name. Dates that describe the past (issued, purchased, a statement period) are not.
const DEADLINE = /(due|expir|renew|deadline|valid_?(until|thru|through|to)|good_?(through|until)|end_date|ends_on|termination|maturity|matures|appointment|follow_?up|next_|return_by|use_by|best_before|inspection|recall|review_date|check_?up)/i;
const PAST_ONLY = /(period_(start|end)|issue|issued|invoice_date|transaction|purchase|birth|dob|collected|received|statement_date|signed|created|paid_on|payment_date)/i;

export function upcoming(metas, { days, today }) {
  const t0 = dayNumber(today), items = [];
  const paidBy = reconcile(metas).byDoc; // an unpaid bill whose payment is on a statement: said so, instead of "overdue"
  for (const m of metas) {
    const isBill = m.core?.kind === "payable";
    if (isBill && m.paid) continue; // a paid bill has nothing coming up
    const seen = new Set();
    const add = (path, date, kind, label = null) => {
      if (seen.has(date)) return; // the same date found twice on one document (core + raw field)
      const d = dayNumber(date) - t0;
      if (kind === "payment" ? d > days : d > days || d < -14) return; // unpaid bills stay until paid; other dates fade 2 weeks after
      seen.add(date);
      items.push({
        id: m.id, filename: m.filename, schema_name: m.schema_name, name: m.core?.vendor || m.core?.title || m.filename,
        field: path, date, days: d, kind, label, total: isBill ? m.core.total : null, currency: isBill ? m.core.currency : null,
        ...(kind === "payment" && paidBy[m.id]?.by === "payee" ? { payment: { date: paidBy[m.id].date, account: paidBy[m.id].account } } : {}),
      });
    };
    if (isBill && m.core.due_date) add("due_date", m.core.due_date, "payment");
    for (const [path, date] of Object.entries(m.facts?.dates ?? {})) {
      const leaf = path.split(".").pop();
      if (!DEADLINE.test(leaf) || PAST_ONLY.test(leaf)) continue;
      add(path, date, isBill && /due/i.test(leaf) ? "payment" : "date");
    }
    // things to do that the AI summary found, with a due date ("Return the signed lease by 2026-12-01")
    (m.summary?.action_items ?? []).forEach((a, i) => { if (a.due_date) add(`summary.action_items.${i}`, a.due_date, "task", a.action); });
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  return { days, overdue: items.filter((x) => x.days < 0 && !x.payment).length, soon: items.filter((x) => x.days >= 0).length, items: items.slice(0, 25), more: Math.max(0, items.length - 25) };
}

/** Colour slots follow the type, not its rank in the current filter: the 3 biggest types of the whole library. */
function typeSlots(all) {
  const n = {};
  for (const m of all) n[m.schema_id ?? "?"] = (n[m.schema_id ?? "?"] ?? 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([id]) => id);
}

function activity(metas, { keys, split, basis, slots }) {
  const inWin = new Set(keys);
  const names = {};
  const rows = Object.fromEntries(keys.map((k) => [k, { month: k, total: 0, by: {} }]));
  let outside = 0;
  for (const m of metas) {
    const date = basis === "added" ? m.created.slice(0, 10) : docDate(m);
    const mo = monthOf(date);
    if (!inWin.has(mo)) { outside++; continue; }
    const key = split === "none" ? "all" : slots.includes(m.schema_id) ? m.schema_id : "other";
    names[key] ??= split === "none" ? "Documents" : key === "other" ? "Other types" : (m.schema_name ?? m.schema_id);
    rows[mo].by[key] = (rows[mo].by[key] ?? 0) + 1;
    rows[mo].total++;
  }
  const order = split === "none" ? ["all"] : [...slots, "other"];
  const series = order.filter((k) => names[k]).map((k) => ({ key: k, label: names[k], slot: k === "other" ? null : split === "none" ? 0 : slots.indexOf(k) }));
  return { split, basis, series, monthly: keys.map((k) => rows[k]), in_window: metas.length - outside, outside };
}

function senders(metas, limit) {
  const by = new Map();
  for (const m of metas) {
    const v = m.core?.vendor;
    if (!v) continue;
    const k = vendorKey(v) || v.toLowerCase();
    const s = by.get(k) ?? { names: {}, count: 0, types: {}, last: "" };
    s.names[v] = (s.names[v] ?? 0) + 1;
    s.count++;
    s.types[m.schema_name ?? m.schema_id] = true;
    const d = docDate(m);
    if (d > s.last) s.last = d;
    by.set(k, s);
  }
  const list = [...by.values()].map((s) => ({ name: Object.entries(s.names).sort((a, b) => b[1] - a[1])[0][0], count: s.count, types: Object.keys(s.types), last_date: s.last || null }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { items: list.slice(0, limit), total: list.length, without: metas.filter((m) => !m.core?.vendor).length };
}

export function metric(metas, o, { keys, today }) {
  const docs = metas.filter((m) => (o.schema_id === "*" || m.schema_id === o.schema_id) && matchesTags(m, o.tags ?? [], o.match ?? "any"));
  const agg = o.agg ?? "latest", inWin = new Set(keys);
  const vals = agg === "count"
    ? docs.map((m) => ({ id: m.id, date: docDate(m), v: 1 }))
    : docs.flatMap((m) => { const v = m.facts?.numbers?.[o.field]; return Number.isFinite(v) ? [{ id: m.id, date: docDate(m), v }] : []; });
  vals.sort((a, b) => a.date.localeCompare(b.date));
  const curs = {};
  for (const m of docs) if (m.core?.currency) curs[m.core.currency] = (curs[m.core.currency] ?? 0) + 1;
  const currency = Object.entries(curs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const money = o.format === "money" || (o.format !== "number" && agg !== "count" && MONEYISH.test(o.field ?? "") && !!currency);
  const reduce = (xs) => {
    if (!xs.length) return null;
    const v = xs.map((x) => x.v);
    if (agg === "latest") return v[v.length - 1];
    if (agg === "sum" || agg === "count") return v.reduce((a, b) => a + b, 0);
    if (agg === "average") return v.reduce((a, b) => a + b, 0) / v.length;
    if (agg === "min") return Math.min(...v);
    return Math.max(...v);
  };
  const byMonth = Object.fromEntries(keys.map((k) => [k, []]));
  for (const x of vals) byMonth[monthOf(x.date)]?.push(x);
  const points = keys.map((k) => { const r = reduce(byMonth[k]); return r == null ? (agg === "count" || agg === "sum" ? 0 : null) : round2(r); });
  const win = vals.filter((x) => inWin.has(monthOf(x.date)));
  const last = vals[vals.length - 1], prev = vals[vals.length - 2];
  const value = agg === "latest" ? (last ? last.v : null) : reduce(win);
  // "latest" compares with the document before it; the other aggregations compare this month with last month
  let previous = null;
  if (agg === "latest" && prev) previous = { value: round2(prev.v), date: prev.date };
  if (agg !== "latest") {
    const thisM = monthOf(today), lastM = keys[keys.indexOf(thisM) - 1];
    if (lastM) previous = { this_month: points[keys.indexOf(thisM)], last_month: points[keys.indexOf(lastM)] };
  }
  return {
    agg, value: value == null ? null : round2(value), as_of: agg === "latest" ? last?.date ?? null : null, doc_id: agg === "latest" ? last?.id ?? null : null,
    previous, documents: docs.length, with_value: vals.length, in_window: win.length, points, money, currency,
  };
}

/** Types and the numbers found on them, for the "follow a number" picker. Built from the whole library, not the filter. */
export function catalog(all) {
  const types = new Map();
  for (const m of all) {
    if (!m.schema_id) continue;
    const t = types.get(m.schema_id) ?? { schema_id: m.schema_id, name: m.schema_name ?? m.schema_id, count: 0, fields: {}, currencies: {} };
    t.count++;
    if (m.core?.currency) t.currencies[m.core.currency] = true;
    for (const p of Object.keys(m.facts?.numbers ?? {})) t.fields[p] = (t.fields[p] ?? 0) + 1;
    types.set(m.schema_id, t);
  }
  return [...types.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).map((t) => ({
    schema_id: t.schema_id, name: t.name, count: t.count,
    fields: Object.entries(t.fields).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 40)
      .map(([path, docs]) => ({ path, docs, money: MONEYISH.test(path) && Object.keys(t.currencies).length > 0 })),
  }));
}

export function buildHome(scoped, all, layout, { currency, months = 12, today = new Date().toISOString().slice(0, 10), dismissed = [] } = {}) {
  const base = buildDashboard(scoped, { currency, months, today });
  const keys = base.monthly.map((r) => r.month);
  const slots = typeSlots(all);
  const thisMonth = monthOf(today);
  const data = {};
  for (const w of layout) {
    const o = w.options ?? {};
    switch (w.type) {
      case "summary": {
        const up = upcoming(scoped, { days: 30, today });
        const added = (mo) => scoped.filter((m) => monthOf(m.created) === mo).length;
        data[w.id] = {
          documents: scoped.length, added_this_month: added(thisMonth),
          types: new Set(scoped.map((m) => m.schema_id)).size, tags: tagCounts(scoped).length,
          untagged: scoped.filter((m) => !(m.tags ?? []).length).length,
          needs_review: base.totals.needs_review, coming_up: up.soon, overdue: up.overdue,
        };
        break;
      }
      case "digest": {
        const dg = buildDigest(scoped, { today, days: o.days ?? 7, dismissed, layout });
        data[w.id] = { period: dg.period, currency: dg.currency, added: dg.added, coming_up: { soon: dg.coming_up.soon, overdue: dg.coming_up.overdue }, spend: dg.spend, flows: dg.flows,
          balances: dg.balances.filter((b) => b.fresh).slice(0, 4), insights: dg.insights.items.length, review: dg.review.count };
        break;
      }
      case "insights": {
        const ins = buildInsights(scoped, { today, dismissed });
        data[w.id] = { items: ins.items.slice(0, o.limit ?? 5), total: ins.items.length, dismissed: ins.dismissed };
        break;
      }
      case "activity": data[w.id] = activity(scoped, { keys, split: o.split ?? "type", basis: o.basis ?? "document", slots }); break;
      case "upcoming": data[w.id] = upcoming(scoped, { days: o.days ?? 60, today }); break;
      case "types": {
        const by = new Map();
        for (const m of scoped) {
          const t = by.get(m.schema_id) ?? { schema_id: m.schema_id, name: m.schema_name ?? m.schema_id ?? "Unknown", count: 0, last_added: "" };
          t.count++;
          if (m.created > t.last_added) t.last_added = m.created;
          by.set(m.schema_id, t);
        }
        data[w.id] = { items: [...by.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)) };
        break;
      }
      case "senders": data[w.id] = senders(scoped, o.limit ?? 8); break;
      case "tags": data[w.id] = { items: tagCounts(scoped), untagged: scoped.filter((m) => !(m.tags ?? []).length).length }; break;
      case "recent":
        data[w.id] = { items: [...scoped].sort((a, b) => b.created.localeCompare(a.created)).slice(0, o.limit ?? 8)
          .map((m) => ({ id: m.id, filename: m.filename, schema_name: m.schema_name, created: m.created, name: m.core?.vendor || m.core?.title || null, date: m.core?.date ?? m.core?.period_end ?? null, tags: m.tags ?? [] })) };
        break;
      case "review": data[w.id] = { total: base.totals.needs_review, items: base.review.slice(0, 6) }; break;
      case "metric": data[w.id] = metric(scoped, o, { keys, today }); break;
      case "spend": data[w.id] = { currency: base.currency, monthly: base.monthly, totals: base.totals }; break;
      case "vendors": data[w.id] = { currency: base.currency, items: base.vendors, total: base.vendor_count }; break;
      case "balances": data[w.id] = { items: base.statements }; break;
    }
  }
  return {
    today, months: base.months, keys, currency: base.currency, currencies: base.currencies,
    needs_review: base.totals.needs_review, documents: scoped.length, catalog: catalog(all), data,
  };
}
