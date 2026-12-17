// Which field plays which part on a money document, worked out from the field names (and, for the direction of a
// transaction, from its values). The checks (lib/checks.js) and the statement trends (lib/trends.js) used to know only
// the built-in types' field names, so a type someone made themselves ("Bank statement", with `transactions` and
// `running_balance`) got neither. With this they work for any type whose kind is "statement", "payable" or "receipt".
//
// Everything here reads data that is already extracted; nothing is guessed about values, only about which field is which.
// A document whose fields can't be recognised simply gets no shape (null), and so no checks: never a false alarm.

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

const AMOUNT = [/^(amount|amt|transaction_amount|net_amount)$/i, /_amount$/i, /^(value|total)$/i];
const OUT = /^(debit|debits|withdrawal|withdrawals|money_out|paid_out|charge|charges)(_amount)?$/i;
const IN = /^(credit|credits|deposit|deposits|money_in|paid_in)(_amount)?$/i;
const DATE = [/^(date|transaction_date|trans_date|posted_date|posting_date|post_date|value_date)$/i, /date$/i];
const DESC = [/^(description|desc|memo|details|narrative|payee|merchant|particulars|transaction|name)$/i, /description|memo|payee|merchant/i];
const BALANCE = [/^(balance|running_balance)$/i, /balance/i];
const DIRECTION = /^(category|type|direction|dr_cr|cr_dr|credit_debit|debit_credit|transaction_type|kind)$/i;
const START = /^(starting|opening|beginning|previous|prior|start|initial)_balance$|^balance_(brought_)?forward$/i;
const END = /^(ending|closing|new|end|final|current)_balance$/i;
const TOTAL_IN = /^total_(deposits|credits)(_and_.*)?$|^(deposits|credits)_total$/i;
const TOTAL_OUT = /^total_(withdrawals|debits)(_and_.*)?$|^(withdrawals|debits)_total$/i;
/** A row that restates a balance ("Opening balance", "Closing balance") rather than moving money. */
export const BALANCE_ROW = /^\s*(opening|closing|beginning|ending|starting|previous|new)\s+balance\b/i;

/** "credit" (money in) / "debit" (money out) from the many ways a statement or a model writes it, else null. */
export function direction(v) {
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  if (/^(credit|cr|deposit|in|money in|incoming)$/.test(t)) return "credit";
  if (/^(debit|dr|withdrawal|out|money out|outgoing|charge)$/.test(t)) return "debit";
  return null;
}

const pick = (keys, patterns, ok = () => true) => {
  for (const re of patterns) { const k = keys.find((x) => re.test(x) && ok(x)); if (k) return k; }
  return null;
};

/** The keys seen on the first rows of a table, with what kind of values each holds. */
function columnsOf(rows) {
  const cols = new Map(); // key -> {num, str, values:Set}
  for (const r of rows.slice(0, 60)) {
    if (!isObj(r)) continue;
    for (const [k, v] of Object.entries(r)) {
      const c = cols.get(k) ?? { num: 0, str: 0, values: new Set() };
      if (finite(v) !== null) c.num++;
      else if (typeof v === "string" && v.trim()) { c.str++; if (c.values.size < 12) c.values.add(v.trim().toLowerCase()); }
      cols.set(k, c);
    }
  }
  return cols;
}

/**
 * The table of money rows in a document: the top-level list of rows that has an amount (or separate money-in and
 * money-out columns) and a date or a description. With several, the one with a running balance, then the longest.
 * @returns {{key, amount, out, in, date, desc, balance, category}|null}  field names inside the rows (null = none)
 */
export function moneyTable(data) {
  if (!isObj(data)) return null;
  let best = null;
  for (const [key, rows] of Object.entries(data)) {
    if (!Array.isArray(rows) || !rows.length || !rows.some(isObj)) continue;
    const cols = columnsOf(rows), keys = [...cols.keys()];
    const numeric = (k) => cols.get(k).num > 0, text = (k) => cols.get(k).str > 0;
    const balance = pick(keys, BALANCE, numeric);
    const amount = pick(keys, AMOUNT, (k) => numeric(k) && k !== balance && !/balance/i.test(k));
    const out = keys.find((k) => OUT.test(k) && numeric(k)) ?? null, inn = keys.find((k) => IN.test(k) && numeric(k)) ?? null;
    if (!amount && !(out && inn)) continue;
    const date = pick(keys, DATE, text), desc = pick(keys, DESC, text);
    if (!date && !desc) continue;
    // a column that says credit / debit on every row it is filled in (a spending category like "groceries" is not that)
    const category = keys.find((k) => DIRECTION.test(k) && cols.get(k).str > 0 && [...cols.get(k).values].every((v) => direction(v))) ?? null;
    const cand = { key, amount: amount ?? null, out: amount ? null : out, in: amount ? null : inn, date, desc, balance, category, rows: rows.length };
    if (!best || Number(!!cand.balance) - Number(!!best.balance) > 0 || (!!cand.balance === !!best.balance && cand.rows > best.rows)) best = cand;
  }
  if (!best) return null;
  const { rows: _n, ...shape } = best;
  return shape;
}

