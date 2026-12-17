// Long documents, read in parts. One request that carries a whole long document fails in more than one way: the provider
// refuses it (too many or too large images, more text than the model's window), the answer is cut off at the model's
// output limit, or a small local model quietly skips stretches. So a long scan is read a few pages at a time and a long
// text a stretch at a time, every part into the same schema, and the answers are put together here.
//
// This file only splits and merges; lib/extract.js makes the calls.
import { baseType, isMapNode } from "./schemas.js";

/**
 * Cut text into pieces of at most `max` characters, at the last page break, blank line, line end or space that fits (a
 * piece is never less than half full because of that). Joined, the pieces are the text again.
 */
export function splitText(text, max) {
  const out = [];
  let at = 0;
  while (text.length - at > max) {
    const piece = text.slice(at, at + max);
    const end = ["\f", "\n\n", "\n", " "].map((s) => { const i = piece.lastIndexOf(s); return i < 0 ? -1 : i + s.length; }).find((i) => i >= max / 2) ?? max;
    out.push(text.slice(at, at + end));
    at += end;
  }
  if (at < text.length || !out.length) out.push(text.slice(at));
  return out;
}

/** Page ranges [{from, to}] (both included) of at most `size` pages. */
export function pageRanges(from, to, size) {
  const out = [];
  for (let p = from; p <= to; p += size) out.push({ from: p, to: Math.min(to, p + size - 1) });
  return out;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const empty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.every(empty)) || (isObj(v) && !Object.values(v).some((x) => !empty(x)));
// Printed once the document is over: of several values the last one counts ("balance carried forward" and page subtotals
// come earlier). Everything else (who, when, which number) is at the start, so there the first one counts.
const AT_THE_END = /(^|_)(total|subtotal|ending|closing|new_balance|amount_due|balance_due|grand)(_|$)|(^|_)tax(_amount)?$/i;
const PROSE = /^(summary|overview|abstract|notes?)$/i; // written about the pages of one part: all of them are needed
const PROSE_MAX = 1500;

/**
 * One document from the readings of its parts (in page order). Lists are joined in order; groups are merged field by
 * field; a single value is taken from the first part that has it, or the last for totals and closing balances.
 * Rows are never dropped for looking alike (two equal purchases on one day are two purchases); only lists of plain words
 * and of things without a number in them (people, topics) lose exact repeats, since every part names them again.
 * @param opts.last      paths (e.g. the dashboard's total) where the last value counts, whatever the field is called
 * @param opts.onDiffer  called with (path, values, kept) when parts give different single values
 */
export function mergeParts(schema, parts, { last = [], onDiffer = () => {} } = {}) {
  const lastPaths = new Set(last.filter(Boolean));
  const merge = (node, values, path, key) => {
    const given = values.filter((v) => !empty(v));
    const t = baseType(node);
    // a part without any rows is often answered with one blank row (seen from a small model): not a row of the document
    if (!given.length) return t === "array" ? [] : values.find((v) => v !== undefined) ?? null;
    if (t === "array" && given.every(Array.isArray)) {
      const rows = given.flat().filter((x) => !empty(x));
      if (given.length === 1 || hasNumber(node.items)) return rows;
      const seen = new Set();
      return rows.filter((x) => { const s = JSON.stringify(x); if (seen.has(s)) return false; seen.add(s); return true; });
    }
    if (given.length === 1 && t !== "object") return given[0];
    if (isMapNode(node) && given.every(isObj)) {
      const out = {};
      for (const m of given) for (const [k, v] of Object.entries(m)) {
        let name = k;
        while (name in out && JSON.stringify(out[name]) !== JSON.stringify(v)) name += "_"; // one label, two values: keep both
        out[name] = v;
      }
      return out;
    }
    if (t === "object" && given.every(isObj)) {
      const keys = [...new Set([...Object.keys(node.properties ?? {}), ...given.flatMap((g) => Object.keys(g))])];
      return Object.fromEntries(keys.map((k) => [k, merge(node.properties?.[k] ?? {}, given.map((g) => g[k]), path ? `${path}.${k}` : k, k)]));
    }
    const different = [...new Set(given.map((v) => (typeof v === "string" ? v.trim() : v)))];
    if (PROSE.test(key) && different.every((v) => typeof v === "string")) return joinProse(different);
    const kept = lastPaths.has(path) || (t !== "string" && AT_THE_END.test(key)) ? given.at(-1) : given[0];
    if (different.length > 1) onDiffer(path, different, kept);
    return kept;
  };
  return merge(schema, parts, "", "");
}

function joinProse(list) {
  let out = "";
  for (const s of list) { if (out && out.length + s.length + 1 > PROSE_MAX) break; out += (out ? " " : "") + s; }
  return out;
}
/** Does one entry of this list hold a number (a row of amounts, quantities)? */
function hasNumber(node) {
  if (!node) return false;
  const t = baseType(node);
  if (t === "number" || t === "integer") return true;
  if (t === "array") return true; // a row given as a list of cells
  if (isMapNode(node)) return hasNumber(node.additionalProperties);
  return Object.values(node.properties ?? {}).some(hasNumber);
}
