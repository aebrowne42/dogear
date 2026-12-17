// Bills and receipts against the statements (lib/reconcile.js), and the insights made from it (lib/insights.js):
// payments found, bills paid twice, overdue bills, and recurring amounts that changed. Pure: no model, no server.
import test from "node:test";
import assert from "node:assert/strict";
import { reconcile, sameParty } from "../lib/reconcile.js";
import { buildInsights, relatedTo, steadyThenChanged } from "../lib/insights.js";

let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const doc = (kind, vendor, date, total, extra = {}) => ({ id: id(), filename: `${vendor}.pdf`, schema_id: kind === "payable" ? "invoice" : "receipt", schema_name: kind === "payable" ? "Invoice" : "Receipt",
  created: `${date}T10:00:00Z`, core: { kind, vendor, date, total, currency: "USD", due_date: extra.due ?? null, number: extra.number ?? null }, ...(extra.paid ? { paid: true } : {}) });
const stmt = (last4, from, to, txns, vendor = "Cedar Ridge Credit Union") => ({ id: id(), filename: `statement-${to}.pdf`, schema_id: "statement", schema_name: "Statement", created: `${to}T12:00:00Z`,
  core: { kind: "statement", vendor, date: to, period_start: from, period_end: to, ending_balance: 1000 + n, currency: "USD" },
  facts: { statement: { last4, name: null, txns: txns.map(([d, a, p]) => ({ d, a, p })) } } });
const kinds = (metas, today) => Object.fromEntries(buildInsights(metas, { today }).items.map((x) => [x.kind, x]));

test("sameParty: one telling word in common; noise words and short fragments don't count", () => {
  assert.ok(sameParty("Fernway Fiber", "FERNWAY FIBER AUTOPAY"));
  assert.ok(sameParty("Green Basket Market", "GREEN BASKET MKT"));
  assert.ok(sameParty("Kestrel Office Supply Co.", "BILL PAY KESTREL"));
  assert.ok(sameParty("Northpeak Web Hosting, Inc.", "NORTHPEAK HOSTING GRANITE"));
  assert.ok(!sameParty("Acme Services LLC", "ONLINE PAYMENT SERVICES"), "only noise words in common");
  assert.ok(!sameParty("Summit Fuel Stop", "GREEN BASKET MKT"));
  assert.ok(!sameParty("", "ANYTHING") && !sameParty("Acme", ""));
});

test("reconcile: a payment names the sender, has the exact amount and falls in the bill's window", () => {
  const bill = doc("payable", "Fernway Fiber", "2026-03-01", 65, { due: "2026-03-15" });
  const tooEarly = doc("payable", "Fernway Fiber", "2026-06-01", 65, { due: "2026-06-15" }); // nothing after it
  const other = doc("payable", "Brightwater Power & Light", "2026-03-05", 172.02, { due: "2026-03-26" });
  const receipt = doc("receipt", "Green Basket Market", "2026-03-07", 63.85);
  const cents = doc("receipt", "Green Basket Market", "2026-03-20", 20.01); // 20.00 was charged: not the same amount
  const s = stmt("4821", "2026-03-01", "2026-03-31", [["2026-03-09", -63.85, "GREEN BASKET MKT"], ["2026-03-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-03-21", -20, "GREEN BASKET MKT"],
    ["2026-03-26", -172.02, "BRIGHTWATER POWER & LIGHT"], ["2026-03-15", 2265.63, "HALVORSEN PAYROLL"]]);
  const rc = reconcile([bill, tooEarly, other, receipt, cents, s]);
  assert.deepEqual(rc.byDoc[bill.id], { statement_id: s.id, account: "Cedar Ridge Credit Union …4821", date: "2026-03-12", amount: 65, payee: "FERNWAY FIBER AUTOPAY", by: "payee", direction: "out" });
  assert.equal(rc.byDoc[other.id].date, "2026-03-26");
  assert.equal(rc.byDoc[receipt.id].date, "2026-03-09", "a card posts a couple of days after the receipt");
  assert.equal(rc.byDoc[tooEarly.id], undefined); assert.equal(rc.byDoc[cents.id], undefined);
  assert.deepEqual(rc.byStatement[s.id].map((x) => x.doc_id).sort(), [bill.id, other.id, receipt.id].sort());
  assert.ok(rc.covered("2026-03-20") && !rc.covered("2026-04-02"));
  assert.deepEqual(reconcile([]).byDoc, {});
});

