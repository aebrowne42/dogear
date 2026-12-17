// Money documents of any type: which field is which (lib/roles.js), the statement checks (lib/checks.js) and the facts
// trends are built from (lib/trends.js), for the built-in types and for types people make themselves.
import test from "node:test";
import assert from "node:assert/strict";
import { moneyTable, moneyRows, statementShape, moneyTableInSchema, direction } from "../lib/roles.js";
import { runChecks } from "../lib/checks.js";
import { deriveFacts } from "../lib/trends.js";
import { reviewReasons } from "../lib/extract.js";

// A statement type as a person made it: other names than the built-in one for every part.
const BANK = { id: "bank-statement", core: { kind: "statement", vendor: "bank_name", ending_balance: "ending_balance", period_end: "statement_period_end" } };
const r2 = (x) => Math.round(x * 100) / 100;
/** rows: [date, description, signed amount]; balances run on from `open`. */
function bank(rows, { open = 1000, close, extra = {} } = {}) {
  let bal = open;
  const transactions = rows.map(([transaction_date, description, amount]) => ({ transaction_date, description, category: amount < 0 ? "Debit" : "Credit", amount, running_balance: (bal = r2(bal + amount)) }));
  return { bank_name: "Cedar Ridge Credit Union", account_number_last_four: "4821", statement_period_start: "2026-03-01", statement_period_end: "2026-03-31",
    opening_balance: open, ending_balance: close ?? bal, transactions, account_summary: [{ account_name: "Checking", start_balance: open, end_balance: bal }], ...extra };
}
const MARCH = [["2026-03-01", "Payroll", 2000], ["2026-03-02", "Rent", -1200], ["2026-03-09", "Groceries", -85.4], ["2026-03-15", "Fernway Fiber autopay", -65], ["2026-03-28", "Refund", 12.25], ["2026-03-30", "Fuel", -41.1]];
const missing = (w) => w.filter((x) => x.missing);

test("roles: the money table and its columns are recognised by name, in a built-in and in a hand-made type", () => {
  assert.deepEqual(moneyTable(bank(MARCH)), { key: "transactions", amount: "amount", out: null, in: null, date: "transaction_date", desc: "description", balance: "running_balance", category: "category" });
  const s = statementShape(bank(MARCH), { endPath: "ending_balance" });
  assert.deepEqual([s.start.key, s.end.key, s.last4, s.period_start, s.period_end], ["opening_balance", "ending_balance", "4821", "2026-03-01", "2026-03-31"]);
  const builtin = statementShape({ starting_balance: 5, ending_balance: 7, account_last_four: "7788", account_name: "Checking", line_items: [{ date: "2026-01-02", description: "x", category: "credit", amount: 2, balance: 7 }] });
  assert.deepEqual([builtin.table.key, builtin.table.balance, builtin.start.value, builtin.end.value, builtin.name], ["line_items", "balance", 5, 7, "Checking"]);
  // separate money-out and money-in columns; a "category" that is a spending category is not a direction
  const two = { entries: [{ date: "2026-01-02", memo: "Coffee", category: "Dining", withdrawal: 4.5, deposit: null, balance: 95.5 }, { date: "2026-01-03", memo: "Pay", category: "Income", withdrawal: null, deposit: 100, balance: 195.5 }] };
  const t = moneyTable(two);
  assert.deepEqual([t.amount, t.out, t.in, t.category, t.desc], [null, "withdrawal", "deposit", null, "memo"]);
  assert.deepEqual(moneyRows(two, t).map((r) => [r.amount, r.dir]), [[-4.5, "debit"], [100, "credit"]]);
  // not money tables: no amount, or nothing to say what a row is
  assert.equal(moneyTable({ account_summary: [{ account_name: "Checking", start_balance: 1, end_balance: 2 }] }), null);
  assert.equal(moneyTable({ results: [{ place: 1, total_kg: 400 }] }), null);
  assert.equal(statementShape({ readings: [{ pm10: 4 }] }), null);
  assert.deepEqual(["Credit", " DR ", "deposit", "Groceries", null].map(direction), ["credit", "debit", "credit", null, null]);
  assert.equal(moneyTableInSchema({ properties: { summary: { type: "array", items: { type: "object", properties: { account_name: { type: "string" }, end_balance: { type: "number" } } } },
    transactions: { type: "array", items: { type: "object", properties: { transaction_date: { type: ["string", "null"] }, amount: { type: "number" }, running_balance: { type: "number" } } } } } }), "transactions");
});

