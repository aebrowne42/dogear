// Each account's own AI provider connections, one file per user id in data/connections/: LM Studio (an OpenAI-compatible
// server on the network: its address and a model, an optional token), OpenAI or Anthropic (a model and the account's API key).
// Accounts without one use the server's default (LLM_URL, see lib/llm.js). Keys and tokens are encrypted at rest
// (AES-256-GCM) with a server secret: CONNECTION_SECRET (env), or a random key generated once into data/secret.key. They are
// decrypted only to call the provider and are never sent back to the browser.
//
// The organization's connection: one an admin sets up for everyone (Users tab), stored like an account's under the id "org"
// (account ids are "u_…", so it can't clash). An account uses it only after choosing it, which is saved as `active: "org"`
// in its own file (an older version doesn't know that word and sees no provider chosen). Accounts that use it learn the
// provider and the model, never the key, its last characters or an LM Studio address.
import { readFile, writeFile, unlink } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { readFileSync, writeFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { CONNECTIONS_DIR, SECRET_FILE } from "./paths.js";
import { HttpError } from "./schemas.js";

export const PROVIDERS = {
  lmstudio: { label: "LM Studio (local)", key: "optional" },
  openai: { label: "OpenAI", key: "required" },
  anthropic: { label: "Anthropic (Claude)", key: "required" },
};
const keyRequired = (provider) => PROVIDERS[provider]?.key === "required";
export const ORG = "org";
export const ORG_LABEL = "Shared by your organization";

/**
 * An LM Studio server address as typed ("localhost:1234", "http://192.168.1.20:1234", ".../v1/") made into the base of its
 * OpenAI-compatible API ("http://localhost:1234/v1"). Only http(s), no credentials, query or fragment.
 */
export function normalizeBaseUrl(v) {
  let t = typeof v === "string" ? v.trim() : "";
  if (!t || t.length > 300) throw new HttpError(400, "Enter the LM Studio server address, e.g. http://localhost:1234");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = `http://${t}`;
  let u;
  try { u = new URL(t); } catch { throw new HttpError(400, `"${v}" is not a server address (e.g. http://localhost:1234)`); }
  if (!["http:", "https:"].includes(u.protocol)) throw new HttpError(400, "The LM Studio address must start with http:// or https://");
  if (u.username || u.password || u.search || u.hash) throw new HttpError(400, "The LM Studio address can't contain a user name, password, ? or #");
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.origin}${path || "/v1"}`;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const fileFor = (userId) => {
  if (!ID_RE.test(userId)) throw new HttpError(400, "Bad user id");
  return new URL(`${userId}.json`, CONNECTIONS_DIR);
};

let secret = null;
function serverKey() {
  if (secret) return secret;
  if (process.env.CONNECTION_SECRET) return (secret = createHash("sha256").update(process.env.CONNECTION_SECRET).digest());
  try { secret = Buffer.from(readFileSync(SECRET_FILE, "utf8").trim(), "base64"); } catch { secret = null; }
  if (!secret || secret.length !== 32) {
    secret = randomBytes(32);
    writeFileSync(SECRET_FILE, secret.toString("base64"), { mode: 0o600, flag: "wx" }); // never overwrite an existing secret
  }
  return secret;
}

function seal(text) {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", serverKey(), iv);
  const data = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}
function open(sealed) {
  const [iv, tag, data] = sealed.split(".").map((x) => Buffer.from(x, "base64"));
  const d = createDecipheriv("aes-256-gcm", serverKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString("utf8");
}

// The file holds every provider the account has set up, so switching to another one and back keeps the key:
// { active: "anthropic" | null, saved: { lmstudio: { model, base_url, key?, hint?, updated }, anthropic: { model, key, hint, updated } } }.
// Files written before that held one provider at the top level ({ provider, model, base_url, key, hint, updated }).
async function readRaw(userId) {
  let raw;
  try { raw = JSON.parse(await readFile(fileFor(userId), "utf8")); } catch { return null; }
  if (raw?.saved && typeof raw.saved === "object") return { active: PROVIDERS[raw.active] || (raw.active === ORG && userId !== ORG) ? raw.active : null, saved: raw.saved };
  if (!raw || !PROVIDERS[raw.provider]) return null;
  const { provider, ...entry } = raw;
  return { active: provider, saved: { [provider]: entry } };
}

async function writeRaw(userId, data) {
  const f = fileFor(userId);
  if (!data.active && !Object.keys(data.saved).length) return unlink(f).catch(() => {});
  const tmp = new URL(`${userId}.${process.pid}.${Date.now()}.tmp`, CONNECTIONS_DIR);
  await writeFile(tmp, JSON.stringify({ active: data.active, saved: data.saved }, null, 2), { mode: 0o600 });
  await replaceFile(tmp, f);
}

const usable = (provider, entry) => !!entry && (!!entry.key || !keyRequired(provider));

/**
 * The connection with its key decrypted, for calling the provider; null when the account has none (or it can't be read).
 * For an account that chose the organization's: that one, marked `shared: true`; null when an admin took it away.
 */
export async function getConnection(userId) {
  const raw = await readRaw(userId);
  if (raw?.active === ORG) { const org = await getConnection(ORG); return org && { ...org, shared: true }; }
  const provider = raw?.active, entry = raw?.saved[provider];
  if (!provider || !usable(provider, entry)) return null;
  try { return { provider, model: entry.model, base_url: entry.base_url ?? null, api_key: entry.key ? open(entry.key) : null }; }
  catch { console.warn(`The stored API key for account ${userId} can't be decrypted (was the server secret changed?)`); return null; }
}

