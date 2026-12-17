// Calling a model with the signed-in account's own connection (see connections.js): LM Studio, OpenAI or Anthropic; or,
// for accounts without one, the server's default LM Studio (LLM_URL).
// Which account a model call belongs to travels with the work (llmScope), so the callers (extract, summarize, suggest, ask)
// don't pass it along: the job queue runs each task inside its user's scope, and so does every request.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./schemas.js";
import { getConnection, PROVIDERS } from "./connections.js";

export const llmScope = new AsyncLocalStorage(); // {user, calls?, noModel?}
export const scopeUser = () => llmScope.getStore()?.user ?? null;

export const OPENAI_BASE = () => (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const ANTHROPIC_BASE = () => process.env.ANTHROPIC_BASE_URL || undefined; // tests point these at stand-ins
// The cheaper model is the default: reading a document is extraction, which the small models do well at a fraction of the
// cost. Anyone can pick a bigger model under Settings › AI provider.
export const DEFAULT_MODELS = { anthropic: "claude-haiku-5-5", openai: null, lmstudio: null }; // OpenAI, LM Studio: see defaultModel()
// An optional default for accounts that haven't chosen a provider: a local model server (LLM_URL) and its model (LLM_MODEL).
// Not set (or empty, or "off"): no default, every account chooses its own under Settings › AI provider.
const envUrl = process.env.LLM_URL;
export const DEFAULT_LOCAL_URL = envUrl === undefined || /^(off|none)?$/i.test(envUrl.trim()) ? null : envUrl.trim().replace(/\/+$/, "");
export const DEFAULT_LOCAL_MODEL = process.env.LLM_MODEL || "local-model";
const ANTHROPIC_MAX_TOKENS = 32000; // streamed, so a long answer can't time out the connection
// These models can decline a request on safety grounds; "default" fallbacks re-run a declined request on Anthropic's
// recommended model inside the same call instead of failing the document.
const ANTHROPIC_FALLBACK_MODELS = new Set(["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);
// Anthropic's structured outputs compile the schema into a grammar and refuse big ones; a document type's schema (every
// field nullable) usually is one. Past these limits the schema goes into the instructions instead, and the answer is
// validated afterwards like any other (lib/validate.js).
const ANTHROPIC_MAX_UNIONS = 16, ANTHROPIC_MAX_OPTIONAL = 24;

/**
 * Too much for one request, or too long an answer: the same document read in smaller parts can still work, so lib/extract.js
 * splits it and tries again. Any other failure (a bad key, a declined document) would only fail again.
 */
const tooBig = (status, message) => Object.assign(new HttpError(status, message), { tooBig: true });
const TOO_BIG_MESSAGE = /too (long|large|many (images|tokens))|context.{0,20}(length|window|size|overflow)|maximum context|exceeds?.{0,60}(maximum|limit|context|size|pixels)|many-image|n_ctx|n_keep/i;
const saysTooBig = (status, message) => status === 413 || ((status === 400 || status === 422 || status === 500) && TOO_BIG_MESSAGE.test(String(message ?? "")));

/**
 * POST JSON and collect the whole response. Uses node:http rather than fetch because fetch (undici) abandons any request
 * whose response headers take more than 5 minutes, and a non-streaming completion sends none until generation finishes,
 * so a slow model was reported as "unreachable" long before our own limit. The only limit here is `timeoutMs`.
 */
export function postJson(url, payload, timeoutMs, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = Buffer.from(JSON.stringify(payload));
    const req = (u.protocol === "https:" ? https : http).request(u, {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": body.length, ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error("timed out"), { name: "TimeoutError" })), timeoutMs);
    req.on("error", reject);
    req.on("close", () => clearTimeout(timer));
    req.end(body);
  });
}

/** Refuse a model call in work that must not make one (a document kept away from AI, see lib/noai.js). The last line of defence. */
export function assertModelAllowed() {
  if (llmScope.getStore()?.noModel) throw new HttpError(409, "This document is kept away from AI, so no model may be asked about it", "no_ai");
}

/**
 * Why a model call failed, as far as trying again later goes: `offline` (nothing answered at that address) or
 * `refused` (the model declined: asking again won't change it). See worthRetrying().
 */
const offline = (status, message) => Object.assign(new HttpError(status, message), { offline: true });
/** Could the same call work later (the model is off, busy, rate-limited, overloaded, or wrote something unusable)? */
export const worthRetrying = (e) => !!e && (e.offline === true || ([429, 502, 503, 504].includes(e.status) && !e.tooBig && !e.refused));

// LM Studio turned off: on some networks (some virtual ones) a connection to a closed port isn't refused, it hangs for
// two minutes. So a server that hasn't been reached lately is knocked on first, with a short limit. Only a connection, not a
// request: a server busy with another document still accepts those.
const answeredAt = new Map(); // base url -> when a connection to it last worked
const ANSWERED_MS = 30_000, KNOCK_TIMEOUT_MS = 10_000;
async function knock(url) {
  if (Date.now() - (answeredAt.get(url) ?? 0) < ANSWERED_MS) return;
  try {
    const u = new URL(url);
    await new Promise((resolve, reject) => {
      const s = net.connect({ host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || (u.protocol === "https:" ? 443 : 80), timeout: KNOCK_TIMEOUT_MS });
      s.once("connect", () => { s.destroy(); resolve(); });
      s.once("timeout", () => { s.destroy(); reject(new Error(`no answer within ${KNOCK_TIMEOUT_MS / 1000} s`)); });
      s.once("error", reject);
    });
    answeredAt.set(url, Date.now());
  } catch (e) {
    const why = e.code || e.errors?.[0]?.code || e.message;
    console.warn(`LLM server ${url} doesn't answer:`, why);
    throw offline(502, `Cannot reach the language model at ${url} (${why}). Is LM Studio's server running?`);
  }
}

/** The connection for the account this work belongs to (null: none). */
export async function currentConnection() {
  const user = scopeUser();
  return user ? getConnection(user.id) : null;
}

/** Answers are JSON; tolerate a code fence or a sentence around it (prompt-mode answers). */
export function parseJsonAnswer(text) {
  const t = String(text ?? "").trim();
  try { return JSON.parse(t); } catch { /* look inside */ }
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1]); } catch { /* fall through */ } }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new HttpError(502, "The model returned invalid JSON (its answer may have been cut off)");
}