/**
 * The rows of a money table in one form: {i, date, desc, amount, dir, balance, restated}.
 * `amount` is as printed (from the money-in / money-out columns: in positive, out negative); `dir` is "credit" / "debit"
 * when the row says so, else null; `restated`: a balance line, not money moving.
 */
export function moneyRows(data, shape) {
  const out = [];
  (Array.isArray(data?.[shape.key]) ? data[shape.key] : []).forEach((r, i) => {
    if (!isObj(r)) return;
    let amount, dir = shape.category ? direction(r[shape.category]) : null;
    if (shape.amount) amount = finite(r[shape.amount]);
    else {
      const o = finite(r[shape.out]), n = finite(r[shape.in]);
      amount = o && !n ? -Math.abs(o) : n && !o ? Math.abs(n) : o == null && n == null ? null : (n ?? 0) - (o ?? 0);
      if (amount != null && amount !== 0) dir = amount < 0 ? "debit" : "credit";
    }
    const desc = shape.desc && typeof r[shape.desc] === "string" ? r[shape.desc] : "";
    out.push({ i, date: shape.date && typeof r[shape.date] === "string" ? r[shape.date] : null, desc, amount, dir, balance: shape.balance ? finite(r[shape.balance]) : null, restated: BALANCE_ROW.test(desc) });
  });
  return out;
}

/** Signed effect of a row on the money (in positive, out negative), or null when its direction can't be told. */
export function signedAmount(row, signsMeanSomething) {
  if (row.amount == null) return null;
  if (row.dir === "debit") return -Math.abs(row.amount);
  if (row.dir === "credit") return Math.abs(row.amount);
  return signsMeanSomething || row.amount < 0 ? row.amount : null;
}

const topNumber = (data, re) => { for (const [k, v] of Object.entries(data)) if (re.test(k) && finite(v) !== null) return { key: k, value: v }; return null; };

/**
 * A statement's parts: its transaction table, opening and closing balance, printed totals and account.
 * `endPath`, `periodPaths`: where the type says its ending balance and period are (its `core` map), used before
 * guessing from names.
 */
export function statementShape(data, { endPath = null, periodPaths = {} } = {}) {
  if (!isObj(data)) return null;
  const table = moneyTable(data);
  if (!table) return null;
  const atPath = endPath && !endPath.includes(".") && finite(data[endPath]) !== null ? { key: endPath, value: data[endPath] } : null;
  const day = (re, path) => {
    const v = path && !path.includes(".") ? data[path] : (Object.entries(data).find(([k, x]) => re.test(k) && typeof x === "string") ?? [])[1];
    return typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
  };
  const last4 = Object.entries(data).find(([k, v]) => /last_?(four|4)/i.test(k) && typeof v === "string" && /^\d{4}$/.test(v.trim()));
  const name = Object.entries(data).find(([k, v]) => /^account_(name|type)$/i.test(k) && typeof v === "string" && v.trim());
  return {
    table, start: topNumber(data, START), end: atPath ?? topNumber(data, END),
    total_in: topNumber(data, TOTAL_IN), total_out: topNumber(data, TOTAL_OUT),
    period_start: day(/(period|statement|cycle)_?(start|begin|from)|^(start|from)_date$/i, periodPaths.start),
    period_end: day(/(period|statement|cycle)_?(end|to|through)|^(end|to|closing)_date$/i, periodPaths.end),
    last4: last4 ? last4[1].trim() : null, name: name ? name[1].trim() : null,
  };
}

/** The same question asked of a schema instead of a document: the name of its money table (for reading it in windows). */
export function moneyTableInSchema(schema) {
  const type = (n) => (Array.isArray(n?.type) ? n.type.find((t) => t !== "null") : n?.type);
  for (const [key, node] of Object.entries(schema?.properties ?? {})) {
    if (type(node) !== "array" || type(node.items) !== "object") continue;
    const props = node.items.properties ?? {}, keys = Object.keys(props);
    const numeric = (k) => ["number", "integer"].includes(type(props[k])), text = (k) => type(props[k]) === "string";
    const amount = pick(keys, AMOUNT, (k) => numeric(k) && !/balance/i.test(k)) ?? (keys.some((k) => OUT.test(k) && numeric(k)) && keys.some((k) => IN.test(k) && numeric(k)) ? "both" : null);
    if (amount && (pick(keys, DATE, text) || pick(keys, DESC, text))) return key;
  }
  return null;
}
