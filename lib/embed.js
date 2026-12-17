// Optional: ranking passages by meaning, not only by shared words ("pets" finds "animals may not be kept"). Uses an
// embedding model from the account's provider: LM Studio (any embedding model loaded there, e.g. nomic-embed-text) or
// OpenAI (text-embedding-3-small). Anthropic offers no embedding model, so Claude accounts use keyword ranking only.
// Off unless turned on in the Ask page's settings. Vectors are stored in SQLite (lib/db.js), one row per document and
// model with every passage's vector in one blob, tied to the version of the text they were made from, so switching
// back to a model used before doesn't start over. lib/retrieve.js merges both rankings. Vectors read for a search are
// kept in memory up to EMBED_CACHE_MB (default 256); past that they're read from SQLite again.
import { getConnection } from "./connections.js";
import { postJson, OPENAI_BASE, DEFAULT_LOCAL_URL, assertModelAllowed } from "./llm.js";
import { aiAllowed } from "./noai.js";
import { isKeptFromAi } from "./store.js";
import { HttpError } from "./schemas.js";
import { sql } from "./db.js";
import { syncTexts } from "./textindex.js";

export const OPENAI_EMBED_MODEL = "text-embedding-3-small";
const BATCH = 32, TIMEOUT_MS = 120_000;

/** Where this account's embeddings come from, or null when its provider has none. `model` is the chosen one. */
export async function embeddingTarget(user, model) {
  const conn = await getConnection(user.id);
  if (conn?.provider === "anthropic") return null;
  if (conn?.provider === "openai") return { provider: "openai", url: OPENAI_BASE(), key: conn.api_key, model: model || OPENAI_EMBED_MODEL };
  if (conn?.provider === "lmstudio") return model ? { provider: "lmstudio", url: conn.base_url, key: conn.api_key, model } : { provider: "lmstudio", url: conn.base_url, key: conn.api_key, model: null };
  if (!conn && DEFAULT_LOCAL_URL) return { provider: "lmstudio", url: DEFAULT_LOCAL_URL, key: null, model: model || null };
  return null;
}

/** Embedding models an LM Studio server offers (by name), for the settings picker. */
export async function embeddingModels(target) {
  if (!target) return [];
  if (target.provider === "openai") return [OPENAI_EMBED_MODEL, "text-embedding-3-large"];
  try {
    const res = await fetch(`${target.url}/models`, { headers: target.key ? { Authorization: `Bearer ${target.key}` } : {}, signal: AbortSignal.timeout(8000) });
    const ids = ((await res.json()).data ?? []).map((m) => m?.id).filter((id) => typeof id === "string");
    return ids.filter((id) => /embed|bge|e5-|minilm|gte-/i.test(id));
  } catch { return []; }
}

/** Vectors for these texts, in order. */
export async function embedTexts(target, texts) {
  if (!target?.model) throw new HttpError(400, "Choose an embedding model first (Ask › Settings)");
  assertModelAllowed();
  const out = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    let res;
    try {
      res = await postJson(`${target.url}/embeddings`, { model: target.model, input: texts.slice(i, i + BATCH) }, TIMEOUT_MS, target.key ? { Authorization: `Bearer ${target.key}` } : {});
    } catch (e) { throw new HttpError(502, `Cannot reach the embedding model (${e.code || e.message})`); }
    if (res.status < 200 || res.status >= 300) throw new HttpError(502, `The embedding model answered ${res.status}: ${res.text.slice(0, 200)}`);
    let data;
    try { data = JSON.parse(res.text).data; } catch { throw new HttpError(502, "The embedding model sent an unreadable answer"); }
    for (const d of [...data].sort((a, b) => a.index - b.index)) out.push(Float32Array.from(d.embedding));
  }
  return out;
}

const norm = (v) => { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map((x) => x / s); };
/** Documents kept away from AI have no vectors: their text is never sent to an embedding model. */
const scopeOf = (metas) => JSON.stringify(metas.filter(aiAllowed).map((m) => m.id));
/** Drop a document's vectors (it was just marked to be kept away from AI). */
export function forgetVectors(id) { sql("DELETE FROM vectors WHERE doc_id = ?").run(id); }