test("reconcile: the same amount every month pairs each bill with its own month's payment; a transaction pays one document", () => {
  const bills = ["01", "02", "03"].map((m) => doc("payable", "Fernway Fiber", `2026-${m}-01`, 65, { due: `2026-${m}-12` }));
  const s = stmt("4821", "2026-01-01", "2026-03-31", [["2026-03-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-01-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-02-12", -65, "FERNWAY FIBER AUTOPAY"]]);
  const rc = reconcile([...bills, s]);
  assert.deepEqual(bills.map((b) => rc.byDoc[b.id].date), ["2026-01-12", "2026-02-12", "2026-03-12"]);
  // the same statement uploaded twice, or two statements overlapping: each transaction still counts once
  const again = { ...s, id: id() };
  const rc2 = reconcile([...bills, s, again]);
  assert.equal(Object.keys(rc2.byDoc).length, 3); assert.deepEqual(rc2.twice, []);
  // two receipts for one charge: only one of them is that charge
  const a = doc("receipt", "Copper Kettle Cafe", "2026-03-07", 6.09), b = doc("receipt", "Copper Kettle Cafe", "2026-03-07", 6.09);
  const one = reconcile([a, b, stmt("7730", "2026-03-01", "2026-03-31", [["2026-03-08", -6.09, "COPPER KETTLE CAFE"]])]);
  assert.equal(Object.keys(one.byDoc).length, 1);
});

test("reconcile: an amount alone counts only when nothing else has it, and money coming in can settle an invoice that was sent", () => {
  const check = doc("payable", "Dr. Okafor Dental", "2026-04-02", 214.5, { due: "2026-04-30" }); // paid by paper check: the statement prints no name
  const sent = doc("payable", "Avery Design Studio", "2026-01-09", 2400, { due: "2026-02-08" });  // an invoice the user sent; the customer pays it in
  const round = doc("payable", "Lakeside Gym", "2026-04-01", 50, { due: "2026-04-10" });          // two other things cost 50.00 that month
  const s = stmt("4821", "2026-01-01", "2026-04-30", [["2026-04-20", -214.5, "CHECK"], ["2026-02-03", 2400, "MOBILE DEPOSIT PINECREST"], ["2026-04-05", -50, "ATM"], ["2026-04-08", -50, "TRANSFER"]]);
  const rc = reconcile([check, sent, round, s]);
  assert.deepEqual([rc.byDoc[check.id].by, rc.byDoc[check.id].direction], ["amount", "out"]);
  assert.deepEqual([rc.byDoc[sent.id].by, rc.byDoc[sent.id].direction, rc.byDoc[sent.id].date], ["amount", "in", "2026-02-03"]);
  assert.equal(rc.byDoc[round.id], undefined, "ambiguous: left alone");
  // a receipt is never "paid" by money coming in, and a named payment beats an amount-only claim on the same transaction
  const refund = doc("receipt", "Ironwood Hardware", "2026-04-18", 87.36);
  const named = doc("payable", "Kestrel Office Supply", "2026-04-01", 324.16, { due: "2026-04-30" }), stranger = doc("payable", "Someone Else", "2026-04-02", 324.16, { due: "2026-04-28" });
  const s2 = stmt("4821", "2026-04-01", "2026-04-30", [["2026-04-19", 87.36, "IRONWOOD HARDWARE REFUND"], ["2026-04-27", -324.16, "BILL PAY KESTREL"]]);
  const rc2 = reconcile([refund, named, stranger, s2]);
  assert.equal(rc2.byDoc[refund.id], undefined);
  assert.equal(rc2.byDoc[named.id].by, "payee"); assert.equal(rc2.byDoc[stranger.id], undefined);
  // other currencies never match
  const eur = doc("payable", "Atelier Brume", "2026-02-06", 2700, { due: "2026-03-08" }); eur.core.currency = "EUR";
  assert.equal(reconcile([eur, stmt("4821", "2026-02-01", "2026-02-28", [["2026-02-18", -2700, "WIRE ATELIER BRUME"]])]).byDoc[eur.id], undefined);
});

