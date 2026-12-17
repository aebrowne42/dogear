// Insights: things worth knowing about the library, found by rules (no model involved, so they are exact and instant).
//
//  - late / gap      a recurring series (same type + sender + account) whose next document hasn't arrived, or a month
//                    missing in the middle of a monthly series
//  - unusual         a number on a document far from that series' usual value (median ± a robust spread)
//  - overdue         unpaid bills past their due date
//  - incomplete      documents missing what their kind needs (a bill without a total, a statement without a balance)
//  - duplicate       the same document uploaded more than once
//  - new_sender      the first document from someone, recently
//  - spend           last month's spending far from the usual month
//  - price           a recurring bill or charge that held steady and then changed (a price rise, mostly)
//  - paid_found      unpaid bills whose payment is on a statement (lib/reconcile.js): offered to be marked paid, and
//                    left out of "overdue"
//  - paid_twice      a bill with two payments for its amount to its sender within days
//
// Each insight has a stable id (so it can be dismissed and stays dismissed), a level (critical | warning | info), a title,
// a detail line and the documents it is about. Pure: metadata in, JSON out.
import { createHash } from "node:crypto";
import { reconcile, sameParty } from "./reconcile.js";
import { statementDocs, payeeKey } from "./trends.js";

const round2 = (n) => Math.round(n * 100) / 100;
const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const fromDay = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const monthOf = (iso) => iso.slice(0, 7);
const addMonths = (ym, d) => { const [y, m] = ym.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1 + d, 1)); return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`; };
const vendorKey = (v) => v.toLowerCase().replace(/&/g, " and ").replace(/\b(inc|llc|ltd|corp|co|company|corporation|pbc)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const docDate = (m) => m.core?.date ?? m.core?.period_end ?? null;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };
const idOf = (...parts) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
const fieldName = (p) => p.split(".").pop().replace(/_/g, " ");
const LEVEL = { critical: 0, warning: 1, info: 2 };
const CADENCES = [
  { name: "weekly", lo: 5, hi: 9, grace: 4 },
  { name: "monthly", lo: 25, hi: 36, grace: 12 },
  { name: "quarterly", lo: 80, hi: 100, grace: 25 },
  { name: "yearly", lo: 340, hi: 390, grace: 35 },
];
const monthName = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }); };

const moneyText = (v, cur) => { try { if (cur && cur !== "UNK") return new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(v); } catch { /* not a currency code */ } return (Math.round(v * 100) / 100).toFixed(2); };

/**
 * An amount that held steady and then moved to a new level: the three values before the change agree (within 2%), and the
 * latest differs from them by at least 3% (and half a unit), at a regular pace (weekly, monthly, quarterly or yearly).
 * Null for anything that wanders, like a bill by usage, or that is two different charges from one sender.
 * @param points [{date, v, ...}] oldest first
 * @returns {{from, to, since, pct}|null}  `since`: the first point at the new level
 */
export function steadyThenChanged(points) {
  if (points.length < 4) return null;
  const same = (a, b) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.02);
  const to = points[points.length - 1].v;
  let k = points.length - 1;
  while (k > 0 && same(points[k - 1].v, to)) k--;
  if (k < 3) return null;
  const before = points.slice(k - 3, k), from = median(before.map((p) => p.v));
  if (!before.every((p) => same(p.v, from)) || Math.abs(to - from) < Math.max(0.5, Math.abs(from) * 0.03)) return null;
  // One thing billed at a regular pace, not two things from one sender (a 25.50 plan and a 4.75 add-on from the same
  // company look like "25.50, 25.50, 25.50, 4.75"): the charges around the change come at one cadence, and the new
  // amount was never charged before.
  const gaps = points.slice(k - 3, k + 1).map((p, i, a) => (i ? dayNumber(p.date) - dayNumber(a[i - 1].date) : null)).slice(1);
  if (!CADENCES.some((c) => gaps.every((g) => g >= c.lo && g <= c.hi))) return null;
  if (points.slice(0, k - 3).some((p) => same(p.v, to))) return null;
  return { from, to, since: points[k], pct: from ? Math.round(((to - from) / Math.abs(from)) * 1000) / 10 : null };
}

/** Documents that form one recurring series: same type, same sender, and for statements the same account when known. */
export function seriesKey(m) {
  if (!m.core?.vendor || !m.schema_id) return null;
  const acct = m.facts?.statement?.last4 ?? "";
  return `${m.schema_id}|${vendorKey(m.core.vendor) || m.core.vendor.toLowerCase()}|${acct}`;
}
export function seriesOf(metas) {
  const by = new Map();
  for (const m of metas) {
    const k = seriesKey(m), d = docDate(m);
    if (!k || !d) continue;
    const s = by.get(k) ?? { key: k, docs: [] };
    s.docs.push(m);
    by.set(k, s);
  }
  for (const s of by.values()) {
    s.docs.sort((a, b) => docDate(a).localeCompare(docDate(b)));
    const f = s.docs[s.docs.length - 1];
    s.name = `${f.core.vendor}${f.facts?.statement?.last4 ? ` …${f.facts.statement.last4}` : ""} ${(f.schema_name ?? f.schema_id).toLowerCase()}`;
  }
  return [...by.values()];
}

export function buildInsights(metas, { today = new Date().toISOString().slice(0, 10), dismissed = [] } = {}) {
  const t0 = dayNumber(today), out = [];
  const add = (x) => out.push(x);

  // --- recurring series: late, gaps, unusual numbers
  for (const s of seriesOf(metas)) {
    const dates = [...new Set(s.docs.map(docDate))];
    if (dates.length >= 3) {
      const gaps = dates.slice(1).map((d, i) => dayNumber(d) - dayNumber(dates[i]));
      const gap = median(gaps), cad = CADENCES.find((c) => gap >= c.lo && gap <= c.hi);
      if (cad) {
        const last = dates[dates.length - 1], expected = dayNumber(last) + Math.round(gap);
        const late = t0 - (expected + cad.grace);
        if (late > 0 && t0 - expected < gap * 3) { // past the grace period, but not so long that the series has clearly ended
          add({ id: idOf("late", s.key, last), kind: "late", level: "warning", title: `The next ${s.name} looks late`,
            detail: `It arrives ${cad.name}; the last one is dated ${last}, so the next was expected around ${fromDay(expected)}.`, doc_ids: [s.docs[s.docs.length - 1].id], date: fromDay(expected) });
        }
        if (cad.name === "monthly") {
          // a statement read without its account number (e.g. an "all accounts" statement) still covers its month
          const [type, vend, acct] = s.key.split("|");
          const unnumbered = acct ? metas.filter((m) => seriesKey(m) === `${type}|${vend}|` && docDate(m)).map((m) => monthOf(docDate(m))) : [];
          const have = new Set([...dates.map(monthOf), ...unnumbered]), missing = [];
          for (let mo = monthOf(dates[0]); mo < monthOf(last); mo = addMonths(mo, 1)) if (!have.has(mo)) missing.push(mo);
          if (missing.length && missing.length <= 12) {
            add({ id: idOf("gap", s.key, missing.join()), kind: "gap", level: "info", title: `Missing ${s.name}${missing.length > 1 ? "s" : ""}`,
              detail: `Nothing for ${missing.map(monthName).join(", ")}, between ones you have.`, doc_ids: [], date: `${missing[missing.length - 1]}-28` });
          }
        }
      }
    }
    if (s.docs.length >= 4) {
      const fields = {};
      for (const m of s.docs) for (const [p, v] of Object.entries(m.facts?.numbers ?? {})) (fields[p] ??= []).push({ m, v });
      const hits = new Map(); // doc id -> [{field, v, med}]
      for (const [p, xs] of Object.entries(fields)) {
        if (xs.length < 4) continue;
        const vals = xs.map((x) => x.v), med = median(vals), mad = median(vals.map((v) => Math.abs(v - med)));
        if (!mad) continue; // the same value every time: nothing is "unusual"
        const limit = Math.max(3.5 * 1.4826 * mad, Math.abs(med) * 0.25);
        for (const x of xs) if (Math.abs(x.v - med) > limit) (hits.get(x.m.id) ?? hits.set(x.m.id, []).get(x.m.id)).push({ p, v: x.v, med, cur: x.m.core?.currency });
      }
      for (const [id, list] of hits) {
        const m = s.docs.find((d) => d.id === id);
        if (dayNumber(today) - dayNumber(docDate(m)) > 400) continue; // only the last year or so
        const fmt = (v, cur) => (cur ? new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(v) : String(round2(v)));
        list.sort((a, b) => Math.abs(b.v - b.med) / (Math.abs(b.med) || 1) - Math.abs(a.v - a.med) / (Math.abs(a.med) || 1));
        const top = list.slice(0, 3);
        add({ id: idOf("unusual", id, top.map((x) => x.p).join()), kind: "unusual", level: "info",
          title: `Unusual ${fieldName(top[0].p)} on the ${s.name} of ${docDate(m)}`,
          detail: top.map((x) => `${fieldName(x.p)} ${fmt(x.v, x.cur)} (${x.v > x.med ? "higher" : "lower"} than the usual ${fmt(x.med, x.cur)})`).join("; ") + ". Worth a look: a misread, or a real change.",
          doc_ids: [id], date: docDate(m) });
      }
    }
  }

  // --- a recurring amount that changed: bills in a series, then regular charges on the statements that no bill covers
  const RECENT = 120; // days: older changes are old news
  const priced = [];
  const priceInsight = (key, name, ch, cur, doc_ids, what) => {
    if (t0 - dayNumber(ch.since.date) > RECENT || dayNumber(ch.since.date) > t0) return;
    const up = ch.to > ch.from;
    priced.push(name);
    add({ id: idOf("price", key, ch.since.date), kind: "price", level: up ? "warning" : "info",
      title: `${name} went ${up ? "up" : "down"}: ${moneyText(ch.from, cur)} → ${moneyText(ch.to, cur)}${ch.pct != null ? ` (${up ? "+" : "−"}${Math.abs(ch.pct)}%)` : ""}`,
      detail: `${what} was ${moneyText(ch.from, cur)} each time before; since ${ch.since.date} it is ${moneyText(ch.to, cur)}.${up ? " Worth checking against what you agreed to." : ""}`, doc_ids, date: ch.since.date });
  };
  for (const s of seriesOf(metas)) {
    if (s.docs[0].core.kind !== "payable") continue;
    const pts = s.docs.filter((m) => m.core.total != null).map((m) => ({ date: docDate(m), v: m.core.total, id: m.id }));
    const ch = steadyThenChanged(pts);
    if (ch) priceInsight(s.key, s.docs[s.docs.length - 1].core.vendor, ch, s.docs[s.docs.length - 1].core.currency, [ch.since.id], "The bill");
  }
  const charges = new Map(); // account + payee -> charges, each transaction once
  const seenTxn = new Set();
  for (const s of statementDocs(metas)) {
    for (const t of s.meta.facts.statement.txns ?? []) {
      const pk = payeeKey(t.p), k = `${s.account.key}|${pk}`, tk = `${k}|${t.d}|${t.a}`;
      if (!(t.a < 0) || !pk) continue;
      if (seenTxn.has(tk) && !seenTxn.has(`${tk}|${s.meta.id}`)) continue; // the same row on an overlapping statement
      seenTxn.add(tk); seenTxn.add(`${tk}|${s.meta.id}`);
      const e = charges.get(k) ?? { payee: t.p, account: s.account.label, cur: s.cur, statement: s.meta.id, list: [] };
      e.list.push({ date: t.d, v: -t.a, statement: s.meta.id });
      charges.set(k, e);
    }
  }
  for (const [k, e] of charges) {
    if (e.list.length < 4 || priced.some((name) => sameParty(name, e.payee))) continue; // the bill series already said so
    e.list.sort((a, b) => a.date.localeCompare(b.date));
    const months = new Set(e.list.map((x) => monthOf(x.date))).size;
    if (e.list.length / months > 1.5) continue; // about once a month or rarer: a subscription, not a shop
    const ch = steadyThenChanged(e.list);
    if (ch) priceInsight(k, e.payee, ch, e.cur, [ch.since.statement], `The charge on ${e.account}`);
  }

  // --- bills against the statements: paid ones found, bills paid twice
  const rc = reconcile(metas);
  const unpaid = metas.filter((m) => m.core?.kind === "payable" && !m.paid);
  const found = unpaid.filter((m) => rc.byDoc[m.id]).sort((a, b) => rc.byDoc[b.id].date.localeCompare(rc.byDoc[a.id].date));
  if (found.length) {
    const line = (m) => {
      const p = rc.byDoc[m.id], sum = moneyText(p.amount, m.core.currency);
      if (p.direction === "in") return `${m.core.vendor ?? m.filename}: ${sum} came in on ${p.date} to ${p.account} (the same amount, as for an invoice you sent)`;
      return `${m.core.vendor ?? m.filename}: ${sum} on ${p.date} from ${p.account}${p.by === "amount" ? " (the same amount; the statement doesn't name them)" : ""}`;
    };
    add({ id: idOf("paid_found", found.map((m) => m.id).sort().join()), kind: "paid_found", level: "info",
      title: found.length === 1 ? `The bill from ${found[0].core.vendor ?? found[0].filename} looks paid` : `${found.length} bills look paid`,
      detail: `${found.length === 1 ? "A payment for it is" : "Payments for them are"} on your statements. ${found.slice(0, 4).map(line).join("; ")}${found.length > 4 ? `; and ${found.length - 4} more` : ""}.`,
      doc_ids: found.map((m) => m.id), date: rc.byDoc[found[0].id].date, action: { kind: "mark_paid", ids: found.map((m) => m.id) } });
  }
  for (const x of rc.twice) {
    const m = metas.find((d) => d.id === x.doc_id);
    add({ id: idOf("paid_twice", x.doc_id, x.second.date), kind: "paid_twice", level: "warning", title: `${m.core.vendor} may have been paid twice`,
      detail: `${moneyText(x.first.amount, m.core.currency)} went to them on ${x.first.date} and again on ${x.second.date}${x.second.account !== x.first.account ? ` (from ${x.second.account})` : ""}, and the library holds one bill for that amount. If a second bill exists, add it; if not, ask for the money back.`,
      doc_ids: [x.doc_id, ...new Set([x.first.statement_id, x.second.statement_id])], date: x.second.date });
  }

  // --- unpaid bills past due. Not the ones with a payment that names them: those are offered above. A payment known only
  // by its amount is offered too but doesn't silence this: weak evidence may suggest, never hide an overdue bill.
  const overdue = unpaid.filter((m) => m.core.due_date && m.core.due_date < today && rc.byDoc[m.id]?.by !== "payee");
  if (overdue.length) {
    const looked = overdue.filter((m) => !rc.byDoc[m.id] && rc.covered(m.core.due_date)).length; // statements cover the due date, and nothing on them fits
    add({ id: idOf("overdue", overdue.map((m) => m.id).sort().join()), kind: "overdue", level: "critical",
      title: overdue.length === 1 ? `A bill from ${overdue[0].core.vendor ?? overdue[0].filename} is overdue` : `${overdue.length} bills are overdue`,
      detail: overdue.slice(0, 4).map((m) => `${m.core.vendor ?? m.filename}, due ${m.core.due_date}`).join("; ") + ". Mark them paid if they are."
        + (looked ? ` No payment for ${looked === overdue.length ? (looked === 1 ? "it" : "them") : `${looked} of them`} shows on your statements.` : ""), doc_ids: overdue.map((m) => m.id), date: today });
  }

  // --- documents missing what their kind needs
  const NEEDS = { payable: [["total", "a total"], ["due_date", "a due date"]], receipt: [["total", "a total"], ["date", "a date"]], statement: [["ending_balance", "an ending balance"], ["period_end", "a period end"]] };
  for (const m of metas) {
    if (m.classification?.method === "none") continue; // nobody read it: its blanks are no news
    const missing = (NEEDS[m.core?.kind] ?? []).filter(([k]) => m.core[k] == null).map(([, w]) => w);
    if (m.core && !m.core.vendor && m.core.kind !== "document") missing.push("who it is from");
    if (!missing.length) continue;
    add({ id: idOf("incomplete", m.id, missing.join()), kind: "incomplete", level: "warning", title: `${m.core?.vendor ?? m.filename}: ${m.schema_name ?? "document"} without ${missing.join(" or ")}`,
      detail: "It won't count in totals and trends until fixed. Open it and use “Read again”, or correct the type.", doc_ids: [m.id], date: m.created.slice(0, 10) });
  }

  // --- the same document more than once
  const dup = new Map();
  for (const m of metas) {
    if (!m.core) continue;
    const c = m.core;
    if (c.number == null && c.total == null && c.ending_balance == null) continue; // too little to call two documents the same
    const k = [m.schema_id, c.vendor ? vendorKey(c.vendor) : "", c.number ?? "", c.date ?? "", c.total ?? "", c.ending_balance ?? "", m.facts?.statement?.last4 ?? ""].join("|");
    (dup.get(k) ?? dup.set(k, []).get(k)).push(m);
  }
  for (const list of dup.values()) {
    if (list.length < 2) continue;
    const ids = list.map((m) => m.id).sort();
    add({ id: idOf("duplicate", ids.join()), kind: "duplicate", level: "info", title: `${list.length} copies of the same ${(list[0].schema_name ?? "document").toLowerCase()} from ${list[0].core.vendor ?? "the same sender"}`,
      detail: `${list.map((m) => m.filename).join(", ")}: same details. Totals already count it once; delete the extra copy to tidy up.`, doc_ids: ids, date: list[0].core.date ?? today });
  }

  // --- first document from someone (only once the library has some history)
  const oldest = metas.reduce((a, m) => Math.min(a, dayNumber(docDate(m) ?? m.created.slice(0, 10))), t0);
  if (t0 - oldest > 90) {
    const first = new Map();
    for (const m of metas) {
      if (!m.core?.vendor || !docDate(m)) continue;
      const k = vendorKey(m.core.vendor) || m.core.vendor.toLowerCase();
      const prev = first.get(k);
      first.set(k, { m: !prev || docDate(m) < docDate(prev.m) ? m : prev.m, n: (prev?.n ?? 0) + 1 });
    }
    for (const { m, n } of first.values()) {
      const age = t0 - dayNumber(docDate(m));
      if (age < 0 || age > 45) continue;
      add({ id: idOf("new_sender", m.id), kind: "new_sender", level: "info", title: `New: first document from ${m.core.vendor}`,
        detail: `A ${(m.schema_name ?? "document").toLowerCase()} dated ${docDate(m)}${n > 1 ? `, and ${n - 1} more since` : ""}.`, doc_ids: [m.id], date: docDate(m) });
    }
  }

  // --- spending: last full month vs the usual month (receipts + bills, main currency)
  const spend = {}, curN = {};
  for (const m of metas) if ((m.core?.kind === "receipt" || m.core?.kind === "payable") && m.core.total != null && m.core.date) curN[m.core.currency ?? "UNK"] = (curN[m.core.currency ?? "UNK"] ?? 0) + 1;
  const cur = Object.entries(curN).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (cur) {
    for (const m of metas) if ((m.core?.kind === "receipt" || m.core?.kind === "payable") && m.core.total != null && m.core.date && (m.core.currency ?? "UNK") === cur) spend[monthOf(m.core.date)] = (spend[monthOf(m.core.date)] ?? 0) + m.core.total;
    const lastMonth = addMonths(monthOf(today), -1);
    const before = Object.entries(spend).filter(([mo]) => mo < lastMonth && mo >= addMonths(lastMonth, -6)).map(([, v]) => v);
    if (spend[lastMonth] != null && before.length >= 3) {
      const usual = median(before), ch = (spend[lastMonth] - usual) / usual;
      if (usual > 0 && Math.abs(ch) >= 0.3) {
        const fmt = (v) => (cur !== "UNK" ? new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(v) : String(round2(v)));
        add({ id: idOf("spend", lastMonth, cur), kind: "spend", level: "info", title: `${monthName(lastMonth)} spending was ${Math.abs(Math.round(ch * 100))}% ${ch > 0 ? "above" : "below"} usual`,
          detail: `${fmt(spend[lastMonth])} on receipts and bills, against a usual ${fmt(usual)} a month (median of the ${before.length} months before).`, doc_ids: [], date: `${lastMonth}-28` });
      }
    }
  }

  const gone = new Set(dismissed);
  const shown = out.filter((x) => !gone.has(x.id)).sort((a, b) => LEVEL[a.level] - LEVEL[b.level] || (b.date ?? "").localeCompare(a.date ?? ""));
  return { items: shown, dismissed: out.length - shown.length };
}

/** Related documents for one result: its series (previous / next, what changed) and other documents from the same sender. */
export function relatedTo(id, metas) {
  const me = metas.find((m) => m.id === id);
  if (!me) return null;
  const view = (m) => ({ id: m.id, filename: m.filename, schema_name: m.schema_name, date: docDate(m) ?? m.created.slice(0, 10), sender: m.core?.vendor ?? null, total: m.core?.total ?? null, ending_balance: m.core?.ending_balance ?? null, currency: m.core?.currency ?? null });
  const key = seriesKey(me);
  const series = key ? seriesOf(metas).find((s) => s.key === key) : null;
  const docs = series?.docs ?? [me];
  const i = docs.findIndex((m) => m.id === id);
  const prev = i > 0 ? docs[i - 1] : null, next = i >= 0 && i < docs.length - 1 ? docs[i + 1] : null;
  const changes = [];
  if (prev) {
    const a = prev.facts?.numbers ?? {}, b = me.facts?.numbers ?? {};
    for (const p of Object.keys(b)) {
      if (typeof a[p] !== "number" || a[p] === b[p]) continue;
      changes.push({ path: p, before: a[p], after: b[p], change: round2(b[p] - a[p]), pct: a[p] ? Math.round(((b[p] - a[p]) / Math.abs(a[p])) * 1000) / 10 : null });
    }
    changes.sort((x, y) => Math.abs(y.pct ?? 0) - Math.abs(x.pct ?? 0));
  }
  // the transaction that paid this bill or receipt; for a statement, the documents its rows paid
  const rc = reconcile(metas);
  const payment = rc.byDoc[id] ? { ...rc.byDoc[id], statement: view(metas.find((m) => m.id === rc.byDoc[id].statement_id)) } : null;
  const paid = (rc.byStatement[id] ?? []).map((x) => ({ ...x, document: view(metas.find((m) => m.id === x.doc_id)) })).sort((a, b) => a.date.localeCompare(b.date));
  const vk = me.core?.vendor ? vendorKey(me.core.vendor) : null;
  const sameSender = vk ? metas.filter((m) => m.id !== id && m.core?.vendor && vendorKey(m.core.vendor) === vk && seriesKey(m) !== key) : [];
  return {
    series: series ? { name: series.name, count: docs.length, position: i + 1, first: docDate(docs[0]), last: docDate(docs[docs.length - 1]) } : null,
    previous: prev && view(prev), next: next && view(next), changes: changes.slice(0, 12), currency: me.core?.currency ?? null,
    payment, paid_documents: paid.slice(0, 50), paid_flag: !!me.paid,
    same_sender: sameSender.sort((a, b) => (docDate(b) ?? "").localeCompare(docDate(a) ?? "")).slice(0, 10).map(view),
  };
}
