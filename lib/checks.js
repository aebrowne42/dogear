import { statementShape, moneyRows, moneyTable, signedAmount } from "./roles.js";

// Arithmetic sanity checks for money documents. They return warnings (the model may have misread a digit, or the
// document may genuinely not add up) and are what lets a user trust a figure without opening the source.
const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const close = (a, b) => Math.abs(a - b) <= Math.max(0.02, Math.abs(b) * 0.002);
const fmt = (x) => x.toFixed(2);

function invoice(d) {
  const w = [];
  const t = d.totals ?? {};
  const sub = n(t.subtotal), total = n(t.total_amount), tax = n(t.tax_amount);
  const items = (d.line_items ?? []).map((i) => n(i?.amount));
  if (sub !== null && items.length && items.every((x) => x !== null)) {
    const sum = items.reduce((a, b) => a + b, 0);
    if (!close(sum, sub)) w.push({ path: "totals.subtotal", message: `line items add up to ${fmt(sum)} but the subtotal is ${fmt(sub)}` });
  }
  if (sub !== null && total !== null && tax !== null) {
    const expect = sub + tax + (n(t.shipping_amount) ?? 0) - (n(t.discount_amount) ?? 0);
    if (!close(expect, total)) w.push({ path: "totals.total_amount", message: `subtotal + tax + shipping - discount = ${fmt(expect)} but the total is ${fmt(total)}` });
  }
  for (const i of d.line_items ?? []) {
    const q = n(i?.quantity), u = n(i?.unit_price), a = n(i?.amount);
    if (q !== null && u !== null && a !== null && !close(q * u, a)) {
      w.push({ path: "line_items", message: `"${i.description ?? "item"}": ${q} x ${fmt(u)} = ${fmt(q * u)}, but the amount is ${fmt(a)}` });
    }
  }
  return w;
}

function receipt(d) {
  const t = d.totals ?? {};
  const sub = n(t.subtotal), tax = n(t.tax_amount), total = n(t.total_amount);
  if (sub !== null && tax !== null && total !== null) {
    const expect = sub + tax + (n(t.tip_amount) ?? 0);
    if (!close(expect, total)) return [{ path: "totals.total_amount", message: `subtotal + tax + tip = ${fmt(expect)} but the total is ${fmt(total)}` }];
  }
  return [];
}

const cents = (a, b) => Math.abs(a - b) <= 0.011; // balances are exact: a relative tolerance would hide a missing small transaction

/**
 * Checks on a statement of any type (the built-in one, or a type someone made: see lib/roles.js for how its fields
 * are recognised). A model asked for 150 rows in one go sometimes drops a stretch of the month and everything else
 * still looks valid; the statement's own balances are what gives that away.
 *
 *  1. Running balance. Each row's balance must follow from the row before it and its own amount. Only neighbouring rows
 *     that both carry a balance are compared. Rows may run oldest-first or newest-first, and the balance may be money
 *     held (a deposit raises it) or money owed (a card: a purchase raises it): the reading that fits best is used.
 *  2. Opening to closing. The opening balance plus every row must give the closing balance. This is what catches rows
 *     dropped at the very start or end, and any dropped row on statements that print no running balance.
 *  3. Printed totals ("total deposits"), when the statement has no opening balance to do (2) with.
 *
 * Nothing is said when the statement doesn't print what a check needs.
 */
