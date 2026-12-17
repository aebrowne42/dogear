// Compare: the same measures for 2-4 slices of the library side by side, each slice being a tag (e.g. one tag per bank
// account) or the untagged documents. Every side uses one currency and one month window, so the numbers line up.
// Pure: metadata in, JSON out.
import { buildDashboard } from "./dashboard.js";
import { statementDocs } from "./trends.js";
import { metric, catalog } from "./home.js";
import { HttpError } from "./schemas.js";

const round2 = (n) => Math.round(n * 100) / 100;
const monthOf = (iso) => iso.slice(0, 7);
const docDate = (m) => m.core?.date ?? m.core?.period_end ?? m.created.slice(0, 10);
export const UNTAGGED = "@untagged";
export const MAX_SIDES = 4;

/** Parse "a,b" (or a JSON array) into 2-4 distinct sides. */
export function parseSides(raw) {
  let list = [];
  if (typeof raw === "string" && raw.trim().startsWith("[")) { try { list = JSON.parse(raw); } catch { list = []; } }
  else if (typeof raw === "string") list = raw.split(",");
  list = list.map((x) => String(x ?? "").trim()).filter(Boolean);
  const seen = new Set(), out = [];
  for (const x of list) { const k = x.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(x.slice(0, 40)); } }
  if (out.length < 2) throw new HttpError(400, "Pick at least two tags to compare");
  if (out.length > MAX_SIDES) throw new HttpError(400, `Compare at most ${MAX_SIDES} tags at once`);
  return out;
}

const pick = (metas, side) => (side === UNTAGGED
  ? metas.filter((m) => !(m.tags ?? []).length)
  : metas.filter((m) => (m.tags ?? []).some((t) => t.toLowerCase() === side.toLowerCase())));

/** Month-end balance of a side = the sum over its accounts; a month where an account it has is missing is "partial". */
function balances(docs, cur, keys) {
  const stmts = statementDocs(docs).filter((s) => s.cur === cur && s.meta.core.ending_balance != null && s.meta.core.period_end);
  const acct = new Map();
  for (const s of stmts) {
    const a = acct.get(s.account.key) ?? { label: s.account.label, by: {}, first: "9999", last: "0000", latest: null };
    const mo = monthOf(s.meta.core.period_end), end = s.meta.core.period_end;
    if (!a.by[mo] || end >= a.by[mo].date) a.by[mo] = { date: end, v: s.meta.core.ending_balance };
    if (mo < a.first) a.first = mo;
    if (mo > a.last) a.last = mo;
    if (!a.latest || end >= a.latest.date) a.latest = { date: end, v: s.meta.core.ending_balance };
    acct.set(s.account.key, a);
  }
  const list = [...acct.values()];
  const points = keys.map((k) => {
    const have = list.filter((a) => a.by[k]);
    if (!have.length) return { month: k, value: null, partial: false };
    const expected = list.filter((a) => a.first <= k && a.last >= k).length;
    return { month: k, value: round2(have.reduce((s, a) => s + a.by[k].v, 0)), partial: have.length < expected };
  });
  const latest = list.length ? { value: round2(list.reduce((s, a) => s + a.latest.v, 0)), as_of: list.map((a) => a.latest.date).sort().pop(), accounts: list.length } : null;
  return { accounts: list.map((a) => a.label), points, latest };
}

export function buildCompare(scoped, sides, { currency, months = 12, today = new Date().toISOString().slice(0, 10), metric: mopt, all = scoped } = {}) {
  const union = buildDashboard(scoped, { currency, months, today });
  const cur = union.currency, keys = union.monthly.map((r) => r.month), inWin = new Set(keys);
  const out = sides.map((side) => {
    const docs = pick(scoped, side);
    const d = buildDashboard(docs, { currency: cur, months, today });
    const sameCur = d.currency === cur; // a side with nothing in this currency shows no money, rather than another currency
    const st = sameCur ? d.trends.statements : null;
    const perMonth = Object.fromEntries(keys.map((k) => [k, 0]));
    let outside = 0;
    for (const m of docs) { const mo = monthOf(docDate(m)); if (mo in perMonth) perMonth[mo]++; else outside++; }
    const byType = {};
    for (const m of docs) byType[m.schema_name ?? "Unknown"] = (byType[m.schema_name ?? "Unknown"] ?? 0) + 1;
    const unpaid = sameCur ? [...d.payments.overdue, ...d.payments.due_soon] : [];
    const flow = st ? st.monthly.reduce((a, r) => ({ in: a.in + r.inflow, out: a.out + r.outflow }), { in: 0, out: 0 }) : null;
    return {
      side, label: side === UNTAGGED ? "Untagged" : side,
      documents: docs.length, in_window: docs.length - outside,
      by_type: Object.entries(byType).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      monthly_documents: keys.map((k) => ({ month: k, count: perMonth[k] })),
      statements: st ? {
        count: st.count, monthly: st.monthly.map((r) => ({ month: r.month, inflow: r.inflow, outflow: r.outflow, net: r.net })),
        money_in: round2(flow.in), money_out: round2(flow.out), net: round2(flow.in - flow.out),
        avg_in: st.kpis.avg_in, avg_out: st.kpis.avg_out, months_with_data: st.kpis.months_with_data,
        payees: st.payees.slice(0, 8), recurring: st.recurring.slice(0, 5),
      } : null,
      balance: balances(docs, cur, keys),
      spend: sameCur && d.totals.spend_documents ? { monthly: d.monthly.map((r) => ({ month: r.month, total: r.total, count: r.count })), in_window: d.totals.in_window, documents: d.totals.spend_documents, vendors: d.vendors.slice(0, 8) } : null,
      bills: { unpaid: unpaid.length, overdue: sameCur ? d.payments.overdue.length : 0, unpaid_total: round2(unpaid.reduce((s, p) => s + (p.total ?? 0), 0)) },
      metric: mopt ? metric(docs, mopt, { keys, today }) : null,
      in_currency: sameCur,
    };
  });
  return { keys, months: union.months, currency: cur, currencies: union.currencies, today, sides: out, catalog: catalog(all), window_has_data: keys.some((k) => inWin.has(k)) };
}
