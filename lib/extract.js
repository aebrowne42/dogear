import { extractText, getDocumentProxy, renderPageAsImage } from "unpdf";
import { getSchema, listSchemas, strictify, unmapData, schemaRev, HttpError } from "./schemas.js";
import { isTextMime, decodeText } from "./filetypes.js";
import { parseEhr, sniffEhrFormat } from "./ehr/index.js";
import { htmlToText, xmlToText } from "./markup.js";
import { buildLayout } from "./layout.js";
import { groundData } from "./ground.js";
import { validate } from "./validate.js";
import { runChecks } from "./checks.js";
import { moneyTableInSchema } from "./roles.js";
import { computeCore, getPath } from "./core.js";
import { normalizeData } from "./normalize.js";
import { officeToText, isOfficeMime } from "./office/index.js";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { getPrefs } from "./prefs.js";
import { ocrEnabled, recognizePages, uprightPng, pngSize, OCR_SCALE, MAX_SIDE as OCR_LONG_EDGE } from "./ocr.js";
import { documentText, layoutText } from "./doctext.js";
import { splitText, pageRanges, mergeParts } from "./parts.js";
import {
  TABLE_MIMES, readTable, tableTargets, takesRows, mappingPrompt, mappingSchema, cleanMapping, applyMapping,
  savedMapping, savedLayout, saveMapping, forgetMapping, schemaHash, MAPPING_SYSTEM,
} from "./table.js";
import { getConnection } from "./connections.js";
import { currentConnection, providerChat, providerLabel, compatChat, DEFAULT_LOCAL_URL, DEFAULT_LOCAL_MODEL, llmScope, assertModelAllowed, worthRetrying } from "./llm.js";
import { TEXT_ONLY, blankFields } from "./noai.js";

// Accounts that haven't chosen a provider (Settings › AI provider) are read by the server's default, if it has one: the local
// model server at LLM_URL, with LLM_MODEL. Without LLM_URL every account must choose.
const LLM_URL = DEFAULT_LOCAL_URL;
const MODEL = DEFAULT_LOCAL_MODEL;
// How much of a document's text is sent to the model when it is read. Each account can change it (Settings › Advanced),
// including no limit at all; MAX_TEXT_CHARS sets the default for accounts that haven't. The value travels on the prepared
// input as `max_chars` (null = no limit; not set = the default).
export const DEFAULT_TEXT_LIMIT = Number(process.env.MAX_TEXT_CHARS) || 300000;
export const TEXT_LIMIT_MIN = 1000, TEXT_LIMIT_MAX = 100_000_000;
// Scanned PDFs: how many pages the model reads, and how many it is shown at a time (a longer scan is read in parts, see
// readInParts). Each account can set both (Settings › Advanced: `scan_pages`, `scan_batch`); these are what accounts that
// haven't get. A local model takes a minute or so per few pages, so it reads the first 4 unless told otherwise; OpenAI and
// Anthropic read every page. Text recognition (OCR) always covers every page, so the whole scan can be searched.
const MAX_VISION_PAGES = Number(process.env.MAX_VISION_PAGES) || null; // server default for every account; 0 or unset: as above
const LOCAL_SCAN_PAGES = 4;
const SCAN_BATCH = Number(process.env.SCAN_BATCH_PAGES) || null;
const LOCAL_SCAN_BATCH = 4, HOSTED_SCAN_BATCH = 8;
export const SCAN_PAGES_MAX = 5000;
export const SCAN_BATCH_MAX = 20; // above 20 images in a request Anthropic is stricter about their size
// A text longer than this is read in parts as well. Well inside the context windows of the hosted models (and under the
// 100,000 tokens above which some cost more); a local model's window is whatever it was loaded with, so less at a time.
const TEXT_PART = Number(process.env.TEXT_PART_CHARS) || null;
const LOCAL_TEXT_PART = 60_000, HOSTED_TEXT_PART = 200_000, TEXT_PART_MIN = 2000;
// Page images: a long edge past this is scaled down by every provider anyway, and one image may hold 10 MB (Anthropic,
// as base64). A request's images together stay under IMAGES_MAX_CHARS.
const IMAGE_LONG_EDGE = 2500, IMAGE_MAX_BYTES = 5 * 1024 * 1024, IMAGES_MAX_CHARS = 24 * 1024 * 1024;
const FIRST_LOOK_PAGES = 4; // pages shown to decide the document's type
const MIN_TEXT_CHARS = 50;
// Scans and photos: the words OCR finds on the page go to the model together with the page images (see addScanText).
//   SCAN_TEXT=auto  (default) for a local model (LM Studio); not for OpenAI or Anthropic, which read images well alone
//   SCAN_TEXT=on    for every model
//   SCAN_TEXT=off   never: images only
// Each account can choose for itself (Settings › Advanced); this is what accounts that haven't get.
// The text is left out when OCR found little or was unsure of what it read (a photo of a thing, handwriting, a bad scan).
export const SCAN_TEXT_DEFAULT = /^(0|off|false|no)$/i.test(process.env.SCAN_TEXT ?? "") ? "off" : /^(1|on|true|yes)$/i.test(process.env.SCAN_TEXT ?? "") ? "on" : "auto";
const SCAN_TEXT_MIN_WORDS = 8, SCAN_TEXT_MIN_CONFIDENCE = Number(process.env.SCAN_TEXT_MIN_CONFIDENCE) || 70;
const SCAN_TEXT_NOTE =
  "Below is a machine reading (OCR) of the same page(s), followed by the page image(s). The OCR text usually has the exact " +
  "characters right (digits, amounts, dates, names, numbers), but it can drop a word, break a line in two, or lose which " +
  "column a number stands in. Take the exact characters from the OCR text; take from the image which label, row or column " +
  "each value belongs to, and anything the OCR text is missing.";
// Below this classification confidence a document is still read as the type the model picked, but flagged for review so the
// type can be changed with one click. (It used to be re-routed to "generic", which threw the detection away.)
export const CLASSIFY_THRESHOLD = Number(process.env.CLASSIFY_THRESHOLD) || 0.8;
// A document is "generic" only when no specific type fits at least this well (scores are 0-10).
export const NO_FIT_SCORE = 5;
// Per model call (a document makes two: classify, then extract). Jobs run in the background, so a long limit only delays the queue.
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 15 * 60 * 1000;

// The type a document has while no model has read it; never offered to one (schemas/text-only.json, `"manual": true`).
const forModels = (s) => s.id !== "generic" && !s.manual;

const BASE_SYSTEM =
  "You extract structured data from documents into JSON matching the given schema. " +
  "Use only information present in the document; use null for missing values and [] for missing lists. " +
  "Never invent values. Write dates as YYYY-MM-DD with a two-digit month and day (2026-05-04, never 2026-5-4).";

