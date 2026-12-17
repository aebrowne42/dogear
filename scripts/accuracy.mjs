// Score stored readings against the answer keys in testdump/ (scripts/make-testdump.mjs). No model call, nothing written.
//
//   node scripts/accuracy.mjs                    every stored document whose file name is in the key
//   node scripts/accuracy.mjs --user alex      only that account's documents
//   node scripts/accuracy.mjs --tag testdump     only documents carrying that tag
//   node scripts/accuracy.mjs --misses           also list every value that is wrong or was not read
//
// Three scores:
//   values        each expected value of each document: right, wrong, or left empty (numbers to the cent, dates exactly,
//                 names ignoring case and punctuation). A value the document's type has no field for is listed apart:
//                 that is a gap in the type, not a misreading.
//   transactions  for each statement, how many of its printed transactions were read (matched on date and amount), and
//                 how many rows were read that aren't printed
//   payments      for each bill the key gives a payment date for, whether lib/reconcile.js found that payment
// A document read more than once is scored on its newest reading.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const showMisses = args.includes("--misses"), onlyUser = opt("--user"), onlyTag = opt("--tag");
const keyDir = new URL(`../${opt("--key") ?? "testdump"}/`, import.meta.url);

const { RESULTS_DIR, USERS_FILE } = await import("../lib/paths.js");
const { statementShape, moneyRows, moneyTable } = await import("../lib/roles.js");
const { deriveFacts } = await import("../lib/trends.js");
const { reconcile } = await import("../lib/reconcile.js");

function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = []; let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ",") { cells.push(cur); cur = ""; } else cur += c;
    }
    cells.push(cur); rows.push(cells);
  }
  return rows.slice(1);
}
let values, txns;
try {
  values = parseCsv(await readFile(new URL("expected-values.csv", keyDir), "utf8"));
  txns = parseCsv(await readFile(new URL("expected-transactions.csv", keyDir), "utf8"));
} catch { console.error(`No answer keys in ${fileURLToPath(keyDir)}: build them with  node scripts/make-testdump.mjs`); process.exit(1); }

// ---- the stored documents, newest reading of each file name
let owner = null;
if (onlyUser) {
  const users = JSON.parse(await readFile(USERS_FILE, "utf8")).users ?? [];
  owner = users.find((u) => u.username === onlyUser.toLowerCase())?.id;
  if (!owner) { console.error(`No account named "${onlyUser}"`); process.exit(1); }
}
const dir = fileURLToPath(RESULTS_DIR), byName = new Map();
for (const f of (await readdir(dir)).filter((x) => x.endsWith(".json"))) {
  let rec;
  try { rec = JSON.parse(await readFile(`${dir}/${f}`, "utf8")); } catch { continue; }
  if (!rec.data || (owner && rec.owner !== owner) || (onlyTag && !(rec.tags ?? []).some((t) => t.toLowerCase() === onlyTag.toLowerCase()))) continue;
  const prev = byName.get(rec.filename);
  if (!prev || rec.created > prev.created) byName.set(rec.filename, rec);
}

// ---- where a key's field is on a document: the dashboard mapping first, then a field of that name anywhere
const CORE = { issuer: "vendor", merchant_name: "vendor", institution_name: "vendor", employer: "vendor", total: "total", invoice_date: "date", bill_date: "date",
  transaction_date: "date", pay_date: "date", due_date: "due_date", invoice_number: "number", period_start: "period_start", period_end: "period_end", ending_balance: "ending_balance", currency: "currency" };