test("a hand-made statement type gets the checks: complete ties out; a dropped row is found in the middle, at the start and at the end", () => {
  assert.deepEqual(runChecks(BANK, bank(MARCH)), []);
  const final = bank(MARCH).ending_balance;

  const mid = bank(MARCH); mid.transactions.splice(2, 1);
  const w1 = runChecks(BANK, mid);
  assert.equal(w1.length, 1, "the gap in the running balance explains it: said once");
  assert.equal(w1[0].path, "transactions[2]"); assert.match(w1[0].message, /"Fernway Fiber autopay \(2026-03-15\)": transactions may be missing before it/);

  const start = bank(MARCH); start.transactions.shift(); // every remaining row still follows the one before it
  const w2 = runChecks(BANK, start);
  assert.equal(missing(w2).length, 1); assert.equal(w2[0].path, "opening_balance");
  assert.match(w2[0].message, /2000\.00 is not accounted for\. Transactions may be missing at the start of the statement/);

  const end = bank(MARCH); end.transactions.pop();
  const w3 = runChecks(BANK, end);
  assert.equal(w3[0].path, "ending_balance"); assert.match(w3[0].message, /41\.10 is not accounted for\. Transactions may be missing at the end of the statement/);
  assert.equal(final, 1620.75);
  assert.match(reviewReasons({}, { errors: [] }, w3).join(" "), /Transactions may be missing/);
});

test("balances are compared to the cent: a small missing row on a large balance is not rounded away", () => {
  const big = bank([["2026-03-01", "Deposit", 500], ["2026-03-02", "Coffee", -4.5], ["2026-03-03", "Transfer", -100]], { open: 48250.1 });
  assert.deepEqual(runChecks(BANK, big), []);
  big.transactions.splice(1, 1);
  assert.equal(missing(runChecks(BANK, big)).length, 1, "4.50 against 48,000 used to be inside the tolerance");
});

