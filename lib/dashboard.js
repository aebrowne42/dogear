// Aggregates the normalised `core` block of every result into the dashboard's numbers. Pure: metadata in, JSON out.
//
// Rules worth knowing:
//  - "Spend" = receipts + invoices received (kind "receipt" / "payable"). Statements and other documents never add to it.
//  - Money is never summed across currencies: spend is for one currency at a time (default: the most common one).
//  - The same document uploaded twice is counted once (same type + vendor + number + date + total).
//  - Upcoming/overdue payments cover unpaid invoices that have a due date, whatever their currency.

import { buildTrends, statementDocs } from "./trends.js";

const SPEND_KINDS = new Set(["receipt", "payable"]);
const round2 = (n) => Math.round(n * 100) / 100;
const monthOf = (iso) => iso.slice(0, 7);
const vendorKey = (v) => v.toLowerCase().replace(/&/g, " and ").replace(/\b(inc|llc|ltd|corp|co|company|corporation)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function addMonths(ym, delta) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86400000);

export function buildDashboard(metas, { currency, months = 12, today = new Date().toISOString().slice(0, 10) } = {}) {
  months = Math.min(36, Math.max(1, Math.floor(months) || 12));
  const withCore = metas.filter((m) => m.core).sort((a, b) => a.created.localeCompare(b.created));

  // de-duplicate money documents (oldest copy wins)
  const seen = new Set();
  let duplicates = 0;
  const money = [];
  for (const m of withCore) {
    if (!SPEND_KINDS.has(m.core.kind) || m.core.total == null) continue;
    const key = [m.schema_id, m.core.vendor ? vendorKey(m.core.vendor) : "", m.core.number ?? "", m.core.date ?? "", m.core.total].join("|");
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    money.push({ ...m, cur: m.core.currency ?? "UNK" });
  }

  const byCurrency = {};
  for (const m of money) byCurrency[m.cur] = (byCurrency[m.cur] ?? 0) + 1;
  for (const s of statementDocs(withCore)) byCurrency[s.cur] = (byCurrency[s.cur] ?? 0) + 1; // statements have a currency to filter by too
  const currencies = Object.keys(byCurrency).sort((a, b) => byCurrency[b] - byCurrency[a] || a.localeCompare(b));
  const cur = currency && byCurrency[currency] ? currency : currencies[0] ?? null;
  const spend = money.filter((m) => m.cur === cur);

  // monthly series, oldest -> newest, ending at the current month
  const thisMonth = monthOf(today);
  const keys = Array.from({ length: months }, (_, i) => addMonths(thisMonth, i - (months - 1)));
  const trends = buildTrends(withCore, spend, { cur, keys, today });
  const series = Object.fromEntries(keys.map((k) => [k, { month: k, total: 0, count: 0 }]));
  let undated = { count: 0, total: 0 }, outside = { count: 0, total: 0 };
  for (const m of spend) {
    if (!m.core.date) { undated.count++; undated.total += m.core.total; continue; }
    const row = series[monthOf(m.core.date)];
    if (!row) { outside.count++; outside.total += m.core.total; continue; }
    row.total += m.core.total; row.count++;
  }
  const monthly = keys.map((k) => ({ ...series[k], total: round2(series[k].total) }));
  const inWindow = monthly.reduce((a, r) => a + r.total, 0);
  const cm = series[thisMonth], pm = series[addMonths(thisMonth, -1)];

  // vendors
  const vend = new Map();
  for (const m of spend) {
    if (!m.core.vendor) continue;
    const k = vendorKey(m.core.vendor) || m.core.vendor.toLowerCase();
    const v = vend.get(k) ?? { names: {}, count: 0, total: 0, last: "" };
    v.names[m.core.vendor] = (v.names[m.core.vendor] ?? 0) + 1;
    v.count++; v.total += m.core.total;
    if ((m.core.date ?? "") > v.last) v.last = m.core.date ?? "";
    vend.set(k, v);
  }
  const vendors = [...vend.values()]
    .map((v) => ({ vendor: Object.entries(v.names).sort((a, b) => b[1] - a[1])[0][0], count: v.count, total: round2(v.total), last_date: v.last || null }))
    .sort((a, b) => b.total - a.total || b.count - a.count);

  // payments: unpaid invoices with a due date (all currencies, each shown in its own)
  const payments = [];
  for (const m of money) {
    if (m.core.kind !== "payable" || m.paid || !m.core.due_date) continue;
    payments.push({
      id: m.id, filename: m.filename, vendor: m.core.vendor, number: m.core.number, total: m.core.total,
      currency: m.core.currency, due_date: m.core.due_date, days_until_due: dayNumber(m.core.due_date) - dayNumber(today),
    });
  }
  payments.sort((a, b) => a.due_date.localeCompare(b.due_date));

  // latest statement per account (an institution can have several accounts; the last four digits tell them apart when known)
  const statements = new Map();
  for (const m of withCore) {
    if (m.core.kind !== "statement" || !m.core.vendor || m.core.ending_balance == null) continue;
    const last4 = m.facts?.statement?.last4 ?? null;
    const k = `${vendorKey(m.core.vendor)}|${last4 ?? ""}`;
    const prev = statements.get(k);
    if (!prev || (m.core.period_end ?? "") >= (prev.period_end ?? "")) {
      statements.set(k, { id: m.id, institution: m.core.vendor, account_last_four: last4, period_end: m.core.period_end, ending_balance: m.core.ending_balance, currency: m.core.currency });
    }
  }

  const kindCounts = {};
  for (const m of metas) kindCounts[m.schema_name ?? "Unknown"] = (kindCounts[m.schema_name ?? "Unknown"] ?? 0) + 1;
  const review = metas.filter((m) => m.needs_review && !m.reviewed).sort((a, b) => b.created.localeCompare(a.created));

  return {
    today, currency: cur, currencies, months,
    totals: {
      documents: metas.length, needs_review: review.length, duplicates_ignored: duplicates,
      spend_documents: spend.length, in_window: round2(inWindow),
      this_month: cm ? round2(cm.total) : 0, last_month: pm ? round2(pm.total) : 0,
      change_vs_last_month: pm && pm.total > 0 && cm ? Math.round(((cm.total - pm.total) / pm.total) * 1000) / 10 : null,
      undated: { count: undated.count, total: round2(undated.total) }, outside_window: { count: outside.count, total: round2(outside.total) },
    },
    monthly, trends,
    vendors: vendors.slice(0, 10), vendor_count: vendors.length,
    payments: {
      overdue: payments.filter((p) => p.days_until_due < 0),
      due_soon: payments.filter((p) => p.days_until_due >= 0 && p.days_until_due <= 30),
      later: payments.filter((p) => p.days_until_due > 30).length,
    },
    statements: [...statements.values()].sort((a, b) => a.institution.localeCompare(b.institution) || (a.account_last_four ?? "").localeCompare(b.account_last_four ?? "")),
    by_type: Object.entries(kindCounts).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    review: review.slice(0, 50).map((m) => ({
      id: m.id, filename: m.filename, schema_name: m.schema_name, reasons: m.review_reasons ?? [], created: m.created,
      suggested: m.classification?.routed_to_generic ? m.classification.type : m.classification?.uncertain ? (m.classification.suggested ?? null) : null,
    })),
    recent: [...metas].sort((a, b) => b.created.localeCompare(a.created)).slice(0, 8)
      .map((m) => ({ id: m.id, filename: m.filename, schema_name: m.schema_name, created: m.created, vendor: m.core?.vendor ?? null, total: m.core?.total ?? null, currency: m.core?.currency ?? null })),
  };
}