const ALSO = { tax: ["tax_amount", "tax", "sales_tax", "taxes"], tip: ["tip_amount", "tip"], card_last_four: ["last_four", "card_last_four"], account_last_four: ["account_last_four", "account_number_last_four", "last_four"],
  starting_balance: ["starting_balance", "opening_balance", "beginning_balance", "previous_balance"], shipping: ["shipping_amount", "shipping"], account_number: ["account_number", "number"], recipient: ["recipient", "bill_to_name", "customer_name"], name: ["name", "full_name", "candidate_name"] };
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
/** A field of one of these names anywhere on the document: its value (null when it is there but empty), or NO_FIELD. */
const NO_FIELD = Symbol("no such field");
function find(data, names) {
  let hit = NO_FIELD;
  const walk = (v, depth) => {
    if (v == null || typeof v !== "object" || depth > 5) return;
    for (const [k, x] of Object.entries(v)) {
      if (hit !== NO_FIELD && hit != null) return;
      if (names.includes(k.toLowerCase()) && (x == null || typeof x !== "object" || typeof x.name === "string")) hit = x != null && typeof x === "object" ? x.name : x ?? null;
      else if (x && typeof x === "object" && !Array.isArray(x)) walk(x, depth + 1);
    }
  };
  walk(data, 0);
  return hit;
}
function actual(rec, field) {
  if (field === "line_items") { const t = moneyTable(rec.data); const rows = t ? rec.data[t.key] : rec.data.line_items; return Array.isArray(rows) ? rows.length : NO_FIELD; }
  if (CORE[field] && rec.core?.[CORE[field]] != null) return rec.core[CORE[field]];
  return find(rec.data, ALSO[field] ?? [field]);
}
function same(expected, got) {
  if (got == null || got === "") return null; // not read
  if (/^-?\d+(\.\d+)?$/.test(expected)) { const n = typeof got === "number" ? got : Number(String(got).replace(/[^0-9.-]/g, "")); return Number.isFinite(n) && Math.abs(n - Number(expected)) < 0.005; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(expected)) return String(got).slice(0, 10) === expected;
  const a = squash(expected), b = squash(got);
  return a === b || (b.length >= 4 && a.includes(b)) || (a.length >= 4 && b.includes(a));
}

// ---- values
const SKIP = new Set(["paid_on"]); // what happened later, not something printed on the document (scored under "payments")
const byType = new Map(), misses = [], noField = [], scored = new Set(), absent = new Set();
for (const [file, type, field, expected] of values) {
  const rec = byName.get(file.split("/").pop());
  if (!rec) { absent.add(file); continue; }
  scored.add(file);
  if (SKIP.has(field)) continue;
  const got = actual(rec, field);
  const t = byType.get(type) ?? { right: 0, wrong: 0, unread: 0, nofield: 0 };
  byType.set(type, t);
  // the type it was read as has no field for this value: a gap in the type, not a misreading, so it isn't counted against the model
  if (got === NO_FIELD) { t.nofield++; noField.push(`  ${file.split("/").pop()}  ${field} (read as ${rec.schema_name ?? rec.schema_id})`); continue; }
  const ok = same(expected, got);
  if (ok === true) t.right++; else if (ok === null) t.unread++; else t.wrong++;
  if (ok !== true) misses.push(`  ${file.split("/").pop()}  ${field}: expected ${expected}, ${ok === null ? "left empty" : `read ${JSON.stringify(got)}`}`);
}
if (!scored.size) { console.log(`None of the ${new Set(values.map((v) => v[0])).size} documents in the key are in the library${onlyUser || onlyTag ? " for that account or tag" : ""}. Upload testdump/11-… to 18-… first.`); process.exit(0); }
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");
console.log(`Values: ${scored.size} of ${scored.size + absent.size} documents in the key are in the library\n`);
console.log("  type".padEnd(34) + "right".padStart(7) + "wrong".padStart(7) + "empty".padStart(7) + "accuracy".padStart(10) + "   no field for it");
let R = 0, W = 0, U = 0, N = 0;
const line = (name, t) => console.log(`  ${name}`.padEnd(34) + String(t.right).padStart(7) + String(t.wrong).padStart(7) + String(t.unread).padStart(7) + pct(t.right, t.right + t.wrong + t.unread).padStart(10) + (t.nofield ? `   ${t.nofield}` : ""));
for (const [type, t] of [...byType].sort()) { R += t.right; W += t.wrong; U += t.unread; N += t.nofield; line(type, t); }
line("all", { right: R, wrong: W, unread: U, nofield: N });
if (N) console.log(`\n  "no field for it": ${N} values the key expects that the type the document was read as has no field for\n  (a document read as Generic, or a type of your own without that field). Not counted as misread.`);

