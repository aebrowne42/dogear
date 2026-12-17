// Finding the passages that answer a question, over the text index of lib/doctext.js.
//
// Ranking is BM25 (the classic keyword ranking behind most search engines) over passages, in plain JavaScript: words are
// lower-cased, accents dropped, common words ignored, and endings trimmed lightly ("renewals", "renewed" -> "renew"), so
// a question doesn't have to use a document's exact wording. Words of the document's name, type and sender count a
// little for every passage of it; a "quoted phrase" in the question must appear as written to get its bonus.
//
// Optionally (lib/embed.js), passages are also ranked by meaning with an embedding model, and the two rankings are merged
// with reciprocal rank fusion. Keyword ranking always works on its own.
//
// The passages live in SQLite with a full-text index (lib/textindex.js): a question first takes the few hundred passages
// that share the most with it (FTS5), then ranks those exactly here, with BM25 statistics counted over the documents in
// scope only. Callers pass the user's own result list (lib/store.js listResults), so nobody can search another account's
// documents, and no score depends on what other accounts hold.
import { sql } from "./db.js";
import { syncTexts } from "./textindex.js";
import { matchesTags } from "./tags.js";

import { tokenize, markTerms, phrasesOf, fold, wordTerms, markWords } from "./terms.js";
export { tokenize, stem, markTerms } from "./terms.js";

// ------------------------------------------------------------------ reading the index
function termCounts(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  return tf;
}
const scopeOf = (metas) => JSON.stringify(metas.map((m) => m.id));
const IN_SCOPE = "doc_id IN (SELECT value FROM json_each(?))";
const matchExpr = (terms) => terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
const CANDIDATES = 400; // passages taken from the full-text index for exact ranking

// ------------------------------------------------------------------ filters
const docDate = (m) => m.core?.date ?? m.core?.period_end ?? m.created?.slice(0, 10) ?? null;
/**
 * The documents a question may draw on: by type, tags (any / all), specific ids, and the document's date. `metas` must
 * already be the user's own list.
 */
export function filterDocs(metas, f = {}) {
  const ids = Array.isArray(f.ids) && f.ids.length ? new Set(f.ids) : null;
  return metas.filter((m) => (!ids || ids.has(m.id))
    && (!f.type || m.schema_id === f.type)
    && matchesTags(m, f.tags ?? [], f.match === "all" ? "all" : "any")
    && (!f.from || (docDate(m) ?? "") >= f.from) && (!f.to || (docDate(m) ?? "9999") <= f.to));
}

// ------------------------------------------------------------------ ranking
const K1 = 1.2, B = 0.75;
/**
 * Rank passages for a query. Returns up to `limit` passages (at most `perDoc` from one document, so one long file can't
 * crowd out the rest), each with its document, page, score, and the ranges of matching words. `semantic`: an optional
 * ranked list of {id, i} from embeddings, merged with reciprocal rank fusion.
 */