function statement(d, def) {
  const shape = statementShape(d, { endPath: def?.core?.ending_balance, periodPaths: { start: def?.core?.period_start, end: def?.core?.period_end } });
  if (!shape) return [];
  const rows = moneyRows(d, shape.table), key = shape.table.key;
  const moving = rows.filter((r) => !r.restated && r.amount != null);
  if (!moving.length) return [];
  const signsMean = moving.some((r) => r.amount < 0); // negatives are printed, so a bare positive is money in
  const eff = (r) => signedAmount(r, signsMean);
  const w = [];
  const at = (r) => `${r.desc || "a row"}${r.date ? ` (${r.date})` : ""}`;

  // 1. the chain of running balances, under each way of reading it
  const chain = rows.filter((r) => r.restated ? r.balance != null : r.amount != null);
  const breaksFor = (sign, newestFirst) => {
    const out = [];
    for (let k = 1; k < chain.length; k++) {
      const [older, newer] = newestFirst ? [chain[k], chain[k - 1]] : [chain[k - 1], chain[k]];
      if (older.balance == null || newer.balance == null || newer.restated) continue;
      const s = eff(newer);
      const ok = s != null ? cents(older.balance + sign * s, newer.balance) : cents(older.balance + newer.amount, newer.balance) || cents(older.balance - newer.amount, newer.balance);
      if (!ok) out.push(chain[k]);
    }
    return out;
  };
  const pairs = chain.filter((r, k) => k && r.balance != null && chain[k - 1].balance != null).length;
  let sign = 0, newestFirst = false, breaks = [];
  if (pairs) {
    const tries = [[1, false], [-1, false], [1, true], [-1, true]].map(([sg, nf]) => ({ sg, nf, b: breaksFor(sg, nf) }));
    const best = tries.reduce((a, t) => (t.b.length < a.b.length ? t : a));
    breaks = best.b; newestFirst = best.nf;
    // which way the balance moves is only known when one reading clearly fits better than its opposite
    const opposite = tries.find((t) => t.nf === best.nf && t.sg === -best.sg);
    if (opposite.b.length > best.b.length) sign = best.sg;
    if (breaks.length) {
      const more = breaks.length > 1 ? `; ${breaks.length} places like this in total` : "";
      w.push({ path: `${key}[${breaks[0].i}]`, missing: true,
        message: `The running balance does not follow from the ${newestFirst ? "next" : "previous"} row at "${at(breaks[0])}": transactions may be missing ${newestFirst ? "after" : "before"} it${more}` });
    }
  }

  // 2. opening balance + rows = closing balance
  const known = moving.every((r) => eff(r) != null);
  const net = known ? moving.reduce((a, r) => a + eff(r), 0) : null;
  const ordered = newestFirst ? [...moving].reverse() : moving;
  if (known && shape.start && shape.end) {
    const S = shape.start.value, E = shape.end.value;
    // the direction a row states can disagree with the sign it is printed with (a card payment printed "-172.02" and
    // labelled like the purchases): a statement that ties out either way is not reported
    const nets = signsMean ? [net, moving.reduce((a, r) => a + r.amount, 0)] : [net];
    const signs = sign ? [sign] : [1, -1];
    if (!nets.some((x) => signs.some((sg) => cents(S + sg * x, E)))) {
      const sg = sign || (Math.abs(E - (S + net)) <= Math.abs(E - (S - net)) ? 1 : -1);
      const first = ordered[0], last = ordered[ordered.length - 1];
      const whole = !breaks.length && moving.length > 1 && moving.every((r) => r.balance != null); // every row checked against its neighbour
      const from = whole ? first.balance - sg * eff(first) : null, to = whole ? last.balance : null;
      const startOff = whole && !cents(from, S), endOff = whole && !cents(to, E);
      const days = (a, b) => (a && b ? (Date.parse(b) - Date.parse(a)) / 86400000 : 0);
      const dated = moving.map((r) => r.date).filter((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}/.test(x)).sort();
      const uncovered = dated.length > 0 && (days(shape.period_start, dated[0]) > 10 || days(dated[dated.length - 1], shape.period_end) > 10); // a stretch of the period with no rows at all
      if (whole && startOff && endOff && !uncovered) {
        // The rows are complete in themselves but run between other balances than the ones on the statement: typically
        // a statement for several accounts, whose opening and closing balances are for all of them. Said, not flagged.
        w.push({ path: shape.end.key, soft: true,
          message: `The rows run from a balance of ${fmt(from)} to ${fmt(to)}, but the statement's opening and closing balances are ${fmt(S)} and ${fmt(E)}. That is usual when a statement covers more than one account; the rows themselves follow on from each other` });
      } else if (!breaks.length || whole) {
        const where = startOff && !endOff ? " at the start of the statement" : endOff && !startOff ? " at the end of the statement" : "";
        w.push({ path: endOff && !startOff ? shape.end.key : shape.start.key, missing: true,
          message: `The rows add up to ${fmt(sg * net)}, but the balance goes from ${fmt(S)} to ${fmt(E)} (a change of ${fmt(E - S)}): ${fmt(Math.abs(E - (S + sg * net)))} is not accounted for. Transactions may be missing${where}, or an amount was misread` });
      } // else: the break already reported in the running balance explains it
    }
  } else if (known && !breaks.length) {
    // 3. no opening balance to tie out with: the statement's own totals, when it prints them
    const sum = (dirn) => moving.filter((r) => (dirn > 0 ? eff(r) > 0 : eff(r) < 0)).reduce((a, r) => a + Math.abs(eff(r)), 0);
    for (const [tot, dirn, word] of [[shape.total_in, 1, "money in"], [shape.total_out, -1, "money out"]]) {
      if (tot && !cents(sum(dirn), Math.abs(tot.value))) {
        w.push({ path: tot.key, missing: true, message: `The rows of ${word} add up to ${fmt(sum(dirn))}, but the statement's own total is ${fmt(Math.abs(tot.value))}: transactions may be missing, or an amount was misread` });
      }
    }
  }
  return w;
}

/** Bills and receipts of a type someone made: line amounts against the subtotal, and quantity x price against each amount. */
function lines(d) {
  const t = moneyTable(d);
  if (!t?.amount) return [];
  const w = [], rows = d[t.key].filter((r) => r && typeof r === "object");
  const sub = n(d.subtotal ?? d.sub_total ?? d.totals?.subtotal), subPath = d.subtotal != null ? "subtotal" : d.sub_total != null ? "sub_total" : "totals.subtotal";
  const amounts = rows.map((r) => n(r[t.amount]));
  if (sub !== null && amounts.length && amounts.every((x) => x !== null)) {
    const sum = amounts.reduce((a, b) => a + b, 0);
    if (!close(sum, sub)) w.push({ path: subPath, message: `the rows add up to ${fmt(sum)} but the subtotal is ${fmt(sub)}` });
  }
  for (const r of rows) {
    const q = n(r.quantity ?? r.qty), u = n(r.unit_price ?? r.price ?? r.rate), a = n(r[t.amount]);
    if (q !== null && u !== null && a !== null && !close(q * u, a)) {
      w.push({ path: t.key, message: `"${(t.desc && r[t.desc]) || "item"}": ${q} x ${fmt(u)} = ${fmt(q * u)}, but the amount is ${fmt(a)}` });
    }
  }
  return w;
}

/**
 * The checks for a document type. Built-in invoices and receipts keep their own; anything whose kind is a statement,
 * a bill or a receipt gets the checks that go by field roles. `def` is the type's definition (an id alone also works
 * for the built-in types).
 */
export function runChecks(def, data) {
  const id = typeof def === "string" ? def : def?.id, kind = typeof def === "string" ? null : def?.core?.kind;
  if (!data || typeof data !== "object") return [];
  if (id === "invoice") return invoice(data);
  if (id === "receipt") return receipt(data);
  if (id === "statement" || kind === "statement") return statement(data, typeof def === "string" ? null : def);
  if (kind === "payable" || kind === "receipt") return lines(data);
  return [];
}
