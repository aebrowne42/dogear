// AI summaries of single documents: a one-line headline, a short summary, key points, things to do (with due dates, which
// then show up under "Coming up"), and things to watch out for (fees, penalties, deadlines, odd terms).
//
// The model reads the original document (its text, or page images for scans and photos) plus the values already read
// and checked off it, so the summary agrees with the numbers shown elsewhere. The result is labelled as AI-written.
import { chat, prepareInput, userContent, currentModelName, textLimitFor, readingLimits, scanOptions } from "./extract.js";
import { readSource } from "./store.js";
import { readText, pageTexts } from "./doctext.js";
import { normalizeDate } from "./normalize.js";
import { isoDate } from "./validate.js";
import { assertAiAllowed } from "./noai.js";

const LIMITS = { headline: 160, summary: 1200, item: 300, list: 8 };
// A summary (every field together) is at most this many tokens. The model is told so, and whatever it writes is trimmed to
// fit before it is stored (see fitSummary). Not a max_tokens on the call: current models' thinking counts toward that
// and can't always be turned off, so a cap that small would cut the answer off and lose the summary.
export const SUMMARY_TOKEN_LIMIT = Number(process.env.SUMMARY_TOKEN_LIMIT) || 300;
// What the summary call may generate at most, thinking and JSON included: room for the model to work, but a model that
// runs on can't run up a long, billed answer.
const SUMMARY_MAX_OUTPUT_TOKENS = 4000;
export const SUMMARY_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["headline", "summary", "key_points", "action_items", "watch_out"],
  properties: {
    headline: { type: "string", description: "One line, at most 12 words, saying what this document is, e.g. 'Meridian Bank checking statement for March 2026'" },
    summary: { type: "string", description: "2 or 3 plain sentences: what it is, the important amounts and dates, and what (if anything) the owner needs to do" },
    key_points: { type: "array", items: { type: "string" }, description: "Up to 4 short facts that matter most, each a few words" },
    action_items: {
      type: "array", description: "Things the owner has to do (pay, sign, renew, return, call, reply). Empty if none.",
      items: { type: "object", additionalProperties: false, required: ["action", "due_date"], properties: { action: { type: "string" }, due_date: { type: ["string", "null"], description: "YYYY-MM-DD, or null" } } },
    },
    watch_out: { type: "array", items: { type: "string" }, description: "Up to 3 fees, penalties, deadlines, auto-renewals, unusual terms or apparent errors worth noticing. Empty if none." },
  },
};

const SYSTEM = `You write short, factual summaries of personal documents (bills, bank statements, receipts, leases and other contracts, letters, medical and insurance papers) for the person who owns them.
Rules:
- Use only what the document says. Never invent names, amounts, dates or terms. If something is unclear, leave it out.
- Plain words, no marketing language, no advice beyond what the document itself asks for.
- Amounts with their currency symbol; dates as written in the document or as YYYY-MM-DD.
- action_items only for things the owner must actually do; watch_out only for things genuinely worth noticing. Empty lists are fine.
- Keep it short: the whole summary, every field together, must stay under ${Math.round(SUMMARY_TOKEN_LIMIT * 0.45)} words (${SUMMARY_TOKEN_LIMIT} tokens). Anything beyond that is cut off, so put what matters most first.`;

const CORE_LABELS = { vendor: "from", title: "title", number: "number", date: "date", due_date: "due date", period_start: "period start", period_end: "period end", total: "total", ending_balance: "ending balance", currency: "currency" };

function clean(s, max) {
  return typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/** Keep what the model wrote, tidied: lengths capped, empty entries dropped, due dates real ISO dates or null. */
export function cleanSummary(out) {
  const list = (xs) => (Array.isArray(xs) ? xs.map((x) => clean(x, LIMITS.item)).filter(Boolean).slice(0, LIMITS.list) : []);
  const actions = (Array.isArray(out?.action_items) ? out.action_items : []).map((a) => {
    const action = clean(a?.action, LIMITS.item);
    let due = typeof a?.due_date === "string" ? normalizeDate(a.due_date.trim()) : null;
    if (due && !isoDate(due)) due = null;
    return action ? { action, due_date: due } : null;
  }).filter(Boolean).slice(0, LIMITS.list);
  const headline = clean(out?.headline, LIMITS.headline), summary = clean(out?.summary, LIMITS.summary);
  if (!headline && !summary) throw new Error("The model returned an empty summary");
  return { headline: headline || summary.split(/(?<=[.!?])\s/)[0].slice(0, LIMITS.headline), summary, key_points: list(out?.key_points), action_items: actions, watch_out: list(out?.watch_out) };
}

/**
 * A cautious token count for summary text: every model counts tokens its own way, and this server can't ask a local one,
 * so this errs high. Words count one token per 4 letters (rounded up), digits one per 3, every other symbol one; letters of
 * scripts written without spaces (Chinese, Japanese, Korean) one each. Never below one token per 2.8 characters: newer
 * tokenizers (Claude Haiku 5.5's counts about 30% more than older Claude models) come close to that on English prose.
 */
export function estimateTokens(text) {
  const str = String(text ?? "");
  let n = 0;
  for (const [t] of str.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|\p{L}+|\p{N}{1,3}|[^\s\p{L}\p{N}]/gu)) {
    n += /^\p{L}{2,}$/u.test(t) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(t) ? Math.ceil(t.length / 4) : 1;
  }
  return Math.max(n, Math.ceil(str.length / 2.8));
}
const DUE_DATE_TOKENS = 8; // "2026-05-04" plus its label
const tokensOf = (s) => estimateTokens(s.headline) + estimateTokens(s.summary)
  + s.action_items.reduce((a, x) => a + estimateTokens(x.action) + (x.due_date ? DUE_DATE_TOKENS : 0), 0)
  + [...s.key_points, ...s.watch_out].reduce((a, x) => a + estimateTokens(x), 0);

