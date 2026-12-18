// Answering a question from the words in the user's documents (retrieval-augmented generation).
//
// 1. Route: a question about totals, counts or change over time is better answered exactly by Explore or Trends, which
//    compute over the fields read from every document; a question about what documents SAY is answered here. A small
//    word-pattern heuristic decides (no model call); the page always offers the other way too.
// 2. Retrieve: lib/retrieve.js picks the best passages (keyword ranking, optionally fused with meaning).
// 3. Answer: the model gets the question and the numbered passages only, and must answer from them, cite the passage
//    numbers, and copy a short exact quote for each. "Not in these passages" is a valid answer.
// 4. Check: every quote is looked up in the passage it cites. A quote that isn't there is dropped and reported, so a
//    citation shown to the user is one that can be seen in the document.
import { chat } from "./extract.js";
import { getConnection } from "./connections.js";
import { providerLabel, DEFAULT_LOCAL_URL, DEFAULT_LOCAL_MODEL } from "./llm.js";

// ------------------------------------------------------------------ routing
const NUMERIC = /\b(how (much|many)|total(s|led)?|sum of|average|avg|mean|median|count of|number of|how often|most|least|highest|lowest|biggest|largest|smallest|top \d+|rank(ed|ing)?|per (payee|vendor|merchant|category|account|person|type)|spent|spend|spending|percentage|percent|add up)\b/i;
const TIME = /\b(over time|trend(s|ing)?|month (to|by|over) month|year (to|by|over) year|each (month|year|week|quarter)|per (month|year|week|quarter|day)|monthly|yearly|annually|weekly|chang(e|ed|ing) (over|since|from)|grow(n|ing|th)?|increas(e|ed|ing)|decreas(e|ed|ing)|since \d{4}|by (month|year|quarter))\b/i;
const CONTENT = /\b(what (does|do|did) .{0,60}\b(say|state|mention|cover|include|require)|say(s)? about|mention(s|ed)?|clause|terms?|conditions?|polic(y|ies)|explain|describe|summari[sz]e|why|who (is|was|signed|wrote|sent)|which (document|contract|letter|email|file|policy|invoice|statement|one)|where (does|is|was|did)|quote|wording|allowed|permit(ted)?|prohibit(ed)?|requir(e|ed|ement)|notice|cancel(lation)?|terminat(e|ion)|renew(al|s)?|warrant(y|ies)|coverage|covered|deadline|penalt(y|ies)|refund policy|obligation|responsib)/i;

/**
 * Where a question is best answered: "text" (here), "explore" (exact totals, counts, rankings) or "trend" (change over
 * time). Content wording wins over numeric wording ("what does the lease say about the deposit amount?" is text).
 */
export function routeQuestion(q) {
  const s = String(q ?? "");
  const numeric = NUMERIC.test(s), time = TIME.test(s), content = CONTENT.test(s);
  if (content) return { route: "text", reason: "asks what your documents say", also: time ? ["trend"] : numeric ? ["explore"] : [] };
  if (time) return { route: "trend", reason: "asks how something changes over time", also: ["explore", "text"] };
  if (numeric) return { route: "explore", reason: "asks for a total, count or ranking", also: ["trend", "text"] };
  return { route: "text", reason: "asks about the content of your documents", also: [] };
}

// ------------------------------------------------------------------ who reads the passages
/** The model that would receive passages for this account, and whether it runs locally (LM Studio) or in the cloud. */
export async function answerTarget(user) {
  const conn = await getConnection(user.id);
  if (conn?.shared) return { provider: conn.provider, label: `${providerLabel(conn.provider)}, shared by your organization`, model: conn.model, local: conn.provider === "lmstudio", shared: true }; // not where it is
  if (conn) return { provider: conn.provider, label: providerLabel(conn.provider), model: conn.model, local: conn.provider === "lmstudio", ...(conn.base_url ? { url: conn.base_url } : {}) };
  if (DEFAULT_LOCAL_URL) return { provider: "lmstudio", label: "LM Studio", model: DEFAULT_LOCAL_MODEL, local: true, url: DEFAULT_LOCAL_URL, server_default: true };
  return null;
}
/**
 * Passages may go to the model: always for a local model unless the account said no; for a cloud one only once allowed
 * for that provider (allowing LM Studio, or OpenAI, doesn't carry over when the account switches to another provider).
 * The organization's connection counts as a provider of its own ("org:anthropic"): its key is someone else's account.
 */
