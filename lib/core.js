// Core + extensions: every document type keeps its own rich schema, and a `core` map in the schema definition says
// where the common fields live, so dashboards can aggregate across types without knowing any of them.
//   "core": { "kind": "payable", "vendor": "issuer.name", "date": "dates.issue_date", "total": "totals.total_amount", ... }

export const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const date = (v) => {
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(v.trim()) : null;
  return m ? m[1] : null;
};
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const currency = (v) => (typeof v === "string" && /^[A-Za-z]{3}$/.test(v.trim()) ? v.trim().toUpperCase() : null);

/** Normalised common fields for one extraction, or null if the schema doesn't declare a core map. */
export function computeCore(def, data) {
  const m = def.core;
  if (!m) return null;
  const at = (k) => (m[k] ? getPath(data, m[k]) : undefined);
  return {
    kind: m.kind ?? "document",
    title: str(at("title")),
    vendor: str(at("vendor")),
    number: str(at("number")),
    date: date(at("date")),
    due_date: date(at("due_date")),
    period_start: date(at("period_start")),
    period_end: date(at("period_end")),
    total: num(at("total")),
    ending_balance: num(at("ending_balance")),
    currency: currency(at("currency")),
  };
}
