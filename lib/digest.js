// The digest ("your week in documents") and alerts. Both are built from what the rest of the app already knows: new
// documents, dates coming up, insights, statement money, balances and the numbers the user follows on their board.
//  - buildDigest()  one period (default 7 days ending today), as data
//  - digestText() / digestHtml()  the same, as a message: "full" detail, or "counts" (no names or amounts) for channels
//    the user would rather not send financial details through
//  - buildAlerts()  the urgent subset (overdue bills, things due within days, late documents, review), each with a stable
//    id so the bell can count what is unseen and a push channel only sends what is new
import { createHash } from "node:crypto";
import { buildInsights } from "./insights.js";
import { upcoming, metric } from "./home.js";
import { statementDocs } from "./trends.js";

const round2 = (n) => Math.round(n * 100) / 100;
const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const fromDay = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const monthOf = (iso) => iso.slice(0, 7);
const addMonths = (ym, d) => { const [y, m] = ym.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1 + d, 1)); return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`; };
const docDate = (m) => m.core?.date ?? m.core?.period_end ?? m.created.slice(0, 10);
const idOf = (...parts) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
const plural = (n, w, pl = `${w}s`) => `${n} ${n === 1 ? w : pl}`;
const fieldLabel = (p) => { const last = p.split(".").pop().replace(/_/g, " "); return last.charAt(0).toUpperCase() + last.slice(1); };
export function fmtMoney(v, cur) {
  try { if (cur && cur !== "UNK") return new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(v); } catch { /* not a currency */ }
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
}
const fmtNum = (v) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(v);
const fmtDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const relDay = (d) => (d === 0 ? "today" : d === 1 ? "tomorrow" : d === -1 ? "yesterday" : d > 0 ? `in ${d} days` : `${-d} days ago`);
const nameOf = (m) => m.core?.vendor || m.core?.title || m.filename;
const dayFmt = new Map();
/** The calendar day of an instant in a time zone ("2026-11-04T01:00Z" is still Nov 3 in Chicago). */
export function localDay(iso, tz = "UTC") {
  let f = dayFmt.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); dayFmt.set(tz, f); }
  return f.format(new Date(iso));
}

function mainCurrency(metas) {
  const n = {};
  for (const m of metas) if (m.core?.currency && (m.core.total != null || m.core.kind === "statement")) n[m.core.currency] = (n[m.core.currency] ?? 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * @param metas the user's documents (list metadata with facts)
 * @param opts.days period length ending today; opts.layout the user's home layout (for followed numbers);
 *             opts.seenInsights ids already reported in an earlier digest (the rest are marked new)
 */
export function buildDigest(metas, { today = new Date().toISOString().slice(0, 10), days = 7, dismissed = [], layout = [], seenInsights = null, tz = "UTC" } = {}) {
  const from = fromDay(dayNumber(today) - (days - 1)), to = today;
  const within = (iso) => !!iso && iso >= from && iso <= to;

  // new documents (by the day they were added)
  const added = metas.filter((m) => within(localDay(m.created, tz))).sort((a, b) => b.created.localeCompare(a.created));
  const byType = {};
  for (const m of added) byType[m.schema_name ?? "Document"] = (byType[m.schema_name ?? "Document"] ?? 0) + 1;

  // coming up: overdue bills and anything due in the next two weeks
  const up = upcoming(metas, { days: 14, today });

  // insights, "new" = not in the previous digest
  const seen = seenInsights ? new Set(seenInsights) : null;
  const ins = buildInsights(metas, { today, dismissed });

  // money in the period (main currency)
  const cur = mainCurrency(metas);
  let spend = null, flows = null;
  if (cur) {
    const bought = metas.filter((m) => (m.core?.kind === "receipt" || m.core?.kind === "payable") && m.core.total != null && (m.core.currency ?? "UNK") === cur && within(m.core.date));
    const vend = {};
    for (const m of bought) if (m.core.vendor) vend[m.core.vendor] = (vend[m.core.vendor] ?? 0) + m.core.total;
    spend = { total: round2(bought.reduce((s, m) => s + m.core.total, 0)), count: bought.length, top: Object.entries(vend).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([vendor, total]) => ({ vendor, total: round2(total) })) };
    const seenTx = new Set();
    let inn = 0, out = 0, n = 0;
    for (const s of statementDocs(metas).filter((x) => x.cur === cur)) {
      for (const t of s.meta.facts.statement.txns) {
        if (!within(t.d)) continue;
        const k = `${s.account.key}|${t.d}|${t.a}|${t.p}`;
        if (seenTx.has(k)) continue;
        seenTx.add(k); n++;
        if (t.a < 0) out += -t.a; else inn += t.a;
      }
    }
    flows = n ? { money_in: round2(inn), money_out: round2(out), transactions: n } : null;
  }

  // balances: the latest statement of each account, and the change from the one before
  const accounts = new Map();
  for (const s of statementDocs(metas)) {
    const c = s.meta.core;
    if (c.ending_balance == null || !c.period_end) continue;
    const a = accounts.get(s.account.key) ?? { label: s.account.label, list: [] };
    a.list.push({ date: c.period_end, v: c.ending_balance, cur: s.cur, id: s.meta.id });
    accounts.set(s.account.key, a);
  }
  const balances = [...accounts.values()].map((a) => {
    a.list.sort((x, y) => x.date.localeCompare(y.date));
    const last = a.list[a.list.length - 1], prev = a.list[a.list.length - 2];
    return { account: a.label, balance: last.v, currency: last.cur, as_of: last.date, id: last.id, change: prev ? round2(last.v - prev.v) : null, previous_date: prev?.date ?? null, fresh: within(last.date) || dayNumber(to) - dayNumber(last.date) <= 45 };
  }).sort((x, y) => y.as_of.localeCompare(x.as_of)).slice(0, 8);

  // numbers the user follows on their board
  const keys = Array.from({ length: 12 }, (_, i) => addMonths(monthOf(today), i - 11));
  const typeName = (id) => (id === "*" ? "All types" : metas.find((m) => m.schema_id === id)?.schema_name ?? id);
  const followed = layout.filter((w) => w.type === "metric" && w.options).map((w) => {
    const o = w.options, r = metric(metas, o, { keys, today });
    return { title: w.title || (o.agg === "count" ? `${typeName(o.schema_id)} documents` : `${fieldLabel(o.field ?? "")} · ${typeName(o.schema_id)}`), agg: r.agg, value: r.value, as_of: r.as_of, previous: r.previous, money: r.money, currency: r.currency };
  }).filter((f) => f.value != null);

  const review = metas.filter((m) => m.needs_review && !m.reviewed);
  return {
    period: { from, to, days }, today, generated: new Date().toISOString(), currency: cur,
    added: { count: added.length, by_type: Object.entries(byType).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      items: added.slice(0, 12).map((m) => ({ id: m.id, name: nameOf(m), type: m.schema_name, date: docDate(m), headline: m.summary?.headline ?? null })) },
    coming_up: { items: up.items.filter((x) => x.days >= -60), overdue: up.overdue, soon: up.soon },
    insights: { items: ins.items.map((x) => ({ ...x, new: seen ? !seen.has(x.id) : false })), ids: ins.items.map((x) => x.id) },
    spend, flows, balances, followed,
    review: { count: review.length, items: review.slice(0, 5).map((m) => ({ id: m.id, name: m.filename })) },
  };
}

// ------------------------------------------------------------------ as a message
const upLabel = (x) => (x.kind === "payment" ? "payment due" : x.kind === "task" ? x.label : fieldLabel(x.field).toLowerCase());
const upLine = (x) => `${x.payment ? `payment found on your statement of ${x.payment.date}` : x.days < 0 && x.kind === "payment" ? `OVERDUE ${plural(-x.days, "day")}` : relDay(x.days)}: ${x.name} — ${upLabel(x)}${x.total != null ? ` ${fmtMoney(x.total, x.currency)}` : ""} (${x.date})`;
const periodLabel = (d) => (d.period.days === 1 ? fmtDay(d.period.to) : `${fmtDay(d.period.from)} – ${fmtDay(d.period.to)}`);

/** Plain text (push channels, the email's text part). detail: "full" | "counts" (no names, no amounts). */
export function digestText(d, { detail = "full", appUrl = null } = {}) {
  const title = `Dogear: ${d.period.days === 1 ? "your day" : d.period.days === 7 ? "your week" : `last ${d.period.days} days`} (${periodLabel(d)})`;
  const L = [];
  const newInsights = d.insights.items.filter((x) => x.new).length;
  if (detail === "counts") {
    L.push(`• ${plural(d.added.count, "new document")}`);
    L.push(`• ${plural(d.coming_up.soon, "date")} coming up in the next 2 weeks${d.coming_up.overdue ? ` (${d.coming_up.overdue} overdue)` : ""}`);
    L.push(`• ${plural(d.insights.items.length, "insight")}${newInsights ? ` (${newInsights} new)` : ""}`);
    if (d.review.count) L.push(`• ${plural(d.review.count, "document needs", "documents need")} review`);
    L.push("", `Open the app for the details${appUrl ? `: ${appUrl}` : "."}`);
    return { title, text: L.join("\n") };
  }
  L.push(`New documents: ${d.added.count}${d.added.by_type.length ? ` (${d.added.by_type.map((t) => `${t.count} ${t.name.toLowerCase()}`).join(", ")})` : ""}`);
  for (const a of d.added.items.slice(0, 8)) L.push(`• ${a.name}${a.headline ? ` — ${a.headline}` : ` — ${a.type}`} (${a.date})`);
  if (d.coming_up.items.length) {
    L.push("", "Coming up:");
    for (const x of d.coming_up.items.slice(0, 10)) L.push(`• ${upLine(x)}`);
  }
  const worth = d.insights.items.filter((x) => x.level !== "info" || x.new).slice(0, 8);
  if (worth.length) {
    L.push("", "Worth a look:");
    for (const x of worth) L.push(`• ${x.level === "critical" ? "[!] " : ""}${x.title}${x.new ? " (new)" : ""}`);
  }
  if (d.spend?.count || d.flows) {
    L.push("", `Money${d.currency && d.currency !== "UNK" ? ` (${d.currency})` : ""}:`);
    if (d.spend?.count) L.push(`• Spent ${fmtMoney(d.spend.total, d.currency)} on ${plural(d.spend.count, "receipt or bill", "receipts and bills")}${d.spend.top.length ? ` (most at ${d.spend.top.map((t) => t.vendor).join(", ")})` : ""}`);
    if (d.flows) L.push(`• Statements: ${fmtMoney(d.flows.money_in, d.currency)} in, ${fmtMoney(d.flows.money_out, d.currency)} out (${plural(d.flows.transactions, "transaction")})`);
  }
  const bal = d.balances.filter((b) => b.fresh);
  if (bal.length) {
    L.push("", "Balances:");
    for (const b of bal) L.push(`• ${b.account}: ${fmtMoney(b.balance, b.currency)} on ${b.as_of}${b.change != null ? ` (${b.change >= 0 ? "▲" : "▼"} ${fmtMoney(Math.abs(b.change), b.currency)} since ${b.previous_date})` : ""}`);
  }
  if (d.followed.length) {
    L.push("", "Numbers you follow:");
    for (const f of d.followed) L.push(`• ${f.title}: ${f.money ? fmtMoney(f.value, f.currency) : fmtNum(f.value)}${f.as_of ? ` (${f.as_of})` : ""}`);
  }
  if (d.review.count) L.push("", `Needs review: ${plural(d.review.count, "document")}`);
  if (appUrl) L.push("", appUrl);
  return { title, text: L.join("\n") };
}

const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A self-contained HTML page (email body, or a file to keep). Same content as digestText. */
export function digestHtml(d, { detail = "full", appUrl = null } = {}) {
  const { title, text } = digestText(d, { detail, appUrl });
  const blocks = text.split("\n\n").map((b) => {
    const lines = b.split("\n");
    const head = lines[0].startsWith("•") ? null : lines.shift();
    const items = lines.filter((l) => l.startsWith("•")).map((l) => `<li>${escHtml(l.slice(2))}</li>`).join("");
    return `${head ? `<h2 style="font-size:15px;margin:18px 0 6px">${escHtml(head)}</h2>` : ""}${items ? `<ul style="margin:0;padding-left:20px;line-height:1.5">${items}</ul>` : ""}`;
  }).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escHtml(title)}</title></head>`
    + `<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#0b0b0b;background:#f9f9f7;margin:0;padding:24px">`
    + `<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e1e0d9;border-radius:10px;padding:20px 24px">`
    + `<h1 style="font-size:19px;margin:0 0 4px">${escHtml(title)}</h1><div style="color:#52514e;font-size:13px">Built from your documents ${escHtml(d.today)}. AI summaries are marked as such in the app; check important details against the originals.</div>`
    + blocks + `</div></body></html>`;
}