export const consentKey = (target) => (target ? (target.shared ? `org:${target.provider}` : target.provider) : null);
export const passagesAllowed = (target, rag = {}) => !!target && (target.local
  ? rag.consent !== "deny"
  : rag.consent === "allow" && rag.consent_provider === consentKey(target));

// ------------------------------------------------------------------ the model call
export const ANSWER_SCHEMA = {
  type: "object", additionalProperties: false, required: ["found", "answer", "citations"],
  properties: {
    found: { type: "boolean", description: "true if the passages answer the question (fully or partly)" },
    answer: { type: "string", description: "The answer, with passage numbers in square brackets after each statement, e.g. [2]" },
    citations: { type: "array", items: { type: "object", additionalProperties: false, required: ["passage", "quote"],
      properties: { passage: { type: "integer" }, quote: { type: "string", description: "5 to 30 words copied exactly from that passage" } } } },
  },
};
const SYSTEM = `You answer questions about a person's own documents, using only the numbered passages given with the question.

Rules:
- Use only what the passages say. No outside knowledge, no guessing, no advice beyond what is written.
- After each statement taken from the passages, put the number of its passage in square brackets, like [2] or [1][3].
- For every passage you rely on, add a citation: its number and a short quote copied exactly, word for word, from that passage (5 to 30 words, numbers and names as written).
- If the passages don't contain the answer, set found to false, say plainly that your documents (as searched) don't say, and mention what the passages are about instead. No citations then.
- If they answer only part of it, answer that part and say what is missing.
- Be brief: a few sentences or a short list. Keep amounts, dates and names exactly as written.
- Each passage starts with the document it comes from (file name, type, page, date). Passages may overlap or come from different documents; say which document says what when it matters.
- Today is {TODAY}.`;

/** The numbered passages as the model sees them. */
export function passagesText(passages) {
  return passages.map((p, k) => `[${k + 1}] ${p.filename} · ${p.schema_name ?? "document"}${p.page ? ` · page ${p.page}` : ""}${p.date ? ` · ${p.date}` : ""}\n${p.text}`).join("\n\n");
}

// ------------------------------------------------------------------ checking quotes
const QUOTE_CHARS = { "‘": "'", "’": "'", "‚": "'", "“": '"', "”": '"', "„": '"', "–": "-", "—": "-", "‐": "-", " ": " " };
/** Text folded for comparison (case, quotes, dashes, spacing), with a map from each folded char to its original index. */
function folded(text) {
  let out = "", map = [], space = false;
  for (let i = 0; i < text.length; i++) {
    let c = QUOTE_CHARS[text[i]] ?? text[i];
    if (/\s/.test(c)) { if (!space && out) { out += " "; map.push(i); } space = true; continue; }
    space = false;
    c = c.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
    for (const ch of c) { out += ch; map.push(i); }
  }
  return { s: out.trimEnd(), map };
}
const words = (s) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Is `quote` really in `text`? "exact": it occurs as written (ignoring case, curly quotes, dashes and spacing; "..."
 * may skip words); "close": almost all its words occur in order within a short stretch (a model tidying punctuation);
 * null: not there. With the [start, end) range in `text` to highlight.
 */
