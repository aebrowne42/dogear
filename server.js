import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { getDocumentProxy, renderPageAsImage } from "unpdf";
import { llmHealth, DEFAULT_TEXT_LIMIT, TEXT_LIMIT_MIN, TEXT_LIMIT_MAX } from "./lib/extract.js";
import { listSchemas, saveCustomSchema, deleteCustomSchema, getSchema, deleteSchemasFor, schemaRev, HttpError } from "./lib/schemas.js";
import { ALLOWED_EXTENSIONS, assertAllowedName, detectMime, decodeText, MAX_UPLOAD_BYTES } from "./lib/filetypes.js";
import { readTable, targetChoices, checkHandMapping, saveMapping, schemaHash } from "./lib/table.js";
import { listResults, getResult, updateResult, deleteResult, deleteAllFor, countByOwner, readSource, readPageCache, writePageCache, readRecordsShared, findByHash, sha256, backfillHashes, isPrivateCopy, isKeptFromAi } from "./lib/store.js";
import { TEXT_ONLY, aiAllowed, assertAiAllowed, blankFields } from "./lib/noai.js";
import { startRetries, noteReading, retryNow, readNow } from "./lib/retry.js";
import { buildDashboard } from "./lib/dashboard.js";
import { buildHome, sanitizeLayout, DEFAULT_LAYOUT } from "./lib/home.js";
import { getPrefs, setPref, deletePrefs, keepsUploadsFromAi } from "./lib/prefs.js";
import { buildCatalog, sanitizeSpec, runSpec, profileSpec, trendSpec, sanitizeReports } from "./lib/explore.js";
import { askLibrary, askTrend } from "./lib/ask.js";
import { buildInsights, relatedTo } from "./lib/insights.js";
import { summarizeRecord } from "./lib/summarize.js";
import { editPatch, revertPatch } from "./lib/edit.js";
import { libraryWorkbook } from "./lib/export.js";
import { XLSX_TYPE } from "./public/xlsx.js";
import { buildCompare, parseSides } from "./lib/compare.js";
import { buildAlerts, digestHtml } from "./lib/digest.js";
import { sanitizeDigest, publicDigest, digestFor, digestMessage, startScheduler } from "./lib/schedule.js";
import { deliver } from "./lib/notify.js";
import { smtpConfig } from "./lib/smtp.js";
import { WIDGETS } from "./lib/home.js";
import { buildIdeas } from "./lib/ideas.js";
import { authenticate, assertSameOrigin, login, logout, register, sessionCookie, clearCookie, requireAdmin } from "./lib/auth.js";
import { serverSettings, setRegistration } from "./lib/serversettings.js";
import { listUsers, createUser, updateUser, deleteUser, setPassword, getUserById, verifyPassword, generatePassword } from "./lib/users.js";
import { destroyUserSessions, createSession } from "./lib/sessions.js";
import { normalizeTags, parseTagParam, matchesTags, tagCounts, suggestTags } from "./lib/tags.js";
import { suggestSchema } from "./lib/suggest.js";
import { llmScope, listModels, DEFAULT_MODELS, defaultModel, DEFAULT_LOCAL_URL, DEFAULT_LOCAL_MODEL } from "./lib/llm.js";
import { PROVIDERS, ORG, publicConnection, savedConnections, storedKey, setConnection, stopConnection, forgetProvider, deleteConnection, checkConnectionInput, normalizeBaseUrl, offeredOrgConnection, usesOrgConnection, chooseOrgConnection } from "./lib/connections.js";
import { ensureAdmin } from "./lib/bootstrap.js";
import { submitJob, submitTask, getJob, activeJobFor, beingRead, listJobs, setJobHooks, resumeUploads, queuedWithHash, RATE_PER_HOUR } from "./lib/jobs.js";
import { syncTexts } from "./lib/textindex.js";
import { readText } from "./lib/doctext.js";
import { searchPassages, filterDocs, indexStatus, countMatchingDocs, bestDocuments, findDocuments } from "./lib/retrieve.js";
import { needsIndex, indexDocuments } from "./lib/indexer.js";
import { routeQuestion, answerTarget, passagesAllowed, consentKey, answerFromPassages, quoteRects, answerEachDocument, isWideQuestion } from "./lib/answer.js";
import { embeddingTarget, embeddingModels, embeddingStatus, embedDocuments, semanticRank, forgetVectors } from "./lib/embed.js";
import { ocrEnabled } from "./lib/ocr.js";
import { listTokens, createToken, revokeToken, revokeTokensFor } from "./lib/tokens.js";
import { cleanDefinition, lintDefinition, typeSimilarity } from "./lib/typecheck.js";
import { recheckType, typeUsage, cleanRenames } from "./lib/retype.js";
import { extract, detectOff, scanTextMode, SCAN_TEXT_DEFAULT, readingLimits, SCAN_PAGES_MAX, SCAN_BATCH_MAX } from "./lib/extract.js";
import { startInbox, setAside, inboxEnabled, inboxFolderName } from "./lib/inbox.js";
import { INBOX_DIR } from "./lib/paths.js";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { EVENTS as WEBHOOK_EVENTS, MAX_HOOKS, listHooks, addHook, updateHook, removeHook, testHook, emitDocument } from "./lib/webhooks.js";

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const BASE_PATH = (process.env.BASE_PATH || "").replace(/\/+$/, ""); // e.g. /library: also answer under this prefix (the page's URLs are relative)

