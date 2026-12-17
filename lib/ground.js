// Finds where each extracted value appears in the source page text, so the UI can highlight it.
// This is verification, not extraction: it never changes the data. A value that cannot be found is a useful signal
// (it may have been misread or invented), but a value that IS found is only "present on the page", not "proven correct".
//
// Strategies: numbers match numerically against whitespace-delimited tokens ("$1,240.50" == 1240.5); dates match a set
// of regexes for common written formats; short IDs match whole tokens; longer text matches on a letters-and-digits-only
// stream so punctuation and line breaks don't matter. Matches already claimed by another field are skipped, and array
// items are resolved before scalars so that e.g. a single line item doesn't steal the "total" occurrence.

const norm = (s) => s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const MONTHS = ["jan(?:uary)?", "feb(?:ruary)?", "mar(?:ch)?", "apr(?:il)?", "may", "jun(?:e)?", "jul(?:y)?", "aug(?:ust)?", "sep(?:t(?:ember)?)?", "oct(?:ober)?", "nov(?:ember)?", "dec(?:ember)?"];
function dateRegexes(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const M = `0?${mo}`, D = `0?${d}`, Y = `(?:${y}|${String(y).slice(2)})`, sep = "[\\/.\\-]", ord = `${D}(?:st|nd|rd|th)?`;
  return [
    new RegExp(`(?<!\\d)${M}${sep}${D}${sep}${Y}(?!\\d)`),
    new RegExp(`(?<!\\d)${D}${sep}${M}${sep}${Y}(?!\\d)`),
    new RegExp(`(?<!\\d)${y}${sep}${M}${sep}${D}(?!\\d)`),
    new RegExp(`(?<![a-z])${MONTHS[mo - 1]}\\.?\\s+${ord},?\\s+${y}(?!\\d)`, "i"),
    new RegExp(`(?<!\\d)${ord}\\s+(?:of\\s+)?${MONTHS[mo - 1]}\\.?,?\\s+${y}(?!\\d)`, "i"),
  ];
}

const moneyKey = (t) => {
  const m = /^[(\-−–+]?(?:[$€£¥]|[A-Z]{3})?\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*[)%]?[.,;:]?$/.exec(t);
  return m ? m[1].replace(/,/g, "") : null;
};

/** Per-page search structures, built lazily. */
function indexPage(page) {
  let raw = "", alnum = "";
  const rawSpans = [], alnumSpans = [], tokens = [];
  page.items.forEach((it, i) => {
    rawSpans.push({ i, start: raw.length, end: raw.length + it.s.length });
    raw += it.s + " ";
    const nrm = norm(it.s);
    if (nrm) { alnumSpans.push({ i, start: alnum.length, end: alnum.length + nrm.length }); alnum += nrm; }
    for (const m of it.s.matchAll(/\S+/g)) tokens.push({ id: `${i}:${m.index}`, t: m[0], i, a: m.index, b: m.index + m[0].length });
  });
  return { page, raw, alnum, rawSpans, alnumSpans, tokens, usedTokens: new Set(), usedRaw: [], usedAlnum: [] };
}

function rectOf(ix, spans, s, e) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const sp of spans) {
    if (sp.end <= s || sp.start >= e) continue;
    const it = ix.page.items[sp.i], len = Math.max(1, sp.end - sp.start), w = it.x1 - it.x0;
    const fa = (Math.max(s, sp.start) - sp.start) / len, fb = (Math.min(e, sp.end) - sp.start) / len;
    x0 = Math.min(x0, it.x0 + w * fa); x1 = Math.max(x1, it.x0 + w * fb);
    y0 = Math.min(y0, it.y0); y1 = Math.max(y1, it.y1);
  }
  return x1 > x0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}
const tokenRect = (ix, tk) => {
  const it = ix.page.items[tk.i], len = Math.max(1, it.s.length), w = it.x1 - it.x0;
  return [it.x0 + (w * tk.a) / len, it.y0, (w * (tk.b - tk.a)) / len, it.y1 - it.y0];
};
const overlaps = (ranges, s, e) => ranges.some(([a, b]) => s < b && e > a);

function* occurrences(hay, needle) {
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) yield [at, at + needle.length];
}

function findNumber(ixs, v) {
  const want = Math.abs(v);
  const money = !Number.isInteger(v) || Math.abs(v) >= 100;
  const hits = [];
  ixs.forEach((ix, pi) => {
    for (const tk of ix.tokens) {
      const key = moneyKey(tk.t);
      if (key === null || Number(key) !== want) continue;
      if (!money && !key.includes(".")) continue; // a bare small integer is far more likely a quantity than the amount
      hits.push({ pi, tk });
    }
  });
  const pick = hits.find((h) => !ixs[h.pi].usedTokens.has(h.tk.id)) ?? hits[0];
  if (!pick) return null;
  const ix = ixs[pick.pi];
  ix.usedTokens.add(pick.tk.id);
  return { page: ix.page.n, rect: tokenRect(ix, pick.tk), kind: "number" };
}