// ---- transactions on statements
const acct = (a) => a.match(/(\d{4})\s*$/)?.[1];
let expRows = 0, readRows = 0, matched = 0, statements = 0;
const stmtLines = [];
for (const rec of byName.values()) {
  const shape = rec.core?.kind === "statement" || rec.schema_id === "statement" ? statementShape(rec.data) : null;
  const file = values.find((v) => v[0].split("/").pop() === rec.filename && v[1] === "statement");
  if (!shape || !file) continue;
  const want = Object.fromEntries(values.filter((v) => v[0] === file[0]).map((v) => [v[2], v[3]]));
  const expected = txns.filter(([a, d]) => acct(a) === want.account_last_four && d >= want.period_start && d <= want.period_end);
  const pool = new Map();
  for (const [, d, , amt] of expected) { const k = `${d}|${Math.round(Math.abs(Number(amt)) * 100)}`; pool.set(k, (pool.get(k) ?? 0) + 1); }
  const rows = moneyRows(rec.data, shape.table).filter((r) => r.amount != null && !r.restated);
  let m = 0;
  for (const r of rows) { const k = `${String(r.date).slice(0, 10)}|${Math.round(Math.abs(r.amount) * 100)}`; if (pool.get(k) > 0) { pool.set(k, pool.get(k) - 1); m++; } }
  statements++; expRows += expected.length; readRows += rows.length; matched += m;
  if (m < expected.length || rows.length > m) stmtLines.push(`  ${rec.filename}: ${m} of ${expected.length} printed rows read${rows.length > m ? `, ${rows.length - m} read rows not printed (or misread)` : ""}`);
}
if (statements) {
  console.log(`\nTransactions: ${statements} statements, ${matched} of ${expRows} printed rows read (${pct(matched, expRows)}); ${readRows - matched} read rows that aren't printed as read`);
  if (showMisses) for (const l of stmtLines) console.log(l);
}

// ---- payments found (bills the key gives a payment date for)
const metas = [...byName.values()].map((r) => ({ ...r, facts: deriveFacts(r) }));
const rc = reconcile(metas);
let due = 0, foundRight = 0, foundWrong = 0;
for (const [file, , field, expected] of values) {
  if (field !== "paid_on") continue;
  const rec = byName.get(file.split("/").pop()), day = /^\d{4}-\d{2}-\d{2}/.exec(expected)?.[0];
  if (!rec) continue;
  const hit = rc.byDoc[rec.id];
  if (!day) { if (hit) { foundWrong++; misses.push(`  ${rec.filename}  payment: the key says ${expected}, but a payment on ${hit.date} was matched`); } continue; }
  due++;
  if (hit?.date === day) foundRight++;
  else { if (hit) foundWrong++; misses.push(`  ${rec.filename}  payment: paid on ${day}, ${hit ? `matched to ${hit.date}` : "not found (is the statement for that month in the library?)"}`); }
}
if (due) console.log(`\nPayments: ${foundRight} of ${due} bills matched to the payment the key gives${foundWrong ? `; ${foundWrong} matched to something else` : ""}`);

if (showMisses) {
  if (misses.length) { console.log("\nWrong, left empty, or not matched:"); for (const l of misses) console.log(l); }
  if (noField.length) { console.log("\nNo field for it in the type:"); for (const l of noField) console.log(l); }
} else if (misses.length || noField.length) console.log(`\n${misses.length} values wrong, empty or unmatched; --misses lists them.`);