const DRAIN_MAX_BYTES = 500 * 1024 * 1024;
async function readBody(req, limit = MAX_UPLOAD_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limit) { chunks.push(chunk); continue; }
    // Too big: keep reading (and dropping) the rest before answering. Answering mid-upload closes the connection under the
    // browser, which then reports only "connection reset" instead of this message. Past DRAIN_MAX_BYTES, just cut it off.
    if (size > DRAIN_MAX_BYTES) break;
  }
  if (size > limit) throw new HttpError(413, `That file is ${mb(size)}${size > DRAIN_MAX_BYTES ? " or more" : ""}; the largest file accepted is ${mb(limit)}`);
  return Buffer.concat(chunks);
}
const mb = (n) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0).replace(/\.0$/, "")} MB`;

const readJson = async (req, limit = 1024 * 1024) => {
  try {
    return JSON.parse((await readBody(req, limit)).toString("utf8"));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Invalid JSON body");
  }
};

function send(res, status, body, type = "application/json", extra = {}) {
  res.writeHead(status, {
    "Content-Type": type, "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", ...extra,
  });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

// The page and its scripts. Scripts only from this origin (no inline script), so injected markup can't run code.
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/fields.js": ["fields.js", "text/javascript; charset=utf-8"],
  "/xlsx.js": ["xlsx.js", "text/javascript; charset=utf-8"],
  "/theme.js": ["theme.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
  "/fonts/inter-latin.woff2": ["fonts/inter-latin.woff2", "font/woff2"],
  "/fonts/inter-latin-ext.woff2": ["fonts/inter-latin-ext.woff2", "font/woff2"],
};

const assets = new Map(); // file -> {sig, raw, gzip, etag}; re-read when the file on disk changes
async function staticAsset(file) {
  const url = new URL(`./public/${file}`, import.meta.url);
  const st = await stat(url), sig = `${st.mtimeMs}:${st.size}`;
  let a = assets.get(file);
  if (a?.sig !== sig) {
    const raw = await readFile(url);
    a = { sig, raw, gzip: gzipSync(raw), etag: `"${createHash("sha256").update(raw).digest("base64url").slice(0, 22)}"` };
    assets.set(file, a);
  }
  return a;
}

const publicSchema = ({ id, name, description, instructions, keywords, core, chunk, builtin, manual, schema }) =>
  ({ id, name, description, instructions, keywords, core, chunk, builtin, ...(manual ? { manual } : {}), schema }); // manual: never read by a model

/** Save a type and bring its documents in line with it (no model call): what a save from the page or the API does. */
async function saveType(user, body) {
  const renames = cleanRenames(body?.renames);
  const saved = await saveCustomSchema(body, user);
  const documents = await recheckType(user, saved, { previous: saved.previous, renames });
  return { ...publicSchema(saved), notes: saved.notes, documents };
}
/** The account's other types that auto-detect may pick (for noticing look-alikes). */
async function detectable(user, exceptId) {
  const off = new Set(await detectOff(user.id));
  return (await listSchemas(user)).filter((x) => x.id !== "generic" && !x.manual && x.id !== exceptId && !off.has(x.id));
}
const TRY_MAX_BYTES = MAX_UPLOAD_BYTES;
const meView = (u) => ({ id: u.id, username: u.username, role: u.role, admin: u.admin, must_change_password: u.must_change_password, max_upload_bytes: MAX_UPLOAD_BYTES, uploads_per_hour: u.admin ? null : RATE_PER_HOUR });
// List entries: no dashboard-only facts, no search index.
const listView = ({ facts, search, ...rest }) => rest;

// Explore needs the full records (table rows, every field), not just list metadata. Read once per request.
async function exploreContext(user, all) {
  const schemas = await listSchemas(user);
  const records = await readRecordsShared(all), byType = {}; // `all` came from listResults(user): only the user's own
  for (const m of all) if (records[m.id]) (byType[m.schema_id] ??= []).push(records[m.id]);
  return { catalog: buildCatalog(schemas, all, byType), records };
}
/**
 * What a model is told about the library when a question becomes a report: types, fields and tags, never values. Field
 * labels can come off a document (a free-form list) and tags are typed for one, so documents kept away from AI are left out
 * of it. The report itself runs here, over all of them.
 */
async function catalogForModel(user, all) {
  const open = all.filter(aiAllowed);
  return { catalog: (await exploreContext(user, open)).catalog, tags: tagCounts(open) };
}
// "Ask your documents" settings: may passages go to the AI provider ("allow" / "deny" / unset = local models only), and
// optional search by meaning with an embedding model.
function sanitizeRag(v, strict = false) {
  const o = v && typeof v === "object" ? v : {};
  const consent = ["allow", "deny"].includes(o.consent) ? o.consent : null;
  if (strict && o.consent != null && !consent) throw new HttpError(400, "consent must be allow, deny or null");
  const e = o.embeddings && typeof o.embeddings === "object" ? o.embeddings : {};
  const model = typeof e.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/.test(e.model) ? e.model : null;
  if (strict && e.model && !model) throw new HttpError(400, "Bad embedding model name");
  const provider = typeof o.consent_provider === "string" && /^(org:)?[a-z]{2,20}$/.test(o.consent_provider) ? o.consent_provider : null;
  return { consent, ...(consent === "allow" && provider ? { consent_provider: provider } : {}), embeddings: { enabled: e.enabled === true, model } };
}
/** Which documents a question may draw on: type, tags, specific documents, document date. */
function sanitizeAskFilters(f) {
  const o = f && typeof f === "object" ? f : {};
  const iso = (x) => (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : undefined);
  return {
    type: typeof o.type === "string" && o.type ? o.type.slice(0, 64) : undefined,
    tags: normalizeTags(Array.isArray(o.tags) ? o.tags : []), match: o.match === "all" ? "all" : "any",
    ids: Array.isArray(o.ids) ? o.ids.filter((x) => typeof x === "string").slice(0, 200) : undefined,
    from: iso(o.from), to: iso(o.to),
  };
}
const MAX_DISMISSED = 1000;
const digestSendTimes = new Map(); // user id -> last "send a test now" (ms)

/** Auto-summary per document type: an explicit choice for the type wins, otherwise the general switch (also covers types added later). */
const wantsSummary = (prefs, schemaId) => {
  const pick = prefs.auto_summarize_types?.[schemaId];
  return typeof pick === "boolean" ? pick : prefs.auto_summarize === true;
};
const SUMMARY_TYPE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function sanitizeSummaryTypes(v) {
  if (v == null) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "auto_summarize_types must be an object of type id -> true/false");
  const out = {};
  for (const [k, b] of Object.entries(v).slice(0, 500)) {
    if (!SUMMARY_TYPE_RE.test(k) || typeof b !== "boolean") throw new HttpError(400, `Bad auto_summarize_types entry: ${k}`);
    out[k] = b;
  }
  return Object.keys(out).length ? out : null;
}

/** A whole number from 1 to `max`, or null = automatic (`zero`: 0 is allowed too and means no limit). */
function checkPages(v, max, what, zero = false) {
  if (v === null || (zero && v === 0) || (Number.isInteger(v) && v >= 1 && v <= max)) return v;
  throw new HttpError(400, `${what} must be a whole number from 1 to ${max.toLocaleString("en-US")}${zero ? ", 0 for every page" : ""}, or null (automatic)`);
}
/** Characters of a document sent to the model: null = the server default, 0 = no limit, otherwise a whole number in range. */
function checkTextLimit(v) {
  if (v === null || v === 0) return v;
  if (!Number.isInteger(v) || v < TEXT_LIMIT_MIN || v > TEXT_LIMIT_MAX) {
    throw new HttpError(400, `The text limit must be a whole number from ${TEXT_LIMIT_MIN.toLocaleString("en-US")} to ${TEXT_LIMIT_MAX.toLocaleString("en-US")} characters, or no limit`);
  }
  return v;
}

/** Summarize one document in the model queue. `internal`: queued by the server itself (after an upload). */
const summaryRef = (id) => `summary:${id}`;
function queueSummary(user, id, internal = false) {
  return submitTask({ user, label: "summary", internal, ref: summaryRef(id), run: async () => {
    const summary = await summarizeRecord(await getResult(id, user));
    await updateResult(id, user, { summary });
    return { id, summary };
  } });
}

/**
 * Keep a document away from AI from now on, or allow it again. What a model read off it before stays (that can't be taken
 * back); its embedding vectors go, and work still queued for it is refused when its turn comes.
 */
async function markNoAi(user, id, on) {
  await updateResult(id, user, (r) => (on ? { no_ai: true, unread: undefined } : { no_ai: undefined }));
  if (on) forgetVectors(id); else await autoEmbed(user);
}

/** Make the account's missing embeddings, in the background lane. It takes whatever is missing when it starts, so one
 * waiting run is enough however many documents arrive meanwhile. */
function queueEmbeddings(user, target) {
  return submitTask({ user, label: "embeddings", lane: "background", ref: "embeddings", run: async (progress) => embedDocuments(target, await listResults(user), progress) });
}
/** After a document is stored: its embeddings, when the account searches by meaning and allows sending passages. */
async function autoEmbed(user) {
  const rag = sanitizeRag((await getPrefs(user.id)).rag);
  if (!rag.embeddings.enabled) return;
  const target = await embeddingTarget(user, rag.embeddings.model);
  if (!target?.model || !passagesAllowed(await answerTarget(user), rag)) return;
  if (!activeJobFor(user, "embeddings", "queued")) queueEmbeddings(user, target);
}

// asking each matching document: how many by default, and at most (each is a model call)
const EACH_DEFAULT = 20, EACH_MAX = 50;

const IMAGE_HEADERS = { "Cache-Control": "private, max-age=300", "Content-Security-Policy": "default-src 'none'" };

/** PNG of one page of a stored PDF (cached on disk), or the stored image itself for image uploads. */
async function pageImage(rec, n) {
  const src = rec.source;
  if (!src || !(src.mime === "application/pdf" || src.mime.startsWith("image/"))) throw new HttpError(404, "This document has no page images");
  if (!Number.isInteger(n) || n < 1 || n > Math.max(1, src.pages ?? 1)) throw new HttpError(404, "No such page");
  if (src.mime.startsWith("image/")) return { type: src.mime, body: await readSource(rec.id) };
  let png = await readPageCache(rec.id, n);
  if (!png) {
    const pdf = await getDocumentProxy(new Uint8Array(await readSource(rec.id)));
    png = Buffer.from(await renderPageAsImage(pdf, n, { canvasImport: () => import("@napi-rs/canvas"), scale: 1.6 }));
    await writePageCache(rec.id, n, png);
  }
  return { type: "image/png", body: png };
}

// ---------------------------------------------------------------- AI provider connections: an account's own, or the organization's (owner "org")
const connectionView = async (owner) => ({
  connection: await publicConnection(owner),
  saved: await savedConnections(owner), // each provider set up before, so switching back needs no key typed again
  providers: Object.entries(PROVIDERS).map(([id, x]) => ({
    id, label: x.label, key: x.key, default_model: DEFAULT_MODELS[id],
    ...(id === "lmstudio" ? { default_base_url: DEFAULT_LOCAL_URL ?? "http://localhost:1234/v1" } : {}),
  })),
});
/** Check a provider, key and model against the provider itself, then save it as `owner`'s connection in use. */
async function saveConnection(owner, body, afterSave) {
  const provider = String(body.provider ?? ""), model = String(body.model ?? "").trim();
  if (!PROVIDERS[provider]) throw new HttpError(400, `Choose a provider: ${Object.keys(PROVIDERS).join(", ")}`);
  const baseUrl = provider === "lmstudio" ? normalizeBaseUrl(body.base_url) : null;
  const clearKey = provider === "lmstudio" && body.clear_key === true; // drop a stored LM Studio token
  const apiKey = typeof body.api_key === "string" && body.api_key.trim() ? body.api_key.trim() : null;
  const key = apiKey ?? (clearKey ? null : await storedKey(owner, provider));
  checkConnectionInput({ provider, model, api_key: key, base_url: baseUrl }, { keyRequired: PROVIDERS[provider].key === "required" });
  const models = await listModels(provider, key, baseUrl); // proves the key / address works before it is stored
  if (models.length && !models.some((x) => x.id === model)) {
    throw new HttpError(400, provider === "lmstudio" ? `LM Studio at ${baseUrl} has no model "${model}"` : `This key can't use the model "${model}"`);
  }
  const connection = await setConnection(owner, { provider, model, api_key: apiKey ?? undefined, base_url: baseUrl, clear_key: clearKey });
  await afterSave?.();
  return { connection, saved: await savedConnections(owner) };
}
/** The rest of a connection's routes, after its prefix: "" (GET, DELETE), "/saved/<provider>" (DELETE), "/models" (POST). Null: no such route. */
async function connectionRoute(owner, rest, m, req) {
  let match;
  if (rest === "" && m === "GET") return connectionView(owner);
  if (rest === "" && m === "DELETE") { await stopConnection(owner); return { connection: null, saved: await savedConnections(owner) }; } // keeps the saved keys
  if (m === "DELETE" && (match = rest.match(/^\/saved\/([a-z]+)$/))) {
    if (!PROVIDERS[match[1]]) throw new HttpError(404, "No such provider");
    await forgetProvider(owner, match[1]); // its key too
    return { connection: await publicConnection(owner), saved: await savedConnections(owner) };
  }
  if (m === "POST" && rest === "/models") {
    // The models a key (or an LM Studio server) offers: a key typed into the form, or the stored one for the same provider.
    const body = await readJson(req);
    const provider = String(body.provider ?? "");
    if (!PROVIDERS[provider]) throw new HttpError(400, "Choose a provider");
    const typed = typeof body.api_key === "string" && body.api_key.trim() ? body.api_key.trim() : null;
    const key = typed ?? (body.clear_key === true ? null : await storedKey(owner, provider));
    const baseUrl = provider === "lmstudio" ? normalizeBaseUrl(body.base_url) : null;
    if (!key && PROVIDERS[provider].key === "required") throw new HttpError(400, "Enter your API key first");
    const models = await listModels(provider, key, baseUrl);
    return { models, default_model: defaultModel(provider, models) };
  }
  return null;
}

const ALLOWED_BEFORE_PASSWORD_CHANGE = new Set(["/api/me", "/api/auth/password", "/api/auth/logout"]);

/**
 * Results the caller may see, narrowed by ?q= (words anywhere: names, tags, values, the document's text), ?tags= &
 * ?match=any|all, ?type=<schema id>, ?ai=off (kept away from AI) | waiting (not read yet). With `snippet(meta)`.
 */
async function filterResults(list, url) {
  const tags = parseTagParam(url.searchParams.get("tags"));
  const match = url.searchParams.get("match") === "all" ? "all" : "any";
  const type = url.searchParams.get("type");
  const ai = url.searchParams.get("ai");
  const scoped = list.filter((r) => matchesTags(r, tags, match) && (!type || r.schema_id === type) && (ai === "off" ? r.no_ai === true : ai === "waiting" ? !!r.unread : true));
  return findDocuments(scoped, (url.searchParams.get("q") ?? "").slice(0, 500));
}

/** A sample handed to a model must not be a file this account keeps away from AI. */
async function assertNotPrivate(user, buf) {
  if (await isPrivateCopy(user, sha256(buf))) throw new HttpError(409, "This file is in your library and kept away from AI. Allow AI for it there first, or use another sample.", "no_ai");
}