export async function searchPassages(metas, query, { limit = 8, perDoc = 3, semantic = null, candidates = CANDIDATES } = {}) {
  await syncTexts();
  const qTerms = [...new Set(tokenize(query))];
  const phrases = phrasesOf(query);
  const scope = scopeOf(metas);
  const sums = sql(`SELECT COUNT(*) AS docs, SUM(passages) AS n, SUM(tokens) AS tokens FROM texts WHERE passages > 0 AND id IN (SELECT value FROM json_each(?))`).get(scope);
  const stats = { documents: sums.docs, passages: sums.n ?? 0, terms: qTerms };
  if (!sums.docs || (!qTerms.length && !semantic?.length)) return { results: [], stats };
  const N = stats.passages;
  const avgdl = sums.tokens / N || 1;
  const byId = new Map(metas.map((m) => [m.id, m]));
  // candidates: the passages sharing the most with the question (FTS5's own ranking), then the first passages of
  // documents whose name, type, sender or tags have a question word (those count a little for every passage)
  const cand = new Map(); // "id#i" -> row
  const key = (id, i) => `${id}#${i}`;
  const df = new Map(qTerms.map((t) => [t, 0]));
  if (qTerms.length) {
    const count = sql(`SELECT COUNT(*) AS c FROM passages_fts f JOIN passages p ON p.rowid = f.rowid WHERE passages_fts MATCH ? AND p.${IN_SCOPE}`);
    for (const t of qTerms) df.set(t, count.get(matchExpr([t]), scope).c);
    const want = Math.max(candidates, limit * perDoc * 20);
    for (const r of sql(`SELECT p.doc_id, p.i, p.page, p.len, p.text FROM passages_fts f JOIN passages p ON p.rowid = f.rowid
        WHERE passages_fts MATCH ? AND p.${IN_SCOPE} ORDER BY bm25(passages_fts) LIMIT ?`).all(matchExpr(qTerms), scope, want)) cand.set(key(r.doc_id, r.i), r);
  }
  const idf = new Map(qTerms.map((t) => [t, Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5))]));
  const titles = new Map();
  const titleOf = (m) => { let t = titles.get(m.id); if (!t) { t = new Set(tokenize(`${m.filename} ${m.schema_name ?? ""} ${m.core?.vendor ?? ""} ${(m.tags ?? []).join(" ")}`)); titles.set(m.id, t); } return t; };
  if (qTerms.length) {
    const first = sql(`SELECT doc_id, i, page, len, text FROM passages WHERE doc_id = ? ORDER BY i LIMIT ?`);
    let extra = 0;
    for (const m of metas) {
      if (extra >= limit * 2) break;
      if (!qTerms.some((t) => titleOf(m).has(t))) continue;
      const rows = first.all(m.id, perDoc);
      if (rows.length) extra++;
      for (const r of rows) if (!cand.has(key(r.doc_id, r.i))) cand.set(key(r.doc_id, r.i), r);
    }
  }
  // exact ranking of the candidates, in the order of the user's list (newest first) for equal scores
  const order = new Map(metas.map((m, k) => [m.id, k]));
  const rows = [...cand.values()].filter((r) => byId.has(r.doc_id)).sort((a, b) => order.get(a.doc_id) - order.get(b.doc_id) || a.i - b.i);
  const scored = [];
  for (const r of rows) {
    const m = byId.get(r.doc_id), title = titleOf(m);
    const p = { i: r.i, page: r.page, text: r.text, len: r.len, tf: termCounts(tokenize(r.text)) };
    let s = 0, hits = 0;
    for (const t of qTerms) {
      const f = p.tf.get(t) ?? 0;
      if (f) { s += idf.get(t) * (f * (K1 + 1)) / (f + K1 * (1 - B + B * (p.len / avgdl))); hits++; }
      if (title.has(t)) s += 0.3 * idf.get(t);
    }
    if (!hits && !s) continue;
    if (qTerms.length > 1) s *= 1 + 0.5 * (hits / qTerms.length) ** 2; // passages with more of the question's words first
    if (phrases.length) { const flat = fold(p.text).replace(/\s+/g, " "); for (const ph of phrases) if (flat.includes(ph)) s *= 1.6; }
    scored.push({ m, p, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  let ranked = scored;
  if (semantic?.length) { // reciprocal rank fusion of the keyword and meaning rankings
    const fused = new Map();
    scored.slice(0, 60).forEach((x, r) => fused.set(key(x.m.id, x.p.i), { ...x, rrf: 1 / (60 + r) }));
    const one = sql("SELECT i, page, len, text FROM passages WHERE doc_id = ? AND i = ?");
    semantic.slice(0, 60).forEach((x, r) => {
      const k = key(x.id, x.i), cur = fused.get(k);
      if (cur) cur.rrf += 1 / (60 + r);
      else { const m = byId.get(x.id), p = m && one.get(x.id, x.i); if (p) fused.set(k, { m, p, score: 0, rrf: 1 / (60 + r), semantic: true }); }
    });
    ranked = [...fused.values()].sort((a, b) => b.rrf - a.rrf);
  }
  const perDocCount = new Map(), results = [];
  const want = new Set(qTerms);
  for (const x of ranked) {
    const n = perDocCount.get(x.m.id) ?? 0;
    if (n >= perDoc) continue;
    perDocCount.set(x.m.id, n + 1);
    results.push({
      doc_id: x.m.id, filename: x.m.filename, schema_id: x.m.schema_id, schema_name: x.m.schema_name, date: docDate(x.m),
      passage: x.p.i, page: x.p.page, text: x.p.text, score: Math.round((x.rrf ?? x.score) * 1000) / 1000, marks: markTerms(x.p.text, want),
      ...(x.semantic ? { by_meaning: true } : {}), ...(x.m.no_ai ? { no_ai: true } : {}),
    });
    if (results.length >= limit) break;
  }
  return { results, stats };
}

// ------------------------------------------------------------------ the Library's search box
const wordExpr = (terms) => terms.map((t) => `("${t.stem.replace(/"/g, "")}" OR "${t.start.replace(/"/g, "")}"*)`).join(" AND ");

/**
 * Find documents by plain words, no model: each word (or "quoted phrase") has to be in what is known about the document
 * (`search`: its name, type, tags, summary and the values read from it, see lib/store.js) or anywhere in its text. Returns
 * the matching metas, in the order given, and `snippet(meta)`: for a document found by its text, the place on the page.
 */
export async function findDocuments(metas, query) {
  const q = String(query ?? "").trim().toLowerCase();
  const phrases = phrasesOf(q);
  const parts = [
    ...phrases.map((text) => ({ text, phrase: true })),
    ...q.replace(/"[^"]{3,}"|“[^”]{3,}”/g, " ").replace(/["“”]/g, " ").split(/\s+/).filter(Boolean).map((text) => ({ text })),
  ].slice(0, 12).map((p) => ({ ...p, terms: wordTerms(p.text) }));
  if (!parts.length) return { metas, snippet: () => null };
  await syncTexts();
  const scope = scopeOf(metas);
  for (const p of parts) {
    if (!p.terms.length) continue;
    const expr = wordExpr(p.terms);
    if (!p.phrase) p.docs = new Set(sql(`SELECT DISTINCT p.doc_id FROM passages_fts f JOIN passages p ON p.rowid = f.rowid WHERE passages_fts MATCH ? AND p.${IN_SCOPE}`).all(expr, scope).map((r) => r.doc_id));
    else p.docs = new Set(sql(`SELECT p.doc_id, p.text FROM passages_fts f JOIN passages p ON p.rowid = f.rowid WHERE passages_fts MATCH ? AND p.${IN_SCOPE}`).all(expr, scope)
      .filter((r) => flat(r.text).includes(p.text)).map((r) => r.doc_id));
  }
  // "the", "my": too common to be in the text index, so they don't rule a document out when there are other words to go by
  const telling = parts.some((p) => p.docs);
  // an amount as it is printed ("$1,450.00") is stored with the values as a plain number (1450)
  for (const p of parts) {
    const n = !p.phrase && /^[^\p{L}\p{N}]?(\d[\d,]*(?:\.\d+)?)$/u.exec(p.text)?.[1];
    const plain = n && String(Number(n.replace(/,/g, "")));
    if (plain && plain !== p.text) p.number = new RegExp(`(?<![\\d.,])${plain.replace(".", "\\.")}(?![\\d.]*\\d)`);
  }
  const known = (m, p) => (m.search ?? "").includes(p.text) || !!p.number?.test(m.search ?? "");
  const found = metas.filter((m) => parts.every((p) => known(m, p) || (p.docs ? p.docs.has(m.id) : telling)));
  const snippet = (m) => {
    const inText = parts.filter((p) => p.docs?.has(m.id) && !known(m, p));
    if (!inText.length) return null; // found by what the list already shows or the values read from it
    const { a, b } = sql("SELECT MIN(rowid) AS a, MAX(rowid) AS b FROM passages WHERE doc_id = ?").get(m.id);
    const terms = inText.flatMap((p) => p.terms);
    const rows = sql(`SELECT p.page, p.text FROM passages_fts f JOIN passages p ON p.rowid = f.rowid
      WHERE passages_fts MATCH ? AND f.rowid BETWEEN ? AND ? AND p.doc_id = ? ORDER BY bm25(passages_fts) LIMIT 20`).all(inText.map((p) => `(${wordExpr(p.terms)})`).join(" OR "), a, b, m.id);
    const row = rows.find((r) => inText.every((p) => !p.phrase || flat(r.text).includes(p.text))) ?? rows[0];
    return row ? { page: row.page || null, ...excerpt(row.text, markWords(row.text, terms)) } : null;
  };
  return { metas: found, snippet };
}
const flat = (t) => fold(t).replace(/\s+/g, " ");
/** About 160 characters around the first marked word: {text, marks}. */
function excerpt(text, marks, before = 50, length = 160) {
  let from = Math.max(0, (marks[0]?.[0] ?? 0) - before);
  if (from) { const sp = text.indexOf(" ", from); if (sp >= 0 && sp < (marks[0]?.[0] ?? 0)) from = sp + 1; }
  let to = Math.min(text.length, from + length);
  if (to < text.length) { const sp = text.lastIndexOf(" ", to); if (sp > (marks[0]?.[1] ?? from)) to = sp; }
  const lead = from ? "…" : "";
  return {
    text: `${lead}${text.slice(from, to).replace(/\s/g, " ")}${to < text.length ? "…" : ""}`, // one for one, so the marks still fit
    marks: marks.filter(([a, b]) => a >= from && b <= to).map(([a, b]) => [a - from + lead.length, b - from + lead.length]),
  };
}