const schemaPrompt = (schema) =>
  "\n\nReply with only a JSON object, no other text and no code fences, matching this JSON Schema. Include every property; use null where the document has no value.\n" +
  JSON.stringify(schema);

/** How many union-typed and optional properties a schema has (Anthropic's structured-output limits). */
export function schemaComplexity(node, acc = { unions: 0, optional: 0 }) {
  if (!node || typeof node !== "object") return acc;
  if ((Array.isArray(node.type) && node.type.length > 1) || node.anyOf) acc.unions++;
  if (node.properties) {
    const req = new Set(node.required ?? []);
    for (const [k, v] of Object.entries(node.properties)) { if (!req.has(k)) acc.optional++; schemaComplexity(v, acc); }
  }
  if (node.items) schemaComplexity(node.items, acc);
  for (const v of node.anyOf ?? []) schemaComplexity(v, acc);
  return acc;
}

// ------------------------------------------------------------------ LM Studio / any OpenAI-compatible server
/**
 * One structured call to an OpenAI-compatible server (LM Studio): strict JSON schema, temperature 0.
 * `revealBody`: quote what the server answered in errors. Only for the server's own default address: an address an account
 * typed in could point anywhere on the network, so its replies are not echoed back.
 */
export async function compatChat(url, model, { system, userContent, schema, name, timeoutMs, maxTokens }, { apiKey = null, revealBody = false } = {}) {
  await knock(url);
  let res;
  try {
    res = await postJson(`${url}/chat/completions`, {
      model,
      temperature: 0,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      messages: [
        { role: "system", content: system },
        { role: "user", content: userContent },
      ],
      response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
    }, timeoutMs, apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
  } catch (err) {
    if (err.name === "TimeoutError") throw new HttpError(504, `The model took too long to respond (limit ${Math.round(timeoutMs / 1000)}s; raise LLM_TIMEOUT_MS)`);
    const why = err.code || err.cause?.code || err.message;
    console.warn(`LLM request to ${url} failed:`, why);
    answeredAt.delete(url);
    // a connection that broke while the model was at work (it crashed, or was unloaded) may be this document's doing
    const gone = /^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN)$/.test(why);
    throw (gone ? offline : (s, m) => new HttpError(s, m))(502, `Cannot reach the language model at ${url} (${why}). Is LM Studio's server running?`);
  }
  const serverMessage = () => { try { const e = JSON.parse(res.text).error; return typeof e === "string" ? e : e?.message ?? null; } catch { return null; } };
  if (res.status === 401 || res.status === 403) throw new HttpError(400, `The model server at ${url} refused the request (${res.status}): check the API token under Settings › AI provider`);
  if (res.status < 200 || res.status >= 300) {
    const msg = serverMessage() ?? (revealBody ? res.text.slice(0, 300) : null);
    const said = `The model server returned ${res.status}${msg ? `: ${String(msg).slice(0, 300)}` : ""}`;
    throw saysTooBig(res.status, msg ?? res.text.slice(0, 1000)) ? tooBig(502, said) : new HttpError(502, said);
  }
  let content, cutOff = false;
  try {
    const reply = JSON.parse(res.text);
    if (reply.error) {
      const msg = reply.error.message ?? reply.error;
      throw saysTooBig(400, msg) ? tooBig(502, `The model server reported: ${msg}`) : new HttpError(502, `The model server reported: ${msg}`);
    }
    cutOff = reply.choices?.[0]?.finish_reason === "length";
    content = reply.choices?.[0]?.message?.content ?? "";
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, `The model server sent an unreadable response${revealBody ? `: ${res.text.slice(0, 200)}` : ""}`);
  }
  try {
    return JSON.parse(content);
  } catch {
    if (cutOff) throw tooBig(502, "The model's answer was cut off (too long for one reply, or the model's context length is too small)");
    throw new HttpError(502, "Model returned invalid JSON (output may have been truncated)");
  }
}

