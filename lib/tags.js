// Tags: free-form labels a user puts on documents ("Checking", "Meridian Bank …1234", "Taxes 2026") so dashboards and
// trends can be narrowed to a slice of the library. Stored on each result as `tags: string[]`, compared case-insensitively.
import { HttpError } from "./schemas.js";

export const MAX_TAGS = 20;
const MAX_LEN = 40;

const clean = (t) => String(t ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f,]/g, " ").replace(/\s+/g, " ").trim();
export const tagKey = (t) => clean(t).toLowerCase();

/** Validate and tidy a list of tags (trim, collapse spaces, de-duplicate ignoring case, keep first spelling). */
export function normalizeTags(list) {
  if (!Array.isArray(list)) throw new HttpError(400, "tags must be an array of strings");
  const out = [], seen = new Set();
  for (const raw of list) {
    if (typeof raw !== "string") throw new HttpError(400, "tags must be an array of strings");
    const t = clean(raw);
    if (!t) continue;
    if (t.length > MAX_LEN) throw new HttpError(400, `A tag can be at most ${MAX_LEN} characters ("${t.slice(0, 20)}…")`);
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  if (out.length > MAX_TAGS) throw new HttpError(400, `At most ${MAX_TAGS} tags per document`);
  return out;
}

/** "a, b ,c" (query string) -> ["a","b","c"] */
export const parseTagParam = (s) => (s ? String(s).split(",").map(clean).filter(Boolean).slice(0, 50) : []);

/** Does a record carry the wanted tags? match "any" (default) = at least one; "all" = every one. No wanted tags = everything. */
export function matchesTags(rec, wanted, match = "any") {
  if (!wanted?.length) return true;
  const have = new Set((rec.tags ?? []).map(tagKey));
  return match === "all" ? wanted.every((t) => have.has(tagKey(t))) : wanted.some((t) => have.has(tagKey(t)));
}

/** Every tag in use, with how many documents carry it (most used first). Spelling = the most common one. */
export function tagCounts(metas) {
  const m = new Map();
  for (const r of metas) for (const t of r.tags ?? []) {
    const k = tagKey(t), e = m.get(k) ?? { names: {}, count: 0 };
    e.names[t] = (e.names[t] ?? 0) + 1; e.count++;
    m.set(k, e);
  }
  return [...m.values()].map((e) => ({ tag: Object.entries(e.names).sort((a, b) => b[1] - a[1])[0][0], count: e.count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/**
 * Tags worth offering for a document, from what was read off it: the account for a statement (institution + last four
 * digits, exactly what separates two bank accounts), otherwise the vendor, plus the year. Already-applied tags are left out.
 * Existing tags that match a suggestion ignoring case are offered in their existing spelling so the library stays tidy.
 */
export function suggestTags(rec, existing = []) {
  const c = rec.core, out = [];
  if (c?.vendor) {
    const vendor = c.vendor.replace(/,?\s+(inc|llc|ltd|corp|co|n\.?a)\.?$/i, "").trim().slice(0, 30);
    const last4 = rec.facts?.statement?.last4 ?? (typeof rec.data?.account_last_four === "string" && /^\d{4}$/.test(rec.data.account_last_four) ? rec.data.account_last_four : null);
    if (c.kind === "statement" && last4) out.push(`${vendor} …${last4}`);
    out.push(vendor);
  }
  const year = (c?.date ?? c?.period_end ?? "").slice(0, 4);
  if (/^\d{4}$/.test(year)) out.push(year);
  const have = new Set((rec.tags ?? []).map(tagKey));
  const spelling = new Map(existing.map((t) => [tagKey(t), t]));
  const seen = new Set();
  return out.map((t) => spelling.get(tagKey(t)) ?? t)
    .filter((t) => { const k = tagKey(t); if (!k || have.has(k) || seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 4);
}