/** The key (or LM Studio token) the account saved for `provider`, decrypted; null when there is none. */
export async function storedKey(userId, provider) {
  const entry = (await readRaw(userId))?.saved[provider];
  if (!entry?.key) return null;
  try { return open(entry.key); } catch { return null; }
}

/** The organization's connection as any account may see it: the provider and the model. Null when there is none. */
export async function offeredOrgConnection() {
  const raw = await readRaw(ORG);
  const provider = raw?.active, entry = raw?.saved[provider];
  if (!provider || !usable(provider, entry)) return null;
  return { provider, provider_label: PROVIDERS[provider].label, model: entry.model };
}

/** Does this account use the organization's connection? */
export async function usesOrgConnection(userId) { return (await readRaw(userId))?.active === ORG; }

/** Use the organization's connection from now on. The account's own saved keys stay saved, for switching back. */
export async function chooseOrgConnection(userId) {
  if (userId === ORG || !(await offeredOrgConnection())) throw new HttpError(409, "Your organization has no shared AI connection. An admin can set one up on the Users tab.", "no_org_connection");
  const raw = (await readRaw(userId)) ?? { active: null, saved: {} };
  await writeRaw(userId, { ...raw, active: ORG });
  return publicConnection(userId);
}

/**
 * What the browser may see: never the key, only its last four characters. For an account using the organization's
 * connection: `provider: "org"` and what it is (`org`: provider and model, null when an admin took it away), nothing more.
 */
export async function publicConnection(userId) {
  const raw = await readRaw(userId);
  if (raw?.active === ORG) {
    const org = await offeredOrgConnection();
    return { provider: ORG, provider_label: ORG_LABEL, model: org?.model ?? null, org };
  }
  const provider = raw?.active, entry = raw?.saved[provider];
  if (!provider || !entry) return null;
  return {
    provider, provider_label: PROVIDERS[provider]?.label ?? provider, model: entry.model,
    ...(entry.base_url ? { base_url: entry.base_url } : {}), key_hint: entry.hint ?? null, updated: entry.updated,
  };
}

/** Every provider the account has set up, in use or not (for switching back without typing the key again). Never the keys. */
export async function savedConnections(userId) {
  const raw = await readRaw(userId);
  const out = {};
  for (const [provider, e] of Object.entries(raw?.saved ?? {})) {
    if (PROVIDERS[provider]) out[provider] = { model: e.model ?? null, ...(e.base_url ? { base_url: e.base_url } : {}), key_hint: e.hint ?? null, updated: e.updated ?? null };
  }
  return out;
}

/** `keyRequired`: a key must be given (none stored to keep). LM Studio's token is optional and may be short. */
export function checkConnectionInput({ provider, model, api_key, base_url }, { keyRequired: mustHaveKey }) {
  if (!PROVIDERS[provider]) throw new HttpError(400, `Choose a provider: ${Object.keys(PROVIDERS).join(", ")}`);
  if (typeof model !== "string" || !MODEL_RE.test(model)) throw new HttpError(400, "Choose a model");
  if (provider === "lmstudio") {
    if (base_url !== normalizeBaseUrl(base_url)) throw new HttpError(400, "Enter the LM Studio server address");
    if (api_key != null && (typeof api_key !== "string" || !api_key.trim() || api_key.trim().length > 400 || /\s/.test(api_key.trim()))) throw new HttpError(400, "That doesn't look like an LM Studio API token");
    return;
  }
  if (api_key != null || mustHaveKey) {
    if (typeof api_key !== "string" || api_key.trim().length < 20 || api_key.trim().length > 400 || /\s/.test(api_key.trim())) throw new HttpError(400, "That doesn't look like an API key");
  }
}

/**
 * Save the account's connection and make it the one in use. Leaving `api_key` out keeps the key saved for that provider
 * (a key belongs to one provider; the other providers' keys stay saved too). LM Studio needs `base_url`; its token is
 * optional (`clear_key` drops a stored one).
 */
export async function setConnection(userId, { provider, model, api_key, base_url = null, clear_key = false }) {
  const raw = (await readRaw(userId)) ?? { active: null, saved: {} };
  const prev = raw.saved[provider];
  const keepKey = api_key == null && !clear_key && !!prev?.key;
  checkConnectionInput({ provider, model, api_key, base_url }, { keyRequired: keyRequired(provider) && !keepKey });
  const key = keepKey || api_key == null ? null : api_key.trim();
  raw.saved[provider] = {
    model,
    ...(provider === "lmstudio" ? { base_url } : {}),
    ...(keepKey ? { key: prev.key, hint: prev.hint } : key ? { key: seal(key), hint: key.slice(-4) } : {}),
    updated: new Date().toISOString(),
  };
  raw.active = provider;
  await writeRaw(userId, raw);
  return publicConnection(userId);
}

/** Stop using a provider (the server's default reads documents, if it has one). The saved keys are kept. */
export async function stopConnection(userId) {
  const raw = await readRaw(userId);
  if (raw) await writeRaw(userId, { ...raw, active: null });
}

/** Forget what was saved for one provider, its key included; if it was the one in use, none is in use any more. */
export async function forgetProvider(userId, provider) {
  const raw = await readRaw(userId);
  if (!raw) return;
  delete raw.saved[provider];
  if (raw.active === provider) raw.active = null;
  await writeRaw(userId, raw);
}

/** Everything, all keys included (when the account is deleted). */
export async function deleteConnection(userId) {
  await unlink(fileFor(userId)).catch(() => {});
}