test("insights: a bill whose payment is on a statement is offered as paid instead of called overdue; one paid by nothing stays overdue", () => {
  const paid = doc("payable", "Fernway Fiber", "2026-03-01", 65, { due: "2026-03-15" });
  const unpaid = doc("payable", "Brightwater Power & Light", "2026-03-05", 172.02, { due: "2026-03-26" });
  const byAmount = doc("payable", "Dr. Okafor Dental", "2026-03-02", 214.5, { due: "2026-03-20" });
  const s = stmt("4821", "2026-03-01", "2026-03-31", [["2026-03-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-03-18", -214.5, "CHECK"]]);
  const k = kinds([paid, unpaid, byAmount, s], "2026-04-05");
  assert.equal(k.paid_found.title, "2 bills look paid");
  assert.deepEqual(k.paid_found.action, { kind: "mark_paid", ids: [paid.id, byAmount.id].sort((a, b) => (a === byAmount.id ? -1 : 1)) });
  assert.match(k.paid_found.detail, /Fernway Fiber: \$65\.00 on 2026-03-12 from Cedar Ridge Credit Union …4821/);
  assert.match(k.paid_found.detail, /Dr\. Okafor Dental: \$214\.50 on 2026-03-18 .*the statement doesn't name them/);
  // overdue: the named one is gone; the amount-only one stays (weak evidence never hides an overdue bill)
  assert.equal(k.overdue.title, "2 bills are overdue"); assert.deepEqual(k.overdue.doc_ids.sort(), [unpaid.id, byAmount.id].sort());
  assert.match(k.overdue.detail, /No payment for 1 of them shows on your statements/, "the statement covers its due date and has nothing for it");
  // marked paid: nothing left to offer
  const done = kinds([{ ...paid, paid: true }, s], "2026-04-05");
  assert.equal(done.paid_found, undefined); assert.equal(done.overdue, undefined);
  // no statement for the time: no claim about having looked
  assert.doesNotMatch(kinds([unpaid], "2026-04-05").overdue.detail, /shows on your statements/);
});

test("insights: a bill paid twice within days is pointed out, unless a second bill accounts for it", () => {
  const bill = doc("payable", "Kestrel Office Supply", "2026-03-04", 324.16, { due: "2026-04-03" });
  const s = stmt("4821", "2026-03-01", "2026-04-30", [["2026-03-30", -324.16, "BILL PAY KESTREL"], ["2026-04-02", -324.16, "BILL PAY KESTREL"], ["2026-03-30", -12, "COFFEE"], ["2026-03-31", -12, "COFFEE"]]);
  const k = kinds([bill, s], "2026-04-10");
  assert.equal(k.paid_twice.level, "warning"); assert.equal(k.paid_twice.title, "Kestrel Office Supply may have been paid twice");
  assert.match(k.paid_twice.detail, /\$324\.16 went to them on 2026-03-30 and again on 2026-04-02/);
  assert.deepEqual(k.paid_twice.doc_ids, [bill.id, s.id]);
  const second = doc("payable", "Kestrel Office Supply", "2026-03-20", 324.16, { due: "2026-04-19" });
  assert.equal(kinds([bill, second, s], "2026-04-10").paid_twice, undefined);
  // a month apart is the next month's payment, not a double one
  const monthly = stmt("4821", "2026-03-01", "2026-05-31", [["2026-03-30", -324.16, "BILL PAY KESTREL"], ["2026-04-30", -324.16, "BILL PAY KESTREL"]]);
  assert.equal(kinds([bill, monthly], "2026-05-10").paid_twice, undefined);
});

test("steadyThenChanged: steady, then a new level; never for amounts that wander", () => {
  const pts = (vs) => vs.map((v, i) => ({ date: `2026-${String(i + 1).padStart(2, "0")}-12`, v }));
  assert.deepEqual(steadyThenChanged(pts([65, 65, 65, 69.99])), { from: 65, to: 69.99, since: { date: "2026-04-12", v: 69.99 }, pct: 7.7 });
  assert.equal(steadyThenChanged(pts([65, 65, 65, 65, 69.99, 69.99])).since.date, "2026-05-12", "the first one at the new price");
  assert.equal(steadyThenChanged(pts([65, 65, 65, 65])), null);
  assert.equal(steadyThenChanged(pts([65, 65, 69.99])), null, "too little history");
  assert.equal(steadyThenChanged(pts([171.08, 184.63, 172.02, 144.91, 123.64])), null, "a bill by usage");
  assert.equal(steadyThenChanged(pts([15.99, 15.99, 15.99, 16.2])), null, "under 3%: tax, not a new price");
  assert.equal(steadyThenChanged(pts([100, 100, 100, 80])).pct, -20);
  // two things from one sender are not one thing changing price: irregular dates, or an amount that was charged before
  const irregular = [["2026-01-12", 25.5], ["2026-02-12", 25.5], ["2026-03-12", 25.5], ["2026-03-20", 4.75]].map(([date, v]) => ({ date, v }));
  assert.equal(steadyThenChanged(irregular), null);
  assert.equal(steadyThenChanged(pts([4.75, 25.5, 25.5, 25.5, 4.75])), null);
});

test("insights: a price rise on a series of bills, and on a regular charge with no bills at all", () => {
  const bills = [["2026-01-01", 65], ["2026-02-01", 65], ["2026-03-01", 65], ["2026-04-01", 69.99]].map(([d, t]) => doc("payable", "Fernway Fiber", d, t, { paid: true }));
  const k = kinds(bills, "2026-04-20");
  assert.equal(k.price.level, "warning"); assert.equal(k.price.title, "Fernway Fiber went up: $65.00 → $69.99 (+7.7%)");
  assert.deepEqual(k.price.doc_ids, [bills[3].id]);
  assert.equal(kinds(bills, "2026-10-20").price, undefined, "old news half a year later");
  // only on the statements: a subscription. A shop visited many times a month is not one.
  const tx = [];
  for (const [m, a] of [["01", 15.99], ["02", 15.99], ["03", 15.99], ["04", 17.99]]) tx.push([`2026-${m}-09`, -a, "GLIMMER TV"], [`2026-${m}-03`, -40 - Number(m), "GREEN BASKET MKT"], [`2026-${m}-17`, -40, "GREEN BASKET MKT"], [`2026-${m}-25`, -40, "GREEN BASKET MKT"]);
  const s = stmt("7730", "2026-01-01", "2026-04-30", tx);
  const items = buildInsights([s], { today: "2026-05-02" }).items.filter((x) => x.kind === "price");
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "GLIMMER TV went up: $15.99 → $17.99 (+12.5%)"); assert.deepEqual(items[0].doc_ids, [s.id]);
  assert.match(items[0].detail, /The charge on Cedar Ridge Credit Union …7730 was \$15\.99 each time before; since 2026-04-09 it is \$17\.99/);
  // bills and their payments tell the same story once
  const paying = stmt("4821", "2026-01-01", "2026-04-30", [["2026-01-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-02-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-03-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-04-12", -69.99, "FERNWAY FIBER AUTOPAY"]]);
  assert.equal(buildInsights([...bills, paying], { today: "2026-04-20" }).items.filter((x) => x.kind === "price").length, 1);
  // a drop is worth knowing, not worth an alert
  const cheaper = [["2026-01-01", 80], ["2026-02-01", 80], ["2026-03-01", 80], ["2026-04-01", 60]].map(([d, t]) => doc("payable", "Lakeside Gym", d, t, { paid: true }));
  assert.equal(kinds(cheaper, "2026-04-20").price.level, "info");
});

test("related: a bill shows the transaction that paid it; a statement shows the documents its rows paid", () => {
  const bill = doc("payable", "Fernway Fiber", "2026-03-01", 65, { due: "2026-03-15" });
  const receipt = doc("receipt", "Green Basket Market", "2026-03-07", 63.85);
  const s = stmt("4821", "2026-03-01", "2026-03-31", [["2026-03-12", -65, "FERNWAY FIBER AUTOPAY"], ["2026-03-09", -63.85, "GREEN BASKET MKT"]]);
  const metas = [bill, receipt, s];
  const b = relatedTo(bill.id, metas);
  assert.deepEqual([b.payment.date, b.payment.amount, b.payment.by, b.payment.statement.id, b.paid_flag], ["2026-03-12", 65, "payee", s.id, false]);
  const st = relatedTo(s.id, metas);
  assert.deepEqual(st.paid_documents.map((x) => [x.date, x.document.id]), [["2026-03-09", receipt.id], ["2026-03-12", bill.id]]);
  assert.equal(relatedTo(receipt.id, metas).paid_documents.length, 0);
});