/** The models an LM Studio server offers (chat models; embedding models are left out). Also proves the address works. */
async function lmstudioModels(baseUrl, apiKey) {
  let res;
  try { res = await fetch(`${baseUrl}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(10000) }); }
  catch (e) {
    const why = e.name === "TimeoutError" ? "no answer within 10 s" : e.cause?.code || e.cause?.message || e.message;
    throw new HttpError(400, `Cannot reach LM Studio at ${baseUrl} (${why}). Is its server running (Developer › Start server), and is this the address this server can reach it at?`);
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(400, `LM Studio at ${baseUrl} wants an API token (or refused the one given)`);
  if (!res.ok) throw new HttpError(400, `${baseUrl} answered ${res.status}: is this LM Studio's server address (usually ending in /v1)?`);
  let data;
  try { data = await res.json(); } catch { throw new HttpError(400, `${baseUrl} doesn't look like LM Studio (it didn't answer with a model list)`); }
  const ids = (Array.isArray(data?.data) ? data.data : []).map((m) => m?.id).filter((id) => typeof id === "string" && !/embed/i.test(id));
  return ids.map((id) => ({ id, name: id }));
}

// ------------------------------------------------------------------ OpenAI (Chat Completions, strict JSON schema)
async function openaiChat(conn, { system, userContent, schema, name, timeoutMs, maxTokens }) {
  const send = (responseFormat, sys) => postJson(`${OPENAI_BASE()}/chat/completions`, {
    model: conn.model,
    ...(maxTokens ? { max_completion_tokens: maxTokens } : {}), // includes a reasoning model's reasoning
    messages: [{ role: "system", content: sys }, { role: "user", content: userContent }],
    response_format: responseFormat,
  }, timeoutMs, { Authorization: `Bearer ${conn.api_key}` });
  let res = await callOrExplain(() => send({ type: "json_schema", json_schema: { name: safeName(name), strict: true, schema } }, system), "OpenAI");
  if (res.status === 400 && /schema|response_format/i.test(res.text)) {
    // a schema strict mode won't take: ask for plain JSON with the schema in the instructions (validated afterwards)
    res = await callOrExplain(() => send({ type: "json_object" }, system + schemaPrompt(schema)), "OpenAI");
  }
  if (res.status < 200 || res.status >= 300) throw openaiError(res, conn);
  let choice;
  try { choice = JSON.parse(res.text).choices?.[0]; } catch { throw new HttpError(502, `OpenAI sent an unreadable response: ${res.text.slice(0, 200)}`); }
  if (choice?.message?.refusal) throw Object.assign(new HttpError(502, `The OpenAI model declined to read this: ${choice.message.refusal}`), { refused: true });
  if (choice?.finish_reason === "length") throw tooBig(502, "The OpenAI model's answer was cut off (too long for one reply)");
  return parseJsonAnswer(choice?.message?.content);
}
const safeName = (n) => String(n || "result").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);

function openaiError(res, conn) {
  let msg = res.text.slice(0, 300);
  try { msg = JSON.parse(res.text).error?.message ?? msg; } catch { /* keep text */ }
  if (res.status === 401) return new HttpError(400, "OpenAI rejected the API key. Check it under Settings › AI provider.");
  if (res.status === 404) return new HttpError(400, `OpenAI doesn't offer the model "${conn.model}" to this key. Pick another under Settings › AI provider.`);
  if (res.status === 429) return new HttpError(429, `OpenAI is rate-limiting this key or it is out of credit: ${msg}`);
  return saysTooBig(res.status, msg) ? tooBig(502, `OpenAI returned ${res.status}: ${msg}`) : new HttpError(502, `OpenAI returned ${res.status}: ${msg}`);
}

async function callOrExplain(fn, label) {
  try { return await fn(); }
  catch (err) {
    if (err.name === "TimeoutError") throw new HttpError(504, `${label} took too long to respond`);
    throw offline(502, `Cannot reach ${label} (${err.code || err.cause?.code || err.message})`);
  }
}

async function openaiModels(apiKey) {
  let res;
  try { res = await fetch(`${OPENAI_BASE()}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) }); }
  catch (e) { throw new HttpError(502, `Cannot reach OpenAI (${e.cause?.code || e.message})`); }
  if (res.status === 401) throw new HttpError(400, "OpenAI rejected the API key");
  if (!res.ok) throw new HttpError(502, `OpenAI returned ${res.status} listing models`);
  const ids = ((await res.json()).data ?? []).map((m) => m.id)
    .filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|transcribe|tts|image|search|embedding|moderation|instruct|codex)/.test(id));
  return ids.sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((id) => ({ id, name: id }));
}

// ------------------------------------------------------------------ Anthropic (Messages API through the official SDK)
const anthropicClient = (apiKey, timeoutMs) => new Anthropic({ apiKey, baseURL: ANTHROPIC_BASE(), timeout: timeoutMs, maxRetries: 2 });

/** OpenAI-style user content (text / image_url data URLs) to Anthropic content blocks. */
export function toAnthropicContent(userContent) {
  if (typeof userContent === "string") return [{ type: "text", text: userContent }];
  return userContent.map((p) => {
    if (p.type === "image_url") {
      const m = String(p.image_url?.url ?? "").match(/^data:([^;]+);base64,(.*)$/s);
      if (!m) throw new HttpError(500, "Only inline images can be sent to the model");
      return { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } };
    }
    return { type: "text", text: p.text ?? "" };
  });
}

// Small tasks (`light`: summaries) need little or no thinking, and thinking is billed as output. Haiku 5.5 lets it be turned
// off (at its default effort); the larger current models can't always turn it off, so they think at low effort instead.
// Other models are left as they are (older ones don't think unless asked, and some reject the effort setting).
const THINKING_OFF_MODELS = new Set(["claude-haiku-5-5"]);
const LOW_EFFORT_MODELS = new Set(["claude-fable-5-1", "claude-fable-5", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6"]);
export function lightThinking(model) {
  if (THINKING_OFF_MODELS.has(model)) return { thinking: { type: "disabled" } };
  if (LOW_EFFORT_MODELS.has(model)) return { effort: "low" };
  return {};
}

async function anthropicChat(conn, { system, userContent, schema, timeoutMs, maxTokens, light = false }) {
  const client = anthropicClient(conn.api_key, timeoutMs);
  const { unions, optional } = schemaComplexity(schema);
  const structured = unions <= ANTHROPIC_MAX_UNIONS && optional <= ANTHROPIC_MAX_OPTIONAL;
  const { thinking, effort } = light ? lightThinking(conn.model) : {};
  const run = async (useFormat) => {
    const outputConfig = { ...(useFormat ? { format: { type: "json_schema", schema } } : {}), ...(effort ? { effort } : {}) };
    const params = {
      model: conn.model,
      max_tokens: maxTokens ?? ANTHROPIC_MAX_TOKENS, // includes thinking, which current models can't always turn off
      system: useFormat ? system : system + schemaPrompt(schema),
      messages: [{ role: "user", content: toAnthropicContent(userContent) }],
      ...(thinking ? { thinking } : {}),
      ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
    };
    const msg = ANTHROPIC_FALLBACK_MODELS.has(conn.model)
      ? await client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }).finalMessage()
      : await client.messages.stream(params).finalMessage();
    if (msg.stop_reason === "refusal") {
      const why = msg.stop_details?.category ? ` (${msg.stop_details.category})` : "";
      // the bigger models re-read a declined document on another model by themselves (fallbacks above); the others can't
      const hint = ANTHROPIC_FALLBACK_MODELS.has(conn.model) ? "" : ". A larger model (Settings › AI provider) may read it.";
      throw Object.assign(new HttpError(502, `Claude declined to read this document${why}${hint}`), { refused: true });
    }
    if (msg.stop_reason === "max_tokens" || msg.stop_reason === "model_context_window_exceeded") throw tooBig(502, "Claude's answer was cut off (too long for one reply)");
    return parseJsonAnswer(msg.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  };
  try {
    if (!structured) return await run(false);
    try { return await run(true); }
    catch (e) {
      if (e instanceof Anthropic.BadRequestError && /schema|grammar|too complex/i.test(e.message)) return await run(false); // a schema the grammar compiler won't take
      throw e;
    }
  } catch (e) { throw anthropicError(e, conn); }
}

function anthropicError(e, conn) {
  if (e instanceof HttpError) return e;
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new HttpError(400, "Anthropic rejected the API key. Check it under Settings › AI provider.");
  if (e instanceof Anthropic.NotFoundError) return new HttpError(400, `Anthropic doesn't offer the model "${conn.model}" to this key. Pick another under Settings › AI provider.`);
  if (e instanceof Anthropic.RateLimitError) return new HttpError(429, "Anthropic is rate-limiting this key; try again shortly");
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new HttpError(504, "Anthropic took too long to respond");
  if (e instanceof Anthropic.APIConnectionError) return offline(502, `Cannot reach Anthropic (${e.cause?.code || e.message})`);
  if (e instanceof Anthropic.APIError && saysTooBig(e.status, e.message)) return tooBig(502, `Anthropic returned ${e.status}: ${e.message}`);
  if (e instanceof Anthropic.APIError) return new HttpError(502, `Anthropic returned ${e.status ?? "an error"}: ${e.message}`);
  return new HttpError(502, `Anthropic request failed: ${e.message}`);
}

async function anthropicModels(apiKey) {
  try {
    const out = [];
    for await (const m of anthropicClient(apiKey, 15000).models.list()) out.push({ id: m.id, name: m.display_name || m.id });
    return out;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new HttpError(400, "Anthropic rejected the API key");
    throw anthropicError(e, { model: "" });
  }
}

// ------------------------------------------------------------------ entry points
/** One structured model call with `conn`. Returns the parsed JSON answer. */
export function providerChat(conn, args) {
  if (conn.provider === "lmstudio") return compatChat(conn.base_url, conn.model, args, { apiKey: conn.api_key });
  if (conn.provider === "openai") return openaiChat(conn, args);
  if (conn.provider === "anthropic") return anthropicChat(conn, args);
  throw new HttpError(400, `Unknown AI provider "${conn.provider}"`);
}

/**
 * The model to preselect for a key. Anthropic: a fixed id. OpenAI's lineup changes and varies by key, so the default is
 * picked from the key's own list: the newest GPT "mini" model (cheap and good at extraction, unlike "nano"), preferring
 * the alias over dated snapshots; failing that, any mini model; failing that, the first listed.
 */
export function defaultModel(provider, models = []) {
  const ids = models.map((m) => m.id);
  const fixed = DEFAULT_MODELS[provider];
  if (fixed) return fixed;
  if (provider === "lmstudio") return ids.includes(DEFAULT_LOCAL_MODEL) ? DEFAULT_LOCAL_MODEL : ids[0] ?? null; // the server's own model if it has it
  if (provider !== "openai") return ids[0] ?? null;
  const undated = ids.filter((id) => !/-\d{4}-\d{2}-\d{2}$/.test(id));
  return undated.find((id) => /^gpt-[\d.]+-mini$/.test(id)) ?? ids.find((id) => /-mini(-|$)/.test(id)) ?? ids[0] ?? null;
}

export function listModels(provider, apiKey, baseUrl = null) {
  if (provider === "lmstudio") return lmstudioModels(baseUrl, apiKey);
  if (provider === "openai") return openaiModels(apiKey);
  if (provider === "anthropic") return anthropicModels(apiKey);
  throw new HttpError(400, `Unknown AI provider "${provider}"`);
}

export const providerLabel = (p) => PROVIDERS[p]?.label ?? p;