test("statements without running balances: the opening and closing balance still catch a dropped row", () => {
  const flat = bank(MARCH); for (const t of flat.transactions) t.running_balance = null;
  assert.deepEqual(runChecks(BANK, flat), []);
  flat.transactions.splice(3, 1);
  const w = runChecks(BANK, flat);
  assert.equal(w.length, 1); assert.equal(w[0].missing, true);
  assert.match(w[0].message, /The rows add up to 685\.75, but the balance goes from 1000\.00 to 1620\.75 \(a change of 620\.75\): 65\.00 is not accounted for/);
  // no opening balance either: the statement's own totals, when it prints them
  const totals = bank(MARCH, { extra: { total_deposits: 2012.25, total_withdrawals: 1391.5 } }); totals.opening_balance = null;
  assert.deepEqual(runChecks(BANK, totals), []);
  totals.transactions.splice(2, 1);
  for (const t of totals.transactions) t.running_balance = null;
  assert.match(runChecks(BANK, totals)[0].message, /rows of money out add up to 1306\.10, but the statement's own total is 1391\.50/);
  // amounts printed without signs and no direction given: nothing can be added up, so nothing is claimed
  const unsigned = bank(MARCH); for (const t of unsigned.transactions) { t.amount = Math.abs(t.amount); t.category = null; t.running_balance = null; }
  unsigned.transactions.pop();
  assert.deepEqual(runChecks(BANK, unsigned), []);
});

test("statements that are right in other ways are left alone: cards, newest-first, several accounts, a mislabelled row", () => {
  // a card: purchases raise what is owed, a payment lowers it
  const card = { opening_balance: 172.02, ending_balance: 144.91, transactions: [
    { transaction_date: "2026-03-05", description: "Grocer", category: "debit", amount: 60.4, running_balance: 232.42 },
    { transaction_date: "2026-03-09", description: "Payment received", category: "credit", amount: 172.02, running_balance: 60.4 },
    { transaction_date: "2026-03-20", description: "Fuel", category: "debit", amount: 84.51, running_balance: 144.91 }] };
  assert.deepEqual(runChecks(BANK, card), []);
  card.transactions.splice(1, 1);
  assert.equal(missing(runChecks(BANK, card)).length, 1, "and a card statement that lost a row is still caught");
  // a card read with every row labelled alike, the payment told apart only by its printed minus sign
  const labelled = { starting_balance: 172.02, ending_balance: 144.91, line_items: [
    { description: "Grocer", category: "debit", amount: 60.4 }, { description: "Fuel", category: "debit", amount: 84.51 }, { description: "Payment", category: "debit", amount: -172.02 }] };
  assert.deepEqual(runChecks("statement", labelled), []);
  // newest first, as bank exports often are
  const newest = bank(MARCH); newest.transactions.reverse();
  assert.deepEqual(runChecks(BANK, newest), []);
  newest.transactions.splice(2, 1);
  assert.match(runChecks(BANK, newest)[0].message, /does not follow from the next row .* transactions may be missing after it/);
  // one statement for two accounts: its opening and closing balances are for both, the rows for one. Said, not flagged.
  const joint = bank(MARCH); joint.opening_balance += 233.03; joint.ending_balance += 1.14;
  const w = runChecks(BANK, joint);
  assert.deepEqual(w.map((x) => [x.soft, x.missing]), [[true, undefined]]);
  assert.match(w[0].message, /rows run from a balance of 1000\.00 to 1620\.75, but the statement's opening and closing balances are 1233\.03 and 1621\.89/);
  assert.deepEqual(reviewReasons({}, { errors: [] }, w), [], "not a reason for review");
  // ...unless a stretch of the period has no rows at all: then rows are missing at both ends
  const both = bank(MARCH.slice(3, 5), { open: 1714.6 }); both.opening_balance = 1000; both.ending_balance = 1620.75;
  assert.equal(missing(runChecks(BANK, both)).length, 1);
  // an "Opening balance" line among the rows is not a transaction
  const restated = bank(MARCH); restated.transactions.unshift({ transaction_date: "2026-03-01", description: "Opening balance", category: null, amount: 1000, running_balance: 1000 });
  assert.deepEqual(runChecks(BANK, restated), []);
});

test("facts: a hand-made statement type feeds the statement trends like the built-in one", () => {
  const rec = { schema_id: "bank-statement", core: { kind: "statement", vendor: "Cedar Ridge Credit Union", period_end: "2026-03-31", ending_balance: 620.75 }, data: bank(MARCH) };
  const f = deriveFacts(rec).statement;
  assert.equal(f.last4, "4821");
  assert.deepEqual(f.txns.map((t) => [t.d, t.a, t.p]).slice(0, 3), [["2026-03-01", 2000, "Payroll"], ["2026-03-02", -1200, "Rent"], ["2026-03-09", -85.4, "Groceries"]]);
  // unsigned amounts with a capitalised Credit / Debit column, as one bank prints them
  const unsigned = structuredClone(rec); for (const t of unsigned.data.transactions) t.amount = Math.abs(t.amount);
  assert.deepEqual(deriveFacts(unsigned).statement.txns.map((t) => t.a), [2000, -1200, -85.4, -65, 12.25, -41.1]);
  // a document that only calls itself a statement, with no table of money rows: no statement facts, nothing breaks
  assert.equal(deriveFacts({ schema_id: "meter-report", core: { kind: "statement" }, data: { reading: 4 } }).statement, undefined);
  // a hand-made receipt type: its rows' amounts and categories
  const receipt = deriveFacts({ schema_id: "till-slip", core: { kind: "receipt" }, data: { items: [{ name: "Milk", amount: 2.1, category: "Dairy" }, { name: "Bag", amount: 0.1, category: null }] } });
  assert.deepEqual(receipt.receipt.items, [{ c: "dairy", a: 2.1 }, { c: null, a: 0.1 }]);
});

test("bills and receipts of a hand-made type: rows against the subtotal, quantity x price against each amount", () => {
  const BILL = { id: "invoice-schema", core: { kind: "payable", total: "total_amount" } };
  const ok = { vendor_name: "Kestrel", subtotal: 150, total_amount: 162, line_items: [{ description: "Widget", quantity: 2, unit_price: 50, amount: 100 }, { description: "Fitting", quantity: 1, unit_price: 50, amount: 50 }] };
  assert.deepEqual(runChecks(BILL, ok), []);
  const bad = structuredClone(ok); bad.line_items[0].amount = 110;
  assert.deepEqual(runChecks(BILL, bad).map((w) => w.path), ["subtotal", "line_items"]);
  assert.deepEqual(runChecks(BILL, { total_amount: 5, charge_lines: [{ description: "Base", amount: 5 }] }), [], "no subtotal printed: nothing to compare");
  assert.deepEqual(runChecks({ id: "letter", core: { kind: "document" } }, ok), [], "other kinds have no arithmetic");
});
