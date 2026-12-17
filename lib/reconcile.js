// Bills and receipts against the statements: which bank or card transaction paid which document. By rules, no model.
//
// A transaction pays a document when it is for exactly the document's total, in the same currency, inside the time a
// payment would fall (a bill: from a few days before it was issued to some weeks after it is due; a receipt: within a
// week of its date, since cards post late), and:
//   "payee"   it is money out and the statement's payee names the document's sender (strong), or
//   "amount"  nothing else in that window has that amount and it is no other document's payment (weaker: a paper
//             check prints no payee, so the amount is all there is to go on). For a bill this may be money coming IN:
//             an invoice the user sent, being paid to them.
// Each transaction pays at most one document and each document is paid at most once; when several fit, the pairs that
// name the sender win, then the ones closest to the due date. Pure: metadata in, JSON out.
//
// What it is for: a bill whose payment is on a statement is not "overdue" (the user is offered to mark it paid), a bill
// paid twice is pointed out, and a document shows the transaction that paid it (and a statement, its documents).
import { statementDocs, payeeKey } from "./trends.js";

const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const cents = (a, b) => Math.abs(a - b) < 0.005;
const BEFORE_BILL = 5, AFTER_DUE = 45, AFTER_BILL_NO_DUE = 60, BEFORE_RECEIPT = 2, AFTER_RECEIPT = 7, TWICE_WITHIN = 10, TWICE_MIN = 10;

// Words that say nothing about who was paid.
const NOISE = new Set(["the", "and", "inc", "llc", "ltd", "corp", "co", "company", "corporation", "pbc", "group", "services", "service", "payment", "payments", "autopay",
  "online", "bill", "pay", "ach", "pos", "debit", "credit", "card", "purchase", "web", "www", "com", "store", "of", "for"]);
const tokens = (s) => payeeKey(String(s ?? "")).split(" ").filter((t) => t.length >= 3 && !NOISE.has(t));
/** Does a statement's payee name this sender? One telling word in common, in full or as its first four letters ("mkt" never meets "market", "fernway" does). */
export function sameParty(vendor, payee) {
  const v = tokens(vendor), p = tokens(payee);
  if (!v.length || !p.length) return false;
  return v.some((a) => p.some((b) => a === b || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)))));
}

/** Every transaction on the account's statements once (the same row on two overlapping statements counts once). */
function transactions(metas) {
  const seen = new Set(), out = [];
  for (const s of statementDocs(metas)) {
    for (const t of s.meta.facts.statement.txns ?? []) {
      const k = `${s.account.key}|${t.d}|${t.a}|${t.p}`;
      // two identical purchases inside ONE statement are both real; the same row on another statement is not
      if (seen.has(k) && !out.some((x) => x.k === k && x.statement_id === s.meta.id)) continue;
      seen.add(k);
      out.push({ k, n: out.length, statement_id: s.meta.id, account: s.account.label, currency: s.cur, date: t.d, day: dayNumber(t.d), amount: Math.abs(t.a), out: t.a < 0, payee: t.p });
    }
  }
  return out;
}

/**
 * @param metas the account's documents (list metadata with `core` and `facts`)
 * @returns {{
 *   byDoc: Object<string, {statement_id, account, date, amount, payee, by: "payee"|"amount", direction: "out"|"in"}>,   bill / receipt id -> its payment
 *   byStatement: Object<string, Array<{doc_id, date, amount, payee, by}>>,                        statement id -> documents its rows paid
 *   twice: Array<{doc_id, first, second}>,                                                       a bill that looks paid two times
 *   covered: (iso) => boolean                                                                    is that day inside some statement's period
 * }}
 */