/** The longest start of `text` (whole words, then "…") that fits in `budget` tokens. */
function cutToTokens(text, budget) {
  if (estimateTokens(text) <= budget) return text;
  const words = text.split(" ");
  let lo = 0, hi = words.length; // the most words whose estimate (with the ellipsis) fits
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (estimateTokens(`${words.slice(0, mid).join(" ")}…`) <= budget) lo = mid; else hi = mid - 1; }
  return lo ? `${words.slice(0, lo).join(" ").replace(/[,;:\s]+$/, "")}…` : "";
}

/**
 * Trim a cleaned summary to `limit` tokens (estimateTokens), keeping what matters most: the headline, the summary's first
 * two sentences, things to do, the rest of the summary, things to watch out for, then key points; sentences and list
 * entries stay in the model's order. Returns the summary with `tokens` (its estimate) and, when something was left out,
 * `trimmed: true`.
 */
export function fitSummary(s, limit = SUMMARY_TOKEN_LIMIT) {
  if (tokensOf(s) <= limit) return { ...s, tokens: tokensOf(s) };
  let left = limit;
  const take = (text) => { const t = estimateTokens(text); if (t > left) return false; left -= t; return true; };
  const headline = cutToTokens(s.headline, Math.min(left, Math.floor(limit / 4)));
  left -= estimateTokens(headline);
  const sentences = s.summary.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept = [];
  let full = true; // every sentence so far fitted (later ones may still be added after the to-dos)
  for (const x of sentences.slice(0, 2)) { if (take(x)) kept.push(x); else { full = false; break; } }
  if (!kept.length && sentences.length) { const first = cutToTokens(sentences[0], left); left -= estimateTokens(first); if (first) kept.push(first); }
  const action_items = [];
  for (const a of s.action_items) { if (estimateTokens(a.action) + (a.due_date ? DUE_DATE_TOKENS : 0) > left) break; left -= estimateTokens(a.action) + (a.due_date ? DUE_DATE_TOKENS : 0); action_items.push(a); }
  if (full) for (const x of sentences.slice(2)) { if (take(x)) kept.push(x); else break; }
  const listFit = (xs) => { const out = []; for (const x of xs) { if (!take(x)) break; out.push(x); } return out; };
  const watch_out = listFit(s.watch_out), key_points = listFit(s.key_points);
  const fitted = { ...s, headline, summary: kept.join(" "), action_items, watch_out, key_points };
  return { ...fitted, tokens: tokensOf(fitted), trimmed: true };
}

/** Summarize one stored record. Returns the summary object to store on it. */
export async function summarizeRecord(rec) {
  assertAiAllowed(rec);
  const model = await currentModelName();
  const known = Object.entries(CORE_LABELS).map(([k, label]) => (rec.core?.[k] != null ? `${label}: ${rec.core[k]}` : null)).filter(Boolean);
  const lead = `Document type: ${rec.schema_name ?? "document"}.${known.length ? `\nAlready read off it and checked against the page: ${known.join("; ")}.` : ""}\nSummarize this document:`;
  let content;
  try {
    if (!rec.source) throw new Error("no original");
    const limits = await readingLimits(rec.owner);
    const input = await prepareInput(await readSource(rec.id), rec.source.mime, scanOptions(limits));
    input.max_chars = await textLimitFor(rec.owner ?? "local"); // the owner's limit, as when it was read
    content = userContent(input, lead);
    if (input.pageImages && input.page_count > input.images.length) {
      // a long scan: its first pages as images, and the words OCR found on all the others
      const shown = Math.min(limits.scanBatch, input.read_pages);
      const images = await input.pageImages(1, shown);
      const rest = pageTexts(await readText(rec.id)).filter((p) => p.n > shown && p.text).map((p) => `[page ${p.n}]\n${p.text}`).join("\n\n");
      const room = Math.min(input.max_chars ?? Infinity, limits.textPart);
      content = [{ type: "text", text: `${lead}\n\nThe images are the first ${shown} of its ${input.page_count} pages.${rest ? ` The text of the pages after them, as text recognition (OCR) read it:\n\n${rest.slice(0, room)}` : ""}` }, ...images];
    }
  } catch {
    // no original kept (or it can't be read any more): summarize what was extracted
    content = `${lead}\n\n${JSON.stringify(rec.data ?? {}, null, 1).slice(0, 30000)}`;
  }
  // light: a summary needs little thinking, and thinking is billed as output
  const out = await chat(SYSTEM, content, SUMMARY_SCHEMA, "document_summary", { maxTokens: SUMMARY_MAX_OUTPUT_TOKENS, light: true });
  return { ...fitSummary(cleanSummary(out)), model, created: new Date().toISOString() };
}