// vectors read for searching, most recently used last, up to a budget of bytes
const vecCache = new Map(); // `${id}|${model}` -> {sig, n, dims, buf: Float32Array}
let cacheBytes = 0;
const CACHE_BUDGET = (Number(process.env.EMBED_CACHE_MB) || 256) * 2 ** 20;
function cached(id, model, sig) {
  const k = `${id}|${model}`, hit = vecCache.get(k);
  if (hit?.sig === sig) { vecCache.delete(k); vecCache.set(k, hit); return hit; }
  const row = sql("SELECT text_sig, dims, n, vecs FROM vectors WHERE doc_id = ? AND model = ?").get(id, model);
  if (!row || row.text_sig !== sig) return null; // made from older text
  const bytes = row.vecs.byteOffset % 4 ? row.vecs.slice() : row.vecs; // viewed as floats: must start on a 4-byte boundary
  const entry = { sig, n: row.n, dims: row.dims, buf: new Float32Array(bytes.buffer, bytes.byteOffset, row.n * row.dims) };
  if (hit) { cacheBytes -= hit.buf.byteLength; vecCache.delete(k); }
  vecCache.set(k, entry); cacheBytes += entry.buf.byteLength;
  for (const [key, v] of vecCache) { if (cacheBytes <= CACHE_BUDGET || key === k) break; vecCache.delete(key); cacheBytes -= v.buf.byteLength; }
  return entry;
}
/** Documents in scope with text to embed: [{id, sig}]. */
const withText = (metas) => sql(`SELECT id, sig FROM texts WHERE passages > 0 AND id IN (SELECT value FROM json_each(?))`).all(scopeOf(metas));

/** How many of these documents (with text) have vectors for this model. */
export async function embeddingStatus(metas, model) {
  await syncTexts();
  const docs = withText(metas);
  const done = model ? sql(`SELECT COUNT(*) AS c FROM vectors v JOIN texts t ON t.id = v.doc_id AND t.sig = v.text_sig
    WHERE v.model = ? AND v.doc_id IN (SELECT value FROM json_each(?))`).get(model, scopeOf(metas)).c : 0;
  return { embedded: done, of: docs.length };
}

/** These documents (with text) that lack vectors for this model. */
export async function needsEmbedding(metas, model) {
  await syncTexts();
  const have = new Set(sql(`SELECT v.doc_id FROM vectors v JOIN texts t ON t.id = v.doc_id AND t.sig = v.text_sig
    WHERE v.model = ? AND v.doc_id IN (SELECT value FROM json_each(?))`).all(model, scopeOf(metas)).map((r) => r.doc_id));
  return withText(metas).filter((d) => !have.has(d.id));
}

/** Make vectors for every indexed document (of these) that lacks them. `progress({done, total})`. */
export async function embedDocuments(target, metas, progress = () => {}) {
  const todo = await needsEmbedding(metas, target.model);
  let done = 0, passages = 0;
  for (const d of todo) {
    if (isKeptFromAi(d.id)) { progress({ done: ++done, total: todo.length }); continue; } // marked since this run started
    const texts = sql("SELECT text FROM passages WHERE doc_id = ? ORDER BY i").all(d.id).map((r) => r.text);
    const vecs = texts.length ? await embedTexts(target, texts) : [];
    const now = sql("SELECT sig FROM texts WHERE id = ?").get(d.id); // re-read meanwhile (or deleted): try again next time
    if (vecs.length && now?.sig === d.sig && !isKeptFromAi(d.id)) {
      const dims = vecs[0].length, buf = new Float32Array(vecs.length * dims);
      vecs.forEach((v, k) => { if (v.length === dims) buf.set(norm(v), k * dims); });
      sql("INSERT OR REPLACE INTO vectors (doc_id, model, text_sig, dims, n, vecs) VALUES (?, ?, ?, ?, ?, ?)").run(d.id, target.model, d.sig, dims, vecs.length, new Uint8Array(buf.buffer));
      passages += vecs.length;
    }
    progress({ done: ++done, total: todo.length });
  }
  return { documents: todo.length, passages };
}

/** Passages ranked by meaning for a question: [{id, i, sim}], best first. Documents without vectors are skipped. */
export async function semanticRank(target, metas, question, limit = 60) {
  await syncTexts();
  const [q] = await embedTexts(target, [question]);
  const qv = norm(q);
  const out = [];
  let floor = -Infinity; // keep only what can still make the list
  for (const d of withText(metas)) {
    const e = cached(d.id, target.model, d.sig);
    if (!e || e.dims !== qv.length) continue;
    for (let i = 0; i < e.n; i++) { // passage i of the text index (passages are numbered in order)
      let s = 0;
      const o = i * e.dims;
      for (let j = 0; j < e.dims; j++) s += e.buf[o + j] * qv[j];
      if (s > floor || out.length < limit) out.push({ id: d.id, i, sim: s });
    }
    if (out.length > limit * 4) { out.sort((a, b) => b.sim - a.sim); out.length = limit; floor = out[limit - 1].sim; }
  }
  return out.sort((a, b) => b.sim - a.sim).slice(0, limit);
}