export function reconcile(metas) {
  const txns = transactions(metas);
  const byAmount = new Map(); // cents -> transactions
  for (const t of txns) { const k = Math.round(t.amount * 100); (byAmount.get(k) ?? byAmount.set(k, []).get(k)).push(t); }

  const docs = metas.filter((m) => (m.core?.kind === "payable" || m.core?.kind === "receipt") && m.core.total > 0 && (m.core.date || m.core.due_date));
  const pairs = [];
  const windows = new Map(); // doc id -> {from, to, target}
  for (const m of docs) {
    const c = m.core, bill = c.kind === "payable";
    const issued = c.date ? dayNumber(c.date) : dayNumber(c.due_date) - 30, due = bill && c.due_date ? dayNumber(c.due_date) : null;
    const from = issued - (bill ? BEFORE_BILL : BEFORE_RECEIPT);
    const to = bill ? (due != null ? Math.max(due, issued) + AFTER_DUE : issued + AFTER_BILL_NO_DUE) : issued + AFTER_RECEIPT;
    const target = bill ? due ?? issued + 14 : issued;
    windows.set(m.id, { from, to, target });
    const cur = c.currency ?? "UNK";
    const inWindow = (byAmount.get(Math.round(c.total * 100)) ?? []).filter((t) => t.day >= from && t.day <= to && cents(t.amount, c.total) && (t.currency === cur || t.currency === "UNK" || cur === "UNK"));
    for (const t of inWindow) {
      if (!t.out && !bill) continue; // money coming in never paid for a purchase
      const named = t.out && !!c.vendor && sameParty(c.vendor, t.payee);
      if (!named && inWindow.length > 1) continue; // an amount alone only counts when nothing else has it
      pairs.push({ m, t, named, gap: Math.abs(t.day - target) + (t.day < issued ? 20 : 0) }); // paying before the bill exists is the least likely
    }
  }
  // the pairs that name the sender first, then the closest in time; ids break ties so the result never depends on input order
  pairs.sort((a, b) => Number(b.named) - Number(a.named) || a.gap - b.gap || a.m.id.localeCompare(b.m.id) || a.t.n - b.t.n);
  const byDoc = {}, byStatement = {}, usedTxn = new Set();
  // an amount-only pair is dropped when its transaction is named by another document's sender (that is the better claim)
  const namedTxn = new Set(pairs.filter((p) => p.named).map((p) => p.t.n));
  for (const p of pairs) {
    if (byDoc[p.m.id] || usedTxn.has(p.t.n) || (!p.named && namedTxn.has(p.t.n))) continue;
    usedTxn.add(p.t.n);
    const by = p.named ? "payee" : "amount";
    const hit = { statement_id: p.t.statement_id, account: p.t.account, date: p.t.date, amount: p.t.amount, payee: p.t.payee, by, direction: p.t.out ? "out" : "in" };
    byDoc[p.m.id] = hit;
    (byStatement[p.t.statement_id] ??= []).push({ doc_id: p.m.id, date: hit.date, amount: hit.amount, payee: hit.payee, by, direction: hit.direction });
  }

  // paid twice: a bill with its payment, and another transaction to the same payee for the same amount within days that
  // no other document accounts for
  const twice = [];
  for (const m of docs) {
    const hit = byDoc[m.id];
    if (!hit || hit.by !== "payee" || m.core.kind !== "payable" || m.core.total < TWICE_MIN) continue;
    const day = dayNumber(hit.date);
    const other = (byAmount.get(Math.round(m.core.total * 100)) ?? []).find((t) => t.out && !usedTxn.has(t.n) && Math.abs(t.day - day) <= TWICE_WITHIN && sameParty(m.core.vendor, t.payee));
    if (!other) continue;
    const second = { statement_id: other.statement_id, account: other.account, date: other.date, amount: other.amount, payee: other.payee };
    const [a, b] = second.date < hit.date ? [second, hit] : [hit, second]; // in the order they happened
    twice.push({ doc_id: m.id, first: a, second: b });
  }

  // which days the statements cover, to tell "no payment found" from "no statement for that time"
  const spans = statementDocs(metas).map((s) => [s.meta.core.period_start ?? s.meta.core.period_end, s.meta.core.period_end]).filter(([a, b]) => a && b);
  const covered = (iso) => spans.some(([a, b]) => iso >= a && iso <= b);
  return { byDoc, byStatement, twice, covered };
}