/** Whether an OpenAI-compatible server answers (3 s). */
async function reachable(url, apiKey = null) {
  try {
    const res = await fetch(`${url}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch { return false; }
}

/**
 * Model status for the signed-in account: its own connection (LM Studio: is it reachable; OpenAI / Anthropic), else the
 * server's default LM Studio (LLM_URL) when there is one, else "not connected".
 */
export async function llmHealth(user) {
  const conn = user ? await getConnection(user.id) : null;
  const shared = conn?.shared ? { shared: true } : {}; // the organization's connection (its address is only for admins: see /api/health)
  if (conn?.provider === "lmstudio") {
    return { ok: await reachable(conn.base_url, conn.api_key), provider: "lmstudio", provider_label: providerLabel("lmstudio"), configured_model: conn.model, url: conn.base_url, ...shared };
  }
  if (conn) return { ok: true, provider: conn.provider, provider_label: providerLabel(conn.provider), configured_model: conn.model, ...shared };
  if (!LLM_URL) return { ok: false, needs_connection: true, configured_model: null };
  return { ok: await reachable(LLM_URL), provider: "local", provider_label: "LM Studio", server_default: true, url: LLM_URL, configured_model: MODEL };
}

/** The model that answers for the current account (recorded on summaries). */
export async function currentModelName() {
  return (await currentConnection())?.model ?? MODEL;
}

/**
 * One structured model call for the account this work belongs to (see llmScope in lib/llm.js).
 * `maxTokens`: a ceiling on what the model may generate for this call (its thinking or reasoning included).
 * `light`: a small task (a summary) that needs little thinking; Claude models then think less or not at all.
 */
export async function chat(system, userContent, schema, name, { maxTokens, light = false } = {}) {
  assertModelAllowed();
  const scope = llmScope.getStore();
  if (scope) scope.calls = (scope.calls ?? 0) + 1;
  const conn = await currentConnection();
  const args = { system, userContent, schema, name, timeoutMs: LLM_TIMEOUT_MS, maxTokens, light };
  if (conn) return providerChat(conn, args);
  if (!LLM_URL) throw new HttpError(400, "Choose an AI provider first: Settings › AI provider (LM Studio on your network, or OpenAI / Anthropic with your own API key).");
  return compatChat(LLM_URL, MODEL, args, { revealBody: true });
}


const imagePart = (mime, buf) => ({
  type: "image_url",
  image_url: { url: `data:${mime};base64,${Buffer.from(buf).toString("base64")}` },
});

/** Open a PDF, with a message a person can act on for a locked or damaged one (not "Internal error"). */
export async function openPdf(buf) {
  try { return await getDocumentProxy(new Uint8Array(buf)); }
  catch (e) {
    if ((e?.name ?? e?.constructor?.name) === "PasswordException") throw new HttpError(422, "This PDF is password-protected. Open it, save a copy without the password, and upload that.");
    throw new HttpError(422, "This PDF is damaged and can't be opened. Open it in a PDF viewer and save or print it as a new PDF, then upload that.");
  }
}

/** One PDF page as a PNG at `scale`, or smaller when that would make its long edge more than `longEdge` pixels. */
async function drawPage(pdf, n, scale, longEdge) {
  const page = await pdf.getPage(n);
  const { width, height } = page.getViewport({ scale: 1 });
  const fit = Math.min(scale, longEdge / Math.max(width, height)); // some scanners declare one point per pixel: a page 3 feet wide
  try { return Buffer.from(await renderPageAsImage(pdf, n, { canvasImport: () => import("@napi-rs/canvas"), scale: fit })); }
  finally { page.cleanup(); } // or the decoded scan of every page stays in memory until the whole document is done
}

/** [mime, bytes] of an image a provider will take: one too large to send is scaled down and saved as a JPEG. */
async function fitImage(buf, mime) {
  if (buf.length <= IMAGE_MAX_BYTES) return [mime, buf];
  try {
    const img = await loadImage((await uprightPng(buf)).png);
    const k = Math.min(1, IMAGE_LONG_EDGE / Math.max(img.width, img.height));
    const canvas = createCanvas(Math.max(1, Math.round(img.width * k)), Math.max(1, Math.round(img.height * k)));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return ["image/jpeg", canvas.toBuffer("image/jpeg", 90)];
  } catch { return [mime, buf]; } // not an image we can open: the provider may still
}

/**
 * Turn an uploaded file into model input: {kind, text|images, note, layout?, page_count}. A scanned PDF also has
 * `read_pages` (how many of its pages the model is to read) and `pageImages(from, to)`, which draws them when needed;
 * `images` is only the first few.
 * @param opts.scanPages  pages of a scan to read (null = all)
 * @param opts.first      how many pages `images` holds at most
 */
export async function prepareInput(buf, mime, { scanPages = LOCAL_SCAN_PAGES, first = FIRST_LOOK_PAGES } = {}) {
  if (mime === "application/pdf") {
    if (buf.subarray(0, 5).toString() !== "%PDF-") throw new HttpError(400, "File is not a valid PDF");
    const pdf = await openPdf(buf);
    const { text } = await extractText(pdf, { mergePages: true });
    if (text.trim().length >= MIN_TEXT_CHARS && !process.env.FORCE_VISION) {
      let layout = null;
      try { layout = await buildLayout(pdf); } catch (e) { console.warn("Could not read text positions:", e.message); }
      const pages = (await extractText(pdf, { mergePages: false })).text; // per page, so a long table can be read in windows
      return { kind: "pdf-text", text: text.trim(), pages, layout, page_count: pdf.numPages };
    }
    const read = Math.min(pdf.numPages, scanPages ?? pdf.numPages);
    // Pages are drawn when they are needed, a few at a time: a long scan doesn't fit in memory as images.
    const drawn = new Map(); // the first pages, which are asked for more than once
    const keep = Math.min(read, first);
    const draw = async (n) => drawn.get(n) ?? imagePart(...await fitImage(await drawPage(pdf, n, 1.5, IMAGE_LONG_EDGE), "image/png"));
    const pageImages = async (from, to) => { const out = []; for (let n = from; n <= to; n++) out.push(await draw(n)); return out; };
    const images = await pageImages(1, keep);
    images.forEach((im, i) => drawn.set(i + 1, im));
    // The model reads the pages; OCR (run later, see locateLayout) only finds where each word sits so values can be highlighted.
    // It covers every page, also those the model isn't given: their text can still be searched.
    const ocrPages = async function* () {
      for (let n = 1; n <= pdf.numPages; n++) { const png = await drawPage(pdf, n, OCR_SCALE, OCR_LONG_EDGE); yield { n, png, ...pngSize(png) }; }
    };
    const some = read < pdf.numPages ? `page${read > 1 ? `s 1-${read}` : " 1"} of ${pdf.numPages}` : `${read} page${read > 1 ? "s" : ""}`;
    return { kind: "pdf-scan", images, pageImages, read_pages: read, ocrPages, page_count: pdf.numPages, note: `scanned PDF read via vision (${some})` };
  }
  if (mime.startsWith("image/")) {
    return { kind: "image", images: [imagePart(...await fitImage(buf, mime))], ocrPages: async () => [{ n: 1, ...(await uprightPng(buf)) }], page_count: 1, note: "image read via vision" };
  }
  if (isOfficeMime(mime)) {
    const { text, note } = officeToText(buf, mime); // spreadsheets, Word, PowerPoint, Access: converted to text, then read like any text
    return { kind: "office", text, page_count: 0, note };
  }
  if (mime === "text/html" || mime === "application/xml") {
    const raw = decodeText(buf).trim();
    if (!raw) throw new HttpError(422, "File is empty");
    // a C-CDA / CCD stays as it is: parsed directly when the type is auto-detected (see extract), read as XML otherwise
    if (mime === "application/xml" && sniffEhrFormat(raw) === "cda") return { kind: "text", text: raw, page_count: 0 };
    const { text, note } = mime === "text/html" ? htmlToText(raw) : xmlToText(raw);
    if (!text.trim()) throw new HttpError(422, "No readable text was found in this file");
    return { kind: "markup", text, page_count: 0, note };
  }
  if (isTextMime(mime)) {
    const text = decodeText(buf).trim();
    if (!text) throw new HttpError(422, "File is empty");
    return { kind: "text", text, page_count: 0 };
  }
  throw new HttpError(415, `Unsupported file type "${mime}" (use PDF, image, text, Office or Access files)`);
}

/** An account's limit: a number of characters, or null for no limit. Stored as `max_text_chars` (0 = no limit). */
export async function textLimitFor(userId) {
  let v;
  try { v = (await getPrefs(userId)).max_text_chars; } catch { return DEFAULT_TEXT_LIMIT; }
  if (v === 0) return null;
  return Number.isInteger(v) && v >= TEXT_LIMIT_MIN && v <= TEXT_LIMIT_MAX ? v : DEFAULT_TEXT_LIMIT;
}

/**
 * How the account this work belongs to has long documents read: {scanPages (null = every page), scanBatch, textPart}.
 * Its own choices (Settings › Advanced), else the server's, else by provider: see the top of this file.
 */
export async function readingLimits(userId) {
  let prefs = {};
  if (userId) { try { prefs = await getPrefs(userId); } catch { /* the defaults */ } }
  const conn = await currentConnection();
  const local = !conn || conn.provider === "lmstudio";
  const whole = (v, max) => (Number.isInteger(v) && v >= 1 && v <= max ? v : null);
  const auto = { scanPages: MAX_VISION_PAGES ?? (local ? LOCAL_SCAN_PAGES : null), scanBatch: Math.min(SCAN_BATCH_MAX, SCAN_BATCH ?? (local ? LOCAL_SCAN_BATCH : HOSTED_SCAN_BATCH)) };
  return {
    local, auto,
    scanPages: prefs.scan_pages === 0 ? null : whole(prefs.scan_pages, SCAN_PAGES_MAX) ?? auto.scanPages,
    scanBatch: whole(prefs.scan_batch, SCAN_BATCH_MAX) ?? auto.scanBatch,
    textPart: TEXT_PART ?? (local ? LOCAL_TEXT_PART : HOSTED_TEXT_PART),
  };
}
/** prepareInput's options for those limits. */
export const scanOptions = (limits) => ({ scanPages: limits.scanPages, first: Math.min(FIRST_LOOK_PAGES, limits.scanBatch) });

const limitOf = (input) => (input.max_chars === undefined ? DEFAULT_TEXT_LIMIT : input.max_chars);
const cut = (text, limit) => (limit ? text.slice(0, limit) : text);

export const userContent = (input, lead) => {
  if (!input.images) return `${lead}\n\n${cut(input.text, limitOf(input))}`;
  if (!input.ocr_text) return [{ type: "text", text: lead }, ...input.images];
  const text = cut(input.ocr_text, limitOf(input));
  return [{ type: "text", text: `${lead}\n\n${SCAN_TEXT_NOTE}\n\n--- OCR text ---\n${text}\n--- end of OCR text ---` }, ...input.images];
};

/**
 * Should a scan's OCR text go to the model for the account this work belongs to? Its own choice (Settings › Advanced:
 * `scan_text` "on" / "off"), else the server's (SCAN_TEXT), where "auto" means: for a local model only. A small local
 * vision model misreads digits and skips rows that OCR gets right; the large hosted ones read the image well by
 * themselves, and for them OCR's own slips would only be something more to get wrong.
 */
export async function scanTextMode(userId) {
  let mode = SCAN_TEXT_DEFAULT;
  if (userId) { try { const v = (await getPrefs(userId)).scan_text; if (v === "on" || v === "off") mode = v; } catch { /* the default */ } }
  if (mode !== "auto") return mode;
  const conn = await currentConnection();
  return !conn || conn.provider === "lmstudio" ? "on" : "off";
}

/**
 * For a scan or a photo: run OCR now and put what it read on the input as `ocr_text`, so the model gets the words as
 * well as the picture; OCR alone loses the layout (measured: worse than the image alone), together each covers the
 * other. The same OCR result is used afterwards to highlight values on the page (locateLayout keeps it), so this costs
 * no extra OCR. Never fails a document: without usable OCR the input is unchanged.
 * @param mode "on" | "off"
 */
export async function addScanText(input, mode = "on", onPage) {
  if (!input.images || !input.ocrPages || mode === "off" || !ocrEnabled) return input;
  const located = await locateLayout(input, onPage);
  const sure = located.ocr && located.ocr.words >= SCAN_TEXT_MIN_WORDS && located.ocr.confidence >= SCAN_TEXT_MIN_CONFIDENCE;
  if (!located.layout || !sure) return input;
  // the engine's own lines; (older callers' results have none: then lines from where the boxes sit)
  const pages = (located.text ?? located.layout.map((p) => ({ n: p.n, text: layoutText(p.items ?? []) })))
    .map((p) => ({ n: p.n, text: String(p.text ?? "").trim() })).filter((p) => p.text);
  if (!pages.length) return input;
  input.ocrText = (from, to) => { // of the pages shown to the model, no others
    const shown = pages.filter((p) => p.n >= from && p.n <= to);
    return shown.length > 1 ? shown.map((p) => `[page ${p.n}]\n${p.text}`).join("\n\n") : shown[0]?.text;
  };
  input.ocr_text = input.ocrText(1, input.images.length);
  if (input.note) input.note = `${input.note}, with its OCR text`;
  return input;
}

/** How many of a schema's classification keywords appear in the text (cheap cross-check on the model's answer). */
function keywordHits(text, schemas) {
  const t = text.toLowerCase();
  const hits = {};
  for (const s of schemas) if (s.keywords?.length) hits[s.id] = s.keywords.filter((k) => t.includes(k.toLowerCase())).length;
  return hits;
}

/**
 * Decide the document type. The model scores every SPECIFIC type from 0 to 10; "generic" is not scored, it is what a document
 * becomes when nothing fits (best score below NO_FIT_SCORE). Letting the model score generic too was a bug: it gave a receipt
 * "generic 10, receipt 9" and generic won.
 *
 * Confidence = the winner's share of (winner + runner-up), so a clear 10-vs-2 win is 83% and 10-vs-1 is 91%. (A single
 * self-reported "confidence" number is useless here: the local model says 1.0 for everything, and token log-probabilities
 * are no better because the model has already decided during its reasoning.) It is also capped when a keyword count from
 * the document itself clearly points at a different type. For "generic", confidence is how surely nothing fits.
 * `suggested` is the type worth offering instead when the answer is shaky.
 */
export async function classify(input, user) {
  // every specific type the account lets auto-detect pick (each account can switch types off: Schemas tab)
  const off = new Set(await detectOff(user?.id));
  const schemas = (await listSchemas(user)).filter((s) => forModels(s) && !off.has(s.id));
  const ids = schemas.map((s) => s.id);
  if (!ids.length) return { type: "generic", confidence: 1, scores: {}, alternatives: [], suggested: null }; // nothing to choose between: no model call
  const catalog = schemas.map(catalogLine).join("\n");
  const out = await chat(
    "Score how well the document matches EACH type below, from 0 (certainly not this type) to 10 (unmistakably this type). " +
      "Be strict: give 10 only when it is clearly that type and no other type fits. Types that fit partly get a middle score. " +
      "If none of the types fits, give every type a low score.\n" + catalog,
    userContent({ ...input, text: input.text?.slice(0, 4000), ocr_text: input.ocr_text?.slice(0, 4000) }, "Score this document:"),
    {
      type: "object", additionalProperties: false, required: ["scores"],
      properties: { scores: { type: "object", additionalProperties: false, required: ids, properties: Object.fromEntries(ids.map((id) => [id, { type: "number" }])) } },
    },
    "classification",
  );
  const scores = Object.fromEntries(ids.map((id) => [id, Math.min(10, Math.max(0, Number(out.scores?.[id]) || 0))]));
  const ranked = ids.map((id) => ({ type: id, score: scores[id] })).sort((a, b) => b.score - a.score);
  const [top, second] = ranked;
  const alternatives = ranked.filter((r, i) => i > 0 && r.score >= 3).map((r) => ({ type: r.type, score: r.score, source: "model" }));

  if (!top || top.score < NO_FIT_SCORE) {
    const confidence = Math.round(((10 - (top?.score ?? 0)) / 10) * 100) / 100;
    const near = top && top.score >= 3 ? top.type : null;
    return { type: "generic", confidence, scores, alternatives: ranked.filter((r) => r.score >= 3).map((r) => ({ type: r.type, score: r.score, source: "model" })), suggested: near };
  }
  let confidence = second && top.score + second.score > 0 ? top.score / (top.score + second.score) : 1;
  let suggested = second && second.score >= 3 ? second.type : null;
  const words = input.text ?? input.ocr_text; // a scan's OCR text counts as well
  if (words) {
    const hits = keywordHits(words, schemas);
    const [topId, topHits] = Object.entries(hits).sort((a, b) => b[1] - a[1])[0] ?? [];
    if (topId && topId !== top.type && topHits >= 3 && topHits >= (hits[top.type] ?? 0) + 2) {
      confidence = Math.min(confidence, 0.6);
      suggested = topId;
      if (!alternatives.some((a) => a.type === topId)) alternatives.unshift({ type: topId, source: "keywords" });
    }
  }
  return { type: top.type, confidence: Math.round(confidence * 100) / 100, scores, alternatives, suggested };
}

const pct = (x) => `${Math.round(x * 100)}%`;

/** One type as auto-detect sees it: its id, its name, what it is, and a few of the words printed on such documents. */
export function catalogLine(s) {
  const name = s.name && s.name.toLowerCase() !== s.id.replace(/[-_]/g, " ") ? ` (${s.name})` : "";
  const what = String(s.description ?? "").trim().replace(/\s+/g, " ").slice(0, 300) || `Documents of the kind “${s.name ?? s.id}”`;
  const kw = (s.keywords ?? []).slice(0, 8).join(", ");
  return `- ${s.id}${name}: ${what}${kw ? ` Typical words: ${kw}.` : ""}`;
}
/** The types this account has switched off for auto-detect (they can still be picked by hand). */
export async function detectOff(userId) {
  if (!userId) return [];
  try { const v = (await getPrefs(userId)).detect_off; return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
}


// ---- long tables: read the header once, then the rows a few pages at a time
// One call that must emit 150+ rows lets a small model skip whole stretches of the month while everything else looks valid
// (25 of ~160 rows, say). Short calls over a couple of pages each keep every row in reach.

/** Page-aligned windows of at most `maxChars` characters (a page larger than that gets a window to itself). */
export function pageWindows(pages, maxChars) {
  const out = [];
  let cur = null;
  pages.forEach((t, i) => {
    if (cur && cur.chars + t.length <= maxChars) { cur.to = i; cur.chars += t.length; }
    else { cur = { from: i, to: i, chars: t.length }; out.push(cur); }
  });
  return out;
}

const omitKey = (schema, key) => {
  const { [key]: _drop, ...properties } = schema.properties;
  return { ...schema, properties, required: (schema.required ?? []).filter((r) => r !== key) };
};

/** Short "known so far" context from the header, so each window can resolve things like a missing year. */
const headerContext = (header) => Object.entries(header).filter(([, v]) => typeof v === "string" || typeof v === "number").slice(0, 12).map(([k, v]) => `${k}: ${v}`).join("; ").slice(0, 500);

/** How a statement-kind type without a `chunk` setting would be read in windows, or null (not a statement, or it fits one window). */
function windowsFor(def, input) {
  if (def.core?.kind !== "statement") return null;
  const array = moneyTableInSchema(def.schema);
  const cfg = array ? { array, max_chars: AUTO_WINDOW_CHARS } : null;
  return cfg && pageWindows(input.pages, cfg.max_chars).length > 1 ? cfg : null;
}
const AUTO_WINDOW_CHARS = 4500; // the built-in Statement's window

async function extractChunked(def, input, system, cfg) {
  const key = cfg.array;
  const windows = pageWindows(input.pages, cfg.max_chars);
  const first = windows[0];
  const headText = cut(input.pages.slice(0, first.to + 1).join("\n"), limitOf(input));
  const header = unmapData(omitKey(def.schema, key), await chat(system, `Extract the data from this document. Only the first pages are shown and the ${key} are extracted separately, so leave them out.\n\n${headText}`, strictify(omitKey(def.schema, key)), def.id));
  const rowSchema = { type: "object", required: [key], properties: { [key]: def.schema.properties[key] } };
  const rows = [];
  for (const w of windows) {
    const text = input.pages.slice(w.from, w.to + 1).join("\n");
    const where = w.from === w.to ? `page ${w.from + 1}` : `pages ${w.from + 1}-${w.to + 1}`;
    const lead = `This is ${where} of ${input.pages.length} of a document (${headerContext(header)}). Extract EVERY ${key} row on ${where}, in order, one entry per row. ` +
      `Never skip, merge or summarise rows. Ignore headings, summaries and totals that are not ${key} rows. If there are none on ${where}, return an empty list.`;
    const part = unmapData(rowSchema, await chat(system, `${lead}\n\n${text}`, strictify(rowSchema), `${def.id}_rows`));
    if (Array.isArray(part[key])) rows.push(...part[key]);
  }
  return { data: { ...header, [key]: rows }, parts: windows.length };
}

// ---- long documents: a few pages (or a stretch of text) at a time, every part into the whole schema (lib/parts.js)

const nf = (n) => n.toLocaleString("en-US");
const pageSpan = (a, b) => (a === b ? `page ${a}` : `pages ${a}-${b}`);

/** What the first part already says about the document, so a later one knows whose statement or which year it is reading. */
function knownFrom(def, data) {
  const core = Object.entries(computeCore(def, data) ?? {}).filter(([k, v]) => k !== "kind" && v != null).map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`);
  return [...new Set([...core, headerContext(data)])].filter(Boolean).join("; ").slice(0, 700);
}

/**
 * Read a document into its type, in as many requests as it takes. One that fits a single request is read exactly as
 * before. A part that turns out to be too much (the provider refuses the request, or the answer is cut off) is halved,
 * and so are the parts after it. Parts are read one after another: the first one tells the others what they belong to.
 *
 * When a later part fails for another reason (the provider is down, out of credit), what was read is kept, the document
 * is flagged and says which pages are missing; with `opts.whole` (the new reading would replace an earlier one) it fails.
 * @returns {{data, reading: {of, read, parts, failed: [{where, why}], differ: [{path, values, kept}]}}}  of / read: pages
 */
async function readInParts(def, input, system, limits, opts = {}) {
  const schema = strictify(def.schema);
  const scan = !!input.pageImages, limit = limitOf(input);
  let todo;
  if (scan) todo = pageRanges(1, input.read_pages, limits.scanBatch);
  else if (input.images) todo = [{ only: true }];
  else {
    // page breaks are kept as form feeds, so a part ends with a page where it can and knows which pages it holds
    const paged = input.pages?.length > 1;
    const text = cut(paged ? input.pages.join("\f") : input.text, limit);
    todo = text.length > limits.textPart ? splitText(text, limits.textPart).map((t) => ({ text: t })) : [{ only: true, text }];
  }
  const halve = (p) => {
    if (p.from) return p.to > p.from ? pageRanges(p.from, p.to, Math.ceil((p.to - p.from + 1) / 2)) : null;
    return p.text?.length >= TEXT_PART_MIN * 2 ? splitText(p.text, Math.ceil(p.text.length / 2) + 1).map((text) => ({ text })) : null;
  };
  const answers = [], failed = [], differ = [];
  let page = 1, misses = 0, total = todo.length; // `page`: where the next stretch of a paged text starts
  const partLead = (where) => {
    const known = answers.length ? knownFrom(def, answers[0]) : "";
    return `This is ${where} of a longer document that is read in parts.${known ? ` From its first part: ${known}.` : ""} ` +
      "Extract only what is printed in this part: use null (or an empty list) for anything that is not, even if you can guess it, and never add up totals yourself. " +
      "Where this part has rows of a table or list, give every one of them, in order. Headings, subtotals, totals and balances are not rows: they belong in their own fields. " +
      "If this part has no rows, return an empty list.\n\nExtract the data from this part of the document:";
  };
  while (todo.length) {
    const p = todo.shift();
    if (total > 1) opts.onProgress?.({ stage: "read", done: total - todo.length - 1, total });
    const span = p.from ? [p.from, p.to] : input.pages?.length > 1 && p.text ? [page, page + (p.text.replace(/\f$/, "").split("\f").length - 1)] : null;
    const where = span ? `${pageSpan(...span)} of ${input.page_count}` : `part ${total - todo.length} of ${total}`;
    const whole = total === 1 && !failed.length;
    const split = () => {
      const halves = halve(p);
      if (!halves) return false;
      const most = Math.max(...halves.map((h) => (h.from ? h.to - h.from + 1 : h.text.length)));
      // the parts still to come are no smaller than this one was: halve them too, rather than fail on each
      todo = [...halves, ...todo.flatMap((q) => ((q.from ? q.to - q.from + 1 : q.text.length) > most ? halve(q) ?? [q] : [q]))];
      total = answers.length + failed.length + todo.length;
      return true;
    };
    let content;
    if (p.from) {
      const images = await input.pageImages(p.from, p.to);
      if (images.reduce((n, im) => n + im.image_url.url.length, 0) > IMAGES_MAX_CHARS && split()) continue;
      content = userContent({ ...input, images, ocr_text: input.ocrText?.(p.from, p.to) }, whole ? "Extract the data from this document:" : partLead(where));
    } else if (whole) content = userContent(input, "Extract the data from this document:");
    else content = `${partLead(where)}\n\n${p.text.replace(/\f/g, "\n")}`;
    try {
      answers.push(unmapData(def.schema, await chat(system, content, schema, def.id)));
      misses = 0;
    } catch (e) {
      if (e.tooBig && split()) continue;
      if (!(e instanceof HttpError) || !answers.length || opts.whole) throw e;
      failed.push({ where: span ? pageSpan(...span) : where, why: e.message, pages: span ? span[1] - span[0] + 1 : 0 });
      if (++misses >= 2 && todo.length) { // it isn't this part: don't go on asking for the rest of a long document
        const rest = todo.splice(0);
        const last = span ? (rest.at(-1).to ?? input.page_count) : null;
        failed.push({ where: span ? pageSpan(span[1] + 1, Math.max(span[1] + 1, last)) : `the ${rest.length} parts after it`, why: "not tried after two failures in a row", pages: span ? Math.max(0, last - span[1]) : 0 });
      }
    }
    if (span && !p.from) page = span[1] + (p.text.endsWith("\f") ? 1 : 0);
  }
  const data = answers.length === 1 ? answers[0]
    : mergeParts(def.schema, answers, { last: [def.core?.total, def.core?.ending_balance], onDiffer: (path, values, kept) => differ.push({ path, values, kept }) });
  const of = input.page_count || 0;
  return { data, reading: { of, read: Math.max(0, (scan ? input.read_pages : of) - failed.reduce((n, f) => n + f.pages, 0)), parts: answers.length, failed: failed.map(({ where, why }) => ({ where, why })), differ: differ.filter((d) => isKeyValue(def, d.path)) } };
}
/** One of the values the dashboard uses: those are worth a word when two parts of a document disagree on them. */
const isKeyValue = (def, path) => ["number", "date", "due_date", "period_start", "period_end", "total", "ending_balance", "currency"].some((k) => def.core?.[k] === path);

/** What a person should know about how a long document was read. `pages` / `parts` mark them for lib/retype.js and scripts/reverify.mjs, which can't work them out again. */
function readingWarnings(reading, input, located) {
  const out = [];
  if (input.kind === "pdf-scan" && input.read_pages < input.page_count) {
    out.push({ path: "", pages: true, message: `Only the first ${input.read_pages === 1 ? "page" : `${nf(input.read_pages)} pages`} of this ${nf(input.page_count)}-page scan ${input.read_pages === 1 ? "was" : "were"} read by the model (Settings › Advanced › Pages of a scan to read).${located.layout ? " The text of the other pages can be searched, but no values were taken from them." : ""}` });
  }
  for (const f of reading.failed) out.push({ path: "", pages: true, message: `Not read: ${f.where} (${f.why})` });
  for (const d of reading.differ) {
    out.push({ path: d.path, parts: true, message: `Different parts of this document give different values (${d.values.slice(0, 4).join(", ")}${d.values.length > 4 ? ", …" : ""}); kept ${d.kept}. If the file holds several documents, upload them separately.` });
  }
  return out;
}

/**
 * Where each word sits on the page, for highlighting: the PDF's own text layer when it has one, otherwise OCR.
 * OCR never fails a document; on any problem the result is just "no layout" plus the reason.
 * @returns {Promise<{layout: Array|null, source?: "text"|"ocr", ocr?: {words:number, confidence:number}, error?: string}>}
 */
export function locateLayout(input, onPage) {
  // kept on the input: OCR runs once for a document, whether it is first needed for the model (addScanText) or for highlighting
  return (input.located ??= (async () => {
    if (input.layout) return { layout: input.layout, source: "text" };
    if (!input.ocrPages) return { layout: null };
    if (!ocrEnabled) return { layout: null, error: "OCR is turned off" };
    try {
      const r = await recognizePages(await input.ocrPages(), onPage);
      if (r.skipped.length) console.warn(`OCR skipped page${r.skipped.length > 1 ? "s" : ""} ${r.skipped.join(", ")}`);
      if (!r.words) return { layout: null, error: "OCR found no readable text on the page" };
      return { layout: r.layout, text: r.text, source: "ocr", ocr: { words: r.words, confidence: r.confidence } };
    } catch (e) {
      console.warn("OCR failed:", e.message);
      return { layout: null, error: e.message };
    }
  })());
}

/**
 * Checks on extracted data, shared by new uploads and by scripts/reverify.mjs for stored documents.
 * Mutates nothing. `located` is the result of locateLayout.
 */
export function verifyExtraction(def, data, input, located) {
  const v = validate(def.schema, data);
  const checkWarnings = runChecks(def, data).map((w) => ({ ...w, check: true }));
  const warnings = [...v.warnings, ...checkWarnings];
  const limit = limitOf(input);
  if (input.text && limit && input.text.length > limit) {
    warnings.push({ path: "", message: `Only the first ${limit.toLocaleString("en-US")} characters of this document were sent to the model` });
  }
  const core = computeCore(def, data);

  let grounding = { status: "unavailable" };
  if (located.layout) {
    grounding = groundData(data, located.layout);
    if (grounding.status === "ok") {
      grounding.source = located.source;
      if (located.ocr) grounding.ocr = located.ocr;
      if (core) {
        for (const k of ["vendor", "number", "date", "total"]) {
          const p = def.core?.[k];
          if (p && getPath(data, p) != null && grounding.missing.includes(p)) {
            warnings.push({
              path: p,
              message: located.source === "ocr"
                ? "OCR did not find this value on the page (OCR can misread print); check it against the source"
                : "This value was not found in the document text; check it against the source",
            });
          }
        }
      }
    }
  }
  if (grounding.status !== "ok") {
    grounding = {
      status: "unavailable", fields: {}, attempted: 0, found: 0, missing: [],
      reason: input.kind === "text" ? "Plain-text uploads have no page to highlight"
        : input.kind === "office" ? "Spreadsheets, documents and databases are read as text, so there is no page to highlight"
        : input.kind === "markup" ? "Web pages and XML files are read as text, so there is no page to highlight"
        : located.error ? `Values could not be located on the page: ${located.error}`
        : "Scanned PDFs and images have no text layer, so field locations are unavailable",
    };
  }
  return { v, checkWarnings, warnings, core, grounding };
}

/** Why a document should be looked at by a person (empty = it is fine). */
export function reviewReasons(classification, v, checkWarnings, reading = null) {
  const reasons = [];
  if (reading?.failed?.length) reasons.push(`Part of this document could not be read (${reading.failed.map((f) => f.where).join(", ")}). Use Read again to try once more.`);
  if (classification?.routed_to_generic) { // results stored before the type was kept when unsure
    reasons.push(`Not sure what this is (${pct(classification.confidence)} sure it is "${classification.type}"). Pick the right type to re-extract.`);
  } else if (classification?.uncertain) {
    const hint = classification.suggested ? ` (it may be "${classification.suggested}")` : "";
    reasons.push(classification.type === "generic"
      ? `No specific type matched well${hint}. It was read as a generic document; pick a type if one fits.`
      : `Detected as "${classification.type}" but only ${pct(classification.confidence)} sure${hint}. Change the type if that is wrong.`);
  }
  if (v.errors.length && classification?.method !== "none") reasons.push(`${v.errors.length} required value${v.errors.length > 1 ? "s" : ""} missing or invalid`);
  // `soft`: worth saying on the document, not worth a person's review (e.g. a statement for several accounts)
  if (checkWarnings.some((w) => w.missing)) reasons.push("Transactions may be missing: the balances on this statement do not follow from its rows. Check the highlighted spot, or use Read again.");
  if (checkWarnings.some((w) => !w.missing && !w.soft)) reasons.push("The numbers on this document do not add up");
  return reasons;
}

/**
 * @param opts.threshold  override CLASSIFY_THRESHOLD
 * @param opts.maxChars   override the account's text limit (null = no limit)
 * @param opts.scanText   "on" | "off": whether a scan's OCR text goes to the model (default: scanTextMode)
 * @param opts.whole      fail when a part of a long document can't be read, instead of keeping the parts that could
 * @param opts.onProgress called with {stage: "ocr"|"read", done, total} while a long document is being read
 * @param opts.noAi       the document is kept away from AI: its text and, when that needs no model, its values (see readWithoutAi)
 * @param opts.keepUnread when the model can't be reached or fails, return the document with its text and no values, and
 *   `_unread`: {why, retry, offline}, instead of failing: the file itself is fine and must not be lost
 * @param opts.def        read with this definition instead of a stored type (a draft being tried); with opts.dry nothing is saved
 * @returns the record fields for a result (everything except id/owner/filename/created)
 */
export async function extract(buf, mime, schemaId, user, opts = {}) {
  const started = Date.now();
  if (opts.noAi) return readWithoutAi(buf, mime, schemaId, user, { ...opts, started });
  const limits = await readingLimits(user?.id);
  const input = await prepareInput(buf, mime, scanOptions(limits)); // a file that can't be opened at all fails here
  try { return await readWithModel(input, mime, schemaId, user, limits, { ...opts, started }); }
  catch (e) {
    if (!opts.keepUnread) throw e;
    if (!(e instanceof HttpError)) console.error(e);
    const why = e instanceof HttpError ? e.message : "Something went wrong while reading it";
    const out = await withoutValues(input, mime, TEXT_ONLY, user, { started, onOcr: ocrProgress(input, opts) });
    return { ...out, _unread: { why, retry: worthRetrying(e), offline: e.offline === true } };
  }
}
const ocrProgress = (input, opts) => (input.page_count > 1 ? (done) => opts.onProgress?.({ stage: "ocr", done, total: input.page_count }) : undefined);

/** HL7 v2 / FHIR / C-CDA / X12 are machine-readable standards: parsed exactly instead of asking the model. Null: it isn't one. */
function parsedExactly(input, mime, base, started) {
  const ehr = input.kind === "text" ? parseEhr(input.text) : null;
  return ehr && {
    ...base, schema_id: ehr.schema_id, schema_name: ehr.schema_name, auto_detected: true,
    note: "parsed directly, no model used", classification: { method: "parser", type: ehr.schema_id, confidence: 1 },
    needs_review: false, review_reasons: [], duration_ms: Date.now() - started, data: ehr.data,
    _text: documentText(input, null, mime), // not stored on the record: lib/jobs.js saves it as the text index
  };
}

/** A document with its text (OCR for scans and photos) and no values, as type `typeId`. */
async function withoutValues(input, mime, typeId, user, { started, onOcr }) {
  const def = await getSchema(typeId, user);
  const located = await locateLayout(input, onOcr);
  const scan = input.kind === "pdf-scan" || input.kind === "image";
  const note = !scan ? input.kind === "pdf-text" ? null : input.note ?? null
    : located.layout ? `text recognized with OCR${input.page_count > 1 ? ` (${input.page_count} pages)` : ""}`
    : `no text to search: ${located.error ?? "nothing readable was found"}`;
  return { page_count: input.page_count, note, ...blankFields(def, { rev: schemaRev(def) }), duration_ms: Date.now() - started, _text: documentText(input, located, mime) };
}

/**
 * A document kept away from AI: opened, its text taken (OCR runs on this server), and stored with empty fields to fill in
 * by hand, of the type picked for it or "Text only". Two kinds of file give up their values without a model all the same:
 * healthcare formats (parsed exactly), and a table whose columns were matched to a type before.
 */
async function readWithoutAi(buf, mime, schemaId, user, opts) {
  const { started } = opts;
  const input = await prepareInput(buf, mime, { first: 0 });
  input.max_chars = null;
  const base = { page_count: input.page_count, duration_ms: 0 };
  const exact = schemaId === "auto" ? parsedExactly(input, mime, base, started) : null;
  if (exact) return exact;
  const table = input.kind === "text" && TABLE_MIMES.has(mime) ? readTable(input.text, mime) : null;
  if (table) {
    const id = schemaId === "auto" || schemaId === TEXT_ONLY ? (await savedLayout(user, table.signature))?.schema_id : schemaId;
    const def = id ? await getSchema(id, user).catch(() => null) : null; // that type may have been deleted
    const tableRead = def && await readTableAs(def, table, user, { savedOnly: true });
    if (tableRead) return finishReading(def, tableRead.data, input, mime, { base, started, tableRead, notes: ["read as a table with your saved column matching, no model used"], classification: { method: "table", type: def.id, confidence: 1 }, detected: schemaId === "auto" });
  }
  return withoutValues(input, mime, schemaId === "auto" ? TEXT_ONLY : schemaId, user, { started, onOcr: ocrProgress(input, opts) });
}

/** Read prepared input with the account's model. Takes the same options as extract(). */
async function readWithModel(input, mime, schemaId, user, limits, opts) {
  const { started } = opts;
  const threshold = opts.threshold ?? CLASSIFY_THRESHOLD;
  const onOcr = ocrProgress(input, opts);
  input.max_chars = opts.maxChars !== undefined ? opts.maxChars : await textLimitFor(user?.id);
  if (input.images) await addScanText(input, opts.scanText ?? await scanTextMode(user?.id), onOcr); // a scan or photo: its OCR text goes to the model with the image
  const base = { page_count: input.page_count, duration_ms: 0 };

  if (opts.def) schemaId = opts.def.id; // a definition handed in (trying an unsaved type on a document): no detection, nothing looked up
  const exact = schemaId === "auto" ? parsedExactly(input, mime, base, started) : null;
  if (exact) return exact;

  let classification = { method: "manual", type: schemaId, confidence: 1 };
  let detected = false;
  const notes = input.note ? [input.note] : [];
  // CSV / TSV that is a real table: its rows are copied over, not read by the model (lib/table.js)
  const table = input.kind === "text" && TABLE_MIMES.has(mime) ? readTable(input.text, mime) : null;
  if (table && schemaId === "auto") {
    // a layout already matched to a type is that type: no classification needed
    const known = await savedLayout(user, table.signature);
    if (known) {
      try {
        await getSchema(known.schema_id, user);
        schemaId = known.schema_id;
        detected = true;
        classification = { method: "table", type: schemaId, confidence: 1 };
      } catch { /* that type was deleted: detect as usual */ }
    }
  }
  if (schemaId === "auto") {
    detected = true;
    const c = await classify(input, user);
    classification = { method: "auto", ...c, threshold };
    schemaId = c.type; // always read the document as what was detected; an unsure answer is flagged, never discarded
    if (c.confidence < threshold) {
      classification.uncertain = true;
    }
  }

  const def = opts.def ?? await getSchema(schemaId, user);
  const system = `${BASE_SYSTEM}\nDocument type: ${def.name}.${def.instructions ? `\n${def.instructions}` : ""}`;
  let data, tableRead = null, reading = null;
  if (table) {
    tableRead = await readTableAs(def, table, user, { remap: opts.remap, dry: opts.dry });
    if (tableRead) {
      data = tableRead.data;
      input.max_chars = null; // every row was read, whatever the account's text limit
      const n = tableRead.info.rows;
      notes.push(`read as a table (${n} row${n === 1 ? "" : "s"}): ${tableRead.info.mapping_source === "saved" ? "saved column matching, no model used" : tableRead.info.mapping_source === "you" ? "your column matching" : "columns matched by the model and saved for files laid out the same way"}`);
    } else {
      notes.push(`the columns don't fit ${def.name}, so the model read it as text`);
    }
  }
  const cfg = def.chunk && input.pages && def.schema.properties?.[def.chunk.array] ? def.chunk : null;
  if (tableRead) {
    // done above
  } else if (cfg && pageWindows(input.pages, cfg.max_chars).length > 1) {
    const r = await extractChunked(def, input, system, cfg);
    data = r.data;
    notes.push(`long table read in ${r.parts} parts`);
  } else {
    const r = await readInParts(def, input, system, limits, opts);
    data = r.data;
    reading = r.reading;
    if (reading.parts > 1) notes.push(`read in ${reading.parts} parts`);
    // A statement of a type without its own `chunk` setting, read in one go: when its balances then show that rows were
    // lost, read it once more a few pages at a time and keep whichever reading is missing less. Costs nothing when the
    // first reading is complete (`"chunk": false` on the type turns it off).
    const again = def.chunk === undefined && input.pages ? windowsFor(def, input) : null;
    if (again) {
      normalizeData(def.schema, data);
      const lost = (d) => runChecks(def, d).filter((w) => w.missing).length;
      const before = lost(data);
      if (before) {
        try {
          const r = await extractChunked(def, input, system, again);
          normalizeData(def.schema, r.data);
          if (lost(r.data) < before) { data = r.data; notes.push(`the first reading lost rows, so it was read again in ${r.parts} parts`); }
        } catch (e) { if (!(e instanceof HttpError)) throw e; console.warn("second, windowed reading failed:", e.message); } // the first reading stands (flagged)
      }
    }
  }
  return finishReading(def, data, input, mime, { base, started, tableRead, reading, notes, classification, detected, onOcr });
}

/** The record fields for values that were read: tidied, checked against the type, the arithmetic and the page. */
async function finishReading(def, data, input, mime, { base, started, tableRead = null, reading = null, notes = [], classification, detected, onOcr }) {
  normalizeData(def.schema, data); // e.g. "2026-05-4" -> "2026-05-04": a cosmetic slip, not an error to show the user
  if (def.schema.properties?.document_type) data.document_type = def.schema.properties.document_type.const ?? def.id;

  // ---- verification: schema rules, arithmetic, and whether the values actually appear on the page
  const located = await locateLayout(input, onOcr);
  const { v, checkWarnings, warnings, core, grounding } = verifyExtraction(def, data, input, located);
  if (reading) warnings.push(...readingWarnings(reading, input, located));
  if (tableRead) {
    warnings.push(...tableRead.warnings.map((w) => ({ ...w, table: true }))); // from copying cells; kept by scripts/reverify.mjs
    grounding.reason = "Tables are copied cell by cell, so there is no page to highlight; the Table view shows the rows as they are in the file";
  }
  const reasons = reviewReasons(classification, v, checkWarnings, reading);

  return {
    ...base, schema_id: def.id, schema_name: def.name, schema_rev: schemaRev(def), auto_detected: detected,
    note: notes.join("; ") || null, classification, needs_review: reasons.length > 0, review_reasons: reasons,
    validation: { errors: v.errors, warnings }, core, grounding, duration_ms: Date.now() - started, data,
    ...(tableRead ? { table: tableRead.info } : {}),
    ...(reading && (reading.parts > 1 || reading.read < reading.of) ? { reading: { of: reading.of, read: reading.read, parts: reading.parts, failed: reading.failed } } : {}),
    _text: documentText(input, located, mime), // not stored on the record: lib/jobs.js saves it as the text index
  };
}

/**
 * Read a table into a type with the saved column matching for its layout, or one the model makes now (and that is then
 * saved). Null when the type holds no rows or the model says the rows don't fit it (that answer is saved too, so the
 * model isn't asked again for the same layout).
 */
async function readTableAs(def, table, user, { remap = false, dry = false, savedOnly = false } = {}) {
  if (!takesRows(def)) return null;
  if (remap && !dry) await forgetMapping(user, def.id, table.signature);
  let entry = remap ? null : await savedMapping(user, def.id, table.signature, def);
  let source = entry ? (entry.source === "you" ? "you" : "saved") : "model";
  if (!entry && savedOnly) return null; // matching the columns would take a model
  if (!entry) {
    const targets = tableTargets(def.schema);
    const raw = await chat(MAPPING_SYSTEM, mappingPrompt(def, table, targets), mappingSchema(table.header, targets), "table_mapping", { maxTokens: 8000, light: true });
    const clean = cleanMapping(raw, table.header, targets);
    entry = { schema_id: def.id, signature: table.signature, schema_hash: schemaHash(def.schema), header: table.header, source: "model", ...clean };
    if (!dry) await saveMapping(user, entry); // `dry`: a trial of an unsaved type leaves nothing behind
  }
  if (!entry.fits) return null;
  const r = applyMapping(def, table, entry);
  return {
    data: r.data, warnings: r.warnings,
    info: { ...r.info, signature: table.signature, header: table.header, delimiter: table.delimiter, mapping: entry.columns, mapping_source: source },
  };
}
