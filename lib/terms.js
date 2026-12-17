// Search terms: how text becomes the words that are matched (lib/retrieve.js ranks with them, lib/textindex.js indexes
// them). Words are lower-cased, accents dropped, common words ignored, and endings trimmed lightly ("renewals",
// "renewed" -> "renew"), so a question doesn't have to use a document's exact wording.
const STOP = new Set(("a an and are as at be been being but by can could did do does doing for from had has have having he her hers him his how i if in " +
  "into is it its itself me my no nor not of off on once only or other our ours out over own same she should so some such than that the their theirs them " +
  "then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours " +
  "about above after again against all am any because before below between both down during each few further here more most just also any s t can't don't " +
  "tell show give find list please document documents doc docs say says said").split(" "));
const undouble = (w) => (/([b-df-hj-np-tv-z])\1$/.test(w) && !/(ll|ss|zz)$/.test(w) ? w.slice(0, -1) : w);
/** A light English stemmer: plural and verb endings only, so related forms meet without mangling names. */
export function stem(w) {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("sses")) return w.slice(0, -2);
  if (w.endsWith("ing") && w.length > 5) return undouble(w.slice(0, -3));
  if (w.endsWith("ed") && w.length > 4 && !w.endsWith("eed")) return undouble(w.slice(0, -2));
  if (/(ch|sh|x|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}
const WORD = /[\p{L}\p{N}]+(?:[.,'’][\p{L}\p{N}]+)*/gu;
export const fold = (t) => t.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
/** One raw word as a term: "1,296.00" -> "1296", "tenant's" -> "tenant", "U.S." -> "us". */
function term(raw) {
  let t = fold(raw).replace(/[’']s$/, "").replace(/[’']/g, "");
  if (/^\d[\d,]*(\.\d+)?$/.test(t)) t = t.replace(/,/g, "").replace(/\.0+$/, "");
  else t = t.replace(/[.,]/g, "");
  return t;
}
/** What a typed search word looks for: [{stem, start}], the word itself or any word starting with it ("agreem" finds "agreement"). Empty for a word too common to be indexed. */
export function wordTerms(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(WORD)) { const t = term(m[0]); if (t && !STOP.has(t)) out.push({ stem: stem(t), start: t }); }
  return out;
}
const hits = (t, want) => want.some((w) => stem(t) === w.stem || t.startsWith(w.start));
/** Where words that a search (wordTerms) finds occur in a text, as [start, end) ranges. */
export function markWords(text, want) {
  return [...String(text ?? "").matchAll(WORD)].filter((m) => hits(term(m[0]), want)).map((m) => [m.index, m.index + m[0].length]);
}
/** Search terms of a text, in order (stop words dropped). */
export function tokenize(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(WORD)) {
    const t = term(m[0]);
    if (t && !STOP.has(t)) out.push(stem(t));
  }
  return out;
}
/** Where the given terms occur in a text, as [start, end) ranges: for highlighting. */
export function markTerms(text, terms) {
  const want = terms instanceof Set ? terms : new Set(terms);
  const out = [];
  for (const m of String(text ?? "").matchAll(WORD)) {
    const t = term(m[0]);
    if (t && !STOP.has(t) && want.has(stem(t))) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}
export const phrasesOf = (q) => [...String(q).matchAll(/"([^"]{3,})"|“([^”]{3,})”/g)].map((m) => fold(m[1] ?? m[2]).replace(/\s+/g, " ").trim());