/**
 * "Suggest with AI" with its box ticked: save the suggested type and read the sample with it. What happened is reported
 * rather than thrown, so a suggestion that can't be saved still reaches the page, and a saved type isn't reported as a failure.
 * The same file already in the library is read again under the new type (a second copy would count twice in every total),
 * unless that would lose something: hand corrections, or a file that was parsed directly and has no type to change.
 */
async function saveAndRead(user, definition, { buf, mime, filename, tags }) {
  let saved;
  try { saved = await saveCustomSchema(definition, user); }
  catch (e) { if (e instanceof HttpError) return { error: e.message }; throw e; }
  const out = { schema_id: saved.id, schema_name: saved.name };
  try {
    const hash = sha256(buf), schemaId = saved.id, storedId = await findByHash(user, hash);
    if (storedId) {
      const rec = await getResult(storedId, user);
      out.existing_id = storedId;
      if (rec.original_data) out.left_alone = "corrected";
      else if (!rec.source || rec.classification?.method === "parser") out.left_alone = "fixed";
      else out.upload = await submitJob({ user, filename: rec.filename, schemaId, buf, mime: rec.source.mime, replaceId: storedId });
    } else if (queuedWithHash(user, hash)) out.left_alone = "waiting";
    else out.upload = await submitJob({ user, filename, schemaId, buf, mime, tags, sha256: hash });
  } catch (e) { if (e instanceof HttpError) out.error = e.message; else throw e; }
  return out;
}

