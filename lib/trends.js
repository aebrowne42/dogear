// Trend analytics for statements and receipts. Pure: metadata in, JSON out (like lib/dashboard.js).
//
// Two stages:
//  1. deriveFacts(record) runs when the store reads a stored result and keeps the few things trends need from the
//     heavy `data` (a statement's transactions, a receipt's line-item categories). Old results work with no migration.
//  2. buildTrends(...) aggregates those facts over the dashboard's month window and currency.
//
// Rules worth knowing:
//  - Direction of a transaction comes from its `category` ("credit" = money in, "debit" = money out) when the
//    statement gave one, otherwise from the sign of the amount.
//  - The same statement uploaded twice counts once, and a transaction that appears in two overlapping statements of
//    one account counts once (two identical purchases inside ONE statement are both kept).
//  - Statements are never mixed across currencies; this follows the dashboard's currency filter.
//  - Transfers between a person's own accounts are not recognised: they count as money out of one account and in to
//    the other. Payee grouping is a heuristic on the printed description (see payeeName), not a merchant database.
import { normalizeDate } from "./normalize.js";
import { isoDate } from "./validate.js";
import { statementShape, moneyRows, moneyTable, signedAmount } from "./roles.js";

const round2 = (n) => Math.round(n * 100) / 100;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const vendorKey = (v) => v.toLowerCase().replace(/&/g, " and ").replace(/\b(inc|llc|ltd|corp|co|company|corporation)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// ------------------------------------------------------------------ payees
const PREFIXES = [
  /^(debit|credit|check|atm)\s+card\s+(purchase|credit|withdrawal|payment)?\s*[-–:]*\s*/i,
  /^(pos|ach|web|online|recurring|electronic)\s+(debit|credit|purchase|payment|transfer|deposit|withdrawal)?\s*[-–:]*\s*/i,
  /^(withdrawal|deposit|payment|transfer|purchase|check)\s+(from|to)?\s*[-–:]*\s*/i,
];

/**
 * A readable payee from a statement description: the transaction-type prefix is dropped and the name is cut at the
 * first token with a digit or "#" (store numbers, phone numbers, then the city). Up to three words.
 * "Debit Card Purchase - GREEN'S #4410 SPRINGFIELD, OH" -> "GREEN'S";  "Deposit from ACME WIDGETS Payroll Credit" -> "ACME WIDGETS Payroll".
 */
export function payeeName(description) {
  const original = String(description ?? "").trim();
  let s = original;
  for (let i = 0; i < 3; i++) for (const re of PREFIXES) s = s.replace(re, "");
  const take = (text) => {
    const tokens = text.split(/\s+/).filter((t) => t && t !== "-");
    const name = [];
    let words = 0; // "&" joins words ("Pacific Power & Light") and does not use one up
    for (const t of tokens) {
      // a digit or "#" ends the name (store number, phone, city follow) - except a leading number: "101 Goal Savings"
      if (words === 3 || (/[\d#]/.test(t) && !(name.length === 0 && /^\d+$/.test(t)))) break;
      name.push(t);
      if (t !== "&") words++;
    }
    if (!name.length && tokens.length) name.push(tokens[0]);
    return name.join(" ").replace(/\s+&$/, "").replace(/[,.;:]+$/, "");
  };
  let name = take(s);
  if (!/[A-Za-z]{3}/.test(name.replace(/[()]/g, "")) || name.startsWith("(")) name = take(original); // stripped down to nothing useful
  return name.slice(0, 40) || "Unknown";
}
export const payeeKey = (name) => name.toLowerCase().replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// ------------------------------------------------------------------ stage 1: facts
/**
 * Every single number on a document outside tables (path -> value), so trends can chart any numeric field of any type,
 * custom types included (e.g. a utility bill's kwh_used). Arrays are skipped: rows are not one value per document.
 */
const MAX_NUMBERS = 40;
export function numericFields(data) {
  const out = {};
  let n = 0;
  const walk = (v, path, depth) => {
    if (n >= MAX_NUMBERS || depth > 4 || v == null || Array.isArray(v)) return;
    if (typeof v === "number") { if (Number.isFinite(v) && path) { out[path] = v; n++; } return; }
    if (typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1);
  };
  walk(data, "", 0);
  return n ? out : null;
}

/** Every single calendar date on a document outside tables (path -> "YYYY-MM-DD"), e.g. an expiry or renewal date. */
export function dateFields(data) {
  const out = {};
  let n = 0;
  const walk = (v, path, depth) => {
    if (n >= MAX_NUMBERS || depth > 4 || v == null || Array.isArray(v)) return;
    if (typeof v === "string") {
      if (path && v.length <= 40 && /\d/.test(v)) { const d = normalizeDate(v); if (typeof d === "string" && isoDate(d)) { out[path] = d; n++; } }
      return;
    }
    if (typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1);
  };
  walk(data, "", 0);
  return n ? out : null;
}

/** Compact facts for one stored result, or null: statement transactions, receipt categories, numeric and date fields. */
export function deriveFacts(rec) {
  const d = rec?.data;
  if (!d || typeof d !== "object") return null;
  if (rec.classification?.method === "parser") return null; // healthcare files: exact data, nothing to trend
  const numbers = numericFields(d);
  const dates = dateFields(d);
  const typed = typedFacts(rec, d);
  return typed || numbers || dates ? { ...(typed ?? {}), ...(numbers ? { numbers } : {}), ...(dates ? { dates } : {}) } : null;
}

function typedFacts(rec, d) {
  // by what the type says it is (its kind), so a statement type someone made themselves trends like the built-in one
  const kind = rec.core?.kind ?? (["statement", "receipt"].includes(rec.schema_id) ? rec.schema_id : null);
  if (rec.schema_id === "statement" || kind === "statement") {
    const shape = statementShape(d);
    if (!shape) return rec.schema_id === "statement" ? { statement: { last4: null, name: null, txns: [] } } : null;
    const periodEnd = rec.core?.period_end ?? (typeof d.period_end === "string" && isoDate(normalizeDate(d.period_end)) ? normalizeDate(d.period_end) : null);
    const rows = moneyRows(d, shape.table).slice(0, 3000);
    const signsMean = rows.some((r) => r.amount != null && r.amount < 0);
    const txns = [];
    for (const r of rows) {
      if (r.amount == null || r.amount === 0 || r.restated) continue; // a balance line is not money moving
      const raw = r.date ? normalizeDate(r.date) : null;
      const date = raw && isoDate(raw) ? raw : periodEnd;
      if (!date) continue;
      const a = signedAmount(r, signsMean) ?? r.amount;
      txns.push({ d: date, a, p: payeeName(r.desc) });
    }
    return { statement: { last4: shape.last4, name: shape.name, txns } };
  }
  if (rec.schema_id === "receipt" || kind === "receipt") {
    const t = moneyTable(d);
    const key = t?.amount ? t.key : "line_items", amountKey = t?.amount ?? "amount"; // rows with nothing but an amount: the built-in names
    const items = [];
    for (const li of (Array.isArray(d[key]) ? d[key] : []).slice(0, 300)) {
      const amt = li?.[amountKey];
      if (typeof amt !== "number" || !Number.isFinite(amt) || amt <= 0) continue;
      const c = typeof li.category === "string" && li.category.trim() ? li.category.trim().toLowerCase().slice(0, 40) : null;
      items.push({ c, a: amt });
    }
    return { receipt: { items } };
  }
  return null;
}

// ------------------------------------------------------------------ stage 2: aggregation
const monthOf = (iso) => iso.slice(0, 7);
const addMonths = (ym, delta) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};
const monthsBetween = (a, b) => { const out = []; for (let m = a; m <= b; m = addMonths(m, 1)) out.push(m); return out; };

/**
 * Statements from the metadata list, de-duplicated, each with its account identity.
 * @returns {Array<{meta, account: {key, label}, cur: string}>}  oldest upload first
 */
export function statementDocs(metas) {
  const seen = new Set(), out = [];
  const docs = metas.filter((m) => m.core?.kind === "statement" && m.facts?.statement).sort((a, b) => a.created.localeCompare(b.created));
  for (const m of docs) {
    const f = m.facts.statement, inst = m.core.vendor ?? "Unknown institution";
    const key = [vendorKey(inst), f.last4 ?? (f.name ? vendorKey(f.name) : "")].join("|");
    const dupKey = [key, m.core.period_start ?? "", m.core.period_end ?? "", m.core.ending_balance ?? ""].join("|");
    if (seen.has(dupKey)) continue;
    seen.add(dupKey);
    out.push({ meta: m, account: { key, label: `${inst}${f.last4 ? ` …${f.last4}` : ""}` }, cur: m.core.currency ?? "UNK" });
  }
  return out;
}

const MAX_LINES = 4; // line series shown on the balance chart (each also direct-labelled)

function statementTrends(allStatements, cur, keys, today) {
  const accountKeys = [...new Set(allStatements.map((s) => s.account.key))].sort();
  const colorOf = (key) => accountKeys.indexOf(key); // stable: a filter never repaints the survivors
  const docs = allStatements.filter((s) => s.cur === cur);
  const inWindow = new Set(keys);
  const first = keys[0], last = keys[keys.length - 1];
  const months = Object.fromEntries(keys.map((k) => [k, { month: k, inflow: 0, outflow: 0, net: 0, count: 0 }]));
  const payees = new Map(), sources = new Map();
  const seenTxn = new Map(); // account|date|amount|payee -> doc id that first reported it
  let overlaps = 0;

  for (const s of docs) {
    for (const t of s.meta.facts.statement.txns) {
      const m = monthOf(t.d);
      if (!inWindow.has(m)) continue;
      const tk = `${s.account.key}|${t.d}|${t.a}|${t.p}`;
      const owner = seenTxn.get(tk);
      if (owner && owner !== s.meta.id) { overlaps++; continue; }
      seenTxn.set(tk, s.meta.id);
      const row = months[m];
      row.count++;
      const book = t.a < 0 ? payees : sources;
      if (t.a < 0) row.outflow += -t.a; else row.inflow += t.a;
      const k = payeeKey(t.p) || t.p.toLowerCase();
      const e = book.get(k) ?? { names: {}, total: 0, count: 0, months: new Set(), amounts: [], last: "" };
      e.names[t.p] = (e.names[t.p] ?? 0) + 1;
      e.total += Math.abs(t.a); e.count++; e.months.add(m); e.amounts.push(Math.abs(t.a));
      if (t.d > e.last) e.last = t.d;
      book.set(k, e);
    }
  }
  const monthly = keys.map((k) => { const r = months[k]; return { month: k, inflow: round2(r.inflow), outflow: round2(r.outflow), net: round2(r.inflow - r.outflow), count: r.count }; });
  const nameOf = (e) => Object.entries(e.names).sort((a, b) => b[1] - a[1])[0][0];
  const rank = (book) => [...book.values()].map((e) => ({ payee: nameOf(e), total: round2(e.total), count: e.count, months: e.months.size, last_date: e.last || null })).sort((a, b) => b.total - a.total);

  // Recurring: shows up in 3+ months, about once a month, at a steady amount (within 15% of its median).
  const recurring = [];
  for (const e of payees.values()) {
    if (e.months.size < 3 || e.count / e.months.size > 1.5) continue;
    const typical = median(e.amounts);
    if (e.amounts.filter((a) => Math.abs(a - typical) <= typical * 0.15).length / e.amounts.length < 0.7) continue;
    recurring.push({ payee: nameOf(e), typical: round2(typical), months: e.months.size, last_date: e.last || null });
  }
  recurring.sort((a, b) => b.typical - a.typical);

  // Which months have data, so averages ignore a partial current month and gaps are called out.
  const withData = monthly.filter((r) => r.count > 0);
  const complete = withData.filter((r) => r.month !== monthOf(today));
  const basis = complete.length ? complete : withData;
  const sum = (xs, k) => xs.reduce((a, r) => a + r[k], 0);
  const n = basis.length;
  const inSum = sum(basis, "inflow"), outSum = sum(basis, "outflow");
  const latest = withData[withData.length - 1] ?? null, before = withData.length > 1 ? withData[withData.length - 2] : null;

  // Balance per account at each month's end (latest statement in the month wins), and months with no statement coverage.
  const lines = new Map(), gaps = [];
  for (const s of docs) {
    const c = s.meta.core;
    const end = c.period_end && monthOf(c.period_end);
    const line = lines.get(s.account.key) ?? { key: s.account.key, label: s.account.label, color: colorOf(s.account.key), by: {}, covered: new Set() };
    if (end && c.ending_balance != null && inWindow.has(end)) {
      const prev = line.by[end];
      if (!prev || c.period_end >= prev.date) line.by[end] = { date: c.period_end, balance: c.ending_balance };
    }
    if (c.period_start && c.period_end && c.period_start <= c.period_end) for (const m of monthsBetween(monthOf(c.period_start), monthOf(c.period_end))) line.covered.add(m);
    else if (end) line.covered.add(end);
    lines.set(s.account.key, line);
  }
  const series = [...lines.values()].filter((l) => Object.keys(l.by).length).sort((a, b) => a.color - b.color);
  for (const l of lines.values()) {
    const cov = [...l.covered].sort();
    if (cov.length < 2) continue;
    const missing = monthsBetween(cov[0], cov[cov.length - 1]).filter((m) => !l.covered.has(m) && m >= first && m <= last);
    if (missing.length) gaps.push({ account: l.label, months: missing });
  }

  return {
    count: docs.length,
    currency: cur,
    accounts: series.length,
    monthly,
    balances: {
      series: series.slice(0, MAX_LINES).map((l) => ({ key: l.key, label: l.label, color: l.color, points: keys.map((k) => l.by[k]?.balance ?? null) })),
      hidden: Math.max(0, series.length - MAX_LINES),
    },
    kpis: {
      months_with_data: n,
      avg_in: n ? round2(inSum / n) : null,
      avg_out: n ? round2(outSum / n) : null,
      avg_net: n ? round2((inSum - outSum) / n) : null,
      savings_rate: n && inSum > 0 ? Math.round(((inSum - outSum) / inSum) * 1000) / 10 : null,
      latest_month: latest && latest.month,
      latest_net: latest ? latest.net : null,
      outflow_change_pct: latest && before && before.outflow > 0 ? Math.round(((latest.outflow - before.outflow) / before.outflow) * 1000) / 10 : null,
    },
    payees: rank(payees).slice(0, 10), payee_count: payees.size,
    sources: rank(sources).slice(0, 5),
    recurring: recurring.slice(0, 10),
    gaps,
    overlapping_transactions_ignored: overlaps,
  };
}

function receiptTrends(receipts, cur, keys) {
  const docs = receipts.filter((m) => m.cur === cur);
  const rows = Object.fromEntries(keys.map((k) => [k, { month: k, total: 0, count: 0 }]));
  const vend = new Map(), cats = new Map();
  // "Recent vs before" compares COMPLETE months: the current month is partial and would make everything look like a drop.
  const done = keys.length > 1 ? keys.slice(0, -1) : keys;
  const half = Math.min(3, Math.floor(done.length / 2));
  const recent = new Set(half ? done.slice(-half) : []), prior = new Set(half ? done.slice(-2 * half, -half) : []);
  let itemised = 0, inWin = 0, largest = null;

  for (const m of docs) {
    const date = m.core.date;
    if (!date || !rows[monthOf(date)]) continue;
    const mo = monthOf(date), r = rows[mo];
    r.total += m.core.total; r.count++; inWin++;
    if (!largest || m.core.total > largest.total) largest = { id: m.id, vendor: m.core.vendor, total: m.core.total, date };
    if (m.core.vendor) {
      const k = vendorKey(m.core.vendor) || m.core.vendor.toLowerCase();
      const v = vend.get(k) ?? { names: {}, count: 0, total: 0, recent: 0, prior: 0, last: "" };
      v.names[m.core.vendor] = (v.names[m.core.vendor] ?? 0) + 1;
      v.count++; v.total += m.core.total;
      if (recent.has(mo)) v.recent += m.core.total;
      if (prior.has(mo)) v.prior += m.core.total;
      if (date > v.last) v.last = date;
      vend.set(k, v);
    }
    const items = m.facts?.receipt?.items ?? [];
    if (items.length) {
      itemised++;
      for (const it of items) {
        const c = it.c ?? "uncategorised";
        const e = cats.get(c) ?? { total: 0, count: 0, recent: 0, prior: 0 };
        e.total += it.a; e.count++;
        if (recent.has(mo)) e.recent += it.a;
        if (prior.has(mo)) e.prior += it.a;
        cats.set(c, e);
      }
    }
  }
  const monthly = keys.map((k) => { const r = rows[k]; return { month: k, total: round2(r.total), count: r.count, average: r.count ? round2(r.total / r.count) : null }; });
  const cm = rows[keys[keys.length - 1]], pm = keys.length > 1 ? rows[keys[keys.length - 2]] : null;
  const total = monthly.reduce((a, r) => a + r.total, 0);
  const change = (now, was) => (was > 0 ? Math.round(((now - was) / was) * 1000) / 10 : null);
  const merchants = [...vend.values()].map((v) => ({
    vendor: Object.entries(v.names).sort((a, b) => b[1] - a[1])[0][0], count: v.count, total: round2(v.total), average: round2(v.total / v.count),
    last_date: v.last || null, recent: round2(v.recent), prior: round2(v.prior), change_pct: change(v.recent, v.prior),
  })).sort((a, b) => b.total - a.total);

  let categories = [...cats.entries()].map(([category, e]) => ({ category, total: round2(e.total), count: e.count, recent: round2(e.recent), prior: round2(e.prior), change_pct: change(e.recent, e.prior) })).sort((a, b) => b.total - a.total);
  const categorised = categories.filter((c) => c.category !== "uncategorised").length > 0;
  if (!categorised) categories = []; // nothing categorised: a single "uncategorised" bar says nothing
  else if (categories.length > 8) {
    const head = categories.slice(0, 7), tail = categories.slice(7);
    const other = tail.reduce((a, c) => ({ total: a.total + c.total, count: a.count + c.count, recent: a.recent + c.recent, prior: a.prior + c.prior }), { total: 0, count: 0, recent: 0, prior: 0 });
    categories = [...head, { category: "other", total: round2(other.total), count: other.count, recent: round2(other.recent), prior: round2(other.prior), change_pct: change(other.recent, other.prior) }];
  }

  return {
    count: docs.length, currency: cur, in_window: inWin, monthly,
    kpis: {
      total: round2(total),
      average_receipt: inWin ? round2(total / inWin) : null,
      this_month: round2(cm.total), last_month: pm ? round2(pm.total) : 0,
      change_vs_last_month: pm ? change(cm.total, pm.total) : null,
      largest,
    },
    merchants: merchants.slice(0, 10), merchant_count: merchants.length,
    categories, itemised_receipts: itemised, window_half: half,
  };
}

/**
 * @param metas     every result's metadata (with `core` and `facts`)
 * @param receipts  the dashboard's de-duplicated receipt documents ({...meta, cur}), so receipt trends agree with spend
 * @param cur       currency to show; @param keys the month window, oldest first ("YYYY-MM")
 */
export function buildTrends(metas, receipts, { cur, keys, today }) {
  const stmts = statementDocs(metas);
  const hasStatements = cur != null && stmts.some((s) => s.cur === cur);
  const rec = receipts.filter((r) => r.core.kind === "receipt");
  const inv = receipts.filter((r) => r.core.kind === "payable");
  return {
    currency: cur,
    statements: hasStatements ? statementTrends(stmts, cur, keys, today) : null,
    receipts: cur != null && rec.some((r) => r.cur === cur) ? receiptTrends(rec, cur, keys) : null,
    invoices: cur != null && inv.some((r) => r.cur === cur) ? invoiceTrends(inv, cur, keys, today) : null,
  };
}

// ------------------------------------------------------------------ invoices (bills to pay)
function invoiceTrends(invoices, cur, keys, today) {
  const docs = invoices.filter((m) => m.cur === cur);
  const rows = Object.fromEntries(keys.map((k) => [k, { month: k, paid: 0, unpaid: 0, count: 0 }]));
  const vend = new Map();
  let outstanding = 0, outstandingCount = 0, overdue = 0, overdueCount = 0, inWin = 0, total = 0;
  for (const m of docs) {
    const t = m.core.total;
    if (!m.paid) {
      outstanding += t; outstandingCount++;
      if (m.core.due_date && m.core.due_date < today) { overdue += t; overdueCount++; }
    }
    const date = m.core.date;
    const r = date && rows[monthOf(date)];
    if (!r) continue;
    r.count++; inWin++; total += t;
    if (m.paid) r.paid += t; else r.unpaid += t;
    if (m.core.vendor) {
      const k = vendorKey(m.core.vendor) || m.core.vendor.toLowerCase();
      const v = vend.get(k) ?? { names: {}, count: 0, total: 0, last: "" };
      v.names[m.core.vendor] = (v.names[m.core.vendor] ?? 0) + 1;
      v.count++; v.total += t;
      if (date > v.last) v.last = date;
      vend.set(k, v);
    }
  }
  const monthly = keys.map((k) => { const r = rows[k]; return { month: k, paid: round2(r.paid), unpaid: round2(r.unpaid), total: round2(r.paid + r.unpaid), count: r.count }; });
  const vendors = [...vend.values()].map((v) => ({ vendor: Object.entries(v.names).sort((a, b) => b[1] - a[1])[0][0], count: v.count, total: round2(v.total), average: round2(v.total / v.count), last_date: v.last || null }))
    .sort((a, b) => b.total - a.total);
  const done = monthly.filter((r) => r.month !== monthOf(today) && r.count);
  return {
    count: docs.length, currency: cur, in_window: inWin, monthly,
    kpis: {
      billed: round2(total), average_invoice: inWin ? round2(total / inWin) : null,
      avg_per_month: done.length ? round2(done.reduce((a, r) => a + r.total, 0) / done.length) : null,
      outstanding: round2(outstanding), outstanding_count: outstandingCount, overdue: round2(overdue), overdue_count: overdueCount,
    },
    vendors: vendors.slice(0, 10), vendor_count: vendors.length,
  };
}