/** How many of these documents have a passage sharing a word with the query. */
export async function countMatchingDocs(metas, query) {
  await syncTexts();
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return 0;
  return sql(`SELECT COUNT(DISTINCT p.doc_id) AS c FROM passages_fts f JOIN passages p ON p.rowid = f.rowid WHERE passages_fts MATCH ? AND p.${IN_SCOPE}`).get(matchExpr(terms), scopeOf(metas)).c;
}

/**
 * The documents that match a query best (up to `max`), each with its best passages (up to `perDoc`), best first:
 * [{doc_id, filename, schema_name, date, passages}]. For asking each document (lib/answer.js answerEachDocument).
 */
export async function bestDocuments(metas, query, { max = 20, perDoc = 4, semantic = null } = {}) {
  const pick = await searchPassages(metas, query, { limit: max, perDoc: 1, semantic, candidates: 5000 });
  const ids = pick.results.map((r) => r.doc_id);
  if (!ids.length) return { documents: [], stats: pick.stats };
  const chosen = new Set(ids);
  const within = metas.filter((m) => chosen.has(m.id));
  const all = await searchPassages(within, query, { limit: ids.length * perDoc, perDoc, semantic: semantic?.filter((x) => chosen.has(x.id)) ?? null });
  const by = new Map(ids.map((id) => [id, []]));
  for (const r of all.results) by.get(r.doc_id)?.push(r);
  const documents = ids.map((id) => {
    const ps = by.get(id), first = ps[0] ?? pick.results.find((r) => r.doc_id === id);
    return { doc_id: id, filename: first.filename, schema_id: first.schema_id, schema_name: first.schema_name, date: first.date, passages: ps.length ? ps : [first] };
  });
  return { documents, stats: pick.stats };
}

/** How much of the user's library is indexed (for the Ask page). */
export async function indexStatus(metas) {
  await syncTexts();
  const out = { documents: metas.length, indexed: 0, passages: 0, without_text: 0, no_original: 0 };
  const have = new Map(sql(`SELECT id, passages FROM texts WHERE id IN (SELECT value FROM json_each(?))`).all(scopeOf(metas)).map((r) => [r.id, r.passages]));
  for (const m of metas) {
    if (!have.has(m.id)) { if (!m.source?.mime) out.no_original++; continue; }
    out.indexed++;
    out.passages += have.get(m.id);
    if (!have.get(m.id)) out.without_text++;
  }
  out.missing = out.documents - out.indexed - out.no_original;
  return out;
}