function findDate(ixs, iso) {
  const res = dateRegexes(iso);
  if (!res) return null;
  const hits = [];
  ixs.forEach((ix, pi) => {
    for (const re of res) for (const m of ix.raw.matchAll(new RegExp(re.source, re.flags + "g"))) hits.push({ pi, s: m.index, e: m.index + m[0].length });
  });
  hits.sort((a, b) => a.pi - b.pi || a.s - b.s);
  const pick = hits.find((h) => !overlaps(ixs[h.pi].usedRaw, h.s, h.e)) ?? hits[0];
  if (!pick) return null;
  const ix = ixs[pick.pi];
  ix.usedRaw.push([pick.s, pick.e]);
  const rect = rectOf(ix, ix.rawSpans, pick.s, pick.e);
  return rect && { page: ix.page.n, rect, kind: "date" };
}

function findText(ixs, value) {
  const want = norm(value);
  if (want.length < 2) return null;
  const hits = [];
  if (!/\s/.test(value.trim()) && value.length <= 24) {
    ixs.forEach((ix, pi) => { for (const tk of ix.tokens) if (norm(tk.t) === want) hits.push({ pi, tk }); });
    const pick = hits.find((h) => !ixs[h.pi].usedTokens.has(h.tk.id)) ?? hits[0];
    if (pick) {
      const ix = ixs[pick.pi];
      ix.usedTokens.add(pick.tk.id);
      return { page: ix.page.n, rect: tokenRect(ix, pick.tk), kind: "text" };
    }
    if (want.length < 4 || /^\d+$/.test(want)) return null; // too short, or digits that could be part of a larger number
  }
  const spans = [];
  ixs.forEach((ix, pi) => { for (const [s, e] of occurrences(ix.alnum, want)) spans.push({ pi, s, e }); });
  const pick = spans.find((h) => !overlaps(ixs[h.pi].usedAlnum, h.s, h.e)) ?? spans[0];
  if (!pick) return null;
  const ix = ixs[pick.pi];
  ix.usedAlnum.push([pick.s, pick.e]);
  const rect = rectOf(ix, ix.alnumSpans, pick.s, pick.e);
  return rect && { page: ix.page.n, rect, kind: "text" };
}

function leaves(v, path, out, inArray = false) {
  if (v == null || typeof v === "boolean") return;
  if (Array.isArray(v)) return v.forEach((x, i) => leaves(x, `${path}[${i}]`, out, true));
  if (typeof v === "object") {
    for (const [k, x] of Object.entries(v)) if (!(path === "" && k === "document_type")) leaves(x, path ? `${path}.${k}` : k, out, inArray);
    return;
  }
  out.push({ path, value: v, inArray });
}

/**
 * @param data   extracted JSON
 * @param layout output of buildLayout
 * @returns {{status:'ok'|'unavailable', fields:Object, attempted:number, found:number, missing:string[]}}
 */
export function groundData(data, layout) {
  if (!layout?.length || !layout.some((p) => p.items.length)) return { status: "unavailable", fields: {}, attempted: 0, found: 0, missing: [] };
  const ixs = layout.map(indexPage);
  const all = [];
  leaves(data, "", all);
  const fields = {}, missing = [];
  let attempted = 0;
  for (const leaf of [...all.filter((l) => l.inArray), ...all.filter((l) => !l.inArray)].slice(0, 600)) {
    const { path, value } = leaf;
    if (/(^|\.)currency$/.test(path)) continue; // routinely inferred rather than printed
    let hit;
    if (typeof value === "number") hit = findNumber(ixs, value);
    else if (typeof value === "string") {
      const s = value.trim();
      if (s.length < 2 || s.length > 200 || /^[a-z][a-z_]*$/.test(s) || /^\d{1,2}:\d{2}/.test(s)) continue; // enum-ish values, times, essays
      hit = /^\d{4}-\d{2}-\d{2}/.test(s) ? findDate(ixs, s) : findText(ixs, s);
    } else continue;
    if (typeof value === "number" && Number.isInteger(value) && Math.abs(value) < 10 && !hit) continue; // quantities: not worth reporting
    attempted++;
    if (hit) fields[path] = { ...hit, rect: hit.rect.map((n) => Math.round(n * 10000) / 10000) };
    else missing.push(path);
  }
  return { status: "ok", fields, attempted, found: Object.keys(fields).length, missing };
}