export function verifyQuote(quote, text) {
  const q = String(quote ?? "").trim().replace(/^["'“‘]+|["'”’]+$/g, "");
  if (!q || !text) return null;
  const T = folded(text);
  const parts = q.split(/\s*(?:\.\.\.|…)\s*/).map((x) => folded(x).s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
  if (parts.length) {
    let from = 0, start = -1, end = -1, ok = true;
    for (const part of parts) {
      const at = T.s.indexOf(part, from);
      if (at < 0) { ok = false; break; }
      if (start < 0) start = at;
      end = at + part.length; from = end;
    }
    if (ok) return { status: "exact", start: T.map[start], end: T.map[end - 1] + 1 };
  }
  // close: >= 85% of the quote's words, in order, within a stretch not much longer than the quote
  const qw = words(q), tw = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) tw.push({ w: m[0].toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, ""), at: m.index, end: m.index + m[0].length });
  if (qw.length < 3) return null;
  let best = null;
  for (let s = 0; s < tw.length; s++) {
    if (tw[s].w !== qw[0] && tw[s].w !== qw[1]) continue;
    let k = 0, last = s, j = s;
    for (; j < tw.length && j < s + qw.length * 1.5 + 2 && k < qw.length; j++) if (tw[j].w === qw[k]) { k++; last = j; } else if (qw[k + 1] && tw[j].w === qw[k + 1]) { k += 2; last = j; }
    if (!best || k > best.k) best = { k, s, last };
  }
  if (best && best.k / qw.length >= 0.85) return { status: "close", start: tw[best.s].at, end: tw[best.last].end };
  return null;
}

/**
 * Ask the model, then keep only what can be checked. `passages` are retrieval results (numbered 1..n in that order).
 * Returns {found, answer, citations, unverified}; markers in the answer pointing at no passage are removed.
 */
export async function answerFromPassages(question, passages, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const raw = await chat(SYSTEM.replace("{TODAY}", today), `Question: ${question}\n\nPassages:\n\n${passagesText(passages)}`, ANSWER_SCHEMA, "document_answer", { maxTokens: 1500 });
  return checkAnswer(raw, passages);
}
// Words that only point somewhere ("Also see [9].", "(see [4] and [5])"): with their markers gone, nothing is left to say.
const POINTER_WORDS = new Set(["see", "also", "cf", "compare", "and", "or", "passage", "passages", "for", "more", "details", "detail", "eg", "e", "g", "as", "in", "the", "above", "below", "refer", "to"]);
const DEAD = "\u0000";
const onlyPointers = (t) => !/\[\d+\]/.test(t) && (t.replace(/\u0000/g, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).every((w) => POINTER_WORDS.has(w));

/**
 * Remove markers to passages that weren't sent, and tidy what they leave behind: "Pets ok [7]." -> "Pets ok.",
 * "[1] and [9]" -> "[1]", and a sentence or bracket that was only a reference ("Also see [9].") goes entirely.
 */
export function dropDeadMarkers(answer, n) {
  let s = answer.replace(/\[(\d+)\]/g, (m, k) => (Number(k) >= 1 && Number(k) <= n ? m : DEAD));
  if (!s.includes(DEAD)) return s;
  s = s.replace(/(?:\s*(?:,|;|&|\band\b|\bor\b))?\s*\u0000/g, DEAD); // the joining word goes with the marker
  s = s.replace(/\s*\(([^()]*\u0000[^()]*)\)/g, (m, inner) => (onlyPointers(inner) ? DEAD : m));
  s = (s.match(/[^.!?]*(?:[.!?]+["')\]]*\s*|$)/g) ?? [s]).map((part) => (part.includes(DEAD) && onlyPointers(part) ? "" : part)).join("");
  return s.replace(/\s*\u0000\s*(?=[.,;:!?)]|$)/g, "").replace(/\u0000/g, "").replace(/[ \t]{2,}/g, " ").trim();
}

export function checkAnswer(raw, passages) {
  const n = passages.length;
  const answer = dropDeadMarkers(String(raw?.answer ?? "").trim(), n); // no such passage
  const citations = [], unverified = [];
  for (const c of Array.isArray(raw?.citations) ? raw.citations : []) {
    const k = Number(c?.passage);
    if (!Number.isInteger(k) || k < 1 || k > n) { unverified.push({ passage: k, quote: c?.quote ?? "", why: "no such passage" }); continue; }
    const v = verifyQuote(c.quote, passages[k - 1].text);
    if (!v) { unverified.push({ passage: k, quote: String(c.quote ?? "").slice(0, 300), why: "not found in that passage" }); continue; }
    if (!citations.some((x) => x.passage === k && x.start === v.start)) citations.push({ passage: k, quote: passages[k - 1].text.slice(v.start, v.end), status: v.status, start: v.start, end: v.end });
  }
  const found = raw?.found !== false && !!answer;
  return { found, answer: answer || (found ? "" : "Your documents, as searched, don't say."), citations: found ? citations : [], unverified };
}

/**
 * Where a quote sits on a page, from the stored word boxes (lib/doctext.js layout): one rectangle per line it covers, as
 * [x, y, w, h] page fractions. Empty when it can't be found (a scan without OCR, or words split differently).
 */
export function quoteRects(items, quote) {
  if (!items?.length || !quote) return [];
  let text = "";
  const at = [];
  items.forEach((it, k) => {
    const [s, x0] = it, prev = items[k - 1];
    if (k) text += prev && Math.abs(prev[2] - it[2]) < 0.004 && x0 - prev[3] < 0.002 ? "" : " "; // a word split in two boxes
    at.push([text.length, text.length + s.length]);
    text += s;
  });
  const v = verifyQuote(quote, text);
  if (!v) return [];
  const lines = [];
  items.forEach((it, k) => {
    if (at[k][1] <= v.start || at[k][0] >= v.end) return;
    const [, x0, y0, x1, y1] = it;
    const line = lines.find((l) => Math.abs(l.y0 - y0) < (y1 - y0) * 0.6);
    if (line) { line.x0 = Math.min(line.x0, x0); line.x1 = Math.max(line.x1, x1); line.y0 = Math.min(line.y0, y0); line.y1 = Math.max(line.y1, y1); }
    else lines.push({ x0, y0, x1, y1 });
  });
  return lines.map((l) => [l.x0, l.y0, l.x1 - l.x0, l.y1 - l.y0].map((x) => Math.round(x * 10000) / 10000));
}

// ------------------------------------------------------------------ asking each document
// A question about many documents ("what do all my leases say about pets?") can't be answered from the 8 best passages:
// those come from a few documents at most. Asking each document instead: the documents that match are taken in order of
// how well they match (up to a limit); each is answered on its own from its best passages, with its quotes checked as
// above; then one more call writes an overall answer from those answers alone, citing documents by number. One model
// call per document plus one, so it is offered, never automatic.
const WIDE = /\b(all|every|each|any of|across|which (of )?(my |the |these )?\w+|list (all|every|the)|how many of|in (my|all|the) \w+s\b|compare|differ(ent|ence|s)?)\b/i;
/** Whether a question sounds like it is about many documents at once (the page offers asking each one). */
export const isWideQuestion = (q) => WIDE.test(String(q ?? ""));

export const COMBINE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["answer"],
  properties: { answer: { type: "string", description: "The overall answer, with document numbers in square brackets after each statement, e.g. [2][5]" } },
};
const COMBINE = `You combine answers that were found in a person's documents, one document at a time, into one overall answer.

Rules:
- Use only the numbered document answers given. No outside knowledge.
- After each statement, put the numbers of the documents it comes from in square brackets, like [2] or [1][4].
- Group documents that say the same thing; point out where they differ. Keep amounts, dates and names exactly as written.
- Mention how many of the documents say something, if it helps (e.g. "3 of the 5 leases allow pets").
- Be brief: a few sentences or a short list.
- Today is {TODAY}.`;

/**
 * Answer a question from each of these documents ([{doc_id, filename, schema_name, date, passages}]), then combine.
 * `progress({done, total})` after each document. Returns {answer, documents: [{..., found, answer, citations,
 * unverified, passages}], found: n, combined: bool}.
 */
export async function answerEachDocument(question, docs, { progress = () => {}, today = new Date().toISOString().slice(0, 10) } = {}) {
  const documents = [];
  for (const d of docs) {
    let out;
    try { out = await answerFromPassages(question, d.passages, { today }); }
    catch (e) { out = { found: false, answer: `Couldn't be asked: ${e.message}`, citations: [], unverified: [], failed: true }; }
    const cited = new Set(out.citations.map((c) => c.passage));
    documents.push({ doc_id: d.doc_id, filename: d.filename, schema_name: d.schema_name, date: d.date, ...out,
      passages: d.passages.map((p, k) => ({ n: k + 1, ...p, cited: cited.has(k + 1) })) });
    progress({ done: documents.length, total: docs.length + 1 });
  }
  const said = documents.map((d, k) => ({ ...d, n: k + 1 })).filter((d) => d.found);
  let answer = null, combined = false;
  if (said.length === 1) answer = `${said[0].answer.replace(/\s*\[\d+\]/g, "")} [${said[0].n}]`;
  else if (said.length > 1) {
    const text = said.map((d) => `[${d.n}] ${d.filename} · ${d.schema_name ?? "document"}${d.date ? ` · ${d.date}` : ""}\n${d.answer.replace(/\s*\[\d+\]/g, "")}`).join("\n\n");
    try {
      const raw = await chat(COMBINE.replace("{TODAY}", today), `Question: ${question}\n\nAnswers found in each document:\n\n${text}`, COMBINE_SCHEMA, "combined_answer", { maxTokens: 1200 });
      const valid = new Set(said.map((d) => d.n));
      answer = String(raw?.answer ?? "").replace(/\[(\d+)\]/g, (m, n) => (valid.has(Number(n)) ? m : "")).trim() || null;
      combined = !!answer;
    } catch (e) { console.warn("combining answers failed:", e.message); }
  }
  progress({ done: docs.length + 1, total: docs.length + 1 });
  return { answer, combined, found: said.length, documents };
}