async function route(req, res) {
  assertSameOrigin(req);
  if (BASE_PATH && req.url.split("?")[0] === BASE_PATH) return send(res, 302, "", "text/plain", { Location: `${BASE_PATH}/${req.url.slice(BASE_PATH.length)}` }); // the trailing slash is what makes relative URLs land under the prefix
  if (BASE_PATH && req.url.startsWith(`${BASE_PATH}/`)) { req.url = req.url.slice(BASE_PATH.length); req.basePath = BASE_PATH; }
  const url = new URL(req.url, "http://x");
  const { pathname: p } = url;
  const m = req.method;
  let match;

  // ---------------------------------------------------------------- public: the page, sign-in, liveness
  if (m === "GET" && STATIC[p]) {
    // The page and its scripts (half a megabyte): compressed, and kept by the browser. "no-cache" makes it ask each time
    // whether its copy is still the one (an ETag of the content), so an updated server is picked up at once and an
    // unchanged one answers with an empty 304.
    const [file, type] = STATIC[p];
    const a = await staticAsset(file);
    const headers = { ETag: a.etag, "Cache-Control": "no-cache", Vary: "Accept-Encoding", ...(file === "index.html" ? { "Content-Security-Policy": PAGE_CSP } : {}) };
    if (req.headers["if-none-match"] === a.etag) return send(res, 304, "", type, headers);
    const gz = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    return send(res, 200, gz ? a.gzip : a.raw, type, { ...headers, ...(gz ? { "Content-Encoding": "gzip" } : {}) });
  }
  if (m === "GET" && p === "/healthz") return send(res, 200, { ok: true });
  if (m === "POST" && p === "/api/auth/login") {
    const { user, token } = await login(req, await readJson(req));
    return send(res, 200, meView({ ...user, admin: user.role === "admin", must_change_password: !!user.must_change_password }), "application/json", { "Set-Cookie": sessionCookie(req, token) });
  }
  if (m === "POST" && p === "/api/auth/logout") {
    logout(req);
    return send(res, 200, { ok: true }, "application/json", { "Set-Cookie": clearCookie(req) });
  }
  // creating an account oneself: whether it is allowed (for the sign-in page), and doing it
  if (m === "GET" && p === "/api/auth/registration") return send(res, 200, await serverSettings());
  if (m === "POST" && p === "/api/auth/register") {
    const out = await register(req, await readJson(req, 4096));
    if (out.pending) return send(res, 202, { pending: true, username: out.user.username });
    return send(res, 201, meView({ ...out.user, admin: false, must_change_password: false }), "application/json", { "Set-Cookie": sessionCookie(req, out.token) });
  }

  // ---------------------------------------------------------------- signed in from here on
  const user = await authenticate(req, m, p); // a session cookie, or an API token (which may only call what its scope covers)
  llmScope.enterWith({ user }); // model calls made while handling this request use this account's AI connection
  if (user.must_change_password && !ALLOWED_BEFORE_PASSWORD_CHANGE.has(p)) {
    throw new HttpError(403, "Choose a new password before continuing", "password_change_required");
  }
  if (m === "GET" && p === "/api/me") return send(res, 200, { ...meView(user), ...(user.token ? { token: user.token } : {}) });
  if (m === "POST" && p === "/api/auth/password") {
    const body = await readJson(req);
    const u = await getUserById(user.id);
    if (!(await verifyPassword(String(body.current_password ?? ""), u.password_hash))) throw new HttpError(400, "Your current password is not right");
    if (body.new_password === body.current_password) throw new HttpError(400, "The new password must be different");
    await setPassword(user.id, body.new_password, { mustChange: false }); // ends every existing session, this one included...
    destroyUserSessions(user.id);
    const token = createSession(user.id); // ...so this browser gets a fresh one (session rotation)
    return send(res, 200, { ok: true }, "application/json", { "Set-Cookie": sessionCookie(req, token) });
  }

  if (m === "GET" && p === "/api/filetypes") return send(res, 200, ALLOWED_EXTENSIONS);
  if (m === "GET" && p === "/api/health") {
    const h = await llmHealth(user);
    return send(res, 200, user.admin ? h : { ok: h.ok, provider: h.provider, provider_label: h.provider_label, configured_model: h.configured_model, needs_connection: h.needs_connection, shared: h.shared }); // only admins learn where a local model lives
  }

  // ---------------------------------------------------------------- API tokens (for scripts and scanners; never usable with a token)
  if (p === "/api/tokens") {
    if (m === "GET") return send(res, 200, await listTokens(user.id));
    if (m === "POST") { const body = await readJson(req); return send(res, 201, await createToken(user.id, { name: body.name, scope: body.scope })); }
  }
  if ((match = p.match(/^\/api\/tokens\/([0-9a-f]{16})$/)) && m === "DELETE") { await revokeToken(user.id, match[1]); return send(res, 200, { ok: true }); }

  // ---------------------------------------------------------------- document webhooks (never usable with a token)
  if (p === "/api/webhooks") {
    if (m === "GET") return send(res, 200, { events: WEBHOOK_EVENTS, max: MAX_HOOKS, hooks: await listHooks(user) });
    if (m === "POST") return send(res, 201, await addHook(user, await readJson(req)));
  }
  if ((match = p.match(/^\/api\/webhooks\/([0-9a-f]{12})$/))) {
    if (m === "PATCH") return send(res, 200, await updateHook(user, match[1], await readJson(req)));
    if (m === "DELETE") { await removeHook(user, match[1]); return send(res, 200, { ok: true }); }
  }
  if ((match = p.match(/^\/api\/webhooks\/([0-9a-f]{12})\/test$/)) && m === "POST") return send(res, 200, await testHook(user, match[1]));

  // ---------------------------------------------------------------- this account's AI provider (LM Studio, OpenAI, Anthropic, or the organization's)
  if (p === "/api/connection" && m === "PUT") {
    const body = await readJson(req);
    if (body.provider === ORG) { // the organization's connection: nothing to type or check, an admin did that
      const connection = await chooseOrgConnection(user.id);
      await retryNow(user);
      return send(res, 200, { connection, saved: await savedConnections(user.id) });
    }
    return send(res, 200, await saveConnection(user.id, body, () => retryNow(user)));
  }
  if (p === "/api/connection" && m === "GET") {
    return send(res, 200, {
      ...(await connectionView(user.id)),
      org: await offeredOrgConnection(), // what an admin shares with every account (provider and model only), or null
      // what reads documents for an account that hasn't chosen (null: nothing, a provider must be chosen)
      server_default: DEFAULT_LOCAL_URL ? { provider: "lmstudio", label: "LM Studio", base_url: DEFAULT_LOCAL_URL, model: DEFAULT_LOCAL_MODEL } : null,
    });
  }
  if (p.startsWith("/api/connection")) {
    const out = await connectionRoute(user.id, p.slice("/api/connection".length), m, req);
    if (out) return send(res, 200, out);
  }
  // the organization's connection (admins): set up like an account's own; accounts choose it under Settings › AI provider
  if (p === "/api/org-connection" || p.startsWith("/api/org-connection/")) {
    requireAdmin(user);
    const users = async () => (await Promise.all((await listUsers()).map(async (u) => ((await usesOrgConnection(u.id)) ? u : null)))).filter(Boolean);
    const retryUsers = async () => { for (const u of await users()) await retryNow(u); }; // documents the old settings couldn't read
    const rest = p.slice("/api/org-connection".length);
    const out = rest === "" && m === "PUT" ? await saveConnection(ORG, await readJson(req), retryUsers) : await connectionRoute(ORG, rest, m, req);
    if (out) return send(res, 200, rest === "" ? { ...out, used_by: (await users()).length, readings_per_hour: RATE_PER_HOUR } : out);
  }

  // ---------------------------------------------------------------- accounts (admin)
  if (p === "/api/registration") { // who may create an account: closed | open | approval
    requireAdmin(user);
    if (m === "GET") return send(res, 200, await serverSettings());
    if (m === "PUT") return send(res, 200, await setRegistration((await readJson(req))?.registration));
  }
  if (p === "/api/users") {
    requireAdmin(user);
    if (m === "GET") {
      const counts = await countByOwner();
      return send(res, 200, (await listUsers()).map((u) => ({ ...u, documents: counts[u.id] ?? 0 })));
    }
    if (m === "POST") {
      const body = await readJson(req);
      const generated = !body.password;
      const password = body.password || generatePassword();
      const created = await createUser({ username: body.username, password, role: body.role ?? "user", mustChange: true });
      return send(res, 201, { user: created, password: generated ? password : null });
    }
  }
  if ((match = p.match(/^\/api\/users\/([^/]+)$/))) {
    requireAdmin(user);
    const id = match[1];
    if (id === user.id && m !== "GET") throw new HttpError(400, "Use “Change password” for your own account; another admin must change your role or status");
    if (m === "PATCH") {
      const body = await readJson(req);
      const keys = Object.keys(body ?? {});
      if (!keys.length || keys.some((k) => !["role", "disabled", "reset_password"].includes(k))) throw new HttpError(400, 'Body may contain "role", "disabled" and "reset_password"');
      let updated = await updateUser(id, { role: body.role, disabled: body.disabled });
      let password = null;
      if (body.reset_password === true) {
        password = generatePassword();
        updated = await setPassword(id, password, { mustChange: true });
      }
      if (body.disabled === true || password) destroyUserSessions(id);
      if (password) await revokeTokensFor(id); // a reset is what an admin does when an account may be in other hands
      return send(res, 200, { user: updated, password });
    }
    if (m === "DELETE") {
      const gone = await deleteUser(id);
      destroyUserSessions(id);
      const documents = await deleteAllFor(id);
      const schemas = await deleteSchemasFor(id);
      await deletePrefs(id);
      await deleteConnection(id);
      await revokeTokensFor(id);
      return send(res, 200, { ok: true, user: gone, documents_deleted: documents, schemas_deleted: schemas });
    }
  }

  // ---------------------------------------------------------------- schemas
  if (m === "POST" && p === "/api/schemas/suggest") {
    // A description (JSON body), or a sample document (raw body, ?filename=, optional ?description=).
    // add_to_library=1 (needs a sample): no review step; the type is saved as suggested and the sample read with it.
    let description, sample = null, addToLibrary = false;
    if (String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      ({ description } = await readJson(req));
    } else {
      const filename = (url.searchParams.get("filename") || "sample").slice(0, 200);
      assertAllowedName(filename);
      const buf = await readBody(req);
      if (!buf.length) throw new HttpError(400, "The sample file is empty");
      await assertNotPrivate(user, buf);
      sample = { buf, mime: detectMime(buf, filename), filename, tags: normalizeTags(parseTagParam(url.searchParams.get("tags"))) };
      description = url.searchParams.get("description") ?? "";
      addToLibrary = url.searchParams.get("add_to_library") === "1";
    }
    if (!(typeof description === "string" && description.trim()) && !sample) throw new HttpError(400, "Describe the document type, or give a sample document");
    return send(res, 202, submitTask({ user, label: sample ? "schema suggestion from a sample" : "schema suggestion", run: async () => {
      const suggestion = await suggestSchema({ description, sample });
      if (!addToLibrary) return suggestion;
      // "save and read without review" is only for a suggestion that holds up: a generic one is handed back to be looked at
      if (suggestion.quality === "poor") return { ...suggestion, added: { error: "the suggestion looks too generic to save without a look" } };
      return { ...suggestion, added: await saveAndRead(user, suggestion.definition, sample) };
    } }));
  }
  if (m === "POST" && p === "/api/schemas/review") {
    // Advice on a type as it stands in the builder (saved or not), and how it is doing on the documents read with it.
    const body = await readJson(req);
    const input = body?.definition ?? body;
    let def, notes = [], problem = null;
    try { ({ def, notes } = cleanDefinition({ ...input, id: input?.id || "draft", name: input?.name || "Draft" })); }
    catch (e) { if (!(e instanceof HttpError)) throw e; problem = e.message; }
    if (problem) return send(res, 200, { problem, advice: [], notes: [], usage: null, similar: [] });
    const off = new Set(await detectOff(user.id));
    const others = await detectable(user, def.id);
    const stored = (await listSchemas(user)).find((x) => x.id === def.id) ?? null;
    return send(res, 200, {
      problem: null, notes, detect: !off.has(def.id),
      advice: lintDefinition(def, { others, detect: !off.has(def.id) }),
      similar: others.map((o) => ({ id: o.id, name: o.name, builtin: !!o.builtin, score: Math.round(typeSimilarity(def, o) * 100) / 100 })).filter((x) => x.score >= 0.75),
      usage: stored ? await typeUsage(user, def, { rev: schemaRev(stored) }) : null,
    });
  }
  if (m === "POST" && p === "/api/schemas/try") {
    // Read one document with a type as it stands in the builder, saved or not, and show what comes out. Nothing is stored.
    // The document: one already in the library ({result_id}), or a file ({filename, file: base64}).
    const body = await readJson(req, Math.ceil(TRY_MAX_BYTES * 1.4) + 1024 * 1024);
    const { def } = cleanDefinition({ ...(body?.definition ?? {}), id: body?.definition?.id || "draft" });
    let buf, mime, filename;
    if (typeof body.result_id === "string") {
      const rec = await getResult(body.result_id, user);
      assertAiAllowed(rec);
      if (!rec.source) throw new HttpError(404, "The original file of that document is not available");
      buf = await readSource(rec.id); mime = rec.source.mime; filename = rec.filename;
    } else {
      filename = String(body.filename ?? "").slice(0, 200);
      assertAllowedName(filename);
      buf = Buffer.from(String(body.file ?? ""), "base64");
      if (!buf.length) throw new HttpError(400, "Choose a document to try the type on");
      if (buf.length > TRY_MAX_BYTES) throw new HttpError(413, `That file is ${mb(buf.length)}; the largest file accepted is ${mb(TRY_MAX_BYTES)}`);
      await assertNotPrivate(user, buf);
      mime = detectMime(buf, filename);
    }
    return send(res, 202, submitTask({ user, label: `trying “${def.name}” on ${filename}`, run: async () => {
      const { _text, ...r } = await extract(buf, mime, def.id, user, { def, dry: true });
      // how much of the type the document filled: every single-value field and table, by path
      const fields = [];
      const walk = (node, v, path) => {
        for (const [k, sub] of Object.entries(node.properties ?? {})) {
          if (k === "document_type") continue;
          const x = v?.[k], t = Array.isArray(sub.type) ? sub.type.find((y) => y !== "null") : sub.type, here = path ? `${path}.${k}` : k;
          if (t === "object" && sub.properties) { walk(sub, x, here); continue; }
          const filled = !(x == null || x === "" || (Array.isArray(x) && !x.length) || (typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length));
          fields.push({ path: here, filled, required: (node.required ?? []).includes(k), ...(Array.isArray(x) ? { rows: x.length } : {}) });
        }
      };
      walk(def.schema, r.data, "");
      return { filename, data: r.data, core: r.core, validation: r.validation, review_reasons: r.review_reasons, note: r.note, duration_ms: r.duration_ms, fields, filled: fields.filter((f) => f.filled).length };
    } }));
  }
  if (p === "/api/schemas") {
    if (m === "GET") {
      // with=usage: also how many documents each type has, and how many were read with an older version of it
      const list = (await listSchemas(user)).map(publicSchema);
      if (url.searchParams.get("with") !== "usage") return send(res, 200, list);
      const all = await listResults(user), off = new Set(await detectOff(user.id));
      return send(res, 200, list.map((x) => {
        const mine = all.filter((r) => r.schema_id === x.id), rev = schemaRev(x);
        return { ...x, detect: x.id !== "generic" && !x.manual && !off.has(x.id), documents: mine.length, stale: x.builtin ? 0 : mine.filter((r) => r.schema_rev && r.schema_rev !== rev && r.classification?.method !== "none").length };
      }));
    }
    if (m === "POST") return send(res, 201, await saveType(user, await readJson(req)));
  }
  if ((match = p.match(/^\/api\/schemas\/([^/]+)\/reread$/)) && m === "POST") {
    // Read the documents of a type again with the type as it is now: the ones read with an older version of it
    // ({only: "stale"}, the default) or all of them. A model reading each; they wait in the queue like uploads.
    const def = await getSchema(match[1], user);
    const body = await readJson(req).catch(() => ({}));
    const rev = schemaRev(def), all = body.only === "all";
    const out = { queued: 0, kept_corrected: 0, kept_private: 0, no_original: 0, jobs: [] };
    for (const r of (await listResults(user)).filter((x) => x.schema_id === def.id)) {
      if (r.classification?.method === "parser" || (!all && (r.schema_rev ?? rev) === rev)) continue;
      if (!aiAllowed(r)) { out.kept_private++; continue; }
      const rec = await getResult(r.id, user);
      if (!rec.source) { out.no_original++; continue; }
      if (rec.original_data && body.corrected !== true) { out.kept_corrected++; continue; } // hand corrections are never read over without being asked
      let buf;
      try { buf = await readSource(rec.id); } catch { out.no_original++; continue; }
      const job = await submitJob({ user, filename: rec.filename, schemaId: def.id, buf, mime: rec.source.mime, replaceId: rec.id });
      out.queued++; if (out.jobs.length < 50) out.jobs.push(job);
    }
    return send(res, 202, out);
  }
  if ((match = p.match(/^\/api\/schemas\/([^/]+)$/))) {
    if (m === "GET") return send(res, 200, publicSchema(await getSchema(match[1], user)));
    if (m === "PUT") {
      const body = await readJson(req);
      return send(res, 200, await saveType(user, { ...body, id: match[1] }));
    }
    if (m === "DELETE") {
      // A type with documents: they would be left with a type that no longer exists (no editing, no Explore). Refused
      // unless asked for outright (?force=1), or the documents are moved first (?move_to=<another type>: they are read
      // again as that type).
      const def = await getSchema(match[1], user);
      if (def.builtin) throw new HttpError(403, "Built-in schemas cannot be deleted");
      const docs = (await listResults(user)).filter((r) => r.schema_id === def.id);
      if (docs.length && url.searchParams.get("force") !== "1") {
        throw new HttpError(409, `${docs.length} document${docs.length === 1 ? " is" : "s are"} read as “${def.name}”. Give ${docs.length === 1 ? "it" : "them"} another type or delete ${docs.length === 1 ? "it" : "them"} first.`, "type_in_use");
      }
      await deleteCustomSchema(match[1], user);
      const prefs = await getPrefs(user.id);
      if ((prefs.detect_off ?? []).includes(def.id)) await setPref(user.id, "detect_off", prefs.detect_off.filter((x) => x !== def.id));
      return send(res, 200, { ok: true, documents: docs.length });
    }
  }

  // ---------------------------------------------------------------- uploads
  if (m === "POST" && p === "/api/jobs") {
    const schemaId = url.searchParams.get("schema") || "auto";
    const filename = (url.searchParams.get("filename") || "upload").slice(0, 200);
    const tags = normalizeTags(parseTagParam(url.searchParams.get("tags")));
    assertAllowedName(filename); // fail fast before reading the upload
    if (schemaId !== "auto") await getSchema(schemaId, user);
    const buf = await readBody(req);
    const mime = detectMime(buf, filename); // from extension + contents, never the client's Content-Type
    // ai=off: keep it away from AI (lib/noai.js); ai=on: read it; neither: as the account has it under Settings, and never a
    // file it already keeps away from AI
    const ai = url.searchParams.get("ai");
    if (ai !== null && ai !== "on" && ai !== "off") throw new HttpError(400, 'ai must be "on" or "off"');
    // duplicates=skip (what the page sends): the same file again (same bytes, whatever its name) isn't read twice
    const hash = sha256(buf);
    if (url.searchParams.get("duplicates") === "skip") {
      const stored = await findByHash(user, hash);
      if (stored) return send(res, 200, { status: "duplicate", filename, result_id: stored });
      const waiting = queuedWithHash(user, hash);
      if (waiting) return send(res, 200, { status: "duplicate", filename, job_id: waiting.id, result_id: null });
    }
    const noAi = schemaId === TEXT_ONLY || (ai ? ai === "off" : (await keepsUploadsFromAi(user.id)) || (await isPrivateCopy(user, hash)));
    return send(res, 202, await submitJob({ user, filename, schemaId, buf, mime, tags, sha256: hash, noAi }));
  }
  if (m === "GET" && p === "/api/jobs") return send(res, 200, listJobs(user));
  if ((match = p.match(/^\/api\/jobs\/([^/]+)$/)) && m === "GET") return send(res, 200, getJob(match[1], user));

  // ---------------------------------------------------------------- dashboards
  if (m === "GET" && p === "/api/dashboard") {
    const months = Number(url.searchParams.get("months")) || 12;
    const all = await listResults(user);
    const tags = parseTagParam(url.searchParams.get("tags"));
    const matchMode = url.searchParams.get("match") === "all" ? "all" : "any";
    const scoped = all.filter((r) => matchesTags(r, tags, matchMode));
    return send(res, 200, {
      ...buildDashboard(scoped, { currency: url.searchParams.get("currency") || undefined, months }),
      tags: tagCounts(all), tag_filter: { tags, match: matchMode, documents: scoped.length, of: all.length },
    });
  }
  // The home page: the user's own widget layout (or the default) and the data each widget needs.
  if (m === "GET" && p === "/api/home") {
    const all = await listResults(user);
    const tags = parseTagParam(url.searchParams.get("tags"));
    const matchMode = url.searchParams.get("match") === "all" ? "all" : "any";
    const scoped = all.filter((r) => matchesTags(r, tags, matchMode));
    const saved = (await getPrefs(user.id)).home;
    let layout = DEFAULT_LAYOUT, customized = false;
    if (saved) { try { layout = sanitizeLayout(saved); customized = true; } catch { /* a layout from an older version: fall back */ } }
    const prefs = await getPrefs(user.id);
    const home = buildHome(scoped, all, layout, { currency: url.searchParams.get("currency") || undefined, months: Number(url.searchParams.get("months")) || 12, dismissed: prefs.dismissed_insights ?? [] });
    const reportWidgets = layout.filter((w) => w.type === "report" || w.type === "trend");
    const ideaWidgets = layout.filter((w) => w.type === "ideas");
    const ctx = reportWidgets.length || ideaWidgets.length ? await exploreContext(user, all) : null;
    if (ideaWidgets.length) {
      const ideas = buildIdeas(scoped, ctx.catalog, ctx.records, {
        layout, digest: !!prefs.digest?.enabled, tags: tagCounts(scoped), dismissed: prefs.dismissed_insights ?? [],
        numberFields: Object.fromEntries(home.catalog.map((t) => [t.schema_id, t.fields.map((f) => f.path)])),
      });
      for (const w of ideaWidgets) home.data[w.id] = { items: ideas.items.slice(0, w.options?.limit ?? 6), more: ideas.items.slice(w.options?.limit ?? 6), dismissed: ideas.dismissed };
    }
    if (reportWidgets.length) {
      for (const w of reportWidgets) {
        const isTrend = w.type === "trend";
        const rep = isTrend ? (prefs.trends ?? []).find((r) => r.id === w.options?.trend_id) : (prefs.reports ?? []).find((r) => r.id === w.options?.report_id);
        if (!rep) { home.data[w.id] = { missing: true }; continue; }
        try { home.data[w.id] = { name: rep.name, ...(isTrend ? trendSpec : runSpec)(sanitizeSpec(rep.spec, ctx.catalog).spec, ctx.catalog, scoped, ctx.records) }; }
        catch (e) { home.data[w.id] = { name: rep.name, error: e.message }; }
      }
    }
    return send(res, 200, {
      layout, customized, default_layout: DEFAULT_LAYOUT, reports: (prefs.reports ?? []).map(({ id, name }) => ({ id, name })), trends: (prefs.trends ?? []).map(({ id, name }) => ({ id, name })),
      ...home,
      tags: tagCounts(all), tag_filter: { tags, match: matchMode, documents: scoped.length, of: all.length },
    });
  }
  if (p === "/api/prefs/home") {
    if (m === "PUT") {
      const layout = sanitizeLayout(await readJson(req));
      await setPref(user.id, "home", layout);
      return send(res, 200, { layout, customized: true });
    }
    if (m === "DELETE") { await setPref(user.id, "home", null); return send(res, 200, { layout: DEFAULT_LAYOUT, customized: false }); }
  }
  if (m === "GET" && p === "/api/tags") return send(res, 200, tagCounts(await listResults(user)));

  // ---------------------------------------------------------------- correcting what was read, by hand
  if ((match = p.match(/^\/api\/results\/([^/]+)\/data$/)) && m === "PUT") {
    const rec = await getResult(match[1], user);
    if (rec.classification?.method === "parser") throw new HttpError(400, "Healthcare files are parsed exactly from the file and can't be edited");
    const body = await readJson(req, 5 * 1024 * 1024);
    const patch = await editPatch(rec, body.data, await getSchema(rec.schema_id, user), user, { reviewed: body.reviewed === true });
    return send(res, 200, await updateResult(rec.id, user, patch));
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/revert$/)) && m === "POST") {
    const rec = await getResult(match[1], user);
    return send(res, 200, await updateResult(rec.id, user, await revertPatch(rec, await getSchema(rec.schema_id, user), user)));
  }

  // ---------------------------------------------------------------- AI summaries, Excel export
  if ((match = p.match(/^\/api\/results\/([^/]+)\/summary$/))) {
    if (m === "POST") { assertAiAllowed(await getResult(match[1], user)); return send(res, 202, activeJobFor(user, summaryRef(match[1])) ?? queueSummary(user, match[1])); } // already on its way: that job
    if (m === "DELETE") { await updateResult(match[1], user, (r) => ({ ...r, summary: undefined })); return send(res, 200, { ok: true }); }
  }
  if (m === "POST" && p === "/api/results/summaries") {
    // several documents as ONE job (one at a time, with progress), so a long list doesn't hit the per-user job limit
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids)] : [];
    if (!ids.length || ids.length > 500 || ids.some((x) => typeof x !== "string")) throw new HttpError(400, "Expected {ids: [...]} (1 to 500 documents)");
    for (const id of ids) await getResult(id, user); // all yours, or nothing is queued
    return send(res, 202, submitTask({ user, label: `summaries of ${ids.length} documents`, run: async (progress) => {
      const failed = [];
      let done = 0;
      for (const id of ids) {
        progress({ done, total: ids.length });
        try { const summary = await summarizeRecord(await getResult(id, user)); await updateResult(id, user, { summary }); done++; }
        catch (e) { failed.push({ id, error: e.message }); }
      }
      progress({ done: ids.length, total: ids.length });
      return { done, failed };
    } }));
  }
  if (m === "GET" && p === "/api/export.xlsx") {
    const all = await listResults(user);
    let list = (await filterResults(all, url)).metas;
    if (url.searchParams.get("untagged") === "1") list = list.filter((r) => !(r.tags ?? []).length);
    const ids = url.searchParams.get("ids");
    if (ids) { const want = new Set(ids.split(",")); list = list.filter((r) => want.has(r.id)); }
    const ctx = await exploreContext(user, all);
    const day = new Date().toISOString().slice(0, 10);
    return send(res, 200, libraryWorkbook(list, ctx.records, ctx.catalog), XLSX_TYPE, { "Content-Disposition": `attachment; filename="dogear-${day}.xlsx"` });
  }

  // ---------------------------------------------------------------- compare, settings, digest, alerts
  if (m === "GET" && p === "/api/compare") {
    const all = await listResults(user);
    const tags = parseTagParam(url.searchParams.get("tags"));
    const matchMode = url.searchParams.get("match") === "all" ? "all" : "any";
    const scoped = all.filter((r) => matchesTags(r, tags, matchMode));
    const sides = parseSides(url.searchParams.get("sides"));
    const type = url.searchParams.get("type"), field = url.searchParams.get("field"), agg = url.searchParams.get("agg") || "latest";
    let metricOpt = null;
    if (type && type.length <= 64 && WIDGETS.metric.options.agg.includes(agg) && (agg === "count" || (field && field.length <= 200))) metricOpt = { schema_id: type, agg, ...(agg === "count" ? {} : { field }) };
    return send(res, 200, {
      ...buildCompare(scoped, sides, { currency: url.searchParams.get("currency") || undefined, months: Number(url.searchParams.get("months")) || 12, metric: metricOpt, all }),
      tags: tagCounts(all), tag_filter: { tags, match: matchMode, documents: scoped.length, of: all.length },
    });
  }
  if (p === "/api/settings") {
    const prefs = await getPrefs(user.id);
    const types = (await listSchemas(user)).filter((x) => !x.manual).map((x) => ({ id: x.id, name: x.name, builtin: !!x.builtin }));
    const view = (pr) => ({
      auto_summarize: pr.auto_summarize === true, auto_summarize_types: pr.auto_summarize_types ?? {},
      summary_types: types.map((t) => ({ ...t, auto: wantsSummary(pr, t.id) })), detect_off: pr.detect_off ?? [], digest: publicDigest(pr.digest), email_available: !!smtpConfig(),
      uploads_no_ai: pr.uploads_no_ai === true, // what is added is kept away from AI unless said otherwise (the watched folder and API uploads too)
      // characters of a document sent to the model: chars null = no limit; custom false = the server's default
      // scans and photos: does the page's OCR text go to the model with the image? choice null = automatic (`now` is what that gives today)
      scan_text: { choice: pr.scan_text === "on" || pr.scan_text === "off" ? pr.scan_text : null, now: scanNow, server_default: SCAN_TEXT_DEFAULT, ocr: ocrEnabled },
      // long scans: pages the model reads (choice null = automatic, 0 = all) and pages it is shown at a time; `auto` is what automatic gives today
      scan_pages: { choice: pr.scan_pages ?? null, auto: reading.auto.scanPages, max: SCAN_PAGES_MAX, local: reading.local },
      scan_batch: { choice: pr.scan_batch ?? null, auto: reading.auto.scanBatch, max: SCAN_BATCH_MAX },
      text_limit: { chars: pr.max_text_chars === 0 ? null : (pr.max_text_chars ?? DEFAULT_TEXT_LIMIT), custom: pr.max_text_chars != null, default: DEFAULT_TEXT_LIMIT, min: TEXT_LIMIT_MIN, max: TEXT_LIMIT_MAX },
      // the watched folder: where this account's files go (only admins learn where that is on the server's disk)
      inbox: inboxEnabled ? { folder: inboxFolderName(user.username), ...(user.admin ? { path: fileURLToPath(new URL(`${user.username}/`, INBOX_DIR)) } : {}) } : null });
    let scanNow = await scanTextMode(user.id);
    const reading = await readingLimits(user.id);
    if (m === "GET") return send(res, 200, view(prefs));
    if (m === "PUT") {
      const body = await readJson(req);
      if ("scan_text" in body && ![null, "on", "off"].includes(body.scan_text)) throw new HttpError(400, 'scan_text must be "on", "off" or null (automatic)');
      const textLimit = "max_text_chars" in body ? checkTextLimit(body.max_text_chars) : undefined; // check before writing anything
      const scanPages = "scan_pages" in body ? checkPages(body.scan_pages, SCAN_PAGES_MAX, "Pages of a scan to read", true) : undefined;
      const scanBatch = "scan_batch" in body ? checkPages(body.scan_batch, SCAN_BATCH_MAX, "Pages at a time") : undefined;
      let summaryTypes = "auto_summarize_types" in body ? sanitizeSummaryTypes(body.auto_summarize_types) : undefined; // check before writing anything
      if (body.auto_summarize_type) { // one type at a time (the Document types tab): {id, auto: true|false|null}, null = follow the general switch
        const { id, auto } = body.auto_summarize_type;
        if (!SUMMARY_TYPE_RE.test(String(id)) || !(auto === true || auto === false || auto === null)) throw new HttpError(400, "auto_summarize_type must be {id, auto: true|false|null}");
        const next = { ...(summaryTypes ?? prefs.auto_summarize_types ?? {}) };
        if (auto === null) delete next[id]; else next[id] = auto;
        summaryTypes = sanitizeSummaryTypes(next);
      }
      if (body.detect_type) { // one type at a time (the Document types tab): {id, on}: may auto-detect pick this type
        const { id, on } = body.detect_type;
        if (!SUMMARY_TYPE_RE.test(String(id)) || typeof on !== "boolean" || id === "generic") throw new HttpError(400, "detect_type must be {id, on: true|false}");
        await getSchema(id, user);
        const cur = (prefs.detect_off ?? []).filter((x) => x !== id);
        await setPref(user.id, "detect_off", on ? (cur.length ? cur : null) : [...cur, id].slice(-200));
      }
      if ("uploads_no_ai" in body) await setPref(user.id, "uploads_no_ai", body.uploads_no_ai === true ? true : null);
      if ("auto_summarize" in body) await setPref(user.id, "auto_summarize", body.auto_summarize === true ? true : null);
      if (summaryTypes !== undefined) await setPref(user.id, "auto_summarize_types", summaryTypes);
      if (scanPages !== undefined) await setPref(user.id, "scan_pages", scanPages);
      if (scanBatch !== undefined) await setPref(user.id, "scan_batch", scanBatch);
      if (textLimit !== undefined) await setPref(user.id, "max_text_chars", textLimit);
      if ("scan_text" in body) { await setPref(user.id, "scan_text", body.scan_text); scanNow = await scanTextMode(user.id); }
      if (body.digest) {
        const cur = prefs.digest ?? {};
        const next = await sanitizeDigest(body.digest, cur, { user });
        const channelChanged = JSON.stringify([cur.webhook, cur.email]) !== JSON.stringify([next.webhook, next.email]);
        if (next.alerts && (!cur.alerts || channelChanged)) {
          // from now on: alerts that already exist are not "new"
          next.pushed = buildAlerts(await listResults(user), { dismissed: prefs.dismissed_insights ?? [] }).map((a) => a.id).slice(-500);
        }
        await setPref(user.id, "digest", next);
      }
      return send(res, 200, view(await getPrefs(user.id)));
    }
  }
  if (m === "POST" && p === "/api/digest/send") {
    const last = digestSendTimes.get(user.id) ?? 0;
    if (Date.now() - last < 20_000) throw new HttpError(429, "Wait a few seconds before sending another test");
    digestSendTimes.set(user.id, Date.now());
    const prefs = await getPrefs(user.id);
    const dg = prefs.digest ?? {};
    if (!dg.webhook && !dg.email) throw new HttpError(400, "Save a webhook address or an email address first");
    const results = await deliver(dg, digestMessage(await digestFor(user, prefs), dg), { user });
    return send(res, 200, { results });
  }
  if (m === "GET" && (p === "/api/digest" || p === "/api/digest.html")) {
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7));
    const prefs = await getPrefs(user.id);
    const d = await digestFor(user, prefs, { days });
    if (p === "/api/digest.html") return send(res, 200, digestHtml(d), "text/html; charset=utf-8", { "Content-Disposition": `attachment; filename="digest-${d.period.to}.html"`, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" });
    return send(res, 200, d);
  }
  if (m === "GET" && p === "/api/alerts") {
    const prefs = await getPrefs(user.id);
    const seen = new Set(prefs.alerts_seen ?? []);
    const items = buildAlerts(await listResults(user), { dismissed: prefs.dismissed_insights ?? [] }).map((a) => ({ ...a, seen: seen.has(a.id) }));
    return send(res, 200, { items, unseen: items.filter((a) => !a.seen).length });
  }
  if (m === "POST" && p === "/api/alerts/seen") {
    const { ids } = await readJson(req);
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((x) => typeof x !== "string" || !/^[0-9a-f]{16}$/.test(x))) throw new HttpError(400, "Expected {ids: [...]}");
    const prefs = await getPrefs(user.id);
    await setPref(user.id, "alerts_seen", [...new Set([...(prefs.alerts_seen ?? []), ...ids])].slice(-1000));
    return send(res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- explore, ask, insights
  if (m === "GET" && p === "/api/explore/catalog") {
    const all = await listResults(user);
    const { catalog } = await exploreContext(user, all);
    const prefs = await getPrefs(user.id);
    return send(res, 200, { ...catalog, tags: tagCounts(all), reports: prefs.reports ?? [], trends: prefs.trends ?? [] });
  }
  if (m === "POST" && p === "/api/explore") {
    const body = await readJson(req);
    const all = await listResults(user);
    const ctx = await exploreContext(user, all);
    const { spec } = sanitizeSpec(body.spec ?? body, ctx.catalog);
    return send(res, 200, runSpec(spec, ctx.catalog, all, ctx.records));
  }
  if (m === "POST" && p === "/api/explore/profile") {
    const body = await readJson(req);
    const all = await listResults(user);
    const ctx = await exploreContext(user, all);
    const { spec } = sanitizeSpec(body.spec ?? body, ctx.catalog);
    return send(res, 200, profileSpec(spec, ctx.catalog, all, ctx.records));
  }
  if (m === "POST" && p === "/api/explore/ask") {
    const { question } = await readJson(req);
    const all = await listResults(user);
    if (typeof question !== "string" || question.trim().length < 3) throw new HttpError(400, "Type a question");
    return send(res, 202, submitTask({ user, label: "question", run: async () => {
      const ctx = await exploreContext(user, all);
      const asked = await askLibrary(question, await catalogForModel(user, all));
      return { ...asked, result: runSpec(asked.spec, ctx.catalog, all, ctx.records) };
    } }));
  }
  // ---------------------------------------------------------------- trends over any data (the same rows as Explore, per period)
  if (m === "POST" && p === "/api/trends") {
    const body = await readJson(req);
    const all = await listResults(user);
    const ctx = await exploreContext(user, all);
    const input = body.spec ?? body;
    const { spec } = sanitizeSpec({ ...input, trend: input.trend ?? {} }, ctx.catalog);
    return send(res, 200, trendSpec(spec, ctx.catalog, all, ctx.records));
  }
  if (m === "POST" && p === "/api/trends/ask") {
    const { question } = await readJson(req);
    const all = await listResults(user);
    if (typeof question !== "string" || question.trim().length < 3) throw new HttpError(400, "Type a question");
    return send(res, 202, submitTask({ user, label: "question", run: async () => {
      const ctx = await exploreContext(user, all);
      const asked = await askTrend(question, await catalogForModel(user, all));
      return { ...asked, result: trendSpec(asked.spec, ctx.catalog, all, ctx.records) };
    } }));
  }
  if (p === "/api/trends/saved") {
    if (m === "GET") return send(res, 200, (await getPrefs(user.id)).trends ?? []);
    if (m === "PUT") {
      const all = await listResults(user);
      const { catalog } = await exploreContext(user, all);
      const list = await readJson(req);
      if (!Array.isArray(list) || list.some((x) => !x?.spec?.trend)) throw new HttpError(400, "Expected a list of saved trends");
      const trends = sanitizeReports(list, catalog);
      await setPref(user.id, "trends", trends);
      return send(res, 200, trends);
    }
  }
  // ---------------------------------------------------------------- ask your documents (answers from their text)
  if (p.startsWith("/api/library/")) {
    const all = await listResults(user); // the user's own documents: every lookup below is limited to these ids
    const rag = sanitizeRag((await getPrefs(user.id)).rag);
    const ragView = async () => {
      const target = await answerTarget(user);
      const et = await embeddingTarget(user, rag.embeddings.model);
      return {
        index: await indexStatus(all), ocr: ocrEnabled, target, allowed: passagesAllowed(target, rag), settings: rag,
        embeddings: { available: !!et, provider: et?.provider ?? null, ...(rag.embeddings.enabled && et?.model ? await embeddingStatus(all, et.model) : {}) },
      };
    };
    if (m === "GET" && p === "/api/library/status") return send(res, 200, await ragView());
    if (m === "PUT" && p === "/api/library/settings") {
      const body = await readJson(req);
      // an "allow" is for the provider the account uses now (switching to another one asks again)
      const consentFor = body.consent === "allow" ? consentKey(await answerTarget(user)) : rag.consent_provider;
      const next = sanitizeRag({ ...rag, ...body, consent_provider: consentFor, embeddings: { ...rag.embeddings, ...(body.embeddings ?? {}) } }, true);
      await setPref(user.id, "rag", next);
      Object.assign(rag, next);
      if (!next.consent_provider) delete rag.consent_provider;
      return send(res, 200, await ragView());
    }
    if (m === "GET" && p === "/api/library/embedding-models") return send(res, 200, { models: await embeddingModels(await embeddingTarget(user, null)) });
    if (m === "POST" && p === "/api/library/index") {
      // documents saved before the text index existed: rebuilt from their originals, no model calls (so no hourly limit)
      const todo = await needsIndex(all);
      if (!todo.length) return send(res, 200, { status: "done", result: { indexed: 0, empty: 0, failed: 0, passages: 0, errors: [] } });
      return send(res, 202, activeJobFor(user, "text-index") ?? submitTask({ user, label: "index", lane: "background", ref: "text-index", run: (progress) => indexDocuments(todo, user.id, progress) }));
    }
    if (m === "POST" && p === "/api/library/embed") {
      const target = await embeddingTarget(user, rag.embeddings.model);
      if (!rag.embeddings.enabled || !target?.model) throw new HttpError(400, "Turn on search by meaning and pick an embedding model first");
      if (!passagesAllowed(await answerTarget(user), rag)) throw new HttpError(409, "Allow sending passages to your AI provider first", "consent_required");
      return send(res, 202, activeJobFor(user, "embeddings", "queued") ?? queueEmbeddings(user, target));
    }
    if (m === "POST" && (p === "/api/library/search" || p === "/api/library/answer")) {
      const body = await readJson(req);
      const question = typeof body.question === "string" ? body.question.trim() : typeof body.q === "string" ? body.q.trim() : "";
      if (question.length < 2) throw new HttpError(400, "Type a question");
      if (question.length > 500) throw new HttpError(400, "Keep the question under 500 characters");
      const wanted = filterDocs(all, sanitizeAskFilters(body.filters));
      if (p === "/api/library/search") return send(res, 200, { question, ...(await searchPassages(wanted, question, { limit: 20 })) }); // keyword search only: no model, free
      // documents kept away from AI are never drawn on; the page says how many of them mention it, so nobody is misled
      const scoped = wanted.filter(aiAllowed), kept_private = await countMatchingDocs(wanted.filter((x) => !aiAllowed(x)), question);
      const found = await searchPassages(scoped, question, { limit: 8 });
      const route = routeQuestion(question);
      if (body.route !== "text" && route.route !== "text") return send(res, 200, { question, routed: route, kept_private, ...found });
      const target = await answerTarget(user);
      if (!target) throw new HttpError(400, "Choose an AI provider first: Settings › AI provider.");
      if (!passagesAllowed(target, rag)) throw new HttpError(409, `Passages from your documents would go to ${target.label} (${target.model}). Allow it first.`, "consent_required");
      const meaning = rag.embeddings.enabled ? await embeddingTarget(user, rag.embeddings.model) : null;
      const useMeaning = !!meaning?.model;
      if (!found.results.length && !useMeaning) {
        // nothing shares a word with the question: say so without a model call (and without using up the hourly limit)
        return send(res, 200, { status: "done", result: { question, route, found: false, answer: null, nothing_matched: true, kept_private, citations: [], unverified: [], passages: [], stats: found.stats, target } });
      }
      return send(res, 202, submitTask({ user, label: "question", run: async () => {
        let { results, stats } = found;
        if (useMeaning) {
          const semantic = await semanticRank(meaning, scoped, question).catch((e) => { console.warn("meaning search skipped:", e.message); return null; });
          if (semantic?.length) ({ results, stats } = await searchPassages(scoped, question, { limit: 8, semantic }));
        }
        results = results.filter((r) => !isKeptFromAi(r.doc_id)); // marked while the question waited its turn
        if (!results.length) return { question, route, found: false, answer: null, nothing_matched: true, kept_private, citations: [], unverified: [], passages: [], stats, target };
        const out = await answerFromPassages(question, results);
        const cited = new Set(out.citations.map((c) => c.passage));
        // how many documents match at all: when more than the answer drew on, the page offers asking each of them
        const wide = { matching: await countMatchingDocs(scoped, question), used: new Set(results.map((r) => r.doc_id)).size, sounds_wide: isWideQuestion(question) };
        return {
          question, route, ...out, stats, target, wide, kept_private, sent: { passages: results.length, chars: results.reduce((a, r) => a + r.text.length, 0) },
          passages: results.map((r, k) => ({ n: k + 1, ...r, cited: cited.has(k + 1) })),
        };
      } }));
    }
    if (m === "POST" && p === "/api/library/answer-each") {
      // a question about many documents: each matching document answered on its own, then one overall answer
      const body = await readJson(req);
      const question = typeof body.question === "string" ? body.question.trim() : "";
      if (question.length < 2) throw new HttpError(400, "Type a question");
      if (question.length > 500) throw new HttpError(400, "Keep the question under 500 characters");
      const max = Math.min(EACH_MAX, Math.max(1, Math.round(Number(body.max_documents) || EACH_DEFAULT)));
      const wanted = filterDocs(all, sanitizeAskFilters(body.filters));
      const scoped = wanted.filter(aiAllowed), kept_private = await countMatchingDocs(wanted.filter((x) => !aiAllowed(x)), question);
      const target = await answerTarget(user);
      if (!target) throw new HttpError(400, "Choose an AI provider first: Settings › AI provider.");
      if (!passagesAllowed(target, rag)) throw new HttpError(409, `Passages from your documents would go to ${target.label} (${target.model}). Allow it first.`, "consent_required");
      const matching = await countMatchingDocs(scoped, question);
      const meaning = rag.embeddings.enabled ? await embeddingTarget(user, rag.embeddings.model) : null;
      if (!matching && !meaning?.model) return send(res, 200, { status: "done", result: { question, nothing_matched: true, kept_private, documents: [], matching: 0, target } });
      const planned = Math.min(max, Math.max(matching, 1));
      return send(res, 202, submitTask({ user, label: `question for ${planned} documents`, cost: planned + 1, run: async (progress, { refundUnused }) => {
        const semantic = meaning?.model ? await semanticRank(meaning, scoped, question, 400).catch((e) => { console.warn("meaning search skipped:", e.message); return null; }) : null;
        const { documents, stats } = await bestDocuments(scoped.filter((x) => !isKeptFromAi(x.id)), question, { max, semantic });
        refundUnused(planned + 1 - (documents.length + (documents.length > 1 ? 1 : 0)));
        if (!documents.length) return { question, nothing_matched: true, kept_private, documents: [], matching, stats, target };
        const out = await answerEachDocument(question, documents, { progress });
        return { question, ...out, matching, kept_private, asked: documents.length, stats, target, sent: { passages: documents.reduce((a, d) => a + d.passages.length, 0), chars: documents.reduce((a, d) => a + d.passages.reduce((b, x) => b + x.text.length, 0), 0) } };
      } }));
    }
    throw new HttpError(404, "Not found");
  }
  // where a quoted sentence sits on a page (for the boxes drawn over a cited page)
  if ((match = p.match(/^\/api\/results\/([^/]+)\/locate$/)) && m === "GET") {
    await getResult(match[1], user); // 404 unless it's the user's own
    const t = await readText(match[1]);
    const page = Number(url.searchParams.get("page"));
    const items = t?.layout?.find((x) => x.n === page)?.items;
    return send(res, 200, { page, rects: quoteRects(items, (url.searchParams.get("q") ?? "").slice(0, 2000)) });
  }
  if (p === "/api/reports") {
    if (m === "GET") return send(res, 200, (await getPrefs(user.id)).reports ?? []);
    if (m === "PUT") {
      const all = await listResults(user);
      const { catalog } = await exploreContext(user, all);
      const reports = sanitizeReports(await readJson(req), catalog);
      await setPref(user.id, "reports", reports);
      return send(res, 200, reports);
    }
  }
  if (m === "GET" && p === "/api/insights") {
    const all = await listResults(user);
    const tags = parseTagParam(url.searchParams.get("tags"));
    const scoped = all.filter((r) => matchesTags(r, tags, url.searchParams.get("match") === "all" ? "all" : "any"));
    return send(res, 200, buildInsights(scoped, { dismissed: (await getPrefs(user.id)).dismissed_insights ?? [] }));
  }
  if (m === "POST" && p === "/api/insights/dismiss") {
    const body = await readJson(req);
    const cur = (await getPrefs(user.id)).dismissed_insights ?? [];
    let next;
    if (body.restore === true) next = [];
    else if (typeof body.id === "string" && /^[0-9a-f]{16}$/.test(body.id)) next = [...cur.filter((x) => x !== body.id), body.id].slice(-MAX_DISMISSED);
    else throw new HttpError(400, "Expected {id} or {restore: true}");
    await setPref(user.id, "dismissed_insights", next.length ? next : null);
    return send(res, 200, { dismissed: next.length });
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/related$/)) && m === "GET") {
    await getResult(match[1], user); // 404 unless it's the caller's
    return send(res, 200, relatedTo(match[1], await listResults(user)));
  }

  // ---------------------------------------------------------------- the library
  if (m === "GET" && p === "/api/results") return send(res, 200, (await filterResults(await listResults(user), url)).metas.map(listView));
  // The Library list, a page at a time: the first `limit` matches (newest first), how many match and how many there are,
  // and what waits for review. `ids=1`: also every match's id and tags (for "select all").
  if (m === "GET" && p === "/api/results/page") {
    const all = await listResults(user);
    const { metas, snippet } = await filterResults(all, url);
    let hits = metas;
    if (url.searchParams.get("untagged") === "1") hits = hits.filter((r) => !r.tags?.length);
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
    const review = all.filter((r) => r.needs_review && !r.reviewed);
    return send(res, 200, {
      // `hit`: found by a word in the document's text: where, so the list can show it
      items: hits.slice(offset, offset + limit).map((r) => { const hit = snippet(r); return { ...listView(r), ...(hit ? { hit } : {}) }; }), total: hits.length, all: all.length,
      waiting: all.filter((r) => r.unread).length, // saved, not read by a model yet
      kept_private: all.filter((r) => r.no_ai).length, // kept away from AI
      ...(url.searchParams.get("q") ? { unindexed: (await needsIndex(all)).length } : {}), // older documents whose text can't be searched yet
      review: { items: review.slice(0, 200).map(listView), total: review.length },
      ...(url.searchParams.get("ids") === "1" ? { ids: hits.map((r) => ({ id: r.id, tags: r.tags ?? [] })) } : {}),
    });
  }
  if (m === "POST" && p === "/api/results/retry") return send(res, 200, { waiting: await retryNow(user) }); // the documents the model couldn't read: now, please
  if (m === "POST" && p === "/api/results/no-ai") {
    // Bulk: {ids: [...], no_ai: true|false}
    const body = await readJson(req);
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 1000 || typeof body.no_ai !== "boolean") throw new HttpError(400, "Expected {ids: [...], no_ai: true|false} (1 to 1000 documents)");
    for (const id of body.ids) await getResult(String(id), user); // all-or-nothing: every id must be the caller's
    for (const id of body.ids) await markNoAi(user, String(id), body.no_ai);
    return send(res, 200, { updated: body.ids.length });
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/read$/)) && m === "POST") {
    // Read a document no model has read: one still waiting, or (allow_ai: true, which lifts the mark) one kept away from AI.
    const body = await readJson(req).catch(() => ({}));
    const rec = await getResult(match[1], user);
    if (!rec.source) throw new HttpError(404, "The original file is not available");
    const schemaId = typeof body.schema === "string" && body.schema ? body.schema : rec.unread?.wanted ?? "auto";
    if (schemaId === TEXT_ONLY) throw new HttpError(400, "Choose a document type, or auto");
    if (schemaId !== "auto") await getSchema(schemaId, user);
    if (body.allow_ai !== true) assertAiAllowed(rec);
    if (rec.classification?.method !== "none") throw new HttpError(400, "This document has been read already; change its type to read it again");
    if (beingRead(rec.id)) throw new HttpError(409, "This document is being read already");
    const now = new Date().toISOString();
    const next = await updateResult(rec.id, user, (r) => ({ no_ai: undefined, unread: { since: r.unread?.since ?? now, last: now, why: "Waiting for its turn", retry: true, offline: false, attempts: 0, wanted: schemaId } }));
    return send(res, 202, await readNow(user, next));
  }
  if (m === "POST" && p === "/api/results/tags") {
    // Bulk: {ids: [...], add: [...], remove: [...]}
    const body = await readJson(req);
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 1000) throw new HttpError(400, "ids must be a list of 1-1000 document ids");
    const add = normalizeTags(body.add ?? []), remove = new Set(normalizeTags(body.remove ?? []).map((t) => t.toLowerCase()));
    if (!add.length && !remove.size) throw new HttpError(400, "Nothing to add or remove");
    for (const id of body.ids) await getResult(String(id), user); // all-or-nothing: every id must be the caller's
    let updated = 0;
    for (const id of body.ids) {
      await updateResult(String(id), user, (rec) => ({ tags: normalizeTags([...(rec.tags ?? []).filter((t) => !remove.has(t.toLowerCase())), ...add]) }));
      updated++;
    }
    return send(res, 200, { updated });
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)$/))) {
    if (m === "GET") {
      const rec = await getResult(match[1], user);
      const existing = tagCounts(await listResults(user)).map((t) => t.tag);
      // summary_job: a summary still being written (e.g. the automatic one after an upload), for the page to wait on
      return send(res, 200, { ...rec, suggested_tags: suggestTags(rec, existing), summary_job: activeJobFor(user, summaryRef(rec.id)) });
    }
    if (m === "DELETE") { await deleteResult(match[1], user); return send(res, 200, { ok: true }); }
    if (m === "PATCH") {
      const body = await readJson(req);
      const keys = Object.keys(body ?? {});
      if (!keys.length || keys.some((k) => !["paid", "reviewed", "tags", "no_ai"].includes(k)) || ["paid", "reviewed", "no_ai"].some((k) => k in body && typeof body[k] !== "boolean")) {
        throw new HttpError(400, 'Body must be like {"paid": true}, {"reviewed": true}, {"no_ai": true} or {"tags": ["..."]}');
      }
      const { no_ai, ...patch } = body;
      if ("tags" in body) patch.tags = normalizeTags(body.tags);
      if (no_ai !== undefined) await markNoAi(user, match[1], no_ai);
      const rec = await updateResult(match[1], user, patch);
      return send(res, 200, { id: rec.id, paid: rec.paid ?? false, reviewed: rec.reviewed ?? false, tags: rec.tags ?? [], no_ai: rec.no_ai === true });
    }
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/pages\/(\d+)$/)) && m === "GET") {
    const img = await pageImage(await getResult(match[1], user), Number(match[2]));
    return send(res, 200, img.body, img.type, IMAGE_HEADERS);
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/source$/)) && m === "GET") {
    const rec = await getResult(match[1], user);
    const name = encodeURIComponent(rec.filename || "document").replace(/['()]/g, escape);
    return send(res, 200, await readSource(rec.id), rec.source?.mime || "application/octet-stream",
      { "Content-Disposition": `attachment; filename*=UTF-8''${name}`, "Content-Security-Policy": "default-src 'none'" });
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/reclassify$/)) && m === "POST") {
    // Re-run a stored document under a type the user picked (the one-click fix for a low-confidence classification).
    const rec = await getResult(match[1], user);
    const schemaId = url.searchParams.get("schema") || "";
    if (!schemaId || schemaId === "auto") throw new HttpError(400, "Choose a document type");
    await getSchema(schemaId, user);
    if (!rec.source) throw new HttpError(404, "The original file is not available");
    if (rec.classification?.method === "parser") throw new HttpError(400, "This document was parsed directly and has no type to reassign");
    if (!aiAllowed(rec)) {
      // no model: the fields of the new type, with the sender, date, total… it already has; the rest is typed in by hand
      const def = await getSchema(schemaId, user);
      if (def.id !== rec.schema_id) {
        await updateResult(rec.id, user, (r) => ({ ...blankFields(def, { rev: schemaRev(def), core: r.core }), table: undefined, reading: undefined, original_data: undefined, reviewed: false, reclassified: true, reclassified_from: r.schema_id }));
      }
      return send(res, 200, { status: "done", result_id: rec.id, filename: rec.filename, no_ai: true });
    }
    if (schemaId === TEXT_ONLY) throw new HttpError(400, "“Text only” is for documents no model reads");
    const remap = url.searchParams.get("remap") === "1"; // a table: ask the model to match its columns again
    return send(res, 202, await submitJob({ user, filename: rec.filename, schemaId, buf: await readSource(rec.id), mime: rec.source.mime, replaceId: rec.id, opts: { remap } }));
  }
  if ((match = p.match(/^\/api\/results\/([^/]+)\/table$/))) {
    // A document read as a table (CSV / TSV): its rows as they are in the file, and which column went to which field.
    const rec = await getResult(match[1], user);
    if (!rec.table || !rec.source) throw new HttpError(404, "This document was not read as a table");
    const table = readTable(decodeText(await readSource(rec.id)), rec.source.mime);
    if (!table) throw new HttpError(422, "The original file can no longer be read as a table");
    const def = await getSchema(rec.schema_id, user);
    if (m === "GET") {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("rows")) || 100));
      return send(res, 200, {
        header: table.header, rows: table.rows.slice(0, limit), total_rows: table.rows.length, preamble: table.preamble,
        mapping: rec.table.mapping ?? [], rows_into: rec.table.rows_into, mapping_source: rec.table.mapping_source,
        targets: targetChoices(def.schema),
      });
    }
    if (m === "PUT") {
      // Save a hand-made matching for this layout and type (used for every later file like it), then read this one again.
      const body = await readJson(req);
      const clean = checkHandMapping(body?.columns, table.header, def);
      await saveMapping(user, { schema_id: def.id, signature: table.signature, schema_hash: schemaHash(def.schema), header: table.header, source: "you", ...clean });
      return send(res, 202, await submitJob({ user, filename: rec.filename, schemaId: def.id, buf: await readSource(rec.id), mime: rec.source.mime, replaceId: rec.id, noAi: !aiAllowed(rec) }));
    }
  }

  throw new HttpError(404, "Not found");
}