// ------------------------------------------------------------------ alerts
/** The urgent subset, each with a stable id. levels: critical | warning | info */
export function buildAlerts(metas, { today = new Date().toISOString().slice(0, 10), dismissed = [] } = {}) {
  const out = [];
  for (const x of buildInsights(metas, { today, dismissed }).items) {
    if (x.level === "info") continue;
    out.push({ id: x.id, level: x.level, kind: x.kind, title: x.title, detail: x.detail, doc_ids: x.doc_ids, date: x.date });
  }
  for (const x of upcoming(metas, { days: 7, today }).items) {
    if (x.days < 0) continue; // overdue bills are covered by the "overdue" insight above
    out.push({ id: idOf("due", x.id, x.field, x.date), level: x.days <= 2 ? "warning" : "info", kind: "due", title: `${x.name}: ${upLabel(x)} ${relDay(x.days)}`,
      detail: `${x.date}${x.total != null ? ` · ${fmtMoney(x.total, x.currency)}` : ""} · ${x.schema_name ?? ""}`.replace(/ · $/, ""), doc_ids: [x.id], date: x.date });
  }
  for (const m of metas) {
    if (!m.needs_review || m.reviewed) continue;
    out.push({ id: idOf("review", m.id), level: "info", kind: "review", title: `${m.filename} needs review`, detail: (m.review_reasons ?? [])[0] ?? "The system wasn't sure about what it read.", doc_ids: [m.id], date: m.created.slice(0, 10) });
  }
  const rank = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level] || (a.date ?? "").localeCompare(b.date ?? ""));
}

/** Alerts as a push message (only the ones not sent before). */
export function alertsText(items, { detail = "full", appUrl = null } = {}) {
  const title = `Dogear: ${plural(items.length, "new alert")}`;
  if (detail === "counts") return { title, text: `${plural(items.length, "new alert")} (${items.filter((x) => x.level === "critical").length} urgent). Open the app for the details${appUrl ? `: ${appUrl}` : "."}` };
  return { title, text: items.slice(0, 10).map((x) => `• ${x.level === "critical" ? "[!] " : ""}${x.title}`).join("\n") + (items.length > 10 ? `\n…and ${items.length - 10} more` : "") + (appUrl ? `\n\n${appUrl}` : "") };
}