const banner = await ensureAdmin();
if (banner) console.log(`\n${banner}\n`);
// queued uploads run as their owner; after each is stored, its summary and embeddings (when the account wants them)
const resolveUser = async (id) => { const u = await getUserById(id); return u && !u.disabled ? { id: u.id, username: u.username, role: u.role, admin: u.role === "admin" } : null; };
setJobHooks({
  resolveUser,
  afterReading: noteReading,
  inboxFailed: setAside,
  afterSave: async (user, id, { replaced }) => {
    const rec = await getResult(id, user);
    emitDocument(user, rec, { replaced }).catch((e) => console.warn("webhooks not sent:", e.message)); // in the background: never holds up reading
    if (!aiAllowed(rec)) return;
    if (!replaced && wantsSummary(await getPrefs(user.id), rec.schema_id)) queueSummary(user, id, true);
    await autoEmbed(user);
  },
});
const resumed = await resumeUploads();
if (resumed) console.log(`${resumed} uploaded file(s) still waiting to be read: queued again`);
// indexes made from the files, brought up to date in the background (searches wait for the text index)
syncTexts().catch((e) => console.warn("text index not brought up to date:", e.message));
backfillHashes().catch((e) => console.warn("file fingerprints not made:", e.message));
startScheduler(); // scheduled digests and pushed alerts (only for users who turned them on)
startRetries({ resolve: resolveUser }); // documents saved while the model was off are read once it is back
startInbox(); // files put into data/inbox/<username>/ are read into that account's library

http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    send(res, err.status || 500, { error: err.status ? err.message : "Internal server error", ...(err.code ? { code: err.code } : {}) });
  }
}).listen(PORT, HOST, () => {
  console.log(`http://${HOST}:${PORT}  (sign-in required)`);
});
